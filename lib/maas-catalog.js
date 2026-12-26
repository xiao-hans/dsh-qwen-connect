/**
 * MaaS chat-modes-v2 模型目录解析、展示辅助与站点级缓存。
 *
 * 零 peer 依赖纯 ESM；仅复用仓库 `errors.js`。
 *
 * @module dsh-qwen-connect/maas-catalog
 */

import { isDeepStrictEqual } from 'node:util';
import {
  ErrorCode,
  QwenAuthError,
  formatErrorChain,
  readBoundedResponseText,
  redactSecrets,
} from './errors.js';

export const CHAT_MODES_V2_PATH = '/api/desktop/chat-modes';
export const CHAT_MODES_V2_SCHEMA_VERSION = 2;
export const API_PROTOCOLS = Object.freeze([
  'anthropic/messages',
  'openai/chat-completions',
  'openai/responses',
  'gemini',
]);
export const REASONING_EFFORTS = Object.freeze([
  'none',
  'minimal',
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
]);
export const DEFAULT_REASONING_TIERS = Object.freeze(['low', 'medium', 'high', 'xhigh']);
export const DEFAULT_CONTEXT_WINDOW = 1_000_000;
export const INPUT_MODALITIES = Object.freeze(['text', 'image', 'audio', 'video', 'pdf']);
export const OUTPUT_MODALITIES = Object.freeze(['text', 'image', 'audio', 'video', 'pdf']);
export const DSH_INPUT_MODALITIES = Object.freeze(['text', 'image']);

const INPUT_MODALITY_ORDER = INPUT_MODALITIES;
const OUTPUT_MODALITY_ORDER = OUTPUT_MODALITIES;
const KNOWN_MODEL_MODALITIES = Object.freeze([
  [/^minimax-m4(?:$|[.-])/, ['text', 'image', 'video']],
  [/^minimax-m3\.1-flash(?:$|[.-])/, ['text', 'image', 'video']],
  [/^glm-5\.4(?:$|[.-])/, ['text', 'image', 'video', 'pdf']],
  [/^glm-5\.3-flash(?:$|[.-])/, ['text', 'image', 'video', 'pdf']],
  [/^qwen4-max(?:$|[.-])/, ['text', 'image', 'video', 'pdf']],
  [/^qwen3\.8-max(?:$|[.-])/, ['text', 'image', 'video', 'pdf']],
  [/^qwen3\.8-flash(?:$|[.-])/, ['text', 'image', 'video']],
  [/^kimi-k3\.2(?:$|[.-])/, ['text', 'image', 'video']],
  [/^kimi-k3\.1(?:$|[.-])/, ['text', 'image', 'video']],
  [/^step-5(?:$|[.-])/, ['text', 'image', 'video']],
  [/^deepseek-(?:v4\.1-)?flash(?:$|[.-])/, ['text', 'image']],
  [/^claude-(?:3|4|sonnet|opus|haiku)(?:$|[.-])/, ['text', 'image', 'pdf']],
  [/^gemini-(?:2|3)(?:$|[.-])/, ['text', 'image', 'audio', 'video', 'pdf']],
]);
const MODEL_MODALITY_NAME_CUES = Object.freeze([
  [/(?:^|[-_.])omni(?:$|[-_.])/, ['text', 'image', 'audio', 'video']],
  [/(?:^|[-_.])vl(?:$|[-_.])/, ['text', 'image']],
  [/(?:^|[-_.])audio(?:$|[-_.])/, ['text', 'audio']],
]);

const CATALOG_SCHEMA_INVALID = ErrorCode.CATALOG_SCHEMA_INVALID ?? 'CATALOG_SCHEMA_INVALID';
const PROTOCOL_SET = new Set(API_PROTOCOLS);
const EFFORT_SET = new Set(REASONING_EFFORTS);
const MAX_CATALOG_BYTES = 4 * 1024 * 1024;
const KIMI_MODEL_RE = /\bkimi\b/i;

function nonEmptyString(value) {
  if (typeof value !== 'string') return '';
  return value.trim();
}

function positiveInt(value) {
  if (typeof value === 'boolean' || value === null || value === undefined || value === '') {
    return null;
  }
  const num = Number(value);
  if (!Number.isFinite(num) || num <= 0) return null;
  return Math.trunc(num);
}

/** 严格解析可空倍率：绝不把 null / '' 兜底成 0。 */
function strictFiniteNumber(value) {
  if (value === null || value === undefined || typeof value === 'boolean' || typeof value === 'object') {
    return null;
  }
  if (typeof value === 'string' && value.trim() === '') return null;
  const num = Number(value);
  return Number.isFinite(num) ? num : null;
}

function stripTrailingSlashes(url) {
  return String(url ?? '').replace(/\/+$/, '');
}

function abortErrorFromSignal(signal) {
  if (signal?.reason instanceof Error) return signal.reason;
  if (signal?.reason !== undefined) return new DOMException(String(signal.reason), 'AbortError');
  return new DOMException('The operation was aborted', 'AbortError');
}

function combineTimeoutAndSignal(timeoutMs, callerSignal) {
  const controller = new AbortController();
  let timer = null;
  let onCallerAbort = null;

  if (callerSignal) {
    if (callerSignal.aborted) {
      controller.abort(abortErrorFromSignal(callerSignal));
    } else {
      onCallerAbort = () => controller.abort(abortErrorFromSignal(callerSignal));
      callerSignal.addEventListener('abort', onCallerAbort, { once: true });
    }
  }

  if (Number.isFinite(timeoutMs) && timeoutMs > 0) {
    timer = setTimeout(() => {
      controller.abort(new DOMException(`Request timed out after ${timeoutMs}ms`, 'TimeoutError'));
    }, timeoutMs);
    timer.unref?.();
  }

  return {
    signal: controller.signal,
    cleanup() {
      if (timer !== null) clearTimeout(timer);
      if (callerSignal && onCallerAbort) {
        callerSignal.removeEventListener('abort', onCallerAbort);
      }
    },
  };
}

function declaresGeminiProtocol(raw) {
  if (!raw || typeof raw !== 'object') return false;
  const candidates = [
    raw.format,
    raw.protocol,
    raw.api_protocol,
    raw.apiProtocol,
    raw.api_format,
    raw.apiFormat,
    raw.driver,
  ];
  for (const candidate of candidates) {
    if (typeof candidate !== 'string') continue;
    const normalized = candidate.trim().toLowerCase();
    if (normalized === 'gemini' || normalized.startsWith('gemini/')) return true;
  }
  return raw.gemini_protocol === true || raw.geminiProtocol === true;
}

export function isApiProtocol(value) {
  return typeof value === 'string' && PROTOCOL_SET.has(value);
}

export function normalizeReasoningEffort(value) {
  if (typeof value !== 'string') return undefined;
  const normalized = value.trim().toLowerCase();
  return EFFORT_SET.has(normalized) ? normalized : undefined;
}

