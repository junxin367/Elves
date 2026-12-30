// NSH Algorithm ③: TablePrefix（顶层 GFM 管道表行级增量解析，建于 marked@18.1.1 + dompurify@3.4.17 之上）
// 1. 仅当尾部为无缩进、每行以显式 `|` 开头的标准管道表且后无其他块时启用；
// 2. 表头与分隔行只走一次 marked + DOMPurify；后续追加行通过极短 2 行表头桩分批交给同一 marked 渲染器解析并提取 <tr>，
//    已完成的 committedRows 按对象引用 === 严格复用，累计分词字符数从 O(R^2) 降至 O(R)；
// 3. 遇到懒惰行（不以 `|` 开头）、缩进、空行、Goal 哨兵、链接定义或表后新块时立即退回通用解析器，保证逐字节一致。

import type { RemoteImageAssetLike } from "./attachments";
import type { InlineQuoteSlotTable, MarkdownRenderOptions, MarkdownRendererInstance } from "./markdownRenderer";
import type { TablePrefixState, TableRowBlock } from "./types";

export interface TablePrefixCheckpoint {
  readonly startOffset: number;
  readonly colCount: number;
  readonly headerLine: string;
  readonly delimLine: string;
  readonly stubPrefix: string;
  readonly theadInnerHtml: string;
  readonly theadHtml: string;
  readonly committedEndOffset: number;
  readonly committedRows: readonly TableRowBlock[];
  readonly activeRow: TableRowBlock | null;
  readonly activeRowDeferredText?: string | null;
}

export interface TablePrefixAdvanceResult {
  readonly kind: "matched" | "fallback";
  readonly checkpoint?: TablePrefixCheckpoint;
  readonly state?: TablePrefixState;
  readonly lexedChars: number;
  readonly hasTrailingBlankLineAfterClose?: boolean;
  readonly nextNonBlankOffset?: number;
}

const THEAD_RE = /<thead>([\s\S]*?)<\/thead>\n?/u;
const TBODY_RE = /<tbody>([\s\S]*?)<\/tbody>/u;
const TR_RE = /<tr>([\s\S]*?)<\/tr>\n?/gu;

function extractTheadParts(tableHtml: string): { theadHtml: string; theadInnerHtml: string } | null {
  const match = THEAD_RE.exec(tableHtml);
  if (!match) return null;
  return {
    theadHtml: match[0],
    theadInnerHtml: match[1] ?? "",
  };
}

function extractBodyRowParts(tableHtml: string): Array<{ trHtml: string; trInnerHtml: string }> | null {
  const tbodyMatch = TBODY_RE.exec(tableHtml);
  if (!tbodyMatch) return [];
  const tbodyInner = tbodyMatch[1] ?? "";
  const rows: Array<{ trHtml: string; trInnerHtml: string }> = [];
  TR_RE.lastIndex = 0;
  for (let match: RegExpExecArray | null; (match = TR_RE.exec(tbodyInner)); ) {
    rows.push({
      trHtml: match[0],
      trInnerHtml: match[1] ?? "",
    });
  }
  return rows;
}

/**
 * 严格判定一行是否可作为无缩进显式管道表的表体行（拒绝空行、缩进、懒惰行、Goal 哨兵与引文私用符）。
 */
function isStrictPipeTableBodyLine(line: string): boolean {
  if (!line || line[0] !== "|") return false;
  if (line.includes("<!") || line.includes("\uE200")) return false;
  return true;
}

/**
 * 尝试在 boundaryOffset 处初始化顶层严格 GFM 管道表检查点：
 * - 表头行与分隔行均必须无缩进且以 `|` 开头；UI-043 允许接受末尾无 `\n` 的合成预补全分隔行以实现首字直出 TableBlockView 零换壳，
 *   调用方须仅在原始文本已包含真实分隔行 `\n` 时持久锁存检查点；
 * - 交给 marked 完整校验一次（确保表头列数、对齐与全部扩展 100% 一致）。
 */
