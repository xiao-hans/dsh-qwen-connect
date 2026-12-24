// Wave 1A 离线单测：多站点、企业专属域名、PKCE/PAT/多身份与多源凭据（做法 2）。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { ErrorCode, isQwenAuthError } from '../../lib/errors.js';
import {
  SITE_CN,
  SITE_INTL,
  SITE_IDS,
  DEFAULT_CONTEXT_WINDOW,
  DEFAULT_MAX_OUTPUT_TOKENS,
  HARD_MAX_OUTPUT_TOKENS,
  SITES,
  parseSiteId,
  normalizeSiteId,
  isKnownSite,
  siteOf,
  siteIdOfProvider,
  normalizeGatewayOrigin,
} from '../../lib/sites.js';
import {
  DESKTOP_CLIENT_REQUEST_SOURCE,
  resolveDeviceType,
  buildGatewayClientHeaders,
  buildMaasRequestHeaders,
} from '../../lib/site-headers.js';
import {
  resolveGatewayEndpoint,
  isVpcEndpoint,
  relaxTlsForVpc,
  fetchWithoutTlsVerify,
} from '../../lib/endpoint.js';
import {
  settingsFilePath,
  loadModelPreferences,
  saveModelPreferences,
  loadSiteModelPreferences,
  saveSiteModelPreferences,
  isDesktopReusePaused,
  setDesktopReusePaused,
  resetSettingsStore,
} from '../../lib/settings-store.js';
import {
  CREDENTIAL_SCHEMA_VERSION,
  decodeJwtPayload,
  normalizeManagedCredential,
  deriveIdentityScopeKey,
  computeRefreshSkewMs,
  isManagedTokenExpired,
  getOrCreateMachineId,
  resolveSiteCredentialPath,
  FileCredentialStore,
  DshCredentialStore,
} from '../../lib/credential-store.js';
import {
  PAT_EXCHANGE_PATH,
  MANAGED_REFRESH_PATH,
  resolveTokenExpiries,
  createPkce,
  buildAuthUrl,
  pollDeviceToken,
  credentialFromPollPayload,
  createDeviceLoginSession,
  exchangePersonalAccessToken,
  buildManagedRefreshBody,
  parseManagedRefreshResponse,
  refreshManagedDeviceToken,
} from '../../lib/device-auth.js';
import {
  AUTH_IDENTITIES_PATH,
  AUTH_SWITCH_PATH,
  ACCOUNT_CONTEXT_PATH,
  parseIdentitiesPayload,
  fetchAuthIdentities,
  switchAuthIdentity,
  parseAccountIdentitySnapshot,
  fetchAccountIdentity,
} from '../../lib/identities.js';
import { createSiteAuthManager } from '../../lib/site-auth.js';
import { apiGet } from '../../lib/rest.js';
import { getValidToken, resetRefreshGuard } from '../../lib/auth.js';
import { encryptV10, AUTH_V2_FILE } from '../../lib/credentials.js';

function makeJwt(payload) {
  const header = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url');
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
  return `${header}.${body}.sig`;
}

function jsonRes(body, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    text: async () => (typeof body === 'string' ? body : JSON.stringify(body)),
  };
}

function withTempDir(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-multisite-'));
  const prev = process.env.QWEN_CONNECT_DATA_DIR;
  process.env.QWEN_CONNECT_DATA_DIR = dir;
  resetSettingsStore();
  const cleanup = () => {
    if (prev === undefined) delete process.env.QWEN_CONNECT_DATA_DIR;
    else process.env.QWEN_CONNECT_DATA_DIR = prev;
    resetSettingsStore();
    fs.rmSync(dir, { recursive: true, force: true });
  };
  try {
    const out = fn(dir);
    if (out && typeof out.then === 'function') {
      return out.finally(cleanup);
    }
    cleanup();
    return out;
  } catch (err) {
    cleanup();
    throw err;
  }
}

function createMemoryStore() {
  const data = new Map();
  return {
    data,
    writes: [],
    clears: [],
    async read(siteId) {
      return data.has(siteId) ? structuredClone(data.get(siteId)) : null;
    },
    async write(siteId, cred) {
      const normalized = normalizeManagedCredential(cred, siteId);
      data.set(siteId, structuredClone(normalized));
      this.writes.push({ siteId, cred: structuredClone(normalized) });
      return normalized;
    },
    async update(siteId, mutate) {
      const current = data.has(siteId) ? structuredClone(data.get(siteId)) : null;
      const next = await mutate(current);
      if (next == null) {
        data.delete(siteId);
        this.clears.push(siteId);
        return null;
      }
      return this.write(siteId, next);
    },
    async clear(siteId) {
      data.delete(siteId);
      this.clears.push(siteId);
    },
  };
}

// ---------------------------------------------------------------------------
// 1. errors.js & sites.js
// ---------------------------------------------------------------------------

test('ErrorCode includes all Wave 1A error codes', () => {
  for (const code of [
    'INVALID_GATEWAY_ORIGIN',
    'PAT_INVALID',
    'LOGIN_TIMEOUT',
    'MAAS_MINT_FAILED',
    'CATALOG_SCHEMA_INVALID',
    'SSE_OVERFLOW',
    'TLS_CERTIFICATE',
    'SCHEMA_INVALID',
  ]) {
    assert.equal(ErrorCode[code], code);
  }
});

test('sites constants, aliases, provider mapping, and immutability', () => {
  assert.deepEqual(SITE_IDS, ['cn', 'intl']);
  assert.equal(DEFAULT_CONTEXT_WINDOW, 1_000_000);
  assert.equal(DEFAULT_MAX_OUTPUT_TOKENS, 131_072);
  assert.equal(HARD_MAX_OUTPUT_TOKENS, 393_216);
  assert.equal(Object.isFrozen(SITES), true);
  assert.equal(Object.isFrozen(SITES.cn), true);
  assert.equal(Object.isFrozen(SITES.intl), true);

  assert.equal(SITES.cn.gateway, 'https://gateway.qwenwork.cn');
  assert.equal(SITES.cn.billing, 'https://qwenwork.cn');
  assert.equal(SITES.cn.clientId, 'e883ade2-e6e3-4d6d-adf7-f92ceff5fdcb');
  assert.equal(SITES.cn.redirectUri, 'qwenwork-cn://');
  assert.equal(SITES.cn.credentialFile, 'qwenwork-desktop.json');
  assert.equal(SITES.cn.envCredentialFile, 'QWENWORK_CREDENTIAL_FILE');

  assert.equal(SITES.intl.gateway, 'https://gateway.qwenwork.ai');
  assert.equal(SITES.intl.billing, 'https://qwenwork.ai');
  assert.equal(SITES.intl.clientId, 'cc65e5fc-05bd-4f5d-a4e8-0df19aa3d75a');
  assert.equal(SITES.intl.redirectUri, 'qwenwork://');
  assert.equal(SITES.intl.credentialFile, 'qwenwork-global.json');
  assert.equal(SITES.intl.envCredentialFile, 'QWENWORK_INTL_CREDENTIAL_FILE');

  for (const a of ['cn', 'china', 'qwenwork', 'qwenwork-cn', ' QWENWORK ']) {
    assert.equal(parseSiteId(a), SITE_CN);
    assert.equal(isKnownSite(a), true);
  }
  for (const a of ['intl', 'global', 'ai', 'international', 'qwenwork-intl', 'qwenwork-global']) {
    assert.equal(parseSiteId(a), SITE_INTL);
    assert.equal(isKnownSite(a), true);
  }
  assert.equal(parseSiteId('mars'), undefined);
  assert.equal(normalizeSiteId('mars', SITE_INTL), SITE_INTL);
  assert.equal(isKnownSite('mars'), false);
  assert.equal(siteOf('global').id, SITE_INTL);
  assert.throws(() => siteOf('mars'), RangeError);

  assert.equal(siteIdOfProvider('qwenwork'), SITE_CN);
  assert.equal(siteIdOfProvider('llm-qwenwork'), SITE_CN);
  assert.equal(siteIdOfProvider('qwenwork-intl'), SITE_INTL);
  assert.equal(siteIdOfProvider('llm-qwenwork-intl'), SITE_INTL);
  assert.equal(siteIdOfProvider('other-provider'), undefined);
});

test('normalizeGatewayOrigin accepts valid origins and rejects unsafe or malformed values', () => {
  assert.equal(normalizeGatewayOrigin(undefined), undefined);
  assert.equal(normalizeGatewayOrigin(null), undefined);
  assert.equal(normalizeGatewayOrigin(''), undefined);
  assert.equal(normalizeGatewayOrigin('   \t  '), undefined);

  assert.equal(normalizeGatewayOrigin('corp.example.com'), 'https://corp.example.com');
  assert.equal(normalizeGatewayOrigin('https://corp.example.com/'), 'https://corp.example.com');
  assert.equal(normalizeGatewayOrigin('https://CORP.Example.com:8443/'), 'https://corp.example.com:8443');
  assert.equal(normalizeGatewayOrigin('https://[::1]:9443'), 'https://[::1]:9443');

  const invalidCases = [
    123,
    'http://corp.example.com',
    'ftp://corp.example.com',
    'javascript:alert(1)',
    'data:text/html,hi',
    'https://user:pass@corp.example.com',
    'https://@corp.example.com',
    'https://corp.example.com/api',
    'https://corp.example.com?x=1',
    'https://corp.example.com?',
    'https://corp.example.com#frag',
    'https://corp.example.com#',
    'https://corp example.com',
    'https://corp.example.com\r\nX-Evil: 1',
    'https://corp.example.com\x00',
    'https://bad_host.example.com',
    'https://a..b.example.com',
    'https://',
  ];
  for (const raw of invalidCases) {
    assert.throws(
      () => normalizeGatewayOrigin(raw),
      (err) => isQwenAuthError(err) && err.code === ErrorCode.INVALID_GATEWAY_ORIGIN,
      `expected INVALID_GATEWAY_ORIGIN for ${JSON.stringify(raw)}`,
    );
  }
});

// ---------------------------------------------------------------------------
// 2. site-headers.js
// ---------------------------------------------------------------------------

