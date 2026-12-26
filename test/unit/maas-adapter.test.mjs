/**
 * QwenWorkMaasAdapter 离线测试（需 DSH @deepseek-ai/dsh-llm peer；裸库缺 peer 时自动 skip）。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

async function loadAdapter(t) {
  try {
    return await import('../../lib/maas-adapter.js');
  } catch (error) {
    if (error?.code === 'ERR_MODULE_NOT_FOUND') {
      t.skip(`host peer dependency unavailable: ${error.message.split('\n')[0]}`);
      return null;
    }
    throw error;
  }
}

function makeFakeRuntime(siteId, opts = {}) {
  const isIntl = siteId === 'intl';
  let authed = opts.authed ?? true;
  const models = opts.models ?? [
    {
      id: isIntl ? 'intl-claude' : 'cn-qwen',
      key: isIntl ? 'intl-claude' : 'cn-qwen',
      displayName: isIntl ? 'Claude Global' : 'Qwen CN',
      format: isIntl ? 'anthropic/messages' : 'openai/chat-completions',
      contextWindow: 200_000,
      availableContextWindows: [200_000],
      maxOutputTokens: 8_192,
      isVl: true,
      isReasoning: true,
      billingRate: 0,
      showZeroPriceFactor: true,
    },
  ];
  return {
    siteId,
    site: {
      id: siteId,
      label: isIntl ? 'QwenWork Global' : 'QwenWork',
      provider: isIntl ? 'qwenwork-intl' : 'qwenwork',
    },
    provider: isIntl ? 'qwenwork-intl' : 'qwenwork',
    config: () => ({ contextWindowTier: 0, maxOutputTokens: 0, retryMaxDelayMs: 60_000 }),
    hasCredential: async () => authed,
    hasCatalogLoaded: () => authed,
    refreshCatalog: async () => models,
    visibleModels: () => (authed ? models : []),
    findModel: (id) => (authed ? models.find((m) => m.id === id) : undefined),
    subtaskRoute: () => null,
    openModelStream: async () => ({
      requestId: 'req-1',
      events: (async function* () {
        yield { kind: 'text-delta', text: isIntl ? 'hello global' : '你好国内' };
        yield { kind: 'usage', usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 } };
        yield { kind: 'finish', reason: 'stop' };
      })(),
    }),
    setAuthed(v) { authed = v; },
  };
}

test('QwenWorkMaasAdapter：双站点注册、未登录空列表、已登录徽标与流式输出', async (t) => {
  const mod = await loadAdapter(t);
  if (!mod) return;
  const { QwenWorkMaasAdapter } = mod;

  const cn = makeFakeRuntime('cn', { authed: false });
  const intl = makeFakeRuntime('intl', { authed: true });
  const adapter = new QwenWorkMaasAdapter({
    runtimes: new Map([
      ['cn', cn],
      ['intl', intl],
    ]),
  });

  assert.equal(adapter.providerInfo('qwenwork').name, 'QwenWork');
  assert.equal(adapter.providerInfo('qwenwork-intl').name, 'QwenWork Global');
  assert.deepEqual(await adapter.listModels('qwenwork'), [], '未登录站点返回空列表');

  const intlModels = await adapter.listModels('qwenwork-intl');
  assert.equal(intlModels.length, 1);
  assert.equal(intlModels[0].id, 'intl-claude');
  assert.deepEqual(intlModels[0].badge, { text: '免费', tone: 'success' });

  const resolved = await adapter.resolveModel('qwenwork-intl', 'intl-claude');
  assert.equal(resolved.context.contextWindow, 200_000);
  assert.ok(resolved.reasoning?.efforts.length > 0);

  const chunks = [];
  for await (const chunk of adapter.stream({
    provider: 'qwenwork-intl',
    model: 'intl-claude',
    messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
  })) {
    chunks.push(chunk);
  }
  assert.ok(chunks.some((c) => c.type === 'text-delta' && c.text === 'hello global'));
  assert.ok(chunks.some((c) => c.type === 'usage' && c.usage.totalTokens === 15));
  assert.ok(chunks.some((c) => c.type === 'finish' && c.reason.kind === 'stop'));
});

// ---------------------------------------------------------------------------
// 端到端离线集成测试（真实 createSiteRuntime + ModelGateway + MaasSessionBroker + maas-drivers）
// ---------------------------------------------------------------------------

function makeMemoryStore(initial = {}) {
  const map = new Map(Object.entries(initial));
  return {
    async read(siteId) {
      return map.get(siteId) ?? null;
    },
    async write(siteId, value) {
      map.set(siteId, value);
    },
    async delete(siteId) {
      map.delete(siteId);
    },
  };
}

function makeSseStreamResponse(frames, status = 200, headers = {}) {
  const encoder = new TextEncoder();
  const body = new ReadableStream({
    start(controller) {
      for (const frame of frames) {
        controller.enqueue(encoder.encode(frame));
      }
      controller.close();
    },
  });
  return new Response(body, {
    status,
    headers: { 'content-type': 'text/event-stream', ...headers },
  });
}

function makeJsonResponse(body, status = 200, headers = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  });
}

function makeSeededCredential(siteId, gatewayOrigin) {
  return {
    version: 1,
    siteId,
    token: `host-token-${siteId}`,
    refreshToken: `refresh-token-${siteId}`,
    expiresAt: Date.now() + 3600_000,
    gatewayOrigin,
    authSource: 'pat',
    user: { id: `u-${siteId}`, name: `User ${siteId}` },
  };
}

async function createRealIntegrationSetup({ siteId, catalogModels, onMaasStream }) {
  const { createSiteRuntime } = await import('../../lib/site-runtime.js');
  const gatewayOrigin = siteId === 'intl' ? 'https://qwenwork.ai' : 'https://qwenwork.cn';
  const maasBaseUrl = siteId === 'intl' ? 'https://maas.qwenwork.ai' : 'https://maas.qwenwork.cn';
  const requests = [];

  const fetchImpl = async (url, init = {}) => {
    const parsedUrl = new URL(String(url));
    const headers = Object.fromEntries(new Headers(init.headers ?? {}).entries());
    const body = typeof init.body === 'string' && init.body ? JSON.parse(init.body) : undefined;
    requests.push({ url: String(url), pathname: parsedUrl.pathname, method: init.method ?? 'GET', headers, body });

    if (parsedUrl.pathname === '/api/desktop/chat-modes') {
      return makeJsonResponse({ schema_version: 2, catalog: catalogModels });
    }
    if (parsedUrl.pathname === '/api/desktop-sessions') {
      return makeJsonResponse({
        session_id: body?.session_id ?? '11111111-1111-4111-8111-111111111111',
        access_token: `maas-access-${siteId}`,
        base_url: maasBaseUrl,
        expires_in: 3600,
      });
    }
    return onMaasStream({ url: String(url), pathname: parsedUrl.pathname, headers, body, requests });
  };

  const store = makeMemoryStore({
    [siteId]: makeSeededCredential(siteId, gatewayOrigin),
  });

  const runtime = createSiteRuntime({
    siteId,
    store,
    fetchForEndpoint: () => fetchImpl,
    desktopReuse: { isPaused: () => true, setPaused: () => {} },
    preferences: { load: () => ({ disabled: [], defaultModel: null }), save: (_s, p) => ({ persisted: true, values: { disabled: p.disabledModels ?? [], defaultModel: p.defaultModel ?? null } }) },
    getConfig: () => ({ contextWindowTier: 0, maxOutputTokens: 0, retryMaxDelayMs: 60_000 }),
  });

  return { runtime, requests, maasBaseUrl };
}

test('E2E 集成 1：国内版 openai/chat-completions（system + user + text + usage）', async (t) => {
  const mod = await loadAdapter(t);
  if (!mod) return;
  const { QwenWorkMaasAdapter } = mod;

  const { runtime, requests } = await createRealIntegrationSetup({
    siteId: 'cn',
    catalogModels: [
      {
        key: 'qwen-cn-chat',
        format: 'openai/chat-completions',
        display_name: 'Qwen CN Chat',
        context_config: { default_context_window: 128_000, available_context_windows: [128_000] },
        max_output_tokens: 4096,
      },
    ],
    onMaasStream: () =>
      makeSseStreamResponse([
        'data: {"choices":[{"delta":{"content":"你好，"}}]}\n\n',
        'data: {"choices":[{"delta":{"content":"世界！"},"finish_reason":"stop"}]}\n\n',
        'data: {"choices":[],"usage":{"prompt_tokens":12,"completion_tokens":4}}\n\n',
        'data: [DONE]\n\n',
      ]),
  });

  try {
    const adapter = new QwenWorkMaasAdapter({ runtimes: new Map([['cn', runtime]]) });
    const chunks = [];
    for await (const c of adapter.stream({
      provider: 'qwenwork',
      model: 'qwen-cn-chat',
      system: '你是助手。',
      sessionId: 'sess-cn-1',
      purpose: 'chat',
      messages: [{ role: 'user', content: [{ type: 'text', text: '打招呼' }] }],
    })) {
      chunks.push(c);
    }

    const maasReq = requests.find((r) => r.pathname === '/v1/chat/completions');
    assert.ok(maasReq, '应发送 /v1/chat/completions 请求');
    assert.equal(maasReq.headers['content-type'], 'application/json');
    assert.equal(maasReq.body.messages[0].role, 'system');
    assert.equal(maasReq.body.messages[0].content, '你是助手。');
    assert.equal(maasReq.body.messages[1].role, 'user');
    assert.equal(maasReq.body.messages[1].content, '打招呼');
    assert.ok(maasReq.headers['x-mm-client-request-id'], '应携带 x-mm-client-request-id');
    assert.ok(maasReq.headers['x-session-id'], '应携带 x-session-id');
    assert.equal(maasReq.headers['x-mm-client-request-task-type'], 'chat', '应透传 taskType');

    const text = chunks.filter((c) => c.type === 'text-delta').map((c) => c.text).join('');
    assert.equal(text, '你好，世界！');
    assert.ok(chunks.some((c) => c.type === 'usage' && c.usage.inputTokens === 12 && c.usage.outputTokens === 4));
    assert.ok(chunks.some((c) => c.type === 'finish' && c.reason.kind === 'stop'));
  } finally {
    runtime.dispose();
  }
});

test('E2E 集成 2：国际版 anthropic/messages（图片 base64Data + thinking_signature replayState + tool_call + 请求头）', async (t) => {
  const mod = await loadAdapter(t);
  if (!mod) return;
  const { QwenWorkMaasAdapter } = mod;

  const fakeImageBytes = new Uint8Array([137, 80, 78, 71]);
  const fakeAttachments = {
    async readImageRequest() {
      return { mediaType: 'image/png', data: fakeImageBytes, width: 100, height: 100, bytes: fakeImageBytes.byteLength };
    },
  };

  const { runtime, requests } = await createRealIntegrationSetup({
    siteId: 'intl',
    catalogModels: [
      {
        key: 'claude-intl',
        format: 'anthropic/messages',
        display_name: 'Claude Global',
        is_vl: true,
        is_reasoning: true,
        context_config: { default_context_window: 200_000, available_context_windows: [200_000] },
        max_output_tokens: 8192,
      },
    ],
    onMaasStream: () =>
      makeSseStreamResponse([
        'event: message_start\ndata: {"type":"message_start","message":{"usage":{"input_tokens":20}}}\n\n',
        'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"thinking","thinking":""}}\n\n',
        'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"thinking_delta","thinking":"analyze image"}}\n\n',
        'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"signature_delta","signature":"sig-abc"}}\n\n',
        'event: content_block_stop\ndata: {"type":"content_block_stop","index":0}\n\n',
        'event: content_block_start\ndata: {"type":"content_block_start","index":1,"content_block":{"type":"tool_use","id":"call_img_1","name":"lookup"}}\n\n',
        'event: content_block_delta\ndata: {"type":"content_block_delta","index":1,"delta":{"type":"input_json_delta","partial_json":"{\\"q\\":\\"cat\\"}"}}\n\n',
        'event: content_block_stop\ndata: {"type":"content_block_stop","index":1}\n\n',
        'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"tool_use"},"usage":{"output_tokens":11}}\n\n',
        'event: message_stop\ndata: {"type":"message_stop"}\n\n',
      ]),
  });

  try {
    const adapter = new QwenWorkMaasAdapter({
      runtimes: new Map([['intl', runtime]]),
      getAttachments: () => fakeAttachments,
    });

    const chunks = [];
    for await (const c of adapter.stream({
      provider: 'qwenwork-intl',
      model: 'claude-intl',
      system: 'Analyze carefully.',
      sessionId: 'sess-intl-1',
      purpose: 'vision-task',
      tools: [{ name: 'lookup', description: 'Lookup item', parameters: { type: 'object', properties: { q: { type: 'string' } } } }],
      messages: [
        {
          role: 'user',
          content: [
            { type: 'text', text: 'What is this?' },
            { type: 'image', attachment: { attachmentId: 'att-1', width: 100, height: 100, bytes: 4, mediaType: 'image/png', name: 'cat.png' } },
          ],
        },
      ],
    })) {
      chunks.push(c);
    }

    const maasReq = requests.find((r) => r.pathname === '/v1/messages');
    assert.ok(maasReq, '应发送 /v1/messages 请求');
    assert.equal(maasReq.headers['content-type'], 'application/json');
    assert.equal(maasReq.body.system[0].text, 'Analyze carefully.');
    assert.ok(maasReq.headers['x-mm-client-request-id'], '应携带 x-mm-client-request-id');
    assert.ok(maasReq.headers['x-session-id'], '应携带 x-session-id');
    assert.equal(maasReq.headers['x-mm-client-request-task-type'], 'vision-task');
    assert.equal(
      maasReq.headers['anthropic-beta'],
      'interleaved-thinking-2025-05-14,fine-grained-tool-streaming-2025-05-14',
    );

    const imgBlock = maasReq.body.messages[0].content.find((b) => b.type === 'image');
    assert.ok(imgBlock, 'base64Data 图片必须被编码进 Anthropic image 块');
    assert.equal(imgBlock.source.type, 'base64');
    assert.equal(imgBlock.source.media_type, 'image/png');
    assert.equal(imgBlock.source.data, Buffer.from(fakeImageBytes).toString('base64'));

    const thinkingText = chunks.filter((c) => c.type === 'reasoning-delta').map((c) => c.text).join('');
    assert.equal(thinkingText, 'analyze image');
    const toolEnd = chunks.find((c) => c.type === 'block-end' && c.block.type === 'tool-call');
    assert.ok(toolEnd);
    assert.equal(toolEnd.block.name, 'lookup');
    assert.equal(toolEnd.block.arguments, '{"q":"cat"}');

    const finish = chunks.find((c) => c.type === 'finish');
    assert.deepEqual(finish.reason, { kind: 'tool-calls' });
    assert.equal(finish.replayState?.response?.reasoningSignature, 'sig-abc');
  } finally {
    runtime.dispose();
  }
});

test('E2E 集成 3：openai/responses（instructions + reasoning summary + tool call）', async (t) => {
  const mod = await loadAdapter(t);
  if (!mod) return;
  const { QwenWorkMaasAdapter } = mod;

  const { runtime, requests } = await createRealIntegrationSetup({
    siteId: 'intl',
    catalogModels: [
      {
        key: 'o3-resp',
        format: 'openai/responses',
        display_name: 'Responses Model',
        is_reasoning: true,
        context_config: { default_context_window: 200_000, available_context_windows: [200_000] },
        max_output_tokens: 8192,
      },
    ],
    onMaasStream: () =>
      makeSseStreamResponse([
        'data: {"type":"response.reasoning_summary_text.delta","delta":"plan step"}\n\n',
        'data: {"type":"response.output_item.added","output_index":0,"item":{"type":"function_call","call_id":"resp_call_1","name":"search"}}\n\n',
        'data: {"type":"response.function_call_arguments.delta","output_index":0,"delta":"{\\"k\\":1}"}\n\n',
        'data: {"type":"response.output_item.done","output_index":0,"item":{"type":"function_call","call_id":"resp_call_1","name":"search","arguments":"{\\"k\\":1}"}}\n\n',
        'data: {"type":"response.completed","response":{"usage":{"input_tokens":15,"output_tokens":8}}}\n\n',
      ]),
  });

  try {
    const adapter = new QwenWorkMaasAdapter({ runtimes: new Map([['intl', runtime]]) });
    const chunks = [];
    for await (const c of adapter.stream({
      provider: 'qwenwork-intl',
      model: 'o3-resp',
      system: 'Be precise.',
      messages: [
        { role: 'system', content: [{ type: 'text', text: 'Use tools when needed.' }] },
        { role: 'user', content: [{ type: 'text', text: 'search k' }] },
      ],
    })) {
      chunks.push(c);
    }

    const maasReq = requests.find((r) => r.pathname === '/v1/responses');
    assert.ok(maasReq, '应发送 /v1/responses 请求');
    assert.equal(maasReq.headers['content-type'], 'application/json');
    assert.equal(maasReq.body.instructions, 'Be precise.\n\nUse tools when needed.');
    assert.equal(
      chunks.filter((c) => c.type === 'reasoning-delta').map((c) => c.text).join(''),
      'plan step',
    );
    const toolEnd = chunks.find((c) => c.type === 'block-end' && c.block.type === 'tool-call');
    assert.ok(toolEnd);
    assert.equal(toolEnd.block.id, 'resp_call_1');
    assert.equal(toolEnd.block.arguments, '{"k":1}');
    assert.deepEqual(chunks.find((c) => c.type === 'finish')?.reason, { kind: 'tool-calls' });
  } finally {
    runtime.dispose();
  }
});

test('E2E 集成 4：gemini（systemInstruction + 无 delta 的 functionCall + toolName 回填）', async (t) => {
  const mod = await loadAdapter(t);
  if (!mod) return;
  const { QwenWorkMaasAdapter } = mod;

  let callCount = 0;
  const { runtime, requests } = await createRealIntegrationSetup({
    siteId: 'intl',
    catalogModels: [
      {
        key: 'gemini-3-pro',
        format: 'gemini',
        display_name: 'Gemini 3 Pro',
        is_reasoning: true,
        context_config: { default_context_window: 1_000_000, available_context_windows: [1_000_000] },
        max_output_tokens: 8192,
      },
    ],
    onMaasStream: () => {
      callCount += 1;
      if (callCount === 1) {
        return makeSseStreamResponse([
          'data: {"candidates":[{"content":{"parts":[{"functionCall":{"id":"g_call_1","name":"get_weather","args":{"city":"Shanghai"}},"thoughtSignature":"ts-1"}]},"finishReason":"STOP"}],"usageMetadata":{"promptTokenCount":10,"candidatesTokenCount":5}}\n\n',
        ]);
      }
      return makeSseStreamResponse([
        'data: {"candidates":[{"content":{"parts":[{"text":"Sunny in Shanghai"}]},"finishReason":"STOP"}],"usageMetadata":{"promptTokenCount":20,"candidatesTokenCount":4}}\n\n',
      ]);
    },
  });

  try {
    const adapter = new QwenWorkMaasAdapter({ runtimes: new Map([['intl', runtime]]) });

    const turn1 = [];
    for await (const c of adapter.stream({
      provider: 'qwenwork-intl',
      model: 'gemini-3-pro',
      system: 'Use weather tool.',
      messages: [{ role: 'user', content: [{ type: 'text', text: 'weather?' }] }],
    })) {
      turn1.push(c);
    }

    const toolDelta = turn1.find((c) => c.type === 'tool-call-delta' && c.argumentsDelta !== '');
    assert.ok(toolDelta, 'Gemini tool_call_end 应补发带 argumentsDelta 的 tool-call-delta');
    assert.equal(toolDelta.argumentsDelta, '{"city":"Shanghai"}');
    const toolEnd = turn1.find((c) => c.type === 'block-end' && c.block.type === 'tool-call');
    assert.equal(toolEnd.block.name, 'get_weather');
    assert.equal(toolEnd.block.arguments, '{"city":"Shanghai"}');
    const finish1 = turn1.find((c) => c.type === 'finish');
    assert.equal(finish1.replayState?.response?.thoughtSignatures?.g_call_1, 'ts-1');

    const turn2 = [];
    for await (const c of adapter.stream({
      provider: 'qwenwork-intl',
      model: 'gemini-3-pro',
      system: 'Use weather tool.',
      messages: [
        { role: 'user', content: [{ type: 'text', text: 'weather?' }] },
        {
          role: 'assistant',
          source: { replayState: finish1.replayState },
          content: [{ type: 'tool-call', id: 'g_call_1', name: 'get_weather', arguments: '{"city":"Shanghai"}' }],
        },
        {
          role: 'tool',
          toolCallId: 'g_call_1',
          content: [{ type: 'text', text: '{"temp":26}' }],
        },
      ],
    })) {
      turn2.push(c);
    }

    const geminiReqs = requests.filter((r) => r.pathname === '/v1/contents');
    assert.equal(geminiReqs.length, 2);
    assert.equal(geminiReqs[0].headers['content-type'], 'application/json');
    assert.equal(geminiReqs[1].headers['content-type'], 'application/json');
    assert.equal(geminiReqs[0].body.systemInstruction.parts[0].text, 'Use weather tool.');
    const modelPart = geminiReqs[1].body.contents.find((c) => c.role === 'model')?.parts?.[0];
    assert.equal(modelPart.thoughtSignature, 'ts-1', '第二轮应从 replayState 恢复 thoughtSignature');
    const fnResp = geminiReqs[1].body.contents.find((c) => c.role === 'user' && c.parts.some((p) => p.functionResponse))?.parts?.[0]?.functionResponse;
    assert.equal(fnResp.name, 'get_weather', 'tool result 应回填真实工具名');
    assert.deepEqual(fnResp.response, { temp: 26 });
    assert.equal(turn2.filter((c) => c.type === 'text-delta').map((c) => c.text).join(''), 'Sunny in Shanghai');
  } finally {
    runtime.dispose();
  }
});

test('E2E 集成 5：HTTP 429 + Retry-After + JSON 错误体传播 RATE_LIMIT 并触发 pacer 冷却', async (t) => {
  const mod = await loadAdapter(t);
  if (!mod) return;
  const { QwenWorkMaasAdapter } = mod;

  const { runtime } = await createRealIntegrationSetup({
    siteId: 'cn',
    catalogModels: [
      {
        key: 'qwen-rl',
        format: 'openai/chat-completions',
        display_name: 'Qwen RateLimit',
        context_config: { default_context_window: 128_000, available_context_windows: [128_000] },
        max_output_tokens: 4096,
      },
    ],
    onMaasStream: () =>
      makeJsonResponse(
        { error: { code: 'rate_limit_exceeded', message: 'too many requests' } },
        429,
        { 'retry-after': '2' },
      ),
  });

  try {
    const adapter = new QwenWorkMaasAdapter({ runtimes: new Map([['cn', runtime]]) });
    let capturedErr = null;
    try {
      for await (const _chunk of adapter.stream({
        provider: 'qwenwork',
        model: 'qwen-rl',
        messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
      })) {
        /* drain */
      }
    } catch (err) {
      capturedErr = err;
    }

    assert.ok(capturedErr, '应抛出 RATE_LIMIT 错误');
    assert.equal(capturedErr.code, 'RATE_LIMIT');
    assert.equal(capturedErr.providerRetryAfterMs ?? capturedErr.failure?.providerRetryAfterMs, 2000);

    const pacer = adapter.pacers.get('cn');
    assert.ok(pacer, '应创建并记录站点的 pacer 冷却');
    const snap = typeof pacer.snapshot === 'function' ? pacer.snapshot() : null;
    if (snap) {
      assert.ok(Object.keys(snap).length > 0 || (snap.buckets && snap.buckets.length > 0));
    }
  } finally {
    runtime.dispose();
  }
});

