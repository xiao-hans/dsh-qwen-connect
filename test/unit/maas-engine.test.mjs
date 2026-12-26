import assert from 'node:assert/strict';
import test from 'node:test';

import {
  API_PROTOCOLS,
  CHAT_MODES_V2_PATH,
  CHAT_MODES_V2_SCHEMA_VERSION,
  DEFAULT_CONTEXT_WINDOW,
  DEFAULT_REASONING_TIERS,
  DSH_INPUT_MODALITIES,
  INPUT_MODALITIES,
  OUTPUT_MODALITIES,
  REASONING_EFFORTS,
  createSiteCatalog,
  describeModel,
  fetchChatModesV2,
  formatBillingRate,
  formatContextWindow,
  formatModelDisplayName,
  formatModelModalityLabel,
  isApiProtocol,
  normalizeReasoningEffort,
  parseChatModesV2Payload,
  protocolShortLabel,
  resolveModelBadge,
  resolveModelContextWindow,
  resolveModelModalities,
  resolveModelReasoningOptions,
  toDshInputModalities,
} from '../../lib/maas-catalog.js';
import { convertJsonSchemaToGeminiOpenApiSchema } from '../../lib/maas-gemini-schema.js';
import {
  ANTHROPIC_MESSAGES_PATH,
  ANTHROPIC_VERSION,
  DEFAULT_MAX_OUTPUT_TOKENS,
  GEMINI_CONTENTS_PATH,
  OPENAI_CHAT_COMPLETIONS_PATH,
  OPENAI_RESPONSES_PATH,
  anthropicMessagesDriver,
  driverForProtocol,
  geminiGenerateContentDriver,
  openAiChatDriver,
  openAiResponsesDriver,
} from '../../lib/maas-drivers.js';
import {
  ACCESS_TOKEN_EXCHANGE_PATH,
  DESKTOP_SESSIONS_PATH,
  MaasSessionBroker,
  deterministicRequestId,
  deterministicTurnRequestId,
  deterministicWindowRequestId,
  normalizeDesktopSessionUuid,
} from '../../lib/maas-session.js';
import {
  DEFAULT_FIRST_CONTENT_TIMEOUT_MS,
  DEFAULT_HEADER_TIMEOUT_MS,
  DEFAULT_IDLE_TIMEOUT_MS,
  MAX_SSE_EVENT_BYTES,
  MaasSseParser,
  ModelGateway,
  iterateDriverEvents,
} from '../../lib/maas-gateway.js';
import { ErrorCode, QwenAuthError } from '../../lib/errors.js';
import { buildMaasRequestHeaders } from '../../lib/site-headers.js';

function jsonResponse(body, { status = 200, headers = {} } = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  });
}

function sseResponse(chunks, { status = 200, keepOpen = false } = {}) {
  const encoder = new TextEncoder();
  let cancelled = false;
  const body = new ReadableStream({
    start(controller) {
      for (const chunk of chunks) {
        controller.enqueue(typeof chunk === 'string' ? encoder.encode(chunk) : chunk);
      }
      if (!keepOpen) controller.close();
    },
    cancel() {
      cancelled = true;
    },
  });
  const res = new Response(body, {
    status,
    headers: { 'content-type': 'text/event-stream' },
  });
  return { res, wasCancelled: () => cancelled };
}

function delayedSseResponse(schedule) {
  const encoder = new TextEncoder();
  let cancelled = false;
  const timers = [];
  const body = new ReadableStream({
    start(controller) {
      for (const step of schedule) {
        const timer = setTimeout(() => {
          if (cancelled) return;
          if (step.close) {
            controller.close();
          } else {
            controller.enqueue(encoder.encode(step.chunk));
          }
        }, step.delayMs);
        timer.unref?.();
        timers.push(timer);
      }
    },
    cancel() {
      cancelled = true;
      for (const t of timers) clearTimeout(t);
    },
  });
  const res = new Response(body, {
    status: 200,
    headers: { 'content-type': 'text/event-stream' },
  });
  return { res, wasCancelled: () => cancelled };
}

// ---------------------------------------------------------------------------
// 1. maas-catalog.js
// ---------------------------------------------------------------------------

