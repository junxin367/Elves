import { Badge, Button, FileIcon, Icon, Segmented, StateBlock, StateStage, cn } from "@elves/ui";
import { copyText as copyClipboardText } from "@elves/ui/lib/clipboard";
import { useVirtualizer } from "@tanstack/react-virtual";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { type FileCodeHighlightSnapshot, buildFileCodeHighlightKey, createFileCodeHighlightDriver } from "../../engines/highlight/sharedHighlighter";
import { MarkdownView } from "../../engines/markdown";
import { useTextIndex } from "../../workers/document/useTextIndex";
import {
  type FileWindowLocalError,
  PREVIEW_CONTROLS_SHELL_STYLE,
  invalidateWorkspaceFilePreview,
  parseFileWindowRequestError,
  resolveFileWindowBannerState,
} from "../runtime/readerController";
import { type ReaderCodeQuotePayload, extractCodeSelectionQuote } from "./MediaLightboxDialogs";
import {
  DirectoryPreviewBody,
  type FileDetailViewProps,
  type InFlightTextWindowState,
  type ShortViewportAutofillState,
  TEXT_WINDOW_AUTOLOAD_THRESHOLD_PX,
  applyTextWindowLayoutSync,
  executeTextWindowAutoLoad,
  maybeAutofillShortTextViewport,
  renderVirtualSourceCodeView,
} from "./ReaderContentViewsParts";
import { useRestoredScrollTop } from "./ReaderListViews";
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
import { type ReaderFileFormatRequest, type ReaderFileViewMode, computeTextWindowNavigation, resolveRelativeFileLink } from "./readerStore";
import {
  type PendingTextWindowScrollComp,
  computeTextWindowAutoLoadDirection,
  deriveFileDetailViewMeta,
  markTabManualViewModePreference,
} from "./readerStoreHelpers";
import { createPreviewControlsScrollController } from "./sideSessionMenuHooks";
import { MatchTickRail, TabSearchD1Layer } from "./TabSearchMorphBar";
import { useTabSearchStore } from "./tabSearchStore";
import { useFileDetailTabSearch } from "./useFileDetailTabSearch";
import { useFileLineHeight } from "./useReaderHooks";
import { isVirtualSourceHeightCapped, mapDomScrollTopToVirtual } from "./virtualSourceLayout";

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

export type { FileDetailViewProps, ReaderCodeQuotePayload };

