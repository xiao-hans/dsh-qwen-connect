/**
 * OAuth2 PKCE Device Flow、Personal Access Token（PAT）换取与托管凭据续期。
 *
 * 与 `lib/auth.js`（本机桌面 App `auth-v2.dat` 续期链路）隔离：
 * 本模块仅面向托管凭据（多站点 / 企业专属域名 / PAT / 多身份），绝不触碰 `auth-v2.dat`。
 *
 * @module dsh-qwen-connect/device-auth
 */

import crypto from 'node:crypto';
import {
  QwenAuthError,
  ErrorCode,
  formatErrorChain,
  redactSecrets,
  readBoundedResponseText,
} from './errors.js';
import {
  SITE_CN,
  normalizeGatewayOrigin,
  normalizeSiteId,
  siteOf,
} from './sites.js';
import { buildGatewayClientHeaders } from './site-headers.js';
import {
  decodeJwtPayload,
  getOrCreateMachineId,
  normalizeManagedCredential,
} from './credential-store.js';

export const PAT_EXCHANGE_PATH = '/api/v1/jobToken/exchange';
export const MANAGED_REFRESH_PATH = '/api/v1/deviceToken/refresh';
const DEVICE_AUTH_PATH = '/device/selectAccounts';
const DEVICE_POLL_PATH = '/api/v1/deviceToken/poll';
const MAX_CONSECUTIVE_NETWORK_ERRORS = 5;
const MAX_TRANSIENT_HTTP_RETRIES = 5;

function redactWithExtras(text, extras = []) {
  let out = redactSecrets(text);
  for (const secret of extras) {
    if (typeof secret === 'string' && secret.length >= 4) {
      out = out.split(secret).join('[redacted]');
    }
  }
  return out;
}

function abortErrorFromSignal(signal) {
  if (signal?.reason instanceof Error) return signal.reason;
  if (signal?.reason !== undefined) return new DOMException(String(signal.reason), 'AbortError');
  return new DOMException('The operation was aborted', 'AbortError');
}

function sleepAbortable(ms, signal) {
  if (ms <= 0) return Promise.resolve();
  if (signal?.aborted) return Promise.reject(abortErrorFromSignal(signal));
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      if (signal && onAbort) signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(abortErrorFromSignal(signal));
    };
    if (signal) signal.addEventListener('abort', onAbort, { once: true });
  });
}

function parseAbsoluteExpiry(value) {
  if (value === null || value === undefined || value === '') return null;
  if (value instanceof Date) {
    const ms = value.getTime();
    return Number.isFinite(ms) ? ms : null;
  }
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
    return value > 1e12 ? value : value * 1000;
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (trimmed === '') return null;
    const ms = Date.parse(trimmed);
    return Number.isFinite(ms) ? ms : null;
  }
  return null;
}

function parseRelativeExpiry(value, now) {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
    return now + value * 1000;
  }
  return null;
}

/**
 * 从多组候选载荷与可选 JWT `exp` 解析访问令牌与刷新令牌过期时间（ISO 字符串）。
 *
 * @param {Array<object|null|undefined>|object} sources
 * @param {number|null|undefined} [jwtExp]
 * @param {number} [now=Date.now()]
 * @returns {{ expiresAt: string | null, refreshTokenExpiresAt: string | null }}
 */
export function resolveTokenExpiries(sources, jwtExp, now = Date.now()) {
  const list = Array.isArray(sources) ? sources : [sources];
  let expiresAtMs = null;
  let refreshExpiresAtMs = null;

  for (const src of list) {
    if (!src || typeof src !== 'object') continue;
    if (expiresAtMs === null) {
      expiresAtMs =
        parseAbsoluteExpiry(src.expires_at ?? src.expiresAt) ??
        parseRelativeExpiry(src.expires_in ?? src.expiresIn, now);
    }
    if (refreshExpiresAtMs === null) {
      refreshExpiresAtMs =
        parseAbsoluteExpiry(src.refresh_token_expires_at ?? src.refreshTokenExpiresAt) ??
        parseRelativeExpiry(src.refresh_token_expires_in ?? src.refreshTokenExpiresIn, now);
    }
  }

  if (expiresAtMs === null && typeof jwtExp === 'number' && Number.isFinite(jwtExp) && jwtExp > 0) {
    const candidate = jwtExp > 1e12 ? jwtExp : jwtExp * 1000;
    if (candidate > now) expiresAtMs = candidate;
  }

  return {
    expiresAt: expiresAtMs === null ? null : new Date(expiresAtMs).toISOString(),
    refreshTokenExpiresAt: refreshExpiresAtMs === null ? null : new Date(refreshExpiresAtMs).toISOString(),
  };
}

