/**
 * 性能预算与四路回滚开关回归（设计 §3.7 M1/M2/M3/M4、§6.3 T8、§6.4 静态守卫）。
 *
 * 全部测量都在**本地夹具**上完成：
 *   - 临时目录伪造 `auth-v2.dat` / `Local State`，凭据加载器注入合成解密负载；
 *   - 状态缓存、内存环、trace sink 都只跑真实代码路径，不打网络；
 *   - **不读取真实凭据文件、不发任何上游请求、不执行付费探针**（红线 2 / 红线 5）。
 *
 * 因此报告里的「冷路径」是**合成解密夹具**的耗时，不代表本机 DPAPI 解密成本；
 * 脚本只对「缓存命中 vs 冷路径」的相对倍率和绝对预算负责。
 *
 * 用法：node tools/perf-budget-check.mjs
 * 退出码：0 = 全部通过；1 = 任一断言失败（失败项逐条打印）。
 */

import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { monitorEventLoopDelay } from 'node:perf_hooks';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { createCredentialCache, credentialFingerprint } from '../lib/credential-cache.js';
import { createCredentialLoader } from '../lib/credential-loader.js';
import {
  DEFAULT_MAX_QUEUE,
  DEFAULT_RING_SIZE,
  createTraceSink,
} from '../lib/trace-sink.js';
import { disposeTrace, flushTrace, trace, traceMode } from '../lib/trace.js';
import {
  DEFAULT_STATUS_TTL_MS,
  createStatusCache,
} from '../lib/status-cache.js';

const rootDir = join(dirname(fileURLToPath(import.meta.url)), '..');
const say = (line = '') => process.stdout.write(`${line}\n`);

const root = mkdtempSync(join(tmpdir(), 'qwen-perf-'));
const results = [];

// 无论正常结束还是异常退出都清掉夹具目录。
process.once('exit', () => {
  try {
    rmSync(root, { recursive: true, force: true });
  } catch {
    /* 清理失败不影响退出码 */
  }
});

function section(title) {
  say('');
  say(title);
}

/** 记录一条断言结果；失败不立刻中断，便于一次看全。 */
async function check(name, fn) {
  try {
    const detail = await fn();
    results.push({ name, ok: true, detail });
    say(`  ✔ ${name}${detail ? ` — ${detail}` : ''}`);
    return true;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    results.push({ name, ok: false, detail: message });
    say(`  ✖ ${name} — ${message}`);
    return false;
  }
}

function nowMs() {
  return Number(process.hrtime.bigint()) / 1e6;
}

async function timed(fn) {
  const startedAt = nowMs();
  const value = await fn();
  return { ms: nowMs() - startedAt, value };
}

/** 最近秩法分位；入参为微秒数组。少于 3 个样本时返回 null（沿用 metrics.js 口径）。 */
function percentile(values, p) {
  if (values.length < 3) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const rank = Math.ceil((p / 100) * sorted.length);
  return sorted[Math.min(sorted.length - 1, Math.max(0, rank - 1))];
}

const fmtMs = (ms, digits = 2) => `${ms.toFixed(digits)} ms`;
const fmtUs = (us, digits = 1) => `${us.toFixed(digits)} µs`;

function restoreEnv(key, value) {
  if (value === undefined) delete process.env[key];
  else process.env[key] = value;
}

// ---------------------------------------------------------------- 本地夹具

/** 伪造一份「App 数据目录」，只让指纹与缓存走真实文件系统路径。 */
const appData = join(root, 'appdata');
mkdirSync(appData, { recursive: true });
writeFileSync(join(appData, 'auth-v2.dat'), crypto.randomBytes(4096));
writeFileSync(join(appData, 'Local State'), crypto.randomBytes(512));
const cacheOpts = { appDataDir: appData, homedir: root, env: {} };

const fixtureKey = crypto.randomBytes(32);
const fixturePayload = crypto.randomBytes(64 * 1024);
const DECRYPT_ROUNDS = 40;

