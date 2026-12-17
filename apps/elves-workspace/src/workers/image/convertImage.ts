import { workerRuntime } from "../runtime/workerRuntime";

let request = 0;

// 只接入用户主动复制，不更改附件上传质量或 Rust 暂存缩略图。不同复制动作各自持有输入 Blob。
export async function convertImage(blob: Blob, signal = workerRuntime.signal) {
  if (typeof Worker !== "function" || typeof OffscreenCanvas !== "function" || !OffscreenCanvas.prototype.convertToBlob) return;
  const target = { authEpoch: workerRuntime.authEpoch, scopeKey: "clipboard", targetId: String(++request), revision: "png" };
  try {
    return await workerRuntime.run<Blob>("image", target, 0, blob, signal);
  } catch (error) {
    // 授权失效不能走主线程重试；其他不支持的图片格式交还共享剪贴板原有解码路径。
    signal.throwIfAborted();
    if (error instanceof DOMException && error.name === "AbortError") throw error;
    return undefined;
  }
}
