/**
 * Token 刷新（device token）。
 *
 * 实测确认的契约（2026-02-21 验证，HTTP 200）：
 *   POST https://gateway.qwenwork.cn/api/v1/deviceToken/refresh
 *   Content-Type: application/json
 *   body: { "refresh_token": "<auth-v2.dat 里的 refreshToken 原值>" }
 *   → { device_token, refresh_token, token_type, expires_at, expires_in, created_at }
 *
 * 重要事实：
 *  - 字段名必须是 snake_case（`refresh_token`）；camelCase 的 `refreshToken`
 *    与任何 `loginDeviceId` / `device_id` 字段都会被拒为
 *    {"errorCode":"INVALID_REFRESH_REQUEST",...,"reason":"not_allowed"}。
 *    即：刷新**不需要** loginDeviceId，也不接受它。
 *  - 不需要 Authorization 头（带与不带均 200）。
 *  - 响应会**轮换 refresh_token**：新值必须回写凭据文件，否则下次刷新会失败
 *    并可能破坏 App 的登录态。
 *  - /api/v1/jobToken/refresh 返回 404，非有效端点。
 */

import fs from 'node:fs';
import {
  QwenAuthError,
  ErrorCode,
  formatErrorChain,
  redactSecrets,
  readBoundedResponseText,
} from './errors.js';
import {
  decryptCredentialsFile,
  decryptV10,
  encryptV10,
  isTokenExpired,
  loadCredentials,
  normalizeCredentials,
} from './credentials.js';

export const DEFAULT_BASE_URL = 'https://gateway.qwenwork.cn';
export const REFRESH_PATH = '/api/v1/deviceToken/refresh';
export const AUTH_FILE = 'auth-v2.dat';

// ---------------------------------------------------------------------------
// 刷新并发防护
// ---------------------------------------------------------------------------

/** 距过期还剩多久就开始主动刷新（5 分钟）。 */
export const REFRESH_LEAD_MS = 5 * 60_000;

/** 被拒的 refresh token 的冷却期（5 分钟）：期间不再重试，防止把登录态刷死。 */
export const RELOGIN_GAP_MS = 5 * 60_000;

/** 提前续期失败回退旧凭据的最小剩余有效时长（60 秒）。 */
export const PROACTIVE_FALLBACK_MIN_REMAINING_MS = 60_000;

/** spent 表的记忆时长（1 小时）：一个 refresh token 换来的新 token 记多久。 */
export const KEEP_SPENT_MS = 60 * 60_000;

/** 进程内串行化：refreshToken -> 在途的刷新 Promise。并发 getValidToken 只等它，不重复发 POST。 */
const inFlightRefresh = new Map();

/** spent 表：refreshToken -> { got: {token, refreshToken, expiresAt}, at }。拿着旧凭据快照的后续调用顺链拿到最新一代，不再花一次刷新。 */
const spentRefresh = new Map();

/** 拒绝记录：refreshToken -> 被拒时刻（ opts.now / Date.now()）。 */
const rejectedRefresh = new Map();

/** 提前续期失败冷却表：refreshToken -> 失败时刻（opts.now / Date.now()）。 */
const proactiveCooldown = new Map();

const SPENT_TABLE_LIMIT = 32;

/** 仅测试用：清空进程内的并发防护状态（与 models.js 的 resetCatalog / perf.js 的 resetPerf 同一惯例）。 */
export function resetRefreshGuard() {
  inFlightRefresh.clear();
  spentRefresh.clear();
  rejectedRefresh.clear();
  proactiveCooldown.clear();
}

/** 顺着 spent 链把旧快照换成最新一代；没有记录时原样返回（保持对象身份，不动 thenable）。 */
function followSpent(creds, now) {
  let current = creds;
  let fromSpent = false;
  for (let i = 0; i < 16 && typeof current?.refreshToken === 'string' && current.refreshToken !== ''; i++) {
    const entry = spentRefresh.get(current.refreshToken);
    if (!entry || now - entry.at > KEEP_SPENT_MS) break;
    // 展开成普通对象（顺带去掉 loadCredentials 的 thenable 包装）
    current = { ...current, ...entry.got };
    fromSpent = true;
  }
  return { creds: current, fromSpent };
}

