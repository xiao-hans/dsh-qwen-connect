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
    /** 与 lib/status-paths.js 的登录/退出/多身份端点保持一致。 */
    const QWENWORK_LOGIN_START_PATH = '/plugins/dsh-qwen-connect/login/start';
    const QWENWORK_LOGIN_STATUS_PATH = '/plugins/dsh-qwen-connect/login/status';
    const QWENWORK_LOGIN_PAT_PATH = '/plugins/dsh-qwen-connect/login/pat';
    const QWENWORK_LOGIN_DESKTOP_REUSE_PATH = '/plugins/dsh-qwen-connect/login/desktop-reuse';
    const QWENWORK_LOGOUT_PATH = '/plugins/dsh-qwen-connect/logout';
    const QWENWORK_IDENTITIES_PATH = '/plugins/dsh-qwen-connect/identities';
    const QWENWORK_IDENTITIES_SWITCH_PATH = '/plugins/dsh-qwen-connect/identities/switch';
    /** 与 lib/sites.js 的 provider id 保持一致（同样无法 import host）。 */
    const QWENWORK_PROVIDER = 'qwenwork';
    const QWENWORK_INTL_PROVIDER = 'qwenwork-intl';
    /** 设置页一级导航的席位 id（页面与图标共用同一个）。 */
    const QWENWORK_SETTINGS_SECTION_ID = 'qwenwork';
    const LOGIN_POLL_INTERVAL_MS = 2000;
    const LOGIN_POLL_TIMEOUT_MS = 5 * 60 * 1000;
    function withSite(path, siteId) {
      if (siteId !== 'intl') return path;
      return `${path}${path.includes('?') ? '&' : '?'}site=intl`;
    }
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
    // 单一错误条：硬错误用警告色，降级提示用同色但更轻的字号。
    const errorBarStyle = {
      display: 'flex',
      flexDirection: 'column',
      gap: 2,
      padding: '8px 10px',
      borderRadius: 8,
      border: '1px solid var(--dsw-alias-state-warning-border, rgba(183,121,31,.35))',
      background: 'var(--dsw-alias-state-warning-bg, rgba(183,121,31,.08))',
      fontSize: 12,
      lineHeight: '18px',
      color: 'var(--dsw-alias-state-warning-primary, #b7791f)',
    };
    // 视觉隐藏但仍进入可访问性树：给 aria-live 区域用。
    const visuallyHiddenStyle = {
      position: 'absolute',
      width: 1,
      height: 1,
      margin: -1,
      padding: 0,
      overflow: 'hidden',
      clip: 'rect(0 0 0 0)',
      whiteSpace: 'nowrap',
      border: 0,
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
    /** 模型行上的小操作按钮（停用/启用/设为首选）——比重检按钮更轻一级。 */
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
    function modelSwitchStyle(enabled, disabled) {
      return {
        display: 'inline-flex',
        alignItems: 'center',
        gap: 6,
        flex: '0 0 auto',
        border: '1px solid var(--dsw-alias-border-l2)',
        borderRadius: 999,
        padding: '2px 8px 2px 3px',
        background: enabled
          ? 'var(--dsw-alias-state-success-subtle, rgba(34, 160, 107, 0.12))'
          : 'transparent',
        color: enabled
          ? 'var(--dsw-alias-state-success-primary, #22a06b)'
          : 'var(--dsw-alias-label-tertiary)',
        font: 'inherit',
        fontSize: 12,
        lineHeight: '18px',
        cursor: disabled ? 'not-allowed' : 'pointer',
        opacity: disabled ? 0.55 : 1,
      };
    }
    function modelSwitchTrackStyle(enabled) {
      return {
        display: 'inline-flex',
        alignItems: 'center',
        justifyContent: enabled ? 'flex-end' : 'flex-start',
        width: 26,
        height: 14,
        borderRadius: 999,
        padding: 2,
        boxSizing: 'border-box',
        background: enabled
          ? 'var(--dsw-alias-brand-primary, #1677ff)'
          : 'var(--dsw-alias-bg-layer-2, rgba(127, 127, 127, 0.28))',
      };
    }
    const modelSwitchThumbStyle = {
      width: 10,
      height: 10,
      borderRadius: '50%',
      background: '#fff',
      boxShadow: '0 1px 2px rgba(0, 0, 0, 0.2)',
    };
    const readOnlyBannerStyle = {
      display: 'flex',
      alignItems: 'center',
      gap: 6,
      padding: '6px 10px',
      borderRadius: 8,
      border: '1px solid var(--dsw-alias-border-l2)',
      background: 'var(--dsw-alias-bg-layer-2, rgba(0, 0, 0, 0.04))',
      fontSize: 12,
      lineHeight: '18px',
      color: 'var(--dsw-alias-label-secondary)',
    };
    // ---- T5 健康驾驶舱 / 模型管理 ------------------------------------------
    const cockpitGridStyle = { display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(140px, 1fr))', gap: 8 };
    const cockpitCellStyle = {
      display: 'flex', flexDirection: 'column', gap: 4, minWidth: 0,
      border: '1px solid var(--dsw-alias-border-l2)', borderRadius: 8, padding: '8px 10px',
    };
    const cockpitTitleStyle = {
      display: 'flex', alignItems: 'center', gap: 6, fontSize: 12, lineHeight: '16px',
      color: 'var(--dsw-alias-label-tertiary)',
    };
    const cockpitValueStyle = { fontSize: 14, lineHeight: '20px', fontWeight: 600, color: 'var(--dsw-alias-label-primary)' };
    const cockpitNoteStyle = { fontSize: 11, lineHeight: '16px', color: 'var(--dsw-alias-label-tertiary)' };
    const badgeStyle = {
      display: 'inline-flex', alignItems: 'center', flex: '0 0 auto', padding: '0 7px',
      borderRadius: 999, border: '1px solid var(--dsw-alias-border-l2)',
      background: 'var(--dsw-alias-bg-layer-2, rgba(0, 0, 0, 0.04))',
      color: 'var(--dsw-alias-label-secondary)', fontSize: 11, lineHeight: '18px',
    };
    const modelToolbarStyle = { display: 'flex', flexWrap: 'wrap', gap: 6, alignItems: 'center' };
    const searchInputStyle = {
      boxSizing: 'border-box', flex: '1 1 160px', minWidth: 120,
      border: '1px solid var(--dsw-alias-border-l2)', borderRadius: 6, padding: '3px 8px',
      background: 'var(--dsw-alias-bg-module-platform)', color: 'var(--dsw-alias-label-primary)',
      font: 'inherit', fontSize: 12, lineHeight: '18px',
    };
    function segmentButtonStyle(active) {
      return {
        flex: '0 0 auto', border: '1px solid var(--dsw-alias-border-l2)', borderRadius: 6,
        padding: '1px 8px', font: 'inherit', fontSize: 12, lineHeight: '18px', cursor: 'pointer',
        background: active ? 'var(--dsw-alias-bg-layer-2, rgba(0, 0, 0, 0.08))' : 'transparent',
        color: active ? 'var(--dsw-alias-label-primary)' : 'var(--dsw-alias-label-tertiary)',
      };
    }
    const preferredBarStyle = { borderLeft: '3px solid var(--dsw-alias-brand-primary, #1677ff)', paddingLeft: 8 };
    const plainBarStyle = { borderLeft: '3px solid transparent', paddingLeft: 8 };
    const honestNoteStyle = { fontSize: 11, lineHeight: '16px', color: 'var(--dsw-alias-label-tertiary)' };
    const diagTextStyle = {
      boxSizing: 'border-box', width: '100%', minHeight: 96, resize: 'vertical',
      border: '1px solid var(--dsw-alias-border-l2)', borderRadius: 6, padding: 8,
      background: 'var(--dsw-alias-bg-module-platform)', color: 'var(--dsw-alias-label-secondary)',
      font: '12px/18px ui-monospace, SFMono-Regular, Consolas, monospace',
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
     * 写回结果的判定（§4.11 用例 11）：区分「生效失败」与「已生效但持久化失败」。
     * `persisted:false` 表示宿主已应用到当前进程、仅写盘失败，返回 `applied: true`
     * 供界面保留已生效状态并显示警告。
     * @param {unknown} body
     * @param {boolean} ok HTTP 是否成功
     */
    function normalizeSaveResult(body, ok) {
      if (ok !== true) return { ok: false, code: 'REQUEST_FAILED' };
      if (body === null || typeof body !== 'object') return { ok: false, code: 'INVALID_RESPONSE' };
      const confirmedDisabled = Array.isArray(body.disabledModels)
        ? body.disabledModels
        : Array.isArray(body.disabled)
          ? body.disabled
          : undefined;
      if (body.persisted === false) {
        return {
          ok: false,
          code: 'NOT_PERSISTED',
          applied: true,
          ...(confirmedDisabled === undefined ? {} : { disabledModels: confirmedDisabled }),
          ...(body.stallGuard !== undefined ? { stallGuard: body.stallGuard } : {}),
        };
      }
      return {
        ok: true,
        code: null,
        disabledModels: confirmedDisabled,
        ...(body.stallGuard !== undefined ? { stallGuard: body.stallGuard } : {}),
      };
    }

    function isAbortError(error, signal) {
      if (signal?.aborted === true) return true;
      if (error !== null && typeof error === 'object') {
        if (error.name === 'AbortError' || error.code === 'ABORT_ERR') return true;
      }
      return false;
    }

    /**
     * 把偏好 POST 出去并把结果归一成结构化对象（§4.11 用例 11）。
     *
     * 契约：**永不抛**。网络失败、非 JSON 响应、`persisted:false` 都各自
     * 返回 `{ ok:false, code }`，调用方据此决定提示，绝不做乐观状态变更。
     * 传入 `signal` 且因 AbortError 中止时，返回 `{ ok:false, code:'ABORTED', aborted:true }`。
     *
     * @param {object} patch 已经由 buildPreferencePayload 生成的完整载荷
     * @param {{fetchImpl?: Function, path?: string, signal?: AbortSignal}} [deps] 测试可注入
     * @returns {Promise<{ok: boolean, code: string|null, aborted?: boolean, disabledModels?: string[], message?: string}>}
     */
    async function postPreferences(patch, deps) {
      const options = deps !== null && typeof deps === 'object' ? deps : {};
      const signal = options.signal;
      if (signal?.aborted === true) return { ok: false, code: 'ABORTED', aborted: true };
      const request =
        typeof options.fetchImpl === 'function'
          ? options.fetchImpl
          : typeof fetch === 'function'
            ? fetch
            : null;
      if (request === null) return { ok: false, code: 'REQUEST_FAILED' };
      try {
        const init = {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          credentials: 'same-origin',
          body: JSON.stringify(patch),
        };
        if (signal !== undefined && signal !== null) init.signal = signal;
        const response = await request(withSite(options.path ?? QWENWORK_SETTINGS_PATH, options.siteId), init);
        const body = await response.json().catch(() => null);
        const result = normalizeSaveResult(body, response.ok === true);
        if (result.code === 'REQUEST_FAILED') {
          return {
            ...result,
            message: redact(
              typeof body?.error === 'string' ? body.error : `HTTP ${response.status ?? ''}`.trim(),
            ),
          };
        }
        return result;
      } catch (error) {
        if (isAbortError(error, signal)) {
          return { ok: false, code: 'ABORTED', aborted: true };
        }
        return {
          ok: false,
          code: 'REQUEST_FAILED',
          message: redact(error instanceof Error ? error.message : String(error)),
        };
      }
    }

    /** 卡片阶段状态机（§4.6）：互斥、穷尽，SSR 与运行时共用同一判定。 */
    const PHASES = Object.freeze(['loading', 'ready', 'refreshing', 'saving', 'degraded', 'error']);
    /**
     * 从 store 视图 + 状态文档推导 `phase`。
     *
     * 优先级：保存中 > 无快照（错误/冷加载）> 不可用 > 冷刷新 > 已有快照刷新
     * > 降级 > 就绪。`hasSnapshot` 由调用方告知（渲染检查会注入 initialState），
     * 避免「有快照却显示骨架屏」。
     *
     * @param {object|null} view statusStore.getState() 形状
     * @param {object|null} state 状态文档
     * @param {{saving?: boolean, refreshing?: boolean, hasSnapshot?: boolean}} [options]
     * @returns {'loading'|'ready'|'refreshing'|'saving'|'degraded'|'error'}
     */
    function phaseOf(view, state, options) {
      const opts = options !== null && typeof options === 'object' ? options : {};
      if (opts.saving === true) return 'saving';
      const hasSnapshot =
        opts.hasSnapshot === true || (state !== null && state !== undefined);
      if (!hasSnapshot) {
        return view !== null && typeof view === 'object' && view.error ? 'error' : 'loading';
      }
      if (state !== null && typeof state === 'object' && state.status === 'unavailable') return 'error';
      if (opts.refreshing === true) return 'refreshing';
      if (
        view !== null &&
        typeof view === 'object' &&
        view.loading === true &&
        (view.data === null || view.data === undefined) &&
        opts.hasSnapshot !== true
      ) {
        return 'loading';
      }
      if (view !== null && typeof view === 'object' && view.loading === true) return 'refreshing';
      if (
        state !== null &&
        typeof state === 'object' &&
        (state.stale === true || state.degraded === true || state.error !== undefined)
      ) {
        return 'degraded';
      }
      return 'ready';
    }

    /** phase → 可读播报（aria-live）。ready 不播报，返回空串而非 undefined。 */
    function phaseAnnouncement(phase, t) {
      const translate = typeof t === 'function' ? t : defaultTranslate;
      switch (phase) {
        case 'loading':
          return translate('phaseLoading');
        case 'refreshing':
          return translate('phaseRefreshing');
        case 'saving':
          return translate('phaseSaving');
        case 'degraded':
          return translate('phaseDegraded');
        case 'error':
          return translate('phaseError');
        default:
          return '';
      }
    }

    /** 错误条去抖（§4.6）：硬错误立即出现；有快照的降级连续 30s 才显示。 */
    const ERROR_BAR_DEBOUNCE_MS = 30000;
    function errorBarDelayMs(phase) {
      if (phase === 'error') return 0;
      if (phase === 'degraded') return ERROR_BAR_DEBOUNCE_MS;
      return null;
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

    /** 账号打码：只留首尾各 1 位，短账号整体保留首字符（§4.3）。 */
    function maskAccount(value) {
      if (typeof value !== 'string' || value === '') return null;
      if (value.length <= 2) return `${value.charAt(0)}*`;
      return `${value.charAt(0)}${'*'.repeat(Math.min(6, value.length - 2))}${value.charAt(value.length - 1)}`;
    }
    /** epoch 毫秒或 ISO 字符串 → 本地时间文本；非法值返回 null（不编造）。 */
    function formatClock(value) {
      if (typeof value !== 'number' && typeof value !== 'string') return null;
      if (typeof value === 'string' && value.trim() === '') return null;
      if (typeof value === 'number' && !Number.isFinite(value)) return null;
      const date = new Date(value);
      return Number.isNaN(date.getTime()) ? null : date.toLocaleTimeString();
    }
    /** 倒计时（毫秒）→ 人读文本；缺失返回 null。 */
    function formatCountdownText(ms, t) {
      const value = finiteNumberOrUndefined(ms);
      if (value === undefined) return null;
      const seconds = Math.max(0, Math.round(value / 1000));
      if (seconds < 60) return t('countdownSeconds', { seconds });
      const minutes = Math.round(seconds / 60);
      if (minutes < 60) return t('countdownMinutes', { minutes });
      return t('countdownHours', { hours: Math.round(minutes / 60) });
    }
    /** 毫秒时长 → `1.2 秒` / `350 ms`；缺失返回 null。 */
    function durationText(ms, t) {
      const value = finiteNumberOrUndefined(ms);
      if (value === undefined) return null;
      if (value >= 1000) return t('secondsValue', { value: (value / 1000).toFixed(1) });
      return t('ms', { value: Math.round(value) });
    }
    /** TTFT 文案（用例 4）：样本不足只说「样本不足（n/3）」，绝不补 0ms。 */
    function ttftText(chat, t) {
      const ttft = chat !== null && typeof chat === 'object' ? chat.ttft : null;
      const count = finiteNumberOrUndefined(ttft?.count);
      const p50 = finiteNumberOrUndefined(ttft?.p50);
      if (p50 !== undefined && (count === undefined || count >= 3)) return durationText(p50, t);
      return count !== undefined ? t('sampleInsufficientCount', { count }) : t('sampleInsufficient');
    }
    /** 部署形态 → 文案；`link` 同时给「开发链接」提示（§4.11 用例 13）。 */
    function installLabel(runtime, t) {
      const install = runtime !== null && typeof runtime === 'object' ? runtime.install : undefined;
      if (install === 'link') return t('installLink');
      if (install === 'source') return t('installSource');
      if (install === 'node_modules') return t('installNodeModules');
      return t('installUnknown');
    }
    /** 脱敏诊断快照（§4.5）：只导出排障切片，序列化后再 redact 一遍。 */
    function diagnosticsTextOf(status) {
      if (status === null || typeof status !== 'object') return '';
      let text;
      try {
        const models = Array.isArray(status.models)
          ? status.models.map((model) => ({
              id: model?.id, name: model?.name, enabled: model?.enabled,
              isDefault: model?.isDefault, rate: model?.rate,
            }))
          : undefined;
        text = JSON.stringify({
          status: status.status, health: status.health, runtime: status.runtime,
          diagnostics: status.diagnostics, models,
        }, null, 2);
      } catch (error) {
        text = String(error);
      }
      return redact(text);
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
          width: edge, height: edge, viewBox: '0 0 16 16', fill: 'none', stroke: 'currentColor',
          strokeWidth: 1.5, strokeLinecap: 'round',
          'aria-hidden': true,
          style,
          children: paths.map((d, index) => react_jsx_runtime.jsx('path', { d }, `path-${index}`)),
        });
      };
    }

    // O5：卡片内所有图标都从这个入口出，宿主/沙箱自动分流。
    // 导航栏主图标采用与 icon.svg / magpie 插件一致的极简双灰 3D-Q 轮廓（随 currentColor 自动适配浅/深色）。
    const QwenWorkNavIcon = function QwenWorkNavIcon(props) {
      const edge = typeof props?.size === 'number' ? props.size : 16;
      const style = { display: 'block', flexShrink: 0, ...(props?.style ?? {}) };
      return react_jsx_runtime.jsxs('svg', {
        width: edge,
        height: edge,
        viewBox: '0 0 64 64',
        fill: 'none',
        'aria-hidden': true,
        'data-host-icon': 'qwenwork',
        style,
        children: [
          react_jsx_runtime.jsx('path', {
            fill: 'currentColor',
            d: 'M44.2 21.0C41.0 18.8 36.6 18.4 32.8 20.5C28.0 23.0 25.3 28.9 25.3 35.4C25.3 40.6 26.5 44.9 29.2 47.8L17.1 41.1C13.6 39.2 11.8 35.8 11.8 31.2V27.4C11.8 19.0 17.5 11.5 25.8 10.9C29.0 10.6 31.8 11.4 34.5 13.0L44.2 19.6Z',
          }, 'qw-shell'),
          react_jsx_runtime.jsx('path', {
            fill: 'currentColor',
            fillOpacity: 0.52,
            d: 'M35.0 19.3C38.7 18.6 42.6 19.6 45.4 21.8C48.2 24.0 49.8 27.4 49.8 31.2V45.8C49.8 48.0 48.3 49.4 46.4 49.4C45.2 49.4 44.3 48.8 43.5 48.1C42.7 47.4 41.8 47.3 40.9 47.9C38.8 49.2 36.2 49.8 33.4 49.4C30.3 48.9 27.5 47.5 25.5 45.6L26.2 38.8C29.4 37.3 32.3 34.4 33.9 30.6C35.2 27.4 35.4 23.3 35.0 19.3Z',
          }, 'qw-arch'),
        ],
      });
    };
    const HealthAuthIcon = icon('shield', ['M8 1.8l5 1.9v3.4c0 3.2-2.1 5.9-5 6.9-2.9-1-5-3.7-5-6.9V3.7z']);
    const HealthKeyIcon = icon('key', ['M10.2 2.4a3.6 3.6 0 1 0 1.1 7l2.2 2.2V13h-2v-1.4h-1.4v-1.4H8.7z', 'M10.6 5.3h.01']);
    const HealthGatewayIcon = icon('globe', ['M8 1.5a6.5 6.5 0 1 0 0 13 6.5 6.5 0 0 0 0-13z', 'M1.8 8h12.4',
      'M8 1.7c2.2 2.4 2.2 10.2 0 12.6', 'M8 1.7c-2.2 2.4-2.2 10.2 0 12.6']);
    const HealthChatIcon = icon('pulse', ['M1.8 8h3l1.6-4 3 8L11.4 8h2.8']);
    //#endregion

    //#region 状态读取与调度
    function resolveAbortSignal(signalOrOpts) {
      if (signalOrOpts === null || signalOrOpts === undefined) return undefined;
      if (typeof signalOrOpts === 'object' && 'signal' in signalOrOpts) return signalOrOpts.signal;
      return signalOrOpts;
    }

    async function fetchStatus(signalOrOpts, siteId) {
      const signal = resolveAbortSignal(signalOrOpts);
      if (signal?.aborted === true) return { ok: false, aborted: true, code: 'ABORTED' };
      const init = {
        headers: { accept: 'application/json' },
        credentials: 'same-origin',
      };
      if (signal !== undefined && signal !== null) init.signal = signal;
      try {
        const response = await fetch(withSite(QWENWORK_STATUS_PATH, siteId), init);
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        return await response.json();
      } catch (error) {
        if (isAbortError(error, signal)) return { ok: false, aborted: true, code: 'ABORTED' };
        throw error;
      }
    }

    /**
     * 手动刷新（§3.2.5）：POST `{targets}`，服务端失效缓存并返回
     * `{ok, refreshed, skipped, code}`；429 带 `retryAfterMs`。
     * 只失效内存缓存，不写凭证文件、不刷 token。
     * @param {string[]|{targets?: string[], signal?: AbortSignal}} targets 'account' | 'catalog'
     * @param {AbortSignal|{signal?: AbortSignal}} [signalOrOpts]
     * @param {string} [siteId]
     */
    async function requestRefresh(targets, signalOrOpts, siteId) {
      const rawTargets =
        Array.isArray(targets) && targets.length > 0
          ? targets
          : targets !== null && typeof targets === 'object' && Array.isArray(targets.targets) && targets.targets.length > 0
            ? targets.targets
            : ['account', 'catalog'];
      const signal =
        resolveAbortSignal(signalOrOpts) ??
        (targets !== null && typeof targets === 'object' && !Array.isArray(targets) ? targets.signal : undefined);
      if (signal?.aborted === true) return { ok: false, aborted: true, code: 'ABORTED' };
      const init = {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        credentials: 'same-origin',
        body: JSON.stringify({ targets: rawTargets }),
      };
      if (signal !== undefined && signal !== null) init.signal = signal;
      try {
        const response = await fetch(withSite(QWENWORK_REFRESH_PATH, siteId), init);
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
      } catch (error) {
        if (isAbortError(error, signal)) return { ok: false, aborted: true, code: 'ABORTED' };
        throw error;
      }
    }

    async function getAuthJson(path, opts) {
      const options = opts !== null && typeof opts === 'object' ? opts : {};
      const signal = options.signal;
      if (signal?.aborted === true) {
        const err = new Error('ABORTED');
        err.code = 'ABORTED';
        err.aborted = true;
        throw err;
      }
      const init = {
        method: 'GET',
        headers: { accept: 'application/json' },
        credentials: 'same-origin',
      };
      if (signal !== undefined && signal !== null) init.signal = signal;
      const response = await fetch(withSite(path, options.siteId), init);
      const body = await response.json().catch(() => null);
      if (!response.ok || (body !== null && typeof body === 'object' && body.ok === false)) {
        const code = typeof body?.code === 'string' ? body.code : `HTTP ${response.status}`;
        const err = new Error(redact(typeof body?.error === 'string' ? body.error : code));
        err.code = code;
        err.status = response.status;
        throw err;
      }
      return body;
    }

    async function postAuthJson(path, payload, opts) {
      const options = opts !== null && typeof opts === 'object' ? opts : {};
      const signal = options.signal;
      if (signal?.aborted === true) {
        const err = new Error('ABORTED');
        err.code = 'ABORTED';
        err.aborted = true;
        throw err;
      }
      const init = {
        method: 'POST',
        headers: { accept: 'application/json', 'content-type': 'application/json' },
        credentials: 'same-origin',
        body: JSON.stringify(payload ?? {}),
      };
      if (signal !== undefined && signal !== null) init.signal = signal;
      const response = await fetch(withSite(path, options.siteId), init);
      const body = await response.json().catch(() => null);
      if (!response.ok || body === null || typeof body !== 'object' || body.ok === false) {
        const code = typeof body?.code === 'string' ? body.code : `HTTP ${response.status}`;
        const err = new Error(redact(typeof body?.error === 'string' ? body.error : code));
        err.code = code;
        err.status = response.status;
        err.applied = body?.applied === true;
        err.persisted = body?.persisted;
        throw err;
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
      let inFlightController = null;
      let patchGeneration = 0;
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

      function abortInFlight() {
        if (inFlightController === null && inFlight === null) return false;
        const controller = inFlightController;
        const wasLoading = loading;
        inFlightController = null;
        inFlight = null;
        loading = false;
        if (controller !== null) {
          try {
            controller.abort();
          } catch {}
        }
        return wasLoading;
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

      function poll(opts) {
        if (subscribers === 0 || disposed) return Promise.resolve(undefined);
        if (inFlight !== null) return inFlight; // 并发去重：同一时刻只有一个 GET
        const silent = opts !== null && typeof opts === 'object' && opts.silent === true && data !== null;
        const controller = typeof AbortController === 'function' ? new AbortController() : null;
        const signal = controller === null ? undefined : controller.signal;
        const startGeneration = patchGeneration;
        inFlightController = controller;
        if (!silent) {
          loading = true;
          emit();
        }
        const current = (async () => {
          try {
            const body = await load(signal);
            if (
              disposed ||
              inFlightController !== controller ||
              signal?.aborted === true ||
              startGeneration !== patchGeneration
            ) {
              return;
            }
            if (body !== null && typeof body === 'object' && body.aborted === true) return;
            if (body === null || typeof body !== 'object') throw new Error('invalid status payload');
            data = body;
            receivedAt = now();
            lastAt = receivedAt;
            serverAgeMs = Math.max(0, finiteNumberOrUndefined(body.age) ?? 0);
            failures = 0;
            error = null;
          } catch (failure) {
            if (
              disposed ||
              inFlightController !== controller ||
              isAbortError(failure, signal) ||
              startGeneration !== patchGeneration
            ) {
              return;
            }
            if (!silent) {
              failures += 1;
              error = failure instanceof Error ? failure.message : String(failure);
            }
          } finally {
            if (inFlightController === controller) {
              loading = false;
              inFlight = null;
              inFlightController = null;
              emit();
              schedule();
            }
          }
        })();
        inFlight = current;
        return current;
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
            forcedOnce = false;
            stopTimer();
            detachVisibility();
            abortInFlight();
          }
        };
      }

      /** 对当前 snapshot.data 做不可变更新并立即通知所有订阅者。 */
      function patch(updater) {
        if (disposed) return getState();
        const nextData =
          typeof updater === 'function'
            ? updater(data)
            : updater !== null && typeof updater === 'object'
              ? data !== null && typeof data === 'object'
                ? { ...data, ...updater }
                : { ...updater }
              : undefined;
        if (nextData === undefined || nextData === data) return getState();
        if (nextData !== null && typeof nextData !== 'object') return getState();
        patchGeneration += 1;
        data = nextData;
        if (lastAt === null && data !== null) {
          receivedAt = now();
          lastAt = receivedAt;
          serverAgeMs = Math.max(0, finiteNumberOrUndefined(data.age) ?? 0);
        }
        emit();
        return getState();
      }

      /** 普通重读：`forced` 主动中止旧 GET 并在下轮使用短间隔；`silent` 低打扰后台同步。 */
      function refresh(opts) {
        if (subscribers === 0 || disposed) return Promise.resolve(undefined);
        const isForced = opts !== null && typeof opts === 'object' && opts.forced === true;
        const isSilent = opts !== null && typeof opts === 'object' && opts.silent === true;
        if (isForced) {
          forcedOnce = true;
          abortInFlight();
        }
        return poll({ silent: isSilent });
      }

      /**
       * 手动刷新：先中止在途 GET 并停表，再 POST /refresh 失效服务端缓存，随后强制发起新 GET。
       * 老后端没有该路由（404）或 REFRESH_UNAVAILABLE 时静默退回普通重读；
       * 服务端明确报告 REFRESH_FAILED 时，先刷新快照保留旧目录与 stale 标记，
       * 再将错误抛给界面展示失败原因；提前退出时若仍有订阅者则清理 loading 并恢复定时轮询。
       */
      async function refreshNow(targets, opts) {
        const signal =
          resolveAbortSignal(opts) ??
          (targets !== null && typeof targets === 'object' && !Array.isArray(targets) ? targets.signal : undefined);
        if (disposed || signal?.aborted === true) {
          return { ok: false, aborted: true, code: 'ABORTED' };
        }
        stopTimer();
        let abortedLoading = abortInFlight();
        let refreshFailure = null;
        try {
          try {
            const res = await refreshRemote(targets, signal);
            if (disposed || signal?.aborted === true || res?.aborted === true || res?.code === 'ABORTED') {
              return { ok: false, aborted: true, code: 'ABORTED' };
            }
          } catch (failure) {
            if (disposed || isAbortError(failure, signal)) {
              return { ok: false, aborted: true, code: 'ABORTED' };
            }
            const code = failure !== null && typeof failure === 'object' ? failure.code : undefined;
            const status = failure !== null && typeof failure === 'object' ? failure.status : undefined;
            if (code === 'RATE_LIMITED') throw failure; // 限流要如实告诉用户
            const isLegacyMissingRoute =
              status === 404 || code === 'HTTP 404' || code === 'REFRESH_UNAVAILABLE';
            if (!isLegacyMissingRoute) refreshFailure = failure;
            // 老后端缺路由（404 / REFRESH_UNAVAILABLE）静默退回普通重读；
            // 其余失败（含 REFRESH_FAILED / 503 / 403 / 网络错误）先重读保留旧快照，再向界面报错。
          }
          let polled;
          if (!disposed && subscribers > 0) {
            stopTimer();
            abortInFlight();
            abortedLoading = false;
            forcedOnce = true;
            polled = await poll();
          }
          if (refreshFailure !== null && !disposed && signal?.aborted !== true) {
            throw refreshFailure;
          }
          return polled;
        } finally {
          if (!disposed && subscribers > 0) {
            if (abortedLoading && !loading && inFlight === null) {
              emit();
            }
            if (timer === null && inFlight === null) {
              schedule();
            }
          }
        }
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
        abortInFlight();
      }

      return { getState, subscribe, refresh, refreshNow, patch, stats, dispose };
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

    /** 浏览器侧双站点状态实例：国内版（cn）保持默认 statusStore 单例，国际版（intl）独立。 */
    const statusStore = createStatusStore();
    const intlStatusStore = createStatusStore({
      load: (signal) => fetchStatus(signal, 'intl'),
      refreshRemote: (targets, signal) => requestRefresh(targets, signal, 'intl'),
    });
    function statusStoreForSite(siteId) {
      return siteId === 'intl' ? intlStatusStore : statusStore;
    }

    function authSourceLabel(source, t) {
      switch (source) {
        case 'desktop-app':
          return t('authSourceDesktopApp');
        case 'device-flow':
          return t('authSourceDeviceFlow');
        case 'enterprise-domain':
          return t('authSourceEnterprise');
        case 'pat':
          return t('authSourcePat');
        case 'identity-switch':
          return t('authSourceIdentitySwitch');
        default:
          return null;
      }
    }

    function isCustomGateway(gateway, siteId) {
      if (typeof gateway !== 'string' || gateway.trim() === '') return false;
      const normalized = gateway.trim().replace(/\/+$/, '').toLowerCase();
      if (siteId === 'intl') {
        return (
          normalized !== 'https://gateway.qwenwork.ai' &&
          normalized !== 'https://qwenwork.ai' &&
          normalized !== 'https://www.qwenwork.ai'
        );
      }
      return (
        normalized !== 'https://gateway.qwenwork.cn' &&
        normalized !== 'https://qwenwork.cn' &&
        normalized !== 'https://www.qwenwork.cn'
      );
    }

    function safeExternalUrl(value) {
      if (typeof value !== 'string') return null;
      const trimmed = value.trim();
      if (trimmed.startsWith('https://') || trimmed.startsWith('http://')) return trimmed;
      return null;
    }

    const authPanelStyle = {
      display: 'flex',
      flexDirection: 'column',
      gap: 10,
      padding: '12px',
      borderRadius: 8,
      border: '1px solid var(--dsw-alias-border-l2)',
      background: 'var(--dsw-alias-bg-layer-2, rgba(0, 0, 0, 0.02))',
    };
    const authRowStyle = {
      display: 'flex',
      alignItems: 'center',
      gap: 8,
      flexWrap: 'wrap',
    };

    function LoginPanel(props) {
      const {
        t,
        siteId,
        desktopAppError,
        readOnly,
        authBusy,
        authError,
        loginState,
        enterpriseDomain,
        patInput,
        onEnterpriseDomainChange,
        onPatInputChange,
        onDesktopReuse,
        onBrowserLogin,
        onEnterpriseLogin,
        onCancelLogin,
        onPatLogin,
        onCopyUrl,
      } = props;
      const isPolling = loginState?.phase === 'polling';
      const isStarting = loginState?.phase === 'starting';
      const loginUrl = safeExternalUrl(loginState?.url);
      const disabled = readOnly === true || authBusy === true;
      const showDesktopWarn =
        siteId === 'cn' && typeof desktopAppError === 'string' && desktopAppError !== '';

      return react_jsx_runtime.jsxs('div', {
        style: authPanelStyle,
        'data-login-panel': siteId,
        children: [
          react_jsx_runtime.jsx('h3', { style: sectionTitleStyle, children: t('loginPanelHeading') }, 'heading'),
          showDesktopWarn
            ? react_jsx_runtime.jsx(
                'div',
                {
                  role: 'status',
                  'data-desktop-app-error': 'true',
                  style: errorBarStyle,
                  children: t('desktopAppErrorBanner', { message: redact(desktopAppError) }),
                },
                'desktop-err',
              )
            : null,
          authError
            ? react_jsx_runtime.jsx(
                'div',
                {
                  role: 'alert',
                  'data-auth-error': 'true',
                  style: errorBarStyle,
                  children: redact(authError),
                },
                'auth-err',
              )
            : null,
          loginState?.phase === 'error' && loginState?.error
            ? react_jsx_runtime.jsx(
                'div',
                {
                  role: 'alert',
                  'data-login-error': 'true',
                  style: errorBarStyle,
                  children: redact(loginState.error),
                },
                'login-err',
              )
            : null,
          react_jsx_runtime.jsxs(
            'div',
            {
              style: authRowStyle,
              children: [
                siteId === 'cn'
                  ? react_jsx_runtime.jsx(
                      'button',
                      {
                        type: 'button',
                        style: refreshButtonStyle,
                        'data-action': 'desktop-reuse',
                        disabled: disabled || isPolling || isStarting,
                        onClick: onDesktopReuse,
                        children: t('loginDesktopReuse'),
                      },
                      'desktop-reuse',
                    )
                  : null,
                react_jsx_runtime.jsx(
                  'button',
                  {
                    type: 'button',
                    style: refreshButtonStyle,
                    'data-action': 'browser-login',
                    disabled: disabled || isPolling || isStarting,
                    onClick: onBrowserLogin,
                    children: isStarting ? t('loginStarting') : t('loginBrowserStart'),
                  },
                  'browser-login',
                ),
                isPolling
                  ? react_jsx_runtime.jsx(
                      'button',
                      {
                        type: 'button',
                        style: modelActionStyle,
                        'data-action': 'cancel-login',
                        onClick: onCancelLogin,
                        children: t('loginCancel'),
                      },
                      'cancel-login',
                    )
                  : null,
              ],
            },
            'primary-actions',
          ),
          isPolling
            ? react_jsx_runtime.jsxs(
                'div',
                {
                  role: 'status',
                  'aria-live': 'polite',
                  'data-login-polling': 'true',
                  style: { display: 'flex', flexDirection: 'column', gap: 6, fontSize: 12, lineHeight: '18px' },
                  children: [
                    react_jsx_runtime.jsx('span', { children: t('loginPolling') }, 'status'),
                    loginUrl
                      ? react_jsx_runtime.jsxs(
                          'div',
                          {
                            style: authRowStyle,
                            children: [
                              react_jsx_runtime.jsx(
                                'a',
                                {
                                  href: loginUrl,
                                  target: '_blank',
                                  rel: 'noopener noreferrer',
                                  'data-login-url-link': 'true',
                                  style: { color: 'var(--dsw-alias-brand-primary, #1677ff)', wordBreak: 'break-all' },
                                  children: t('loginOpenLink'),
                                },
                                'link',
                              ),
                              react_jsx_runtime.jsx(
                                'button',
                                {
                                  type: 'button',
                                  style: modelActionStyle,
                                  'data-action': 'copy-login-url',
                                  onClick: () => onCopyUrl?.(loginUrl),
                                  children: t('loginCopyUrl'),
                                },
                                'copy',
                              ),
                            ],
                          },
                          'url-row',
                        )
                      : null,
                  ],
                },
                'polling',
              )
            : null,
          react_jsx_runtime.jsxs(
            'div',
            {
              style: { display: 'flex', flexDirection: 'column', gap: 6 },
              children: [
                react_jsx_runtime.jsx('label', { style: honestNoteStyle, children: t('loginEnterpriseLabel') }, 'lbl'),
                react_jsx_runtime.jsxs(
                  'div',
                  {
                    style: authRowStyle,
                    children: [
                      react_jsx_runtime.jsx(
                        'input',
                        {
                          type: 'url',
                          value: enterpriseDomain,
                          placeholder: t('loginEnterprisePlaceholder'),
                          'aria-label': t('loginEnterpriseLabel'),
                          'data-enterprise-domain-input': 'true',
                          disabled,
                          onChange: (event) => onEnterpriseDomainChange(event?.target?.value ?? ''),
                          style: searchInputStyle,
                        },
                        'domain-input',
                      ),
                      react_jsx_runtime.jsx(
                        'button',
                        {
                          type: 'button',
                          style: refreshButtonStyle,
                          'data-action': 'enterprise-login',
                          disabled: disabled || isPolling || isStarting || enterpriseDomain.trim() === '',
                          onClick: onEnterpriseLogin,
                          children: t('loginEnterpriseStart'),
                        },
                        'domain-btn',
                      ),
                    ],
                  },
                  'row',
                ),
              ],
            },
            'enterprise-section',
          ),
          react_jsx_runtime.jsxs(
            'div',
            {
              style: { display: 'flex', flexDirection: 'column', gap: 6 },
              children: [
                react_jsx_runtime.jsx('label', { style: honestNoteStyle, children: t('loginPatLabel') }, 'lbl'),
                react_jsx_runtime.jsxs(
                  'div',
                  {
                    style: authRowStyle,
                    children: [
                      react_jsx_runtime.jsx(
                        'input',
                        {
                          type: 'password',
                          autoComplete: 'off',
                          value: patInput,
                          placeholder: t('loginPatPlaceholder'),
                          'aria-label': t('loginPatLabel'),
                          'data-pat-input': 'true',
                          disabled,
                          onChange: (event) => onPatInputChange(event?.target?.value ?? ''),
                          style: searchInputStyle,
                        },
                        'pat-input',
                      ),
                      react_jsx_runtime.jsx(
                        'button',
                        {
                          type: 'button',
                          style: refreshButtonStyle,
                          'data-action': 'pat-login',
                          disabled: disabled || patInput.trim() === '',
                          onClick: onPatLogin,
                          children: t('loginPatSubmit'),
                        },
                        'pat-btn',
                      ),
                    ],
                  },
                  'row',
                ),
              ],
            },
            'pat-section',
          ),
        ],
      });
    }

    function SignedInAuthPanel(props) {
      const {
        t,
        siteId,
        state,
        readOnly,
        authBusy,
        authError,
        showAltLogin,
        confirmLogout,
        identities,
        identitiesLoaded,
        identitiesLoading,
        onToggleAltLogin,
        onStartLogout,
        onCancelLogout,
        onConfirmLogout,
        onLoadIdentities,
        onSwitchIdentity,
      } = props;
      const sourceText = authSourceLabel(state?.authSource, t);
      const customGateway = isCustomGateway(state?.gateway, siteId) ? redact(state.gateway) : null;
      const disabled = readOnly === true || authBusy === true;
      const list = Array.isArray(identities) ? identities : [];

      return react_jsx_runtime.jsxs('div', {
        style: authPanelStyle,
        'data-signed-in-auth-panel': siteId,
        children: [
          sourceText || customGateway
            ? react_jsx_runtime.jsxs(
                'div',
                {
                  style: authRowStyle,
                  children: [
                    sourceText
                      ? react_jsx_runtime.jsx(
                          'span',
                          {
                            style: badgeStyle,
                            'data-auth-source': state.authSource,
                            children: sourceText,
                          },
                          'source-badge',
                        )
                      : null,
                    customGateway
                      ? react_jsx_runtime.jsx(
                          'span',
                          {
                            style: badgeStyle,
                            'data-custom-gateway': 'true',
                            children: t('authCustomGatewayBadge', { gateway: customGateway }),
                          },
                          'gateway-badge',
                        )
                      : null,
                  ],
                },
                'badges',
              )
            : null,
          authError
            ? react_jsx_runtime.jsx(
                'div',
                {
                  role: 'alert',
                  'data-auth-error': 'true',
                  style: errorBarStyle,
                  children: redact(authError),
                },
                'auth-err',
              )
            : null,
          react_jsx_runtime.jsxs(
            'div',
            {
              style: authRowStyle,
              children: [
                react_jsx_runtime.jsx(
                  'button',
                  {
                    type: 'button',
                    style: modelActionStyle,
                    'data-action': 'toggle-alt-login',
                    disabled: readOnly === true,
                    onClick: onToggleAltLogin,
                    children: showAltLogin ? t('hideAltLogin') : t('switchLoginMethod'),
                  },
                  'alt-login',
                ),
                react_jsx_runtime.jsx(
                  'button',
                  {
                    type: 'button',
                    style: modelActionStyle,
                    'data-action': 'load-identities',
                    disabled: disabled || identitiesLoading === true,
                    onClick: onLoadIdentities,
                    children: identitiesLoading ? t('identitiesLoading') : t('loadIdentities'),
                  },
                  'identities',
                ),
                confirmLogout
                  ? react_jsx_runtime.jsxs(
                      react_jsx_runtime.Fragment,
                      {
                        children: [
                          react_jsx_runtime.jsx(
                            'button',
                            {
                              type: 'button',
                              style: modelActionStyle,
                              'data-action': 'logout-confirm',
                              disabled,
                              onClick: onConfirmLogout,
                              children: t('logoutConfirm'),
                            },
                            'confirm',
                          ),
                          react_jsx_runtime.jsx(
                            'button',
                            {
                              type: 'button',
                              style: modelActionStyle,
                              'data-action': 'logout-cancel',
                              disabled,
                              onClick: onCancelLogout,
                              children: t('logoutCancel'),
                            },
                            'cancel',
                          ),
                        ],
                      },
                      'logout-confirm-group',
                    )
                  : react_jsx_runtime.jsx(
                      'button',
                      {
                        type: 'button',
                        style: modelActionStyle,
                        'data-action': 'logout-start',
                        disabled,
                        onClick: onStartLogout,
                        children: t('logout'),
                      },
                      'logout-btn',
                    ),
              ],
            },
            'actions',
          ),
          identitiesLoaded
            ? react_jsx_runtime.jsx(
                'div',
                {
                  style: { display: 'flex', flexDirection: 'column', gap: 6 },
                  'data-identities-panel': 'true',
                  children:
                    list.length === 0
                      ? react_jsx_runtime.jsx('div', { style: honestNoteStyle, children: t('identitiesEmpty') })
                      : list.map((item, idx) => {
                          if (!item || typeof item !== 'object') return null;
                          const isBiz = item.target === 'biz';
                          const isCurrent = item.active === true || item.isCurrent === true;
                          const label =
                            item.name ||
                            item.organizationName ||
                            (isBiz ? item.teamId || t('identityEnterprise') : t('identityPersonal'));
                          const keyId = isBiz ? `biz-${item.teamId ?? idx}` : `c-${idx}`;
                          return react_jsx_runtime.jsxs(
                            'div',
                            {
                              style: rowStyle,
                              children: [
                                react_jsx_runtime.jsxs('span', {
                                  style: { display: 'inline-flex', alignItems: 'center', gap: 6 },
                                  children: [
                                    react_jsx_runtime.jsx('span', {
                                      style: badgeStyle,
                                      children: isBiz ? t('identityEnterprise') : t('identityPersonal'),
                                    }),
                                    react_jsx_runtime.jsx('span', { children: label }),
                                  ],
                                }),
                                isCurrent
                                  ? react_jsx_runtime.jsx('span', {
                                      style: badgeStyle,
                                      'data-identity-current': keyId,
                                      children: t('identityCurrent'),
                                    })
                                  : react_jsx_runtime.jsx('button', {
                                      type: 'button',
                                      style: modelActionStyle,
                                      'data-identity-switch': keyId,
                                      disabled,
                                      onClick: () => onSwitchIdentity(item),
                                      children: t('identitySwitch'),
                                    }),
                              ],
                            },
                            keyId,
                          );
                        }),
                },
                'identities-list',
              )
            : null,
        ],
      });
    }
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

    // ---- 额度三分支 --------------------------------------------------------
    //
    // 分支只由**状态负载**的字段决定（`lib/web-status.js` 产出），客户端不自己
    // 推导额度：
    //   · window    —— 上游给了真实 total → 现有进度窗（剩余 X% / 剩余 X / Y）
    //   · balance   —— total 为 null（Free 个人账号）→ 余额 + 池 + 下一批到期
    //   · exhausted —— exceeded === true 或余额 <= 0 → 已用 100% / 积分已用尽
    //
    // `used: 100` **只**在 exhausted 分支出现，且只出现在渲染层；数据层永远
    // 保持 `used: null`。池子里的数字全部来自负载，绝不写常量。
    const QUOTA_POOL_LABELS = {
      daily: 'creditPoolDaily',
      monthly: 'creditPoolMonthly',
      'long-term': 'creditPoolLongTerm',
    };

    /** 池子一行：「池子：每日 118.5 · 长期 2,000」；过滤零值桶，无有效池子返回空串。 */
    function poolSummaryText(pools, translate) {
      const t = typeof translate === 'function' ? translate : defaultTranslate;
      if (!Array.isArray(pools)) return '';
      const parts = [];
      for (const pool of pools) {
        if (pool === null || typeof pool !== 'object') continue;
        if (typeof pool.kind !== 'string' || pool.kind === '') continue;
        const remaining = finiteNumberOrUndefined(pool.remaining);
        if (remaining === undefined || remaining <= 0) continue;
        const labelKey = QUOTA_POOL_LABELS[pool.kind];
        const label = labelKey === undefined ? pool.kind : t(labelKey);
        parts.push(`${label} ${formatNumber(remaining)}`);
      }
      return parts.length === 0 ? '' : t('creditPools', { value: parts.join(' · ') });
    }

    /** 下一批到期一行；校验 Date.parse 后按本地日期格式化（非法日期回退原文）。 */
    function runsOutSummaryText(state, translate) {
      const t = typeof translate === 'function' ? translate : defaultTranslate;
      const at = state?.runsOutAt;
      const hasPools = Array.isArray(state?.pools) && state.pools.length > 0;
      if (typeof at === 'string' && at.trim() !== '') {
        const trimmed = at.trim();
        const parsedMs = Date.parse(trimmed);
        let dateText = at;
        if (Number.isFinite(parsedMs)) {
          if (/^\d{4}-\d{2}-\d{2}$/u.test(trimmed)) {
            dateText = trimmed;
          } else {
            const d = new Date(parsedMs);
            const yyyy = String(d.getFullYear());
            const mm = String(d.getMonth() + 1).padStart(2, '0');
            const dd = String(d.getDate()).padStart(2, '0');
            dateText = `${yyyy}-${mm}-${dd}`;
          }
        }
        const amount = finiteNumberOrUndefined(state?.runsOut);
        return t('nextBatchRunsOut', {
          date: dateText,
          value: amount === undefined ? t('unknownValue') : formatNumber(amount),
        });
      }
      // 有池子却不知道哪批先到期：说「未知」，不说「永不到期」
      return hasPools ? t('nextBatchUnknown') : '';
    }

    /**
     * 额度卡片视图（纯函数，可直接单测）。
     *
     * @param {any} state 状态负载（`web-status.js` 的 schema v2）
     * @param {(key: string, params?: object) => string} translate
     * @returns {{ branch: 'none'|'window'|'balance'|'exhausted', remain: number|undefined,
     *   size: number|undefined, baselineBased: boolean, usedPercent: number|undefined,
     *   poolText: string, runsOutText: string }}
     */
    function quotaCardView(state, translate) {
      const t = typeof translate === 'function' ? translate : defaultTranslate;
      const none = {
        branch: 'none', remain: undefined, size: undefined, baselineBased: false,
        usedPercent: undefined, poolText: '', runsOutText: '',
      };
      if (state === null || typeof state !== 'object') return none;
      const credits = Array.isArray(state.entitlements)
        ? state.entitlements.find((e) => e !== null && typeof e === 'object' && e.key === 'credits')
        : undefined;
      const remain =
        finiteNumberOrUndefined(state.remaining) ?? finiteNumberOrUndefined(credits?.remain);
      const exceeded = state.exceeded === true || (remain !== undefined && remain <= 0);
      if (remain === undefined && !exceeded) return none;

      // 真实总量只认上游给的 `size`（entitlements 里就是 total）；
      // 没有时退回观测峰值，并全程标记 baselineBased，避免写成「剩余 X%」。
      const hasRealTotal = finiteNumberOrUndefined(credits?.size) !== undefined && credits.size > 0;
      const baseline = finiteNumberOrUndefined(state.creditBaseline);
      const size = hasRealTotal ? credits.size : baseline !== undefined && baseline > 0 ? baseline : undefined;

      if (exceeded) {
        return { ...none, branch: 'exhausted', remain, size, baselineBased: !hasRealTotal, usedPercent: 100 };
      }
      const branch = hasRealTotal ? 'window' : 'balance';
      return {
        branch,
        remain,
        size,
        baselineBased: !hasRealTotal,
        usedPercent: undefined,
        poolText: branch === 'balance' ? poolSummaryText(state.pools, t) : '',
        runsOutText: branch === 'balance' ? runsOutSummaryText(state, t) : '',
      };
    }

    /** 一个模型条目：名称 + 倍率。 */
    function ModelRow(props) {
      const model = props.model;
      const t = props.t;
      // 同 QuotaBar：数据异常时返回 null，不让整张卡片白屏。
      if (model === null || typeof model !== 'object') return null;
      const preferred = model.isDefault === true;
      const badges = [];
      if (model.isRecommended === true) badges.push(t('badgeRecommended'));
      if (model.isNew === true) badges.push(t('badgeNew'));
      // 上游促销徽章原文（如「限时2折」）——不是插件算的折扣，照搬即可。
      if (typeof model.promotionLabel === 'string' && model.promotionLabel !== '') {
        badges.push(model.promotionLabel);
      }
      const modalityOrder = ['image', 'audio', 'video', 'pdf'];
      const modalityKeySet = new Set();
      if (Array.isArray(model.inputModalities)) {
        for (const item of model.inputModalities) {
          if (typeof item === 'string') {
            const norm = item.trim().toLowerCase();
            if (modalityOrder.includes(norm)) modalityKeySet.add(norm);
          }
        }
      } else {
        if (model.supportsImages === true) modalityKeySet.add('image');
        if (model.capabilities && typeof model.capabilities === 'object') {
          for (const key of modalityOrder) {
            if (model.capabilities[key] === true) modalityKeySet.add(key);
          }
        }
      }
      const modalityLabelMap = {
        image: t('modalityImage'),
        audio: t('modalityAudio'),
        video: t('modalityVideo'),
        pdf: t('modalityPdf'),
      };
      const modalityBadges = modalityOrder
        .filter((key) => modalityKeySet.has(key))
        .map((key) => ({ key, label: modalityLabelMap[key] }));
      // M6：倍率缺失就不渲染徽章，绝不补 x1.00（红线 4）。
      const rate = finiteNumberOrUndefined(model.rate);
      // host 没带 enabled 字段（旧 host / 状态接口降级）时按启用处理，
      // 不因此隐藏操作——宁可给可点的按钮，也不显示错的状态。
      const enabled = model.enabled !== false;

      return react_jsx_runtime.jsxs(
        'div',
        {
          style: {
            display: 'flex', flexDirection: 'column', gap: 2,
            ...(preferred ? preferredBarStyle : plainBarStyle),
            opacity: enabled ? 1 : 0.55,
          },
          'data-model-id': model.id,
          'data-preferred': preferred ? 'true' : undefined,
          children: [
            react_jsx_runtime.jsxs(
              'div',
              {
                style: modelRowStyle,
                children: [
                  react_jsx_runtime.jsxs('span', {
                    style: { display: 'inline-flex', alignItems: 'center', gap: 6, minWidth: 0 },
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
                      preferred
                        ? react_jsx_runtime.jsx('span', {
                            style: badgeStyle,
                            'data-badge': 'preferred',
                            children: t('badgePreferred'),
                          })
                        : null,
                    ],
                  }),
                  react_jsx_runtime.jsxs('span', {
                    style: { display: 'inline-flex', alignItems: 'baseline', gap: 10 },
                    children: [
                      rate === undefined
                        ? null
                        : react_jsx_runtime.jsx('span', {
                            style: { ...badgeStyle, fontVariantNumeric: 'tabular-nums' },
                            'data-rate-badge': 'true',
                            children: `${rate}x`,
                          }),
                      props.onToggle === undefined
                        ? null
                        : react_jsx_runtime.jsxs('button', {
                            type: 'button',
                            role: 'switch',
                            'aria-checked': enabled ? 'true' : 'false',
                            style: modelSwitchStyle(enabled, props.readOnly === true || props.busy === true),
                            'aria-label': `${enabled ? t('disable') : t('enable')} ${model.name}`,
                            disabled: props.readOnly === true || props.busy === true,
                            onClick: () => props.onToggle(model.id, !enabled),
                            children: [
                              react_jsx_runtime.jsx('span', {
                                'aria-hidden': 'true',
                                style: modelSwitchTrackStyle(enabled),
                                children: react_jsx_runtime.jsx('span', { style: modelSwitchThumbStyle }),
                              }),
                              react_jsx_runtime.jsx('span', {
                                children: enabled ? t('disable') : t('enable'),
                              }),
                            ],
                          }),
                      props.onToggle === undefined || !enabled
                        ? null
                        : react_jsx_runtime.jsx('button', {
                            type: 'button', style: modelActionStyle,
                            'aria-label': `${t('setDefault')} ${model.name}`,
                            disabled: props.readOnly === true || props.busy === true || preferred,
                            onClick: () => props.onSetDefault(model.id),
                            children: t('setDefault'),
                          }),
                    ],
                  }),
                ],
              },
              'row',
            ),
            badges.length === 0 && modalityBadges.length === 0
              ? null
              : react_jsx_runtime.jsx(
                  'div',
                  {
                    style: { display: 'flex', gap: 6, flexWrap: 'wrap' },
                    children: [
                      ...modalityBadges.map((item) =>
                        react_jsx_runtime.jsx(
                          'span',
                          {
                            'data-modality-badge': item.key,
                            style: {
                              padding: '1px 8px',
                              borderRadius: 999,
                              fontSize: 11,
                              lineHeight: '18px',
                              background: 'var(--dsw-alias-bg-layer-2, rgba(128, 128, 128, 0.12))',
                              color: 'var(--dsw-alias-label-secondary, inherit)',
                            },
                            children: item.label,
                          },
                          `modality:${item.key}`,
                        ),
                      ),
                      ...badges.map((label) =>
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
                    ],
                  },
                  'badges',
                ),
          ],
        },
        `model-${model.id}`,
      );
    }

    /** 状态点颜色：只做视觉辅助，文字始终同时给出（无障碍双通道）。 */
    function toneColor(tone) {
      if (tone === 'ok') return 'var(--dsw-alias-state-success-primary, #22a06b)';
      if (tone === 'warn') return 'var(--dsw-alias-state-warning-primary, #b7791f)';
      if (tone === 'error') return 'var(--dsw-alias-state-error-primary, #d92d20)';
      return 'var(--dsw-alias-label-dimmed, #9aa0a6)';
    }

    /**
     * 健康驾驶舱（§4.3）：四格固定顺序 —— 登录态 / 凭证通道 / 网关 / 会话表现。
     * 规则：缺失一律 `—`；不设「健康分」；不把 null 补成 0。
     */
    function HealthCockpit(props) {
      const { t, status } = props;
      const health = status.health;
      const objectOf = (value) => (value !== null && typeof value === 'object' ? value : {});
      const auth = objectOf(health.auth), dpapi = objectOf(health.dpapi), gateway = objectOf(health.gateway);
      const chat = objectOf(health.chat), catalog = objectOf(health.catalog);
      const noteOf = (parts) => parts.filter(Boolean).join(' · ');
      const dot = (tone) => ({
        flex: '0 0 auto', width: 8, height: 8, borderRadius: '50%', background: toneColor(tone),
      });
      const cell = (key, Glyph, title, tone, value, note) =>
        react_jsx_runtime.jsxs('div', { style: cockpitCellStyle, children: [
          react_jsx_runtime.jsxs('div', { style: cockpitTitleStyle,
            children: [react_jsx_runtime.jsx(Glyph, { size: 14 }), react_jsx_runtime.jsx('span', { children: title })] }),
          react_jsx_runtime.jsxs('div', { style: { display: 'flex', alignItems: 'center', gap: 6, minWidth: 0 },
            children: [react_jsx_runtime.jsx('span', { style: dot(tone) }),
              react_jsx_runtime.jsx('span', { style: cockpitValueStyle, children: value })] }),
          note ? react_jsx_runtime.jsx('div', { style: cockpitNoteStyle, children: note }) : null,
        ] }, key);

      const authed = auth.state === 'ok' || auth.state === 'degraded';
      const remainingMs = finiteNumberOrUndefined(auth.remainingMs);
      const days = remainingMs === undefined ? undefined : Math.floor(remainingMs / 86400000);
      const authNote = authed
        ? noteOf([status.nickname, maskAccount(status.account), days > 0 ? t('remainingDays', { days }) : null])
        : t('authMissingGuide');

      const dpapiPowerShell = dpapi.mode === 'powershell';
      const dpapiValue = dpapiPowerShell
        ? t('dpapiPowerShell')
        : dpapi.mode === 'koffi' || dpapi.state === 'ok'
          ? t('dpapiNative')
          : t('dpapiUnavailable');
      const lastDecrypt = durationText(dpapi.lastDecryptMs, t);
      const dpapiNote = noteOf([dpapiPowerShell ? t('dpapiSlowHint') : null,
        lastDecrypt && t('dpapiLastDecrypt', { value: lastDecrypt })]);

      const gatewayTone = gateway.state === 'ok' ? 'ok' : gateway.state === 'degraded' ? 'warn' : 'dim';
      const gatewayValue =
        gateway.state === 'ok'
          ? t('gatewayReachable')
          : gateway.state === 'degraded'
            ? t('gatewayQuotaUnavailable')
            : t('gatewayUnknown');
      const latency = durationText(gateway.latencyMs, t);
      const gatewayChecked = formatClock(gateway.lastCheckedAt);
      const gatewayNote = noteOf([
        typeof gateway.host === 'string' && gateway.host !== '' ? redact(gateway.host) : null,
        latency && t('latencyValue', { value: latency }),
        gatewayChecked && t('gatewayLastChecked', { time: gatewayChecked }),
      ]);

      const successRate = finiteNumberOrUndefined(chat.successRate);
      const chatTone = successRate === undefined ? 'dim' : successRate < 0.9 ? 'warn' : 'ok';
      const chatValue = ttftText(chat, t);
      const chatCount = finiteNumberOrUndefined(chat.count);
      const chatNote =
        successRate !== undefined
          ? noteOf([t('successRateShort', { percent: formatPercent(Math.max(0, Math.min(1, successRate)) * 100) }),
              chatCount !== undefined && t('sampleCount', { count: chatCount })])
          : t('noRequestData');

      const catalogStale = catalog.stale === true;
      const catalogTime = formatClock(catalog.fetchedAt);
      const catalogNext = formatCountdownText(catalog.nextRefreshInMs, t);
      const catalogParts = [catalogStale ? (catalogTime ? t('catalogLastSuccess', { time: catalogTime }) : t('catalogStale')) : null,
        catalogNext && t('catalogNextCheck', { when: catalogNext })].filter(Boolean);

      const runtime = objectOf(status.runtime);
      const runtimeBits = [runtime.pluginVersion, runtime.platform, runtime.node].filter((value) => typeof value === 'string' && value !== '');
      const runtimeLine =
        typeof status.runtime === 'object' && status.runtime !== null
          ? react_jsx_runtime.jsxs('div', {
              style: { display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' },
              children: [
                react_jsx_runtime.jsx('span', { style: cockpitNoteStyle, children: t('runtimeHeading') }),
                react_jsx_runtime.jsx('span', {
                  style: badgeStyle,
                  'data-install': typeof runtime.install === 'string' ? runtime.install : undefined,
                  children: installLabel(runtime, t),
                }),
                runtimeBits.length === 0 ? null : react_jsx_runtime.jsx('span', {
                  style: cockpitNoteStyle, children: runtimeBits.join(' · '),
                }),
              ],
            })
          : null;

      return react_jsx_runtime.jsxs('div', {
        style: sectionStyle,
        children: [
          react_jsx_runtime.jsx('h3', { style: sectionTitleStyle, children: t('cockpitHeading') }),
          react_jsx_runtime.jsxs('div', {
            style: cockpitGridStyle,
            children: [
              cell('auth', HealthAuthIcon, t('cockpitAuth'), authed ? 'ok' : 'warn',
                authed ? t('signedIn') : t('signedOut'), authNote),
              cell('dpapi', HealthKeyIcon, t('cockpitDpapi'), dpapiPowerShell ? 'warn' : dpapi.mode === 'koffi' || dpapi.state === 'ok' ? 'ok' : 'dim',
                dpapiValue, dpapiNote),
              cell('gateway', HealthGatewayIcon, t('cockpitGateway'), gatewayTone, gatewayValue, gatewayNote),
              cell('chat', HealthChatIcon, t('cockpitChat'), chatTone, chatValue, chatNote),
            ],
          }),
          catalogParts.length === 0
            ? null
            : react_jsx_runtime.jsx('div', {
                style: cockpitNoteStyle, 'data-catalog-health': 'true',
                children: catalogParts.join(' · '),
              }),
          runtimeLine,
        ],
      });
    }

    /**
     * 冷启动骨架屏：只在「没有任何快照」的首屏出现（§4.6）。
     * 固定高度保证后续内容插入不产生 CLS；整块 aria-hidden，由卡的
     * aria-live 区域播报 loading，避免读屏逐块念灰条。
     */
    function StatusSkeleton(props) {
      const t = props.t;
      const bar = (height, key) =>
        react_jsx_runtime.jsx(
          'div',
          {
            'aria-hidden': 'true',
            className: 'dsm-qwenwork-skeleton',
            style: {
              height,
              borderRadius: 6,
              background: 'var(--dsw-alias-bg-l2, rgba(127,127,127,.16))',
            },
          },
          key,
        );
      return react_jsx_runtime.jsxs(
        'div',
        {
          'data-skeleton': 'true',
          style: { display: 'flex', flexDirection: 'column', gap: 10 },
          children: [
            react_jsx_runtime.jsx('span', { style: visuallyHiddenStyle, children: t('skeletonHint') }, 'hint'),
            bar(14, 'title'),
            bar(44, 'cockpit'),
            bar(64, 'quota'),
            bar(18, 'models'),
          ],
        },
      );
    }

    /** 硬错误面板：无快照时唯一内容，错误文本统一脱敏（红线 3），内联重试按钮。 */
    function StatusErrorPanel(props) {
      const state = props.state;
      const t = props.t;
      const err = state !== null && typeof state === 'object' ? state.error : undefined;
      const viewError = typeof props.viewError === 'string' ? props.viewError : undefined;
      const text =
        [err?.message ?? viewError, err?.recovery].filter(Boolean).map(redact).join('\n') ||
        t('phaseError');
      return react_jsx_runtime.jsxs(
        'div',
        {
          role: 'alert',
          'aria-live': 'assertive',
          'data-error-bar': 'error',
          style: errorBarStyle,
          children: [
            react_jsx_runtime.jsx('div', { children: text }, 'message'),
            react_jsx_runtime.jsxs(
              'div',
              {
                style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10, marginTop: 4 },
                children: [
                  react_jsx_runtime.jsx('span', {
                    style: { color: 'var(--dsw-alias-label-tertiary)' },
                    children: t('retryHint'),
                  }),
                  typeof props.onRetry === 'function'
                    ? react_jsx_runtime.jsx('button', {
                        type: 'button',
                        style: modelActionStyle,
                        'aria-label': t('retry'),
                        disabled: props.readOnly === true || props.busy === true,
                        onClick: props.onRetry,
                        children: t('retry'),
                      })
                    : null,
                ],
              },
              'hint',
            ),
          ],
        },
      );
    }

    /** 把 host 返回的状态文档渲染成卡片的展开区（WorkBuddy 风格）。 */
    function StatusBody(props) {
      const state = props.state;
      const t = props.t;

      // 模型搜索/过滤状态必须无条件、稳定顺序地声明（hooks 规则）。
      const initialQuery = typeof props.initialModelQuery === 'string' ? props.initialModelQuery : '';
      const [query, setQuery] = react.useState(initialQuery);
      const [appliedQuery, setAppliedQuery] = react.useState(initialQuery);
      const [modelFilter, setModelFilter] = react.useState(
        typeof props.initialModelFilter === 'string' ? props.initialModelFilter : 'all',
      );
      react.useEffect(() => {
        const timer = setTimeout(() => setAppliedQuery(query), 300);
        return () => clearTimeout(timer);
      }, [query]);

      if (state === null) {
        return react_jsx_runtime.jsx('div', { style: errorStyle, children: t('loading') });
      }
      const v2 = hasContractV2(state);
      // 契约 v2 优先：即使账号缓存读取失败（error），也要先给出驾驶舱与引导，
      // 而不是整块只剩一句错误。老后端保持原有错误视图。
      if (state.error !== undefined && state.status !== 'signed-in' && !v2) {
        const err = state.error;
        // 出口统一脱敏：错误文本可能原样携带上游返回的 header / URL（红线 3）。
        const text = [err.message, err.recovery].filter(Boolean).map(redact).join('\n');
        return react_jsx_runtime.jsx('div', { style: errorStyle, children: text });
      }

      const sections = [];

      // ---- 健康驾驶舱（契约 v2）----
      if (v2) {
        sections.push(react_jsx_runtime.jsx(HealthCockpit, { status: state, t }, 'section-cockpit'));
        if (state.error !== undefined && state.status !== 'signed-in') {
          const err = state.error;
          const text = [err.message, err.recovery].filter(Boolean).map(redact).join('\n');
          if (text !== '') {
            sections.push(
              react_jsx_runtime.jsx('div', { style: errorStyle, children: text }, 'section-error'),
            );
          }
        }
      }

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
      if (state.status === 'signed-in') {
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
      }
      // 账号区**只保留一行**「已登录：<名字>」。
      //
      // 移除的三行（用户明确要求精简）：
      //   · 登录标识（用户名）—— 与上一行信息重叠
      //   · 套餐（Free）—— 卡片副标题已有
      //   · 下次到期 —— Free 套餐该字段为 null，从不显示
      if (accountRows.length > 0) {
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
      }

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
      //
      // 三分支：window / balance / exhausted 的判定全在
      // `quotaCardView` 里，这里只负责把视图画出来。
      const quotaView = quotaCardView(state, t);

      if (quotaView.branch === 'exhausted') {
        // 用尽：只有这个分支允许出现 used:100（数据层永远是 null）
        quotaChildren.push(
          react_jsx_runtime.jsxs(
            'div',
            {
              style: quotaLabelStyle,
              children: [
                react_jsx_runtime.jsx('span', { children: t('credits') }),
                react_jsx_runtime.jsx('span', {
                  style: { fontVariantNumeric: 'tabular-nums' },
                  children: t('usedPercent', { percent: formatPercent(quotaView.usedPercent) }),
                }),
              ],
            },
            'label',
          ),
        );
        quotaChildren.push(
          react_jsx_runtime.jsx(
            'div',
            {
              style: { fontSize: 13, lineHeight: '20px', color: 'var(--dsw-alias-label-secondary)' },
              children: t('creditsExhausted'),
            },
            'exhausted',
          ),
        );
      } else if (quotaView.branch !== 'none') {
        quotaChildren.push(
          react_jsx_runtime.jsx(
            QuotaBar,
            {
              item: {
                key: 'credits',
                label: t('credits'),
                remain: quotaView.remain,
                ...(quotaView.size === undefined ? {} : { size: quotaView.size }),
                // 标记分母来源：真实总量 or 参考基准（文案与精确值行随之变化）
                ...(quotaView.baselineBased ? { baselineBased: true } : {}),
                unit: 'credits',
              },
              t,
              id: 'credits-0',
            },
            'credits-0',
          ),
        );
        // balance 分支的旁路线：池子 + 下一批到期（数字全来自负载）
        if (quotaView.poolText !== '') {
          quotaChildren.push(
            react_jsx_runtime.jsx(
              'div',
              {
                style: { fontSize: 13, lineHeight: '20px', color: 'var(--dsw-alias-label-secondary)' },
                children: quotaView.poolText,
              },
              'pools',
            ),
          );
        }
        if (quotaView.runsOutText !== '') {
          quotaChildren.push(
            react_jsx_runtime.jsx(
              'div',
              {
                style: { fontSize: 13, lineHeight: '20px', color: 'var(--dsw-alias-label-secondary)' },
                children: quotaView.runsOutText,
              },
              'runsOut',
            ),
          );
        }
      }

      if (quotaChildren.length > 0) {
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

      // ---- 自动续跑守卫开关 ----
      // 与会话表现同一分区内的一行开关：服务端没透出 stallGuard（旧后端 /
      // 宿主配置接管）就不渲染。宿主配置接管时（source==='config'）按钮
      // 禁用并标注来源，避免「点了没反应」的观感。
      const stallGuardInfo = v2 ? state.stallGuard : state.health?.stallGuard;
      if (stallGuardInfo !== null && stallGuardInfo !== undefined && typeof stallGuardInfo === 'object') {
        const guardEnabled = stallGuardInfo.enabled === true;
        const guardManagedByHost = stallGuardInfo.source === 'config';
        sections.push(
          react_jsx_runtime.jsxs(
            'div',
            {
              style: rowStyle,
              children: [
                react_jsx_runtime.jsx('span', { style: labelStyle, children: t('guardToggle') }),
                react_jsx_runtime.jsx(
                  'button',
                  {
                    type: 'button',
                    'aria-pressed': guardEnabled ? 'true' : 'false',
                    'aria-label': t('guardToggle'),
                    disabled:
                      props.readOnly === true ||
                      props.busy === true ||
                      guardManagedByHost ||
                      typeof props.onStallGuard !== 'function',
                    title: guardManagedByHost ? t('guardManagedByHost') : undefined,
                    onClick: () => props.onStallGuard(!guardEnabled),
                    children: guardEnabled ? t('guardToggleOn') : t('guardToggleOff'),
                  },
                  'stall-guard-toggle',
                ),
              ],
            },
            'section-stall-guard',
          ),
        );
      }

      // ---- 模型 ----
      const allModels = Array.isArray(state.models)
        ? state.models.filter((model) => model !== null && typeof model === 'object')
        : [];
      const catalogInfo = state.catalog ?? (v2 ? state.health.catalog : undefined);
      const catalogFallbackEmpty =
        allModels.length === 0 && catalogInfo !== null && typeof catalogInfo === 'object' && catalogInfo.source === 'fallback';
      if (allModels.length > 0 || catalogFallbackEmpty) {
        const visibleModels = filterModels(allModels, { q: appliedQuery, filter: modelFilter });
        const segments = [
          ['all', t('filterAll')], ['enabled', t('filterEnabled')],
          ['disabled', t('filterDisabled')], ['recommended', t('filterRecommended')],
        ];
        const batchButton = (mode, label) =>
          react_jsx_runtime.jsx('button', {
            type: 'button', style: modelActionStyle, 'aria-label': label,
            disabled: props.readOnly === true || props.busy === true || typeof props.onBatch !== 'function',
            onClick: () => props.onBatch(mode), children: label,
          }, `batch-${mode}`);
        sections.push(
          react_jsx_runtime.jsxs('div', {
            style: sectionStyle,
            children: [
              react_jsx_runtime.jsx('h3', { style: sectionTitleStyle, children: t('models') }, 'title'),
              react_jsx_runtime.jsx(CatalogSource, { catalog: catalogInfo, t }, 'catalog-source'),
              react_jsx_runtime.jsx('div', {
                style: honestNoteStyle, 'data-preferred-note': 'true', children: t('preferredNote'),
              }, 'preferred-note'),
              react_jsx_runtime.jsxs('div', {
                style: modelToolbarStyle,
                children: [
                  react_jsx_runtime.jsx('input', {
                    type: 'search', value: query, placeholder: t('searchModels'), 'aria-label': t('searchModels'),
                    onChange: (event) => setQuery(event.target.value), style: searchInputStyle,
                  }),
                  ...segments.map(([value, label]) => react_jsx_runtime.jsx('button', {
                    type: 'button', style: segmentButtonStyle(modelFilter === value),
                    'aria-pressed': modelFilter === value ? 'true' : 'false',
                    onClick: () => setModelFilter(value), children: label,
                  }, `segment-${value}`)),
                ],
              }, 'toolbar'),
              typeof props.onBatch === 'function'
                ? react_jsx_runtime.jsxs('div', {
                    style: { display: 'flex', gap: 6, flexWrap: 'wrap' },
                    children: [
                      batchButton('enable', t('enableAll')),
                      batchButton('disable', t('disableAll')),
                      batchButton('restore', t('restoreRecommended')),
                    ],
                  }, 'batch')
                : null,
              visibleModels.length === 0
                ? react_jsx_runtime.jsx('div', {
                    style: honestNoteStyle,
                    children: catalogFallbackEmpty ? t('catalogFallbackEmpty') : t('noMatchingModels'),
                  })
                : null,
              // `model.id` 在构造 key 时被读取，null 项会在此抛异常 → 已先过滤。
              ...visibleModels.map((model, index) => react_jsx_runtime.jsx(ModelRow, {
                model, t, busy: props.busy, readOnly: props.readOnly,
                onToggle: props.onToggle, onSetDefault: props.onSetDefault,
              }, `model-${typeof model.id === 'string' && model.id !== '' ? model.id : index}`)),
            ],
          }, 'section-models'),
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
      } else if (catalog.source === 'fallback') {
        text = t('catalogFallback');
      } else {
        // 来源未知时不猜「实时」也不谎称兜底。
        return null;
      }
      const clock = formatClock(catalog.fetchedAt);
      if (clock !== null) {
        text = `${text} · ${t('catalogUpdatedAt', { time: clock })}`;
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

    /** SSR 与轻量 React 桩共用的安全 Ref（避免未提供 useRef 或无保护 useLayoutEffect）。 */
    function useSafeRef(initialValue) {
      if (typeof react.useRef === 'function') {
        return react.useRef(initialValue);
      }
      return react.useState(() => ({ current: initialValue }))[0];
    }

    /**
     * 组件级防竞态中止控制器：组件卸载时自动 abort 所有在途异步动作，
     * 防止卸载后触发 setState 或闪现虚假错误条（SSR 安全）。
     */
    function useAbortableActions() {
      const controllersRef = useSafeRef(null);
      if (controllersRef.current === null) controllersRef.current = new Set();
      const mountedRef = useSafeRef(true);

      react.useEffect(() => {
        mountedRef.current = true;
        const controllers = controllersRef.current;
        return () => {
          mountedRef.current = false;
          for (const controller of controllers) {
            try {
              controller.abort();
            } catch {}
          }
          controllers.clear();
        };
      }, [controllersRef, mountedRef]);

      function start() {
        const controller = typeof AbortController === 'function' ? new AbortController() : null;
        if (controller !== null) controllersRef.current.add(controller);
        return {
          signal: controller === null ? undefined : controller.signal,
          isMounted: () => mountedRef.current,
          finish() {
            if (controller !== null) controllersRef.current.delete(controller);
          },
          abort() {
            if (controller === null) return;
            controllersRef.current.delete(controller);
            try {
              controller.abort();
            } catch {}
          },
        };
      }

      return { start, isMounted: () => mountedRef.current };
    }

    /** 千问办公状态卡片。 */
    function QwenWorkPluginCard(props) {
      const t = props.t;
      // surface='settings'：宿主提供页面外壳，卡片不再自带折叠按钮，且始终展开。
      const embedded = props.surface === 'settings';
      const readOnly =
        props.readOnly === true ||
        (props?.form?.state !== null && props?.form?.state !== undefined && props.form.state.writable === false);
      const initialSiteId = props.initialSiteId === 'intl' ? 'intl' : 'cn';
      const [activeSiteId, setActiveSiteId] = react.useState(initialSiteId);
      const activeSiteIdRef = useSafeRef(initialSiteId);
      activeSiteIdRef.current = activeSiteId;
      const activeStore = statusStoreForSite(activeSiteId);
      const [open, setOpen] = react.useState(embedded || props.initialOpen === true);
      // `initialState` 仅供离屏渲染检查（tools/client-render-check.mjs）注入用；
      // DSH 运行时不会传该属性，此时读 statusStore 的最后快照（首屏不闪加载态）。
      const [view, setView] = react.useState(() => statusStoreForSite(initialSiteId).getState());
      const [busy, setBusy] = react.useState(false);
      const [savingModelsBySite, setSavingModelsBySite] = react.useState(() => ({ cn: false, intl: false }));
      const [refreshing, setRefreshing] = react.useState(false);
      const refreshingRef = useSafeRef(false);
      const refreshSeqRef = useSafeRef(0);
      // 多源登录 / 退出 / 多身份状态（authBusy / authError 按站点隔离）
      const [authBusyBySite, setAuthBusyBySite] = react.useState(() => ({ cn: false, intl: false }));
      const [authErrorBySite, setAuthErrorBySite] = react.useState(() => ({ cn: null, intl: null }));
      const authBusy = authBusyBySite[activeSiteId] === true;
      const authError = authErrorBySite[activeSiteId] ?? null;
      const siteSwitchSeqRef = useSafeRef(0);
      const authOpSeqRef = useSafeRef(null);
      if (authOpSeqRef.current === null) authOpSeqRef.current = { cn: 0, intl: 0 };
      function setSiteAuthBusy(siteId, value) {
        setAuthBusyBySite((prev) => (prev[siteId] === value ? prev : { ...prev, [siteId]: value }));
      }
      function setSiteAuthError(siteId, value) {
        setAuthErrorBySite((prev) => (prev[siteId] === value ? prev : { ...prev, [siteId]: value }));
      }
      function isCurrentSiteView(targetSiteId, mySiteSeq) {
        return (
          abortable.isMounted() &&
          activeSiteIdRef.current === targetSiteId &&
          siteSwitchSeqRef.current === mySiteSeq
        );
      }
      const [showAltLogin, setShowAltLogin] = react.useState(props.initialShowLoginPanel === true);
      const [confirmLogout, setConfirmLogout] = react.useState(false);
      const [enterpriseDomain, setEnterpriseDomain] = react.useState('');
      const [patInput, setPatInput] = react.useState('');
      const [loginState, setLoginState] = react.useState({ phase: 'idle', url: null, error: null });
      const [identities, setIdentities] = react.useState(
        Array.isArray(props.initialIdentities) ? props.initialIdentities : [],
      );
      const [identitiesLoaded, setIdentitiesLoaded] = react.useState(Array.isArray(props.initialIdentities));
      const [identitiesLoading, setIdentitiesLoading] = react.useState(false);
      const loginTimerRef = useSafeRef(null);
      const loginAbortRef = useSafeRef(null);
      const loginSeqRef = useSafeRef(0);
      // 按站点隔离的乐观模型开关覆盖层 + 串行合并队列状态
      const [modelOverridesBySite, setModelOverridesBySite] = react.useState(() => ({
        cn: new Map(),
        intl: new Map(),
      }));
      const siteQueuesRef = useSafeRef(null);
      if (siteQueuesRef.current === null) {
        siteQueuesRef.current = {
          cn: { overrides: new Map(), flushing: false, latestState: null },
          intl: { overrides: new Map(), flushing: false, latestState: null },
        };
      }
      const abortable = useAbortableActions();
      // 偏好写回失败的一次性提示（按站点隔离）；initialSaveError 只用于离线渲染检查。
      const [saveErrorBySite, setSaveErrorBySite] = react.useState(() => ({
        cn: initialSiteId === 'cn' && typeof props.initialSaveError === 'string' ? props.initialSaveError : null,
        intl: initialSiteId === 'intl' && typeof props.initialSaveError === 'string' ? props.initialSaveError : null,
      }));
      function setSiteSaveError(siteId, message) {
        setSaveErrorBySite((prev) => (prev[siteId] === message ? prev : { ...prev, [siteId]: message }));
      }
      function setSiteSavingModels(siteId, nextSaving) {
        setSavingModelsBySite((prev) => (prev[siteId] === nextSaving ? prev : { ...prev, [siteId]: nextSaving }));
      }
      function setSiteModelOverrides(siteId, nextMap) {
        setModelOverridesBySite((prev) => ({ ...prev, [siteId]: nextMap }));
      }
      const saveError = saveErrorBySite[activeSiteId] ?? null;
      const modelOverrides = modelOverridesBySite[activeSiteId];
      // 错误条去抖：硬错误立即显示；有快照的降级连续 30s 才显示。
      // initialErrorBar 同样只服务于渲染检查。
      const [errorBarVisible, setErrorBarVisible] = react.useState(props.initialErrorBar === true);
      // 「复制诊断快照」的兜底展示：剪贴板不可用时直接把脱敏 JSON 放在卡片里。
      const [diagText, setDiagText] = react.useState(null);
      const initialFallback = activeSiteId === initialSiteId ? props.initialState : undefined;
      const rawState = stateOf(view, initialFallback);
      siteQueuesRef.current[activeSiteId].latestState = rawState;
      const state = react.useMemo(() => {
        if (rawState === null || typeof rawState !== 'object' || !Array.isArray(rawState.models)) {
          return rawState;
        }
        if (modelOverrides.size === 0) return rawState;
        let changed = false;
        const nextModels = rawState.models.map((model) => {
          if (model === null || typeof model !== 'object' || typeof model.id !== 'string') return model;
          if (!modelOverrides.has(model.id)) return model;
          const overrideEnabled = modelOverrides.get(model.id);
          if ((model.enabled !== false) === overrideEnabled) return model;
          changed = true;
          return { ...model, enabled: overrideEnabled };
        });
        return changed ? { ...rawState, models: nextModels } : rawState;
      }, [rawState, modelOverrides]);
      const phase = phaseOf(view, state, {
        saving: busy || savingModelsBySite[activeSiteId] === true || props.initialSaving === true,
        refreshing: refreshing || props.initialRefreshing === true,
        hasSnapshot: initialFallback !== undefined,
      });
      const announcing = phase === 'loading' || phase === 'refreshing' || phase === 'saving';

      function cancelBackendLogin(siteId) {
        try {
          if (typeof fetch !== 'function') return;
          void fetch(withSite(QWENWORK_LOGIN_STATUS_PATH, siteId), {
            method: 'DELETE',
            headers: { accept: 'application/json' },
            credentials: 'same-origin',
          }).catch(() => {});
        } catch {}
      }

      function abortActiveLogin() {
        loginSeqRef.current += 1;
        if (loginTimerRef.current !== null) {
          clearTimeout(loginTimerRef.current);
          loginTimerRef.current = null;
        }
        if (loginAbortRef.current !== null) {
          try {
            loginAbortRef.current.abort();
          } catch {}
          loginAbortRef.current = null;
        }
      }

      react.useEffect(() => () => {
        abortActiveLogin();
      }, []);

      function switchSite(nextSiteId) {
        if (nextSiteId !== 'cn' && nextSiteId !== 'intl') return;
        if (nextSiteId === activeSiteId) return;
        if (loginState.phase === 'starting' || loginState.phase === 'polling') {
          cancelBackendLogin(activeSiteId);
        }
        abortActiveLogin();
        siteSwitchSeqRef.current += 1;
        refreshSeqRef.current += 1;
        refreshingRef.current = false;
        setRefreshing(false);
        setShowAltLogin(false);
        setConfirmLogout(false);
        setEnterpriseDomain('');
        setPatInput('');
        setLoginState({ phase: 'idle', url: null, error: null });
        setIdentities([]);
        setIdentitiesLoaded(false);
        setIdentitiesLoading(false);
        setDiagText(null);
        // 不清空原站点的模型保存队列与在途 authBusy / authError 状态。
        activeSiteIdRef.current = nextSiteId;
        setActiveSiteId(nextSiteId);
        setView(statusStoreForSite(nextSiteId).getState());
      }

      async function handleDesktopReuse() {
        const targetSiteId = activeSiteId;
        if (readOnly || targetSiteId !== 'cn') return;
        const targetStore = statusStoreForSite(targetSiteId);
        const mySiteSeq = siteSwitchSeqRef.current;
        const myAuthSeq = (authOpSeqRef.current[targetSiteId] += 1);
        abortActiveLogin();
        if (isCurrentSiteView(targetSiteId, mySiteSeq)) {
          setLoginState({ phase: 'idle', url: null, error: null });
        }
        setSiteAuthBusy(targetSiteId, true);
        setSiteAuthError(targetSiteId, null);
        const action = abortable.start();
        try {
          await postAuthJson(QWENWORK_LOGIN_DESKTOP_REUSE_PATH, {}, { siteId: targetSiteId, signal: action.signal });
          if (!abortable.isMounted()) return;
          if (isCurrentSiteView(targetSiteId, mySiteSeq)) setShowAltLogin(false);
          void targetStore.refresh({ forced: true });
        } catch (error) {
          if (!abortable.isMounted() || isAbortError(error, action.signal)) return;
          if (error !== null && typeof error === 'object' && error.code === 'NOT_PERSISTED' && error.applied === true) {
            if (isCurrentSiteView(targetSiteId, mySiteSeq)) setShowAltLogin(false);
            void targetStore.refresh({ forced: true });
          }
          setSiteAuthError(targetSiteId, redact(error instanceof Error ? error.message : String(error)));
        } finally {
          action.finish();
          if (abortable.isMounted() && authOpSeqRef.current[targetSiteId] === myAuthSeq) {
            setSiteAuthBusy(targetSiteId, false);
          }
        }
      }

      async function startBrowserLogin(gatewayOrigin) {
        if (readOnly) return;
        const targetSiteId = activeSiteId;
        const targetStore = statusStoreForSite(targetSiteId);
        const mySiteSeq = siteSwitchSeqRef.current;
        abortActiveLogin();
        const seq = loginSeqRef.current;
        const controller = typeof AbortController === 'function' ? new AbortController() : null;
        loginAbortRef.current = controller;
        setSiteAuthError(targetSiteId, null);
        setLoginState({ phase: 'starting', url: null, error: null });
        const payload =
          typeof gatewayOrigin === 'string' && gatewayOrigin.trim() !== ''
            ? { gatewayOrigin: gatewayOrigin.trim() }
            : {};
        try {
          const started = await postAuthJson(QWENWORK_LOGIN_START_PATH, payload, {
            siteId: targetSiteId,
            signal: controller?.signal,
          });
          if (!isCurrentSiteView(targetSiteId, mySiteSeq) || loginSeqRef.current !== seq) return;
          const loginUrl = safeExternalUrl(started?.url);
          if (loginUrl) {
            try {
              if (typeof window !== 'undefined' && typeof window.open === 'function') {
                window.open(loginUrl, '_blank', 'noopener,noreferrer');
              }
            } catch {}
          }
          setLoginState({ phase: 'polling', url: loginUrl ?? started?.url ?? null, error: null });
          const startedAt = Date.now();
          const pollOnce = async () => {
            if (!isCurrentSiteView(targetSiteId, mySiteSeq) || loginSeqRef.current !== seq) return;
            try {
              const status = await getAuthJson(QWENWORK_LOGIN_STATUS_PATH, {
                siteId: targetSiteId,
                signal: controller?.signal,
              });
              if (!isCurrentSiteView(targetSiteId, mySiteSeq) || loginSeqRef.current !== seq) return;
              const p = status?.phase;
              if (p === 'succeeded' || p === 'ready') {
                abortActiveLogin();
                setLoginState({ phase: 'idle', url: null, error: null });
                setShowAltLogin(false);
                void targetStore.refresh({ forced: true });
                return;
              }
              if (p === 'idle' || p === 'cancelled') {
                abortActiveLogin();
                setLoginState({ phase: 'idle', url: null, error: null });
                return;
              }
              if (p === 'error' || p === 'failed') {
                abortActiveLogin();
                setLoginState({
                  phase: 'error',
                  url: null,
                  error: redact(typeof status?.error === 'string' ? status.error : t('loginFailed')),
                });
                return;
              }
            } catch (error) {
              if (
                !isCurrentSiteView(targetSiteId, mySiteSeq) ||
                loginSeqRef.current !== seq ||
                isAbortError(error, controller?.signal)
              ) {
                return;
              }
              abortActiveLogin();
              setLoginState({
                phase: 'error',
                url: null,
                error: redact(error instanceof Error ? error.message : String(error)),
              });
              return;
            }
            if (Date.now() - startedAt >= LOGIN_POLL_TIMEOUT_MS) {
              abortActiveLogin();
              setLoginState({ phase: 'error', url: null, error: t('loginTimeout') });
              return;
            }
            loginTimerRef.current = setTimeout(() => {
              loginTimerRef.current = null;
              void pollOnce();
            }, LOGIN_POLL_INTERVAL_MS);
          };
          loginTimerRef.current = setTimeout(() => {
            loginTimerRef.current = null;
            void pollOnce();
          }, LOGIN_POLL_INTERVAL_MS);
        } catch (error) {
          if (
            !isCurrentSiteView(targetSiteId, mySiteSeq) ||
            loginSeqRef.current !== seq ||
            isAbortError(error, controller?.signal)
          ) {
            return;
          }
          abortActiveLogin();
          setLoginState({
            phase: 'error',
            url: null,
            error: redact(error instanceof Error ? error.message : String(error)),
          });
        }
      }

      function handleCancelLogin() {
        cancelBackendLogin(activeSiteId);
        abortActiveLogin();
        setLoginState({ phase: 'idle', url: null, error: null });
      }

      async function handlePatLogin() {
        if (readOnly) return;
        const targetSiteId = activeSiteId;
        const targetStore = statusStoreForSite(targetSiteId);
        const mySiteSeq = siteSwitchSeqRef.current;
        const token = patInput.trim();
        if (token === '') return;
        const domain = enterpriseDomain.trim();
        const myAuthSeq = (authOpSeqRef.current[targetSiteId] += 1);
        abortActiveLogin();
        if (isCurrentSiteView(targetSiteId, mySiteSeq)) {
          setLoginState({ phase: 'idle', url: null, error: null });
        }
        setSiteAuthBusy(targetSiteId, true);
        setSiteAuthError(targetSiteId, null);
        const action = abortable.start();
        try {
          const payload = {
            personalToken: token,
            ...(domain === '' ? {} : { gatewayOrigin: domain }),
          };
          await postAuthJson(QWENWORK_LOGIN_PAT_PATH, payload, { siteId: targetSiteId, signal: action.signal });
          if (!abortable.isMounted()) return;
          if (isCurrentSiteView(targetSiteId, mySiteSeq)) {
            setPatInput((prev) => (prev.trim() === token ? '' : prev));
            setShowAltLogin(false);
          }
          void targetStore.refresh({ forced: true });
        } catch (error) {
          if (!abortable.isMounted() || isAbortError(error, action.signal)) return;
          setSiteAuthError(targetSiteId, redact(error instanceof Error ? error.message : String(error)));
        } finally {
          action.finish();
          if (abortable.isMounted() && authOpSeqRef.current[targetSiteId] === myAuthSeq) {
            setSiteAuthBusy(targetSiteId, false);
          }
        }
      }

      async function handleConfirmLogout() {
        if (readOnly) return;
        const targetSiteId = activeSiteId;
        const targetStore = statusStoreForSite(targetSiteId);
        const mySiteSeq = siteSwitchSeqRef.current;
        const myAuthSeq = (authOpSeqRef.current[targetSiteId] += 1);
        abortActiveLogin();
        setSiteAuthBusy(targetSiteId, true);
        setSiteAuthError(targetSiteId, null);
        const action = abortable.start();
        try {
          await postAuthJson(QWENWORK_LOGOUT_PATH, {}, { siteId: targetSiteId, signal: action.signal });
          if (!abortable.isMounted()) return;
          if (isCurrentSiteView(targetSiteId, mySiteSeq)) {
            setConfirmLogout(false);
            setShowAltLogin(false);
            setIdentities([]);
            setIdentitiesLoaded(false);
            setLoginState({ phase: 'idle', url: null, error: null });
          }
          void targetStore.refresh({ forced: true });
        } catch (error) {
          if (!abortable.isMounted() || isAbortError(error, action.signal)) return;
          if (error !== null && typeof error === 'object' && error.code === 'NOT_PERSISTED') {
            if (isCurrentSiteView(targetSiteId, mySiteSeq)) {
              setConfirmLogout(false);
              setShowAltLogin(false);
              setIdentities([]);
              setIdentitiesLoaded(false);
              setLoginState({ phase: 'idle', url: null, error: null });
            }
            void targetStore.refresh({ forced: true });
          }
          setSiteAuthError(targetSiteId, redact(error instanceof Error ? error.message : String(error)));
        } finally {
          action.finish();
          if (abortable.isMounted() && authOpSeqRef.current[targetSiteId] === myAuthSeq) {
            setSiteAuthBusy(targetSiteId, false);
          }
        }
      }

      async function handleLoadIdentities() {
        const targetSiteId = activeSiteId;
        const mySiteSeq = siteSwitchSeqRef.current;
        if (isCurrentSiteView(targetSiteId, mySiteSeq)) setIdentitiesLoading(true);
        setSiteAuthError(targetSiteId, null);
        const action = abortable.start();
        try {
          const res = await getAuthJson(QWENWORK_IDENTITIES_PATH, { siteId: targetSiteId, signal: action.signal });
          if (!isCurrentSiteView(targetSiteId, mySiteSeq)) return;
          const list = Array.isArray(res?.identities)
            ? res.identities
            : Array.isArray(res?.identities?.identities)
              ? res.identities.identities
              : [];
          setIdentities(list);
          setIdentitiesLoaded(true);
        } catch (error) {
          if (!isCurrentSiteView(targetSiteId, mySiteSeq) || isAbortError(error, action.signal)) return;
          setSiteAuthError(targetSiteId, redact(error instanceof Error ? error.message : String(error)));
        } finally {
          action.finish();
          if (isCurrentSiteView(targetSiteId, mySiteSeq)) setIdentitiesLoading(false);
        }
      }

      async function handleSwitchIdentity(item) {
        if (readOnly || !item || typeof item !== 'object') return;
        const targetSiteId = activeSiteId;
        const targetStore = statusStoreForSite(targetSiteId);
        const mySiteSeq = siteSwitchSeqRef.current;
        const myAuthSeq = (authOpSeqRef.current[targetSiteId] += 1);
        abortActiveLogin();
        if (isCurrentSiteView(targetSiteId, mySiteSeq)) {
          setLoginState({ phase: 'idle', url: null, error: null });
        }
        setSiteAuthBusy(targetSiteId, true);
        setSiteAuthError(targetSiteId, null);
        const action = abortable.start();
        try {
          const orgId = item.orgId ?? item.organizationId;
          const payload = {
            target: item.target,
            ...(item.teamId ? { teamId: item.teamId } : {}),
            ...(orgId ? { orgId } : {}),
          };
          await postAuthJson(QWENWORK_IDENTITIES_SWITCH_PATH, payload, { siteId: targetSiteId, signal: action.signal });
          if (!abortable.isMounted()) return;
          if (isCurrentSiteView(targetSiteId, mySiteSeq)) {
            setIdentities([]);
            setIdentitiesLoaded(false);
          }
          void targetStore.refresh({ forced: true });
        } catch (error) {
          if (!abortable.isMounted() || isAbortError(error, action.signal)) return;
          setSiteAuthError(targetSiteId, redact(error instanceof Error ? error.message : String(error)));
        } finally {
          action.finish();
          if (abortable.isMounted() && authOpSeqRef.current[targetSiteId] === myAuthSeq) {
            setSiteAuthBusy(targetSiteId, false);
          }
        }
      }

      function handleCopyUrl(url) {
        try {
          if (typeof navigator !== 'undefined') void navigator.clipboard?.writeText?.(url)?.catch?.(() => {});
        } catch {}
      }

      react.useEffect(() => {
        const delay = errorBarDelayMs(phase);
        if (delay === null) {
          setErrorBarVisible(false);
          return undefined;
        }
        if (delay === 0) {
          setErrorBarVisible(true);
          return undefined;
        }
        const timer = setTimeout(() => setErrorBarVisible(true), delay);
        return () => clearTimeout(timer);
      }, [phase]);

      /**
       * 把偏好写到宿主（loopback POST），成功后立刻更新快照并低打扰同步。
       *
       * @param {object} patch { disabledModels?: string[] } | { defaultModel?: string|null }
       */
      async function save(patch) {
        if (readOnly) return { ok: false, code: 'READ_ONLY' };
        const targetSiteId = activeSiteId;
        const targetStore = statusStoreForSite(targetSiteId);
        const queue = siteQueuesRef.current[targetSiteId];
        setBusy(true);
        setSiteSaveError(targetSiteId, null);
        const action = abortable.start();
        try {
          const result = await postPreferences(patch, { signal: action.signal, siteId: targetSiteId });
          if (!abortable.isMounted() || result?.aborted === true || result?.code === 'ABORTED') {
            return result;
          }
          const appliedUnpersisted = result.code === 'NOT_PERSISTED' && result.applied === true;
          if (appliedUnpersisted) {
            // 本次会话已生效但没落盘：保留开关/设置与宿主一致，并给出持久化警告。
            setSiteSaveError(targetSiteId, t('saveUnpersisted'));
          } else if (!result.ok) {
            setSiteSaveError(targetSiteId, t('saveFailed', {
              message: result.message ?? result.code ?? 'REQUEST_FAILED',
            }));
            return result;
          }
          if (Array.isArray(patch?.disabledModels)) {
            queue.overrides.clear();
            setSiteModelOverrides(targetSiteId, new Map());
          }
          if (
            Object.prototype.hasOwnProperty.call(patch ?? {}, 'defaultModel') ||
            Array.isArray(patch?.disabledModels) ||
            Object.prototype.hasOwnProperty.call(patch ?? {}, 'stallGuard')
          ) {
            targetStore.patch((prev) => {
              const base = prev !== null && typeof prev === 'object' ? prev : queue.latestState;
              if (base === null || typeof base !== 'object') return prev;
              let next = base;
              if (Object.prototype.hasOwnProperty.call(patch ?? {}, 'stallGuard')) {
                const nextGuard =
                  result.stallGuard !== undefined && typeof result.stallGuard === 'object' && result.stallGuard !== null
                    ? result.stallGuard
                    : typeof patch.stallGuard === 'boolean'
                      ? { ...(base.stallGuard ?? {}), enabled: patch.stallGuard }
                      : patch.stallGuard && typeof patch.stallGuard === 'object'
                        ? { ...(base.stallGuard ?? {}), ...patch.stallGuard }
                        : base.stallGuard;
                if (nextGuard !== undefined && nextGuard !== base.stallGuard) {
                  next = { ...next, stallGuard: nextGuard };
                }
              }
              if (Array.isArray(base.models) && (
                Object.prototype.hasOwnProperty.call(patch ?? {}, 'defaultModel') ||
                Array.isArray(patch?.disabledModels)
              )) {
                const disabledSet = Array.isArray(result.disabledModels)
                  ? new Set(result.disabledModels)
                  : Array.isArray(patch?.disabledModels)
                    ? new Set(patch.disabledModels)
                    : null;
                const hasDefaultPatch = Object.prototype.hasOwnProperty.call(patch ?? {}, 'defaultModel');
                let modelsChanged = false;
                const nextModels = base.models.map((model) => {
                  if (model === null || typeof model !== 'object' || typeof model.id !== 'string') return model;
                  const nextEnabled = disabledSet !== null ? !disabledSet.has(model.id) : model.enabled !== false;
                  const nextDefault = hasDefaultPatch
                    ? patch.defaultModel === model.id && nextEnabled
                    : model.isDefault === true;
                  if ((model.enabled !== false) === nextEnabled && (model.isDefault === true) === nextDefault) {
                    return model;
                  }
                  modelsChanged = true;
                  return { ...model, enabled: nextEnabled, isDefault: nextDefault };
                });
                if (modelsChanged) next = { ...next, models: nextModels };
              }
              return next === base ? prev : next;
            });
          }
          void targetStore.refresh({ forced: true, silent: true });
          return result;
        } finally {
          action.finish();
          if (abortable.isMounted()) setBusy(false);
        }
      }

      /**
       * 后台串行合并队列（按站点完全隔离）：将同一站点的连续模型开关点击合并为最少轮次的
       * 完整 `disabledModels` POST，成功时立刻更新对应站点 store，失败时单行回滚并报可读错误。
       */
      async function flushModelQueue(siteId) {
        const targetSiteId = siteId === 'intl' ? 'intl' : 'cn';
        const targetStore = statusStoreForSite(targetSiteId);
        const queue = siteQueuesRef.current[targetSiteId];
        if (queue.flushing) return;
        queue.flushing = true;
        if (abortable.isMounted()) setSiteSavingModels(targetSiteId, true);
        let anySucceeded = false;
        try {
          while (queue.overrides.size > 0 && abortable.isMounted()) {
            const roundSnapshot = new Map(queue.overrides);
            const storeData = targetStore.getState()?.data;
            const currentSource =
              storeData !== null && typeof storeData === 'object' ? storeData : queue.latestState;
            const baseModels = Array.isArray(currentSource?.models) ? currentSource.models : [];
            const mergedModels = baseModels.map((model) => {
              if (model === null || typeof model !== 'object' || typeof model.id !== 'string') return model;
              if (!roundSnapshot.has(model.id)) return model;
              return { ...model, enabled: roundSnapshot.get(model.id) };
            });
            for (const [id, enabled] of roundSnapshot) {
              if (!mergedModels.some((m) => m !== null && typeof m === 'object' && m.id === id)) {
                mergedModels.push({ id, enabled });
              }
            }
            const payload = buildPreferencePayload(mergedModels);
            const action = abortable.start();
            let result;
            try {
              result = await postPreferences(payload, { signal: action.signal, siteId: targetSiteId });
            } finally {
              action.finish();
            }
            if (!abortable.isMounted() || result?.aborted === true || result?.code === 'ABORTED') {
              break;
            }
            const appliedUnpersisted = result.code === 'NOT_PERSISTED' && result.applied === true;
            if (!result.ok && !appliedUnpersisted) {
              for (const [id, submittedVal] of roundSnapshot) {
                if (queue.overrides.get(id) === submittedVal) {
                  queue.overrides.delete(id);
                }
              }
              setSiteModelOverrides(targetSiteId, new Map(queue.overrides));
              setSiteSaveError(
                targetSiteId,
                t('saveFailed', { message: result.message ?? result.code ?? 'REQUEST_FAILED' }),
              );
              continue;
            }
            if (appliedUnpersisted) {
              setSiteSaveError(targetSiteId, t('saveUnpersisted'));
            }
            anySucceeded = true;
            const confirmedDisabled = new Set(
              Array.isArray(result.disabledModels)
                ? result.disabledModels
                : payload.disabledModels,
            );
            targetStore.patch((prev) => {
              const base = prev !== null && typeof prev === 'object' ? prev : queue.latestState;
              if (base === null || typeof base !== 'object' || !Array.isArray(base.models)) return prev;
              let changed = false;
              const nextModels = base.models.map((model) => {
                if (model === null || typeof model !== 'object' || typeof model.id !== 'string') return model;
                const nextEnabled = !confirmedDisabled.has(model.id);
                if ((model.enabled !== false) === nextEnabled) return model;
                changed = true;
                return { ...model, enabled: nextEnabled };
              });
              return changed || prev === null ? { ...base, models: nextModels } : prev;
            });
            for (const [id, submittedVal] of roundSnapshot) {
              if (queue.overrides.get(id) === submittedVal) {
                queue.overrides.delete(id);
              }
            }
            setSiteModelOverrides(targetSiteId, new Map(queue.overrides));
          }
        } finally {
          queue.flushing = false;
          if (abortable.isMounted()) {
            setSiteSavingModels(targetSiteId, false);
            if (anySucceeded) {
              void targetStore.refresh({ forced: true, silent: true });
            }
          }
        }
      }

      /**
       * 停用/启用某个模型：乐观更新对应站点 UI 并入该站点的串行合并队列。
       */
      function toggleModel(modelId, enabled) {
        if (readOnly || typeof modelId !== 'string' || modelId === '') return;
        const targetSiteId = activeSiteId;
        const queue = siteQueuesRef.current[targetSiteId];
        setSiteSaveError(targetSiteId, null);
        queue.overrides.set(modelId, enabled === true);
        setSiteModelOverrides(targetSiteId, new Map(queue.overrides));
        void flushModelQueue(targetSiteId);
      }

      /**
       * 设为首选。关掉当前首选项时顺带把新首选交给 host：
       * host 的 effectiveDefaultKey 会自动回落到首个启用模型，
       * 卡片不自己猜——那才是唯一真相。
       */
      function setDefaultModel(modelId) {
        if (readOnly) return;
        void save({ defaultModel: modelId });
      }

      /**
       * 切换自动续跑守卫。走同一条 POST 通道（服务端有专用入口换装监听器），
       * 成功后由强制重读拿回新状态——生效判定永远以 host 为准。
       */
      function toggleStallGuard(next) {
        if (readOnly) return;
        void save({ stallGuard: next });
      }

      /**
       * 批量偏好：一次 POST 完整 disabledModels，不做增量合并（§4.4）。
       * restore 同时清空首选，让 host 的 effectiveDefaultKey 回到上游默认。
       */
      function setBatchMode(mode) {
        if (readOnly) return;
        const models = Array.isArray(state?.models) ? state.models : [];
        if (mode === 'enable') {
          void save({ disabledModels: [] });
          return;
        }
        if (mode === 'disable') {
          const ids = models
            .filter((model) => model !== null && typeof model === 'object' && typeof model.id === 'string' && model.id !== '')
            .map((model) => model.id);
          void save({ disabledModels: ids });
          return;
        }
        void save({ disabledModels: [], defaultModel: null });
      }

      /** 一键自愈（D3=A）：只刷新账号与模型目录缓存，失败给出可读错误。 */
      function refreshAll() {
        if (readOnly || refreshingRef.current) return;
        const targetSiteId = activeSiteId;
        const targetStore = statusStoreForSite(targetSiteId);
        refreshingRef.current = true;
        const seq = refreshSeqRef.current + 1;
        refreshSeqRef.current = seq;
        setRefreshing(true);
        setSiteSaveError(targetSiteId, null);
        const action = abortable.start();
        void targetStore.refreshNow({ targets: ['account', 'catalog'], signal: action.signal }).then(
          () => {
            action.finish();
            if (refreshSeqRef.current === seq) {
              refreshingRef.current = false;
              if (abortable.isMounted()) setRefreshing(false);
            }
          },
          (error) => {
            action.finish();
            if (refreshSeqRef.current !== seq) return;
            refreshingRef.current = false;
            if (abortable.isMounted()) setRefreshing(false);
            if (!abortable.isMounted() || isAbortError(error, action.signal)) return;
            if (error !== null && typeof error === 'object' && error.code === 'RATE_LIMITED') {
              const ms = finiteNumberOrUndefined(error.retryAfterMs);
              setSiteSaveError(targetSiteId, ms === undefined
                ? t('rateLimitedUnknown')
                : t('rateLimited', { seconds: Math.max(1, Math.ceil(ms / 1000)) }));
            } else {
              setSiteSaveError(targetSiteId, t('refreshFailed', {
                message: redact(error instanceof Error ? error.message : String(error)),
              }));
            }
          },
        );
      }

      /** 复制/导出脱敏诊断快照；剪贴板失败时退化为卡片内只读文本。 */
      function copyDiagnostics() {
        const text = diagnosticsTextOf(state);
        setDiagText(text);
        try {
          if (typeof navigator !== 'undefined') void navigator.clipboard?.writeText?.(text)?.catch?.(() => {});
        } catch {} // 剪贴板被策略禁用：文本已渲染，用户可手动复制。
      }

      // 单一订阅点：卡片展开或切换站点时加入引用计数，收起/换站即退订（零订阅者时 store 自动停表）。
      react.useEffect(() => {
        if (!open) return undefined;
        setView(activeStore.getState());
        return activeStore.subscribe(setView);
      }, [open, activeStore]);

      const subtitle = summaryOf(state, t);
      const toolbarLead = readOnly
        ? react_jsx_runtime.jsxs('div', {
            'data-readonly': 'true',
            style: readOnlyBannerStyle,
            children: [
              react_jsx_runtime.jsx('span', { style: badgeStyle, children: t('readOnlyBadge') }),
              react_jsx_runtime.jsx('span', { children: t('readOnlyHint') }),
            ],
          })
        : embedded
          ? react_jsx_runtime.jsx('div', {
              style: { fontSize: 13, lineHeight: '20px', color: 'var(--dsw-alias-label-secondary)' },
              children: subtitle,
            })
          : null;

      return react_jsx_runtime.jsxs('div', {
        style: embedded ? embeddedCardStyle : cardStyle,
        className: 'dsm-qwenwork-card',
        'data-phase': phase,
        'aria-busy': announcing ? 'true' : 'false',
        children: [
          react_jsx_runtime.jsx(
            'div',
            {
              role: 'status',
              'aria-live': 'polite',
              'aria-atomic': 'true',
              'data-phase-live': phase,
              style: visuallyHiddenStyle,
              children: phaseAnnouncement(phase, t),
            },
            'phase-live',
          ),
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
                  react_jsx_runtime.jsx('span', {
                    style: descriptionStyle,
                    'data-summary': subtitle,
                    children: subtitle,
                  }),
                ],
              }),
              react_jsx_runtime.jsx('span', {
                style: { ...chevronStyle, transform: open ? 'rotate(180deg)' : 'none' },
                className: 'dsm-qwenwork-chevron',
                children: '\u2304',
              }),
            ],
          }),
          open
            ? react_jsx_runtime.jsxs('div', {
                style: embedded ? embeddedBodyStyle : bodyStyle,
                children: [
                  react_jsx_runtime.jsxs('div', {
                    style: { display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' },
                    'data-site-switcher': 'true',
                    children: [
                      react_jsx_runtime.jsx('button', {
                        type: 'button',
                        style: segmentButtonStyle(activeSiteId === 'cn'),
                        'aria-pressed': activeSiteId === 'cn' ? 'true' : 'false',
                        'aria-label': t('siteCnLabel'),
                        'data-site-tab': 'cn',
                        onClick: () => switchSite('cn'),
                        children: t('siteCnLabel'),
                      }, 'site-cn'),
                      react_jsx_runtime.jsx('button', {
                        type: 'button',
                        style: segmentButtonStyle(activeSiteId === 'intl'),
                        'aria-pressed': activeSiteId === 'intl' ? 'true' : 'false',
                        'aria-label': t('siteIntlLabel'),
                        'data-site-tab': 'intl',
                        onClick: () => switchSite('intl'),
                        children: t('siteIntlLabel'),
                      }, 'site-intl'),
                    ],
                  }, 'site-switcher'),
                  react_jsx_runtime.jsxs('div', {
                    style: {
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: toolbarLead === null ? 'flex-end' : 'space-between',
                      gap: 16,
                      flexWrap: 'wrap',
                    },
                    children: [
                      toolbarLead,
                      react_jsx_runtime.jsxs('div', {
                        style: { display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' },
                        children: [
                          react_jsx_runtime.jsx('button', {
                            type: 'button', style: refreshButtonStyle, 'aria-label': t('refresh'),
                            disabled: readOnly || busy || refreshing || phase === 'refreshing' || phase === 'loading',
                            onClick: refreshAll,
                            children: (refreshing || phase === 'refreshing') ? t('refreshing') : t('refresh'),
                          }),
                          react_jsx_runtime.jsx('button', {
                            type: 'button', style: refreshButtonStyle, 'aria-label': t('diagnosticsCopy'),
                            disabled: state === null, onClick: copyDiagnostics,
                            children: t('diagnosticsCopy'),
                          }),
                          phase === 'refreshing'
                            ? react_jsx_runtime.jsx('span', {
                                'data-refreshing': 'true',
                                style: { fontSize: 12, lineHeight: '18px', color: 'var(--dsw-alias-label-tertiary)' },
                                children: t('phaseRefreshing'),
                              }, 'refreshing')
                            : null,
                        ],
                      }),
                    ],
                  }),
                  saveError === null
                    ? null
                    : react_jsx_runtime.jsx('div', {
                        role: 'alert',
                        'aria-live': 'assertive',
                        'data-error-bar': 'save',
                        style: errorBarStyle,
                        children: saveError,
                      }, 'save-error'),
                  errorBarVisible && phase === 'degraded' && saveError === null
                    ? react_jsx_runtime.jsx('div', {
                        role: 'status',
                        'aria-live': 'polite',
                        'data-error-bar': 'degraded',
                        style: errorBarStyle,
                        children: t('phaseDegraded'),
                      }, 'degraded-bar')
                    : null,
                  diagText === null
                    ? null
                    : react_jsx_runtime.jsxs('div', {
                        style: { display: 'flex', flexDirection: 'column', gap: 4 },
                        children: [
                          react_jsx_runtime.jsx('div', { style: honestNoteStyle, children: t('diagnosticsSnapshot') }),
                          react_jsx_runtime.jsx('textarea', {
                            readOnly: true, value: diagText,
                            'aria-label': t('diagnosticsSnapshot'), style: diagTextStyle,
                          }),
                        ],
                      }, 'diagnostics'),
                  phase === 'loading'
                    ? react_jsx_runtime.jsx(StatusSkeleton, { t }, 'skeleton')
                    : phase === 'error'
                      ? react_jsx_runtime.jsx(
                          StatusErrorPanel,
                          {
                            state,
                            t,
                            viewError: view?.error,
                            readOnly,
                            busy: busy || refreshing,
                            onRetry: refreshAll,
                          },
                          'error-panel',
                        )
                      : react_jsx_runtime.jsxs(
                          react_jsx_runtime.Fragment,
                          {
                            children: [
                              state?.status === 'signed-in'
                                ? react_jsx_runtime.jsx(
                                    SignedInAuthPanel,
                                    {
                                      t,
                                      siteId: activeSiteId,
                                      state,
                                      readOnly,
                                      authBusy,
                                      authError,
                                      showAltLogin,
                                      confirmLogout,
                                      identities,
                                      identitiesLoaded,
                                      identitiesLoading,
                                      onToggleAltLogin: () => setShowAltLogin((v) => !v),
                                      onStartLogout: () => setConfirmLogout(true),
                                      onCancelLogout: () => setConfirmLogout(false),
                                      onConfirmLogout: () => void handleConfirmLogout(),
                                      onLoadIdentities: () => void handleLoadIdentities(),
                                      onSwitchIdentity: (item) => void handleSwitchIdentity(item),
                                    },
                                    'signed-in-auth-panel',
                                  )
                                : null,
                              state?.status === 'signed-out' || showAltLogin || props.initialShowLoginPanel === true
                                ? react_jsx_runtime.jsx(
                                    LoginPanel,
                                    {
                                      t,
                                      siteId: activeSiteId,
                                      desktopAppError: state?.desktopAppError,
                                      readOnly,
                                      authBusy,
                                      authError: state?.status === 'signed-in' ? null : authError,
                                      loginState,
                                      enterpriseDomain,
                                      patInput,
                                      onEnterpriseDomainChange: setEnterpriseDomain,
                                      onPatInputChange: setPatInput,
                                      onDesktopReuse: () => void handleDesktopReuse(),
                                      onBrowserLogin: () => void startBrowserLogin(),
                                      onEnterpriseLogin: () => void startBrowserLogin(enterpriseDomain),
                                      onCancelLogin: handleCancelLogin,
                                      onPatLogin: () => void handlePatLogin(),
                                      onCopyUrl: handleCopyUrl,
                                    },
                                    'login-panel',
                                  )
                                : null,
                              react_jsx_runtime.jsx(StatusBody, {
                                state, t, busy, readOnly,
                                age: view === null ? undefined : view.age,
                                onToggle: toggleModel,
                                onSetDefault: setDefaultModel,
                                onBatch: setBatchMode,
                                onStallGuard: toggleStallGuard,
                                initialModelQuery: props.initialModelQuery,
                                initialModelFilter: props.initialModelFilter,
                              }),
                            ],
                          },
                          'status-body-group',
                        ),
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
@media (prefers-reduced-motion: reduce){
  .dsm-qwenwork-composer-credits-text{transition:none}
}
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

    /**
     * 卡片自身的焦点环与微动画（§4.6）。
     *
     * 卡片可能没被展开过，但骨架屏/焦点环必须在任何 surface 下都生效；
     * 只在浏览器注入，SSR 直接跳过（`document` 未定义）。
     */
    const CARD_CSS = `
.dsm-qwenwork-card :focus-visible{outline:2px solid var(--dsw-alias-brand-primary,#3b82f6);outline-offset:2px;border-radius:4px}
.dsm-qwenwork-chevron{transition:transform 120ms ease}
.dsm-qwenwork-skeleton{animation:dsm-qwenwork-shimmer 1.2s ease-in-out infinite}
@keyframes dsm-qwenwork-shimmer{0%,100%{opacity:.45}50%{opacity:.9}}
@media (prefers-reduced-motion: reduce){
  .dsm-qwenwork-skeleton{animation:none}
  .dsm-qwenwork-chevron{transition:none}
}
`;
    const CARD_CSS_TAG = 'dsh-qwen-connect/card.css';
    function ensureCardCss() {
      if (typeof document === 'undefined') return;
      if (document.querySelector(`style[data-plugin-css=${JSON.stringify(CARD_CSS_TAG)}]`) !== null) return;
      const tag = document.createElement('style');
      tag.dataset.plugin = '@xiao-hans/dsh-qwen-connect';
      tag.dataset.pluginCss = CARD_CSS_TAG;
      tag.textContent = CARD_CSS;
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
      const [viewEntry, setViewEntry] = react.useState(() => ({
        provider: QWENWORK_PROVIDER,
        view: statusStore.getState(),
      }));

      ensureComposerCss();

      const projection = useProjection === void 0 ? undefined : useProjection('modelSelection');
      const provider = selectedProviderOf(projection);
      const isIntl = provider === QWENWORK_INTL_PROVIDER;
      const mine = provider === QWENWORK_PROVIDER || isIntl;
      const activeStore = isIntl ? intlStatusStore : statusStore;

      react.useEffect(() => {
        // 只有选中本 provider（国内版或国际版）才拉数据：别的 provider 下这行不存在，也不该有后台请求。
        // 读数位不显示错误文案（卡片里看得到就行），store 保留上一次的快照。
        if (!mine) return undefined;
        setViewEntry({ provider, view: activeStore.getState() });
        return activeStore.subscribe((nextView) => {
          setViewEntry({ provider, view: nextView });
        });
      }, [mine, provider, activeStore]);

      if (!mine) return null;

      const effectiveView =
        viewEntry.provider === provider ? viewEntry.view : activeStore.getState();
      const state = stateOf(effectiveView, props.initialState);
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
              children: isIntl ? t('titleIntl') : t('title'),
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
      refresh: '重新检测',
      refreshing: '检测中…',
      phaseLoading: '正在加载千问办公状态',
      phaseRefreshing: '正在刷新状态，先显示上次快照',
      phaseSaving: '正在保存模型偏好',
      phaseDegraded: '部分数据暂不可用，正在显示上次快照',
      phaseError: '状态读取失败',
      skeletonHint: '正在加载千问办公状态',
      retryHint: '可稍后重试，或点右上角「重新检测」',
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
      // 自动续跑守卫开关
      guardHeading: '自动续跑',
      guardToggle: '响应中断时自动继续',
      guardToggleOn: '开',
      guardToggleOff: '关',
      guardManagedByHost: '由宿主配置管理',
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
      // 额度三分支：池子 / 下一批到期 / 用尽
      usedPercent: '已用 {percent}',
      creditsExhausted: '积分已用尽',
      creditPools: '池子：{value}',
      creditPoolDaily: '每日',
      creditPoolMonthly: '每月',
      creditPoolLongTerm: '长期',
      nextBatchRunsOut: '下一批 {date} 到期 {value}',
      nextBatchUnknown: '下一批到期：未知',
      unknownValue: '未知',
      quotaLimit: '上限 {value} {unit}',
      quotaAmount: '{value} {unit}',
      // 模型徽章
      badgePreferred: '首选',
      badgeRecommended: '推荐',
      badgeNew: '新',
      modalityImage: '识图',
      modalityAudio: '音频',
      modalityVideo: '视频',
      modalityPdf: 'PDF',
      // 模型开关 / 设为首选
      setDefault: '设为首选',
      disable: '停用',
      enable: '启用',
      saveFailed: '保存失败：{message}',
      saveUnpersisted: '已生效，但未能写入磁盘（重启后可能丢失）',
      // 输入框工具栏积分读数
      creditsUnavailable: '未登录',
      creditsDegraded: '积分暂不可用',
      composerTooltip: '千问办公剩余积分 · 打开「设置 → 插件 → 千问办公」查看详情',
      // 健康驾驶舱 / 模型管理 / 诊断（T5）
      cockpitHeading: '健康驾驶舱', cockpitAuth: '登录态', cockpitDpapi: '凭证通道',
      cockpitGateway: '网关', cockpitChat: '会话表现',
      authMissingGuide: '请打开千问办公 App 完成登录后点「重新检测」',
      dpapiNative: 'DPAPI 原生', dpapiPowerShell: 'DPAPI PowerShell',
      dpapiUnavailable: '不可用', dpapiSlowHint: '首次请求较慢，请稍候',
      dpapiLastDecrypt: '最近解密 {value}',
      gatewayReachable: '可达', gatewayQuotaUnavailable: '额度接口不可用',
      gatewayUnknown: '未知', gatewayLastChecked: '上次检查 {time}',
      latencyValue: '延迟 {value}',
      secondsValue: '{value} 秒', sampleInsufficient: '样本不足',
      sampleInsufficientCount: '样本不足（{count}/3）',
      sampleCount: '{count} 次样本',
      successRateShort: '成功率 {percent}%',
      catalogLastSuccess: '上次成功 {time}', catalogNextCheck: '下次检查 {when}',
      countdownSeconds: '约 {seconds} 秒后', countdownMinutes: '约 {minutes} 分钟后',
      countdownHours: '约 {hours} 小时后',
      runtimeHeading: '运行时',
      installLink: '开发链接', installSource: '源码目录', installNodeModules: '已安装',
      installUnknown: '未知',
      preferredNote:
        '首选仅影响插件内排序；宿主新会话默认模型由 DSH 管理（宿主 peer 源码未见消费 isDefault）',
      searchModels: '搜索模型', filterAll: '全部', filterEnabled: '已启用',
      filterDisabled: '已停用',
      filterRecommended: '推荐',
      noMatchingModels: '没有匹配的模型',
      enableAll: '全部启用', disableAll: '全部停用', restoreRecommended: '恢复推荐',
      catalogFallbackEmpty: '正在使用内置目录（上游未返回）',
      diagnosticsCopy: '复制诊断快照', diagnosticsSnapshot: '诊断快照（已脱敏）',
      rateLimited: '请求过于频繁，请约 {seconds} 秒后重试',
      rateLimitedUnknown: '请求过于频繁，请稍后重试',
      retry: '重试',
      readOnlyBadge: '只读',
      readOnlyHint: '当前配置处于只读模式，暂不可修改设置',
      titleIntl: '千问办公国际版',
      siteCnLabel: '国内版 (.cn)',
      siteIntlLabel: '国际版 (.ai)',
      authSourceDesktopApp: '本机 App 复用',
      authSourceDeviceFlow: '浏览器登录',
      authSourceEnterprise: '企业专属域名',
      authSourcePat: 'PAT 令牌',
      authSourceIdentitySwitch: '身份切换',
      authCustomGatewayBadge: '网关：{gateway}',
      loginPanelHeading: '登录方式',
      desktopAppErrorBanner: '本机千问办公 App 暂不可复用：{message}',
      loginDesktopReuse: '一键复用本机千问办公 App',
      loginBrowserStart: '浏览器跳转登录',
      loginStarting: '正在发起登录…',
      loginPolling: '请在浏览器中完成授权，正在等待登录结果…',
      loginCancel: '取消登录',
      loginOpenLink: '打开授权链接',
      loginCopyUrl: '复制链接',
      loginFailed: '登录失败',
      loginTimeout: '登录授权已超时，请重试',
      loginEnterpriseLabel: '企业版专属域名',
      loginEnterprisePlaceholder: 'https://<tenant>.vpc.qwenwork.cn',
      loginEnterpriseStart: '企业域名跳转登录',
      loginPatLabel: 'PAT 令牌登录',
      loginPatPlaceholder: '粘贴 Personal Access Token（可配合上方企业域名）',
      loginPatSubmit: 'PAT 登录',
      switchLoginMethod: '切换登录方式',
      hideAltLogin: '收起登录方式',
      logout: '退出登录',
      logoutConfirm: '确认退出',
      logoutCancel: '取消',
      loadIdentities: '切换个人/企业身份',
      identitiesLoading: '加载身份中…',
      identitiesEmpty: '未获取到可切换身份',
      identityPersonal: '个人',
      identityEnterprise: '企业',
      identityCurrent: '当前',
      identitySwitch: '切换',
    };
    const en = {
      title: 'QwenWork',
      subtitle: "Reuses the QwenWork desktop app's sign-in",
      signedIn: 'Signed in',
      signedOut: 'Not signed in',
      remainingDays: '{days} days left',
      signedInAs: 'Signed in: {name}',
      loading: 'Reading status…',
      refresh: 'Recheck',
      refreshing: 'Rechecking…',
      phaseLoading: 'Loading QwenWork status',
      phaseRefreshing: 'Refreshing — showing the last snapshot',
      phaseSaving: 'Saving model preferences',
      phaseDegraded: 'Some data is unavailable — showing the last snapshot',
      phaseError: 'Could not read status',
      skeletonHint: 'Loading QwenWork status',
      retryHint: 'Try again later, or use Recheck in the top right',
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
      // Auto-continue guard toggle
      guardHeading: 'Auto-continue',
      guardToggle: 'Automatically resume interrupted responses',
      guardToggleOn: 'On',
      guardToggleOff: 'Off',
      guardManagedByHost: 'Managed by host config',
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
      // 额度三分支：池子 / 下一批到期 / 用尽
      usedPercent: '{percent}% used',
      creditsExhausted: 'no credits left',
      creditPools: 'Pools: {value}',
      creditPoolDaily: 'Daily',
      creditPoolMonthly: 'Monthly',
      creditPoolLongTerm: 'Long-term',
      nextBatchRunsOut: '{value} expires {date}',
      nextBatchUnknown: 'next batch: unknown',
      unknownValue: 'unknown',
      quotaLimit: 'Limit {value} {unit}',
      quotaAmount: '{value} {unit}',
      badgePreferred: 'Preferred',
      badgeRecommended: 'Recommended',
      badgeNew: 'New',
      modalityImage: 'Vision',
      modalityAudio: 'Audio',
      modalityVideo: 'Video',
      modalityPdf: 'PDF',
      // 模型开关 / 设为首选
      setDefault: 'Set preferred',
      disable: 'Disable',
      enable: 'Enable',
      saveFailed: 'Save failed: {message}',
      saveUnpersisted: 'Applied in this session, but could not be written to disk',
      // 输入框工具栏积分读数
      creditsUnavailable: 'Signed out',
      creditsDegraded: 'Quota unavailable',
      composerTooltip: 'QwenWork credits remaining · see Settings → Plugins → QwenWork',
      cockpitHeading: 'Health cockpit', cockpitAuth: 'Sign-in',
      cockpitDpapi: 'Credential channel', cockpitGateway: 'Gateway',
      cockpitChat: 'Session performance',
      authMissingGuide: 'Open the QwenWork app, sign in, then click "Recheck"',
      dpapiNative: 'DPAPI native', dpapiPowerShell: 'DPAPI PowerShell',
      dpapiUnavailable: 'Unavailable',
      dpapiSlowHint: 'First request may be slower — please wait',
      dpapiLastDecrypt: 'Last decrypt {value}',
      gatewayReachable: 'Reachable', gatewayQuotaUnavailable: 'Quota API unavailable',
      gatewayUnknown: 'Unknown',
      gatewayLastChecked: 'Checked {time}',
      latencyValue: 'Latency {value}',
      secondsValue: '{value} s',
      sampleInsufficient: 'Not enough samples', sampleInsufficientCount: 'Not enough samples ({count}/3)',
      sampleCount: '{count} samples',
      successRateShort: 'Success {percent}%',
      catalogLastSuccess: 'Last success {time}', catalogNextCheck: 'Next check {when}',
      countdownSeconds: 'in ~{seconds}s', countdownMinutes: 'in ~{minutes}m',
      countdownHours: 'in ~{hours}h',
      runtimeHeading: 'Runtime',
      installLink: 'Dev link', installSource: 'Source dir',
      installNodeModules: 'Installed',
      installUnknown: 'Unknown',
      preferredNote:
        'Preferred only affects ordering inside this plugin; the host default for new sessions is managed by DSH (no host peer source consumes isDefault — unverified)',
      searchModels: 'Search models', filterAll: 'All', filterEnabled: 'Enabled',
      filterDisabled: 'Disabled',
      filterRecommended: 'Recommended',
      noMatchingModels: 'No matching models',
      enableAll: 'Enable all', disableAll: 'Disable all',
      restoreRecommended: 'Restore recommended',
      catalogFallbackEmpty: 'Using the built-in catalog (upstream returned nothing)',
      diagnosticsCopy: 'Copy diagnostics', diagnosticsSnapshot: 'Diagnostics snapshot (redacted)',
      rateLimited: 'Too many requests — retry in about {seconds}s',
      rateLimitedUnknown: 'Too many requests — retry later',
      retry: 'Retry',
      readOnlyBadge: 'Read-only',
      readOnlyHint: 'Configuration is read-only; edits are disabled',
      titleIntl: 'QwenWork Global',
      siteCnLabel: 'China (.cn)',
      siteIntlLabel: 'Global (.ai)',
      authSourceDesktopApp: 'Desktop app reuse',
      authSourceDeviceFlow: 'Browser sign-in',
      authSourceEnterprise: 'Enterprise domain',
      authSourcePat: 'PAT token',
      authSourceIdentitySwitch: 'Identity switch',
      authCustomGatewayBadge: 'Gateway: {gateway}',
      loginPanelHeading: 'Sign-in methods',
      desktopAppErrorBanner: 'Local QwenWork desktop app unavailable: {message}',
      loginDesktopReuse: 'Reuse local QwenWork app',
      loginBrowserStart: 'Sign in with browser',
      loginStarting: 'Starting sign-in…',
      loginPolling: 'Complete authorization in your browser; waiting for confirmation…',
      loginCancel: 'Cancel sign-in',
      loginOpenLink: 'Open sign-in link',
      loginCopyUrl: 'Copy link',
      loginFailed: 'Sign-in failed',
      loginTimeout: 'Sign-in timed out. Please try again.',
      loginEnterpriseLabel: 'Enterprise exclusive domain',
      loginEnterprisePlaceholder: 'https://<tenant>.vpc.qwenwork.cn',
      loginEnterpriseStart: 'Sign in with enterprise domain',
      loginPatLabel: 'PAT token sign-in',
      loginPatPlaceholder: 'Paste Personal Access Token (optional enterprise domain above)',
      loginPatSubmit: 'Sign in with PAT',
      switchLoginMethod: 'Switch sign-in method',
      hideAltLogin: 'Hide sign-in methods',
      logout: 'Sign out',
      logoutConfirm: 'Confirm sign out',
      logoutCancel: 'Cancel',
      loadIdentities: 'Switch personal / team identity',
      identitiesLoading: 'Loading identities…',
      identitiesEmpty: 'No switchable identities found',
      identityPersonal: 'Personal',
      identityEnterprise: 'Enterprise',
      identityCurrent: 'Current',
      identitySwitch: 'Switch',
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

    /**
     * 注册 DSH 0.2.2-rc.5 插件管理器配置入口（`plugins.bundle.config`）。
     * 复用嵌入式设置卡片并解析 `props?.form?.state?.writable === false` 为只读态。
     */
    function registerBundleConfig(ctx, t) {
      try {
        ctx.slots.inject('plugins.bundle.config', () =>
          ctx.slots.register(
            {
              name: 'plugins.bundle.config',
              key: name,
              inject: () => ({ t }),
            },
            function BundleConfigCard(slotProps) {
              const readOnly =
                slotProps?.readOnly === true ||
                (slotProps?.form?.state ? slotProps.form.state.writable === false : false);
              return react_jsx_runtime.jsx(QwenWorkPluginCard, {
                ...slotProps,
                t: slotProps?.t ?? t,
                surface: 'settings',
                readOnly,
              });
            },
          ),
        );
      } catch (error) {
        console.error(
          '[dsh-qwen-connect] bundle config slot failed to register (other slots unaffected):',
          error,
        );
      }
    }

    function apply(ctx) {
      try {
        ensureCardCss();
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
        // 插件管理器配置入口（DSH 0.2.2-rc.5）。
        registerBundleConfig(ctx, t);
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
      CARD_CSS,
      hasContractV2,
      createStatusStore,
      normalizeSaveResult,
      postPreferences,
      stateOf,
      phaseOf,
      phaseAnnouncement,
      PHASES,
      errorBarDelayMs,
      ERROR_BAR_DEBOUNCE_MS,
      formatAgeSeconds,
      STATUS_DELAY_MS,
      quotaCardView,
      poolSummaryText,
      runsOutSummaryText,
      defaultTranslate,
    };
    return module.exports;
  },
});
