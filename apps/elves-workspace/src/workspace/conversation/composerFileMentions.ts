// Elves 输入区文件提及（@file）、技能路径与选区引用（OPT-011）统一单一真源入口。
// 严禁复刻 countChar / scanQuotedStringEnd / normalizeWorkspaceRelativePath 等底层规则，
// 所有底层解析与格式化直接复用 assets/harness/ 单一真源模块。

import {
  MAX_FILE_MENTIONS,
  computeFileMentionDisplayMap,
  extractInlineFileMentionPaths,
  fileMentionDisplayKey,
  formatFileMentionToken,
  isMentionOwnedByInlineFileMentions,
  normalizeAbsoluteFileMentionPath,
  normalizeFileMentionEntry,
  normalizeFileMentionPath,
  parseFileMentionPath,
  sameFileMentionsList,
  scanInlineFileMentions,
  scanQuotedFileMention,
  serializeFileMentionDraftEntry,
} from "../../../../../assets/harness/features/composer/file-mentions.js";
import {
  MAX_INLINE_QUOTES,
  MAX_INLINE_QUOTE_CHARS,
  MAX_QUOTES,
  MAX_QUOTE_PREVIEW_CHARS,
  MAX_SINGLE_QUOTE_CHARS,
  MAX_TOTAL_QUOTE_CHARS,
  addQuoteToList,
  cleanQuoteBody,
  extractEditableQuotesFromItem,
  formatInlineQuoteToken,
  formatQuoteBlockMarkdown,
  formatQuotesForCopy,
  isGoalSlashPrompt,
  isInlineQuoteCandidate,
  isLeadingSlashSkillPrompt,
  isMentionOwnedByWorkspaceQuotes,
  normalizeInlineQuoteEntry,
  normalizeMentionPathForCompare,
  normalizeQuoteInput,
  normalizeQuoteNewlines,
  quoteBaseName,
  quoteIconName,
  quotePreviewText,
  quoteRoleLabel,
  quoteShortLabel,
  reconcileInlineQuotesForPlainEdit,
  sameInlineQuotesList,
  sameQuoteSignature,
  sameQuotesList,
  sanitizeSingleLine,
  serializeInlineQuoteDraftEntry,
  serializeQuotesPayload,
  splitQuotesByPlacement,
  totalQuoteChars,
} from "../../../../../assets/harness/features/quotes/model.js";
import {
  localFileReference,
  normalizeAbsoluteMentionPath,
  normalizeWorkspaceRelativePath,
  normalizeWslUncFileReference,
} from "../../../../../assets/harness/file-reference.js";
import { formatTokenCount } from "../../../../../assets/harness/format.js";
import {
  COMMAND_SKILL_NAME_RE,
  SKILL_MD_PATH_RE,
  canonicalSkillPathKey,
  commandSkillBackendFromPath,
  isCommandSkillPath,
  isLocalSkillReferenceHref,
  isOpenableSkillPath,
  normalizeSkillFilePath,
  resolveMessageSkillPath,
  skillPathAllowedForBackend,
} from "../../../../../assets/harness/skill-path.js";
import type { InlineQuoteChip, TopQuoteCard } from "./conversationCoreModel";

