// 桌面本地输入桥接（window.__ELVES_LOCAL_INPUTS__）与浏览器文件/目录拖放、图片魔数/解码转 PNG、缩略图候选纯 TS 模块。
// 对齐 assets/harness/local-inputs.js 与 assets/harness/attachments.js；安全 SVG/内联图校验与常量复用 engines/markdown/attachments.ts。

import { abortError, remoteMediaCandidates, remoteMediaUrl } from "../../../../../assets/harness/channels.js";
import {
  copyLocalInput,
  desktopImagePattern,
  isLocalInput,
  localInputBridge,
  stagedImageUrl,
  stagedVideoUrl,
  validStagedSingleSlot,
  validateLocalInputs,
} from "../../../../../assets/harness/local-inputs.js";
import {
  MAX_IMAGE_BYTES,
  MAX_IMAGE_COUNT,
  MAX_IMAGE_DIMENSION,
  MAX_IMAGE_PIXELS,
  MAX_TOTAL_BYTES,
  canonicalImageMime,
  convertibleMimes,
  imageFileExtensions,
  remoteImagePattern,
  safeInlineImageSource,
  supportedMimes,
} from "../../engines/markdown/attachments";
import type { AsyncConcurrencyGate, ConvertAttachmentImageWorkerOptions } from "../../workers/image/convertImage";
import type { ComposerAttachmentRef } from "./conversationCoreModel";

const DEFAULT_TRANSCODE_TIMEOUT_MS = 30_000;
type ImageWorkerConvertModule = typeof import("../../workers/image/convertImage");
let imageWorkerConvertModulePromise: Promise<ImageWorkerConvertModule> | null = null;

