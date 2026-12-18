import { Badge, Button, FileIcon, Icon, Segmented, StateBlock, StateStage, cn, copyText as copyClipboardText } from "@elves/ui";
import { useVirtualizer } from "@tanstack/react-virtual";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { formatByteSize } from "../../../../../assets/harness/format.js";
import { formatDiffLineRangeLabel } from "../../engines/diff";
import {
  type FileCodeHighlightSnapshot,
  buildFileCodeHighlightKey,
  createFileCodeHighlightDriver,
  getHighlightedLineTokens,
} from "../../engines/highlight/sharedHighlighter";
import { MarkdownView } from "../../engines/markdown";
import { useTextIndex } from "../../workers/document/useTextIndex";
import { FileEntryTrailingMeta, useRestoredScrollTop } from "./ReaderListViews";
import {
  ArchiveHeaderActions,
  ArchiveHeaderMeta,
  ArchiveTreePreviewer,
  ImageFilePreviewer,
  MediaFilePreviewer,
  RichDocumentHeaderActions,
  RichDocumentHeaderMeta,
  RichDocumentPreviewer,
  SharedImageLightbox,
  SpreadsheetPreviewer,
  UnavailableFileCard,
  computeArchiveHeaderState,
  computeRichDocumentHeaderState,
} from "./RichFilePreviewers";
import {
  HTML_PREVIEW_MAX_BYTES,
  type ReaderFileFormatRequest,
  type ReaderFileViewMode,
  type ReaderFileWindowRequest,
  type ReaderTab,
  computeTextWindowNavigation,
  displayWorkspaceName,
  displayWorkspacePath,
  isHtmlFilePath,
  isMarkdownFilePath,
  resolveFilePreviewKind,
  resolveRelativeFileLink,
} from "./readerStore";
import { useFileLineHeight } from "./useReaderHooks";

export { DiffDetailView, type DiffDetailViewProps } from "./DiffDetailView";
export { HtmlPreviewView, type HtmlPreviewViewProps } from "./HtmlPreviewView";

export {
  ChangesListView,
  type ChangesListViewProps,
  FilesTreeView,
  type FilesTreeViewProps,
  type FlattenedFileTreeRow,
  flattenVisibleFileTree,
} from "./ReaderListViews";

export interface ReaderCodeQuotePayload {
  kind: "file";
  filePath: string;
  startLine: number;
  endLine: number;
  text: string;
  lineRangeLabel: string;
}

// 用户要求：超过 4 MiB 大文本（含超大 HTML 源码与大日志）改为滚动自动加载，去掉分窗按钮条与 4 MiB 提示条；
// 距上下边界 240px 内自动请求相邻 256 KiB 分段，并与 2 MiB 滑动窗口配合执行顶部滚动位置补偿。
const TEXT_WINDOW_AUTOLOAD_THRESHOLD_PX = 240;
const TEXT_WINDOW_SHORT_VIEWPORT_MAX_AUTOFILLS = 3;
// 用户要求预览第二行更快收展：滚动距离减半为至少 80px 或一倍工具行高度；
// 文件与变更预览共用此处，style.css 同步缩短为 .10s，短文件、缩放及内层滚动保护保持有效。
const PREVIEW_SECOND_LINE_SCROLL_THRESHOLD_PX = 80;

export interface FileDetailViewProps {
  tab: ReaderTab;
  authEpoch?: number;
  visible?: boolean;
  /** 移动端整页头栏已承载标题与刷新时隐藏桌面第 1 层详情页头 */
  hideDetailHeader?: boolean;
  isDesktopClient?: boolean;
  isAndroidContainer?: boolean;
  allowHtmlPreview?: boolean;
  onChangeViewMode: (mode: ReaderFileViewMode) => void;
  onToggleWrapLines: () => void;
  onToggleSpreadsheetLayout?: () => void;
  onToggleLineNumbers?: () => void;
  onLoadTextWindow?: (request: ReaderFileWindowRequest) => void | Promise<unknown>;
  onRequestFormat?: (request: ReaderFileFormatRequest) => void;
  onOpenFileLink?: (path: string, line?: number | null) => void;
  onOpenHtmlPreview?: (path: string) => void;
  onOpenExternalHtml?: (path: string) => void;
  onOpenInDefaultApp?: (path: string) => void;
  onDownloadFile?: (path: string) => void;
  onCopyText?: (value: string) => void;
  onQuoteCode?: (quote: ReaderCodeQuotePayload) => void;
  onRefresh?: () => void;
  onScrollTopChange: (scrollTop: number) => void;
}

/**
 * 全格式文件只读详情视图（file）：
 * - 自动按 resolveFilePreviewKind 分派：大文件分窗文本 / Markdown 渲染与源码 / 图片缩放灯箱 /
 *   音视频安全流式播放 / PDF 与 DOCX 富文档 / CSV 与 XLSX 多 Sheet 表格 / ZIP 与 TAR 归档树 / 不可预览降级卡；
 * - 源码态保留 @tanstack/react-virtual 虚拟化代码行、始终显示的自适应等宽 select-none 行号列（配色对齐 v0.1.3）、定位行高亮与划词代码引用。
 */