export {
  COMMAND_SKILL_NAME_RE,
  MAX_FILE_MENTIONS,
  MAX_INLINE_QUOTES,
  MAX_INLINE_QUOTE_CHARS,
  MAX_QUOTES,
  MAX_QUOTE_PREVIEW_CHARS,
  MAX_SINGLE_QUOTE_CHARS,
  MAX_TOTAL_QUOTE_CHARS,
  SKILL_MD_PATH_RE,
  addQuoteToList,
  canonicalSkillPathKey,
  cleanQuoteBody,
  commandSkillBackendFromPath,
  computeFileMentionDisplayMap,
  extractEditableQuotesFromItem,
  extractInlineFileMentionPaths,
  fileMentionDisplayKey,
  formatFileMentionToken,
  formatInlineQuoteToken,
  formatQuoteBlockMarkdown,
  formatQuotesForCopy,
  formatTokenCount,
  isCommandSkillPath,
  isGoalSlashPrompt,
  isInlineQuoteCandidate,
  isLeadingSlashSkillPrompt,
  isLocalSkillReferenceHref,
  isMentionOwnedByInlineFileMentions,
  isMentionOwnedByWorkspaceQuotes,
  isOpenableSkillPath,
  localFileReference,
  normalizeAbsoluteFileMentionPath,
  normalizeAbsoluteMentionPath,
  normalizeFileMentionEntry,
  normalizeFileMentionPath,
  normalizeInlineQuoteEntry,
  normalizeMentionPathForCompare,
  normalizeQuoteInput,
  normalizeQuoteNewlines,
  normalizeSkillFilePath,
  normalizeWslUncFileReference,
  parseFileMentionPath,
  quoteBaseName,
  quoteIconName,
  quotePreviewText,
  quoteRoleLabel,
  quoteShortLabel,
  reconcileInlineQuotesForPlainEdit,
  resolveMessageSkillPath,
  sameFileMentionsList,
  sameInlineQuotesList,
  sameQuoteSignature,
  sameQuotesList,
  sanitizeSingleLine,
  scanInlineFileMentions,
  scanQuotedFileMention,
  serializeFileMentionDraftEntry,
  serializeInlineQuoteDraftEntry,
  serializeQuotesPayload,
  skillPathAllowedForBackend,
  splitQuotesByPlacement,
  totalQuoteChars,
};

export interface QuoteDisplayLike {
  readonly kind?: string;
  readonly path?: string;
  readonly sourcePath?: string;
  readonly label?: string;
  readonly title?: string;
  readonly text?: string;
  readonly preview?: string;
  readonly lineRange?: string;
  readonly rawLineRange?: readonly [number, number];
  readonly lineStart?: number;
  readonly lineEnd?: number;
  readonly location?: string;
  readonly fileKind?: "file" | "folder";
}

function toHarnessQuoteShape(quote: QuoteDisplayLike): Record<string, unknown> {
  const path = quote.path || quote.sourcePath || "";
  return {
    kind: quote.kind || "message",
    ...(path ? { path } : {}),
    ...(quote.fileKind ? { fileKind: quote.fileKind } : {}),
    ...(quote.location ? { location: quote.location } : {}),
    ...(quote.label ? { label: quote.label } : {}),
    ...(quote.text ? { text: quote.text } : {}),
    ...(quote.preview ? { preview: quote.preview } : {}),
    ...(Number.isSafeInteger(quote.lineStart) ? { lineStart: quote.lineStart } : {}),
    ...(Number.isSafeInteger(quote.lineEnd) ? { lineEnd: quote.lineEnd } : {}),
    ...(quote.rawLineRange && quote.rawLineRange.length === 2 ? { lineStart: quote.rawLineRange[0], lineEnd: quote.rawLineRange[1] } : {}),
  };
}

/**
 * 统一计算引用胶囊/气泡内展示文案（对齐 features/quotes/render.js:23）：
 * 用户要求（2026-12-08）去除所有引用展示中的来源/角色信息描述（如“AI 回复”“我的消息”“思考过程”“命令输出”“错误详情”“AI 代码”“代码片段”）：
 * - 带 path 的文件/Diff/文档/工作区整文件引用保持展示等宽文件名/行号/位置；
 * - 无 path 的消息/代码引用直接展示单行摘录文本，不前置来源信息描述（同时覆盖历史旁路已存储的 label 字段），仅当摘录为空时兜底回退。
 */
export function quoteDisplayLabel(quote: QuoteDisplayLike | null | undefined): string {
  if (!quote || typeof quote !== "object") return "引用内容";
  const shape = toHarnessQuoteShape(quote);
  if (shape.path) {
    const short = quoteShortLabel(shape);
    if (short) return short;
  }
  const preview = quotePreviewText(shape);
  if (preview) return preview;
  const fallback = quoteShortLabel(shape);
  return fallback || "引用内容";
}

export interface RoutedComposerQuoteResult {
  readonly ok: boolean;
  readonly placement?: "inline" | "top";
  readonly inlineQuote?: InlineQuoteChip;
  readonly topQuote?: TopQuoteCard;
  readonly duplicate?: boolean;
  readonly error?: string;
}

