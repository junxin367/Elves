import { abortError } from "../../../../../assets/harness/channels.js";
import { type ComputeTarget, workerRuntime } from "../runtime/workerRuntime";
import type { AttachmentWorkerTranscodeResponse } from "./image.worker";

// 与 image.worker.ts 保持同一 16384 边长 / 1e8 总像素上限，严禁运行时静态导入 image.worker 入口导致主线程与 Worker 打包闭包互相污染。
const ATTACHMENT_MAX_DIMENSION = 16384;
const ATTACHMENT_MAX_PIXELS = 100_000_000;

let request = 0;

export const ATTACHMENT_TRANSCODE_TIMEOUT_MS = 30_000;

export interface AsyncConcurrencyGate {
  readonly run: <T>(signal: AbortSignal | undefined, task: () => Promise<T>) => Promise<T>;
  readonly getActiveCount: () => number;
  readonly getPendingCount: () => number;
}

/**
 * OPT-031（阶段 4 · 4-3）：严格限并发信号量（默认上限 1），
 * 排队等待期间若调用方 `AbortSignal` 触发取消（如切会话或换授权），立即移出等待队列并抛出 `AbortError`，不额外占用解码槽位。
 */
export function createAsyncConcurrencyGate(limit = 1): AsyncConcurrencyGate {
  const maxConcurrency = Math.max(1, Math.floor(limit));
  let active = 0;
  const waiters: Array<{
    readonly grant: () => void;
    readonly cancel: () => void;
  }> = [];

  const pump = (): void => {
    while (active < maxConcurrency && waiters.length > 0) {
      const next = waiters.shift();
      if (next) {
        active += 1;
        next.grant();
      }
    }
  };

  const acquire = (signal?: AbortSignal): Promise<() => void> => {
    if (signal?.aborted) {
      return Promise.reject(abortError("图片转换已取消"));
    }
    if (active < maxConcurrency) {
      active += 1;
      let released = false;
      return Promise.resolve(() => {
        if (released) return;
        released = true;
        active = Math.max(0, active - 1);
        pump();
      });
    }
    return new Promise<() => void>((resolve, reject) => {
      let settled = false;
      const onAbort = () => {
        if (settled) return;
        settled = true;
        const idx = waiters.indexOf(entry);
        if (idx >= 0) waiters.splice(idx, 1);
        reject(abortError("图片转换已取消"));
      };
      const entry = {
        grant: () => {
          if (settled) {
            active = Math.max(0, active - 1);
            pump();
            return;
          }
          settled = true;
          signal?.removeEventListener("abort", onAbort);
          let released = false;
          resolve(() => {
            if (released) return;
            released = true;
            active = Math.max(0, active - 1);
            pump();
          });
        },
        cancel: onAbort,
      };
      signal?.addEventListener("abort", onAbort, { once: true });
      waiters.push(entry);
    });
  };

  return {
    async run<T>(signal: AbortSignal | undefined, task: () => Promise<T>): Promise<T> {
      const release = await acquire(signal);
      try {
        if (signal?.aborted) throw abortError("图片转换已取消");
        return await task();
      } finally {
        release();
      }
    },
    getActiveCount: () => active,
    getPendingCount: () => waiters.length,
  };
}

const attachmentWorkerGate = createAsyncConcurrencyGate(1);

function hasPngHeader(bytes: Uint8Array): boolean {
  return (
    bytes.length >= 8 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47 &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a
  );
}

/** 检测当前运行时是否具备 `Worker` + `OffscreenCanvas.prototype.convertToBlob` + `createImageBitmap` 离线程转码能力。 */
export function canTranscodeAttachmentInWorker(
  env: { readonly Worker?: unknown; readonly OffscreenCanvas?: unknown; readonly createImageBitmap?: unknown } = globalThis,
): boolean {
  const offscreenCtor = env.OffscreenCanvas;
  const offscreenProto =
    typeof offscreenCtor === "function" ? (offscreenCtor as { readonly prototype?: { readonly convertToBlob?: unknown } }).prototype : undefined;
  return typeof env.Worker === "function" && typeof offscreenProto?.convertToBlob === "function" && typeof env.createImageBitmap === "function";
}

export interface ConvertAttachmentImageWorkerOptions {
  readonly signal?: AbortSignal;
  readonly timeoutMs?: number;
  readonly scopeKey?: string;
  readonly runtime?: {
    readonly authEpoch: number;
    readonly signal: AbortSignal;
    readonly run: <T>(type: "image", target: ComputeTarget, priority: 0 | 1 | 2 | 3, input: unknown, signal: AbortSignal) => Promise<T>;
  };
}

export interface ConvertedAttachmentImage {
  readonly blob: Blob;
  readonly width: number;
  readonly height: number;
}

function isAbortLikeError(error: unknown): boolean {
  return Boolean(error && typeof error === "object" && (error as { readonly name?: unknown }).name === "AbortError");
}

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

