/**
 * 托管多站点凭据模型、作用域键、原子文件存储与宿主 `ctx.credentials` 委托适配器。
 *
 * 与本机桌面 App `auth-v2.dat`（经 `lib/credentials-seam.js`）完全分离：
 * 本模块绝不触碰或解密 `auth-v2.dat`。
 *
 * @module dsh-qwen-connect/credential-store
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { QwenAuthError, ErrorCode } from './errors.js';
import { decodeJwtPayload } from './endpoint.js';
import { settingsDir } from './settings-store.js';
import {
  SITE_CN,
  normalizeGatewayOrigin,
  normalizeSiteId,
  parseSiteId,
  siteOf,
} from './sites.js';

export { decodeJwtPayload } from './endpoint.js';

export const CREDENTIAL_SCHEMA_VERSION = 3;

const ALLOWED_LOGIN_METHODS = new Set([
  'device-flow',
  'enterprise-domain',
  'pat',
  'identity-switch',
]);
const ALLOWED_ACCOUNT_TARGETS = new Set(['c', 'biz']);
const MAX_REFRESH_SKEW_MS = 48 * 60 * 60_000;
const DEFAULT_MIN_SKEW_MS = 60_000;
const MACHINE_ID_FILE = 'qwenwork-machine-id';

let tmpSeq = 0;

function parseTimestampMs(value) {
  if (value === null || value === undefined || value === '') return null;
  if (value instanceof Date) {
    const ms = value.getTime();
    return Number.isFinite(ms) ? ms : null;
  }
  if (typeof value === 'number' && Number.isFinite(value)) {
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

function toIsoOrNull(value) {
  const ms = parseTimestampMs(value);
  return ms === null ? null : new Date(ms).toISOString();
}

function nonEmptyStringOrNull(value) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed === '' ? null : trimmed;
}

function normalizeUser(user) {
  const src = user && typeof user === 'object' && !Array.isArray(user) ? user : {};
  return {
    id: nonEmptyStringOrNull(src.id ?? src.userId ?? src.user_id),
    name: nonEmptyStringOrNull(src.name ?? src.nickname ?? src.displayName),
    username: nonEmptyStringOrNull(src.username),
    email: nonEmptyStringOrNull(src.email),
    isBiz: typeof src.isBiz === 'boolean' ? src.isBiz : Boolean(src.is_biz),
    organizationId: nonEmptyStringOrNull(src.organizationId ?? src.organization_id ?? src.orgId ?? src.org_id),
    organizationName: nonEmptyStringOrNull(src.organizationName ?? src.organization_name),
    organizationTags: Array.isArray(src.organizationTags ?? src.organization_tags)
      ? (src.organizationTags ?? src.organization_tags).filter((t) => typeof t === 'string' && t !== '')
      : [],
    dataPolicyAgreed:
      typeof (src.dataPolicyAgreed ?? src.data_policy_agreed) === 'boolean'
        ? (src.dataPolicyAgreed ?? src.data_policy_agreed)
        : null,
    tier: nonEmptyStringOrNull(src.tier),
    planName: nonEmptyStringOrNull(src.planName ?? src.plan_name),
    planId: nonEmptyStringOrNull(src.planId ?? src.plan_id),
  };
}

/**
 * 归一化并校验托管凭据对象（Schema v3）。
 *
 * @param {unknown} raw
 * @param {string} [siteId='cn']
 */