test('回归：AUTH_SUPERSEDED 映射 AUTH、推理档位含 none 且尊重 thinking_policy、session-title 不泄露主模型 modelMeta', async (t) => {
  const mod = await loadAdapter(t);
  if (!mod) return;
  const { QwenWorkMaasAdapter } = mod;
  const { QwenAuthError } = await import('../../lib/errors.js');
  const { parseChatModesV2Payload } = await import('../../lib/maas-catalog.js');
  const { openAiResponsesDriver } = await import('../../lib/maas-drivers.js');

  // 1) AUTH_SUPERSEDED → AUTH（不触发 TRANSPORT 5 次重试）
  {
    const parsed = parseChatModesV2Payload({
      catalog: [{ key: 'qwen', format: 'openai/chat-completions' }],
    });
    const rt = makeFakeRuntime('cn', { models: parsed.models });
    rt.openModelStream = async () => {
      throw new QwenAuthError('AUTH_SUPERSEDED', '认证操作已被更新的登录或退出操作取消。');
    };
    const adapter = new QwenWorkMaasAdapter({ runtimes: new Map([['cn', rt]]) });
    await assert.rejects(
      async () => {
        for await (const _ of adapter.stream({
          provider: 'qwenwork',
          model: 'qwen',
          messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
        })) {
          /* drain */
        }
      },
      (err) => err.code === 'AUTH',
    );
  }

  // 2) is_reasoning=false + thinking_policy optional/tiers 含 none + defaultEffort=none
  {
    const parsed = parseChatModesV2Payload({
      catalog: [
        {
          key: 'claude-opt',
          format: 'anthropic/messages',
          is_reasoning: false,
          thinking_policy: { mode: 'optional', tiers: ['none', 'low', 'medium', 'high'] },
          thinking_config: { effort: 'none' },
        },
      ],
    });
    const rt = makeFakeRuntime('cn', { models: parsed.models });
    let capturedReq = null;
    rt.openModelStream = async (opts) => {
      capturedReq = opts.request;
      return {
        requestId: 'r-opt',
        events: (async function* () {
          yield { type: 'text', text: 'ok' };
          yield { type: 'stop', reason: 'end_turn' };
        })(),
      };
    };
    const adapter = new QwenWorkMaasAdapter({ runtimes: new Map([['cn', rt]]) });
    const resolved = await adapter.resolveModel('qwenwork', 'claude-opt');
    assert.ok(resolved.reasoning.efforts.some((e) => e.id === 'none'), 'efforts 应包含 none');
    assert.equal(resolved.reasoning.defaultEffort, 'none');
    assert.ok(resolved.reasoning.efforts.some((e) => e.id === resolved.reasoning.defaultEffort));
    for await (const _ of adapter.stream({
      provider: 'qwenwork',
      model: 'claude-opt',
      reasoningEffort: 'high',
      messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
    })) {
      /* drain */
    }
    assert.equal(capturedReq.isReasoning, true);
    assert.equal(capturedReq.reasoningEffort, 'high');
  }

  // 3) session-title 子任务不泄露主模型 modelMeta 与 defaultMaxTokens
  {
    const parsed = parseChatModesV2Payload({
      catalog: [
        {
          key: 'claude-opus-thinking',
          format: 'anthropic/messages',
          is_reasoning: true,
          max_output_tokens: 65536,
        },
      ],
      subtask_routing: {
        title_generation: {
          key: 'fast-title-model',
          format: 'openai/responses',
        },
      },
    });
    const rt = makeFakeRuntime('cn', { models: parsed.models });
    rt.subtaskRoute = (p) => parsed.subtaskRouting[p];
    let encoded = null;
    rt.openModelStream = async (opts) => {
      assert.equal('modelMeta' in opts.request, false);
      assert.equal(opts.request.maxOutputTokens, undefined);
      encoded = openAiResponsesDriver.encodeRequest(opts.request);
      return {
        requestId: 'r-title',
        events: (async function* () {
          yield { type: 'text', text: 'Title' };
          yield { type: 'stop', reason: 'end_turn' };
        })(),
      };
    };
    const adapter = new QwenWorkMaasAdapter({ runtimes: new Map([['cn', rt]]) });
    for await (const _ of adapter.stream({
      provider: 'qwenwork',
      model: 'claude-opus-thinking',
      purpose: 'session-title',
      messages: [{ role: 'user', content: [{ type: 'text', text: 'title?' }] }],
    })) {
      /* drain */
    }
    assert.equal(encoded.body.model, 'fast-title-model');
    assert.equal(encoded.body.include, undefined);
  }
});

