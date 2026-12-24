import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import {
  buildRefreshBody,
  parseRefreshResponse,
  requestTokenRefresh,
  getValidToken,
  persistRefreshedCredentials,
  REFRESH_PATH,
  REFRESH_LEAD_MS,
  RELOGIN_GAP_MS,
  PROACTIVE_FALLBACK_MIN_REMAINING_MS,
  resetRefreshGuard,
} from '../../lib/auth.js';
import { encryptV10, decryptV10, normalizeCredentials, AUTH_V2_FILE, LOCAL_STATE_FILE } from '../../lib/credentials.js';
import {
  ErrorCode,
  formatErrorChain,
  redactSecrets,
  readBoundedResponseText,
} from '../../lib/errors.js';

const KEY = crypto.randomBytes(32);

function makeDir(v2) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qwenauth-'));
  fs.writeFileSync(path.join(dir, LOCAL_STATE_FILE), JSON.stringify({ os_crypt: { encrypted_key: 'x' } }));
  fs.writeFileSync(path.join(dir, AUTH_V2_FILE), encryptV10(JSON.stringify(v2), KEY));
  return dir;
}

function jwtLike(n) { return String(n).padEnd(555, 'A'); }

const V2 = {
  schemaVersion: 2,
  token: jwtLike(1),
  refreshToken: 'rt-old-'.padEnd(60, 'o'),
  expiresAt: '2000-01-01T00:00:00Z',
  user: { id: 'u1', name: 'Tester', tier: 'Free', planId: 'subscription-cn-free' },
  loginDeviceId: 'dev-1',
  refreshStrategy: 'device_token',
};

function mockFetch({ status = 200, body, capture }) {
  return async (url, init) => {
    if (capture) { capture.url = url; capture.init = init; capture.body = JSON.parse(init.body); }
    return {
      ok: status >= 200 && status < 300,
      status,
      text: async () => (typeof body === 'string' ? body : JSON.stringify(body)),
    };
  };
}

const OK_BODY = {
  device_token: jwtLike(2),
  refresh_token: 'rt-new-'.padEnd(60, 'n'),
  token_type: 'bearer',
  expires_at: '2099-09-18T06:12:11Z',
  expires_in: 604800,
  created_at: '2099-09-11T06:12:11Z',
};

test('buildRefreshBody uses snake_case refresh_token only (measured contract)', () => {
  const b = buildRefreshBody('RT');
  assert.deepEqual(Object.keys(b), ['refresh_token']);
  assert.equal(b.refresh_token, 'RT');
});

test('REFRESH_PATH matches measured endpoint', () => {
  assert.equal(REFRESH_PATH, '/api/v1/deviceToken/refresh');
});

test('request body is {refresh_token} and excludes loginDeviceId/device_id', async () => {
  const cap = {};
  await requestTokenRefresh('RT-XYZ', { fetchImpl: mockFetch({ body: OK_BODY, capture: cap }) });
  assert.deepEqual(cap.body, { refresh_token: 'RT-XYZ' });
  assert.ok(!('loginDeviceId' in cap.body));
  assert.ok(!('device_id' in cap.body));
  assert.equal(cap.init.method, 'POST');
  assert.ok(cap.url.endsWith(REFRESH_PATH));
});

test('parseRefreshResponse parses snake_case response', () => {
  const r = parseRefreshResponse(OK_BODY);
  assert.equal(r.token, OK_BODY.device_token);
  assert.equal(r.refreshToken, OK_BODY.refresh_token);
  assert.equal(r.expiresAt.toISOString(), '2099-09-18T06:12:11.000Z');
  assert.equal(r.expiresIn, 604800);
});

test('parseRefreshResponse also accepts camelCase fallbacks', () => {
  const r = parseRefreshResponse({ deviceToken: 'T', refreshToken: 'R', expiresAt: '2099-01-01T00:00:00Z' });
  assert.equal(r.token, 'T');
  assert.equal(r.refreshToken, 'R');
});

test('response without device_token -> REFRESH_REJECTED', () => {
  assert.throws(() => parseRefreshResponse({ refresh_token: 'x' }), (e) => e.code === ErrorCode.REFRESH_REJECTED);
});

test('HTTP 401 -> REFRESH_REJECTED not retryable', async () => {
  await assert.rejects(
    () => requestTokenRefresh('RT', { fetchImpl: mockFetch({ status: 401, body: '{"errorCode":"X"}' }) }),
    (e) => {
      assert.equal(e.code, ErrorCode.REFRESH_REJECTED);
      assert.equal(e.retryable, false);
      return true;
    },
  );
});