export function normalizeManagedCredential(raw, siteId = SITE_CN) {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new QwenAuthError(ErrorCode.SCHEMA_INVALID, '托管凭据顶层必须是对象。');
  }
  const obj = /** @type {Record<string, any>} */ (raw);
  const resolvedSite = parseSiteId(obj.siteId ?? siteId);
  if (!resolvedSite) {
    throw new QwenAuthError(ErrorCode.SCHEMA_INVALID, '托管凭据中的 siteId 非法。');
  }
  const token = typeof obj.token === 'string' && obj.token.trim() !== '' ? obj.token.trim() : '';
  if (token === '') {
    throw new QwenAuthError(ErrorCode.SCHEMA_INVALID, '托管凭据缺少有效的 token 字段。');
  }

  const loginMethod = obj.loginMethod === undefined || obj.loginMethod === null
    ? 'device-flow'
    : obj.loginMethod;
  if (typeof loginMethod !== 'string' || !ALLOWED_LOGIN_METHODS.has(loginMethod)) {
    throw new QwenAuthError(
      ErrorCode.SCHEMA_INVALID,
      `托管凭据中的 loginMethod 不受支持：${String(loginMethod)}`,
    );
  }

  const accountTarget = obj.accountTarget === undefined || obj.accountTarget === null
    ? (obj.user?.isBiz || obj.user?.is_biz || obj.teamId ? 'biz' : 'c')
    : obj.accountTarget;
  if (typeof accountTarget !== 'string' || !ALLOWED_ACCOUNT_TARGETS.has(accountTarget)) {
    throw new QwenAuthError(
      ErrorCode.SCHEMA_INVALID,
      `托管凭据中的 accountTarget 非法：${String(accountTarget)}`,
    );
  }

  let gatewayOrigin;
  if (obj.gatewayOrigin !== undefined && obj.gatewayOrigin !== null) {
    if (typeof obj.gatewayOrigin !== 'string') {
      throw new QwenAuthError(ErrorCode.INVALID_GATEWAY_ORIGIN, '托管凭据中的 gatewayOrigin 必须是字符串。');
    }
    gatewayOrigin = normalizeGatewayOrigin(obj.gatewayOrigin);
  }

  const createdAt = toIsoOrNull(obj.createdAt ?? obj.issuedAt);
  const issuedAt = toIsoOrNull(obj.issuedAt ?? obj.createdAt);
  const updatedAt = toIsoOrNull(obj.updatedAt);

  const normalized = {
    schemaVersion: CREDENTIAL_SCHEMA_VERSION,
    siteId: resolvedSite,
    token,
    refreshToken: nonEmptyStringOrNull(obj.refreshToken ?? obj.refresh_token),
    expiresAt: toIsoOrNull(obj.expiresAt ?? obj.expires_at),
    refreshTokenExpiresAt: toIsoOrNull(obj.refreshTokenExpiresAt ?? obj.refresh_token_expires_at),
    accountTarget,
    teamId: nonEmptyStringOrNull(obj.teamId ?? obj.team_id),
    loginMethod,
    machineId: nonEmptyStringOrNull(obj.machineId ?? obj.machine_id),
    user: normalizeUser(obj.user),
    ...(gatewayOrigin ? { gatewayOrigin } : {}),
    ...(createdAt ? { createdAt } : {}),
    ...(issuedAt ? { issuedAt } : {}),
    ...(updatedAt ? { updatedAt } : {}),
  };
  return normalized;
}

/**
 * 派生身份作用域键（缓存与 MaaS mint 隔离用）。
 *
 * @param {any} credential
 * @param {string} gatewayOrigin
 * @returns {string}
 */
export function deriveIdentityScopeKey(credential, gatewayOrigin) {
  return `v2:${JSON.stringify([
    gatewayOrigin ?? '',
    credential?.accountTarget ?? 'c',
    credential?.user?.id ?? '',
    credential?.user?.organizationId ?? '',
  ])}`;
}

/**
 * 计算提前续期窗口：取凭据生命周期的 30%，钳制在 `[minSkewMs, 48h]`。
 *
 * @param {any} credential
 * @param {number} [minSkewMs=60000]
 * @returns {number}
 */
export function computeRefreshSkewMs(credential, minSkewMs = DEFAULT_MIN_SKEW_MS) {
  const floor = Number.isFinite(minSkewMs) && minSkewMs >= 0 ? minSkewMs : DEFAULT_MIN_SKEW_MS;
  const maxAllowed = Math.min(MAX_REFRESH_SKEW_MS, floor);
  const expiresAtMs = parseTimestampMs(credential?.expiresAt);
  const issuedAtMs = parseTimestampMs(credential?.issuedAt ?? credential?.createdAt);
  if (expiresAtMs === null || issuedAtMs === null || expiresAtMs <= issuedAtMs) {
    return maxAllowed;
  }
  const lifetime = expiresAtMs - issuedAtMs;
  const target = Math.floor(lifetime * 0.3);
  return Math.min(MAX_REFRESH_SKEW_MS, Math.max(floor, target));
}

/**
 * 判断托管凭据是否已过期或落入提前续期窗口。
 *
 * @param {any} credential
 * @param {number} [skewMs=60000]
 * @param {number} [now=Date.now()]
 * @returns {boolean}
 */
export function isManagedTokenExpired(credential, skewMs = DEFAULT_MIN_SKEW_MS, now = Date.now()) {
  if (!credential || typeof credential.token !== 'string' || credential.token.trim() === '') {
    return true;
  }
  let expiresAtMs = parseTimestampMs(credential.expiresAt);
  if (expiresAtMs === null) {
    const exp = decodeJwtPayload(credential.token)?.exp;
    if (typeof exp === 'number' && Number.isFinite(exp) && exp > 0) {
      expiresAtMs = exp > 1e12 ? exp : exp * 1000;
    }
  }
  if (expiresAtMs === null) return false;
  const lead = Number.isFinite(skewMs) && skewMs >= 0 ? skewMs : 0;
  return expiresAtMs - lead <= now;
}

