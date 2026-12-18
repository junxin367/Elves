import { utf8ByteLength } from "../../../../../assets/harness/core/object-capabilities.js";
import { normalizeAbsoluteMentionPath, normalizeWorkspaceRelativePath } from "../../../../../assets/harness/file-reference.js";
import { formatByteSize, formatDurationMs, nativePngIconData } from "../../../../../assets/harness/format.js";
import { safeInlineImageSource } from "../../engines/markdown/attachments";
import type {
  KeptAliveHtmlPreviewEntry,
  ReaderArchiveData,
  ReaderArchiveEntry,
  ReaderDiffSection,
  ReaderFileContent,
  ReaderFileEntry,
  ReaderFilePreviewKind,
  ReaderSessionState,
  ReaderTabKind,
  ReaderTextWindowChunk,
  ReaderTextWindowDirection,
} from "./readerTypes";

/*
 * 工作区阅读面板核心纯逻辑模型（零 React / DOM 依赖）：
 * - 负责面板宽度/路径/作用域/dedupeKey/标题、HTML 与音视频/图片安全 URL 校验、
 *   大文件分窗边界、全格式文件预览分派、压缩包目录树构造以及跨会话 HTML 预览 LRU 保活。
 */

/** 面板宽度约束（px）：最小值 320px、默认 480px；超宽屏不设 960px 硬上限，由当前视口可用上限动态钳位（T-07） */
export const READER_MIN_WIDTH = 320;
/** 历史常量仅保留给未知视口宽度时的键盘 End 兜底参考，不再对超宽屏做 960px 硬截断 */
export const READER_MAX_WIDTH = 960;
export const READER_DEFAULT_WIDTH = 480;
/** 右侧面板宽度持久化 localStorage 存储键（对齐旧工作区基线） */
export const READER_PANEL_WIDTH_STORAGE_KEY = "elvesWorkspacePanelWidth" as const;

/** 移动端整页切换断点（px），与 DESIGN.md 及产品规范手机断点 <=760px 保持一致 */
export const READER_MOBILE_BREAKPOINT_PX = 760;

/** 跨会话全局 HTML 预览保活 iframe 最大 LRU 槽位数，防止多会话长期停留造成内存与脚本堆积 */
export const HTML_PREVIEW_MAX_KEPT_ALIVE = 3;

/**
 * OPT-018 HTML 预览隔离沙盒属性：
 * - 纯内联 srcDoc 严格仅允许 allow-scripts（不透明 origin，绝不开放同源）；
 * - 经 isSafeHtmlPreviewUrl 校验通过的本机隔离预览子域（elves-preview-<40hex>.localhost）使用隔离源白名单，
 *   保障隔离子域内的相对 ES 模块、表单与 Canvas/fetch 正常可用且与主站严格跨源隔离。
 */
export const HTML_PREVIEW_SANDBOX = "allow-scripts" as const;
export const HTML_PREVIEW_ISOLATED_ORIGIN_SANDBOX = "allow-scripts allow-same-origin allow-forms" as const;

const MARKDOWN_EXTENSIONS = new Set([".md", ".mdx", ".markdown", ".mdown", ".mkd"]);
const HTML_EXTENSIONS = new Set([".html", ".htm", ".xhtml"]);
const IMAGE_EXTENSIONS = new Set([".png", ".jpg", ".jpeg", ".gif", ".webp", ".avif", ".bmp", ".ico", ".svg"]);
const AUDIO_EXTENSIONS = new Set([".mp3", ".wav", ".ogg", ".oga", ".m4a", ".aac", ".flac", ".opus", ".weba"]);
const VIDEO_EXTENSIONS = new Set([".mp4", ".webm", ".ogv", ".mov", ".m4v", ".mkv"]);
const PDF_EXTENSIONS = new Set([".pdf"]);
const SPREADSHEET_EXTENSIONS = new Set([".csv", ".tsv", ".xlsx", ".xls", ".ods"]);
const DOCUMENT_EXTENSIONS = new Set([".docx", ".doc", ".odt", ".rtf"]);
const ARCHIVE_EXTENSIONS = new Set([".zip", ".tar", ".gz", ".tgz", ".bz2", ".xz", ".7z", ".rar", ".jar", ".whl"]);

const ISOLATED_PREVIEW_HOST_RE = /^elves-preview-[0-9a-f]{40}\.localhost$/i;
// 用户要求文件与变更预览支持 ICO 图标；允许后端返回的 image/x-icon data URL（含 image/vnd.microsoft.icon），严禁未经净化的主动 SVG。
const SAFE_DATA_IMAGE_RE = /^data:image\/(?:png|jpe?g|gif|webp|avif|bmp|x-icon|vnd\.microsoft\.icon);base64,[A-Za-z0-9+/=\s]+$/i;
const WORKSPACE_MEDIA_RESOURCE_RE = /^\/api\/workspace\/media\/[a-f0-9]{64}$/u;
const WORKSPACE_MEDIA_POSTER_RE = /^\/api\/workspace\/media\/[a-f0-9]{64}\/poster$/u;
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/u;
const THREAD_ID_RE = /^[A-Za-z0-9_-]{1,120}$/;
const HEX_COLOR_RE = /^#[0-9a-f]{6}$/i;

// 用户要求去掉 Windows 长路径前缀；只处理展示文本，读取参数、目录边界和缓存身份仍使用原路径。
export function displayWorkspacePath(value: string | null | undefined): string {
  const raw = String(value ?? "");
  if (/^(?:\\\\\?\\|\/\/\?\/)UNC[\\/]/iu.test(raw)) return displayWorkspaceName(`\\\\${raw.slice(8)}`);
  return displayWorkspaceName(raw.replace(/^(?:\\\\\?\\|\/\/\?\/)/u, ""));
}

