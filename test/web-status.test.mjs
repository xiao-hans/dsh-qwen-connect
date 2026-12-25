/**
 * 状态路由的单元测试：重点验证**安全边界**（验收项中的 high 级要求）。
 *
 * 用 node:test 直接跑：
 *   node --test test/web-status.test.mjs
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, request as httpRequest } from 'node:http';

/**
 * 用底层 http.request 发请求。
 *
 * 不能用 fetch：Host 是 fetch 的「禁止修改 header」，手工传入会被静默丢弃，
 * 于是永远测不到 Host 校验这一层。
 */
function rawRequest(port, { method = 'GET', path = '/', headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const req = httpRequest({ host: '127.0.0.1', port, method, path, headers }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () =>
        resolve({
          status: res.statusCode,
          headers: res.headers,
          text: Buffer.concat(chunks).toString('utf8'),
        }),
      );
    });
    req.on('error', reject);
    req.end(body);
  });
}

import {
  qwenWorkStatusHandler,
  qwenWorkSettingsHandler,
  qwenWorkWebStatus,
  registerQwenWorkStatusRoute,
  safeMessage,
} from '../lib/web-status.js';
import { QWENWORK_STATUS_PATH, QWENWORK_SETTINGS_PATH } from '../lib/status-paths.js';
import { hostIsLoopback, originIsLoopback } from '../lib/loopback.js';

/** 路由挂载测试用的最小依赖集。 */
function makeDeps() {
  return {
    getAccountContext: async () => ({ user: {} }),
    tokenAvailable: async () => true,
    models: () => [],
    provider: 'qwenwork',
  };
}

/** 测试默认模拟 DSH 宿主已准入的 owner Peer。 */
const OWNER_PEER = { principal: { kind: 'owner' } };

