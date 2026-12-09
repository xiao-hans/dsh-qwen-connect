/**
 * host 侧插件入口：注册 `qwenwork` provider，并挂载设置卡片的状态路由。
 *
 * 设计要点：
 *  - provider 路由以**本地登录态**驱动（非 API Key 型），token 由
 *    `./credentials-seam.js` 从 t1 产物按需取得，绝不落盘到本插件。
 *  - 阶段 B 的聊天能力尚未打通（签名生成在阶段 A）：因此**只注册 provider
 *    与其模型目录**，让模型能出现在 DSH 选择器里；真正的 SSE 转发留出清晰
 *    接缝（见 `createQwenWorkAdapter` 的 `baseUrl` 注释）。
 *  - 任何一步失败都不得抛出到 DSH loader —— 抛出去会触发红色
 *    "Failed to load plugins" 横幅，并连累设置卡片一起不可见。
 *
 * @module dsh-qwen-connect
 */

import { createProvider } from '@earendil-works/pi-ai';
import { openAICompletionsApi } from '@earendil-works/pi-ai/api/openai-completions.lazy';
import { PiAiAdapter } from '@deepseek-ai/dsh-llm-pi-ai';
import { resolveRetryPolicy, resolveImageAttachmentAccess } from '@deepseek-ai/dsh-llm';

import {
  FALLBACK_QWENWORK_MODELS,
  QWENWORK_PROVIDER,
  catalogForCard,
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
  getAccountContext,
  getValidCredential,
  invalidateCredential,
  isWired,
} from './credentials-seam.js';
import { registerQwenWorkStatusRoute } from './web-status.js';
import { perfSummary } from './perf.js';
import { installStallGuard } from './stall-guard.js';
import { createMetrics } from './metrics.js';
import { traceSnapshot, disposeTrace } from './trace.js';

/** 稳定的 Cordis 插件名。 */
export const name = 'llm-qwenwork';

/** provider 注册前必须就绪的模型注册表。 */
export const inject = ['llm'];

/** 拥有设置卡片的设置命名空间。 */
export const QWENWORK_SETTINGS_NS = 'qwenwork';

/** 单个流读取挂起时的空闲上限。 */
export const QWENWORK_STREAM_IDLE_TIMEOUT_MS = 300_000;

/**
 * pi-ai 的认证面置为惰性：本路由的凭据完全来自 `resolveApiKey`（它在每次
 * 请求时向接缝索取最新 token），pi-ai 自身的凭据生命周期与环境发现都不得
 * 为其凭空制造出一个凭据。
 */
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

/** 订阅制额度无法给出按 token 计价，报零。 */
const NO_COST = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };

/**
 * 阶段 A-2：聊天数据面已接通。
 *
 * `baseUrl` 现在指向**本插件的环回 shim**（`./chat-shim.js`）。shim 负责：
 *   1. 把 pi-ai 的 OpenAI 协议请求转成 QwenWork 的推理请求；
 *   2. 用官方 WASM 生成签名（`Authorization: Bearer COSY.<...>`）并加密 body；
 *   3. 把上游的双层信封 SSE 转回标准 OpenAI SSE。
 *
 * ⚠️ `baseUrl` 在 shim 真正监听成功前是 `null`；此时 `createProvider` 会
 * 拿到一个不可达地址，模型仍会出现在选择器里（不阻断设置卡片），但发起
 * 对话会明确失败——**不会静默失败**。
 *
 * 之所以用 shim 而非直接 fetch 上游：pi-ai 只说 OpenAI 协议，而签名与
 * 加密只能在 Node 侧完成，且签名头绝不能被 `Bearer <accessToken>` 覆盖。
 */
const SHIM_UNAVAILABLE_BASE_URL = 'http://127.0.0.1:1/qwenwork-shim-unavailable';

