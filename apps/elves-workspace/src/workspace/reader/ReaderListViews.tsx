import { Badge, Button, FileIcon, Icon, SearchInput, StateBlock, StateStage, cn } from "@elves/ui";
import { useVirtualizer } from "@tanstack/react-virtual";
import { type MouseEvent, type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  type ChangesRepositoryGroup,
  HTML_PREVIEW_MAX_BYTES,
  type ReaderChangeEntry,
  type ReaderFileContextTarget,
  type ReaderFileEntry,
  type ReaderGitBranchInfo,
  type ReaderTab,
  displayWorkspaceName,
  displayWorkspacePath,
  formatChangesSummaryLine,
  formatFileEntryMetaLabel,
  formatGitBranchLabel,
  groupChangesByRepository,
  isHtmlFilePath,
  normalizeReaderPath,
  resolveFileEntryRepositoryBranch,
} from "./readerStore";
import { useLongPressContextMenu } from "./useReaderHooks";

/*
 * 工作区右侧列表类视图（files 文件树 + changes 多仓库变更列表）：
 * - FilesTreeView：基于 @tanstack/react-virtual 虚拟化可见节点，支持 2,000+ 文件 60fps 滚动、目录展开持久化与右键菜单；
 * - ChangesListView：多仓库折叠分组 + Git 分支徽章 + 增删统计 + 截断/错误提示 + 右键菜单。
 */

const NATURAL_COLLATOR = new Intl.Collator("zh-Hans-CN", { numeric: true, sensitivity: "base" });
// 按 v0.1.3 基线还原（UIP-0328 桌面与手机连带，对齐 style.css:3487,3604-3606）：文件树目录行与文件行统一 30px 固定行高。
const FILE_TREE_ROW_HEIGHT_PX = 30;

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
  onToggleDir: (dirPath: string) => void;
  onOpenFile: (path: string, line?: number | null, preferSource?: boolean) => void;
  onOpenHtmlPreview: (path: string) => void;
  onItemContextMenu?: (event: MouseEvent<HTMLElement>, target: ReaderFileContextTarget) => void;
  onItemHoverPrefetch?: (target: ReaderFileContextTarget) => void;
  onItemHoverCancel?: () => void;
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
  readonly longPress: ReturnType<typeof useLongPressContextMenu>;
  readonly actions: FilesTreeRowActions;
}

function FilesTreeRow({ flatRow, virtualStart, virtualIndex, measureElement, allowHtmlPreview, tab, longPress, actions }: FilesTreeRowProps) {
  const { entry: node, normalizedPath, depth, expanded } = flatRow;
  const rowTitle = displayWorkspacePath(normalizedPath);
  const depthIndentStyle = depth > 0 ? { paddingLeft: `${6 + depth * 18}px` } : undefined;
  const ctxTarget: ReaderFileContextTarget = {
    kind: node.isDirectory ? "directory" : "file",
    path: normalizedPath,
    absolutePath: node.absolutePath,
    sourceThreadId: tab.sourceThreadId,
    sourceProjectId: tab.sourceProjectId,
  };
  // 用户要求：超过 4 MiB 的 HTML 不走隔离预览租约，文件树点击直接以分块源码滚动加载打开。
  const htmlCapable =
    !node.isDirectory && allowHtmlPreview && isHtmlFilePath(normalizedPath) && !(typeof node.size === "number" && node.size > HTML_PREVIEW_MAX_BYTES);
  const isUnsupported = !node.isDirectory && node.kind === "unsupported";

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
        onClick={() =>
          node.isDirectory
            ? actions.onToggleDir(normalizedPath)
            : htmlCapable
              ? actions.onOpenHtmlPreview(normalizedPath)
              : actions.onOpenFile(normalizedPath, null, isHtmlFilePath(normalizedPath))
        }
        onContextMenu={event => actions.onItemContextMenu?.(event, ctxTarget)}
        onTouchStart={event => longPress.onTouchStart(event, ctxTarget)}
        onTouchMove={longPress.onTouchMove}
        onTouchEnd={longPress.onTouchEnd}
        onTouchCancel={longPress.onTouchCancel}
        onPointerEnter={() => {
          if (!node.isDirectory) actions.onItemHoverPrefetch?.(ctxTarget);
        }}
        onPointerLeave={() => actions.onItemHoverCancel?.()}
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
        <div className="pointer-events-none absolute top-1/2 right-1.5 flex shrink-0 -translate-y-1/2 items-center gap-1 rounded-[4px] bg-hover pl-1 opacity-0 transition-opacity duration-150 group-hover:pointer-events-auto group-hover:opacity-100 group-focus-within:pointer-events-auto group-focus-within:opacity-100">
          <Button
            variant="ghost"
            size="sm"
            compact
            aria-label={`查看源码：${node.name}`}
            onClick={() => actions.onOpenFile(normalizedPath)}
            className="h-6 min-h-6 min-w-0 px-1.5"
          >
            源码
          </Button>
          <Button
            variant="secondary"
            size="sm"
            compact
            aria-label={`沙盒预览：${node.name}`}
            onClick={() => actions.onOpenHtmlPreview(normalizedPath)}
            className="h-6 min-h-6 min-w-0 px-1.5"
          >
            预览
          </Button>
        </div>
      ) : null}
    </div>
  );
}

