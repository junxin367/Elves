import { FileIcon, StateBlock, StateStage, cn } from "@elves/ui";
import type { VirtualItem, Virtualizer } from "@tanstack/react-virtual";
import { type MouseEvent, type MutableRefObject, type RefObject, useEffect, useState } from "react";
import { type FileCodeHighlightSnapshot, getHighlightedLineTokens } from "../../engines/highlight/sharedHighlighter";
import { type FileWindowLocalError, parseFileWindowRequestError } from "../runtime/readerController";
import type { ReaderCodeQuotePayload } from "./MediaLightboxDialogs";
import { FileEntryTrailingMeta } from "./ReaderListViews";
import { useWorkspaceRowGesture } from "./ReaderListViewsParts";
import {
  type ReaderFileContent,
  type ReaderFileContextTarget,
  type ReaderFileFormatRequest,
  type ReaderFileViewMode,
  type ReaderFileWindowRequest,
  type ReaderTab,
  type TextWindowNavigationState,
  displayWorkspaceName,
  displayWorkspacePath,
  normalizeReaderPath,
} from "./readerStore";
import {
  type PendingTextWindowScrollComp,
  advanceShortViewportAutofill,
  computeTextWindowScrollCompensation,
  createPendingWindowScrollComp,
  getParentDirectoryPath,
  resolveDirectoryPreviewTarget,
  shouldAutoPositionTextWindowTail,
  sortDirectoryPreviewEntries,
} from "./readerStoreHelpers";
import type { TabSearchStoreHook } from "./tabSearchStore";
import { renderSourceLineWithSearchHits } from "./useFileDetailTabSearch";
import { computeVirtualSourceHeightPx, computeVirtualSourceRowTranslateY, mapDomScrollTopToVirtual } from "./virtualSourceLayout";

// 用户要求：超过 4 MiB 大文本（含超大 HTML 源码与大日志）改为滚动自动加载，去掉分窗按钮条与 4 MiB 提示条；
// 距上下边界 240px 内自动请求相邻 256 KiB 分段，并与 2 MiB 滑动窗口配合执行顶部滚动位置补偿。
export const TEXT_WINDOW_AUTOLOAD_THRESHOLD_PX = 240;
export const TEXT_WINDOW_SHORT_VIEWPORT_MAX_AUTOFILLS = 3;

export interface FileDetailViewProps {
  tab: ReaderTab;
  authEpoch?: number;
  visible?: boolean;
  searchStore?: TabSearchStoreHook;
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
  onRequestFormat?: (request: ReaderFileFormatRequest) => void | Promise<unknown>;
  onOpenFileLink?: (path: string, line?: number | null) => void;
  onOpenHtmlPreview?: (path: string) => void;
  onOpenExternalHtml?: (path: string) => void;
  onOpenInDefaultApp?: (path: string) => void;
  onDownloadFile?: (path: string) => void;
  onCopyText?: (value: string) => void;
  onCopyCode?: (code: string, language?: string) => void;
  onQuoteCode?: (quote: ReaderCodeQuotePayload) => void;
  onItemContextMenu?: (event: MouseEvent<HTMLElement>, target: ReaderFileContextTarget) => void;
  onItemHoverPrefetch?: (target: ReaderFileContextTarget) => void;
  onItemImmediatePrefetch?: (target: ReaderFileContextTarget) => void;
  onItemHoverCancel?: () => void;
  onRefresh?: () => void;
  onScrollTopChange: (scrollTop: number) => void;
}

export interface InFlightTextWindowState {
  key: string;
  direction: "prev" | "next";
  asyncHandled: boolean;
}

export interface ShortViewportAutofillState {
  tabId: string;
  count: number;
  lastEnd: number;
}

export interface MarkdownLightboxState {
  readonly open: boolean;
  readonly src: string;
  readonly alt: string;
  readonly isDiagram: boolean;
  readonly trigger: HTMLElement | null;
}

