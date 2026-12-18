import { type KeyboardEvent, type MouseEvent, type PointerEvent, type TouchEvent, useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { type PanelPushController, type PanelSideSnapshot, createPanelPushController } from "../../engines/panel/panelPushController";
import { closeActiveMediaPreviews } from "../media";
import {
  type ChangesLruCache,
  READER_DEFAULT_WIDTH,
  READER_MAX_WIDTH,
  READER_MIN_WIDTH,
  READER_MOBILE_BREAKPOINT_PX,
  type ReaderBackgroundTaskItem,
  type ReaderChangeEntry,
  type ReaderChangesPayload,
  type ReaderDiffContent,
  type ReaderDiffSection,
  type ReaderFileContent,
  type ReaderFileContextTarget,
  type ReaderFileEntry,
  type ReaderFileFormatRequest,
  type ReaderFilesMeta,
  type ReaderFilesPayload,
  type ReaderFileWindowRequest,
  type ReaderHtmlPreviewContent,
  type ReaderStoreHook,
  type ReaderSubagentsSnapshot,
  type ReaderTab,
  type ReaderTaskRecordsSnapshot,
  clampReaderWidth,
  createChangesLruCache,
  isOversizedHtmlPreviewError,
  mergeTextWindowSegment,
  normalizeReaderPath,
} from "./readerStore";

const DEFAULT_FILE_READING_FONT_PX = 13;
const FILE_CODE_LINE_HEIGHT = 1.6;

function readFileReadingFontPx(): number {
  if (typeof document === "undefined" || typeof getComputedStyle !== "function") return DEFAULT_FILE_READING_FONT_PX;
  const parsed = Number.parseFloat(getComputedStyle(document.documentElement).getPropertyValue("--file-reading-font-size"));
  return Number.isFinite(parsed) && parsed >= 6 && parsed <= 32 ? parsed : DEFAULT_FILE_READING_FONT_PX;
}

// 文件源码的虚拟行高与现有 1.6 倍行距保持一致，外观变化只重测布局，不重建文本索引。
export function useFileLineHeight() {
  const [fontPx, setFontPx] = useState(readFileReadingFontPx);
  useEffect(() => {
    if (typeof window === "undefined") return;
    const sync = () => setFontPx(readFileReadingFontPx());
    window.addEventListener("elves-appearance-changed", sync);
    return () => window.removeEventListener("elves-appearance-changed", sync);
  }, []);
  return Math.max(12, Math.ceil(fontPx * FILE_CODE_LINE_HEIGHT));
}

export interface ReaderScopedLoadContext {
  readonly scopeKey: string;
  readonly force?: boolean;
  readonly authEpoch: number;
  readonly signal: AbortSignal;
  readonly tab: ReaderTab;
  /** 若标签源自侧边会话/子智能体，显式携带其原 threadId，绝不借用当前主会话 */
  readonly sourceThreadId?: string;
  /** 若标签源自跨项目引用，显式携带其原 projectId，绝不借用当前主项目 */
  readonly sourceProjectId?: string;
}

// 按 v0.1.3 基线还原（UIP-0324）：文件列表加载结果支持透传 root/git 元数据，同时兼容旧测试直接返回文件数组。
export type ReaderFilesLoaderResult = ReadonlyArray<ReaderFileEntry> | ReaderFilesPayload;

export type ReaderChangesLoaderResult = ReadonlyArray<ReaderChangeEntry> | ReaderChangesPayload;

export interface ReaderTabLoaders {
  onLoadFiles?: (ctx: ReaderScopedLoadContext) => Promise<ReaderFilesLoaderResult>;
  onLoadChanges?: (ctx: ReaderScopedLoadContext) => Promise<ReaderChangesLoaderResult>;
  onLoadFile?: (
    ctx: ReaderScopedLoadContext & {
      path: string;
      line?: number | null;
      window?: ReaderFileWindowRequest;
      format?: ReaderFileFormatRequest;
    },
  ) => Promise<ReaderFileContent>;
  onLoadDiff?: (ctx: ReaderScopedLoadContext & { path: string; section: ReaderDiffSection; repository?: string }) => Promise<ReaderDiffContent>;
  onLoadHtmlPreview?: (ctx: ReaderScopedLoadContext & { path: string }) => Promise<ReaderHtmlPreviewContent>;
  onLoadSubagents?: (ctx: ReaderScopedLoadContext) => Promise<ReaderSubagentsSnapshot>;
  onLoadTaskRecords?: (ctx: ReaderScopedLoadContext) => Promise<ReaderTaskRecordsSnapshot>;
  onLoadTaskDetail?: (ctx: ReaderScopedLoadContext & { taskId: string }) => Promise<ReaderBackgroundTaskItem>;
}

function detectIsMobileViewport(): boolean {
  if (typeof window === "undefined") return false;
  return window.innerWidth <= READER_MOBILE_BREAKPOINT_PX;
}

export function useEffectiveMobile(isMobileProp: boolean | undefined, isAndroidContainer: boolean): boolean {
  const [viewportMobile, setViewportMobile] = useState<boolean>(() => detectIsMobileViewport());

  useEffect(() => {
    if (isMobileProp !== undefined || isAndroidContainer || typeof window === "undefined") return;
    const handleResize = () => setViewportMobile(detectIsMobileViewport());
    handleResize();
    window.addEventListener("resize", handleResize);
    return () => window.removeEventListener("resize", handleResize);
  }, [isMobileProp, isAndroidContainer]);

  if (isAndroidContainer) return true;
  if (isMobileProp !== undefined) return isMobileProp;
  return viewportMobile;
}

function buildChangesCacheProjectKey(scopeKey: string, tab: ReaderTab): string {
  return JSON.stringify([scopeKey, tab.sourceThreadId ?? "", tab.sourceProjectId ?? ""]);
}

function buildChangesCacheDetailKey(tab: ReaderTab): string {
  return JSON.stringify([normalizeReaderPath(tab.repository), tab.section ?? "unstaged", normalizeReaderPath(tab.path)]);
}

function normalizeFilesLoaderResult(result: ReaderFilesLoaderResult): {
  files: ReadonlyArray<ReaderFileEntry>;
  meta: ReaderFilesMeta | null;
} {
  if (Array.isArray(result)) {
    return {
      files: result,
      meta: null,
    };
  }
  const { files, ...meta } = result as ReaderFilesPayload;
  return {
    files: Array.isArray(files) ? files : [],
    meta,
  };
}

function normalizeChangesLoaderResult(result: ReaderChangesLoaderResult): {
  files: ReadonlyArray<ReaderChangeEntry>;
  meta: Omit<ReaderChangesPayload, "files"> | null;
  payload: ReaderChangesPayload;
} {
  if (Array.isArray(result)) {
    return {
      files: result,
      meta: null,
      payload: { files: result },
    };
  }
  const payload = result as ReaderChangesPayload;
  const { files, ...meta } = payload;
  return {
    files: Array.isArray(files) ? files : [],
    meta,
    payload: { ...meta, files: Array.isArray(files) ? files : [] },
  };
}

function setGlobalReaderResizingFlag(active: boolean): void {
  if (typeof document === "undefined") return;
  const workspaceEl = document.querySelector<HTMLElement>(".workspace");
  if (active) {
    document.documentElement.setAttribute("data-reader-resizing", "true");
    workspaceEl?.setAttribute("data-reader-resizing", "true");
  } else {
    document.documentElement.removeAttribute("data-reader-resizing");
    workspaceEl?.removeAttribute("data-reader-resizing");
  }
}

/**
 * 封装绑定原始 (scopeKey, authEpoch, sourceThreadId, sourceProjectId) 的受控后台读取逻辑：
 * - 绝不借用当前活动会话身份；
 * - 内置 16 MiB 多仓库变更 LRU 缓存（changes 列表 + diff 详情），授权纪元变化自动清空。
 */
export function useScopedTabLoader({
  store,
  authEpoch,
  changesCache: externalChangesCache,
  onLoadFiles,
  onLoadChanges,
  onLoadFile,
  onLoadDiff,
  onLoadHtmlPreview,
  onLoadSubagents,
  onLoadTaskRecords,
  onLoadTaskDetail,
}: ReaderTabLoaders & {
  store: ReaderStoreHook;
  authEpoch?: number;
  changesCache?: ChangesLruCache;
}) {
  const internalCacheRef = useRef<ChangesLruCache | null>(null);
  if (!internalCacheRef.current) {
    internalCacheRef.current = createChangesLruCache();
  }
  const cache = externalChangesCache ?? internalCacheRef.current;

  useEffect(() => {
    cache.clearAll();
  }, [authEpoch, cache]);

  const loadTabData = useCallback(
    async (
      scopeKey: string,
      tab: ReaderTab,
      options?: {
        readonly force?: boolean;
        readonly window?: ReaderFileWindowRequest;
        readonly format?: ReaderFileFormatRequest;
      },
    ) => {
      const api = store.getState();
      const token = api.beginScopedRequest(scopeKey, api.authEpoch, tab.id);
      if (!api.isScopedRequestValid(token)) {
        token.dispose();
        return;
      }

      const hasLoader =
        (tab.kind === "files" && Boolean(onLoadFiles)) ||
        (tab.kind === "changes" && Boolean(onLoadChanges)) ||
        (tab.kind === "file" && Boolean(onLoadFile)) ||
        (tab.kind === "diff" && Boolean(onLoadDiff)) ||
        (tab.kind === "html-preview" && Boolean(onLoadHtmlPreview)) ||
        (tab.kind === "subagents" && Boolean(onLoadSubagents)) ||
        (tab.kind === "records" && Boolean(onLoadTaskRecords)) ||
        (tab.kind === "task" && Boolean(onLoadTaskDetail && tab.taskId));

      if (!hasLoader) {
        token.dispose();
        return;
      }

      const loadCtx: ReaderScopedLoadContext = {
        scopeKey: token.scopeKey,
        force: options?.force,
        authEpoch: token.authEpoch,
        signal: token.signal,
        tab,
        ...(tab.sourceThreadId ? { sourceThreadId: tab.sourceThreadId } : {}),
        ...(tab.sourceProjectId ? { sourceProjectId: tab.sourceProjectId } : {}),
      };

      const projectKey = buildChangesCacheProjectKey(token.scopeKey, tab);
      if (tab.kind === "diff") {
        const dKey = buildChangesCacheDetailKey(tab);
        cache.pinActiveDetail(projectKey, dKey);
        if (!options?.force) {
          const cachedDiff = cache.getDetail(projectKey, dKey);
          if (cachedDiff) {
            api.updateTab(tab.id, { diffData: cachedDiff, loadState: "ready", errorMessage: null }, token.scopeKey, token);
            token.dispose();
            return;
          }
        }
      }

      const isIncrementalWindowLoad =
        tab.kind === "file" && Boolean(options?.window && (options.window.mode === "append" || options.window.mode === "prepend") && tab.fileData);
      if (!isIncrementalWindowLoad) {
        api.updateTab(tab.id, { loadState: "loading", errorMessage: null }, token.scopeKey, token);
      }

      try {
        if (tab.kind === "files" && onLoadFiles) {
          const rawResult = await onLoadFiles(loadCtx);
          if (store.getState().isScopedRequestValid(token)) {
            const { files, meta } = normalizeFilesLoaderResult(rawResult);
            store
              .getState()
              .updateTab(tab.id, { filesData: files, ...(meta ? { filesMeta: meta } : {}), loadState: "ready", errorMessage: null }, token.scopeKey, token);
          }
        } else if (tab.kind === "changes" && onLoadChanges) {
          const rawResult = await onLoadChanges(loadCtx);
          if (store.getState().isScopedRequestValid(token)) {
            const { files, meta, payload } = normalizeChangesLoaderResult(rawResult);
            cache.setList(projectKey, payload);
            store.getState().updateTab(tab.id, { changesData: files, changesMeta: meta, loadState: "ready", errorMessage: null }, token.scopeKey, token);
          }
        } else if (tab.kind === "file" && onLoadFile) {
          const rawFileData = await onLoadFile({
            ...loadCtx,
            path: tab.path,
            line: tab.line,
            ...(options?.window ? { window: options.window } : {}),
            ...(options?.format ? { format: options.format } : {}),
          });
          if (store.getState().isScopedRequestValid(token)) {
            const latestPrev = store.getState().sessions[token.scopeKey]?.tabs.find(t => t.id === tab.id)?.fileData ?? tab.fileData;
            const fileData =
              isIncrementalWindowLoad && options?.window ? mergeTextWindowSegment(latestPrev, rawFileData, options.window.direction) : rawFileData;
            store.getState().updateTab(tab.id, { fileData, loadState: "ready", errorMessage: null }, token.scopeKey, token);
          }
        } else if (tab.kind === "diff" && onLoadDiff) {
          const diffData = await onLoadDiff({ ...loadCtx, path: tab.path, section: tab.section ?? "unstaged", repository: tab.repository });
          if (store.getState().isScopedRequestValid(token)) {
            const dKey = buildChangesCacheDetailKey(tab);
            cache.setDetail(projectKey, dKey, diffData);
            store.getState().updateTab(tab.id, { diffData, loadState: "ready", errorMessage: null }, token.scopeKey, token);
          }
        } else if (tab.kind === "html-preview" && onLoadHtmlPreview) {
          const htmlPreviewData = await onLoadHtmlPreview({ ...loadCtx, path: tab.path });
          if (store.getState().isScopedRequestValid(token)) {
            store.getState().updateTab(tab.id, { htmlPreviewData, loadState: "ready", errorMessage: null }, token.scopeKey, token);
          }
        } else if (tab.kind === "subagents" && onLoadSubagents) {
          const subagentsData = await onLoadSubagents(loadCtx);
          if (store.getState().isScopedRequestValid(token)) {
            store.getState().updateTab(tab.id, { subagentsData, loadState: "ready", errorMessage: null }, token.scopeKey, token);
          }
        } else if (tab.kind === "records" && onLoadTaskRecords) {
          const taskRecordsData = await onLoadTaskRecords(loadCtx);
          if (store.getState().isScopedRequestValid(token)) {
            store.getState().updateTab(tab.id, { taskRecordsData, loadState: "ready", errorMessage: null }, token.scopeKey, token);
          }
        } else if (tab.kind === "task" && onLoadTaskDetail && tab.taskId) {
          const taskDetailData = await onLoadTaskDetail({ ...loadCtx, taskId: tab.taskId });
          if (store.getState().isScopedRequestValid(token)) {
            store.getState().updateTab(tab.id, { taskDetailData, loadState: "ready", errorMessage: null }, token.scopeKey, token);
          }
        }
      } catch (error) {
        if (token.signal.aborted || !store.getState().isScopedRequestValid(token)) return;
        if (isIncrementalWindowLoad) return;
        // 超过 4 MiB 的大 HTML（HTTP 413）自动移除预览标签并无缝降级打开分块源码视图，不展示 413 报错卡。
        if (tab.kind === "html-preview" && isOversizedHtmlPreviewError(error) && onLoadFile) {
          const fallbackPath = tab.path;
          const fallbackSource = { sourceThreadId: tab.sourceThreadId, sourceProjectId: tab.sourceProjectId };
          store.getState().closeTab(tab.id, token.scopeKey);
          store.getState().openTab({ kind: "file", path: fallbackPath, line: null, ...fallbackSource }, token.scopeKey);
          return;
        }
        const message = error instanceof Error ? error.message : String(error || "读取失败");
        store.getState().updateTab(tab.id, { loadState: "error", errorMessage: message }, token.scopeKey, token);
      } finally {
        token.dispose();
      }
    },
    [store, cache, onLoadFiles, onLoadChanges, onLoadFile, onLoadDiff, onLoadHtmlPreview, onLoadSubagents, onLoadTaskRecords, onLoadTaskDetail],
  );

  return { loadTabData, changesCache: cache };
}

const KEYBOARD_RESIZE_STEP_PX = 20;

interface DragResizeSession {
  pointerId: number;
  startX: number;
  startWidth: number;
  anchorToken: number;
  rafId: number | null;
  pendingWidth: number | null;
}

/**
 * 封装右侧面板 OPT-025 双阶段平推控制器与拖拽/键盘/双击复位调宽交互（T-07 / T-09）：
 * - 用户要求（2026-12-09）：PC 右侧标签面板展开 220ms / 收起 165ms（75%+150ms 下限），启用 twoPhase: true 经次帧 commitTransitionFrame 触发动画；
 * - 拖拽期间挂载全局 data-reader-resizing="true" 锁定 col-resize 光标且不落盘 localStorage，仅在 pointerup 提交持久化偏好宽度。
 */
// 按 v0.1.3 基线还原（UIP-0317）：检查 .workspace 上是否仍有正在运行或被暂停的 --workspace-reader-track 过渡动画，
// 防止 245ms 兜底定时器在过渡尚未完成（如帧抖动或动画被外部暂停）时提前调用 completeTransition 移除 closing 态。
function findActiveReaderTrackAnimation(): Animation | null {
  if (typeof document === "undefined") return null;
  const workspace = document.querySelector<HTMLElement>(".workspace");
  if (!workspace || typeof workspace.getAnimations !== "function") return null;
  try {
    return (
      workspace.getAnimations().find(anim => {
        const prop = (anim as CSSTransition).transitionProperty;
        return prop === "--workspace-reader-track" && (anim.playState === "running" || anim.playState === "paused");
      }) ?? null
    );
  } catch {
    return null;
  }
}

export function useReaderPanelPush({
  store,
  externalController,
  activeScopeKey,
  effectiveIsMobile,
  sessionOpen,
  sessionWidth,
  maxAvailableWidth,
  onWidthChange,
  onOpenChange,
  onResizingChange,
  onLockScrollAnchor,
  onUnlockScrollAnchor,
}: {
  store: ReaderStoreHook;
  externalController?: PanelPushController;
  activeScopeKey: string | null;
  effectiveIsMobile: boolean;
  sessionOpen: boolean;
  sessionWidth: number;
  maxAvailableWidth?: number;
  onWidthChange?: (widthPx: number) => void;
  onOpenChange?: (open: boolean) => void;
  onResizingChange?: (resizing: boolean) => void;
  onLockScrollAnchor?: (token: number) => void;
  onUnlockScrollAnchor?: (lastToken: number) => void;
}) {
  const onLockRef = useRef(onLockScrollAnchor);
  const onUnlockRef = useRef(onUnlockScrollAnchor);
  const onOpenChangeRef = useRef(onOpenChange);
  const onResizingChangeRef = useRef(onResizingChange);

  useEffect(() => {
    onLockRef.current = onLockScrollAnchor;
    onUnlockRef.current = onUnlockScrollAnchor;
    onOpenChangeRef.current = onOpenChange;
    onResizingChangeRef.current = onResizingChange;
  }, [onLockScrollAnchor, onUnlockScrollAnchor, onOpenChange, onResizingChange]);

  const [internalController] = useState<PanelPushController | null>(() =>
    externalController
      ? null
      : createPanelPushController({
          initialRightOpen: sessionOpen && !effectiveIsMobile,
          initialRightWidthPx: sessionWidth,
          onLockAnchor: token => onLockRef.current?.(token),
          onUnlockAnchor: lastToken => onUnlockRef.current?.(lastToken),
        }),
  );
  const controller = externalController ?? (internalController as PanelPushController);

  const [panelSnapshot, setPanelSnapshot] = useState<PanelSideSnapshot>(() => controller.getSideState("right"));
  const [isResizing, setIsResizing] = useState(false);

  const dragSessionRef = useRef<DragResizeSession | null>(null);
  const fallbackTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const commitRafRef = useRef<number | null>(null);
  const commitRaf2Ref = useRef<number | null>(null);
  const activeTransitionTokenRef = useRef<number | null>(null);
  const sessionWidthRef = useRef<number>(sessionWidth);
  const prevScopeRef = useRef<string | null>(activeScopeKey);
  const prevMobileRef = useRef<boolean>(effectiveIsMobile);

  useEffect(() => {
    sessionWidthRef.current = sessionWidth;
  }, [sessionWidth]);

  // 订阅共享 panelPushController，确保桌面三列网格宿主触发 transitionend 收尾时本侧快照与兜底定时器同帧收敛
  useEffect(() => {
    return controller.subscribe(state => {
      setPanelSnapshot(state.right);
      if (!state.right.isTransitioning && fallbackTimerRef.current !== null) {
        clearTimeout(fallbackTimerRef.current);
        fallbackTimerRef.current = null;
      }
      if (!state.right.isTransitioning && activeTransitionTokenRef.current !== null && state.right.anchorToken === null) {
        activeTransitionTokenRef.current = null;
      }
    });
  }, [controller]);

  useEffect(() => {
    return () => {
      setGlobalReaderResizingFlag(false);
      onResizingChangeRef.current?.(false);
      if (commitRafRef.current !== null) {
        cancelAnimationFrame(commitRafRef.current);
        commitRafRef.current = null;
      }
      if (commitRaf2Ref.current !== null) {
        cancelAnimationFrame(commitRaf2Ref.current);
        commitRaf2Ref.current = null;
      }
      if (fallbackTimerRef.current !== null) {
        clearTimeout(fallbackTimerRef.current);
        fallbackTimerRef.current = null;
      }
      if (activeTransitionTokenRef.current !== null) {
        controller.completeTransition("right", activeTransitionTokenRef.current);
        activeTransitionTokenRef.current = null;
      }
      if (dragSessionRef.current) {
        if (dragSessionRef.current.rafId !== null) cancelAnimationFrame(dragSessionRef.current.rafId);
        controller.releaseAnchorToken(dragSessionRef.current.anchorToken);
        dragSessionRef.current = null;
      }
      if (internalController) internalController.dispose();
    };
  }, [controller, internalController]);

  // 用户要求（2026-12-16 动效对齐）：使用 useLayoutEffect 同步落位推栏准备态，避免收起首帧在绘制前瞬隐为 hidden/width:0；
  // 配合双 rAF 确保起点帧（480px 或 0px）真正提交样式后再切到目标宽与过渡，杜绝收起跳变（对齐 DESIGN.md 第 99.1/99.4 条）。
  useLayoutEffect(() => {
    if (commitRafRef.current !== null) {
      cancelAnimationFrame(commitRafRef.current);
      commitRafRef.current = null;
    }
    if (commitRaf2Ref.current !== null) {
      cancelAnimationFrame(commitRaf2Ref.current);
      commitRaf2Ref.current = null;
    }
    if (fallbackTimerRef.current !== null) {
      clearTimeout(fallbackTimerRef.current);
      fallbackTimerRef.current = null;
    }

    const scopeChanged = prevScopeRef.current !== activeScopeKey;
    const mobileChanged = prevMobileRef.current !== effectiveIsMobile;
    prevScopeRef.current = activeScopeKey;
    prevMobileRef.current = effectiveIsMobile;

    const desktopTargetOpen = !effectiveIsMobile && sessionOpen;
    const currentWidth = sessionWidthRef.current;
    let nextSnap: PanelSideSnapshot;

    if (mobileChanged) {
      nextSnap = controller.convergeInstant("right", "breakpoint", { open: desktopTargetOpen, widthPx: currentWidth });
    } else if (scopeChanged) {
      nextSnap = controller.convergeInstant("right", "context-switch", { open: desktopTargetOpen, widthPx: currentWidth });
    } else {
      // 按 v0.1.3 基线还原（UIP-0317 / session-tools.js:487-488）：
      // 展开（从 hidden=true 切入）保留 twoPhase 双帧落位 0px 起点；收起（面板已在屏上展开）直接进入 closing 态，
      // 消除 2×rAF 起动延迟，确保点击当帧同步启动 --workspace-reader-track 165ms 退场过渡。
      const prevSide = controller.getSideState("right");
      const needsTwoPhase = desktopTargetOpen || prevSide.isPreparing;
      nextSnap = controller.transition({ side: "right", open: desktopTargetOpen, widthPx: currentWidth, reason: "toggle", twoPhase: needsTwoPhase });
    }

    const boundToken = nextSnap.anchorToken;
    activeTransitionTokenRef.current = boundToken;
    setPanelSnapshot(nextSnap);
    onOpenChangeRef.current?.(sessionOpen);

    const finalizeTransition = () => {
      if (activeTransitionTokenRef.current !== boundToken) return;
      activeTransitionTokenRef.current = null;
      setPanelSnapshot(controller.completeTransition("right", boundToken));
    };

    const scheduleFallback = (fallbackMs: number) => {
      if (fallbackMs <= 0) return;
      fallbackTimerRef.current = setTimeout(() => {
        fallbackTimerRef.current = null;
        if (activeTransitionTokenRef.current !== boundToken) return;
        // 按 v0.1.3 基线还原（UIP-0317）：若 --workspace-reader-track 仍在运行或暂停，等待其 finished 收尾，避免提前清空 closing 态导致 0/50/165ms 帧无变化。
        const activeAnim = findActiveReaderTrackAnimation();
        if (activeAnim?.finished) {
          void activeAnim.finished.then(finalizeTransition, finalizeTransition);
          return;
        }
        finalizeTransition();
      }, fallbackMs);
    };

    if (nextSnap.isPreparing && typeof requestAnimationFrame === "function") {
      commitRafRef.current = requestAnimationFrame(() => {
        commitRafRef.current = null;
        if (activeTransitionTokenRef.current !== boundToken) return;
        commitRaf2Ref.current = requestAnimationFrame(() => {
          commitRaf2Ref.current = null;
          if (activeTransitionTokenRef.current !== boundToken) return;
          const committed = controller.commitTransitionFrame("right", boundToken);
          setPanelSnapshot(committed);
          if (committed.isTransitioning) {
            scheduleFallback(committed.fallbackMs);
          }
        });
      });
    } else if (nextSnap.isPreparing) {
      const committed = controller.commitTransitionFrame("right", boundToken);
      setPanelSnapshot(committed);
      if (committed.isTransitioning) {
        scheduleFallback(committed.fallbackMs);
      }
    } else if (nextSnap.isTransitioning) {
      scheduleFallback(nextSnap.fallbackMs);
    }

    return () => {
      if (commitRafRef.current !== null) {
        cancelAnimationFrame(commitRafRef.current);
        commitRafRef.current = null;
      }
      if (commitRaf2Ref.current !== null) {
        cancelAnimationFrame(commitRaf2Ref.current);
        commitRaf2Ref.current = null;
      }
      if (fallbackTimerRef.current !== null) {
        clearTimeout(fallbackTimerRef.current);
        fallbackTimerRef.current = null;
      }
      if (activeTransitionTokenRef.current !== null) {
        controller.completeTransition("right", activeTransitionTokenRef.current);
        activeTransitionTokenRef.current = null;
      }
    };
  }, [activeScopeKey, effectiveIsMobile, sessionOpen, controller]);

  useEffect(() => {
    if (dragSessionRef.current) return;
    const currentSide = controller.getSideState("right");
    if (currentSide.isTransitioning || currentSide.expandedWidthPx === sessionWidth) return;
    setPanelSnapshot(controller.convergeInstant("right", "resize", { open: !effectiveIsMobile && sessionOpen, widthPx: sessionWidth }));
  }, [sessionWidth, effectiveIsMobile, sessionOpen, controller]);

  const finishDragResize = useCallback(
    (restoreOriginal: boolean) => {
      const drag = dragSessionRef.current;
      if (!drag) return;
      if (drag.rafId !== null) cancelAnimationFrame(drag.rafId);
      dragSessionRef.current = null;
      setIsResizing(false);
      setGlobalReaderResizingFlag(false);
      onResizingChangeRef.current?.(false);

      const targetWidth = restoreOriginal ? drag.startWidth : drag.pendingWidth;
      if (targetWidth !== null) {
        // 仅在松手提交时持久化 preferredWidth（放弃取消时不覆盖 localStorage）
        const applied = store.getState().setPanelWidth(targetWidth, activeScopeKey ?? undefined, {
          persistPreferred: !restoreOriginal,
          maxAvailableWidth,
        });
        setPanelSnapshot(controller.convergeInstant("right", "drag", { open: true, widthPx: applied }));
        onWidthChange?.(applied);
      }
      controller.releaseAnchorToken(drag.anchorToken);
    },
    [activeScopeKey, controller, maxAvailableWidth, onWidthChange, store],
  );

  const handleResizePointerDown = (event: PointerEvent<HTMLDivElement>) => {
    if (event.button !== 0 || !event.isPrimary || !activeScopeKey) return;
    event.preventDefault();
    event.currentTarget.setPointerCapture?.(event.pointerId);

    const anchorToken = controller.acquireAnchorToken("right");
    dragSessionRef.current = { pointerId: event.pointerId, startX: event.clientX, startWidth: sessionWidth, anchorToken, rafId: null, pendingWidth: null };
    setIsResizing(true);
    setGlobalReaderResizingFlag(true);
    onResizingChangeRef.current?.(true);
  };

  const handleResizePointerMove = (event: PointerEvent<HTMLDivElement>) => {
    const drag = dragSessionRef.current;
    if (!drag || drag.pointerId !== event.pointerId) return;
    drag.pendingWidth = clampReaderWidth(drag.startWidth + (drag.startX - event.clientX), maxAvailableWidth);
    if (drag.rafId === null) {
      drag.rafId = requestAnimationFrame(() => {
        const live = dragSessionRef.current;
        if (!live || live.pendingWidth === null) return;
        live.rafId = null;
        // 拖拽过程中不落盘 localStorage，避免高频同步 IO 抖动（T-07）
        const applied = store.getState().setPanelWidth(live.pendingWidth, activeScopeKey ?? undefined, {
          persistPreferred: false,
          maxAvailableWidth,
        });
        setPanelSnapshot(controller.convergeInstant("right", "drag", { open: true, widthPx: applied }));
      });
    }
  };

  const handleResizePointerUp = (event: PointerEvent<HTMLDivElement>) => {
    const drag = dragSessionRef.current;
    if (!drag || drag.pointerId !== event.pointerId) return;
    event.currentTarget.releasePointerCapture?.(event.pointerId);
    finishDragResize(false);
  };

  const handleResizePointerCancel = () => finishDragResize(true);

  const handleResizeDoubleClick = () => {
    if (!activeScopeKey) return;
    if (activeTransitionTokenRef.current !== null) {
      controller.completeTransition("right", activeTransitionTokenRef.current);
      activeTransitionTokenRef.current = null;
    }
    const applied = store.getState().setPanelWidth(READER_DEFAULT_WIDTH, activeScopeKey, { persistPreferred: true, maxAvailableWidth });
    setPanelSnapshot(controller.convergeInstant("right", "resize", { open: true, widthPx: applied }));
    onWidthChange?.(applied);
  };

  const handleResizeKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (!activeScopeKey) return;
    let targetWidth: number | null = null;
    if (event.key === "ArrowLeft") targetWidth = sessionWidth + KEYBOARD_RESIZE_STEP_PX;
    else if (event.key === "ArrowRight") targetWidth = sessionWidth - KEYBOARD_RESIZE_STEP_PX;
    else if (event.key === "Home") targetWidth = READER_MIN_WIDTH;
    else if (event.key === "End") targetWidth = maxAvailableWidth ? Math.max(READER_MIN_WIDTH, Math.floor(maxAvailableWidth)) : READER_MAX_WIDTH;
    else if (event.key === "Escape" && dragSessionRef.current) {
      event.preventDefault();
      finishDragResize(true);
      return;
    } else return;

    event.preventDefault();
    const applied = store.getState().setPanelWidth(targetWidth, activeScopeKey, { persistPreferred: true, maxAvailableWidth });
    setPanelSnapshot(controller.convergeInstant("right", "drag", { open: true, widthPx: applied }));
    onWidthChange?.(applied);
  };

  const completePanelTransition = () => {
    if (panelSnapshot.isTransitioning && !panelSnapshot.isPreparing) {
      const token = panelSnapshot.anchorToken;
      if (activeTransitionTokenRef.current === token) activeTransitionTokenRef.current = null;
      setPanelSnapshot(controller.completeTransition("right", token));
    }
  };

  return {
    panelSnapshot,
    isResizing,
    completePanelTransition,
    handleResizePointerDown,
    handleResizePointerMove,
    handleResizePointerUp,
    handleResizePointerCancel,
    handleResizeDoubleClick,
    handleResizeKeyDown,
  };
}

