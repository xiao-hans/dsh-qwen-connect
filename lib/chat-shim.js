/**
 * 环回聊天 shim：本插件唯一的「聊天数据面」。
 *
 * ── 为什么需要它 ────────────────────────────────────────────────────
 * pi-ai 的 `openAICompletionsApi` 只会说标准 OpenAI 协议
 * （`POST {baseUrl}/chat/completions`、`Authorization: Bearer <apiKey>`）。
 * 而 QwenWork 上游要的是：WASM 签名的 `Authorization: Bearer COSY.<...>`、
 * 被加密的 body、以及它自己那套双层信封 SSE。
 *
 * shim 夹在两者之间，把差异全部吸收掉：
 *
 *     pi-ai ──OpenAI 请求──▶ shim ──签名+加密──▶ gateway.qwenwork.cn
 *          ◀──OpenAI SSE──      ◀──双层信封 SSE──
 *
 * ── 安全边界（不可退让）─────────────────────────────────────────────
 *  1. **只接受环回请求**（Host/Origin 校验，见 ./loopback.js），挡 DNS-rebinding。
 *  2. **绝不下发凭据**：响应体里只有模型输出；上游签名头不回传。
 *  3. 监听地址固定 `127.0.0.1`，端口由系统分配（不对外暴露）。
 *  4. 日志不含 token / key；上游错误经脱敏后才回传。
 *
 * @module dsh-qwen-connect/chat-shim
 */

import http from 'node:http';
import crypto from 'node:crypto';
import { monitorEventLoopDelay, performance } from 'node:perf_hooks';

import { loopbackRequest } from './loopback.js';
import { safeMessage } from './web-status.js';
import {
  SseParser,
  parseQwenWorkFrame,
  parseRawUsage,
  encodeOpenAiChunk,
  SSE_DONE,
} from './sse.js';
import { buildInferBody, createSignerSession } from './signer-session.js';
import { resolveGatewayEndpoint, relaxTlsForVpc } from './endpoint.js';
import { findModelInfo, normalizeModelKey } from './models.js';
import { recordSample } from './perf.js';
import { createMetrics } from './metrics.js';
import { trace as appendTrace, flushTrace } from './trace.js';
import * as credentialSeam from './credentials-seam.js';
import {
  classifyUpstreamFailure,
  parseRetryAfterHeader,
  unwrapEnvelopedError,
} from './upstream-errors.js';
import { createRequestPacer } from './pacing.js';

/** shim 对外暴露的 OpenAI 兼容路径。 */
export const CHAT_COMPLETIONS_PATH = '/v1/chat/completions';

/** 默认的上游流空闲上限（毫秒）。 */
export const DEFAULT_IDLE_TIMEOUT_MS = 300_000;

/** 默认的入站请求体上限（24 MiB，匹配 12 MiB 图片预算及 base64 膨胀）。 */
export const DEFAULT_MAX_BODY_BYTES = 24 * 1024 * 1024;

/**
 * WHATWG Fetch 禁止端口集合（BAD_PORTS）。
 * 环回 listen(0) 若恰好分配到其中端口，Node/Chromium fetch 会直接拒绝连接。
 */
export const WHATWG_BAD_PORTS = new Set([
  1, 7, 9, 11, 13, 15, 17, 19, 20, 21, 22, 23, 25, 37, 42, 43, 53, 69, 77, 79,
  87, 95, 101, 102, 103, 104, 109, 110, 111, 113, 115, 117, 119, 123, 135, 137,
  139, 143, 161, 179, 389, 427, 465, 512, 513, 514, 515, 526, 530, 531, 532,
  540, 548, 554, 556, 563, 587, 601, 636, 989, 990, 993, 995, 1719, 1720, 1723,
  2049, 3659, 4045, 4190, 5060, 5061, 6000, 6566, 6665, 6666, 6667, 6668, 6669,
  6697, 10080,
]);

const MAX_BAD_PORT_ATTEMPTS = 20;

/**
 * 上游 401/403 时让凭证缓存失效：优先用注入依赖（测试/宿主），否则走接缝
 * 的 `invalidateCredential`。任何异常都不得影响请求本身的错误语义。
 *
 * @param {any} deps
 * @param {string} reason
 * @returns {boolean} 是否真的调用了失效入口
 */
function invalidateUpstreamCredential(deps, reason) {
  const invalidate =
    typeof deps?.invalidateCredential === 'function'
      ? deps.invalidateCredential
      : credentialSeam.invalidateCredential;
  if (typeof invalidate !== 'function') return false;
  try {
    const result = invalidate(reason);
    if (result !== null && typeof result === 'object' && typeof result.catch === 'function') {
      result.catch(() => {});
    }
    return true;
  } catch {
    return false;
  }
}

/**
 * 「已拿到 200 但一直无正文」的放弃上限（毫秒）。
 *
 * trace 实测发现的真实故障模式（见 analyze-slow-detail 的输出）：
 *   upstream-headers 200 到得很快（2-10s），**之后**上游长时间静默——
 *   不发 reasoning、不发 content，连接挂着直到 DSH 侧放弃。
 *   典型样本：4112ms 拿到 200 → 177 秒零字节 → 结束（chars=0）。
 *
 * 这是上游「接了单但还没排到」的排队态。此时正确的做法是**尽早放弃**、
 * 让 DSH 的重试层换一个时间片再来——DSH 的指数退避（0.5/1/2/4/8s）
 * 正适合这种场景。挂在原地等 300 秒只是把失败拉长。
 *
 * 90 秒的依据：正常长思考的**首帧**（reasoning）实测都在 10 秒内到达
 * （见 probe-long-think-gap）；排队最坏也就几十秒。90 秒足够宽容，
 * 又能在「排不上的队列」里及时止损。
 */
export const FIRST_CONTENT_TIMEOUT_MS = 90_000;

/**
 * 可重试的上游状态码。
 *
 * 只重试「限流 / 网关瞬时故障」，不重试语义错误（400/401/403 重试也不会变好）。
 */
export const RETRYABLE_STATUS = Object.freeze([408, 409, 425, 429, 500, 502, 503, 504]);

/** 上游请求的最大尝试次数（含首次）。 */
export const UPSTREAM_MAX_ATTEMPTS = 3;

/** 重试的基础退避毫秒数（第 n 次重试等待 n × 该值）。 */
export const UPSTREAM_RETRY_BASE_DELAY_MS = 400;

/** 判断某状态码是否值得重试。 */
export function isRetryableStatus(status) {
  return RETRYABLE_STATUS.includes(status);
}

/**
 * 上游「响应头」到达的等待上限（毫秒）。
 *
 * 为什么需要它：`fetch()` 会等到**响应头**到达才 resolve。若上游接受了连接
 * 却一直不响应，这个 await 永不返回——此时流内看门狗（`armIdle`）根本还没
 * 启动，客户端就会**无限等待**（界面一直转圈，不是报错，最难排查）。
 *
 * 为什么是 180 秒（曾为 60 秒，引发「长思考必超时」）：
 *   长思考请求（数学证明 / 逻辑题）在**响应头阶段**就要排队等上游调度，
 *   实测平峰 2–5 秒、高峰可远超 60 秒。60 秒的阈值会在高峰期把这些
 *   「慢但能成」的请求掐死在 502，随后 DSH 以 0.5/1/2/4/8s 的退避重试
 *   5 次，每次都可能再次撞上同一堵墙——用户看到的就是「长思考必超时」，
 *   而短请求（响应头快）完全正常。放宽到 180 秒后，高峰期的长思考
 *   请求能等到真正的响应头；真正的上游宕机仍会在 3 分钟内明确失败。
 *
 * 该值只覆盖「拿到响应头之前」，不限制后续流式读取（那由 `getIdleTimeoutMs`
 * 的流内看门狗负责）。
 *
 * ⚠️ 实现约束（2026-10-28 事故）：**必须用可清除的 AbortController，不得用
 * AbortSignal.timeout**。AbortSignal.timeout 一旦绑进 fetch 的 signal，undici
 * 会把它维持到**整个响应生命周期结束（含 body 流）**，而不是拿到头就解除——
 * 长思考请求（thinking 流 >180s）会在第 180 秒被掐死，抛
 * "The operation was aborted due to timeout"，且下游（DSH/pi）重试后每次都
 * 挂在同一秒。响应头到手后必须 clearTimeout，此后流只受 upstreamAbort
 * （idle 看门狗 / 客户端断开）控制。
 */
export const UPSTREAM_HEADER_TIMEOUT_MS = 180_000;

/**
 * 上游排队（10605）状态机的常量。
 *
 * 10605 / `isQueued` 的含义是「队列满了，稍后重发」，不是失败：凭证有效、
 * 请求也没写错，干等或盲目重试都只会把队列位置弄丢。全部参数可经 `deps.queue`
 * 注入覆盖——测试用短周期值驱动状态机，不真实等 4 分钟。
 */
export const QUEUE = Object.freeze({
  /** GET 队列状态查询端点（query：requestSetId / modelKey / queueType）。 */
  statusPath: '/algo/api/v2/service/ask/queue/status',
  /** POST 归还排队租约端点。 */
  finishPath: '/algo/api/v2/service/ask/finish',
  /** 流式等待期向客户端写 SSE 注释帧（`: keep-alive`）的间隔。 */
  beatMs: 10_000,
  /** 一次请求愿意花在「等队列放行」上的总预算。 */
  budgetMs: 240_000,
  /** 最多「等满一轮放行再重发」的次数。 */
  recoveries: 10,
  /** 状态接口连续失败/不可解析的次数上限。 */
  failures: 3,
  /** 轮询退避的下限与上限。 */
  backoffMinMs: 500,
  backoffMaxMs: 30_000,
  /** 单次状态查询的超时。 */
  askTimeoutMs: 30_000,
  /** 归还租约请求的超时。 */
  finishTimeoutMs: 3_000,
  /** 放弃排队时建议客户端的重试间隔（上游没给 retryAfterSeconds 时）。 */
  retryAfterMs: 30_000,
});

/** 流式响应头：排队保活提前发头与正式流式段共用同一份。 */
const SSE_RESPONSE_HEADERS = Object.freeze({
  'Content-Type': 'text/event-stream; charset=utf-8',
  'Cache-Control': 'no-store',
  Connection: 'keep-alive',
  // 明确禁止缓冲，保证真流式
  'X-Accel-Buffering': 'no',
});

/**
 * 有界读取响应体文本：防止非 2xx 错误体或队列状态响应过大/挂起拖垮内存。
 * 永不抛。
 *
 * @param {Response | any} response
 * @param {{ maxBytes?: number, timeoutMs?: number }} [options]
 * @returns {Promise<string>}
 */
