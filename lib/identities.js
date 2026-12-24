/**
 * 多身份列表查询、身份切换与账号身份快照拉取。
 *
 * 切换身份只产生新托管凭据，由调用方写入 `store`，绝不修改本机 `auth-v2.dat`。
 *
 * @module dsh-qwen-connect/identities
 */

import {
  QwenAuthError,
  ErrorCode,
  formatErrorChain,
  redactSecrets,
} from './errors.js';
import {
  SITE_CN,
  normalizeSiteId,
  siteOf,
} from './sites.js';
import { buildGatewayClientHeaders } from './site-headers.js';
import {
  decodeJwtPayload,
  normalizeManagedCredential,
} from './credential-store.js';
import {
  fetchBoundedText,
  resolveTokenExpiries,
} from './device-auth.js';

export const AUTH_IDENTITIES_PATH = '/api/v1/adapter/auth/identities';
export const AUTH_SWITCH_PATH = '/api/v1/adapter/auth/switch';
export const ACCOUNT_CONTEXT_PATH = '/api/v1/adapter/user/account-context?include=user,plan,quota,page,data_sharing';

function stripTrailingSlashes(base) {
  return String(base ?? '').replace(/\/+$/, '');
}

function unwrapEnvelope(payload) {
  if (payload?.data && typeof payload.data === 'object' && !Array.isArray(payload.data)) {
    return payload.data;
  }
  return payload;
}

function nonEmptyStringOrNull(value) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed === '' ? null : trimmed;
}

function redactWithExtras(text, extras = []) {
  let out = redactSecrets(text);
  for (const secret of extras) {
    if (typeof secret === 'string' && secret.length >= 4) {
      out = out.split(secret).join('[redacted]');
    }
  }
  return out;
}

function tryParseJson(text) {
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

/**
 * 解析 `/api/v1/adapter/auth/identities` 响应（支持 `c_site_user` + `identities` 数组）。
 *
 * @param {any} payload
 * @param {any} [currentCredential]
 */
export function parseIdentitiesPayload(payload, currentCredential = null) {
  const data = unwrapEnvelope(payload) ?? {};
  const jwtPayload =
    typeof currentCredential?.token === 'string' && currentCredential.token !== ''
      ? decodeJwtPayload(currentCredential.token)
      : null;
  const activeTarget =
    currentCredential?.accountTarget === 'biz' || currentCredential?.accountTarget === 'c'
      ? currentCredential.accountTarget
      : currentCredential?.user?.isBiz === true || currentCredential?.isBiz === true
        ? 'biz'
        : 'c';
  const activeTeamId = nonEmptyStringOrNull(
    currentCredential?.teamId ?? currentCredential?.user?.teamId ?? jwtPayload?.team_id,
  );
  const activeOrgId = nonEmptyStringOrNull(
    currentCredential?.user?.organizationId ??
      currentCredential?.organizationId ??
      jwtPayload?.organization_id,
  );

  const list = [];
  let personal = null;

  const cUser = data.c_site_user;
  if (cUser && typeof cUser === 'object' && !Array.isArray(cUser)) {
    personal = {
      target: 'c',
      teamId: null,
      userId: nonEmptyStringOrNull(cUser.id ?? cUser.user_id),
      name: nonEmptyStringOrNull(cUser.name ?? cUser.nickname ?? cUser.username),
      email: nonEmptyStringOrNull(cUser.email),
      organizationId: null,
      organizationName: null,
      active: activeTarget === 'c',
      raw: cUser,
    };
    list.push(personal);
  }

  const items = Array.isArray(data.identities) ? data.identities : [];
  for (const item of items) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const rawTarget = item.target ?? item.account_target ?? (item.is_biz || item.team_id || item.teamId ? 'biz' : 'c');
    const target = rawTarget === 'biz' ? 'biz' : 'c';
    const teamId = nonEmptyStringOrNull(item.team_id ?? item.teamId);
    const organizationId = nonEmptyStringOrNull(
      item.organization_id ?? item.organizationId ?? item.organization?.id,
    );
    const organizationName = nonEmptyStringOrNull(
      item.organization_name ?? item.organizationName ?? item.organization?.name,
    );
    const name = nonEmptyStringOrNull(item.name ?? item.display_name ?? item.displayName ?? organizationName);
    const userId = nonEmptyStringOrNull(item.user_id ?? item.userId ?? item.id);
    const email = nonEmptyStringOrNull(item.email);
    const active =
      target === 'c'
        ? activeTarget === 'c'
        : activeTarget === 'biz' &&
          ((activeTeamId !== null && teamId === activeTeamId) ||
            (activeOrgId !== null &&
              (organizationId === activeOrgId || teamId === activeOrgId)));

    if (target === 'c' && personal && personal.userId === userId) continue;
    list.push({
      target,
      teamId,
      userId,
      name,
      email,
      organizationId,
      organizationName,
      active,
      raw: item,
    });
  }

  return {
    identities: list,
    personal,
    activeTarget,
    activeTeamId,
  };
}

