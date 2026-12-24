# dsh-qwen-connect

将**千问办公（QwenWorkCN）**接入 DeepSeek Harness（DSH）的原生插件包（`@xiao-hans/dsh-qwen-connect`）。默认自动复用本机桌面 App 登录态，零配置免 API Key，同时支持插件内多源主动登录、国内/国际双站点及原生 MaaS 四协议流式直连。

## 核心能力

| 能力 | 状态 |
|---|---|
| 双站点 Provider 注册（国内 `qwenwork` `.cn` / 国际 `qwenwork-intl` `.ai`） | ✅ |
| 默认复用本机千问办公桌面 App 登录态（Windows DPAPI） | ✅ |
| 插件内多源主动登录（浏览器 PKCE 跳转、企业专属域名、PAT 令牌） | ✅ |
| 个人 / 企业多身份查询与热切换，凭据托管在 DSH `ctx.credentials` | ✅ |
| 原生 MaaS 四协议 `LlmAdapter`（Anthropic Messages / OpenAI Chat / OpenAI Responses / Gemini） | ✅ |
| 动态模型目录（`chat-modes-v2`）、促销徽章、思考档位对齐（`thinking_policy` / `reasoning_config.efforts`） | ✅ |
| 流式输出、多轮上下文、工具调用透传、图片输入（附件服务可用时） | ✅ |
| 实时积分 / 钱包池读数、输入框胶囊、模型「首选」与逐个停用开关 | ✅ |
| 停滞守卫（`stall-guard`）：宣告下一步却未调工具时原位续跑，支持实时开关 | ✅ |
| 429 `Retry-After` 按模型桶节流隔离、企业 VPC 网关自适应与请求头去重 | ✅ |

## 安装与升级

要求 Node.js `^22.19.0 || >=24.0.0`。本插件零运行时依赖，宿主能力均走 `peerDependencies`。

```bash
# 通过 DSH 插件命令安装（显式指定版本号）
dsh plugin add "@xiao-hans/dsh-qwen-connect@0.4.3"

# 或在已有的 DSH profile 目录中安装 / 升级
pnpm add "@xiao-hans/dsh-qwen-connect@0.4.3" --registry=https://registry.npmjs.org
```

安装或升级后请**完全重启 DSH**。更多部署与排障细节见 [安装说明.md](./安装说明.md) 与 [docs/DETAIL.md](./docs/DETAIL.md)。

## 登录方式

1. **自动复用桌面 App（Windows 默认）**：本机已安装并登录千问办公桌面 App 时，按需通过 Windows DPAPI 解密读取登录态；仅在内存中按需取用，不复制或改写原 `auth-v2.dat`。
2. **插件内主动登录（跨平台可用）**：未安装桌面 App、在非 Windows 环境，或点击退出桌面复用后，可直接通过浏览器 PKCE 跳转、企业专属域名或 PAT 令牌登录；凭据由 DSH `ctx.credentials` 托管。
3. **退出与重新复用**：退出插件登录后暂停自动复用桌面登录态，避免“退出后仍保持登录”；设置卡片提供一键重新复用本机 App 入口。

## 架构概览

```text
DSH / 宿主 LlmAdapter
  └─ QwenWorkMaasAdapter (lib/maas-adapter.js)
       ├─ SiteRuntime (lib/site-runtime.js)        国内 / 国际双站点隔离
       ├─ SiteAuthManager (lib/site-auth.js)       多源认证、多身份切换、退出代次保护
       ├─ SiteCatalog (lib/maas-catalog.js)        chat-modes-v2 动态目录与思考档位解析
       ├─ MaasSessionBroker (lib/maas-session.js)  会话交换、单飞与跨账号隔离
       ├─ ModelGateway (lib/maas-gateway.js)       有界 SSE 解析、看门狗与请求头去重
       └─ 四协议驱动 (lib/maas-drivers.js)          Anthropic / Chat / Responses / Gemini
```

此外保留 `lib/chat-shim.js` / `lib/signer-session.js` 与 `research/wasm.bin`（签名 WASM 模块，随包分发）供兼容场景调用。

## 设置卡片与模型管理

- **双站点切换与身份面板**：展示当前登录来源、账户与企业身份、剩余积分/钱包池、网关延迟与成功率。
- **模型偏好**：支持设置首选模型置顶与逐个停用/启用；停用仅从选择器隐藏，保留精确解析能力以兼容历史会话。
- **停滞守卫开关**：即时切换 `agent/turn-stopping` 自动续跑守卫，切换过程不卸载监听器。
- **安全边界**：状态、设置与刷新路由按宿主版本严格鉴权（DSH 0.3 校验 `peer.principal.kind === 'owner'`，0.2.2 回退环回/转发校验）；所有响应与诊断快照在发出前一律脱敏 JWT / Bearer / token。

## 已知上游约束

- 部分模型对高重复度长输入会长时间不返回，插件默认配置输出上限与流空闲超时保护。
- 早期部分网关版本会忽略关思考字段；对下发 `thinking_policy` 或 `reasoning_config.efforts` 的模型，适配器会严格按上游声明暴露并收敛思考档位。
- 企业 VPC 网关对 `anthropic-beta` 做严格白名单校验，插件仅发送被接受的 `interleaved-thinking-2025-05-14`，并通过正文 `output_config.effort` 传递思考强度。

更多细节见 [docs/已知上游边界.md](./docs/已知上游边界.md)。

## 离线验证

```bash
npm test                               # 运行 test/unit/*.test.mjs
node tools/client-load-check.mjs       # 客户端模块加载与槽位校验
node tools/client-render-check.mjs     # 设置卡片 SSR 与交互状态机校验
node tools/host-load-check.mjs         # 宿主入口加载安全性校验
node tools/apply-check.mjs             # 双站点 provider 注册契约校验
node tools/seam-failure-check.mjs      # 凭据接缝错误路径校验
node tools/perf-budget-check.mjs       # 性能预算、回滚开关与静态架构守卫
node tools/check-upstream-contract.mjs # 静态上游契约漂移检测
node tools/package-plugin.mjs          # 重新打包 dist/ 产物
```

## License

MIT，见 [LICENSE](./LICENSE)。