/**
 * 从 DSH 上下文取图片链路所需的服务。
 *
 * 与官方 provider 完全同构：
 *   - `ctx.get('attachments')`            → 持久化附件服务
 *   - `resolveImageAttachmentAccess(...)` → 把附件引用映射成可读文本
 *
 * 任何一步取不到都**返回空对象**（而不是半套配置）——
 * 这样 `createQwenWorkAdapter` 不会注册 `resolveAttachments`，
 * 模型描述符也就不会声明 image，避免「声明支持却一用就抛
 * `pi-ai image input requires the durable attachment service`」。
 *
 * @param {any} ctx DSH 插件上下文
 * @returns {{ resolveAttachments?: () => any, resolveImageAccess?: Function }}
 */
function imageDepsFrom(ctx) {
  try {
    if (typeof ctx?.get !== 'function') return {};
    const attachments = ctx.get('attachments');
    if (attachments === undefined || attachments === null) return {};
    return {
      resolveAttachments: () => attachments,
      resolveImageAccess: (svc, ref) => {
        // ctx.get('fs') 可能不存在（取决于宿主配置）；缺失时只给附件 id，
        // 不影响图片数据本身的读取（readImageRequest 走 attachments）。
        const mapHostPath =
          typeof ctx.get === 'function'
            ? (hostPath) => ctx.get('fs')?.processPathFromHostPath?.(hostPath)
            : undefined;
        return resolveImageAttachmentAccess(svc, mapHostPath, ref);
      },
    };
  } catch {
    return {};
  }
}

/**
 * 目录变更的宿主通知订阅者。每个 apply() 注册自己的 notify（重建 profiles +
 * emit），卸载时移除；模块级只保留这个 Set，不持有任何 ctx。
 */
const catalogChangeListeners = new Set();

function notifyCatalogChangeHosts() {
  for (const notify of catalogChangeListeners) {
    try {
      notify();
    } catch {
      /* 单个订阅者失败不影响其他人，也不影响目录已更新 */
    }
  }
}

/**
 * 兼容独立使用 `createQwenWorkAdapter()` 的调用方：apply() 之外的场景没有
 * per-ctx 刷新器，退回进程级单例（不持有 ctx）。
 */
let fallbackCatalogRefresher = null;
function getFallbackCatalogRefresher() {
  if (fallbackCatalogRefresher === null) {
    fallbackCatalogRefresher = createCatalogRefresher({
      getCredential: getValidCredential,
      onCatalogChanged: () => {
        try {
          invalidateCredential('catalog-changed');
        } catch {
          /* 凭据失效失败不影响目录已更新 */
        }
        notifyCatalogChangeHosts();
      },
    });
  }
  return fallbackCatalogRefresher;
}

/**
 * 组装 provider。`getModels` 每次读取都重建列表，因此动态目录刷新后
 * 无需重建 provider 实例，下一次读选择器就能看到新模型。
 *
 * @param {() => string} getBaseUrl 返回当前 shim 的 baseUrl
 * @param {() => (string | null) | Promise<string | null>} getSharedSecret
 *        返回 shim 的共享密钥；未就绪时可为 `null`。允许返回 Promise——
 *        调用方会在未就绪时等待 shim 启动，而不是拿 null 去发无鉴权请求。
 * @param {{ resolveAttachments?: () => any, resolveImageAccess?: (attachments: any, ref: any) => string }} [image]
 *        图片链路接入点。由 apply() 从 ctx 取 DSH 的附件服务后传入
 *        （与官方 provider 的做法一致：`ctx.get('attachments')`）。
 *        不传时模型只能收文本——但那时模型描述符也不应声明 image。
 * @param {{ ensureFresh: () => boolean, getMeta: () => object } | null} [catalogRefresher]
 *        apply() 传入 per-ctx 刷新器；独立调用时省略，退回进程级单例。
 */