test('site-headers builds gateway and MaaS headers properly', () => {
  assert.equal(DESKTOP_CLIENT_REQUEST_SOURCE, 'qwenwork_desktop');
  assert.equal(resolveDeviceType('win32'), 'windows');
  assert.equal(resolveDeviceType('darwin'), 'macos');
  assert.equal(resolveDeviceType('linux'), 'linux');
  assert.equal(resolveDeviceType('freebsd'), 'unknown');

  const gw = buildGatewayClientHeaders(SITES.intl, {
    token: 'tok-abc',
    platform: 'linux',
    arch: 'arm64',
    requestId: 'req-1',
    extraHeaders: { 'X-Custom': 'yes', Skip: undefined },
  });
  assert.equal(gw.Accept, 'application/json');
  assert.equal(gw['User-Agent'], `qwenwork/${SITES.intl.appVersion}`);
  assert.equal(gw['X-QwenWork-Version'], SITES.intl.appVersion);
  assert.equal(gw['X-QwenWork-Release-Version'], SITES.intl.appReleaseVersion);
  assert.equal(gw['X-QwenWork-Build'], SITES.intl.appBuild);
  assert.equal(gw['X-QwenWork-Platform'], 'linux');
  assert.equal(gw['X-QwenWork-Arch'], 'arm64');
  assert.equal(gw['X-QwenWork-Channel'], 'stable');
  assert.equal(gw['X-QwenWork-App-Mode'], 'general');
  assert.equal(gw.Authorization, 'Bearer tok-abc');
  assert.equal(gw['X-Request-Id'], 'req-1');
  assert.equal(gw['X-Custom'], 'yes');
  assert.equal('Skip' in gw, false);

  const maas = buildMaasRequestHeaders({
    token: 'maas-tok',
    sessionId: 'sess-1',
    requestSetId: 'set-1',
    taskType: 'chat',
  });
  assert.equal(maas.Authorization, 'Bearer maas-tok');
  assert.equal(maas['x-session-id'], 'sess-1');
  assert.equal(maas['x-mm-request-set'], 'set-1');
  assert.equal(maas['x-mm-client-request-task-type'], 'chat');
  assert.equal(maas['x-mm-client-request-source'], 'qwenwork_desktop');
  assert.match(maas['x-mm-client-request-id'], /^[0-9a-f-]{36}$/i);
  assert.match(maas['x-mm-client-trace-id'], /^[0-9a-f]{32}$/i);
});

// ---------------------------------------------------------------------------
// 3. endpoint.js
// ---------------------------------------------------------------------------

test('resolveGatewayEndpoint respects gatewayOrigin > VPC iss > site default without throwing', () => {
  const vpcJwt = makeJwt({ iss: 'https://acme.vpc.qwenwork.cn/realms/qwenwork' });
  const pubJwt = makeJwt({ iss: 'https://auth.qwenwork.cn/realms/qwenwork' });

  assert.equal(
    resolveGatewayEndpoint({ gatewayOrigin: 'https://custom.corp.example/', token: vpcJwt }, SITE_CN),
    'https://custom.corp.example',
  );
  assert.equal(
    resolveGatewayEndpoint({ gatewayOrigin: 'http://invalid.example', token: vpcJwt }, SITE_CN),
    'https://acme.vpc.qwenwork.cn',
  );
  assert.equal(
    resolveGatewayEndpoint({ gatewayOrigin: 'not valid url', token: pubJwt }, SITE_INTL),
    'https://gateway.qwenwork.ai',
  );
  assert.equal(resolveGatewayEndpoint({ token: pubJwt }, SITE_CN), 'https://gateway.qwenwork.cn');
  assert.equal(resolveGatewayEndpoint(null, SITE_INTL), 'https://gateway.qwenwork.ai');
});

test('isVpcEndpoint supports custom domains only when QWEN_VPC_CA_CERT or QWEN_VPC_INSECURE_TLS=1', () => {
  const prevCa = process.env.QWEN_VPC_CA_CERT;
  const prevInsecure = process.env.QWEN_VPC_INSECURE_TLS;
  delete process.env.QWEN_VPC_CA_CERT;
  delete process.env.QWEN_VPC_INSECURE_TLS;
  try {
    assert.equal(isVpcEndpoint('https://tenant.vpc.qwenwork.cn'), true);
    assert.equal(isVpcEndpoint('https://custom.corp.example'), false);
    assert.equal(isVpcEndpoint('https://gateway.qwenwork.cn'), false);
    assert.equal(isVpcEndpoint('https://gateway.qwenwork.ai'), false);

    process.env.QWEN_VPC_INSECURE_TLS = '1';
    assert.equal(isVpcEndpoint('https://custom.corp.example'), true);
    assert.equal(isVpcEndpoint('https://gateway.qwenwork.cn'), false);
    assert.equal(isVpcEndpoint('https://gateway.qwenwork.ai'), false);
    assert.equal(relaxTlsForVpc('https://custom.corp.example'), fetchWithoutTlsVerify);
  } finally {
    if (prevCa === undefined) delete process.env.QWEN_VPC_CA_CERT;
    else process.env.QWEN_VPC_CA_CERT = prevCa;
    if (prevInsecure === undefined) delete process.env.QWEN_VPC_INSECURE_TLS;
    else process.env.QWEN_VPC_INSECURE_TLS = prevInsecure;
  }
});

// ---------------------------------------------------------------------------
// 4. settings-store.js
// ---------------------------------------------------------------------------

test('settings-store supports per-site prefs and desktopReusePaused with cn legacy sync', () => {
  withTempDir(() => {
    assert.equal(isDesktopReusePaused(SITE_CN), false);
    const paused = setDesktopReusePaused(SITE_CN, true);
    assert.deepEqual(paused, { paused: true, persisted: true });
    assert.equal(isDesktopReusePaused(SITE_CN), true);

    saveSiteModelPreferences(SITE_CN, { defaultModel: 'pro', disabledModels: ['flash', 'flash'] });
    saveSiteModelPreferences(SITE_INTL, { defaultModel: 'intl-max', disabledModels: ['intl-lite'] });

    resetSettingsStore();
    assert.equal(isDesktopReusePaused(SITE_CN), true);
    assert.deepEqual(loadModelPreferences(), { disabled: ['flash'], defaultModel: 'pro' });
    assert.deepEqual(loadSiteModelPreferences(SITE_CN), { disabled: ['flash'], defaultModel: 'pro' });
    assert.deepEqual(loadSiteModelPreferences(SITE_INTL), { disabled: ['intl-lite'], defaultModel: 'intl-max' });

    const raw = JSON.parse(fs.readFileSync(settingsFilePath(), 'utf8'));
    assert.equal(raw.defaultModel, 'pro');
    assert.deepEqual(raw.disabledModels, ['flash']);
    assert.equal(raw.defaultModelBySite.cn, 'pro');
    assert.equal(raw.defaultModelBySite.intl, 'intl-max');
    assert.deepEqual(raw.disabledModelsBySite.intl, ['intl-lite']);
    assert.equal(raw.desktopReusePaused.cn, true);

    // 经旧 API 更新 cn，应同步到 cn 站点层且不污染 intl
    saveModelPreferences({ defaultModel: null, disabledModels: ['mini'] });
    assert.deepEqual(loadSiteModelPreferences(SITE_CN), { disabled: ['mini'], defaultModel: null });
    assert.deepEqual(loadSiteModelPreferences(SITE_INTL), { disabled: ['intl-lite'], defaultModel: 'intl-max' });
  });
});

// ---------------------------------------------------------------------------
// 5. credential-store.js
// ---------------------------------------------------------------------------

test('credential-store helpers: schema, scope key, refresh skew, expiry, machineId, path', () => {
  withTempDir((dir) => {
    assert.equal(CREDENTIAL_SCHEMA_VERSION, 3);
    const jwt = makeJwt({ sub: 'u1', iss: 'https://acme.vpc.qwenwork.cn', exp: Math.floor(Date.now() / 1000) + 3600 });
    assert.equal(decodeJwtPayload(jwt).sub, 'u1');

    const cred = normalizeManagedCredential(
      {
        token: jwt,
        refreshToken: 'rt-1',
        loginMethod: 'enterprise-domain',
        gatewayOrigin: 'https://corp.example.com/',
        accountTarget: 'biz',
        teamId: 'team-9',
        user: { id: 'u1', organizationId: 'org-9', name: 'Alice' },
        createdAt: '2026-01-01T00:00:00.000Z',
        expiresAt: '2026-01-11T00:00:00.000Z',
      },
      SITE_INTL,
    );
    assert.equal(cred.schemaVersion, 3);
    assert.equal(cred.siteId, SITE_INTL);
    assert.equal(cred.gatewayOrigin, 'https://corp.example.com');
    assert.equal(
      deriveIdentityScopeKey(cred, cred.gatewayOrigin),
      'v2:["https://corp.example.com","biz","u1","org-9"]',
    );

    // 10 天生命周期的 30% = 72h → 钳制到 48h
    assert.equal(computeRefreshSkewMs(cred), 48 * 60 * 60_000);
    // 100s 生命周期的 30% = 30s → 钳制到 minSkewMs 60s
    assert.equal(
      computeRefreshSkewMs({
        createdAt: '2026-01-01T00:00:00.000Z',
        expiresAt: '2026-01-01T00:01:40.000Z',
      }),
      60_000,
    );
    assert.equal(
      isManagedTokenExpired(cred, 60_000, Date.parse('2026-01-10T23:58:00.000Z')),
      false,
    );
    assert.equal(
      isManagedTokenExpired(cred, 60_000, Date.parse('2026-01-10T23:59:30.000Z')),
      true,
    );

    assert.throws(
      () => normalizeManagedCredential({ token: 't', loginMethod: 'bad-method' }, SITE_CN),
      (e) => e.code === ErrorCode.SCHEMA_INVALID,
    );
    assert.throws(
      () => normalizeManagedCredential({ token: 't', gatewayOrigin: 'http://insecure.example' }, SITE_CN),
      (e) => e.code === ErrorCode.INVALID_GATEWAY_ORIGIN,
    );

    const midPath = path.join(dir, 'mid');
    const id1 = getOrCreateMachineId(midPath);
    const id2 = getOrCreateMachineId(midPath);
    assert.equal(id1, id2);
    assert.match(id1, /^[0-9a-f-]{36}$/i);

    assert.equal(
      resolveSiteCredentialPath(SITE_INTL, undefined, { QWENWORK_INTL_CREDENTIAL_FILE: path.join(dir, 'env.json') }, dir),
      path.resolve(path.join(dir, 'env.json')),
    );
    assert.equal(
      resolveSiteCredentialPath(SITE_CN, path.join(dir, 'exp.json'), { QWENWORK_CREDENTIAL_FILE: path.join(dir, 'env.json') }, dir),
      path.resolve(path.join(dir, 'exp.json')),
    );
    assert.equal(
      resolveSiteCredentialPath(SITE_INTL, undefined, {}, dir),
      path.resolve(path.join(dir, 'qwenwork-global.json')),
    );
  });
});

