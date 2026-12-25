// ARCH-005 对象模型能力描述器统一底座（纯 core 层，零 DOM 依赖）：
// 用声明式“对象能力矩阵 + 动作描述器”替代“按入口位置硬编码条件分支”，统一收口四类核心领域对象：
// 1. 文件 / 目录 / 变更对象（describeWorkspaceTarget / buildWorkspaceTargetMenuDescriptors）
// 2. 消息对象（describeMessageObject / buildMessageMenuDescriptors）
// 3. 后台任务 / 子智能体对象（describeTaskObject / buildTaskActionDescriptors）
// 4. 工具输出安全展示管线（describeToolOutputPipeline，原生衔接 Phase 3 deferOutput 存根补水）
// 模块分层约束：纯 core 层无 DOM 规则模块，严禁反向导入 features/ 或 ui/。

import { normalizeBackgroundTaskKind } from "../background-tasks.js";
import { normalizeBackend } from "./action-guards.js";

/** @typedef {"file" | "directory" | "change"} WorkspaceTargetKind */
/** @typedef {"text" | "nonText" | "none"} WorkspaceOpenInCategory */
/** @typedef {"image" | "media" | "pdf" | "office" | "html" | "archive" | "text" | "binary" | "directory"} WorkspaceMediaKind */

/**
 * @typedef {Object} WorkspaceProbeCapabilities
 * @property {boolean} [exists]
 * @property {"file" | "directory" | null} [kind]
 * @property {boolean | null} [outsideWorkspace]
 * @property {string} [workspaceRelativePath]
 * @property {boolean} [canPreview]
 * @property {boolean} [canOpenBrowserDesktop]
 * @property {boolean} [canOpenBrowserAndroid]
 * @property {boolean} [canReveal]
 * @property {boolean} [canOpenIn]
 * @property {WorkspaceOpenInCategory} [openInCategory]
 * @property {number | null} [size]
 */

/**
 * @typedef {Object} WorkspaceFallbackCapabilities
 * @property {boolean} exists
 * @property {"file" | "directory"} kind
 * @property {boolean} canPreview
 * @property {boolean} canPreviewMedia
 * @property {boolean} canOpenBrowserDesktop
 * @property {boolean} canOpenBrowserAndroid
 * @property {boolean} canReveal
 * @property {boolean} canOpenIn
 * @property {WorkspaceOpenInCategory} openInCategory
 * @property {WorkspaceMediaKind} mediaKind
 * @property {boolean} isDeletedChange
 */

/**
 * @typedef {Object} WorkspaceOpenInBinding
 * @property {boolean} [disabled]
 * @property {unknown} [submenu]
 * @property {string} [submenuKey]
 * @property {number} [submenuWidth]
 * @property {string} [submenuClassName]
 * @property {boolean} [preloadSubmenu]
 * @property {(() => unknown) | null} [prefetchSubmenu]
 * @property {(() => unknown) | null} [peekSubmenu]
 * @property {((target: { target: string }) => unknown) | null} [openTarget]
 * @property {(() => unknown) | null} [revealFile]
 */

/**
 * @typedef {Object} WorkspaceTargetInput
 * @property {WorkspaceTargetKind | string} [kind]
 * @property {string} [path]
 * @property {string} [fullPath]
 * @property {string} [relativePath]
 * @property {string} [status]
 * @property {number | null} [size]
 * @property {boolean | null} [exists]
 * @property {boolean | null} [outsideWorkspace]
 * @property {string} [workspaceRelativePath]
 * @property {boolean} [isWsl]
 * @property {WorkspaceProbeCapabilities | null} [capabilities]
 */

/**
 * @typedef {Object} WorkspaceTargetEnv
 * @property {boolean} [valid]
 * @property {boolean} [readOnly]
 * @property {boolean} [sessionAvailable]
 * @property {boolean} [isDesktop]
 * @property {boolean} [isRemote]
 * @property {boolean} [isWsl]
 * @property {boolean} [android]
 * @property {boolean} [canOpenFile]
 * @property {boolean} [canOpenChange]
 * @property {boolean} [showIndependentWindow]
 * @property {boolean} [canOpenIndependentWindow]
 * @property {boolean} [canOpenBrowser]
 * @property {boolean} [supportsOpenIn]
 * @property {boolean} [supportsRevealInExplorer]
 * @property {boolean} [openInDisabled]
 * @property {WorkspaceOpenInBinding | null} [opening]
 * @property {boolean} [canQuote]
 * @property {boolean} [canQuoteFile]
 * @property {boolean} [supportsDelete]
 * @property {boolean} [supportsMediaPreview]
 * @property {((raw: string) => string) | null} [normalizeRelativePath]
 */

/**
 * @typedef {Object} WorkspaceTargetCapabilityDescriptor
 * @property {WorkspaceTargetKind} kind
 * @property {"file" | "directory"} targetKind
 * @property {string} path
 * @property {string} fullPath
 * @property {string} relativePath
 * @property {string} quotePath
 * @property {boolean} valid
 * @property {boolean} exists
 * @property {boolean} isWsl
 * @property {boolean} outsideWorkspace
 * @property {boolean} isDeletedChange
 * @property {WorkspaceMediaKind} mediaKind
 * @property {WorkspaceOpenInCategory} openInCategory
 * @property {boolean} canOpen
 * @property {boolean} canOpenChange
 * @property {boolean} canOpenIndependentWindow
 * @property {boolean} canOpenBrowser
 * @property {boolean} canPreviewMedia
 * @property {boolean} canQuote
 * @property {boolean} canCopyPath
 * @property {boolean} canCopyRelativePath
 * @property {boolean} canOpenInExternal
 * @property {boolean} canRevealInExplorer
 * @property {boolean} canDelete
 * @property {{ readonly [key: string]: string }} disabledReasons
 * @property {WorkspaceFallbackCapabilities} probe
 */

/**
 * @typedef {Object} WorkspaceTargetMenuHandlers
 * @property {(() => unknown) | null} [onOpenFile]
 * @property {(() => unknown) | null} [onOpenChange]
 * @property {(() => unknown) | null} [onOpenIndependentWindow]
 * @property {(() => unknown) | null} [onOpenBrowser]
 * @property {(() => unknown) | null} [onRevealInExplorer]
 * @property {(() => unknown) | null} [renderRevealIcon]
 * @property {(() => unknown) | null} [onOpenInExternal]
 * @property {((relPath: string, info: { isDirectory: boolean }) => unknown) | null} [onQuote]
 * @property {((relPath: string, info: { isDirectory: boolean }) => unknown) | null} [onQuoteFile]
 * @property {((value: string) => unknown) | null} [onCopyPath]
 * @property {((value: string) => unknown) | null} [onCopyFullPath]
 * @property {((value: string) => unknown) | null} [onCopyRelativePath]
 * @property {((targetPath: string) => unknown) | null} [onDelete]
 * @property {boolean} [includeDisabled]
 * @property {boolean} [preserveInvalidItems]
 */

/**
 * @typedef {Object} ObjectMenuDescriptor
 * @property {string} value
 * @property {string} label
 * @property {string} [icon]
 * @property {(() => unknown)} [renderIcon]
 * @property {boolean} disabled
 * @property {string} [disabledReason]
 * @property {boolean} [separatorBefore]
 * @property {boolean} [danger]
 * @property {string} [placement]
 * @property {string} [variant]
 * @property {boolean} [loading]
 * @property {(() => unknown)} [action]
 * @property {unknown} [submenu]
 * @property {string} [submenuKey]
 * @property {number} [submenuWidth]
 * @property {string} [submenuClassName]
 * @property {boolean} [preloadSubmenu]
 * @property {(() => unknown) | null} [prefetchSubmenu]
 * @property {(() => unknown) | null} [peekSubmenu]
 * @property {((target: { target: string }) => unknown) | null} [openTarget]
 * @property {(() => unknown) | null} [revealFile]
 */

/** @typedef {"user" | "assistant" | "system"} MessageObjectRole */
/** @typedef {"codex" | "claude" | "antigravity"} HarnessBackend */

/**
 * @typedef {Object} MessageObjectInput
 * @property {MessageObjectRole | string} [role]
 * @property {string} [type]
 * @property {string} [status]
 * @property {boolean} [streaming]
 * @property {boolean} [completed]
 * @property {boolean} [editable]
 * @property {boolean} [isLastUserMessage]
 * @property {boolean} [remoteDirectSend]
 * @property {boolean} [hasCopyableContent]
 * @property {boolean} [copyable]
 * @property {boolean} [quotable]
 * @property {string | null} [text]
 * @property {string | null} [messageId]
 * @property {string | null} [turnId]
 * @property {string | null} [turnStatus]
 * @property {number | null} [sentAtMs]
 * @property {{ editable?: boolean, messageId?: string, turnId?: string, sentAtMs?: number } | null} [messageMetadata]
 */

/**
 * @typedef {Object} MessageObjectEnv
 * @property {HarnessBackend | string} [backend]
 * @property {boolean} [readOnly]
 * @property {boolean} [connected]
 * @property {boolean} [sessionAvailable]
 * @property {boolean} [streaming]
 * @property {boolean} [turnInProgress]
 * @property {boolean} [completed]
 * @property {boolean} [inActivity]
 * @property {boolean} [isLastUserMessage]
 * @property {boolean} [isLastVisibleTurn]
 * @property {boolean} [isSideThread]
 * @property {boolean} [isSubagent]
 * @property {boolean} [busy]
 * @property {boolean} [stopping]
 * @property {boolean} [pending]
 * @property {boolean} [compacting]
 * @property {boolean} [hasPendingRequests]
 * @property {boolean} [editingMessage]
 * @property {boolean} [editingQueuedMessage]
 * @property {boolean | null} [editSupported]
 * @property {boolean | null} [messageEditReady]
 * @property {boolean | null} [forkSupported]
 * @property {boolean | null} [forkHistorySupported]
 * @property {boolean | null} [forkDisabled]
 * @property {boolean | null} [rewindSupported]
 * @property {boolean | null} [quoteSupported]
 * @property {string | null} [turnId]
 * @property {string | null} [turnStatus]
 * @property {{ messageEdit?: boolean, fork?: boolean, forkHistory?: boolean, rewind?: boolean } | null} [capabilities]
 */

/**
 * @typedef {Object} MessageCapabilityDescriptor
 * @property {MessageObjectRole} role
 * @property {HarnessBackend} backend
 * @property {boolean} streaming
 * @property {boolean} completed
 * @property {boolean} isLastUserMessage
 * @property {string | null} messageId
 * @property {string | null} turnId
 * @property {number | null} sentAtMs
 * @property {boolean} canCopy
 * @property {boolean} canQuote
 * @property {boolean} canEdit
 * @property {boolean} canFork
 * @property {boolean} forkVisible
 * @property {boolean} forkDisabled
 * @property {boolean} canRewind
 * @property {{ readonly [key: string]: string }} disabledReasons
 */

/**
 * @typedef {Object} MessageMenuHandlers
 * @property {((message: MessageObjectInput) => unknown) | null} [onCopy]
 * @property {((message: MessageObjectInput) => unknown) | null} [onQuote]
 * @property {((message: MessageObjectInput) => unknown) | null} [onEdit]
 * @property {((turnId: string | null, message: MessageObjectInput) => unknown) | null} [onFork]
 * @property {((message: MessageObjectInput) => unknown) | null} [onRewind]
 * @property {boolean} [includeDisabled]
 * @property {"all" | "inline" | "overflow"} [placement]
 */

/** @typedef {"shell" | "monitor" | "agent" | "subagent" | "task"} TaskObjectKind */
/** @typedef {"running" | "waiting" | "pending" | "terminal" | "blocked" | "idle" | "unknown"} TaskLifecyclePhase */
/** @typedef {"none" | "requesting" | "requested" | "unknown" | "failed"} TaskStopReceiptState */

/**
 * @typedef {Object} TaskObjectInput
 * @property {string} [id]
 * @property {TaskObjectKind | string} [kind]
 * @property {string} [name]
 * @property {string} [command]
 * @property {string} [status]
 * @property {string} [outcome]
 * @property {boolean} [canStop]
 * @property {string | null} [token]
 * @property {boolean} [stopRequested]
 * @property {TaskStopReceiptState | string} [stopReceiptState]
 * @property {string} [stopError]
 * @property {boolean} [retryable]
 * @property {string | null} [output]
 * @property {string | null} [summary]
 * @property {boolean} [outputPending]
 * @property {boolean} [outputTruncated]
 * @property {number | null} [elapsedMs]
 * @property {number | null} [exitCode]
 * @property {boolean} [summaryOnly]
 */

