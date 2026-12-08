import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { createCredentialCache, credentialFingerprint } from '../../lib/credential-cache.js';

function tempDir(prefix = 'cred-cache-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeCreds(token) {
  return { token, expiresAt: new Date(Date.now() + 60_000) };
}

function countingLoad() {
  const calls = [];
  const load = async (opts) => {
    calls.push(opts);
    return makeCreds(`token-${calls.length}`);
  };
  return { load, calls };
}

test('连续 20 次 get 只加载一次（D1 命中基线）', async () => {
  const dir = tempDir();
  fs.writeFileSync(path.join(dir, 'auth-v2.dat'), 'blob');
  const home = tempDir('cred-home-');
  const { load, calls } = countingLoad();
  const cache = createCredentialCache({ load });
  const opts = { appDataDir: dir, homedir: home };

  const first = await cache.get(opts);
  for (let i = 0; i < 19; i += 1) {
    const creds = await cache.get(opts);
    assert.equal(creds, first, '命中应返回同一个对象');
  }

  assert.equal(calls.length, 1);
  assert.equal(cache.stats().hits, 19);
  assert.equal(cache.stats().misses, 1);
});

test('mtime / ctime 变化触发第 21 次重载', async () => {
  const dir = tempDir();
  const file = path.join(dir, 'auth-v2.dat');
  fs.writeFileSync(file, 'blob');
  const home = tempDir('cred-home-');
  const { load, calls } = countingLoad();
  const cache = createCredentialCache({ load });
  const opts = { appDataDir: dir, homedir: home };

  for (let i = 0; i < 20; i += 1) await cache.get(opts);
  assert.equal(calls.length, 1);

  const future = new Date(Date.now() + 5_000);
  fs.utimesSync(file, future, future);

  const reloaded = await cache.get(opts);
  assert.equal(calls.length, 2, '指纹变化后必须重载');
  assert.equal(reloaded.token, 'token-2');
});

test('~/.qwenworkcn/.status.json 变化触发重载', async () => {
  const dir = tempDir();
  fs.writeFileSync(path.join(dir, 'auth-v2.dat'), 'blob');
  const home = tempDir('cred-home-');
  const statusDir = path.join(home, '.qwenworkcn');
  fs.mkdirSync(statusDir, { recursive: true });
  fs.writeFileSync(path.join(statusDir, '.status.json'), '{"org_id":"a"}');
  const { load, calls } = countingLoad();
  const cache = createCredentialCache({ load });
  const opts = { appDataDir: dir, homedir: home };

  await cache.get(opts);
  await cache.get(opts);
  assert.equal(calls.length, 1);

  const future = new Date(Date.now() + 5_000);
  fs.utimesSync(path.join(statusDir, '.status.json'), future, future);
  await cache.get(opts);
  assert.equal(calls.length, 2, '.status.json 变化必须重载');
});

test('并发 10 次 miss 单飞：只加载一次', async () => {
  const dir = tempDir();
  fs.writeFileSync(path.join(dir, 'auth-v2.dat'), 'blob');
  const home = tempDir('cred-home-');
  let calls = 0;
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  const cache = createCredentialCache({
    load: async () => {
      calls += 1;
      await gate;
      return makeCreds('single-flight');
    },
  });
  const opts = { appDataDir: dir, homedir: home };

  const all = Array.from({ length: 10 }, () => cache.get(opts));
  await new Promise((resolve) => setTimeout(resolve, 10));
  release();
  const results = await Promise.all(all);

  assert.equal(calls, 1);
  assert.equal(cache.stats().coalesced, 9);
  for (const creds of results) assert.equal(creds.token, 'single-flight');
});

test('put 回写后立刻命中新值（onRefresh 契约）', async () => {
  const dir = tempDir();
  fs.writeFileSync(path.join(dir, 'auth-v2.dat'), 'blob');
  const home = tempDir('cred-home-');
  const { load, calls } = countingLoad();
  const cache = createCredentialCache({ load });
  const opts = { appDataDir: dir, homedir: home };

  await cache.get(opts);
  assert.equal(cache.put(makeCreds('refreshed'), opts), true);
  const hit = await cache.get(opts);
  assert.equal(hit.token, 'refreshed');
  assert.equal(calls.length, 1, 'put 之后不应再加载');
  assert.equal(cache.stats().puts, 1);
});

