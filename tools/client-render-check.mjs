// tools/client-render-check.mjs
// 在 Node 里模拟浏览器环境，加载 client.js 并渲染卡片，验证不抛异常。
// 用 react-dom/server 做 SSR 渲染 —— 能真正执行组件代码而不需要浏览器 DOM。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createRequire } from 'node:module';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = path.resolve(HERE, '..');
const require = createRequire(import.meta.url);

// 定位 react 与 react-dom：优先 DSH_REACT_MODULES，其次 DSH 的 profile
// node_modules，再次本机 npm 缓存里带 react 的依赖树（无 DSH 环境的开发机兜底）。
//
// 关键：react / react/jsx-runtime / react-dom/server 必须来自**同一个 root**。
// 混用两份 React 会触发 `Invalid hook call`（主仓常见：有 react 但没有
// react-dom），所以先找能同时解析三件套的 root，再统一从该 root 取。
const REACT_BUNDLE = ['react', 'react/jsx-runtime', 'react-dom/server'];
let depRootCache;
function dependencyRoots() {
  const roots = [];
  if (process.env.DSH_REACT_MODULES) roots.push(path.resolve(process.env.DSH_REACT_MODULES));
  const roaming = process.env.APPDATA ?? path.join(process.env.USERPROFILE ?? '', 'AppData', 'Roaming');
  roots.push(path.join(roaming, 'dsh-desktop', 'harness', 'profiles', 'node_modules'));
  roots.push(
    path.join(process.env.USERPROFILE ?? '', '.dsh', 'profiles', 'node_modules'),
    path.join(process.env.LOCALAPPDATA ?? '', 'npm-cache', '_npx', '1e7f6d9597241db0', 'node_modules'),
  );
  return roots;
}
function resolveFromRoot(root, name) {
  return createRequire(path.join(root, 'noop.js'))(name);
}
function findDepRoot() {
  if (depRootCache !== undefined) return depRootCache;
  for (const root of dependencyRoots()) {
    try {
      for (const name of REACT_BUNDLE) resolveFromRoot(root, name);
      depRootCache = root;
      return root;
    } catch {
      // 这个 root 缺件，换下一个；绝不在 root 之间拼凑三件套。
    }
  }
  // 最后才看 Node 自身的解析结果；同样要求三件套全齐。
  try {
    for (const name of REACT_BUNDLE) require(name);
    depRootCache = null;
    return null;
  } catch (error) {
    throw new Error(`无法在同一依赖根下解析 ${REACT_BUNDLE.join(' / ')}：${error.message}`);
  }
}
function loadDep(name) {
  const root = findDepRoot();
  return root === null ? require(name) : resolveFromRoot(root, name);
}

let react, jsxRuntime, server;
try {
  react = loadDep('react');
  jsxRuntime = loadDep('react/jsx-runtime');
  server = loadDep('react-dom/server');
} catch (e) {
  console.error('无法加载 react/react-dom，请在有 DSH 依赖的环境运行：', e.message);
  process.exit(2);
}
console.log(`✅ React 依赖同源 | ${findDepRoot() ?? 'Node 默认解析'}`);

// ---- 捕获 client.js 注册的模块 ----
let registered = null;
const loadCalls = [];

globalThis.window = {
  __ModuleLoader__: {
    load(config) {
      loadCalls.push(config);
      registered = config;
    },
  },
};

// client.js 用 `require('react')` 等 —— 提供一个满足它的 require
function fakeRequire(id) {
  if (id === 'react') return react;
  if (id === 'react/jsx-runtime') return jsxRuntime;
  throw new Error(`unexpected require: ${id}`);
}

// ---- 加载 client.js ----
const clientPath = path.join(PLUGIN_ROOT, 'lib', 'client.js');
// client.js 是浏览器侧的自执行包装：顶层只调 window.__ModuleLoader__.load，
// 没有 import/export，所以能直接当模块加载（window 已挂在 globalThis 上）。
// factory 的 require 是入参，由下面调用时传入，因此不需要动态求值。
await import(pathToFileURL(clientPath).href);

if (registered === null) {
  console.error('❌ client.js 未调用 __ModuleLoader__.load');
  process.exit(1);
}
console.log(`✅ __ModuleLoader__.load 被调用 | id=${registered.id}`);

const mod = registered.factory(fakeRequire);
console.log(`✅ factory 返回 | exports=${Object.keys(mod).join(', ')}`);
console.log(`   name   = ${mod.name}`);
console.log(`   inject = ${JSON.stringify(mod.inject)}`);

// ---- 模拟 ctx 并执行 apply ----
const slotsRegistered = [];
const ctx = {
  effect(fn) {
    return fn();
  },
  locale: {
    register(ns, dict) {
      console.log(`✅ locale.register | ns=${ns} | zh 键数=${Object.keys(dict.zh).length} en 键数=${Object.keys(dict.en).length}`);
      return () => {};
    },
    bind() {
      // t(key, params) —— 简单插值
      return (key, params) => {
        const dict = lastDict.zh;
        let s = dict[key] ?? key;
        if (params) for (const [k, v] of Object.entries(params)) s = s.replace(`{${k}}`, String(v));
        return s;
      };
    },
  },
  slots: {
    inject(slot, fn) {
      fn();
    },
    register(meta, Component) {
      slotsRegistered.push({ meta, Component });
      const seat = meta.id ?? meta.key;
      const order = meta.order ?? meta.priority;
      console.log(`✅ slots.register | slot=${meta.name} seat=${seat} order=${order}`);
      return () => {};
    },
  },
};
let lastDict = null;
const origRegister = ctx.locale.register;
ctx.locale.register = (ns, dict) => {
  lastDict = dict;
  return origRegister(ns, dict);
};

/** 用另一套 require 重新执行 factory + apply，返回注册的席位（覆盖宿主图标分支）。 */
function applyWithRequire(req) {
  const slots = [];
  const localCtx = {
    ...ctx,
    locale: {
      ...ctx.locale,
      register: (ns, dict) => {
        lastDict = dict;
        return () => {};
      },
    },
    slots: {
      inject: (_slot, fn) => {
        fn();
      },
      register: (meta, Component) => {
        slots.push({ meta, Component });
        return () => {};
      },
    },
  };
  registered.factory(req).apply(localCtx);
  return slots;
}

try {
  mod.apply(ctx);
} catch (e) {
  console.error('❌ apply 抛异常:', e.message);
  process.exit(1);
}

// 五个席位：插件列表卡片 + 设置页一级导航页面 + 导航图标 + 插件管理器配置入口 + 输入框积分读数。
const EXPECTED_SEATS = [
  'settings.plugin.item',
  'settings.section',
  'settings.section.icon',
  'plugins.bundle.config',
  'conversation.input.left',
];
const missingSeats = EXPECTED_SEATS.filter(
  (name) => !slotsRegistered.some((s) => s.meta.name === name),
);
if (missingSeats.length > 0 || slotsRegistered.length !== EXPECTED_SEATS.length) {
  console.error(
    `❌ 席位不符：期望 ${EXPECTED_SEATS.join(' / ')}，实际 ${slotsRegistered.map((s) => s.meta.name).join(' / ')}`,
  );
  process.exit(1);
}

// ---- SSR 渲染：两种状态都要能渲染 ----
const { Component, meta } = slotsRegistered.find((s) => s.meta.name === 'settings.plugin.item');
const composer = slotsRegistered.find((s) => s.meta.name === 'conversation.input.left');
if (composer === undefined) {
  console.error('❌ 未注册 conversation.input.left 积分读数');
  process.exit(1);
}
const t = ctx.locale.bind('settings.qwenwork');
const inject = meta.inject();

let failures = 0;

/** 渲染一个状态，返回 HTML；并断言必须出现的关键词。 */
function renderCase(label, state, mustContain = [], mustNotContain = [], extraProps = {}) {
  try {
    const html = server.renderToStaticMarkup(
      react.createElement(Component, { t, initialState: state, initialOpen: true, ...extraProps }),
    );
    const missing = mustContain.filter((needle) => !html.includes(needle));
    const leaked = mustNotContain.filter((needle) => html.includes(needle));
    if (missing.length > 0) {
      console.log(`  ❌ ${label}: 缺少 ${JSON.stringify(missing)}`);
      failures++;
      return html;
    }
    if (leaked.length > 0) {
      console.log(`  ❌ ${label}: 不应出现 ${JSON.stringify(leaked)}`);
      const at = html.indexOf(leaked[0]);
      console.log(`     命中位置 ${at}: ${JSON.stringify(html.slice(Math.max(0, at - 80), at + 80))}`);
      failures++;
      return html;
    }
    console.log(`  ✅ ${label}: ${html.length} 字节`);
    return html;
  } catch (e) {
    console.log(`  ❌ ${label} 抛异常: ${e.message}`);
    failures++;
    return '';
  }
}

// ---- ① 完整数据：六个配额 + 三个模型 ----
const htmlFull = renderCase(
  '完整数据',
  {
    status: 'signed-in',
    provider: 'qwenwork',
    nickname: '测试用户',
    account: 'testuser01',
    remaining: 2092.36,
    tierName: 'Free',
    // 上游不给 total 时，host 会给出「参考基准」用于画水位条
    creditBaseline: 2100,
    entitlements: [{ key: 'credits', label: '积分', remain: 2092.36, unit: 'credits' }],
    // 上游性能指标（来自 shim 实测采样）
    perf: { samples: 7, ttftMs: 706, charsPerSec: 127.3, totalMs: 1439, lastTtftMs: 657, lastCharsPerSec: 87.6 },
    models: [
      { id: 'pro', name: '高级', rate: 1, isDefault: true },
      { id: 'flash', name: '标准', rate: 0.1, isRecommended: true },
    ],
  },
  // 卡片**只**展示：账号 + 积分 + 上游速度 + 模型。会话数/存储空间/月度流量
  // 等套餐权益上限已按用户要求移除——断言它们"不应出现"。
  ['测试用户', '积分', '2,092.4', '上游速度', '首 token 延迟', '706', '输出速率', '127.3', '高级', '首选', '推荐', '重新检测'],
  ['登录标识', '会话数', '存储空间', '页面额度', '月度请求', '月度流量', '套餐'],
);

// ---- ② 有 total：应出现进度条 ----
const htmlBar = renderCase(
  '有 total（进度条）',
  {    status: 'signed-in',
    nickname: 'Test',
    remaining: 500,
    entitlements: [{ key: 'credits', label: '积分', remain: 500, size: 1000, unit: 'credits' }],
    models: [],
  },
  ['role="progressbar"', '剩余 50%', '剩余 500 / 1,000'],
);

// ---- ③ 只有 remain：用「消耗进度」画条（当前余额 / 观测峰值）----
const htmlNoTotal = renderCase(
  '只有 remain（消耗进度条）',
  {
    status: 'signed-in',
    nickname: 'Test',
    remaining: 2100,
    creditBaseline: 2100,
    entitlements: [{ key: 'credits', label: '积分', remain: 2100, unit: 'credits' }],
    models: [],
  },
  // 有进度条（峰值 2100 == 当前 2100 → 满格）；
  // 文案是「较峰值」而非「剩余」——分母不是真实总量，不能那样写。
  ['role="progressbar"', '较峰值 100%', '当前余额 2,100'],
  // 绝不能出现像真实配额的一行
  ['剩余 2,100 /', '剩余 100%'],
);
void htmlNoTotal;

// ---- ④ 未登录：错误信息可见，且不泄漏凭据 ----
renderCase(
  '未登录',
  { status: 'signed-out', error: { code: 'CREDENTIALS_MISSING', message: '未找到凭据' } },
  ['未找到凭据'],
  ['eyJ', 'Bearer '],
);

// ---- ⑤ 加载中 ----
renderCase('加载中', null, ['正在读取状态']);

// 断言：进度条的宽度百分比正确
if (htmlBar.includes('width:50%')) {
  console.log('  ✅ 进度条宽度按 remain/size 正确计算（50%）');
} else {
  console.log('  ❌ 进度条宽度计算不正确');
  failures++;
}

// ---------------------------------------------------------------------------
// 数据异常场景：客户端不得假设 host 数据完美，任何一项都不能让整卡白屏
// ---------------------------------------------------------------------------

console.log('\n--- 数据异常与安全边界 ---');

renderCase('entitlements 含 null 项', {
  status: 'signed-in',
  nickname: 'T',
  entitlements: [null, { key: 'credits', label: '积分', remain: 1, unit: 'credits' }],
  models: [],
});

renderCase('models 含 null 项', {
  status: 'signed-in',
  nickname: 'T',
  entitlements: [],
  models: [null, { id: 'pro', name: '高级', rate: 1 }],
});

renderCase('size 为 0（除法保护）', {
  status: 'signed-in',
  nickname: 'T',
  entitlements: [{ key: 'credits', label: '积分', remain: 0, size: 0, unit: 'credits' }],
  models: [],
});

renderCase('remain 超过 size（进度条须封顶）', {
  status: 'signed-in',
  nickname: 'T',
  entitlements: [{ key: 'credits', label: '积分', remain: 200, size: 100, unit: 'credits' }],
  models: [],
});

// XSS：React 默认转义，此处验证确实生效（不是靠运气）
const htmlXss = renderCase(
  '恶意昵称被转义',
  { status: 'signed-in', nickname: '<script>alert(1)</script>', entitlements: [], models: [] },
  [],
  ['<script>'],
);
if (htmlXss.includes('&lt;script&gt;')) {
  console.log('  ✅ 尖括号被转义为实体');
} else {
  console.log('  ❌ 未观察到转义');
  failures++;
}

renderCase(
  '恶意模型名被转义',
  {
    status: 'signed-in',
    nickname: 'T',
    entitlements: [],
    models: [{ id: 'x', name: '<img src=x onerror=alert(1)>', rate: 1 }],
  },
  [],
  ['<img'],
);

// ---------------------------------------------------------------------------
// 输入框积分读数（conversation.input.left）：provider gate + 数字格式
// SSR 不跑 useEffect，所以不会真的发请求；用 initialState 走与卡片同一开口。
// ---------------------------------------------------------------------------

console.log('\n--- 输入框积分读数 ---');

const qwen = () => ({ next: { provider: 'qwenwork' } });
const other = (p) => ({ next: { provider: p } });

/** 渲染读数位；expected === '' 表示该场景必须整体不渲染。 */
function composerCase(label, state, projection, mustContain = [], mustNotContain = []) {
  try {
    const html = server.renderToStaticMarkup(
      react.createElement(composer.Component, { t, initialState: state, useProjection: projection }),
    );
    if (mustContain.length === 0 && mustNotContain.length === 0) {
      if (html !== '') {
        console.log(`  ❌ ${label}: 应当不渲染，实际输出 ${html.length} 字节`);
        failures++;
      } else {
        console.log(`  ✅ ${label}: 正确不渲染`);
      }
      return html;
    }
    const missing = mustContain.filter((needle) => !html.includes(needle));
    const leaked = mustNotContain.filter((needle) => html.includes(needle));
    if (missing.length > 0 || leaked.length > 0) {
      console.log(`  ❌ ${label}: 缺少 ${JSON.stringify(missing)} 不应出现 ${JSON.stringify(leaked)}`);
      failures++;
    } else {
      console.log(`  ✅ ${label}: ${html.length} 字节`);
    }
    return html;
  } catch (e) {
    console.log(`  ❌ ${label} 抛异常: ${e.message}`);
    failures++;
    return '';
  }
}

// 选中本 provider + 有积分：显示千分位数字，不显示警告样式
composerCase(
  '已登录（2092.36 → 2,092.4）',
  { status: 'signed-in', remaining: 2092.36 },
  qwen,
  ['千问办公', '2,092.4'],
  ['未登录', 'credits-warn'],
);
// 积分恰为 0：必须是 0，不能被当成「未登录」——写未登录会让人以为还能用
composerCase(
  '额度用尽（0）',
  { status: 'signed-in', remaining: 0 },
  qwen,
  ['>0<'],
  ['未登录', 'credits-warn'],
);
// 未登录 / 无积分字段：警告色占位，且不出现任何数字
composerCase('未登录', { status: 'signed-out', error: { code: 'CREDENTIALS_MISSING' } }, qwen, [
  '未登录',
  'credits-warn',
]);
// 登录着但上游额度接口暂时失败（VPC quota 间歇 503）：说「积分暂不可用」，
// 绝不能说「未登录」——此时对话完全可用（2026-10-28 误报事故回归）。
composerCase(
  'degraded（signed-in 无积分）',
  { status: 'signed-in', degraded: true, error: { code: 'API_ERROR', retryable: true } },
  qwen,
  ['积分暂不可用', 'credits-warn'],
  ['未登录'],
);
// entitlements 兜底路径
composerCase('entitlements 兜底', { entitlements: [{ key: 'credits', remain: 12.5 }] }, qwen, ['12.5'], [
  '未登录',
]);
// 选中别的 provider：整块不渲染（不能给兄弟插件的行留一个空位）
composerCase('选中 workbuddy', { remaining: 100 }, () => other('workbuddy'));
composerCase('选中 deepseek', { remaining: 100 }, () => other('deepseek'));
// 新会话从未选过模型
composerCase('投影为 null', { remaining: 100 }, () => null);
composerCase('provider 为 null', { remaining: 100 }, () => ({ next: { provider: null } }));
composerCase('next 缺省走 lastUsed', { remaining: 100 }, () => ({ lastUsed: { provider: 'qwenwork' } }), [
  '100',
]);
// 宿主未注入 useProjection（离线/降级）时必须静默，不能抛进 DSH 的插槽渲染
composerCase('无 useProjection', { remaining: 100 }, undefined);

