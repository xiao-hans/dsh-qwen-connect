/**
 * QwenWorkCN 网关 REST 客户端。
 *
 * 全部端点均在实测中返回 HTTP 200：
 *   GET /api/v2/quota/usage                                                   额度
 *   GET /api/v2/user/plan                                                     套餐
 *   GET /api/v3/user/status                                                   账号状态
 *   GET /api/v1/adapter/user/account-context?include=user,plan,quota,page,data_sharing
 *   GET /api/v1/adapter/auth/identities                                       身份
 *   GET /algo/api/v1/ping                                                     连通性
 *
 * 注意：/api/v2/model/list 与 /api/v2/service/pro/sse/* 需要 WASM 签名，403，
 * 不属于本模块职责（由签名会话模块负责）。
 */

import { randomUUID } from 'node:crypto';

import {
  QwenAuthError,
  ErrorCode,
  formatErrorChain,
  redactSecrets,
  readBoundedResponseText,
} from './errors.js';
import { DEFAULT_BASE_URL } from './auth.js';
import { normalizeSiteId, siteOf } from './sites.js';

/** 与 App 1.0.5 保持一致的客户端标识 */
export const APP_VERSION = '1.0.5';
export const APP_RELEASE_VERSION = '1.0.5-26090806';
export const APP_BUILD = '26090806';

export function buildHeaders(token, platform = process.platform, arch = process.arch, requestId = undefined) {
  return {
    authorization: `Bearer ${token}`,
    'user-agent': `qoderwork/${APP_VERSION}`,
    'x-qwenwork-version': APP_VERSION,
    'x-qwenwork-release-version': APP_RELEASE_VERSION,
    'x-qwenwork-build': APP_BUILD,
    'x-qwenwork-platform': platform,
    'x-qwenwork-arch': arch,
    'x-qwenwork-channel': 'stable',
    // 每个网关请求一个全新的 X-Request-Id：缺它等于「无客户端自述」。
    // 缺它等于「无客户端自述」。可选传入以便调用方与自己的 trace 关联；
    // 缺省/非法时内部生成，签名向后兼容。
    'x-request-id': typeof requestId === 'string' && requestId !== '' ? requestId : randomUUID(),
    accept: 'application/json',
  };
}

export const ENDPOINTS = {
  ping: '/algo/api/v1/ping',
  quotaUsage: '/api/v2/quota/usage',
  userPlan: '/api/v2/user/plan',
  userStatus: '/api/v3/user/status',
  accountContext: '/api/v1/adapter/user/account-context?include=user,plan,quota,page,data_sharing',
  identities: '/api/v1/adapter/auth/identities',
  // 钱包：个人账号（total/used 为 null）专用；is_biz 账号不请求。
  // 字段形态按上游实测校准，未做付费探针。
  wallets: '/api/v1/adapter/user/wallets',
  enterpriseQuota: '/api/v1/adapter/biz/settings/enterprise/quota',
};

/** wallets 载荷里「池 → 展示名」的映射（顺序即展示顺序）。 */
const WALLET_POOL_KEYS = [
  ['daily_credits', 'daily'],
  ['monthly_credits', 'monthly'],
  ['longterm_credits', 'long-term'],
];

/**
 * 低层 GET：统一错误分类。
 */
