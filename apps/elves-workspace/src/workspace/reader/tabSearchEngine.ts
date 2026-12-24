import { type RefObject, useEffect, useState } from "react";
import type { PierreDiffLineKind, PierreUnifiedDiffView } from "../../engines/diff/pierreDiff";
import type { ShikiClassToken } from "../../engines/highlight";
import type { ReaderSpreadsheetSheet } from "./readerTypes";
import type { TabSearchDiffScope, TabSearchSheetScope } from "./tabSearchStore";

/*
 * 工作区标签页独立搜索引擎（方案 D1 · 无框融合）：
 * - 统一提供安全正则编译（支持 Aa 大小写、W 全字匹配、.* 正则及语法错误捕获）；
 * - 源码/大文本直接检索全量行索引（解决 @tanstack/react-virtual 虚拟滚动漏搜问题），并与 Shiki 语法高亮无损切分复合渲染；
 * - Git 变更直接检索 parsed patch 行表（支持 全部 / +新增 / −删除 范围过滤）并同步 @pierre/diffs 开放 Shadow DOM CSS.highlights；
 * - 多 Sheet 电子表格直接检索工作表单元格模型（支持 当前表 / 全部表 跨表定位）；
 * - Markdown 预览、富文档、压缩包目录与后台任务输出通过零 DOM 改写的 CSS.highlights / Range 扫描高亮并平滑居中滚动。
 */

export const TAB_SEARCH_MAX_MATCHES = 5000;
export const TAB_SEARCH_MAX_TICKS = 200;

const CSS_HIGHLIGHT_HIT_NAME = "elves-reader-find-hit";
const CSS_HIGHLIGHT_ACTIVE_NAME = "elves-reader-find-active";

export interface CompiledTabSearch {
  readonly regex: RegExp | null;
  readonly error: string | null;
}

export interface TabSearchTick {
  readonly index: number;
  /** 归一化纵向百分比 [0, 1] */
  readonly pct: number;
}

export interface LineSearchMatch {
  readonly index: number;
  readonly rowIndex: number;
  readonly start: number;
  readonly end: number;
  readonly pct: number;
}

export interface RowLocalSearchHit {
  readonly index: number;
  readonly start: number;
  readonly end: number;
}

export interface LineSearchResult {
  readonly total: number;
  readonly matches: ReadonlyArray<LineSearchMatch>;
  readonly matchesByRow: ReadonlyMap<number, ReadonlyArray<RowLocalSearchHit>>;
  readonly ticks: ReadonlyArray<TabSearchTick>;
}

export interface CodeSearchSegment {
  readonly text: string;
  readonly className?: string;
  readonly hitIndex: number | null;
  readonly isActive: boolean;
}

export interface PierreDiffSearchMatch {
  readonly index: number;
  readonly rowIndex: number;
  readonly unifiedLineIndex: number | null;
  readonly hunkIndex: number;
  readonly kind: PierreDiffLineKind;
  readonly oldLine: number | null;
  readonly newLine: number | null;
  readonly start: number;
  readonly end: number;
  readonly pct: number;
}

export interface PierreDiffSearchResult {
  readonly total: number;
  readonly matches: ReadonlyArray<PierreDiffSearchMatch>;
  readonly matchesByUnifiedIndex: ReadonlyMap<number, ReadonlyArray<RowLocalSearchHit>>;
  readonly matchesByHunkHeader: ReadonlyMap<number, ReadonlyArray<RowLocalSearchHit>>;
  readonly ticks: ReadonlyArray<TabSearchTick>;
}

export interface SpreadsheetSearchMatch {
  readonly index: number;
  readonly sheetIdx: number;
  readonly rowListIdx: number;
  readonly rowNumber: number;
  readonly colIdx: number;
  readonly start: number;
  readonly end: number;
  readonly pct: number;
}

export interface SpreadsheetSearchResult {
  readonly total: number;
  readonly matches: ReadonlyArray<SpreadsheetSearchMatch>;
  readonly hitsByCellKey: ReadonlyMap<string, ReadonlyArray<RowLocalSearchHit>>;
  readonly ticks: ReadonlyArray<TabSearchTick>;
}

