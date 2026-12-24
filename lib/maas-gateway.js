/**
 * MaaS SSE 有界解析器、真进展看门狗迭代器与 ModelGateway。
 *
 * 零 peer 依赖纯 ESM；仅复用 `errors.js`、`maas-drivers.js`、`maas-session.js`。
 *
 * @module dsh-qwen-connect/maas-gateway
 */

import {
  ErrorCode,
  QwenAuthError,
  formatErrorChain,
  readBoundedResponseText,
  redactSecrets,
} from './errors.js';
import { driverForProtocol } from './maas-drivers.js';
import { deterministicRequestId } from './maas-session.js';
import { mergeHeadersCaseInsensitive } from './site-headers.js';
import { parseRetryAfterHeader } from './upstream-errors.js';

export const MAX_SSE_EVENT_BYTES = 8 * 1024 * 1024;
export const DEFAULT_HEADER_TIMEOUT_MS = 180_000;
export const DEFAULT_FIRST_CONTENT_TIMEOUT_MS = 90_000;
export const DEFAULT_IDLE_TIMEOUT_MS = 300_000;
export const DEFAULT_ERROR_BODY_TIMEOUT_MS = 10_000;

const SSE_OVERFLOW = ErrorCode.SSE_OVERFLOW ?? 'SSE_OVERFLOW';
const STREAM_TIMEOUT = ErrorCode.STREAM_TIMEOUT ?? 'STREAM_TIMEOUT';

function stripTrailingSlashes(url) {
  return String(url ?? '').replace(/\/+$/, '');
}

function utf8Bytes(str) {
  return Buffer.byteLength(str, 'utf8');
}

function abortErrorFromSignal(signal) {
  if (signal?.reason instanceof Error) return signal.reason;
  if (signal?.reason !== undefined) return new DOMException(String(signal.reason), 'AbortError');
  return new DOMException('The operation was aborted', 'AbortError');
}

export class MaasSseParser {
  constructor(options = {}) {
    this.maxEventBytes =
      Number.isFinite(options.maxEventBytes) && options.maxEventBytes > 0
        ? Math.floor(options.maxEventBytes)
        : MAX_SSE_EVENT_BYTES;
    this.decoder = new TextDecoder('utf-8');
    this.tailBuffer = '';
    this.eventType = '';
    this.dataLines = [];
    this.eventBytes = 0;
    this.done = false;
  }

  #clearBuffers() {
    this.tailBuffer = '';
    this.eventType = '';
    this.dataLines = [];
    this.eventBytes = 0;
  }

  #checkOverflow(extraBytes) {
    if (extraBytes > this.maxEventBytes) {
      this.#clearBuffers();
      throw new QwenAuthError(
        SSE_OVERFLOW,
        `SSE event buffer exceeded limit of ${this.maxEventBytes} bytes`,
      );
    }
  }

  #dispatch(out) {
    if (this.dataLines.length === 0 && !this.eventType) return;
    const data = this.dataLines.join('\n');
    const event = this.eventType;
    this.eventType = '';
    this.dataLines = [];
    this.eventBytes = 0;

    if (data.trim() === '[DONE]') {
      this.done = true;
      this.#clearBuffers();
      return;
    }
    if (data.length === 0 && !event) return;
    out.push({ event, data });
  }

  #processLine(rawLine, out) {
    if (this.done) return;
    const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
    if (line === '') {
      this.#dispatch(out);
      return;
    }
    if (line.startsWith(':')) return;

    const colon = line.indexOf(':');
    const field = colon === -1 ? line : line.slice(0, colon);
    let value = colon === -1 ? '' : line.slice(colon + 1);
    if (value.startsWith(' ')) value = value.slice(1);

    if (field === 'event') {
      this.eventType = value;
      this.eventBytes += utf8Bytes(value);
      this.#checkOverflow(this.eventBytes);
    } else if (field === 'data') {
      this.dataLines.push(value);
      this.eventBytes += utf8Bytes(value) + (this.dataLines.length > 1 ? 1 : 0);
      this.#checkOverflow(this.eventBytes);
    }
  }

  #drain(isFlush) {
    const out = [];
    let start = 0;

    while (!this.done && start < this.tailBuffer.length) {
      const nl = this.tailBuffer.indexOf('\n', start);
      if (nl === -1) break;
      const line = this.tailBuffer.slice(start, nl);
      start = nl + 1;
      this.#processLine(line, out);
    }

    if (this.done) {
      this.#clearBuffers();
      return out;
    }

    this.tailBuffer = start > 0 ? this.tailBuffer.slice(start) : this.tailBuffer;
    const tailBytes = utf8Bytes(this.tailBuffer);
    this.#checkOverflow(this.eventBytes + tailBytes);

    if (isFlush) {
      if (this.tailBuffer.length > 0) {
        const line = this.tailBuffer;
        this.tailBuffer = '';
        this.#processLine(line, out);
      }
      if (!this.done) this.#dispatch(out);
    }

    return out;
  }

  push(chunk) {
    if (this.done) return [];
    if (chunk !== undefined && chunk !== null && chunk !== '') {
      const decoded =
        typeof chunk === 'string' ? chunk : this.decoder.decode(chunk, { stream: true });
      if (decoded) {
        this.tailBuffer += decoded;
      }
    }
    return this.#drain(false);
  }

  flush() {
    if (this.done) return [];
    const rest = this.decoder.decode();
    if (rest) {
      this.#checkOverflow(utf8Bytes(this.tailBuffer) + utf8Bytes(rest) + this.eventBytes);
      this.tailBuffer += rest;
    }
    return this.#drain(true);
  }
}

