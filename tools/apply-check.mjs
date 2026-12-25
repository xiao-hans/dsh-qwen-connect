/**
 * 用假的 ctx 驱动 `apply()`，验证双站点原生 MaaS provider 注册的行为契约：
 *  - 注册 ['qwenwork', 'qwenwork-intl'] 与两个 configurable provider 目录项
 *  - 挂载全部 status / settings / refresh / login / identities 路由（status 仍为最后挂载项）
 *  - 失败路径不抛出（红线 1）
 */

import assert from 'node:assert/strict';

const say = (s) => process.stdout.write(`${s}\n`);
const { apply, QWENWORK_PROVIDER, QWENWORK_INTL_PROVIDER, QWENWORK_SETTINGS_NS } = await import(
  '../lib/index.js'
);

function makeCtx() {
  const calls = { adapters: [], directories: [], routes: [], effects: [], emits: [] };
  const ctx = {
    logger: { info() {}, warn() {}, error() {}, debug() {} },
    emit(event) {
      calls.emits.push(event);
    },
    effect(fn, label) {
      calls.effects.push(label ?? '(anonymous)');
      const dispose = fn();
      return dispose;
    },
    inject(deps, fn) {
      if (deps.includes('webServer')) {
        fn({
          webServer: {
            register(spec) {
              calls.routes.push(spec);
              return () => {};
            },
          },
          effect: ctx.effect,
          logger: ctx.logger,
          llm: ctx.llm,
        });
      }
    },
    get() {
      return undefined;
    },
    llm: {
      registerAdapter(providers, adapter) {
        calls.adapters.push({ providers, adapter });
        return () => {};
      },
      registerConfigurableProviders(list) {
        calls.directories.push(list);
        return () => {};
      },
    },
  };
  return { ctx, calls };
}

// ---------------------------------------------------------------- 正常路径
{
  const { ctx, calls } = makeCtx();
  let threw = false;
  try {
    apply(ctx, { __test: { disableCatalogWarmup: true } });
  } catch (error) {
    threw = true;
    say(`✖ apply 抛出了异常: ${error.message}`);
  }
  assert.equal(threw, false, 'apply 不得抛出（否则 DSH 会显示红色横幅）');
  say('✔ apply() 未抛出异常');

  assert.equal(calls.adapters.length, 1, '必须注册一个双站点原生 adapter');
  assert.deepEqual(calls.adapters[0].providers, [QWENWORK_PROVIDER, QWENWORK_INTL_PROVIDER]);
  assert.equal(QWENWORK_PROVIDER, 'qwenwork');
  assert.equal(QWENWORK_INTL_PROVIDER, 'qwenwork-intl');
  say(`✔ registerAdapter: providers=[${calls.adapters[0].providers}]`);

  const adapter = calls.adapters[0].adapter;
  assert.equal(typeof adapter.listModels, 'function');
  assert.equal(typeof adapter.resolveModel, 'function');
  assert.equal(typeof adapter.stream, 'function');
  say('✔ adapter 具备 LlmAdapter 原生接口（listModels / resolveModel / stream）');

  assert.equal(calls.directories.length, 1, '必须注册 configurable provider 目录');
  assert.equal(calls.directories[0].length, 2, '必须注册国内/国际两个站点');
  assert.equal(calls.directories[0][0].provider, 'qwenwork');
  assert.equal(calls.directories[0][0].settingsNs, QWENWORK_SETTINGS_NS);
  assert.equal(calls.directories[0][0].declared, false);
  assert.equal(calls.directories[0][1].provider, 'qwenwork-intl');
  assert.equal(calls.directories[0][1].displayName, 'QwenWork Global');
  assert.equal(calls.directories[0][1].declared, false);
  say(`✔ registerConfigurableProviders: ${calls.directories[0].map((e) => e.provider).join(', ')}`);

  const routePaths = calls.routes.map((r) => r.path);
  for (const requiredPath of [
    '/plugins/dsh-qwen-connect/refresh',
    '/plugins/dsh-qwen-connect/settings',
    '/plugins/dsh-qwen-connect/login/start',
    '/plugins/dsh-qwen-connect/login/status',
    '/plugins/dsh-qwen-connect/login/pat',
    '/plugins/dsh-qwen-connect/login/desktop-reuse',
    '/plugins/dsh-qwen-connect/logout',
    '/plugins/dsh-qwen-connect/identities',
    '/plugins/dsh-qwen-connect/identities/switch',
    '/plugins/dsh-qwen-connect/status',
  ]) {
    assert.ok(routePaths.includes(requiredPath), `缺少路由 ${requiredPath}`);
  }
  assert.equal(routePaths[routePaths.length - 1], '/plugins/dsh-qwen-connect/status', 'status 路由须保持最后注册');
  assert.ok(calls.routes.every((r) => r.auth === 'required'), '所有路由均须声明 auth: required');
  say(`✔ 全部 ${routePaths.length} 条路由已挂载（status 在最后，均声明 auth: required）`);

  assert.ok(calls.effects.length > 0, '必须通过 ctx.effect 注册清理函数');
  say(`✔ ctx.effect 注册了 ${calls.effects.length} 个清理项`);
}

// ---------------------------------------------------------------- 降级路径
{
  const { ctx } = makeCtx();
  ctx.llm.registerAdapter = () => {
    throw new Error('模拟 DSH 注册 API 变更');
  };
  let threw = false;
  try {
    apply(ctx, { __test: { disableCatalogWarmup: true } });
  } catch {
    threw = true;
  }
  assert.equal(threw, false, 'provider 注册失败时 apply 必须吞掉异常');
  say('✔ llm 注册失败时 apply 未抛出（降级安全）');
}

// ---------------------------------------------------------------- 无 webServer
{
  const ctx = {
    logger: { info() {}, warn() {}, error() {}, debug() {} },
    effect(fn) {
      fn();
      return () => {};
    },
    inject() {},
    get() {
      return undefined;
    },
    llm: {
      registerAdapter() {
        return () => {};
      },
      registerConfigurableProviders() {
        return () => {};
      },
    },
  };
  let threw = false;
  try {
    apply(ctx, { __test: { disableCatalogWarmup: true } });
  } catch {
    threw = true;
  }
  assert.equal(threw, false, '无 webServer 时 apply 也不得抛出');
  say('✔ 无 webServer 环境下 apply 未抛出');
}

say('\n全部检查通过。');
process.exit(0);