test('generation 防线：invalidate 后 in-flight 结果不得写回缓存', async () => {
  const dir = tempDir();
  fs.writeFileSync(path.join(dir, 'auth-v2.dat'), 'blob');
  const home = tempDir('cred-home-');
  let calls = 0;
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  const cache = createCredentialCache({
    load: async () => {
      calls += 1;
      if (calls === 1) await gate;
      return makeCreds(`token-${calls}`);
    },
  });
  const opts = { appDataDir: dir, homedir: home };

  const pending = cache.get(opts);
  await new Promise((resolve) => setTimeout(resolve, 10));
  const genBefore = cache.stats().generation;
  cache.invalidate('http-401');
  assert.equal(cache.stats().generation, genBefore + 1);
  release();

  const stale = await pending;
  assert.equal(stale.token, 'token-1', '调用方仍拿到自己那次加载的值');
  assert.equal(cache.stats().cached, false, '旧值绝不能进入缓存');

  const fresh = await cache.get(opts);
  assert.equal(calls, 2);
  assert.equal(fresh.token, 'token-2');
});

test('put 不递增 generation，invalidate 递增并清空缓存', async () => {
  const cache = createCredentialCache({
    load: async () => makeCreds('x'),
    fingerprint: () => 'sig',
  });
  await cache.get({});
  const gen = cache.stats().generation;
  cache.put(makeCreds('y'), {});
  assert.equal(cache.stats().generation, gen);
  assert.equal(cache.stats().cached, true);
  cache.invalidate('401');
  assert.equal(cache.stats().generation, gen + 1);
  assert.equal(cache.stats().cached, false);
  assert.equal(cache.stats().lastInvalidationReason, '401');
});

test('无可缓存真源时指纹为 null 且不缓存', async () => {
  const dir = tempDir();
  const home = tempDir('cred-home-');
  assert.equal(credentialFingerprint({ appDataDir: dir, homedir: home }), null);

  let calls = 0;
  const cache = createCredentialCache({
    load: async () => {
      calls += 1;
      return makeCreds('n');
    },
  });
  await cache.get({ appDataDir: dir, homedir: home });
  await cache.get({ appDataDir: dir, homedir: home });
  assert.equal(calls, 2);
  assert.equal(cache.stats().cached, false);
});

test('enabled=false 时完全直通（回滚开关语义）', async () => {
  const dir = tempDir();
  fs.writeFileSync(path.join(dir, 'auth-v2.dat'), 'blob');
  const home = tempDir('cred-home-');
  const { load, calls } = countingLoad();
  const cache = createCredentialCache({ load, enabled: false });
  const opts = { appDataDir: dir, homedir: home };
  await cache.get(opts);
  await cache.get(opts);
  assert.equal(calls.length, 2);
  assert.equal(cache.stats().mode, 'disabled');
});

test('超过 maxAgeMs 后重新加载（时钟注入）', async () => {
  const dir = tempDir();
  fs.writeFileSync(path.join(dir, 'auth-v2.dat'), 'blob');
  const home = tempDir('cred-home-');
  let clock = 1_000;
  const { load, calls } = countingLoad();
  const cache = createCredentialCache({ load, now: () => clock, maxAgeMs: 1_000 });
  const opts = { appDataDir: dir, homedir: home };

  await cache.get(opts);
  clock += 500;
  await cache.get(opts);
  assert.equal(calls.length, 1);
  clock += 600;
  await cache.get(opts);
  assert.equal(calls.length, 2);
});

test('指纹 v2 字段全集：路径/大小/mtime/ctime 都参与哈希', () => {
  const dir = tempDir();
  const file = path.join(dir, 'auth-v2.dat');
  fs.writeFileSync(file, 'blob');
  const home = tempDir('cred-home-');
  const base = credentialFingerprint({ appDataDir: dir, homedir: home });
  assert.equal(typeof base, 'string');
  assert.equal(base.length, 64);

  fs.appendFileSync(file, 'x');
  const grown = credentialFingerprint({ appDataDir: dir, homedir: home });
  assert.notEqual(grown, base);

  const other = tempDir();
  fs.writeFileSync(path.join(other, 'auth-v2.dat'), 'blobx');
  const moved = credentialFingerprint({ appDataDir: other, homedir: home });
  assert.notEqual(moved, grown, '路径不同则指纹必须不同');
});

test('QWENWORK_CREDENTIAL_FILE 优先于 appDataDir（与 credentials.js 顺序一致）', () => {
  const dir = tempDir();
  fs.writeFileSync(path.join(dir, 'auth-v2.dat'), 'app-data');
  const home = tempDir('cred-home-');
  const plain = path.join(home, 'plain.json');
  fs.writeFileSync(plain, '{}');

  const viaEnv = credentialFingerprint({
    homedir: home,
    env: { APPDATA: path.join(home, 'AppData', 'Roaming'), QWENWORK_CREDENTIAL_FILE: plain },
  });
  const viaFile = credentialFingerprint({
    appDataDir: dir,
    homedir: home,
    env: { QWENWORK_CREDENTIAL_FILE: plain },
  });
  assert.equal(typeof viaEnv, 'string');
  assert.equal(typeof viaFile, 'string');
  assert.notEqual(viaEnv, viaFile);
});