test('FileCredentialStore serializes writes, preserves atomic integrity, and throws SCHEMA_INVALID on corruption', async () => {
  await withTempDir(async (dir) => {
    const file = path.join(dir, 'cn.json');
    const store = new FileCredentialStore({ pathForSite: () => file });
    assert.equal(await store.read(SITE_CN), null);

    await Promise.all([
      store.write(SITE_CN, { token: 'tok-1', loginMethod: 'device-flow' }),
      store.update(SITE_CN, (cur) => ({ ...cur, token: `${cur.token}-u1` })),
      store.update(SITE_CN, (cur) => ({ ...cur, token: `${cur.token}-u2` })),
    ]);
    const final = await store.read(SITE_CN);
    assert.equal(final.token, 'tok-1-u1-u2');
    assert.deepEqual(fs.readdirSync(dir).filter((f) => f.includes('.tmp')), []);

    fs.writeFileSync(file, '{broken-json', 'utf8');
    await assert.rejects(
      () => store.read(SITE_CN),
      (e) => isQwenAuthError(e) && e.code === ErrorCode.SCHEMA_INVALID,
    );

    await store.clear(SITE_CN);
    assert.equal(await store.read(SITE_CN), null);
  });
});

test('DshCredentialStore delegates to host ctx.credentials when available and falls back only when absent', async () => {
  await withTempDir(async (dir) => {
    const records = new Map();
    const hostSvc = {
      async readRecord(key) {
        return records.get(key);
      },
      async modifyRecord(key, updater) {
        const next = updater(records.get(key));
        if (next === undefined) records.delete(key);
        else records.set(key, next);
      },
      async deleteRecord(key) {
        records.delete(key);
      },
    };
    const standalone = new FileCredentialStore({ pathForSite: (s) => path.join(dir, `${s}.json`) });
    let activeHost = hostSvc;
    const store = new DshCredentialStore(() => activeHost, standalone);

    await store.write(SITE_INTL, { token: 'host-tok', loginMethod: 'pat' });
    assert.equal(records.get('llm-qwenwork/intl').kind, 'grant');
    assert.equal(fs.existsSync(path.join(dir, 'intl.json')), false, 'must not write standalone when host exists');
    assert.equal((await store.read(SITE_INTL)).token, 'host-tok');

    await store.update(SITE_INTL, (cur) => ({ ...cur, token: 'host-tok-2' }));
    assert.equal((await store.read(SITE_INTL)).token, 'host-tok-2');

    // 损坏记录抛 SCHEMA_INVALID
    records.set('llm-qwenwork/intl', { kind: 'grant', payload: { noToken: true } });
    await assert.rejects(
      () => store.read(SITE_INTL),
      (e) => isQwenAuthError(e) && e.code === ErrorCode.SCHEMA_INVALID,
    );

    await store.clear(SITE_INTL);
    assert.equal(records.has('llm-qwenwork/intl'), false);

    // 宿主返回 undefined → 回退 standalone
    activeHost = undefined;
    await store.write(SITE_CN, { token: 'file-tok', loginMethod: 'device-flow' });
    assert.equal((await standalone.read(SITE_CN)).token, 'file-tok');
    assert.equal((await store.read(SITE_CN)).token, 'file-tok');
  });
});

// ---------------------------------------------------------------------------
// 6. device-auth.js
// ---------------------------------------------------------------------------

test('PKCE authUrl, pollDeviceToken verification/404/timeout/abort, and enterprise domain session', async () => {
  await withTempDir(async (dir) => {
    const pkce = createPkce();
    const expectedChallenge = crypto.createHash('sha256').update(pkce.verifier).digest('base64url');
    assert.equal(pkce.challenge, expectedChallenge);
    assert.equal(pkce.challengeMethod, 'S256');
    assert.match(pkce.nonce, /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i);
    assert.ok(pkce.verifier.length >= 43);

    const authUrl = buildAuthUrl({
      siteId: SITE_INTL,
      challenge: pkce.challenge,
      nonce: pkce.nonce,
      machineId: 'mid-1',
    });
    const parsed = new URL(authUrl);
    assert.equal(parsed.origin, 'https://gateway.qwenwork.ai');
    assert.equal(parsed.pathname, '/device/selectAccounts');
    assert.equal(parsed.searchParams.get('nonce'), pkce.nonce);
    assert.equal(parsed.searchParams.get('challenge'), pkce.challenge);
    assert.equal(parsed.searchParams.get('challenge_method'), 'S256');
    assert.equal(parsed.searchParams.get('client_id'), SITES.intl.clientId);
    assert.equal(parsed.searchParams.get('redirect_uri'), SITES.intl.redirectUri);
    assert.equal(parsed.searchParams.get('app_mode'), null);
    assert.equal(parsed.searchParams.get('machine_id'), 'mid-1');

    // CN 默认走 gateway.qwenwork.cn、含 redirect_uri、无 app_mode、缺失 machineId 自动补非空值
    const cnDefaultUrl = new URL(
      buildAuthUrl({
        siteId: SITE_CN,
        challenge: pkce.challenge,
        nonce: pkce.nonce,
      }),
    );
    assert.equal(cnDefaultUrl.origin, 'https://gateway.qwenwork.cn');
    assert.equal(cnDefaultUrl.searchParams.get('redirect_uri'), SITES.cn.redirectUri);
    assert.equal(cnDefaultUrl.searchParams.get('app_mode'), null);
    assert.ok((cnDefaultUrl.searchParams.get('machine_id') ?? '').length > 0);

    // 显式传公有云 gateway base 仍保留 redirect_uri
    const cnExplicitGatewayUrl = new URL(
      buildAuthUrl({
        siteId: SITE_CN,
        challenge: pkce.challenge,
        nonce: pkce.nonce,
        machineId: 'mid-cn',
        base: SITES.cn.gateway,
      }),
    );
    assert.equal(cnExplicitGatewayUrl.origin, SITES.cn.gateway);
    assert.equal(cnExplicitGatewayUrl.searchParams.get('redirect_uri'), SITES.cn.redirectUri);
    assert.equal(cnExplicitGatewayUrl.searchParams.get('app_mode'), null);

    // 404 → 200 空对象 pending → 瞬态 503 → 瞬态网络错误 → 200 PKCE 匹配返回
    let polls = 0;
    const pollUrls = [];
    const body = await pollDeviceToken({
      siteId: SITE_CN,
      nonce: pkce.nonce,
      verifier: pkce.verifier,
      intervalMs: 5,
      timeoutMs: 1000,
      fetchImpl: async (url) => {
        polls += 1;
        pollUrls.push(new URL(url));
        if (polls === 1) return jsonRes('pending', 404);
        if (polls === 2) return jsonRes({}, 200);
        if (polls === 3) return jsonRes('bad gateway', 503);
        if (polls === 4) throw new TypeError('temporary network reset');
        return jsonRes({
          nonce: pkce.nonce,
          code_challenge: pkce.challenge,
          code_challenge_method: 'S256',
          device_token: 'dt-ok',
          refresh_token: 'rt-ok',
          expires_in: 3600,
        });
      },
    });
    assert.equal(polls, 5);
    for (const u of pollUrls) {
      assert.equal(u.searchParams.get('challenge_method'), 'S256');
      assert.equal(u.searchParams.get('nonce'), pkce.nonce);
      assert.equal(u.searchParams.get('verifier'), pkce.verifier);
    }
    assert.equal(body.device_token, 'dt-ok');

    // 503 带 x-device-flow-state: failed → 立即失败不重试
    let failedStatePolls = 0;
    await assert.rejects(
      () =>
        pollDeviceToken({
          siteId: SITE_CN,
          nonce: pkce.nonce,
          verifier: pkce.verifier,
          intervalMs: 50,
          timeoutMs: 1000,
          fetchImpl: async () => {
            failedStatePolls += 1;
            return new Response('failed', {
              status: 503,
              headers: {
                'content-type': 'text/plain',
                'x-device-flow-state': 'failed',
              },
            });
          },
        }),
      (e) => e.code === ErrorCode.API_ERROR,
    );
    assert.equal(failedStatePolls, 1);

    // 400 / 401 硬错误 → 立即失败不重试
    for (const [status, expectedCode] of [
      [400, ErrorCode.API_ERROR],
      [401, ErrorCode.API_UNAUTHORIZED],
    ]) {
      let hardErrPolls = 0;
      await assert.rejects(
        () =>
          pollDeviceToken({
            siteId: SITE_CN,
            nonce: pkce.nonce,
            verifier: pkce.verifier,
            intervalMs: 50,
            timeoutMs: 1000,
            fetchImpl: async () => {
              hardErrPolls += 1;
              return jsonRes({ errorCode: 'INVALID_DEVICE_FLOW' }, status);
            },
          }),
        (e) => e.code === expectedCode,
      );
      assert.equal(hardErrPolls, 1);
    }

    // challenge 不匹配 → 拒绝
    await assert.rejects(
      () =>
        pollDeviceToken({
          siteId: SITE_CN,
          nonce: pkce.nonce,
          verifier: pkce.verifier,
          intervalMs: 5,
          timeoutMs: 500,
          fetchImpl: async () =>
            jsonRes({
              nonce: pkce.nonce,
              code_challenge: 'wrong-challenge',
              code_challenge_method: 'S256',
              device_token: 'dt-bad',
            }),
        }),
      (e) => e.code === ErrorCode.REFRESH_REJECTED,
    );

    // 超时 → LOGIN_TIMEOUT
    await assert.rejects(
      () =>
        pollDeviceToken({
          siteId: SITE_CN,
          nonce: pkce.nonce,
          verifier: pkce.verifier,
          intervalMs: 15,
          timeoutMs: 30,
          fetchImpl: async () => jsonRes('waiting', 404),
        }),
      (e) => e.code === ErrorCode.LOGIN_TIMEOUT,
    );

    // AbortSignal 取消
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 15);
    await assert.rejects(
      () =>
        pollDeviceToken({
          siteId: SITE_CN,
          nonce: pkce.nonce,
          verifier: pkce.verifier,
          intervalMs: 100,
          timeoutMs: 2000,
          signal: ac.signal,
          fetchImpl: async () => jsonRes('waiting', 404),
        }),
      (e) => e.name === 'AbortError',
    );

    // 自定义企业域名会话（匹配官方 QwenWorkCN premiumIam：省略 redirect_uri 与 app_mode）
    let enterprisePollUrl = null;
    const session = createDeviceLoginSession({
      siteId: SITE_CN,
      gatewayOrigin: 'https://acme.corp.example/',
      machineIdPath: path.join(dir, 'mid'),
      intervalMs: 5,
      timeoutMs: 500,
      fetchImpl: async (url) => {
        const u = new URL(url);
        enterprisePollUrl = u;
        assert.equal(u.origin, 'https://acme.corp.example');
        assert.equal(u.searchParams.get('challenge_method'), 'S256');
        return jsonRes({
          nonce: u.searchParams.get('nonce'),
          code_challenge: crypto.createHash('sha256').update(u.searchParams.get('verifier')).digest('base64url'),
          code_challenge_method: 'S256',
          device_token: 'ent-tok',
          refresh_token: 'ent-rt',
          expires_in: 7200,
        });
      },
    });
    assert.equal(session.loginMethod, 'enterprise-domain');
    assert.equal(session.gatewayOrigin, 'https://acme.corp.example');
    const entAuthUrl = new URL(session.authUrl);
    assert.equal(entAuthUrl.origin, 'https://acme.corp.example');
    assert.equal(entAuthUrl.searchParams.get('redirect_uri'), null);
    assert.equal(entAuthUrl.searchParams.get('app_mode'), null);
    assert.equal(entAuthUrl.searchParams.get('client_id'), SITES.cn.clientId);
    assert.match(entAuthUrl.searchParams.get('nonce') ?? '', /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i);
    assert.ok((entAuthUrl.searchParams.get('machine_id') ?? '').length > 0);
    const entCred = await session.waitForCredential();
    assert.equal(enterprisePollUrl?.searchParams.get('nonce'), session.nonce);
    assert.equal(enterprisePollUrl?.searchParams.get('verifier'), session.verifier);
    assert.equal(entCred.loginMethod, 'enterprise-domain');
    assert.equal(entCred.gatewayOrigin, 'https://acme.corp.example');

    const pollCred = credentialFromPollPayload(body, { siteId: SITE_CN, machineId: 'm1' });
    assert.equal(pollCred.token, 'dt-ok');
    assert.equal(pollCred.loginMethod, 'device-flow');
  });
});

