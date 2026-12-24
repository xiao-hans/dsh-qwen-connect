/**
 * 模型维度请求节流器（RequestPacer）。
 *
 * ── 为什么需要它 ────────────────────────────────────────────────────
 * 多个并发请求打到同一模型时（尤其是刚收到 429 + Retry-After 后），如果不做
 * 客户端侧节流，每次请求都会以固定退避继续撞墙，放大限流窗口。
 *
 * 设计约束：
 *  - 按模型分桶（支持 targetAliases 归并别名到同一配额池）；
 *  - 429 冷却只更新受限桶的 blockedUntil，绝不连累其他模型；
 *  - 等待按 500ms 切片推进，支持 AbortSignal 立即中断，客户端断开不空等；
 *  - 放行瞬间同步写 lastStartAt，保证并发请求在醒来后重新排队而非同时放行；
 *  - 零运行时依赖，纯 ESM。
 *
 * @module dsh-qwen-connect/pacing
 */

/** 最长单次睡眠切片（毫秒），便于响应 AbortSignal 与动态延长的冷却窗口。 */
export const DEFAULT_WAIT_SLICE_MS = 500;

/** 默认 429 冷却额外缓冲（毫秒）。 */
export const DEFAULT_COOLDOWN_BUFFER_MS = 500;

function toNonNegativeMs(value, fallback) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return fallback;
  return value;
}

function createAbortError(reason) {
  if (reason instanceof Error && reason.name === 'AbortError') return reason;
  const message =
    typeof reason === 'string' && reason !== ''
      ? `Request aborted: ${reason}`
      : 'Request aborted';
  return Object.assign(new Error(message), { name: 'AbortError' });
}

function defaultSleep(ms, signal) {
  if (signal?.aborted) return Promise.reject(createAbortError(signal.reason));
  return new Promise((resolve, reject) => {
    let settled = false;
    const onAbort = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(createAbortError(signal?.reason));
    };
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener?.('abort', onAbort);
      resolve();
    }, ms);
    timer.unref?.();
    signal?.addEventListener?.('abort', onAbort, { once: true });
  });
}

/**
 * 创建按模型分桶的请求节流器。
 *
 * @param {{
 *   minIntervalMs?: number,
 *   cooldownBufferMs?: number,
 *   targetIntervalsMs?: Record<string, number>,
 *   targetAliases?: Record<string, string>,
 *   now?: () => number,
 *   sleep?: (ms: number, signal?: AbortSignal) => Promise<void>,
 * }} [options]
 */
