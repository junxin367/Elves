import { Badge, Button, FileIcon, Icon, StateBlock, StateStage, cn } from "@elves/ui";
import { type KeyboardEvent, type MouseEvent, type RefObject, memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  type FlattenedFileTreeRow,
  type ProjectFileSearchDriver,
  type ProjectFileSearchState,
  type WorkspaceRowContextGestureController,
  createProjectFileSearchDriver,
  createWorkspaceRowContextGesture,
  flattenVisibleFileTree,
  navigateWorkspaceFilesDirectory,
} from "../runtime/readerController";
import {
  HTML_PREVIEW_MAX_BYTES,
  type ReaderChangeEntry,
  type ReaderFileContextTarget,
  type ReaderFilesPayload,
  type ReaderGitBranchInfo,
  type ReaderStoreHook,
  type ReaderTab,
  displayWorkspaceName,
  displayWorkspacePath,
  filterFileTree,
  formatChangeStatusMeta,
  formatGitBranchLabel,
  isHtmlFilePath,
  normalizeReaderPath,
  splitChangePathParts,
} from "./readerStore";
import { formatChangeDirectoryLine } from "./changesModels";
import type { ChangesRepositoryGroup } from "./readerStore";

/*
 * 工作区列表视图（ReaderListViews）拆分的子组件、单一定位真源与搜索控制器钩子：
 * - revealPathInFilesTab / collectRevealAncestorDirs：目录树与右键菜单「在文件树中定位」的唯一实现（杜绝跨组件重复）；
 * - useFilesTreeSearchController：统一收敛文件搜索防抖、外部 filterQuery 重置同步、忽略层穿透开关、目录按需展开与键盘上下键导航；
 * - useWorkspaceRowGesture / useRestoredScrollTop / FilesTree* / Changes*：纯展示拆分，确保单函数 < 300 行。
 */

const IDLE_PROJECT_FILE_SEARCH_STATE: ProjectFileSearchState = {
  searching: false,
  matches: null,
  truncated: false,
  error: null,
  autoIncludedIgnored: false,
  ignoredMatchCount: 0,
};

export function collectRevealAncestorDirs(targetPath: string, isDirectory: boolean): string[] {
  const normalized = targetPath.replaceAll("\\", "/").replace(/^\/+|\/+$/g, "");
  if (!normalized) return [];
  const parts = normalized.split("/").filter(Boolean);
  const limit = isDirectory ? parts.length : Math.max(0, parts.length - 1);
  const out: string[] = [];
  let acc = "";
  for (let i = 0; i < limit; i += 1) {
    const part = parts[i];
    if (!part) continue;
    acc = acc ? `${acc}/${part}` : part;
    out.push(acc);
  }
  return out;
}

/**
 * 单一事实源：退出文件搜索筛选、展开目标祖先目录链、写入待定位路径并按需补拉未加载子目录。
 * 同时供搜索列表内点击目录与全局右键菜单「在文件树中定位」复用。
 */
export function revealPathInFilesTab(params: {
  readonly store: ReaderStoreHook;
  readonly scopeKey: string;
  readonly tab: ReaderTab;
  readonly targetPath: string;
  readonly isDirectory: boolean;
  readonly loadDirChildren?: (tab: ReaderTab, dirPath: string) => unknown;
}): void {
  const normalizedTarget = normalizeReaderPath(params.targetPath);
  if (!normalizedTarget) return;
  const currentSubPath = normalizeReaderPath(params.tab.filesMeta?.path ?? params.tab.path);
  const outsideCurrentSubView = Boolean(currentSubPath) && normalizedTarget !== currentSubPath && !normalizedTarget.startsWith(`${currentSubPath}/`);
  const ancestors = collectRevealAncestorDirs(normalizedTarget, params.isDirectory);
  const mergedExpanded = Array.from(new Set([...params.tab.expandedDirs, ...ancestors]));
  params.store.getState().updateTab(
    params.tab.id,
    {
      filterQuery: "",
      expandedDirs: mergedExpanded,
      revealTargetPath: normalizedTarget,
      ...(outsideCurrentSubView ? { path: "" } : {}),
    },
    params.scopeKey,
  );
  // 按父→子拓扑顺序逐级加载尚未挂载的祖先目录，消除多级深层目录并行返回时因父节点尚未入树而静默丢弃子节点挂载的竞态。
  void (async () => {
    if (outsideCurrentSubView) {
      await navigateWorkspaceFilesDirectory(params.tab, "");
    }
    if (!params.loadDirChildren) return;
    for (const dir of ancestors) {
      const latestTab = params.store.getState().sessions[params.scopeKey]?.tabs.find(t => t.id === params.tab.id);
      if (!latestTab || latestTab.kind !== "files") break;
      await params.loadDirChildren(latestTab, dir);
    }
  })();
}

