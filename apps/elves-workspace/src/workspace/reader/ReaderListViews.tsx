import { Badge, Button, FileIcon, Icon, SearchInput, Spinner, cn } from "@elves/ui";
import { useVirtualizer } from "@tanstack/react-virtual";
import { type MouseEvent, type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  type FlattenedFileTreeRow,
  type ProjectFileSearchDriver,
  type ProjectFileSearchState,
  type WorkspaceRowContextGestureController,
  createProjectFileSearchDriver,
  flattenVisibleFileTree,
} from "../runtime/readerController";
import {
  ChangesListEmptyOrErrorState,
  ChangesSectionItemButton,
  FilesTreeCacheErrorBanner,
  FilesTreeEmptyOrErrorState,
  FilesTreeHtmlQuickActions,
  useRestoredScrollTop,
  useWorkspaceRowGesture,
} from "./ReaderListViewsParts";
import { formatChangeDirectoryLine } from "./changesModels";
import { getParentDirectoryPath } from "./readerStoreHelpers";
import {
  type ChangesRepositoryGroup,
  HTML_PREVIEW_MAX_BYTES,
  type ReaderChangeEntry,
  type ReaderFileContextTarget,
  type ReaderFileEntry,
  type ReaderFilesPayload,
  type ReaderGitBranchInfo,
  type ReaderTab,
  buildChangesGroupKey,
  displayWorkspaceName,
  displayWorkspacePath,
  filterFileTree,
  formatChangesSummaryLine,
  formatFileEntryMetaLabel,
  formatGitBranchLabel,
  groupChangesByRepository,
  isHtmlFilePath,
  normalizeReaderPath,
  readChangesCollapsedState,
  resolveFileEntryRepositoryBranch,
  writeChangesCollapsedState,
} from "./readerStore";

export { type FlattenedFileTreeRow, flattenVisibleFileTree, useRestoredScrollTop };

/*
 * 工作区右侧列表类视图（files 文件树 + changes 多仓库变更列表）：
 * - FilesTreeView：基于 @tanstack/react-virtual 虚拟化可见节点，支持 2,000+ 文件 60fps 滚动、目录展开持久化与右键菜单；
 * - ChangesListView：多仓库折叠分组 + Git 分支徽章 + 增删统计 + 截断/错误提示 + 右键菜单。
 */

// 按 v0.1.3 基线还原（UIP-0328 桌面与手机连带，对齐 style.css:3487,3604-3606）：文件树目录行与文件行统一 30px 固定行高。
const FILE_TREE_ROW_HEIGHT_PX = 30;

/**
 * 文件树与目录预览条目右侧元信息（用户要求补齐文件页内容右侧信息，对齐 6072e9be6 session-files.js:1721,2040 与 features.css:966-971）：
 * - Git 子仓库目录行右侧显示紧凑真实分支胶囊（图标 10px、间距 2px、左右内边距 4px、不以仓库名兜底）；
 * - 普通文件夹显示“文件夹”，不支持预览文件显示“不支持预览”，其余文件显示按 KiB/MiB 保留 1 位小数的字节大小；
 * - 文件树与目录详情预览共用此组件，HTML 行悬停露出快捷操作时淡出避免重叠挤压。
 */
export function FileEntryTrailingMeta({ entry, className }: { readonly entry: ReaderFileEntry; readonly className?: string }) {
  const repoBranch = resolveFileEntryRepositoryBranch(entry);
  if (repoBranch) {
    return (
      <span
        title={repoBranch}
        className={cn(
          "session-files-repository ml-auto inline-flex max-w-[50%] shrink-0 items-center gap-[2px] rounded-[4px] border border-line px-[4px] py-0 font-mono text-[0.71429rem] leading-[1.3] text-muted",
          className,
        )}
      >
        <Icon name="gitBranch" size={10} className="workspace-branch-icon shrink-0" />
        <span className="truncate">{repoBranch}</span>
      </span>
    );
  }
  const metaLabel = formatFileEntryMetaLabel(entry);
  if (!metaLabel) return null;
  return (
    <span
      title={metaLabel}
      className={cn(
        "session-files-metadata ml-auto max-w-[7em] shrink-0 truncate text-right text-[0.71429rem] leading-none text-muted tabular-nums",
        className,
      )}
    >
      {metaLabel}
    </span>
  );
}

/**
 * 按 v0.1.3 基线还原（UIP-0324 / UIP-0346）：项目文件树与变更列表顶部 52px 页头。
 * 对齐 baseline-src/assets/harness/style.css:3274,3283-3311：
 * - min-h 52px、padding 6px 12px、gap 8px、1px 底边框、72% 透明底色（开启底图时 10px 模糊）；
 * - 左侧双行（gap 5px）：1rem/600 标题 + 0.71429rem 路径（--text-secondary）与带 Git 图标/边框的分支胶囊（最大占 45%，不撑高路径行）；
 * - 右侧按页面承接 32×32 无框刷新按钮（变更列表有、文件树无）。
 */
