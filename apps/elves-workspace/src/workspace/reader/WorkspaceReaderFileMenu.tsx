import { type ContextMenuPoint, cn } from "@elves/ui";
import { type ReactNode, memo } from "react";
import { loadWorkspaceDirectoryChildren } from "../runtime/readerController";
import { WorkspaceErrorBoundary } from "../WorkspaceErrorBoundary";
import { HtmlPreviewView } from "./ReaderContentViews";
import { type ReaderSessionSlotContext, SessionSlotView } from "./ReaderExtensionViews";
import { ReaderFileContextMenu, type useOpenInAppsPrefetch } from "./ReaderFileContextMenu";
import { revealPathInFilesTab } from "./ReaderListViewsParts";
import type { OpenInAppTarget, ReaderChangeEntry, ReaderFileContextTarget, ReaderStoreHook, ReaderTab } from "./readerStore";

// 阶段 3.7（空载热点 #4）：无侧边/子智能体会话标签时跳过重渲染，避免 E9 推栏滑入期 loadTabData 触发无关层重算。
export const KeepAliveSessionTabLayer = memo(
  function KeepAliveSessionTabLayer(props: {
    readonly tabs: ReadonlyArray<{ readonly scopeKey: string; readonly tab: ReaderTab; readonly deferContentMount?: boolean }>;
    readonly isDesktopVisible: boolean;
    readonly sessionOpen: boolean;
    readonly activeScopeKey: string | null;
    readonly activeTabId: string | null | undefined;
    readonly storeAuthEpoch: number;
    readonly onOpenFileFromSlot: (
      ownerScopeKey: string,
      tab: ReaderTab,
      authEpoch: number,
      active: boolean,
      filePath: string,
      line?: number | null,
      sourceProjectId?: string,
    ) => void;
    readonly renderSideSession?: (context: ReaderSessionSlotContext) => ReactNode;
    readonly renderSubagent?: (context: ReaderSessionSlotContext) => ReactNode;
    readonly onCloseTab?: (scopeKey: string, tabId: string) => void;
  }) {
    return (
      <>
        {props.tabs.map(({ scopeKey: ownerScopeKey, tab, deferContentMount = false }) => {
          const isCurrentPaneVisible = !deferContentMount && props.isDesktopVisible && ownerScopeKey === props.activeScopeKey && tab.id === props.activeTabId;
          const isCurrentPaneActive = props.sessionOpen && ownerScopeKey === props.activeScopeKey && tab.id === props.activeTabId;
          return (
            <div
              key={`${ownerScopeKey}::${tab.id}`}
              data-session-keepalive-scope={ownerScopeKey}
              data-session-keepalive-tab={tab.id}
              data-keepalive-visible={isCurrentPaneVisible ? "true" : "false"}
              hidden={!isCurrentPaneVisible}
              aria-hidden={!isCurrentPaneVisible ? "true" : undefined}
              inert={!isCurrentPaneVisible}
              // 切到别的标签或面板收起动画结束后（!isCurrentPaneVisible）使用 display: none（hidden）彻底退出排版，避免推栏期间隐藏侧边会话参与重排；
              // 收起滑出动画期间 isCurrentPaneVisible 仍为 true 保留原画面，切回激活时先恢复显示再由保活槽同步恢复阅读位置。
              className={cn(
                "min-h-0 flex-1 flex-col",
                isCurrentPaneVisible ? "relative flex" : "pointer-events-none absolute inset-0 -z-10 hidden contain-layout",
              )}
            >
              {/* 单标签错误边界：隔离侧边会话/子智能体渲染异常，防止击穿整页导致主会话白屏 */}
              <WorkspaceErrorBoundary
                resetKey={`${ownerScopeKey}::${tab.id}::${tab.threadId ?? ""}`}
                scopeLabel={`reader-session:${tab.kind}`}
                title={tab.kind === "side" ? "侧边会话渲染异常" : "子智能体渲染异常"}
                description="当前标签页遇到未预期的渲染错误，主会话与其他标签未受影响。可点击重新加载恢复。"
                onClose={props.onCloseTab ? () => props.onCloseTab?.(ownerScopeKey, tab.id) : undefined}
                closeLabel="关闭标签"
              >
                <SessionSlotView
                  tab={tab}
                  scopeKey={ownerScopeKey}
                  visible={isCurrentPaneActive}
                  contentVisible={isCurrentPaneVisible}
                  deferContentMount={deferContentMount}
                  onOpenFile={(filePath, line, sourceProjectId) =>
                    props.onOpenFileFromSlot(ownerScopeKey, tab, props.storeAuthEpoch, isCurrentPaneActive, filePath, line, sourceProjectId)
                  }
                  renderSideSession={props.renderSideSession}
                  renderSubagent={props.renderSubagent}
                />
              </WorkspaceErrorBoundary>
            </div>
          );
        })}
      </>
    );
  },
  (prev, next) => prev.tabs.length === 0 && next.tabs.length === 0,
);

export function renderWorkspaceReaderMobileHtmlPreview(params: {
  readonly scopeKey: string;
  readonly tab: ReaderTab;
  readonly onSwitchToSource: (scopeKey: string, tab: ReaderTab) => void;
  readonly onOpenExternalHtml?: (
    path: string,
    previewUrl?: string,
    source?: { readonly sourceThreadId?: string | null; readonly sourceProjectId?: string | null },
  ) => void;
  readonly onReload?: (scopeKey: string, tab: ReaderTab) => void;
  readonly onClose: (scopeKey: string, tabId: string) => void;
}) {
  return (
    <HtmlPreviewView
      tab={params.tab}
      visible
      hideDetailHeader
      showCloseButton={false}
      onOpenSource={() => {
        params.onSwitchToSource(params.scopeKey, params.tab);
      }}
      onOpenExternal={
        params.onOpenExternalHtml
          ? (filePath, previewUrl) =>
              params.onOpenExternalHtml?.(filePath, previewUrl, {
                sourceThreadId: params.tab.sourceThreadId,
                sourceProjectId: params.tab.sourceProjectId,
              })
          : undefined
      }
      onReload={params.onReload ? () => params.onReload?.(params.scopeKey, params.tab) : undefined}
      onClose={() => params.onClose(params.scopeKey, params.tab.id)}
    />
  );
}