// 用户要求文件名不显示方框：还原 WSL/DrvFS 的 8 类可打印保留字符（U+F000 + ASCII）。
// 只处理显示文本，不转换其他私用字符；目录分层、请求、缓存和选中身份始终使用原始路径。
export function displayWorkspaceName(value: string | null | undefined): string {
  return String(value ?? "").replace(/[\uf022\uf02a\uf03a\uf03c\uf03e\uf03f\uf05c\uf07c]/gu, character =>
    String.fromCharCode(character.charCodeAt(0) - 0xf000),
  );
}

export function isValidReaderThreadId(value: string | null | undefined): boolean {
  return typeof value === "string" && THREAD_ID_RE.test(value);
}

/** 校验后端受控工作区媒体流路径白名单（严格 64 位小写 hex）。 */
export function validWorkspaceMediaPath(rawUrl: string | null | undefined): boolean {
  return typeof rawUrl === "string" && WORKSPACE_MEDIA_RESOURCE_RE.test(rawUrl);
}

export function validWorkspaceMediaPosterPath(posterUrl: string | null | undefined, mediaUrl?: string | null): boolean {
  if (typeof posterUrl !== "string" || !WORKSPACE_MEDIA_POSTER_RE.test(posterUrl)) return false;
  if (mediaUrl) return posterUrl === `${mediaUrl}/poster`;
  return true;
}

export function normalizeScopeKey(rawScopeKey: string | null | undefined): string | null {
  const trimmed = String(rawScopeKey ?? "").trim();
  return trimmed ? trimmed : null;
}

export function sanitizeOptionalId(value: string | null | undefined): string | undefined {
  const trimmed = String(value ?? "").trim();
  return trimmed ? trimmed : undefined;
}

/**
 * 钳位右侧面板宽度（对齐 T-07 / 6072e9be6:reader-layout.js）：
 * - 取消 960px 硬上限，支持超宽屏按视口动态上限自由拖宽；
 * - 传入当前可用宽度 maxAvailableWidth 时钳位至 [320, max(320, floor(maxAvailableWidth))]；
 * - 未传 maxAvailableWidth 时仅保底最小值 320px，不截断已持久化的用户偏好宽度。
 */
export function clampReaderWidth(width: number, maxAvailableWidth?: number): number {
  const hasDynamicMax = typeof maxAvailableWidth === "number" && Number.isFinite(maxAvailableWidth) && maxAvailableWidth > 0;
  const effectiveMax = hasDynamicMax ? Math.max(READER_MIN_WIDTH, Math.floor(maxAvailableWidth)) : Number.POSITIVE_INFINITY;
  if (typeof width !== "number" || !Number.isFinite(width)) {
    return Math.min(READER_DEFAULT_WIDTH, effectiveMax);
  }
  return Math.max(READER_MIN_WIDTH, Math.min(effectiveMax, Math.round(width)));
}

/**
 * 分离持久化偏好宽度（preferredWidth）与当前窗口有效渲染宽度（effectiveWidth）：
 * 窄窗口自动按 maxAvailableWidth 钳位，不覆盖 localStorage 中记录的偏好宽度，扩宽窗口时自动恢复。
 */
export function resolveEffectiveReaderWidth(preferredWidth: number, maxAvailableWidth?: number): number {
  return clampReaderWidth(preferredWidth, maxAvailableWidth);
}

// 按 v0.1.3 基线还原（UIP-0347）：剥离 Windows verbatim 长路径前缀（\\?\、//?/ 与 \\?\UNC\），
// 避免 normalizeAbsoluteMentionPath 因前缀包含问号而拒绝合法的 Windows 绝对路径。
function stripWindowsVerbatimPrefix(value: string): string {
  if (/^(?:\\\\\?\\|\/\/\?\/)UNC[\\/]/iu.test(value)) {
    return `\\\\${value.slice(8)}`;
  }
  return value.replace(/^(?:\\\\\?\\|\/\/\?\/)/u, "");
}

/**
 * 标准化路径分隔符与冗余前导 ./，直接复用 assets/harness/file-reference.js 单一路径规范化真源：
 * - 相对路径交由 normalizeWorkspaceRelativePath（拦截 ..、.git、控制字符与非法尾部）；
 * - 绝对路径（Windows 盘符、Windows verbatim \\?\、POSIX、受限 WSL UNC）交由 normalizeAbsoluteMentionPath；
 * - 确保 Windows 与 POSIX 路径生成同一 dedupeKey 且越界路径（如 ../outside）返回空串被拒绝。
 */
export function normalizeReaderPath(rawPath: string | null | undefined): string {
  const trimmed = String(rawPath ?? "").trim();
  if (!trimmed) return "";
  if (trimmed === "/") return "/";
  const relative = normalizeWorkspaceRelativePath(trimmed);
  if (relative) return relative;
  const absolute = normalizeAbsoluteMentionPath(stripWindowsVerbatimPrefix(trimmed));
  if (absolute) return absolute;
  return "";
}

/**
 * 解析文件内相对链接路径：
 * 用户要求 harness 文件也能查看；相对链接须沿当前文件的真实根目录解析，不能落回会话项目。
 */
export function resolveRelativeFileLink(targetPath: string, currentFilePath?: string | null, fileRoot?: string | null): string | null {
  const raw = String(targetPath ?? "").trim();
  if (!raw || CONTROL_CHAR_RE.test(raw)) return null;
  const normalizedAbs = normalizeAbsoluteMentionPath(raw);
  if (normalizedAbs) return normalizedAbs;
  const baseDir = String(currentFilePath ?? "")
    .replaceAll("\\", "/")
    .split("/")
    .slice(0, -1)
    .filter(Boolean);
  const parts = [...baseDir];
  for (const part of raw.replaceAll("\\", "/").split("/")) {
    if (!part || part === ".") continue;
    if (part === "..") {
      if (parts.length === 0) return null;
      parts.pop();
    } else {
      parts.push(part);
    }
  }
  const joined = parts.join("/");
  if (!joined) return null;
  const root = String(fileRoot ?? "").trim();
  return root ? `${root.replace(/[\\/]+$/u, "")}/${joined}` : joined;
}

