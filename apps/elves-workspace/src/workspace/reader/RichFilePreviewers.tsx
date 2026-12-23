import { Badge, Button, FileIcon, Icon, StateBlock, StateStage, cn } from "@elves/ui";
import { type CSSProperties, type ReactNode, type RefObject, useEffect, useMemo, useRef, useState } from "react";
import { formatByteSize } from "../../../../../assets/harness/format.js";
import { type ArchiveTreeNode, buildArchiveTree, formatCompressionRatio, isSafeImageSourceUrl } from "./readerModels";
import type { ReaderFileContent, ReaderFileFormatRequest, ReaderSpreadsheetRow, ReaderSpreadsheetSheet } from "./readerTypes";
import {
  SHEET_PAGE_SIZE,
  buildSpreadsheetMergeState,
  buildSpreadsheetTableWidth,
  compactSpreadsheetWidths,
  originalSpreadsheetWidths,
  resolveOriginalCellHeightStyle,
  resolveSafeCellStyle,
  spreadsheetColumnLabel,
} from "./spreadsheetLayout";
import { type RowLocalSearchHit, type SpreadsheetSearchResult, buildSpreadsheetCellSearchKey } from "./tabSearchEngine";

/*
 * 结构化文档 / 多 Sheet 表格 / 压缩包树预览器，并统一 re-export 媒体、图片与大文件分窗预览器。
 */

export {
  IMAGE_PREVIEW_LOAD_DELAY_MS,
  ImageDiffPreviewer,
  type ImageDiffPreviewerProps,
  ImageFilePreviewer,
  type ImageFilePreviewerProps,
  MEDIA_LOAD_TIMEOUT_MS,
  MediaFilePreviewer,
  type MediaFilePreviewerProps,
  SharedImageLightbox,
  type SharedImageLightboxProps,
  SharedVideoLightbox,
  type SharedVideoLightboxProps,
  UnavailableFileCard,
  type UnavailableFileCardProps,
  VIDEO_PREVIEW_LOADING_DELAY_MS,
  closeActiveMediaPreviews,
} from "./MediaAndImagePreviewers";
export { compactSpreadsheetWidths } from "./spreadsheetLayout";

/* ---------- 1. 富文档 / PDF 预览 ---------- */

export interface RichDocumentHeaderState {
  readonly formatLabel: string;
  readonly displayPageCount: number;
  readonly computedWordCount: number;
  readonly truncated: boolean;
  readonly pageIdx: number;
  readonly useServerPaging: boolean;
  readonly pdfTextMode: boolean;
  readonly pdfTextAvailable: boolean;
}

export function computeRichDocumentHeaderState(fileData: ReaderFileContent, localSectionPage: number, hasRequestFormat: boolean): RichDocumentHeaderState {
  const doc = fileData.document;
  const sections = doc?.sections ?? [];
  const totalPages = doc?.totalPages ?? (sections.length > 0 ? sections.length : 1);
  const currentPage = Math.max(0, Math.min(Math.max(0, totalPages - 1), doc?.page ?? 0));
  let computedWordCount = 0;
  if (typeof doc?.wordCount === "number" && Number.isFinite(doc.wordCount)) {
    computedWordCount = doc.wordCount;
  } else {
    for (const section of sections) {
      for (const block of section.blocks) {
        if (block.kind === "table") {
          for (const row of block.rows) {
            for (const cell of row) computedWordCount += cell.trim().length;
          }
        } else {
          computedWordCount += block.text.trim().length;
        }
      }
    }
  }
  const useServerPaging = Boolean(hasRequestFormat && (doc?.totalPages ?? 0) > 1);
  const pageIdx = useServerPaging ? currentPage : Math.min(localSectionPage, Math.max(0, sections.length - 1));
  const displayPageCount = useServerPaging ? totalPages : doc?.format === "pdf" && sections.length > 1 ? sections.length : totalPages;
  return {
    formatLabel: (doc?.format || "文档").toUpperCase(),
    displayPageCount,
    computedWordCount,
    truncated: doc?.truncated === true,
    pageIdx,
    useServerPaging,
    pdfTextMode: doc?.pdfTextMode === true,
    pdfTextAvailable: Boolean(doc?.pdfTextAvailable || fileData.pdfTextAvailable),
  };
}

export function RichDocumentHeaderMeta({ state }: { readonly state: RichDocumentHeaderState }) {
  return (
    <>
      <Badge variant="neutral" size="sm">
        {state.formatLabel}
      </Badge>
      {state.displayPageCount > 0 ? <span className="text-fg-secondary tabular-nums">共 {state.displayPageCount} 页</span> : null}
      {state.computedWordCount > 0 ? <span className="text-muted tabular-nums">约 {state.computedWordCount.toLocaleString()} 字</span> : null}
      {state.truncated ? (
        <Badge variant="warning" size="sm">
          仅展示限额内正文
        </Badge>
      ) : null}
    </>
  );
}

