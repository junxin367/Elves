// OPT-011 Shadow DOM Diff 选区引用提取器（基于 @pierre/diffs@1.7.3 行数据与 Selection.getComposedRanges）：
// 1. 直接复用 assets/harness/file-reference.js::normalizeWorkspaceRelativePath 与 features/quotes/model.js::normalizeQuoteInput 作为规则真源；
// 2. 穿透 @pierre/diffs 开放 Shadow DOM（Selection.getComposedRanges），跳过不可选行号列/分隔条/无尾换行标记；
// 3. 结合 @pierre/diffs parsePatchFiles 解析出的完整行表与拖选锚点，支持单行、多行、跨差异块、中文与超出虚拟化视口选区，
//    输出与 6072e9be6 features/quotes/selection.js::extractSelectionQuote（extractDiffQuote）逐字一致。

import { normalizeQuoteInput } from "../../../../../assets/harness/features/quotes/model.js";
import { normalizeWorkspaceRelativePath } from "../../../../../assets/harness/file-reference.js";
import type { PierreDiffLineRecord, PierreUnifiedDiffView } from "./pierreDiff";

export type DiffQuoteSection = "unstaged" | "staged" | "untracked" | (string & {});

export type DiffQuoteSide = "old" | "new" | "both";

export interface DiffSelectionQuotePayload {
  readonly id: string;
  readonly kind: "diff" | "code";
  readonly path?: string;
  readonly filePath: string;
  readonly section?: DiffQuoteSection;
  readonly repository?: string;
  readonly sourceThreadId?: string;
  readonly language: "diff";
  readonly side: DiffQuoteSide;
  readonly lineStart?: number;
  readonly lineEnd?: number;
  readonly startLine: number | null;
  readonly endLine: number | null;
  /** 首行代码 UTF-16 0-based 起始列偏移（半开区间 [startColumn, endColumn)） */
  readonly startColumn: number;
  /** 末行代码 UTF-16 0-based 结束列偏移（半开区间 [startColumn, endColumn)） */
  readonly endColumn: number;
  readonly text: string;
  readonly label: string;
  readonly preview: string;
  /** 与 OPT-011 对齐的行号范围标签（单行 L42 / 多行 L42-L48 / 无行号 ""） */
  readonly lineRangeLabel: string;
}

export interface DiffSelectionAnchor {
  readonly rowIndex: number;
  readonly unifiedLineIndex: number | null;
  readonly codeOffset: number;
}

export interface DiffQuoteLinesInput {
  readonly startRowIndex: number;
  readonly startOffset: number;
  readonly endRowIndex: number;
  readonly endOffset: number;
  readonly filePath: string;
  readonly section?: DiffQuoteSection;
  readonly repository?: string;
  readonly sourceThreadId?: string;
}

export interface DiffDomSelectionContext {
  readonly filePath: string;
  readonly section?: DiffQuoteSection;
  readonly repository?: string;
  readonly sourceThreadId?: string;
}

/** 轻量 Range / StaticRange 契约，兼容浏览器 Selection.getComposedRanges、Range 与单测模拟 DOM */
export interface SelectionRangeLike {
  readonly collapsed: boolean;
  readonly startContainer: Node;
  readonly startOffset: number;
  readonly endContainer: Node;
  readonly endOffset: number;
}

export interface SelectionLike {
  readonly rangeCount: number;
  readonly isCollapsed: boolean;
  readonly getRangeAt?: (index: number) => SelectionRangeLike;
  readonly getComposedRanges?: (
    options?: { readonly shadowRoots?: readonly ShadowRoot[] } | ShadowRoot,
    ...rest: ShadowRoot[]
  ) => readonly SelectionRangeLike[];
  readonly toString?: () => string;
}

interface ElementLike {
  readonly nodeType: number;
  readonly parentElement?: ElementLike | null;
  readonly parentNode?: Node | null;
  readonly childNodes?: ArrayLike<Node>;
  readonly textContent: string | null;
  readonly dataset?: Record<string, string | undefined>;
  readonly shadowRoot?: ShadowRoot | null;
  readonly getAttribute?: (name: string) => string | null;
  readonly hasAttribute?: (name: string) => boolean;
  readonly closest?: (selector: string) => ElementLike | null;
  readonly contains?: (other: Node | null) => boolean;
  readonly querySelectorAll?: (selector: string) => ArrayLike<ElementLike>;
}