/** 磁盘凭据是否比内存新（App 与本插件共写同一 auth-v2.dat：expiresAt 更晚，或 token 已轮换）。 */
function diskCredentialsAreNewer(disk, memory) {
  if (!disk || !memory) return false;
  const d = disk.expiresAt?.getTime() ?? null;
  const m = memory.expiresAt?.getTime() ?? null;
  if (d !== null && (m === null || d > m)) return true;
  return disk.token !== memory.token;
}

/**
 * 进锁后重读磁盘凭据。失败/没有可重读的来源返回 null（当作没有更新）。
 *
 * 注意：只重读与本次调用同源的文件——凭证解密只走 credentials 模块，
 * 不在这里发明第二条解密路径。
 */
function rereadDiskCredentials(creds, opts = {}) {
  const io = opts.io ?? fs;
  try {
    if (creds?.sourceFile && creds?.masterKey) {
      const raw = decryptCredentialsFile(creds.sourceFile, creds.masterKey);
      return normalizeCredentials(raw, {
        source: creds.source,
        sourceFile: creds.sourceFile,
        appDataDir: creds.appDataDir ?? null,
        masterKey: creds.masterKey,
      });
    }
    const dir = opts.appDataDir ?? creds?.appDataDir;
    if (dir) return loadCredentials({ appDataDir: dir });
  } catch {
    /* 重读失败不阻断刷新：按内存凭据继续 */
  }
  return null;
}

/** 冷却期检查：同一 refresh token 刚被拒过且未出 RELOGIN_GAP，直接 REFRESH_REJECTED，不发请求。 */
function assertNotRecentlyRejected(refreshToken, now) {
  if (typeof refreshToken !== 'string' || refreshToken === '') return;
  const rejectedAt = rejectedRefresh.get(refreshToken);
  if (rejectedAt === undefined) return;
  if (now - rejectedAt < RELOGIN_GAP_MS) {
    throw new QwenAuthError(
      ErrorCode.REFRESH_REJECTED,
      `续期请求刚被拒绝（${Math.max(1, Math.ceil((now - rejectedAt) / 60_000))} 分钟内），冷却期内不再重试；请稍后再试，或重新打开 QwenWorkCN 桌面应用。`,
    );
  }
  rejectedRefresh.delete(refreshToken);
}

function isInCooldownMap(map, refreshToken, now) {
  if (typeof refreshToken !== 'string' || refreshToken === '') return false;
  const at = map.get(refreshToken);
  if (at === undefined) return false;
  if (now - at < RELOGIN_GAP_MS) return true;
  map.delete(refreshToken);
  return false;
}

function rememberCooldown(map, refreshToken, now) {
  if (typeof refreshToken !== 'string' || refreshToken === '') return;
  map.set(refreshToken, now);
  while (map.size > SPENT_TABLE_LIMIT) {
    map.delete(map.keys().next().value);
  }
}

/** 记录一次成功的刷新（spent 表 + 表大小上限）。 */
function rememberSpent(spentToken, got, now) {
  spentRefresh.set(spentToken, { got, at: now });
  while (spentRefresh.size > SPENT_TABLE_LIMIT) {
    spentRefresh.delete(spentRefresh.keys().next().value);
  }
}

/** 刷新请求体构造函数：只允许 refresh_token */
export function buildRefreshBody(refreshToken) {
  return { refresh_token: refreshToken };
}

function decodeJwtExp(token, now) {
  if (typeof token !== 'string' || token.length === 0) return null;
  const parts = token.split('.');
  if (parts.length < 2) return null;
  try {
    const b64 = parts[1].replace(/-/g, '+').replace(/_/g, '/');
    const payload = JSON.parse(Buffer.from(b64, 'base64').toString('utf8'));
    const exp = payload?.exp;
    if (typeof exp !== 'number' || !Number.isFinite(exp) || exp <= 0) return null;
    const expMs = exp * 1000;
    if (expMs <= now) return null;
    const d = new Date(expMs);
    return Number.isNaN(d.getTime()) ? null : d;
  } catch {
    return null;
  }
}

function resolveExpiryFromFields(atRaw, inRaw, now) {
  const explicit = atRaw ? toDate(atRaw) : null;
  if (explicit) return explicit;
  if (typeof inRaw === 'number' && Number.isFinite(inRaw) && inRaw > 0) {
    const d = new Date(now + inRaw * 1000);
    return Number.isNaN(d.getTime()) ? null : d;
  }
  return null;
}