// ---- 设置页一级导航（surface='settings'）----
// 宿主已给页面外壳：卡片不得再渲染自己的折叠按钮（aria-expanded），
// 且必须始终展开——否则用户点进导航只看到一个收起的标题。
const section = slotsRegistered.find((s) => s.meta.name === 'settings.section');
const sectionInject = section.meta.inject();
if (sectionInject.surface !== 'settings') {
  console.log('  ❌ settings.section 未传 surface=settings');
  failures++;
}
const sectionState = {
  status: 'signed-in',
  nickname: '林子',
  remaining: 2092.36,
  models: [
    { id: 'pro', name: '高级', rate: 1, isDefault: true },
    { id: 'qwen4-max', name: 'Qwen4-Max', rate: 0.4, isNew: true, promotionLabel: '限时2折' },
  ],
  catalog: { source: 'upstream', stale: false, fetchedAt: '2026-11-18T03:33:49.430Z', count: 2 },
};

/** 渲染一级导航页面，断言展开、无折叠外壳、且来源如实标注。 */
function sectionCase(label, state, mustContain = [], mustNotContain = []) {
  try {
    const html = server.renderToStaticMarkup(
      react.createElement(section.Component, { t, initialState: state, surface: 'settings' }),
    );
    const missing = mustContain.filter((needle) => !html.includes(needle));
    const leaked = mustNotContain.filter((needle) => html.includes(needle));
    if (missing.length > 0 || leaked.length > 0) {
      console.log(`  ❌ ${label}: 缺少 ${JSON.stringify(missing)} 不应出现 ${JSON.stringify(leaked)}`);
      failures++;
    } else {
      console.log(`  ✅ ${label}: ${html.length} 字节`);
    }
    return html;
  } catch (e) {
    console.log(`  ❌ ${label} 抛异常: ${e.message}`);
    failures++;
    return '';
  }
}

sectionCase('一级导航：展开且无折叠外壳', sectionState, ['高级', 'Qwen4-Max', '限时2折'], ['aria-expanded']);
sectionCase('目录来源：上游实时', sectionState, ['上游实时目录']);
sectionCase(
  '目录来源：拉取失败保留旧目录',
  { ...sectionState, catalog: { ...sectionState.catalog, stale: true } },
  ['显示上次成功的目录'],
);
sectionCase(
  '目录来源：静态兜底',
  { ...sectionState, catalog: { source: 'fallback', stale: false, fetchedAt: null, count: 3 } },
  ['内置兜底目录'],
  ['上游实时目录'],
);
// 宿主没给 catalog 字段（旧版 host）：不渲染来源行，不编造「实时」
sectionCase(
  '无 catalog 字段',
  { status: 'signed-in', models: sectionState.models },
  ['高级'],
  ['上游实时目录', '内置兜底目录'],
);

// ---------------------------------------------------------------------------
// 契约 v2 与回滚开关（§3.5 / 用例 1、5）
//
// 新前端要同时吃两种后端：有 `health` 的 v2 文档，以及没有 `health` 的老文档。
// 老文档必须只渲染旧区块，且任何字段缺失都不能漏出 undefined / NaN。
// ---------------------------------------------------------------------------

console.log('\n--- 契约 v2 与回滚开关 ---');

const legacyHtml = renderCase(
  '用例 1：老后端（无 health）只渲染旧区块',
  {
    status: 'signed-in',
    nickname: '旧后端',
    remaining: 100,
    entitlements: [{ key: 'credits', label: '积分', remain: 100, unit: 'credits' }],
    models: [{ id: 'pro', name: '高级', rate: 1 }],
  },
  ['旧后端', '积分', '可选模型', '高级'],
  ['会话表现', '暂无请求记录', 'undefined', 'NaN', 'null'],
);
if (legacyHtml.length > 0) {
  console.log('  ✅ 用例 1：老后端视图无 v2 分区');
}

renderCase(
  '用例 5：successRate=null 说「暂无请求记录」',
  {
    schema: 2,
    status: 'signed-in',
    nickname: 'T',
    health: {
      auth: {},
      dpapi: {},
      gateway: {},
      chat: { successRate: null, count: 0, window: 20 },
      catalog: {},
    },
    models: [],
  },
  ['会话表现', '暂无请求记录'],
  // 没有样本时写 0% 等于编造数据（红线 4）：连「成功率」这一行都不该出现
  ['成功率', 'NaN', 'undefined'],
);

renderCase(
  '契约 v2：successRate=0.9 → 90%',
  {
    schema: 2,
    status: 'signed-in',
    nickname: 'T',
    health: {
      auth: {},
      dpapi: {},
      gateway: {},
      chat: { successRate: 0.9, count: 9, window: 10 },
      catalog: {},
    },
    models: [],
  },
  ['成功率', '90%', '最近 10 次中的 9 次'],
  ['NaN', 'undefined'],
);

// ---------------------------------------------------------------------------
// T5：健康驾驶舱 / 首选 / 搜索过滤 / 诊断
// 覆盖 §4.11 用例 2/3/4/6/8/9/13/15/17/18。
// ---------------------------------------------------------------------------
console.log('\n--- T5：健康驾驶舱与模型管理 ---');

function t5Check(label, ok, detail) {
  if (ok === true) {
    console.log(`  ✅ ${label}`);
  } else {
    console.log(`  ❌ ${label}${detail ? `：${detail}` : ''}`);
    failures++;
  }
}

const v2Base = {
  schema: 2,
  status: 'signed-in',
  nickname: '林子',
  account: 'linzi001',
  remaining: 100,
  health: {
    auth: { state: 'ok', source: 'auth-v2', remainingMs: 28 * 86400000 },
    dpapi: { state: 'ok', mode: 'koffi', lastDecryptMs: 12 },
    gateway: { state: 'ok', host: 'api.example.internal', latencyMs: 42, lastCheckedAt: 1733558400000 },
    chat: {
      window: 128,
      count: 32,
      ok: 31,
      err: 1,
      successRate: 0.96875,
      ttft: { p50: 1180, p90: 2400, count: 32 },
    },
    catalog: {
      source: 'upstream',
      stale: false,
      fetchedAt: 1733558400000,
      count: 2,
      nextRefreshInMs: 420000,
    },
  },
  models: [
    { id: 'pro', name: '高级', rate: 1, isDefault: true },
    { id: 'flash', name: '标准', rate: 0.1, enabled: false },
  ],
  runtime: { pluginVersion: '0.2.9', platform: 'win32', node: 'v22.19.0', install: 'link' },
  diagnostics: { events: [], dropped: 0 },
};

// 用例 2：auth.state=missing → 未登录 + 引导，且绝不出现凭证片段。
renderCase(
  '用例 2：auth.missing → 未登录与引导',
  {
    ...v2Base,
    status: 'signed-out',
    health: {
      ...v2Base.health,
      auth: { state: 'missing', remainingMs: null },
      gateway: { state: 'unknown' },
    },
  },
  ['未登录', '请打开千问办公 App', '完成登录'],
  ['eyJ', 'Bearer'],
);

// 用例 3：PowerShell 取密钥 → 显式提示冷路径慢。
renderCase(
  '用例 3：dpapi.mode=powershell → 首次请求较慢',
  {
    ...v2Base,
    health: {
      ...v2Base.health,
      dpapi: { state: 'ok', mode: 'powershell', lastDecryptMs: 900 },
    },
  },
  ['DPAPI PowerShell', '首次请求较慢'],
);

// 用例 4：只有 2 个样本、p50=null → 「样本不足（2/3）」，绝不补 0ms。
renderCase(
  '用例 4：ttft.count=2、p50=null → 样本不足（2/3）',
  {
    ...v2Base,
    health: {
      ...v2Base.health,
      chat: {
        ...v2Base.health.chat,
        count: 2,
        successRate: 1,
        ttft: { p50: null, p90: null, count: 2 },
      },
    },
  },
  ['样本不足（2/3）'],
  ['>0 ms<', '0 毫秒'],
);

// 用例 6：目录 stale → 上次成功时间 + 下次检查倒计时。
renderCase(
  '用例 6：catalog.stale → 上次成功 + 下次检查',
  {
    ...v2Base,
    health: {
      ...v2Base.health,
      catalog: { ...v2Base.health.catalog, stale: true },
    },
  },
  ['上次成功', '下次检查', '约 7 分钟后'],
);

// 用例 8：过滤态按钮的 aria-pressed=true 落在「已停用」。
const filterHtml = renderCase(
  '用例 8：过滤态 aria-pressed 落在已停用',
  v2Base,
  ['aria-pressed="true"'],
  [],
  { initialModelFilter: 'disabled' },
);
const pressedButtons = [...filterHtml.matchAll(/<button[^>]*aria-pressed="true"[^>]*>([\s\S]*?)<\/button>/g)].map((m) => m[1]);
t5Check(
  '用例 8：模型过滤按钮 aria-pressed=true 落在「已停用」',
  pressedButtons.some((label) => label.includes('已停用')) &&
    !pressedButtons.some((label) => label.includes('已启用') || label.includes('推荐')),
);

// 用例 9：首选竖条 + 诚实说明；不得再出现「默认」徽章。
const preferredHtml = renderCase(
  '用例 9：首选竖条与诚实说明',
  v2Base,
  [
    'data-preferred="true"',
    'data-badge="preferred"',
    'border-left:3px solid',
    '首选仅影响插件内排序',
    '宿主新会话默认模型由 DSH 管理',
  ],
  ['>默认<'],
);

// 用例 13：部署形态徽章。
renderCase(
  '用例 13：runtime.install=link → 开发链接',
  v2Base,
  ['data-install="link"', '开发链接'],
);

// M6：rate 缺失时不渲染倍率徽章，更不允许补 x1.00。
renderCase(
  'M6：rate 缺失不渲染倍率徽章',
  { ...v2Base, models: [{ id: 'flash', name: '标准' }] },
  ['标准'],
  ['x1.00', 'data-rate-badge'],
);

// 用例 15：所有按钮都有 type="button" 与可访问名称；模型开关带 role="switch" 与 aria-checked。
const buttonTags = [...preferredHtml.matchAll(/<button([^>]*)>([\s\S]*?)<\/button>/g)];
const badButtons = buttonTags.filter((match) => {
  const attrs = match[1];
  const text = match[2].replace(/<[^>]*>/g, '').trim();
  const aria = /aria-label="([^"]+)"/.exec(attrs);
  const hasName = text !== '' || (aria !== null && aria[1] !== '');
  return !/type="button"/.test(attrs) || !hasName;
});
t5Check(
  '用例 15：所有按钮 type="button" 且有可访问名称',
  buttonTags.length > 0 && badButtons.length === 0,
  `${badButtons.length}/${buttonTags.length} 不合规`,
);
t5Check(
  '模型开关无障碍：role="switch" 与 aria-checked="true"/"false"',
  preferredHtml.includes('role="switch"') &&
    preferredHtml.includes('aria-checked="true"') &&
    preferredHtml.includes('aria-checked="false"'),
);

// 多模态能力徽章只读渲染（不增加任何 switch）。
const modalityHtml = renderCase(
  '多模态能力徽章只读渲染',
  {
    ...v2Base,
    models: [
      {
        id: 'gemini-3-pro',
        name: 'Gemini 3 Pro',
        inputModalities: ['text', 'image', 'audio', 'video', 'pdf'],
      },
    ],
  },
  [
    'data-modality-badge="image"',
    'data-modality-badge="audio"',
    'data-modality-badge="video"',
    'data-modality-badge="pdf"',
    '识图',
    '音频',
    '视频',
    'PDF',
  ],
);
const modalitySwitchCount = (modalityHtml.match(/role="switch"/g) ?? []).length;
t5Check(
  '多模态能力徽章不新增交互开关',
  modalitySwitchCount === 1,
  `期望 1 个模型启用开关，实际 ${modalitySwitchCount}`,
);

// 用例 17：每个实际图标在宿主分支都带 data-host-icon；沙箱分支有本地 SVG。
const ICON_NAMES = ['link', 'shield', 'key', 'globe', 'pulse'];
const iconGlyphName = (name) => `Icon${name.charAt(0).toUpperCase()}${name.slice(1)}OutlineMedium`;
const hostIcons = {};
for (const name of ICON_NAMES) {
  hostIcons[iconGlyphName(name)] = (props) =>
    react.createElement('svg', {
      width: props.size ?? 16,
      height: props.size ?? 16,
      'data-host-icon': name,
    });
}
try {
  const hostSlots = applyWithRequire((id) =>
    id === '@deepseek-ai/dsh-client-ui-primitives' ? hostIcons : fakeRequire(id),
  );
  const hostCard = hostSlots.find((s) => s.meta.name === 'settings.plugin.item');
  const hostCardHtml = server.renderToStaticMarkup(
    react.createElement(hostCard.Component, { t, initialState: v2Base, initialOpen: true }),
  );
  const missingHostIcons = ['shield', 'key', 'globe', 'pulse'].filter(
    (name) => !hostCardHtml.includes(`data-host-icon="${name}"`),
  );
  const hostNav = hostSlots.find((s) => s.meta.name === 'settings.section.icon');
  const hostNavHtml = server.renderToStaticMarkup(react.createElement(hostNav.Component, { size: 16 }));
  t5Check(
    '用例 17：宿主分支每个图标都有 data-host-icon',
    missingHostIcons.length === 0 && hostNavHtml.includes('data-host-icon="qwenwork"'),
    `缺少 ${JSON.stringify(missingHostIcons)}`,
  );
} catch (error) {
  t5Check('用例 17：宿主分支每个图标都有 data-host-icon', false, error.message);
}

// 沙箱分支：没有 primitives 时卡片内图标必须是本地 16×16 描边 SVG。
t5Check(
  '用例 17：沙箱分支渲染本地 SVG',
  preferredHtml.includes('<svg') &&
    preferredHtml.includes('viewBox="0 0 16 16"') &&
    preferredHtml.includes('currentColor'),
);

// 用例 18：settings.plugin.item 摘要行与卡片标题区同源。
const summaryAttr = /data-summary="([^"]*)"/.exec(preferredHtml);
t5Check(
  '用例 18：summaryOf 与卡片标题区一致',
  summaryAttr !== null && summaryAttr[1] === mod.__test.summaryOf(v2Base, t),
  summaryAttr === null ? '未找到 data-summary' : summaryAttr[1],
);

// 模型开关：host 给 enabled=false 时必须显示为停用（删除线 + 启用按钮），
// 且停用项不得带「默认」徽章（默认必须落在启用项上，否则选择器会指着一个不可用模型）。
sectionCase(
  '模型停用态：删除线与启用按钮',
  {
    ...sectionState,
    models: [
      { id: 'pro', name: '高级', rate: 1, isDefault: false },
      { id: 'flash', name: '标准', rate: 0.1, enabled: false },
    ],
  },
  ['line-through', '启用', '设为首选'],
  // 断言的是「默认」**徽章节点**，不是按钮文案「设为默认」——后者天然含这两个字。
  ['>默认<'],
);
// enabled 字段缺失（旧 host / 状态接口降级）按启用处理：不能因此隐藏操作按钮。
sectionCase(
  '模型无 enabled 字段：按启用渲染',
  { ...sectionState, models: [{ id: 'pro', name: '高级', rate: 1, isDefault: true }] },
  ['设为首选', '停用'],
  ['line-through'],
);

// ---- plugins.bundle.config：DSH 0.2.2-rc.5 插件管理器配置入口 ----
{
  const bundleConfig = slotsRegistered.find((s) => s.meta.name === 'plugins.bundle.config');
  t5Check(
    'plugins.bundle.config：key 等于包名 @xiao-hans/dsh-qwen-connect',
    bundleConfig !== undefined && bundleConfig.meta.key === '@xiao-hans/dsh-qwen-connect',
  );
  const normalHtml = server.renderToStaticMarkup(
    react.createElement(bundleConfig.Component, {
      t,
      view: 'detail',
      form: { state: { writable: true } },
      initialState: v2Base,
    }),
  );
  t5Check(
    'plugins.bundle.config：正常态展开、无折叠外壳、含开关且非只读',
    normalHtml.includes('role="switch"') &&
      normalHtml.includes('高级') &&
      !normalHtml.includes('aria-expanded') &&
      !normalHtml.includes('data-readonly="true"'),
  );
  const readOnlyHtml = server.renderToStaticMarkup(
    react.createElement(bundleConfig.Component, {
      t,
      view: 'detail',
      form: { state: { writable: false } },
      initialState: v2Base,
    }),
  );
  const switchDisabled = /<button[^>]*role="switch"[^>]*disabled=""/.test(readOnlyHtml);
  const refreshDisabled = /<button[^>]*aria-label="重新检测"[^>]*disabled=""/.test(readOnlyHtml);
  const setDefaultDisabled = /<button[^>]*aria-label="设为首选 高级"[^>]*disabled=""/.test(readOnlyHtml);
  t5Check(
    'plugins.bundle.config：readOnly 态禁用写操作并显示只读提示',
    readOnlyHtml.includes('data-readonly="true"') &&
      readOnlyHtml.includes('只读') &&
      switchDisabled &&
      refreshDisabled &&
      setDefaultDisabled,
    `switch=${switchDisabled} refresh=${refreshDisabled} setDefault=${setDefaultDisabled}`,
  );
}

