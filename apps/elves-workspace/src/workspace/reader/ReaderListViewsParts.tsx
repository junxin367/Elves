import { Badge, Button, FileIcon, StateBlock, StateStage, cn } from "@elves/ui";
import { type MouseEvent, useCallback, useEffect, useRef } from "react";
import { type WorkspaceRowContextGestureController, createWorkspaceRowContextGesture } from "../runtime/readerController";
import {
  type ReaderChangeEntry,
  type ReaderFileContextTarget,
  type ReaderTab,
  displayWorkspaceName,
  displayWorkspacePath,
  formatChangeStatusMeta,
  splitChangePathParts,
} from "./readerStore";

/*
 * 工作区列表视图（ReaderListViews）拆分的子组件与共享钩子：
 * - useWorkspaceRowGesture / useRestoredScrollTop：行手势与滚动恢复；
 * - FilesTreeCacheErrorBanner：按 6072e9be6 恢复（LP-0763），已有目录缓存时刷新失败标红显示「正在显示上次内容：…」+「重试」按钮；
 * - FilesTreeHtmlQuickActions / FilesTreeEmptyOrErrorState / ChangesListEmptyOrErrorState / ChangesSectionItemButton：纯展示拆分，控制单文件行数 <= 900 行。
 */

export function useWorkspaceRowGesture(callbacks: {
  readonly onItemContextMenu?: (event: MouseEvent<HTMLElement>, target: ReaderFileContextTarget) => void;
  readonly onItemHoverPrefetch?: (target: ReaderFileContextTarget) => void;
  readonly onItemImmediatePrefetch?: (target: ReaderFileContextTarget) => void;
  readonly onItemHoverCancel?: () => void;
}): WorkspaceRowContextGestureController {
  const ref = useRef<WorkspaceRowContextGestureController | null>(null);
  if (!ref.current) ref.current = createWorkspaceRowContextGesture(callbacks);
  ref.current.syncCallbacks(callbacks);
  useEffect(() => () => ref.current?.dispose(), []);
  return ref.current;
}

export function useRestoredScrollTop(tabId: string, scrollTop: number, onScrollTopChange: (nextScrollTop: number) => void) {
  const ref = useRef<HTMLDivElement | null>(null);
  const lastTabIdRef = useRef<string | null>(null);

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    if (lastTabIdRef.current !== tabId) {
      el.scrollTop = scrollTop;
      lastTabIdRef.current = tabId;
    }
  }, [tabId, scrollTop]);

  const handleScroll = useCallback(() => {
    const el = ref.current;
    if (!el) return;
    onScrollTopChange(el.scrollTop);
  }, [onScrollTopChange]);

  return { ref, handleScroll };
}

/**
 * 按 6072e9be6 恢复（LP-0763）：旧位置 assets/harness/session-files.js:1613-1623，
 * 已有文件列表缓存时刷新目录失败（非 401/403/404/409/422），保留上次列表并在状态栏标红提示「正在显示上次内容：…」与「重试」按钮。
 */
export function FilesTreeCacheErrorBanner({ errorMessage, onRefresh }: { readonly errorMessage: string; readonly onRefresh?: () => void }) {
  return (
    <div
      role="status"
      data-files-cache-notice="true"
      className="session-tools-status session-tools-cache-note flex shrink-0 items-center justify-between gap-2 border-b border-line bg-side/50 px-3 py-1 text-[length:var(--control-font-size-sm,12px)] text-danger-text"
    >
      <span className="min-w-0 flex-1 truncate">{errorMessage}</span>
      {onRefresh ? (
        <Button variant="ghost" size="sm" compact onClick={onRefresh} className="shrink-0 text-danger-text">
          重试
        </Button>
      ) : null}
    </div>
  );
}