export function tryCreateTablePrefixCheckpoint(
  sourceText: string,
  boundaryOffset: number,
  renderer: MarkdownRendererInstance,
  remoteImages: readonly RemoteImageAssetLike[],
  renderOptions: MarkdownRenderOptions,
  inlineQuoteSlots: InlineQuoteSlotTable | null,
): { checkpoint: TablePrefixCheckpoint | null; lexedChars: number } {
  let pos = boundaryOffset;
  if (pos < sourceText.length && sourceText.charCodeAt(pos) === 0xfeff) {
    return { checkpoint: null, lexedChars: 0 };
  }

  while (pos < sourceText.length) {
    const nl = sourceText.indexOf("\n", pos);
    const lineEnd = nl >= 0 ? nl : sourceText.length;
    const line = sourceText.slice(pos, lineEnd);
    if (line.includes("\t")) return { checkpoint: null, lexedChars: 0 };
    if (line.trim() === "" && nl >= 0) {
      pos = nl + 1;
      continue;
    }
    break;
  }

  const firstNl = sourceText.indexOf("\n", pos);
  if (firstNl < 0) return { checkpoint: null, lexedChars: 0 };
  const headerLine = sourceText.slice(pos, firstNl);
  if (!headerLine.startsWith("|") || headerLine.includes("<!") || headerLine.includes("\uE200")) {
    return { checkpoint: null, lexedChars: 0 };
  }

  const delimStart = firstNl + 1;
  if (delimStart >= sourceText.length) return { checkpoint: null, lexedChars: 0 };
  const secondNl = sourceText.indexOf("\n", delimStart);
  const delimLine = secondNl >= 0 ? sourceText.slice(delimStart, secondNl) : sourceText.slice(delimStart);
  if (!delimLine.startsWith("|") || !delimLine.includes("-") || delimLine.includes("<!") || delimLine.includes("\uE200")) {
    return { checkpoint: null, lexedChars: 0 };
  }

  const headerAndDelim = `${headerLine}\n${delimLine}\n`;
  const tokens = renderer.lexTokens(headerAndDelim, renderOptions, inlineQuoteSlots);
  const lexedChars = headerAndDelim.length;

  const nonSpaceTokens = tokens.filter(t => t.type !== "space");
  if (nonSpaceTokens.length !== 1 || nonSpaceTokens[0]?.type !== "table") {
    return { checkpoint: null, lexedChars };
  }
  if (tokens.links && Object.keys(tokens.links).length > 0) {
    return { checkpoint: null, lexedChars };
  }

  const tableToken = nonSpaceTokens[0] as unknown as { align?: readonly unknown[]; header?: readonly unknown[] };
  const colCount = Array.isArray(tableToken.header) ? tableToken.header.length : 0;
  if (colCount <= 0) return { checkpoint: null, lexedChars };

  const headerHtml = renderer.renderTokenListRawHtml([nonSpaceTokens[0]!], {}, remoteImages, renderOptions, inlineQuoteSlots);
  const thead = extractTheadParts(headerHtml);
  if (!thead) return { checkpoint: null, lexedChars };

  const stubHeaderCells = Array.from({ length: colCount }, () => "h").join(" | ");
  const stubPrefix = `| ${stubHeaderCells} |\n${delimLine}\n`;

  const checkpoint: TablePrefixCheckpoint = Object.freeze({
    startOffset: pos,
    colCount,
    headerLine,
    delimLine,
    stubPrefix,
    theadInnerHtml: thead.theadInnerHtml,
    theadHtml: thead.theadHtml,
    committedEndOffset: secondNl >= 0 ? secondNl + 1 : sourceText.length,
    committedRows: Object.freeze([]),
    activeRow: null,
    activeRowDeferredText: null,
  });

  return { checkpoint, lexedChars };
}