export async function apiGet(pathname, token, opts = {}) {
  const baseUrl =
    opts.baseUrl ??
    (opts.siteId !== undefined ? siteOf(normalizeSiteId(opts.siteId)).gateway : DEFAULT_BASE_URL);
  const doFetch = opts.fetchImpl ?? globalThis.fetch;
  const timeoutMs = opts.timeoutMs ?? 20_000;
  // 本次调用的请求标识：显式传入时沿用（便于与调用方 trace 对齐），否则由
  // buildHeaders 内部生成一个随机 UUID。每次 apiGet 调用必有一个新值。
  const requestId = opts.requestId;
  const headers = buildHeaders(token, opts.platform, opts.arch, requestId);
  if (opts.headers && typeof opts.headers === 'object' && !Array.isArray(opts.headers)) {
    for (const [key, value] of Object.entries(opts.headers)) {
      if (value !== undefined && value !== null) {
        const lower = key.toLowerCase();
        if (lower in headers && lower !== key) delete headers[lower];
        headers[key] = String(value);
      }
    }
  }
  const ac = new AbortController();
  const externalSignal = opts.signal;
  let onExternalAbort;
  if (externalSignal) {
    if (externalSignal.aborted) {
      ac.abort(externalSignal.reason);
    } else {
      onExternalAbort = () => ac.abort(externalSignal.reason);
      externalSignal.addEventListener('abort', onExternalAbort, { once: true });
    }
  }
  const timer = setTimeout(() => ac.abort(), timeoutMs);
  let res;
  let text = '';
  try {
    res = await doFetch(baseUrl + pathname, {
      method: 'GET',
      headers,
      signal: ac.signal,
    });
    try {
      text = await readBoundedResponseText(res, { signal: ac.signal });
    } catch (readErr) {
      if (ac.signal.aborted || readErr?.name === 'AbortError' || readErr?.name === 'TimeoutError') {
        throw readErr;
      }
      if (res.ok) throw readErr;
      text = '';
    }
  } catch (e) {
    throw new QwenAuthError(
      ErrorCode.API_ERROR,
      `请求 ${pathname} 失败（网络错误）：${redactSecrets(formatErrorChain(e))}`,
      { cause: e, retryable: true },
    );
  } finally {
    clearTimeout(timer);
    if (externalSignal && onExternalAbort) {
      externalSignal.removeEventListener('abort', onExternalAbort);
    }
  }

  const safeText = redactSecrets(text).slice(0, 200);
  if (res.status === 401 || res.status === 403) {
    throw new QwenAuthError(
      ErrorCode.API_UNAUTHORIZED,
      `请求 ${pathname} 鉴权失败（HTTP ${res.status}）：${safeText}`,
    );
  }
  if (!res.ok) {
    throw new QwenAuthError(
      ErrorCode.API_ERROR,
      `请求 ${pathname} 失败（HTTP ${res.status}）：${safeText}`,
      { retryable: res.status === 429 || res.status >= 500 },
    );
  }
  try {
    return text ? JSON.parse(text) : null;
  } catch (e) {
    throw new QwenAuthError(
      ErrorCode.API_ERROR,
      `请求 ${pathname} 的响应不是合法 JSON。`,
      { cause: e },
    );
  }
}

// ---------------------------------------------------------------------------
// 业务查询
// ---------------------------------------------------------------------------

/** 连通性探针 */
export async function ping(opts = {}) {
  return apiGet(ENDPOINTS.ping, opts.token ?? '', opts);
}

/**
 * 从 account-context 响应中抽取积分/额度/套餐（主数据源）。
 */
export function extractAccountContext(payload) {
  const data = payload?.data ?? payload ?? {};
  const quota = data.quota ?? {};
  const plan = data.plan ?? {};
  const user = data.user ?? {};
  const page = data.page ?? {};

  const remaining = firstNumber(quota.remaining, quota.remaining_quota, quota.left);
  const total = firstNumber(quota.total, quota.total_quota, quota.limit);
  // 服务端对 Free 套餐返回 total: null，此时 used 也多为 null（而非 0）
  const used = firstNumber(quota.used, quota.used_quota);
  const dataSharingMode = nonEmptyString(
    data.data_sharing?.mode ?? payload?.data_sharing?.mode,
  );
  const organizationName = nonEmptyString(
    data.organization?.name ??
      payload?.organization?.name ??
      user.organization?.name ??
      plan.organization?.name,
  );

  return {
    user: {
      id: user.id ?? null,
      name: user.name ?? null,
      username: user.username ?? null,
      email: user.email ?? null,
      isBiz: user.is_biz ?? false,
      isVerified: user.is_verified ?? null,
      isActive: user.is_active ?? null,
    },
    plan: {
      pid: plan.pid ?? null,
      name: plan.name ?? null,
      userType: plan.user_type ?? null,
      isPersonalVersion: plan.is_personal_version ?? null,
      isSubscribed: plan.is_subscribed ?? null,
      subscriptionStatus: plan.subscription_status ?? null,
      period: plan.period || null,
      nextDueDate: normalizeDate(plan.next_due_date),
      nextDeductDate: normalizeDate(plan.next_deduct_date),
      sessions: plan.sessions ?? null,
      storage: plan.storage ?? null,
    },
    quota: {
      remaining,
      total,
      used,
      unit: quota.unit ?? 'credits',
      exceeded: quota.exceeded ?? null,
      // 百分比字段缺失时按 remaining/total 推导；Free 套餐 total 为 null 时保持 null
      usedPercentage: firstNumber(quota.used_percentage, quota.total_usage_percentage)
        ?? (total ? Math.round(((used ?? 0) / total) * 100) : null),
    },
    // page_quota 位于 account-context 的 page 段（不是 plan 段）
    page: {
      quota: page.page_quota ?? null,
      monthRequests: page.month_requests ?? null,
      monthTraffic: page.month_traffic ?? null,
      customHostname: page.custom_hostname ?? null,
      accessCode: page.access_code ?? null,
      databaseEnabled: page.page_database_enabled ?? null,
    },
    ...(dataSharingMode === undefined ? {} : { dataSharingMode }),
    ...(organizationName === undefined ? {} : { organizationName }),
    raw: payload,
  };
}

