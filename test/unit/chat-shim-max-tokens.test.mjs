// 分片 H1 回归：输出上限（parameters.max_tokens）的取值来源。
//
// 约定：
//   1) 目录学得到逐模型上限（catalog 条目带合法正数 maxTokens）→ 用学到的值；
//   2) 学不到（条目无 maxTokens / 非法）→ buildInferBody 回退实测兜底 32000；
//   3) 无论哪种，`parameters.max_tokens` 都**显式发送**——这本身就是
//      「pro 长输入挂起」的护栏（见 docs/已知上游边界.md §1），不得移除。
//
// 全部走本地假上游，不触网、不消耗额度。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';

import './trace-sandbox.mjs';

const { startChatShim } = await import('../../lib/chat-shim.js');
const { setActiveCatalog, resetCatalog, MAX_OUTPUT_TOKENS } = await import('../../lib/models.js');

const SECRET = 'max-tokens-test';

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

/** 起一个记录请求体的假上游 + shim，返回 { inferBodies, shim, close }。 */
async function startHarness(t) {
  const inferBodies = [];
  const upstream = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    inferBodies.push(Buffer.concat(chunks).toString('utf8'));
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.write(`${chunkFrame({ content: 'ok' }, 'stop')}\n\n`);
    res.end();
  });
  await new Promise((resolve, reject) => {
    upstream.once('error', reject);
    upstream.listen(0, '127.0.0.1', resolve);
  });
  const endpoint = `http://127.0.0.1:${upstream.address().port}/agent_chat_generation`;
  const shim = await startChatShim({
    endpoint,
    sharedSecret: SECRET,
    getCredential: async () => ({ token: 'synthetic-test-token' }),
    getIdleTimeoutMs: 2000,
    signerFactory: async () => ({
      signInferRequest: (bodyJson) => ({
        url: endpoint,
        headers: { 'content-type': 'application/json' },
        body: bodyJson,
      }),
    }),
  });
  t.after(async () => {
    const closed = new Promise((resolve) => upstream.close(resolve));
    upstream.closeAllConnections();
    await closed;
    await shim.close();
  });
  return { inferBodies, shim };
}

async function post(harness, model) {
  const res = await fetch(harness.shim.baseUrl, {
    method: 'POST',
    headers: { Authorization: `Bearer ${SECRET}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ model, messages: [{ role: 'user', content: 'hi' }] }),
  });
  assert.equal(res.status, 200);
  await res.text();
}

test('目录学到逐模型上限时，parameters.max_tokens 用学到的值', { timeout: 15000 }, async (t) => {
  setActiveCatalog(
    [
      {
        id: 'flash',
        shortName: '标准',
        maxTokens: 131072,
        contextWindow: 1_000_000,
        availableContextWindows: [1_000_000],
      },
    ],
    { fetchedAt: '2026-12-09T00:00:00.000Z' },
  );
  t.after(() => resetCatalog());

  const harness = await startHarness(t);
  await post(harness, 'flash');

  assert.equal(harness.inferBodies.length, 1);
  const body = JSON.parse(harness.inferBodies[0]);
  assert.equal(body.parameters.max_tokens, 131072, '必须采用 catalog 学到的逐模型上限');
});

test('学不到上限时回退 32000，且 max_tokens 仍然显式发送', { timeout: 15000 }, async (t) => {
  setActiveCatalog([{ id: 'flash', shortName: '标准', contextWindow: 1_000_000 }], {
    fetchedAt: '2026-12-09T00:00:00.000Z',
  });
  t.after(() => resetCatalog());

  const harness = await startHarness(t);
  await post(harness, 'flash');

  const body = JSON.parse(harness.inferBodies[0]);
  assert.equal(body.parameters.max_tokens, MAX_OUTPUT_TOKENS, '兜底值必须是实测 32000');
});