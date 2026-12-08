import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  CREDENTIAL_FIELDS,
  USER_FIELDS,
  serializeCredentials,
  deserializeCredentials,
  handleMessage,
} from '../../lib/credential-worker.js';
import { createCredentialLoader } from '../../lib/credential-loader.js';

function tempDir(prefix = 'cred-rt-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function sampleCredentials() {
  return {
    schemaVersion: 2,
    token: 'eyJhbGciOiJIUzI1NiJ9.payload.sig',
    refreshToken: 'refresh-1',
    expiresAt: new Date('2026-12-08T10:00:00.000Z'),
    refreshTokenExpiresAt: new Date('2026-12-20T10:00:00.000Z'),
    user: {
      id: 'u1',
      name: '张三',
      username: 'zhangsan',
      email: 'z@example.com',
      tier: 'pro',
      planName: 'Pro',
      planId: 'plan-pro',
      isBiz: true,
      organizationId: 'org-1',
      organizationTags: ['a', 'b'],
      dataPolicyAgreed: true,
    },
    identityVersion: 3,
    loginMethod: 'desktop',
    refreshStrategy: 'auto',
    loginDeviceId: 'dev-1',
    loginTimestamp: 1_700_000_000_000,
    source: 'app-data',
    sourceFile: 'C:/Users/x/AppData/Roaming/QwenWorkCN/auth-v2.dat',
    appDataDir: 'C:/Users/x/AppData/Roaming/QwenWorkCN',
    masterKey: Buffer.from('0123456789abcdef', 'hex'),
  };
}

test('序列化白名单覆盖 credentials.js 的全部顶层字段', () => {
  const serialized = serializeCredentials(sampleCredentials());
  assert.deepEqual(Object.keys(serialized), [...CREDENTIAL_FIELDS]);
  assert.equal(serialized.masterKey, Buffer.from('0123456789abcdef', 'hex').toString('base64'));
  assert.equal(serialized.expiresAt, Date.parse('2026-12-08T10:00:00.000Z'));
  assert.deepEqual(Object.keys(serialized.user), [...USER_FIELDS]);
  // 跨线程必须可结构化克隆：不允许出现函数/Buffer/Date 实例。
  assert.doesNotThrow(() => structuredClone(serialized));
});

test('deserialize(serialize(x)) 语义等价（Date / Buffer / user 复原）', () => {
  const original = sampleCredentials();
  const restored = deserializeCredentials(serializeCredentials(original));
  assert.ok(restored.expiresAt instanceof Date);
  assert.equal(restored.expiresAt.getTime(), original.expiresAt.getTime());
  assert.ok(restored.refreshTokenExpiresAt instanceof Date);
  assert.ok(Buffer.isBuffer(restored.masterKey));
  assert.equal(restored.masterKey.toString('hex'), '0123456789abcdef');
  assert.deepEqual(restored.user, original.user);
  assert.notEqual(restored.user.organizationTags, original.user.organizationTags, '数组应复制');
  assert.equal(restored.token, original.token);
  assert.equal(restored.sourceFile, original.sourceFile);
});

test('未知字段被丢弃，缺失字段补 null（白名单封闭）', () => {
  const restored = deserializeCredentials({
    token: 't',
    evil: 'should-not-survive',
    user: { id: 'u', extra: 'nope' },
  });
  assert.equal(restored.token, 't');
  assert.equal(restored.evil, undefined);
  assert.equal(restored.user.extra, undefined);
  assert.equal(restored.refreshToken, null);
  assert.equal(restored.masterKey, null);
});

test('handleMessage 失败返回 ok:false 且带 name/code/message（永不抛）', async () => {
  const empty = tempDir();
  const response = await handleMessage({ id: 7, opts: { appDataDir: empty } });
  assert.equal(response.id, 7);
  assert.equal(response.ok, false);
  assert.equal(typeof response.error.name, 'string');
  assert.equal(typeof response.error.code, 'string');
  assert.equal(typeof response.error.message, 'string');
});

test('handleMessage 成功回包可反序列化', async () => {
  const response = { id: 1, ok: true, credentials: serializeCredentials(sampleCredentials()) };
  const restored = deserializeCredentials(response.credentials);
  assert.equal(restored.user.name, '张三');
});

/* ------------------------------------------------------------------ *
 * loader 生命周期（§3.1.4）：全部用假 worker，不碰真实 worker 线程。
 * ------------------------------------------------------------------ */

class FakeWorker {
  constructor(name, behavior) {
    this.name = name;
    this.behavior = behavior;
    this.listeners = { message: [], error: [], exit: [] };
    this.terminated = false;
    this.unrefed = false;
  }

  on(event, fn) {
    this.listeners[event].push(fn);
    return this;
  }

  postMessage(message) {
    this.behavior(message, this);
  }

  terminate() {
    this.terminated = true;
    return Promise.resolve(0);
  }

  ref() {
    this.unrefed = false;
  }

  unref() {
    this.unrefed = true;
  }

  emit(event, ...args) {
    for (const fn of this.listeners[event]) fn(...args);
  }
}

function replyOk(worker, message, creds) {
  setTimeout(() => worker.emit('message', {
    id: message.id,
    ok: true,
    credentials: serializeCredentials(creds ?? sampleCredentials()),
  }), 0);
}

