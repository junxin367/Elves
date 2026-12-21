// Elves 输入区附件基础策略、计数校验、超长粘贴文本折叠与展示规格纯逻辑模块（拆自 composerAttachments.ts）：
// 复用 assets/harness/transfer-inputs.js、assets/harness/format.js 与 localInputsBridge.ts，严禁复刻底层校验。

import { encodeBase64Bytes, formatByteSize } from "../../../../../assets/harness/format.js";
import { stageTransferredInputs } from "../../../../../assets/harness/transfer-inputs.js";
import { LONG_PASTE_TEXT_THRESHOLD } from "../../engines/markdown/attachments";
import type { ComposerAttachmentRef } from "./conversationCoreModel";
import {
  type ExtendedComposerAttachmentRef,
  MAX_FILE_ATTACHMENTS,
  MAX_IMAGE_ATTACHMENTS,
  MAX_INLINE_FILES_TOTAL_BYTES,
  MAX_STAGED_ENTRIES,
  type ReadInlineImageResult,
  SUPPORTED_IMAGE_MIMES,
  canonicalImageMime,
  isVideoFileName,
  validateLocalInputs,
} from "./localInputsBridge";

declare module "../../../../../assets/harness/format.js" {
  export function encodeBase64Bytes(bytes: Uint8Array): string;
}

declare module "../../../../../assets/harness/transfer-inputs.js" {
  export function stageTransferredInputs(
    manifest: readonly unknown[],
    blobs: readonly Blob[],
    signal?: AbortSignal,
    options?: { readonly endpoint?: string },
  ): Promise<
    {
      readonly kind: "file" | "folder";
      readonly name: string;
      readonly size: number;
      readonly staged: { readonly id: string; readonly index: number; readonly entries: number };
    }[]
  >;
}

// 用户要求 Codex/Claude/Antigravity 单条固定最多 8 张；添加、粘贴、拖拽与草稿/队列恢复共用此值，并与 Rust MAX_INPUT_IMAGE_COUNT 同步。
export const MAX_COMPOSER_IMAGE_COUNT = MAX_IMAGE_ATTACHMENTS;
// 用户要求参考 Codex App（26.1215.5372.0，KO = 5e3）将超长粘贴文本自动折叠为文件附件，避免大段日志或代码卡顿编辑框；
// 复用 LONG_PASTE_TEXT_THRESHOLD 作为单一真源（按 JS 字符串长度 text.length >= 5000 判断），且保持统一 pasted-text-N.txt（不转 .md）。
export const PASTED_TEXT_FOLD_THRESHOLD_CHARS = LONG_PASTE_TEXT_THRESHOLD;
// 用户要求增加图片格式；额外格式在客户端解码并转为 PNG，发送和恢复仍使用原生引擎支持的四种格式。
export const EXTRA_DECODABLE_IMAGE_MIMES = new Set(["image/bmp", "image/x-ms-bmp", "image/avif", "image/tiff", "image/svg+xml", "image/heic", "image/heif"]);
export const PREVIEW_ONLY_ICO_MIMES = new Set(["image/x-icon", "image/vnd.microsoft.icon"]);

export type StageTransferredInputsFn = typeof stageTransferredInputs;
export type AttachmentFetchFn = (
  url: string,
  init?: RequestInit,
) => Promise<{ readonly ok: boolean; readonly status?: number; readonly headers: { get(name: string): string | null }; blob?: () => Promise<Blob> }>;

export interface AttachmentStageOptions {
  readonly existingCount?: number;
  readonly existingAttachments?: readonly ExtendedComposerAttachmentRef[];
  readonly staged?: boolean;
  readonly allowStaged?: boolean;
  readonly unifiedStagedInputs?: boolean;
  readonly desktopStagedSupported?: boolean;
  readonly allowDesktopImages?: boolean;
  readonly classifyImages?: boolean;
  readonly canStageImages?: boolean;
  readonly isDisabled?: boolean;
  readonly isLocked?: boolean;
  readonly removableRemote?: boolean;
  readonly isReading?: boolean;
  readonly isCurrent?: () => boolean;
  readonly signal?: AbortSignal;
  readonly stageTransferredInputsImpl?: StageTransferredInputsFn;
  readonly fetchImpl?: AttachmentFetchFn;
}