test('HTTP 400 INVALID_REFRESH_REQUEST -> REFRESH_REJECTED', async () => {
  const errBody = { errorCode: 'INVALID_REFRESH_REQUEST', errorMessage: 'refresh request is invalid', details: { field: 'loginDeviceId', reason: 'not_allowed' } };
  await assert.rejects(
    () => requestTokenRefresh('RT', { fetchImpl: mockFetch({ status: 400, body: errBody }) }),
    (e) => e.code === ErrorCode.REFRESH_REJECTED && e.message.includes('INVALID_REFRESH_REQUEST'),
  );
});

test('HTTP 500 -> REFRESH_NETWORK retryable', async () => {
  await assert.rejects(
    () => requestTokenRefresh('RT', { fetchImpl: mockFetch({ status: 500, body: 'boom' }) }),
    (e) => e.code === ErrorCode.REFRESH_NETWORK && e.retryable === true,
  );
});

test('network error -> REFRESH_NETWORK retryable', async () => {
  await assert.rejects(
    () => requestTokenRefresh('RT', { fetchImpl: async () => { throw new Error('ECONNRESET'); } }),
    (e) => e.code === ErrorCode.REFRESH_NETWORK && e.retryable === true,
  );
});

test('empty refreshToken -> REFRESH_REJECTED with actionable hint', async () => {
  await assert.rejects(
    () => requestTokenRefresh('', {}),
    (e) => e.code === ErrorCode.REFRESH_REJECTED && /QwenWorkCN/.test(e.recovery),
  );
});

test('non-expired token does not trigger a refresh request', async () => {
  let called = false;
  const creds = normalizeCredentials({ ...V2, expiresAt: '2099-01-01T00:00:00Z' }, { sourceFile: null });
  const r = await getValidToken({ credentials: creds, fetchImpl: async () => { called = true; } });
  assert.equal(r.refreshed, false);
  assert.equal(r.token, V2.token);
  assert.equal(called, false);
});

test('expired token refreshes automatically', async () => {
  resetRefreshGuard();
  const creds = normalizeCredentials(V2, { sourceFile: null });
  const r = await getValidToken({ credentials: creds, fetchImpl: mockFetch({ body: OK_BODY }) });
  assert.equal(r.refreshed, true);
  assert.equal(r.token, OK_BODY.device_token);
  assert.equal(r.credentials.refreshToken, OK_BODY.refresh_token);
});

test('forceRefresh refreshes even when not expired', async () => {
  resetRefreshGuard();
  const creds = normalizeCredentials({ ...V2, expiresAt: '2099-01-01T00:00:00Z' }, { sourceFile: null });
  const r = await getValidToken({ credentials: creds, forceRefresh: true, fetchImpl: mockFetch({ body: OK_BODY }) });
  assert.equal(r.refreshed, true);
});

test('expired without refreshToken -> TOKEN_EXPIRED_NO_REFRESH', async () => {
  const creds = normalizeCredentials({ ...V2, refreshToken: undefined }, { sourceFile: null });
  await assert.rejects(
    () => getValidToken({ credentials: creds, fetchImpl: async () => { throw new Error('should not call'); } }),
    (e) => e.code === ErrorCode.TOKEN_EXPIRED_NO_REFRESH && /reopen|QwenWorkCN/i.test(e.recovery + e.message),
  );
});

test('persistRefreshedCredentials rotates refresh token and preserves other fields', () => {
  const dir = makeDir(V2);
  const file = path.join(dir, AUTH_V2_FILE);
  const creds = normalizeCredentials(V2, { sourceFile: file, source: 'auth-v2' });
  const res = persistRefreshedCredentials(creds, KEY, {
    token: jwtLike(2),
    refreshToken: 'rt-new-'.padEnd(60, 'n'),
    expiresAt: new Date('2099-09-18T06:12:11Z'),
  });
  assert.equal(res.written, true);

  const after = JSON.parse(decryptV10(fs.readFileSync(file), KEY));
  assert.equal(after.token, jwtLike(2));
  assert.equal(after.refreshToken, 'rt-new-'.padEnd(60, 'n'));
  assert.equal(after.expiresAt, '2099-09-18T06:12:11.000Z');
  assert.equal(after.user.name, 'Tester');
  assert.equal(after.loginDeviceId, 'dev-1');
  assert.equal(after.refreshStrategy, 'device_token');
  assert.equal(after.schemaVersion, 2);
});