function normalizeEffortList(rawList) {
  if (!Array.isArray(rawList)) return [];
  const out = [];
  for (const item of rawList) {
    const candidate =
      item && typeof item === 'object'
        ? (item.effort ?? item.level ?? item.value ?? item.id)
        : item;
    const normalized = normalizeReasoningEffort(candidate);
    if (normalized && !out.includes(normalized)) out.push(normalized);
  }
  return out;
}

export function resolveModelReasoningOptions(entry) {
  if (!entry || typeof entry !== 'object') {
    return {
      supportsReasoning: false,
      canDisable: false,
      mode: 'none',
      tiers: [],
      efforts: [],
      defaultEffort: undefined,
      forced: false,
    };
  }

  const policy = entry.thinkingPolicy ?? entry.thinking_policy ?? null;
  const config = entry.thinkingConfig ?? entry.thinking_config ?? null;
  const rawReasoningConfig = entry.reasoningConfig ?? entry.reasoning_config ?? null;
  const reasoningConfig = isPlainObject(rawReasoningConfig) ? rawReasoningConfig : null;
  const params = entry.modelParams ?? entry.model_params ?? null;
  const isReasoning = Boolean(entry.isReasoning ?? entry.is_reasoning ?? false);

  const policyMode =
    typeof policy === 'string'
      ? policy.trim().toLowerCase()
      : typeof policy?.mode === 'string'
        ? policy.mode.trim().toLowerCase()
        : typeof policy?.type === 'string'
          ? policy.type.trim().toLowerCase()
          : '';
  const reasoningMode =
    typeof reasoningConfig?.mode === 'string'
      ? reasoningConfig.mode.trim().toLowerCase()
      : typeof reasoningConfig?.type === 'string'
        ? reasoningConfig.type.trim().toLowerCase()
        : '';
  const effectiveMode = policyMode || reasoningMode;

  const hasPolicyDisable =
    policyMode === 'never' ||
    policyMode === 'disabled' ||
    policyMode === 'off' ||
    policyMode === 'none' ||
    policy?.enabled === false;
  const hasPolicyEnable =
    policy?.enabled === true ||
    policyMode === 'always' ||
    policyMode === 'required' ||
    policyMode === 'forced' ||
    policyMode === 'optional' ||
    policyMode === 'adaptive' ||
    policyMode === 'auto' ||
    policyMode === 'configurable' ||
    policyMode === 'enabled' ||
    policyMode === 'on' ||
    isPlainObject(policy?.levels);

  if (
    hasPolicyDisable ||
    (!hasPolicyEnable &&
      (reasoningMode === 'never' ||
        reasoningMode === 'disabled' ||
        reasoningMode === 'off' ||
        reasoningMode === 'none' ||
        reasoningConfig?.enabled === false))
  ) {
    return {
      supportsReasoning: false,
      canDisable: false,
      mode: 'none',
      tiers: [],
      efforts: [],
      defaultEffort: undefined,
      forced: false,
    };
  }

  const policyHasAllowNone =
    policy?.allow_none !== undefined || policy?.allowNone !== undefined;
  const forced =
    effectiveMode === 'always' ||
    effectiveMode === 'required' ||
    effectiveMode === 'forced' ||
    policy?.required === true ||
    policy?.allow_none === false ||
    policy?.allowNone === false ||
    (!policyHasAllowNone &&
      (reasoningConfig?.required === true ||
        reasoningConfig?.allow_none === false ||
        reasoningConfig?.allowNone === false));

  const configuredDefault = normalizeReasoningEffort(
    config?.effort ??
      policy?.default_effort ??
      policy?.defaultEffort ??
      reasoningConfig?.default_effort ??
      reasoningConfig?.defaultEffort ??
      reasoningConfig?.effort ??
      reasoningConfig?.default ??
      params?.reasoning_effort ??
      params?.reasoningEffort ??
      params?.effort,
  );

  const rawLevels = isPlainObject(policy?.levels)
    ? policy.levels
    : isPlainObject(reasoningConfig?.levels)
      ? reasoningConfig.levels
      : null;
  const levelOwner = isPlainObject(policy?.levels) ? policy : reasoningConfig;

  if (rawLevels) {
    const unique = new Set();
    for (const spec of Object.values(rawLevels)) {
      if (!spec || typeof spec !== 'object') continue;
      const effort = normalizeReasoningEffort(spec.effort);
      if (effort) unique.add(effort);
    }
    if (unique.size > 0) {
      const sorted = REASONING_EFFORTS.filter((e) => unique.has(e));
      const hasExplicitNone = sorted.includes('none');
      const canDisable =
        !forced &&
        (hasExplicitNone ||
          levelOwner?.allow_none === true ||
          levelOwner?.allowNone === true);
      const nonNone = sorted.filter((e) => e !== 'none');
      const tiers = nonNone.length > 0 ? nonNone : [...DEFAULT_REASONING_TIERS];
      const efforts = canDisable ? ['none', ...tiers] : [...tiers];
      const defaultLevelKey = levelOwner?.default_level ?? levelOwner?.defaultLevel;
      const fromDefaultLevel =
        typeof defaultLevelKey === 'string'
          ? normalizeReasoningEffort(rawLevels[defaultLevelKey]?.effort)
          : undefined;
      const defaultEffort =
        (fromDefaultLevel && efforts.includes(fromDefaultLevel) ? fromDefaultLevel : undefined) ??
        (configuredDefault && efforts.includes(configuredDefault) ? configuredDefault : undefined) ??
        efforts[efforts.length - 1];
      const mode = effectiveMode === 'fixed' || (tiers.length <= 1 && !canDisable) ? 'fixed' : 'tiers';
      return {
        supportsReasoning: true,
        canDisable,
        mode,
        tiers,
        efforts,
        defaultEffort,
        forced,
      };
    }
  }

  let explicitTiers = [];
  for (const candidate of [
    policy?.tiers,
    policy?.efforts,
    policy?.supported_efforts,
    policy?.supportedEfforts,
    reasoningConfig?.efforts,
    reasoningConfig?.tiers,
    reasoningConfig?.supported_efforts,
    reasoningConfig?.supportedEfforts,
    params?.reasoning_efforts,
    params?.reasoningEfforts,
    params?.supported_efforts,
    params?.supportedEfforts,
  ]) {
    const normalized = normalizeEffortList(candidate);
    if (normalized.length > 0) {
      explicitTiers = normalized;
      break;
    }
  }

  const impliedReasoning =
    isReasoning ||
    forced ||
    effectiveMode === 'optional' ||
    effectiveMode === 'adaptive' ||
    effectiveMode === 'auto' ||
    effectiveMode === 'configurable' ||
    effectiveMode === 'enabled' ||
    effectiveMode === 'on' ||
    policy?.enabled === true ||
    reasoningConfig?.enabled === true ||
    explicitTiers.length > 0 ||
    configuredDefault !== undefined;

  if (!impliedReasoning) {
    return {
      supportsReasoning: false,
      canDisable: false,
      mode: 'none',
      tiers: [],
      efforts: [],
      defaultEffort: undefined,
      forced: false,
    };
  }

  const hasExplicitNone = explicitTiers.includes('none');
  const canDisable =
    !forced &&
    (hasExplicitNone ||
      policy?.allow_none === true ||
      policy?.allowNone === true ||
      reasoningConfig?.allow_none === true ||
      reasoningConfig?.allowNone === true ||
      effectiveMode === 'optional' ||
      effectiveMode === 'adaptive' ||
      effectiveMode === 'configurable' ||
      configuredDefault === 'none');

  let tiers;
  let efforts;
  let defaultEffort;

  if (explicitTiers.length > 0) {
    const sortedExplicit = REASONING_EFFORTS.filter((e) => explicitTiers.includes(e));
    const nonNone = sortedExplicit.filter((e) => e !== 'none');
    tiers = nonNone.length > 0 ? nonNone : [...DEFAULT_REASONING_TIERS];
    efforts = canDisable ? ['none', ...tiers] : [...tiers];
    defaultEffort =
      (configuredDefault && efforts.includes(configuredDefault) ? configuredDefault : undefined) ??
      (tiers.includes('high') ? 'high' : tiers[tiers.length - 1]);
  } else {
    const effectiveDefault =
      configuredDefault && (configuredDefault !== 'none' || canDisable)
        ? configuredDefault
        : 'high';
    const baseTiers =
      effectiveDefault !== 'none' && !DEFAULT_REASONING_TIERS.includes(effectiveDefault)
        ? REASONING_EFFORTS.filter(
            (e) => e !== 'none' && (e === effectiveDefault || DEFAULT_REASONING_TIERS.includes(e)),
          )
        : [...DEFAULT_REASONING_TIERS];
    tiers = baseTiers;
    efforts = canDisable ? ['none', ...tiers] : [...tiers];
    defaultEffort = effectiveDefault;
  }

  const mode = effectiveMode === 'fixed' || (tiers.length === 1 && !canDisable) ? 'fixed' : 'tiers';

  return {
    supportsReasoning: true,
    canDisable,
    mode,
    tiers,
    efforts,
    defaultEffort,
    forced,
  };
}

