/**
 * 签名 shim 入口（约定命名）。
 *
 * ── 为什么有这个文件 ────────────────────────────────────────────────
 * 签名转发层实现文件名为 `chat-shim.js`（同时承担 OpenAI ↔ QwenWork 协议转换
 * 与注入 WASM 签名两件事），对外也可按 `signer-shim.js` 约定名导入。
 *
 * 为避免两套命名并存造成引用漂移（集成方按 `signer-shim.js` 找、
 * 实现却在 `chat-shim.js`），这里提供一个**稳定的转发入口**：
 *   - 实现仍在 `./chat-shim.js`（保持既有测试与调用点不变）
 *   - 对外统一从这里导入
 *
 * 新代码请从本模块导入，不要直接引用 `./chat-shim.js`。
 *
 * @module dsh-qwen-connect/signer-shim
 */

export {
  CHAT_COMPLETIONS_PATH,
  DEFAULT_IDLE_TIMEOUT_MS,
  DEFAULT_MAX_BODY_BYTES,
  WHATWG_BAD_PORTS,
  FIRST_CONTENT_TIMEOUT_MS,
  QUEUE,
  RETRYABLE_STATUS,
  UPSTREAM_MAX_ATTEMPTS,
  UPSTREAM_RETRY_BASE_DELAY_MS,
  UPSTREAM_HEADER_TIMEOUT_MS,
  isRetryableStatus,
  readBoundedText,
  createChatShimHandler,
  startChatShim,
  generateSharedSecret,
  secretMatches,
  toQwenWorkMessages,
  collectImageUrls,
  deriveSessionId,
  resolveModelKey,
  simpleHash,
} from './chat-shim.js';