export function RichDocumentHeaderActions({
  state,
  onGoPage,
  onRequestFormat,
  buttonHeightClass = "h-7 min-h-7",
}: {
  readonly state: RichDocumentHeaderState;
  readonly onGoPage: (nextPage: number) => void;
  readonly onRequestFormat?: (request: ReaderFileFormatRequest) => void;
  readonly buttonHeightClass?: string;
}) {
  return (
    <>
      {state.displayPageCount > 1 ? (
        <>
          <Button
            variant="secondary"
            size="sm"
            compact
            disabled={state.pageIdx <= 0}
            onClick={() => onGoPage(state.pageIdx - 1)}
            className={cn(buttonHeightClass, "min-w-0 px-2")}
          >
            上一页
          </Button>
          <span className="font-mono text-[length:var(--menu-description-font-size,11px)] text-fg-secondary tabular-nums">
            {state.pageIdx + 1} / {state.displayPageCount}
          </span>
          <Button
            variant="secondary"
            size="sm"
            compact
            disabled={state.pageIdx + 1 >= state.displayPageCount}
            onClick={() => onGoPage(state.pageIdx + 1)}
            className={cn(buttonHeightClass, "min-w-0 px-2")}
          >
            下一页
          </Button>
        </>
      ) : null}
      {state.pdfTextMode && onRequestFormat ? (
        <Button
          variant="secondary"
          size="sm"
          compact
          onClick={() => onRequestFormat({ page: 0, representation: "default" })}
          className={cn(buttonHeightClass, "min-w-0 px-2")}
        >
          查看原页
        </Button>
      ) : state.pdfTextAvailable && onRequestFormat ? (
        <Button
          variant="secondary"
          size="sm"
          compact
          onClick={() => onRequestFormat({ representation: "text" })}
          className={cn(buttonHeightClass, "min-w-0 px-2")}
        >
          提取文字
        </Button>
      ) : null}
    </>
  );
}

export interface RichDocumentPreviewerProps {
  readonly filePath: string;
  readonly fileData: ReaderFileContent;
  readonly onRequestFormat?: (request: ReaderFileFormatRequest) => void;
  /** 隐藏独立头部栏（由 FileDetailView 合并至第 2 层容量信息行） */
  readonly hideHeader?: boolean;
  /** 非服务端分页模式下的受控当前页索引（与外层合并操作栏保持同步） */
  readonly localPage?: number;
  readonly onLocalPageChange?: (page: number) => void;
}