/** 挂一个只跑该 handler 的裸 server，把 base URL 与 port 一并交给用例。 */
async function withServer(handler, fn, options = {}) {
  const peer = Object.hasOwn(options, 'peer') ? options.peer : OWNER_PEER;
  const server = createServer((req, res) => handler(req, res, peer));
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  try {
    return await fn({ base: `http://127.0.0.1:${port}`, port });
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

// ---------------------------------------------------------------- 脱敏

test('safeMessage 脱敏 JWT 形态', () => {
  const jwt = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.abcdefg';
  const out = safeMessage(new Error(`upstream rejected ${jwt}`));
  assert.ok(!out.includes(jwt), 'JWT 原文不得出现');
  assert.ok(out.includes('[redacted token]'));
});

test('safeMessage 脱敏 Bearer 与 key=value', () => {
  const out = safeMessage('Bearer sk-abc123.DEF_ghi code=xyz789&refresh_token=qwerty');
  assert.ok(!out.includes('sk-abc123.DEF_ghi'));
  assert.ok(!out.includes('xyz789'));
  assert.ok(!out.includes('qwerty'));
});

test('safeMessage 截断超长文本', () => {
  const out = safeMessage('x'.repeat(2000));
  assert.ok(out.length <= 500);
});

// ---------------------------------------------------------------- 环回判定

test('hostIsLoopback 接受环回、拒绝外部域名', () => {
  assert.equal(hostIsLoopback('127.0.0.1:63245'), true);
  assert.equal(hostIsLoopback('localhost'), true);
  assert.equal(hostIsLoopback('[::1]:1234'), true);
  assert.equal(hostIsLoopback('evil.example.com'), false, 'DNS-rebinding 必须被拒');
  assert.equal(hostIsLoopback(undefined), false);
});

test('originIsLoopback：无 Origin 放行，外部 Origin 拒绝', () => {
  assert.equal(originIsLoopback(undefined), true);
  assert.equal(originIsLoopback('http://127.0.0.1:63245'), true);
  assert.equal(originIsLoopback('https://evil.example.com'), false);
});

// ---------------------------------------------------------------- 路由

test('无 peer 且无宿主 connection 时默认拒绝（403 HOST_ADMISSION_REQUIRED），即使带环回与 dsh-auth Cookie', async () => {
  const handler = qwenWorkStatusHandler({
    getAccountContext: async () => ({ user: { nickname: 'tester' }, quota: { remaining: 2100 } }),
    tokenAvailable: async () => true,
    models: () => [],
    provider: 'qwenwork',
  });
  await withServer(
    handler,
    async ({ port }) => {
      const res = await rawRequest(port, {
        headers: {
          host: '127.0.0.1',
          origin: 'http://127.0.0.1',
          'sec-fetch-site': 'same-origin',
          cookie: 'dsh-auth-abc=secret',
        },
      });
      assert.equal(res.status, 403);
      const body = JSON.parse(res.text);
      assert.equal(body.error, 'request-not-trusted');
      assert.equal(body.code, 'HOST_ADMISSION_REQUIRED');
    },
    { peer: undefined },
  );
});

test('非 owner peer（guest / anonymous / 空对象 / null）一律 403 FORBIDDEN_PEER', async () => {
  const handler = qwenWorkStatusHandler({
    getAccountContext: async () => ({ user: { nickname: 'tester' } }),
    tokenAvailable: async () => true,
    models: () => [],
    provider: 'qwenwork',
  });
  for (const peer of [{ principal: { kind: 'guest' } }, { principal: { kind: 'anonymous' } }, {}, null]) {
    await withServer(
      handler,
      async ({ port }) => {
        const res = await rawRequest(port, { headers: { host: '127.0.0.1' } });
        assert.equal(res.status, 403);
        assert.equal(JSON.parse(res.text).code, 'FORBIDDEN_PEER');
      },
      { peer },
    );
  }
});

test('无 peer 时回落宿主 connection.admit / requestRejection（含拒绝状态码与异常 fail-closed）', async () => {
  const base = {
    getAccountContext: async () => ({ user: { nickname: 'tester' } }),
    tokenAvailable: async () => true,
    models: () => [],
    provider: 'qwenwork',
  };
  const admitCases = [
    { name: 'admit owner 放行', admit: () => ({ peer: OWNER_PEER }), expectStatus: 200 },
    { name: 'admit guest 拒绝', admit: () => ({ peer: { principal: { kind: 'guest' } } }), expectStatus: 403 },
    { name: 'admit 401', admit: () => ({ rejection: 401 }), expectStatus: 401 },
    { name: 'admit 503', admit: () => ({ rejection: 503 }), expectStatus: 503 },
    { name: 'admit 抛错 fail-closed', admit: () => { throw new Error('boom'); }, expectStatus: 403 },
  ];
  for (const c of admitCases) {
    const handler = qwenWorkStatusHandler(base, { connection: { admit: c.admit } });
    await withServer(
      handler,
      async ({ port }) => {
        const res = await rawRequest(port, { headers: { host: '127.0.0.1' } });
        assert.equal(res.status, c.expectStatus, c.name);
      },
      { peer: undefined },
    );
  }

  const reqRejCases = [
    { name: 'requestRejection 放行', requestRejection: () => undefined, expectStatus: 200 },
    { name: 'requestRejection 401', requestRejection: () => 401, expectStatus: 401 },
    { name: 'requestRejection 抛错 fail-closed', requestRejection: () => { throw new Error('boom'); }, expectStatus: 403 },
  ];
  for (const c of reqRejCases) {
    const handler = qwenWorkStatusHandler(base, { connection: { requestRejection: c.requestRejection } });
    await withServer(
      handler,
      async ({ port }) => {
        const res = await rawRequest(port, { headers: { host: '127.0.0.1' } });
        assert.equal(res.status, c.expectStatus, c.name);
      },
      { peer: undefined },
    );
  }
});

test('非 GET 方法被 405 拒绝', async () => {
  const handler = qwenWorkStatusHandler({
    getAccountContext: async () => ({}),
    tokenAvailable: async () => true,
    models: () => [],
    provider: 'qwenwork',
  });
  await withServer(handler, async ({ port }) => {
    const res = await rawRequest(port, { method: 'POST' });
    assert.equal(res.status, 405);
  });
});

test('正常请求返回 200 且含真实积分', async () => {
  const handler = qwenWorkStatusHandler({
    getAccountContext: async () => ({
      user: { nickname: '测试账号' },
      plan: { tierName: '个人版', tier: 'personal', isPersonal: true },
      quota: { remaining: 2100, used: 300 },
    }),
    tokenAvailable: async () => true,
    models: () => [{ id: 'flash', name: '标准｜Qwen3.8-Flash', rate: 0.1 }],
    provider: 'qwenwork',
  });
  await withServer(handler, async ({ port }) => {
    const res = await rawRequest(port, { headers: { host: '127.0.0.1' } });
    assert.equal(res.status, 200);
    const body = JSON.parse(res.text);
    assert.equal(body.status, 'signed-in');
    assert.equal(body.remaining, 2100);
    assert.equal(body.nickname, '测试账号');
    assert.equal(body.tierName, '个人版');
    assert.equal(body.provider, 'qwenwork');
    assert.ok(Array.isArray(body.models));
  });
});

test('凭据错误降级为 signed-out 且不下发 token', async () => {
  const secretJwt = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJzZWNyZXQifQ.signature';
  const handler = qwenWorkStatusHandler({
    getAccountContext: async () => {
      const err = new Error(`解密失败，token=${secretJwt}`);
      err.code = 'DECRYPT_FAILED';
      err.recovery = '请重新登录千问办公桌面应用。';
      throw err;
    },
    tokenAvailable: async () => false,
    models: () => [],
    provider: 'qwenwork',
  });
  await withServer(handler, async ({ port }) => {
    const res = await rawRequest(port, { headers: { host: '127.0.0.1' } });
    assert.equal(res.status, 200, '卡片仍应可渲染，而不是 500');
    const text = res.text;
    assert.ok(!text.includes(secretJwt), '响应体绝不得包含 JWT 原文');
    const body = JSON.parse(text);
    assert.equal(body.status, 'signed-out');
    assert.equal(body.error.code, 'DECRYPT_FAILED');
    assert.ok(body.error.recovery.includes('重新登录'));
    assert.ok(!('remaining' in body), '登录失败时不得出现任何积分字段');
    assert.ok(!('token' in body) && !('accessToken' in body));
  });
});

// ---------------------------------------------------------------- 组装

test('可重试的上游错误（VPC quota 503）判 signed-in + degraded，不误报未登录', async () => {
  // 回归测试（2026-10-28 事故）：企业 VPC 的 account-context 间歇 503
  // quota-unavailable 时，token 有效、对话可用，状态不得判 signed-out
  // （否则输入框读数显示「未登录」误导用户）。
  const status = await qwenWorkWebStatus({
    getAccountContext: async () => {
      const err = new Error('HTTP 503 {"code":"quota-unavailable","msg":"Quota unavailable"}');
      err.code = 'API_ERROR';
      err.retryable = true;
      throw err;
    },
    tokenAvailable: async () => true,
    models: () => [],
    provider: 'qwenwork',
  });
  assert.equal(status.status, 'signed-in', '可重试错误不得降级为未登录');
  assert.equal(status.degraded, true);
  assert.equal(status.error?.code, 'API_ERROR');
  assert.equal(status.error?.retryable, true, 'retryable 必须透传给客户端');
  assert.ok(!('remaining' in status), '无数据时不得出现积分字段');
});

test('null 额度字段不得被 Number(null) 变成 0（防编造数值）', async () => {
  // 回归测试：t1 在字段缺失时返回 null。若直接 Number(null) 会得到 0，
  // 卡片就会显示「已用 0 / 总额 0」这种上游从未给出的数字。
  const status = await qwenWorkWebStatus({
    getAccountContext: async () => ({
      user: { name: 'Test User', username: 'testuser01' },
      plan: { name: 'Free', pid: 'subscription-cn-free', isPersonalVersion: true },
      quota: { remaining: 2100, total: null, used: null, unit: 'credits' },
    }),
    tokenAvailable: async () => true,
    models: () => [],
    provider: 'qwenwork',
  });
  assert.equal(status.status, 'signed-in');
  assert.equal(status.remaining, 2100, '真实值必须保留');
  assert.equal(status.used, undefined, 'null 必须保持缺失，不能变成 0');
  assert.equal(status.total, undefined, 'null 必须保持缺失，不能变成 0');
});

test('qwenWorkWebStatus 在 t1 未接入时抛错而非编造数值', async () => {
  // 直接验证桩行为：接缝抛错时，状态必须是 signed-out 且无 remaining
  const status = await qwenWorkWebStatus({
    getAccountContext: async () => {
      const err = new Error('尚未接入');
      err.code = 'CREDENTIALS_MISSING';
      throw err;
    },
    tokenAvailable: async () => false,
    models: () => [{ id: 'flash', name: '标准' }],
    provider: 'qwenwork',
  });
  assert.equal(status.status, 'signed-out');
  assert.equal(status.remaining, undefined);
  assert.equal(status.tierName, undefined);
  // 模型目录是静态内置的，即使登录失败也应可见
  assert.equal(status.models.length, 1);
});

// ---------------------------------------------------------------- entitlements

test('entitlements：只产出「积分」一项（套餐权益上限已移除）', async () => {
  const status = await qwenWorkWebStatus({
    getAccountContext: async () => ({
      user: { name: 'Test User', username: 'testuser01' },
      // 这些字段上游仍会返回，但**卡片不应再展示**——它们是套餐权益上限，
      // 对日常使用无参考价值，且会淹没真正关心的积分余额。
      plan: { name: 'Free', sessions: 10, storage: 1 },
      quota: { remaining: 2100, total: null, used: null, unit: 'credits' },
      page: { quota: 5, monthRequests: 100000, monthTraffic: '5GB' },
    }),
    tokenAvailable: async () => true,
    models: () => [],
    provider: 'qwenwork',
  });

  assert.deepEqual(
    status.entitlements.map((e) => e.key),
    ['credits'],
    '只应有积分一项——会话数/存储/页面额度/月度请求/月度流量都必须移除',
  );
  const credits = status.entitlements[0];
  assert.equal(credits.remain, 2100);
  assert.equal(credits.size, undefined, 'total 为 null 时不得推断总量');
});

test('entitlements：上游不给 total 时给出「参考基准」供水位条', async () => {
  const status = await qwenWorkWebStatus({
    getAccountContext: async () => ({
      user: { name: 'Test User' },
      plan: {},
      quota: { remaining: 1800, total: null },
    }),
    tokenAvailable: async () => true,
    models: () => [],
    provider: 'qwenwork',
  });
  assert.equal(
    typeof status.creditBaseline,
    'number',
    '无 total 时必须给出基准，否则卡片画不出水位条',
  );
  assert.ok(status.creditBaseline >= 1800, '基准不应小于当前余额');
});

test('entitlements：有真实 total 时不使用参考基准（避免双分母）', async () => {
  const status = await qwenWorkWebStatus({
    getAccountContext: async () => ({
      user: { name: 'Test User' },
      plan: {},
      quota: { remaining: 500, total: 1000 },
    }),
    tokenAvailable: async () => true,
    models: () => [],
    provider: 'qwenwork',
  });
  assert.equal(
    status.creditBaseline,
    undefined,
    '已有真实 total 时不该再给基准——否则两套分母并存容易混淆',
  );
});

test('entitlements：字段缺失时不产生条目（不编造）', async () => {
  const status = await qwenWorkWebStatus({
    getAccountContext: async () => ({
      user: { name: 'Test User' },
      plan: {},
      quota: { remaining: 100 },
    }),
    tokenAvailable: async () => true,
    models: () => [],
    provider: 'qwenwork',
  });
  const keys = status.entitlements.map((e) => e.key);
  assert.deepEqual(keys, ['credits'], '只有真实存在的字段才出条目');
});

test('entitlements：total 存在时积分条目带 size（可画进度条）', async () => {
  const status = await qwenWorkWebStatus({
    getAccountContext: async () => ({
      user: { name: 'Test User' },
      plan: {},
      quota: { remaining: 500, total: 1000, unit: 'credits' },
    }),
    tokenAvailable: async () => true,
    models: () => [],
    provider: 'qwenwork',
  });
  const credits = status.entitlements.find((e) => e.key === 'credits');
  assert.equal(credits.remain, 500);
  assert.equal(credits.size, 1000, '有 total 时必须带上，卡片才能画进度条');
});

test('entitlements：登录失败时不产生任何条目', async () => {
  const status = await qwenWorkWebStatus({
    getAccountContext: async () => {
      const err = new Error('no credentials');
      err.code = 'CREDENTIALS_MISSING';
      throw err;
    },
    tokenAvailable: async () => false,
    models: () => [],
    provider: 'qwenwork',
  });
  assert.equal(status.status, 'signed-out');
  assert.equal(status.entitlements, undefined);
});

// ---------------------------------------------------------------- 路由挂载的健壮性

test('registerQwenWorkStatusRoute：有 effect 时经 effect 注册（可随插件卸载且声明 auth: required）', () => {
  let effectUsed = false;
  const mounts = [];
  registerQwenWorkStatusRoute(
    {
      effect(fn) {
        effectUsed = true;
        return fn();
      },
      webServer: {
        register(route) {
          mounts.push(route);
          return () => {};
        },
      },
    },
    makeDeps(),
  );
  assert.equal(effectUsed, true, '应优先经 effect 注册');
  assert.equal(mounts[mounts.length - 1]?.path, QWENWORK_STATUS_PATH);
  assert.ok(mounts.every((r) => r.auth === 'required'), '所有路由均须声明 auth: required');
});

test('registerQwenWorkStatusRoute：无 effect 时降级为直接挂载（路由仍可用且声明 auth: required）', () => {
  const mounts = [];
  registerQwenWorkStatusRoute(
    {
      // 没有 effect —— 版本差异或精简环境
      webServer: {
        register(route) {
          mounts.push(route);
          return () => {};
        },
      },
    },
    makeDeps(),
  );
  assert.equal(mounts[mounts.length - 1]?.path, QWENWORK_STATUS_PATH, '降级路径也必须挂上路由——设置卡片依赖它');
  assert.ok(mounts.every((r) => r.auth === 'required'), '降级挂载路径同样必须声明 auth: required');
});

test('registerQwenWorkStatusRoute：Cordis 上下文经 ctx.get(connection) 读取准入服务，不触发 ctx.connection getter', async () => {
  let directAccess = false;
  const mounts = [];
  const ctx = {
    get(name) {
      if (name === 'connection') return { admit: () => ({ peer: OWNER_PEER }) };
      return undefined;
    },
    get connection() {
      directAccess = true;
      throw new Error('cannot get property connection without inject');
    },
    webServer: {
      register(route) {
        mounts.push(route);
        return () => {};
      },
    },
  };
  registerQwenWorkStatusRoute(ctx, makeDeps());
  const statusRoute = mounts.find((r) => r.path === QWENWORK_STATUS_PATH);
  assert.equal(statusRoute?.auth, 'required');
  await withServer(
    statusRoute.handler,
    async ({ port }) => {
      const res = await rawRequest(port, { headers: { host: '127.0.0.1' } });
      assert.equal(res.status, 200);
    },
    { peer: undefined },
  );
  assert.equal(directAccess, false, '不得直接读取未注入的 ctx.connection getter');
});

test('registerQwenWorkStatusRoute：连 webServer 都没有时不抛异常', () => {
  assert.doesNotThrow(() => {
    registerQwenWorkStatusRoute({}, makeDeps());
  }, 'host provider 不能因卡片路由不可用而失败');
});

// ---------------------------------------------------------- 模型偏好写回

const SETTINGS_HEADERS = {
  host: '127.0.0.1',
  origin: 'http://127.0.0.1',
  'content-type': 'application/json',
};

function makeSettingsDeps(received = []) {
  return {
    setPreferences(patch) {
      received.push(structuredClone(patch));
      return { persisted: true, disabled: patch.disabledModels ?? [], defaultModel: null };
    },
  };
}

async function postSettings(port, body, headers = SETTINGS_HEADERS) {
  return rawRequest(port, {
    method: 'POST',
    path: QWENWORK_SETTINGS_PATH,
    headers,
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
}

test('settings：合法偏好写回 200 并回显生效值', async () => {
  const received = [];
  await withServer(qwenWorkSettingsHandler(makeSettingsDeps(received)), async ({ port }) => {
    const res = await postSettings(port, { disabledModels: ['flash'], defaultModel: 'pro' });
    assert.equal(res.status, 200);
    const body = JSON.parse(res.text);
    assert.equal(body.ok, true);
    assert.equal(body.persisted, true);
    assert.deepEqual(body.disabled, ['flash']);
    assert.equal(received.length, 1);
    assert.deepEqual(received[0], { disabledModels: ['flash'], defaultModel: 'pro' });
  });
});

test('settings：defaultModel 传 null（清除选择）必须放行', async () => {
  const received = [];
  await withServer(qwenWorkSettingsHandler(makeSettingsDeps(received)), async ({ port }) => {
    const res = await postSettings(port, { defaultModel: null });
    assert.equal(res.status, 200);
    assert.deepEqual(received[0], { defaultModel: null });
  });
});

test('settings：无 peer 且无 connection 时 403 HOST_ADMISSION_REQUIRED（与状态端点同闸门）', async () => {
  await withServer(
    qwenWorkSettingsHandler(makeSettingsDeps()),
    async ({ port }) => {
      const res = await postSettings(port, { defaultModel: 'pro' });
      assert.equal(res.status, 403);
      const body = JSON.parse(res.text);
      assert.equal(body.error, 'request-not-trusted');
      assert.equal(body.code, 'HOST_ADMISSION_REQUIRED');
    },
    { peer: undefined },
  );
});

test('settings：非 owner peer 被 403 FORBIDDEN_PEER 拒绝', async () => {
  await withServer(
    qwenWorkSettingsHandler(makeSettingsDeps()),
    async ({ port }) => {
      const res = await postSettings(port, { defaultModel: 'pro' });
      assert.equal(res.status, 403);
      const body = JSON.parse(res.text);
      assert.equal(body.error, 'request-not-trusted');
      assert.equal(body.code, 'FORBIDDEN_PEER');
    },
    { peer: { principal: { kind: 'guest' } } },
  );
});

test('settings：非 POST 方法被 405 拒绝', async () => {
  await withServer(qwenWorkSettingsHandler(makeSettingsDeps()), async ({ port }) => {
    const res = await rawRequest(port, { method: 'GET', path: QWENWORK_SETTINGS_PATH });
    assert.equal(res.status, 405);
  });
});

test('settings：非法字段 / 未知字段 / 空载荷一律 400', async () => {
  await withServer(qwenWorkSettingsHandler(makeSettingsDeps()), async ({ port }) => {
    for (const body of [
      { token: 'hunter2' }, // 白名单外的字段，红线守卫生效
      { disabledModels: ['flash'], evil: true },
      {},
    ]) {
      const res = await postSettings(port, body);
      assert.equal(res.status, 400, JSON.stringify(body));
      assert.equal(JSON.parse(res.text).error, 'invalid fields');
    }
  });
});

test('settings：类型错误 400（disabledModels 非数组 / defaultModel 非串非 null）', async () => {
  await withServer(qwenWorkSettingsHandler(makeSettingsDeps()), async ({ port }) => {
    const badType = await postSettings(port, { disabledModels: 'flash' });
    assert.equal(badType.status, 400);
    assert.equal(JSON.parse(badType.text).error, 'disabledModels must be an array');

    const badDefault = await postSettings(port, { defaultModel: 7 });
    assert.equal(badDefault.status, 400);
    assert.equal(JSON.parse(badDefault.text).error, 'defaultModel must be a string or null');
  });
});

test('settings：非法 JSON / 载荷不是对象 400', async () => {
  await withServer(qwenWorkSettingsHandler(makeSettingsDeps()), async ({ port }) => {
    const notJson = await postSettings(port, '{not-json');
    assert.equal(notJson.status, 400);
    assert.equal(JSON.parse(notJson.text).error, 'invalid json');

    for (const body of ['null', '[1,2]', '"str"']) {
      const res = await postSettings(port, body);
      assert.equal(res.status, 400, body);
      assert.equal(JSON.parse(res.text).error, 'invalid payload');
    }
  });
});

test('settings：setPreferences 抛错时 500 且错误经 safeMessage 脱敏', async () => {
  let received = null;
  const handler = qwenWorkSettingsHandler({
    setPreferences: () => {
      throw new Error('write failed: bearer abc.def');
    },
  });
  await withServer(handler, async ({ port }) => {
    const res = await postSettings(port, { defaultModel: 'pro' });
    assert.equal(res.status, 500);
    const text = res.text;
    assert.ok(!text.includes('abc.def'), '500 里的错误文本必须脱敏');
  });
  assert.equal(received, null);
});

test('registerQwenWorkStatusRoute：只在提供 setPreferences 时挂 settings 路由', () => {
  const mounts = [];
  const ctx = {
    webServer: { register(route) { mounts.push(route); return () => {}; } },
  };
  registerQwenWorkStatusRoute(ctx, makeDeps());
  assert.equal(mounts.some((r) => r.path === QWENWORK_SETTINGS_PATH), false, '无首选项注入不加写回端点');

  mounts.length = 0;
  registerQwenWorkStatusRoute(ctx, { ...makeDeps(), setPreferences: () => ({}) });
  assert.equal(mounts.some((r) => r.path === QWENWORK_SETTINGS_PATH), true, '有首选项注入才注册写回端点');
  assert.ok(mounts.every((r) => r.auth === 'required'), '所有路由均须声明 auth: required');
});

// ------------------------------------------------- 额度三分支的数据透传

const FREE_ACCOUNT = {
  user: { name: 'Test User', username: 'testuser01' },
  plan: { name: 'Free', pid: 'subscription-cn-free', isPersonalVersion: true },
  quota: { remaining: 2100, total: null, used: null, unit: 'credits', exceeded: false },
};

const WALLET_PAYLOAD = {
  balance: 2118.5,
  pools: [
    { kind: 'daily', remaining: 118.5, validTo: '2026-12-11T00:00:00Z' },
    { kind: 'long-term', remaining: 2000, validTo: null },
  ],
  runsOutAt: '2026-12-11T00:00:00.000Z',
  runsOut: 127,
};

test('null 分支：pools/runsOutAt/runsOut 原样下发给卡片', async () => {
  const status = await qwenWorkWebStatus({
    getAccountContext: async () => ({ ...FREE_ACCOUNT, wallets: WALLET_PAYLOAD }),
    tokenAvailable: async () => true,
    models: () => [],
    provider: 'qwenwork',
  });
  assert.equal(status.remaining, 2100);
  assert.equal(status.used, undefined);
  assert.equal(status.total, undefined);
  assert.deepEqual(status.pools, [
    { kind: 'daily', remaining: 118.5 },
    { kind: 'long-term', remaining: 2000 },
  ]);
  assert.equal(status.runsOutAt, '2026-12-11T00:00:00.000Z');
  assert.equal(status.runsOut, 127);
  assert.equal(status.exceeded, false, '真实 exceeded 标志要下发');
});

test('有 total 的分支不下发 pools（窗口数据已经齐全）', async () => {
  const status = await qwenWorkWebStatus({
    getAccountContext: async () => ({
      user: { name: 'Paid' },
      plan: { name: 'Pro' },
      quota: { remaining: 750, total: 1000, used: 250 },
    }),
    tokenAvailable: async () => true,
    models: () => [],
    provider: 'qwenwork',
  });
  assert.equal(status.total, 1000);
  assert.equal(status.used, 250);
  assert.equal(status.pools, undefined);
  assert.equal(status.runsOutAt, undefined);
  assert.equal(status.runsOut, undefined);
  assert.equal(status.exceeded, undefined, '上游没给标志就不要造一个');
});

test('exceeded 分支：数据层只透传原值，used 仍是 null', async () => {
  const status = await qwenWorkWebStatus({
    getAccountContext: async () => ({
      ...FREE_ACCOUNT,
      quota: { remaining: 0, total: null, used: null, unit: 'credits', exceeded: true },
    }),
    tokenAvailable: async () => true,
    models: () => [],
    provider: 'qwenwork',
  });
  assert.equal(status.remaining, 0, '真实 0 要保留');
  assert.equal(status.exceeded, true);
  assert.equal(status.used, undefined, '数据层不得把 used 改成 100');
});

test('钱包读失败（无 wallets 字段）不降级余额', async () => {
  const status = await qwenWorkWebStatus({
    getAccountContext: async () => ({ ...FREE_ACCOUNT }),
    tokenAvailable: async () => true,
    models: () => [],
    provider: 'qwenwork',
  });
  assert.equal(status.remaining, 2100);
  assert.equal(status.pools, undefined);
  assert.equal(status.runsOutAt, undefined);
});

test('钱包字段畸形时丢弃而不是编造', async () => {
  const status = await qwenWorkWebStatus({
    getAccountContext: async () => ({
      ...FREE_ACCOUNT,
      wallets: {
        balance: 1,
        pools: [{ kind: 'daily' }, { remaining: 5 }, { kind: 'monthly', remaining: 'NaN' }, null, { kind: 'long-term', remaining: 0 }],
        runsOutAt: 'not-a-date',
        runsOut: 'many',
      },
    }),
    tokenAvailable: async () => true,
    models: () => [],
    provider: 'qwenwork',
  });
  assert.deepEqual(status.pools, [{ kind: 'long-term', remaining: 0 }], '只保留形状正确的池子');
  assert.equal(status.runsOutAt, undefined, '非法时间戳要丢弃');
  assert.equal(status.runsOut, undefined, '非法数值要丢弃');
  assert.equal(status.remaining, 2100);
});

// ------------------------------------------------- 契约补充：Allow / 混写 / 隔离 / 可选字段

test('405 响应必须附带正确的 Allow 头', async () => {
  await withServer(qwenWorkStatusHandler(makeDeps()), async ({ port }) => {
    const res = await rawRequest(port, { method: 'POST' });
    assert.equal(res.status, 405);
    assert.equal(res.headers.allow, 'GET');
  });
  await withServer(qwenWorkSettingsHandler(makeSettingsDeps()), async ({ port }) => {
    const res = await rawRequest(port, { method: 'GET', path: QWENWORK_SETTINGS_PATH });
    assert.equal(res.status, 405);
    assert.equal(res.headers.allow, 'POST');
  });
});

test('settings：stallGuard 与模型偏好混写时不静默吞字段，合并结果并失效缓存', async () => {
  const calls = [];
  let invalidated = 0;
  let credInvalidated = 0;
  const handler = qwenWorkSettingsHandler({
    setStallGuard(value) {
      calls.push(['guard', value]);
      return { persisted: true, stallGuard: { enabled: value === true, source: 'settings' } };
    },
    setPreferences(patch) {
      calls.push(['prefs', patch]);
      return {
        persisted: true,
        disabled: patch.disabledModels ?? [],
        defaultModel: patch.defaultModel ?? null,
      };
    },
    invalidateStatus() {
      invalidated += 1;
    },
    invalidateCredential() {
      credInvalidated += 1;
    },
  });

  await withServer(handler, async ({ port }) => {
    const res = await postSettings(port, {
      stallGuard: false,
      disabledModels: ['flash'],
      defaultModel: 'pro',
    });
    assert.equal(res.status, 200);
    const body = JSON.parse(res.text);
    assert.equal(body.ok, true);
    assert.equal(body.persisted, true);
    assert.deepEqual(body.stallGuard, { enabled: false, source: 'settings' });
    assert.deepEqual(body.disabled, ['flash']);
    assert.equal(body.defaultModel, 'pro');
    assert.deepEqual(calls, [
      ['guard', false],
      ['prefs', { disabledModels: ['flash'], defaultModel: 'pro' }],
    ]);
    assert.equal(invalidated, 1);
    assert.equal(credInvalidated, 1);
  });

  // 仅写 stallGuard 时不得误调 setPreferences
  calls.length = 0;
  await withServer(
    qwenWorkSettingsHandler({
      setStallGuard: (v) => {
        calls.push(['guard', v]);
        return { persisted: true, stallGuard: { enabled: Boolean(v) } };
      },
      setPreferences: (p) => {
        calls.push(['prefs', p]);
        return { persisted: true };
      },
    }),
    async ({ port }) => {
      const res = await postSettings(port, { stallGuard: true });
      assert.equal(res.status, 200);
      assert.deepEqual(calls, [['guard', true]]);
    },
  );
});

test('creditBaseline 按 deps 隔离，不同实例互不抬高高水位', async () => {
  const depsA = {
    getAccountContext: async () => ({ user: {}, quota: { remaining: 9000, total: null } }),
    models: () => [],
    provider: 'qwenwork',
  };
  const depsB = {
    getAccountContext: async () => ({ user: {}, quota: { remaining: 1500, total: null } }),
    models: () => [],
    provider: 'qwenwork',
  };
  const a = await qwenWorkWebStatus(depsA);
  const b = await qwenWorkWebStatus(depsB);
  assert.equal(a.creditBaseline, 9000);
  assert.equal(b.creditBaseline, 2000, 'depsB 不得被 depsA 的 9000 污染');
});

test('可选字段 wallets.nextResetAt / dataSharingMode / organizationName 非空才透传', async () => {
  const present = await qwenWorkWebStatus({
    getAccountContext: async () => ({
      user: { name: 'U' },
      dataSharingMode: 'disabled',
      organizationName: 'Acme Corp',
      wallets: { nextResetAt: '2026-12-31T00:00:00.000Z' },
    }),
    models: () => [],
    provider: 'qwenwork',
  });
  assert.equal(present.nextResetAt, '2026-12-31T00:00:00.000Z');
  assert.equal(present.dataSharingMode, 'disabled');
  assert.equal(present.organizationName, 'Acme Corp');

  const empty = await qwenWorkWebStatus({
    getAccountContext: async () => ({
      user: { name: 'U' },
      dataSharingMode: '',
      organizationName: null,
      wallets: { nextResetAt: '' },
    }),
    models: () => [],
    provider: 'qwenwork',
  });
  assert.equal('nextResetAt' in empty, false);
  assert.equal('dataSharingMode' in empty, false);
  assert.equal('organizationName' in empty, false);
});
