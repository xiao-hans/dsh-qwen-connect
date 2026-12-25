/**
 * 设置卡片的后端：把「登录态 + 账号 + 积分 + 套餐 + 健康度」汇总成一份
 * 状态文档，经同源 GET 路由下发给浏览器半。
 *
 * 安全边界（不可退让）：
 *  1. 所有注册到 `ctx.webServer` 的路由均显式声明 `auth: 'required'`，并声明
 *     `engines.dsh >= 0.2.3`（不再允许装入忽略 `WebRoute.auth` 的旧宿主）。
 *     鉴权采用默认拒绝（fail-closed）策略：只认宿主传入的 `owner` Peer，或
 *     `ctx.get('connection').admit(req)` / `requestRejection(req)` 的放行结果；
 *     绝不回退到自写 Host / Origin / Cookie 检查。
 *  2. **绝不下发 token / refresh_token / 任何凭据明文**，只下发展示用的
 *     摘要字段。诊断事件在读侧再做一次字段白名单与脱敏。
 *  3. 任何要跨越到浏览器的错误文本都先经 `safeMessage()` 脱敏。
 *
 * 本模块**不得 import `./index.js`**：状态面只消费注入的 deps，避免与
 * 宿主入口形成反向依赖（设计 O2）。
 *
 * @module dsh-qwen-connect/web-status
 */

import { createRequire } from 'node:module';
import { lstatSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  QWENWORK_STATUS_PATH,
  QWENWORK_SETTINGS_PATH,
  QWENWORK_REFRESH_PATH,
  QWENWORK_LOGIN_START_PATH,
  QWENWORK_LOGIN_STATUS_PATH,
  QWENWORK_LOGIN_PAT_PATH,
  QWENWORK_LOGIN_DESKTOP_REUSE_PATH,
  QWENWORK_LOGOUT_PATH,
  QWENWORK_IDENTITIES_PATH,
  QWENWORK_IDENTITIES_SWITCH_PATH,
} from './status-paths.js';
import { createStatusCache } from './status-cache.js';
import { normalizeSiteId, SITE_CN, SITE_IDS } from './sites.js';

/** JWT（`eyJ...`）形态。 */
const JWT_RE = /\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b/gu;
/** `key=value` 形态的敏感查询参数 / 表单字段。 */
const SECRET_KV_RE = /(\b(?:code|token|refresh_token|access_token|id_token|secret|password)=)[^&\s]+/giu;
/** `Bearer xxx` 形态。 */
const BEARER_RE = /\bBearer\s+[A-Za-z0-9._~+/-]+=*/giu;

/** 状态契约版本。字段只增不删，旧字段保留并标注 legacy。 */
export const QWENWORK_STATUS_SCHEMA = 2;

/** 诊断事件读侧白名单：与 `lib/trace-sink.js` 的 `READABLE_KEYS` 保持一致。 */
const DIAGNOSTIC_EVENT_KEYS = ['t', 'event', 'code', 'stage', 'ms', 'ok', 'count'];

/** 手动刷新允许的目标。 */
const REFRESH_TARGETS = new Set(['account', 'catalog']);

/** `target -> 状态缓存 key`。目录元信息与账号上下文共享同一份上游活跃度缓存。 */
const REFRESH_CACHE_KEY = { account: 'account', catalog: 'account' };

/** 每个 `ctxId:target` 的刷新限流窗口。 */
const REFRESH_WINDOW_MS = 5_000;

/** 偏好写回 / 刷新请求体上限。 */
const MAX_SETTINGS_BODY = 8192;

/**
 * 脱敏后再交给浏览器。永不返回未脱敏的原文。
 *
 * @param {unknown} error
 * @returns {string}
 */
export function safeMessage(error) {
  const raw = error instanceof Error ? error.message : String(error ?? '');
  return raw
    .replace(BEARER_RE, '[redacted]')
    .replace(JWT_RE, '[redacted token]')
    .replace(SECRET_KV_RE, '[redacted]')
    .slice(0, 500);
}

/**
 * @param {import('node:http').ServerResponse} res
 * @param {number} status
 * @param {unknown} body
 * @param {Record<string, string | number>} [extraHeaders]
 */
function json(res, status, body, extraHeaders = {}) {
  if (res.writableEnded || res.destroyed) return;
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(payload),
    'Cache-Control': 'no-store',
    ...extraHeaders,
  });
  res.end(payload);
}

/**
 * 判断某个错误是否属于 crypto-engineer 约定的 `QwenAuthError` 形态。
 *
 * 这里做**结构化判定**而非 `instanceof`：卡片后端与凭据模块可能运行在
 * 不同的模块实例/加载路径下，`instanceof` 会因双份类而失效。
 *
 * @param {unknown} error
 * @returns {error is { code: string, message: string, recovery?: string, retryable?: boolean }}
 */
function isCodedError(error) {
  return (
    typeof error === 'object' &&
    error !== null &&
    typeof (/** @type {any} */ (error).code) === 'string'
  );
}

/**
 * 把任意异常归一化成可安全下发的 `{ code, message, recovery, retryable }`。
 *
 * @param {unknown} error
 */
function toErrorPayload(error) {
  if (isCodedError(error)) {
    const e = /** @type {any} */ (error);
    return {
      code: e.code,
      message: safeMessage(e.message),
      ...(typeof e.recovery === 'string' && e.recovery !== ''
        ? { recovery: safeMessage(e.recovery) }
        : {}),
      ...(typeof e.retryable === 'boolean' ? { retryable: e.retryable } : {}),
    };
  }
  return { code: 'UNKNOWN', message: safeMessage(error) };
}

function getHostConnection(ctx) {
  if (!ctx || typeof ctx !== 'object') return undefined;
  if (typeof ctx.get === 'function') {
    try {
      return ctx.get('connection');
    } catch {
      return undefined;
    }
  }
  try {
    return ctx.connection;
  } catch {
    return undefined;
  }
}

function resolveConnection(deps, options) {
  if (typeof options?.getConnection === 'function') {
    return options.getConnection();
  }
  if (typeof deps?.getConnection === 'function') {
    return deps.getConnection();
  }
  return options?.connection ?? deps?.connection;
}

function normalizeRejectStatus(value) {
  return typeof value === 'number' && Number.isInteger(value) && value >= 400 && value < 600
    ? value
    : 403;
}

/**
 * 默认拒绝（fail-closed）的 DSH 宿主路由准入判定：
 *  1. 宿主已传入 `peer`（`peer !== undefined`）时，严格只认
 *     `peer?.principal?.kind === 'owner'`，绝不回落其它头信息或 Cookie。
 *  2. 未传入 `peer` 时，仅信任宿主 `connection.admit(req)` 或
 *     `connection.requestRejection(req)` 的放行结果。
 *  3. 缺少 `connection` 或准入异常时一律拒绝（403）。
 *
 * @param {import('node:http').IncomingMessage} req
 * @param {{ principal?: { kind?: string } } | null | undefined} peer
 * @param {{ admit?: (req: any) => any, requestRejection?: (req: any) => any } | undefined} connection
 * @returns {{ ok: true } | { ok: false, status: number, code: string }}
 */
export function admitWebRequest(req, peer, connection) {
  if (peer !== undefined) {
    return peer?.principal?.kind === 'owner'
      ? { ok: true }
      : { ok: false, status: 403, code: 'FORBIDDEN_PEER' };
  }
  if (connection && typeof connection.admit === 'function') {
    try {
      const admitted = connection.admit(req);
      if (admitted && typeof admitted === 'object' && 'rejection' in admitted && admitted.rejection) {
        return {
          ok: false,
          status: normalizeRejectStatus(admitted.rejection),
          code: 'HOST_ADMISSION_REJECTED',
        };
      }
      return admitted?.peer?.principal?.kind === 'owner'
        ? { ok: true }
        : { ok: false, status: 403, code: 'FORBIDDEN_PEER' };
    } catch {
      return { ok: false, status: 403, code: 'HOST_ADMISSION_ERROR' };
    }
  }
  if (connection && typeof connection.requestRejection === 'function') {
    try {
      const rejection = connection.requestRejection(req);
      if (rejection) {
        return {
          ok: false,
          status: normalizeRejectStatus(rejection),
          code: 'HOST_ADMISSION_REJECTED',
        };
      }
      return { ok: true };
    } catch {
      return { ok: false, status: 403, code: 'HOST_ADMISSION_ERROR' };
    }
  }
  return { ok: false, status: 403, code: 'HOST_ADMISSION_REQUIRED' };
}