/**
 * 执行带超时、外部取消信号与有界响应读取的请求。
 */
export async function fetchBoundedText(url, init = {}, { fetchImpl, timeoutMs = 15_000, signal, maxBytes } = {}) {
  const doFetch = fetchImpl ?? globalThis.fetch;
  if (typeof doFetch !== 'function') {
    throw new Error('当前运行环境没有可用的 fetch 实现。');
  }
  const ac = new AbortController();
  let onExternalAbort;
  if (signal) {
    if (signal.aborted) {
      ac.abort(signal.reason);
    } else {
      onExternalAbort = () => ac.abort(signal.reason);
      signal.addEventListener('abort', onExternalAbort, { once: true });
    }
  }
  const timer = setTimeout(() => {
    ac.abort(new DOMException('Request timed out', 'TimeoutError'));
  }, timeoutMs);
  try {
    const res = await doFetch(url, { ...init, signal: ac.signal });
    let text = '';
    try {
      text = await readBoundedResponseText(res, { maxBytes, signal: ac.signal });
    } catch (readErr) {
      if (ac.signal.aborted || readErr?.name === 'AbortError' || readErr?.name === 'TimeoutError') {
        throw readErr;
      }
      if (res.ok) throw readErr;
      text = '';
    }
    return { res, text };
  } finally {
    clearTimeout(timer);
    if (signal && onExternalAbort) signal.removeEventListener('abort', onExternalAbort);
  }
}