function createLocalConcurrencyGate(limit = 1): AsyncConcurrencyGate {
  const maxConcurrency = Math.max(1, Math.floor(limit));
  let active = 0;
  const waiters: Array<{ readonly grant: () => void }> = [];
  const pump = () => {
    while (active < maxConcurrency && waiters.length > 0) {
      const next = waiters.shift();
      if (next) {
        active += 1;
        next.grant();
      }
    }
  };
  return {
    async run<T>(signal: AbortSignal | undefined, task: () => Promise<T>): Promise<T> {
      if (signal?.aborted) throw abortError("图片转换已取消");
      const release =
        active < maxConcurrency
          ? (() => {
              active += 1;
              let released = false;
              return () => {
                if (released) return;
                released = true;
                active = Math.max(0, active - 1);
                pump();
              };
            })()
          : await new Promise<() => void>((resolve, reject) => {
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
              };
              signal?.addEventListener("abort", onAbort, { once: true });
              waiters.push(entry);
            });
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

const mainThreadTranscodeGate: AsyncConcurrencyGate = createLocalConcurrencyGate(1);

function loadImageWorkerConvertModule(): Promise<ImageWorkerConvertModule> {
  if (!imageWorkerConvertModulePromise) {
    // 弱网环境下动态加载 Worker 分包瞬态失败时立即清空缓存，允许后续重试，绝不永久锁死转码通道。
    imageWorkerConvertModulePromise = import("../../workers/image/convertImage").catch(error => {
      imageWorkerConvertModulePromise = null;
      throw error;
    });
  }
  return imageWorkerConvertModulePromise;
}

declare module "../../../../../assets/harness/channels.js" {
  export function abortError(message?: string): DOMException;
  export function remoteMediaCandidates(path: string): string[];
  export function remoteMediaUrl(path: string): string;
}

declare module "../../../../../assets/harness/local-inputs.js" {
  export function localInputBridge(): DesktopLocalInputsBridge | null;
  export function isLocalInput(entry: unknown): boolean;
  export function validStagedSingleSlot(slot: unknown): boolean;
  export function stagedVideoUrl(entry: unknown, options?: { readonly poster?: boolean }): string | null;
  export function copyLocalInput<T>(entry: T): T;
  export function validateLocalInputs<T>(inputs: readonly T[], options?: { readonly allowStaged?: boolean }): T[];
}

export {
  MAX_IMAGE_DIMENSION,
  MAX_IMAGE_PIXELS,
  canonicalImageMime,
  copyLocalInput,
  desktopImagePattern,
  isLocalInput,
  localInputBridge,
  safeInlineImageSource,
  stagedImageUrl,
  stagedVideoUrl,
  validStagedSingleSlot,
  validateLocalInputs,
};

export const MAX_IMAGE_ATTACHMENTS = MAX_IMAGE_COUNT;
export const MAX_FILE_ATTACHMENTS = 16;
export const MAX_INLINE_IMAGE_BYTES = MAX_IMAGE_BYTES;
export const MAX_INLINE_FILES_TOTAL_BYTES = MAX_TOTAL_BYTES;
export const MAX_STAGED_ENTRIES = 512;

export const SUPPORTED_IMAGE_MIMES = supportedMimes;
// 用户要求增加图片格式；额外格式在客户端解码并转为 PNG，发送和恢复仍使用原生引擎支持的四种格式。（LP-0391 按 6072e9be6 恢复）
export const CONVERTIBLE_IMAGE_MIMES = convertibleMimes;
export const IMAGE_FILE_EXTENSIONS_RE = imageFileExtensions;
export const VIDEO_FILE_EXTENSION_RE = /\.(?:mp4|m4v|webm|mov|ogv|ogg)$/iu;
export const STAGED_SLOT_UUID_RE = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u;
export const STAGED_IMAGE_URL_RE = /^\/api\/(?:desktop\/)?input-files\/[0-9a-f-]{36}\/(?:[0-9]|1[0-5])\/image$/u;
export const STAGED_VIDEO_URL_RE = /^\/api\/input-files\/[0-9a-f-]{36}\/(?:[0-9]|1[0-5])\/video(?:\/poster)?$/u;
export const REMOTE_IMAGE_URL_RE = remoteImagePattern;
export const DESKTOP_RASTER_EXTENSIONS: Readonly<Record<string, string>> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/gif": "gif",
  "image/webp": "webp",
};

export interface InlineLocalFileData {
  readonly path: string;
  readonly data: string;
}

export interface ExtendedComposerAttachmentRef extends ComposerAttachmentRef {
  readonly files?: readonly InlineLocalFileData[];
  readonly directories?: readonly string[];
  readonly source?: string;
  readonly url?: string;
  readonly width?: number;
  readonly height?: number;
  readonly isRemote?: boolean;
  readonly remoteKind?: "remote" | "remote-file" | "remote-folder";
}

export interface RawDesktopLocalInput {
  readonly kind: "file" | "folder" | "staged-image" | "inline" | "image" | "remote" | "remote-file" | "remote-folder";
  readonly name: string;
  readonly size?: number;
  readonly mime?: string;
  readonly path?: string;
  readonly dataUrl?: string;
  readonly url?: string;
  readonly source?: string;
  readonly files?: readonly InlineLocalFileData[];
  readonly directories?: readonly string[];
  readonly width?: number;
  readonly height?: number;
  readonly legacyDesktop?: boolean;
  readonly staged?: { readonly id: string; readonly index: number; readonly entries: number };
}

export interface DesktopLocalInputsBridge {
  readonly pickStaged?: () => Promise<readonly RawDesktopLocalInput[] | null>;
  readonly pickAny?: () => Promise<readonly RawDesktopLocalInput[] | null>;
  readonly pick: (directories?: boolean) => Promise<readonly RawDesktopLocalInput[] | null>;
  readonly paste: () => Promise<readonly RawDesktopLocalInput[] | null>;
  readonly pasteStaged?: (allowStagedImages?: boolean) => Promise<readonly RawDesktopLocalInput[] | null>;
}

export interface PickDesktopInputsResult {
  readonly ok: boolean;
  readonly methodUsed: "pickStaged" | "pickAny" | "pick(false)" | "none";
  readonly attachments: readonly ExtendedComposerAttachmentRef[];
  readonly notice?: string;
}

export interface ClipboardImageValidationResult {
  readonly accepted: readonly File[];
  readonly rejectedReasons: readonly string[];
}

export interface ReadInlineImageResult {
  readonly kind: "inline";
  readonly name: string;
  readonly mime: string;
  readonly dataUrl: string;
  readonly size: number;
  readonly width: number;
  readonly height: number;
}

export interface ThumbnailCandidatesSpec {
  readonly candidates: readonly string[];
  readonly legacyDesktop: boolean;
  readonly crossOrigin: boolean;
  readonly originalSource: string;
}

export function attachmentName(value: unknown, fallback = "图片"): string {
  const name = String(value || "")
    .replace(/[\u0000-\u001f\u007f]/gu, "")
    .trim();
  return name ? name.slice(0, 255) : fallback;
}

export function isImageInputFile(file: { readonly type?: string; readonly name?: string } | null | undefined): boolean {
  const mime = canonicalImageMime(file?.type);
  return SUPPORTED_IMAGE_MIMES.has(mime) || CONVERTIBLE_IMAGE_MIMES.has(mime) || IMAGE_FILE_EXTENSIONS_RE.test(file?.name || "");
}

export function isVideoFileName(name: string | undefined): boolean {
  return typeof name === "string" && VIDEO_FILE_EXTENSION_RE.test(name);
}

export function isValidStagedSlot(slot: RawDesktopLocalInput["staged"] | undefined): boolean {
  return Boolean(
    slot &&
      typeof slot.id === "string" &&
      STAGED_SLOT_UUID_RE.test(slot.id) &&
      Number.isInteger(slot.index) &&
      slot.index >= 0 &&
      slot.index < 16 &&
      Number.isInteger(slot.entries) &&
      slot.entries >= 0 &&
      slot.entries < MAX_STAGED_ENTRIES,
  );
}

export function buildStagedImageUrl(entry: Pick<RawDesktopLocalInput, "staged" | "legacyDesktop">): string | null {
  if (!entry.staged || !isValidStagedSlot(entry.staged) || entry.staged.entries !== 1) return null;
  const prefix = entry.legacyDesktop === true ? "/api/desktop/input-files" : "/api/input-files";
  return `${prefix}/${entry.staged.id}/${entry.staged.index}/image`;
}

export function buildStagedVideoUrl(entry: Pick<RawDesktopLocalInput, "name" | "staged">, poster = false): string | null {
  if (!entry.staged || !isValidStagedSlot(entry.staged) || entry.staged.entries !== 1 || !isVideoFileName(entry.name)) return null;
  return `/api/input-files/${entry.staged.id}/${entry.staged.index}/video${poster ? "/poster" : ""}`;
}

/** 校验文件名片段安全性（同步 local-inputs.js 与服务端 input_files.rs 规则）。 */
export function isSafeAttachmentName(name: string): boolean {
  if (!name || name === "." || name === "..") return false;
  if (new TextEncoder().encode(name).length > 255) return false;
  if (/[. ]$/u.test(name)) return false;
  if (/[\u0000-\u001f\u007f<>:"/\\|?*]/u.test(name)) return false;
  if (/^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\.|$)/iu.test(name)) return false;
  return true;
}

// 按 6072e9be6 恢复（LP-0391）：旧位置 assets/harness/attachments.js:1022-1049
export function detectImageMime(bytes: Uint8Array): string {
  if (
    bytes.length >= 8 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47 &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a
  )
    return "image/png";
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return "image/jpeg";
  const ascii = (len: number) => String.fromCharCode(...bytes.slice(0, len));
  if (bytes.length >= 6 && ["GIF87a", "GIF89a"].includes(ascii(6))) return "image/gif";
  if (bytes.length >= 12 && ascii(4) === "RIFF" && String.fromCharCode(...bytes.slice(8, 12)) === "WEBP") return "image/webp";
  if (bytes.length >= 14 && ascii(2) === "BM") return "image/bmp";
  if (bytes.length >= 6 && bytes[0] === 0 && bytes[1] === 0 && (bytes[2] === 1 || bytes[2] === 2) && bytes[3] === 0 && (bytes[4] || bytes[5]))
    return "image/x-icon";
  if (bytes.length >= 16 && String.fromCharCode(...bytes.slice(4, 8)) === "ftyp") {
    const size = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(0);
    const brands = [String.fromCharCode(...bytes.slice(8, 12))];
    for (let offset = 16; offset + 4 <= Math.min(size || bytes.length, bytes.length, 256); offset += 4)
      brands.push(String.fromCharCode(...bytes.slice(offset, offset + 4)));
    if (brands.some(brand => brand === "avif" || brand === "avis")) return "image/avif";
  }
  return "";
}

export function safeInlineSvgSource(source: unknown): string | null {
  if (typeof source !== "string" || !/^data:image\/svg\+xml;/iu.test(source)) return null;
  return safeInlineImageSource(source, { allowSvg: true });
}

// 按 6072e9be6 恢复（LP-0390）：旧位置 assets/harness/attachments.js:1201-1256
export function blobToDataUrl(blob: Blob, mime: string): Promise<string> {
  if (typeof FileReader !== "function") {
    return blob.arrayBuffer().then(buf => {
      const bytes = new Uint8Array(buf);
      if (bytes.length === 0) throw new Error("无法读取图片");
      let bin = "";
      for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
      return `data:${mime};base64,${btoa(bin)}`;
    });
  }
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error("无法读取图片"));
    reader.onload = () => {
      const encoded = String(reader.result || "").split(",", 2)[1];
      if (!encoded) reject(new Error("无法读取图片"));
      else resolve(`data:${mime};base64,${encoded}`);
    };
    reader.readAsDataURL(blob);
  });
}