// 阶段 3.7（3.7-4 & 验收 M1）：非激活保活标签退布局（display:none）期间，忽略 0px 行高、0×0 容器尺寸与 0 滚动偏移，
// 防止 FilesTreeView / ChangesListView / FileDetailView 虚拟列表总高塌缩与切回时 scrollTop 钳位跳项；
// 对齐 @tanstack/virtual-core 原生 Math.round 整数像素口径，杜绝亚像素触发 scrollWithAdjustments 漂移。
export function measureVisibleCodeRowElement(
  el: Element,
  fallbackHeight: number,
  entry?: ResizeObserverEntry,
  instance?: {
    readonly indexFromElement?: (element: Element) => number;
    readonly itemSizeCache?: ReadonlyMap<unknown, number>;
    readonly options?: { readonly getItemKey?: (index: number) => unknown; readonly estimateSize?: (index: number) => number };
  },
): number {
  const boxBlock = entry?.borderBoxSize?.[0]?.blockSize;
  const raw = typeof boxBlock === "number" ? Math.round(boxBlock) : (el as HTMLElement).offsetHeight || Math.round(el.getBoundingClientRect().height);
  if (raw > 0) return raw;
  if (instance?.indexFromElement && instance.itemSizeCache && instance.options?.getItemKey) {
    const idx = instance.indexFromElement(el);
    const cached = instance.itemSizeCache.get(instance.options.getItemKey(idx));
    if (typeof cached === "number" && cached > 0) return cached;
    const estimated = instance.options.estimateSize?.(idx);
    if (typeof estimated === "number" && estimated > 0) return estimated;
  }
  return fallbackHeight;
}

export function observeVisibleVirtualRect(
  instance: { readonly scrollElement: HTMLDivElement | null },
  cb: (rect: { width: number; height: number }) => void,
): void | (() => void) {
  const el = instance.scrollElement;
  if (!el) return;
  const emitIfVisible = (width: number, height: number) => {
    const w = Math.round(width);
    const h = Math.round(height);
    if (w > 0 && h > 0) cb({ width: w, height: h });
  };
  const initial = el.getBoundingClientRect();
  emitIfVisible(initial.width, initial.height);
  if (typeof ResizeObserver !== "function") return;
  const ro = new ResizeObserver(entries => {
    const box = entries[0]?.borderBoxSize?.[0];
    if (box) emitIfVisible(box.inlineSize, box.blockSize);
    else {
      const rect = el.getBoundingClientRect();
      emitIfVisible(rect.width, rect.height);
    }
  });
  ro.observe(el);
  return () => ro.disconnect();
}

export function observeVisibleVirtualOffset(
  instance: { readonly scrollElement: HTMLDivElement | null },
  cb: (offset: number, isScrolling: boolean) => void,
): void | (() => void) {
  const el = instance.scrollElement;
  if (!el) return;
  const emitIfVisible = (isScrolling: boolean) => {
    if (el.clientHeight <= 0 || el.closest?.("[hidden]")) return;
    cb(el.scrollTop, isScrolling);
  };
  emitIfVisible(false);
  const onScroll = () => emitIfVisible(true);
  const onScrollEnd = () => emitIfVisible(false);
  el.addEventListener("scroll", onScroll, { passive: true });
  el.addEventListener("scrollend", onScrollEnd, { passive: true });
  return () => {
    el.removeEventListener("scroll", onScroll);
    el.removeEventListener("scrollend", onScrollEnd);
  };
}

export function createVisibleVirtualizerGuards(fallbackHeight: number) {
  return {
    measureElement: (el: Element, entry?: ResizeObserverEntry, instance?: Parameters<typeof measureVisibleCodeRowElement>[3]) =>
      measureVisibleCodeRowElement(el, fallbackHeight, entry, instance),
    observeElementRect: observeVisibleVirtualRect,
    observeElementOffset: observeVisibleVirtualOffset,
  };
}

