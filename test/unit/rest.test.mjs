import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  buildHeaders, apiGet, extractAccountContext, extractQuotaUsage,
  extractUserPlan, fetchAccountOverview, fetchAccountInfo, ENDPOINTS,
  APP_VERSION, fetchWallets, parseWalletPools,
} from '../../lib/rest.js';
import { ErrorCode } from '../../lib/errors.js';

function mockFetch({ status = 200, body }) {
  return async () => ({
    ok: status >= 200 && status < 300,
    status,
    text: async () => (typeof body === 'string' ? body : JSON.stringify(body)),
  });
}

test('request headers match App 1.0.5 measured values', () => {
  const h = buildHeaders('TOK', 'win32', 'x64');
  assert.equal(h.authorization, 'Bearer TOK');
  assert.equal(h['user-agent'], `qoderwork/${APP_VERSION}`);
  assert.equal(h['x-qwenwork-version'], '1.0.5');
  assert.equal(h['x-qwenwork-release-version'], '1.0.5-26090806');
  assert.equal(h['x-qwenwork-build'], '26090806');
  assert.equal(h['x-qwenwork-platform'], 'win32');
  assert.equal(h['x-qwenwork-arch'], 'x64');
  assert.equal(h['x-qwenwork-channel'], 'stable');
});

// ---------------------------------------------------------------------------
// 分片 G：客户端自述头 X-Request-Id（参考包 qoder 的 qwenworkClientHeaders：
// 每个网关调用都带一个新 randomUUID，缺它等于无客户端自述）
// ---------------------------------------------------------------------------

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** 记录每次 fetch 的 headers，返回固定 JSON 响应。 */
function recordingFetch(seen) {
  return async (_url, init) => {
    seen.push(init?.headers ?? {});
    return { ok: true, status: 200, text: async () => '{}' };
  };
}

test('buildHeaders 自带 X-Request-Id（UUID），显式传入则原样使用', () => {
  const auto = buildHeaders('TOK', 'win32', 'x64');
  assert.match(auto['x-request-id'], UUID_RE);
  const fixed = buildHeaders('TOK', 'win32', 'x64', '4f9f3c2e-0000-4000-8000-000000000000');
  assert.equal(fixed['x-request-id'], '4f9f3c2e-0000-4000-8000-000000000000');
  // 旧调用形态（三个参数）仍可用：缺省平台/架构之外不多要求任何参数
  assert.match(buildHeaders('TOK')['x-request-id'], UUID_RE);
});

test('apiGet：连续两次请求的 X-Request-Id 不同且为 UUID 形态', async () => {
  const seen = [];
  const fetchImpl = recordingFetch(seen);
  await apiGet('/x', 'T', { fetchImpl });
  await apiGet('/x', 'T', { fetchImpl });
  assert.equal(seen.length, 2);
  for (const headers of seen) assert.match(headers['x-request-id'], UUID_RE);
  assert.notEqual(seen[0]['x-request-id'], seen[1]['x-request-id'], '两次请求不得复用同一个 X-Request-Id');
});

test('apiGet：显式 requestId 透传到请求头（便于与调用方 trace 对齐）', async () => {
  const seen = [];
  await apiGet('/x', 'T', { fetchImpl: recordingFetch(seen), requestId: 'trace-abc-123' });
  assert.equal(seen[0]['x-request-id'], 'trace-abc-123');
});

test('endpoint constants match the probe report', () => {
  assert.equal(ENDPOINTS.quotaUsage, '/api/v2/quota/usage');
  assert.equal(ENDPOINTS.userPlan, '/api/v2/user/plan');
  assert.equal(ENDPOINTS.userStatus, '/api/v3/user/status');
  assert.match(ENDPOINTS.accountContext, /include=user,plan,quota,page,data_sharing/);
});

test('apiGet 401 -> API_UNAUTHORIZED with actionable hint', async () => {
  await assert.rejects(
    () => apiGet(ENDPOINTS.quotaUsage, 'T', { fetchImpl: mockFetch({ status: 401, body: '{}' }) }),
    (e) => e.code === ErrorCode.API_UNAUTHORIZED && e.recovery.length > 0,
  );
});

test('apiGet 403 -> API_UNAUTHORIZED', async () => {
  await assert.rejects(
    () => apiGet('/api/v2/model/list', 'T', { fetchImpl: mockFetch({ status: 403, body: '{"code":"101","message":"Signature invalid"}' }) }),
    (e) => e.code === ErrorCode.API_UNAUTHORIZED,
  );
});

test('apiGet 500 -> API_ERROR retryable', async () => {
  await assert.rejects(
    () => apiGet('/x', 'T', { fetchImpl: mockFetch({ status: 500, body: 'oops' }) }),
    (e) => e.code === ErrorCode.API_ERROR && e.retryable === true,
  );
});