test('worker 启动失败 → 降级 inline，只 warn 一次，不抛', async () => {
  const warnings = [];
  let inlineCalls = 0;
  const loader = createCredentialLoader({
    createWorker: () => {
      throw new Error('worker_threads disabled');
    },
    loadInline: async () => {
      inlineCalls += 1;
      return sampleCredentials();
    },
    logger: { warn: (msg) => warnings.push(msg) },
  });

  const first = await loader.load({});
  const second = await loader.load({});
  assert.equal(first.token, sampleCredentials().token);
  assert.equal(second.token, sampleCredentials().token);
  assert.equal(inlineCalls, 2);
  assert.equal(warnings.length, 1, 'warning 只报一次');
  assert.equal(loader.stats().mode, 'inline');
});

test('正常路径：worker 回包被反序列化，空闲 unref 不 terminate', async () => {
  let created = null;
  const loader = createCredentialLoader({
    idleMs: 5,
    createWorker: () => {
      created = new FakeWorker('w1', (msg, worker) => replyOk(worker, msg));
      return created;
    },
    loadInline: async () => {
      throw new Error('不应走 inline');
    },
  });

  const creds = await loader.load({ appDataDir: 'X' });
  assert.equal(creds.token, sampleCredentials().token);
  assert.ok(creds.expiresAt instanceof Date);
  assert.equal(loader.stats().starts, 1);
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(created.unrefed, true, '空闲后应 unref');
  assert.equal(created.terminated, false, '空闲不得 terminate');
  loader.dispose();
});

test('worker 单请求超时 → terminate + 重建一次后成功', async () => {
  const workers = [];
  const loader = createCredentialLoader({
    idleMs: 5,
    requestTimeoutMs: 20,
    maxRestarts: 1,
    createWorker: () => {
      const index = workers.length;
      const worker = new FakeWorker(`w${index}`, (msg, w) => {
        if (index === 0) return; // 第一个 worker 永不回包
        replyOk(w, msg);
      });
      workers.push(worker);
      return worker;
    },
    loadInline: async () => {
      throw new Error('不应走 inline');
    },
  });

  const creds = await loader.load({});
  assert.equal(creds.token, sampleCredentials().token);
  assert.equal(workers.length, 2, '应重建一次');
  assert.equal(workers[0].terminated, true, '超时 worker 必须 terminate');
  const stats = loader.stats();
  assert.equal(stats.restarts, 1);
  assert.equal(stats.timeouts, 1);
  assert.equal(stats.mode, 'worker');
  loader.dispose();
});

test('连续两次超时 → inline-degraded，本次改走 inline', async () => {
  let inlineCalls = 0;
  const workers = [];
  const loader = createCredentialLoader({
    idleMs: 5,
    requestTimeoutMs: 15,
    maxRestarts: 1,
    createWorker: () => {
      const worker = new FakeWorker(`w${workers.length}`, () => {});
      workers.push(worker);
      return worker;
    },
    loadInline: async () => {
      inlineCalls += 1;
      return { ...sampleCredentials(), token: 'inline-token' };
    },
  });

  const creds = await loader.load({});
  assert.equal(creds.token, 'inline-token');
  assert.equal(inlineCalls, 1);
  assert.equal(workers.length, 2, '只重建一次');
  assert.ok(workers.every((w) => w.terminated === true));
  assert.equal(loader.stats().mode, 'inline-degraded');
  loader.dispose();
});

test('worker exit → 拒绝所有 pending；下次调用重建', async () => {
  const workers = [];
  const loader = createCredentialLoader({
    idleMs: 5,
    createWorker: () => {
      const index = workers.length;
      const worker = new FakeWorker(`w${index}`, (msg, w) => {
        if (index === 0) {
          setTimeout(() => w.emit('exit', 1), 0);
          return;
        }
        replyOk(w, msg);
      });
      workers.push(worker);
      return worker;
    },
    loadInline: async () => {
      throw new Error('不应走 inline');
    },
  });

  await assert.rejects(loader.load({}), (error) => error.code === 'CREDENTIAL_WORKER_EXIT');
  assert.equal(loader.stats().pending, 0, 'pending 必须被清空');
  assert.equal(loader.stats().exits, 1);

  const creds = await loader.load({});
  assert.equal(creds.token, sampleCredentials().token);
  assert.equal(workers.length, 2, '下次调用应重建 worker');
  loader.dispose();
});

test('dispose 幂等：之后一律 inline，pending 被拒', async () => {
  let inlineCalls = 0;
  const workers = [];
  const loader = createCredentialLoader({
    idleMs: 5,
    createWorker: () => {
      const worker = new FakeWorker(`w${workers.length}`, () => {});
      workers.push(worker);
      return worker;
    },
    loadInline: async () => {
      inlineCalls += 1;
      return sampleCredentials();
    },
  });

  const pending = loader.load({});
  await new Promise((resolve) => setTimeout(resolve, 5));
  loader.dispose();
  await assert.rejects(pending, (error) => error.code === 'CREDENTIAL_WORKER_DISPOSED');
  loader.dispose();
  assert.equal(workers[0].terminated, true);

  const creds = await loader.load({});
  assert.equal(creds.token, sampleCredentials().token);
  assert.equal(inlineCalls, 1);
  assert.equal(loader.stats().mode, 'disposed');
});

test('enabled=false（QWEN_CONNECT_CRED_INLINE=1 语义）完全不建 worker', async () => {
  let createdCount = 0;
  const loader = createCredentialLoader({
    enabled: false,
    createWorker: () => {
      createdCount += 1;
      return new FakeWorker('nope', () => {});
    },
    loadInline: async () => sampleCredentials(),
  });
  await loader.load({});
  assert.equal(createdCount, 0);
  assert.equal(loader.stats().mode, 'inline');
});