// 导航图标：优先用宿主 primitives 同族图标，取不到时退回单色描边 SVG；随尺寸缩放
try {
  const icon = slotsRegistered.find((s) => s.meta.name === 'settings.section.icon');
  const activeHtml = server.renderToStaticMarkup(react.createElement(icon.Component, { size: 16 }));
  const idleHtml = server.renderToStaticMarkup(
    react.createElement(icon.Component, { size: 20, active: false }),
  );
  if (!activeHtml.includes('<svg') || !activeHtml.includes('currentColor')) {
    console.log('  ❌ 导航图标不是单色 SVG');
    failures++;
  } else if (!idleHtml.includes('width="20"')) {
    console.log('  ❌ 导航图标未响应 size');
    failures++;
  } else {
    console.log('  ✅ 导航图标：单色 SVG、随尺寸缩放');
  }
} catch (e) {
  console.log(`  ❌ 导航图标渲染抛异常: ${e.message}`);
  failures++;
}

// 宿主提供了 primitives 时，导航图标必须走宿主同族组件（而不是自绘兜底）。
// 上面的 fakeRequire 对 primitives 抛错，走的是兜底分支；factory 把 require 作为
// 入参，所以换一个 require 重新执行同一个 factory 就能覆盖宿主分支。
try {
  const stubGlyph = (p) =>
    react.createElement('svg', { width: p.size, height: p.size, 'data-host-icon': 'link' });
  const hostRequire = (id) => {
    if (id === '@deepseek-ai/dsh-client-ui-primitives') {
      return { IconLinkOutlineMedium: stubGlyph };
    }
    return fakeRequire(id);
  };
  const hostSlots = [];
  const hostCtx = {
    ...ctx,
    slots: {
      inject: (_slot, fn) => {
        fn();
      },
      register: (meta, Component) => {
        hostSlots.push({ meta, Component });
        return () => {};
      },
    },
  };
  registered.factory(hostRequire).apply(hostCtx);
  const hostIcon = hostSlots.find((s) => s.meta.name === 'settings.section.icon');
  const hostHtml = server.renderToStaticMarkup(
    react.createElement(hostIcon.Component, { size: 16 }),
  );
  if (!hostHtml.includes('data-host-icon="qwenwork"')) {
    console.log('  ❌ 宿主有 primitives 时图标没走宿主组件');
    failures++;
  } else {
    console.log('  ✅ 导航图标：渲染统一的 3D-Q 单色图标（data-host-icon="qwenwork"）');
  }
} catch (e) {
  console.log(`  ❌ 宿主图标分支检查抛异常: ${e.message}`);
  failures++;
}

// ---------------------------------------------------------------------------
// 分层之二：纯逻辑断言（M10）
//
// SSR 不执行 useEffect，交互与调度逻辑在渲染脚本里断言只会假绿。这里直接
// 调用 client.js 的 __test 出口，用注入的假定时器 / 假时钟验证真实逻辑。
// ---------------------------------------------------------------------------

console.log('\n--- 纯逻辑 __test（调度 / 过滤 / 脱敏 / 偏好） ---');

let pureFailures = 0;

function check(label, condition, detail) {
  if (condition === true) {
    console.log(`  ✅ ${label}`);
    return;
  }
  console.log(`  ❌ ${label}${detail === undefined ? '' : ` — ${detail}`}`);
  pureFailures++;
}

function expectEqual(label, actual, expected) {
  const ok = JSON.stringify(actual) === JSON.stringify(expected);
  check(label, ok, `期望 ${JSON.stringify(expected)}，实际 ${JSON.stringify(actual)}`);
}

const T = mod.__test;

expectEqual('__test 出口齐全', Object.keys(T ?? {}).sort(), [
  'CARD_CSS',
  'COMPOSER_CSS',
  'ERROR_BAR_DEBOUNCE_MS',
  'PHASES',
  'STATUS_DELAY_MS',
  'buildPreferencePayload',
  'createStatusStore',
  'defaultTranslate',
  'errorBarDelayMs',
  'filterModels',
  'formatAgeSeconds',
  'hasContractV2',
  'icon',
  'nextDelayMs',
  'normalizeSaveResult',
  'phaseAnnouncement',
  'phaseOf',
  'poolSummaryText',
  'postPreferences',
  'quotaCardView',
  'redact',
  'runsOutSummaryText',
  'stateOf',
  'summaryOf',
]);

// ---- 用例 16：nextDelayMs 六分支 + 0.9–1.1 抖动 ----
const fixed = (value) => () => value;
expectEqual('用例 16：首次 30s', T.nextDelayMs({ first: true }, fixed(0.5)), 30000);
expectEqual('用例 16：正常 60s', T.nextDelayMs({}, fixed(0.5)), 60000);
expectEqual('用例 16：失败 1 次 15s', T.nextDelayMs({ failures: 1 }, fixed(0.5)), 15000);
expectEqual('用例 16：失败 ≥2 次 120s', T.nextDelayMs({ failures: 2 }, fixed(0.5)), 120000);
expectEqual('用例 16：页面隐藏 300s', T.nextDelayMs({ hidden: true }, fixed(0.5)), 300000);
expectEqual('用例 16：强制刷新 3s', T.nextDelayMs({ forced: true }, fixed(0.5)), 3000);
expectEqual(
  '用例 16：优先级 强制 > 隐藏 > 失败',
  T.nextDelayMs({ forced: true, hidden: true, failures: 3 }, fixed(0.5)),
  3000,
);

let jitterOk = true;
let jitterDetail = '';
for (const [input, base] of [
  [{}, 60000],
  [{ first: true }, 30000],
  [{ failures: 1 }, 15000],
  [{ failures: 5 }, 120000],
  [{ hidden: true }, 300000],
  [{ forced: true }, 3000],
]) {
  const low = T.nextDelayMs(input, fixed(0));
  const high = T.nextDelayMs(input, fixed(1));
  if (low !== Math.round(base * 0.9) || high !== Math.round(base * 1.1)) {
    jitterOk = false;
    jitterDetail = `base=${base} low=${low} high=${high}`;
  }
}
check('用例 16：抖动范围恰为 [0.9, 1.1]', jitterOk, jitterDetail);
expectEqual('nextDelayMs：非法 random 落回中值', T.nextDelayMs({}, () => Number.NaN), 60000);

// ---- filterModels：搜索 + 分段 ----
const catalog = [
  { id: 'pro', name: '高级', description: '深度推理', enabled: true, isRecommended: false },
  { id: 'flash', name: '标准', description: '日常对话', enabled: true, isRecommended: true },
  { id: 'qwen4-max', name: 'Qwen4-Max', promotionLabel: '限时2折', enabled: false },
];
expectEqual(
  'filterModels：q 大小写不敏感且匹配 id',
  T.filterModels(catalog, { q: 'QWEN4' }).map((m) => m.id),
  ['qwen4-max'],
);
expectEqual(
  'filterModels：匹配描述与促销词',
  T.filterModels(catalog, { q: '限时' }).map((m) => m.id),
  ['qwen4-max'],
);
expectEqual(
  'filterModels：enabled 段',
  T.filterModels(catalog, { filter: 'enabled' }).map((m) => m.id),
  ['pro', 'flash'],
);
expectEqual(
  'filterModels：disabled 段',
  T.filterModels(catalog, { filter: 'disabled' }).map((m) => m.id),
  ['qwen4-max'],
);
expectEqual(
  'filterModels：recommended 段',
  T.filterModels(catalog, { filter: 'recommended' }).map((m) => m.id),
  ['flash'],
);
expectEqual('filterModels：非数组输入不抛', T.filterModels(null), []);

// ---- redact：凭证绝不进浏览器（红线 3）----
const jwt = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.c2ln';
const redacted = T.redact(
  `Authorization: Bearer abc.def-123\nurl=/x?access_token=sekret&a=1 jwt=${jwt}`,
);
check(
  'redact：Bearer 与 token= 被打码',
  !redacted.includes('abc.def-123') && !redacted.includes('sekret'),
  redacted,
);
check('redact：JWT 被打码', !redacted.includes('eyJhbGciOiJIUzI1NiJ9'), redacted);
check('redact：非敏感部分保留', redacted.includes('/x?access_token=[redacted]&a=1'), redacted);
expectEqual('redact：数字原样', T.redact(42), '42');

// ---- buildPreferencePayload：永远提交完整停用数组（用例 10 的纯逻辑底座）----
expectEqual(
  '偏好：停用一项时保留已有停用项',
  T.buildPreferencePayload(catalog, { toggleId: 'pro', enabled: false }),
  { disabledModels: ['qwen4-max', 'pro'] },
);
expectEqual(
  '偏好：启用一项时从数组移除',
  T.buildPreferencePayload(catalog, { toggleId: 'qwen4-max', enabled: true }),
  { disabledModels: [] },
);

// ---- summaryOf / stateOf / hasContractV2 ----
expectEqual('摘要：无状态', T.summaryOf(null), '复用千问办公桌面 App 登录态');
expectEqual('摘要：未登录', T.summaryOf({ status: 'signed-out' }), '未登录');
expectEqual(
  '摘要：登录 + 剩余天数',
  T.summaryOf({ status: 'signed-in', health: { auth: { remainingMs: 3.6 * 86400000 } } }),
  '已登录 · 剩 3 天',
);
check('hasContractV2：无 health 视为老后端', T.hasContractV2({ status: 'signed-in' }) === false);
check('hasContractV2：health 对象视为 v2', T.hasContractV2({ health: {} }) === true);
expectEqual(
  'stateOf：有快照时保留旧数据（失败不白屏）',
  T.stateOf({ data: { status: 'signed-in' }, error: 'HTTP 500' }),
  { status: 'signed-in' },
);
expectEqual('stateOf：只有错误时降级为 unavailable', T.stateOf({ data: null, error: 'HTTP 500' }), {
  status: 'unavailable',
  error: { message: 'HTTP 500' },
});
expectEqual(
  'stateOf：initialState 只在 store 无数据时兜底',
  T.stateOf({ data: null, error: null }, { status: 'signed-in' }),
  { status: 'signed-in' },
);
expectEqual(
  'stateOf：store 有快照后压过静态 initialState',
  T.stateOf({ data: { status: 'signed-in', remaining: 7 } }, { status: 'signed-in', remaining: 1 }),
  { status: 'signed-in', remaining: 7 },
);
expectEqual('formatAgeSeconds：非有限值返回 null', T.formatAgeSeconds(undefined), null);
expectEqual('formatAgeSeconds：毫秒取整秒', T.formatAgeSeconds(125000), 125);

// ---------------------------------------------------------------------------
// T6：状态机与交互质感（§4.11 用例 7 / 10 / 11 / 12 / 14）
// ---------------------------------------------------------------------------
console.log('\n--- T6：状态机与交互质感 ---');

// 用例 7：搜索词与「全部」分段同时生效时只返回匹配项。
expectEqual(
  '用例 7：q=max + filter=all 只返回匹配项',
  T.filterModels(catalog, { q: 'max', filter: 'all' }).map((m) => m.id),
  ['qwen4-max'],
);

// 用例 10：提交的是完整 disabledModels 数组，不是增量。
const preferenceCatalog = [
  { id: 'pro', enabled: true },
  { id: 'flash', enabled: false },
  { id: 'qwen4-max', enabled: false },
  { id: 'lite', enabled: true },
];
expectEqual(
  '用例 10：输出完整 disabledModels 数组',
  T.buildPreferencePayload(preferenceCatalog, { toggleId: 'lite', enabled: false }),
  { disabledModels: ['flash', 'qwen4-max', 'lite'] },
);
expectEqual(
  '用例 10：启用一项时只移除该项、其余停用项保留',
  T.buildPreferencePayload(preferenceCatalog, { toggleId: 'flash', enabled: true }),
  { disabledModels: ['qwen4-max'] },
);

// 用例 11：persisted:false → NOT_PERSISTED + applied:true（区分写盘失败与生效失败）。
{
  const localState = { models: [{ id: 'pro', enabled: true }] };
  const snapshot = JSON.stringify(localState);
  const calls = [];
  const result = await T.postPreferences(
    { disabledModels: ['pro'] },
    {
      fetchImpl: async (url, init) => {
        calls.push({ url, body: init.body, method: init.method });
        return { ok: true, json: async () => ({ persisted: false }) };
      },
    },
  );
  expectEqual('用例 11：persisted=false → NOT_PERSISTED 且标记 applied:true', result, {
    ok: false,
    code: 'NOT_PERSISTED',
    applied: true,
  });
  check('用例 11：服务端未回显时 result 不凭空带 disabledModels', result.disabledModels === undefined);
  check(
    '用例 11：请求体就是完整载荷',
    calls.length === 1 &&
      calls[0].method === 'POST' &&
      calls[0].url === '/plugins/dsh-qwen-connect/settings' &&
      calls[0].body === '{"disabledModels":["pro"]}',
    JSON.stringify(calls),
  );
  check('用例 11：调用后本地状态逐字节未变', JSON.stringify(localState) === snapshot);

  const echoedUnpersisted = await T.postPreferences(
    { disabledModels: ['pro'] },
    {
      fetchImpl: async () => ({
        ok: true,
        json: async () => ({ persisted: false, disabled: ['pro'] }),
      }),
    },
  );
  expectEqual('用例 11：persisted=false 且回显 disabled 时透传 disabledModels', echoedUnpersisted, {
    ok: false,
    code: 'NOT_PERSISTED',
    applied: true,
    disabledModels: ['pro'],
  });

  const network = await T.postPreferences(
    { disabledModels: [] },
    {
      fetchImpl: async () => {
        throw new Error('offline');
      },
    },
  );
  expectEqual('用例 11：网络失败 → REQUEST_FAILED', network, {
    ok: false,
    code: 'REQUEST_FAILED',
    message: 'offline',
  });
  check('用例 11：网络失败不带 applied', network.applied === undefined);

  const httpError = await T.postPreferences(
    { disabledModels: [] },
    { fetchImpl: async () => ({ ok: false, status: 500, json: async () => ({ error: 'boom' }) }) },
  );
  expectEqual('用例 11：HTTP 失败 → REQUEST_FAILED', httpError, {
    ok: false,
    code: 'REQUEST_FAILED',
    message: 'boom',
  });
  check('用例 11：HTTP 失败不带 applied', httpError.applied === undefined);
}

// 用例 12：整段 JSON 载荷里的 JWT 必须被打码，不能整段漏到浏览器。
check(
  '用例 12：JSON 载荷中的 JWT 被打码',
  T.redact('{"k":"eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.c2ln"}').includes('[redacted]'),
);
check('用例 12：省略号截断的 JWT 也被打码', T.redact('{"k":"eyJhbGciOi…"}').includes('[redacted]'));

// 用例 14：CSS 微动画受 prefers-reduced-motion 约束。
check(
  '用例 14：COMPOSER_CSS 含 prefers-reduced-motion 媒体查询',
  T.COMPOSER_CSS.includes('@media (prefers-reduced-motion: reduce)'),
);
check(
  '用例 14：CARD_CSS 含 prefers-reduced-motion 媒体查询',
  T.CARD_CSS.includes('@media (prefers-reduced-motion: reduce)'),
);
check('用例 14：卡片焦点环使用 :focus-visible', T.CARD_CSS.includes(':focus-visible'));

// 用例 14：phase 六态穷尽且判定确定。
expectEqual('用例 14：phase 六态', T.PHASES, [
  'loading',
  'ready',
  'refreshing',
  'saving',
  'degraded',
  'error',
]);
expectEqual('用例 14：无快照 → loading', T.phaseOf({ data: null, loading: false }, null), 'loading');
expectEqual('用例 14：无快照 + 错误 → error', T.phaseOf({ data: null, error: 'HTTP 500' }, null), 'error');
expectEqual(
  '用例 14：有快照 + 不可用 → error',
  T.phaseOf({ data: { status: 'unavailable' } }, { status: 'unavailable' }),
  'error',
);
expectEqual(
  '用例 14：保存中优先 → saving',
  T.phaseOf({ data: v2Base }, v2Base, { saving: true }),
  'saving',
);
expectEqual(
  '用例 14：已有快照刷新 → refreshing',
  T.phaseOf({ data: v2Base, loading: true }, v2Base),
  'refreshing',
);
expectEqual(
  '用例 14：stale → degraded',
  T.phaseOf({ data: { ...v2Base, stale: true } }, { ...v2Base, stale: true }),
  'degraded',
);
expectEqual('用例 14：正常 → ready', T.phaseOf({ data: v2Base }, v2Base), 'ready');
expectEqual('用例 14：错误条硬错误立即', T.errorBarDelayMs('error'), 0);
expectEqual('用例 14：错误条降级去抖 30s', T.errorBarDelayMs('degraded'), 30000);
expectEqual('用例 14：就绪不显示错误条', T.errorBarDelayMs('ready'), null);
expectEqual('用例 14：播报文案不返回 undefined', T.phaseAnnouncement('ready', t), '');

