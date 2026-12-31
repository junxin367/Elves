import { cn } from "@elves/ui";
import { type MouseEvent, type ReactNode, memo, useLayoutEffect, useRef } from "react";
import type { DiffSelectionQuotePayload } from "../../engines/diff";
import { WorkspaceErrorBoundary } from "../WorkspaceErrorBoundary";
import {
  type ReaderTargetIdentity,
  loadWorkspaceDirectoryChildren,
  peekWorkspaceProjectSearchCache,
  searchWorkspaceProjectFiles,
} from "../runtime/readerController";
import { ChangesListView, DiffDetailView, FileDetailView, FilesTreeView, HtmlPreviewView, type ReaderCodeQuotePayload } from "./ReaderContentViews";
import { revealPathInFilesTab } from "./ReaderListViewsParts";
import { hasDiffWrapPreference, readDiffWrapPreference, writeDiffWrapPreference } from "./changesModels";
import {
  type LauncherActionId,
  LauncherTabView,
  type ReaderSessionSlotContext,
  SessionSlotView,
  SideCreationStatusView,
  SubagentsListView,
  TaskDetailView,
  TaskRecordsListView,
} from "./ReaderExtensionViews";
import type {
  ReaderBackgroundTaskItem,
  ReaderChangeEntry,
  ReaderFileContextTarget,
  ReaderFileFormatRequest,
  ReaderFileWindowRequest,
  ReaderLauncherCapabilities,
  ReaderStoreHook,
  ReaderSubagentItem,
  ReaderTab,
} from "./readerStore";

// 按 6072e9be6 恢复（LP-0281）：PC 右侧普通标签（文件/变更/详情/列表等）切标签、折叠面板或切会话时隐藏保活不卸载，
// 切回可见时在布局提交阶段精准恢复阅读容器 scrollTop（旧位置 assets/harness/session-tools/reader-tabs.js:506）。
export function KeepAliveContentTabSlot({
  scopeKey,
  tabId,
  scrollTop,
  visible,
  children,
}: {
  readonly scopeKey: string;
  readonly tabId: string;
  readonly scrollTop: number;
  readonly visible: boolean;
  readonly children: ReactNode;
}) {
  const slotRef = useRef<HTMLDivElement | null>(null);
  const wasVisibleRef = useRef(visible);

  useLayoutEffect(() => {
    const becameVisible = visible && !wasVisibleRef.current;
    wasVisibleRef.current = visible;
    if (!becameVisible || scrollTop <= 0) return;
    const host = slotRef.current;
    if (!host) return;
    const scrollTarget = host.querySelector<HTMLElement>('[role="tree"], [data-reader-scroll], .elves-pierre-diff-scroller, .overflow-auto, .overflow-y-auto');
    if (scrollTarget && scrollTarget.scrollTop !== scrollTop) {
      scrollTarget.scrollTop = scrollTop;
    }
  }, [visible, scrollTop]);

  return (
    <div
      ref={slotRef}
      data-tab-keepalive-scope={scopeKey}
      data-tab-keepalive-tab={tabId}
      data-keepalive-visible={visible ? "true" : "false"}
      hidden={!visible}
      aria-hidden={!visible ? "true" : undefined}
      inert={!visible}
      // 用户要求（阶段 3.7 / 3.7-4）：非激活保活标签彻底退布局（hidden + contain-layout，display:none），避免后台标签参与流式/推栏重排；切回可见时在 useLayoutEffect 恢复 scrollTop。
      className={cn("min-h-0 flex-1 flex-col", visible ? "relative flex" : "hidden contain-layout")}
    >
      {/* 阶段 3.7：桌面保活槽配合 MemoizedKeepAliveContentEntry 在隐藏态跳过无效重渲染，切回可见时同步恢复 scrollTop */}
      {children}
    </div>
  );
}

