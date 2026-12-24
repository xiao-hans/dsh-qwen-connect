/**
 * MaaS 四协议驱动（Anthropic Messages / OpenAI Chat Completions / OpenAI Responses / Gemini）。
 *
 * 零 peer 依赖纯 ESM；复用 `errors.js`、`upstream-errors.js` 与 `maas-gemini-schema.js`。
 *
 * @module dsh-qwen-connect/maas-drivers
 */

import { ErrorCode, QwenAuthError, redactSecrets } from './errors.js';
import * as upstreamErrors from './upstream-errors.js';
import { convertJsonSchemaToGeminiOpenApiSchema } from './maas-gemini-schema.js';

export const ANTHROPIC_MESSAGES_PATH = '/v1/messages';
export const ANTHROPIC_VERSION = '2023-06-01';
export const OPENAI_CHAT_COMPLETIONS_PATH = '/v1/chat/completions';
export const OPENAI_RESPONSES_PATH = '/v1/responses';
export const GEMINI_CONTENTS_PATH = '/v1/contents';
export const DEFAULT_MAX_OUTPUT_TOKENS = 131_072;

const CLAUDE_MODEL_RE = /claude/i;
const GEMINI_25_RE = /(?:^|[/_ -])gemini[-_ ]?2\.5\b/i;

function safeJsonParse(text) {
  if (typeof text !== 'string') return null;
  const trimmed = text.trim();
  if (!trimmed) return null;
  try {
    return JSON.parse(trimmed);
  } catch {
    return null;
  }
}

function parseUpstreamErrorSafe(rawText, fallbackStatus) {
  if (typeof upstreamErrors.parseUpstreamErrorText === 'function') {
    try {
      const parsed = upstreamErrors.parseUpstreamErrorText(rawText, fallbackStatus);
      if (parsed && typeof parsed === 'object') {
        return {
          status: parsed.status ?? fallbackStatus ?? null,
          code: parsed.code ?? parsed.bodyCode ?? null,
          message: redactSecrets(parsed.message ?? rawText ?? 'Upstream error'),
        };
      }
    } catch {
      /* fallback below */
    }
  }

  const enveloped =
    typeof rawText === 'string' ? upstreamErrors.unwrapEnvelopedError?.(rawText) ?? null : null;
  if (enveloped) {
    return {
      status: fallbackStatus ?? null,
      code: enveloped.bodyCode ?? null,
      message: redactSecrets(enveloped.message),
    };
  }

  const obj = typeof rawText === 'string' ? safeJsonParse(rawText) : rawText;
  if (obj && typeof obj === 'object' && !Array.isArray(obj)) {
    const inner = obj.error && typeof obj.error === 'object' ? obj.error : obj;
    const rawCode = inner.code ?? inner.type ?? obj.code ?? null;
    const rawMessage = inner.message ?? obj.message ?? (typeof obj.error === 'string' ? obj.error : '');
    const rawStatus = inner.status ?? obj.status ?? fallbackStatus ?? null;
    return {
      status: typeof rawStatus === 'number' ? rawStatus : null,
      code: rawCode === null || rawCode === undefined ? null : String(rawCode),
      message: redactSecrets(String(rawMessage || rawText || 'Upstream error')),
    };
  }

  return {
    status: typeof fallbackStatus === 'number' ? fallbackStatus : null,
    code: null,
    message: redactSecrets(typeof rawText === 'string' && rawText.trim() ? rawText.trim() : 'Upstream error'),
  };
}

function unpackFrame(frame) {
  if (typeof frame === 'string') return { event: '', data: frame };
  if (frame && typeof frame === 'object') {
    return {
      event: typeof frame.event === 'string' ? frame.event : '',
      data: typeof frame.data === 'string' ? frame.data : '',
    };
  }
  return { event: '', data: '' };
}

function parseArgsObject(args) {
  if (args && typeof args === 'object' && !Array.isArray(args)) return args;
  if (typeof args === 'string') {
    const parsed = safeJsonParse(args);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed;
  }
  return {};
}

function stringifyArgs(args) {
  if (typeof args === 'string') return args;
  if (args === undefined || args === null) return '{}';
  try {
    return JSON.stringify(args);
  } catch {
    return '{}';
  }
}

function normalizeImageBlock(block) {
  if (!block || typeof block !== 'object') return null;
  const rawData =
    typeof block.data === 'string'
      ? block.data
      : typeof block.base64Data === 'string'
        ? block.base64Data
        : null;
  if (block.type === 'image' && rawData !== null) {
    const mimeType = block.mediaType ?? block.mimeType ?? block.media_type ?? 'image/png';
    return { mimeType, data: rawData };
  }
  if (block.type === 'image' && block.source?.type === 'base64' && typeof block.source.data === 'string') {
    return {
      mimeType: block.source.media_type ?? 'image/png',
      data: block.source.data,
    };
  }
  const url = block.type === 'image_url' ? block.image_url?.url ?? block.url : block.url;
  if (typeof url === 'string' && url) {
    const match = /^data:([^;,]+);base64,(.+)$/s.exec(url);
    if (match) return { mimeType: match[1], data: match[2] };
    return { url };
  }
  return null;
}

const ANTHROPIC_PROTECTED_KEYS = new Set([
  'model',
  'messages',
  'system',
  'tools',
  'stream',
  'max_tokens',
  'max_output_tokens',
  'maxOutputTokens',
  'thinking',
  'output_config',
  'reasoning_effort',
]);

const OPENAI_CHAT_PROTECTED_KEYS = new Set([
  'model',
  'messages',
  'tools',
  'stream',
  'stream_options',
  'max_tokens',
  'max_output_tokens',
  'maxOutputTokens',
]);

const OPENAI_RESPONSES_PROTECTED_KEYS = new Set([
  'model',
  'instructions',
  'input',
  'tools',
  'stream',
  'store',
  'max_output_tokens',
  'max_tokens',
  'maxOutputTokens',
  'reasoning_effort',
]);

const GEMINI_PROTECTED_KEYS = new Set([
  'model',
  'stream',
  'contents',
  'systemInstruction',
  'tools',
  'toolConfig',
  'generationConfig',
  'max_output_tokens',
  'max_tokens',
  'maxOutputTokens',
]);

const GEMINI_PROTECTED_GEN_KEYS = new Set([
  'maxOutputTokens',
  'max_output_tokens',
  'max_tokens',
  'temperature',
  'stopSequences',
  'thinkingConfig',
]);

function extractReplayState(msg) {
  const raw = msg?.replayState?.response ?? msg?.replayState ?? null;
  return raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : null;
}

function modelDefaults(modelParams, protectedKeys) {
  const body = {};
  if (!modelParams || typeof modelParams !== 'object' || Array.isArray(modelParams)) return body;
  for (const [key, value] of Object.entries(modelParams)) {
    if (!protectedKeys.has(key) && value !== undefined) {
      body[key] = value;
    }
  }
  return body;
}

function flattenSystemText(system) {
  if (typeof system === 'string') return system;
  if (Array.isArray(system)) {
    return system
      .map((item) => (typeof item === 'string' ? item : item?.text ?? ''))
      .filter(Boolean)
      .join('\n\n');
  }
  return '';
}

function contentBlocksOf(message) {
  if (typeof message?.content === 'string') {
    return message.content ? [{ type: 'text', text: message.content }] : [];
  }
  if (Array.isArray(message?.content)) return message.content;
  if (Array.isArray(message?.parts)) return message.parts;
  if (typeof message?.text === 'string') {
    return message.text ? [{ type: 'text', text: message.text }] : [];
  }
  return [];
}