// 用例 14：每个 phase 的 SSR 输出确定、含 aria 属性、无 undefined/NaN。
function phaseRender(label, props, mustContain = []) {
  try {
    const html = server.renderToStaticMarkup(
      react.createElement(Component, { t, initialOpen: true, ...props }),
    );
    const missing = mustContain.filter((needle) => !html.includes(needle));
    const polluted = ['undefined', 'NaN'].filter((needle) => html.includes(needle));
    if (missing.length > 0 || polluted.length > 0) {
      console.log(`  ❌ ${label}: 缺少 ${JSON.stringify(missing)} 污染 ${JSON.stringify(polluted)}`);
      failures++;
      return html;
    }
    console.log(`  ✅ ${label}: ${html.length} 字节`);
    return html;
  } catch (error) {
    console.log(`  ❌ ${label} 抛异常: ${error.message}`);
    failures++;
    return '';
  }
}

phaseRender('用例 14：phase=ready SSR', { initialState: v2Base }, [
  'data-phase="ready"',
  'aria-busy="false"',
  'aria-live="polite"',
  'data-phase-live="ready"',
]);
phaseRender('用例 14：phase=loading SSR', {}, [
  'data-phase="loading"',
  'aria-busy="true"',
  'data-skeleton="true"',
  '正在加载千问办公状态',
]);
phaseRender('用例 14：phase=refreshing SSR', { initialState: v2Base, initialRefreshing: true }, [
  'data-phase="refreshing"',
  'aria-busy="true"',
  'data-refreshing="true"',
]);
phaseRender('用例 14：phase=saving SSR', { initialState: v2Base, initialSaving: true }, [
  'data-phase="saving"',
  'aria-busy="true"',
  '正在保存模型偏好',
]);
phaseRender(
  '用例 14：phase=degraded SSR',
  { initialState: { ...v2Base, stale: true }, initialErrorBar: true },
  ['data-phase="degraded"', 'data-error-bar="degraded"', 'aria-busy="false"'],
);
phaseRender(
  '用例 14：phase=error SSR',
  { initialState: { status: 'unavailable', error: { message: 'HTTP 500' } } },
  ['data-phase="error"', 'role="alert"', 'data-error-bar="error"', 'aria-busy="false"', '重试'],
);
phaseRender(
  '用例 14：保存失败错误条可访问',
  {
    initialState: v2Base,
    initialSaveError: '已生效，但未能写入磁盘（重启后可能丢失）',
  },
  ['data-error-bar="save"', 'role="alert"', 'aria-live="assertive"'],
);

// ---- poolSummaryText & runsOutSummaryText（零值过滤 / Date.parse 本地化）----
expectEqual(
  'poolSummaryText：过滤 remaining === 0 的零值桶噪音',
  T.poolSummaryText(
    [
      { kind: 'daily', remaining: 0 },
      { kind: 'long-term', remaining: 2000 },
    ],
    t,
  ),
  '池子：长期 2,000',
);
expectEqual(
  'poolSummaryText：全部为 0 时返回空串',
  T.poolSummaryText([{ kind: 'daily', remaining: 0 }], t),
  '',
);
{
  const utcLate = '2026-12-11T23:00:00.000Z';
  const d = new Date(Date.parse(utcLate));
  const expectedLocalDate = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  expectEqual(
    'runsOutSummaryText：有效 ISO 时间戳按本地日历日期输出',
    T.runsOutSummaryText({ runsOutAt: utcLate, runsOut: 42 }, t),
    `下一批 ${expectedLocalDate} 到期 42`,
  );
  expectEqual(
    'runsOutSummaryText：非法日期保留原字符串回退',
    T.runsOutSummaryText({ runsOutAt: 'not-a-date', runsOut: 42 }, t),
    '下一批 not-a-date 到期 42',
  );
  expectEqual(
    'runsOutSummaryText：伪 ISO 无效日期（2026-99-99）不被误切片，回退原文',
    T.runsOutSummaryText({ runsOutAt: '2026-99-99T00:00:00.000Z', runsOut: 42 }, t),
    '下一批 2026-99-99T00:00:00.000Z 到期 42',
  );
}

// ---- postPreferences：支持 AbortSignal，AbortError 返回可控中止结果 ----
{
  const ac = new AbortController();
  let seenSignal = null;
  const p = T.postPreferences(
    { disabledModels: ['pro'] },
    {
      signal: ac.signal,
      fetchImpl: async (_url, init) => {
        seenSignal = init.signal;
        const err = new Error('The operation was aborted');
        err.name = 'AbortError';
        throw err;
      },
    },
  );
  ac.abort();
  const res = await p;
  expectEqual('postPreferences：AbortError 返回可控中止信号而非 REQUEST_FAILED', res, {
    ok: false,
    code: 'ABORTED',
    aborted: true,
  });
  check('postPreferences：signal 正确透传到 fetch', seenSignal === ac.signal);

  const preAborted = new AbortController();
  preAborted.abort();
  let called = false;
  const resPre = await T.postPreferences(
    { disabledModels: [] },
    {
      signal: preAborted.signal,
      fetchImpl: async () => {
        called = true;
        return { ok: true, json: async () => ({}) };
      },
    },
  );
  check('postPreferences：已中止 signal 不再发请求且返回 ABORTED', !called && resPre.aborted === true);
}

// ---- statusStore：引用计数 / 零订阅者停表 / 并发去重 ----
const flush = () => new Promise((resolve) => setImmediate(resolve));
async function flushAll() {
  for (let i = 0; i < 5; i += 1) await flush();
}

function makeFakeClock() {
  let clock = 0;
  let nextId = 1;
  const timers = new Map();
  const scheduled = [];
  return {
    now: () => clock,
    scheduled,
    setTimer(fn, ms) {
      const id = nextId++;
      scheduled.push(ms);
      timers.set(id, { fn, at: clock + ms });
      return id;
    },
    clearTimer(id) {
      timers.delete(id);
    },
    pending: () => timers.size,
    async advance(ms) {
      clock += ms;
      for (const [id, entry] of [...timers]) {
        if (entry.at <= clock) {
          timers.delete(id);
          entry.fn();
        }
      }
      await flushAll();
    },
  };
}

{
  const clock = makeFakeClock();
  let loads = 0;
  let hidden = false;
  const store = T.createStatusStore({
    load: async () => {
      loads += 1;
      return { status: 'signed-in', remaining: 1 };
    },
    now: clock.now,
    isHidden: () => hidden,
    random: () => 0.5,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
  });

  const off1 = store.subscribe(() => {});
  await flushAll();
  expectEqual('store：首个订阅立即拉一次', loads, 1);
  check(
    'store：首个订阅后排上定时器',
    store.stats().timer === true && store.stats().running === true,
  );

  const off2 = store.subscribe(() => {});
  await flushAll();
  expectEqual('store：第二个订阅不重复拉取', loads, 1);
  expectEqual('store：订阅计数为 2', store.stats().subscribers, 2);

  off1();
  expectEqual('store：退订一个仍保留定时器', store.stats().subscribers, 1);
  check('store：仍有订阅者时定时器存活', store.stats().timer === true);

  off2();
  expectEqual('store：零订阅者', store.stats().subscribers, 0);
  check('store：零订阅者自动停表', store.stats().timer === false && clock.pending() === 0);

  await store.refresh();
  expectEqual('store：零订阅者时 refresh 不发请求', loads, 1);
  off2();
  expectEqual('store：重复退订不产生负数计数', store.stats().subscribers, 0);

  const off3 = store.subscribe(() => {});
  await flushAll();
  expectEqual('store：重新订阅后恢复拉取', loads, 2);
  expectEqual('store：正常间隔 60s', clock.scheduled[clock.scheduled.length - 1], 60000);

  hidden = true;
  await clock.advance(60000);
  expectEqual('store：隐藏页拉取后改排 300s', clock.scheduled[clock.scheduled.length - 1], 300000);
  hidden = false;
  off3();
  store.dispose();
}

{
  const clock = makeFakeClock();
  let loads = 0;
  let release = null;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  const store = T.createStatusStore({
    load: async () => {
      loads += 1;
      await gate;
      return { status: 'signed-in' };
    },
    now: clock.now,
    isHidden: () => false,
    random: () => 0.5,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
  });
  const off = store.subscribe(() => {});
  await flushAll();
  const a = store.refresh();
  const b = store.refresh();
  check('store：并发 refresh 去重为同一个 in-flight', a === b && store.stats().inFlight === true);
  release();
  await a;
  await flushAll();
  expectEqual('store：并发期间只发一次请求', loads, 1);
  off();
  store.dispose();
}

// ---- statusStore：patch() + inFlightController 中止竞态（refreshNow / 零订阅 / dispose）----
{
  const clock = makeFakeClock();
  const signals = [];
  const resolvers = [];
  const store = T.createStatusStore({
    load: (signal) => {
      signals.push(signal);
      return new Promise((resolve, reject) => {
        resolvers.push({ resolve, reject, signal });
      });
    },
    refreshRemote: async () => ({ ok: true }),
    now: clock.now,
    isHidden: () => false,
    random: () => 0.5,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
  });

  const views = [];
  const off = store.subscribe((view) => views.push(view));
  await flushAll();
  check('store：初次 poll 收到 AbortSignal', signals.length === 1 && signals[0] instanceof AbortSignal);

  // refreshNow 必须主动中止尚未完成的 GET，消除慢请求覆盖新快照竞态
  const refreshPromise = store.refreshNow(['account']);
  await flushAll();
  check('store：refreshNow 中止上一轮在途 GET', signals[0].aborted === true && signals.length === 2);

  // 让已被中止的慢请求 #0 较晚返回旧数据，绝对不能覆盖 #1
  resolvers[0].resolve({ status: 'signed-in', remaining: 111 });
  resolvers[1].resolve({ status: 'signed-in', remaining: 999 });
  await refreshPromise;
  await flushAll();
  expectEqual('store：慢请求未覆盖新快照', store.getState().data?.remaining, 999);

  // patch() 立即不可变更新 snapshot.data 并通知订阅者，且阻止此前在途慢请求回写
  const beforeCount = views.length;
  const patchedView = store.patch((prev) => ({
    ...prev,
    remaining: 888,
    models: [{ id: 'pro', name: '高级', enabled: false }],
  }));
  expectEqual('store.patch：立即更新 snapshot.data', patchedView.data.remaining, 888);
  check('store.patch：立即通知订阅者', views.length > beforeCount && views[views.length - 1].data.remaining === 888);

  // 零订阅者退订时主动 abort 在途 GET
  const slowRefresh = store.refresh();
  await flushAll();
  const thirdSignal = signals[2];
  check('store：第 3 次 GET 进入在途态', thirdSignal && thirdSignal.aborted === false && store.stats().inFlight === true);
  off();
  check(
    'store：零订阅者退订主动 abort 在途 GET 并清空 inFlight',
    thirdSignal.aborted === true && store.stats().inFlight === false && store.stats().loading === false,
  );
  resolvers[2].resolve({ status: 'signed-in', remaining: 1 });
  await slowRefresh;

  // dispose() 时也必须 abort 在途 GET
  const offAgain = store.subscribe(() => {});
  await flushAll();
  const fourthSignal = signals[3];
  check('store：重新订阅后产生第 4 次在途 GET', fourthSignal && fourthSignal.aborted === false);
  store.dispose();
  check('store.dispose：主动 abort 在途 GET', fourthSignal.aborted === true && store.stats().disposed === true);
  resolvers[3].resolve({ status: 'signed-in', remaining: 2 });
  offAgain();
}

// ---- 默认 fetchStatus / requestRefresh 透传 AbortSignal & 处理 AbortError ----
{
  const origFetch = globalThis.fetch;
  const fetchCalls = [];
  globalThis.fetch = async (url, init) => {
    fetchCalls.push({ url, signal: init?.signal });
    const err = new Error('aborted');
    err.name = 'AbortError';
    throw err;
  };
  try {
    const clock = makeFakeClock();
    const store = T.createStatusStore({
      now: clock.now,
      isHidden: () => false,
      random: () => 0.5,
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
    });
    const off = store.subscribe(() => {});
    await flushAll();
    check(
      '默认 fetchStatus：透传 AbortSignal 且 AbortError 不触发错误态',
      fetchCalls.length === 1 &&
        fetchCalls[0].url === '/plugins/dsh-qwen-connect/status' &&
        fetchCalls[0].signal instanceof AbortSignal &&
        store.getState().error === null &&
        store.stats().failures === 0,
    );
    const ac = new AbortController();
    ac.abort();
    const refreshRes = await store.refreshNow({ targets: ['account', 'catalog'], signal: ac.signal });
    check(
      '默认 requestRefresh：预中止 signal 不发请求、不闪红',
      refreshRes?.aborted === true && store.getState().error === null,
    );
    off();
    store.dispose();
  } finally {
    globalThis.fetch = origFetch;
  }
}

