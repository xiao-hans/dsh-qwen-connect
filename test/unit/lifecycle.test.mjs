// apply() 生命周期托管：所有监听、刷新器、shim 引用必须在卸载时归零。
//
// 由于 host peer 依赖（@earendil-works/pi-ai / @deepseek-ai/dsh-llm）只在
// 已安装的 dist/node_modules 里，裸源码树可能 import 不到；此时跳过而不是
// 制造第 6 个基线失败。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  resetCatalog,
  resetModelPreferences,
  setActiveCatalog,
} from '../../lib/models.js';
import { resetSettingsStore } from '../../lib/settings-store.js';

async function loadIndex(t) {
  try {
    return await import('../../lib/index.js');
  } catch (error) {
    if (error?.code === 'ERR_MODULE_NOT_FOUND') {
      t.skip(`host peer dependency unavailable: ${error.message.split('\n')[0]}`);
      return null;
    }
    throw error;
  }
}

function createFakeCtx() {
  const handlers = new Map();
  const effects = [];
  const routes = [];
  const adapters = [];
  const directories = [];
  const emitted = [];
  const logger = {
    info() {},
    warn() {},
    error() {},
    debug() {},
  };

  const webCtx = {
    logger,
    effect(fn) {
      const dispose = fn();
      effects.push(dispose);
      return () => {
        const index = effects.indexOf(dispose);
        if (index >= 0) effects.splice(index, 1);
        return dispose?.();
      };
    },
    webServer: {
      register(route) {
        routes.push(route);
        return () => {
          const index = routes.indexOf(route);
          if (index >= 0) routes.splice(index, 1);
        };
      },
    },
  };

  const ctx = {
    logger,
    get() {
      return undefined;
    },
    on(event, handler) {
      const list = handlers.get(event) ?? [];
      list.push(handler);
      handlers.set(event, list);
      return () => {
        const current = handlers.get(event) ?? [];
        const index = current.indexOf(handler);
        if (index >= 0) current.splice(index, 1);
      };
    },
    effect(fn) {
      const dispose = fn();
      effects.push(dispose);
      return () => {
        const index = effects.indexOf(dispose);
        if (index >= 0) effects.splice(index, 1);
        return dispose?.();
      };
    },
    inject(names, callback) {
      if (names.includes('webServer')) callback(webCtx);
    },
    emit(event, payload) {
      emitted.push({ event, payload });
    },
    llm: {
      registerAdapter(ids, adapter) {
        const existing = adapters.findIndex((item) => item.ids.some((id) => ids.includes(id)));
        if (existing >= 0) adapters.splice(existing, 1);
        adapters.push({ ids, adapter });
        return () => {
          const index = adapters.findIndex((item) => item.adapter === adapter);
          if (index >= 0) adapters.splice(index, 1);
        };
      },
      registerConfigurableProviders(entries) {
        for (const entry of entries) {
          const existing = directories.findIndex((item) => item.provider === entry.provider);
          if (existing >= 0) directories.splice(existing, 1);
        }
        directories.push(...entries);
        return () => {
          for (const entry of entries) {
            const index = directories.indexOf(entry);
            if (index >= 0) directories.splice(index, 1);
          }
        };
      },
    },
  };

  const unload = async () => {
    const pending = effects.splice(0).reverse();
    for (const dispose of pending) {
      if (typeof dispose === 'function') await dispose();
    }
  };

  const handlerCount = (event) => (handlers.get(event) ?? []).length;

  return {
    ctx,
    webCtx,
    handlers,
    routes,
    adapters,
    directories,
    emitted,
    unload,
    handlerCount,
  };
}

