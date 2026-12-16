// Elves 输入区附件策略与超长粘贴折叠纯逻辑模块（对齐原 assets/harness/attachments.js）：
// 复用 assets/harness/transfer-inputs.js 与 localInputsBridge.ts，严禁复刻底层校验。

import { formatByteSize } from "../../../../../assets/harness/format.js";
import { captureTransferInputs, hasTransferFiles } from "../../../../../assets/harness/transfer-inputs.js";
import type { ComposerAttachmentRef } from "./conversationCoreModel";
import {
  MAX_FILE_ATTACHMENTS,
  MAX_IMAGE_ATTACHMENTS,
  MAX_INLINE_FILES_TOTAL_BYTES,
  MAX_INLINE_IMAGE_BYTES,
  SUPPORTED_IMAGE_MIMES,
  isVideoFileName,
} from "./localInputsBridge";

// 用户要求 Codex/Claude/Antigravity 单条固定最多 8 张；添加、粘贴、拖拽与草稿/队列恢复共用此值，并与 Rust MAX_INPUT_IMAGE_COUNT 同步。
export const MAX_COMPOSER_IMAGE_COUNT = MAX_IMAGE_ATTACHMENTS;

// 用户要求超长粘贴文本自动折叠为文件附件，避免粘贴大段日志或代码卡顿编辑框；
// 16 KiB（16384 字符）以上且当前允许文件输入时自动生成 pasted-text-N.txt 附件。
export const PASTED_TEXT_FOLD_THRESHOLD_CHARS = 16 * 1024;

// 用户要求增加图片格式；额外格式在客户端解码并转为 PNG，发送和恢复仍使用原生引擎支持的四种格式。
export const EXTRA_DECODABLE_IMAGE_MIMES = new Set(["image/bmp", "image/x-ms-bmp", "image/avif", "image/tiff", "image/svg+xml", "image/heic", "image/heif"]);

export const PREVIEW_ONLY_ICO_MIMES = new Set(["image/x-icon", "image/vnd.microsoft.icon"]);

export { captureTransferInputs, hasTransferFiles };

/**
 * 校验图片 MIME 是否放行（对齐 attachments.js:32,1182）：
 * - 用户要求文件与变更预览支持 ICO：仅在预览场景（allowIco）放行 image/x-icon，聊天附件继续保持原格式白名单；
 * - 额外格式在客户端解码转 PNG 后按原生 PNG/JPEG/WebP/GIF 发送与恢复。
 */
export function isAcceptedImageMime(mime: string | undefined, options: { readonly allowExtraDecodable?: boolean; readonly allowIco?: boolean } = {}): boolean {
  const normalized = typeof mime === "string" ? mime.trim().toLowerCase() : "";
  if (!normalized) return false;
  if (SUPPORTED_IMAGE_MIMES.has(normalized)) return true;
  if (options.allowExtraDecodable && EXTRA_DECODABLE_IMAGE_MIMES.has(normalized)) return true;
  if (options.allowIco && PREVIEW_ONLY_ICO_MIMES.has(normalized)) return true;
  return false;
}

export interface StagedInputCapabilities {
  readonly unifiedStagedInputs?: boolean;
  readonly desktopCodexImageInput?: boolean;
}

/**
 * 判断是否启用流式暂存原图/附件能力（对齐 attachments.js:1589）：
 * 用户要求全端全实例统一暂存架构：新后端声明 unifiedStagedInputs 时，桌面与远程、Codex/Claude/Antigravity
 * 全部统一走流式暂存原图；仅连接旧版后端时回退旧 desktopCodexImageInput 能力检测。
 */
export function supportsUnifiedStagedImageInput(capabilities: StagedInputCapabilities | null | undefined, backend = "codex"): boolean {
  if (!capabilities) return false;
  if (capabilities.unifiedStagedInputs === true) return true;
  return backend === "codex" && capabilities.desktopCodexImageInput === true;
}

export interface FoldPastedTextOptions {
  readonly allowFileInputs?: boolean;
  readonly existingAttachments?: readonly ComposerAttachmentRef[];
  readonly unifiedStagedInputs?: boolean;
  readonly isStillCurrent?: () => boolean;
}

export interface FoldPastedTextResult {
  /** 是否消费本次粘贴事件：未触发折叠返回 false 交由调用方回退普通粘贴；触发折叠（含中止/报错）返回 true 防止串页或塞爆编辑框。 */
  readonly handled: boolean;
  readonly attachment?: ComposerAttachmentRef;
  readonly notice?: string;
  readonly error?: string;
  readonly aborted?: boolean;
}

export function shouldFoldPastedText(text: string, options: { readonly allowFileInputs?: boolean } = {}): boolean {
  if (options.allowFileInputs === false) return false;
  return typeof text === "string" && text.length >= PASTED_TEXT_FOLD_THRESHOLD_CHARS;
}

export function nextPastedTextFileName(existingAttachments: readonly ComposerAttachmentRef[] = []): string {
  const used = new Set(existingAttachments.map(item => item.name.toLowerCase()));
  for (let index = 1; index <= 999; index += 1) {
    const candidate = `pasted-text-${index}.txt`;
    if (!used.has(candidate)) return candidate;
  }
  return `pasted-text-${Date.now().toString(36)}.txt`;
}

/**
 * 超长粘贴文本自动折叠为文件附件（对齐 attachments.js:27,2045）：
 * 用户要求超长粘贴文本自动折叠为文件附件：支持流式暂存时上传为 staged .txt，旧服务下走内联文件附件；
 * 仅在未触发折叠条件时返回 false 交由调用方回退普通粘贴；
 * 若已进入折叠后因切换会话中止或明确报错（如超容量上限），返回 true 防止串页污染或塞爆编辑框。
 */