function parseRowsViaMarked(
  rowLines: readonly string[],
  startRowIndex: number,
  startOffset: number,
  checkpoint: TablePrefixCheckpoint,
  renderer: MarkdownRendererInstance,
  remoteImages: readonly RemoteImageAssetLike[],
  renderOptions: MarkdownRenderOptions,
  inlineQuoteSlots: InlineQuoteSlotTable | null,
): { rows: TableRowBlock[] | null; lexedChars: number } {
  if (rowLines.length === 0) return { rows: [], lexedChars: 0 };
  const snippet = `${checkpoint.stubPrefix}${rowLines.join("\n")}\n`;
  const tokens = renderer.lexTokens(snippet, renderOptions, inlineQuoteSlots);
  const lexedChars = snippet.length;
  const nonSpace = tokens.filter(t => t.type !== "space");
  if (nonSpace.length !== 1 || nonSpace[0]?.type !== "table") {
    return { rows: null, lexedChars };
  }
  if (tokens.links && Object.keys(tokens.links).length > 0) {
    return { rows: null, lexedChars };
  }
  const tableToken = nonSpace[0] as unknown as { rows?: readonly unknown[] };
  if (!Array.isArray(tableToken.rows) || tableToken.rows.length !== rowLines.length) {
    return { rows: null, lexedChars };
  }

  const html = renderer.renderTokenListRawHtml([nonSpace[0]!], {}, remoteImages, renderOptions, inlineQuoteSlots);
  const parts = extractBodyRowParts(html);
  if (!parts || parts.length !== rowLines.length) {
    return { rows: null, lexedChars };
  }

  const built: TableRowBlock[] = new Array(rowLines.length);
  for (let i = 0; i < rowLines.length; i++) {
    const part = parts[i]!;
    built[i] = Object.freeze({
      id: `row:${startOffset}:${startRowIndex + i}`,
      raw: rowLines[i]!,
      trHtml: part.trHtml,
      trInnerHtml: part.trInnerHtml,
    });
  }
  return { rows: built, lexedChars };
}

export function buildTableRawHtml(
  theadHtml: string,
  committedRows: readonly TableRowBlock[],
  activeRow: TableRowBlock | null,
  compactBlockNewlines = false,
): string {
  const nl = compactBlockNewlines ? "" : "\n";
  const hasBody = committedRows.length > 0 || activeRow !== null;
  if (!hasBody) {
    return `<div class="table-scroll"><table>${nl}${theadHtml}</table>${nl}</div>${nl}`;
  }
  let bodyHtml = "";
  for (let i = 0; i < committedRows.length; i++) {
    bodyHtml += committedRows[i]!.trHtml;
  }
  if (activeRow) {
    bodyHtml += activeRow.trHtml;
  }
  return `<div class="table-scroll"><table>${nl}${theadHtml}<tbody>${bodyHtml}</tbody></table>${nl}</div>${nl}`;
}

/**
 * 增量推进严格顶层 GFM 管道表：
 * - 仅扫描 sourceText.slice(checkpoint.committedEndOffset)；
 * - 所有已收到 \n 的完整管道行分批交由 marked 增量解析并追加到 committedRows（既有行 === 严格复用）；
 * - 末尾未收换行的管道行作为 activeRow 单行解析；
 * - 遇到空行、懒惰行或表后新块时：若后面紧跟空行 + 新块则上层可直接冻结表格并推进 boundary，否则回退通用解析。
 */
