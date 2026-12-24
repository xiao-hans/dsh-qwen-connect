import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, request as httpRequest } from 'node:http';
import { readFileSync } from 'node:fs';
import {
  qwenWorkWebStatus,
  qwenWorkStatusHandler,
  qwenWorkRefreshHandler,
  qwenWorkSettingsHandler,
  qwenWorkLoginStatusHandler,
  qwenWorkLoginDesktopReuseHandler,
  qwenWorkLogoutHandler,
  qwenWorkIdentitiesHandler,
  registerQwenWorkStatusRoute,
  webOriginGuard,
  trustedLocalRequest,
  safeMessage,
} from '../../lib/web-status.js';
import {
  QWENWORK_STATUS_PATH,
  QWENWORK_SETTINGS_PATH,
  QWENWORK_REFRESH_PATH,
} from '../../lib/status-paths.js';
import { createStatusCache } from '../../lib/status-cache.js';
import { createCatalogRefresher } from '../../lib/model-catalog.js';
import { getActiveCatalog, setActiveCatalog, resetCatalog } from '../../lib/models.js';
import { parseIdentitiesPayload } from '../../lib/identities.js';

function clock(start = 10_000) {
  let value = start;
  return {
    now: () => value,
    advance: (ms) => {
      value += ms;
    },
  };
}

function rawRequest(port, { method = 'GET', path = '/', headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      {
        host: '127.0.0.1',
        port,
        method,
        path,
        headers: { host: '127.0.0.1', ...headers },
      },
      (res) => {
        const chunks = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('end', () =>
          resolve({
            status: res.statusCode,
            headers: res.headers,
            text: Buffer.concat(chunks).toString('utf8'),
          }),
        );
      },
    );
    req.on('error', reject);
    req.end(body);
  });
}