test('apiGet non-JSON -> API_ERROR', async () => {
  await assert.rejects(
    () => apiGet('/x', 'T', { fetchImpl: mockFetch({ body: 'not json' }) }),
    (e) => e.code === ErrorCode.API_ERROR,
  );
});

test('apiGet network failure -> API_ERROR retryable', async () => {
  await assert.rejects(
    () => apiGet('/x', 'T', { fetchImpl: async () => { throw new Error('ENOTFOUND'); } }),
    (e) => e.code === ErrorCode.API_ERROR && e.retryable === true,
  );
});

const REAL_CONTEXT = {
  code: 'ok',
  data: {
    user: { id: '00000000-0000-4000-8000-000000000001', name: 'Test User', username: 'testuser01', email: 'test@example.com', is_biz: false, is_verified: true, is_active: true },
    plan: { pid: 'subscription-cn-free', name: 'Free', user_type: 'personal', is_personal_version: true, is_subscribed: false, subscription_status: false, period: '', next_due_date: null, sessions: 10, storage: 1 },
    quota: { total: null, used: null, remaining: 2100, exceeded: false },
    page: { page_quota: 5, month_requests: 100000, month_traffic: '5GB' },
  },
};

test('extractAccountContext parses real account-context response', () => {
  const r = extractAccountContext(REAL_CONTEXT);
  assert.equal(r.user.name, 'Test User');
  assert.equal(r.plan.pid, 'subscription-cn-free');
  assert.equal(r.plan.name, 'Free');
  assert.equal(r.quota.remaining, 2100);
  assert.equal(r.quota.total, null);
  assert.equal(r.page.quota, 5);
  assert.equal(r.page.monthTraffic, '5GB');
});

test('usedPercentage is null when total is null (Free plan, not 0%)', () => {
  const r = extractAccountContext(REAL_CONTEXT);
  assert.equal(r.quota.usedPercentage, null);
});

test('usedPercentage derived when total present', () => {
  const r = extractAccountContext({ data: { quota: { remaining: 50, total: 100, used: 50 } } });
  assert.equal(r.quota.usedPercentage, 50);
});

test('extractQuotaUsage parses real quota/usage response', () => {
  const real = { user_id: 'u', user_type: 'personal_standard', total_usage_percentage: 0, is_highest_tier: false, is_quota_exceeded: false, is_plan_quota_prorated: false, user_quota: null, add_on_quota: null };
  const r = extractQuotaUsage(real);
  assert.equal(r.totalUsagePercentage, 0);
  assert.equal(r.isQuotaExceeded, false);
});

test('extractUserPlan parses real user/plan response', () => {
  const real = { user_type: 'personal_standard', plan_tier_name: 'Free', plan_tier: 'free', is_personal_version: true, organization: null };
  const r = extractUserPlan(real);
  assert.equal(r.planTierName, 'Free');
  assert.equal(r.planTier, 'free');
});

test('Go zero date 0001-01-01 normalizes to null', () => {
  const r = extractAccountContext({ data: { plan: { next_due_date: '0001-01-01T00:00:00Z' } } });
  assert.equal(r.plan.nextDueDate, null);
});

test('extractAccountContext tolerates a bare top-level object', () => {
  const r = extractAccountContext({ user: { name: 'A' }, plan: { pid: 'p' }, quota: { remaining: 1, total: 2 } });
  assert.equal(r.user.name, 'A');
  assert.equal(r.quota.remaining, 1);
});

test('fetchAccountInfo returns name/tier/planId/quota', async () => {
  const info = await fetchAccountInfo('T', { fetchImpl: mockFetch({ body: REAL_CONTEXT }) });
  assert.equal(info.name, 'Test User');
  assert.equal(info.tier, 'Free');
  assert.equal(info.planId, 'subscription-cn-free');
  assert.equal(info.quota.remaining, 2100);
});

test('fetchAccountOverview degrades to lightweight endpoints', async () => {
  const calls = [];
  const impl = async (url) => {
    calls.push(url);
    if (url.includes('account-context')) return { ok: false, status: 500, text: async () => 'err' };
    if (url.includes('quota/usage')) return { ok: true, status: 200, text: async () => JSON.stringify({ total_usage_percentage: 5, is_quota_exceeded: false }) };
    return { ok: true, status: 200, text: async () => JSON.stringify({ plan_tier_name: 'Free', plan_tier: 'free' }) };
  };
  const r = await fetchAccountOverview('T', { fetchImpl: impl });
  assert.equal(r.degraded, true);
  assert.equal(r.plan.name, 'Free');
  assert.equal(r.quota.usedPercentage, 5);
  assert.ok(calls.length >= 3);
});

