/**
 * 异步环形诊断日志汇。
 *
 * 诊断日志是可观测性的辅助手段，绝不能反过来拖慢或拖垮请求链路，所以：
 * - 写侧永不抛：任何 IO 失败都只计入 `dropped`，调用方（`trace()`）无需 try/catch。
 * - 内存环固定 256 条，是「必不丢」的那一半；轮转只影响磁盘文件。
 * - 磁盘写入走队列 + 定时批量 flush，单次 `write()` 不做任何同步 IO。
 * - 写侧字段白名单 + 脱敏，读侧（`snapshot()`）再白名单一次，防止 URL/token/JWT 落盘或进快照。
 *
 * 约束（AGENTS.md §2）：零依赖、纯 ESM、不碰凭证。本文件里的同步 FS 只出现在
 * `dispose()`/`exit` 的最终兜底刷盘与 `writeLegacyTrace()`，正常请求路径无同步 IO。
 */
import fs from 'node:fs';
import { promises as fsp } from 'node:fs';

export const DEFAULT_MAX_BYTES = 2 * 1024 * 1024;
export const DEFAULT_RING_SIZE = 256;
export const DEFAULT_FLUSH_MS = 200;
export const DEFAULT_MAX_QUEUE = 512;
export const MAX_STRING_LENGTH = 200;
export const MAX_ARRAY_LENGTH = 8;

/** 写侧允许落盘的字段。不在表里的键一律丢弃，杜绝上游对象整包透传。 */
const WRITABLE_KEYS = new Set([
  'requestId',
  'method',
  'url',
  'reason',
  'status',
  'ms',
  'message',
  'stage',
  'ended',
  'model',
  'upstreamSessionId',
  'contentType',
  'error',
  'thinkingChars',
  'deadlineMs',
  'watchdogDelayMs',
  'responseId',
  'lastChunkAt',
  'idleMs',
  'upstreamChunks',
  'upstreamBytes',
  'outputChars',
  'toolCallsEmitted',
  'usageSeen',
  'eventLoopDelayMs',
  'bytes',
  'clientGone',
  'errored',
  'finished',
  'idleFired',
  'abortReason',
  'ok',
  'code',
  'count',
]);

/** 允许以「名称 → 字符串」小字典形式出现（键值逐个脱敏并截断）的键。 */
const WRITABLE_ARRAY_KEYS = new Set(['upstreamRequestIds']);

/**
 * 允许作为「固定数值子键对象」落盘的键：只保留列出的子键且必须是有限数字，
 * 其余子键丢弃。这样 `eventLoopDelayMs` 这类固定诊断结构能落盘，
 * 而任意对象（上游响应体、headers 包）仍然进不来。
 */
const WRITABLE_OBJECT_KEYS = new Map([
  ['eventLoopDelayMs', new Set(['resolutionMs', 'max', 'p99'])],
]);

/** 读侧（`snapshot()`）只外露这些键：即便未来写侧白名单被放宽，内存环也不会带出自由文本。 */
const READABLE_KEYS = ['code', 'stage', 'ms', 'ok', 'count'];

const REDACTIONS = [
  // JWT（header.payload.signature）与裸 base64url 段
  [/eyJ[A-Za-z0-9_-]{4,}(?:\.[A-Za-z0-9_-]+){0,2}/g, '[redacted]'],
  // Bearer 令牌
  [/\bBearer\s+[A-Za-z0-9._~+/=-]{4,}/gi, 'Bearer [redacted]'],
  // 上游签名令牌（COSY.<...>）
  [/\bCOSY\.[A-Za-z0-9._-]{8,}/g, 'COSY.[redacted]'],
  // key=value / key: value 形式的敏感参数（URL query、header、JSON 片段）
  [
    /\b(access_token|refresh_token|id_token|token|api[_-]?key|apikey|authorization|secret|cookie|password)\b(\s*[=:]\s*)("?)([^\s",;&}]+)/gi,
    (_match, key, sep, quote) => `${key}${sep}${quote}[redacted]`,
  ],
];