/**
 * 解析刷新响应，保持字段名兼容（服务端用 snake_case，但做一次兜底）。
 * @param {any} json
 * @param {{ now?: number }} [opts]
 * @returns {{ token: string, refreshToken: string|null, expiresAt: Date|null, expiresIn: number|null, createdAt: Date|null, refreshTokenExpiresAt?: Date }}
 */
export function parseRefreshResponse(json, opts = {}) {
  const token = json?.device_token ?? json?.deviceToken ?? json?.token ?? null;
  if (typeof token !== 'string' || token.length === 0) {
    throw new QwenAuthError(
      ErrorCode.REFRESH_REJECTED,
      '刷新响应中未包含 device_token。',
    );
  }
  const now = typeof opts.now === 'number' && Number.isFinite(opts.now) ? opts.now : Date.now();
  const rt = json?.refresh_token ?? json?.refreshToken ?? null;
  const expiresAtRaw = json?.expires_at ?? json?.expiresAt ?? null;
  const expiresInRaw = json?.expires_in ?? json?.expiresIn ?? null;
  const expiresIn = typeof expiresInRaw === 'number' && Number.isFinite(expiresInRaw) ? expiresInRaw : null;
  const expiresAt =
    resolveExpiryFromFields(expiresAtRaw, expiresIn, now) ?? decodeJwtExp(token, now);

  const rtExpiresAtRaw = json?.refresh_token_expires_at ?? json?.refreshTokenExpiresAt ?? null;
  const rtExpiresInRaw = json?.refresh_token_expires_in ?? json?.refreshTokenExpiresIn ?? null;
  const refreshTokenExpiresAt = resolveExpiryFromFields(rtExpiresAtRaw, rtExpiresInRaw, now);

  return {
    token,
    refreshToken: typeof rt === 'string' && rt.length > 0 ? rt : null,
    expiresAt,
    expiresIn,
    createdAt: json?.created_at ? toDate(json.created_at) : null,
    ...(refreshTokenExpiresAt ? { refreshTokenExpiresAt } : {}),
  };
}

function toDate(v) {
  const d = v instanceof Date ? v : new Date(v);
  return Number.isNaN(d.getTime()) ? null : d;
}

/**
 * 发起刷新请求。网络层与解析层分离，便于单测注入 fetch。
 *
 * @param {string} refreshToken
 * @param {{ baseUrl?: string, fetchImpl?: typeof fetch, timeoutMs?: number, now?: number }} [opts]
 * @returns {Promise<ReturnType<typeof parseRefreshResponse>>}
 */
export async function requestTokenRefresh(refreshToken, opts = {}) {
  if (typeof refreshToken !== 'string' || refreshToken.length === 0) {
    throw new QwenAuthError(
      ErrorCode.REFRESH_REJECTED,
      '凭据中没有 refresh token，无法自动续期。请重新打开 QwenWorkCN 桌面应用。',
    );
  }
  const baseUrl = opts.baseUrl ?? DEFAULT_BASE_URL;
  const doFetch = opts.fetchImpl ?? globalThis.fetch;
  if (typeof doFetch !== 'function') {
    throw new QwenAuthError(ErrorCode.REFRESH_NETWORK, '当前运行环境没有可用的 fetch 实现。');
  }
  const timeoutMs = opts.timeoutMs ?? 15_000;
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), timeoutMs);

  let res;
  let text = '';
  try {
    res = await doFetch(baseUrl + REFRESH_PATH, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json',
        // 与 App 一致的客户端标识；实测不带也可以，但带上更稳妥
        'user-agent': 'qoderwork/1.0.5',
      },
      body: JSON.stringify(buildRefreshBody(refreshToken)),
      signal: ac.signal,
    });
    try {
      text = await readBoundedResponseText(res, { signal: ac.signal });
    } catch (readErr) {
      if (ac.signal.aborted || readErr?.name === 'AbortError' || readErr?.name === 'TimeoutError') {
        throw readErr;
      }
      if (res.ok) throw readErr;
      text = '';
    }
  } catch (e) {
    throw new QwenAuthError(
      ErrorCode.REFRESH_NETWORK,
      `续期请求失败（网络错误）：${redactSecrets(formatErrorChain(e))}`,
      { cause: e, retryable: true },
    );
  } finally {
    clearTimeout(timer);
  }

  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    /* 非 JSON 响应 */
  }

  if (res.status === 401 || res.status === 403) {
    const codePart = json?.errorCode ? `, ${redactSecrets(String(json.errorCode))}` : '';
    throw new QwenAuthError(
      ErrorCode.REFRESH_REJECTED,
      `续期请求被拒绝（HTTP ${res.status}${codePart}）。`,
    );
  }
  if (!res.ok) {
    const rawDetail = json?.errorCode ?? json?.errorMessage ?? text;
    const detail = redactSecrets(String(rawDetail ?? '')).slice(0, 200);
    // 4xx 里的 INVALID_REFRESH_REQUEST 属于「refresh token 无效」，归为不可重试
    if (res.status >= 400 && res.status < 500) {
      throw new QwenAuthError(
        ErrorCode.REFRESH_REJECTED,
        `续期请求被拒绝（HTTP ${res.status}）：${detail}`,
      );
    }
    throw new QwenAuthError(
      ErrorCode.REFRESH_NETWORK,
      `续期请求失败（HTTP ${res.status}）：${detail}`,
      { retryable: true },
    );
  }
  if (!json) {
    throw new QwenAuthError(ErrorCode.REFRESH_REJECTED, '续期响应不是合法 JSON。');
  }
  return parseRefreshResponse(json, { now: opts.now });
}