export function protocolShortLabel(format) {
  switch (format) {
    case 'anthropic/messages':
      return 'Anthropic';
    case 'openai/chat-completions':
      return 'Chat Completions';
    case 'openai/responses':
      return 'Responses';
    case 'gemini':
      return 'Gemini';
    default:
      return nonEmptyString(format) || 'Chat Completions';
  }
}

function parseTierTokens(preferredTier) {
  if (typeof preferredTier === 'number') return positiveInt(preferredTier);
  if (typeof preferredTier !== 'string') return null;
  const trimmed = preferredTier.trim().toLowerCase();
  if (!trimmed) return null;
  const match = /^(\d+(?:\.\d+)?)\s*([km])?$/.exec(trimmed);
  if (!match) return null;
  const base = Number(match[1]);
  if (!Number.isFinite(base) || base <= 0) return null;
  const unit = match[2];
  if (unit === 'm') return Math.round(base * 1_000_000);
  if (unit === 'k') return Math.round(base * 1_000);
  return Math.trunc(base);
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function extractContextToken(item) {
  if (isPlainObject(item)) {
    return positiveInt(item.token_count ?? item.tokenCount);
  }
  return positiveInt(item);
}

function parseContextConfig(raw) {
  if (!isPlainObject(raw)) {
    return { contextConfig: null, available: [], defaultWindow: null };
  }
  const contextConfig = isPlainObject(raw.context_config)
    ? raw.context_config
    : isPlainObject(raw.contextConfig)
      ? raw.contextConfig
      : null;

  const availableSet = new Set();
  let mapDefault = null;

  const rawAvail =
    raw.available_context_windows ??
    raw.availableContextWindows ??
    contextConfig?.available_context_windows ??
    contextConfig?.availableContextWindows ??
    contextConfig?.tiers ??
    contextConfig?.windows;

  if (Array.isArray(rawAvail)) {
    for (const item of rawAvail) {
      const tokens = extractContextToken(item);
      if (tokens !== null) availableSet.add(tokens);
      if (
        mapDefault === null &&
        isPlainObject(item) &&
        (item.is_default === true || item.isDefault === true) &&
        tokens !== null
      ) {
        mapDefault = tokens;
      }
    }
  }

  if (contextConfig) {
    const collectFromMap = !Array.isArray(rawAvail) || availableSet.size === 0;
    for (const val of Object.values(contextConfig)) {
      if (!isPlainObject(val)) continue;
      const tokens = positiveInt(val.token_count ?? val.tokenCount);
      if (tokens === null) continue;
      if (collectFromMap) availableSet.add(tokens);
      if (
        mapDefault === null &&
        (val.is_default === true || val.isDefault === true) &&
        availableSet.has(tokens)
      ) {
        mapDefault = tokens;
      }
    }
  }

  const available = [...availableSet].sort((a, b) => a - b);
  const defaultWindow =
    positiveInt(raw.default_context_window) ??
    positiveInt(raw.defaultContextWindow) ??
    positiveInt(contextConfig?.default_context_window) ??
    positiveInt(contextConfig?.defaultContextWindow) ??
    positiveInt(contextConfig?.default) ??
    mapDefault;

  return { contextConfig, available, defaultWindow };
}

export function resolveModelContextWindow(entry, preferredTier) {
  if (!entry || typeof entry !== 'object') return DEFAULT_CONTEXT_WINDOW;
  const { available, defaultWindow: parsedDefault } = parseContextConfig(entry);

  const defaultWindow =
    parsedDefault ??
    positiveInt(entry.contextWindow) ??
    positiveInt(entry.context_window) ??
    positiveInt(entry.maxInputTokens) ??
    positiveInt(entry.max_input_tokens) ??
    available[0] ??
    DEFAULT_CONTEXT_WINDOW;

  const requested = parseTierTokens(preferredTier);
  if (requested === null) return defaultWindow;

  if (available.length > 0) {
    if (available.includes(requested)) return requested;
    const labelMatch = available.find(
      (n) => formatContextWindow(n).toLowerCase() === String(preferredTier).trim().toLowerCase(),
    );
    if (labelMatch !== undefined) return labelMatch;
    const smaller = available.filter((n) => n <= requested);
    if (smaller.length > 0) return smaller[smaller.length - 1];
    return available[0];
  }

  const maxInput = positiveInt(entry.maxInputTokens ?? entry.max_input_tokens);
  return maxInput !== null ? Math.min(requested, maxInput) : requested;
}

export function formatContextWindow(tokens) {
  const num = positiveInt(tokens);
  if (num === null) return '';
  if (num >= 1_000_000) {
    const m = Math.round((num / 1_000_000) * 10) / 10;
    return `${Number.isInteger(m) ? m : m}M`;
  }
  if (num >= 1_000) {
    if (num >= 10_000) return `${Math.round(num / 1_000)}K`;
    const k = Math.round((num / 1_000) * 10) / 10;
    return `${Number.isInteger(k) ? k : k}K`;
  }
  return String(num);
}

export function formatBillingRate(rate, locale = 'zh') {
  if (typeof rate !== 'number' || !Number.isFinite(rate)) return '';
  if (rate === 0) return locale === 'en' ? 'Free' : '免费';
  const rounded = Number(rate.toFixed(4));
  return `${rounded}x`;
}

function pickLocalizedText(value, locale = 'zh') {
  if (typeof value === 'string') return value.trim();
  if (!value || typeof value !== 'object' || Array.isArray(value)) return '';
  const keys =
    locale === 'en'
      ? ['en', 'en-US', 'en_US', 'zh', 'zh-CN', 'zh_CN']
      : ['zh', 'zh-CN', 'zh_CN', 'en', 'en-US', 'en_US'];
  for (const key of keys) {
    const text = nonEmptyString(value[key]);
    if (text) return text;
  }
  for (const val of Object.values(value)) {
    const text = nonEmptyString(val);
    if (text) return text;
  }
  return '';
}

export function formatModelDisplayName(entry, locale = 'zh') {
  if (!entry || typeof entry !== 'object') return '';
  const i18nName =
    pickLocalizedText(entry.i18n?.displayName ?? entry.i18n?.display_name, locale);
  if (i18nName) return i18nName;
  return (
    pickLocalizedText(entry.displayName, locale) ||
    pickLocalizedText(entry.display_name, locale) ||
    nonEmptyString(entry.shortName) ||
    nonEmptyString(entry.name) ||
    nonEmptyString(entry.key) ||
    nonEmptyString(entry.id)
  );
}

function isPromotionActive(promotion, nowMs = Date.now()) {
  if (!promotion || typeof promotion !== 'object') return false;
  if (promotion.active === false || promotion.enabled === false) return false;
  if (promotion.startAt !== undefined && promotion.startAt !== null) {
    const start = typeof promotion.startAt === 'number' ? promotion.startAt : Date.parse(String(promotion.startAt));
    if (Number.isFinite(start) && nowMs < start) return false;
  }
  if (promotion.endAt !== undefined && promotion.endAt !== null) {
    const end = typeof promotion.endAt === 'number' ? promotion.endAt : Date.parse(String(promotion.endAt));
    if (Number.isFinite(end) && nowMs > end) return false;
  }
  return true;
}

export function resolveModelBadge(entry, locale = 'zh') {
  if (!entry || typeof entry !== 'object') return null;

  const promo = entry.promotion;
  if (promo && isPromotionActive(promo)) {
    const text =
      pickLocalizedText(promo.badge ?? promo.label ?? promo.title ?? promo.text ?? promo.name, locale) ||
      (locale === 'en' ? 'Promo' : '优惠');
    return { text, label: text, tone: 'success', kind: 'promotion' };
  }

  const billingRate =
    typeof entry.billingRate === 'number'
      ? entry.billingRate
      : strictFiniteNumber(entry.priceFactor ?? entry.price_factor);
  const showZero = (entry.showZeroPriceFactor ?? entry.show_zero_price_factor) !== false;
  if (billingRate === 0 && showZero) {
    const text = locale === 'en' ? 'Free' : '免费';
    return { text, label: text, tone: 'success', kind: 'free' };
  }

  if (entry.isNew === true || entry.is_new === true) {
    const text = locale === 'en' ? 'New' : '新';
    return { text, label: text, tone: 'info', kind: 'new' };
  }

  return null;
}

function normalizePromotion(raw) {
  const source =
    raw.promotion ??
    raw.prommotion ??
    raw.off_peak_discount ??
    raw.offPeakDiscount ??
    raw.idle_discount ??
    raw.idleDiscount ??
    raw.discount;

  if (source === undefined || source === null || source === false) return null;
  if (typeof source === 'string') {
    const text = source.trim();
    return text ? { active: true, label: text, badge: text } : null;
  }
  if (typeof source === 'number' && Number.isFinite(source)) {
    const label = `${source}x`;
    return { active: true, discount: source, label, badge: label };
  }
  if (typeof source !== 'object' || Array.isArray(source)) return null;

  const label =
    nonEmptyString(source.label) ||
    nonEmptyString(source.badge) ||
    nonEmptyString(source.title) ||
    nonEmptyString(source.text) ||
    nonEmptyString(source.name);
  const out = {
    active: source.active !== false && source.enabled !== false,
    ...(label ? { label, badge: nonEmptyString(source.badge) || label } : {}),
  };
  const discount = strictFiniteNumber(source.discount ?? source.rate ?? source.factor);
  if (discount !== null) out.discount = discount;
  const priceFactor = strictFiniteNumber(source.price_factor ?? source.priceFactor);
  if (priceFactor !== null) out.priceFactor = priceFactor;
  const originalPriceFactor = strictFiniteNumber(
    source.original_price_factor ?? source.originalPriceFactor,
  );
  if (originalPriceFactor !== null) out.originalPriceFactor = originalPriceFactor;
  if (source.start_at ?? source.startAt) out.startAt = source.start_at ?? source.startAt;
  if (source.end_at ?? source.endAt) out.endAt = source.end_at ?? source.endAt;
  return out;
}

function normalizeSubtaskRouting(rawRouting, modelByKey) {
  if (!rawRouting || typeof rawRouting !== 'object' || Array.isArray(rawRouting)) return {};
  const result = {};
  for (const [purpose, rawRoute] of Object.entries(rawRouting)) {
    const cleanPurpose = nonEmptyString(purpose);
    if (!cleanPurpose || rawRoute === null || rawRoute === undefined) continue;

    if (typeof rawRoute === 'string') {
      const target = rawRoute.trim();
      if (!target || target.toLowerCase() === 'gemini') continue;
      if (modelByKey.get(target)?.format === 'gemini') continue;
      result[cleanPurpose] = target;
      continue;
    }

    if (typeof rawRoute !== 'object' || Array.isArray(rawRoute)) continue;
    if (rawRoute.enable === false || rawRoute.enabled === false) continue;
    if (declaresGeminiProtocol(rawRoute)) continue;

    const modelKey = nonEmptyString(rawRoute.model ?? rawRoute.key ?? rawRoute.id);
    if (modelKey && modelByKey.get(modelKey)?.format === 'gemini') continue;
    result[cleanPurpose] = { ...rawRoute };
  }
  return result;
}

function normalizeModalityToken(token) {
  if (typeof token !== 'string') return null;
  switch (token.trim().toLowerCase()) {
    case 'text':
    case 'txt':
      return 'text';
    case 'image':
    case 'images':
    case 'img':
    case 'vision':
    case 'vl':
    case 'picture':
    case 'photo':
      return 'image';
    case 'audio':
    case 'sound':
    case 'speech':
    case 'voice':
      return 'audio';
    case 'video':
    case 'videos':
      return 'video';
    case 'pdf':
    case 'document':
    case 'documents':
      return 'pdf';
    default:
      return null;
  }
}

function parseModalityCollection(value) {
  const modalities = new Set();
  const explicitFalse = new Set();
  if (Array.isArray(value)) {
    for (const item of value) {
      const normalized = normalizeModalityToken(item);
      if (normalized) modalities.add(normalized);
    }
    return { present: modalities.size > 0, modalities, explicitFalse };
  }
  if (isPlainObject(value)) {
    let found = false;
    for (const [rawKey, rawFlag] of Object.entries(value)) {
      const normalized = normalizeModalityToken(rawKey);
      if (!normalized || typeof rawFlag !== 'boolean') continue;
      found = true;
      if (rawFlag) modalities.add(normalized);
      else explicitFalse.add(normalized);
    }
    return { present: found, modalities, explicitFalse };
  }
  return { present: false, modalities, explicitFalse };
}

function normalizedModelIdForModalities(entry) {
  const rawId = nonEmptyString(entry?.key ?? entry?.id ?? entry?.model).toLowerCase();
  if (!rawId) return '';
  const slash = rawId.lastIndexOf('/');
  return slash >= 0 ? rawId.slice(slash + 1) : rawId;
}

function lookupKnownModelModalities(entry) {
  const modelId = normalizedModelIdForModalities(entry);
  if (!modelId) return { matched: false, modalities: [] };
  const found = new Set();
  let matched = false;
  for (const [re, mods] of KNOWN_MODEL_MODALITIES) {
    if (re.test(modelId)) {
      matched = true;
      for (const m of mods) found.add(m);
    }
  }
  for (const [re, mods] of MODEL_MODALITY_NAME_CUES) {
    if (re.test(modelId)) {
      matched = true;
      for (const m of mods) found.add(m);
    }
  }
  return { matched, modalities: [...found] };
}

function pickStructuredModalities(candidates) {
  for (const candidate of candidates) {
    const parsed = parseModalityCollection(candidate);
    if (parsed.present) return parsed;
  }
  return { present: false, modalities: new Set(), explicitFalse: new Set() };
}

export function resolveModelModalities(entry) {
  if (!entry || typeof entry !== 'object') {
    return {
      input: ['text'],
      output: ['text'],
      capabilities: { text: true, image: false, audio: false, video: false, pdf: false },
      source: 'default',
    };
  }

  const parsedStructuredInput = pickStructuredModalities([
    entry.input_modalities,
    entry.inputModalities,
    entry.modalities?.input,
    entry.capabilities?.input,
  ]);
  const hasUpstreamStructured =
    parsedStructuredInput.present &&
    (entry.modalitySource === 'upstream' || entry.modalitySource === undefined);

  const flatImage =
    entry.is_vl === true ||
    entry.isVl === true ||
    entry.is_vision === true ||
    entry.isVision === true ||
    entry.vision === true ||
    entry.supports_images === true ||
    entry.supportsImages === true ||
    entry.supports_vision === true ||
    entry.supportsVision === true ||
    entry.image === true ||
    entry.images === true ||
    entry.capabilities?.image === true ||
    entry.capabilities?.images === true ||
    entry.capabilities?.vision === true;
  const flatAudio =
    entry.is_audio === true ||
    entry.isAudio === true ||
    entry.supports_audio === true ||
    entry.supportsAudio === true ||
    entry.audio === true ||
    entry.capabilities?.audio === true;
  const flatVideo =
    entry.is_video === true ||
    entry.isVideo === true ||
    entry.supports_video === true ||
    entry.supportsVideo === true ||
    entry.video === true ||
    entry.capabilities?.video === true;
  const flatPdf =
    entry.is_pdf === true ||
    entry.isPdf === true ||
    entry.supports_pdf === true ||
    entry.supportsPdf === true ||
    entry.pdf === true ||
    entry.capabilities?.pdf === true;
  const anyFlatTrue = flatImage || flatAudio || flatVideo || flatPdf;

  const inputSet = new Set();
  let source;
  if (hasUpstreamStructured) {
    for (const m of parsedStructuredInput.modalities) inputSet.add(m);
    if (!parsedStructuredInput.explicitFalse.has('text')) {
      inputSet.add('text');
    }
    source = 'upstream';
  } else {
    inputSet.add('text');
    for (const m of parsedStructuredInput.modalities) inputSet.add(m);
    if (flatImage) inputSet.add('image');
    if (flatAudio) inputSet.add('audio');
    if (flatVideo) inputSet.add('video');
    if (flatPdf) inputSet.add('pdf');
    const known = lookupKnownModelModalities(entry);
    for (const m of known.modalities) inputSet.add(m);
    source = known.matched ? 'known' : anyFlatTrue ? 'flat' : 'default';
  }

  let input = INPUT_MODALITY_ORDER.filter((m) => inputSet.has(m));
  if (input.length === 0) {
    input = ['text'];
    inputSet.add('text');
  }

  const parsedStructuredOutput = pickStructuredModalities([
    entry.output_modalities,
    entry.outputModalities,
    entry.modalities?.output,
    entry.capabilities?.output,
  ]);
  let output = parsedStructuredOutput.present
    ? OUTPUT_MODALITY_ORDER.filter((m) => parsedStructuredOutput.modalities.has(m))
    : ['text'];
  if (output.length === 0) output = ['text'];

  return {
    input,
    output,
    capabilities: {
      text: inputSet.has('text'),
      image: inputSet.has('image'),
      audio: inputSet.has('audio'),
      video: inputSet.has('video'),
      pdf: inputSet.has('pdf'),
    },
    source,
  };
}

export function toDshInputModalities(entry) {
  const resolved = resolveModelModalities(entry);
  const filtered = DSH_INPUT_MODALITIES.filter((m) => resolved.input.includes(m));
  return filtered.length > 0 ? filtered : ['text'];
}

export function formatModelModalityLabel(entryOrModalities, locale = 'zh') {
  let rawInput;
  if (Array.isArray(entryOrModalities)) {
    rawInput = entryOrModalities;
  } else if (Array.isArray(entryOrModalities?.input)) {
    rawInput = entryOrModalities.input;
  } else {
    rawInput = resolveModelModalities(entryOrModalities).input;
  }
  const normalized = new Set();
  for (const item of rawInput) {
    const token = normalizeModalityToken(item);
    if (token && token !== 'text') normalized.add(token);
  }
  const order = ['image', 'audio', 'video', 'pdf'].filter((m) => normalized.has(m));
  if (order.length === 0) return locale === 'en' ? 'Text only' : '仅文本';
  const labels =
    locale === 'en'
      ? { image: 'Vision', audio: 'Audio', video: 'Video', pdf: 'PDF' }
      : { image: '识图', audio: '音频', video: '视频', pdf: 'PDF' };
  return order.map((m) => labels[m]).join('/');
}

function normalizeHydratedEntry(item) {
  const resolvedModalities = resolveModelModalities(item);
  return {
    ...item,
    isVl: resolvedModalities.capabilities.image,
    supportsImages: resolvedModalities.capabilities.image,
    supportsAudio: resolvedModalities.capabilities.audio,
    supportsVideo: resolvedModalities.capabilities.video,
    supportsPdf: resolvedModalities.capabilities.pdf,
    inputModalities: [...resolvedModalities.input],
    outputModalities: [...resolvedModalities.output],
    modalities: {
      input: [...resolvedModalities.input],
      output: [...resolvedModalities.output],
    },
    capabilities: { ...resolvedModalities.capabilities },
    modalitySource: resolvedModalities.source,
  };
}

export function describeModel(entry, contextWindowOverride, locale = 'zh') {
  const format = entry?.format ?? 'openai/chat-completions';
  const contextWindow = resolveModelContextWindow(entry, contextWindowOverride);
  const billingRate =
    typeof entry?.billingRate === 'number'
      ? entry.billingRate
      : strictFiniteNumber(entry?.priceFactor ?? entry?.price_factor);
  const originalBillingRate =
    typeof entry?.originalBillingRate === 'number'
      ? entry.originalBillingRate
      : strictFiniteNumber(entry?.originalPriceFactor ?? entry?.original_price_factor);
  const resolvedModalities = resolveModelModalities(entry);

  return {
    id: entry?.id ?? entry?.key ?? '',
    key: entry?.key ?? entry?.id ?? '',
    displayName: formatModelDisplayName(entry, locale),
    description: pickLocalizedText(entry?.i18n?.description ?? entry?.description, locale),
    format,
    protocol: format,
    protocolLabel: protocolShortLabel(format),
    contextWindow,
    contextWindowLabel: formatContextWindow(contextWindow),
    availableContextWindows: Array.isArray(entry?.availableContextWindows)
      ? [...entry.availableContextWindows]
      : [],
    maxOutputTokens: positiveInt(entry?.maxOutputTokens ?? entry?.max_output_tokens),
    billingRate,
    billingRateLabel: formatBillingRate(billingRate, locale),
    originalBillingRate,
    badge: resolveModelBadge(entry, locale),
    promotion: entry?.promotion ?? null,
    isVl: resolvedModalities.capabilities.image,
    supportsImages: resolvedModalities.capabilities.image,
    supportsAudio: resolvedModalities.capabilities.audio,
    supportsVideo: resolvedModalities.capabilities.video,
    supportsPdf: resolvedModalities.capabilities.pdf,
    inputModalities: [...resolvedModalities.input],
    outputModalities: [...resolvedModalities.output],
    modalities: {
      input: [...resolvedModalities.input],
      output: [...resolvedModalities.output],
    },
    capabilities: { ...resolvedModalities.capabilities },
    modalityLabel: formatModelModalityLabel(resolvedModalities, locale),
    isReasoning: Boolean(entry?.isReasoning ?? entry?.is_reasoning ?? false),
    reasoning: resolveModelReasoningOptions(entry),
    isDefault: Boolean(entry?.isDefault ?? entry?.is_default ?? false),
    frontier: Boolean(entry?.frontier ?? false),
    isNew: Boolean(entry?.isNew ?? entry?.is_new ?? false),
    tags: Array.isArray(entry?.tags) ? [...entry.tags] : [],
  };
}

export function parseChatModesV2Payload(payload, opts = {}) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload) || !Array.isArray(payload.catalog)) {
    throw new QwenAuthError(
      CATALOG_SCHEMA_INVALID,
      'chat-modes-v2 payload must be an object with a catalog array',
    );
  }

  const seen = new Set();
  const models = [];
  const modelByKey = new Map();

  for (const raw of payload.catalog) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue;
    if (raw.enable === false || raw.enabled === false) continue;

    const key = nonEmptyString(raw.key ?? raw.id);
    if (!key || seen.has(key)) continue;
    seen.add(key);

    const format = declaresGeminiProtocol(raw)
      ? 'gemini'
      : isApiProtocol(raw.format)
        ? raw.format
        : 'openai/chat-completions';

    const {
      contextConfig,
      available: availableContextWindows,
      defaultWindow: parsedDefaultContextWindow,
    } = parseContextConfig(raw);

    const defaultContextWindow =
      parsedDefaultContextWindow ??
      positiveInt(raw.context_window) ??
      positiveInt(raw.contextWindow) ??
      positiveInt(raw.max_input_tokens) ??
      positiveInt(raw.maxInputTokens) ??
      availableContextWindows[0] ??
      DEFAULT_CONTEXT_WINDOW;

    const maxInputTokens =
      positiveInt(raw.max_input_tokens) ??
      positiveInt(raw.maxInputTokens) ??
      positiveInt(contextConfig?.max_input_tokens) ??
      positiveInt(contextConfig?.maxInputTokens) ??
      defaultContextWindow;

    const maxOutputTokens =
      positiveInt(raw.max_output_tokens) ??
      positiveInt(raw.maxOutputTokens) ??
      positiveInt(contextConfig?.max_output_tokens) ??
      positiveInt(contextConfig?.maxOutputTokens);

    const rawI18n = raw.i18n && typeof raw.i18n === 'object' && !Array.isArray(raw.i18n) ? raw.i18n : null;
    const i18nDisplayName = rawI18n?.display_name ?? rawI18n?.displayName;
    const displayName =
      pickLocalizedText(i18nDisplayName) ||
      nonEmptyString(raw.display_name) ||
      nonEmptyString(raw.displayName) ||
      nonEmptyString(raw.name) ||
      key;

    const modelParams =
      raw.model_params && typeof raw.model_params === 'object' && !Array.isArray(raw.model_params)
        ? raw.model_params
        : raw.modelParams && typeof raw.modelParams === 'object' && !Array.isArray(raw.modelParams)
          ? raw.modelParams
          : null;

    const thinkingConfig =
      raw.thinking_config && typeof raw.thinking_config === 'object' && !Array.isArray(raw.thinking_config)
        ? raw.thinking_config
        : raw.thinkingConfig && typeof raw.thinkingConfig === 'object' && !Array.isArray(raw.thinkingConfig)
          ? raw.thinkingConfig
          : null;

    const reasoningConfig = isPlainObject(raw.reasoning_config)
      ? raw.reasoning_config
      : isPlainObject(raw.reasoningConfig)
        ? raw.reasoningConfig
        : null;

    const harnessConfig = isPlainObject(raw.harness_config)
      ? raw.harness_config
      : isPlainObject(raw.harnessConfig)
        ? raw.harnessConfig
        : null;
    const harnessResponsesTextCandidate =
      harnessConfig && (harnessConfig.schema_version ?? harnessConfig.schemaVersion) === 1
        ? (harnessConfig.responses_reasoning_text ?? harnessConfig.responsesReasoningText)
        : undefined;
    const harnessResponsesText =
      typeof harnessResponsesTextCandidate === 'boolean'
        ? harnessResponsesTextCandidate
        : undefined;

    const rawStateless =
      raw.stateless_reasoning_summary ??
      raw.statelessReasoningSummary ??
      modelParams?.stateless_reasoning_summary ??
      modelParams?.statelessReasoningSummary;
    const rawResponsesText =
      raw.responses_reasoning_text ??
      raw.responsesReasoningText ??
      harnessResponsesText ??
      modelParams?.responses_reasoning_text ??
      modelParams?.responsesReasoningText;

    let statelessReasoningSummary =
      typeof rawStateless === 'boolean'
        ? rawStateless
        : format === 'openai/responses' && (KIMI_MODEL_RE.test(key) || KIMI_MODEL_RE.test(displayName));
    let responsesReasoningText = Boolean(rawResponsesText);
    if (statelessReasoningSummary && responsesReasoningText) {
      responsesReasoningText = false;
    }

    const priceFactor = strictFiniteNumber(raw.price_factor ?? raw.priceFactor);
    const originalPriceFactor = strictFiniteNumber(
      raw.original_price_factor ?? raw.originalPriceFactor,
    );
    const showZeroPriceFactor =
      (raw.show_zero_price_factor ?? raw.showZeroPriceFactor) === false ? false : true;
    const tags = Array.isArray(raw.tags)
      ? raw.tags.map((t) => nonEmptyString(t)).filter(Boolean)
      : [];

    const resolvedModalities = resolveModelModalities(raw);
    const entry = {
      id: key,
      key,
      format,
      displayName,
      ...(rawI18n ? { i18n: { ...rawI18n } } : {}),
      description: nonEmptyString(raw.description ?? raw.desc),
      contextConfig,
      availableContextWindows,
      defaultContextWindow,
      contextWindow: defaultContextWindow,
      maxInputTokens,
      maxOutputTokens,
      thinkingPolicy: raw.thinking_policy ?? raw.thinkingPolicy ?? null,
      thinkingConfig,
      reasoningConfig,
      thinkingEffort: normalizeReasoningEffort(
        thinkingConfig?.effort ??
          reasoningConfig?.default_effort ??
          reasoningConfig?.defaultEffort ??
          reasoningConfig?.effort ??
          reasoningConfig?.default,
      ),
      modelParams,
      priceFactor,
      billingRate: priceFactor,
      originalPriceFactor,
      originalBillingRate: originalPriceFactor,
      promotion: normalizePromotion(raw),
      isVl: resolvedModalities.capabilities.image,
      supportsImages: resolvedModalities.capabilities.image,
      supportsAudio: resolvedModalities.capabilities.audio,
      supportsVideo: resolvedModalities.capabilities.video,
      supportsPdf: resolvedModalities.capabilities.pdf,
      inputModalities: [...resolvedModalities.input],
      outputModalities: [...resolvedModalities.output],
      modalities: {
        input: [...resolvedModalities.input],
        output: [...resolvedModalities.output],
      },
      capabilities: { ...resolvedModalities.capabilities },
      modalitySource: resolvedModalities.source,
      isReasoning: Boolean(raw.is_reasoning ?? raw.isReasoning ?? false),
      isDefault: Boolean(raw.is_default ?? raw.isDefault ?? false),
      frontier: Boolean(raw.frontier ?? raw.is_frontier ?? raw.isFrontier ?? false),
      isNew: Boolean(raw.is_new ?? raw.isNew ?? false),
      showZeroPriceFactor,
      tags,
      statelessReasoningSummary,
      responsesReasoningText,
    };

    models.push(entry);
    modelByKey.set(key, entry);
  }

  const subtaskRouting = normalizeSubtaskRouting(
    payload.subtask_routing ?? payload.subtaskRouting,
    modelByKey,
  );

  return {
    schemaVersion: payload.schema_version ?? payload.schemaVersion ?? CHAT_MODES_V2_SCHEMA_VERSION,
    ...(opts.siteId ? { siteId: opts.siteId } : {}),
    models,
    subtaskRouting,
    fetchedAt: opts.fetchedAt ?? null,
    etag: opts.etag ?? null,
  };
}