export function FilesTreeView({
  tab,
  hideDetailHeader = false,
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
  const filesSubPath = tab.filesMeta?.path ?? tab.path;
  const filesHeaderPath = tab.filesMeta?.root
    ? filesSubPath
      ? `${tab.filesMeta.root}/${filesSubPath}`
      : tab.filesMeta.root
    : filesSubPath || "当前会话工作目录";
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
  const showTree = entries.length > 0 && flatRows.length > 0;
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
        <div className="flex shrink-0 items-center px-[14px] pt-[10px]">
          <SearchInput
            size="md"
            showSearchIcon={false}
            value={tab.filterQuery}
            placeholder="搜索项目文件"
            aria-label="搜索项目文件"
            clearLabel="清除项目文件搜索"
            onValueChange={onFilterChange}
            className="session-tools-file-search-control session-files-search-host min-w-0 flex-1 bg-side text-[length:var(--control-font-size-sm,12px)] leading-[1.4]"
            inputClassName="session-tools-file-search"
          />
        </div>

        {/* 遵循 DESIGN.md 第 31.1 条与用户要求：使用常驻固定 28px 元信息栏替代反复显隐的 listStatus，
            搜索或切换目录时文件树顶边坐标 0px 跳动，且不再在搜索框与列表间插入“正在搜索项目文件…”。 */}
        <div className="flex h-7 min-h-7 shrink-0 items-center justify-between gap-2 border-b border-line bg-side/40 px-3 text-[0.78571rem] text-muted">
          <span className="min-w-0 truncate">{tab.sourceProjectId ? `项目 ${tab.sourceProjectId}` : "当前工作区"}</span>
          <span className="shrink-0 tabular-nums">{entries.length > 0 ? `${flatRows.length} 项可见` : tab.loadState === "loading" ? "读取中" : "0 项"}</span>
        </div>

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
                    longPress={longPress}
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
  onItemHoverCancel?: () => void;
  onRefresh?: () => void;
  onScrollTopChange: (scrollTop: number) => void;
}

function ChangesRepoGroupSection({
  repo,
  needle,
  isRepoCollapsed,
  collapsedSections,
  sourceThreadId,
  sourceProjectId,
  longPress,
  onToggleRepo,
  onToggleSection,
  onOpenDiff,
  onItemContextMenu,
  onItemHoverPrefetch,
  onItemHoverCancel,
}: {
  readonly repo: ChangesRepositoryGroup;
  readonly needle: string;
  readonly isRepoCollapsed: boolean;
  readonly collapsedSections: ReadonlySet<string>;
  readonly sourceThreadId?: string;
  readonly sourceProjectId?: string;
  readonly longPress: ReturnType<typeof useLongPressContextMenu>;
  readonly onToggleRepo: (repoKey: string) => void;
  readonly onToggleSection: (sectionKey: string) => void;
  readonly onOpenDiff: (entry: ReaderChangeEntry) => void;
  readonly onItemContextMenu?: (event: MouseEvent<HTMLElement>, target: ReaderFileContextTarget) => void;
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
            const secKey = `${repo.key}::${group.section}`;
            const isSecCollapsed = !needle && collapsedSections.has(secKey);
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
                      const { fileName, dirName } = splitPathParts(item.path);
                      const statusMeta = formatChangeStatusMeta(item.status);
                      const rowKey = `${item.repository ?? ""}::${item.section}::${item.path}`;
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
                          key={rowKey}
                          type="button"
                          title={item.oldPath ? `${displayWorkspacePath(item.oldPath)} → ${displayWorkspacePath(item.path)}` : displayWorkspacePath(item.path)}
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
                                {item.oldPath ? `${displayWorkspacePath(item.oldPath)} → ${displayWorkspacePath(item.path)}` : displayWorkspacePath(dirName)}
                              </span>
                            ) : null}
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
  const changesHeaderPath = meta?.root || "当前会话工作目录";
  const changesSummaryText = tab.loadState === "loading" && entries.length === 0 && !meta?.repositories?.length ? "" : formatChangesSummaryLine(entries, meta);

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
                variant="ghost"
                size="sm"
                iconOnly
                aria-label="刷新变更"
                title="刷新变更"
                onClick={onRefresh}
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

        {/* 按 v0.1.3 基线还原（UIP-0346）：恢复搜索框下方仓库与变更数量汇总行（如「2 个仓库 · 1 项变更」），下方保留 UIP-0353 琥珀色告警横条。 */}
        {changesSummaryText ? (
          <p role="status" className="session-tools-status m-0 shrink-0 px-[14px] py-2 text-[0.78571rem] leading-[1.7] text-fg-secondary">
            {changesSummaryText}
          </p>
        ) : null}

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
              {repoGroups.map(repo => (
                <ChangesRepoGroupSection
                  key={repo.key}
                  repo={repo}
                  needle={needle}
                  isRepoCollapsed={!needle && collapsedRepos.has(repo.key)}
                  collapsedSections={collapsedSections}
                  sourceThreadId={tab.sourceThreadId}
                  sourceProjectId={tab.sourceProjectId}
                  longPress={longPress}
                  onToggleRepo={toggleRepo}
                  onToggleSection={toggleSection}
                  onOpenDiff={onOpenDiff}
                  onItemContextMenu={onItemContextMenu}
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
