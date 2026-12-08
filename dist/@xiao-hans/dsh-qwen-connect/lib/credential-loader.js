/**
 * 凭据冷路径的 worker 托管。
 *
 * 目标：主线程不再同步等 PowerShell（`spawnSync` 15s 超时）解 DPAPI。
 * 生命周期契约（§3.1.4）：
 *   - 首次 load 惰性起 worker；启动失败 → inline，warning 一次；
 *   - 单次请求超时 → terminate + 重建一次重试；仍失败 → inline-degraded；
 *   - worker error / 非零 exit → 拒绝所有 pending，下次调用重建；
 *   - 空闲 → `unref()` 但不 terminate；
 *   - `dispose()` 幂等，之后一律 inline；**任何路径都不向调用方之外抛**。
 *
 * 本模块的唯一允许导入方是 `lib/credentials-seam.js`。
 *
 * @module dsh-qwen-connect/credential-loader
 */

import { Worker } from 'node:worker_threads';
import { loadCredentials } from './credentials.js';
import { deserializeCredentials } from './credential-worker.js';

const WORKER_OPTS_ENV = ['APPDATA', 'USERPROFILE', 'QWENWORK_CREDENTIAL_FILE'];

function loaderError(code, message, extra = {}) {
  const err = new Error(message);
  err.name = 'CredentialWorkerError';
  err.code = code;
  return Object.assign(err, extra);
}

function reviveWorkerError(payload) {
  if (payload === null || typeof payload !== 'object') {
    return loaderError('CREDENTIAL_WORKER_FAILED', '凭据 worker 返回了未知错误。');
  }
  const err = new Error(typeof payload.message === 'string' ? payload.message : '凭据 worker 调用失败。');
  err.name = typeof payload.name === 'string' ? payload.name : 'QwenAuthError';
  err.code = typeof payload.code === 'string' ? payload.code : 'UNKNOWN';
  return err;
}

/** 只把 `loadCredentials` 需要的可克隆字段送进 worker（绝不送函数/凭据）。 */
function toWorkerOpts(opts = {}) {
  const out = {};
  if (typeof opts.appDataDir === 'string') out.appDataDir = opts.appDataDir;
  if (typeof opts.homedir === 'string') out.homedir = opts.homedir;
  if (opts.prefer === 'v1' || opts.prefer === 'v2') out.prefer = opts.prefer;
  const env = opts.env ?? process.env;
  const picked = {};
  for (const key of WORKER_OPTS_ENV) {
    if (typeof env[key] === 'string') picked[key] = env[key];
  }
  out.env = picked;
  return out;
}

/**
 * @param {{
 *   idleMs?: number,
 *   requestTimeoutMs?: number,
 *   maxRestarts?: number,
 *   now?: () => number,
 *   enabled?: boolean,
 *   loadInline?: (opts?: object) => any,
 *   createWorker?: () => any,
 *   logger?: { warn?: Function },
 * }} [config]
 */