function findNextSelectableFileRowIndex(rows: ReadonlyArray<FlattenedFileTreeRow>, current: number, delta: 1 | -1): number {
  if (rows.length === 0) return -1;
  let cursor = current < 0 ? (delta > 0 ? 0 : rows.length - 1) : current + delta;
  while (cursor >= 0 && cursor < rows.length) {
    if (rows[cursor]?.rowKind !== "status") return cursor;
    cursor += delta;
  }
  return Math.max(0, Math.min(rows.length - 1, current));
}

export interface UseFilesTreeSearchControllerParams {
  readonly tab: ReaderTab;
  readonly allowHtmlPreview: boolean;
  readonly scrollRef: RefObject<HTMLDivElement | null>;
  readonly onFilterChange: (query: string) => void;
  readonly onToggleIncludeIgnored?: (nextIncludeIgnored: boolean) => void;
  readonly onRevealInTree?: (targetPath: string, isDirectory: boolean) => void;
  readonly onConsumeRevealTarget?: () => void;
  readonly onSearchFiles?: (query: string, signal: AbortSignal, opts?: { readonly includeIgnored?: boolean }) => Promise<ReaderFilesPayload | null>;
  readonly peekCachedSearch?: (query: string, opts?: { readonly includeIgnored?: boolean }) => ReaderFilesPayload | null;
  readonly onToggleDir: (dirPath: string) => void;
  readonly onOpenFile: (path: string, line?: number | null, preferSource?: boolean) => void;
  readonly onOpenHtmlPreview: (path: string) => void;
  readonly onLoadDirChildren?: (dirPath: string) => Promise<unknown> | void;
}

