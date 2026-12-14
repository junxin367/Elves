// OPT-011 多源选区提取与目标可写面板解析：
// 覆盖会话正文/代码块/用户历史/展开态工具输出、工作区文件源码/Markdown/表格/富文档/提取文字态 PDF、Git Diff；
// 严格遵守隐私边界（项目外文件降级纯文本不带路径）与跨面板规则（PC 宽屏支持右侧只读子智能体引用到左侧可写主会话）。

import { normalizeWorkspaceRelativePath } from "../../file-reference.js";
import { conversationPaneFromNode, getConversationPanesForThread, getLastActiveWritablePane, getMainConversationPane } from "../../core/pane-registry.js";
import { session } from "../../core/state.js";
import { normalizeQuoteInput } from "./model.js";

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

function asElement(node) {
  if (!node) return null;
  return node.nodeType === 1 ? node : node.parentElement || null;
}

function isWideDesktopLayout() {
  if (typeof matchMedia !== "function") return true;
  return matchMedia("(min-width: 761px)").matches;
}

export function isPaneWritableForQuote(pane) {
  if (!pane || pane.disposed || !pane.composer) return false;
  if (pane.mode === "subagent" || pane.capabilities?.readOnly === true) return false;
  if (session?.readOnly === true) return false;
  if (typeof pane.composer.canAddQuote === "function" && !pane.composer.canAddQuote()) return false;
  const prompt = pane.refs?.prompt;
  if (!prompt || prompt.disabled) return false;
  if (pane.state?.thread?.readOnly === true) return false;
  if (pane.state?.thread?.sideThreadClosed === true || pane.state?.thread?.sideThreadExpired === true) return false;
  return true;
}

/**
 * 解析给定来源 DOM 节点（或来源会话 ID）应投递的目标可写编辑框面板：
 * 1. 可写会话面板内划词 → 归属本面板；
 * 2. PC 宽屏右侧只读子智能体面板内划词 → 归属左侧可写主会话（用户第 5 项拍板）；
 * 3. 工作区文件/变更页 → 优先来源侧边会话（可见可写）→ 最近活跃可写面板 → 主会话（含新建页）。
 */
export function resolveTargetWritablePane(sourceNode, { sourceThreadId = "" } = {}) {
  const el = asElement(sourceNode);
  const directPane = el ? conversationPaneFromNode(el) : null;
  if (directPane) {
    if (isPaneWritableForQuote(directPane)) return directPane;
    if (directPane.mode === "subagent" && isWideDesktopLayout()) {
      const main = getMainConversationPane();
      if (isPaneWritableForQuote(main)) return main;
    }
    return null;
  }
  const preferredThread = sourceThreadId || el?.closest?.("[data-quote-source-thread-id]")?.dataset?.quoteSourceThreadId || "";
  if (preferredThread) {
    const candidates = getConversationPanesForThread(preferredThread, { includeMain: true });
    const writable = candidates.find(pane => pane.visible && isPaneWritableForQuote(pane));
    if (writable) return writable;
  }
  const recent = getLastActiveWritablePane();
  if (isPaneWritableForQuote(recent)) return recent;
  const main = getMainConversationPane();
  return isPaneWritableForQuote(main) ? main : null;
}

function previousLeafNode(node, boundary) {
  let cur = node;
  while (cur && cur !== boundary) {
    if (cur.previousSibling) {
      cur = cur.previousSibling;
      while (cur.lastChild) cur = cur.lastChild;
      return cur;
    }
    cur = cur.parentNode;
  }
  return null;
}

const IGNORED_BOUNDARY_SELECTOR = [
  ".session-tools-line-number",
  ".session-files-row-number",
  ".session-files-line-number",
  ".session-files-line-no",
  ".session-tools-diff-gutter",
  ".session-tools-diff-marker",
  ".message-actions",
  ".code-header",
  "button",
  '[data-no-quote="true"]',
  '[aria-hidden="true"]',
  "[hidden]",
  "[inert]",
].join(", ");

