/**
 * 原生 DSH LlmAdapter（兼容 DSH 0.2.2-rc.5 与 DSH 0.3.x）：
 * 按 `chat-modes-v2` 模型 format 直连 MaaS 四协议（Anthropic Messages / OpenAI Chat /
 * OpenAI Responses / Gemini），支持国内版 `.cn`（`qwenwork`）与国际版 `.ai`（`qwenwork-intl`）
 * 及企业专属/VPC 域名。
 *
 * @module dsh-qwen-connect/maas-adapter
 */

import { randomUUID } from 'node:crypto';
import {
  attributionHeaders,
  EMPTY_RESPONSE_CODE,
  fileHandleText,
  IMAGE_OFFLOAD_REQUIRED_CODE,
  LlmAdapter,
  LlmError,
  offloadedImageText,
  projectFilesToText,
  projectOffloadedImages,
  ProviderRequestId,
  ReasoningEffortId,
  requestImageHandleText,
  requiredImageOffload,
  resolveImageAttachmentAccess,
  resolveRetryPolicy,
  textOnlyImageText,
  ToolCallId,
} from '@deepseek-ai/dsh-llm';

import { siteIdOfProvider } from './sites.js';
import {
  describeModel,
  formatModelDisplayName,
  normalizeReasoningEffort,
  resolveModelBadge,
  resolveModelContextWindow,
  resolveModelModalities,
  resolveModelReasoningOptions,
  toDshInputModalities,
} from './maas-catalog.js';
import {
  deterministicTurnRequestId,
  deterministicWindowRequestId,
} from './maas-session.js';
import { createRequestPacer } from './pacing.js';
import { recordSample } from './perf.js';
import { trace } from './trace.js';
import {
  classifyUpstreamFailure,
  parseRetryAfterHeader,
  unwrapEnvelopedError,
} from './upstream-errors.js';
import { isQwenAuthError, ErrorCode, redactSecrets } from './errors.js';

export const DEFAULT_IMAGE_MAX_TOTAL_BYTES = 12 * 1024 * 1024;
export const DEFAULT_IMAGE_MAX_PER_IMAGE_BYTES = 4 * 1024 * 1024;
export const DEFAULT_IMAGE_MAX_COUNT = 10;
export const DEFAULT_IMAGE_MAX_DIMENSION = 8_000;
export const DEFAULT_IMAGE_PIXEL_BUDGET = 4_194_304;
export const DEFAULT_RETRY_MAX_DELAY_MS = 60_000;

const EFFORT_LABELS = Object.freeze({
  none: 'Off',
  minimal: 'Minimal',
  low: 'Low',
  medium: 'Medium',
  high: 'High',
  xhigh: 'X-High',
  max: 'Max',
});

const EFFORT_SCALE = Object.freeze(['minimal', 'low', 'medium', 'high', 'xhigh', 'max']);

export function clampReasoningEffort(requestedEffort, allowedEfforts, defaultEffort) {
  if (!requestedEffort) return defaultEffort;
  if (!Array.isArray(allowedEfforts) || allowedEfforts.length === 0) return requestedEffort;
  if (allowedEfforts.includes(requestedEffort)) return requestedEffort;
  if (requestedEffort === 'none') return defaultEffort ?? allowedEfforts[0];

  const candidates = allowedEfforts.filter((e) => e !== 'none');
  if (candidates.length === 0) return defaultEffort ?? allowedEfforts[0];

  if (requestedEffort === 'xhigh') {
    if (candidates.includes('max')) return 'max';
    if (candidates.includes('high')) return 'high';
  } else if (requestedEffort === 'max') {
    if (candidates.includes('xhigh')) return 'xhigh';
    if (candidates.includes('high')) return 'high';
  } else if (requestedEffort === 'minimal') {
    if (candidates.includes('low')) return 'low';
  }

  const reqIdx = EFFORT_SCALE.indexOf(requestedEffort);
  if (reqIdx === -1) return defaultEffort ?? candidates[0];

  let best;
  let bestIdx = -1;
  let bestDist = Infinity;
  for (const candidate of candidates) {
    const candIdx = EFFORT_SCALE.indexOf(candidate);
    if (candIdx === -1) continue;
    const dist = Math.abs(candIdx - reqIdx);
    if (
      best === undefined ||
      dist < bestDist ||
      (dist === bestDist &&
        (candidate === defaultEffort || (best !== defaultEffort && candIdx < bestIdx)))
    ) {
      best = candidate;
      bestIdx = candIdx;
      bestDist = dist;
    }
  }
  return best ?? defaultEffort ?? candidates[0];
}

function checkAbort(signal) {
  if (signal?.aborted) {
    throw new LlmError('QwenWork request aborted', 'ABORTED', { cause: signal.reason });
  }
}

function defaultImageBudget(cfg) {
  return {
    maxTotalBytes: cfg?.maxTotalBytes ?? DEFAULT_IMAGE_MAX_TOTAL_BYTES,
    maxPerImageBytes: cfg?.maxPerImageBytes ?? DEFAULT_IMAGE_MAX_PER_IMAGE_BYTES,
    maxImages: cfg?.maxImages ?? DEFAULT_IMAGE_MAX_COUNT,
    pixelBudget: cfg?.pixelBudget ?? DEFAULT_IMAGE_PIXEL_BUDGET,
  };
}

export function fitPixelBudget(width, height, maxPixels, maxDimension = DEFAULT_IMAGE_MAX_DIMENSION) {
  const w = Math.max(1, Math.round(width || 1));
  const h = Math.max(1, Math.round(height || 1));
  const pixelScale = w * h > maxPixels ? Math.sqrt(maxPixels / (w * h)) : 1;
  const dimScale =
    maxDimension > 0 && Math.max(w, h) > maxDimension ? maxDimension / Math.max(w, h) : 1;
  const scale = Math.min(pixelScale, dimScale);
  if (scale >= 1) return { width: w, height: h };
  return {
    width: Math.max(1, Math.floor(w * scale)),
    height: Math.max(1, Math.floor(h * scale)),
  };
}

