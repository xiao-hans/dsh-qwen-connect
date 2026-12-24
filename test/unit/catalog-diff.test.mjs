// 目录内容指纹与刷新器生命周期。
//
// 关键口径：
//   ① 只有会被卡片 / 选择器消费的字段变化才算「目录变了」；
//   ② 内容不变时 setActiveCatalog 返回 false，且绝不触发 onCatalogChanged；
//   ③ 成功但内容不变也要按 TTL 抑制，避免每轮 getModels 都打上游；
//   ④ dispose 幂等，在途结果不得回写目录。
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { createCatalogRefresher } from '../../lib/model-catalog.js';
import {
  catalogForCard,
  fingerprintOf,
  getActiveCatalog,
  getCatalogMeta,
  resetCatalog,
  resetModelPreferences,
  setActiveCatalog,
} from '../../lib/models.js';

function entry(overrides = {}) {
  return {
    id: 'flash',
    shortName: '标准',
    billingRate: 0.1,
    sortOrder: 0,
    contextWindow: 1_000_000,
    availableContextWindows: [200_000, 1_000_000],
    maxTokens: 32_000,
    supportsImages: true,
    isReasoning: false,
    isDefault: false,
    isRecommended: true,
    isNew: false,
    promotionLabel: '限时优惠',
    ...overrides,
  };
}

function payload(overrides = {}) {
  return {
    qwork: [
      {
        key: 'flash',
        display_name: '标准',
        is_vl: true,
        price_factor: 0.1,
        appSortOrder: 0,
        tags: ['is_recommend'],
        context_config: {
          '1M': { token_count: 1_000_000, is_default: true },
          '200K': { token_count: 200_000 },
        },
        ...overrides,
      },
    ],
  };
}

function fakeSigner() {
  return async () => ({
    signRequest() {
      return { url: 'https://example.invalid/algo/api/v2/model/list', headers: {} };
    },
    dispose() {},
  });
}

function refresherFor(fetchImpl, extra = {}) {
  return createCatalogRefresher({
    getCredential: async () => ({ token: 't' }),
    endpoint: 'https://example.invalid',
    signerFactory: fakeSigner(),
    fetchImpl,
    logger: { info() {}, warn() {} },
    ...extra,
  });
}

test('fingerprintOf：覆盖选择器 / 卡片消费的全部字段，忽略元信息', () => {
  const base = [entry()];
  assert.equal(fingerprintOf(base), fingerprintOf([entry()]));
  assert.equal(
    fingerprintOf(base),
    fingerprintOf([entry({ fetchedAt: '2026-01-01T00:00:00.000Z', stale: true, source: 'upstream' })]),
    '元信息不参与指纹',
  );
  assert.notEqual(fingerprintOf(base), fingerprintOf([entry({ maxTokens: 64_000 })]));
  assert.notEqual(fingerprintOf(base), fingerprintOf([entry({ isRecommended: false })]));
  assert.notEqual(fingerprintOf(base), fingerprintOf([entry({ supportsImages: false })]));
  assert.notEqual(fingerprintOf(base), fingerprintOf([entry({ promotionLabel: null })]));
  assert.equal(
    fingerprintOf([entry({ availableContextWindows: [200_000, 1_000_000] })]),
    fingerprintOf([entry({ availableContextWindows: [1_000_000, 200_000] })]),
    '窗口顺序不影响内容',
  );
});

test('setActiveCatalog：内容不变返回 false，不替换对象也不清空元信息', () => {
  resetCatalog();
  resetModelPreferences();
  const first = [entry()];
  assert.equal(setActiveCatalog(first, { fetchedAt: '2026-01-01T00:00:00.000Z' }), true);
  const before = getCatalogMeta();
  const second = [entry({ fetchedAt: 'ignored' })];
  assert.equal(setActiveCatalog(second, { fetchedAt: '2026-01-02T00:00:00.000Z' }), false);
  assert.equal(getActiveCatalog(), first, '未变化时保留原对象身份');
  const after = getCatalogMeta();
  assert.equal(after.fetchedAt, '2026-01-02T00:00:00.000Z');
  assert.equal(after.count, before.count);
  resetCatalog();
});