test('maas-catalog constants and pure helpers', () => {
  assert.equal(CHAT_MODES_V2_PATH, '/api/desktop/chat-modes');
  assert.equal(CHAT_MODES_V2_SCHEMA_VERSION, 2);
  assert.deepEqual(API_PROTOCOLS, [
    'anthropic/messages',
    'openai/chat-completions',
    'openai/responses',
    'gemini',
  ]);
  assert.deepEqual(REASONING_EFFORTS, ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']);
  assert.deepEqual(DEFAULT_REASONING_TIERS, ['low', 'medium', 'high', 'xhigh']);
  assert.equal(DEFAULT_CONTEXT_WINDOW, 1_000_000);

  assert.equal(isApiProtocol('anthropic/messages'), true);
  assert.equal(isApiProtocol('gemini'), true);
  assert.equal(isApiProtocol('unknown'), false);
  assert.equal(normalizeReasoningEffort(' HIGH '), 'high');
  assert.equal(normalizeReasoningEffort('turbo'), undefined);
  assert.equal(protocolShortLabel('anthropic/messages'), 'Anthropic');
  assert.equal(protocolShortLabel('openai/chat-completions'), 'Chat Completions');
  assert.equal(protocolShortLabel('openai/responses'), 'Responses');
  assert.equal(protocolShortLabel('gemini'), 'Gemini');

  assert.equal(formatContextWindow(200_000), '200K');
  assert.equal(formatContextWindow(1_000_000), '1M');
  assert.equal(formatBillingRate(0, 'zh'), '免费');
  assert.equal(formatBillingRate(0, 'en'), 'Free');
  assert.equal(formatBillingRate(0.25), '0.25x');
  assert.equal(formatBillingRate(null), '');
});

test('parseChatModesV2Payload validates schema, filters disabled, dedupes, parses 4 protocols and badges', () => {
  assert.throws(
    () => parseChatModesV2Payload(null),
    (err) => err instanceof QwenAuthError && err.code === (ErrorCode.CATALOG_SCHEMA_INVALID ?? 'CATALOG_SCHEMA_INVALID'),
  );
  assert.throws(
    () => parseChatModesV2Payload({}),
    (err) => err instanceof QwenAuthError,
  );

  const parsed = parseChatModesV2Payload({
    schema_version: 2,
    catalog: [
      {
        key: 'claude-sonnet',
        format: 'anthropic/messages',
        i18n: { display_name: { zh: 'Claude Sonnet', en: 'Claude Sonnet EN' } },
        description: 'Anthropic model',
        context_config: { available_context_windows: [200_000, 1_000_000], default_context_window: 200_000 },
        max_output_tokens: 64_000,
        thinking_policy: { mode: 'adaptive', allow_none: true },
        thinking_config: { effort: 'high' },
        price_factor: 1.5,
        original_price_factor: 3,
        prommotion: { active: true, badge: '半价' },
        is_vl: true,
        is_reasoning: true,
        is_default: true,
        frontier: true,
        tags: ['recommend'],
      },
      // Duplicate key should be ignored
      { key: 'claude-sonnet', format: 'openai/chat-completions', display_name: 'Duplicate' },
      // Disabled model should be skipped
      { key: 'disabled-model', enable: false, format: 'openai/chat-completions' },
      { key: 'disabled-model-2', enabled: false, format: 'openai/chat-completions' },
      {
        key: 'free-chat',
        format: 'unknown/fallback',
        display_name: 'Free Chat',
        price_factor: 0,
        show_zero_price_factor: true,
      },
      {
        key: 'kimi-k2',
        format: 'openai/responses',
        display_name: 'Kimi K2',
        responses_reasoning_text: true,
        is_new: true,
        price_factor: 0,
        show_zero_price_factor: false,
      },
      {
        key: 'gpt-resp',
        format: 'openai/responses',
        display_name: 'GPT Responses',
        responses_reasoning_text: true,
        price_factor: null,
      },
      {
        key: 'gemini-3-pro',
        protocol: 'gemini',
        display_name: 'Gemini 3 Pro',
        is_reasoning: true,
        off_peak_discount: { active: true, label: '闲时折扣' },
      },
    ],
    subtask_routing: {
      title: 'free-chat',
      summary: { model: 'claude-sonnet', format: 'anthropic/messages' },
      skipGeminiByModel: { model: 'gemini-3-pro' },
      skipGeminiByProto: { model: 'free-chat', protocol: 'gemini' },
    },
  });

  assert.equal(parsed.models.length, 5);
  assert.deepEqual(
    parsed.models.map((m) => m.key),
    ['claude-sonnet', 'free-chat', 'kimi-k2', 'gpt-resp', 'gemini-3-pro'],
  );

  const claude = parsed.models[0];
  assert.equal(claude.format, 'anthropic/messages');
  assert.equal(formatModelDisplayName(claude, 'zh'), 'Claude Sonnet');
  assert.equal(formatModelDisplayName(claude, 'en'), 'Claude Sonnet EN');
  assert.ok(!formatModelDisplayName(claude, 'zh').includes('半价'));
  assert.deepEqual(resolveModelBadge(claude), { text: '半价', label: '半价', tone: 'success', kind: 'promotion' });
  assert.equal(resolveModelContextWindow(claude, '1m'), 1_000_000);
  assert.equal(resolveModelContextWindow(claude), 200_000);
  const reasoning = resolveModelReasoningOptions(claude);
  assert.equal(reasoning.supportsReasoning, true);
  assert.equal(reasoning.canDisable, true);
  assert.equal(reasoning.defaultEffort, 'high');

  const freeChat = parsed.models[1];
  assert.equal(freeChat.format, 'openai/chat-completions');
  assert.deepEqual(resolveModelBadge(freeChat), { text: '免费', label: '免费', tone: 'success', kind: 'free' });

  const kimi = parsed.models[2];
  assert.equal(kimi.statelessReasoningSummary, true);
  assert.equal(kimi.responsesReasoningText, false); // mutually exclusive
  assert.deepEqual(resolveModelBadge(kimi), { text: '新', label: '新', tone: 'info', kind: 'new' });

  const gptResp = parsed.models[3];
  assert.equal(gptResp.statelessReasoningSummary, false);
  assert.equal(gptResp.responsesReasoningText, true);
  assert.equal(gptResp.priceFactor, null); // never fabricate 0 from null
  assert.equal(resolveModelBadge(gptResp), null);

  const gemini = parsed.models[4];
  assert.equal(gemini.format, 'gemini');
  assert.equal(resolveModelBadge(gemini).kind, 'promotion');

  assert.deepEqual(parsed.subtaskRouting, {
    title: 'free-chat',
    summary: { model: 'claude-sonnet', format: 'anthropic/messages' },
  });

  const desc = describeModel(claude, 1_000_000, 'zh');
  assert.equal(desc.contextWindowLabel, '1M');
  assert.equal(desc.protocolLabel, 'Anthropic');
  assert.equal(desc.badge.text, '半价');
});

test('fetchChatModesV2 handles auth errors and returns etag', async () => {
  const ok = await fetchChatModesV2({
    siteId: 'cn',
    endpoint: 'https://example.test/',
    token: 'secret-token',
    fetchImpl: async (url, init) => {
      assert.equal(url, 'https://example.test/api/desktop/chat-modes');
      assert.equal(init.headers.Authorization, 'Bearer secret-token');
      return jsonResponse({ catalog: [{ key: 'm1', format: 'openai/chat-completions' }] }, { headers: { etag: '"v1"' } });
    },
  });
  assert.equal(ok.etag, '"v1"');
  assert.equal(ok.models.length, 1);

  await assert.rejects(
    () =>
      fetchChatModesV2({
        endpoint: 'https://example.test',
        token: 'bad-token',
        fetchImpl: async () => jsonResponse({ error: 'Bearer eyJhbGciOiJIUzI1NiJ9.aaa.bbb' }, { status: 401 }),
      }),
    (err) => err instanceof QwenAuthError && err.code === ErrorCode.API_UNAUTHORIZED && !err.message.includes('eyJ'),
  );
});

test('createSiteCatalog enforces single-flight, deep equality, stale retention, auth clear, and reset generation', async () => {
  let clock = 1_000;
  let calls = 0;
  let changedEvents = 0;
  let mode = 'ok-v1';
  let releaseSlow;

  const catalog = createSiteCatalog({
    siteId: 'cn',
    now: () => clock,
    ttlMs: 300_000,
    retryBaseMs: 60_000,
    resolveAuth: async () => ({ endpoint: 'https://example.test', token: 'tok' }),
    fetchForEndpoint: () => async () => {
      calls += 1;
      if (mode === 'slow') {
        await new Promise((resolve) => {
          releaseSlow = resolve;
        });
        return jsonResponse({ catalog: [{ key: 'late', format: 'openai/chat-completions' }] });
      }
      if (mode === 'ok-v1') {
        return jsonResponse({ catalog: [{ key: 'm1', format: 'openai/chat-completions' }] });
      }
      if (mode === '500') {
        return jsonResponse({ error: 'boom' }, { status: 500 });
      }
      if (mode === '401') {
        return jsonResponse({ error: 'unauth' }, { status: 401 });
      }
      return jsonResponse({ catalog: [{ key: 'm2', format: 'anthropic/messages' }] });
    },
    onChanged: (snap) => {
      changedEvents += 1;
      void snap;
    },
  });

  // Single-flight concurrent refresh
  const [r1, r2] = await Promise.all([catalog.refresh(true), catalog.refresh(true)]);
  assert.equal(calls, 1);
  assert.equal(changedEvents, 1);
  assert.equal(r1.models[0].key, 'm1');
  assert.equal(r2.models[0].key, 'm1');

  // Same content after TTL does not emit onChanged
  clock += 400_000;
  await catalog.refresh(false);
  assert.equal(calls, 2);
  assert.equal(changedEvents, 1);

  // Non-auth failure retains previous snapshot and marks stale
  mode = '500';
  await catalog.refresh(true);
  assert.equal(catalog.hasLoaded(), true);
  assert.equal(catalog.getMeta().stale, true);
  assert.equal(catalog.getModels()[0].key, 'm1');
  assert.equal(changedEvents, 1);

  // Auth failure clears snapshot and notifies onChanged
  mode = '401';
  await catalog.refresh(true);
  assert.equal(catalog.hasLoaded(), false);
  assert.equal(catalog.getModels().length, 0);
  assert.equal(changedEvents, 2);

  // Reset prevents stale in-flight write-back
  mode = 'slow';
  const slowPromise = catalog.refresh(true);
  await new Promise((r) => setTimeout(r, 10));
  catalog.reset();
  releaseSlow();
  await slowPromise;
  assert.equal(catalog.hasLoaded(), false);

  catalog.dispose();
  assert.equal(await catalog.refresh(true), null);
});

// ---------------------------------------------------------------------------
// 2. maas-gemini-schema.js
// ---------------------------------------------------------------------------

test('convertJsonSchemaToGeminiOpenApiSchema handles root empty, booleans, nullables, const, combinators', () => {
  assert.equal(convertJsonSchemaToGeminiOpenApiSchema({}, true), undefined);
  assert.equal(convertJsonSchemaToGeminiOpenApiSchema(true, true), undefined);
  assert.deepEqual(convertJsonSchemaToGeminiOpenApiSchema(true, false), {});
  assert.equal(convertJsonSchemaToGeminiOpenApiSchema(false, false), undefined);

  const schema = convertJsonSchemaToGeminiOpenApiSchema({
    type: 'object',
    properties: {
      city: { type: 'string', description: 'City name', minLength: 1 },
      mode: { const: 'fast' },
      maybeCount: { type: ['integer', 'null'] },
      multi: { type: ['string', 'number', 'null'] },
      tag: { anyOf: [{ type: 'string', format: 'uuid' }, { type: 'null' }] },
      items: { type: 'array', items: { type: 'string' } },
      nestedAll: { allOf: [{ type: 'object', properties: { a: { type: 'boolean' } } }] },
      choice: { oneOf: [{ type: 'string' }, { type: 'number' }] },
    },
    required: ['city', 'missingProp'],
  });

  assert.equal(schema.type, 'OBJECT');
  assert.deepEqual(schema.required, ['city']);
  assert.equal(schema.properties.city.minLength, 1);
  assert.deepEqual(schema.properties.mode.enum, ['fast']);
  assert.deepEqual(schema.properties.maybeCount, { type: 'INTEGER', nullable: true });
  assert.deepEqual(schema.properties.multi, {
    nullable: true,
    anyOf: [{ type: 'STRING' }, { type: 'NUMBER' }],
  });
  assert.deepEqual(schema.properties.tag, { type: 'STRING', format: 'uuid', nullable: true });
  assert.deepEqual(schema.properties.items, { type: 'ARRAY', items: { type: 'STRING' } });
  assert.equal(schema.properties.nestedAll.allOf[0].type, 'OBJECT');
  assert.equal(schema.properties.choice.oneOf.length, 2);
});

// ---------------------------------------------------------------------------
// 3. maas-drivers.js (4 protocols)
// ---------------------------------------------------------------------------

test('anthropicMessagesDriver encodes cache breakpoints, adaptive thinking, beta header, signature replay, and disjoint usage', () => {
  assert.equal(driverForProtocol('anthropic/messages'), anthropicMessagesDriver);
  assert.equal(ANTHROPIC_MESSAGES_PATH, '/v1/messages');

  const req = anthropicMessagesDriver.encodeRequest({
    model: 'claude-sonnet-4',
    system: 'You are helpful',
    reasoningEffort: 'high',
    tools: [
      { name: 't1', parameters: { type: 'object', properties: {} } },
      { name: 't2', parameters: { type: 'object', properties: { q: { type: 'string' } } } },
    ],
    messages: [
      { role: 'user', content: 'Turn 1' },
      {
        role: 'assistant',
        content: [
          { type: 'thinking', thinking: 'hmm', signature: 'sig-1' },
          { type: 'redacted_thinking', data: 'red-1' },
          { type: 'tool_use', id: 'tu1', name: 't1', input: {} },
        ],
      },
      { role: 'tool', toolCallId: 'tu1', content: 'ok' },
      { role: 'user', content: 'Turn 2' },
    ],
  });

  assert.equal(req.headers['content-type'], undefined);
  assert.equal(req.headers['anthropic-version'], ANTHROPIC_VERSION);
  assert.equal(
    req.headers['anthropic-beta'],
    'interleaved-thinking-2025-05-14,fine-grained-tool-streaming-2025-05-14',
  );
  assert.deepEqual(req.body.thinking, { type: 'adaptive', display: 'summarized' });
  assert.deepEqual(req.body.output_config, { effort: 'high' });
  assert.deepEqual(req.body.system[0].cache_control, { type: 'ephemeral' });
  assert.deepEqual(req.body.tools[1].cache_control, { type: 'ephemeral' });
  assert.equal(req.body.tools[0].cache_control, undefined);
  assert.equal(req.body.max_tokens, DEFAULT_MAX_OUTPUT_TOKENS);
  // Adjacent tool_result + user message are merged into one user turn; last 2 user turns cached
  assert.equal(req.body.messages.length, 3);
  assert.deepEqual(req.body.messages[0].content[0].cache_control, { type: 'ephemeral' });
  assert.equal(req.body.messages[2].content[0].cache_control, undefined);
  assert.deepEqual(req.body.messages[2].content[1].cache_control, { type: 'ephemeral' });
  assert.equal(req.body.messages[1].content[0].signature, 'sig-1');
  assert.equal(req.body.messages[1].content[1].type, 'redacted_thinking');

  const disabled = anthropicMessagesDriver.encodeRequest({ model: 'claude-sonnet-4', reasoningEffort: 'none', messages: [] });
  assert.deepEqual(disabled.body.thinking, { type: 'disabled' });

  const parser = anthropicMessagesDriver.createStreamParser();
  const events = [
    ...parser.push({ event: 'message_start', data: JSON.stringify({ type: 'message_start', message: { usage: { input_tokens: 100, cache_read_input_tokens: 40, cache_creation_input_tokens: 10 } } }) }),
    ...parser.push({ event: 'content_block_start', data: JSON.stringify({ type: 'content_block_start', index: 0, content_block: { type: 'thinking' } }) }),
    ...parser.push({ event: 'content_block_delta', data: JSON.stringify({ type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'plan' } }) }),
    ...parser.push({ event: 'content_block_delta', data: JSON.stringify({ type: 'content_block_delta', index: 0, delta: { type: 'signature_delta', signature: 'sig-2' } }) }),
    ...parser.push({ event: 'content_block_stop', data: JSON.stringify({ type: 'content_block_stop', index: 0 }) }),
    ...parser.push({ event: 'content_block_start', data: JSON.stringify({ type: 'content_block_start', index: 1, content_block: { type: 'tool_use', id: 'tc1', name: 't2' } }) }),
    ...parser.push({ event: 'content_block_delta', data: JSON.stringify({ type: 'content_block_delta', index: 1, delta: { type: 'input_json_delta', partial_json: '{"q":"hi"}' } }) }),
    ...parser.push({ event: 'content_block_stop', data: JSON.stringify({ type: 'content_block_stop', index: 1 }) }),
    ...parser.push({ event: 'message_delta', data: JSON.stringify({ type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 25 } }) }),
    ...parser.push({ event: 'message_stop', data: JSON.stringify({ type: 'message_stop' }) }),
  ];

  assert.ok(events.some((e) => e.type === 'thinking' && e.text === 'plan'));
  assert.ok(events.some((e) => e.type === 'thinking_signature' && e.signature === 'sig-2'));
  assert.ok(events.some((e) => e.type === 'tool_call_end' && e.id === 'tc1' && e.arguments.q === 'hi'));
  const usageEv = events.find((e) => e.type === 'usage');
  assert.deepEqual(usageEv.usage, {
    inputTokens: 100,
    outputTokens: 25,
    cacheReadTokens: 40,
    cacheWriteTokens: 10,
    totalTokens: 175,
  });
});