export function buildImageRequestTarget(image, budget) {
  const resolved = defaultImageBudget(budget);
  const { width, height } = fitPixelBudget(image.width, image.height, resolved.pixelBudget);
  return {
    width,
    height,
    maxImageBytes: resolved.maxPerImageBytes,
    imageTargetBytes: resolved.maxPerImageBytes,
    maxBytes: resolved.maxPerImageBytes,
  };
}

export function estimateImageVisualTokens(width, height) {
  const w = Math.max(1, Math.round(width || 1));
  const h = Math.max(1, Math.round(height || 1));
  return Math.max(85, Math.ceil((w * h) / 750));
}

function imageAccessResolver(attachments, fsService) {
  if (!attachments || !fsService) return () => undefined;
  return (ref) => {
    try {
      return resolveImageAttachmentAccess(
        attachments,
        (hostPath) => fsService.processPathFromHostPath?.(hostPath),
        ref,
      );
    } catch {
      return undefined;
    }
  };
}

function filePathResolver(attachments, fsService) {
  if (!attachments || !fsService) return () => undefined;
  return (ref) => {
    try {
      const hostPath = attachments.fileHostPath?.(ref);
      return hostPath !== undefined ? fsService.processPathFromHostPath?.(hostPath) : undefined;
    } catch {
      return undefined;
    }
  };
}

function byteLengthOf(version) {
  return typeof version?.bytes === 'number' ? version.bytes : (version?.data?.byteLength ?? 0);
}

function collectRetainedImages(messages) {
  const out = [];
  for (const message of messages ?? []) {
    for (const block of message?.content ?? []) {
      if (block?.type === 'image' && block.offloaded !== true) out.push(block);
    }
  }
  return out;
}

function buildContentParts(blocks, ctx) {
  const parts = [];
  for (const block of blocks ?? []) {
    if (!block) continue;
    if (block.type === 'text') {
      if (typeof block.text === 'string' && block.text !== '') {
        parts.push({ type: 'text', text: block.text });
      }
    } else if (block.type === 'file') {
      const handle =
        typeof fileHandleText === 'function'
          ? fileHandleText(block.attachment, ctx.resolveFilePath(block.attachment))
          : `[file: ${block.attachment?.name ?? 'attachment'}]`;
      parts.push({ type: 'text', text: handle });
    } else if (block.type === 'image') {
      if (!ctx.isVl || block.offloaded === true) {
        parts.push({
          type: 'text',
          text:
            block.offloaded === true
              ? offloadedImageText(block.attachment, ctx.resolveImageAccess(block.attachment))
              : textOnlyImageText(block.attachment),
        });
        continue;
      }
      const version = ctx.imageVersions.get(String(block.attachment?.attachmentId));
      if (!version) {
        parts.push({ type: 'text', text: textOnlyImageText(block.attachment) });
        continue;
      }
      parts.push({
        type: 'text',
        text: requestImageHandleText(
          block.attachment,
          version,
          ctx.resolveImageAccess(block.attachment),
        ),
      });
      parts.push({
        type: 'image',
        mediaType: version.mediaType,
        base64Data: Buffer.from(version.data).toString('base64'),
      });
    }
  }
  return parts;
}

function joinTextBlocks(blocks, resolveImageAccess, resolveFilePath) {
  const parts = [];
  for (const block of blocks ?? []) {
    if (!block) continue;
    if (block.type === 'text' && typeof block.text === 'string') {
      parts.push(block.text);
    } else if (block.type === 'file') {
      const handle =
        typeof fileHandleText === 'function'
          ? fileHandleText(block.attachment, resolveFilePath(block.attachment))
          : `[file: ${block.attachment?.name ?? 'attachment'}]`;
      parts.push(handle);
    } else if (block.type === 'image') {
      parts.push(
        block.offloaded === true
          ? offloadedImageText(block.attachment, resolveImageAccess(block.attachment))
          : textOnlyImageText(block.attachment),
      );
    }
  }
  return parts.join('');
}

export function createImageRequestPricing({ isVl, budget, attachments, fsService }) {
  const resolved = defaultImageBudget(budget);
  const resolveAccess = imageAccessResolver(attachments, fsService);
  return {
    priceImages(images) {
      return (images ?? []).map((block) => {
        if (block.offloaded === true) {
          return {
            visualTokens: 0,
            text: offloadedImageText(block.attachment, resolveAccess(block.attachment)),
          };
        }
        if (!isVl) {
          return {
            visualTokens: 0,
            text: textOnlyImageText(block.attachment),
          };
        }
        const target = buildImageRequestTarget(block.attachment, resolved);
        return {
          visualTokens: estimateImageVisualTokens(target.width, target.height),
          text: requestImageHandleText(
            block.attachment,
            { width: target.width, height: target.height },
            resolveAccess(block.attachment),
          ),
        };
      });
    },
  };
}

