/**
 * host 侧插件入口：注册双站点（国内版 `qwenwork` / 国际版 `qwenwork-intl`）原生
 * MaaS 四协议 `QwenWorkMaasAdapter`，并挂载状态 / 登录 / 身份切换 / 设置路由。
 *
 * 设计要点：
 *  - **做法 2 多源登录协同**：
 *    - 默认优先读取插件托管凭据（DSH 0.3 `ctx.credentials`，缺省回退私有凭据文件）；
 *    - 国内站 `cn` 未主动登录且未暂停复用时，自动经 `./credentials-seam.js` 复用本机
 *      千问办公桌面 App `auth-v2.dat`（DPAPI 解密）；
 *    - 无法复用或主动退出时停在登录选择页，支持一键复用本机 App、浏览器 PKCE 跳转、
 *      企业专属域名登录、PAT 登录及个人/企业多身份热切换；
 *  - **原生 MaaS 四协议直连**：`chat-modes-v2` 动态目录 + `MaasSessionBroker`（T1→T2）+
 *    Anthropic Messages / OpenAI Chat / OpenAI Responses / Gemini 原生直连，
 *    不再在 `apply()` 中启动本地 loopback `chat-shim`；
 *  - **兼容保留**：仍保留 `ensureChatShim` / `stopChatShim` / `chatShimBaseUrl` /
 *    `chatShimSharedSecret` / `createQwenWorkAdapter` 导出以保持旧调用方与导出面测试兼容；
 *  - **红线 1**：`apply()` 永远不抛异常。
 *
 * @module dsh-qwen-connect
 */

import {
  FALLBACK_QWENWORK_MODELS,
  QWENWORK_PROVIDER,
  catalogForCard,
  getActiveCatalog,
  isModelEnabled,
  preferredCatalog,
  setModelPreferences,
  toPiModel,
} from './models.js';
import {
  loadModelPreferences,
  updateModelPreferences,
} from './settings-store.js';
import { createCatalogRefresher } from './model-catalog.js';
import {
  getValidCredential,
  invalidateCredential,
  isWired,
  credentialCacheStats,
} from './credentials-seam.js';
import { registerQwenWorkStatusRoute } from './web-status.js';
import { createStatusCache } from './status-cache.js';
import { resolveGatewayEndpoint } from './endpoint.js';
import { perfSummary } from './perf.js';
import { installStallGuard } from './stall-guard.js';
import { createMetrics } from './metrics.js';
import { traceSnapshot, disposeTrace } from './trace.js';
import { DshCredentialStore } from './credential-store.js';
import { createSiteRuntime } from './site-runtime.js';
import { QwenWorkMaasAdapter } from './maas-adapter.js';
import { SITE_CN, SITE_IDS, SITE_INTL, SITES, normalizeSiteId } from './sites.js';

/** 稳定的 Cordis 插件名。 */
export const name = 'llm-qwenwork';

/** provider 注册前必须就绪的模型注册表。 */
export const inject = ['llm'];

/** 拥有设置卡片的设置命名空间。 */
export const QWENWORK_SETTINGS_NS = 'qwenwork';

/** 国际站 provider id。 */
export const QWENWORK_INTL_PROVIDER = SITES.intl.provider;

/** 单个流读取挂起时的空闲上限。 */
export const QWENWORK_STREAM_IDLE_TIMEOUT_MS = 300_000;

/** 旧版兼容占位地址（原生 MaaS 模式不再使用）。 */
const SHIM_UNAVAILABLE_BASE_URL = 'http://127.0.0.1:1/qwenwork-shim-unavailable';

const INERT_AUTH = {
  credentials: {
    async read() {},
    async list() {
      return [];
    },
    async modify() {
      throw new Error('dsh-qwen-connect: the qwenwork route has no pi-ai credential lifecycle');
    },
    async delete() {},
  },
  authContext: {
    async env() {},
    async fileExists() {
      return false;
    },
  },
};

function imageDepsFrom(ctx) {
  try {
    if (typeof ctx?.get !== 'function') return {};
    const attachments = ctx.get('attachments');
    if (attachments === undefined || attachments === null) return {};
    return {
      attachments,
      fsService: ctx.get('fs'),
    };
  } catch {
    return {};
  }
}