export async function readBoundedText(
  response,
  { maxBytes = 64 * 1024, timeoutMs = 15_000 } = {},
) {
  if (response === null || response === undefined) return '';
  const limit = Number.isFinite(maxBytes) && maxBytes > 0 ? Math.trunc(maxBytes) : 64 * 1024;
  const deadlineMs = Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : 15_000;

  const body = response.body;
  if (body === null || body === undefined || typeof body.getReader !== 'function') {
    if (typeof response.text !== 'function') return '';
    let timer = null;
    try {
      const text = await Promise.race([
        Promise.resolve(response.text()).catch(() => ''),
        new Promise((resolve) => {
          timer = setTimeout(() => resolve(''), deadlineMs);
          timer.unref?.();
        }),
      ]);
      if (typeof text !== 'string' || text === '') return '';
      const buf = Buffer.from(text, 'utf8');
      return buf.byteLength <= limit ? text : buf.subarray(0, limit).toString('utf8');
    } catch {
      return '';
    } finally {
      if (timer !== null) clearTimeout(timer);
    }
  }

  let reader;
  try {
    reader = body.getReader();
  } catch {
    return '';
  }

  const chunks = [];
  let totalBytes = 0;
  let timedOut = false;
  let timer = null;
  const timeoutPromise = new Promise((_, reject) => {
    timer = setTimeout(() => {
      timedOut = true;
      try {
        reader.cancel().catch(() => {});
      } catch {
        /* ignore */
      }
      reject(new Error('readBoundedText timeout'));
    }, deadlineMs);
    timer.unref?.();
  });

  try {
    while (totalBytes < limit && !timedOut) {
      const pending = reader.read();
      pending.catch(() => {});
      const { value, done } = await Promise.race([pending, timeoutPromise]);
      if (done) break;
      if (value === undefined || value === null) continue;
      const bytes = value instanceof Uint8Array ? value : Buffer.from(value);
      if (bytes.byteLength === 0) continue;
      const remaining = limit - totalBytes;
      if (bytes.byteLength >= remaining) {
        chunks.push(bytes.subarray(0, remaining));
        totalBytes += remaining;
        await reader.cancel().catch(() => {});
        break;
      }
      chunks.push(bytes);
      totalBytes += bytes.byteLength;
    }
  } catch {
    /* 有界读取永不抛：超时或流错时尽量保留已读字节 */
  } finally {
    if (timer !== null) clearTimeout(timer);
    void timeoutPromise.catch(() => {});
    try {
      reader.releaseLock();
    } catch {
      /* ignore */
    }
  }

  if (chunks.length === 0) return '';
  try {
    return new TextDecoder('utf-8', { fatal: false }).decode(Buffer.concat(chunks));
  } catch {
    return '';
  }
}

/**
 * 向签名后的上游端点发起请求，对可重试状态码做有限次重试。
 *
 * ⚠️ 调用方必须保证这发生在「向客户端写任何 SSE 之前」——一旦响应开始，
 * 重试会造成串流。本函数只负责拿到一个可用的 Response。
 *
 * @param {{ signInferRequest: Function }} session 签名会话
 * @param {string} bodyJson 已构造好的请求体
 * @param {string} modelKey 模型键
 * @param {{ warn?: Function }} log 日志器
 * @param {{ headerTimeoutMs?: number, signal?: AbortSignal, fetchImpl?: Function, getFetch?: () => Function, requestId?: string }} [opts]
 *   `requestId` 与调用方 trace / 请求体 request_set_id 同值，
 *   每次重签重发都带同一个，上游侧可据此把这一单与我们的 trace 对上。
 * @returns {Promise<{ response: Response, text: string|null, failure?: any, verdict?: any, retryAfterMs?: number|null }>}
 *   `text` 是非 2xx 响应体（已读掉、算作判定材料）；2xx 时为 null，body 流未被触碰。
 */
async function fetchUpstreamWithRetry(session, bodyJson, modelKey, log, opts = {}) {
  const headerTimeoutMs = opts.headerTimeoutMs ?? UPSTREAM_HEADER_TIMEOUT_MS;
  const resolveFetch =
    typeof opts.getFetch === 'function'
      ? opts.getFetch
      : () => (typeof opts.fetchImpl === 'function' ? opts.fetchImpl : globalThis.fetch);
  // X-Request-Id：复用本请求已有的 requestId；缺省时内部生成，永不缺失。
  const requestId =
    typeof opts.requestId === 'string' && opts.requestId !== '' ? opts.requestId : crypto.randomUUID();
  let lastError = null;
  for (let attempt = 1; attempt <= UPSTREAM_MAX_ATTEMPTS; attempt++) {
    if (opts.signal?.aborted) {
      const reason = opts.signal.reason;
      if (reason instanceof Error) throw reason;
      throw Object.assign(new Error(String(reason ?? 'client disconnected')), { name: 'AbortError' });
    }
    // 每次尝试都重新签名：签名内含时间戳，重试时必须刷新，否则会被判过期。
    const signed = session.signInferRequest(bodyJson, { modelKey, modelSource: 'system' });
    let response;
    // ⚠️ 用**可清除**的 AbortController 而非 AbortSignal.timeout（见常量文档）：
    // 响应头到手立刻 clearTimeout，header 超时从此不再约束 body 流。
    const headerAbort = new AbortController();
    let headerTimer = null;
    try {
      // 响应头超时：上游不响应时明确失败，而不是让客户端无限等待。
      headerTimer = setTimeout(() => {
        headerAbort.abort(
          new DOMException('The operation was aborted due to timeout', 'TimeoutError'),
        );
      }, headerTimeoutMs);
      const signal =
        opts.signal === undefined
          ? headerAbort.signal
          : AbortSignal.any([opts.signal, headerAbort.signal]);
      // 签名头由 WASM 产出（不可改）；X-Request-Id 是客户端自述头，在我们的
      // 层叠加，与 `upstream.headers.get('x-request-id')` 的**响应**
      // 观测逻辑无关。先剔除签名头里可能已存在的同名键（大小写不敏感），
      // 避免同一头出现两个值。
      const headers = { ...signed.headers };
      for (const key of Object.keys(headers)) {
        if (key.toLowerCase() === 'x-request-id') delete headers[key];
      }
      headers['x-request-id'] = requestId;
      const doFetch = resolveFetch();
      response = await doFetch(signed.url, {
        method: 'POST',
        headers,
        body: signed.body,
        signal,
      });
    } catch (error) {
      lastError = error;
      // ⚠️ **超时类失败不得重试**（这是「长思考必超时」的另一半根因）：
      //
      // header 超时 = 180s。若重试，最坏 3×180s ≈ 9 分钟都耗在这一个请求上；
      // 且超时几乎总是「上游高峰排队」，等 0.4s 再打大概率还是超时——重试
      // 只是把同样的等待重复三遍。更糟的是 DSH 的重试层看到我们最终失败
      // 还会再来 5 轮（0.5/1/2/4/8s 退避），叠加成用户视角的"永远转圈"。
      //
      // 正确姿势：超时立即抛给上层，让 DSH 的重试层（带指数退避）统一处理；
      // 我们只对**明确可恢复**的状态码（429/503 等）做本层重试。
      const isTimeout = /timeout|aborted/i.test(safeMessage(error));
      if (attempt < UPSTREAM_MAX_ATTEMPTS && !isTimeout && !opts.signal?.aborted) {
        log.warn?.(
          `dsh-qwen-connect: upstream network error (attempt ${attempt}/${UPSTREAM_MAX_ATTEMPTS})`,
          safeMessage(error),
        );
        await delay(UPSTREAM_RETRY_BASE_DELAY_MS * attempt);
        continue;
      }
      throw error;
    } finally {
      // 无论成功/失败/抛错，header 计时器到此为止——成功路径上响应头已到手，
      // 之后的 body 流只受 opts.signal（idle 看门狗 / 客户端断开）约束。
      if (headerTimer !== null) clearTimeout(headerTimer);
    }

    if (response.ok) return { response, text: null, failure: null, verdict: null, retryAfterMs: null };

    // 非 2xx：有界读掉 body（释放连接并防大错误页/挂流），同时它就是判定材料。
    const text = await readBoundedText(response);
    const retryAfterMs = parseRetryAfterHeader(response.headers?.get?.('retry-after') ?? null);
    const failure = failureFromBody(text, response.status);
    const verdict = classifyUpstreamFailure(failure);

    // ⚠️ 排队（10605 / isQueued / serviceAvailable:false）**不计入重试预算**：
    // 这不是失败，而是「队列满了，等放行后重发」。在这里重试三次同一个
    // 503 只是把三次排队位置都丢掉，最终仍会把 503 当错误透传给客户端。
    // 判定材料原样上交，由调用方进入队列等待。
    if (verdict.semantic === 'queued') {
      return { response, text, failure, verdict, retryAfterMs };
    }
    // 不可重试语义（额度耗尽 / 上下文超限 / 内容审核 / 请求非法 / 鉴权失效）
    // 或带明确 Retry-After 的 429：立即停止 shim 内短重试，由节流器与上层退避接手。
    if (
      verdict.retryable === false ||
      verdict.quotaExhausted === true ||
      (response.status === 429 && retryAfterMs !== null) ||
      !isRetryableStatus(response.status)
    ) {
      return { response, text, failure, verdict, retryAfterMs };
    }

    // 可重试状态：退避后重试（body 已读，连接已释放）。
    if (attempt < UPSTREAM_MAX_ATTEMPTS && !opts.signal?.aborted) {
      log.warn?.(
        `dsh-qwen-connect: upstream ${response.status} (attempt ${attempt}/${UPSTREAM_MAX_ATTEMPTS}), retrying`,
      );
      await delay(UPSTREAM_RETRY_BASE_DELAY_MS * attempt);
      continue;
    }
    return { response, text, failure, verdict, retryAfterMs }; // 最后一次仍失败：交给调用方按原状态码处理
  }
  if (lastError !== null) throw lastError;
  /* c8 ignore next */
  throw new Error('upstream retry loop exited unexpectedly');
}

/** 等待若干毫秒。 */
function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// ---------------------------------------------------------------------------
// 排队（10605）状态机：纯函数 + IO 辅助
// ---------------------------------------------------------------------------
// 语义：10605 / isQueued 不是失败，而是「队列满了，稍后重发」。判定来自
// upstream-errors 的失败分类表；这里只负责「等放行」与「归还租约」。

/** 尽力把文本解析成 JSON 对象；任何失败都返回 null（永不抛）。 */
function tryParseObject(text) {
  if (typeof text !== 'string') return null;
  let trimmed = text.trim();
  // 容错：调用方可能直接传入整行 SSE（含 `data:` 前缀）。
  if (trimmed.startsWith('data:')) trimmed = trimmed.slice(5).trim();
  if (trimmed === '' || trimmed[0] !== '{') return null;
  try {
    const parsed = JSON.parse(trimmed);
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    return parsed;
  } catch {
    return null;
  }
}

/**
 * 在信封对象里宽度优先下钻 `data/result/message/body`（字符串化的 JSON 再
 * 剥一层），返回第一个满足谓词的对象；找不到返回 null。
 *
 * 为什么不用固定路径：上游同一含义的字段会出现在不同层级——HTTP 错误体是
 * `{code,message}`、SSE 信封是 `{statusCodeValue,body:"<json>"}`、队列状态是
 * `{data:{...}}` 或 `{result:{...}}`。节点数与深度都有上限，畸形结构拖不死。
 */
function findEnvelopeNode(root, accept) {
  const pending = [];
  if (root !== null && typeof root === 'object' && !Array.isArray(root)) pending.push(root);
  let visited = 0;
  while (pending.length > 0 && visited < 64) {
    const node = pending.shift();
    visited += 1;
    if (accept(node)) return node;
    for (const key of ['data', 'result', 'message', 'body']) {
      let value = node[key];
      if (typeof value === 'string') value = tryParseObject(value);
      if (value !== null && typeof value === 'object' && !Array.isArray(value)) pending.push(value);
    }
  }
  return null;
}

/** 从队列状态响应体提取判定字段；解析不出返回 null（永不抛）。 */
function queueStateOf(text) {
  const root = tryParseObject(text);
  if (root === null) return null;
  const node = findEnvelopeNode(
    root,
    (n) => n.isQueued !== undefined || n.serviceAvailable !== undefined,
  );
  if (node === null) return null;
  const retrySeconds = Number(node.retryAfterSeconds);
  const queueCount = Number(node.queueCount);
  return {
    isQueued: typeof node.isQueued === 'boolean' ? node.isQueued : undefined,
    serviceAvailable:
      typeof node.serviceAvailable === 'boolean' ? node.serviceAvailable : undefined,
    ...(typeof node.queueType === 'string' ? { queueType: node.queueType } : {}),
    ...(typeof node.modelKey === 'string' ? { modelKey: node.modelKey } : {}),
    retryAfterSeconds: Number.isFinite(retrySeconds) && retrySeconds > 0 ? retrySeconds : null,
    queueCount: Number.isFinite(queueCount) && queueCount >= 0 ? queueCount : null,
  };
}

