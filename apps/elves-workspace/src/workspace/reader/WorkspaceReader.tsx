import { type ContextMenuPoint, StateBlock, StateStage, cn, pulseEnteringAttribute } from "@elves/ui";
import type { ClipboardHtml } from "@elves/ui/lib/clipboard";
import { type KeyboardEvent, type MouseEvent, type ReactNode, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { prefersReducedMotion } from "../../../../../packages/elves-ui/src/lib/motion";
import type { DiffSelectionQuotePayload } from "../../engines/diff";
import type { PanelPushController } from "../../engines/panel";
import { handleOverlayEscape } from "../../protocol/core/overlay-coordinator";
import type { FloatingSelectionQuotePayload } from "../conversation/QuoteSelectionToolbar";
import { closeActiveMediaPreviews } from "../media";
import {
  DEFAULT_DISPOSE_ON_PAGE_HIDE,
  getActiveMobileOverlayCoordinator,
  handleWorkspaceReaderPageHide,
  loadWorkspaceDirectoryChildren,
} from "../runtime/readerController";
import { canSessionSlotOpenFile } from "../runtime/sidePresenceManager";
import { WorkspaceErrorBoundary } from "../WorkspaceErrorBoundary";
import { focusWorkspaceReaderToggle, formatReaderSeparatorValueText, handleDesktopReaderEscape } from "./readerInteractionModels";
import { MobileReaderOverlay } from "./MobileReaderOverlay";
import type { ReaderCodeQuotePayload } from "./ReaderContentViews";
import { type LauncherActionId, LauncherTabView, type ReaderSessionSlotContext } from "./ReaderExtensionViews";
import { useOpenInAppsPrefetch } from "./ReaderFileContextMenu";
import { KeepAliveSessionTabLayer, WorkspaceReaderFileMenu, renderWorkspaceReaderMobileHtmlPreview } from "./WorkspaceReaderFileMenu";
import { ReaderTabBar } from "./ReaderTabBar";
import { HtmlPreviewKeepAliveLayer, KeepAliveContentTabSlot, ReaderTabContentDispatcher } from "./ReaderTabContentDispatcher";
import {
  type ChangesLruCache,
  type HtmlPreviewLeaseRevokeHandler,
  type OpenInAppTarget,
  READER_DEFAULT_WIDTH,
  READER_MAX_WIDTH,
  READER_MIN_WIDTH,
  type ReaderBackgroundTaskItem,
  type ReaderChangeEntry,
  type ReaderFileContextTarget,
  type ReaderLauncherCapabilities,
  type ReaderSideSessionData,
  type ReaderStoreHook,
  type ReaderSubagentItem,
  type ReaderTab,
  type SideSessionMenuSnapshot,
  collectAllHtmlPreviewTabs,
  collectKeptAliveHtmlPreviewTabs,
  guardTaskDetailStopDispatch,
  isHtmlFilePath,
  isHtmlPreviewTab,
  partitionKeepAliveTabs,
  resolveEffectiveReaderWidth,
  shouldOpenHtmlAsPreview,
  useReaderStore,
} from "./readerStore";
import { markTabManualViewModePreference } from "./readerStoreHelpers";
import { bindTabSearchPruningToReaderStore, useTabSearchStore } from "./tabSearchStore";
import { type ReaderTabLoaders, useEffectiveMobile, useReaderPanelPush, useScopedTabLoader, useWorkspaceMobileReaderStackBridge } from "./useReaderHooks";

export { DEFAULT_DISPOSE_ON_PAGE_HIDE, handleWorkspaceReaderPageHide };

/** 标签页切换视图淡入的兜底超时（6072e9be6 reader-tabs.js:151：140ms 动画 + 40ms）。 */
const READER_VIEW_ENTER_FALLBACK_MS = 180;
/** 滑到位后分帧挂载的内容规模门槛：超大文本/差异按 16 KiB、文件/变更列表按 60 项切分首帧外壳与次帧全量内容，避免填内容时主线程长停顿。 */
const STAGED_MOUNT_TEXT_THRESHOLD = 16 * 1024;
const STAGED_MOUNT_LIST_THRESHOLD = 60;
const STAGED_MOUNT_INITIAL_LIST_COUNT = 40;

function resolveSlideLoadingTitle(tab: ReaderTab | null): string {
  if (!tab) return "正在加载…";
  if (tab.kind === "file") return "正在读取文件内容…";
  if (tab.kind === "diff") return "正在加载文件差异…";
  if (tab.kind === "files") return "正在加载文件列表…";
  if (tab.kind === "changes") return "正在加载变更列表…";
  if (tab.kind === "side") return "正在加载侧边会话…";
  if (tab.kind === "subagent") return "正在读取子智能体…";
  if (tab.kind === "subagents") return "正在加载子智能体…";
  if (tab.kind === "records" || tab.kind === "task") return "正在加载后台任务…";
  return "正在加载…";
}

function needsStagedContentMount(tab: ReaderTab): boolean {
  if (tab.kind === "file") return (tab.fileData?.text?.length ?? 0) >= STAGED_MOUNT_TEXT_THRESHOLD;
  if (tab.kind === "diff") return (tab.diffData?.diffText?.length ?? 0) >= STAGED_MOUNT_TEXT_THRESHOLD;
  if (tab.kind === "files") return (tab.filesData?.length ?? 0) >= STAGED_MOUNT_LIST_THRESHOLD;
  if (tab.kind === "changes") return (tab.changesData?.length ?? 0) >= STAGED_MOUNT_LIST_THRESHOLD;
  return false;
}

function buildStagedMountTab(tab: ReaderTab): ReaderTab {
  if (tab.kind === "file") return { ...tab, fileData: null, loadState: "loading" };
  if (tab.kind === "diff") return { ...tab, diffData: null, loadState: "loading" };
  if (tab.kind === "files" && tab.filesData && tab.filesData.length > STAGED_MOUNT_INITIAL_LIST_COUNT) {
    return { ...tab, filesData: tab.filesData.slice(0, STAGED_MOUNT_INITIAL_LIST_COUNT) };
  }
  if (tab.kind === "changes" && tab.changesData && tab.changesData.length > STAGED_MOUNT_INITIAL_LIST_COUNT) {
    return { ...tab, changesData: tab.changesData.slice(0, STAGED_MOUNT_INITIAL_LIST_COUNT) };
  }
  return tab;
}

function readerEntryIdentityKey<T extends { readonly scopeKey: string; readonly tab: ReaderTab }>(entry: T): string {
  return `${entry.scopeKey}::${entry.tab.id}`;
}

/**
 * 用户要求（阶段 1 返工 F9）：关闭当前会话最后一个标签滑出期间，按关闭前的全量顺序将保留的快照条目放回原位，
 * 禁止追加到数组末尾，避免 React 移动兄弟 DOM 节点导致右侧正文滚动位置在滑出期间从 3600 跳到 0。
 */
export function mergeClosingSnapshotEntries<T extends { readonly scopeKey: string; readonly tab: ReaderTab }>(
  current: readonly T[],
  snapshotEntries: readonly T[] | undefined,
  active: boolean,
  previousOrderKeys?: readonly string[],
): readonly T[] {
  if (!active || !snapshotEntries || snapshotEntries.length === 0) return current;
  const currentIndexByKey = new Map<string, number>();
  for (let i = 0; i < current.length; i += 1) {
    currentIndexByKey.set(readerEntryIdentityKey(current[i]!), i);
  }
  const retainedByKey = new Map<string, T>();
  for (const entry of snapshotEntries) {
    const key = readerEntryIdentityKey(entry);
    if (!currentIndexByKey.has(key)) retainedByKey.set(key, entry);
  }
  if (retainedByKey.size === 0) return current;
  if (!previousOrderKeys || previousOrderKeys.length === 0) {
    return [...current, ...retainedByKey.values()];
  }

  const merged: T[] = [];
  const emittedCurrent = new Set<string>();
  const emittedRetained = new Set<string>();
  let currentCursor = 0;
  const emitCurrentUntil = (endIndex: number) => {
    while (currentCursor <= endIndex && currentCursor < current.length) {
      const cur = current[currentCursor]!;
      const curKey = readerEntryIdentityKey(cur);
      if (!emittedCurrent.has(curKey)) {
        merged.push(cur);
        emittedCurrent.add(curKey);
      }
      currentCursor += 1;
    }
  };

  for (const key of previousOrderKeys) {
    const retained = retainedByKey.get(key);
    if (retained) {
      merged.push(retained);
      emittedRetained.add(key);
      continue;
    }
    const targetIdx = currentIndexByKey.get(key);
    if (targetIdx === undefined || emittedCurrent.has(key)) continue;
    emitCurrentUntil(targetIdx);
  }
  emitCurrentUntil(current.length - 1);
  for (const [key, retained] of retainedByKey) {
    if (!emittedRetained.has(key)) merged.push(retained);
  }
  return merged;
}

function pruneMountedKeySet(mounted: Set<string>, liveKeys: ReadonlySet<string>): void {
  for (const key of mounted) {
    if (!liveKeys.has(key)) mounted.delete(key);
  }
}

interface ClosingLastTabSnapshot {
  readonly scopeKey: string;
  readonly authEpoch: number;
  readonly tabs: ReadonlyArray<ReaderTab>;
  readonly activeTabId: string | null;
  readonly activeTab: ReaderTab | null;
  readonly contentTabs: ReadonlyArray<{ readonly scopeKey: string; readonly tab: ReaderTab }>;
  readonly contentOrderKeys: ReadonlyArray<string>;
  readonly sessionTabs: ReadonlyArray<{ readonly scopeKey: string; readonly tab: ReaderTab }>;
  readonly sessionOrderKeys: ReadonlyArray<string>;
  readonly htmlTabs: ReadonlyArray<{ readonly scopeKey: string; readonly tab: ReaderTab }>;
  readonly htmlOrderKeys: ReadonlyArray<string>;
}

export interface WorkspaceReaderProps extends ReaderTabLoaders {
  store?: ReaderStoreHook;
  sessionScopeKey?: string | null;
  authEpoch?: number;
  panelPushController?: PanelPushController;
  changesCache?: ChangesLruCache;
  isMobile?: boolean;
  isDesktopClient?: boolean;
  isAndroidContainer?: boolean;
  allowHtmlPreview?: boolean;
  disposeOnPageHide?: boolean;
  maxAvailableWidth?: number;
  /** 桌面推栏入场期间显隐开关仍由主会话页头托管时可传 true，预留右侧 59px 占位防按钮跳动（T-08） */
  toggleDetached?: boolean;
  /** OPT-025：由外层桌面三列 Grid 的 --workspace-reader-track 真实轨道驱动推栏时传 true，面板全程保持在文档流中 */
  desktopGridManaged?: boolean;
  /** 拖拽调宽开始/结束状态同步回调（供外层桌面网格切换 0ms 跟手响应） */
  onResizingChange?: (resizing: boolean) => void;
  onRevokeHtmlPreviewLease?: HtmlPreviewLeaseRevokeHandler;
  onQuoteDiffSelection?: (quote: DiffSelectionQuotePayload | null) => void;
  onQuoteFileCode?: (quote: ReaderCodeQuotePayload) => void;
  onQuoteFileTarget?: (target: ReaderFileContextTarget) => void;
  /** 按 6072e9be6 恢复（LP-0191）：手机全屏文件/变更页留页连续收集 dock 透传参数 */
  collectedQuoteCount?: number;
  onQuoteSelection?: (payload: FloatingSelectionQuotePayload) => void;
  onReturnToConversation?: () => void;
  onOpenExternalHtml?: (
    path: string,
    previewUrl?: string,
    source?: { readonly sourceThreadId?: string | null; readonly sourceProjectId?: string | null },
  ) => void;
  onOpenBrowser?: (target: ReaderFileContextTarget) => void;
  onOpenInDefaultApp?: (path: string) => void;
  onDownloadFile?: (path: string) => void;
  openInApps?: ReadonlyArray<OpenInAppTarget>;
  onLoadOpenInApps?: (target: ReaderFileContextTarget, signal: AbortSignal, opts?: { readonly force?: boolean }) => Promise<ReadonlyArray<OpenInAppTarget>>;
  onPeekOpenInApps?: (target: ReaderFileContextTarget) => ReadonlyArray<OpenInAppTarget> | null;
  onOpenInApp?: (target: ReaderFileContextTarget, app: OpenInAppTarget) => void;
  onOpenIndependentWindow?: (target: ReaderFileContextTarget) => void;
  onRevealInFolder?: (target: ReaderFileContextTarget) => void;
  resolveAbsolutePath?: (target: ReaderFileContextTarget) => string | null;
  showLauncherButton?: boolean;
  /** @deprecated T-01：关联会话菜单已统一归属主会话顶栏，保留兼容类型不再渲染于标签栏 */
  showSideSessionMenu?: boolean;
  sideMenuSnapshot?: SideSessionMenuSnapshot | null;
  sideMenuConnected?: boolean;
  sideMenuReadOnly?: boolean;
  launcherCapabilities?: ReaderLauncherCapabilities | null;
  onCreateSideThread?: () => void;
  onConfirmClearSideCreation?: (requestId: string) => void;
  onSideCreationTabClose?: (scopeKey: string, requestId: string, tabId: string) => void;
  onRenameSideThread?: (side: ReaderSideSessionData) => void;
  onPersistSideThread?: (side: ReaderSideSessionData) => void;
  onCloseSideThread?: (side: ReaderSideSessionData) => void;
  onSideThreadState?: (threadId: string, state: ReaderSideSessionData) => void;
  onStopBackgroundTask?: (task: ReaderBackgroundTaskItem) => void;
  renderSideSession?: (ctx: ReaderSessionSlotContext) => ReactNode;
  renderSubagent?: (ctx: ReaderSessionSlotContext) => ReactNode;
  onCopyText?: (value: string) => void;
  onCopyCode?: (code: string, language?: string) => void;
  onCopySelection?: (text: string, richHtml?: ClipboardHtml) => void;
  onWidthChange?: (widthPx: number) => void;
  onOpenChange?: (open: boolean) => void;
  onLockScrollAnchor?: (token: number) => void;
  onUnlockScrollAnchor?: (lastToken: number) => void;
  className?: string;
}

/**
 * Elves 右侧可调宽多标签工作区阅读面板（对齐 T-01~T-12 & D-Read）：
 * - 桌面态与移动端严格互斥挂载（杜绝移动端双份渲染）；
 * - 52px 标签工具栏（tablist + `+` + 唯一 32×32 显隐开关）、动态视口上限无 960px 截断、OPT-025 双阶段真宽平滑推栏；
 * - 手机端 48px 整页头栏、列表/详情双层保活栈及 history.pushState / popstate / elves-native-back 逐层回退。
 */
export function WorkspaceReader({
  store = useReaderStore,
  sessionScopeKey,
  authEpoch,
  panelPushController: externalController,
  changesCache,
  isMobile: isMobileProp,
  isDesktopClient = false,
  isAndroidContainer = false,
  // 按 6072e9be6 恢复（LP-0347）：旧位置 assets/harness/session-files.js:1191，默认关闭 HTML 隔离预览，仅服务端声明 workspaceHtmlPreview === true 时开启。
  allowHtmlPreview = false,
  disposeOnPageHide = DEFAULT_DISPOSE_ON_PAGE_HIDE,
  maxAvailableWidth,
  toggleDetached = false,
  desktopGridManaged = false,
  onResizingChange,
  onRevokeHtmlPreviewLease,
  onLoadFiles,
  onLoadChanges,
  onLoadFile,
  onLoadDiff,
  onLoadHtmlPreview,
  onLoadSubagents,
  onLoadTaskRecords,
  onLoadTaskDetail,
  onQuoteDiffSelection,
  onQuoteFileCode,
  onQuoteFileTarget,
  collectedQuoteCount = 0,
  onQuoteSelection,
  onReturnToConversation,
  onOpenExternalHtml,
  onOpenBrowser,
  onOpenInDefaultApp,
  onDownloadFile,
  openInApps,
  onLoadOpenInApps,
  onPeekOpenInApps,
  onOpenInApp,
  onOpenIndependentWindow,
  onRevealInFolder,
  resolveAbsolutePath,
  showLauncherButton = true,
  sideMenuConnected = true,
  sideMenuReadOnly = false,
  launcherCapabilities,
  onCreateSideThread,
  onConfirmClearSideCreation,
  onSideCreationTabClose,
  onPersistSideThread,
  onStopBackgroundTask,
  renderSideSession,
  renderSubagent,
  onCopyText,
  onCopyCode,
  onCopySelection,
  onWidthChange,
  onOpenChange,
  onLockScrollAnchor,
  onUnlockScrollAnchor,
  className,
}: WorkspaceReaderProps) {
  const effectiveIsMobile = useEffectiveMobile(isMobileProp, isAndroidContainer);
  const storeActiveScopeKey = store(state => state.activeScopeKey);
  const activeScopeKey = sessionScopeKey !== undefined ? sessionScopeKey : storeActiveScopeKey;
  const preferredWidth = store(state => state.preferredWidth);
  const sessions = store(state => state.sessions);

  const activeSession = activeScopeKey ? (sessions[activeScopeKey] ?? null) : null;
  const sessionTabs = activeSession?.tabs ?? [];
  const activeTabId = activeSession?.activeTabId ?? null;
  const activeTab = useMemo(() => sessionTabs.find(tab => tab.id === activeTabId) ?? null, [sessionTabs, activeTabId]);
  const sessionOpen = Boolean(activeSession?.open && (sessionTabs.length > 0 || !effectiveIsMobile));
  // 分离持久化偏好宽度与当前视口有效渲染宽度：窄屏自动钳位、宽屏自动恢复（T-07）
  const sessionWidth = resolveEffectiveReaderWidth(activeSession?.width ?? preferredWidth ?? READER_DEFAULT_WIDTH, maxAvailableWidth);
  const keptAliveHtmlTabs = useMemo(() => collectKeptAliveHtmlPreviewTabs(sessions, { activeScopeKey }), [sessions, activeScopeKey]);
  const allHtmlPreviewTabs = useMemo(() => collectAllHtmlPreviewTabs(sessions), [sessions]);
  const keptAliveHtmlKeys = useMemo(() => new Set(keptAliveHtmlTabs.map(({ scopeKey, tab }) => `${scopeKey}::${tab.id}`)), [keptAliveHtmlTabs]);
  // 按 6072e9be6 恢复（LP-0281）：收集跨会话侧边/子智能体及普通内容标签纳入桌面隐藏保活层，切换/折叠/切会话均保留原 DOM 与滚动位置。
  const { sessionTabs: keptAliveSessionTabs, contentTabs: keptAliveContentTabs } = useMemo(() => partitionKeepAliveTabs(sessions), [sessions]);

  const prevAuthEpochPropRef = useRef<number | undefined>(authEpoch);
  const [fileContextMenu, setFileContextMenu] = useState<{ open: boolean; point: ContextMenuPoint | null; target: ReaderFileContextTarget | null }>({
    open: false,
    point: null,
    target: null,
  });

  const openInPrefetch = useOpenInAppsPrefetch({
    enabled: isDesktopClient && !isAndroidContainer && Boolean(onLoadOpenInApps),
    onLoadOpenInApps,
    onPeekOpenInApps,
    authEpoch,
  });

  useEffect(() => bindTabSearchPruningToReaderStore(store), [store]);

  useEffect(() => {
    if (!onRevokeHtmlPreviewLease) return;
    store.getState().setRevokeHtmlPreviewLeaseHandler(onRevokeHtmlPreviewLease);
    return () => store.getState().setRevokeHtmlPreviewLeaseHandler(null);
  }, [onRevokeHtmlPreviewLease, store]);

  useLayoutEffect(() => {
    if (sessionScopeKey !== undefined && store.getState().activeScopeKey !== sessionScopeKey) {
      store.getState().setActiveSessionScope(sessionScopeKey);
    }
  }, [sessionScopeKey, store]);

  // 切会话、切标签或隐藏右侧面板时自动关闭右键菜单；切会话/切授权同步关停全局在途图片与视频灯箱（I-03 / V-06）
  useEffect(() => {
    setFileContextMenu(prev => (prev.open ? { open: false, point: null, target: null } : prev));
  }, [activeScopeKey, activeTabId, sessionOpen]);

  useEffect(() => {
    closeActiveMediaPreviews();
  }, [activeScopeKey]);

  useEffect(() => {
    if (authEpoch === undefined) return;
    if (prevAuthEpochPropRef.current === undefined) {
      prevAuthEpochPropRef.current = authEpoch;
      return;
    }
    if (prevAuthEpochPropRef.current !== authEpoch) {
      prevAuthEpochPropRef.current = authEpoch;
      closeActiveMediaPreviews();
      // 按 v0.1.3 基线还原（UIP-0003 / UIP-0237 / UIP-0299 / UIP-0305）：仅当外部传入的 authEpoch 尚未同步进 readerStore 时才重置，
      // 防止 store 自身推进 authEpoch（如 pagehide 的 disposeAllSessions 或 authController 重置）经 prop 回流引发 React #185 无限更新循环。
      if (store.getState().authEpoch !== authEpoch) {
        store.getState().resetForAuthChange(authEpoch);
      }
    }
  }, [authEpoch, store]);

  useEffect(() => {
    if (typeof window === "undefined") return;
    const onPageHide = () =>
      handleWorkspaceReaderPageHide({
        store,
        disposeOnPageHide,
        onRevokeHtmlPreviewLease,
        onCloseMediaPreviews: closeActiveMediaPreviews,
      });
    window.addEventListener("pagehide", onPageHide);
    return () => window.removeEventListener("pagehide", onPageHide);
  }, [disposeOnPageHide, onRevokeHtmlPreviewLease, store]);

  const {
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
  } = useReaderPanelPush({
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
  });

  const { loadTabData } = useScopedTabLoader({
    store,
    authEpoch,
    changesCache,
    onLoadFiles,
    onLoadChanges,
    onLoadFile,
    onLoadDiff,
    onLoadHtmlPreview,
    onLoadSubagents,
    onLoadTaskRecords,
    onLoadTaskDetail,
  });

  useEffect(() => {
    if (!activeScopeKey || !activeTab || !sessionOpen || activeTab.loadState !== "idle") return;
    void loadTabData(activeScopeKey, activeTab);
  }, [activeScopeKey, activeTab, sessionOpen, loadTabData]);

  const openFileInScope = useCallback(
    (
      scopeKey: string,
      path: string,
      line?: number | null,
      source?: { sourceThreadId?: string; sourceProjectId?: string; preferSource?: boolean; mobileParentTabId?: string | null },
    ) => {
      const { preferSource, ...tabSource } = source ?? {};
      const canPreviewHtml = allowHtmlPreview && Boolean(onLoadHtmlPreview);
      // 用户要求（2026-12-18 15:33 & 2026-12-20）：HTML 文件统一在同一个 file 标签内原地切换预览与源码，不再新开标签页；
      // 支持 HTML 隔离预览且未指定正整数行号/未手动要求源码时，以 defaultViewMode="preview" 打开（尊重已手动切换的源码偏好）。
      if (shouldOpenHtmlAsPreview(path, { allowHtmlPreview: canPreviewHtml, line, preferSource })) {
        store.getState().openTab({ kind: "file", path, line: null, defaultViewMode: "preview", ...tabSource }, scopeKey);
        return;
      }
      store.getState().openTab(
        {
          kind: "file",
          path,
          line: line ?? null,
          ...(preferSource ? { viewMode: "source", preferredSourceMode: true } : {}),
          ...(canPreviewHtml && isHtmlFilePath(path) ? { defaultViewMode: "preview" } : {}),
          ...tabSource,
        },
        scopeKey,
      );
    },
    [allowHtmlPreview, onLoadHtmlPreview, store],
  );

  // 用户要求（2026-12-20）：HTML 预览与源码必须在同一个文件标签内原地切换显示，不得新开第二个标签页；
  // 从 HTML 预览切到「源码」时同步清空 htmlPreviewData 触发撤销后端隔离预览租约，若无缓存源码则重置为 idle 触发加载。
  const switchHtmlTabToSource = useCallback(
    (scopeKey: string, tab: ReaderTab) => {
      markTabManualViewModePreference(tab.id, "source");
      store.getState().updateTab(
        tab.id,
        {
          viewMode: "source",
          preferredSourceMode: true,
          computedViewMode: "source",
          htmlPreviewData: null,
          loadState: tab.fileData ? "ready" : "idle",
          errorMessage: null,
        },
        scopeKey,
      );
    },
    [store],
  );

  const storeAuthEpoch = store(state => state.authEpoch);

  const notifyRemovedSideCreations = useCallback(
    (scopeKey: string, tabsBefore: ReadonlyArray<ReaderTab>, tabsAfter: ReadonlyArray<ReaderTab>) => {
      if (!onSideCreationTabClose) return;
      const remainingIds = new Set(tabsAfter.map(t => t.id));
      for (const tab of tabsBefore) {
        if (tab.kind === "side-creation" && tab.requestId && !remainingIds.has(tab.id)) {
          onSideCreationTabClose(scopeKey, tab.requestId, tab.id);
        }
      }
    },
    [onSideCreationTabClose],
  );

  const runTabBarClose = useCallback(
    (scopeKey: string, action: () => void) => {
      if (store.getState().activeScopeKey !== scopeKey) return;
      const before = store.getState().sessions[scopeKey]?.tabs ?? [];
      action();
      const after = store.getState().sessions[scopeKey]?.tabs ?? [];
      notifyRemovedSideCreations(scopeKey, before, after);
    },
    [notifyRemovedSideCreations, store],
  );

  // 按 6072e9be6 恢复（LP-0029）：旧位置 assets/harness/session-tools.js & scripts/workspace-tabs.test.mjs:3390
  // 侧边/子智能体正文打开文件回调必须校验激活标签、活动主会话作用域及授权代际，拒绝非激活/后台/过期授权请求。
  const openFileFromSessionSlot = useCallback(
    (
      ownerScopeKey: string,
      tab: ReaderTab,
      capturedAuthEpoch: number,
      renderedActive: boolean,
      filePath: string,
      line?: number | null,
      sourceProjectId?: string,
    ) => {
      const latest = store.getState();
      const externalAuthPending = authEpoch !== undefined && prevAuthEpochPropRef.current !== undefined && prevAuthEpochPropRef.current !== authEpoch;
      if (externalAuthPending) return;
      const directAllowed = canSessionSlotOpenFile(latest, {
        ownerScopeKey,
        tabId: tab.id,
        expectedAuthEpoch: capturedAuthEpoch,
      });
      const ownerSession = latest.sessions[ownerScopeKey];
      const activeTabNow = ownerSession?.tabs.find(t => t.id === ownerSession.activeTabId);
      const sameTickSiblingFromSameSide =
        renderedActive &&
        latest.authEpoch === capturedAuthEpoch &&
        latest.activeScopeKey === ownerScopeKey &&
        Boolean(ownerSession?.open) &&
        Boolean(tab.threadId && activeTabNow && activeTabNow.sourceThreadId === tab.threadId);
      if (!directAllowed && !sameTickSiblingFromSameSide) {
        return;
      }
      openFileInScope(ownerScopeKey, filePath, line, {
        ...(sourceProjectId ? { sourceProjectId } : { sourceThreadId: tab.threadId }),
        mobileParentTabId: tab.id,
      });
    },
    [authEpoch, openFileInScope, store],
  );

  const openHtmlPreviewInScope = useCallback(
    (scopeKey: string, path: string, source?: { sourceThreadId?: string; sourceProjectId?: string; mobileParentTabId?: string | null }) => {
      // 用户要求（2026-12-20）：在同一个 file 标签内原地切回 HTML 预览模式，复用既有标签而非新建第二个标签页。
      if (allowHtmlPreview) {
        store
          .getState()
          .openTab({ kind: "file", path, line: null, viewMode: "preview", preferredSourceMode: false, defaultViewMode: "preview", ...source }, scopeKey);
        return;
      }
      store.getState().openTab({ kind: "file", path, ...source }, scopeKey);
    },
    [allowHtmlPreview, store],
  );

  const openDiffInScope = useCallback(
    (scopeKey: string, entry: ReaderChangeEntry, source?: { sourceThreadId?: string; sourceProjectId?: string; mobileParentTabId?: string | null }) => {
      store.getState().openTab({ kind: "diff", path: entry.path, repository: entry.repository, section: entry.section, ...source }, scopeKey);
    },
    [store],
  );

  const openSubagentInScope = useCallback(
    (scopeKey: string, agent: ReaderSubagentItem, mobileParentTabId?: string | null) => {
      // 用户要求 PC 右侧标签页与手机独立整页均可从子智能体列表进入只读子智能体详情，并记录来源标签 ID 供手机端准确返回。
      store.getState().openTab(
        {
          kind: "subagent",
          threadId: agent.id,
          title: agent.name || agent.title || "子智能体",
          ...(mobileParentTabId !== undefined ? { mobileParentTabId } : {}),
          subagentData: {
            threadId: agent.id,
            name: agent.name || agent.title,
            status: agent.status,
            outcome: agent.outcome,
            elapsedMs: agent.elapsedMs,
            startedAtMs: agent.startedAtMs,
            updatedAtMs: agent.updatedAtMs,
            completedAtMs: agent.completedAtMs,
            ephemeral: agent.ephemeral,
            colorToken: agent.colorToken,
          },
        },
        scopeKey,
      );
    },
    [store],
  );

  const openTaskInScope = useCallback(
    (scopeKey: string, task: ReaderBackgroundTaskItem, mobileParentTabId?: string | null) => {
      store
        .getState()
        .openTab(
          { kind: "task", taskId: task.id, title: "任务详情", taskDetailData: task, ...(mobileParentTabId !== undefined ? { mobileParentTabId } : {}) },
          scopeKey,
        );
    },
    [store],
  );

  const handleLauncherAction = useCallback(
    (scopeKey: string, launcherTabId: string | null, action: LauncherActionId) => {
      if (action === "side") {
        onCreateSideThread?.();
        if (launcherTabId) store.getState().closeTab(launcherTabId, scopeKey);
        return;
      }
      if (action === "files" || action === "changes" || action === "subagents" || action === "records") {
        store.getState().openTab({ kind: action, ...(launcherTabId ? { replaceTabId: launcherTabId } : {}) }, scopeKey);
      }
    },
    [onCreateSideThread, store],
  );

  const handleItemContextMenu = useCallback(
    (event: MouseEvent<HTMLElement>, target: ReaderFileContextTarget) => {
      event.preventDefault();
      event.stopPropagation();
      openInPrefetch.loadNow(target);
      const isKeyboard = event.clientX === 0 && event.clientY === 0;
      const rect = event.currentTarget.getBoundingClientRect();
      setFileContextMenu({
        open: true,
        target,
        point: isKeyboard ? { x: Math.round(rect.left + 12), y: Math.round(rect.bottom + 4) } : { x: event.clientX, y: event.clientY },
      });
    },
    [openInPrefetch],
  );

  const toggleDirInScope = useCallback(
    (scopeKey: string, tab: ReaderTab, dirPath: string) => {
      const exists = tab.expandedDirs.includes(dirPath);
      const nextExpanded = exists ? tab.expandedDirs.filter(item => item !== dirPath) : [...tab.expandedDirs, dirPath];
      store.getState().updateTab(tab.id, { expandedDirs: nextExpanded }, scopeKey);
      // 按 6072e9be6 恢复（LP-0767）：旧位置 assets/harness/session-files.js:1742-1747，展开未加载子目录时按需请求子项。
      if (!exists) void loadWorkspaceDirectoryChildren(tab, dirPath);
    },
    [store],
  );

  // 按 6072e9be6 恢复（LP-0285）：旧位置 scripts/workspace-tabs.test.mjs:10053，
  // 移动端 165ms 退场期内经 popstate 重进主会话路由并清零旧跨项目 mobileOverride 后，立即恢复主会话面板打开态取消退场。
  useEffect(() => {
    if (!effectiveIsMobile) return;
    return getActiveMobileOverlayCoordinator()?.subscribeReenterCleared(() => {
      const currentScope = store.getState().activeScopeKey;
      if (currentScope) store.getState().setPanelOpen(true, currentScope);
    });
  }, [effectiveIsMobile, store]);

  const isMobileScreenOpen = Boolean(
    effectiveIsMobile && activeScopeKey && sessionOpen && activeTab && activeTab.kind !== "side" && activeTab.kind !== "side-creation",
  );

  // 按 6072e9be6 恢复（LP-0330 / LP-0795 / LP-0800）：支持 H1→H2→H3 多层整页栈逐级/跨层回退与前进，主动返回归还焦点，被动销毁/切会话/窄转宽不抢焦。
  const { mobileParentListTab, mobileBackPending, requestMobileBack, mobileRestoreFocusTarget } = useWorkspaceMobileReaderStackBridge({
    store,
    effectiveIsMobile,
    isMobileScreenOpen,
    activeScopeKey,
    activeTab,
    sessionTabs,
    openFileInScope,
  });

  // 按 6072e9be6 恢复（LP-0789）：旧位置 assets/harness/session-tools/reader-tabs.js:722-749,125-132，
  // 完整仲裁 dialog/popup/overlay-coordinator/日期与用量浮层/会话标签，普通标签收起后将焦点归还右上角显隐开关。
  const handleDesktopAsideKeyDown = (event: KeyboardEvent<HTMLElement>) => {
    handleDesktopReaderEscape(event, {
      activeScopeKey,
      sessionOpen,
      activeTabKind: activeTab?.kind ?? null,
      preferredOwnerPaneId: activeTab?.threadId ?? null,
      fileContextMenuOpen: fileContextMenu.open,
      activeTabSearchOpen: Boolean(activeScopeKey && activeTab && useTabSearchStore.getState().getEntry(activeScopeKey, activeTab.id).open),
      doc: typeof document !== "undefined" ? document : null,
      closeFileContextMenu: () => setFileContextMenu({ open: false, point: null, target: null }),
      closeActiveTabSearch: () => {
        if (activeScopeKey && activeTab) useTabSearchStore.getState().closeSearch(activeScopeKey, activeTab.id);
      },
      handleOverlayEscape: (ev, opts) => Boolean(handleOverlayEscape(ev, opts)),
      hidePanel: () => {
        if (activeScopeKey) store.getState().setPanelOpen(false, activeScopeKey);
      },
      focusToggle: () => {
        focusWorkspaceReaderToggle();
        if (typeof requestAnimationFrame === "function") {
          requestAnimationFrame(() => focusWorkspaceReaderToggle());
        }
      },
    });
  };

  const committedScopeRef = useRef<string | null>(activeScopeKey);
  useLayoutEffect(() => {
    committedScopeRef.current = activeScopeKey;
  }, [activeScopeKey]);
  const isScopeSwitching = committedScopeRef.current !== activeScopeKey;
  const effectiveMaxWidth = maxAvailableWidth ? Math.max(READER_MIN_WIDTH, Math.floor(maxAvailableWidth)) : Math.max(READER_MAX_WIDTH, sessionWidth);
  // 同会话收起首帧在 useLayoutEffect 写入过渡前 panelSnapshot.open 仍为 true，保持可见避免 1 帧归零跳变；切会话首帧直接按目标会话显隐瞬收
  const isDesktopVisible = !effectiveIsMobile && (isScopeSwitching ? sessionOpen : sessionOpen || panelSnapshot.open || panelSnapshot.isTransitioning);
  const lockedInnerWidth = panelSnapshot.lockedInnerWidthPx ?? sessionWidth;

  // 用户要求（阶段 1-8）：PC 展开推栏期间只显示标签栏和现有加载占位，数据请求照常在点击时发出，滑到位后再挂载正文，
  // 内容多时分两帧挂载（首帧挂外壳/首批，次帧挂全量）；关闭最后一个标签时保留原画面滑完再卸载；减少动态效果或独立无网格挂载（无滑入动画）时直接挂载。
  const reducedMotion = prefersReducedMotion();
  const isDesktopOpeningSlide =
    desktopGridManaged && !effectiveIsMobile && !reducedMotion && !isScopeSwitching && sessionOpen && panelSnapshot.phase !== "idle-open";

  const mountedContentKeysRef = useRef<Set<string>>(new Set());
  const mountedSessionKeysRef = useRef<Set<string>>(new Set());
  const mountedHtmlKeysRef = useRef<Set<string>>(new Set());
  const lastTrackedAuthEpochRef = useRef<number>(storeAuthEpoch);
  const closingSnapshotRef = useRef<ClosingLastTabSnapshot | null>(null);
  const [stagedMountedKeys, setStagedMountedKeys] = useState<ReadonlySet<string>>(() => new Set());

  if (lastTrackedAuthEpochRef.current !== storeAuthEpoch) {
    lastTrackedAuthEpochRef.current = storeAuthEpoch;
    mountedContentKeysRef.current.clear();
    mountedSessionKeysRef.current.clear();
    mountedHtmlKeysRef.current.clear();
    closingSnapshotRef.current = null;
  }

  if (effectiveIsMobile || isScopeSwitching || !isDesktopVisible) {
    closingSnapshotRef.current = null;
  } else if (sessionOpen && activeScopeKey && sessionTabs.length > 0) {
    closingSnapshotRef.current = {
      scopeKey: activeScopeKey,
      authEpoch: storeAuthEpoch,
      tabs: sessionTabs,
      activeTabId,
      activeTab,
      contentTabs: keptAliveContentTabs.filter(entry => entry.scopeKey === activeScopeKey),
      contentOrderKeys: keptAliveContentTabs.map(readerEntryIdentityKey),
      sessionTabs: keptAliveSessionTabs.filter(entry => entry.scopeKey === activeScopeKey),
      sessionOrderKeys: keptAliveSessionTabs.map(readerEntryIdentityKey),
      htmlTabs: allHtmlPreviewTabs.filter(entry => entry.scopeKey === activeScopeKey),
      htmlOrderKeys: allHtmlPreviewTabs.map(readerEntryIdentityKey),
    };
  }

  const closingSnapshot = closingSnapshotRef.current;
  const isClosingLastTab = Boolean(
    !effectiveIsMobile &&
      !reducedMotion &&
      !isScopeSwitching &&
      !sessionOpen &&
      isDesktopVisible &&
      sessionTabs.length === 0 &&
      activeScopeKey &&
      closingSnapshot &&
      closingSnapshot.scopeKey === activeScopeKey &&
      closingSnapshot.authEpoch === storeAuthEpoch &&
      closingSnapshot.tabs.length > 0,
  );

  const renderedTabBarTabs = isClosingLastTab && closingSnapshot ? closingSnapshot.tabs : sessionTabs;
  const renderedActiveTabId = isClosingLastTab && closingSnapshot ? closingSnapshot.activeTabId : activeTabId;
  const renderedActiveTab = isClosingLastTab && closingSnapshot ? closingSnapshot.activeTab : activeTab;

  const renderedContentTabs = useMemo(
    () => mergeClosingSnapshotEntries(keptAliveContentTabs, closingSnapshot?.contentTabs, isClosingLastTab, closingSnapshot?.contentOrderKeys),
    [closingSnapshot, isClosingLastTab, keptAliveContentTabs],
  );
  const renderedSessionTabs = useMemo(
    () => mergeClosingSnapshotEntries(keptAliveSessionTabs, closingSnapshot?.sessionTabs, isClosingLastTab, closingSnapshot?.sessionOrderKeys),
    [closingSnapshot, isClosingLastTab, keptAliveSessionTabs],
  );
  const renderedHtmlPreviewTabs = useMemo(
    () => mergeClosingSnapshotEntries(allHtmlPreviewTabs, closingSnapshot?.htmlTabs, isClosingLastTab, closingSnapshot?.htmlOrderKeys),
    [allHtmlPreviewTabs, closingSnapshot, isClosingLastTab],
  );

  // 清理已彻底卸载（含滑出完毕后）的标签记录，防止键集合累积
  const liveContentKeySet = useMemo(() => new Set(renderedContentTabs.map(entry => `${entry.scopeKey}::${entry.tab.id}`)), [renderedContentTabs]);
  pruneMountedKeySet(mountedContentKeysRef.current, liveContentKeySet);
  const liveSessionKeySet = useMemo(() => new Set(renderedSessionTabs.map(entry => `${entry.scopeKey}::${entry.tab.id}`)), [renderedSessionTabs]);
  pruneMountedKeySet(mountedSessionKeysRef.current, liveSessionKeySet);
  const liveHtmlKeySet = useMemo(() => new Set(renderedHtmlPreviewTabs.map(entry => `${entry.scopeKey}::${entry.tab.id}`)), [renderedHtmlPreviewTabs]);
  pruneMountedKeySet(mountedHtmlKeysRef.current, liveHtmlKeySet);

  const pendingStageKeys: string[] = [];
  let showSlideLoadingPlaceholder = false;
  const desktopContentEntries: Array<{ readonly scopeKey: string; readonly tab: ReaderTab; readonly entryKey: string }> = [];
  for (const entry of renderedContentTabs) {
    const entryKey = `${entry.scopeKey}::${entry.tab.id}`;
    const alreadyMounted = mountedContentKeysRef.current.has(entryKey);
    const isCurrentTab = entry.scopeKey === activeScopeKey && entry.tab.id === renderedActiveTabId;
    if (!alreadyMounted && isDesktopOpeningSlide) {
      if (isCurrentTab) showSlideLoadingPlaceholder = true;
      continue;
    }
    const shouldStage =
      !alreadyMounted &&
      !reducedMotion &&
      typeof requestAnimationFrame === "function" &&
      !stagedMountedKeys.has(entryKey) &&
      needsStagedContentMount(entry.tab);
    if (shouldStage) {
      pendingStageKeys.push(entryKey);
      desktopContentEntries.push({ scopeKey: entry.scopeKey, tab: buildStagedMountTab(entry.tab), entryKey });
    } else {
      mountedContentKeysRef.current.add(entryKey);
      desktopContentEntries.push({ scopeKey: entry.scopeKey, tab: entry.tab, entryKey });
    }
  }

  const desktopSessionEntries: Array<{ readonly scopeKey: string; readonly tab: ReaderTab; readonly deferContentMount?: boolean }> = [];
  for (const entry of renderedSessionTabs) {
    const entryKey = readerEntryIdentityKey(entry);
    const alreadyMounted = mountedSessionKeysRef.current.has(entryKey);
    const isCurrentTab = entry.scopeKey === activeScopeKey && entry.tab.id === renderedActiveTabId;
    if (!alreadyMounted && isDesktopOpeningSlide) {
      if (isCurrentTab) {
        showSlideLoadingPlaceholder = true;
        // 用户要求（阶段 1 返工 F10）：侧边会话与子智能体会话点击时即挂载轻量控制器发起读历史请求，
        // 滑动期间经 deferContentMount 延迟正文挂载，保持滑到位前新增元素 <= 60（E10），滑到位后首帧直出正文。
        if (entry.tab.kind === "side" || entry.tab.kind === "subagent") {
          desktopSessionEntries.push({ ...entry, deferContentMount: true });
        }
      }
      continue;
    }
    mountedSessionKeysRef.current.add(entryKey);
    desktopSessionEntries.push(entry);
  }

  const desktopHtmlEntries: Array<{ readonly scopeKey: string; readonly tab: ReaderTab }> = [];
  for (const entry of renderedHtmlPreviewTabs) {
    const entryKey = `${entry.scopeKey}::${entry.tab.id}`;
    const alreadyMounted = mountedHtmlKeysRef.current.has(entryKey);
    const isCurrentTab = entry.scopeKey === activeScopeKey && entry.tab.id === renderedActiveTabId;
    if (!alreadyMounted && isDesktopOpeningSlide) {
      if (isCurrentTab) showSlideLoadingPlaceholder = true;
      continue;
    }
    mountedHtmlKeysRef.current.add(entryKey);
    desktopHtmlEntries.push(entry);
  }

  const pendingStageSignature = pendingStageKeys.join("\u0000");
  useEffect(() => {
    if (!pendingStageSignature || typeof requestAnimationFrame !== "function") return;
    const keysToCommit = pendingStageSignature.split("\u0000");
    const rafId = requestAnimationFrame(() => {
      setStagedMountedKeys(prev => {
        let changed = false;
        const next = new Set(prev);
        for (const key of keysToCommit) {
          if (!next.has(key)) {
            next.add(key);
            changed = true;
          }
        }
        return changed ? next : prev;
      });
    });
    return () => cancelAnimationFrame(rafId);
  }, [pendingStageSignature]);

  useEffect(() => {
    setStagedMountedKeys(prev => {
      if (prev.size === 0) return prev;
      let changed = false;
      const next = new Set<string>();
      for (const key of prev) {
        if (liveContentKeySet.has(key)) next.add(key);
        else changed = true;
      }
      return changed ? next : prev;
    });
  }, [liveContentKeySet, storeAuthEpoch]);
  // OPT-025（2026-12-16）：桌面三列 Grid 模式下右侧阅读器全程留在第 3 列文档流中，
  // 由外层 @property --workspace-reader-track 驱动真实列宽过渡（220ms 弹入 / 165ms 弹出，拖拽 0ms 跟手），
  // 1px 左分隔线紧贴主会话原生垂直滚动条 0px，工具栏与内容区 1:1 保留 v0.1.3 淡入淡出与微缩放质感（样式见 workspace-app.css）。
  // 独立挂载（desktopGridManaged=false，如单测或独立预览）保留直接宽度样式作为无网格回退。
  const standaloneAsideStyle = desktopGridManaged
    ? undefined
    : {
        width: isDesktopVisible ? `${lockedInnerWidth}px` : "0px",
      };

  // 用户要求（workspace-tools-and-side-sessions.md 第 35 行）：PC 右侧标签面板附带 140ms 标签页切换淡入（workspace-reader-view-in，样式见 motion-reader.css）。
  // 仅“同一会话、面板上一帧已展开、从一个已有标签切到另一个标签”时播放；切换会话、首次打开面板、减少动态效果均不播（对齐 6072e9be6 reader-tabs.js:149-151）。
  const readerStageRef = useRef<HTMLDivElement | null>(null);
  const previousReaderViewRef = useRef<{ readonly scopeKey: string | null; readonly tabId: string | null; readonly open: boolean } | null>(null);
  useLayoutEffect(() => {
    const previous = previousReaderViewRef.current;
    previousReaderViewRef.current = { scopeKey: activeScopeKey, tabId: activeTabId, open: sessionOpen };
    if (!previous || previous.scopeKey !== activeScopeKey || !previous.open || !sessionOpen) return;
    if (!previous.tabId || !activeTabId || previous.tabId === activeTabId) return;
    pulseEnteringAttribute(readerStageRef.current, READER_VIEW_ENTER_FALLBACK_MS);
  }, [activeScopeKey, activeTabId, sessionOpen]);

  // 按 v0.1.3 基线还原（手机连带 UIP-0324，对齐 S-mobile-READER-003）：手机文件树整页顶栏不渲染刷新按钮，仅变更列表/详情等保留刷新入口。
  const resolveMobileTabRefresh = useCallback(
    (targetTab: ReaderTab): (() => void) | undefined => {
      if (!activeScopeKey) return undefined;
      const supported =
        (targetTab.kind === "changes" && Boolean(onLoadChanges)) ||
        (targetTab.kind === "file" && (isHtmlPreviewTab(targetTab) ? Boolean(onLoadHtmlPreview) : Boolean(onLoadFile))) ||
        (targetTab.kind === "diff" && Boolean(onLoadDiff)) ||
        (targetTab.kind === "html-preview" && Boolean(onLoadHtmlPreview)) ||
        (targetTab.kind === "subagents" && Boolean(onLoadSubagents)) ||
        (targetTab.kind === "records" && Boolean(onLoadTaskRecords)) ||
        (targetTab.kind === "task" && Boolean(onLoadTaskDetail));
      return supported ? () => void loadTabData(activeScopeKey, targetTab, { force: true }) : undefined;
    },
    [activeScopeKey, loadTabData, onLoadChanges, onLoadDiff, onLoadFile, onLoadHtmlPreview, onLoadSubagents, onLoadTaskDetail, onLoadTaskRecords],
  );

  const renderDispatchedView = (scopeKey: string, tab: ReaderTab, visible = true, hideDetailHeader = false) => (
    <ReaderTabContentDispatcher
      store={store}
      scopeKey={scopeKey}
      tab={tab}
      visible={visible}
      hideDetailHeader={hideDetailHeader}
      isDesktopClient={isDesktopClient}
      isAndroidContainer={isAndroidContainer}
      connected={sideMenuConnected}
      readOnly={sideMenuReadOnly}
      allowHtmlPreview={allowHtmlPreview}
      hasFilesLoader={Boolean(onLoadFiles)}
      hasChangesLoader={Boolean(onLoadChanges)}
      hasFileLoader={Boolean(onLoadFile)}
      hasDiffLoader={Boolean(onLoadDiff)}
      hasSubagentsLoader={Boolean(onLoadSubagents)}
      hasTaskRecordsLoader={Boolean(onLoadTaskRecords)}
      hasTaskDetailLoader={Boolean(onLoadTaskDetail)}
      launcherCapabilities={launcherCapabilities}
      onReloadTab={(sKey, targetTab, opts) => loadTabData(sKey, targetTab, opts)}
      onOpenFile={openFileInScope}
      onOpenHtmlPreview={openHtmlPreviewInScope}
      onOpenDiff={openDiffInScope}
      onOpenSubagent={openSubagentInScope}
      onOpenTask={openTaskInScope}
      onLauncherAction={handleLauncherAction}
      onToggleDir={toggleDirInScope}
      onItemContextMenu={handleItemContextMenu}
      onItemHoverPrefetch={openInPrefetch.scheduleHoverPrefetch}
      // 按 6072e9be6 恢复（LP-0263）：旧位置 assets/harness/session-files.js:110-136 & scripts/file-mentions.test.mjs:780，右键按下立即预热打开方式子菜单。
      onItemImmediatePrefetch={openInPrefetch.loadNow}
      onItemHoverCancel={openInPrefetch.cancelHoverPrefetch}
      onOpenInDefaultApp={onOpenInDefaultApp}
      onOpenExternalHtml={onOpenExternalHtml}
      onDownloadFile={onDownloadFile}
      onCopyText={onCopyText}
      onCopyCode={onCopyCode}
      onQuoteFileCode={onQuoteFileCode}
      onQuoteDiffSelection={onQuoteDiffSelection}
      // 按 6072e9be6 恢复（LP-0283）：旧位置 assets/harness/task-views.js:760-778，停止前校验授权与会话身份。
      onStopBackgroundTask={
        onStopBackgroundTask
          ? task => {
              const externalAuthPending = authEpoch !== undefined && prevAuthEpochPropRef.current !== undefined && prevAuthEpochPropRef.current !== authEpoch;
              if (
                !guardTaskDetailStopDispatch(store.getState(), {
                  ownerScopeKey: scopeKey,
                  tabId: tab.id,
                  expectedAuthEpoch: storeAuthEpoch,
                  externalAuthPending,
                })
              )
                return;
              onStopBackgroundTask(task);
            }
          : undefined
      }
      onConfirmClearSideCreation={onConfirmClearSideCreation}
      renderSideSession={renderSideSession}
      renderSubagent={renderSubagent}
    />
  );

  return (
    <>
      {/* 移动端严禁同时挂载桌面 <aside> 内部视图（D-Read ①），彻底消除双份 DOM 与重复请求 */}
      {/* 按 v0.1.3 基线还原（UIP-0044 / UIP-0310）：容器 aria-label 为「工作区标签面板」、flex-direction 为 column（分隔柄 absolute 脱流，内层锁宽容器仍完整保留 UIP-0036 推栏）。 */}
      {!effectiveIsMobile ? (
        <aside
          aria-label="工作区标签面板"
          data-workspace-reader="desktop"
          data-scope-key={activeScopeKey ?? ""}
          data-open={sessionOpen ? "true" : "false"}
          data-phase={panelSnapshot.phase}
          data-anchor-token={panelSnapshot.anchorToken ?? ""}
          hidden={!isDesktopVisible}
          onKeyDown={handleDesktopAsideKeyDown}
          onTransitionEnd={event => {
            if (!desktopGridManaged && event.target === event.currentTarget && (event.propertyName === "width" || event.propertyName === "transform")) {
              completePanelTransition();
            }
          }}
          style={standaloneAsideStyle}
          className={cn(
            // 不铺硬编码 bg-bg，保持透明透出自定义背景图；全程位于文档流内，1px 左边框紧贴主会话原生垂直滚动条 0px
            "workspace-reader relative flex h-full min-w-0 shrink-0 flex-col border-l border-line bg-transparent text-fg",
            (panelSnapshot.isTransitioning || !isDesktopVisible) && "overflow-hidden",
            !isDesktopVisible && "pointer-events-none border-l-0",
            className,
          )}
        >
          {/* 8px 热区 + 2px var(--skill) 居中伪线拖拽分隔柄（T-07） */}
          {/* 按 6072e9be6 恢复（LP-0785 / LP-0786）：旧位置 assets/harness/session-tools/reader-layout.js:123-126,158-159,576,598。 */}
          {/* 按 6072e9be6 恢复（LP-0772）：旧位置 assets/harness/session-tools.js:55，调宽分隔线 aria-label 为「调整右侧标签面板宽度」。 */}
          <div
            role="separator"
            tabIndex={isDesktopVisible ? 0 : -1}
            aria-label="调整右侧标签面板宽度"
            aria-orientation="vertical"
            aria-valuemin={READER_MIN_WIDTH}
            aria-valuemax={effectiveMaxWidth}
            aria-valuenow={sessionWidth}
            aria-valuetext={formatReaderSeparatorValueText(sessionWidth)}
            data-resizing={isResizing ? "true" : "false"}
            onPointerDown={handleResizePointerDown}
            onPointerMove={handleResizePointerMove}
            onPointerUp={handleResizePointerUp}
            onPointerCancel={handleResizePointerCancel}
            onLostPointerCapture={handleResizeLostPointerCapture}
            onDoubleClick={handleResizeDoubleClick}
            onKeyDown={handleResizeKeyDown}
            className="elves-focus-ring group absolute inset-y-0 -left-1 z-10 flex w-2 cursor-col-resize items-center justify-center touch-none select-none"
          >
            <span
              aria-hidden="true"
              className={cn(
                "h-full w-[2px] rounded-full transition-colors duration-150",
                isResizing ? "bg-[var(--skill)]" : "bg-transparent group-hover:bg-[var(--skill)] group-focus-visible:bg-[var(--skill)]",
              )}
            />
          </div>

          {/* 外层 aside 含 border-l 1px，内层锁定宽减 1px 以保证右侧 24px 内边距及右上角开关与主会话顶栏零像素偏移对齐。 */}
          <div
            data-role="workspace-reader-inner"
            style={{ width: `${Math.max(0, lockedInnerWidth - 1)}px`, minWidth: `${Math.max(0, lockedInnerWidth - 1)}px` }}
            className="flex h-full min-h-0 shrink-0 flex-col"
          >
            {activeScopeKey ? (
              <ReaderTabBar
                scopeKey={activeScopeKey}
                tabs={renderedTabBarTabs}
                activeTabId={renderedActiveTabId}
                tabBarScrollLeft={activeSession?.tabBarScrollLeft ?? 0}
                isDesktopClient={isDesktopClient}
                isAndroidContainer={isAndroidContainer}
                toggleDetached={toggleDetached}
                panelOpen={sessionOpen}
                onSelectTab={tabId => store.getState().selectTab(tabId, activeScopeKey)}
                onCloseTab={tabId => runTabBarClose(activeScopeKey, () => store.getState().closeTab(tabId, activeScopeKey))}
                onCloseOtherTabs={tabId => runTabBarClose(activeScopeKey, () => store.getState().closeOtherTabs(tabId, activeScopeKey))}
                onCloseTabsToLeft={tabId => runTabBarClose(activeScopeKey, () => store.getState().closeTabsToLeft(tabId, activeScopeKey))}
                onCloseTabsToRight={tabId => runTabBarClose(activeScopeKey, () => store.getState().closeTabsToRight(tabId, activeScopeKey))}
                onCloseAllTabs={() => runTabBarClose(activeScopeKey, () => store.getState().closeAllTabs(activeScopeKey))}
                onHidePanel={() => store.getState().setPanelOpen(false, activeScopeKey)}
                onScrollLeftChange={scrollLeft => store.getState().setTabBarScrollLeft(scrollLeft, activeScopeKey)}
                onPersistSideThread={sideMenuConnected && !sideMenuReadOnly ? onPersistSideThread : undefined}
                // 用户要求加号只新开工具选择页；与最右侧的显隐开关分开，不直接创建会话或终端。（LP-0772 按 6072e9be6 恢复）
                onOpenLauncher={
                  showLauncherButton
                    ? () => store.getState().openTab({ kind: "launcher", launcherData: launcherCapabilities ?? null }, activeScopeKey)
                    : undefined
                }
              />
            ) : null}

            <div ref={readerStageRef} className="workspace-reader-view relative flex min-h-0 flex-1 flex-col overflow-hidden">
              {showSlideLoadingPlaceholder && isDesktopVisible ? (
                <StateStage data-role="reader-slide-loading-placeholder" className="px-4">
                  <StateBlock kind="loading" title={resolveSlideLoadingTitle(renderedActiveTab)} />
                </StateStage>
              ) : null}

              {/* 隐藏保活普通内容标签层（LP-0281 按 6072e9be6 恢复）：文件/变更/详情切换、折叠或切换会话时仅隐藏不卸载，关闭/换授权/卸载时释放 */}
              {desktopContentEntries.map(({ scopeKey: ownerScopeKey, tab, entryKey }) => {
                const isCurrentContentVisible = isDesktopVisible && ownerScopeKey === activeScopeKey && tab.id === renderedActiveTabId;
                const isCurrentContentActive = (sessionOpen || isClosingLastTab) && ownerScopeKey === activeScopeKey && tab.id === renderedActiveTabId;
                return (
                  <KeepAliveContentTabSlot key={entryKey} scopeKey={ownerScopeKey} tabId={tab.id} scrollTop={tab.scrollTop} visible={isCurrentContentVisible}>
                    <WorkspaceErrorBoundary
                      resetKey={entryKey}
                      scopeLabel={`reader-content:${tab.kind}`}
                      title="标签页渲染异常"
                      description="当前标签页遇到未预期的渲染错误，主会话与其他标签未受影响。可点击重新加载恢复。"
                      onClose={() => runTabBarClose(ownerScopeKey, () => store.getState().closeTab(tab.id, ownerScopeKey))}
                      closeLabel="关闭标签"
                    >
                      {renderDispatchedView(ownerScopeKey, tab, isCurrentContentActive)}
                    </WorkspaceErrorBoundary>
                  </KeepAliveContentTabSlot>
                );
              })}

              {/* 用户要求打开空标签面板时默认展示“新建标签”功能入口，不再显示“暂无打开的标签页”空占位；（LP-0772 按 6072e9be6 恢复） */}
              {!renderedActiveTab && isDesktopVisible && activeScopeKey ? (
                <LauncherTabView capabilities={launcherCapabilities} onChooseAction={action => handleLauncherAction(activeScopeKey, null, action)} />
              ) : null}

              {/* 隐藏保活同文档侧边会话与子智能体层：桌面 165ms 收起过渡期间（isDesktopVisible）保持当前标签可见不首帧瞬隐，切标签或彻底收起后再隐藏保活不卸载 */}
              <KeepAliveSessionTabLayer
                tabs={desktopSessionEntries}
                isDesktopVisible={isDesktopVisible}
                sessionOpen={sessionOpen || isClosingLastTab}
                activeScopeKey={activeScopeKey}
                activeTabId={renderedActiveTabId}
                storeAuthEpoch={storeAuthEpoch}
                onOpenFileFromSlot={openFileFromSessionSlot}
                renderSideSession={renderSideSession}
                renderSubagent={renderSubagent}
                onCloseTab={(scopeKey, tabId) => runTabBarClose(scopeKey, () => store.getState().closeTab(tabId, scopeKey))}
              />

              {/* 隐藏保活 HTML 安全沙盒层（同标签原地切换预览/源码，按 3 槽 LRU 保活；已挂载 iframe 展开时绝不卸载重载） */}
              <HtmlPreviewKeepAliveLayer
                allHtmlPreviewTabs={desktopHtmlEntries}
                keptAliveHtmlKeys={keptAliveHtmlKeys}
                isDesktopVisible={isDesktopVisible}
                activeScopeKey={activeScopeKey}
                activeTabId={renderedActiveTabId}
                onSwitchToSource={switchHtmlTabToSource}
                onOpenExternalHtml={onOpenExternalHtml}
                onReloadTab={onLoadHtmlPreview ? (ownerScopeKey, tab) => void loadTabData(ownerScopeKey, tab, { force: true }) : undefined}
                onCloseTab={(ownerScopeKey, tabId) => store.getState().closeTab(tabId, ownerScopeKey)}
              />
            </div>
          </div>
        </aside>
      ) : null}

      {effectiveIsMobile ? (
        <MobileReaderOverlay
          open={isMobileScreenOpen}
          scopeKey={activeScopeKey}
          activeTab={activeTab}
          parentListTab={mobileParentListTab}
          backPending={mobileBackPending}
          restoreFocusTo={mobileRestoreFocusTarget}
          isAndroidContainer={isAndroidContainer}
          collectedQuoteCount={collectedQuoteCount}
          onQuoteSelection={onQuoteSelection}
          onCopySelection={onCopySelection}
          onReturnToConversation={onReturnToConversation}
          onBack={requestMobileBack}
          onRefreshTab={resolveMobileTabRefresh}
          renderTab={(sKey, tab, vis) => (
            <WorkspaceErrorBoundary
              resetKey={`${sKey}::${tab.id}::${tab.threadId ?? ""}`}
              scopeLabel={`mobile-reader:${tab.kind}`}
              title={tab.kind === "subagent" ? "子智能体渲染异常" : "页面渲染异常"}
              description="当前视图遇到未预期的渲染错误，主会话未受影响。可点击重新加载或返回会话。"
              onClose={onReturnToConversation ?? requestMobileBack}
              closeLabel="返回会话"
            >
              {renderDispatchedView(sKey, tab, vis, true)}
            </WorkspaceErrorBoundary>
          )}
          renderHtmlPreview={(sKey, tab) =>
            renderWorkspaceReaderMobileHtmlPreview({
              scopeKey: sKey,
              tab,
              onSwitchToSource: switchHtmlTabToSource,
              onOpenExternalHtml,
              onReload: onLoadHtmlPreview ? (ownerKey, targetTab) => void loadTabData(ownerKey, targetTab, { force: true }) : undefined,
              onClose: (ownerKey, tabId) => store.getState().closeTab(tabId, ownerKey),
            })
          }
        />
      ) : null}

      <WorkspaceReaderFileMenu
        open={fileContextMenu.open}
        point={fileContextMenu.point}
        target={fileContextMenu.target}
        onClose={() => setFileContextMenu({ open: false, point: null, target: null })}
        store={store}
        activeScopeKey={activeScopeKey}
        activeTabId={activeTabId ?? null}
        isDesktopClient={isDesktopClient}
        isAndroidContainer={isAndroidContainer}
        allowHtmlPreview={allowHtmlPreview}
        readOnly={sideMenuReadOnly}
        openInApps={openInApps}
        openInPrefetch={openInPrefetch}
        isMobileScreenOpen={isMobileScreenOpen}
        resolveAbsolutePath={resolveAbsolutePath}
        openDiffInScope={openDiffInScope}
        openFileInScope={openFileInScope}
        openHtmlPreviewInScope={openHtmlPreviewInScope}
        onOpenBrowser={onOpenBrowser}
        onOpenIndependentWindow={onOpenIndependentWindow}
        onOpenInApp={onOpenInApp}
        onRevealInFolder={onRevealInFolder}
        onQuoteFileTarget={onQuoteFileTarget}
        onCopyText={onCopyText}
      />
    </>
  );
}
