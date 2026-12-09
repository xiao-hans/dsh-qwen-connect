/**
 * 分片 B 回归：上游「排队」语义（code 10605 / isQueued）不得被当成鉴权失效，
 * 且必须「保活—轮询—放行后重发」，放弃时归还租约。
 *
 * 全部走本地假上游 + fake 依赖，不触网、不消耗真实额度。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { existsSync, readFileSync, statSync } from 'node:fs';

import './trace-sandbox.mjs';

import { createChatShimHandler, QUEUE } from '../../lib/chat-shim.js';
import { createMetrics } from '../../lib/metrics.js';
import { traceLogPath } from '../../lib/trace.js';

// ---------------------------------------------------------------------------
// 工具
// ---------------------------------------------------------------------------

/** 上游风格信封帧。 */
function envelope(body, extra = {}) {
  return `data:${JSON.stringify({ ...extra, body: typeof body === 'string' ? body : JSON.stringify(body) })}`;
}

/** 模型分块帧。 */
function chunkFrame(delta, finishReason = undefined) {
  return envelope(
    JSON.stringify({
      choices: [{ delta, index: 0, ...(finishReason === undefined ? {} : { finish_reason: finishReason }) }],
      object: 'chat.completion.chunk',
    }),
    { statusCodeValue: 200, statusCode: 'OK' },
  );
}

/**
 * 假上游：按路径分流（infer / queue status / finish），并统计每种命中次数。
 *
 * @param {{
 *   infer?: (hit: number, raw: string) => any,
 *   status?: (hit: number, url: URL) => any,
 *   finish?: (hit: number, raw: string) => any,
 * }} handlers
 */
function startFakeUpstream(handlers) {
  const stats = { infer: 0, status: 0, finish: 0, inferBodies: [], finishBodies: [], statusUrls: [] };
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const raw = Buffer.concat(chunks).toString('utf8');
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');

    let outcome;
    if (url.pathname === QUEUE.statusPath) {
      stats.status += 1;
      stats.statusUrls.push(url);
      outcome = await handlers.status?.(stats.status, url);
    } else if (url.pathname === QUEUE.finishPath) {
      stats.finish += 1;
      stats.finishBodies.push(raw);
      outcome = await handlers.finish?.(stats.finish, raw);
    } else {
      stats.infer += 1;
      stats.inferBodies.push(raw);
      outcome = await handlers.infer?.(stats.infer, raw);
    }

    const status = outcome?.httpStatus ?? 200;
    if (Array.isArray(outcome?.pieces)) {
      res.writeHead(status, { 'Content-Type': 'text/event-stream' });
      for (const piece of outcome.pieces) res.write(piece);
      res.end();
      return;
    }
    res.writeHead(status, { 'Content-Type': 'application/json' });
    res.end(typeof outcome?.text === 'string' ? outcome.text : JSON.stringify(outcome?.body ?? {}));
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () =>
      resolve({
        stats,
        origin: `http://127.0.0.1:${server.address().port}`,
        close: () => new Promise((done) => server.close(() => done())),
      }),
    );
  });
}

/** 起 shim（生产同款 /v1/chat/completions 路由），signer 同时支持 infer / signRequest。 */
function startShim(upstream, opts = {}) {
  const sharedSecret = 'test-shared-secret';
  const metrics = opts.metrics ?? createMetrics();
  const signer = {
    describe: () => ({}),
    dispose: () => {},
    signInferRequest: (bodyJson) => ({
      url: `${upstream.origin}/upstream`,
      headers: { 'Content-Type': 'application/json' },
      body: bodyJson,
      headerCount: 1,
    }),
    signRequest: ({ path, body }) => ({
      url: `${upstream.origin}${path}`,
      headers: { 'Content-Type': 'application/json' },
      body: body ?? '',
      headerCount: 1,
    }),
  };
  const handler = createChatShimHandler({
    getCredential: async () => ({ token: 'fake-token', user: { id: 'u1' }, loginDeviceId: 'dev-1' }),
    endpoint: `${upstream.origin}/upstream`,
    sharedSecret,
    signerFactory: async () => signer,
    metrics,
    ...opts,
  });
  const server = http.createServer((req, res) => {
    if (!req.url || !req.url.startsWith('/v1/chat/completions')) {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'not found', type: 'invalid_request_error' } }));
      return;
    }
    handler(req, res).catch(() => {});
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      resolve({
        base: `http://127.0.0.1:${server.address().port}/v1/chat/completions`,
        secret: sharedSecret,
        metrics,
        close: () => new Promise((done) => server.close(() => done())),
      });
    });
  });
}