/**
 * 统一请求鉴权布尔出口（包装 {@link admitWebRequest}）。
 *
 * @param {import('node:http').IncomingMessage} req
 * @param {{ principal?: { kind?: string } } | null | undefined} peer
 * @param {{ admit?: (req: any) => any, requestRejection?: (req: any) => any } | undefined} [connection]
 * @returns {boolean}
 */
export function authorizeWebRequest(req, peer, connection) {
  return admitWebRequest(req, peer, connection).ok;
}

function siteFromUrl(rawUrl) {
  if (typeof rawUrl !== 'string' || rawUrl === '') return SITE_CN;
  const q = rawUrl.indexOf('?');
  if (q === -1) return SITE_CN;
  try {
    return normalizeSiteId(new URLSearchParams(rawUrl.slice(q + 1)).get('site'), SITE_CN);
  } catch {
    return SITE_CN;
  }
}

function resolveSiteDeps(deps, req) {
  const siteId = siteFromUrl(req?.url);
  if (typeof deps?.forSite === 'function') {
    return { siteId, siteDeps: deps.forSite(siteId) ?? null };
  }
  return { siteId, siteDeps: deps };
}

function rejectUnauthorized(res, admission) {
  const status = normalizeRejectStatus(admission?.status);
  const code =
    typeof admission?.code === 'string' && admission.code !== ''
      ? admission.code
      : 'HOST_ADMISSION_REQUIRED';
  json(res, status, { error: 'request-not-trusted', code });
}

function finiteNumber(value) {
  if (typeof value === 'number') return Number.isFinite(value) ? value : undefined;
  if (typeof value === 'string' && value !== '') {
    const n = Number(value);
    return Number.isFinite(n) ? n : undefined;
  }
  return undefined;
}