const catalogChangeListeners = new Set();

function notifyCatalogChangeHosts() {
  for (const notify of catalogChangeListeners) {
    try {
      notify();
    } catch {
      /* 单个订阅者失败不影响其他人 */
    }
  }
}

let fallbackCatalogRefresher = null;
function getFallbackCatalogRefresher() {
  if (fallbackCatalogRefresher === null) {
    fallbackCatalogRefresher = createCatalogRefresher({
      getCredential: getValidCredential,
      onCatalogChanged: () => {
        try {
          invalidateCredential('catalog-changed');
        } catch {
          /* ignore */
        }
        notifyCatalogChangeHosts();
      },
    });
  }
  return fallbackCatalogRefresher;
}

/**
 * 保留旧版 `createQwenWorkAdapter` 导出以兼容既有测试与外部脚本。
 * 按需动态加载 pi-ai peer，不使宿主入口在缺 pi-ai 时崩溃。
 */
function createQwenWorkAdapter(getBaseUrl, getSharedSecret, image = {}, catalogRefresher = null) {
  let cachedPromise = null;
  const load = async () => {
    if (!cachedPromise) {
      cachedPromise = (async () => {
        const [{ createProvider }, { openAICompletionsApi }, { PiAiAdapter }, { resolveRetryPolicy }] =
          await Promise.all([
            import('@earendil-works/pi-ai'),
            import('@earendil-works/pi-ai/api/openai-completions.lazy'),
            import('@deepseek-ai/dsh-llm-pi-ai'),
            import('@deepseek-ai/dsh-llm'),
          ]);
        const imagesAvailable = typeof image.resolveAttachments === 'function';
        const buildModels = () => {
          try {
            (catalogRefresher ?? getFallbackCatalogRefresher()).ensureFresh();
          } catch {
            /* ignore */
          }
          return getActiveCatalog().map((info) =>
            toPiModel(info, getBaseUrl(), { supportsImages: imagesAvailable }),
          );
        };
        const provider = {
          ...createProvider({
            id: QWENWORK_PROVIDER,
            name: 'QwenWork',
            auth: {
              apiKey: {
                name: 'QwenWork desktop session',
                async resolve({ credential }) {
                  const apiKey = credential?.key;
                  return apiKey === undefined || apiKey.length === 0
                    ? undefined
                    : { auth: { apiKey }, source: 'QwenWork' };
                },
              },
            },
            models: buildModels(),
            api: openAICompletionsApi(),
          }),
          getModels: () => buildModels(),
        };
        const policy = resolveRetryPolicy({ mode: 'normal', backoff: { maxDelayMs: 60_000 } });
        const profiles = new Map([
          [
            QWENWORK_PROVIDER,
            {
              provider: QWENWORK_PROVIDER,
              displayName: 'QwenWork',
              streamIdleTimeoutMs: QWENWORK_STREAM_IDLE_TIMEOUT_MS,
              timeoutMs: 300_000,
              websocketConnectTimeoutMs: 300_000,
              retryPolicy: policy,
              configuredMaxTokens: new Map(),
              modelErrors: new Map(),
              maxRequestImageBytes: 12 * 1024 * 1024,
              requestImagePixelBudget: 4_194_304,
              requestImageMaxBytes: 4 * 1024 * 1024,
              piProvider: provider,
            },
          ],
        ]);
        const resolveApiKey = async () => {
          const ready = await getSharedSecret();
          if (typeof ready !== 'string' || ready === '') {
            throw new Error(
              'dsh-qwen-connect: chat shim is not ready; cannot obtain the shared secret for pi-ai',
            );
          }
          return ready;
        };
        const adapter = new PiAiAdapter({
          profiles: () => profiles,
          auth: INERT_AUTH,
          resolveApiKey,
          ...(typeof image.resolveAttachments === 'function'
            ? { resolveAttachments: () => image.resolveAttachments() }
            : {}),
          ...(typeof image.resolveImageAccess === 'function'
            ? { resolveImageAccess: (a, r) => image.resolveImageAccess(a, r) }
            : {}),
        });
        return { adapter, resolveApiKey, profiles };
      })();
    }
    return cachedPromise;
  };
  return {
    adapter: {
      config: {
        resolveApiKey: async () => {
          const ready = await getSharedSecret();
          if (typeof ready !== 'string' || ready === '') {
            throw new Error(
              'dsh-qwen-connect: chat shim is not ready; cannot obtain the shared secret for pi-ai',
            );
          }
          return ready;
        },
      },
      async listModels(provider) {
        try {
          const loaded = await load();
          return loaded.adapter.listModels(provider);
        } catch {
          return preferredCatalog()
            .filter(isModelEnabled)
            .map((info) => {
              const piModel = toPiModel(info, getBaseUrl(), {
                supportsImages: typeof image.resolveAttachments === 'function',
                includePromotion: false,
              });
              return {
                provider,
                id: piModel.id,
                name: piModel.name,
                inputModalities: [...piModel.input],
              };
            });
        }
      },
      async resolveModel(provider, model, signal) {
        const loaded = await load();
        return loaded.adapter.resolveModel(provider, model, signal);
      },
    },
    invalidate: () => {
      cachedPromise = null;
    },
  };
}