function createQwenWorkAdapter(getBaseUrl, getSharedSecret, image = {}, catalogRefresher = null) {
  // 图片能力**由附件服务是否可用决定**：只有 pi-ai 拿到了
  // `resolveAttachments`，声明 image 才是真的能用；否则声明了也会在
  // 发图时抛错。两者必须同步，这是本项目反复出现的「声明与实现一致」原则。
  const imagesAvailable = typeof image.resolveAttachments === 'function';
  const buildModels = () => {
    // 读目录顺手触发一次「到期才拉」的后台刷新：宿主侧 getModels 是同步的，
    // 不能 await；本次返回当前生效目录，下次读取自然拿到新值。
    try {
      (catalogRefresher ?? getFallbackCatalogRefresher()).ensureFresh();
    } catch {
      /* 刷新器不可用不影响目录返回 */
    }
    return preferredCatalog().map((info) =>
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

  const buildProfile = () => ({
    provider: QWENWORK_PROVIDER,
    displayName: 'QwenWork',
    streamIdleTimeoutMs: QWENWORK_STREAM_IDLE_TIMEOUT_MS,
    // ⚠️ 显式对齐所有超时点（曾排查「长思考必超时」）：
    //   - timeoutMs                  —— OpenAI SDK 的请求级超时（未设时虽不生效，
    //                                  但显式给出可排除「某层默认 30-120s」的嫌疑）
    //   - websocketConnectTimeoutMs  —— SDK 若走 WS 通道的连接超时
    //   - streamIdleTimeoutMs        —— 流内空闲看门狗
    // 长思考请求总时长可达 1-2 分钟（高峰期响应头都可能 >60s），
    // 任何一层短于此都会把「慢但能成」的请求掐成 TIMEOUT。
    timeoutMs: 300_000,
    websocketConnectTimeoutMs: 300_000,
    retryPolicy: resolveRetryPolicy(undefined, 'dsh-qwen-connect retryPolicy'),
    configuredMaxTokens: new Map(),
    modelErrors: new Map(),
    // 图片链路限额：模型声明支持 image 后，pi-ai 会按这些上限决定
    // 「原样内联」还是「降级为文本占位符」。取值与官方 provider 一致。
    maxRequestImageBytes: 20_971_520,
    requestImagePixelBudget: 4_194_304,
    requestImageMaxBytes: 1_048_576,
    piProvider: provider,
  });

  let profiles = new Map([[QWENWORK_PROVIDER, buildProfile()]]);

  const adapter = new PiAiAdapter({
    profiles: () => profiles,
    auth: INERT_AUTH,
    /**
     * 返回 shim 共享密钥而非 access token：pi-ai 会把它放进
     * `Authorization: Bearer`，shim 用它做进程级鉴别。这样 access token
     * 完全不经过 pi-ai 层，只在 shim 内部使用。
     *
     * ⚠️ **绝不能在 shim 未就绪时返回 `null`**：
     * `dsh-llm-pi-ai` 的 `profileOptions()` 只对 `undefined` 省略 apiKey
     * （`apiKey === void 0 ? {} : { apiKey }`），`null` 会被原样传给 SDK，
     * 于是请求不带鉴权头 → shim 返回 401 → **所有模型全部失败**
     * （表现为 "All models failed"）。
     *
     * 因此这里在未就绪时**等待** shim 就绪；确实起不来才抛错，
     * 让失败原因明确可见，而不是退化成「无密钥」。
     */
    resolveApiKey: async () => {
      const ready = await getSharedSecret();
      if (typeof ready !== 'string' || ready === '') {
        throw new Error(
          'dsh-qwen-connect: chat shim is not ready; cannot obtain the shared secret for pi-ai',
        );
      }
      return ready;
    },
    /**
     * 图片链路：把 DSH 的「持久化附件服务」接给 pi-ai。
     *
     * pi-ai 在消息含图片时要求 `resolveAttachments()` 返回附件服务，
     * 否则直接抛 `pi-ai image input requires the durable attachment service`。
     * 官方 provider（dsh-llm-pi-ai / dsh-llm-deepseek）就是这么接的：
     *   resolveAttachments: () => ctx.get('attachments')
     *   resolveImageAccess: (attachments, ref) => resolveImageAttachmentAccess(...)
     *
     * 只有**同时**声明模型支持 image，这条链路才会被走到；
     * 两者缺一都会出问题（声明 image 但无服务 → 抛错；有服务但不声明 → 走不到）。
     */
    ...(typeof image.resolveAttachments === 'function'
      ? { resolveAttachments: () => image.resolveAttachments() }
      : {}),
    ...(typeof image.resolveImageAccess === 'function'
      ? {
          resolveImageAccess: (attachments, ref) => image.resolveImageAccess(attachments, ref),
        }
      : {}),
  });

  return {
    adapter,
    invalidate: () => {
      profiles = new Map([[QWENWORK_PROVIDER, buildProfile()]]);
    },
  };
}

/**
 * shim 的进程级单例。多个 provider 实例共享同一个监听端口，避免端口泄漏。
 *
 * 指标也必须与 shim 同生命周期：状态卡和聊天请求读写同一份窗口，
 * 否则请求写进 shim 自建计数器，卡片永远读到 0。
 */
const sharedChatMetrics = createMetrics();

/** @type {Promise<{ baseUrl: string, port: number, close: () => Promise<void> }> | null} */
let shimPromise = null;
/** shim 就绪后缓存的 baseUrl；未就绪为 null。 */
let shimBaseUrl = null;
/** shim 就绪后缓存的共享密钥；未就绪为 null（绝不下发浏览器）。 */
let shimSharedSecret = null;
/** 仍在运行、依赖 shim 的 apply() 实例数；最后一个卸载时才真正关闭。 */
let shimUsers = 0;
/** 测试/诊断用：close 实际被调用的次数。 */
let shimCloses = 0;
/** 测试注入点；生产环境恒为 null。 */
let shimFactory = null;

/**
 * 仅供单测替换 shim 启动实现，避免生命周期测试真的拉起 WASM/签名会话。
 * 传 null 恢复默认实现。
 */
export function __setChatShimFactoryForTest(factory) {
  shimFactory = typeof factory === 'function' ? factory : null;
}

/** 生命周期测试观测点。 */
export function __lifecycleStats() {
  return { shimUsers, shimCloses, catalogChangeListeners: catalogChangeListeners.size };
}

/**
 * 惰性启动环回聊天 shim。
 *
 * 失败不抛出：provider 仍要注册（否则模型不会出现在选择器里，设置卡片也
 * 会因 provider 缺失而信息不全），但 `shimBaseUrl` 保持 null，发起对话时
 * 会得到明确错误而非静默失败。
 *
 * @param {{ logger?: any, metrics?: ReturnType<typeof createMetrics> }} [opts]
 * @returns {Promise<string | null>}
 */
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
      // 从约定入口导入（实现在 chat-shim.js，signer-shim.js 是稳定转发层）
      const { startChatShim } = await import('./signer-shim.js');
      const { getValidCredential } = await import('./credentials-seam.js');
      return startChatShim({
        // 走 t1 接缝而非直读磁盘：接缝内部处理 token 过期自动刷新与
        // refresh-token 轮换回写，避免与 t1 形成两套凭据代际。
        getCredential: async () => getValidCredential(),
        // 端点不在此固定：chat-shim 的 getSession 每次随凭据解析
        // （resolveGatewayEndpoint，VPC 租户自动走租户网关）。
        logger: opts.logger,
        // 与状态卡共用一份指标窗口：shim 是进程级单例，指标也必须是。
        // 不传的话 shim 会自建一份，`/status` 里的「会话表现」永远是 0。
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
    opts.logger?.info?.(`dsh-qwen-connect: chat shim listening on 127.0.0.1:${shim.port}`);
    return shimBaseUrl;
  } catch {
    return null;
  }
}

/** 供测试/卸载使用：关闭 shim 并清空单例。 */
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
    /* 已失败或已关闭 */
  }
}