/**
 * OPT-031（阶段 4 · 4-3）：会话编辑区非直通图片附件离线程转码入口。
 * - 环境不支持 Worker / OffscreenCanvas / createImageBitmap 时返回 `undefined`，交由调用方主线程并发 `1` 回退；
 * - 具备离线程能力时按并发上限 `1` 排队进入 `workerRuntime.run("image", ...)`，叠加 30s 超时与会话/授权 `AbortSignal`；
 * - 超尺寸（> 16384 或 > 1e8）、图片损坏或超时直接抛出明确中文错误，绝不静默掩盖或退回主线程重复解码。
 */
export async function convertAttachmentImageInWorker(
  blob: Blob,
  options: ConvertAttachmentImageWorkerOptions = {},
): Promise<ConvertedAttachmentImage | undefined> {
  const runtime = options.runtime ?? workerRuntime;
  const upstreamSignal = options.signal;
  if (upstreamSignal?.aborted || runtime.signal.aborted) {
    throw abortError("图片转换已取消");
  }
  if (!options.runtime && !canTranscodeAttachmentInWorker()) {
    return undefined;
  }

  const initialAuthEpoch = runtime.authEpoch;
  const timeoutMs = typeof options.timeoutMs === "number" && options.timeoutMs > 0 ? options.timeoutMs : ATTACHMENT_TRANSCODE_TIMEOUT_MS;
  const taskController = new AbortController();
  let timedOut = false;

  const onUpstreamAbort = () => taskController.abort();
  if (upstreamSignal) {
    if (upstreamSignal.aborted) throw abortError("图片转换已取消");
    upstreamSignal.addEventListener("abort", onUpstreamAbort, { once: true });
  }
  runtime.signal.addEventListener("abort", onUpstreamAbort, { once: true });

  try {
    return await attachmentWorkerGate.run(taskController.signal, async () => {
      if (upstreamSignal?.aborted || runtime.signal.aborted || runtime.authEpoch !== initialAuthEpoch) {
        throw abortError("图片转换已取消");
      }
      const timeoutHandle = setTimeout(() => {
        timedOut = true;
        taskController.abort();
      }, timeoutMs);
      const target: ComputeTarget = {
        authEpoch: initialAuthEpoch,
        scopeKey: options.scopeKey?.trim() || "composer-attachment",
        targetId: `att-${++request}`,
        revision: "attachment-png",
      };
      try {
        const response = await runtime.run<AttachmentWorkerTranscodeResponse>("image", target, 0, { kind: "attachment-png", blob }, taskController.signal);
        if (timedOut) {
          throw new Error("图片转换超时，请稍后重试或转换为 PNG 或 JPEG 后添加");
        }
        if (upstreamSignal?.aborted || runtime.signal.aborted || runtime.authEpoch !== initialAuthEpoch) {
          throw abortError("图片转换已取消");
        }
        if (!response || response.ok !== true) {
          const message = response?.message || "图片转换失败，请转换为 PNG 或 JPEG 后添加";
          throw Object.assign(new Error(message), {
            code: response?.errorCode || "ENCODE_FAILED",
            nonFallbackFatal: true,
          });
        }
        const { width, height, blob: outBlob } = response;
        if (!width || !height || width > ATTACHMENT_MAX_DIMENSION || height > ATTACHMENT_MAX_DIMENSION || width * height > ATTACHMENT_MAX_PIXELS) {
          throw Object.assign(new Error("图片尺寸过大，最大边不能超过 16384 像素"), {
            code: "DIMENSION_EXCEEDED",
            nonFallbackFatal: true,
          });
        }
        if (!outBlob || !outBlob.size) {
          throw Object.assign(new Error("图片转换失败，请转换为 PNG 或 JPEG 后添加"), {
            code: "ENCODE_FAILED",
            nonFallbackFatal: true,
          });
        }
        const header = new Uint8Array(await outBlob.slice(0, 16).arrayBuffer());
        if (!hasPngHeader(header)) {
          throw Object.assign(new Error("图片转换未生成有效 PNG，未添加附件"), {
            code: "INVALID_PNG",
            nonFallbackFatal: true,
          });
        }
        return { blob: outBlob, width, height };
      } catch (error) {
        if (timedOut) {
          throw Object.assign(new Error("图片转换超时，请稍后重试或转换为 PNG 或 JPEG 后添加"), {
            code: "TIMEOUT",
            nonFallbackFatal: true,
          });
        }
        if (upstreamSignal?.aborted || runtime.signal.aborted || runtime.authEpoch !== initialAuthEpoch || isAbortLikeError(error)) {
          throw isAbortLikeError(error) ? error : abortError("图片转换已取消");
        }
        if (error && typeof error === "object" && (error as { readonly nonFallbackFatal?: boolean }).nonFallbackFatal) {
          throw error;
        }
        if (error instanceof Error && /计算超时/.test(error.message)) {
          throw Object.assign(new Error("图片转换超时，请稍后重试或转换为 PNG 或 JPEG 后添加"), {
            code: "TIMEOUT",
            nonFallbackFatal: true,
          });
        }
        // Worker 脚本无法启动（例如受限无线程环境）时返回 undefined 交主线程限并发 1 兜底。
        return undefined;
      } finally {
        clearTimeout(timeoutHandle);
      }
    });
  } finally {
    upstreamSignal?.removeEventListener("abort", onUpstreamAbort);
    runtime.signal.removeEventListener("abort", onUpstreamAbort);
  }
}
