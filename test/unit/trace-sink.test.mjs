// T2 验收：异步环形 Trace。
//
// 这组用例盯的是「诊断日志永远不许反过来伤害请求」这条底线：
//   1) 10k 事件洪峰：内存环只留 256、超出部分计 dropped、磁盘文件不超上限且能轮转；
//   2) 白名单 + 脱敏：URL / token / JWT 既不落盘也不进快照；
//   3) 释放：dispose() 必须移除 process 的 exit 监听；
//   4) 回滚：QWEN_CONNECT_TRACE_MODE=legacy 恢复同步写语义；
//   5) 静态守卫：lib/trace.js 里不许再出现同步 FS 调用。
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { buildTraceRecord, createTraceSink, sanitizeText } from '../../lib/trace-sink.js';

const tmpRoot = fileURLToPath(new URL('../../tmp/', import.meta.url));

/** 不自动触发的调度器：让写入全部堆在队列里，由用例自己决定何时 flush。 */
const manualScheduler = {
  setTimeout: () => 1,
  clearTimeout: () => {},
};

async function tempFile(t, name = 'trace.log') {
  await mkdir(tmpRoot, { recursive: true });
  const dir = await mkdtemp(path.join(tmpRoot, 'trace-sink-test-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return path.join(dir, name);
}

function parseLines(text) {
  return text
    .split('\n')
    .filter((line) => line.trim() !== '')
    .map((line) => JSON.parse(line));
}

test('10k 事件：内存环 256、dropped > 0、磁盘不超过上限并轮转 .1', { timeout: 30000 }, async (t) => {
  const file = await tempFile(t);
  const maxBytes = 8 * 1024;
  const sink = createTraceSink({
    path: file,
    maxBytes,
    maxQueue: 512,
    flushMs: 60_000,
    scheduler: manualScheduler,
  });
  t.after(() => sink.dispose());

  for (let index = 0; index < 10_000; index += 1) {
    sink.write('probe', { ms: index, code: 'OK', stage: 'stream' });
  }

  const beforeFlush = sink.stats();
  assert.equal(beforeFlush.ring, 256, '内存环容量必须是 256');
  assert.equal(sink.snapshot().events.length, 256);
  assert.ok(beforeFlush.dropped > 0, '洪峰下 queue 上限必须产生 dropped');
  assert.equal(beforeFlush.queued, 512, '队列上限应停在 maxQueue');

  await sink.flush();

  const stats = sink.stats();
  assert.equal(stats.queued, 0);
  assert.ok(stats.rotations >= 1, '超过 maxBytes 必须发生轮转');
  const main = await stat(file);
  assert.ok(main.size > 0 && main.size <= maxBytes, `主文件 ${main.size}B 必须 <= ${maxBytes}B`);
  const rotated = await stat(`${file}.1`);
  assert.ok(rotated.size > 0 && rotated.size <= maxBytes, `.1 必须是有效的上一份文件`);

  // 每一行都必须是完整 JSON：批写不能把记录切成半截。
  for (const line of [...parseLines(await readFile(file, 'utf8')), ...parseLines(await readFile(`${file}.1`, 'utf8'))]) {
    assert.equal(typeof line.event, 'string');
  }
});

test('写侧白名单 + 脱敏：未知键丢弃，敏感值替换为 [redacted]', async (t) => {
  const file = await tempFile(t);
  const sink = createTraceSink({ path: file, scheduler: manualScheduler });
  t.after(() => sink.dispose());

  const jwt = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0In0.c2lnbmF0dXJl';
  sink.write('reject', {
    reason: 'invalid-json',
    status: 400,
    ms: 12,
    stage: 'body-read',
    // 以下三项分别验证：未在白名单里的键、URL query 里的 token、Bearer/JWT。
    url: 'http://127.0.0.1:9/v1/chat?token=topsecretvalue&x=1',
    payload: 'raw body with SECRET',
    message: `Authorization: Bearer ${jwt}`,
    error: 'upstream rejected: access_token=leakedvalue',
  });
  await sink.flush();

  const text = await readFile(file, 'utf8');
  const [record] = parseLines(text);
  assert.equal(record.reason, 'invalid-json');
  assert.equal(record.status, 400);
  assert.equal(record.stage, 'body-read');
  assert.equal(record.payload, undefined, '白名单外的键必须丢弃');
  // url 是排查必需的字段（保留），但 query 里的令牌必须打码。
  assert.ok(record.url.startsWith('http://127.0.0.1:9/v1/chat?token=[redacted]'));
  assert.equal(text.includes('topsecretvalue'), false);
  assert.equal(text.includes('leakedvalue'), false);
  assert.equal(text.includes(jwt), false, 'JWT 不得落盘');
  assert.ok(record.message.includes('[redacted]'));
  assert.ok(record.error.includes('[redacted]'));

  // 读侧只外露白名单字段：内存环不会把自由文本带进状态快照。
  const [event] = sink.snapshot().events;
  assert.deepEqual(Object.keys(event).sort(), ['event', 'ms', 'stage', 't']);
});

test('sanitizeText 截断长字符串并保持脱敏优先', () => {
  const long = `${'x'.repeat(500)}token=abcdef`;
  const sanitized = sanitizeText(long);
  assert.ok(sanitized.length <= 201, `截断后长度 ${sanitized.length}`);
  assert.equal(sanitized.includes('abcdef'), false);

  const record = buildTraceRecord('probe', { ms: Number.NaN, status: 200 });
  assert.equal(record.ms, null, 'NaN 不允许变成 0，也不允许编造');
  assert.equal(record.status, 200);
});

test('dispose() 移除 process exit 监听，并尽力刷掉剩余队列', async (t) => {
  const file = await tempFile(t);
  const baseline = process.listenerCount('exit');
  let registered = 0;
  let removed = 0;
  const originalOnce = process.once;
  const originalRemove = process.removeListener;
  process.once = function patchedOnce(event, listener) {
    if (event === 'exit') registered += 1;
    return originalOnce.call(this, event, listener);
  };
  process.removeListener = function patchedRemove(event, listener) {
    if (event === 'exit') removed += 1;
    return originalRemove.call(this, event, listener);
  };
  t.after(() => {
    process.once = originalOnce;
    process.removeListener = originalRemove;
  });

  const sink = createTraceSink({ path: file, scheduler: manualScheduler });
  assert.equal(registered, 1, 'sink 必须注册且只注册一次 exit 监听');
  assert.equal(process.listenerCount('exit'), baseline + 1);
  sink.write('probe', { ms: 1 });

  sink.dispose();
  assert.equal(removed, 1, 'dispose() 必须移除 exit 监听');
  assert.equal(process.listenerCount('exit'), baseline, '监听数必须回到基线');
  assert.equal(sink.stats().disposed, true);
  assert.ok(parseLines(await readFile(file, 'utf8')).some((line) => line.event === 'probe'), 'dispose 应尽力刷盘');
  assert.equal(sink.stats().queued, 0);
});

test('lib/trace.js 不含同步 FS 调用', async () => {
  const source = await readFile(new URL('../../lib/trace.js', import.meta.url), 'utf8');
  assert.equal(/\b(appendFileSync|statSync|existsSync)\b/.test(source), false);
});

test('回滚开关：QWEN_CONNECT_TRACE_MODE=legacy 恢复同步落盘语义', async (t) => {
  const file = await tempFile(t);
  const previousPath = process.env.QWEN_CONNECT_TRACE_PATH;
  const previousMode = process.env.QWEN_CONNECT_TRACE_MODE;
  process.env.QWEN_CONNECT_TRACE_PATH = file;
  process.env.QWEN_CONNECT_TRACE_MODE = 'legacy';

  const { trace, traceLogPath, traceMode, disposeTrace } = await import('../../lib/trace.js');
  t.after(() => {
    disposeTrace();
    if (previousPath === undefined) delete process.env.QWEN_CONNECT_TRACE_PATH;
    else process.env.QWEN_CONNECT_TRACE_PATH = previousPath;
    if (previousMode === undefined) delete process.env.QWEN_CONNECT_TRACE_MODE;
    else process.env.QWEN_CONNECT_TRACE_MODE = previousMode;
  });

  assert.equal(traceLogPath(), file);
  assert.equal(traceMode(), 'legacy');
  trace('legacy-probe', { ms: 5, message: 'token=zzzsecret' });

  // 同步语义：trace() 返回后立刻能读到，不需要等 flush 定时器。
  const text = await readFile(file, 'utf8');
  assert.ok(text.includes('legacy-probe'));
  assert.equal(text.includes('zzzsecret'), false);
  assert.ok(text.includes('[redacted]'));
});

test('默认异步模式：事件在 flush 窗口内落盘', async (t) => {
  const file = await tempFile(t);
  const previousPath = process.env.QWEN_CONNECT_TRACE_PATH;
  const previousMode = process.env.QWEN_CONNECT_TRACE_MODE;
  process.env.QWEN_CONNECT_TRACE_PATH = file;
  delete process.env.QWEN_CONNECT_TRACE_MODE;

  const { trace, traceMode, traceSnapshot, disposeTrace } = await import('../../lib/trace.js');
  t.after(() => {
    disposeTrace();
    if (previousPath === undefined) delete process.env.QWEN_CONNECT_TRACE_PATH;
    else process.env.QWEN_CONNECT_TRACE_PATH = previousPath;
    if (previousMode === undefined) delete process.env.QWEN_CONNECT_TRACE_MODE;
    else process.env.QWEN_CONNECT_TRACE_MODE = previousMode;
  });

  assert.equal(traceMode(), 'async');
  trace('async-probe', { ms: 7, code: 'OK' });
  assert.ok(traceSnapshot().events.some((event) => event.event === 'async-probe'), '内存环立即可见');

  const deadline = Date.now() + 5000;
  let text = '';
  while (Date.now() < deadline) {
    try {
      text = await readFile(file, 'utf8');
    } catch {
      text = '';
    }
    if (text.includes('async-probe')) break;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.ok(text.includes('async-probe'), '默认模式必须在 flush 窗口内落盘');
});

test('路径为空时退化为纯内存环，不产生 IO 也不抛', async () => {
  const sink = createTraceSink({ path: '', scheduler: manualScheduler });
  sink.write('probe', { ms: 1 });
  await sink.flush();
  assert.equal(sink.snapshot().events.length, 1);
  assert.equal(sink.stats().queued, 0);
  sink.dispose();
});