function ReaderListHeader({
  title,
  path,
  git,
  action,
}: {
  readonly title: string;
  readonly path: string;
  readonly git?: ReaderGitBranchInfo | null;
  readonly action?: ReactNode;
}) {
  const displayPath = displayWorkspacePath(path);
  const branchLabel = formatGitBranchLabel(git);
  const branchTitle = branchLabel ? (git?.branch === branchLabel ? `当前分支：${branchLabel}` : branchLabel) : "";

  return (
    <header className="session-tools-heading flex min-h-[52px] shrink-0 items-center justify-between gap-2 border-b border-line bg-[color-mix(in_srgb,var(--bg)_72%,transparent)] px-3 py-1.5 [[data-has-background=true]_&]:backdrop-blur-[10px]">
      <div className="session-tools-heading-copy flex min-w-0 flex-1 flex-col gap-[5px]">
        <h1 className="m-0 min-w-0 truncate text-[1rem] leading-[normal] font-semibold text-fg">{title}</h1>
        {/* 用户要求路径与分支清楚区分：路径和带图标、边框的分支标签使用独立元素，长文本分别省略。 */}
        <div className="session-tools-heading-location flex min-h-0 min-w-0 items-center gap-2 text-[0.71429rem] leading-[normal]">
          <span title={displayPath} className="session-tools-heading-path min-w-0 flex-[0_1_auto] truncate text-fg-secondary">
            {displayPath}
          </span>
          {branchLabel ? (
            <span
              title={branchTitle}
              aria-label={branchTitle}
              className="workspace-branch inline-flex min-w-0 max-w-[45%] flex-none items-center gap-1 rounded-[5px] border border-line bg-side px-1 py-0 align-middle whitespace-nowrap text-[length:inherit] leading-none text-fg"
            >
              <span aria-hidden="true" className="workspace-branch-icon inline-flex h-[0.75em] w-[0.75em] shrink-0 items-center justify-center text-muted">
                <Icon name="gitBranch" size="100%" className="h-full w-full" />
              </span>
              <span className="workspace-branch-label min-w-0 truncate">{branchLabel}</span>
            </span>
          ) : null}
        </div>
      </div>
      {action}
    </header>
  );
}

export interface FilesTreeViewProps {
  tab: ReaderTab;
  /** 移动端由 MobileReaderOverlay 独立渲染 48px 整页顶栏时隐藏桌面 52px 页头，避免双页头叠加 */
  hideDetailHeader?: boolean;
  allowHtmlPreview?: boolean;
  onFilterChange: (query: string) => void;
  /** 按 6072e9be6 恢复（LP-0766）：全项目后端递归搜索回调（POST /api/workspace/files 带 query）。 */
  onSearchFiles?: (query: string, signal: AbortSignal) => Promise<ReaderFilesPayload | null>;
  /** 按 6072e9be6 恢复（LP-0766）：同 root 命中本地搜索缓存，用于防抖后瞬时回填。 */
  peekCachedSearch?: (query: string) => ReaderFilesPayload | null;
  onToggleDir: (dirPath: string) => void;
  onOpenFile: (path: string, line?: number | null, preferSource?: boolean) => void;
  onOpenHtmlPreview: (path: string) => void;
  onItemContextMenu?: (event: MouseEvent<HTMLElement>, target: ReaderFileContextTarget) => void;
  onItemHoverPrefetch?: (target: ReaderFileContextTarget) => void;
  /** 按 6072e9be6 恢复（LP-0761）：右键按下/触屏按压零延迟预热回调（未传时回退 onItemHoverPrefetch）。 */
  onItemImmediatePrefetch?: (target: ReaderFileContextTarget) => void;
  onItemHoverCancel?: () => void;
  /** 按 6072e9be6 恢复（LP-0762）：非根子目录视图点击「上级目录」返回父目录（未传时走活跃控制器回退）。 */
  onNavigateParent?: (parentPath: string) => void;
  /** 按 6072e9be6 恢复（LP-0767）：展开尚未加载子项的目录时触发按需加载（未传时走活跃控制器）。 */
  onLoadDirChildren?: (dirPath: string) => Promise<unknown> | void;
  onRefresh?: () => void;
  onScrollTopChange: (scrollTop: number) => void;
}

// 按 v0.1.3 基线还原（UIP-0328 / UIP-0329 / UIP-0330 桌面与手机连带）：
// button 直接承载 role="treeitem"、aria-selected="false" 与 title，行高 30px、圆角 4px、内边距 2px 6px（每层缩进 18px）、字号 0.82143rem/1.25（11.5px/14.375px），
// 目录展开使用居中对称 SVG 箭头（chevronRight 0deg↔90deg，150ms ease），行背景/文字色过渡为 150ms ease。
const FILE_TREE_ROW_BUTTON_BASE_CLASS =
  "session-tools-file elves-focus-ring relative flex h-[30px] min-h-[30px] w-full items-center gap-1 rounded-[4px] border-0 bg-transparent py-[2px] pr-[6px] pl-[6px] text-left font-normal text-[0.82143rem] leading-[1.25] text-fg select-none [transition:background-color_var(--duration-control,150ms)_ease,color_var(--duration-control,150ms)_ease] motion-reduce:transition-none";

type FilesTreeRowActions = Pick<
  FilesTreeViewProps,
  "onToggleDir" | "onOpenFile" | "onOpenHtmlPreview" | "onItemContextMenu" | "onItemHoverPrefetch" | "onItemHoverCancel"
>;

interface FilesTreeRowProps {
  readonly flatRow: FlattenedFileTreeRow;
  readonly virtualStart: number;
  readonly virtualIndex: number;
  readonly measureElement: (node: HTMLElement | null) => void;
  readonly allowHtmlPreview: boolean;
  readonly tab: ReaderTab;
  readonly rowGesture: WorkspaceRowContextGestureController;
  readonly actions: FilesTreeRowActions;
}