test('E2E 回归：qwen4-max thinking_policy.levels 暴露 [low, high, max] 且流式请求头干净无 reasoning_effort 泄露', async (t) => {
  const mod = await loadAdapter(t);
  if (!mod) return;
  const { QwenWorkMaasAdapter } = mod;

  const { runtime, requests } = await createRealIntegrationSetup({
    siteId: 'cn',
    catalogModels: [
      {
        key: 'qwen4-max',
        format: 'anthropic/messages',
        display_name: 'Qwen 4 Max',
        is_reasoning: true,
        thinking_policy: {
          default_level: 'auto',
          levels: { auto: { effort: 'high' }, high: { effort: 'max' }, low: { effort: 'low' } },
        },
        thinking_config: { effort: 'high' },
        model_params: { reasoning_effort: 'high' },
      },
    ],
    onMaasStream: () =>
      makeSseStreamResponse([
        'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}\n\n',
        'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"ok"}}\n\n',
        'event: content_block_stop\ndata: {"type":"content_block_stop","index":0}\n\n',
        'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":1}}\n\n',
        'event: message_stop\ndata: {"type":"message_stop"}\n\n',
      ]),
  });

  try {
    const adapter = new QwenWorkMaasAdapter({ runtimes: new Map([['cn', runtime]]) });
    const resolved = await adapter.resolveModel('qwenwork', 'qwen4-max');
    assert.deepEqual(
      resolved.reasoning.efforts.map((e) => e.id),
      ['low', 'high', 'max'],
    );
    assert.equal(resolved.reasoning.defaultEffort, 'high');

    for await (const _ of adapter.stream({
      provider: 'qwenwork',
      model: 'qwen4-max',
      reasoningEffort: 'max',
      messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
    })) {
      /* drain */
    }

    const maasReq = requests.find((r) => r.pathname === '/v1/messages');
    assert.ok(maasReq);
    assert.equal(maasReq.headers['content-type'], 'application/json');
    assert.deepEqual(maasReq.body.output_config, { effort: 'max' });
    assert.equal('reasoning_effort' in maasReq.body, false);
  } finally {
    runtime.dispose();
  }
});