// 阶段 3.7 [MUST-2]：超长文件限高压缩模式（isHeightCapped）同步复用隐藏态防 0 守卫，
// 避免保活隐藏（display:none）期间回写 0 偏移导致切回后跳行。
export function useDeferredOverscan(active: boolean, resetKey: string, initialOverscan: number, expandedOverscan: number): number {
  const [expanded, setExpanded] = useState(() => active && typeof requestAnimationFrame !== "function");
  useEffect(() => {
    if (!active) {
      setExpanded(false);
      return;
    }
    if (typeof requestAnimationFrame !== "function") {
      setExpanded(true);
      return;
    }
    const raf = requestAnimationFrame(() => setExpanded(true));
    return () => cancelAnimationFrame(raf);
  }, [active, resetKey]);
  return expanded ? expandedOverscan : initialOverscan;
}

export function createCappedVisibleVirtualOffsetObserver(estimatedRawHeight: number, paddingBottom: number) {
  return (instance: { readonly scrollElement: HTMLDivElement | null }, cb: (offset: number, isScrolling: boolean) => void): void | (() => void) => {
    const el = instance.scrollElement;
    if (!el) return;
    const emitIfVisible = (isScrolling: boolean) => {
      if (el.clientHeight <= 0 || el.closest?.("[hidden]")) return;
      cb(mapDomScrollTopToVirtual(el.scrollTop, estimatedRawHeight, el.clientHeight, paddingBottom), isScrolling);
    };
    emitIfVisible(false);
    const onScroll = () => emitIfVisible(true);
    const onScrollEnd = () => emitIfVisible(false);
    el.addEventListener("scroll", onScroll, { passive: true });
    el.addEventListener("scrollend", onScrollEnd, { passive: true });
    return () => {
      el.removeEventListener("scroll", onScroll);
      el.removeEventListener("scrollend", onScrollEnd);
    };
  };
}

export function executeTextWindowAutoLoad(params: {
  readonly direction: "prev" | "next";
  readonly tabId: string;
  readonly fileVersion: string | undefined;
  readonly visible: boolean;
  readonly isTextLike: boolean;
  readonly showMarkdownPreview: boolean;
  readonly linesPending: boolean;
  readonly windowNav: TextWindowNavigationState;
  readonly scrollRef: RefObject<HTMLDivElement | null>;
  readonly inFlightWindowRef: MutableRefObject<InFlightTextWindowState | null>;
  readonly pendingScrollCompRef: MutableRefObject<PendingTextWindowScrollComp | null>;
  readonly onLoadTextWindow?: (request: ReaderFileWindowRequest) => void | Promise<unknown>;
  readonly setAutoLoadingDir: (dir: "prev" | "next" | null) => void;
  readonly setLocalWindowError: (error: FileWindowLocalError | null) => void;
}): boolean {
  const {
    direction,
    tabId,
    fileVersion,
    visible,
    isTextLike,
    showMarkdownPreview,
    linesPending,
    windowNav,
    scrollRef,
    inFlightWindowRef,
    pendingScrollCompRef,
    onLoadTextWindow,
    setAutoLoadingDir,
    setLocalWindowError,
  } = params;
  if (linesPending || !visible || !isTextLike || showMarkdownPreview || !windowNav.enabled || !onLoadTextWindow) return false;
  if (direction === "next" && !windowNav.canNext) return false;
  if (direction === "prev" && !windowNav.canPrev) return false;
  if (inFlightWindowRef.current) return false;
  const offset = direction === "next" ? windowNav.end : windowNav.start;
  const reqKey = `${tabId}:${direction}:${offset}`;
  pendingScrollCompRef.current = createPendingWindowScrollComp(tabId, scrollRef.current, windowNav, direction);
  const inFlight: InFlightTextWindowState = { key: reqKey, direction, asyncHandled: false };
  inFlightWindowRef.current = inFlight;
  setAutoLoadingDir(direction);
  const clearInFlight = () => {
    if (inFlightWindowRef.current?.key === reqKey) {
      inFlightWindowRef.current = null;
      setAutoLoadingDir(null);
    }
  };
  try {
    setLocalWindowError(null);
    const result = onLoadTextWindow({
      direction,
      offset,
      version: fileVersion,
      mode: direction === "next" ? "append" : "prepend",
    });
    if (result && typeof (result as PromiseLike<unknown>).then === "function") {
      inFlight.asyncHandled = true;
      Promise.resolve(result)
        .catch(error => setLocalWindowError(parseFileWindowRequestError(error)))
        .finally(clearInFlight);
    } else if (typeof window !== "undefined") {
      window.setTimeout(clearInFlight, 4000);
    }
    return true;
  } catch (error) {
    setLocalWindowError(parseFileWindowRequestError(error));
    clearInFlight();
    return false;
  }
}