function FilesTreeRow({ flatRow, virtualStart, virtualIndex, measureElement, allowHtmlPreview, tab, rowGesture, actions }: FilesTreeRowProps) {
  const { entry: node, normalizedPath, depth, expanded, rowKind, statusKind, statusText } = flatRow;
  const depthIndentStyle = depth > 0 ? { paddingLeft: `${6 + depth * 18}px` } : undefined;
  // 按 6072e9be6 恢复（LP-0767）：旧位置 assets/harness/session-files.js:1733-1739,1758-1760，渲染子目录懒加载与失败状态行。
  if (rowKind === "status") {
    return (
      <div
        role="none"
        data-index={virtualIndex}
        ref={measureElement}
        className="absolute top-0 left-0 w-full"
        style={{ transform: `translateY(${virtualStart}px)` }}
      >
        <p
          role="status"
          data-dir-status={statusKind}
          data-dir-path={node.path}
          style={depthIndentStyle}
          className={cn(
            "session-files-tree-status m-0 flex h-[30px] items-center truncate pr-2 text-[0.78571rem]",
            statusKind === "error" ? "error-text text-danger-text" : "text-muted",
          )}
        >
          {statusText || "正在读取目录…"}
        </p>
      </div>
    );
  }
  const rowTitle = displayWorkspacePath(normalizedPath);
  const ctxTarget = {
    kind: node.isDirectory ? "directory" : "file",
    path: normalizedPath,
    absolutePath: node.absolutePath,
    sourceThreadId: tab.sourceThreadId,
    sourceProjectId: tab.sourceProjectId,
    ...(typeof node.size === "number" ? { size: node.size } : {}),
  } as ReaderFileContextTarget;
  // 用户要求：超过 4 MiB 的 HTML 不走隔离预览租约，文件树点击直接以分块源码滚动加载打开。
  const htmlCapable =
    !node.isDirectory && allowHtmlPreview && isHtmlFilePath(normalizedPath) && !(typeof node.size === "number" && node.size > HTML_PREVIEW_MAX_BYTES);
  const isUnsupported = !node.isDirectory && node.kind === "unsupported";

  // 用户要求文件树中的文件与目录右键/手机长按均使用工作区上下文菜单（目录开放「引用此目录到输入框」与路径复制，不含纯文件打开项）；不支持项保持原交互。（LP-0767 按 6072e9be6 恢复）
  return (
    <div
      role="none"
      data-index={virtualIndex}
      ref={measureElement}
      className={cn("absolute top-0 left-0 w-full", htmlCapable && "group")}
      style={{ transform: `translateY(${virtualStart}px)` }}
    >
      <button
        type="button"
        role="treeitem"
        aria-level={depth + 1}
        aria-expanded={node.isDirectory ? expanded : undefined}
        aria-selected={false}
        disabled={isUnsupported}
        title={rowTitle}
        data-path={normalizedPath}
        data-depth={depth}
        onClick={event => {
          if (rowGesture.shouldSuppressClick(ctxTarget)) {
            event.preventDefault();
            event.stopPropagation();
            return;
          }
          if (node.isDirectory) actions.onToggleDir(normalizedPath);
          else if (htmlCapable) actions.onOpenHtmlPreview(normalizedPath);
          else actions.onOpenFile(normalizedPath, null, isHtmlFilePath(normalizedPath));
        }}
        onContextMenu={isUnsupported ? undefined : event => rowGesture.onContextMenu(event, ctxTarget)}
        onKeyDown={isUnsupported ? undefined : event => rowGesture.onKeyDown(event, ctxTarget)}
        onPointerDown={isUnsupported ? undefined : event => rowGesture.onPointerDown(event, ctxTarget, !node.isDirectory)}
        onPointerMove={isUnsupported ? undefined : rowGesture.onPointerMove}
        onPointerUp={isUnsupported ? undefined : rowGesture.onPointerUp}
        onPointerCancel={isUnsupported ? undefined : rowGesture.onPointerCancel}
        onPointerEnter={
          isUnsupported
            ? undefined
            : event => {
                if (event.pointerType !== "mouse") return;
                if (!node.isDirectory) actions.onItemHoverPrefetch?.(ctxTarget);
              }
        }
        onPointerLeave={isUnsupported ? undefined : () => actions.onItemHoverCancel?.()}
        style={depthIndentStyle}
        className={cn(
          FILE_TREE_ROW_BUTTON_BASE_CLASS,
          isUnsupported ? "cursor-not-allowed opacity-[0.58]" : "cursor-pointer hover:bg-hover",
          htmlCapable && "group-hover:bg-hover",
        )}
      >
        {/* 用户要求：文件夹展开时箭头须与文件夹图标及行中线水平对齐；改用几何严格居中的 SVG chevronRight（24×24 内以 12,12 对称）替代偏心文本字符「›」，旋转 90° 后零垂直偏移。 */}
        <span
          aria-hidden="true"
          data-expanded={node.isDirectory ? String(expanded) : undefined}
          className="session-files-twist inline-flex h-4 w-3 shrink-0 items-center justify-center text-muted"
        >
          {node.isDirectory ? (
            <Icon
              name="chevronRight"
              size={12}
              className={cn(
                "session-files-folder-chevron [transition:transform_var(--duration-control,150ms)_ease] motion-reduce:transition-none",
                expanded ? "[transform:rotate(90deg)]" : "[transform:rotate(0deg)]",
              )}
            />
          ) : null}
        </span>
        <span
          aria-hidden="true"
          className={cn(
            "session-files-icon inline-flex h-4 w-4 shrink-0 items-center justify-center text-muted",
            node.isDirectory && "session-files-icon-folder",
          )}
        >
          {node.isDirectory ? <FileIcon folder expanded={expanded} /> : <FileIcon path={normalizedPath} />}
        </span>
        <span className="session-tools-file-copy flex min-w-0 flex-1 flex-col">
          <strong className="session-tools-file-name truncate font-medium">{displayWorkspaceName(node.name || normalizedPath)}</strong>
        </span>
        <FileEntryTrailingMeta
          entry={node}
          className={htmlCapable ? "transition-opacity duration-150 group-hover:opacity-0 group-focus-within:opacity-0" : undefined}
        />
      </button>
      {htmlCapable ? (
        <FilesTreeHtmlQuickActions
          nodeName={node.name}
          normalizedPath={normalizedPath}
          onOpenFile={actions.onOpenFile}
          onOpenHtmlPreview={actions.onOpenHtmlPreview}
        />
      ) : null}
    </div>
  );
}

