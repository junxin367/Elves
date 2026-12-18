import type { MouseEvent, ReactNode } from "react";
import type { DiffSelectionQuotePayload } from "../../engines/diff";
import { ChangesListView, DiffDetailView, FileDetailView, FilesTreeView, type ReaderCodeQuotePayload } from "./ReaderContentViews";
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
    source?: { sourceThreadId?: string; sourceProjectId?: string; preferSource?: boolean },
  ) => void;
  readonly onOpenHtmlPreview: (scopeKey: string, path: string, source?: { sourceThreadId?: string; sourceProjectId?: string }) => void;
  readonly onOpenDiff: (scopeKey: string, entry: ReaderChangeEntry, source?: { sourceThreadId?: string; sourceProjectId?: string }) => void;
  readonly onOpenSubagent: (scopeKey: string, agent: ReaderSubagentItem) => void;
  readonly onOpenTask: (scopeKey: string, task: ReaderBackgroundTaskItem) => void;
  readonly onLauncherAction: (scopeKey: string, launcherTabId: string, action: LauncherActionId) => void;
  readonly onToggleDir: (scopeKey: string, tab: ReaderTab, dirPath: string) => void;
  readonly onItemContextMenu: (event: MouseEvent<HTMLElement>, target: ReaderFileContextTarget) => void;
  readonly onItemHoverPrefetch: (target: ReaderFileContextTarget) => void;
  readonly onItemHoverCancel: () => void;
  readonly onOpenInDefaultApp?: (path: string) => void;
  readonly onOpenExternalHtml?: (path: string, previewUrl?: string) => void;
  readonly onDownloadFile?: (path: string) => void;
  readonly onCopyText?: (value: string) => void;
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
  onItemHoverCancel,
  onOpenInDefaultApp,
  onOpenExternalHtml,
  onDownloadFile,
  onCopyText,
  onQuoteFileCode,
  onQuoteDiffSelection,
  onStopBackgroundTask,
  onConfirmClearSideCreation,
  renderSideSession,
  renderSubagent,
}: ReaderTabContentDispatcherProps) {
  const inheritedSource = { sourceThreadId: tab.sourceThreadId, sourceProjectId: tab.sourceProjectId };

  switch (tab.kind) {
    case "files":
      return (
        <FilesTreeView
          tab={tab}
          // 按 v0.1.3 基线还原（UIP-0324）：移动端由 MobileReaderOverlay 独立提供整页顶栏，透传 hideDetailHeader 避免双页头叠加。
          hideDetailHeader={hideDetailHeader}
          allowHtmlPreview={allowHtmlPreview}
          onFilterChange={query => store.getState().updateTab(tab.id, { filterQuery: query }, scopeKey)}
          onToggleDir={dirPath => onToggleDir(scopeKey, tab, dirPath)}
          onOpenFile={(filePath, line, preferSource) =>
            onOpenFile(scopeKey, filePath, line, { ...inheritedSource, ...(preferSource ? { preferSource: true } : {}) })
          }
          onOpenHtmlPreview={filePath => onOpenHtmlPreview(scopeKey, filePath, inheritedSource)}
          onItemContextMenu={onItemContextMenu}
          onItemHoverPrefetch={onItemHoverPrefetch}
          onItemHoverCancel={onItemHoverCancel}
          onRefresh={hasFilesLoader ? () => onReloadTab(scopeKey, tab, { force: true }) : undefined}
          onScrollTopChange={scrollTop => store.getState().setTabScrollTop(tab.id, scrollTop, scopeKey)}
        />
      );
    case "changes":
      return (
        <ChangesListView
          tab={tab}
          // 按 v0.1.3 基线还原（UIP-0346）：移动端由 MobileReaderOverlay 独立提供整页顶栏，透传 hideDetailHeader 避免双页头叠加。
          hideDetailHeader={hideDetailHeader}
          onFilterChange={query => store.getState().updateTab(tab.id, { filterQuery: query }, scopeKey)}
          onOpenDiff={entry => onOpenDiff(scopeKey, entry, inheritedSource)}
          onItemContextMenu={onItemContextMenu}
          onItemHoverPrefetch={onItemHoverPrefetch}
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
          onOpenFileLink={(filePath, line) => onOpenFile(scopeKey, filePath, line, inheritedSource)}
          onOpenHtmlPreview={allowHtmlPreview ? filePath => onOpenHtmlPreview(scopeKey, filePath, inheritedSource) : undefined}
          onOpenExternalHtml={onOpenExternalHtml ? filePath => onOpenExternalHtml(filePath) : undefined}
          onOpenInDefaultApp={onOpenInDefaultApp}
          onDownloadFile={onDownloadFile}
          onCopyText={onCopyText}
          onQuoteCode={onQuoteFileCode}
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
      return <LauncherTabView capabilities={tab.launcherData ?? launcherCapabilities} onChooseAction={action => onLauncherAction(scopeKey, tab.id, action)} />;
    case "subagents":
      return (
        <SubagentsListView
          tab={tab}
          // 定制要求（UIP-0359 手机连带）：移动端由 MobileReaderOverlay 独立提供整页顶栏，透传 hideDetailHeader 避免双页头与双刷新按钮叠加。
          hideDetailHeader={hideDetailHeader}
          onOpenSubagent={agent => onOpenSubagent(scopeKey, agent)}
          onRefresh={hasSubagentsLoader ? () => onReloadTab(scopeKey, tab, { force: true }) : undefined}
        />
      );
    case "records":
      return (
        <TaskRecordsListView
          tab={tab}
          // 定制要求（UIP-0363 手机连带）：移动端由 MobileReaderOverlay 独立提供整页顶栏，透传 hideDetailHeader 避免双页头与双刷新按钮叠加。
          hideDetailHeader={hideDetailHeader}
          onOpenTask={task => onOpenTask(scopeKey, task)}
          onRefresh={hasTaskRecordsLoader ? () => onReloadTab(scopeKey, tab, { force: true }) : undefined}
        />
      );
    case "task":
      return (
        <TaskDetailView
          tab={tab}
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
            onOpenFile(scopeKey, filePath, line, sourceProjectId ? { sourceProjectId } : { sourceThreadId: tab.threadId })
          }
          renderSideSession={renderSideSession}
          renderSubagent={renderSubagent}
        />
      );
    case "html-preview":
      return null;
  }
}
