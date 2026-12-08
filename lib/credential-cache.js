/**
 * 凭据热路径的**接缝内记忆化**。
 *
 * 只缓存 `loadCredentials()` 的返回值（内存对象），不改变任何解密实现，
 * 也不落盘。命中判定 = 文件指纹相同 + 未超过 maxAgeMs；`ttlMs` 只触发
 * 后台预热，不参与失效判定。
 *
 * 失效防线（generation）：`invalidate()` 之后，仍在途的加载结果**不得**
 * 写回缓存（调用方仍拿到自己的值）。
 *
 * 本模块的唯一允许导入方是 `lib/credentials-seam.js`。
 *
 * @module dsh-qwen-connect/credential-cache
 */

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';

const DEFAULT_MAX_AGE_MS = 30 * 60_000;
const DEFAULT_TTL_MS = 120_000;
const AUTH_FILES = { v2: 'auth-v2.dat', v1: 'auth.dat' };

function stableStringify(value) {
  if (value === null || typeof value !== 'object') {
    return value === undefined ? 'null' : JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return '[' + value.map(stableStringify).join(',') + ']';
  }
  const keys = Object.keys(value).sort();
  return '{' + keys.map((k) => JSON.stringify(k) + ':' + stableStringify(value[k])).join(',') + '}';
}

function statOf(file) {
  try {
    const st = fs.statSync(file);
    return { path: file, mtimeMs: st.mtimeMs, ctimeMs: st.ctimeMs, size: st.size };
  } catch {
    return null;
  }
}

function timeStatOf(file) {
  const st = statOf(file);
  return st === null ? null : { mtimeMs: st.mtimeMs, size: st.size };
}

function homeOf(opts) {
  const home = opts?.homedir;
  if (typeof home === 'string' && home.trim() !== '') return home;
  return os.homedir();
}

function defaultAppDataDir(env) {
  const roaming = env.APPDATA || (env.USERPROFILE ? path.join(env.USERPROFILE, 'AppData', 'Roaming') : null);
  if (!roaming) return null;
  return path.join(roaming, 'QwenWorkCN');
}

/**
 * 解析当前会被 `loadCredentials()` 读取的凭据文件（顺序与 credentials.js 对齐）。
 * 一个都不存在时返回 null —— 此时不缓存，让加载错误原样冒泡。
 */
function resolveCredentialFile(opts, env, appDataDir) {
  if (opts?.appDataDir === undefined) {
    const configured = typeof env.QWENWORK_CREDENTIAL_FILE === 'string'
      ? env.QWENWORK_CREDENTIAL_FILE.trim()
      : '';
    const plaintext = configured !== ''
      ? configured
      : path.join(homeOf(opts), '.dsh', 'qwenwork-desktop.json');
    const st = statOf(plaintext);
    if (st !== null) return st;
  }
  if (appDataDir === null) return null;
  const order = opts?.prefer === 'v1'
    ? [AUTH_FILES.v1, AUTH_FILES.v2]
    : [AUTH_FILES.v2, AUTH_FILES.v1];
  for (const name of order) {
    const st = statOf(path.join(appDataDir, name));
    if (st !== null) return st;
  }
  return null;
}

/**
 * 计算凭据输入指纹（§3.1.1 指纹 v2 字段全集）。
 *
 * 返回 null 表示「没有可缓存的真源」：不缓存，直接走加载。
 *
 * @param {{appDataDir?: string, env?: object, homedir?: string, prefer?: 'v2'|'v1'}} [opts]
 * @returns {string|null}
 */
export function credentialFingerprint(opts = {}) {
  try {
    const env = opts.env ?? process.env;
    const appDataDir = opts.appDataDir ?? defaultAppDataDir(env);
    const credentialFile = resolveCredentialFile(opts, env, appDataDir);
    if (credentialFile === null) return null;
    const localState = appDataDir === null ? null : timeStatOf(path.join(appDataDir, 'Local State'));
    const vpcStatus = timeStatOf(path.join(homeOf(opts), '.qwenworkcn', '.status.json'));
    const input = {
      schema: 2,
      appDataDir: appDataDir ?? null,
      credentialFile,
      localState,
      vpcStatus,
    };
    return crypto.createHash('sha256').update(stableStringify(input)).digest('hex');
  } catch {
    return null;
  }
}