function isInsideClosedDetails(node) {
  const el = asElement(node);
  let details = el?.closest?.("details");
  while (details) {
    if (!details.open) {
      let summary = null;
      for (const child of details.children || []) {
        if (child.tagName === "SUMMARY") {
          summary = child;
          break;
        }
      }
      if (node !== details && (!summary || !summary.contains(node))) return true;
    }
    details = details.parentElement?.closest?.("details") || null;
  }
  return false;
}

function isIgnoredBoundaryNode(node, boundary = null) {
  const el = asElement(node);
  if (!el) return true;
  if (el.closest?.(IGNORED_BOUNDARY_SELECTOR)) return true;
  if (isInsideClosedDetails(node)) return true;
  let cur = el;
  while (cur && cur !== boundary && cur !== document.documentElement) {
    if (cur.hidden === true || cur.inert === true) return true;
    if (typeof getComputedStyle === "function") {
      try {
        const style = getComputedStyle(cur);
        if (style?.display === "none" || style?.visibility === "hidden") return true;
        if (cur === el && (style?.userSelect === "none" || style?.webkitUserSelect === "none")) return true;
      } catch {}
    }
    cur = cur.parentElement;
  }
  return false;
}

function nextNodeAfterSubtree(node, boundary) {
  let cur = node;
  while (cur && cur !== boundary) {
    if (cur.nextSibling) return cur.nextSibling;
    cur = cur.parentNode;
  }
  return null;
}

function nextNodeInDocumentOrder(node, boundary) {
  if (!node) return null;
  if (node.firstChild) return node.firstChild;
  return nextNodeAfterSubtree(node, boundary);
}

const BLOCK_BOUNDARY_TAGS = new Set([
  "ADDRESS",
  "ARTICLE",
  "ASIDE",
  "BLOCKQUOTE",
  "DD",
  "DIV",
  "DL",
  "DT",
  "FIGCAPTION",
  "FIGURE",
  "FOOTER",
  "H1",
  "H2",
  "H3",
  "H4",
  "H5",
  "H6",
  "HEADER",
  "HR",
  "LI",
  "MAIN",
  "NAV",
  "OL",
  "P",
  "PRE",
  "SECTION",
  "TABLE",
  "TBODY",
  "TD",
  "TFOOT",
  "TH",
  "THEAD",
  "TR",
  "UL",
]);

const TABLE_STRUCTURAL_CONTAINERS = new Set(["TABLE", "THEAD", "TBODY", "TFOOT", "TR", "COLGROUP"]);

const STRUCTURAL_WHITESPACE_CONTAINERS = new Set(["TABLE", "THEAD", "TBODY", "TFOOT", "TR", "COLGROUP", "UL", "OL", "DL", "BLOCKQUOTE"]);

const PRE_WHITE_SPACE_VALUES = new Set(["pre", "pre-wrap", "pre-line", "break-spaces"]);

function closestBlockContainer(node, boundary) {
  let cur = asElement(node);
  while (cur && cur !== boundary) {
    if (BLOCK_BOUNDARY_TAGS.has(cur.tagName)) return cur;
    cur = cur.parentElement;
  }
  return boundary;
}

function closestTableRow(node, boundary) {
  let cur = asElement(node);
  while (cur && cur !== boundary) {
    if (cur.tagName === "TR") return cur;
    cur = cur.parentElement;
  }
  return null;
}

function closestTableCell(node, boundary) {
  let cur = asElement(node);
  while (cur && cur !== boundary) {
    if (cur.tagName === "TD" || cur.tagName === "TH") return cur;
    cur = cur.parentElement;
  }
  return null;
}

function isPreformattedElement(el) {
  if (!el) return false;
  if (typeof getComputedStyle === "function") {
    try {
      const ws = getComputedStyle(el)?.whiteSpace;
      if (ws) return PRE_WHITE_SPACE_VALUES.has(ws);
    } catch {}
  }
  return Boolean(el.closest?.("pre"));
}