async function withServer(handler, fn) {
  const server = createServer(handler);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  try {
    return await fn(port);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

function baseDeps(overrides = {}) {
  return {
    provider: 'qwenwork',
    getAccountContext: async () => ({
      user: { name: '测试账号' },
      quota: { remaining: 2100 },
      baseUrl: 'https://gateway.example.com/api',
    }),
    models: () => [{ id: 'flash', name: 'Flash' }],
    catalog: () => ({
      source: 'upstream',
      fetchedAt: '2026-12-08T00:00:00.000Z',
      stale: false,
      count: 1,
      nextRefreshInMs: 30_000,
    }),
    perf: () => ({
      samples: 2,
      ttftMs: 100,
      charsPerSec: 20,
      totalMs: 500,
      lastTtftMs: 90,
      lastCharsPerSec: 21,
    }),
    ...overrides,
  };
}

test('契约 v2：字段完整、缓存命中、诊断白名单与脱敏', async () => {
  const c = clock();
  const cache = createStatusCache({ now: c.now });
  let calls = 0;
  const deps = baseDeps({
    statusCache: cache,
    getAccountContext: async () => {
      calls += 1;
      return {
        user: { name: '测试账号' },
        quota: { remaining: 2100 },
        baseUrl: 'https://gateway.example.com/api',
      };
    },
    snapshotMetrics: () => ({
      chat: {
        window: 20,
        count: 3,
        ok: 2,
        err: 1,
        successRate: 2 / 3,
        ttft: { p50: 10, p90: 20, count: 3 },
        total: { p50: 100, p90: 200, count: 3 },
        stage: 'stream',
        lastError: { code: 'API_ERROR', stage: 'stream', at: 1 },
      },
      sse: { droppedFrames: 4, parseErrors: 1 },
      credential: { mode: 'dpapi', source: 'auth-v2.dat', lastMs: 7, cacheHit: true },
    }),
    snapshotDiagnostics: () => ({
      events: [
        {
          t: 1,
          event: 'chat.request',
          code: 'OK',
          stage: 'stream',
          token: 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.sig',
          url: 'https://evil.example.com/?token=abc',
          message: 'Bearer sk-secret',
        },
      ],
      dropped: 2,
    }),
    credentialCacheStats: () => ({ cache: { mode: 'dpapi', hits: 1, misses: 2, size: 1 } }),
    runtime: {
      pluginVersion: '0.2.9',
      platform: 'win32',
      node: 'v22.19.0',
      install: 'node_modules',
    },
  });

  let status;
  let firstStatus;
  for (let i = 0; i < 5; i += 1) {
    status = await qwenWorkWebStatus(deps);
    if (i === 0) firstStatus = status;
  }
  assert.equal(calls, 1, '15s 内 5 次 GET 只加载一次');
  assert.equal(typeof firstStatus.health.gateway.latencyMs, 'number');
  assert.equal(status.health.gateway.latencyMs, null, '缓存命中不得伪造网关延迟');
  c.advance(15_001);
  status = await qwenWorkWebStatus(deps);
  assert.equal(calls, 2, '第 6 次必须重新加载');
  assert.equal(status.schema, 2);
  assert.equal(status.status, 'signed-in');
  assert.equal(status.stale, false);
  assert.equal(typeof status.age, 'number');
  assert.equal(typeof status.checkedAt, 'number');
  assert.ok(Number.isFinite(status.checkedAt));
  assert.equal(status.perf.legacy, true);
  assert.equal(status.health.auth.state, 'ok');
  assert.equal(status.health.gateway.host, 'gateway.example.com');
  assert.equal(status.health.chat.count, 3);
  assert.equal(status.health.chat.droppedFrames, 4);
  assert.equal(status.health.catalog.source, 'upstream');
  assert.equal(status.health.catalog.stale, false);
  assert.equal(typeof status.health.catalog.fetchedAt, 'number');
  assert.equal(typeof status.health.gateway.lastCheckedAt, 'number');
  assert.equal(status.health.dpapi.cache.hits, 1);
  assert.equal(status.runtime.install, 'node_modules');
  assert.equal(status.metrics.chat.count, 3);
  assert.deepEqual(status.diagnostics.events, [
    { t: 1, event: 'chat.request', code: 'OK', stage: 'stream' },
  ]);
  assert.equal(status.diagnostics.dropped, 2);

  const text = JSON.stringify(status);
  assert.ok(!text.includes('eyJ'), 'JWT 不得出现在响应');
  assert.ok(!text.includes('Bearer '), 'Bearer 不得出现在响应');
  assert.ok(!text.includes('token='), 'token= 不得出现在响应');
  assert.ok(!text.includes('sk-secret'));
  assert.ok(!text.includes('evil.example.com'));
});

test('M7：invalidate 后状态 GET 必重载', async () => {
  const c = clock();
  const cache = createStatusCache({ now: c.now });
  let calls = 0;
  const deps = baseDeps({
    statusCache: cache,
    getAccountContext: async () => {
      calls += 1;
      return { user: { name: `第${calls}次` } };
    },
  });

  await qwenWorkWebStatus(deps);
  await qwenWorkWebStatus(deps);
  assert.equal(calls, 1);
  cache.invalidate('account', 'manual');
  const after = await qwenWorkWebStatus(deps);
  assert.equal(calls, 2);
  assert.equal(after.nickname, '第2次');
});

test('上游失败：staleOnErrorMs 内 200 + stale，超期后错误分级', async () => {
  const c = clock();
  const cache = createStatusCache({ ttlMs: 15_000, staleOnErrorMs: 60_000, now: c.now });
  let fail = false;
  const deps = baseDeps({
    statusCache: cache,
    getAccountContext: async () => {
      if (fail) {
        throw Object.assign(new Error('upstream down'), {
          code: 'API_ERROR',
          retryable: true,
        });
      }
      return { user: { name: '旧账号' }, quota: { remaining: 10 } };
    },
  });

  await qwenWorkWebStatus(deps);
  c.advance(15_001);
  fail = true;
  const stale = await qwenWorkWebStatus(deps);
  assert.equal(stale.status, 'signed-in');
  assert.equal(stale.stale, true);
  assert.equal(stale.remaining, 10);

  c.advance(60_000);
  const expired = await qwenWorkWebStatus(deps);
  assert.equal(expired.status, 'signed-in');
  assert.equal(expired.degraded, true);
  assert.equal(expired.error.code, 'API_ERROR');
  assert.ok(!('remaining' in expired), '超期后不得再返回旧额度');
});

test('Origin 矩阵：POST 必须有环回 Origin；GET 无 Origin 必须有 same-origin', () => {
  assert.equal(
    webOriginGuard({ method: 'POST', headers: { host: '127.0.0.1', origin: 'http://127.0.0.1' } }),
    true,
  );
  assert.equal(webOriginGuard({ method: 'POST', headers: { host: '127.0.0.1' } }), false);
  assert.equal(
    webOriginGuard({
      method: 'POST',
      headers: { host: '127.0.0.1', origin: 'https://evil.example.com' },
    }),
    false,
  );
  assert.equal(
    webOriginGuard({
      method: 'GET',
      headers: { host: '127.0.0.1', 'sec-fetch-site': 'same-origin' },
    }),
    true,
  );
  assert.equal(webOriginGuard({ method: 'GET', headers: { host: '127.0.0.1' } }), false);
  assert.equal(
    webOriginGuard({
      method: 'GET',
      headers: { host: '127.0.0.1', 'sec-fetch-site': 'none' },
    }),
    false,
  );
  assert.equal(
    webOriginGuard({
      method: 'GET',
      headers: { host: '127.0.0.1', origin: 'https://evil.example.com' },
    }),
    false,
  );
});

/**
 * DSH Desktop 主进程转发请求的真实头形态：渲染层页面 origin 是
 * `dsh-app://app`，请求经 Electron `protocol.handle` 交给主进程
 * `forwardWebRequest()` 转发到环回 webserver，该函数删掉 Origin 与
 * Sec-Fetch-Site，再写回宿主认证 cookie（`dsh-auth-*`）。
 */
const desktopForwardedHeaders = (extra = {}) => ({
  'user-agent': 'Mozilla/5.0 (Windows NT 10.0) Electron/39.0.0',
  cookie: 'dsh-auth-abc=nonce',
  ...extra,
});

test('Origin 矩阵：DSH Desktop 转发签名与跨站形态区分正确', () => {
  const forwardedGet = { method: 'GET', headers: { host: '127.0.0.1', ...desktopForwardedHeaders() } };
  const forwardedPost = { method: 'POST', headers: { host: '127.0.0.1', ...desktopForwardedHeaders() } };
  // 转发请求本身不满足严格门禁，但应命中可信豁免。
  assert.equal(webOriginGuard(forwardedGet), false);
  assert.equal(trustedLocalRequest(forwardedGet), true);
  assert.equal(trustedLocalRequest(forwardedPost), true);
  // 多 Cookie 混排时，只要带 dsh-auth-* 即算宿主转发。
  assert.equal(
    trustedLocalRequest({
      method: 'GET',
      headers: {
        host: '127.0.0.1',
        ...desktopForwardedHeaders({ cookie: 'theme=dark; dsh-auth-xyz=1; lang=zh' }),
      },
    }),
    true,
  );
  // 缺 cookie：不是转发层写回的请求，拒绝。
  assert.equal(
    trustedLocalRequest({
      method: 'GET',
      headers: {
        host: '127.0.0.1',
        'user-agent': 'Mozilla/5.0 (Windows NT 10.0) Electron/39.0.0',
      },
    }),
    false,
  );
  // 只有非宿主的普通 Cookie：不算转发。
  assert.equal(
    trustedLocalRequest({
      method: 'GET',
      headers: { host: '127.0.0.1', ...desktopForwardedHeaders({ cookie: 'theme=dark' }) },
    }),
    false,
  );
  // 跨站 fetch：带 sec-fetch-site，永不命中豁免。
  assert.equal(
    trustedLocalRequest({
      method: 'POST',
      headers: {
        host: '127.0.0.1',
        ...desktopForwardedHeaders({ 'sec-fetch-site': 'cross-site' }),
      },
    }),
    false,
  );
  // 带 Origin 的浏览器请求：仍然走严格门禁，不命中豁免。
  assert.equal(
    trustedLocalRequest({
      method: 'GET',
      headers: {
        host: '127.0.0.1',
        ...desktopForwardedHeaders({ origin: 'https://evil.example.com' }),
      },
    }),
    false,
  );
  // 旧兼容路径与严格路径保持原判定。
  assert.equal(trustedLocalRequest({ method: 'GET', headers: { host: '127.0.0.1' } }), true);
  assert.equal(
    trustedLocalRequest({
      method: 'GET',
      headers: { host: '127.0.0.1', 'sec-fetch-site': 'same-origin' },
    }),
    true,
  );
});

test('状态路由：浏览器形 GET 无 Origin/无 same-origin 返回 403', async () => {
  const handler = qwenWorkStatusHandler(baseDeps());
  await withServer(handler, async (port) => {
    const rejected = await rawRequest(port, {
      headers: { 'user-agent': 'Mozilla/5.0' },
    });
    assert.equal(rejected.status, 403);
    assert.equal(JSON.parse(rejected.text).code, 'FORBIDDEN_ORIGIN');

    const ok = await rawRequest(port, {
      headers: { 'user-agent': 'Mozilla/5.0', 'sec-fetch-site': 'same-origin' },
    });
    assert.equal(ok.status, 200);

    const evil = await rawRequest(port, {
      headers: { 'user-agent': 'Mozilla/5.0', origin: 'https://evil.example.com' },
    });
    assert.equal(evil.status, 403);
  });
});

test('状态路由：DSH Desktop 转发 GET 放行（回归：卡片 HTTP 403）', async () => {
  const handler = qwenWorkStatusHandler(baseDeps());
  await withServer(handler, async (port) => {
    const forwarded = await rawRequest(port, { headers: desktopForwardedHeaders() });
    assert.equal(forwarded.status, 200);
    assert.equal(JSON.parse(forwarded.text).provider, 'qwenwork');

    // 同形态但缺 cookie 的请求不是转发层产物，仍然 403。
    const noCookieHeaders = desktopForwardedHeaders();
    delete noCookieHeaders.cookie;
    const noCookie = await rawRequest(port, { headers: noCookieHeaders });
    assert.equal(noCookie.status, 403);
  });
});

test('/refresh：DSH Desktop 转发 POST 不再被来源门禁拒绝', async () => {
  const deps = baseDeps({
    ctxId: 'ctx-forwarded',
    statusCache: createStatusCache({ now: () => 1_000 }),
    refreshCatalog: async () => {},
    invalidateStatus: () => {},
  });
  const handler = qwenWorkRefreshHandler(deps);
  await withServer(handler, async (port) => {
    const body = JSON.stringify({ targets: ['catalog'] });
    const forwarded = await rawRequest(port, {
      method: 'POST',
      headers: {
        ...desktopForwardedHeaders({ 'content-type': 'application/json' }),
        'content-length': String(Buffer.byteLength(body)),
      },
      body,
    });
    assert.notEqual(forwarded.status, 403);
    assert.notEqual(JSON.parse(forwarded.text).code, 'FORBIDDEN_ORIGIN');
  });
});

test('/refresh：按 ctxId:target 限流，且不触发 token 刷新', async () => {
  let accountLoads = 0;
  let catalogLoads = 0;
  let tokenRefreshes = 0;
  const invalidated = [];
  const deps = baseDeps({
    ctxId: 'ctx-a',
    statusCache: createStatusCache({ now: () => 1_000 }),
    getAccountContext: async () => {
      accountLoads += 1;
      return { user: { name: 'n' } };
    },
    refreshCatalog: async () => {
      catalogLoads += 1;
    },
    invalidateStatus: (reason, key) => invalidated.push({ reason, key }),
    invalidateCredential: () => {},
    refreshToken: () => {
      tokenRefreshes += 1;
    },
  });
  const handler = qwenWorkRefreshHandler(deps);

  await withServer(handler, async (port) => {
    const headers = {
      origin: 'http://127.0.0.1',
      'content-type': 'application/json',
    };
    const first = await rawRequest(port, {
      method: 'POST',
      path: QWENWORK_REFRESH_PATH,
      headers,
      body: JSON.stringify({ targets: ['account'] }),
    });
    assert.equal(first.status, 200);
    assert.deepEqual(JSON.parse(first.text).refreshed, ['account']);
    assert.equal(accountLoads, 1);

    deps.ctxId = 'ctx-b';
    const otherContext = await rawRequest(port, {
      method: 'POST',
      path: QWENWORK_REFRESH_PATH,
      headers,
      body: JSON.stringify({ targets: ['account'] }),
    });
    assert.equal(otherContext.status, 200, '限流键必须包含 ctxId');
    assert.equal(accountLoads, 2);

    deps.ctxId = 'ctx-a';
    const limited = await rawRequest(port, {
      method: 'POST',
      path: QWENWORK_REFRESH_PATH,
      headers,
      body: JSON.stringify({ targets: ['account'] }),
    });
    assert.equal(limited.status, 429);
    const limitedBody = JSON.parse(limited.text);
    assert.equal(limitedBody.code, 'RATE_LIMITED');
    assert.ok(limitedBody.retryAfterMs > 0);
    assert.equal(accountLoads, 2, '限流期间不得再次加载');

    const catalog = await rawRequest(port, {
      method: 'POST',
      path: QWENWORK_REFRESH_PATH,
      headers,
      body: JSON.stringify({ targets: ['catalog'] }),
    });
    assert.equal(catalog.status, 200);
    assert.equal(catalogLoads, 1, 'catalog 是独立限流键');
  });

  assert.equal(tokenRefreshes, 0, '刷新端点不得触发 token 刷新');
  assert.ok(invalidated.some((entry) => entry.key === 'account'));
});

test('/refresh：POST 无 Origin 或外部 Origin 一律 403', async () => {
  const handler = qwenWorkRefreshHandler(baseDeps());
  await withServer(handler, async (port) => {
    const noOrigin = await rawRequest(port, {
      method: 'POST',
      path: QWENWORK_REFRESH_PATH,
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ targets: ['account'] }),
    });
    assert.equal(noOrigin.status, 403);

    const evil = await rawRequest(port, {
      method: 'POST',
      path: QWENWORK_REFRESH_PATH,
      headers: { origin: 'https://evil.example.com', 'content-type': 'application/json' },
      body: JSON.stringify({ targets: ['account'] }),
    });
    assert.equal(evil.status, 403);
  });
});