/** 根据会话 ID 或新建项目 ID 构造隔离作用域键（thread:<id> 或 new:<projectId>） */
export function buildSessionScopeKey(params: { threadId?: string | null; projectId?: string | null; creating?: boolean }): string | null {
  const threadId = String(params.threadId ?? "").trim();
  if (threadId) return `thread:${threadId}`;
  const projectId = String(params.projectId ?? "").trim();
  if (projectId) return `new:${projectId}`;
  return null;
}

/**
 * 计算标签稳定去重键（支持全 10 类槽位 + sourceThreadId / sourceProjectId 来源归属隔离）：
 * - files / changes 以作用域和显式来源隔离，静默刷新不能把子会话目录读到主会话标签；
 * - file 与 html-preview 按路径独立，携带 sourceThreadId / sourceProjectId 时不与主会话同名文件串用；
 * - diff 额外包含 repository 与 section，并隔离跨会话/跨项目来源；
 * - side / subagent 按 threadId 复用；side-creation 按 requestId；task 按 taskId；launcher 按 launcherNonce 独立；
 * - subagents / records 按作用域唯一。
 */
export function buildTabDedupeKey(input: {
  kind: ReaderTabKind;
  scopeKey: string;
  path?: string;
  repository?: string;
  section?: ReaderDiffSection;
  sourceThreadId?: string;
  sourceProjectId?: string;
  threadId?: string;
  requestId?: string;
  taskId?: string;
  launcherNonce?: number;
}): string {
  const scope = String(input.scopeKey || "").trim();
  const srcThread = sanitizeOptionalId(input.sourceThreadId) ?? "";
  const srcProject = sanitizeOptionalId(input.sourceProjectId) ?? "";
  const sourceSuffix = srcThread || srcProject ? `::src:${srcThread}:${srcProject}` : "";

  if (input.kind === "files" || input.kind === "changes") {
    if (srcThread) return `${input.kind}::${scope}${sourceSuffix}`;
    return srcProject ? `${input.kind}::${scope}::proj:${srcProject}` : `${input.kind}::${scope}`;
  }
  if (input.kind === "subagents" || input.kind === "records") {
    return `${input.kind}::${scope}`;
  }
  if (input.kind === "side" || input.kind === "subagent") {
    const targetThreadId = sanitizeOptionalId(input.threadId) ?? "";
    return `${input.kind}::${scope}::${targetThreadId}`;
  }
  if (input.kind === "side-creation") {
    const reqId = sanitizeOptionalId(input.requestId) ?? "";
    return `side-creation::${scope}::${reqId}`;
  }
  if (input.kind === "task") {
    const tId = sanitizeOptionalId(input.taskId) ?? "";
    return `task::${scope}::${tId}`;
  }
  if (input.kind === "launcher") {
    const nonce = typeof input.launcherNonce === "number" && Number.isSafeInteger(input.launcherNonce) ? input.launcherNonce : 0;
    return `launcher::${scope}::${nonce}`;
  }
  const normalizedPath = normalizeReaderPath(input.path);
  if (input.kind === "diff") {
    const repo = normalizeReaderPath(input.repository);
    const section = String(input.section ?? "unstaged").trim() || "unstaged";
    return `diff::${scope}::${repo}::${section}::${normalizedPath}${sourceSuffix}`;
  }
  return `${input.kind}::${scope}::${normalizedPath}${sourceSuffix}`;
}

export function fileExtensionLower(filePath: string): string {
  const normalized = normalizeReaderPath(filePath);
  const slashIdx = normalized.lastIndexOf("/");
  const base = slashIdx >= 0 ? normalized.slice(slashIdx + 1) : normalized;
  const dotIdx = base.lastIndexOf(".");
  if (dotIdx <= 0) return "";
  return base.slice(dotIdx).toLowerCase();
}

export function isMarkdownFilePath(filePath: string): boolean {
  return MARKDOWN_EXTENSIONS.has(fileExtensionLower(filePath));
}

export function isHtmlFilePath(filePath: string): boolean {
  return HTML_EXTENSIONS.has(fileExtensionLower(filePath));
}

/**
 * 用户要求（2026-12-18 15:33，对齐 workspace-tools-and-side-sessions.md#内容查看）：
 * 所有入口打开 .html/.htm/.xhtml 文件时，只要当前端支持 HTML 隔离预览（本机桌面端 workspaceHtmlPreview=true）、
 * 未指定正整数行号且未显式请求源码模式（preferSource），一律默认进入独立隔离源 HTML 预览显示。
 */
export function shouldOpenHtmlAsPreview(
  filePath: string,
  options: { readonly allowHtmlPreview?: boolean; readonly line?: number | null; readonly preferSource?: boolean } = {},
): boolean {
  if (!options.allowHtmlPreview || options.preferSource) return false;
  if (typeof options.line === "number" && Number.isInteger(options.line) && options.line > 0) return false;
  return isHtmlFilePath(filePath);
}

/**
 * 判定 HTML 隔离预览租约错误是否为「超过 4 MiB」的 HTTP 413 响应（html_preview.rs:475）：
 * 仅依据结构化 status===413 判定，禁止匹配错误文本子串；命中的超大 HTML 自动无缝降级为分块源码视图。
 */
export function isOversizedHtmlPreviewError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const status = (error as { readonly status?: unknown }).status;
  return typeof status === "number" && status === 413;
}

