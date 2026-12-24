/**
 * 单站点认证管理器（严格实现做法 2）：
 *   1. `store.read(siteId)` 有托管凭据 → 串行按需续期（只写回 `store`，绝不碰 `auth-v2.dat`）；
 *   2. 无托管凭据且 `siteId === 'cn'` 且未暂停复用本机 App 且存在 `desktopSeam` → 读本机 App；
 *   3. 否则抛 `CREDENTIALS_MISSING`（并保留脱敏 `desktopAppError`）。
 *
 * @module dsh-qwen-connect/site-auth
 */

import {
  QwenAuthError,
  ErrorCode,
  formatErrorChain,
  redactSecrets,
} from './errors.js';
import {
  SITE_CN,
  normalizeGatewayOrigin,
  normalizeSiteId,
  siteOf,
} from './sites.js';
import {
  relaxTlsForVpc,
  resolveGatewayEndpoint,
} from './endpoint.js';
import {
  computeRefreshSkewMs,
  isManagedTokenExpired,
  normalizeManagedCredential,
} from './credential-store.js';
import {
  createDeviceLoginSession,
  exchangePersonalAccessToken,
  refreshManagedDeviceToken,
} from './device-auth.js';
import {
  fetchAccountIdentity,
  fetchAuthIdentities,
  switchAuthIdentity,
} from './identities.js';

const COOLDOWN_MS = 5 * 60_000;
const PROACTIVE_FALLBACK_MIN_REMAINING_MS = 60_000;

