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

// 四个席位：插件列表卡片 + 设置页一级导航页面 + 导航图标 + 输入框积分读数。
const EXPECTED_SEATS = [
  'settings.plugin.item',
  'settings.section',
  'settings.section.icon',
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
const pressed = /<button[^>]*aria-pressed="true"[^>]*>([\s\S]*?)<\/button>/.exec(filterHtml);
t5Check('用例 8：aria-pressed=true 的按钮是「已停用」', pressed !== null && pressed[1].includes('已停用'));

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

// 用例 15：所有按钮都有 type="button" 与可访问名称。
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
    missingHostIcons.length === 0 && hostNavHtml.includes('data-host-icon="link"'),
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
  if (!hostHtml.includes('data-host-icon="link"')) {
    console.log('  ❌ 宿主有 primitives 时图标没走宿主组件');
    failures++;
  } else {
    console.log('  ✅ 导航图标：宿主有 primitives 时用 IconLinkOutlineMedium 同族组件');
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

// 用例 11：persisted:false → 结构化 NOT_PERSISTED；失败不产生本地状态变更。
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
  expectEqual('用例 11：persisted=false → NOT_PERSISTED', result, {
    ok: false,
    code: 'NOT_PERSISTED',
  });
  check('用例 11：失败结果不带 disabledModels（无乐观写入）', result.disabledModels === undefined);
  check(
    '用例 11：请求体就是完整载荷',
    calls.length === 1 &&
      calls[0].method === 'POST' &&
      calls[0].url === '/plugins/dsh-qwen-connect/settings' &&
      calls[0].body === '{"disabledModels":["pro"]}',
    JSON.stringify(calls),
  );
  check('用例 11：调用后本地状态逐字节未变', JSON.stringify(localState) === snapshot);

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

  const httpError = await T.postPreferences(
    { disabledModels: [] },
    { fetchImpl: async () => ({ ok: false, status: 500, json: async () => ({ error: 'boom' }) }) },
  );
  expectEqual('用例 11：HTTP 失败 → REQUEST_FAILED', httpError, {
    ok: false,
    code: 'REQUEST_FAILED',
    message: 'boom',
  });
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
  ['data-phase="error"', 'role="alert"', 'data-error-bar="error"', 'aria-busy="false"'],
);
phaseRender(
  '用例 14：保存失败错误条可访问',
  {
    initialState: v2Base,
    initialSaveError: '已生效，但未能写入磁盘（重启后可能丢失）',
  },
  ['data-error-bar="save"', 'role="alert"', 'aria-live="assertive"'],
);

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

if (failures > 0 || pureFailures > 0) {
  console.error(`\n❌ ${failures + pureFailures} 项检查失败`);
  process.exit(1);
}
console.log('\n✅ client.js 渲染检查全部通过');

