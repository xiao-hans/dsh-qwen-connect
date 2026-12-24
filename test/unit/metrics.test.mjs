// T2 验收：请求指标窗口 + chat-shim 埋点。
//
// 分两层：
//   ① 纯函数层（createMetrics）：成功率、分位、窗口、样本不足时保持 null；
//   ② 集成层（真实 HTTP 走 chat-shim）：失败请求必须计入指标、阶段耗时齐全、
//      getSession 并发单飞（10 个并发只建 1 个签名会话）。
//
// 红线 4：绝不编造数字。count < 3 时 p50/p90 一律 null，失败请求必须让
// successRate 掉到 0 ——「只统计活下来的请求」是最容易被忽略的失真。
import assert from 'node:assert/strict';
import http from 'node:http';
import { test } from 'node:test';

// 集成层会写 trace，隔离到项目 tmp/（见 trace-sandbox.mjs）。
import './trace-sandbox.mjs';

import { createMetrics, MIN_PERCENTILE_SAMPLES } from '../../lib/metrics.js';
import { startChatShim } from '../../lib/chat-shim.js';

// ---------------------------------------------------------------------------
// 纯函数层
// ---------------------------------------------------------------------------

test('空窗口：成功率与分位都是 null，绝不拿 0 冒充', () => {
  const snapshot = createMetrics().snapshot();
  assert.equal(snapshot.chat.count, 0);
  assert.equal(snapshot.chat.successRate, null);
  assert.equal(snapshot.chat.ttft.p50, null);
  assert.equal(snapshot.chat.ttft.p90, null);
  assert.equal(snapshot.chat.total.p50, null);
  assert.equal(snapshot.chat.last, null);
  assert.equal(snapshot.chat.lastError, null);
});

test('失败请求计入 count，successRate 必须为 0', () => {
  const metrics = createMetrics({ size: 10 });
  metrics.recordChat({ ok: false, code: 'UPSTREAM_FAIL', stage: 'upstream-fetch', totalMs: 120 });
  const chat = metrics.snapshot().chat;
  assert.equal(chat.count, 1);
  assert.equal(chat.ok, 0);
  assert.equal(chat.err, 1);
  assert.equal(chat.successRate, 0);
  assert.equal(chat.last.code, 'UPSTREAM_FAIL');
  assert.equal(chat.lastError.code, 'UPSTREAM_FAIL');
  assert.equal(chat.lastError.stage, 'upstream-fetch');
});

test('count < 3 时分位保持 null，第 3 个样本才给分位', () => {
  const metrics = createMetrics({ size: 10 });
  metrics.recordChat({ ok: true, ttftMs: 10, totalMs: 100 });
  metrics.recordChat({ ok: true, ttftMs: 20, totalMs: 200 });
  let chat = metrics.snapshot().chat;
  assert.equal(chat.count, 2);
  assert.equal(chat.successRate, 1);
  assert.equal(chat.ttft.count, 2, 'count 统计真实样本数');
  assert.equal(chat.ttft.p50, null);
  assert.equal(chat.ttft.p90, null);

  metrics.recordChat({ ok: true, ttftMs: 30, totalMs: 300 });
  chat = metrics.snapshot().chat;
  assert.equal(chat.count < MIN_PERCENTILE_SAMPLES, false);
  assert.equal(chat.ttft.p50, 20, '最近秩法：3 个样本的 p50 是第 2 个');
  assert.equal(chat.ttft.p90, 30);
  assert.equal(chat.total.p50, 200);
});

test('窗口滚动：只保留最近 size 个请求', () => {
  const metrics = createMetrics({ size: 3 });
  metrics.recordChat({ ok: false, code: 'E1' });
  metrics.recordChat({ ok: true });
  metrics.recordChat({ ok: true });
  metrics.recordChat({ ok: true });
  const chat = metrics.snapshot().chat;
  assert.equal(chat.count, 3);
  assert.equal(chat.window, 3);
  assert.equal(chat.successRate, 1, '最老的失败请求已滚出窗口');
  assert.equal(chat.lastError, null);
});

test('非法输入不会被编造成 0：NaN / 负值 / 非字符串 code 一律丢弃', () => {
  const metrics = createMetrics({ size: 5 });
  metrics.recordChat({ ok: true, code: 42, ttftMs: Number.NaN, totalMs: -5, outputChars: 'lots' });
  const chat = metrics.snapshot().chat;
  assert.equal(chat.count, 1);
  assert.equal(chat.last.code, 'OK', 'ok 请求缺 code 时用 OK');
  assert.equal(chat.ttft.count, 0);
  assert.equal(chat.ttft.p50, null);
  assert.equal(chat.total.count, 0);
});