export function isImageFilePath(filePath: string): boolean {
  return IMAGE_EXTENSIONS.has(fileExtensionLower(filePath));
}

/** 校验 HTML 预览 URL 仅允许受控本机隔离预览来源（http://elves-preview-<40hex>.localhost:<port>/preview/...，拒绝凭据/非法主机/协议） */
export function isSafeHtmlPreviewUrl(rawUrl: string | null | undefined): boolean {
  const raw = String(rawUrl ?? "");
  if (CONTROL_CHAR_RE.test(raw) || raw.includes("\\")) return false;
  const candidate = raw.trim();
  if (!candidate) return false;
  try {
    const parsed = new URL(candidate);
    if (parsed.protocol !== "http:") return false;
    if (parsed.username || parsed.password) return false;
    if (!parsed.port) return false;
    if (!ISOLATED_PREVIEW_HOST_RE.test(parsed.hostname)) return false;
    if (!parsed.pathname.startsWith("/preview/")) return false;
    return true;
  } catch {
    return false;
  }
}

/**
 * 校验音视频 Range 流式 URL：
 * - 仅允许安全相对路径（如 `/api/workspace/media/<hash>`、`./...`）或与当前页面严格同源的 `http:`/`https:` 地址；
 * - 严禁 `javascript:`、`vbscript:`、`data:`（含 `data:text/html`）、`file:`、协议相对 `//evil.com` 与任意跨源 URL。
 */
export function isSafeMediaStreamUrl(rawUrl: string | null | undefined, allowedOrigin?: string): boolean {
  const candidate = String(rawUrl ?? "").trim();
  if (!candidate || CONTROL_CHAR_RE.test(candidate) || candidate.includes("\\")) return false;
  if (candidate.startsWith("//")) return false;
  if (candidate.startsWith("/") || candidate.startsWith("./")) {
    return !candidate.startsWith("/\\") && !/^\/+:/u.test(candidate);
  }
  const effectiveOrigin =
    allowedOrigin ??
    (typeof globalThis !== "undefined" && "location" in globalThis && globalThis.location?.origin && globalThis.location.origin !== "null"
      ? globalThis.location.origin
      : "");
  if (!effectiveOrigin) return false;
  try {
    const parsed = new URL(candidate);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
    return parsed.origin === effectiveOrigin;
  } catch {
    return false;
  }
}

/** 校验图片预览/Diff 源：仅允许白名单光栅图 base64 data URL、受控安全静态 SVG（allowSvg 时经 safeInlineImageSource 净化）或同源安全路径 */
export function isSafeImageSourceUrl(rawUrl: string | null | undefined, allowedOrigin?: string, options: { readonly allowSvg?: boolean } = {}): boolean {
  const candidate = String(rawUrl ?? "").trim();
  if (!candidate || CONTROL_CHAR_RE.test(candidate)) return false;
  if (candidate.startsWith("data:")) {
    if (options.allowSvg && /^data:image\/svg\+xml/i.test(candidate)) {
      return Boolean(safeInlineImageSource(candidate, { allowSvg: true, allowIco: true }));
    }
    return SAFE_DATA_IMAGE_RE.test(candidate);
  }
  return isSafeMediaStreamUrl(candidate, allowedOrigin);
}

/** 校验本机应用原生图标 data URL（复用 assets/harness/format.js::nativePngIconData 单一真源，仅接受安全 PNG base64） */
export function isSafeNativePngIconUrl(rawUrl: string | null | undefined): boolean {
  return nativePngIconData(typeof rawUrl === "string" ? rawUrl.trim() : rawUrl) !== null;
}

/**
 * 与 document_preview.rs / session-files.js:178 同步的结构化富文档与表格协议校验：
 * 拒绝错误行号、越界列、非法合并范围、残缺列宽数组、越界样式索引与未知内容块。
 */