export async function serializeRequestMessages({
  options,
  isVl,
  budget,
  attachments,
  fsService,
}) {
  const resolvedBudget = defaultImageBudget(budget);
  const resolveImageAccess = imageAccessResolver(attachments, fsService);
  const resolveFilePath = filePathResolver(attachments, fsService);

  const projectedFiles =
    typeof projectFilesToText === 'function'
      ? projectFilesToText(options.messages ?? [], resolveFilePath)
      : (options.messages ?? []);
  const projected =
    typeof projectOffloadedImages === 'function'
      ? projectOffloadedImages(projectedFiles, (ref) =>
          offloadedImageText(ref, resolveImageAccess(ref)),
        )
      : projectedFiles;

  const retainedRefs = collectRetainedImages(projected);
  const imageVersions = new Map();

  if (retainedRefs.length > 0 && isVl) {
    if (!attachments) {
      throw new LlmError(
        'QwenWork image input requires the durable attachment service',
        'UNSUPPORTED_CONTENT',
      );
    }
    let totalBytes = 0;
    for (const block of retainedRefs) {
      const id = String(block.attachment.attachmentId);
      let loaded = imageVersions.get(id);
      if (!loaded) {
        const target = buildImageRequestTarget(block.attachment, resolvedBudget);
        loaded = await attachments.readImageRequest(block.attachment, target, options.signal);
        imageVersions.set(id, loaded);
      }
      totalBytes += byteLengthOf(loaded);
    }
    if (typeof requiredImageOffload === 'function') {
      const offloadImages = requiredImageOffload(
        projected,
        {
          representation: 'base64',
          maxBytes: resolvedBudget.maxTotalBytes,
          maxImages: resolvedBudget.maxImages,
        },
        (block) => {
          const loaded = imageVersions.get(String(block.attachment.attachmentId));
          return loaded !== undefined ? byteLengthOf(loaded) : block.attachment.bytes;
        },
      );
      if (offloadImages > 0) {
        throw new LlmError(
          `Request images exceed budget (${retainedRefs.length} images, ${totalBytes} bytes)`,
          IMAGE_OFFLOAD_REQUIRED_CODE,
          { offloadImages },
        );
      }
    }
  }

  const out = [];
  const toolCallNames = new Map();
  if (typeof options.system === 'string' && options.system.trim() !== '') {
    out.push({ role: 'system', text: options.system });
  }

  for (const message of projected) {
    if (!message) continue;
    if (message.role === 'system' || message.role === 'developer') {
      const text = joinTextBlocks(message.content, resolveImageAccess, resolveFilePath);
      if (text !== '') out.push({ role: 'system', text });
      continue;
    }

    if (message.role === 'assistant') {
      const textParts = [];
      const reasoningParts = [];
      const toolCalls = [];
      for (const block of message.content ?? []) {
        if (!block) continue;
        if (block.type === 'text') textParts.push(block.text);
        else if (block.type === 'reasoning') reasoningParts.push(block.text);
        else if (block.type === 'tool-call') {
          const callId = String(block.id);
          if (callId && typeof block.name === 'string' && block.name !== '') {
            toolCallNames.set(callId, block.name);
          }
          toolCalls.push({
            id: callId,
            name: block.name,
            arguments: block.arguments,
          });
        }
      }
      const text = textParts.join('');
      const reasoning = reasoningParts.join('');
      const replayState =
        message.source !== undefined && message.source !== null && 'replayState' in message.source
          ? message.source.replayState
          : undefined;
      if (text !== '' || toolCalls.length > 0 || replayState !== undefined) {
        out.push({
          role: 'assistant',
          text,
          ...(reasoning !== '' ? { reasoning } : {}),
          toolCalls,
          ...(replayState !== undefined ? { replayState } : {}),
        });
      }
      continue;
    }

    if (message.role === 'tool') {
      const parts = buildContentParts(message.content, {
        isVl,
        imageVersions,
        resolveImageAccess,
        resolveFilePath,
      });
      const callId = String(message.toolCallId);
      const toolName = toolCallNames.get(callId);
      out.push({
        role: 'tool',
        toolCallId: callId,
        ...(toolName ? { toolName } : {}),
        parts,
        ...(message.isError === true ? { isError: true } : {}),
      });
      continue;
    }

    const parts = buildContentParts(message.content, {
      isVl,
      imageVersions,
      resolveImageAccess,
      resolveFilePath,
    });
    if (parts.length > 0) {
      out.push({ role: 'user', parts });
    }
  }

  return out;
}

export function serializeToolSchemas(tools) {
  if (!Array.isArray(tools) || tools.length === 0) return [];
  return tools.map((tool) => ({
    name: tool.name,
    description: tool.description,
    parameters: tool.parameters,
  }));
}

function mapSemanticToLlmCode(semantic, status) {
  switch (semantic) {
    case 'queued':
      return 'SERVER';
    case 'rate-limited':
      return 'RATE_LIMIT';
    case 'quota-exhausted':
      return 'QUOTA';
    case 'context-window-exceeded':
      return 'CONTEXT_WINDOW_EXCEEDED';
    case 'content-filter':
      return 'INVALID_REQUEST';
    case 'bad-request':
      return 'INVALID_REQUEST';
    case 'auth-lapsed':
      return 'AUTH';
    case 'upstream-error':
      return 'SERVER';
    default:
      if (status === 429) return 'RATE_LIMIT';
      if (status === 402) return 'QUOTA';
      if (status === 401 || status === 403) return 'AUTH';
      if (status === 413) return 'CONTEXT_WINDOW_EXCEEDED';
      if (typeof status === 'number' && status >= 400 && status < 500) return 'INVALID_REQUEST';
      return 'SERVER';
  }
}

export function upstreamLlmError(failure, upstreamRequestId) {
  const httpStatus = failure?.httpStatus ?? failure?.status;
  const code = failure?.llmCode ?? mapSemanticToLlmCode(failure?.semantic, httpStatus);
  const retryAfterMs = failure?.retryAfterMs;
  const message =
    typeof failure?.message === 'string' && failure.message !== ''
      ? redactSecrets(failure.message)
      : `QwenWork upstream failure (${code})`;
  return new LlmError(message, code, {
    ...(typeof httpStatus === 'number' ? { status: httpStatus } : {}),
    ...(typeof retryAfterMs === 'number' && Number.isFinite(retryAfterMs) && retryAfterMs > 0
      ? { providerRetryAfterMs: retryAfterMs }
      : {}),
    ...(upstreamRequestId ? { requestId: ProviderRequestId(upstreamRequestId) } : {}),
  });
}

function parseErrorBodyDetails(rawText) {
  const text = typeof rawText === 'string' ? rawText.trim() : '';
  if (!text) return null;
  const nested = unwrapEnvelopedError(text);
  if (nested) return nested;
  try {
    const parsed = JSON.parse(text);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const inner = parsed.error && typeof parsed.error === 'object' ? parsed.error : parsed;
      return {
        ...(inner.code !== undefined && inner.code !== null ? { bodyCode: inner.code } : {}),
        ...(typeof inner.status === 'number' ? { httpStatus: inner.status } : {}),
        message: typeof inner.message === 'string' && inner.message ? inner.message : text,
      };
    }
  } catch {
    /* keep raw text */
  }
  return { message: text };
}

