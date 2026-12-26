/**
 * 动态模型目录：向上游拉取真实在售模型，替换静态内置表。
 *
 * ── 为什么现在能做 ────────────────────────────────────────────────
 * README 长期写着「动态模型目录 ❌ 静态内置（/api/v2/model/list 需签名）」。
 * 缺的从来不是签名能力——`signer-session.js` 早就有通用通道
 * `signRequest({ path, method, mode })`，只是没人把它接到这个端点上。
 *
 * 实测（只读 GET、不走推理）：
 *   mode='auth' → `GET {endpoint}/algo/api/v2/model/list` **HTTP 200**，
 *   返回按场景分组的对象 `{chat, developer, assistant, inline, quest, nap,
 *   qwork, experts, qwake, byok_teams, byok_enterprise}`，本账号只有 `qwork`
 *   非空，三条：flash(0.1) / pro(1, 默认) / qwen4-max(0.4, 新, 限时2折)。
 *   静态表里的 `qwen3.8-max-preview` 上游已不再返回——这正是静态表会过期的证据。
 *
 * ── 红线 ──────────────────────────────────────────────────────────
 *   - 拉取失败**绝不抛给宿主**：provider 必须始终有模型（apply() 永不抛）。
 *   - 上游没给的数字一律不编造：price_factor 缺失就不显示倍率，
 *     context_config 缺失才退回实测保守值 MAX_INPUT_TOKENS。
 *   - 只读端点，不构造推理请求，不消耗额度。
 *
 * @module dsh-qwen-connect/model-catalog
 */
import { createSignerSession } from './signer-session.js';
import { resolveGatewayEndpoint, relaxTlsForVpc } from './endpoint.js';
import {
  formatErrorChain,
  redactSecrets,
  readBoundedResponseText,
} from './errors.js';
import {
  MAX_INPUT_TOKENS,
  MAX_OUTPUT_TOKENS,
  setActiveCatalog,
  markCatalogStale,
  getCatalogMeta,
} from './models.js';
import { resolveModelModalities } from './maas-catalog.js';

/** 上游模型目录端点（签名器会自行补 `/algo` 前缀）。 */
export const CATALOG_PATH = '/api/v2/model/list';

/** 成功后的缓存有效期：10 分钟。目录变更以天计，不需要更密。 */
export const CATALOG_TTL_MS = 10 * 60 * 1000;

/** 失败后的重试间隔：1 分钟。避免上游故障时每次读状态都重打。 */
export const CATALOG_RETRY_MS = 60 * 1000;

/** 单次拉取的超时。目录是轻量 JSON，20s 足够。 */
export const CATALOG_TIMEOUT_MS = 20 * 1000;

/**
 * 拉取失败的分类（供上层区分「上游暂时不可用」「服务端错误」「需要重新登录」）。
 *
 *   service-unavailable — 503：上游维护/过载，等退避重试即可，目录保持上一次成功值
 *   server-error        — 其余 5xx：上游内部错误，同上但日志区分
 *   auth                — 401/403：凭据或身份校验失效，重试无用，需重新登录（hint='relogin'）
 *   http-error          — 其余非 2xx（400/404/...）：不猜测原因，原样上报
 */
export const CATALOG_ERROR_KIND = Object.freeze({
  SERVICE_UNAVAILABLE: 'service-unavailable',
  SERVER_ERROR: 'server-error',
  AUTH: 'auth',
  HTTP: 'http-error',
});

/** 403 响应体的实测原文：身份校验失败时重试无效，只能引导重新登录。 */
const IDENTITY_UNVERIFIED_MARKER = 'User identity could not be verified';

/** 分类后的拉取错误：kind/status/hint 供 refresher 与 meta 区分处理。 */
export class CatalogFetchError extends Error {
  /**
   * @param {string} message
   * @param {{ kind: string, status: number|null, hint?: string|null }} meta
   */
  constructor(message, { kind, status = null, hint = null }) {
    super(message);
    this.name = 'CatalogFetchError';
    this.kind = kind;
    this.status = status;
    this.hint = hint;
  }
}

/**
 * 把非 2xx 响应映射成分类型错误（message 保留 `model/list HTTP <status>` 前缀，
 * 既有日志/断言照旧可匹配）。
 *
 * @param {number} status
 * @param {string} [bodyText] 响应体原文（读不到就传空串，不影响分类）
 * @returns {CatalogFetchError}
 */