/**
 * @param {{
 *   load: (opts?: object) => any,
 *   ttlMs?: number,
 *   maxAgeMs?: number,
 *   now?: () => number,
 *   enabled?: boolean,
 *   fingerprint?: (opts?: object) => string|null,
 * }} config
 */
export function createCredentialCache({
  load,
  ttlMs = DEFAULT_TTL_MS,
  maxAgeMs = DEFAULT_MAX_AGE_MS,
  now = Date.now,
  enabled = true,
  fingerprint = credentialFingerprint,
} = {}) {
  if (typeof load !== 'function') {
    throw new TypeError('createCredentialCache: load 必须是函数');
  }

  let cached = null;
  let generation = 0;
  const inFlight = new Map();
  const stats = { hits: 0, misses: 0, coalesced: 0, loads: 0, puts: 0, invalidations: 0, lastMs: 0 };

  function safeFingerprint(opts) {
    try {
      return fingerprint(opts) ?? null;
    } catch {
      return null;
    }
  }

  function store(credentials, sig, at) {
    if (sig === null || credentials == null) return;
    cached = { credentials, sig, at };
  }

  function prewarm(sig, opts) {
    if (!enabled || ttlMs <= 0 || inFlight.has(sig)) return;
    const gen = generation;
    const promise = Promise.resolve()
      .then(() => load(opts))
      .then((credentials) => {
        if (gen === generation && safeFingerprint(opts) === sig) store(credentials, sig, now());
      })
      .catch(() => {});
    inFlight.set(sig, { promise, gen });
    promise.finally(() => {
      const current = inFlight.get(sig);
      if (current?.promise === promise) inFlight.delete(sig);
    });
  }

  async function get(opts = {}) {
    const sig = safeFingerprint(opts);

    if (!enabled || sig === null) {
      stats.misses += 1;
      return load(opts);
    }

    const current = cached;
    if (current !== null && current.sig === sig) {
      const age = now() - current.at;
      if (age < maxAgeMs) {
        stats.hits += 1;
        if (age >= ttlMs) prewarm(sig, opts);
        return current.credentials;
      }
    }

    stats.misses += 1;
    const pending = inFlight.get(sig);
    if (pending !== undefined) {
      stats.coalesced += 1;
      return pending.promise;
    }

    const gen = generation;
    const promise = Promise.resolve()
      .then(() => {
        const startedAt = now();
        return Promise.resolve(load(opts)).then((credentials) => {
          stats.loads += 1;
          stats.lastMs = now() - startedAt;
          // generation 防线：invalidate 之后的结果不得写回缓存。
          if (gen === generation && safeFingerprint(opts) === sig) store(credentials, sig, now());
          return credentials;
        });
      })
      .finally(() => {
        const currentPending = inFlight.get(sig);
        if (currentPending?.promise === promise) inFlight.delete(sig);
      });

    inFlight.set(sig, { promise, gen });
    return promise;
  }

  /** 已知更新的正确值（如 onRefresh 回写）：正常推进，不递增 generation。 */
  function put(credentials, opts = {}) {
    const sig = safeFingerprint(opts);
    if (sig === null || credentials == null) return false;
    store(credentials, sig, now());
    stats.puts += 1;
    return true;
  }

  /** 值不可信：丢弃缓存并让所有在途结果失效。 */
  function invalidate(reason = 'unspecified') {
    generation += 1;
    cached = null;
    inFlight.clear();
    stats.invalidations += 1;
    stats.lastInvalidationReason = reason;
  }

  function snapshot() {
    return {
      ...stats,
      generation,
      hits: stats.hits,
      misses: stats.misses,
      mode: enabled ? 'cache' : 'disabled',
      cached: cached !== null,
    };
  }

  return { get, put, invalidate, stats: snapshot };
}