/** 合成「解密一次凭据」的负载：AES-256-GCM 加解密若干轮 64 KiB。 */
function syntheticDecrypt() {
  let out = null;
  for (let round = 0; round < DECRYPT_ROUNDS; round += 1) {
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', fixtureKey, iv);
    const encrypted = Buffer.concat([cipher.update(fixturePayload), cipher.final()]);
    const decipher = crypto.createDecipheriv('aes-256-gcm', fixtureKey, iv);
    decipher.setAuthTag(cipher.getAuthTag());
    out = Buffer.concat([decipher.update(encrypted), decipher.final()]);
  }
  return out;
}

let fixtureLoads = 0;
function fixtureLoad() {
  fixtureLoads += 1;
  syntheticDecrypt();
  return { token: 'PERF_FIXTURE_TOKEN', user: { id: 'fixture' } };
}

say(`性能预算检查 · node ${process.version} · ${process.platform} ${process.arch}`);
say(`夹具目录：${root}`);

// ---------------------------------------------------------------- M1 凭证热路径

section('M1 凭证热路径（本地夹具：伪造 auth-v2.dat + 合成解密负载）');

const cache = createCredentialCache({ load: fixtureLoad });

let cold;
let hitSamples = [];
{
  const first = await timed(() => cache.get(cacheOpts));
  cold = first.ms;
  assert.equal(fixtureLoads, 1, '首次 get 应只触发一次加载');

  for (let index = 0; index < 500; index += 1) {
    const sample = await timed(() => cache.get(cacheOpts));
    hitSamples.push(sample.ms * 1000);
  }
}

const fingerprintSamples = [];
{
  for (let index = 0; index < 2000; index += 1) {
    const startedAt = nowMs();
    credentialFingerprint(cacheOpts);
    fingerprintSamples.push((nowMs() - startedAt) * 1000);
  }
}

const hitP50 = percentile(hitSamples, 50);
const hitP99 = percentile(hitSamples, 99);
const fpP50 = percentile(fingerprintSamples, 50);
const cacheStats = cache.stats();
const speedup = hitP50 === null ? null : cold / (hitP50 / 1000);

say(`  冷路径（缓存 miss + 合成解密 ×${DECRYPT_ROUNDS}）   ${fmtMs(cold)}（n=1）`);
say(`  缓存命中 get()                        p50 ${fmtUs(hitP50)} · p99 ${fmtUs(hitP99)}（n=500）`);
say(`  指纹 credentialFingerprint()          p50 ${fmtUs(fpP50)}（n=2000）`);
say(`  命中/冷路径倍率                       ${speedup === null ? 'n/a' : `≈ ${speedup.toFixed(0)}x`}（夹具口径，非真实 DPAPI）`);

await check('500 次重复读取只触发 1 次加载（记忆化生效）', () => {
  assert.equal(cacheStats.loads, 1, `loads=${cacheStats.loads}`);
  assert.equal(cacheStats.hits, 500, `hits=${cacheStats.hits}`);
  return `hits=${cacheStats.hits} / loads=${cacheStats.loads}`;
});

await check('命中 p50 ≤ 1 ms（热路径预算）', () => {
  assert.ok(hitP50 !== null && hitP50 <= 1000, `p50=${hitP50?.toFixed(1)} µs`);
  return fmtUs(hitP50);
});

await check('指纹计算 p50 ≤ 1 ms（每请求都要付的固定开销）', () => {
  assert.ok(fpP50 !== null && fpP50 <= 1000, `p50=${fpP50?.toFixed(1)} µs`);
  return fmtUs(fpP50);
});

await check('命中比冷路径快 ≥ 10x（相对收益预算）', () => {
  assert.ok(speedup !== null && speedup >= 10, `倍率=${speedup?.toFixed(1)}x`);
  return `≈ ${speedup.toFixed(0)}x`;
});

// ---------------------------------------------------------------- M2 状态缓存

section('M2 状态缓存（15s TTL + 单飞）');