test('阶段耗时：样本不足 null，够了才给分位', () => {
  const metrics = createMetrics({ size: 10 });
  metrics.recordStage('credential', 5);
  metrics.recordStage('credential', 15);
  metrics.recordStage('bad-stage', -1);
  metrics.recordStage('', 10);
  let stages = metrics.snapshot().stages;
  assert.equal(stages.credential.count, 2);
  assert.equal(stages.credential.lastMs, 15);
  assert.equal(stages.credential.p50, null);
  assert.equal(stages[''], undefined, '空 stage 名不入表');

  metrics.recordStage('credential', 25);
  stages = metrics.snapshot().stages;
  assert.equal(stages.credential.p50, 15);
  assert.equal(stages.credential.p90, 25);
  assert.equal(stages['bad-stage'], undefined, '负数耗时不入表');
});

test('credential/catalog/sse 摘要只留标量白名单字段', () => {
  const metrics = createMetrics();
  metrics.recordCredential({ mode: 'dpapi', lastMs: 3, secret: 'leak', extra: { nested: 1 } });
  metrics.recordCatalog({ source: 'upstream', stale: false, count: 7, payload: 'x' });
  metrics.recordSse({ droppedFrames: 2, raw: { a: 1 } });
  const snapshot = metrics.snapshot();
  assert.deepEqual(snapshot.credential, { mode: 'dpapi', lastMs: 3 });
  assert.deepEqual(snapshot.catalog, { source: 'upstream', stale: false, count: 7 });
  assert.deepEqual(snapshot.sse, { droppedFrames: 2 });
});

// ---------------------------------------------------------------------------
// 集成层：真实 HTTP 走 chat-shim
// ---------------------------------------------------------------------------

const sleep = (ms) =>
  new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
  });

function envelope(body, extra = {}) {
  return `data:${JSON.stringify({ ...extra, body: typeof body === 'string' ? body : JSON.stringify(body) })}`;
}

function chunkFrame(delta, finishReason = undefined) {
  return envelope(
    JSON.stringify({
      choices: [{ delta, index: 0, ...(finishReason === undefined ? {} : { finish_reason: finishReason }) }],
      object: 'chat.completion.chunk',
    }),
    { statusCodeValue: 200, statusCode: 'OK', headers: { 'X-Model-Name': ['flash'] } },
  );
}