export interface WorkspaceReaderFileMenuProps {
  readonly open: boolean;
  readonly point: ContextMenuPoint | null;
  readonly target: ReaderFileContextTarget | null;
  readonly onClose: () => void;
  readonly store: ReaderStoreHook;
  readonly activeScopeKey: string | null;
  readonly activeTabId: string | null;
  readonly isDesktopClient: boolean;
  readonly isAndroidContainer: boolean;
  readonly allowHtmlPreview: boolean;
  readonly readOnly: boolean;
  readonly openInApps?: readonly OpenInAppTarget[];
  readonly openInPrefetch: ReturnType<typeof useOpenInAppsPrefetch>;
  readonly isMobileScreenOpen: boolean;
  readonly resolveAbsolutePath?: (target: ReaderFileContextTarget) => string | null;
  readonly openDiffInScope: (
    scopeKey: string,
    entry: ReaderChangeEntry,
    source?: { readonly sourceThreadId?: string; readonly sourceProjectId?: string; readonly mobileParentTabId?: string | null },
  ) => void;
  readonly openFileInScope: (
    scopeKey: string,
    path: string,
    line?: number | null,
    source?: { readonly sourceThreadId?: string; readonly sourceProjectId?: string; readonly mobileParentTabId?: string | null },
  ) => void;
  readonly openHtmlPreviewInScope: (
    scopeKey: string,
    path: string,
    source?: { readonly sourceThreadId?: string; readonly sourceProjectId?: string; readonly mobileParentTabId?: string | null },
  ) => void;
  readonly onOpenBrowser?: (target: ReaderFileContextTarget) => void;
  readonly onOpenIndependentWindow?: (target: ReaderFileContextTarget) => void;
  readonly onOpenInApp?: (target: ReaderFileContextTarget, app: OpenInAppTarget) => void;
  readonly onRevealInFolder?: (target: ReaderFileContextTarget) => void;
  readonly onQuoteFileTarget?: (target: ReaderFileContextTarget & { readonly inMobileFullScreen?: boolean }) => void;
  readonly onCopyText?: (value: string) => void;
}

// 阶段 3.7（空载热点 #4）：右键菜单关闭态跳过重渲染，避免普通标签加载期间带动 ContextMenu 子树 4 组件重算。
export const WorkspaceReaderFileMenu = memo(
  function WorkspaceReaderFileMenu(props: WorkspaceReaderFileMenuProps) {
    const { activeScopeKey, activeTabId, store, openInPrefetch, onClose } = props;
    return (
      <ReaderFileContextMenu
        open={props.open}
        anchorPoint={props.point}
        target={props.target}
        onOpenChange={nextOpen => {
          if (!nextOpen) onClose();
        }}
        isDesktopClient={props.isDesktopClient}
        isAndroidContainer={props.isAndroidContainer}
        allowHtmlPreview={props.allowHtmlPreview}
        readOnly={props.readOnly}
        openInApps={props.openInApps}
        openInAppsEntry={openInPrefetch.getEntry(props.target)}
        resolveAbsolutePath={props.resolveAbsolutePath}
        onOpenInRightTab={target => {
          if (!activeScopeKey) return;
          const src = {
            sourceThreadId: target.sourceThreadId,
            sourceProjectId: target.sourceProjectId,
            mobileParentTabId: activeTabId ?? null,
          };
          if (target.kind === "change" && target.changeEntry) props.openDiffInScope(activeScopeKey, target.changeEntry, src);
          else props.openFileInScope(activeScopeKey, target.path, null, src);
        }}
        onOpenHtmlPreview={target => {
          if (!activeScopeKey) return;
          props.openHtmlPreviewInScope(activeScopeKey, target.path, {
            sourceThreadId: target.sourceThreadId,
            sourceProjectId: target.sourceProjectId,
            mobileParentTabId: activeTabId ?? null,
          });
        }}
        onOpenBrowser={props.onOpenBrowser}
        onOpenIndependentWindow={props.onOpenIndependentWindow}
        onOpenInApp={props.onOpenInApp}
        onRetryOpenInApps={target => openInPrefetch.loadNow(target, { force: true })}
        onRevealInFolder={props.onRevealInFolder}
        onRevealInTree={target => {
          if (!activeScopeKey || !target.revealTabId) return;
          const targetTab = store.getState().sessions[activeScopeKey]?.tabs.find((t: ReaderTab) => t.id === target.revealTabId);
          if (!targetTab || targetTab.kind !== "files") return;
          revealPathInFilesTab({
            store,
            scopeKey: activeScopeKey,
            tab: targetTab,
            targetPath: target.path,
            isDirectory: target.kind === "directory",
            loadDirChildren: loadWorkspaceDirectoryChildren,
          });
        }}
        onQuoteTarget={props.onQuoteFileTarget ? target => props.onQuoteFileTarget?.({ ...target, inMobileFullScreen: props.isMobileScreenOpen }) : undefined}
        onCopyText={props.onCopyText}
      />
    );
  },
  (prev, next) => !prev.open && !next.open,
);