export function validRichFilePreview(value: unknown): boolean {
  if (!value || typeof value !== "object") return false;
  const record = value as Record<string, unknown>;
  let characters = 0;
  let cells = 0;
  let blocks = 0;
  const checkText = (input: unknown, maximum = 1024 * 1024): boolean => {
    if (typeof input !== "string" || input.length > maximum) return false;
    characters += input.length;
    return characters <= 1024 * 1024 + 60 * 1024;
  };
  const checkTableRows = (values: unknown): boolean =>
    Array.isArray(values) &&
    values.length <= 1000 &&
    values.every(row => Array.isArray(row) && row.length <= 100 && (cells += row.length) <= 100000 && row.every(cell => checkText(cell, 16 * 1024)));
  const checkStyle = (style: unknown): boolean => {
    if (!style || typeof style !== "object") return false;
    const s = style as Record<string, unknown>;
    return (
      (s.color == null || (typeof s.color === "string" && HEX_COLOR_RE.test(s.color))) &&
      (s.background == null || (typeof s.background === "string" && HEX_COLOR_RE.test(s.background))) &&
      (s.fontSize == null || (typeof s.fontSize === "number" && Number.isFinite(s.fontSize) && s.fontSize >= 6 && s.fontSize <= 72)) &&
      (s.bold == null || typeof s.bold === "boolean") &&
      (s.italic == null || typeof s.italic === "boolean") &&
      (s.underline == null || typeof s.underline === "boolean") &&
      (s.strike == null || typeof s.strike === "boolean") &&
      (s.wrap == null || typeof s.wrap === "boolean") &&
      (s.horizontal == null || ["left", "center", "right", "justify"].includes(String(s.horizontal))) &&
      (s.vertical == null || ["top", "middle", "bottom"].includes(String(s.vertical)))
    );
  };
  const checkMerge = (merge: unknown, columnCount: number): boolean => {
    if (!merge || typeof merge !== "object") return false;
    const m = merge as Record<string, unknown>;
    return (
      Number.isInteger(m.startRow) &&
      Number.isInteger(m.endRow) &&
      Number.isInteger(m.startColumn) &&
      Number.isInteger(m.endColumn) &&
      (m.startRow as number) >= 1 &&
      (m.endRow as number) >= (m.startRow as number) &&
      (m.startColumn as number) >= 0 &&
      (m.endColumn as number) >= (m.startColumn as number) &&
      (m.endColumn as number) < columnCount &&
      ((m.endRow as number) > (m.startRow as number) || (m.endColumn as number) > (m.startColumn as number))
    );
  };
  const checkSheet = (sheet: unknown): boolean => {
    if (!sheet || typeof sheet !== "object") return false;
    const s = sheet as Record<string, unknown>;
    if (!checkText(s.name, 512) || !Number.isInteger(s.columnCount)) return false;
    const columnCount = s.columnCount as number;
    if (columnCount < 0 || columnCount > 200 || !Array.isArray(s.rows) || s.rows.length > 5000) return false;
    if (
      s.defaultRowHeight != null &&
      !(typeof s.defaultRowHeight === "number" && Number.isFinite(s.defaultRowHeight) && s.defaultRowHeight >= 16 && s.defaultRowHeight <= 400)
    ) {
      return false;
    }
    const columnWidths = s.columnWidths;
    if (
      columnWidths != null &&
      !(
        Array.isArray(columnWidths) &&
        (columnWidths.length === 0 || columnWidths.length === columnCount) &&
        columnWidths.every(w => typeof w === "number" && Number.isFinite(w) && w >= 24 && w <= 480)
      )
    ) {
      return false;
    }
    const styles = s.styles;
    if (styles != null && !(Array.isArray(styles) && styles.length <= 2048 && styles.every(checkStyle))) return false;
    const styleCount = Array.isArray(styles) ? styles.length : 0;
    const merges = s.merges;
    if (merges != null && !(Array.isArray(merges) && merges.length <= 4096 && merges.every(m => checkMerge(m, columnCount)))) return false;
    let lastRowNumber = 0;
    return s.rows.every(row => {
      if (!row || typeof row !== "object") return false;
      const r = row as Record<string, unknown>;
      if (!Number.isInteger(r.number) || (r.number as number) <= lastRowNumber) return false;
      lastRowNumber = r.number as number;
      if (r.height != null && !(typeof r.height === "number" && Number.isFinite(r.height) && r.height >= 16 && r.height <= 400)) return false;
      if (!Array.isArray(r.cells) || r.cells.length > columnCount) return false;
      cells += r.cells.length;
      if (cells > 100000 || !r.cells.every(cell => checkText(cell, 16 * 1024))) return false;
      if (
        r.styleIds != null &&
        !(
          Array.isArray(r.styleIds) &&
          r.styleIds.length <= columnCount &&
          r.styleIds.every(id => id === null || (Number.isInteger(id) && (id as number) >= 0 && (id as number) < styleCount))
        )
      ) {
        return false;
      }
      return true;
    });
  };
  const checkBlock = (block: unknown): boolean => {
    if (!block || typeof block !== "object" || ++blocks > 10000) return false;
    const b = block as Record<string, unknown>;
    if (b.kind === "heading" || b.kind === "paragraph") return checkText(b.text, 64 * 1024);
    if (b.kind === "table") return checkTableRows(b.rows);
    return false;
  };
  const checkSection = (section: unknown): boolean => {
    if (!section || typeof section !== "object") return false;
    const s = section as Record<string, unknown>;
    return (s.title == null || checkText(s.title, 512)) && Array.isArray(s.blocks) && s.blocks.every(checkBlock);
  };

  if (record.kind === "spreadsheet") {
    return Array.isArray(record.sheets) && record.sheets.length <= 64 && record.sheets.every(checkSheet);
  }
  if (record.kind === "document") {
    return Array.isArray(record.sections) && record.sections.length <= 200 && record.sections.every(checkSection);
  }
  return false;
}

export function deriveTabTitle(kind: ReaderTabKind, path?: string, explicitTitle?: string): string {
  const custom = String(explicitTitle ?? "").trim();
  if (custom) return custom;
  switch (kind) {
    case "files":
      return "打开文件";
    case "changes":
      return "变更";
    case "side":
      return "侧边会话";
    case "side-creation":
      return "新建侧边会话";
    case "subagent":
    case "subagents":
      return "子智能体";
    case "launcher":
      return "新标签页";
    case "records":
      return "后台任务";
    case "task":
      return "任务详情";
    case "diff":
    case "html-preview":
    case "file": {
      const normalized = normalizeReaderPath(path);
      if (!normalized) {
        if (kind === "diff") return "变更";
        if (kind === "html-preview") return "HTML 预览";
        return "文件详情";
      }
      const segments = normalized.split("/").filter(Boolean);
      const baseName = segments[segments.length - 1] ?? normalized;
      if (kind === "diff") {
        return baseName.endsWith(" · 变更") ? baseName : `${baseName} · 变更`;
      }
      return baseName;
    }
  }
}

