// test/unit/model-catalog.test.mjs
//
// 动态模型目录的口径锁定。
// 背景：/api/v2/model/list 实测可取（mode='auth'，HTTP 200），静态表会过期
// （上游已用 qwen4-max 取代 qwen3.8-max-preview）。
// 关键原则：
//   ① 上游没给的数字不编造（price_factor 缺失 ≠ 免费）；
//   ② 拉取失败不清空目录、不抛给宿主；
//   ③ 空目录一律拒绝写入，provider 不能变空。
import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  CATALOG_PATH,
  SCENE_PRIORITY,
  pickSceneModels,
  readContextConfig,
  normalizeUpstreamModel,
  normalizeCatalog,
  fetchModelCatalog,
  createCatalogRefresher,
} from '../../lib/model-catalog.js';
import {
  FALLBACK_QWENWORK_MODELS,
  MAX_INPUT_TOKENS,
  MAX_OUTPUT_TOKENS,
  getActiveCatalog,
  getCatalogMeta,
  setActiveCatalog,
  markCatalogStale,
  resetCatalog,
  findModelInfo,
  normalizeModelKey,
  catalogForCard,
  displayName,
} from '../../lib/models.js';

/** 代表性的模型目录响应形状夹具。 */
const REAL_PAYLOAD = {
  chat: [],
  developer: [],
  assistant: [],
  qwork: [
    {
      key: 'flash',
      display_name: '标准',
      is_vl: true,
      is_reasoning: false,
      enable: true,
      is_default: false,
      price_factor: 0.1,
      appSortOrder: 0,
      context_config: {
        '1M': { token_count: 1000000, is_default: true },
        '200K': { token_count: 200000 },
        '400K': { token_count: 400000 },
      },
    },
    {
      key: 'pro',
      display_name: '高级',
      is_vl: true,
      is_reasoning: false,
      enable: true,
      is_default: true,
      price_factor: 1,
      appSortOrder: 1,
      context_config: { '1M': { is_default: true, token_count: 1000000 } },
    },
    {
      key: 'qwen4-max',
      display_name: 'Qwen4-Max',
      is_vl: true,
      is_reasoning: true,
      enable: true,
      is_new: true,
      price_factor: 0.4,
      appSortOrder: 3,
      context_config: { '1M': { is_default: true, token_count: 1000000 } },
      promotion: { active: true, badge: { en: '80% Off Now', zh: '限时2折' } },
    },
  ],
  experts: [],
};

test('pickSceneModels：qwork 优先，空场景跳过', () => {
  assert.equal(SCENE_PRIORITY[0], 'qwork');
  assert.equal(pickSceneModels(REAL_PAYLOAD).length, 3);
  assert.equal(pickSceneModels({ qwork: [], assistant: [{ key: 'x' }] })[0].key, 'x');
  assert.deepEqual(pickSceneModels(null), []);
  assert.deepEqual(pickSceneModels({ qwork: [] }), []);
});

test('readContextConfig：默认档与全部档位分开取，升序排列', () => {
  const { defaultWindow, windows } = readContextConfig(REAL_PAYLOAD.qwork[0].context_config);
  assert.equal(defaultWindow, 1000000);
  assert.deepEqual(windows, [200000, 400000, 1000000]);
  assert.deepEqual(readContextConfig(null), { defaultWindow: undefined, windows: [] });
});

test('normalizeUpstreamModel：真实条目逐字段映射', () => {
  const info = normalizeUpstreamModel(REAL_PAYLOAD.qwork[2]);
  assert.equal(info.id, 'qwen4-max');
  assert.equal(info.shortName, 'Qwen4-Max');
  assert.equal(info.billingRate, 0.4);
  assert.equal(info.supportsImages, true);
  assert.equal(info.isReasoning, true);
  assert.equal(info.contextWindow, 1000000);
  assert.equal(info.maxTokens, MAX_OUTPUT_TOKENS);
  assert.equal(info.isNew, true);
  assert.equal(info.promotionLabel, '限时2折');
});

test('normalizeUpstreamModel：price_factor 缺失时不填 0（0 会被渲染成「免费」）', () => {
  const info = normalizeUpstreamModel({ key: 'm', display_name: 'M' });
  assert.equal('billingRate' in info, false, '缺失必须保持缺失，不能编造倍率');
  assert.equal(displayName(info), 'M');
});