export function classifyCatalogStatus(status, bodyText = '') {
  const text = typeof bodyText === 'string' ? redactSecrets(bodyText).trim() : '';
  const detail = text === '' ? '' : `: ${text.slice(0, 200)}`;
  if (status === 503) {
    return new CatalogFetchError(`model/list HTTP 503 (service unavailable)${detail}`, {
      kind: CATALOG_ERROR_KIND.SERVICE_UNAVAILABLE,
      status,
    });
  }
  if (status === 401 || status === 403) {
    // 只有实测的「身份未校验」文案才要求重登；其他 403 可能只是权限/额度问题。
    const relogin = status === 401 || text.includes(IDENTITY_UNVERIFIED_MARKER);
    return new CatalogFetchError(
      `model/list HTTP ${status}${relogin ? ' (identity not verified)' : ''}${detail}`,
      { kind: CATALOG_ERROR_KIND.AUTH, status, hint: relogin ? 'relogin' : null },
    );
  }
  if (status >= 500) {
    return new CatalogFetchError(`model/list HTTP ${status} (server error)${detail}`, {
      kind: CATALOG_ERROR_KIND.SERVER_ERROR,
      status,
    });
  }
  return new CatalogFetchError(`model/list HTTP ${status}${detail}`, {
    kind: CATALOG_ERROR_KIND.HTTP,
    status,
  });
}

/**
 * 场景取值优先级。
 *
 * 上游按场景分组返回，千问办公桌面 App 用的是 `qwork`（业务产品
 * `qoder_work`）。其余场景对本账号实测为空，但保留优先级链，
 * 免得上游哪天把模型挪到别的场景就整表拉空。
 */
export const SCENE_PRIORITY = ['qwork', 'assistant', 'chat', 'developer', 'inline', 'quest', 'nap'];

/**
 * 从上游响应里挑出本插件该用的那一组模型。
 *
 * @param {any} payload
 * @returns {Array<object>} 原始条目（未归一化）
 */
export function pickSceneModels(payload) {
  if (payload === null || typeof payload !== 'object') return [];
  for (const scene of SCENE_PRIORITY) {
    const list = payload[scene];
    if (Array.isArray(list) && list.length > 0) return list;
  }
  return [];
}

/** 取有限正数，否则 undefined。 */
function positiveNumber(value) {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : undefined;
}

