import { Button, type ContextMenuPoint, Icon, MobileScreen, cn } from "@elves/ui";
import { type KeyboardEvent, type MouseEvent, type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { DiffSelectionQuotePayload } from "../../engines/diff";
import type { PanelPushController } from "../../engines/panel";
import { HtmlPreviewView, type ReaderCodeQuotePayload } from "./ReaderContentViews";
import { type LauncherActionId, LauncherTabView, type ReaderSessionSlotContext, SessionSlotView } from "./ReaderExtensionViews";
import { ReaderFileContextMenu, useOpenInAppsPrefetch } from "./ReaderFileContextMenu";
import { ReaderTabBar } from "./ReaderTabBar";
import { ReaderTabContentDispatcher } from "./ReaderTabContentDispatcher";
import { SideSessionMenu } from "./SideSessionMenu";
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
  clampReaderWidth,
  collectKeptAliveHtmlPreviewTabs,
  useReaderStore,
} from "./readerStore";
import { type ReaderTabLoaders, useEffectiveMobile, useReaderPanelPush, useScopedTabLoader } from "./useReaderHooks";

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

/**
 * Elves 右侧可调宽多标签工作区阅读面板（全 10 类标签槽位 + 全格式预览 + 多仓库变更 + 右键菜单 + 关联会话菜单）。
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
  showSideSessionMenu,
  sideMenuSnapshot,
  sideMenuConnected = true,
  sideMenuReadOnly = false,
  launcherCapabilities,
  onCreateSideThread,
  onConfirmClearSideCreation,
  onRenameSideThread,
  onCloseSideThread,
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
  const sessionWidth = clampReaderWidth(activeSession?.width ?? preferredWidth ?? READER_DEFAULT_WIDTH, maxAvailableWidth);
  const keptAliveHtmlTabs = useMemo(() => collectKeptAliveHtmlPreviewTabs(sessions, { activeScopeKey }), [sessions, activeScopeKey]);
  // 用户要求 PC 按会话恢复标签及阅读状态；旧 DOM/iframe 留在原位置，只隐藏，避免移动 iframe 或卸载侧边会话导致重新加载。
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
    // 仅当调用方显式提供回调时才接管注册，避免未传该 prop 时抹掉 readerController 构造期绑定的租约撤销处理器。
    if (!onRevokeHtmlPreviewLease) return;
    store.getState().setRevokeHtmlPreviewLeaseHandler(onRevokeHtmlPreviewLease);
    return () => store.getState().setRevokeHtmlPreviewLeaseHandler(null);
  }, [onRevokeHtmlPreviewLease, store]);

  useEffect(() => {
    if (sessionScopeKey !== undefined) store.getState().setActiveSessionScope(sessionScopeKey);
  }, [sessionScopeKey, store]);

  // 切会话、切标签或隐藏右侧面板时自动关闭面板内文件右键菜单
  useEffect(() => {
    setFileContextMenu(prev => (prev.open ? { open: false, point: null, target: null } : prev));
  }, [activeScopeKey, activeTabId, sessionOpen]);

  useEffect(() => {
    if (authEpoch === undefined) return;
    if (prevAuthEpochPropRef.current === undefined) {
      prevAuthEpochPropRef.current = authEpoch;
      return;
    }
    if (prevAuthEpochPropRef.current !== authEpoch) {
      prevAuthEpochPropRef.current = authEpoch;
      store.getState().resetForAuthChange(authEpoch);
    }
  }, [authEpoch, store]);

  useEffect(() => {
    if (!disposeOnPageHide || typeof window === "undefined") return;
    const handlePageHide = () => store.getState().disposeAllSessions();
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

  // 用户要求侧边正文文件打开在外层同级标签，保留原侧边面板、输入草稿和阅读位置；
  // 侧边输入区点击跨项目 `@file` 芯片时优先按来源 projectId 打开，否则沿用侧边线程上下文。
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
          },
        },
        scopeKey,
      );
    },
    [effectiveIsMobile, store],
  );

  const openSideInScope = useCallback(
    (scopeKey: string, side: ReaderSideSessionData) => {
      if (effectiveIsMobile) return;
      store.getState().openTab({ kind: "side", threadId: side.threadId, title: side.title || "侧边会话", sideSessionData: side }, scopeKey);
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

  // 手机沿用整页与系统返回；返回记录列表或关闭页面不发送任何任务控制。
  // 用户要求（2026-12-09）：手机端后台任务与文件/变更、子代理等整页统一 220ms 右滑进入 / 165ms（75%，不低于 150ms）右滑退出动效，
  // 后台任务列表进入任务详情采用双层独立 .session-tools-screen 滑入/滑出并保留底层列表滚动位置（仅针对手机端，不影响 PC 多标签页）。
  // 用户要求手机端从子代理列表进入子代理详情时不得先隐藏列表露出下层主会话：保留 z-index:200 的列表页作入场底衬（置 inert + aria-hidden 禁用交互），
  // 等待详情页（z-index:201）220ms 滑入结束后再隐藏（280ms 兜底覆盖首帧调度抖动，减少动效时立即隐藏）。
  // 用户要求（2026-12-09）：从子代理列表退回主会话时统一播放 165ms（220ms 弹入的 75%，不低于 150ms）右滑退出动画；
  // 若当前处于挂起不可见态则直接同步销毁，不播多余退场动画。
  const handleMobileClose = useCallback(() => {
    if (!activeScopeKey || !activeTab) {
      if (activeScopeKey) store.getState().setPanelOpen(false, activeScopeKey);
      return;
    }
    const parentByKind: Partial<Record<ReaderTab["kind"], ReaderTab["kind"]>> = {
      file: "files",
      "html-preview": "files",
      diff: "changes",
      subagent: "subagents",
      task: "records",
    };
    const parentKind = parentByKind[activeTab.kind];
    if (parentKind) {
      const parentTab = sessionTabs.find(item => item.kind === parentKind);
      if (parentTab) {
        store.getState().selectTab(parentTab.id, activeScopeKey);
        return;
      }
    }
    store.getState().setPanelOpen(false, activeScopeKey);
  }, [activeScopeKey, activeTab, sessionTabs, store]);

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

  const effectiveMaxWidth = maxAvailableWidth ? Math.max(READER_MIN_WIDTH, Math.min(READER_MAX_WIDTH, Math.floor(maxAvailableWidth))) : READER_MAX_WIDTH;
  const isDesktopVisible = !effectiveIsMobile && (sessionOpen || panelSnapshot.isTransitioning);
  const lockedInnerWidth = panelSnapshot.lockedInnerWidthPx ?? sessionWidth;
  const shouldRenderSideMenu = showSideSessionMenu ?? Boolean(sideMenuSnapshot);

  const renderDispatchedView = (scopeKey: string, tab: ReaderTab, visible = true) => (
    <ReaderTabContentDispatcher
      store={store}
      scopeKey={scopeKey}
      tab={tab}
      visible={visible}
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
      <aside
        aria-label="工作区阅读面板"
        data-workspace-reader="desktop"
        data-scope-key={activeScopeKey ?? ""}
        data-open={sessionOpen && !effectiveIsMobile ? "true" : "false"}
        data-phase={panelSnapshot.phase}
        data-anchor-token={panelSnapshot.anchorToken ?? ""}
        hidden={!isDesktopVisible}
        onKeyDown={handleDesktopAsideKeyDown}
        onTransitionEnd={event => {
          if (event.target === event.currentTarget && event.propertyName === "transform") {
            completePanelTransition();
          }
        }}
        style={{
          width: isDesktopVisible ? `${sessionWidth}px` : "0px",
          transform: panelSnapshot.styles.transform,
          opacity: panelSnapshot.styles.opacity,
          transitionProperty: panelSnapshot.styles.transitionProperty,
          transitionDuration: panelSnapshot.styles.transitionDuration,
          transitionTimingFunction: panelSnapshot.styles.transitionTimingFunction,
          transformOrigin: panelSnapshot.styles.transformOrigin,
          willChange: panelSnapshot.styles.willChange,
        }}
        className={cn(
          "workspace-reader relative flex h-full shrink-0 flex-row border-l border-line bg-bg text-fg",
          !isDesktopVisible && "pointer-events-none overflow-hidden border-l-0",
          className,
        )}
      >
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
          className="elves-focus-ring group absolute inset-y-0 -left-1.5 z-10 flex w-3 cursor-col-resize items-center justify-center touch-none select-none"
        >
          <span
            aria-hidden="true"
            className={cn(
              "h-full w-[2px] rounded-full transition-colors duration-150",
              isResizing ? "bg-accent-solid" : "bg-transparent group-hover:bg-accent-solid/60 group-focus-visible:bg-accent-solid",
            )}
          />
        </div>

        <div style={{ width: `${lockedInnerWidth}px` }} className="flex h-full min-h-0 min-w-0 flex-1 flex-col">
          {activeScopeKey ? (
            <ReaderTabBar
              scopeKey={activeScopeKey}
              tabs={sessionTabs}
              activeTabId={activeTabId}
              tabBarScrollLeft={activeSession?.tabBarScrollLeft ?? 0}
              isDesktopClient={isDesktopClient}
              isAndroidContainer={isAndroidContainer}
              onSelectTab={tabId => store.getState().selectTab(tabId, activeScopeKey)}
              onCloseTab={tabId => store.getState().closeTab(tabId, activeScopeKey)}
              onCloseOtherTabs={tabId => store.getState().closeOtherTabs(tabId, activeScopeKey)}
              onCloseTabsToLeft={tabId => store.getState().closeTabsToLeft(tabId, activeScopeKey)}
              onCloseTabsToRight={tabId => store.getState().closeTabsToRight(tabId, activeScopeKey)}
              onCloseAllTabs={() => store.getState().closeAllTabs(activeScopeKey)}
              onHidePanel={() => store.getState().setPanelOpen(false, activeScopeKey)}
              onScrollLeftChange={scrollLeft => store.getState().setTabBarScrollLeft(scrollLeft, activeScopeKey)}
              onOpenListTab={kind => store.getState().openTab({ kind }, activeScopeKey)}
              onOpenLauncher={
                showLauncherButton
                  ? () => store.getState().openTab({ kind: "launcher", launcherData: launcherCapabilities ?? null }, activeScopeKey)
                  : undefined
              }
              headerExtra={
                shouldRenderSideMenu ? (
                  <SideSessionMenu
                    snapshot={sideMenuSnapshot}
                    connected={sideMenuConnected}
                    readOnly={sideMenuReadOnly}
                    isDesktopClient={isDesktopClient}
                    isAndroidContainer={isAndroidContainer}
                    onOpenFiles={() => store.getState().openTab({ kind: "files" }, activeScopeKey)}
                    onOpenChanges={() => store.getState().openTab({ kind: "changes" }, activeScopeKey)}
                    onOpenTaskRecords={() => store.getState().openTab({ kind: "records" }, activeScopeKey)}
                    onOpenTask={task => openTaskInScope(activeScopeKey, task)}
                    onOpenSubagent={agent => openSubagentInScope(activeScopeKey, agent)}
                    onOpenSubagentsList={() => store.getState().openTab({ kind: "subagents" }, activeScopeKey)}
                    onOpenSideThread={side => openSideInScope(activeScopeKey, side)}
                    onCreateSideThread={onCreateSideThread}
                    onRenameSideThread={onRenameSideThread}
                    onCloseSideThread={onCloseSideThread}
                  />
                ) : undefined
              }
            />
          ) : null}

          <div className="relative flex min-h-0 flex-1 flex-col overflow-hidden">
            {activeScopeKey && activeTab && activeTab.kind !== "html-preview" && activeTab.kind !== "side" && activeTab.kind !== "subagent" ? (
              <div className="flex min-h-0 flex-1 flex-col">{renderDispatchedView(activeScopeKey, activeTab, isDesktopVisible && sessionOpen)}</div>
            ) : !activeTab && isDesktopVisible && activeScopeKey ? (
              // 用户要求打开空标签面板时默认展示“新建标签”功能入口，不再显示“暂无打开的标签页”空占位；
              // 复用既有 launcher 标签页，选择入口时自动原位替换，不触发读取、终端或会话创建。
              <LauncherTabView capabilities={launcherCapabilities} onChooseAction={action => handleLauncherAction(activeScopeKey, null, action)} />
            ) : null}

            {/* 隐藏保活同文档侧边会话与子智能体层：切标签、收起面板或切主会话仅隐藏并同步 visible，不卸载不丢草稿与滚动位置 */}
            {!effectiveIsMobile
              ? keptAliveSessionTabs.map(({ scopeKey: ownerScopeKey, tab }) => {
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
                })
              : null}

            {/* 隐藏保活 HTML 安全沙盒层：仅桌面态挂载（移动端交由 MobileScreen 独占渲染，杜绝双 iframe 重复执行脚本） */}
            {!effectiveIsMobile
              ? keptAliveHtmlTabs.map(({ scopeKey: ownerScopeKey, tab }) => {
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
                })
              : null}
          </div>
        </div>
      </aside>

      {effectiveIsMobile ? (
        <MobileScreen
          open={Boolean(
            activeScopeKey && sessionOpen && activeTab && activeTab.kind !== "side" && activeTab.kind !== "subagent" && activeTab.kind !== "side-creation",
          )}
          onClose={handleMobileClose}
          title={activeTab?.kind === "task" ? "任务详情" : (activeTab?.title ?? "工作区")}
          subtitle={activeTab?.kind === "task" ? undefined : activeTab?.path || undefined}
          backLabel="返回"
          headerActions={
            activeScopeKey && activeTab ? (
              <Button
                variant="ghost"
                size="sm"
                iconOnly
                aria-label="关闭当前页"
                title="关闭"
                onClick={() => store.getState().closeTab(activeTab.id, activeScopeKey)}
                className="h-8 w-8 min-h-8 min-w-8"
              >
                <Icon name="close" size={16} />
              </Button>
            ) : undefined
          }
          bodyClassName="overflow-hidden"
        >
          {activeScopeKey && activeTab ? (
            activeTab.kind === "html-preview" ? (
              <HtmlPreviewView
                tab={activeTab}
                onOpenSource={filePath =>
                  openFileInScope(activeScopeKey, filePath, null, { sourceThreadId: activeTab.sourceThreadId, sourceProjectId: activeTab.sourceProjectId })
                }
                onOpenExternal={onOpenExternalHtml}
                onReload={onLoadHtmlPreview ? () => void loadTabData(activeScopeKey, activeTab, { force: true }) : undefined}
                onClose={() => store.getState().closeTab(activeTab.id, activeScopeKey)}
              />
            ) : (
              renderDispatchedView(activeScopeKey, activeTab)
            )
          ) : null}
        </MobileScreen>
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