function writeFileAtomically(filePath, content, mode = 0o600) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = `${filePath}.${process.pid}.${++tmpSeq}.tmp`;
  try {
    fs.writeFileSync(tmp, content, { encoding: 'utf8', mode });
    fs.renameSync(tmp, filePath);
  } catch (error) {
    try {
      fs.rmSync(tmp, { force: true });
    } catch {
      /* 清理失败不遮掉原始写盘错误 */
    }
    throw error;
  }
}

/**
 * 读取或原子创建稳定的 machineId。
 *
 * @param {string} [filePath]
 * @returns {string}
 */
export function getOrCreateMachineId(filePath) {
  const target =
    typeof filePath === 'string' && filePath.trim() !== ''
      ? path.resolve(filePath.trim())
      : path.join(settingsDir().dir, MACHINE_ID_FILE);
  try {
    if (fs.existsSync(target)) {
      const existing = fs.readFileSync(target, 'utf8').trim();
      if (existing !== '') return existing;
    }
  } catch {
    /* 读失败时重新生成覆盖 */
  }
  const id = randomUUID();
  writeFileAtomically(target, `${id}\n`, 0o600);
  return id;
}

/**
 * 解析指定站点的托管凭据文件路径。
 *
 * @param {string} siteId
 * @param {string} [explicit]
 * @param {NodeJS.ProcessEnv} [env=process.env]
 * @param {string} [dir]
 * @returns {string}
 */
export function resolveSiteCredentialPath(siteId, explicit, env = process.env, dir) {
  const site = siteOf(normalizeSiteId(siteId));
  if (typeof explicit === 'string' && explicit.trim() !== '') {
    return path.resolve(explicit.trim());
  }
  const fromEnv = env?.[site.envCredentialFile];
  if (typeof fromEnv === 'string' && fromEnv.trim() !== '') {
    return path.resolve(fromEnv.trim());
  }
  const baseDir =
    typeof dir === 'string' && dir.trim() !== ''
      ? path.resolve(dir.trim())
      : (typeof env?.DSH_HOME === 'string' && env.DSH_HOME.trim() !== ''
          ? path.resolve(env.DSH_HOME.trim())
          : path.join(os.homedir(), '.dsh'));
  return path.join(baseDir, site.credentialFile);
}

/**
 * 按路径串行化异步操作的队列工具。
 */
function createKeyedQueue() {
  const tails = new Map();
  return function enqueue(key, fn) {
    const prev = tails.get(key) ?? Promise.resolve();
    const next = prev.then(fn, fn);
    const sentinel = next.then(() => undefined, () => undefined);
    tails.set(key, sentinel);
    sentinel.then(() => {
      if (tails.get(key) === sentinel) tails.delete(key);
    });
    return next;
  };
}

function readCredentialFileSync(filePath, siteId) {
  let text;
  try {
    text = fs.readFileSync(filePath, 'utf8');
  } catch (error) {
    if (error && error.code === 'ENOENT') return null;
    throw new QwenAuthError(
      ErrorCode.SCHEMA_INVALID,
      `无法读取托管凭据文件：${error?.message ?? String(error)}`,
      { cause: error },
    );
  }
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch (cause) {
    throw new QwenAuthError(
      ErrorCode.SCHEMA_INVALID,
      `托管凭据文件不是合法 JSON（长度 ${text.length} 字符）。`,
      { cause },
    );
  }
  return normalizeManagedCredential(parsed, siteId);
}

/**
 * 基于文件的托管凭据存储：按路径串行队列、原子 `tmp + rename`、`mode: 0o600`。
 * 损坏 JSON 显式抛 `SCHEMA_INVALID`，绝不伪装成未登录。
 */
export class FileCredentialStore {
  #pathForSite;
  #enqueue;

  /**
   * @param {{ pathForSite?: (siteId: string) => string }} [options]
   */
  constructor({ pathForSite } = {}) {
    this.#pathForSite =
      typeof pathForSite === 'function'
        ? pathForSite
        : (siteId) => resolveSiteCredentialPath(siteId);
    this.#enqueue = createKeyedQueue();
  }

  #filePath(siteId) {
    return path.resolve(this.#pathForSite(normalizeSiteId(siteId)));
  }