test('PAT exchange, redaction, expiry resolution, and managed refresh body rules', async () => {
  await withTempDir(async (dir) => {
    const now = Date.UTC(2026, 0, 1, 0, 0, 0);
    const futureExp = Math.floor((now + 3600_000) / 1000);
    assert.deepEqual(resolveTokenExpiries([{ expires_in: 120, refresh_token_expires_in: 3600 }], futureExp, now), {
      expiresAt: new Date(now + 120_000).toISOString(),
      refreshTokenExpiresAt: new Date(now + 3600_000).toISOString(),
    });
    assert.equal(resolveTokenExpiries([{}], futureExp, now).expiresAt, new Date(futureExp * 1000).toISOString());

    // 空 PAT → PAT_INVALID
    await assert.rejects(
      () => exchangePersonalAccessToken({ personalToken: '   ' }),
      (e) => e.code === ErrorCode.PAT_INVALID,
    );

    // 401 且上游回显 PAT → PAT_INVALID 且彻底脱敏
    const secretPat = 'my-super-secret-pat-value-9988';
    await assert.rejects(
      () =>
        exchangePersonalAccessToken({
          siteId: SITE_CN,
          personalToken: secretPat,
          machineIdPath: path.join(dir, 'mid'),
          fetchImpl: async () => jsonRes({ error: `bad token ${secretPat}` }, 401),
        }),
      (e) => e.code === ErrorCode.PAT_INVALID && !e.message.includes(secretPat),
    );

    // 正常换取
    let captured;
    const cred = await exchangePersonalAccessToken({
      siteId: SITE_INTL,
      personalToken: 'pt-valid-1234',
      gatewayOrigin: 'https://ent.qwen.example',
      machineIdPath: path.join(dir, 'mid'),
      now,
      fetchImpl: async (url, init) => {
        captured = { url, body: JSON.parse(init.body) };
        return jsonRes({
          data: {
            job_token: 'jt-exchanged',
            refresh_token: 'rt-exchanged',
            expires_in: 86400,
          },
        });
      },
    });
    assert.equal(captured.url, `https://ent.qwen.example${PAT_EXCHANGE_PATH}`);
    assert.deepEqual(captured.body, { personal_token: 'pt-valid-1234' });
    assert.equal(cred.loginMethod, 'pat');
    assert.equal(cred.gatewayOrigin, 'https://ent.qwen.example');

    // managed refresh body rules
    assert.deepEqual(
      buildManagedRefreshBody({ refreshToken: 'rt', accountTarget: 'c' }, SITE_CN),
      {
        refresh_token: 'rt',
        client_id: SITES.cn.clientId,
        redirect_uri: SITES.cn.redirectUri,
        target: 'c',
      },
    );
    assert.deepEqual(
      buildManagedRefreshBody({ refreshToken: 'rt', accountTarget: 'biz', teamId: 't-1' }, SITE_CN),
      {
        refresh_token: 'rt',
        client_id: SITES.cn.clientId,
        redirect_uri: SITES.cn.redirectUri,
        target: 'biz',
        team_id: 't-1',
      },
    );
    const missingTeamBody = buildManagedRefreshBody({ refreshToken: 'rt', accountTarget: 'biz' }, SITE_CN);
    assert.equal('target' in missingTeamBody, false);
    assert.equal('team_id' in missingTeamBody, false);

    // 自定义企业专属域名续期省略 client_id 与 redirect_uri
    assert.deepEqual(
      buildManagedRefreshBody(
        { refreshToken: 'rt-ent', accountTarget: 'c', loginMethod: 'enterprise-domain' },
        SITE_CN,
      ),
      {
        refresh_token: 'rt-ent',
        target: 'c',
      },
    );
    assert.deepEqual(
      buildManagedRefreshBody(
        { refreshToken: 'rt-vpc', accountTarget: 'biz', teamId: 't-vpc', gatewayOrigin: 'https://acme.vpc.qwenwork.cn' },
        SITE_CN,
      ),
      {
        refresh_token: 'rt-vpc',
        target: 'biz',
        team_id: 't-vpc',
      },
    );

    const parsedRef = parseManagedRefreshResponse({ device_token: 'dt-2', refresh_token: 'rt-2', expires_in: 600 }, now);
    assert.equal(parsedRef.token, 'dt-2');
    assert.equal(parsedRef.expiresAt, new Date(now + 600_000).toISOString());

    let refreshUrl;
    const refreshed = await refreshManagedDeviceToken({
      siteId: SITE_INTL,
      endpoint: 'https://ent.qwen.example',
      credential: cred,
      now,
      fetchImpl: async (url) => {
        refreshUrl = url;
        return jsonRes({ device_token: 'jt-new', refresh_token: 'rt-new', expires_in: 3600 });
      },
    });
    assert.equal(refreshUrl, `https://ent.qwen.example${MANAGED_REFRESH_PATH}`);
    assert.equal(refreshed.token, 'jt-new');

    await assert.rejects(
      () =>
        refreshManagedDeviceToken({
          siteId: SITE_CN,
          credential: cred,
          fetchImpl: async () => jsonRes({ errorCode: 'REVOKED' }, 401),
        }),
      (e) => e.code === ErrorCode.REFRESH_REJECTED,
    );
    await assert.rejects(
      () =>
        refreshManagedDeviceToken({
          siteId: SITE_CN,
          credential: cred,
          fetchImpl: async () => jsonRes('unavailable', 503),
        }),
      (e) => e.code === ErrorCode.REFRESH_NETWORK && e.retryable === true,
    );
  });
});

// ---------------------------------------------------------------------------
// 7. identities.js
// ---------------------------------------------------------------------------

test('identities parsing, listing, switching, and account snapshot', async () => {
  const payload = {
    data: {
      c_site_user: { id: 'u-c', name: 'Personal', email: 'p@example.com' },
      identities: [
        { target: 'biz', team_id: 'team-1', organization_id: 'org-1', organization_name: 'Acme', name: 'Alice' },
      ],
    },
  };
  const current = normalizeManagedCredential(
    { token: 'tok-c', accountTarget: 'c', gatewayOrigin: 'https://ent.corp.example', user: { id: 'u-c' } },
    SITE_CN,
  );
  const parsed = parseIdentitiesPayload(payload, current);
  assert.equal(parsed.identities.length, 2);
  assert.equal(parsed.identities[0].active, true);
  assert.equal(parsed.identities[1].active, false);
  assert.equal(parsed.identities[1].teamId, 'team-1');

  const listed = await fetchAuthIdentities({
    siteId: SITE_CN,
    endpoint: 'https://ent.corp.example',
    credential: current,
    fetchImpl: async (url) => {
      assert.equal(url, `https://ent.corp.example${AUTH_IDENTITIES_PATH}`);
      return jsonRes(payload);
    },
  });
  assert.equal(listed.identities.length, 2);

  await assert.rejects(
    () =>
      switchAuthIdentity({
        siteId: SITE_CN,
        endpoint: 'https://ent.corp.example',
        credential: current,
        target: { target: 'biz' },
        fetchImpl: async () => jsonRes({}),
      }),
    (e) => e.code === ErrorCode.SCHEMA_INVALID,
  );

  const switched = await switchAuthIdentity({
    siteId: SITE_CN,
    endpoint: 'https://ent.corp.example',
    credential: current,
    target: { target: 'biz', teamId: 'team-1' },
    fetchImpl: async (url, init) => {
      assert.equal(url, `https://ent.corp.example${AUTH_SWITCH_PATH}`);
      assert.deepEqual(JSON.parse(init.body), { target: 'biz', team_id: 'team-1' });
      return jsonRes({ device_token: 'tok-biz', refresh_token: 'rt-biz', expires_in: 3600 });
    },
  });
  assert.equal(switched.loginMethod, 'identity-switch');
  assert.equal(switched.accountTarget, 'biz');
  assert.equal(switched.teamId, 'team-1');
  assert.equal(switched.gatewayOrigin, 'https://ent.corp.example');

  const snap = parseAccountIdentitySnapshot({
    data: {
      user: { id: 'u-b', name: 'Biz Alice', is_biz: true, organization_id: 'org-1' },
      organization: { name: 'Acme Corp', team_id: 'team-1' },
      plan: { pid: 'team', name: 'Team Plan' },
    },
  });
  assert.equal(snap.teamId, 'team-1');
  assert.equal(snap.organizationName, 'Acme Corp');

  const fetchedSnap = await fetchAccountIdentity({
    siteId: SITE_CN,
    endpoint: 'https://ent.corp.example',
    token: 'tok-biz',
    fetchImpl: async (url) => {
      assert.equal(url, `https://ent.corp.example${ACCOUNT_CONTEXT_PATH}`);
      return jsonRes({ data: { user: { id: 'u-b', name: 'Biz Alice' }, team_id: 'team-1' } });
    },
  });
  assert.equal(fetchedSnap.teamId, 'team-1');
});