export async function decodeInputImage(
  blob: Blob,
): Promise<{ readonly image: unknown; readonly width: number; readonly height: number; readonly close: () => void }> {
  if (typeof createImageBitmap === "function") {
    try {
      const bitmap = await createImageBitmap(blob);
      return { image: bitmap, width: bitmap.width, height: bitmap.height, close: () => bitmap.close() };
    } catch {
      // SVG 等格式在部分客户端不支持 createImageBitmap，继续通过图片元素解码；不插入 SVG/HTML 原文。
    }
  }
  if (typeof Image !== "function") throw new Error("当前客户端无法解码此图片格式，请转换为 PNG 或 JPEG");
  return await new Promise((resolve, reject) => {
    const image = new Image();
    image.onload = () => {
      resolve({
        image,
        width: image.naturalWidth,
        height: image.naturalHeight,
        close: () => {
          image.src = "";
        },
      });
    };
    image.onerror = () => reject(new Error("图片内容损坏，或当前客户端无法解码此格式，请转换为 PNG 或 JPEG"));
    void blobToDataUrl(blob, blob.type || "image/png").then(source => {
      image.src = source;
    }, reject);
  });
}

export function checkImageDimensions({ width, height }: { readonly width: number; readonly height: number }): void {
  if (!width || !height || width > MAX_IMAGE_DIMENSION || height > MAX_IMAGE_DIMENSION || width * height > MAX_IMAGE_PIXELS) {
    throw new Error("图片尺寸过大，最大边不能超过 16384 像素");
  }
}