/** 额度（独立的轻量端点，字段是 snake_case） */
export function extractQuotaUsage(payload) {
  if (!payload || typeof payload !== 'object') return null;
  return {
    userId: payload.user_id ?? null,
    userType: payload.user_type ?? null,
    totalUsagePercentage: payload.total_usage_percentage ?? null,
    isHighestTier: payload.is_highest_tier ?? null,
    isQuotaExceeded: payload.is_quota_exceeded ?? null,
    isPlanQuotaProrated: payload.is_plan_quota_prorated ?? null,
    userQuota: payload.user_quota ?? null,
    addOnQuota: payload.add_on_quota ?? null,
    orgResourcePackage: payload.org_resource_package ?? null,
  };
}

/** 套餐 */
export function extractUserPlan(payload) {
  if (!payload || typeof payload !== 'object') return null;
  return {
    userType: payload.user_type ?? null,
    planTierName: payload.plan_tier_name ?? null,
    planTier: payload.plan_tier ?? null,
    isPersonalVersion: payload.is_personal_version ?? null,
    organization: payload.organization ?? null,
  };
}

/**
 * 取钱包。个人账号（account-context 的 total/used 为 null）专用。
 *
 * 字段形态：
 *   - `walletsPath: '/api/v1/adapter/user/wallets'`（qwenwork 站点常量）
 *   - 池字段 `daily_credits` / `monthly_credits` / `longterm_credits`，每个带 `total_balance`
 *   - 批次 `active_wallets.wallets[]`，每条 `{ balance, valid_to }`
 * 未做付费探针实测；读失败由调用方降级（不降级余额）。
 */
export async function fetchWallets(token, opts = {}) {
  return apiGet(ENDPOINTS.wallets, token, opts);
}

/**
 * 解析 wallets 载荷（纯函数，**永不抛**）。
 *
 * 返回形状（只增不改？不是——这是新函数，形状由本片定义）：
 *   {
 *     balance: number|null,          // 各池 total_balance 之和；无池即 null（不是 0）
 *     pools: [{ kind, remaining, validTo }],  // kind: daily|monthly|long-term，数值来自 API
 *     runsOutAt: string|null,        // 最早到期的**有效**批次（同刻合并）；未知即 null
 *     runsOut: number|null,          // 该批次剩余合计，钳制到 ≤ opts.remaining
 *   }
 *
 * 红线 4：全部数字来自上游；缺失保持 null，绝不补 0、不估算。
 *
 * ⚠️ `valid_to` 缺失／不可解析 → `runsOutAt: null`，语义是「下一批未知」，
 * **不是**「永不到期」——该批次可能先于其他批次结束。
 *
 * @param {unknown} payload wallets 响应（可能是 {data:{...}} 信封，也可能已是内层）
 * @param {{ remaining?: number|null, now?: number }} [opts]
 *   remaining：account-context 的剩余值，用于钳制 runsOut（≤ remaining）
 * @returns {{ balance: number|null, pools: Array<{kind: string, remaining: number, validTo: string|null}>,
 *   runsOutAt: string|null, runsOut: number|null }}
 */