const INITIAL_MARKDOWN_LIGHTBOX: {
  readonly open: boolean;
  readonly src: string;
  readonly alt: string;
  readonly isDiagram: boolean;
  readonly trigger: HTMLElement | null;
} = { open: false, src: "", alt: "", isDiagram: false, trigger: null };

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
  searchStore = useTabSearchStore,
  hideDetailHeader = false,
  isDesktopClient = false,
  isAndroidContainer = false,
  // 按 6072e9be6 恢复（LP-0347）：旧位置 assets/harness/session-files.js:1191，默认关闭 HTML 隔离预览。
  allowHtmlPreview = false,
  onChangeViewMode,
  onToggleWrapLines,
  onToggleSpreadsheetLayout,
  onLoadTextWindow,
  onRequestFormat,
  onOpenFileLink,
  onOpenHtmlPreview,
  onOpenExternalHtml,
  onOpenInDefaultApp,
  onDownloadFile,
  onCopyText,
  onCopyCode,
  onQuoteCode,
  onItemContextMenu,
  onItemHoverPrefetch,
  onItemImmediatePrefetch,
  onItemHoverCancel,
  onRefresh,
  onScrollTopChange,
}: FileDetailViewProps) {
  const { ref: scrollRef, handleScroll } = useRestoredScrollTop(tab.id, tab.scrollTop, onScrollTopChange);
  const rootRef = useRef<HTMLDivElement | null>(null);
  const codeRootRef = useRef<HTMLDivElement | null>(null);
  const controlsShellRef = useRef<HTMLDivElement | null>(null);
  const controlsBarRef = useRef<HTMLDivElement | null>(null);
  const previewBodyRef = useRef<HTMLDivElement | null>(null);
  const isSearchingRef = useRef(false);
  const visibleRef = useRef(visible);
  visibleRef.current = visible;
  const controlsScrollRef = useRef<ReturnType<typeof createPreviewControlsScrollController> | null>(null);
  const inFlightWindowRef = useRef<InFlightTextWindowState | null>(null);
  const pendingScrollCompRef = useRef<PendingTextWindowScrollComp | null>(null);
  const suppressAutoLoadRef = useRef(false);
  const tailPositionedTabRef = useRef<Set<string>>(new Set());
  const autofillCountRef = useRef<ShortViewportAutofillState>({ tabId: "", count: 0, lastEnd: -1 });
  const [autoLoadingDir, setAutoLoadingDir] = useState<"prev" | "next" | null>(null);
  const [formatLoading, setFormatLoading] = useState(false);
  const [localWindowError, setLocalWindowError] = useState<FileWindowLocalError | null>(null);
  const [pendingQuote, setPendingQuote] = useState<ReaderCodeQuotePayload | null>(null);
  const [localSheetLayout, setLocalSheetLayout] = useState<"compact" | "original">("compact");
  const [activeSheetIdx, setActiveSheetIdx] = useState(0);
  const [localDocumentPage, setLocalDocumentPage] = useState(0);
  const [localStatusNotice, setLocalStatusNotice] = useState<string | null>(null);
  const [markdownLightbox, setMarkdownLightbox] = useState(INITIAL_MARKDOWN_LIGHTBOX);
  const [cappedDomScrollTop, setCappedDomScrollTop] = useState(0);

  const fileData = tab.fileData;
  const { effectivePath, previewKind, isMarkdown, isHtml, isOversizedHtml, isTextLike, showMarkdownPreview, displayPath, displayBaseName, fileSizeLabel } =
    deriveFileDetailViewMeta(tab, fileData, allowHtmlPreview);
  // 用户定稿（UIP-0333）：保留新版文件详情页头（含文件图标、刷新按钮，不加回 Git 分支），
  // 仅当路径与文件名相同（例如根目录文件 Cargo.lock / AGENTS.md）时省略第二行重复路径，确保根目录文件名只出现 1 次。
  const showDetailPathSubtitle = Boolean(displayPath && displayPath.replace(/^(?:\.[\\/])+/u, "") !== displayBaseName);
  const sheetLayout = onToggleSpreadsheetLayout ? (tab.spreadsheetLayout ?? "compact") : localSheetLayout;
  // 用户要求：文件查看去除「行号」按钮，源码视图默认始终显示行号。
  const showLineNumbers = true;
  // 用户要求：PDF、文档与归档原本独立的第 3 层信息/操作栏合并为一行放入第 2 层文件容量位置。
  const docHeaderState = useMemo(
    () =>
      fileData && (previewKind === "pdf" || previewKind === "document")
        ? computeRichDocumentHeaderState(fileData, localDocumentPage, Boolean(onRequestFormat))
        : null,
    [fileData, localDocumentPage, onRequestFormat, previewKind],
  );
  const archiveHeaderState = useMemo(() => (fileData && previewKind === "archive" ? computeArchiveHeaderState(fileData) : null), [fileData, previewKind]);
  const isStaticMediaPreviewRef = useRef(false);
  isStaticMediaPreviewRef.current = previewKind === "image" || previewKind === "audio" || previewKind === "video";
  // 按 6072e9be6 恢复（LP-0766）：旧位置 assets/harness/session-files.js:2175-2207，
  // 包装格式分页切换请求，请求期间展示「正在读取…」，非 401 失败附带「重新打开」按钮。
  const handleRequestFormat = useCallback(
    (request: ReaderFileFormatRequest) => {
      if (!onRequestFormat) return;
      setLocalWindowError(null);
      setFormatLoading(true);
      try {
        const result = onRequestFormat(request);
        if (result && typeof (result as PromiseLike<unknown>).then === "function") {
          Promise.resolve(result)
            .catch(error => setLocalWindowError(parseFileWindowRequestError(error)))
            .finally(() => setFormatLoading(false));
        } else {
          setFormatLoading(false);
        }
      } catch (error) {
        setFormatLoading(false);
        setLocalWindowError(parseFileWindowRequestError(error));
      }
    },
    [onRequestFormat],
  );
  const wrappedOnRequestFormat = onRequestFormat ? handleRequestFormat : undefined;
  const handleDocumentGoPage = useCallback(
    (nextPage: number) => {
      if (!docHeaderState) return;
      const clamped = Math.max(0, Math.min(docHeaderState.displayPageCount - 1, nextPage));
      if (docHeaderState.useServerPaging) wrappedOnRequestFormat?.({ page: clamped });
      else setLocalDocumentPage(clamped);
    },
    [docHeaderState, wrappedOnRequestFormat],
  );
  // 用户要求两种文件预览的第二行随阅读手势渐隐、收起；只处理用户输入，不把缓存恢复和布局变化当成滚动意图。（LP-0761 按 6072e9be6 恢复）
  // 复用 createPreviewControlsScrollController 统一实现 wheel/touch 渐进收展、内层滚动区保护与 controls focusin 键盘聚焦自动展开（图片/音视频不激活）。
  const hasFileData = Boolean(fileData);
  useEffect(() => {
    const shell = controlsShellRef.current;
    const controls = controlsBarRef.current;
    const body = scrollRef.current ?? previewBodyRef.current;
    if (!shell || !controls || !body) return;
    const ctrl = createPreviewControlsScrollController({
      shell,
      body,
      controls,
      // 用户要求（UI-041）：收起后 shell 自身会置 inert=true，须只检测父级容器是否处于后台 inert，避免命中自身导致下滑无法恢复操作栏。
      isActive: () => visibleRef.current && !isStaticMediaPreviewRef.current && !isSearchingRef.current && !shell.parentElement?.closest("[inert]"),
    });
    controlsScrollRef.current = ctrl;
    return () => {
      ctrl.dispose();
      if (controlsScrollRef.current === ctrl) controlsScrollRef.current = null;
    };
  }, [hasFileData, previewKind, scrollRef, tab.id]);

  useEffect(() => {
    controlsScrollRef.current?.reset();
  }, [previewKind, tab.id, visible]);
  // 按 6072e9be6 恢复（LP-0746 / LP-0750）：旧位置 assets/harness/session-files.js:1981-1988，媒体 HEAD 探活 401/403/404/409/410 通知外层清缓存并按 401 触发未授权处理
  const handleInvalidatePreview = useCallback(
    (status: number) => {
      invalidateWorkspaceFilePreview(tab.scopeKey, tab.id, status, fileData);
    },
    [fileData, tab.id, tab.scopeKey],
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
    setFormatLoading(false);
    setLocalWindowError(null);
    setActiveSheetIdx(tab.fileData?.spreadsheet?.activeSheetIndex ?? 0);
    setLocalDocumentPage(0);
    setLocalStatusNotice(null);
  }, [tab.id]);

  useEffect(() => {
    if (inFlightWindowRef.current && !inFlightWindowRef.current.asyncHandled) {
      inFlightWindowRef.current = null;
      setAutoLoadingDir(null);
    }
  }, [fileData?.windowStart, fileData?.windowEnd]);

  const triggerWindowAutoLoad = useCallback(
    (direction: "prev" | "next"): boolean =>
      executeTextWindowAutoLoad({
        direction,
        tabId: tab.id,
        fileVersion: fileData?.fileVersion,
        visible,
        isTextLike,
        showMarkdownPreview,
        linesPending: lines.pending,
        windowNav,
        scrollRef,
        inFlightWindowRef,
        pendingScrollCompRef,
        onLoadTextWindow,
        setAutoLoadingDir,
        setLocalWindowError,
      }),
    [fileData?.fileVersion, isTextLike, lines.pending, onLoadTextWindow, scrollRef, showMarkdownPreview, tab.id, visible, windowNav],
  );

  // 大文本滚动至距顶部/底部阈值内时自动请求上一段/下一段，不展示手动分窗按钮条。
  const handleReaderScroll = useCallback(() => {
    handleScroll();
    const el = scrollRef.current;
    if (!el) return;
    setCappedDomScrollTop(prev => (prev === el.scrollTop ? prev : el.scrollTop));
    if (!suppressAutoLoadRef.current && isTextLike && !showMarkdownPreview) {
      const nextDir = computeTextWindowAutoLoadDirection(el, windowNav, TEXT_WINDOW_AUTOLOAD_THRESHOLD_PX);
      if (nextDir) triggerWindowAutoLoad(nextDir);
    }
  }, [handleScroll, isTextLike, scrollRef, showMarkdownPreview, triggerWindowAutoLoad, windowNav]);

  const handleManualViewModeChange = useCallback(
    (mode: ReaderFileViewMode) => {
      markTabManualViewModePreference(tab.id, mode);
      onChangeViewMode(mode);
    },
    [onChangeViewMode, tab.id],
  );

  const handleOpenMarkdownLink = useCallback(
    (kind: "file" | "browser", href: string, line?: number | null) => {
      // 用户要求 harness 文件也能查看；相对链接须沿当前文件的真实根目录解析，不能落回会话项目。（LP-0765 按 6072e9be6 恢复）
      // 按 6072e9be6 恢复（LP-0754 / LP-0609）：旧位置 assets/harness/features/local-files.js:60-64 与 session-files.js:2105-2119，
      // 保留真实来源（sourceThreadId / sourceProjectId / new: 新建项目）经 elves-open-local-file 交给平台浏览器打开，不借用主会话。
      const resolved = resolveRelativeFileLink(href, effectivePath, fileData?.root);
      if (!resolved) {
        setLocalStatusNotice("该路径超出了当前项目。");
        return;
      }
      setLocalStatusNotice(null);
      if (kind === "file") {
        onOpenFileLink?.(resolved, line);
        return;
      }
      if (!tab.sourceThreadId && !tab.sourceProjectId && onOpenExternalHtml) {
        onOpenExternalHtml(resolved);
      } else if (typeof window !== "undefined" && typeof CustomEvent === "function") {
        const match = /^(thread|new|project):(.+)$/.exec(tab.scopeKey);
        const threadId = tab.sourceThreadId || (!tab.sourceProjectId && match?.[1] === "thread" ? match[2] : null);
        const projectId = tab.sourceProjectId || (!tab.sourceThreadId && (match?.[1] === "new" || match?.[1] === "project") ? match[2] : null);
        window.dispatchEvent(new CustomEvent("elves-open-local-file", { detail: { path: resolved, threadId, projectId } }));
      }
    },
    [effectivePath, fileData?.root, onOpenExternalHtml, onOpenFileLink, tab.scopeKey, tab.sourceProjectId, tab.sourceThreadId],
  );
  // 用户要求：行号列宽度按当前文件最大行号标签（含分窗非首段“+”前缀）自适应计算并锁定全行统一宽度，
  // 两侧保留与 v0.1.3 一致的 1ch 内边距（box-sizing: border-box 总宽 = max(3, digits) + 2ch），避免 +9/+10 错位。
  const maxLineLabelLen = String(Math.max(1, lines.length)).length + (windowNav.enabled && !windowNav.isAtStart ? 1 : 0);
  const gutterWidthCss = `${Math.max(3, maxLineLabelLen) + 2}ch`;
  const widestLineText = tab.wrapLines ? "" : lines.get(lines.widest);

  const lineHeight = useFileLineHeight();
  const estimatedRawHeight = (!isTextLike || showMarkdownPreview ? 0 : lines.length) * lineHeight;
  const isHeightCapped = isVirtualSourceHeightCapped(estimatedRawHeight, 16);
  // 阶段 1（A1-2）：首次打开大代码文件时首帧先按最小 overscan 渲染视口行，下一帧再扩至 20，避免首次挂载与行测量形成 >50ms 停顿。
  const [codeOverscanExpanded, setCodeOverscanExpanded] = useState(false);
  useEffect(() => {
    if (!visible || !isTextLike || showMarkdownPreview || lines.pending || lines.length <= 0) {
      setCodeOverscanExpanded(false);
      return;
    }
    if (typeof requestAnimationFrame !== "function") {
      setCodeOverscanExpanded(true);
      return;
    }
    const raf = requestAnimationFrame(() => setCodeOverscanExpanded(true));
    return () => cancelAnimationFrame(raf);
  }, [isTextLike, lines.length, lines.pending, showMarkdownPreview, tab.id, visible]);
  const codeLineVirtualizer = useVirtualizer<HTMLDivElement, Element>({
    count: !isTextLike || showMarkdownPreview ? 0 : lines.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: () => lineHeight,
    getItemKey: idx => `${tab.id}:L${idx + 1}`,
    overscan: codeOverscanExpanded ? 20 : 2,
    ...(isHeightCapped
      ? {
          observeElementOffset: (instance, cb) => {
            const el = instance.scrollElement;
            if (!el) return;
            const emit = (isScrolling: boolean) => cb(mapDomScrollTopToVirtual(el.scrollTop, estimatedRawHeight, el.clientHeight, 16), isScrolling);
            emit(false);
            const onScroll = () => emit(true);
            el.addEventListener("scroll", onScroll, { passive: true });
            return () => el.removeEventListener("scroll", onScroll);
          },
        }
      : {}),
  });

  const fileSearch = useFileDetailTabSearch({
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
    linesPending: lines.pending,
    lineCount: lines.length,
    getLine: lines.get,
    codeLineVirtualizer,
    rootRef,
    scrollRef,
    codeRootRef,
    previewBodyRef,
    activeSheetIdx,
    localDocumentPage,
    hasOpenHtmlPreview: Boolean(onOpenHtmlPreview),
    onSwitchMarkdownMode: handleManualViewModeChange,
    onSwitchToHtmlPreview: onOpenHtmlPreview ? () => onOpenHtmlPreview(tab.path) : undefined,
  });
  isSearchingRef.current = fileSearch.isSearching;

  useEffect(() => {
    if (fileSearch.isSearching) {
      controlsScrollRef.current?.reset();
    }
  }, [fileSearch.isSearching]);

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
    applyTextWindowLayoutSync({
      scrollRef,
      linesPending: lines.pending,
      isTextLike,
      showMarkdownPreview,
      visible,
      tab,
      windowNav,
      pendingScrollCompRef,
      suppressAutoLoadRef,
      tailPositionedTabRef,
      codeLineVirtualizer,
      onScrollTopChange,
    });
  }, [codeLineVirtualizer, isTextLike, lines.length, lines.pending, onScrollTopChange, scrollRef, showMarkdownPreview, tab, visible, windowNav]);

  // 单行超长文件等首段未填满视口导致无法滚动时，自动补齐后续分段（每标签最多连续 3 次防死循环）
  useEffect(() => {
    maybeAutofillShortTextViewport({
      linesPending: lines.pending,
      visible,
      isTextLike,
      showMarkdownPreview,
      windowNav,
      hasOnLoadTextWindow: Boolean(onLoadTextWindow),
      tabId: tab.id,
      scrollRef,
      inFlightWindowRef,
      suppressAutoLoadRef,
      autofillCountRef,
      triggerNext: () => {
        triggerWindowAutoLoad("next");
      },
    });
  }, [isTextLike, lines.length, lines.pending, onLoadTextWindow, scrollRef, showMarkdownPreview, tab.id, triggerWindowAutoLoad, visible, windowNav]);

  useEffect(() => {
    if (lines.pending || !tab.line || !isTextLike || showMarkdownPreview || lines.length === 0) return;
    const rawIdx = lines.rowForLine ? lines.rowForLine(tab.line) : tab.line - 1;
    const targetIdx = Math.max(0, Math.min(lines.length - 1, rawIdx));
    codeLineVirtualizer.scrollToIndex(targetIdx, { align: "center" });
  }, [codeLineVirtualizer, isTextLike, lines, lines.length, lines.pending, tab.id, tab.line, showMarkdownPreview, fileData?.text]);

  const inspectCodeSelection = useCallback(() => {
    if (!onQuoteCode) return;
    setPendingQuote(extractCodeSelectionQuote(codeRootRef.current, tab.path));
  }, [onQuoteCode, tab.path]);

  const bannerState = resolveFileWindowBannerState({
    scopeKey: tab.scopeKey,
    tabId: tab.id,
    tabErrorMessage: tab.errorMessage,
    formatLoading,
    autoLoadingDir,
    localWindowError,
  });
  const handleReopenFile = useCallback(() => {
    setLocalWindowError(null);
    onRefresh?.();
  }, [onRefresh]);

  return (
    <div
      ref={rootRef}
      tabIndex={-1}
      className="flex min-h-0 flex-1 flex-col outline-none"
      data-reader-view="file"
      data-file-path={tab.path}
      data-preview-kind={previewKind}
    >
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
          按 v0.1.3 基线还原（UIP-0338）：信息栏按基线 30px 最小高度与 1px 上下内边距收紧，保持 Segmented（UIP-0337）与换行按钮（UIP-0335）不裁剪，并使 Markdown 正文顶边回到 134px。
          按 6072e9be6 恢复（LP-0761）：旧位置 assets/harness/session-files.js:829-902，包裹 session-preview-controls 渐进收展壳并响应 focusin 自动展开。 */}
      <div ref={controlsShellRef} className="session-preview-controls shrink-0" style={PREVIEW_CONTROLS_SHELL_STYLE}>
        <div className="session-preview-controls-content min-h-0 overflow-hidden">
          <div
            ref={controlsBarRef}
            data-searching={fileSearch.isSearching ? "true" : "false"}
            className="session-tools-detail-controls flex min-h-[30px] shrink-0 flex-wrap items-center justify-between gap-x-2 gap-y-1 border-b border-line bg-side/40 px-3 py-[1px] elves-tab-search-morph-host"
          >
            <div aria-hidden={fileSearch.isSearching ? "true" : undefined} inert={fileSearch.isSearching} className="elves-tab-search-normal-layer">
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
                {docHeaderState ? (
                  <RichDocumentHeaderActions state={docHeaderState} onGoPage={handleDocumentGoPage} onRequestFormat={wrappedOnRequestFormat} />
                ) : null}
                {archiveHeaderState ? <ArchiveHeaderActions state={archiveHeaderState} onRequestFormat={wrappedOnRequestFormat} /> : null}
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
                    onValueChange={handleManualViewModeChange}
                    options={[
                      // 按 6072e9be6 恢复（LP-0765）：旧位置 assets/harness/session-files.js:1951
                      { value: "preview", label: "预览", title: "切换到预览" },
                      { value: "source", label: "源码", title: "切换到源码" },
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
                      // 按 6072e9be6 恢复（LP-0765）：旧位置 assets/harness/session-files.js:1951
                      { value: "preview", label: "预览", title: "切换到预览" },
                      { value: "source", label: "源码", title: "切换到源码" },
                    ]}
                  />
                ) : null}

                {/* 用户要求信息栏右侧为“自动换行 → 原始/紧凑布局”（UIP-0335 保留「换行」）；参照 Markdown 源码/预览按钮，文字表示点击后的目标模式，不使用选中高亮。（LP-0762 按 6072e9be6 恢复）
                  用户要求表格默认紧凑布局且保留手动切换；缺省状态按紧凑处理，第一次点击切换原始布局。（LP-0765 旧位置 session-files.js:1949） */}
                {previewKind === "spreadsheet" ? (
                  <Button
                    variant="secondary"
                    size="sm"
                    compact
                    aria-label="切换原始布局和紧凑布局"
                    title={sheetLayout === "compact" ? "切换到原始布局" : "切换到紧凑布局"}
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

            {fileSearch.canSearch ? (
              <TabSearchD1Layer
                entry={fileSearch.entry}
                total={fileSearch.total}
                error={fileSearch.error}
                placeholder={fileSearch.placeholder}
                scopeAction={fileSearch.scopeAction}
                onQueryChange={q => searchStore.getState().setQuery(tab.scopeKey, tab.id, q)}
                onToggleOption={opt => searchStore.getState().toggleOption(tab.scopeKey, tab.id, opt)}
                onStep={delta => searchStore.getState().stepMatch(tab.scopeKey, tab.id, delta, fileSearch.total)}
                onClose={fileSearch.onClose}
              />
            ) : null}
          </div>
        </div>
      </div>

      {/* 用户要求：超过 4 MiB 大文本与大 HTML 不显示 4 MiB 提示条及手动分窗按钮条，直接以源码滚动自动加载后续分段。 */}

      {/* 按 6072e9be6 恢复（LP-0766）：旧位置 assets/harness/session-files.js:2182，分段/格式分页读取期间提示「正在读取…」。 */}
      {bannerState.isWindowOrFormatLoading ? (
        <div
          role="status"
          data-file-window-status="loading"
          className="session-tools-status shrink-0 border-b border-line bg-side/40 px-3 py-1.5 text-[length:var(--control-font-size-sm,12px)] text-muted"
        >
          正在读取…
        </div>
      ) : null}

      {/* 按 6072e9be6 恢复（LP-0764 / LP-0765 / LP-0766）：旧位置 assets/harness/session-files.js:1879-1894,2103,2196-2205，
          保留已有文件内容时刷新失败展示「正在显示上次内容：...」+「重试」、分段/格式非 401 失败展示错误+「重新打开」、越界链接拦截提示及旧版 Harness 截断降级提示。 */}
      {fileData &&
      (bannerState.effectiveErrorMessage || localStatusNotice || (previewKind !== "unavailable" && fileData.legacyLargeFile && fileData.message)) ? (
        <div
          role="status"
          data-file-status-banner="true"
          className={cn(
            "session-tools-status flex shrink-0 items-center justify-between gap-2 border-b border-line bg-side/40 px-3 py-1.5 text-[length:var(--control-font-size-sm,12px)]",
            bannerState.effectiveErrorMessage || localStatusNotice ? "text-danger-text" : "text-warning-text",
          )}
        >
          <span className="min-w-0 flex-1 [overflow-wrap:anywhere]">{localStatusNotice || bannerState.effectiveErrorMessage || fileData.message}</span>
          {!localStatusNotice && bannerState.effectiveErrorMessage && onRefresh && bannerState.canShowAction ? (
            <Button
              variant="secondary"
              size="sm"
              compact
              onClick={bannerState.isWindowOrFormatError ? handleReopenFile : onRefresh}
              className="h-6 min-h-6 shrink-0 px-2"
            >
              {bannerState.actionLabel}
            </Button>
          ) : null}
        </div>
      ) : null}

      {tab.loadState === "loading" && !fileData ? (
        <StateStage className="px-4">
          <StateBlock kind="loading" title="正在读取文件内容…" />
        </StateStage>
      ) : tab.loadState === "error" && !fileData ? (
        <StateStage className="px-4">
          <StateBlock
            kind="error"
            title="无法读取文件内容"
            description={bannerState.effectiveErrorMessage || "文件不存在、不可读或授权已失效。"}
            actions={
              onRefresh && bannerState.canShowAction ? (
                <Button variant="secondary" size="sm" onClick={bannerState.isWindowOrFormatError ? handleReopenFile : onRefresh}>
                  {bannerState.actionLabel}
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
        <div ref={previewBodyRef} className="relative flex min-h-0 flex-1 flex-col">
          <DirectoryPreviewBody
            fileData={fileData}
            tabPath={tab.path}
            sourceThreadId={tab.sourceThreadId}
            sourceProjectId={tab.sourceProjectId}
            onOpenFileLink={onOpenFileLink}
            onItemContextMenu={onItemContextMenu}
            onItemHoverPrefetch={onItemHoverPrefetch}
            onItemImmediatePrefetch={onItemImmediatePrefetch}
            onItemHoverCancel={onItemHoverCancel}
          />
          <MatchTickRail visible={visible && fileSearch.isSearching} ticks={fileSearch.ticks} activeIndex={fileSearch.clampedActiveIndex} />
        </div>
      ) : previewKind === "image" ? (
        <ImageFilePreviewer
          filePath={tab.path}
          fileData={fileData}
          visible={visible}
          sourceOwner={tab.id}
          isDesktopClient={isDesktopClient}
          isAndroidContainer={isAndroidContainer}
          onInvalidate={handleInvalidatePreview}
          onOpenInDefaultApp={onOpenInDefaultApp}
          onDownloadFile={onDownloadFile}
        />
      ) : previewKind === "audio" || previewKind === "video" ? (
        <MediaFilePreviewer
          filePath={tab.path}
          kind={previewKind}
          fileData={fileData}
          visible={visible}
          onInvalidate={handleInvalidatePreview}
          onOpenInDefaultApp={onOpenInDefaultApp}
          onDownloadFile={onDownloadFile}
        />
      ) : previewKind === "pdf" || previewKind === "document" ? (
        <div ref={previewBodyRef} className="relative flex min-h-0 flex-1 flex-col">
          <RichDocumentPreviewer
            filePath={tab.path}
            fileData={fileData}
            onRequestFormat={wrappedOnRequestFormat}
            hideHeader
            localPage={localDocumentPage}
            onLocalPageChange={setLocalDocumentPage}
          />
          <MatchTickRail visible={visible && fileSearch.isSearching} ticks={fileSearch.ticks} activeIndex={fileSearch.clampedActiveIndex} />
        </div>
      ) : previewKind === "spreadsheet" ? (
        <div ref={previewBodyRef} className="relative flex min-h-0 flex-1 flex-col">
          <SpreadsheetPreviewer
            fileData={fileData}
            wrapLines={tab.wrapLines}
            layout={sheetLayout}
            onRequestFormat={wrappedOnRequestFormat}
            searchOpen={fileSearch.isSearching}
            searchResult={fileSearch.spreadsheetSearchResult}
            searchActiveIndex={fileSearch.clampedActiveIndex}
            searchRevealSeq={fileSearch.entry.revealSeq}
            controlledSheetIdx={activeSheetIdx}
            onActiveSheetIdxChange={setActiveSheetIdx}
          />
          <MatchTickRail visible={visible && fileSearch.isSearching} ticks={fileSearch.ticks} activeIndex={fileSearch.clampedActiveIndex} />
        </div>
      ) : previewKind === "archive" ? (
        <div ref={previewBodyRef} className="relative flex min-h-0 flex-1 flex-col">
          <ArchiveTreePreviewer fileData={fileData} onRequestFormat={wrappedOnRequestFormat} hideHeader />
          <MatchTickRail visible={visible && fileSearch.isSearching} ticks={fileSearch.ticks} activeIndex={fileSearch.clampedActiveIndex} />
        </div>
      ) : previewKind === "unavailable" ? (
        <UnavailableFileCard
          filePath={tab.path}
          fileData={fileData}
          onOpenInDefaultApp={onOpenInDefaultApp}
          onDownloadFile={onDownloadFile}
          onRequestFormat={wrappedOnRequestFormat}
        />
      ) : (
        <div className="relative flex min-h-0 flex-1 flex-col">
          <div ref={scrollRef} onScroll={handleReaderScroll} className="min-h-0 flex-1 overflow-auto overscroll-contain">
            {/* 按 v0.1.3 基线还原（UIP-0338）：移除多余外层 px-4 py-3 包装容器，由 .markdown.session-files-markdown 自身承载 padding: 16px、width: 658px 与 overflow-wrap: anywhere。 */}
            {showMarkdownPreview ? (
              <MarkdownView
                text={fileData.text}
                fileDocument
                fileDocumentPath={effectivePath}
                fileDocumentThreadId={tab.sourceThreadId || (tab.scopeKey.startsWith("thread:") ? tab.scopeKey.slice("thread:".length) : undefined)}
                documentTarget={documentTarget}
                documentVisible={visible}
                onDocumentReady={restoreReadingPosition}
                onOpenFileLink={(href, line) => handleOpenMarkdownLink("file", href, line)}
                onOpenBrowser={isDesktopClient || isAndroidContainer ? href => handleOpenMarkdownLink("browser", href) : undefined}
                onPreviewMedia={target =>
                  setMarkdownLightbox({
                    open: true,
                    src: target.src,
                    alt: target.alt || tab.path,
                    isDiagram: target.kind === "mermaid",
                    trigger: (target as { readonly trigger?: HTMLElement | null }).trigger ?? null,
                  })
                }
                onCopyCode={onCopyCode ?? (code => (onCopyText ? onCopyText(code) : void copyClipboardText(code)))}
              />
            ) : (
              renderVirtualSourceCodeView({
                codeRootRef,
                scrollRef,
                codeLineVirtualizer,
                virtualCodeRows,
                lines,
                wrapLines: tab.wrapLines,
                showLineNumbers,
                gutterWidthCss,
                widestLineText,
                autoLoadingDir,
                highlightSnapshot,
                codeHighlightKey,
                targetLine: tab.line,
                windowNavIsAtStart: windowNav.isAtStart,
                windowNavEnabled: windowNav.enabled,
                cappedDomScrollTop,
                isSearching: fileSearch.isSearching,
                matchesByRow: fileSearch.lineSearchResult?.matchesByRow,
                clampedActiveIndex: fileSearch.clampedActiveIndex,
                onInspectSelection: inspectCodeSelection,
              })
            )}
          </div>
          <MatchTickRail visible={visible && fileSearch.isSearching} ticks={fileSearch.ticks} activeIndex={fileSearch.clampedActiveIndex} />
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
        returnFocusTo={markdownLightbox.trigger}
        isDesktopClient={isDesktopClient}
        isAndroidContainer={isAndroidContainer}
      />
    </div>
  );
}