// ---------------------------------------------------------------------------
// 兼容保留的 shim 生命周期导出（原生 MaaS 模式不再自动启动）
// ---------------------------------------------------------------------------

const sharedChatMetrics = createMetrics();
let shimPromise = null;
let shimBaseUrl = null;
let shimSharedSecret = null;
let shimUsers = 0;
let shimCloses = 0;
let shimFactory = null;

export function __setChatShimFactoryForTest(factory) {
  shimFactory = typeof factory === 'function' ? factory : null;
}

export function __lifecycleStats() {
  return { shimUsers, shimCloses, catalogChangeListeners: catalogChangeListeners.size };
}

export async function ensureChatShim(opts = {}) {
  if (shimBaseUrl !== null) return shimBaseUrl;
  if (shimPromise === null) {
    shimPromise = (async () => {
      if (shimFactory !== null) {
        return shimFactory({
          logger: opts.logger,
          metrics: opts.metrics ?? sharedChatMetrics,
        });
      }
      const { startChatShim } = await import('./signer-shim.js');
      const { getValidCredential: seamCred } = await import('./credentials-seam.js');
      return startChatShim({
        getCredential: async () => seamCred(),
        logger: opts.logger,
        metrics: opts.metrics ?? sharedChatMetrics,
      });
    })();
    shimPromise.catch((error) => {
      opts.logger?.warn?.('dsh-qwen-connect: chat shim failed to start', error);
      shimPromise = null;
    });
  }
  try {
    const shim = await shimPromise;
    shimBaseUrl = shim.baseUrl;
    shimSharedSecret = shim.sharedSecret ?? null;
    return shimBaseUrl;
  } catch {
    return null;
  }
}

export async function stopChatShim() {
  const pending = shimPromise;
  shimPromise = null;
  shimBaseUrl = null;
  shimSharedSecret = null;
  if (pending === null) return;
  shimCloses += 1;
  try {
    const shim = await pending;
    await shim.close();
  } catch {
    /* ignore */
  }
}

export function chatShimBaseUrl() {
  return shimBaseUrl;
}

export function chatShimSharedSecret() {
  return shimSharedSecret;
}

// ---------------------------------------------------------------------------
// 生命周期状态
// ---------------------------------------------------------------------------

let traceUsers = 0;
let credentialUsers = 0;
const applyStates = new WeakMap();

export function __getApplyState(ctx) {
  return applyStates.get(ctx) ?? null;
}

