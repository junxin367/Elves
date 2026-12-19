import type { CSSProperties } from "react";
import type { ReaderSpreadsheetMerge, ReaderSpreadsheetRow, ReaderSpreadsheetStyle } from "./readerTypes";

/*
 * 电子表格纯列宽 / 行高 / 单元格样式与合并布局计算（零 React 渲染依赖）。
 * 按职责由 RichFilePreviewers.tsx 拆出并由其 re-export，保持原导出与行为不变（LP-0332）。
 */

export const SHEET_PAGE_SIZE = 100;
const HEX_COLOR_RE = /^#[0-9a-f]{6}$/i;

export function spreadsheetColumnLabel(index: number): string {
  let label = "";
  for (let value = index + 1; value > 0; value = Math.floor((value - 1) / 26)) {
    label = String.fromCharCode(65 + ((value - 1) % 26)) + label;
  }
  return label;
}

export function resolveSafeCellStyle(style: ReaderSpreadsheetStyle | undefined, wrap: boolean): CSSProperties {
  if (!style) return { whiteSpace: wrap ? "pre-wrap" : "pre" };
  const result: CSSProperties = {
    // 按 6072e9be6 恢复（LP-0332）：旧位置 assets/harness/session-files.js:532，单元格换行统一由 wrap 开关控制。
    whiteSpace: wrap ? "pre-wrap" : "pre",
    fontWeight: style.bold ? 700 : 400,
    fontStyle: style.italic ? "italic" : "normal",
    textAlign: style.horizontal ?? "left",
    verticalAlign: style.vertical ?? "top",
  };
  if (style.color && HEX_COLOR_RE.test(style.color)) result.color = style.color;
  if (style.background && HEX_COLOR_RE.test(style.background)) result.backgroundColor = style.background;
  if (typeof style.fontSize === "number" && Number.isFinite(style.fontSize) && style.fontSize >= 6 && style.fontSize <= 72) {
    // 对齐 6072e9be6 session-files.js:367,374：以 9pt 为基准跟随 --file-reading-font-size（6~32px）等比缩放
    result.fontSize = `calc(var(--file-reading-font-size, 13px) * ${Number((style.fontSize / 9).toFixed(4))})`;
  }
  const decorations = [style.underline && "underline", style.strike && "line-through"].filter(Boolean);
  if (decorations.length > 0) result.textDecoration = decorations.join(" ");
  return result;
}

// 按 6072e9be6 恢复（LP-0332）：旧位置 assets/harness/session-files.js:309-368
export function spreadsheetTextMeasurer(): (text: string, style?: ReaderSpreadsheetStyle) => number {
  const context = typeof document !== "undefined" ? document.createElement("canvas").getContext?.("2d") : null;
  const family =
    typeof getComputedStyle === "function" && typeof document !== "undefined" ? getComputedStyle(document.documentElement).fontFamily : "sans-serif";
  return (text, style) => {
    const size = style?.fontSize ? (style.fontSize * 4) / 3 : 12;
    if (context) {
      context.font = `${style?.italic ? "italic " : ""}${style?.bold ? "700" : "400"} ${size}px ${family}`;
      return Math.max(0, ...text.split(/\r\n?|\n/u).map(line => context.measureText(line).width));
    }
    // 无 Canvas 的环境保留有界估算；正常网页使用真实字体测量，不按文件的宽列猜紧凑宽度。
    return Math.max(
      0,
      ...text.split(/\r\n?|\n/u).map(line => Array.from(line).reduce((sum, character) => sum + (/[^\x00-\xff]/u.test(character) ? size : size * 0.65), 0)),
    );
  };
}