/**
 * 移动端整页与双层详情栈系统返回集成（T-12 / D-Read ④）：
 * - 打开阅读器整页或深入详情层时同步压入 history 哨兵记录；
 * - 响应浏览器 popstate 与 Android elves-native-back，优先关闭打开的媒体灯箱，其次逐层退回详情 → 列表 → 主会话。
 */
export function useMobileReaderHistoryBack({ enabled, depth, onBack }: { readonly enabled: boolean; readonly depth: number; readonly onBack: () => void }) {
  const onBackRef = useRef(onBack);
  onBackRef.current = onBack;
  const pushedDepthRef = useRef(0);
  const depthRef = useRef(depth);
  depthRef.current = depth;

  useEffect(() => {
    if (typeof window === "undefined" || !window.history || typeof window.history.pushState !== "function") return;
    if (!enabled || depth <= 0) {
      pushedDepthRef.current = 0;
      return;
    }
    while (pushedDepthRef.current < depth) {
      const nextDepth = pushedDepthRef.current + 1;
      try {
        window.history.pushState({ elvesReaderMobileDepth: nextDepth }, "");
      } catch {
        break;
      }
      pushedDepthRef.current = nextDepth;
    }
    if (pushedDepthRef.current > depth) {
      pushedDepthRef.current = depth;
    }
  }, [depth, enabled]);

  useEffect(() => {
    if (!enabled || depth <= 0 || typeof window === "undefined" || typeof document === "undefined") return;

    const handleNativeBack = (event: Event) => {
      if (event.defaultPrevented) return;
      if (document.querySelector("dialog#image-preview-dialog[open], dialog#video-preview-dialog[open]")) {
        event.preventDefault();
        closeActiveMediaPreviews();
        return;
      }
      event.preventDefault();
      pushedDepthRef.current = Math.max(0, pushedDepthRef.current - 1);
      onBackRef.current();
    };

    const handlePopState = () => {
      if (depthRef.current <= 0) return;
      if (document.querySelector("dialog#image-preview-dialog[open], dialog#video-preview-dialog[open]")) {
        closeActiveMediaPreviews();
        return;
      }
      pushedDepthRef.current = Math.max(0, pushedDepthRef.current - 1);
      onBackRef.current();
    };

    document.addEventListener("elves-native-back", handleNativeBack);
    window.addEventListener("elves-native-back", handleNativeBack);
    window.addEventListener("popstate", handlePopState);
    return () => {
      document.removeEventListener("elves-native-back", handleNativeBack);
      window.removeEventListener("elves-native-back", handleNativeBack);
      window.removeEventListener("popstate", handlePopState);
    };
  }, [depth, enabled]);
}

