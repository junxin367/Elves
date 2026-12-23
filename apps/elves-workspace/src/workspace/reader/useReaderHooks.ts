import { type KeyboardEvent, type PointerEvent, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { type PanelPushController, type PanelSideSnapshot, createPanelPushController } from "../../engines/panel/panelPushController";
import { type MobileReaderRouteItemPayload, type ReaderResizeSessionController, createReaderResizeSessionController } from "./readerInteractionModels";
import { type ControllerHandledLoadResult, isControllerHandledLoadResult } from "./readerTypes";
import { useMobileReaderHistoryBack } from "./useMobileReaderHistory";
export { useMobileReaderHistoryBack };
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
  type ReaderFilesMeta,
  type ReaderFilesPayload,
  type ReaderFileWindowRequest,
  type ReaderHtmlPreviewContent,
  type ReaderStoreHook,
  type ReaderSubagentsSnapshot,
  type ReaderTab,
  type ReaderTaskRecordsSnapshot,
  createChangesLruCache,
  isHtmlPreviewTab,
  isOversizedHtmlPreviewError,
  mergeTextWindowSegment,
  normalizeReaderPath,
  resolveMobileReaderParentTab,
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
  onLoadFiles?: (ctx: ReaderScopedLoadContext) => Promise<ReaderFilesLoaderResult | ControllerHandledLoadResult>;
  onLoadChanges?: (ctx: ReaderScopedLoadContext) => Promise<ReaderChangesLoaderResult | ControllerHandledLoadResult>;
  onLoadFile?: (
    ctx: ReaderScopedLoadContext & {
      path: string;
      line?: number | null;
      window?: ReaderFileWindowRequest;
      format?: ReaderFileFormatRequest;
    },
  ) => Promise<ReaderFileContent | ControllerHandledLoadResult>;
  onLoadDiff?: (
    ctx: ReaderScopedLoadContext & { path: string; section: ReaderDiffSection; repository?: string },
  ) => Promise<ReaderDiffContent | ControllerHandledLoadResult>;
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

      const loadAsHtmlPreview = isHtmlPreviewTab(tab);
      const hasLoader =
        (tab.kind === "files" && Boolean(onLoadFiles)) ||
        (tab.kind === "changes" && Boolean(onLoadChanges)) ||
        (tab.kind === "file" && (loadAsHtmlPreview ? Boolean(onLoadHtmlPreview) : Boolean(onLoadFile))) ||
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
        tab.kind === "file" &&
        !loadAsHtmlPreview &&
        Boolean(options?.window && (options.window.mode === "append" || options.window.mode === "prepend") && tab.fileData);
      // 用户要求（2026-12-23）：后台任务详情已有内容时刷新（含手动点击与定时轮询）静默更新，
      // 不切换为 loading 态以免触发加载中视觉或打断轮询定时器；首次无数据冷加载仍置 loading 显示骨架屏。
      const isSilentTaskDetailRefresh = tab.kind === "task" && Boolean(tab.taskDetailData);
      if (!isIncrementalWindowLoad && !isSilentTaskDetailRefresh) {
        api.updateTab(tab.id, { loadState: "loading", errorMessage: null }, token.scopeKey, token);
      }

      try {
        if (tab.kind === "files" && onLoadFiles) {
          const rawResult = await onLoadFiles(loadCtx);
          if (!isControllerHandledLoadResult(rawResult) && store.getState().isScopedRequestValid(token)) {
            const { files, meta } = normalizeFilesLoaderResult(rawResult);
            store
              .getState()
              .updateTab(tab.id, { filesData: files, ...(meta ? { filesMeta: meta } : {}), loadState: "ready", errorMessage: null }, token.scopeKey, token);
          }
        } else if (tab.kind === "changes" && onLoadChanges) {
          const rawResult = await onLoadChanges(loadCtx);
          if (!isControllerHandledLoadResult(rawResult) && store.getState().isScopedRequestValid(token)) {
            const { files, meta, payload } = normalizeChangesLoaderResult(rawResult);
            cache.setList(projectKey, payload);
            store.getState().updateTab(tab.id, { changesData: files, changesMeta: meta, loadState: "ready", errorMessage: null }, token.scopeKey, token);
          }
        } else if (loadAsHtmlPreview && onLoadHtmlPreview) {
          const htmlPreviewData = await onLoadHtmlPreview({ ...loadCtx, path: tab.path });
          const latestTab = store.getState().sessions[token.scopeKey]?.tabs.find(t => t.id === tab.id);
          if (store.getState().isScopedRequestValid(token) && isHtmlPreviewTab(latestTab)) {
            store.getState().updateTab(tab.id, { htmlPreviewData, loadState: "ready", errorMessage: null }, token.scopeKey, token);
          }
        } else if (tab.kind === "file" && onLoadFile) {
          const rawFileData = await onLoadFile({
            ...loadCtx,
            path: tab.path,
            line: tab.line,
            ...(options?.window ? { window: options.window } : {}),
            ...(options?.format ? { format: options.format } : {}),
          });
          if (!isControllerHandledLoadResult(rawFileData) && store.getState().isScopedRequestValid(token)) {
            const latestPrev = store.getState().sessions[token.scopeKey]?.tabs.find(t => t.id === tab.id)?.fileData ?? tab.fileData;
            const fileData =
              isIncrementalWindowLoad && options?.window ? mergeTextWindowSegment(latestPrev, rawFileData, options.window.direction) : rawFileData;
            store.getState().updateTab(tab.id, { fileData, loadState: "ready", errorMessage: null }, token.scopeKey, token);
          }
        } else if (tab.kind === "diff" && onLoadDiff) {
          const diffData = await onLoadDiff({ ...loadCtx, path: tab.path, section: tab.section ?? "unstaged", repository: tab.repository });
          if (!isControllerHandledLoadResult(diffData) && store.getState().isScopedRequestValid(token)) {
            const dKey = buildChangesCacheDetailKey(tab);
            cache.setDetail(projectKey, dKey, diffData);
            store.getState().updateTab(tab.id, { diffData, loadState: "ready", errorMessage: null }, token.scopeKey, token);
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
        // 超过 4 MiB 的大 HTML（HTTP 413）在同一个标签内原地降级为分块源码视图，不关闭重建标签、不展示 413 报错卡。
        if (loadAsHtmlPreview && isOversizedHtmlPreviewError(error) && onLoadFile) {
          store.getState().updateTab(
            tab.id,
            {
              viewMode: "source",
              computedViewMode: "source",
              preferredSourceMode: true,
              htmlPreviewData: null,
              loadState: "idle",
              errorMessage: null,
            },
            token.scopeKey,
            token,
          );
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

interface ReaderTransitionTimerRefs {
  readonly commitRafRef: { current: number | null };
  readonly commitRaf2Ref: { current: number | null };
  readonly fallbackTimerRef: { current: ReturnType<typeof setTimeout> | null };
  readonly activeTransitionTokenRef: { current: number | null };
}

function cancelReaderTransitionTimers(refs: ReaderTransitionTimerRefs): void {
  if (refs.commitRafRef.current !== null) {
    cancelAnimationFrame(refs.commitRafRef.current);
    refs.commitRafRef.current = null;
  }
  if (refs.commitRaf2Ref.current !== null) {
    cancelAnimationFrame(refs.commitRaf2Ref.current);
    refs.commitRaf2Ref.current = null;
  }
  if (refs.fallbackTimerRef.current !== null) {
    clearTimeout(refs.fallbackTimerRef.current);
    refs.fallbackTimerRef.current = null;
  }
}

function cancelAndCompleteReaderTransition(refs: ReaderTransitionTimerRefs, controller: PanelPushController): PanelSideSnapshot | null {
  cancelReaderTransitionTimers(refs);
  if (refs.activeTransitionTokenRef.current !== null) {
    const settled = controller.completeTransition("right", refs.activeTransitionTokenRef.current);
    refs.activeTransitionTokenRef.current = null;
    return settled;
  }
  return null;
}

function scheduleReaderTransitionCommit(params: {
  readonly refs: ReaderTransitionTimerRefs;
  readonly controller: PanelPushController;
  readonly boundToken: number | null;
  readonly nextSnap: PanelSideSnapshot;
  readonly onSnapshot: (snap: PanelSideSnapshot) => void;
}): void {
  const { refs, controller, boundToken, nextSnap, onSnapshot } = params;
  const finalizeTransition = () => {
    if (refs.activeTransitionTokenRef.current !== boundToken) return;
    refs.activeTransitionTokenRef.current = null;
    onSnapshot(controller.completeTransition("right", boundToken));
  };

  const scheduleFallback = (fallbackMs: number) => {
    if (fallbackMs <= 0) return;
    refs.fallbackTimerRef.current = setTimeout(() => {
      refs.fallbackTimerRef.current = null;
      if (refs.activeTransitionTokenRef.current !== boundToken) return;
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
    refs.commitRafRef.current = requestAnimationFrame(() => {
      refs.commitRafRef.current = null;
      if (refs.activeTransitionTokenRef.current !== boundToken) return;
      refs.commitRaf2Ref.current = requestAnimationFrame(() => {
        refs.commitRaf2Ref.current = null;
        if (refs.activeTransitionTokenRef.current !== boundToken) return;
        const committed = controller.commitTransitionFrame("right", boundToken);
        onSnapshot(committed);
        if (committed.isTransitioning) {
          scheduleFallback(committed.fallbackMs);
        }
      });
    });
  } else if (nextSnap.isPreparing) {
    const committed = controller.commitTransitionFrame("right", boundToken);
    onSnapshot(committed);
    if (committed.isTransitioning) {
      scheduleFallback(committed.fallbackMs);
    }
  } else if (nextSnap.isTransitioning) {
    scheduleFallback(nextSnap.fallbackMs);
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
  const onWidthChangeRef = useRef(onWidthChange);
  const activeScopeKeyRef = useRef(activeScopeKey);
  activeScopeKeyRef.current = activeScopeKey;
  const maxAvailableWidthRef = useRef(maxAvailableWidth);
  maxAvailableWidthRef.current = maxAvailableWidth;

  useEffect(() => {
    onLockRef.current = onLockScrollAnchor;
    onUnlockRef.current = onUnlockScrollAnchor;
    onOpenChangeRef.current = onOpenChange;
    onResizingChangeRef.current = onResizingChange;
    onWidthChangeRef.current = onWidthChange;
  }, [onLockScrollAnchor, onUnlockScrollAnchor, onOpenChange, onResizingChange, onWidthChange]);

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

  const resizeControllerRef = useRef<ReaderResizeSessionController | null>(null);
  const fallbackTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const commitRafRef = useRef<number | null>(null);
  const commitRaf2Ref = useRef<number | null>(null);
  const activeTransitionTokenRef = useRef<number | null>(null);
  const sessionWidthRef = useRef<number>(sessionWidth);
  sessionWidthRef.current = sessionWidth;
  const prevScopeRef = useRef<string | null>(activeScopeKey);
  const prevMobileRef = useRef<boolean>(effectiveIsMobile);

  const settleActivePanelTransition = useCallback(() => {
    const settled = cancelAndCompleteReaderTransition({ commitRafRef, commitRaf2Ref, fallbackTimerRef, activeTransitionTokenRef }, controller);
    if (settled) {
      setPanelSnapshot(settled);
      return;
    }
    if (controller.getSideState("right").isTransitioning) {
      setPanelSnapshot(controller.completeTransition("right"));
    }
  }, [controller]);

  // 按 6072e9be6 恢复（LP-0786）：旧位置 assets/harness/session-tools/reader-layout.js:556-600，
  // 统一承载 pointerdown / keydown / dblclick 收敛在途推栏动画与 lostpointercapture 回滚释放。
  if (!resizeControllerRef.current) {
    resizeControllerRef.current = createReaderResizeSessionController({
      minWidth: READER_MIN_WIDTH,
      defaultWidth: READER_DEFAULT_WIDTH,
      fallbackMaxWidth: READER_MAX_WIDTH,
      keyboardStepPx: KEYBOARD_RESIZE_STEP_PX,
      getCurrentWidth: () => sessionWidthRef.current,
      getMaxAvailableWidth: () => maxAvailableWidthRef.current,
      settleActiveTransition: () => settleActivePanelTransition(),
      acquireAnchorToken: () => controller.acquireAnchorToken("right"),
      releaseAnchorToken: token => controller.releaseAnchorToken(token),
      applyWidth: (targetWidth, { persistPreferred, source }) => {
        const applied = store.getState().setPanelWidth(targetWidth, activeScopeKeyRef.current ?? undefined, {
          persistPreferred,
          maxAvailableWidth: maxAvailableWidthRef.current,
        });
        setPanelSnapshot(controller.convergeInstant("right", source, { open: true, widthPx: applied }));
        if (persistPreferred) onWidthChangeRef.current?.(applied);
        return applied;
      },
      onResizingChange: flag => {
        setIsResizing(flag);
        setGlobalReaderResizingFlag(flag);
        onResizingChangeRef.current?.(flag);
      },
    });
  }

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
      resizeControllerRef.current?.dispose();
      setGlobalReaderResizingFlag(false);
      onResizingChangeRef.current?.(false);
      cancelAndCompleteReaderTransition({ commitRafRef, commitRaf2Ref, fallbackTimerRef, activeTransitionTokenRef }, controller);
      if (internalController) internalController.dispose();
    };
  }, [controller, internalController]);

  // 用户要求（2026-12-16 动效对齐）：使用 useLayoutEffect 同步落位推栏准备态，避免收起首帧在绘制前瞬隐为 hidden/width:0；
  // 配合双 rAF 确保起点帧（480px 或 0px）真正提交样式后再切到目标宽与过渡，杜绝收起跳变（对齐 DESIGN.md 第 99.1/99.4 条）。
  useLayoutEffect(() => {
    const timerRefs: ReaderTransitionTimerRefs = { commitRafRef, commitRaf2Ref, fallbackTimerRef, activeTransitionTokenRef };
    cancelReaderTransitionTimers(timerRefs);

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

    scheduleReaderTransitionCommit({ refs: timerRefs, controller, boundToken, nextSnap, onSnapshot: setPanelSnapshot });

    return () => {
      cancelAndCompleteReaderTransition(timerRefs, controller);
    };
  }, [activeScopeKey, effectiveIsMobile, sessionOpen, controller]);

  useEffect(() => {
    if (resizeControllerRef.current?.isDragging()) return;
    const currentSide = controller.getSideState("right");
    if (currentSide.isTransitioning || currentSide.expandedWidthPx === sessionWidth) return;
    setPanelSnapshot(controller.convergeInstant("right", "resize", { open: !effectiveIsMobile && sessionOpen, widthPx: sessionWidth }));
  }, [sessionWidth, effectiveIsMobile, sessionOpen, controller]);

  const handleResizePointerDown = (event: PointerEvent<HTMLDivElement>) => {
    if (!activeScopeKey) return;
    resizeControllerRef.current?.onPointerDown(event);
  };

  const handleResizePointerMove = (event: PointerEvent<HTMLDivElement>) => {
    resizeControllerRef.current?.onPointerMove(event);
  };

  const handleResizePointerUp = (event: PointerEvent<HTMLDivElement>) => {
    resizeControllerRef.current?.onPointerUp(event);
  };

  const handleResizePointerCancel = () => {
    resizeControllerRef.current?.onPointerCancel();
  };

  const handleResizeLostPointerCapture = () => {
    resizeControllerRef.current?.onLostPointerCapture();
  };

  const handleResizeDoubleClick = () => {
    if (!activeScopeKey) return;
    resizeControllerRef.current?.onDoubleClick();
  };

  const handleResizeKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (!activeScopeKey) return;
    resizeControllerRef.current?.onKeyDown(event);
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
    handleResizeLostPointerCapture,
    handleResizeDoubleClick,
    handleResizeKeyDown,
  };
}

/**
 * 按 6072e9be6 恢复（LP-0330）：旧位置 scripts/conversation-pane-parity-subagents.test.mjs:722-1015 与 assets/harness/subagent-views.js:769-927，
 * 沿移动端父层关系递归解析完整整页栈（[rootTab, ..., activeTab]），完整支持 H1(subagents) → H2(subagent) → H3(file/html-preview) 3 层回退与前进。
 */
export function resolveMobileReaderStack(
  effectiveIsMobile: boolean,
  activeTab: ReaderTab | null,
  sessionTabs: ReadonlyArray<ReaderTab>,
): ReadonlyArray<ReaderTab> {
  if (!effectiveIsMobile || !activeTab) return [];
  const chain: ReaderTab[] = [activeTab];
  const visited = new Set<string>([activeTab.id]);
  let cursor: ReaderTab | null = activeTab;
  while (cursor) {
    const parent = resolveMobileReaderParentTab(effectiveIsMobile, cursor, sessionTabs);
    if (!parent || visited.has(parent.id)) break;
    visited.add(parent.id);
    chain.unshift(parent);
    cursor = parent;
  }
  return chain;
}

/** 按 6072e9be6 恢复（LP-0330）：以整页栈底根标签类型作为稳定 routeKind，避免 H2(subagent)→H3(file) 切换 routeKey 导致历史控制器销毁换 owner。 */
export function resolveMobileReaderRootRouteKind(stack: ReadonlyArray<ReaderTab>, activeTab: ReaderTab | null): string | null {
  return stack[0]?.kind ?? activeTab?.kind ?? null;
}

/** 按 6072e9be6 恢复（LP-0330）：按目标深度解析应退回的标签，支持逐级退栈与 popstate 跨层跳回（如 H3→H1），depth<=0 返回 null 退回主会话。 */
export function resolveMobileReaderBackTargetTab(stack: ReadonlyArray<ReaderTab>, targetDepth?: number): ReaderTab | null {
  if (stack.length === 0) return null;
  if (targetDepth === undefined) {
    return stack.length > 1 ? (stack[stack.length - 2] ?? null) : null;
  }
  if (targetDepth <= 0) return null;
  const clampedIdx = Math.min(targetDepth, stack.length - 1) - 1;
  return clampedIdx >= 0 ? (stack[clampedIdx] ?? null) : null;
}

/**
 * 移动端多层整页栈与 history 桥接（LP-0330 按 6072e9be6 恢复）：
 * 支持 H1→H2→H3 多层回退/前进与稳定根路由键（替代仅支持 2 层的 useWorkspaceMobileReaderBridge）。
 */
export function useWorkspaceMobileReaderStackBridge({
  store,
  effectiveIsMobile,
  isMobileScreenOpen,
  activeScopeKey,
  activeTab,
  sessionTabs,
  openFileInScope,
}: {
  readonly store: ReaderStoreHook;
  readonly effectiveIsMobile: boolean;
  readonly isMobileScreenOpen: boolean;
  readonly activeScopeKey: string | null;
  readonly activeTab: ReaderTab | null;
  readonly sessionTabs: ReadonlyArray<ReaderTab>;
  readonly openFileInScope: (scopeKey: string, path: string) => void;
}): {
  readonly mobileStack: ReadonlyArray<ReaderTab>;
  readonly mobileParentListTab: ReaderTab | null;
  readonly mobileBackPending: boolean;
  readonly requestMobileBack: () => void;
  readonly mobileRestoreFocusTarget: HTMLElement | null;
} {
  const mobileStack = useMemo(() => resolveMobileReaderStack(effectiveIsMobile, activeTab, sessionTabs), [activeTab, effectiveIsMobile, sessionTabs]);
  const mobileParentListTab = mobileStack.length > 1 ? (mobileStack[mobileStack.length - 2] ?? null) : null;
  const focusCaptureRef = useRef<{ trigger: HTMLElement | null; restore: boolean; wasOpen: boolean }>({ trigger: null, restore: false, wasOpen: false });
  if (isMobileScreenOpen && !focusCaptureRef.current.wasOpen) {
    focusCaptureRef.current.restore = false;
    if (typeof document !== "undefined") {
      const el = document.activeElement instanceof HTMLElement ? document.activeElement : null;
      focusCaptureRef.current.trigger = el && !el.closest(".session-tools-screen") ? el : document.querySelector<HTMLElement>("#open-session-tools");
    }
  }
  focusCaptureRef.current.wasOpen = isMobileScreenOpen;

  const rootRouteKind = resolveMobileReaderRootRouteKind(mobileStack, activeTab);
  const scopeThreadId = activeScopeKey?.startsWith("thread:") ? activeScopeKey.slice(7) : "";
  const routePayload = useMemo<MobileReaderRouteItemPayload | null>(
    () =>
      activeTab
        ? {
            kind: activeTab.kind,
            tabId: activeTab.id,
            taskId: activeTab.taskId,
            threadId: activeTab.threadId,
            path: activeTab.path,
            title: activeTab.title,
          }
        : null,
    [activeTab],
  );

  const onStackBack = useCallback(
    (opts?: { readonly targetDepth?: number; readonly restoreFocus?: boolean }) => {
      if (!activeScopeKey) return;
      const targetTab = resolveMobileReaderBackTargetTab(mobileStack, opts?.targetDepth);
      if (targetTab) {
        store.getState().selectTab(targetTab.id, activeScopeKey);
        return;
      }
      focusCaptureRef.current.restore = Boolean(opts?.restoreFocus);
      store.getState().setPanelOpen(false, activeScopeKey);
    },
    [activeScopeKey, mobileStack, store],
  );

  const onStackForward = useCallback(
    (item: MobileReaderRouteItemPayload) => {
      if (!activeScopeKey) return;
      const hit = item.tabId ? sessionTabs.find(t => t.id === item.tabId) : null;
      if (hit) {
        store.getState().selectTab(hit.id, activeScopeKey);
        return;
      }
      if (item.kind === "task" && item.taskId) {
        store.getState().openTab({ kind: "task", taskId: item.taskId, title: item.title || "任务详情" }, activeScopeKey);
      } else if (item.kind === "subagent" && item.threadId) {
        store.getState().openTab({ kind: "subagent", threadId: item.threadId, title: item.title || "子智能体" }, activeScopeKey);
      } else if ((item.kind === "file" || item.kind === "html-preview") && item.path) {
        openFileInScope(activeScopeKey, item.path);
      }
    },
    [activeScopeKey, openFileInScope, sessionTabs, store],
  );

  const { backPending: mobileBackPending, requestBack: requestMobileBack } = useMobileReaderHistoryBack({
    enabled: effectiveIsMobile && isMobileScreenOpen,
    depth: isMobileScreenOpen ? Math.max(1, mobileStack.length) : 0,
    routeKind: rootRouteKind,
    parentThreadId: scopeThreadId,
    routeItem: routePayload,
    isSuspended: Boolean(mobileParentListTab),
    canResume: effectiveIsMobile,
    onBack: onStackBack,
    onForwardToItem: onStackForward,
  });

  return {
    mobileStack,
    mobileParentListTab,
    mobileBackPending,
    requestMobileBack,
    mobileRestoreFocusTarget: focusCaptureRef.current.restore ? focusCaptureRef.current.trigger : null,
  };
}
