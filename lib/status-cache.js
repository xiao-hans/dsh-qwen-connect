/**
 * 状态缓存：给状态端点提供 15s TTL、单飞（singleflight）与 generation 失效防线。
 *
 * 设计约束：
 * - `get()` 永不因缓存本身失败；上游异常按 `staleOnErrorMs` 决定返回旧值还是抛出。
 * - `invalidate()` / `clear()` 之后，旧的 in-flight 结果不得写回缓存。
 * - 每个实例拥有独立 Map，两个实例之间物理隔离、互不命中。
 * - `QWEN_CONNECT_STATUS_CACHE=0` 是回滚开关：关闭后每次 GET 都直接取上游。
 *
 * @module dsh-qwen-connect/status-cache
 */

export const DEFAULT_STATUS_TTL_MS = 15_000;
export const DEFAULT_STALE_ON_ERROR_MS = 120_000;

/**
 * @param {{
 *   ttlMs?: number,
 *   staleOnErrorMs?: number,
 *   now?: () => number,
 *   enabled?: boolean,
 * }} [options]
 */
export function createStatusCache(options = {}) {
  const ttlMs = finiteNonNegative(options.ttlMs, DEFAULT_STATUS_TTL_MS);
  const staleOnErrorMs = finiteNonNegative(
    options.staleOnErrorMs,
    DEFAULT_STALE_ON_ERROR_MS,
  );
  const now = typeof options.now === 'function' ? options.now : Date.now;
  const enabled =
    options.enabled !== undefined
      ? options.enabled !== false
      : process.env.QWEN_CONNECT_STATUS_CACHE !== '0';

  /** @type {Map<string, { value: unknown, at: number }>} */
  const entries = new Map();
  /** @type {Map<string, { promise: Promise<any>, generation: number }>} */
  const inFlight = new Map();
  /** @type {Map<string, number>} */
  const keyGenerations = new Map();
  let epoch = 0;
  let hits = 0;
  let misses = 0;
  let staleHits = 0;
  let loads = 0;
  let inflightJoins = 0;

  function generationOf(key) {
    return epoch + (keyGenerations.get(key) ?? 0);
  }

  function bump(key) {
    keyGenerations.set(key, (keyGenerations.get(key) ?? 0) + 1);
  }

  function ageOf(entry) {
    return Math.max(0, now() - entry.at);
  }

  function hit(key, entry, generation) {
    hits += 1;
    return {
      value: entry.value,
      at: entry.at,
      age: ageOf(entry),
      stale: false,
      generation,
      cached: true,
    };
  }

  /**
   * @param {string} key
   * @param {() => Promise<any>} load
   * @param {{ force?: boolean, generation?: number }} [opts]
   */
  async function get(key, load, opts = {}) {
    if (typeof load !== 'function') throw new TypeError('status-cache load must be a function');
    const cacheKey = String(key);
    const force = opts.force === true;

    if (!enabled) {
      const value = await load();
      return {
        value,
        at: now(),
        age: 0,
        stale: false,
        generation: generationOf(cacheKey),
        cached: false,
      };
    }

    const entry = entries.get(cacheKey);
    if (!force && entry !== undefined && ageOf(entry) <= ttlMs) {
      return hit(cacheKey, entry, generationOf(cacheKey));
    }

    if (!force) {
      const joined = inFlight.get(cacheKey);
      if (joined !== undefined) {
        inflightJoins += 1;
        return joined.promise;
      }
    }

    const generation =
      Number.isFinite(opts.generation) && opts.generation >= 0
        ? opts.generation
        : generationOf(cacheKey);
    misses += 1;
    loads += 1;

    const promise = (async () => {
      try {
        const value = await load();
        const at = now();
        const current = generationOf(cacheKey) === generation;
        if (current) entries.set(cacheKey, { value, at });
        return {
          value,
          at,
          age: 0,
          stale: false,
          generation,
          cached: false,
          ...(current ? {} : { superseded: true }),
        };
      } catch (error) {
        const fallback = entries.get(cacheKey);
        if (fallback !== undefined && ageOf(fallback) <= staleOnErrorMs) {
          staleHits += 1;
          return {
            value: fallback.value,
            at: fallback.at,
            age: ageOf(fallback),
            stale: true,
            generation,
            cached: true,
            error,
          };
        }
        throw error;
      } finally {
        const currentFlight = inFlight.get(cacheKey);
        if (currentFlight?.promise === promise) inFlight.delete(cacheKey);
      }
    })();

    inFlight.set(cacheKey, { promise, generation });
    try {
      return await promise;
    } finally {
      const currentFlight = inFlight.get(cacheKey);
      if (currentFlight?.promise === promise) inFlight.delete(cacheKey);
    }
  }

  function invalidate(key, reason = 'unspecified') {
    if (typeof key !== 'string' || key === '') {
      clear();
      return { key: '', reason, generation: epoch };
    }
    bump(key);
    entries.delete(key);
    inFlight.delete(key);
    return { key, reason, generation: generationOf(key) };
  }

  function clear() {
    epoch += 1;
    entries.clear();
    inFlight.clear();
  }

  function stats() {
    return {
      enabled,
      size: entries.size,
      keys: [...entries.keys()],
      inFlight: inFlight.size,
      hits,
      misses,
      stale: staleHits,
      loads,
      inflightJoins,
      ttlMs,
      staleOnErrorMs,
    };
  }

  return { get, invalidate, clear, stats };
}

function finiteNonNegative(value, fallback) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
    ? value
    : fallback;
}
