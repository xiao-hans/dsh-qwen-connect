/**
 * 错误分类：所有对外抛出的错误都带稳定的 `code`，
 * 调用方（DSH 集成层 / 设置卡片）据此给出可操作提示。
 */

export const ErrorCode = {
  /** 凭据文件不存在（用户从未登录过 App，或路径不对） */
  CREDENTIALS_MISSING: 'CREDENTIALS_MISSING',
  /** 凭据文件存在但不是 Chromium v10 加密格式 */
  CREDENTIALS_MALFORMED: 'CREDENTIALS_MALFORMED',
  /** 当前平台不支持（目前仅实现 Windows DPAPI） */
  UNSUPPORTED_PLATFORM: 'UNSUPPORTED_PLATFORM',
  /** DPAPI 解主密钥失败（换过 Windows 用户 / 凭据被其他用户加密 / helper 不可用） */
  DPAPI_FAILED: 'DPAPI_FAILED',
  /** AES-GCM 解密或认证标签校验失败（主密钥不匹配 / 文件损坏） */
  DECRYPT_FAILED: 'DECRYPT_FAILED',
  /** 解密成功但内容不是合法 JSON 或缺关键字段 */
  SCHEMA_INVALID: 'SCHEMA_INVALID',
  /** token 已过期且刷新失败 */
  TOKEN_EXPIRED_NO_REFRESH: 'TOKEN_EXPIRED_NO_REFRESH',
  /** 刷新请求被服务端拒绝（refresh_token 失效/被撤销） */
  REFRESH_REJECTED: 'REFRESH_REJECTED',
  /** 刷新过程中的网络/传输故障（可重试） */
  REFRESH_NETWORK: 'REFRESH_NETWORK',
  /** REST 调用被服务端拒绝（401/403） */
  API_UNAUTHORIZED: 'API_UNAUTHORIZED',
  /** REST 调用其它非 2xx */
  API_ERROR: 'API_ERROR',
  /** 企业专属域名/网关 origin 格式非法 */
  INVALID_GATEWAY_ORIGIN: 'INVALID_GATEWAY_ORIGIN',
  /** Personal Access Token 无效或被服务端拒绝 */
  PAT_INVALID: 'PAT_INVALID',
  /** 浏览器设备授权登录等待超时 */
  LOGIN_TIMEOUT: 'LOGIN_TIMEOUT',
  /** MaaS 短期令牌签发失败 */
  MAAS_MINT_FAILED: 'MAAS_MINT_FAILED',
  /** 模型目录响应结构不符合预期 */
  CATALOG_SCHEMA_INVALID: 'CATALOG_SCHEMA_INVALID',
  /** SSE 单事件或缓冲区超出上限 */
  SSE_OVERFLOW: 'SSE_OVERFLOW',
  /** TLS 证书校验失败 */
  TLS_CERTIFICATE: 'TLS_CERTIFICATE',
};

