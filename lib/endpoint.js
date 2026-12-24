/**
 * 网关端点解析（VPC 支持的核心）。
 *
 * ── 背景 ─────────────────────────────────────────────────────
 * 企业 VPC 租户（如 <tenant>.vpc.qwenwork.cn）的 access token 只在
 * **本租户的 VPC 网关**上有效；打公有云 gateway.qwenwork.cn 会得到
 * 401 INVALID_TOKEN（"token is invalid"），与登录态无关。
 *
 * 网关地址的可靠来源 = 凭据 access token（JWT）的 **iss claim**：
 *   - VPC 租户：iss = https://<tenant>.vpc.qwenwork.cn/realms/qwenwork
 *     → 网关 = https://<tenant>.vpc.qwenwork.cn（实测 200）；
 *   - 公有云租户：iss 落在公有云 Keycloak 域（不含 ".vpc."）→ 回落
 *     DEFAULT_ENDPOINT（公有云网关），行为与旧版完全一致。
 *
 * 实测依据（2026-10-23，企业 VPC 租户探针脚本，已清理）：
 *   - VPC /api/v1/adapter/user/account-context → 200（quota/plan 齐全）；
 *   - VPC /algo/api/v2/model/list?Encode=1（WASM 签名）→ 200 真实目录；
 *   - VPC /algo/.../agent_chat_generation（WASM 签名）→ 200 流式推理；
 *   - 同一 token 打公有云 → 401 INVALID_TOKEN。
 *
 * @module dsh-qwen-connect/endpoint
 */

/** 公有云网关（与 auth.js / signer-session.js 的缺省值保持一致）。 */
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import path from 'node:path';
import { Readable } from 'node:stream';
import tls from 'node:tls';
import zlib from 'node:zlib';
import { DEFAULT_BASE_URL } from './auth.js';
import {
  SITE_CN,
  SITES,
  normalizeGatewayOrigin,
  normalizeSiteId,
  siteOf,
} from './sites.js';

/** 企业 VPC 端点的判定标记：iss origin / 网关 origin 含此子域即视为 VPC。 */
export const VPC_MARKER = '.vpc.';

const PUBLIC_GATEWAY_ORIGINS = new Set([
  SITES.cn.gateway,
  SITES.intl.gateway,
]);

/**
 * 粗解 JWT payload（不改名、不校验签名——这里只读 iss）。
 * @param {string} token
 * @returns {object|null}
 */
export function decodeJwtPayload(token) {
  if (typeof token !== 'string' || token.length === 0) return null;
  const parts = token.split('.');
  if (parts.length < 2) return null;
  try {
    const b64 = parts[1].replace(/-/g, '+').replace(/_/g, '/');
    const json = Buffer.from(b64, 'base64').toString('utf8');
    const payload = JSON.parse(json);
    return typeof payload === 'object' && payload !== null ? payload : null;
  } catch {
    return null;
  }
}

/**
 * 从凭据派生网关端点。
 *
 * 规则（永不抛错）：
 *   1. 合法的 https:// `credential?.gatewayOrigin`（值非法时忽略）；
 *   2. JWT `iss` 的 origin 若含 ".vpc." → 该租户网关；
 *   3. 回退 `siteOf(normalizeSiteId(siteId)).gateway`（cn 默认与 DEFAULT_BASE_URL 一致）。
 *
 * @param {object|null} credential 归一化凭据（至少含 token，可选 gatewayOrigin）
 * @param {string} [siteId='cn']
 * @returns {string} 网关 origin（无尾斜杠）
 */
export function resolveGatewayEndpoint(credential, siteId = SITE_CN) {
  const rawOrigin = credential?.gatewayOrigin;
  if (typeof rawOrigin === 'string' && rawOrigin.trim() !== '') {
    try {
      const normalized = normalizeGatewayOrigin(rawOrigin);
      if (normalized) return normalized;
    } catch {
      /* 非法 gatewayOrigin 忽略，保持不抛语义 */
    }
  }
  const iss = decodeJwtPayload(credential?.token ?? '')?.iss ?? '';
  if (typeof iss === 'string' && iss.length > 0) {
    try {
      const origin = new URL(iss).origin;
      if (origin.startsWith('https://') && origin.includes(VPC_MARKER)) return origin;
    } catch {
      /* iss 不是合法 URL → 回落公有云 */
    }
  }
  const resolvedSite = siteOf(normalizeSiteId(siteId));
  return resolvedSite.gateway || DEFAULT_BASE_URL;
}

function hasCustomTlsEnv() {
  if (typeof process === 'undefined' || !process.env) return false;
  const caCert = (process.env.QWEN_VPC_CA_CERT ?? '').trim();
  return caCert !== '' || process.env.QWEN_VPC_INSECURE_TLS === '1';
}