export function useFilesTreeSearchController({
  tab,
  allowHtmlPreview,
  scrollRef,
  onFilterChange,
  onToggleIncludeIgnored,
  onRevealInTree,
  onConsumeRevealTarget,
  onSearchFiles,
  peekCachedSearch,
  onToggleDir,
  onOpenFile,
  onOpenHtmlPreview,
  onLoadDirChildren,
}: UseFilesTreeSearchControllerParams) {
  const [searchState, setSearchState] = useState<ProjectFileSearchState>(IDLE_PROJECT_FILE_SEARCH_STATE);
  const [localIncludeIgnored, setLocalIncludeIgnored] = useState(false);
  const [activeSearchIndex, setActiveSearchIndex] = useState(0);
  const [localRevealTarget, setLocalRevealTarget] = useState<string | null>(null);
  const [highlightedPath, setHighlightedPath] = useState<string | null>(null);
  const [dirLoadTick, setDirLoadTick] = useState(0);
  const searchDriverRef = useRef<ProjectFileSearchDriver | null>(null);
  if (!searchDriverRef.current) searchDriverRef.current = createProjectFileSearchDriver(setSearchState);
  const lastHandledQueryRef = useRef(tab.filterQuery);
  const didMountSyncRef = useRef(false);
  const prevTabIdRef = useRef(tab.id);

  const effectiveIncludeIgnored = tab.includeIgnored ?? localIncludeIgnored;
  const pendingRevealPath = tab.revealTargetPath ?? localRevealTarget;

  useEffect(() => () => searchDriverRef.current?.cancel(), [tab.id]);
  useEffect(() => searchDriverRef.current?.subscribeDirLoadState(tab.scopeKey, tab.id, () => setDirLoadTick(n => n + 1)), [tab.id, tab.scopeKey]);

  useEffect(() => {
    if (prevTabIdRef.current === tab.id) return;
    prevTabIdRef.current = tab.id;
    didMountSyncRef.current = false;
    lastHandledQueryRef.current = tab.filterQuery;
    searchDriverRef.current?.reset();
    setActiveSearchIndex(0);
    setLocalRevealTarget(null);
    setHighlightedPath(null);
  }, [tab.filterQuery, tab.id]);

  // 同步外部 store 直接修改 tab.filterQuery 的场景（如右键菜单「在文件树中定位」清空查询、或 openFilesTab 携带初始 query 打开），
  // 通过 reset() 同步擦除驱动闭包内的旧 matches，杜绝下次输入防抖期闪现过期结果。
  useEffect(() => {
    if (!didMountSyncRef.current) {
      didMountSyncRef.current = true;
      lastHandledQueryRef.current = tab.filterQuery;
      if (tab.filterQuery.trim().length > 0) {
        searchDriverRef.current?.updateQuery(tab.filterQuery, {
          includeIgnored: effectiveIncludeIgnored,
          onSearchFiles,
          peekCachedSearch,
        });
      }
      return;
    }
    if (tab.filterQuery === lastHandledQueryRef.current) return;
    lastHandledQueryRef.current = tab.filterQuery;
    setActiveSearchIndex(0);
    if (tab.filterQuery.trim().length === 0) {
      searchDriverRef.current?.reset();
      return;
    }
    setHighlightedPath(null);
    searchDriverRef.current?.updateQuery(tab.filterQuery, {
      includeIgnored: effectiveIncludeIgnored,
      onSearchFiles,
      peekCachedSearch,
    });
  }, [effectiveIncludeIgnored, onSearchFiles, peekCachedSearch, tab.filterQuery]);

  const handleFilterInputChange = useCallback(
    (nextQuery: string) => {
      lastHandledQueryRef.current = nextQuery;
      setActiveSearchIndex(0);
      if (nextQuery.trim().length > 0) setHighlightedPath(null);
      onFilterChange(nextQuery);
      searchDriverRef.current?.updateQuery(nextQuery, {
        includeIgnored: effectiveIncludeIgnored,
        onSearchFiles,
        peekCachedSearch,
      });
    },
    [effectiveIncludeIgnored, onFilterChange, onSearchFiles, peekCachedSearch],
  );

  const handleToggleIgnored = useCallback(
    (nextIncludeIgnored: boolean) => {
      setActiveSearchIndex(0);
      if (onToggleIncludeIgnored) onToggleIncludeIgnored(nextIncludeIgnored);
      else setLocalIncludeIgnored(nextIncludeIgnored);
      if (tab.filterQuery.trim().length > 0) {
        return searchDriverRef.current?.updateQuery(tab.filterQuery, {
          includeIgnored: nextIncludeIgnored,
          immediate: true,
          onSearchFiles,
          peekCachedSearch,
        });
      }
      return undefined;
    },
    [onSearchFiles, onToggleIncludeIgnored, peekCachedSearch, tab.filterQuery],
  );

  const handleRevealInSearch = useCallback(
    (targetPath: string, isDirectory: boolean) => {
      const normalized = normalizeReaderPath(targetPath);
      if (!normalized) return;
      lastHandledQueryRef.current = "";
      searchDriverRef.current?.reset();
      setHighlightedPath(normalized);
      if (onRevealInTree) {
        onRevealInTree(normalized, isDirectory);
        return;
      }
      onFilterChange("");
      setLocalRevealTarget(normalized);
      const ancestors = collectRevealAncestorDirs(normalized, isDirectory);
      for (const dir of ancestors) {
        if (!tab.expandedDirs.includes(dir)) onToggleDir(dir);
      }
    },
    [onFilterChange, onRevealInTree, onToggleDir, tab.expandedDirs],
  );

  const entries = tab.filesData ?? [];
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
        ? (searchState.matches ?? []).map(entry => ({
            rowKind: "entry" as const,
            entry,
            normalizedPath: normalizeReaderPath(entry.path),
            depth: 0,
            expanded: false,
          }))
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

  const clampedSearchIndex = flatRows.length > 0 ? Math.min(activeSearchIndex, flatRows.length - 1) : -1;

  const consumePendingReveal = useCallback(
    (scrollToIndex: (index: number, opts?: { readonly align?: "auto" | "center" }) => void) => {
      if (isFiltering || !pendingRevealPath) return;
      const targetIdx = flatRows.findIndex(row => row.rowKind !== "status" && row.normalizedPath === pendingRevealPath);
      if (targetIdx < 0) return;
      setHighlightedPath(pendingRevealPath);
      if (scrollRef.current) scrollToIndex(targetIdx, { align: "center" });
      if (tab.revealTargetPath) onConsumeRevealTarget?.();
      if (localRevealTarget) setLocalRevealTarget(null);
    },
    [flatRows, isFiltering, localRevealTarget, onConsumeRevealTarget, pendingRevealPath, scrollRef, tab.revealTargetPath],
  );

  const handleSearchKeyDown = useCallback(
    (event: KeyboardEvent<HTMLInputElement>, scrollToIndex: (index: number, opts?: { readonly align?: "auto" | "center" }) => void) => {
      if (event.nativeEvent.isComposing || event.keyCode === 229) return;
      if (!isFiltering || flatRows.length === 0) return;
      if (event.key === "ArrowDown" || event.key === "ArrowUp") {
        event.preventDefault();
        const nextIdx = findNextSelectableFileRowIndex(flatRows, clampedSearchIndex, event.key === "ArrowDown" ? 1 : -1);
        if (nextIdx >= 0) {
          setActiveSearchIndex(nextIdx);
          if (scrollRef.current) scrollToIndex(nextIdx, { align: "auto" });
        }
        return;
      }
      if (event.key !== "Enter") return;
      const targetRow = flatRows[Math.max(0, clampedSearchIndex)];
      if (!targetRow || targetRow.rowKind === "status") return;
      const targetNode = targetRow.entry;
      if (!targetNode.isDirectory && targetNode.kind === "unsupported") return;
      event.preventDefault();
      if (targetNode.isDirectory) {
        handleRevealInSearch(targetRow.normalizedPath, true);
        return;
      }
      const withinHtmlLimit = !(typeof targetNode.size === "number" && targetNode.size > HTML_PREVIEW_MAX_BYTES);
      const htmlReady = allowHtmlPreview && isHtmlFilePath(targetRow.normalizedPath) && withinHtmlLimit;
      if (htmlReady) onOpenHtmlPreview(targetRow.normalizedPath);
      else onOpenFile(targetRow.normalizedPath, null, isHtmlFilePath(targetRow.normalizedPath));
    },
    [allowHtmlPreview, clampedSearchIndex, flatRows, handleRevealInSearch, isFiltering, onOpenFile, onOpenHtmlPreview, scrollRef],
  );

  return {
    searchDriverRef,
    searchState,
    effectiveIncludeIgnored,
    highlightedPath,
    isFiltering,
    usingRemoteMatches,
    flatRows,
    clampedSearchIndex,
    handleFilterInputChange,
    handleToggleIgnored,
    handleRevealInSearch,
    consumePendingReveal,
    handleSearchKeyDown,
  };
}