/** apply() 卸载时释放一个 shim 引用；归零才关闭监听端口。 */
async function releaseChatShimUser() {
  if (shimUsers > 0) shimUsers -= 1;
  if (shimUsers === 0) await stopChatShim();
}

/** 当前 shim 的 baseUrl（未就绪返回 null）。 */
export function chatShimBaseUrl() {
  return shimBaseUrl;
}

/** 当前 shim 的共享密钥（未就绪返回 null）。仅供进程内 resolveApiKey 使用，绝不下发。 */
export function chatShimSharedSecret() {
  return shimSharedSecret;
}

/** 仍在使用 trace 单例的 apply() 实例数。 */
let traceUsers = 0;
/** 仍在使用凭证接缝缓存的 apply() 实例数。 */
let credentialUsers = 0;
/** 每个 ctx 的装配状态：测试与诊断可读，宿主侧不依赖。 */
const applyStates = new WeakMap();

/** 仅供生命周期单测读取 per-ctx 状态。 */
export function __getApplyState(ctx) {
  return applyStates.get(ctx) ?? null;
}

/**
 * 卡片状态缓存（T3b 的 `createStatusCache` 契约在 T3a 先落地）。
 *
 * 只缓存一份脱敏后的状态快照；invalidate 递增 generation，使旧的在途加载
 * 结果无法回写。加载失败时若旧值仍在 staleOnErrorMs 内，返回 stale 旧值，
 * 让卡片在瞬时上游故障时保持可见。
 */