const ttlReport = {};
let statusHitP50 = null;
{
  const statusCache = createStatusCache();
  let upstream = 0;
  const load = async () => {
    upstream += 1;
    return { ok: true, at: Date.now() };
  };

  for (let index = 0; index < 5; index += 1) {
    await statusCache.get('account', load);
  }

  const before = upstream;
  const samples = [];
  for (let index = 0; index < 200; index += 1) {
    const { ms } = await timed(() => statusCache.get('account', load));
    samples.push(ms * 1000);
  }

  statusHitP50 = percentile(samples, 50);
  ttlReport.sequential = { upstream: before, stats: statusCache.stats() };

  await check('15s 内连续 5 次 GET → 上游 1 次', () => {
    assert.equal(before, 1, `upstream=${before}`);
    assert.equal(statusCache.stats().hits, 204, `hits=${statusCache.stats().hits}`);
    return `upstream=1 · hits=${statusCache.stats().hits}`;
  });

  await check(`缓存命中 p50 < 20 ms（设计 §3.7 待测目标）`, () => {
    assert.ok(statusHitP50 !== null && statusHitP50 < 20_000, `p50=${statusHitP50?.toFixed(1)} µs`);
    return fmtUs(statusHitP50);
  });
}

await check('5 个并发 cold 请求合并为 1 次上游（单飞）', async () => {
  const singleflight = createStatusCache();
  let upstream = 0;
  const slow = () =>
    new Promise((resolve) => {
      setTimeout(() => {
        upstream += 1;
        resolve({ ok: true });
      }, 20);
    });

  const settled = await Promise.all(
    Array.from({ length: 5 }, () => singleflight.get('account', slow)),
  );
  assert.equal(upstream, 1, `upstream=${upstream}`);
  assert.equal(singleflight.stats().inflightJoins, 4, `joins=${singleflight.stats().inflightJoins}`);
  assert.equal(settled.length, 5);
  return 'upstream=1 · joins=4';
});

await check('TTL 边界：14.999s 命中 / 15.001s 重新加载', async () => {
  let clock = 0;
  const bounded = createStatusCache({ now: () => clock });
  let upstream = 0;
  const load = async () => {
    upstream += 1;
    return { ok: true };
  };

  await bounded.get('account', load);
  clock = DEFAULT_STATUS_TTL_MS - 1;
  const atEdge = await bounded.get('account', load);
  clock = DEFAULT_STATUS_TTL_MS + 1;
  const pastEdge = await bounded.get('account', load);

  assert.equal(atEdge.cached, true, '14.999s 应命中');
  assert.equal(pastEdge.cached, false, '15.001s 应重新加载');
  assert.equal(upstream, 2, `upstream=${upstream}`);
  return `ttl=${DEFAULT_STATUS_TTL_MS}ms · upstream=2`;
});

// ---------------------------------------------------------------- M3 异步 Trace

section('M3 异步 Trace（环形队列 / 丢弃 / 无同步 IO）');

const traceFile = join(root, 'trace-async.log');

await check(`内存环固定 ${DEFAULT_RING_SIZE} 条（写 300 条后仍为 ${DEFAULT_RING_SIZE}）`, async () => {
  const sink = createTraceSink({ path: traceFile, flushMs: 5 });
  for (let index = 0; index < 300; index += 1) sink.write('perf.event', { index });
  const snapshot = sink.snapshot();
  await sink.flush();
  const stats = sink.stats();
  const lines = readFileSync(traceFile, 'utf8').trim().split('\n').length;
  sink.dispose();

  assert.equal(snapshot.events.length, DEFAULT_RING_SIZE, `ring=${snapshot.events.length}`);
  assert.equal(stats.written, 300, `written=${stats.written}`);
  assert.equal(lines, 300, `fileLines=${lines}`);
  assert.equal(statSync(traceFile).size > 0, true);
  return `ring=${snapshot.events.length} · written=${stats.written} · fileLines=${lines}`;
});