function parseErrorInputFromEvent(errEvent) {
  if (!errEvent || typeof errEvent !== 'object') {
    return { message: String(errEvent ?? 'upstream error') };
  }
  const raw = typeof errEvent.message === 'string' ? errEvent.message : '';
  const nested = raw ? parseErrorBodyDetails(raw) : null;
  return {
    httpStatus: errEvent.status ?? errEvent.httpStatus ?? nested?.httpStatus,
    bodyCode: errEvent.code ?? errEvent.bodyCode ?? nested?.bodyCode,
    message: nested?.message ?? raw,
    ...(typeof nested?.isQueued === 'boolean' ? { isQueued: nested.isQueued } : {}),
    ...(typeof nested?.serviceAvailable === 'boolean'
      ? { serviceAvailable: nested.serviceAvailable }
      : {}),
    ...(nested?.retryAfterSeconds ? { retryAfterSeconds: nested.retryAfterSeconds } : {}),
  };
}

const CONTENT_FILTER_REASONS = new Set([
  'content_filter',
  'content-filter',
  'refusal',
  'safety',
  'recitation',
  'blocklist',
  'prohibited_content',
  'spii',
  'image_safety',
  'image_prohibited_content',
]);

function normalizeFinishReason(reason) {
  const r = typeof reason === 'string' ? reason.trim().toLowerCase() : '';
  if (CONTENT_FILTER_REASONS.has(r)) {
    return 'content-filter';
  }
  if (r === 'tool_use' || r === 'tool_calls' || r === 'tool-calls') {
    return 'tool-calls';
  }
  if (r === 'max_tokens' || r === 'max-tokens' || r === 'length') {
    return 'max-tokens';
  }
  return 'stop';
}

function* closeTextBlock(block) {
  if (!block) return;
  yield {
    type: 'block-end',
    index: block.index,
    block: { type: block.type, text: block.text },
  };
}