function createStatusCache(options = {}) {
  const ttlMs = options.ttlMs ?? 15_000;
  const staleOnErrorMs = options.staleOnErrorMs ?? 120_000;
  const now = options.now ?? Date.now;
  const entries = new Map();
  const generations = new Map();

  const generationOf = (key) => generations.get(key) ?? 0;

  async function get(key, load, opts = {}) {
    const generation = opts.generation ?? generationOf(key);
    const cached = entries.get(key);
    const at = now();
    if (!opts.force && cached !== undefined && at - cached.at <= ttlMs) {
      return {
        value: cached.value,
        at: cached.at,
        age: at - cached.at,
        stale: false,
        generation,
      };
    }
    let value;
    try {
      value = await load();
    } catch (error) {
      if (cached !== undefined && at - cached.at <= staleOnErrorMs) {
        return {
          value: cached.value,
          at: cached.at,
          age: at - cached.at,
          stale: true,
          generation,
          error,
        };
      }
      throw error;
    }
    const stamp = now();
    if (generationOf(key) === generation) entries.set(key, { value, at: stamp });
    return {
      value,
      at: stamp,
      age: 0,
      stale: false,
      generation,
      ...(generationOf(key) === generation ? {} : { superseded: true }),
    };
  }

  function invalidate(key, reason = 'unspecified') {
    if (typeof key !== 'string' || key === '') {
      clear();
      return { key: null, reason, generation: null };
    }
    const nextGeneration = generationOf(key) + 1;
    generations.set(key, nextGeneration);
    entries.delete(key);
    return { key, reason, generation: nextGeneration };
  }

  function clear() {
    entries.clear();
  }

  function stats() {
    return { size: entries.size, keys: [...entries.keys()] };
  }

  return { get, invalidate, clear, stats };
}

/**
 * 每个 apply() 独占的状态。模块级只保留不持有 ctx 的共享资源（shim / trace /
 * 凭证缓存）及其引用计数。
 */
function createApplyState(ctx) {
  const state = {
    ctx,
    // 与 shim 共用同一份窗口：聊天请求由 shim 记，卡片从这里读。
    metrics: sharedChatMetrics,
    statusCache: createStatusCache(),
    catalogRefresher: null,
    deps: null,
    disposers: [],
    cleaned: false,
    shimHeld: false,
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
    try {
      state.catalogRefresher?.dispose();
    } catch {
      /* 幂等清理失败不阻断后续释放 */
    }
    try {
      state.statusCache.clear();
    } catch {
      /* 同上 */
    }
    traceUsers = Math.max(0, traceUsers - 1);
    if (traceUsers === 0) {
      try {
        disposeTrace();
      } catch {
        /* trace 关闭失败不影响卸载 */
      }
    }
    credentialUsers = Math.max(0, credentialUsers - 1);
    if (credentialUsers === 0) {
      try {
        invalidateCredential('plugin-dispose');
      } catch {
        /* 凭证缓存清理失败不影响卸载 */
      }
    }
    try {
      if (state.shimHeld) {
        state.shimHeld = false;
        await releaseChatShimUser();
      }
    } catch {
      /* shim 关闭失败不影响卸载 */
    }
  };
  return state;
}

/**
 * 插件装配。
 *
 * @param {any} ctx
 * @param {any} config
 */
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