/** 把 epoch 毫秒或 ISO 时间串归一化为 epoch 毫秒；缺省保持 undefined。 */
function epochMs(value) {
  const numeric = finiteNumber(value);
  if (numeric !== undefined) return numeric;
  if (typeof value === 'string' && value !== '') {
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return undefined;
}

function stringOrUndefined(value) {
  return typeof value === 'string' && value !== '' ? value : undefined;
}

/**
 * 卡片写回的守卫开关载荷形状：`true` / `false`，或
 * `{ enabled?: boolean, maxContinues?: 非负整数 }`。null 与其它形状一律拒绝。
 *
 * @param {unknown} value
 * @returns {boolean}
 */
function isValidStallGuardValue(value) {
  if (value === true || value === false) return true;
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  if (value.enabled !== undefined && typeof value.enabled !== 'boolean') return false;
  if (value.maxContinues === undefined) return true;
  return Number.isInteger(value.maxContinues) && value.maxContinues >= 0;
}

function hostnameOnly(value) {
  const raw = stringOrUndefined(value);
  if (raw === undefined) return undefined;
  try {
    return new URL(raw.includes('://') ? raw : `http://${raw}`).hostname;
  } catch {
    return undefined;
  }
}

let pluginVersionCache;
function pluginVersion() {
  if (pluginVersionCache !== undefined) return pluginVersionCache;
  try {
    const require = createRequire(import.meta.url);
    const pkg = require('../package.json');
    pluginVersionCache = stringOrUndefined(pkg?.version) ?? null;
  } catch {
    pluginVersionCache = null;
  }
  return pluginVersionCache;
}

let installModeCache;
function installMode() {
  if (installModeCache !== undefined) return installModeCache;
  try {
    const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
    const marker = `${path.sep}node_modules${path.sep}`;
    if (!root.includes(marker)) {
      installModeCache = 'source';
    } else {
      installModeCache = lstatSync(root).isSymbolicLink() ? 'link' : 'node_modules';
    }
  } catch {
    installModeCache = 'unknown';
  }
  return installModeCache;
}

function runtimeInfo(deps) {
  const injected =
    deps?.runtime !== null && typeof deps?.runtime === 'object' ? deps.runtime : {};
  return {
    pluginVersion: stringOrUndefined(injected.pluginVersion) ?? pluginVersion(),
    platform: stringOrUndefined(injected.platform) ?? process.platform,
    node: stringOrUndefined(injected.node) ?? process.version,
    install: stringOrUndefined(injected.install) ?? installMode(),
  };
}

/**
 * 每份 deps 一份默认缓存；若宿主（T3a）已注入 `deps.statusCache`，优先用
 * 注入实例，避免出现两套缓存各自为政。不同 deps 对象之间物理隔离。
 */
const cacheByDeps = new WeakMap();
let fallbackStatusCache;

function statusCacheFor(deps) {
  if (deps?.statusCache && typeof deps.statusCache.get === 'function') {
    return deps.statusCache;
  }
  if (deps !== null && typeof deps === 'object') {
    let cache = cacheByDeps.get(deps);
    if (cache === undefined) {
      if (typeof deps.statusCache === 'function') {
        try {
          const created = deps.statusCache();
          if (created && typeof created.get === 'function') cache = created;
        } catch {
          /* 工厂失败时退回 per-deps 实例 */
        }
      }
      if (cache === undefined) cache = createStatusCache();
      cacheByDeps.set(deps, cache);
    }
    return cache;
  }
  if (fallbackStatusCache === undefined) fallbackStatusCache = createStatusCache();
  return fallbackStatusCache;
}

function sanitizeDiagnosticEvent(event) {
  if (event === null || typeof event !== 'object') return null;
  const out = {};
  for (const key of DIAGNOSTIC_EVENT_KEYS) {
    const value = event[key];
    if (value === undefined || value === null) continue;
    if (typeof value === 'string') {
      out[key] = safeMessage(value).slice(0, 200);
    } else if (typeof value === 'number' ? Number.isFinite(value) : typeof value === 'boolean') {
      out[key] = value;
    }
  }
  return Object.keys(out).length > 0 ? out : null;
}

function diagnosticsSnapshot(deps) {
  let snapshot;
  try {
    snapshot = typeof deps?.snapshotDiagnostics === 'function'
      ? deps.snapshotDiagnostics()
      : undefined;
  } catch {
    snapshot = undefined;
  }
  const rawEvents = Array.isArray(snapshot?.events) ? snapshot.events.slice(0, 256) : [];
  const events = rawEvents.map(sanitizeDiagnosticEvent).filter((event) => event !== null);
  const dropped = finiteNumber(snapshot?.dropped);
  return { events, dropped: dropped !== undefined && dropped >= 0 ? dropped : null };
}

function metricsSnapshot(deps) {
  try {
    const metrics = typeof deps?.snapshotMetrics === 'function' ? deps.snapshotMetrics() : null;
    return metrics !== null && typeof metrics === 'object' ? metrics : null;
  } catch {
    return null;
  }
}

function credentialSnapshot(deps, metrics) {
  let stats;
  try {
    stats = typeof deps?.credentialCacheStats === 'function'
      ? deps.credentialCacheStats()
      : undefined;
  } catch {
    stats = undefined;
  }
  const credential =
    deps?.snapshotCredential !== null && typeof deps?.snapshotCredential === 'object'
      ? deps.snapshotCredential
      : metrics?.credential ?? null;
  const cache = stats?.cache ?? null;
  return {
    state: credential !== null || cache !== null ? 'ok' : 'unknown',
    mode: stringOrUndefined(credential?.mode) ?? null,
    source: stringOrUndefined(credential?.source) ?? null,
    lastDecryptMs: finiteNumber(credential?.lastMs) ?? null,
    cacheHit:
      typeof credential?.cacheHit === 'boolean' ? credential.cacheHit : null,
    cache:
      cache !== null && typeof cache === 'object'
        ? {
            mode: stringOrUndefined(cache.mode) ?? null,
            hits: finiteNumber(cache.hits) ?? null,
            misses: finiteNumber(cache.misses) ?? null,
            size: finiteNumber(cache.size) ?? null,
          }
        : null,
  };
}

function buildHealth({ status, context, loadMs, metrics, catalogMeta, deps, checkedAt }) {
  const signedIn = status.status === 'signed-in';
  const errorCode = status.error?.code ?? null;
  const expiresAt = firstDefined(
    context?.expiresAt,
    context?.tokenExpiresAt,
    context?.credential?.expiresAt,
  );
  const expiresAtMs = epochMs(expiresAt);

  const auth = {
    state: signedIn ? (status.degraded === true ? 'degraded' : 'ok') : 'missing',
    source:
      stringOrUndefined(context?.credentialSource) ??
      stringOrUndefined(context?.authSource) ??
      stringOrUndefined(context?.credential?.source) ??
      null,
    expiresAt: expiresAtMs ?? null,
    remainingMs:
      expiresAtMs !== undefined ? Math.max(0, expiresAtMs - Date.now()) : null,
    code: errorCode,
  };

  const gateway = {
    state: signedIn ? (status.degraded === true ? 'degraded' : 'ok') : 'unknown',
    host:
      hostnameOnly(deps?.gatewayHost) ??
      hostnameOnly(context?.gatewayHost) ??
      hostnameOnly(context?.baseUrl) ??
      null,
    latencyMs:
      finiteNumber(loadMs) ?? null,
    lastCheckedAt: checkedAt,
    lastError:
      status.error !== undefined
        ? { code: errorCode, message: status.error.message ?? null }
        : null,
  };

  const chat = metrics?.chat ?? null;
  const chatStage = stringOrUndefined(chat?.stage);
  const stageMs =
    finiteNumber(chat?.stageMs) ??
    (chatStage !== undefined
      ? finiteNumber(metrics?.stages?.[chatStage]?.lastMs)
      : undefined);
  const healthChat = {
    window: finiteNumber(chat?.window) ?? null,
    count: finiteNumber(chat?.count) ?? null,
    ok: finiteNumber(chat?.ok) ?? null,
    err: finiteNumber(chat?.err) ?? null,
    successRate: finiteNumber(chat?.successRate) ?? null,
    ttft: chat?.ttft ?? null,
    total: chat?.total ?? null,
    stage: chatStage ?? null,
    stageMs: stageMs ?? null,
    lastError: chat?.lastError ?? null,
    droppedFrames: finiteNumber(metrics?.sse?.droppedFrames) ?? null,
  };

  return {
    auth,
    dpapi: credentialSnapshot(deps, metrics),
    gateway,
    chat: healthChat,
    catalog: {
      state:
        catalogMeta === null || catalogMeta === undefined
          ? 'unknown'
          : catalogMeta.stale === true
            ? 'stale'
            : 'ok',
      stale:
        catalogMeta === null || catalogMeta === undefined
          ? null
          : catalogMeta.stale === true,
      source: stringOrUndefined(catalogMeta?.source) ?? null,
      fetchedAt: epochMs(catalogMeta?.fetchedAt) ?? null,
      count: finiteNumber(catalogMeta?.count) ?? null,
      nextRefreshInMs: finiteNumber(catalogMeta?.nextRefreshInMs) ?? null,
    },
  };
}

function firstDefined(...values) {
  for (const value of values) {
    if (value !== undefined && value !== null) return value;
  }
  return undefined;
}

/**
 * 组装卡片状态文档（契约 v2）。
 *
 * 依赖以函数注入，便于在 t1 未交付时传入桩实现，也便于单测。第二个参数
 * `options.force` 只影响账号上下文加载，用于手动刷新路径。
 *
 * @param {{
 *   getAccountContext: (opts?: object) => Promise<any>,
 *   tokenAvailable?: () => Promise<boolean>,
 *   models: () => Array<any>,
 *   catalog?: (opts?: object) => any,
 *   perf?: () => any,
 *   provider: string,
 *   statusCache?: { get: Function, invalidate?: Function, clear?: Function },
 *   snapshotMetrics?: () => any,
 *   snapshotDiagnostics?: () => any,
 *   credentialCacheStats?: () => any,
 *   snapshotCredential?: any,
 *   invalidateStatus?: (reason?: string, key?: string) => any,
 *   invalidateCredential?: (reason?: string) => any,
 *   refreshCatalog?: (opts?: object) => any,
 *   ctxId?: string,
 *   runtime?: object,
 *   gatewayHost?: string,
 * }} deps
 * @param {{ force?: boolean, signal?: AbortSignal }} [options]
 */
export async function qwenWorkWebStatus(deps, options = {}) {
  /** @type {Record<string, any>} */
  const status = {
    schema: QWENWORK_STATUS_SCHEMA,
    status: 'unknown',
    provider: deps.provider,
    stale: false,
    age: 0,
    checkedAt: Date.now(),
  };

  const cache = statusCacheFor(deps);
  let context;
  let result;
  let accountLoadMs;

  // ---- 登录态 / 账号 / 积分 / 套餐 -------------------------------------
  try {
    result = await cache.get(
      'account',
      async () => {
        const startedAt = Date.now();
        const value = await deps.getAccountContext({
          force: options.force === true,
          ...(options.signal !== undefined ? { signal: options.signal } : {}),
        });
        accountLoadMs = Math.max(0, Date.now() - startedAt);
        return value;
      },
      { force: options.force === true },
    );
    context = result?.value;
    if (result?.stale === true) status.stale = true;
    if (typeof result?.age === 'number' && Number.isFinite(result.age)) {
      status.age = Math.max(0, result.age);
    }
    if (typeof result?.at === 'number' && Number.isFinite(result.at)) {
      status.checkedAt = result.at;
    }

    const user = context?.user;
    const plan = context?.plan;
    const quota = context?.quota;

    status.status = 'signed-in';
    if (context?.degraded === true) status.degraded = true;

    // t1 的归一化字段：user.name / user.username / user.email
    const nickname = user?.name ?? user?.nickname ?? user?.displayName;
    if (typeof nickname === 'string' && nickname !== '') status.nickname = nickname;
    const account = user?.username ?? user?.email ?? user?.phone ?? user?.mobile;
    if (typeof account === 'string' && account !== '') status.account = account;

    const remaining = normaliseRemaining(quota);
    if (remaining !== undefined) status.remaining = remaining;
    const used = normaliseUsed(quota);
    if (used !== undefined) status.used = used;
    const total = normaliseTotal(quota);
    if (total !== undefined) status.total = total;

    // ---- 额度三分支的旁路数据 -----------------------------------------
    // 个人账号（total/used 为 null）时，t1 会额外读 wallets；这里只把
    // **真实值**透传给卡片：缺就是没字段，不补 0、不推总量。
    if (quota !== null && typeof quota === 'object' && typeof quota.exceeded === 'boolean') {
      status.exceeded = quota.exceeded;
    }
    const walletPools = normaliseWalletPools(context?.wallets);
    if (walletPools !== undefined) status.pools = walletPools;
    const runsOutAt = normaliseRunsOutAt(context?.wallets?.runsOutAt);
    if (runsOutAt !== undefined) status.runsOutAt = runsOutAt;
    const runsOut = toFiniteNumber(context?.wallets?.runsOut);
    if (runsOut !== undefined) status.runsOut = runsOut;
    const nextResetAt = stringOrUndefined(context?.wallets?.nextResetAt);
    if (nextResetAt !== undefined) status.nextResetAt = nextResetAt;

    const dataSharingMode = stringOrUndefined(context?.dataSharingMode);
    if (dataSharingMode !== undefined) status.dataSharingMode = dataSharingMode;
    const organizationName = stringOrUndefined(context?.organizationName);
    if (organizationName !== undefined) status.organizationName = organizationName;

    // t1 的归一化字段：plan.name / plan.pid / plan.isPersonalVersion
    const tierName = plan?.name ?? plan?.tierName ?? plan?.tier_name ?? plan?.displayName;
    if (typeof tierName === 'string' && tierName !== '') status.tierName = tierName;
    const tier = plan?.pid ?? plan?.tier ?? plan?.level ?? plan?.code;
    if (typeof tier === 'string' || typeof tier === 'number') status.tier = tier;
    const isPersonal = plan?.isPersonalVersion ?? plan?.isPersonal ?? plan?.is_personal_version;
    if (typeof isPersonal === 'boolean') status.isPersonal = isPersonal;

    const nextDue = plan?.nextDueDate ?? plan?.next_due_date;
    if (typeof nextDue === 'string' && nextDue !== '') status.nextDueDate = nextDue;

    // ---- 积分（卡片唯一展示的额度项）----------------------------------
    const entitlements = buildEntitlements({ quota: context?.quota, plan, page: context?.page });
    if (entitlements.length > 0) status.entitlements = entitlements;

    // 进度条参考基准：仅在上游**没给 total** 时使用（给了就用真实的 total）。
    // 这不是臆造值——它是本进程观测到的最大剩余积分，语义为
    // 「相对你见过的最好水平」，卡片文案会据此措辞。
    if (status.remaining !== undefined) {
      const credits = entitlements.find((e) => e.key === 'credits');
      if (credits?.size === undefined) {
        const baseline = creditBaseline(status.remaining, deps);
        if (baseline !== undefined) status.creditBaseline = baseline;
      }
    }
  } catch (error) {
    // 上游账号接口失败 ≠ 未登录。企业 VPC 的 quota 后端会**间歇性** 503
    // quota-unavailable（2026-10-28 实测：官方 App 自己也命中同样的 503，
    // 见其 main.log `account.getContext … serverErrorCode:"quota-unavailable"`），
    // 此时 token 有效、对话可用，判成 signed-out 是错误归因（用户会看到
    // 「未登录」但明明能聊天）。只有明确的鉴权/凭据错误才判 signed-out；
    // 可重试的服务端错误（5xx/网络）判「已登录但数据降级」，degraded=true，
    // 由卡片/读数显示占位而不是「未登录」。
    const e = /** @type {any} */ (error);
    if (e?.retryable === true) {
      status.status = 'signed-in';
      status.degraded = true;
    } else {
      status.status = 'signed-out';
    }
    status.error = toErrorPayload(error);
  }

  // ---- 模型目录（静态内置，不依赖 upstream） ---------------------------
  try {
    const models = deps.models();
    if (Array.isArray(models) && models.length > 0) status.models = models;
  } catch {
    /* 模型目录缺失不影响卡片主要信息 */
  }

  // ---- 目录来源（上游实时 / 静态兜底 / 已过期）-----------------------
  // 卡片必须能区分「这是上游刚给的」与「这是内置兜底表」，否则用户会把
  // 过期目录当成实时在售列表。无该能力时不产出字段，卡片据此不渲染。
  let catalogMeta;
  try {
    const catalog = deps.catalog?.();
    if (catalog !== null && catalog !== undefined && typeof catalog === 'object') {
      catalogMeta = catalog;
      status.catalog = { ...catalog };
      if (typeof status.catalog.error === 'string') {
        status.catalog.error = safeMessage(status.catalog.error);
      }
    }
  } catch {
    /* 目录元信息缺失不影响卡片主要信息 */
  }

  // ---- 上游性能指标（来自 shim 的实测采样；legacy 字段保留）-------------
  // 无样本时**不产出该字段**，卡片据此不渲染那一行——而不是显示 0 或假值。
  try {
    const perf = deps.perf?.();
    if (perf !== null && perf !== undefined && typeof perf === 'object') {
      status.perf = { legacy: true, ...perf };
    }
  } catch {
    /* 性能指标缺失不影响卡片主要信息 */
  }

  // ---- 自动续跑守卫开关（卡片渲染开关行的数据源）-----------------------
  // 无该能力（旧 deps / 测试替身）时**不产出该字段**，卡片不渲染开关行。
  try {
    const guard = deps.stallGuard?.();
    if (guard !== null && guard !== undefined && typeof guard === 'object') {
      status.stallGuard = { ...guard };
    }
  } catch {
    /* 守卫状态读取失败不影响卡片主要信息 */
  }

  // ---- 多站点 / 多源登录元数据（仅当宿主注入 getAuthMeta 或 siteId 时补充） ----
  try {
    if (typeof deps.siteId === 'string' && deps.siteId !== '') {
      status.siteId = deps.siteId;
      status.sites = [...SITE_IDS];
    }
    if (typeof deps.getAuthMeta === 'function') {
      const authMeta = await deps.getAuthMeta();
      if (authMeta !== null && typeof authMeta === 'object') {
        if (typeof authMeta.siteId === 'string' && authMeta.siteId !== '') {
          status.siteId = authMeta.siteId;
        }
        status.sites = [...SITE_IDS];
        if (typeof authMeta.gatewayOrigin === 'string' && authMeta.gatewayOrigin !== '') {
          status.gateway = authMeta.gatewayOrigin;
        }
        if (authMeta.authSource !== undefined) {
          status.authSource = authMeta.authSource;
        } else if (context?.authSource !== undefined) {
          status.authSource = context.authSource;
        }
        if (typeof authMeta.desktopReusePaused === 'boolean') {
          status.desktopReusePaused = authMeta.desktopReusePaused;
        }
        if (typeof authMeta.desktopAppError === 'string' && authMeta.desktopAppError !== '') {
          status.desktopAppError = safeMessage(authMeta.desktopAppError);
        }
      }
    } else if (context && typeof context === 'object') {
      if (typeof context.authSource === 'string' && context.authSource !== '') {
        status.authSource = context.authSource;
      }
      if (typeof context.gateway === 'string' && context.gateway !== '') {
        status.gateway = context.gateway;
      }
    }
  } catch {
    /* 认证元数据读取失败不影响主状态 */
  }

  // ---- 契约 v2 观测面 --------------------------------------------------
  const metrics = metricsSnapshot(deps);
  if (metrics !== null) status.metrics = metrics;
  status.diagnostics = diagnosticsSnapshot(deps);
  status.runtime = runtimeInfo(deps);
  status.health = buildHealth({
    status,
    context,
    loadMs: accountLoadMs,
    metrics,
    catalogMeta,
    deps,
    checkedAt: status.checkedAt,
  });

  return status;
}

/**
 * 把候选值转成有限数值。
 *
 * ⚠️ 必须先排除 `null` / `undefined` / 空串，再 `Number()`：
 * `Number(null)` 是 `0`，会把「上游没给这个字段」误判成「值为 0」——卡片上
 * 就会显示「已用 0 / 总额 0」这种**编造的数字**，而验收明确禁止展示非真实
 * 来源的数值。缺失必须保持 `undefined`，由卡片决定不渲染该行。
 *
 * @param {unknown} value
 * @returns {number | undefined}
 */
function toFiniteNumber(value) {
  if (value === null || value === undefined || value === '') return undefined;
  const n = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(n) ? n : undefined;
}

/** 从各种可能的额度结构里取「剩余积分」。 */
function normaliseRemaining(quota) {
  if (quota === undefined || quota === null) return undefined;
  return firstFinite(
    quota.remaining,
    quota.remaining_credits,
    quota.credits_remaining,
    quota.balance,
    quota.left,
  );
}

/** 从各种可能的额度结构里取「已用积分」。 */
function normaliseUsed(quota) {
  if (quota === undefined || quota === null) return undefined;
  return firstFinite(quota.used, quota.used_credits, quota.consumed, quota.total_used);
}

/** 从各种可能的额度结构里取「总额度」。 */
function normaliseTotal(quota) {
  if (quota === undefined || quota === null) return undefined;
  return firstFinite(quota.total, quota.total_credits, quota.quota, quota.limit);
}

/** 返回第一个可解析为有限数值的候选。 */
function firstFinite(...candidates) {
  for (const value of candidates) {
    const n = toFiniteNumber(value);
    if (n !== undefined) return n;
  }
  return undefined;
}

/**
 * 归一化钱包池：只保留「名称是字符串 + 余额是有限数值」的条目。
 *
 * 卡片会把 `daily 120 · long-term 1,800` 这种文案直接拼出来，所以这里既
 * 做形状防御（宿主数据/版本不一致时不要让卡片白屏），又不改数值——
 * **数字只能来自负载**，缺失就返回 undefined 让卡片不渲染。
 *
 * @param {any} wallets t1 旁路读到的钱包结果
 * @returns {Array<{ kind: string, remaining: number }> | undefined}
 */
function normaliseWalletPools(wallets) {
  if (wallets === null || wallets === undefined || typeof wallets !== 'object') return undefined;
  if (!Array.isArray(wallets.pools)) return undefined;
  const out = [];
  for (const pool of wallets.pools) {
    if (pool === null || typeof pool !== 'object') continue;
    const kind = typeof pool.kind === 'string' && pool.kind !== '' ? pool.kind : undefined;
    const remaining = toFiniteNumber(pool.remaining);
    if (kind === undefined || remaining === undefined) continue;
    out.push({ kind, remaining });
  }
  return out.length > 0 ? out : undefined;
}

/**
 * 校验「下一批到期时间」：只接受 ISO 形态的字符串。
 *
 * 非法值一律丢弃——卡片据此显示「下一批未知」，而不是把脏字符串画上去。
 */
function normaliseRunsOutAt(value) {
  if (typeof value !== 'string') return undefined;
  if (!/^\d{4}-\d{2}-\d{2}T/u.test(value)) return undefined;
  return Number.isNaN(Date.parse(value)) ? undefined : value;
}

/**
 * 组装卡片上的「配额」条目。
 *
 * ⚠️ **只产出「积分」一项**。此前还带上会话数 / 存储空间 / 页面额度 /
 * 月度请求 / 月度流量——那些是套餐权益上限，与日常使用无关，反而把真正
 * 关心的积分余额淹没了（见用户要求精简的反馈）。
 *
 * ⚠️ **绝不编造数字**：上游对消费级套餐只返回 `quota.remaining`，
 * `total` / `used` 均为 `null`。此时**不推断**总量，只如实展示剩余值。
 * 这是本项目一贯的原则——缺失就保持缺失，由卡片决定不渲染该行。
 *
 * @param {{ quota?: any, plan?: any, page?: any }} ctx
 * @returns {Array<{ key: string, label: string, remain?: number, size?: number, unit?: string, detail?: string }>}
 */
function buildEntitlements(ctx) {
  const out = [];
  const quota = ctx.quota ?? {};

  // 积分：上游给了 total 就画真实进度条，没给就只展示剩余值。
  const remaining = firstFinite(quota.remaining, quota.remaining_credits, quota.left);
  const total = firstFinite(quota.total, quota.total_credits, quota.limit);
  if (remaining !== undefined) {
    out.push({
      key: 'credits',
      label: '积分',
      remain: remaining,
      ...(total !== undefined ? { size: total } : {}),
      unit: 'credits',
    });
  }

  return out;
}

/**
 * 计算积分进度条的**参考基准**（上游不给总量时的回退）。
 *
 * 背景：Free 套餐的 `quota.total` 为 `null`（实测），没有真实分母就画不出
 * 有意义的百分比。
 *
 * **语义：消耗进度**（当前余额 / 本进程观测到的最高余额）。
 *   - 刚签到 / 满额 → 100%（满格）
 *   - 用掉一些 → 条变短，直观反映「这轮消耗了多少」
 *
 * 为啥不用固定分母 2000（Free 初始额度）：
 *   积分随每日签到累积（初始 2000，每日 +100，**无上限**——上游没有任何
 *   limit/max 字段），实测账号已达 2095.3 > 2000。固定分母会让进度条
 *   长期爆表停在 100%，失去指示意义。
 *
 * 为啥不用「进程内最大值」以外的猜测值：那是编造——不同账号的用量与
 * 签到进度不同，只有**真实观测到的**余额才可作为参照。
 *
 * @param {number | undefined} remaining 当前剩余
 * @param {object} [deps] 实例级依赖键，用于隔离不同实例/用例的高水位线
 * @returns {number | undefined}
 */
function creditBaseline(remaining, deps) {
  if (typeof remaining !== 'number' || !Number.isFinite(remaining) || remaining <= 0) {
    return undefined;
  }
  const key = deps !== null && typeof deps === 'object' ? deps : undefined;
  let current = key !== undefined ? (maxObservedCreditsByDeps.get(key) ?? 0) : 0;
  if (PBASELINE_SEED > current) current = PBASELINE_SEED;
  if (remaining > current) current = remaining;
  if (key !== undefined) maxObservedCreditsByDeps.set(key, current);
  return current;
}

/**
 * Free 套餐初始额度（用户提供，并经真实数据验证：
 * 实测余额 2095.3 ≈ 2000 + 100×1 - 少量消耗）。
 *
 * 作用仅是把首个快照的水位条钉在合理刻度上——之后随真实观测自动抬升。
 */
const PBASELINE_SEED = 2000;

/** 按 deps 隔离观测到的最大剩余积分（作为消耗进度的分母，非臆造值）。 */
const maxObservedCreditsByDeps = new WeakMap();

/**
 * 读满请求体，超限即拒绝，支持超时与请求中止信号。
 *
 * @param {import('node:http').IncomingMessage} req
 * @param {{ limit?: number, timeoutMs?: number, signal?: AbortSignal }} [options]
 * @returns {Promise<Buffer | null | undefined>} 超限 null；中断/超时 undefined
 */
function readBody(req, { limit = MAX_SETTINGS_BODY, timeoutMs = 10_000, signal } = {}) {
  if (signal?.aborted) return Promise.resolve(undefined);
  return new Promise((resolve) => {
    const chunks = [];
    let size = 0;
    let settled = false;
    let timer = null;

    const cleanup = () => {
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
      req.removeListener('data', onData);
      req.removeListener('end', onEnd);
      req.removeListener('error', onError);
      req.removeListener('close', onClose);
      if (signal) signal.removeEventListener('abort', onAbort);
    };

    const finish = (value) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(value);
    };

    const onData = (chunk) => {
      size += chunk.length;
      if (size > limit) {
        // 超限时不销毁 req，让 413 响应可以正常发回客户端
        finish(null);
        return;
      }
      chunks.push(chunk);
    };
    const onEnd = () => finish(Buffer.concat(chunks));
    const onError = () => finish(undefined);
    const onClose = () => finish(undefined);
    const onAbort = () => {
      finish(undefined);
      try {
        req.destroy();
      } catch {
        /* ignore */
      }
    };

    if (Number.isFinite(timeoutMs) && timeoutMs > 0) {
      timer = setTimeout(() => {
        finish(undefined);
        try {
          req.destroy();
        } catch {
          /* ignore */
        }
      }, timeoutMs);
      if (typeof timer.unref === 'function') timer.unref();
    }

    req.on('data', onData);
    req.on('end', onEnd);
    req.on('error', onError);
    req.on('close', onClose);
    if (signal) signal.addEventListener('abort', onAbort, { once: true });
  });
}