await check('默认 async 模式：trace() 不立即落盘，flushTrace() 后才落盘', async () => {
  const asyncFile = join(root, 'trace-default-async.log');
  const savedPath = process.env.QWEN_CONNECT_TRACE_PATH;
  const savedMode = process.env.QWEN_CONNECT_TRACE_MODE;
  process.env.QWEN_CONNECT_TRACE_PATH = asyncFile;
  delete process.env.QWEN_CONNECT_TRACE_MODE;
  try {
    assert.equal(traceMode(), 'async', `mode=${traceMode()}`);
    trace('perf.default-async', { probe: true });
    assert.equal(existsSync(asyncFile), false, 'trace() 不得同步触盘');
    await flushTrace();
    assert.equal(readFileSync(asyncFile, 'utf8').trim().split('\n').length, 1);
  } finally {
    if (savedPath === undefined) delete process.env.QWEN_CONNECT_TRACE_PATH;
    else process.env.QWEN_CONNECT_TRACE_PATH = savedPath;
    if (savedMode === undefined) delete process.env.QWEN_CONNECT_TRACE_MODE;
    else process.env.QWEN_CONNECT_TRACE_MODE = savedMode;
  }
  return `mode=async · 未 flush 前 file=absent · flush 后 lines=1`;
});

await check('队列满后丢弃但不抛，且 write() 不触盘（写 20 条 / maxQueue=8）', async () => {
  const overflowFile = join(root, 'trace-overflow.log');
  const sink = createTraceSink({
    path: overflowFile,
    maxQueue: 8,
    scheduler: { setTimeout: () => 0, clearTimeout: () => {} },
  });

  for (let index = 0; index < 20; index += 1) sink.write('perf.overflow', { index });
  const stats = sink.stats();
  const snapshot = sink.snapshot();

  // 定时器永不触发 → 若 write() 同步写盘，这里就已经能看到文件。
  assert.equal(existsSync(overflowFile), false, 'write() 不得同步触盘');
  assert.equal(stats.queued, 8, `queued=${stats.queued}`);
  assert.equal(stats.dropped, 12, `dropped=${stats.dropped}`);
  assert.equal(snapshot.events.length, 20, `ring=${snapshot.events.length}`);

  await sink.flush();
  const written = sink.stats().written;
  sink.dispose();
  assert.equal(written, 8, `written=${written}`);
  return `queued=8 · dropped=12 · ring=20 · flushed=8`;
});

const throughput = {};
{
  const sink = createTraceSink({
    path: join(root, 'trace-throughput.log'),
    scheduler: { setTimeout: () => 0, clearTimeout: () => {} },
  });
  const histogram = monitorEventLoopDelay({ resolution: 10 });
  histogram.enable();

  const writeSamples = [];
  const startedAt = nowMs();
  for (let index = 0; index < 20_000; index += 1) {
    const before = nowMs();
    sink.write('perf.throughput', { index, ms: index });
    writeSamples.push((nowMs() - before) * 1000);
  }
  const totalMs = nowMs() - startedAt;
  histogram.disable();
  await sink.flush();
  sink.dispose();

  throughput.eventsPerSec = 20_000 / (totalMs / 1000);
  throughput.p50 = percentile(writeSamples, 50);
  throughput.p99 = percentile(writeSamples, 99);
  throughput.loopP99Ms = histogram.percentile(99) / 1e6;

  say(`  写入吞吐                              ${Math.round(throughput.eventsPerSec).toLocaleString('en-US')} events/s（n=20000）`);
  say(`  单次 write()                          p50 ${fmtUs(throughput.p50)} · p99 ${fmtUs(throughput.p99)}`);
  say(`  事件循环延迟（写期间）                p99 ${fmtMs(throughput.loopP99Ms)}`);

  await check('吞吐 ≥ 10,000 events/s', () => {
    assert.ok(throughput.eventsPerSec >= 10_000, `${Math.round(throughput.eventsPerSec)}/s`);
    return `${Math.round(throughput.eventsPerSec).toLocaleString('en-US')} events/s`;
  });

  await check('单次 write() p99 ≤ 1 ms', () => {
    assert.ok(throughput.p99 !== null && throughput.p99 <= 1000, `p99=${throughput.p99?.toFixed(1)} µs`);
    return fmtUs(throughput.p99);
  });

  await check('写期间事件循环延迟 p99 ≤ 50 ms', () => {
    assert.ok(throughput.loopP99Ms <= 50, `p99=${throughput.loopP99Ms.toFixed(2)} ms`);
    return fmtMs(throughput.loopP99Ms);
  });
}

