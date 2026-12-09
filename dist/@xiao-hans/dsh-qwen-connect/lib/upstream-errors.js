/**
 * 上游失败分类表：厂商 code → HTTP 语义的**唯一判定源**。
 *
 * 为什么需要它
 * ────────────
 * 千问办公（QwenWork）把「排队」「额度用尽」「内容审核」「请求非法」「真鉴权失效」
 * 全部塞进同一条 HTTP 401/403 通道里，语义只写在响应体的 `code` 字段上。旧代码
 * 只看 HTTP 状态码，于是 **10605（排队）被当成鉴权失败**：凭证被清、下一次请求
 * 换号重取，账号在队列里的位置也一起丢掉。
 *
 * 本模块把判定收敛成一张纯函数表，后续所有分片（队列语义、目录回落、额度渲染）
 * 只消费这里的结论，不再各自判断一次。判定输入只有信封/响应体里的字段：
 * `code`、`isQueued`、`serviceAvailable`、`message`——**HTTP 状态码不决定语义**，
 * 它只在「code 未命中任何表项」时作为兜底（保住透传状态码的既有行为）。
 *
 * 语义取值（six 种，其余一律不新增）：
 *   - `queued`         排队中：503 + Retry-After，**绝不失效凭证**
 *   - `rate-limited`   额度/频率用尽：429
 *   - `content-filter` 内容安全拒绝：400 + `content_filter` 类型
 *   - `bad-request`    请求本身不合法：400，**不换账号**
 *   - `upstream-error` 上游自身故障（含 429 "All models failed"）：502 或原状态
 *   - `auth-lapsed`    真鉴权失效：401 + 允许失效凭证
 *
 * 代码来源：qoder Magpie 插件 `packages/qoder/index.mjs:1822-1930` 的 failure()
 * （常量与分支顺序逐条核对，非复制实现）。**表项顺序即优先级**：406 同时出现在
 * `content-filter` 与 `bad-request` 的 code 集合里（上游两个常量都收了它），
 * 参考实现先判内容审核，故 `content-filter` 排在前面。
 *
 * 红线：本文件所有导出函数**永不抛**（解析失败一律降级为兜底结论），零运行时依赖。
 *
 * @module dsh-qwen-connect/upstream-errors
 */

/** 排队 code：上游把「模型队列忙」写成 10605。 */
export const QUEUED_CODE = '10605';

/** 排队响应缺 `retryAfterSeconds` 时的默认等待（毫秒），对应参考实现的 BUSY_WAIT=30s。 */
export const BUSY_WAIT_MS = 30_000;

/** 429「额度/频率用尽」的 code 集合（计划/积分耗尽）。 */
const QUOTA_CODES = ['110', '112', '113', '114', '115', '116', '117', '118', '119', '122'];

/** 内容安全拒绝的 code（上游用 406 同时表达「内容不安全」与「请求不被接受」，先判前者）。 */
const CONTENT_CODES = ['406'];

/** 请求本身被拒（敏感内容之外的：不支持的模型、输入过长、媒体过多、自定义模型不可用）。 */
const REQUEST_CODES = ['406', '416', '430', '80411', '80412', '100400', '100401', '100403'];

/** 上游自身故障的自述（Qoder 用 400 送出，语义上是 502）。 */
const UPSTREAM_FAILED_PATTERN = /\berror in upstream response\b/i;

/**
 * 分类表本体（供测试与文档直接引用）。
 *
 * 每项的 `codes` 是命中的响应体 code 集合；`auth-lapsed` 与兜底不靠 code，
 * 因此 code 集合为空。**顺序即优先级**。
 */
export const UPSTREAM_FAILURE_TABLE = Object.freeze([
  Object.freeze({
    semantic: 'queued',
    codes: Object.freeze([QUEUED_CODE]),
    httpStatus: 503,
    retryAfterMs: BUSY_WAIT_MS,
    invalidateCredential: false,
  }),
  Object.freeze({
    semantic: 'rate-limited',
    codes: Object.freeze(QUOTA_CODES),
    httpStatus: 429,
    retryAfterMs: null,
    invalidateCredential: false,
  }),
  Object.freeze({
    semantic: 'content-filter',
    codes: Object.freeze(CONTENT_CODES),
    httpStatus: 400,
    retryAfterMs: null,
    invalidateCredential: false,
    errorType: 'content_filter',
  }),
  Object.freeze({
    semantic: 'bad-request',
    codes: Object.freeze(REQUEST_CODES),
    httpStatus: 400,
    retryAfterMs: null,
    invalidateCredential: false,
  }),
  Object.freeze({
    semantic: 'upstream-error',
    codes: Object.freeze([]),
    httpStatus: 502,
    retryAfterMs: null,
    invalidateCredential: false,
  }),
  Object.freeze({
    semantic: 'auth-lapsed',
    codes: Object.freeze([]),
    httpStatus: 401,
    retryAfterMs: null,
    invalidateCredential: true,
  }),
]);

/** semantic → 表项（表内唯一）。 */
const ROWS = new Map(UPSTREAM_FAILURE_TABLE.map((row) => [row.semantic, row]));

/**
 * code → semantic。按表顺序取第一个命中，因此 406 落在 `content-filter`。
 *
 * @type {Map<string, string>}
 */
const CODE_INDEX = (() => {
  const index = new Map();
  for (const row of UPSTREAM_FAILURE_TABLE) {
    for (const code of row.codes) {
      if (!index.has(code)) index.set(code, row.semantic);
    }
  }
  return index;
})();

