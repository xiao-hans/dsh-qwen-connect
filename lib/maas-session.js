/**
 * MaaS 会话与 access token 经纪人（mint / half-TTL exchange / 身份隔离 / 防回写）。
 *
 * 零 peer 依赖纯 ESM；仅复用 `errors.js` 与 `node:crypto`。
 *
 * @module dsh-qwen-connect/maas-session
 */

import { createHash, randomUUID } from 'node:crypto';
import {
  ErrorCode,
  QwenAuthError,
  formatErrorChain,
  readBoundedResponseText,
  redactSecrets,
} from './errors.js';

export const DESKTOP_SESSIONS_PATH = '/api/desktop-sessions';
export const ACCESS_TOKEN_EXCHANGE_PATH = '/v1/access-tokens/exchange';

const MAAS_MINT_FAILED = ErrorCode.MAAS_MINT_FAILED ?? 'MAAS_MINT_FAILED';
const DEFAULT_TTL_MS = 3_600_000;
const EXCHANGE_COOLDOWN_MS = 30_000;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function stripTrailingSlashes(url) {
  return String(url ?? '').replace(/\/+$/, '');
}

function stripBaseUrlSuffix(url) {
  return stripTrailingSlashes(url).replace(/\/v1$/i, '');
}

function hashToUuid(input) {
  const hex = createHash('sha256').update(String(input)).digest('hex');
  const timeHi = `5${hex.slice(13, 16)}`;
  const clockSeqHi = ((parseInt(hex.slice(16, 18), 16) & 0x3f) | 0x80)
    .toString(16)
    .padStart(2, '0');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${timeHi}-${clockSeqHi}${hex.slice(18, 20)}-${hex.slice(20, 32)}`;
}

export function normalizeDesktopSessionUuid(sessionId) {
  if (typeof sessionId !== 'string') return null;
  const trimmed = sessionId.trim();
  if (!trimmed) return null;
  if (UUID_RE.test(trimmed)) return trimmed.toLowerCase();
  return hashToUuid(`desktop-session:${trimmed}`);
}

export function deterministicRequestId(key) {
  return hashToUuid(`req:${String(key ?? '')}`);
}

export function deterministicTurnRequestId(siteId, billingSessionId, sessionId, turn) {
  return deterministicRequestId(
    `turn:${siteId ?? ''}:${billingSessionId ?? ''}:${sessionId ?? ''}:${turn ?? ''}`,
  );
}

export function deterministicWindowRequestId(siteId, billingSessionId, mergeWindowMs, bucket) {
  return deterministicRequestId(
    `window:${siteId ?? ''}:${billingSessionId ?? ''}:${mergeWindowMs ?? ''}:${bucket ?? ''}`,
  );
}

function abortErrorFromSignal(signal) {
  if (signal?.reason instanceof Error) return signal.reason;
  if (signal?.reason !== undefined) return new DOMException(String(signal.reason), 'AbortError');
  return new DOMException('The operation was aborted', 'AbortError');
}

function raceWithSignal(promise, signal) {
  if (!signal) return promise;
  if (signal.aborted) return Promise.reject(abortErrorFromSignal(signal));
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(abortErrorFromSignal(signal));
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      (err) => {
        signal.removeEventListener('abort', onAbort);
        reject(err);
      },
    );
  });
}

function combineTimeoutAndSignal(timeoutMs, callerSignal) {
  const controller = new AbortController();
  let timer = null;
  let onCallerAbort = null;

  if (callerSignal) {
    if (callerSignal.aborted) {
      controller.abort(abortErrorFromSignal(callerSignal));
    } else {
      onCallerAbort = () => controller.abort(abortErrorFromSignal(callerSignal));
      callerSignal.addEventListener('abort', onCallerAbort, { once: true });
    }
  }

  if (Number.isFinite(timeoutMs) && timeoutMs > 0) {
    timer = setTimeout(() => {
      controller.abort(new DOMException(`Session request timed out after ${timeoutMs}ms`, 'TimeoutError'));
    }, timeoutMs);
    timer.unref?.();
  }

  return {
    signal: controller.signal,
    cleanup() {
      if (timer !== null) clearTimeout(timer);
      if (callerSignal && onCallerAbort) {
        callerSignal.removeEventListener('abort', onCallerAbort);
      }
    },
  };
}

function resolveExpiry(payload, issuedAt) {
  const expiresAtMs = Number(payload.expires_at_ms ?? payload.expiresAtMs);
  const explicitTtlMs = Number(payload.ttl_ms ?? payload.ttlMs);
  if (Number.isFinite(expiresAtMs) && expiresAtMs > 0) {
    const ttlMs =
      Number.isFinite(explicitTtlMs) && explicitTtlMs > 0
        ? Math.round(explicitTtlMs)
        : Math.max(0, expiresAtMs - issuedAt) || DEFAULT_TTL_MS;
    return { ttlMs, expiresAt: expiresAtMs };
  }
  if (Number.isFinite(explicitTtlMs) && explicitTtlMs > 0) {
    const ttlMs = Math.round(explicitTtlMs);
    return { ttlMs, expiresAt: issuedAt + ttlMs };
  }
  const expiresIn = Number(payload.expires_in ?? payload.expiresIn);
  if (Number.isFinite(expiresIn) && expiresIn > 0) {
    const ttlMs = Math.round(expiresIn * 1000);
    return { ttlMs, expiresAt: issuedAt + ttlMs };
  }
  const rawExp = payload.expires_at ?? payload.expiresAt;
  if (typeof rawExp === 'number' && Number.isFinite(rawExp) && rawExp > 0) {
    const expiresAt = rawExp < 1e12 ? rawExp * 1000 : rawExp;
    const ttlMs = Math.max(0, expiresAt - issuedAt);
    return { ttlMs: ttlMs || DEFAULT_TTL_MS, expiresAt };
  }
  if (typeof rawExp === 'string' && rawExp.trim()) {
    const parsed = Date.parse(rawExp.trim());
    if (Number.isFinite(parsed) && parsed > issuedAt) {
      return { ttlMs: parsed - issuedAt, expiresAt: parsed };
    }
  }
  return { ttlMs: DEFAULT_TTL_MS, expiresAt: issuedAt + DEFAULT_TTL_MS };
}

function stampSession(session, scopeKey, clearEpoch) {
  return {
    ...session,
    identityScopeKey: scopeKey ?? session.identityScopeKey ?? null,
    clearEpoch,
  };
}

export class MaasSessionBroker {
  constructor({
    siteId,
    getHostToken,
    buildHeaders,
    fetchForEndpoint,
    fetchImpl,
    timeoutMs = 15_000,
    now = () => Date.now(),
  } = {}) {
    this.siteId = siteId;
    this.getHostToken = getHostToken;
    this.buildHeaders = buildHeaders;
    this.fetchForEndpoint = fetchForEndpoint;
    this.fetchImpl = fetchImpl;
    this.timeoutMs = timeoutMs;
    this.now = now;

    this.cache = new Map();
    this.inFlight = new Map();
    this.exchangeInFlight = new Map();
    this.activeControllers = new Set();
    this.clearEpoch = 0;
    this.identityScopeKey = null;
    this.lastKnownBaseUrl = null;
  }

  #fetchFor(endpoint) {
    if (typeof this.fetchForEndpoint === 'function') return this.fetchForEndpoint(endpoint);
    return this.fetchImpl ?? globalThis.fetch;
  }

  #resetCaches() {
    for (const controller of this.activeControllers) {
      try {
        controller.abort(new DOMException('MaaS session reset', 'AbortError'));
      } catch {
        /* ignore */
      }
    }
    this.activeControllers.clear();
    this.cache = new Map();
    this.inFlight = new Map();
    this.exchangeInFlight = new Map();
  }

  getLastKnownBaseUrl() {
    return this.lastKnownBaseUrl;
  }

  invalidate(sessionId, credentialId) {
    const sessionKey = normalizeDesktopSessionUuid(sessionId) ?? '__default__';
    const entry = this.cache.get(sessionKey);
    if (!entry) return false;
    if (credentialId && entry.credentialId !== credentialId) return false;
    this.cache.delete(sessionKey);
    return true;
  }

  clear() {
    this.clearEpoch += 1;
    this.#resetCaches();
    this.identityScopeKey = null;
    this.lastKnownBaseUrl = null;
  }

  async mint({ endpoint, hostToken, sessionId, identityScopeKey, clearEpoch, signal } = {}) {
    const base = stripTrailingSlashes(endpoint);
    if (!base || !hostToken) {
      throw new QwenAuthError(ErrorCode.CREDENTIALS_MISSING, 'Missing host endpoint or token for MaaS mint');
    }

    const sessionUuid = normalizeDesktopSessionUuid(sessionId);
    const url = `${base}${DESKTOP_SESSIONS_PATH}`;
    const customHeaders =
      typeof this.buildHeaders === 'function'
        ? this.buildHeaders({ siteId: this.siteId, endpoint: base, token: hostToken })
        : null;
    const headers = (() => {
      const out = {};
      for (const layer of [
        { Accept: 'application/json', 'Content-Type': 'application/json' },
        customHeaders,
        { Authorization: `Bearer ${hostToken}` },
      ]) {
        if (!layer || typeof layer !== 'object' || Array.isArray(layer)) continue;
        for (const [key, value] of Object.entries(layer)) {
          if (value === undefined || value === null) continue;
          const lower = key.toLowerCase();
          for (const existingKey of Object.keys(out)) {
            if (existingKey !== key && existingKey.toLowerCase() === lower) {
              delete out[existingKey];
            }
          }
          out[key] = String(value);
        }
      }
      return out;
    })();

    const doFetch = this.#fetchFor(base);
    const { signal: combinedSignal, cleanup } = combineTimeoutAndSignal(this.timeoutMs, signal);

    try {
      const res = await doFetch(url, {
        method: 'POST',
        headers,
        body: JSON.stringify(sessionUuid ? { session_id: sessionUuid } : {}),
        signal: combinedSignal,
      });

      if (res.status === 401 || res.status === 403) {
        const bodyText = await readBoundedResponseText(res, { maxBytes: 4096, signal: combinedSignal }).catch(
          () => '',
        );
        throw new QwenAuthError(
          ErrorCode.API_UNAUTHORIZED,
          redactSecrets(`MaaS desktop session mint rejected with HTTP ${res.status}${bodyText ? `: ${bodyText}` : ''}`),
        );
      }

      if (!res.ok) {
        const bodyText = await readBoundedResponseText(res, { maxBytes: 4096, signal: combinedSignal }).catch(
          () => '',
        );
        throw new QwenAuthError(
          MAAS_MINT_FAILED,
          redactSecrets(`MaaS desktop session mint failed with HTTP ${res.status}${bodyText ? `: ${bodyText}` : ''}`),
        );
      }

      const rawText = await readBoundedResponseText(res, { maxBytes: 64 * 1024, signal: combinedSignal });
      let payload;
      try {
        payload = JSON.parse(rawText);
      } catch (cause) {
        throw new QwenAuthError(
          MAAS_MINT_FAILED,
          redactSecrets(`MaaS mint returned invalid JSON: ${formatErrorChain(cause)}`),
          { cause },
        );
      }

      const accessToken = typeof payload?.access_token === 'string' ? payload.access_token.trim() : '';
      const respSessionId = typeof payload?.session_id === 'string' ? payload.session_id.trim() : '';
      const rawBaseUrl = typeof payload?.base_url === 'string' ? payload.base_url.trim() : '';

      if (!accessToken) {
        throw new QwenAuthError(MAAS_MINT_FAILED, 'MaaS mint response missing access_token');
      }
      if (!respSessionId) {
        throw new QwenAuthError(MAAS_MINT_FAILED, 'MaaS mint response missing session_id');
      }
      if (sessionUuid && respSessionId.toLowerCase() !== sessionUuid.toLowerCase()) {
        throw new QwenAuthError(
          MAAS_MINT_FAILED,
          `MaaS mint returned mismatched session_id (expected ${sessionUuid}, got ${respSessionId})`,
        );
      }
      if (!rawBaseUrl) {
        throw new QwenAuthError(MAAS_MINT_FAILED, 'MaaS mint response missing base_url');
      }

      const baseUrl = stripBaseUrlSuffix(rawBaseUrl);
      const issuedAt = this.now();
      const { ttlMs, expiresAt } = resolveExpiry(payload, issuedAt);
      const session = {
        credentialId: randomUUID(),
        sessionId: respSessionId,
        accessToken,
        baseUrl,
        issuedAt,
        expiresAt,
        ttlMs,
        siteId: this.siteId,
        identityScopeKey: identityScopeKey ?? this.identityScopeKey ?? null,
        ...(typeof clearEpoch === 'number' ? { clearEpoch } : {}),
      };
      this.lastKnownBaseUrl = baseUrl;
      return session;
    } catch (err) {
      if (err instanceof QwenAuthError) throw err;
      throw new QwenAuthError(
        MAAS_MINT_FAILED,
        redactSecrets(`MaaS mint request failed: ${formatErrorChain(err)}`),
        { cause: err, retryable: true },
      );
    } finally {
      cleanup();
    }
  }

  async exchange({ session, signal } = {}) {
    if (!session?.baseUrl || !session?.accessToken) return 'unavailable';
    const base = stripBaseUrlSuffix(session.baseUrl);
    const url = `${base}${ACCESS_TOKEN_EXCHANGE_PATH}`;
    const doFetch = this.#fetchFor(base);
    const { signal: combinedSignal, cleanup } = combineTimeoutAndSignal(this.timeoutMs, signal);

    try {
      const res = await doFetch(url, {
        method: 'POST',
        headers: {
          Accept: 'application/json',
          'Content-Type': 'application/json',
          Authorization: `Bearer ${session.accessToken}`,
        },
        body: JSON.stringify({ ttl_ms: session.ttlMs, session_id: session.sessionId }),
        signal: combinedSignal,
      });

      if (res.status === 401) return 'rejected';
      if (!res.ok) return 'unavailable';

      const rawText = await readBoundedResponseText(res, { maxBytes: 64 * 1024, signal: combinedSignal });
      let payload;
      try {
        payload = JSON.parse(rawText);
      } catch {
        return 'unavailable';
      }

      const accessToken = typeof payload?.access_token === 'string' ? payload.access_token.trim() : '';
      if (!accessToken) return 'unavailable';

      const nextBaseUrl =
        typeof payload?.base_url === 'string' && payload.base_url.trim()
          ? stripBaseUrlSuffix(payload.base_url)
          : base;
      const issuedAt = this.now();
      const { ttlMs, expiresAt } = resolveExpiry(payload, issuedAt);
      const nextSession = {
        credentialId: randomUUID(),
        sessionId:
          typeof payload?.session_id === 'string' && payload.session_id.trim()
            ? payload.session_id.trim()
            : session.sessionId,
        accessToken,
        baseUrl: nextBaseUrl,
        issuedAt,
        expiresAt,
        ttlMs,
        siteId: this.siteId,
        identityScopeKey: session.identityScopeKey,
      };
      this.lastKnownBaseUrl = nextBaseUrl;
      return nextSession;
    } catch {
      return 'unavailable';
    } finally {
      cleanup();
    }
  }

  async acquire({
    sessionId,
    rejectedCredentialId,
    expectedIdentityScopeKey,
    expectedClearEpoch,
    signal,
  } = {}) {
    if (signal?.aborted) throw abortErrorFromSignal(signal);
    if (expectedClearEpoch !== undefined && this.clearEpoch !== expectedClearEpoch) {
      throw new QwenAuthError('AUTH_SUPERSEDED', 'MaaS session cleared before retry');
    }
    const startClearEpoch = this.clearEpoch;
    const auth = await this.getHostToken?.({ signal });
    if (signal?.aborted) throw abortErrorFromSignal(signal);
    if (this.clearEpoch !== startClearEpoch) {
      throw new QwenAuthError('AUTH_SUPERSEDED', 'MaaS session cleared during auth resolution');
    }
    if (!auth || !auth.token || !auth.endpoint) {
      throw new QwenAuthError(ErrorCode.CREDENTIALS_MISSING, 'Missing host token for MaaS session');
    }
    if (
      expectedIdentityScopeKey !== undefined &&
      (auth.identityScopeKey ?? null) !== expectedIdentityScopeKey
    ) {
      throw new QwenAuthError('AUTH_SUPERSEDED', 'Account identity changed before retry');
    }

    if (auth.identityScopeKey !== undefined && auth.identityScopeKey !== this.identityScopeKey) {
      this.#resetCaches();
      this.identityScopeKey = auth.identityScopeKey;
    }

    // Capture current cache instances to prevent stale pre-clear writes.
    const activeCache = this.cache;
    const activeInFlight = this.inFlight;
    const activeExchangeInFlight = this.exchangeInFlight;
    const resolvedScopeKey = auth.identityScopeKey ?? this.identityScopeKey ?? null;

    const sessionUuid = normalizeDesktopSessionUuid(sessionId);
    const sessionKey = sessionUuid ?? '__default__';

    let entry = activeCache.get(sessionKey);
    if (rejectedCredentialId && entry && entry.credentialId === rejectedCredentialId) {
      activeCache.delete(sessionKey);
      entry = undefined;
    }

    const nowMs = this.now();
    if (entry && entry.session.expiresAt > nowMs) {
      const age = nowMs - entry.session.issuedAt;
      const needsExchange =
        entry.session.ttlMs > 0 &&
        age >= entry.session.ttlMs / 2 &&
        nowMs >= entry.exchangeCooldownUntil;

      if (!needsExchange) return stampSession(entry.session, resolvedScopeKey, startClearEpoch);

      let exchangePromise = activeExchangeInFlight.get(sessionKey);
      if (!exchangePromise) {
        const exchangeController = new AbortController();
        this.activeControllers.add(exchangeController);
        exchangePromise = this.exchange({
          session: entry.session,
          signal: exchangeController.signal,
        }).finally(() => {
          this.activeControllers.delete(exchangeController);
          if (activeExchangeInFlight.get(sessionKey) === exchangePromise) {
            activeExchangeInFlight.delete(sessionKey);
          }
        });
        exchangePromise.catch(() => {});
        activeExchangeInFlight.set(sessionKey, exchangePromise);
      }

      const exchanged = await raceWithSignal(exchangePromise, signal);
      if (this.clearEpoch !== startClearEpoch || this.cache !== activeCache) {
        throw new QwenAuthError('AUTH_SUPERSEDED', 'MaaS session cleared or switched during exchange');
      }
      if (exchanged && typeof exchanged === 'object' && exchanged.accessToken) {
        if (this.cache === activeCache) {
          activeCache.set(sessionKey, {
            credentialId: exchanged.credentialId,
            session: exchanged,
            exchangeCooldownUntil: 0,
          });
        }
        return stampSession(exchanged, resolvedScopeKey, startClearEpoch);
      }

      if (exchanged === 'unavailable') {
        if (this.cache === activeCache) {
          const current = activeCache.get(sessionKey);
          if (current && current.credentialId === entry.credentialId) {
            current.exchangeCooldownUntil = this.now() + EXCHANGE_COOLDOWN_MS;
          }
        }
        return stampSession(entry.session, resolvedScopeKey, startClearEpoch);
      }

      // exchanged === 'rejected': drop cached entry and fall through to mint
      if (this.cache === activeCache) {
        const current = activeCache.get(sessionKey);
        if (current && current.credentialId === entry.credentialId) {
          activeCache.delete(sessionKey);
        }
      }
    }

    let mintPromise = activeInFlight.get(sessionKey);
    if (!mintPromise) {
      const mintController = new AbortController();
      this.activeControllers.add(mintController);
      mintPromise = this.mint({
        endpoint: auth.endpoint,
        hostToken: auth.token,
        sessionId: sessionUuid,
        identityScopeKey: resolvedScopeKey,
        clearEpoch: startClearEpoch,
        signal: mintController.signal,
      })
        .then((session) => {
          if (this.cache === activeCache) {
            activeCache.set(sessionKey, {
              credentialId: session.credentialId,
              session,
              exchangeCooldownUntil: 0,
            });
          }
          return session;
        })
        .finally(() => {
          this.activeControllers.delete(mintController);
          if (activeInFlight.get(sessionKey) === mintPromise) {
            activeInFlight.delete(sessionKey);
          }
        });
      mintPromise.catch(() => {});
      activeInFlight.set(sessionKey, mintPromise);
    }

    const minted = await raceWithSignal(mintPromise, signal);
    if (this.clearEpoch !== startClearEpoch || this.cache !== activeCache) {
      throw new QwenAuthError('AUTH_SUPERSEDED', 'MaaS session cleared or switched during mint');
    }
    return stampSession(minted, resolvedScopeKey, startClearEpoch);
  }
}