export function foldPastedTextToAttachment(rawText: string, options: FoldPastedTextOptions = {}): FoldPastedTextResult {
  if (!shouldFoldPastedText(rawText, { allowFileInputs: options.allowFileInputs })) {
    return { handled: false };
  }
  if (options.isStillCurrent && !options.isStillCurrent()) {
    return { handled: true, aborted: true };
  }
  const existing = options.existingAttachments ?? [];
  if (existing.length >= MAX_FILE_ATTACHMENTS) {
    return { handled: true, error: `单条消息最多添加 ${MAX_FILE_ATTACHMENTS} 个附件` };
  }
  const byteSize = new TextEncoder().encode(rawText).length;
  if (!options.unifiedStagedInputs && byteSize > MAX_INLINE_FILES_TOTAL_BYTES) {
    return { handled: true, error: `粘贴文本过大（${formatByteSize(byteSize)}），超出 12 MiB 内联上限` };
  }
  const fileName = nextPastedTextFileName(existing);
  const attachment: ComposerAttachmentRef = {
    id: `pasted-txt-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
    kind: "file",
    name: fileName,
    mime: "text/plain",
    sizeBytes: byteSize,
  };
  return {
    handled: true,
    attachment,
    notice: `已将超长粘贴文本（${formatByteSize(byteSize)}）折叠为附件 ${fileName}`,
  };
}

export interface AttachmentTileSpec {
  readonly stableKey: string;
  readonly tileSizePx: 80 | 40;
  readonly iconKind: "image" | "video" | "folder" | "file";
  readonly showCaptionBelow: boolean;
  readonly showHoverTitleInTranscript: boolean;
}

/**
 * 解析编辑区与正文附件展示元数据（对齐 attachments.js:1414,1528,1698,1724,1761）：
 * - 用户要求文件与文件夹附件图标与工作区文件树保持一致，按扩展名显示对应格式彩色图标及统一文件夹图标；
 * - 用户要求补齐编辑区视频附件缩略图与弹窗播放预览：与图片共用编辑区附件框尺寸（PC 80×80px / 移动端 40×40px）+ 底部名称行，点击打开统一视频预览弹窗；
 * - 用户要求文件/文件夹与图片共用编辑区附件框尺寸（PC 80×80px / 移动端 40×40px）；中间分别放两种图标，名称显示在下方；
 * - 用户要求彻底消灭切换实例及状态刷新时的缩略图闪缩：按稳定键原位复用已渲染的 <figure>/<img> 节点，仅同步增删项与移除按钮禁用态，绝不无脑 replaceChildren()；
 * - 用户要求减少会话正文非必要默认 hover，文件附件胶囊已展示名称，仅保留 aria-label。
 */
export function resolveAttachmentTileSpec(attachment: ComposerAttachmentRef, isMobile = false): AttachmentTileSpec {
  const isImage = attachment.kind === "image" || attachment.kind === "staged-image";
  const isVideo = attachment.kind === "video" || isVideoFileName(attachment.name);
  const isFolder = attachment.kind === "folder";
  const stableKey = attachment.staged
    ? `staged:${attachment.staged.id}:${attachment.staged.index}`
    : `${attachment.kind}:${attachment.path || attachment.name}:${attachment.sizeBytes ?? 0}:${attachment.id}`;
  return {
    stableKey,
    tileSizePx: isMobile ? 40 : 80,
    iconKind: isImage ? "image" : isVideo ? "video" : isFolder ? "folder" : "file",
    showCaptionBelow: !isImage,
    showHoverTitleInTranscript: false,
  };
}

export interface MediaPreviewRect {
  readonly left: number;
  readonly right: number;
  readonly top: number;
  readonly bottom: number;
}

/**
 * 媒体预览弹窗内容外点击关闭判定（对齐 attachments.js:218,266,282）：
 * - 用户要求放大后点击图片不能关闭；按变换后的实际内容与可见视口交集判断，不按透明容器判断；
 * - 用户要求内容以外单击关闭；消费完整 click 后再关闭，避免手机的合成点击穿透到会话；
 * - 用户要求图片、流程图与视频共用同一个媒体预览容器；按 [open] 遍历关闭全部在途弹窗，
 *   避免异步 onclose 尚未 remove() 的旧闭合节点遮蔽 querySelector 导致新弹窗漏关。
 */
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
  const openDialogs = Array.from(root.querySelectorAll<HTMLDialogElement>("dialog.media-preview-dialog[open], [data-role='media-preview-dialog'][open]"));
  let closed = 0;
  for (const dialog of openDialogs) {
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

/**
 * 在拖放回调内同步捕获 DataTransfer 入口（对齐 attachments.js:2204）：
 * 用户要求拖入图片、文件及完整目录；在回调内取得入口，不能等异步操作后再读取受保护的 DataTransfer。
 */
export function captureDropAttachmentsSync(dataTransfer: DataTransfer | null | undefined): {
  readonly hasFiles: boolean;
  readonly entries: readonly unknown[];
  readonly files: readonly File[];
} {
  if (!dataTransfer || !hasTransferFiles(dataTransfer)) {
    return { hasFiles: false, entries: [], files: [] };
  }
  const entries = captureTransferInputs(dataTransfer) as unknown[];
  const files = Array.from(dataTransfer.files ?? []);
  return { hasFiles: true, entries, files };
}

export { MAX_INLINE_FILES_TOTAL_BYTES, MAX_INLINE_IMAGE_BYTES };