export function FileDetailView({
  tab,
  authEpoch = 0,
  visible = true,
  hideDetailHeader = false,
  isDesktopClient = false,
  isAndroidContainer = false,
  allowHtmlPreview = true,
  onChangeViewMode,
  onToggleWrapLines,
  onToggleSpreadsheetLayout,
  onLoadTextWindow,
  onRequestFormat,
  onOpenFileLink,
  onOpenHtmlPreview,
  onOpenInDefaultApp,
  onDownloadFile,
  onCopyText,
  onQuoteCode,
  onRefresh,
  onScrollTopChange,
}: FileDetailViewProps) {
  const { ref: scrollRef, handleScroll } = useRestoredScrollTop(tab.id, tab.scrollTop, onScrollTopChange);
  const codeRootRef = useRef<HTMLDivElement | null>(null);
  const lastGestureScrollRef = useRef<{ top: number; userDriven: boolean }>({ top: 0, userDriven: false });
  const inFlightWindowRef = useRef<{ key: string; direction: "prev" | "next"; asyncHandled: boolean } | null>(null);
  const pendingScrollCompRef = useRef<{
    tabId: string;
    prevScrollHeight: number;
    prevScrollTop: number;
    prevStart: number;
    prevEnd: number;
    direction: "prev" | "next";
  } | null>(null);
  const suppressAutoLoadRef = useRef(false);
  const tailPositionedTabRef = useRef<Set<string>>(new Set());
  const autofillCountRef = useRef<{ tabId: string; count: number; lastEnd: number }>({ tabId: "", count: 0, lastEnd: -1 });
  const [autoLoadingDir, setAutoLoadingDir] = useState<"prev" | "next" | null>(null);
  const [pendingQuote, setPendingQuote] = useState<ReaderCodeQuotePayload | null>(null);
  const [localSheetLayout, setLocalSheetLayout] = useState<"compact" | "original">("compact");
  const [localDocumentPage, setLocalDocumentPage] = useState(0);
  const [secondLineCollapsed, setSecondLineCollapsed] = useState(false);
  const [markdownLightbox, setMarkdownLightbox] = useState<{ open: boolean; src: string; alt: string; isDiagram: boolean }>({
    open: false,
    src: "",
    alt: "",
    isDiagram: false,
  });

  const fileData = tab.fileData;
  const previewKind = resolveFilePreviewKind(tab.path, fileData);
  const sheetLayout = onToggleSpreadsheetLayout ? (tab.spreadsheetLayout ?? "compact") : localSheetLayout;
  const isMarkdown = isMarkdownFilePath(tab.path);
  const isHtml = allowHtmlPreview && isHtmlFilePath(tab.path);
  const htmlSizeBytes = fileData?.totalBytes ?? fileData?.size ?? 0;
  const isOversizedHtml = isHtmlFilePath(tab.path) && htmlSizeBytes > HTML_PREVIEW_MAX_BYTES;
  const isTextLike = previewKind === "text" || previewKind === "text-window" || previewKind === "markdown";
  const showMarkdownPreview = previewKind === "markdown" && tab.viewMode === "preview";
  // 用户要求：文件查看去除「行号」按钮，源码视图默认始终显示行号。
  const showLineNumbers = true;
  const displayPath = displayWorkspacePath(tab.path || tab.title);
  const displayBaseName = displayWorkspaceName((tab.path || tab.title || "").split(/[\\/]/).filter(Boolean).at(-1) || tab.title || "文件");
  // 用户定稿（UIP-0333）：保留新版文件详情页头（含文件图标、刷新按钮，不加回 Git 分支），
  // 仅当路径与文件名相同（例如根目录文件 Cargo.lock / AGENTS.md）时省略第二行重复路径，确保根目录文件名只出现 1 次。
  const showDetailPathSubtitle = Boolean(displayPath && displayPath.replace(/^(?:\.[\\/])+/u, "") !== displayBaseName);
  const fileSizeBytes = typeof fileData?.totalBytes === "number" ? fileData.totalBytes : typeof fileData?.size === "number" ? fileData.size : null;
  const fileSizeLabel = fileSizeBytes !== null ? formatByteSize(fileSizeBytes) : "";
  // 用户要求：PDF、文档与归档原本独立的第 3 层信息/操作栏合并为一行放入第 2 层文件容量位置。
  const docHeaderState = useMemo(
    () =>
      fileData && (previewKind === "pdf" || previewKind === "document")
        ? computeRichDocumentHeaderState(fileData, localDocumentPage, Boolean(onRequestFormat))
        : null,
    [fileData, localDocumentPage, onRequestFormat, previewKind],
  );
  const archiveHeaderState = useMemo(() => (fileData && previewKind === "archive" ? computeArchiveHeaderState(fileData) : null), [fileData, previewKind]);
  const handleDocumentGoPage = useCallback(
    (nextPage: number) => {
      if (!docHeaderState) return;
      const clamped = Math.max(0, Math.min(docHeaderState.displayPageCount - 1, nextPage));
      if (docHeaderState.useServerPaging) {
        onRequestFormat?.({ page: clamped });
      } else {
        setLocalDocumentPage(clamped);
      }
    },
    [docHeaderState, onRequestFormat],
  );

  // 用户要求文件图片仅在内容区静态完整展示、不允许滚动；音视频继续直接占用剩余区域，切入媒体文件时清零遗留滚动偏移。
  useEffect(() => {
    if (previewKind === "image" || previewKind === "audio" || previewKind === "video") {
      if (scrollRef.current) scrollRef.current.scrollTop = 0;
      if (tab.scrollTop !== 0) onScrollTopChange(0);
    }
  }, [onScrollTopChange, previewKind, scrollRef, tab.id, tab.scrollTop]);

  // 用户要求文件 Markdown 与会话共用 Mermaid；按文件滚动区延迟渲染，主题变化只换图，不重建正文或跳动阅读位置。
  // 点击文件内流程图/Mermaid 图表同步复用共享媒体预览容器（#image-preview-dialog），并在切换/隐藏来源标签时关闭弹窗。
  useEffect(() => {
    if (!visible) setMarkdownLightbox(prev => (prev.open ? { ...prev, open: false } : prev));
  }, [visible, tab.id]);

  const windowNav = useMemo(() => computeTextWindowNavigation(fileData), [fileData]);
  const documentTarget = useMemo(
    () => ({ authEpoch, scopeKey: tab.scopeKey, targetId: tab.id, revision: fileData?.fileVersion ?? fileData?.revision ?? "" }),
    [authEpoch, tab.scopeKey, tab.id, fileData?.fileVersion, fileData?.revision],
  );
  const lines = useTextIndex(isTextLike && !showMarkdownPreview ? fileData?.text : undefined, documentTarget, visible);
  const restoreReadingPosition = () => {
    if (scrollRef.current && tab.scrollTop > 0) scrollRef.current.scrollTop = tab.scrollTop;
  };

  useEffect(() => {
    inFlightWindowRef.current = null;
    pendingScrollCompRef.current = null;
    suppressAutoLoadRef.current = false;
    autofillCountRef.current = { tabId: tab.id, count: 0, lastEnd: -1 };
    setAutoLoadingDir(null);
    setLocalDocumentPage(0);
  }, [tab.id]);

  useEffect(() => {
    if (inFlightWindowRef.current && !inFlightWindowRef.current.asyncHandled) {
      inFlightWindowRef.current = null;
      setAutoLoadingDir(null);
    }
  }, [fileData?.windowStart, fileData?.windowEnd]);

  const triggerWindowAutoLoad = useCallback(
    (direction: "prev" | "next"): boolean => {
      if (lines.pending || !visible || !isTextLike || showMarkdownPreview || !windowNav.enabled || !onLoadTextWindow) return false;
      if (direction === "next" && !windowNav.canNext) return false;
      if (direction === "prev" && !windowNav.canPrev) return false;
      if (inFlightWindowRef.current) return false;
      const offset = direction === "next" ? windowNav.end : windowNav.start;
      const reqKey = `${tab.id}:${direction}:${offset}`;
      const el = scrollRef.current;
      if (el) {
        pendingScrollCompRef.current = {
          tabId: tab.id,
          prevScrollHeight: el.scrollHeight,
          prevScrollTop: el.scrollTop,
          prevStart: windowNav.start,
          prevEnd: windowNav.end,
          direction,
        };
      }
      const inFlight = { key: reqKey, direction, asyncHandled: false };
      inFlightWindowRef.current = inFlight;
      setAutoLoadingDir(direction);
      const clearInFlight = () => {
        if (inFlightWindowRef.current?.key === reqKey) {
          inFlightWindowRef.current = null;
          setAutoLoadingDir(null);
        }
      };
      try {
        const result = onLoadTextWindow({
          direction,
          offset,
          version: fileData?.fileVersion,
          mode: direction === "next" ? "append" : "prepend",
        });
        if (result && typeof (result as PromiseLike<unknown>).then === "function") {
          inFlight.asyncHandled = true;
          Promise.resolve(result).finally(clearInFlight);
        } else if (typeof window !== "undefined") {
          window.setTimeout(clearInFlight, 4000);
        }
        return true;
      } catch {
        clearInFlight();
        return false;
      }
    },
    [fileData?.fileVersion, isTextLike, lines.pending, onLoadTextWindow, scrollRef, showMarkdownPreview, tab.id, visible, windowNav],
  );

  // 用户要求两种文件预览的第二行随阅读手势渐隐、收起；只处理用户输入，不把缓存恢复和布局变化当成滚动意图。
  // 大文本滚动至距顶部/底部阈值内时自动请求上一段/下一段，不展示手动分窗按钮条。
  const handleReaderScroll = useCallback(() => {
    handleScroll();
    const el = scrollRef.current;
    if (!el) return;
    if (!suppressAutoLoadRef.current && windowNav.enabled && isTextLike && !showMarkdownPreview && el.scrollHeight > el.clientHeight) {
      const remainingBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
      if (remainingBottom <= TEXT_WINDOW_AUTOLOAD_THRESHOLD_PX && windowNav.canNext) {
        triggerWindowAutoLoad("next");
      } else if (el.scrollTop <= TEXT_WINDOW_AUTOLOAD_THRESHOLD_PX && windowNav.canPrev) {
        triggerWindowAutoLoad("prev");
      }
    }
    if (!lastGestureScrollRef.current.userDriven) return;
    const delta = el.scrollTop - lastGestureScrollRef.current.top;
    if (delta >= PREVIEW_SECOND_LINE_SCROLL_THRESHOLD_PX) {
      setSecondLineCollapsed(true);
      lastGestureScrollRef.current.top = el.scrollTop;
    } else if (delta <= -PREVIEW_SECOND_LINE_SCROLL_THRESHOLD_PX || el.scrollTop <= 4) {
      setSecondLineCollapsed(false);
      lastGestureScrollRef.current.top = el.scrollTop;
    }
  }, [handleScroll, isTextLike, scrollRef, showMarkdownPreview, triggerWindowAutoLoad, windowNav]);

  const handleOpenMarkdownFileLink = useCallback(
    (href: string, line?: number | null) => {
      if (!onOpenFileLink) return;
      // 用户要求 harness 文件也能查看；相对链接须沿当前文件的真实根目录解析，不能落回会话项目。
      const resolved = resolveRelativeFileLink(href, tab.path, fileData?.root) ?? href;
      onOpenFileLink(resolved, line);
    },
    [fileData?.root, onOpenFileLink, tab.path],
  );
  // 用户要求：行号列宽度按当前文件最大行号标签（含分窗非首段“+”前缀）自适应计算并锁定全行统一宽度，
  // 两侧保留与 v0.1.3 一致的 1ch 内边距（box-sizing: border-box 总宽 = max(3, digits) + 2ch），避免 +9/+10 错位。
  const maxLineLabelLen = String(Math.max(1, lines.length)).length + (windowNav.enabled && !windowNav.isAtStart ? 1 : 0);
  const gutterWidthCss = `${Math.max(3, maxLineLabelLen) + 2}ch`;
  const widestLineText = tab.wrapLines ? "" : lines.get(lines.widest);

  const lineHeight = useFileLineHeight();
  const codeLineVirtualizer = useVirtualizer({
    count: !isTextLike || showMarkdownPreview ? 0 : lines.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: () => lineHeight,
    getItemKey: idx => `${tab.id}:L${idx + 1}`,
    overscan: 20,
  });

  const virtualCodeRows = codeLineVirtualizer.getVirtualItems();
  const lastVisibleRowIndex = virtualCodeRows.length > 0 ? (virtualCodeRows[virtualCodeRows.length - 1]?.index ?? 0) : 0;
  // 按 v0.1.3 基线还原（UIP-0332）：接入共享 Shiki 增量高亮驱动器，覆盖桌面端、独立预览窗与手机端单文件代码预览。
  const [highlightDriver] = useState(() => createFileCodeHighlightDriver());
  const [highlightSnapshot, setHighlightSnapshot] = useState<FileCodeHighlightSnapshot | null>(null);
  const linesGetRef = useRef(lines.get);
  linesGetRef.current = lines.get;
  const codeHighlightKey = buildFileCodeHighlightKey(isTextLike && !showMarkdownPreview, tab.id, tab.path, fileData?.language, fileData?.text ?? "");

  useEffect(() => highlightDriver.subscribe(setHighlightSnapshot), [highlightDriver]);
  useEffect(() => {
    highlightDriver.sync({
      enabled: Boolean(codeHighlightKey),
      visible,
      tabId: tab.id,
      filePath: tab.path,
      explicitLanguage: fileData?.language,
      sourceText: fileData?.text ?? "",
      linesPending: lines.pending,
      lineCount: lines.length,
      getLine: index => linesGetRef.current(index),
      lastVisibleRowIndex,
      targetLine: tab.line,
    });
  }, [codeHighlightKey, highlightDriver, lastVisibleRowIndex, lines.length, lines.pending, tab.line, visible]);

  useEffect(() => {
    setPendingQuote(null);
  }, [tab.id, tab.viewMode, fileData?.text]);

  useEffect(() => {
    if (isTextLike && !showMarkdownPreview && !lines.pending) {
      codeLineVirtualizer.measure();
      if (lines.length && !windowNav.enabled && !tab.line) restoreReadingPosition();
    }
  }, [codeLineVirtualizer, lineHeight, isTextLike, showMarkdownPreview, tab.wrapLines, showLineNumbers, tab.id, fileData?.text, lines.pending, lines.length]);

  useLayoutEffect(() => {
    const el = scrollRef.current;
    // 新窗口的行索引未到时仍展示原文，不能用旧高度结算锚点或触发下一次自动补页。
    if (!el || lines.pending || !isTextLike || showMarkdownPreview || !windowNav.enabled) return;

    // 1. 增量加载（向上前置 prev 或向下触发 2 MiB 头部淘汰）后的视口滚动锚点补偿，防止当前阅读行跳动
    const pending = pendingScrollCompRef.current;
    if (pending && pending.tabId === tab.id) {
      const curStart = windowNav.start;
      const curEnd = windowNav.end;
      if (curStart !== pending.prevStart || curEnd !== pending.prevEnd) {
        pendingScrollCompRef.current = null;
        if (curStart !== pending.prevStart) {
          const deltaHeight = el.scrollHeight - pending.prevScrollHeight;
          if (deltaHeight !== 0) {
            suppressAutoLoadRef.current = true;
            const nextScrollTop = Math.max(0, pending.prevScrollTop + deltaHeight);
            el.scrollTop = nextScrollTop;
            lastGestureScrollRef.current.top = nextScrollTop;
            onScrollTopChange(nextScrollTop);
            codeLineVirtualizer.measure();
            requestAnimationFrame(() => {
              suppressAutoLoadRef.current = false;
            });
          }
        }
      }
    }

    // 2. 文本日志等后端默认从末尾打开的大文件，首次渲染自动滚至底部展示最新行，向上滚动自动加载更早分段
    if (
      visible &&
      windowNav.canPrev &&
      !windowNav.canNext &&
      tab.scrollTop === 0 &&
      !tab.line &&
      !tailPositionedTabRef.current.has(tab.id) &&
      el.scrollHeight > el.clientHeight
    ) {
      tailPositionedTabRef.current.add(tab.id);
      suppressAutoLoadRef.current = true;
      const bottomTop = Math.max(0, el.scrollHeight - el.clientHeight);
      el.scrollTop = bottomTop;
      lastGestureScrollRef.current.top = bottomTop;
      onScrollTopChange(bottomTop);
      requestAnimationFrame(() => {
        suppressAutoLoadRef.current = false;
      });
    }
  }, [
    codeLineVirtualizer,
    isTextLike,
    lines.length,
    lines.pending,
    onScrollTopChange,
    scrollRef,
    showMarkdownPreview,
    tab.id,
    tab.line,
    tab.scrollTop,
    visible,
    windowNav,
  ]);

  // 单行超长文件等首段未填满视口导致无法滚动时，自动补齐后续分段（每标签最多连续 3 次防死循环）
  useEffect(() => {
    if (lines.pending || !visible || !isTextLike || showMarkdownPreview || !windowNav.enabled || !windowNav.canNext || !onLoadTextWindow) return;
    if (inFlightWindowRef.current || suppressAutoLoadRef.current) return;
    const el = scrollRef.current;
    if (!el || el.clientHeight <= 0 || el.scrollHeight > el.clientHeight + 32) return;
    if (autofillCountRef.current.tabId !== tab.id) {
      autofillCountRef.current = { tabId: tab.id, count: 0, lastEnd: -1 };
    }
    if (autofillCountRef.current.count >= TEXT_WINDOW_SHORT_VIEWPORT_MAX_AUTOFILLS) return;
    if (autofillCountRef.current.lastEnd === windowNav.end) return;
    autofillCountRef.current = {
      tabId: tab.id,
      count: autofillCountRef.current.count + 1,
      lastEnd: windowNav.end,
    };
    triggerWindowAutoLoad("next");
  }, [isTextLike, lines.length, lines.pending, onLoadTextWindow, scrollRef, showMarkdownPreview, tab.id, triggerWindowAutoLoad, visible, windowNav]);

  useEffect(() => {
    if (lines.pending || !tab.line || !isTextLike || showMarkdownPreview || lines.length === 0) return;
    const targetIdx = Math.max(0, Math.min(lines.length - 1, tab.line - 1));
    codeLineVirtualizer.scrollToIndex(targetIdx, { align: "center" });
  }, [codeLineVirtualizer, isTextLike, lines.length, lines.pending, tab.id, tab.line, showMarkdownPreview, fileData?.text]);

  const inspectCodeSelection = useCallback(() => {
    if (!onQuoteCode || typeof window === "undefined") return;
    const rootEl = codeRootRef.current;
    if (!rootEl) {
      setPendingQuote(null);
      return;
    }
    const selection = window.getSelection?.();
    if (!selection || selection.rangeCount === 0 || selection.isCollapsed) {
      setPendingQuote(null);
      return;
    }
    const range = selection.getRangeAt(0);
    if (!rootEl.contains(range.startContainer) || !rootEl.contains(range.endContainer)) {
      setPendingQuote(null);
      return;
    }
    const text = selection.toString().trim();
    if (!text) {
      setPendingQuote(null);
      return;
    }

    const resolveLine = (node: Node): number | null => {
      const el = node.nodeType === 1 ? (node as HTMLElement) : node.parentElement;
      const lineRow = el?.closest<HTMLElement>("[data-file-line]");
      const raw = lineRow?.getAttribute("data-file-line");
      const parsed = raw ? Number(raw) : NaN;
      return Number.isInteger(parsed) && parsed >= 1 ? parsed : null;
    };

    const startLineRaw = resolveLine(range.startContainer) ?? 1;
    const endLineRaw = resolveLine(range.endContainer) ?? startLineRaw;
    const startLine = Math.min(startLineRaw, endLineRaw);
    const endLine = Math.max(startLineRaw, endLineRaw);

    setPendingQuote({
      kind: "file",
      filePath: tab.path,
      startLine,
      endLine,
      text,
      lineRangeLabel: formatDiffLineRangeLabel(startLine, endLine),
    });
  }, [onQuoteCode, tab.path]);

  return (
    <div className="flex min-h-0 flex-1 flex-col" data-reader-view="file" data-file-path={tab.path} data-preview-kind={previewKind}>
      {/* 第 1 层详情页头（D-Read ③）：粗体文件名 + 路径 + 刷新按钮，移动端由 48px 整页头栏承接 */}
      {!hideDetailHeader ? (
        <div className="session-tools-heading flex min-h-[52px] shrink-0 items-center justify-between gap-2 border-b border-line bg-bg/60 px-3 py-1.5">
          <div className="flex min-w-0 flex-1 items-center gap-2">
            <FileIcon path={tab.path || tab.title} folder={previewKind === "directory"} size={16} />
            <div className="flex min-w-0 flex-1 flex-col">
              <strong title={displayBaseName} className="truncate text-[0.92857rem] font-semibold leading-[1.3] text-fg">
                {displayBaseName}
              </strong>
              {showDetailPathSubtitle ? (
                <span title={displayPath} className="truncate font-mono text-[0.78571rem] leading-[1.3] text-muted">
                  {displayPath}
                </span>
              ) : null}
            </div>
          </div>
          {onRefresh ? (
            <Button
              variant="plain"
              size="sm"
              iconOnly
              aria-label="刷新文件"
              title="刷新"
              onClick={onRefresh}
              className="h-7 w-7 min-h-7 min-w-7 shrink-0 text-fg-secondary hover:enabled:text-fg"
            >
              <Icon name="refresh" size={16} />
            </Button>
          ) : null}
        </div>
      ) : null}

      {/* 第 2 层元信息与操作栏（D-Read ③）：展示文件大小、截断标识与操作按钮，随正文阅读手势平滑收起；
          用户要求：PDF、文档与归档原本独立的第 3 层统计与翻页/提取文字操作合并进本行（原本 kb 容量的位置），不再另起一行。
          按 v0.1.3 基线还原（UIP-0338）：信息栏按基线 30px 最小高度与 1px 上下内边距收紧，保持 Segmented（UIP-0337）与换行按钮（UIP-0335）不裁剪，并使 Markdown 正文顶边回到 134px。 */}
      <div
        data-second-line-collapsed={secondLineCollapsed ? "true" : "false"}
        className={cn(
          "session-tools-detail-controls flex min-h-[30px] shrink-0 flex-wrap items-center justify-between gap-x-2 gap-y-1 border-b border-line bg-side/40 px-3 py-[1px] transition-all duration-100",
          secondLineCollapsed && "pointer-events-none h-0 min-h-0 overflow-hidden border-b-0 py-0 opacity-0",
        )}
      >
        <div className="flex min-w-0 flex-1 flex-wrap items-center gap-x-2 gap-y-1 text-[length:var(--control-font-size-sm,12px)] text-muted">
          {fileSizeLabel ? (
            <span className="font-mono text-[0.78571rem] tabular-nums" data-file-size="true">
              {fileSizeLabel}
            </span>
          ) : null}
          {fileData?.mime && (previewKind === "image" || previewKind === "audio" || previewKind === "video") ? (
            <span className="truncate font-mono text-[0.78571rem]">{fileData.mime}</span>
          ) : null}
          {docHeaderState ? <RichDocumentHeaderMeta state={docHeaderState} /> : null}
          {archiveHeaderState ? <ArchiveHeaderMeta state={archiveHeaderState} /> : null}
          {fileData?.truncated && !windowNav.enabled && !docHeaderState?.truncated ? (
            <Badge variant="warning" size="sm">
              已截断
            </Badge>
          ) : null}
        </div>

        <div className="flex shrink-0 flex-wrap items-center gap-1.5">
          {docHeaderState ? <RichDocumentHeaderActions state={docHeaderState} onGoPage={handleDocumentGoPage} onRequestFormat={onRequestFormat} /> : null}
          {archiveHeaderState ? <ArchiveHeaderActions state={archiveHeaderState} onRequestFormat={onRequestFormat} /> : null}
          {pendingQuote && onQuoteCode ? (
            <Button
              variant="accent"
              size="sm"
              compact
              onClick={() => {
                onQuoteCode(pendingQuote);
                setPendingQuote(null);
              }}
              className="h-7 min-h-7 px-2"
            >
              引用 {pendingQuote.lineRangeLabel}
            </Button>
          ) : null}

          {/* 用户要求：文件查看换行按钮名为「换行」且置于「预览 / 源码」分段切换左侧（切回预览时「预览 / 源码」稳居最右不位移）；
              Markdown 与 HTML 统一仅提供「预览 / 源码」分段切换，去除「沙盒预览」「浏览器打开」「行号」「复制」「复制路径」按钮。 */}
          {(isTextLike && !showMarkdownPreview) || previewKind === "spreadsheet" ? (
            <Button
              variant="secondary"
              size="sm"
              compact
              aria-pressed={tab.wrapLines}
              onClick={onToggleWrapLines}
              className={cn("h-7 min-h-7 min-w-0 px-2", tab.wrapLines && "border-line-heavy bg-hover text-fg")}
            >
              换行
            </Button>
          ) : null}

          {isMarkdown && isTextLike ? (
            <Segmented<ReaderFileViewMode>
              size="sm"
              ariaLabel="切换 Markdown 预览与源码"
              value={tab.viewMode}
              onValueChange={onChangeViewMode}
              options={[
                { value: "preview", label: "预览" },
                { value: "source", label: "源码" },
              ]}
            />
          ) : null}

          {isHtml && !isOversizedHtml && onOpenHtmlPreview ? (
            <Segmented<ReaderFileViewMode>
              size="sm"
              ariaLabel="切换 HTML 预览与源码"
              value="source"
              onValueChange={mode => {
                if (mode === "preview") onOpenHtmlPreview(tab.path);
              }}
              options={[
                { value: "preview", label: "预览" },
                { value: "source", label: "源码" },
              ]}
            />
          ) : null}

          {/* 用户要求信息栏右侧为“换行 → 原始/紧凑布局”；参照 Markdown 源码/预览按钮，文字表示点击后的目标模式，不使用选中高亮。
              用户要求表格默认紧凑布局且保留手动切换；缺省状态按紧凑处理，第一次点击切换原始布局。 */}
          {previewKind === "spreadsheet" ? (
            <Button
              variant="secondary"
              size="sm"
              compact
              onClick={() => {
                if (onToggleSpreadsheetLayout) onToggleSpreadsheetLayout();
                else setLocalSheetLayout(prev => (prev === "compact" ? "original" : "compact"));
              }}
              className="h-7 min-h-7 min-w-0 px-2"
            >
              {sheetLayout === "compact" ? "原始布局" : "紧凑布局"}
            </Button>
          ) : null}
        </div>
      </div>

      {/* 用户要求：超过 4 MiB 大文本与大 HTML 不显示 4 MiB 提示条及手动分窗按钮条，直接以源码滚动自动加载后续分段。 */}

      {tab.loadState === "loading" && !fileData ? (
        <StateStage className="px-4">
          <StateBlock kind="loading" title="正在读取文件内容…" />
        </StateStage>
      ) : tab.loadState === "error" && !fileData ? (
        <StateStage className="px-4">
          <StateBlock
            kind="error"
            title="无法读取文件内容"
            description={tab.errorMessage || "文件不存在、不可读或授权已失效。"}
            actions={
              onRefresh ? (
                <Button variant="secondary" size="sm" onClick={onRefresh}>
                  重试
                </Button>
              ) : undefined
            }
          />
        </StateStage>
      ) : !fileData ? (
        <StateStage className="px-4">
          <StateBlock kind="empty" title="暂无可预览的文件内容" />
        </StateStage>
      ) : previewKind === "directory" ? (
        // 用户要求直接预览目录路径（含符号链接目录）时展示目录列表；沿用文件树排序、图标与条目样式，
        // 子目录在当前预览区进入，文件沿用既有打开入口，并按当前响应真实根目录解析以兼容引擎目录。
        <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain py-1.5" data-reader-preview="directory">
          {(fileData.directoryEntries ?? []).length === 0 ? (
            <StateStage className="px-4">
              <StateBlock kind="empty" title="该目录为空" />
            </StateStage>
          ) : (
            <div role="list" aria-label="目录内容" className="flex flex-col">
              {[...(fileData.directoryEntries ?? [])]
                .sort((a, b) => (a.isDirectory !== b.isDirectory ? (a.isDirectory ? -1 : 1) : a.name.localeCompare(b.name, "zh-Hans-CN", { numeric: true })))
                .map(entry => {
                  const targetPath = resolveRelativeFileLink(entry.path || entry.name, `${tab.path}/_`, fileData.root) ?? entry.path;
                  const isUnsupported = entry.kind === "unsupported";
                  return (
                    <button
                      key={entry.path}
                      type="button"
                      disabled={isUnsupported}
                      onClick={() => onOpenFileLink?.(targetPath)}
                      className={cn(
                        "elves-focus-ring flex h-8 w-full items-center gap-2 border-0 bg-transparent px-3 text-left text-[length:var(--control-font-size-md,13px)] text-fg hover:bg-hover",
                        isUnsupported ? "cursor-not-allowed opacity-60" : "cursor-pointer",
                      )}
                    >
                      <FileIcon path={entry.path} folder={entry.isDirectory} />
                      <span className="min-w-0 flex-1 truncate">{displayWorkspaceName(entry.name || entry.path)}</span>
                      <FileEntryTrailingMeta entry={entry} />
                    </button>
                  );
                })}
            </div>
          )}
        </div>
      ) : previewKind === "image" ? (
        <ImageFilePreviewer
          filePath={tab.path}
          fileData={fileData}
          visible={visible}
          sourceOwner={tab.id}
          isDesktopClient={isDesktopClient}
          isAndroidContainer={isAndroidContainer}
          onOpenInDefaultApp={onOpenInDefaultApp}
          onDownloadFile={onDownloadFile}
        />
      ) : previewKind === "audio" || previewKind === "video" ? (
        <MediaFilePreviewer
          filePath={tab.path}
          kind={previewKind}
          fileData={fileData}
          visible={visible}
          onOpenInDefaultApp={onOpenInDefaultApp}
          onDownloadFile={onDownloadFile}
        />
      ) : previewKind === "pdf" || previewKind === "document" ? (
        <RichDocumentPreviewer
          filePath={tab.path}
          fileData={fileData}
          onRequestFormat={onRequestFormat}
          hideHeader
          localPage={localDocumentPage}
          onLocalPageChange={setLocalDocumentPage}
        />
      ) : previewKind === "spreadsheet" ? (
        <SpreadsheetPreviewer fileData={fileData} wrapLines={tab.wrapLines} layout={sheetLayout} onRequestFormat={onRequestFormat} />
      ) : previewKind === "archive" ? (
        <ArchiveTreePreviewer fileData={fileData} onRequestFormat={onRequestFormat} hideHeader />
      ) : previewKind === "unavailable" ? (
        <UnavailableFileCard
          filePath={tab.path}
          fileData={fileData}
          onOpenInDefaultApp={onOpenInDefaultApp}
          onDownloadFile={onDownloadFile}
          onRequestFormat={onRequestFormat}
        />
      ) : (
        <div
          ref={scrollRef}
          onWheel={() => {
            lastGestureScrollRef.current.userDriven = true;
          }}
          onTouchMove={() => {
            lastGestureScrollRef.current.userDriven = true;
          }}
          onScroll={handleReaderScroll}
          className="min-h-0 flex-1 overflow-auto overscroll-contain"
        >
          {/* 按 v0.1.3 基线还原（UIP-0338）：移除多余外层 px-4 py-3 包装容器，由 .markdown.session-files-markdown 自身承载 padding: 16px、width: 658px 与 overflow-wrap: anywhere。 */}
          {showMarkdownPreview ? (
            <MarkdownView
              text={fileData.text}
              fileDocument
              documentTarget={documentTarget}
              documentVisible={visible}
              onDocumentReady={restoreReadingPosition}
              onOpenFileLink={handleOpenMarkdownFileLink}
              onPreviewMedia={target => setMarkdownLightbox({ open: true, src: target.src, alt: target.alt || tab.path, isDiagram: target.kind === "mermaid" })}
              onCopyCode={code => (onCopyText ? onCopyText(code) : void copyClipboardText(code))}
            />
          ) : (
            <div
              ref={codeRootRef}
              onMouseUp={inspectCodeSelection}
              onKeyUp={inspectCodeSelection}
              style={{
                height: `${codeLineVirtualizer.getTotalSize() + 16}px`,
                minHeight: "100%",
                minWidth: "100%",
                width: !tab.wrapLines ? "max-content" : "100%",
                position: "relative",
              }}
              className="py-2 font-mono text-[length:var(--file-reading-font-size,13px)] leading-[1.6] text-fg"
            >
              {/* 用户要求：行号列宽度自适应全文件保持一致，行号区域颜色与右边框对齐 v0.1.3 基线并全高贯通（短文件底部不截断）。 */}
              {showLineNumbers ? (
                <div
                  aria-hidden="true"
                  data-no-quote="true"
                  data-file-line-gutter-track="true"
                  style={{ width: gutterWidthCss }}
                  className="session-tools-line-gutter-track pointer-events-none absolute inset-y-0 left-0 border-r border-line bg-[color-mix(in_srgb,var(--side)_70%,transparent)]"
                />
              ) : null}
              {!tab.wrapLines && widestLineText ? (
                <div
                  aria-hidden="true"
                  data-no-quote="true"
                  className="pointer-events-none invisible flex h-0 select-none overflow-hidden font-mono text-[length:var(--file-reading-font-size,13px)] leading-[1.6]"
                >
                  {showLineNumbers ? <span style={{ width: gutterWidthCss, flex: `0 0 ${gutterWidthCss}` }} className="shrink-0 px-[1ch]" /> : null}
                  <code className="whitespace-pre px-3">{widestLineText}</code>
                </div>
              ) : null}
              {autoLoadingDir === "prev" ? (
                <div
                  data-text-window-autoloading="prev"
                  className="pointer-events-none absolute inset-x-0 top-0 z-10 flex justify-center bg-bg/85 py-1 text-[length:var(--control-font-size-sm,12px)] text-muted backdrop-blur-[2px]"
                >
                  正在加载更早内容…
                </div>
              ) : null}
              {virtualCodeRows.map(virtualRow => {
                const lineNo = virtualRow.index + 1;
                const lineText = lines.get(virtualRow.index);
                const renderTokens = getHighlightedLineTokens(highlightSnapshot, codeHighlightKey, virtualRow.index, lineText);
                const isTargetLine = tab.line === lineNo && windowNav.isAtStart;
                const linePrefix = windowNav.enabled && !windowNav.isAtStart ? `+${lineNo}` : String(lineNo);
                return (
                  <div
                    key={virtualRow.key}
                    data-index={virtualRow.index}
                    data-file-line={lineNo}
                    ref={codeLineVirtualizer.measureElement}
                    style={{
                      position: "absolute",
                      top: 8,
                      left: 0,
                      minWidth: "100%",
                      width: !tab.wrapLines ? "max-content" : "100%",
                      transform: `translateY(${virtualRow.start}px)`,
                    }}
                    className={cn("flex items-stretch", isTargetLine && "bg-[color-mix(in_srgb,var(--accent-solid,var(--primary-bg))_14%,transparent)]")}
                  >
                    {showLineNumbers ? (
                      <span
                        aria-hidden="true"
                        data-no-quote="true"
                        data-file-line-number="true"
                        style={{ width: gutterWidthCss, flex: `0 0 ${gutterWidthCss}` }}
                        className={cn(
                          "session-tools-line-number shrink-0 select-none px-[1ch] text-right tabular-nums",
                          isTargetLine ? "text-fg-secondary" : "text-muted",
                        )}
                      >
                        {linePrefix}
                      </span>
                    ) : null}
                    <code className={cn("flex-1 select-text px-3", tab.wrapLines ? "whitespace-pre-wrap break-all" : "whitespace-pre")}>
                      {renderTokens
                        ? renderTokens.map((tok, tokIdx) =>
                            tok.className ? (
                              <span key={tokIdx} className={tok.className}>
                                {tok.text}
                              </span>
                            ) : (
                              tok.text
                            ),
                          )
                        : lineText || " "}
                    </code>
                  </div>
                );
              })}
              {autoLoadingDir === "next" ? (
                <div
                  data-text-window-autoloading="next"
                  className="pointer-events-none absolute inset-x-0 bottom-0 z-10 flex justify-center bg-bg/85 py-1 text-[length:var(--control-font-size-sm,12px)] text-muted backdrop-blur-[2px]"
                >
                  正在加载后续内容…
                </div>
              ) : null}
            </div>
          )}
        </div>
      )}

      <SharedImageLightbox
        open={markdownLightbox.open && visible}
        onOpenChange={open => setMarkdownLightbox(prev => ({ ...prev, open }))}
        src={markdownLightbox.src}
        originalSrc={markdownLightbox.src}
        alt={markdownLightbox.alt}
        sourceOwner={tab.id}
        allowSvg={markdownLightbox.isDiagram}
        isDiagram={markdownLightbox.isDiagram}
        isDesktopClient={isDesktopClient}
        isAndroidContainer={isAndroidContainer}
      />
    </div>
  );
}