const NON_QUOTABLE_SHADOW_SELECTOR = [
  "[data-gutter]",
  "[data-column-number]",
  "[data-gutter-buffer]",
  "[data-content-buffer]",
  "[data-separator]",
  "[data-no-newline]",
  "[data-diffs-header]",
  '[data-no-quote="true"]',
  ".session-tools-line-number",
].join(", ");

function clampUtf16Offset(text: string, offset: number, snapDirection: "start" | "end"): number {
  const len = text.length;
  if (!Number.isFinite(offset)) return snapDirection === "start" ? 0 : len;
  let clamped = Math.max(0, Math.min(len, Math.trunc(offset)));
  // 防止将 UTF-16 代理对（扩展汉字/Emoji）截断为孤立高低代理码元
  if (clamped > 0 && clamped < len) {
    const code = text.charCodeAt(clamped);
    const prev = text.charCodeAt(clamped - 1);
    if (code >= 0xdc00 && code <= 0xdfff && prev >= 0xd800 && prev <= 0xdbff) {
      clamped = snapDirection === "start" ? clamped - 1 : clamped + 1;
    }
  }
  return clamped;
}

/**
 * 格式化与 OPT-011 规范一致的行号区间标签（单行 `L10`，多行 `L10-L15`，无有效行号返回 `""`）。
 */
export function formatDiffLineRangeLabel(startLine: number | null, endLine: number | null): string {
  if (startLine === null || !Number.isInteger(startLine) || startLine < 1) {
    return "";
  }
  if (endLine !== null && Number.isInteger(endLine) && endLine > startLine) {
    return `L${startLine}-L${endLine}`;
  }
  return `L${startLine}`;
}

function asElementLike(node: Node | null | undefined): ElementLike | null {
  if (!node) return null;
  const candidate = node as unknown as ElementLike;
  if (candidate.nodeType === 1) return candidate;
  const parent = candidate.parentElement ?? (candidate.parentNode as unknown as ElementLike | null) ?? null;
  return parent && parent.nodeType === 1 ? parent : null;
}

function readAttr(el: ElementLike | null | undefined, attrName: string, dataKey?: string): string {
  if (!el) return "";
  if (dataKey && el.dataset && typeof el.dataset[dataKey] === "string") {
    return el.dataset[dataKey] ?? "";
  }
  const value = el.getAttribute?.(attrName);
  return typeof value === "string" ? value : "";
}

function isNonQuotableShadowElement(el: ElementLike | null): boolean {
  if (!el) return false;
  return Boolean(el.closest?.(NON_QUOTABLE_SHADOW_SELECTOR));
}

function parseUnifiedLineIndexAttr(raw: string): number | null {
  if (!raw) return null;
  const commaIdx = raw.indexOf(",");
  const head = commaIdx >= 0 ? raw.slice(0, commaIdx) : raw;
  const parsed = Number(head);
  return Number.isInteger(parsed) && parsed >= 0 ? parsed : null;
}

/**
 * 兼容标准 Selection.getComposedRanges({ shadowRoots: [shadowRoot] }) 与早期 Chromium 位置参数签名，
 * 在无 Shadow DOM 或模拟单测环境下回退至 selection.getRangeAt(0)。
 */
export function getComposedSelectionRange(
  selection: SelectionLike | Selection | null | undefined,
  shadowRoot: ShadowRoot | null | undefined,
): SelectionRangeLike | null {
  if (!selection) return null;
  const sel = selection as SelectionLike;
  if (shadowRoot && typeof sel.getComposedRanges === "function") {
    try {
      const composed = sel.getComposedRanges({ shadowRoots: [shadowRoot] });
      if (composed && composed.length > 0 && composed[0]) {
        return composed[0];
      }
    } catch {
      try {
        const legacy = sel.getComposedRanges(shadowRoot);
        if (legacy && legacy.length > 0 && legacy[0]) {
          return legacy[0];
        }
      } catch {
        // 回退至标准 getRangeAt
      }
    }
  }
  if (sel.rangeCount > 0 && typeof sel.getRangeAt === "function") {
    try {
      return sel.getRangeAt(0) ?? null;
    } catch {
      return null;
    }
  }
  return null;
}

