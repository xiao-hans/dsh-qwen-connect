import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createStatusCache } from '../../lib/status-cache.js';

function clock(start = 1_000) {
  let value = start;
  return {
    now: () => value,
    advance: (ms) => {
      value += ms;
    },
  };
}

test('15s TTL：窗口内多次 get 只加载一次，过期后重载', async () => {
  const c = clock();
  const cache = createStatusCache({ ttlMs: 15_000, now: c.now });
  let loads = 0;
  const load = async () => {
    loads += 1;
    return { loads };
  };

  for (let i = 0; i < 5; i += 1) {
    const result = await cache.get('account', load);
    assert.equal(result.value.loads, 1);
    assert.equal(result.stale, false);
  }
  assert.equal(loads, 1, '15s 内 5 次 GET 只能加载 1 次');

  c.advance(15_001);
  const sixth = await cache.get('account', load);
  assert.equal(loads, 2, '第 6 次必须重载');
  assert.equal(sixth.value.loads, 2);
});

test('invalidate 后下一次 get 必重载', async () => {
  const cache = createStatusCache({ now: () => 1_000 });
  let loads = 0;
  const load = async () => ({ n: (loads += 1) });

  await cache.get('account', load);
  await cache.get('account', load);
  assert.equal(loads, 1);

  const invalidated = cache.invalidate('account', 'test');
  assert.equal(invalidated.key, 'account');
  assert.equal(invalidated.reason, 'test');

  const after = await cache.get('account', load);
  assert.equal(loads, 2);
  assert.equal(after.value.n, 2);
});

test('in-flight 期间 invalidate：旧请求结果不得写回缓存', async () => {
  const cache = createStatusCache({ now: () => 1_000 });
  let loads = 0;
  let releaseOld;
  const oldLoad = () => {
    loads += 1;
    return new Promise((resolve) => {
      releaseOld = () => resolve({ generation: 'old' });
    });
  };

  const first = cache.get('account', oldLoad);
  assert.equal(loads, 1);
  cache.invalidate('account', 'while-in-flight');
  releaseOld();
  const oldResult = await first;
  assert.equal(oldResult.value.generation, 'old');
  assert.equal(oldResult.superseded, true, '旧 generation 的结果要标记为被取代');

  let newLoads = 0;
  const fresh = await cache.get('account', async () => {
    newLoads += 1;
    return { generation: 'new' };
  });
  assert.equal(newLoads, 1, '旧结果不得让缓存命中，必须重新加载');
  assert.equal(fresh.value.generation, 'new');

  const cached = await cache.get('account', async () => {
    throw new Error('不应再加载');
  });
  assert.equal(cached.value.generation, 'new');
});

test('in-flight 期间 invalidate 且新加载先完成：旧结果晚到也不得覆盖缓存', async () => {
  const cache = createStatusCache({ now: () => 1_000 });
  let releaseOld;
  const old = cache.get(
    'account',
    () =>
      new Promise((resolve) => {
        releaseOld = () => resolve({ generation: 'old' });
      }),
  );

  cache.invalidate('account', 'race');
  const fresh = await cache.get('account', async () => ({ generation: 'new' }));
  assert.equal(fresh.value.generation, 'new');

  releaseOld();
  const oldResult = await old;
  assert.equal(oldResult.superseded, true);

  const cached = await cache.get('account', async () => {
    throw new Error('不应加载旧结果');
  });
  assert.equal(cached.value.generation, 'new', '旧结果不得覆盖新缓存');
});

test('singleflight：并发 get 共用同一次加载', async () => {
  const cache = createStatusCache({ now: () => 1_000 });
  let loads = 0;
  let release;
  const load = () => {
    loads += 1;
    return new Promise((resolve) => {
      release = () => resolve('value');
    });
  };

  const pending = Array.from({ length: 8 }, () => cache.get('account', load));
  assert.equal(loads, 1, '并发请求只允许一个真实加载');
  release();
  const results = await Promise.all(pending);
  assert.equal(loads, 1);
  assert.ok(results.every((result) => result.value === 'value'));
  assert.equal(cache.stats().inflightJoins, 7);
});

test('上游失败有旧值：staleOnErrorMs 内返回 stale，超期后抛出', async () => {
  const c = clock(1_000);
  const cache = createStatusCache({ ttlMs: 15_000, staleOnErrorMs: 60_000, now: c.now });

  await cache.get('account', async () => ({ remaining: 10 }));
  c.advance(15_001);
  const stale = await cache.get('account', async () => {
    throw Object.assign(new Error('upstream down'), { code: 'API_ERROR' });
  });
  assert.equal(stale.value.remaining, 10);
  assert.equal(stale.stale, true);
  assert.equal(stale.error.code, 'API_ERROR');

  c.advance(60_000);
  await assert.rejects(
    cache.get('account', async () => {
      throw Object.assign(new Error('still down'), { code: 'API_ERROR' });
    }),
    /still down/,
  );
});

test('两个缓存实例物理隔离、互不命中', async () => {
  const a = createStatusCache({ now: () => 1_000 });
  const b = createStatusCache({ now: () => 1_000 });
  let aLoads = 0;
  let bLoads = 0;

  await a.get('account', async () => {
    aLoads += 1;
    return 'a';
  });
  const fromB = await b.get('account', async () => {
    bLoads += 1;
    return 'b';
  });

  assert.equal(aLoads, 1);
  assert.equal(bLoads, 1);
  assert.equal(fromB.value, 'b');
  assert.equal(a.stats().size, 1);
  assert.equal(b.stats().size, 1);
});

test('QWEN_CONNECT_STATUS_CACHE=0 回滚开关：每次 get 直接加载', async () => {
  const previous = process.env.QWEN_CONNECT_STATUS_CACHE;
  process.env.QWEN_CONNECT_STATUS_CACHE = '0';
  try {
    const cache = createStatusCache({ now: () => 1_000 });
    let loads = 0;
    const load = async () => {
      loads += 1;
      return loads;
    };
    await cache.get('account', load);
    await cache.get('account', load);
    assert.equal(loads, 2);
    assert.equal(cache.stats().enabled, false);
    assert.equal(cache.stats().size, 0);
  } finally {
    if (previous === undefined) delete process.env.QWEN_CONNECT_STATUS_CACHE;
    else process.env.QWEN_CONNECT_STATUS_CACHE = previous;
  }
});