/**
 * @typedef {Object} TaskObjectEnv
 * @property {boolean} [readOnly]
 * @property {boolean} [connected]
 * @property {boolean} [sessionAvailable]
 * @property {boolean} [readFailed]
 * @property {string} [readReason]
 * @property {boolean} [supportsStop]
 * @property {boolean} [supportsRetry]
 * @property {boolean} [supportsOpenDetail]
 * @property {boolean} [supportsCopyOutput]
 */

/**
 * @typedef {Object} TaskCapabilityDescriptor
 * @property {string} id
 * @property {TaskObjectKind} kind
 * @property {string} title
 * @property {string} status
 * @property {TaskLifecyclePhase} phase
 * @property {boolean} isRunning
 * @property {boolean} isTerminal
 * @property {boolean} isUnknown
 * @property {string} statusLabel
 * @property {string} statusIcon
 * @property {TaskStopReceiptState} stopReceiptState
 * @property {string} stopLabel
 * @property {boolean} stopPending
 * @property {boolean} stopOutcomeUnknown
 * @property {boolean} canStop
 * @property {boolean} canRetry
 * @property {boolean} canOpenDetail
 * @property {boolean} canCopyOutput
 * @property {{ readonly [key: string]: string }} disabledReasons
 */

/**
 * @typedef {Object} TaskActionHandlers
 * @property {((task: TaskObjectInput) => unknown) | null} [onOpenDetail]
 * @property {((task: TaskObjectInput) => unknown) | null} [onStop]
 * @property {((task: TaskObjectInput) => unknown) | null} [onRetry]
 * @property {((outputText: string, task: TaskObjectInput) => unknown) | null} [onCopyOutput]
 * @property {boolean} [includeDisabled]
 */

/** @typedef {"inline" | "deferred" | "truncated" | "empty"} ToolOutputPipelineMode */

/**
 * @typedef {Object} DeferredToolOutputStub
 * @property {true} deferred
 * @property {string | null} [blobId]
 * @property {string | null} [blob_id]
 * @property {number | null} [byteLen]
 * @property {number | null} [byte_len]
 * @property {number | null} [bytes]
 * @property {string | null} [preview]
 * @property {string | null} [previewText]
 * @property {string | null} [text]
 * @property {boolean} [truncated]
 * @property {string | null} [mimeType]
 */

/**
 * @typedef {Object} ToolOutputPipelineOptions
 * @property {number} [maxInlineChars]
 * @property {number} [maxPreviewChars]
 * @property {boolean} [fallbackJson]
 * @property {boolean} [streaming]
 * @property {boolean} [canHydrate]
 */

/**
 * @typedef {Object} DeferredToolOutputEntry
 * @property {string} blobId
 * @property {number | null} byteLen
 * @property {string} fieldName
 * @property {string | null} path
 * @property {string} previewText
 */

/**
 * @typedef {Object} ToolOutputPipelineDescriptor
 * @property {ToolOutputPipelineMode} mode
 * @property {boolean} needsHydration
 * @property {string | null} blobId
 * @property {number | null} byteLen
 * @property {string} formattedSize
 * @property {string} previewText
 * @property {string} fullText
 * @property {boolean} truncated
 * @property {boolean} backendTruncated
 * @property {boolean} clientTruncated
 * @property {boolean} isFinalBackground
 * @property {number} totalChars
 * @property {number} remainingChars
 * @property {string} summaryText
 * @property {string} hydrationActionLabel
 * @property {string | null} mimeType
 * @property {string | null} fieldName
 * @property {readonly DeferredToolOutputEntry[]} deferredBlobs
 */

// ---------------------------------------------------------------------------
// 1. 文件 / 目录 / 变更对象能力描述器
// ---------------------------------------------------------------------------

// UI-005 扩展名与体积兜底阈值（与后端 /api/workspace/file-capabilities 实测口径对齐）：
// - ICO 归入光栅图片而非不支持二进制；
// - Android /api/workspace/view 硬限制 4 MiB；PDF 预览上限 32 MiB；大位图/Office 预览上限 64 MiB。
const WORKSPACE_HTML_EXTS = new Set(["html", "htm", "xhtml"]);
const WORKSPACE_RASTER_EXTS = new Set(["png", "jpg", "jpeg", "gif", "webp", "ico"]);
const WORKSPACE_OFFICE_PREVIEW_EXTS = new Set(["xlsx", "xlsm", "xltx", "ods", "docx", "odt", "pptx"]);
const WORKSPACE_MEDIA_PREVIEW_EXTS = new Set(["mp4", "m4v", "mov", "webm", "ogv", "ogg", "oga", "opus", "mp3", "m4a", "aac", "wav", "flac"]);
const WORKSPACE_UNSUPPORTED_BINARY_EXTS = new Set([
  "xls",
  "doc",
  "ppt",
  "7z",
  "rar",
  "tar",
  "gz",
  "bz2",
  "xz",
  "dwg",
  "dxf",
  "psd",
  "ai",
  "sketch",
  "fig",
  "sqlite",
  "sqlite3",
  "db",
  "exe",
  "dll",
  "msi",
  "mkv",
  "avi",
  "wmv",
  "bmp",
  "avif",
  "wasm",
  "pyc",
  "so",
  "dylib",
  "bin",
  "apk",
  "ipa",
  "dmg",
  "iso",
]);

export const WORKSPACE_ANDROID_MAX_BROWSER_BYTES = 4 * 1024 * 1024;
export const WORKSPACE_PDF_MAX_PREVIEW_BYTES = 32 * 1024 * 1024;
export const WORKSPACE_LARGE_BINARY_MAX_PREVIEW_BYTES = 64 * 1024 * 1024;

export const DEFAULT_TOOL_OUTPUT_INLINE_CHARS = 20_000;
export const DEFAULT_TOOL_OUTPUT_PREVIEW_CHARS = 4_000;

/**
 * 提取文件路径扩展名（剥离 :line:col 与 #L 锚点）。
 *
 * @param {string} filePath
 * @returns {string}
 */