function toolResultTextAndImages(content) {
  if (typeof content === 'string') return { text: content, images: [] };
  if (!Array.isArray(content)) {
    return { text: content === undefined || content === null ? '' : stringifyArgs(content), images: [] };
  }
  const texts = [];
  const images = [];
  for (const block of content) {
    if (typeof block === 'string') {
      texts.push(block);
    } else if (block?.type === 'text') {
      texts.push(block.text ?? '');
    } else {
      const img = normalizeImageBlock(block);
      if (img) images.push(img);
    }
  }
  return { text: texts.join('\n'), images };
}

function positiveInt(val) {
  return typeof val === 'number' && Number.isFinite(val) && val > 0 ? Math.trunc(val) : undefined;
}

function resolveOptionalMaxOutputTokens(req) {
  return (
    positiveInt(req.maxTokens) ??
    positiveInt(req.maxOutputTokens) ??
    positiveInt(req.modelMeta?.maxOutputTokens)
  );
}

function resolveMaxOutputTokens(req) {
  return (
    resolveOptionalMaxOutputTokens(req) ??
    positiveInt(req.modelParams?.max_output_tokens) ??
    positiveInt(req.modelParams?.max_tokens) ??
    positiveInt(req.modelParams?.maxOutputTokens) ??
    DEFAULT_MAX_OUTPUT_TOKENS
  );
}

function appendEncryptedContentInclude(body) {
  const include = Array.isArray(body.include) ? [...body.include] : [];
  if (!include.includes('reasoning.encrypted_content')) {
    include.push('reasoning.encrypted_content');
  }
  body.include = include;
}

function optionalNonNegativeInt(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
    ? Math.trunc(value)
    : undefined;
}

function buildUsagePayload({
  inputTokens,
  outputTokens,
  cacheReadTokens,
  cacheWriteTokens,
  reasoningTokens,
  explicitTotal,
}) {
  const out = {};
  if (inputTokens !== undefined) out.inputTokens = inputTokens;
  if (outputTokens !== undefined) out.outputTokens = outputTokens;
  if (cacheReadTokens !== undefined) out.cacheReadTokens = cacheReadTokens;
  if (cacheWriteTokens !== undefined) out.cacheWriteTokens = cacheWriteTokens;
  if (reasoningTokens !== undefined) out.reasoningTokens = reasoningTokens;
  if (explicitTotal !== undefined) {
    out.totalTokens = explicitTotal;
  } else if (inputTokens !== undefined && outputTokens !== undefined) {
    out.totalTokens = inputTokens + (cacheReadTokens ?? 0) + (cacheWriteTokens ?? 0) + outputTokens;
  }
  return Object.keys(out).length > 0 ? out : null;
}

function applyAnthropicCacheControl(block) {
  return { ...block, cache_control: { type: 'ephemeral' } };
}

function isAnthropicEligibleBlock(block) {
  if (!block || typeof block !== 'object') return false;
  if (block.type === 'text') return typeof block.text === 'string' && block.text.length > 0;
  return block.type === 'image' || block.type === 'tool_result';
}

function convertToAnthropicImage(block) {
  const img = normalizeImageBlock(block);
  if (!img) return null;
  if (img.data) {
    return {
      type: 'image',
      source: {
        type: 'base64',
        media_type: img.mimeType,
        data: img.data,
      },
    };
  }
  return {
    type: 'image',
    source: { type: 'url', url: img.url },
  };
}

// ---------------------------------------------------------------------------
// 1. Anthropic Messages Driver
// ---------------------------------------------------------------------------