/**
 * 拉取当前登录态下可切换的身份列表。
 */
export async function fetchAuthIdentities({
  siteId = SITE_CN,
  endpoint,
  credential,
  fetchImpl,
  timeoutMs = 15_000,
  signal,
} = {}) {
  const site = siteOf(normalizeSiteId(siteId ?? credential?.siteId));
  const base = stripTrailingSlashes(endpoint ?? site.gateway);
  const token = credential?.token ?? '';
  const headers = buildGatewayClientHeaders(site, { token, accept: 'application/json' });

  let res;
  let text = '';
  try {
    ({ res, text } = await fetchBoundedText(
      `${base}${AUTH_IDENTITIES_PATH}`,
      { method: 'GET', headers },
      { fetchImpl, timeoutMs, signal },
    ));
  } catch (error) {
    throw new QwenAuthError(
      ErrorCode.API_ERROR,
      `查询身份列表失败：${redactWithExtras(formatErrorChain(error), [token])}`,
      { cause: error, retryable: true },
    );
  }

  const safeSnippet = redactWithExtras(text, [token]).slice(0, 200);
  if (res.status === 401 || res.status === 403) {
    throw new QwenAuthError(
      ErrorCode.API_UNAUTHORIZED,
      `查询身份列表鉴权失败（HTTP ${res.status}）：${safeSnippet}`,
    );
  }
  if (!res.ok) {
    throw new QwenAuthError(
      ErrorCode.API_ERROR,
      `查询身份列表失败（HTTP ${res.status}）：${safeSnippet}`,
      { retryable: res.status === 429 || res.status >= 500 },
    );
  }

  const json = tryParseJson(text);
  if (!json || typeof json !== 'object') {
    throw new QwenAuthError(ErrorCode.API_ERROR, '身份列表响应不是合法 JSON。');
  }
  return parseIdentitiesPayload(json, credential);
}

/**
 * 切换身份（个人 `c` 或企业 `biz`）。
 * 切换为 `biz` 时缺 `teamId` 显式报错；返回保留 `gatewayOrigin` 的 `identity-switch` 托管凭据。
 */