export async function fetchChatModesV2({
  siteId,
  endpoint,
  token,
  headers,
  fetchImpl,
  timeoutMs = 15_000,
  signal,
} = {}) {
  const base = stripTrailingSlashes(endpoint);
  if (!base) {
    throw new QwenAuthError(ErrorCode.API_ERROR, 'chat-modes-v2 endpoint is required');
  }

  const reqHeaders = headers
    ? { ...headers }
    : {
        Accept: 'application/json',
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
        'User-Agent': 'dsh-qwen-connect',
      };

  const doFetch = fetchImpl ?? globalThis.fetch;
  if (typeof doFetch !== 'function') {
    throw new QwenAuthError(ErrorCode.API_ERROR, 'fetch implementation is unavailable');
  }

  const url = `${base}${CHAT_MODES_V2_PATH}`;
  const { signal: combinedSignal, cleanup } = combineTimeoutAndSignal(timeoutMs, signal);

  try {
    const res = await doFetch(url, {
      method: 'GET',
      headers: reqHeaders,
      signal: combinedSignal,
    });

    if (res.status === 401 || res.status === 403) {
      const bodyText = await readBoundedResponseText(res, { maxBytes: 4096, signal: combinedSignal }).catch(
        () => '',
      );
      throw new QwenAuthError(
        ErrorCode.API_UNAUTHORIZED,
        redactSecrets(`chat-modes-v2 rejected with HTTP ${res.status}${bodyText ? `: ${bodyText}` : ''}`),
      );
    }

    if (!res.ok) {
      const bodyText = await readBoundedResponseText(res, { maxBytes: 4096, signal: combinedSignal }).catch(
        () => '',
      );
      throw new QwenAuthError(
        ErrorCode.API_ERROR,
        redactSecrets(`chat-modes-v2 failed with HTTP ${res.status}${bodyText ? `: ${bodyText}` : ''}`),
      );
    }

    const rawText = await readBoundedResponseText(res, {
      maxBytes: MAX_CATALOG_BYTES,
      signal: combinedSignal,
    });
    let payload;
    try {
      payload = JSON.parse(rawText);
    } catch (cause) {
      throw new QwenAuthError(
        CATALOG_SCHEMA_INVALID,
        redactSecrets(`chat-modes-v2 returned invalid JSON: ${formatErrorChain(cause)}`),
        { cause },
      );
    }

    const etag = res.headers?.get?.('etag') ?? null;
    return parseChatModesV2Payload(payload, { siteId, etag, fetchedAt: Date.now() });
  } catch (err) {
    if (err instanceof QwenAuthError) throw err;
    throw new QwenAuthError(
      ErrorCode.API_ERROR,
      redactSecrets(`chat-modes-v2 request failed: ${formatErrorChain(err)}`),
      { cause: err, retryable: true },
    );
  } finally {
    cleanup();
  }
}