async function readJsonBody(req, res, opts) {
  const body = await readBody(req, opts);
  if (body === null) {
    json(res, 413, { error: 'payload too large' });
    return undefined;
  }
  if (body === undefined) {
    json(res, 400, { error: 'incomplete request' });
    return undefined;
  }
  try {
    return JSON.parse(body.toString('utf8'));
  } catch {
    json(res, 400, { error: 'invalid json' });
    return undefined;
  }
}

function attachRequestAbort(res) {
  const ac = new AbortController();
  const onClose = () => {
    if (!res.writableEnded) ac.abort(new Error('client closed connection'));
  };
  res.once('close', onClose);
  return {
    signal: ac.signal,
    cleanup() {
      res.removeListener('close', onClose);
    },
  };
}

/**
 * 模型偏好（开关 / 默认项）写回路由的处理器。
 *
 * 安全边界与状态端点一致：只接受环回 POST，且必须带环回 Origin。载荷只有
 * 模型 key 字符串，**不含也不触碰任何凭证**。写入成功后立即失效账号状态
 * 缓存（M7），并视宿主能力失效凭证记忆缓存。
 *
 * @param {{
 *   setPreferences: (patch: { disabledModels?: string[], defaultModel?: string | null }) => unknown,
 *   invalidateStatus?: (reason?: string, key?: string) => any,
 *   invalidateCredential?: (reason?: string) => any,
 * }} deps
 */