function postChat(shim, body = {}) {
  return fetch(shim.base, {
    method: 'POST',
    headers: { Authorization: `Bearer ${shim.secret}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: 'glm-5.2', messages: [{ role: 'user', content: 'hi' }], ...body }),
  });
}

function traceSize() {
  const file = traceLogPath();
  return existsSync(file) ? statSync(file).size : 0;
}

function traceSince(offset) {
  const file = traceLogPath();
  if (!existsSync(file)) return [];
  const text = readFileSync(file).subarray(offset).toString('utf8');
  return text
    .split('\n')
    .filter((line) => line.trim() !== '')
    .map((line) => {
      try {
        return JSON.parse(line);
      } catch {
        return null;
      }
    })
    .filter(Boolean);
}

async function waitForTrace(offset, predicate, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const events = traceSince(offset);
    const hit = events.find(predicate);
    if (hit !== undefined) return { hit, events };
    await new Promise((r) => setTimeout(r, 20));
  }
  return { hit: null, events: traceSince(offset) };
}

// ---------------------------------------------------------------------------
// ① 非流式：HTTP 401 + 双层信封 10605 → 503 + Retry-After，且不动凭证
// ---------------------------------------------------------------------------

test('queue: 401 双层信封 10605 归为排队（503 + Retry-After），不失效凭证', async () => {
  const upstream = await startFakeUpstream({
    // 实测形态：外层 403/401，真语义在 message 字符串里的第二层 JSON。
    infer: () => ({
      httpStatus: 401,
      text: JSON.stringify({
        code: '403',
        message: JSON.stringify({ code: '10605', isQueued: true, retryAfterSeconds: 42 }),
      }),
    }),
    status: () => ({ body: { data: { isQueued: true, serviceAvailable: true } } }),
  });
  const invalidations = [];
  const shim = await startShim(upstream, {
    invalidateCredential: (reason) => invalidations.push(reason),
    queue: { budgetMs: 200, backoffMinMs: 40, backoffMaxMs: 60 },
  });
  const offset = traceSize();
  try {
    const res = await postChat(shim);
    assert.equal(res.status, 503, '排队放弃要给 503，不是 401');
    assert.equal(res.headers.get('retry-after'), '42', 'Retry-After 取内层 retryAfterSeconds');
    const body = await res.json();
    assert.equal(body.error.type, 'api_error');
    assert.match(body.error.message, /queue is full/i);

    assert.deepEqual(invalidations, [], '排队绝不能被当成鉴权失效');
    assert.equal(upstream.stats.infer, 1, '排队响应跳过重试预算，infer 只打一次');

    const { hit: wait } = await waitForTrace(offset, (e) => e.event === 'queue-wait');
    assert.ok(wait, '必须留下 queue-wait 事件');
    assert.equal(wait.code, 'queued');
    const { hit: giveUp } = await waitForTrace(offset, (e) => e.event === 'queue-give-up');
    assert.ok(giveUp, '必须留下 queue-give-up 事件');
    assert.equal(giveUp.code, 'budget');
    const { events } = await waitForTrace(offset, () => false, 60);
    assert.equal(
      events.some((e) => e.event === 'credential-invalidated'),
      false,
      '不得出现 credential-invalidated',
    );
  } finally {
    await shim.close();
    await upstream.close();
  }
});

// ---------------------------------------------------------------------------
// ② 流内错误帧：statusCodeValue 403 + body 里 code 10605 → 流内 code:'queued'
// ---------------------------------------------------------------------------

test('queue: 流内 403 + code 10605 → error 帧带 code:queued，且不动凭证', async () => {
  const upstream = await startFakeUpstream({
    infer: () => ({
      pieces: [
        `${envelope(JSON.stringify({ code: '10605', message: '请稍后重试' }), {
          statusCodeValue: 403,
          statusCode: 'FORBIDDEN',
        })}\n\n`,
      ],
    }),
  });
  const invalidations = [];
  const shim = await startShim(upstream, {
    invalidateCredential: (reason) => invalidations.push(reason),
    queue: { budgetMs: 300, backoffMinMs: 40, backoffMaxMs: 60 },
  });
  try {
    const res = await postChat(shim);
    assert.equal(res.status, 200, '流已开：状态码不可改，只能流内报错');
    const text = await res.text();
    assert.match(text, /"code":"queued"/, '下游必须能认出这是排队而不是内容错误');
    assert.match(text, /请稍后重试/);
    assert.deepEqual(invalidations, [], '流内 403 排队不得失效凭证');
    assert.equal(upstream.stats.infer, 1);
  } finally {
    await shim.close();
    await upstream.close();
  }
});

// ---------------------------------------------------------------------------
// ③ 放行后重发：isQueued 两次 true 后 false → 成功，且 request_set_id 不变
// ---------------------------------------------------------------------------

test('queue: 轮询到放行后重发成功，request_set_id 保持不变', async () => {
  const upstream = await startFakeUpstream({
    infer: (hit) => {
      if (hit === 1) return { httpStatus: 503, body: { code: '10605', message: '队列已满' } };
      return { pieces: [`${chunkFrame({ content: 'ok' }, 'stop')}\n\n`] };
    },
    status: (hit) => ({
      body: { data: { isQueued: hit <= 2, serviceAvailable: true, queueType: 'slow' } },
    }),
  });
  const shim = await startShim(upstream, {
    queue: { budgetMs: 5000, backoffMinMs: 40, backoffMaxMs: 80, recoveries: 3 },
  });
  const offset = traceSize();
  try {
    const res = await postChat(shim, { stream: true });
    assert.equal(res.status, 200);
    const text = await res.text();
    assert.match(text, /"content":"ok"/);
    assert.match(text, /\[DONE\]/);

    assert.equal(upstream.stats.infer, 2, '放行后必须重发一次');
    assert.ok(upstream.stats.status >= 2);
    const ids = upstream.stats.inferBodies.map((raw) => JSON.parse(raw).request_set_id);
    assert.equal(typeof ids[0], 'string');
    assert.ok(ids[0].length > 0);
    assert.deepEqual(ids, [ids[0], ids[0]], '重发必须沿用同一 request_set_id（队列靠它找回这一单）');
    assert.equal(JSON.parse(upstream.stats.inferBodies[0]).request_id, ids[0]);

    const { hit: ready } = await waitForTrace(offset, (e) => e.event === 'queue-ready');
    assert.ok(ready, '必须留下 queue-ready 事件');
    assert.ok(ready.count >= 1);
  } finally {
    await shim.close();
    await upstream.close();
  }
});

// ---------------------------------------------------------------------------
// ④ 流式：等待期用 SSE 注释帧保活（否则客户端空闲判死）
// ---------------------------------------------------------------------------

test('queue: 流式等待期发送 : keep-alive 注释帧', async () => {
  const upstream = await startFakeUpstream({
    infer: () => ({ httpStatus: 503, body: { code: '10605' } }),
    status: () => ({ body: { data: { isQueued: true, serviceAvailable: true } } }),
  });
  const shim = await startShim(upstream, {
    queue: { budgetMs: 700, beatMs: 60, backoffMinMs: 40, backoffMaxMs: 60 },
  });
  try {
    const res = await postChat(shim, { stream: true });
    assert.equal(res.status, 200, '保活要求先把 200 + SSE 头发出去');
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let text = '';
    const deadline = Date.now() + 3000;
    while (Date.now() < deadline && !text.includes(': keep-alive')) {
      const { value, done } = await reader.read();
      if (done) break;
      text += decoder.decode(value, { stream: true });
    }
    assert.match(text, /: keep-alive/, '等待期必须有注释帧');
    // 预算耗尽后必须以流内 error 帧 + [DONE] 收尾，而不是静默断流。
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      text += decoder.decode(value, { stream: true });
    }
    assert.match(text, /"code":"queued"/);
    assert.match(text, /\[DONE\]/);
  } finally {
    await shim.close();
    await upstream.close();
  }
});

// ---------------------------------------------------------------------------
// ⑤ 放弃排队 → 归还租约（POST ask/finish）+ 503 + Retry-After
// ---------------------------------------------------------------------------

test('queue: 预算耗尽时归还租约一次并返回 503', async () => {
  const upstream = await startFakeUpstream({
    infer: () => ({ httpStatus: 503, body: { code: '10605', message: '队列已满' } }),
    status: () => ({ body: { data: { isQueued: true, serviceAvailable: true } } }),
    finish: () => ({ body: { success: true } }),
  });
  const shim = await startShim(upstream, {
    queue: { budgetMs: 200, backoffMinMs: 40, backoffMaxMs: 60 },
  });
  const offset = traceSize();
  try {
    const res = await postChat(shim);
    assert.equal(res.status, 503);
    assert.equal(res.headers.get('retry-after'), '30', '无 retryAfterSeconds 时用表里的 30s');
    await res.text();

    assert.equal(upstream.stats.finish, 1, '放弃时必须归还租约（且只一次）');
    const finishBody = JSON.parse(upstream.stats.finishBodies[0]);
    assert.equal(finishBody.request_set_id, JSON.parse(upstream.stats.inferBodies[0]).request_set_id);
    assert.equal(finishBody.user_id, 'u1');
    assert.equal(finishBody.model_key, 'glm-5.2');
    assert.equal(typeof finishBody.time_consumed, 'number');

    const { hit } = await waitForTrace(offset, (e) => e.event === 'queue-finish');
    assert.ok(hit, '必须留下 queue-finish 事件');
    assert.equal(hit.ok, true);

    // 轮询 URL 必须带上这一单的钥匙和模型。
    const u = upstream.stats.statusUrls[0];
    assert.equal(u.searchParams.get('requestSetId'), finishBody.request_set_id);
    assert.equal(u.searchParams.get('modelKey'), 'glm-5.2');
  } finally {
    await shim.close();
    await upstream.close();
  }
});

// ---------------------------------------------------------------------------
// ⑥ 状态接口坏掉：连续失败到达阈值 → status-failed，且不重发 infer
// ---------------------------------------------------------------------------

test('queue: 状态接口连续失败 → queue-give-up code status-failed', async () => {
  const upstream = await startFakeUpstream({
    infer: () => ({ httpStatus: 503, body: { code: '10605' } }),
    status: () => ({ httpStatus: 500, body: { error: 'boom' } }),
    finish: () => ({ body: { success: true } }),
  });
  const shim = await startShim(upstream, {
    queue: { budgetMs: 5000, backoffMinMs: 20, backoffMaxMs: 40, failures: 3 },
  });
  const offset = traceSize();
  try {
    const res = await postChat(shim);
    assert.equal(res.status, 503);
    await res.text();

    const { hit } = await waitForTrace(offset, (e) => e.event === 'queue-give-up');
    assert.ok(hit, '必须留下 queue-give-up 事件');
    assert.equal(hit.code, 'status-failed');
    assert.equal(upstream.stats.infer, 1, '排队期间不得重发 infer');
  } finally {
    await shim.close();
    await upstream.close();
  }
});