function DocumentTableBlock({ rows }: { readonly rows: ReadonlyArray<ReadonlyArray<string>> }) {
  const [page, setPage] = useState(0);
  const maxCols = Math.max(0, ...rows.map(row => row.length));
  const pageCount = Math.max(1, Math.ceil(rows.length / SHEET_PAGE_SIZE));
  const safePage = Math.max(0, Math.min(pageCount - 1, page));

  // 按 6072e9be6 恢复（LP-0761）：旧位置 assets/harness/session-files.js:413-416，空表格展示「此表格为空」。
  if (rows.length === 0 || maxCols === 0) {
    return <p className="session-files-empty m-0 py-2 text-[length:var(--control-font-size-sm,12px)] text-muted">此表格为空</p>;
  }

  const start = safePage * SHEET_PAGE_SIZE;
  const visibleRows = rows.slice(start, start + SHEET_PAGE_SIZE);

  return (
    <div className="session-files-table-group flex flex-col gap-1.5">
      {/* 用户要求行数与文件大小同一行；文档的小表不再另占一行，长表翻页控件仍可用。（LP-0761 按 6072e9be6 恢复） */}
      {pageCount > 1 ? (
        <div className="session-files-table-pagination flex items-center justify-between gap-2 text-[length:var(--menu-description-font-size,11px)] text-muted tabular-nums">
          <span>
            {start + 1}–{start + visibleRows.length} / {rows.length} 行
          </span>
          <div className="flex items-center gap-1">
            <Button
              variant="secondary"
              size="sm"
              compact
              disabled={safePage <= 0}
              onClick={() => setPage(p => Math.max(0, p - 1))}
              className="h-6 min-h-6 min-w-0 px-2"
            >
              上一页
            </Button>
            <Button
              variant="secondary"
              size="sm"
              compact
              disabled={safePage + 1 >= pageCount}
              onClick={() => setPage(p => Math.min(pageCount - 1, p + 1))}
              className="h-6 min-h-6 min-w-0 px-2"
            >
              下一页
            </Button>
          </div>
        </div>
      ) : null}
      <div className="overflow-x-auto rounded-[6px] border border-line">
        <table className="w-full border-collapse text-left text-[1em]">
          <tbody>
            {visibleRows.map((row, rIdx) => (
              <tr key={start + rIdx} className="border-b border-line/70 last:border-b-0">
                {Array.from({ length: maxCols }, (_, cIdx) => (
                  <td key={cIdx} className="border-r border-line/60 px-2.5 py-1.5 align-top text-fg last:border-r-0">
                    {row[cIdx] ?? ""}
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}

export function RichDocumentPreviewer({ filePath, fileData, onRequestFormat, hideHeader = false, localPage, onLocalPageChange }: RichDocumentPreviewerProps) {
  const doc = fileData.document;
  const sections = doc?.sections ?? [];
  const [uncontrolledLocalPage, setUncontrolledLocalPage] = useState(0);
  const localSectionPage = typeof localPage === "number" ? localPage : uncontrolledLocalPage;
  const setLocalSectionPage = onLocalPageChange ?? setUncontrolledLocalPage;
  const safePageImage = doc?.pageImageUrl && isSafeImageSourceUrl(doc.pageImageUrl) ? doc.pageImageUrl.trim() : null;

  const headerState = useMemo(
    () => computeRichDocumentHeaderState(fileData, localSectionPage, Boolean(onRequestFormat)),
    [fileData, localSectionPage, onRequestFormat],
  );
  const { pageIdx, displayPageCount, useServerPaging } = headerState;
  const visibleSections = useServerPaging ? sections : sections.length > 1 && doc?.format === "pdf" ? sections.slice(pageIdx, pageIdx + 1) : sections;

  const goPage = (nextPage: number) => {
    const clamped = Math.max(0, Math.min(displayPageCount - 1, nextPage));
    if (useServerPaging) {
      onRequestFormat?.({ page: clamped });
    } else {
      setLocalSectionPage(clamped);
    }
  };

  return (
    <div className="flex min-h-0 flex-1 flex-col" data-reader-preview="document">
      {!hideHeader ? (
        <div
          data-reader-sub-toolbar="document"
          className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-line bg-side/60 px-3 py-1.5 text-[length:var(--control-font-size-sm,12px)] text-fg-secondary"
        >
          <div className="flex items-center gap-2">
            <RichDocumentHeaderMeta state={headerState} />
          </div>
          <div className="flex shrink-0 items-center gap-1.5">
            <RichDocumentHeaderActions state={headerState} onGoPage={goPage} onRequestFormat={onRequestFormat} buttonHeightClass="h-6 min-h-6" />
          </div>
        </div>
      ) : null}

      <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain p-4">
        {safePageImage ? (
          <div className="flex flex-col items-center gap-3">
            <img src={safePageImage} alt={`${filePath} 第 ${pageIdx + 1} 页`} className="max-w-full rounded-[6px] border border-line bg-white shadow-sm" />
          </div>
        ) : visibleSections.length === 0 ? (
          <StateStage className="px-4">
            <StateBlock kind="empty" title="此文档没有可读取的正文" description="文档可能为空白页、纯扫描图片或受密码保护。" />
          </StateStage>
        ) : (
          <div className="mx-auto flex max-w-[780px] flex-col gap-5 text-[length:var(--file-reading-font-size,13px)]">
            {visibleSections.map((section, sIdx) => (
              <section key={`${section.title ?? "sec"}-${sIdx}`} className="flex flex-col gap-2.5">
                {section.title ? <h2 className="m-0 border-b border-line pb-1 text-[1.25em] font-semibold text-fg">{section.title}</h2> : null}
                {section.blocks.map((block, bIdx) => {
                  if (block.kind === "heading") {
                    return (
                      <h3 key={bIdx} className="m-0 pt-1 text-[1.15em] font-semibold text-fg">
                        {block.text}
                      </h3>
                    );
                  }
                  if (block.kind === "table") {
                    return <DocumentTableBlock key={bIdx} rows={block.rows} />;
                  }
                  return (
                    <p key={bIdx} className="m-0 whitespace-pre-wrap text-[1em] leading-[1.65] text-fg">
                      {block.text}
                    </p>
                  );
                })}
              </section>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}

/* ---------- 2. 多 Sheet 电子表格预览（CSV / XLSX） ---------- */

export interface SpreadsheetPreviewerProps {
  readonly fileData: ReaderFileContent;
  readonly wrapLines?: boolean;
  /** 表格布局模式（默认 compact 紧凑布局，支持切换 original 原始列宽固定网格） */
  readonly layout?: "compact" | "original";
  readonly onRequestFormat?: (request: ReaderFileFormatRequest) => void;
  /** D1 标签页内搜索扩展属性（支持 当前表 / 全部表 跨工作表与跨分页定位高亮） */
  readonly searchOpen?: boolean;
  readonly searchResult?: SpreadsheetSearchResult | null;
  readonly searchActiveIndex?: number;
  readonly searchRevealSeq?: number;
  readonly controlledSheetIdx?: number;
  readonly onActiveSheetIdxChange?: (sheetIdx: number) => void;
}

// 按 v0.1.3 基线还原（UIP-0340 手机连带，baseline-src/assets/harness/style.css:3588-3596）：
// 手机窄屏（<=760px）与粗指针设备（pointer:coarse）列标高 26px、字号 11px、行高 16px、内边距 2px 3px；
// 行号栏最小宽 35px、居中、左右内边距 3px 且横向滚动保持左冻结（交叉角 z-20 > 表头 z-10 > 行号 z-[2]）；桌面端样式不变。
const SPREADSHEET_TABLE_MOBILE_VARS =
  "[--sheet-row-number-width:calc(var(--sheet-row-number-digits,2)*1ch_+_20px)] max-[760px]:[--sheet-index-font-size:11px] max-[760px]:[--sheet-row-number-width:max(35px,calc(var(--sheet-row-number-digits,3)*0.65*var(--sheet-index-font-size)_+_7px))] [@media(pointer:coarse)]:[--sheet-index-font-size:11px] [@media(pointer:coarse)]:[--sheet-row-number-width:max(35px,calc(var(--sheet-row-number-digits,3)*0.65*var(--sheet-index-font-size)_+_7px))]";

const SPREADSHEET_HEAD_MOBILE_CELL =
  "max-[760px]:h-[26px] max-[760px]:px-[3px] max-[760px]:py-[2px] max-[760px]:text-[length:var(--sheet-index-font-size)] max-[760px]:leading-[16px] max-[760px]:whitespace-nowrap max-[760px]:align-middle [@media(pointer:coarse)]:h-[26px] [@media(pointer:coarse)]:px-[3px] [@media(pointer:coarse)]:py-[2px] [@media(pointer:coarse)]:text-[length:var(--sheet-index-font-size)] [@media(pointer:coarse)]:leading-[16px] [@media(pointer:coarse)]:whitespace-nowrap [@media(pointer:coarse)]:align-middle";

const SPREADSHEET_CORNER_MOBILE_CELL =
  "max-[760px]:sticky max-[760px]:left-0 max-[760px]:z-20 max-[760px]:bg-side max-[760px]:w-[var(--sheet-row-number-width)] max-[760px]:min-w-[var(--sheet-row-number-width)] [@media(pointer:coarse)]:sticky [@media(pointer:coarse)]:left-0 [@media(pointer:coarse)]:z-20 [@media(pointer:coarse)]:bg-side [@media(pointer:coarse)]:w-[var(--sheet-row-number-width)] [@media(pointer:coarse)]:min-w-[var(--sheet-row-number-width)]";

const SPREADSHEET_ROW_NUMBER_MOBILE_CELL =
  "max-[760px]:sticky max-[760px]:left-0 max-[760px]:z-[2] max-[760px]:bg-side max-[760px]:w-[var(--sheet-row-number-width)] max-[760px]:min-w-[var(--sheet-row-number-width)] max-[760px]:px-[3px] max-[760px]:py-0 max-[760px]:text-center max-[760px]:text-[length:var(--sheet-index-font-size)] max-[760px]:leading-[16px] max-[760px]:whitespace-nowrap max-[760px]:align-middle [@media(pointer:coarse)]:sticky [@media(pointer:coarse)]:left-0 [@media(pointer:coarse)]:z-[2] [@media(pointer:coarse)]:bg-side [@media(pointer:coarse)]:w-[var(--sheet-row-number-width)] [@media(pointer:coarse)]:min-w-[var(--sheet-row-number-width)] [@media(pointer:coarse)]:px-[3px] [@media(pointer:coarse)]:py-0 [@media(pointer:coarse)]:text-center [@media(pointer:coarse)]:text-[length:var(--sheet-index-font-size)] [@media(pointer:coarse)]:leading-[16px] [@media(pointer:coarse)]:whitespace-nowrap [@media(pointer:coarse)]:align-middle";

function renderSpreadsheetCellWithHits(text: string, cellHits: ReadonlyArray<RowLocalSearchHit> | undefined, activeHitIndex: number): ReactNode {
  if (!cellHits || cellHits.length === 0 || !text) return text;
  const nodes: ReactNode[] = [];
  let cursor = 0;
  for (let i = 0; i < cellHits.length; i += 1) {
    const hit = cellHits[i];
    if (!hit) continue;
    if (hit.start > cursor) {
      nodes.push(text.slice(cursor, hit.start));
    }
    if (hit.end > hit.start) {
      const isActive = hit.index === activeHitIndex;
      nodes.push(
        <mark key={`hit-${hit.index}-${i}`} className={cn("elves-find-hit", isActive && "is-active")}>
          {text.slice(hit.start, hit.end)}
        </mark>,
      );
      cursor = hit.end;
    }
  }
  if (cursor < text.length) {
    nodes.push(text.slice(cursor));
  }
  return <span>{nodes}</span>;
}

function SpreadsheetGrid({
  sheet,
  sheetIdx,
  page,
  wrap,
  layout,
  scrollerRef,
  searchOpen = false,
  searchResult = null,
  activeHitIndex = 0,
}: {
  readonly sheet: ReaderSpreadsheetSheet;
  readonly sheetIdx: number;
  readonly page: number;
  readonly wrap: boolean;
  readonly layout: "compact" | "original";
  readonly scrollerRef?: RefObject<HTMLDivElement | null>;
  readonly searchOpen?: boolean;
  readonly searchResult?: SpreadsheetSearchResult | null;
  readonly activeHitIndex?: number;
}) {
  const start = page * SHEET_PAGE_SIZE;
  const visibleRows = sheet.rows.slice(start, start + SHEET_PAGE_SIZE);
  const styles = sheet.styles ?? [];
  const merges = sheet.merges ?? [];
  const defaultRowHeight = sheet.defaultRowHeight ?? 20;
  const rowHeight = (row: ReaderSpreadsheetRow): number => row.height ?? defaultRowHeight;

  // 用户要求手机行号栏紧凑：实际宽度交给 CSS；总宽与行号 col 共用变量，旋转后不挤压数据列。
  // 按整张工作表最大行号的位数预留空间，长行号完整显示，翻页时宽度不跳变。
  const maxRowNumber = sheet.rows.reduce((acc, row) => Math.max(acc, row.number), sheet.rows.length || 1);
  const rowNumberDigits = String(Math.max(1, maxRowNumber)).length;

  const { covered, anchors } = useMemo(
    () => buildSpreadsheetMergeState(sheet.rows, visibleRows, merges, defaultRowHeight),
    [defaultRowHeight, merges, sheet.rows, visibleRows],
  );

  // 用户要求合并单元格与稳定首列：按原文件列宽固定网格，合并标题不参与单列自动撑宽。（LP-0332 按 6072e9be6 恢复）
  const compactWidths = useMemo(
    () => (layout === "compact" ? compactSpreadsheetWidths(sheet.rows, sheet.columnCount, styles, merges) : null),
    [layout, merges, sheet.columnCount, sheet.rows, styles],
  );
  const originalWidths = useMemo(() => originalSpreadsheetWidths(sheet.columnCount, sheet.columnWidths), [sheet.columnCount, sheet.columnWidths]);
  const tableWidth = buildSpreadsheetTableWidth(compactWidths, originalWidths);

  // 按 6072e9be6 恢复（LP-0761）：旧位置 assets/harness/session-files.js:413-416，空表统一提示「此表格为空」。
  if (sheet.rows.length === 0 || sheet.columnCount === 0) {
    return (
      <StateStage className="px-4">
        {/* 用户要求（2026-12-21）：去除与标题近义重复的「此工作表为空」描述，统一仅展示「此表格为空」。 */}
        <StateBlock kind="empty" title="此表格为空" />
      </StateStage>
    );
  }

  const gridStyle: CSSProperties = {
    ["--sheet-row-number-digits" as string]: String(rowNumberDigits),
  };

  return (
    <div
      ref={scrollerRef}
      role="region"
      tabIndex={0}
      aria-label={`${sheet.name} 表格内容，可横向滚动`}
      style={gridStyle}
      className="min-h-0 flex-1 overflow-auto overscroll-contain"
    >
      <table
        data-layout={layout}
        data-wrap={String(wrap)}
        style={{ tableLayout: "fixed", width: tableWidth }}
        className={cn("border-collapse text-left font-mono text-[length:var(--file-reading-font-size,13px)] text-fg", SPREADSHEET_TABLE_MOBILE_VARS)}
      >
        <colgroup>
          <col className="w-[var(--sheet-row-number-width)]" style={{ width: "var(--sheet-row-number-width,44px)" }} />
          {originalWidths.map((w, idx) => (
            <col key={idx} style={{ width: compactWidths?.[idx] || `${w}px` }} />
          ))}
        </colgroup>
        <thead className="sticky top-0 z-10 bg-side">
          <tr className="border-b border-line">
            <th
              scope="col"
              className={cn(
                "border-r border-line px-2 py-1.5 text-center font-medium text-muted select-none",
                SPREADSHEET_HEAD_MOBILE_CELL,
                SPREADSHEET_CORNER_MOBILE_CELL,
              )}
            >
              #
            </th>
            {Array.from({ length: sheet.columnCount }, (_, colIdx) => (
              <th
                key={colIdx}
                scope="col"
                className={cn("border-r border-line px-2 py-1.5 font-semibold text-fg-secondary last:border-r-0", SPREADSHEET_HEAD_MOBILE_CELL)}
              >
                {spreadsheetColumnLabel(colIdx)}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {visibleRows.map(row => {
            const h = rowHeight(row);
            return (
              <tr key={row.number} style={layout === "original" ? { height: `${h}px` } : undefined} className="border-b border-line/70 hover:bg-hover/50">
                <th
                  scope="row"
                  className={cn(
                    "border-r border-line bg-side/60 px-2 py-1 text-right font-normal text-muted tabular-nums select-none",
                    SPREADSHEET_ROW_NUMBER_MOBILE_CELL,
                  )}
                >
                  <div className="session-files-row-number-label" style={resolveOriginalCellHeightStyle(layout, wrap, h)}>
                    {row.number}
                  </div>
                </th>
                {Array.from({ length: sheet.columnCount }, (_, colIdx) => {
                  const cellKey = `${row.number}:${colIdx}`;
                  if (covered.has(cellKey)) return null;
                  const merge = anchors.get(cellKey);
                  const text = merge ? merge.text : (row.cells[colIdx] ?? "");
                  const styleId = merge ? merge.styleId : row.styleIds?.[colIdx];
                  const cellStyle = styleId !== undefined ? styles[styleId] : undefined;
                  const vertical = cellStyle?.vertical;
                  const contentStyle: CSSProperties = {
                    ...resolveOriginalCellHeightStyle(layout, wrap, merge ? merge.height : h),
                    justifyContent: vertical === "middle" ? "center" : vertical === "bottom" ? "flex-end" : "flex-start",
                  };
                  const cellHits = searchOpen ? searchResult?.hitsByCellKey.get(buildSpreadsheetCellSearchKey(sheetIdx, row.number, colIdx)) : undefined;
                  const hasActiveHit = Boolean(cellHits?.some(hit => hit.index === activeHitIndex));
                  return (
                    <td
                      key={colIdx}
                      rowSpan={merge?.rows}
                      colSpan={merge?.cols}
                      data-row={row.number}
                      data-col-idx={colIdx}
                      data-column={spreadsheetColumnLabel(colIdx)}
                      data-search-hit-cell={cellHits && cellHits.length > 0 ? "true" : undefined}
                      data-search-active-cell={hasActiveHit ? "true" : undefined}
                      style={resolveSafeCellStyle(cellStyle, wrap)}
                      className={cn(
                        "border-r border-line/60 px-2 py-1 align-top max-w-[480px] last:border-r-0",
                        hasActiveHit && "bg-[color-mix(in_srgb,var(--elves-find-active-bg)_22%,transparent)]",
                      )}
                    >
                      <div className="session-files-cell-content flex flex-col" style={contentStyle}>
                        {renderSpreadsheetCellWithHits(text, cellHits, activeHitIndex)}
                      </div>
                    </td>
                  );
                })}
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

export function SpreadsheetPreviewer({
  fileData,
  wrapLines = false,
  layout = "compact",
  onRequestFormat,
  searchOpen = false,
  searchResult = null,
  searchActiveIndex = 0,
  searchRevealSeq = 0,
  controlledSheetIdx,
  onActiveSheetIdxChange,
}: SpreadsheetPreviewerProps) {
  const spreadsheet = fileData.spreadsheet;
  const sheets = spreadsheet?.sheets ?? [];
  const [uncontrolledSheetIdx, setUncontrolledSheetIdx] = useState(() => spreadsheet?.activeSheetIndex ?? 0);
  const activeSheetIdx = typeof controlledSheetIdx === "number" ? controlledSheetIdx : uncontrolledSheetIdx;
  const updateActiveSheetIdx = (nextIdx: number) => {
    setUncontrolledSheetIdx(nextIdx);
    onActiveSheetIdxChange?.(nextIdx);
  };
  // 按工作表索引分别记住当前页码，切回原工作表时保留原页码
  const [pageBySheet, setPageBySheet] = useState<Readonly<Record<number, number>>>({});
  const gridScrollerRef = useRef<HTMLDivElement | null>(null);
  const lastRevealSeqRef = useRef(searchRevealSeq);

  useEffect(() => {
    const clamped = Math.max(0, Math.min(Math.max(0, sheets.length - 1), spreadsheet?.activeSheetIndex ?? activeSheetIdx));
    setUncontrolledSheetIdx(clamped);
    if (typeof spreadsheet?.activeSheetIndex === "number") {
      onActiveSheetIdxChange?.(clamped);
    }
  }, [sheets.length, spreadsheet?.activeSheetIndex]);

  const clampedHitIndex = searchResult && searchResult.matches.length > 0 ? Math.max(0, Math.min(searchResult.matches.length - 1, searchActiveIndex)) : 0;

  useEffect(() => {
    if (!searchOpen || !searchResult || searchResult.matches.length === 0) {
      lastRevealSeqRef.current = searchRevealSeq;
      return;
    }
    if (lastRevealSeqRef.current === searchRevealSeq) return;
    lastRevealSeqRef.current = searchRevealSeq;
    const target = searchResult.matches[clampedHitIndex];
    if (!target || target.sheetIdx < 0 || target.sheetIdx >= sheets.length) return;
    const targetPage = Math.max(0, Math.floor(target.rowListIdx / SHEET_PAGE_SIZE));
    if (target.sheetIdx !== activeSheetIdx) {
      updateActiveSheetIdx(target.sheetIdx);
    }
    setPageBySheet(prev => (prev[target.sheetIdx] === targetPage ? prev : { ...prev, [target.sheetIdx]: targetPage }));
    const revealCell = () => {
      const scroller = gridScrollerRef.current;
      const cell = scroller?.querySelector<HTMLElement>("td[data-search-active-cell='true']");
      if (!scroller || !cell || typeof cell.getBoundingClientRect !== "function") return;
      const sRect = scroller.getBoundingClientRect();
      const cRect = cell.getBoundingClientRect();
      const nextTop = Math.max(0, scroller.scrollTop + (cRect.top - sRect.top) - sRect.height * 0.36);
      const nextLeft = Math.max(0, scroller.scrollLeft + (cRect.left - sRect.left) - sRect.width * 0.3);
      if (typeof scroller.scrollTo === "function") {
        scroller.scrollTo({ top: nextTop, left: nextLeft, behavior: "smooth" });
      } else {
        scroller.scrollTop = nextTop;
        scroller.scrollLeft = nextLeft;
      }
    };
    if (typeof requestAnimationFrame === "function") {
      requestAnimationFrame(() => requestAnimationFrame(revealCell));
    } else {
      revealCell();
    }
  }, [activeSheetIdx, clampedHitIndex, searchOpen, searchResult, searchRevealSeq, sheets.length]);

  if (sheets.length === 0) {
    return (
      <StateStage className="px-4">
        <StateBlock kind="empty" title="此文件没有可读取的工作表" />
      </StateStage>
    );
  }

  const safeSheetIdx = Math.max(0, Math.min(activeSheetIdx, sheets.length - 1));
  const currentSheet = sheets[safeSheetIdx] as ReaderSpreadsheetSheet;
  const pageCount = Math.max(1, Math.ceil(currentSheet.rows.length / SHEET_PAGE_SIZE));
  const safePage = Math.max(0, Math.min(pageCount - 1, pageBySheet[safeSheetIdx] ?? 0));
  const setCurrentSheetPage = (updater: (prev: number) => number) => {
    setPageBySheet(prev => {
      const curr = prev[safeSheetIdx] ?? 0;
      const next = Math.max(0, Math.min(pageCount - 1, updater(curr)));
      return { ...prev, [safeSheetIdx]: next };
    });
  };
  const rangeStart = currentSheet.rows.length === 0 ? 0 : safePage * SHEET_PAGE_SIZE + 1;
  const rangeEnd = Math.min(currentSheet.rows.length, (safePage + 1) * SHEET_PAGE_SIZE);

  return (
    <div
      className="flex min-h-0 flex-1 flex-col"
      data-reader-preview="spreadsheet"
      data-layout={layout}
      data-wrap={wrapLines ? "true" : "false"}
      data-quote-sheet-name={currentSheet.name}
    >
      <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-line bg-side/60 px-3 py-1.5">
        <div role="tablist" aria-label="工作表切换" className="flex min-w-0 flex-1 items-center gap-1 overflow-x-auto">
          {sheets.map((sheet, idx) => {
            const active = idx === safeSheetIdx;
            return (
              <button
                key={`${sheet.name}-${idx}`}
                type="button"
                role="tab"
                aria-selected={active}
                onClick={() => {
                  updateActiveSheetIdx(idx);
                  const savedPage = pageBySheet[idx] ?? 0;
                  onRequestFormat?.({ sheet: idx, page: savedPage });
                }}
                className={cn(
                  "elves-focus-ring shrink-0 rounded-[6px] border px-2 py-1 text-[length:var(--control-font-size-sm,12px)] leading-none cursor-pointer transition-colors duration-150",
                  active ? "border-accent-solid bg-bg font-semibold text-fg" : "border-transparent bg-transparent text-muted hover:bg-hover hover:text-fg",
                )}
              >
                {sheet.name || `工作表 ${idx + 1}`}
              </button>
            );
          })}
        </div>

        {/* 用户要求（UIP-0340 定稿更新）：保留新版工作表栏位置与右侧行列范围及长表翻页控件，去掉与第 2 层信息栏重复的文件容量文本，确保容量文本仅在第 2 层出现 1 次。 */}
        <div className="flex shrink-0 items-center gap-1.5 text-[length:var(--menu-description-font-size,11px)] text-muted tabular-nums">
          <span>
            {currentSheet.rows.length === 0 || currentSheet.columnCount === 0
              ? `0 / 0 行 · ${currentSheet.columnCount} 列`
              : `${rangeStart}–${rangeEnd} / ${currentSheet.rows.length} 行 · ${currentSheet.columnCount} 列`}
          </span>
          {currentSheet.truncated ? (
            <Badge variant="warning" size="sm">
              限额内
            </Badge>
          ) : null}
          {pageCount > 1 ? (
            <>
              <Button
                variant="secondary"
                size="sm"
                compact
                disabled={safePage <= 0}
                onClick={() => setCurrentSheetPage(p => p - 1)}
                className="h-6 min-h-6 min-w-0 px-2"
              >
                上一页
              </Button>
              <Button
                variant="secondary"
                size="sm"
                compact
                disabled={safePage + 1 >= pageCount}
                onClick={() => setCurrentSheetPage(p => p + 1)}
                className="h-6 min-h-6 min-w-0 px-2"
              >
                下一页
              </Button>
            </>
          ) : null}
          {/* 用户要求（UIP-0340 同步更新）：表格去除「按文本查看」按钮功能，保留多 Sheet 切换、行列统计与长表翻页控件（文件容量统一由 FileDetailView 第 2 层展示，不在本栏重复）。 */}
        </div>
      </div>

      <div role="tabpanel" aria-label={currentSheet.name || "工作表"} className="session-files-sheet-panel flex min-h-0 flex-1 flex-col">
        {/* 按 6072e9be6 恢复（LP-0761）：旧位置 assets/harness/session-files.js:587，截断工作表在正文区展示「此工作表仅显示限额内的内容」。 */}
        {currentSheet.truncated ? (
          <p
            role="status"
            className="session-files-empty m-0 shrink-0 border-b border-line bg-side/40 px-3 py-1.5 text-[length:var(--control-font-size-sm,12px)] text-warning-text"
          >
            此工作表仅显示限额内的内容
          </p>
        ) : null}
        <SpreadsheetGrid
          sheet={currentSheet}
          sheetIdx={safeSheetIdx}
          page={safePage}
          wrap={wrapLines}
          layout={layout}
          scrollerRef={gridScrollerRef}
          searchOpen={searchOpen}
          searchResult={searchResult}
          activeHitIndex={clampedHitIndex}
        />
      </div>
    </div>
  );
}

/* ---------- 3. 压缩包树预览（ZIP / TAR） ---------- */

function ArchiveTreeBranch({
  nodes,
  depth,
  collapsed,
  onToggle,
}: {
  nodes: ReadonlyArray<ArchiveTreeNode>;
  depth: number;
  collapsed: ReadonlySet<string>;
  onToggle: (dirPath: string) => void;
}) {
  return (
    <>
      {nodes.map(node => {
        const isCollapsed = collapsed.has(node.path);
        const padLeft = 12 + depth * 16;
        if (node.isDirectory) {
          return (
            <div key={node.path}>
              <button
                type="button"
                aria-expanded={!isCollapsed}
                onClick={() => onToggle(node.path)}
                style={{ paddingLeft: `${padLeft}px` }}
                className="elves-focus-ring flex h-8 w-full items-center justify-between gap-2 border-0 bg-transparent pr-3 text-left text-[length:var(--control-font-size-md,13px)] text-fg cursor-pointer hover:bg-hover"
              >
                <span className="flex min-w-0 flex-1 items-center gap-1.5">
                  <Icon name={isCollapsed ? "chevronRight" : "chevronDown"} size={14} className="text-muted" />
                  <FileIcon folder expanded={!isCollapsed} />
                  <span className="truncate font-medium">{node.name}</span>
                </span>
                <span className="shrink-0 font-mono text-[length:var(--menu-description-font-size,11px)] text-muted tabular-nums">
                  {formatByteSize(node.size)}
                </span>
              </button>
              {!isCollapsed && node.children.length > 0 ? (
                <ArchiveTreeBranch nodes={node.children} depth={depth + 1} collapsed={collapsed} onToggle={onToggle} />
              ) : null}
            </div>
          );
        }
        return (
          <div
            key={node.path}
            style={{ paddingLeft: `${padLeft + 18}px` }}
            className="flex h-8 items-center justify-between gap-2 pr-3 text-[length:var(--control-font-size-md,13px)] text-fg hover:bg-hover/60"
          >
            <span className="flex min-w-0 flex-1 items-center gap-1.5">
              <FileIcon path={node.path} />
              <span className="truncate" title={node.path}>
                {node.name}
              </span>
            </span>
            <span className="flex shrink-0 items-center gap-2 font-mono text-[length:var(--menu-description-font-size,11px)] text-muted tabular-nums">
              <span>{formatByteSize(node.size)}</span>
              {typeof node.compressedSize === "number" ? (
                <Badge variant="neutral" size="sm">
                  {formatCompressionRatio(node.size, node.compressedSize)}
                </Badge>
              ) : null}
            </span>
          </div>
        );
      })}
    </>
  );
}

export interface ArchiveHeaderState {
  readonly formatLabel: string;
  readonly count: number;
  readonly totalUncompressed: number;
  readonly totalCompressed?: number;
  readonly page: number;
  readonly pages: number;
}

export function computeArchiveHeaderState(fileData: ReaderFileContent): ArchiveHeaderState | null {
  const archive = fileData.archive;
  if (!archive || archive.count === 0) return null;
  const totalUncompressed = archive.totalUncompressedBytes ?? archive.items.reduce((sum, item) => sum + (item.directory ? 0 : item.size), 0);
  const hasCompressed = typeof archive.totalCompressedBytes === "number" || archive.items.some(item => typeof item.compressedSize === "number");
  const totalCompressed =
    archive.totalCompressedBytes ?? (hasCompressed ? archive.items.reduce((sum, item) => sum + (item.compressedSize ?? 0), 0) : undefined);
  return {
    formatLabel: (archive.format || "归档").toUpperCase(),
    count: archive.count,
    totalUncompressed,
    totalCompressed,
    page: archive.page ?? 0,
    pages: typeof archive.pages === "number" ? archive.pages : 1,
  };
}

export function ArchiveHeaderMeta({ state }: { readonly state: ArchiveHeaderState }) {
  return (
    <>
      <Badge variant="neutral" size="sm">
        {state.formatLabel}
      </Badge>
      <span className="text-fg-secondary tabular-nums">共 {state.count} 项</span>
      <span className="text-muted tabular-nums">原体积 {formatByteSize(state.totalUncompressed)}</span>
      {typeof state.totalCompressed === "number" ? (
        <span className="text-muted tabular-nums">
          压缩后 {formatByteSize(state.totalCompressed)} ({formatCompressionRatio(state.totalUncompressed, state.totalCompressed)})
        </span>
      ) : null}
    </>
  );
}

export function ArchiveHeaderActions({
  state,
  onRequestFormat,
  buttonHeightClass = "h-7 min-h-7",
}: {
  readonly state: ArchiveHeaderState;
  readonly onRequestFormat?: (request: ReaderFileFormatRequest) => void;
  readonly buttonHeightClass?: string;
}) {
  if (state.pages <= 1 || !onRequestFormat) return null;
  return (
    <>
      <Button
        variant="secondary"
        size="sm"
        compact
        disabled={state.page <= 0}
        onClick={() => onRequestFormat({ page: Math.max(0, state.page - 1) })}
        className={cn(buttonHeightClass, "min-w-0 px-2")}
      >
        上一页
      </Button>
      <span className="font-mono text-[length:var(--menu-description-font-size,11px)] text-fg-secondary tabular-nums">
        {state.page + 1} / {state.pages}
      </span>
      <Button
        variant="secondary"
        size="sm"
        compact
        disabled={state.page + 1 >= state.pages}
        onClick={() => onRequestFormat({ page: state.page + 1 })}
        className={cn(buttonHeightClass, "min-w-0 px-2")}
      >
        下一页
      </Button>
    </>
  );
}

export interface ArchiveTreePreviewerProps {
  readonly fileData: ReaderFileContent;
  readonly onRequestFormat?: (request: ReaderFileFormatRequest) => void;
  /** 隐藏独立头部栏（由 FileDetailView 合并至第 2 层容量信息行） */
  readonly hideHeader?: boolean;
}

export function ArchiveTreePreviewer({ fileData, onRequestFormat, hideHeader = false }: ArchiveTreePreviewerProps) {
  const archive = fileData.archive;
  const [collapsedDirs, setCollapsedDirs] = useState<ReadonlySet<string>>(() => new Set());
  const tree = useMemo(() => buildArchiveTree(archive?.items ?? []), [archive?.items]);
  const headerState = useMemo(() => computeArchiveHeaderState(fileData), [fileData]);

  const toggleDir = (dirPath: string) => {
    setCollapsedDirs(prev => {
      const next = new Set(prev);
      if (next.has(dirPath)) next.delete(dirPath);
      else next.add(dirPath);
      return next;
    });
  };

  if (!archive || archive.count === 0 || !headerState) {
    return (
      <StateStage className="px-4">
        {/* 用户要求（2026-12-21）：去除与标题近义重复的描述信息，保持极简无框空态。 */}
        <StateBlock kind="empty" title="空压缩包" />
      </StateStage>
    );
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col" data-reader-preview="archive">
      {!hideHeader ? (
        <div
          data-reader-sub-toolbar="archive"
          className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-line bg-side/60 px-3 py-1.5 text-[length:var(--control-font-size-sm,12px)] text-fg-secondary"
        >
          <div className="flex flex-wrap items-center gap-2">
            <ArchiveHeaderMeta state={headerState} />
          </div>
          {headerState.pages > 1 && onRequestFormat ? (
            <div className="flex items-center gap-1">
              <ArchiveHeaderActions state={headerState} onRequestFormat={onRequestFormat} buttonHeightClass="h-6 min-h-6" />
            </div>
          ) : null}
        </div>
      ) : null}

      <div role="tree" aria-label="压缩包目录树" className="min-h-0 flex-1 overflow-y-auto overscroll-contain py-1.5">
        <ArchiveTreeBranch nodes={tree} depth={0} collapsed={collapsedDirs} onToggle={toggleDir} />
      </div>
    </div>
  );
}
