/**
 * 凭据冷路径 worker 入口。
 *
 * 主线程只发 `{ id, opts }`，这里同步执行 `loadCredentials()` 并回传
 * **白名单序列化**后的凭据。跨线程协议见 §3.1.4：
 *   { id, ok: true, credentials } | { id, ok: false, error: { name, code, message } }
 *
 * 字段清单以 `lib/credentials.js` 实际返回为准；新增字段必须登记进
 * `CREDENTIAL_FIELDS` / `USER_FIELDS`，否则 roundtrip 单测会失败。
 *
 * @module dsh-qwen-connect/credential-worker
 */

import { parentPort } from 'node:worker_threads';
import { loadCredentials } from './credentials.js';

/** 凭据顶层字段白名单（顺序即序列化顺序）。 */
export const CREDENTIAL_FIELDS = Object.freeze([
  'schemaVersion',
  'token',
  'refreshToken',
  'expiresAt',
  'refreshTokenExpiresAt',
  'user',
  'identityVersion',
  'loginMethod',
  'refreshStrategy',
  'loginDeviceId',
  'loginTimestamp',
  'source',
  'sourceFile',
  'appDataDir',
  'masterKey',
]);

/** user 子对象字段白名单。 */
export const USER_FIELDS = Object.freeze([
  'id',
  'name',
  'username',
  'email',
  'tier',
  'planName',
  'planId',
  'isBiz',
  'organizationId',
  'organizationTags',
  'dataPolicyAgreed',
]);

function toEpochMs(value) {
  if (value instanceof Date) return value.getTime();
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  return null;
}

function fromEpochMs(value) {
  return typeof value === 'number' && Number.isFinite(value) ? new Date(value) : null;
}

function serializeUser(user) {
  if (user === null || typeof user !== 'object') return null;
  const out = {};
  for (const key of USER_FIELDS) {
    if (key === 'organizationTags') {
      out[key] = Array.isArray(user[key]) ? user[key].slice() : [];
    } else {
      out[key] = user[key] ?? null;
    }
  }
  return out;
}

function deserializeUser(user) {
  if (user === null || typeof user !== 'object') return null;
  const out = {};
  for (const key of USER_FIELDS) {
    if (key === 'organizationTags') {
      out[key] = Array.isArray(user[key]) ? user[key].slice() : [];
    } else {
      out[key] = user[key] ?? null;
    }
  }
  return out;
}

/** 凭据对象 → 可结构化克隆的载荷。 */
export function serializeCredentials(credentials) {
  if (credentials === null || typeof credentials !== 'object') return null;
  const out = {};
  for (const key of CREDENTIAL_FIELDS) {
    if (key === 'expiresAt' || key === 'refreshTokenExpiresAt') {
      out[key] = toEpochMs(credentials[key]);
    } else if (key === 'user') {
      out[key] = serializeUser(credentials[key]);
    } else if (key === 'masterKey') {
      out[key] = Buffer.isBuffer(credentials[key]) ? credentials[key].toString('base64') : null;
    } else {
      out[key] = credentials[key] ?? null;
    }
  }
  return out;
}

/** 载荷 → 归一化凭据对象（Date / Buffer 复原）。 */
export function deserializeCredentials(payload) {
  if (payload === null || typeof payload !== 'object') return null;
  const out = {};
  for (const key of CREDENTIAL_FIELDS) {
    if (key === 'expiresAt' || key === 'refreshTokenExpiresAt') {
      out[key] = fromEpochMs(payload[key]);
    } else if (key === 'user') {
      out[key] = deserializeUser(payload[key]);
    } else if (key === 'masterKey') {
      const raw = payload[key];
      out[key] = typeof raw === 'string' && raw !== '' ? Buffer.from(raw, 'base64') : null;
    } else {
      out[key] = payload[key] ?? null;
    }
  }
  return out;
}

function serializeError(error) {
  const err = error instanceof Error ? error : new Error(String(error));
  return {
    name: err.name,
    code: typeof err.code === 'string' ? err.code : 'UNKNOWN',
    message: err.message,
  };
}

/**
 * 处理一条请求。**永不抛出**：失败也返回 `ok:false` 的响应。
 * @param {{ id: number|string, opts?: object }} message
 */
export async function handleMessage(message) {
  const id = message?.id;
  try {
    const credentials = await Promise.resolve(loadCredentials(message?.opts ?? {}));
    return { id, ok: true, credentials: serializeCredentials(credentials) };
  } catch (error) {
    return { id, ok: false, error: serializeError(error) };
  }
}

if (parentPort !== null) {
  parentPort.on('message', (message) => {
    void handleMessage(message).then((response) => {
      try {
        parentPort.postMessage(response);
      } catch {
        /* 主线程已退出：丢弃 */
      }
    });
  });
}
