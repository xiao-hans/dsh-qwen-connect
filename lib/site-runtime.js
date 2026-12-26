/**
 * 单站点运行时门面（cn / intl 各自隔离）。
 *
 * 组合：
 *   - `SiteAuthManager`（做法 2 多源登录、续期、退出、企业专属域名、多身份热切换）
 *   - `SiteCatalog`（`chat-modes-v2` 动态目录、单飞、退避、深比对）
 *   - `MaasSessionBroker` + `ModelGateway`（T1→T2、四协议直连、VPC TLS）
 *   - `StatusCache`（15s TTL + stale 兜底）
 *   - 账号概览（经 `lib/rest.js`）与按站点隔离的模型偏好
 *
 * @module dsh-qwen-connect/site-runtime
 */

import { deriveIdentityScopeKey } from './credential-store.js';
import { relaxTlsForVpc } from './endpoint.js';
import { createSiteCatalog, describeModel } from './maas-catalog.js';
import { ModelGateway } from './maas-gateway.js';
import { MaasSessionBroker } from './maas-session.js';
import {
  clearSiteCatalogCache,
  isDesktopReusePaused,
  loadSiteCatalogCache,
  loadSiteModelPreferences,
  saveSiteCatalogCache,
  saveSiteModelPreferences,
  setDesktopReusePaused,
} from './settings-store.js';
import { createSiteAuthManager } from './site-auth.js';
import { buildGatewayClientHeaders, buildMaasRequestHeaders } from './site-headers.js';
import { normalizeSiteId, SITE_CN, siteOf } from './sites.js';
import { createStatusCache } from './status-cache.js';
import { fetchAccountOverview } from './rest.js';
import { ErrorCode, QwenAuthError, formatErrorChain, redactSecrets } from './errors.js';

function normalizeModelPrefs(prefs) {
  const disabled = Array.isArray(prefs?.disabled) ? [...new Set(prefs.disabled.filter(Boolean))] : [];
  const defaultModel =
    typeof prefs?.defaultModel === 'string' && prefs.defaultModel !== ''
      ? prefs.defaultModel
      : null;
  return { disabled, defaultModel };
}

/**
 * 创建单站点运行时。
 *
 * @param {{
 *   siteId?: string,
 *   store: object,
 *   desktopSeam?: object,
 *   fetchForEndpoint?: (endpoint: string) => typeof fetch,
 *   getConfig?: () => object,
 *   onModelsChanged?: (siteId: string) => void,
 *   onPreferencesChanged?: (siteId: string, prefs: object) => void,
 *   logger?: object,
 *   now?: () => number,
 *   machineIdPath?: string,
 *   requestTimeoutMs?: number,
 *   statusCache?: object,
 *   loadAccountOverview?: Function,
 *   desktopReuse?: { isPaused?: Function, setPaused?: Function },
 *   preferences?: { load?: Function, save?: Function },
 * }} options
 */