test('setActiveCatalog：只改 maxTokens / isRecommended 也算目录变化', () => {
  resetCatalog();
  setActiveCatalog([entry()]);
  assert.equal(setActiveCatalog([entry({ maxTokens: 64_000 })]), true, 'maxTokens 变化必须 applied');
  assert.equal(setActiveCatalog([entry({ maxTokens: 64_000, isRecommended: false })]), true);
  resetCatalog();
});

test('catalogForCard：rate 缺失不生成键，capabilities 全量投影', () => {
  resetCatalog();
  resetModelPreferences();
  const bare = {
    id: 'bare',
    shortName: '裸模型',
    contextWindow: 200_000,
    maxTokens: 32_000,
  };
  setActiveCatalog([bare]);
  const [card] = catalogForCard();
  assert.equal('rate' in card, false, '缺失倍率不能渲染成免费');
  assert.deepEqual(card.capabilities, {
    images: false,
    contextWindow: 200_000,
    maxTokens: 32_000,
    reasoning: false,
  });
  resetCatalog();
});

test('refresher：内容不变时第二次 refresh 不通知，但仍刷新 TTL', async () => {
  resetCatalog();
  let clock = 1_000;
  let fetches = 0;
  let notices = 0;
  const refresher = refresherFor(
    async () => {
      fetches += 1;
      return { ok: true, status: 200, json: async () => payload() };
    },
    {
      now: () => clock,
      ttlMs: 600_000,
      onCatalogChanged: () => {
        notices += 1;
      },
    },
  );
  await refresher.refresh();
  assert.equal(notices, 1);
  assert.equal(refresher.getMeta().nextRefreshInMs, 600_000);
  clock += 600_001;
  await refresher.refresh();
  assert.equal(fetches, 2);
  assert.equal(notices, 1, '内容未变不得通知宿主');
  assert.equal(refresher.getMeta().nextRefreshInMs, 600_000, '未变化也要重新计 TTL');
  resetCatalog();
});

test('refresher.dispose：幂等、停止拉取、在途结果不回写', async () => {
  resetCatalog();
  let fetches = 0;
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  const refresher = refresherFor(async () => {
    fetches += 1;
    await gate;
    return { ok: true, status: 200, json: async () => payload() };
  });
  const pending = refresher.refresh();
  assert.notEqual(refresher.inFlight, null);
  assert.equal(refresher.dispose(), true);
  assert.equal(refresher.dispose(), false, 'dispose 必须幂等');
  assert.equal(refresher.disposed, true);
  assert.equal(refresher.inFlight, null);
  release();
  await pending;
  assert.equal(getCatalogMeta().source, 'fallback', 'disposed 后在途结果不得写入目录');
  assert.equal(refresher.ensureFresh(), false);
  await refresher.refresh();
  assert.equal(fetches, 1, 'disposed 后不再发起新请求');
  resetCatalog();
});

test('setActiveCatalog：isDeepStrictEqual 能捕获新增折扣/原价等扩展字段变更', () => {
  resetCatalog();
  setActiveCatalog([entry({ offPeakDiscount: { factor: 0.5 }, originalBillingRate: 1 })]);
  assert.equal(
    setActiveCatalog([entry({ offPeakDiscount: { factor: 0.5 }, originalBillingRate: 1 })]),
    false,
  );
  assert.equal(
    setActiveCatalog([entry({ offPeakDiscount: { factor: 0.3 }, originalBillingRate: 1 })]),
    true,
    '扩展字段变更必须触发目录更新',
  );
  assert.equal(
    setActiveCatalog([entry({ offPeakDiscount: { factor: 0.3 }, originalBillingRate: 2 })]),
    true,
  );
  resetCatalog();
});