function tryParseJson(text) {
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

function deriveChallengeFromVerifier(verifier) {
  return crypto.createHash('sha256').update(verifier).digest('base64url');
}

function stripTrailingSlashes(base) {
  return String(base ?? '').replace(/\/+$/, '');
}

function unwrapEnvelope(payload) {
  if (payload?.data && typeof payload.data === 'object' && !Array.isArray(payload.data)) {
    return payload.data;
  }
  return payload;
}

function extractPollToken(payload) {
  const data = unwrapEnvelope(payload);
  const candidates = [
    data?.device_token,
    data?.deviceToken,
    data?.access_token,
    data?.accessToken,
    data?.token,
    payload?.device_token,
    payload?.deviceToken,
    payload?.access_token,
    payload?.accessToken,
    payload?.token,
  ];
  for (const candidate of candidates) {
    if (typeof candidate === 'string' && candidate.trim() !== '') {
      return candidate.trim();
    }
  }
  return null;
}

/**
 * 生成 OAuth2 PKCE S256 参数与 UUID nonce。
 */
export function createPkce() {
  const verifier = crypto.randomBytes(48).toString('base64url');
  const challenge = deriveChallengeFromVerifier(verifier);
  const nonce = crypto.randomUUID();
  return {
    verifier,
    challenge,
    challengeMethod: 'S256',
    nonce,
  };
}

/**
 * 构造浏览器设备登录授权页 URL。
 *
 * @param {{ siteId?: string, challenge: string, nonce: string, machineId?: string, base?: string, includeRedirectUri?: boolean }} opts
 * @returns {string}
 */
export function buildAuthUrl({ siteId = SITE_CN, challenge, nonce, machineId, base, includeRedirectUri }) {
  const site = siteOf(normalizeSiteId(siteId));
  const normalizedBase = base ? normalizeGatewayOrigin(base) : undefined;
  const origin = normalizedBase ?? site.gateway;
  const isCustomEnterpriseOrigin = Boolean(normalizedBase && normalizedBase !== site.gateway);
  const shouldIncludeRedirectUri =
    typeof includeRedirectUri === 'boolean' ? includeRedirectUri : !isCustomEnterpriseOrigin;
  const resolvedMachineId =
    typeof machineId === 'string' && machineId.trim() !== ''
      ? machineId.trim()
      : crypto.randomUUID();
  const url = new URL(`${stripTrailingSlashes(origin)}${DEVICE_AUTH_PATH}`);
  url.searchParams.set('challenge', challenge);
  url.searchParams.set('challenge_method', 'S256');
  url.searchParams.set('nonce', nonce);
  url.searchParams.set('machine_id', resolvedMachineId);
  url.searchParams.set('client_id', site.clientId);
  if (shouldIncludeRedirectUri) {
    url.searchParams.set('redirect_uri', site.redirectUri);
  }
  return url.toString();
}

/**
 * 轮询设备授权结果并严格核验 PKCE nonce/challenge/S256。
 * 404、无 token 的 200 及有限次瞬态 502/503/504/网络抖动继续轮询；其它非 200 一律报错并脱敏。
 */
export async function pollDeviceToken({
  siteId = SITE_CN,
  nonce,
  verifier,
  base,
  intervalMs = 2_000,
  timeoutMs = 300_000,
  perRequestTimeoutMs = 15_000,
  fetchImpl,
  signal,
} = {}) {
  const site = siteOf(normalizeSiteId(siteId));
  const origin = base ? normalizeGatewayOrigin(base) : site.gateway;
  const challenge = deriveChallengeFromVerifier(verifier);
  const url = new URL(`${stripTrailingSlashes(origin)}${DEVICE_POLL_PATH}`);
  url.searchParams.set('nonce', nonce);
  url.searchParams.set('verifier', verifier);
  url.searchParams.set('challenge_method', 'S256');

  const deadline = Date.now() + timeoutMs;
  const secrets = [nonce, verifier];
  let consecutiveNetworkErrors = 0;
  let transientHttpRetries = 0;

  for (;;) {
    if (signal?.aborted) throw abortErrorFromSignal(signal);
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      throw new QwenAuthError(ErrorCode.LOGIN_TIMEOUT, '等待浏览器授权登录超时。');
    }

    const headers = buildGatewayClientHeaders(site, {
      accept: 'application/json',
      requestId: crypto.randomUUID(),
    });
    let res;
    let text = '';
    try {
      ({ res, text } = await fetchBoundedText(
        url.toString(),
        { method: 'GET', headers },
        { fetchImpl, timeoutMs: Math.min(perRequestTimeoutMs, remaining), signal },
      ));
    } catch (error) {
      if (signal?.aborted) throw abortErrorFromSignal(signal);
      const left = deadline - Date.now();
      if (left <= 0) {
        throw new QwenAuthError(ErrorCode.LOGIN_TIMEOUT, '等待浏览器授权登录超时。', { cause: error });
      }
      consecutiveNetworkErrors += 1;
      if (consecutiveNetworkErrors < MAX_CONSECUTIVE_NETWORK_ERRORS) {
        await sleepAbortable(Math.min(intervalMs, left), signal);
        continue;
      }
      throw new QwenAuthError(
        ErrorCode.API_ERROR,
        `轮询设备授权失败：${redactWithExtras(formatErrorChain(error), secrets)}`,
        { cause: error, retryable: true },
      );
    }

    consecutiveNetworkErrors = 0;

    if (
      (res.status === 502 || res.status === 503 || res.status === 504) &&
      res.headers?.get?.('x-device-flow-state') !== 'failed' &&
      !res.headers?.get?.('x-device-flow-failure-reason') &&
      transientHttpRetries < MAX_TRANSIENT_HTTP_RETRIES
    ) {
      transientHttpRetries += 1;
      const waitMs = Math.min(intervalMs, Math.max(0, deadline - Date.now()));
      if (waitMs <= 0) {
        throw new QwenAuthError(ErrorCode.LOGIN_TIMEOUT, '等待浏览器授权登录超时。');
      }
      await sleepAbortable(waitMs, signal);
      continue;
    }

    if (res.status === 404) {
      const waitMs = Math.min(intervalMs, Math.max(0, deadline - Date.now()));
      if (waitMs <= 0) {
        throw new QwenAuthError(ErrorCode.LOGIN_TIMEOUT, '等待浏览器授权登录超时。');
      }
      await sleepAbortable(waitMs, signal);
      continue;
    }

    const safeSnippet = redactWithExtras(text, secrets).slice(0, 200);
    if (res.status !== 200) {
      const code = res.status === 401 || res.status === 403 ? ErrorCode.API_UNAUTHORIZED : ErrorCode.API_ERROR;
      throw new QwenAuthError(
        code,
        `设备授权轮询失败（HTTP ${res.status}）：${safeSnippet}`,
        { retryable: res.status === 429 || res.status >= 500 },
      );
    }

    const body = tryParseJson(text);
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      throw new QwenAuthError(ErrorCode.SCHEMA_INVALID, '设备授权轮询响应不是合法 JSON 对象。');
    }
    if (!extractPollToken(body)) {
      const waitMs = Math.min(intervalMs, Math.max(0, deadline - Date.now()));
      if (waitMs <= 0) {
        throw new QwenAuthError(ErrorCode.LOGIN_TIMEOUT, '等待浏览器授权登录超时。');
      }
      await sleepAbortable(waitMs, signal);
      continue;
    }
    if (
      body.nonce !== nonce ||
      body.code_challenge !== challenge ||
      body.code_challenge_method !== 'S256'
    ) {
      throw new QwenAuthError(
        ErrorCode.REFRESH_REJECTED,
        '设备授权响应 PKCE 校验未通过（nonce 或 code_challenge 不匹配）。',
      );
    }
    return body;
  }
}