export interface KeepAliveContentTabEntryProps extends Omit<ReaderTabContentDispatcherProps, "visible" | "hideDetailHeader" | "onStopBackgroundTask"> {
  readonly entryKey: string;
  readonly visible: boolean;
  readonly active: boolean;
  readonly onCloseTab: (scopeKey: string, tabId: string) => void;
  readonly onStopTask?: (scopeKey: string, tab: ReaderTab, task: ReaderBackgroundTaskItem) => void;
}

const KEEP_ALIVE_DATA_KEYS: ReadonlyArray<keyof KeepAliveContentTabEntryProps> = [
  "entryKey",
  "scopeKey",
  "tab",
  "visible",
  "active",
  "store",
  "isDesktopClient",
  "isAndroidContainer",
  "connected",
  "readOnly",
  "allowHtmlPreview",
  "hasFilesLoader",
  "hasChangesLoader",
  "hasFileLoader",
  "hasDiffLoader",
  "hasSubagentsLoader",
  "hasTaskRecordsLoader",
  "hasTaskDetailLoader",
  "launcherCapabilities",
];

/** 隐藏态保活标签处于 display:none + inert，不接收交互事件；推栏开关与过渡结束时跳过后台及未变更视图重渲染。 */
export function areKeepAliveContentEntryPropsEqual(prev: KeepAliveContentTabEntryProps, next: KeepAliveContentTabEntryProps): boolean {
  for (let i = 0; i < KEEP_ALIVE_DATA_KEYS.length; i += 1) {
    const key = KEEP_ALIVE_DATA_KEYS[i]!;
    if (!Object.is(prev[key], next[key])) return false;
  }
  if (!prev.visible && !next.visible && !prev.active && !next.active) return true;
  const nextKeys = Object.keys(next) as Array<keyof KeepAliveContentTabEntryProps>;
  for (let i = 0; i < nextKeys.length; i += 1) {
    const key = nextKeys[i]!;
    if (!Object.is(prev[key], next[key])) return false;
  }
  return true;
}

function KeepAliveContentTabEntry({ entryKey, visible, active, onCloseTab, onStopTask, ...dispatcherProps }: KeepAliveContentTabEntryProps) {
  const { scopeKey, tab } = dispatcherProps;
  return (
    <KeepAliveContentTabSlot scopeKey={scopeKey} tabId={tab.id} scrollTop={tab.scrollTop} visible={visible}>
      <WorkspaceErrorBoundary
        resetKey={entryKey}
        scopeLabel={`reader-content:${tab.kind}`}
        title="标签页渲染异常"
        description="当前标签页遇到未预期的渲染错误，主会话与其他标签未受影响。可点击重新加载恢复。"
        onClose={() => onCloseTab(scopeKey, tab.id)}
        closeLabel="关闭标签"
      >
        <ReaderTabContentDispatcher
          {...dispatcherProps}
          visible={active}
          onStopBackgroundTask={onStopTask ? task => onStopTask(scopeKey, tab, task) : undefined}
        />
      </WorkspaceErrorBoundary>
    </KeepAliveContentTabSlot>
  );
}

export const MemoizedKeepAliveContentEntry = memo(KeepAliveContentTabEntry, areKeepAliveContentEntryPropsEqual);