test('normalizeUpstreamModel：price_factor 为 0 才是真免费', () => {
  const info = normalizeUpstreamModel({ key: 'm', display_name: 'M', price_factor: 0 });
  assert.equal(info.billingRate, 0);
  assert.match(displayName(info), /免费/);
});

// ---------------------------------------------------------------------------
// 逐模型输出上限（上游 catalog 下发时采信，缺失回退 32000）
// 实测 payload（2026-11-18）不携带输出字段，因此采信路径用合成条目验证；
// 回退路径就是上面真实条目的 `maxTokens === MAX_OUTPUT_TOKENS` 断言。
// ---------------------------------------------------------------------------

test('normalizeUpstreamModel：max_output_tokens 下发时直接采信', () => {
  const info = normalizeUpstreamModel({ key: 'm', max_output_tokens: 131072 });
  assert.equal(info.maxTokens, 131072);
});

test('normalizeUpstreamModel：别名 maxOutputTokens 同样采信，优先级低于 max_output_tokens', () => {
  assert.equal(normalizeUpstreamModel({ key: 'm', maxOutputTokens: 65536 }).maxTokens, 65536);
  assert.equal(
    normalizeUpstreamModel({ key: 'm', max_output_tokens: 131072, maxOutputTokens: 65536 }).maxTokens,
    131072,
  );
});

test('normalizeUpstreamModel：非法上限（0/负数/非有限/字符串）回退 32000，不抛', () => {
  for (const bad of [0, -1, Number.POSITIVE_INFINITY, Number.NaN, '131072', null]) {
    const info = normalizeUpstreamModel({ key: 'm', max_output_tokens: bad });
    assert.equal(info.maxTokens, MAX_OUTPUT_TOKENS, `值 ${String(bad)} 必须回退兜底`);
  }
});

test('normalizeUpstreamModel：无 context_config 才退回实测保守值', () => {
  const info = normalizeUpstreamModel({ key: 'm' });
  assert.equal(info.contextWindow, MAX_INPUT_TOKENS);
  assert.deepEqual(info.availableContextWindows, [MAX_INPUT_TOKENS]);
});

test('normalizeUpstreamModel：缺 key 或 enable:false 的条目被丢弃', () => {
  assert.equal(normalizeUpstreamModel({ display_name: 'no key' }), null);
  assert.equal(normalizeUpstreamModel({ key: 'off', enable: false }), null);
  assert.equal(normalizeUpstreamModel(null), null);
});

test('normalizeUpstreamModel：appSortOrder 为 0 是合法首位，不当缺失', () => {
  assert.equal(normalizeUpstreamModel({ key: 'm', appSortOrder: 0 }).sortOrder, 0);
});

test('normalizeUpstreamModel：tags 含 is_recommend 才标推荐', () => {
  assert.equal(normalizeUpstreamModel({ key: 'm', tags: ['is_recommend'] }).isRecommended, true);
  assert.equal('isRecommended' in normalizeUpstreamModel({ key: 'm', tags: null }), false);
});

test('normalizeCatalog：按上游排序键排列，默认模型不强行置顶', () => {
  const entries = normalizeCatalog(REAL_PAYLOAD);
  assert.deepEqual(entries.map((m) => m.id), ['flash', 'pro', 'qwen4-max']);
});

test('setActiveCatalog：空数组一律拒绝，provider 不能被清空', () => {
  resetCatalog();
  assert.equal(setActiveCatalog([]), false);
  assert.equal(getActiveCatalog(), FALLBACK_QWENWORK_MODELS);
  assert.equal(getCatalogMeta().source, 'fallback');
});

test('setActiveCatalog：写入后消费点同步看到上游模型', () => {
  resetCatalog();
  const entries = normalizeCatalog(REAL_PAYLOAD);
  assert.equal(setActiveCatalog(entries), true);
  const meta = getCatalogMeta();
  assert.equal(meta.source, 'upstream');
  assert.equal(meta.count, 3);
  assert.equal(typeof meta.fetchedAt, 'string');
  // 上游新模型必须能路由（静态表里没有它）
  assert.equal(normalizeModelKey('qwen4-max'), 'qwen4-max');
  assert.equal(findModelInfo('qwen4-max').billingRate, 0.4);
  // 卡片也同步
  assert.deepEqual(catalogForCard().map((m) => m.id), ['flash', 'pro', 'qwen4-max']);
  assert.equal(catalogForCard()[2].promotionLabel, '限时2折');
  resetCatalog();
});