/**
 * 把任意输入归一成 code 字符串。
 *
 * ⚠️ 这里踩过 `Number(null)===0` 的坑：null / undefined 必须归一成空串，
 * 否则 `null` 会被当成 code `"0"`，之后任何「数字表」都可能被误命中。
 *
 * @param {unknown} value
 * @returns {string}
 */
function normalizeCode(value) {
  if (value === null || value === undefined) return '';
  if (typeof value === 'number') return Number.isFinite(value) ? String(value) : '';
  if (typeof value === 'boolean' || typeof value === 'object') return '';
  const text = String(value).trim();
  return text === 'null' || text === 'undefined' ? '' : text;
}

/** 取表项的一份可变副本（调用方可以安全改写返回值）。 */
function verdictOf(semantic, overrides = {}) {
  const row = ROWS.get(semantic);
  return {
    semantic: row.semantic,
    httpStatus: row.httpStatus,
    retryAfterMs: row.retryAfterMs,
    invalidateCredential: row.invalidateCredential,
    ...(row.errorType === undefined ? {} : { errorType: row.errorType }),
    ...overrides,
  };
}

/** 只把 4xx/5xx 当成可透传状态；其余一律 undefined（由兜底给 502）。 */
function normalizeHttpStatus(value) {
  const status = Number(value);
  if (!Number.isFinite(status)) return null;
  if (status < 400 || status > 599) return null;
  return Math.trunc(status);
}

/**
 * 判定一次上游失败的语义。**永不抛。**
 *
 * @param {{
 *   bodyCode?: unknown,        // 响应体/信封里的 code（字符串或数字都行）
 *   message?: string,          // 上游给人的话（用于 upstream-error 自述匹配）
 *   isQueued?: boolean,        // 队列状态：仍在排队
 *   serviceAvailable?: boolean,// 队列状态：服务可用
 *   httpStatus?: number,       // HTTP 状态码：**只作兜底**，不参与语义判定
 * }} [input]
 * @returns {{ semantic: string, httpStatus: number, retryAfterMs: number|null,
 *             invalidateCredential: boolean, errorType?: string }}
 */
export function classifyUpstreamFailure(input = {}) {
  const source = input === null || typeof input !== 'object' ? {} : input;
  const bodyCode = normalizeCode(source.bodyCode);
  const message = typeof source.message === 'string' ? source.message : '';

  // 1. 排队优先于一切：code 10605、或队列状态明确说「排着 / 服务不可用」。
  if (bodyCode === QUEUED_CODE || source.isQueued === true || source.serviceAvailable === false) {
    return verdictOf('queued');
  }

  // 2. code 命表（406 因表顺序落在 content-filter）。
  const semantic = bodyCode === '' ? undefined : CODE_INDEX.get(bodyCode);
  if (semantic !== undefined) return verdictOf(semantic);

  // 3. 上游自述故障：400 送出但语义是 502，不让它冒充「请求写错了」。
  if (UPSTREAM_FAILED_PATTERN.test(message)) return verdictOf('upstream-error');

  // 4. 真鉴权失效：code 未命中表项，HTTP 才说是 401/403。
  //    状态码必须**原样透传**：403 被改写成 401 会丢掉真实原因，而两者都算
  //    鉴权失效（invalidateCredential 由表项决定）。
  const httpStatus = normalizeHttpStatus(source.httpStatus);
  if (httpStatus === 401 || httpStatus === 403) return verdictOf('auth-lapsed', { httpStatus });

  // 5. 兜底：不编造语义，但保住上游真实状态码（既有透传行为）。
  return verdictOf('upstream-error', { httpStatus: httpStatus ?? ROWS.get('upstream-error').httpStatus });
}

/** 只解析出「非数组对象」，失败返回 null（永不抛）。 */
function parseJsonObject(text) {
  if (typeof text !== 'string') return null;
  const trimmed = text.trim();
  if (trimmed === '' || trimmed[0] !== '{') return null;
  let parsed;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return null;
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  return parsed;
}

/**
 * 剥一层「消息里内嵌 JSON 信封」。
 *
 * 实测形态（参考实现 #167）：HTTP 403，响应体
 * `{"code":"403","message":"{\"code\":\"10605\",\"isQueued\":true,...}"}`——
 * 真语义在**第二层**字符串里。只剥已知的排队 code：外层若是别的真实 code
 * （额度、请求非法），它就是权威结论，不得被内层覆盖。
 *
 * @param {string} message 上游响应体原文（也可能是 SSE 错误帧里的 message）
 * @returns {{ bodyCode: string, message: string, isQueued?: boolean,
 *             serviceAvailable?: boolean, retryAfterSeconds: number|null } | null}
 */
export function unwrapEnvelopedError(message) {
  const outer = parseJsonObject(message);
  if (outer === null) return null;
  const outerCode = normalizeCode(outer.code);
  if (outerCode !== '' && outerCode !== '401' && outerCode !== '403') return null;
  if (typeof outer.message !== 'string') return null;
  const inner = parseJsonObject(outer.message);
  if (inner === null) return null;
  if (normalizeCode(inner.code) !== QUEUED_CODE) return null;

  const seconds = Number(inner.retryAfterSeconds);
  return {
    bodyCode: QUEUED_CODE,
    message: typeof inner.message === 'string' && inner.message !== '' ? inner.message : outer.message,
    ...(typeof inner.isQueued === 'boolean' ? { isQueued: inner.isQueued } : {}),
    ...(typeof inner.serviceAvailable === 'boolean'
      ? { serviceAvailable: inner.serviceAvailable }
      : {}),
    retryAfterSeconds: Number.isFinite(seconds) && seconds > 0 ? seconds : null,
  };
}