function inferUserFromSources(data, payload, jwt) {
  const rawUser = data?.user ?? payload?.user ?? data?.c_site_user ?? payload?.c_site_user ?? {};
  return {
    id: rawUser.id ?? rawUser.user_id ?? jwt?.sub ?? null,
    name: rawUser.name ?? rawUser.nickname ?? jwt?.name ?? null,
    username: rawUser.username ?? jwt?.preferred_username ?? null,
    email: rawUser.email ?? jwt?.email ?? null,
    isBiz: Boolean(rawUser.is_biz ?? rawUser.isBiz ?? false),
    organizationId:
      rawUser.organization_id ??
      rawUser.organizationId ??
      data?.organization_id ??
      jwt?.organization_id ??
      null,
    organizationName:
      rawUser.organization_name ??
      rawUser.organizationName ??
      data?.organization?.name ??
      null,
    organizationTags: rawUser.organization_tags ?? rawUser.organizationTags ?? [],
    dataPolicyAgreed: rawUser.data_policy_agreed ?? rawUser.dataPolicyAgreed ?? null,
    tier: rawUser.tier ?? null,
    planName: rawUser.plan_name ?? rawUser.planName ?? null,
    planId: rawUser.plan_id ?? rawUser.planId ?? null,
  };
}

/**
 * 将设备授权轮询响应转换为 Schema v3 托管凭据。
 */
export function credentialFromPollPayload(
  payload,
  { siteId = SITE_CN, machineId, gatewayOrigin, loginMethod, now = Date.now() } = {},
) {
  const data = unwrapEnvelope(payload);
  const token = extractPollToken(payload);
  if (token === null) {
    throw new QwenAuthError(ErrorCode.SCHEMA_INVALID, '设备授权响应中缺少 token。');
  }
  const normalizedOrigin = normalizeGatewayOrigin(gatewayOrigin);
  const jwt = decodeJwtPayload(token);
  const { expiresAt, refreshTokenExpiresAt } = resolveTokenExpiries([data, payload], jwt?.exp, now);
  const rawTarget = data?.target ?? data?.account_target ?? payload?.target ?? payload?.account_target;
  const teamId = data?.team_id ?? data?.teamId ?? payload?.team_id ?? payload?.teamId ?? null;
  const user = inferUserFromSources(data, payload, jwt);
  const accountTarget =
    rawTarget === 'biz' || user.isBiz || (typeof teamId === 'string' && teamId.trim() !== '')
      ? 'biz'
      : 'c';
  const nowIso = new Date(now).toISOString();

  return normalizeManagedCredential(
    {
      siteId,
      token,
      refreshToken: data?.refresh_token ?? data?.refreshToken ?? payload?.refresh_token ?? null,
      expiresAt,
      refreshTokenExpiresAt,
      accountTarget,
      teamId: typeof teamId === 'string' && teamId.trim() !== '' ? teamId.trim() : null,
      loginMethod: loginMethod ?? (normalizedOrigin ? 'enterprise-domain' : 'device-flow'),
      machineId: machineId ?? null,
      user,
      ...(normalizedOrigin ? { gatewayOrigin: normalizedOrigin } : {}),
      createdAt: data?.created_at ?? data?.createdAt ?? nowIso,
      issuedAt: nowIso,
    },
    siteId,
  );
}