/**
 * 解析自动续跑守卫的配置。
 *
 * 默认开启：只有显式写 `stallGuard: false`（或 `{ enabled: false }`）才关闭；
 * 写成对象时可用 `maxContinues` 覆盖单轮续跑上限（非负整数，0 等于立即放弃）。
 * `applyConfig` 指本次 apply() 收到的配置对象（宿主配置优先）；
 * `persisted` 指自持 settings.json 里的 `stallGuard` 字段（卡片开关写回，
 * 形状与 applyConfig 相同）。两者都缺省时开启。
 * 优先级：宿主显式配置 > 自持文件 > 默认开启。
 *
 * @param {any} config 本次 apply() 的配置
 * @param {any} [persisted] settings.json 读出的守卫配置
 * @returns {{ enabled: boolean, maxContinues?: number, source: 'config' | 'settings' | 'default' }}
 */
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

function applyPlugin(ctx, config, state) {
  try {
    ctx.effect(() => state.cleanup);
  } catch (error) {
    ctx.logger?.warn?.('dsh-qwen-connect: lifecycle cleanup hook unavailable', error);
  }

  state.catalogRefresher = createCatalogRefresher({
    getCredential: getValidCredential,
    ...(ctx.logger === undefined ? {} : { logger: ctx.logger }),
    onCatalogChanged: () => {
      try {
        invalidateCredential('catalog-changed');
      } catch {
        /* 凭据失效失败不影响目录已更新 */
      }
      try {
        state.statusCache.invalidate('account', 'catalog-changed');
      } catch {
        /* 状态缓存清理失败不影响目录已更新 */
      }
      try {
        state.notifyChanged?.();
      } catch {
        /* 宿主通知失败不影响目录已更新 */
      }
    },
  });
  state.track(() => state.catalogRefresher.dispose());

  // ---- 模型偏好（开关 / 默认项）先于一切装载 ---------------------------
  // provider 注册与卡片都要读到同一份偏好，因此在 apply() 开头装载。
  // 读盘失败退化成「全部启用 + 无用户默认」——绝不影响 provider 注册。
  let applyPreferences = () => {};
  /** 自持 settings.json 里的守卫字段（读失败按「没配过」处理）。 */
  let persistedStallGuard;
  try {
    const prefs = loadModelPreferences();
    persistedStallGuard = prefs.stallGuard;
    applyPreferences = (values) =>
      setModelPreferences({
        disabled: values?.disabled,
        defaultModel: values?.defaultModel,
      });
    applyPreferences(prefs);
  } catch (error) {
    ctx.logger?.warn?.('dsh-qwen-connect: model preferences unavailable', error);
  }

  /**
   * 偏好变更后让宿主重读模型列表。与目录刷新同一条链路：关掉的模型必须
   * 立刻从选择器消失，否则「开关」只是卡片上的装饰。
   */
  const onPreferencesChanged = () => {
    try {
      state.statusCache.invalidate('account', 'preferences-changed');
    } catch {
      /* 缓存清理失败不影响写回结果 */
    }
    notifyCatalogChangeHosts();
  };

  // ---- 设置卡片数据源 ------------------------------------------------
  // 无论 provider 是否注册成功，卡片都要能显示——它是阶段 B 的主要可见成果。
  // 守卫句柄先声明：deps.stallGuard 要读它，实际装配在下方（同一 apply 内）。
  const stallGuardHolder = { dispose: null, options: null };
  /**
   * 当前实际生效的守卫状态（宿主配置优先，故以 holder 为准，不读文件）。
   * `source` 告诉卡片这个开关归谁管：宿主配置接管时按钮禁用。
   */
  const stallGuardState = () => ({
    enabled: stallGuardHolder.options?.enabled === true,
    ...(stallGuardHolder.options?.source === undefined
      ? {}
      : { source: stallGuardHolder.options.source }),
    ...(stallGuardHolder.options?.maxContinues === undefined
      ? {}
      : { maxContinues: stallGuardHolder.options.maxContinues }),
  });
  state.deps = {
    getAccountContext,
    tokenAvailable: isWired,
    models: catalogForCard,
    // 目录来源元信息：卡片据此如实标注「上游实时 / 静态兜底 / 已过期」。
    // 读状态也是一次合理的刷新时机（卡片展开即拉取）。
    catalog: () => {
      try {
        state.catalogRefresher.ensureFresh();
      } catch {
        /* 刷新失败不影响返回上次目录 */
      }
      return state.catalogRefresher.getMeta();
    },
    // 上游实测性能（首 token 延迟 / 输出速率）——由 shim 采样累积。
    perf: perfSummary,
    provider: QWENWORK_PROVIDER,
    // 偏好写回：落盘 + 生效 + 通知宿主，三步在一个动作里完成。
    setPreferences: (patch) => {
      const saved = updateModelPreferences(patch, {
        apply: applyPreferences,
        logger: ctx.logger,
      });
      onPreferencesChanged();
      return { persisted: saved.persisted, ...saved.values };
    },
    // 卡片开关：落盘 + 立刻换装监听器（不必重启 DSH）。
    // 宿主配置显式写了 stallGuard 时以宿主为准，返回值如实反映实际生效状态。
    setStallGuard: (value) => {
      const saved = updateModelPreferences(
        { stallGuard: value },
        { apply: applyPreferences, logger: ctx.logger },
      );
      mountStallGuard(resolveStallGuardOptions(config, saved.values.stallGuard));
      const applied = stallGuardState();
      try {
        state.statusCache.invalidate('account', 'stall-guard-changed');
      } catch {
        /* 缓存失效失败不影响切换本身 */
      }
      return {
        persisted: saved.persisted,
        stallGuard: applied,
        ...(saved.error === undefined ? {} : { error: saved.error }),
      };
    },
    // T3b 只消费这些字段，无需再改 lib/index.js。
    snapshotMetrics: () => state.metrics.snapshot(),
    snapshotDiagnostics: () => traceSnapshot(),
    // 自动续跑守卫的当前生效状态（卡片据此渲染开关）。
    stallGuard: stallGuardState,
    invalidateStatus: (reason = 'unspecified', key = 'account') =>
      state.statusCache.invalidate(key, reason),
    statusCache: state.statusCache,
  };
  ctx.inject(['webServer'], (webCtx) => {
    registerQwenWorkStatusRoute(webCtx, state.deps);
  });

  // ---- 设置持久化：自持 settings.json（见 lib/settings-store.js） ------
  // 不走宿主的配置写回：宿主 0.1.7 起已删除 installSection（本插件此前每次
  // 调用都在抛 TypeError，被 try/catch 吞掉，等于从未生效）；现役的
  // settings.update 会把偏好写进 profile 的 cordis.patch.yml，且字段须标
  // .volatile()。模型开关是高频点击，自持文件更轻、更可控，也避免 profile
  // patch 膨胀。装载点在 apply() 开头（loadModelPreferences → models.js）。

  // ---- 「只说不做」自动续跑守卫 ----------------------------------------
  // 挂在 agent/turn-stopping 上，仅对 provider === 'qwenwork' 的轮次生效。
  // 默认开启；宿主配置 `stallGuard` 优先于卡片开关写进自持文件的同名字段。
  // 卡片切换要即时生效，所以监听器做成可换装的：先卸旧的，再装新的。
  const mountStallGuard = (options) => {
    stallGuardHolder.options = options;
    try {
      stallGuardHolder.dispose?.();
    } catch {
      /* 旧监听注销失败不得阻断重新安装 */
    }
    stallGuardHolder.dispose = null;
    if (options.enabled !== true) return;
    try {
      stallGuardHolder.dispose = installStallGuard(ctx, {
        logger: ctx.logger,
        ...(options.maxContinues === undefined ? {} : { maxContinues: options.maxContinues }),
      });
    } catch (error) {
      ctx.logger?.warn?.('dsh-qwen-connect: stall-guard installation failed', error);
    }
  };
  // 单个句柄随 apply 卸载：反复切换不会让 disposers 无限增长。
  state.track(() => stallGuardHolder.dispose?.());
  mountStallGuard(resolveStallGuardOptions(config, persistedStallGuard));

  // ---- 动态模型目录预热 ----------------------------------------------
  // 拉一次上游目录，让选择器首次展开就是真实在售模型。refresh() 内部
  // 已兜住所有异常（失败只标脏并保留静态兜底），这里再包一层 try/catch
  // 兜住「刷新器构造本身失败」——apply() 永不抛是红线。
  try {
    if (config?.__test?.disableCatalogWarmup !== true) {
      void state.catalogRefresher.refresh();
    }
  } catch (error) {
    ctx.logger?.warn?.('dsh-qwen-connect: model catalog warm-up skipped', error);
  }

  // ---- provider 注册 --------------------------------------------------
  //
  // 先启动 shim，再注册 provider：`getModels()` 才能拿到真实 baseUrl。
  // 即便 shim 启动失败（例如 wasm.bin 缺失），也照常注册 provider —— 让模型
  // 仍出现在选择器、设置卡片信息完整，同时对话请求给出明确错误。
  shimUsers += 1;
  state.shimHeld = true;
  void ensureChatShim({ logger: ctx.logger })
    .then((baseUrl) => {
      if (baseUrl === null) {
        ctx.logger?.warn?.(
          'dsh-qwen-connect: chat shim unavailable; qwenwork models will be listed but chat requests will fail',
        );
      }
    })
    .catch(() => {
      /* ensureChatShim 内部已兜底 */
    });

  try {
    const { adapter, invalidate } = createQwenWorkAdapter(
      () => shimBaseUrl ?? SHIM_UNAVAILABLE_BASE_URL,
      // 等待 shim 就绪后再取密钥：apply() 里的 ensureChatShim() 是异步的，
      // 而 pi-ai 可能在它就绪前就调用 resolveApiKey。返回 null 会让请求
      // 丢掉鉴权头（见 resolveApiKey 处注释），因此这里必须 await。
      async () => {
        if (shimSharedSecret !== null) return shimSharedSecret;
        await ensureChatShim({ logger: ctx.logger }).catch(() => null);
        return shimSharedSecret;
      },
      // 图片链路：从 ctx 取 DSH 的附件服务（与官方 provider 同一做法）。
      // 服务缺失时 **不** 传 resolveAttachments —— 此时模型描述符也不会声明
      // image（见 resolveImageSupport），保证「声明」与「能力」始终一致。
      imageDepsFrom(ctx),
      // per-ctx 刷新器：卸载时随 state 一起 dispose，不残留全局单例。
      state.catalogRefresher,
    );
    // 目录刷新成功后，把「重建 profiles + 通知宿主重读列表」挂到刷新器上。
    // 缺一不可：
    //   - invalidate() 让 PiAiAdapter 的 profiles Map 换新身份，逼其重建
    //     快照并重新 setProvider（否则 memoized snapshot 里是旧目录）；
    //   - ctx.emit('llm/adapters-updated') 让宿主选择器真的发起一次重读。
    // 两个动作缺一不可（见上）。
    const notify = () => {
      try {
        invalidate();
      } catch (error) {
        ctx.logger?.warn?.('dsh-qwen-connect: invalidate after catalog change failed', error);
      }
      try {
        if (typeof ctx.emit === 'function') ctx.emit('llm/adapters-updated');
      } catch (error) {
        ctx.logger?.warn?.('dsh-qwen-connect: emit adapters-updated failed', error);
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
      releaseAdapter = ctx.llm.registerAdapter([QWENWORK_PROVIDER], adapter);
      releaseDirectory = ctx.llm.registerConfigurableProviders([
        {
          provider: QWENWORK_PROVIDER,
          displayName: 'QwenWork',
          settingsNs: QWENWORK_SETTINGS_NS,
          settingsPath: [],
          declared: false,
        },
      ]);
    } catch (error) {
      if (releaseAdapter === undefined || releaseDirectory === undefined) {
        releaseAdapter?.();
        releaseDirectory?.();
      }
      throw error;
    }
    state.track(releaseAdapter);
    state.track(releaseDirectory);
    ctx.logger?.info?.('dsh-qwen-connect: qwenwork provider registered (phase A-2, shim-backed)');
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