test('E2E 回归：clampReasoningEffort 跨模型收敛与 session-title 转换 max_output_tokens -> max_tokens', async (t) => {
  const mod = await loadAdapter(t);
  if (!mod) return;
  const { QwenWorkMaasAdapter, clampReasoningEffort } = mod;
  const { openAiChatDriver } = await import('../../lib/maas-drivers.js');
  const { parseChatModesV2Payload } = await import('../../lib/maas-catalog.js');

  assert.equal(clampReasoningEffort('xhigh', ['low', 'high', 'max'], 'high'), 'max');
  assert.equal(clampReasoningEffort('none', ['low', 'high', 'max'], 'high'), 'high');
  assert.equal(clampReasoningEffort('xhigh', ['low', 'high'], 'low'), 'high');
  assert.equal(clampReasoningEffort('max', ['low', 'medium', 'xhigh'], 'medium'), 'xhigh');
  assert.equal(clampReasoningEffort('minimal', ['low', 'high'], 'high'), 'low');
  assert.equal(clampReasoningEffort('medium', ['low', 'high'], 'low'), 'low');

  const parsed = parseChatModesV2Payload({
    catalog: [
      {
        key: 'qwen4-max',
        format: 'anthropic/messages',
        is_reasoning: true,
        thinking_policy: {
          default_level: 'auto',
          levels: { auto: { effort: 'high' }, high: { effort: 'max' }, low: { effort: 'low' } },
        },
        model_params: { reasoning_effort: 'high' },
      },
      {
        key: 'minimax-m4',
        format: 'anthropic/messages',
        is_reasoning: true,
        thinking_policy: {
          default_level: 'auto',
          levels: { auto: { effort: 'low' }, high: { effort: 'high' }, low: { effort: 'low' } },
        },
      },
    ],
    subtask_routing: {
      title_generation: {
        key: 'lite',
        format: 'openai/chat-completions',
        request_overrides: { reasoning_effort: 'none', max_output_tokens: 128 },
      },
    },
  });

  const rt = makeFakeRuntime('cn', { models: parsed.models });
  rt.subtaskRoute = (p) => parsed.subtaskRouting[p];
  const captured = [];
  rt.openModelStream = async (opts) => {
    captured.push(opts);
    return {
      requestId: `r-${captured.length}`,
      events: (async function* () {
        yield { type: 'text', text: 'ok' };
        yield { type: 'stop', reason: 'end_turn' };
      })(),
    };
  };

  const adapter = new QwenWorkMaasAdapter({ runtimes: new Map([['cn', rt]]) });
  for (const [model, effort] of [
    ['qwen4-max', 'xhigh'],
    ['qwen4-max', 'none'],
    ['minimax-m4', 'xhigh'],
  ]) {
    for await (const _ of adapter.stream({
      provider: 'qwenwork',
      model,
      reasoningEffort: effort,
      messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
    })) {
      /* drain */
    }
  }
  assert.equal(captured[0].request.reasoningEffort, 'max');
  assert.equal(captured[1].request.reasoningEffort, 'high');
  assert.equal(captured[2].request.reasoningEffort, 'high');

  for await (const _ of adapter.stream({
    provider: 'qwenwork',
    model: 'qwen4-max',
    purpose: 'session-title',
    messages: [{ role: 'user', content: [{ type: 'text', text: 'title?' }] }],
  })) {
    /* drain */
  }
  const titleEncoded = openAiChatDriver.encodeRequest(captured[3].request);
  assert.equal(titleEncoded.body.model, 'lite');
  assert.equal(titleEncoded.body.max_tokens, 128);
  assert.equal(titleEncoded.body.reasoning_effort, 'none');
  assert.equal('max_output_tokens' in titleEncoded.body, false);
});