export function FilesTreeHtmlQuickActions({
  nodeName,
  normalizedPath,
  onOpenFile,
  onOpenHtmlPreview,
}: {
  readonly nodeName: string;
  readonly normalizedPath: string;
  readonly onOpenFile: (path: string, line?: number | null, preferSource?: boolean) => void;
  readonly onOpenHtmlPreview: (path: string) => void;
}) {
  return (
    <div className="pointer-events-none absolute top-1/2 right-1.5 flex shrink-0 -translate-y-1/2 items-center gap-1 rounded-[4px] bg-hover pl-1 opacity-0 transition-opacity duration-150 group-hover:pointer-events-auto group-hover:opacity-100 group-focus-within:pointer-events-auto group-focus-within:opacity-100">
      <Button
        variant="ghost"
        size="sm"
        compact
        aria-label={`查看源码：${nodeName}`}
        onClick={() => onOpenFile(normalizedPath, null, true)}
        className="h-6 min-h-6 min-w-0 px-1.5"
      >
        源码
      </Button>
      <Button
        variant="secondary"
        size="sm"
        compact
        aria-label={`预览：${nodeName}`}
        onClick={() => onOpenHtmlPreview(normalizedPath)}
        className="h-6 min-h-6 min-w-0 px-1.5"
      >
        预览
      </Button>
    </div>
  );
}

export function FilesTreeEmptyOrErrorState({
  tab,
  entriesCount,
  usingRemoteMatches,
  onRefresh,
  onClearFilter,
}: {
  readonly tab: ReaderTab;
  readonly entriesCount: number;
  readonly usingRemoteMatches: boolean;
  readonly onRefresh?: () => void;
  readonly onClearFilter: () => void;
}) {
  if (tab.loadState === "loading" && entriesCount === 0 && !usingRemoteMatches) {
    return (
      <StateStage className="px-4">
        <StateBlock kind="loading" title="正在读取项目文件…" />
      </StateStage>
    );
  }
  if (tab.loadState === "error" && entriesCount === 0 && !usingRemoteMatches) {
    return (
      <StateStage className="px-4">
        <StateBlock
          kind="error"
          title="无法读取项目文件"
          description={tab.errorMessage || "请检查当前会话或项目目录是否可用。"}
          actions={
            onRefresh ? (
              <Button variant="secondary" size="sm" onClick={onRefresh}>
                重试
              </Button>
            ) : undefined
          }
        />
      </StateStage>
    );
  }
  if (entriesCount === 0 && !usingRemoteMatches) {
    return (
      <StateStage className="px-4">
        <StateBlock kind="empty" title="当前工作区暂无可浏览文件" description="请先选择有效会话或项目目录。" />
      </StateStage>
    );
  }
  // 按 6072e9be6 恢复（LP-0763）：旧位置 assets/harness/session-files.js:1635，搜索无匹配文案「没有匹配的文件。」
  return (
    <StateStage className="px-4">
      <StateBlock
        kind="no-results"
        title="没有匹配的文件。"
        description={`未找到包含「${tab.filterQuery.trim()}」的路径。`}
        actions={
          <Button variant="secondary" size="sm" onClick={onClearFilter}>
            清除筛选
          </Button>
        }
      />
    </StateStage>
  );
}

