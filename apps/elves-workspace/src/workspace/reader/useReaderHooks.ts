import { type KeyboardEvent, type PointerEvent, useCallback, useEffect, useRef, useState } from "react";
import { type PanelPushController, type PanelSideSnapshot, createPanelPushController } from "../../engines/panel/panelPushController";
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
  type ReaderFileEntry,
  type ReaderFileFormatRequest,
  type ReaderFileWindowRequest,
  type ReaderHtmlPreviewContent,
  type ReaderStoreHook,
  type ReaderSubagentsSnapshot,
  type ReaderTab,
  type ReaderTaskRecordsSnapshot,
  clampReaderWidth,
  createChangesLruCache,
  normalizeReaderPath,
} from "./readerStore";

export interface ReaderScopedLoadContext {
  readonly scopeKey: string;
  readonly authEpoch: number;
  readonly signal: AbortSignal;
  readonly tab: ReaderTab;
  /** 若标签源自侧边会话/子智能体，显式携带其原 threadId，绝不借用当前主会话 */
  readonly sourceThreadId?: string;
  /** 若标签源自跨项目引用，显式携带其原 projectId，绝不借用当前主项目 */
  readonly sourceProjectId?: string;
}

export type ReaderChangesLoaderResult = ReadonlyArray<ReaderChangeEntry> | ReaderChangesPayload;

export interface ReaderTabLoaders {
  onLoadFiles?: (ctx: ReaderScopedLoadContext) => Promise<ReadonlyArray<ReaderFileEntry>>;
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

      api.updateTab(tab.id, { loadState: "loading", errorMessage: null }, token.scopeKey, token);

      try {
        if (tab.kind === "files" && onLoadFiles) {
          const filesData = await onLoadFiles(loadCtx);
          if (store.getState().isScopedRequestValid(token)) {
            store.getState().updateTab(tab.id, { filesData, loadState: "ready", errorMessage: null }, token.scopeKey, token);
          }
        } else if (tab.kind === "changes" && onLoadChanges) {
          const rawResult = await onLoadChanges(loadCtx);
          if (store.getState().isScopedRequestValid(token)) {
            const { files, meta, payload } = normalizeChangesLoaderResult(rawResult);
            cache.setList(projectKey, payload);
            store.getState().updateTab(tab.id, { changesData: files, changesMeta: meta, loadState: "ready", errorMessage: null }, token.scopeKey, token);
          }
        } else if (tab.kind === "file" && onLoadFile) {
          const fileData = await onLoadFile({
            ...loadCtx,
            path: tab.path,
            line: tab.line,
            ...(options?.window ? { window: options.window } : {}),
            ...(options?.format ? { format: options.format } : {}),
          });
          if (store.getState().isScopedRequestValid(token)) {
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
 * 封装右侧面板合成器平推控制器与拖拽/键盘/双击复位调宽交互：
 * 用户要求（2026-12-09）：PC 右侧标签面板展开 220ms / 收起 165ms（75%+150ms 下限），统一复用 ui/motion 兜底常量。
 */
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
  onLockScrollAnchor?: (token: number) => void;
  onUnlockScrollAnchor?: (lastToken: number) => void;
}) {
  const onLockRef = useRef(onLockScrollAnchor);
  const onUnlockRef = useRef(onUnlockScrollAnchor);
  const onOpenChangeRef = useRef(onOpenChange);

  useEffect(() => {
    onLockRef.current = onLockScrollAnchor;
    onUnlockRef.current = onUnlockScrollAnchor;
    onOpenChangeRef.current = onOpenChange;
  }, [onLockScrollAnchor, onUnlockScrollAnchor, onOpenChange]);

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
  const activeTransitionTokenRef = useRef<number | null>(null);
  const sessionWidthRef = useRef<number>(sessionWidth);
  const prevScopeRef = useRef<string | null>(activeScopeKey);
  const prevMobileRef = useRef<boolean>(effectiveIsMobile);

  useEffect(() => {
    sessionWidthRef.current = sessionWidth;
  }, [sessionWidth]);

  useEffect(() => {
    return () => {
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

  useEffect(() => {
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
      nextSnap = controller.transition({ side: "right", open: desktopTargetOpen, widthPx: currentWidth, reason: "toggle" });
    }

    activeTransitionTokenRef.current = nextSnap.anchorToken;
    setPanelSnapshot(nextSnap);
    onOpenChangeRef.current?.(sessionOpen);

    if (nextSnap.isTransitioning && nextSnap.fallbackMs > 0) {
      const boundToken = nextSnap.anchorToken;
      fallbackTimerRef.current = setTimeout(() => {
        fallbackTimerRef.current = null;
        if (activeTransitionTokenRef.current === boundToken) activeTransitionTokenRef.current = null;
        setPanelSnapshot(controller.completeTransition("right", boundToken));
      }, nextSnap.fallbackMs);
    }

    return () => {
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

      const targetWidth = restoreOriginal ? drag.startWidth : drag.pendingWidth;
      if (targetWidth !== null) {
        const applied = store.getState().setPanelWidth(targetWidth, activeScopeKey ?? undefined, { maxAvailableWidth });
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
        const applied = store.getState().setPanelWidth(live.pendingWidth, activeScopeKey ?? undefined, { maxAvailableWidth });
        setPanelSnapshot(controller.convergeInstant("right", "drag", { open: true, widthPx: applied }));
        onWidthChange?.(applied);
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
    const applied = store.getState().setPanelWidth(READER_DEFAULT_WIDTH, activeScopeKey, { maxAvailableWidth });
    setPanelSnapshot(controller.convergeInstant("right", "resize", { open: true, widthPx: applied }));
    onWidthChange?.(applied);
  };

  const handleResizeKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (!activeScopeKey) return;
    let targetWidth: number | null = null;
    if (event.key === "ArrowLeft") targetWidth = sessionWidth + KEYBOARD_RESIZE_STEP_PX;
    else if (event.key === "ArrowRight") targetWidth = sessionWidth - KEYBOARD_RESIZE_STEP_PX;
    else if (event.key === "Home") targetWidth = READER_MIN_WIDTH;
    else if (event.key === "End") targetWidth = maxAvailableWidth ? Math.min(READER_MAX_WIDTH, maxAvailableWidth) : READER_MAX_WIDTH;
    else if (event.key === "Escape" && dragSessionRef.current) {
      event.preventDefault();
      finishDragResize(true);
      return;
    } else return;

    event.preventDefault();
    const applied = store.getState().setPanelWidth(targetWidth, activeScopeKey, { maxAvailableWidth });
    setPanelSnapshot(controller.convergeInstant("right", "drag", { open: true, widthPx: applied }));
    onWidthChange?.(applied);
  };

  const completePanelTransition = () => {
    if (panelSnapshot.isTransitioning) {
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