function extractPathExtension(filePath) {
  const clean = String(filePath || "")
    .trim()
    .replace(/(?::[1-9]\d*(?::[1-9]\d*)?|#L[1-9]\d*(?:C\d+)?(?:-L?\d+(?:C\d+)?)?)$/u, "")
    .replaceAll("\\", "/");
  const name = clean.split("/").at(-1) || "";
  const dot = name.lastIndexOf(".");
  return dot > 0 && dot < name.length - 1 ? name.slice(dot + 1).toLowerCase() : "";
}

/**
 * 规范化工作区目标类型。
 *
 * @param {unknown} value
 * @returns {WorkspaceTargetKind}
 */
function normalizeWorkspaceTargetKind(value) {
  if (value === "directory" || value === "change") return value;
  return "file";
}

/**
 * 推断目标路径是否位于 WSL 环境。
 *
 * @param {string} rawPath
 * @returns {boolean}
 */
function looksLikeWslPath(rawPath) {
  const normalized = String(rawPath || "")
    .trim()
    .replaceAll("\\", "/");
  return /^\/\/(?:wsl\.localhost|wsl\$)\//iu.test(normalized) || /^\/mnt\/[a-z]\//u.test(normalized);
}

/**
 * 规范化工作区相对路径（与 quotes/model.js 等价的无 DOM 轻量回退）。
 *
 * @param {string} raw
 * @returns {string}
 */
function defaultNormalizeRelativePath(raw) {
  const normalized = String(raw || "")
    .trim()
    .replaceAll("\\", "/")
    .replace(/^\.\/+/, "")
    .replace(/\/+$/, "");
  if (!normalized || normalized.startsWith("/") || /^[a-z]:/iu.test(normalized)) return "";
  const parts = normalized.split("/").filter(part => part && part !== ".");
  if (!parts.length || parts.some(part => part === "..")) return "";
  return parts.join("/");
}

/**
 * 在缺少后端 `/api/workspace/file-capabilities` 探测结果时，按对象类型、扩展名与体积计算兜底能力基线。
 *
 * @param {WorkspaceTargetInput | null | undefined} [target]
 * @returns {WorkspaceFallbackCapabilities}
 */
export function inferWorkspaceTargetFallbackCapabilities(target) {
  const input = target && typeof target === "object" ? target : {};
  const kind = normalizeWorkspaceTargetKind(input.kind);
  if (kind === "directory") {
    return {
      exists: input.exists !== false,
      kind: "directory",
      canPreview: true,
      canPreviewMedia: false,
      canOpenBrowserDesktop: false,
      canOpenBrowserAndroid: false,
      canReveal: false,
      canOpenIn: false,
      openInCategory: "none",
      mediaKind: "directory",
      isDeletedChange: false,
    };
  }
  const isChange = kind === "change";
  const statusUpper = String(input.status || "")
    .trim()
    .toUpperCase();
  const isDeletedChange = isChange && (statusUpper === "D" || statusUpper === "DELETED");
  const exists = typeof input.exists === "boolean" ? input.exists : !isDeletedChange;
  const rawPath = String(input.path || input.relativePath || input.fullPath || "");
  const ext = extractPathExtension(rawPath);
  const size = typeof input.size === "number" && Number.isFinite(input.size) ? input.size : null;
  const hasSize = size !== null;
  const over4MiB = hasSize && size > WORKSPACE_ANDROID_MAX_BROWSER_BYTES;
  const isHtml = WORKSPACE_HTML_EXTS.has(ext);
  const isRaster = WORKSPACE_RASTER_EXTS.has(ext);
  const isSvg = ext === "svg";
  const isPdf = ext === "pdf";
  const isOffice = WORKSPACE_OFFICE_PREVIEW_EXTS.has(ext);
  const isZip = ext === "zip";
  const isMedia = WORKSPACE_MEDIA_PREVIEW_EXTS.has(ext);
  const isUnsupportedBinary = WORKSPACE_UNSUPPORTED_BINARY_EXTS.has(ext);
  const svgWithinBudget = !hasSize || (size > 0 && size <= WORKSPACE_ANDROID_MAX_BROWSER_BYTES);

  let canPreview = false;
  if (isChange) {
    // 变更页仅支持文本或图片差异（每侧 <= 4 MiB），已删除的文本/图片仍可读 Git 旧侧；其余二进制均无差异预览。
    if (over4MiB) canPreview = false;
    else if (isSvg) canPreview = svgWithinBudget;
    else if (isHtml || isRaster) canPreview = true;
    else if (isPdf || isOffice || isZip || isMedia || isUnsupportedBinary) canPreview = false;
    else canPreview = true;
  } else if (!exists || isUnsupportedBinary) {
    canPreview = false;
  } else if (isSvg) {
    canPreview = svgWithinBudget;
  } else if (isPdf) {
    canPreview = !hasSize || size <= WORKSPACE_PDF_MAX_PREVIEW_BYTES;
  } else if (isOffice || isRaster) {
    canPreview = !hasSize || size <= WORKSPACE_LARGE_BINARY_MAX_PREVIEW_BYTES;
  } else {
    canPreview = true;
  }

  const canOpenBrowserDesktop = exists && (isHtml || (isRaster && (!hasSize || size > 0)) || (isSvg && svgWithinBudget) || isPdf);
  const canOpenBrowserAndroid = exists && !over4MiB && (isHtml || (isRaster && (!hasSize || size > 0)) || (isSvg && svgWithinBudget));
  const isNonText = isRaster || isPdf || isOffice || isZip || isMedia || isUnsupportedBinary;
  /** @type {WorkspaceMediaKind} */
  const mediaKind =
    isRaster || isSvg
      ? "image"
      : isMedia
        ? "media"
        : isPdf
          ? "pdf"
          : isOffice
            ? "office"
            : isHtml
              ? "html"
              : isZip
                ? "archive"
                : isUnsupportedBinary
                  ? "binary"
                  : "text";
  const canPreviewMedia = exists && canPreview && (mediaKind === "image" || mediaKind === "media" || mediaKind === "pdf");

  return {
    exists,
    kind: "file",
    canPreview,
    canPreviewMedia,
    canOpenBrowserDesktop,
    canOpenBrowserAndroid,
    canReveal: exists,
    canOpenIn: exists,
    openInCategory: !exists ? "none" : isNonText ? "nonText" : "text",
    mediaKind,
    isDeletedChange,
  };
}

/**
 * 归一化后端或兜底探测能力。
 *
 * @param {WorkspaceTargetInput} target
 * @returns {WorkspaceFallbackCapabilities}
 */
function resolveWorkspaceProbe(target) {
  const fallback = inferWorkspaceTargetFallbackCapabilities(target);
  const raw = target.capabilities;
  if (!raw || typeof raw !== "object") return fallback;
  const exists = typeof raw.exists === "boolean" ? raw.exists : fallback.exists;
  const kind = raw.kind === "directory" ? "directory" : raw.kind === "file" ? "file" : fallback.kind;
  const canPreview = typeof raw.canPreview === "boolean" ? raw.canPreview : fallback.canPreview;
  const openInCategory =
    raw.openInCategory === "text" || raw.openInCategory === "nonText" || raw.openInCategory === "none"
      ? raw.openInCategory
      : exists
        ? fallback.openInCategory
        : "none";
  const mediaKind = kind === "directory" ? "directory" : fallback.mediaKind;
  return {
    exists,
    kind,
    canPreview,
    canPreviewMedia: exists && canPreview && (mediaKind === "image" || mediaKind === "media" || mediaKind === "pdf"),
    canOpenBrowserDesktop: typeof raw.canOpenBrowserDesktop === "boolean" ? raw.canOpenBrowserDesktop : fallback.canOpenBrowserDesktop,
    canOpenBrowserAndroid: typeof raw.canOpenBrowserAndroid === "boolean" ? raw.canOpenBrowserAndroid : fallback.canOpenBrowserAndroid,
    canReveal: typeof raw.canReveal === "boolean" ? raw.canReveal : fallback.canReveal,
    canOpenIn: typeof raw.canOpenIn === "boolean" ? raw.canOpenIn : fallback.canOpenIn,
    openInCategory,
    mediaKind,
    isDeletedChange: fallback.isDeletedChange,
  };
}

/**
 * 描述文件 / 目录 / 变更对象的统一能力矩阵。
 *
 * @param {WorkspaceTargetInput | null | undefined} target
 * @param {WorkspaceTargetEnv | null | undefined} [env]
 * @returns {WorkspaceTargetCapabilityDescriptor}
 */
export function describeWorkspaceTarget(target, env) {
  const t = target && typeof target === "object" ? target : {};
  const e = env && typeof env === "object" ? env : {};
  const kind = normalizeWorkspaceTargetKind(t.kind);
  const probe = resolveWorkspaceProbe(t);
  const targetKind = probe.kind === "directory" || kind === "directory" ? "directory" : "file";
  const path = String(t.path || t.relativePath || t.fullPath || "").trim();
  const fullPath = String(t.fullPath || "").trim();
  const relativePath = String(t.relativePath || "").trim();
  const valid = e.valid !== false;
  const readOnly = e.readOnly === true;
  const sessionAvailable = e.sessionAvailable !== false;
  const android = e.android === true;
  const isRemote = e.isRemote === true;
  const isDesktop = typeof e.isDesktop === "boolean" ? e.isDesktop : !android && !isRemote;
  const isWsl = e.isWsl === true || t.isWsl === true || looksLikeWslPath(fullPath || path);
  const outsideWorkspace = t.capabilities?.outsideWorkspace === true || t.outsideWorkspace === true;

  const quoteRaw = outsideWorkspace ? "" : String(t.capabilities?.workspaceRelativePath || t.workspaceRelativePath || relativePath || "").trim();
  const normalizer = typeof e.normalizeRelativePath === "function" ? e.normalizeRelativePath : defaultNormalizeRelativePath;
  const quotePath = quoteRaw ? String(normalizer(quoteRaw) || "").trim() : "";

  const canOpenFileFlag = e.canOpenFile !== false;
  const canOpenChangeFlag = typeof e.canOpenChange === "boolean" ? e.canOpenChange : kind === "change" && canOpenFileFlag;
  const hasOpening = Boolean(e.opening);
  const openInDisabled = e.openInDisabled === true || e.opening?.disabled === true;
  const supportsOpenIn = typeof e.supportsOpenIn === "boolean" ? e.supportsOpenIn : hasOpening ? true : isDesktop && !isRemote && !android;
  const supportsReveal = typeof e.supportsRevealInExplorer === "boolean" ? e.supportsRevealInExplorer : supportsOpenIn;
  const allowQuoteEnv = typeof e.canQuote === "boolean" ? e.canQuote : typeof e.canQuoteFile === "boolean" ? e.canQuoteFile : false;
  const allowBrowserEnv = e.canOpenBrowser !== false;
  const showIndependentWindow = e.showIndependentWindow === true;
  const allowIndependentEnv = typeof e.canOpenIndependentWindow === "boolean" ? e.canOpenIndependentWindow : valid;
  const supportsMediaPreview = e.supportsMediaPreview !== false;

  /** @type {{ [key: string]: string }} */
  const disabledReasons = {};

  const canOpen = valid && sessionAvailable && probe.canPreview && canOpenFileFlag;
  if (!canOpen) {
    if (!valid) disabledReasons.open = "目标归属已失效，请重新打开菜单";
    else if (!sessionAvailable) disabledReasons.open = "当前会话不可用";
    else if (!canOpenFileFlag) disabledReasons.open = targetKind === "directory" ? "目录不支持直接打开文件预览" : "当前入口未提供文件打开能力";
    else disabledReasons.open = probe.exists ? "当前文件格式或体积不支持内嵌预览" : "文件不存在，无法预览";
  }

  const canOpenChange = kind === "change" && valid && sessionAvailable && probe.canPreview && canOpenChangeFlag;
  if (!canOpenChange) {
    if (kind !== "change") disabledReasons.openChange = "当前对象不是变更条目";
    else if (!valid) disabledReasons.openChange = "目标归属已失效，请重新打开菜单";
    else if (!sessionAvailable) disabledReasons.openChange = "当前会话不可用";
    else if (!canOpenChangeFlag) disabledReasons.openChange = "当前入口未提供变更对比能力";
    else disabledReasons.openChange = "当前变更格式或体积不支持差异预览";
  }

  const canOpenIndependentWindow =
    valid && sessionAvailable && showIndependentWindow && probe.canPreview && allowIndependentEnv && isDesktop && !isRemote && !android;
  if (!canOpenIndependentWindow) {
    if (!isDesktop || isRemote || android || !showIndependentWindow) {
      disabledReasons.independentWindow = "仅本机桌面端宽屏支持独立窗口打开";
    } else if (!valid) {
      disabledReasons.independentWindow = "目标归属已失效，请重新打开菜单";
    } else if (!sessionAvailable) {
      disabledReasons.independentWindow = "当前会话不可用";
    } else if (!probe.canPreview) {
      disabledReasons.independentWindow = "当前文件不支持独立窗口预览";
    } else {
      disabledReasons.independentWindow = "当前无法在独立窗口打开";
    }
  }

  // 用户要求统一宿主机桌面进程启动边界（P0-4）：Android 走内置浏览器虚拟隔离源，系统默认浏览器打开仅限本机桌面端，远程网页/PWA 隐藏该项。
  const hostBrowserAllowed = android || (isDesktop && !isRemote);
  const browserAllowedByFormat = android ? probe.canOpenBrowserAndroid : hostBrowserAllowed && !readOnly && probe.canOpenBrowserDesktop;
  const canOpenBrowser = valid && sessionAvailable && browserAllowedByFormat && allowBrowserEnv;
  if (!canOpenBrowser) {
    if (!valid) disabledReasons.openBrowser = "目标归属已失效，请重新打开菜单";
    else if (!sessionAvailable) disabledReasons.openBrowser = "当前会话不可用";
    else if (!hostBrowserAllowed) disabledReasons.openBrowser = "仅本机桌面端或 Android 客户端支持在浏览器中打开";
    else if (!android && readOnly) disabledReasons.openBrowser = "当前会话为只读模式，禁止调用宿主机浏览器打开";
    else if (!probe.exists) disabledReasons.openBrowser = "文件不存在，无法在浏览器中打开";
    else if (!browserAllowedByFormat) {
      disabledReasons.openBrowser = android ? "当前文件格式或体积（>4 MiB）不支持在 Android 浏览器中打开" : "当前文件格式不支持在浏览器中直接打开";
    } else {
      disabledReasons.openBrowser = "当前入口不支持浏览器打开";
    }
  }

  const canPreviewMedia = valid && sessionAvailable && supportsMediaPreview && probe.canPreviewMedia;

  const canQuote = valid && sessionAvailable && allowQuoteEnv && !readOnly && probe.exists && !outsideWorkspace && Boolean(quotePath);
  if (!canQuote) {
    if (!valid) disabledReasons.quote = "目标归属已失效，请重新打开菜单";
    else if (!sessionAvailable) disabledReasons.quote = "当前会话不可用";
    else if (readOnly) disabledReasons.quote = "当前会话为只读模式，不可引用到输入框";
    else if (outsideWorkspace) disabledReasons.quote = "工作区外路径不支持整文件引用";
    else if (!probe.exists) disabledReasons.quote = "目标不存在，无法引用";
    else if (!quotePath) disabledReasons.quote = "缺少合法的工作区相对路径";
    else disabledReasons.quote = "当前会话输入框不可插入引用";
  }

  const canCopyPath = valid && Boolean(fullPath);
  if (!canCopyPath) {
    disabledReasons.copyPath = !valid ? "目标归属已失效" : "缺少可复制的完整路径";
  }

  const canCopyRelativePath = valid && Boolean(relativePath);
  if (!canCopyRelativePath) {
    disabledReasons.copyRelativePath = !valid ? "目标归属已失效" : "当前目标没有工作区相对路径";
  }

  const canRevealInExplorer = valid && sessionAvailable && supportsReveal && probe.canReveal && !openInDisabled;
  if (!canRevealInExplorer) {
    if (!supportsReveal) disabledReasons.revealInExplorer = "当前客户端不支持在资源管理器中定位";
    else if (!valid) disabledReasons.revealInExplorer = "目标归属已失效";
    else if (!sessionAvailable) disabledReasons.revealInExplorer = "当前会话不可用";
    else if (!probe.canReveal) disabledReasons.revealInExplorer = targetKind === "directory" ? "目录暂不支持定位" : "目标不存在，无法在资源管理器中定位";
    else disabledReasons.revealInExplorer = "当前工作区打开方式暂不可用";
  }

  const canOpenInExternal = valid && sessionAvailable && supportsOpenIn && probe.canOpenIn && probe.openInCategory !== "none" && !openInDisabled;
  if (!canOpenInExternal) {
    if (!supportsOpenIn) disabledReasons.openInExternal = "当前客户端不支持本机外部应用打开";
    else if (!valid) disabledReasons.openInExternal = "目标归属已失效";
    else if (!sessionAvailable) disabledReasons.openInExternal = "当前会话不可用";
    else if (!probe.canOpenIn || probe.openInCategory === "none") disabledReasons.openInExternal = "当前目标不支持外部应用打开";
    else disabledReasons.openInExternal = "当前工作区打开方式暂不可用";
  }

  const canDelete = valid && sessionAvailable && e.supportsDelete === true && !readOnly && probe.exists && !outsideWorkspace && Boolean(path);
  if (!canDelete) {
    if (e.supportsDelete !== true) disabledReasons.delete = "当前入口不支持删除工作区目标";
    else if (!valid) disabledReasons.delete = "目标归属已失效";
    else if (!sessionAvailable) disabledReasons.delete = "当前会话不可用";
    else if (readOnly) disabledReasons.delete = "当前会话为只读模式，禁止删除";
    else if (outsideWorkspace) disabledReasons.delete = "工作区外路径禁止删除";
    else if (!probe.exists) disabledReasons.delete = "目标不存在";
    else disabledReasons.delete = "缺少有效的目标路径";
  }

  return Object.freeze({
    kind,
    targetKind,
    path,
    fullPath,
    relativePath,
    quotePath,
    valid,
    exists: probe.exists,
    isWsl,
    outsideWorkspace,
    isDeletedChange: probe.isDeletedChange,
    mediaKind: probe.mediaKind,
    openInCategory: probe.openInCategory,
    canOpen,
    canOpenChange,
    canOpenIndependentWindow,
    canOpenBrowser,
    canPreviewMedia,
    canQuote,
    canCopyPath,
    canCopyRelativePath,
    canOpenInExternal,
    canRevealInExplorer,
    canDelete,
    disabledReasons: Object.freeze(disabledReasons),
    probe: Object.freeze(probe),
  });
}

/** @param {{ value: string, label: string, pathValue: string, canCopy: boolean, disabledReason?: string, invalidKeep?: boolean, includeDisabled?: boolean, onCopy?: ((value: string) => unknown) | null }} options @returns {ObjectMenuDescriptor | null} */
export function buildCopyPathMenuItem({ value, label, pathValue, canCopy, disabledReason = "", invalidKeep = false, includeDisabled = false, onCopy = null }) {
  if (!pathValue || !(canCopy || invalidKeep || includeDisabled)) return null;
  const disabled = !canCopy;
  return {
    value,
    label,
    icon: "copy",
    disabled,
    ...(disabled && disabledReason ? { disabledReason } : {}),
    ...(typeof onCopy === "function" ? { action: () => onCopy(pathValue) } : {}),
  };
}

/**
 * 构建文件 / 目录 / 变更对象的声明式右键菜单项列表：
 * - 自动按真实能力过滤不适用项，保证顺序、图标与文案一致；
 * - 复制区上方无可用打开/操作项时不输出悬空分隔线（UI-005 约束）；
 * - 当 `handlers.includeDisabled === true` 时保留不可用项并附带 `disabledReason`。
 *
 * @param {WorkspaceTargetInput | null | undefined} target
 * @param {WorkspaceTargetEnv | null | undefined} [env]
 * @param {WorkspaceTargetMenuHandlers | null | undefined} [handlers]
 * @returns {ObjectMenuDescriptor[]}
 */
export function buildWorkspaceTargetMenuDescriptors(target, env, handlers) {
  const e = env && typeof env === "object" ? env : {};
  const h = handlers && typeof handlers === "object" ? handlers : {};
  const descriptor = describeWorkspaceTarget(target, e);
  const includeDisabled = h.includeDisabled === true;
  const preserveInvalidItems = h.preserveInvalidItems === true;
  const invalidKeep = preserveInvalidItems && !descriptor.valid;
  const probe = descriptor.probe;
  const opening = e.opening && typeof e.opening === "object" ? e.opening : null;
  const android = e.android === true;
  const readOnly = e.readOnly === true;
  const canOpenFileFlag = e.canOpenFile !== false;
  const showIndependentWindow = e.showIndependentWindow === true;
  const allowIndependent = typeof e.canOpenIndependentWindow === "boolean" ? e.canOpenIndependentWindow : descriptor.valid;
  const allowBrowser = e.canOpenBrowser !== false;
  const isRemote = e.isRemote === true;
  const isDesktop = typeof e.isDesktop === "boolean" ? e.isDesktop : !android && !isRemote;
  const hostBrowserAllowed = android || (isDesktop && !isRemote);
  const browserAllowedByFormat = android ? probe.canOpenBrowserAndroid : hostBrowserAllowed && !readOnly && probe.canOpenBrowserDesktop;

  /** @type {ObjectMenuDescriptor[]} */
  const openItems = [];

  const onOpenFile = typeof h.onOpenFile === "function" ? h.onOpenFile : null;
  const onOpenChange = typeof h.onOpenChange === "function" ? h.onOpenChange : null;

  if (onOpenFile && (descriptor.canOpen || (invalidKeep && probe.canPreview && canOpenFileFlag) || includeDisabled)) {
    const disabled = !descriptor.canOpen;
    openItems.push({
      value: "openFile",
      label: "打开文件",
      icon: "folder",
      disabled,
      ...(disabled && descriptor.disabledReasons.open ? { disabledReason: descriptor.disabledReasons.open } : {}),
      action: () => onOpenFile(),
    });
  } else if (
    !onOpenFile &&
    onOpenChange &&
    descriptor.kind === "change" &&
    (descriptor.canOpenChange || (invalidKeep && probe.canPreview) || includeDisabled)
  ) {
    const disabled = !descriptor.canOpenChange;
    openItems.push({
      value: "openChange",
      label: "查看变更",
      icon: "fileChange",
      disabled,
      ...(disabled && descriptor.disabledReasons.openChange ? { disabledReason: descriptor.disabledReasons.openChange } : {}),
      action: () => onOpenChange(),
    });
  }

  const onOpenIndependentWindow = typeof h.onOpenIndependentWindow === "function" ? h.onOpenIndependentWindow : null;
  const showIndepItem =
    onOpenIndependentWindow &&
    (descriptor.canOpenIndependentWindow ||
      (invalidKeep && showIndependentWindow && probe.canPreview) ||
      (includeDisabled && showIndependentWindow) ||
      (showIndependentWindow && probe.canPreview && allowIndependent && !descriptor.valid && preserveInvalidItems));
  if (showIndepItem && onOpenIndependentWindow) {
    const disabled = !descriptor.canOpenIndependentWindow;
    openItems.push({
      value: "openPreviewWindow",
      label: "独立窗口打开",
      icon: "window",
      disabled,
      ...(disabled && descriptor.disabledReasons.independentWindow ? { disabledReason: descriptor.disabledReasons.independentWindow } : {}),
      action: () => onOpenIndependentWindow(),
    });
  }

  const onOpenBrowser = typeof h.onOpenBrowser === "function" ? h.onOpenBrowser : null;
  if (onOpenBrowser && (descriptor.canOpenBrowser || (invalidKeep && browserAllowedByFormat) || (includeDisabled && allowBrowser))) {
    const disabled = !descriptor.canOpenBrowser;
    openItems.push({
      value: "openBrowser",
      label: "浏览器打开",
      icon: "globe",
      disabled,
      ...(disabled && descriptor.disabledReasons.openBrowser ? { disabledReason: descriptor.disabledReasons.openBrowser } : {}),
      action: () => onOpenBrowser(),
    });
  }

  const onReveal =
    typeof h.onRevealInExplorer === "function"
      ? h.onRevealInExplorer
      : opening
        ? () => (typeof opening.revealFile === "function" ? opening.revealFile() : opening.openTarget?.({ target: "fileManager" }))
        : null;
  const canShowReveal = Boolean(onReveal) && (descriptor.canRevealInExplorer || (invalidKeep && Boolean(opening) && probe.canReveal) || includeDisabled);
  if (canShowReveal && onReveal) {
    const disabled = !descriptor.canRevealInExplorer;
    /** @type {ObjectMenuDescriptor} */
    const revealItem = {
      value: "revealFile",
      label: "在 File Explorer 打开",
      ...(typeof h.renderRevealIcon === "function" ? { renderIcon: h.renderRevealIcon } : { icon: "folder" }),
      disabled,
      ...(disabled && descriptor.disabledReasons.revealInExplorer ? { disabledReason: descriptor.disabledReasons.revealInExplorer } : {}),
      action: () => onReveal(),
    };
    openItems.push(revealItem);
  }

  const onOpenInExternal = typeof h.onOpenInExternal === "function" ? h.onOpenInExternal : null;
  const hasExternalDriver = Boolean(opening || onOpenInExternal);
  if (
    hasExternalDriver &&
    (descriptor.canOpenInExternal || (invalidKeep && Boolean(opening) && probe.canOpenIn && probe.openInCategory !== "none") || includeDisabled)
  ) {
    const disabled = !descriptor.canOpenInExternal;
    /** @type {ObjectMenuDescriptor} */
    const openInItem = {
      ...(opening || {}),
      value: "openIn",
      label: "打开方式",
      icon: "window",
      disabled,
      ...(disabled && descriptor.disabledReasons.openInExternal ? { disabledReason: descriptor.disabledReasons.openInExternal } : {}),
      ...(onOpenInExternal ? { action: () => onOpenInExternal() } : {}),
    };
    openItems.push(openInItem);
  }

  const onQuote = typeof h.onQuote === "function" ? h.onQuote : typeof h.onQuoteFile === "function" ? h.onQuoteFile : null;
  const allowQuoteEnv = typeof e.canQuote === "boolean" ? e.canQuote : e.canQuoteFile === true;
  if (
    onQuote &&
    (descriptor.canQuote ||
      (invalidKeep && allowQuoteEnv && !readOnly && probe.exists && !descriptor.outsideWorkspace && Boolean(descriptor.quotePath)) ||
      includeDisabled)
  ) {
    const isDirectoryTarget = descriptor.targetKind === "directory";
    const disabled = !descriptor.canQuote;
    openItems.push({
      value: "quoteFile",
      label: isDirectoryTarget ? "引用此目录到输入框" : "引用此文件到输入框",
      icon: "quote",
      disabled,
      ...(disabled && descriptor.disabledReasons.quote ? { disabledReason: descriptor.disabledReasons.quote } : {}),
      action: () => onQuote(descriptor.quotePath, { isDirectory: isDirectoryTarget }),
    });
  }

  /** @type {ObjectMenuDescriptor[]} */
  const copyItems = [];
  const onCopyPath = typeof h.onCopyPath === "function" ? h.onCopyPath : typeof h.onCopyFullPath === "function" ? h.onCopyFullPath : null;
  const onCopyRel = typeof h.onCopyRelativePath === "function" ? h.onCopyRelativePath : null;
  const { fullPath, relativePath, canCopyPath, canCopyRelativePath, disabledReasons: reasons } = descriptor;
  const addCopy = (value, label, pathValue, canCopy, disabledReason, onCopy) => {
    const item = buildCopyPathMenuItem({ value, label, pathValue, canCopy, disabledReason, invalidKeep, includeDisabled, onCopy });
    if (item) copyItems.push(item);
  };
  addCopy("copyPath", "复制路径", fullPath, canCopyPath, reasons.copyPath, onCopyPath);
  addCopy("copyRelativePath", "复制相对路径", relativePath, canCopyRelativePath, reasons.copyRelativePath, onCopyRel);

  if (openItems.length > 0 && copyItems.length > 0) {
    copyItems[0].separatorBefore = true;
  }

  /** @type {ObjectMenuDescriptor[]} */
  const dangerItems = [];
  const onDelete = typeof h.onDelete === "function" ? h.onDelete : null;
  if (onDelete && (descriptor.canDelete || includeDisabled)) {
    const disabled = !descriptor.canDelete;
    dangerItems.push({
      value: "deleteTarget",
      label: "删除",
      icon: "trash",
      danger: true,
      disabled,
      ...(disabled && descriptor.disabledReasons.delete ? { disabledReason: descriptor.disabledReasons.delete } : {}),
      action: () => onDelete(descriptor.fullPath || descriptor.path),
    });
  }
  if (dangerItems.length > 0 && (openItems.length > 0 || copyItems.length > 0)) {
    dangerItems[0].separatorBefore = true;
  }

  return [...openItems, ...copyItems, ...dangerItems];
}

// ---------------------------------------------------------------------------
// 2. 消息对象能力描述器
// ---------------------------------------------------------------------------

/**
 * 归一化消息角色（兼容 `role` 与原生 `type` 字段）。
 *
 * @param {MessageObjectInput} message
 * @returns {MessageObjectRole}
 */
function normalizeMessageRole(message) {
  const role = typeof message.role === "string" ? message.role.trim().toLowerCase() : "";
  if (role === "user" || role === "assistant" || role === "system") return role;
  const type = typeof message.type === "string" ? message.type : "";
  if (type === "userMessage") return "user";
  if (type === "agentMessage") return "assistant";
  return "system";
}

/**
 * 提取消息发送时间戳（空值安全，优先 `sentAtMs`，回退 `messageMetadata.sentAtMs`）。
 *
 * @param {MessageObjectInput | null | undefined} message
 * @returns {number | null}
 */
export function resolveMessageSentAtMs(message) {
  const value = message?.sentAtMs ?? message?.messageMetadata?.sentAtMs;
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : null;
}

/**
 * 描述消息对象的统一能力矩阵（覆盖 user / assistant / system 与 Codex / Claude / Antigravity 三后端差异）。
 *
 * @param {MessageObjectInput | null | undefined} message
 * @param {MessageObjectEnv | null | undefined} [env]
 * @returns {MessageCapabilityDescriptor}
 */
export function describeMessageObject(message, env) {
  const m = message && typeof message === "object" ? message : {};
  const e = env && typeof env === "object" ? env : {};
  const role = normalizeMessageRole(m);
  const backend = normalizeBackend(e.backend);
  const metadata = m.messageMetadata && typeof m.messageMetadata === "object" ? m.messageMetadata : null;

  const status = typeof m.status === "string" ? m.status : "";
  const turnStatus = typeof e.turnStatus === "string" ? e.turnStatus : typeof m.turnStatus === "string" ? m.turnStatus : "";
  const streaming = typeof e.streaming === "boolean" ? e.streaming : m.streaming === true || status === "inProgress" || status === "running";
  const completed =
    !streaming &&
    (e.completed === true ||
      m.completed === true ||
      status === "completed" ||
      ["completed", "failed", "interrupted"].includes(turnStatus) ||
      (role === "user" && e.completed !== false));
  const readOnly = e.readOnly === true;
  const connected = e.connected !== false;
  const sessionAvailable = e.sessionAvailable !== false;
  const turnInProgress = e.turnInProgress === true;
  const inActivity = e.inActivity === true;
  const isSideThread = e.isSideThread === true;
  const isSubagent = e.isSubagent === true;
  const busy = e.busy === true;
  const stopping = e.stopping === true;
  const pending = e.pending === true;
  const compacting = e.compacting === true;
  const hasPendingRequests = e.hasPendingRequests === true;
  const editingMessage = e.editingMessage === true;
  const editingQueuedMessage = e.editingQueuedMessage === true;

  const isLastUserMessage =
    typeof e.isLastUserMessage === "boolean"
      ? e.isLastUserMessage
      : typeof m.isLastUserMessage === "boolean"
        ? m.isLastUserMessage
        : typeof m.editable === "boolean"
          ? m.editable
          : metadata?.editable === true;

  const messageId =
    typeof m.messageId === "string" && m.messageId ? m.messageId : typeof metadata?.messageId === "string" && metadata.messageId ? metadata.messageId : null;
  const turnId =
    typeof e.turnId === "string" && e.turnId
      ? e.turnId
      : typeof m.turnId === "string" && m.turnId
        ? m.turnId
        : typeof metadata?.turnId === "string" && metadata.turnId
          ? metadata.turnId
          : null;
  const sentAtMs = resolveMessageSentAtMs(m);

  const hasCopyableContent = typeof m.hasCopyableContent === "boolean" ? m.hasCopyableContent : typeof m.text === "string" ? m.text.length > 0 : true;

  /** @type {{ [key: string]: string }} */
  const disabledReasons = {};

  // 1) 复制能力
  let canCopy = false;
  if (!hasCopyableContent) {
    disabledReasons.copy = "这条消息没有可复制的内容";
  } else if (role === "user") {
    canCopy = true;
  } else if (role === "assistant") {
    canCopy = !streaming && completed;
    if (!canCopy) disabledReasons.copy = "回复仍在生成中，完成后可复制";
  } else {
    canCopy = m.copyable === true && !streaming;
    if (!canCopy) disabledReasons.copy = streaming ? "消息仍在更新中" : "系统提示消息不支持直接复制";
  }

  // 2) 引用能力
  const quoteSupported = e.quoteSupported !== false;
  let canQuote = false;
  if (role === "system" && m.quotable !== true) {
    disabledReasons.quote = "系统提示消息不支持引用";
  } else if (!hasCopyableContent) {
    disabledReasons.quote = "这条消息没有可引用的内容";
  } else if (!sessionAvailable) {
    disabledReasons.quote = "当前会话不可用";
  } else if (readOnly) {
    disabledReasons.quote = "当前会话为只读模式，不可引用消息";
  } else if (!quoteSupported) {
    disabledReasons.quote = "当前入口不支持引用消息";
  } else if (streaming || (role === "assistant" && !completed)) {
    disabledReasons.quote = "消息仍在生成中，完成后可引用";
  } else {
    canQuote = true;
  }

  // 3) 编辑能力（严格区分 Codex / Claude / Antigravity 三后端与侧边/子智能体边界）
  let canEdit = false;
  const backendEditCapable =
    typeof e.editSupported === "boolean"
      ? e.editSupported
      : backend === "codex"
        ? e.capabilities?.messageEdit !== false
        : e.capabilities?.messageEdit === true && (e.messageEditReady ?? true) === true;

  if (role !== "user") {
    disabledReasons.edit = "仅用户消息支持编辑并再次发送";
  } else if (isSideThread || isSubagent) {
    disabledReasons.edit = "侧边会话与子智能体不支持编辑已发送历史消息";
  } else if (m.remoteDirectSend === true) {
    disabledReasons.edit = "正在直发的临时消息暂不可编辑";
  } else if (!isLastUserMessage) {
    disabledReasons.edit = "仅最后一条可编辑的用户消息支持编辑";
  } else if (!sessionAvailable) {
    disabledReasons.edit = "当前会话不可用";
  } else if (readOnly) {
    disabledReasons.edit = "当前会话为只读模式，不可编辑消息";
  } else if (!connected) {
    disabledReasons.edit = "连接中断，恢复连接后可编辑消息";
  } else if (streaming || turnInProgress || compacting) {
    disabledReasons.edit = "当前会话正在执行或压缩，请等待结束后再编辑";
  } else if (hasPendingRequests) {
    disabledReasons.edit = "存在待处理的审批或提问，请先处理后再编辑";
  } else if (busy || stopping || pending) {
    disabledReasons.edit = "请等待当前操作完成后再编辑";
  } else if (editingMessage || editingQueuedMessage) {
    disabledReasons.edit = "当前已在编辑消息或队列内容";
  } else if (!backendEditCapable) {
    disabledReasons.edit =
      backend === "claude"
        ? "当前 Claude 会话编辑能力尚未就绪"
        : backend === "antigravity"
          ? "当前 Antigravity 会话编辑能力尚未就绪"
          : "当前会话暂不支持编辑已发送消息";
  } else {
    canEdit = true;
  }

  // 4) 分支到新聊天能力（严格对齐 history-view.js / fork.js / action-guards.js）
  const backendForkCapable =
    typeof e.forkSupported === "boolean" ? e.forkSupported : backend === "claude" ? e.capabilities?.fork === true : e.capabilities?.fork !== false;
  const forkHistorySupported = typeof e.forkHistorySupported === "boolean" ? e.forkHistorySupported : e.capabilities?.forkHistory !== false;
  const isLastVisibleTurn = e.isLastVisibleTurn !== false;
  const agyHistoryBlocked = backend === "antigravity" && !forkHistorySupported && (!isLastVisibleTurn || turnInProgress);
  const turnTerminal = !streaming && (completed || ["completed", "failed", "interrupted"].includes(turnStatus));

  const forkVisible =
    role === "assistant" && !inActivity && !isSideThread && !isSubagent && backendForkCapable && Boolean(turnId) && turnTerminal && !agyHistoryBlocked;

  const forkDisabledByEnv =
    e.forkDisabled === true ||
    !sessionAvailable ||
    readOnly ||
    !connected ||
    busy ||
    stopping ||
    pending ||
    compacting ||
    hasPendingRequests ||
    editingMessage ||
    editingQueuedMessage ||
    (backend === "antigravity" && turnInProgress);

  const forkDisabled = forkVisible ? forkDisabledByEnv : true;
  const canFork = forkVisible && !forkDisabled;

  if (!canFork) {
    if (role !== "assistant") {
      disabledReasons.fork = "仅助手回复下方支持分支到新聊天";
    } else if (inActivity) {
      disabledReasons.fork = "活动折叠区内的中间回复不支持分支";
    } else if (isSideThread || isSubagent) {
      disabledReasons.fork = "侧边会话与子智能体不支持分支到新聊天";
    } else if (!backendForkCapable) {
      disabledReasons.fork = backend === "claude" ? "当前 Claude 会话不支持分支到新聊天" : "当前会话暂不支持分支到新聊天";
    } else if (!turnId) {
      disabledReasons.fork = "当前回复缺少可分支的轮次标识";
    } else if (!turnTerminal) {
      disabledReasons.fork = "请等待当前回复完成后再分支";
    } else if (agyHistoryBlocked) {
      disabledReasons.fork = "当前 Antigravity CLI 版本仅支持从最后一条已结束回复分支";
    } else if (!sessionAvailable) {
      disabledReasons.fork = "当前会话不可用";
    } else if (readOnly) {
      disabledReasons.fork = "当前会话为只读模式，不可创建分支";
    } else if (!connected) {
      disabledReasons.fork = "连接中断，恢复连接后可创建分支";
    } else if (hasPendingRequests) {
      disabledReasons.fork = "存在待处理的审批或提问，请先处理后再分支";
    } else if (editingMessage || editingQueuedMessage) {
      disabledReasons.fork = "请先完成或取消当前消息编辑";
    } else if (busy || stopping || pending || compacting || turnInProgress) {
      disabledReasons.fork = "请等待当前执行或操作完成后再分支";
    } else {
      disabledReasons.fork = "当前暂不可分支到新聊天";
    }
  }

  // 5) 回溯能力（三后端差异：AGY 支持受控 /rewind；Codex 默认走编辑/分支；Claude 远程不代执行原生终端 /rewind）
  let canRewind = false;
  const backendRewindCapable =
    typeof e.rewindSupported === "boolean"
      ? e.rewindSupported
      : e.capabilities?.rewind === true || (backend === "antigravity" && role === "user" && isLastUserMessage && backendEditCapable);

  if (role === "system") {
    disabledReasons.rewind = "系统消息不支持回溯";
  } else if (isSideThread || isSubagent) {
    disabledReasons.rewind = "侧边会话与子智能体不支持回溯";
  } else if (!backendRewindCapable) {
    disabledReasons.rewind =
      backend === "claude"
        ? "Claude 原生回溯（/rewind）仅支持在原版终端确认"
        : backend === "codex"
          ? "Codex 会话请使用编辑末条消息或分支到新聊天"
          : "当前 Antigravity 会话不支持回溯此消息";
  } else if (!sessionAvailable) {
    disabledReasons.rewind = "当前会话不可用";
  } else if (readOnly) {
    disabledReasons.rewind = "当前会话为只读模式，不可执行回溯";
  } else if (!connected) {
    disabledReasons.rewind = "连接中断，恢复连接后可回溯";
  } else if (streaming || turnInProgress || compacting) {
    disabledReasons.rewind = "请等待当前执行或压缩完成后再回溯";
  } else if (hasPendingRequests) {
    disabledReasons.rewind = "存在待处理的审批或提问，请先处理后再回溯";
  } else if (busy || stopping || pending || editingMessage || editingQueuedMessage) {
    disabledReasons.rewind = "请等待当前操作完成后再回溯";
  } else if (!turnId && !messageId) {
    disabledReasons.rewind = "当前消息缺少可回溯的标识";
  } else {
    canRewind = true;
  }

  return Object.freeze({
    role,
    backend,
    streaming,
    completed,
    isLastUserMessage,
    messageId,
    turnId,
    sentAtMs,
    canCopy,
    canQuote,
    canEdit,
    canFork,
    forkVisible,
    forkDisabled,
    canRewind,
    disabledReasons: Object.freeze(disabledReasons),
  });
}

/**
 * 构建消息对象的声明式动作/菜单描述器列表。
 *
 * @param {MessageObjectInput | null | undefined} message
 * @param {MessageObjectEnv | null | undefined} [env]
 * @param {MessageMenuHandlers | null | undefined} [handlers]
 * @returns {ObjectMenuDescriptor[]}
 */
export function buildMessageMenuDescriptors(message, env, handlers) {
  const m = message && typeof message === "object" ? message : {};
  const h = handlers && typeof handlers === "object" ? handlers : {};
  const descriptor = describeMessageObject(m, env);
  const includeDisabled = h.includeDisabled === true;
  const placementFilter = h.placement || "all";

  /** @type {ObjectMenuDescriptor[]} */
  const items = [];
  const acceptsPlacement = (/** @type {"inline" | "overflow"} */ placement) => placementFilter === "all" || placementFilter === placement;

  if (acceptsPlacement("inline") && (descriptor.canCopy || includeDisabled)) {
    const label = descriptor.role === "user" ? "复制用户消息" : descriptor.role === "assistant" ? "复制回复" : "复制消息";
    const disabled = !descriptor.canCopy;
    items.push({
      value: "copy",
      label,
      icon: "copy",
      placement: "inline",
      disabled,
      ...(disabled && descriptor.disabledReasons.copy ? { disabledReason: descriptor.disabledReasons.copy } : {}),
      ...(typeof h.onCopy === "function" ? { action: () => h.onCopy?.(m) } : {}),
    });
  }

  if (acceptsPlacement("inline") && typeof h.onQuote === "function" && (descriptor.canQuote || includeDisabled)) {
    const disabled = !descriptor.canQuote;
    items.push({
      value: "quote",
      label: "引用消息",
      icon: "quote",
      placement: "inline",
      disabled,
      ...(disabled && descriptor.disabledReasons.quote ? { disabledReason: descriptor.disabledReasons.quote } : {}),
      action: () => h.onQuote?.(m),
    });
  }

  if (acceptsPlacement("inline") && (descriptor.canEdit || (includeDisabled && descriptor.role === "user"))) {
    const disabled = !descriptor.canEdit;
    items.push({
      value: "edit",
      label: "编辑并再次发送",
      icon: "edit",
      placement: "inline",
      disabled,
      ...(disabled && descriptor.disabledReasons.edit ? { disabledReason: descriptor.disabledReasons.edit } : {}),
      ...(typeof h.onEdit === "function" ? { action: () => h.onEdit?.(m) } : {}),
    });
  }

  if (acceptsPlacement("overflow") && (descriptor.forkVisible || (includeDisabled && descriptor.role === "assistant"))) {
    const disabled = !descriptor.canFork;
    items.push({
      value: "fork",
      label: "分支到新聊天",
      icon: "fork",
      placement: "overflow",
      disabled,
      ...(disabled && descriptor.disabledReasons.fork ? { disabledReason: descriptor.disabledReasons.fork } : {}),
      ...(typeof h.onFork === "function" ? { action: () => h.onFork?.(descriptor.turnId, m) } : {}),
    });
  }

  if (acceptsPlacement("overflow") && typeof h.onRewind === "function" && (descriptor.canRewind || includeDisabled)) {
    const disabled = !descriptor.canRewind;
    items.push({
      value: "rewind",
      label: "回溯到此消息",
      icon: "retry",
      placement: "overflow",
      disabled,
      ...(disabled && descriptor.disabledReasons.rewind ? { disabledReason: descriptor.disabledReasons.rewind } : {}),
      action: () => h.onRewind?.(m),
    });
  }

  return items;
}

// ---------------------------------------------------------------------------
// 3. 后台任务 / 子智能体对象能力描述器
// ---------------------------------------------------------------------------

/**
 * 统一任务/子智能体状态元数据（覆盖统一九状态 + 后台任务六态）。
 *
 * @type {{ readonly [key: string]: { phase: TaskLifecyclePhase, label: string, icon: string } }}
 */
const TASK_STATUS_TABLE = Object.freeze({
  // 运行态与等待态
  running: { phase: "running", label: "执行中", icon: "sessionActive" },
  inProgress: { phase: "running", label: "执行中", icon: "sessionActive" },
  active: { phase: "running", label: "执行中", icon: "sessionActive" },
  background: { phase: "running", label: "后台任务运行中", icon: "terminal" },
  waiting: { phase: "waiting", label: "等待处理", icon: "chatMore" },
  approval: { phase: "waiting", label: "等待你的审批", icon: "textCheck" },
  reply: { phase: "waiting", label: "等待你的回复", icon: "chatMore" },
  scheduled: { phase: "pending", label: "待定时发送", icon: "clock" },
  occupied: { phase: "blocked", label: "已在另一个应用中打开", icon: "sessionLock" },
  idle: { phase: "idle", label: "空闲", icon: "queue" },
  // 终态
  completed: { phase: "terminal", label: "已完成", icon: "toolDone" },
  done: { phase: "terminal", label: "已完成", icon: "toolDone" },
  succeeded: { phase: "terminal", label: "已完成", icon: "toolDone" },
  unread: { phase: "terminal", label: "有未读消息", icon: "toolDone" },
  failed: { phase: "terminal", label: "执行失败", icon: "toolFailed" },
  error: { phase: "terminal", label: "执行失败", icon: "toolFailed" },
  stopped: { phase: "terminal", label: "已停止", icon: "toolInterrupted" },
  cancelled: { phase: "terminal", label: "已取消", icon: "toolInterrupted" },
  canceled: { phase: "terminal", label: "已取消", icon: "toolInterrupted" },
  interrupted: { phase: "terminal", label: "已停止", icon: "toolInterrupted" },
  // 未知待核对
  unknown: { phase: "unknown", label: "状态待核对", icon: "toolUnknown" },
});

/**
 * 生成默认任务标题。
 *
 * @param {TaskObjectInput} task
 * @param {TaskObjectKind} kind
 * @returns {string}
 */
function resolveTaskTitle(task, kind) {
  if (typeof task.name === "string" && task.name.trim()) return task.name.trim();
  if (typeof task.command === "string" && task.command.trim()) return task.command.trim();
  switch (kind) {
    case "shell":
      return "后台命令";
    case "monitor":
      return "监控";
    case "agent":
      return "后台子代理";
    case "subagent":
      return "子智能体";
    default:
      return "后台任务";
  }
}

/**
 * 归一化停止回执状态。
 *
 * @param {TaskObjectInput} task
 * @returns {TaskStopReceiptState}
 */
function normalizeStopReceiptState(task) {
  const raw = typeof task.stopReceiptState === "string" ? task.stopReceiptState.trim().toLowerCase() : "";
  if (raw === "requesting" || raw === "requested" || raw === "unknown" || raw === "failed" || raw === "none") {
    return raw;
  }
  if (task.stopRequested === true) return "requested";
  return "none";
}

/**
 * 归一化任务状态键（若存在终态 outcome 则按子智能体口径优先解析）。
 *
 * @param {TaskObjectInput} task
 * @returns {string}
 */
function resolveTaskStatusKey(task) {
  const status = typeof task.status === "string" ? task.status.trim() : "";
  const outcome = typeof task.outcome === "string" ? task.outcome.trim() : "";
  if (status && Object.hasOwn(TASK_STATUS_TABLE, status)) {
    if (status === "completed" && outcome && Object.hasOwn(TASK_STATUS_TABLE, outcome)) {
      return outcome;
    }
    return status;
  }
  if (outcome && Object.hasOwn(TASK_STATUS_TABLE, outcome)) return outcome;
  return "unknown";
}

/**
 * 描述后台任务 / 子智能体对象的统一状态文案与能力矩阵。
 *
 * @param {TaskObjectInput | null | undefined} task
 * @param {TaskObjectEnv | null | undefined} [env]
 * @returns {TaskCapabilityDescriptor}
 */
export function describeTaskObject(task, env) {
  const t = task && typeof task === "object" ? task : {};
  const e = env && typeof env === "object" ? env : {};
  const id = typeof t.id === "string" ? t.id.trim() : "";
  const kind = normalizeBackgroundTaskKind(t.kind, { allowSubagent: true, matchCommand: true });
  const title = resolveTaskTitle(t, kind);
  const statusKey = resolveTaskStatusKey(t);
  const meta = TASK_STATUS_TABLE[statusKey] || TASK_STATUS_TABLE.unknown;
  const phase = meta.phase;
  const isRunning = phase === "running" || phase === "waiting";
  const isTerminal = phase === "terminal";
  const isUnknown = phase === "unknown";

  const readOnly = e.readOnly === true;
  const connected = e.connected !== false;
  const sessionAvailable = e.sessionAvailable !== false;
  const readFailed = e.readFailed === true || Boolean(typeof e.readReason === "string" && e.readReason.trim());
  const summaryOnly = t.summaryOnly === true || id.startsWith("summary:");

  // 终态任务自动忽略滞后的停止回执状态（自然完成仍显示“已完成”，不伪装为“已停止”）
  const stopReceiptState = isTerminal ? "none" : normalizeStopReceiptState(t);
  const stopOutcomeUnknown = stopReceiptState === "unknown";
  const stopPending = stopReceiptState === "requesting" || stopReceiptState === "requested" || stopOutcomeUnknown;
  const stopLabel =
    stopReceiptState === "requesting" ? "正在请求停止" : stopReceiptState === "requested" ? "已请求停止" : stopOutcomeUnknown ? "结果待确认" : "停止任务";

  /** @type {{ [key: string]: string }} */
  const disabledReasons = {};

  // 1) 停止能力
  const supportsStop = e.supportsStop !== false;
  const taskAllowsStop = typeof t.canStop === "boolean" ? t.canStop : kind !== "subagent";
  const hasStopToken = t.token === undefined ? true : Boolean(typeof t.token === "string" && t.token.trim());
  let canStop = false;
  if (isTerminal) {
    disabledReasons.stop = "任务已结束，无需停止";
  } else if (isUnknown) {
    disabledReasons.stop = "任务状态待核对，暂不可停止";
  } else if (!isRunning) {
    disabledReasons.stop = "任务未处于运行状态，不可停止";
  } else if (summaryOnly) {
    disabledReasons.stop = "摘要模式缺少原生任务身份，无法单独停止";
  } else if (stopOutcomeUnknown) {
    disabledReasons.stop = "停止结果待核对，请等待原生状态同步，切勿重复停止";
  } else if (stopReceiptState === "requesting") {
    disabledReasons.stop = "正在提交停止请求，请稍候";
  } else if (stopReceiptState === "requested") {
    disabledReasons.stop = "已发送停止请求，等待任务退出";
  } else if (!supportsStop || !taskAllowsStop) {
    disabledReasons.stop = kind === "subagent" ? "当前子智能体为只读视图，不支持直接停止" : "当前任务不支持远程停止";
  } else if (!sessionAvailable) {
    disabledReasons.stop = "当前会话不可用";
  } else if (readOnly) {
    disabledReasons.stop = "当前会话为只读模式，禁止停止任务";
  } else if (!connected) {
    disabledReasons.stop = "连接已断开，恢复连接后可停止任务";
  } else if (readFailed) {
    disabledReasons.stop = (typeof e.readReason === "string" && e.readReason.trim()) || "任务状态读取失败，暂不可停止";
  } else if (!hasStopToken) {
    disabledReasons.stop = "缺少有效的原生停止令牌";
  } else {
    canStop = true;
  }

  // 2) 重试能力
  const supportsRetry = e.supportsRetry !== false;
  const canRetryStatus =
    statusKey === "failed" ||
    statusKey === "error" ||
    statusKey === "stopped" ||
    statusKey === "cancelled" ||
    statusKey === "canceled" ||
    statusKey === "interrupted";
  let canRetry = false;
  if (!isTerminal || !canRetryStatus) {
    disabledReasons.retry = isRunning ? "任务仍在运行中，不可重试" : "仅失败或已停止的任务支持重试";
  } else if (t.retryable !== true) {
    disabledReasons.retry = "当前任务未开放重试能力";
  } else if (!supportsRetry) {
    disabledReasons.retry = "当前入口不支持重试任务";
  } else if (!sessionAvailable) {
    disabledReasons.retry = "当前会话不可用";
  } else if (readOnly) {
    disabledReasons.retry = "当前会话为只读模式，禁止重试任务";
  } else if (!connected) {
    disabledReasons.retry = "连接已断开，恢复连接后可重试任务";
  } else {
    canRetry = true;
  }

  // 3) 打开详情能力
  const supportsOpenDetail = e.supportsOpenDetail !== false;
  const canOpenDetail = Boolean(id) && !summaryOnly && supportsOpenDetail;
  if (!canOpenDetail) {
    if (summaryOnly) disabledReasons.openDetail = "数量摘要没有独立任务身份，无法查看详情";
    else if (!id) disabledReasons.openDetail = "缺少任务标识，无法查看详情";
    else disabledReasons.openDetail = "当前入口不支持查看任务详情";
  }

  // 4) 复制输出能力
  const supportsCopyOutput = e.supportsCopyOutput !== false;
  const hasOutputText = (typeof t.output === "string" && t.output.length > 0) || (typeof t.summary === "string" && t.summary.length > 0);
  const canCopyOutput = supportsCopyOutput && hasOutputText;
  if (!canCopyOutput) {
    disabledReasons.copyOutput = !supportsCopyOutput ? "当前入口不支持复制任务输出" : "当前任务暂无可复制的输出";
  }

  return Object.freeze({
    id,
    kind,
    title,
    status: statusKey,
    phase,
    isRunning,
    isTerminal,
    isUnknown,
    statusLabel: meta.label,
    statusIcon: meta.icon,
    stopReceiptState,
    stopLabel,
    stopPending,
    stopOutcomeUnknown,
    canStop,
    canRetry,
    canOpenDetail,
    canCopyOutput,
    disabledReasons: Object.freeze(disabledReasons),
  });
}

/**
 * 构建后台任务 / 子智能体的声明式动作描述器列表。
 *
 * @param {TaskObjectInput | null | undefined} task
 * @param {TaskObjectEnv | null | undefined} [env]
 * @param {TaskActionHandlers | null | undefined} [handlers]
 * @returns {ObjectMenuDescriptor[]}
 */
export function buildTaskActionDescriptors(task, env, handlers) {
  const t = task && typeof task === "object" ? task : {};
  const h = handlers && typeof handlers === "object" ? handlers : {};
  const descriptor = describeTaskObject(t, env);
  const includeDisabled = h.includeDisabled === true;

  /** @type {ObjectMenuDescriptor[]} */
  const actions = [];

  if (typeof h.onOpenDetail === "function" && (descriptor.canOpenDetail || includeDisabled)) {
    const disabled = !descriptor.canOpenDetail;
    actions.push({
      value: "openDetail",
      label: "查看详情",
      icon: "eye",
      disabled,
      ...(disabled && descriptor.disabledReasons.openDetail ? { disabledReason: descriptor.disabledReasons.openDetail } : {}),
      action: () => h.onOpenDetail?.(t),
    });
  }

  // 停止动作：在运行态即使已提交/待确认停止回执也保留禁用展示，向用户反馈真实回执状态（对齐 task-views.js）。
  const showStop = descriptor.canStop || (!descriptor.isTerminal && descriptor.stopPending) || includeDisabled;
  if (showStop && (typeof h.onStop === "function" || descriptor.stopPending || includeDisabled)) {
    const disabled = !descriptor.canStop;
    actions.push({
      value: "stop",
      label: descriptor.stopLabel,
      icon: "stop",
      variant: "danger-soft",
      danger: true,
      loading: descriptor.stopReceiptState === "requesting",
      disabled,
      ...(disabled && descriptor.disabledReasons.stop ? { disabledReason: descriptor.disabledReasons.stop } : {}),
      ...(typeof h.onStop === "function" ? { action: () => h.onStop?.(t) } : {}),
    });
  }

  if (typeof h.onRetry === "function" && (descriptor.canRetry || includeDisabled)) {
    const disabled = !descriptor.canRetry;
    actions.push({
      value: "retry",
      label: "重试任务",
      icon: "retry",
      disabled,
      ...(disabled && descriptor.disabledReasons.retry ? { disabledReason: descriptor.disabledReasons.retry } : {}),
      action: () => h.onRetry?.(t),
    });
  }

  if (typeof h.onCopyOutput === "function" && (descriptor.canCopyOutput || includeDisabled)) {
    const outputText = typeof t.output === "string" && t.output.length > 0 ? t.output : typeof t.summary === "string" ? t.summary : "";
    const disabled = !descriptor.canCopyOutput;
    actions.push({
      value: "copyOutput",
      label: "复制输出",
      icon: "copy",
      disabled,
      ...(disabled && descriptor.disabledReasons.copyOutput ? { disabledReason: descriptor.disabledReasons.copyOutput } : {}),
      action: () => h.onCopyOutput?.(outputText, t),
    });
  }

  return actions;
}

// ---------------------------------------------------------------------------
// 4. 工具输出安全展示管线描述器（衔接 Phase 3 elves-session-store deferOutput）
// ---------------------------------------------------------------------------

/**
 * 纯无 DOM UTF-8 字节长度计算（正确处理代理对，兼容空值与非字符串）。
 *
 * @param {unknown} value
 * @returns {number}
 */
export function utf8ByteLength(value) {
  const text = String(value ?? "");
  let bytes = 0;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code < 0x80) bytes += 1;
    else if (code < 0x800) bytes += 2;
    else if (code >= 0xd800 && code <= 0xdbff && i + 1 < text.length) {
      bytes += 4;
      i += 1;
    } else {
      bytes += 3;
    }
  }
  return bytes;
}