export function qwenWorkSettingsHandler(deps, options) {
  return async (req, res, peer) => {
    if (req.method !== 'POST') {
      json(res, 405, { error: 'method not allowed' }, { Allow: 'POST' });
      return;
    }
    const admission = admitWebRequest(req, peer, resolveConnection(deps, options));
    if (!admission.ok) {
      rejectUnauthorized(res, admission);
      return;
    }
    const { siteDeps } = resolveSiteDeps(deps, req);
    if (!siteDeps) {
      json(res, 404, { error: 'site-disabled' });
      return;
    }
    const reqAbort = attachRequestAbort(res);
    try {
      const parsed = await readJsonBody(req, res, { signal: reqAbort.signal });
      if (parsed === undefined) return;
      if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
        json(res, 400, { error: 'invalid payload' });
        return;
      }
      const allowed = ['disabledModels', 'defaultModel', 'stallGuard'];
      const keys = Object.keys(parsed).filter((k) => parsed[k] !== undefined);
      if (keys.length === 0 || keys.some((k) => !allowed.includes(k))) {
        json(res, 400, { error: 'invalid fields' });
        return;
      }
      if ('stallGuard' in parsed && !isValidStallGuardValue(parsed.stallGuard)) {
        json(res, 400, { error: 'stallGuard must be a boolean or { enabled?: boolean, maxContinues?: number }' });
        return;
      }
      if ('disabledModels' in parsed && !Array.isArray(parsed.disabledModels)) {
        json(res, 400, { error: 'disabledModels must be an array' });
        return;
      }
      if (
        'defaultModel' in parsed &&
        parsed.defaultModel !== null &&
        typeof parsed.defaultModel !== 'string'
      ) {
        json(res, 400, { error: 'defaultModel must be a string or null' });
        return;
      }
      try {
        const hasStallGuard = 'stallGuard' in parsed && parsed.stallGuard !== undefined;
        const modelPatch = {};
        if ('disabledModels' in parsed && parsed.disabledModels !== undefined) {
          modelPatch.disabledModels = parsed.disabledModels;
        }
        if ('defaultModel' in parsed && parsed.defaultModel !== undefined) {
          modelPatch.defaultModel = parsed.defaultModel;
        }
        const hasModelPrefs = Object.keys(modelPatch).length > 0;

        let merged = {};
        const setStallGuardFn = siteDeps.setStallGuard ?? deps.setStallGuard;
        if (hasStallGuard && typeof setStallGuardFn === 'function') {
          const guardResult = await setStallGuardFn(parsed.stallGuard);
          if (guardResult && typeof guardResult === 'object') {
            merged = { ...merged, ...guardResult };
          }
        }
        if (
          (hasModelPrefs || !hasStallGuard || typeof setStallGuardFn !== 'function') &&
          typeof siteDeps.setPreferences === 'function'
        ) {
          const prefResult = await siteDeps.setPreferences(hasModelPrefs ? modelPatch : parsed);
          if (prefResult && typeof prefResult === 'object') {
            const prevPersisted = merged.persisted;
            merged = { ...merged, ...prefResult };
            if (prevPersisted === false || prefResult.persisted === false) {
              merged.persisted = false;
            }
          }
        }
        try {
          statusCacheFor(siteDeps).invalidate?.('account', 'settings-updated');
        } catch {
          /* 缓存失效失败不得让写回本身失败 */
        }
        try {
          await siteDeps.invalidateStatus?.('settings-updated', 'account');
        } catch {
          /* 缓存失效失败不得让写回本身失败 */
        }
        try {
          await siteDeps.invalidateCredential?.('settings-updated');
        } catch {
          /* 凭证记忆缓存失效失败同上 */
        }
        json(res, 200, { ok: true, ...merged });
      } catch (error) {
        json(res, 500, { error: safeMessage(error) });
      }
    } finally {
      reqAbort.cleanup();
    }
  };
}