export function FilesSearchIgnoredToggle({
  includeIgnored,
  autoIncludedIgnored,
  ignoredMatchCount,
  onToggle,
}: {
  readonly includeIgnored: boolean;
  readonly autoIncludedIgnored: boolean;
  readonly ignoredMatchCount: number;
  readonly onToggle: (next: boolean) => unknown;
}) {
  if (!includeIgnored && !autoIncludedIgnored && ignoredMatchCount <= 0) return null;
  if (!includeIgnored && autoIncludedIgnored) {
    return (
      <span
        data-files-auto-ignored="true"
        title="未命中常规源码，已自动穿透展示 .gitignore 忽略目录中的匹配项"
        className="shrink-0 rounded-[4px] border border-line bg-side px-1.5 py-0 text-[0.71429rem] leading-[1.45] text-muted"
      >
        含已忽略项
      </span>
    );
  }
  const label = includeIgnored ? "隐藏忽略项" : `+${ignoredMatchCount} 个忽略项`;
  return (
    <button
      type="button"
      data-files-toggle-ignored="true"
      aria-pressed={includeIgnored}
      title={includeIgnored ? "点击仅显示非忽略源码文件" : "点击将 .gitignore 忽略目录中的匹配项一并纳入结果"}
      onClick={() => onToggle(!includeIgnored)}
      className={cn(
        "elves-focus-ring shrink-0 cursor-pointer rounded-[4px] border px-1.5 py-0 text-[0.71429rem] leading-[1.45] [transition:background-color_var(--duration-control,150ms)_ease,color_var(--duration-control,150ms)_ease]",
        includeIgnored ? "border-line bg-hover text-fg" : "border-line/80 bg-side text-muted hover:bg-hover hover:text-fg",
      )}
    >
      {label}
    </button>
  );
}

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
    if (el.clientHeight === 0 || Boolean(el.closest?.("[hidden]"))) return;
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
          <span className="truncate text-[0.85714rem] font-medium leading-[1.5] text-fg">{displayWorkspaceName(fileName || item.path)}</span>
          {!useRepoHeader && item.repository ? (
            <Badge variant="neutral" size="sm">
              {item.repository}
            </Badge>
          ) : null}
        </div>
        {directoryLine ? <span className="truncate text-[0.75rem] text-muted">{directoryLine}</span> : null}
      </div>

      <div className="flex shrink-0 items-center gap-2">
        {typeof item.additions === "number" || typeof item.deletions === "number" ? (
          <span className="inline-flex items-center gap-1 font-mono text-[0.78571rem] tabular-nums">
            {typeof item.additions === "number" && item.additions > 0 ? <span className="text-success-text">+{item.additions}</span> : null}
            {typeof item.deletions === "number" && item.deletions > 0 ? <span className="text-danger-text">-{item.deletions}</span> : null}
          </span>
        ) : null}
        <Badge variant={statusMeta.variant} size="sm" className="h-auto rounded-[5px] px-[7px] py-[3px] text-[0.71429rem]">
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