/** 综合数据载荷与文件扩展名分派全格式文件预览器类型 */
export function resolveFilePreviewKind(filePath: string, fileData: ReaderFileContent | null | undefined): ReaderFilePreviewKind {
  if (fileData?.previewKind) return fileData.previewKind;
  const ext = fileExtensionLower(filePath || fileData?.path || "");
  if (fileData?.directoryEntries) return "directory";
  if (fileData?.unavailableReason || fileData?.binary) return "unavailable";
  if (fileData?.spreadsheet) return "spreadsheet";
  if (fileData?.archive) return "archive";
  if (fileData?.document) {
    return fileData.document.format === "pdf" || PDF_EXTENSIONS.has(ext) ? "pdf" : "document";
  }
  if (fileData?.imageUrl || fileData?.dataUrl) return "image";
  if (fileData?.mediaUrl) {
    if (fileData.mime?.toLowerCase().startsWith("video/") || VIDEO_EXTENSIONS.has(ext)) return "video";
    return "audio";
  }
  if (
    typeof fileData?.windowStart === "number" &&
    typeof fileData?.windowEnd === "number" &&
    (typeof fileData?.totalBytes === "number" || typeof fileData?.size === "number")
  ) {
    return "text-window";
  }
  if (isMarkdownFilePath(filePath || fileData?.path || "")) return "markdown";
  if (IMAGE_EXTENSIONS.has(ext) && !fileData?.text) return "image";
  if (AUDIO_EXTENSIONS.has(ext) && !fileData?.text) return "audio";
  if (VIDEO_EXTENSIONS.has(ext) && !fileData?.text) return "video";
  if (PDF_EXTENSIONS.has(ext) && !fileData?.text) return "pdf";
  if (SPREADSHEET_EXTENSIONS.has(ext) && !fileData?.text) return "spreadsheet";
  if (DOCUMENT_EXTENSIONS.has(ext) && !fileData?.text) return "document";
  if (ARCHIVE_EXTENSIONS.has(ext) && !fileData?.text) return "archive";
  return "text";
}

export interface TextWindowNavigationState {
  readonly enabled: boolean;
  readonly start: number;
  readonly end: number;
  readonly first: number;
  readonly totalBytes: number;
  readonly truncated: boolean;
  readonly canHead: boolean;
  readonly canPrev: boolean;
  readonly canNext: boolean;
  readonly canTail: boolean;
  readonly isAtStart: boolean;
  readonly progressPercent: number;
  readonly rangeLabel: string;
}

/** 校验并计算大文件分窗文本导航边界（防止负值/越界/倒挂） */
export function computeTextWindowNavigation(fileData: ReaderFileContent | null | undefined): TextWindowNavigationState {
  if (!fileData) {
    return {
      enabled: false,
      start: 0,
      end: 0,
      first: 0,
      totalBytes: 0,
      truncated: false,
      canHead: false,
      canPrev: false,
      canNext: false,
      canTail: false,
      isAtStart: true,
      progressPercent: 100,
      rangeLabel: "",
    };
  }
  const hasWindowCoords = typeof fileData.windowStart === "number" && typeof fileData.windowEnd === "number";
  const rawTotal = typeof fileData.totalBytes === "number" ? fileData.totalBytes : typeof fileData.size === "number" ? fileData.size : 0;
  const totalBytes = Number.isFinite(rawTotal) && rawTotal >= 0 ? Math.floor(rawTotal) : 0;
  if (!hasWindowCoords) {
    const truncated = Boolean(fileData.truncated);
    return {
      enabled: truncated && totalBytes > 0,
      start: 0,
      end: totalBytes,
      first: 0,
      totalBytes,
      truncated,
      canHead: false,
      canPrev: false,
      canNext: false,
      canTail: false,
      isAtStart: true,
      progressPercent: 100,
      rangeLabel: totalBytes > 0 ? `0–${totalBytes.toLocaleString()} / ${totalBytes.toLocaleString()} 字节` : "",
    };
  }
  const safeFirst =
    typeof fileData.windowFirst === "number" && Number.isFinite(fileData.windowFirst) && fileData.windowFirst >= 0 ? Math.floor(fileData.windowFirst) : 0;
  const clampedStart = Math.max(safeFirst, Math.min(totalBytes, Math.floor(fileData.windowStart ?? 0)));
  const clampedEnd = Math.max(clampedStart, Math.min(totalBytes, Math.floor(fileData.windowEnd ?? clampedStart)));
  const canPrev = clampedStart > safeFirst;
  const canNext = clampedEnd < totalBytes;
  const progressPercent = totalBytes > 0 ? Math.min(100, Math.max(0, Math.round((clampedEnd / totalBytes) * 100))) : 100;
  return {
    enabled: true,
    start: clampedStart,
    end: clampedEnd,
    first: safeFirst,
    totalBytes,
    truncated: Boolean(fileData.truncated || canPrev || canNext),
    canHead: canPrev,
    canPrev,
    canNext,
    canTail: canNext,
    isAtStart: clampedStart === safeFirst,
    progressPercent,
    rangeLabel: `${clampedStart.toLocaleString()}–${clampedEnd.toLocaleString()} / ${totalBytes.toLocaleString()} 字节`,
  };
}

/** 滚动自动加载大文本滑动窗口内存上限（2 MiB，约 8 段 256 KiB 分块，防止超大日志无限增长 OOM）。 */
export const TEXT_WINDOW_MAX_RETAINED_BYTES = 2 * 1024 * 1024;
/** HTML 独立隔离源预览体积上限（4 MiB）；超出后直接以大文本源码流滚动加载查看。 */
export const HTML_PREVIEW_MAX_BYTES = 4 * 1024 * 1024;

function normalizeWindowChunks(fileData: ReaderFileContent): ReaderTextWindowChunk[] {
  if (Array.isArray(fileData.windowChunks) && fileData.windowChunks.length > 0) {
    return [...fileData.windowChunks];
  }
  const start = typeof fileData.windowStart === "number" ? fileData.windowStart : 0;
  const end = typeof fileData.windowEnd === "number" ? fileData.windowEnd : start;
  return [{ start, end, text: fileData.text }];
}

