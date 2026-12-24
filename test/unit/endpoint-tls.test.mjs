// VPC TLS relaxation must stay scoped to the single gateway hop.
// Backported from zcode-ai-connect (11-05); adapted so the assertions do not
// depend on the host process's NODE_TLS_REJECT_UNAUTHORIZED setting.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, rm, readFile, writeFile } from 'node:fs/promises';
import { createServer } from 'node:https';
import { tmpdir } from 'node:os';
import path from 'node:path';

import {
  relaxTlsForVpc,
  fetchWithoutTlsVerify,
  isTlsCertError,
} from '../../lib/endpoint.js';

let temp;
let tls;
let certDir;
let opensslAvailable = true;

try {
  temp = await mkdtemp(path.join(tmpdir(), 'qwen-tls-'));
  certDir = temp;
  execFileSync('openssl', [
    'req', '-x509', '-newkey', 'rsa:2048',
    '-keyout', path.join(certDir, 'key.pem'),
    '-out', path.join(certDir, 'cert.pem'),
    '-days', '1', '-nodes', '-subj', '/CN=localhost',
  ], { stdio: 'ignore' });
} catch {
  opensslAvailable = false;
}

after(async () => {
  if (tls) await new Promise((resolve) => tls.close(resolve));
  if (temp) await rm(temp, { recursive: true, force: true });
});

test('relaxTlsForVpc never disables TLS verification process-wide', async () => {
  const before = process.env.NODE_TLS_REJECT_UNAUTHORIZED;
  const prevCa = process.env.QWEN_VPC_CA_CERT;
  delete process.env.QWEN_VPC_CA_CERT;
  const originalFetch = globalThis.fetch;
  try {
    const vpc = relaxTlsForVpc('https://tenant.vpc.qwenwork.cn');
    const pub = relaxTlsForVpc('https://gateway.qwenwork.cn');
    assert.equal(process.env.NODE_TLS_REJECT_UNAUTHORIZED, before);
    assert.notEqual(pub, fetchWithoutTlsVerify, 'public cloud must not bypass TLS');
    assert.equal(vpc, fetchWithoutTlsVerify, 'VPC without QWEN_VPC_CA_CERT must get the scoped fetch');

    // Issue #19：非 VPC 分支不得在构造/获取时固化 globalThis.fetch 引用
    let called = 0;
    globalThis.fetch = async (url) => {
      called += 1;
      return new Response(String(url), { status: 200 });
    };
    const res = await pub('https://gateway.qwenwork.cn/ping');
    assert.equal(called, 1, 'public cloud proxy must dynamically resolve latest globalThis.fetch');
    assert.equal(await res.text(), 'https://gateway.qwenwork.cn/ping');
  } finally {
    globalThis.fetch = originalFetch;
    if (prevCa === undefined) delete process.env.QWEN_VPC_CA_CERT;
    else process.env.QWEN_VPC_CA_CERT = prevCa;
  }
});

test('QWEN_VPC_CA_CERT failure throws explicitly and never silently disables verification', async () => {
  const prevCa = process.env.QWEN_VPC_CA_CERT;
  try {
    const missingPath = path.join(tmpdir(), `missing-qwen-ca-${Date.now()}.pem`);
    process.env.QWEN_VPC_CA_CERT = missingPath;
    const missingFetch = relaxTlsForVpc('https://tenant.vpc.qwenwork.cn');
    assert.notEqual(missingFetch, fetchWithoutTlsVerify);
    await assert.rejects(
      () => missingFetch('https://127.0.0.1:1/up'),
      /QWEN_VPC_CA_CERT/,
    );

    if (temp) {
      const badPemPath = path.join(temp, 'bad-ca.pem');
      await writeFile(badPemPath, 'not a pem certificate', 'utf8');
      process.env.QWEN_VPC_CA_CERT = badPemPath;
      const badFetch = relaxTlsForVpc('https://tenant.vpc.qwenwork.cn');
      await assert.rejects(
        () => badFetch('https://127.0.0.1:1/up'),
        /QWEN_VPC_CA_CERT/,
      );
    }
  } finally {
    if (prevCa === undefined) delete process.env.QWEN_VPC_CA_CERT;
    else process.env.QWEN_VPC_CA_CERT = prevCa;
  }
});

