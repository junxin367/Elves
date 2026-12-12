// 与业务无关的基础工具；Token 与时间格式化统一由根目录 format.js 提供以便全部层复用。

/**
 * 生成客户端唯一随机标识（优先使用 Web Crypto randomUUID，降级为 24 字节十六进制串）。
 *
 * @returns {string}
 */
export const randomId = () =>
  globalThis.crypto?.randomUUID?.() ||
  [...crypto.getRandomValues(new Uint8Array(24))].map(byte => byte.toString(16).padStart(2, "0")).join("");
