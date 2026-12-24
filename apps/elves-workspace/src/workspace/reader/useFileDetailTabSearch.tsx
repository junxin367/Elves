import { cn } from "@elves/ui";
import type { Virtualizer } from "@tanstack/react-virtual";
import { type ReactNode, type RefObject, useCallback, useEffect, useMemo, useRef } from "react";
import type { ShikiClassToken } from "../../engines/highlight";
import { isSafeImageSourceUrl } from "./readerModels";
import type { ReaderFileContent, ReaderFilePreviewKind, ReaderFileViewMode, ReaderTab } from "./readerTypes";
import { type TabSearchScopeAction, useReaderTabSearchHotkeys } from "./TabSearchMorphBar";
import {
  type LineSearchResult,
  type RowLocalSearchHit,
  type SpreadsheetSearchResult,
  type TabSearchTick,
  compileTabSearchRegex,
  findMatchesInLineAccessor,
  findMatchesInSpreadsheet,
  splitCodeTokensWithSearchHits,
  useDomContainerSearch,
} from "./tabSearchEngine";
import { type TabSearchEntry, type TabSearchStoreHook, useScopedTabSearchEntry } from "./tabSearchStore";

/*
 * FileDetailView 标签页内 D1 无框融合搜索绑定与源码分词高亮渲染：
 * - 独立抽离自 ReaderContentViews.tsx，保证单函数行数远低于 300 行架构棘轮阈值；
 * - 统一覆盖虚拟化源码/大文本、Markdown 预览、多工作表 CSV/XLSX、富文档（PDF 文本/DOCX）、压缩包目录树与文件夹预览；
 * - HTML / Markdown 在「源码 ⇄ 预览」同标签原地切换时共享同一个 (scopeKey, tabId) 搜索槽位，无缝承接关键词与匹配选项。
 */

export type FileDetailSearchDriverKind = "none" | "source" | "markdown" | "spreadsheet" | "dom-body";

export interface UseFileDetailTabSearchParams {
  readonly tab: ReaderTab;
  readonly visible: boolean;
  readonly searchStore: TabSearchStoreHook;
  readonly fileData: ReaderFileContent | null | undefined;
  readonly previewKind: ReaderFilePreviewKind;
  readonly isMarkdown: boolean;
  readonly isHtml: boolean;
  readonly isOversizedHtml: boolean;
  readonly isTextLike: boolean;
  readonly showMarkdownPreview: boolean;
  readonly linesPending: boolean;
  readonly lineCount: number;
  readonly getLine: (index: number) => string;
  readonly codeLineVirtualizer: Virtualizer<HTMLDivElement, Element>;
  readonly rootRef: RefObject<HTMLDivElement | null>;
  readonly scrollRef: RefObject<HTMLDivElement | null>;
  readonly codeRootRef: RefObject<HTMLDivElement | null>;
  readonly previewBodyRef: RefObject<HTMLDivElement | null>;
  readonly activeSheetIdx: number;
  readonly localDocumentPage: number;
  readonly hasOpenHtmlPreview: boolean;
  readonly onSwitchMarkdownMode: (mode: ReaderFileViewMode) => void;
  readonly onSwitchToHtmlPreview?: () => void;
}

export interface FileDetailTabSearchBinding {
  readonly driverKind: FileDetailSearchDriverKind;
  readonly canSearch: boolean;
  readonly isSearching: boolean;
  readonly entry: TabSearchEntry;
  readonly error: string | null;
  readonly total: number;
  readonly ticks: ReadonlyArray<TabSearchTick>;
  readonly placeholder: string;
  readonly scopeAction: TabSearchScopeAction | null;
  readonly lineSearchResult: LineSearchResult | null;
  readonly spreadsheetSearchResult: SpreadsheetSearchResult | null;
  readonly clampedActiveIndex: number;
  readonly onClose: () => void;
}

function resolveFileDetailSearchDriver(params: {
  readonly fileData: ReaderFileContent | null | undefined;
  readonly previewKind: ReaderFilePreviewKind;
  readonly isTextLike: boolean;
  readonly showMarkdownPreview: boolean;
}): FileDetailSearchDriverKind {
  const { fileData, previewKind, isTextLike, showMarkdownPreview } = params;
  if (!fileData) return "none";
  if (previewKind === "image" || previewKind === "audio" || previewKind === "video" || previewKind === "unavailable") {
    return "none";
  }
  if (previewKind === "spreadsheet") {
    return (fileData.spreadsheet?.sheets.length ?? 0) > 0 ? "spreadsheet" : "none";
  }
  if (previewKind === "pdf" || previewKind === "document") {
    const doc = fileData.document;
    const isRasterImageOnly = Boolean(doc?.pageImageUrl && isSafeImageSourceUrl(doc.pageImageUrl));
    return !isRasterImageOnly && (doc?.sections?.length ?? 0) > 0 ? "dom-body" : "none";
  }
  if (previewKind === "archive") {
    return (fileData.archive?.count ?? 0) > 0 ? "dom-body" : "none";
  }
  if (previewKind === "directory") {
    return (fileData.directoryEntries?.length ?? 0) > 0 ? "dom-body" : "none";
  }
  if (showMarkdownPreview) return "markdown";
  if (isTextLike) return "source";
  return "none";
}