export async function switchAuthIdentity({
  siteId = SITE_CN,
  endpoint,
  credential,
  target,
  allowInheritRefreshToken = true,
  fetchImpl,
  timeoutMs = 15_000,
  signal,
  now = Date.now(),
} = {}) {
  const accountTarget = typeof target === 'string' ? target : target?.target;
  const rawTeamId = typeof target === 'object' && target !== null ? (target.teamId ?? target.team_id) : null;
  const teamId = nonEmptyStringOrNull(rawTeamId);

  if (accountTarget !== 'c' && accountTarget !== 'biz') {
    throw new QwenAuthError(
      ErrorCode.SCHEMA_INVALID,
      `无效的身份切换目标：${String(accountTarget)}`,
    );
  }
  if (accountTarget === 'biz' && !teamId) {
    throw new QwenAuthError(ErrorCode.SCHEMA_INVALID, '切换企业身份（biz）必须提供有效的 teamId。');
  }

  const site = siteOf(normalizeSiteId(siteId ?? credential?.siteId));
  const base = stripTrailingSlashes(endpoint ?? site.gateway);
  const currentToken = credential?.token ?? '';
  const body = accountTarget === 'biz' ? { target: 'biz', team_id: teamId } : { target: 'c' };
  const headers = buildGatewayClientHeaders(site, {
    token: currentToken,
    accept: 'application/json',
    extraHeaders: { 'Content-Type': 'application/json' },
  });

  let res;
  let text = '';
  try {
    ({ res, text } = await fetchBoundedText(
      `${base}${AUTH_SWITCH_PATH}`,
      {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
      },
      { fetchImpl, timeoutMs, signal },
    ));
  } catch (error) {
    throw new QwenAuthError(
      ErrorCode.API_ERROR,
      `切换身份失败：${redactWithExtras(formatErrorChain(error), [currentToken, credential?.refreshToken])}`,
      { cause: error, retryable: true },
    );
  }

  const safeSnippet = redactWithExtras(text, [currentToken, credential?.refreshToken]).slice(0, 200);
  if (res.status === 401 || res.status === 403) {
    throw new QwenAuthError(
      ErrorCode.API_UNAUTHORIZED,
      `切换身份鉴权失败（HTTP ${res.status}）：${safeSnippet}`,
    );
  }
  if (!res.ok) {
    throw new QwenAuthError(
      ErrorCode.API_ERROR,
      `切换身份失败（HTTP ${res.status}）：${safeSnippet}`,
      { retryable: res.status === 429 || res.status >= 500 },
    );
  }

  const json = tryParseJson(text);
  if (!json || typeof json !== 'object' || Array.isArray(json)) {
    throw new QwenAuthError(ErrorCode.SCHEMA_INVALID, '切换身份响应不是合法 JSON 对象。');
  }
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
    throw new QwenAuthError(ErrorCode.SCHEMA_INVALID, '切换身份响应中缺少新 token。');
  }

  const jwt = decodeJwtPayload(token);
  const { expiresAt, refreshTokenExpiresAt } = resolveTokenExpiries([data, json], jwt?.exp, now);
  const rawUser = data?.user ?? json?.user ?? {};
  const resolvedTeamId =
    accountTarget === 'biz'
      ? (nonEmptyStringOrNull(data?.team_id ?? data?.teamId ?? json?.team_id ?? json?.teamId) ?? teamId)
      : null;
  const nowIso = new Date(now).toISOString();

  const isDesktopCredential =
    allowInheritRefreshToken === false ||
    Boolean(credential?.sourceFile) ||
    Buffer.isBuffer(credential?.masterKey) ||
    credential?.loginMethod === 'desktop-app';
  const upstreamRefreshToken = nonEmptyStringOrNull(
    data?.refresh_token ?? data?.refreshToken ?? json?.refresh_token,
  );

  return normalizeManagedCredential(
    {
      siteId: site.id,
      token,
      refreshToken:
        upstreamRefreshToken ??
        (isDesktopCredential ? null : (nonEmptyStringOrNull(credential?.refreshToken) ?? null)),
      expiresAt,
      refreshTokenExpiresAt: upstreamRefreshToken
        ? refreshTokenExpiresAt
        : isDesktopCredential
          ? null
          : (refreshTokenExpiresAt ?? credential?.refreshTokenExpiresAt ?? null),
      accountTarget,
      teamId: resolvedTeamId,
      loginMethod: 'identity-switch',
      machineId: credential?.machineId ?? null,
      user: {
        ...(credential?.user ?? {}),
        id: nonEmptyStringOrNull(rawUser.id ?? rawUser.user_id ?? jwt?.sub) ?? credential?.user?.id ?? null,
        name: nonEmptyStringOrNull(rawUser.name ?? rawUser.nickname ?? jwt?.name) ?? credential?.user?.name ?? null,
        username: nonEmptyStringOrNull(rawUser.username) ?? credential?.user?.username ?? null,
        email: nonEmptyStringOrNull(rawUser.email ?? jwt?.email) ?? credential?.user?.email ?? null,
        isBiz: accountTarget === 'biz',
        organizationId:
          nonEmptyStringOrNull(
            rawUser.organization_id ??
              rawUser.organizationId ??
              data?.organization_id ??
              jwt?.organization_id,
          ) ??
          (accountTarget === 'biz' ? resolvedTeamId : null),
        organizationName:
          nonEmptyStringOrNull(
            rawUser.organization_name ?? rawUser.organizationName ?? data?.organization?.name,
          ) ?? (accountTarget === 'biz' ? credential?.user?.organizationName ?? null : null),
      },
      ...(credential?.gatewayOrigin ? { gatewayOrigin: credential.gatewayOrigin } : {}),
      createdAt: data?.created_at ?? data?.createdAt ?? nowIso,
      issuedAt: nowIso,
      updatedAt: nowIso,
    },
    site.id,
  );
}