// ---------------------------------------------------------------------------
// 回写
// ---------------------------------------------------------------------------

/**
 * 把刷新结果回写进原凭据文件（原子替换，写失败重试 3 次），保持 v10 加密。
 *
 * 关键点：服务端会轮换 refresh_token，若不回写，App 与本插件会各自持有
 * 不同代际的 refresh token，导致后续刷新互相失效。**写到一半失败**同样危险
 * （旧 refresh token 已被上游花掉），所以 tmp+rename 失败要退避重试。
 *
 * @param {object} creds loadCredentials() 的返回值
 * @param {Buffer|null} masterKey 32 字节主密钥
 * @param {{ token: string, refreshToken: string|null, expiresAt: Date|null, refreshTokenExpiresAt?: Date|null }} refreshed
 * @param {{ dryRun?: boolean, io?: object, writeAttempts?: number, retryDelayMs?: number }} [opts]
 *   io 可注入 fs 子集（测试用）；writeAttempts 默认 3；retryDelayMs 默认 50（线性退避）。
 * @returns {{ written: boolean, reason?: string, file?: string }}
 */
function tempCredentialFile(filePath) {
  return `${filePath}.${process.pid}.${Math.random().toString(36).slice(2, 8)}.tmp`;
}

export function persistRefreshedCredentials(creds, masterKey, refreshed, opts = {}) {
  const file = creds.sourceFile;
  if (!file) return { written: false, reason: 'no-source-file' };
  if (opts.dryRun) return { written: false, reason: 'dry-run' };
  const io = opts.io ?? fs;
  if (!masterKey || masterKey.length !== 32) {
    return { written: false, reason: `invalid-master-key(len=${masterKey?.length ?? 0})` };
  }

  let original;
  try {
    original = JSON.parse(readDecryptedRaw(file, masterKey, io));
  } catch (e) {
    return { written: false, reason: `re-read-failed: ${e.message}` };
  }

  // 只改动 token 相关字段，其余（user/identityVersion/...）原样保留
  original.token = refreshed.token;
  if (refreshed.refreshToken) original.refreshToken = refreshed.refreshToken;
  if (refreshed.expiresAt) original.expiresAt = refreshed.expiresAt.toISOString();
  if (refreshed.refreshTokenExpiresAt) {
    original.refreshTokenExpiresAt = refreshed.refreshTokenExpiresAt.toISOString();
  }

  const payload = encryptV10(JSON.stringify(original), masterKey);
  const tmp = tempCredentialFile(file);
  const res = writeAtomicallyWithRetry(tmp, file, payload, {
    io,
    attempts: opts.writeAttempts,
    retryDelayMs: opts.retryDelayMs,
  });
  if (!res.written) return { written: false, reason: `write-failed: ${res.reason}` };
  return { written: true, file };
}

const PERSIST_WRITE_ATTEMPTS = 3;

/**
 * tmp 写入 + rename 的原子替换，失败退避重试（默认 3 次 / 50ms 线性退避）。
 *
 * persist 的签名是同步的（调用方不等 Promise），退避用 Atomics.wait 阻塞——
 * 只在已经失败的异常路径上付这个代价，正常一次写成功不进入等待。
 *
 * @returns {{ written: true } | { written: false, reason: string }}
 */