export async function* assembleStream(events, upstreamRequestId, onFirstContent) {
  let outputChars = 0;
  let thinkingChars = 0;
  let nextBlockIndex = 0;
  let current = null;
  const toolBlocks = new Map();
  let latestUsage = null;
  let finishReason = null;
  let replayState;
  const collectedReplay = {};

  function recordThoughtSignature(callId, sig) {
    if (!callId || typeof sig !== 'string' || sig === '') return;
    if (!collectedReplay.thoughtSignatures) collectedReplay.thoughtSignatures = {};
    collectedReplay.thoughtSignatures[callId] = sig;
  }

  for await (const event of events) {
    if (!event) continue;
    const tag = event.kind ?? event.type;

    if (tag === 'error') {
      const parsed = parseErrorInputFromEvent(event.error ?? event);
      const classified = classifyUpstreamFailure(parsed);
      const retryAfterMs =
        typeof parsed.retryAfterSeconds === 'number' && parsed.retryAfterSeconds > 0
          ? parsed.retryAfterSeconds * 1000
          : classified.retryAfterMs;
      throw upstreamLlmError(
        {
          ...classified,
          ...(retryAfterMs !== null && retryAfterMs !== undefined ? { retryAfterMs } : {}),
          message:
            (event.error?.message ?? event.message) || `QwenWork stream error (${classified.semantic})`,
        },
        upstreamRequestId,
      );
    }

    if (tag === 'usage') {
      latestUsage = event.usage;
      continue;
    }

    if (tag === 'finish' || tag === 'stop') {
      finishReason = normalizeFinishReason(event.reason);
      if (finishReason === 'content-filter') {
        throw upstreamLlmError(
          {
            semantic: 'content-filter',
            llmCode: 'INVALID_REQUEST',
            message: `QwenWork response blocked by content filter (${String(event.reason)})`,
          },
          upstreamRequestId,
        );
      }
      if (event.replayState !== undefined) replayState = event.replayState;
      continue;
    }

    if (tag === 'thinking_signature') {
      if (typeof event.signature === 'string' && event.signature !== '') {
        collectedReplay.reasoningSignature =
          (collectedReplay.reasoningSignature ?? '') + event.signature;
      }
      if (typeof event.encryptedContent === 'string' && event.encryptedContent !== '') {
        collectedReplay.encryptedContent = event.encryptedContent;
      }
      if (typeof event.itemId === 'string' && event.itemId !== '') {
        collectedReplay.itemId = event.itemId;
      }
      continue;
    }

    if (tag === 'redacted_thinking') {
      if (typeof event.data === 'string' && event.data !== '') {
        if (!Array.isArray(collectedReplay.redactedThinking)) {
          collectedReplay.redactedThinking = [];
        }
        collectedReplay.redactedThinking.push(event.data);
      }
      continue;
    }

    if (tag === 'reasoning-delta' || tag === 'thinking' || tag === 'text-delta' || tag === 'text') {
      const isReasoning = tag === 'reasoning-delta' || tag === 'thinking';
      const type = isReasoning ? 'reasoning' : 'text';
      const eventType = isReasoning ? 'reasoning-delta' : 'text-delta';
      if (isReasoning && typeof event.signature === 'string' && event.signature !== '') {
        collectedReplay.reasoningSignature = event.signature;
      }
      if (!current || current.type !== type) {
        yield* closeTextBlock(current);
        current = { index: nextBlockIndex++, type, text: '' };
        yield { type: 'block-start', index: current.index, blockType: type };
      }
      const delta = typeof event.text === 'string' ? event.text : '';
      current.text += delta;
      if (type === 'text') {
        if (outputChars === 0 && delta.length > 0) onFirstContent?.();
        outputChars += delta.length;
      } else {
        thinkingChars += delta.length;
      }
      yield { type: eventType, index: current.index, text: delta };
      continue;
    }

    if (tag === 'tool_call_start') {
      yield* closeTextBlock(current);
      current = null;
      const slotIndex = event.slotIndex ?? event.index ?? 0;
      let slot = toolBlocks.get(slotIndex);
      if (!slot) {
        slot = { blockIndex: nextBlockIndex++, id: undefined, name: '', args: '', emittedInit: false };
        toolBlocks.set(slotIndex, slot);
        yield { type: 'block-start', index: slot.blockIndex, blockType: 'tool-call' };
      }
      if (!slot.id && event.id) slot.id = event.id;
      if (!slot.name && event.name) slot.name = event.name;
      recordThoughtSignature(slot.id, event.thoughtSignature);
      if (slot.id && !slot.emittedInit) {
        slot.emittedInit = true;
        yield {
          type: 'tool-call-delta',
          index: slot.blockIndex,
          id: ToolCallId(slot.id),
          ...(slot.name ? { name: slot.name } : {}),
          argumentsDelta: '',
        };
      }
      continue;
    }

    if (tag === 'tool-call-delta' || tag === 'tool_call_delta') {
      yield* closeTextBlock(current);
      current = null;
      const slotIndex = event.slotIndex ?? event.index ?? 0;
      let slot = toolBlocks.get(slotIndex);
      if (!slot) {
        slot = { blockIndex: nextBlockIndex++, id: undefined, name: '', args: '', emittedInit: false };
        toolBlocks.set(slotIndex, slot);
        yield { type: 'block-start', index: slot.blockIndex, blockType: 'tool-call' };
      }
      const first = !slot.emittedInit;
      if (!slot.id && event.id) slot.id = event.id;
      slot.name += event.name ?? '';
      slot.args += event.argumentsDelta ?? '';
      if (!slot.id) continue;
      slot.emittedInit = true;
      const name = first ? slot.name : event.name;
      yield {
        type: 'tool-call-delta',
        index: slot.blockIndex,
        id: ToolCallId(slot.id),
        ...(name ? { name } : {}),
        argumentsDelta: first ? slot.args : (event.argumentsDelta ?? ''),
      };
      continue;
    }

    if (tag === 'tool_call_end') {
      yield* closeTextBlock(current);
      current = null;
      const slotIndex = event.slotIndex ?? event.index ?? 0;
      let slot = toolBlocks.get(slotIndex);
      if (!slot) {
        slot = { blockIndex: nextBlockIndex++, id: undefined, name: '', args: '', emittedInit: false };
        toolBlocks.set(slotIndex, slot);
        yield { type: 'block-start', index: slot.blockIndex, blockType: 'tool-call' };
      }
      if (!slot.id && event.id) slot.id = event.id;
      if (!slot.name && event.name) slot.name = event.name;
      recordThoughtSignature(slot.id, event.thoughtSignature);
      if (slot.args === '' && event.arguments !== undefined) {
        const serialized =
          typeof event.arguments === 'string' ? event.arguments : JSON.stringify(event.arguments);
        slot.args = serialized;
        if (slot.id) {
          const includeName = !slot.emittedInit && slot.name;
          slot.emittedInit = true;
          yield {
            type: 'tool-call-delta',
            index: slot.blockIndex,
            id: ToolCallId(slot.id),
            ...(includeName ? { name: slot.name } : {}),
            argumentsDelta: serialized,
          };
        }
      }
    }
  }

  if (finishReason === 'content-filter') {
    throw upstreamLlmError(
      {
        semantic: 'content-filter',
        llmCode: 'INVALID_REQUEST',
        message: 'QwenWork response blocked by content filter',
      },
      upstreamRequestId,
    );
  }

  yield* closeTextBlock(current);
  for (const [slotIndex, slot] of toolBlocks) {
    if (!slot.id) {
      slot.id = `call_${slotIndex}_${Date.now().toString(36)}`;
      yield {
        type: 'tool-call-delta',
        index: slot.blockIndex,
        id: ToolCallId(slot.id),
        ...(slot.name ? { name: slot.name } : {}),
        argumentsDelta: slot.args,
      };
    }
    yield {
      type: 'block-end',
      index: slot.blockIndex,
      block: {
        type: 'tool-call',
        id: ToolCallId(slot.id),
        name: slot.name,
        arguments: slot.args === '' ? '{}' : slot.args,
      },
    };
  }

  const hasOutput = outputChars > 0 || toolBlocks.size > 0;
  if (finishReason === null && !hasOutput) {
    throw new LlmError(
      `Upstream stream ended without finish or content (thinking ${thinkingChars} chars)`,
      'STREAM_CLOSED',
      upstreamRequestId ? { requestId: ProviderRequestId(upstreamRequestId) } : undefined,
    );
  }
  if (!hasOutput && thinkingChars === 0) {
    throw new LlmError(
      'QwenWork returned an empty response',
      EMPTY_RESPONSE_CODE,
      upstreamRequestId ? { requestId: ProviderRequestId(upstreamRequestId) } : undefined,
    );
  }

  if (latestUsage !== null) {
    yield { type: 'usage', usage: latestUsage };
  }

  if (replayState === undefined && Object.keys(collectedReplay).length > 0) {
    replayState = collectedReplay;
  }

  const finalReason =
    finishReason === 'tool-calls' || (toolBlocks.size > 0 && finishReason === 'stop')
      ? { kind: 'tool-calls' }
      : finishReason === 'max-tokens' || finishReason === null
        ? { kind: 'max-tokens' }
        : { kind: 'stop' };

  return {
    outputChars,
    thinkingChars,
    toolCalls: toolBlocks.size,
    finish: {
      type: 'finish',
      reason: finalReason,
      ...(replayState !== undefined ? { replayState: { response: replayState } } : {}),
    },
  };
}

function modelInfoFromEntry(provider, entry, contextWindow) {
  const described = describeModel(entry, contextWindow);
  const badge = resolveModelBadge(entry);
  return {
    provider,
    id: entry.id,
    name: formatModelDisplayName(entry),
    description: `${described.protocolLabel} · ${described.modalityLabel} · ${described.contextWindowLabel}${described.billingRateLabel ? ` · ${described.billingRateLabel}` : ''}`,
    inputModalities: toDshInputModalities(entry),
    ...(badge ? { badge: { text: badge.text, tone: badge.tone } } : {}),
  };
}