export function advanceTablePrefixCheckpoint(
  sourceText: string,
  checkpoint: TablePrefixCheckpoint,
  renderer: MarkdownRendererInstance,
  remoteImages: readonly RemoteImageAssetLike[],
  renderOptions: MarkdownRenderOptions,
  inlineQuoteSlots: InlineQuoteSlotTable | null,
  streaming: boolean,
  activeRowDeferredText: string | null = null,
): TablePrefixAdvanceResult {
  let pos = checkpoint.committedEndOffset;
  let committedEndOffset = pos;
  const newCompleteLines: string[] = [];
  let activeLine: string | null = null;
  let sawBlankAfterTable = false;
  let nextNonBlankOffset: number | undefined;
  let hitInvalidRow = false;

  while (pos < sourceText.length) {
    const nl = sourceText.indexOf("\n", pos);
    const hasNewline = nl >= 0;
    const lineEnd = hasNewline ? nl : sourceText.length;
    const rawLine = sourceText.slice(pos, lineEnd);

    if (rawLine.trim() === "") {
      // 表格遇空行结束：检查空行之后是否有新块
      if (!hasNewline) {
        // 末尾纯空格无换行：回退通用解析器保守核对
        hitInvalidRow = true;
        break;
      }
      sawBlankAfterTable = true;
      let scan = nl + 1;
      while (scan < sourceText.length) {
        const nextNl = sourceText.indexOf("\n", scan);
        const nextEnd = nextNl >= 0 ? nextNl : sourceText.length;
        const nextLine = sourceText.slice(scan, nextEnd);
        if (nextLine.trim() === "") {
          if (nextNl >= 0) {
            scan = nextNl + 1;
            continue;
          }
          scan = sourceText.length;
          break;
        }
        nextNonBlankOffset = scan;
        break;
      }
      if (nextNonBlankOffset === undefined) {
        // 表格后仅有尾随空行，尚未出现新块：先结算已有完整行，待新块出现再切分
        committedEndOffset = pos;
      }
      break;
    }

    if (!isStrictPipeTableBodyLine(rawLine)) {
      hitInvalidRow = true;
      break;
    }

    if (hasNewline) {
      newCompleteLines.push(rawLine);
      pos = nl + 1;
      committedEndOffset = pos;
    } else if (streaming) {
      activeLine = rawLine;
      break;
    } else {
      newCompleteLines.push(rawLine);
      committedEndOffset = sourceText.length;
      break;
    }
  }

  if (hitInvalidRow) {
    return { kind: "fallback", lexedChars: 0 };
  }

  let lexedChars = 0;
  let nextCommittedRows = checkpoint.committedRows;
  if (newCompleteLines.length > 0) {
    const committedRenderOptions = renderOptions.deferredTailCodespanText != null ? { ...renderOptions, deferredTailCodespanText: null } : renderOptions;
    const parsedNew = parseRowsViaMarked(
      newCompleteLines,
      checkpoint.committedRows.length,
      checkpoint.startOffset,
      checkpoint,
      renderer,
      remoteImages,
      committedRenderOptions,
      inlineQuoteSlots,
    );
    lexedChars += parsedNew.lexedChars;
    if (!parsedNew.rows) {
      return { kind: "fallback", lexedChars };
    }
    nextCommittedRows = Object.freeze([...checkpoint.committedRows, ...parsedNew.rows]);
  }

  let nextActiveRow: TableRowBlock | null = null;
  let nextActiveDeferredText: string | null = null;
  if (activeLine !== null) {
    const activeId = `row:${checkpoint.startOffset}:${nextCommittedRows.length}`;
    nextActiveDeferredText = activeRowDeferredText;
    if (
      checkpoint.activeRow &&
      checkpoint.activeRow.raw === activeLine &&
      checkpoint.activeRow.id === activeId &&
      (checkpoint.activeRowDeferredText ?? null) === activeRowDeferredText
    ) {
      nextActiveRow = checkpoint.activeRow;
    } else {
      const activeRenderOptions =
        activeRowDeferredText != null || renderOptions.deferredTailCodespanText != null
          ? { ...renderOptions, deferredTailCodespanText: activeRowDeferredText }
          : renderOptions;
      const parsedActive = parseRowsViaMarked(
        [activeLine],
        nextCommittedRows.length,
        checkpoint.startOffset,
        checkpoint,
        renderer,
        remoteImages,
        activeRenderOptions,
        inlineQuoteSlots,
      );
      lexedChars += parsedActive.lexedChars;
      if (!parsedActive.rows || parsedActive.rows.length !== 1) {
        return { kind: "fallback", lexedChars };
      }
      nextActiveRow = parsedActive.rows[0]!;
    }
  }

  const nextCheckpoint: TablePrefixCheckpoint = Object.freeze({
    ...checkpoint,
    committedEndOffset,
    committedRows: nextCommittedRows,
    activeRow: nextActiveRow,
    activeRowDeferredText: nextActiveDeferredText,
  });

  const endOffset = sawBlankAfterTable ? committedEndOffset : sourceText.length;
  const state: TablePrefixState = Object.freeze({
    startOffset: checkpoint.startOffset,
    endOffset,
    colCount: checkpoint.colCount,
    headerLine: checkpoint.headerLine,
    delimLine: checkpoint.delimLine,
    theadInnerHtml: checkpoint.theadInnerHtml,
    theadHtml: checkpoint.theadHtml,
    committedRows: nextCommittedRows,
    activeRow: nextActiveRow,
    raw: sourceText.slice(checkpoint.startOffset, endOffset),
  });

  if (sawBlankAfterTable && nextNonBlankOffset !== undefined) {
    return {
      kind: "fallback",
      checkpoint: nextCheckpoint,
      state,
      lexedChars,
      hasTrailingBlankLineAfterClose: true,
      nextNonBlankOffset,
    };
  }

  return {
    kind: "matched",
    checkpoint: nextCheckpoint,
    state,
    lexedChars,
  };
}