/**
 * 创建一次浏览器设备授权登录会话（若传 `gatewayOrigin` 则提前归一化校验并标记为 `enterprise-domain`）。
 */
export function createDeviceLoginSession({
  siteId = SITE_CN,
  gatewayOrigin,
  machineIdPath,
  intervalMs = 2_000,
  timeoutMs = 300_000,
  perRequestTimeoutMs = 15_000,
  fetchImpl,
  signal,
} = {}) {
  const site = siteOf(normalizeSiteId(siteId));
  const normalizedOrigin = normalizeGatewayOrigin(gatewayOrigin);
  const loginMethod = normalizedOrigin ? 'enterprise-domain' : 'device-flow';
  const machineId = getOrCreateMachineId(machineIdPath);
  const pkce = createPkce();
  const authBase = normalizedOrigin ?? site.gateway;
  const pollBase = normalizedOrigin ?? site.gateway;
  const authUrl = buildAuthUrl({
    siteId: site.id,
    challenge: pkce.challenge,
    nonce: pkce.nonce,
    machineId,
    base: authBase,
  });

  return {
    siteId: site.id,
    authUrl,
    nonce: pkce.nonce,
    challenge: pkce.challenge,
    challengeMethod: pkce.challengeMethod,
    verifier: pkce.verifier,
    machineId,
    ...(normalizedOrigin ? { gatewayOrigin: normalizedOrigin } : {}),
    loginMethod,
    async waitForCredential(overrideSignal) {
      const combined =
        signal && overrideSignal
          ? AbortSignal.any([signal, overrideSignal])
          : (overrideSignal ?? signal);
      const body = await pollDeviceToken({
        siteId: site.id,
        nonce: pkce.nonce,
        verifier: pkce.verifier,
        base: pollBase,
        intervalMs,
        timeoutMs,
        perRequestTimeoutMs,
        fetchImpl,
        signal: combined,
      });
      return credentialFromPollPayload(body, {
        siteId: site.id,
        machineId,
        gatewayOrigin: normalizedOrigin,
        loginMethod,
      });
    },
  };
}

/**
 * 用 Personal Access Token（PAT）换取托管 jobToken 凭据。
 * 空串或 HTTP 400/401/403 一律抛 `PAT_INVALID`，所有错误信息强制脱敏且绝不回显 PAT。
 */
