/**
 * host 侧同源状态与登录路由 + 浏览器侧卡片共用的常量。
 *
 * 该模块**不得引入任何 Node 或浏览器专属依赖**：host 半与 client 半都会
 * import 它（client.js 是 `__ModuleLoader__.load` 包装，会内联一份常量）。
 *
 * @module dsh-qwen-connect/status-paths
 */

/** 本插件拥有的状态端点，供其浏览器半读取。 */
export const QWENWORK_STATUS_PATH = '/plugins/dsh-qwen-connect/status';

/**
 * 模型偏好（开关 / 默认项）的写回端点。
 * 鉴权见 lib/web-status.js 的 `authorizeWebRequest`。
 */
export const QWENWORK_SETTINGS_PATH = '/plugins/dsh-qwen-connect/settings';

/**
 * 手动刷新端点：只清状态/凭证记忆缓存并按需重取，不写凭证文件、
 * 不触发 token 刷新。见 lib/web-status.js 的 `qwenWorkRefreshHandler`。
 */
export const QWENWORK_REFRESH_PATH = '/plugins/dsh-qwen-connect/refresh';

/** 浏览器跳转登录（OAuth2 PKCE Device Flow，支持企业专属域名 gatewayOrigin）。 */
export const QWENWORK_LOGIN_START_PATH = '/plugins/dsh-qwen-connect/login/start';

/** 轮询当前站点浏览器登录状态。 */
export const QWENWORK_LOGIN_STATUS_PATH = '/plugins/dsh-qwen-connect/login/status';

/** Personal Access Token 登录（支持企业专属域名 gatewayOrigin）。 */
export const QWENWORK_LOGIN_PAT_PATH = '/plugins/dsh-qwen-connect/login/pat';

/** 一键恢复复用本机千问办公桌面 App 登录态（仅 cn）。 */
export const QWENWORK_LOGIN_DESKTOP_REUSE_PATH = '/plugins/dsh-qwen-connect/login/desktop-reuse';

/** 退出当前站点托管登录态（做法 2：cn 会暂停自动复用本机 App）。 */
export const QWENWORK_LOGOUT_PATH = '/plugins/dsh-qwen-connect/logout';

/** 查询当前账号可用的个人/企业多身份列表。 */
export const QWENWORK_IDENTITIES_PATH = '/plugins/dsh-qwen-connect/identities';

/** 热切换到指定的个人/企业身份（仅写插件托管凭据，不写 auth-v2.dat）。 */
export const QWENWORK_IDENTITIES_SWITCH_PATH = '/plugins/dsh-qwen-connect/identities/switch';

/** 卡片向 host 拉取状态的轮询间隔。 */
export const QWENWORK_STATUS_POLL_MS = 60_000;