// ---------------------------------------------------------------------------
// 8. site-auth.js (做法 2 全路径)
// ---------------------------------------------------------------------------

test('SiteAuthManager follows Plan 2: managed > cn desktop reuse > CREDENTIALS_MISSING, intl never reuses desktop', async () => {
  await withTempDir(async (dir) => {
    const store = createMemoryStore();
    let pausedCn = false;
    let desktopCalls = 0;
    let authEvents = [];
    const desktopCred = { token: 'desktop-tok-1', user: { id: 'd1' } };

    const cnMgr = createSiteAuthManager({
      siteId: SITE_CN,
      store,
      isDesktopReusePaused: () => pausedCn,
      setDesktopReusePaused: (_s, v) => { pausedCn = v; },
      desktopSeam: {
        async getValidCredential() {
          desktopCalls += 1;
          return desktopCred;
        },
      },
      machineIdPath: path.join(dir, 'mid'),
      onAuthChanged: (e) => authEvents.push(e),
    });

    // 无托管且未暂停 → 复用本机 App
    const viaDesktop = await cnMgr.resolveAuth();
    assert.equal(viaDesktop.authSource, 'desktop-app');
    assert.equal(viaDesktop.credential.token, 'desktop-tok-1');
    assert.equal(desktopCalls, 1);

    const metaDesktop = await cnMgr.getAuthMeta();
    assert.equal(metaDesktop.authSource, 'desktop-app');
    assert.equal(metaDesktop.hasManagedCredential, false);
    assert.ok(!JSON.stringify(metaDesktop).includes('desktop-tok-1'));

    // 切身份 → 只写 store，绝不碰 auth-v2.dat（desktopCred 不变）
    const cnSwitchMgr = createSiteAuthManager({
      siteId: SITE_CN,
      store,
      isDesktopReusePaused: () => pausedCn,
      setDesktopReusePaused: (_s, v) => { pausedCn = v; },
      desktopSeam: { async getValidCredential() { return desktopCred; } },
      fetchForEndpoint: () => async (url) => {
        if (url.endsWith(AUTH_SWITCH_PATH)) {
          return jsonRes({ device_token: 'switched-tok', refresh_token: 'rt-s', expires_in: 3600 });
        }
        return jsonRes({});
      },
      machineIdPath: path.join(dir, 'mid'),
      onAuthChanged: (e) => authEvents.push(e),
    });
    const switched = await cnSwitchMgr.switchIdentity({ target: 'biz', teamId: 'team-x' });
    assert.equal(switched.authSource, 'identity-switch');
    assert.equal(desktopCred.token, 'desktop-tok-1', 'must never mutate desktop credential');
    assert.equal((await store.read(SITE_CN)).token, 'switched-tok');

    // 有托管 → 优先托管
    const viaManaged = await cnMgr.resolveAuth();
    assert.equal(viaManaged.authSource, 'identity-switch');
    assert.equal(viaManaged.credential.token, 'switched-tok');
    assert.equal(desktopCalls, 1);

    // 登出 → 清托管并置 paused.cn = true → resolveAuth 报 CREDENTIALS_MISSING
    await cnMgr.logout();
    assert.equal(pausedCn, true);
    assert.equal(await store.read(SITE_CN), null);
    await assert.rejects(() => cnMgr.resolveAuth(), (e) => e.code === ErrorCode.CREDENTIALS_MISSING);

    // 恢复复用本机 App
    const reenabled = await cnMgr.enableDesktopReuse();
    assert.deepEqual(reenabled, { ok: true, persisted: true, authSource: 'desktop-app' });
    assert.equal(pausedCn, false);

    // 本机 App 失败 → 记录脱敏 desktopAppError 并抛 CREDENTIALS_MISSING
    const failMgr = createSiteAuthManager({
      siteId: SITE_CN,
      store: createMemoryStore(),
      isDesktopReusePaused: () => false,
      desktopSeam: {
        async getValidCredential() {
          throw new Error('DPAPI failed Bearer secret-desktop-tok');
        },
      },
    });
    await assert.rejects(
      () => failMgr.resolveAuth(),
      (e) =>
        e.code === ErrorCode.CREDENTIALS_MISSING &&
        typeof e.desktopAppError === 'string' &&
        !e.desktopAppError.includes('secret-desktop-tok'),
    );
    const failMeta = await failMgr.getAuthMeta();
    assert.equal(failMeta.authSource, null);
    assert.ok(failMeta.desktopAppError && !failMeta.desktopAppError.includes('secret-desktop-tok'));

    // intl 站绝不复用本机 App
    let intlDesktopCalled = false;
    const intlMgr = createSiteAuthManager({
      siteId: SITE_INTL,
      store: createMemoryStore(),
      desktopSeam: {
        async getValidCredential() {
          intlDesktopCalled = true;
          return desktopCred;
        },
      },
    });
    await assert.rejects(() => intlMgr.resolveAuth(), (e) => e.code === ErrorCode.CREDENTIALS_MISSING);
    assert.equal(intlDesktopCalled, false);
    assert.equal((await intlMgr.enableDesktopReuse()).ok, false);
    assert.ok(authEvents.length >= 2);
  });
});

test('SiteAuthManager proactive refresh failure >60s fallback, 5m cooldown, teamId backfill, and PAT/browser login', async () => {
  await withTempDir(async (dir) => {
    const store = createMemoryStore();
    let nowMs = Date.UTC(2026, 0, 1, 12, 0, 0);
    let refreshPosts = 0;
    let shouldFailRefresh = true;
    let pausedCn = true;

    await store.write(SITE_CN, {
      token: 'managed-old',
      refreshToken: 'rt-managed',
      accountTarget: 'biz',
      loginMethod: 'device-flow',
      createdAt: new Date(nowMs - 600_000).toISOString(),
      expiresAt: new Date(nowMs + 180_000).toISOString(), // 剩余 3min（落在 30% skew=234s 内，但 >60s）
    });

    const mgr = createSiteAuthManager({
      siteId: SITE_CN,
      store,
      isDesktopReusePaused: () => pausedCn,
      setDesktopReusePaused: (_s, v) => { pausedCn = v; },
      now: () => nowMs,
      machineIdPath: path.join(dir, 'mid'),
      fetchForEndpoint: () => async (url) => {
        if (url.endsWith(MANAGED_REFRESH_PATH)) {
          refreshPosts += 1;
          if (shouldFailRefresh) return jsonRes('temporary', 503);
          return jsonRes({ device_token: 'managed-new', refresh_token: 'rt-managed-2', expires_in: 3600 });
        }
        if (url.includes('/account-context')) {
          return jsonRes({ data: { user: { id: 'u1', name: 'Org User', is_biz: true }, team_id: 'team-backfilled' } });
        }
        if (url.endsWith(PAT_EXCHANGE_PATH)) {
          return jsonRes({ data: { job_token: 'pat-tok', refresh_token: 'pat-rt', expires_in: 3600, target: 'biz' } });
        }
        return jsonRes({}, 404);
      },
    });

    // 提前续期失败且 >60s → 回退旧凭据 + 5min 冷却
    const fallback1 = await mgr.resolveAuth();
    assert.equal(fallback1.credential.token, 'managed-old');
    assert.equal(refreshPosts, 1);

    nowMs += 30_000; // 剩余 150s，仍在冷却期
    const fallback2 = await mgr.resolveAuth();
    assert.equal(fallback2.credential.token, 'managed-old');
    assert.equal(refreshPosts, 1);

    // 推进到 <=60s → 不再回退，刷新成功并回填 teamId
    nowMs += 100_000; // 剩余 50s
    shouldFailRefresh = false;
    const refreshed = await mgr.resolveAuth();
    assert.equal(refreshPosts, 2);
    assert.equal(refreshed.credential.token, 'managed-new');
    assert.equal(refreshed.credential.teamId, 'team-backfilled');

    // PAT 登录清除 paused 并回填 teamId
    pausedCn = true;
    const patAuth = await mgr.loginWithPat({ personalToken: 'pt-good', gatewayOrigin: 'https://corp.example.com' });
    assert.equal(patAuth.authSource, 'pat');
    assert.equal(patAuth.credential.teamId, 'team-backfilled');
    assert.equal(pausedCn, false);

    // 非法企业域名在 startBrowserLogin 启动前即报错
    assert.throws(
      () => mgr.startBrowserLogin({ gatewayOrigin: 'http://bad.example.com' }),
      (e) => e.code === ErrorCode.INVALID_GATEWAY_ORIGIN,
    );

    // 取消进行中的浏览器登录 + logout 不被覆盖
    const started = mgr.startBrowserLogin({ intervalMs: 50, timeoutMs: 2000 });
    assert.equal(started.phase, 'polling');
    await mgr.logout();
    assert.equal(mgr.getLoginStatus().phase, 'idle');
    assert.equal(pausedCn, true);
    assert.equal(await store.read(SITE_CN), null);

    mgr.dispose();
  });
});