test('fetchAccountOverview throws original error when everything fails', async () => {
  await assert.rejects(
    () => fetchAccountOverview('T', { fetchImpl: mockFetch({ status: 500, body: 'down' }) }),
    (e) => e.code === ErrorCode.API_ERROR,
  );
});

// ---------------------------------------------------------------------------
// 分片 C：钱包（wallets）旁路 —— null 额度分支的数据来源
// ---------------------------------------------------------------------------
// 端点/字段名以参考包 qoder index.mjs 源码为准（walletsPath + walletPools +
// nextLapse），不是推断值。

const WALLETS_ENVELOPE = {
  code: 'ok',
  data: {
    daily_credits: { total_balance: 118.5, valid_to: '2026-12-11T00:00:00Z' },
    longterm_credits: { total_balance: 2000 },
    active_wallets: {
      wallets: [
        { balance: 118.5, valid_to: '2026-12-11T00:00:00Z' },
        { balance: 8.5, valid_to: '2026-12-11T00:00:00Z' },
        { balance: 2000, valid_to: '2027-06-01T00:00:00Z' },
        { balance: 0, valid_to: '2026-12-09T00:00:00Z' },
      ],
    },
  },
};

/** 按 URL 片段路由的假 fetch：未命中路由就抛，避免测试悄悄放过请求。 */
function routedFetch(routes) {
  return async (url) => {
    const hit = routes.find(([fragment]) => url.includes(fragment));
    if (!hit) throw new Error(`unexpected request: ${url}`);
    const [, response] = hit;
    if (typeof response === 'function') return response(url);
    const { status = 200, body } = response;
    return { ok: status >= 200 && status < 300, status, text: async () => JSON.stringify(body) };
  };
}

test('wallets endpoint path matches the reference package', () => {
  assert.equal(ENDPOINTS.wallets, '/api/v1/adapter/user/wallets');
});

test('fetchWallets requests the wallets endpoint', async () => {
  const seen = [];
  const payload = await fetchWallets('TOK', {
    fetchImpl: async (url) => {
      seen.push(url);
      return { ok: true, status: 200, text: async () => JSON.stringify(WALLETS_ENVELOPE) };
    },
  });
  assert.equal(seen.length, 1);
  assert.ok(seen[0].endsWith('/api/v1/adapter/user/wallets'));
  assert.equal(payload.data.daily_credits.total_balance, 118.5);
});

test('parseWalletPools reads pools and balance from the payload (no invented numbers)', () => {
  const r = parseWalletPools(WALLETS_ENVELOPE, { remaining: 2100, now: Date.parse('2026-12-09T00:00:00Z') });
  assert.deepEqual(r.pools, [
    { kind: 'daily', remaining: 118.5, validTo: '2026-12-11T00:00:00Z' },
    { kind: 'long-term', remaining: 2000, validTo: null },
  ]);
  assert.equal(r.balance, 2118.5);
  // 最早批次是 2026-12-11 那两笔（同刻合并 118.5 + 8.5），过期那笔 0 余额跳过
  assert.equal(r.runsOutAt, '2026-12-11T00:00:00.000Z');
  assert.equal(r.runsOut, 127);
});

test('parseWalletPools merges wallets expiring at the same instant', () => {
  const r = parseWalletPools({
    data: {
      active_wallets: {
        wallets: [
          { balance: 3, valid_to: '2026-12-11T00:00:00Z' },
          { balance: 4, valid_to: '2026-12-11T00:00:00Z' },
          { balance: 5, valid_to: '2026-12-11T00:00:00Z' },
        ],
      },
    },
  }, { now: Date.parse('2026-12-09T00:00:00Z') });
  assert.equal(r.runsOutAt, '2026-12-11T00:00:00.000Z');
  assert.equal(r.runsOut, 12);
});

test('parseWalletPools clamps runsOut to the remaining balance', () => {
  const r = parseWalletPools(WALLETS_ENVELOPE, { remaining: 100, now: Date.parse('2026-12-09T00:00:00Z') });
  assert.equal(r.runsOut, 100);
  assert.equal(r.runsOutAt, '2026-12-11T00:00:00.000Z');
  // 钳制只影响 runsOut，不复算池子
  assert.equal(r.balance, 2118.5);
});

test('parseWalletPools skips already-expired wallets', () => {
  const r = parseWalletPools({
    data: {
      active_wallets: {
        wallets: [
          { balance: 50, valid_to: '2026-12-01T00:00:00Z' },
          { balance: 7, valid_to: '2026-12-20T00:00:00Z' },
        ],
      },
    },
  }, { now: Date.parse('2026-12-09T00:00:00Z') });
  assert.equal(r.runsOutAt, '2026-12-20T00:00:00.000Z');
  assert.equal(r.runsOut, 7);
});