function isBeforeRangeStart(range, node) {
  if (!range || !node) return true;
  if (node === range.startContainer) return false;
  try {
    const offset = node.nodeType === 3 ? node.textContent?.length || 0 : 0;
    return range.comparePoint(node, offset) < 0;
  } catch {
    if (typeof range.startContainer?.compareDocumentPosition === "function") {
      const pos = range.startContainer.compareDocumentPosition(node);
      return Boolean(pos & Node.DOCUMENT_POSITION_PRECEDING);
    }
    return false;
  }
}

/**
 * 布局感知的裁剪区间正文提取器（仅在选区确因回溯跨过关闭态 <details> 污染原生 selection.toString() 时启用）：
 * 1) 精确处理 Element/Text 起止偏移并校验起止文档顺序，绝不越界吞入未选中内容；
 * 2) 跳过被忽略节点（含 user-select: none 行号、.code-header、关闭态 <details>、[hidden]）；
 * 3) 过滤非预格式化 HTML 结构间格式化空白，保留 <br>、块级换行（\n）、行内折叠空格与表格同行单元格制表符（\t）。
 */
function extractVisibleTextUpTo(range, effectiveEndNode) {
  if (!range || !effectiveEndNode) return "";
  const boundary = range.commonAncestorContainer || document.body;
  let cur = null;
  if (range.startContainer.nodeType === 1) {
    const children = range.startContainer.childNodes;
    if (range.startOffset < children.length) {
      cur = children[range.startOffset];
    } else {
      cur = nextNodeAfterSubtree(range.startContainer, boundary);
    }
  } else {
    cur = range.startContainer;
  }
  if (!cur) return "";
  if (cur !== effectiveEndNode && typeof cur.compareDocumentPosition === "function") {
    const pos = cur.compareDocumentPosition(effectiveEndNode);
    if (pos & Node.DOCUMENT_POSITION_DISCONNECTED) return "";
    if (pos & Node.DOCUMENT_POSITION_PRECEDING && !(pos & Node.DOCUMENT_POSITION_CONTAINED_BY)) {
      return "";
    }
  }

  const chunks = [];
  let prevBlock = null;
  let prevRow = null;
  let prevCell = null;
  let hasContent = false;
  let pendingInlineSpace = false;

  const appendBoundarySeparator = (block, row, cell, leadingSpace) => {
    if (!hasContent) {
      pendingInlineSpace = false;
      return;
    }
    // 表格同一 <tr> 内切换 <td>/<th> 优先输出 \t，避免单元格内嵌 <div>/<p> 时误按块切换拆行。
    if (prevRow && row === prevRow && prevCell && cell && cell !== prevCell) {
      chunks.push("\t");
      pendingInlineSpace = false;
      return;
    }
    if (prevCell !== cell || prevRow !== row || (prevBlock && block !== prevBlock)) {
      const last = chunks.at(-1) || "";
      if (!last.endsWith("\n")) chunks.push("\n");
      pendingInlineSpace = false;
      return;
    }
    if (pendingInlineSpace || leadingSpace) {
      const last = chunks.at(-1) || "";
      if (last && !last.endsWith("\n") && !last.endsWith("\t") && !last.endsWith(" ")) {
        chunks.push(" ");
      }
      pendingInlineSpace = false;
    }
  };

  while (cur) {
    if (cur !== effectiveEndNode && cur.nodeType === 1 && (cur.hidden === true || cur.inert === true) && !cur.contains(effectiveEndNode)) {
      cur = nextNodeAfterSubtree(cur, boundary);
      continue;
    }
    if (!isIgnoredBoundaryNode(cur, boundary)) {
      if (cur.nodeType === 1 && cur.tagName === "BR") {
        const block = closestBlockContainer(cur, boundary);
        const row = closestTableRow(cur, boundary);
        const cell = closestTableCell(cur, boundary);
        if (hasContent && (prevCell !== cell || prevRow !== row || (prevBlock && block !== prevBlock))) {
          appendBoundarySeparator(block, row, cell, false);
        }
        chunks.push("\n");
        prevBlock = block;
        prevRow = row;
        prevCell = cell;
        hasContent = true;
        pendingInlineSpace = false;
      } else if (cur.nodeType === 3) {
        const raw = cur.textContent || "";
        const sliceStart = cur === range.startContainer ? range.startOffset : 0;
        const sliceEnd = cur === range.endContainer ? range.endOffset : raw.length;
        const text = sliceEnd > sliceStart ? raw.slice(sliceStart, sliceEnd) : "";
        if (text) {
          const parentEl = cur.parentElement;
          const parentTag = parentEl?.tagName || "";
          const isOnlyWhitespace = /^\s+$/.test(text);
          // 表格结构标签间的纯格式化空白在 CSS 盒模型中不生成任何可见匿名盒，始终跳过且不破坏 prevRow/prevCell。
          if (!(isOnlyWhitespace && TABLE_STRUCTURAL_CONTAINERS.has(parentTag))) {
            const preformatted = isPreformattedElement(parentEl);
            if (preformatted) {
              const block = closestBlockContainer(cur, boundary);
              const row = closestTableRow(cur, boundary);
              const cell = closestTableCell(cur, boundary);
              appendBoundarySeparator(block, row, cell, false);
              chunks.push(text);
              prevBlock = block;
              prevRow = row;
              prevCell = cell;
              hasContent = true;
              pendingInlineSpace = false;
            } else {
              const collapsed = text.replace(/[\t\n\r ]+/g, " ");
              if (collapsed === " ") {
                if (hasContent && !STRUCTURAL_WHITESPACE_CONTAINERS.has(parentTag)) {
                  const last = chunks.at(-1) || "";
                  if (last && !last.endsWith("\n") && !last.endsWith("\t") && !last.endsWith(" ")) {
                    pendingInlineSpace = true;
                  }
                }
              } else {
                const leadingSpace = collapsed.startsWith(" ");
                const trailingSpace = collapsed.endsWith(" ");
                const core = collapsed.trim();
                if (core) {
                  const block = closestBlockContainer(cur, boundary);
                  const row = closestTableRow(cur, boundary);
                  const cell = closestTableCell(cur, boundary);
                  appendBoundarySeparator(block, row, cell, leadingSpace);
                  chunks.push(core);
                  prevBlock = block;
                  prevRow = row;
                  prevCell = cell;
                  hasContent = true;
                  pendingInlineSpace = trailingSpace;
                }
              }
            }
          }
        }
      }
    }
    if (cur === effectiveEndNode) break;
    cur = nextNodeInDocumentOrder(cur, boundary);
  }
  return chunks.join("");
}