test('apply 生命周期：两次装配 + 卸载后监听归零、shim 只 close 一次', async (t) => {
  const mod = await loadIndex(t);
  if (mod === null) return;

  resetCatalog();
  resetModelPreferences();
  let closeCalls = 0;
  mod.__setChatShimFactoryForTest(async () => ({
    baseUrl: 'http://127.0.0.1:9',
    port: 9,
    sharedSecret: 'test-secret',
    close: async () => {
      closeCalls += 1;
    },
  }));

  const harness = createFakeCtx();
  try {
    mod.apply(harness.ctx, { __test: { disableCatalogWarmup: true } });
    const first = mod.__getApplyState(harness.ctx);
    assert.ok(first, 'apply 后应能读到 per-ctx state');
    mod.apply(harness.ctx, { __test: { disableCatalogWarmup: true } });
    const second = mod.__getApplyState(harness.ctx);
    assert.notEqual(first, second, '第二次 apply 必须创建新的 state');

    assert.equal(harness.handlerCount('session/event'), 2);
    assert.equal(harness.handlerCount('agent/turn-stopping'), 2);
    assert.equal(harness.adapters.length, 1, 'adapter 注册幂等：同一 provider 只留一份');
    assert.equal(harness.directories.length, 2, '应注册国内版与国际版两个目录项');
    assert.ok(harness.routes.some((route) => route.path.endsWith('/status')));
    assert.ok(harness.routes.every((route) => route.auth === 'required'), '所有路由均须声明 auth: required');
    assert.equal(mod.__lifecycleStats().shimUsers, 0, '原生 MaaS 模式不再自动启动 loopback shim');
    assert.equal(typeof first.deps.forSite, 'function', '必须提供按站点分发器 forSite');

    for (const state of [first, second]) {
      assert.equal(typeof state.deps.snapshotMetrics, 'function');
      assert.equal(typeof state.deps.snapshotDiagnostics, 'function');
      assert.equal(typeof state.deps.invalidateStatus, 'function');
      assert.equal(typeof state.deps.credentialCacheStats, 'function');
      assert.equal(typeof state.deps.invalidateCredential, 'function');
      assert.equal(typeof state.deps.refreshCatalog, 'function');
      assert.equal('gatewayHost' in state.deps, true);
      assert.equal(typeof state.deps.statusCache.get, 'function');
      assert.equal(typeof state.deps.statusCache.stats().enabled, 'boolean');
      assert.equal(typeof state.deps.catalog().nextRefreshInMs, 'number');
      assert.equal(state.deps.invalidateStatus('test').generation, 1);
    }

    await harness.unload();

    assert.equal(harness.handlerCount('session/event'), 0, 'stall-guard 监听必须完全解除');
    assert.equal(harness.handlerCount('agent/turn-stopping'), 0);
    assert.equal(harness.routes.length, 0);
    assert.equal(harness.adapters.length, 0);
    assert.equal(harness.directories.length, 0);
    assert.equal(closeCalls, 0, '未启动 shim 时不应触发 close');
    assert.equal(mod.__lifecycleStats().shimUsers, 0);
    assert.equal(mod.__lifecycleStats().catalogChangeListeners, 0);
    for (const state of [first, second]) {
      assert.equal(state.catalogRefresher.disposed, true);
      assert.equal(state.catalogRefresher.inFlight, null);
    }
  } finally {
    mod.__setChatShimFactoryForTest(null);
    resetCatalog();
    resetModelPreferences();
  }
});

test('状态卡与双站点 MaaS 运行时共用同一份指标窗口', async (t) => {
  const mod = await loadIndex(t);
  if (mod === null) return;

  resetCatalog();
  resetModelPreferences();
  const harness = createFakeCtx();
  try {
    mod.apply(harness.ctx, { __test: { disableCatalogWarmup: true } });
    const state = mod.__getApplyState(harness.ctx);
    assert.ok(state.runtimes.has('cn') && state.runtimes.has('intl'), '应装配 cn 与 intl 双站点运行时');
    assert.equal(
      state.deps.snapshotMetrics().chat.count,
      0,
      '未发生请求时窗口应为空，而不是缺字段',
    );
    state.metrics.recordChat({ ok: true, code: 'OK', ttftMs: 1200, totalMs: 3000, outputChars: 10 });
    const snapshot = state.deps.snapshotMetrics();
    assert.equal(snapshot.chat.count, 1, 'adapter 记的请求必须出现在卡片快照里');
    assert.equal(snapshot.chat.ok, 1);

    await harness.unload();
  } finally {
    resetCatalog();
    resetModelPreferences();
  }
});

test('stallGuard 开关：默认开启，显式 false 才关闭', async (t) => {
  const mod = await loadIndex(t);
  if (mod === null) return;

  mod.__setChatShimFactoryForTest(async () => ({
    baseUrl: 'http://127.0.0.1:9',
    port: 9,
    sharedSecret: 'test-secret',
    close: async () => {},
  }));

  const on = createFakeCtx();
  const off = createFakeCtx();
  const tuned = createFakeCtx();
  try {
    mod.apply(on.ctx, { __test: { disableCatalogWarmup: true } });
    assert.equal(on.handlerCount('agent/turn-stopping'), 1, '默认必须装配守卫');

    mod.apply(off.ctx, { stallGuard: false, __test: { disableCatalogWarmup: true } });
    assert.equal(off.handlerCount('agent/turn-stopping'), 0, '关闭后不得注册续跑钩子');
    assert.equal(off.handlerCount('session/event'), 0, '关闭后也不得订阅会话事件');

    // 对象形态（含非法上限）仍视为开启：只有显式 false 才关。
    mod.apply(tuned.ctx, {
      stallGuard: { maxContinues: -1 },
      __test: { disableCatalogWarmup: true },
    });
    assert.equal(tuned.handlerCount('agent/turn-stopping'), 1, '对象形态默认仍是开启');

    await on.unload();
    await off.unload();
    await tuned.unload();
  } finally {
    mod.__setChatShimFactoryForTest(null);
    resetCatalog();
    resetModelPreferences();
  }
});