export function applyTextWindowLayoutSync(params: {
  readonly scrollRef: RefObject<HTMLDivElement | null>;
  readonly linesPending: boolean;
  readonly isTextLike: boolean;
  readonly showMarkdownPreview: boolean;
  readonly visible: boolean;
  readonly tab: ReaderTab;
  readonly windowNav: TextWindowNavigationState;
  readonly pendingScrollCompRef: MutableRefObject<PendingTextWindowScrollComp | null>;
  readonly suppressAutoLoadRef: MutableRefObject<boolean>;
  readonly tailPositionedTabRef: MutableRefObject<Set<string>>;
  readonly codeLineVirtualizer: Virtualizer<HTMLDivElement, Element>;
  readonly onScrollTopChange: (scrollTop: number) => void;
}): void {
  const {
    scrollRef,
    linesPending,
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
  } = params;
  const el = scrollRef.current;
  // 新窗口的行索引未到时仍展示原文，不能用旧高度结算锚点或触发下一次自动补页。
  if (!el || linesPending || !isTextLike || showMarkdownPreview || !windowNav.enabled) return;

  // 1. 增量加载（向上前置 prev 或向下触发 2 MiB 头部淘汰）后的视口滚动锚点补偿，防止当前阅读行跳动
  const comp = computeTextWindowScrollCompensation(pendingScrollCompRef.current, tab.id, windowNav.start, windowNav.end, el.scrollHeight);
  if (comp.consumed) {
    pendingScrollCompRef.current = null;
    if (comp.nextScrollTop !== null) {
      suppressAutoLoadRef.current = true;
      el.scrollTop = comp.nextScrollTop;
      onScrollTopChange(comp.nextScrollTop);
      codeLineVirtualizer.measure();
      requestAnimationFrame(() => {
        suppressAutoLoadRef.current = false;
      });
    }
  }

  // 2. 文本日志等后端默认从末尾打开的大文件，首次渲染自动滚至底部展示最新行，向上滚动自动加载更早分段
  if (shouldAutoPositionTextWindowTail(visible, windowNav, tab, el, tailPositionedTabRef.current)) {
    tailPositionedTabRef.current.add(tab.id);
    suppressAutoLoadRef.current = true;
    const bottomTop = Math.max(0, el.scrollHeight - el.clientHeight);
    el.scrollTop = bottomTop;
    onScrollTopChange(bottomTop);
    requestAnimationFrame(() => {
      suppressAutoLoadRef.current = false;
    });
  }
}