test('openAiChatDriver replays reasoning_content, defers tool images to user turn, and parses disjoint usage', () => {
  assert.equal(driverForProtocol('openai/chat-completions'), openAiChatDriver);
  assert.equal(OPENAI_CHAT_COMPLETIONS_PATH, '/v1/chat/completions');

  const req = openAiChatDriver.encodeRequest({
    model: 'qwen3.8',
    promptCacheKey: 'cache-1',
    reasoningEffort: 'medium',
    messages: [
      { role: 'user', content: 'Look' },
      { role: 'assistant', reasoning: 'thinking step', toolCalls: [{ id: 'c1', name: 'snap', arguments: {} }] },
      {
        role: 'tool',
        toolCallId: 'c1',
        content: [
          { type: 'text', text: 'image ready' },
          { type: 'image', mediaType: 'image/png', data: 'AAAA' },
        ],
      },
    ],
  });

  assert.equal(req.body.stream, true);
  assert.deepEqual(req.body.stream_options, { include_usage: true });
  assert.equal(req.body.prompt_cache_key, 'cache-1');
  assert.equal(req.body.reasoning_effort, 'medium');
  assert.equal(req.body.messages[1].reasoning_content, 'thinking step');
  assert.equal(req.body.messages[2].role, 'tool');
  assert.equal(req.body.messages[3].role, 'user');
  assert.equal(req.body.messages[3].content[0].type, 'image_url');

  const parser = openAiChatDriver.createStreamParser();
  const events = [
    ...parser.push(JSON.stringify({ choices: [{ delta: { reasoning_content: 'r1' } }] })),
    ...parser.push(JSON.stringify({ choices: [{ delta: { content: 'hi' } }] })),
    ...parser.push(JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, id: 'c2', function: { name: 'fn', arguments: '{"a":' } }] } }] })),
    ...parser.push(JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: '1}' } }] }, finish_reason: 'tool_calls' }] })),
    ...parser.push(JSON.stringify({ choices: [], usage: { prompt_tokens: 100, prompt_tokens_details: { cached_tokens: 60 }, completion_tokens: 20, completion_tokens_details: { reasoning_tokens: 8 } } })),
  ];

  assert.ok(events.some((e) => e.type === 'thinking' && e.text === 'r1'));
  assert.ok(events.some((e) => e.type === 'text' && e.text === 'hi'));
  assert.ok(events.some((e) => e.type === 'tool_call_end' && e.id === 'c2' && e.arguments.a === 1));
  const usageEv = events.find((e) => e.type === 'usage');
  assert.equal(usageEv.usage.inputTokens, 40);
  assert.equal(usageEv.usage.cacheReadTokens, 60);
  assert.equal(usageEv.usage.outputTokens, 20);
  assert.equal(usageEv.usage.reasoningTokens, 8);
  assert.equal(usageEv.usage.totalTokens, 120);
});

test('openAiResponsesDriver handles store:false, mutual exclusivity, encrypted_content, and disjoint usage', () => {
  assert.equal(driverForProtocol('openai/responses'), openAiResponsesDriver);
  assert.equal(OPENAI_RESPONSES_PATH, '/v1/responses');

  const normalReq = openAiResponsesDriver.encodeRequest({
    model: 'gpt-5',
    system: 'sys',
    reasoningEffort: 'high',
    messages: [
      { role: 'user', content: 'hi' },
      { role: 'assistant', reasoning: 'think', reasoningSignature: 'enc-1', toolCalls: [{ id: 'fc1', name: 'run', arguments: { x: 2 } }] },
      { role: 'tool', toolCallId: 'fc1', content: 'done' },
    ],
  });
  assert.equal(normalReq.body.store, false);
  assert.equal(normalReq.body.instructions, 'sys');
  assert.deepEqual(normalReq.body.include, ['reasoning.encrypted_content']);
  assert.equal(normalReq.body.input[1].type, 'reasoning');
  assert.equal(normalReq.body.input[1].encrypted_content, 'enc-1');
  assert.equal(normalReq.body.input[2].type, 'function_call');
  assert.equal(normalReq.body.input[3].type, 'function_call_output');

  // Stateless summary wins over responsesReasoningText
  const kimiReq = openAiResponsesDriver.encodeRequest({
    model: 'kimi-k2',
    reasoningEffort: 'high',
    modelMeta: { statelessReasoningSummary: true, responsesReasoningText: true },
    messages: [{ role: 'assistant', reasoning: 'old', reasoningSignature: 'enc-old', content: 'answer' }],
  });
  assert.equal(kimiReq.body.include, undefined);
  assert.ok(!kimiReq.body.input.some((item) => item.type === 'reasoning'));

  const textReq = openAiResponsesDriver.encodeRequest({
    model: 'r-text',
    reasoningEffort: 'medium',
    modelMeta: { responsesReasoningText: true },
    messages: [{ role: 'assistant', reasoning: 'plain', content: 'ok' }],
  });
  assert.equal(textReq.body.reasoning.summary, undefined);
  assert.equal(textReq.body.input[0].content[0].type, 'reasoning_text');

  const parser = openAiResponsesDriver.createStreamParser({ statelessReasoningSummary: true });
  const events = [
    ...parser.push(JSON.stringify({ type: 'response.reasoning_summary_text.delta', delta: 'sum' })),
    ...parser.push(JSON.stringify({ type: 'response.output_text.delta', delta: 'out' })),
    ...parser.push(JSON.stringify({ type: 'response.output_item.added', output_index: 0, item: { type: 'function_call', call_id: 'call_1', name: 'tool' } })),
    ...parser.push(JSON.stringify({ type: 'response.function_call_arguments.delta', output_index: 0, delta: '{"k":true}' })),
    ...parser.push(JSON.stringify({ type: 'response.output_item.done', output_index: 0, item: { type: 'function_call', call_id: 'call_1', name: 'tool', arguments: '{"k":true}' } })),
    ...parser.push(JSON.stringify({ type: 'response.completed', response: { usage: { input_tokens: 90, input_tokens_details: { cached_tokens: 30 }, output_tokens: 15 } } })),
  ];
  assert.ok(events.some((e) => e.type === 'thinking' && e.text === 'sum' && e.statelessSummary === true));
  assert.ok(events.some((e) => e.type === 'tool_call_end' && e.id === 'call_1' && e.arguments.k === true));
  assert.equal(events.find((e) => e.type === 'usage').usage.inputTokens, 60);
});

test('geminiGenerateContentDriver differentiates 2.5 thinkingBudget vs 3+ thinkingLevel, replays thoughtSignature, handles MALFORMED_FUNCTION_CALL', () => {
  assert.equal(driverForProtocol('gemini'), geminiGenerateContentDriver);
  assert.equal(GEMINI_CONTENTS_PATH, '/v1/contents');

  const req25 = geminiGenerateContentDriver.encodeRequest({
    model: 'gemini-2.5-pro',
    system: 'be concise',
    reasoningEffort: 'high',
    tools: [{ name: 'emptyTool', parameters: {} }, { name: 'search', parameters: { type: 'object', properties: { q: { type: 'string' } } } }],
    messages: [
      { role: 'user', content: [{ type: 'image', mediaType: 'image/jpeg', data: 'BBBB' }] },
      { role: 'assistant', content: [{ type: 'thinking', thinking: 't', thoughtSignature: 'ts-1' }, { type: 'tool_use', id: 'g1', name: 'search', input: { q: 'x' }, thoughtSignature: 'ts-2' }] },
    ],
  });
  assert.equal(req25.body.systemInstruction.parts[0].text, 'be concise');
  assert.equal(req25.body.generationConfig.thinkingConfig.thinkingBudget, 16384);
  assert.equal(req25.body.tools[0].functionDeclarations[0].parameters, undefined);
  assert.equal(req25.body.tools[0].functionDeclarations[1].parameters.type, 'OBJECT');
  assert.equal(req25.body.contents[0].parts[0].inlineData.mimeType, 'image/jpeg');
  assert.equal(req25.body.contents[1].parts[0].thoughtSignature, 'ts-1');
  assert.equal(req25.body.contents[1].parts[1].thoughtSignature, 'ts-2');

  const req3 = geminiGenerateContentDriver.encodeRequest({
    model: 'gemini-3-pro',
    reasoningEffort: 'xhigh',
    messages: [],
  });
  assert.equal(req3.body.generationConfig.thinkingConfig.thinkingLevel, 'high');

  const parser = geminiGenerateContentDriver.createStreamParser();
  const events = [
    ...parser.push(JSON.stringify({
      candidates: [{ content: { parts: [{ thought: true, text: 'think', thoughtSignature: 'sig-g' }, { functionCall: { name: 'search', args: { q: 'a' } }, thoughtSignature: 'sig-f' }] }, finishReason: 'STOP' }],
      usageMetadata: { promptTokenCount: 100, cachedContentTokenCount: 40, candidatesTokenCount: 20, thoughtsTokenCount: 10 },
    })),
    ...parser.push(JSON.stringify({ candidates: [{ finishReason: 'MALFORMED_FUNCTION_CALL' }] })),
  ];
  assert.ok(events.some((e) => e.type === 'thinking' && e.signature === 'sig-g'));
  assert.ok(events.some((e) => e.type === 'tool_call_end' && e.thoughtSignature === 'sig-f'));
  const usageEv = events.find((e) => e.type === 'usage');
  assert.equal(usageEv.usage.inputTokens, 60);
  assert.equal(usageEv.usage.cacheReadTokens, 40);
  assert.equal(usageEv.usage.outputTokens, 30);
  assert.equal(usageEv.usage.reasoningTokens, 10);
  assert.equal(usageEv.usage.totalTokens, 130);
  assert.ok(events.some((e) => e.type === 'error' && e.code === 'MALFORMED_FUNCTION_CALL'));
});

// ---------------------------------------------------------------------------
// 4. maas-session.js
// ---------------------------------------------------------------------------