test('write-back stays v10 encrypted (no plaintext on disk)', () => {
  const dir = makeDir(V2);
  const file = path.join(dir, AUTH_V2_FILE);
  const creds = normalizeCredentials(V2, { sourceFile: file });
  persistRefreshedCredentials(creds, KEY, { token: 'BRAND-NEW-TOKEN', refreshToken: null, expiresAt: null });
  const raw = fs.readFileSync(file);
  assert.equal(raw.subarray(0, 3).toString('ascii'), 'v10');
  assert.ok(!raw.toString('latin1').includes('BRAND-NEW-TOKEN'));
});

test('write-back leaves no temp files', () => {
  const dir = makeDir(V2);
  const file = path.join(dir, AUTH_V2_FILE);
  const creds = normalizeCredentials(V2, { sourceFile: file });
  persistRefreshedCredentials(creds, KEY, { token: 'T2', refreshToken: null, expiresAt: null });
  const leftovers = fs.readdirSync(dir).filter((f) => f.includes('tmp'));
  assert.deepEqual(leftovers, []);
});

test('dryRun does not write to disk', () => {
  const dir = makeDir(V2);
  const file = path.join(dir, AUTH_V2_FILE);
  const before = fs.readFileSync(file);
  const creds = normalizeCredentials(V2, { sourceFile: file });
  const res = persistRefreshedCredentials(creds, KEY, { token: 'T3', refreshToken: null, expiresAt: null }, { dryRun: true });
  assert.equal(res.written, false);
  assert.deepEqual(fs.readFileSync(file), before);
});

test('invalid master key is reported explicitly instead of silently failing', () => {
  const dir = makeDir(V2);
  const file = path.join(dir, AUTH_V2_FILE);
  const creds = normalizeCredentials(V2, { sourceFile: file });
  const res = persistRefreshedCredentials(creds, Buffer.alloc(0), { token: 'T', refreshToken: null, expiresAt: null });
  assert.equal(res.written, false);
  assert.match(res.reason, /invalid-master-key/);
});

test('getValidToken without sourceFile skips write-back', async () => {
  resetRefreshGuard();
  const creds = normalizeCredentials(V2, { sourceFile: null });
  const r = await getValidToken({ credentials: creds, fetchImpl: mockFetch({ body: OK_BODY }) });
  assert.equal(r.refreshed, true);
  assert.equal(r.warning, undefined);
});

test('write-back failure yields a warning but does not block the call', async () => {
  resetRefreshGuard();
  const creds = normalizeCredentials(V2, { sourceFile: path.join(os.tmpdir(), 'definitely-missing-dir', 'auth-v2.dat') });
  const r = await getValidToken({ credentials: creds, fetchImpl: mockFetch({ body: OK_BODY }) });
  assert.equal(r.token, OK_BODY.device_token);
  assert.ok(typeof r.warning === 'string' && r.warning.length > 0);
});

test('error objects never contain token plaintext', async () => {
  resetRefreshGuard();
  const secret = jwtLike(9);
  const creds = normalizeCredentials({ ...V2, token: secret }, { sourceFile: null });
  try {
    await getValidToken({ credentials: creds, fetchImpl: mockFetch({ status: 401, body: '{"errorCode":"E"}' }) });
    assert.fail('should have thrown');
  } catch (e) {
    assert.ok(!JSON.stringify(e, Object.getOwnPropertyNames(e)).includes(secret));
  }
});

// ── 并发防护 / 提前刷新 / 磁盘较新 / 拒绝冷却 / 写盘重试 ───────────────

test('concurrent getValidToken calls share a single refresh POST', async () => {
  resetRefreshGuard();
  const creds = normalizeCredentials(V2, { sourceFile: null });
  let posts = 0;
  const slowFetch = async () => {
    posts += 1;
    await new Promise((r) => setTimeout(r, 30)); // 让第二个调用在刷新在途时进入
    return { ok: true, status: 200, text: async () => JSON.stringify(OK_BODY) };
  };
  const [a, b] = await Promise.all([
    getValidToken({ credentials: creds, fetchImpl: slowFetch }),
    getValidToken({ credentials: creds, fetchImpl: slowFetch }),
  ]);
  assert.equal(posts, 1, '同一个 refresh token 只允许发起一次刷新');
  assert.equal(a.token, OK_BODY.device_token);
  assert.equal(b.token, OK_BODY.device_token);
  assert.equal(b.refreshed, true);
});