test('stallGuard 卡片开关：热切换保留监听与 stopped 锁，状态可被 deps 读到', async (t) => {
  const mod = await loadIndex(t);
  if (mod === null) return;

  const prevDataDir = process.env.QWEN_CONNECT_DATA_DIR;
  const tempDataDir = mkdtempSync(join(tmpdir(), 'qwen-lifecycle-guard-'));
  process.env.QWEN_CONNECT_DATA_DIR = tempDataDir;
  resetSettingsStore();

  mod.__setChatShimFactoryForTest(async () => ({
    baseUrl: 'http://127.0.0.1:9',
    port: 9,
    sharedSecret: 'test-secret',
    close: async () => {},
  }));

  const harness = createFakeCtx();
  const managed = createFakeCtx();
  try {
    mod.apply(harness.ctx, { __test: { disableCatalogWarmup: true } });
    const state = mod.__getApplyState(harness.ctx);
    assert.equal(harness.handlerCount('agent/turn-stopping'), 1, '默认开启');
    assert.equal(state.deps.stallGuard().enabled, true, 'deps 必须报告实际生效状态');

    // 在开启态下记录一个被打断的会话
    const session = {
      events: [
        {
          type: 'assistant/message',
          data: {
            turn: 1,
            message: {
              source: { provider: 'qwenwork' },
              content: [{ type: 'text', text: '我先去查看配置：' }],
            },
          },
        },
      ],
    };
    for (const fn of harness.handlers.get('session/event') ?? []) {
      fn(session, { type: 'turn/end', data: { turn: 1, reason: { kind: 'aborted' } } });
    }

    // 卡片把开关切到关：保留单监听以持续追踪 stopped，但跳过续跑。
    state.deps.setStallGuard(false);
    assert.equal(harness.handlerCount('agent/turn-stopping'), 1, '热切时不得卸载重装监听');
    assert.equal(state.deps.stallGuard().enabled, false, '状态读数必须翻转');

    // 再切回开：仍只有 1 个句柄，且此前会话的 stopped 锁依然保留。
    state.deps.setStallGuard(true);
    assert.equal(harness.handlerCount('agent/turn-stopping'), 1, '切回后不得累积第二个句柄');
    assert.equal(state.deps.stallGuard().enabled, true);

    const steered = [];
    const agent = {
      session,
      inbox: { hasPending: false },
      steer(msg) {
        steered.push(msg);
      },
    };
    for (const fn of harness.handlers.get('agent/turn-stopping') ?? []) {
      await fn({ agent, turn: 1, signal: new AbortController().signal });
    }
    assert.equal(steered.length, 0, '热切后原有会话的 stopped 锁仍不得丢失');

    // 宿主配置显式接管时，卡片写回不得改变实际状态（按钮禁用的兜底）。
    mod.apply(managed.ctx, {
      stallGuard: false,
      __test: { disableCatalogWarmup: true },
    });
    const managedState = mod.__getApplyState(managed.ctx);
    managedState.deps.setStallGuard(true);
    assert.equal(managed.handlerCount('agent/turn-stopping'), 0, '宿主配置 false 时卡片写回不得开启');
    assert.equal(managedState.deps.stallGuard().enabled, false);
    assert.equal(managedState.deps.stallGuard().source, 'config', '接管时必须标注来源');

    await harness.unload();
    await managed.unload();
  } finally {
    mod.__setChatShimFactoryForTest(null);
    resetCatalog();
    resetModelPreferences();
    resetSettingsStore();
    if (prevDataDir === undefined) delete process.env.QWEN_CONNECT_DATA_DIR;
    else process.env.QWEN_CONNECT_DATA_DIR = prevDataDir;
    rmSync(tempDataDir, { recursive: true, force: true });
  }
});

