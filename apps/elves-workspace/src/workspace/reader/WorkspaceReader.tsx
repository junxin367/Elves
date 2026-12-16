import { Badge, Button, type ContextMenuPoint, Icon, MobileScreen, cn, pulseEnteringAttribute } from "@elves/ui";
import { type KeyboardEvent, type MouseEvent, type ReactNode, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { DiffSelectionQuotePayload } from "../../engines/diff";
import type { PanelPushController } from "../../engines/panel";
import { closeActiveMediaPreviews } from "../media";
import { HtmlPreviewView, type ReaderCodeQuotePayload } from "./ReaderContentViews";
import { type LauncherActionId, LauncherTabView, type ReaderSessionSlotContext, SessionSlotView } from "./ReaderExtensionViews";
import { ReaderFileContextMenu, useOpenInAppsPrefetch } from "./ReaderFileContextMenu";
import { ReaderTabBar } from "./ReaderTabBar";
import { ReaderTabContentDispatcher } from "./ReaderTabContentDispatcher";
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
  collectKeptAliveHtmlPreviewTabs,
  displayWorkspacePath,
  formatGitBranchLabel,
  resolveEffectiveReaderWidth,
  useReaderStore,
} from "./readerStore";
import { type ReaderTabLoaders, useEffectiveMobile, useMobileReaderHistoryBack, useReaderPanelPush, useScopedTabLoader } from "./useReaderHooks";

/** 标签页切换视图淡入的兜底超时（6072e9be6 reader-tabs.js:151：140ms 动画 + 40ms）。 */
const READER_VIEW_ENTER_FALLBACK_MS = 180;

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
  onRevokeHtmlPreviewLease?: HtmlPreviewLeaseRevokeHandler;
  onQuoteDiffSelection?: (quote: DiffSelectionQuotePayload | null) => void;
  onQuoteFileCode?: (quote: ReaderCodeQuotePayload) => void;
  onQuoteFileTarget?: (target: ReaderFileContextTarget) => void;
  onOpenExternalHtml?: (path: string, previewUrl?: string) => void;
  onOpenInDefaultApp?: (path: string) => void;
  onDownloadFile?: (path: string) => void;
  openInApps?: ReadonlyArray<OpenInAppTarget>;
  onLoadOpenInApps?: (target: ReaderFileContextTarget, signal: AbortSignal) => Promise<ReadonlyArray<OpenInAppTarget>>;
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
  onRenameSideThread?: (side: ReaderSideSessionData) => void;
  onCloseSideThread?: (side: ReaderSideSessionData) => void;
  onStopBackgroundTask?: (task: ReaderBackgroundTaskItem) => void;
  renderSideSession?: (ctx: ReaderSessionSlotContext) => ReactNode;
  renderSubagent?: (ctx: ReaderSessionSlotContext) => ReactNode;
  onCopyText?: (value: string) => void;
  onWidthChange?: (widthPx: number) => void;
  onOpenChange?: (open: boolean) => void;
  onLockScrollAnchor?: (token: number) => void;
  onUnlockScrollAnchor?: (lastToken: number) => void;
  className?: string;
}

const MOBILE_PARENT_BY_KIND: Partial<Record<ReaderTab["kind"], ReaderTab["kind"]>> = {
  file: "files",
  "html-preview": "files",
  diff: "changes",
  subagent: "subagents",
  task: "records",
};