test('MaasSessionBroker UUID helpers, single-flight, half-TTL exchange, scope isolation, 401 invalidation, and clear race guard', async () => {
  assert.equal(DESKTOP_SESSIONS_PATH, '/api/desktop-sessions');
  assert.equal(ACCESS_TOKEN_EXCHANGE_PATH, '/v1/access-tokens/exchange');

  const uuid = '550E8400-E29B-41D4-A716-446655440000';
  assert.equal(normalizeDesktopSessionUuid(uuid), uuid.toLowerCase());
  const hashed = normalizeDesktopSessionUuid('my-session');
  assert.match(hashed, /^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  assert.equal(hashed, normalizeDesktopSessionUuid('my-session'));
  assert.equal(deterministicRequestId('a'), deterministicRequestId('a'));
  assert.notEqual(
    deterministicTurnRequestId('cn', 'b1', 's1', 1),
    deterministicTurnRequestId('cn', 'b1', 's1', 2),
  );
  assert.notEqual(
    deterministicWindowRequestId('cn', 'b1', 60_000, 1),
    deterministicWindowRequestId('cn', 'b1', 60_000, 2),
  );

  let clock = 10_000;
  let scope = 'user-A';
  let mintCount = 0;
  let exchangeCount = 0;
  let exchangeMode = 'ok';
  let releaseMint = null;

  const broker = new MaasSessionBroker({
    siteId: 'cn',
    now: () => clock,
    getHostToken: async () => ({ token: 'host-tok', endpoint: 'https://host.test', identityScopeKey: scope }),
    fetchImpl: async (url, init) => {
      if (url.endsWith(DESKTOP_SESSIONS_PATH)) {
        mintCount += 1;
        if (releaseMint === 'hold') {
          await new Promise((resolve) => {
            releaseMint = resolve;
          });
        }
        const body = JSON.parse(init.body || '{}');
        return jsonResponse({
          access_token: `maas-tok-${mintCount}`,
          session_id: body.session_id ?? '00000000-0000-5000-8000-000000000001',
          base_url: 'https://maas.test/v1',
          expires_in: 100,
        });
      }
      if (url.endsWith(ACCESS_TOKEN_EXCHANGE_PATH)) {
        exchangeCount += 1;
        if (exchangeMode === '401') return jsonResponse({}, { status: 401 });
        if (exchangeMode === '500') return jsonResponse({}, { status: 500 });
        return jsonResponse({
          access_token: `exchanged-${exchangeCount}`,
          session_id: JSON.parse(init.body).session_id,
          base_url: 'https://maas.test/v1/',
          expires_in: 100,
        });
      }
      throw new Error(`unexpected URL ${url}`);
    },
  });

  // Concurrent acquire shares a single mint
  const [s1, s2] = await Promise.all([
    broker.acquire({ sessionId: uuid }),
    broker.acquire({ sessionId: uuid }),
  ]);
  assert.equal(mintCount, 1);
  assert.equal(s1.credentialId, s2.credentialId);
  assert.equal(s1.baseUrl, 'https://maas.test'); // trailing /v1 stripped

  // Half-TTL triggers exchange
  clock += 50_000;
  const s3 = await broker.acquire({ sessionId: uuid });
  assert.equal(exchangeCount, 1);
  assert.equal(s3.accessToken, 'exchanged-1');

  // Exchange unavailable falls back to old session and enters 30s cooldown
  exchangeMode = '500';
  clock += 50_000;
  const s4 = await broker.acquire({ sessionId: uuid });
  assert.equal(exchangeCount, 2);
  assert.equal(s4.accessToken, 'exchanged-1');
  const s5 = await broker.acquire({ sessionId: uuid });
  assert.equal(exchangeCount, 2); // still in cooldown
  assert.equal(s5.accessToken, 'exchanged-1');

  // Exchange 401 returns 'rejected' and re-mints
  exchangeMode = '401';
  clock += 31_000;
  const s6 = await broker.acquire({ sessionId: uuid });
  assert.equal(exchangeCount, 3);
  assert.equal(mintCount, 2);
  assert.equal(s6.accessToken, 'maas-tok-2');

  // Direct exchange return contract
  assert.equal(await broker.exchange({ session: s6 }), 'rejected');
  exchangeMode = '500';
  assert.equal(await broker.exchange({ session: s6 }), 'unavailable');

  // Targeted 401 invalidation ignores wrong credentialId, drops matching one
  await broker.acquire({ sessionId: uuid, rejectedCredentialId: 'wrong-id' });
  assert.equal(mintCount, 2);
  const s7 = await broker.acquire({ sessionId: uuid, rejectedCredentialId: s6.credentialId });
  assert.equal(mintCount, 3);
  assert.equal(s7.accessToken, 'maas-tok-3');

  // Identity scope change isolates cache
  scope = 'user-B';
  const s8 = await broker.acquire({ sessionId: uuid });
  assert.equal(mintCount, 4);
  assert.equal(s8.accessToken, 'maas-tok-4');

  // clear() aborts and prevents pre-clear in-flight mint from writing back
  broker.clear();
  releaseMint = 'hold';
  const pending = broker.acquire({ sessionId: uuid });
  await new Promise((r) => setTimeout(r, 10));
  broker.clear();
  const resolveFn = releaseMint;
  releaseMint = null;
  resolveFn();
  await assert.rejects(() => pending, (err) => err?.code === 'MAAS_MINT_FAILED' || err?.name === 'AbortError');
  // Next acquire must mint fresh (not reuse pre-clear result)
  await broker.acquire({ sessionId: uuid });
  assert.equal(mintCount, 6);
});

// ---------------------------------------------------------------------------
// 5. maas-gateway.js
// ---------------------------------------------------------------------------

test('MaasSseParser enforces 8 MiB bound and exits cleanly on [DONE]', () => {
  assert.equal(MAX_SSE_EVENT_BYTES, 8 * 1024 * 1024);
  assert.equal(DEFAULT_HEADER_TIMEOUT_MS, 180_000);
  assert.equal(DEFAULT_FIRST_CONTENT_TIMEOUT_MS, 90_000);
  assert.equal(DEFAULT_IDLE_TIMEOUT_MS, 300_000);

  const parser = new MaasSseParser();
  const frames = parser.push('data: {"a":1}\n\ndata: [DONE]\n\ndata: {"ignored":true}\n\n');
  assert.equal(parser.done, true);
  assert.deepEqual(frames, [{ event: '', data: '{"a":1}' }]);
  assert.deepEqual(parser.push('data: {"more":true}\n\n'), []);
  assert.deepEqual(parser.flush(), []);

  const bounded = new MaasSseParser({ maxEventBytes: 32 });
  assert.throws(
    () => bounded.push(`data: ${'x'.repeat(64)}\n\n`),
    (err) => err instanceof QwenAuthError && err.code === (ErrorCode.SSE_OVERFLOW ?? 'SSE_OVERFLOW'),
  );
});

test('iterateDriverEvents resets watchdog only on real driver progress and cancels reader on [DONE]', async () => {
  // Keep-alive comment and empty role chunk do NOT reset first-content timeout
  const stalled = delayedSseResponse([
    { delayMs: 20, chunk: ': keepalive\n\n' },
    { delayMs: 40, chunk: 'data: {"choices":[{"delta":{"role":"assistant"}}]}\n\n' },
    { delayMs: 200, chunk: 'data: {"choices":[{"delta":{"content":"late"}}]}\n\n' },
  ]);
  await assert.rejects(
    async () => {
      for await (const _ of iterateDriverEvents(stalled.res, openAiChatDriver.createStreamParser(), {
        firstContentTimeoutMs: 70,
        idleTimeoutMs: 200,
      })) {
        void _;
      }
    },
    (err) => err instanceof QwenAuthError && err.code === (ErrorCode.STREAM_TIMEOUT ?? 'STREAM_TIMEOUT'),
  );
  assert.equal(stalled.wasCancelled(), true);

  // [DONE] exits immediately without waiting for EOF and cancels reader
  const live = sseResponse(
    ['data: {"choices":[{"delta":{"content":"hello"}}]}\n\n', 'data: [DONE]\n\n'],
    { keepOpen: true },
  );
  const collected = [];
  for await (const ev of iterateDriverEvents(live.res, openAiChatDriver.createStreamParser())) {
    collected.push(ev);
  }
  assert.deepEqual(collected, [{ type: 'text', text: 'hello' }]);
  assert.equal(live.wasCancelled(), true);
});

test('ModelGateway retries 401 exactly once with targeted invalidation and exposes ping', async () => {
  const rejectedIds = [];
  let credSeq = 0;
  let fetchCalls = 0;
  const broker = {
    acquire: async ({ rejectedCredentialId }) => {
      if (rejectedCredentialId) rejectedIds.push(rejectedCredentialId);
      credSeq += 1;
      return {
        credentialId: `cred-${credSeq}`,
        sessionId: '00000000-0000-5000-8000-000000000001',
        accessToken: `tok-${credSeq}`,
        baseUrl: 'https://maas.test',
      };
    },
    getLastKnownBaseUrl: () => 'https://maas.test',
    clear: () => {},
  };

  const gateway = new ModelGateway({
    siteId: 'cn',
    sessionBroker: broker,
    transport: {
      forEndpoint: () => async (url, init) => {
        fetchCalls += 1;
        if (init.method === 'HEAD') return new Response(null, { status: 200 });
        if (fetchCalls === 1) return jsonResponse({ error: 'expired' }, { status: 401 });
        return sseResponse(['data: {"choices":[{"delta":{"content":"ok"}}]}\n\n', 'data: [DONE]\n\n']).res;
      },
    },
  });

  const stream = await gateway.openModelStream({
    protocol: 'openai/chat-completions',
    model: 'qwen3.8',
    sessionId: 's1',
    messages: [{ role: 'user', content: 'hi' }],
  });
  assert.equal(fetchCalls, 2);
  assert.deepEqual(rejectedIds, ['cred-1']);
  assert.equal(gateway.lastBaseUrl, 'https://maas.test');

  const out = [];
  for await (const ev of stream.events) out.push(ev);
  assert.deepEqual(out, [{ type: 'text', text: 'ok' }]);

  // Persistent 401 fails after 1 retry (2 total calls for this open)
  fetchCalls = 0;
  const always401 = new ModelGateway({
    siteId: 'cn',
    sessionBroker: broker,
    transport: {
      forEndpoint: () => async () => {
        fetchCalls += 1;
        return jsonResponse({ error: 'still bad' }, { status: 401 });
      },
    },
  });
  await assert.rejects(
    () => always401.openModelStream({ protocol: 'openai/chat-completions', model: 'q', messages: [] }),
    (err) => err instanceof QwenAuthError && err.code === ErrorCode.API_UNAUTHORIZED,
  );
  assert.equal(fetchCalls, 2);

  const ping = await gateway.ping(undefined, { hasCredential: true });
  assert.equal(ping.ok, true);
  assert.equal(ping.status, 200);
});

test('回归 #6：HTTP 503 错误响应体永不结束时，支持调用方取消与独立超时不挂起', async () => {
  const broker = {
    async acquire() {
      return {
        credentialId: 'cred-503',
        sessionId: '00000000-0000-5000-8000-000000000002',
        accessToken: 'tok-503',
        baseUrl: 'https://maas.test',
      };
    },
    getLastKnownBaseUrl: () => 'https://maas.test',
    clear: () => {},
  };

  let cancelled = 0;
  const hangingGateway = new ModelGateway({
    siteId: 'cn',
    sessionBroker: broker,
    transport: {
      forEndpoint: () => async () =>
        new Response(
          new ReadableStream({
            start() {
              // 故意不关闭也不发送数据
            },
            cancel() {
              cancelled += 1;
            },
          }),
          { status: 503, headers: { 'content-type': 'text/plain' } },
        ),
    },
  });

  // 1) 调用方 AbortSignal 取消
  const ac = new AbortController();
  const startedAt = Date.now();
  setTimeout(() => ac.abort(new DOMException('user cancelled', 'AbortError')), 25);
  await assert.rejects(
    () =>
      hangingGateway.openModelStream({
        protocol: 'openai/chat-completions',
        model: 'q',
        messages: [],
        signal: ac.signal,
        errorBodyTimeoutMs: 5000,
      }),
    (err) => err?.name === 'AbortError',
  );
  assert.ok(Date.now() - startedAt < 1000, '取消后应立即结束而非挂起');
  assert.ok(cancelled >= 1);

  // 2) 独立错误体超时兜底
  const timeoutStart = Date.now();
  await assert.rejects(
    () =>
      hangingGateway.openModelStream({
        protocol: 'openai/chat-completions',
        model: 'q',
        messages: [],
        errorBodyTimeoutMs: 40,
      }),
    (err) => err instanceof QwenAuthError && err.status === 503,
  );
  assert.ok(Date.now() - timeoutStart < 1000, '错误响应体超时后应迅速抛出 503 而非挂起');
});

test('回归 #7：四种协议驱动对 null/缺失 token 用量保持缺失，绝不补 0 或臆造 totalTokens', () => {
  // OpenAI Chat: completion_tokens 为 null → 只输出 inputTokens，不输出 outputTokens/totalTokens
  {
    const p = openAiChatDriver.createStreamParser();
    const evs = p.push(JSON.stringify({ choices: [], usage: { prompt_tokens: 12, completion_tokens: null } }));
    assert.deepEqual(evs, [{ type: 'usage', usage: { inputTokens: 12 } }]);

    const emptyEvs = p.push(JSON.stringify({ choices: [], usage: { prompt_tokens: null, completion_tokens: null } }));
    assert.deepEqual(emptyEvs, []);
  }

  // OpenAI Responses: output_tokens 缺失
  {
    const p = openAiResponsesDriver.createStreamParser();
    const evs = p.push(
      JSON.stringify({ type: 'response.completed', response: { usage: { input_tokens: 9, output_tokens: null } } }),
    );
    const usageEv = evs.find((e) => e.type === 'usage');
    assert.deepEqual(usageEv.usage, { inputTokens: 9 });
  }

  // Anthropic Messages: 只给 input_tokens，不补 outputTokens/cache/reasoning/total
  {
    const p = anthropicMessagesDriver.createStreamParser();
    p.push({
      event: 'message_start',
      data: JSON.stringify({ type: 'message_start', message: { usage: { input_tokens: 7, output_tokens: null } } }),
    });
    const evs = p.push({ event: 'message_stop', data: JSON.stringify({ type: 'message_stop' }) });
    const usageEv = evs.find((e) => e.type === 'usage');
    assert.deepEqual(usageEv.usage, { inputTokens: 7 });
  }

  // Gemini: candidatesTokenCount 为 null 且无 thoughtsTokenCount → 不补 0、不编造 cacheWriteTokens/totalTokens
  {
    const p = geminiGenerateContentDriver.createStreamParser();
    const evs = p.push(
      JSON.stringify({
        candidates: [{ content: { parts: [{ text: 'hi' }] }, finishReason: 'STOP' }],
        usageMetadata: { promptTokenCount: 15, candidatesTokenCount: null },
      }),
    );
    const usageEv = evs.find((e) => e.type === 'usage');
    assert.deepEqual(usageEv.usage, { inputTokens: 15 });
  }
});

test('回归：Anthropic/Responses 终态事件立即退出 keep-open 流，OpenAI Chat 仍等待尾随 usage', async () => {
  // 1) Anthropic message_stop on keep-open stream exits immediately & cancels reader
  {
    const { res, wasCancelled } = sseResponse(
      [
        'event: message_start\ndata: {"type":"message_start","message":{"usage":{"input_tokens":5}}}\n\n',
        'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"hi"}}\n\n',
        'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":2}}\n\n',
        'event: message_stop\ndata: {"type":"message_stop"}\n\n',
      ],
      { keepOpen: true },
    );
    const start = Date.now();
    const out = [];
    for await (const ev of iterateDriverEvents(res, anthropicMessagesDriver.createStreamParser(), {
      firstContentTimeoutMs: 5000,
      idleTimeoutMs: 5000,
    })) {
      out.push(ev);
    }
    assert.ok(Date.now() - start < 500, 'Anthropic message_stop 后应立即退出流');
    assert.equal(wasCancelled(), true);
    assert.ok(out.some((e) => e.type === 'usage' && e.usage.totalTokens === 7));
    assert.ok(out.some((e) => e.type === 'stop'));
  }

  // 2) OpenAI Responses response.completed on keep-open stream exits immediately & cancels reader
  {
    const { res, wasCancelled } = sseResponse(
      [
        'data: {"type":"response.output_text.delta","delta":"ok"}\n\n',
        'data: {"type":"response.completed","response":{"usage":{"input_tokens":4,"output_tokens":1}}}\n\n',
      ],
      { keepOpen: true },
    );
    const start = Date.now();
    const out = [];
    for await (const ev of iterateDriverEvents(res, openAiResponsesDriver.createStreamParser(), {
      firstContentTimeoutMs: 5000,
      idleTimeoutMs: 5000,
    })) {
      out.push(ev);
    }
    assert.ok(Date.now() - start < 500, 'Responses response.completed 后应立即退出流');
    assert.equal(wasCancelled(), true);
    assert.ok(out.some((e) => e.type === 'usage' && e.usage.totalTokens === 5));
    assert.ok(out.some((e) => e.type === 'stop'));
  }

  // 3) OpenAI Chat finish_reason 后仍保留接收尾随 usage 块的能力
  {
    const { res } = sseResponse([
      'data: {"choices":[{"delta":{"content":"hi"},"finish_reason":"stop"}]}\n\n',
      'data: {"choices":[],"usage":{"prompt_tokens":10,"completion_tokens":3}}\n\n',
      'data: [DONE]\n\n',
    ]);
    const out = [];
    for await (const ev of iterateDriverEvents(res, openAiChatDriver.createStreamParser(), {
      firstContentTimeoutMs: 5000,
      idleTimeoutMs: 5000,
    })) {
      out.push(ev);
    }
    assert.ok(out.some((e) => e.type === 'stop'));
    assert.ok(out.some((e) => e.type === 'usage' && e.usage.inputTokens === 10 && e.usage.outputTokens === 3));
  }
});

test('回归：Gemini candidatesTokenCount=null 且有 thoughtsTokenCount 时不推算 outputTokens/totalTokens', () => {
  const p = geminiGenerateContentDriver.createStreamParser();
  const evs = p.push(
    JSON.stringify({
      candidates: [{ content: { parts: [{ text: 'answer' }] }, finishReason: 'STOP' }],
      usageMetadata: { promptTokenCount: 12, candidatesTokenCount: null, thoughtsTokenCount: 7 },
    }),
  );
  const usageEv = evs.find((e) => e.type === 'usage');
  assert.deepEqual(usageEv.usage, { inputTokens: 12, reasoningTokens: 7 });
  assert.equal('outputTokens' in usageEv.usage, false);
  assert.equal('totalTokens' in usageEv.usage, false);
});

test('回归：MaasSessionBroker 单飞取消隔离与 clear 竞态防线', async () => {
  // 1) 调用方 A abort 不影响未取消的并发调用方 B
  {
    const mintEntered = Promise.withResolvers();
    const mintGate = Promise.withResolvers();
    let mintCalls = 0;
    const broker = new MaasSessionBroker({
      siteId: 'cn',
      getHostToken: async () => ({ token: 't1', endpoint: 'https://gw.invalid', identityScopeKey: 'k1' }),
      fetchImpl: async (_url, init) => {
        mintCalls += 1;
        mintEntered.resolve();
        await mintGate.promise;
        if (init?.signal?.aborted) {
          throw init.signal.reason ?? new DOMException('aborted', 'AbortError');
        }
        return jsonResponse({
          access_token: 'maas-shared',
          session_id: '00000000-0000-5000-8000-000000000011',
          base_url: 'https://maas.invalid',
          ttl_ms: 60_000,
        });
      },
    });
    const acA = new AbortController();
    const acB = new AbortController();
    const pA = broker.acquire({ sessionId: '00000000-0000-5000-8000-000000000011', signal: acA.signal });
    await mintEntered.promise;
    const pB = broker.acquire({ sessionId: '00000000-0000-5000-8000-000000000011', signal: acB.signal });
    acA.abort(new DOMException('caller A aborted', 'AbortError'));
    mintGate.resolve();
    await assert.rejects(() => pA, (e) => e.name === 'AbortError');
    const sB = await pB;
    assert.equal(sB.accessToken, 'maas-shared');
    assert.equal(mintCalls, 1);
  }

  // 2) getHostToken 挂起期间 clear() → 抛 AUTH_SUPERSEDED 且不发 mint
  {
    const authEntered = Promise.withResolvers();
    const authGate = Promise.withResolvers();
    let mintCalls = 0;
    const broker = new MaasSessionBroker({
      siteId: 'cn',
      getHostToken: async () => {
        authEntered.resolve();
        await authGate.promise;
        return { token: 'stale-tok', endpoint: 'https://gw.invalid', identityScopeKey: 'k1' };
      },
      fetchImpl: async () => {
        mintCalls += 1;
        return jsonResponse({});
      },
    });
    const p = broker.acquire({ sessionId: '00000000-0000-5000-8000-000000000012' });
    await authEntered.promise;
    broker.clear();
    authGate.resolve();
    await assert.rejects(() => p, (e) => e.code === 'AUTH_SUPERSEDED');
    assert.equal(mintCalls, 0);
  }
});

test('回归：Gemini 并行工具合并与分帧终态；Anthropic tool 后接 user 合并', () => {
  // 1) Gemini 并行工具结果合并在同一 user turn
  const gemEnc = geminiGenerateContentDriver.encodeRequest({
    model: 'gemini-2.5-pro',
    messages: [
      { role: 'user', parts: [{ type: 'text', text: 'check both' }] },
      {
        role: 'assistant',
        text: '',
        toolCalls: [
          { id: 'c1', name: 't1', arguments: '{}' },
          { id: 'c2', name: 't2', arguments: '{}' },
        ],
      },
      { role: 'tool', toolCallId: 'c1', toolName: 't1', parts: [{ type: 'text', text: 'r1' }] },
      { role: 'tool', toolCallId: 'c2', toolName: 't2', parts: [{ type: 'text', text: 'r2' }] },
    ],
  });
  assert.equal(gemEnc.body.contents.length, 3);
  assert.equal(gemEnc.body.contents[2].role, 'user');
  assert.equal(gemEnc.body.contents[2].parts.length, 2);
  assert.ok(gemEnc.body.contents[2].parts.every((p) => p.functionResponse !== undefined));

  // 2) Gemini 分帧 finishReason + usageMetadata 跨帧判定 isDone()
  const gp = geminiGenerateContentDriver.createStreamParser();
  gp.push({ data: JSON.stringify({ candidates: [{ content: { parts: [{ text: 'hi' }] }, finishReason: 'STOP' }] }) });
  assert.equal(gp.isDone(), false);
  gp.push({ data: JSON.stringify({ usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 5, totalTokenCount: 15 } }) });
  assert.equal(gp.isDone(), true);

  // 3) Anthropic tool_result 后紧跟 user 引导消息合并为单个 user 消息
  const anthEnc = anthropicMessagesDriver.encodeRequest({
    model: 'claude-sonnet-4-6',
    messages: [
      { role: 'user', parts: [{ type: 'text', text: 'do task' }] },
      { role: 'assistant', text: '', toolCalls: [{ id: 'c1', name: 't1', arguments: '{}' }] },
      { role: 'tool', toolCallId: 'c1', parts: [{ type: 'text', text: 'r1' }] },
      { role: 'user', parts: [{ type: 'text', text: 'please continue' }] },
    ],
  });
  assert.equal(anthEnc.body.messages.length, 3);
  assert.equal(anthEnc.body.messages[2].role, 'user');
  assert.deepEqual(anthEnc.body.messages[2].content.map((b) => b.type), ['tool_result', 'text']);
});