/**
 * 计算 Shadow DOM 选区端点 `(container, offset)` 在 `@pierre/diffs` 代码行元素 `[data-line]` 内的 UTF-16 字符偏移。
 * 兼容嵌套语法高亮 <span> 与行内词级对比 [data-diff-span] 元素。
 */
export function measureOffsetWithinLineElement(lineEl: ElementLike, container: Node, offset: number): number | null {
  const target = container as unknown as ElementLike;
  if (target !== lineEl && !lineEl.contains?.(container)) {
    return null;
  }

  let total = 0;
  let found = false;

  const walk = (node: Node): boolean => {
    if (node === container) {
      if (node.nodeType === 3) {
        const text = node.textContent ?? "";
        total += Math.max(0, Math.min(text.length, offset));
        found = true;
        return true;
      }
      const children = node.childNodes;
      const limit = Math.max(0, Math.min(children.length, offset));
      for (let i = 0; i < limit; i++) {
        const child = children[i];
        if (child) {
          total += (child.textContent ?? "").length;
        }
      }
      found = true;
      return true;
    }

    if (node.nodeType === 3) {
      total += (node.textContent ?? "").length;
      return false;
    }

    const children = node.childNodes;
    for (let i = 0; i < children.length; i++) {
      const child = children[i];
      if (child && walk(child)) return true;
    }
    return false;
  };

  walk(lineEl as unknown as Node);
  return found ? total : null;
}

function findLineRecordFromDomNode(
  node: Node | null | undefined,
  diffView: PierreUnifiedDiffView,
): {
  readonly record: PierreDiffLineRecord;
  readonly lineEl: ElementLike;
} | null {
  const el = asElementLike(node);
  if (!el || isNonQuotableShadowElement(el)) return null;
  const lineEl = el.closest?.("[data-line-index]") ?? el.closest?.("[data-line][data-line-type]") ?? null;
  if (!lineEl) return null;

  const unifiedIndex = parseUnifiedLineIndexAttr(readAttr(lineEl, "data-line-index", "lineIndex"));
  if (unifiedIndex !== null) {
    const byUnified = diffView.lineByUnifiedIndex.get(unifiedIndex);
    if (byUnified) {
      return { record: byUnified, lineEl };
    }
  }

  const lineNo = Number(readAttr(lineEl, "data-line", "line"));
  const lineType = readAttr(lineEl, "data-line-type", "lineType");
  if (Number.isInteger(lineNo) && lineNo >= 1) {
    const matched = diffView.lines.find(row => {
      if (lineType === "change-deletion") return row.kind === "delete" && row.oldLine === lineNo;
      if (lineType === "change-addition") return row.kind === "add" && row.newLine === lineNo;
      if (lineType === "context" || lineType === "context-expanded") return row.kind === "context" && row.newLine === lineNo;
      return false;
    });
    if (matched) {
      return { record: matched, lineEl };
    }
  }
  return null;
}

/**
 * 从当前 Shadow DOM 选区端点解析逻辑锚点（在 pointerdown / selectionchange 期间实时记录，
 * 供虚拟化滚动卸载顶部或底部行后的超视口选区完整还原）。
 */
export function resolveShadowSelectionAnchor(
  node: Node | null | undefined,
  offset: number,
  diffView: PierreUnifiedDiffView | null | undefined,
): DiffSelectionAnchor | null {
  if (!node || !diffView) return null;
  const hit = findLineRecordFromDomNode(node, diffView);
  if (!hit) return null;
  const measured = measureOffsetWithinLineElement(hit.lineEl, node, offset);
  const codeOffset = clampUtf16Offset(hit.record.codeText, measured ?? 0, "start");
  return {
    rowIndex: hit.record.rowIndex,
    unifiedLineIndex: hit.record.unifiedLineIndex,
    codeOffset,
  };
}

function isNodeInsideRootOrShadow(node: Node | null | undefined, hostEl: ElementLike, shadowRoot: ShadowRoot | null): boolean {
  if (!node) return false;
  if (shadowRoot && typeof shadowRoot.contains === "function" && shadowRoot.contains(node)) {
    return true;
  }
  if (typeof hostEl.contains === "function" && hostEl.contains(node)) {
    return true;
  }
  let cur: Node | null = node;
  while (cur) {
    if (cur === (hostEl as unknown as Node) || (shadowRoot && cur === shadowRoot)) {
      return true;
    }
    const nextParent: Node | null = cur.parentNode ?? (cur as unknown as { host?: Node }).host ?? null;
    cur = nextParent;
  }
  return false;
}