export async function* iterateDriverEvents(
  response,
  driverParser,
  {
    streamAbort,
    callerSignal,
    firstContentTimeoutMs = DEFAULT_FIRST_CONTENT_TIMEOUT_MS,
    idleTimeoutMs = DEFAULT_IDLE_TIMEOUT_MS,
  } = {},
) {
  if (!response?.body || typeof response.body.getReader !== 'function') {
    throw new QwenAuthError(ErrorCode.API_ERROR, 'SSE response body is not readable');
  }

  const reader = response.body.getReader();
  const sse = new MaasSseParser();
  let sawProgress = false;
  let streamCompleted = false;
  let timer = null;
  let rejectPending = null;
  let onCallerAbort = null;

  function clearTimer() {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
  }

  function armWatchdog(ms) {
    clearTimer();
    if (!Number.isFinite(ms) || ms <= 0) return;
    timer = setTimeout(() => {
      const err = new QwenAuthError(
        STREAM_TIMEOUT,
        `Stream made no progress for ${ms}ms`,
        { retryable: true },
      );
      streamAbort?.abort(err);
      rejectPending?.(err);
    }, ms);
    timer.unref?.();
  }

  if (callerSignal) {
    if (callerSignal.aborted) {
      const err = abortErrorFromSignal(callerSignal);
      streamAbort?.abort(err);
      await Promise.resolve(reader.cancel(err)).catch(() => {});
      reader.releaseLock?.();
      throw err;
    }
    onCallerAbort = () => {
      const err = abortErrorFromSignal(callerSignal);
      streamAbort?.abort(err);
      rejectPending?.(err);
    };
    callerSignal.addEventListener('abort', onCallerAbort, { once: true });
  }

  armWatchdog(firstContentTimeoutMs);

  async function readNext() {
    return new Promise((resolve, reject) => {
      let settled = false;
      rejectPending = (err) => {
        if (settled) return;
        settled = true;
        reject(err);
      };
      reader.read().then(
        (step) => {
          if (settled) return;
          settled = true;
          rejectPending = null;
          resolve(step);
        },
        (err) => {
          if (settled) return;
          settled = true;
          rejectPending = null;
          reject(err);
        },
      );
    });
  }

  try {
    for (;;) {
      if (callerSignal?.aborted) throw abortErrorFromSignal(callerSignal);
      if (streamAbort?.signal?.aborted) throw abortErrorFromSignal(streamAbort.signal);
      const { value, done } = await readNext();
      if (done) {
        const tailFrames = sse.flush();
        for (const frame of tailFrames) {
          const events = driverParser.push(frame);
          if (Array.isArray(events) && events.length > 0) {
            sawProgress = true;
            armWatchdog(idleTimeoutMs);
            for (const ev of events) yield ev;
          }
        }
        const flushed = driverParser.flush?.() ?? [];
        for (const ev of flushed) yield ev;
        streamCompleted = true;
        break;
      }

      const frames = sse.push(value);
      let parserDone = false;
      for (const frame of frames) {
        const events = driverParser.push(frame);
        if (Array.isArray(events) && events.length > 0) {
          sawProgress = true;
          armWatchdog(idleTimeoutMs);
          for (const ev of events) yield ev;
        }
        if (driverParser.isDone?.()) {
          parserDone = true;
          break;
        }
      }

      if (sse.done || parserDone) {
        const flushed = driverParser.flush?.() ?? [];
        for (const ev of flushed) yield ev;
        break;
      }
    }
  } finally {
    clearTimer();
    rejectPending = null;
    if (callerSignal && onCallerAbort) {
      callerSignal.removeEventListener('abort', onCallerAbort);
    }
    if (!streamCompleted) {
      await Promise.resolve(reader.cancel('stream closed')).catch(() => {});
    }
    try {
      reader.releaseLock?.();
    } catch {
      /* ignore */
    }
    // Reference sawProgress explicitly so unused lint stays clean
    void sawProgress;
  }
}