/**
 * 归一化浏览器三击整行/末段或拖选至行尾时 `range.endOffset === 0`（或元素末子为隐藏/忽略节点）的选区终点：
 * 向前回溯跳过隐藏 DOM（[hidden]/[inert]/display:none）、关闭态 <details> 残留子树、不可选行号列及纯空白文本，
 * 定位至严格位于选区起止区间内的最后一个真实可见内容节点，并仅在确实越过关闭态 <details> 残留文本时标记 `skippedClosedDetails`。
 */
function resolveEffectiveEndNode(range) {
  if (!range || range.collapsed) return { node: null, skippedClosedDetails: false, empty: true };
  const boundary = range.commonAncestorContainer || document.body;
  let candidate = null;
  let skippedClosedDetails = false;
  if (range.endOffset > 0) {
    if (range.endContainer?.nodeType !== 1) {
      return { node: range.endContainer, skippedClosedDetails: false, empty: false };
    }
    const prevChild = range.endContainer.childNodes?.[range.endOffset - 1] || null;
    if (prevChild) {
      let leaf = prevChild;
      while (leaf.lastChild) leaf = leaf.lastChild;
      candidate = leaf;
    } else {
      candidate = previousLeafNode(range.endContainer, boundary);
    }
  } else {
    candidate = previousLeafNode(range.endContainer, boundary);
  }
  while (candidate) {
    if (isBeforeRangeStart(range, candidate)) {
      return { node: null, skippedClosedDetails, empty: true };
    }
    if (candidate === range.startContainer) {
      if (candidate.nodeType === 3 && !isIgnoredBoundaryNode(candidate, boundary)) {
        const raw = candidate.textContent || "";
        const sliceEnd = candidate === range.endContainer ? range.endOffset : raw.length;
        const remaining = raw.slice(range.startOffset, sliceEnd);
        if (remaining.replace(/\u200b/g, "").trim().length > 0) {
          return { node: candidate, skippedClosedDetails, empty: false };
        }
      }
      return { node: null, skippedClosedDetails, empty: true };
    }
    if (isInsideClosedDetails(candidate)) {
      if (candidate.nodeType === 3 && (candidate.textContent || "").replace(/\u200b/g, "").trim().length > 0) {
        skippedClosedDetails = true;
      }
      candidate = previousLeafNode(candidate, boundary);
      continue;
    }
    if (!isIgnoredBoundaryNode(candidate, boundary) && candidate.nodeType === 3) {
      if ((candidate.textContent || "").replace(/\u200b/g, "").trim().length > 0) {
        return { node: candidate, skippedClosedDetails, empty: false };
      }
    }
    candidate = previousLeafNode(candidate, boundary);
  }
  return { node: null, skippedClosedDetails, empty: true };
}