// ---------------------------------------------------------------------------
// 9. rest.js
// ---------------------------------------------------------------------------

test('apiGet merges external AbortSignal, custom headers, and siteId default gateway', async () => {
  let seenUrl;
  let seenHeaders;
  await apiGet('/algo/api/v1/ping', 'TOK', {
    siteId: SITE_INTL,
    headers: { 'X-Extra': 'ok', Authorization: 'Bearer OVERRIDE' },
    fetchImpl: async (url, init) => {
      seenUrl = url;
      seenHeaders = init.headers;
      return jsonRes({ ok: true });
    },
  });
  assert.equal(seenUrl, 'https://gateway.qwenwork.ai/algo/api/v1/ping');
  assert.equal(seenHeaders['X-Extra'], 'ok');
  assert.equal(seenHeaders.Authorization, 'Bearer OVERRIDE');
  assert.equal('authorization' in seenHeaders, false);

  const ac = new AbortController();
  setTimeout(() => ac.abort(new Error('caller cancelled')), 10);
  await assert.rejects(
    () =>
      apiGet('/algo/api/v1/ping', 'TOK', {
        signal: ac.signal,
        timeoutMs: 5000,
        fetchImpl: async (_url, init) =>
          new Promise((_resolve, reject) => {
            init.signal.addEventListener('abort', () => reject(init.signal.reason));
          }),
      }),
    (e) => e.code === ErrorCode.API_ERROR && e.message.includes('caller cancelled'),
  );
});

// ---------------------------------------------------------------------------
// 10. Review 回归：统一 authEpoch 竞态防护、只读本机复用、切换失败保原账号
// ---------------------------------------------------------------------------

test('回归 #1a/#1b/#1c：PAT / 浏览器授权 / 身份切换 / 退出共用 authEpoch 防覆盖', async () => {
  await withTempDir(async (dir) => {
    // 1a. PAT 在途时 logout → PAT 不得重新登录也不得重置 desktopReusePaused
    {
      const store = createMemoryStore();
      let pausedCn = false;
      const patEntered = Promise.withResolvers();
      const patRelease = Promise.withResolvers();
      const mgr = createSiteAuthManager({
        siteId: SITE_CN,
        store,
        isDesktopReusePaused: () => pausedCn,
        setDesktopReusePaused: (_s, v) => { pausedCn = v; },
        machineIdPath: path.join(dir, 'mid-1a'),
        fetchForEndpoint: () => async (url) => {
          if (url.endsWith(PAT_EXCHANGE_PATH)) {
            patEntered.resolve();
            await patRelease.promise;
            return jsonRes({ data: { job_token: 'late-pat', refresh_token: 'rt-late', expires_in: 3600 } });
          }
          return jsonRes({});
        },
      });
      const patPromise = mgr.loginWithPat({ personalToken: 'pt-slow' });
      await patEntered.promise;
      await mgr.logout();
      assert.equal(pausedCn, true);
      patRelease.resolve();
      await assert.rejects(
        () => patPromise,
        (e) => e.code === 'AUTH_SUPERSEDED' || e.name === 'AbortError',
      );
      assert.equal(await store.read(SITE_CN), null, '退出后迟到的 PAT 不得写回 store');
      assert.equal(pausedCn, true, '退出后迟到的 PAT 不得重置 desktopReusePaused');
      mgr.dispose();
    }

    // 1b. 浏览器授权在途时 PAT 登录成功 → 旧浏览器授权完成不得覆盖 PAT 登录
    {
      const store = createMemoryStore();
      let pausedCn = true;
      const pollEntered = Promise.withResolvers();
      const pollRelease = Promise.withResolvers();
      const mgr = createSiteAuthManager({
        siteId: SITE_CN,
        store,
        isDesktopReusePaused: () => pausedCn,
        setDesktopReusePaused: (_s, v) => { pausedCn = v; },
        machineIdPath: path.join(dir, 'mid-1b'),
        fetchForEndpoint: () => async (url) => {
          if (url.includes('/deviceToken/poll')) {
            pollEntered.resolve();
            await pollRelease.promise;
            return jsonRes({ device_token: 'stale-browser-tok', refresh_token: 'rt-b', expires_in: 3600 });
          }
          if (url.endsWith(PAT_EXCHANGE_PATH)) {
            return jsonRes({ data: { job_token: 'fresh-pat-tok', refresh_token: 'rt-p', expires_in: 3600 } });
          }
          return jsonRes({});
        },
      });
      const started = mgr.startBrowserLogin({ intervalMs: 10, timeoutMs: 2000 });
      assert.equal(started.phase, 'polling');
      await pollEntered.promise;
      const patRes = await mgr.loginWithPat({ personalToken: 'pt-winner' });
      assert.equal(patRes.credential.token, 'fresh-pat-tok');
      pollRelease.resolve();
      await new Promise((r) => setTimeout(r, 30));
      const stored = await store.read(SITE_CN);
      assert.equal(stored.token, 'fresh-pat-tok', '旧浏览器授权不得覆盖新 PAT 登录');
      assert.equal(stored.loginMethod, 'pat');
      assert.equal(mgr.getLoginStatus().phase, 'idle');
      mgr.dispose();
    }

    // 1c. switchIdentity 在途时 logout → 切换结果不得写回 store
    {
      const store = createMemoryStore();
      let pausedCn = false;
      await store.write(SITE_CN, {
        token: 'init-tok',
        loginMethod: 'pat',
        accountTarget: 'c',
        expiresAt: new Date(Date.now() + 3600_000).toISOString(),
      });
      const switchEntered = Promise.withResolvers();
      const switchRelease = Promise.withResolvers();
      const mgr = createSiteAuthManager({
        siteId: SITE_CN,
        store,
        isDesktopReusePaused: () => pausedCn,
        setDesktopReusePaused: (_s, v) => { pausedCn = v; },
        machineIdPath: path.join(dir, 'mid-1c'),
        fetchForEndpoint: () => async (url) => {
          if (url.endsWith(AUTH_SWITCH_PATH)) {
            switchEntered.resolve();
            await switchRelease.promise;
            return jsonRes({ device_token: 'late-biz-tok', refresh_token: 'rt-biz', expires_in: 3600 });
          }
          return jsonRes({});
        },
      });
      const swPromise = mgr.switchIdentity({ target: 'biz', teamId: 'team-99' });
      await switchEntered.promise;
      await mgr.logout();
      switchRelease.resolve();
      await assert.rejects(
        () => swPromise,
        (e) => e.code === 'AUTH_SUPERSEDED' || e.name === 'AbortError',
      );
      assert.equal(await store.read(SITE_CN), null, '退出后迟到的切身份不得写回 store');
      assert.equal(pausedCn, true);
      mgr.dispose();
    }
  });
});

test('回归 #4：本机桌面 App 凭据只读复用，绝不改写 auth-v2.dat 也不消耗 refreshToken', async () => {
  await withTempDir(async (dir) => {
    resetRefreshGuard();
    const key = crypto.randomBytes(32);
    const sourceFile = path.join(dir, AUTH_V2_FILE);
    const writePayload = (token, expiresAtIso) => {
      const payload = {
        schemaVersion: 2,
        token,
        refreshToken: 'desktop-rt-secret',
        expiresAt: expiresAtIso,
        user: { id: 'du-1', name: 'Desktop User' },
        loginDeviceId: 'dev-ro',
      };
      fs.writeFileSync(sourceFile, encryptV10(JSON.stringify(payload), key));
    };

    const expiredAt = new Date(Date.now() - 60_000).toISOString();
    writePayload('desktop-expired-tok', expiredAt);

    let writes = 0;
    let renames = 0;
    let refreshPosts = 0;
    const spyIo = {
      readFileSync: (f) => fs.readFileSync(f),
      writeFileSync: () => { writes += 1; },
      renameSync: () => { renames += 1; },
      rmSync: () => {},
    };
    const expiredCred = {
      token: 'desktop-expired-tok',
      refreshToken: 'desktop-rt-secret',
      expiresAt: new Date(expiredAt),
      masterKey: key,
      sourceFile,
      user: { id: 'du-1' },
    };

    await assert.rejects(
      () =>
        getValidToken({
          credentials: expiredCred,
          readOnly: true,
          allowRefresh: false,
          persist: false,
          io: spyIo,
          fetchImpl: async () => {
            refreshPosts += 1;
            return jsonRes({});
          },
        }),
      (e) => e.code === ErrorCode.TOKEN_EXPIRED_NO_REFRESH,
    );
    assert.equal(writes, 0, '只读模式不得写入 auth-v2.dat');
    assert.equal(renames, 0, '只读模式不得重命名替换 auth-v2.dat');
    assert.equal(refreshPosts, 0, '只读模式不得发起 refresh POST');

    // 当 App 外部续期写盘后，只读模式直接采纳磁盘新 token（仍 0 写 0 POST）
    const freshAt = new Date(Date.now() + 3600_000).toISOString();
    writePayload('desktop-app-refreshed-tok', freshAt);
    const adopted = await getValidToken({
      credentials: expiredCred,
      readOnly: true,
      allowRefresh: false,
      persist: false,
      io: spyIo,
      fetchImpl: async () => {
        refreshPosts += 1;
        return jsonRes({});
      },
    });
    assert.equal(adopted.token, 'desktop-app-refreshed-tok');
    assert.equal(adopted.refreshed, false);
    assert.equal(writes, 0);
    assert.equal(renames, 0);
    assert.equal(refreshPosts, 0);

    // SiteAuthManager 透传 readOnly / allowRefresh:false / persist:false 给 desktopSeam
    let seenOpts = null;
    const mgr = createSiteAuthManager({
      siteId: SITE_CN,
      store: createMemoryStore(),
      isDesktopReusePaused: () => false,
      desktopSeam: {
        async getValidCredential(opts) {
          seenOpts = opts;
          return { token: 'desktop-ok', user: { id: 'd1' } };
        },
      },
    });
    await mgr.resolveAuth();
    assert.equal(seenOpts?.readOnly, true);
    assert.equal(seenOpts?.allowRefresh, false);
    assert.equal(seenOpts?.persist, false);
    mgr.dispose();
  });
});

