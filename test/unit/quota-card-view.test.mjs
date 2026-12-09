/**
 * 额度三分支（分片 D）：渲染层的分支选择与文案。
 *
 * `lib/client.js` 是浏览器侧的 `window.__ModuleLoader__.load({ factory })`
 * 包装，不是 ESM。这里造一个最小的 loader 桩把它加载进来，再从
 * `__test` 钩子取纯函数来测——不需要 react，也不需要 DOM。
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';

/** 够用的 react 桩：factory 在加载期不渲染，只会取到这些成员。 */
function fakeReactRequire(id) {
  const noop = () => undefined;
  const hooks = {
    useState: (initial) => [typeof initial === 'function' ? initial() : initial, noop],
    useEffect: noop,
    useMemo: (fn) => fn(),
    useCallback: (fn) => fn,
    useRef: () => ({ current: null }),
    useReducer: (_reducer, initial) => [initial, noop],
    createContext: (value) => ({ Provider: noop, Consumer: noop, _currentValue: value }),
    createElement: noop,
    Fragment: Symbol('Fragment'),
    memo: (c) => c,
    forwardRef: (c) => c,
    Component: class {},
    jsx: noop,
    jsxs: noop,
  };
  if (id === 'react' || id === 'react/jsx-runtime') return hooks;
  throw new Error(`unexpected require: ${id}`);
}

let captured;
globalThis.window = {
  __ModuleLoader__: {
    load(config) {
      captured = config;
    },
  },
};
await import('../../lib/client.js');
assert.ok(captured, 'client.js 必须通过 window.__ModuleLoader__.load 注册');

const clientModule = captured.factory(fakeReactRequire);
const { quotaCardView, defaultTranslate } = clientModule.__test;

const t = defaultTranslate;

const CREDITS_ONLY = [{ key: 'credits', label: '积分', remain: 2100, unit: 'credits' }];

test('分支一 window：上游给了真实 total → 进度窗（不画池子）', () => {
  const view = quotaCardView(
    { status: 'signed-in', remaining: 750, entitlements: [{ key: 'credits', remain: 750, size: 1000 }] },
    t,
  );
  assert.equal(view.branch, 'window');
  assert.equal(view.size, 1000);
  assert.equal(view.baselineBased, false);
  assert.equal(view.usedPercent, undefined);
  assert.equal(view.poolText, '');
  assert.equal(view.runsOutText, '');
});

test('分支二 balance：total 为 null → 余额 + 池子 + 下一批到期', () => {
  const view = quotaCardView(
    {
      status: 'signed-in',
      remaining: 2100,
      entitlements: CREDITS_ONLY,
      creditBaseline: 2100,
      pools: [
        { kind: 'daily', remaining: 118.5 },
        { kind: 'long-term', remaining: 2000 },
      ],
      runsOutAt: '2026-12-11T00:00:00.000Z',
      runsOut: 127,
    },
    t,
  );
  assert.equal(view.branch, 'balance');
  assert.equal(view.baselineBased, true, '分母是观测峰值，必须标记为基准');
  assert.equal(view.poolText, '池子：每日 118.5 · 长期 2,000');
  assert.equal(view.runsOutText, '下一批 2026-12-11 到期 127');
  assert.equal(view.usedPercent, undefined, '非用尽分支不许出现 used:100');
});

test('池子与到期数值全部来自负载（不是常量）', () => {
  const view = quotaCardView(
    {
      remaining: 4.25,
      entitlements: [{ key: 'credits', remain: 4.25 }],
      pools: [{ kind: 'monthly', remaining: 3.75 }],
      runsOutAt: '2027-01-02T00:00:00.000Z',
      runsOut: 0.5,
    },
    t,
  );
  assert.equal(view.poolText, '池子：每月 3.8');
  assert.equal(view.runsOutText, '下一批 2027-01-02 到期 0.5');
});

test('有池子但不知道哪批先到期 → 说「未知」，不说「永不到期」', () => {
  const view = quotaCardView(
    { remaining: 12, entitlements: [{ key: 'credits', remain: 12 }], pools: [{ kind: 'daily', remaining: 12 }] },
    t,
  );
  assert.equal(view.runsOutText, '下一批到期：未知');
});

test('完全没有钱包数据时不出到期这一行', () => {
  const view = quotaCardView({ remaining: 2100, entitlements: CREDITS_ONLY }, t);
  assert.equal(view.branch, 'balance');
  assert.equal(view.poolText, '');
  assert.equal(view.runsOutText, '');
});

test('分支三 exhausted：exceeded → used:100（只在渲染层）', () => {
  const view = quotaCardView(
    {
      status: 'signed-in',
      remaining: 2100,
      exceeded: true,
      entitlements: CREDITS_ONLY,
    },
    t,
  );
  assert.equal(view.branch, 'exhausted');
  assert.equal(view.usedPercent, 100);
  assert.equal(t('usedPercent', { percent: '100.0' }), '已用 100.0');
  assert.equal(t('creditsExhausted'), '积分已用尽');
});

test('分支三 exhausted：余额 <= 0 也算用尽', () => {
  const view = quotaCardView({ remaining: 0, entitlements: [{ key: 'credits', remain: 0 }] }, t);
  assert.equal(view.branch, 'exhausted');
  assert.equal(view.usedPercent, 100);
});

test('exceeded 但没有余额数字时仍然进入 used:100 分支', () => {
  const view = quotaCardView({ status: 'signed-in', exceeded: true, entitlements: [] }, t);
  assert.equal(view.branch, 'exhausted');
  assert.equal(view.remain, undefined);
});

test('没有额度数据时整块不渲染（不编造 0）', () => {
  for (const state of [null, undefined, {}, { entitlements: [] }, { entitlements: [null] }]) {
    const view = quotaCardView(state, t);
    assert.equal(view.branch, 'none');
    assert.equal(view.remain, undefined);
  }
});

test('畸形池子条目被丢弃而不是画成 NaN', () => {
  const view = quotaCardView(
    {
      remaining: 10,
      entitlements: [{ key: 'credits', remain: 10 }],
      pools: [{ kind: 'daily' }, { remaining: 9 }, { kind: 'monthly', remaining: 'NaN' }, null, { kind: '', remaining: 1 }],
    },
    t,
  );
  assert.equal(view.branch, 'balance');
  assert.equal(view.poolText, '', '没有一条形状正确，就不出池子行');
});

test('size 为 0 或缺失时不画分母，且不会被当成真实总量', () => {
  const view = quotaCardView({ remaining: 5, entitlements: [{ key: 'credits', remain: 5, size: 0 }] }, t);
  assert.equal(view.branch, 'balance');
  assert.equal(view.baselineBased, true);
  assert.equal(view.size, undefined);
});