export interface StagedInputCapabilities {
  readonly unifiedStagedInputs?: boolean;
  readonly desktopCodexImageInput?: boolean;
}

export interface FoldPastedTextOptions {
  readonly allowFileInputs?: boolean;
  readonly existingAttachments?: readonly ExtendedComposerAttachmentRef[];
  readonly unifiedStagedInputs?: boolean;
  readonly desktopStagedSupported?: boolean;
  readonly isReading?: boolean;
  readonly isLocked?: boolean;
  readonly isDisabled?: boolean;
  readonly isStillCurrent?: () => boolean;
  readonly signal?: AbortSignal;
  readonly stageTransferredInputsImpl?: StageTransferredInputsFn;
}

export interface FoldPastedTextResult {
  readonly handled: boolean;
  readonly attachment?: ExtendedComposerAttachmentRef;
  readonly notice?: string;
  readonly error?: string;
  readonly aborted?: boolean;
}

export interface AttachmentTileSpec {
  readonly stableKey: string;
  readonly tileSizePx: 80 | 40;
  readonly iconKind: "image" | "video" | "folder" | "file";
  readonly showCaptionBelow: boolean;
  readonly showHoverTitleInTranscript: boolean;
}

export interface DroppedTransferRawInput {
  readonly kind: "file" | "folder";
  readonly name: string;
  readonly size: number;
  readonly files?: readonly { readonly path: string; readonly size?: number; readonly data?: string }[];
  readonly directories?: readonly string[];
  readonly staged?: { readonly id: string; readonly index: number; readonly entries: number };
}

export interface DroppedTransferReadResult {
  readonly attachments: readonly ExtendedComposerAttachmentRef[];
  readonly rawInputs: readonly DroppedTransferRawInput[];
  readonly blobs: readonly Blob[];
  readonly errors: readonly string[];
}

/** 校验图片 MIME 是否放行（对齐 attachments.js:32,35-52,1182；LP-0299）：预览放行 ICO，别名先归一化。 */
export function isAcceptedImageMime(mime: string | undefined, options: { readonly allowExtraDecodable?: boolean; readonly allowIco?: boolean } = {}): boolean {
  const normalized = canonicalImageMime(mime);
  if (!normalized) return false;
  if (SUPPORTED_IMAGE_MIMES.has(normalized)) return true;
  if (options.allowExtraDecodable && EXTRA_DECODABLE_IMAGE_MIMES.has(normalized)) return true;
  if (options.allowIco && PREVIEW_ONLY_ICO_MIMES.has(normalized)) return true;
  return false;
}

/** 用户要求全端全实例统一暂存架构：新后端声明 unifiedStagedInputs 时统一走流式暂存；旧后端回退 desktopCodexImageInput。 */
export function supportsUnifiedStagedImageInput(capabilities: StagedInputCapabilities | null | undefined, backend = "codex"): boolean {
  if (!capabilities) return false;
  return capabilities.unifiedStagedInputs === true || (backend === "codex" && capabilities.desktopCodexImageInput === true);
}

export function isFileEntry(entry: ExtendedComposerAttachmentRef): boolean {
  return (
    entry.kind === "file" || entry.kind === "folder" || entry.kind === "video" || entry.remoteKind === "remote-file" || entry.remoteKind === "remote-folder"
  );
}

export function isQueuedFileEntry(entry: ExtendedComposerAttachmentRef): boolean {
  return entry.remoteKind === "remote-file" || entry.remoteKind === "remote-folder";
}

export function isInlineImageEntry(entry: ExtendedComposerAttachmentRef): boolean {
  return entry.kind === "image" && entry.isRemote !== true && entry.remoteKind !== "remote";
}