export async function imageDimensions(blob: Blob): Promise<{ readonly width: number; readonly height: number }> {
  const decoded = await decodeInputImage(blob);
  try {
    checkImageDimensions(decoded);
    return { width: decoded.width, height: decoded.height };
  } finally {
    decoded.close();
  }
}

// 按 6072e9be6 恢复（LP-0391）：旧位置 assets/harness/attachments.js:1258-1332
export async function validateSvgBytes(bytes: Uint8Array, blob: Blob, maxBytes = MAX_INLINE_IMAGE_BYTES): Promise<void> {
  if (bytes.length > maxBytes) throw new Error("SVG 含不支持的脚本、动态内容或外部资源");
  const source = await blobToDataUrl(blob, "image/svg+xml");
  if (!safeInlineSvgSource(source)) throw new Error("SVG 含不支持的脚本、动态内容或外部资源");
  const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  for (const match of text.matchAll(/\b(?:href|xlink:href|src)\s*=\s*(?:"([^"]*)"|'([^']*)')/giu)) {
    const target = (match[1] ?? match[2] ?? "").trim();
    if (!target.startsWith("#") && !safeInlineImageSource(target)) throw new Error("SVG 不能读取外部文件或网络资源");
  }
  for (const match of text.matchAll(/\burl\(\s*([^)]*)\)/giu)) {
    if (
      !String(match[1] || "")
        .trim()
        .replace(/^["']|["']$/gu, "")
        .startsWith("#")
    ) {
      throw new Error("SVG 不能读取外部文件或网络资源");
    }
  }
}

export interface ConvertInputImageOptions {
  readonly enforceInlineLimit?: boolean;
  readonly signal?: AbortSignal;
  readonly timeoutMs?: number;
  readonly scopeKey?: string;
  readonly workerRuntimeOverride?: ConvertAttachmentImageWorkerOptions["runtime"];
}

function runWithTranscodeAbortAndTimeout<T>(signal: AbortSignal | undefined, timeoutMs: number, task: () => Promise<T>): Promise<T> {
  if (signal?.aborted) {
    return Promise.reject(abortError("图片转换已取消"));
  }
  const effectiveTimeoutMs = timeoutMs > 0 ? timeoutMs : DEFAULT_TRANSCODE_TIMEOUT_MS;
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const cleanup = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
    };
    const onAbort = () => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(abortError("图片转换已取消"));
    };
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(new Error("图片转换超时，请稍后重试或转换为 PNG 或 JPEG 后添加"));
    }, effectiveTimeoutMs);
    signal?.addEventListener("abort", onAbort, { once: true });
    void task().then(
      value => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(value);
      },
      error => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(error);
      },
    );
  });
}

/**
 * OPT-031（阶段 4 · 4-3）：非直通图片格式转 PNG。
 * - 非 SVG 可转码栅格图（BMP / AVIF / ICO / CUR 等）优先走 `image.worker` 离线程限并发 `1` 转码；
 * - `image/svg+xml`（依赖主线程 `validateSvgBytes` 与 `<img>` 光栅化）及不支持 `OffscreenCanvas` 的环境走主线程限并发 `1` 信号量队列回退，严格遵守 30s 超时与 `AbortSignal` 取消。
 */