const LONG_PRESS_DURATION_MS = 500;
const LONG_PRESS_MOVE_LIMIT_PX = 10;

// 移动端触屏长按手势触发会话同款上下文菜单（文件树与变更列表共用）
export function useLongPressContextMenu(onItemContextMenu?: (event: MouseEvent<HTMLElement>, target: ReaderFileContextTarget) => void) {
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const startPointRef = useRef<{ x: number; y: number } | null>(null);

  const cancel = useCallback(() => {
    if (timerRef.current !== null) {
      clearTimeout(timerRef.current);
      timerRef.current = null;
    }
    startPointRef.current = null;
  }, []);

  useEffect(() => cancel, [cancel]);

  const onTouchStart = useCallback(
    (event: TouchEvent<HTMLElement>, target: ReaderFileContextTarget) => {
      if (!onItemContextMenu || event.touches.length !== 1) return;
      const touch = event.touches[0];
      if (!touch) return;
      cancel();
      const clientX = touch.clientX;
      const clientY = touch.clientY;
      const currentTarget = event.currentTarget;
      startPointRef.current = { x: clientX, y: clientY };
      timerRef.current = setTimeout(() => {
        timerRef.current = null;
        startPointRef.current = null;
        const syntheticEvent = {
          preventDefault: () => {},
          stopPropagation: () => {},
          clientX,
          clientY,
          currentTarget,
        } as unknown as MouseEvent<HTMLElement>;
        onItemContextMenu(syntheticEvent, target);
      }, LONG_PRESS_DURATION_MS);
    },
    [cancel, onItemContextMenu],
  );

  const onTouchMove = useCallback(
    (event: TouchEvent<HTMLElement>) => {
      const start = startPointRef.current;
      const touch = event.touches[0];
      if (!start || !touch) return;
      if (Math.hypot(touch.clientX - start.x, touch.clientY - start.y) > LONG_PRESS_MOVE_LIMIT_PX) {
        cancel();
      }
    },
    [cancel],
  );

  return { onTouchStart, onTouchMove, onTouchEnd: cancel, onTouchCancel: cancel };
}
