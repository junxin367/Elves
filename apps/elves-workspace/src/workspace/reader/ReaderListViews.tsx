import { Badge, Button, FileIcon, Icon, SearchInput, StateBlock, StateStage, cn } from "@elves/ui";
import { useVirtualizer } from "@tanstack/react-virtual";
import { type MouseEvent, type TouchEvent, useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  HTML_PREVIEW_MAX_BYTES,
  type ReaderChangeEntry,
  type ReaderFileContextTarget,
  type ReaderFileEntry,
  type ReaderTab,
  displayWorkspaceName,
  displayWorkspacePath,
  formatFileEntryMetaLabel,
  groupChangesByRepository,
  isHtmlFilePath,
  normalizeReaderPath,
  resolveFileEntryRepositoryBranch,
} from "./readerStore";

/*
 * 工作区右侧列表类视图（files 文件树 + changes 多仓库变更列表）：
 * - FilesTreeView：基于 @tanstack/react-virtual 虚拟化可见节点，支持 2,000+ 文件 60fps 滚动、目录展开持久化与右键菜单；
 * - ChangesListView：多仓库折叠分组 + Git 分支徽章 + 增删统计 + 截断/错误提示 + 右键菜单。
 */

const NATURAL_COLLATOR = new Intl.Collator("zh-Hans-CN", { numeric: true, sensitivity: "base" });
const FILE_TREE_ROW_HEIGHT_PX = 32;
const LONG_PRESS_DURATION_MS = 500;
const LONG_PRESS_MOVE_LIMIT_PX = 10;