export async function exchangePersonalAccessToken({
  siteId = SITE_CN,
  personalToken,
  gatewayOrigin,
  machineId,
  machineIdPath,
  fetchImpl,
  timeoutMs = 15_000,
  signal,
  now = Date.now(),
} = {}) {
  const pat = typeof personalToken === 'string' ? personalToken.trim() : '';
  if (pat === '') {
    throw new QwenAuthError(ErrorCode.PAT_INVALID, 'Personal Access Token 不能为空。');
  }
  const site = siteOf(normalizeSiteId(siteId));
  const normalizedOrigin = normalizeGatewayOrigin(gatewayOrigin);
  const base = normalizedOrigin ?? site.gateway;
  const resolvedMachineId = machineId ?? getOrCreateMachineId(machineIdPath);
  const headers = buildGatewayClientHeaders(site, {
    accept: 'application/json',
    extraHeaders: { 'Content-Type': 'application/json' },
  });

  let res;
  let text = '';
  try {
    ({ res, text } = await fetchBoundedText(
      `${stripTrailingSlashes(base)}${PAT_EXCHANGE_PATH}`,
      {
        method: 'POST',
        headers,
        body: JSON.stringify({ personal_token: pat }),
      },
      { fetchImpl, timeoutMs, signal },
    ));
  } catch (error) {
    throw new QwenAuthError(
      ErrorCode.API_ERROR,
      `PAT 换取请求失败：${redactWithExtras(formatErrorChain(error), [pat])}`,
      { cause: error, retryable: true },
    );
  }

  const safeSnippet = redactWithExtras(text, [pat]).slice(0, 200);
  if (res.status === 400 || res.status === 401 || res.status === 403) {
    throw new QwenAuthError(
      ErrorCode.PAT_INVALID,
      `Personal Access Token 无效或被拒绝（HTTP ${res.status}）：${safeSnippet}`,
    );
  }
  if (!res.ok) {
    throw new QwenAuthError(
      ErrorCode.API_ERROR,
      `PAT 换取失败（HTTP ${res.status}）：${safeSnippet}`,
      { retryable: res.status === 429 || res.status >= 500 },
    );
  }

  const json = tryParseJson(text);
  if (!json || typeof json !== 'object' || Array.isArray(json)) {
    throw new QwenAuthError(ErrorCode.PAT_INVALID, 'PAT 换取响应不是合法 JSON 对象。');
  }
  const data = unwrapEnvelope(json);
  const token =
    data?.job_token ??
    data?.jobToken ??
    data?.device_token ??
    data?.deviceToken ??
    data?.access_token ??
    data?.token ??
    null;
  if (typeof token !== 'string' || token.trim() === '') {
    throw new QwenAuthError(ErrorCode.PAT_INVALID, 'PAT 换取响应中未包含有效访问令牌。');
  }

  const jwt = decodeJwtPayload(token);
  const { expiresAt, refreshTokenExpiresAt } = resolveTokenExpiries([data, json], jwt?.exp, now);
  const user = inferUserFromSources(data, json, jwt);
  const rawTarget = data?.target ?? data?.account_target ?? json?.target ?? json?.account_target;
  const teamId = data?.team_id ?? data?.teamId ?? json?.team_id ?? json?.teamId ?? null;
  const accountTarget =
    rawTarget === 'biz' || user.isBiz || (typeof teamId === 'string' && teamId.trim() !== '')
      ? 'biz'
      : 'c';
  const nowIso = new Date(now).toISOString();

  return normalizeManagedCredential(
    {
      siteId: site.id,
      token,
      refreshToken: data?.refresh_token ?? data?.refreshToken ?? json?.refresh_token ?? null,
      expiresAt,
      refreshTokenExpiresAt,
      accountTarget,
      teamId: typeof teamId === 'string' && teamId.trim() !== '' ? teamId.trim() : null,
      loginMethod: 'pat',
      machineId: resolvedMachineId,
      user,
      ...(normalizedOrigin ? { gatewayOrigin: normalizedOrigin } : {}),
      createdAt: data?.created_at ?? data?.createdAt ?? nowIso,
      issuedAt: nowIso,
    },
    site.id,
  );
}

/**
 * 构造托管凭据续期请求体：
 * - `accountTarget === 'biz'` 且有 `teamId` 才发 `target: 'biz', team_id`；缺 `teamId` 省略 `target` 避免 400；
 * - `c` 发 `target: 'c'`；
 * - 公有云 SaaS 附 `client_id` 与 `redirect_uri`；自定义企业专属域名（`premiumIam`）省略这两项。
 */
export function buildManagedRefreshBody(credential, siteId) {
  const site = siteOf(normalizeSiteId(siteId ?? credential?.siteId));
  let normalizedOrigin;
  try {
    normalizedOrigin = normalizeGatewayOrigin(credential?.gatewayOrigin);
  } catch {
    normalizedOrigin = undefined;
  }
  const isCustomEnterprise =
    credential?.loginMethod === 'enterprise-domain' ||
    Boolean(normalizedOrigin && normalizedOrigin !== site.gateway);
  const body = {
    refresh_token: credential?.refreshToken,
    ...(isCustomEnterprise
      ? {}
      : {
          client_id: site.clientId,
          redirect_uri: site.redirectUri,
        }),
  };
  if (credential?.accountTarget === 'biz') {
    const teamId = typeof credential.teamId === 'string' ? credential.teamId.trim() : '';
    if (teamId !== '') {
      body.target = 'biz';
      body.team_id = teamId;
    }
  } else {
    body.target = 'c';
  }
  return body;
}