export const anthropicMessagesDriver = {
  protocol: 'anthropic/messages',
  path: ANTHROPIC_MESSAGES_PATH,

  encodeRequest(req = {}) {
    const toolsInput = Array.isArray(req.tools) ? req.tools : [];
    const betas = [];

    const systemBlocks = [];
    if (typeof req.system === 'string' && req.system.length > 0) {
      systemBlocks.push({ type: 'text', text: req.system });
    } else if (Array.isArray(req.system)) {
      for (const item of req.system) {
        if (typeof item === 'string' && item.length > 0) {
          systemBlocks.push({ type: 'text', text: item });
        } else if (item?.type === 'text' && item.text) {
          systemBlocks.push({ type: 'text', text: item.text });
        }
      }
    }
    if (systemBlocks.length > 0) {
      const last = systemBlocks.length - 1;
      systemBlocks[last] = applyAnthropicCacheControl(systemBlocks[last]);
    }

    const messages = [];
    for (const msg of Array.isArray(req.messages) ? req.messages : []) {
      if (!msg) continue;
      if (msg.role === 'system') {
        const text = flattenSystemText(msg.content ?? msg.text ?? msg.parts);
        if (text) systemBlocks.push({ type: 'text', text });
        continue;
      }

      if (msg.role === 'tool') {
        const { text, images } = toolResultTextAndImages(msg.content ?? msg.parts);
        const resultContent = [
          ...(text ? [{ type: 'text', text }] : []),
          ...images.map((img) =>
            img.data
              ? { type: 'image', source: { type: 'base64', media_type: img.mimeType, data: img.data } }
              : { type: 'image', source: { type: 'url', url: img.url } },
          ),
        ];
        const block = {
          type: 'tool_result',
          tool_use_id: msg.toolCallId ?? msg.toolUseId ?? '',
          content: resultContent.length > 0 ? resultContent : text,
          ...(msg.isError ? { is_error: true } : {}),
        };
        const prev = messages[messages.length - 1];
        if (prev && prev.role === 'user' && Array.isArray(prev.content)) {
          prev.content.push(block);
        } else {
          messages.push({ role: 'user', content: [block] });
        }
        continue;
      }

      const blocks = [];
      if (msg.role === 'assistant') {
        const replay = extractReplayState(msg);
        const reasoningSignature = msg.reasoningSignature ?? replay?.reasoningSignature;
        const redactedThinking = msg.redactedThinking ?? replay?.redactedThinking;
        if (typeof msg.reasoning === 'string' && msg.reasoning.length > 0) {
          blocks.push({
            type: 'thinking',
            thinking: msg.reasoning,
            ...(reasoningSignature ? { signature: reasoningSignature } : {}),
          });
        }
        if (typeof redactedThinking === 'string' && redactedThinking) {
          blocks.push({ type: 'redacted_thinking', data: redactedThinking });
        } else if (Array.isArray(redactedThinking)) {
          for (const data of redactedThinking) {
            if (typeof data === 'string' && data) blocks.push({ type: 'redacted_thinking', data });
          }
        }
      }

      for (const rawBlock of contentBlocksOf(msg)) {
        if (!rawBlock) continue;
        if (rawBlock.type === 'text') {
          if (rawBlock.text !== undefined && rawBlock.text !== '') {
            blocks.push({ type: 'text', text: rawBlock.text });
          }
        } else if (rawBlock.type === 'thinking') {
          blocks.push({
            type: 'thinking',
            thinking: rawBlock.thinking ?? rawBlock.text ?? '',
            ...(rawBlock.signature ? { signature: rawBlock.signature } : {}),
          });
        } else if (rawBlock.type === 'redacted_thinking') {
          blocks.push({ type: 'redacted_thinking', data: rawBlock.data ?? '' });
        } else if (rawBlock.type === 'image' || rawBlock.type === 'image_url') {
          const img = convertToAnthropicImage(rawBlock);
          if (img) blocks.push(img);
        } else if (rawBlock.type === 'tool_use' || rawBlock.type === 'tool_call') {
          blocks.push({
            type: 'tool_use',
            id: rawBlock.id ?? '',
            name: rawBlock.name ?? '',
            input: parseArgsObject(rawBlock.input ?? rawBlock.arguments),
          });
        } else if (rawBlock.type === 'tool_result') {
          const { text, images } = toolResultTextAndImages(rawBlock.content);
          const resultContent = [
            ...(text ? [{ type: 'text', text }] : []),
            ...images.map((img) =>
              img.data
                ? { type: 'image', source: { type: 'base64', media_type: img.mimeType, data: img.data } }
                : { type: 'image', source: { type: 'url', url: img.url } },
            ),
          ];
          blocks.push({
            type: 'tool_result',
            tool_use_id: rawBlock.toolUseId ?? rawBlock.toolCallId ?? rawBlock.tool_use_id ?? rawBlock.id ?? '',
            content: resultContent.length > 0 ? resultContent : text,
            ...(rawBlock.isError || rawBlock.is_error ? { is_error: true } : {}),
          });
        }
      }

      if (msg.role === 'assistant' && Array.isArray(msg.toolCalls)) {
        for (const tc of msg.toolCalls) {
          blocks.push({
            type: 'tool_use',
            id: tc.id ?? '',
            name: tc.name ?? '',
            input: parseArgsObject(tc.arguments ?? tc.input),
          });
        }
      }

      if (blocks.length > 0) {
        const role = msg.role === 'assistant' ? 'assistant' : 'user';
        const prev = messages[messages.length - 1];
        if (prev && prev.role === role && Array.isArray(prev.content)) {
          prev.content.push(...blocks);
        } else {
          messages.push({ role, content: blocks });
        }
      }
    }

    // Re-apply cache_control only on the final system block if system messages were appended
    if (systemBlocks.length > 0) {
      for (let i = 0; i < systemBlocks.length; i += 1) {
        if (systemBlocks[i].cache_control) {
          const copy = { ...systemBlocks[i] };
          delete copy.cache_control;
          systemBlocks[i] = copy;
        }
      }
      systemBlocks[systemBlocks.length - 1] = applyAnthropicCacheControl(
        systemBlocks[systemBlocks.length - 1],
      );
    }

    // Ephemeral cache breakpoints on up to the last 2 user turns (tail eligible block)
    let cachedUserTurns = 0;
    for (let i = messages.length - 1; i >= 0 && cachedUserTurns < 2; i -= 1) {
      const msg = messages[i];
      if (msg.role !== 'user' || !Array.isArray(msg.content)) continue;
      for (let j = msg.content.length - 1; j >= 0; j -= 1) {
        if (isAnthropicEligibleBlock(msg.content[j])) {
          msg.content[j] = applyAnthropicCacheControl(msg.content[j]);
          cachedUserTurns += 1;
          break;
        }
      }
    }

    const tools = toolsInput.map((tool, index) => {
      const built = {
        name: tool.name,
        ...(tool.description ? { description: tool.description } : {}),
        input_schema: tool.inputSchema ?? tool.parameters ?? { type: 'object', properties: {} },
      };
      return index === toolsInput.length - 1 ? applyAnthropicCacheControl(built) : built;
    });

    const body = modelDefaults(req.modelParams, ANTHROPIC_PROTECTED_KEYS);
    body.model = req.model;
    body.stream = true;
    body.max_tokens = resolveMaxOutputTokens(req);
    if (systemBlocks.length > 0) body.system = systemBlocks;
    body.messages = messages;
    if (tools.length > 0) body.tools = tools;

    const effort = req.reasoningEffort;
    if (req.isReasoning || Boolean(effort)) {
      if (effort === 'none') {
        body.thinking = { type: 'disabled' };
      } else {
        body.thinking = { type: 'adaptive', display: 'summarized' };
        betas.push('interleaved-thinking-2025-05-14');
        if (effort) {
          body.output_config = { effort: effort === 'minimal' ? 'low' : effort };
          // 千问办公企业 VPC 网关白名单校验 anthropic-beta，拒收 effort-2025-11-24（HTTP 400）；body.output_config 已被放行。
        }
      }
    }

    if (CLAUDE_MODEL_RE.test(String(req.model ?? '')) && toolsInput.length > 0) {
      betas.push('fine-grained-tool-streaming-2025-05-14');
    }

    if (body.thinking?.type === 'adaptive') {
      delete body.temperature;
    } else if (typeof req.temperature === 'number' && Number.isFinite(req.temperature)) {
      body.temperature = req.temperature;
    }
    if (typeof req.topP === 'number') body.top_p = req.topP;
    if (Array.isArray(req.stop) && req.stop.length > 0) body.stop_sequences = [...req.stop];

    const headers = {
      'anthropic-version': ANTHROPIC_VERSION,
      ...(betas.length > 0 ? { 'anthropic-beta': betas.join(',') } : {}),
    };

    return { path: ANTHROPIC_MESSAGES_PATH, headers, body };
  },

  createStreamParser() {
    const blocks = new Map();
    const usage = {};
    let stopReason = null;
    let done = false;

    return {
      push(frame) {
        const { event, data } = unpackFrame(frame);
        if (!data || data === '[DONE]') return [];
        const payload = safeJsonParse(data);
        if (!payload || typeof payload !== 'object') {
          if (event === 'error') {
            return [{ type: 'error', ...parseUpstreamErrorSafe(data) }];
          }
          return [];
        }

        const kind = payload.type ?? event;
        if (kind === 'ping') return [];

        if (kind === 'error' || payload.error) {
          return [{ type: 'error', ...parseUpstreamErrorSafe(payload) }];
        }

        if (kind === 'message_start') {
          const u = payload.message?.usage;
          if (u && typeof u === 'object') {
            const vInput = optionalNonNegativeInt(u.input_tokens);
            const vCacheRead = optionalNonNegativeInt(u.cache_read_input_tokens);
            const vCacheWrite = optionalNonNegativeInt(u.cache_creation_input_tokens);
            const vOutput = optionalNonNegativeInt(u.output_tokens);
            if (vInput !== undefined) usage.inputTokens = vInput;
            if (vCacheRead !== undefined) usage.cacheReadTokens = vCacheRead;
            if (vCacheWrite !== undefined) usage.cacheWriteTokens = vCacheWrite;
            if (vOutput !== undefined) usage.outputTokens = vOutput;
          }
          return [];
        }

        if (kind === 'content_block_start') {
          const idx = payload.index ?? 0;
          const cb = payload.content_block ?? {};
          if (cb.type === 'redacted_thinking') {
            blocks.set(idx, { type: 'redacted_thinking' });
            return [{ type: 'redacted_thinking', data: cb.data ?? '', index: idx }];
          }
          if (cb.type === 'thinking') {
            blocks.set(idx, { type: 'thinking', signature: cb.signature ?? '' });
            const out = [];
            if (cb.thinking) out.push({ type: 'thinking', text: cb.thinking, signature: cb.signature });
            return out;
          }
          if (cb.type === 'tool_use') {
            const state = { type: 'tool_use', id: cb.id ?? '', name: cb.name ?? '', argsJson: '' };
            blocks.set(idx, state);
            return [{ type: 'tool_call_start', id: state.id, name: state.name, index: idx }];
          }
          if (cb.type === 'text') {
            blocks.set(idx, { type: 'text' });
            return cb.text ? [{ type: 'text', text: cb.text }] : [];
          }
          return [];
        }

        if (kind === 'content_block_delta') {
          const idx = payload.index ?? 0;
          const delta = payload.delta ?? {};
          const state = blocks.get(idx);
          if (delta.type === 'text_delta') {
            return delta.text ? [{ type: 'text', text: delta.text }] : [];
          }
          if (delta.type === 'thinking_delta') {
            return delta.thinking ? [{ type: 'thinking', text: delta.thinking }] : [];
          }
          if (delta.type === 'signature_delta') {
            if (state && state.type === 'thinking') {
              state.signature = (state.signature ?? '') + (delta.signature ?? '');
            }
            return delta.signature
              ? [{ type: 'thinking_signature', signature: delta.signature, index: idx }]
              : [];
          }
          if (delta.type === 'input_json_delta') {
            if (state && state.type === 'tool_use') {
              state.argsJson += delta.partial_json ?? '';
            }
            return [
              {
                type: 'tool_call_delta',
                id: state?.id ?? '',
                index: idx,
                argumentsDelta: delta.partial_json ?? '',
              },
            ];
          }
          return [];
        }

        if (kind === 'content_block_stop') {
          const idx = payload.index ?? 0;
          const state = blocks.get(idx);
          blocks.delete(idx);
          if (state?.type === 'tool_use') {
            return [
              {
                type: 'tool_call_end',
                id: state.id,
                name: state.name,
                arguments: state.argsJson ? safeJsonParse(state.argsJson) ?? state.argsJson : {},
                index: idx,
              },
            ];
          }
          return [];
        }

        if (kind === 'message_delta') {
          if (payload.delta?.stop_reason) stopReason = payload.delta.stop_reason;
          const u = payload.usage;
          if (u && typeof u === 'object') {
            const vInput = optionalNonNegativeInt(u.input_tokens);
            const vOutput = optionalNonNegativeInt(u.output_tokens);
            const vCacheRead = optionalNonNegativeInt(u.cache_read_input_tokens);
            const vCacheWrite = optionalNonNegativeInt(u.cache_creation_input_tokens);
            if (vInput !== undefined) usage.inputTokens = vInput;
            if (vOutput !== undefined) usage.outputTokens = vOutput;
            if (vCacheRead !== undefined) usage.cacheReadTokens = vCacheRead;
            if (vCacheWrite !== undefined) usage.cacheWriteTokens = vCacheWrite;
          }
          return [];
        }

        if (kind === 'message_stop') {
          done = true;
          const out = [];
          const snap = buildUsagePayload(usage);
          if (snap !== null) out.push({ type: 'usage', usage: snap });
          out.push({ type: 'stop', reason: stopReason ?? 'end_turn' });
          return out;
        }

        return [];
      },

      flush() {
        const out = [];
        for (const [idx, state] of blocks.entries()) {
          if (state?.type === 'tool_use') {
            out.push({
              type: 'tool_call_end',
              id: state.id,
              name: state.name,
              arguments: state.argsJson ? safeJsonParse(state.argsJson) ?? state.argsJson : {},
              index: idx,
            });
          }
        }
        blocks.clear();
        return out;
      },

      isDone() {
        return done;
      },
    };
  },
};