// 移动端触屏长按手势触发会话同款上下文菜单（文件树与变更列表共用）
function useLongPressContextMenu(onItemContextMenu?: (event: MouseEvent<HTMLElement>, target: ReaderFileContextTarget) => void) {
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const startPointRef = useRef<{ x: number; y: number } | null>(null);

  const cancel = useCallback(() => {
    if (timerRef.current !== null) {
      clearTimeout(timerRef.current);
      timerRef.current = null;
    }
    startPointRef.current = null;
  }, []);

  useEffect(() => cancel, [cancel]);

  const onTouchStart = useCallback(
    (event: TouchEvent<HTMLElement>, target: ReaderFileContextTarget) => {
      if (!onItemContextMenu || event.touches.length !== 1) return;
      const touch = event.touches[0];
      if (!touch) return;
      cancel();
      const clientX = touch.clientX;
      const clientY = touch.clientY;
      const currentTarget = event.currentTarget;
      startPointRef.current = { x: clientX, y: clientY };
      timerRef.current = setTimeout(() => {
        timerRef.current = null;
        startPointRef.current = null;
        const syntheticEvent = {
          preventDefault: () => {},
          stopPropagation: () => {},
          clientX,
          clientY,
          currentTarget,
        } as unknown as MouseEvent<HTMLElement>;
        onItemContextMenu(syntheticEvent, target);
      }, LONG_PRESS_DURATION_MS);
    },
    [cancel, onItemContextMenu],
  );

  const onTouchMove = useCallback(
    (event: TouchEvent<HTMLElement>) => {
      const start = startPointRef.current;
      const touch = event.touches[0];
      if (!start || !touch) return;
      if (Math.hypot(touch.clientX - start.x, touch.clientY - start.y) > LONG_PRESS_MOVE_LIMIT_PX) {
        cancel();
      }
    },
    [cancel],
  );

  return { onTouchStart, onTouchMove, onTouchEnd: cancel, onTouchCancel: cancel };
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

function sortFileEntries(entries: ReadonlyArray<ReaderFileEntry>): ReadonlyArray<ReaderFileEntry> {
  return [...entries].sort((a, b) => {
    if (a.isDirectory !== b.isDirectory) return a.isDirectory ? -1 : 1;
    const byName = NATURAL_COLLATOR.compare(a.name, b.name);
    if (byName !== 0) return byName;
    return NATURAL_COLLATOR.compare(a.path, b.path);
  });
}

function filterFileTree(entries: ReadonlyArray<ReaderFileEntry>, query: string): ReadonlyArray<ReaderFileEntry> {
  const needle = query.trim().toLowerCase();
  if (!needle) return sortFileEntries(entries);
  const matched: ReaderFileEntry[] = [];
  for (const entry of sortFileEntries(entries)) {
    const selfHit = entry.name.toLowerCase().includes(needle) || entry.path.toLowerCase().includes(needle);
    if (entry.isDirectory) {
      const filteredChildren = entry.children ? filterFileTree(entry.children, needle) : [];
      if (selfHit || filteredChildren.length > 0) {
        matched.push({ ...entry, children: filteredChildren });
      }
    } else if (selfHit) {
      matched.push(entry);
    }
  }
  return matched;
}

function formatChangeStatusMeta(status: string): { label: string; badgeText: string; variant: "success" | "warning" | "danger" | "info" | "neutral" } {
  const code = String(status || "")
    .trim()
    .toUpperCase();
  switch (code) {
    case "A":
      return { label: "新增", badgeText: "A 新增", variant: "success" };
    case "M":
      return { label: "修改", badgeText: "M 修改", variant: "warning" };
    case "D":
      return { label: "删除", badgeText: "D 删除", variant: "danger" };
    case "R":
      return { label: "重命名", badgeText: "R 重命名", variant: "info" };
    case "C":
      return { label: "复制", badgeText: "C 复制", variant: "info" };
    case "U":
      return { label: "冲突", badgeText: "U 冲突", variant: "danger" };
    case "?":
    case "??":
      return { label: "未跟踪", badgeText: "? 未跟踪", variant: "success" };
    default:
      return { label: code || "变更", badgeText: code || "变更", variant: "neutral" };
  }
}

function splitPathParts(filePath: string): { fileName: string; dirName: string } {
  const normalized = normalizeReaderPath(filePath);
  const idx = normalized.lastIndexOf("/");
  if (idx < 0) return { fileName: normalized, dirName: "" };
  return {
    fileName: normalized.slice(idx + 1),
    dirName: normalized.slice(0, idx),
  };
}

export interface FlattenedFileTreeRow {
  readonly entry: ReaderFileEntry;
  readonly normalizedPath: string;
  readonly depth: number;
  readonly expanded: boolean;
}

/** 将可见文件树展平为一维虚拟滚动列表，支持 2,000+ 文件 60fps 滚动渲染。 */
export function flattenVisibleFileTree(
  nodes: ReadonlyArray<ReaderFileEntry>,
  expandedSet: ReadonlySet<string>,
  isFiltering: boolean,
): ReadonlyArray<FlattenedFileTreeRow> {
  const flat: FlattenedFileTreeRow[] = [];
  const walk = (items: ReadonlyArray<ReaderFileEntry>, depth: number) => {
    for (const node of items) {
      const normalizedPath = normalizeReaderPath(node.path);
      const expanded = node.isDirectory ? isFiltering || expandedSet.has(normalizedPath) : false;
      flat.push({ entry: node, normalizedPath, depth, expanded });
      if (node.isDirectory && expanded && node.children && node.children.length > 0) {
        walk(node.children, depth + 1);
      }
    }
  };
  walk(nodes, 0);
  return flat;
}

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

export interface FilesTreeViewProps {
  tab: ReaderTab;
  allowHtmlPreview?: boolean;
  onFilterChange: (query: string) => void;
  onToggleDir: (dirPath: string) => void;
  onOpenFile: (path: string, line?: number | null) => void;
  onOpenHtmlPreview: (path: string) => void;
  onItemContextMenu?: (event: MouseEvent<HTMLElement>, target: ReaderFileContextTarget) => void;
  onItemHoverPrefetch?: (target: ReaderFileContextTarget) => void;
  onItemHoverCancel?: () => void;
  onRefresh?: () => void;
  onScrollTopChange: (scrollTop: number) => void;
}

export function FilesTreeView({
  tab,
  allowHtmlPreview = true,
  onFilterChange,
  onToggleDir,
  onOpenFile,
  onOpenHtmlPreview,
  onItemContextMenu,
  onItemHoverPrefetch,
  onItemHoverCancel,
  onRefresh,
  onScrollTopChange,
}: FilesTreeViewProps) {
  const { ref: scrollRef, handleScroll } = useRestoredScrollTop(tab.id, tab.scrollTop, onScrollTopChange);
  // 用户要求“文件”右键/手机长按复用会话同款右键菜单，不在此处再拼一套操作列表；
  // PC 和安卓独立窗口入口由底层按文件类型与平台自动控制。
  const longPress = useLongPressContextMenu(onItemContextMenu);
  const entries = tab.filesData ?? [];
  const filteredEntries = useMemo(() => filterFileTree(entries, tab.filterQuery), [entries, tab.filterQuery]);
  const expandedSet = useMemo(() => new Set(tab.expandedDirs), [tab.expandedDirs]);
  const isFiltering = tab.filterQuery.trim().length > 0;
  const flatRows = useMemo(() => flattenVisibleFileTree(filteredEntries, expandedSet, isFiltering), [filteredEntries, expandedSet, isFiltering]);

  const treeVirtualizer = useVirtualizer({
    count: flatRows.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: () => FILE_TREE_ROW_HEIGHT_PX,
    getItemKey: idx => flatRows[idx]?.normalizedPath ?? idx,
    overscan: 12,
  });

  const virtualTreeRows = treeVirtualizer.getVirtualItems();

  return (
    <div className="flex min-h-0 flex-1 flex-col" data-reader-view="files">
      <div className="flex shrink-0 items-center gap-2 border-b border-line px-3 py-2">
        <SearchInput
          size="sm"
          value={tab.filterQuery}
          placeholder="过滤文件路径…"
          aria-label="过滤项目文件"
          onValueChange={onFilterChange}
          className="min-w-0 flex-1"
        />
        {/* 用户要求第一阶段补充手动刷新；两页只增加同一个刷新动作，不增加审阅或 Git 写操作。 */}
        {onRefresh ? (
          <Button variant="secondary" size="sm" iconOnly aria-label="刷新文件列表" title="刷新" onClick={onRefresh}>
            <Icon name="refresh" size={16} />
          </Button>
        ) : null}
      </div>

      {/* 遵循 DESIGN.md 第 31.1 条与用户要求：使用常驻固定 28px 元信息栏替代反复显隐的 listStatus，
          搜索或切换目录时文件树顶边坐标 0px 跳动，且不再在搜索框与列表间插入“正在搜索项目文件…”。 */}
      <div className="flex h-7 min-h-7 shrink-0 items-center justify-between gap-2 border-b border-line bg-side/40 px-3 text-[0.78571rem] text-muted">
        <span className="min-w-0 truncate">{tab.sourceProjectId ? `项目 ${tab.sourceProjectId}` : "当前工作区"}</span>
        <span className="shrink-0 tabular-nums">{entries.length > 0 ? `${flatRows.length} 项可见` : tab.loadState === "loading" ? "读取中" : "0 项"}</span>
      </div>

      <div ref={scrollRef} onScroll={handleScroll} className="min-h-0 flex-1 overflow-y-auto overscroll-contain">
        {tab.loadState === "loading" && entries.length === 0 ? (
          <StateStage className="px-4">
            <StateBlock kind="loading" title="正在读取项目文件…" />
          </StateStage>
        ) : tab.loadState === "error" && entries.length === 0 ? (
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
        ) : entries.length === 0 ? (
          <StateStage className="px-4">
            <StateBlock kind="empty" title="当前工作区暂无可浏览文件" description="请先选择有效会话或项目目录。" />
          </StateStage>
        ) : flatRows.length === 0 ? (
          <StateStage className="px-4">
            <StateBlock
              kind="no-results"
              title="没有匹配的文件"
              description={`未找到包含「${tab.filterQuery.trim()}」的路径。`}
              actions={
                <Button variant="secondary" size="sm" onClick={() => onFilterChange("")}>
                  清除筛选
                </Button>
              }
            />
          </StateStage>
        ) : (
          <div role="tree" aria-label="项目文件树" className="py-1.5">
            <div style={{ height: `${treeVirtualizer.getTotalSize()}px`, position: "relative", width: "100%" }}>
              {virtualTreeRows.map(virtualRow => {
                const flatRow = flatRows[virtualRow.index];
                if (!flatRow) return null;
                const { entry: node, normalizedPath, depth, expanded } = flatRow;
                const paddingLeftPx = 12 + depth * 16;
                const ctxTarget: ReaderFileContextTarget = {
                  kind: node.isDirectory ? "directory" : "file",
                  path: normalizedPath,
                  absolutePath: node.absolutePath,
                  sourceThreadId: tab.sourceThreadId,
                  sourceProjectId: tab.sourceProjectId,
                };

                if (node.isDirectory) {
                  return (
                    <div
                      key={virtualRow.key}
                      role="treeitem"
                      aria-level={depth + 1}
                      aria-expanded={expanded}
                      data-index={virtualRow.index}
                      ref={treeVirtualizer.measureElement}
                      style={{
                        position: "absolute",
                        top: 0,
                        left: 0,
                        width: "100%",
                        transform: `translateY(${virtualRow.start}px)`,
                      }}
                    >
                      <button
                        type="button"
                        onClick={() => onToggleDir(normalizedPath)}
                        onContextMenu={event => onItemContextMenu?.(event, ctxTarget)}
                        onTouchStart={event => longPress.onTouchStart(event, ctxTarget)}
                        onTouchMove={longPress.onTouchMove}
                        onTouchEnd={longPress.onTouchEnd}
                        onTouchCancel={longPress.onTouchCancel}
                        onPointerEnter={() => onItemHoverPrefetch?.(ctxTarget)}
                        onPointerLeave={() => onItemHoverCancel?.()}
                        style={{ paddingLeft: `${paddingLeftPx}px` }}
                        className={cn(
                          "elves-focus-ring flex h-8 w-full items-center gap-1.5 pr-3 text-left text-[0.92857rem] text-fg",
                          "border-0 bg-transparent cursor-pointer transition-colors duration-150 hover:bg-hover",
                        )}
                      >
                        <Icon name={expanded ? "chevronDown" : "chevronRight"} size={14} className="text-muted" />
                        <FileIcon folder expanded={expanded} />
                        <span className="min-w-0 flex-1 truncate">{displayWorkspaceName(node.name || normalizedPath)}</span>
                        <FileEntryTrailingMeta entry={node} />
                      </button>
                    </div>
                  );
                }

                // 用户要求：超过 4 MiB 的 HTML 不走隔离预览租约，文件树点击直接以分块源码滚动加载打开。
                const htmlCapable =
                  allowHtmlPreview && isHtmlFilePath(normalizedPath) && !(typeof node.size === "number" && node.size > HTML_PREVIEW_MAX_BYTES);
                const isUnsupported = node.kind === "unsupported";

                return (
                  <div
                    key={virtualRow.key}
                    role="treeitem"
                    aria-level={depth + 1}
                    data-index={virtualRow.index}
                    ref={treeVirtualizer.measureElement}
                    onContextMenu={event => onItemContextMenu?.(event, ctxTarget)}
                    onTouchStart={event => longPress.onTouchStart(event, ctxTarget)}
                    onTouchMove={longPress.onTouchMove}
                    onTouchEnd={longPress.onTouchEnd}
                    onTouchCancel={longPress.onTouchCancel}
                    onPointerEnter={() => onItemHoverPrefetch?.(ctxTarget)}
                    onPointerLeave={() => onItemHoverCancel?.()}
                    style={{
                      position: "absolute",
                      top: 0,
                      left: 0,
                      width: "100%",
                      transform: `translateY(${virtualRow.start}px)`,
                    }}
                    className="group relative flex min-h-8 items-center transition-colors duration-150 hover:bg-hover"
                  >
                    <button
                      type="button"
                      disabled={isUnsupported}
                      title={displayWorkspacePath(normalizedPath)}
                      onClick={() => (htmlCapable ? onOpenHtmlPreview(normalizedPath) : onOpenFile(normalizedPath))}
                      style={{ paddingLeft: `${paddingLeftPx + 18}px` }}
                      className={cn(
                        "elves-focus-ring flex h-8 min-w-0 flex-1 items-center gap-1.5 border-0 bg-transparent pr-3 text-left text-[0.92857rem] text-fg",
                        isUnsupported ? "cursor-not-allowed opacity-60 outline-none" : "cursor-pointer outline-none",
                      )}
                    >
                      <FileIcon path={normalizedPath} />
                      <span className="min-w-0 flex-1 truncate">{displayWorkspaceName(node.name || normalizedPath)}</span>
                      <FileEntryTrailingMeta
                        entry={node}
                        className={htmlCapable ? "transition-opacity duration-150 group-hover:opacity-0 group-focus-within:opacity-0" : undefined}
                      />
                    </button>
                    {htmlCapable ? (
                      <div className="pointer-events-none absolute top-1/2 right-2 flex shrink-0 -translate-y-1/2 items-center gap-1 rounded-[4px] bg-hover pl-1 opacity-0 transition-opacity duration-150 group-hover:pointer-events-auto group-hover:opacity-100 group-focus-within:pointer-events-auto group-focus-within:opacity-100">
                        <Button
                          variant="ghost"
                          size="sm"
                          compact
                          aria-label={`查看源码：${node.name}`}
                          onClick={() => onOpenFile(normalizedPath)}
                          className="h-6 min-h-6 min-w-0 px-1.5"
                        >
                          源码
                        </Button>
                        <Button
                          variant="secondary"
                          size="sm"
                          compact
                          aria-label={`沙盒预览：${node.name}`}
                          onClick={() => onOpenHtmlPreview(normalizedPath)}
                          className="h-6 min-h-6 min-w-0 px-1.5"
                        >
                          预览
                        </Button>
                      </div>
                    ) : null}
                  </div>
                );
              })}
            </div>
          </div>
        )}
      </div>
    </div>
  );
}

export interface ChangesListViewProps {
  tab: ReaderTab;
  onFilterChange: (query: string) => void;
  onOpenDiff: (entry: ReaderChangeEntry) => void;
  onItemContextMenu?: (event: MouseEvent<HTMLElement>, target: ReaderFileContextTarget) => void;
  onItemHoverPrefetch?: (target: ReaderFileContextTarget) => void;
  onItemHoverCancel?: () => void;
  onRefresh?: () => void;
  onScrollTopChange: (scrollTop: number) => void;
}

export function ChangesListView({
  tab,
  onFilterChange,
  onOpenDiff,
  onItemContextMenu,
  onItemHoverPrefetch,
  onItemHoverCancel,
  onRefresh,
  onScrollTopChange,
}: ChangesListViewProps) {
  const { ref: scrollRef, handleScroll } = useRestoredScrollTop(tab.id, tab.scrollTop, onScrollTopChange);
  // 用户要求“变更”右键/手机长按使用会话同款右键菜单，独立预览仍保留仓库及暂存分区，不把多仓库同名文件替换成工作区文件预览。
  const longPress = useLongPressContextMenu(onItemContextMenu);
  const [collapsedRepos, setCollapsedRepos] = useState<ReadonlySet<string>>(() => new Set());
  const [collapsedSections, setCollapsedSections] = useState<ReadonlySet<string>>(() => new Set());
  const entries = tab.changesData ?? [];
  const meta = tab.changesMeta;
  const needle = tab.filterQuery.trim();

  const repoGroups = useMemo(() => groupChangesByRepository(entries, meta, tab.filterQuery), [entries, meta, tab.filterQuery]);
  const totalVisibleFiles = useMemo(() => repoGroups.reduce((sum, repo) => sum + repo.fileCount, 0), [repoGroups]);

  const toggleRepo = (repoKey: string) => {
    setCollapsedRepos(prev => {
      const next = new Set(prev);
      if (next.has(repoKey)) next.delete(repoKey);
      else next.add(repoKey);
      return next;
    });
  };

  const toggleSection = (sectionKey: string) => {
    setCollapsedSections(prev => {
      const next = new Set(prev);
      if (next.has(sectionKey)) next.delete(sectionKey);
      else next.add(sectionKey);
      return next;
    });
  };

  return (
    <div className="flex min-h-0 flex-1 flex-col" data-reader-view="changes">
      <div className="flex shrink-0 items-center gap-2 border-b border-line px-3 py-2">
        <SearchInput
          size="sm"
          value={tab.filterQuery}
          placeholder="搜索变更文件路径…"
          aria-label="搜索变更文件"
          onValueChange={onFilterChange}
          className="min-w-0 flex-1"
        />
        {onRefresh ? (
          <Button variant="secondary" size="sm" iconOnly aria-label="刷新变更列表" title="刷新" onClick={onRefresh}>
            <Icon name="refresh" size={16} />
          </Button>
        ) : null}
      </div>

      {meta?.truncated || meta?.message ? (
        <div role="status" className="shrink-0 border-b border-line bg-side/50 px-3 py-1.5 text-[length:var(--control-font-size-sm,12px)] text-warning-text">
          {meta.message || "变更较多，仅显示部分文件，可刷新或缩小范围后重试。"}
        </div>
      ) : null}

      <div ref={scrollRef} onScroll={handleScroll} className="min-h-0 flex-1 overflow-y-auto overscroll-contain">
        {tab.loadState === "loading" && entries.length === 0 ? (
          <StateStage className="px-4">
            <StateBlock kind="loading" title="正在读取 Git 变更…" />
          </StateStage>
        ) : tab.loadState === "error" && entries.length === 0 ? (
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
        ) : entries.length === 0 && repoGroups.length === 0 ? (
          <StateStage className="px-4">
            <StateBlock kind="empty" title="当前工作区没有未提交变更" description={meta?.message || "工作目录干净，暂无需要查看的差异。"} />
          </StateStage>
        ) : totalVisibleFiles === 0 && repoGroups.every(repo => !repo.error) ? (
          <StateStage className="px-4">
            <StateBlock
              kind="no-results"
              title="没有匹配的变更文件"
              description={`未找到包含「${needle}」的变更项。`}
              actions={
                <Button variant="secondary" size="sm" onClick={() => onFilterChange("")}>
                  清除筛选
                </Button>
              }
            />
          </StateStage>
        ) : (
          <div className="divide-y divide-line">
            {repoGroups.map(repo => {
              const isRepoCollapsed = !needle && collapsedRepos.has(repo.key);
              return (
                <div key={repo.key} data-change-repo={repo.path || "root"} className="flex flex-col">
                  {repo.useRepoHeader ? (
                    <button
                      type="button"
                      aria-expanded={!isRepoCollapsed}
                      title={repo.root || repo.label}
                      onClick={() => toggleRepo(repo.key)}
                      className={cn(
                        "elves-focus-ring flex min-h-9 w-full items-center justify-between gap-2 border-0 border-b border-line/70 bg-side/90 px-3 py-1.5 text-left",
                        "cursor-pointer transition-colors duration-150 hover:bg-hover",
                      )}
                    >
                      {/* 用户要求路径与分支清楚区分：路径和带图标、边框的分支标签使用独立元素，长文本分别省略。 */}
                      <span className="flex min-w-0 flex-1 items-center gap-1.5">
                        <Icon name={isRepoCollapsed ? "chevronRight" : "chevronDown"} size={14} className="text-muted" />
                        <span className="min-w-0 flex-1 truncate text-[0.85714rem] font-semibold text-fg">{repo.label}</span>
                        {repo.branchLabel ? (
                          <Badge variant="info" size="sm" title={`Git 分支：${repo.branchLabel}`} className="shrink-0 border border-line">
                            <Icon name="gitBranch" size={13} />
                            <span className="max-w-[120px] truncate">{repo.branchLabel}</span>
                          </Badge>
                        ) : null}
                      </span>
                      <span className="flex shrink-0 items-center gap-1.5 font-mono text-[0.78571rem] tabular-nums">
                        {repo.additions > 0 ? <span className="text-success-text">+{repo.additions}</span> : null}
                        {repo.deletions > 0 ? <span className="text-danger-text">-{repo.deletions}</span> : null}
                        <Badge variant="neutral" size="sm">
                          {repo.fileCount}
                        </Badge>
                      </span>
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
                        const secKey = `${repo.key}::${group.section}`;
                        const isSecCollapsed = !needle && collapsedSections.has(secKey);
                        return (
                          <section key={secKey} aria-label={`${repo.label} ${group.label}`}>
                            <button
                              type="button"
                              aria-expanded={!isSecCollapsed}
                              onClick={() => toggleSection(secKey)}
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
                                  const { fileName, dirName } = splitPathParts(item.path);
                                  const statusMeta = formatChangeStatusMeta(item.status);
                                  const rowKey = `${item.repository ?? ""}::${item.section}::${item.path}`;
                                  const ctxTarget: ReaderFileContextTarget = {
                                    kind: "change",
                                    path: item.path,
                                    repository: item.repository,
                                    section: item.section,
                                    status: item.status,
                                    sourceThreadId: tab.sourceThreadId,
                                    sourceProjectId: tab.sourceProjectId,
                                    changeEntry: item,
                                  };

                                  return (
                                    <button
                                      key={rowKey}
                                      type="button"
                                      title={
                                        item.oldPath
                                          ? `${displayWorkspacePath(item.oldPath)} → ${displayWorkspacePath(item.path)}`
                                          : displayWorkspacePath(item.path)
                                      }
                                      onClick={() => onOpenDiff(item)}
                                      onContextMenu={event => onItemContextMenu?.(event, ctxTarget)}
                                      onTouchStart={event => longPress.onTouchStart(event, ctxTarget)}
                                      onTouchMove={longPress.onTouchMove}
                                      onTouchEnd={longPress.onTouchEnd}
                                      onTouchCancel={longPress.onTouchCancel}
                                      onPointerEnter={() => onItemHoverPrefetch?.(ctxTarget)}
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
                                          {!repo.useRepoHeader && item.repository ? (
                                            <Badge variant="neutral" size="sm">
                                              {item.repository}
                                            </Badge>
                                          ) : null}
                                        </div>
                                        {dirName || item.oldPath ? (
                                          <span className="truncate text-[0.78571rem] text-muted">
                                            {item.oldPath
                                              ? `${displayWorkspacePath(item.oldPath)} → ${displayWorkspacePath(item.path)}`
                                              : displayWorkspacePath(dirName)}
                                          </span>
                                        ) : null}
                                      </div>

                                      <div className="flex shrink-0 items-center gap-2">
                                        {typeof item.additions === "number" || typeof item.deletions === "number" ? (
                                          <span className="inline-flex items-center gap-1 font-mono text-[0.78571rem] tabular-nums">
                                            {typeof item.additions === "number" && item.additions > 0 ? (
                                              <span className="text-success-text">+{item.additions}</span>
                                            ) : null}
                                            {typeof item.deletions === "number" && item.deletions > 0 ? (
                                              <span className="text-danger-text">-{item.deletions}</span>
                                            ) : null}
                                          </span>
                                        ) : null}
                                        <Badge variant={statusMeta.variant} size="sm">
                                          {statusMeta.badgeText}
                                        </Badge>
                                      </div>
                                    </button>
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
            })}
          </div>
        )}
      </div>
    </div>
  );
}