function compareNodeOrder(a: Node, b: Node): number {
  if (a === b) return 0;
  if (typeof a.compareDocumentPosition === "function") {
    const mask = a.compareDocumentPosition(b);
    if (mask & 4) return -1;
    if (mask & 2) return 1;
  }
  return 0;
}

function resolveBoundaryLineFallback(
  container: Node,
  offset: number,
  shadowRoot: ShadowRoot | null,
  hostEl: ElementLike,
  diffView: PierreUnifiedDiffView,
  edge: "start" | "end",
): DiffSelectionAnchor | null {
  const queryScope = (shadowRoot ?? hostEl) as unknown as ElementLike;
  const mountedLines = Array.from(queryScope.querySelectorAll?.("[data-line-index]") ?? []);
  if (mountedLines.length === 0) return null;

  if (edge === "start") {
    for (const lineEl of mountedLines) {
      const ord = compareNodeOrder(container, lineEl as unknown as Node);
      if (ord <= 0) {
        const hit = findLineRecordFromDomNode(lineEl as unknown as Node, diffView);
        if (hit) {
          return { rowIndex: hit.record.rowIndex, unifiedLineIndex: hit.record.unifiedLineIndex, codeOffset: 0 };
        }
      }
    }
  } else {
    for (let i = mountedLines.length - 1; i >= 0; i--) {
      const lineEl = mountedLines[i];
      if (!lineEl) continue;
      const ord = compareNodeOrder(container, lineEl as unknown as Node);
      if (ord >= 0) {
        const hit = findLineRecordFromDomNode(lineEl as unknown as Node, diffView);
        if (hit) {
          const isContainerBeforeChild = container === (lineEl as unknown as Node) && offset === 0;
          return {
            rowIndex: hit.record.rowIndex,
            unifiedLineIndex: hit.record.unifiedLineIndex,
            codeOffset: isContainerBeforeChild ? 0 : hit.record.codeText.length,
          };
        }
      }
    }
  }
  return null;
}

/**
 * 纯逻辑引用生成器：根据 @pierre/diffs parsePatchFiles 展开的 PierreDiffLineRecord 行列表与起止偏移，
 * 生成与 6072e9be6 features/quotes/selection.js::extractSelectionQuote（extractDiffQuote）+ model.js::normalizeQuoteInput
 * 100% 逐字一致的 OPT-011 Diff 引用载荷。
 */