async function startUpstream(t, handle) {
  const server = http.createServer((req, res) => {
    req.resume();
    handle(req, res);
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  t.after(
    () =>
      new Promise((resolve) => {
        server.closeAllConnections?.();
        server.close(() => resolve());
      }),
  );
  return `http://127.0.0.1:${server.address().port}/agent_chat_generation`;
}

async function startShim(t, endpoint, overrides = {}) {
  const shim = await startChatShim({
    endpoint,
    getCredential: async () => ({ token: 'synthetic-test-token' }),
    getIdleTimeoutMs: 2000,
    signerFactory: async () => ({
      describe: () => ({}),
      dispose: () => {},
      signInferRequest: (bodyJson) => ({
        url: endpoint,
        headers: { 'Content-Type': 'application/json' },
        body: bodyJson,
      }),
    }),
    ...overrides,
  });
  t.after(() => shim.close());
  return shim;
}

function post(shim, body) {
  return fetch(shim.baseUrl, {
    method: 'POST',
    headers: { Authorization: `Bearer ${shim.sharedSecret}`, 'Content-Type': 'application/json' },
    body,
  });
}

const VALID_BODY = JSON.stringify({ model: 'qwen3.8-flash', messages: [{ role: 'user', content: 'hi' }] });

test('集成：参数错误请求计入指标（successRate 0、code 为拒绝原因）', { timeout: 10000 }, async (t) => {
  const endpoint = await startUpstream(t, (_req, res) => {
    res.writeHead(500);
    res.end('{}');
  });
  const metrics = createMetrics();
  const shim = await startShim(t, endpoint, { metrics });

  const response = await post(shim, 'this is not json {{{');
  assert.equal(response.status, 400);
  await response.text();

  const chat = metrics.snapshot().chat;
  assert.equal(chat.count, 1);
  assert.equal(chat.ok, 0);
  assert.equal(chat.successRate, 0);
  assert.equal(chat.last.code, 'invalid-json');
  assert.equal(chat.lastError.code, 'invalid-json');
  assert.equal(chat.ttft.p50, null, '没有任何正文样本时分位必须是 null');
});

test('集成：上游 5xx 计为 UPSTREAM_5XX，不能被当成成功', { timeout: 10000 }, async (t) => {
  const endpoint = await startUpstream(t, (_req, res) => {
    res.writeHead(503, { 'Content-Type': 'application/json' });
    res.end('{"error":"overloaded"}');
  });
  const metrics = createMetrics();
  const shim = await startShim(t, endpoint, { metrics });

  const response = await post(shim, VALID_BODY);
  assert.equal(response.status, 503);
  await response.text();

  const chat = metrics.snapshot().chat;
  assert.equal(chat.count, 1);
  assert.equal(chat.successRate, 0);
  assert.equal(chat.last.code, 'UPSTREAM_5XX');
});

test('集成：成功流记 OK，阶段耗时齐全且短窗口分位仍为 null', { timeout: 10000 }, async (t) => {
  const endpoint = await startUpstream(t, (_req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.write(`${chunkFrame({ content: '你好' })}\n\n`);
    res.write(`${chunkFrame({}, 'stop')}\n\n`);
    res.end();
  });
  const metrics = createMetrics();
  const shim = await startShim(t, endpoint, { metrics });

  const response = await post(shim, VALID_BODY);
  assert.equal(response.status, 200);
  const body = await response.text();
  assert.ok(body.includes('你好'), '先确认流真的走通了');

  const chat = metrics.snapshot().chat;
  assert.equal(chat.count, 1);
  assert.equal(chat.ok, 1);
  assert.equal(chat.successRate, 1);
  assert.equal(chat.last.code, 'OK');
  assert.equal(chat.ttft.count, 1, '首正文耗时必须被记录');
  assert.equal(chat.ttft.p50, null, '单样本不给分位');

  const stages = metrics.snapshot().stages;
  for (const name of ['credential', 'sign', 'header', 'first-content', 'stream']) {
    assert.ok(stages[name] !== undefined, `阶段 ${name} 必须被记录`);
    assert.equal(stages[name].count, 1);
    assert.equal(typeof stages[name].lastMs, 'number');
  }
});

test('getSession 单飞：10 个并发请求只建 1 个签名会话（空 token）', { timeout: 15000 }, async (t) => {
  const endpoint = await startUpstream(t, (_req, res) => {
    res.writeHead(500);
    res.end('{}');
  });
  let signerCalls = 0;
  const shim = await startShim(t, endpoint, {
    // 空 token：旧实现里「token 相同才复用」的条件不成立，每个并发请求都会重建。
    getCredential: async () => ({ token: '' }),
    signerFactory: async () => {
      signerCalls += 1;
      await sleep(30);
      return {
        describe: () => ({}),
        dispose: () => {},
        signInferRequest: (bodyJson) => ({
          url: endpoint,
          headers: { 'Content-Type': 'application/json' },
          body: bodyJson,
        }),
      };
    },
  });

  const responses = await Promise.all(Array.from({ length: 10 }, () => post(shim, VALID_BODY)));
  for (const response of responses) {
    assert.equal(response.status, 500, '上游 500 必须原样回给客户端');
    await response.text();
  }
  assert.equal(signerCalls, 1, `并发 10 次只能建 1 个会话，实际 ${signerCalls}`);
});

test('getSession 单飞：正常 token 下并发同样只建 1 个会话', { timeout: 15000 }, async (t) => {
  const endpoint = await startUpstream(t, (_req, res) => {
    res.writeHead(500);
    res.end('{}');
  });
  let signerCalls = 0;
  const shim = await startShim(t, endpoint, {
    signerFactory: async () => {
      signerCalls += 1;
      await sleep(30);
      return {
        describe: () => ({}),
        dispose: () => {},
        signInferRequest: (bodyJson) => ({
          url: endpoint,
          headers: { 'Content-Type': 'application/json' },
          body: bodyJson,
        }),
      };
    },
  });

  const responses = await Promise.all(Array.from({ length: 10 }, () => post(shim, VALID_BODY)));
  for (const response of responses) await response.text();
  assert.equal(signerCalls, 1, `并发 10 次只能建 1 个会话，实际 ${signerCalls}`);
});
