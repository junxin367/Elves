// 桌面本地输入桥接（window.__ELVES_LOCAL_INPUTS__）与浏览器文件/目录拖放、剪贴板图片校验纯 TS 模块。
// 对齐 assets/harness/local-inputs.js 与 assets/harness/attachments.js 降级顺序与安全上限。

import type { ComposerAttachmentRef } from "./conversationCoreModel";

export const MAX_IMAGE_ATTACHMENTS = 8;
export const MAX_FILE_ATTACHMENTS = 16;
export const MAX_INLINE_IMAGE_BYTES = 5 * 1024 * 1024;
export const MAX_INLINE_FILES_TOTAL_BYTES = 12 * 1024 * 1024;
export const MAX_STAGED_ENTRIES = 512;

export const SUPPORTED_IMAGE_MIMES = new Set(["image/png", "image/jpeg", "image/webp", "image/gif"]);
export const VIDEO_FILE_EXTENSION_RE = /\.(?:mp4|m4v|webm|mov|ogv|ogg)$/iu;
export const STAGED_SLOT_UUID_RE = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u;
export const STAGED_IMAGE_URL_RE = /^\/api\/(?:desktop\/)?input-files\/[0-9a-f-]{36}\/(?:[0-9]|1[0-5])\/image$/u;
export const STAGED_VIDEO_URL_RE = /^\/api\/input-files\/[0-9a-f-]{36}\/(?:[0-9]|1[0-5])\/video(?:\/poster)?$/u;

export interface RawDesktopLocalInput {
  readonly kind: "file" | "folder" | "staged-image" | "inline" | "image";
  readonly name: string;
  readonly size?: number;
  readonly mime?: string;
  readonly path?: string;
  readonly dataUrl?: string;
  readonly legacyDesktop?: boolean;
  readonly staged?: {
    readonly id: string;
    readonly index: number;
    readonly entries: number;
  };
}

export interface DesktopLocalInputsBridge {
  readonly pickStaged?: () => Promise<readonly RawDesktopLocalInput[] | null>;
  readonly pickAny?: () => Promise<readonly RawDesktopLocalInput[] | null>;
  readonly pick: (directories?: boolean) => Promise<readonly RawDesktopLocalInput[] | null>;
  readonly paste: () => Promise<readonly RawDesktopLocalInput[] | null>;
}

export interface PickDesktopInputsResult {
  readonly ok: boolean;
  readonly methodUsed: "pickStaged" | "pickAny" | "pick(false)" | "none";
  readonly attachments: readonly ComposerAttachmentRef[];
  readonly notice?: string;
}

export interface ClipboardImageValidationResult {
  readonly accepted: readonly File[];
  readonly rejectedReasons: readonly string[];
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

/** 读取当前窗口注入的原生桌面本地输入桥接（禁止跨窗口借用父窗口权限）。 */
export function getDesktopLocalInputsBridge(win: unknown = typeof window !== "undefined" ? window : undefined): DesktopLocalInputsBridge | null {
  if (!win || typeof win !== "object") return null;
  const bridge = (win as { __ELVES_LOCAL_INPUTS__?: unknown }).__ELVES_LOCAL_INPUTS__;
  if (!bridge || typeof bridge !== "object") return null;
  const candidate = bridge as Partial<DesktopLocalInputsBridge>;
  if (typeof candidate.pick === "function" && typeof candidate.paste === "function") {
    return candidate as DesktopLocalInputsBridge;
  }
  return null;
}

export function normalizeRawDesktopInput(raw: RawDesktopLocalInput, idPrefix = "att"): ComposerAttachmentRef | null {
  if (!raw || typeof raw.name !== "string" || !isSafeAttachmentName(raw.name)) return null;
  const uid = `${idPrefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
  const sizeBytes = typeof raw.size === "number" && Number.isSafeInteger(raw.size) && raw.size >= 0 ? raw.size : undefined;

  if (raw.kind === "staged-image" || (raw.kind === "image" && raw.staged)) {
    const previewUrl = buildStagedImageUrl(raw) ?? raw.dataUrl;
    return {
      id: uid,
      kind: "staged-image",
      name: raw.name,
      mime: raw.mime,
      sizeBytes,
      previewUrl: previewUrl ?? undefined,
      staged: raw.staged,
      legacyDesktop: raw.legacyDesktop,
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
    };
  }

  if (raw.kind === "folder") {
    return {
      id: uid,
      kind: "folder",
      name: raw.name,
      path: raw.path,
      sizeBytes,
      staged: raw.staged,
    };
  }

  if (isVideoFileName(raw.name)) {
    return {
      id: uid,
      kind: "video",
      name: raw.name,
      path: raw.path,
      mime: raw.mime,
      sizeBytes,
      previewUrl: buildStagedVideoUrl(raw, false) ?? undefined,
      posterUrl: buildStagedVideoUrl(raw, true) ?? undefined,
      staged: raw.staged,
    };
  }

  return {
    id: uid,
    kind: "file",
    name: raw.name,
    path: raw.path,
    mime: raw.mime,
    sizeBytes,
    staged: raw.staged,
  };
}

/**
 * 桌面本地输入桥接统一选取顺序（对齐 attachments.js::chooseLocalInputs）：
 * 严格按 `pickStaged()` → `pickAny()` → `pick(false)` 顺序降级；
 * 仅当回退到旧版 `pick(false)` 时附带旧客户端降级提示文案。
 */
export async function pickDesktopLocalInputs(bridgeOverride?: DesktopLocalInputsBridge | null): Promise<PickDesktopInputsResult> {
  const bridge = bridgeOverride !== undefined ? bridgeOverride : getDesktopLocalInputsBridge();
  if (!bridge) {
    return { ok: false, methodUsed: "none", attachments: [] };
  }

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

  const normalized = (Array.isArray(rawInputs) ? rawInputs : [])
    .map((entry, idx) => normalizeRawDesktopInput(entry, `local-${idx}`))
    .filter((entry): entry is ComposerAttachmentRef => entry !== null);

  return { ok: true, methodUsed, attachments: normalized, ...(notice ? { notice } : {}) };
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
    const mime = (file.type || "").toLowerCase();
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
): { readonly attachments: ComposerAttachmentRef[]; readonly errors: string[] } {
  const attachments: ComposerAttachmentRef[] = [];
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
    const mime = (file.type || "").toLowerCase();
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