/**
 * 从 `/api/v1/adapter/user/account-context` 响应提取身份快照（缺失保持 null，不编造数字）。
 */
export function parseAccountIdentitySnapshot(payload) {
  const data = unwrapEnvelope(payload) ?? {};
  const user = data.user && typeof data.user === 'object' ? data.user : {};
  const plan = data.plan && typeof data.plan === 'object' ? data.plan : {};
  const org = data.organization && typeof data.organization === 'object' ? data.organization : {};
  const teamId = nonEmptyStringOrNull(
    data.team_id ?? data.teamId ?? user.team_id ?? user.teamId ?? org.team_id ?? org.teamId,
  );
  const organizationId = nonEmptyStringOrNull(
    org.id ?? user.organization_id ?? user.organizationId ?? data.organization_id ?? data.organizationId,
  );
  return {
    userId: nonEmptyStringOrNull(user.id ?? user.user_id),
    name: nonEmptyStringOrNull(user.name),
    username: nonEmptyStringOrNull(user.username),
    email: nonEmptyStringOrNull(user.email),
    isBiz: typeof user.is_biz === 'boolean' ? user.is_biz : null,
    organizationId,
    organizationName: nonEmptyStringOrNull(org.name ?? user.organization?.name ?? plan.organization?.name),
    teamId,
    planId: nonEmptyStringOrNull(plan.pid),
    planName: nonEmptyStringOrNull(plan.name),
  };
}

/**
 * 拉取账号身份快照（用于登录后回填缺失 `teamId` / 组织信息）。
 */
export async function fetchAccountIdentity({
  siteId = SITE_CN,
  endpoint,
  token,
  fetchImpl,
  timeoutMs = 15_000,
  signal,
} = {}) {
  const site = siteOf(normalizeSiteId(siteId));
  const base = stripTrailingSlashes(endpoint ?? site.gateway);
  const headers = buildGatewayClientHeaders(site, { token, accept: 'application/json' });

  let res;
  let text = '';
  try {
    ({ res, text } = await fetchBoundedText(
      `${base}${ACCOUNT_CONTEXT_PATH}`,
      { method: 'GET', headers },
      { fetchImpl, timeoutMs, signal },
    ));
  } catch (error) {
    throw new QwenAuthError(
      ErrorCode.API_ERROR,
      `查询账号身份快照失败：${redactWithExtras(formatErrorChain(error), [token])}`,
      { cause: error, retryable: true },
    );
  }

  const safeSnippet = redactWithExtras(text, [token]).slice(0, 200);
  if (res.status === 401 || res.status === 403) {
    throw new QwenAuthError(
      ErrorCode.API_UNAUTHORIZED,
      `查询账号身份快照鉴权失败（HTTP ${res.status}）：${safeSnippet}`,
    );
  }
  if (!res.ok) {
    throw new QwenAuthError(
      ErrorCode.API_ERROR,
      `查询账号身份快照失败（HTTP ${res.status}）：${safeSnippet}`,
      { retryable: res.status === 429 || res.status >= 500 },
    );
  }
  const json = tryParseJson(text);
  if (!json || typeof json !== 'object') {
    throw new QwenAuthError(ErrorCode.API_ERROR, '账号身份快照响应不是合法 JSON。');
  }
  return parseAccountIdentitySnapshot(json);
}