/**
 * 合并大文本滚动自动加载返回的新分段（用户要求：超过 4 MiB 大文本改为滚动自动加载，去除手动翻段按钮与提示条）：
 * - 幂等保护：若 incoming 已覆盖 previous 区间则直接返回，避免 controller 与 hook 双层调用重复拼接；
 * - 向下（next）追加新段并按 2 MiB 上限从头部淘汰最旧段，向上（prev）前置新段并从尾部淘汰最远段；
 * - 文件版本变化或偏移不连续时回退整窗替换，防止跨字符错位。
 */
export function mergeTextWindowSegment(
  previous: ReaderFileContent | null | undefined,
  incoming: ReaderFileContent,
  direction: ReaderTextWindowDirection,
  maxRetainedBytes: number = TEXT_WINDOW_MAX_RETAINED_BYTES,
): ReaderFileContent {
  const incStart = incoming.windowStart;
  const incEnd = incoming.windowEnd;
  if (typeof incStart !== "number" || typeof incEnd !== "number" || incEnd <= incStart) {
    return incoming;
  }
  const incomingChunk: ReaderTextWindowChunk = { start: incStart, end: incEnd, text: incoming.text };
  if (
    !previous ||
    typeof previous.windowStart !== "number" ||
    typeof previous.windowEnd !== "number" ||
    (direction !== "next" && direction !== "prev") ||
    (previous.fileVersion && incoming.fileVersion && previous.fileVersion !== incoming.fileVersion)
  ) {
    return { ...incoming, windowChunks: [incomingChunk] };
  }

  // 幂等保护：若 incoming 已经由上游（如 readerController）完成多段合并，或已完整覆盖 previous 区间，则直接返回 incoming，避免重复拼接或压扁 windowChunks
  if (
    Array.isArray(incoming.windowChunks) &&
    incoming.windowChunks.length > 0 &&
    (incoming.windowChunks.length > 1 || (incStart <= previous.windowStart && incEnd >= previous.windowEnd))
  ) {
    return incoming;
  }

  const prevChunks = normalizeWindowChunks(previous);
  let mergedChunks: ReaderTextWindowChunk[];
  if (direction === "next") {
    if (incStart !== previous.windowEnd) {
      return { ...incoming, windowChunks: [incomingChunk] };
    }
    mergedChunks = [...prevChunks, incomingChunk];
    while (mergedChunks.length > 2 && mergedChunks.reduce((sum, c) => sum + (c.end - c.start), 0) > maxRetainedBytes) {
      mergedChunks.shift();
    }
  } else {
    if (incEnd !== previous.windowStart) {
      return { ...incoming, windowChunks: [incomingChunk] };
    }
    mergedChunks = [incomingChunk, ...prevChunks];
    while (mergedChunks.length > 2 && mergedChunks.reduce((sum, c) => sum + (c.end - c.start), 0) > maxRetainedBytes) {
      mergedChunks.pop();
    }
  }

  const nextStart = mergedChunks[0]!.start;
  const nextEnd = mergedChunks[mergedChunks.length - 1]!.end;
  const first = typeof incoming.windowFirst === "number" ? incoming.windowFirst : (previous.windowFirst ?? 0);
  const totalBytes = typeof incoming.totalBytes === "number" ? incoming.totalBytes : (previous.totalBytes ?? incoming.size ?? nextEnd);
  return {
    ...incoming,
    previewKind: "text-window",
    text: mergedChunks.map(c => c.text).join(""),
    windowStart: nextStart,
    windowEnd: nextEnd,
    windowFirst: first,
    windowChunks: mergedChunks,
    totalBytes,
    truncated: nextStart > first || nextEnd < totalBytes,
  };
}

export function formatCompressionRatio(uncompressed: number | undefined, compressed: number | undefined): string {
  if (
    typeof uncompressed !== "number" ||
    typeof compressed !== "number" ||
    !Number.isFinite(uncompressed) ||
    !Number.isFinite(compressed) ||
    uncompressed <= 0
  ) {
    return "—";
  }
  const savedPct = Math.round((1 - compressed / uncompressed) * 100);
  if (savedPct >= 0) return `节省 ${savedPct}%`;
  return `${Math.round((compressed / uncompressed) * 100)}%`;
}

// 用户要求任务列表与详情耗时均走同一格式化工具（紧凑英文 d/h/m/s），不添加“耗时”前缀；
// 直接委托 assets/harness/format.js::formatDurationMs 整秒模式，禁止在此复刻第二套换算。
export function formatDurationCompact(ms: number | null | undefined): string {
  return formatDurationMs(ms, { precision: "seconds", fallback: "—" }) ?? "—";
}

export interface ArchiveTreeNode {
  readonly path: string;
  readonly name: string;
  readonly isDirectory: boolean;
  readonly size: number;
  readonly compressedSize?: number;
  readonly children: ReadonlyArray<ArchiveTreeNode>;
}