export function parseWalletPools(payload, opts = {}) {
  const out = { balance: null, pools: [], runsOutAt: null, runsOut: null };
  try {
    // 信封解包：data 对象优先，否则信封本身
    const envelope = payload && typeof payload === 'object' ? payload : null;
    if (envelope === null) return out;
    const data =
      envelope.data && typeof envelope.data === 'object' && !Array.isArray(envelope.data)
        ? envelope.data
        : envelope;

    let sum = null;
    for (const [key, kind] of WALLET_POOL_KEYS) {
      const pool = data[key];
      if (pool === null || typeof pool !== 'object') continue;
      const remaining = finiteNumber(pool.total_balance ?? pool.totalBalance);
      // 空池（0 / 缺失）不产出条目：卡片不该出现「daily 0」这种噪声
      if (remaining === null || remaining <= 0) continue;
      const validTo = stringOrNull(pool.valid_to ?? pool.validTo);
      out.pools.push({ kind, remaining, validTo });
      sum = (sum ?? 0) + remaining;
    }
    out.balance = sum;

    const lapse = nextLapseOf(data, opts.now);
    if (lapse !== null) {
      out.runsOutAt = new Date(lapse.at).toISOString();
      const cap = finiteNumber(opts.remaining);
      // 钳制：下一批到期只会带走「还剩的」，不会多于当前余额
      out.runsOut = cap === null ? lapse.left : Math.min(lapse.left, cap);
    }
  } catch {
    /* 解析函数永不抛：畸形载荷退化为「无钱包数据」 */
  }
  return out;
}

/**
 * 最早到期的有效批次（同刻合并）。
 *
 * 规则：
 *   - `active_wallets.wallets` 不是数组 → null（无批次信息）
 *   - 跳过余额为 0／缺失的批次，跳过已到期（t ≤ now）的批次
 *   - **任一**有效批次缺 `valid_to`／不可解析 → 整条结果为 null（可能先到期）
 *   - 同一时刻到期的多个批次合并为一批（余额相加）
 *
 * @returns {{ at: number, left: number } | null}
 */
function nextLapseOf(data, nowInput) {
  const now = typeof nowInput === 'number' && Number.isFinite(nowInput) ? nowInput : Date.now();
  const list = (data.active_wallets ?? data.activeWallets)?.wallets;
  if (!Array.isArray(list)) return null;
  let at = 0;
  let left = 0;
  for (const wallet of list) {
    if (wallet === null || typeof wallet !== 'object') continue;
    const balance = finiteNumber(wallet.balance);
    if (balance === null || balance <= 0) continue;
    const atText = wallet.valid_to ?? wallet.validTo;
    const t = typeof atText === 'string' && atText.trim() !== '' ? Date.parse(atText) : Number.NaN;
    if (!Number.isFinite(t)) return null;
    if (t <= now) continue;
    if (at === 0 || t < at) {
      at = t;
      left = balance;
    } else if (t === at) {
      left += balance;
    }
  }
  return at === 0 ? null : { at, left };
}