test('QwenWorkMaasAdapter：双站点注册、retryPolicy >= 60s 与目录通知对齐', async (t) => {
  const mod = await loadIndex(t);
  if (mod === null) return;

  const prevDataDir = process.env.QWEN_CONNECT_DATA_DIR;
  const tempDataDir = mkdtempSync(join(tmpdir(), 'qwen-lifecycle-adapter-'));
  process.env.QWEN_CONNECT_DATA_DIR = tempDataDir;
  resetSettingsStore();
  resetCatalog();
  resetModelPreferences();

  const harness = createFakeCtx();
  try {
    mod.apply(harness.ctx, { __test: { disableCatalogWarmup: true } });
    const state = mod.__getApplyState(harness.ctx);
    const adapter = harness.adapters[0]?.adapter;
    assert.ok(adapter, '必须注册 adapter');
    assert.deepEqual(harness.adapters[0].ids, ['qwenwork', 'qwenwork-intl']);
    assert.equal(adapter.providerInfo('qwenwork').name, 'QwenWork');
    assert.equal(adapter.providerInfo('qwenwork-intl').name, 'QwenWork Global');

    const policy = adapter.providerRetryPolicy('qwenwork');
    const maxDelayMs = policy?.backoff?.maxDelayMs ?? policy?.maxDelayMs;
    assert.ok(maxDelayMs >= 60_000, `retryPolicy maxDelayMs 应 >= 60000，实际 ${maxDelayMs}`);

    const intlTarget = adapter.imageRequestTarget('qwenwork-intl', 'm', {
      width: 4000,
      height: 4000,
      bytes: 1024,
    });
    assert.equal(intlTarget.maxImageBytes, 4 * 1024 * 1024);

    state.notifyChanged();
    assert.ok(
      harness.emitted.some((e) => e.event === 'llm/adapters-updated'),
      'notify 应触发 llm/adapters-updated',
    );
    assert.ok(
      harness.emitted.some((e) => e.event === 'llm/models-updated' && e.payload === 'qwenwork'),
      'notify 应触发 llm/models-updated(qwenwork)',
    );
    assert.ok(
      harness.emitted.some((e) => e.event === 'llm/models-updated' && e.payload === 'qwenwork-intl'),
      'notify 应触发 llm/models-updated(qwenwork-intl)',
    );
  } finally {
    await harness.unload();
    resetCatalog();
    resetModelPreferences();
    resetSettingsStore();
    if (prevDataDir === undefined) delete process.env.QWEN_CONNECT_DATA_DIR;
    else process.env.QWEN_CONNECT_DATA_DIR = prevDataDir;
    rmSync(tempDataDir, { recursive: true, force: true });
  }
});

test('state.deps.refreshCatalog：目录刷新失败（stale:true 或带 error）时 reject 并保留旧目录', async (t) => {
  const mod = await loadIndex(t);
  if (mod === null) return;

  resetCatalog();
  resetModelPreferences();
  setActiveCatalog([
    {
      id: 'retained-model',
      shortName: '保留模型',
      billingRate: 0.5,
      supportsImages: true,
      contextWindow: 1_000_000,
      maxTokens: 32000,
      isDefault: true,
    },
  ]);

  const harness = createFakeCtx();
  try {
    mod.apply(harness.ctx, { __test: { disableCatalogWarmup: true } });
    const state = mod.__getApplyState(harness.ctx);
    const cnRuntime = state.runtimes.get('cn');
    cnRuntime.refreshCatalog = async () => ({
      source: 'upstream',
      fetchedAt: null,
      stale: true,
      error: 'offline fixture catalog error',
      kind: 'service-unavailable',
      hint: null,
      count: 1,
      nextRefreshInMs: 60_000,
    });

    await assert.rejects(
      () => state.deps.refreshCatalog(),
      (error) =>
        error?.code === 'CATALOG_REFRESH_FAILED' &&
        error?.kind === 'service-unavailable' &&
        error?.message.includes('offline fixture catalog error'),
    );
    assert.deepEqual(
      state.deps.models().map((m) => m.id),
      ['retained-model'],
      '目录刷新失败后仍保留旧目录',
    );
  } finally {
    await harness.unload();
    resetCatalog();
    resetModelPreferences();
  }
});

test('apply 永不抛：provider 注册失败也降级为日志 + 清理', async (t) => {
  const mod = await loadIndex(t);
  if (mod === null) return;

  const harness = createFakeCtx();
  harness.ctx.llm.registerAdapter = () => {
    throw new Error('host registry exploded');
  };
  mod.__setChatShimFactoryForTest(async () => ({
    baseUrl: 'http://127.0.0.1:9',
    port: 9,
    sharedSecret: 'test-secret',
    close: async () => {},
  }));

  try {
    assert.doesNotThrow(() => mod.apply(harness.ctx, { __test: { disableCatalogWarmup: true } }));
    await harness.unload();
    assert.equal(harness.handlerCount('session/event'), 0);
    assert.equal(mod.__lifecycleStats().shimUsers, 0);
  } finally {
    mod.__setChatShimFactoryForTest(null);
  }
});