function findSourceLineNumber(node) {
  let row = asElement(node)?.closest?.(".session-files-source-line") || null;
  while (row) {
    const parsed = Number(row.dataset?.line);
    if (Number.isInteger(parsed) && parsed >= 1) return parsed;
    row = row.previousElementSibling?.classList?.contains?.("session-files-source-line") ? row.previousElementSibling : null;
  }
  return null;
}

function extractFileDetailQuote(range, container, rawText, effectiveEndNode = null) {
  const pathRaw = container.dataset?.quoteFilePath || "";
  const isOutside = container.dataset?.quoteFileOutside === "true";
  const path = isOutside ? "" : normalizeWorkspaceRelativePath(pathRaw);
  const sourceThreadId = container.dataset?.quoteSourceThreadId || "";
  const language = container.dataset?.quoteFileLang || "";
  const startEl = asElement(range.startContainer);
  const effectiveEnd = effectiveEndNode || resolveEffectiveEndNode(range).node;
  const endEl = asElement(effectiveEnd);

  // 源码预览（含虚拟滚动超长子行回溯，仅绝对行号输出 lineStart/lineEnd，大文件尾段不输出伪绝对行号）
  const sourceHost = startEl?.closest?.(".session-files-source") || container.querySelector?.(".session-files-source");
  if (sourceHost && sourceHost.contains(startEl)) {
    const startLine = findSourceLineNumber(range.startContainer);
    const endLine = findSourceLineNumber(effectiveEnd);
    const lineStart = startLine && endLine ? Math.min(startLine, endLine) : startLine || endLine || undefined;
    const lineEnd = startLine && endLine ? Math.max(startLine, endLine) : lineStart;
    return normalizeQuoteInput({
      kind: path ? "file" : "code",
      ...(path ? { path } : {}),
      ...(path && lineStart ? { lineStart, lineEnd } : {}),
      ...(language ? { language } : {}),
      ...(sourceThreadId ? { sourceThreadId } : {}),
      text: rawText,
    });
  }

  // 工作区表格预览（CSV / XLSX）——按起止归一化节点校验同表，不依赖易飙升到 body 的 range.commonAncestorContainer。
  const sheetTable = startEl?.closest?.(".session-files-spreadsheet");
  if (sheetTable && sheetTable === endEl?.closest?.(".session-files-spreadsheet")) {
    const startCell = startEl?.closest?.("td[data-row], th[data-row]");
    const endCell = endEl?.closest?.("td[data-row], th[data-row]");
    const sheetName = container.dataset?.quoteSheetName || "";
    let location = sheetName;
    if (startCell?.dataset?.row && startCell?.dataset?.column) {
      const a = `${startCell.dataset.column}${startCell.dataset.row}`;
      const b = endCell?.dataset?.row && endCell?.dataset?.column ? `${endCell.dataset.column}${endCell.dataset.row}` : a;
      const coord = a === b ? a : `${a}:${b}`;
      location = sheetName ? `${sheetName}!${coord}` : coord;
    }
    return normalizeQuoteInput({
      kind: path ? "doc" : "message",
      ...(path ? { path } : {}),
      ...(path && location ? { location } : {}),
      ...(sourceThreadId ? { sourceThreadId } : {}),
      text: rawText,
    });
  }

  // 富文档 / 提取文字态 PDF 分段（支持跨 section/页码选区，合并起止标题；默认光栅图态 PDF 无文本选区不会进入此处）
  const startDocSection = startEl?.closest?.(".session-files-document-section");
  const endDocSection = endEl?.closest?.(".session-files-document-section");
  if (startDocSection || endDocSection) {
    const readTitle = sec => sec?.dataset?.sectionTitle || sec?.querySelector?.("h2, h3, h4")?.textContent?.trim() || "";
    const firstTitle = readTitle(startDocSection);
    const lastTitle = readTitle(endDocSection);
    let sectionTitle = firstTitle || lastTitle;
    if (firstTitle && lastTitle && firstTitle !== lastTitle) {
      sectionTitle = `${firstTitle} – ${lastTitle}`;
    }
    return normalizeQuoteInput({
      kind: path ? "doc" : "message",
      ...(path ? { path } : {}),
      ...(path && sectionTitle ? { location: sectionTitle } : {}),
      ...(sourceThreadId ? { sourceThreadId } : {}),
      text: rawText,
    });
  }

  // Markdown 预览——同样按起止归一化节点校验，避免末段三击 commonAncestorContainer 升至 body 时返回 null。
  const mdPreview = startEl?.closest?.(".session-files-markdown");
  if (mdPreview && mdPreview === endEl?.closest?.(".session-files-markdown")) {
    return normalizeQuoteInput({
      kind: path ? "doc" : "message",
      ...(path ? { path } : {}),
      ...(path ? { location: "预览" } : {}),
      ...(sourceThreadId ? { sourceThreadId } : {}),
      text: rawText,
    });
  }

  return null;
}