function buildRetryPolicy(maxDelayMs = DEFAULT_RETRY_MAX_DELAY_MS) {
  try {
    const policy = resolveRetryPolicy(
      {
        mode: 'normal',
        maxRetries: 5,
        backoff: {
          initialDelayMs: 500,
          maxDelayMs,
          jitterRatio: 0.1,
        },
      },
      'dsh-qwen-connect retryPolicy',
    );
    if (policy && typeof policy === 'object') return policy;
  } catch {
    /* 退回默认策略 */
  }
  const base = resolveRetryPolicy(undefined, 'dsh-qwen-connect retryPolicy');
  if (base && typeof base === 'object' && base.backoff && typeof base.backoff === 'object') {
    return {
      ...base,
      backoff: { ...base.backoff, maxDelayMs: Math.max(base.backoff.maxDelayMs ?? 0, maxDelayMs) },
    };
  }
  return base;
}

function parseSubtaskTarget(rawRoute) {
  if (!rawRoute) return null;
  if (typeof rawRoute === 'string') {
    return { key: rawRoute, format: 'openai/chat-completions', requestOverrides: undefined };
  }
  if (typeof rawRoute === 'object') {
    const key = rawRoute.key ?? rawRoute.model ?? rawRoute.id;
    if (typeof key !== 'string' || key === '') return null;
    return {
      key,
      format: rawRoute.format ?? rawRoute.protocol ?? 'openai/chat-completions',
      requestOverrides: rawRoute.request_overrides ?? rawRoute.requestOverrides,
    };
  }
  return null;
}

export class QwenWorkMaasAdapter extends LlmAdapter {
  constructor({ runtimes, getAttachments, getFs, metrics } = {}) {
    super();
    this.runtimes = runtimes;
    this.getAttachments = getAttachments;
    this.getFs = getFs;
    this.metrics = metrics;
    this.pacers = new Map();
    this.cachedRetryPolicy = null;
  }