test('markCatalogStale：只标脏，不清空上一次成功的真实目录', () => {
  resetCatalog();
  setActiveCatalog(normalizeCatalog(REAL_PAYLOAD));
  markCatalogStale(new Error('model/list HTTP 503'));
  const meta = getCatalogMeta();
  assert.equal(meta.stale, true);
  assert.equal(meta.error, 'model/list HTTP 503');
  assert.equal(meta.count, 3, '失败不得把目录清空');
  assert.equal(findModelInfo('qwen4-max').id, 'qwen4-max');
  resetCatalog();
});

test('resetCatalog：回到静态兜底', () => {
  setActiveCatalog(normalizeCatalog(REAL_PAYLOAD));
  resetCatalog();
  assert.equal(getCatalogMeta().source, 'fallback');
  assert.equal(getActiveCatalog(), FALLBACK_QWENWORK_MODELS);
});

/** 造一个只记录调用参数的签名会话替身。 */
function fakeSigner(calls) {
  return async () => ({
    signRequest(args) {
      calls.push(args);
      return { url: 'https://example.invalid/algo/api/v2/model/list', headers: { 'X-Test': '1' } };
    },
    dispose() {
      calls.push({ disposed: true });
    },
  });
}

test('fetchModelCatalog：走 GET + mode=auth，并在 finally 释放会话', async () => {
  const calls = [];
  const entries = await fetchModelCatalog({
    getCredential: async () => ({ token: 't' }),
    endpoint: 'https://example.invalid',
    signerFactory: fakeSigner(calls),
    fetchImpl: async (_url, init) => {
      assert.equal(init.method, 'GET');
      assert.equal(init.headers['X-Test'], '1');
      return { ok: true, status: 200, json: async () => REAL_PAYLOAD };
    },
  });
  assert.equal(entries.length, 3);
  assert.equal(calls[0].path, CATALOG_PATH);
  assert.equal(calls[0].method, 'GET');
  assert.equal(calls[0].mode, 'auth');
  assert.equal(calls.at(-1).disposed, true);
});

test('fetchModelCatalog：非 2xx 抛错，且仍释放会话', async () => {
  const calls = [];
  await assert.rejects(
    fetchModelCatalog({
      getCredential: async () => ({ token: 't' }),
      endpoint: 'https://example.invalid',
      signerFactory: fakeSigner(calls),
      fetchImpl: async () => ({ ok: false, status: 403, json: async () => ({}) }),
    }),
    (e) => /model\/list HTTP 403/.test(e.message)
      // 403 归入 auth 分类；响应体没有 verify 文案时不冒进要求重登
      && e.kind === 'auth'
      && e.hint === null,
  );
  assert.equal(calls.at(-1).disposed, true);
});

test('fetchModelCatalog：200 但无可用模型也抛错（不写入空目录）', async () => {
  await assert.rejects(
    fetchModelCatalog({
      getCredential: async () => ({ token: 't' }),
      endpoint: 'https://example.invalid',
      signerFactory: fakeSigner([]),
      fetchImpl: async () => ({ ok: true, status: 200, json: async () => ({ qwork: [] }) }),
    }),
    /no usable model/,
  );
});

test('createCatalogRefresher：成功后写入目录并按 TTL 抑制重复拉取', async () => {
  resetCatalog();
  let clock = 1000;
  let fetches = 0;
  const refresher = createCatalogRefresher({
    getCredential: async () => ({ token: 't' }),
    endpoint: 'https://example.invalid',
    signerFactory: fakeSigner([]),
    fetchImpl: async () => {
      fetches += 1;
      return { ok: true, status: 200, json: async () => REAL_PAYLOAD };
    },
    ttlMs: 600000,
    now: () => clock,
  });
  await refresher.refresh();
  assert.equal(fetches, 1);
  assert.equal(getCatalogMeta().source, 'upstream');
  assert.equal(refresher.ensureFresh(), false, 'TTL 内不得重复拉取');
  clock += 600001;
  assert.equal(refresher.ensureFresh(), true);
  await refresher.refresh();
  assert.equal(fetches, 2);
  resetCatalog();
});

