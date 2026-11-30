// 与业务无关的基础工具；Token 与时间格式化统一由根目录 format.js 提供以便全部层复用。

export const randomId = () => globalThis.crypto?.randomUUID?.() || [...crypto.getRandomValues(new Uint8Array(24))].map(byte => byte.toString(16).padStart(2, "0")).join("");