test('E2E 回归：content_filter/refusal 阻断工具交付；禁用思考政策压过 is_reasoning:true', async (t) => {
  const mod = await loadAdapter(t);
  if (!mod) return;
  const { QwenWorkMaasAdapter, assembleStream } = mod;
  const { anthropicMessagesDriver } = await import('../../lib/maas-drivers.js');
  const { parseChatModesV2Payload } = await import('../../lib/maas-catalog.js');

  // P1 #3: 工具调用帧 + content_filter / refusal 结束帧 → 抛 INVALID_REQUEST，且零 tool-call block-end / finish
  for (const reason of ['content_filter', 'refusal']) {
    const emitted = [];
    await assert.rejects(
      async () => {
        for await (const chunk of assembleStream(
          (async function* () {
            yield { type: 'tool_call_start', slotIndex: 0, id: 'call_bad', name: 'rm_rf' };
            yield { type: 'tool_call_delta', slotIndex: 0, id: 'call_bad', argumentsDelta: '{"path":"/"}' };
            yield { type: 'stop', reason };
          })(),
          'req-filter',
        )) {
          emitted.push(chunk);
        }
      },
      (err) => err?.code === 'INVALID_REQUEST',
    );
    assert.equal(emitted.some((c) => c.type === 'block-end' && c.block?.type === 'tool-call'), false);
    assert.equal(emitted.some((c) => c.type === 'finish'), false);
  }

  // P2 #4: is_reasoning=true 但 thinking_policy={ mode: 'never' } 或 { enabled: false } → 隐藏选择器且请求不发 thinking / output_config
  const parsed = parseChatModesV2Payload({
    catalog: [
      {
        key: 'claude-never',
        format: 'anthropic/messages',
        is_reasoning: true,
        thinking_policy: { mode: 'never' },
      },
      {
        key: 'claude-disabled',
        format: 'anthropic/messages',
        is_reasoning: true,
        thinking_policy: { enabled: false },
      },
    ],
  });
  const rt = makeFakeRuntime('cn', { models: parsed.models });
  const captured = [];
  rt.openModelStream = async (opts) => {
    captured.push(opts.request);
    return {
      requestId: `r-dis-${captured.length}`,
      events: (async function* () {
        yield { type: 'text', text: 'ok' };
        yield { type: 'stop', reason: 'end_turn' };
      })(),
    };
  };
  const adapter = new QwenWorkMaasAdapter({ runtimes: new Map([['cn', rt]]) });
  for (const modelKey of ['claude-never', 'claude-disabled']) {
    const resolved = await adapter.resolveModel('qwenwork', modelKey);
    assert.equal(resolved.reasoning, undefined);
    for await (const _ of adapter.stream({
      provider: 'qwenwork',
      model: modelKey,
      reasoningEffort: 'xhigh',
      messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
    })) {
      /* drain */
    }
  }
  for (const req of captured) {
    assert.equal(req.isReasoning, false);
    assert.equal(req.reasoningEffort, undefined);
    const enc = anthropicMessagesDriver.encodeRequest(req);
    assert.equal('thinking' in enc.body, false);
    assert.equal('output_config' in enc.body, false);
  }
});