test('disk credentials written by the App (newer) are adopted without a POST', async () => {
  resetRefreshGuard();
  const dir = makeDir(V2);
  const file = path.join(dir, AUTH_V2_FILE);
  // App 刚刷过：磁盘上 token 已是新一代、expiresAt 更晚
  const appRefreshed = { ...V2, token: jwtLike(7), refreshToken: 'rt-app-'.padEnd(60, 'a'), expiresAt: '2099-06-01T00:00:00Z' };
  fs.writeFileSync(file, encryptV10(JSON.stringify(appRefreshed), KEY));
  const creds = normalizeCredentials(V2, { sourceFile: file, source: 'auth-v2', masterKey: KEY });

  const r = await getValidToken({
    credentials: creds,
    fetchImpl: async () => { throw new Error('should not POST: disk token is newer'); },
  });
  assert.equal(r.token, jwtLike(7));
  assert.equal(r.refreshed, false);
});

test('token expiring within REFRESH_LEAD_MS is refreshed ahead of time', async () => {
  resetRefreshGuard();
  const now = Date.UTC(2026, 0, 1, 12, 0, 0);
  const creds = normalizeCredentials(
    { ...V2, refreshToken: 'rt-lead-'.padEnd(60, 'l'), expiresAt: new Date(now + 3 * 60_000).toISOString() },
    { sourceFile: null },
  );
  let posts = 0;
  const r = await getValidToken({
    credentials: creds,
    now,
    fetchImpl: async () => {
      posts += 1;
      return { ok: true, status: 200, text: async () => JSON.stringify(OK_BODY) };
    },
  });
  assert.equal(posts, 1, '距过期 3 分钟（<5 分钟提前量）应主动刷新');
  assert.equal(r.refreshed, true);
  assert.ok(REFRESH_LEAD_MS >= 5 * 60_000);
});

test('rejected refresh token is not retried inside RELOGIN_GAP', async () => {
  resetRefreshGuard();
  const now = Date.UTC(2026, 0, 1, 12, 0, 0);
  const creds = normalizeCredentials(
    { ...V2, refreshToken: 'rt-gap-'.padEnd(60, 'g') },
    { sourceFile: null },
  );

  await assert.rejects(
    () => getValidToken({ credentials: creds, now, fetchImpl: mockFetch({ status: 401, body: '{"errorCode":"E"}' }) }),
    (e) => e.code === ErrorCode.REFRESH_REJECTED,
  );

  // 冷却期内：不再发请求，直接 REFRESH_REJECTED
  let posts = 0;
  await assert.rejects(
    () => getValidToken({
      credentials: creds,
      now: now + 60_000, // 1 分钟后，仍在 5 分钟冷却期内
      fetchImpl: async () => { posts += 1; return { ok: true, status: 200, text: async () => JSON.stringify(OK_BODY) }; },
    }),
    (e) => e.code === ErrorCode.REFRESH_REJECTED,
  );
  assert.equal(posts, 0, '冷却期内不允许再发 POST');
  assert.ok(RELOGIN_GAP_MS >= 5 * 60_000);

  // 冷却期外：允许重试
  const r = await getValidToken({
    credentials: creds,
    now: now + RELOGIN_GAP_MS + 1000,
    fetchImpl: async () => { posts += 1; return { ok: true, status: 200, text: async () => JSON.stringify(OK_BODY) }; },
  });
  assert.equal(posts, 1);
  assert.equal(r.refreshed, true);
});

test('persist retries the atomic write and succeeds without leftover tmp files', () => {
  const dir = makeDir(V2);
  const file = path.join(dir, AUTH_V2_FILE);
  const creds = normalizeCredentials(V2, { sourceFile: file, source: 'auth-v2' });
  let writes = 0;
  const flakyIo = {
    readFileSync: (...a) => fs.readFileSync(...a),
    renameSync: (...a) => fs.renameSync(...a),
    rmSync: (...a) => fs.rmSync(...a),
    writeFileSync: (...a) => {
      writes += 1;
      if (writes <= 2) throw new Error('EBUSY: temporary lock');
      return fs.writeFileSync(...a);
    },
  };
  const res = persistRefreshedCredentials(
    creds,
    KEY,
    { token: jwtLike(4), refreshToken: 'rt-retry-'.padEnd(60, 'r'), expiresAt: new Date('2099-09-18T06:12:11Z') },
    { io: flakyIo, retryDelayMs: 0 },
  );
  assert.equal(res.written, true);
  assert.equal(writes, 3, '前两次写失败后应重试到成功');
  const after = JSON.parse(decryptV10(fs.readFileSync(file), KEY));
  assert.equal(after.token, jwtLike(4));
  const leftovers = fs.readdirSync(dir).filter((f) => f.includes('tmp'));
  assert.deepEqual(leftovers, [], '重试后不应残留 tmp 文件');
});