export function ChangesSectionItemButton({
  item,
  directoryLine,
  useRepoHeader,
  sourceThreadId,
  sourceProjectId,
  rowGesture,
  onOpenDiff,
  onItemHoverPrefetch,
  onItemHoverCancel,
}: {
  readonly item: ReaderChangeEntry;
  readonly directoryLine: string;
  readonly useRepoHeader: boolean;
  readonly sourceThreadId?: string;
  readonly sourceProjectId?: string;
  readonly rowGesture: WorkspaceRowContextGestureController;
  readonly onOpenDiff: (entry: ReaderChangeEntry) => void;
  readonly onItemHoverPrefetch?: (target: ReaderFileContextTarget) => void;
  readonly onItemHoverCancel?: () => void;
}) {
  const { fileName } = splitChangePathParts(item.path);
  const displayedItemPath = displayWorkspacePath(item.repository ? `${item.repository}/${item.path}` : item.path);
  const statusMeta = formatChangeStatusMeta(item.status);
  const ctxTarget: ReaderFileContextTarget = {
    kind: "change",
    path: item.path,
    repository: item.repository,
    section: item.section,
    status: item.status,
    sourceThreadId,
    sourceProjectId,
    changeEntry: item,
  };

  return (
    <button
      type="button"
      aria-label={displayedItemPath}
      title={item.oldPath ? `${displayWorkspacePath(item.oldPath)} → ${displayedItemPath}` : displayedItemPath}
      onClick={event => {
        if (rowGesture.shouldSuppressClick(ctxTarget)) {
          event.preventDefault();
          event.stopPropagation();
          return;
        }
        onOpenDiff(item);
      }}
      onContextMenu={event => rowGesture.onContextMenu(event, ctxTarget)}
      onKeyDown={event => rowGesture.onKeyDown(event, ctxTarget)}
      onPointerDown={event => rowGesture.onPointerDown(event, ctxTarget, true)}
      onPointerMove={rowGesture.onPointerMove}
      onPointerUp={rowGesture.onPointerUp}
      onPointerCancel={rowGesture.onPointerCancel}
      onPointerEnter={event => {
        if (event.pointerType === "mouse") onItemHoverPrefetch?.(ctxTarget);
      }}
      onPointerLeave={() => onItemHoverCancel?.()}
      className={cn(
        "elves-focus-ring flex w-full items-center justify-between gap-2 border-0 bg-transparent px-3 py-1.5 text-left",
        "cursor-pointer transition-colors duration-150 hover:bg-hover",
      )}
    >
      <div className="flex min-w-0 flex-1 flex-col">
        <div className="flex min-w-0 items-center gap-1.5">
          <FileIcon path={item.path} />
          <span className="truncate text-[0.92857rem] font-medium text-fg">{displayWorkspaceName(fileName || item.path)}</span>
          {!useRepoHeader && item.repository ? (
            <Badge variant="neutral" size="sm">
              {item.repository}
            </Badge>
          ) : null}
        </div>
        {directoryLine ? <span className="truncate text-[0.78571rem] text-muted">{directoryLine}</span> : null}
      </div>

      <div className="flex shrink-0 items-center gap-2">
        {typeof item.additions === "number" || typeof item.deletions === "number" ? (
          <span className="inline-flex items-center gap-1 font-mono text-[0.78571rem] tabular-nums">
            {typeof item.additions === "number" && item.additions > 0 ? <span className="text-success-text">+{item.additions}</span> : null}
            {typeof item.deletions === "number" && item.deletions > 0 ? <span className="text-danger-text">-{item.deletions}</span> : null}
          </span>
        ) : null}
        <Badge variant={statusMeta.variant} size="sm">
          {statusMeta.badgeText}
        </Badge>
      </div>
    </button>
  );
}

export function ChangesListEmptyOrErrorState({
  tab,
  entriesCount,
  repoGroupCount,
  needle,
  emptyDescription,
  noResultsTitle,
  onRefresh,
  onClearFilter,
}: {
  readonly tab: ReaderTab;
  readonly entriesCount: number;
  readonly repoGroupCount: number;
  readonly needle: string;
  readonly emptyDescription: string;
  readonly noResultsTitle: string;
  readonly onRefresh?: () => void;
  readonly onClearFilter: () => void;
}) {
  if (tab.loadState === "loading" && entriesCount === 0) {
    return (
      <StateStage className="px-4">
        {/* 按 6072e9be6 恢复（LP-0779）：旧位置 assets/harness/session-tools/changes-store.js:819。 */}
        <StateBlock kind="loading" title="正在读取当前项目变更…" />
      </StateStage>
    );
  }
  if (tab.loadState === "error" && entriesCount === 0) {
    return (
      <StateStage className="px-4">
        <StateBlock
          kind="error"
          title="无法读取 Git 变更"
          description={tab.errorMessage || "当前目录可能不是 Git 仓库或访问受限。"}
          actions={
            onRefresh ? (
              <Button variant="secondary" size="sm" onClick={onRefresh}>
                重试
              </Button>
            ) : undefined
          }
        />
      </StateStage>
    );
  }
  if (entriesCount === 0 && repoGroupCount === 0) {
    return (
      <StateStage className="px-4">
        <StateBlock kind="empty" title="当前工作区没有未提交变更" description={emptyDescription} />
      </StateStage>
    );
  }
  return (
    <StateStage className="px-4">
      <StateBlock
        kind="no-results"
        title={noResultsTitle}
        description={`未找到包含「${needle}」的变更项。`}
        actions={
          <Button variant="secondary" size="sm" onClick={onClearFilter}>
            清除筛选
          </Button>
        }
      />
    </StateStage>
  );
}