function MobileReaderOverlay({
  open,
  scopeKey,
  activeTab,
  parentListTab,
  onBack,
  onRefresh,
  renderTab,
  renderHtmlPreview,
}: {
  readonly open: boolean;
  readonly scopeKey: string | null;
  readonly activeTab: ReaderTab | null;
  readonly parentListTab: ReaderTab | null;
  readonly onBack: () => void;
  readonly onRefresh?: () => void;
  readonly renderTab: (scopeKey: string, tab: ReaderTab, visible: boolean) => ReactNode;
  readonly renderHtmlPreview: (scopeKey: string, tab: ReaderTab) => ReactNode;
}) {
  const headingTitle = activeTab?.kind === "task" ? "任务详情" : (activeTab?.title ?? "工作区");
  const headingSubtitle =
    activeTab?.kind === "file" || activeTab?.kind === "diff" || activeTab?.kind === "html-preview" ? displayWorkspacePath(activeTab.path || "") : "";
  const branchLabel =
    activeTab?.kind === "diff"
      ? formatGitBranchLabel(activeTab.diffData?.git ?? activeTab.changesMeta?.git)
      : activeTab?.kind === "changes"
        ? formatGitBranchLabel(activeTab.changesMeta?.git)
        : "";

  return (
    <MobileScreen open={open} onClose={onBack} showBackButton={false} ariaLabel={headingTitle} bodyClassName="overflow-hidden">
      {/* 手机整页头栏（T-12 / D-Read ④）：高度收紧为 min-h-[48px]，左标题/路径/分支，右刷新 + “返回”文本钮，无多余 × */}
      <header className="session-tools-heading flex min-h-[48px] shrink-0 items-center justify-between gap-2 border-b border-line bg-bg px-3 py-1.5">
        <div className="flex min-w-0 flex-1 flex-col">
          <div className="flex min-w-0 items-center gap-1.5">
            <strong className="truncate text-[1rem] max-[760px]:text-[0.85714rem] font-semibold leading-[1.3] text-fg">{headingTitle}</strong>
            {branchLabel ? (
              <Badge variant="neutral" size="sm" className="shrink-0 font-mono">
                {branchLabel}
              </Badge>
            ) : null}
          </div>
          {headingSubtitle ? (
            <span title={headingSubtitle} className="truncate font-mono text-[0.71429rem] max-[760px]:text-[0.64286rem] leading-[1.3] text-muted">
              {headingSubtitle}
            </span>
          ) : null}
        </div>
        <div className="flex shrink-0 items-center gap-1">
          {onRefresh ? (
            <Button variant="ghost" size="sm" iconOnly aria-label="刷新" title="刷新" onClick={onRefresh} className="h-8 w-8 min-h-8 min-w-8 text-fg-secondary">
              <Icon name="refresh" size={16} />
            </Button>
          ) : null}
          <Button
            variant="ghost"
            size="sm"
            compact
            onClick={onBack}
            className="h-8 min-h-8 px-2.5 text-[length:var(--control-font-size-md,13px)] font-medium text-fg"
          >
            返回
          </Button>
        </div>
      </header>

      {/* 双层保活整页栈（T-12）：列表进详情时底层列表置 hidden + inert 保活，保留滚动位置与搜索词，返回秒恢复 */}
      <div className="relative flex min-h-0 flex-1 flex-col overflow-hidden">
        {scopeKey && parentListTab ? (
          <div
            key={`mobile-parent::${parentListTab.id}`}
            data-mobile-stack-layer="list"
            hidden
            inert
            aria-hidden="true"
            className="hidden min-h-0 flex-1 flex-col"
          >
            {renderTab(scopeKey, parentListTab, false)}
          </div>
        ) : null}

        {scopeKey && activeTab ? (
          <div key={`mobile-active::${activeTab.id}`} data-mobile-stack-layer={parentListTab ? "detail" : "list"} className="flex min-h-0 flex-1 flex-col">
            {activeTab.kind === "html-preview" ? renderHtmlPreview(scopeKey, activeTab) : renderTab(scopeKey, activeTab, true)}
          </div>
        ) : null}
      </div>
    </MobileScreen>
  );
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
  allowHtmlPreview = true,
  disposeOnPageHide = true,
  maxAvailableWidth,
  toggleDetached = false,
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
  onOpenExternalHtml,
  onOpenInDefaultApp,
  onDownloadFile,
  openInApps,
  onLoadOpenInApps,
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
  onStopBackgroundTask,
  renderSideSession,
  renderSubagent,
  onCopyText,
  onWidthChange,
  onOpenChange,
  onLockScrollAnchor,
  onUnlockScrollAnchor,
  className,
}: WorkspaceReaderProps) {
  const effectiveIsMobile = useEffectiveMobile(isMobileProp, isAndroidContainer);
  const activeScopeKey = store(state => state.activeScopeKey);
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
  const keptAliveSessionTabs = useMemo(() => {
    const entries: Array<{ readonly scopeKey: string; readonly tab: ReaderTab }> = [];
    for (const [scopeKey, session] of Object.entries(sessions)) {
      for (const tab of session.tabs) {
        if (tab.kind === "side" || tab.kind === "subagent") {
          entries.push({ scopeKey, tab });
        }
      }
    }
    return entries;
  }, [sessions]);

  const prevAuthEpochPropRef = useRef<number | undefined>(authEpoch);
  const [fileContextMenu, setFileContextMenu] = useState<{ open: boolean; point: ContextMenuPoint | null; target: ReaderFileContextTarget | null }>({
    open: false,
    point: null,
    target: null,
  });

  const openInPrefetch = useOpenInAppsPrefetch({
    enabled: isDesktopClient && !isAndroidContainer && Boolean(onLoadOpenInApps),
    onLoadOpenInApps,
    authEpoch,
  });

  useEffect(() => {
    if (!onRevokeHtmlPreviewLease) return;
    store.getState().setRevokeHtmlPreviewLeaseHandler(onRevokeHtmlPreviewLease);
    return () => store.getState().setRevokeHtmlPreviewLeaseHandler(null);
  }, [onRevokeHtmlPreviewLease, store]);

  useEffect(() => {
    if (sessionScopeKey !== undefined) store.getState().setActiveSessionScope(sessionScopeKey);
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
      store.getState().resetForAuthChange(authEpoch);
    }
  }, [authEpoch, store]);

  useEffect(() => {
    if (!disposeOnPageHide || typeof window === "undefined") return;
    const handlePageHide = () => {
      closeActiveMediaPreviews();
      store.getState().disposeAllSessions();
    };
    window.addEventListener("pagehide", handlePageHide);
    return () => window.removeEventListener("pagehide", handlePageHide);
  }, [disposeOnPageHide, store]);

  const {
    panelSnapshot,
    isResizing,
    completePanelTransition,
    handleResizePointerDown,
    handleResizePointerMove,
    handleResizePointerUp,
    handleResizePointerCancel,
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
    (scopeKey: string, path: string, line?: number | null, source?: { sourceThreadId?: string; sourceProjectId?: string }) => {
      store.getState().openTab({ kind: "file", path, line: line ?? null, ...source }, scopeKey);
    },
    [store],
  );

  const openHtmlPreviewInScope = useCallback(
    (scopeKey: string, path: string, source?: { sourceThreadId?: string; sourceProjectId?: string }) => {
      store.getState().openTab({ kind: allowHtmlPreview ? "html-preview" : "file", path, ...source }, scopeKey);
    },
    [allowHtmlPreview, store],
  );

  const openDiffInScope = useCallback(
    (scopeKey: string, entry: ReaderChangeEntry, source?: { sourceThreadId?: string; sourceProjectId?: string }) => {
      store.getState().openTab({ kind: "diff", path: entry.path, repository: entry.repository, section: entry.section, ...source }, scopeKey);
    },
    [store],
  );

  const openSubagentInScope = useCallback(
    (scopeKey: string, agent: ReaderSubagentItem) => {
      if (effectiveIsMobile) return;
      store.getState().openTab(
        {
          kind: "subagent",
          threadId: agent.id,
          title: agent.name || agent.title || "子智能体",
          subagentData: {
            threadId: agent.id,
            name: agent.name || agent.title,
            status: agent.status,
            outcome: agent.outcome,
            elapsedMs: agent.elapsedMs,
            startedAtMs: agent.startedAtMs,
            ephemeral: agent.ephemeral,
            colorToken: agent.colorToken,
          },
        },
        scopeKey,
      );
    },
    [effectiveIsMobile, store],
  );

  const openTaskInScope = useCallback(
    (scopeKey: string, task: ReaderBackgroundTaskItem) => {
      store.getState().openTab({ kind: "task", taskId: task.id, title: "任务详情", taskDetailData: task }, scopeKey);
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
    },
    [store],
  );

  const mobileParentListTab = useMemo(() => {
    if (!effectiveIsMobile || !activeTab) return null;
    const parentKind = MOBILE_PARENT_BY_KIND[activeTab.kind];
    if (!parentKind) return null;
    return sessionTabs.find(item => item.kind === parentKind && item.id !== activeTab.id) ?? null;
  }, [activeTab, effectiveIsMobile, sessionTabs]);

  const handleMobileClose = useCallback(() => {
    if (!activeScopeKey || !activeTab) {
      if (activeScopeKey) store.getState().setPanelOpen(false, activeScopeKey);
      return;
    }
    if (mobileParentListTab) {
      store.getState().selectTab(mobileParentListTab.id, activeScopeKey);
      return;
    }
    store.getState().setPanelOpen(false, activeScopeKey);
  }, [activeScopeKey, activeTab, mobileParentListTab, store]);

  const isMobileScreenOpen = Boolean(
    effectiveIsMobile &&
      activeScopeKey &&
      sessionOpen &&
      activeTab &&
      activeTab.kind !== "side" &&
      activeTab.kind !== "subagent" &&
      activeTab.kind !== "side-creation",
  );
  const mobileStackDepth = isMobileScreenOpen ? (mobileParentListTab ? 2 : 1) : 0;

  useMobileReaderHistoryBack({
    enabled: effectiveIsMobile && isMobileScreenOpen,
    depth: mobileStackDepth,
    onBack: handleMobileClose,
  });

  // 会话标签栏和面板内按 Escape 保持展开，文件标签仍沿用原收起快捷键
  const handleDesktopAsideKeyDown = (event: KeyboardEvent<HTMLElement>) => {
    if (event.key !== "Escape" || !activeScopeKey || !sessionOpen || fileContextMenu.open) return;
    if (activeTab && (activeTab.kind === "side" || activeTab.kind === "subagent" || activeTab.kind === "side-creation")) {
      event.stopPropagation();
      return;
    }
    event.preventDefault();
    event.stopPropagation();
    store.getState().setPanelOpen(false, activeScopeKey);
  };

  const effectiveMaxWidth = maxAvailableWidth ? Math.max(READER_MIN_WIDTH, Math.floor(maxAvailableWidth)) : Math.max(READER_MAX_WIDTH, sessionWidth);
  // 收起首帧在 useLayoutEffect 写入过渡前 panelSnapshot.open 仍为 true，保持可见避免 1 帧归零跳变
  const isDesktopVisible = !effectiveIsMobile && (sessionOpen || panelSnapshot.open || panelSnapshot.isTransitioning);
  const lockedInnerWidth = panelSnapshot.lockedInnerWidthPx ?? sessionWidth;
  // 用户要求（OPT-013 方案 A & 6072e9be6 layout.css:364-383）：桌面右侧阅读面板展开/收起采用纯 GPU 合成层推栏，
  // 保持面板锁定宽度不变（避免逐帧重排与半宽裁切），以 right center 锚点播放 scale(0.96) translate3d(14px, 0, 0) ↔ scale(1) 与 opacity 0 ↔ 1；
  // 收起过渡期脱离文档流叠于右缘（absolute inset-y-0 right-0 z-[12]），令左侧主会话一次平滑释放宽度。
  const isActivelyAnimating = panelSnapshot.isTransitioning && !panelSnapshot.isPreparing;
  const isClosingOverlay = !sessionOpen && isDesktopVisible;
  const hiddenTransform = "scale(var(--motion-scale-from, 0.96)) translate3d(var(--motion-shift-panel, 14px), 0, 0)";
  const shownTransform = "scale(1) translate3d(0, 0, 0)";
  const readerTransform = !isDesktopVisible
    ? hiddenTransform
    : panelSnapshot.isPreparing
      ? panelSnapshot.open
        ? hiddenTransform
        : shownTransform
      : panelSnapshot.open
        ? shownTransform
        : hiddenTransform;
  const readerOpacity = !isDesktopVisible ? 0 : panelSnapshot.isPreparing ? (panelSnapshot.open ? 0 : 1) : panelSnapshot.open ? 1 : 0;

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

  const canMobileRefresh = Boolean(
    activeScopeKey &&
      activeTab &&
      ((activeTab.kind === "files" && onLoadFiles) ||
        (activeTab.kind === "changes" && onLoadChanges) ||
        (activeTab.kind === "file" && onLoadFile) ||
        (activeTab.kind === "diff" && onLoadDiff) ||
        (activeTab.kind === "html-preview" && onLoadHtmlPreview) ||
        (activeTab.kind === "subagents" && onLoadSubagents) ||
        (activeTab.kind === "records" && onLoadTaskRecords) ||
        (activeTab.kind === "task" && onLoadTaskDetail)),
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
      onReloadTab={(sKey, targetTab, opts) => void loadTabData(sKey, targetTab, opts)}
      onOpenFile={openFileInScope}
      onOpenHtmlPreview={openHtmlPreviewInScope}
      onOpenDiff={openDiffInScope}
      onOpenSubagent={openSubagentInScope}
      onOpenTask={openTaskInScope}
      onLauncherAction={handleLauncherAction}
      onToggleDir={toggleDirInScope}
      onItemContextMenu={handleItemContextMenu}
      onItemHoverPrefetch={openInPrefetch.scheduleHoverPrefetch}
      onItemHoverCancel={openInPrefetch.cancelHoverPrefetch}
      onOpenInDefaultApp={onOpenInDefaultApp}
      onOpenExternalHtml={onOpenExternalHtml}
      onDownloadFile={onDownloadFile}
      onCopyText={onCopyText}
      onQuoteFileCode={onQuoteFileCode}
      onQuoteDiffSelection={onQuoteDiffSelection}
      onStopBackgroundTask={onStopBackgroundTask}
      onConfirmClearSideCreation={onConfirmClearSideCreation}
      renderSideSession={renderSideSession}
      renderSubagent={renderSubagent}
    />
  );

  return (
    <>
      {/* 移动端严禁同时挂载桌面 <aside> 内部视图（D-Read ①），彻底消除双份 DOM 与重复请求 */}
      {!effectiveIsMobile ? (
        <aside
          aria-label="工作区阅读面板"
          data-workspace-reader="desktop"
          data-scope-key={activeScopeKey ?? ""}
          data-open={sessionOpen ? "true" : "false"}
          data-phase={panelSnapshot.phase}
          data-anchor-token={panelSnapshot.anchorToken ?? ""}
          hidden={!isDesktopVisible}
          onKeyDown={handleDesktopAsideKeyDown}
          onTransitionEnd={event => {
            if (event.target === event.currentTarget && (event.propertyName === "width" || event.propertyName === "transform")) {
              completePanelTransition();
            }
          }}
          style={{
            width: isDesktopVisible ? `${lockedInnerWidth}px` : "0px",
            opacity: readerOpacity,
            transform: isDesktopVisible && panelSnapshot.isTransitioning ? readerTransform : undefined,
            transformOrigin: "right center",
            transitionProperty: isActivelyAnimating ? "transform, opacity" : "none",
            transitionDuration: panelSnapshot.styles.transitionDuration,
            transitionTimingFunction: panelSnapshot.styles.transitionTimingFunction,
            willChange: panelSnapshot.isTransitioning ? "transform, opacity" : "auto",
          }}
          className={cn(
            // 不铺硬编码 bg-bg，保持透明透出自定义背景图；收起过渡期绝对定位于右缘避免挤压主会话
            "workspace-reader flex h-full shrink-0 flex-row border-l border-line bg-transparent text-fg",
            isClosingOverlay ? "pointer-events-none absolute inset-y-0 right-0 z-[12] overflow-hidden" : "relative",
            (panelSnapshot.isTransitioning || !isDesktopVisible) && "overflow-hidden",
            !isDesktopVisible && "pointer-events-none border-l-0",
            className,
          )}
        >
          {/* 8px 热区 + 2px var(--skill) 居中伪线拖拽分隔柄（T-07） */}
          <div
            role="separator"
            tabIndex={isDesktopVisible ? 0 : -1}
            aria-label="调整工作区阅读面板宽度"
            aria-orientation="vertical"
            aria-valuemin={READER_MIN_WIDTH}
            aria-valuemax={effectiveMaxWidth}
            aria-valuenow={sessionWidth}
            data-resizing={isResizing ? "true" : "false"}
            onPointerDown={handleResizePointerDown}
            onPointerMove={handleResizePointerMove}
            onPointerUp={handleResizePointerUp}
            onPointerCancel={handleResizePointerCancel}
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
            style={{ width: `${Math.max(0, lockedInnerWidth - 1)}px`, minWidth: `${Math.max(0, lockedInnerWidth - 1)}px` }}
            className="flex h-full min-h-0 shrink-0 flex-col"
          >
            {activeScopeKey ? (
              <ReaderTabBar
                scopeKey={activeScopeKey}
                tabs={sessionTabs}
                activeTabId={activeTabId}
                tabBarScrollLeft={activeSession?.tabBarScrollLeft ?? 0}
                isDesktopClient={isDesktopClient}
                isAndroidContainer={isAndroidContainer}
                toggleDetached={toggleDetached}
                panelOpen={sessionOpen}
                onSelectTab={tabId => store.getState().selectTab(tabId, activeScopeKey)}
                onCloseTab={tabId => store.getState().closeTab(tabId, activeScopeKey)}
                onCloseOtherTabs={tabId => store.getState().closeOtherTabs(tabId, activeScopeKey)}
                onCloseTabsToLeft={tabId => store.getState().closeTabsToLeft(tabId, activeScopeKey)}
                onCloseTabsToRight={tabId => store.getState().closeTabsToRight(tabId, activeScopeKey)}
                onCloseAllTabs={() => store.getState().closeAllTabs(activeScopeKey)}
                onHidePanel={() => store.getState().setPanelOpen(false, activeScopeKey)}
                onScrollLeftChange={scrollLeft => store.getState().setTabBarScrollLeft(scrollLeft, activeScopeKey)}
                onOpenLauncher={
                  showLauncherButton
                    ? () => store.getState().openTab({ kind: "launcher", launcherData: launcherCapabilities ?? null }, activeScopeKey)
                    : undefined
                }
              />
            ) : null}

            <div ref={readerStageRef} className="workspace-reader-view relative flex min-h-0 flex-1 flex-col overflow-hidden">
              {activeScopeKey && activeTab && activeTab.kind !== "html-preview" && activeTab.kind !== "side" && activeTab.kind !== "subagent" ? (
                <div className="flex min-h-0 flex-1 flex-col">{renderDispatchedView(activeScopeKey, activeTab, isDesktopVisible && sessionOpen)}</div>
              ) : !activeTab && isDesktopVisible && activeScopeKey ? (
                <LauncherTabView capabilities={launcherCapabilities} onChooseAction={action => handleLauncherAction(activeScopeKey, null, action)} />
              ) : null}

              {/* 隐藏保活同文档侧边会话与子智能体层：切标签、收起面板或切主会话仅隐藏并同步 visible，不卸载不丢草稿与滚动位置 */}
              {keptAliveSessionTabs.map(({ scopeKey: ownerScopeKey, tab }) => {
                const isCurrentPaneVisible = sessionOpen && ownerScopeKey === activeScopeKey && tab.id === activeTabId;
                return (
                  <div
                    key={`${ownerScopeKey}::${tab.id}`}
                    data-session-keepalive-scope={ownerScopeKey}
                    data-session-keepalive-tab={tab.id}
                    data-keepalive-visible={isCurrentPaneVisible ? "true" : "false"}
                    hidden={!isCurrentPaneVisible}
                    aria-hidden={!isCurrentPaneVisible ? "true" : undefined}
                    className={cn("min-h-0 flex-1 flex-col", isCurrentPaneVisible ? "flex" : "hidden")}
                  >
                    <SessionSlotView
                      tab={tab}
                      scopeKey={ownerScopeKey}
                      visible={isCurrentPaneVisible}
                      onOpenFile={(filePath, line, sourceProjectId) =>
                        openFileInScope(ownerScopeKey, filePath, line, sourceProjectId ? { sourceProjectId } : { sourceThreadId: tab.threadId })
                      }
                      renderSideSession={renderSideSession}
                      renderSubagent={renderSubagent}
                    />
                  </div>
                );
              })}

              {/* 隐藏保活 HTML 安全沙盒层：仅桌面态挂载（移动端交由 MobileReaderOverlay 独占渲染，杜绝双 iframe 重复执行脚本） */}
              {keptAliveHtmlTabs.map(({ scopeKey: ownerScopeKey, tab }) => {
                const isCurrentHtmlVisible = sessionOpen && ownerScopeKey === activeScopeKey && tab.id === activeTabId;
                return (
                  <div
                    key={`${ownerScopeKey}::${tab.id}`}
                    data-html-keepalive-scope={ownerScopeKey}
                    data-html-keepalive-tab={tab.id}
                    data-keepalive-visible={isCurrentHtmlVisible ? "true" : "false"}
                    hidden={!isCurrentHtmlVisible}
                    aria-hidden={!isCurrentHtmlVisible ? "true" : undefined}
                    className={cn("min-h-0 flex-1 flex-col", isCurrentHtmlVisible ? "flex" : "hidden")}
                  >
                    <HtmlPreviewView
                      tab={tab}
                      onOpenSource={filePath =>
                        openFileInScope(ownerScopeKey, filePath, null, { sourceThreadId: tab.sourceThreadId, sourceProjectId: tab.sourceProjectId })
                      }
                      onOpenExternal={onOpenExternalHtml}
                      onReload={onLoadHtmlPreview ? () => void loadTabData(ownerScopeKey, tab, { force: true }) : undefined}
                      onClose={() => store.getState().closeTab(tab.id, ownerScopeKey)}
                    />
                  </div>
                );
              })}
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
          onBack={handleMobileClose}
          onRefresh={canMobileRefresh && activeScopeKey && activeTab ? () => void loadTabData(activeScopeKey, activeTab, { force: true }) : undefined}
          renderTab={(sKey, tab, vis) => renderDispatchedView(sKey, tab, vis, true)}
          renderHtmlPreview={(sKey, tab) => (
            <HtmlPreviewView
              tab={tab}
              showCloseButton={false}
              onOpenSource={filePath => openFileInScope(sKey, filePath, null, { sourceThreadId: tab.sourceThreadId, sourceProjectId: tab.sourceProjectId })}
              onOpenExternal={onOpenExternalHtml}
              onReload={onLoadHtmlPreview ? () => void loadTabData(sKey, tab, { force: true }) : undefined}
              onClose={() => store.getState().closeTab(tab.id, sKey)}
            />
          )}
        />
      ) : null}

      <ReaderFileContextMenu
        open={fileContextMenu.open}
        anchorPoint={fileContextMenu.point}
        target={fileContextMenu.target}
        onOpenChange={nextOpen => {
          if (!nextOpen) setFileContextMenu({ open: false, point: null, target: null });
        }}
        isDesktopClient={isDesktopClient}
        isAndroidContainer={isAndroidContainer}
        allowHtmlPreview={allowHtmlPreview}
        openInApps={openInApps}
        openInAppsEntry={openInPrefetch.getEntry(fileContextMenu.target)}
        resolveAbsolutePath={resolveAbsolutePath}
        onOpenInRightTab={target => {
          if (!activeScopeKey) return;
          const src = { sourceThreadId: target.sourceThreadId, sourceProjectId: target.sourceProjectId };
          if (target.kind === "change" && target.changeEntry) openDiffInScope(activeScopeKey, target.changeEntry, src);
          else openFileInScope(activeScopeKey, target.path, null, src);
        }}
        onOpenHtmlPreview={target => {
          if (!activeScopeKey) return;
          openHtmlPreviewInScope(activeScopeKey, target.path, { sourceThreadId: target.sourceThreadId, sourceProjectId: target.sourceProjectId });
        }}
        onOpenIndependentWindow={onOpenIndependentWindow}
        onOpenInApp={onOpenInApp}
        onRevealInFolder={onRevealInFolder}
        onQuoteTarget={onQuoteFileTarget}
        onCopyText={onCopyText}
      />
    </>
  );
}