/** 对单条字符串做脱敏 + 截断。截断放在脱敏之后，避免把令牌切断成「看起来安全」的半截。 */
export function sanitizeText(input) {
  let text = String(input);
  for (const [pattern, replacement] of REDACTIONS) {
    text = text.replace(pattern, replacement);
  }
  if (text.length > MAX_STRING_LENGTH) text = `${text.slice(0, MAX_STRING_LENGTH)}…`;
  return text;
}

function sanitizeArray(values) {
  const out = [];
  for (const value of values) {
    if (value === null || value === undefined) continue;
    if (typeof value === 'object') continue;
    out.push(sanitizeText(value));
    if (out.length >= MAX_ARRAY_LENGTH) break;
  }
  return out;
}

/** 名称 → 值的诊断字典：键值都按字符串净化，条目数受限。 */
function sanitizeRecord(values) {
  const out = {};
  let kept = 0;
  for (const [key, value] of Object.entries(values)) {
    if (value === null || value === undefined || typeof value === 'object') continue;
    out[sanitizeText(key)] = sanitizeText(value);
    kept += 1;
    if (kept >= MAX_ARRAY_LENGTH) break;
  }
  return out;
}

/** 固定结构对象：只留白名单子键里的有限数字。 */
function sanitizeObject(value, allowedKeys) {
  if (value === null) return null;
  if (typeof value !== 'object' || Array.isArray(value)) return undefined;
  const out = {};
  let kept = false;
  for (const [key, raw] of Object.entries(value)) {
    if (!allowedKeys.has(key)) continue;
    if (typeof raw === 'number' && Number.isFinite(raw)) {
      out[key] = raw;
      kept = true;
    }
  }
  return kept ? out : undefined;
}

/** 单值净化：只留标量；未知类型返回 undefined 表示「丢弃」。 */
function sanitizeValue(value) {
  if (value === null) return null;
  switch (typeof value) {
    case 'string':
      return sanitizeText(value);
    case 'number':
      return Number.isFinite(value) ? value : null;
    case 'boolean':
      return value;
    case 'undefined':
      return null;
    default:
      return undefined;
  }
}

/**
 * 构造一条待落盘记录：基础字段 + 白名单字段。
 * 导出仅为测试可断言「未知键确实被丢掉」，外部调用方应走 `createTraceSink().write()`。
 */
export function buildTraceRecord(event, data = {}) {
  const record = {
    t: new Date().toISOString(),
    source: 'dsh-qwen-connect',
    pid: process.pid,
    event: sanitizeText(event),
  };
  if (data === null || typeof data !== 'object') return record;
  for (const [key, value] of Object.entries(data)) {
    if (value === undefined) continue;
    if (WRITABLE_ARRAY_KEYS.has(key)) {
      if (Array.isArray(value)) {
        const array = sanitizeArray(value);
        if (array.length > 0) record[key] = array;
      } else if (value !== null && typeof value === 'object') {
        const dict = sanitizeRecord(value);
        if (Object.keys(dict).length > 0) record[key] = dict;
      }
      continue;
    }
    const objectKeys = WRITABLE_OBJECT_KEYS.get(key);
    if (objectKeys !== undefined) {
      const object = sanitizeObject(value, objectKeys);
      if (object !== undefined) record[key] = object;
      continue;
    }
    if (!WRITABLE_KEYS.has(key)) continue;
    const sanitized = sanitizeValue(value);
    if (sanitized !== undefined) record[key] = sanitized;
  }
  return record;
}

/** 内存环/快照用的精简投影。 */
function toReadable(record) {
  const readable = { t: record.t, event: record.event };
  for (const key of READABLE_KEYS) {
    if (record[key] !== undefined) readable[key] = record[key];
  }
  return readable;
}

function positiveInt(value, fallback) {
  return Number.isInteger(value) && value > 0 ? value : fallback;
}