function writeAtomicallyWithRetry(tmpFile, file, data, opts = {}) {
  const io = opts.io ?? fs;
  const attempts = Math.max(1, opts.attempts ?? PERSIST_WRITE_ATTEMPTS);
  const retryDelayMs = opts.retryDelayMs ?? 50;
  let lastError;
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    if (attempt > 0) sleepSync(retryDelayMs * attempt);
    try {
      io.writeFileSync(tmpFile, data, { mode: 0o600 });
      io.renameSync(tmpFile, file); // 同目录原子替换
      return { written: true };
    } catch (e) {
      lastError = e;
      try {
        io.rmSync(tmpFile, { force: true });
      } catch {
        /* 清理失败不遮掉原始错误 */
      }
    }
  }
  return { written: false, reason: lastError?.message ?? 'unknown write failure' };
}

/** 同步退避（仅用于失败重试路径；环境不支持时立即重试）。 */
function sleepSync(ms) {
  if (!(ms > 0)) return;
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  } catch {
    /* ignore */
  }
}

function readDecryptedRaw(file, masterKey, io = fs) {
  return decryptV10(io.readFileSync(file), masterKey);
}

// ---------------------------------------------------------------------------
// 对外入口
// ---------------------------------------------------------------------------

/**
 * 返回一个当前有效的 token：未过期直接返回，临近过期/已过期则刷新。
 *
 * 并发防护（进程内，不做跨主机锁）：
 *   ① 提前刷新：距过期不足 REFRESH_LEAD_MS(5min) 就刷，不等真过期；
 *   ② 串行化：同一 refresh token 同一时刻只发一次 refresh POST，并发调用共享结果；
 *   ③ 磁盘较新采用：进锁后重读 auth-v2.dat，App 刚刷过（expiresAt 更晚 / token 已换）
 *      就直接用磁盘值，不再花一次刷新；
 *   ④ spent 表：本进程刚用某 refresh token 换来的新 token 记住 1 小时，拿着旧凭据
 *      快照的调用顺链拿到最新一代；
 *   ⑤ RELOGIN_GAP：同一 refresh token 被拒后 5 分钟内不重试，直接 REFRESH_REJECTED。
 *
 * 刷新体保持 `{refresh_token}` 单键——实测契约拒绝多字段（加 target/team_id 会被判
 *
 * @param {{ appDataDir?: string, forceRefresh?: boolean, now?: number, skewMs?: number,
 *           baseUrl?: string, fetchImpl?: typeof fetch, onRefresh?: Function,
 *           persist?: boolean, io?: object }} [opts]
 * @returns {Promise<{ token: string, credentials: object, refreshed: boolean, warning?: string }>}
 */