test('settings 成功写回后立即失效状态缓存（M7）', async () => {
  const cache = createStatusCache({ now: () => 1_000 });
  let accountLoads = 0;
  const statusDeps = baseDeps({
    statusCache: cache,
    getAccountContext: async () => {
      accountLoads += 1;
      return { user: { name: `n${accountLoads}` } };
    },
  });
  const settingsDeps = {
    setPreferences: () => ({ persisted: true }),
    invalidateStatus: (reason, key) => cache.invalidate(key, reason),
  };
  const settingsHandler = qwenWorkSettingsHandler(settingsDeps);

  await qwenWorkWebStatus(statusDeps);
  assert.equal(accountLoads, 1);
  await withServer(settingsHandler, async (port) => {
    const res = await rawRequest(port, {
      method: 'POST',
      path: QWENWORK_SETTINGS_PATH,
      headers: {
        origin: 'http://127.0.0.1',
        'content-type': 'application/json',
      },
      body: JSON.stringify({ disabledModels: ['flash'] }),
    });
    assert.equal(res.status, 200);
  });
  await qwenWorkWebStatus(statusDeps);
  assert.equal(accountLoads, 2, '写回后下一次读必须重载');
});

test('两个 statusCache 实例互不命中', async () => {
  let sharedLoads = 0;
  const load = async () => {
    sharedLoads += 1;
    return { user: { name: `n${sharedLoads}` } };
  };
  const a = baseDeps({
    statusCache: createStatusCache({ now: () => 1_000 }),
    getAccountContext: load,
  });
  const b = baseDeps({
    statusCache: createStatusCache({ now: () => 1_000 }),
    getAccountContext: load,
  });

  await qwenWorkWebStatus(a);
  await qwenWorkWebStatus(a);
  await qwenWorkWebStatus(b);
  await qwenWorkWebStatus(b);
  assert.equal(sharedLoads, 2, '每个实例各加载一次');
});

test('statusCache 工厂对同一份 deps 只创建一次', async () => {
  let factoryCalls = 0;
  const cache = createStatusCache({ now: () => 1_000 });
  const deps = baseDeps({
    statusCache: () => {
      factoryCalls += 1;
      return cache;
    },
  });

  await qwenWorkWebStatus(deps);
  await qwenWorkWebStatus(deps);
  assert.equal(factoryCalls, 1);
});