export function createRequestPacer(options = {}) {
  const opts = options !== null && typeof options === 'object' ? options : {};
  const baseMinIntervalMs = toNonNegativeMs(opts.minIntervalMs, 0);
  const cooldownBufferMs = toNonNegativeMs(opts.cooldownBufferMs, DEFAULT_COOLDOWN_BUFFER_MS);
  const targetIntervalsMs =
    opts.targetIntervalsMs !== null && typeof opts.targetIntervalsMs === 'object'
      ? opts.targetIntervalsMs
      : {};
  const targetAliases =
    opts.targetAliases !== null && typeof opts.targetAliases === 'object'
      ? opts.targetAliases
      : {};
  const now = typeof opts.now === 'function' ? opts.now : Date.now;
  const customSleep = typeof opts.sleep === 'function' ? opts.sleep : null;

  /** @type {Map<string, { lastStartAt: number | null, blockedUntil: number | null }>} */
  const buckets = new Map();

  function resolveBucket(model) {
    const key = typeof model === 'string' && model !== '' ? model : '';
    if (key !== '' && Object.hasOwn(targetAliases, key)) {
      const alias = targetAliases[key];
      if (typeof alias === 'string' && alias !== '') return alias;
    }
    return key || 'default';
  }

  function resolveIntervalMs(bucket, model) {
    if (Object.hasOwn(targetIntervalsMs, bucket)) {
      return toNonNegativeMs(targetIntervalsMs[bucket], baseMinIntervalMs);
    }
    if (typeof model === 'string' && model !== '' && Object.hasOwn(targetIntervalsMs, model)) {
      return toNonNegativeMs(targetIntervalsMs[model], baseMinIntervalMs);
    }
    return baseMinIntervalMs;
  }

  function ensureBucket(model) {
    const bucket = resolveBucket(model);
    let state = buckets.get(bucket);
    if (state === undefined) {
      state = { lastStartAt: null, blockedUntil: null };
      buckets.set(bucket, state);
    }
    return {
      bucket,
      state,
      intervalMs: resolveIntervalMs(bucket, model),
    };
  }

  async function sleepSlice(ms, signal) {
    if (signal?.aborted) throw createAbortError(signal.reason);
    if (customSleep === null) {
      await defaultSleep(ms, signal);
      return;
    }
    if (!signal || typeof signal.addEventListener !== 'function') {
      await customSleep(ms, signal);
      if (signal?.aborted) throw createAbortError(signal.reason);
      return;
    }
    await new Promise((resolve, reject) => {
      let settled = false;
      const onAbort = () => {
        if (settled) return;
        settled = true;
        reject(createAbortError(signal.reason));
      };
      signal.addEventListener('abort', onAbort, { once: true });
      Promise.resolve(customSleep(ms, signal)).then(
        () => {
          if (settled) return;
          settled = true;
          signal.removeEventListener('abort', onAbort);
          resolve();
        },
        (error) => {
          if (settled) return;
          settled = true;
          signal.removeEventListener('abort', onAbort);
          reject(error);
        },
      );
    });
  }

  /**
   * 等待直到指定模型桶允许发出下一次请求。
   *
   * @param {string} [model]
   * @param {AbortSignal} [signal]
   * @returns {Promise<{ bucket: string, waitedMs: number }>}
   */
  async function wait(model, signal) {
    if (signal?.aborted) throw createAbortError(signal.reason);
    const { bucket, state } = ensureBucket(model);
    const enteredAt = now();
    for (;;) {
      if (signal?.aborted) throw createAbortError(signal.reason);
      const intervalMs = resolveIntervalMs(bucket, model);
      const current = now();
      const startGate = state.lastStartAt === null ? -Infinity : state.lastStartAt + intervalMs;
      const blockGate = state.blockedUntil === null ? -Infinity : state.blockedUntil;
      const nextAllowedAt = Math.max(startGate, blockGate);
      const remaining = nextAllowedAt - current;
      if (remaining <= 0) {
        state.lastStartAt = current;
        return { bucket, waitedMs: Math.max(0, current - enteredAt) };
      }
      const sliceMs = Math.min(remaining, DEFAULT_WAIT_SLICE_MS);
      await sleepSlice(sliceMs, signal);
    }
  }

  /**
   * 仅对受限模型桶记录 429 冷却期；绝不影响其他模型桶。
   *
   * @param {string} [model]
   * @param {number | null} [retryAfterMs]
   */
  function recordRateLimit(model, retryAfterMs = null) {
    const { bucket, state } = ensureBucket(model);
    const intervalMs = resolveIntervalMs(bucket, model);
    const hasRetryAfter =
      typeof retryAfterMs === 'number' && Number.isFinite(retryAfterMs) && retryAfterMs > 0;
    const delayMs = hasRetryAfter
      ? retryAfterMs + cooldownBufferMs
      : Math.max(intervalMs, cooldownBufferMs);
    const target = now() + delayMs;
    state.blockedUntil = state.blockedUntil === null ? target : Math.max(state.blockedUntil, target);
    return { bucket, blockedUntil: state.blockedUntil, delayMs };
  }

  /**
   * 返回各桶当前状态的只读快照。
   */
  function snapshot() {
    const current = now();
    /** @type {Record<string, { lastStartAt: number | null, blockedUntil: number | null, blockedRemainingMs: number, intervalMs: number }>} */
    const out = {};
    for (const [bucket, state] of buckets) {
      const blockedRemainingMs =
        state.blockedUntil !== null && state.blockedUntil > current
          ? state.blockedUntil - current
          : 0;
      out[bucket] = {
        lastStartAt: state.lastStartAt,
        blockedUntil: state.blockedUntil,
        blockedRemainingMs,
        intervalMs: resolveIntervalMs(bucket, bucket),
      };
    }
    return out;
  }

  /**
   * 清空指定桶（或全部桶）的节流状态。
   *
   * @param {string} [model]
   */
  function reset(model) {
    if (model === undefined) {
      buckets.clear();
      return;
    }
    buckets.delete(resolveBucket(model));
  }

  return {
    wait,
    recordRateLimit,
    snapshot,
    reset,
  };
}