export function useFileDetailTabSearch(params: UseFileDetailTabSearchParams): FileDetailTabSearchBinding {
  const {
    tab,
    visible,
    searchStore,
    fileData,
    previewKind,
    isMarkdown,
    isHtml,
    isOversizedHtml,
    isTextLike,
    showMarkdownPreview,
    linesPending,
    lineCount,
    getLine,
    codeLineVirtualizer,
    rootRef,
    scrollRef,
    codeRootRef,
    previewBodyRef,
    activeSheetIdx,
    localDocumentPage,
    hasOpenHtmlPreview,
    onSwitchMarkdownMode,
    onSwitchToHtmlPreview,
  } = params;

  const entry = useScopedTabSearchEntry(tab.scopeKey, tab.id, searchStore);
  const driverKind = resolveFileDetailSearchDriver({ fileData, previewKind, isTextLike, showMarkdownPreview });
  const canSearch = driverKind !== "none";
  const isSearching = entry.open && canSearch;

  const compiled = useMemo(
    () =>
      compileTabSearchRegex({
        query: isSearching ? entry.query : "",
        caseSensitive: entry.caseSensitive,
        wholeWord: entry.wholeWord,
        regex: entry.regex,
      }),
    [entry.caseSensitive, entry.query, entry.regex, entry.wholeWord, isSearching],
  );

  const lineSearchResult = useMemo(
    () => (isSearching && driverKind === "source" && !linesPending ? findMatchesInLineAccessor(lineCount, getLine, compiled) : null),
    [compiled, driverKind, getLine, isSearching, lineCount, linesPending],
  );

  const spreadsheetSearchResult = useMemo(
    () =>
      isSearching && driverKind === "spreadsheet" && fileData?.spreadsheet?.sheets
        ? findMatchesInSpreadsheet(fileData.spreadsheet.sheets, activeSheetIdx, entry.sheetScope, compiled)
        : null,
    [activeSheetIdx, compiled, driverKind, entry.sheetScope, fileData?.spreadsheet?.sheets, isSearching],
  );

  const domContainerRef = driverKind === "markdown" ? scrollRef : previewBodyRef;
  const domScrollerRef = driverKind === "markdown" ? scrollRef : undefined;
  const domContentVersion = `${tab.id}:${previewKind}:${fileData?.fileVersion ?? fileData?.revision ?? ""}:${localDocumentPage}`;
  const domSearchSnapshot = useDomContainerSearch({
    containerRef: domContainerRef,
    scrollerRef: domScrollerRef,
    active: visible && (driverKind === "markdown" || driverKind === "dom-body"),
    open: isSearching,
    compiled,
    activeIndex: entry.activeIndex,
    revealSeq: entry.revealSeq,
    contentVersion: domContentVersion,
  });

  const total =
    driverKind === "source"
      ? (lineSearchResult?.total ?? 0)
      : driverKind === "spreadsheet"
        ? (spreadsheetSearchResult?.total ?? 0)
        : driverKind === "markdown" || driverKind === "dom-body"
          ? domSearchSnapshot.total
          : 0;

  const ticks =
    driverKind === "source"
      ? (lineSearchResult?.ticks ?? [])
      : driverKind === "spreadsheet"
        ? (spreadsheetSearchResult?.ticks ?? [])
        : driverKind === "markdown" || driverKind === "dom-body"
          ? domSearchSnapshot.ticks
          : [];

  const clampedActiveIndex = total <= 0 ? 0 : Math.max(0, Math.min(total - 1, entry.activeIndex));

  // 虚拟化源码跳转：跨屏幕未挂载行直接按行索引居中滚动，并在非换行长行下横向追焦至当前命中 mark
  const lastRevealedSourceKeyRef = useRef("");
  useEffect(() => {
    if (!visible || !isSearching || driverKind !== "source" || linesPending || !lineSearchResult || lineSearchResult.matches.length === 0) {
      return;
    }
    const revealKey = `${tab.id}:${entry.revealSeq}:${lineCount}`;
    if (lastRevealedSourceKeyRef.current === revealKey) return;
    lastRevealedSourceKeyRef.current = revealKey;
    const hit = lineSearchResult.matches[clampedActiveIndex];
    if (!hit) return;
    codeLineVirtualizer.scrollToIndex(hit.rowIndex, { align: "center" });
    if (!tab.wrapLines && typeof requestAnimationFrame === "function") {
      requestAnimationFrame(() => {
        const scroller = scrollRef.current;
        const activeMark = codeRootRef.current?.querySelector<HTMLElement>("mark.elves-find-hit.is-active");
        if (!scroller || !activeMark || scroller.scrollWidth <= scroller.clientWidth + 2) return;
        const sRect = scroller.getBoundingClientRect();
        const mRect = activeMark.getBoundingClientRect();
        if (mRect.left < sRect.left + 48 || mRect.right > sRect.right - 24) {
          scroller.scrollLeft = Math.max(0, scroller.scrollLeft + (mRect.left - sRect.left) - sRect.width * 0.35);
        }
      });
    }
  }, [
    clampedActiveIndex,
    codeLineVirtualizer,
    codeRootRef,
    driverKind,
    entry.revealSeq,
    isSearching,
    lineCount,
    lineSearchResult,
    linesPending,
    scrollRef,
    tab.id,
    tab.wrapLines,
    visible,
  ]);

  const returnFocusRef = driverKind === "source" ? codeRootRef : driverKind === "markdown" ? scrollRef : previewBodyRef;

  const handleOpenSearch = useCallback(
    (selection?: string) => searchStore.getState().openSearch(tab.scopeKey, tab.id, selection),
    [searchStore, tab.id, tab.scopeKey],
  );
  const handleCloseSearch = useCallback(() => {
    searchStore.getState().closeSearch(tab.scopeKey, tab.id);
    (returnFocusRef.current ?? rootRef.current)?.focus?.({ preventScroll: true });
  }, [returnFocusRef, rootRef, searchStore, tab.id, tab.scopeKey]);

  useReaderTabSearchHotkeys({
    hostRef: rootRef,
    returnFocusRef,
    enabled: visible && canSearch,
    open: entry.open,
    onOpen: handleOpenSearch,
    onStep: delta => searchStore.getState().stepMatch(tab.scopeKey, tab.id, delta, total),
    onToggleOption: opt => searchStore.getState().toggleOption(tab.scopeKey, tab.id, opt),
    onClose: handleCloseSearch,
  });

  const scopeAction: TabSearchScopeAction | null =
    driverKind === "markdown"
      ? { label: "源码", title: "切换到源码继续按当前关键词查找", onClick: () => onSwitchMarkdownMode("source") }
      : driverKind === "source" && isMarkdown
        ? { label: "预览", title: "切换到预览继续按当前关键词查找", onClick: () => onSwitchMarkdownMode("preview") }
        : driverKind === "source" && isHtml && !isOversizedHtml && hasOpenHtmlPreview && onSwitchToHtmlPreview
          ? { label: "预览", title: "切换到 HTML 预览继续按当前关键词查找", onClick: onSwitchToHtmlPreview }
          : driverKind === "spreadsheet"
            ? {
                label: entry.sheetScope === "all" ? "全部表" : "当前表",
                title: "点击切换范围：当前工作表 / 全部工作表",
                active: entry.sheetScope === "all",
                onClick: () => searchStore.getState().toggleSheetScope(tab.scopeKey, tab.id),
              }
            : null;

  const placeholder = driverKind === "spreadsheet" ? "搜索工作表单元格…" : driverKind === "source" ? "搜索当前源码…" : "搜索当前内容…";

  return {
    driverKind,
    canSearch,
    isSearching,
    entry,
    error: compiled.error,
    total,
    ticks,
    placeholder,
    scopeAction,
    lineSearchResult,
    spreadsheetSearchResult,
    clampedActiveIndex,
    onClose: handleCloseSearch,
  };
}

