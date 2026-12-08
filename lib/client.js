/**
 * 浏览器侧插件入口：向「设置 → 插件」贡献千问办公状态卡片。
 *
 * 格式要求（与 DSH 0.1.2-rc.1 的 client 模块加载器一致）：
 * 本文件不是 ESM 模块，而是 `window.__ModuleLoader__.load({ id, factory })`
 * 的自执行包装，末尾导出 `apply` / `inject` / `name`。
 *
 * 整段 `apply` 被 try/catch 包裹：DSH 的 slot API 一旦发生破坏性变更，
 * 这里退化为一条 console.error，而**不会**抛进 DSH loader 触发红色
 * "Failed to load plugins" 横幅——host 侧 provider 与状态路由都不受影响。
 */

window.__ModuleLoader__.load({
  id: '@xiao-hans/dsh-qwen-connect',
  factory: (require) => {
    var module = { exports: {} };
    var exports = module.exports;
    Object.defineProperty(exports, Symbol.toStringTag, { value: 'Module' });

    let react = require('react');
    let react_jsx_runtime = require('react/jsx-runtime');

    //#region status-paths.ts
    /** 与 lib/status-paths.js 保持一致（client 半无法 import host 模块）。 */
    const QWENWORK_STATUS_PATH = '/plugins/dsh-qwen-connect/status';
    /** 与 lib/status-paths.js 的 QWENWORK_SETTINGS_PATH 保持一致：模型偏好写回。 */
    const QWENWORK_SETTINGS_PATH = '/plugins/dsh-qwen-connect/settings';
    /** 与 lib/status-paths.js 的 QWENWORK_REFRESH_PATH 保持一致：手动刷新（T3b 起）。 */
    const QWENWORK_REFRESH_PATH = '/plugins/dsh-qwen-connect/refresh';
    /** 与 lib/models.js 的 QWENWORK_PROVIDER 保持一致（同样无法 import host）。 */
    const QWENWORK_PROVIDER = 'qwenwork';
    /** 设置页一级导航的席位 id（页面与图标共用同一个）。 */
    const QWENWORK_SETTINGS_SECTION_ID = 'qwenwork';
    //#endregion

    //#region 样式
    const cardStyle = {
      overflow: 'hidden',
      border: '1px solid var(--dsw-alias-border-l2)',
      borderRadius: 10,
      background: 'var(--dsw-alias-bg-module-platform)',
    };
    const headerStyle = {
      boxSizing: 'border-box',
      width: '100%',
      display: 'flex',
      alignItems: 'center',
      justifyContent: 'space-between',
      gap: 16,
      border: 0,
      padding: '13px 14px',
      background: 'transparent',
      color: 'var(--dsw-alias-label-primary)',
      font: 'inherit',
      textAlign: 'left',
      cursor: 'pointer',
    };
    const headTextStyle = {
      display: 'flex',
      minWidth: 0,
      flexDirection: 'column',
      gap: 3,
    };
    const nameStyle = { fontSize: 14, lineHeight: '20px', fontWeight: 600 };
    const descriptionStyle = {
      fontSize: 13,
      lineHeight: '18px',
      color: 'var(--dsw-alias-label-tertiary)',
    };
    const chevronStyle = {
      flex: '0 0 auto',
      fontSize: 18,
      lineHeight: 1,
      transition: 'transform 120ms ease',
    };
    const bodyStyle = {
      display: 'flex',
      flexDirection: 'column',
      gap: 10,
      borderTop: '1px solid var(--dsw-alias-border-l2)',
      padding: '13px 14px',
    };
    // surface='settings'：宿主已给页面外壳与标题，卡片去掉自己的边框与
    // 折叠分隔线，否则设置页里会出现「页中页」的双层卡片。
    const embeddedCardStyle = {
      display: 'flex',
      flexDirection: 'column',
      minWidth: 0,
    };
    const embeddedBodyStyle = {
      display: 'flex',
      flexDirection: 'column',
      gap: 10,
      minWidth: 0,
    };
    const rowStyle = {
      display: 'flex',
      alignItems: 'baseline',
      justifyContent: 'space-between',
      gap: 12,
      fontSize: 13,
      lineHeight: '18px',
    };
    const labelStyle = { color: 'var(--dsw-alias-label-tertiary)' };
    const valueStyle = {
      color: 'var(--dsw-alias-label-primary)',
      fontVariantNumeric: 'tabular-nums',
      textAlign: 'right',
    };
    const errorStyle = {
      fontSize: 13,
      lineHeight: '18px',
      color: 'var(--dsw-alias-label-secondary)',
      whiteSpace: 'pre-wrap',
    };
    const modelRowStyle = {
      display: 'flex',
      alignItems: 'baseline',
      justifyContent: 'space-between',
      gap: 12,
      fontSize: 13,
      lineHeight: '18px',
    };
    // ---- WorkBuddy 风格的分组 / 进度条样式 --------------------------------
    const sectionStyle = {
      display: 'flex',
      flexDirection: 'column',
      gap: 18,
      paddingTop: 2,
    };
    const quotaGroupStyle = {
      display: 'flex',
      flexDirection: 'column',
      gap: 10,
    };
    const sectionTitleStyle = {
      margin: 0,
      fontSize: 14,
      lineHeight: '20px',
      fontWeight: 600,
      color: 'var(--dsw-alias-label-primary)',
    };
    const quotaLabelStyle = {
      display: 'flex',
      justifyContent: 'space-between',
      gap: 12,
      fontSize: 13,
      lineHeight: '20px',
      color: 'var(--dsw-alias-label-secondary)',
    };
    const progressTrackStyle = {
      height: 8,
      overflow: 'hidden',
      borderRadius: 999,
      background: 'var(--dsw-alias-bg-layer-2, rgba(0, 0, 0, 0.08))',
    };
    function progressFillStyle(percent) {
      return {
        width: `${Math.max(0, Math.min(100, percent))}%`,
        height: '100%',
        borderRadius: 'inherit',
        background: 'var(--dsw-alias-brand-primary, #1677ff)',
      };
    }
    /** 已登录状态圆点（与 WorkBuddy 卡片一致）。 */
    function dotStyle(status) {
      return {
        width: 9,
        height: 9,
        borderRadius: '50%',
        flex: '0 0 auto',
        background:
          status === 'signed-in'
            ? 'var(--dsw-alias-state-success-primary, #22a06b)'
            : status === 'error'
              ? 'var(--dsw-alias-state-error-primary, #d92d20)'
              : 'var(--dsw-alias-label-dimmed, #9aa0a6)',
      };
    }
    const accountRowStyle = {
      display: 'flex',
      alignItems: 'center',
      gap: 8,
      fontSize: 14,
      lineHeight: '20px',
      fontWeight: 600,
      color: 'var(--dsw-alias-label-primary)',
    };
    const refreshButtonStyle = {
      flex: '0 0 auto',
      border: '1px solid var(--dsw-alias-border-l2)',
      borderRadius: 8,
      padding: '5px 12px',
      background: 'var(--dsw-alias-bg-module-platform)',
      color: 'var(--dsw-alias-label-primary)',
      font: 'inherit',
      fontSize: 13,
      cursor: 'pointer',
    };
    /** 模型行上的小操作按钮（停用/启用/设为默认）——比刷新按钮更轻一级。 */
    const modelActionStyle = {
      flex: '0 0 auto',
      border: '1px solid var(--dsw-alias-border-l2)',
      borderRadius: 6,
      padding: '1px 8px',
      background: 'transparent',
      color: 'var(--dsw-alias-label-tertiary)',
      font: 'inherit',
      fontSize: 12,
      lineHeight: '18px',
      cursor: 'pointer',
    };
    /** 千分位格式化（积分 / 请求数等）。 */
    function formatNumber(value) {
      if (typeof value !== 'number' || !Number.isFinite(value)) return String(value ?? '');
      return new Intl.NumberFormat(undefined, { maximumFractionDigits: 1 }).format(value);
    }
    function formatPercent(value) {
      return new Intl.NumberFormat(undefined, { maximumFractionDigits: 1 }).format(value);
    }
    //#endregion

    //#region 纯逻辑（tools/client-render-check.mjs 经 __test 直接断言，不进渲染路径）
    /** 有限数值 → 数值；其余（含 null / undefined / NaN）→ undefined。绝不折成 0（红线 4）。 */
    function finiteNumberOrUndefined(value) {
      return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
    }

    /**
     * 轮询间隔的六个分支，抖动范围 [0.9, 1.1]。
     *
     * 优先级：强制刷新 > 页面隐藏 > 连续失败(>=2) > 首次失败 > 首次 > 正常。
     * `first` 只表示「还没拿到任何快照且一次都没失败过」的暖机轮询；
     * 失败重试用 fail1 / fail2 表达，两者互斥。
     *
     * @param {{first?: boolean, failures?: number, hidden?: boolean, forced?: boolean}} input
     * @param {() => number} [random] 返回 [0, 1) 的随机源，测试注入固定值
     * @returns {number} 毫秒
     */
    const STATUS_DELAY_MS = Object.freeze({
      first: 30000,
      normal: 60000,
      fail1: 15000,
      fail2: 120000,
      hidden: 300000,
      forced: 3000,
    });
    function nextDelayMs(input, random) {
      const state = input !== null && typeof input === 'object' ? input : {};
      let base = STATUS_DELAY_MS.normal;
      if (state.forced === true) base = STATUS_DELAY_MS.forced;
      else if (state.hidden === true) base = STATUS_DELAY_MS.hidden;
      else if (typeof state.failures === 'number' && state.failures >= 2) base = STATUS_DELAY_MS.fail2;
      else if (state.failures === 1) base = STATUS_DELAY_MS.fail1;
      else if (state.first === true) base = STATUS_DELAY_MS.first;
      const roll = typeof random === 'function' ? random() : 0.5;
      const unit =
        typeof roll === 'number' && Number.isFinite(roll) ? Math.min(1, Math.max(0, roll)) : 0.5;
      return Math.round(base * (0.9 + unit * 0.2));
    }

    /**
     * 模型搜索 + 分段过滤（§4.4）。纯函数，不读 DOM、不发请求。
     * @param {Array<object>} models
     * @param {{q?: string, filter?: 'all'|'enabled'|'disabled'|'recommended'}} [options]
     */
    function filterModels(models, options) {
      const list = Array.isArray(models) ? models.filter((item) => item !== null && typeof item === 'object') : [];
      const query = options !== null && typeof options === 'object' ? options : {};
      const needle = String(query.q ?? '').trim().toLowerCase();
      const filter = typeof query.filter === 'string' ? query.filter : 'all';
      return list.filter((model) => {
        if (needle !== '') {
          const haystack = [model.id, model.name, model.description, model.promotionLabel]
            .filter((value) => typeof value === 'string')
            .join(' ')
            .toLowerCase();
          if (!haystack.includes(needle)) return false;
        }
        if (filter === 'enabled') return model.enabled !== false;
        if (filter === 'disabled') return model.enabled === false;
        if (filter === 'recommended') return model.isRecommended === true;
        return true;
      });
    }

    /** JWT / Bearer / token=... 脱敏（§3.6 / 红线 3）。非字符串原样返回数字等安全值。 */
    const JWT_RE = /\beyJ[A-Za-z0-9_.\-…]*/g;
    const BEARER_RE = /\bBearer\s+[A-Za-z0-9._~+/=-]+/gi;
    const SECRET_KV_RE = /(\b(?:access_token|refresh_token|id_token|token|secret|password|code)=)[^&\s"']+/gi;
    function redact(value) {
      if (typeof value !== 'string') return value === undefined || value === null ? '' : String(value);
      return value
        .replace(JWT_RE, '[redacted]')
        .replace(BEARER_RE, 'Bearer [redacted]')
        .replace(SECRET_KV_RE, (match, prefix) => `${prefix}[redacted]`);
    }

    /**
     * 生成写回用的偏好载荷：`disabledModels` 永远是**完整数组**（不是增量），
     * 连续点击不会丢前面的停用项（§4.11 用例 10）。
     * @param {Array<object>} models 当前目录
     * @param {{toggleId?: string, enabled?: boolean}} [patch]
     */
    function buildPreferencePayload(models, patch) {
      const list = Array.isArray(models) ? models : [];
      const options = patch !== null && typeof patch === 'object' ? patch : {};
      const disabled = new Set();
      for (const model of list) {
        if (model !== null && typeof model === 'object' && model.enabled === false && typeof model.id === 'string') {
          disabled.add(model.id);
        }
      }
      if (typeof options.toggleId === 'string' && options.toggleId !== '') {
        if (options.enabled === true) disabled.delete(options.toggleId);
        else disabled.add(options.toggleId);
      }
      return { disabledModels: [...disabled] };
    }

    /**
     * 写回结果的判定（§4.11 用例 11）：只有服务端明确 `persisted === true`
     * 或未给该字段且 HTTP 成功时才算成功；`persisted:false` → NOT_PERSISTED。
     * @param {unknown} body
     * @param {boolean} ok HTTP 是否成功
     */
    function normalizeSaveResult(body, ok) {
      if (ok !== true) return { ok: false, code: 'REQUEST_FAILED' };
      if (body === null || typeof body !== 'object') return { ok: false, code: 'INVALID_RESPONSE' };
      if (body.persisted === false) return { ok: false, code: 'NOT_PERSISTED' };
      return {
        ok: true,
        code: null,
        disabledModels: Array.isArray(body.disabledModels) ? body.disabledModels : undefined,
      };
    }

    /** 默认文案（__test 直接调用 summaryOf 时使用；正常渲染由宿主 t 覆盖）。 */
    function defaultTranslate(key, params) {
      let text = Object.prototype.hasOwnProperty.call(zh, key) ? zh[key] : key;
      if (params !== null && typeof params === 'object') {
        for (const name of Object.keys(params)) text = text.split(`{${name}}`).join(String(params[name]));
      }
      return text;
    }

    /**
     * 插件摘要行（§4.10）：卡片副标题与 `settings.plugin.item` 同源。
     * 只承诺「已登录 / 未登录（+ 可选剩余天数）」，不做更远的推断。
     * @param {object|null} status 状态文档
     * @param {(key: string, params?: object) => string} [t]
     */
    function summaryOf(status, t) {
      const translate = typeof t === 'function' ? t : defaultTranslate;
      if (status === null || typeof status !== 'object') return translate('subtitle');
      if (status.status !== 'signed-in') return translate('signedOut');
      const remainingMs = finiteNumberOrUndefined(status?.health?.auth?.remainingMs);
      if (remainingMs === undefined || remainingMs <= 0) return translate('signedIn');
      const days = Math.floor(remainingMs / 86400000);
      if (days <= 0) return translate('signedIn');
      return `${translate('signedIn')} · ${translate('remainingDays', { days })}`;
    }

    /** 毫秒 → 整数秒；非有限值返回 null（由调用方决定是否渲染）。 */
    function formatAgeSeconds(ms) {
      const value = finiteNumberOrUndefined(ms);
      if (value === undefined) return null;
      return Math.max(0, Math.round(value / 1000));
    }

    /** 契约 v2 探测：`health` 是对象才算新后端（§3.5 回滚开关，数据驱动、无环境变量）。 */
    function hasContractV2(status) {
      return (
        status !== null && typeof status === 'object' && status.health !== null && typeof status.health === 'object'
      );
    }

    /**
     * 统一图标入口（§4.9）：宿主有 `<Icon{Name}OutlineMedium>` 就用宿主图标，
     * 否则退回本地 16×16 描边 SVG。name 同时作为 `data-host-icon` 的探针值。
     * @param {string} name 例如 'link'
     * @param {string|string[]} fallbackPath 本地兜底 path 的 d 值（可多段）
     */
    function icon(name, fallbackPath) {
      const paths = Array.isArray(fallbackPath) ? fallbackPath : [fallbackPath];
      const label = String(name);
      const glyphName = `Icon${label.charAt(0).toUpperCase()}${label.slice(1)}OutlineMedium`;
      return function HostIcon(props) {
        const edge = typeof props?.size === 'number' ? props.size : 16;
        const style = { display: 'block', flexShrink: 0, ...(props?.style ?? {}) };
        const Glyph = loadPrimitives()?.[glyphName];
        if (typeof Glyph === 'function') {
          return react_jsx_runtime.jsx(Glyph, { size: edge, style, 'data-host-icon': label });
        }
        return react_jsx_runtime.jsxs('svg', {
          width: edge,
          height: edge,
          viewBox: '0 0 16 16',
          fill: 'none',
          stroke: 'currentColor',
          strokeWidth: 1.5,
          strokeLinecap: 'round',
          'aria-hidden': true,
          style,
          children: paths.map((d, index) => react_jsx_runtime.jsx('path', { d }, `path-${index}`)),
        });
      };
    }
    //#endregion

    //#region 状态读取与调度
    async function fetchStatus() {
      const response = await fetch(QWENWORK_STATUS_PATH, {
        headers: { accept: 'application/json' },
        credentials: 'same-origin',
      });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      return response.json();
    }

    /**
     * 手动刷新（§3.2.5）：POST `{targets}`，服务端失效缓存并返回
     * `{ok, refreshed, skipped, code}`；429 带 `retryAfterMs`。
     * 只失效内存缓存，不写凭证文件、不刷 token。
     * @param {string[]} targets 'account' | 'catalog'
     */
    async function requestRefresh(targets) {
      const list = Array.isArray(targets) && targets.length > 0 ? targets : ['account', 'catalog'];
      const response = await fetch(QWENWORK_REFRESH_PATH, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        credentials: 'same-origin',
        body: JSON.stringify({ targets: list }),
      });
      const body = await response.json().catch(() => null);
      if (!response.ok || body === null || typeof body !== 'object' || body.ok !== true) {
        const code = typeof body?.code === 'string' ? body.code : `HTTP ${response.status}`;
        const error = new Error(typeof body?.error === 'string' ? body.error : code);
        error.code = code;
        error.status = response.status;
        error.retryAfterMs = finiteNumberOrUndefined(body?.retryAfterMs);
        throw error;
      }
      return body;
    }

    function defaultIsHidden() {
      return typeof document !== 'undefined' && document.visibilityState === 'hidden';
    }

    /**
     * 状态单例（M10）：引用计数订阅、零订阅者自动停表、并发去重、
     * 自适应退避 + 页面可见性调度、保留上次快照并标 stale。
     *
     * 依赖全部可注入，便于 `tools/client-render-check.mjs` 用假定时器做纯逻辑断言。
     */
    function createStatusStore(options) {
      const config = options !== null && typeof options === 'object' ? options : {};
      const load = typeof config.load === 'function' ? config.load : fetchStatus;
      const refreshRemote = typeof config.refreshRemote === 'function' ? config.refreshRemote : requestRefresh;
      const now = typeof config.now === 'function' ? config.now : () => Date.now();
      const isHidden = typeof config.isHidden === 'function' ? config.isHidden : defaultIsHidden;
      const random = typeof config.random === 'function' ? config.random : Math.random;
      const setTimer =
        typeof config.setTimer === 'function' ? config.setTimer : (fn, ms) => setTimeout(fn, ms);
      const clearTimer =
        typeof config.clearTimer === 'function' ? config.clearTimer : (id) => clearTimeout(id);

      const listeners = new Set();
      let subscribers = 0;
      let timer = null;
      let inFlight = null;
      let data = null;
      let receivedAt = 0;
      let serverAgeMs = 0;
      let lastAt = null;
      let failures = 0;
      let error = null;
      let loading = false;
      let forcedOnce = false;
      let lastDelayMs = null;
      let disposed = false;

      function ageMs() {
        if (data === null) return null;
        return Math.max(0, serverAgeMs + (now() - receivedAt));
      }

      function getState() {
        return {
          data,
          at: lastAt,
          age: ageMs(),
          error,
          loading,
          failures,
          stale: data !== null && (error !== null || data.stale === true),
        };
      }

      function emit() {
        const view = getState();
        for (const listener of listeners) {
          try {
            listener(view);
          } catch {
            // 单个订阅者异常不得拖垮其他订阅者与调度
          }
        }
      }

      function stopTimer() {
        if (timer !== null) {
          clearTimer(timer);
          timer = null;
        }
      }

      function schedule() {
        stopTimer();
        if (subscribers === 0 || disposed) return;
        const delay = nextDelayMs(
          {
            first: data === null && failures === 0,
            failures,
            hidden: isHidden() === true,
            forced: forcedOnce,
          },
          random,
        );
        forcedOnce = false;
        lastDelayMs = delay;
        timer = setTimer(() => {
          timer = null;
          void poll();
        }, delay);
      }

      function poll() {
        if (subscribers === 0 || disposed) return Promise.resolve(undefined);
        if (inFlight !== null) return inFlight; // 并发去重：同一时刻只有一个 GET
        loading = true;
        emit();
        inFlight = (async () => {
          try {
            const body = await load();
            if (disposed) return;
            if (body === null || typeof body !== 'object') throw new Error('invalid status payload');
            data = body;
            receivedAt = now();
            lastAt = receivedAt;
            serverAgeMs = Math.max(0, finiteNumberOrUndefined(body.age) ?? 0);
            failures = 0;
            error = null;
          } catch (failure) {
            if (disposed) return;
            failures += 1;
            error = failure instanceof Error ? failure.message : String(failure);
          } finally {
            loading = false;
            inFlight = null;
            emit();
            schedule();
          }
        })();
        return inFlight;
      }

      function onVisibilityChange() {
        if (subscribers === 0 || disposed) return;
        if (isHidden() === true) {
          schedule();
          return;
        }
        void poll(); // 回到前台立即重读，不等下一个定时器
      }

      let visibilityBound = false;
      function attachVisibility() {
        if (visibilityBound) return;
        if (typeof document === 'undefined' || typeof document.addEventListener !== 'function') return;
        document.addEventListener('visibilitychange', onVisibilityChange);
        visibilityBound = true;
      }
      function detachVisibility() {
        if (!visibilityBound) return;
        if (typeof document !== 'undefined' && typeof document.removeEventListener === 'function') {
          document.removeEventListener('visibilitychange', onVisibilityChange);
        }
        visibilityBound = false;
      }

      function subscribe(listener) {
        const notify = typeof listener === 'function' ? listener : () => {};
        listeners.add(notify);
        subscribers += 1;
        if (subscribers === 1) {
          attachVisibility();
          void poll();
        }
        let active = true;
        return function unsubscribe() {
          if (!active) return;
          active = false;
          listeners.delete(notify);
          subscribers = Math.max(0, subscribers - 1);
          if (subscribers === 0) {
            stopTimer();
            detachVisibility();
          }
        };
      }

      /** 普通重读：`forced` 只影响下一次定时器的间隔，请求本身仍走 GET。 */
      function refresh(opts) {
        if (opts !== null && typeof opts === 'object' && opts.forced === true) forcedOnce = true;
        return poll();
      }

      /**
       * 手动刷新：先 POST /refresh 失效服务端缓存，再立即重读。
       * 老后端没有该路由（404）时静默退回普通重读，不把缺路由当成用户可见错误。
       */
      async function refreshNow(targets) {
        try {
          await refreshRemote(targets);
        } catch (failure) {
          const code = failure !== null && typeof failure === 'object' ? failure.code : undefined;
          if (code === 'RATE_LIMITED') throw failure; // 限流要如实告诉用户
          // 其余失败（含老后端 404 / REFRESH_UNAVAILABLE）不阻塞重读：
          // GET 仍可能拿到未过期的快照，缺路由不该变成用户可见错误。
        }
        forcedOnce = true;
        return poll();
      }

      function stats() {
        return {
          subscribers,
          running: subscribers > 0,
          timer: timer !== null,
          loading,
          failures,
          inFlight: inFlight !== null,
          lastDelayMs,
          disposed,
        };
      }

      function dispose() {
        disposed = true;
        listeners.clear();
        subscribers = 0;
        stopTimer();
        detachVisibility();
      }

      return { getState, subscribe, refresh, refreshNow, stats, dispose };
    }

    /**
     * 由 store 视图还原出组件要渲染的 status 文档（保留上次快照，错误降级）。
     *
     * `fallback` 只在 store 还什么都没拿到时生效（宿主注入的 `initialState`
     * 走这里）。一旦 store 有了快照或错误，一律以 store 为准——否则轮询结果
     * 永远被那个静态 prop 盖住，卡片就再也不会更新。
     */
    function stateOf(view, fallback) {
      if (view === null || typeof view !== 'object') return fallback === undefined ? null : fallback;
      if (view.data !== null && typeof view.data === 'object') return view.data;
      if (typeof view.error === 'string' && view.error !== '') {
        return { status: 'unavailable', error: { message: view.error } };
      }
      return fallback === undefined ? null : fallback;
    }

    /** 浏览器侧唯一的状态实例：卡片与输入框读数共用，零订阅者时自动停表。 */
    const statusStore = createStatusStore();
    //#endregion

    /** 展示用的行。 */
    function Row(props) {
      return react_jsx_runtime.jsxs('div', {
        style: rowStyle,
        children: [
          react_jsx_runtime.jsx('span', { style: labelStyle, children: props.label }),
          react_jsx_runtime.jsx('span', { style: valueStyle, children: props.value }),
        ],
      });
    }

    /**
     * 单条配额：有 `remain` + `size` 时画进度条，否则只显示文本。
     *
     * 进度条语义是「剩余百分比」（与 WorkBuddy 卡片一致）。
     */
    function QuotaBar(props) {
      const item = props.item;
      const t = props.t;
      // 防御：客户端不得假设 host 数据完美——网络中断、版本不一致都可能让
      // 条目变成 null / 非对象。此处返回 null 而非抛异常，避免整个卡片白屏
      // （React 错误未被捕获时，DSH 会显示"加载失败"，用户彻底看不到卡片）。
      if (item === null || typeof item !== 'object') return null;
      const hasBar =
        typeof item.remain === 'number' && typeof item.size === 'number' && item.size > 0;
      const percent = hasBar ? (item.remain / item.size) * 100 : null;
      // `item.size` 可能来自「参考基准」而非上游真实总量——此时右侧文案
      // 不能写「剩余 X%」（会让人误以为那是剩余比例），改为「较峰值 X%」。
      const isBaseline = item.baselineBased === true;

      // 右侧文字：有进度条时显示百分比，否则显示额度本身
      let right;
      if (hasBar) {
        right = isBaseline
          ? t('peakLevel', { percent: formatPercent(percent) })
          : t('percentRemaining', { percent: formatPercent(percent) });
      } else if (item.detail !== undefined) {
        right = item.detail;
      } else if (typeof item.size === 'number') {
        right = t('quotaAmount', { value: formatNumber(item.size), unit: t(item.unit ?? 'count') });
      } else {
        right = '';
      }

      // 左侧主标签
      const label = t(item.key);

      const children = [
        react_jsx_runtime.jsxs(
          'div',
          {
            style: quotaLabelStyle,
            children: [
              react_jsx_runtime.jsx('span', { children: label }),
              react_jsx_runtime.jsx('span', {
                style: { fontVariantNumeric: 'tabular-nums' },
                children: right,
              }),
            ],
          },
          'label',
        ),
      ];

      if (hasBar) {
        children.push(
          react_jsx_runtime.jsx(
            'div',
            {
              style: progressTrackStyle,
              role: 'progressbar',
              'aria-label': label,
              'aria-valuemin': 0,
              'aria-valuemax': 100,
              'aria-valuenow': Math.round(percent),
              children: react_jsx_runtime.jsx('div', { style: progressFillStyle(percent) }),
            },
            'track',
          ),
        );
        // 精确值一行（对齐 WorkBuddy 的 "剩余 500 / 500"）。
        // 基准模式下**不显示**——那不是真实配额，写出来就是编造。
        if (!isBaseline) {
          children.push(
            react_jsx_runtime.jsx(
              'div',
              {
                style: { fontSize: 13, lineHeight: '20px', color: 'var(--dsw-alias-label-secondary)' },
                children: t('exactRemaining', {
                  remain: formatNumber(item.remain),
                  size: formatNumber(item.size),
                }),
              },
              'exact',
            ),
          );
        } else {
          // 基准模式：只把余额本身写清楚（这是真实值），不写分母。
          children.push(
            react_jsx_runtime.jsx(
              'div',
              {
                style: { fontSize: 13, lineHeight: '20px', color: 'var(--dsw-alias-label-secondary)' },
                children: t('creditBalance', { value: formatNumber(item.remain) }),
              },
              'balance',
            ),
          );
        }
      } else if (typeof item.size === 'number') {
        children.push(
          react_jsx_runtime.jsx(
            'div',
            {
              style: { fontSize: 13, lineHeight: '20px', color: 'var(--dsw-alias-label-secondary)' },
              children: t('quotaLimit', { value: formatNumber(item.size), unit: t(item.unit ?? 'count') }),
            },
            'limit',
          ),
        );
      }

      return react_jsx_runtime.jsx('div', { style: quotaGroupStyle, children }, props.id);
    }

    /** 一个模型条目：名称 + 倍率。 */
    function ModelRow(props) {
      const model = props.model;
      const t = props.t;
      // 同 QuotaBar：数据异常时返回 null，不让整张卡片白屏。
      if (model === null || typeof model !== 'object') return null;
      const badges = [];
      if (model.isDefault === true) badges.push(t('badgeDefault'));
      if (model.isRecommended === true) badges.push(t('badgeRecommended'));
      if (model.isNew === true) badges.push(t('badgeNew'));
      // 上游促销徽章原文（如「限时2折」）——不是插件算的折扣，照搬即可。
      if (typeof model.promotionLabel === 'string' && model.promotionLabel !== '') {
        badges.push(model.promotionLabel);
      }
      // host 没带 enabled 字段（旧 host / 状态接口降级）时按启用处理，
      // 不因此隐藏操作——宁可给可点的按钮，也不显示错的状态。
      const enabled = model.enabled !== false;

      return react_jsx_runtime.jsxs(
        'div',
        {
          style: { display: 'flex', flexDirection: 'column', gap: 2 },
          children: [
            react_jsx_runtime.jsxs(
              'div',
              {
                style: modelRowStyle,
                children: [
                  react_jsx_runtime.jsx('span', {
                    style: {
                      color: enabled
                        ? 'var(--dsw-alias-label-secondary)'
                        : 'var(--dsw-alias-label-quaternary, var(--dsw-alias-label-tertiary))',
                      textDecoration: enabled ? 'none' : 'line-through',
                    },
                    children: model.name,
                  }),
                  react_jsx_runtime.jsxs('span', {
                    style: { display: 'inline-flex', alignItems: 'baseline', gap: 10 },
                    children: [
                      react_jsx_runtime.jsx('span', {
                        style: {
                          ...valueStyle,
                          color: 'var(--dsw-alias-label-tertiary)',
                          fontSize: 12,
                        },
                        children: model.rate === undefined ? '' : `${model.rate}x`,
                      }),
                      props.onToggle === undefined
                        ? null
                        : react_jsx_runtime.jsx('button', {
                            type: 'button',
                            style: modelActionStyle,
                            disabled: props.busy === true,
                            onClick: () => props.onToggle(model.id, !enabled),
                            children: enabled ? t('disable') : t('enable'),
                          }),
                      props.onToggle === undefined || !enabled
                        ? null
                        : react_jsx_runtime.jsx('button', {
                            type: 'button',
                            style: modelActionStyle,
                            disabled: props.busy === true || model.isDefault === true,
                            onClick: () => props.onSetDefault(model.id),
                            children: t('setDefault'),
                          }),
                    ],
                  }),
                ],
              },
              'row',
            ),
            badges.length === 0
              ? null
              : react_jsx_runtime.jsx(
                  'div',
                  {
                    style: { display: 'flex', gap: 6, flexWrap: 'wrap' },
                    children: badges.map((label) =>
                      react_jsx_runtime.jsx(
                        'span',
                        {
                          style: {
                            padding: '1px 8px',
                            borderRadius: 999,
                            fontSize: 11,
                            lineHeight: '18px',
                            background:
                              'var(--dsw-alias-state-success-subtle, rgba(34, 160, 107, 0.12))',
                            color: 'var(--dsw-alias-state-success-primary, #22a06b)',
                          },
                          children: label,
                        },
                        label,
                      ),
                    ),
                  },
                  'badges',
                ),
          ],
        },
        `model-${model.id}`,
      );
    }

    /** 把 host 返回的状态文档渲染成卡片的展开区（WorkBuddy 风格）。 */
    function StatusBody(props) {
      const state = props.state;
      const t = props.t;

      if (state === null) {
        return react_jsx_runtime.jsx('div', { style: errorStyle, children: t('loading') });
      }
      if (state.error !== undefined && state.status !== 'signed-in') {
        const err = state.error;
        // 出口统一脱敏：错误文本可能原样携带上游返回的 header / URL（红线 3）。
        const text = [err.message, err.recovery].filter(Boolean).map(redact).join('\n');
        return react_jsx_runtime.jsx('div', { style: errorStyle, children: text });
      }

      const sections = [];

      // ---- 快照时效（契约 v2：stale 时才显示，「上次快照 · N 秒前」）----
      // 老后端没有 health/age 时这里不会出现，也就不会渲染出 undefined/NaN。
      const ageSeconds = formatAgeSeconds(props.age !== undefined ? props.age : state.age);
      const ageLine =
        state.stale === true && ageSeconds !== null
          ? react_jsx_runtime.jsx(
              'div',
              {
                style: { fontSize: 12, lineHeight: '18px', color: 'var(--dsw-alias-label-tertiary)' },
                children: t('lastSnapshotAge', { seconds: ageSeconds }),
              },
              'snapshot-age',
            )
          : null;

      // ---- 账号 ----
      const accountRows = [];
      accountRows.push(
        react_jsx_runtime.jsxs(
          'div',
          {
            style: accountRowStyle,
            children: [
              react_jsx_runtime.jsx('span', { style: dotStyle('signed-in') }),
              react_jsx_runtime.jsx('span', {
                children: t('signedInAs', { name: state.nickname ?? state.account ?? '—' }),
              }),
            ],
          },
          'who',
        ),
      );
      // 账号区**只保留一行**「已登录：<名字>」。
      //
      // 移除的三行（用户明确要求精简）：
      //   · 登录标识（用户名）—— 与上一行信息重叠
      //   · 套餐（Free）—— 卡片副标题已有
      //   · 下次到期 —— Free 套餐该字段为 null，从不显示
      sections.push(
        react_jsx_runtime.jsxs(
          'div',
          {
            style: sectionStyle,
            children: [
              react_jsx_runtime.jsx('h3', { style: sectionTitleStyle, children: t('accountHeading') }, 'title'),
              ...accountRows,
            ],
          },
          'section-account',
        ),
      );

      // ---- 额度：只保留「积分」一行（带进度条）----
      const quotaChildren = [];
      //
      // 设计取舍：卡片只展示**账号 + 积分**。此前的「会话数 / 存储空间 /
      // 页面额度 / 月度请求 / 月度流量」是套餐权益上限，对日常使用没有参考
      // 价值，反而淹没真正关心的积分余额（用户明确要求精简）。
      //
      // 进度条语义：上游对 Free 套餐**只给 remaining、不给 total**
      // （实测 `quota.total === null`），因此没有真实分母。此时进度条按
      // **额度基准**（`state.creditBaseline`）画剩余比例，并在文案上标明
      // 是「相对基准」而非「总量」——绝不假装那是真实总量。
      const credits = Array.isArray(state.entitlements)
        ? state.entitlements.find((e) => e !== null && typeof e === 'object' && e.key === 'credits')
        : undefined;
      const remaining =
        typeof state.remaining === 'number'
          ? state.remaining
          : typeof credits?.remain === 'number'
            ? credits.remain
            : undefined;

      if (remaining !== undefined) {
        const hasRealTotal = typeof credits?.size === 'number' && credits.size > 0;
        const baseline = hasRealTotal
          ? credits.size
          : typeof state.creditBaseline === 'number' && state.creditBaseline > 0
            ? state.creditBaseline
            : undefined;
        quotaChildren.push(
          react_jsx_runtime.jsx(
            QuotaBar,
            {
              item: {
                key: 'credits',
                label: t('credits'),
                remain: remaining,
                ...(baseline === undefined ? {} : { size: baseline }),
                // 标记分母来源：真实总量 or 参考基准（文案与精确值行随之变化）
                ...(hasRealTotal ? {} : { baselineBased: true }),
                unit: 'credits',
              },
              t,
              id: 'credits-0',
            },
            'credits-0',
          ),
        );
        sections.push(
          react_jsx_runtime.jsx(
            'div',
            { style: sectionStyle, children: quotaChildren },
            'section-quota',
          ),
        );
      }

      // ---- 上游性能（首 token 延迟 / 输出速率）----
      //
      // 数据来自 shim 的实测采样（最近 20 次成功对话的均值）。**没有样本时
      // 整块不渲染**——显示 0 或 "—" 都会让人误以为是实测值。
      //
      // 这张卡片的用途：用户能直观看到「当前上游到底多快」，从而判断是该
      // 换模型（flash 更便宜也常更快）还是上游当前拥堵。
      const perf = state.perf;
      if (perf !== null && typeof perf === 'object') {
        const perfRows = [];
        if (typeof perf.ttftMs === 'number') {
          perfRows.push(
            react_jsx_runtime.jsxs(
              'div',
              {
                style: rowStyle,
                children: [
                  react_jsx_runtime.jsx('span', { style: labelStyle, children: t('ttft') }),
                  react_jsx_runtime.jsx('span', { style: valueStyle, children: t('ms', { value: formatNumber(perf.ttftMs) }) }),
                ],
              },
              'ttft',
            ),
          );
        }
        if (typeof perf.charsPerSec === 'number') {
          perfRows.push(
            react_jsx_runtime.jsxs(
              'div',
              {
                style: rowStyle,
                children: [
                  react_jsx_runtime.jsx('span', { style: labelStyle, children: t('speed') }),
                  react_jsx_runtime.jsx('span', { style: valueStyle, children: t('charsPerSec', { value: formatNumber(perf.charsPerSec) }) }),
                ],
              },
              'speed',
            ),
          );
        }
        if (perfRows.length > 0) {
          perfRows.push(
            react_jsx_runtime.jsx(
              'div',
              {
                style: { fontSize: 12, lineHeight: '18px', color: 'var(--dsw-alias-label-tertiary)' },
                children: t('perfSampleNote', { count: perf.samples ?? 0 }),
              },
              'note',
            ),
          );
          sections.push(
            react_jsx_runtime.jsxs(
              'div',
              {
                style: sectionStyle,
                children: [
                  react_jsx_runtime.jsx('h3', { style: sectionTitleStyle, children: t('perfHeading') }, 'title'),
                  ...perfRows,
                ],
              },
              'section-perf',
            ),
          );
        }
      }

      // ---- 会话表现（契约 v2）----
      //
      // 回滚开关（§3.5）：只有 `health` 是对象才渲染这一块。老后端没有该字段时
      // 整个分区消失，卡片退化为旧视图——不需要环境变量，也不需要版本嗅探。
      if (hasContractV2(state) && state.health.chat !== null && typeof state.health.chat === 'object') {
        const chat = state.health.chat;
        const successRate = finiteNumberOrUndefined(chat.successRate);
        const chatRows = [];
        if (successRate !== undefined) {
          chatRows.push(
            react_jsx_runtime.jsxs(
              'div',
              {
                style: rowStyle,
                children: [
                  react_jsx_runtime.jsx('span', { style: labelStyle, children: t('successRate') }),
                  react_jsx_runtime.jsx('span', {
                    style: valueStyle,
                    children: `${formatPercent(Math.max(0, Math.min(1, successRate)) * 100)}%`,
                  }),
                ],
              },
              'success-rate',
            ),
          );
          const sampleCount = finiteNumberOrUndefined(chat.count);
          const sampleWindow = finiteNumberOrUndefined(chat.window);
          if (sampleCount !== undefined && sampleWindow !== undefined) {
            chatRows.push(
              react_jsx_runtime.jsx(
                'div',
                {
                  style: { fontSize: 12, lineHeight: '18px', color: 'var(--dsw-alias-label-tertiary)' },
                  children: t('successRateNote', { count: sampleCount, window: sampleWindow }),
                },
                'success-rate-note',
              ),
            );
          }
        } else {
          // 没有样本就如实说「暂无请求记录」，绝不写成 0%（红线 4）。
          chatRows.push(
            react_jsx_runtime.jsx(
              'div',
              {
                style: { fontSize: 12, lineHeight: '18px', color: 'var(--dsw-alias-label-tertiary)' },
                children: t('noRequestData'),
              },
              'no-request-data',
            ),
          );
        }
        sections.push(
          react_jsx_runtime.jsxs(
            'div',
            {
              style: sectionStyle,
              children: [
                react_jsx_runtime.jsx('h3', { style: sectionTitleStyle, children: t('sessionHeading') }, 'title'),
                ...chatRows,
              ],
            },
            'section-session',
          ),
        );
      }

      // ---- 模型 ----
      if (Array.isArray(state.models) && state.models.length > 0) {
        sections.push(
          react_jsx_runtime.jsxs(
            'div',
            {
              style: sectionStyle,
              children: [
                react_jsx_runtime.jsx('h3', { style: sectionTitleStyle, children: t('models') }, 'title'),
                react_jsx_runtime.jsx(CatalogSource, { catalog: state.catalog, t }, 'catalog-source'),
                // `model.id` 在构造 key 时被读取，null 项会在此抛异常 → 先过滤。
                ...state.models
                  .filter((model) => model !== null && typeof model === 'object')
                  .map((model, index) =>
                    react_jsx_runtime.jsx(
                      ModelRow,
                      {
                        model,
                        t,
                        busy: props.busy,
                        onToggle: props.onToggle,
                        onSetDefault: props.onSetDefault,
                      },
                      `model-${typeof model.id === 'string' && model.id !== '' ? model.id : index}`,
                    ),
                  ),
              ],
            },
            'section-models',
          ),
        );
      }

      return react_jsx_runtime.jsx('div', {
        style: { display: 'flex', flexDirection: 'column', gap: 18 },
        children: ageLine === null ? sections : [ageLine, ...sections],
      });
    }

    /**
     * 目录来源说明行。
     *
     * 为什么必须有：静态兜底表会过期（实测上游已用 qwen4-max 取代
     * qwen3.8-max-preview）。不标来源，用户会把兜底表当成实时在售列表。
     * 宿主没给 catalog 字段时返回 null，不编造「实时」。
     */
    function CatalogSource(props) {
      const catalog = props.catalog;
      const t = props.t;
      if (catalog === null || typeof catalog !== 'object') return null;
      let text;
      if (catalog.source === 'upstream') {
        text = catalog.stale === true ? t('catalogStale') : t('catalogLive');
      } else {
        text = t('catalogFallback');
      }
      const at = typeof catalog.fetchedAt === 'string' ? new Date(catalog.fetchedAt) : null;
      if (at !== null && !Number.isNaN(at.getTime())) {
        text = `${text} · ${t('catalogUpdatedAt', { time: at.toLocaleTimeString() })}`;
      }
      return react_jsx_runtime.jsx('div', {
        style: { fontSize: 12, lineHeight: '18px', color: 'var(--dsw-alias-label-tertiary)' },
        children: text,
      });
    }

    /**
     * 设置页导航图标：直接用 DSH 自己的图标族，不自绘品牌图形。
     *
     * 宿主 SettingsPanel 对内置导航项渲染 `navIcon(id)`，取的是
     * `@deepseek-ai/dsh-client-ui-primitives` 的 `Icon*OutlineMedium`（size 16）。
     * 这里用同族的 `IconLinkOutlineMedium`（「连接」语义），描边粗细、viewBox
     * 与留白因此和「账号与余额 / 模型 / 内置插件」完全同框。
     *
     * 该包由宿主为插件 bundle 注册（见 package.json 的 dsh.client.inject），
     * 但它会牵入 `*.module.css`，Node 自检里没有实现。所以惰性取用、取不到就
     * 退回本地描边图形：图标降级不影响页面，也绝不抛进 DSH loader。
     */
    let primitivesModule;
    function loadPrimitives() {
      if (primitivesModule !== undefined) return primitivesModule;
      try {
        primitivesModule = require('@deepseek-ai/dsh-client-ui-primitives');
      } catch {
        primitivesModule = null;
      }
      return primitivesModule;
    }

    // 兜底：与图标族同为 16 viewBox 的描边链环，仅用于取不到 primitives 时。
    const QwenWorkNavIcon = icon('link', [
      'M6.6 9.4a2.5 2.5 0 0 0 3.5 0l2.8-2.8a2.475 2.475 0 0 0-3.5-3.5L8.2 4.3',
      'M9.4 6.6a2.5 2.5 0 0 0-3.5 0L3.1 9.4a2.475 2.475 0 0 0 3.5 3.5l1.2-1.2',
    ]);

    /** 千问办公状态卡片。 */
    function QwenWorkPluginCard(props) {
      const t = props.t;
      // surface='settings'：宿主提供页面外壳，卡片不再自带折叠按钮，且始终展开。
      const embedded = props.surface === 'settings';
      const [open, setOpen] = react.useState(embedded || props.initialOpen === true);
      // `initialState` 仅供离屏渲染检查（tools/client-render-check.mjs）注入用；
      // DSH 运行时不会传该属性，此时读 statusStore 的最后快照（首屏不闪加载态）。
      const [view, setView] = react.useState(() => statusStore.getState());
      const [busy, setBusy] = react.useState(false);
      // 偏好写回失败的一次性提示；下一次成功写入或重新展开即清除。
      const [saveError, setSaveError] = react.useState(null);
      const state = stateOf(view, props.initialState);

      /**
       * 把偏好写到宿主（loopback POST），成功后立刻重读状态。
       *
       * 为什么用「重读」而不是本地乐观更新：生效判定（哪个模型是默认、哪些被
       * 关掉）由 host 的目录 + 偏好共同算出，卡片自己算一份就会有第二套真相。
       * host 侧写盘 + setActiveCatalog 偏好是同步完成的，所以紧随的 GET 一定读到新值。
       *
       * @param {object} patch { disabledModels?: string[] } | { defaultModel?: string|null }
       */
      async function save(patch) {
        setBusy(true);
        setSaveError(null);
        try {
          const response = await fetch(QWENWORK_SETTINGS_PATH, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            credentials: 'same-origin',
            body: JSON.stringify(patch),
          });
          const body = await response.json().catch(() => null);
          const result = normalizeSaveResult(body, response.ok);
          if (!result.ok && result.code !== 'NOT_PERSISTED') {
            throw new Error(typeof body?.error === 'string' ? body.error : `HTTP ${response.status}`);
          }
          if (result.code === 'NOT_PERSISTED') setSaveError(t('saveUnpersisted'));
          // host 已写盘并失效 account 缓存：强制重读，不做本地乐观更新。
          void statusStore.refresh({ forced: true });
        } catch (error) {
          setSaveError(t('saveFailed', {
            message: error instanceof Error ? error.message : String(error),
          }));
        } finally {
          setBusy(false);
        }
      }

      /**
       * 停用/启用某个模型：提交**完整**的停用列表（不是增量）。
       *
       * 增量的话，卡片与 host 之间要各持一半状态，并发点两次就会互相覆盖；
       * 全量列表是无副作用的纯函数结果，重复提交也幂等。
       */
      function toggleModel(modelId, enabled) {
        const models = Array.isArray(state?.models) ? state.models : [];
        void save(buildPreferencePayload(models, { toggleId: modelId, enabled }));
      }

      /**
       * 设为默认。关掉当前默认项时顺带把新默认交给 host：
       * host 的 effectiveDefaultKey 会自动回落到首个启用模型，
       * 卡片不自己猜——那才是唯一真相。
       */
      function setDefaultModel(modelId) {
        void save({ defaultModel: modelId });
      }

      // 单一订阅点：卡片展开时加入引用计数，收起即退订（零订阅者时 store 自动停表）。
      react.useEffect(() => {
        if (!open) return undefined;
        return statusStore.subscribe(setView);
      }, [open]);

      const signedIn = state !== null && state.status === 'signed-in';
      const subtitle = summaryOf(state, t);

      return react_jsx_runtime.jsxs('div', {
        style: embedded ? embeddedCardStyle : cardStyle,
        children: [
          embedded ? null : react_jsx_runtime.jsxs('button', {
            type: 'button',
            style: headerStyle,
            onClick: () => setOpen((value) => !value),
            'aria-expanded': open,
            children: [
              react_jsx_runtime.jsxs('span', {
                style: headTextStyle,
                children: [
                  react_jsx_runtime.jsx('span', { style: nameStyle, children: t('title') }),
                  react_jsx_runtime.jsx('span', { style: descriptionStyle, children: subtitle }),
                ],
              }),
              react_jsx_runtime.jsx('span', {
                style: { ...chevronStyle, transform: open ? 'rotate(180deg)' : 'none' },
                children: '\u2304',
              }),
            ],
          }),
          open
            ? react_jsx_runtime.jsxs('div', {
                style: embedded ? embeddedBodyStyle : bodyStyle,
                children: [
                  react_jsx_runtime.jsxs('div', {
                    style: {
                      display: 'flex',
                      alignItems: 'flex-start',
                      justifyContent: 'space-between',
                      gap: 16,
                    },
                    children: [
                      react_jsx_runtime.jsx('div', {
                        style: { fontSize: 13, lineHeight: '20px', color: 'var(--dsw-alias-label-secondary)' },
                        children: signedIn ? t('signedIn') : t('subtitle'),
                      }),
                      react_jsx_runtime.jsx('button', {
                        type: 'button',
                        style: refreshButtonStyle,
                        disabled: busy || view.loading === true,
                        onClick: () => {
                          void statusStore.refreshNow().catch((error) => {
                            setSaveError(
                              t('refreshFailed', {
                                message: redact(error instanceof Error ? error.message : String(error)),
                              }),
                            );
                          });
                        },
                        children: view.loading === true ? t('refreshing') : t('refresh'),
                      }),
                    ],
                  }),
                  saveError === null
                    ? null
                    : react_jsx_runtime.jsx(
                        'div',
                        {
                          style: {
                            fontSize: 12,
                            lineHeight: '18px',
                            color: 'var(--dsw-alias-state-warning-primary, #b7791f)',
                          },
                          children: saveError,
                        },
                        'save-error',
                      ),
                  react_jsx_runtime.jsx(StatusBody, {
                    state,
                    t,
                    busy,
                    age: view === null ? undefined : view.age,
                    onToggle: toggleModel,
                    onSetDefault: setDefaultModel,
                  }),
                ],
              })
            : null,
        ],
      });
    }

    //#region 输入框工具栏积分读数
    /**
     * 输入框工具栏（conversation.input.left）的常驻积分读数。
     *
     * 参照 dsh-connect-workbuddy / dsh-connect-trae 的同名实现：
     *   · 插槽无条件注册，由 gate 读宿主自己的 modelSelection 投影决定是否
     *     渲染 —— 只有本会话选中 qwenwork 时才显示，也不会启动拉取循环。
     *     那行是 session 级 list 席位，多个连接器插件靠这个 gate 互不挤压。
     *   · 用 next ?? lastUsed 判定当前 provider：切换后尚未发送也算「当前选中」，
     *     与壳自己的优先级一致，读数不会和实际生效的模型不一致。
     *   · 数据复用 /status（卡片同一个接口），不新增请求端点、不新增字段。
     *
     * 样式自己注入：卡片可能从未挂载（用户没进过设置页），但这行必须能出现，
     * 所以不能依赖卡片那份 CSS。全部取壳的 token，随主题走。
     */
    const COMPOSER_CSS = `
.dsm-qwenwork-composer-credits{display:inline-flex;align-items:center;min-width:0}
.dsm-qwenwork-composer-credits-text{
  display:inline-flex;align-items:center;gap:5px;
  padding:2px 6px;border-radius:6px;
  font-size:12px;line-height:18px;
  color:var(--dsw-alias-label-tertiary,#999);
  white-space:nowrap;font-variant-numeric:tabular-nums;
}
.dsm-qwenwork-composer-credits-text:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.14))}
.dsm-qwenwork-composer-credits-name{overflow:hidden;text-overflow:ellipsis}
.dsm-qwenwork-composer-credits-warn{color:var(--dsw-alias-state-warn-primary,#f59e0b)}
`;
    const COMPOSER_CSS_TAG = 'dsh-qwen-connect/composer-credits.css';
    function ensureComposerCss() {
      if (typeof document === 'undefined') return;
      if (document.querySelector(`style[data-plugin-css=${JSON.stringify(COMPOSER_CSS_TAG)}]`) !== null) return;
      const tag = document.createElement('style');
      tag.dataset.plugin = '@xiao-hans/dsh-qwen-connect';
      tag.dataset.pluginCss = COMPOSER_CSS_TAG;
      tag.textContent = COMPOSER_CSS;
      document.head.appendChild(tag);
    }

    /** 从状态文档里取积分余额（与卡片同一套兜底：remaining 优先，其次 entitlements）。 */
    function creditsOf(state) {
      if (state === null || typeof state !== 'object') return undefined;
      if (typeof state.remaining === 'number') return state.remaining;
      const credits = Array.isArray(state.entitlements)
        ? state.entitlements.find((e) => e !== null && typeof e === 'object' && e.key === 'credits')
        : undefined;
      return typeof credits?.remain === 'number' ? credits.remain : undefined;
    }

    /**
     * 当前会话选中的 provider（next 优先于 lastUsed）。
     * 形状与 workbuddy 的 selectedProviderOf 一致：宿主投影可能给 null/非字符串。
     */
    function selectedProviderOf(projection) {
      const provider = (projection?.next ?? projection?.lastUsed)?.provider;
      return typeof provider === 'string' && provider !== '' ? provider : undefined;
    }

    function ComposerCredits(props) {
      const t = props.t;
      // 宿主在 session 级插槽上注入 useProjection（见 dsh-client-ui-renderer 的
      // standardProps）；离线渲染检查不会传，故缺省时不渲染而不是抛。
      const useProjection = props.useProjection;
      // 与卡片同一约定：initialState 只服务于离线渲染检查（SSR 不跑 effect，
      // 没有这个口子就没法验证「有积分」那一支的输出）。
      const [view, setView] = react.useState(() => statusStore.getState());
      const state = stateOf(view, props.initialState);

      ensureComposerCss();

      const projection = useProjection === void 0 ? undefined : useProjection('modelSelection');
      const provider = selectedProviderOf(projection);
      const mine = provider === QWENWORK_PROVIDER;

      react.useEffect(() => {
        // 只有选中本 provider 才拉数据：别的 provider 下这行不存在，也不该有后台请求。
        // 读数位不显示错误文案（卡片里看得到就行），store 保留上一次的快照。
        if (!mine) return undefined;
        return statusStore.subscribe(setView);
      }, [mine]);

      if (!mine) return null;

      const credits = creditsOf(state);
      // 无积分字段时分两种占位：登录着但上游额度接口暂时失败（degraded，
      // 例如企业 VPC quota 后端间歇 503）说「积分暂不可用」；真未登录才说
      // 「未登录」。写 0 会让人以为额度用光了，也一律避免。
      const body =
        credits !== undefined ? (
          react_jsx_runtime.jsx('span', { children: formatNumber(credits) })
        ) : state?.status === 'signed-in' ? (
          react_jsx_runtime.jsx('span', {
            className: 'dsm-qwenwork-composer-credits-warn',
            children: t('creditsDegraded'),
          })
        ) : (
          react_jsx_runtime.jsx('span', {
            className: 'dsm-qwenwork-composer-credits-warn',
            children: t('creditsUnavailable'),
          })
        );

      return react_jsx_runtime.jsx('div', {
        className: 'dsm-qwenwork-composer-credits',
        title: t('composerTooltip'),
        children: react_jsx_runtime.jsxs('span', {
          className: 'dsm-qwenwork-composer-credits-text',
          children: [
            react_jsx_runtime.jsx('span', {
              className: 'dsm-qwenwork-composer-credits-name',
              children: t('title'),
            }),
            react_jsx_runtime.jsx('span', { children: '·' }),
            body,
          ],
        }),
      });
    }
    //#endregion

    //#region 文案
    const zh = {
      title: '千问办公',
      subtitle: '复用千问办公桌面 App 登录态',
      signedIn: '已登录',
      signedOut: '未登录',
      remainingDays: '剩 {days} 天',
      signedInAs: '已登录：{name}',
      loading: '正在读取状态…',
      refresh: '刷新',
      refreshing: '刷新中…',
      accountHeading: '账号',
      quotaHeading: '剩余积分',
      nickname: '账号',
      account: '登录标识',
      plan: '套餐',
      nextDue: '下次到期',
      credits: '积分',
      creditsTotal: '合计：{total}',
      used: '已用',
      models: '可选模型',
      catalogLive: '上游实时目录',
      catalogStale: '上游拉取失败，显示上次成功的目录',
      catalogFallback: '内置兜底目录（未登录或上游不可达）',
      catalogUpdatedAt: '更新于 {time}',
      // 上游性能
      perfHeading: '上游速度',
      ttft: '首 token 延迟',
      speed: '输出速率',
      ms: '{value} 毫秒',
      charsPerSec: '{value} 字/秒',
      perfSampleNote: '基于最近 {count} 次对话实测',
      // 会话表现（契约 v2）
      sessionHeading: '会话表现',
      successRate: '成功率',
      successRateNote: '最近 {window} 次中的 {count} 次',
      noRequestData: '暂无请求记录',
      lastSnapshotAge: '显示上次快照 · {seconds} 秒前',
      requestFailed: '读取插件状态失败',
      refreshFailed: '刷新失败：{message}',
      // 配额条目
      sessions: '会话数',
      storage: '存储空间',
      pageQuota: '页面额度',
      monthRequests: '月度请求',
      monthTraffic: '月度流量',
      // 单位
      count: '个',
      GB: 'GB',
      // 配额展示
      percentRemaining: '剩余 {percent}%',
      exactRemaining: '剩余 {remain} / {size}',
      // 上游不给总量时的措辞：表达"相对峰值还剩多少"，不假装那是配额剩余
      peakLevel: '较峰值 {percent}%',
      creditBalance: '当前余额 {value}',
      quotaLimit: '上限 {value} {unit}',
      quotaAmount: '{value} {unit}',
      // 模型徽章
      badgeDefault: '默认',
      badgeRecommended: '推荐',
      badgeNew: '新',
      // 模型开关 / 设为默认
      setDefault: '设为默认',
      disable: '停用',
      enable: '启用',
      saveFailed: '保存失败：{message}',
      saveUnpersisted: '已生效，但未能写入磁盘（重启后可能丢失）',
      // 输入框工具栏积分读数
      creditsUnavailable: '未登录',
      creditsDegraded: '积分暂不可用',
      composerTooltip: '千问办公剩余积分 · 打开「设置 → 插件 → 千问办公」查看详情',
    };
    const en = {
      title: 'QwenWork',
      subtitle: "Reuses the QwenWork desktop app's sign-in",
      signedIn: 'Signed in',
      signedOut: 'Not signed in',
      remainingDays: '{days} days left',
      signedInAs: 'Signed in: {name}',
      loading: 'Reading status…',
      refresh: 'Refresh',
      refreshing: 'Refreshing…',
      accountHeading: 'Account',
      quotaHeading: 'Remaining credits',
      nickname: 'Account',
      account: 'Identity',
      plan: 'Plan',
      nextDue: 'Next due',
      credits: 'Credits',
      creditsTotal: 'Total: {total}',
      used: 'Used',
      models: 'Available models',
      catalogLive: 'Live upstream catalog',
      catalogStale: 'Upstream fetch failed; showing last successful catalog',
      catalogFallback: 'Built-in fallback catalog (signed out or upstream unreachable)',
      catalogUpdatedAt: 'updated {time}',
      perfHeading: 'Upstream speed',
      ttft: 'First token',
      speed: 'Output rate',
      ms: '{value} ms',
      charsPerSec: '{value} chars/s',
      perfSampleNote: 'Measured over the last {count} conversations',
      sessionHeading: 'Session health',
      successRate: 'Success rate',
      successRateNote: '{count} of the last {window} requests',
      noRequestData: 'No requests recorded yet',
      lastSnapshotAge: 'Showing last snapshot · {seconds}s ago',
      requestFailed: 'Failed to read plugin status',
      refreshFailed: 'Refresh failed: {message}',
      sessions: 'Sessions',
      storage: 'Storage',
      pageQuota: 'Page quota',
      monthRequests: 'Monthly requests',
      monthTraffic: 'Monthly traffic',
      count: '',
      GB: 'GB',
      percentRemaining: '{percent}% remaining',
      exactRemaining: '{remain} / {size} remaining',
      peakLevel: 'peak {percent}%',
      creditBalance: 'Current balance {value}',
      quotaLimit: 'Limit {value} {unit}',
      quotaAmount: '{value} {unit}',
      badgeDefault: 'Default',
      badgeRecommended: 'Recommended',
      badgeNew: 'New',
      // 模型开关 / 设为默认
      setDefault: 'Set default',
      disable: 'Disable',
      enable: 'Enable',
      saveFailed: 'Save failed: {message}',
      saveUnpersisted: 'Applied in this session, but could not be written to disk',
      // 输入框工具栏积分读数
      creditsUnavailable: 'Signed out',
      creditsDegraded: 'Quota unavailable',
      composerTooltip: 'QwenWork credits remaining · see Settings → Plugins → QwenWork',
    };
    //#endregion

    const name = '@xiao-hans/dsh-qwen-connect';
    const inject = ['slots', 'locale'];

    /**
     * 注册卡片文案与卡片本体。
     *
     * 0.1.2 的 slot 注册用 `key` / `priority`（rc.6→rc.7 曾把 `id`/`order`
     * 改名，此处以本机基线 0.1.2-rc.1 为准）。
     */
    /**
     * 注册设置页一级导航（与 WorkBuddy / Trae 同形态）。
     *
     * `settings.section` 提供页面本体，`settings.section.icon` 提供左侧导航
     * 图标——只注前者会得到一行没图标的导航，所以两个都注；图标注册
     * 失败不得连累页面。不做能力探测：`slots.inject` 本身就是探测。
     *
     * @param {any} ctx
     * @param {Function} t 已绑定命名空间的文案函数
     * @param {string} namespace
     */
    function registerSettingsSection(ctx, t, namespace) {
      try {
        ctx.slots.inject('settings.section', () => {
          const disposers = [];
          disposers.push(
            ctx.slots.register(
              {
                name: 'settings.section',
                id: QWENWORK_SETTINGS_SECTION_ID,
                order: 36,
                label: () => t('title'),
                locale: namespace,
                inject: () => ({ t, surface: 'settings' }),
              },
              QwenWorkPluginCard,
            ),
          );
          try {
            const iconInject = ctx.slots.inject('settings.section.icon', () => {
              const iconDisposer = ctx.slots.register(
                {
                  name: 'settings.section.icon',
                  id: QWENWORK_SETTINGS_SECTION_ID,
                  locale: namespace,
                },
                (iconProps) =>
                  react_jsx_runtime.jsx(QwenWorkNavIcon, {
                    size: typeof iconProps?.size === 'number' ? iconProps.size : 16,
                  }),
              );
              disposers.push(iconDisposer);
              return iconDisposer;
            });
            if (typeof iconInject === 'function') disposers.push(iconInject);
          } catch (error) {
            console.error(
              '[dsh-qwen-connect] settings nav icon failed to register (page unaffected):',
              error,
            );
          }
          return () => {
            for (const dispose of disposers) {
              try {
                dispose();
              } catch {
                /* 单个席位释放失败不该阻止其余释放 */
              }
            }
          };
        });
      } catch (error) {
        console.error(
          '[dsh-qwen-connect] settings section failed to register (plugin card unaffected):',
          error,
        );
      }
    }

    function apply(ctx) {
      try {
        const namespace = 'settings.qwenwork';
        ctx.effect(
          () => ctx.locale.register(namespace, { zh, en }),
          'dsh-qwen-connect: settings copy',
        );
        const t = ctx.locale.bind(namespace);
        ctx.slots.inject('settings.plugin.item', () =>
          ctx.slots.register(
            {
              name: 'settings.plugin.item',
              key: 'qwenwork',
              priority: 30,
              inject: () => ({ t }),
            },
            QwenWorkPluginCard,
          ),
        );
        // 设置页一级导航（页面 + 图标）。独立成函数，apply 只做调度。
        registerSettingsSection(ctx, t, namespace);
        // 输入框工具栏的积分读数。注册本身无条件，渲染与否由 ComposerCredits
        // 内部的 provider gate 决定（见该组件注释），所以这里再包一层 try/catch
        // 兜住「插槽席位不存在/字段变更」——不能因为它挂了就连带卡片也不显示。
        try {
          ctx.slots.inject('conversation.input.left', () =>
            ctx.slots.register(
              {
                name: 'conversation.input.left',
                id: 'dsh-qwen-connect-composer-credits',
                order: 4,
                locale: namespace,
                inject: () => ({ t }),
              },
              ComposerCredits,
            ),
          );
        } catch (error) {
          console.error(
            '[dsh-qwen-connect] composer credits slot failed to register (host provider unaffected):',
            error,
          );
        }
      } catch (error) {
        console.error(
          '[dsh-qwen-connect] client card failed to load (host provider unaffected):',
          error,
        );
      }
    }

    exports.apply = apply;
    exports.inject = inject;
    exports.name = name;
    // 纯逻辑出口：只服务于 tools/client-render-check.mjs 的分层断言，
    // 运行时不消费（不进渲染路径、不产生请求、不读 DOM）。M10 的「SSR 只能
    // 断结构、交互逻辑必须直接测」靠这组函数落地。
    exports.__test = {
      nextDelayMs,
      filterModels,
      redact,
      buildPreferencePayload,
      summaryOf,
      icon,
      COMPOSER_CSS,
      hasContractV2,
      createStatusStore,
      normalizeSaveResult,
      stateOf,
      formatAgeSeconds,
      STATUS_DELAY_MS,
    };
    return module.exports;
  },
});
