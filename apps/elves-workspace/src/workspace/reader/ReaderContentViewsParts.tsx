import { FileIcon, StateBlock, StateStage, cn } from "@elves/ui";
import type { Virtualizer } from "@tanstack/react-virtual";
import type { MutableRefObject, RefObject } from "react";
import { type FileWindowLocalError, parseFileWindowRequestError } from "../runtime/readerController";
import type { ReaderCodeQuotePayload } from "./MediaLightboxDialogs";
import { FileEntryTrailingMeta } from "./ReaderListViews";
import {
  type ReaderFileContent,
  type ReaderFileFormatRequest,
  type ReaderFileViewMode,
  type ReaderFileWindowRequest,
  type ReaderTab,
  type TextWindowNavigationState,
  displayWorkspaceName,
  displayWorkspacePath,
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

// 用户要求直接预览目录路径（含符号链接目录）时展示目录列表；沿用文件树排序、图标与条目样式，
// 子目录在当前预览区进入，文件沿用既有打开入口，并按当前响应真实根目录解析以兼容引擎目录。（LP-0765 按 6072e9be6 恢复）
export function DirectoryPreviewBody({
  fileData,
  tabPath,
  onOpenFileLink,
}: {
  readonly fileData: ReaderFileContent;
  readonly tabPath: string;
  readonly onOpenFileLink?: (path: string, line?: number | null) => void;
}) {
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
            const isUnsupported = entry.kind === "unsupported";
            return (
              <button
                key={entry.path}
                type="button"
                title={displayWorkspacePath(entry.path)}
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