/**
 * 队列是否已放行：`isQueued` 必须明确为 false，且 `serviceAvailable` 不是 false。
 * 缺字段一律**不算**放行——宁可多等一轮，也不要把排队请求当成功重发。
 */
function queueReady(state) {
  return state !== null && state.isQueued === false && state.serviceAvailable !== false;
}

/**
 * 从失败载体（HTTP 错误响应体，或 SSE 错误帧的原始信封）提取分类判据。
 *
 * 双层信封（403 的 message 里再包一层 10605）优先剥层；否则下钻找带
 * `code`/`isQueued`/`serviceAvailable` 的对象。永不抛。
 *
 * @param {string} text
 * @param {number|undefined} httpStatus
 */
function failureFromBody(text, httpStatus) {
  const raw = typeof text === 'string' ? text.trim() : '';
  const unwrapped = unwrapEnvelopedError(raw);
  if (unwrapped !== null) return { ...unwrapped, httpStatus };
  const root = tryParseObject(raw);
  const node =
    root === null
      ? null
      : findEnvelopeNode(
          root,
          (n) =>
            n.code !== undefined || n.isQueued !== undefined || n.serviceAvailable !== undefined,
        );
  if (node === null) return { bodyCode: undefined, message: raw, httpStatus };
  const retrySeconds = Number(node.retryAfterSeconds);
  return {
    bodyCode: node.code,
    message: typeof node.message === 'string' ? node.message : raw,
    ...(typeof node.isQueued === 'boolean' ? { isQueued: node.isQueued } : {}),
    ...(typeof node.serviceAvailable === 'boolean'
      ? { serviceAvailable: node.serviceAvailable }
      : {}),
    ...(typeof node.queueType === 'string' ? { queueType: node.queueType } : {}),
    retryAfterSeconds: Number.isFinite(retrySeconds) && retrySeconds > 0 ? retrySeconds : null,
    httpStatus,
  };
}

/** 建议客户端的重试间隔：上游 retryAfterSeconds > 分类表缺省 > 30s。 */
function retryAfterMsOf(failure, verdict) {
  const fromSeconds = Number(failure?.retryAfterSeconds);
  if (Number.isFinite(fromSeconds) && fromSeconds > 0) return fromSeconds * 1000;
  if (typeof verdict?.retryAfterMs === 'number' && Number.isFinite(verdict.retryAfterMs)) {
    return verdict.retryAfterMs;
  }
  return QUEUE.retryAfterMs;
}

/** 去掉签名头里的 Content-Type（GET 无请求体，带了反而可能被判不合法）。 */
function headersWithoutContentType(headers) {
  const out = {};
  for (const [key, value] of Object.entries(headers ?? {})) {
    if (key.toLowerCase() === 'content-type') continue;
    out[key] = value;
  }
  return out;
}

/**
 * 拉一次队列状态。**永不抛**：网络错误 / 签名失败返回 null（由调用方计数），
 * 非 200 原样上交状态码（404 表示队列已不认识该请求）。
 */