// ── errors 工具函数：错误链展开、敏感信息脱敏、有界响应读取 ─────────────

test('formatErrorChain expands nested cause and AggregateError up to maxDepth', () => {
  const agg = new AggregateError([new Error('ECONNREFUSED 127.0.0.1'), new Error('ECONNREFUSED ::1')], '');
  const root = new TypeError('fetch failed', { cause: agg });
  assert.equal(formatErrorChain(root), 'fetch failed: ECONNREFUSED 127.0.0.1 | ECONNREFUSED ::1');

  const deep = new Error('L0', { cause: new Error('L1', { cause: new Error('L2') }) });
  assert.equal(formatErrorChain(deep, 1), 'L0: L1');

  const a = new Error('cycle-a');
  const b = new Error('cycle-b', { cause: a });
  a.cause = b;
  assert.equal(formatErrorChain(a), 'cycle-a: cycle-b');
});

test('redactSecrets masks Bearer, COSY, JWT prefixes, JSON fields, sk- keys, and query params', () => {
  const sample = [
    'auth=Bearer tok_secret_123',
    'sig=COSY.abcd1234.efgh',
    'jwt=eyJhbGciOiJIUzI1NiJ9…',
    'json={"access_token":"at-1","refresh_token":"rt-2","device_token":"dt-3","personal_token":"pt-4","token":"t-5","secret":"s-6","authorization":"Bearer auth-7"}',
    'key=sk-proj-AbCd1234',
    'url=https://example.test/cb?token=q1&refresh_token=q2&access_token=q3&code=q4&secret=q5&verifier=q6&nonce=q7&ok=1',
    'errorCode=INVALID code=401',
  ].join(' ');
  const masked = redactSecrets(sample);
  for (const leak of ['tok_secret_123', 'COSY.abcd', 'eyJhbGci', 'at-1', 'rt-2', 'dt-3', 'pt-4', 't-5', 's-6', 'auth-7', 'sk-proj-AbCd1234', 'q1', 'q2', 'q3', 'q4', 'q5', 'q6', 'q7']) {
    assert.equal(masked.includes(leak), false, `should redact ${leak}, got: ${masked}`);
  }
  assert.ok(masked.includes('ok=1'), 'non-secret query parameter remains visible');
  assert.ok(masked.includes('code=401'), 'standalone error code is not treated as URL query secret');
});

test('readBoundedResponseText cancels stream when maxBytes exceeded and truncates text fallback', async () => {
  let cancelled = false;
  const stream = new ReadableStream({
    pull(controller) {
      controller.enqueue(new TextEncoder().encode('123456'));
    },
    cancel() {
      cancelled = true;
    },
  });
  const text = await readBoundedResponseText({ body: stream }, { maxBytes: 8 });
  assert.equal(cancelled, true);
  assert.equal(text, '12345612');

  const fallbackText = await readBoundedResponseText(
    { text: async () => 'abcdefg' },
    { maxBytes: 4 },
  );
  assert.equal(fallbackText, 'abcd');
});

// ── parseRefreshResponse 兜底与超时覆盖 ────────────────────────────────────

function makeJwtWithExp(expSeconds) {
  const header = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url');
  const payload = Buffer.from(JSON.stringify({ sub: 'u1', exp: expSeconds })).toString('base64url');
  return `${header}.${payload}.sig`;
}

test('parseRefreshResponse falls back to expires_in and JWT exp, and parses optional refreshTokenExpiresAt', () => {
  const now = Date.UTC(2026, 0, 1, 0, 0, 0);
  const byIn = parseRefreshResponse({ device_token: 'tok-1', expires_in: 3600 }, { now });
  assert.equal(byIn.expiresAt.toISOString(), new Date(now + 3600_000).toISOString());
  assert.equal('refreshTokenExpiresAt' in byIn, false);

  const futureExp = Math.floor((now + 7200_000) / 1000);
  const byJwt = parseRefreshResponse({ device_token: makeJwtWithExp(futureExp) }, { now });
  assert.equal(byJwt.expiresAt.getTime(), futureExp * 1000);

  const pastExp = Math.floor((now - 1000) / 1000);
  const expiredJwt = parseRefreshResponse({ device_token: makeJwtWithExp(pastExp) }, { now });
  assert.equal(expiredJwt.expiresAt, null, 'past JWT exp must not be treated as valid future expiry');

  const withRt = parseRefreshResponse(
    {
      device_token: 'tok-2',
      expires_in: 600,
      refresh_token_expires_in: 86400,
    },
    { now },
  );
  assert.equal(withRt.refreshTokenExpiresAt.toISOString(), new Date(now + 86400_000).toISOString());
});

