/**
 * 网关与 MaaS 请求头构造（零依赖纯函数）。
 *
 * @module dsh-qwen-connect/site-headers
 */

import { randomUUID } from 'node:crypto';

export const DESKTOP_CLIENT_REQUEST_SOURCE = 'qwenwork_desktop';

/**
 * 将 Node 平台标识映射为上游客户端设备类型。
 *
 * @param {string} [platform=process.platform]
 * @returns {'windows' | 'macos' | 'linux' | 'unknown'}
 */
export function resolveDeviceType(platform = process.platform) {
  if (platform === 'win32') return 'windows';
  if (platform === 'darwin') return 'macos';
  if (platform === 'linux') return 'linux';
  return 'unknown';
}

export function mergeHeadersCaseInsensitive(...layers) {
  const out = {};
  for (const layer of layers) {
    if (!layer || typeof layer !== 'object' || Array.isArray(layer)) continue;
    for (const [key, value] of Object.entries(layer)) {
      if (value === undefined || value === null) continue;
      const lower = key.toLowerCase();
      for (const existingKey of Object.keys(out)) {
        if (existingKey !== key && existingKey.toLowerCase() === lower) {
          delete out[existingKey];
        }
      }
      out[key] = String(value);
    }
  }
  return out;
}

/**
 * 构造网关 REST / 认证请求客户端头。
 *
 * @param {{ appVersion: string, appReleaseVersion: string, appBuild: string, appMode?: string }} site
 * @param {{ token?: string, accept?: string, platform?: string, arch?: string, requestId?: string, extraHeaders?: Record<string, string> }} [opts]
 * @returns {Record<string, string>}
 */
export function buildGatewayClientHeaders(site, opts = {}) {
  const appVersion = site?.appVersion ?? '2.9.1';
  const appReleaseVersion = site?.appReleaseVersion ?? `${appVersion}-26122201`;
  const appBuild = site?.appBuild ?? '26122201';
  const appMode = site?.appMode ?? 'general';
  const platform = opts.platform ?? process.platform;
  const arch = opts.arch ?? process.arch;
  const headers = {
    Accept: opts.accept ?? 'application/json',
    'User-Agent': `qwenwork/${appVersion}`,
    'X-QwenWork-Version': appVersion,
    'X-QwenWork-Release-Version': appReleaseVersion,
    'X-QwenWork-Build': appBuild,
    'X-QwenWork-Platform': platform,
    'X-QwenWork-Arch': arch,
    'X-QwenWork-Channel': 'stable',
    'X-QwenWork-App-Mode': appMode,
  };
  if (typeof opts.token === 'string' && opts.token !== '') {
    headers.Authorization = `Bearer ${opts.token}`;
  }
  if (typeof opts.requestId === 'string' && opts.requestId !== '') {
    headers['X-Request-Id'] = opts.requestId;
  }
  return mergeHeadersCaseInsensitive(headers, opts.extraHeaders);
}

/**
 * 构造 MaaS 推理请求头。
 *
 * @param {{
 *   token?: string,
 *   sessionId?: string,
 *   requestId?: string,
 *   traceId?: string,
 *   requestSetId?: string,
 *   taskType?: string,
 *   accept?: string,
 *   userAgent?: string,
 *   extraHeaders?: Record<string, string>,
 * }} [opts]
 * @returns {Record<string, string>}
 */
export function buildMaasRequestHeaders({
  token,
  sessionId,
  requestId,
  traceId,
  requestSetId,
  taskType,
  accept = 'text/event-stream',
  userAgent,
  extraHeaders,
} = {}) {
  const canonical = {
    Accept: accept,
    'Content-Type': 'application/json',
    'x-mm-client-request-id':
      typeof requestId === 'string' && requestId !== '' ? requestId : randomUUID(),
    'x-mm-client-trace-id':
      typeof traceId === 'string' && traceId !== ''
        ? traceId
        : randomUUID().replaceAll('-', ''),
    'x-mm-client-request-source': DESKTOP_CLIENT_REQUEST_SOURCE,
    'x-mm-device-type': resolveDeviceType(),
  };
  if (typeof token === 'string' && token !== '') {
    canonical.Authorization = `Bearer ${token}`;
  }
  if (typeof sessionId === 'string' && sessionId !== '') {
    canonical['x-session-id'] = sessionId;
  }
  if (typeof requestSetId === 'string' && requestSetId !== '') {
    canonical['x-mm-request-set'] = requestSetId;
  }
  if (typeof taskType === 'string' && taskType !== '') {
    canonical['x-mm-client-request-task-type'] = taskType;
  }
  if (typeof userAgent === 'string' && userAgent !== '') {
    canonical['User-Agent'] = userAgent;
  }
  return mergeHeadersCaseInsensitive(extraHeaders, canonical);
}