/**
 * 格式化字节体积为人类可读文本。
 *
 * @param {number | null} byteLen
 * @returns {string}
 */
function formatByteLength(byteLen) {
  if (typeof byteLen !== "number" || !Number.isFinite(byteLen) || byteLen < 0) return "";
  if (byteLen < 1024) return `${Math.floor(byteLen)} B`;
  if (byteLen < 1024 * 1024) return `${(byteLen / 1024).toFixed(1)} KB`;
  return `${(byteLen / (1024 * 1024)).toFixed(1)} MB`;
}

/**
 * 按字符预算安全裁剪文本，避免切半 UTF-16 代理对导致末尾乱码。
 *
 * @param {string} text
 * @param {number} maxChars
 * @returns {string}
 */
function safeSliceChars(text, maxChars) {
  if (!Number.isFinite(maxChars) || maxChars <= 0) return "";
  if (text.length <= maxChars) return text;
  let end = Math.floor(maxChars);
  const lastCode = text.charCodeAt(end - 1);
  if (lastCode >= 0xd800 && lastCode <= 0xdbff) {
    end -= 1;
  }
  return text.slice(0, Math.max(0, end));
}

// 与 crates/elves-session-store/src/blob_codec.rs 保持一致的延迟拆离字段白名单；
// 严禁包含 `result`，防止拦截 mcpToolCall / dynamicToolCall / webSearch 的常规业务返回对象。
const DEFERRED_TOP_LEVEL_FIELDS = Object.freeze(["deferredOutput", "backgroundOutput", "aggregatedOutput", "output", "stdout", "stderr", "diff", "content"]);
const DEFERRED_CHANGE_FIELDS = Object.freeze(["diff", "patch", "content"]);