/**
 * 解析托管凭据续期响应。
 */
export function parseManagedRefreshResponse(json, now = Date.now()) {
  const data = unwrapEnvelope(json);
  const token =
    data?.device_token ??
    data?.deviceToken ??
    data?.job_token ??
    data?.jobToken ??
    data?.access_token ??
    data?.token ??
    null;
  if (typeof token !== 'string' || token.trim() === '') {
    throw new QwenAuthError(ErrorCode.REFRESH_REJECTED, '托管续期响应中未包含 token。');
  }
  const rt = data?.refresh_token ?? data?.refreshToken ?? json?.refresh_token ?? null;
  const jwt = decodeJwtPayload(token);
  const { expiresAt, refreshTokenExpiresAt } = resolveTokenExpiries([data, json], jwt?.exp, now);
  const rawIn = data?.expires_in ?? data?.expiresIn ?? json?.expires_in ?? json?.expiresIn;
  const expiresIn = typeof rawIn === 'number' && Number.isFinite(rawIn) ? rawIn : null;

  return {
    token: token.trim(),
    refreshToken: typeof rt === 'string' && rt.trim() !== '' ? rt.trim() : null,
    expiresAt,
    expiresIn,
    refreshTokenExpiresAt,
    createdAt: data?.created_at ?? data?.createdAt ?? null,
  };
}

/**
 * 发起托管凭据续期请求（错误码对齐 `REFRESH_REJECTED` / `REFRESH_NETWORK`）。
 */
export async function refreshManagedDeviceToken({
  siteId,
  endpoint,
  credential,
  fetchImpl,
  timeoutMs = 15_000,
  signal,
  now = Date.now(),
} = {}) {
  const refreshToken = typeof credential?.refreshToken === 'string' ? credential.refreshToken.trim() : '';
  if (refreshToken === '') {
    throw new QwenAuthError(ErrorCode.REFRESH_REJECTED, '托管凭据缺少 refresh_token，无法自动续期。');
  }
  const site = siteOf(normalizeSiteId(siteId ?? credential?.siteId));
  const base = stripTrailingSlashes(endpoint ?? site.gateway);
  const secrets = [refreshToken, credential?.token];
  const headers = buildGatewayClientHeaders(site, {
    accept: 'application/json',
    extraHeaders: { 'Content-Type': 'application/json' },
  });

  let res;
  let text = '';
  try {
    ({ res, text } = await fetchBoundedText(
      `${base}${MANAGED_REFRESH_PATH}`,
      {
        method: 'POST',
        headers,
        body: JSON.stringify(buildManagedRefreshBody({ ...credential, refreshToken }, site.id)),
      },
      { fetchImpl, timeoutMs, signal },
    ));
  } catch (error) {
    throw new QwenAuthError(
      ErrorCode.REFRESH_NETWORK,
      `托管续期请求失败（网络错误）：${redactWithExtras(formatErrorChain(error), secrets)}`,
      { cause: error, retryable: true },
    );
  }

  const json = tryParseJson(text);
  const safeSnippet = redactWithExtras(json?.errorCode ?? json?.errorMessage ?? text, secrets).slice(0, 200);

  if (res.status === 408 || res.status === 429) {
    throw new QwenAuthError(
      ErrorCode.REFRESH_NETWORK,
      `托管续期请求暂时不可用或被限流（HTTP ${res.status}）：${safeSnippet}`,
      { retryable: true },
    );
  }
  if (res.status === 401 || res.status === 403 || (res.status >= 400 && res.status < 500)) {
    throw new QwenAuthError(
      ErrorCode.REFRESH_REJECTED,
      `托管续期请求被拒绝（HTTP ${res.status}）：${safeSnippet}`,
    );
  }
  if (!res.ok) {
    throw new QwenAuthError(
      ErrorCode.REFRESH_NETWORK,
      `托管续期请求失败（HTTP ${res.status}）：${safeSnippet}`,
      { retryable: true },
    );
  }
  if (!json || typeof json !== 'object' || Array.isArray(json)) {
    throw new QwenAuthError(ErrorCode.REFRESH_REJECTED, '托管续期响应不是合法 JSON 对象。');
  }
  return parseManagedRefreshResponse(json, now);
}