export async function getValidToken(opts = {}) {
  const baseCreds = opts.credentials ?? loadCredentials({ appDataDir: opts.appDataDir });
  const now = opts.now ?? Date.now();
  const readOnly = opts.readOnly === true || opts.allowRefresh === false;
  // 只读复用模式不做 5 分钟提前续期，也不发起 refresh POST 或写回 auth-v2.dat
  const skewMs = readOnly
    ? Math.max(0, opts.skewMs ?? 30_000)
    : Math.max(opts.skewMs ?? 0, REFRESH_LEAD_MS);
  let waitRounds = 0;

  for (;;) {
    const { creds: snapshot, fromSpent } = followSpent(baseCreds, now);
    let creds = snapshot;
    const expired = opts.forceRefresh === true || isTokenExpired(creds, skewMs, now);
    if (!expired) {
      // fromSpent：这一代是本进程早先刷出来的（不是本次调用刷的），但仍是一次刷新产物
      return { token: creds.token, credentials: creds, refreshed: fromSpent };
    }

    if (readOnly) {
      const disk = creds.sourceFile ? rereadDiskCredentials(creds, opts) : null;
      if (disk && !isTokenExpired(disk, skewMs, now)) {
        if (typeof opts.onRefresh === 'function') opts.onRefresh(disk, null);
        return { token: disk.token, credentials: disk, refreshed: false };
      }
      throw new QwenAuthError(
        ErrorCode.TOKEN_EXPIRED_NO_REFRESH,
        '本机千问办公 App 登录已过期（只读复用模式不会改写本机凭据文件）。请打开千问办公 App 刷新登录，或改用插件内浏览器 / 企业域名 / PAT 登录。',
      );
    }

    if (!creds.refreshToken) {
      throw new QwenAuthError(
        ErrorCode.TOKEN_EXPIRED_NO_REFRESH,
        `登录已过期（expiresAt=${creds.expiresAt?.toISOString() ?? 'unknown'}）且凭据中没有 refresh token。`,
      );
    }

    // ② 串行化：有同 token 的刷新在途就先等它结束（成败都由下一轮重新判定），
    //    避免并发把同一个 refresh token 花两次。
    const wait = inFlightRefresh.get(creds.refreshToken);
    if (wait && waitRounds < 4) {
      waitRounds += 1;
      await wait.then(() => {}, () => {});
      continue;
    }

    // ③ 磁盘较新采用：App 与我们共写同一份凭据文件
    if (opts.forceRefresh !== true) {
      const disk = rereadDiskCredentials(creds, opts);
      if (disk && diskCredentialsAreNewer(disk, creds)) {
        if (!isTokenExpired(disk, skewMs, now)) {
          return { token: disk.token, credentials: disk, refreshed: false };
        }
        // 磁盘是新一代但已过期：拿它的 refresh token 去刷（旧代可能已被上游花掉）
        creds = disk;
      }
    }

    const remainingMs =
      creds.expiresAt instanceof Date ? creds.expiresAt.getTime() - now : Number.NEGATIVE_INFINITY;
    const canProactiveFallback =
      opts.forceRefresh !== true &&
      creds.expiresAt instanceof Date &&
      remainingMs > PROACTIVE_FALLBACK_MIN_REMAINING_MS;

    // 提前续期冷却期内：未真过期且距真实过期剩余 > 60s 时，直接复用原凭据
    if (
      canProactiveFallback &&
      (isInCooldownMap(proactiveCooldown, creds.refreshToken, now) ||
        isInCooldownMap(rejectedRefresh, creds.refreshToken, now))
    ) {
      return { token: creds.token, credentials: creds, refreshed: false };
    }

    // ⑤ 被拒冷却期：刚被拒的 token 不再连刷，防止把登录态刷死
    assertNotRecentlyRejected(creds.refreshToken, now);

    const attempt = requestTokenRefresh(creds.refreshToken, {
      baseUrl: opts.baseUrl,
      fetchImpl: opts.fetchImpl,
      timeoutMs: opts.timeoutMs,
      now,
    });
    inFlightRefresh.set(creds.refreshToken, attempt);

    let refreshed;
    try {
      refreshed = await attempt;
    } catch (e) {
      if (e instanceof QwenAuthError && e.code === ErrorCode.REFRESH_REJECTED) {
        rememberCooldown(rejectedRefresh, creds.refreshToken, now);
      }
      if (
        canProactiveFallback &&
        e instanceof QwenAuthError &&
        (e.code === ErrorCode.REFRESH_NETWORK || e.code === ErrorCode.REFRESH_REJECTED)
      ) {
        rememberCooldown(proactiveCooldown, creds.refreshToken, now);
        return { token: creds.token, credentials: creds, refreshed: false };
      }
      throw e;
    } finally {
      inFlightRefresh.delete(creds.refreshToken);
    }

    const next = {
      ...creds,
      token: refreshed.token,
      refreshToken: refreshed.refreshToken ?? creds.refreshToken,
      expiresAt: refreshed.expiresAt ?? creds.expiresAt,
      sourceFile: creds.sourceFile,
    };

    // ④ spent 表：记下「花掉哪个 refresh token、换来了什么」
    rememberSpent(creds.refreshToken, {
      token: next.token,
      refreshToken: next.refreshToken,
      expiresAt: next.expiresAt,
    }, now);

    let warning;
    // 回写轮换后的 refresh token（默认开启；失败只警告不阻断本次调用）
    if (opts.persist !== false && creds.sourceFile) {
      const res = persistRefreshedCredentials(creds, creds.masterKey, refreshed, {
        dryRun: opts.dryRun,
        io: opts.io,
        retryDelayMs: opts.retryDelayMs,
      });
      if (!res.written && !opts.dryRun) {
        warning = `续期成功但未能回写凭据文件（${res.reason}）；请重新打开 QwenWorkCN 以同步登录态。`;
      }
    }

    if (typeof opts.onRefresh === 'function') {
      opts.onRefresh(next, refreshed);
    }

    return { token: next.token, credentials: next, refreshed: true, warning };
  }
}