/**
 * 读取存根中合法的非空 `blobId`（兼容 `blobId` / `blob_id`）。
 *
 * @param {{ [key: string]: unknown }} obj
 * @returns {string}
 */
function readDeferredStubBlobId(obj) {
  if (typeof obj.blobId === "string" && obj.blobId.trim()) return obj.blobId.trim();
  if (typeof obj.blob_id === "string" && obj.blob_id.trim()) return obj.blob_id.trim();
  return "";
}

/**
 * 读取存根中的预览文本（兼容 `preview` / `previewText` / `text`）。
 *
 * @param {DeferredToolOutputStub} stub
 * @returns {string}
 */
function readDeferredStubPreview(stub) {
  if (typeof stub.preview === "string") return stub.preview;
  if (typeof stub.previewText === "string") return stub.previewText;
  if (typeof stub.text === "string") return stub.text;
  return "";
}

/**
 * 读取存根中的原始字节数（兼容 `byteLen` / `byte_len` / `bytes`）。
 *
 * @param {DeferredToolOutputStub} stub
 * @param {string} rawPreview
 * @returns {number | null}
 */
function readDeferredStubByteLen(stub, rawPreview) {
  if (typeof stub.byteLen === "number" && Number.isFinite(stub.byteLen) && stub.byteLen >= 0) {
    return Math.floor(stub.byteLen);
  }
  if (typeof stub.byte_len === "number" && Number.isFinite(stub.byte_len) && stub.byte_len >= 0) {
    return Math.floor(stub.byte_len);
  }
  if (typeof stub.bytes === "number" && Number.isFinite(stub.bytes) && stub.bytes >= 0) {
    return Math.floor(stub.bytes);
  }
  return rawPreview ? utf8ByteLength(rawPreview) : null;
}