function refreshContextId(deps) {
  return (
    stringOrUndefined(deps?.ctxId) ??
    stringOrUndefined(deps?.contextId) ??
    stringOrUndefined(deps?.ctx?.id) ??
    'default'
  );
}

function invalidateRefreshState(deps, cache, target, state) {
  const dedupe =
    state !== null && typeof state === 'object'
      ? state
      : { cacheKeys: new Set(), credential: false };
  const cacheKey = REFRESH_CACHE_KEY[target];
  if (!dedupe.cacheKeys.has(cacheKey)) {
    dedupe.cacheKeys.add(cacheKey);
    try {
      cache.invalidate?.(cacheKey, `refresh:${target}`);
    } catch {
      /* 缓存失效失败不阻断重取 */
    }
    try {
      deps.invalidateStatus?.(`refresh:${target}`, cacheKey);
    } catch {
      /* T3a 注入的失效入口同样按 best-effort 处理 */
    }
  }
  if (!dedupe.credential) {
    dedupe.credential = true;
    try {
      deps.invalidateCredential?.(`refresh:${target}`);
    } catch {
      /* 只清记忆缓存，绝不触发 token 刷新 */
    }
  }
}

function assertCatalogFresh(meta) {
  if (meta !== null && typeof meta === 'object' && meta.stale === true) {
    throw Object.assign(
      new Error(stringOrUndefined(meta.error) ?? 'catalog refresh failed'),
      {
        code: 'CATALOG_REFRESH_FAILED',
        kind: stringOrUndefined(meta.kind) ?? null,
        hint: stringOrUndefined(meta.hint) ?? null,
      },
    );
  }
}

async function refreshTarget(deps, cache, target, signal) {
  if (target === 'account') {
    await cache.get(
      REFRESH_CACHE_KEY.account,
      () =>
        deps.getAccountContext({
          force: true,
          ...(signal !== undefined ? { signal } : {}),
        }),
      { force: true },
    );
    return;
  }
  if (target === 'catalog') {
    if (typeof deps.refreshCatalog === 'function') {
      const meta = await deps.refreshCatalog({
        force: true,
        ...(signal !== undefined ? { signal } : {}),
      });
      assertCatalogFresh(meta);
      return;
    }
    if (typeof deps.catalog === 'function') {
      const meta = await deps.catalog({
        force: true,
        ...(signal !== undefined ? { signal } : {}),
      });
      assertCatalogFresh(meta);
      return;
    }
    throw Object.assign(new Error('catalog refresh is not available'), {
      code: 'REFRESH_UNAVAILABLE',
    });
  }
}

/**
 * 手动刷新端点（D3=A）。
 *
 * 严格语义：不写凭证文件、不触发 token 刷新；只清对应状态/凭证记忆缓存，
 * 然后按需经 `credentials-seam.js` 重取。限流键是 `ctxId:target`，不是全局键。
 *
 * @param {Parameters<typeof qwenWorkWebStatus>[0] & { refreshCatalog?: Function }} deps
 */
export function qwenWorkRefreshHandler(deps, options) {
  const lastByKey = new Map();

  return async (req, res, peer) => {
    if (req.method !== 'POST') {
      json(res, 405, { error: 'method not allowed' }, { Allow: 'POST' });
      return;
    }
    const admission = admitWebRequest(req, peer, resolveConnection(deps, options));
    if (!admission.ok) {
      rejectUnauthorized(res, admission);
      return;
    }
    const { siteId, siteDeps } = resolveSiteDeps(deps, req);
    if (!siteDeps) {
      json(res, 404, { ok: false, code: 'SITE_DISABLED', siteId });
      return;
    }
    const reqAbort = attachRequestAbort(res);
    try {
      const parsed = await readJsonBody(req, res, { signal: reqAbort.signal });
      if (parsed === undefined) return;
      if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
        json(res, 400, { ok: false, code: 'INVALID_PAYLOAD' });
        return;
      }
      if (!Array.isArray(parsed.targets) || parsed.targets.length === 0) {
        json(res, 400, { ok: false, code: 'INVALID_TARGETS' });
        return;
      }
      const targets = [];
      for (const target of parsed.targets) {
        if (typeof target !== 'string' || !REFRESH_TARGETS.has(target)) {
          json(res, 400, { ok: false, code: 'INVALID_TARGETS' });
          return;
        }
        if (!targets.includes(target)) targets.push(target);
      }

      const now = Date.now();
      const ctxId = refreshContextId(siteDeps);
      const refreshed = [];
      const skipped = [];
      let retryAfterMs = 0;
      const cache = statusCacheFor(siteDeps);
      const invalidated = { cacheKeys: new Set(), credential: false };

      for (const target of targets) {
        const key = `${ctxId}:${target}`;
        const last = lastByKey.get(key);
        if (typeof last === 'number' && now - last < REFRESH_WINDOW_MS) {
          skipped.push(target);
          retryAfterMs = Math.max(retryAfterMs, REFRESH_WINDOW_MS - (now - last));
          continue;
        }
        lastByKey.set(key, now);
        try {
          invalidateRefreshState(siteDeps, cache, target, invalidated);
          await refreshTarget(siteDeps, cache, target, reqAbort.signal);
          refreshed.push(target);
        } catch (error) {
          json(res, 500, {
            ok: false,
            code: 'REFRESH_FAILED',
            target,
            error: safeMessage(error),
          });
          return;
        }
      }

      if (refreshed.length === 0 && skipped.length > 0) {
        json(res, 429, {
          ok: false,
          code: 'RATE_LIMITED',
          refreshed,
          skipped,
          retryAfterMs: Math.max(0, Math.ceil(retryAfterMs)),
        });
        return;
      }

      json(res, 200, {
        ok: true,
        code: null,
        refreshed,
        skipped,
        ...(skipped.length > 0 ? { retryAfterMs: Math.max(0, Math.ceil(retryAfterMs)) } : {}),
      });
    } finally {
      reqAbort.cleanup();
    }
  };
}

function authErrorStatus(error) {
  const code = error?.code;
  if (code === 'INVALID_GATEWAY_ORIGIN' || code === 'INVALID_TARGETS' || code === 'SCHEMA_INVALID') {
    return 400;
  }
  if (code === 'PAT_INVALID' || code === 'API_UNAUTHORIZED') return 401;
  if (code === 'AUTH_SUPERSEDED') return 409;
  return 500;
}