test('HTTP 415 回归：四协议驱动不 emit 小写 content-type，ModelGateway/site-headers/MaasSessionBroker 大小写无关去重', async () => {
  // 1) 四个协议驱动均不返回 content-type / Content-Type
  for (const proto of API_PROTOCOLS) {
    const enc = driverForProtocol(proto).encodeRequest({
      model: 'test-model',
      messages: [{ role: 'user', content: 'hi' }],
    });
    for (const k of Object.keys(enc.headers)) {
      assert.notEqual(k.toLowerCase(), 'content-type', `${proto} 不应自行设置 content-type`);
    }
  }

  // 2) ModelGateway.openModelStream 跨四协议 + 外部注入小写 content-type/accept → Headers 严格单值
  for (const proto of API_PROTOCOLS) {
    let capturedHeaders = null;
    const broker = {
      async acquire() {
        return { baseUrl: 'https://maas.invalid', accessToken: 'tok-1', credentialId: 'c1', sessionId: 's1' };
      },
    };
    const gw = new ModelGateway({
      siteId: 'cn',
      sessionBroker: broker,
      transport: {
        forEndpoint: () => async (_url, init) => {
          capturedHeaders = init.headers;
          return sseResponse(['data: [DONE]\n\n']).res;
        },
      },
      buildMaasHeaders: ({ session, requestId, extraHeaders }) =>
        buildMaasRequestHeaders({
          token: session.accessToken,
          sessionId: session.sessionId,
          requestId,
          extraHeaders,
        }),
    });

    const stream = await gw.openModelStream({
      protocol: proto,
      model: 'm1',
      messages: [{ role: 'user', content: 'hi' }],
      extraHeaders: { 'content-type': 'application/json', accept: 'text/event-stream' },
    });
    await stream.response.body?.cancel?.();

    const lowerKeys = Object.keys(capturedHeaders).map((k) => k.toLowerCase());
    assert.equal(lowerKeys.length, new Set(lowerKeys).size, `${proto} 请求头不应出现大小写重复键`);
    const h = new Headers(capturedHeaders);
    assert.equal(h.get('content-type'), 'application/json');
    assert.equal(h.get('accept'), 'text/event-stream');
  }

  // 3) MaasSessionBroker.mint() 传入小写 content-type/accept/authorization 也不会重复
  let mintHeaders = null;
  const sessionBroker = new MaasSessionBroker({
    siteId: 'cn',
    getHostToken: async () => ({ token: 'host-tok', endpoint: 'https://gw.invalid', identityScopeKey: 'k1' }),
    buildHeaders: () => ({ 'content-type': 'application/json', accept: 'application/json', authorization: 'Bearer wrong' }),
    fetchImpl: async (_url, init) => {
      mintHeaders = init.headers;
      return jsonResponse({ session_id: '00000000-0000-5000-8000-000000000001', base_url: 'https://maas.invalid', access_token: 't2', expires_in: 3600 });
    },
  });
  await sessionBroker.acquire({ sessionId: '00000000-0000-5000-8000-000000000001' });
  const mintLowerKeys = Object.keys(mintHeaders).map((k) => k.toLowerCase());
  assert.equal(mintLowerKeys.length, new Set(mintLowerKeys).size);
  const mh = new Headers(mintHeaders);
  assert.equal(mh.get('content-type'), 'application/json');
  assert.equal(mh.get('accept'), 'application/json');
  assert.equal(mh.get('authorization'), 'Bearer host-tok');
});