/**
 * 是否企业 VPC / 自定义证书端点。
 * - 包含 `.vpc.` 标记；
 * - 或在显式配置了 `QWEN_VPC_CA_CERT` / `QWEN_VPC_INSECURE_TLS=1` 时，
 *   非默认公有云网关（非 gateway.qwenwork.cn / gateway.qwenwork.ai）的 https origin。
 *
 * @param {string} endpoint
 */
export function isVpcEndpoint(endpoint) {
  if (typeof endpoint !== 'string' || endpoint.trim() === '') return false;
  if (endpoint.includes(VPC_MARKER)) return true;
  if (!hasCustomTlsEnv()) return false;
  try {
    const parsed = new URL(endpoint);
    if (parsed.protocol !== 'https:') return false;
    return !PUBLIC_GATEWAY_ORIGINS.has(parsed.origin);
  } catch {
    return false;
  }
}

/**
 * 只给这一跳 VPC HTTPS 关掉证书校验。keepAlive 关闭，避免测试进程被空闲套接字挂住。
 * 公有云和其他主机继续走全局 fetch，进程级 NODE_TLS_REJECT_UNAUTHORIZED 不动。
 */
const insecureAgent = new https.Agent({ keepAlive: false, rejectUnauthorized: false });

/** 按路径 + PEM 内容复用的自定义 CA Agent 缓存（仅在显式配置 QWEN_VPC_CA_CERT 时使用）。 */
const caAgentCache = new Map();
const MAX_CA_AGENT_CACHE = 8;

const TLS_CERT_ERROR_CODES = new Set([
  'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
  'UNABLE_TO_GET_ISSUER_CERT',
  'UNABLE_TO_GET_ISSUER_CERT_LOCALLY',
  'SELF_SIGNED_CERT_IN_CHAIN',
  'DEPTH_ZERO_SELF_SIGNED_CERT',
  'CERT_HAS_EXPIRED',
  'CERT_NOT_YET_VALID',
  'CERT_REVOKED',
  'ERR_TLS_CERT_ALTNAME_INVALID',
  'ERR_TLS_CERT_SIGNATURE_ALGORITHM_UNSUPPORTED',
  'ERR_TLS_INVALID_CONTEXT',
  'HOSTNAME_MISMATCH',
  'INVALID_PURPOSE',
]);

/**
 * 识别常见 TLS 证书校验错误（含 undici / fetch 将底层错误包在 cause 中的形态）。
 * 永不抛。
 *
 * @param {unknown} error
 * @returns {boolean}
 */
export function isTlsCertError(error) {
  if (error === null || typeof error !== 'object') return false;
  const visited = new Set();
  const queue = [{ node: error, depth: 0 }];
  while (queue.length > 0) {
    const { node, depth } = queue.shift();
    if (node === null || typeof node !== 'object' || visited.has(node) || depth > 6) continue;
    visited.add(node);
    const code = /** @type {any} */ (node).code;
    if (typeof code === 'string' && TLS_CERT_ERROR_CODES.has(code)) return true;
    const cause = /** @type {any} */ (node).cause;
    if (cause !== undefined && cause !== null && typeof cause === 'object') {
      queue.push({ node: cause, depth: depth + 1 });
    }
    const errors = /** @type {any} */ (node).errors;
    if (Array.isArray(errors)) {
      for (const item of errors) {
        if (item !== null && typeof item === 'object') {
          queue.push({ node: item, depth: depth + 1 });
        }
      }
    }
  }
  return false;
}

function dynamicGlobalFetch(url, init) {
  return globalThis.fetch(url, init);
}

function loadVpcCaAgent(caCertPath) {
  const rawPath = typeof caCertPath === 'string' ? caCertPath.trim() : '';
  if (rawPath === '') {
    throw new Error('QWEN_VPC_CA_CERT path is empty');
  }
  const resolved = path.resolve(rawPath);
  let pem;
  try {
    pem = fs.readFileSync(resolved, 'utf8');
  } catch (error) {
    throw new Error(`Failed to read QWEN_VPC_CA_CERT from "${resolved}": ${error.message}`, {
      cause: error,
    });
  }
  if (typeof pem !== 'string' || !pem.includes('-----BEGIN ')) {
    throw new Error(`Invalid QWEN_VPC_CA_CERT PEM at "${resolved}": missing PEM header`);
  }
  const cacheKey = `${resolved}\0${pem}`;
  let agent = caAgentCache.get(cacheKey);
  if (agent === undefined) {
    try {
      tls.createSecureContext({ ca: pem });
    } catch (error) {
      throw new Error(`Invalid QWEN_VPC_CA_CERT PEM at "${resolved}": ${error.message}`, {
        cause: error,
      });
    }
    agent = new https.Agent({ keepAlive: false, ca: pem, rejectUnauthorized: true });
    if (caAgentCache.size >= MAX_CA_AGENT_CACHE) {
      const oldest = caAgentCache.keys().next().value;
      if (oldest !== undefined) caAgentCache.delete(oldest);
    }
    caAgentCache.set(cacheKey, agent);
  }
  return agent;
}