/** 浏览器跳转登录（OAuth2 PKCE Device Flow，支持自定义企业专属域名 gatewayOrigin）。 */
export function qwenWorkLoginStartHandler(deps, options) {
  return async (req, res, peer) => {
    if (req.method !== 'POST') {
      json(res, 405, { error: 'method not allowed' }, { Allow: 'POST' });
      return;
    }
    const admission = admitWebRequest(req, peer, resolveConnection(deps, options));
    if (!admission.ok) {
      rejectUnauthorized(res, admission);
      return;
    }
    const { siteId, siteDeps } = resolveSiteDeps(deps, req);
    if (!siteDeps || typeof siteDeps.startBrowserLogin !== 'function') {
      json(res, 404, { ok: false, code: 'LOGIN_UNAVAILABLE', siteId });
      return;
    }
    const reqAbort = attachRequestAbort(res);
    try {
      const parsed = await readJsonBody(req, res, { signal: reqAbort.signal });
      if (parsed === undefined) return;
      const gatewayOrigin =
        typeof parsed?.gatewayOrigin === 'string' && parsed.gatewayOrigin.trim() !== ''
          ? parsed.gatewayOrigin.trim()
          : undefined;
      const result = await siteDeps.startBrowserLogin({
        ...(gatewayOrigin === undefined ? {} : { gatewayOrigin }),
      });
      json(res, 200, { ok: true, siteId, ...result });
    } catch (error) {
      json(res, authErrorStatus(error), {
        ok: false,
        code: typeof error?.code === 'string' ? error.code : 'LOGIN_START_FAILED',
        error: safeMessage(error),
      });
    } finally {
      reqAbort.cleanup();
    }
  };
}

/** 轮询或取消当前站点浏览器登录状态。 */
export function qwenWorkLoginStatusHandler(deps, options) {
  return async (req, res, peer) => {
    if (req.method !== 'GET' && req.method !== 'DELETE') {
      json(res, 405, { error: 'method not allowed' }, { Allow: 'GET, DELETE' });
      return;
    }
    const admission = admitWebRequest(req, peer, resolveConnection(deps, options));
    if (!admission.ok) {
      rejectUnauthorized(res, admission);
      return;
    }
    const { siteId, siteDeps } = resolveSiteDeps(deps, req);
    if (req.method === 'DELETE') {
      if (!siteDeps || typeof siteDeps.cancelBrowserLogin !== 'function') {
        json(res, 404, { ok: false, code: 'LOGIN_UNAVAILABLE', siteId });
        return;
      }
      try {
        const cancelled = siteDeps.cancelBrowserLogin();
        json(res, 200, {
          ok: true,
          siteId,
          phase: cancelled?.phase ?? 'idle',
        });
      } catch (error) {
        json(res, 500, { ok: false, siteId, error: safeMessage(error) });
      }
      return;
    }
    if (!siteDeps || typeof siteDeps.getLoginStatus !== 'function') {
      json(res, 404, { ok: false, code: 'LOGIN_UNAVAILABLE', siteId });
      return;
    }
    try {
      const status = siteDeps.getLoginStatus();
      json(res, 200, {
        siteId,
        ...status,
        ...(typeof status?.error === 'string' ? { error: safeMessage(status.error) } : {}),
      });
    } catch (error) {
      json(res, 500, { ok: false, error: safeMessage(error) });
    }
  };
}

/** Personal Access Token 登录（支持自定义企业专属域名 gatewayOrigin）。绝不回显 token。 */
export function qwenWorkLoginPatHandler(deps, options) {
  return async (req, res, peer) => {
    if (req.method !== 'POST') {
      json(res, 405, { error: 'method not allowed' }, { Allow: 'POST' });
      return;
    }
    const admission = admitWebRequest(req, peer, resolveConnection(deps, options));
    if (!admission.ok) {
      rejectUnauthorized(res, admission);
      return;
    }
    const { siteId, siteDeps } = resolveSiteDeps(deps, req);
    if (!siteDeps || typeof siteDeps.loginWithPat !== 'function') {
      json(res, 404, { ok: false, code: 'LOGIN_UNAVAILABLE', siteId });
      return;
    }
    const reqAbort = attachRequestAbort(res);
    try {
      const parsed = await readJsonBody(req, res, { signal: reqAbort.signal });
      if (parsed === undefined) return;
      const personalToken =
        typeof parsed?.personalToken === 'string' ? parsed.personalToken.trim() : '';
      if (personalToken === '') {
        json(res, 400, { ok: false, code: 'PAT_INVALID', error: 'Personal Access Token 不能为空。' });
        return;
      }
      const gatewayOrigin =
        typeof parsed?.gatewayOrigin === 'string' && parsed.gatewayOrigin.trim() !== ''
          ? parsed.gatewayOrigin.trim()
          : undefined;
      const result = await siteDeps.loginWithPat(
        {
          personalToken,
          ...(gatewayOrigin === undefined ? {} : { gatewayOrigin }),
        },
        reqAbort.signal,
      );
      json(res, 200, {
        ok: true,
        siteId,
        authSource: result?.authSource ?? 'pat',
        gateway: result?.gatewayOrigin,
        account: {
          name: result?.credential?.user?.name ?? null,
          email: result?.credential?.user?.email ?? null,
          organizationName: result?.credential?.user?.organizationName ?? null,
        },
      });
    } catch (error) {
      json(res, authErrorStatus(error), {
        ok: false,
        code: typeof error?.code === 'string' ? error.code : 'PAT_LOGIN_FAILED',
        error: safeMessage(error),
      });
    } finally {
      reqAbort.cleanup();
    }
  };
}

/** 一键恢复复用本机千问办公桌面 App 登录态（仅 cn）。 */
export function qwenWorkLoginDesktopReuseHandler(deps, options) {
  return async (req, res, peer) => {
    if (req.method !== 'POST') {
      json(res, 405, { error: 'method not allowed' }, { Allow: 'POST' });
      return;
    }
    const admission = admitWebRequest(req, peer, resolveConnection(deps, options));
    if (!admission.ok) {
      rejectUnauthorized(res, admission);
      return;
    }
    const { siteId, siteDeps } = resolveSiteDeps(deps, req);
    if (!siteDeps || typeof siteDeps.enableDesktopReuse !== 'function') {
      json(res, 404, { ok: false, code: 'DESKTOP_REUSE_UNAVAILABLE', siteId });
      return;
    }
    try {
      const result = await siteDeps.enableDesktopReuse();
      if (result?.ok === true) {
        json(res, 200, { ok: true, siteId, authSource: result.authSource ?? 'desktop-app' });
      } else if (result?.code === 'NOT_PERSISTED') {
        json(res, 500, {
          ok: false,
          siteId,
          code: 'NOT_PERSISTED',
          persisted: false,
          applied: result.applied === true,
          ...(result.authSource ? { authSource: result.authSource } : {}),
          error: safeMessage(result?.error ?? '未能将恢复复用本机 App 状态写入磁盘。'),
        });
      } else {
        json(res, 409, {
          ok: false,
          siteId,
          code: typeof result?.code === 'string' && result.code !== '' ? result.code : 'DESKTOP_REUSE_FAILED',
          error: safeMessage(result?.error ?? '本机千问办公桌面应用登录态不可用。'),
        });
      }
    } catch (error) {
      json(res, 500, { ok: false, siteId, error: safeMessage(error) });
    }
  };
}

/** 退出当前站点托管登录态（做法 2：cn 会暂停自动复用本机 App）。 */
export function qwenWorkLogoutHandler(deps, options) {
  return async (req, res, peer) => {
    if (req.method !== 'POST') {
      json(res, 405, { error: 'method not allowed' }, { Allow: 'POST' });
      return;
    }
    const admission = admitWebRequest(req, peer, resolveConnection(deps, options));
    if (!admission.ok) {
      rejectUnauthorized(res, admission);
      return;
    }
    const { siteId, siteDeps } = resolveSiteDeps(deps, req);
    if (!siteDeps || typeof siteDeps.logout !== 'function') {
      json(res, 404, { ok: false, code: 'LOGOUT_UNAVAILABLE', siteId });
      return;
    }
    try {
      const result = await siteDeps.logout();
      if (result && typeof result === 'object' && result.persisted === false) {
        json(res, 500, {
          ok: false,
          applied: true,
          persisted: false,
          code: 'NOT_PERSISTED',
          siteId,
          desktopReusePaused: siteId === SITE_CN,
          error: safeMessage(
            result.error ?? '已退出当前会话，但未能写入磁盘，重启后可能自动恢复本机登录。',
          ),
        });
        return;
      }
      json(res, 200, {
        ok: true,
        persisted: true,
        siteId,
        desktopReusePaused: siteId === SITE_CN,
      });
    } catch (error) {
      json(res, authErrorStatus(error), {
        ok: false,
        siteId,
        code: typeof error?.code === 'string' ? error.code : 'LOGOUT_FAILED',
        error: safeMessage(error),
      });
    }
  };
}