test('register 注册 status/settings/refresh，且不反向 import index.js', () => {
  const mounts = [];
  const ctx = {
    webServer: {
      register(route) {
        mounts.push(route.path);
        return () => {};
      },
    },
  };
  registerQwenWorkStatusRoute(ctx, baseDeps({ setPreferences: () => ({}) }));
  assert.ok(mounts.includes(QWENWORK_STATUS_PATH));
  assert.ok(mounts.includes(QWENWORK_SETTINGS_PATH));
  assert.ok(mounts.includes(QWENWORK_REFRESH_PATH));

  const source = readFileSync(new URL('../../lib/web-status.js', import.meta.url), 'utf8');
  assert.equal(/from\s+['"]\.\/index\.js['"]/.test(source), false, 'O2：不得反向 import index.js');
});

test('safeMessage 兜底脱敏 JWT/Bearer/token=', () => {
  const out = safeMessage(
    'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.sig Bearer sk-abc token=xyz',
  );
  assert.ok(!out.includes('eyJ'));
  assert.ok(!out.includes('sk-abc'));
  assert.ok(!out.includes('xyz'));
  assert.ok(!out.includes('Bearer'));
  assert.ok(!out.includes('token='));
});

// ------------------------------------------------- 额度三分支的状态负载

const WALLETS_SIDE = {
  balance: 2118.5,
  pools: [
    { kind: 'daily', remaining: 118.5, validTo: '2026-12-11T00:00:00Z' },
    { kind: 'long-term', remaining: 2000, validTo: null },
  ],
  runsOutAt: '2026-12-11T00:00:00.000Z',
  runsOut: 127,
};

test('三分支状态负载：有 total → 进度窗字段齐全且无 pools', async () => {
  const handler = qwenWorkStatusHandler(
    baseDeps({
      getAccountContext: async () => ({
        user: { name: '付费账号' },
        plan: { name: 'Pro' },
        quota: { remaining: 750, total: 1000, used: 250 },
      }),
    }),
  );
  await withServer(handler, async (port) => {
    const res = await rawRequest(port, { path: QWENWORK_STATUS_PATH });
    assert.equal(res.status, 200);
    const body = JSON.parse(res.text);
    assert.equal(body.schema, 2);
    assert.equal(body.total, 1000);
    assert.equal(body.used, 250);
    assert.equal(body.remaining, 750);
    assert.equal(body.pools, undefined);
    assert.equal(body.runsOutAt, undefined);
    assert.equal(body.usedPercentage === undefined || body.usedPercentage === 25, true);
  });
});

test('三分支状态负载：total 为 null → 余额 + 池 + 下一批到期，used 保持缺失', async () => {
  const handler = qwenWorkStatusHandler(
    baseDeps({
      getAccountContext: async () => ({
        user: { name: '个人账号' },
        plan: { name: 'Free' },
        quota: { remaining: 2100, total: null, used: null, exceeded: false },
        wallets: WALLETS_SIDE,
      }),
    }),
  );
  await withServer(handler, async (port) => {
    const res = await rawRequest(port, { path: QWENWORK_STATUS_PATH });
    const body = JSON.parse(res.text);
    assert.equal(body.remaining, 2100);
    assert.equal('used' in body, false, 'null 不许变成 0');
    assert.equal('total' in body, false, 'null 不许变成 0');
    assert.deepEqual(body.pools, [
      { kind: 'daily', remaining: 118.5 },
      { kind: 'long-term', remaining: 2000 },
    ]);
    assert.equal(body.runsOutAt, '2026-12-11T00:00:00.000Z');
    assert.equal(body.runsOut, 127);
    assert.equal(body.exceeded, false);
    // 脱敏不受新增字段影响
    assert.ok(!res.text.includes('eyJ'));
  });
});

test('三分支状态负载：exceeded → 标志下发而 used 仍由渲染层决定', async () => {
  const handler = qwenWorkStatusHandler(
    baseDeps({
      getAccountContext: async () => ({
        user: { name: '个人账号' },
        plan: { name: 'Free' },
        quota: { remaining: 0, total: null, used: null, exceeded: true },
      }),
    }),
  );
  await withServer(handler, async (port) => {
    const res = await rawRequest(port, { path: QWENWORK_STATUS_PATH });
    const body = JSON.parse(res.text);
    assert.equal(body.remaining, 0);
    assert.equal(body.exceeded, true);
    assert.equal('used' in body, false, '数据层不得把 used 改成 100');
    assert.equal(body.pools, undefined);
  });
});

test('/refresh：405 带 Allow: POST 且把 AbortSignal 传入上游加载', async () => {
  let receivedSignal = null;
  const deps = baseDeps({
    refreshCatalog: async (opts) => {
      receivedSignal = opts?.signal ?? null;
    },
  });
  await withServer(qwenWorkRefreshHandler(deps), async (port) => {
    const badMethod = await rawRequest(port, { method: 'GET', path: QWENWORK_REFRESH_PATH });
    assert.equal(badMethod.status, 405);
    assert.equal(badMethod.headers.allow, 'POST');

    const ok = await rawRequest(port, {
      method: 'POST',
      path: QWENWORK_REFRESH_PATH,
      headers: { origin: 'http://127.0.0.1', 'content-type': 'application/json' },
      body: JSON.stringify({ targets: ['catalog'] }),
    });
    assert.equal(ok.status, 200);
    assert.ok(receivedSignal instanceof AbortSignal, '应传入请求级 AbortSignal');
    assert.equal(receivedSignal.aborted, false, '正常完成时 signal 不应被提前中止');
  });
});

test('settings：超限载荷返回 413 且客户端中途断开时中止信号', async () => {
  const settingsHandler = qwenWorkSettingsHandler({ setPreferences: () => ({ persisted: true }) });
  await withServer(settingsHandler, async (port) => {
    const oversized = await rawRequest(port, {
      method: 'POST',
      path: QWENWORK_SETTINGS_PATH,
      headers: { origin: 'http://127.0.0.1', 'content-type': 'application/json' },
      body: JSON.stringify({ defaultModel: 'x'.repeat(10_000) }),
    });
    assert.equal(oversized.status, 413);
  });

  let seenSignal = null;
  let releaseUpstream;
  const slowHandler = qwenWorkStatusHandler(
    baseDeps({
      getAccountContext: (opts) => {
        seenSignal = opts?.signal ?? null;
        return new Promise((resolve) => {
          releaseUpstream = () => resolve({ user: { name: 'late' } });
        });
      },
    }),
  );
  await withServer(slowHandler, async (port) => {
    const req = httpRequest({
      host: '127.0.0.1',
      port,
      method: 'GET',
      path: QWENWORK_STATUS_PATH,
      headers: { host: '127.0.0.1' },
    });
    req.on('error', () => {});
    req.end();
    for (let i = 0; i < 40 && seenSignal === null; i += 1) {
      await new Promise((r) => setTimeout(r, 5));
    }
    assert.ok(seenSignal instanceof AbortSignal);
    req.destroy();
    for (let i = 0; i < 40 && !seenSignal.aborted; i += 1) {
      await new Promise((r) => setTimeout(r, 5));
    }
    assert.equal(seenSignal.aborted, true, '客户端提前关闭连接应触发 reqAbort');
    releaseUpstream?.();
  });
});

test('/refresh：catalogRefresher 返回 stale:true 时报告 500 REFRESH_FAILED 并保留旧目录', async () => {
  resetCatalog();
  const seeded = [
    {
      id: 'kept-model',
      shortName: '保留模型',
      billingRate: 0.5,
      supportsImages: true,
      contextWindow: 1_000_000,
      maxTokens: 32000,
      isDefault: true,
    },
  ];
  assert.equal(setActiveCatalog(seeded), true);

  const refresher = createCatalogRefresher({
    getCredential: async () => {
      throw new Error('offline fixture Bearer secret-token-xyz');
    },
    logger: { warn() {} },
  });
  const handler = qwenWorkRefreshHandler({
    refreshCatalog: () => refresher.refresh({ force: true }),
  });

  try {
    await withServer(handler, async (port) => {
      const res = await rawRequest(port, {
        method: 'POST',
        path: QWENWORK_REFRESH_PATH,
        headers: { origin: 'http://127.0.0.1', 'content-type': 'application/json' },
        body: JSON.stringify({ targets: ['catalog'] }),
      });
      assert.equal(res.status, 500);
      const body = JSON.parse(res.text);
      assert.equal(body.ok, false);
      assert.equal(body.code, 'REFRESH_FAILED');
      assert.equal(body.target, 'catalog');
      assert.ok(body.error.includes('offline fixture'));
      assert.equal(body.error.includes('secret-token-xyz'), false, '错误信息必须脱敏');
    });
    assert.equal(refresher.getMeta().stale, true);
    assert.deepEqual(getActiveCatalog().map((m) => m.id), ['kept-model']);

    // 成功路径（stale: false）仍返回 200 ok: true
    const okHandler = qwenWorkRefreshHandler({
      refreshCatalog: async () => ({ source: 'upstream', stale: false, count: 1 }),
    });
    await withServer(okHandler, async (port) => {
      const okRes = await rawRequest(port, {
        method: 'POST',
        path: QWENWORK_REFRESH_PATH,
        headers: { origin: 'http://127.0.0.1', 'content-type': 'application/json' },
        body: JSON.stringify({ targets: ['catalog'] }),
      });
      assert.equal(okRes.status, 200);
      const okBody = JSON.parse(okRes.text);
      assert.equal(okBody.ok, true);
      assert.deepEqual(okBody.refreshed, ['catalog']);
    });
  } finally {
    refresher.dispose();
    resetCatalog();
  }
});

test('/refresh：组合刷新 account+catalog 按缓存键去重失效，保留新账号缓存且仅加载 1 次', async () => {
  const cache = createStatusCache({ now: () => 1_000 });
  let accountLoads = 0;
  let catalogLoads = 0;
  let invalidateStatusCalls = 0;
  let invalidateCredentialCalls = 0;
  const deps = baseDeps({
    ctxId: 'combo-ok',
    statusCache: cache,
    getAccountContext: async () => {
      accountLoads += 1;
      if (accountLoads > 1) throw new Error('unexpected second load');
      return { user: { name: 'Alice' } };
    },
    refreshCatalog: async () => {
      catalogLoads += 1;
      return { source: 'upstream', stale: false, count: 1 };
    },
    invalidateStatus: () => {
      invalidateStatusCalls += 1;
    },
    invalidateCredential: () => {
      invalidateCredentialCalls += 1;
    },
  });
  const handler = qwenWorkRefreshHandler(deps);

  await withServer(handler, async (port) => {
    const res = await rawRequest(port, {
      method: 'POST',
      path: QWENWORK_REFRESH_PATH,
      headers: { origin: 'http://127.0.0.1', 'content-type': 'application/json' },
      body: JSON.stringify({ targets: ['account', 'catalog'] }),
    });
    assert.equal(res.status, 200);
    assert.deepEqual(JSON.parse(res.text).refreshed, ['account', 'catalog']);
  });
  assert.equal(accountLoads, 1);
  assert.equal(catalogLoads, 1);
  assert.equal(invalidateStatusCalls, 1);
  assert.equal(invalidateCredentialCalls, 1);

  const status = await qwenWorkWebStatus(deps);
  assert.equal(status.status, 'signed-in');
  assert.equal(status.nickname, 'Alice');
  assert.equal(accountLoads, 1, '紧随其后的 GET /status 必须命中同轮刚写入的账号缓存');
});

test('/refresh：组合刷新中 catalog 失败时，仍保留同轮刚刷新的账号缓存', async () => {
  const cache = createStatusCache({ now: () => 1_000 });
  let accountLoads = 0;
  const deps = baseDeps({
    ctxId: 'combo-fail',
    statusCache: cache,
    getAccountContext: async () => {
      accountLoads += 1;
      if (accountLoads > 1) throw new Error('unexpected second load');
      return { user: { name: 'Bob' } };
    },
    refreshCatalog: async () => ({
      source: 'upstream',
      stale: true,
      error: 'catalog offline',
    }),
    invalidateCredential: () => {},
  });
  const handler = qwenWorkRefreshHandler(deps);

  await withServer(handler, async (port) => {
    const res = await rawRequest(port, {
      method: 'POST',
      path: QWENWORK_REFRESH_PATH,
      headers: { origin: 'http://127.0.0.1', 'content-type': 'application/json' },
      body: JSON.stringify({ targets: ['account', 'catalog'] }),
    });
    assert.equal(res.status, 500);
    const body = JSON.parse(res.text);
    assert.equal(body.code, 'REFRESH_FAILED');
    assert.equal(body.target, 'catalog');
  });

  const status = await qwenWorkWebStatus(deps);
  assert.equal(status.status, 'signed-in');
  assert.equal(status.nickname, 'Bob');
  assert.equal(accountLoads, 1, 'catalog 失败后 GET /status 仍不得重复加载账号');
});

test('DSH 0.3 peer 鉴权矩阵：owner 放行，非 owner 强制 403，无 peer 回落环回门禁', async () => {
  const {
    authorizeWebRequest,
    qwenWorkStatusHandler,
    qwenWorkLoginStartHandler,
    qwenWorkLoginStatusHandler,
    qwenWorkLoginPatHandler,
    qwenWorkLoginDesktopReuseHandler,
    qwenWorkLogoutHandler,
    qwenWorkIdentitiesHandler,
    qwenWorkIdentitiesSwitchHandler,
  } = await import('../../lib/web-status.js');

  const bareReq = { method: 'GET', headers: { host: 'evil.example.com' }, socket: { remoteAddress: '10.0.0.2' } };
  assert.equal(authorizeWebRequest(bareReq, { principal: { kind: 'owner' } }), true, 'DSH 0.3 owner 放行');
  assert.equal(authorizeWebRequest(bareReq, { principal: { kind: 'guest' } }), false, '非 owner 必须 403');
  assert.equal(authorizeWebRequest(bareReq, {}), false, 'peer 缺 principal 必须 403');

  const spoofedLoopback = {
    method: 'POST',
    headers: {
      host: '127.0.0.1:3000',
      origin: 'http://127.0.0.1:3000',
      cookie: 'dsh-auth-abc=secret',
    },
    socket: { remoteAddress: '127.0.0.1' },
  };
  assert.equal(authorizeWebRequest(spoofedLoopback, { principal: { kind: 'anonymous' } }), false, '有 peer 且非 owner 时绝不回落 Cookie/Origin');
  assert.equal(authorizeWebRequest(spoofedLoopback, undefined), true, 'peer === undefined 回落旧环回门禁');

  // 直接用 handler 校验 3 参数 (req, res, peer) 行为 + 7 条新路由契约 + ?site=intl 分发
  const makeMockRes = () => {
    const out = { status: 0, headers: {}, body: '', writableEnded: false, destroyed: false };
    out.writeHead = (s, h = {}) => { out.status = s; out.headers = h; };
    out.end = (chunk = '') => { out.body = String(chunk); out.writableEnded = true; };
    out.on = () => {};
    out.once = () => {};
    out.removeListener = () => {};
    return out;
  };
  const makeMockReq = (method, url, body) => {
    const req = {
      method,
      url,
      headers: { host: 'example.test', 'content-type': 'application/json' },
      socket: { remoteAddress: '10.0.0.9' },
      on(ev, cb) {
        if (ev === 'data' && body !== undefined) cb(Buffer.from(JSON.stringify(body)));
        if (ev === 'end') queueMicrotask(cb);
        return req;
      },
      once() { return req; },
      removeListener() { return req; },
      destroy() {},
    };
    return req;
  };

  const calls = [];
  const makeSiteDeps = (siteId) => ({
    ...baseDeps({
      siteId,
      getAuthMeta: async () => ({
        siteId,
        authSource: siteId === 'cn' ? 'desktop-app' : 'device-flow',
        gatewayOrigin: siteId === 'cn' ? 'https://gateway.qwenwork.cn' : 'https://gateway.qwenwork.ai',
        desktopReusePaused: false,
        desktopAppError: null,
      }),
    }),
    startBrowserLogin: async ({ gatewayOrigin }) => {
      calls.push({ op: 'login/start', siteId, gatewayOrigin });
      if (gatewayOrigin === 'http://bad.example') {
        throw Object.assign(new Error('invalid'), { code: 'INVALID_GATEWAY_ORIGIN' });
      }
      return { phase: 'polling', url: `${gatewayOrigin ?? 'https://gateway.qwenwork.cn'}/device/selectAccounts` };
    },
    getLoginStatus: () => ({ phase: 'polling', url: 'https://gateway.qwenwork.cn/device/selectAccounts' }),
    loginWithPat: async ({ personalToken, gatewayOrigin }) => {
      calls.push({ op: 'login/pat', siteId, hasToken: Boolean(personalToken), gatewayOrigin });
      return { authSource: 'pat', gatewayOrigin: gatewayOrigin ?? 'https://gateway.qwenwork.ai', credential: { user: { name: 'Tester' } } };
    },
    enableDesktopReuse: async () => {
      calls.push({ op: 'desktop-reuse', siteId });
      return siteId === 'cn' ? { ok: true, authSource: 'desktop-app' } : { ok: false, error: 'cn only' };
    },
    logout: async () => {
      calls.push({ op: 'logout', siteId });
    },
    listIdentities: async () => [{ target: 'c', userId: 'u1', current: true, status: 'active' }],
    switchIdentity: async (target) => {
      calls.push({ op: 'switch', siteId, target });
      return { authSource: 'identity-switch', gatewayOrigin: 'https://gateway.qwenwork.cn' };
    },
  });
  const multiDeps = { forSite: (s) => makeSiteDeps(s) };
  const ownerPeer = { principal: { kind: 'owner' } };
  const guestPeer = { principal: { kind: 'guest' } };

  // status: non-owner -> 403, owner intl -> 200 with siteId='intl'
  const r403 = makeMockRes();
  await qwenWorkStatusHandler(multiDeps)(makeMockReq('GET', '/plugins/dsh-qwen-connect/status?site=intl'), r403, guestPeer);
  assert.equal(r403.status, 403);

  const rStatus = makeMockRes();
  await qwenWorkStatusHandler(multiDeps)(makeMockReq('GET', '/plugins/dsh-qwen-connect/status?site=intl'), rStatus, ownerPeer);
  assert.equal(rStatus.status, 200);
  const statusJson = JSON.parse(rStatus.body);
  assert.equal(statusJson.siteId, 'intl');
  assert.equal(statusJson.authSource, 'device-flow');
  assert.deepEqual(statusJson.sites, ['cn', 'intl']);

  // login/start valid enterprise domain & invalid http://
  const rStart = makeMockRes();
  await qwenWorkLoginStartHandler(multiDeps)(
    makeMockReq('POST', '/plugins/dsh-qwen-connect/login/start?site=cn', { gatewayOrigin: 'https://corp.vpc.qwenwork.cn' }),
    rStart,
    ownerPeer,
  );
  assert.equal(rStart.status, 200);
  const rBad = makeMockRes();
  await qwenWorkLoginStartHandler(multiDeps)(
    makeMockReq('POST', '/plugins/dsh-qwen-connect/login/start?site=cn', { gatewayOrigin: 'http://bad.example' }),
    rBad,
    ownerPeer,
  );
  assert.equal(rBad.status, 400);

  // login/status
  const rPoll = makeMockRes();
  await qwenWorkLoginStatusHandler(multiDeps)(makeMockReq('GET', '/plugins/dsh-qwen-connect/login/status?site=cn'), rPoll, ownerPeer);
  assert.equal(rPoll.status, 200);
  assert.equal(JSON.parse(rPoll.body).phase, 'polling');

  // login/pat: must not echo secret token
  const secretPat = 'qw-pat-super-secret-value';
  const rPat = makeMockRes();
  await qwenWorkLoginPatHandler(multiDeps)(
    makeMockReq('POST', '/plugins/dsh-qwen-connect/login/pat?site=intl', { personalToken: secretPat }),
    rPat,
    ownerPeer,
  );
  assert.equal(rPat.status, 200);
  assert.equal(rPat.body.includes(secretPat), false, 'PAT 响应绝不得回显明文令牌');

  // desktop-reuse cn ok, intl 409
  const rReuseCn = makeMockRes();
  await qwenWorkLoginDesktopReuseHandler(multiDeps)(makeMockReq('POST', '/plugins/dsh-qwen-connect/login/desktop-reuse?site=cn'), rReuseCn, ownerPeer);
  assert.equal(rReuseCn.status, 200);
  const rReuseIntl = makeMockRes();
  await qwenWorkLoginDesktopReuseHandler(multiDeps)(makeMockReq('POST', '/plugins/dsh-qwen-connect/login/desktop-reuse?site=intl'), rReuseIntl, ownerPeer);
  assert.equal(rReuseIntl.status, 409);

  // logout cn -> desktopReusePaused=true
  const rLogout = makeMockRes();
  await qwenWorkLogoutHandler(multiDeps)(makeMockReq('POST', '/plugins/dsh-qwen-connect/logout?site=cn'), rLogout, ownerPeer);
  assert.equal(rLogout.status, 200);
  assert.equal(JSON.parse(rLogout.body).desktopReusePaused, true);

  // identities list & switch validation
  const rIds = makeMockRes();
  await qwenWorkIdentitiesHandler(multiDeps)(makeMockReq('GET', '/plugins/dsh-qwen-connect/identities?site=cn'), rIds, ownerPeer);
  assert.equal(rIds.status, 200);
  assert.equal(JSON.parse(rIds.body).identities.length, 1);

  const rSwBad = makeMockRes();
  await qwenWorkIdentitiesSwitchHandler(multiDeps)(
    makeMockReq('POST', '/plugins/dsh-qwen-connect/identities/switch?site=cn', { target: 'biz' }),
    rSwBad,
    ownerPeer,
  );
  assert.equal(rSwBad.status, 400);

  const rSwOk = makeMockRes();
  await qwenWorkIdentitiesSwitchHandler(multiDeps)(
    makeMockReq('POST', '/plugins/dsh-qwen-connect/identities/switch?site=cn', { target: 'biz', teamId: 't1' }),
    rSwOk,
    ownerPeer,
  );
  assert.equal(rSwOk.status, 200);
  assert.ok(calls.some((c) => c.op === 'login/pat' && c.siteId === 'intl'));
  assert.ok(calls.some((c) => c.op === 'switch' && c.target.teamId === 't1'));
});

test('回归 #1/#2：DELETE /login/status 取消后端登录；identities 路由解包并白名单脱敏', async () => {
  const mkReq = (method, url) => ({
    method,
    url,
    headers: { host: '127.0.0.1' },
    on() {},
    once() {},
    removeListener() {},
  });
  const mkRes = () => ({
    status: 200,
    headers: {},
    body: '',
    writeHead(s, h = {}) {
      this.status = s;
      this.headers = h;
    },
    end(b) {
      this.body = String(b ?? '');
    },
    once() {},
    on() {},
    removeListener() {},
  });
  let cancelledCount = 0;
  const realParsed = parseIdentitiesPayload(
    {
      data: {
        c_site_user: {
          id: 'uid-personal-secret',
          name: 'Alice',
          email: 'alice@example.com',
          secret_field: 'Bearer eyJabc.def.ghi',
        },
        identities: [
          {
            target: 'biz',
            team_id: 'team-9',
            organization_id: 'org-9',
            organization_name: 'Acme Corp',
            name: 'Alice Biz',
            email: 'biz@example.com',
            user_id: 'uid-biz-secret',
            extra_token: 'Bearer eyJxyz.123.456',
          },
        ],
      },
    },
    { accountTarget: 'c' },
  );

  const siteDeps = {
    siteId: 'cn',
    getLoginStatus: () => ({ phase: 'polling' }),
    cancelBrowserLogin: () => {
      cancelledCount += 1;
      return { phase: 'idle' };
    },
    listIdentities: async () => realParsed,
  };
  const ownerPeer = { principal: { kind: 'owner' } };

  // 回归 #1：DELETE 取消后端登录 + 405 Allow: GET, DELETE
  const rDel = mkRes();
  await qwenWorkLoginStatusHandler(siteDeps)(
    mkReq('DELETE', '/plugins/dsh-qwen-connect/login/status'),
    rDel,
    ownerPeer,
  );
  assert.equal(rDel.status, 200);
  assert.equal(cancelledCount, 1);
  assert.equal(JSON.parse(rDel.body).phase, 'idle');

  const rPost = mkRes();
  await qwenWorkLoginStatusHandler(siteDeps)(
    mkReq('POST', '/plugins/dsh-qwen-connect/login/status'),
    rPost,
    ownerPeer,
  );
  assert.equal(rPost.status, 405);
  assert.equal(rPost.headers.Allow, 'GET, DELETE');

  // 回归 #2：真实 parseIdentitiesPayload 经路由后为扁平数组且不含 raw / email / userId / JWT
  const rIds = mkRes();
  await qwenWorkIdentitiesHandler(siteDeps)(
    mkReq('GET', '/plugins/dsh-qwen-connect/identities'),
    rIds,
    ownerPeer,
  );
  assert.equal(rIds.status, 200);
  const body = JSON.parse(rIds.body);
  assert.equal(Array.isArray(body.identities), true);
  assert.equal(body.identities.length, 2);
  assert.equal(body.activeTarget, 'c');
  assert.deepEqual(body.identities[0], { target: 'c', name: 'Alice', active: true });
  assert.deepEqual(body.identities[1], {
    target: 'biz',
    teamId: 'team-9',
    organizationId: 'org-9',
    orgId: 'org-9',
    organizationName: 'Acme Corp',
    name: 'Alice Biz',
    active: false,
  });
  for (const forbidden of ['raw', 'email', 'userId', 'uid-personal-secret', 'uid-biz-secret', 'eyJabc', 'eyJxyz']) {
    assert.equal(rIds.body.includes(forbidden), false, `identities 响应不得泄露 ${forbidden}`);
  }
});

test('回归：logout 路由返回 409 AUTH_SUPERSEDED 与 500 NOT_PERSISTED', async () => {
  const mkReq = (method, url) => ({
    method,
    url,
    headers: { host: '127.0.0.1' },
    on() {},
    once() {},
    removeListener() {},
  });
  const mkRes = () => ({
    status: 200,
    headers: {},
    body: '',
    writeHead(s, h = {}) {
      this.status = s;
      this.headers = h;
    },
    end(b) {
      this.body = String(b ?? '');
    },
    once() {},
    on() {},
    removeListener() {},
  });
  const ownerPeer = { principal: { kind: 'owner' } };

  const r409 = mkRes();
  await qwenWorkLogoutHandler({
    siteId: 'cn',
    logout: async () => {
      throw Object.assign(new Error('superseded'), { code: 'AUTH_SUPERSEDED' });
    },
  })(mkReq('POST', '/plugins/dsh-qwen-connect/logout'), r409, ownerPeer);
  assert.equal(r409.status, 409);
  assert.equal(JSON.parse(r409.body).code, 'AUTH_SUPERSEDED');
  assert.equal(JSON.parse(r409.body).ok, false);

  const r500 = mkRes();
  await qwenWorkLogoutHandler({
    siteId: 'cn',
    logout: async () => ({
      ok: false,
      persisted: false,
      code: 'NOT_PERSISTED',
      error: 'EACCES: read-only',
    }),
  })(mkReq('POST', '/plugins/dsh-qwen-connect/logout'), r500, ownerPeer);
  assert.equal(r500.status, 500);
  const parsed = JSON.parse(r500.body);
  assert.equal(parsed.ok, false);
  assert.equal(parsed.applied, true);
  assert.equal(parsed.persisted, false);
  assert.equal(parsed.code, 'NOT_PERSISTED');
});

test('回归：DELETE /login/status 环回鉴权、enableDesktopReuse 500 NOT_PERSISTED 与双站点 gateway.host 隔离', async (t) => {
  // 1) DELETE /login/status 在 peer === undefined（DSH 0.2.2 / 环回模式）放行合法环回请求，拒绝跨源请求
  const loopbackDel = {
    method: 'DELETE',
    url: '/plugins/dsh-qwen-connect/login/status?site=cn',
    socket: { remoteAddress: '127.0.0.1' },
    headers: {
      host: '127.0.0.1:4193',
      origin: 'http://127.0.0.1:4193',
      'sec-fetch-site': 'same-origin',
    },
  };
  assert.equal(webOriginGuard(loopbackDel), true);
  assert.equal(trustedLocalRequest(loopbackDel), true);

  const sameOriginNoOriginDel = {
    method: 'DELETE',
    url: '/plugins/dsh-qwen-connect/login/status?site=cn',
    socket: { remoteAddress: '127.0.0.1' },
    headers: { host: '127.0.0.1:4193', 'sec-fetch-site': 'same-origin' },
  };
  assert.equal(webOriginGuard(sameOriginNoOriginDel), true);

  const crossOriginDel = {
    method: 'DELETE',
    url: '/plugins/dsh-qwen-connect/login/status?site=cn',
    socket: { remoteAddress: '127.0.0.1' },
    headers: {
      host: '127.0.0.1:4193',
      origin: 'https://evil.example.com',
      'sec-fetch-site': 'cross-site',
    },
  };
  assert.equal(webOriginGuard(crossOriginDel), false);
  assert.equal(trustedLocalRequest(crossOriginDel), false);

  let cancelled = 0;
  const delRes = {
    status: 0,
    headers: {},
    body: '',
    writeHead(s, h = {}) { this.status = s; this.headers = h; },
    end(b) { this.body = String(b ?? ''); },
    once() {},
    on() {},
    removeListener() {},
  };
  await qwenWorkLoginStatusHandler({
    siteId: 'cn',
    getLoginStatus: () => ({ phase: 'idle' }),
    cancelBrowserLogin: () => { cancelled += 1; return { phase: 'idle' }; },
  })(loopbackDel, delRes, undefined);
  assert.equal(delRes.status, 200);
  assert.equal(cancelled, 1);

  const crossRes = {
    status: 0,
    headers: {},
    body: '',
    writeHead(s, h = {}) { this.status = s; this.headers = h; },
    end(b) { this.body = String(b ?? ''); },
    once() {},
    on() {},
    removeListener() {},
  };
  await qwenWorkLoginStatusHandler({
    siteId: 'cn',
    getLoginStatus: () => ({ phase: 'idle' }),
    cancelBrowserLogin: () => { cancelled += 1; return { phase: 'idle' }; },
  })(crossOriginDel, crossRes, undefined);
  assert.equal(crossRes.status, 403);
  assert.equal(cancelled, 1);

  // 2) enableDesktopReuse NOT_PERSISTED 返回 HTTP 500 并透传 applied / persisted
  const reuseRes = {
    status: 0,
    headers: {},
    body: '',
    writeHead(s, h = {}) { this.status = s; this.headers = h; },
    end(b) { this.body = String(b ?? ''); },
    once() {},
    on() {},
    removeListener() {},
  };
  await qwenWorkLoginDesktopReuseHandler({
    siteId: 'cn',
    enableDesktopReuse: async () => ({
      ok: false,
      applied: false,
      persisted: false,
      code: 'NOT_PERSISTED',
      error: 'EACCES: read-only',
    }),
  })(
    { method: 'POST', url: '/plugins/dsh-qwen-connect/login/desktop-reuse?site=cn', headers: { host: '127.0.0.1' }, on() {}, once() {}, removeListener() {} },
    reuseRes,
    { principal: { kind: 'owner' } },
  );
  assert.equal(reuseRes.status, 500);
  const reuseJson = JSON.parse(reuseRes.body);
  assert.equal(reuseJson.ok, false);
  assert.equal(reuseJson.code, 'NOT_PERSISTED');
  assert.equal(reuseJson.persisted, false);
  assert.equal(reuseJson.applied, false);

  // 3) 双站点 health.gateway.host 互不串台（若宿主 peer 不可用则跳过真 apply 部分）
  let indexMod;
  try {
    indexMod = await import('../../lib/index.js');
  } catch (error) {
    if (error?.code === 'ERR_MODULE_NOT_FOUND') {
      t.diagnostic(`skip real apply() gatewayHost isolation check: ${error.message.split('\n')[0]}`);
      return;
    }
    throw error;
  }
  const { apply, __getApplyState } = indexMod;
  const ctx = {
    effect() {},
    get() { return undefined; },
    emit() {},
    inject() {},
    llm: {
      registerAdapter() { return () => {}; },
      registerConfigurableProviders() { return () => {}; },
    },
    logger: { info() {}, warn() {}, error() {}, debug() {} },
  };
  apply(ctx, { __test: { disableCatalogWarmup: true } });
  const st = __getApplyState(ctx);
  try {
    const cnRt = st.runtimes.get('cn');
    const intlRt = st.runtimes.get('intl');
    cnRt.getAccountContext = async () => ({
      user: { id: 'u1', name: 'CNUser' },
      plan: { name: 'Enterprise' },
      quota: { remaining: 100 },
      gateway: 'https://acme.vpc.qwenwork.cn',
      gatewayHost: 'acme.vpc.qwenwork.cn',
      authSource: 'enterprise-domain',
    });
    intlRt.getAccountContext = async () => ({
      user: { id: 'u2', name: 'IntlUser' },
      plan: { name: 'Pro' },
      quota: { remaining: 200 },
      gateway: 'https://gateway.qwenwork.ai',
      gatewayHost: 'gateway.qwenwork.ai',
      authSource: 'device-flow',
    });
    const cnDeps = st.deps.forSite('cn');
    const intlDeps = st.deps.forSite('intl');
    const cnStatus1 = await qwenWorkWebStatus(cnDeps);
    const intlStatus = await qwenWorkWebStatus(intlDeps);
    const cnStatus2 = await qwenWorkWebStatus(cnDeps);
    assert.equal(cnStatus1.health.gateway.host, 'acme.vpc.qwenwork.cn');
    assert.equal(intlStatus.health.gateway.host, 'gateway.qwenwork.ai');
    assert.equal(cnStatus2.health.gateway.host, 'acme.vpc.qwenwork.cn');
  } finally {
    await st.cleanup();
  }
});