export function toInlineImageAttachment(read: ReadInlineImageResult, id: string): ExtendedComposerAttachmentRef {
  return {
    id,
    kind: "image",
    name: read.name,
    mime: read.mime,
    sizeBytes: read.size,
    previewUrl: read.dataUrl,
    dataUrl: read.dataUrl,
    width: read.width,
    height: read.height,
  };
}

function toValidateLocalInputShape(entry: ExtendedComposerAttachmentRef) {
  const kind: "file" | "folder" = entry.kind === "folder" ? "folder" : "file";
  const size = typeof entry.sizeBytes === "number" ? entry.sizeBytes : 0;
  if (entry.staged) return { kind, name: entry.name, size, staged: { ...entry.staged } };
  return {
    kind,
    name: entry.name,
    size,
    files: entry.files ? entry.files.map(f => ({ path: f.path, data: f.data })) : [],
    directories: entry.directories ? [...entry.directories] : [],
  };
}

// 按 6072e9be6 恢复（LP-0114 / LP-0392）：旧位置 assets/harness/attachments.js:1347-1358,1658-1666
export function countAttachmentEntries(
  list: readonly ExtendedComposerAttachmentRef[],
  extraInputs: readonly ExtendedComposerAttachmentRef[] = [],
): { readonly localFiles: readonly ExtendedComposerAttachmentRef[]; readonly rootCount: number; readonly entryCount: number } {
  const localFiles = [...list.filter(entry => isFileEntry(entry) && !isQueuedFileEntry(entry)), ...extraInputs];
  const queuedFiles = list.filter(isQueuedFileEntry);
  const rootCount = localFiles.length + queuedFiles.length;
  const localEntries = localFiles.reduce(
    (count, entry) => count + 1 + (entry.staged?.entries ?? (entry.files?.length || 0) + (entry.directories?.length || 0)),
    0,
  );
  return { localFiles, rootCount, entryCount: localEntries + queuedFiles.length * 2 };
}

export function validateAttachmentBatch(
  existing: readonly ExtendedComposerAttachmentRef[],
  inputs: readonly ExtendedComposerAttachmentRef[],
  images: readonly ExtendedComposerAttachmentRef[],
  options: { readonly allowStaged?: boolean } = {},
): void {
  const { localFiles, rootCount, entryCount } = countAttachmentEntries(existing, inputs);
  if (rootCount > MAX_FILE_ATTACHMENTS) throw new Error("每条消息最多添加 16 个文件或文件夹");
  if (entryCount > MAX_STAGED_ENTRIES) throw new Error("每条消息最多包含 512 个文件和目录项");
  const validatable = localFiles.filter(entry => entry.staged != null || entry.files !== undefined || entry.directories !== undefined);
  if (validatable.length > 0) {
    validateLocalInputs(validatable.map(toValidateLocalInputShape), {
      allowStaged: validatable.some(entry => entry.staged != null) && options.allowStaged !== false,
    });
  }
  if (existing.filter(entry => !isFileEntry(entry)).length + images.length > MAX_COMPOSER_IMAGE_COUNT) {
    throw new Error(`每条消息最多添加 ${MAX_COMPOSER_IMAGE_COUNT} 张图片`);
  }
  const totalInlineBytes = [...existing, ...images].reduce((sum, entry) => sum + (isInlineImageEntry(entry) ? (entry.sizeBytes ?? 0) : 0), 0);
  if (totalInlineBytes > MAX_INLINE_FILES_TOTAL_BYTES) throw new Error("图片总大小不能超过 12 MiB");
}

export function shouldFoldPastedText(
  text: string,
  options: {
    readonly allowFileInputs?: boolean;
    readonly existingAttachments?: readonly ExtendedComposerAttachmentRef[];
    readonly isReading?: boolean;
    readonly isLocked?: boolean;
    readonly isDisabled?: boolean;
  } = {},
): boolean {
  if (options.allowFileInputs === false || options.isDisabled || options.isLocked || options.isReading) return false;
  if (typeof text !== "string" || text.length < PASTED_TEXT_FOLD_THRESHOLD_CHARS) return false;
  if (options.existingAttachments) {
    const { rootCount, entryCount } = countAttachmentEntries(options.existingAttachments);
    if (rootCount >= MAX_FILE_ATTACHMENTS || entryCount + 2 > MAX_STAGED_ENTRIES) return false;
  }
  return true;
}