test('createCatalogRefresher：失败不抛、保留旧目录、按退避间隔重试', async () => {
  resetCatalog();
  setActiveCatalog(normalizeCatalog(REAL_PAYLOAD));
  let clock = 1000;
  let fetches = 0;
  const warnings = [];
  const refresher = createCatalogRefresher({
    getCredential: async () => ({ token: 't' }),
    endpoint: 'https://example.invalid',
    signerFactory: fakeSigner([]),
    fetchImpl: async () => {
      fetches += 1;
      throw new Error('socket hang up');
    },
    retryMs: 60000,
    now: () => clock,
    logger: { warn: (...args) => warnings.push(args) },
  });
  const meta = await refresher.refresh();
  assert.equal(meta.stale, true);
  assert.equal(meta.count, 3, '失败后仍保留上一次成功的目录');
  assert.equal(warnings.length, 1);
  assert.equal(refresher.ensureFresh(), false, '退避期内不重试');
  clock += 60001;
  assert.equal(refresher.ensureFresh(), true);
  await refresher.refresh();
  assert.equal(fetches, 2);
  resetCatalog();
});

test('createCatalogRefresher：并发 refresh 去重，只打一次上游', async () => {
  resetCatalog();
  let fetches = 0;
  const refresher = createCatalogRefresher({
    getCredential: async () => ({ token: 't' }),
    endpoint: 'https://example.invalid',
    signerFactory: fakeSigner([]),
    fetchImpl: async () => {
      fetches += 1;
      await new Promise((r) => setTimeout(r, 10));
      return { ok: true, status: 200, json: async () => REAL_PAYLOAD };
    },
  });
  await Promise.all([refresher.refresh(), refresher.refresh(), refresher.refresh()]);
  assert.equal(fetches, 1);
  resetCatalog();
});

// ---- onCatalogChanged：目录变更通知（选择器刷新链路的触发端） ----

test('createCatalogChanged：目录写入成功才通知，一次 refresh 只通知一次', async () => {
  resetCatalog();
  let notices = 0;
  const refresher = createCatalogRefresher({
    getCredential: async () => ({ token: 't' }),
    endpoint: 'https://example.invalid',
    signerFactory: fakeSigner([]),
    fetchImpl: async () => ({ ok: true, status: 200, json: async () => REAL_PAYLOAD }),
    onCatalogChanged: () => {
      notices += 1;
    },
  });
  await refresher.refresh();
  assert.equal(notices, 1, '写入成功后必须通知宿主');
  assert.equal(getCatalogMeta().source, 'upstream');
  resetCatalog();
});

test('createCatalogChanged：拉取失败不通知（目录没变，宿主无需重读）', async () => {
  resetCatalog();
  setActiveCatalog(normalizeCatalog(REAL_PAYLOAD));
  let notices = 0;
  const refresher = createCatalogRefresher({
    getCredential: async () => ({ token: 't' }),
    endpoint: 'https://example.invalid',
    signerFactory: fakeSigner([]),
    fetchImpl: async () => {
      throw new Error('socket hang up');
    },
    onCatalogChanged: () => {
      notices += 1;
    },
    logger: { warn() {} },
  });
  const meta = await refresher.refresh();
  assert.equal(meta.stale, true);
  assert.equal(notices, 0, '失败路径不得通知');
  resetCatalog();
});

test('createCatalogChanged：通知回调抛异常被吞掉，refresh 结果不受污染', async () => {
  resetCatalog();
  const warnings = [];
  const refresher = createCatalogRefresher({
    getCredential: async () => ({ token: 't' }),
    endpoint: 'https://example.invalid',
    signerFactory: fakeSigner([]),
    fetchImpl: async () => ({ ok: true, status: 200, json: async () => REAL_PAYLOAD }),
    onCatalogChanged: () => {
      throw new Error('emit blew up');
    },
    logger: { warn: (...args) => warnings.push(args), info() {} },
  });
  const meta = await refresher.refresh();
  assert.equal(meta.source, 'upstream', '目录仍应视为已更新');
  assert.equal(meta.stale, false);
  assert.equal(warnings.length, 1, '通知失败要留下可见痕迹');
  resetCatalog();
});

