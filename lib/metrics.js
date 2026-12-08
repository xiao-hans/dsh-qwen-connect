/**
 * 进程内请求指标窗口。
 *
 * 只做两件事：滑动窗口聚合 + 分位计算。没有计时器、没有轮转、不落盘——
 * 状态查询（T3 的 `/status`）随时调用 `snapshot()` 即可。
 *
 * 红线 4（绝不编造数字）：样本不足就不给分位，宁可返回 null 也不拿 1~2 个
 * 样本算出「p90」；失败请求必须计入 `count`，否则成功率会被成功请求稀释。
 */

export const DEFAULT_WINDOW = 128;
/** 分位计算的最小样本数：少于 3 个样本时分位没有统计意义，返回 null。 */
export const MIN_PERCENTILE_SAMPLES = 3;

function toFiniteMs(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;
}

function toText(value) {
  return typeof value === 'string' && value !== '' ? value : null;
}

/** 最近秩法取分位；调用方保证 values 已升序。 */
function percentile(sorted, p) {
  if (sorted.length < MIN_PERCENTILE_SAMPLES) return null;
  const rank = Math.ceil((p / 100) * sorted.length);
  const index = Math.min(sorted.length - 1, Math.max(0, rank - 1));
  return Math.round(sorted[index]);
}

function distribution(values) {
  const sorted = values.filter((value) => typeof value === 'number' && Number.isFinite(value)).sort((a, b) => a - b);
  return {
    p50: percentile(sorted, 50),
    p90: percentile(sorted, 90),
    count: sorted.length,
  };
}

/** 只保留白名单里的标量，避免把整包上游对象塞进状态快照。 */
function pick(entry, keys) {
  if (entry === null || typeof entry !== 'object') return null;
  const out = {};
  for (const key of keys) {
    const value = entry[key];
    if (value === undefined) continue;
    if (value !== null && typeof value === 'object') continue;
    out[key] = typeof value === 'number' && !Number.isFinite(value) ? null : value;
  }
  return Object.keys(out).length > 0 ? out : null;
}

/**
 * @param {object} [options]
 * @param {number} [options.size] 请求窗口容量
 * @param {() => number} [options.now] 时钟注入（测试用）
 */
export function createMetrics(options = {}) {
  const windowSize = Number.isInteger(options.size) && options.size > 0 ? options.size : DEFAULT_WINDOW;
  const now = typeof options.now === 'function' ? options.now : () => Date.now();

  /** 已结束的请求，按完成顺序排列。 */
  const chats = [];
  /** stage -> { count, lastMs, samples } */
  const stages = new Map();
  let credential = null;
  let catalog = null;
  let sse = null;

  /**
   * 记录一次已结束的对话请求。失败、超时、abort、空回答、纯思考都必须调用，
   * 否则成功率只统计了活下来的请求。
   */
  function recordChat(entry = {}) {
    const ok = entry.ok === true;
    const record = {
      ok,
      code: toText(entry.code) ?? (ok ? 'OK' : 'ERROR'),
      stage: toText(entry.stage),
      at: now(),
      ttftMs: toFiniteMs(entry.ttftMs),
      firstContentMs: toFiniteMs(entry.firstContentMs),
      totalMs: toFiniteMs(entry.totalMs),
      outputChars: toFiniteMs(entry.outputChars),
    };
    chats.push(record);
    if (chats.length > windowSize) chats.splice(0, chats.length - windowSize);
  }

  /** 阶段耗时（credential / sign / header / first-content / stream）。 */
  function recordStage(stage, ms) {
    const name = toText(stage);
    const duration = toFiniteMs(ms);
    if (name === null || duration === null) return;
    const current = stages.get(name) ?? { count: 0, lastMs: null, samples: [] };
    current.count += 1;
    current.lastMs = duration;
    current.samples.push(duration);
    if (current.samples.length > windowSize) current.samples.splice(0, current.samples.length - windowSize);
    stages.set(name, current);
  }

  function recordCredential(entry) {
    credential = pick(entry, ['mode', 'source', 'lastMs', 'cacheHit']);
  }

  function recordCatalog(entry) {
    catalog = pick(entry, ['source', 'stale', 'count', 'fetchedAt', 'nextRefreshInMs']);
  }

  function recordSse(entry) {
    sse = pick(entry, ['droppedFrames', 'parseErrors']);
  }

  function chatSnapshot() {
    const count = chats.length;
    const ok = chats.filter((chat) => chat.ok).length;
    const last = count === 0 ? null : chats[count - 1];
    let lastError = null;
    for (let index = count - 1; index >= 0; index -= 1) {
      if (!chats[index].ok) {
        lastError = chats[index];
        break;
      }
    }
    return {
      window: windowSize,
      count,
      ok,
      err: count - ok,
      successRate: count === 0 ? null : ok / count,
      ttft: distribution(chats.map((chat) => chat.ttftMs)),
      total: distribution(chats.map((chat) => chat.totalMs)),
      stage: last?.stage ?? null,
      lastError:
        lastError === null ? null : { code: lastError.code, stage: lastError.stage, at: lastError.at },
      last: last === null ? null : { ok: last.ok, code: last.code, at: last.at },
    };
  }

  function stagesSnapshot() {
    const out = {};
    for (const [name, stage] of stages) {
      out[name] = {
        count: stage.count,
        lastMs: stage.lastMs === null ? null : Math.round(stage.lastMs),
        p50: percentile([...stage.samples].sort((a, b) => a - b), 50),
        p90: percentile([...stage.samples].sort((a, b) => a - b), 90),
      };
    }
    return out;
  }

  function snapshot() {
    return {
      chat: chatSnapshot(),
      stages: stagesSnapshot(),
      credential,
      catalog,
      sse,
    };
  }

  return {
    recordChat,
    recordStage,
    recordCredential,
    recordCatalog,
    recordSse,
    snapshot,
  };
}