/**
 * @param {object} [options]
 * @param {string} options.path 日志文件绝对路径
 * @param {number} [options.maxBytes] 单文件字节上限，超出轮转
 * @param {number} [options.keep] 保留的历史份数（`path.1` … `path.N`）
 * @param {number} [options.ringSize] 内存环容量
 * @param {number} [options.flushMs] 批量 flush 间隔
 * @param {number} [options.maxQueue] 待写队列上限，超出计 `dropped`
 * @param {{setTimeout:Function, clearTimeout:Function}} [options.scheduler] 可注入调度器（测试用）
 */
export function createTraceSink(options = {}) {
  const filePath = typeof options.path === 'string' ? options.path : '';
  const maxBytes = positiveInt(options.maxBytes, DEFAULT_MAX_BYTES);
  const keep = Number.isInteger(options.keep) && options.keep >= 0 ? options.keep : 1;
  const ringSize = positiveInt(options.ringSize, DEFAULT_RING_SIZE);
  const flushMs = Number.isInteger(options.flushMs) && options.flushMs >= 0 ? options.flushMs : DEFAULT_FLUSH_MS;
  const maxQueue = positiveInt(options.maxQueue, DEFAULT_MAX_QUEUE);
  const scheduler = options.scheduler ?? {
    setTimeout: (fn, ms) => setTimeout(fn, ms),
    clearTimeout: (id) => clearTimeout(id),
  };

  /** 内存环：写入即入环，不受轮转、队列丢弃、IO 失败影响。 */
  const ring = [];
  const queue = [];
  let dropped = 0;
  let written = 0;
  let rotations = 0;
  let disposed = false;
  let bytesOnDisk = 0;
  let sizeKnown = false;
  let flushTimer = null;
  let flushing = null;

  async function ensureSizeKnown() {
    if (sizeKnown) return;
    sizeKnown = true;
    try {
      const stat = await fsp.stat(filePath);
      bytesOnDisk = stat.size;
    } catch {
      bytesOnDisk = 0;
    }
  }

  async function rotate() {
    if (filePath === '') return;
    try {
      if (keep > 0) {
        for (let index = keep; index > 1; index -= 1) {
          try {
            await fsp.rename(`${filePath}.${index - 1}`, `${filePath}.${index}`);
          } catch {
            /* 该份不存在，跳过 */
          }
        }
        try {
          await fsp.unlink(`${filePath}.1`);
        } catch {
          /* 首份还不存在 */
        }
        try {
          await fsp.rename(filePath, `${filePath}.1`);
        } catch {
          /* 源文件不存在（首次写入），无需轮转 */
        }
      } else {
        await fsp.writeFile(filePath, '', 'utf8');
      }
      rotations += 1;
    } catch {
      /* 轮转失败不影响主流程，下一次仍会在超限时重试 */
    }
    bytesOnDisk = 0;
  }

  async function drain() {
    if (filePath === '') {
      dropped += queue.length;
      queue.length = 0;
      return;
    }
    await ensureSizeKnown();
    while (queue.length > 0 && !disposed) {
      let batch = '';
      let batchBytes = 0;
      let batchLines = 0;
      while (queue.length > 0) {
        const line = queue[0];
        const lineBytes = Buffer.byteLength(line, 'utf8');
        if (bytesOnDisk + batchBytes + lineBytes > maxBytes && (batchBytes > 0 || bytesOnDisk > 0)) break;
        batch += line;
        batchBytes += lineBytes;
        batchLines += 1;
        queue.shift();
      }
      if (batchBytes === 0) {
        await rotate();
        continue;
      }
      try {
        await fsp.appendFile(filePath, batch, 'utf8');
        bytesOnDisk += batchBytes;
        written += batchLines;
      } catch {
        dropped += queue.length + batchLines;
        queue.length = 0;
        return;
      }
    }
  }

  function clearFlushTimer() {
    if (flushTimer === null) return;
    try {
      scheduler.clearTimeout(flushTimer);
    } catch {
      /* 调度器异常不应影响调用方 */
    }
    flushTimer = null;
  }

  function scheduleFlush() {
    if (disposed || flushTimer !== null || filePath === '') return;
    try {
      flushTimer = scheduler.setTimeout(() => {
        flushTimer = null;
        void flush();
      }, flushMs);
    } catch {
      flushTimer = null;
    }
  }

  async function flush() {
    clearFlushTimer();
    if (flushing !== null) await flushing;
    if (queue.length === 0) return;
    flushing = drain()
      .catch(() => {
        dropped += queue.length;
        queue.length = 0;
      })
      .finally(() => {
        flushing = null;
      });
    await flushing;
    if (queue.length > 0) return flush();
  }

  /** 进程退出/卸载时的最终兜底：同步把队列刷掉，尽力而为。 */
  function flushSync() {
    if (queue.length === 0 || filePath === '') return;
    const lines = queue.splice(0, queue.length);
    const chunk = lines.join('');
    try {
      let size = 0;
      try {
        size = fs.statSync(filePath).size;
      } catch {
        size = 0;
      }
      const chunkBytes = Buffer.byteLength(chunk, 'utf8');
      if (size > 0 && size + chunkBytes > maxBytes) {
        fs.writeFileSync(filePath, '', 'utf8');
        size = 0;
      }
      fs.appendFileSync(filePath, chunk, 'utf8');
      bytesOnDisk = size + chunkBytes;
      written += lines.length;
    } catch {
      dropped += lines.length;
    }
  }

  function onExit() {
    flushSync();
  }

  try {
    process.once('exit', onExit);
  } catch {
    /* 极端环境下注册失败，退化为纯内存环 */
  }

  function write(event, data = {}) {
    if (typeof event !== 'string' || event === '') return;
    let record;
    try {
      record = buildTraceRecord(event, data);
    } catch {
      return;
    }
    ring.push(toReadable(record));
    if (ring.length > ringSize) ring.splice(0, ring.length - ringSize);
    if (disposed) return;
    if (queue.length >= maxQueue) {
      dropped += 1;
      return;
    }
    try {
      queue.push(`${JSON.stringify(record)}\n`);
    } catch {
      dropped += 1;
      return;
    }
    scheduleFlush();
  }

  function snapshot() {
    return { events: ring.map((event) => ({ ...event })), dropped };
  }

  function stats() {
    return {
      written,
      dropped,
      queued: queue.length,
      ring: ring.length,
      bytes: bytesOnDisk,
      rotations,
      disposed,
    };
  }

  function dispose() {
    if (disposed) return;
    disposed = true;
    clearFlushTimer();
    try {
      process.removeListener('exit', onExit);
    } catch {
      /* 移除失败不影响后续流程 */
    }
    flushSync();
  }

  return { write, snapshot, flush, dispose, stats };
}

/**
 * 回滚通路：`QWEN_CONNECT_TRACE_MODE=legacy` 时恢复旧的同步写日志语义
 * （立即落盘、超限截断），保留一版供线上回退，后续版本删除。
 * 脱敏与白名单照旧，回滚不牺牲红线 3。
 */
export function writeLegacyTrace(filePath, event, data = {}, maxBytes = DEFAULT_MAX_BYTES) {
  if (typeof event !== 'string' || event === '') return;
  const limit = positiveInt(maxBytes, DEFAULT_MAX_BYTES);
  try {
    const record = buildTraceRecord(event, data);
    let size = 0;
    try {
      size = fs.statSync(filePath).size;
    } catch {
      size = 0;
    }
    const line = `${JSON.stringify(record)}\n`;
    if (size > 0 && size + Buffer.byteLength(line, 'utf8') > limit) {
      fs.writeFileSync(filePath, '', 'utf8');
    }
    fs.appendFileSync(filePath, line, 'utf8');
  } catch {
    /* 诊断日志永不抛 */
  }
}