test('QWEN_VPC_CA_CERT verifies against provided PEM when openssl is available', {
  skip: !opensslAvailable && 'openssl unavailable',
}, async () => {
  const prevCa = process.env.QWEN_VPC_CA_CERT;
  const [key, cert] = await Promise.all([
    readFile(path.join(certDir, 'key.pem')),
    readFile(path.join(certDir, 'cert.pem')),
  ]);
  const caServer = createServer({ key, cert }, (_req, res) => {
    res.writeHead(200, { 'content-type': 'text/plain' });
    res.end('ca-verified');
  });
  await new Promise((resolve) => caServer.listen(0, '127.0.0.1', resolve));
  try {
    process.env.QWEN_VPC_CA_CERT = path.join(certDir, 'cert.pem');
    const vpcFetch = relaxTlsForVpc('https://tenant.vpc.qwenwork.cn');
    const res = await vpcFetch(`https://localhost:${caServer.address().port}/ok`);
    assert.equal(res.status, 200);
    assert.equal(await res.text(), 'ca-verified');
  } finally {
    if (prevCa === undefined) delete process.env.QWEN_VPC_CA_CERT;
    else process.env.QWEN_VPC_CA_CERT = prevCa;
    await new Promise((resolve) => caServer.close(resolve));
  }
});

test('isTlsCertError recognizes direct, nested cause, and rejects non-TLS errors', () => {
  for (const code of [
    'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
    'SELF_SIGNED_CERT_IN_CHAIN',
    'DEPTH_ZERO_SELF_SIGNED_CERT',
    'CERT_HAS_EXPIRED',
    'ERR_TLS_CERT_ALTNAME_INVALID',
    'ERR_TLS_CERT_SIGNATURE_ALGORITHM_UNSUPPORTED',
  ]) {
    assert.equal(isTlsCertError(Object.assign(new Error('tls'), { code })), true, code);
    const wrapped = new TypeError('fetch failed', {
      cause: Object.assign(new Error('inner'), { code }),
    });
    assert.equal(isTlsCertError(wrapped), true, `wrapped ${code}`);
  }
  const cyclic = new Error('cycle');
  cyclic.cause = cyclic;
  assert.equal(isTlsCertError(cyclic), false);
  assert.equal(isTlsCertError(Object.assign(new Error('conn'), { code: 'ECONNREFUSED' })), false);
  assert.equal(isTlsCertError(null), false);
  assert.equal(isTlsCertError('CERT_HAS_EXPIRED'), false);
});

test('the scoped fetch reaches a self-signed gateway without touching global TLS', {
  skip: !opensslAvailable && 'openssl unavailable',
}, async () => {
  const before = process.env.NODE_TLS_REJECT_UNAUTHORIZED;
  const [key, cert] = await Promise.all([
    readFile(path.join(certDir, 'key.pem')),
    readFile(path.join(certDir, 'cert.pem')),
  ]);
  tls = createServer({ key, cert }, (_req, res) => {
    res.writeHead(418, { 'content-type': 'text/plain' });
    res.end('vpc-reached');
  });
  await new Promise((resolve) => tls.listen(0, '127.0.0.1', resolve));
  const url = `https://127.0.0.1:${tls.address().port}/up`;
  const res = await fetchWithoutTlsVerify(url, { method: 'POST', body: '{}' });
  assert.equal(res.status, 418);
  assert.equal(await res.text(), 'vpc-reached');
  assert.equal(process.env.NODE_TLS_REJECT_UNAUTHORIZED, before);
});