function extractDiffQuote(range, diffContainer, rawText, effectiveEndNode = null) {
  const path = normalizeWorkspaceRelativePath(diffContainer.dataset?.quoteFilePath || "");
  const section = diffContainer.dataset?.quoteDiffSection || "";
  const repository = normalizeWorkspaceRelativePath(diffContainer.dataset?.quoteDiffRepo || "");
  const sourceThreadId = diffContainer.dataset?.quoteSourceThreadId || "";
  const rows = [...diffContainer.querySelectorAll(".session-tools-diff-line")];
  const trailingUntouchedRow = !range.collapsed && range.endOffset === 0 ? asElement(range.endContainer)?.closest?.(".session-tools-diff-line") : null;
  const effectiveEndRow = asElement(effectiveEndNode || resolveEffectiveEndNode(range).node)?.closest?.(".session-tools-diff-line") || null;
  const selectedRows = rows.filter(row => {
    if (trailingUntouchedRow && row === trailingUntouchedRow && row !== effectiveEndRow) return false;
    try {
      return range.intersectsNode(row);
    } catch {
      return false;
    }
  });
  let minNew = Infinity,
    maxNew = 0;
  let minOld = Infinity,
    maxOld = 0;
  for (const row of selectedRows) {
    const newLine = Number(row.dataset?.newLine);
    const oldLine = Number(row.dataset?.oldLine);
    if (Number.isInteger(newLine) && newLine >= 1) {
      minNew = Math.min(minNew, newLine);
      maxNew = Math.max(maxNew, newLine);
    }
    if (Number.isInteger(oldLine) && oldLine >= 1) {
      minOld = Math.min(minOld, oldLine);
      maxOld = Math.max(maxOld, oldLine);
    }
  }
  const lineStart = Number.isFinite(minNew) ? minNew : Number.isFinite(minOld) ? minOld : undefined;
  const lineEnd = Number.isFinite(minNew) ? maxNew : Number.isFinite(minOld) ? maxOld : undefined;

  return normalizeQuoteInput({
    kind: path ? "diff" : "code",
    ...(path ? { path } : {}),
    ...(path && lineStart ? { lineStart, lineEnd } : {}),
    ...(path && section ? { section } : {}),
    ...(path && repository ? { repository } : {}),
    ...(sourceThreadId ? { sourceThreadId } : {}),
    language: "diff",
    text: rawText,
  });
}

