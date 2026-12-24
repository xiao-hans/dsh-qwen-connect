/**
 * T7 观测性回归：SSE 丢帧计数/结构化事件 → chat-shim metrics，
 * 以及上游 401/403 → 凭证缓存失效（fake seam）。
 *
 * 断言全部走本地假上游 + fake 依赖，不触网、不消耗真实额度。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { existsSync, readFileSync, statSync } from 'node:fs';

import './trace-sandbox.mjs';

import { SseParser, MAX_SSE_DROP_EVENTS, parseRawUsage } from '../../lib/sse.js';
import { createChatShimHandler } from '../../lib/chat-shim.js';
import { createMetrics } from '../../lib/metrics.js';
import { traceLogPath } from '../../lib/trace.js';
import {
  DEFAULT_INSTALL_ROOT_CANDIDATES,
  defaultInstallRootCandidates,
  registryInstallRoots,
  resetRuntimeIdentityCache,
} from '../../lib/runtime-identity.js';

// ---------------------------------------------------------------------------
// 工具
// ---------------------------------------------------------------------------

/** 构造一个上游风格的信封帧。 */
function envelope(body, extra = {}) {
  return `data:${JSON.stringify({ ...extra, body: typeof body === 'string' ? body : JSON.stringify(body) })}`;
}

/** 构造一个模型分块帧。 */
function chunkFrame(delta, finishReason = undefined) {
  return envelope(
    JSON.stringify({
      choices: [{ delta, index: 0, ...(finishReason === undefined ? {} : { finish_reason: finishReason }) }],
      object: 'chat.completion.chunk',
    }),
    { statusCodeValue: 200, statusCode: 'OK' },
  );
}

/** 起一个假上游：脚本返回 { httpStatus } 或 { pieces }，并统计命中次数。 */
function startFakeUpstream(script) {
  const stats = { hits: 0 };
  const server = http.createServer(async (req, res) => {
    req.resume();
    await new Promise((r) => req.on('end', r));
    stats.hits += 1;
    const outcome = await script(stats.hits);
    if (outcome?.httpStatus !== undefined && outcome.httpStatus !== 200) {
      res.writeHead(outcome.httpStatus, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ code: '101', message: 'Signature invalid' }));
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    for (const piece of outcome.pieces ?? []) {
      res.write(piece);
      await new Promise((r) => setTimeout(r, 1));
    }
    res.end();
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () =>
      resolve({
        stats,
        port: server.address().port,
        close: () => new Promise((done) => server.close(() => done())),
      }),
    );
  });
}

/** 起 shim（与生产一致的 /v1/chat/completions 路由）。 */
function startShim(upstreamUrl, opts = {}) {
  const sharedSecret = 'test-shared-secret';
  const metrics = opts.metrics ?? createMetrics();
  const handler = createChatShimHandler({
    getCredential: async () => ({ token: 'fake-token', user: { id: 'u1' }, loginDeviceId: 'dev-1' }),
    endpoint: upstreamUrl,
    sharedSecret,
    signerFactory: async () => ({
      describe: () => ({}),
      dispose: () => {},
      signInferRequest: (bodyJson) => ({
        url: upstreamUrl,
        headers: { 'Content-Type': 'application/json' },
        body: bodyJson,
        headerCount: 1,
      }),
    }),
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

/** 向 shim 发一条最小聊天请求。 */
function postChat(shim, body = {}) {
  return fetch(shim.base, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${shim.secret}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      model: 'glm-5.2',
      messages: [{ role: 'user', content: 'hi' }],
      ...body,
    }),
  });
}

function traceSize() {
  const file = traceLogPath();
  return existsSync(file) ? statSync(file).size : 0;
}

/** 读取指定偏移之后的 trace 事件。 */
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

async function waitForTrace(offset, predicate, timeoutMs = 2000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const events = traceSince(offset);
    const hit = events.find(predicate);
    if (hit !== undefined) return { hit, events };
    await new Promise((r) => setTimeout(r, 20));
  }
  return { hit: null, events: traceSince(offset) };
}

async function waitFor(predicate, timeoutMs = 2000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = predicate();
    if (value) return value;
    await new Promise((r) => setTimeout(r, 20));
  }
  return null;
}

// ---------------------------------------------------------------------------
// SseParser：超长帧 / 空帧 / 回调隔离
// ---------------------------------------------------------------------------

test('SseParser: 超长帧触发丢弃时计数递增并给出结构化事件', () => {
  const received = [];
  const parser = new SseParser({ maxBufferBytes: 1024, onDrop: (event) => received.push(event) });

  const out = parser.push('x'.repeat(1025));

  assert.deepEqual(out, []);
  assert.equal(parser.droppedFrames, 1);
  assert.equal(parser.lastDrop.reason, 'buffer-overflow');
  assert.equal(parser.lastDrop.bytes, 1025);
  assert.equal(received.length, 1);
  assert.deepEqual(received[0], parser.lastDrop);
  assert.match(received[0].at, /^\d{4}-\d{2}-\d{2}T/);
});