export function FilesTreeView({
  tab,
  hideDetailHeader = false,
  // 按 6072e9be6 恢复（LP-0347）：旧位置 assets/harness/session-files.js:1191，默认关闭 HTML 隔离预览。
  allowHtmlPreview = false,
  onFilterChange,
  onSearchFiles,
  peekCachedSearch,
  onToggleDir,
  onOpenFile,
  onOpenHtmlPreview,
  onItemContextMenu,
  onItemHoverPrefetch,
  onItemImmediatePrefetch,
  onItemHoverCancel,
  onNavigateParent,
  onLoadDirChildren,
  onRefresh,
  onScrollTopChange,
}: FilesTreeViewProps) {
  const { ref: scrollRef, handleScroll } = useRestoredScrollTop(tab.id, tab.scrollTop, onScrollTopChange);
  // 用户要求“文件”右键/手机长按复用会话同款右键菜单，不在此处再拼一套操作列表；
  // PC 和安卓独立窗口入口由底层按文件类型与平台自动控制。
  const rowGesture = useWorkspaceRowGesture({
    onItemContextMenu,
    onItemHoverPrefetch,
    onItemImmediatePrefetch,
    onItemHoverCancel,
  });
  const [searchState, setSearchState] = useState<ProjectFileSearchState>({ searching: false, matches: null, truncated: false, error: null });
  const [dirLoadTick, setDirLoadTick] = useState(0);
  const searchDriverRef = useRef<ProjectFileSearchDriver | null>(null);
  if (!searchDriverRef.current) searchDriverRef.current = createProjectFileSearchDriver(setSearchState);

  useEffect(() => () => searchDriverRef.current?.cancel(), [tab.id]);
  useEffect(() => searchDriverRef.current?.subscribeDirLoadState(tab.scopeKey, tab.id, () => setDirLoadTick(n => n + 1)), [tab.id, tab.scopeKey]);

  const handleFilterInputChange = useCallback(
    (nextQuery: string) => {
      onFilterChange(nextQuery);
      searchDriverRef.current?.updateQuery(nextQuery, { onSearchFiles, peekCachedSearch });
    },
    [onFilterChange, onSearchFiles, peekCachedSearch],
  );

  const entries = tab.filesData ?? [];
  const filesSubPath = tab.filesMeta?.path ?? tab.path;
  const normalizedFilesSubPath = normalizeReaderPath(filesSubPath);
  const filesHeaderPath = tab.filesMeta?.root
    ? filesSubPath
      ? `${tab.filesMeta.root}/${filesSubPath}`
      : tab.filesMeta.root
    : filesSubPath || "当前会话工作目录";
  const filteredEntries = useMemo(() => filterFileTree(entries, tab.filterQuery), [entries, tab.filterQuery]);
  const expandedSet = useMemo(() => new Set(tab.expandedDirs), [tab.expandedDirs]);
  const isFiltering = tab.filterQuery.trim().length > 0;
  const usingRemoteMatches = isFiltering && searchState.matches !== null;
  const dirLoadState = useMemo(
    () => searchDriverRef.current?.getDirLoadState(tab.scopeKey, tab.id) ?? { pending: new Set<string>(), errors: {} },
    [dirLoadTick, tab.id, tab.scopeKey],
  );
  const flatRows = useMemo<ReadonlyArray<FlattenedFileTreeRow>>(
    () =>
      usingRemoteMatches
        ? (searchState.matches ?? []).map(entry => ({ entry, normalizedPath: normalizeReaderPath(entry.path), depth: 0, expanded: false }))
        : flattenVisibleFileTree(filteredEntries, expandedSet, isFiltering, {
            pendingDirs: dirLoadState.pending,
            dirErrors: dirLoadState.errors,
            showUnloadedPlaceholder: true,
          }),
    [dirLoadState.errors, dirLoadState.pending, expandedSet, filteredEntries, isFiltering, searchState.matches, usingRemoteMatches],
  );
  useEffect(() => {
    if (isFiltering || usingRemoteMatches) return;
    for (const row of flatRows) {
      if (row.rowKind !== "status" || row.statusKind !== "loading") continue;
      const dirPath = normalizeReaderPath(row.entry.path);
      if (!dirPath || dirLoadState.pending.has(dirPath) || dirLoadState.errors[dirPath]) continue;
      if (onLoadDirChildren) void onLoadDirChildren(dirPath);
      else void searchDriverRef.current?.loadDirChildren(tab, dirPath);
    }
  }, [dirLoadState.errors, dirLoadState.pending, flatRows, isFiltering, onLoadDirChildren, tab, usingRemoteMatches]);

  const treeVirtualizer = useVirtualizer({
    count: flatRows.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: () => FILE_TREE_ROW_HEIGHT_PX,
    getItemKey: idx => flatRows[idx]?.normalizedPath ?? idx,
    overscan: 12,
  });

  const virtualTreeRows = treeVirtualizer.getVirtualItems();
  const showTree = (entries.length > 0 || usingRemoteMatches) && flatRows.length > 0;
  const visibleEntryCount = useMemo(() => flatRows.reduce((sum, row) => sum + (row.rowKind === "status" ? 0 : 1), 0), [flatRows]);
  const canNavigateParent = !isFiltering && Boolean(normalizedFilesSubPath && normalizedFilesSubPath !== "/");
  const parentDirPath = canNavigateParent ? getParentDirectoryPath(normalizedFilesSubPath) : "";
  // 按 6072e9be6 恢复（LP-0762 / LP-0763）：旧位置 assets/harness/session-files.js:1252-1256,1794,1804，展示搜索匹配数、2000 项截断与空目录提示。
  const metaRightText = searchState.error
    ? searchState.error
    : usingRemoteMatches
      ? searchState.truncated
        ? "搜索结果较多，仅显示前 2000 项。"
        : `${searchState.matches?.length ?? 0} 个匹配文件`
      : isFiltering
        ? `${visibleEntryCount} 个匹配文件`
        : tab.filesMeta?.truncated
          ? "目录较大，仅显示前 2000 项。"
          : entries.length > 0
            ? `${visibleEntryCount} 项可见`
            : tab.loadState === "loading"
              ? "读取中"
              : tab.loadState === "error"
                ? tab.errorMessage || "读取失败"
                : "此目录为空。";
  const rowActions: FilesTreeRowActions = {
    onToggleDir,
    onOpenFile,
    onOpenHtmlPreview,
    onItemContextMenu,
    onItemHoverPrefetch,
    onItemHoverCancel,
  };

  return (
    <div className="flex min-h-0 flex-1 flex-col" data-reader-view="files">
      {!hideDetailHeader ? <ReaderListHeader title="文件" path={filesHeaderPath} git={tab.filesMeta?.git} /> : null}

      <div className="session-tools-page session-tools-changes flex min-h-0 flex-1 flex-col overflow-hidden">
        {/* 按 v0.1.3 基线还原（UIP-0324 / UIP-0325 / UIP-0326）：52px 页头下方搜索框外边距 10px 14px 0、外框 36px（输入框高 34px、宽 638px、left=1267px、padding-left 10px）、无前置放大镜图标，placeholder 与 aria-label 均为「搜索项目文件」，文件树不重复挂载刷新按钮（保留错误态重试入口）。 */}
        <div className="relative flex shrink-0 items-center px-[14px] pt-[10px]">
          <SearchInput
            size="md"
            showSearchIcon={false}
            value={tab.filterQuery}
            placeholder="搜索项目文件"
            aria-label="搜索项目文件"
            clearLabel="清除项目文件搜索"
            onValueChange={handleFilterInputChange}
            className="session-tools-file-search-control session-files-search-host min-w-0 flex-1 bg-side text-[length:var(--control-font-size-sm,12px)] leading-[1.4]"
            inputClassName="session-tools-file-search"
          />
          <span
            data-file-search-spinner="true"
            hidden={!searchState.searching}
            aria-hidden="true"
            className={cn(
              "session-files-search-spinner pointer-events-none absolute right-[44px] inline-flex items-center text-muted",
              !searchState.searching && "hidden",
            )}
          >
            <Spinner size={12} />
          </span>
        </div>

        {/* 按 6072e9be6 恢复（LP-0762）：旧位置 assets/harness/session-files.js:1132,1144，非根子目录视图提供「上级目录」按钮。 */}
        {canNavigateParent ? (
          <div className="flex shrink-0 items-center px-[14px] pt-1.5">
            <Button
              variant="ghost"
              size="sm"
              compact
              data-files-parent-button="true"
              onClick={() => (onNavigateParent ? onNavigateParent(parentDirPath) : void searchDriverRef.current?.navigateParent(tab, parentDirPath))}
              className="h-7 min-h-7 px-2 text-fg-secondary hover:enabled:text-fg"
            >
              上级目录
            </Button>
          </div>
        ) : null}

        {/* 遵循 DESIGN.md 第 31.1 条与用户要求：使用常驻固定 28px 元信息栏替代反复显隐的 listStatus，
            搜索或切换目录时文件树顶边坐标 0px 跳动，且不再在搜索框与列表间插入“正在搜索项目文件…”。 */}
        <div className="flex h-7 min-h-7 shrink-0 items-center justify-between gap-2 border-b border-line bg-side/40 px-3 text-[0.78571rem] text-muted">
          <span className="min-w-0 truncate">{tab.sourceProjectId ? `项目 ${tab.sourceProjectId}` : "当前工作区"}</span>
          <span className={cn("shrink-0 tabular-nums", searchState.error && "text-danger-text")}>{metaRightText}</span>
        </div>

        {/* 按 6072e9be6 恢复（LP-0763）：旧位置 assets/harness/session-files.js:1613-1623，
            已有文件列表缓存时刷新目录失败（非 401/403/404/409/422），标红显示「正在显示上次内容：…」+「重试」按钮。 */}
        {tab.errorMessage && entries.length > 0 && !usingRemoteMatches ? (
          <FilesTreeCacheErrorBanner errorMessage={tab.errorMessage} onRefresh={onRefresh} />
        ) : null}

        {/* 按 v0.1.3 基线还原（UIP-0331 桌面与手机连带）：role="tree" 直接挂载在滚动容器自身（width 668px、height 818px、overflow-y auto、padding 2px 6px 12px 6px）。 */}
        <div
          ref={scrollRef}
          onScroll={handleScroll}
          role={showTree ? "tree" : undefined}
          aria-label={showTree ? "项目文件树" : undefined}
          className={cn(
            "min-h-0 flex-1 overflow-auto overscroll-contain",
            showTree && "session-tools-file-list session-files-list pt-[2px] pr-[6px] pb-[12px] pl-[6px]",
          )}
        >
          {!showTree ? (
            <FilesTreeEmptyOrErrorState
              tab={tab}
              entriesCount={entries.length}
              usingRemoteMatches={usingRemoteMatches}
              onRefresh={onRefresh}
              onClearFilter={() => handleFilterInputChange("")}
            />
          ) : (
            <div role="none" className="relative w-full" style={{ height: `${treeVirtualizer.getTotalSize()}px` }}>
              {virtualTreeRows.map(virtualRow => {
                const flatRow = flatRows[virtualRow.index];
                if (!flatRow) return null;
                return (
                  <FilesTreeRow
                    key={virtualRow.key}
                    flatRow={flatRow}
                    virtualStart={virtualRow.start}
                    virtualIndex={virtualRow.index}
                    measureElement={treeVirtualizer.measureElement}
                    allowHtmlPreview={allowHtmlPreview}
                    tab={tab}
                    rowGesture={rowGesture}
                    actions={rowActions}
                  />
                );
              })}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

export interface ChangesListViewProps {
  tab: ReaderTab;
  /** 移动端由 MobileReaderOverlay 独立渲染 48px 整页顶栏时隐藏桌面 52px 页头，避免双页头叠加 */
  hideDetailHeader?: boolean;
  onFilterChange: (query: string) => void;
  onOpenDiff: (entry: ReaderChangeEntry) => void;
  onItemContextMenu?: (event: MouseEvent<HTMLElement>, target: ReaderFileContextTarget) => void;
  onItemHoverPrefetch?: (target: ReaderFileContextTarget) => void;
  /** 按 6072e9be6 恢复（LP-0761）：右键按下/触屏按压零延迟预热回调（未传时回退 onItemHoverPrefetch）。 */
  onItemImmediatePrefetch?: (target: ReaderFileContextTarget) => void;
  onItemHoverCancel?: () => void;
  onRefresh?: () => void;
  onScrollTopChange: (scrollTop: number) => void;
}

function ChangesRepoGroupSection({
  repo,
  needle,
  isRepoCollapsed,
  collapsedMap,
  sourceThreadId,
  sourceProjectId,
  rowGesture,
  onToggleRepo,
  onToggleSection,
  onOpenDiff,
  onItemHoverPrefetch,
  onItemHoverCancel,
}: {
  readonly repo: ChangesRepositoryGroup;
  readonly needle: string;
  readonly isRepoCollapsed: boolean;
  readonly collapsedMap: Readonly<Record<string, boolean>>;
  readonly sourceThreadId?: string;
  readonly sourceProjectId?: string;
  readonly rowGesture: WorkspaceRowContextGestureController;
  readonly onToggleRepo: (repoKey: string) => void;
  readonly onToggleSection: (sectionKey: string) => void;
  readonly onOpenDiff: (entry: ReaderChangeEntry) => void;
  readonly onItemHoverPrefetch?: (target: ReaderFileContextTarget) => void;
  readonly onItemHoverCancel?: () => void;
}) {
  return (
    <div data-change-repo={repo.path || "root"} className="flex flex-col">
      {repo.useRepoHeader ? (
        /* 按 v0.1.3 基线还原（UIP-0347）：分组头 title 经 displayWorkspacePath 剥离 \\?\ 前缀，标题按「<目录名> · <数量>」呈现。 */
        <button
          type="button"
          aria-expanded={!isRepoCollapsed}
          title={displayWorkspacePath(repo.root) || repo.label}
          onClick={() => onToggleRepo(repo.key)}
          className={cn(
            "elves-focus-ring flex min-h-9 w-full items-center justify-between gap-2 border-0 border-b border-line/70 bg-side/90 px-3 py-1.5 text-left",
            "cursor-pointer transition-colors duration-150 hover:bg-hover",
          )}
        >
          {/* 用户要求路径与分支清楚区分：路径和带图标、边框的分支标签使用独立元素，长文本分别省略。 */}
          <span className="flex min-w-0 flex-1 items-center gap-1.5">
            <Icon name={isRepoCollapsed ? "chevronRight" : "chevronDown"} size={14} className="text-muted" />
            <span className="session-tools-repository-label min-w-0 flex-[0_1_auto] truncate text-[0.85714rem] font-semibold text-fg">
              {`${repo.label} · ${repo.fileCount}`}
            </span>
            {repo.branchLabel ? (
              <Badge
                variant={repo.git?.unavailable ? "neutral" : "info"}
                size="sm"
                title={repo.git?.branch === repo.branchLabel ? `当前分支：${repo.branchLabel}` : repo.branchLabel}
                className="shrink-0 border border-line"
              >
                <Icon name="gitBranch" size={13} />
                <span className="max-w-[120px] truncate">{repo.branchLabel}</span>
              </Badge>
            ) : null}
          </span>
          {repo.additions > 0 || repo.deletions > 0 ? (
            <span className="flex shrink-0 items-center gap-1.5 font-mono text-[0.78571rem] tabular-nums">
              {repo.additions > 0 ? <span className="text-success-text">+{repo.additions}</span> : null}
              {repo.deletions > 0 ? <span className="text-danger-text">-{repo.deletions}</span> : null}
            </span>
          ) : null}
        </button>
      ) : null}

      {!isRepoCollapsed ? (
        <div className="divide-y divide-line/60">
          {repo.error ? (
            <p role="status" className="m-0 px-3 py-2 text-[length:var(--control-font-size-sm,12px)] text-danger-text">
              {repo.error}
            </p>
          ) : null}
          {repo.truncated ? (
            <p role="status" className="m-0 bg-side/40 px-3 py-1.5 text-[length:var(--menu-description-font-size,11px)] text-warning-text">
              此仓库仅显示部分变更。
            </p>
          ) : null}

          {repo.sections.map(group => {
            const secKey = buildChangesGroupKey(repo.path, group.section);
            const isSecCollapsed = !needle && collapsedMap[secKey] === true;
            return (
              <section key={secKey} aria-label={`${repo.label} ${group.label}`}>
                <button
                  type="button"
                  aria-expanded={!isSecCollapsed}
                  onClick={() => onToggleSection(secKey)}
                  className={cn(
                    "elves-focus-ring flex h-8 w-full items-center justify-between gap-2 border-0 bg-side/50 px-3 text-left",
                    "text-[0.85714rem] font-semibold text-fg-secondary cursor-pointer hover:bg-hover",
                  )}
                >
                  <span className="flex min-w-0 items-center gap-1.5">
                    <Icon name={isSecCollapsed ? "chevronRight" : "chevronDown"} size={14} className="text-muted" />
                    <span className="truncate">{group.label}</span>
                  </span>
                  <Badge variant="neutral" size="sm">
                    {group.items.length}
                  </Badge>
                </button>

                {!isSecCollapsed ? (
                  <div className="py-1">
                    {group.items.map(item => {
                      // 按 6072e9be6 恢复（LP-0782）：旧位置 assets/harness/session-tools/changes-views.js:296-301，保留「{directory} · 原路径：{oldPath}」副行格式。
                      const directoryLine = formatChangeDirectoryLine(item.path, item.oldPath);
                      const rowKey = `${item.repository ?? ""}::${item.section}::${item.path}`;
                      return (
                        <ChangesSectionItemButton
                          key={rowKey}
                          item={item}
                          directoryLine={directoryLine}
                          useRepoHeader={repo.useRepoHeader}
                          sourceThreadId={sourceThreadId}
                          sourceProjectId={sourceProjectId}
                          rowGesture={rowGesture}
                          onOpenDiff={onOpenDiff}
                          onItemHoverPrefetch={onItemHoverPrefetch}
                          onItemHoverCancel={onItemHoverCancel}
                        />
                      );
                    })}
                  </div>
                ) : null}
              </section>
            );
          })}
        </div>
      ) : null}
    </div>
  );
}

export function ChangesListView({
  tab,
  hideDetailHeader = false,
  onFilterChange,
  onOpenDiff,
  onItemContextMenu,
  onItemHoverPrefetch,
  onItemImmediatePrefetch,
  onItemHoverCancel,
  onRefresh,
  onScrollTopChange,
}: ChangesListViewProps) {
  const { ref: scrollRef, handleScroll } = useRestoredScrollTop(tab.id, tab.scrollTop, onScrollTopChange);
  // 用户要求“变更”右键/手机长按使用会话同款右键菜单，独立预览仍保留仓库及暂存分区，不把多仓库同名文件替换成工作区文件预览。
  const rowGesture = useWorkspaceRowGesture({
    onItemContextMenu,
    onItemHoverPrefetch,
    onItemImmediatePrefetch,
    onItemHoverCancel,
  });
  // 按 6072e9be6 恢复（LP-0268）：按作用域/根路径持久化各仓库与分区折叠状态（旧位置 changes-protocol.js:206-217）。
  const collapseScopeKey = tab.scopeKey || tab.changesMeta?.root || "";
  const [collapsedMap, setCollapsedMap] = useState<Readonly<Record<string, boolean>>>(() => readChangesCollapsedState(collapseScopeKey));
  // 按 6072e9be6 恢复（LP-0271）：仅用户手动点击刷新期间禁用刷新按钮并标记 aria-busy 防重入，后台静默更新不禁用（旧位置 13-context-menu-live-store.case.mjs:1435）。
  const [manualRefreshing, setManualRefreshing] = useState(false);
  const mountedRef = useRef(true);
  const manualRefreshingRef = useRef(false);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    setCollapsedMap(readChangesCollapsedState(collapseScopeKey));
  }, [collapseScopeKey]);

  const entries = tab.changesData ?? [];
  const meta = tab.changesMeta;
  const needle = tab.filterQuery.trim();
  const changesHeaderPath = meta?.root || "当前会话工作目录";
  const changesSummaryText = tab.loadState === "loading" && entries.length === 0 && !meta?.repositories?.length ? "" : formatChangesSummaryLine(entries, meta);

  const repoGroups = useMemo(() => groupChangesByRepository(entries, meta, tab.filterQuery), [entries, meta, tab.filterQuery]);
  const totalVisibleFiles = useMemo(() => repoGroups.reduce((sum, repo) => sum + repo.fileCount, 0), [repoGroups]);

  const toggleCollapsedKey = useCallback(
    (storageKey: string) => {
      setCollapsedMap(prev => {
        const next: Record<string, boolean> = { ...prev };
        if (next[storageKey]) delete next[storageKey];
        else next[storageKey] = true;
        writeChangesCollapsedState(collapseScopeKey, next);
        return next;
      });
    },
    [collapseScopeKey],
  );

  const toggleRepo = useCallback((repoKey: string) => toggleCollapsedKey(`repo:${repoKey}`), [toggleCollapsedKey]);
  const toggleSection = useCallback((sectionKey: string) => toggleCollapsedKey(sectionKey), [toggleCollapsedKey]);

  const handleManualRefresh = useCallback(() => {
    if (!onRefresh || manualRefreshingRef.current) return;
    manualRefreshingRef.current = true;
    setManualRefreshing(true);
    void Promise.resolve(onRefresh()).finally(() => {
      manualRefreshingRef.current = false;
      if (mountedRef.current) setManualRefreshing(false);
    });
  }, [onRefresh]);

  return (
    <div className="flex min-h-0 flex-1 flex-col" data-reader-view="changes">
      {!hideDetailHeader ? (
        <ReaderListHeader
          title="变更"
          path={changesHeaderPath}
          git={meta?.git}
          action={
            onRefresh ? (
              /* 用户要求第一阶段补充手动刷新；两页只增加同一个刷新动作，不增加审阅或 Git 写操作。
                 按 v0.1.3 基线还原（UIP-0346 / UIP-0350 / UIP-0351）：变更列表刷新按钮固定置于 52px 页头右侧 32×32 无框透明槽位（border-width 0px、background transparent、ease 过渡），aria-label 与 title 均为「刷新变更」。 */
              <Button
                variant="plain"
                size="sm"
                iconOnly
                disabled={manualRefreshing}
                aria-busy={manualRefreshing ? "true" : undefined}
                aria-label="刷新变更"
                title="刷新变更"
                onClick={handleManualRefresh}
                className="session-tools-refresh h-8 w-8 min-h-8 min-w-8 shrink-0 border-0 bg-transparent text-fg"
              >
                <Icon name="refresh" size={16} />
              </Button>
            ) : null
          }
        />
      ) : null}

      {/* 按 v0.1.3 基线还原（UIP-0346 / UIP-0348 / UIP-0349）：正文容器紧贴 52px 页头下方（bodyTop=104px），搜索框外边距 10px 14px 0、外框 36px（输入框高 34px、宽 638px、top=115px、left=1267px、padding-left 10px）、无前置放大镜图标，placeholder 与 aria-label 均为「搜索当前变更文件」。 */}
      <section aria-label="变更" className="session-tools-page session-tools-changes flex min-h-0 flex-1 flex-col overflow-hidden">
        <div className="flex shrink-0 items-center px-[14px] pt-[10px]">
          <SearchInput
            size="md"
            showSearchIcon={false}
            value={tab.filterQuery}
            placeholder="搜索当前变更文件"
            aria-label="搜索当前变更文件"
            clearLabel="清除变更文件搜索"
            onValueChange={onFilterChange}
            className="session-tools-file-search-control min-w-0 flex-1 bg-side text-[length:var(--control-font-size-sm,12px)] leading-[1.4]"
            inputClassName="session-tools-file-search"
          />
        </div>

        {/* 按 v0.1.3 基线还原（UIP-0346）并按 6072e9be6 恢复（LP-0777）：恢复搜索框下方仓库与变更数量汇总行及截断换行提示，下方保留 UIP-0353 琥珀色告警横条。 */}
        {changesSummaryText ? (
          <p role="status" className="session-tools-status m-0 shrink-0 whitespace-pre-line px-[14px] py-2 text-[0.78571rem] leading-[1.7] text-fg-secondary">
            {changesSummaryText}
          </p>
        ) : null}

        {/* 按 6072e9be6 恢复（LP-0778）：旧位置 assets/harness/session-tools/changes-store.js:750,850-856，已有缓存但请求失败时明确显示「正在显示上次缓存：...」。 */}
        {tab.errorMessage && (entries.length > 0 || tab.loadState === "ready") ? (
          <div
            role="status"
            data-changes-cache-notice="true"
            className="session-tools-status session-tools-cache-note shrink-0 border-b border-line bg-side/50 px-3 py-1.5 text-[length:var(--control-font-size-sm,12px)] text-warning-text"
          >
            {tab.errorMessage}
          </div>
        ) : null}

        {meta?.truncated || meta?.message ? (
          <div role="status" className="shrink-0 border-b border-line bg-side/50 px-3 py-1.5 text-[length:var(--control-font-size-sm,12px)] text-warning-text">
            {meta.message || "变更较多，仅显示部分文件，可刷新或缩小范围后重试。"}
          </div>
        ) : null}

        <div ref={scrollRef} onScroll={handleScroll} className="min-h-0 flex-1 overflow-y-auto overscroll-contain">
          {(tab.loadState === "loading" && entries.length === 0) ||
          (tab.loadState === "error" && entries.length === 0) ||
          (entries.length === 0 && repoGroups.length === 0) ||
          (totalVisibleFiles === 0 && repoGroups.every(repo => !repo.error)) ? (
            <ChangesListEmptyOrErrorState
              tab={tab}
              entriesCount={entries.length}
              repoGroupCount={repoGroups.length}
              needle={needle}
              emptyDescription={meta?.message || "工作目录干净，暂无需要查看的差异。"}
              noResultsTitle="没有匹配的变更文件。"
              onRefresh={onRefresh}
              onClearFilter={() => onFilterChange("")}
            />
          ) : (
            <div className="divide-y divide-line">
              {repoGroups.map(repo => (
                <ChangesRepoGroupSection
                  key={repo.key}
                  repo={repo}
                  needle={needle}
                  isRepoCollapsed={!needle && collapsedMap[`repo:${repo.key}`] === true}
                  collapsedMap={collapsedMap}
                  sourceThreadId={tab.sourceThreadId}
                  sourceProjectId={tab.sourceProjectId}
                  rowGesture={rowGesture}
                  onToggleRepo={toggleRepo}
                  onToggleSection={toggleSection}
                  onOpenDiff={onOpenDiff}
                  onItemHoverPrefetch={onItemHoverPrefetch}
                  onItemHoverCancel={onItemHoverCancel}
                />
              ))}
            </div>
          )}
        </div>
      </section>
    </div>
  );
}