/** 面向用户的、可操作的修复建议 */
const HINTS = {
  [ErrorCode.CREDENTIALS_MISSING]:
    '未找到千问办公（QwenWorkCN）登录凭据。请先启动 QwenWorkCN 桌面应用并完成登录。',
  [ErrorCode.CREDENTIALS_MALFORMED]:
    '凭据文件格式不是预期的 Chromium v10 加密格式，可能已损坏。请重新登录 QwenWorkCN 桌面应用。',
  [ErrorCode.UNSUPPORTED_PLATFORM]:
    '凭据解密依赖 Windows DPAPI，当前平台不受支持。',
  [ErrorCode.DPAPI_FAILED]:
    'DPAPI 解密主密钥失败。常见原因：凭据由另一个 Windows 用户加密、系统凭据库被重置。请重新登录 QwenWorkCN 桌面应用。',
  [ErrorCode.DECRYPT_FAILED]:
    '凭据 AES-GCM 解密失败（主密钥不匹配或文件损坏）。请重新登录 QwenWorkCN 桌面应用。',
  [ErrorCode.SCHEMA_INVALID]:
    '凭据内容结构不符合预期。请重新登录 QwenWorkCN 桌面应用以重建凭据。',
  [ErrorCode.TOKEN_EXPIRED_NO_REFRESH]:
    '登录已过期且自动续期失败。请重新打开 QwenWorkCN 桌面应用以刷新登录态。',
  [ErrorCode.REFRESH_REJECTED]:
    '续期请求被服务端拒绝（refresh token 可能已撤销）。请重新打开 QwenWorkCN 桌面应用完成登录。',
  [ErrorCode.REFRESH_NETWORK]:
    '续期时网络请求失败，请检查网络后重试。',
  [ErrorCode.API_UNAUTHORIZED]:
    '接口鉴权失败，登录态可能已失效。请重新打开 QwenWorkCN 桌面应用。',
  [ErrorCode.API_ERROR]:
    '接口调用失败。',
  [ErrorCode.INVALID_GATEWAY_ORIGIN]:
    '网关地址格式非法。请输入有效的 https:// 域名（不含路径、查询参数或凭据）。',
  [ErrorCode.PAT_INVALID]:
    'Personal Access Token 无效或已被拒绝。请检查并重新粘贴有效令牌。',
  [ErrorCode.LOGIN_TIMEOUT]:
    '等待浏览器授权登录超时。请重新发起登录后重试。',
  [ErrorCode.MAAS_MINT_FAILED]:
    '签发 MaaS 访问令牌失败。请检查登录态与网络状态后重试。',
  [ErrorCode.CATALOG_SCHEMA_INVALID]:
    '模型目录响应结构不符合预期。',
  [ErrorCode.SSE_OVERFLOW]:
    '上游 SSE 事件超出允许大小上限，连接已中止。',
  [ErrorCode.TLS_CERTIFICATE]:
    'TLS 证书校验失败。若使用企业内网或私有 CA，请配置 QWEN_VPC_CA_CERT。',
};

export class QwenAuthError extends Error {
  /**
   * @param {string} code 稳定的错误分类
   * @param {string} message 面向开发者的细节描述（不得包含任何凭据明文）
   * @param {{ cause?: unknown, recovery?: string, retryable?: boolean }} [opts]
   */
  constructor(code, message, opts = {}) {
    super(message, opts.cause !== undefined ? { cause: opts.cause } : undefined);
    this.name = 'QwenAuthError';
    this.code = code;
    this.recovery = opts.recovery ?? HINTS[code] ?? '';
    this.retryable = opts.retryable ?? false;
  }

  /** 供 UI 展示的单行提示 */
  toUserMessage() {
    return this.recovery ? `${this.message} ${this.recovery}` : this.message;
  }

  toJSON() {
    return {
      name: this.name,
      code: this.code,
      message: this.message,
      recovery: this.recovery,
      retryable: this.retryable,
    };
  }
}

export function isQwenAuthError(e) {
  return e instanceof QwenAuthError;
}

/**
 * 递归展开 `error.cause` 与 `AggregateError.errors`，拼接底层真实错误消息，
 * 避免如 Node fetch 只剩外层 `fetch failed` 而丢失网络根因。
 *
 * @param {unknown} error
 * @param {number} [maxDepth=5]
 * @returns {string}
 */