export interface RawSelectionQuoteInput {
  readonly kind?: TopQuoteCard["kind"];
  readonly text: string;
  readonly role?: string;
  readonly sourcePath?: string;
  readonly path?: string;
  readonly sourceProjectId?: string;
  readonly projectId?: string;
  readonly sourceMessageId?: string;
  readonly messageId?: string;
  readonly sourceThreadId?: string;
  readonly threadId?: string;
  readonly lineStart?: number;
  readonly lineEnd?: number;
  readonly lineRange?: string;
  readonly section?: "staged" | "unstaged" | "untracked";
  readonly location?: string;
  readonly fileKind?: "file" | "folder";
  readonly language?: string;
  readonly title?: string;
}

/**
 * 输入区引用入框单源路由（对齐 composer-quotes-mentions.js:54,80,90）：
 * - 用户要求（2026-12-09）：短内容引用（无路径、单行、<=60 字符）直接内联到编辑信息正文中，
 *   长内容、多行及带工作区路径的文件/Diff/文档引用保留在顶部 .composer-context-bar；
 * - 用户要求对齐 Codex App：新建会话切项目保留工作区引用且不错指，插入时记录来源项目 ID 供跨项目预览与服务端安全解析；
 * - 用户要求（2026-12-08）：引用信息（划词引用、右键选区引用、文件/目录提及引用及手机全屏返回会话）完成后，
 *   由调用方自动展开折叠输入区（与审批紧凑态）并将焦点与可见闪烁光标同步返回编辑区。
 */
export function routeQuoteForComposer(
  raw: RawSelectionQuoteInput,
  options: {
    readonly existingTopQuotes?: readonly TopQuoteCard[];
    readonly existingInlineQuotes?: readonly InlineQuoteChip[];
    readonly currentProjectId?: string | null;
    readonly currentThreadId?: string | null;
  } = {},
): RoutedComposerQuoteResult {
  const sourcePath = normalizeWorkspaceRelativePath(raw.sourcePath ?? raw.path ?? "");
  const sourceProjectId = (raw.sourceProjectId ?? raw.projectId ?? (sourcePath ? (options.currentProjectId ?? "") : "")).trim();
  const normalized = normalizeQuoteInput({
    kind: raw.kind ?? (sourcePath ? "file" : "message"),
    text: raw.text,
    role: raw.role,
    path: sourcePath || undefined,
    sourceProjectId: sourceProjectId || undefined,
    sourceMessageId: raw.sourceMessageId ?? raw.messageId,
    sourceThreadId: raw.sourceThreadId ?? raw.threadId ?? options.currentThreadId ?? undefined,
    lineStart: raw.lineStart,
    lineEnd: raw.lineEnd,
    section: raw.section,
    location: raw.location,
    fileKind: raw.fileKind,
    language: raw.language,
  });
  if (!normalized) {
    return { ok: false, error: "选区内容为空或不支持引用" };
  }

  const q = normalized;
  const existingInline = options.existingInlineQuotes ?? [];
  if (isInlineQuoteCandidate(q)) {
    if (existingInline.length >= MAX_INLINE_QUOTES) {
      return { ok: false, error: `单条消息最多插入 ${MAX_INLINE_QUOTES} 处行内引用` };
    }
    const inlineQuote: InlineQuoteChip = {
      id: String(q.id),
      kind: q.kind === "code" ? "code" : "message",
      text: String(q.text),
      ...(q.role ? { role: String(q.role) } : {}),
      ...(q.sourceMessageId ? { sourceMessageId: String(q.sourceMessageId) } : {}),
      ...(q.sourceThreadId ? { sourceThreadId: String(q.sourceThreadId) } : {}),
      ...(q.language ? { language: String(q.language) } : {}),
    };
    return { ok: true, placement: "inline", inlineQuote };
  }

  const existingTop = options.existingTopQuotes ?? [];
  const added = addQuoteToList(
    existingTop.map(item => toHarnessQuoteShape(item)),
    q,
  );
  if (!added.ok) {
    return { ok: false, duplicate: Boolean(added.duplicate), error: added.error || "无法添加引用" };
  }

  const lineRange =
    raw.lineRange ||
    (Number.isSafeInteger(q.lineStart)
      ? Number.isSafeInteger(q.lineEnd) && q.lineEnd > q.lineStart
        ? `L${q.lineStart}-L${q.lineEnd}`
        : `L${q.lineStart}`
      : undefined);

  const topQuote: TopQuoteCard = {
    id: String(q.id),
    kind: (q.kind || "message") as TopQuoteCard["kind"],
    text: String(q.text || ""),
    title: raw.title || quoteDisplayLabel(q),
    ...(q.role ? { role: String(q.role) } : {}),
    ...(q.path ? { sourcePath: String(q.path) } : {}),
    ...(sourceProjectId ? { sourceProjectId } : {}),
    ...(q.sourceMessageId ? { sourceMessageId: String(q.sourceMessageId) } : {}),
    ...(q.sourceThreadId ? { sourceThreadId: String(q.sourceThreadId) } : {}),
    ...(lineRange ? { lineRange } : {}),
    ...(Number.isSafeInteger(q.lineStart) ? { lineStart: q.lineStart } : {}),
    ...(Number.isSafeInteger(q.lineEnd) ? { lineEnd: q.lineEnd } : {}),
    ...(q.section ? { section: q.section } : {}),
    ...(q.location ? { location: String(q.location) } : {}),
    ...(q.fileKind ? { fileKind: q.fileKind } : {}),
    ...(q.language ? { language: String(q.language) } : {}),
    preview: quotePreviewText(q),
  };
  return { ok: true, placement: "top", topQuote };
}