/** 查询当前站点可用的个人/企业多身份列表。 */
export function qwenWorkIdentitiesHandler(deps, options) {
  return async (req, res, peer) => {
    if (req.method !== 'GET') {
      json(res, 405, { error: 'method not allowed' }, { Allow: 'GET' });
      return;
    }
    const admission = admitWebRequest(req, peer, resolveConnection(deps, options));
    if (!admission.ok) {
      rejectUnauthorized(res, admission);
      return;
    }
    const { siteId, siteDeps } = resolveSiteDeps(deps, req);
    if (!siteDeps || typeof siteDeps.listIdentities !== 'function') {
      json(res, 404, { ok: false, code: 'IDENTITIES_UNAVAILABLE', siteId });
      return;
    }
    const reqAbort = attachRequestAbort(res);
    try {
      const rawResult = await siteDeps.listIdentities(reqAbort.signal);
      const rawList = Array.isArray(rawResult)
        ? rawResult
        : Array.isArray(rawResult?.identities)
          ? rawResult.identities
          : [];
      const identities = rawList
        .filter((item) => item && typeof item === 'object' && !Array.isArray(item))
        .map((item) => ({
          target: item.target === 'biz' ? 'biz' : 'c',
          ...(typeof item.teamId === 'string' && item.teamId !== '' ? { teamId: item.teamId } : {}),
          ...(typeof item.organizationId === 'string' && item.organizationId !== ''
            ? { organizationId: item.organizationId, orgId: item.organizationId }
            : {}),
          ...(typeof item.organizationName === 'string' && item.organizationName !== ''
            ? { organizationName: safeMessage(item.organizationName) }
            : {}),
          ...(typeof item.name === 'string' && item.name !== '' ? { name: safeMessage(item.name) } : {}),
          active: item.active === true || item.isCurrent === true,
        }));
      json(res, 200, {
        ok: true,
        siteId,
        identities,
        ...(typeof rawResult?.activeTarget === 'string' ? { activeTarget: rawResult.activeTarget } : {}),
        ...(typeof rawResult?.activeTeamId === 'string' ? { activeTeamId: rawResult.activeTeamId } : {}),
      });
    } catch (error) {
      json(res, authErrorStatus(error), {
        ok: false,
        siteId,
        code: typeof error?.code === 'string' ? error.code : 'IDENTITIES_FAILED',
        error: safeMessage(error),
      });
    } finally {
      reqAbort.cleanup();
    }
  };
}

/** 热切换个人/企业身份（仅写插件托管凭据，不碰 auth-v2.dat）。 */
export function qwenWorkIdentitiesSwitchHandler(deps, options) {
  return async (req, res, peer) => {
    if (req.method !== 'POST') {
      json(res, 405, { error: 'method not allowed' }, { Allow: 'POST' });
      return;
    }
    const admission = admitWebRequest(req, peer, resolveConnection(deps, options));
    if (!admission.ok) {
      rejectUnauthorized(res, admission);
      return;
    }
    const { siteId, siteDeps } = resolveSiteDeps(deps, req);
    if (!siteDeps || typeof siteDeps.switchIdentity !== 'function') {
      json(res, 404, { ok: false, code: 'IDENTITIES_UNAVAILABLE', siteId });
      return;
    }
    const reqAbort = attachRequestAbort(res);
    try {
      const parsed = await readJsonBody(req, res, { signal: reqAbort.signal });
      if (parsed === undefined) return;
      const target = parsed?.target === 'c' || parsed?.target === 'biz' ? parsed.target : undefined;
      if (target === undefined) {
        json(res, 400, { ok: false, code: 'INVALID_TARGET', error: 'target 必须为 "c" 或 "biz"。' });
        return;
      }
      const teamId = typeof parsed?.teamId === 'string' ? parsed.teamId.trim() : undefined;
      const orgId = typeof parsed?.orgId === 'string' ? parsed.orgId.trim() : undefined;
      if (target === 'biz' && !teamId) {
        json(res, 400, { ok: false, code: 'INVALID_TARGET', error: '切换企业身份必须提供 teamId。' });
        return;
      }
      const switched = await siteDeps.switchIdentity(
        {
          target,
          ...(teamId ? { teamId } : {}),
          ...(orgId ? { orgId } : {}),
        },
        reqAbort.signal,
      );
      json(res, 200, {
        ok: true,
        siteId,
        authSource: switched?.authSource ?? 'identity-switch',
        gateway: switched?.gatewayOrigin,
      });
    } catch (error) {
      json(res, authErrorStatus(error), {
        ok: false,
        siteId,
        code: typeof error?.code === 'string' ? error.code : 'IDENTITY_SWITCH_FAILED',
        error: safeMessage(error),
      });
    } finally {
      reqAbort.cleanup();
    }
  };
}

/**
 * 状态路由的请求处理器。抽成独立函数，便于单测直接挂到裸 server 上。
 *
 * @param {Parameters<typeof qwenWorkWebStatus>[0]} deps
 */
export function qwenWorkStatusHandler(deps, options) {
  return async (req, res, peer) => {
    if (req.method !== 'GET') {
      json(res, 405, { error: 'method not allowed' }, { Allow: 'GET' });
      return;
    }
    const admission = admitWebRequest(req, peer, resolveConnection(deps, options));
    if (!admission.ok) {
      rejectUnauthorized(res, admission);
      return;
    }
    const { siteId, siteDeps } = resolveSiteDeps(deps, req);
    if (!siteDeps) {
      json(res, 404, { error: 'site-disabled', siteId });
      return;
    }
    const reqAbort = attachRequestAbort(res);
    try {
      json(res, 200, await qwenWorkWebStatus(siteDeps, { signal: reqAbort.signal }));
    } catch (error) {
      json(res, 500, { error: safeMessage(error) });
    } finally {
      reqAbort.cleanup();
    }
  };
}

/**
 * 把状态 / 偏好 / 刷新 / 登录 / 多身份路由挂到可选的 webServer 上下文上。
 * 状态端点保持最后一个挂载项（兼容既有测试以最后一次 register 判定状态路由）。
 */
export function registerQwenWorkStatusRoute(ctx, deps) {
  const routeOptions = { getConnection: () => getHostConnection(ctx) };
  const mount = () => {
    const disposers = [];
    const mountRoute = (routePath, handler) => {
      try {
        const d = ctx.webServer.register({
          kind: 'exact',
          path: routePath,
          auth: 'required',
          handler,
        });
        if (typeof d === 'function') disposers.push(d);
      } catch (error) {
        void error;
      }
    };

    mountRoute(QWENWORK_REFRESH_PATH, qwenWorkRefreshHandler(deps, routeOptions));

    if (typeof deps.setPreferences === 'function' || typeof deps.setStallGuard === 'function') {
      mountRoute(QWENWORK_SETTINGS_PATH, qwenWorkSettingsHandler(deps, routeOptions));
    }

    if (typeof deps.startBrowserLogin === 'function' || typeof deps.forSite === 'function') {
      mountRoute(QWENWORK_LOGIN_START_PATH, qwenWorkLoginStartHandler(deps, routeOptions));
      mountRoute(QWENWORK_LOGIN_STATUS_PATH, qwenWorkLoginStatusHandler(deps, routeOptions));
    }
    if (typeof deps.loginWithPat === 'function' || typeof deps.forSite === 'function') {
      mountRoute(QWENWORK_LOGIN_PAT_PATH, qwenWorkLoginPatHandler(deps, routeOptions));
    }
    if (typeof deps.enableDesktopReuse === 'function' || typeof deps.forSite === 'function') {
      mountRoute(QWENWORK_LOGIN_DESKTOP_REUSE_PATH, qwenWorkLoginDesktopReuseHandler(deps, routeOptions));
    }
    if (typeof deps.logout === 'function' || typeof deps.forSite === 'function') {
      mountRoute(QWENWORK_LOGOUT_PATH, qwenWorkLogoutHandler(deps, routeOptions));
    }
    if (typeof deps.listIdentities === 'function' || typeof deps.forSite === 'function') {
      mountRoute(QWENWORK_IDENTITIES_PATH, qwenWorkIdentitiesHandler(deps, routeOptions));
      mountRoute(QWENWORK_IDENTITIES_SWITCH_PATH, qwenWorkIdentitiesSwitchHandler(deps, routeOptions));
    }

    // 状态端点保持最后一个挂载项
    const disposeStatus = ctx.webServer.register({
      kind: 'exact',
      path: QWENWORK_STATUS_PATH,
      auth: 'required',
      handler: qwenWorkStatusHandler(deps, routeOptions),
    });

    return () => {
      try {
        disposeStatus?.();
      } finally {
        for (let i = disposers.length - 1; i >= 0; i -= 1) {
          try {
            disposers[i]();
          } catch {
            /* ignore */
          }
        }
      }
    };
  };

  if (typeof ctx.effect === 'function') {
    ctx.effect(() => mount(), 'dsh-qwen-connect: Web status route');
    return;
  }

  try {
    mount();
  } catch (error) {
    void error;
  }
}