test('fetchModelCatalog：403 verify 失败 → kind=auth + hint=relogin', async () => {
  await assert.rejects(
    fetchModelCatalog({
      getCredential: async () => ({ token: 't' }),
      endpoint: 'https://example.invalid',
      signerFactory: fakeSigner([]),
      fetchImpl: async () => ({
        ok: false,
        status: 403,
        text: async () => JSON.stringify({ message: 'User identity could not be verified' }),
      }),
    }),
    (e) => e.kind === 'auth' && e.hint === 'relogin' && /model\/list HTTP 403/.test(e.message),
  );
});

test('fetchModelCatalog：503 → kind=service-unavailable，500 → kind=server-error', async () => {
  const fetchWith = (status) => async () => ({ ok: false, status, text: async () => '' });
  for (const [status, kind] of [[503, 'service-unavailable'], [500, 'server-error']]) {
    await assert.rejects(
      fetchModelCatalog({
        getCredential: async () => ({ token: 't' }),
        endpoint: 'https://example.invalid',
        signerFactory: fakeSigner([]),
        fetchImpl: fetchWith(status),
      }),
      (e) => e.kind === kind && e.status === status,
      `HTTP ${status} 应分类为 ${kind}`,
    );
  }
});

test('createCatalogRefresher：503/500 保留旧目录并标 dirty（stale），不抛', async () => {
  for (const status of [503, 500]) {
    resetCatalog();
    setActiveCatalog(normalizeCatalog(REAL_PAYLOAD));
    const warnings = [];
    const refresher = createCatalogRefresher({
      getCredential: async () => ({ token: 't' }),
      endpoint: 'https://example.invalid',
      signerFactory: fakeSigner([]),
      fetchImpl: async () => ({ ok: false, status, text: async () => '' }),
      now: () => 1000,
      logger: { warn: (...args) => warnings.push(args) },
    });
    const meta = await refresher.refresh();
    assert.equal(meta.stale, true, `HTTP ${status} 应标 stale`);
    assert.equal(meta.count, 3, `HTTP ${status} 不得清空上一次成功的目录`);
    assert.equal(meta.kind, status === 503 ? 'service-unavailable' : 'server-error');
    assert.equal(meta.hint, null);
    assert.equal(warnings.length, 1);
    assert.match(String(warnings[0][0]), new RegExp(`HTTP ${status}|${status === 503 ? '503' : '5xx'}`));
  }
  resetCatalog();
});

test('createCatalogRefresher：403 verify 失败 → meta.hint=relogin，目录保留', async () => {
  resetCatalog();
  setActiveCatalog(normalizeCatalog(REAL_PAYLOAD));
  const refresher = createCatalogRefresher({
    getCredential: async () => ({ token: 't' }),
    endpoint: 'https://example.invalid',
    signerFactory: fakeSigner([]),
    fetchImpl: async () => ({
      ok: false,
      status: 403,
      text: async () => JSON.stringify({ message: 'User identity could not be verified' }),
    }),
    now: () => 1000,
    logger: { warn: () => {} },
  });
  const meta = await refresher.refresh();
  assert.equal(meta.stale, true);
  assert.equal(meta.hint, 'relogin');
  assert.equal(meta.kind, 'auth');
  assert.equal(meta.count, 3);
  resetCatalog();
});

test('createCatalogRefresher：无上次成功目录时失败仍回落静态兜底表', async () => {
  resetCatalog();
  const refresher = createCatalogRefresher({
    getCredential: async () => ({ token: 't' }),
    endpoint: 'https://example.invalid',
    signerFactory: fakeSigner([]),
    fetchImpl: async () => ({ ok: false, status: 503, text: async () => '' }),
    now: () => 1000,
    logger: { warn: () => {} },
  });
  const meta = await refresher.refresh();
  assert.equal(meta.source, 'fallback');
  assert.equal(meta.stale, true);
  assert.equal(getActiveCatalog(), FALLBACK_QWENWORK_MODELS);
  resetCatalog();
});

