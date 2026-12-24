/**
 * 多站点常量、别名解析与企业专属网关 origin 校验。
 *
 * 零外部依赖；不涉及任何凭证读取或落盘。
 *
 * @module dsh-qwen-connect/sites
 */

import { QwenAuthError, ErrorCode } from './errors.js';

export const SITE_CN = 'cn';
export const SITE_INTL = 'intl';
export const SITE_IDS = Object.freeze([SITE_CN, SITE_INTL]);

export const DEFAULT_CONTEXT_WINDOW = 1_000_000;
export const DEFAULT_MAX_OUTPUT_TOKENS = 131_072;
export const HARD_MAX_OUTPUT_TOKENS = 393_216;

export const SITES = Object.freeze({
  [SITE_CN]: Object.freeze({
    id: SITE_CN,
    label: 'QwenWork',
    provider: 'qwenwork',
    gateway: 'https://gateway.qwenwork.cn',
    billing: 'https://qwenwork.cn',
    clientId: 'e883ade2-e6e3-4d6d-adf7-f92ceff5fdcb',
    redirectUri: 'qwenwork-cn://',
    appVersion: '2.9.1',
    appBuild: '26122201',
    appReleaseVersion: '2.9.1-26122201',
    appMode: 'general',
    credentialFile: 'qwenwork-desktop.json',
    envCredentialFile: 'QWENWORK_CREDENTIAL_FILE',
  }),
  [SITE_INTL]: Object.freeze({
    id: SITE_INTL,
    label: 'QwenWork Global',
    provider: 'qwenwork-intl',
    gateway: 'https://gateway.qwenwork.ai',
    billing: 'https://qwenwork.ai',
    clientId: 'cc65e5fc-05bd-4f5d-a4e8-0df19aa3d75a',
    redirectUri: 'qwenwork://',
    appVersion: '2.9.1',
    appBuild: '26122201',
    appReleaseVersion: '2.9.1-26122201',
    appMode: 'general',
    credentialFile: 'qwenwork-global.json',
    envCredentialFile: 'QWENWORK_INTL_CREDENTIAL_FILE',
  }),
});

const SITE_ALIASES = Object.freeze({
  cn: SITE_CN,
  china: SITE_CN,
  qwenwork: SITE_CN,
  'qwenwork-cn': SITE_CN,
  intl: SITE_INTL,
  global: SITE_INTL,
  ai: SITE_INTL,
  international: SITE_INTL,
  'qwenwork-intl': SITE_INTL,
  'qwenwork-global': SITE_INTL,
});