export function escapeSearchRegexLiteral(raw: string): string {
  return raw.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function compileTabSearchRegex(input: {
  readonly query: string;
  readonly caseSensitive: boolean;
  readonly wholeWord: boolean;
  readonly regex: boolean;
}): CompiledTabSearch {
  if (!input.query) return { regex: null, error: null };
  try {
    let body = input.regex ? input.query : escapeSearchRegexLiteral(input.query);
    if (input.wholeWord) {
      body = `(?:(?<![0-9A-Za-z_])(?:${body})(?![0-9A-Za-z_]))`;
    }
    const flags = input.caseSensitive ? "g" : "gi";
    return { regex: new RegExp(body, flags), error: null };
  } catch {
    return { regex: null, error: "语法无效" };
  }
}

function downsampleTicks(items: ReadonlyArray<{ readonly index: number; readonly pct: number }>): ReadonlyArray<TabSearchTick> {
  if (items.length <= TAB_SEARCH_MAX_TICKS) return items;
  const step = items.length / TAB_SEARCH_MAX_TICKS;
  const out: TabSearchTick[] = [];
  for (let k = 0; k < TAB_SEARCH_MAX_TICKS; k += 1) {
    const item = items[Math.min(items.length - 1, Math.floor(k * step))];
    if (item) out.push({ index: item.index, pct: item.pct });
  }
  return out;
}

export function findMatchesInLineAccessor(
  lineCount: number,
  getLine: (index: number) => string,
  compiled: CompiledTabSearch,
  maxMatches = TAB_SEARCH_MAX_MATCHES,
): LineSearchResult {
  if (!compiled.regex || lineCount <= 0) {
    return { total: 0, matches: [], matchesByRow: new Map(), ticks: [] };
  }
  const re = compiled.regex;
  const matches: LineSearchMatch[] = [];
  const matchesByRow = new Map<number, RowLocalSearchHit[]>();
  const denom = Math.max(1, lineCount);

  for (let rowIndex = 0; rowIndex < lineCount && matches.length < maxMatches; rowIndex += 1) {
    const line = getLine(rowIndex) ?? "";
    if (!line) continue;
    re.lastIndex = 0;
    let m = re.exec(line);
    while (m !== null) {
      if (m[0].length === 0) {
        re.lastIndex += 1;
        m = re.exec(line);
        continue;
      }
      const index = matches.length;
      const start = m.index;
      const end = start + m[0].length;
      const pct = Math.max(0.01, Math.min(0.99, (rowIndex + 0.5) / denom));
      matches.push({ index, rowIndex, start, end, pct });
      let rowList = matchesByRow.get(rowIndex);
      if (!rowList) {
        rowList = [];
        matchesByRow.set(rowIndex, rowList);
      }
      rowList.push({ index, start, end });
      if (matches.length >= maxMatches) break;
      m = re.exec(line);
    }
  }

  return {
    total: matches.length,
    matches,
    matchesByRow,
    ticks: downsampleTicks(matches),
  };
}

/**
 * 将单行语法高亮 token 流与该行搜索命中区间 [start, end) 无损交叉切分，同时保留 Shiki 配色与搜索高亮。
 */
export function splitCodeTokensWithSearchHits(
  renderTokens: ReadonlyArray<ShikiClassToken> | null | undefined,
  lineText: string,
  rowHits: ReadonlyArray<RowLocalSearchHit> | undefined,
  activeIndex: number,
): ReadonlyArray<CodeSearchSegment> {
  const baseTokens: ReadonlyArray<{ readonly text: string; readonly className?: string }> =
    renderTokens && renderTokens.length > 0 ? renderTokens : [{ text: lineText || " " }];
  if (!rowHits || rowHits.length === 0 || !lineText) {
    return baseTokens.map(tok => ({ text: tok.text, className: tok.className, hitIndex: null, isActive: false }));
  }

  const segments: CodeSearchSegment[] = [];
  let offset = 0;
  let hitPtr = 0;

  for (const tok of baseTokens) {
    const tokStart = offset;
    const tokEnd = tokStart + tok.text.length;
    offset = tokEnd;
    if (tok.text.length === 0) continue;

    while (hitPtr < rowHits.length && (rowHits[hitPtr]?.end ?? 0) <= tokStart) {
      hitPtr += 1;
    }

    let cursor = tokStart;
    let localPtr = hitPtr;
    while (localPtr < rowHits.length && cursor < tokEnd) {
      const hit = rowHits[localPtr];
      if (!hit || hit.start >= tokEnd) break;
      if (hit.start > cursor) {
        segments.push({
          text: tok.text.slice(cursor - tokStart, hit.start - tokStart),
          className: tok.className,
          hitIndex: null,
          isActive: false,
        });
        cursor = hit.start;
      }
      const segEnd = Math.min(tokEnd, hit.end);
      if (segEnd > cursor) {
        segments.push({
          text: tok.text.slice(cursor - tokStart, segEnd - tokStart),
          className: tok.className,
          hitIndex: hit.index,
          isActive: hit.index === activeIndex,
        });
        cursor = segEnd;
      }
      if (hit.end <= tokEnd) localPtr += 1;
      else break;
    }

    if (cursor < tokEnd) {
      segments.push({
        text: tok.text.slice(cursor - tokStart),
        className: tok.className,
        hitIndex: null,
        isActive: false,
      });
    }
  }

  return segments;
}

export function findMatchesInPierreDiff(
  diffView: PierreUnifiedDiffView | null | undefined,
  diffScope: TabSearchDiffScope,
  compiled: CompiledTabSearch,
  maxMatches = TAB_SEARCH_MAX_MATCHES,
): PierreDiffSearchResult {
  if (!diffView || !compiled.regex || diffView.lines.length === 0) {
    return {
      total: 0,
      matches: [],
      matchesByUnifiedIndex: new Map(),
      matchesByHunkHeader: new Map(),
      ticks: [],
    };
  }

  const re = compiled.regex;
  const matches: PierreDiffSearchMatch[] = [];
  const matchesByUnifiedIndex = new Map<number, RowLocalSearchHit[]>();
  const matchesByHunkHeader = new Map<number, RowLocalSearchHit[]>();
  const denom = Math.max(1, diffView.lines.length);

  for (const record of diffView.lines) {
    if (matches.length >= maxMatches) break;
    const inScope = diffScope === "all" || (diffScope === "add" && record.kind === "add") || (diffScope === "del" && record.kind === "delete");
    if (!inScope || !record.codeText) continue;

    re.lastIndex = 0;
    let m = re.exec(record.codeText);
    while (m !== null) {
      if (m[0].length === 0) {
        re.lastIndex += 1;
        m = re.exec(record.codeText);
        continue;
      }
      const index = matches.length;
      const start = m.index;
      const end = start + m[0].length;
      const pct = Math.max(0.01, Math.min(0.99, (record.rowIndex + 0.5) / denom));
      matches.push({
        index,
        rowIndex: record.rowIndex,
        unifiedLineIndex: record.unifiedLineIndex,
        hunkIndex: record.hunkIndex,
        kind: record.kind,
        oldLine: record.oldLine,
        newLine: record.newLine,
        start,
        end,
        pct,
      });
      if (record.unifiedLineIndex !== null) {
        let rowHits = matchesByUnifiedIndex.get(record.unifiedLineIndex);
        if (!rowHits) {
          rowHits = [];
          matchesByUnifiedIndex.set(record.unifiedLineIndex, rowHits);
        }
        rowHits.push({ index, start, end });
      } else if (record.kind === "hunk") {
        let hunkHits = matchesByHunkHeader.get(record.hunkIndex);
        if (!hunkHits) {
          hunkHits = [];
          matchesByHunkHeader.set(record.hunkIndex, hunkHits);
        }
        hunkHits.push({ index, start, end });
      }
      if (matches.length >= maxMatches) break;
      m = re.exec(record.codeText);
    }
  }

  return {
    total: matches.length,
    matches,
    matchesByUnifiedIndex,
    matchesByHunkHeader,
    ticks: downsampleTicks(matches),
  };
}

export function buildSpreadsheetCellSearchKey(sheetIdx: number, rowNumber: number, colIdx: number): string {
  return `${sheetIdx}:${rowNumber}:${colIdx}`;
}

export function findMatchesInSpreadsheet(
  sheets: ReadonlyArray<ReaderSpreadsheetSheet>,
  activeSheetIdx: number,
  sheetScope: TabSearchSheetScope,
  compiled: CompiledTabSearch,
  maxMatches = TAB_SEARCH_MAX_MATCHES,
): SpreadsheetSearchResult {
  if (!compiled.regex || sheets.length === 0) {
    return { total: 0, matches: [], hitsByCellKey: new Map(), ticks: [] };
  }
  const re = compiled.regex;
  const targetSheets = sheetScope === "all" ? sheets.map((_, i) => i) : [Math.max(0, Math.min(sheets.length - 1, activeSheetIdx))];
  const matches: SpreadsheetSearchMatch[] = [];
  const hitsByCellKey = new Map<string, RowLocalSearchHit[]>();

  for (const sIdx of targetSheets) {
    const sheet = sheets[sIdx];
    if (!sheet) continue;
    const rowDenom = Math.max(1, sheet.rows.length);
    for (let rListIdx = 0; rListIdx < sheet.rows.length && matches.length < maxMatches; rListIdx += 1) {
      const row = sheet.rows[rListIdx];
      if (!row) continue;
      for (let colIdx = 0; colIdx < sheet.columnCount && matches.length < maxMatches; colIdx += 1) {
        const cellText = row.cells[colIdx] ?? "";
        if (!cellText) continue;
        re.lastIndex = 0;
        let m = re.exec(cellText);
        while (m !== null) {
          if (m[0].length === 0) {
            re.lastIndex += 1;
            m = re.exec(cellText);
            continue;
          }
          const index = matches.length;
          const start = m.index;
          const end = start + m[0].length;
          const pct = Math.max(0.01, Math.min(0.99, (rListIdx + 0.5) / rowDenom));
          matches.push({
            index,
            sheetIdx: sIdx,
            rowListIdx: rListIdx,
            rowNumber: row.number,
            colIdx,
            start,
            end,
            pct,
          });
          const cellKey = buildSpreadsheetCellSearchKey(sIdx, row.number, colIdx);
          let cellHits = hitsByCellKey.get(cellKey);
          if (!cellHits) {
            cellHits = [];
            hitsByCellKey.set(cellKey, cellHits);
          }
          cellHits.push({ index, start, end });
          if (matches.length >= maxMatches) break;
          m = re.exec(cellText);
        }
      }
    }
  }

  const activeSheetMatches = matches.filter(m => m.sheetIdx === activeSheetIdx);
  return {
    total: matches.length,
    matches,
    hitsByCellKey,
    ticks: downsampleTicks(activeSheetMatches),
  };
}

function supportsBrowserCssHighlights(): boolean {
  return (
    typeof globalThis.CSS !== "undefined" &&
    Boolean((globalThis.CSS as unknown as { highlights?: Map<string, unknown> }).highlights) &&
    typeof (globalThis as unknown as { Highlight?: unknown }).Highlight === "function"
  );
}

export function clearDocumentReaderSearchHighlights(): void {
  if (!supportsBrowserCssHighlights()) return;
  try {
    const registry = (globalThis.CSS as unknown as { highlights: { delete: (k: string) => void } }).highlights;
    registry.delete(CSS_HIGHLIGHT_HIT_NAME);
    registry.delete(CSS_HIGHLIGHT_ACTIVE_NAME);
  } catch {
    // 忽略旧环境兼容异常
  }
}

export function setDocumentReaderSearchHighlights(ranges: ReadonlyArray<Range>, activeIndex: number): void {
  if (!supportsBrowserCssHighlights()) return;
  try {
    const registry = (globalThis.CSS as unknown as { highlights: { set: (k: string, v: unknown) => void; delete: (k: string) => void } }).highlights;
    const HighlightCtor = (globalThis as unknown as { Highlight: new (...r: Range[]) => unknown }).Highlight;
    if (ranges.length === 0) {
      registry.delete(CSS_HIGHLIGHT_HIT_NAME);
      registry.delete(CSS_HIGHLIGHT_ACTIVE_NAME);
      return;
    }
    const clamped = Math.max(0, Math.min(ranges.length - 1, activeIndex));
    const others = ranges.filter((_, i) => i !== clamped);
    if (others.length > 0) {
      registry.set(CSS_HIGHLIGHT_HIT_NAME, new HighlightCtor(...others));
    } else {
      registry.delete(CSS_HIGHLIGHT_HIT_NAME);
    }
    const activeRange = ranges[clamped];
    if (activeRange) {
      registry.set(CSS_HIGHLIGHT_ACTIVE_NAME, new HighlightCtor(activeRange));
    } else {
      registry.delete(CSS_HIGHLIGHT_ACTIVE_NAME);
    }
  } catch {
    // 忽略跨根节点 Range 兼容异常
  }
}

export function buildRangesInsideElement(
  element: Node,
  hits: ReadonlyArray<RowLocalSearchHit>,
): ReadonlyArray<{ readonly index: number; readonly range: Range }> {
  if (typeof document === "undefined" || hits.length === 0) return [];
  const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
  const segments: Array<{ readonly node: Text; readonly start: number; readonly end: number }> = [];
  let offset = 0;
  let cur = walker.nextNode();
  while (cur) {
    const textNode = cur as Text;
    const len = textNode.nodeValue?.length ?? 0;
    if (len > 0) {
      segments.push({ node: textNode, start: offset, end: offset + len });
      offset += len;
    }
    cur = walker.nextNode();
  }
  if (segments.length === 0) return [];

  const results: Array<{ readonly index: number; readonly range: Range }> = [];
  for (const hit of hits) {
    let startNode: Text | null = null;
    let startOff = 0;
    let endNode: Text | null = null;
    let endOff = 0;
    for (const seg of segments) {
      if (!startNode && hit.start >= seg.start && hit.start < seg.end) {
        startNode = seg.node;
        startOff = hit.start - seg.start;
      }
      if (hit.end > seg.start && hit.end <= seg.end) {
        endNode = seg.node;
        endOff = hit.end - seg.start;
        break;
      }
    }
    if (startNode && endNode) {
      const range = document.createRange();
      range.setStart(startNode, startOff);
      range.setEnd(endNode, endOff);
      results.push({ index: hit.index, range });
    }
  }
  return results;
}

const SKIP_DOM_TAGS = new Set(["SCRIPT", "STYLE", "NOSCRIPT", "TEMPLATE"]);

function collectVisibleDomTextNodes(root: HTMLElement): Text[] {
  if (typeof document === "undefined") return [];
  const out: Text[] = [];
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  let node = walker.nextNode();
  while (node) {
    const textNode = node as Text;
    const text = textNode.nodeValue ?? "";
    const parent = textNode.parentElement;
    if (text && parent && !SKIP_DOM_TAGS.has(parent.tagName) && !parent.closest("[hidden], [inert], [data-no-find='true'], .elves-tab-search-d1")) {
      out.push(textNode);
    }
    node = walker.nextNode();
  }
  return out;
}

export function scrollDomRangeIntoScroller(range: Range, scroller: HTMLElement | null): void {
  if (!scroller || typeof range.getBoundingClientRect !== "function") return;
  const rect = range.getBoundingClientRect();
  if (rect.width === 0 && rect.height === 0) return;
  const sRect = scroller.getBoundingClientRect();
  const nextTop = scroller.scrollTop + (rect.top - sRect.top) - sRect.height * 0.36;
  const canScrollX = scroller.scrollWidth > scroller.clientWidth + 2;
  const nextLeft = canScrollX ? Math.max(0, scroller.scrollLeft + (rect.left - sRect.left) - sRect.width * 0.35) : scroller.scrollLeft;
  if (typeof scroller.scrollTo === "function") {
    scroller.scrollTo({ top: Math.max(0, nextTop), left: nextLeft, behavior: "smooth" });
  } else {
    scroller.scrollTop = Math.max(0, nextTop);
  }
}

/**
 * 零 DOM 改写容器文本检索 Hook（适用于 MarkdownView、富文档、压缩包目录树、目录预览与后台任务输出）。
 */
export function useDomContainerSearch(params: {
  readonly containerRef: RefObject<HTMLElement | null>;
  readonly scrollerRef?: RefObject<HTMLElement | null>;
  readonly active: boolean;
  readonly open: boolean;
  readonly compiled: CompiledTabSearch;
  readonly activeIndex: number;
  readonly revealSeq: number;
  readonly contentVersion?: string | number;
}): { readonly total: number; readonly ticks: ReadonlyArray<TabSearchTick> } {
  const { containerRef, scrollerRef, active, open, compiled, activeIndex, revealSeq, contentVersion } = params;
  const [snapshot, setSnapshot] = useState<{ readonly total: number; readonly ticks: ReadonlyArray<TabSearchTick> }>({ total: 0, ticks: [] });
  const [lastRevealedSeq, setLastRevealedSeq] = useState(revealSeq);

  useEffect(() => {
    const root = containerRef.current;
    if (!active || !open || !compiled.regex || !root) {
      if (active) clearDocumentReaderSearchHighlights();
      setSnapshot(prev => (prev.total === 0 && prev.ticks.length === 0 ? prev : { total: 0, ticks: [] }));
      return;
    }

    const scroller =
      scrollerRef?.current ??
      (root.scrollHeight > root.clientHeight + 1 ? root : (root.querySelector<HTMLElement>(".overflow-y-auto, .overflow-auto") ?? root));
    let rafId: number | null = null;

    const recompute = (shouldScroll: boolean) => {
      const textNodes = collectVisibleDomTextNodes(root);
      const ranges: Range[] = [];
      const re = compiled.regex;
      if (!re) return;

      for (let i = 0; i < textNodes.length && ranges.length < TAB_SEARCH_MAX_MATCHES; i += 1) {
        const node = textNodes[i];
        if (!node) continue;
        const val = node.nodeValue ?? "";
        re.lastIndex = 0;
        let m = re.exec(val);
        while (m !== null) {
          if (m[0].length === 0) {
            re.lastIndex += 1;
            m = re.exec(val);
            continue;
          }
          const range = document.createRange();
          range.setStart(node, m.index);
          range.setEnd(node, m.index + m[0].length);
          ranges.push(range);
          if (ranges.length >= TAB_SEARCH_MAX_MATCHES) break;
          m = re.exec(val);
        }
      }

      const clamped = ranges.length === 0 ? 0 : Math.max(0, Math.min(ranges.length - 1, activeIndex));
      setDocumentReaderSearchHighlights(ranges, clamped);

      const sRect = typeof scroller.getBoundingClientRect === "function" ? scroller.getBoundingClientRect() : { top: 0 };
      const totalHeight = Math.max(1, scroller.scrollHeight || scroller.clientHeight || 1);
      const rawTicks = downsampleTicks(
        ranges.map((r, idx) => {
          const rect = typeof r.getBoundingClientRect === "function" ? r.getBoundingClientRect() : { top: 0, height: 0 };
          const absTop = scroller.scrollTop + (rect.top - sRect.top) + rect.height * 0.5;
          return { index: idx, pct: Math.max(0.01, Math.min(0.99, absTop / totalHeight)) };
        }),
      );
      setSnapshot({ total: ranges.length, ticks: rawTicks });

      if (shouldScroll && ranges[clamped]) {
        scrollDomRangeIntoScroller(ranges[clamped], scroller);
      }
    };

    const shouldReveal = revealSeq !== lastRevealedSeq;
    if (shouldReveal) setLastRevealedSeq(revealSeq);
    recompute(shouldReveal);

    const observer =
      typeof MutationObserver === "function"
        ? new MutationObserver(() => {
            if (rafId !== null) cancelAnimationFrame(rafId);
            rafId = requestAnimationFrame(() => {
              rafId = null;
              recompute(false);
            });
          })
        : null;
    observer?.observe(root, { childList: true, subtree: true, characterData: true });

    return () => {
      if (rafId !== null) cancelAnimationFrame(rafId);
      observer?.disconnect();
      clearDocumentReaderSearchHighlights();
    };
  }, [active, activeIndex, compiled.regex, containerRef, contentVersion, lastRevealedSeq, open, revealSeq, scrollerRef]);

  return snapshot;
}
