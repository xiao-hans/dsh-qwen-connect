/**
 * 分片 A 回归：失败分类表是**唯一判定源**。
 *
 * 白盒纯函数测试，不触网、不起服务器、不消耗额度。重点是把「排队 ≠ 鉴权失败」
 * 这条边界钉死：排队（10605 / isQueued / serviceAvailable=false）永远不得让
 * 调用方去失效凭证，真 401/403 才允许。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  BUSY_WAIT_MS,
  QUEUED_CODE,
  UPSTREAM_FAILURE_TABLE,
  classifyUpstreamFailure,
  unwrapEnvelopedError,
} from '../../lib/upstream-errors.js';

/** 每种语义挑一个能命中它的代表性输入（用于表全覆盖）。 */
const SAMPLES = {
  queued: { bodyCode: QUEUED_CODE, httpStatus: 403 },
  'rate-limited': { bodyCode: '112', httpStatus: 429 },
  'content-filter': { bodyCode: '406', httpStatus: 400 },
  'bad-request': { bodyCode: '416', httpStatus: 400 },
  'upstream-error': { message: 'Qwen Work: Error in upstream response', httpStatus: 400 },
  'auth-lapsed': { bodyCode: '101', message: 'Signature invalid', httpStatus: 401 },
};

test('分类表：每一行都能被代表性输入命中，且语义/状态码/凭证失效三件套一致', () => {
  assert.equal(UPSTREAM_FAILURE_TABLE.length, 6, '表项只许六种语义');
  for (const row of UPSTREAM_FAILURE_TABLE) {
    const sample = SAMPLES[row.semantic];
    assert.ok(sample !== undefined, `表项 ${row.semantic} 缺少测试样本`);
    const verdict = classifyUpstreamFailure(sample);
    assert.equal(verdict.semantic, row.semantic, `${row.semantic} 的语义判定`);
    assert.equal(verdict.httpStatus, row.httpStatus, `${row.semantic} 的 HTTP 状态`);
    assert.equal(
      verdict.invalidateCredential,
      row.invalidateCredential,
      `${row.semantic} 的凭证失效许可`,
    );
  }
});

test('分类表：排队永不失效凭证，且带 Retry-After 预算', () => {
  const verdict = classifyUpstreamFailure({ bodyCode: '10605', httpStatus: 403 });
  assert.deepEqual(verdict, {
    semantic: 'queued',
    httpStatus: 503,
    retryAfterMs: BUSY_WAIT_MS,
    invalidateCredential: false,
  });
});

test('分类表：isQueued/serviceAvailable 与 code 同权（队列状态直接命中排队）', () => {
  assert.equal(classifyUpstreamFailure({ isQueued: true }).semantic, 'queued');
  assert.equal(classifyUpstreamFailure({ serviceAvailable: false }).semantic, 'queued');
  // 字段为 false/true 时不命中：不能把「未排队」「服务可用」读成排队。
  assert.notEqual(classifyUpstreamFailure({ isQueued: false }).semantic, 'queued');
  assert.notEqual(
    classifyUpstreamFailure({ serviceAvailable: true, httpStatus: 502 }).semantic,
    'queued',
  );
});

test('分类表：额度码是 429 且不失效凭证（额度用尽不是登录过期）', () => {
  for (const code of ['110', '112', '113', '114', '115', '116', '117', '118', '119', '122']) {
    const verdict = classifyUpstreamFailure({ bodyCode: code });
    assert.equal(verdict.semantic, 'rate-limited', `code ${code}`);
    assert.equal(verdict.httpStatus, 429, `code ${code}`);
    assert.equal(verdict.invalidateCredential, false, `code ${code}`);
  }
});

test('分类表：406 是内容审核（优先于请求非法），带 content_filter 类型', () => {
  const verdict = classifyUpstreamFailure({ bodyCode: '406', message: 'Session blocked' });
  assert.equal(verdict.semantic, 'content-filter');
  assert.equal(verdict.httpStatus, 400);
  assert.equal(verdict.errorType, 'content_filter');
  assert.equal(verdict.invalidateCredential, false);
});

test('分类表：请求非法码全是 400 且不换账号', () => {
  for (const code of ['416', '430', '80411', '80412', '100400', '100401', '100403']) {
    const verdict = classifyUpstreamFailure({ bodyCode: code });
    assert.equal(verdict.semantic, 'bad-request', `code ${code}`);
    assert.equal(verdict.httpStatus, 400, `code ${code}`);
    assert.equal(verdict.invalidateCredential, false, `code ${code}`);
  }
});

test('分类表：真 401/403（无内嵌排队码）才允许失效凭证', () => {
  for (const status of [401, 403]) {
    const verdict = classifyUpstreamFailure({ bodyCode: '', message: 'unauthorized', httpStatus: status });
    assert.equal(verdict.semantic, 'auth-lapsed');
    // 真实状态码原样保留：403 不得被改写成 401（shim 靠它透传给客户端）。
    assert.equal(verdict.httpStatus, status);
    assert.equal(verdict.invalidateCredential, true);
  }
});