test('思考强度回归：解析上游 thinking_policy.levels/default_level，不伪造 none，且 model_params 不覆盖用户选项', () => {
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
        thinking_config: { effort: 'high' },
        model_params: { reasoning_effort: 'high' },
      },
      {
        key: 'qwen3.8-max-preview',
        format: 'openai/chat-completions',
        is_reasoning: true,
        thinking_policy: {
          default_level: 'auto',
          levels: { auto: { effort: 'medium' }, high: { effort: 'xhigh' }, low: { effort: 'low' } },
        },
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
      {
        key: 'flash',
        format: 'openai/chat-completions',
        is_reasoning: true,
        thinking_policy: null,
        thinking_config: null,
      },
    ],
  });

  const q4 = resolveModelReasoningOptions(parsed.models.find((m) => m.key === 'qwen4-max'));
  assert.deepEqual(q4.efforts, ['low', 'high', 'max']);
  assert.equal(q4.defaultEffort, 'high');
  assert.equal(q4.canDisable, false);

  const q38 = resolveModelReasoningOptions(parsed.models.find((m) => m.key === 'qwen3.8-max-preview'));
  assert.deepEqual(q38.efforts, ['low', 'medium', 'xhigh']);
  assert.equal(q38.defaultEffort, 'medium');
  assert.equal(q38.canDisable, false);

  const mm4 = resolveModelReasoningOptions(parsed.models.find((m) => m.key === 'minimax-m4'));
  assert.deepEqual(mm4.efforts, ['low', 'high']);
  assert.equal(mm4.defaultEffort, 'low');
  assert.equal(mm4.canDisable, false);

  const flash = resolveModelReasoningOptions(parsed.models.find((m) => m.key === 'flash'));
  assert.deepEqual(flash.efforts, ['low', 'medium', 'high', 'xhigh']);
  assert.equal(flash.defaultEffort, 'high');
  assert.equal(flash.canDisable, false);

  // OpenAI Chat: model_params 默认保留 thinking，但用户 reasoningEffort 必须胜出
  const chatReq = openAiChatDriver.encodeRequest({
    model: 'glm-5.4',
    reasoningEffort: 'low',
    modelParams: { thinking: { type: 'enabled', clear_thinking: false }, reasoning_effort: 'high' },
    messages: [{ role: 'user', content: 'hi' }],
  });
  assert.equal(chatReq.body.reasoning_effort, 'low');
  assert.deepEqual(chatReq.body.thinking, { type: 'enabled', clear_thinking: false });

  // Anthropic: 不得泄露 model_params.reasoning_effort，且 output_config.effort 使用用户值
  const anthReq = anthropicMessagesDriver.encodeRequest({
    model: 'qwen4-max',
    isReasoning: true,
    reasoningEffort: 'max',
    modelParams: { reasoning_effort: 'high' },
    messages: [{ role: 'user', content: 'hi' }],
  });
  assert.equal('reasoning_effort' in anthReq.body, false);
  assert.deepEqual(anthReq.body.thinking, { type: 'adaptive', display: 'summarized' });
  assert.deepEqual(anthReq.body.output_config, { effort: 'max' });

  // OpenAI Responses: 不得泄露顶层 reasoning_effort
  const respReq = openAiResponsesDriver.encodeRequest({
    model: 'o3',
    isReasoning: true,
    reasoningEffort: 'low',
    modelParams: { reasoning_effort: 'high' },
    messages: [{ role: 'user', content: 'hi' }],
  });
  assert.equal('reasoning_effort' in respReq.body, false);
  assert.equal(respReq.body.reasoning.effort, 'low');
});

test('回归：可选 max_tokens、title_generation 转换、头优先级、map context_config、harness_config、Responses include、Anthropic temperature', async () => {
  // P1-1: OpenAI Chat / Responses / Gemini 未指定上限时不强塞 131072；title_generation 将 max_output_tokens 转为 max_tokens
  const chatNoMax = openAiChatDriver.encodeRequest({
    model: 'qwen3.8-flash',
    messages: [{ role: 'user', content: 'hi' }],
  });
  assert.equal('max_tokens' in chatNoMax.body, false);

  const respNoMax = openAiResponsesDriver.encodeRequest({
    model: 'gpt-5',
    messages: [{ role: 'user', content: 'hi' }],
  });
  assert.equal('max_output_tokens' in respNoMax.body, false);

  const gemNoMax = geminiGenerateContentDriver.encodeRequest({
    model: 'gemini-3-pro',
    messages: [{ role: 'user', content: 'hi' }],
  });
  assert.equal('generationConfig' in gemNoMax.body, false);

  const titleChat = openAiChatDriver.encodeRequest({
    model: 'lite',
    modelParams: { reasoning_effort: 'none', max_output_tokens: 128 },
    messages: [{ role: 'user', content: 'summarize title' }],
  });
  assert.equal(titleChat.body.max_tokens, 128);
  assert.equal(titleChat.body.reasoning_effort, 'none');
  assert.equal('max_output_tokens' in titleChat.body, false);

  // P1-2: buildMaasRequestHeaders 与 ModelGateway.openModelStream 禁止 extraHeaders 覆盖规范头
  const maasHeaders = buildMaasRequestHeaders({
    token: 'good-tok',
    sessionId: 'sess-good',
    extraHeaders: {
      'content-type': 'text/plain',
      accept: '*/*',
      authorization: 'Bearer evil',
      'x-mm-device-type': 'spoof',
      'x-custom-ok': '1',
    },
  });
  assert.equal(maasHeaders['Content-Type'], 'application/json');
  assert.equal(maasHeaders.Accept, 'text/event-stream');
  assert.equal(maasHeaders.Authorization, 'Bearer good-tok');
  assert.notEqual(maasHeaders['x-mm-device-type'], 'spoof');
  assert.equal(maasHeaders['x-custom-ok'], '1');

  let gwHeaders = null;
  const gw = new ModelGateway({
    siteId: 'cn',
    sessionBroker: {
      async acquire() {
        return { baseUrl: 'https://maas.invalid', accessToken: 'real-tok', credentialId: 'c1', sessionId: 's1' };
      },
    },
    transport: {
      forEndpoint: () => async (_url, init) => {
        gwHeaders = init.headers;
        return sseResponse(['data: [DONE]\n\n']).res;
      },
    },
    buildMaasHeaders: ({ session, requestId, extraHeaders }) =>
      buildMaasRequestHeaders({
        token: session.accessToken,
        sessionId: session.sessionId,
        requestId,
        extraHeaders,
      }),
  });
  const stream = await gw.openModelStream({
    protocol: 'openai/chat-completions',
    model: 'flash',
    messages: [{ role: 'user', content: 'hi' }],
    extraHeaders: {
      'content-type': 'text/plain',
      accept: '*/*',
      authorization: 'Bearer evil',
      'x-mm-device-type': 'spoof',
    },
  });
  await stream.response.body?.cancel?.();
  const h = new Headers(gwHeaders);
  assert.equal(h.get('content-type'), 'application/json');
  assert.equal(h.get('accept'), 'text/event-stream');
  assert.equal(h.get('authorization'), 'Bearer real-tok');
  assert.notEqual(h.get('x-mm-device-type'), 'spoof');

  // P2-1: 对象映射形态 context_config + harness_config schema v1 responses_reasoning_text
  const parsed = parseChatModesV2Payload({
    catalog: [
      {
        key: 'qwen-map-ctx',
        format: 'openai/chat-completions',
        context_config: {
          '1M': { token_count: 1_000_000, is_default: true },
          '200K': { token_count: 200_000 },
          '400K': { token_count: 400_000 },
        },
      },
      {
        key: 'resp-harness',
        format: 'openai/responses',
        harness_config: {
          schema_version: 1,
          responses_reasoning_text: true,
        },
      },
      {
        key: 'resp-harness-v2-ignored',
        format: 'openai/responses',
        harness_config: {
          schema_version: 2,
          responses_reasoning_text: true,
        },
      },
    ],
  });
  const mapEntry = parsed.models.find((m) => m.key === 'qwen-map-ctx');
  assert.deepEqual(mapEntry.availableContextWindows, [200_000, 400_000, 1_000_000]);
  assert.equal(mapEntry.defaultContextWindow, 1_000_000);
  assert.equal(resolveModelContextWindow(mapEntry, '200K'), 200_000);
  assert.equal(resolveModelContextWindow(mapEntry, '400K'), 400_000);
  assert.equal(parsed.models.find((m) => m.key === 'resp-harness').responsesReasoningText, true);
  assert.equal(parsed.models.find((m) => m.key === 'resp-harness-v2-ignored').responsesReasoningText, false);

  // P2-2: openAiResponsesDriver 对 responsesReasoningText 不硬塞 encrypted_content；标准模式保留原有 include 项
  const respTextReq = openAiResponsesDriver.encodeRequest({
    model: 'r-text',
    isReasoning: true,
    reasoningEffort: 'medium',
    modelMeta: { responsesReasoningText: true },
    messages: [{ role: 'user', content: 'hi' }],
  });
  assert.deepEqual(respTextReq.body.reasoning, { effort: 'medium' });
  assert.equal(respTextReq.body.include, undefined);

  const respKeepInclude = openAiResponsesDriver.encodeRequest({
    model: 'gpt-5',
    isReasoning: true,
    reasoningEffort: 'high',
    modelParams: { include: ['web_search_call.action.sources'] },
    messages: [{ role: 'user', content: 'hi' }],
  });
  assert.deepEqual(respKeepInclude.body.include, [
    'web_search_call.action.sources',
    'reasoning.encrypted_content',
  ]);

  // P2-3: Anthropic 启用 adaptive 思考时删除从 modelParams 继承的 temperature
  const anthAdaptive = anthropicMessagesDriver.encodeRequest({
    model: 'qwen4-max',
    isReasoning: true,
    reasoningEffort: 'high',
    temperature: 0.7,
    modelParams: { temperature: 0.5 },
    messages: [{ role: 'user', content: 'hi' }],
  });
  assert.equal(anthAdaptive.body.thinking.type, 'adaptive');
  assert.equal('temperature' in anthAdaptive.body, false);
});