// ---------------------------------------------------------------------------
// 2. OpenAI Chat Completions Driver
// ---------------------------------------------------------------------------

export const openAiChatDriver = {
  protocol: 'openai/chat-completions',
  path: OPENAI_CHAT_COMPLETIONS_PATH,

  encodeRequest(req = {}) {
    const headers = {};
    const messages = [];

    const sysText = flattenSystemText(req.system);
    if (sysText) messages.push({ role: 'system', content: sysText });

    let pendingToolImages = [];
    function flushPendingToolImages() {
      if (pendingToolImages.length === 0) return;
      messages.push({
        role: 'user',
        content: pendingToolImages.map((img) => ({
          type: 'image_url',
          image_url: { url: img.data ? `data:${img.mimeType};base64,${img.data}` : img.url },
        })),
      });
      pendingToolImages = [];
    }

    for (const msg of Array.isArray(req.messages) ? req.messages : []) {
      if (!msg) continue;

      if (msg.role === 'tool') {
        const { text, images } = toolResultTextAndImages(msg.content ?? msg.parts);
        messages.push({
          role: 'tool',
          tool_call_id: msg.toolCallId ?? msg.toolUseId ?? '',
          content: text,
        });
        pendingToolImages.push(...images);
        continue;
      }

      if (msg.role === 'user') {
        const rawBlocks = contentBlocksOf(msg);
        const toolResults = rawBlocks.filter((b) => b?.type === 'tool_result');
        const otherBlocks = rawBlocks.filter((b) => b?.type !== 'tool_result');
        if (toolResults.length > 0) {
          for (const tr of toolResults) {
            const { text, images } = toolResultTextAndImages(tr.content);
            messages.push({
              role: 'tool',
              tool_call_id: tr.toolUseId ?? tr.toolCallId ?? tr.tool_use_id ?? tr.id ?? '',
              content: text,
            });
            pendingToolImages.push(...images);
          }
          if (otherBlocks.length === 0) continue;
        }
        flushPendingToolImages();

        if (typeof msg.content === 'string') {
          messages.push({ role: 'user', content: msg.content });
          continue;
        }
        const parts = [];
        for (const block of otherBlocks) {
          if (block?.type === 'text') {
            parts.push({ type: 'text', text: block.text ?? '' });
          } else {
            const img = normalizeImageBlock(block);
            if (img) {
              parts.push({
                type: 'image_url',
                image_url: { url: img.data ? `data:${img.mimeType};base64,${img.data}` : img.url },
              });
            }
          }
        }
        if (parts.length > 0) {
          messages.push({
            role: 'user',
            content: parts.every((p) => p.type === 'text')
              ? parts.map((p) => p.text).join('\n')
              : parts,
          });
        }
        continue;
      }

      flushPendingToolImages();

      if (msg.role === 'system') {
        const text = flattenSystemText(msg.content ?? msg.text ?? msg.parts);
        if (text) messages.push({ role: 'system', content: text });
        continue;
      }

      if (msg.role === 'assistant') {
        const textParts = [];
        const reasoningParts = [];
        const toolCalls = [];

        if (typeof msg.reasoning === 'string' && msg.reasoning) {
          reasoningParts.push(msg.reasoning);
        }

        for (const block of contentBlocksOf(msg)) {
          if (block?.type === 'text') {
            if (block.text) textParts.push(block.text);
          } else if (block?.type === 'thinking') {
            if (block.thinking ?? block.text) reasoningParts.push(block.thinking ?? block.text);
          } else if (block?.type === 'tool_use' || block?.type === 'tool_call') {
            toolCalls.push({
              id: block.id ?? '',
              type: 'function',
              function: {
                name: block.name ?? '',
                arguments: stringifyArgs(block.input ?? block.arguments),
              },
            });
          }
        }

        if (Array.isArray(msg.toolCalls)) {
          for (const tc of msg.toolCalls) {
            toolCalls.push({
              id: tc.id ?? '',
              type: 'function',
              function: {
                name: tc.name ?? '',
                arguments: stringifyArgs(tc.arguments ?? tc.input),
              },
            });
          }
        }

        const outMsg = {
          role: 'assistant',
          content: textParts.length > 0 ? textParts.join('') : toolCalls.length > 0 ? null : '',
          ...(reasoningParts.length > 0 ? { reasoning_content: reasoningParts.join('') } : {}),
          ...(toolCalls.length > 0 ? { tool_calls: toolCalls } : {}),
        };
        messages.push(outMsg);
      }
    }

    flushPendingToolImages();

    const tools = (Array.isArray(req.tools) ? req.tools : []).map((tool) => ({
      type: 'function',
      function: {
        name: tool.name,
        ...(tool.description ? { description: tool.description } : {}),
        parameters: tool.parameters ?? tool.inputSchema ?? { type: 'object', properties: {} },
      },
    }));

    const promptCacheKey = req.promptCacheKey ?? req.sessionId;
    const body = modelDefaults(req.modelParams, OPENAI_CHAT_PROTECTED_KEYS);
    body.model = req.model;
    body.stream = true;
    body.stream_options = { include_usage: true };
    const maxTokens =
      resolveOptionalMaxOutputTokens(req) ??
      positiveInt(req.modelParams?.max_tokens) ??
      positiveInt(req.modelParams?.max_output_tokens) ??
      positiveInt(req.modelParams?.maxOutputTokens);
    if (maxTokens !== undefined) body.max_tokens = maxTokens;
    body.messages = messages;
    if (promptCacheKey) body.prompt_cache_key = promptCacheKey;
    if (req.reasoningEffort) body.reasoning_effort = req.reasoningEffort;
    if (tools.length > 0) body.tools = tools;
    if (typeof req.temperature === 'number') body.temperature = req.temperature;
    if (typeof req.topP === 'number') body.top_p = req.topP;
    if (Array.isArray(req.stop) && req.stop.length > 0) body.stop = [...req.stop];

    return { path: OPENAI_CHAT_COMPLETIONS_PATH, headers, body };
  },

  createStreamParser() {
    const toolCalls = new Map();
    let flushedTools = false;

    function drainTools() {
      if (flushedTools || toolCalls.size === 0) return [];
      flushedTools = true;
      const out = [];
      for (const [idx, tc] of toolCalls.entries()) {
        out.push({
          type: 'tool_call_end',
          id: tc.id,
          name: tc.name,
          arguments: tc.args ? safeJsonParse(tc.args) ?? tc.args : {},
          index: idx,
        });
      }
      toolCalls.clear();
      return out;
    }

    return {
      push(frame) {
        const { event, data } = unpackFrame(frame);
        if (!data || data === '[DONE]') return [];
        const payload = safeJsonParse(data);
        if (!payload || typeof payload !== 'object') {
          if (event === 'error') return [{ type: 'error', ...parseUpstreamErrorSafe(data) }];
          return [];
        }
        if (event === 'error' || payload.error) {
          return [{ type: 'error', ...parseUpstreamErrorSafe(payload) }];
        }

        const out = [];
        const choice = Array.isArray(payload.choices) ? payload.choices[0] : null;
        const delta = choice?.delta;

        if (delta && typeof delta === 'object') {
          const reasoning = delta.reasoning_content ?? delta.reasoning;
          if (typeof reasoning === 'string' && reasoning.length > 0) {
            out.push({ type: 'thinking', text: reasoning });
          }
          if (typeof delta.content === 'string' && delta.content.length > 0) {
            out.push({ type: 'text', text: delta.content });
          }
          if (Array.isArray(delta.tool_calls)) {
            for (const item of delta.tool_calls) {
              const idx = item.index ?? 0;
              let state = toolCalls.get(idx);
              if (!state) {
                state = { id: item.id ?? '', name: item.function?.name ?? '', args: '' };
                toolCalls.set(idx, state);
                out.push({
                  type: 'tool_call_start',
                  id: state.id,
                  name: state.name,
                  index: idx,
                });
              } else {
                if (item.id && !state.id) state.id = item.id;
                if (item.function?.name && !state.name) state.name = item.function.name;
              }
              const argDelta = item.function?.arguments ?? '';
              if (argDelta) {
                state.args += argDelta;
                out.push({
                  type: 'tool_call_delta',
                  id: state.id,
                  index: idx,
                  argumentsDelta: argDelta,
                });
              }
            }
          }
        }

        if (choice?.finish_reason) {
          out.push(...drainTools());
          const mapped =
            choice.finish_reason === 'tool_calls'
              ? 'tool_use'
              : choice.finish_reason === 'length'
                ? 'max_tokens'
                : choice.finish_reason === 'content_filter'
                  ? 'content_filter'
                  : 'end_turn';
          out.push({ type: 'stop', reason: mapped });
        }

        if (payload.usage && typeof payload.usage === 'object') {
          const u = payload.usage;
          const totalInput = optionalNonNegativeInt(u.prompt_tokens);
          const cacheRead = optionalNonNegativeInt(
            u.prompt_tokens_details?.cached_tokens ?? u.prompt_cache_hit_tokens,
          );
          const cacheWrite = optionalNonNegativeInt(
            u.prompt_tokens_details?.cache_write_tokens ?? u.prompt_cache_write_tokens,
          );
          const inputTokens =
            totalInput !== undefined ? Math.max(0, totalInput - (cacheRead ?? 0)) : undefined;
          const outputTokens = optionalNonNegativeInt(u.completion_tokens);
          const reasoningTokens = optionalNonNegativeInt(
            u.completion_tokens_details?.reasoning_tokens,
          );
          const explicitTotal = optionalNonNegativeInt(u.total_tokens);
          const built = buildUsagePayload({
            inputTokens,
            outputTokens,
            cacheReadTokens: cacheRead,
            cacheWriteTokens: cacheWrite,
            reasoningTokens,
            explicitTotal,
          });
          if (built !== null) out.push({ type: 'usage', usage: built });
        }

        return out;
      },

      flush() {
        return drainTools();
      },

      isDone() {
        return false;
      },
    };
  },
};