export function nextPastedTextFileName(existingAttachments: readonly ComposerAttachmentRef[] = []): string {
  const used = new Set(existingAttachments.map(item => item.name.toLowerCase()));
  for (let index = 1; index <= 999; index += 1) {
    const candidate = `pasted-text-${index}.txt`;
    if (!used.has(candidate)) return candidate;
  }
  return `pasted-text-${Date.now().toString(36)}.txt`;
}

function buildInlinePastedTextAttachment(fileName: string, bytes: Uint8Array): ExtendedComposerAttachmentRef {
  return {
    id: `pasted-txt-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
    kind: "file",
    name: fileName,
    mime: "text/plain",
    sizeBytes: bytes.length,
    files: [{ path: fileName, data: encodeBase64Bytes(bytes) }],
    directories: [],
  };
}

/** 同步超长粘贴文本自动折叠（LP-0114 / LP-0394 按 6072e9be6 恢复）：补齐内联文本 base64 正文载荷与读取中防重入校验。 */
export function foldPastedTextToAttachment(rawText: string, options: FoldPastedTextOptions = {}): FoldPastedTextResult {
  if (typeof rawText === "string" && rawText.length >= PASTED_TEXT_FOLD_THRESHOLD_CHARS && options.allowFileInputs !== false && options.isReading) {
    return { handled: true, error: "附件正在读取，请稍后再粘贴长文本" };
  }
  if (!shouldFoldPastedText(rawText, { allowFileInputs: options.allowFileInputs, isDisabled: options.isDisabled, isLocked: options.isLocked })) {
    return { handled: false };
  }
  if (options.isStillCurrent && !options.isStillCurrent()) return { handled: true, aborted: true };
  const existing = options.existingAttachments ?? [];
  const { rootCount, entryCount } = countAttachmentEntries(existing);
  if (rootCount >= MAX_FILE_ATTACHMENTS) return { handled: true, error: `单条消息最多添加 ${MAX_FILE_ATTACHMENTS} 个附件` };
  if (entryCount + 2 > MAX_STAGED_ENTRIES) return { handled: false };
  const bytes = new TextEncoder().encode(rawText);
  if (!options.unifiedStagedInputs && bytes.length > MAX_INLINE_FILES_TOTAL_BYTES) {
    return { handled: true, error: `粘贴文本过大（${formatByteSize(bytes.length)}），超出 12 MiB 内联上限` };
  }
  const fileName = nextPastedTextFileName(existing);
  return {
    handled: true,
    attachment: buildInlinePastedTextAttachment(fileName, bytes),
    notice: `已将超长粘贴文本（${formatByteSize(bytes.length)}）折叠为附件 ${fileName}`,
  };
}

/** 异步超长粘贴文本自动折叠（对齐 attachments.js:2045-2102，LP-0114 / LP-0394 按 6072e9be6 恢复）。 */
export async function foldPastedTextAsync(rawText: string, options: FoldPastedTextOptions = {}): Promise<FoldPastedTextResult> {
  if (typeof rawText === "string" && rawText.length >= PASTED_TEXT_FOLD_THRESHOLD_CHARS && options.allowFileInputs !== false && options.isReading) {
    return { handled: true, error: "附件正在读取，请稍后再粘贴长文本" };
  }
  const existing = options.existingAttachments ?? [];
  if (
    !shouldFoldPastedText(rawText, {
      allowFileInputs: options.allowFileInputs,
      existingAttachments: existing,
      isDisabled: options.isDisabled,
      isLocked: options.isLocked,
    })
  ) {
    return { handled: false };
  }
  const bytes = new TextEncoder().encode(rawText);
  const fileName = nextPastedTextFileName(existing);
  const useStagedFiles = Boolean(options.unifiedStagedInputs || options.desktopStagedSupported);
  if (!useStagedFiles && bytes.length > MAX_INLINE_FILES_TOTAL_BYTES) {
    return { handled: true, error: "粘贴文本超过 12 MiB 内联附件上限，未能折叠为附件" };
  }
  try {
    let attachment: ExtendedComposerAttachmentRef;
    if (useStagedFiles) {
      const stageFn = options.stageTransferredInputsImpl ?? stageTransferredInputs;
      const endpoint = options.unifiedStagedInputs ? "/api/input-files" : "/api/desktop/input-files";
      const [staged] = await stageFn(
        [{ kind: "file", name: fileName, size: bytes.length, files: [{ path: fileName, size: bytes.length }], directories: [] }],
        [new Blob([bytes], { type: "text/plain;charset=utf-8" })],
        options.signal,
        { endpoint },
      );
      if (options.isStillCurrent && !options.isStillCurrent()) return { handled: true, aborted: true };
      if (!staged) throw new Error("暂存文件回执不完整，请重试");
      attachment = {
        id: `staged-file:${staged.staged.id}:${staged.staged.index}`,
        kind: "file",
        name: staged.name,
        mime: "text/plain",
        sizeBytes: staged.size,
        staged: staged.staged,
      };
    } else {
      attachment = buildInlinePastedTextAttachment(fileName, bytes);
    }
    validateAttachmentBatch(existing, [attachment], [], { allowStaged: useStagedFiles });
    return { handled: true, attachment, notice: `已将超长粘贴文本（${formatByteSize(bytes.length)}）折叠为附件 ${fileName}` };
  } catch (error) {
    if ((options.isStillCurrent && !options.isStillCurrent()) || (error instanceof Error && error.name === "AbortError"))
      return { handled: true, aborted: true };
    return { handled: true, error: error instanceof Error && error.message ? error.message : "无法折叠长文本为文件附件，请重试" };
  }
}

/** 解析编辑区与正文附件展示元数据（对齐 attachments.js:1414,1528,1698,1724,1761）。 */
export function resolveAttachmentTileSpec(attachment: ComposerAttachmentRef, isMobile = false): AttachmentTileSpec {
  const isImage = attachment.kind === "image" || attachment.kind === "staged-image";
  const isVideo = attachment.kind === "video" || isVideoFileName(attachment.name);
  const isFolder = attachment.kind === "folder";
  const stableKey = attachment.staged
    ? `staged:${attachment.staged.id}:${attachment.staged.index}:${attachment.legacyDesktop === true ? "legacy" : "unified"}`
    : `${attachment.kind}:${attachment.path || attachment.name}:${attachment.sizeBytes ?? 0}:${attachment.id}`;
  return {
    stableKey,
    tileSizePx: isMobile ? 40 : 80,
    iconKind: isImage ? "image" : isVideo ? "video" : isFolder ? "folder" : "file",
    showCaptionBelow: !isImage,
    showHoverTitleInTranscript: false,
  };
}

function readAttachmentPayloadSize(entry: Readonly<Record<string, unknown>>): number | undefined {
  const raw = typeof entry.sizeBytes === "number" ? entry.sizeBytes : entry.size;
  return typeof raw === "number" && Number.isSafeInteger(raw) && raw >= 0 ? raw : undefined;
}

function readStagedSlotPayload(raw: unknown): { readonly id: string; readonly index: number; readonly entries: number } | null {
  if (!raw || typeof raw !== "object") return null;
  const slot = raw as Readonly<Record<string, unknown>>;
  if (typeof slot.id !== "string" || !Number.isInteger(slot.index) || !Number.isInteger(slot.entries)) return null;
  return { id: slot.id, index: slot.index as number, entries: slot.entries as number };
}

/**
 * 将输入区草稿 `attachments` 序列化为服务端 `/api/action/*` 接收的 `payload.images` 数组（单源口径）：
 * - 严格对齐 Rust `desktop_images.rs::Image` 与 `http_api/validation.rs::validate_input_images_inner` 的字段白名单
 *   （`#[serde(deny_unknown_fields)]`），剔除前端 UI 字段（`id`/`kind`/`previewUrl`/`sizeBytes`/`legacyDesktop` 等）；
 * - 兼容新版 `sizeBytes` / `kind: "image"` 与撤回/旧草稿 `size` / `kind: "inline"`，排除远程只读占位图；
 * - 供 `composerController.ts` 的 `buildSubmitPayload` 与 `matchingDraft` 共用，防止发送载荷与草稿清理核对漂移。
 */
export function serializeComposerImagesPayload(attachments: readonly unknown[] | null | undefined): readonly Record<string, unknown>[] {
  if (!Array.isArray(attachments) || attachments.length === 0) return [];
  const out: Record<string, unknown>[] = [];
  for (const raw of attachments) {
    if (!raw || typeof raw !== "object") continue;
    const entry = raw as Readonly<Record<string, unknown>>;
    const kind = entry.kind;
    if (entry.isRemote === true || entry.remoteKind === "remote" || kind === "remote") continue;
    if (kind !== "staged-image" && kind !== "image" && kind !== "inline") continue;
    const name = typeof entry.name === "string" ? entry.name : "";
    const mime = typeof entry.mime === "string" ? entry.mime : "";
    const size = readAttachmentPayloadSize(entry);
    const staged = readStagedSlotPayload(entry.staged);
    if (staged) {
      out.push({ name, mime, ...(size !== undefined ? { size } : {}), staged });
      continue;
    }
    if (typeof entry.dataUrl === "string" && entry.dataUrl.length > 0) {
      out.push({ name, mime, dataUrl: entry.dataUrl, ...(size !== undefined ? { size } : {}) });
    }
  }
  return out;
}

/**
 * 将输入区草稿 `attachments` 序列化为服务端 `/api/action/*` 接收的 `payload.files` 数组（单源口径）：
 * - 严格对齐 Rust `input_files.rs::StagedInput` 与 `Input<InputFile>` 的 `#[serde(deny_unknown_fields)]` 契约，
 *   剔除前端 UI 字段并将 `video` 归并回 `"file"`；
 * - 仅输出含有效暂存槽位（`staged`）或内联正文（`files`）的本地文件/文件夹，排除排队远程只读占位项。
 */
export function serializeComposerFilesPayload(attachments: readonly unknown[] | null | undefined): readonly Record<string, unknown>[] {
  if (!Array.isArray(attachments) || attachments.length === 0) return [];
  const out: Record<string, unknown>[] = [];
  for (const raw of attachments) {
    if (!raw || typeof raw !== "object") continue;
    const entry = raw as Readonly<Record<string, unknown>>;
    const kind = entry.kind;
    if (
      entry.isRemote === true ||
      entry.remoteKind === "remote-file" ||
      entry.remoteKind === "remote-folder" ||
      kind === "remote-file" ||
      kind === "remote-folder"
    ) {
      continue;
    }
    if (kind !== "file" && kind !== "folder" && kind !== "video") continue;
    const normalizedKind = kind === "folder" ? "folder" : "file";
    const name = typeof entry.name === "string" ? entry.name : "";
    const size = readAttachmentPayloadSize(entry);
    const staged = readStagedSlotPayload(entry.staged);
    if (staged) {
      out.push({ kind: normalizedKind, name, ...(size !== undefined ? { size } : {}), staged });
      continue;
    }
    if (Array.isArray(entry.files)) {
      const files = entry.files
        .filter((f): f is Readonly<Record<string, unknown>> => Boolean(f && typeof f === "object"))
        .map(f => ({ path: typeof f.path === "string" ? f.path : "", data: typeof f.data === "string" ? f.data : "" }));
      const directories = Array.isArray(entry.directories) ? entry.directories.filter((d): d is string => typeof d === "string") : [];
      out.push({
        kind: normalizedKind,
        name,
        ...(size !== undefined ? { size } : {}),
        files,
        directories,
      });
    }
  }
  return out;
}