export function createSiteCatalog({
  siteId,
  resolveAuth,
  fetchForEndpoint,
  buildHeaders,
  onChanged,
  logger,
  persistence = null,
  ttlMs = 300_000,
  retryBaseMs = 5_000,
  now = () => Date.now(),
} = {}) {
  let snapshot = null;
  let meta = {
    source: 'empty',
    fetchedAt: null,
    stale: false,
    error: null,
    kind: null,
    count: 0,
    nextRefreshInMs: 0,
  };
  // 启动秒级水合：从本机非敏感磁盘缓存加载上次已知模型目录（标记 stale=true，
  // 首次 listModels 立即可见，后台 SWR 刷新对齐上游且仅在变化时广播）。
  if (typeof persistence?.load === 'function') {
    try {
      const hydrated = persistence.load();
      if (hydrated && Array.isArray(hydrated.models) && hydrated.models.length > 0) {
        snapshot = {
          models: hydrated.models.map(normalizeHydratedEntry),
          subtaskRouting:
            hydrated.subtaskRouting && typeof hydrated.subtaskRouting === 'object'
              ? { ...hydrated.subtaskRouting }
              : {},
          fetchedAt: typeof hydrated.fetchedAt === 'number' ? hydrated.fetchedAt : null,
        };
        meta = {
          source: 'cache',
          fetchedAt: snapshot.fetchedAt,
          stale: true,
          error: null,
          kind: null,
          count: snapshot.models.length,
          nextRefreshInMs: 0,
        };
      }
    } catch {
      /* 缓存水合绝不阻断启动 */
    }
  }
  let inFlight = null;
  let generation = 0;
  let disposed = false;
  let activeController = null;
  let failures = 0;
  let nextRetryAt = 0;

  function cloneSnapshot(snap) {
    if (!snap) return null;
    return {
      ...snap,
      models: [...snap.models],
      subtaskRouting: { ...snap.subtaskRouting },
    };
  }

  function currentNextRefreshInMs() {
    const ts = now();
    if (nextRetryAt > ts) return Math.max(0, nextRetryAt - ts);
    if (snapshot && snapshot.fetchedAt !== null) {
      return Math.max(0, ttlMs - (ts - snapshot.fetchedAt));
    }
    return 0;
  }

  function getMeta() {
    return {
      ...meta,
      nextRefreshInMs: currentNextRefreshInMs(),
    };
  }

  function emitChanged(nextSnap) {
    if (typeof onChanged !== 'function') return;
    try {
      onChanged(cloneSnapshot(nextSnap), getMeta());
    } catch (err) {
      logger?.warn?.(redactSecrets(`siteCatalog onChanged failed: ${formatErrorChain(err)}`));
    }
  }

  async function runRefresh() {
    const myGen = generation;
    const controller = new AbortController();
    activeController = controller;

    try {
      const auth = await resolveAuth?.({ signal: controller.signal });
      if (disposed || myGen !== generation) return cloneSnapshot(snapshot);
      if (!auth || !auth.token || !auth.endpoint) {
        throw new QwenAuthError(ErrorCode.CREDENTIALS_MISSING, `Missing auth credentials for site ${siteId ?? ''}`.trim());
      }

      const fetchImpl = typeof fetchForEndpoint === 'function' ? fetchForEndpoint(auth.endpoint) : undefined;
      const headers = typeof buildHeaders === 'function' ? buildHeaders(auth) : auth.headers;
      const parsed = await fetchChatModesV2({
        siteId: auth.siteId ?? siteId,
        endpoint: auth.endpoint,
        token: auth.token,
        headers,
        fetchImpl,
        signal: controller.signal,
      });

      if (disposed || myGen !== generation) return cloneSnapshot(snapshot);

      const fetchedAt = now();
      const nextSnap = {
        ...parsed,
        fetchedAt,
      };
      const changed =
        snapshot === null ||
        !isDeepStrictEqual(
          { models: snapshot.models, subtaskRouting: snapshot.subtaskRouting },
          { models: nextSnap.models, subtaskRouting: nextSnap.subtaskRouting },
        );

      failures = 0;
      nextRetryAt = 0;
      snapshot = nextSnap;
      meta = {
        source: 'upstream',
        fetchedAt,
        stale: false,
        error: null,
        kind: null,
        count: nextSnap.models.length,
        nextRefreshInMs: ttlMs,
      };
      if (typeof persistence?.save === 'function') {
        try {
          persistence.save(snapshot);
        } catch {
          /* ignore */
        }
      }

      if (changed) emitChanged(snapshot);
      return cloneSnapshot(snapshot);
    } catch (err) {
      if (disposed || myGen !== generation) return cloneSnapshot(snapshot);

      failures += 1;
      const backoffMs = Math.min(retryBaseMs * 2 ** Math.min(failures - 1, 5), Math.max(ttlMs, retryBaseMs));
      nextRetryAt = now() + backoffMs;
      const code = err?.code ?? 'API_ERROR';
      const isAuthFailure = code === ErrorCode.API_UNAUTHORIZED || code === ErrorCode.CREDENTIALS_MISSING;
      const message = redactSecrets(formatErrorChain(err));

      if (isAuthFailure) {
        const hadSnapshot = snapshot !== null;
        snapshot = null;
        if (typeof persistence?.clear === 'function') {
          try {
            persistence.clear();
          } catch {
            /* ignore */
          }
        }
        meta = {
          source: 'empty',
          fetchedAt: null,
          stale: false,
          error: message,
          kind: code,
          count: 0,
          nextRefreshInMs: backoffMs,
        };
        if (hadSnapshot) emitChanged(null);
      } else {
        meta = {
          source: snapshot ? 'upstream' : 'empty',
          fetchedAt: snapshot?.fetchedAt ?? null,
          stale: Boolean(snapshot),
          error: message,
          kind: code,
          count: snapshot?.models.length ?? 0,
          nextRefreshInMs: backoffMs,
        };
      }

      logger?.warn?.(redactSecrets(`siteCatalog refresh failed [${siteId ?? 'unknown'}]: ${message}`));
      return cloneSnapshot(snapshot);
    } finally {
      if (activeController === controller) activeController = null;
    }
  }

  function refresh(force = false) {
    if (disposed) return Promise.resolve(null);
    if (inFlight) return inFlight;

    const ts = now();
    if (!force) {
      if (snapshot && !meta.stale && ts - snapshot.fetchedAt < ttlMs) {
        return Promise.resolve(cloneSnapshot(snapshot));
      }
      if (ts < nextRetryAt) {
        return Promise.resolve(cloneSnapshot(snapshot));
      }
    }

    const promise = runRefresh().finally(() => {
      if (inFlight === promise) inFlight = null;
    });
    inFlight = promise;
    return promise;
  }

  function reset() {
    generation += 1;
    if (activeController) {
      activeController.abort(new DOMException('Catalog reset', 'AbortError'));
      activeController = null;
    }
    inFlight = null;
    snapshot = null;
    failures = 0;
    nextRetryAt = 0;
    if (typeof persistence?.clear === 'function') {
      try {
        persistence.clear();
      } catch {
        /* ignore */
      }
    }
    meta = {
      source: 'empty',
      fetchedAt: null,
      stale: false,
      error: null,
      kind: null,
      count: 0,
      nextRefreshInMs: 0,
    };
  }

  return {
    refresh,
    ensureFresh: () => refresh(false),
    getSnapshot: () => cloneSnapshot(snapshot),
    getModels: () => (snapshot ? [...snapshot.models] : []),
    getSubtaskRoute: (purpose) => snapshot?.subtaskRouting?.[purpose] ?? null,
    getMeta,
    hasLoaded: () => snapshot !== null,
    reset,
    dispose() {
      disposed = true;
      reset();
    },
  };
}