/** 将扁平压缩包条目构建为嵌套目录树（目录在前、自然排序、汇总子项体积） */
export function buildArchiveTree(items: ReadonlyArray<ReaderArchiveEntry>): ReadonlyArray<ArchiveTreeNode> {
  interface MutableNode {
    path: string;
    name: string;
    isDirectory: boolean;
    size: number;
    compressedSize?: number;
    childMap: Map<string, MutableNode>;
  }
  const rootMap = new Map<string, MutableNode>();

  for (const item of items) {
    const clean = normalizeReaderPath(item.name).replace(/^\/+/, "");
    if (!clean) continue;
    const parts = clean.split("/").filter(Boolean);
    let currentMap = rootMap;
    let accumPath = "";
    for (let i = 0; i < parts.length; i += 1) {
      const part = parts[i] as string;
      const isLast = i === parts.length - 1;
      accumPath = accumPath ? `${accumPath}/${part}` : part;
      const isDir = !isLast || item.directory;
      let node = currentMap.get(part);
      if (!node) {
        node = {
          path: accumPath,
          name: part,
          isDirectory: isDir,
          size: isLast ? item.size : 0,
          compressedSize: isLast ? item.compressedSize : undefined,
          childMap: new Map(),
        };
        currentMap.set(part, node);
      } else if (isLast && !item.directory) {
        node.size = item.size;
        node.compressedSize = item.compressedSize;
      }
      currentMap = node.childMap;
    }
  }

  const collator = new Intl.Collator("zh-Hans-CN", { numeric: true, sensitivity: "base" });
  const finalize = (map: Map<string, MutableNode>): ReadonlyArray<ArchiveTreeNode> => {
    const list: ArchiveTreeNode[] = [];
    for (const node of map.values()) {
      const children = finalize(node.childMap);
      const totalSize = node.isDirectory && children.length > 0 ? children.reduce((sum, child) => sum + child.size, 0) : node.size;
      const hasCompressed = node.isDirectory ? children.some(child => typeof child.compressedSize === "number") : typeof node.compressedSize === "number";
      const totalCompressed = node.isDirectory
        ? hasCompressed
          ? children.reduce((sum, child) => sum + (child.compressedSize ?? 0), 0)
          : undefined
        : node.compressedSize;
      list.push({
        path: node.path,
        name: node.name,
        isDirectory: node.isDirectory,
        size: totalSize,
        compressedSize: totalCompressed,
        children,
      });
    }
    list.sort((a, b) => {
      if (a.isDirectory !== b.isDirectory) return a.isDirectory ? -1 : 1;
      return collator.compare(a.name, b.name);
    });
    return list;
  };

  return finalize(rootMap);
}

/** 估算缓存响应 UTF-8 字节大小（直接复用 assets/harness/core/object-capabilities.js::utf8ByteLength 单一真源） */
export function estimateJsonByteSize(value: unknown): number {
  return utf8ByteLength(JSON.stringify(value) ?? "");
}

/**
 * 收集全部已打开会话中的 html-preview 标签，执行跨会话全局 LRU 槽位上限（默认 3 槽）淘汰最久未活跃项；
 * - 当传入 `activeScopeKey` 且该会话面板打开、当前激活标签为 `html-preview` 时，无条件优先保留该标签在槽位内，杜绝切回驱逐会话后白屏；
 * - 对保留槽位按稳定创建序输出，确保 WorkspaceReader 持久化挂载的 <iframe> 在切会话/切标签时不发生重排卸载。
 */
export function collectKeptAliveHtmlPreviewTabs(
  sessions: Readonly<Record<string, ReaderSessionState>>,
  options: { readonly maxKeptAlive?: number; readonly activeScopeKey?: string | null } = {},
): ReadonlyArray<KeptAliveHtmlPreviewEntry> {
  const entries: KeptAliveHtmlPreviewEntry[] = [];
  for (const session of Object.values(sessions)) {
    for (const tab of session.tabs) {
      if (tab.kind === "html-preview") {
        entries.push({ scopeKey: session.scopeKey, tab });
      }
    }
  }
  const rawLimit = options.maxKeptAlive;
  const maxKeptAlive = typeof rawLimit === "number" && Number.isInteger(rawLimit) && rawLimit >= 1 ? rawLimit : HTML_PREVIEW_MAX_KEPT_ALIVE;

  const activeScopeKey = normalizeScopeKey(options.activeScopeKey);
  const activeSession = activeScopeKey ? sessions[activeScopeKey] : undefined;
  const pinnedActiveTabId = activeSession?.open && activeSession.activeTabId ? activeSession.activeTabId : null;
  const pinnedEntry =
    pinnedActiveTabId && activeScopeKey ? (entries.find(entry => entry.scopeKey === activeScopeKey && entry.tab.id === pinnedActiveTabId) ?? null) : null;

  let retained: KeptAliveHtmlPreviewEntry[];
  if (entries.length > maxKeptAlive) {
    const compareByRecency = (a: KeptAliveHtmlPreviewEntry, b: KeptAliveHtmlPreviewEntry) => {
      if (b.tab.lastActiveAt !== a.tab.lastActiveAt) return b.tab.lastActiveAt - a.tab.lastActiveAt;
      if (b.tab.createdAt !== a.tab.createdAt) return b.tab.createdAt - a.tab.createdAt;
      return b.tab.id.localeCompare(a.tab.id);
    };
    if (pinnedEntry) {
      const others = entries.filter(entry => entry !== pinnedEntry).sort(compareByRecency);
      retained = [pinnedEntry, ...others.slice(0, Math.max(0, maxKeptAlive - 1))];
    } else {
      retained = [...entries].sort(compareByRecency).slice(0, maxKeptAlive);
    }
  } else {
    retained = entries;
  }

  retained.sort((a, b) => {
    if (a.tab.createdAt !== b.tab.createdAt) return a.tab.createdAt - b.tab.createdAt;
    return a.tab.id.localeCompare(b.tab.id);
  });
  return retained;
}

/**
 * 格式化文件树与目录预览条目右侧元信息（对齐基线 6072e9be6 session-files.js:625,1721,2040）：
 * - 文件夹显示“文件夹”，不支持预览文件显示“不支持预览”，其余文件按 KiB/MiB 保留 1 位小数展示字节大小。
 */
export function formatFileEntryMetaLabel(entry: Pick<ReaderFileEntry, "isDirectory" | "kind" | "size">): string {
  if (entry.isDirectory) return "文件夹";
  if (entry.kind === "unsupported") return "不支持预览";
  if (typeof entry.size === "number" && Number.isFinite(entry.size) && entry.size >= 0) {
    return formatByteSize(entry.size, { kiloDecimals: 1 });
  }
  return "";
}

export type { ReaderArchiveData };