test('回归 #5：enableDesktopReuse 探测失败时保留原有托管凭据与 desktopReusePaused', async () => {
  await withTempDir(async () => {
    const store = createMemoryStore();
    let pausedCn = true;
    await store.write(SITE_CN, {
      token: 'existing-pat-tok',
      loginMethod: 'pat',
      expiresAt: new Date(Date.now() + 3600_000).toISOString(),
    });
    const mgr = createSiteAuthManager({
      siteId: SITE_CN,
      store,
      isDesktopReusePaused: () => pausedCn,
      setDesktopReusePaused: (_s, v) => { pausedCn = v; },
      desktopSeam: {
        async getValidCredential() {
          throw new Error('desktop app not signed in');
        },
      },
    });
    const res = await mgr.enableDesktopReuse();
    assert.equal(res.ok, false);
    assert.ok(res.error.includes('desktop app not signed in'));
    assert.equal((await store.read(SITE_CN))?.token, 'existing-pat-tok', '失败时必须保留原托管凭据');
    assert.equal(pausedCn, true, '失败时必须保留原 desktopReusePaused');
    mgr.dispose();
  });
});

// ---------------------------------------------------------------------------
// 11. 回归：延迟读取防复活、取消隔离、本机 RT 隔离、退出持久化、企业 isBiz
// ---------------------------------------------------------------------------

test('回归：延迟 store.read 与在途续期均不能在 logout 后复活旧账号', async () => {
  await withTempDir(async (dir) => {
    const expiringCred = normalizeManagedCredential(
      {
        token: 'old-expiring-tok',
        refreshToken: 'old-rt',
        loginMethod: 'pat',
        accountTarget: 'c',
        createdAt: new Date(Date.now() - 3600_000).toISOString(),
        expiresAt: new Date(Date.now() + 30_000).toISOString(),
      },
      SITE_CN,
    );

    // 1a. store.read 延迟返回即将过期的旧凭据，期间已完成 logout
    {
      let inner = expiringCred;
      let pausedCn = false;
      let delayNextRead = true;
      let refreshPosts = 0;
      const readEntered = Promise.withResolvers();
      const readRelease = Promise.withResolvers();
      const delayedStore = {
        async read() {
          if (delayNextRead) {
            delayNextRead = false;
            readEntered.resolve();
            await readRelease.promise;
            return expiringCred; // 模拟在 logout 前就已经开始读到的旧快照
          }
          return inner;
        },
        async write(_s, v) { inner = v; },
        async clear() { inner = null; },
      };
      const mgr = createSiteAuthManager({
        siteId: SITE_CN,
        store: delayedStore,
        isDesktopReusePaused: () => pausedCn,
        setDesktopReusePaused: (_s, v) => { pausedCn = v; return { paused: v, persisted: true }; },
        machineIdPath: path.join(dir, 'mid-r2-1a'),
        fetchForEndpoint: () => async () => {
          refreshPosts += 1;
          return jsonRes({ device_token: 'resurrected', refresh_token: 'rt-res', expires_in: 3600 });
        },
      });
      const resolveP = mgr.resolveAuth();
      await readEntered.promise;
      await mgr.logout();
      readRelease.resolve();
      await assert.rejects(() => resolveP, (e) => e.code === 'AUTH_SUPERSEDED');
      assert.equal(inner, null, 'logout 后旧读取绝不得复活凭据');
      assert.equal(pausedCn, true);
      assert.equal(refreshPosts, 0, '过期旧快照被判定 superseded 后不得发 refresh POST');
      mgr.dispose();
    }

    // 1b. 续期 POST 已在途时执行 logout → 不得回写 store
    {
      let inner = expiringCred;
      let pausedCn = false;
      const refreshEntered = Promise.withResolvers();
      const refreshRelease = Promise.withResolvers();
      const store = {
        async read() { return inner; },
        async write(_s, v) { inner = v; },
        async clear() { inner = null; },
      };
      const mgr = createSiteAuthManager({
        siteId: SITE_CN,
        store,
        isDesktopReusePaused: () => pausedCn,
        setDesktopReusePaused: (_s, v) => { pausedCn = v; return { paused: v, persisted: true }; },
        machineIdPath: path.join(dir, 'mid-r2-1b'),
        fetchForEndpoint: () => async (url) => {
          if (url.endsWith(MANAGED_REFRESH_PATH)) {
            refreshEntered.resolve();
            await refreshRelease.promise;
            return jsonRes({ device_token: 'resurrected-2', refresh_token: 'rt-res-2', expires_in: 3600 });
          }
          return jsonRes({});
        },
      });
      const resolveP = mgr.resolveAuth();
      await refreshEntered.promise;
      const logoutP = mgr.logout();
      refreshRelease.resolve();
      await logoutP;
      await assert.rejects(() => resolveP, (e) => e.code === 'AUTH_SUPERSEDED');
      assert.equal(inner, null, 'logout 后在途续期不得回写 store');
      assert.equal(pausedCn, true);
      mgr.dispose();
    }
  });
});

test('回归：cancelBrowserLogin 不误伤 logout；真正被新登录替代的 logout 显式报错', async () => {
  await withTempDir(async (dir) => {
    const expiringCred = normalizeManagedCredential(
      {
        token: 'exp-tok',
        refreshToken: 'exp-rt',
        loginMethod: 'pat',
        createdAt: new Date(Date.now() - 3600_000).toISOString(),
        expiresAt: new Date(Date.now() + 30_000).toISOString(),
      },
      SITE_CN,
    );

    // 2a. logout 等待 inFlightRefresh 期间调用 cancelBrowserLogin → logout 仍正常清空并置 paused=true
    {
      let inner = expiringCred;
      let pausedCn = false;
      const refreshEntered = Promise.withResolvers();
      const refreshRelease = Promise.withResolvers();
      const mgr = createSiteAuthManager({
        siteId: SITE_CN,
        store: {
          async read() { return inner; },
          async write(_s, v) { inner = v; },
          async clear() { inner = null; },
        },
        isDesktopReusePaused: () => pausedCn,
        setDesktopReusePaused: (_s, v) => { pausedCn = v; return { paused: v, persisted: true }; },
        machineIdPath: path.join(dir, 'mid-r2-2a'),
        fetchForEndpoint: () => async (url) => {
          if (url.endsWith(MANAGED_REFRESH_PATH)) {
            refreshEntered.resolve();
            await refreshRelease.promise;
            return jsonRes({ device_token: 'new', refresh_token: 'rt-new', expires_in: 3600 });
          }
          return jsonRes({});
        },
      });
      const resolveP = mgr.resolveAuth();
      await refreshEntered.promise;
      const logoutP = mgr.logout();
      const cancelled = mgr.cancelBrowserLogin();
      assert.equal(cancelled.phase, 'idle');
      refreshRelease.resolve();
      const out = await logoutP;
      await assert.rejects(() => resolveP, (e) => e.code === 'AUTH_SUPERSEDED');
      assert.equal(out.ok, true);
      assert.equal(inner, null, 'cancelBrowserLogin 不得阻止 logout 清空 store');
      assert.equal(pausedCn, true, 'cancelBrowserLogin 不得阻止 desktopReusePaused 置 true');
      mgr.dispose();
    }

    // 2b. logout 等待 inFlightRefresh 期间发生新 PAT 登录 → logout 显式抛 AUTH_SUPERSEDED
    {
      let inner = expiringCred;
      let pausedCn = false;
      const refreshEntered = Promise.withResolvers();
      const refreshRelease = Promise.withResolvers();
      const mgr = createSiteAuthManager({
        siteId: SITE_CN,
        store: {
          async read() { return inner; },
          async write(_s, v) { inner = v; },
          async clear() { inner = null; },
        },
        isDesktopReusePaused: () => pausedCn,
        setDesktopReusePaused: (_s, v) => { pausedCn = v; return { paused: v, persisted: true }; },
        machineIdPath: path.join(dir, 'mid-r2-2b'),
        fetchForEndpoint: () => async (url) => {
          if (url.endsWith(MANAGED_REFRESH_PATH)) {
            refreshEntered.resolve();
            await refreshRelease.promise;
            return jsonRes({ device_token: 'old-r', refresh_token: 'rt-old-r', expires_in: 3600 });
          }
          if (url.endsWith(PAT_EXCHANGE_PATH)) {
            return jsonRes({ data: { job_token: 'winner-pat', refresh_token: 'rt-win', expires_in: 3600 } });
          }
          return jsonRes({});
        },
      });
      const resolveP = mgr.resolveAuth();
      await refreshEntered.promise;
      const logoutP = mgr.logout();
      const patRes = await mgr.loginWithPat({ personalToken: 'pt-win' });
      assert.equal(patRes.credential.token, 'winner-pat');
      refreshRelease.resolve();
      await assert.rejects(() => logoutP, (e) => e.code === 'AUTH_SUPERSEDED');
      await assert.rejects(() => resolveP, (e) => e.code === 'AUTH_SUPERSEDED');
      assert.equal(inner?.token, 'winner-pat', '被替代的 logout 不得清空新登录的 PAT');
      assert.equal(pausedCn, false);
      mgr.dispose();
    }
  });
});

test('回归：从本机 App 切身份且上游无 refresh_token 时，绝不继承或提交本机 refreshToken', async () => {
  await withTempDir(async (dir) => {
    const store = createMemoryStore();
    let submittedRefreshTokens = [];
    const desktopCred = {
      token: 'desktop-access-tok',
      refreshToken: 'app-rotating-rt-secret',
      sourceFile: path.join(dir, AUTH_V2_FILE),
      user: { id: 'du-1', name: 'Desktop Alice' },
    };
    const mgr = createSiteAuthManager({
      siteId: SITE_CN,
      store,
      isDesktopReusePaused: () => false,
      setDesktopReusePaused: (_s, _v) => ({ paused: _v, persisted: true }),
      desktopSeam: {
        async getValidCredential() {
          return desktopCred;
        },
      },
      machineIdPath: path.join(dir, 'mid-r2-3'),
      fetchForEndpoint: () => async (url, init) => {
        if (url.endsWith(AUTH_SWITCH_PATH)) {
          // 上游只返新 access token，无 refresh_token
          return jsonRes({ device_token: 'biz-access-only', expires_in: 10 });
        }
        if (url.endsWith(MANAGED_REFRESH_PATH)) {
          submittedRefreshTokens.push(init.body);
          return jsonRes({}, 500);
        }
        return jsonRes({});
      },
    });
    const switched = await mgr.switchIdentity({ target: 'biz', teamId: 'team-biz' });
    assert.equal(switched.credential.refreshToken, null, '切身份不得继承本机 App refreshToken');
    assert.equal((await store.read(SITE_CN))?.refreshToken, null, '托管库中 refreshToken 必须为 null');
    assert.equal(submittedRefreshTokens.length, 0);
    mgr.dispose();
  });
});