// ---------------------------------------------------------------- 四路回滚开关

section('四路回滚开关（§3.5 / O8：行为回到旧语义且不抛）');

const seamSrc = readFileSync(join(rootDir, 'lib', 'credentials-seam.js'), 'utf8');

await check('开关 1 · QWEN_CONNECT_CRED_CACHE=0 → 每次直通、不再记忆化', async () => {
  assert.match(
    seamSrc,
    /const cacheEnabled = process\.env\.QWEN_CONNECT_CRED_CACHE !== '0';/,
    '接缝必须以 QWEN_CONNECT_CRED_CACHE !== 0 计算缓存开关',
  );

  const previous = process.env.QWEN_CONNECT_CRED_CACHE;
  process.env.QWEN_CONNECT_CRED_CACHE = '0';
  try {
    let loads = 0;
    const disabled = createCredentialCache({
      load: () => {
        loads += 1;
        return { token: 'PERF_FIXTURE_TOKEN' };
      },
      enabled: process.env.QWEN_CONNECT_CRED_CACHE !== '0',
    });
    for (let index = 0; index < 3; index += 1) await disabled.get(cacheOpts);
    assert.equal(loads, 3, `loads=${loads}`);
    assert.equal(disabled.stats().mode, 'disabled', `mode=${disabled.stats().mode}`);
    return 'loads=3 / mode=disabled';
  } finally {
    restoreEnv('QWEN_CONNECT_CRED_CACHE', previous);
  }
});

await check('开关 2 · QWEN_CONNECT_CRED_INLINE=1 → 不起 worker，直接 inline', async () => {
  assert.match(
    seamSrc,
    /const inline = process\.env\.QWEN_CONNECT_CRED_INLINE === '1';/,
    '接缝必须以 QWEN_CONNECT_CRED_INLINE === 1 判定 inline',
  );
  assert.match(seamSrc, /enabled: !inline/, 'inline 时必须禁用 loader 的 worker');

  const previous = process.env.QWEN_CONNECT_CRED_INLINE;
  process.env.QWEN_CONNECT_CRED_INLINE = '1';
  try {
    let workerCreated = 0;
    const loader = createCredentialLoader({
      enabled: process.env.QWEN_CONNECT_CRED_INLINE !== '1',
      loadInline: () => ({ token: 'PERF_FIXTURE_TOKEN' }),
      createWorker: () => {
        workerCreated += 1;
        throw new Error('inline 模式下不应创建 worker');
      },
    });
    const credentials = await loader.load({});
    const stats = loader.stats();
    loader.dispose();

    assert.equal(workerCreated, 0, `workerCreated=${workerCreated}`);
    assert.equal(stats.mode, 'inline', `mode=${stats.mode}`);
    assert.equal(stats.inlineLoads, 1, `inlineLoads=${stats.inlineLoads}`);
    assert.equal(credentials.token, 'PERF_FIXTURE_TOKEN');
    return 'workerCreated=0 / mode=inline';
  } finally {
    restoreEnv('QWEN_CONNECT_CRED_INLINE', previous);
  }
});

await check('开关 3 · QWEN_CONNECT_TRACE_MODE=legacy → 同步落盘语义', async () => {
  const legacyFile = join(root, 'trace-legacy.log');
  const previousMode = process.env.QWEN_CONNECT_TRACE_MODE;
  const previousPath = process.env.QWEN_CONNECT_TRACE_PATH;
  disposeTrace();
  process.env.QWEN_CONNECT_TRACE_MODE = 'legacy';
  process.env.QWEN_CONNECT_TRACE_PATH = legacyFile;
  try {
    trace('perf.rollback', { ms: 1 });
    // legacy = 同步 append：函数返回时磁盘上必须已有这一行。
    assert.equal(existsSync(legacyFile), true, 'legacy 模式必须在返回前落盘');
    const lines = readFileSync(legacyFile, 'utf8').trim().split('\n');
    assert.equal(lines.length, 1, `lines=${lines.length}`);
    assert.equal(JSON.parse(lines[0]).event, 'perf.rollback');
    assert.equal(traceMode(), 'legacy');
    return `lines=${lines.length} / mode=legacy`;
  } finally {
    disposeTrace();
    restoreEnv('QWEN_CONNECT_TRACE_MODE', previousMode);
    restoreEnv('QWEN_CONNECT_TRACE_PATH', previousPath);
  }
});