export function extractDiffQuoteFromLines(lines: readonly PierreDiffLineRecord[], input: DiffQuoteLinesInput): DiffSelectionQuotePayload | null {
  if (!lines || lines.length === 0) return null;

  let startRowIndex = Math.trunc(input.startRowIndex);
  let startOffset = Math.trunc(input.startOffset);
  let endRowIndex = Math.trunc(input.endRowIndex);
  let endOffset = Math.trunc(input.endOffset);

  if (!Number.isFinite(startRowIndex) || !Number.isFinite(endRowIndex) || !Number.isFinite(startOffset) || !Number.isFinite(endOffset)) {
    return null;
  }

  // 归一化反向选区
  if (startRowIndex > endRowIndex || (startRowIndex === endRowIndex && startOffset > endOffset)) {
    const tmpRow = startRowIndex;
    const tmpOff = startOffset;
    startRowIndex = endRowIndex;
    startOffset = endOffset;
    endRowIndex = tmpRow;
    endOffset = tmpOff;
  }

  if (endRowIndex < 0 || startRowIndex >= lines.length) return null;
  const clampedStartRow = Math.max(0, startRowIndex);
  const clampedEndRow = Math.min(lines.length - 1, endRowIndex);

  if (clampedStartRow === clampedEndRow && startRowIndex === clampedStartRow && endRowIndex === clampedEndRow && startOffset === endOffset) {
    return null;
  }

  // 对齐旧版 selection.js::extractDiffQuote 的 trailingUntouchedRow：
  // 浏览器三击整行或拖选至下一行偏移 0 时，不吞入未触及尾行，并同步收敛跳过紧邻其前的 hunk 标题行。
  let effectiveEndRow = clampedEndRow;
  let effectiveEndOffset = endRowIndex === clampedEndRow ? endOffset : (lines[clampedEndRow]?.codeText.length ?? 0);
  if (effectiveEndRow > clampedStartRow && endRowIndex === clampedEndRow && effectiveEndOffset <= 0) {
    effectiveEndRow -= 1;
    while (effectiveEndRow > clampedStartRow && lines[effectiveEndRow]?.kind === "hunk") {
      effectiveEndRow -= 1;
    }
    effectiveEndOffset = lines[effectiveEndRow]?.codeText.length ?? 0;
  }

  // 若起点落在 hunk 行且与终点重合，拒绝空选区
  let effectiveStartRow = clampedStartRow;
  let effectiveStartOffset = startRowIndex === clampedStartRow ? startOffset : 0;
  while (effectiveStartRow < effectiveEndRow && lines[effectiveStartRow]?.kind === "hunk") {
    effectiveStartRow += 1;
    effectiveStartOffset = 0;
  }

  const startRow = lines[effectiveStartRow];
  const endRow = lines[effectiveEndRow];
  if (!startRow || !endRow) return null;
  if (effectiveStartRow === effectiveEndRow && startRow.kind === "hunk") return null;

  const chunks: string[] = [];
  let minNew = Infinity;
  let maxNew = 0;
  let minOld = Infinity;
  let maxOld = 0;
  let hasDelete = false;
  let hasAdd = false;
  let hasContext = false;
  let finalStartCol = 0;
  let finalEndCol = 0;

  const recordRowLines = (row: PierreDiffLineRecord) => {
    if (row.kind === "delete") hasDelete = true;
    else if (row.kind === "add") hasAdd = true;
    else if (row.kind === "context") hasContext = true;

    if (row.newLine !== null && Number.isInteger(row.newLine) && row.newLine >= 1) {
      if (row.newLine < minNew) minNew = row.newLine;
      if (row.newLine > maxNew) maxNew = row.newLine;
    }
    if (row.oldLine !== null && Number.isInteger(row.oldLine) && row.oldLine >= 1) {
      if (row.oldLine < minOld) minOld = row.oldLine;
      if (row.oldLine > maxOld) maxOld = row.oldLine;
    }
  };

  if (effectiveStartRow === effectiveEndRow) {
    const sliceStart = clampUtf16Offset(startRow.codeText, effectiveStartOffset, "start");
    const sliceEnd = clampUtf16Offset(startRow.codeText, effectiveEndOffset, "end");
    if (sliceEnd <= sliceStart) return null;
    finalStartCol = sliceStart;
    finalEndCol = sliceEnd;
    recordRowLines(startRow);
    // 单行整行选中还原旧版 renderDiff 原始 Diff 前缀（+/-/' '），局部字符选中保持纯选中子串，与旧版 extractSelectionQuote 逐字一致
    const isWholeLine = sliceStart === 0 && sliceEnd >= startRow.codeText.length;
    chunks.push(isWholeLine ? startRow.rawLine : startRow.codeText.slice(sliceStart, sliceEnd));
  } else {
    for (let idx = effectiveStartRow; idx <= effectiveEndRow; idx++) {
      const row = lines[idx];
      if (!row) continue;

      if (idx === effectiveStartRow) {
        const sliceStart = clampUtf16Offset(row.codeText, effectiveStartOffset, "start");
        finalStartCol = sliceStart;
        recordRowLines(row);
        chunks.push(sliceStart === 0 ? row.rawLine : row.codeText.slice(sliceStart));
        continue;
      }

      if (idx === effectiveEndRow) {
        if (row.kind === "hunk") continue;
        const sliceEnd = clampUtf16Offset(row.codeText, effectiveEndOffset, "end");
        finalEndCol = sliceEnd;
        recordRowLines(row);
        chunks.push(sliceEnd >= row.codeText.length ? row.rawLine : `${row.prefix}${row.codeText.slice(0, sliceEnd)}`);
        continue;
      }

      recordRowLines(row);
      chunks.push(row.rawLine);
    }
  }

  const rawText = chunks.join("\n");
  if (!rawText.replace(/\u200b/g, "").trim()) return null;

  // 行号推导严格对齐 6072e9be6 features/quotes/selection.js::extractDiffQuote：
  // 优先采用新侧行号范围 [minNew, maxNew]，仅纯删除行选区无新侧行号时回退旧侧 [minOld, maxOld]。
  const lineStart = Number.isFinite(minNew) ? minNew : Number.isFinite(minOld) ? minOld : undefined;
  const lineEnd = Number.isFinite(minNew) ? maxNew : Number.isFinite(minOld) ? maxOld : undefined;

  const side: DiffQuoteSide = hasDelete && !hasAdd && !hasContext ? "old" : hasAdd && !hasDelete && !hasContext ? "new" : "both";

  const normalizedPath = normalizeWorkspaceRelativePath(input.filePath || "");
  const normalizedRepo = input.repository ? normalizeWorkspaceRelativePath(input.repository) : "";
  const rawSection = String(input.section || "");
  const rawSourceThreadId = String(input.sourceThreadId || "");

  interface StandardQuoteResult {
    readonly id?: unknown;
    readonly kind?: unknown;
    readonly path?: unknown;
    readonly lineStart?: unknown;
    readonly lineEnd?: unknown;
    readonly section?: unknown;
    readonly repository?: unknown;
    readonly sourceThreadId?: unknown;
    readonly text?: unknown;
    readonly label?: unknown;
    readonly preview?: unknown;
  }

  const standardQuote = normalizeQuoteInput({
    kind: normalizedPath ? "diff" : "code",
    ...(normalizedPath ? { path: normalizedPath } : {}),
    ...(normalizedPath && lineStart ? { lineStart, lineEnd } : {}),
    ...(normalizedPath && rawSection ? { section: rawSection } : {}),
    ...(normalizedPath && normalizedRepo ? { repository: normalizedRepo } : {}),
    ...(rawSourceThreadId ? { sourceThreadId: rawSourceThreadId } : {}),
    language: "diff",
    text: rawText,
  }) as StandardQuoteResult | null;

  if (!standardQuote) return null;

  const resolvedLineStart = typeof standardQuote.lineStart === "number" ? standardQuote.lineStart : null;
  const resolvedLineEnd = typeof standardQuote.lineEnd === "number" ? standardQuote.lineEnd : resolvedLineStart;

  return {
    id: String(standardQuote.id),
    kind: standardQuote.kind === "diff" ? "diff" : "code",
    ...(standardQuote.path ? { path: String(standardQuote.path) } : {}),
    filePath: typeof standardQuote.path === "string" ? standardQuote.path : "",
    ...(standardQuote.section ? { section: standardQuote.section as DiffQuoteSection } : {}),
    ...(standardQuote.repository ? { repository: String(standardQuote.repository) } : {}),
    ...(standardQuote.sourceThreadId ? { sourceThreadId: String(standardQuote.sourceThreadId) } : {}),
    language: "diff",
    side,
    ...(resolvedLineStart !== null ? { lineStart: resolvedLineStart } : {}),
    ...(resolvedLineEnd !== null ? { lineEnd: resolvedLineEnd } : {}),
    startLine: resolvedLineStart,
    endLine: resolvedLineEnd,
    startColumn: finalStartCol,
    endColumn: finalEndCol,
    text: String(standardQuote.text),
    label: String(standardQuote.label ?? ""),
    preview: String(standardQuote.preview ?? ""),
    lineRangeLabel: formatDiffLineRangeLabel(resolvedLineStart, resolvedLineEnd),
  };
}