export interface ReaderTabContentDispatcherProps {
  readonly store: ReaderStoreHook;
  readonly scopeKey: string;
  readonly tab: ReaderTab;
  readonly visible?: boolean;
  readonly hideDetailHeader?: boolean;
  readonly isDesktopClient?: boolean;
  readonly isAndroidContainer?: boolean;
  readonly connected?: boolean;
  readonly readOnly?: boolean;
  readonly allowHtmlPreview: boolean;
  readonly hasFilesLoader: boolean;
  readonly hasChangesLoader: boolean;
  readonly hasFileLoader: boolean;
  readonly hasDiffLoader: boolean;
  readonly hasSubagentsLoader: boolean;
  readonly hasTaskRecordsLoader: boolean;
  readonly hasTaskDetailLoader: boolean;
  readonly launcherCapabilities?: ReaderLauncherCapabilities | null;
  readonly onReloadTab: (
    scopeKey: string,
    tab: ReaderTab,
    options?: { readonly force?: boolean; readonly window?: ReaderFileWindowRequest; readonly format?: ReaderFileFormatRequest },
  ) => void | Promise<unknown>;
  readonly onOpenFile: (
    scopeKey: string,
    path: string,
    line?: number | null,
    source?: { sourceThreadId?: string; sourceProjectId?: string; preferSource?: boolean; mobileParentTabId?: string | null },
  ) => void;
  readonly onOpenHtmlPreview: (
    scopeKey: string,
    path: string,
    source?: { sourceThreadId?: string; sourceProjectId?: string; mobileParentTabId?: string | null },
  ) => void;
  readonly onOpenDiff: (
    scopeKey: string,
    entry: ReaderChangeEntry,
    source?: { sourceThreadId?: string; sourceProjectId?: string; mobileParentTabId?: string | null },
  ) => void;
  readonly onOpenSubagent: (scopeKey: string, agent: ReaderSubagentItem, mobileParentTabId?: string | null) => void;
  readonly onOpenTask: (scopeKey: string, task: ReaderBackgroundTaskItem, mobileParentTabId?: string | null) => void;
  readonly onLauncherAction: (scopeKey: string, launcherTabId: string, action: LauncherActionId) => void;
  readonly onToggleDir: (scopeKey: string, tab: ReaderTab, dirPath: string) => void;
  readonly onItemContextMenu: (event: MouseEvent<HTMLElement>, target: ReaderFileContextTarget) => void;
  readonly onItemHoverPrefetch: (target: ReaderFileContextTarget) => void;
  // 按 6072e9be6 恢复（LP-0263）：旧位置 assets/harness/session-files.js:110-136 & scripts/file-mentions.test.mjs:780，透传右键按下零延迟预热回调。
  readonly onItemImmediatePrefetch?: (target: ReaderFileContextTarget) => void;
  readonly onItemHoverCancel: () => void;
  readonly onOpenInDefaultApp?: (path: string) => void;
  readonly onOpenExternalHtml?: (
    path: string,
    previewUrl?: string,
    source?: { readonly sourceThreadId?: string | null; readonly sourceProjectId?: string | null },
  ) => void;
  readonly onDownloadFile?: (path: string) => void;
  readonly onCopyText?: (value: string) => void;
  readonly onCopyCode?: (code: string, language?: string) => void;
  readonly onQuoteFileCode?: (quote: ReaderCodeQuotePayload) => void;
  readonly onQuoteDiffSelection?: (quote: DiffSelectionQuotePayload | null) => void;
  readonly onStopBackgroundTask?: (task: ReaderBackgroundTaskItem) => void;
  readonly onConfirmClearSideCreation?: (requestId: string) => void;
  readonly renderSideSession?: (ctx: ReaderSessionSlotContext) => ReactNode;
  readonly renderSubagent?: (ctx: ReaderSessionSlotContext) => ReactNode;
}

/**
 * 分发渲染除 html-preview（持久化保活层）外的全部 9 类右侧工作区标签视图，
 * 透传来源归属（sourceThreadId / sourceProjectId），确保侧边会话打开文件/Diff 不误借主会话身份。
 */