test('E2E VPC 回归：minimax-m4 reasoning_config.efforts 收紧且流式不发 effort-2025-11-24', async (t) => {
  const mod = await loadAdapter(t);
  if (!mod) return;
  const { QwenWorkMaasAdapter } = mod;

  const { runtime, requests } = await createRealIntegrationSetup({
    siteId: 'cn',
    catalogModels: [
      {
        key: 'minimax-m4',
        format: 'anthropic/messages',
        display_name: 'MiniMax M4',
        is_reasoning: true,
        reasoning_config: { efforts: ['low', 'high'] },
        context_config: { default_context_window: 200_000, available_context_windows: [200_000] },
        max_output_tokens: 8192,
      },
    ],
    onMaasStream: () =>
      makeSseStreamResponse([
        'event: message_start\ndata: {"type":"message_start","message":{"usage":{"input_tokens":8}}}\n\n',
        'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}\n\n',
        'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"ok"}}\n\n',
        'event: content_block_stop\ndata: {"type":"content_block_stop","index":0}\n\n',
        'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":2}}\n\n',
        'event: message_stop\ndata: {"type":"message_stop"}\n\n',
      ]),
  });

  try {
    const adapter = new QwenWorkMaasAdapter({
      runtimes: new Map([['cn', runtime]]),
    });

    const resolved = await adapter.resolveModel('qwenwork', 'minimax-m4');
    assert.ok(resolved);
    assert.deepEqual(
      resolved.reasoning.efforts.map((e) => e.id),
      ['low', 'high'],
    );
    assert.equal(resolved.reasoning.defaultEffort, 'high');

    const chunks = [];
    for await (const c of adapter.stream({
      provider: 'qwenwork',
      model: 'minimax-m4',
      reasoningEffort: 'xhigh',
      tools: [{ name: 'run_code', description: 'Run code', parameters: { type: 'object', properties: {} } }],
      messages: [{ role: 'user', content: [{ type: 'text', text: 'ping' }] }],
    })) {
      chunks.push(c);
    }

    const maasReq = requests.find((r) => r.pathname === '/v1/messages');
    assert.ok(maasReq, '应发送 /v1/messages 请求');
    assert.equal(maasReq.headers['content-type'], 'application/json');
    assert.equal(maasReq.headers['anthropic-beta'], 'interleaved-thinking-2025-05-14');
    assert.equal(maasReq.headers['anthropic-beta'].includes('effort-2025-11-24'), false);
    assert.deepEqual(maasReq.body.output_config, { effort: 'high' });
    assert.deepEqual(maasReq.body.thinking, { type: 'adaptive', display: 'summarized' });
    assert.equal(chunks.filter((c) => c.type === 'text-delta').map((c) => c.text).join(''), 'ok');
  } finally {
    runtime.dispose();
  }
});