export type ChangesVirtualRow =
  | {
      readonly kind: "repo-header";
      readonly key: string;
      readonly repo: ChangesRepositoryGroup;
      readonly isRepoCollapsed: boolean;
      readonly estimatedHeight: number;
    }
  | {
      readonly kind: "repo-notice";
      readonly key: string;
      readonly repo: ChangesRepositoryGroup;
      readonly noticeKind: "error" | "truncated";
      readonly text: string;
      readonly estimatedHeight: number;
    }
  | {
      readonly kind: "section-header";
      readonly key: string;
      readonly repo: ChangesRepositoryGroup;
      readonly sectionKey: string;
      readonly sectionLabel: string;
      readonly itemCount: number;
      readonly isSecCollapsed: boolean;
      readonly estimatedHeight: number;
    }
  | {
      readonly kind: "change-file";
      readonly key: string;
      readonly repo: ChangesRepositoryGroup;
      readonly sectionLabel: string;
      readonly item: ReaderChangeEntry;
      readonly estimatedHeight: number;
    };

export const ChangesRepoGroupSection = memo(function ChangesRepoGroupSection({
  row,
  sourceThreadId,
  sourceProjectId,
  rowGesture,
  onToggleRepo,
  onToggleSection,
  onOpenDiff,
  onItemHoverPrefetch,
  onItemHoverCancel,
}: {
  readonly row: ChangesVirtualRow;
  readonly sourceThreadId?: string;
  readonly sourceProjectId?: string;
  readonly rowGesture: WorkspaceRowContextGestureController;
  readonly onToggleRepo: (repoKey: string) => void;
  readonly onToggleSection: (sectionKey: string) => void;
  readonly onOpenDiff: (entry: ReaderChangeEntry) => void;
  readonly onItemHoverPrefetch?: (target: ReaderFileContextTarget) => void;
  readonly onItemHoverCancel?: () => void;
}) {
  const { repo } = row;
  const repoAttr = repo.path || "root";

  if (row.kind === "repo-header") {
    return (
      <div data-change-repo={repoAttr} className="flex flex-col">
        <button
          type="button"
          aria-expanded={!row.isRepoCollapsed}
          title={displayWorkspacePath(repo.root) || repo.label}
          onClick={() => onToggleRepo(repo.key)}
          className={cn(
            "session-tools-repo-header elves-focus-ring flex min-h-9 w-full items-center justify-between gap-2 border-0 border-b border-line/70 bg-side/90 px-3 py-1.5 text-left",
            "cursor-pointer transition-colors duration-150 hover:bg-hover",
          )}
        >
          <span className="flex min-w-0 flex-1 items-center gap-1.5">
            <Icon name={row.isRepoCollapsed ? "chevronRight" : "chevronDown"} size={14} className="text-muted" />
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
      </div>
    );
  }

  if (row.kind === "repo-notice") {
    return (
      <div data-change-repo={repoAttr} className="flex flex-col">
        <p
          role="status"
          className={
            row.noticeKind === "error"
              ? "m-0 border-b border-line/60 px-3 py-2 text-[length:var(--control-font-size-sm,12px)] text-danger-text"
              : "m-0 border-b border-line/60 bg-side/40 px-3 py-1.5 text-[length:var(--menu-description-font-size,11px)] text-warning-text"
          }
        >
          {row.text}
        </p>
      </div>
    );
  }

  if (row.kind === "section-header") {
    return (
      <div data-change-repo={repoAttr} className="flex flex-col">
        <section aria-label={`${repo.label} ${row.sectionLabel}`}>
          <button
            type="button"
            aria-expanded={!row.isSecCollapsed}
            onClick={() => onToggleSection(row.sectionKey)}
            className={cn(
              "session-tools-section-header elves-focus-ring flex h-8 w-full items-center justify-between gap-2 border-0 border-b border-line/60 bg-side/50 px-3 text-left",
              "text-[0.78571rem] font-medium text-fg-secondary cursor-pointer hover:bg-hover",
            )}
          >
            <span className="flex min-w-0 items-center gap-1.5">
              <Icon name={row.isSecCollapsed ? "chevronRight" : "chevronDown"} size={14} className="text-muted" />
              <span className="truncate">{row.sectionLabel}</span>
            </span>
            <Badge variant="neutral" size="sm" className="h-[18px] text-[0.71429rem]">
              {row.itemCount}
            </Badge>
          </button>
        </section>
      </div>
    );
  }

  const directoryLine = formatChangeDirectoryLine(row.item.path, row.item.oldPath);
  return (
    <div data-change-repo={repoAttr} className="flex flex-col">
      <section aria-label={`${repo.label} ${row.sectionLabel}`} className="py-0.5">
        <ChangesSectionItemButton
          item={row.item}
          directoryLine={directoryLine}
          useRepoHeader={repo.useRepoHeader}
          sourceThreadId={sourceThreadId}
          sourceProjectId={sourceProjectId}
          rowGesture={rowGesture}
          onOpenDiff={onOpenDiff}
          onItemHoverPrefetch={onItemHoverPrefetch}
          onItemHoverCancel={onItemHoverCancel}
        />
      </section>
    </div>
  );
});