test('normalizeUpstreamModel：兼容字符串/多语言 badge、折扣字段、original_price_factor 与 show_zero_price_factor', () => {
  const withStringBadge = normalizeUpstreamModel({
    key: 'm1',
    display_name: 'M1',
    price_factor: 0.5,
    original_price_factor: 1,
    show_zero_price_factor: false,
    promotion: { active: true, badge: '限时5折' },
  });
  assert.equal(withStringBadge.promotionLabel, '限时5折');
  assert.equal(withStringBadge.originalBillingRate, 1);
  assert.equal(withStringBadge.showZeroPriceFactor, false);

  const withI18nAndOffPeak = normalizeUpstreamModel({
    key: 'm2',
    display_name: 'M2',
    show_zero_price_factor: true,
    promotion: { active: true, badge: { 'zh-CN': '早鸟优惠', 'en-US': 'Early Bird' } },
    off_peak_discount: { active: true, discount: 0.5, badge: { zh: '闲时5折' } },
    discount: { factor: 0.8 },
  });
  assert.equal(withI18nAndOffPeak.promotionLabel, '早鸟优惠');
  assert.equal(withI18nAndOffPeak.showZeroPriceFactor, true);
  assert.equal('billingRate' in withI18nAndOffPeak, false, 'show_zero_price_factor 不得编造 billingRate');
  assert.deepEqual(withI18nAndOffPeak.offPeakDiscount, { active: true, badge: '闲时5折', factor: 0.5 });
  assert.deepEqual(withI18nAndOffPeak.discount, { factor: 0.8 });

  const withIdleFallback = normalizeUpstreamModel({
    key: 'm3',
    promotion: { active: false, badge: '已过期' },
    idle_discount: '闲时半价',
  });
  assert.equal(withIdleFallback.promotionLabel, undefined, 'promotion.active=false 时不得透传促销标签');
  assert.deepEqual(withIdleFallback.offPeakDiscount, { badge: '闲时半价' });
});

test('fetchModelCatalog：错误体脱敏且 timeoutMs 覆盖响应体读取', async () => {
  await assert.rejects(
    fetchModelCatalog({
      getCredential: async () => ({ token: 't' }),
      endpoint: 'https://example.invalid',
      signerFactory: fakeSigner([]),
      fetchImpl: async () => ({
        ok: false,
        status: 500,
        text: async () => 'upstream failed Bearer secret-tok COSY.12345',
      }),
    }),
    (e) =>
      e.kind === 'server-error' &&
      !e.message.includes('secret-tok') &&
      !e.message.includes('COSY.12345'),
  );

  await assert.rejects(
    fetchModelCatalog({
      getCredential: async () => ({ token: 't' }),
      endpoint: 'https://example.invalid',
      signerFactory: fakeSigner([]),
      timeoutMs: 25,
      fetchImpl: async (_url, init) => ({
        ok: true,
        status: 200,
        text: () =>
          new Promise((_resolve, reject) => {
            init.signal.addEventListener('abort', () => reject(new Error('aborted body')));
          }),
      }),
    }),
    /timed out|aborted/i,
  );
});

test('createCatalogRefresher.dispose：通过 AbortController 中止在途请求', async () => {
  resetCatalog();
  let seenSignal = null;
  const refresher = createCatalogRefresher({
    getCredential: async () => ({ token: 't' }),
    endpoint: 'https://example.invalid',
    signerFactory: fakeSigner([]),
    fetchImpl: (_url, init) => {
      seenSignal = init.signal;
      return new Promise((_resolve, reject) => {
        init.signal.addEventListener('abort', () => reject(init.signal.reason ?? new Error('aborted')));
      });
    },
  });
  const pending = refresher.refresh();
  await new Promise((r) => setTimeout(r, 10));
  assert.ok(seenSignal !== null);
  assert.equal(seenSignal.aborted, false);
  assert.equal(refresher.dispose(), true);
  assert.equal(seenSignal.aborted, true, 'dispose() 必须 abort 在途请求');
  await pending;
  assert.equal(getCatalogMeta().source, 'fallback');
  resetCatalog();
});

test('normalizeUpstreamModel：修正 minimax-m4 的 is_vl:false 漂移并保留 glm-5.3 纯文本', () => {
  const mm4 = normalizeUpstreamModel({ key: 'minimax-m4', display_name: 'MiniMax M4', is_vl: false });
  assert.equal(mm4.supportsImages, true);
  assert.deepEqual(mm4.inputModalities, ['text', 'image', 'video']);
  assert.deepEqual(mm4.modalities, { input: ['text', 'image', 'video'], output: ['text'] });
  assert.deepEqual(mm4.capabilities, {
    text: true,
    image: true,
    audio: false,
    video: true,
    pdf: false,
  });

  const glm53 = normalizeUpstreamModel({ key: 'glm-5.3', display_name: 'GLM-5.3', is_vl: false });
  assert.equal(glm53.supportsImages, false);
  assert.deepEqual(glm53.inputModalities, ['text']);
});