/**
 * 判定值是否为 `ARCH-001` Phase 3 `deferOutput` 延迟存储存根（严格对齐 `blob_codec.rs` 契约）。
 * 必须具备 `deferred === true` 与非空字符串 `blobId`（或 `blob_id`），且可选的 `byteLen`/`byte_len`/`bytes`
 * 须为有限非负数、`preview`/`previewText` 须为字符串，避免误判常规业务 JSON（如 `{ deferred: true, orderId }`）。
 *
 * @param {unknown} value
 * @returns {value is DeferredToolOutputStub}
 */
export function isDeferredToolOutputStub(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const obj = /** @type {{ [key: string]: unknown }} */ (value);
  if (obj.deferred !== true) return false;
  if (obj.blobId !== undefined && obj.blobId !== null && typeof obj.blobId !== "string") return false;
  if (obj.blob_id !== undefined && obj.blob_id !== null && typeof obj.blob_id !== "string") return false;
  if (!readDeferredStubBlobId(obj)) return false;
  for (const lenKey of ["byteLen", "byte_len", "bytes"]) {
    const lenVal = obj[lenKey];
    if (lenVal !== undefined && lenVal !== null) {
      if (typeof lenVal !== "number" || !Number.isFinite(lenVal) || lenVal < 0) return false;
    }
  }
  for (const previewKey of ["preview", "previewText"]) {
    const previewVal = obj[previewKey];
    if (previewVal !== undefined && previewVal !== null && typeof previewVal !== "string") return false;
  }
  return true;
}