export function maybeAutofillShortTextViewport(params: {
  readonly linesPending: boolean;
  readonly visible: boolean;
  readonly isTextLike: boolean;
  readonly showMarkdownPreview: boolean;
  readonly windowNav: TextWindowNavigationState;
  readonly hasOnLoadTextWindow: boolean;
  readonly tabId: string;
  readonly scrollRef: RefObject<HTMLDivElement | null>;
  readonly inFlightWindowRef: MutableRefObject<InFlightTextWindowState | null>;
  readonly suppressAutoLoadRef: MutableRefObject<boolean>;
  readonly autofillCountRef: MutableRefObject<ShortViewportAutofillState>;
  readonly triggerNext: () => void;
}): void {
  const {
    linesPending,
    visible,
    isTextLike,
    showMarkdownPreview,
    windowNav,
    hasOnLoadTextWindow,
    tabId,
    scrollRef,
    inFlightWindowRef,
    suppressAutoLoadRef,
    autofillCountRef,
    triggerNext,
  } = params;
  if (linesPending || !visible || !isTextLike || showMarkdownPreview || !windowNav.enabled || !windowNav.canNext || !hasOnLoadTextWindow) return;
  if (inFlightWindowRef.current || suppressAutoLoadRef.current) return;
  const el = scrollRef.current;
  if (!el || el.clientHeight <= 0 || el.scrollHeight > el.clientHeight + 32) return;
  const nextState = advanceShortViewportAutofill(autofillCountRef.current, tabId, windowNav.end, TEXT_WINDOW_SHORT_VIEWPORT_MAX_AUTOFILLS);
  if (!nextState) return;
  autofillCountRef.current = nextState;
  triggerNext();
}

function buildDirectoryRowGestureHandlers(params: {
  readonly disabled: boolean;
  readonly isDirectory: boolean;
  readonly target: ReaderFileContextTarget;
  readonly rowGesture: ReturnType<typeof useWorkspaceRowGesture>;
  readonly onHoverPrefetch?: (target: ReaderFileContextTarget) => void;
  readonly onHoverCancel?: () => void;
}) {
  if (params.disabled) return {};
  const { isDirectory, target, rowGesture, onHoverPrefetch, onHoverCancel } = params;
  return {
    onContextMenu: (event: MouseEvent<HTMLElement>) => rowGesture.onContextMenu(event, target),
    onKeyDown: (event: Parameters<typeof rowGesture.onKeyDown>[0]) => rowGesture.onKeyDown(event, target),
    onPointerDown: (event: Parameters<typeof rowGesture.onPointerDown>[0]) => rowGesture.onPointerDown(event, target, !isDirectory),
    onPointerMove: rowGesture.onPointerMove,
    onPointerUp: rowGesture.onPointerUp,
    onPointerCancel: rowGesture.onPointerCancel,
    onPointerEnter: (event: { readonly pointerType: string }) => {
      if (event.pointerType === "mouse" && !isDirectory) onHoverPrefetch?.(target);
    },
    onPointerLeave: () => onHoverCancel?.(),
  };
}

