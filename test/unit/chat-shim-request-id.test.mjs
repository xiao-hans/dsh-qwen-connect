// 分片 G 回归：签名推理请求必须带 `X-Request-Id`，且与 trace 的 requestId、
// 请求体 request_id（= request_set_id）同值。
//
// 背景：参考包 qoder 对每个网关调用都带一个全新的 `X-Request-Id`（缺它等于
// 「无客户端自述」）。本插件的签名请求头由 WASM 产出、不可改，因此在
// chat-shim 提交 fetch 时叠加该头；值复用本请求既有的 requestId，让上游侧
// 可以把这一单与我们的 trace 对上。
//
// 全部走本地假上游，不触网、不消耗额度。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { readFile } from 'node:fs/promises';

import './trace-sandbox.mjs';

const { startChatShim } = await import('../../lib/chat-shim.js');
const { traceLogPath } = await import('../../lib/trace.js');

const SECRET = 'request-id-test';
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** 上游风格信封帧（与 queue-semantics.test.mjs 同形）。 */
function envelope(body, extra = {}) {
  return `data:${JSON.stringify({ ...extra, body: typeof body === 'string' ? body : JSON.stringify(body) })}`;
}

function chunkFrame(delta, finishReason = undefined) {
  return envelope(
    JSON.stringify({
      choices: [{ delta, index: 0, ...(finishReason === undefined ? {} : { finish_reason: finishReason }) }],
      object: 'chat.completion.chunk',
    }),
    { statusCodeValue: 200, statusCode: 'OK' },
  );
}

async function readTrace() {
  try {
    const text = await readFile(traceLogPath(), 'utf8');
    const trimmed = text.trim();
    return trimmed === '' ? [] : trimmed.split('\n').map((line) => JSON.parse(line));
  } catch {
    return [];
  }
}

test('签名请求头带 X-Request-Id，且与 trace 的 requestId、请求体 request_id 一致', { timeout: 15000 }, async (t) => {
  const seen = { headers: [], bodies: [] };
  const upstream = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    seen.headers.push(req.headers);
    seen.bodies.push(Buffer.concat(chunks).toString('utf8'));
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.write(`${chunkFrame({ content: 'ok' }, 'stop')}\n\n`);
    res.end();
  });
  await new Promise((resolve, reject) => {
    upstream.once('error', reject);
    upstream.listen(0, '127.0.0.1', resolve);
  });
  t.after(async () => {
    const closed = new Promise((resolve) => upstream.close(resolve));
    upstream.closeAllConnections();
    await closed;
  });
  const endpoint = `http://127.0.0.1:${upstream.address().port}/agent_chat_generation`;

  const shim = await startChatShim({
    endpoint,
    sharedSecret: SECRET,
    getCredential: async () => ({ token: 'synthetic-test-token' }),
    getIdleTimeoutMs: 2000,
    // 假签名器：headers 模拟 WASM 产出（不含 X-Request-Id），验证是 shim 叠加的。
    signerFactory: async () => ({
      signInferRequest: (bodyJson) => ({
        url: endpoint,
        headers: { 'content-type': 'application/json' },
        body: bodyJson,
      }),
    }),
  });
  t.after(() => shim.close());

  const before = (await readTrace()).length;
  const res = await fetch(shim.baseUrl, {
    method: 'POST',
    headers: { Authorization: `Bearer ${SECRET}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: 'flash', messages: [{ role: 'user', content: 'hi' }] }),
  });
  assert.equal(res.status, 200);
  await res.text();

  assert.equal(seen.headers.length, 1, '只应打到上游一次');
  const headerId = seen.headers[0]['x-request-id'];
  assert.match(headerId, UUID_RE, 'X-Request-Id 必须是 UUID 形态');
  assert.equal(
    JSON.parse(seen.bodies[0]).request_id,
    headerId,
    '请求头 X-Request-Id 必须与请求体 request_id 同源',
  );

  const rows = (await readTrace()).slice(before);
  const requestIn = rows.find((row) => row.event === 'request-in');
  assert.ok(requestIn, '必须留下 request-in 事件');
  assert.equal(requestIn.requestId, headerId, '请求头必须与 trace 的 requestId 一致');
});