async function fetchQueueStatus({ session, hints, queue, signal, fetchImpl, getFetch }) {
  const params = new URLSearchParams({
    requestSetId: hints.requestSetId ?? '',
    modelKey: hints.modelKey ?? '',
  });
  if (typeof hints.queueType === 'string' && hints.queueType !== '') {
    params.set('queueType', hints.queueType);
  }
  const path = `${QUEUE.statusPath}?${params.toString()}`;
  let signed;
  try {
    if (typeof session?.signRequest !== 'function') return null;
    signed = session.signRequest({ path, method: 'GET', mode: 'auth' });
  } catch {
    return null;
  }
  const askAbort = new AbortController();
  const timer = setTimeout(() => askAbort.abort('queue status timeout'), queue.askTimeoutMs);
  try {
    const pollSignal =
      signal === undefined ? askAbort.signal : AbortSignal.any([signal, askAbort.signal]);
    const doFetch =
      typeof getFetch === 'function' ? getFetch() : (fetchImpl ?? globalThis.fetch);
    const response = await doFetch(signed.url, {
      method: 'GET',
      headers: headersWithoutContentType(signed.headers),
      signal: pollSignal,
    });
    if (response.status !== 200) return { status: response.status, text: '' };
    const text = await readBoundedText(response);
    return { status: 200, text };
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * 等待队列放行。**永不抛**；结果以 `{ ready, reason }` / `{ ready, state }` 表达。
 * reason：`budget`（总预算耗尽）｜`status-failed`（状态接口连续失败）｜
 *        `status-gone`（404：队列已不认识该请求）｜`aborted`（客户端断开）。
 *
 * 轮询间隔从 backoffMinMs 起指数增长、封顶 backoffMaxMs，且绝不越过放弃时刻。
 */
async function waitQueueTurn(opts) {
  const queue = { ...QUEUE, ...(opts.queue ?? {}) };
  const deadline = Date.now() + queue.budgetMs;
  let polls = 0;
  let failures = 0;
  for (;;) {
    if (opts.signal?.aborted === true) return { ready: false, reason: 'aborted' };
    const now = Date.now();
    if (now >= deadline) return { ready: false, reason: 'budget' };
    const grown = queue.backoffMinMs * 2 ** Math.min(polls, 16);
    const waitMs = Math.min(
      Math.max(grown, queue.backoffMinMs),
      queue.backoffMaxMs,
      deadline - now,
    );
    polls += 1;
    await delay(waitMs);
    if (opts.signal?.aborted === true) return { ready: false, reason: 'aborted' };
    const outcome = await fetchQueueStatus(opts);
    if (outcome === null || outcome.status !== 200) {
      if (outcome !== null && outcome.status === 404) return { ready: false, reason: 'status-gone' };
      failures += 1;
      if (failures >= queue.failures) return { ready: false, reason: 'status-failed' };
      continue;
    }
    const state = queueStateOf(outcome.text);
    if (state === null) {
      failures += 1;
      if (failures >= queue.failures) return { ready: false, reason: 'status-failed' };
      continue;
    }
    failures = 0;
    if (queueReady(state)) return { ready: true, state };
  }
}

/**
 * 放弃排队后归还租约（POST ask/finish）。**尽力而为**：任何失败只 warn，
 * 绝不影响已经决定要给客户端的 503。
 *
 * 说明：此处发送明文 JSON（字段名与上游约定一致），失败也不影响用户可见结果。
 */
async function releaseQueueLease(opts) {
  const queue = { ...QUEUE, ...(opts.queue ?? {}) };
  if (typeof opts.session?.signRequest !== 'function') return false;
  let userId = '';
  try {
    userId = String((await opts.getCredential())?.user?.id ?? '');
  } catch {
    userId = '';
  }
  const payload = JSON.stringify({
    model_key: opts.modelKey ?? '',
    request_set_id: opts.hints?.requestSetId ?? '',
    user_id: userId,
    time_consumed: typeof opts.elapsedMs === 'number' ? opts.elapsedMs : 0,
  });
  let signed;
  try {
    signed = opts.session.signRequest({
      path: QUEUE.finishPath,
      method: 'POST',
      mode: 'auth',
      body: payload,
    });
  } catch (error) {
    opts.log?.warn?.('dsh-qwen-connect: queue finish signing failed', safeMessage(error));
    return false;
  }
  const finishAbort = new AbortController();
  const timer = setTimeout(() => finishAbort.abort('queue finish timeout'), queue.finishTimeoutMs);
  try {
    const doFetch =
      typeof opts.getFetch === 'function' ? opts.getFetch() : (opts.fetchImpl ?? globalThis.fetch);
    const response = await doFetch(signed.url, {
      method: 'POST',
      headers: { ...headersWithoutContentType(signed.headers), 'Content-Type': 'application/json' },
      body: typeof signed.body === 'string' && signed.body !== '' ? signed.body : payload,
      signal: finishAbort.signal,
    });
    return response.ok === true;
  } catch (error) {
    opts.log?.warn?.('dsh-qwen-connect: queue finish request failed', safeMessage(error));
    return false;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * 生成每次启动唯一、进程内有效的共享密钥。
 *
 * 用途：进程级请求鉴别。环回校验挡住的是网络层（外部主机、DNS-rebinding），
 * 而共享密钥挡住的是**本机其他进程**——它们能构造环回请求，但拿不到这个
 * 只在进程内传递的密钥。两者叠加才是完整边界。
 *
 * 密钥不落盘、不进日志、不下发浏览器；每次启动重新生成（不持久化更安全）。
 */
export function generateSharedSecret() {
  return crypto.randomBytes(32).toString('base64url');
}

/**
 * 常量时间比较共享密钥。
 *
 * `crypto.timingSafeEqual` 要求两侧长度严格相等，否则抛
 * `ERR_CRYPTO_TIMING_SAFE_EQUAL_LENGTH`。header 侧密钥长度未知，故两侧先取
 * SHA-256（固定 32 字节）再比较——既规避长度陷阱，又保留常量时间语义。
 *
 * @param {string} received 请求头里收到的候选密钥
 * @param {string} expected 本进程生成的共享密钥
 */
export function secretMatches(received, expected) {
  if (typeof received !== 'string' || typeof expected !== 'string') return false;
  const a = crypto.createHash('sha256').update(received, 'utf8').digest();
  const b = crypto.createHash('sha256').update(expected, 'utf8').digest();
  return crypto.timingSafeEqual(a, b);
}

/**
 * 从请求头解析 Bearer 凭据。
 *
 * @param {import('node:http').IncomingMessage} req
 * @returns {string | undefined}
 */
function extractBearer(req) {
  const header = req.headers.authorization;
  if (typeof header !== 'string') return undefined;
  const m = /^Bearer\s+(.+)$/i.exec(header.trim());
  return m ? m[1].trim() : undefined;
}

/**
 * 从 OpenAI 请求体里取出 QwenWork 需要的 messages。
 *
 * `content` 会被塌缩成纯文本（OpenAI 的多模态 content 数组只取 `type === 'text'`
 * 部分——**视觉输入本期不支持**，见 README 的未支持列表）。
 *
 * **工具调用历史必须保留**：`assistant.tool_calls` 与 `role: "tool"` 的返回结果
 * 是模型进行多轮工具调用的上下文。若在这里丢弃，模型会失去工具调用历史，
 * 只能凭用户消息重新编造一轮调用。
 *
 * @param {any} body
 * @returns {Array<object>}
 */
export function toQwenWorkMessages(body) {
  const messages = Array.isArray(body?.messages) ? body.messages : [];
  /** @type {Array<object>} */
  const out = [];
  for (const message of messages) {
    if (message === null || typeof message !== 'object') continue;
    const role = typeof message.role === 'string' ? message.role : 'user';
    const content = flattenContent(message.content);

    // role: "tool" —— 工具执行结果。content 可以为空串，但仍要带 tool_call_id。
    if (role === 'tool') {
      const entry = { role, content };
      if (typeof message.tool_call_id === 'string') entry.tool_call_id = message.tool_call_id;
      if (typeof message.name === 'string') entry.name = message.name;
      out.push(entry);
      continue;
    }

    // assistant 带 tool_calls —— 工具调用请求。可能同时没有文本 content。
    if (role === 'assistant' && Array.isArray(message.tool_calls) && message.tool_calls.length > 0) {
      const entry = { role, content };
      entry.tool_calls = message.tool_calls;
      out.push(entry);
      continue;
    }

    // 含图片的消息：**必须保留数组 content**（不能塌缩成纯文本）。
    //
    // 上游要同时具备两个条件才会「看到」图片——
    //   ① chat_context.imageUrls 非空（标注本轮有图）
    //   ② messages[].content 是含 image_url 的**数组**
    // 任一缺失，模型都会回复「我没有看到您上传的图片」。
    const multimodal = toMultimodalContent(message.content);
    if (multimodal !== null) {
      out.push({ role, content: multimodal });
      continue;
    }

    if (content === '') continue;
    out.push({ role, content });
  }
  return out;
}

/**
 * 把含图片的 content 转成上游接受的多模态数组；无图时返回 `null`。
 *
 * 输出形态为 OpenAI 标准：`[{type:'text',text}, {type:'image_url',image_url:{url}}]`
 * （变体对照中只有这种 + imageUrls 组合能让上游识别）。
 *
 * @param {unknown} content
 * @returns {Array<object> | null}
 */
function toMultimodalContent(content) {
  if (!Array.isArray(content)) return null;
  const parts = [];
  let hasImage = false;
  for (const part of content) {
    if (part === null || typeof part !== 'object') continue;
    if (part.type === 'text' && typeof part.text === 'string' && part.text !== '') {
      parts.push({ type: 'text', text: part.text });
      continue;
    }
    if (part.type === 'image' || part.type === 'image_url') {
      const url = extractImageUrl(part);
      if (url === null) continue;
      hasImage = true;
      parts.push({ type: 'image_url', image_url: { url } });
    }
  }
  return hasImage ? parts : null;
}

/**
 * 把 OpenAI 的 content 归一化成纯文本。
 *
 * 文本部分照常拼接；**图片块在其位置留下占位说明**（图片数据本身由
 * `collectImageUrls` 单独提取后经 `chat_context.imageUrls` 送上游）。
 *
 * 为什么留占位而不是直接丢弃：模型需要知道「这轮有图」，否则面对
 * "这张图里有什么？"会凭空编造答案。
 *
 * @param {unknown} content
 * @returns {string}
 */
function flattenContent(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  const parts = [];
  for (const part of content) {
    if (typeof part === 'string') {
      parts.push(part);
      continue;
    }
    if (part === null || typeof part !== 'object') continue;
    if (part.type === 'text' && typeof part.text === 'string') {
      parts.push(part.text);
      continue;
    }
    if (part.type === 'image' && extractImageUrl(part) !== null) {
      parts.push('[图片]');
      continue;
    }
    if (part.type === 'image' || part.type === 'image_url') {
      parts.push('[图片：格式无法识别，已忽略]');
    }
  }
  return parts.join('');
}

/**
 * 从图片块里取出可送上游的 URL / data URL。
 *
 * 支持两种形态：
 *   ① DSH 内部形态：`{ type: 'image', data: '<base64>', mimeType: 'image/png' }`
 *      （见 dsh-llm-pi-ai 的 `userContent()`——它把持久化附件解成 base64）
 *   ② OpenAI 标准形态：`{ type: 'image_url', image_url: { url } }`
 *
 * @param {any} part
 * @returns {string | null}
 */
function extractImageUrl(part) {
  // ② OpenAI 标准
  if (part.type === 'image_url') {
    const url = part.image_url?.url ?? part.image_url;
    if (typeof url === 'string' && url !== '') return url;
    return null;
  }
  // ① DSH 内部：base64 + mimeType → data URL
  if (typeof part.data === 'string' && part.data !== '') {
    const mime = typeof part.mimeType === 'string' && part.mimeType !== '' ? part.mimeType : 'image/png';
    return `data:${mime};base64,${part.data}`;
  }
  // 有的实现直接给 url 字段
  if (typeof part.url === 'string' && part.url !== '') return part.url;
  return null;
}

/**
 * 收集整个请求里所有图片，转成上游要的 URL 列表。
 *
 * ⚠️ 只取**最后一条 user 消息**里的图片：上游的
 * `chat_context.imageUrls` 描述的是「当前这轮要处理的图」，
 * 把历史图片一并塞进去会让模型重复分析旧图。
 *
 * @param {{ messages?: Array<any> }} body
 * @returns {string[]}
 */
export function collectImageUrls(body) {
  const messages = Array.isArray(body?.messages) ? body.messages : [];
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m?.role !== 'user' || !Array.isArray(m.content)) continue;
    const urls = [];
    for (const part of m.content) {
      if (part === null || typeof part !== 'object') continue;
      if (part.type !== 'image' && part.type !== 'image_url') continue;
      const url = extractImageUrl(part);
      if (url !== null) urls.push(url);
    }
    return urls;
  }
  return [];
}

/**
 * 提取一个稳定、可复用多轮的 session id。
 *
 * 多轮对话的关键：同一会话的多次请求必须带**同一个** `session_id`，
 * 否则上游无法关联上文。优先级：
 *   1. 调用方显式传入
 *   2. OpenAI 请求体的 `user` 字段（DSH 会带上会话标识）
 *   3. 由首条消息内容派生的稳定指纹（同一对话历史 → 同一 id）
 *
 * @param {any} body
 * @param {string|undefined} explicit
 * @returns {string}
 */
export function deriveSessionId(body, explicit) {
  if (typeof explicit === 'string' && explicit !== '') return explicit;
  if (typeof body?.user === 'string' && body.user !== '') return `user-${simpleHash(body.user)}`;
  const messages = Array.isArray(body?.messages) ? body.messages : [];
  const first = messages.find((m) => m !== null && typeof m === 'object');
  const seed = first === undefined ? '' : flattenContent(first.content);
  return seed === '' ? `sess-${Date.now().toString(36)}` : `conv-${simpleHash(seed)}`;
}

/** 稳定的 32 位字符串哈希（FNV-1a），用于派生会话 id。 */
export function simpleHash(input) {
  let h = 0x811c9dc5;
  for (let i = 0; i < input.length; i += 1) {
    h ^= input.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(36);
}

/**
 * 确定请求要用的模型 key。
 *
 * DSH/pi-ai 会把模型 id 放在 `body.model`。QwenWork 的 `model_config.key`
 * 使用上游短名（pro / flash / ...）；宿主 UI（如 pi 选择器）可能回传目录声明
 * 的展示名 `displayNameId`（如 qwen3.8-flash），这里经 normalizeModelKey()
 * 归一化回短名。缺省回退 `pro`。
 *
 * @param {any} body
 * @returns {string}
 */
export function resolveModelKey(body) {
  const model = body?.model;
  if (typeof model === 'string' && model !== '') return normalizeModelKey(model);
  return 'pro';
}

/**
 * 取某个模型声明的能力位（供 1.2.0 的 `model_config.is_vl` / `is_reasoning` 使用）。
 *
 * 依据：SDK 1.2.0 的 `model_config`（规格 §3.6，偏移 8816066）里
 *   `is_vl: t?.isVl ?? r?.is_vl ?? false`、`is_reasoning: r?.is_reasoning ?? false`，
 * 其中 `r` 是上游 catalog 返回的**逐模型**记录。插件现在会动态拉 catalog
 * （lib/model-catalog.js），拉不到时退回 models.js 的静态目录，两者同构：
 *   - `is_vl`        ← 目录的 `supportsImages`（App `rawModels.is_vl === true`）
 *   - `is_reasoning` ← 目录的既有声明：models.js 的 `toPiModel()` 对全部模型
 *                      置 `reasoning: true`（实测上游确实返回 `reasoning_content`）
 *
 * 目录里查不到的模型按 SDK 的兜底取 `false`——不凭空声明能力。注意
 * `is_reasoning` 还会被 SDK 按 `thinkingBudget === 0` / `reasoning_effort === "none"`
 * 降级为 false（规格 §3.6）；但实测该降级对上游无效（QwenWork 网关强制思考，
 * 2026-11-08 probe-disable-thinking.mjs 五变体对照），插件不做也无法做思考开关。
 * 上游无法关闭的应对见 models.js `toPiModel()` 里「思考开关握手」注释。
 *
 * ⚠️ **`is_vl` 绝不可用作「是否发送图片」的开关**（t7 实测）：
 *   - 上游**不看**该字段——实测 `is_vl:false` 时上游照样正常识图；
 *   - 它只是 SDK **本地**决定是否把图片降级为 `[Image omitted...]` 占位符的开关；
 *   - 真正的发图判据是 `toMultimodalContent()`：content 数组里存在
 *     `{type:"image_url"}` 块才发图，与模型能力声明无关。
 *   它在这里**仅**用于填写 1.2.0 契约要求的 `model_config.is_vl` 字段。
 *
 * @param {string} modelKey
 * @returns {{ isVl: boolean, isReasoning: boolean, maxOutputTokens: number|undefined }}
 *   `maxOutputTokens` 仅在目录声明了合法正数上限时存在；缺失时为
 *   undefined，由 buildInferBody 回退 32000。兜底方式是「显式发送 max_tokens」
 *   本身，不在值的大小（见 docs/已知上游边界.md §1）。
 */
function resolveModelCapabilities(modelKey) {
  const info = findModelInfo(modelKey);
  if (info === undefined) return { isVl: false, isReasoning: false, maxOutputTokens: undefined };
  const cap =
    typeof info.maxTokens === 'number' && Number.isFinite(info.maxTokens) && info.maxTokens > 0
      ? info.maxTokens
      : undefined;
  return { isVl: info.supportsImages === true, isReasoning: true, maxOutputTokens: cap };
}

/**
 * 创建 shim 的请求处理器。
 *
 * @param {{
 *   getCredential: () => Promise<any>,
 *   getIdleTimeoutMs?: number,
 *   endpoint?: string,
 *   identity?: { installRoot?: string, env?: NodeJS.ProcessEnv },
 *   logger?: { info?: Function, warn?: Function, error?: Function },
 *   signerFactory?: typeof createSignerSession,
 * }} deps
 */
export function createChatShimHandler(deps) {
  const idleTimeoutMs = deps.getIdleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS;
  const firstContentTimeoutMs =
    deps.getFirstContentTimeoutMs ?? Math.min(FIRST_CONTENT_TIMEOUT_MS, idleTimeoutMs);
  // 上游「响应头」等待上限。默认 180s；测试可传更小值验证不悬挂。
  const headerTimeoutMs = deps.getHeaderTimeoutMs ?? UPSTREAM_HEADER_TIMEOUT_MS;
  const maxBodyBytes =
    typeof deps.maxBodyBytes === 'number' && Number.isFinite(deps.maxBodyBytes) && deps.maxBodyBytes > 0
      ? Math.trunc(deps.maxBodyBytes)
      : DEFAULT_MAX_BODY_BYTES;
  const log = deps.logger ?? {};
  const signerFactory = deps.signerFactory ?? createSignerSession;
  // 排队状态机参数：缺省 QUEUE 常量；测试可经 deps.queue 注入短周期值。
  const queue = { ...QUEUE, ...(deps.queue ?? {}) };
  // 请求指标窗口。可由上层注入以便状态接口读取同一份数据；缺省自建。
  const metrics = deps.metrics ?? createMetrics();
  // 模型维度请求节流器。可注入以便测试或上层共享冷却窗口；缺省自建。
  const pacer = deps.pacer ?? createRequestPacer();
  // 共享密钥：优先用调用方传入的（startChatShim 会生成并传入），
  // 否则在此处生成——保证「无密钥即拒绝」始终成立，密钥绝不缺省为空。
  const sharedSecret = deps.sharedSecret ?? generateSharedSecret();
  /**
   * 缓存的签名会话项（带引用计数与延迟释放保护）：
   * 凭据轮换时只标记 `retired = true`，仅当 `refs === 0` 且构建已完成时
   * 才真正调用 `dispose()`，防止限流/排队/重试中的并发请求拿着已释放会话。
   *
   * @type {{
   *   token: string,
   *   endpoint: string,
   *   building: boolean,
   *   refs: number,
   *   retired: boolean,
   *   disposed: boolean,
   *   session: any,
   *   promise: Promise<any>,
   * } | null}
   */
  let activeEntry = null;

  function disposeEntryIfIdle(entry) {
    if (entry === null || !entry.retired || entry.refs > 0 || entry.disposed) return;
    if (entry.building || entry.session === null) return;
    entry.disposed = true;
    try {
      entry.session.dispose?.();
    } catch {
      /* 重复释放无害 */
    }
  }

  /** 取（或重建）签名会话租约。调用方必须在签名/排队/重试阶段结束后调用 `release()`。 */
  async function acquireSession() {
    const credentialStartedAt = performance.now();
    const credential = await deps.getCredential();
    metrics.recordStage('credential', performance.now() - credentialStartedAt);
    const token = credential?.token ?? '';
    const resolvedEndpoint = deps.endpoint ?? resolveGatewayEndpoint(credential);
    const sameInFlight =
      activeEntry !== null &&
      activeEntry.building &&
      activeEntry.token === token &&
      activeEntry.endpoint === resolvedEndpoint;
    const sameReady =
      activeEntry !== null &&
      !activeEntry.building &&
      token !== '' &&
      activeEntry.token === token &&
      activeEntry.endpoint === resolvedEndpoint;

    let entry;
    if (sameInFlight || sameReady) {
      entry = activeEntry;
    } else {
      if (activeEntry !== null) {
        const previous = activeEntry;
        activeEntry = null;
        previous.retired = true;
        disposeEntryIfIdle(previous);
      }
      const nextEntry = {
        token,
        endpoint: resolvedEndpoint,
        building: true,
        refs: 0,
        retired: false,
        disposed: false,
        session: null,
        promise: null,
      };
      const signStartedAt = performance.now();
      nextEntry.promise = Promise.resolve()
        .then(() =>
          signerFactory({
            credential,
            endpoint: resolvedEndpoint,
            ...(deps.identity === undefined ? {} : { identity: deps.identity }),
          }),
        )
        .then(
          (session) => {
            metrics.recordStage('sign', performance.now() - signStartedAt);
            nextEntry.session = session;
            nextEntry.building = false;
            disposeEntryIfIdle(nextEntry);
            return session;
          },
          (error) => {
            nextEntry.building = false;
            nextEntry.retired = true;
            if (activeEntry === nextEntry) activeEntry = null;
            throw error;
          },
        );
      activeEntry = nextEntry;
      entry = nextEntry;
    }

    // 同步加引用，防止 await 期间被并发轮换提前 dispose。
    entry.refs += 1;
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      entry.refs = Math.max(0, entry.refs - 1);
      disposeEntryIfIdle(entry);
    };
    try {
      const session = await entry.promise;
      return { session, endpoint: entry.endpoint, release };
    } catch (error) {
      release();
      throw error;
    }
  }

  return async function handleChatShim(req, res) {
    let reqT0 = Date.now();
    const requestId = crypto.randomUUID();
    const trace = (event, data = {}) => appendTrace(event, { requestId, ...data });
    trace('request-in', { method: req.method, url: req.url });
    // ---- 观测盲区修补 -------------------------------------------------
    // 曾有 33 条请求只留下 `request-in`，之后一行都没有：它们走的都是
    // 「向客户端写完错误就 return」的提前返回，以及**在下方 res.on('close')
    // 注册之前**就断开的连接。两种情况都不落日志，事后无法归因。
    // `stage` 记录请求走到的最后一步；`settled` 表示已有专门的收尾行
    // （reject / upstream-fail / upstream-rejected / stream-end）。未 settled 就
    // 结束 ⇒ 补一行 request-end，说明它走到了哪里、是客户端先挂断还是
    // 处理器抛异常后由外层回了 500。
    let stage = 'request-in';
    let settled = false;
    /** 会话就绪时刻，用于阶段耗时（header = 就绪 → 响应头）。 */
    let sessionReadyAt = null;
    /** 上游响应头到达时刻，用于 first-content 阶段耗时。 */
    let headersAt = null;
    /** 每个请求只允许记一次指标，避免 reject/close/finally 重复计数。 */
    let metricsRecorded = false;
    const recordChat = (entry) => {
      if (metricsRecorded) return;
      metricsRecorded = true;
      try {
        metrics.recordChat({ ...entry, totalMs: Date.now() - reqT0, stage: entry.stage ?? stage });
      } catch {
        /* 指标绝不反过来弄挂请求 */
      }
    };
    /** 每个请求最多触发一次凭证失效，避免多帧/重试重复清理。 */
    let credentialInvalidated = false;
    const invalidateCredentialOnce = (status) => {
      if (credentialInvalidated) return;
      credentialInvalidated = true;
      const notified = invalidateUpstreamCredential(deps, 'upstream-auth-error');
      trace('credential-invalidated', {
        reason: 'upstream-auth-error',
        status,
        // trace-sink 只放行白名单字段，用 code 承载「是否真的调用了接缝」。
        code: notified ? 'notified' : 'skipped',
      });
    };
    /** 提前返回统一出口：先留痕，再回错误。 */
    const reject = (reason, status, message, type) => {
      const stageAtReject = stage;
      stage = `reject:${reason}`;
      // 客户端已挂时 close 监听可能先记了一行 request-end：同一请求只允许
      // 一条终止记录，否则下游统计会重复计数。
      if (!settled) {
        settled = true;
        trace('reject', { reason, status, ms: Date.now() - reqT0, message });
        recordChat({ ok: false, code: reason, stage: stageAtReject });
      }
      // 这里**不能** await 刷盘：提前返回的错误可能发生在请求体还没读完时
      //（如非环回 Host），一旦让出事件循环，HTTP 解析器会先于我们处理多余的
      // 请求体字节并直接回 400，把本该是 403 的判定结果吞掉。
      // 收尾行由批量刷盘追上（观测器按轮询读取），不影响响应正确性。
      void flushTrace();
      jsonError(res, status, message, type);
    };
    res.on('close', () => {
      if (settled) return;
      trace('request-end', {
        stage,
        // ended=false：客户端在完成前断开；ended=true：我们回了响应却没人记账
        //（处理器抛异常，由 startChatShim 的 catch 回了 500）。
        ended: res.writableEnded === true,
        ms: Date.now() - reqT0,
      });
      settled = true;
      recordChat({ ok: false, code: res.writableEnded === true ? 'HANDLER_ERROR' : 'CLIENT_ABORT' });
    });
    if (req.method !== 'POST') {
      reject('method', 405, 'method not allowed', 'invalid_request_error');
      return;
    }
    if (!loopbackRequest(req)) {
      reject('loopback', 403, 'request-not-trusted', 'permission_error');
      return;
    }
    // 进程级鉴别：环回校验挡住外部主机，这里挡住本机其他进程。
    // 无密钥 / 错误密钥一律 401——不得在未鉴别时触碰任何业务逻辑或上游。
    if (!secretMatches(extractBearer(req), sharedSecret)) {
      reject('auth', 401, 'unauthorized', 'authentication_error');
      return;
    }

    let raw;
    try {
      raw = await readBody(req, maxBodyBytes);
    } catch (error) {
      // 超上限与「客户端中途挂断」都从这里出来，必须分开记。
      const oversize = /too large/i.test(safeMessage(error));
      reject(oversize ? 'body-too-large' : 'body-read-failed', 413, safeMessage(error), 'invalid_request_error');
      return;
    }
    stage = 'body-read';

    let body;
    try {
      body = JSON.parse(raw === '' ? '{}' : raw);
    } catch {
      reject('invalid-json', 400, 'request body is not valid JSON', 'invalid_request_error');
      return;
    }
    stage = 'body-parsed';

    const messages = toQwenWorkMessages(body);
    if (messages.length === 0) {
      reject('no-messages', 400, 'messages is required', 'invalid_request_error');
      return;
    }
    // 必须至少有一条 user 消息：上游以「最后一条 user 消息」作为 chat_context.text，
    // 只有 system / 只有 assistant 时该字段为空，上游会拿空输入作答（表现为答非所问）。
    // 与其让下游收到一段莫名其妙的内容，不如立刻给出明确的 400。
    if (!messages.some((m) => m.role === 'user')) {
      reject('no-user-message', 400, 'messages must contain at least one user message', 'invalid_request_error');
      return;
    }

    const modelKey = resolveModelKey(body);
    const sessionId = deriveSessionId(body, undefined);

    // ---- 向上游发起签名请求 ------------------------------------------
    // 重试策略：仅对可重试状态码（限流/网关瞬时故障）重试，
    // 且必须发生在「向客户端写任何 SSE 之前」——否则响应已开始，重试会串流。
    //
    // ⚠️ `upstreamAbort` 必须在此**声明**（下方多处引用它）：它的声明位置曾晚于
    // 首次使用，导致 TDZ 错误 `Cannot access 'upstreamAbort' before initialization`，
    // 使**所有**请求都直接 502。
    const upstreamAbort = new AbortController();
    /** 上游响应（2xx 时 body 流未被触碰；非 2xx 时 body 已读成 peekedText）。 */
    let upstream = null;
    /** 非 2xx 时预先读掉的响应体（判定材料）；2xx 时为 null。 */
    let peekedText = null;
    /** @type {Record<string, string>} */
    const upstreamRequestIds = {};
    // `clientGone` / `write` 原本声明在流式段；上移到此处：排队等待期要写保活帧。
    /** 客户端已断开。 */
    let clientGone = false;
    /** 写一块；客户端断开后不再写。 */
    const write = (text) => {
      if (clientGone || res.writableEnded) return false;
      try {
        res.write(text);
        return true;
      } catch {
        clientGone = true;
        return false;
      }
    };
    /** SSE 响应头是否已发出（流式排队保活会提前发头）。 */
    let headersWritten = false;
    /** 排队轮询要用的事实：这次请求自己的 request_set_id / modelKey / queueType。 */
    const queueHints = { requestSetId: requestId, modelKey, queueType: null, retryAfterMs: null };
    /** 排队放弃原因（null = 没排队，或等到了放行）。 */
    let queueGiveUp = null;
    /** 非 2xx 且非排队时的判定结果（预先算好，避免二次解析）。 */
    let failureInfo = null;
    /** 请求体 JSON：排队重发必须用**同一个**请求（同一 request_set_id）。 */
    let bodyJson = '';

    // ---- 统一全生命周期客户端断开监听（覆盖 pacer.wait → 凭据/签名 → 上游请求/排队 → SSE）----
    const markClientGone = () => {
      if (res.writableFinished) return;
      clientGone = true;
      try {
        if (!upstreamAbort.signal.aborted) upstreamAbort.abort('client disconnected');
      } catch {
        /* 已中止 */
      }
    };
    const isClientDisconnected = () =>
      clientGone || upstreamAbort.signal.aborted || res.destroyed || res.writableEnded;
    const finishClientAbort = async () => {
      if (!settled) {
        settled = true;
        trace('request-end', {
          stage,
          ended: res.writableEnded === true,
          ms: Date.now() - reqT0,
        });
        recordChat({ ok: false, code: 'CLIENT_ABORT' });
      }
      await flushTrace();
      if (!res.writableEnded) {
        try {
          res.end();
        } catch {
          /* 已关闭 */
        }
      }
    };
    if (res.destroyed || res.writableEnded) {
      markClientGone();
    } else {
      res.once('close', markClientGone);
    }

    try {
      try {
        stage = 'pacer-wait';
        await pacer.wait(modelKey, upstreamAbort.signal);
      } catch (error) {
        if (error?.name === 'AbortError' || isClientDisconnected()) {
          await finishClientAbort();
          return;
        }
        settled = true;
        trace('upstream-fail', { ms: Date.now() - reqT0, error: safeMessage(error) });
        recordChat({ ok: false, code: 'UPSTREAM_FAIL' });
        log.warn?.('dsh-qwen-connect: pacer wait failed', safeMessage(error));
        await flushTrace();
        jsonError(res, 502, safeMessage(error), 'api_error');
        return;
      }
      // 节流等待不计入 TTFT 与响应头耗时，防止拉高延迟统计。
      reqT0 = Date.now();

      if (isClientDisconnected()) {
        await finishClientAbort();
        return;
      }

      stage = 'acquire-session';
      let sessionLease;
      try {
        sessionLease = await acquireSession();
      } catch (error) {
        if (isClientDisconnected()) {
          await finishClientAbort();
          return;
        }
        log.warn?.('dsh-qwen-connect: chat shim could not build signer session', safeMessage(error));
        reject('signer-session', 503, safeMessage(error), 'authentication_error');
        return;
      }
      const session = sessionLease.session;
      const resolveFetch = () =>
        typeof deps.fetchImpl === 'function' ? deps.fetchImpl : relaxTlsForVpc(sessionLease.endpoint);
      stage = 'session-ready';
      sessionReadyAt = Date.now();

      try {
        if (isClientDisconnected()) {
          await finishClientAbort();
          return;
        }
        try {
          // tools 必须一并透传：否则模型收不到工具 schema，会编造自由文本格式。
          // 1.2.0 的 model_config 需要 is_vl / is_reasoning（规格 §3.6），取值来自
          // models.js 的静态目录声明（插件侧不动态拉 catalog）。
          const capabilities = resolveModelCapabilities(modelKey);
          bodyJson = buildInferBody({
            messages,
            modelKey,
            sessionId,
            // 与顶层 requestId 同值 → request_set_id 也是它；排队轮询靠这个钥匙
            // 在队列里找回「自己这一单」。
            requestId,
            tools: body?.tools,
            isVl: capabilities.isVl,
            isReasoning: capabilities.isReasoning,
            // 输出上限优先用 catalog 的逐模型值；缺失时
            // buildInferBody 回退 32000。兜底「显式发送 max_tokens」不变。
            maxOutputTokens: capabilities.maxOutputTokens,
            // 图片经 chat_context.imageUrls 送上游。
            // ⚠️ t7 实测：该字段**无实际作用**，真正生效的通道是 messages[].content[]
            // 里的 {type:"image_url",image_url:{url}}（由 toMultimodalContent 产出）。
            // 此处保留仅为「只增不减」既有行为，删除它不属本任务范围。
            imageUrls: collectImageUrls(body),
          });

          stage = 'upstream-fetch';
          // ---- 排队循环 --------------------------------------------------
          // 10605 / isQueued 不是失败，是「队列满了，等放行后重发」。循环体每次
          // 都重新签名（签名含时间戳），但 body 不变——request_set_id 是队列找回
          // 这一单的钥匙，换请求体等于换了一单，队列状态就接不上了。
          let queueWaits = 0;
          for (;;) {
            if (isClientDisconnected()) {
              await finishClientAbort();
              return;
            }
            const fetched = await fetchUpstreamWithRetry(session, bodyJson, modelKey, log, {
              signal: upstreamAbort.signal,
              getFetch: resolveFetch,
              // 复用本请求的 requestId：trace / 请求体 request_set_id / 上游请求头
              // X-Request-Id 三者同值。
              requestId,
              ...(headerTimeoutMs === undefined ? {} : { headerTimeoutMs }),
            });
            upstream = fetched.response;
            peekedText = fetched.text;
            if (upstream.ok) break;

            const text = peekedText ?? (await readBoundedText(upstream));
            peekedText = text;
            const failure = fetched.failure ?? failureFromBody(text, upstream.status);
            const verdict = fetched.verdict ?? classifyUpstreamFailure(failure);
            const retryAfterMs =
              fetched.retryAfterMs !== undefined
                ? fetched.retryAfterMs
                : parseRetryAfterHeader(upstream.headers?.get?.('retry-after') ?? null);
            if (verdict.semantic !== 'queued') {
              failureInfo = { text, failure, verdict, retryAfterMs };
              break;
            }
            if (queueWaits >= queue.recoveries) {
              queueGiveUp = 'recoveries';
              break;
            }
            queueHints.queueType = failure.queueType ?? null;
            queueHints.retryAfterMs = retryAfterMsOf(failure, verdict);
            trace('queue-wait', { ms: Date.now() - reqT0, status: upstream.status, code: 'queued' });

            // 流式请求先把 200 + SSE 头发出去，等待期用注释帧保活：客户端
            // （pi-ai）对「久无字节」有自己的空闲判死，光是不报错还不够。
            // 非流式请求静默等待——预算耗尽后才回 503 + Retry-After。
            const streamed = body?.stream === true;
            let beatTimer = null;
            if (streamed && !headersWritten) {
              res.writeHead(200, SSE_RESPONSE_HEADERS);
              headersWritten = true;
              settled = true;
            }
            if (streamed) {
              beatTimer = setInterval(() => write(': keep-alive\n\n'), queue.beatMs);
              beatTimer.unref?.();
            }
            let outcome;
            try {
              outcome = await waitQueueTurn({
                session,
                hints: queueHints,
                queue,
                signal: upstreamAbort.signal,
                getFetch: resolveFetch,
              });
            } finally {
              if (beatTimer !== null) clearInterval(beatTimer);
            }
            if (outcome.ready !== true) {
              queueGiveUp = outcome.reason;
              break;
            }
            queueWaits += 1;
            trace('queue-ready', { ms: Date.now() - reqT0, count: queueWaits });
            // 放行：回到循环顶部重发（同一 bodyJson、新签名）。
          }
          for (const name of ['x-request-id', 'x-acs-request-id', 'request-id', 'x-trace-id', 'x-correlation-id', 'traceparent']) {
            const value = upstream.headers.get(name);
            if (value !== null) upstreamRequestIds[name] = value;
          }
          trace('upstream-headers', {
            ms: Date.now() - reqT0,
            status: upstream.status,
            model: modelKey,
            upstreamSessionId: sessionId,
            upstreamRequestIds,
            contentType: upstream.headers.get('content-type'),
          });
          headersAt = Date.now();
          if (sessionReadyAt !== null) metrics.recordStage('header', headersAt - sessionReadyAt);
        } catch (error) {
          if (isClientDisconnected()) {
            await finishClientAbort();
            return;
          }
          settled = true;
          trace('upstream-fail', { ms: Date.now() - reqT0, error: safeMessage(error) });
          recordChat({ ok: false, code: 'UPSTREAM_FAIL' });
          log.warn?.('dsh-qwen-connect: upstream request failed', safeMessage(error));
          await flushTrace();
          if (headersWritten) {
            // 排队保活已把 200 发出去：不能再回 JSON 错误，只能流内报错收尾。
            write(`data: ${JSON.stringify({ error: { message: safeMessage(error), type: 'api_error' } })}\n\n`);
            write(SSE_DONE);
            try {
              if (!res.writableEnded) res.end();
            } catch {
              /* 已关闭 */
            }
          } else {
            jsonError(res, 502, safeMessage(error), 'api_error');
          }
          return;
        }
        stage = 'upstream-headers';

        if (!upstream.ok) {
          const text = peekedText ?? (await readBoundedText(upstream));
          const failure = failureInfo !== null ? failureInfo.failure : failureFromBody(text, upstream.status);
          const verdict =
            failureInfo !== null ? failureInfo.verdict : classifyUpstreamFailure(failure);
          const retryAfterMs =
            failureInfo !== null
              ? failureInfo.retryAfterMs
              : parseRetryAfterHeader(upstream.headers?.get?.('retry-after') ?? null);
          settled = true;
          trace('upstream-rejected', {
            ms: Date.now() - reqT0,
            status: upstream.status,
            code: verdict.semantic,
          });
          recordChat({
            ok: false,
            code:
              verdict.semantic === 'queued'
                ? 'UPSTREAM_QUEUED'
                : upstream.status >= 500
                  ? 'UPSTREAM_5XX'
                  : 'UPSTREAM_REJECTED',
          });
          // ⚠️ 只有「真鉴权失效」才清凭证缓存。排队（10605/403+信封）、额度
          // （429）、内容审核、请求非法都必须保住凭证：把它们当鉴权失败清两次，
          // 用户会被登出——而 10605 恰恰是「凭证完全正常，只是队列满」的证据。
          if (verdict.invalidateCredential) invalidateCredentialOnce(upstream.status);
          // 仅针对限流语义更新节流器（绝不对 10605 queued 触发 recordRateLimit）。
          if (verdict.semantic === 'rate-limited') {
            pacer.recordRateLimit(modelKey, retryAfterMs);
          }
          log.warn?.('dsh-qwen-connect: upstream rejected', upstream.status);

          if (verdict.semantic === 'queued') {
            // 放弃排队：归还租约（失败只 warn），再按是否已发 SSE 头收尾。
            const queueRetryAfterMs = queueHints.retryAfterMs ?? QUEUE.retryAfterMs;
            const retryAfterSeconds = Math.max(1, Math.ceil(queueRetryAfterMs / 1000));
            const finished = await releaseQueueLease({
              session,
              hints: queueHints,
              queue,
              modelKey,
              elapsedMs: Date.now() - reqT0,
              getCredential: () => deps.getCredential(),
              getFetch: resolveFetch,
              log,
            });
            trace('queue-finish', { ok: finished, ms: Date.now() - reqT0 });
            trace('queue-give-up', { ms: Date.now() - reqT0, code: queueGiveUp ?? 'queue-wait-ended' });
            await flushTrace();
            if (headersWritten) {
              // 200 已发出：状态码已成历史，只能以流内 error 帧表达放弃。
              write(
                `data: ${JSON.stringify({
                  error: {
                    message: `upstream queue did not release the request in time (retry after ${retryAfterSeconds}s)`,
                    type: 'api_error',
                    code: 'queued',
                  },
                })}\n\n`,
              );
              write(SSE_DONE);
              try {
                if (!res.writableEnded) res.end();
              } catch {
                /* 已关闭 */
              }
            } else {
              jsonError(
                res,
                503,
                `upstream queue is full; retry after ${retryAfterSeconds}s`,
                'api_error',
                { 'Retry-After': String(retryAfterSeconds) },
              );
            }
            return;
          }

          if (headersWritten) {
            // 极少数路径：排队重发后拿到非排队失败，但 200 已经发出。
            const message = `HTTP ${upstream.status}: ${safeMessage(failure.message)}`;
            write(`data: ${JSON.stringify({ error: { message, type: 'api_error' } })}\n\n`);
            write(SSE_DONE);
            await flushTrace();
            try {
              if (!res.writableEnded) res.end();
            } catch {
              /* 已关闭 */
            }
            return;
          }

          await flushTrace();
          const extraHeaders =
            retryAfterMs !== null && retryAfterMs > 0
              ? { 'Retry-After': String(Math.max(1, Math.ceil(retryAfterMs / 1000))) }
              : {};
          // 语义优先：分类表给出的状态码/错误类型（例如上游 400 自述
          // "error in upstream response" → 502）比原状态码更能表达真实含义。
          jsonError(
            res,
            verdict.httpStatus,
            safeMessage(failure.message) || safeMessage(text) || 'upstream error',
            verdict.errorType ?? 'api_error',
            extraHeaders,
          );
          return;
        }
      } finally {
        sessionLease.release();
      }

    // ---- 解析上游 SSE 并转成 OpenAI SSE ------------------------------
    // 流式排队保活可能已经发过头：同一响应不能 writeHead 两次。
    if (!headersWritten) res.writeHead(200, SSE_RESPONSE_HEADERS);

    // 自此时刻起，收尾由下面的 stream-end / close 监听器负责，
    // 顶部的 client-abort 观测器不再重复记账。
    settled = true;

    const chunkId = `chatcmpl-${requestId}`;
    const created = Math.floor(Date.now() / 1000);
    const parser = new SseParser({
      onDrop: (event) => trace('sse-dropped', { ...event, count: event.frames }),
    });
    let finished = false;
    /** 上游在流中途报错；置位后不得再补正常收尾帧，否则会掩盖真实错误。 */
    let errored = false;
    /** 上游末帧给出的 token 统计（OpenAI 形态）；拿不到保持 null，不编造。 */
    let usage = null;
    // ---- 性能采样（供设置卡片展示上游速度）----
    const startedAt = Date.now();
    /** 首个**正文**内容到达时刻；null 表示还没有正文。 */
    let firstContentAt = null;
    /** 累加的正文长度（不含思考链）——速率只看正文，否则思考会虚高。 */
    let outputChars = 0;
    /** 累加的思考链长度：只思考不回答的回合要靠它区分「有产出」与「空回合」。 */
    let thinkingChars = 0;
    /** 本回合是否已下发工具调用分片（有它就算有产出）。 */
    let toolCallsEmitted = false;
    let lastChunkAt = null;
    let upstreamChunks = 0;
    let upstreamBytes = 0;
    const eventLoopDelay = monitorEventLoopDelay({ resolution: 20 });
    const streamDiagnostics = () => ({
      responseId: chunkId,
      upstreamSessionId: sessionId,
      upstreamRequestIds,
      lastChunkAt: lastChunkAt === null ? null : new Date(lastChunkAt).toISOString(),
      idleMs: Date.now() - (lastChunkAt ?? startedAt),
      upstreamChunks,
      upstreamBytes,
      outputChars,
      thinkingChars,
      toolCallsEmitted,
      usageSeen: usage !== null,
      // SSE 丢帧观测：计数 + 最近一条结构化丢弃原因（无丢弃时 null）。
      droppedFrames: parser.droppedFrames,
      sseDropEventsRecorded: parser.dropEvents.length,
      lastDropReason: parser.lastDrop?.reason ?? null,
      eventLoopDelayMs: eventLoopDelay.max === 0 ? null : {
        resolutionMs: 20,
        max: eventLoopDelay.max / 1e6,
        p99: eventLoopDelay.percentile(99) / 1e6,
      },
    });
    // ---- 「200 之后的静默」放弃计时器 ----
    // 上游拿到 200 后若在 FIRST_CONTENT_TIMEOUT_MS 内**任何帧都没发**
    // （reasoning 或 content 都算帧），就视为排队失败，主动放弃并报错。
    // 见 FIRST_CONTENT_TIMEOUT_MS 的文档（trace 实测的排队态卡死模式）。
    // 客户端断开已由上方统一注册的 `markClientGone` 覆盖。

    /** 处理解析出的负载；返回 false 表示应停止读流。 */
    const handlePayload = (payload, armIdle) => {
      const frame = parseQwenWorkFrame(payload);
      if (frame.kind === 'skip') return true;
      if (frame.kind === 'error') {
        armIdle();
        // 上游在流中途报告错误：以 OpenAI 的 error 帧表达。
        //
        // ⚠️ 置 `errored`，收尾时**不得**再补 `finish_reason: "stop"` + `[DONE]`。
        // 否则下游会认为「流正常结束但内容为空」，报出 EMPTY_RESPONSE 之类
        // 的误导性错误，把真实原因（如「该模型对当前账号不可用」）掩盖掉。
        //
        // ⚠️ 必须**原样保留上游的 HTTP 状态码**。上游把错误放在 HTTP 200 的
        // SSE 流内，下游（pi-ai → DSH）从协议层拿不到任何状态码；这里若再丢掉
        // `frame.error.status`，用户就只看到 "Model catalog unavailable" 这类
        // 纯文本，无法区分「模型名写错了」与「上游 503，只能等」。
        // 实测上游会用状态码表达不同语义：
        //   403 Model is not available for this user  —— 模型不在该账号可用列表
        //   400 Unsupported FetchKeys value           —— 请求 URL 参数不合法
        //   503 Model catalog unavailable             —— 上游模型目录服务不可用
        // 状态码是这三者唯一的判据，因此按 `HTTP <code>: <message>` 透传。
        const status = frame.error.status;
        // 流内失败同样**先分类再动作**：旧逻辑只看 401/403 就清凭证，而
        // 10605 的排队回执恰恰会伪装成 401/403 送进来——那会把「队列满」
        // 误判成「凭证失效」，把用户登出。
        const failure = failureFromBody(payload, status);
        const verdict = classifyUpstreamFailure(failure);
        if (verdict.invalidateCredential) invalidateCredentialOnce(status);
        if (verdict.semantic === 'rate-limited') {
          const sseRetryAfterMs =
            typeof failure.retryAfterSeconds === 'number' && failure.retryAfterSeconds > 0
              ? Math.ceil(failure.retryAfterSeconds * 1000)
              : null;
          pacer.recordRateLimit(modelKey, sseRetryAfterMs);
        }
        const message =
          typeof status === 'number' && status > 0
            ? `HTTP ${status}: ${frame.error.message}`
            : frame.error.message;
        // 排队（200 已发出，状态码改不了）：至少给下游一个机器可识别的
        // code:'queued'，告诉它「这是排队，不是内容错误」。
        const errorFields =
          verdict.semantic === 'queued'
            ? { message, type: 'api_error', code: 'queued' }
            : { message, type: 'api_error' };
        write(`data: ${JSON.stringify({ error: errorFields })}\n\n`);
        errored = true;
        return false;
      }
      // 上游把 token 统计放在末帧的 raw_usage 里，且常与 finish_reason 帧分离。
      // 先记下来，收尾时随最后一个 chunk 下发（OpenAI 的用法）。
      let parsedUsage = null;
      if (frame.rawUsage !== undefined) {
        parsedUsage = parseRawUsage(frame.rawUsage);
        usage = parsedUsage;
      }
      const hasDelta = frame.delta !== undefined && Object.keys(frame.delta).length > 0;
      const hasFinish = frame.finishReason !== null && frame.finishReason !== undefined;
      if (hasDelta || hasFinish || parsedUsage !== null) {
        armIdle();
      }
      if (hasDelta) {
        // 性能采样：只对**正文**计时（思考链长度会让速率虚高；纯思考
        // 而无正文的请求不应计入——那会得到"首 token 很早但速率极低"的假象）。
        if (typeof frame.delta.content === 'string' && frame.delta.content !== '') {
          if (firstContentAt === null) {
            firstContentAt = Date.now();
            trace('first-content', { ms: firstContentAt - reqT0 });
            metrics.recordStage('first-content', firstContentAt - (headersAt ?? reqT0));
          }
          outputChars += frame.delta.content.length;
        }
        if (typeof frame.delta.reasoning === 'string' && frame.delta.reasoning !== '') {
          thinkingChars += frame.delta.reasoning.length;
        }
        if (Array.isArray(frame.delta.tool_calls) && frame.delta.tool_calls.length > 0) {
          toolCallsEmitted = true;
        }
        write(encodeOpenAiChunk({ model: modelKey, id: chunkId, created, delta: frame.delta }));
      }
      if (hasFinish) {
        // 上游常把「带工具调用」的回合标成 stop。下游（pi-ai / DSH）靠
        // finish_reason 判断要不要继续跑工具，标成 stop 就等于告诉它「本轮结束了」，
        // agent 循环于是停在工具调用前面——表现为「模型不动了」。
        let reason = frame.finishReason;
        if (toolCallsEmitted && (reason === 'stop' || reason === 'end')) reason = 'tool_calls';
        // 只思考不回答（reasoning 一大堆、正文和工具调用都没有）：这是一次
        // 空回合。报成 stop 会让下游拿到一条空 assistant 消息就收工；
        // 报错才能让它重试——实测过 340 秒思考、9.5 万字符思考链、0 正文。
        if (!toolCallsEmitted && outputChars === 0) {
          trace('empty-answer', { ms: Date.now() - reqT0, thinkingChars });
          write(
            `data: ${JSON.stringify({
              error: {
                message: `upstream finished without any answer (thinking ${thinkingChars} chars, no content, no tool calls)`,
                type: 'empty_answer',
              },
            })}\n\n`,
          );
          reason = 'network_error';
        }
        write(
          encodeOpenAiChunk({
            model: modelKey,
            id: chunkId,
            created,
            finishReason: reason,
            usage,
          }),
        );
        finished = true;
        // 已带 usage 时无需再补一帧；否则继续读，等可能的 raw_usage 帧。
        return usage === null;
      }
      return true;
    };

    const idleTimer = { current: null };
    let idleFired = false;
    /**
     * 看门狗。deadlineMs 决定这一轮允许静默多久：
     *   - 首帧之前用 firstContentTimeoutMs（默认 min(90s, idleTimeoutMs)）：
     *     拿到 200 却久久没有任何有效模型进展，是上游「接了单没排上」的排队态；
     *   - 首帧之后用 idleTimeoutMs（300s）：仅当真实产生模型进展时重置，
     *     心跳注释/空行/skip 帧/残缺 UTF-8 分片绝不续命。
     */
    const armIdle = (deadlineMs = idleTimeoutMs) => {
      clearTimeout(idleTimer.current);
      const dueAt = performance.now() + deadlineMs;
      idleTimer.current = setTimeout(() => {
        // ⚠️ 关键：必须**先给客户端一个明确结果**，再收摊。
        // 只设 clientGone 会让后续所有 write 被跳过，客户端一个字节都收不到
        // → 界面永久转圈（表现为"卡住"，比报错更难排查）。
        idleFired = true;
        trace('idle-watchdog-fired', {
          ms: Date.now() - reqT0,
          deadlineMs,
          watchdogDelayMs: Math.max(0, performance.now() - dueAt),
          ...streamDiagnostics(),
        });
        // 看门狗一到就把失败记进指标：即便随后的收尾（告知客户端 + abort）
        // 又拖住，这次事故也必须出现在成功率里。
        recordChat({
          ok: false,
          code: 'IDLE_TIMEOUT',
          stage: 'stream',
          ttftMs: firstContentAt === null ? null : firstContentAt - reqT0,
          outputChars,
        });
        if (!res.writableEnded) {
          try {
            res.write(
              `data: ${JSON.stringify({
                error: {
                  // DSH pi-ai 按错误消息识别 TIMEOUT，由宿主策略控制重试。
                  message: `upstream idle timeout: no data for ${deadlineMs}ms`,
                  type: 'api_error',
                },
              })}\n\n`,
            );
            res.write(SSE_DONE);
          } catch {
            /* 客户端已断开 */
          }
        }
        clientGone = true;
        try {
          upstreamAbort.abort('upstream idle timeout');
        } catch {
          /* 已中止 */
        }
      }, deadlineMs);
    };

    const reader =
      upstream.body !== null &&
      upstream.body !== undefined &&
      typeof upstream.body.getReader === 'function'
        ? upstream.body.getReader()
        : null;
    let eof = reader === null;
    const readNext = () => {
      if (upstreamAbort.signal.aborted) {
        return Promise.reject(
          upstreamAbort.signal.reason instanceof Error
            ? upstreamAbort.signal.reason
            : new Error(String(upstreamAbort.signal.reason ?? 'aborted')),
        );
      }
      return new Promise((resolve, reject) => {
        const onAbort = () => {
          reject(
            upstreamAbort.signal.reason instanceof Error
              ? upstreamAbort.signal.reason
              : new Error(String(upstreamAbort.signal.reason ?? 'aborted')),
          );
        };
        upstreamAbort.signal.addEventListener('abort', onAbort, { once: true });
        const pending = reader.read();
        pending.then(
          (result) => {
            upstreamAbort.signal.removeEventListener('abort', onAbort);
            resolve(result);
          },
          (err) => {
            upstreamAbort.signal.removeEventListener('abort', onAbort);
            reject(err);
          },
        );
        pending.catch(() => {});
      });
    };

    try {
      eventLoopDelay.enable();
      // 首帧预算更紧：排队态的 200 会先到、随后长时间零有效进展。
      armIdle(firstContentTimeoutMs);
      while (reader !== null && !clientGone && !parser.done) {
        const { value, done } = await readNext();
        if (done) {
          eof = true;
          break;
        }
        if (clientGone) break;
        const byteLength = value?.byteLength ?? 0;
        lastChunkAt = Date.now();
        upstreamChunks += 1;
        upstreamBytes += byteLength;
        if (upstreamChunks === 1) {
          trace('first-upstream-chunk', { ms: lastChunkAt - reqT0, bytes: byteLength });
        }
        const payloads = parser.push(value);
        let keepGoing = true;
        for (const payload of payloads) {
          if (!handlePayload(payload, armIdle)) {
            keepGoing = false;
            break;
          }
        }
        if (!keepGoing) break;
      }

      if (!clientGone && !parser.done) {
        for (const payload of parser.flush()) {
          if (!handlePayload(payload, armIdle)) break;
        }
      }

      // 收尾：无论上游是否给了 finish_reason，都要给下游一个明确的结束帧，
      // 否则 pi-ai 会一直等下去（"挂起"）。
      //
      // 例外一：上游已在流内报错（errored）——**不得**补正常收尾帧，否则下游
      //   会把「错误」误读成「正常结束但无内容」，真实原因被 EMPTY_RESPONSE
      //   之类的通用错误覆盖。只补一个 [DONE] 终止读取。
      // 例外二：看门狗已触发（idleFired）——它已经写过错误帧 + [DONE]，
      //   此处 `clientGone` 为 true 因而整体跳过，不会再补正常帧。
      if (!clientGone) {
        if (errored) {
          write(SSE_DONE);
        } else {
          if (!finished) {
            // ⚠️ 上游没给 finish 帧就结束了：这是**被截断**的回合，不是正常收尾。
            // 补一个 `stop` 会让下游把「被切断的回答」当成「模型自己讲完了」，
            // agent 循环就此静默终止——用户看到的正是「模型突然不动了」。
            //   有产出(正文/工具调用) → `length`：客户端知道被截断，可续写/重试
            //   毫无产出(只有思考)     → 错误帧 + `network_error`：让下游重试整轮
            // 两种情况都必须给下游一个明确的结束信号，不能挂起。
            if (outputChars > 0 || toolCallsEmitted) {
              trace('truncated', { ms: Date.now() - reqT0, outputChars, thinkingChars });
              write(
                encodeOpenAiChunk({
                  model: modelKey,
                  id: chunkId,
                  created,
                  finishReason: 'length',
                  usage,
                }),
              );
            } else {
              trace('empty-answer', { ms: Date.now() - reqT0, thinkingChars });
              write(
                `data: ${JSON.stringify({
                  error: {
                    message: `upstream ended without any answer (thinking ${thinkingChars} chars, no content, no tool calls)`,
                    type: 'empty_answer',
                  },
                })}\n\n`,
              );
              write(
                encodeOpenAiChunk({
                  model: modelKey,
                  id: chunkId,
                  created,
                  finishReason: 'network_error',
                  usage,
                }),
              );
            }
          } else if (usage !== null) {
            // finish 帧已经发过、usage 是随后才到的：补一帧只带 usage 的分块。
            // OpenAI 的约定是 usage 出现在最后一个 chunk 上（choices 可为空）。
            write(
              `data: ${JSON.stringify({
                id: chunkId,
                object: 'chat.completion.chunk',
                created,
                model: modelKey,
                choices: [],
                usage,
              })}\n\n`,
            );
          }
          write(SSE_DONE);
        }
      }
    } catch (error) {
      // 网络中断：不让异常穿透出去炸掉插件，给下游一个错误帧即止
      log.warn?.('dsh-qwen-connect: upstream stream interrupted', safeMessage(error));
      if (!clientGone) {
        write(`data: ${JSON.stringify({ error: { message: safeMessage(error), type: 'api_error' } })}\n\n`);
        // ⚠️ 断流也要给 finish 帧。只发错误帧 + [DONE] 时，有的下游会把「没有
        // finish_reason」当成「流异常结束但内容正常」，有的则报 EMPTY_RESPONSE；
        // 已产出内容就说 length（被截断），一个字节都没出就说 network_error。
        write(
          encodeOpenAiChunk({
            model: modelKey,
            id: chunkId,
            created,
            finishReason: outputChars > 0 || toolCallsEmitted ? 'length' : 'network_error',
            usage,
          }),
        );
        write(SSE_DONE);
      }
    } finally {
      clearTimeout(idleTimer.current);
      eventLoopDelay.disable();
      if (!eof && reader !== null) {
        await reader.cancel().catch(() => {});
      }
      if (reader !== null) {
        try {
          reader.releaseLock();
        } catch {
          /* 已释放 */
        }
      }
      const endedAt = Date.now();
      trace('stream-end', {
        ms: endedAt - reqT0,
        clientGone,
        errored,
        finished,
        idleFired,
        abortReason: upstreamAbort.signal.aborted ? safeMessage(upstreamAbort.signal.reason) : null,
        ...streamDiagnostics(),
      });
      // SSE 丢帧写入真实指标：接缝状态接口读到的 sse.droppedFrames 即最近一条流。
      try {
        metrics.recordSse({ droppedFrames: parser.droppedFrames });
      } catch {
        /* 指标绝不反过来弄挂请求 */
      }
      // 指标：每个已结束的流都记一次（成功、失败、超时、abort、空回答都算）。
      // `ok` 需要真有正文或工具调用，纯思考的空回答按失败记——这正是用户
      // 感知到的「没回答」。
      const streamOk = !errored && !idleFired && !clientGone && (outputChars > 0 || toolCallsEmitted);
      const streamCode = streamOk
        ? 'OK'
        : idleFired
          ? 'IDLE_TIMEOUT'
          : errored
            ? 'UPSTREAM_ERROR'
            : clientGone
              ? 'CLIENT_ABORT'
              : 'EMPTY_RESPONSE';
      metrics.recordStage('stream', endedAt - (firstContentAt ?? headersAt ?? reqT0));
      recordChat({
        ok: streamOk,
        code: streamCode,
        ttftMs: firstContentAt === null ? null : firstContentAt - reqT0,
        firstContentMs: firstContentAt === null ? null : firstContentAt - reqT0,
        outputChars,
      });
      // 性能采样：只在「有正文且未出错」时记录——失败请求与纯思考无正文的
      // 请求会污染速率统计（分母极小或为 0）。recordSample 内部还会再校验。
      if (firstContentAt !== null && !errored) {
        const genMs = endedAt - firstContentAt;
        recordSample({
          model: modelKey,
          ttftMs: firstContentAt - startedAt,
          charsPerSec: genMs > 0 ? (outputChars / genMs) * 1000 : 0,
          totalMs: endedAt - startedAt,
          outputChars,
        });
      }
      // 与提前返回同一契约：收尾行先落盘，再结束响应。异步刷盘不阻塞事件循环，
      // 但客户端拿到流的最后一个字节时，磁盘上必然已有这条请求的完整时间线。
      await flushTrace();
      if (!res.writableEnded) {
        try {
          res.end();
        } catch {
          /* 已关闭 */
        }
      }
    }
    } finally {
      res.off('close', markClientGone);
    }
  };
}

/** 读取请求体，带大小上限。 */
function readBody(req, limit = DEFAULT_MAX_BODY_BYTES) {
  return new Promise((resolve, reject) => {
    let size = 0;
    let settled = false;
    const parts = [];
    const finish = (fn, arg) => {
      if (settled) return;
      settled = true;
      fn(arg);
    };
    req.on('data', (chunk) => {
      if (settled) return;
      size += chunk.length;
      if (size > limit) {
        // 不用 req.destroy()：它连 socket 一起拆，413 根本发不出去，调用方
        // 只能拿到一个无信息的连接错误（旧行为）。这里只释已缓存的体，
        // 响应写完后 Node 会自动断开未读完的请求。
        parts.length = 0;
        finish(reject, new Error('request body too large'));
        return;
      }
      parts.push(chunk);
    });
    req.on('end', () => finish(resolve, Buffer.concat(parts).toString('utf8')));
    req.on('error', (error) => finish(reject, error));
    // 客户端写完一半就挂断：既不 end 也不 error。旧版本这里悬挂到进程结束，
    // 每次只留下一个 `request-in`（就是 33 条孤儿记录里那类），
    // 现在明确报错，让处理器能记下终止原因并释放 await。
    req.on('close', () => finish(reject, new Error('request body was not delivered (client closed)')));
  });
}

/** 以 OpenAI 错误信封返回。`extraHeaders` 用于 Retry-After 这类响应头。 */
function jsonError(res, status, message, type, extraHeaders = {}) {
  if (res.writableEnded) return;
  const payload = JSON.stringify({ error: { message, type } });
  try {
    res.writeHead(status, {
      'Content-Type': 'application/json; charset=utf-8',
      'Content-Length': Buffer.byteLength(payload),
      'Cache-Control': 'no-store',
      ...extraHeaders,
    });
    res.end(payload);
  } catch {
    /* 连接已断 */
  }
}

/**
 * 启动 shim 服务器，监听 `127.0.0.1` 的随机端口（自动避开 WHATWG Fetch BAD_PORTS）。
 *
 * @param {Parameters<typeof createChatShimHandler>[0]} deps
 * @returns {Promise<{ baseUrl: string, port: number, sharedSecret: string, close: () => Promise<void> }>}
 */
export async function startChatShim(deps) {
  // 共享密钥在启动时生成一次；handler 用它做进程级鉴别，
  // 返回对象把它暴露给调用方（经 resolveApiKey 喂回 pi-ai）。
  const sharedSecret = deps.sharedSecret ?? generateSharedSecret();
  const handler = createChatShimHandler({ ...deps, sharedSecret });
  const badPorts = deps.badPorts instanceof Set ? deps.badPorts : WHATWG_BAD_PORTS;
  const isBadPort =
    typeof deps.isBadPort === 'function'
      ? deps.isBadPort
      : (port) => badPorts.has(port);
  const createServer =
    typeof deps.createServer === 'function' ? deps.createServer : http.createServer;

  for (let attempt = 1; attempt <= MAX_BAD_PORT_ATTEMPTS; attempt += 1) {
    const server = createServer((req, res) => {
      if (!req.url || !req.url.startsWith(CHAT_COMPLETIONS_PATH)) {
        jsonError(res, 404, 'not found', 'invalid_request_error');
        return;
      }
      handler(req, res).catch(() => {
        jsonError(res, 500, 'internal error', 'api_error');
      });
    });

    const bound = await new Promise((resolve, reject) => {
      const onError = (error) => {
        server.off('listening', onListening);
        reject(error);
      };
      const onListening = () => {
        server.off('error', onError);
        const address = server.address();
        const port = typeof address === 'object' && address !== null ? address.port : 0;
        resolve({ server, port });
      };
      server.once('error', onError);
      server.once('listening', onListening);
      server.listen(0, '127.0.0.1');
    });

    if (isBadPort(bound.port)) {
      await new Promise((done) => bound.server.close(() => done()));
      continue;
    }

    return {
      // baseUrl 含 CHAT_COMPLETIONS_PATH 路径：历史形态，所有直接 fetch
      // shim.baseUrl 的测试与探针都依赖它。pi-ai 的 OpenAI SDK 会在其后
      // 再拼一次 /chat/completions（trace 实测
      // `/v1/chat/completions/chat/completions`），shim 的 startsWith
      // 路由会放行——虽然不优雅，但它是**实测可工作**的形态。
      // ⚠️ 修改此形状前先跑通全部测试；曾因改成 origin 形式引发回归。
      baseUrl: `http://127.0.0.1:${bound.port}${CHAT_COMPLETIONS_PATH}`,
      port: bound.port,
      // 供 pi-ai 的 resolveApiKey 使用；只应经进程内接线传递，绝不下发。
      sharedSecret,
      close: () =>
        new Promise((done) => {
          bound.server.close(() => done());
        }),
    };
  }

  throw new Error(
    `dsh-qwen-connect: failed to bind chat shim outside WHATWG bad ports after ${MAX_BAD_PORT_ATTEMPTS} attempts`,
  );
}