export function compactSpreadsheetWidths(
  rows: ReadonlyArray<ReaderSpreadsheetRow>,
  columnCount: number,
  styles: ReadonlyArray<ReaderSpreadsheetStyle> = [],
  merges: ReadonlyArray<ReaderSpreadsheetMerge> = [],
  measure: (text: string, style?: ReaderSpreadsheetStyle) => number = spreadsheetTextMeasurer(),
): string[] {
  const widths = Array<number>(columnCount).fill(0);
  const covered = new Set<string>();
  const merged: ReaderSpreadsheetMerge[] = [];
  const sourceRows = new Map(rows.map(row => [row.number, row]));
  for (const merge of merges) {
    for (let row = merge.startRow; row <= merge.endRow; row += 1) {
      for (let column = merge.startColumn; column <= merge.endColumn; column += 1) {
        if (row !== merge.startRow || column !== merge.startColumn || merge.endColumn > merge.startColumn) {
          covered.add(`${row}:${column}`);
        }
      }
    }
    if (merge.endColumn > merge.startColumn) merged.push(merge);
  }
  // 按整张已读取工作表计算，翻页不改变列宽；合并标题约束整体跨度，不能单独撑宽第一列。（LP-0332 按 6072e9be6 恢复）
  const cache = new Map<string, number>();
  const textWidth = (row: ReaderSpreadsheetRow | undefined, column: number): number => {
    const text = row?.cells[column] || "";
    const id = row?.styleIds?.[column];
    const key = `${id ?? ""}:${text}`;
    if (!cache.has(key)) cache.set(key, Math.ceil(measure(text, id !== undefined ? styles[id] : undefined)));
    return cache.get(key) ?? 0;
  };
  for (const row of rows) {
    for (let column = 0; column < row.cells.length; column += 1) {
      if (!covered.has(`${row.number}:${column}`)) widths[column] = Math.max(widths[column] ?? 0, textWidth(row, column));
    }
  }
  for (const merge of merged) {
    const count = merge.endColumn - merge.startColumn + 1;
    const available = widths.slice(merge.startColumn, merge.endColumn + 1).reduce((sum, width) => sum + Math.max(48, Math.min(480, width + 10)), 0);
    const needed = Math.min(count * 480, textWidth(sourceRows.get(merge.startRow), merge.startColumn) + 10);
    let remaining = needed - available;
    let expandable = Array.from({ length: count }, (_, index) => merge.startColumn + index).filter(column => (widths[column] ?? 0) + 10 < 480);
    while (remaining > 0.01 && expandable.length > 0) {
      const share = remaining / expandable.length;
      for (const column of expandable) {
        const before = Math.max(48, (widths[column] ?? 0) + 10);
        const extra = Math.min(480 - before, share);
        widths[column] = before + extra - 10;
        remaining -= extra;
      }
      expandable = expandable.filter(column => (widths[column] ?? 0) + 10 < 479.99);
    }
  }
  // 最小 48px、最大 480px；10px 包含左右各 4px、1px 边框及 1px 测量余量。
  // 文本宽度以 12px 为测量基数，CSS 按阅读字号（默认 13px）同比缩放后再封顶；内容再长也不会突破最大列宽。
  return widths.map(width => `clamp(48px,calc(${Math.ceil(width) / 12} * var(--file-reading-font-size,13px) + 10px),480px)`);
}

export function resolveOriginalCellHeightStyle(layout: "compact" | "original", wrap: boolean, height: number): CSSProperties | undefined {
  if (layout !== "original") return undefined;
  // 原始布局使用文件行高；主动开启自动换行时，以原行高为下限增高，避免宽列封顶后正文被裁掉。（LP-0332 按 6072e9be6 恢复）
  const value = `${Math.max(0, height - 1)}px`;
  return wrap ? { minHeight: value } : { height: value };
}

export interface SpreadsheetMergeAnchor {
  readonly rows: number;
  readonly cols: number;
  readonly text: string;
  readonly height: number;
  readonly styleId?: number;
}

export function buildSpreadsheetMergeState(
  rows: ReadonlyArray<ReaderSpreadsheetRow>,
  visibleRows: ReadonlyArray<ReaderSpreadsheetRow>,
  merges: ReadonlyArray<ReaderSpreadsheetMerge>,
  defaultRowHeight: number,
): { readonly covered: ReadonlySet<string>; readonly anchors: ReadonlyMap<string, SpreadsheetMergeAnchor> } {
  const covered = new Set<string>();
  const anchors = new Map<string, SpreadsheetMergeAnchor>();
  const byNumber = new Map(rows.map(row => [row.number, row]));
  for (const merge of merges) {
    const included = visibleRows.filter(row => row.number >= merge.startRow && row.number <= merge.endRow);
    if (included.length === 0) continue;
    const firstRowNum = included[0]?.number ?? merge.startRow;
    const anchorKey = `${firstRowNum}:${merge.startColumn}`;
    const originRow = byNumber.get(merge.startRow);
    anchors.set(anchorKey, {
      rows: included.length,
      cols: merge.endColumn - merge.startColumn + 1,
      text: originRow?.cells[merge.startColumn] ?? "",
      height: included.reduce((sum, row) => sum + (row.height ?? defaultRowHeight), 0),
      styleId: originRow?.styleIds?.[merge.startColumn],
    });
    for (const row of included) {
      for (let col = merge.startColumn; col <= merge.endColumn; col += 1) {
        const cellKey = `${row.number}:${col}`;
        if (cellKey !== anchorKey) covered.add(cellKey);
      }
    }
  }
  return { covered, anchors };
}

export function originalSpreadsheetWidths(columnCount: number, columnWidths?: ReadonlyArray<number>): number[] {
  return Array.from({ length: columnCount }, (_, index) => Math.min(480, columnWidths?.[index] || 120));
}

export function buildSpreadsheetTableWidth(compactWidths: ReadonlyArray<string> | null, originalWidths: ReadonlyArray<number>): string {
  return `calc(${compactWidths ? compactWidths.join(" + ") : `${originalWidths.reduce((sum, width) => sum + width, 0)}px`} + var(--sheet-row-number-width,44px))`;
}