  async read(siteId) {
    const id = normalizeSiteId(siteId);
    const filePath = this.#filePath(id);
    return this.#enqueue(filePath, () => readCredentialFileSync(filePath, id));
  }

  async write(siteId, credential) {
    const id = normalizeSiteId(siteId);
    const normalized = normalizeManagedCredential(credential, id);
    const filePath = this.#filePath(id);
    return this.#enqueue(filePath, () => {
      writeFileAtomically(filePath, `${JSON.stringify(normalized, null, 2)}\n`, 0o600);
      return normalized;
    });
  }

  async update(siteId, mutate) {
    const id = normalizeSiteId(siteId);
    const filePath = this.#filePath(id);
    return this.#enqueue(filePath, async () => {
      const current = readCredentialFileSync(filePath, id);
      const next = await mutate(current);
      if (next === null || next === undefined) {
        fs.rmSync(filePath, { force: true });
        return null;
      }
      const normalized = normalizeManagedCredential(next, id);
      writeFileAtomically(filePath, `${JSON.stringify(normalized, null, 2)}\n`, 0o600);
      return normalized;
    });
  }

  async clear(siteId) {
    const id = normalizeSiteId(siteId);
    const filePath = this.#filePath(id);
    return this.#enqueue(filePath, () => {
      fs.rmSync(filePath, { force: true });
    });
  }
}

function recordKeyForSite(siteId) {
  return `llm-qwenwork/${normalizeSiteId(siteId)}`;
}

function unwrapHostRecord(record, siteId) {
  if (record === null || typeof record !== 'object' || Array.isArray(record)) {
    throw new QwenAuthError(ErrorCode.SCHEMA_INVALID, '宿主凭据记录不是合法对象。');
  }
  if (record.kind !== 'grant') {
    throw new QwenAuthError(ErrorCode.SCHEMA_INVALID, `宿主凭据记录 kind 非法：${String(record.kind)}`);
  }
  return normalizeManagedCredential(record.payload, siteId);
}

/**
 * 宿主 `ctx.credentials` 委托适配器：
 * 仅当 `getDshCredentials()` 返回 `undefined` / `null` 时回退 `standaloneStore`。
 */
export class DshCredentialStore {
  #getDshCredentials;
  #standaloneStore;
  #enqueue;

  /**
   * @param {() => any} getDshCredentials
   * @param {FileCredentialStore} [standaloneStore]
   */
  constructor(getDshCredentials, standaloneStore = new FileCredentialStore()) {
    this.#getDshCredentials = getDshCredentials;
    this.#standaloneStore = standaloneStore;
    this.#enqueue = createKeyedQueue();
  }

  #host() {
    const svc =
      typeof this.#getDshCredentials === 'function'
        ? this.#getDshCredentials()
        : this.#getDshCredentials;
    return svc === undefined || svc === null ? null : svc;
  }

  async read(siteId) {
    const id = normalizeSiteId(siteId);
    const host = this.#host();
    if (!host) return this.#standaloneStore.read(id);
    const key = recordKeyForSite(id);
    return this.#enqueue(key, async () => {
      const record = await host.readRecord(key);
      if (record === undefined || record === null) return null;
      return unwrapHostRecord(record, id);
    });
  }

  async write(siteId, credential) {
    const id = normalizeSiteId(siteId);
    const normalized = normalizeManagedCredential(credential, id);
    const host = this.#host();
    if (!host) return this.#standaloneStore.write(id, normalized);
    const key = recordKeyForSite(id);
    return this.#enqueue(key, async () => {
      await host.modifyRecord(key, () => ({ kind: 'grant', payload: normalized }));
      return normalized;
    });
  }

  async update(siteId, mutate) {
    const id = normalizeSiteId(siteId);
    const host = this.#host();
    if (!host) return this.#standaloneStore.update(id, mutate);
    const key = recordKeyForSite(id);
    return this.#enqueue(key, async () => {
      const existingRecord = await host.readRecord(key);
      const current =
        existingRecord === undefined || existingRecord === null
          ? null
          : unwrapHostRecord(existingRecord, id);
      const next = await mutate(current);
      if (next === null || next === undefined) {
        await host.modifyRecord(key, () => undefined);
        return null;
      }
      const normalized = normalizeManagedCredential(next, id);
      await host.modifyRecord(key, () => ({ kind: 'grant', payload: normalized }));
      return normalized;
    });
  }

  async clear(siteId) {
    const id = normalizeSiteId(siteId);
    const host = this.#host();
    if (!host) return this.#standaloneStore.clear(id);
    const key = recordKeyForSite(id);
    return this.#enqueue(key, async () => {
      await host.deleteRecord(key);
    });
  }
}