test('SseParser: 空 data 帧逐次计数，事件记录有界', () => {
  const parser = new SseParser();
  for (let i = 0; i < MAX_SSE_DROP_EVENTS + 8; i += 1) parser.push('data:\n\n');

  assert.equal(parser.droppedFrames, MAX_SSE_DROP_EVENTS + 8);
  assert.equal(parser.dropEvents.length, MAX_SSE_DROP_EVENTS, '事件记录必须有界');
  assert.equal(parser.lastDrop.reason, 'empty-data');
  assert.equal(parser.lastDrop.frames, MAX_SSE_DROP_EVENTS + 8);
});

test('SseParser: onDrop 抛异常不影响后续解析', () => {
  const parser = new SseParser({
    onDrop: () => {
      throw new Error('observer boom');
    },
  });

  assert.deepEqual(parser.push('data:\n\n'), []);
  const out = parser.push(`${chunkFrame({ content: 'ok' })}\n\n`);

  assert.equal(parser.droppedFrames, 1);
  assert.equal(out.length, 1);
  assert.match(out[0], /ok/);
});

// ---------------------------------------------------------------------------
// chat-shim：丢帧写入 trace / metrics
// ---------------------------------------------------------------------------

test('chat-shim: 空 data 帧计入 droppedFrames、trace 与 metrics', async () => {
  const upstream = await startFakeUpstream(async () => ({
    pieces: ['data:\n\n', `${chunkFrame({ content: 'ok' }, 'stop')}\n\n`],
  }));
  const shim = await startShim(`http://127.0.0.1:${upstream.port}/upstream`);
  const offset = traceSize();
  try {
    const res = await postChat(shim);
    assert.equal(res.status, 200);
    await res.text();

    const { hit: drop } = await waitForTrace(offset, (e) => e.event === 'sse-dropped');
    assert.ok(drop, '必须留下 sse-dropped 结构化事件');
    assert.equal(drop.reason, 'empty-data');
    assert.ok(drop.count >= 1, 'trace 中必须带累计丢弃计数');

    const sse = await waitFor(
      () => {
        const current = shim.metrics.snapshot().sse;
        return current && current.droppedFrames >= 1 ? current : null;
      },
    );
    assert.ok(sse, '必须写入真实 metrics 的 sse.droppedFrames');
    assert.equal(sse.droppedFrames, 1);
  } finally {
    await shim.close();
    await upstream.close();
  }
});

// ---------------------------------------------------------------------------
// chat-shim：401/403 → 凭证缓存失效
// ---------------------------------------------------------------------------

for (const status of [401, 403]) {
  test(`chat-shim: 上游 ${status} 触发一次凭证失效且不重试`, async () => {
    const upstream = await startFakeUpstream(async () => ({ httpStatus: status }));
    const invalidations = [];
    const shim = await startShim(`http://127.0.0.1:${upstream.port}/upstream`, {
      invalidateCredential: (reason) => invalidations.push(reason),
    });
    const offset = traceSize();
    try {
      const res = await postChat(shim);
      assert.equal(res.status, status);
      const body = await res.json();
      assert.equal(body.error.type, 'api_error');

      assert.deepEqual(invalidations, ['upstream-auth-error'], '只失效一次');
      assert.equal(upstream.stats.hits, 1, '401/403 不应重试');

      const { hit } = await waitForTrace(offset, (e) => e.event === 'credential-invalidated');
      assert.ok(hit, '必须留下 credential-invalidated 事件');
      assert.equal(hit.status, status);
      assert.equal(hit.code, 'notified');
    } finally {
      await shim.close();
      await upstream.close();
    }
  });
}

test('chat-shim: 非鉴权失败（400）不触发凭证失效', async () => {
  const upstream = await startFakeUpstream(async () => ({ httpStatus: 400 }));
  const invalidations = [];
  const shim = await startShim(`http://127.0.0.1:${upstream.port}/upstream`, {
    invalidateCredential: (reason) => invalidations.push(reason),
  });
  try {
    const res = await postChat(shim);
    assert.equal(res.status, 400);
    assert.deepEqual(invalidations, []);
    assert.equal(upstream.stats.hits, 1);
  } finally {
    await shim.close();
    await upstream.close();
  }
});

test('chat-shim: 失效入口抛异常不改变错误透传语义', async () => {
  const upstream = await startFakeUpstream(async () => ({ httpStatus: 401 }));
  const shim = await startShim(`http://127.0.0.1:${upstream.port}/upstream`, {
    invalidateCredential: () => {
      throw new Error('seam boom');
    },
  });
  try {
    const res = await postChat(shim);
    assert.equal(res.status, 401);
    const body = await res.json();
    assert.equal(body.error.type, 'api_error');
  } finally {
    await shim.close();
    await upstream.close();
  }
});