export function ReaderTabContentDispatcher({
  store,
  scopeKey,
  tab,
  visible = true,
  hideDetailHeader = false,
  isDesktopClient = false,
  isAndroidContainer = false,
  connected = true,
  readOnly = false,
  allowHtmlPreview,
  hasFilesLoader,
  hasChangesLoader,
  hasFileLoader,
  hasDiffLoader,
  hasSubagentsLoader,
  hasTaskRecordsLoader,
  hasTaskDetailLoader,
  launcherCapabilities,
  onReloadTab,
  onOpenFile,
  onOpenHtmlPreview,
  onOpenDiff,
  onOpenSubagent,
  onOpenTask,
  onLauncherAction,
  onToggleDir,
  onItemContextMenu,
  onItemHoverPrefetch,
  onItemImmediatePrefetch,
  onItemHoverCancel,
  onOpenInDefaultApp,
  onOpenExternalHtml,
  onDownloadFile,
  onCopyText,
  onCopyCode,
  onQuoteFileCode,
  onQuoteDiffSelection,
  onStopBackgroundTask,
  onConfirmClearSideCreation,
  renderSideSession,
  renderSubagent,
}: ReaderTabContentDispatcherProps) {
  const inheritedSource = { sourceThreadId: tab.sourceThreadId, sourceProjectId: tab.sourceProjectId };

  switch (tab.kind) {
    case "files": {
      const searchTarget: ReaderTargetIdentity = {
        scopeKey,
        threadId: scopeKey.startsWith("thread:") ? scopeKey.slice(7) : undefined,
        projectId: scopeKey.startsWith("new:") ? scopeKey.slice(4) : undefined,
        sourceThreadId: tab.sourceThreadId,
        sourceProjectId: tab.sourceProjectId,
      };
      return (
        <FilesTreeView
          tab={tab}
          // 按 v0.1.3 基线还原（UIP-0324）：移动端由 MobileReaderOverlay 独立提供整页顶栏，透传 hideDetailHeader 避免双页头叠加。
          hideDetailHeader={hideDetailHeader}
          allowHtmlPreview={allowHtmlPreview}
          onFilterChange={query => store.getState().updateTab(tab.id, { filterQuery: query }, scopeKey)}
          onToggleIncludeIgnored={next => store.getState().updateTab(tab.id, { includeIgnored: next }, scopeKey)}
          onRevealInTree={(targetPath, isDirectory) =>
            revealPathInFilesTab({ store, scopeKey, tab, targetPath, isDirectory, loadDirChildren: loadWorkspaceDirectoryChildren })
          }
          onConsumeRevealTarget={() => store.getState().updateTab(tab.id, { revealTargetPath: null }, scopeKey)}
          // 按 6072e9be6 恢复（LP-0766）：旧位置 assets/harness/session-files.js:1766-1815,2367-2382，
          // 接入后端 POST /api/workspace/files 统一索引搜索、同 root 缓存命中与忽略层开关。
          onSearchFiles={hasFilesLoader ? (query, signal, opts) => searchWorkspaceProjectFiles(searchTarget, query, signal, opts) : undefined}
          peekCachedSearch={hasFilesLoader ? (query, opts) => peekWorkspaceProjectSearchCache(searchTarget, query, tab.filesMeta?.root, opts) : undefined}
          onToggleDir={dirPath => onToggleDir(scopeKey, tab, dirPath)}
          onOpenFile={(filePath, line, preferSource) =>
            onOpenFile(scopeKey, filePath, line, { ...inheritedSource, mobileParentTabId: tab.id, ...(preferSource ? { preferSource: true } : {}) })
          }
          onOpenHtmlPreview={filePath => onOpenHtmlPreview(scopeKey, filePath, { ...inheritedSource, mobileParentTabId: tab.id })}
          onItemContextMenu={onItemContextMenu}
          onItemHoverPrefetch={onItemHoverPrefetch}
          onItemImmediatePrefetch={onItemImmediatePrefetch}
          onItemHoverCancel={onItemHoverCancel}
          onRefresh={hasFilesLoader ? () => onReloadTab(scopeKey, tab, { force: true }) : undefined}
          onScrollTopChange={scrollTop => store.getState().setTabScrollTop(tab.id, scrollTop, scopeKey)}
        />
      );
    }
    case "changes":
      return (
        <ChangesListView
          tab={tab}
          // 按 v0.1.3 基线还原（UIP-0346）：移动端由 MobileReaderOverlay 独立提供整页顶栏，透传 hideDetailHeader 避免双页头叠加。
          hideDetailHeader={hideDetailHeader}
          onFilterChange={query => store.getState().updateTab(tab.id, { filterQuery: query }, scopeKey)}
          onOpenDiff={entry => onOpenDiff(scopeKey, entry, { ...inheritedSource, mobileParentTabId: tab.id })}
          onItemContextMenu={onItemContextMenu}
          onItemHoverPrefetch={onItemHoverPrefetch}
          onItemImmediatePrefetch={onItemImmediatePrefetch}
          onItemHoverCancel={onItemHoverCancel}
          onRefresh={hasChangesLoader ? () => onReloadTab(scopeKey, tab, { force: true }) : undefined}
          onScrollTopChange={scrollTop => store.getState().setTabScrollTop(tab.id, scrollTop, scopeKey)}
        />
      );
    case "file":
      return (
        <FileDetailView
          tab={tab}
          authEpoch={store.getState().authEpoch}
          visible={visible}
          hideDetailHeader={hideDetailHeader}
          isDesktopClient={isDesktopClient}
          isAndroidContainer={isAndroidContainer}
          allowHtmlPreview={allowHtmlPreview}
          onChangeViewMode={mode => store.getState().updateTab(tab.id, { viewMode: mode }, scopeKey)}
          onToggleWrapLines={() => store.getState().updateTab(tab.id, { wrapLines: !tab.wrapLines }, scopeKey)}
          onToggleSpreadsheetLayout={() =>
            store.getState().updateTab(tab.id, { spreadsheetLayout: (tab.spreadsheetLayout ?? "compact") === "compact" ? "original" : "compact" }, scopeKey)
          }
          onToggleLineNumbers={() => store.getState().updateTab(tab.id, { showLineNumbers: tab.showLineNumbers === false }, scopeKey)}
          onLoadTextWindow={hasFileLoader ? windowReq => onReloadTab(scopeKey, tab, { force: true, window: windowReq }) : undefined}
          onRequestFormat={hasFileLoader ? formatReq => onReloadTab(scopeKey, tab, { force: true, format: formatReq }) : undefined}
          onOpenFileLink={(filePath, line) => onOpenFile(scopeKey, filePath, line, { ...inheritedSource, mobileParentTabId: tab.id })}
          onOpenHtmlPreview={
            allowHtmlPreview ? filePath => onOpenHtmlPreview(scopeKey, filePath, { ...inheritedSource, mobileParentTabId: tab.id }) : undefined
          }
          onOpenExternalHtml={onOpenExternalHtml ? filePath => onOpenExternalHtml(filePath, undefined, inheritedSource) : undefined}
          onOpenInDefaultApp={onOpenInDefaultApp}
          onDownloadFile={onDownloadFile}
          onCopyText={onCopyText}
          onCopyCode={onCopyCode}
          onQuoteCode={onQuoteFileCode}
          // 用户要求（UI-009）：会话链接打开的目录标签页透传右键与预取回调，使目录条目复用工作区右键菜单。
          onItemContextMenu={onItemContextMenu}
          onItemHoverPrefetch={onItemHoverPrefetch}
          onItemImmediatePrefetch={onItemImmediatePrefetch}
          onItemHoverCancel={onItemHoverCancel}
          onRefresh={hasFileLoader ? () => onReloadTab(scopeKey, tab, { force: true }) : undefined}
          onScrollTopChange={scrollTop => store.getState().setTabScrollTop(tab.id, scrollTop, scopeKey)}
        />
      );
    case "diff": {
      const effectiveWrap = hasDiffWrapPreference(scopeKey) ? readDiffWrapPreference(scopeKey) : tab.wrapLines;
      const effectiveTab = tab.wrapLines === effectiveWrap ? tab : { ...tab, wrapLines: effectiveWrap };
      const handleToggleDiffWrap = () => {
        const nextWrap = !effectiveTab.wrapLines;
        writeDiffWrapPreference(scopeKey, nextWrap);
        const state = store.getState();
        const sessionTabs = state.sessions[scopeKey]?.tabs ?? [];
        // 对齐 6072e9be6 changes-views.js:68-71：自动换行偏好按作用域记忆，同步该作用域下所有 Diff 标签页
        for (const item of sessionTabs) {
          if (item.kind === "diff") {
            state.updateTab(item.id, { wrapLines: nextWrap }, scopeKey);
          }
        }
      };
      return (
        <DiffDetailView
          tab={effectiveTab}
          visible={visible}
          hideDetailHeader={hideDetailHeader}
          isDesktopClient={isDesktopClient}
          isAndroidContainer={isAndroidContainer}
          onToggleWrapLines={handleToggleDiffWrap}
          onCopyText={onCopyText}
          onQuoteSelection={onQuoteDiffSelection}
          onRefresh={hasDiffLoader ? () => onReloadTab(scopeKey, tab, { force: true }) : undefined}
        />
      );
    }
    case "launcher":
      // 按 6072e9be6 恢复（LP-0799）：旧位置 assets/harness/task-views.js:395-434，优先消费实时 launcherCapabilities，避免被打开瞬间的静态快照覆盖。
      return <LauncherTabView capabilities={launcherCapabilities ?? tab.launcherData} onChooseAction={action => onLauncherAction(scopeKey, tab.id, action)} />;
    case "subagents": {
      const subagentsThreadId = tab.sourceThreadId || (scopeKey.startsWith("thread:") ? scopeKey.slice(7) : "");
      return (
        <SubagentsListView
          tab={tab}
          // 定制要求（UIP-0359 手机连带）：移动端由 MobileReaderOverlay 独立提供整页顶栏，透传 hideDetailHeader 避免双页头与双刷新按钮叠加。
          hideDetailHeader={hideDetailHeader}
          // 按 6072e9be6 恢复（LP-0794）：旧位置 assets/harness/subagent-views.js:248-251,400-490，透传连接、子智能体能力、可见态与会话 ID 驱动离线冻结与 owned 守卫。
          connected={connected}
          visible={visible}
          subagentsEnabled={launcherCapabilities?.subagentsEnabled}
          subagentsPending={launcherCapabilities?.subagentsPending}
          subagentsCapabilityUnknown={launcherCapabilities?.subagentsCapabilityUnknown}
          threadId={subagentsThreadId}
          onOpenSubagent={agent => onOpenSubagent(scopeKey, agent, tab.id)}
          onRefresh={hasSubagentsLoader ? () => onReloadTab(scopeKey, tab, { force: true }) : undefined}
        />
      );
    }
    case "records":
      return (
        <TaskRecordsListView
          tab={tab}
          // 定制要求（UIP-0363 手机连带）：移动端由 MobileReaderOverlay 独立提供整页顶栏，透传 hideDetailHeader 避免双页头与双刷新按钮叠加。
          hideDetailHeader={hideDetailHeader}
          // 按 6072e9be6 恢复（LP-0798）：旧位置 assets/harness/task-views.js:594-642,663-670，透传 connected 与 visible 驱动断线提示与行点击 owned 守卫。
          connected={connected}
          visible={visible}
          onOpenTask={task => onOpenTask(scopeKey, task, tab.id)}
          onRefresh={hasTaskRecordsLoader ? () => onReloadTab(scopeKey, tab, { force: true }) : undefined}
        />
      );
    case "task":
      return (
        <TaskDetailView
          tab={tab}
          visible={visible}
          connected={connected}
          readOnly={readOnly}
          onStopTask={onStopBackgroundTask}
          onCopyText={onCopyText}
          onRefresh={hasTaskDetailLoader ? () => onReloadTab(scopeKey, tab, { force: true }) : undefined}
        />
      );
    case "side-creation":
      return <SideCreationStatusView tab={tab} onConfirmClear={onConfirmClearSideCreation} />;
    case "side":
    case "subagent":
      return (
        <SessionSlotView
          tab={tab}
          scopeKey={scopeKey}
          visible={visible}
          onOpenFile={(filePath, line, sourceProjectId) =>
            onOpenFile(scopeKey, filePath, line, { ...(sourceProjectId ? { sourceProjectId } : { sourceThreadId: tab.threadId }), mobileParentTabId: tab.id })
          }
          renderSideSession={renderSideSession}
          renderSubagent={renderSubagent}
        />
      );
    case "html-preview":
      return null;
  }
}