function codeBlockLanguage(codeEl) {
  if (!codeEl) return "";
  const blockLang = codeEl.closest?.(".code-block")?.dataset?.codeLang?.trim();
  if (blockLang) return blockLang;
  for (const cls of codeEl.classList || []) {
    if (cls.startsWith("language-")) return cls.slice("language-".length);
  }
  return "";
}

const MESSAGE_QUOTE_HOST_SELECTOR = [
  ".message",
  ".tool-item",
  ".turn-error-notice",
  ".activity-error-row",
  ".activity-error-details",
  ".reconnecting-status",
].join(", ");

function extractMessageQuote(range, rawText, effectiveEndNode = null) {
  const startEl = asElement(range.startContainer);
  const endEl = asElement(effectiveEndNode || resolveEffectiveEndNode(range).node);
  if (!startEl || !endEl) return null;

  const startMsg = startEl.closest(MESSAGE_QUOTE_HOST_SELECTOR);
  const endMsg = endEl.closest(MESSAGE_QUOTE_HOST_SELECTOR);
  // 跨多条消息气泡、错误项或工具项划词时阻断引用（保留复制），防止归属错乱。
  if (!startMsg || startMsg !== endMsg) return null;

  // 折叠标题行（summary）禁止引用，仅展开态正文（.tool-body / .markdown / .user-bubble / .activity-error-detail 等）允许引用。
  if (startEl.closest("summary") || endEl.closest("summary")) return null;
  if (startEl.closest('[data-no-quote="true"]') || endEl.closest('[data-no-quote="true"]')) return null;

  const ownerPane = conversationPaneFromNode(startMsg);
  const sourceThreadId = ownerPane?.threadId || "";
  const sourceMessageId = startMsg.dataset?.itemId || startMsg.dataset?.messageId || "";

  let role = "assistant";
  let kind = "message";
  let language = "";

  if (startMsg.classList.contains("user-message")) {
    if (!startEl.closest(".user-bubble") || !endEl.closest(".user-bubble")) return null;
    role = "user";
  } else if (startMsg.classList.contains("agent-message")) {
    if (!startEl.closest(".markdown") || !endEl.closest(".markdown")) return null;
    role = "assistant";
  } else if (startMsg.classList.contains("tool-item")) {
    if (!startMsg.open) return null;
    if (!startEl.closest(".tool-body, .tool-result, .tool-output, .markdown") || !endEl.closest(".tool-body, .tool-result, .tool-output, .markdown"))
      return null;
    if (startMsg.classList.contains("reasoning-item")) role = "thinking";
    else if (startMsg.classList.contains("failed")) role = "error";
    else role = "tool";
  } else if (startMsg.classList.contains("activity-error-details")) {
    if (!startMsg.open) return null;
    role = "error";
  } else if (
    startMsg.classList.contains("turn-error-notice") ||
    startMsg.classList.contains("activity-error-row") ||
    startMsg.classList.contains("reconnecting-status") ||
    startMsg.classList.contains("error") ||
    startMsg.classList.contains("turn-error")
  ) {
    role = "error";
  } else {
    return null;
  }

  const startCode = startEl.closest("pre > code");
  const endCode = endEl.closest("pre > code");
  if (startCode && startCode === endCode) {
    kind = "code";
    language = codeBlockLanguage(startCode);
  }

  return normalizeQuoteInput({
    kind,
    role,
    ...(language ? { language } : {}),
    ...(sourceMessageId ? { sourceMessageId } : {}),
    ...(sourceThreadId ? { sourceThreadId } : {}),
    text: rawText,
  });
}