export function createSiteRuntime(options) {
  const site = siteOf(normalizeSiteId(options?.siteId ?? SITE_CN));
  const siteId = site.id;
  const fetchForEndpoint =
    typeof options.fetchForEndpoint === 'function'
      ? options.fetchForEndpoint
      : (endpoint) => relaxTlsForVpc(endpoint);
  const logger = options.logger;
  const now = typeof options.now === 'function' ? options.now : () => Date.now();
  const statusCache = options.statusCache ?? createStatusCache({ now });
  const loadPrefsFn =
    typeof options.preferences?.load === 'function'
      ? () => options.preferences.load(siteId)
      : () => loadSiteModelPreferences(siteId);
  const savePrefsFn =
    typeof options.preferences?.save === 'function'
      ? (patch) => options.preferences.save(siteId, patch)
      : (patch) => saveSiteModelPreferences(siteId, patch);
  const isPausedFn =
    typeof options.desktopReuse?.isPaused === 'function'
      ? options.desktopReuse.isPaused
      : isDesktopReusePaused;
  const setPausedFn =
    typeof options.desktopReuse?.setPaused === 'function'
      ? options.desktopReuse.setPaused
      : setDesktopReusePaused;
  const overviewLoader =
    typeof options.loadAccountOverview === 'function'
      ? options.loadAccountOverview
      : fetchAccountOverview;

  let prefs = normalizeModelPrefs(loadPrefsFn());
  let disposed = false;

  const notifyModelsChanged = () => {
    try {
      options.onModelsChanged?.(siteId);
    } catch (error) {
      logger?.warn?.(
        `dsh-qwen-connect: onModelsChanged failed [${siteId}]`,
        redactSecrets(formatErrorChain(error)),
      );
    }
  };

  const sessionBroker = new MaasSessionBroker({
    siteId,
    getHostToken: async ({ signal } = {}) => {
      const auth = await authManager.resolveAuth({ signal });
      const identityScopeKey = deriveIdentityScopeKey(auth.credential, auth.gatewayOrigin);
      return {
        token: auth.credential.token,
        endpoint: auth.gatewayOrigin,
        identityScopeKey,
      };
    },
    buildHeaders: ({ token }) => buildGatewayClientHeaders(site, { token }),
    fetchForEndpoint,
    timeoutMs: options.requestTimeoutMs ?? 15_000,
    now,
  });

  const gateway = new ModelGateway({
    siteId,
    sessionBroker,
    transport: { forEndpoint: fetchForEndpoint },
    buildMaasHeaders: ({ session, requestId, taskType, extraHeaders }) =>
      buildMaasRequestHeaders({
        token: session.accessToken,
        sessionId: session.sessionId,
        requestId,
        ...(taskType ? { taskType } : {}),
        extraHeaders,
      }),
    requestTimeoutMs: options.requestTimeoutMs ?? 15_000,
  });

  const catalogPersistence =
    options.catalogCache === null || options.catalogCache === false
      ? null
      : options.catalogCache ?? {
          load: () => loadSiteCatalogCache(siteId),
          save: (snap) => saveSiteCatalogCache(siteId, snap),
          clear: () => clearSiteCatalogCache(siteId),
        };

  const catalog = createSiteCatalog({
    siteId,
    resolveAuth: async ({ signal }) => {
      const auth = await authManager.resolveAuth({ signal });
      return {
        siteId,
        endpoint: auth.gatewayOrigin,
        token: auth.credential.token,
        headers: buildGatewayClientHeaders(site, { token: auth.credential.token }),
      };
    },
    fetchForEndpoint,
    persistence: catalogPersistence,
    onChanged: () => notifyModelsChanged(),
    logger,
    now,
  });

  function invalidateCaches(reason = 'auth-changed') {
    try {
      statusCache.invalidate?.('account', reason);
    } catch {
      /* ignore */
    }
    sessionBroker.clear();
    gateway.clear();
  }

  const authManager = createSiteAuthManager({
    siteId,
    store: options.store,
    isDesktopReusePaused: isPausedFn,
    setDesktopReusePaused: setPausedFn,
    desktopSeam: options.desktopSeam,
    fetchForEndpoint,
    machineIdPath: options.machineIdPath,
    requestTimeoutMs: options.requestTimeoutMs ?? 15_000,
    logger,
    now,
    onAuthChanged: (event) => {
      invalidateCaches(`auth:${event?.action ?? 'changed'}`);
      catalog.reset();
      if (event?.action !== 'logout') {
        void catalog.refresh(true).finally(() => notifyModelsChanged());
      } else {
        notifyModelsChanged();
      }
    },
  });

  async function getAccountContext(opts = {}) {
    const auth = await authManager.resolveAuth({
      force: opts.force === true,
      signal: opts.signal,
    });
    const overview = await overviewLoader(auth.credential.token, {
      baseUrl: auth.gatewayOrigin,
      siteId,
      fetchImpl: fetchForEndpoint(auth.gatewayOrigin),
      headers: buildGatewayClientHeaders(site, { token: auth.credential.token }),
      signal: opts.signal,
      force: opts.force === true,
    });
    return {
      ...overview,
      authSource: auth.authSource,
      gateway: auth.gatewayOrigin,
    };
  }

  function allModels() {
    return catalog.getModels();
  }

  function visibleModels() {
    const disabled = new Set(prefs.disabled);
    const list = allModels().filter((m) => !disabled.has(m.id));
    if (prefs.defaultModel) {
      const idx = list.findIndex((m) => m.id === prefs.defaultModel);
      if (idx > 0) {
        const [picked] = list.splice(idx, 1);
        list.unshift(picked);
      }
    }
    return list;
  }

  function modelsForCard() {
    const disabled = new Set(prefs.disabled);
    const tier = options.getConfig?.()?.contextWindowTier ?? 0;
    const list = allModels().map((entry) => {
      const info = describeModel(entry, tier);
      const isDefault = prefs.defaultModel
        ? entry.id === prefs.defaultModel
        : info.isDefault === true;
      return {
        id: info.id,
        name: info.displayName || info.id,
        description: info.description || '',
        ...(typeof info.billingRate === 'number' ? { rate: info.billingRate } : {}),
        ...(typeof info.originalBillingRate === 'number'
          ? { originalRate: info.originalBillingRate }
          : {}),
        ...(info.badge ? { promotionLabel: info.badge.text } : {}),
        contextWindow: info.contextWindow,
        supportsImages: info.supportsImages,
        inputModalities: info.inputModalities,
        capabilities: info.capabilities,
        enabled: !disabled.has(info.id),
        isDefault,
        isRecommended: info.frontier === true,
        protocolLabel: info.protocolLabel,
      };
    });
    if (prefs.defaultModel) {
      const idx = list.findIndex((m) => m.id === prefs.defaultModel);
      if (idx > 0) {
        const [picked] = list.splice(idx, 1);
        list.unshift(picked);
      }
    }
    return list;
  }

  function setPreferences(patch = {}) {
    const saved = savePrefsFn(patch);
    prefs = normalizeModelPrefs(saved.values);
    try {
      statusCache.invalidate?.('account', 'settings-updated');
    } catch {
      /* ignore */
    }
    options.onPreferencesChanged?.(siteId, prefs);
    notifyModelsChanged();
    return {
      persisted: saved.persisted,
      disabledModels: [...prefs.disabled],
      defaultModel: prefs.defaultModel,
      ...(saved.error === undefined ? {} : { error: saved.error }),
    };
  }

  async function refreshCatalog(force = false) {
    await catalog.refresh(force);
    const meta = catalog.getMeta();
    return {
      ...meta,
      source: meta.source === 'empty' ? 'fallback' : meta.source,
    };
  }

  async function getAuthMeta() {
    return authManager.getAuthMeta();
  }

  async function ping(signal) {
    let endpoint = site.gateway;
    let hasCredential = false;
    try {
      const auth = await authManager.resolveAuth({ signal });
      endpoint = auth.gatewayOrigin;
      hasCredential = true;
    } catch (error) {
      if (error instanceof QwenAuthError && error.code === ErrorCode.CREDENTIALS_MISSING) {
        hasCredential = false;
      }
    }
    return gateway.ping(signal, { endpoint, hasCredential });
  }

  return {
    siteId,
    site,
    provider: site.provider,
    statusCache,
    config: () => options.getConfig?.() ?? {},
    hasCredential: () => authManager.hasCredential(),
    resolveAuth: (opts) => authManager.resolveAuth(opts),
    getAuthMeta,
    getLoginStatus: () => authManager.getLoginStatus(),
    startBrowserLogin: (body) => authManager.startBrowserLogin(body),
    cancelBrowserLogin: () => authManager.cancelBrowserLogin(),
    loginWithPat: (body, signal) => authManager.loginWithPat(body, signal),
    enableDesktopReuse: () => authManager.enableDesktopReuse(),
    logout: () => authManager.logout(),
    listIdentities: (signal) => authManager.listIdentities(signal),
    switchIdentity: (target, signal) => authManager.switchIdentity(target, signal),
    getAccountContext,
    hasCatalogLoaded: () => catalog.hasLoaded(),
    allModels,
    visibleModels,
    findModel: (modelId) => allModels().find((m) => m.id === modelId),
    subtaskRoute: (purpose) => catalog.getSubtaskRoute(purpose),
    modelsForCard,
    catalogMeta: () => {
      const meta = catalog.getMeta();
      return {
        ...meta,
        source: meta.source === 'empty' ? 'fallback' : meta.source,
      };
    },
    refreshCatalog,
    ensureCatalogFresh: () => catalog.ensureFresh(),
    getPreferences: () => ({ disabledModels: [...prefs.disabled], defaultModel: prefs.defaultModel }),
    setPreferences,
    openModelStream: (opts) => gateway.openModelStream(opts),
    ping,
    invalidateStatus: (reason = 'unspecified', key = 'account') =>
      statusCache.invalidate?.(key, reason),
    invalidateCredential: (reason) => {
      authManager.invalidate();
      if (siteId === SITE_CN) options.desktopSeam?.invalidateCredential?.(reason);
    },
    invalidateCaches,
    dispose() {
      if (disposed) return;
      disposed = true;
      catalog.dispose();
      gateway.clear();
      sessionBroker.clear();
      authManager.dispose();
    },
  };
}