export async function convertInputImage(
  blob: Blob,
  options: ConvertInputImageOptions = {},
): Promise<{ readonly blob: Blob; readonly width: number; readonly height: number }> {
  const { enforceInlineLimit = true, signal, timeoutMs = DEFAULT_TRANSCODE_TIMEOUT_MS, scopeKey, workerRuntimeOverride } = options;
  if (signal?.aborted) throw abortError("图片转换已取消");

  const isSvg = canonicalImageMime(blob.type) === "image/svg+xml";
  if (!isSvg) {
    // 仅非 SVG 栅格图按需动态加载 Worker 模块；若分包网络加载瞬态失败，安全回退至本地主线程限并发 1 队列而不影响 SVG 或主线程回退。
    let imageWorkerModule: ImageWorkerConvertModule | null = null;
    try {
      imageWorkerModule = await loadImageWorkerConvertModule();
    } catch {
      imageWorkerModule = null;
    }
    if (signal?.aborted) throw abortError("图片转换已取消");
    if (imageWorkerModule) {
      const workerConverted = await imageWorkerModule.convertAttachmentImageInWorker(blob, {
        signal,
        timeoutMs,
        scopeKey,
        runtime: workerRuntimeOverride,
      });
      if (workerConverted) {
        if (signal?.aborted) throw abortError("图片转换已取消");
        if (!workerConverted.blob.size || (enforceInlineLimit && workerConverted.blob.size > MAX_INLINE_IMAGE_BYTES)) {
          throw new Error("转换后的图片不能超过 5 MiB");
        }
        const header = new Uint8Array(await workerConverted.blob.slice(0, 16).arrayBuffer());
        if (detectImageMime(header) !== "image/png") {
          throw new Error("图片转换未生成有效 PNG，未添加附件");
        }
        return workerConverted;
      }
    }
  }

  return await mainThreadTranscodeGate.run(signal, () =>
    runWithTranscodeAbortAndTimeout(signal, timeoutMs, async () => {
      const decoded = await decodeInputImage(blob);
      let canvas: HTMLCanvasElement | null = null;
      try {
        if (signal?.aborted) throw abortError("图片转换已取消");
        checkImageDimensions(decoded);
        canvas = typeof document !== "undefined" ? (document.createElement("canvas") as HTMLCanvasElement) : null;
        const context = canvas?.getContext("2d");
        if (!canvas || !context) throw new Error("当前客户端无法转换图片，请转换为 PNG 或 JPEG 后添加");
        canvas.width = decoded.width;
        canvas.height = decoded.height;
        context.drawImage(decoded.image as CanvasImageSource, 0, 0);
        const output = await new Promise<Blob>((resolve, reject) =>
          canvas!.toBlob(value => (value ? resolve(value) : reject(new Error("图片转换失败，请转换为 PNG 或 JPEG 后添加"))), "image/png"),
        );
        if (signal?.aborted) throw abortError("图片转换已取消");
        if (!output.size || (enforceInlineLimit && output.size > MAX_INLINE_IMAGE_BYTES)) throw new Error("转换后的图片不能超过 5 MiB");
        const header = new Uint8Array(await output.slice(0, 16).arrayBuffer());
        if (detectImageMime(header) !== "image/png") throw new Error("图片转换未生成有效 PNG，未添加附件");
        return { blob: output, width: decoded.width, height: decoded.height };
      } finally {
        decoded.close();
        if (canvas) {
          canvas.width = 0;
          canvas.height = 0;
        }
      }
    }),
  );
}

export async function readImageFile(file: unknown, options: ConvertInputImageOptions = {}): Promise<ReadInlineImageResult> {
  if (options.signal?.aborted) throw abortError("图片转换已取消");
  if (!(file instanceof Blob)) throw new Error("请选择图片文件");
  if (file.size <= 0) throw new Error("图片文件为空");
  if (file.size > MAX_INLINE_IMAGE_BYTES) throw new Error("单张图片不能超过 5 MiB");
  const named = file as Blob & { readonly name?: string };
  const headBytes = new Uint8Array(await file.slice(0, 256).arrayBuffer());
  if (options.signal?.aborted) throw abortError("图片转换已取消");
  const declared = canonicalImageMime(file.type);
  let mime = detectImageMime(headBytes);
  if (!mime && (declared === "image/svg+xml" || /\.svg$/iu.test(named.name || ""))) mime = "image/svg+xml";
  if (!SUPPORTED_IMAGE_MIMES.has(mime) && !CONVERTIBLE_IMAGE_MIMES.has(mime)) {
    throw new Error("支持 PNG、JPEG、GIF、WebP、BMP、AVIF、SVG、ICO/CUR，请将其他格式转换后添加");
  }
  if ((SUPPORTED_IMAGE_MIMES.has(declared) || CONVERTIBLE_IMAGE_MIMES.has(declared)) && declared !== mime) {
    throw new Error("图片扩展类型与实际内容不一致");
  }
  let blob: Blob;
  let dimensions: { readonly width: number; readonly height: number };
  if (mime === "image/svg+xml") {
    const bytes = new Uint8Array(await file.arrayBuffer());
    if (options.signal?.aborted) throw abortError("图片转换已取消");
    blob = new Blob([bytes], { type: mime });
    await validateSvgBytes(bytes, blob, MAX_INLINE_IMAGE_BYTES);
  } else {
    blob = file.type === mime ? file : file.slice(0, file.size, mime);
  }
  if (CONVERTIBLE_IMAGE_MIMES.has(mime)) {
    const converted = await convertInputImage(blob, options);
    blob = converted.blob;
    mime = "image/png";
    dimensions = { width: converted.width, height: converted.height };
  } else {
    dimensions = await imageDimensions(blob);
  }
  if (options.signal?.aborted) throw abortError("图片转换已取消");
  return {
    kind: "inline",
    name: attachmentName(named.name, `图片.${mime.split("/")[1]}`),
    mime,
    dataUrl: await blobToDataUrl(blob, mime),
    size: blob.size,
    ...dimensions,
  };
}

function defaultRemoteMediaCandidates(path: string): readonly string[] {
  if (typeof globalThis.location === "undefined") return path ? [path] : [];
  return remoteMediaCandidates(path);
}

function defaultRemoteMediaUrl(path: string): string {
  if (typeof globalThis.location === "undefined") return path;
  return remoteMediaUrl(path);
}

