import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, request as httpRequest } from 'node:http';
import { readFileSync } from 'node:fs';
import {
  qwenWorkWebStatus,
  qwenWorkStatusHandler,
  qwenWorkRefreshHandler,
  qwenWorkSettingsHandler,
  registerQwenWorkStatusRoute,
  webOriginGuard,
  safeMessage,
} from '../../lib/web-status.js';
import {
  QWENWORK_STATUS_PATH,
  QWENWORK_SETTINGS_PATH,
  QWENWORK_REFRESH_PATH,
} from '../../lib/status-paths.js';
import { createStatusCache } from '../../lib/status-cache.js';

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
