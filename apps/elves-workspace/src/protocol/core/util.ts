// 与业务无关的基础工具；Token 与时间格式化统一由根目录 format.js 提供以便全部层复用。

/**
 * 生成客户端唯一随机标识（优先使用 Web Crypto randomUUID，降级为 24 字节十六进制串）。
 *
 * @returns {string}
 */
export const randomId = () => {
  try {
    const cryptoObj = globalThis.crypto;
    if (typeof cryptoObj?.randomUUID === "function") return cryptoObj.randomUUID();
    if (typeof cryptoObj?.getRandomValues === "function") {
      return [...cryptoObj.getRandomValues(new Uint8Array(24))].map(byte => byte.toString(16).padStart(2, "0")).join("");
    }
  } catch {}
  return `rnd-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`;
};

/**
 * 等待 Promise 完成并在 AbortSignal 触发时以 AbortError 中止等待，同时清理 abort 监听防止泄漏。
 *
 * @template T
 * @param {Promise<T>} promise
 * @param {AbortSignal | null | undefined} signal
 * @returns {Promise<T>}
 */
export function awaitWithAbort<T>(promise: Promise<T>, signal?: AbortSignal | null): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) return Promise.reject(Object.assign(new Error("Aborted"), { name: "AbortError" }));
  return new Promise((resolve, reject) => {
    let settled = false;
    const done = (fn: any, value: any) => {
      if (settled) return;
      settled = true;
      signal.removeEventListener?.("abort", onAbort);
      fn(value);
    };
    const onAbort = () => done(reject, Object.assign(new Error("Aborted"), { name: "AbortError" }));
    signal.addEventListener?.("abort", onAbort, { once: true });
    Promise.resolve(promise).then(
      v => done(resolve, v),
      e => done(reject, e),
    );
  });
}