// 按 6072e9be6 恢复（LP-0390 / LP-0117）：旧位置 assets/harness/attachments.js:889-919
export function resolveAttachmentThumbnailCandidates(
  source: string,
  mime = "",
  getRemoteCandidates: (path: string) => readonly string[] = defaultRemoteMediaCandidates,
): ThumbnailCandidatesSpec {
  if (typeof source === "string" && desktopImagePattern.test(source)) {
    const legacyDesktop = source.startsWith("/api/desktop/input-files/");
    const thumbPath = `${source}/thumbnail`;
    if (legacyDesktop) {
      // 旧版桌面专属路径不借用远程线路；点击查看仍使用完整原图地址。（LP-0390 按 6072e9be6 恢复）
      return { candidates: [thumbPath], legacyDesktop: true, crossOrigin: false, originalSource: source };
    }
    return {
      candidates: [...new Set([...getRemoteCandidates(thumbPath), ...getRemoteCandidates(source)])],
      legacyDesktop: false,
      crossOrigin: true,
      originalSource: source,
    };
  }
  if (REMOTE_IMAGE_URL_RE.test(source)) {
    const thumb = mime !== "image/gif" ? `${source}/thumbnail` : source;
    return {
      candidates: [...new Set([...getRemoteCandidates(thumb), ...getRemoteCandidates(source)])],
      legacyDesktop: false,
      crossOrigin: true,
      originalSource: source,
    };
  }
  return { candidates: [source ? defaultRemoteMediaUrl(source) : ""], legacyDesktop: false, crossOrigin: false, originalSource: source };
}

export function loadAttachmentThumbnail(
  image: {
    src?: string;
    crossOrigin?: string;
    originalImageSource?: string;
    attachmentRecovery?: { source: string; candidates: string[]; attempted: Set<string>; failed: boolean };
    onerror?: (() => void) | null;
    getAttribute?: (name: string) => string | null;
    setAttribute?: (name: string, value: string) => void;
  },
  source: string,
  mime = "",
  getRemoteCandidates: (path: string) => readonly string[] = defaultRemoteMediaCandidates,
): void {
  if (image.originalImageSource === source && (image.getAttribute?.("src") || image.src) && image.attachmentRecovery?.failed !== true) return;
  image.originalImageSource = source;
  const spec = resolveAttachmentThumbnailCandidates(source, mime, getRemoteCandidates);
  if (spec.crossOrigin) {
    image.crossOrigin = "anonymous";
    image.setAttribute?.("data-remote-media", source);
  }
  const recovery = { source, candidates: [...spec.candidates], attempted: new Set<string>(), failed: false };
  image.attachmentRecovery = recovery;
  const advance = () => {
    const next = recovery.candidates.find(c => c && !recovery.attempted.has(c));
    if (!next) {
      recovery.failed = true;
      return;
    }
    recovery.attempted.add(next);
    image.src = next;
  };
  image.onerror = spec.legacyDesktop
    ? () => {
        if (image.attachmentRecovery) image.attachmentRecovery.failed = true;
      }
    : () => advance();
  advance();
}

// 按 6072e9be6 恢复（LP-0117）：右键复制图片优先使用原图地址，剥离 /thumbnail 后缀
export function resolveAttachmentOriginalImageSrc(att: ComposerAttachmentRef): string {
  if (att.dataUrl) return att.dataUrl;
  const stagedUrl = buildStagedImageUrl(att);
  if (stagedUrl) return stagedUrl;
  const raw = att.previewUrl || "";
  return raw.endsWith("/thumbnail") ? raw.slice(0, -"/thumbnail".length) : raw;
}

export function resolveStagedVideoPosterCandidates(
  posterPath: string | null | undefined,
  getRemoteCandidates: (path: string) => readonly string[] = defaultRemoteMediaCandidates,
): readonly string[] {
  return posterPath ? [...new Set(getRemoteCandidates(posterPath))] : [];
}

/** 读取当前窗口注入的原生桌面本地输入桥接（禁止跨窗口借用父窗口权限）。 */
export function getDesktopLocalInputsBridge(win: unknown = typeof window !== "undefined" ? window : undefined): DesktopLocalInputsBridge | null {
  if (!win || typeof win !== "object") return null;
  const bridge = (win as { __ELVES_LOCAL_INPUTS__?: unknown }).__ELVES_LOCAL_INPUTS__;
  if (!bridge || typeof bridge !== "object") return null;
  const candidate = bridge as Partial<DesktopLocalInputsBridge>;
  return typeof candidate.pick === "function" && typeof candidate.paste === "function" ? (candidate as DesktopLocalInputsBridge) : null;
}

