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
  isCodexPayloadSkill,
  isCommandSkillPath,
  isLocalSkillReferenceHref,
  isOpenableSkillPath,
  normalizeSkillFilePath,
  resolveMessageSkillPath,
  skillPathAllowedForBackend,
} from "../../../../../assets/harness/skill-path.js";
import { composerPrompt } from "../../protocol/composer/prompt-serializer";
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
  readonly sourceProjectId?: string;
  readonly section?: "staged" | "unstaged" | "untracked";
  readonly sourceMessageId?: string;
}

function toHarnessQuoteShape(quote: QuoteDisplayLike): Record<string, unknown> {
  const path = quote.path || quote.sourcePath || "";
  return {
    kind: quote.kind || "message",
    ...(path ? { path } : {}),
    ...(quote.sourceProjectId ? { sourceProjectId: quote.sourceProjectId } : {}),
    ...(quote.section ? { section: quote.section } : {}),
    ...(quote.sourceMessageId ? { sourceMessageId: quote.sourceMessageId } : {}),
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

// 按 6072e9be6 恢复（LP-0476）：旧位置 assets/harness/features/composer/composer-quotes-mentions.js:68-75；
// 校验当前会话是否可添加引用（非已释放、非只读、非引用禁用，且处于新建态或已选中会话）。
export function canAddQuoteToComposer(params: {
  readonly readOnly?: boolean;
  readonly disabled?: boolean;
  readonly disposed?: boolean;
  readonly creating?: boolean;
  readonly threadId?: string | null;
}): boolean {
  return !params.disposed && !params.readOnly && !params.disabled && (params.creating === true || Boolean(params.threadId));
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
    readonly canAdd?: boolean;
    readonly existingTopQuotes?: readonly TopQuoteCard[];
    readonly existingInlineQuotes?: readonly InlineQuoteChip[];
    readonly currentProjectId?: string | null;
    readonly currentThreadId?: string | null;
  } = {},
): RoutedComposerQuoteResult {
  // 按 6072e9be6 恢复（LP-0476）：旧位置 assets/harness/features/composer/composer-quotes-mentions.js:73-75
  if (options.canAdd === false) {
    return { ok: false, duplicate: false, error: "当前会话暂不可添加引用" };
  }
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
  const existingTop = options.existingTopQuotes ?? [];
  const existingTopShapes = existingTop.map(item => toHarnessQuoteShape(item));
  const existingInline = options.existingInlineQuotes ?? [];
  // 按 6072e9be6 恢复（LP-0476）：旧位置 assets/harness/features/composer/composer-quotes-mentions.js:87-100,139；
  // 行内短引用与顶部引用共享 MAX_TOTAL_QUOTE_CHARS (12000) 总字符上限。
  const usedTopChars = totalQuoteChars(existingTopShapes);
  const usedInlineChars = totalQuoteChars(existingInline);
  const incomingChars = [...String(q.text || "")].length;
  if (isInlineQuoteCandidate(q)) {
    if (usedTopChars + usedInlineChars + incomingChars > MAX_TOTAL_QUOTE_CHARS) {
      return { ok: false, duplicate: false, error: `引用内容总长度不能超过 ${MAX_TOTAL_QUOTE_CHARS} 字符` };
    }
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

  const added = addQuoteToList(existingTopShapes, q, { extraUsedChars: usedInlineChars });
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

export interface QueuedMessageDraftRestoreResult {
  readonly text: string;
  readonly skills: readonly Record<string, unknown>[];
  readonly fileMentions: readonly Record<string, unknown>[];
  readonly inlineQuotes: readonly Record<string, unknown>[];
  readonly quotes: readonly Record<string, unknown>[];
}

// 按 6072e9be6 恢复（LP-0058）：旧位置 assets/harness/features/composer/input-content.js:92-141。
// 基于 composerPrompt 输出的精确原子位置分段比对：
// 固定文本段（含手打 @path 与同项目 @path）逐字一致，跨项目原子槽位允许原相对 @token 或服务端改写后的绝对路径 @token。
export function matchesCrossProjectRewrittenPrompt(
  draftPrompt: string,
  serverPrompt: string,
  mentionRanges: readonly { readonly item?: { readonly path?: string; readonly projectId?: string }; readonly start: number; readonly end: number }[],
): boolean {
  const crossRanges = (Array.isArray(mentionRanges) ? mentionRanges : []).filter(entry => entry?.item?.projectId);
  if (!crossRanges.length) return false;
  if (typeof draftPrompt !== "string" || typeof serverPrompt !== "string") return false;
  let dPos = 0;
  let sPos = 0;
  for (const { item, start, end } of crossRanges) {
    if (start < dPos || end > draftPrompt.length) return false;
    const prefix = draftPrompt.slice(dPos, start);
    if (serverPrompt.slice(sPos, sPos + prefix.length) !== prefix) return false;
    sPos += prefix.length;
    if (serverPrompt[sPos] !== "@") return false;
    let tokEnd = sPos + 1;
    let resolvedRaw = "";
    if (serverPrompt[tokEnd] === '"') {
      tokEnd++;
      let closed = false;
      while (tokEnd < serverPrompt.length && serverPrompt[tokEnd] !== "\n" && serverPrompt[tokEnd] !== "\r") {
        if (serverPrompt[tokEnd] === "\\" && tokEnd + 1 < serverPrompt.length && (serverPrompt[tokEnd + 1] === '"' || serverPrompt[tokEnd + 1] === "\\")) {
          resolvedRaw += serverPrompt[tokEnd + 1];
          tokEnd += 2;
          continue;
        }
        if (serverPrompt[tokEnd] === '"') {
          closed = true;
          tokEnd++;
          break;
        }
        resolvedRaw += serverPrompt[tokEnd++];
      }
      if (!closed) return false;
    } else {
      while (tokEnd < serverPrompt.length && !/[\s`<>'",;!?\uFF08\uFF09\u3010\u3011，。、；：！？《》「」『』“”‘’]/.test(serverPrompt[tokEnd]!)) {
        tokEnd++;
      }
      resolvedRaw = serverPrompt.slice(sPos + 1, tokEnd);
    }
    const cleanResolved = resolvedRaw.replaceAll("\\", "/").replace(/\/+$/, "").toLowerCase();
    const cleanRel = String(item?.path || "")
      .replaceAll("\\", "/")
      .replace(/\/+$/, "")
      .toLowerCase();
    if (!cleanRel || !(cleanResolved === cleanRel || cleanResolved.endsWith(`/${cleanRel}`))) return false;
    dPos = end;
    sPos = tokEnd;
  }
  return draftPrompt.slice(dPos) === serverPrompt.slice(sPos);
}

// 按 6072e9be6 恢复（LP-0058）：旧位置 assets/harness/features/composer/input-content.js:143-208。
// 带引用的排队消息在服务端保存的 prompt 可能已是组装后的 Markdown，含跨项目 @file 的消息也可能已被改写为受信任绝对路径；
// 校验结构一致后直接无损恢复纯提问 + skills + fileMentions（含 projectId）+ inlineQuotes + quotes，
// 否则按旧队列策略仅剥离已有结构化 Skill 的词边界 `$name` 标记。
export function queuedMessageInputDraft(message: Readonly<Record<string, unknown>> | null | undefined): QueuedMessageDraftRestoreResult {
  const ctx = (message?.context && typeof message.context === "object" ? message.context : null) as Record<string, unknown> | null;
  const prompt =
    typeof message?.text === "string" ? message.text : typeof message?.prompt === "string" ? message.prompt : typeof ctx?.prompt === "string" ? ctx.prompt : "";
  const rawCtxSkills = Array.isArray(ctx?.skills) ? ctx.skills : [];
  const skills = rawCtxSkills.filter((skill): skill is Record<string, unknown> & { readonly name: string; readonly path: string } =>
    Boolean(
      skill &&
        typeof skill === "object" &&
        typeof (skill as Record<string, unknown>).name === "string" &&
        typeof (skill as Record<string, unknown>).path === "string",
    ),
  );
  const draft = (ctx?.composerDraft && typeof ctx.composerDraft === "object" ? ctx.composerDraft : null) as Record<string, unknown> | null;
  const rawTopQuotes = Array.isArray(draft?.quotes) ? draft.quotes : splitQuotesByPlacement(Array.isArray(ctx?.quotes) ? ctx.quotes : []).topQuotes;
  const normalizeFileMention = normalizeFileMentionEntry as (entry: unknown, textLen: number | null) => Record<string, unknown> | null;
  const normalizeInlineQuote = normalizeInlineQuoteEntry as (entry: unknown, textLen: number | null) => Record<string, unknown> | null;
  const normalizeQuote = normalizeQuoteInput as (entry: unknown) => Record<string, unknown> | null;
  const isPayloadSkill = isCodexPayloadSkill as (skill: unknown) => boolean;
  const quotes: Record<string, unknown>[] = [];
  for (const raw of rawTopQuotes) {
    const entry = normalizeQuote(raw);
    if (entry && entry.placement !== "inline") quotes.push(entry);
  }
  const draftTextLen = typeof draft?.text === "string" ? draft.text.length : null;
  const fileMentions: Record<string, unknown>[] = [];
  if (Array.isArray(draft?.fileMentions)) {
    for (const raw of draft.fileMentions) {
      const entry = normalizeFileMention(raw, draftTextLen);
      if (entry) fileMentions.push(entry);
      if (fileMentions.length >= MAX_FILE_MENTIONS) break;
    }
  }
  const inlineQuotes: Record<string, unknown>[] = [];
  if (Array.isArray(draft?.inlineQuotes)) {
    for (const raw of draft.inlineQuotes) {
      const entry = normalizeInlineQuote(raw, draftTextLen);
      if (entry) inlineQuotes.push(entry);
      if (inlineQuotes.length >= MAX_INLINE_QUOTES) break;
    }
  }
  const hasAnyQuotes = quotes.length > 0 || inlineQuotes.length > 0;
  const mentionRanges: Array<{ readonly item?: { readonly path?: string; readonly projectId?: string }; readonly start: number; readonly end: number }> = [];
  const draftSkills = Array.isArray(draft?.skills) ? (draft.skills as Record<string, unknown>[]) : null;
  const draftPrompt: string =
    typeof draft?.text === "string" && draftSkills ? composerPrompt(draft.text, draftSkills, false, fileMentions, inlineQuotes, null, mentionRanges) : "";
  if (
    typeof draft?.text === "string" &&
    draftSkills &&
    JSON.stringify(draftSkills.filter(skill => isPayloadSkill(skill)).map(skill => ({ name: skill.name, path: skill.path }))) ===
      JSON.stringify(skills.map(({ name, path }) => ({ name, path }))) &&
    (hasAnyQuotes || draftPrompt === prompt || matchesCrossProjectRewrittenPrompt(draftPrompt, prompt, mentionRanges))
  ) {
    return {
      text: draft.text,
      skills: draftSkills.map(skill => ({ ...skill })),
      fileMentions: fileMentions.map(item => ({ ...item })),
      inlineQuotes: inlineQuotes.map(item => ({ ...item })),
      quotes,
    };
  }
  let text = prompt;
  const restored: Array<Record<string, unknown> & { _offset: number }> = [];
  for (const skill of skills) {
    const marker = `$${skill.name}`;
    let offset = -1;
    let from = 0;
    while ((offset = text.indexOf(marker, from)) !== -1) {
      if ((!offset || /\s/u.test(text[offset - 1]!)) && (offset + marker.length === text.length || /\s/u.test(text[offset + marker.length]!))) break;
      from = offset + marker.length;
    }
    if (offset < 0) continue;
    text = text.slice(0, offset) + text.slice(offset + marker.length);
    for (const previous of restored) if (previous._offset > offset) previous._offset -= marker.length;
    restored.push({ ...skill, _offset: offset });
  }
  return { text, skills: restored, fileMentions: [], inlineQuotes: [], quotes };
}