/* ---------- 选区引用 DOM 提取器与右键菜单桥接（对齐 features/quotes/selection.js & toolbar.js） ---------- */

const FORBIDDEN_SELECTION_SELECTOR = [
  "textarea",
  "input",
  "select",
  "button",
  '[contenteditable="true"]',
  '[contenteditable=""]',
  ".prompt-editor",
  ".composer",
  ".composer-area",
  ".sidebar",
  ".main-nav",
  ".ui-popup",
  ".ui-menu",
  ".session-related-menu",
  ".quote-selection-toolbar",
  ".quote-mobile-bar",
  ".quote-preview-popover",
  ".approval-area",
  ".message-editor",
  '[data-no-quote="true"]',
  ".session-tools-line-number",
  ".session-files-row-number",
  ".code-header",
  ".message-file-attachment",
].join(", ");

export interface ExtractedSelectionQuoteCandidate {
  readonly range: Range;
  readonly rawText: string;
  readonly quote: RawSelectionQuoteInput;
  readonly inMobileFullScreen: boolean;
}

function asElement(node: Node | null | undefined): Element | null {
  if (!node) return null;
  return node.nodeType === 1 ? (node as Element) : node.parentElement || null;
}

function readLanguageFromCodeEl(codeEl: Element | null): string | undefined {
  if (!codeEl) return undefined;
  const dataLang = codeEl.getAttribute("data-language") || codeEl.getAttribute("data-lang");
  if (dataLang) return dataLang.trim().toLowerCase();
  const match = /\blanguage-([a-z0-9_+#.-]+)/i.exec(codeEl.className || "");
  return match?.[1]?.toLowerCase();
}

/**
 * 从当前浏览器 Selection 中提取符合 OPT-011 规范的可引用候选：
 * - 拒绝编辑框、按钮、行号、浮层菜单及 `[data-no-quote="true"]` 内部选区，避免递归划词套娃；
 * - 识别正文、代码块（附带语言）、工作区文件/Diff/文档源码容器，并遵循项目外文件降级纯文本不带路径的隐私边界。
 */
export function extractSelectionQuoteCandidate(
  container: HTMLElement | null,
  options: { readonly inMobileFullScreen?: boolean } = {},
): ExtractedSelectionQuoteCandidate | null {
  if (!container || typeof window === "undefined" || typeof window.getSelection !== "function") return null;
  const sel = window.getSelection();
  if (!sel || sel.isCollapsed || sel.rangeCount === 0) return null;
  const rawText = String(sel.toString() || "")
    .replace(/\u200b/g, "")
    .trim();
  if (!rawText) return null;

  const range = sel.getRangeAt(0);
  if (!container.contains(range.commonAncestorContainer)) return null;

  const startEl = asElement(range.startContainer);
  const endEl = asElement(range.endContainer);
  const ancestorEl = asElement(range.commonAncestorContainer);
  if (!ancestorEl) return null;
  if (ancestorEl.closest(FORBIDDEN_SELECTION_SELECTOR) || startEl?.closest(FORBIDDEN_SELECTION_SELECTOR) || endEl?.closest(FORBIDDEN_SELECTION_SELECTOR)) {
    return null;
  }

  const fileScope = ancestorEl.closest<HTMLElement>("[data-quote-file-path], [data-quote-diff-path], [data-quote-doc-path]");
  const messageNode = ancestorEl.closest<HTMLElement>("[data-message-id], [data-item-id]");
  const codeNode = ancestorEl.closest("pre, code");
  const isDiff = Boolean(fileScope?.dataset.quoteDiffPath);
  const isDoc = Boolean(fileScope?.dataset.quoteDocPath);
  const rawScopedPath = fileScope?.dataset.quoteDiffPath || fileScope?.dataset.quoteFilePath || fileScope?.dataset.quoteDocPath || "";
  const isOutsideWorkspace = fileScope?.dataset.quoteOutsideWorkspace === "true";
  const safePath = isOutsideWorkspace ? "" : normalizeWorkspaceRelativePath(rawScopedPath);
  const kind: TopQuoteCard["kind"] = safePath ? (isDiff ? "diff" : isDoc ? "doc" : "file") : codeNode ? "code" : "message";

  const parseLineAttr = (el: Element | null): number | undefined => {
    const lineHost = el?.closest<HTMLElement>("[data-line-number], [data-line]");
    const rawLine = lineHost?.dataset.lineNumber || lineHost?.dataset.line;
    const parsed = rawLine ? Number.parseInt(rawLine, 10) : NaN;
    return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : undefined;
  };
  const startLine = parseLineAttr(startEl);
  const endLine = parseLineAttr(endEl);
  const lineStart = startLine && endLine ? Math.min(startLine, endLine) : (startLine ?? endLine);
  const lineEnd = startLine && endLine ? Math.max(startLine, endLine) : lineStart;

  const inMobileFullScreen =
    options.inMobileFullScreen === true || Boolean(ancestorEl.closest('[data-mobile-fullscreen="true"], .mobile-screen:not([hidden])'));

  const quote: RawSelectionQuoteInput = {
    kind,
    text: rawText,
    ...(messageNode?.dataset.messageRole ? { role: messageNode.dataset.messageRole } : {}),
    ...(messageNode?.dataset.messageId || messageNode?.dataset.itemId ? { sourceMessageId: messageNode.dataset.messageId || messageNode.dataset.itemId } : {}),
    ...(fileScope?.dataset.quoteSourceThreadId ? { sourceThreadId: fileScope.dataset.quoteSourceThreadId } : {}),
    ...(fileScope?.dataset.quoteProjectId ? { sourceProjectId: fileScope.dataset.quoteProjectId } : {}),
    ...(safePath ? { sourcePath: safePath } : {}),
    ...(lineStart ? { lineStart } : {}),
    ...(lineEnd ? { lineEnd } : {}),
    ...(codeNode ? { language: readLanguageFromCodeEl(codeNode.tagName === "PRE" ? (codeNode.querySelector("code") ?? codeNode) : codeNode) } : {}),
  };

  return { range, rawText, quote, inMobileFullScreen };
}

export interface ContextMenuQuoteAction {
  readonly label: string;
  readonly icon: "quote";
  readonly candidate: ExtractedSelectionQuoteCandidate;
  readonly action: () => void;
}

/**
 * 供 PC 文本右键菜单注入调用（对齐 features/quotes/toolbar.js:321）：
 * 当用户右键已选中可引用正文/源码/Diff 时返回「引用到输入框」菜单项。
 */
export function resolveContextMenuQuoteAction(
  container: HTMLElement | null,
  onApply: (candidate: ExtractedSelectionQuoteCandidate) => void,
): ContextMenuQuoteAction | null {
  const candidate = extractSelectionQuoteCandidate(container);
  if (!candidate) return null;
  return {
    label: "引用到输入框",
    icon: "quote",
    candidate,
    action: () => onApply(candidate),
  };
}

/**
 * 为补全候选生成稳定 DOM id（W-30 无障碍组合框规范）：
 * 与编辑器上的 `aria-activedescendant` 精确配对，避免特殊字符破坏 CSS/ARIA ID 引用。
 */
export function getAutocompleteOptionId(menuId: string, entryId: string): string {
  const safeEntry = entryId.replace(/[^A-Za-z0-9_-]/g, "_");
  return `${menuId}-opt-${safeEntry}`;
}