const HOP_BY_HOP = new Set([
  'connection', 'keep-alive', 'proxy-connection', 'transfer-encoding', 'upgrade',
  'content-encoding', 'content-length',
]);

function headerRecord(headers) {
  const out = {};
  const list = new Headers(headers ?? {});
  for (const [key, value] of list) out[key] = value;
  return out;
}

function decodedBody(res) {
  const encoding = String(res.headers['content-encoding'] ?? '').toLowerCase();
  if (encoding.includes('gzip')) return res.pipe(zlib.createGunzip());
  if (encoding.includes('deflate')) return res.pipe(zlib.createInflate());
  if (encoding.includes('br')) return res.pipe(zlib.createBrotliDecompress());
  return res;
}

function responseHeaders(res) {
  const headers = new Headers();
  for (const [key, value] of Object.entries(res.headers)) {
    if (HOP_BY_HOP.has(key) || value === undefined) continue;
    for (const item of Array.isArray(value) ? value : [value]) {
      try { headers.append(key, String(item)); } catch { /* fetch 禁止的头 */ }
    }
  }
  return headers;
}

function requestWithTlsAgent(url, init = {}, { agent, rejectUnauthorized }) {
  const target = new URL(url);
  const secure = target.protocol === 'https:';
  const transport = secure ? https : http;
  const signal = init.signal;
  if (signal?.aborted) {
    return Promise.reject(signal.reason instanceof Error ? signal.reason : new Error('The operation was aborted'));
  }
  const payload = init.body === undefined || init.body === null ? null : Buffer.from(init.body);
  return new Promise((resolve, reject) => {
    const req = transport.request({
      protocol: target.protocol,
      hostname: target.hostname,
      port: target.port || (secure ? 443 : 80),
      path: `${target.pathname}${target.search}`,
      method: init.method ?? 'GET',
      headers: headerRecord(init.headers),
      agent: secure ? agent : undefined,
      rejectUnauthorized,
    }, (res) => {
      const stream = decodedBody(res);
      resolve(new Response(Readable.toWeb(stream), {
        status: res.statusCode ?? 0,
        headers: responseHeaders(res),
      }));
    });
    const fail = (error) => reject(error);
    req.on('error', fail);
    if (signal) {
      const onAbort = () => {
        req.destroy(signal.reason instanceof Error ? signal.reason : new Error('The operation was aborted'));
      };
      signal.addEventListener('abort', onAbort, { once: true });
      req.on('close', () => signal.removeEventListener('abort', onAbort));
    }
    if (payload) req.end(payload);
    else req.end();
  });
}

/**
 * VPC 网关这一跳的 fetch。证书校验只在这次请求上放行，不改全局 dispatcher，
 * 也不碰 NODE_TLS_REJECT_UNAUTHORIZED。响应体按 content-encoding 解开，
 * 使调用方拿到的字节与全局 fetch 一致。
 *
 * 在 Bun 运行时下优先走原生 `globalThis.fetch(..., { tls: { rejectUnauthorized: false } })`：
 * 既复用原生 BoringSSL HTTP Keep-Alive / HTTP/2 连接池（消除 `node:https` 关闭 keepAlive
 * 带来的数秒冷握手毛刺），又自动遵守宿主（如 magpie）挂在 `globalThis.fetch` 上的代理配置。
 *
 * @param {string | URL} url
 * @param {RequestInit} [init]
 */
export function fetchWithoutTlsVerify(url, init = {}) {
  if (typeof globalThis.Bun !== 'undefined') {
    return globalThis.fetch(url, {
      ...init,
      tls: { ...(init?.tls ?? {}), rejectUnauthorized: false },
    });
  }
  return requestWithTlsAgent(url, init, { agent: insecureAgent, rejectUnauthorized: false });
}

/**
 * VPC 网关普遍使用企业内网自签证书。只返回这一跳要用的 fetch：
 * - 非 VPC 端点返回动态读取 globalThis.fetch 的代理（不固化构造时引用）；
 * - VPC 端点若显式配置 `QWEN_VPC_CA_CERT` 则使用该 PEM 作为信任根严格校验证书
 *   （读取/解析失败时显式报错，绝不静默降级为跳过校验）；
 * - 未配置 `QWEN_VPC_CA_CERT` 时走 fetchWithoutTlsVerify。
 * 不设置 NODE_TLS_REJECT_UNAUTHORIZED，进程里其他 HTTPS 仍校验证书。
 *
 * @param {string} endpoint
 * @returns {typeof fetch}
 */
export function relaxTlsForVpc(endpoint) {
  if (!isVpcEndpoint(endpoint)) return dynamicGlobalFetch;
  const caCertPath = typeof process !== 'undefined' ? (process.env?.QWEN_VPC_CA_CERT ?? '').trim() : '';
  if (caCertPath !== '') {
    return async (url, init = {}) => {
      const agent = loadVpcCaAgent(caCertPath);
      return requestWithTlsAgent(url, init, { agent, rejectUnauthorized: true });
    };
  }
  return fetchWithoutTlsVerify;
}
