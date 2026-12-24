/**
 * lib/pacing.js 单元测试：按模型分桶节流、别名归并、429 冷却隔离、Retry-After 缓冲与 AbortSignal 中断。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { createRequestPacer, DEFAULT_COOLDOWN_BUFFER_MS, DEFAULT_WAIT_SLICE_MS } from '../../lib/pacing.js';

function createClock(start = 10_000) {
  let current = start;
  const sleeps = [];
  return {
    now: () => current,
    advance: (ms) => {
      current += ms;
    },
    sleep: async (ms) => {
      sleeps.push(ms);
      current += ms;
    },
    sleeps,
  };
}

test('按模型分桶与 minIntervalMs 节流（不同模型互不阻塞）', async () => {
  const clock = createClock(0);
  const pacer = createRequestPacer({
    minIntervalMs: 1000,
    now: clock.now,
    sleep: clock.sleep,
  });

  // 首次在 now=0 时应立即放行（不得被 0+minIntervalMs 误伤）
  const firstPro = await pacer.wait('pro');
  assert.equal(firstPro.bucket, 'pro');
  assert.equal(firstPro.waitedMs, 0);

  // 同桶紧接着再请求 → 必须等满 1000ms（按 500ms 切片）
  const secondPro = await pacer.wait('pro');
  assert.equal(secondPro.waitedMs, 1000);
  assert.deepEqual(clock.sleeps, [DEFAULT_WAIT_SLICE_MS, DEFAULT_WAIT_SLICE_MS]);

  // 不同模型 flash 不受 pro 影响，立即放行
  const firstFlash = await pacer.wait('flash');
  assert.equal(firstFlash.bucket, 'flash');
  assert.equal(firstFlash.waitedMs, 0);
});

test('targetAliases 归并别名到同一配额桶，targetIntervalsMs 支持按桶配置含 0', async () => {
  const clock = createClock(1000);
  const pacer = createRequestPacer({
    minIntervalMs: 1000,
    targetAliases: {
      'qwen3.8-flash': 'flash',
      'qwen-pro': 'pro',
    },
    targetIntervalsMs: {
      flash: 300,
      pro: 0,
    },
    now: clock.now,
    sleep: clock.sleep,
  });

  await pacer.wait('qwen3.8-flash');
  const second = await pacer.wait('flash');
  assert.equal(second.bucket, 'flash');
  assert.equal(second.waitedMs, 300);

  // pro 显式配为 0ms，不被 minIntervalMs=1000 覆盖
  await pacer.wait('qwen-pro');
  const proAgain = await pacer.wait('pro');
  assert.equal(proAgain.bucket, 'pro');
  assert.equal(proAgain.waitedMs, 0);
});

test('429 冷却仅阻塞受限桶，绝不拖累其他模型；Retry-After 带缓冲且取更晚时刻', async () => {
  const clock = createClock(5000);
  const pacer = createRequestPacer({
    minIntervalMs: 200,
    cooldownBufferMs: 500,
    now: clock.now,
    sleep: clock.sleep,
  });

  // pro 收到 Retry-After = 1200ms → blockedUntil = 5000 + 1200 + 500 = 6700
  const rec1 = pacer.recordRateLimit('pro', 1200);
  assert.equal(rec1.blockedUntil, 6700);

  // 较短的新冷却不能把已有 blockedUntil 往回拉
  const rec2 = pacer.recordRateLimit('pro', 100);
  assert.equal(rec2.blockedUntil, 6700);

  // flash 收到无 Retry-After 的 429 → Math.max(intervalMs=200, buffer=500) = 500ms
  const recFlash = pacer.recordRateLimit('flash', null);
  assert.equal(recFlash.delayMs, DEFAULT_COOLDOWN_BUFFER_MS);
  assert.equal(recFlash.blockedUntil, 5500);

  // 未受限的 max 模型立即放行
  const maxRes = await pacer.wait('max');
  assert.equal(maxRes.waitedMs, 0);

  // flash 只等 500ms，pro 等满剩余冷却（6700 - 5500 = 1200ms）
  const flashRes = await pacer.wait('flash');
  assert.equal(flashRes.waitedMs, 500);
  const proRes = await pacer.wait('pro');
  assert.equal(proRes.waitedMs, 1200);
});

test('AbortSignal 已中止或等待中途取消时立即抛 AbortError，不空等剩余窗口', async () => {
  const pacer = createRequestPacer({ minIntervalMs: 5000 });
  const preAborted = new AbortController();
  preAborted.abort('already gone');
  await assert.rejects(() => pacer.wait('pro', preAborted.signal), { name: 'AbortError' });

  pacer.recordRateLimit('pro', 5000);
  const ac = new AbortController();
  const started = Date.now();
  setTimeout(() => ac.abort('client closed'), 30);
  await assert.rejects(() => pacer.wait('pro', ac.signal), { name: 'AbortError' });
  const elapsed = Date.now() - started;
  assert.ok(elapsed < 400, `应在中止后立刻退出，实测 ${elapsed}ms`);
});

test('并发请求唤醒后重新校验闸门，避免同一时刻并发突刺', async () => {
  const clock = createClock(1000);
  const pacer = createRequestPacer({
    minIntervalMs: 600,
    now: clock.now,
    sleep: async (ms) => {
      // 模拟真实调度器：让出微任务队列后再推进时钟
      await Promise.resolve();
      clock.advance(ms);
    },
  });

  await pacer.wait('pro'); // t = 1000
  const [a, b] = await Promise.all([pacer.wait('pro'), pacer.wait('pro')]);
  const snap = pacer.snapshot();
  assert.ok(a.waitedMs >= 600);
  assert.ok(b.waitedMs >= 1200 || snap.pro.lastStartAt >= 2200);
});

test('snapshot 与 reset 行为正确', async () => {
  const clock = createClock(2000);
  const pacer = createRequestPacer({ minIntervalMs: 100, now: clock.now, sleep: clock.sleep });

  await pacer.wait('pro');
  pacer.recordRateLimit('flash', 800);
  const snap = pacer.snapshot();
  assert.equal(snap.pro.lastStartAt, 2000);
  assert.equal(snap.flash.blockedRemainingMs, 800 + DEFAULT_COOLDOWN_BUFFER_MS);

  pacer.reset('pro');
  assert.equal(pacer.snapshot().pro, undefined);
  assert.ok(pacer.snapshot().flash !== undefined);

  pacer.reset();
  assert.deepEqual(pacer.snapshot(), {});
});