// ---------------------------------------------------------------------------
// runtime-identity：候选惰性求值 + 一次强制重扫
// ---------------------------------------------------------------------------

test('runtime-identity: 默认候选惰性求值、memo 复用、清缓存可重算', () => {
  const first = defaultInstallRootCandidates();
  assert.ok(Array.isArray(first) && first.length > 0);
  assert.equal(defaultInstallRootCandidates(), first, '同一进程内复用 memo');

  resetRuntimeIdentityCache();
  const second = defaultInstallRootCandidates({
    QWEN_INSTALL_DRIVES: 'Z:',
    USERPROFILE: 'C:\\Users\\test',
  });
  assert.ok(second.some((p) => p.startsWith('Z:\\')), '清缓存后必须重新枚举盘符');
  assert.equal(defaultInstallRootCandidates(), second, '重算后重新命中 memo');

  assert.ok(Array.isArray(DEFAULT_INSTALL_ROOT_CANDIDATES), '兼容导出仍是数组');
  assert.deepEqual([...DEFAULT_INSTALL_ROOT_CANDIDATES], [...second]);
});

test('runtime-identity: import 本身不触碰磁盘（候选惰性求值）', async () => {
  const fsMod = await import('node:fs');
  const original = fsMod.default.existsSync;
  let calls = 0;
  fsMod.default.existsSync = (...args) => {
    calls += 1;
    return original.apply(fsMod.default, args);
  };
  try {
    await import(`../../lib/runtime-identity.js?lazy=${Date.now()}`);
  } finally {
    fsMod.default.existsSync = original;
  }
  assert.equal(calls, 0, 'import 时不得枚举盘符');
});

test('runtime-identity: registryInstallRoots({force}) 绕过 memo 重查', () => {
  const first = registryInstallRoots();
  assert.equal(registryInstallRoots(), first, '默认命中 memo（同一引用）');
  const forced = registryInstallRoots({ force: true });
  assert.notEqual(forced, first, 'force 必须重新查询');
  assert.deepEqual(forced, first, '同一环境下结果一致');
});

// ---------------------------------------------------------------------------
// SseParser [DONE] 清空缓冲 / flush() UTF-8 先 decode 后 drain / reasoning_tokens
// ---------------------------------------------------------------------------

test('SseParser: [DONE] 清空剩余缓冲且后续 flush() 返回空数组', () => {
  const parser = new SseParser();
  const out = parser.push('data:{"ok":1}\ndata: [DONE]\ndata:{"tail_without_nl":true}');
  assert.deepEqual(out, ['{"ok":1}']);
  assert.equal(parser.done, true);
  assert.equal(parser.buffer, '');
  assert.deepEqual(parser.flush(), []);
});

test('SseParser: flush() 先冲刷残留 UTF-8 多字节再切出尾帧（不拆成两半）', () => {
  const parser = new SseParser();
  // "中" = 0xE4 0xB8 0xAD；截掉最后一字节以留下悬空解码器状态，且无尾换行
  const prefix = Buffer.from('data:{"text":"hi', 'utf8');
  const partialUtf8 = Buffer.from([0xe4, 0xb8]);
  assert.deepEqual(parser.push(Buffer.concat([prefix, partialUtf8])), []);

  const flushed = parser.flush();
  assert.equal(flushed.length, 1, '先 decode 后 drain 必须把尾帧合为完整的一帧');
  assert.equal(flushed[0], '{"text":"hi\ufffd');
});

test('parseRawUsage: reasoning_tokens 仅在存在且为有限非负数字时附加', () => {
  // 三项核心计数全缺 → 即使给了 reasoning_tokens 也必须返回 null（绝不编造）
  assert.equal(
    parseRawUsage({ completion_tokens_details: { reasoning_tokens: 12 } }),
    null,
  );
  assert.equal(parseRawUsage({ reasoning_tokens: 12 }), null);

  // 缺失 reasoning_tokens 时不得凭空产出 completion_tokens_details
  const withoutReasoning = parseRawUsage({
    prompt_tokens: 10,
    completion_tokens: 5,
    total_tokens: 15,
  });
  assert.equal('completion_tokens_details' in withoutReasoning, false);

  // 嵌套或直接提供有限非负数字时才附加
  const nested = parseRawUsage({
    data: {
      prompt_tokens: 10,
      completion_tokens: 20,
      total_tokens: 30,
      completion_tokens_details: { reasoning_tokens: 7 },
    },
  });
  assert.deepEqual(nested.completion_tokens_details, { reasoning_tokens: 7 });

  const direct = parseRawUsage({
    prompt_tokens: 10,
    completion_tokens: 20,
    total_tokens: 30,
    reasoning_tokens: 0,
  });
  assert.deepEqual(direct.completion_tokens_details, { reasoning_tokens: 0 });
});