/**
 * 从当前浏览器 Selection 提取标准可引用上下文；不满足条件（空白/禁选区/跨气泡/只读无目标编辑框）返回 null。
 */
export function extractSelectionQuote(selection = globalThis.window?.getSelection?.()) {
  if (!selection || selection.rangeCount === 0 || selection.isCollapsed) return null;
  const rawText = String(selection.toString() || "");
  if (!rawText.replace(/\u200b/g, "").trim()) return null;

  const range = selection.getRangeAt(0);
  const startEl = asElement(range.startContainer);
  const endInfo = resolveEffectiveEndNode(range);
  const effectiveEndNode = endInfo.node;
  const endEl = asElement(effectiveEndNode);
  if (endInfo.empty || !startEl || !endEl) return null;
  if (startEl.closest(FORBIDDEN_SELECTION_SELECTOR) || endEl.closest(FORBIDDEN_SELECTION_SELECTOR)) return null;

  // 普通跨行号/行首 endOffset===0 直接沿用浏览器布局感知的原生 selection.toString()，完整保留换行、制表符并自动跳过 user-select:none；
  // 仅当回溯确曾越过关闭态 <details> 残留文本（Chromium selection.toString() 会夹带折叠残留）时，才启用布局感知裁剪提取器剔除污染；
  // 若裁剪后无有效可见正文，直接阻断返回 null，绝不回退使用可能受折叠内容或忽略节点污染的 rawText。
  let effectiveText = rawText;
  if (endInfo.skippedClosedDetails) {
    let clippedText = "";
    try {
      clippedText = extractVisibleTextUpTo(range, effectiveEndNode);
    } catch {
      return null;
    }
    if (!clippedText.replace(/\u200b/g, "").trim()) return null;
    effectiveText = clippedText;
  }

  let quote = null;
  let sourceKind = "";

  const diffContainer = startEl.closest(".session-tools-diff");
  if (diffContainer && diffContainer === endEl.closest(".session-tools-diff")) {
    quote = extractDiffQuote(range, diffContainer, effectiveText, effectiveEndNode);
    sourceKind = "diff";
  } else {
    const fileDetail = startEl.closest(".session-files-content");
    if (fileDetail && fileDetail === endEl.closest(".session-files-content")) {
      quote = extractFileDetailQuote(range, fileDetail, effectiveText, effectiveEndNode);
      sourceKind = "file";
    } else {
      quote = extractMessageQuote(range, effectiveText, effectiveEndNode);
      sourceKind = "message";
    }
  }

  if (!quote) return null;
  const targetPane = resolveTargetWritablePane(startEl, { sourceThreadId: quote.sourceThreadId || "" });
  if (!targetPane) return null;

  // PC 右侧分屏标签页（.workspace-reader）内的嵌入式文件/变更容器复用 .session-tools-screen 类名，
  // 必须显式排除 .workspace-reader，避免平板/触屏宽屏分屏被误判为手机全屏遮罩页。
  const inMobileFullScreen = Boolean(startEl.closest(".session-tools-screen") && !startEl.closest(".workspace-reader"));
  return {
    quote,
    range,
    rawText: effectiveText,
    sourceKind,
    targetPane,
    inMobileFullScreen,
  };
}