export function createCredentialLoader({
  idleMs = 30_000,
  requestTimeoutMs = 16_000,
  maxRestarts = 1,
  now = Date.now,
  enabled = true,
  loadInline = (opts) => loadCredentials(opts),
  createWorker = () => new Worker(new URL('./credential-worker.js', import.meta.url), {
    // `--input-type` 只对 -e/STDIN 有效；传给 worker 会让它直接启动失败。
    // 其他 execArgv（宿主可能需要的 loader/flag）保持继承。
    execArgv: process.execArgv.filter((arg) => !arg.startsWith('--input-type')),
  }),
  logger = null,
} = {}) {
  let worker = null;
  let workerUnrefed = false;
  let idleTimer = null;
  let disposed = false;
  let mode = enabled ? 'worker' : 'inline';
  let warnedInline = false;
  let nextId = 1;
  let lastMs = 0;
  const pending = new Map();
  const stats = { starts: 0, restarts: 0, timeouts: 0, inlineLoads: 0, exits: 0 };

  function warnOnce(message) {
    if (warnedInline) return;
    warnedInline = true;
    try {
      logger?.warn?.(message);
    } catch {
      /* 日志失败不影响降级 */
    }
  }

  function clearIdleTimer() {
    if (idleTimer !== null) {
      clearTimeout(idleTimer);
      idleTimer = null;
    }
  }

  function scheduleIdle() {
    clearIdleTimer();
    if (idleMs <= 0 || worker === null) return;
    idleTimer = setTimeout(() => {
      idleTimer = null;
      const current = worker;
      if (current === null) return;
      workerUnrefed = true;
      try {
        current.unref();
      } catch {
        /* fake worker 可能没有 unref */
      }
    }, idleMs);
    if (typeof idleTimer.unref === 'function') idleTimer.unref();
  }

  function rejectAll(error) {
    for (const [id, entry] of pending) {
      pending.delete(id);
      if (entry.timer !== null) clearTimeout(entry.timer);
      entry.reject(error);
    }
  }

  /** 主动终止：拒绝其余 pending（等价于 worker exit 语义），再 terminate。 */
  function terminateWorker() {
    const current = worker;
    worker = null;
    workerUnrefed = false;
    clearIdleTimer();
    rejectAll(loaderError('CREDENTIAL_WORKER_EXIT', '凭据 worker 已终止，pending 请求被拒绝。'));
    if (current !== null) {
      try {
        void current.terminate();
      } catch {
        /* terminate 失败不影响降级 */
      }
    }
  }

  function handleExit(current) {
    if (worker !== current) return;
    worker = null;
    workerUnrefed = false;
    clearIdleTimer();
    stats.exits += 1;
    rejectAll(loaderError('CREDENTIAL_WORKER_EXIT', '凭据 worker 进程退出，pending 请求被拒绝。'));
  }

  function ensureWorker() {
    if (!enabled || disposed) return null;
    if (worker !== null) {
      if (workerUnrefed) {
        workerUnrefed = false;
        try {
          worker.ref();
        } catch {
          /* ignore */
        }
      }
      return worker;
    }
    let created;
    try {
      created = createWorker();
      stats.starts += 1;
    } catch (error) {
      mode = 'inline';
      warnOnce(`凭据 worker 启动失败，降级为 inline：${error?.message ?? error}`);
      return null;
    }
    worker = created;
    workerUnrefed = false;
    try {
      created.on('message', (message) => {
        const id = message?.id;
        const entry = pending.get(id);
        if (entry === undefined) return;
        pending.delete(id);
        if (entry.timer !== null) clearTimeout(entry.timer);
        if (message.ok === true) {
          try {
            entry.resolve(deserializeCredentials(message.credentials));
          } catch (error) {
            entry.reject(error);
          }
        } else {
          entry.reject(reviveWorkerError(message.error));
        }
        scheduleIdle();
      });
      created.on('error', (error) => {
        if (worker !== created) return;
        worker = null;
        clearIdleTimer();
        rejectAll(loaderError('CREDENTIAL_WORKER_EXIT', `凭据 worker 出错：${error?.message ?? error}`));
      });
      created.on('exit', () => handleExit(created));
    } catch (error) {
      worker = null;
      mode = 'inline';
      warnOnce(`凭据 worker 绑定失败，降级为 inline：${error?.message ?? error}`);
      return null;
    }
    return worker;
  }

  function request(target, opts) {
    const id = nextId++;
    return new Promise((resolve, reject) => {
      const timer = requestTimeoutMs > 0
        ? setTimeout(() => {
          if (!pending.has(id)) return;
          pending.delete(id);
          stats.timeouts += 1;
          reject(loaderError(
            'CREDENTIAL_WORKER_TIMEOUT',
            `凭据 worker 请求超时（${requestTimeoutMs}ms）。`,
          ));
        }, requestTimeoutMs)
        : null;
      pending.set(id, { resolve, reject, timer });
      try {
        target.postMessage({ id, opts: toWorkerOpts(opts) });
      } catch (error) {
        pending.delete(id);
        if (timer !== null) clearTimeout(timer);
        reject(loaderError('CREDENTIAL_WORKER_FAILED', `凭据 worker 投递失败：${error?.message ?? error}`));
      }
    });
  }

  async function inlineLoad(opts) {
    const startedAt = now();
    stats.inlineLoads += 1;
    const credentials = await Promise.resolve(loadInline(opts));
    lastMs = now() - startedAt;
    return credentials;
  }

  async function load(opts = {}) {
    if (!enabled || disposed) return inlineLoad(opts);

    for (let attempt = 0; ; attempt += 1) {
      const target = ensureWorker();
      if (target === null) {
        mode = mode === 'worker' ? 'inline' : mode;
        return inlineLoad(opts);
      }
      const startedAt = now();
      try {
        const credentials = await request(target, opts);
        lastMs = now() - startedAt;
        scheduleIdle();
        return credentials;
      } catch (error) {
        if (error?.code !== 'CREDENTIAL_WORKER_TIMEOUT') throw error;
        terminateWorker();
        if (attempt < maxRestarts) {
          stats.restarts += 1;
          continue;
        }
        mode = 'inline-degraded';
        return inlineLoad(opts);
      }
    }
  }

  function dispose() {
    if (disposed) return;
    disposed = true;
    clearIdleTimer();
    rejectAll(loaderError('CREDENTIAL_WORKER_DISPOSED', '凭据 worker 已卸载，pending 请求被拒绝。'));
    const current = worker;
    worker = null;
    workerUnrefed = false;
    if (current !== null) {
      try {
        void current.terminate();
      } catch {
        /* ignore */
      }
    }
    mode = 'disposed';
  }

  function snapshot() {
    return {
      mode,
      enabled: enabled && !disposed,
      ...stats,
      pending: pending.size,
      lastMs,
      disposed,
    };
  }

  return { load, stats: snapshot, dispose };
}