/**
 * @typedef {Object} ExtractedDeferredHit
 * @property {DeferredToolOutputStub} stub
 * @property {boolean} isFinalBackground
 * @property {string | null} fieldName
 * @property {string | null} compositePreview
 * @property {number | null} totalByteLen
 * @property {Array<{ stub: DeferredToolOutputStub, blobId: string, byteLen: number | null, fieldName: string, path: string | null, previewText: string }>} deferredEntries
 */

/**
 * 从工具条目或直接入参中提取 `deferOutput` 存根（若存在）。
 * 仅扫描与 `blob_codec.rs` 一致的拆离字段，不触碰 `result` 等业务返回载荷。
 *
 * @param {unknown} item
 * @returns {ExtractedDeferredHit | null}
 */
function extractDeferredStub(item) {
  if (isDeferredToolOutputStub(item)) {
    return {
      stub: item,
      isFinalBackground: false,
      fieldName: null,
      compositePreview: null,
      totalByteLen: null,
      deferredEntries: [],
    };
  }
  if (!item || typeof item !== "object" || Array.isArray(item)) return null;
  const obj = /** @type {{ [key: string]: unknown }} */ (item);

  // commandExecution 同时存在已补水的非空有效字符串 backgroundOutput 与早期 deferred aggregatedOutput 时，
  // 必须优先展示已补水的最终 backgroundOutput；若 backgroundOutput 为空串/纯空白占位，则继续检查其余延迟存根，
  // 避免 backgroundOutput === "" 误屏蔽 aggregatedOutput 的延迟水合（若无任何延迟存根，扫描结束后自然返回 null）。
  if (obj.type === "commandExecution") {
    if (typeof obj.backgroundOutput === "string" && obj.backgroundOutput.trim().length > 0) {
      return null;
    }
    if (isDeferredToolOutputStub(obj.backgroundOutput)) {
      return {
        stub: obj.backgroundOutput,
        isFinalBackground: true,
        fieldName: "backgroundOutput",
        compositePreview: null,
        totalByteLen: null,
        deferredEntries: [],
      };
    }
  }

  for (const field of DEFERRED_TOP_LEVEL_FIELDS) {
    if (obj.type === "userMessage" && field === "content") continue;
    const candidate = obj[field];
    if (isDeferredToolOutputStub(candidate)) {
      return {
        stub: candidate,
        isFinalBackground: obj.type === "commandExecution" && field === "backgroundOutput",
        fieldName: field,
        compositePreview: null,
        totalByteLen: null,
        deferredEntries: [],
      };
    }
  }

  // 对齐 blob_codec.rs：扫描 fileChange 等条目的 changes[*].{diff,patch,content} 延迟存根，
  // 保留文件路径与各变更预览摘要，避免把非字符串 diff 渲染为空。
  if (Array.isArray(obj.changes) && obj.changes.length > 0) {
    /** @type {Array<{ stub: DeferredToolOutputStub, blobId: string, byteLen: number | null, fieldName: string, path: string | null, previewText: string }>} */
    const deferredEntries = [];
    /** @type {string[]} */
    const previewBlocks = [];
    for (let idx = 0; idx < obj.changes.length; idx++) {
      const change = obj.changes[idx];
      if (!change || typeof change !== "object" || Array.isArray(change)) continue;
      const c = /** @type {{ [key: string]: unknown }} */ (change);
      const pathText = typeof c.path === "string" ? c.path : "";
      /** @type {string[]} */
      const stubPreviews = [];
      let matchedInChange = false;
      for (const field of DEFERRED_CHANGE_FIELDS) {
        const candidate = c[field];
        if (isDeferredToolOutputStub(candidate)) {
          matchedInChange = true;
          const blobId = readDeferredStubBlobId(/** @type {{ [key: string]: unknown }} */ (candidate));
          const rawPreview = readDeferredStubPreview(candidate);
          const byteLen = readDeferredStubByteLen(candidate, rawPreview);
          deferredEntries.push({
            stub: candidate,
            blobId,
            byteLen,
            fieldName: `changes[${idx}].${field}`,
            path: pathText || null,
            previewText: rawPreview,
          });
          if (rawPreview) stubPreviews.push(rawPreview);
        }
      }
      if (matchedInChange) {
        const bodyPreview = stubPreviews.join("\n");
        const block = pathText && bodyPreview ? `${pathText}\n${bodyPreview}` : pathText || bodyPreview;
        if (block) previewBlocks.push(block);
      } else {
        const plainBody = typeof c.diff === "string" ? c.diff : typeof c.patch === "string" ? c.patch : typeof c.content === "string" ? c.content : "";
        const block = pathText && plainBody ? `${pathText}\n${plainBody}` : pathText || plainBody;
        if (block) previewBlocks.push(block);
      }
    }
    if (deferredEntries.length > 0) {
      let totalByteLen = 0;
      let hasKnownByteLen = false;
      for (const entry of deferredEntries) {
        if (typeof entry.byteLen === "number" && Number.isFinite(entry.byteLen)) {
          totalByteLen += entry.byteLen;
          hasKnownByteLen = true;
        }
      }
      return {
        stub: deferredEntries[0].stub,
        isFinalBackground: false,
        fieldName: deferredEntries[0].fieldName,
        compositePreview: previewBlocks.join("\n\n"),
        totalByteLen: hasKnownByteLen ? totalByteLen : null,
        deferredEntries,
      };
    }
  }

  return null;
}