await check('开关 4 · QWEN_CONNECT_STATUS_CACHE=0 → 每次 GET 都直读上游', async () => {
  const previous = process.env.QWEN_CONNECT_STATUS_CACHE;
  process.env.QWEN_CONNECT_STATUS_CACHE = '0';
  try {
    const direct = createStatusCache();
    let upstream = 0;
    const load = async () => {
      upstream += 1;
      return { ok: true };
    };
    const seen = [];
    for (let index = 0; index < 5; index += 1) {
      const result = await direct.get('account', load);
      seen.push(result.cached);
    }
    assert.equal(upstream, 5, `upstream=${upstream}`);
    assert.equal(seen.every((cached) => cached === false), true, `cached=${seen.join(',')}`);
    assert.equal(direct.stats().enabled, false);
    return 'upstream=5 / cached=false';
  } finally {
    restoreEnv('QWEN_CONNECT_STATUS_CACHE', previous);
  }
});

// ---------------------------------------------------------------- §6.4 静态守卫

section('§6.4 静态架构守卫');

const libDir = join(rootDir, 'lib');
const libFiles = readdirSync(libDir).filter((name) => name.endsWith('.js'));
const libSources = new Map(libFiles.map((name) => [name, readFileSync(join(libDir, name), 'utf8')]));

await check('守卫 1 · lib/trace.js 无 appendFileSync / statSync / existsSync', () => {
  const source = libSources.get('trace.js') ?? '';
  const hits = source.match(/appendFileSync|statSync|existsSync/g) ?? [];
  assert.equal(hits.length, 0, `命中 ${hits.join(', ')}`);
  return '0 处同步文件系统调用';
});

await check('守卫 2 · lib/ 内除自身外仅 credentials-seam.js 引用 credential-cache', () => {
  const importers = [...libSources.entries()]
    .filter(([name, source]) => name !== 'credential-cache.js' && source.includes('credential-cache'))
    .map(([name]) => name);
  assert.deepEqual(importers, ['credentials-seam.js'], `importers=${importers.join(', ')}`);
  return 'importers=credentials-seam.js';
});

await check("守卫 3 · lib/web-status.js 不含 from './index.js'", () => {
  const source = libSources.get('web-status.js') ?? '';
  assert.doesNotMatch(source, /from\s+['"]\.\/index\.js['"]/, '存在反向依赖');
  return '0 处反向依赖';
});

await check('守卫 4 · docs/ tools/ test/ 命令块不含付费探针入口', () => {
  const needle = ['npm', 'run', 'probe:live'].join(' ');
  const offenders = [];
  const walk = (dir) => {
    let items;
    try {
      items = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of items) {
      if (entry.name === 'node_modules' || entry.name === '.git') continue;
      const target = join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(target);
      } else if (/\.(md|mjs|js)$/.test(entry.name)) {
        let source = '';
        try {
          source = readFileSync(target, 'utf8');
        } catch {
          continue;
        }
        if (source.includes(needle)) offenders.push(target);
      }
    }
  };
  for (const dir of ['docs', 'tools', 'test']) walk(join(rootDir, dir));
  assert.deepEqual(offenders, [], `命中 ${offenders.join(', ')}`);
  return '0 处付费探针命令块';
});

// ---------------------------------------------------------------- 汇总

const failed = results.filter((result) => !result.ok);
say('');
say(`汇总：${results.length - failed.length}/${results.length} 通过`);
if (failed.length > 0) {
  say('失败项：');
  for (const result of failed) say(`  - ${result.name}：${result.detail}`);
}
say(failed.length === 0 ? '结果：全部通过（退出码 0）' : '结果：存在失败（退出码 1）');
disposeTrace();

// 显式退出：trace sink 与单飞夹具可能仍持有定时器句柄（同 tools/seam-failure-check.mjs）。
process.exit(failed.length === 0 ? 0 : 1);
