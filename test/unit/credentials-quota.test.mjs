/**
 * 接缝层的额度归一化（分片 C）。
 *
 * `fetchQuota` 的返回值形状由 `quotaFromOverview` 决定，所以这里直接测纯函数：
 * 不触发任何网络请求，也不依赖真实凭据。
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { quotaFromOverview, fetchQuota } from '../../lib/credentials-seam.js';

test('quotaFromOverview 保留 account-context 的 null，不补 0', () => {
  const q = quotaFromOverview({ quota: { remaining: 2100, total: null, used: null } });
  assert.equal(q.remaining, 2100);
  assert.equal(q.total, null);
  assert.equal(q.used, null);
  // 没有钱包时三个字段都是 null（不是 0、不是空数组）
  assert.equal(q.pools, null);
  assert.equal(q.runsOutAt, null);
  assert.equal(q.runsOut, null);
});

test('quotaFromOverview 透传钱包字段', () => {
  const q = quotaFromOverview({
    quota: { remaining: 2100, total: null, used: null },
    wallets: {
      balance: 2118.5,
      pools: [
        { kind: 'daily', remaining: 118.5, validTo: '2026-12-11T00:00:00Z' },
        { kind: 'long-term', remaining: 2000, validTo: null },
      ],
      runsOutAt: '2026-12-11T00:00:00.000Z',
      runsOut: 127,
    },
  });
  assert.deepEqual(q.pools, [
    { kind: 'daily', remaining: 118.5 },
    { kind: 'long-term', remaining: 2000 },
  ]);
  assert.equal(q.runsOutAt, '2026-12-11T00:00:00.000Z');
  assert.equal(q.runsOut, 127);
});

test('quotaFromOverview 丢弃畸形池子而不是编造数值', () => {
  const q = quotaFromOverview({
    quota: { remaining: 10 },
    wallets: { pools: [{ kind: 'daily' }, { remaining: 3 }, { kind: 'monthly', remaining: '5' }, null] },
  });
  assert.equal(q.pools, null);
});

test('quotaFromOverview 只接受有限数值的 runsOut', () => {
  const q = quotaFromOverview({ quota: {}, wallets: { runsOut: Number.POSITIVE_INFINITY } });
  assert.equal(q.runsOut, null);
  const q2 = quotaFromOverview({ quota: {}, wallets: { runsOut: 0 } });
  assert.equal(q2.runsOut, 0, '真实的 0 要保留');
});

test('quotaFromOverview 的 exceeded 来自 usage 或 quota，缺失即 null', () => {
  assert.equal(quotaFromOverview({ quota: {}, usage: { isQuotaExceeded: true } }).exceeded, true);
  assert.equal(quotaFromOverview({ quota: { exceeded: true } }).exceeded, true);
  assert.equal(quotaFromOverview({ quota: { exceeded: false } }).exceeded, false);
  assert.equal(quotaFromOverview({ quota: {} }).exceeded, null);
});

test('quotaFromOverview 容忍空输入', () => {
  for (const input of [undefined, null, {}, { quota: null }]) {
    const q = quotaFromOverview(input);
    assert.equal(q.remaining, null);
    assert.equal(q.total, null);
    assert.equal(q.used, null);
    assert.equal(q.pools, null);
  }
});

test('fetchQuota 仍是导出的函数（形状由 quotaFromOverview 决定）', () => {
  assert.equal(typeof fetchQuota, 'function');
});