test('回归：续期退出阻断、401 跨账号阻断、强制思考剔除 none、四协议无重复输出上限键与 content_filter', async () => {
  const deferred = () => {
    let resolve;
    const promise = new Promise((r) => { resolve = r; });
    return { promise, resolve };
  };
  const sessionUuid = '00000000-0000-5000-8000-000000000099';

  // P1 #1a: exchange() 在途时调用 broker.clear()（退出）→ 抛 AUTH_SUPERSEDED，绝不回退旧会话或发新 mint
  {
    let clock = 1_000_000;
    let exchangeEntered = deferred();
    let releaseExchange = deferred();
    let mintCalls = 0;
    const broker = new MaasSessionBroker({
      siteId: 'cn',
      now: () => clock,
      getHostToken: async () => ({ token: 'tok-a', endpoint: 'https://gw.invalid', identityScopeKey: 'user-A' }),
      fetchImpl: async (url) => {
        if (String(url).includes(DESKTOP_SESSIONS_PATH)) {
          mintCalls += 1;
          return jsonResponse({ session_id: sessionUuid, base_url: 'https://maas.invalid', access_token: 'maas-a', expires_in: 100 });
        }
        if (String(url).includes(ACCESS_TOKEN_EXCHANGE_PATH)) {
          exchangeEntered.resolve();
          await releaseExchange.promise;
          return jsonResponse({ error: 'down' }, { status: 500 });
        }
        throw new Error(`unexpected url: ${url}`);
      },
    });
    const first = await broker.acquire({ sessionId: sessionUuid });
    assert.equal(first.accessToken, 'maas-a');
    assert.equal(first.identityScopeKey, 'user-A');
    assert.equal(first.clearEpoch, 0);

    clock += 60_000; // >= half TTL -> triggers exchange()
    const pendingExchange = broker.acquire({ sessionId: sessionUuid });
    await exchangeEntered.promise;
    broker.clear();
    releaseExchange.resolve();
    await assert.rejects(() => pendingExchange, (err) => err?.code === 'AUTH_SUPERSEDED');
    assert.equal(mintCalls, 1);
  }

  // P1 #1b: mint() 在途时发生 clear() → 中止拒绝（MAAS_MINT_FAILED）或若 resolve 仍被 AUTH_SUPERSEDED 拦下
  {
    const mintEntered = deferred();
    const releaseMint = deferred();
    const broker = new MaasSessionBroker({
      siteId: 'cn',
      getHostToken: async () => ({ token: 'tok-a', endpoint: 'https://gw.invalid', identityScopeKey: 'user-A' }),
      fetchImpl: async () => {
        mintEntered.resolve();
        await releaseMint.promise;
        return jsonResponse({ session_id: sessionUuid, base_url: 'https://maas.invalid', access_token: 'stale-mint', expires_in: 3600 });
      },
    });
    const pendingMint = broker.acquire({ sessionId: sessionUuid });
    await mintEntered.promise;
    broker.clear();
    releaseMint.resolve();
    await assert.rejects(
      () => pendingMint,
      (err) => err?.code === 'AUTH_SUPERSEDED' || err?.code === 'MAAS_MINT_FAILED',
    );
  }
  {
    const mintEntered = deferred();
    const releaseMint = deferred();
    const broker = new MaasSessionBroker({
      siteId: 'cn',
      getHostToken: async () => ({ token: 'tok-a', endpoint: 'https://gw.invalid', identityScopeKey: 'user-A' }),
      fetchImpl: async () => jsonResponse({}),
    });
    broker.mint = async () => {
      mintEntered.resolve();
      await releaseMint.promise;
      return {
        credentialId: 'stale-cid',
        sessionId: sessionUuid,
        accessToken: 'stale-mint',
        baseUrl: 'https://maas.invalid',
        issuedAt: Date.now(),
        expiresAt: Date.now() + 3600_000,
        ttlMs: 3600_000,
      };
    };
    const pendingMint = broker.acquire({ sessionId: sessionUuid });
    await mintEntered.promise;
    broker.clear();
    releaseMint.resolve();
    await assert.rejects(() => pendingMint, (err) => err?.code === 'AUTH_SUPERSEDED');
  }

  // P1 #2a: Account A 首请求 401 期间调用 clear() / 切到 B → 仅发 1 次请求，抛 AUTH_SUPERSEDED
  {
    let scope = 'user-A';
    let token = 'host-A';
    let maasSent = [];
    let broker;
    broker = new MaasSessionBroker({
      siteId: 'cn',
      getHostToken: async () => ({ token, endpoint: 'https://gw.invalid', identityScopeKey: scope }),
      fetchImpl: async () => jsonResponse({
        session_id: sessionUuid,
        base_url: 'https://maas.invalid',
        access_token: token === 'host-A' ? 'maas-A' : 'maas-B',
        expires_in: 3600,
      }),
    });
    const gw = new ModelGateway({
      siteId: 'cn',
      sessionBroker: broker,
      transport: {
        forEndpoint: () => async (_url, init) => {
          maasSent.push(init.headers.Authorization);
          if (maasSent.length === 1) {
            scope = 'user-B';
            token = 'host-B';
            broker.clear();
            return new Response('unauthorized', { status: 401 });
          }
          return sseResponse(['data: [DONE]\n\n']).res;
        },
      },
    });
    await assert.rejects(
      () => gw.openModelStream({ protocol: 'openai/chat-completions', model: 'flash', sessionId: sessionUuid, messages: [{ role: 'user', content: 'secret-from-A' }] }),
      (err) => err?.code === 'AUTH_SUPERSEDED',
    );
    assert.deepEqual(maasSent, ['Bearer maas-A']);
  }

  // P1 #2b: 不调 clear() 仅切换 identityScopeKey (A → B) 后 401 重试 → 仍只发 1 次，抛 AUTH_SUPERSEDED
  {
    let scope = 'user-A';
    let maasSent = [];
    const broker = new MaasSessionBroker({
      siteId: 'cn',
      getHostToken: async () => ({
        token: scope === 'user-A' ? 'host-A' : 'host-B',
        endpoint: 'https://gw.invalid',
        identityScopeKey: scope,
      }),
      fetchImpl: async () => jsonResponse({
        session_id: sessionUuid,
        base_url: 'https://maas.invalid',
        access_token: scope === 'user-A' ? 'maas-A' : 'maas-B',
        expires_in: 3600,
      }),
    });
    const gw = new ModelGateway({
      siteId: 'cn',
      sessionBroker: broker,
      transport: {
        forEndpoint: () => async (_url, init) => {
          maasSent.push(init.headers.Authorization);
          if (maasSent.length === 1) {
            scope = 'user-B';
            return new Response('unauthorized', { status: 401 });
          }
          return sseResponse(['data: [DONE]\n\n']).res;
        },
      },
    });
    await assert.rejects(
      () => gw.openModelStream({ protocol: 'openai/chat-completions', model: 'flash', sessionId: sessionUuid, messages: [{ role: 'user', content: 'secret-from-A' }] }),
      (err) => err?.code === 'AUTH_SUPERSEDED',
    );
    assert.deepEqual(maasSent, ['Bearer maas-A']);
  }

  // P1 #2c: 同账号合法 401 重试仍正常成功（A1 -> 401 -> A2 -> 200）
  {
    let mints = 0;
    let maasSent = [];
    const broker = new MaasSessionBroker({
      siteId: 'cn',
      getHostToken: async () => ({ token: 'host-A', endpoint: 'https://gw.invalid', identityScopeKey: 'user-A' }),
      fetchImpl: async () => {
        mints += 1;
        return jsonResponse({ session_id: sessionUuid, base_url: 'https://maas.invalid', access_token: `maas-A-${mints}`, expires_in: 3600 });
      },
    });
    const gw = new ModelGateway({
      siteId: 'cn',
      sessionBroker: broker,
      transport: {
        forEndpoint: () => async (_url, init) => {
          maasSent.push(init.headers.Authorization);
          if (maasSent.length === 1) return new Response('expired', { status: 401 });
          return sseResponse(['data: [DONE]\n\n']).res;
        },
      },
    });
    const res = await gw.openModelStream({ protocol: 'openai/chat-completions', model: 'flash', sessionId: sessionUuid, messages: [{ role: 'user', content: 'hello' }] });
    await res.response.body?.cancel?.();
    assert.deepEqual(maasSent, ['Bearer maas-A-1', 'Bearer maas-A-2']);
  }

  // P2 #4: 强制思考策略（forced: true）绝不保留 'none'
  {
    const forcedLevels = resolveModelReasoningOptions({
      isReasoning: true,
      thinkingPolicy: {
        mode: 'always',
        default_level: 'off',
        levels: { off: { effort: 'none' }, high: { effort: 'high' } },
      },
      thinkingConfig: { effort: 'none' },
    });
    assert.equal(forcedLevels.canDisable, false);
    assert.equal(forcedLevels.efforts.includes('none'), false);
    assert.notEqual(forcedLevels.defaultEffort, 'none');

    const forcedTiers = resolveModelReasoningOptions({
      isReasoning: true,
      thinkingPolicy: { required: true, tiers: ['none', 'low', 'high'] },
      thinkingConfig: { effort: 'none' },
    });
    assert.equal(forcedTiers.canDisable, false);
    assert.deepEqual(forcedTiers.efforts, ['low', 'high']);
    assert.equal(forcedTiers.defaultEffort, 'high');

    const forcedNoTiers = resolveModelReasoningOptions({
      isReasoning: true,
      thinkingPolicy: { allow_none: false },
      thinkingConfig: { effort: 'none' },
    });
    assert.equal(forcedNoTiers.canDisable, false);
    assert.equal(forcedNoTiers.efforts.includes('none'), false);
    assert.equal(forcedNoTiers.defaultEffort, 'high');
  }

  // P2 #5: 四协议输出上限键互不重复残留
  {
    const anth = anthropicMessagesDriver.encodeRequest({
      model: 'claude-sonnet-4',
      modelParams: { max_output_tokens: 256, maxOutputTokens: 999 },
      messages: [{ role: 'user', content: 'hi' }],
    });
    assert.equal(anth.body.max_tokens, 256);
    assert.equal('max_output_tokens' in anth.body, false);
    assert.equal('maxOutputTokens' in anth.body, false);

    const resp = openAiResponsesDriver.encodeRequest({
      model: 'gpt-5',
      modelParams: { max_tokens: 512, maxOutputTokens: 999 },
      messages: [{ role: 'user', content: 'hi' }],
    });
    assert.equal(resp.body.max_output_tokens, 512);
    assert.equal('max_tokens' in resp.body, false);
    assert.equal('maxOutputTokens' in resp.body, false);

    const gem = geminiGenerateContentDriver.encodeRequest({
      model: 'gemini-3-pro',
      modelParams: { max_output_tokens: 256, max_tokens: 512, maxOutputTokens: 999 },
      messages: [{ role: 'user', content: 'hi' }],
    });
    assert.equal(gem.body.generationConfig.maxOutputTokens, 256);
    assert.equal('max_output_tokens' in gem.body, false);
    assert.equal('max_tokens' in gem.body, false);
    assert.equal('maxOutputTokens' in gem.body, false);
    assert.equal('max_output_tokens' in gem.body.generationConfig, false);
    assert.equal('max_tokens' in gem.body.generationConfig, false);

    const chat = openAiChatDriver.encodeRequest({
      model: 'flash',
      modelParams: { maxOutputTokens: 192, max_output_tokens: 128 },
      messages: [{ role: 'user', content: 'hi' }],
    });
    assert.equal(chat.body.max_tokens, 128);
    assert.equal('max_output_tokens' in chat.body, false);
    assert.equal('maxOutputTokens' in chat.body, false);
  }

  // P1 #3 支撑：Responses response.incomplete + content_filter & Gemini PROHIBITED_CONTENT
  {
    const rp = openAiResponsesDriver.createStreamParser();
    const rEv = rp.push(JSON.stringify({
      type: 'response.incomplete',
      response: { incomplete_details: { reason: 'content_filter' } },
    }));
    assert.deepEqual(rEv.find((e) => e.type === 'stop'), { type: 'stop', reason: 'content_filter' });

    const gp = geminiGenerateContentDriver.createStreamParser();
    const gEv = gp.push(JSON.stringify({
      candidates: [{ finishReason: 'PROHIBITED_CONTENT' }],
    }));
    assert.deepEqual(gEv.find((e) => e.type === 'stop'), { type: 'stop', reason: 'content_filter' });
  }
});