/**
 * Shadow DOM 适配函数：从浏览器 Selection（优先 getComposedRanges）与 @pierre/diffs 宿主容器
 * 及解析行表提取标准 OPT-011 Diff 引用载荷；支持虚拟化卸载行后的锚点恢复（超出视口选区）。
 */
export function extractDiffSelectionQuote(
  selection: SelectionLike | Selection | null | undefined,
  hostEl: Element | null | undefined,
  diffView: PierreUnifiedDiffView | null | undefined,
  context: DiffDomSelectionContext,
  fallbackAnchor?: DiffSelectionAnchor | null,
): DiffSelectionQuotePayload | null {
  if (!selection || !hostEl || !diffView || diffView.lines.length === 0) {
    return null;
  }

  const host = hostEl as unknown as ElementLike;
  const shadowRoot = host.shadowRoot ?? null;
  const range = getComposedSelectionRange(selection, shadowRoot);
  if (!range || range.collapsed) return null;

  if (!isNodeInsideRootOrShadow(range.startContainer, host, shadowRoot) || !isNodeInsideRootOrShadow(range.endContainer, host, shadowRoot)) {
    return null;
  }

  const startEl = asElementLike(range.startContainer);
  const endEl = asElementLike(range.endContainer);

  // 整个选区完全被局限在不可选行号列/分隔条/元数据区域时拒绝引用
  if (isNonQuotableShadowElement(startEl) && isNonQuotableShadowElement(endEl)) {
    return null;
  }

  const startHit = findLineRecordFromDomNode(range.startContainer, diffView);
  const endHit = findLineRecordFromDomNode(range.endContainer, diffView);

  let startPoint: DiffSelectionAnchor | null = startHit
    ? {
        rowIndex: startHit.record.rowIndex,
        unifiedLineIndex: startHit.record.unifiedLineIndex,
        codeOffset: clampUtf16Offset(
          startHit.record.codeText,
          measureOffsetWithinLineElement(startHit.lineEl, range.startContainer, range.startOffset) ?? 0,
          "start",
        ),
      }
    : null;

  let endPoint: DiffSelectionAnchor | null = endHit
    ? {
        rowIndex: endHit.record.rowIndex,
        unifiedLineIndex: endHit.record.unifiedLineIndex,
        codeOffset: clampUtf16Offset(
          endHit.record.codeText,
          measureOffsetWithinLineElement(endHit.lineEl, range.endContainer, range.endOffset) ?? endHit.record.codeText.length,
          "end",
        ),
      }
    : null;

  // 虚拟化滚动导致起点或终点行离开 DOM 视口被回收时，用拖选会话记录的逻辑锚点无损补齐超视口选区
  if (!startPoint && endPoint && fallbackAnchor) {
    startPoint = fallbackAnchor;
  } else if (startPoint && !endPoint && fallbackAnchor) {
    endPoint = fallbackAnchor;
  }

  if (!startPoint) {
    startPoint = resolveBoundaryLineFallback(range.startContainer, range.startOffset, shadowRoot, host, diffView, "start");
  }
  if (!endPoint) {
    // 若终点落在下一行不可选行号列/前缀区域（三击行尾经典情况），避免盲目吞入下一行正文
    if (isNonQuotableShadowElement(endEl)) {
      const gutterCol = endEl?.closest?.("[data-column-number]");
      const gutterLineNo = Number(readAttr(gutterCol, "data-column-number", "columnNumber"));
      const gutterType = readAttr(gutterCol, "data-line-type", "lineType");
      const matched =
        Number.isInteger(gutterLineNo) && gutterLineNo >= 1
          ? diffView.lines.find(row => {
              if (gutterType === "change-deletion") return row.kind === "delete" && row.oldLine === gutterLineNo;
              if (gutterType === "change-addition") return row.kind === "add" && row.newLine === gutterLineNo;
              return row.kind === "context" && row.newLine === gutterLineNo;
            })
          : undefined;
      if (matched) {
        endPoint = { rowIndex: matched.rowIndex, unifiedLineIndex: matched.unifiedLineIndex, codeOffset: 0 };
      }
    }
    if (!endPoint) {
      endPoint = resolveBoundaryLineFallback(range.endContainer, range.endOffset, shadowRoot, host, diffView, "end");
    }
  }

  if (!startPoint || !endPoint) return null;

  const resolvedFilePath = context.filePath || readAttr(host, "data-quote-file-path", "quoteFilePath");
  const resolvedSection = context.section ?? (readAttr(host, "data-quote-diff-section", "quoteDiffSection") || undefined);
  const resolvedRepo = context.repository ?? (readAttr(host, "data-quote-diff-repo", "quoteDiffRepo") || undefined);
  const resolvedSourceThreadId = context.sourceThreadId ?? (readAttr(host, "data-quote-source-thread-id", "quoteSourceThreadId") || undefined);

  return extractDiffQuoteFromLines(diffView.lines, {
    startRowIndex: startPoint.rowIndex,
    startOffset: startPoint.codeOffset,
    endRowIndex: endPoint.rowIndex,
    endOffset: endPoint.codeOffset,
    filePath: resolvedFilePath,
    section: resolvedSection,
    repository: resolvedRepo,
    sourceThreadId: resolvedSourceThreadId,
  });
}