function createApplyState(ctx) {
  const state = {
    ctx,
    metrics: sharedChatMetrics,
    statusCache: null,
    catalogRefresher: null,
    runtimes: new Map(),
    deps: null,
    disposers: [],
    cleaned: false,
    track(dispose) {
      if (typeof dispose === 'function') state.disposers.push(dispose);
    },
  };
  traceUsers += 1;
  credentialUsers += 1;
  state.cleanup = async () => {
    if (state.cleaned) return;
    state.cleaned = true;
    applyStates.delete(ctx);
    for (let index = state.disposers.length - 1; index >= 0; index -= 1) {
      try {
        await state.disposers[index]();
      } catch {
        /* 卸载路径不得抛 */
      }
    }
    state.disposers.length = 0;
    for (const runtime of state.runtimes.values()) {
      try {
        runtime.dispose();
      } catch {
        /* ignore */
      }
    }
    state.runtimes.clear();
    try {
      state.catalogRefresher?.dispose();
    } catch {
      /* ignore */
    }
    try {
      state.statusCache?.clear();
    } catch {
      /* ignore */
    }
    traceUsers = Math.max(0, traceUsers - 1);
    if (traceUsers === 0) {
      try {
        disposeTrace();
      } catch {
        /* ignore */
      }
    }
    credentialUsers = Math.max(0, credentialUsers - 1);
    if (credentialUsers === 0) {
      try {
        invalidateCredential('plugin-dispose');
      } catch {
        /* ignore */
      }
    }
  };
  return state;
}

export function apply(ctx, config) {
  const state = createApplyState(ctx);
  applyStates.set(ctx, state);
  try {
    applyPlugin(ctx, config, state);
  } catch (error) {
    ctx.logger?.error?.('dsh-qwen-connect: apply failed', error);
    void state.cleanup();
  }
}

function resolveStallGuardOptions(config, persisted) {
  for (const [raw, source] of [
    [config?.stallGuard, 'config'],
    [persisted, 'settings'],
  ]) {
    if (raw === false) return { enabled: false, source };
    if (raw === true) return { enabled: true, source };
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) continue;
    const maxContinues =
      Number.isInteger(raw.maxContinues) && raw.maxContinues >= 0 ? raw.maxContinues : undefined;
    return {
      enabled: raw.enabled !== false,
      source,
      ...(maxContinues === undefined ? {} : { maxContinues }),
    };
  }
  return { enabled: true, source: 'default' };
}

function parseGatewayHost(value) {
  if (typeof value !== 'string' || value === '') return undefined;
  try {
    return new URL(value.includes('://') ? value : `https://${value}`).hostname || undefined;
  } catch {
    return undefined;
  }
}

function recordCredentialSnapshot(metrics, beforeCache, elapsedMs, source) {
  try {
    const afterStats = credentialCacheStats();
    const afterCache = afterStats?.cache ?? null;
    const afterLoader = afterStats?.loader ?? null;
    const beforeHits = beforeCache?.hits ?? 0;
    const beforeMisses = beforeCache?.misses ?? 0;
    const cacheHit = afterCache
      ? afterCache.hits > beforeHits
        ? true
        : afterCache.misses > beforeMisses
          ? false
          : null
      : null;
    const lastMs =
      typeof afterLoader?.lastMs === 'number' && afterLoader.lastMs >= 0
        ? afterLoader.lastMs
        : typeof afterCache?.lastMs === 'number' && afterCache.lastMs >= 0
          ? afterCache.lastMs
          : elapsedMs;
    const mode = afterLoader?.mode ?? afterCache?.mode ?? null;
    metrics.recordCredential({ mode, source, lastMs, cacheHit });
  } catch {
    /* ignore */
  }
}