export function normalizeRawDesktopInput(raw: RawDesktopLocalInput, idPrefix = "att"): ExtendedComposerAttachmentRef | null {
  if (!raw || typeof raw.name !== "string" || !isSafeAttachmentName(raw.name)) return null;
  const stableId =
    raw.staged && isValidStagedSlot(raw.staged)
      ? `${raw.kind}:${raw.staged.id}:${raw.staged.index}:${raw.legacyDesktop === true ? "legacy" : "unified"}`
      : null;
  const uid = stableId ?? `${idPrefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
  const sizeBytes = typeof raw.size === "number" && Number.isSafeInteger(raw.size) && raw.size >= 0 ? raw.size : undefined;

  if (raw.kind === "staged-image" || (raw.kind === "image" && raw.staged)) {
    return {
      id: uid,
      kind: "staged-image",
      name: raw.name,
      mime: raw.mime,
      sizeBytes,
      previewUrl: buildStagedImageUrl(raw) ?? raw.dataUrl ?? undefined,
      staged: raw.staged,
      legacyDesktop: raw.legacyDesktop,
    };
  }
  if (raw.kind === "remote") {
    return {
      id: raw.source || raw.url || uid,
      kind: "image",
      name: raw.name,
      mime: raw.mime,
      sizeBytes,
      previewUrl: raw.url ?? raw.dataUrl,
      source: raw.source,
      url: raw.url,
      isRemote: true,
      remoteKind: "remote",
    };
  }
  if (raw.kind === "inline" || raw.kind === "image") {
    return {
      id: uid,
      kind: "image",
      name: raw.name,
      mime: raw.mime,
      sizeBytes,
      previewUrl: raw.dataUrl,
      dataUrl: raw.dataUrl,
      width: raw.width,
      height: raw.height,
    };
  }
  const isFolder = raw.kind === "folder" || raw.kind === "remote-folder";
  const isVideo = !isFolder && isVideoFileName(raw.name);
  const remoteKind = raw.kind === "remote-folder" || raw.kind === "remote-file" ? raw.kind : undefined;
  return {
    id: uid,
    kind: isFolder ? "folder" : isVideo && !raw.staged ? "video" : "file",
    name: raw.name,
    path: raw.path,
    mime: raw.mime,
    sizeBytes,
    previewUrl: isVideo ? (buildStagedVideoUrl(raw, false) ?? undefined) : undefined,
    posterUrl: isVideo ? (buildStagedVideoUrl(raw, true) ?? undefined) : undefined,
    staged: raw.staged,
    files: raw.files,
    directories: raw.directories,
    source: raw.source,
    isRemote: remoteKind ? true : undefined,
    remoteKind,
  };
}

/** 桌面本地输入桥接统一选取顺序（对齐 attachments.js::chooseLocalInputs，LP-0114 按 6072e9be6 恢复）。 */
export async function pickDesktopLocalInputs(
  bridgeOverride?: DesktopLocalInputsBridge | null,
  options: { readonly allowStaged?: boolean; readonly strictValidate?: boolean } = {},
): Promise<PickDesktopInputsResult> {
  const bridge = bridgeOverride !== undefined ? bridgeOverride : getDesktopLocalInputsBridge();
  if (!bridge) return { ok: false, methodUsed: "none", attachments: [] };

  let methodUsed: PickDesktopInputsResult["methodUsed"] = "pick(false)";
  let rawInputs: readonly RawDesktopLocalInput[] | null = null;
  let notice: string | undefined;

  if (typeof bridge.pickStaged === "function") {
    methodUsed = "pickStaged";
    rawInputs = await bridge.pickStaged();
  } else if (typeof bridge.pickAny === "function") {
    methodUsed = "pickAny";
    rawInputs = await bridge.pickAny();
  } else {
    methodUsed = "pick(false)";
    rawInputs = await bridge.pick(false);
    notice = "此客户端版本只能在窗口中选文件。可拖放或粘贴文件夹，更新 Elves 后可在同一窗口选择。";
  }

  const list = Array.isArray(rawInputs) ? rawInputs : [];
  if (list.length > MAX_FILE_ATTACHMENTS) throw new Error("每条消息最多添加 16 个文件或文件夹");
  const allowStaged = options.allowStaged ?? typeof bridge.pickStaged === "function";
  const standardLocal = list.filter(
    entry =>
      entry &&
      (entry.kind === "file" || entry.kind === "folder") &&
      (options.strictValidate === true || "files" in entry || "directories" in entry || (entry.staged != null && "id" in entry.staged)),
  );
  if (standardLocal.length > 0) validateLocalInputs(standardLocal, { allowStaged });
  const attachments = list
    .map((entry, idx) => normalizeRawDesktopInput(entry, `local-${idx}`))
    .filter((entry): entry is ExtendedComposerAttachmentRef => entry !== null);

  return { ok: true, methodUsed, attachments, ...(notice ? { notice } : {}) };
}

/** 校验剪贴板粘贴或选择的图片文件（MIME 白名单、单图 5 MiB 上限与 8 张数量上限）。 */
export function validatePastedImages(
  files: readonly { readonly name: string; readonly type: string; readonly size: number }[],
  existingImageCount = 0,
): { readonly acceptedIndices: number[]; readonly rejectedReasons: string[] } {
  const acceptedIndices: number[] = [];
  const rejectedReasons: string[] = [];
  let count = existingImageCount;
  for (let i = 0; i < files.length; i += 1) {
    const file = files[i];
    if (!file) continue;
    // 按 6072e9be6 恢复（LP-0299）：旧位置 assets/harness/attachments.js:35-52,1308；JPEG 常见别名（如 image/pjpeg）归一化后再校验
    const mime = canonicalImageMime(file.type);
    if (!SUPPORTED_IMAGE_MIMES.has(mime)) {
      rejectedReasons.push(`${file.name || "图片"} 格式不受支持（仅支持 PNG/JPEG/WebP/GIF）`);
      continue;
    }
    if (file.size > MAX_INLINE_IMAGE_BYTES) {
      rejectedReasons.push(`${file.name || "图片"} 超过 5 MiB 大小限制`);
      continue;
    }
    if (count >= MAX_IMAGE_ATTACHMENTS) {
      rejectedReasons.push(`单条消息最多附加 ${MAX_IMAGE_ATTACHMENTS} 张图片`);
      continue;
    }
    count += 1;
    acceptedIndices.push(i);
  }
  return { acceptedIndices, rejectedReasons };
}

/** 将浏览器拖放/选择的 FileList 转换为标准化附件对象（图片读取 DataURL/ObjectURL，视频标注 video，其余标注 file/folder）。 */
export function buildAttachmentsFromBrowserFiles(
  files: readonly File[],
  options: { readonly existingCount?: number; readonly createObjectUrl?: (file: File) => string } = {},
): { readonly attachments: ExtendedComposerAttachmentRef[]; readonly errors: string[] } {
  const attachments: ExtendedComposerAttachmentRef[] = [];
  const errors: string[] = [];
  const makeUrl =
    options.createObjectUrl ?? ((file: File) => (typeof URL !== "undefined" && typeof URL.createObjectURL === "function" ? URL.createObjectURL(file) : ""));
  let totalFiles = options.existingCount ?? 0;
  for (let i = 0; i < files.length; i += 1) {
    const file = files[i];
    if (!file) continue;
    if (totalFiles >= MAX_FILE_ATTACHMENTS) {
      errors.push(`单条消息最多添加 ${MAX_FILE_ATTACHMENTS} 个附件`);
      break;
    }
    const name = file.name || `attachment-${i + 1}`;
    const mime = canonicalImageMime(file.type);
    const uid = `drop-${Date.now().toString(36)}-${i}`;
    if (SUPPORTED_IMAGE_MIMES.has(mime)) {
      if (file.size > MAX_INLINE_IMAGE_BYTES) {
        errors.push(`${name} 超过 5 MiB 图片大小限制`);
        continue;
      }
      attachments.push({ id: uid, kind: "image", name, mime, sizeBytes: file.size, previewUrl: makeUrl(file) || undefined });
      totalFiles += 1;
    } else if (isVideoFileName(name) || mime.startsWith("video/")) {
      attachments.push({ id: uid, kind: "video", name, mime, sizeBytes: file.size, previewUrl: makeUrl(file) || undefined });
      totalFiles += 1;
    } else {
      const webkitRelative = (file as File & { webkitRelativePath?: string }).webkitRelativePath;
      const isDir = file.size === 0 && !mime && Boolean(webkitRelative?.endsWith("/"));
      attachments.push({ id: uid, kind: isDir ? "folder" : "file", name, path: webkitRelative || undefined, mime, sizeBytes: file.size });
      totalFiles += 1;
    }
  }
  return { attachments, errors };
}

export interface MediaPreviewRect {
  readonly left: number;
  readonly right: number;
  readonly top: number;
  readonly bottom: number;
}

/** 媒体预览弹窗内容外点击关闭判定（对齐 attachments.js:218,266,282）。 */
export function isClickOutsideTransformedMedia(
  clientX: number,
  clientY: number,
  contentRect: MediaPreviewRect,
  viewport: { readonly width: number; readonly height: number },
): boolean {
  const visibleLeft = Math.max(0, contentRect.left);
  const visibleRight = Math.min(viewport.width, contentRect.right);
  const visibleTop = Math.max(0, contentRect.top);
  const visibleBottom = Math.min(viewport.height, contentRect.bottom);
  if (visibleRight <= visibleLeft || visibleBottom <= visibleTop) return true;
  return clientX < visibleLeft || clientX > visibleRight || clientY < visibleTop || clientY > visibleBottom;
}

/** 关闭文档中全部打开态统一媒体预览弹窗（按 [open] 遍历，避免旧闭合节点遮蔽新弹窗）。 */
export function closeAllOpenMediaPreviewDialogs(root: ParentNode | null | undefined = typeof document !== "undefined" ? document : null): number {
  if (!root || typeof root.querySelectorAll !== "function") return 0;
  let closed = 0;
  for (const dialog of Array.from(root.querySelectorAll<HTMLDialogElement>("dialog.media-preview-dialog[open], [data-role='media-preview-dialog'][open]"))) {
    try {
      if (typeof dialog.close === "function") dialog.close();
      else dialog.removeAttribute("open");
      closed += 1;
    } catch {
      dialog.removeAttribute("open");
    }
  }
  return closed;
}