export function formatErrorChain(error, maxDepth = 5) {
  const limit = Number.isInteger(maxDepth) && maxDepth >= 0 ? maxDepth : 5;
  const seen = new Set();

  function visit(err, depth) {
    if (err === null || err === undefined) return '';
    if (typeof err !== 'object') return String(err);
    if (seen.has(err)) return '';
    seen.add(err);

    const rawMsg = typeof err.message === 'string' ? err.message.trim() : '';
    const rawCode = typeof err.code === 'string' && err.code.trim() !== '' ? err.code.trim() : '';
    const isAgg = Array.isArray(err.errors);
    let head = '';
    if (rawMsg !== '' && !(isAgg && rawMsg === 'AggregateError')) {
      head = rawMsg;
    } else if (rawCode !== '') {
      head = rawCode;
    } else if (!isAgg) {
      head = typeof err.name === 'string' && err.name !== '' ? err.name : String(err);
    }

    if (depth >= limit) return head;

    let combined = head;
    if (isAgg && err.errors.length > 0) {
      const subParts = [];
      for (const child of err.errors) {
        const text = visit(child, depth + 1);
        if (text !== '' && text !== combined && !subParts.includes(text)) {
          subParts.push(text);
        }
      }
      if (subParts.length > 0) {
        const aggText = subParts.join(' | ');
        combined = combined !== '' ? `${combined}: ${aggText}` : aggText;
      }
    }

    if (err.cause !== undefined && err.cause !== null) {
      const causeText = visit(err.cause, depth + 1);
      if (causeText !== '' && causeText !== combined && !combined.endsWith(`: ${causeText}`)) {
        combined = combined !== '' ? `${combined}: ${causeText}` : causeText;
      }
    }

    if (combined === '' && isAgg) {
      return rawMsg !== '' ? rawMsg : 'AggregateError';
    }
    return combined;
  }

  return visit(error, 0);
}