  #pacerFor(siteId) {
    let pacer = this.pacers.get(siteId);
    if (!pacer) {
      pacer = createRequestPacer();
      this.pacers.set(siteId, pacer);
    }
    return pacer;
  }

  #runtimeForProvider(provider) {
    const siteId = siteIdOfProvider(provider);
    const runtime = siteId !== undefined ? this.runtimes.get(siteId) : undefined;
    if (!runtime) {
      throw new LlmError(
        `Provider "${provider}" is not owned by dsh-qwen-connect`,
        'NO_ADAPTER',
      );
    }
    return runtime;
  }

  providerInfo(provider) {
    const runtime = this.#runtimeForProvider(provider);
    return {
      id: provider,
      name: runtime.site.label,
    };
  }

  providerRetryPolicy(provider) {
    const siteId = siteIdOfProvider(provider);
    const runtime = siteId !== undefined ? this.runtimes.get(siteId) : undefined;
    const maxDelayMs = runtime?.config?.().retryMaxDelayMs ?? DEFAULT_RETRY_MAX_DELAY_MS;
    if (this.cachedRetryPolicy?.maxDelayMs === maxDelayMs) {
      return this.cachedRetryPolicy.policy;
    }
    const policy = buildRetryPolicy(maxDelayMs);
    this.cachedRetryPolicy = { maxDelayMs, policy };
    return policy;
  }

  async listModels(provider) {
    const runtime = this.#runtimeForProvider(provider);
    if (!(await runtime.hasCredential())) {
      return [];
    }
    if (!runtime.hasCatalogLoaded()) {
      await runtime.refreshCatalog(false);
    } else if (runtime.catalogMeta?.()?.stale === true) {
      // Stale-While-Revalidate：磁盘缓存已水合时立即返回可见模型，后台静默对齐上游
      void runtime.refreshCatalog(false).catch(() => undefined);
    }
    const tier = runtime.config?.().contextWindowTier ?? 0;
    return runtime
      .visibleModels()
      .map((entry) => modelInfoFromEntry(provider, entry, resolveModelContextWindow(entry, tier)));
  }

  async resolveModel(provider, model, signal) {
    const ctx = await this.#resolveCallContext(provider, model, signal);
    return ctx.resolvedModel;
  }

  imageRequestPricing(provider, model) {
    const siteId = siteIdOfProvider(provider);
    const runtime = siteId !== undefined ? this.runtimes.get(siteId) : undefined;
    if (!runtime) return undefined;
    const entry = runtime.findModel(model);
    if (!entry) return undefined;
    return createImageRequestPricing({
      isVl: resolveModelModalities(entry).capabilities.image,
      budget: runtime.config?.().images,
      attachments: this.getAttachments?.(),
      fsService: this.getFs?.(),
    });
  }

  imageRequestTarget(provider, _model, image) {
    const runtime = this.#runtimeForProvider(provider);
    return buildImageRequestTarget(image, runtime.config?.().images);
  }

  async prepareCall(provider, model, signal) {
    const ctx = await this.#resolveCallContext(provider, model, signal);
    return {
      model: ctx.resolvedModel,
      stream: (options) => this.#streamWithContext(options, ctx),
    };
  }

  stream(options) {
    return this.#streamDirect(options);
  }

  async *#streamDirect(options) {
    const ctx = await this.#resolveCallContext(options.provider, options.model, options.signal);
    yield* this.#streamWithContext(options, ctx);
  }

  async #resolveCallContext(provider, requestedModel, signal) {
    checkAbort(signal);
    const runtime = this.#runtimeForProvider(provider);
    if (!runtime.hasCatalogLoaded()) {
      await runtime.refreshCatalog(false);
      checkAbort(signal);
    }

    const entry = runtime.findModel(requestedModel);
    if (!entry) {
      const authed = await runtime.hasCredential();
      checkAbort(signal);
      if (!authed) {
        throw new LlmError(
          `尚未登录 ${runtime.site.label}，请先在设置卡片中登录或复用本机千问办公 App。`,
          'MISSING_CREDENTIAL',
        );
      }
      throw new LlmError(
        `模型 "${requestedModel}" 不在 ${runtime.site.label} 的 chat-modes-v2 目录中。`,
        'INVALID_REQUEST',
      );
    }

    const cfg = runtime.config?.() ?? {};
    const effectiveContextWindow = resolveModelContextWindow(entry, cfg.contextWindowTier ?? 0);
    const defaultMaxTokens =
      typeof cfg.maxOutputTokens === 'number' && cfg.maxOutputTokens > 0
        ? cfg.maxOutputTokens
        : entry.maxOutputTokens;

    const reasoningOptions = resolveModelReasoningOptions(entry);
    const rawEfforts = Array.isArray(reasoningOptions?.efforts)
      ? [...reasoningOptions.efforts]
      : Array.isArray(reasoningOptions?.tiers)
        ? [...reasoningOptions.tiers]
        : [];
    const effortList =
      reasoningOptions?.supportsReasoning &&
      reasoningOptions?.canDisable &&
      !rawEfforts.includes('none')
        ? ['none', ...rawEfforts]
        : rawEfforts;
    const defaultEffort =
      effortList.length > 0
        ? effortList.includes(reasoningOptions?.defaultEffort)
          ? reasoningOptions.defaultEffort
          : effortList[0]
        : undefined;
    const reasoning =
      effortList.length > 0
        ? {
            efforts: effortList.map((level) => ({
              id: ReasoningEffortId(level),
              name: EFFORT_LABELS[level] ?? level,
            })),
            defaultEffort: ReasoningEffortId(defaultEffort),
          }
        : undefined;

    const resolvedModel = {
      ...modelInfoFromEntry(provider, entry, effectiveContextWindow),
      id: requestedModel,
      context: { contextWindow: effectiveContextWindow },
      ...(reasoning ? { reasoning } : {}),
      ...(typeof defaultMaxTokens === 'number' && defaultMaxTokens > 0 ? { defaultMaxTokens } : {}),
    };

    return {
      runtime,
      entry,
      resolvedModel,
      allowedEfforts: effortList,
      defaultEffort,
      supportsReasoning: Boolean(reasoningOptions?.supportsReasoning),
    };
  }

  async *#streamWithContext(options, ctx) {
    let startedAt = Date.now();
    const { runtime, entry } = ctx;
    checkAbort(options.signal);

    const cfg = runtime.config?.() ?? {};
    const messages = await serializeRequestMessages({
      options,
      isVl: resolveModelModalities(entry).capabilities.image,
      budget: cfg.images,
      attachments: this.getAttachments?.(),
      fsService: this.getFs?.(),
    });
    checkAbort(options.signal);
    if (!messages.some((m) => m.role === 'user')) {
      throw new LlmError('messages must contain at least one user message', 'INVALID_REQUEST');
    }

    const tools = serializeToolSchemas(options.tools);
    const hasExplicitSession = options.sessionId !== undefined && String(options.sessionId) !== '';
    const sessionId = hasExplicitSession ? String(options.sessionId) : randomUUID();

    const titleSubtask =
      options.purpose === 'session-title'
        ? parseSubtaskTarget(runtime.subtaskRoute?.('title_generation'))
        : null;
    const maxOutputTokens =
      typeof options.maxTokens === 'number' && options.maxTokens > 0
        ? Math.floor(options.maxTokens)
        : titleSubtask
          ? undefined
          : ctx.resolvedModel.defaultMaxTokens;

    const effectiveProtocol = titleSubtask?.format ?? entry.format;
    const effectiveModel = titleSubtask?.key ?? entry.id;
    const effectiveIsReasoning = titleSubtask ? false : Boolean(ctx.supportsReasoning);
    const effectiveModelParams = titleSubtask ? titleSubtask.requestOverrides : entry.modelParams;

    const requestedEffort = normalizeReasoningEffort(
      options.reasoningEffort === undefined ? undefined : String(options.reasoningEffort),
    );
    const reasoningEffort = effectiveIsReasoning
      ? clampReasoningEffort(requestedEffort, ctx.allowedEfforts, ctx.defaultEffort)
      : undefined;

    let firstContentAt = null;
    let upstreamRequestId;
    const pacer = this.#pacerFor(runtime.siteId);

    trace('maas.request-start', {
      siteId: runtime.siteId,
      model: effectiveModel,
      protocol: effectiveProtocol,
      messageCount: messages.length,
      toolCount: tools.length,
    });

    try {
      await pacer.wait(effectiveModel, options.signal);
      checkAbort(options.signal);

      const { mergeMode = 'none', mergeWindowMs = 0 } = cfg.billing ?? {};
      const mergeRequestId =
        hasExplicitSession && mergeMode === 'turn' && options.turn !== undefined
          ? deterministicTurnRequestId(runtime.siteId, sessionId, sessionId, options.turn)
          : hasExplicitSession && mergeMode === 'window' && mergeWindowMs > 0
            ? deterministicWindowRequestId(
                runtime.siteId,
                sessionId,
                mergeWindowMs,
                Math.floor(Date.now() / mergeWindowMs),
              )
            : undefined;

      startedAt = Date.now();
      const extraHeaders =
        typeof attributionHeaders === 'function' ? attributionHeaders() : undefined;

      const { requestId, events } = await runtime.openModelStream({
        protocol: effectiveProtocol,
        model: effectiveModel,
        request: {
          model: effectiveModel,
          messages,
          tools,
          isReasoning: effectiveIsReasoning,
          ...(effectiveIsReasoning && reasoningEffort !== undefined ? { reasoningEffort } : {}),
          sessionId,
          ...(entry.statelessReasoningSummary === true && !titleSubtask
            ? { statelessReasoningSummary: true }
            : {}),
          ...(entry.responsesReasoningText === true && !titleSubtask
            ? { responsesReasoningText: true }
            : {}),
          ...(maxOutputTokens !== undefined ? { maxOutputTokens } : {}),
          ...(options.temperature !== undefined ? { temperature: options.temperature } : {}),
          ...(options.stop !== undefined ? { stop: options.stop } : {}),
          ...(effectiveModelParams !== undefined ? { modelParams: effectiveModelParams } : {}),
          ...(titleSubtask ? {} : { modelMeta: entry }),
        },
        sessionId,
        ...(mergeRequestId ? { requestId: mergeRequestId } : {}),
        ...(options.purpose ? { taskType: options.purpose } : {}),
        ...(extraHeaders ? { extraHeaders } : {}),
        signal: options.signal,
        ...(cfg.timeouts ?? {}),
      });
      upstreamRequestId = requestId;

      const { outputChars, thinkingChars, toolCalls, finish } = yield* assembleStream(
        events,
        upstreamRequestId,
        () => {
          firstContentAt = Date.now();
          trace('maas.first-content', {
            siteId: runtime.siteId,
            model: effectiveModel,
            ms: firstContentAt - startedAt,
          });
        },
      );

      checkAbort(options.signal);
      const endedAt = Date.now();
      const totalMs = endedAt - startedAt;
      const ttftMs = firstContentAt !== null ? firstContentAt - startedAt : null;
      if (firstContentAt !== null && outputChars > 0) {
        const genMs = endedAt - firstContentAt;
        recordSample({
          model: effectiveModel,
          ttftMs,
          charsPerSec: genMs > 0 ? (outputChars / genMs) * 1000 : 0,
          totalMs,
          outputChars,
        });
      }
      this.metrics?.recordChat?.({
        ok: true,
        code: 'OK',
        ttftMs,
        totalMs,
        outputChars,
      });
      trace('maas.stream-end', {
        siteId: runtime.siteId,
        model: effectiveModel,
        finish: finish.reason.kind,
        outputChars,
        thinkingChars,
        toolCalls,
        ms: totalMs,
      });
      yield finish;
    } catch (error) {
      if (error instanceof LlmError && error.code === 'RATE_LIMIT') {
        pacer.recordRateLimit(effectiveModel, error.failure?.providerRetryAfterMs);
      }
      this.metrics?.recordChat?.({
        ok: false,
        code: error?.code ?? 'ERROR',
        totalMs: Date.now() - startedAt,
      });
      trace('maas.stream-error', {
        siteId: runtime.siteId,
        model: effectiveModel,
        error: redactSecrets(error instanceof Error ? error.message : String(error)),
        ms: Date.now() - startedAt,
      });

      if (options.signal?.aborted) {
        throw new LlmError('QwenWork request aborted', 'ABORTED', { cause: error });
      }
      if (error instanceof LlmError) throw error;
      if (error?.name === 'TimeoutError' || error?.code === 'STREAM_TIMEOUT') {
        throw new LlmError(error.message || 'QwenWork request timed out', 'TIMEOUT', {
          cause: error,
        });
      }
      if (isQwenAuthError(error)) {
        if (error.code === ErrorCode.CREDENTIALS_MISSING) {
          throw new LlmError(error.message, 'MISSING_CREDENTIAL', { cause: error });
        }
        if (
          error.code === ErrorCode.API_UNAUTHORIZED ||
          error.code === ErrorCode.REFRESH_REJECTED ||
          error.code === ErrorCode.TOKEN_EXPIRED_NO_REFRESH ||
          error.code === 'AUTH_SUPERSEDED'
        ) {
          throw new LlmError(error.message, 'AUTH', { cause: error });
        }
        if (error.code === ErrorCode.TLS_CERTIFICATE) {
          throw new LlmError(`${error.message} ${error.recovery ?? ''}`.trim(), 'TRANSPORT', {
            cause: error,
          });
        }
        if (error.code === ErrorCode.SSE_OVERFLOW) {
          throw new LlmError(error.message, 'INVALID_RESPONSE', {
            cause: error,
            ...(upstreamRequestId ? { requestId: ProviderRequestId(upstreamRequestId) } : {}),
          });
        }
        if (typeof error.status === 'number') {
          const bodyDetails = parseErrorBodyDetails(error.responseText);
          const classified = classifyUpstreamFailure({
            httpStatus: error.status,
            bodyCode: bodyDetails?.bodyCode,
            message: bodyDetails?.message ?? error.message,
            ...(typeof bodyDetails?.isQueued === 'boolean'
              ? { isQueued: bodyDetails.isQueued }
              : {}),
            ...(typeof bodyDetails?.serviceAvailable === 'boolean'
              ? { serviceAvailable: bodyDetails.serviceAvailable }
              : {}),
          });
          const rawRetryAfter =
            typeof error.retryAfterMs === 'number' &&
            Number.isFinite(error.retryAfterMs) &&
            error.retryAfterMs > 0
              ? error.retryAfterMs
              : typeof bodyDetails?.retryAfterSeconds === 'number' &&
                  bodyDetails.retryAfterSeconds > 0
                ? bodyDetails.retryAfterSeconds * 1000
                : (parseRetryAfterHeader(undefined) ?? classified.retryAfterMs);
          const mapped = upstreamLlmError(
            {
              ...classified,
              ...(rawRetryAfter !== null && rawRetryAfter !== undefined
                ? { retryAfterMs: rawRetryAfter }
                : {}),
              message: error.message,
            },
            upstreamRequestId,
          );
          if (mapped.code === 'RATE_LIMIT') {
            pacer.recordRateLimit(
              effectiveModel,
              mapped.failure?.providerRetryAfterMs ?? rawRetryAfter ?? undefined,
            );
          }
          throw mapped;
        }
      }
      throw new LlmError(
        `QwenWork transport failed: ${redactSecrets(error instanceof Error ? error.message : String(error))}`,
        'TRANSPORT',
        {
          cause: error,
          ...(upstreamRequestId ? { requestId: ProviderRequestId(upstreamRequestId) } : {}),
        },
      );
    }
  }
}