test('VPC 回归：anthropic-beta 移除 effort-2025-11-24 且保留 output_config；解析 reasoning_config.efforts', () => {
  // 1) 非 Claude 的 Anthropic 模型（minimax-m4 / flash / qwen4-max）带 tools 与推理强度时不发 effort-2025-11-24
  for (const [model, effort] of [
    ['minimax-m4', 'xhigh'],
    ['flash', 'high'],
    ['qwen4-max', 'xhigh'],
  ]) {
    const req = anthropicMessagesDriver.encodeRequest({
      model,
      isReasoning: true,
      reasoningEffort: effort,
      tools: [{ name: 'run_code', parameters: { type: 'object', properties: {} } }],
      messages: [{ role: 'user', content: 'hi' }],
    });
    assert.equal(req.headers['anthropic-beta'], 'interleaved-thinking-2025-05-14');
    assert.equal(req.headers['anthropic-beta'].includes('effort-2025-11-24'), false);
    assert.equal(req.headers['anthropic-beta'].includes('fine-grained-tool-streaming-2025-05-14'), false);
    assert.deepEqual(req.body.thinking, { type: 'adaptive', display: 'summarized' });
    assert.deepEqual(req.body.output_config, { effort });
  }

  // 2) chat-modes-v2 reasoning_config.efforts（仅 low/high，不伪造 none）
  const parsed = parseChatModesV2Payload({
    catalog: [
      {
        key: 'minimax-m4',
        format: 'anthropic/messages',
        is_reasoning: true,
        reasoning_config: { efforts: ['low', 'high'] },
      },
      {
        key: 'mm-default-low',
        format: 'anthropic/messages',
        is_reasoning: true,
        reasoning_config: { efforts: ['low', 'high'], default_effort: 'low' },
      },
      {
        key: 'mm-with-none',
        format: 'anthropic/messages',
        is_reasoning: true,
        reasoning_config: { efforts: ['none', 'low', 'high'] },
      },
      {
        key: 'mm-disabled',
        format: 'anthropic/messages',
        is_reasoning: true,
        reasoning_config: { enabled: false },
      },
      {
        key: 'mm-policy-wins',
        format: 'anthropic/messages',
        is_reasoning: true,
        thinking_policy: {
          default_level: 'balanced',
          levels: {
            light: { effort: 'low' },
            balanced: { effort: 'medium' },
            deep: { effort: 'high' },
          },
        },
        reasoning_config: { efforts: ['low'] },
      },
    ],
  });
  const mm4Entry = parsed.models.find((m) => m.key === 'minimax-m4');
  assert.deepEqual(mm4Entry.reasoningConfig, { efforts: ['low', 'high'] });
  const mm4 = resolveModelReasoningOptions(mm4Entry);
  assert.equal(mm4.supportsReasoning, true);
  assert.equal(mm4.canDisable, false);
  assert.equal(mm4.mode, 'tiers');
  assert.deepEqual(mm4.tiers, ['low', 'high']);
  assert.deepEqual(mm4.efforts, ['low', 'high']);
  assert.equal(mm4.defaultEffort, 'high');

  const defaultLowEntry = parsed.models.find((m) => m.key === 'mm-default-low');
  assert.equal(defaultLowEntry.thinkingEffort, 'low');
  const defaultLow = resolveModelReasoningOptions(defaultLowEntry);
  assert.deepEqual(defaultLow.efforts, ['low', 'high']);
  assert.equal(defaultLow.defaultEffort, 'low');

  const withNone = resolveModelReasoningOptions(parsed.models.find((m) => m.key === 'mm-with-none'));
  assert.equal(withNone.canDisable, true);
  assert.deepEqual(withNone.tiers, ['low', 'high']);
  assert.deepEqual(withNone.efforts, ['none', 'low', 'high']);

  const disabled = resolveModelReasoningOptions(parsed.models.find((m) => m.key === 'mm-disabled'));
  assert.equal(disabled.supportsReasoning, false);
  assert.equal(disabled.mode, 'none');
  assert.deepEqual(disabled.efforts, []);

  const policyWins = resolveModelReasoningOptions(parsed.models.find((m) => m.key === 'mm-policy-wins'));
  assert.deepEqual(policyWins.efforts, ['low', 'medium', 'high']);
  assert.equal(policyWins.defaultEffort, 'medium');
});

test('multimodal capabilities: corrects upstream is_vl:false drift, preserves text-only, and filters DSH subset', () => {
  assert.deepEqual(INPUT_MODALITIES, ['text', 'image', 'audio', 'video', 'pdf']);
  assert.deepEqual(OUTPUT_MODALITIES, ['text', 'image', 'audio', 'video', 'pdf']);
  assert.deepEqual(DSH_INPUT_MODALITIES, ['text', 'image']);

  const parsed = parseChatModesV2Payload({
    catalog: [
      { key: 'minimax-m4', format: 'anthropic/messages', is_vl: false },
      { key: 'glm-5.4', format: 'openai/chat-completions', is_vl: false },
      { key: 'glm-5.3-flash', format: 'openai/chat-completions', is_vl: false },
      { key: 'glm-5.3', format: 'openai/chat-completions', is_vl: false },
      { key: 'deepseek-v4-pro', format: 'openai/chat-completions', is_vl: false },
      { key: 'ling-3.1-flash', format: 'openai/chat-completions', is_vl: false },
      { key: 'pro', format: 'openai/chat-completions', is_vl: false },
      {
        key: 'qwen-custom-omni',
        format: 'openai/chat-completions',
        is_vl: false,
      },
      {
        key: 'future-audio-model',
        format: 'openai/chat-completions',
        is_vl: false,
      },
      {
        key: 'gemini-3-pro',
        format: 'gemini',
        input_modalities: ['text', 'image', 'audio', 'video', 'pdf'],
        output_modalities: ['text', 'audio'],
      },
      {
        key: 'custom-structured',
        format: 'openai/chat-completions',
        modalities: { input: { text: true, image: true, audio: true, video: false, pdf: true } },
      },
      {
        key: 'minimax-m4-text-override',
        format: 'anthropic/messages',
        input_modalities: ['text'],
      },
      {
        key: 'minimax-m4',
        format: 'anthropic/messages',
        input_modalities: ['text'],
      },
    ],
  });

  // Note duplicate minimax-m4 is skipped by parser; test override directly below too.
  const byKey = new Map(parsed.models.map((m) => [m.key, m]));

  // Known multimodal models misreported as is_vl:false by upstream
  const mm4 = byKey.get('minimax-m4');
  assert.equal(mm4.isVl, true);
  assert.equal(mm4.supportsImages, true);
  assert.equal(mm4.supportsVideo, true);
  assert.equal(mm4.supportsAudio, false);
  assert.equal(mm4.supportsPdf, false);
  assert.deepEqual(mm4.inputModalities, ['text', 'image', 'video']);
  assert.deepEqual(mm4.outputModalities, ['text']);
  assert.deepEqual(mm4.modalities, { input: ['text', 'image', 'video'], output: ['text'] });
  assert.deepEqual(mm4.capabilities, {
    text: true,
    image: true,
    audio: false,
    video: true,
    pdf: false,
  });
  assert.equal(mm4.modalitySource, 'known');
  assert.deepEqual(toDshInputModalities(mm4), ['text', 'image']);
  assert.equal(formatModelModalityLabel(mm4, 'zh'), '识图/视频');
  assert.equal(formatModelModalityLabel(mm4, 'en'), 'Vision/Video');
  // Idempotence on already-parsed entry
  assert.deepEqual(resolveModelModalities(mm4), {
    input: ['text', 'image', 'video'],
    output: ['text'],
    capabilities: { text: true, image: true, audio: false, video: true, pdf: false },
    source: 'known',
  });

  for (const key of ['glm-5.4', 'glm-5.3-flash']) {
    const entry = byKey.get(key);
    assert.equal(entry.isVl, true, `${key} should advertise vision`);
    assert.deepEqual(entry.inputModalities, ['text', 'image', 'video', 'pdf']);
    assert.deepEqual(toDshInputModalities(entry), ['text', 'image']);
    assert.equal(describeModel(entry).modalityLabel, '识图/视频/PDF');
  }

  // Truly text-only models and opaque routing alias MUST remain text-only
  for (const key of ['glm-5.3', 'deepseek-v4-pro', 'ling-3.1-flash', 'pro']) {
    const entry = byKey.get(key);
    assert.equal(entry.isVl, false, `${key} must stay text-only`);
    assert.equal(entry.supportsImages, false);
    assert.equal(entry.capabilities.image, false);
    assert.equal(entry.capabilities.audio, false);
    assert.equal(entry.capabilities.video, false);
    assert.equal(entry.capabilities.pdf, false);
    assert.deepEqual(entry.inputModalities, ['text']);
    assert.deepEqual(toDshInputModalities(entry), ['text']);
    assert.equal(formatModelModalityLabel(entry, 'zh'), '仅文本');
    assert.equal(formatModelModalityLabel(entry, 'en'), 'Text only');
  }

  // Naming cues & explicit structured modalities
  const omni = byKey.get('qwen-custom-omni');
  assert.deepEqual(omni.inputModalities, ['text', 'image', 'audio', 'video']);
  assert.deepEqual(toDshInputModalities(omni), ['text', 'image']);
  assert.equal(formatModelModalityLabel(omni, 'zh'), '识图/音频/视频');

  const audioOnly = byKey.get('future-audio-model');
  assert.deepEqual(audioOnly.inputModalities, ['text', 'audio']);
  assert.deepEqual(toDshInputModalities(audioOnly), ['text']);
  assert.equal(formatModelModalityLabel(audioOnly, 'zh'), '音频');

  const gemini = byKey.get('gemini-3-pro');
  assert.deepEqual(gemini.inputModalities, ['text', 'image', 'audio', 'video', 'pdf']);
  assert.deepEqual(gemini.outputModalities, ['text', 'audio']);
  assert.equal(gemini.modalitySource, 'upstream');
  assert.deepEqual(toDshInputModalities(gemini), ['text', 'image']);
  assert.equal(formatModelModalityLabel(gemini, 'zh'), '识图/音频/视频/PDF');

  const structuredMap = byKey.get('custom-structured');
  assert.deepEqual(structuredMap.inputModalities, ['text', 'image', 'audio', 'pdf']);
  assert.equal(structuredMap.capabilities.video, false);
  assert.equal(structuredMap.modalitySource, 'upstream');

  // Explicit upstream structured restriction overrides known model rule
  const restricted = parseChatModesV2Payload({
    catalog: [{ key: 'minimax-m4', format: 'anthropic/messages', input_modalities: ['text'] }],
  }).models[0];
  assert.equal(restricted.isVl, false);
  assert.equal(restricted.supportsImages, false);
  assert.deepEqual(restricted.inputModalities, ['text']);
  assert.equal(restricted.modalitySource, 'upstream');
  assert.deepEqual(resolveModelModalities(restricted), {
    input: ['text'],
    output: ['text'],
    capabilities: { text: true, image: false, audio: false, video: false, pdf: false },
    source: 'upstream',
  });
});