test('回归：setDesktopReusePaused 写盘失败时 logout 如实返回 NOT_PERSISTED', async () => {
  await withTempDir(async () => {
    const store = createMemoryStore();
    await store.write(SITE_CN, {
      token: 'pat-to-clear',
      loginMethod: 'pat',
      expiresAt: new Date(Date.now() + 3600_000).toISOString(),
    });
    const mgr = createSiteAuthManager({
      siteId: SITE_CN,
      store,
      isDesktopReusePaused: () => false,
      setDesktopReusePaused: () => ({ paused: true, persisted: false, error: 'EACCES: read-only fs' }),
    });
    const res = await mgr.logout();
    assert.equal(res.ok, false);
    assert.equal(res.persisted, false);
    assert.equal(res.code, 'NOT_PERSISTED');
    assert.ok(String(res.error).includes('EACCES'));
    assert.equal(await store.read(SITE_CN), null, '托管凭据仍已在内存/store 中清空');
    mgr.dispose();
  });
});

test('回归：parseIdentitiesPayload 正确识别本机企业用户（user.isBiz === true）', () => {
  const payload = {
    data: {
      c_site_user: { id: 'u-c', name: 'Personal Alice' },
      identities: [
        { target: 'biz', team_id: 'team-org-1', organization_id: 'org-1', organization_name: 'Acme', name: 'Biz Alice' },
      ],
    },
  };
  const desktopBizCred = {
    token: makeJwt({ organization_id: 'org-1' }),
    user: { id: 'u-b', isBiz: true, organizationId: 'org-1' },
  };
  const parsed = parseIdentitiesPayload(payload, desktopBizCred);
  assert.equal(parsed.activeTarget, 'biz');
  assert.equal(parsed.identities[0].active, false, '个人身份不得误标为当前');
  assert.equal(parsed.identities[1].active, true, '匹配的企业身份必须标为当前');
});

test('回归：desktop-app resolveAuth 竞态、续期单飞取消解耦、429/408 分类与 enableDesktopReuse 写盘保护', async () => {
  await withTempDir(async (dir) => {
    // 1) desktop-app resolveAuth 异步解密期间完成 logout 或 loginWithPat → 抛 AUTH_SUPERSEDED 且不污染 lastDesktopAppError
    {
      let paused = false;
      let stored = null;
      const entered = Promise.withResolvers();
      const gate = Promise.withResolvers();
      const mgr = createSiteAuthManager({
        siteId: SITE_CN,
        store: {
          async read() { return stored; },
          async write(_s, v) { stored = v; return v; },
          async clear() { stored = null; },
        },
        isDesktopReusePaused: () => paused,
        setDesktopReusePaused: (_s, v) => { paused = v; return { paused: v, persisted: true }; },
        desktopSeam: {
          async getValidCredential() {
            entered.resolve();
            await gate.promise;
            return { token: 'desktop-stale', user: { id: 'u1', name: 'Alice' } };
          },
        },
        machineIdPath: path.join(dir, 'mid-self-1'),
      });
      const resolveP = mgr.resolveAuth();
      await entered.promise;
      await mgr.logout();
      gate.resolve();
      await assert.rejects(() => resolveP, (e) => e.code === 'AUTH_SUPERSEDED');
      assert.equal(paused, true);
      mgr.dispose();
    }
    {
      let paused = false;
      let stored = null;
      const entered = Promise.withResolvers();
      const gate = Promise.withResolvers();
      const mgr = createSiteAuthManager({
        siteId: SITE_CN,
        store: {
          async read() { return stored; },
          async write(_s, v) { stored = v; return v; },
          async clear() { stored = null; },
        },
        isDesktopReusePaused: () => paused,
        setDesktopReusePaused: (_s, v) => { paused = v; return { paused: v, persisted: true }; },
        desktopSeam: {
          async getValidCredential() {
            entered.resolve();
            await gate.promise;
            throw new Error('desktop read failed');
          },
        },
        machineIdPath: path.join(dir, 'mid-self-1b'),
        fetchForEndpoint: () => async (url) => {
          if (url.endsWith(PAT_EXCHANGE_PATH)) {
            return jsonRes({ data: { job_token: 'pat-tok-win', refresh_token: 'rt-pat', expires_in: 3600 } });
          }
          return jsonRes({});
        },
      });
      const resolveP = mgr.resolveAuth();
      await entered.promise;
      await mgr.loginWithPat({ personalToken: 'pt-1' });
      gate.resolve();
      await assert.rejects(() => resolveP, (e) => e.code === 'AUTH_SUPERSEDED');
      const meta = await mgr.getAuthMeta();
      assert.equal(meta.authSource, 'pat');
      assert.equal(meta.desktopAppError, null, '过期本机解密失败不得覆盖新登录清空的 desktopAppError');
      mgr.dispose();
    }

    // 2) ensureManagedFresh 单飞：调用方 A abort 不连坐 B，且服务端已轮换的 refreshToken 必须落盘
    {
      let stored = normalizeManagedCredential(
        {
          token: 'expired-tok',
          refreshToken: 'rt-1',
          expiresAt: new Date(Date.now() - 10_000).toISOString(),
          accountTarget: 'biz',
          teamId: null,
          loginMethod: 'device-flow',
          user: { id: 'u1', isBiz: true },
        },
        SITE_CN,
      );
      let writes = 0;
      let refreshPostCount = 0;
      const backfillEntered = Promise.withResolvers();
      const backfillGate = Promise.withResolvers();
      const mgr = createSiteAuthManager({
        siteId: SITE_CN,
        store: {
          async read() { return stored; },
          async write(_s, v) { writes += 1; stored = v; return v; },
          async clear() { stored = null; },
        },
        machineIdPath: path.join(dir, 'mid-self-2'),
        fetchForEndpoint: () => async (url) => {
          if (url.endsWith(MANAGED_REFRESH_PATH)) {
            refreshPostCount += 1;
            return jsonRes({
              device_token: 'fresh-tok-2',
              refresh_token: 'rt-2-rotated',
              expires_in: 3600,
            });
          }
          if (url.includes('/account-context')) {
            backfillEntered.resolve();
            await backfillGate.promise;
            return jsonRes({ user: { id: 'u1' }, team_id: 't1' });
          }
          return jsonRes({});
        },
      });
      const acA = new AbortController();
      const acB = new AbortController();
      const pA = mgr.resolveAuth({ signal: acA.signal });
      await backfillEntered.promise;
      const pB = mgr.resolveAuth({ signal: acB.signal });
      acA.abort();
      backfillGate.resolve();
      await assert.rejects(() => pA, (e) => e.name === 'AbortError');
      const resB = await pB;
      assert.equal(refreshPostCount, 1);
      assert.equal(writes, 1);
      assert.equal(stored.refreshToken, 'rt-2-rotated', '已轮换 refreshToken 不得因调用方 A 取消而丢失');
      assert.equal(resB.credential.token, 'fresh-tok-2');
      mgr.dispose();
    }

    // 3) refreshManagedDeviceToken HTTP 429 与 408 归入 REFRESH_NETWORK（retryable: true）
    for (const status of [429, 408]) {
      await assert.rejects(
        () =>
          refreshManagedDeviceToken({
            siteId: SITE_CN,
            endpoint: 'https://gw.invalid',
            credential: { token: 't', refreshToken: 'rt' },
            fetchImpl: async () => jsonRes({ errorMessage: 'transient' }, status),
          }),
        (e) => e.code === ErrorCode.REFRESH_NETWORK && e.retryable === true,
      );
    }

    // 4) enableDesktopReuse 写盘失败：有托管凭据时不得清库（applied:false）；无托管凭据时标 applied:true
    {
      let stored = normalizeManagedCredential(
        { token: 'pat-keep', loginMethod: 'pat', accountTarget: 'c' },
        SITE_CN,
      );
      const mgrWithManaged = createSiteAuthManager({
        siteId: SITE_CN,
        store: {
          async read() { return stored; },
          async write(_s, v) { stored = v; return v; },
          async clear() { stored = null; },
        },
        isDesktopReusePaused: () => true,
        setDesktopReusePaused: () => ({ paused: false, persisted: false, error: 'EACCES' }),
        desktopSeam: {
          async getValidCredential() { return { token: 'desk-tok', user: { id: 'u1' } }; },
        },
      });
      const res1 = await mgrWithManaged.enableDesktopReuse();
      assert.equal(res1.ok, false);
      assert.equal(res1.applied, false);
      assert.equal(res1.persisted, false);
      assert.equal(res1.code, 'NOT_PERSISTED');
      assert.equal(stored?.token, 'pat-keep', '写盘失败时不得删除现有托管凭据');
      mgrWithManaged.dispose();

      let pausedNoManaged = true;
      const mgrEmpty = createSiteAuthManager({
        siteId: SITE_CN,
        store: {
          async read() { return null; },
          async write() {},
          async clear() {},
        },
        isDesktopReusePaused: () => pausedNoManaged,
        setDesktopReusePaused: (_s, v) => {
          pausedNoManaged = v;
          return { paused: v, persisted: false, error: 'EACCES' };
        },
        desktopSeam: {
          async getValidCredential() { return { token: 'desk-tok', user: { id: 'u1' } }; },
        },
      });
      const res2 = await mgrEmpty.enableDesktopReuse();
      assert.equal(res2.ok, false);
      assert.equal(res2.applied, true);
      assert.equal(res2.persisted, false);
      assert.equal(res2.code, 'NOT_PERSISTED');
      assert.equal(res2.authSource, 'desktop-app');
      mgrEmpty.dispose();
    }
  });
});