test('双层信封：403 消息内嵌 10605 → 剥出排队，且不失效凭证', () => {
  const inner = JSON.stringify({
    code: '10605',
    message: 'the model is queued',
    isQueued: true,
    serviceAvailable: true,
    retryAfterSeconds: 12,
  });
  const outer = JSON.stringify({ code: '403', message: inner });

  const unwrapped = unwrapEnvelopedError(outer);
  assert.ok(unwrapped, '必须剥出内层信封');
  assert.equal(unwrapped.bodyCode, '10605');
  assert.equal(unwrapped.retryAfterSeconds, 12);

  const verdict = classifyUpstreamFailure({ ...unwrapped, httpStatus: 403 });
  assert.equal(verdict.semantic, 'queued');
  assert.equal(verdict.httpStatus, 503);
  assert.equal(verdict.invalidateCredential, false);
});

test('双层信封：真 401 消息无内嵌 → 不剥，落到 auth-lapsed', () => {
  const outer = JSON.stringify({ code: '401', message: 'invalid token' });
  assert.equal(unwrapEnvelopedError(outer), null);

  const verdict = classifyUpstreamFailure({ bodyCode: '401', message: 'invalid token', httpStatus: 401 });
  assert.equal(verdict.semantic, 'auth-lapsed');
  assert.equal(verdict.invalidateCredential, true);
});

test('双层信封：外层真实 code（额度）不被内层覆盖', () => {
  const outer = JSON.stringify({ code: '110', message: JSON.stringify({ code: '10605' }) });
  assert.equal(unwrapEnvelopedError(outer), null, '外层是额度码，内层无权改写结论');
  assert.equal(classifyUpstreamFailure({ bodyCode: '110' }).semantic, 'rate-limited');
});

test('双层信封：非 JSON / 非对象 / 空串一律返回 null 且不抛', () => {
  for (const input of ['', 'plain text', '[]', 'null', '{"code":"403"}', null, undefined, 42]) {
    assert.equal(unwrapEnvelopedError(input), null, `输入 ${String(input)}`);
  }
});

test('Number(null) 陷阱：null/undefined/NaN 不落表，兜底而非编造', () => {
  for (const bodyCode of [null, undefined, Number.NaN, '', '   ']) {
    const verdict = classifyUpstreamFailure({ bodyCode });
    assert.equal(verdict.semantic, 'upstream-error', `bodyCode=${String(bodyCode)}`);
    assert.equal(verdict.httpStatus, 502, '兜底状态码是 502');
    assert.equal(verdict.invalidateCredential, false);
  }
});

test('数字 code 按字符串匹配：数字 406/110 与字符串等义', () => {
  assert.equal(classifyUpstreamFailure({ bodyCode: 406 }).semantic, 'content-filter');
  assert.equal(classifyUpstreamFailure({ bodyCode: 110 }).semantic, 'rate-limited');
  assert.equal(classifyUpstreamFailure({ bodyCode: 10605 }).semantic, 'queued');
  // 0 不是「空」：它没有表项，走兜底，绝不能被当成 10605 或 406。
  assert.equal(classifyUpstreamFailure({ bodyCode: 0 }).semantic, 'upstream-error');
});

test('429 "All models failed" 不映射为额度语义', () => {
  const verdict = classifyUpstreamFailure({ bodyCode: '', message: 'All models failed', httpStatus: 429 });
  assert.equal(verdict.semantic, 'upstream-error', '不伪装成额度用尽');
  assert.notEqual(verdict.semantic, 'rate-limited');
  assert.equal(verdict.httpStatus, 429, '原状态码透传，不编造');
  assert.equal(verdict.invalidateCredential, false);
});

test('兜底：未知 code 保住上游真实 4xx/5xx，非 4xx/5xx 一律 502', () => {
  assert.equal(classifyUpstreamFailure({ bodyCode: '101', httpStatus: 400 }).httpStatus, 400);
  assert.equal(classifyUpstreamFailure({ bodyCode: '999', httpStatus: 503 }).httpStatus, 503);
  assert.equal(classifyUpstreamFailure({ bodyCode: '999', httpStatus: 200 }).httpStatus, 502);
  assert.equal(classifyUpstreamFailure({ bodyCode: '999' }).httpStatus, 502);
});

test('永不抛：任意畸形输入都返回完整结论对象', () => {
  const inputs = [undefined, null, 'str', 42, [], {}, { bodyCode: {} }, { isQueued: 'true' }];
  for (const input of inputs) {
    const verdict = classifyUpstreamFailure(input);
    assert.equal(typeof verdict.semantic, 'string');
    assert.equal(typeof verdict.httpStatus, 'number');
    assert.equal(typeof verdict.invalidateCredential, 'boolean');
  }
});

test('表本体只读：调用方改写返回值不影响下一次判定', () => {
  const first = classifyUpstreamFailure({ bodyCode: '10605' });
  first.invalidateCredential = true;
  first.httpStatus = 200;
  const second = classifyUpstreamFailure({ bodyCode: '10605' });
  assert.equal(second.invalidateCredential, false);
  assert.equal(second.httpStatus, 503);
  assert.ok(Object.isFrozen(UPSTREAM_FAILURE_TABLE));
});