/** 取有限数（**包括 0**）——排序键的 0 是合法首位，不能当缺失。 */
function finiteNumber(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function nonEmptyString(value) {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined;
}

const LOCALE_PRIORITY = ['zh', 'zh-CN', 'zh_CN', 'zh-Hans', 'en', 'en-US', 'en_US'];

function pickLocalizedText(value) {
  const direct = nonEmptyString(value);
  if (direct !== undefined) return direct;
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return undefined;
  for (const key of LOCALE_PRIORITY) {
    const picked = nonEmptyString(value[key]);
    if (picked !== undefined) return picked;
  }
  for (const candidate of Object.values(value)) {
    const picked = nonEmptyString(candidate);
    if (picked !== undefined) return picked;
  }
  return undefined;
}

function extractDiscountInfo(raw) {
  if (raw === null || raw === undefined) return undefined;
  const text = nonEmptyString(raw);
  if (text !== undefined) return { badge: text };
  const num = finiteNumber(raw);
  if (num !== undefined && num >= 0) return { factor: num };
  if (typeof raw === 'boolean') return raw ? { active: true } : undefined;
  if (typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  if (raw.active === false || raw.enabled === false) return undefined;

  const badge = pickLocalizedText(raw.badge ?? raw.label ?? raw.title);
  const factor = finiteNumber(
    raw.factor ?? raw.discount ?? raw.price_factor ?? raw.priceFactor ?? raw.rate,
  );
  const start = nonEmptyString(raw.start ?? raw.start_time ?? raw.startTime);
  const end = nonEmptyString(raw.end ?? raw.end_time ?? raw.endTime);
  const active =
    typeof raw.active === 'boolean'
      ? raw.active
      : typeof raw.enabled === 'boolean'
        ? raw.enabled
        : undefined;

  if (
    badge === undefined &&
    factor === undefined &&
    start === undefined &&
    end === undefined &&
    active !== true
  ) {
    return undefined;
  }

  return {
    ...(active === undefined ? {} : { active }),
    ...(badge === undefined ? {} : { badge }),
    ...(factor !== undefined && factor >= 0 ? { factor } : {}),
    ...(start === undefined ? {} : { start }),
    ...(end === undefined ? {} : { end }),
  };
}

/**
 * 解析 `context_config`：`{ "1M": {token_count, is_default}, "200K": {...} }`。
 *
 * @param {any} config
 * @returns {{ defaultWindow: number|undefined, windows: number[] }}
 */
export function readContextConfig(config) {
  const windows = [];
  let defaultWindow;
  if (config !== null && typeof config === 'object') {
    for (const entry of Object.values(config)) {
      const count = positiveNumber(entry?.token_count);
      if (count === undefined) continue;
      windows.push(count);
      if (entry?.is_default === true) defaultWindow = count;
    }
  }
  windows.sort((a, b) => a - b);
  return { defaultWindow, windows };
}

/**
 * 上游条目 → 本插件目录条目。
 *
 * 字段映射（与静态表同构，消费点无需分支）：
 *   key → id、display_name → shortName、price_factor → billingRate、
 *   is_vl → supportsImages、is_reasoning → isReasoning、
 *   context_config → contextWindow / availableContextWindows、
 *   promotion.badge → promotionLabel（上游原文，不自行计算折扣）。
 *
 * @param {any} raw
 * @returns {object | null} 非法条目返回 null（缺 key 就无法路由）
 */
export function normalizeUpstreamModel(raw) {
  if (raw === null || typeof raw !== 'object') return null;
  const id = typeof raw.key === 'string' && raw.key !== '' ? raw.key : null;
  if (id === null) return null;
  // enable 显式为 false 表示上游下架，不该出现在选择器里；缺失按可用处理。
  if (raw.enable === false) return null;

  const { defaultWindow, windows } = readContextConfig(raw.context_config);
  const rate = typeof raw.price_factor === 'number' && Number.isFinite(raw.price_factor)
    ? raw.price_factor
    : undefined;
  const originalBillingRate = finiteNumber(raw.original_price_factor ?? raw.originalPriceFactor);
  const showZeroRaw = raw.show_zero_price_factor ?? raw.showZeroPriceFactor;
  const showZeroPriceFactor = typeof showZeroRaw === 'boolean' ? showZeroRaw : undefined;

  const promotionDisabled =
    raw.promotion !== null && typeof raw.promotion === 'object' && raw.promotion.active === false;
  const promoBadge = promotionDisabled
    ? undefined
    : typeof raw.promotion === 'string'
      ? pickLocalizedText(raw.promotion)
      : raw.promotion !== null && typeof raw.promotion === 'object'
        ? pickLocalizedText(raw.promotion.badge ?? raw.promotion.label)
        : undefined;
  const topBadge = promotionDisabled ? undefined : pickLocalizedText(raw.badge);
  const offPeakDiscount = extractDiscountInfo(
    raw.off_peak_discount ?? raw.offPeakDiscount ?? raw.idle_discount ?? raw.idleDiscount,
  );
  const discount = extractDiscountInfo(raw.discount);
  const promotionLabel =
    promoBadge ?? topBadge ?? (promotionDisabled ? undefined : discount?.badge ?? offPeakDiscount?.badge);
  const sortOrder = finiteNumber(raw.appSortOrder) ?? finiteNumber(raw.order);
  const resolvedModalities = resolveModelModalities(raw);

  return {
    id,
    shortName: typeof raw.display_name === 'string' && raw.display_name !== '' ? raw.display_name : id,
    // 倍率缺失时**不填 0**：0 会被 formatRate 渲染成「免费」，那是编造。
    ...(rate === undefined ? {} : { billingRate: rate }),
    ...(originalBillingRate !== undefined && originalBillingRate >= 0
      ? { originalBillingRate }
      : {}),
    ...(showZeroPriceFactor === undefined ? {} : { showZeroPriceFactor }),
    supportsImages: resolvedModalities.capabilities.image,
    inputModalities: [...resolvedModalities.input],
    modalities: {
      input: [...resolvedModalities.input],
      output: [...resolvedModalities.output],
    },
    capabilities: { ...resolvedModalities.capabilities },
    isReasoning: raw.is_reasoning === true,
    // context_config 缺失才用实测保守值（见 models.js MAX_INPUT_TOKENS 的实测记录）。
    contextWindow: defaultWindow ?? (windows.length > 0 ? windows[windows.length - 1] : MAX_INPUT_TOKENS),
    availableContextWindows: windows.length > 0 ? windows : [MAX_INPUT_TOKENS],
    // 逐模型输出上限：上游 catalog 逐条下发时直接采信
    // （`max_output_tokens` / `maxOutputTokens` 两形态）；缺失或非法时
    // 回退 MAX_OUTPUT_TOKENS，绝不编造；上游开始下发即自动生效，无需改代码。
    maxTokens: positiveNumber(raw.max_output_tokens) ?? positiveNumber(raw.maxOutputTokens) ?? MAX_OUTPUT_TOKENS,
    ...(raw.is_default === true ? { isDefault: true } : {}),
    ...(raw.is_new === true ? { isNew: true } : {}),
    ...(Array.isArray(raw.tags) && raw.tags.includes('is_recommend') ? { isRecommended: true } : {}),
    ...(promotionLabel === undefined ? {} : { promotionLabel }),
    ...(offPeakDiscount === undefined ? {} : { offPeakDiscount }),
    ...(discount === undefined ? {} : { discount }),
    ...(sortOrder === undefined ? {} : { sortOrder }),
  };
}

/**
 * 归一化整份响应：过滤非法条目 + 按上游排序键稳定排序。
 *
 * @param {any} payload
 * @returns {Array<object>}
 */
export function normalizeCatalog(payload) {
  const entries = [];
  for (const raw of pickSceneModels(payload)) {
    const info = normalizeUpstreamModel(raw);
    if (info !== null) entries.push(info);
  }
  // 上游给了排序键就照它的顺序（默认模型不一定排第一）；没给的保持原序。
  return entries
    .map((info, index) => ({ info, index }))
    .sort((a, b) => (a.info.sortOrder ?? a.index) - (b.info.sortOrder ?? b.index))
    .map(({ info }) => info);
}

/**
 * 拉一次上游目录。**会抛**——调用方（createCatalogRefresher）负责兜住。
 *
 * @param {{
 *   getCredential: () => Promise<any>,
 *   endpoint?: string,
 *   identity?: { installRoot?: string, env?: NodeJS.ProcessEnv },
 *   signerFactory?: typeof createSignerSession,
 *   fetchImpl?: typeof fetch,
 *   timeoutMs?: number,
 *   signal?: AbortSignal,
 * }} deps
 * @returns {Promise<Array<object>>} 归一化后的目录条目
 */
export async function fetchModelCatalog(deps) {
  const credential = await deps.getCredential();
  const endpoint = deps.endpoint ?? resolveGatewayEndpoint(credential);
  const doFetch = deps.fetchImpl ?? relaxTlsForVpc(endpoint);
  const factory = deps.signerFactory ?? createSignerSession;
  const session = await factory({
    credential,
    endpoint,
    ...(deps.identity === undefined ? {} : { identity: deps.identity }),
  });
  const timeoutMs = deps.timeoutMs ?? CATALOG_TIMEOUT_MS;
  const timeoutAc = new AbortController();
  const timer = setTimeout(
    () => timeoutAc.abort(new DOMException('model/list request timed out', 'TimeoutError')),
    timeoutMs,
  );
  const signal = deps.signal
    ? AbortSignal.any([deps.signal, timeoutAc.signal])
    : timeoutAc.signal;
  try {
    let response;
    let payload;
    try {
      // mode='auth' 是实测命中的那一档（probe-model-catalog.mjs）。
      const signed = session.signRequest({ path: CATALOG_PATH, method: 'GET', mode: 'auth' });
      response = await doFetch(signed.url, {
        method: 'GET',
        headers: signed.headers,
        signal,
      });
      if (!response.ok) {
        let bodyText = '';
        try {
          // 只为分类读一次有界响应体；读不到（测试替身/异常流）就按状态码分类
          bodyText = await readBoundedResponseText(response, { signal });
        } catch (readErr) {
          if (signal.aborted) throw readErr;
          bodyText = '';
        }
        throw classifyCatalogStatus(response.status, bodyText);
      }
      if (typeof response.body?.getReader === 'function' || typeof response.text === 'function') {
        const text = await readBoundedResponseText(response, { signal });
        payload = text ? JSON.parse(text) : null;
      } else if (typeof response.json === 'function') {
        payload = await response.json();
      } else {
        payload = null;
      }
    } catch (error) {
      if (error instanceof CatalogFetchError) throw error;
      const safeMsg = redactSecrets(formatErrorChain(error)) || 'model/list fetch failed';
      throw new Error(safeMsg, { cause: error });
    } finally {
      clearTimeout(timer);
    }
    const entries = normalizeCatalog(payload);
    if (entries.length === 0) throw new Error('model/list returned no usable model');
    return entries;
  } finally {
    try {
      session.dispose?.();
    } catch {
      /* 释放失败不该掩盖拉取结果 */
    }
  }
}

/**
 * 带缓存与去重的目录刷新器。
 *
 * `getModels()` 在宿主侧是同步的，所以刷新只能后台进行：`ensureFresh()` 判断
 * 是否到期，到期就 fire-and-forget 拉一次，下一次读目录自然拿到新值。
 *
 * @param {{
 *   getCredential: () => Promise<any>,
 *   ttlMs?: number,
 *   retryMs?: number,
 *   logger?: { warn?: Function, info?: Function },
 *   now?: () => number,
 *   onCatalogChanged?: () => void,
 * } & Omit<Parameters<typeof fetchModelCatalog>[0], 'getCredential'>} deps
 */
export function createCatalogRefresher(deps) {
  const ttlMs = deps.ttlMs ?? CATALOG_TTL_MS;
  const retryMs = deps.retryMs ?? CATALOG_RETRY_MS;
  const now = deps.now ?? Date.now;
  const log = deps.logger ?? {};
  let inFlight = null;
  let inFlightController = null;
  let nextAttemptAt = 0;
  let disposed = false;

  /** 真正拉取；永不抛，失败只标脏。 */
  function refresh() {
    if (disposed) return Promise.resolve(getCatalogMeta());
    if (inFlight !== null) return inFlight;
    nextAttemptAt = now() + retryMs;
    const ac = new AbortController();
    inFlightController = ac;
    inFlight = fetchModelCatalog({ ...deps, signal: ac.signal })
      .then((entries) => {
        if (disposed) return getCatalogMeta();
        const applied = setActiveCatalog(entries);
        // 内容未变也是一次成功拉取：必须按 TTL 抑制下一次请求，否则每轮
        // getModels() 都会打一次上游。
        nextAttemptAt = now() + ttlMs;
        if (applied) {
          log.info?.(`dsh-qwen-connect: model catalog refreshed (${entries.length} models)`);
          // 目录真的换了新内容才通知宿主：宿主在 registerAdapter 后缓存了模型
          // 列表快照，不会主动重读 getModels()，必须靠 onCatalogChanged（→
          // ctx.emit('llm/adapters-updated')）触发重拉，新模型才会进选择器。
          // 回调本身吞掉所有异常——刷新器永不抛是红线，通知失败不能污染拉取结果。
          if (typeof deps.onCatalogChanged === 'function') {
            try {
              deps.onCatalogChanged();
            } catch (error) {
              log.warn?.(
                'dsh-qwen-connect: catalog change notification failed',
                redactSecrets(formatErrorChain(error)),
              );
            }
          }
        }
        return getCatalogMeta();
      })
      .catch((error) => {
        if (disposed) return getCatalogMeta();
        markCatalogStale(error);
        const detail = redactSecrets(formatErrorChain(error));
        const kind = typeof error?.kind === 'string' ? error.kind : null;
        // 分类日志：运维看日志时不用再翻响应体就能区分「等一等」与「要重登」。
        if (kind === CATALOG_ERROR_KIND.AUTH) {
          log.warn?.(
            'dsh-qwen-connect: model catalog refresh rejected (auth) — reopen QwenWorkCN to re-login',
            detail,
          );
        } else if (kind === CATALOG_ERROR_KIND.SERVICE_UNAVAILABLE) {
          log.warn?.(
            'dsh-qwen-connect: model catalog upstream unavailable (503), keeping last known catalog',
            detail,
          );
        } else if (kind === CATALOG_ERROR_KIND.SERVER_ERROR) {
          log.warn?.(
            'dsh-qwen-connect: model catalog upstream server error (5xx), keeping last known catalog',
            detail,
          );
        } else {
          log.warn?.(
            'dsh-qwen-connect: model catalog refresh failed (keeping last known catalog)',
            detail,
          );
        }
        return getCatalogMeta();
      })
      .finally(() => {
        if (inFlightController === ac) inFlightController = null;
        if (!disposed) inFlight = null;
      });
    return inFlight;
  }

  /** 到期才拉；不阻塞调用方，也不抛。 */
  function ensureFresh() {
    if (disposed) return false;
    if (inFlight !== null || now() < nextAttemptAt) return false;
    void refresh();
    return true;
  }

  /** 幂等停用：取消在途请求，之后不再拉取，也不让在途结果写回目录。 */
  function dispose() {
    if (disposed) return false;
    disposed = true;
    nextAttemptAt = Number.POSITIVE_INFINITY;
    const ac = inFlightController;
    inFlightController = null;
    inFlight = null;
    try {
      ac?.abort(new DOMException('Catalog refresher disposed', 'AbortError'));
    } catch {
      /* ignore */
    }
    return true;
  }

  function getMeta() {
    const nextRefreshInMs = Number.isFinite(nextAttemptAt)
      ? Math.max(0, nextAttemptAt - now())
      : null;
    return { ...getCatalogMeta(), nextRefreshInMs };
  }

  return {
    refresh,
    ensureFresh,
    getMeta,
    dispose,
    get disposed() {
      return disposed;
    },
    get inFlight() {
      return disposed ? null : inFlight;
    },
  };
}