/**
 * 桌面隐藏保活 HTML 安全沙盒层：
 * - 仅桌面态挂载（移动端由 MobileReaderOverlay 独占渲染），165ms 收起过渡期保持可见不首帧瞬隐；
 * - 按 6072e9be6 恢复（LP-0347）：超出 3 槽 LRU 淘汰的隐藏标签卸载 iframe 并保留挂起占位 DOM，切回自动重建。
 */
// 阶段 3.7（空载热点 #4）：无 HTML 预览标签时跳过重渲染，避免 E9 推栏滑入期 loadTabData 触发无关层重算。
export const HtmlPreviewKeepAliveLayer = memo(
  function HtmlPreviewKeepAliveLayer({
    allHtmlPreviewTabs,
    keptAliveHtmlKeys,
    isDesktopVisible,
    activeScopeKey,
    activeTabId,
    onSwitchToSource,
    onOpenExternalHtml,
    onReloadTab,
    onCloseTab,
  }: {
    readonly allHtmlPreviewTabs: ReadonlyArray<{ readonly scopeKey: string; readonly tab: ReaderTab }>;
    readonly keptAliveHtmlKeys: ReadonlySet<string>;
    readonly isDesktopVisible: boolean;
    readonly activeScopeKey: string | null;
    readonly activeTabId: string | null;
    readonly onSwitchToSource: (scopeKey: string, tab: ReaderTab) => void;
    readonly onOpenExternalHtml?: (
      path: string,
      previewUrl?: string,
      source?: { readonly sourceThreadId?: string | null; readonly sourceProjectId?: string | null },
    ) => void;
    readonly onReloadTab?: (scopeKey: string, tab: ReaderTab) => void;
    readonly onCloseTab: (scopeKey: string, tabId: string) => void;
  }) {
    return (
      <>
        {allHtmlPreviewTabs.map(({ scopeKey: ownerScopeKey, tab }) => {
          const entryKey = `${ownerScopeKey}::${tab.id}`;
          const isKeptAlive = keptAliveHtmlKeys.has(entryKey);
          const isCurrentHtmlVisible = isDesktopVisible && ownerScopeKey === activeScopeKey && tab.id === activeTabId;
          return (
            <div
              key={entryKey}
              data-html-keepalive-scope={ownerScopeKey}
              data-html-keepalive-tab={tab.id}
              data-html-suspended={isKeptAlive ? "false" : "true"}
              data-keepalive-visible={isCurrentHtmlVisible ? "true" : "false"}
              hidden={!isCurrentHtmlVisible}
              aria-hidden={!isCurrentHtmlVisible ? "true" : undefined}
              className={cn("min-h-0 flex-1 flex-col", isCurrentHtmlVisible ? "flex" : "hidden")}
            >
              {isKeptAlive ? (
                <HtmlPreviewView
                  tab={tab}
                  visible={isCurrentHtmlVisible}
                  onOpenSource={() => onSwitchToSource(ownerScopeKey, tab)}
                  onOpenExternal={
                    onOpenExternalHtml
                      ? (filePath, previewUrl) =>
                          onOpenExternalHtml(filePath, previewUrl, { sourceThreadId: tab.sourceThreadId, sourceProjectId: tab.sourceProjectId })
                      : undefined
                  }
                  onReload={onReloadTab ? () => onReloadTab(ownerScopeKey, tab) : undefined}
                  onClose={() => onCloseTab(ownerScopeKey, tab.id)}
                />
              ) : (
                <div className="file-preview-status flex min-h-0 flex-1 items-center justify-center px-4 text-sm text-muted">
                  标签已挂起，切回时自动恢复预览…
                </div>
              )}
            </div>
          );
        })}
      </>
    );
  },
  (prev, next) => prev.allHtmlPreviewTabs.length === 0 && next.allHtmlPreviewTabs.length === 0,
);