// ---- 交互仿真：乐观模型开关（队列合并 / 失败回滚 / 不禁用其余开关 / 卸载取消）----
{
  const origFetch = globalThis.fetch;
  const fetchLog = [];
  const pendingPosts = [];
  let statusDoc = {
    schema: 2,
    status: 'signed-in',
    nickname: '交互用户',
    remaining: 500,
    models: [
      { id: 'pro', name: '高级', rate: 1, enabled: true, isDefault: true },
      { id: 'flash', name: '标准', rate: 0.1, enabled: true },
      { id: 'lite', name: '轻量', rate: 0.05, enabled: false },
    ],
  };

  globalThis.fetch = async (url, init) => {
    fetchLog.push({ url, method: init?.method ?? 'GET', body: init?.body, signal: init?.signal });
    if (url === '/plugins/dsh-qwen-connect/status') {
      return { ok: true, status: 200, json: async () => structuredClone(statusDoc) };
    }
    if (url === '/plugins/dsh-qwen-connect/settings') {
      return new Promise((resolve, reject) => {
        pendingPosts.push({
          body: JSON.parse(init.body),
          signal: init.signal,
          resolve,
          reject,
        });
      });
    }
    if (url === '/plugins/dsh-qwen-connect/refresh') {
      return { ok: true, status: 200, json: async () => ({ ok: true }) };
    }
    return { ok: false, status: 404, json: async () => ({}) };
  };

  function makeInteractiveReact(onStateChange) {
    let states = [];
    let effects = [];
    let cleanups = [];
    let stateCursor = 0;
    let effectCursor = 0;
    let mounted = true;
    let renderScheduled = false;
    let currentElement = null;

    function cloneElementTree(node) {
      return node;
    }

    function depsChanged(prev, next) {
      if (!prev || !next || prev.length !== next.length) return true;
      for (let i = 0; i < prev.length; i += 1) {
        if (!Object.is(prev[i], next[i])) return true;
      }
      return false;
    }

    const reactStub = {
      useState(init) {
        const idx = stateCursor++;
        if (idx >= states.length) {
          states[idx] = typeof init === 'function' ? init() : init;
        }
        const setState = (next) => {
          const val = typeof next === 'function' ? next(states[idx]) : next;
          if (!Object.is(states[idx], val)) {
            states[idx] = val;
            if (mounted && !renderScheduled) {
              renderScheduled = true;
              queueMicrotask(() => {
                renderScheduled = false;
                if (mounted) renderNow();
              });
            }
          }
        };
        return [states[idx], setState];
      },
      useRef(init) {
        const idx = stateCursor++;
        if (idx >= states.length) {
          states[idx] = { current: init };
        }
        return states[idx];
      },
      useMemo(fn, deps) {
        const idx = stateCursor++;
        if (idx >= states.length || depsChanged(states[idx].deps, deps)) {
          states[idx] = { value: fn(), deps };
        }
        return states[idx].value;
      },
      useCallback(fn) {
        return fn;
      },
      useEffect(fn, deps) {
        const idx = effectCursor++;
        const prev = effects[idx];
        if (!prev || depsChanged(prev.deps, deps)) {
          effects[idx] = { fn, deps, pending: true };
        }
      },
      createElement: (type, props, key) => ({ type, props, key }),
    };

    const jsxStub = {
      jsx: (type, props, key) => ({ type, props, key }),
      jsxs: (type, props, key) => ({ type, props, key }),
      Fragment: Symbol('Fragment'),
    };

    function expandTree(node) {
      if (node === null || node === undefined || typeof node !== 'object') return node;
      if (Array.isArray(node)) return node.map(expandTree);
      if (typeof node.type === 'function') {
        return expandTree(node.type(node.props ?? {}));
      }
      if (node.props && node.props.children !== undefined) {
        const children = Array.isArray(node.props.children)
          ? node.props.children.map(expandTree)
          : expandTree(node.props.children);
        return cloneElementTree({ ...node, props: { ...node.props, children } });
      }
      return node;
    }

    let rootSpec = null;
    let lastTree = null;

    function renderNow() {
      stateCursor = 0;
      effectCursor = 0;
      const raw = rootSpec.Component(rootSpec.props);
      lastTree = expandTree(raw);
      for (let i = 0; i < effects.length; i += 1) {
        const eff = effects[i];
        if (eff && eff.pending) {
          eff.pending = false;
          if (typeof cleanups[i] === 'function') cleanups[i]();
          cleanups[i] = eff.fn();
        }
      }
      onStateChange?.(lastTree);
      return lastTree;
    }

    return {
      reactStub,
      jsxStub,
      mount(Component, props) {
        rootSpec = { Component, props };
        return renderNow();
      },
      tree: () => lastTree,
      rerender: () => renderNow(),
      unmount() {
        mounted = false;
        for (const cleanup of cleanups) {
          if (typeof cleanup === 'function') cleanup();
        }
        cleanups = [];
      },
    };
  }

  function findNodes(node, pred, acc = []) {
    if (node === null || node === undefined || typeof node !== 'object') return acc;
    if (Array.isArray(node)) {
      for (const item of node) findNodes(item, pred, acc);
      return acc;
    }
    if (pred(node)) acc.push(node);
    if (node.props && node.props.children !== undefined) findNodes(node.props.children, pred, acc);
    return acc;
  }

  try {
    const harness = makeInteractiveReact();
    const interactiveSlots = [];
    const interactiveMod = registered.factory((id) => {
      if (id === 'react') return harness.reactStub;
      if (id === 'react/jsx-runtime') return harness.jsxStub;
      throw new Error(`unexpected require: ${id}`);
    });
    interactiveMod.apply({
      effect: (fn) => fn(),
      locale: {
        register: () => () => {},
        bind: () => (key, params) => {
          let s = lastDict.zh[key] ?? key;
          if (params) for (const [k, v] of Object.entries(params)) s = s.replace(`{${k}}`, String(v));
          return s;
        },
      },
      slots: {
        inject: (_slot, fn) => fn(),
        register: (m, Comp) => {
          interactiveSlots.push({ meta: m, Component: Comp });
          return () => {};
        },
      },
    });
    const interactiveCard = interactiveSlots.find((s) => s.meta.name === 'settings.plugin.item');
    const tInteractive = (key, params) => {
      let s = lastDict.zh[key] ?? key;
      if (params) for (const [k, v] of Object.entries(params)) s = s.replace(`{${k}}`, String(v));
      return s;
    };

    harness.mount(interactiveCard.Component, { t: tInteractive, initialOpen: true });
    await flushAll();

    const switchesBefore = findNodes(
      harness.tree(),
      (n) => n.type === 'button' && n.props?.role === 'switch',
    );
    const proSwitch = switchesBefore.find((b) => b.props['aria-label'].includes('高级'));
    const flashSwitch = switchesBefore.find((b) => b.props['aria-label'].includes('标准'));
    check(
      '交互：初始加载 3 个模型开关，高级/标准为 true',
      switchesBefore.length === 3 &&
        proSwitch?.props['aria-checked'] === 'true' &&
        flashSwitch?.props['aria-checked'] === 'true',
    );

    // 1. 点击「高级」开关（停用）—— 立即乐观更新且不禁用「标准」开关
    proSwitch.props.onClick();
    await flushAll();
    const switchesMid = findNodes(
      harness.tree(),
      (n) => n.type === 'button' && n.props?.role === 'switch',
    );
    const proMid = switchesMid.find((b) => b.props['aria-label'].includes('高级'));
    const flashMid = switchesMid.find((b) => b.props['aria-label'].includes('标准'));
    check(
      '交互：点击单个模型立即乐观切换，且不禁用其他模型开关',
      proMid?.props['aria-checked'] === 'false' &&
        flashMid?.props.disabled === false &&
        pendingPosts.length === 1,
    );

    // 2. 在 POST #1 未完成时，连续点击「标准」(停用) 和「轻量」(启用)，合并进下一轮单次 POST
    flashMid.props.onClick();
    const liteMid = switchesMid.find((b) => b.props['aria-label'].includes('轻量'));
    liteMid.props.onClick();
    await flushAll();
    check('交互：并发点击排队串行，首轮在途时不重入第 2 个 POST', pendingPosts.length === 1);

    // 放行 POST #1 成功（服务端确认 pro 被停用，保留 lite 停用）
    statusDoc = {
      ...statusDoc,
      models: [
        { id: 'pro', name: '高级', rate: 1, enabled: false, isDefault: false },
        { id: 'flash', name: '标准', rate: 0.1, enabled: true },
        { id: 'lite', name: '轻量', rate: 0.05, enabled: false },
      ],
    };
    pendingPosts[0].resolve({
      ok: true,
      status: 200,
      json: async () => ({ persisted: true, disabledModels: ['lite', 'pro'] }),
    });
    await flushAll();

    // 轮次 2 应当已经自动发出，并且把 flash(false) 和 lite(true) 合并在一次 POST 里！
    check(
      '交互：轮次 1 成功后自动合并并发点击进入轮次 2（仅 1 次 POST 提交最新全量）',
      pendingPosts.length === 2 &&
        JSON.stringify(pendingPosts[1].body.disabledModels.sort()) === JSON.stringify(['flash', 'pro']),
    );

    // 3. 模拟轮次 2 真正生效失败（HTTP 500）：单行自动回滚 + 显示 saveFailed + 不卡死队列
    pendingPosts[1].resolve({
      ok: false,
      status: 500,
      json: async () => ({ error: 'boom' }),
    });
    await flushAll();

    const switchesAfterFail = findNodes(
      harness.tree(),
      (n) => n.type === 'button' && n.props?.role === 'switch',
    );
    const saveErrorNode = findNodes(
      harness.tree(),
      (n) => n.props && n.props['data-error-bar'] === 'save',
    );
    check(
      '交互：生效失败（HTTP 500）时回滚未确认模型状态并显示 saveError',
      switchesAfterFail.find((b) => b.props['aria-label'].includes('标准'))?.props['aria-checked'] === 'true' &&
        switchesAfterFail.find((b) => b.props['aria-label'].includes('轻量'))?.props['aria-checked'] === 'false' &&
        switchesAfterFail.find((b) => b.props['aria-label'].includes('高级'))?.props['aria-checked'] === 'false' &&
        saveErrorNode.length === 1 &&
        String(saveErrorNode[0].props.children).includes('boom'),
    );

    // 4. 失败后再次点击仍可正常入队（队列未卡死），且组件卸载时主动 abort 在途请求
    switchesAfterFail.find((b) => b.props['aria-label'].includes('标准')).props.onClick();
    await flushAll();
    check('交互：写回失败后队列不卡死，可继续发起轮次 3', pendingPosts.length === 3);
    const thirdPostSignal = pendingPosts[2].signal;
    check('交互：轮次 3 带有 AbortSignal 且尚未中止', thirdPostSignal instanceof AbortSignal && thirdPostSignal.aborted === false);
    harness.unmount();
    check('交互：组件卸载触发 useAbortableActions 主动 abort 在途 POST', thirdPostSignal.aborted === true);
    const abortErr = new Error('aborted');
    abortErr.name = 'AbortError';
    pendingPosts[2].reject(abortErr);
    await flushAll();

    // 4b. 已生效但写盘失败（HTTP 200 + persisted: false）：保留开关与宿主一致，显示持久化警告，不回滚
    const hUnpersisted = makeInteractiveReact();
    const slotsUnpersisted = [];
    const modUnpersisted = registered.factory((id) => {
      if (id === 'react') return hUnpersisted.reactStub;
      if (id === 'react/jsx-runtime') return hUnpersisted.jsxStub;
      throw new Error(`unexpected require: ${id}`);
    });
    modUnpersisted.apply({
      effect: (fn) => fn(),
      locale: {
        register: () => () => {},
        bind: () => (key, params) => {
          let s = lastDict.zh[key] ?? key;
          if (params) for (const [k, v] of Object.entries(params)) s = s.replace(`{${k}}`, String(v));
          return s;
        },
      },
      slots: {
        inject: (_slot, fn) => fn(),
        register: (m, Comp) => {
          slotsUnpersisted.push({ meta: m, Component: Comp });
          return () => {};
        },
      },
    });
    const cardUnpersisted = slotsUnpersisted.find((s) => s.meta.name === 'settings.plugin.item');
    statusDoc = {
      schema: 2,
      status: 'signed-in',
      nickname: '交互用户',
      stallGuard: { enabled: true, source: 'default' },
      models: [
        { id: 'pro', name: '高级', rate: 1, enabled: true, isDefault: true },
        { id: 'flash', name: '标准', rate: 0.1, enabled: true },
      ],
    };
    const postIdxU = pendingPosts.length;
    hUnpersisted.mount(cardUnpersisted.Component, { t: tInteractive, initialOpen: true });
    await flushAll();

    const sU = findNodes(hUnpersisted.tree(), (n) => n.type === 'button' && n.props?.role === 'switch');
    sU.find((b) => b.props['aria-label'].includes('标准')).props.onClick();
    await flushAll();
    // 宿主内存中已将 flash 停用，仅写盘失败
    statusDoc = {
      ...statusDoc,
      models: [
        { id: 'pro', name: '高级', rate: 1, enabled: true, isDefault: true },
        { id: 'flash', name: '标准', rate: 0.1, enabled: false },
      ],
    };
    pendingPosts[postIdxU].resolve({
      ok: true,
      status: 200,
      json: async () => ({ persisted: false, disabledModels: ['flash'] }),
    });
    await flushAll();
    const sUAfter = findNodes(hUnpersisted.tree(), (n) => n.type === 'button' && n.props?.role === 'switch');
    const warnBarU = findNodes(hUnpersisted.tree(), (n) => n.props && n.props['data-error-bar'] === 'save');
    check(
      '交互：persisted:false 时保留单行开关在已生效态并显示持久化警告',
      sUAfter.find((b) => b.props['aria-label'].includes('标准'))?.props['aria-checked'] === 'false' &&
        sUAfter.find((b) => b.props['aria-label'].includes('高级'))?.props['aria-checked'] === 'true' &&
        warnBarU.length === 1 &&
        String(warnBarU[0].props.children).includes('未能写入磁盘'),
    );

    // 批量/默认/守卫路径（save()）遇到 persisted:false 也必须保留生效态并显示警告
    const disableAllBtn = findNodes(
      hUnpersisted.tree(),
      (n) => n.type === 'button' && n.props?.['aria-label'] === '全部停用',
    )[0];
    const postIdxBatch = pendingPosts.length;
    disableAllBtn.props.onClick();
    await flushAll();
    statusDoc = {
      ...statusDoc,
      models: [
        { id: 'pro', name: '高级', rate: 1, enabled: false, isDefault: false },
        { id: 'flash', name: '标准', rate: 0.1, enabled: false },
      ],
    };
    pendingPosts[postIdxBatch].resolve({
      ok: true,
      status: 200,
      json: async () => ({ persisted: false, disabled: ['pro', 'flash'] }),
    });
    await flushAll();
    const sUBatchAfter = findNodes(hUnpersisted.tree(), (n) => n.type === 'button' && n.props?.role === 'switch');
    const warnBarBatch = findNodes(hUnpersisted.tree(), (n) => n.props && n.props['data-error-bar'] === 'save');
    check(
      '交互：save() 遇到 persisted:false 时同样同步已生效状态并显示警告',
      sUBatchAfter.every((b) => b.props['aria-checked'] === 'false') &&
        warnBarBatch.length === 1 &&
        String(warnBarBatch[0].props.children).includes('未能写入磁盘'),
    );
    hUnpersisted.unmount();

    // 5. 同模型在途期间再次点击：轮次 1 只删除相等条目，保留新目标自动触发轮次 2；错误面板「重试」按钮可触发刷新
    const h2 = makeInteractiveReact();
    const slots2 = [];
    const mod2 = registered.factory((id) => {
      if (id === 'react') return h2.reactStub;
      if (id === 'react/jsx-runtime') return h2.jsxStub;
      throw new Error(`unexpected require: ${id}`);
    });
    mod2.apply({
      effect: (fn) => fn(),
      locale: {
        register: () => () => {},
        bind: () => (key, params) => {
          let s = lastDict.zh[key] ?? key;
          if (params) for (const [k, v] of Object.entries(params)) s = s.replace(`{${k}}`, String(v));
          return s;
        },
      },
      slots: {
        inject: (_slot, fn) => fn(),
        register: (m, Comp) => {
          slots2.push({ meta: m, Component: Comp });
          return () => {};
        },
      },
    });
    const card2 = slots2.find((s) => s.meta.name === 'settings.plugin.item');
    statusDoc = {
      schema: 2,
      status: 'signed-in',
      nickname: '交互用户',
      models: [
        { id: 'pro', name: '高级', rate: 1, enabled: true, isDefault: true },
        { id: 'flash', name: '标准', rate: 0.1, enabled: true },
      ],
    };
    const postCountBefore = pendingPosts.length;
    h2.mount(card2.Component, { t: tInteractive, initialOpen: true });
    await flushAll();

    const s1 = findNodes(h2.tree(), (n) => n.type === 'button' && n.props?.role === 'switch');
    // 第一次点击：pro -> false
    s1.find((b) => b.props['aria-label'].includes('高级')).props.onClick();
    await flushAll();
    // 在途期间再次点击同一模型：pro -> true
    const s2 = findNodes(h2.tree(), (n) => n.type === 'button' && n.props?.role === 'switch');
    s2.find((b) => b.props['aria-label'].includes('高级')).props.onClick();
    await flushAll();
    check(
      '交互：同模型在途期间再次点击，仍维持单轮在途并乐观翻回 true',
      pendingPosts.length === postCountBefore + 1 &&
        findNodes(h2.tree(), (n) => n.type === 'button' && n.props?.role === 'switch')
          .find((b) => b.props['aria-label'].includes('高级'))?.props['aria-checked'] === 'true',
    );
    pendingPosts[postCountBefore].resolve({
      ok: true,
      status: 200,
      json: async () => ({ persisted: true, disabledModels: ['pro'] }),
    });
    await flushAll();
    check(
      '交互：轮次 1 只删除相等条目，保留新目标自动发出轮次 2（disabledModels=[]）',
      pendingPosts.length === postCountBefore + 2 &&
        JSON.stringify(pendingPosts[postCountBefore + 1].body.disabledModels) === JSON.stringify([]),
    );
    pendingPosts[postCountBefore + 1].resolve({
      ok: true,
      status: 200,
      json: async () => ({ persisted: true, disabledModels: [] }),
    });
    await flushAll();
    h2.unmount();

    // 6. StatusErrorPanel 内联「重试」按钮可触发 refreshNow
    const hErr = makeInteractiveReact();
    const slotsErr = [];
    const modErr = registered.factory((id) => {
      if (id === 'react') return hErr.reactStub;
      if (id === 'react/jsx-runtime') return hErr.jsxStub;
      throw new Error(`unexpected require: ${id}`);
    });
    modErr.apply({
      effect: (fn) => fn(),
      locale: {
        register: () => () => {},
        bind: () => (key, params) => {
          let s = lastDict.zh[key] ?? key;
          if (params) for (const [k, v] of Object.entries(params)) s = s.replace(`{${k}}`, String(v));
          return s;
        },
      },
      slots: {
        inject: (_slot, fn) => fn(),
        register: (m, Comp) => {
          slotsErr.push({ meta: m, Component: Comp });
          return () => {};
        },
      },
    });
    const cardErr = slotsErr.find((s) => s.meta.name === 'settings.plugin.item');
    statusDoc = { status: 'unavailable', error: { message: 'boom' } };
    hErr.mount(cardErr.Component, { t: tInteractive, initialOpen: true });
    await flushAll();
    const retryBtns = findNodes(
      hErr.tree(),
      (n) => n.type === 'button' && n.props?.['aria-label'] === '重试',
    );
    const refreshCallsBefore = fetchLog.filter((c) => c.url === '/plugins/dsh-qwen-connect/refresh').length;
    retryBtns[0]?.props.onClick();
    await flushAll();
    const refreshCallsAfter = fetchLog.filter((c) => c.url === '/plugins/dsh-qwen-connect/refresh').length;
    check(
      '交互：StatusErrorPanel 内联「重试」按钮触发 refreshNow',
      retryBtns.length === 1 && refreshCallsAfter === refreshCallsBefore + 1,
    );
    hErr.unmount();

    // 7. store.refreshNow：REFRESH_FAILED 先重读快照保留旧目录/stale，再 reject；404/REFRESH_UNAVAILABLE 静默回落
    {
      const clock = makeFakeClock();
      let pollCount = 0;
      const storeFail = T.createStatusStore({
        load: async () => {
          pollCount += 1;
          return {
            schema: 2,
            status: 'signed-in',
            models: [{ id: 'kept', name: '保留模型', enabled: true }],
            catalog: { source: 'upstream', stale: true, count: 1 },
          };
        },
        refreshRemote: async () => {
          const err = new Error('offline fixture');
          err.code = 'REFRESH_FAILED';
          throw err;
        },
        now: clock.now,
        isHidden: () => false,
        random: () => 0.5,
        setTimer: clock.setTimer,
        clearTimer: clock.clearTimer,
      });
      const offFail = storeFail.subscribe(() => {});
      await flushAll();
      pollCount = 0;
      let caught = null;
      try {
        await storeFail.refreshNow({ targets: ['catalog'] });
      } catch (err) {
        caught = err;
      }
      check(
        'store.refreshNow：REFRESH_FAILED 先刷新快照保留旧目录并抛出错误',
        pollCount === 1 &&
          caught?.code === 'REFRESH_FAILED' &&
          caught?.message === 'offline fixture' &&
          storeFail.getState().data?.catalog?.stale === true &&
          storeFail.getState().data?.models?.[0]?.id === 'kept',
      );
      offFail();
      storeFail.dispose();

      // 老后端 HTTP 404 / REFRESH_UNAVAILABLE 继续静默回落 poll()
      for (const fallbackCode of ['HTTP 404', 'REFRESH_UNAVAILABLE']) {
        let fbPolls = 0;
        const storeFb = T.createStatusStore({
          load: async () => {
            fbPolls += 1;
            return { schema: 2, status: 'signed-in', models: [{ id: 'kept', name: '保留模型', enabled: true }] };
          },
          refreshRemote: async () => {
            const err = new Error(fallbackCode);
            err.code = fallbackCode;
            throw err;
          },
          now: clock.now,
          isHidden: () => false,
          random: () => 0.5,
          setTimer: clock.setTimer,
          clearTimer: clock.clearTimer,
        });
        const offFb = storeFb.subscribe(() => {});
        await flushAll();
        fbPolls = 0;
        await storeFb.refreshNow({ targets: ['catalog'] });
        check(
          `store.refreshNow：${fallbackCode} 继续静默回落 poll()`,
          fbPolls === 1 && storeFb.getState().error === null,
        );
        offFb();
        storeFb.dispose();
      }
    }

    // 8. 卡片交互：点击刷新收到 500 REFRESH_FAILED 时保留旧模型并展示刷新失败原因
    const origFetchBeforeRefresh = globalThis.fetch;
    globalThis.fetch = async (url, init) => {
      if (url === '/plugins/dsh-qwen-connect/refresh') {
        return {
          ok: false,
          status: 500,
          json: async () => ({ ok: false, code: 'REFRESH_FAILED', target: 'catalog', error: 'offline fixture' }),
        };
      }
      if (url === '/plugins/dsh-qwen-connect/status') {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            schema: 2,
            status: 'signed-in',
            nickname: '交互用户',
            models: [{ id: 'kept', name: '保留模型', rate: 0.5, enabled: true, isDefault: true }],
            catalog: { source: 'upstream', stale: true, count: 1, error: 'offline fixture' },
          }),
        };
      }
      return origFetchBeforeRefresh(url, init);
    };
    const hRefreshFail = makeInteractiveReact();
    const slotsRF = [];
    const modRF = registered.factory((id) => {
      if (id === 'react') return hRefreshFail.reactStub;
      if (id === 'react/jsx-runtime') return hRefreshFail.jsxStub;
      throw new Error(`unexpected require: ${id}`);
    });
    modRF.apply({
      effect: (fn) => fn(),
      locale: {
        register: () => () => {},
        bind: () => (key, params) => {
          let s = lastDict.zh[key] ?? key;
          if (params) for (const [k, v] of Object.entries(params)) s = s.replace(`{${k}}`, String(v));
          return s;
        },
      },
      slots: {
        inject: (_slot, fn) => fn(),
        register: (m, Comp) => {
          slotsRF.push({ meta: m, Component: Comp });
          return () => {};
        },
      },
    });
    const cardRF = slotsRF.find((s) => s.meta.name === 'settings.plugin.item');
    hRefreshFail.mount(cardRF.Component, { t: tInteractive, initialOpen: true });
    await flushAll();
    const refreshBtn = findNodes(
      hRefreshFail.tree(),
      (n) => n.type === 'button' && n.props?.['aria-label'] === lastDict.zh.refresh,
    )[0];
    refreshBtn?.props.onClick();
    await flushAll();
    const rfSwitches = findNodes(hRefreshFail.tree(), (n) => n.type === 'button' && n.props?.role === 'switch');
    const rfErrBar = findNodes(hRefreshFail.tree(), (n) => n.props && n.props['data-error-bar'] === 'save');
    check(
      '交互：点击刷新遇到 REFRESH_FAILED 时保留旧模型并展示失败原因',
      rfSwitches.some((b) => b.props['aria-label'].includes('保留模型')) &&
        rfErrBar.length === 1 &&
        String(rfErrBar[0].props.children).includes('刷新失败：offline fixture'),
    );
    hRefreshFail.unmount();
    globalThis.fetch = origFetchBeforeRefresh;

    // 9. 回归：refreshNow 提前退出（RATE_LIMITED / AbortSignal）后清理 loading 并恢复定时轮询
    {
      const clock = makeFakeClock();
      const loadSignals = [];
      const loadResolvers = [];
      let loads = 0;
      let postCalls = 0;
      let postImpl = async () => {
        const err = new Error('rate limited');
        err.code = 'RATE_LIMITED';
        err.retryAfterMs = 5000;
        throw err;
      };
      const storeRL = T.createStatusStore({
        load: (signal) => {
          loads += 1;
          loadSignals.push(signal);
          return new Promise((resolve) => {
            loadResolvers.push({ resolve, signal });
          });
        },
        refreshRemote: (targets, signal) => {
          postCalls += 1;
          return postImpl(targets, signal);
        },
        now: clock.now,
        isHidden: () => false,
        random: () => 0.5,
        setTimer: clock.setTimer,
        clearTimer: clock.clearTimer,
      });

      const views = [];
      const offRL = storeRL.subscribe((view) => views.push(view));
      await flushAll();
      check(
        'store 回归 9a：初次 GET 进入在途态且尚未排程定时器',
        loads === 1 &&
          storeRL.stats().inFlight === true &&
          storeRL.stats().loading === true &&
          storeRL.stats().timer === false,
      );

      let rlError = null;
      try {
        await storeRL.refreshNow(['account', 'catalog']);
      } catch (err) {
        rlError = err;
      }
      const stAfterRL = storeRL.stats();
      check(
        'store 回归 9a：RATE_LIMITED 提前退出后清理 loading 并恢复定时轮询',
        postCalls === 1 &&
          rlError?.code === 'RATE_LIMITED' &&
          loadSignals[0].aborted === true &&
          stAfterRL.subscribers === 1 &&
          stAfterRL.running === true &&
          stAfterRL.timer === true &&
          stAfterRL.inFlight === false &&
          stAfterRL.loading === false &&
          views[views.length - 1]?.loading === false,
      );

      const rlDelay = stAfterRL.lastDelayMs;
      await clock.advance(rlDelay);
      check('store 回归 9a：推进 lastDelayMs 后自动轮询再次触发', loads === 2);
      loadResolvers[1].resolve({ status: 'signed-in', remaining: 100 });
      await flushAll();

      // 9b：POST 中途被 AbortSignal 取消时恢复定时轮询
      let resolvePost = null;
      postImpl = (_targets, signal) =>
        new Promise((resolve, reject) => {
          resolvePost = resolve;
          signal?.addEventListener('abort', () => {
            const err = new Error('aborted');
            err.name = 'AbortError';
            reject(err);
          });
        });
      const ac = new AbortController();
      const abortPromise = storeRL.refreshNow({ targets: ['account'], signal: ac.signal });
      await flushAll();
      ac.abort();
      const abortRes = await abortPromise;
      resolvePost?.({ ok: true });
      const stAfterAbort = storeRL.stats();
      check(
        'store 回归 9b：POST 中途取消后恢复定时轮询',
        abortRes?.aborted === true &&
          stAfterAbort.subscribers === 1 &&
          stAfterAbort.running === true &&
          stAfterAbort.timer === true &&
          stAfterAbort.inFlight === false &&
          stAfterAbort.loading === false,
      );
      await clock.advance(stAfterAbort.lastDelayMs);
      check('store 回归 9b：取消后推进定时器自动轮询再次触发', loads === 3);
      loadResolvers[2]?.resolve({ status: 'signed-in', remaining: 200 });
      await flushAll();
      offRL();
      storeRL.dispose();
    }

    // 10. 回归：refreshNow 不复用 POST 期间启动的旧 GET，强制发起 POST 后的全新 GET
    {
      // 10a：POST 期间推进原定时器 + 并发触发旧 GET + POST 返回 REFRESH_FAILED
      const clock = makeFakeClock();
      let loads = 0;
      let postSettled = false;
      const getSignals = [];
      const getResolvers = [];
      let rejectPost = null;
      const storeStale = T.createStatusStore({
        load: (signal) => {
          loads += 1;
          getSignals.push(signal);
          const idx = loads;
          if (idx === 1) {
            return Promise.resolve({
              schema: 2,
              status: 'signed-in',
              models: [{ id: 'kept', name: '保留模型', enabled: true }],
              catalog: { source: 'upstream', stale: false, count: 1 },
            });
          }
          if (idx === 2) {
            return new Promise((resolve) => {
              getResolvers[1] = resolve;
            });
          }
          return Promise.resolve({
            schema: 2,
            status: 'signed-in',
            models: [{ id: 'kept', name: '保留模型', enabled: true }],
            catalog: {
              source: 'upstream',
              stale: postSettled,
              count: 1,
              ...(postSettled ? { error: 'offline fixture' } : {}),
            },
          });
        },
        refreshRemote: () =>
          new Promise((_resolve, reject) => {
            rejectPost = reject;
          }),
        now: clock.now,
        isHidden: () => false,
        random: () => 0.5,
        setTimer: clock.setTimer,
        clearTimer: clock.clearTimer,
      });

      const offStale = storeStale.subscribe(() => {});
      await flushAll();
      check(
        'store 回归 10a：初始化 GET #1 完成（stale=false，60s 定时器）',
        loads === 1 &&
          storeStale.getState().data?.catalog?.stale === false &&
          storeStale.stats().lastDelayMs === 60000,
      );

      const rfPromise = storeStale.refreshNow({ targets: ['catalog'] });
      await flushAll();

      // POST 挂起期间推进原定时器 60000ms，确认停表生效，不发旧 GET
      await clock.advance(60000);
      check('store 回归 10a：POST 期间原定时器已清除，未发出额外 GET', loads === 1);

      // 模拟 visibilitychange 或外部并发调用触发 GET #2（刷新前旧快照）
      const staleGetPromise = storeStale.refresh();
      await flushAll();
      check(
        'store 回归 10a：POST 期间并发 GET #2 进入在途态',
        loads === 2 && getSignals[1] instanceof AbortSignal && getSignals[1].aborted === false,
      );

      postSettled = true;
      const rfErr = new Error('offline fixture');
      rfErr.code = 'REFRESH_FAILED';
      rejectPost(rfErr);

      let caughtStale = null;
      try {
        await rfPromise;
      } catch (err) {
        caughtStale = err;
      }
      // 已被中止的 GET #2 晚到返回 stale: false，不得覆盖新快照
      getResolvers[1]?.({
        schema: 2,
        status: 'signed-in',
        models: [{ id: 'kept', name: '保留模型', enabled: true }],
        catalog: { source: 'upstream', stale: false, count: 1 },
      });
      await staleGetPromise;
      await flushAll();

      check(
        'store 回归 10a：REFRESH_FAILED 中止并发旧 GET 并强制发起 GET #3（保留 stale=true 且恢复定时器）',
        getSignals[1].aborted === true &&
          loads === 3 &&
          caughtStale?.code === 'REFRESH_FAILED' &&
          storeStale.getState().data?.catalog?.stale === true &&
          storeStale.stats().timer === true,
      );
      offStale();
      storeStale.dispose();

      // 10b：POST 成功路径同样中止期间并发旧 GET 并读取新快照
      let okLoads = 0;
      const okSignals = [];
      let resolveOldGet = null;
      let resolveOkPost = null;
      const storeOk = T.createStatusStore({
        load: (signal) => {
          okLoads += 1;
          okSignals.push(signal);
          if (okLoads === 1) return Promise.resolve({ schema: 2, status: 'signed-in', version: 'init' });
          if (okLoads === 2) {
            return new Promise((resolve) => {
              resolveOldGet = resolve;
            });
          }
          return Promise.resolve({ schema: 2, status: 'signed-in', version: 'new' });
        },
        refreshRemote: () =>
          new Promise((resolve) => {
            resolveOkPost = resolve;
          }),
        now: clock.now,
        isHidden: () => false,
        random: () => 0.5,
        setTimer: clock.setTimer,
        clearTimer: clock.clearTimer,
      });

      const offOk = storeOk.subscribe(() => {});
      await flushAll();
      const okRfPromise = storeOk.refreshNow({ targets: ['catalog'] });
      await flushAll();
      const oldGetPromise = storeOk.refresh();
      await flushAll();
      check(
        'store 回归 10b：POST 挂起期间并发旧 GET #2 在途',
        okLoads === 2 && okSignals[1].aborted === false,
      );
      resolveOkPost({ ok: true });
      await okRfPromise;
      resolveOldGet?.({ schema: 2, status: 'signed-in', version: 'old' });
      await oldGetPromise;
      await flushAll();
      check(
        'store 回归 10b：POST 成功后中止旧 GET、发出新 GET #3 且晚到旧响应不覆盖',
        okSignals[1].aborted === true &&
          okLoads === 3 &&
          storeOk.getState().data?.version === 'new' &&
          storeOk.stats().timer === true,
      );
      offOk();
      storeOk.dispose();
    }

    // 11. 回归：刷新按钮 POST 期间禁用、同帧连点与在途连点均不重复提交、不闪 429
    {
      const origFetch11 = globalThis.fetch;
      let postCount11 = 0;
      let resolveFirstPost = null;
      let statusDoc11 = {
        schema: 2,
        status: 'signed-in',
        nickname: '连点测试',
        models: [{ id: 'pro', name: '高级', rate: 1, enabled: true, isDefault: true }],
      };
      globalThis.fetch = async (url) => {
        if (url === '/plugins/dsh-qwen-connect/status') {
          return { ok: true, status: 200, json: async () => structuredClone(statusDoc11) };
        }
        if (url === '/plugins/dsh-qwen-connect/refresh') {
          postCount11 += 1;
          if (postCount11 === 1) {
            return new Promise((resolve) => {
              resolveFirstPost = resolve;
            });
          }
          return {
            ok: false,
            status: 429,
            json: async () => ({ ok: false, code: 'RATE_LIMITED', retryAfterMs: 5000 }),
          };
        }
        return { ok: false, status: 404, json: async () => ({}) };
      };

      const h11 = makeInteractiveReact();
      const slots11 = [];
      const mod11 = registered.factory((id) => {
        if (id === 'react') return h11.reactStub;
        if (id === 'react/jsx-runtime') return h11.jsxStub;
        throw new Error(`unexpected require: ${id}`);
      });
      mod11.apply({
        effect: (fn) => fn(),
        locale: {
          register: () => () => {},
          bind: () => (key, params) => {
            let s = lastDict.zh[key] ?? key;
            if (params) for (const [k, v] of Object.entries(params)) s = s.replace(`{${k}}`, String(v));
            return s;
          },
        },
        slots: {
          inject: (_slot, fn) => fn(),
          register: (m, Comp) => {
            slots11.push({ meta: m, Component: Comp });
            return () => {};
          },
        },
      });
      const card11 = slots11.find((s) => s.meta.name === 'settings.plugin.item');
      h11.mount(card11.Component, { t: tInteractive, initialOpen: true });
      await flushAll();

      const btnInitial = findNodes(
        h11.tree(),
        (n) => n.type === 'button' && n.props?.['aria-label'] === lastDict.zh.refresh,
      )[0];
      // 同一事件循环内连点两次
      btnInitial?.props.onClick();
      btnInitial?.props.onClick();
      check('交互 回归 11：同帧连点两次刷新仅发出 1 次 POST', postCount11 === 1);

      await flushAll();
      const btnPending = findNodes(
        h11.tree(),
        (n) => n.type === 'button' && n.props?.['aria-label'] === lastDict.zh.refresh,
      )[0];
      check(
        '交互 回归 11：POST 在途期间刷新按钮禁用且文案切换为 refreshing',
        btnPending?.props?.disabled === true && btnPending?.props?.children === lastDict.zh.refreshing,
      );
      btnPending?.props.onClick();
      await flushAll();
      check('交互 回归 11：POST 在途期间再次触发仍维持 1 次 POST', postCount11 === 1);

      resolveFirstPost({ ok: true, status: 200, json: async () => ({ ok: true }) });
      await flushAll();
      const btnDone = findNodes(
        h11.tree(),
        (n) => n.type === 'button' && n.props?.['aria-label'] === lastDict.zh.refresh,
      )[0];
      const errBar11 = findNodes(h11.tree(), (n) => n.props && n.props['data-error-bar'] === 'save');
      check(
        '交互 回归 11：POST 成功后按钮恢复可用、总计 1 次 POST 且无 429 错误条',
        postCount11 === 1 &&
          btnDone?.props?.disabled === false &&
          btnDone?.props?.children === lastDict.zh.refresh &&
          errBar11.length === 0,
      );
      h11.unmount();

      // StatusErrorPanel 内联「重试」按钮同样受 refreshing 禁用与同步防重入保护
      postCount11 = 0;
      resolveFirstPost = null;
      statusDoc11 = { status: 'unavailable', error: { message: 'boom' } };
      const h11Err = makeInteractiveReact();
      const slots11Err = [];
      const mod11Err = registered.factory((id) => {
        if (id === 'react') return h11Err.reactStub;
        if (id === 'react/jsx-runtime') return h11Err.jsxStub;
        throw new Error(`unexpected require: ${id}`);
      });
      mod11Err.apply({
        effect: (fn) => fn(),
        locale: {
          register: () => () => {},
          bind: () => (key, params) => {
            let s = lastDict.zh[key] ?? key;
            if (params) for (const [k, v] of Object.entries(params)) s = s.replace(`{${k}}`, String(v));
            return s;
          },
        },
        slots: {
          inject: (_slot, fn) => fn(),
          register: (m, Comp) => {
            slots11Err.push({ meta: m, Component: Comp });
            return () => {};
          },
        },
      });
      const card11Err = slots11Err.find((s) => s.meta.name === 'settings.plugin.item');
      h11Err.mount(card11Err.Component, { t: tInteractive, initialOpen: true });
      await flushAll();
      const retryInitial = findNodes(
        h11Err.tree(),
        (n) => n.type === 'button' && n.props?.['aria-label'] === '重试',
      )[0];
      retryInitial?.props.onClick();
      retryInitial?.props.onClick();
      await flushAll();
      const retryPending = findNodes(
        h11Err.tree(),
        (n) => n.type === 'button' && n.props?.['aria-label'] === '重试',
      )[0];
      check(
        '交互 回归 11：StatusErrorPanel 重试按钮同帧连点仅 1 次 POST 且在途期间禁用',
        postCount11 === 1 && retryPending?.props?.disabled === true,
      );
      resolveFirstPost({ ok: true, status: 200, json: async () => ({ ok: true }) });
      await flushAll();
      h11Err.unmount();
      globalThis.fetch = origFetch11;
    }

    // 12. 回归：HTTP 503 与网络异常不再被静默吞掉，仍保留老后端 404 静默回落
    {
      const clock = makeFakeClock();
      // 12a：store 层
      for (const tc of [
        {
          label: 'HTTP 503',
          makeErr: () => Object.assign(new Error('HTTP 503'), { status: 503, code: 'HTTP 503' }),
          expectThrow: true,
        },
        {
          label: 'network TypeError',
          makeErr: () => new TypeError('network down'),
          expectThrow: true,
        },
        {
          label: 'status 404 legacy',
          makeErr: () => Object.assign(new Error('Not Found'), { status: 404, code: 'NOT_FOUND' }),
          expectThrow: false,
        },
      ]) {
        let polls = 0;
        const st = T.createStatusStore({
          load: async () => {
            polls += 1;
            return { schema: 2, status: 'signed-in', models: [{ id: 'kept', name: '保留模型', enabled: true }] };
          },
          refreshRemote: async () => {
            throw tc.makeErr();
          },
          now: clock.now,
          isHidden: () => false,
          random: () => 0.5,
          setTimer: clock.setTimer,
          clearTimer: clock.clearTimer,
        });
        const off12 = st.subscribe(() => {});
        await flushAll();
        polls = 0;
        let caught12 = null;
        try {
          await st.refreshNow({ targets: ['catalog'] });
        } catch (err) {
          caught12 = err;
        }
        check(
          `store 回归 12a：${tc.label} 重读保留快照且${tc.expectThrow ? '如实抛错' : '静默回落'}`,
          polls === 1 &&
            st.getState().data?.models?.[0]?.id === 'kept' &&
            (tc.expectThrow ? caught12 !== null : caught12 === null),
        );
        off12();
        st.dispose();
      }

      // 12b：卡片 UI 层 — POST 返回 503 空响应体时保留旧模型并展示刷新失败：HTTP 503
      const origFetch12 = globalThis.fetch;
      globalThis.fetch = async (url) => {
        if (url === '/plugins/dsh-qwen-connect/refresh') {
          return {
            ok: false,
            status: 503,
            json: async () => {
              throw new SyntaxError('empty body');
            },
          };
        }
        if (url === '/plugins/dsh-qwen-connect/status') {
          return {
            ok: true,
            status: 200,
            json: async () => ({
              schema: 2,
              status: 'signed-in',
              nickname: '503测试',
              models: [{ id: 'kept', name: '保留模型', rate: 0.5, enabled: true, isDefault: true }],
            }),
          };
        }
        return origFetch12(url);
      };
      const h12 = makeInteractiveReact();
      const slots12 = [];
      const mod12 = registered.factory((id) => {
        if (id === 'react') return h12.reactStub;
        if (id === 'react/jsx-runtime') return h12.jsxStub;
        throw new Error(`unexpected require: ${id}`);
      });
      mod12.apply({
        effect: (fn) => fn(),
        locale: {
          register: () => () => {},
          bind: () => (key, params) => {
            let s = lastDict.zh[key] ?? key;
            if (params) for (const [k, v] of Object.entries(params)) s = s.replace(`{${k}}`, String(v));
            return s;
          },
        },
        slots: {
          inject: (_slot, fn) => fn(),
          register: (m, Comp) => {
            slots12.push({ meta: m, Component: Comp });
            return () => {};
          },
        },
      });
      const card12 = slots12.find((s) => s.meta.name === 'settings.plugin.item');
      h12.mount(card12.Component, { t: tInteractive, initialOpen: true });
      await flushAll();
      const btn12 = findNodes(
        h12.tree(),
        (n) => n.type === 'button' && n.props?.['aria-label'] === lastDict.zh.refresh,
      )[0];
      btn12?.props.onClick();
      await flushAll();
      const switches12 = findNodes(h12.tree(), (n) => n.type === 'button' && n.props?.role === 'switch');
      const errBar12 = findNodes(h12.tree(), (n) => n.props && n.props['data-error-bar'] === 'save');
      check(
        '交互 回归 12b：HTTP 503 空响应体时保留旧模型并展示「刷新失败：HTTP 503」',
        switches12.some((b) => b.props['aria-label'].includes('保留模型')) &&
          errBar12.length === 1 &&
          String(errBar12[0].props.children).includes('刷新失败：HTTP 503'),
      );
      h12.unmount();
      globalThis.fetch = origFetch12;
    }

    // 13. 多站点 / 多源登录 / 做法 2 / 多身份热切换 SSR 与交互回归
    {
      // 13a. SSR：authSource 徽章 + 自定义企业网关
      renderCase(
        '多源登录 SSR：authSource 徽章与自定义企业网关',
        {
          schema: 2,
          status: 'signed-in',
          nickname: '企业用户',
          authSource: 'enterprise-domain',
          gateway: 'https://acme.vpc.qwenwork.cn',
          models: [],
        },
        ['data-auth-source="enterprise-domain"', '企业专属域名', 'data-custom-gateway="true"', 'https://acme.vpc.qwenwork.cn'],
        ['data-login-panel='],
      );
      renderCase(
        '多源登录 SSR：默认公有云网关 gateway.qwenwork.cn 不显示自定义网关徽章',
        {
          schema: 2,
          status: 'signed-in',
          nickname: '普通国内用户',
          authSource: 'desktop-app',
          gateway: 'https://gateway.qwenwork.cn',
          models: [],
        },
        ['data-auth-source="desktop-app"'],
        ['data-custom-gateway='],
        { initialSiteId: 'cn' },
      );
      renderCase(
        '多源登录 SSR：默认公有云网关 gateway.qwenwork.ai 不显示自定义网关徽章',
        {
          schema: 2,
          status: 'signed-in',
          nickname: '普通国际用户',
          authSource: 'device-flow',
          gateway: 'https://gateway.qwenwork.ai',
          models: [],
        },
        ['data-auth-source="device-flow"'],
        ['data-custom-gateway='],
        { initialSiteId: 'intl' },
      );

      // 13b. SSR：cn 未登录展示 desktopAppError 横幅与一键复用按钮；intl 不展示一键复用
      renderCase(
        '多源登录 SSR：cn 未登录显示 desktopAppError 与一键复用本机 App 按钮',
        {
          schema: 2,
          status: 'signed-out',
          desktopAppError: 'auth-v2.dat missing',
          models: [],
        },
        ['data-desktop-app-error="true"', 'auth-v2.dat missing', 'data-action="desktop-reuse"', '一键复用本机千问办公 App'],
        [],
        { initialSiteId: 'cn' },
      );
      renderCase(
        '多源登录 SSR：intl 未登录不展示一键复用本机 App 按钮',
        {
          schema: 2,
          status: 'signed-out',
          models: [],
        },
        ['data-login-panel="intl"', 'data-action="browser-login"', 'data-action="pat-login"'],
        ['data-action="desktop-reuse"', '一键复用本机千问办公 App'],
        { initialSiteId: 'intl' },
      );

      // 13c. SSR：ComposerCredits 激活 qwenwork-intl，忽略无关 provider
      const intlComposerHtml = server.renderToStaticMarkup(
        react.createElement(composer.Component, {
          t,
          initialState: { status: 'signed-in', remaining: 512 },
          useProjection: () => ({ next: { provider: 'qwenwork-intl' } }),
        }),
      );
      check(
        '多站点 ComposerCredits：选中 qwenwork-intl 正常渲染国际版积分',
        intlComposerHtml.includes('千问办公国际版') && intlComposerHtml.includes('512'),
      );
      const otherComposerHtml = server.renderToStaticMarkup(
        react.createElement(composer.Component, {
          t,
          initialState: { status: 'signed-in', remaining: 512 },
          useProjection: () => ({ next: { provider: 'other-provider' } }),
        }),
      );
      check('多站点 ComposerCredits：选中其他 provider 不渲染', otherComposerHtml === '');

      // 工具：挂载交互式卡片并拦截 fetch / setTimeout
      const mountInteractiveCard = (initialProps = {}) => {
        const h = makeInteractiveReact();
        const slots = [];
        const localMod = registered.factory((id) => {
          if (id === 'react') return h.reactStub;
          if (id === 'react/jsx-runtime') return h.jsxStub;
          throw new Error(`unexpected require: ${id}`);
        });
        localMod.apply({
          effect: (fn) => fn(),
          locale: {
            register: () => () => {},
            bind: () => (key, params) => {
              let s = lastDict.zh[key] ?? key;
              if (params) for (const [k, v] of Object.entries(params)) s = s.replace(`{${k}}`, String(v));
              return s;
            },
          },
          slots: {
            inject: (_slot, fn) => fn(),
            register: (m, Comp) => {
              slots.push({ meta: m, Component: Comp });
              return () => {};
            },
          },
        });
        const card = slots.find((s) => s.meta.name === 'settings.plugin.item');
        h.mount(card.Component, { t: tInteractive, initialOpen: true, ...initialProps });
        return h;
      };

      const origFetch13 = globalThis.fetch;
      const origSetTimeout13 = globalThis.setTimeout;
      const origClearTimeout13 = globalThis.clearTimeout;
      const scheduledPolls = [];
      let nextFakeTimerId = 1000;
      globalThis.setTimeout = (fn, ms, ...args) => {
        if (ms === 2000) {
          const id = nextFakeTimerId++;
          scheduledPolls.push({ id, fn: () => fn(...args), cleared: false });
          return id;
        }
        return origSetTimeout13(fn, ms, ...args);
      };
      globalThis.clearTimeout = (id) => {
        const found = scheduledPolls.find((p) => p.id === id);
        if (found) {
          found.cleared = true;
          return;
        }
        return origClearTimeout13(id);
      };

      try {
        // 13d. 浏览器 PKCE 登录：POST /login/start → 2s 轮询 polling → succeeded → GET /status
        let loginPollCount = 0;
        let statusGetCount = 0;
        let startBodies = [];
        let lastLoginPollSignal = null;
        globalThis.fetch = async (url, init = {}) => {
          const body = typeof init.body === 'string' && init.body ? JSON.parse(init.body) : undefined;
          if (String(url).startsWith('/plugins/dsh-qwen-connect/status')) {
            statusGetCount += 1;
            return {
              ok: true,
              status: 200,
              json: async () => ({
                schema: 2,
                status: statusGetCount >= 2 ? 'signed-in' : 'signed-out',
                authSource: statusGetCount >= 2 ? 'device-flow' : null,
                models: [],
              }),
            };
          }
          if (String(url).startsWith('/plugins/dsh-qwen-connect/login/start')) {
            startBodies.push({ url: String(url), body });
            return {
              ok: true,
              status: 200,
              json: async () => ({ ok: true, url: 'https://qwenwork.cn/device/selectAccounts?code=abc' }),
            };
          }
          if (String(url).startsWith('/plugins/dsh-qwen-connect/login/status')) {
            loginPollCount += 1;
            lastLoginPollSignal = init.signal ?? null;
            return {
              ok: true,
              status: 200,
              json: async () => ({
                phase: loginPollCount === 1 ? 'polling' : 'succeeded',
              }),
            };
          }
          return origFetch13(url, init);
        };

        const hPkce = mountInteractiveCard();
        await flushAll();
        const browserBtn = findNodes(hPkce.tree(), (n) => n.props?.['data-action'] === 'browser-login')[0];
        browserBtn?.props.onClick();
        await flushAll();
        check(
          '交互 13d：浏览器跳转登录发起 POST /login/start 并进入 polling 状态',
          startBodies.length === 1 &&
            findNodes(hPkce.tree(), (n) => n.props?.['data-login-polling'] === 'true').length === 1 &&
            scheduledPolls.length === 1,
        );
        // 第一次轮询：polling → 排程第二次轮询
        scheduledPolls[0].fn();
        await flushAll();
        check('交互 13d：polling 态继续排程下一轮轮询', loginPollCount === 1 && scheduledPolls.length === 2);
        // 第二次轮询：succeeded → 停止轮询并触发强制 GET /status
        const beforeSucceededGets = statusGetCount;
        scheduledPolls[1].fn();
        await flushAll();
        check(
          '交互 13d：succeeded 后停止轮询并触发 GET /status',
          loginPollCount === 2 &&
            statusGetCount > beforeSucceededGets &&
            findNodes(hPkce.tree(), (n) => n.props?.['data-login-polling'] === 'true').length === 0,
        );
        hPkce.unmount();

        // 13e. 企业域名登录 + 切换站点中止轮询并清空未保存 PAT
        scheduledPolls.length = 0;
        startBodies = [];
        globalThis.fetch = async (url, init = {}) => {
          const body = typeof init.body === 'string' && init.body ? JSON.parse(init.body) : undefined;
          if (String(url).startsWith('/plugins/dsh-qwen-connect/status')) {
            return { ok: true, status: 200, json: async () => ({ schema: 2, status: 'signed-out', models: [] }) };
          }
          if (String(url).startsWith('/plugins/dsh-qwen-connect/login/start')) {
            startBodies.push({ url: String(url), body });
            return { ok: true, status: 200, json: async () => ({ ok: true, url: 'https://acme.vpc.qwenwork.cn/device' }) };
          }
          if (String(url).startsWith('/plugins/dsh-qwen-connect/login/status')) {
            lastLoginPollSignal = init.signal ?? null;
            return { ok: true, status: 200, json: async () => ({ phase: 'polling' }) };
          }
          return origFetch13(url, init);
        };
        const hEnt = mountInteractiveCard();
        await flushAll();
        const domainInput = findNodes(hEnt.tree(), (n) => n.props?.['data-enterprise-domain-input'] === 'true')[0];
        domainInput.props.onChange({ target: { value: 'https://acme.vpc.qwenwork.cn' } });
        const patInputBefore = findNodes(hEnt.tree(), (n) => n.props?.['data-pat-input'] === 'true')[0];
        patInputBefore.props.onChange({ target: { value: 'secret-pat-draft' } });
        await flushAll();
        const entBtn = findNodes(hEnt.tree(), (n) => n.props?.['data-action'] === 'enterprise-login')[0];
        entBtn.props.onClick();
        await flushAll();
        check(
          '交互 13e：企业域名登录透传 gatewayOrigin 到 POST /login/start',
          startBodies.length === 1 && startBodies[0].body?.gatewayOrigin === 'https://acme.vpc.qwenwork.cn',
        );
        // 切换至 intl 站点 → 清除轮询定时器、清空未保存 PAT
        const intlTab = findNodes(hEnt.tree(), (n) => n.props?.['data-site-tab'] === 'intl')[0];
        intlTab.props.onClick();
        await flushAll();
        const patAfterSwitch = findNodes(hEnt.tree(), (n) => n.props?.['data-pat-input'] === 'true')[0];
        check(
          '交互 13e：切换站点（cn→intl）中止轮询并清空未保存 PAT 与域名草稿',
          scheduledPolls.every((p) => p.cleared) &&
            (patAfterSwitch?.props?.value ?? '') === '' &&
            findNodes(hEnt.tree(), (n) => n.props?.['data-enterprise-domain-input'] === 'true')[0]?.props?.value === '',
        );
        hEnt.unmount();

        // 13f. PAT 登录清空输入 + 退出登录（两步确认）+ 一键复用本机 App
        const authCalls = [];
        let signedInState = false;
        globalThis.fetch = async (url, init = {}) => {
          const body = typeof init.body === 'string' && init.body ? JSON.parse(init.body) : undefined;
          authCalls.push({ url: String(url), method: init.method ?? 'GET', body });
          if (String(url).startsWith('/plugins/dsh-qwen-connect/status')) {
            return {
              ok: true,
              status: 200,
              json: async () => ({
                schema: 2,
                status: signedInState ? 'signed-in' : 'signed-out',
                nickname: signedInState ? 'PAT用户' : undefined,
                authSource: signedInState ? 'pat' : null,
                models: [],
              }),
            };
          }
          if (String(url).startsWith('/plugins/dsh-qwen-connect/login/pat')) {
            signedInState = true;
            return { ok: true, status: 200, json: async () => ({ ok: true, authSource: 'pat' }) };
          }
          if (String(url).startsWith('/plugins/dsh-qwen-connect/logout')) {
            signedInState = false;
            return { ok: true, status: 200, json: async () => ({ ok: true, desktopReusePaused: true }) };
          }
          if (String(url).startsWith('/plugins/dsh-qwen-connect/login/desktop-reuse')) {
            signedInState = true;
            return { ok: true, status: 200, json: async () => ({ ok: true, authSource: 'desktop-app' }) };
          }
          return origFetch13(url, init);
        };
        const hPat = mountInteractiveCard();
        await flushAll();
        findNodes(hPat.tree(), (n) => n.props?.['data-pat-input'] === 'true')[0].props.onChange({ target: { value: 'pat-token-xyz' } });
        await flushAll();
        findNodes(hPat.tree(), (n) => n.props?.['data-action'] === 'pat-login')[0].props.onClick();
        await flushAll();
        const patPost = authCalls.find((c) => c.url.includes('/login/pat'));
        check(
          '交互 13f：PAT 登录提交 personalToken 并在成功后切换至已登录态',
          patPost?.body?.personalToken === 'pat-token-xyz' &&
            findNodes(hPat.tree(), (n) => n.props?.['data-signed-in-auth-panel'] === 'cn').length === 1,
        );
        // 两步确认退出登录
        findNodes(hPat.tree(), (n) => n.props?.['data-action'] === 'logout-start')[0].props.onClick();
        await flushAll();
        findNodes(hPat.tree(), (n) => n.props?.['data-action'] === 'logout-confirm')[0].props.onClick();
        await flushAll();
        check(
          '交互 13f：退出登录两步确认触发 POST /logout 并回到未登录登录方式选择页',
          authCalls.some((c) => c.url.includes('/logout')) &&
            findNodes(hPat.tree(), (n) => n.props?.['data-login-panel'] === 'cn').length === 1 &&
            (findNodes(hPat.tree(), (n) => n.props?.['data-pat-input'] === 'true')[0]?.props?.value ?? '') === '',
        );
        // 一键复用本机千问办公 App
        findNodes(hPat.tree(), (n) => n.props?.['data-action'] === 'desktop-reuse')[0].props.onClick();
        await flushAll();
        check(
          '交互 13f：点击一键复用触发 POST /login/desktop-reuse',
          authCalls.some((c) => c.url.includes('/login/desktop-reuse')),
        );
        hPat.unmount();

        // 13g. 多身份列表加载与热切换（直连真实 qwenWorkIdentitiesHandler + parseIdentitiesPayload）
        const { qwenWorkIdentitiesHandler: realIdentitiesHandler } = await import(
          pathToFileURL(path.join(PLUGIN_ROOT, 'lib', 'web-status.js')).href
        );
        const { parseIdentitiesPayload: realParseIdentities } = await import(
          pathToFileURL(path.join(PLUGIN_ROOT, 'lib', 'identities.js')).href
        );
        const realIdentitiesResult = realParseIdentities(
          {
            data: {
              c_site_user: { id: 'uid-personal-raw', name: '个人空间', email: 'me@example.com' },
              identities: [
                {
                  target: 'biz',
                  team_id: 'team-42',
                  organization_id: 'org-1',
                  organization_name: 'Acme Corp',
                  name: 'Acme Corp',
                  email: 'biz@example.com',
                  token: 'Bearer eyJsecret.x.y',
                },
              ],
            },
          },
          { accountTarget: 'c' },
        );
        const routeIdentitiesHandler = realIdentitiesHandler({
          siteId: 'cn',
          listIdentities: async () => realIdentitiesResult,
        });
        const idCalls = [];
        let lastIdentitiesResponseBody = '';
        globalThis.fetch = async (url, init = {}) => {
          const body = typeof init.body === 'string' && init.body ? JSON.parse(init.body) : undefined;
          idCalls.push({ url: String(url), method: init.method ?? 'GET', body });
          if (String(url).startsWith('/plugins/dsh-qwen-connect/status')) {
            return { ok: true, status: 200, json: async () => ({ schema: 2, status: 'signed-in', nickname: '多身份用户', authSource: 'device-flow', models: [] }) };
          }
          if (String(url).startsWith('/plugins/dsh-qwen-connect/identities/switch')) {
            return { ok: true, status: 200, json: async () => ({ ok: true, authSource: 'identity-switch' }) };
          }
          if (String(url).startsWith('/plugins/dsh-qwen-connect/identities')) {
            const mockRes = {
              status: 200,
              body: '',
              writeHead(s) { this.status = s; },
              end(b) { this.body = String(b ?? ''); },
              once() {},
              on() {},
              removeListener() {},
            };
            await routeIdentitiesHandler(
              {
                method: 'GET',
                url: '/plugins/dsh-qwen-connect/identities',
                headers: { host: '127.0.0.1' },
                on() {},
                once() {},
                removeListener() {},
              },
              mockRes,
              { principal: { kind: 'owner' } },
            );
            lastIdentitiesResponseBody = mockRes.body;
            const parsed = JSON.parse(mockRes.body);
            return { ok: mockRes.status === 200, status: mockRes.status, json: async () => parsed };
          }
          return origFetch13(url, init);
        };
        const hId = mountInteractiveCard();
        await flushAll();
        findNodes(hId.tree(), (n) => n.props?.['data-action'] === 'load-identities')[0].props.onClick();
        await flushAll();
        const switchBtn = findNodes(hId.tree(), (n) => n.props?.['data-identity-switch'] === 'biz-team-42')[0];
        check(
          '交互 13g：直连真实 identities 路由解包并区分个人「当前」与企业「切换」，且无 raw/JWT 泄露',
          findNodes(hId.tree(), (n) => n.props?.['data-identity-current'] === 'c-0').length === 1 &&
            switchBtn !== undefined &&
            !lastIdentitiesResponseBody.includes('raw') &&
            !lastIdentitiesResponseBody.includes('eyJsecret') &&
            !lastIdentitiesResponseBody.includes('me@example.com'),
        );
        switchBtn.props.onClick();
        await flushAll();
        const switchPost = idCalls.find((c) => c.url.includes('/identities/switch'));
        check(
          '交互 13g：切换企业身份提交 { target: "biz", teamId: "team-42", orgId: "org-1" }',
          switchPost?.body?.target === 'biz' &&
            switchPost?.body?.teamId === 'team-42' &&
            switchPost?.body?.orgId === 'org-1',
        );
        hId.unmount();

        // 13h. 回归 #1（取消按钮发送 DELETE /login/status）与 #3（双站点模型开关队列彻底隔离）
        const cancelCalls = [];
        globalThis.fetch = async (url, init = {}) => {
          cancelCalls.push({ url: String(url), method: init.method ?? 'GET' });
          if (String(url).startsWith('/plugins/dsh-qwen-connect/status')) {
            return { ok: true, status: 200, json: async () => ({ schema: 2, status: 'signed-out', models: [] }) };
          }
          if (String(url).startsWith('/plugins/dsh-qwen-connect/login/start')) {
            return { ok: true, status: 200, json: async () => ({ ok: true, url: 'https://qwenwork.cn/device?code=c1' }) };
          }
          if (String(url).startsWith('/plugins/dsh-qwen-connect/login/status')) {
            return { ok: true, status: 200, json: async () => ({ ok: true, phase: 'idle' }) };
          }
          return origFetch13(url, init);
        };
        const hCancel = mountInteractiveCard();
        await flushAll();
        findNodes(hCancel.tree(), (n) => n.props?.['data-action'] === 'browser-login')[0].props.onClick();
        await flushAll();
        findNodes(hCancel.tree(), (n) => n.props?.['data-action'] === 'cancel-login')[0].props.onClick();
        await flushAll();
        check(
          '交互 13h：点击「取消登录」向后端发送 DELETE /login/status',
          cancelCalls.some((c) => c.method === 'DELETE' && c.url.includes('/plugins/dsh-qwen-connect/login/status')),
        );
        hCancel.unmount();

        // 跨站点并发模型开关：cn 停用 C（挂起）→ 切到 intl → intl 停用 I → 各自写回各自站点
        const settingsPosts = [];
        globalThis.fetch = async (url, init = {}) => {
          const u = String(url);
          if (u === '/plugins/dsh-qwen-connect/status') {
            return {
              ok: true,
              status: 200,
              json: async () => ({
                schema: 2,
                status: 'signed-in',
                nickname: 'CN',
                models: [{ id: 'C', name: '国内模型C', enabled: true }],
              }),
            };
          }
          if (u === '/plugins/dsh-qwen-connect/status?site=intl') {
            return {
              ok: true,
              status: 200,
              json: async () => ({
                schema: 2,
                status: 'signed-in',
                nickname: 'INTL',
                models: [{ id: 'I', name: '国际模型I', enabled: true }],
              }),
            };
          }
          if (u.startsWith('/plugins/dsh-qwen-connect/settings')) {
            const body = JSON.parse(init.body);
            return new Promise((resolve) => {
              settingsPosts.push({ url: u, body, resolve });
            });
          }
          return origFetch13(url, init);
        };
        const hCross = mountInteractiveCard();
        await flushAll();
        const cnSwitch = findNodes(hCross.tree(), (n) => n.type === 'button' && n.props?.role === 'switch')[0];
        cnSwitch.props.onClick();
        await flushAll();
        // 在 cn POST 未完成时切换到 intl，停用国际模型 I
        findNodes(hCross.tree(), (n) => n.props?.['data-site-tab'] === 'intl')[0].props.onClick();
        await flushAll();
        const intlSwitch = findNodes(hCross.tree(), (n) => n.type === 'button' && n.props?.role === 'switch')[0];
        intlSwitch.props.onClick();
        await flushAll();
        check(
          '交互 13h：跨站点模型开关队列隔离（cn 只含 C，intl 只含 I 且打到 ?site=intl）',
          settingsPosts.length === 2 &&
            settingsPosts[0].url === '/plugins/dsh-qwen-connect/settings' &&
            JSON.stringify(settingsPosts[0].body.disabledModels) === JSON.stringify(['C']) &&
            settingsPosts[1].url === '/plugins/dsh-qwen-connect/settings?site=intl' &&
            JSON.stringify(settingsPosts[1].body.disabledModels) === JSON.stringify(['I']),
        );
        for (const p of settingsPosts) {
          p.resolve({
            ok: true,
            status: 200,
            json: async () => ({ persisted: true, disabledModels: p.body.disabledModels }),
          });
        }
        await flushAll();
        hCross.unmount();

        // 13i. 回归：cn PAT 在途时切到 intl 并输入新 PAT，cn 成功后不得清空 intl 输入或污染 intl authBusy
        let resolveCnPat;
        globalThis.fetch = async (url, init = {}) => {
          const u = String(url);
          if (u.startsWith('/plugins/dsh-qwen-connect/status')) {
            return { ok: true, status: 200, json: async () => ({ schema: 2, status: 'signed-out', models: [] }) };
          }
          if (u === '/plugins/dsh-qwen-connect/login/pat') {
            return new Promise((resolve) => {
              resolveCnPat = resolve;
            });
          }
          return origFetch13(url, init);
        };
        const hPatIso = mountInteractiveCard();
        await flushAll();
        findNodes(hPatIso.tree(), (n) => n.props?.['data-pat-input'] === 'true')[0].props.onChange({
          target: { value: 'cn-pat-slow' },
        });
        await flushAll();
        findNodes(hPatIso.tree(), (n) => n.props?.['data-action'] === 'pat-login')[0].props.onClick();
        await flushAll();
        // 切到 intl 并输入新 PAT
        findNodes(hPatIso.tree(), (n) => n.props?.['data-site-tab'] === 'intl')[0].props.onClick();
        await flushAll();
        findNodes(hPatIso.tree(), (n) => n.props?.['data-pat-input'] === 'true')[0].props.onChange({
          target: { value: 'intl-pat-10' },
        });
        await flushAll();
        // 放行 cn PAT 成功
        resolveCnPat({ ok: true, status: 200, json: async () => ({ ok: true, authSource: 'pat' }) });
        await flushAll();
        const intlPatAfter = findNodes(hPatIso.tree(), (n) => n.props?.['data-pat-input'] === 'true')[0];
        check(
          '交互 13i：cn PAT 登录完成后不得清空 intl PAT 输入或污染 intl authBusy',
          intlPatAfter?.props?.value === 'intl-pat-10' && intlPatAfter?.props?.disabled === false,
        );
        hPatIso.unmount();

        // 13j. 回归：轮询遇 phase=idle 立即停表；轮询中提交 PAT 立即中止轮询
        {
          scheduledPolls.length = 0;
          let idlePollCount = 0;
          globalThis.fetch = async (url, init = {}) => {
            const u = String(url);
            if (u.startsWith('/plugins/dsh-qwen-connect/status')) {
              return { ok: true, status: 200, json: async () => ({ schema: 2, status: 'signed-out', models: [] }) };
            }
            if (u.startsWith('/plugins/dsh-qwen-connect/login/start')) {
              return { ok: true, status: 200, json: async () => ({ ok: true, url: 'https://qwenwork.cn/device?code=idle1' }) };
            }
            if (u.startsWith('/plugins/dsh-qwen-connect/login/status')) {
              idlePollCount += 1;
              return { ok: true, status: 200, json: async () => ({ phase: 'idle' }) };
            }
            return origFetch13(url, init);
          };
          const hIdle = mountInteractiveCard();
          await flushAll();
          findNodes(hIdle.tree(), (n) => n.props?.['data-action'] === 'browser-login')[0].props.onClick();
          await flushAll();
          check('交互 13j：发起浏览器登录后排程 1 次轮询', scheduledPolls.length === 1);
          scheduledPolls[0].fn();
          await flushAll();
          check(
            '交互 13j：/login/status 返回 idle 后立即停表且不再排程或报错',
            idlePollCount === 1 &&
              scheduledPolls.length === 1 &&
              findNodes(hIdle.tree(), (n) => n.props?.['data-login-polling'] === 'true').length === 0 &&
              findNodes(hIdle.tree(), (n) => n.props?.['data-login-error'] === 'true').length === 0,
          );
          hIdle.unmount();

          scheduledPolls.length = 0;
          let patAbortedPoll = false;
          globalThis.fetch = async (url, init = {}) => {
            const u = String(url);
            if (u.startsWith('/plugins/dsh-qwen-connect/status')) {
              return { ok: true, status: 200, json: async () => ({ schema: 2, status: 'signed-out', models: [] }) };
            }
            if (u.startsWith('/plugins/dsh-qwen-connect/login/start')) {
              return { ok: true, status: 200, json: async () => ({ ok: true, url: 'https://qwenwork.cn/device?code=pat1' }) };
            }
            if (u.startsWith('/plugins/dsh-qwen-connect/login/pat')) {
              patAbortedPoll = scheduledPolls.length > 0 && scheduledPolls.every((p) => p.cleared);
              return { ok: true, status: 200, json: async () => ({ ok: true, authSource: 'pat' }) };
            }
            return origFetch13(url, init);
          };
          const hPatAbort = mountInteractiveCard();
          await flushAll();
          findNodes(hPatAbort.tree(), (n) => n.props?.['data-action'] === 'browser-login')[0].props.onClick();
          await flushAll();
          findNodes(hPatAbort.tree(), (n) => n.props?.['data-pat-input'] === 'true')[0].props.onChange({
            target: { value: 'pat-during-poll' },
          });
          await flushAll();
          findNodes(hPatAbort.tree(), (n) => n.props?.['data-action'] === 'pat-login')[0].props.onClick();
          await flushAll();
          check(
            '交互 13j：轮询中提交 PAT 立即中止轮询并清除 polling 态',
            patAbortedPoll &&
              scheduledPolls.every((p) => p.cleared) &&
              findNodes(hPatAbort.tree(), (n) => n.props?.['data-login-polling'] === 'true').length === 0,
          );
          hPatAbort.unmount();
        }
        void lastLoginPollSignal;
      } finally {
        globalThis.fetch = origFetch13;
        globalThis.setTimeout = origSetTimeout13;
        globalThis.clearTimeout = origClearTimeout13;
      }
    }
  } finally {
    globalThis.fetch = origFetch;
  }
}

if (failures > 0 || pureFailures > 0) {
  console.error(`\n❌ ${failures + pureFailures} 项检查失败`);
  process.exit(1);
}
console.log('\n✅ client.js 渲染检查全部通过');