const REDACT_JSON_FIELD_RE =
  /((?:["'])(?:access_token|refresh_token|device_token|personal_token|token|secret|authorization)(?:["'])\s*:\s*)(?:"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*')/giu;
const REDACT_JSON_TRUNCATED_RE =
  /((?:["'])(?:access_token|refresh_token|device_token|personal_token|token|secret|authorization)(?:["'])\s*:\s*)(?:"[^"\r\n]*|'[^'\r\n]*)/giu;
const REDACT_BEARER_RE =
  /\bBearer\s+(?:COSY\.[A-Za-z0-9._\-…]+|eyJ[A-Za-z0-9_.\-…]*|[^\s"',;}&]+)/giu;
const REDACT_COSY_RE = /\bCOSY\.[A-Za-z0-9._\-…]+/gu;
const REDACT_JWT_RE = /\beyJ[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]*){0,2}(?:\.\.\.|…)?/gu;
const REDACT_SK_RE = /\bsk-[A-Za-z0-9_-]+/gu;
const REDACT_QUERY_PARAM_RE =
  /([?&])(?:access_token|refresh_token|device_token|personal_token|id_token|token|code|secret|verifier|nonce)=[^&\s"'#)}\]]*/giu;
const REDACT_KV_RE =
  /\b(?:access_token|refresh_token|device_token|personal_token|id_token|token|secret|verifier|nonce|password)=[^&\s"'#)}\]]*/giu;
const REDACT_AUTH_HEADER_RE = /\b(authorization\s*:\s*)[^\s"',;}\r\n]+/giu;

/**
 * 统一脱敏错误消息、日志和响应摘要中的凭据明文与敏感参数。
 *
 * @param {unknown} text
 * @returns {string}
 */
export function redactSecrets(text) {
  if (text === null || text === undefined) return '';
  let out = typeof text === 'string' ? text : String(text);
  if (out === '') return '';
  return out
    .replace(REDACT_JSON_FIELD_RE, '$1"[redacted]"')
    .replace(REDACT_JSON_TRUNCATED_RE, '$1"[redacted]"')
    .replace(REDACT_BEARER_RE, '[redacted]')
    .replace(REDACT_COSY_RE, '[redacted]')
    .replace(REDACT_JWT_RE, '[redacted]')
    .replace(REDACT_SK_RE, '[redacted]')
    .replace(REDACT_QUERY_PARAM_RE, '$1[redacted]')
    .replace(REDACT_KV_RE, '[redacted]')
    .replace(REDACT_AUTH_HEADER_RE, '$1[redacted]');
}

function abortErrorFromSignal(signal) {
  if (signal?.reason instanceof Error) return signal.reason;
  if (signal?.reason !== undefined) return new DOMException(String(signal.reason), 'AbortError');
  return new DOMException('The operation was aborted', 'AbortError');
}

/**
 * 有界读取响应文本：优先按字节流式读取，超限立刻 cancel 并截断返回；
 * 兼容仅提供 `.text()` 的单测轻量 Response mock。
 *
 * @param {any} res
 * @param {{ maxBytes?: number, signal?: AbortSignal }} [opts]
 * @returns {Promise<string>}
 */
export async function readBoundedResponseText(res, { maxBytes = 2 * 1024 * 1024, signal } = {}) {
  if (!res || typeof res !== 'object') return '';
  if (signal?.aborted) throw abortErrorFromSignal(signal);

  const limit = Number.isFinite(maxBytes) && maxBytes >= 0 ? Math.floor(maxBytes) : 2 * 1024 * 1024;

  if (typeof res.body?.getReader === 'function') {
    const reader = res.body.getReader();
    const chunks = [];
    let totalBytes = 0;
    const encoder = new TextEncoder();
    let onAbort;
    const abortPromise = signal
      ? new Promise((_, reject) => {
          onAbort = () => {
            const err = abortErrorFromSignal(signal);
            try {
              void Promise.resolve(reader.cancel(err)).catch(() => {});
            } catch {
              /* ignore */
            }
            reject(err);
          };
          signal.addEventListener('abort', onAbort, { once: true });
        })
      : null;

    try {
      for (;;) {
        if (signal?.aborted) throw abortErrorFromSignal(signal);
        const readPromise = reader.read();
        const step = abortPromise ? await Promise.race([readPromise, abortPromise]) : await readPromise;
        if (step?.done) break;
        const value = step?.value;
        if (value === null || value === undefined) continue;
        const bytes =
          value instanceof Uint8Array
            ? value
            : typeof value === 'string'
              ? encoder.encode(value)
              : new Uint8Array(value);
        if (bytes.byteLength === 0) continue;
        if (totalBytes + bytes.byteLength > limit) {
          const remaining = Math.max(0, limit - totalBytes);
          if (remaining > 0) chunks.push(bytes.subarray(0, remaining));
          await Promise.resolve(reader.cancel('Response exceeded maxBytes')).catch(() => {});
          break;
        }
        chunks.push(bytes);
        totalBytes += bytes.byteLength;
      }
    } finally {
      if (signal && onAbort) signal.removeEventListener('abort', onAbort);
      try {
        reader.releaseLock?.();
      } catch {
        /* ignore */
      }
    }

    if (chunks.length === 0) return '';
    const decoder = new TextDecoder('utf-8', { fatal: false });
    let out = '';
    for (let i = 0; i < chunks.length; i += 1) {
      out += decoder.decode(chunks[i], { stream: i < chunks.length - 1 });
    }
    out += decoder.decode();
    return out;
  }

  if (typeof res.text === 'function') {
    let raw;
    if (signal) {
      let onAbort;
      const abortPromise = new Promise((_, reject) => {
        onAbort = () => reject(abortErrorFromSignal(signal));
        signal.addEventListener('abort', onAbort, { once: true });
      });
      try {
        raw = await Promise.race([res.text(), abortPromise]);
      } finally {
        signal.removeEventListener('abort', onAbort);
      }
    } else {
      raw = await res.text();
    }
    const text = typeof raw === 'string' ? raw : String(raw ?? '');
    if (limit === 0) return '';
    if (text.length * 3 <= limit) return text;
    const encoded = new TextEncoder().encode(text);
    if (encoded.byteLength <= limit) return text;
    return new TextDecoder('utf-8', { fatal: false }).decode(encoded.subarray(0, limit));
  }

  return '';
}