// ---------------------------------------------------------------------------
// 3. OpenAI Responses Driver
// ---------------------------------------------------------------------------

function resolveResponsesReasoningFlags(req) {
  let statelessReasoningSummary = Boolean(
    req.statelessReasoningSummary ?? req.modelMeta?.statelessReasoningSummary,
  );
  let responsesReasoningText = Boolean(
    req.responsesReasoningText ?? req.modelMeta?.responsesReasoningText,
  );
  if (statelessReasoningSummary && responsesReasoningText) {
    responsesReasoningText = false;
  }
  return { statelessReasoningSummary, responsesReasoningText };
}

export const openAiResponsesDriver = {
  protocol: 'openai/responses',
  path: OPENAI_RESPONSES_PATH,

  encodeRequest(req = {}) {
    const headers = {};
    const { statelessReasoningSummary, responsesReasoningText } = resolveResponsesReasoningFlags(req);

    const systemTexts = [];
    const reqSys = flattenSystemText(req.system);
    if (reqSys) systemTexts.push(reqSys);
    const input = [];

    for (const msg of Array.isArray(req.messages) ? req.messages : []) {
      if (!msg) continue;
      if (msg.role === 'system') {
        const text = flattenSystemText(msg.content ?? msg.text ?? msg.parts);
        if (text) systemTexts.push(text);
        continue;
      }
      if (msg.role === 'tool') {
        const { text, images } = toolResultTextAndImages(msg.content ?? msg.parts);
        input.push({
          type: 'function_call_output',
          call_id: msg.toolCallId ?? msg.toolUseId ?? '',
          output: text,
        });
        if (images.length > 0) {
          input.push({
            role: 'user',
            content: images.map((img) => ({
              type: 'input_image',
              image_url: img.data ? `data:${img.mimeType};base64,${img.data}` : img.url,
            })),
          });
        }
        continue;
      }

      if (msg.role === 'user') {
        const content = [];
        for (const block of contentBlocksOf(msg)) {
          if (block?.type === 'text') {
            content.push({ type: 'input_text', text: block.text ?? '' });
          } else if (block?.type === 'tool_result') {
            const { text, images } = toolResultTextAndImages(block.content);
            input.push({
              type: 'function_call_output',
              call_id: block.toolUseId ?? block.toolCallId ?? block.id ?? '',
              output: text,
            });
            for (const img of images) {
              content.push({
                type: 'input_image',
                image_url: img.data ? `data:${img.mimeType};base64,${img.data}` : img.url,
              });
            }
          } else {
            const img = normalizeImageBlock(block);
            if (img) {
              content.push({
                type: 'input_image',
                image_url: img.data ? `data:${img.mimeType};base64,${img.data}` : img.url,
              });
            }
          }
        }
        if (content.length > 0) input.push({ role: 'user', content });
        continue;
      }

      if (msg.role === 'assistant') {
        const replay = extractReplayState(msg);
        const reasoningItem = msg.reasoningItem ?? replay?.reasoningItem;
        const reasoningSignature =
          msg.reasoningSignature ?? replay?.reasoningSignature ?? replay?.encryptedContent;
        if (!statelessReasoningSummary) {
          if (reasoningItem && typeof reasoningItem === 'object') {
            input.push({ ...reasoningItem });
          } else if (msg.reasoning || reasoningSignature) {
            if (responsesReasoningText) {
              input.push({
                type: 'reasoning',
                content: msg.reasoning ? [{ type: 'reasoning_text', text: msg.reasoning }] : [],
                ...(reasoningSignature ? { encrypted_content: reasoningSignature } : {}),
              });
            } else {
              input.push({
                type: 'reasoning',
                summary: msg.reasoning ? [{ type: 'summary_text', text: msg.reasoning }] : [],
                ...(reasoningSignature ? { encrypted_content: reasoningSignature } : {}),
              });
            }
          }
        }

        const textParts = [];
        const callItems = [];

        for (const block of contentBlocksOf(msg)) {
          if (block?.type === 'text') {
            if (block.text) textParts.push({ type: 'output_text', text: block.text });
          } else if (block?.type === 'thinking' && !statelessReasoningSummary) {
            const text = block.thinking ?? block.text ?? '';
            const encrypted = block.encryptedContent ?? block.signature;
            if (responsesReasoningText) {
              input.push({
                type: 'reasoning',
                content: text ? [{ type: 'reasoning_text', text }] : [],
                ...(encrypted ? { encrypted_content: encrypted } : {}),
              });
            } else {
              input.push({
                type: 'reasoning',
                summary: text ? [{ type: 'summary_text', text }] : [],
                ...(encrypted ? { encrypted_content: encrypted } : {}),
              });
            }
          } else if (block?.type === 'tool_use' || block?.type === 'tool_call') {
            callItems.push({
              type: 'function_call',
              call_id: block.id ?? '',
              name: block.name ?? '',
              arguments: stringifyArgs(block.input ?? block.arguments),
            });
          }
        }

        if (Array.isArray(msg.toolCalls)) {
          for (const tc of msg.toolCalls) {
            callItems.push({
              type: 'function_call',
              call_id: tc.id ?? '',
              name: tc.name ?? '',
              arguments: stringifyArgs(tc.arguments ?? tc.input),
            });
          }
        }

        if (textParts.length > 0) {
          input.push({ role: 'assistant', content: textParts });
        }
        input.push(...callItems);
      }
    }

    const tools = (Array.isArray(req.tools) ? req.tools : []).map((tool) => ({
      type: 'function',
      name: tool.name,
      ...(tool.description ? { description: tool.description } : {}),
      parameters: tool.parameters ?? tool.inputSchema ?? { type: 'object', properties: {} },
    }));

    const instructions = systemTexts.filter(Boolean).join('\n\n');
    const promptCacheKey = req.promptCacheKey ?? req.sessionId;
    const body = modelDefaults(req.modelParams, OPENAI_RESPONSES_PROTECTED_KEYS);
    body.model = req.model;
    body.store = false;
    body.stream = true;
    const maxOutputTokens =
      resolveOptionalMaxOutputTokens(req) ??
      positiveInt(req.modelParams?.max_output_tokens) ??
      positiveInt(req.modelParams?.max_tokens) ??
      positiveInt(req.modelParams?.maxOutputTokens);
    if (maxOutputTokens !== undefined) body.max_output_tokens = maxOutputTokens;
    if (instructions) body.instructions = instructions;
    body.input = input;
    if (promptCacheKey) body.prompt_cache_key = promptCacheKey;
    if (tools.length > 0) body.tools = tools;
    if (typeof req.temperature === 'number') body.temperature = req.temperature;
    if (typeof req.topP === 'number') body.top_p = req.topP;

    if (req.reasoningEffort) {
      if (req.reasoningEffort === 'none') {
        body.reasoning = { effort: 'none' };
      } else if (responsesReasoningText || statelessReasoningSummary) {
        body.reasoning = { effort: req.reasoningEffort };
      } else {
        body.reasoning = { effort: req.reasoningEffort, summary: 'auto' };
        appendEncryptedContentInclude(body);
      }
    } else if (
      !statelessReasoningSummary &&
      !responsesReasoningText &&
      (req.isReasoning || req.modelMeta?.isReasoning)
    ) {
      appendEncryptedContentInclude(body);
    }

    return { path: OPENAI_RESPONSES_PATH, headers, body };
  },

  createStreamParser(opts = {}) {
    const statelessReasoningSummary = Boolean(opts.statelessReasoningSummary);
    const responsesReasoningText =
      statelessReasoningSummary ? false : Boolean(opts.responsesReasoningText);
    const calls = new Map();
    let sawToolCall = false;
    let done = false;

    return {
      push(frame) {
        const { event, data } = unpackFrame(frame);
        if (!data || data === '[DONE]') return [];
        const payload = safeJsonParse(data);
        if (!payload || typeof payload !== 'object') {
          if (event === 'error') return [{ type: 'error', ...parseUpstreamErrorSafe(data) }];
          return [];
        }

        const kind = payload.type ?? event;
        if (kind === 'error' || payload.error) {
          return [{ type: 'error', ...parseUpstreamErrorSafe(payload) }];
        }

        if (kind === 'response.output_text.delta') {
          return payload.delta ? [{ type: 'text', text: payload.delta }] : [];
        }

        if (kind === 'response.reasoning_summary_text.delta') {
          if (responsesReasoningText) return [];
          return payload.delta
            ? [
                {
                  type: 'thinking',
                  text: payload.delta,
                  ...(statelessReasoningSummary ? { statelessSummary: true } : {}),
                },
              ]
            : [];
        }

        if (kind === 'response.reasoning_text.delta') {
          return payload.delta ? [{ type: 'thinking', text: payload.delta }] : [];
        }

        if (kind === 'response.output_item.added') {
          const item = payload.item ?? {};
          const idx = payload.output_index ?? 0;
          if (item.type === 'function_call') {
            sawToolCall = true;
            const callId = item.call_id ?? item.id ?? '';
            calls.set(idx, { id: callId, itemId: item.id ?? callId, name: item.name ?? '', args: '' });
            return [{ type: 'tool_call_start', id: callId, name: item.name ?? '', index: idx }];
          }
          return [];
        }

        if (kind === 'response.function_call_arguments.delta') {
          const idx = payload.output_index ?? 0;
          const state = calls.get(idx);
          const argDelta = payload.delta ?? '';
          if (state) state.args += argDelta;
          return [
            {
              type: 'tool_call_delta',
              id: state?.id ?? payload.item_id ?? '',
              index: idx,
              argumentsDelta: argDelta,
            },
          ];
        }

        if (kind === 'response.output_item.done') {
          const item = payload.item ?? {};
          const idx = payload.output_index ?? 0;
          if (item.type === 'function_call') {
            sawToolCall = true;
            const state = calls.get(idx);
            const rawArgs = item.arguments ?? state?.args ?? '';
            calls.delete(idx);
            return [
              {
                type: 'tool_call_end',
                id: item.call_id ?? state?.id ?? item.id ?? '',
                name: item.name ?? state?.name ?? '',
                arguments: rawArgs ? safeJsonParse(rawArgs) ?? rawArgs : {},
                index: idx,
              },
            ];
          }
          if (item.type === 'reasoning' && !statelessReasoningSummary) {
            if (item.encrypted_content) {
              return [
                {
                  type: 'thinking_signature',
                  signature: item.encrypted_content,
                  encryptedContent: item.encrypted_content,
                  itemId: item.id,
                  index: idx,
                },
              ];
            }
          }
          return [];
        }

        if (kind === 'response.failed') {
          done = true;
          return [{ type: 'error', ...parseUpstreamErrorSafe(payload.response?.error ?? payload) }];
        }

        if (kind === 'response.completed' || kind === 'response.incomplete') {
          done = true;
          const out = [];
          const u = payload.response?.usage;
          if (u && typeof u === 'object') {
            const totalInput = optionalNonNegativeInt(u.input_tokens);
            const cacheRead = optionalNonNegativeInt(u.input_tokens_details?.cached_tokens);
            const cacheWrite = optionalNonNegativeInt(u.input_tokens_details?.cache_write_tokens);
            const inputTokens =
              totalInput !== undefined ? Math.max(0, totalInput - (cacheRead ?? 0)) : undefined;
            const outputTokens = optionalNonNegativeInt(u.output_tokens);
            const reasoningTokens = optionalNonNegativeInt(
              u.output_tokens_details?.reasoning_tokens,
            );
            const explicitTotal = optionalNonNegativeInt(u.total_tokens);
            const built = buildUsagePayload({
              inputTokens,
              outputTokens,
              cacheReadTokens: cacheRead,
              cacheWriteTokens: cacheWrite,
              reasoningTokens,
              explicitTotal,
            });
            if (built !== null) out.push({ type: 'usage', usage: built });
          }
          const stopReason =
            kind === 'response.incomplete'
              ? payload.response?.incomplete_details?.reason === 'content_filter'
                ? 'content_filter'
                : 'max_tokens'
              : sawToolCall
                ? 'tool_use'
                : 'end_turn';
          out.push({ type: 'stop', reason: stopReason });
          return out;
        }

        return [];
      },

      flush() {
        const out = [];
        for (const [idx, state] of calls.entries()) {
          out.push({
            type: 'tool_call_end',
            id: state.id,
            name: state.name,
            arguments: state.args ? safeJsonParse(state.args) ?? state.args : {},
            index: idx,
          });
        }
        calls.clear();
        return out;
      },

      isDone() {
        return done;
      },
    };
  },
};