export class ModelGateway {
  constructor({
    siteId,
    sessionBroker,
    transport,
    buildMaasHeaders,
    requestTimeoutMs = 15_000,
  } = {}) {
    this.siteId = siteId;
    this.sessionBroker = sessionBroker;
    this.transport = transport;
    this.buildMaasHeaders = buildMaasHeaders;
    this.requestTimeoutMs = requestTimeoutMs;
    this._lastBaseUrl = null;
  }

  get lastBaseUrl() {
    return this._lastBaseUrl ?? this.sessionBroker?.getLastKnownBaseUrl?.() ?? null;
  }

  #fetchFor(endpoint) {
    if (typeof this.transport?.forEndpoint === 'function') {
      return this.transport.forEndpoint(endpoint);
    }
    return globalThis.fetch;
  }

  async openModelStream(options = {}) {
    const driver = options.driver ?? driverForProtocol(options.protocol);
    const reqInput = options.request ?? options;
    const encoded = driver.encodeRequest({
      ...reqInput,
      ...(options.model ? { model: options.model } : {}),
    });
    const reqId =
      options.requestId ??
      deterministicRequestId(`${this.siteId ?? ''}:${options.sessionId ?? ''}:${Date.now()}:${Math.random()}`);
    const headerTimeoutMs = options.headerTimeoutMs ?? DEFAULT_HEADER_TIMEOUT_MS;
    const firstContentTimeoutMs =
      options.firstContentTimeoutMs ?? DEFAULT_FIRST_CONTENT_TIMEOUT_MS;
    const idleTimeoutMs = options.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS;

    let rejectedCredentialId;
    let initialIdentityScopeKey;
    let initialClearEpoch;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      if (
        attempt > 0 &&
        initialClearEpoch !== undefined &&
        typeof this.sessionBroker?.clearEpoch === 'number' &&
        this.sessionBroker.clearEpoch !== initialClearEpoch
      ) {
        throw new QwenAuthError('AUTH_SUPERSEDED', '认证状态已变更，已取消跨会话重试。');
      }
      const session = await this.sessionBroker.acquire({
        sessionId: options.sessionId,
        rejectedCredentialId,
        ...(attempt > 0 && initialIdentityScopeKey !== undefined
          ? { expectedIdentityScopeKey: initialIdentityScopeKey }
          : {}),
        ...(attempt > 0 && initialClearEpoch !== undefined
          ? { expectedClearEpoch: initialClearEpoch }
          : {}),
        signal: options.signal,
      });

      if (attempt === 0) {
        initialIdentityScopeKey = session.identityScopeKey;
        initialClearEpoch =
          typeof session.clearEpoch === 'number'
            ? session.clearEpoch
            : typeof this.sessionBroker?.clearEpoch === 'number'
              ? this.sessionBroker.clearEpoch
              : undefined;
      } else {
        if (
          (initialIdentityScopeKey !== undefined || session.identityScopeKey !== undefined) &&
          session.identityScopeKey !== initialIdentityScopeKey
        ) {
          throw new QwenAuthError('AUTH_SUPERSEDED', '账号身份已切换，已阻止跨账号重试。');
        }
        if (
          initialClearEpoch !== undefined &&
          ((typeof session.clearEpoch === 'number' && session.clearEpoch !== initialClearEpoch) ||
            (typeof this.sessionBroker?.clearEpoch === 'number' &&
              this.sessionBroker.clearEpoch !== initialClearEpoch))
        ) {
          throw new QwenAuthError('AUTH_SUPERSEDED', '认证状态已变更，已阻止跨会话重试。');
        }
      }

      const maasBaseUrl = stripTrailingSlashes(session.baseUrl);
      this._lastBaseUrl = maasBaseUrl;

      const mergedExtra = mergeHeadersCaseInsensitive(options.extraHeaders, encoded.headers);
      const extraHeaders =
        typeof this.buildMaasHeaders === 'function'
          ? this.buildMaasHeaders({
              siteId: this.siteId,
              session,
              requestId: reqId,
              protocol: driver.protocol,
              taskType: options.taskType,
              extraHeaders: mergedExtra,
            })
          : null;

      const headers = mergeHeadersCaseInsensitive(
        options.extraHeaders,
        encoded.headers,
        extraHeaders,
        {
          Accept: 'text/event-stream',
          'Content-Type': 'application/json',
          Authorization: `Bearer ${session.accessToken}`,
          'x-request-id': reqId,
        },
      );

      const streamAbort = new AbortController();
      let onCallerAbort = null;
      if (options.signal) {
        if (options.signal.aborted) {
          streamAbort.abort(abortErrorFromSignal(options.signal));
        } else {
          onCallerAbort = () => streamAbort.abort(abortErrorFromSignal(options.signal));
          options.signal.addEventListener('abort', onCallerAbort, { once: true });
        }
      }

      let headerTimer = null;
      if (Number.isFinite(headerTimeoutMs) && headerTimeoutMs > 0) {
        headerTimer = setTimeout(() => {
          streamAbort.abort(
            new QwenAuthError(
              STREAM_TIMEOUT,
              `Model stream header timed out after ${headerTimeoutMs}ms`,
              { retryable: true },
            ),
          );
        }, headerTimeoutMs);
        headerTimer.unref?.();
      }

      let res;
      try {
        const doFetch = this.#fetchFor(maasBaseUrl);
        res = await doFetch(`${maasBaseUrl}${encoded.path}`, {
          method: 'POST',
          headers,
          body: JSON.stringify(encoded.body),
          signal: streamAbort.signal,
        });
      } catch (err) {
        if (headerTimer !== null) clearTimeout(headerTimer);
        if (options.signal && onCallerAbort) {
          options.signal.removeEventListener('abort', onCallerAbort);
        }
        if (err instanceof QwenAuthError) throw err;
        throw new QwenAuthError(
          ErrorCode.API_ERROR,
          redactSecrets(`MaaS stream open failed: ${formatErrorChain(err)}`),
          { cause: err, retryable: true },
        );
      } finally {
        if (headerTimer !== null) clearTimeout(headerTimer);
        if (options.signal && onCallerAbort) {
          options.signal.removeEventListener('abort', onCallerAbort);
        }
      }

      if (res.status === 401) {
        await Promise.resolve(res.body?.cancel?.('unauthorized')).catch(() => {});
        if (attempt === 0) {
          if (
            initialClearEpoch !== undefined &&
            typeof this.sessionBroker?.clearEpoch === 'number' &&
            this.sessionBroker.clearEpoch !== initialClearEpoch
          ) {
            throw new QwenAuthError('AUTH_SUPERSEDED', '认证状态已变更，已取消跨会话重试。');
          }
          rejectedCredentialId = session.credentialId;
          continue;
        }
        throw new QwenAuthError(
          ErrorCode.API_UNAUTHORIZED,
          `MaaS stream rejected with HTTP 401 after retry`,
        );
      }

      if (!res.ok) {
        if (options.signal?.aborted) {
          await Promise.resolve(res.body?.cancel?.('aborted')).catch(() => {});
          throw abortErrorFromSignal(options.signal);
        }
        const errorBodyTimeoutMs =
          options.errorBodyTimeoutMs ?? DEFAULT_ERROR_BODY_TIMEOUT_MS;
        const bodyAbort = new AbortController();
        let onBodyCallerAbort = null;
        if (options.signal) {
          onBodyCallerAbort = () => bodyAbort.abort(abortErrorFromSignal(options.signal));
          options.signal.addEventListener('abort', onBodyCallerAbort, { once: true });
        }
        let bodyTimer = null;
        if (Number.isFinite(errorBodyTimeoutMs) && errorBodyTimeoutMs > 0) {
          bodyTimer = setTimeout(() => {
            bodyAbort.abort(
              new QwenAuthError(
                STREAM_TIMEOUT,
                `Model stream error body timed out after ${errorBodyTimeoutMs}ms`,
                { retryable: true },
              ),
            );
          }, errorBodyTimeoutMs);
          bodyTimer.unref?.();
        }
        let errText = '';
        try {
          errText = await readBoundedResponseText(res, {
            maxBytes: 64 * 1024,
            signal: bodyAbort.signal,
          });
        } catch {
          errText = '';
        } finally {
          if (bodyTimer !== null) clearTimeout(bodyTimer);
          if (options.signal && onBodyCallerAbort) {
            options.signal.removeEventListener('abort', onBodyCallerAbort);
          }
        }
        if (options.signal?.aborted) {
          await Promise.resolve(res.body?.cancel?.('aborted')).catch(() => {});
          throw abortErrorFromSignal(options.signal);
        }
        if (bodyAbort.signal.aborted) {
          await Promise.resolve(res.body?.cancel?.('error-body-timeout')).catch(() => {});
        }
        const retryAfterMs = parseRetryAfterHeader(res.headers?.get?.('retry-after'));
        const err = new QwenAuthError(
          ErrorCode.API_ERROR,
          redactSecrets(`MaaS stream failed with HTTP ${res.status}${errText ? `: ${errText}` : ''}`),
          { retryable: res.status >= 500 || res.status === 429 },
        );
        err.status = res.status;
        err.responseText = errText;
        if (retryAfterMs !== null && retryAfterMs !== undefined) err.retryAfterMs = retryAfterMs;
        throw err;
      }

      const driverParser = driver.createStreamParser({
        statelessReasoningSummary: Boolean(
          reqInput.statelessReasoningSummary ?? reqInput.modelMeta?.statelessReasoningSummary,
        ),
        responsesReasoningText: Boolean(
          reqInput.responsesReasoningText ?? reqInput.modelMeta?.responsesReasoningText,
        ),
      });

      return {
        response: res,
        requestId: reqId,
        maasBaseUrl,
        events: iterateDriverEvents(res, driverParser, {
          streamAbort,
          callerSignal: options.signal,
          firstContentTimeoutMs,
          idleTimeoutMs,
        }),
      };
    }

    throw new QwenAuthError(ErrorCode.API_UNAUTHORIZED, 'MaaS stream rejected with HTTP 401');
  }

  async ping(signal, { endpoint, hasCredential, pingTimeoutMs = 8_000 } = {}) {
    const target = stripTrailingSlashes(endpoint ?? this.lastBaseUrl);
    if (!target) {
      return { ok: false, reason: 'missing_endpoint', hasCredential: Boolean(hasCredential), latencyMs: 0 };
    }

    const startedAt = Date.now();
    const controller = new AbortController();
    let onCallerAbort = null;
    if (signal) {
      if (signal.aborted) {
        controller.abort(abortErrorFromSignal(signal));
      } else {
        onCallerAbort = () => controller.abort(abortErrorFromSignal(signal));
        signal.addEventListener('abort', onCallerAbort, { once: true });
      }
    }
    const timer = setTimeout(() => {
      controller.abort(new DOMException(`Ping timed out after ${pingTimeoutMs}ms`, 'TimeoutError'));
    }, pingTimeoutMs);
    timer.unref?.();

    try {
      const doFetch = this.#fetchFor(target);
      const res = await doFetch(target, { method: 'HEAD', signal: controller.signal });
      return {
        ok: res.status < 500,
        status: res.status,
        hasCredential: Boolean(hasCredential),
        latencyMs: Math.max(0, Date.now() - startedAt),
      };
    } catch (err) {
      return {
        ok: false,
        error: redactSecrets(formatErrorChain(err)),
        hasCredential: Boolean(hasCredential),
        latencyMs: Math.max(0, Date.now() - startedAt),
      };
    } finally {
      clearTimeout(timer);
      if (signal && onCallerAbort) signal.removeEventListener('abort', onCallerAbort);
    }
  }

  clear() {
    this._lastBaseUrl = null;
    this.sessionBroker?.clear?.();
  }
}