function finiteNumber(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function stringOrNull(value) {
  return typeof value === 'string' && value.trim() !== '' ? value : null;
}

/** 打包查询账号概览（设置卡片主数据源） */
export async function fetchAccountOverview(token, opts = {}) {
  const gatewayHost = parseHostname(opts.baseUrl ?? DEFAULT_BASE_URL);
  // account-context 是主数据源；它挂掉时退到轻量端点，保证卡片仍能渲染
  let context = null;
  let contextError = null;
  try {
    const payload = await apiGet(ENDPOINTS.accountContext, token, opts);
    context = extractAccountContext(payload);
  } catch (e) {
    contextError = e;
  }

  if (!context) {
    // 降级：额度 + 套餐分开取
    const [usage, plan] = await Promise.all([
      apiGet(ENDPOINTS.quotaUsage, token, opts).catch(() => null),
      apiGet(ENDPOINTS.userPlan, token, opts).catch(() => null),
    ]);
    if (!usage && !plan) throw contextError ?? new QwenAuthError(ErrorCode.API_ERROR, '账号信息查询失败。');
    const organizationName = nonEmptyString(plan?.organization?.name);
    return {
      degraded: true,
      user: null,
      plan: plan
        ? { pid: plan.plan_tier ?? null, name: plan.plan_tier_name ?? null, userType: plan.user_type ?? null, isPersonalVersion: plan.is_personal_version ?? null }
        : null,
      quota: { remaining: null, total: null, used: null, usedPercentage: usage?.total_usage_percentage ?? null, unit: 'credits' },
      usage: extractQuotaUsage(usage),
      rawPlan: plan,
      ...(gatewayHost === undefined ? {} : { gatewayHost }),
      ...(organizationName === undefined ? {} : { organizationName }),
    };
  }

  // ---- 钱包：只给「没有 total/used 的个人账号」读 ----------------
  //
  // 读取条件（三条全中才发请求）：
  //   1. account-context 的 total 与 used **都是** null（Free 个人套餐的实测形态）；
  //      有 total 就能画真实进度窗，钱包对卡片没有增量信息；
  //   2. 账号不是企业账号（`user.isBiz`，extractAccountContext 已归一 `is_biz`）；
  //      企业账号没有池子，请求只会白花一次往返；
  //   3. 调用方没关掉（`opts.wallets === false`，预留给离线/诊断路径）。
  //
  // ⚠️ 钱包读失败**不得降级余额**：remaining 已经由 account-context 给出，
  // 失败时只是没有 pools / runsOutAt 字段，卡片退回「裸 remaining」展示。
  const wallets =
    context?.user?.isBiz === true
      ? await loadEnterpriseQuotaIfNeeded(token, opts)
      : await loadWalletsIfNeeded(token, context, opts);
  return {
    ...context,
    degraded: false,
    usage: null,
    ...(gatewayHost === undefined ? {} : { gatewayHost }),
    ...(wallets === null ? {} : { wallets }),
  };
}

/**
 * 企业账号 best-effort 读取配额重置时间；任何失败静默返回 null，绝不阻断概览。
 *
 * @param {string} token
 * @param {object} opts
 * @returns {Promise<{ nextResetAt: string } | null>}
 */
async function loadEnterpriseQuotaIfNeeded(token, opts) {
  if (opts.enterpriseQuota === false) return null;
  try {
    const payload = await apiGet(ENDPOINTS.enterpriseQuota, token, opts);
    const data =
      payload?.data && typeof payload.data === 'object' && !Array.isArray(payload.data)
        ? payload.data
        : payload;
    const nextResetAt = normalizeDate(
      data?.next_used_reset_at ?? data?.nextUsedResetAt,
    );
    return nextResetAt ? { nextResetAt } : null;
  } catch {
    return null;
  }
}

/**
 * 按条件补读钱包。失败/不需要时返回 null（调用方不产出字段）。
 *
 * @param {string} token
 * @param {any} context extractAccountContext 的产物
 * @param {object} opts
 * @returns {Promise<{ balance: number|null, pools: Array<any>, runsOutAt: string|null, runsOut: number|null } | null>}
 */
async function loadWalletsIfNeeded(token, context, opts) {
  const quota = context?.quota ?? {};
  const isPersonal = context?.user?.isBiz !== true;
  if (opts.wallets === false) return null;
  if (quota.total !== null || quota.used !== null) return null;
  if (!isPersonal) return null;

  let payload = null;
  try {
    payload = await fetchWallets(token, opts);
  } catch {
    // 钱包是增量信息：读不到就当作没有，绝不动余额
    return null;
  }
  const parsed = parseWalletPools(payload, { remaining: quota.remaining });
  const hasAny =
    parsed.balance !== null ||
    parsed.runsOutAt !== null ||
    parsed.runsOut !== null ||
    parsed.pools.length > 0;
  return hasAny ? parsed : null;
}

/**
 * 账号信息（阶段 B 交付要求的最小集）。
 * @returns {Promise<{ name: string|null, tier: string|null, planId: string|null, quota: object|null }>}
 */
export async function fetchAccountInfo(token, opts = {}) {
  const overview = await fetchAccountOverview(token, opts);
  return {
    name: overview.user?.name ?? null,
    username: overview.user?.username ?? null,
    tier: overview.plan?.name ?? null,
    planId: overview.plan?.pid ?? null,
    quota: overview.quota ?? null,
  };
}

// ---------------------------------------------------------------------------
// 工具
// ---------------------------------------------------------------------------

function nonEmptyString(v) {
  return typeof v === 'string' && v.trim() !== '' ? v.trim() : undefined;
}

function parseHostname(baseUrl) {
  if (typeof baseUrl !== 'string' || baseUrl.trim() === '') return undefined;
  try {
    const host = new URL(baseUrl).hostname;
    return host !== '' ? host : undefined;
  } catch {
    return undefined;
  }
}

function firstNumber(...vals) {
  for (const v of vals) {
    if (typeof v === 'number' && Number.isFinite(v)) return v;
  }
  return null;
}

function normalizeDate(v) {
  if (!v) return null;
  if (typeof v === 'string' && v.startsWith('0001-01-01')) return null; // Go 零值
  const d = new Date(v);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}