/**
 * 将非 deferred 的常规工具条目转换为展示文本（与 tool-output.js 原逻辑保持一致）。
 *
 * @param {unknown} item
 * @param {boolean} fallbackJson
 * @returns {{ text: string, isFinalBackground: boolean, backendTruncated: boolean, declaredByteLen: number | null }}
 */
function extractRegularToolText(item, fallbackJson) {
  if (typeof item === "string") {
    return { text: item, isFinalBackground: false, backendTruncated: false, declaredByteLen: null };
  }
  if (!item || typeof item !== "object") {
    return { text: "", isFinalBackground: false, backendTruncated: false, declaredByteLen: null };
  }
  const obj = /** @type {{ [key: string]: unknown }} */ (item);
  const declaredByteLen =
    typeof obj.byteLen === "number" && Number.isFinite(obj.byteLen) && obj.byteLen >= 0
      ? Math.floor(obj.byteLen)
      : typeof obj.byte_len === "number" && Number.isFinite(obj.byte_len) && obj.byte_len >= 0
        ? Math.floor(obj.byte_len)
        : null;

  if (obj.type === "commandExecution") {
    const isFinalBackground = typeof obj.backgroundOutput === "string";
    const raw = isFinalBackground
      ? /** @type {string} */ (obj.backgroundOutput)
      : typeof obj.aggregatedOutput === "string" && obj.aggregatedOutput.length > 0
        ? obj.aggregatedOutput
        : typeof obj.output === "string"
          ? obj.output
          : "";
    const backendTruncated = (isFinalBackground && obj.backgroundOutputTruncated === true) || obj.outputTruncated === true || obj.truncated === true;
    return { text: raw, isFinalBackground, backendTruncated, declaredByteLen };
  }

  if (obj.type === "reasoning") {
    const parts = [obj.summary, obj.content].flatMap(value => {
      if (Array.isArray(value)) {
        return value.map(entry => {
          if (typeof entry === "string") return entry;
          if (entry && typeof entry === "object" && typeof (/** @type {{ text?: unknown }} */ (entry).text) === "string") {
            return /** @type {{ text: string }} */ (entry).text;
          }
          return entry == null ? "" : String(entry);
        });
      }
      return [typeof value === "string" ? value : value == null ? "" : String(value)];
    });
    return {
      text: parts.join("\n\n"),
      isFinalBackground: false,
      backendTruncated: obj.outputTruncated === true || obj.truncated === true,
      declaredByteLen,
    };
  }

  if (obj.type === "fileChange") {
    const changes = Array.isArray(obj.changes) ? obj.changes : [];
    const text = changes
      .map(change => {
        const c = change && typeof change === "object" ? /** @type {{ [key: string]: unknown }} */ (change) : {};
        const pathText = typeof c.path === "string" ? c.path : "";
        const bodyText = typeof c.diff === "string" ? c.diff : typeof c.patch === "string" ? c.patch : typeof c.content === "string" ? c.content : "";
        return `${pathText}\n${bodyText}`;
      })
      .join("\n\n");
    return {
      text,
      isFinalBackground: false,
      backendTruncated: obj.outputTruncated === true || obj.truncated === true,
      declaredByteLen,
    };
  }

  if (obj.type === "error") {
    const text = typeof obj.message === "string" ? obj.message : obj.message == null ? "" : String(obj.message);
    return { text, isFinalBackground: false, backendTruncated: false, declaredByteLen };
  }

  // 除 commandExecution / reasoning / fileChange / error 外的未知条目类型一律沿用原 JSON 序列化回退，
  // 避免含空字符串 output/text 的条目（如 imageGeneration）被误短路为 empty 丢失完整载荷。
  if (!fallbackJson) {
    return { text: "", isFinalBackground: false, backendTruncated: false, declaredByteLen };
  }
  let serialized = "";
  try {
    serialized = JSON.stringify(item, null, 2) || "";
  } catch {
    serialized = String(item);
  }
  return {
    text: serialized,
    isFinalBackground: false,
    backendTruncated: obj.outputTruncated === true || obj.truncated === true,
    declaredByteLen,
  };
}

/**
 * 为 `deferOutput` 存根（`{ deferred: true, blobId, byteLen, preview }`）与常规工具输出
 * 生成统一的安全摘要、截断标记、补水动作需求与展示管线元数据。
 *
 * @param {unknown} item
 * @param {ToolOutputPipelineOptions | null | undefined} [options]
 * @returns {ToolOutputPipelineDescriptor}
 */
export function describeToolOutputPipeline(item, options) {
  const opts = options && typeof options === "object" ? options : {};
  const maxInlineChars =
    typeof opts.maxInlineChars === "number" && Number.isFinite(opts.maxInlineChars) && opts.maxInlineChars > 0
      ? Math.floor(opts.maxInlineChars)
      : DEFAULT_TOOL_OUTPUT_INLINE_CHARS;
  const maxPreviewChars =
    typeof opts.maxPreviewChars === "number" && Number.isFinite(opts.maxPreviewChars) && opts.maxPreviewChars > 0
      ? Math.floor(opts.maxPreviewChars)
      : DEFAULT_TOOL_OUTPUT_PREVIEW_CHARS;
  const fallbackJson = opts.fallbackJson !== false;
  const streaming = opts.streaming === true;
  const canHydrate = opts.canHydrate !== false;

  const deferredHit = extractDeferredStub(item);
  if (deferredHit) {
    const { stub, isFinalBackground, fieldName, compositePreview, totalByteLen, deferredEntries } = deferredHit;
    const blobId = readDeferredStubBlobId(/** @type {{ [key: string]: unknown }} */ (stub)) || null;
    const rawPreview = compositePreview !== null ? compositePreview : readDeferredStubPreview(stub);
    const previewText = safeSliceChars(rawPreview, maxPreviewChars);
    const rawByteLen = totalByteLen !== null ? totalByteLen : readDeferredStubByteLen(stub, rawPreview);
    const formattedSize = formatByteLength(rawByteLen);
    const mimeType = typeof stub.mimeType === "string" && stub.mimeType.trim() ? stub.mimeType.trim() : null;
    const needsHydration = Boolean(blobId);
    const hydratable = needsHydration && canHydrate;
    // 无补水回调或不可补水时仅说明“已延迟存储”，不误导用户“点击加载完整内容”。
    const summaryText = hydratable
      ? formattedSize
        ? `完整输出已延迟存储（${formattedSize}），点击加载完整内容`
        : "完整输出已延迟存储，点击加载完整内容"
      : formattedSize
        ? `完整输出已延迟存储（${formattedSize}）`
        : "完整输出已延迟存储";
    /** @type {DeferredToolOutputEntry[]} */
    const deferredBlobs =
      deferredEntries.length > 0
        ? deferredEntries.map(entry =>
            Object.freeze({
              blobId: entry.blobId,
              byteLen: entry.byteLen,
              fieldName: entry.fieldName,
              path: entry.path,
              previewText: safeSliceChars(entry.previewText, maxPreviewChars),
            }),
          )
        : blobId
          ? [
              Object.freeze({
                blobId,
                byteLen: rawByteLen,
                fieldName: fieldName || "",
                path: null,
                previewText,
              }),
            ]
          : [];

    return Object.freeze({
      mode: "deferred",
      needsHydration,
      blobId,
      byteLen: rawByteLen,
      formattedSize,
      previewText,
      fullText: previewText,
      truncated: true,
      backendTruncated: true,
      clientTruncated: rawPreview.length > previewText.length,
      isFinalBackground,
      totalChars: rawPreview.length,
      remainingChars: Math.max(0, rawPreview.length - previewText.length),
      summaryText,
      hydrationActionLabel: hydratable ? "加载完整输出" : "",
      mimeType,
      fieldName,
      deferredBlobs: Object.freeze(deferredBlobs),
    });
  }

  const extracted = extractRegularToolText(item, fallbackJson);
  const fullText = extracted.text;
  if (!fullText.length) {
    return Object.freeze({
      mode: "empty",
      needsHydration: false,
      blobId: null,
      byteLen: 0,
      formattedSize: "0 B",
      previewText: "",
      fullText: "",
      truncated: false,
      backendTruncated: false,
      clientTruncated: false,
      isFinalBackground: extracted.isFinalBackground,
      totalChars: 0,
      remainingChars: 0,
      summaryText: streaming ? "工具正在执行，尚未返回输出。" : "暂无输出",
      hydrationActionLabel: "",
      mimeType: null,
      fieldName: null,
      deferredBlobs: Object.freeze([]),
    });
  }

  const measuredBytes = utf8ByteLength(fullText);
  const byteLen = extracted.declaredByteLen !== null ? Math.max(extracted.declaredByteLen, measuredBytes) : measuredBytes;
  const formattedSize = formatByteLength(byteLen);
  const clientTruncated = fullText.length > maxInlineChars;
  const truncated = clientTruncated || extracted.backendTruncated;
  const previewText = clientTruncated ? safeSliceChars(fullText, maxInlineChars) : fullText;
  const remainingChars = Math.max(0, fullText.length - previewText.length);
  /** @type {ToolOutputPipelineMode} */
  const mode = truncated ? "truncated" : "inline";
  const summaryText = extracted.backendTruncated ? "输出已在服务端截取" : clientTruncated ? `输出较长（${formattedSize}），已分段展示` : "";

  return Object.freeze({
    mode,
    needsHydration: false,
    blobId: null,
    byteLen,
    formattedSize,
    previewText,
    fullText,
    truncated,
    backendTruncated: extracted.backendTruncated,
    clientTruncated,
    isFinalBackground: extracted.isFinalBackground,
    totalChars: fullText.length,
    remainingChars,
    summaryText,
    hydrationActionLabel: "",
    mimeType: null,
    fieldName: null,
    deferredBlobs: Object.freeze([]),
  });
}