test('requestTokenRefresh timeout covers body reading and redacts error chain', async () => {
  await assert.rejects(
    () =>
      requestTokenRefresh('rt-secret-val', {
        timeoutMs: 25,
        fetchImpl: async (_url, init) => ({
          ok: true,
          status: 200,
          text: () =>
            new Promise((_resolve, reject) => {
              init.signal.addEventListener('abort', () => reject(new Error('aborted during body read')));
            }),
        }),
      }),
    (e) => e.code === ErrorCode.REFRESH_NETWORK && e.retryable === true,
  );

  await assert.rejects(
    () =>
      requestTokenRefresh('rt-secret-val', {
        fetchImpl: async () => {
          throw new Error('fetch failed', {
            cause: new Error('connect failed Bearer secret-bearer-xyz https://x.test?token=tok123'),
          });
        },
      }),
    (e) =>
      e.code === ErrorCode.REFRESH_NETWORK &&
      e.message.includes('connect failed') &&
      !e.message.includes('secret-bearer-xyz') &&
      !e.message.includes('tok123'),
  );
});

// ── 提前续期失败回退旧凭据 & 5 分钟冷却 ──────────────────────────────────

test('proactive refresh failure falls back to valid credential when >60s remain and enters 5m cooldown', async () => {
  resetRefreshGuard();
  const now = Date.UTC(2026, 0, 1, 12, 0, 0);
  const creds = normalizeCredentials(
    { ...V2, refreshToken: 'rt-proactive-net', expiresAt: new Date(now + 3 * 60_000).toISOString() },
    { sourceFile: null },
  );

  let posts = 0;
  const first = await getValidToken({
    credentials: creds,
    now,
    fetchImpl: async () => {
      posts += 1;
      throw new Error('ECONNRESET');
    },
  });
  assert.equal(posts, 1);
  assert.equal(first.refreshed, false);
  assert.equal(first.token, creds.token);

  // 冷却期内再次调用（仍剩余 2 分钟 > 60s）：不再发起 POST，直接复用旧凭据
  const second = await getValidToken({
    credentials: creds,
    now: now + 60_000,
    fetchImpl: async () => {
      posts += 1;
      return { ok: true, status: 200, text: async () => JSON.stringify(OK_BODY) };
    },
  });
  assert.equal(posts, 1, '提前续期冷却期内不得再发 POST');
  assert.equal(second.refreshed, false);
  assert.equal(second.token, creds.token);

  // 临近真过期（剩余 30s <= PROACTIVE_FALLBACK_MIN_REMAINING_MS）：不再回退
  assert.equal(PROACTIVE_FALLBACK_MIN_REMAINING_MS, 60_000);
  const third = await getValidToken({
    credentials: creds,
    now: now + 150_000,
    fetchImpl: async () => {
      posts += 1;
      return { ok: true, status: 200, text: async () => JSON.stringify(OK_BODY) };
    },
  });
  assert.equal(posts, 2);
  assert.equal(third.refreshed, true);
  assert.equal(third.token, OK_BODY.device_token);
});

test('proactive REFRESH_REJECTED falls back while >60s remain, then rejects once <=60s remain', async () => {
  resetRefreshGuard();
  const now = Date.UTC(2026, 0, 1, 12, 0, 0);
  const creds = normalizeCredentials(
    { ...V2, refreshToken: 'rt-proactive-rej', expiresAt: new Date(now + 3 * 60_000).toISOString() },
    { sourceFile: null },
  );

  const fallback = await getValidToken({
    credentials: creds,
    now,
    fetchImpl: mockFetch({ status: 401, body: '{"errorCode":"REVOKED"}' }),
  });
  assert.equal(fallback.refreshed, false);
  assert.equal(fallback.token, creds.token);

  await assert.rejects(
    () =>
      getValidToken({
        credentials: creds,
        now: now + 150_000, // 剩余 30s <= 60s
        fetchImpl: mockFetch({ status: 200, body: OK_BODY }),
      }),
    (e) => e.code === ErrorCode.REFRESH_REJECTED,
  );
});