// ---------------------------------------------------------------------------
// 4. Gemini GenerateContent Driver
// ---------------------------------------------------------------------------

function buildGeminiThinkingConfig(model, effort) {
  if (!effort) return null;
  if (GEMINI_25_RE.test(String(model ?? ''))) {
    const budgetMap = {
      none: 0,
      minimal: 1024,
      low: 2048,
      medium: 8192,
      high: 16384,
      xhigh: 24576,
      max: 24576,
    };
    const thinkingBudget = budgetMap[effort] ?? 8192;
    return { thinkingBudget, includeThoughts: thinkingBudget > 0 };
  }

  // Gemini 3+ uses thinkingLevel
  if (effort === 'none') {
    return { thinkingLevel: 'minimal', includeThoughts: false };
  }
  const levelMap = {
    minimal: 'minimal',
    low: 'low',
    medium: 'medium',
    high: 'high',
    xhigh: 'high',
    max: 'high',
  };
  return { thinkingLevel: levelMap[effort] ?? 'medium', includeThoughts: true };
}

export const geminiGenerateContentDriver = {
  protocol: 'gemini',
  path: GEMINI_CONTENTS_PATH,

  encodeRequest(req = {}) {
    const headers = {};
    const contents = [];

    const systemTexts = [];
    const reqSys = flattenSystemText(req.system);
    if (reqSys) systemTexts.push(reqSys);

    for (const msg of Array.isArray(req.messages) ? req.messages : []) {
      if (!msg) continue;
      if (msg.role === 'system') {
        const text = flattenSystemText(msg.content ?? msg.text ?? msg.parts);
        if (text) systemTexts.push(text);
        continue;
      }

      if (msg.role === 'tool') {
        const { text, images } = toolResultTextAndImages(msg.content ?? msg.parts);
        const parsedResp = safeJsonParse(text);
        const parts = [
          {
            functionResponse: {
              name: msg.toolName ?? msg.name ?? msg.toolCallId ?? 'tool',
              response:
                parsedResp && typeof parsedResp === 'object' && !Array.isArray(parsedResp)
                  ? parsedResp
                  : { output: text },
            },
          },
          ...images
            .filter((img) => img.data)
            .map((img) => ({ inlineData: { mimeType: img.mimeType, data: img.data } })),
        ];
        const prev = contents[contents.length - 1];
        if (prev && prev.role === 'user' && Array.isArray(prev.parts)) {
          prev.parts.push(...parts);
        } else {
          contents.push({ role: 'user', parts });
        }
        continue;
      }

      const role = msg.role === 'assistant' ? 'model' : 'user';
      const parts = [];
      const replay = msg.role === 'assistant' ? extractReplayState(msg) : null;
      const reasoningSignature = msg.reasoningSignature ?? replay?.reasoningSignature;

      if (msg.role === 'assistant' && msg.reasoning) {
        parts.push({
          thought: true,
          text: msg.reasoning,
          ...(reasoningSignature ? { thoughtSignature: reasoningSignature } : {}),
        });
      }

      for (const block of contentBlocksOf(msg)) {
        if (!block) continue;
        if (block.type === 'text') {
          if (block.text !== undefined && block.text !== '') {
            parts.push({
              text: block.text,
              ...(block.thoughtSignature ? { thoughtSignature: block.thoughtSignature } : {}),
            });
          }
        } else if (block.type === 'thinking') {
          parts.push({
            thought: true,
            text: block.thinking ?? block.text ?? '',
            ...(block.thoughtSignature ?? block.signature
              ? { thoughtSignature: block.thoughtSignature ?? block.signature }
              : {}),
          });
        } else if (block.type === 'image' || block.type === 'image_url') {
          const img = normalizeImageBlock(block);
          if (img?.data) {
            parts.push({ inlineData: { mimeType: img.mimeType, data: img.data } });
          }
        } else if (block.type === 'tool_use' || block.type === 'tool_call') {
          parts.push({
            functionCall: {
              name: block.name ?? '',
              args: parseArgsObject(block.input ?? block.arguments),
            },
            ...(block.thoughtSignature ?? block.signature
              ? { thoughtSignature: block.thoughtSignature ?? block.signature }
              : {}),
          });
        } else if (block.type === 'tool_result') {
          const { text, images } = toolResultTextAndImages(block.content);
          const parsedResp = safeJsonParse(text);
          parts.push({
            functionResponse: {
              name: block.name ?? block.toolName ?? block.toolUseId ?? 'tool',
              response:
                parsedResp && typeof parsedResp === 'object' && !Array.isArray(parsedResp)
                  ? parsedResp
                  : { output: text },
            },
          });
          for (const img of images) {
            if (img.data) parts.push({ inlineData: { mimeType: img.mimeType, data: img.data } });
          }
        }
      }

      if (msg.role === 'assistant' && Array.isArray(msg.toolCalls)) {
        for (const tc of msg.toolCalls) {
          const thoughtSignature = tc.thoughtSignature ?? replay?.thoughtSignatures?.[tc.id];
          parts.push({
            functionCall: {
              name: tc.name ?? '',
              args: parseArgsObject(tc.arguments ?? tc.input),
            },
            ...(thoughtSignature ? { thoughtSignature } : {}),
          });
        }
      }

      if (parts.length > 0) {
        const prev = contents[contents.length - 1];
        if (prev && prev.role === role && Array.isArray(prev.parts)) {
          prev.parts.push(...parts);
        } else {
          contents.push({ role, parts });
        }
      }
    }

    const toolsInput = Array.isArray(req.tools) ? req.tools : [];
    const tools =
      toolsInput.length > 0
        ? [
            {
              functionDeclarations: toolsInput.map((tool) => {
                const parameters = convertJsonSchemaToGeminiOpenApiSchema(
                  tool.parameters ?? tool.inputSchema,
                  true,
                );
                return {
                  name: tool.name,
                  ...(tool.description ? { description: tool.description } : {}),
                  ...(parameters ? { parameters } : {}),
                };
              }),
            },
          ]
        : [];

    const thinkingConfig = buildGeminiThinkingConfig(req.model, req.reasoningEffort);
    const generationConfig = modelDefaults(
      req.modelParams && typeof req.modelParams === 'object' && !Array.isArray(req.modelParams)
        ? req.modelParams.generationConfig
        : undefined,
      GEMINI_PROTECTED_GEN_KEYS,
    );
    const maxOutputTokens =
      resolveOptionalMaxOutputTokens(req) ??
      positiveInt(req.modelParams?.max_output_tokens) ??
      positiveInt(req.modelParams?.maxOutputTokens) ??
      positiveInt(req.modelParams?.max_tokens) ??
      positiveInt(req.modelParams?.generationConfig?.maxOutputTokens) ??
      positiveInt(req.modelParams?.generationConfig?.max_output_tokens) ??
      positiveInt(req.modelParams?.generationConfig?.max_tokens);
    if (maxOutputTokens !== undefined) generationConfig.maxOutputTokens = maxOutputTokens;
    if (typeof req.temperature === 'number') generationConfig.temperature = req.temperature;
    if (typeof req.topP === 'number') generationConfig.topP = req.topP;
    if (Array.isArray(req.stop) && req.stop.length > 0) generationConfig.stopSequences = [...req.stop];
    if (thinkingConfig) generationConfig.thinkingConfig = thinkingConfig;

    const sysText = systemTexts.filter(Boolean).join('\n\n');
    const systemInstruction = sysText ? { parts: [{ text: sysText }] } : undefined;
    const body = modelDefaults(req.modelParams, GEMINI_PROTECTED_KEYS);
    body.model = req.model;
    body.stream = true;
    if (systemInstruction) body.systemInstruction = systemInstruction;
    body.contents = contents;
    if (tools.length > 0) body.tools = tools;
    if (Object.keys(generationConfig).length > 0) body.generationConfig = generationConfig;

    return { path: GEMINI_CONTENTS_PATH, headers, body };
  },

  createStreamParser() {
    let callCounter = 0;
    let sawFinish = false;
    let done = false;

    return {
      push(frame) {
        const { event, data } = unpackFrame(frame);
        if (!data || data === '[DONE]') return [];
        const payload = safeJsonParse(data);
        if (!payload || typeof payload !== 'object') {
          if (event === 'error') return [{ type: 'error', ...parseUpstreamErrorSafe(data) }];
          return [];
        }
        if (event === 'error' || payload.error) {
          return [{ type: 'error', ...parseUpstreamErrorSafe(payload) }];
        }

        const out = [];
        const candidate = Array.isArray(payload.candidates) ? payload.candidates[0] : null;
        const parts = Array.isArray(candidate?.content?.parts) ? candidate.content.parts : [];
        let sawToolCall = false;

        for (const part of parts) {
          if (!part || typeof part !== 'object') continue;
          if (part.thought === true) {
            out.push({
              type: 'thinking',
              text: part.text ?? '',
              ...(part.thoughtSignature ? { signature: part.thoughtSignature } : {}),
            });
          } else if (typeof part.text === 'string' && part.text.length > 0) {
            out.push({ type: 'text', text: part.text });
            if (part.thoughtSignature) {
              out.push({ type: 'thinking_signature', signature: part.thoughtSignature });
            }
          }
          if (part.functionCall && typeof part.functionCall === 'object') {
            sawToolCall = true;
            const idx = callCounter;
            callCounter += 1;
            const id = part.functionCall.id ?? `gemini_call_${idx}`;
            const name = part.functionCall.name ?? '';
            const args = part.functionCall.args ?? {};
            const thoughtSignature = part.thoughtSignature;
            out.push({
              type: 'tool_call_start',
              id,
              name,
              index: idx,
              ...(thoughtSignature ? { thoughtSignature } : {}),
            });
            out.push({
              type: 'tool_call_end',
              id,
              name,
              arguments: args,
              index: idx,
              ...(thoughtSignature ? { thoughtSignature } : {}),
            });
          }
        }

        if (payload.usageMetadata && typeof payload.usageMetadata === 'object') {
          const u = payload.usageMetadata;
          const promptTokens = optionalNonNegativeInt(u.promptTokenCount);
          const cacheRead = optionalNonNegativeInt(u.cachedContentTokenCount);
          const inputTokens =
            promptTokens !== undefined ? Math.max(0, promptTokens - (cacheRead ?? 0)) : undefined;
          const candidatesTokens = optionalNonNegativeInt(u.candidatesTokenCount);
          const reasoningTokens = optionalNonNegativeInt(u.thoughtsTokenCount);
          const outputTokens =
            candidatesTokens !== undefined
              ? candidatesTokens + (reasoningTokens ?? 0)
              : undefined;
          const explicitTotal = optionalNonNegativeInt(u.totalTokenCount);
          const built = buildUsagePayload({
            inputTokens,
            outputTokens,
            cacheReadTokens: cacheRead,
            reasoningTokens,
            explicitTotal,
          });
          if (built !== null) out.push({ type: 'usage', usage: built });
          if (sawFinish) done = true;
        }

        const finishReason = candidate?.finishReason;
        if (finishReason) {
          sawFinish = true;
          if (payload.usageMetadata && typeof payload.usageMetadata === 'object') {
            done = true;
          }
          if (finishReason === 'MALFORMED_FUNCTION_CALL') {
            out.push({
              type: 'error',
              code: 'MALFORMED_FUNCTION_CALL',
              message: 'Gemini model returned MALFORMED_FUNCTION_CALL',
              raw: finishReason,
            });
            out.push({ type: 'stop', reason: 'malformed_function_call' });
          } else if (finishReason === 'MAX_TOKENS') {
            out.push({ type: 'stop', reason: 'max_tokens' });
          } else if (
            finishReason === 'SAFETY' ||
            finishReason === 'RECITATION' ||
            finishReason === 'BLOCKLIST' ||
            finishReason === 'PROHIBITED_CONTENT' ||
            finishReason === 'SPII' ||
            finishReason === 'IMAGE_SAFETY' ||
            finishReason === 'IMAGE_PROHIBITED_CONTENT'
          ) {
            out.push({ type: 'stop', reason: 'content_filter' });
          } else if (finishReason === 'STOP') {
            out.push({ type: 'stop', reason: sawToolCall ? 'tool_use' : 'end_turn' });
          } else {
            out.push({ type: 'stop', reason: String(finishReason).toLowerCase() });
          }
        }

        return out;
      },

      flush() {
        return [];
      },

      isDone() {
        return done;
      },
    };
  },
};

const DRIVERS = Object.freeze({
  [anthropicMessagesDriver.protocol]: anthropicMessagesDriver,
  [openAiChatDriver.protocol]: openAiChatDriver,
  [openAiResponsesDriver.protocol]: openAiResponsesDriver,
  [geminiGenerateContentDriver.protocol]: geminiGenerateContentDriver,
});

export function driverForProtocol(protocol) {
  const driver = DRIVERS[protocol];
  if (!driver) {
    throw new QwenAuthError(ErrorCode.API_ERROR, `Unsupported MaaS protocol: ${String(protocol)}`);
  }
  return driver;
}