test('missing valid_to yields runsOutAt null (next batch unknown), pools still parsed', () => {
  const r = parseWalletPools({
    data: {
      daily_credits: { total_balance: 12 },
      active_wallets: { wallets: [{ balance: 12 }] },
    },
  }, { remaining: 2100 });
  assert.equal(r.runsOutAt, null);
  assert.equal(r.runsOut, null);
  assert.equal(r.balance, 12);
  assert.equal(r.pools.length, 1);
});

test('parseWalletPools never throws on malformed payloads', () => {
  const empty = { balance: null, pools: [], runsOutAt: null, runsOut: null };
  for (const payload of [null, undefined, 'oops', 42, [], { data: 42 }, { data: { active_wallets: { wallets: 'x' } } }]) {
    assert.deepEqual(parseWalletPools(payload), empty);
  }
  // 池字段类型错乱也不能炸
  const r = parseWalletPools({ data: { daily_credits: 'nope', monthly_credits: { total_balance: 'NaN' } } });
  assert.deepEqual(r.pools, []);
  assert.equal(r.balance, null);
});

test('empty pools yield balance null, never 0', () => {
  const r = parseWalletPools({ data: { daily_credits: { total_balance: 0 }, monthly_credits: { total_balance: 0 } } });
  assert.equal(r.balance, null);
  assert.deepEqual(r.pools, []);
});

test('fetchAccountOverview attaches wallets for a Free personal account', async () => {
  const calls = [];
  const impl = routedFetch([
    ['account-context', { body: REAL_CONTEXT }],
    ['/user/wallets', { body: WALLETS_ENVELOPE }],
  ]);
  const r = await fetchAccountOverview('T', {
    fetchImpl: async (url, init) => { calls.push(url); return impl(url, init); },
  });
  assert.equal(r.quota.total, null);
  assert.equal(r.quota.used, null);
  // 余额仍然是 account-context 的 remaining —— 钱包不参与它
  assert.equal(r.quota.remaining, 2100);
  assert.equal(r.wallets.pools.length, 2);
  assert.equal(r.wallets.balance, 2118.5);
  assert.equal(calls.filter((u) => u.includes('/user/wallets')).length, 1);
});

test('wallets 500 does not degrade the balance', async () => {
  const impl = routedFetch([
    ['account-context', { body: REAL_CONTEXT }],
    ['/user/wallets', { status: 500, body: { code: 'ERR' } }],
  ]);
  const r = await fetchAccountOverview('T', { fetchImpl: impl });
  assert.equal(r.quota.remaining, 2100);
  assert.equal(r.degraded, false);
  assert.equal('wallets' in r, false);
});

test('wallets network failure does not degrade the balance', async () => {
  const impl = routedFetch([
    ['account-context', { body: REAL_CONTEXT }],
    ['/user/wallets', () => { throw new Error('ENOTFOUND'); }],
  ]);
  const r = await fetchAccountOverview('T', { fetchImpl: impl });
  assert.equal(r.quota.remaining, 2100);
  assert.equal('wallets' in r, false);
});

test('is_biz accounts never request wallets', async () => {
  const calls = [];
  const bizContext = {
    data: {
      user: { id: 'u', name: 'Biz User', is_biz: true },
      plan: { pid: 'subscription-team', name: 'Team' },
      quota: { total: null, used: null, remaining: 500, exceeded: false },
    },
  };
  const impl = routedFetch([['account-context', { body: bizContext }]]);
  const r = await fetchAccountOverview('T', {
    fetchImpl: async (url, init) => { calls.push(url); return impl(url, init); },
  });
  assert.equal(r.wallets, undefined);
  assert.equal(calls.filter((u) => u.includes('/user/wallets')).length, 0);
});

test('accounts with a real total never request wallets', async () => {
  const calls = [];
  const paidContext = {
    data: {
      user: { id: 'u', name: 'Paid', is_biz: false },
      plan: { pid: 'subscription-cn-pro', name: 'Pro' },
      quota: { total: 1000, used: 250, remaining: 750, exceeded: false },
    },
  };
  const impl = routedFetch([['account-context', { body: paidContext }]]);
  const r = await fetchAccountOverview('T', {
    fetchImpl: async (url, init) => { calls.push(url); return impl(url, init); },
  });
  assert.equal(r.quota.total, 1000);
  assert.equal(r.wallets, undefined);
  assert.equal(calls.filter((u) => u.includes('/user/wallets')).length, 0);
});