function safeErrMessage(error) {
  return redactSecrets(formatErrorChain(error) || (error instanceof Error ? error.message : String(error)));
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

function publicAccountSummary(credential) {
  if (!credential) return undefined;
  return {
    name: credential.user?.name ?? null,
    email: credential.user?.email ?? null,
    accountTarget: credential.accountTarget ?? 'c',
    organizationName: credential.user?.organizationName ?? null,
    teamId: credential.teamId ?? null,
  };
}

/**
 * 创建单站点认证管理器。
 *
 * @param {{
 *   siteId?: string,
 *   store: { read: Function, write: Function, clear: Function, update?: Function },
 *   isDesktopReusePaused?: (siteId: string) => boolean,
 *   setDesktopReusePaused?: (siteId: string, paused: boolean) => any,
 *   desktopSeam?: { getValidCredential?: Function },
 *   fetchForEndpoint?: (endpoint: string) => typeof fetch,
 *   machineIdPath?: string,
 *   requestTimeoutMs?: number,
 *   logger?: { warn?: Function, info?: Function, debug?: Function },
 *   onAuthChanged?: (event: any) => any,
 *   now?: () => number,
 * }} options
 */
export function createSiteAuthManager(options) {
  const site = siteOf(normalizeSiteId(options?.siteId ?? SITE_CN));
  const resolvedSiteId = site.id;
  const store = options.store;
  const isDesktopReusePaused = options.isDesktopReusePaused;
  const setDesktopReusePaused = options.setDesktopReusePaused;
  const desktopSeam = options.desktopSeam;
  const fetchImplFor =
    typeof options.fetchForEndpoint === 'function'
      ? options.fetchForEndpoint
      : (endpoint) => relaxTlsForVpc(endpoint);
  const machineIdPath = options.machineIdPath;
  const requestTimeoutMs = options.requestTimeoutMs ?? 15_000;
  const logger = options.logger;
  const onAuthChanged = options.onAuthChanged;
  const currentNow = typeof options.now === 'function' ? options.now : () => Date.now();

  let lastDesktopAppError = null;
  let inFlightRefresh = null;
  const proactiveCooldown = new Map();
  const rejectedCooldown = new Map();
  let activeLogin = null;
  let browserLoginEpoch = 0;
  let authEpoch = 0;
  const activeMutationControllers = new Set();
  let disposed = false;
  let pendingWriteChain = Promise.resolve();
  let loginStatus = {
    phase: 'idle',
    siteId: resolvedSiteId,
    siteLabel: site.label,
  };

  function createSupersededError() {
    return new QwenAuthError('AUTH_SUPERSEDED', '认证操作已被更新的登录或退出操作取消。');
  }

  function linkMutationSignal(callerSignal) {
    const controller = new AbortController();
    activeMutationControllers.add(controller);
    let onCallerAbort = null;
    if (callerSignal) {
      if (callerSignal.aborted) {
        controller.abort(callerSignal.reason);
      } else {
        onCallerAbort = () => controller.abort(callerSignal.reason);
        callerSignal.addEventListener('abort', onCallerAbort, { once: true });
      }
    }
    return {
      signal: controller.signal,
      cleanup() {
        activeMutationControllers.delete(controller);
        if (callerSignal && onCallerAbort) {
          callerSignal.removeEventListener('abort', onCallerAbort);
        }
      },
    };
  }

  function inCooldown(map, key, ts) {
    if (!key) return false;
    const at = map.get(key);
    if (at === undefined) return false;
    if (ts - at < COOLDOWN_MS) return true;
    map.delete(key);
    return false;
  }

  function rememberCooldown(map, key, ts) {
    if (!key) return;
    map.set(key, ts);
    while (map.size > 32) {
      map.delete(map.keys().next().value);
    }
  }

  function notifyChanged(event) {
    if (typeof onAuthChanged !== 'function') return;
    try {
      onAuthChanged(event);
    } catch (error) {
      logger?.warn?.('dsh-qwen-connect: onAuthChanged callback failed', safeErrMessage(error));
    }
  }

  async function backfillTeamIdIfMissing(credential, endpoint, signal) {
    if (!credential || credential.accountTarget !== 'biz' || credential.teamId) {
      return credential;
    }
    try {
      const snapshot = await fetchAccountIdentity({
        siteId: resolvedSiteId,
        endpoint,
        token: credential.token,
        fetchImpl: fetchImplFor(endpoint),
        timeoutMs: requestTimeoutMs,
        signal,
      });
      const resolvedTeamId = snapshot.teamId ?? snapshot.organizationId ?? null;
      if (!resolvedTeamId && !snapshot.organizationName && !snapshot.name) return credential;
      return normalizeManagedCredential(
        {
          ...credential,
          teamId: resolvedTeamId ?? credential.teamId,
          user: {
            ...credential.user,
            organizationId: snapshot.organizationId ?? credential.user?.organizationId ?? null,
            organizationName: snapshot.organizationName ?? credential.user?.organizationName ?? null,
            name: snapshot.name ?? credential.user?.name ?? null,
          },
        },
        resolvedSiteId,
      );
    } catch (error) {
      logger?.debug?.('dsh-qwen-connect: teamId backfill skipped', safeErrMessage(error));
      return credential;
    }
  }

  async function enqueueStoreWrite(fn) {
    const task = pendingWriteChain.then(fn);
    pendingWriteChain = task.then(() => undefined, () => undefined);
    return task;
  }

  async function ensureManagedFresh(managed, opts = {}) {
    if (opts.signal?.aborted) throw abortErrorFromSignal(opts.signal);
    const startEpoch = typeof opts.readEpoch === 'number' ? opts.readEpoch : authEpoch;
    if (disposed || startEpoch !== authEpoch) throw createSupersededError();

    const ts = currentNow();
    const skewMs = computeRefreshSkewMs(managed);
    const needsRefresh = opts.forceRefresh === true || isManagedTokenExpired(managed, skewMs, ts);
    if (!needsRefresh) return managed;

    const expiresAtMs = managed.expiresAt ? Date.parse(managed.expiresAt) : Number.NaN;
    const remainingMs = Number.isFinite(expiresAtMs) ? expiresAtMs - ts : Number.NEGATIVE_INFINITY;
    const canProactiveFallback =
      opts.forceRefresh !== true &&
      Number.isFinite(expiresAtMs) &&
      remainingMs > PROACTIVE_FALLBACK_MIN_REMAINING_MS;

    if (!managed.refreshToken) {
      if (canProactiveFallback) return managed;
      throw new QwenAuthError(
        ErrorCode.TOKEN_EXPIRED_NO_REFRESH,
        `登录已过期（expiresAt=${managed.expiresAt ?? 'unknown'}）且凭据中没有 refresh token。`,
      );
    }

    if (
      canProactiveFallback &&
      (inCooldown(proactiveCooldown, managed.refreshToken, ts) ||
        inCooldown(rejectedCooldown, managed.refreshToken, ts))
    ) {
      return managed;
    }

    if (!canProactiveFallback && inCooldown(rejectedCooldown, managed.refreshToken, ts)) {
      throw new QwenAuthError(
        ErrorCode.REFRESH_REJECTED,
        '托管凭据续期请求刚被拒绝，冷却期内不再重试；请稍后重试或重新登录。',
      );
    }

    if (inFlightRefresh) {
      try {
        const result = await raceWithSignal(inFlightRefresh, opts.signal);
        if (disposed || startEpoch !== authEpoch) throw createSupersededError();
        return result;
      } catch (err) {
        if (opts.signal?.aborted) throw abortErrorFromSignal(opts.signal);
        if (err?.code === 'AUTH_SUPERSEDED' || disposed || startEpoch !== authEpoch) {
          throw createSupersededError();
        }
        if (canProactiveFallback) return managed;
        throw err;
      }
    }

    // 单飞续期不绑定单个调用方 signal，避免调用方取消连坐并发请求并丢失已轮换 refreshToken
    const linked = linkMutationSignal(undefined);
    const refreshPromise = (async () => {
      try {
        if (disposed || startEpoch !== authEpoch || linked.signal.aborted) {
          throw createSupersededError();
        }
        const latest = await store.read(resolvedSiteId);
        // 凭据已清空或 authEpoch 已推进时，绝不回退到旧快照 managed
        if (!latest || disposed || startEpoch !== authEpoch || linked.signal.aborted) {
          throw createSupersededError();
        }
        if (latest.token !== managed.token && latest.refreshToken !== managed.refreshToken) {
          if (!isManagedTokenExpired(latest, computeRefreshSkewMs(latest), currentNow())) {
            return latest;
          }
          if (latest.user?.id && managed.user?.id && latest.user.id !== managed.user.id) {
            throw createSupersededError();
          }
        }
        const target = latest;
        const endpoint = resolveGatewayEndpoint(target, resolvedSiteId);
        const refreshed = await refreshManagedDeviceToken({
          siteId: resolvedSiteId,
          endpoint,
          credential: target,
          fetchImpl: fetchImplFor(endpoint),
          timeoutMs: requestTimeoutMs,
          signal: linked.signal,
          now: ts,
        });
        if (disposed || startEpoch !== authEpoch || linked.signal.aborted) {
          throw createSupersededError();
        }
        const merged = normalizeManagedCredential(
          {
            ...target,
            token: refreshed.token,
            refreshToken: refreshed.refreshToken ?? target.refreshToken,
            expiresAt: refreshed.expiresAt ?? target.expiresAt,
            refreshTokenExpiresAt: refreshed.refreshTokenExpiresAt ?? target.refreshTokenExpiresAt,
            updatedAt: new Date(ts).toISOString(),
          },
          resolvedSiteId,
        );
        const enriched = await backfillTeamIdIfMissing(merged, endpoint, linked.signal);
        // 托管凭据续期只回写 store，绝不碰 auth-v2.dat；写入前同时校验 authEpoch 与当前凭据记录
        await enqueueStoreWrite(async () => {
          if (disposed || startEpoch !== authEpoch || linked.signal.aborted) {
            throw createSupersededError();
          }
          const currentStored = await store.read(resolvedSiteId);
          if (
            !currentStored ||
            (currentStored.token !== target.token &&
              currentStored.refreshToken !== target.refreshToken)
          ) {
            throw createSupersededError();
          }
          await store.write(resolvedSiteId, enriched);
        });
        proactiveCooldown.delete(target.refreshToken);
        rejectedCooldown.delete(target.refreshToken);
        return enriched;
      } catch (error) {
        if (
          !(error?.code === 'AUTH_SUPERSEDED' || disposed || startEpoch !== authEpoch) &&
          error instanceof QwenAuthError &&
          error.code === ErrorCode.REFRESH_REJECTED
        ) {
          rememberCooldown(rejectedCooldown, managed.refreshToken, ts);
        }
        throw error;
      } finally {
        linked.cleanup();
        if (inFlightRefresh === refreshPromise) inFlightRefresh = null;
      }
    })();
    refreshPromise.catch(() => {});

    inFlightRefresh = refreshPromise;
    try {
      const result = await raceWithSignal(refreshPromise, opts.signal);
      if (disposed || startEpoch !== authEpoch) {
        throw createSupersededError();
      }
      return result;
    } catch (error) {
      if (opts.signal?.aborted) {
        throw abortErrorFromSignal(opts.signal);
      }
      if (error?.code === 'AUTH_SUPERSEDED' || disposed || startEpoch !== authEpoch) {
        throw createSupersededError();
      }
      if (
        canProactiveFallback &&
        error instanceof QwenAuthError &&
        (error.code === ErrorCode.REFRESH_NETWORK || error.code === ErrorCode.REFRESH_REJECTED)
      ) {
        rememberCooldown(proactiveCooldown, managed.refreshToken, ts);
        return managed;
      }
      throw error;
    }
  }

  async function resolveAuth(opts = {}) {
    const readEpoch = authEpoch;
    const managed = await store.read(resolvedSiteId);
    if (disposed || readEpoch !== authEpoch) {
      throw createSupersededError();
    }
    if (managed) {
      const fresh = await ensureManagedFresh(managed, { ...opts, readEpoch });
      const gatewayOrigin = resolveGatewayEndpoint(fresh, resolvedSiteId);
      return {
        credential: fresh,
        authSource: fresh.loginMethod,
        gatewayOrigin,
        siteId: resolvedSiteId,
      };
    }

    const paused = isDesktopReusePaused?.(SITE_CN) === true;
    if (
      resolvedSiteId === SITE_CN &&
      !paused &&
      typeof desktopSeam?.getValidCredential === 'function'
    ) {
      try {
        const credential = await raceWithSignal(
          desktopSeam.getValidCredential({
            ...opts,
            readOnly: true,
            allowRefresh: false,
            persist: false,
          }),
          opts.signal,
        );
        if (opts.signal?.aborted) throw abortErrorFromSignal(opts.signal);
        if (disposed || readEpoch !== authEpoch) throw createSupersededError();
        lastDesktopAppError = null;
        return {
          credential,
          authSource: 'desktop-app',
          gatewayOrigin: resolveGatewayEndpoint(credential, SITE_CN),
          siteId: SITE_CN,
        };
      } catch (error) {
        if (opts.signal?.aborted) throw abortErrorFromSignal(opts.signal);
        if (disposed || readEpoch !== authEpoch) throw createSupersededError();
        const msg = safeErrMessage(error);
        lastDesktopAppError = msg;
        const wrapped = new QwenAuthError(
          ErrorCode.CREDENTIALS_MISSING,
          `本机桌面 App 凭据不可用：${msg}`,
          { cause: error },
        );
        wrapped.desktopAppError = msg;
        throw wrapped;
      }
    }

    throw new QwenAuthError(
      ErrorCode.CREDENTIALS_MISSING,
      resolvedSiteId === SITE_CN
        ? '未找到托管凭据，且本机桌面 App 凭据复用已暂停或不可用。请先登录。'
        : '国际站未登录，请通过浏览器登录或 Personal Access Token 登录。',
    );
  }

  async function hasCredential() {
    try {
      await resolveAuth();
      return true;
    } catch {
      return false;
    }
  }

  async function getAuthMeta() {
    const paused = Boolean(isDesktopReusePaused?.(resolvedSiteId));
    let managed = null;
    try {
      managed = await store.read(resolvedSiteId);
    } catch {
      managed = null;
    }
    if (managed) {
      return {
        siteId: resolvedSiteId,
        authSource: managed.loginMethod,
        gatewayOrigin: resolveGatewayEndpoint(managed, resolvedSiteId),
        desktopReusePaused: paused,
        desktopAppError: lastDesktopAppError,
        hasManagedCredential: true,
      };
    }
    const canReuseDesktop =
      resolvedSiteId === SITE_CN &&
      !paused &&
      typeof desktopSeam?.getValidCredential === 'function';
    return {
      siteId: resolvedSiteId,
      authSource: canReuseDesktop && lastDesktopAppError === null ? 'desktop-app' : null,
      gatewayOrigin: site.gateway,
      desktopReusePaused: paused,
      desktopAppError: lastDesktopAppError,
      hasManagedCredential: false,
    };
  }

  function cancelBrowserLoginOnly() {
    browserLoginEpoch += 1;
    if (activeLogin) {
      activeLogin.controller.abort();
      activeLogin = null;
    }
    loginStatus = {
      phase: 'idle',
      siteId: resolvedSiteId,
      siteLabel: site.label,
    };
  }

  function cancelAuthMutations() {
    cancelBrowserLoginOnly();
    authEpoch += 1;
    for (const controller of activeMutationControllers) {
      try {
        controller.abort();
      } catch {
        /* ignore */
      }
    }
    activeMutationControllers.clear();
  }

  function cancelBrowserLogin() {
    cancelBrowserLoginOnly();
    return { ...loginStatus };
  }

  function startBrowserLogin({ gatewayOrigin, intervalMs, timeoutMs } = {}) {
    // 启动前先归一化校验 gatewayOrigin，非法域名立即抛 INVALID_GATEWAY_ORIGIN
    const normalizedOrigin = normalizeGatewayOrigin(gatewayOrigin);
    cancelBrowserLoginOnly();
    const myBrowserEpoch = browserLoginEpoch;
    const myAuthEpoch = authEpoch;
    const controller = new AbortController();
    const session = createDeviceLoginSession({
      siteId: resolvedSiteId,
      gatewayOrigin: normalizedOrigin,
      machineIdPath,
      intervalMs,
      timeoutMs,
      perRequestTimeoutMs: requestTimeoutMs,
      fetchImpl: fetchImplFor(normalizedOrigin ?? site.gateway),
      signal: controller.signal,
    });

    loginStatus = {
      phase: 'polling',
      url: session.authUrl,
      siteId: resolvedSiteId,
      siteLabel: site.label,
      ...(normalizedOrigin ? { gatewayOrigin: normalizedOrigin } : {}),
    };

    const promise = (async () => {
      try {
        const credential = await session.waitForCredential(controller.signal);
        if (
          disposed ||
          myBrowserEpoch !== browserLoginEpoch ||
          myAuthEpoch !== authEpoch ||
          controller.signal.aborted
        ) {
          return;
        }
        await enqueueStoreWrite(async () => {
          if (
            disposed ||
            myBrowserEpoch !== browserLoginEpoch ||
            myAuthEpoch !== authEpoch ||
            controller.signal.aborted
          ) {
            return;
          }
          const endpoint = resolveGatewayEndpoint(credential, resolvedSiteId);
          const enriched = await backfillTeamIdIfMissing(credential, endpoint, controller.signal);
          if (
            disposed ||
            myBrowserEpoch !== browserLoginEpoch ||
            myAuthEpoch !== authEpoch ||
            controller.signal.aborted
          ) {
            return;
          }
          authEpoch += 1;
          await store.write(resolvedSiteId, enriched);
          if (resolvedSiteId === SITE_CN) {
            await setDesktopReusePaused?.(SITE_CN, false);
          }
          lastDesktopAppError = null;
          loginStatus = {
            phase: 'succeeded',
            url: session.authUrl,
            siteId: resolvedSiteId,
            siteLabel: site.label,
            ...(normalizedOrigin ? { gatewayOrigin: normalizedOrigin } : {}),
            account: publicAccountSummary(enriched),
          };
          notifyChanged({
            siteId: resolvedSiteId,
            authSource: enriched.loginMethod,
            action: 'login',
          });
        });
      } catch (error) {
        if (disposed || myBrowserEpoch !== browserLoginEpoch || myAuthEpoch !== authEpoch) return;
        loginStatus = {
          phase: 'error',
          url: session.authUrl,
          error: safeErrMessage(error),
          siteId: resolvedSiteId,
          siteLabel: site.label,
          ...(normalizedOrigin ? { gatewayOrigin: normalizedOrigin } : {}),
        };
      } finally {
        if (activeLogin?.controller === controller) activeLogin = null;
      }
    })();

    promise.catch(() => {});
    activeLogin = { controller, session, promise };
    return { ...loginStatus };
  }

  function getLoginStatus() {
    return { ...loginStatus };
  }

  async function loginWithPat({ personalToken, gatewayOrigin } = {}, signal) {
    const normalizedOrigin = normalizeGatewayOrigin(gatewayOrigin);
    cancelAuthMutations();
    const myEpoch = authEpoch;
    const linked = linkMutationSignal(signal);
    try {
      const credential = await exchangePersonalAccessToken({
        siteId: resolvedSiteId,
        personalToken,
        gatewayOrigin: normalizedOrigin,
        machineIdPath,
        fetchImpl: fetchImplFor(normalizedOrigin ?? site.gateway),
        timeoutMs: requestTimeoutMs,
        signal: linked.signal,
        now: currentNow(),
      });
      if (disposed || myEpoch !== authEpoch || linked.signal.aborted) {
        throw createSupersededError();
      }
      return await enqueueStoreWrite(async () => {
        if (disposed || myEpoch !== authEpoch || linked.signal.aborted) {
          throw createSupersededError();
        }
        const endpoint = resolveGatewayEndpoint(credential, resolvedSiteId);
        const enriched = await backfillTeamIdIfMissing(credential, endpoint, linked.signal);
        if (disposed || myEpoch !== authEpoch || linked.signal.aborted) {
          throw createSupersededError();
        }
        await store.write(resolvedSiteId, enriched);
        if (resolvedSiteId === SITE_CN) {
          await setDesktopReusePaused?.(SITE_CN, false);
        }
        lastDesktopAppError = null;
        notifyChanged({
          siteId: resolvedSiteId,
          authSource: enriched.loginMethod,
          action: 'pat-login',
        });
        return {
          credential: enriched,
          authSource: enriched.loginMethod,
          gatewayOrigin: endpoint,
          siteId: resolvedSiteId,
        };
      });
    } catch (error) {
      if (disposed || myEpoch !== authEpoch) throw createSupersededError();
      throw error;
    } finally {
      linked.cleanup();
    }
  }

  async function enableDesktopReuse() {
    if (resolvedSiteId !== SITE_CN) {
      return { ok: false, error: '仅国内站（cn）支持复用本机桌面 App 凭据。' };
    }
    if (typeof desktopSeam?.getValidCredential !== 'function') {
      return { ok: false, error: '本机桌面 App 凭据通道不可用。' };
    }
    const probeEpoch = authEpoch;
    try {
      await desktopSeam.getValidCredential({
        readOnly: true,
        allowRefresh: false,
        persist: false,
      });
    } catch (error) {
      const msg = safeErrMessage(error);
      lastDesktopAppError = msg;
      return { ok: false, error: msg };
    }
    return enqueueStoreWrite(async () => {
      if (disposed || probeEpoch !== authEpoch) {
        return { ok: false, code: 'AUTH_SUPERSEDED', error: '认证状态已变更，请重试。' };
      }
      const hadManaged = Boolean(await store.read(SITE_CN).catch(() => null));
      cancelAuthMutations();
      const pauseRes = await setDesktopReusePaused?.(SITE_CN, false);
      const persisted = !(pauseRes && typeof pauseRes === 'object' && pauseRes.persisted === false);
      if (!persisted) {
        const persistError = safeErrMessage(
          pauseRes.error || '未能将恢复复用本机 App 状态写入磁盘，重启后可能无法自动复用本机登录。',
        );
        if (hadManaged) {
          return {
            ok: false,
            applied: false,
            persisted: false,
            code: 'NOT_PERSISTED',
            error: persistError,
          };
        }
        proactiveCooldown.clear();
        rejectedCooldown.clear();
        lastDesktopAppError = null;
        notifyChanged({
          siteId: SITE_CN,
          authSource: 'desktop-app',
          action: 'enable-desktop-reuse',
        });
        return {
          ok: false,
          applied: true,
          persisted: false,
          code: 'NOT_PERSISTED',
          authSource: 'desktop-app',
          error: persistError,
        };
      }
      await store.clear(SITE_CN);
      proactiveCooldown.clear();
      rejectedCooldown.clear();
      lastDesktopAppError = null;
      notifyChanged({
        siteId: SITE_CN,
        authSource: 'desktop-app',
        action: 'enable-desktop-reuse',
      });
      return { ok: true, persisted: true, authSource: 'desktop-app' };
    });
  }

  async function logout() {
    cancelAuthMutations();
    const myEpoch = authEpoch;
    proactiveCooldown.clear();
    rejectedCooldown.clear();
    if (inFlightRefresh) await inFlightRefresh.catch(() => {});
    return enqueueStoreWrite(async () => {
      if (disposed || myEpoch !== authEpoch) {
        throw createSupersededError();
      }
      await store.clear(resolvedSiteId);
      let persisted = true;
      let persistError;
      if (resolvedSiteId === SITE_CN) {
        const pauseRes = await setDesktopReusePaused?.(SITE_CN, true);
        if (pauseRes && typeof pauseRes === 'object' && pauseRes.persisted === false) {
          persisted = false;
          persistError = safeErrMessage(
            pauseRes.error || '未能将暂停复用本机 App 状态写入磁盘，重启后可能自动恢复本机登录。',
          );
        }
      }
      lastDesktopAppError = null;
      notifyChanged({
        siteId: resolvedSiteId,
        authSource: null,
        action: 'logout',
      });
      return {
        ok: persisted,
        persisted,
        siteId: resolvedSiteId,
        desktopReusePaused: resolvedSiteId === SITE_CN,
        ...(persisted ? {} : { code: 'NOT_PERSISTED', error: persistError }),
      };
    });
  }

  async function listIdentities(signal) {
    const auth = await resolveAuth({ signal });
    return fetchAuthIdentities({
      siteId: resolvedSiteId,
      endpoint: auth.gatewayOrigin,
      credential: auth.credential,
      fetchImpl: fetchImplFor(auth.gatewayOrigin),
      timeoutMs: requestTimeoutMs,
      signal,
    });
  }

  async function switchIdentity(target, signal) {
    const startEpoch = authEpoch;
    const auth = await resolveAuth({ signal });
    if (disposed || startEpoch !== authEpoch || signal?.aborted) {
      throw createSupersededError();
    }
    cancelAuthMutations();
    const myEpoch = authEpoch;
    const linked = linkMutationSignal(signal);
    try {
      const switched = await switchAuthIdentity({
        siteId: resolvedSiteId,
        endpoint: auth.gatewayOrigin,
        credential: auth.credential,
        allowInheritRefreshToken: auth.authSource !== 'desktop-app',
        target,
        fetchImpl: fetchImplFor(auth.gatewayOrigin),
        timeoutMs: requestTimeoutMs,
        signal: linked.signal,
        now: currentNow(),
      });
      if (disposed || myEpoch !== authEpoch || linked.signal.aborted) {
        throw createSupersededError();
      }
      return await enqueueStoreWrite(async () => {
        if (disposed || myEpoch !== authEpoch || linked.signal.aborted) {
          throw createSupersededError();
        }
        // 切身份只写 store，绝不碰 auth-v2.dat
        await store.write(resolvedSiteId, switched);
        if (resolvedSiteId === SITE_CN) {
          await setDesktopReusePaused?.(SITE_CN, false);
        }
        lastDesktopAppError = null;
        notifyChanged({
          siteId: resolvedSiteId,
          authSource: switched.loginMethod,
          action: 'switch-identity',
        });
        return {
          credential: switched,
          authSource: switched.loginMethod,
          gatewayOrigin: resolveGatewayEndpoint(switched, resolvedSiteId),
          siteId: resolvedSiteId,
        };
      });
    } catch (error) {
      if (disposed || myEpoch !== authEpoch) throw createSupersededError();
      throw error;
    } finally {
      linked.cleanup();
    }
  }

  function invalidate() {
    proactiveCooldown.clear();
    rejectedCooldown.clear();
    lastDesktopAppError = null;
  }

  function dispose() {
    disposed = true;
    cancelAuthMutations();
    proactiveCooldown.clear();
    rejectedCooldown.clear();
  }

  return {
    resolveAuth,
    hasCredential,
    getAuthMeta,
    startBrowserLogin,
    cancelBrowserLogin,
    getLoginStatus,
    loginWithPat,
    enableDesktopReuse,
    logout,
    listIdentities,
    switchIdentity,
    invalidate,
    dispose,
  };
}