// 用户要求直接预览目录路径（含符号链接目录）时展示目录列表；沿用文件树排序、图标与条目样式，
// 子目录在当前预览区进入，文件沿用既有打开入口，并按当前响应真实根目录解析以兼容引擎目录。（LP-0765 按 6072e9be6 恢复）
// 用户要求（UI-009）：目录标签页内文件与子目录项（排除 `..`）绑定 useWorkspaceRowGesture 复用工作区右键/菜单键/长按菜单。
export function DirectoryPreviewBody({
  fileData,
  tabPath,
  sourceThreadId,
  sourceProjectId,
  onOpenFileLink,
  onItemContextMenu,
  onItemHoverPrefetch,
  onItemImmediatePrefetch,
  onItemHoverCancel,
}: {
  readonly fileData: ReaderFileContent;
  readonly tabPath: string;
  readonly sourceThreadId?: string;
  readonly sourceProjectId?: string;
  readonly onOpenFileLink?: (path: string, line?: number | null) => void;
  readonly onItemContextMenu?: (event: MouseEvent<HTMLElement>, target: ReaderFileContextTarget) => void;
  readonly onItemHoverPrefetch?: (target: ReaderFileContextTarget) => void;
  readonly onItemImmediatePrefetch?: (target: ReaderFileContextTarget) => void;
  readonly onItemHoverCancel?: () => void;
}) {
  const rowGesture = useWorkspaceRowGesture({
    onItemContextMenu,
    onItemHoverPrefetch,
    onItemImmediatePrefetch,
    onItemHoverCancel,
  });
  const directoryPath = fileData.path || tabPath || "";
  const parentDir = getParentDirectoryPath(directoryPath);
  const sortedEntries = sortDirectoryPreviewEntries(fileData.directoryEntries);
  return (
    <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain py-1.5" data-reader-preview="directory">
      <div role="group" aria-label={`目录列表：${directoryPath || fileData.root || ""}`} className="session-files-directory-preview flex flex-col">
        {parentDir ? (
          <button
            type="button"
            title={displayWorkspacePath(parentDir)}
            onClick={() => onOpenFileLink?.(resolveDirectoryPreviewTarget(parentDir, fileData.root))}
            className="session-files-directory-parent elves-focus-ring flex h-8 w-full cursor-pointer items-center gap-2 border-0 bg-transparent px-3 text-left text-[length:var(--control-font-size-md,13px)] text-fg hover:bg-hover"
          >
            <FileIcon path={parentDir} folder />
            <span className="min-w-0 flex-1 truncate font-semibold">..</span>
            <span className="session-files-metadata shrink-0 text-[length:var(--control-font-size-sm,12px)] text-muted">上级目录</span>
          </button>
        ) : null}
        {sortedEntries.length === 0 ? (
          <StateStage className="px-4">
            <StateBlock kind="empty" title="此目录为空。" />
          </StateStage>
        ) : (
          sortedEntries.map(entry => {
            const targetPath = resolveDirectoryPreviewTarget(entry.path || entry.name, fileData.root);
            const normalizedEntryPath = normalizeReaderPath(entry.path || entry.name);
            const isUnsupported = !entry.isDirectory && entry.kind === "unsupported";
            const ctxTarget = {
              kind: entry.isDirectory ? "directory" : "file",
              // R36-4：外部 fileData.root 下右键与预取必须与左键 targetPath 同源，避免丢失外部根目录触发 404。
              path: targetPath || normalizedEntryPath,
              absolutePath: entry.absolutePath || (fileData.root ? targetPath : undefined),
              sourceThreadId,
              sourceProjectId,
              ...(typeof entry.size === "number" ? { size: entry.size } : {}),
            } as ReaderFileContextTarget;
            const gestureHandlers = buildDirectoryRowGestureHandlers({
              disabled: isUnsupported,
              isDirectory: entry.isDirectory,
              target: ctxTarget,
              rowGesture,
              onHoverPrefetch: onItemHoverPrefetch,
              onHoverCancel: onItemHoverCancel,
            });
            return (
              <button
                key={entry.path}
                type="button"
                title={displayWorkspacePath(entry.path)}
                disabled={isUnsupported}
                onClick={event => {
                  if (rowGesture.shouldSuppressClick(ctxTarget)) {
                    event.preventDefault();
                    event.stopPropagation();
                    return;
                  }
                  onOpenFileLink?.(targetPath);
                }}
                {...gestureHandlers}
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
          })
        )}
        {fileData.truncated ? (
          <p className="session-tools-status m-0 px-3 py-2 text-[length:var(--control-font-size-sm,12px)] text-muted" data-directory-truncated="true">
            目录条目较多，仅展示前 2000 项。
          </p>
        ) : null}
      </div>
    </div>
  );
}

export function renderVirtualSourceCodeView({
  codeRootRef,
  scrollRef,
  codeLineVirtualizer,
  virtualCodeRows,
  lines,
  wrapLines,
  showLineNumbers,
  gutterWidthCss,
  widestLineText,
  autoLoadingDir,
  highlightSnapshot,
  codeHighlightKey,
  targetLine,
  windowNavIsAtStart,
  windowNavEnabled,
  cappedDomScrollTop,
  isSearching,
  matchesByRow,
  clampedActiveIndex,
  onInspectSelection,
}: {
  readonly codeRootRef: RefObject<HTMLDivElement | null>;
  readonly scrollRef: RefObject<HTMLDivElement | null>;
  readonly codeLineVirtualizer: Virtualizer<HTMLDivElement, Element>;
  readonly virtualCodeRows: readonly VirtualItem[];
  readonly lines: { readonly get: (idx: number) => string; readonly lineNumber?: (idx: number) => number };
  readonly wrapLines: boolean;
  readonly showLineNumbers: boolean;
  readonly gutterWidthCss: string;
  readonly widestLineText: string;
  readonly autoLoadingDir: "prev" | "next" | null;
  readonly highlightSnapshot: FileCodeHighlightSnapshot | null;
  readonly codeHighlightKey: string;
  readonly targetLine: number | null | undefined;
  readonly windowNavIsAtStart: boolean;
  readonly windowNavEnabled: boolean;
  readonly cappedDomScrollTop: number;
  readonly isSearching: boolean;
  readonly matchesByRow: ReadonlyMap<number, NonNullable<Parameters<typeof renderSourceLineWithSearchHits>[0]["rowHits"]>> | undefined;
  readonly clampedActiveIndex: number;
  readonly onInspectSelection: () => void;
}) {
  return (
    <div
      ref={codeRootRef}
      // 按 6072e9be6 恢复（LP-0765）：旧位置 assets/harness/session-files.js:2149-2150
      tabIndex={0}
      aria-label="文件源码，可横向滚动"
      onMouseUp={onInspectSelection}
      onKeyUp={onInspectSelection}
      style={{
        // 按 6072e9be6 恢复（LP-0744）：旧位置 assets/harness/file-preview.js:72，限制海量短行虚拟源码总高度 <= 8,000,000px。
        height: `${computeVirtualSourceHeightPx(codeLineVirtualizer.getTotalSize(), 16)}px`,
        minHeight: "100%",
        minWidth: "100%",
        width: !wrapLines ? "max-content" : "100%",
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
      {!wrapLines && widestLineText ? (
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
        const lineNo = lines.lineNumber ? lines.lineNumber(virtualRow.index) : virtualRow.index + 1;
        const prevLineNo = virtualRow.index > 0 ? (lines.lineNumber ? lines.lineNumber(virtualRow.index - 1) : virtualRow.index) : 0;
        const isLineHead = virtualRow.index === 0 || prevLineNo !== lineNo;
        const lineText = lines.get(virtualRow.index);
        const renderTokens = getHighlightedLineTokens(highlightSnapshot, codeHighlightKey, virtualRow.index, lineText);
        const isTargetLine = targetLine === lineNo && windowNavIsAtStart;
        const linePrefix = isLineHead ? (windowNavEnabled && !windowNavIsAtStart ? `+${lineNo}` : String(lineNo)) : "";
        const rowTranslateY = computeVirtualSourceRowTranslateY({
          rowStart: virtualRow.start,
          rawContentHeight: codeLineVirtualizer.getTotalSize(),
          domScrollTop: cappedDomScrollTop,
          viewportHeight: scrollRef.current?.clientHeight ?? 600,
        });
        return (
          <div
            key={virtualRow.key}
            data-index={virtualRow.index}
            data-file-line={lineNo}
            // 阶段 3.7（A-06）：非换行模式（whitespace-pre）每行严格等高，跳过逐行 ref 测量避免首开 2,000 行代码 45 次同步 offsetHeight 强制重排（35ms+）；
            // 开启自动换行时保持 measureElement 挂载与隐藏态 itemSizeCache 防塌缩守卫。
            ref={wrapLines ? codeLineVirtualizer.measureElement : undefined}
            style={{
              position: "absolute",
              top: 8,
              left: 0,
              minWidth: "100%",
              width: !wrapLines ? "max-content" : "100%",
              transform: `translateY(${rowTranslateY}px)`,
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
            <code className={cn("flex-1 select-text px-3", wrapLines ? "whitespace-pre-wrap break-all" : "whitespace-pre")}>
              {renderSourceLineWithSearchHits({
                renderTokens,
                lineText,
                rowHits: isSearching ? matchesByRow?.get(virtualRow.index) : undefined,
                activeIndex: clampedActiveIndex,
              })}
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
  );
}