const CONTROL_OR_SPACE_RE = /[\u0000-\u001f\u007f\s]/;
const DNS_HOST_RE = /^[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*$/;
const IPV6_HOST_RE = /^\[[0-9a-fA-F:.]+\]$/;
const EXPLICIT_SCHEME_RE = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//;
const NON_HTTP_SCHEME_RE = /^(?:javascript|data|file|ftp|vbscript|blob|about):/i;

/**
 * 解析站点别名；未知或非字符串返回 `undefined`。
 *
 * @param {unknown} value
 * @returns {'cn' | 'intl' | undefined}
 */
export function parseSiteId(value) {
  if (typeof value !== 'string') return undefined;
  const key = value.trim().toLowerCase();
  if (key === '') return undefined;
  return Object.prototype.hasOwnProperty.call(SITE_ALIASES, key) ? SITE_ALIASES[key] : undefined;
}

/**
 * 归一化站点 id；无法识别时回退 `fallback`。
 *
 * @param {unknown} value
 * @param {'cn' | 'intl'} [fallback='cn']
 * @returns {'cn' | 'intl'}
 */
export function normalizeSiteId(value, fallback = SITE_CN) {
  return parseSiteId(value) ?? fallback;
}

/**
 * 是否为已知站点 id 或别名。
 *
 * @param {unknown} value
 * @returns {boolean}
 */
export function isKnownSite(value) {
  return parseSiteId(value) !== undefined;
}

/**
 * 取站点配置对象（支持别名；缺省 cn，未知抛 RangeError）。
 *
 * @param {string} [siteId='cn']
 */
export function siteOf(siteId = SITE_CN) {
  const id = parseSiteId(siteId);
  if (!id) {
    throw new RangeError(`Unknown QwenWork siteId: ${String(siteId)}`);
  }
  return SITES[id];
}

/**
 * 从 provider id（如 `qwenwork` / `llm-qwenwork-intl`）推断站点 id。
 *
 * @param {unknown} provider
 * @returns {'cn' | 'intl' | undefined}
 */
export function siteIdOfProvider(provider) {
  if (typeof provider !== 'string') return undefined;
  const key = provider.trim().toLowerCase();
  if (key === '') return undefined;
  const direct = parseSiteId(key);
  if (direct) return direct;
  if (key.startsWith('llm-')) {
    return parseSiteId(key.slice(4));
  }
  return undefined;
}

/**
 * 严格校验并归一化企业专属网关 origin：
 * - `null` / `undefined` / 空串或仅含空白（无 NUL）返回 `undefined`；
 * - 含控制字符或中间空白一律抛 `INVALID_GATEWAY_ORIGIN`；
 * - 无 scheme 时补 `https://`；
 * - 仅允许 `https:`、无 userinfo、无路径（允许 `''` 或 `'/'`）、无 query/hash、合法非空 hostname；
 * - 返回无尾斜杠的 `url.origin`。
 *
 * @param {unknown} input
 * @returns {string | undefined}
 */
export function normalizeGatewayOrigin(input) {
  if (input === undefined || input === null) return undefined;
  if (typeof input !== 'string') {
    throw new QwenAuthError(ErrorCode.INVALID_GATEWAY_ORIGIN, '网关地址必须是字符串。');
  }
  if (input.includes('\0')) {
    throw new QwenAuthError(ErrorCode.INVALID_GATEWAY_ORIGIN, '网关地址包含非法控制字符。');
  }
  const trimmed = input.trim();
  if (trimmed === '') return undefined;
  if (CONTROL_OR_SPACE_RE.test(trimmed)) {
    throw new QwenAuthError(ErrorCode.INVALID_GATEWAY_ORIGIN, '网关地址不得包含空白或控制字符。');
  }
  if (NON_HTTP_SCHEME_RE.test(trimmed)) {
    throw new QwenAuthError(ErrorCode.INVALID_GATEWAY_ORIGIN, '网关地址仅支持 https:// 协议。');
  }

  const candidate = EXPLICIT_SCHEME_RE.test(trimmed) ? trimmed : `https://${trimmed}`;
  if (candidate.includes('?') || candidate.includes('#') || candidate.includes('@')) {
    throw new QwenAuthError(
      ErrorCode.INVALID_GATEWAY_ORIGIN,
      '网关地址不得包含用户名、密码、查询参数或片段。',
    );
  }

  let url;
  try {
    url = new URL(candidate);
  } catch (cause) {
    throw new QwenAuthError(
      ErrorCode.INVALID_GATEWAY_ORIGIN,
      '网关地址不是合法的 HTTPS origin。',
      { cause },
    );
  }

  if (url.protocol !== 'https:') {
    throw new QwenAuthError(ErrorCode.INVALID_GATEWAY_ORIGIN, '网关地址仅支持 https:// 协议。');
  }
  if (url.username !== '' || url.password !== '') {
    throw new QwenAuthError(ErrorCode.INVALID_GATEWAY_ORIGIN, '网关地址不得包含用户名或密码。');
  }
  if (url.pathname !== '' && url.pathname !== '/') {
    throw new QwenAuthError(ErrorCode.INVALID_GATEWAY_ORIGIN, '网关地址不得包含路径。');
  }
  if (url.search !== '' || url.hash !== '') {
    throw new QwenAuthError(ErrorCode.INVALID_GATEWAY_ORIGIN, '网关地址不得包含查询参数或片段。');
  }

  const host = url.hostname;
  if (host === '' || (!DNS_HOST_RE.test(host) && !IPV6_HOST_RE.test(host))) {
    throw new QwenAuthError(ErrorCode.INVALID_GATEWAY_ORIGIN, '网关地址的主机名非法。');
  }

  return url.origin;
}