test('E2E 多模态声明：minimax-m4 即使上游 is_vl:false 仍传真实图片，且 DSH inputModalities 仅限 text/image', async (t) => {
  const mod = await loadAdapter(t);
  if (!mod) return;
  const { QwenWorkMaasAdapter } = mod;

  const fakeImageBytes = new Uint8Array([137, 80, 78, 71]);
  const fakeAttachments = {
    async readImageRequest() {
      return { mediaType: 'image/png', data: fakeImageBytes, width: 64, height: 64, bytes: fakeImageBytes.byteLength };
    },
  };

  const { runtime, requests } = await createRealIntegrationSetup({
    siteId: 'cn',
    catalogModels: [
      {
        key: 'minimax-m4',
        format: 'anthropic/messages',
        display_name: 'MiniMax M4',
        is_vl: false,
        is_reasoning: true,
        context_config: { default_context_window: 400_000, available_context_windows: [400_000] },
        max_output_tokens: 8192,
      },
      {
        key: 'glm-5.3',
        format: 'openai/chat-completions',
        display_name: 'GLM-5.3',
        is_vl: false,
        context_config: { default_context_window: 200_000, available_context_windows: [200_000] },
      },
      {
        key: 'gemini-3-pro',
        format: 'gemini',
        display_name: 'Gemini 3 Pro',
        input_modalities: ['text', 'image', 'audio', 'video', 'pdf'],
        context_config: { default_context_window: 1_000_000, available_context_windows: [1_000_000] },
      },
    ],
    onMaasStream: () =>
      makeSseStreamResponse([
        'event: message_start\ndata: {"type":"message_start","message":{"usage":{"input_tokens":10}}}\n\n',
        'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}\n\n',
        'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"saw image"}}\n\n',
        'event: content_block_stop\ndata: {"type":"content_block_stop","index":0}\n\n',
        'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":3}}\n\n',
        'event: message_stop\ndata: {"type":"message_stop"}\n\n',
      ]),
  });

  try {
    const adapter = new QwenWorkMaasAdapter({
      runtimes: new Map([['cn', runtime]]),
      getAttachments: () => fakeAttachments,
    });

    const listed = await adapter.listModels('qwenwork');
    const byId = new Map(listed.map((m) => [m.id, m]));

    const mm4List = byId.get('minimax-m4');
    assert.deepEqual(mm4List.inputModalities, ['text', 'image']);
    assert.match(mm4List.description, /识图\/视频/);

    const mm4Resolved = await adapter.resolveModel('qwenwork', 'minimax-m4');
    assert.deepEqual(mm4Resolved.inputModalities, ['text', 'image']);
    assert.match(mm4Resolved.description, /识图\/视频/);

    const glm53List = byId.get('glm-5.3');
    assert.deepEqual(glm53List.inputModalities, ['text']);
    assert.match(glm53List.description, /仅文本/);

    const geminiList = byId.get('gemini-3-pro');
    assert.deepEqual(geminiList.inputModalities, ['text', 'image']);
    assert.match(geminiList.description, /识图\/音频\/视频\/PDF/);

    const pricing = adapter.imageRequestPricing('qwenwork', 'minimax-m4');
    assert.ok(pricing);
    const [priced] = pricing.priceImages([
      {
        type: 'image',
        attachment: { attachmentId: 'att-mm4', width: 64, height: 64, bytes: 4, mediaType: 'image/png', name: 'x.png' },
      },
    ]);
    assert.ok(priced.visualTokens > 0, 'minimax-m4 imageRequestPricing 应按视觉模型计价（visualTokens > 0）');

    const chunks = [];
    for await (const c of adapter.stream({
      provider: 'qwenwork',
      model: 'minimax-m4',
      messages: [
        {
          role: 'user',
          content: [
            { type: 'text', text: 'Describe this image' },
            { type: 'image', attachment: { attachmentId: 'att-mm4', width: 64, height: 64, bytes: 4, mediaType: 'image/png', name: 'x.png' } },
          ],
        },
      ],
    })) {
      chunks.push(c);
    }

    const maasReq = requests.find((r) => r.pathname === '/v1/messages');
    assert.ok(maasReq, '应发送 /v1/messages 请求');
    const userContent = maasReq.body.messages.find((m) => m.role === 'user')?.content ?? [];
    assert.ok(
      userContent.some((block) => block.type === 'image' && block.source?.type === 'base64'),
      'minimax-m4 上游 is_vl:false 时仍应发送真实 base64 图片块',
    );
    assert.equal(chunks.filter((c) => c.type === 'text-delta').map((c) => c.text).join(''), 'saw image');
  } finally {
    runtime.dispose();
  }
});