function applyPlugin(ctx, config, state) {
  try {
    ctx.effect(() => state.cleanup);
  } catch (error) {
    ctx.logger?.warn?.('dsh-qwen-connect: lifecycle cleanup hook unavailable', error);
  }

  state.statusCache = createStatusCache();

  const lastGatewayHostBySite = new Map();
  const updateGatewayHost = (siteId, candidate) => {
    const host = parseGatewayHost(candidate);
    if (host !== undefined) lastGatewayHostBySite.set(siteId, host);
  };

  const trackedGetValidCredential = async (opts) => {
    const beforeCache = credentialCacheStats()?.cache ?? null;
    const startedAt = Date.now();
    try {
      const cred = await getValidCredential(opts);
      const elapsedMs = Math.max(0, Date.now() - startedAt);
      const source = cred?.source ?? 'auth-v2.dat';
      recordCredentialSnapshot(state.metrics, beforeCache, elapsedMs, source);
      try {
        updateGatewayHost(SITE_CN, resolveGatewayEndpoint(cred, SITE_CN));
      } catch {
        /* ignore */
      }
      return cred;
    } catch (error) {
      recordCredentialSnapshot(
        state.metrics,
        beforeCache,
        Math.max(0, Date.now() - startedAt),
        null,
      );
      throw error;
    }
  };

  // ---- 模型偏好 & 守卫状态 ------------------------------------------------
  let applyLegacyPreferences = () => {};
  let persistedStallGuard;
  try {
    const prefs = loadModelPreferences();
    persistedStallGuard = prefs.stallGuard;
    applyLegacyPreferences = (values) =>
      setModelPreferences({
        disabled: values?.disabled,
        defaultModel: values?.defaultModel,
      });
    applyLegacyPreferences(prefs);
  } catch (error) {
    ctx.logger?.warn?.('dsh-qwen-connect: model preferences unavailable', error);
  }

  const stallGuardHolder = { dispose: null, options: null };
  const stallGuardState = () => ({
    enabled: stallGuardHolder.options?.enabled === true,
    ...(stallGuardHolder.options?.source === undefined
      ? {}
      : { source: stallGuardHolder.options.source }),
    ...(stallGuardHolder.options?.maxContinues === undefined
      ? {}
      : { maxContinues: stallGuardHolder.options.maxContinues }),
  });

  const mountStallGuard = (options) => {
    stallGuardHolder.options = options;
    if (stallGuardHolder.dispose !== null || options.enabled !== true) return;
    try {
      stallGuardHolder.dispose = installStallGuard(ctx, {
        logger: ctx.logger,
        getOptions: () => stallGuardHolder.options,
      });
    } catch (error) {
      ctx.logger?.warn?.('dsh-qwen-connect: stall-guard installation failed', error);
    }
  };
  state.track(() => stallGuardHolder.dispose?.());
  mountStallGuard(resolveStallGuardOptions(config, persistedStallGuard));

  // ---- 托管凭据存储（优先 DSH 0.3 ctx.credentials，缺省回退私有文件） --------
  const credentialStore = new DshCredentialStore(() =>
    typeof ctx?.get === 'function' ? ctx.get('credentials') : undefined,
  );

  // ---- 通知宿主刷新模型选择器 ---------------------------------------------
  const notifySiteModels = (siteId) => {
    try {
      if (typeof ctx.emit === 'function') ctx.emit('llm/adapters-updated');
    } catch {
      /* ignore */
    }
    try {
      const provider = SITES[normalizeSiteId(siteId)]?.provider ?? QWENWORK_PROVIDER;
      if (typeof ctx.emit === 'function') ctx.emit('llm/models-updated', provider);
    } catch {
      /* ignore */
    }
  };

  // ---- 双站点运行时（cn + intl） ------------------------------------------
  const runtimeConfig = () => {
    const raw = config && typeof config === 'object' ? config : {};
    return {
      contextWindowTier:
        typeof raw.contextWindowTier === 'number' ? raw.contextWindowTier : 0,
      maxOutputTokens:
        typeof raw.maxOutputTokens === 'number' ? raw.maxOutputTokens : 0,
      retryMaxDelayMs:
        typeof raw.retry?.maxDelayMs === 'number' ? raw.retry.maxDelayMs : 60_000,
      images: raw.images,
      timeouts: raw.timeouts,
      billing: raw.billing,
    };
  };

  for (const siteId of SITE_IDS) {
    try {
      const runtime = createSiteRuntime({
        siteId,
        store: credentialStore,
        ...(siteId === SITE_CN
          ? {
              statusCache: state.statusCache,
              desktopSeam: {
                getValidCredential: (opts) =>
                  trackedGetValidCredential({
                    ...opts,
                    readOnly: true,
                    allowRefresh: false,
                    persist: false,
                  }),
                invalidateCredential,
              },
            }
          : {}),
        getConfig: runtimeConfig,
        logger: ctx.logger,
        onModelsChanged: (changedSiteId) => {
          notifySiteModels(changedSiteId);
          state.notifyChanged?.();
        },
        onPreferencesChanged: (changedSiteId, prefs) => {
          if (changedSiteId === SITE_CN) {
            applyLegacyPreferences(prefs);
          }
        },
      });
      state.runtimes.set(siteId, runtime);
    } catch (error) {
      ctx.logger?.error?.(`dsh-qwen-connect: site runtime [${siteId}] init failed`, error);
    }
  }

  // ---- 保留轻量 catalogRefresher 供既有诊断与生命周期单测观测 --------------
  const recordCatalogMetrics = () => {
    try {
      if (state.catalogRefresher) {
        state.metrics.recordCatalog(state.catalogRefresher.getMeta());
      }
    } catch {
      /* ignore */
    }
  };
  state.catalogRefresher = createCatalogRefresher({
    getCredential: trackedGetValidCredential,
    ...(ctx.logger === undefined ? {} : { logger: ctx.logger }),
    onCatalogChanged: () => {
      recordCatalogMetrics();
      notifyCatalogChangeHosts();
    },
  });
  state.track(() => state.catalogRefresher.dispose());

  // ---- 组装单站点 web-status deps（供 /status /settings /refresh /login /identities） ----
  const buildSiteDeps = (siteId) => {
    const runtime = state.runtimes.get(siteId);
    if (!runtime) return null;
    const isCn = siteId === SITE_CN;
    return {
      siteId,
      provider: runtime.provider,
      statusCache: runtime.statusCache,
      tokenAvailable: () => runtime.hasCredential(),
      getAuthMeta: () => runtime.getAuthMeta(),
      getAccountContext: async (opts) => {
        const overview = await runtime.getAccountContext(opts);
        updateGatewayHost(siteId, overview?.gateway);
        return overview;
      },
      credentialCacheStats,
      invalidateCredential: (reason) => runtime.invalidateCredential(reason),
      invalidateStatus: (reason = 'unspecified', key = 'account') =>
        runtime.invalidateStatus(reason, key),
      get gatewayHost() {
        return lastGatewayHostBySite.get(siteId);
      },
      models: () => {
        const list = runtime.modelsForCard();
        if (list.length > 0) return list;
        return isCn ? catalogForCard() : [];
      },
      catalog: () => {
        try {
          if (config?.__test?.disableCatalogWarmup !== true) {
            void runtime.ensureCatalogFresh();
          }
        } catch {
          /* ignore */
        }
        return runtime.catalogMeta();
      },
      refreshCatalog: async () => {
        const meta = await runtime.refreshCatalog(true);
        recordCatalogMetrics();
        if (meta !== null && typeof meta === 'object' && (meta.stale === true || Boolean(meta.error))) {
          throw Object.assign(
            new Error(
              typeof meta.error === 'string' && meta.error !== ''
                ? meta.error
                : 'catalog refresh failed',
            ),
            {
              code: 'CATALOG_REFRESH_FAILED',
              kind: typeof meta.kind === 'string' && meta.kind !== '' ? meta.kind : null,
              hint: null,
            },
          );
        }
        return meta;
      },
      perf: perfSummary,
      stallGuard: stallGuardState,
      setPreferences: (patch) => {
        const saved = runtime.setPreferences(patch);
        notifySiteModels(siteId);
        return saved;
      },
      setStallGuard: (value) => {
        const saved = updateModelPreferences(
          { stallGuard: value },
          { apply: applyLegacyPreferences, logger: ctx.logger },
        );
        mountStallGuard(resolveStallGuardOptions(config, saved.values.stallGuard));
        const applied = stallGuardState();
        try {
          state.statusCache.invalidate('account', 'stall-guard-changed');
        } catch {
          /* ignore */
        }
        return {
          persisted: saved.persisted,
          stallGuard: applied,
          ...(saved.error === undefined ? {} : { error: saved.error }),
        };
      },
      startBrowserLogin: (body) => runtime.startBrowserLogin(body),
      cancelBrowserLogin: () => runtime.cancelBrowserLogin(),
      getLoginStatus: () => runtime.getLoginStatus(),
      loginWithPat: (body, signal) => runtime.loginWithPat(body, signal),
      enableDesktopReuse: () => runtime.enableDesktopReuse(),
      logout: () => runtime.logout(),
      listIdentities: (signal) => runtime.listIdentities(signal),
      switchIdentity: (target, signal) => runtime.switchIdentity(target, signal),
      snapshotMetrics: () => state.metrics.snapshot(),
      snapshotDiagnostics: () => traceSnapshot(),
      ctxId: `${siteId}`,
    };
  };

  const cnDeps = buildSiteDeps(SITE_CN);
  state.deps = {
    ...(cnDeps ?? {
      siteId: SITE_CN,
      provider: QWENWORK_PROVIDER,
      statusCache: state.statusCache,
      models: catalogForCard,
      catalog: () => state.catalogRefresher.getMeta(),
      refreshCatalog: () => state.catalogRefresher.refresh({ force: true }),
      invalidateStatus: (reason = 'unspecified', key = 'account') =>
        state.statusCache.invalidate(key, reason),
      invalidateCredential,
      credentialCacheStats,
      snapshotMetrics: () => state.metrics.snapshot(),
      snapshotDiagnostics: () => traceSnapshot(),
      get gatewayHost() {
        return lastGatewayHostBySite.get(SITE_CN);
      },
    }),
    forSite: (requestedSiteId) => buildSiteDeps(normalizeSiteId(requestedSiteId, SITE_CN)),
  };

  // ---- 挂载全部 Web 状态 / 登录 / 身份 / 设置路由 -------------------------
  try {
    ctx.inject(['webServer'], (webCtx) => {
      registerQwenWorkStatusRoute(webCtx, state.deps);
    });
  } catch (error) {
    ctx.logger?.warn?.('dsh-qwen-connect: webServer inject failed', error);
  }

  // ---- 注册双站点原生 MaaS LlmAdapter -------------------------------------
  try {
    const adapter = new QwenWorkMaasAdapter({
      runtimes: state.runtimes,
      getAttachments: () => imageDepsFrom(ctx).attachments,
      getFs: () => imageDepsFrom(ctx).fsService,
      metrics: state.metrics,
    });

    const providers = [...state.runtimes.values()].map((r) => r.provider);
    const directoryEntries = [...state.runtimes.values()].map((r) => ({
      provider: r.provider,
      displayName: r.site.label,
      settingsNs: QWENWORK_SETTINGS_NS,
      settingsPath: [],
      declared: false,
    }));

    const notify = () => {
      for (const siteId of state.runtimes.keys()) {
        notifySiteModels(siteId);
      }
    };
    state.notifyChanged = notify;
    catalogChangeListeners.add(notify);
    state.track(() => {
      catalogChangeListeners.delete(notify);
      if (state.notifyChanged === notify) state.notifyChanged = null;
    });

    let releaseAdapter;
    let releaseDirectory;
    try {
      releaseAdapter = ctx.llm.registerAdapter(providers, adapter);
      releaseDirectory = ctx.llm.registerConfigurableProviders(directoryEntries);
    } catch (error) {
      if (releaseAdapter === undefined || releaseDirectory === undefined) {
        releaseAdapter?.();
        releaseDirectory?.();
      }
      throw error;
    }

    // 放在 registerAdapter 之后再预热双站点目录，避免 llm/models-updated 在适配器注册前丢失
    const warmCatalogs = () => {
      if (config?.__test?.disableCatalogWarmup === true) return;
      for (const runtime of state.runtimes.values()) {
        void runtime
          .hasCredential()
          .then((ok) => (ok ? runtime.refreshCatalog(false) : undefined))
          .catch(() => undefined);
      }
    };
    warmCatalogs();
    try {
      if (typeof ctx?.inject === 'function') {
        let skipInitialCredsReady =
          typeof ctx.get === 'function' && ctx.get('credentials') !== undefined;
        ctx.inject(['credentials'], () => {
          if (skipInitialCredsReady) {
            skipInitialCredsReady = false;
            return;
          }
          warmCatalogs();
        });
      }
    } catch {
      /* ignore */
    }
    state.track(releaseAdapter);
    state.track(releaseDirectory);
    ctx.logger?.info?.(
      `dsh-qwen-connect: native MaaS LlmAdapter registered (${providers.join(', ')})`,
    );
  } catch (error) {
    ctx.logger?.error?.('dsh-qwen-connect: provider registration failed', error);
  }
}

export {
  FALLBACK_QWENWORK_MODELS,
  QWENWORK_PROVIDER,
  createQwenWorkAdapter,
  installStallGuard,
  SHIM_UNAVAILABLE_BASE_URL,
};