export function renderSourceLineWithSearchHits(params: {
  readonly renderTokens: ReadonlyArray<ShikiClassToken> | null | undefined;
  readonly lineText: string;
  readonly rowHits: ReadonlyArray<RowLocalSearchHit> | undefined;
  readonly activeIndex: number;
}): ReactNode {
  const { renderTokens, lineText, rowHits, activeIndex } = params;
  if (!rowHits || rowHits.length === 0) {
    if (!renderTokens) return lineText || " ";
    return renderTokens.map((tok, tokIdx) =>
      tok.className ? (
        <span key={tokIdx} className={tok.className}>
          {tok.text}
        </span>
      ) : (
        tok.text
      ),
    );
  }
  const segments = splitCodeTokensWithSearchHits(renderTokens, lineText, rowHits, activeIndex);
  return segments.map((seg, segIdx) => {
    const inner = seg.className ? <span className={seg.className}>{seg.text}</span> : seg.text;
    if (seg.hitIndex === null) {
      return seg.className ? (
        <span key={segIdx} className={seg.className}>
          {seg.text}
        </span>
      ) : (
        seg.text
      );
    }
    return (
      <mark key={`hit-${seg.hitIndex}-${segIdx}`} className={cn("elves-find-hit", seg.isActive && "is-active")}>
        {inner}
      </mark>
    );
  });
}
