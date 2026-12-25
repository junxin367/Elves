import { cn } from "@elves/ui";
import { useVirtualizer } from "@tanstack/react-virtual";
import { type FocusEvent, type KeyboardEvent, type MouseEvent, type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  type FlattenedSidebarEmptyProjectRow,
  type FlattenedSidebarItem,
  type FlattenedSidebarLoadMoreRow,
  type FlattenedSidebarProjectRow,
  type FlattenedSidebarSectionRow,
  type FlattenedSidebarThreadRow,
  type FlattenSidebarTreeOptions,
  type PressFreezeGate,
  createPressFreezeGate,
  flattenSidebarTree,
  SIDEBAR_EMPTY_PROJECT_ROW_HEIGHT_PX,
  SIDEBAR_LOAD_MORE_ROW_HEIGHT_PX,
  SIDEBAR_PROJECT_ROW_HEIGHT_PX,
  SIDEBAR_SECTION_ROW_HEIGHT_PX,
  SIDEBAR_THREAD_ROW_HEIGHT_PX,
  type SidebarTreeFilter,
  type VirtualSidebarProjectGroup,
  type VirtualSidebarThread,
} from "./sidebarTree";

export {
  flattenSidebarTree,
  SIDEBAR_EMPTY_PROJECT_ROW_HEIGHT_PX,
  SIDEBAR_LOAD_MORE_ROW_HEIGHT_PX,
  SIDEBAR_PROJECT_ROW_HEIGHT_PX,
  SIDEBAR_SECTION_ROW_HEIGHT_PX,
  SIDEBAR_THREAD_ROW_HEIGHT_PX,
  type FlattenedSidebarEmptyProjectRow,
  type FlattenedSidebarItem,
  type FlattenedSidebarLoadMoreRow,
  type FlattenedSidebarProjectRow,
  type FlattenedSidebarSectionRow,
  type FlattenedSidebarThreadRow,
  type FlattenSidebarTreeOptions,
  type SidebarTreeFilter,
  type VirtualSidebarProjectGroup,
  type VirtualSidebarThread,
};

export interface SidebarRowRenderContext {
  readonly index: number;
  readonly isSelected: boolean;
  readonly isFocused: boolean;
}

export interface VirtualizedSidebarListProps {
  /** 项目分组列表 */
  readonly groups: readonly VirtualSidebarProjectGroup[];
  /** 置顶会话列表 */
  readonly pinnedThreads?: readonly VirtualSidebarThread[];
  /** 按 6072e9be6 恢复（LP-0005）：旧位置 assets/harness/features/sidebar/list.js:1854-1862；项目视图底部无项目归属「最近」会话列表 */
  readonly recentThreads?: readonly VirtualSidebarThread[];
  /** 已折叠的项目 ID 集合 */
  readonly collapsedProjectIds?: ReadonlySet<string> | readonly string[] | null;
  /** 关键词或完整筛选条件 */
  readonly filter?: string | SidebarTreeFilter | null;
  /** 外部预过滤时显式声明是否处于搜索态（搜索态强制展开全部折叠分区与项目） */
  readonly searchActive?: boolean;
  /** 置顶分区标题文案，默认“置顶” */
  readonly pinnedSectionLabel?: string;
  /** 置顶分区是否折叠 */
  readonly pinnedSectionCollapsed?: boolean;
  /** 是否在非置顶项目上方显示“项目”顶级分组头（对齐旧基线 sidebar/list.js:1849），默认 true */
  readonly showProjectsSection?: boolean;
  /** 项目顶级分组标题文案，默认“项目” */
  readonly projectsSectionLabel?: string;
  /** 项目顶级分组是否折叠 */
  readonly projectsSectionCollapsed?: boolean;
  /** 项目视图底部「最近」分区标题文案，默认“最近” */
  readonly recentSectionLabel?: string;
  /** 项目视图底部「最近」分区是否折叠 */
  readonly recentSectionCollapsed?: boolean;
  /** 是否在原项目下隐藏已置顶会话，默认 `true` */
  readonly deduplicatePinnedFromProjects?: boolean;
  /** 按 v0.1.3 基线还原（UIP-0092）：项目视图每组默认展示条数（非搜索态生效） */
  readonly projectThreadLimit?: number | null;
  /** 单组已展开条数覆盖表 */
  readonly expandedProjectLimits?: Readonly<Record<string, number>> | null;
  /** 点击项目内「查看更多」按钮回调 */
  readonly onExpandProjectLimit?: (projectId: string, totalCount: number) => void;
  /** 按 v0.1.3 基线还原（UIP-0093）：展开态空项目占位提示文案或按项目求值函数 */
  readonly emptyProjectHint?: FlattenSidebarTreeOptions["emptyProjectHint"];
  /** 当前选中会话 ID */
  readonly selectedThreadId?: string | null;
  /** 当前激活项目 ID（可选） */
  readonly activeProjectId?: string | null;
  /** 视口外预渲染行数，默认 8 */
  readonly overscan?: number;
  /** 自定义行高估计 */
  readonly estimateRowSize?: (item: FlattenedSidebarItem, index: number) => number;
  /** 点击或键盘确认会话行 */
  readonly onSelectThread?: (thread: VirtualSidebarThread, row: FlattenedSidebarThreadRow) => void;
  /** 切换项目折叠/展开状态 */
  readonly onToggleProject?: (projectId: string, nextCollapsed: boolean, row: FlattenedSidebarProjectRow) => void;
  /** 切换置顶分区折叠/展开状态 */
  readonly onTogglePinnedSection?: (nextCollapsed: boolean) => void;
  /** 切换“项目”顶级分组折叠/展开状态 */
  readonly onToggleProjectsSection?: (nextCollapsed: boolean) => void;
  /** 切换项目视图底部「最近」分区折叠/展开状态 */
  readonly onToggleRecentSection?: (nextCollapsed: boolean) => void;
  /** 自定义分区标题行内容 */
  readonly renderSectionRow?: (row: FlattenedSidebarSectionRow, context: SidebarRowRenderContext) => ReactNode;
  /** 自定义项目标题行内容 */
  readonly renderProjectRow?: (row: FlattenedSidebarProjectRow, context: SidebarRowRenderContext) => ReactNode;
  /** 自定义会话行内容 */
  readonly renderThreadRow?: (row: FlattenedSidebarThreadRow, context: SidebarRowRenderContext) => ReactNode;
  /** 按 6072e9be6 恢复（LP-0044）：按压期间冻结平铺列表重排，待 click/松手解锁后立即补绘最新快照 */
  readonly freezeUpdates?: boolean;
  /** 无结果空态 */
  readonly emptyState?: ReactNode;
  /** 滚动容器类名 */
  readonly className?: string;
  /** 列表无障碍标签 */
  readonly "aria-label"?: string;
}

type DisplaySidebarSectionRow = Omit<FlattenedSidebarSectionRow, "sectionId"> & {
  readonly sectionId: "pinned" | "projects" | "recent";
};

type DisplaySidebarItem = Exclude<FlattenedSidebarItem, FlattenedSidebarSectionRow> | DisplaySidebarSectionRow;

function hasSearchFilterQuery(filter: string | SidebarTreeFilter | null | undefined): boolean {
  if (typeof filter === "string") return filter.trim().length > 0;
  return Boolean(filter && typeof filter.query === "string" && filter.query.trim().length > 0);
}

/**
 * 在扁平化侧栏条目上按旧基线 `sidebar/list.js:1841-1856` 恢复顶级分组头：
 * - 置顶项目归入「置顶」分组（无置顶会话时自动补出「置顶」分组头，且随 pinnedSectionCollapsed 折叠）；
 * - 非置顶项目归入「项目」顶级分组头，并随 projectsSectionCollapsed 折叠/展开（搜索态下强制展开）。
 */
function buildDisplaySidebarItems(
  baseItems: readonly FlattenedSidebarItem[],
  options: {
    readonly pinnedSectionLabel: string;
    readonly pinnedSectionCollapsed: boolean;
    readonly showProjectsSection: boolean;
    readonly projectsSectionLabel: string;
    readonly projectsSectionCollapsed: boolean;
    readonly searchActive: boolean;
  },
): readonly DisplaySidebarItem[] {
  if (baseItems.length === 0) return baseItems;

  const effectivePinnedCollapsed = !options.searchActive && options.pinnedSectionCollapsed;
  const effectiveProjectsCollapsed = !options.searchActive && options.projectsSectionCollapsed;

  let hasPinnedSectionRow = false;
  let pinnedProjectCount = 0;
  let nonPinnedProjectCount = 0;
  for (const item of baseItems) {
    if (item.kind === "section" && item.sectionId === "pinned") hasPinnedSectionRow = true;
    else if (item.kind === "project") {
      if (item.pinned) pinnedProjectCount += 1;
      else nonPinnedProjectCount += 1;
    }
  }

  const result: DisplaySidebarItem[] = [];
  let insertedSyntheticPinnedHeader = false;
  let insertedProjectsHeader = false;
  let skipPinnedProjectThreads = false;
  let skipNonPinnedProjectThreads = false;

  for (const item of baseItems) {
    if (item.kind === "section") {
      skipPinnedProjectThreads = false;
      skipNonPinnedProjectThreads = false;
      result.push(item);
      continue;
    }

    if (item.kind === "project") {
      if (item.pinned) {
        if (!hasPinnedSectionRow && !insertedSyntheticPinnedHeader) {
          insertedSyntheticPinnedHeader = true;
          result.push({
            kind: "section",
            key: "section:pinned",
            sectionId: "pinned",
            label: options.pinnedSectionLabel,
            count: pinnedProjectCount,
            collapsed: effectivePinnedCollapsed,
            estimatedHeight: SIDEBAR_SECTION_ROW_HEIGHT_PX,
          });
        }
        skipNonPinnedProjectThreads = false;
        if (effectivePinnedCollapsed) {
          skipPinnedProjectThreads = true;
          continue;
        }
        skipPinnedProjectThreads = false;
        result.push(item);
        continue;
      }

      skipPinnedProjectThreads = false;
      if (options.showProjectsSection && !insertedProjectsHeader && nonPinnedProjectCount > 0) {
        insertedProjectsHeader = true;
        result.push({
          kind: "section",
          key: "section:projects",
          sectionId: "projects",
          label: options.projectsSectionLabel,
          count: nonPinnedProjectCount,
          collapsed: effectiveProjectsCollapsed,
          estimatedHeight: SIDEBAR_SECTION_ROW_HEIGHT_PX,
        });
      }
      if (options.showProjectsSection && effectiveProjectsCollapsed) {
        skipNonPinnedProjectThreads = true;
        continue;
      }
      skipNonPinnedProjectThreads = false;
      result.push(item);
      continue;
    }

    // thread / project-load-more / empty-project 子行随所属顶级分组一并折叠隐藏
    if (item.kind === "thread") {
      if (!item.isPinnedSection && (skipPinnedProjectThreads || skipNonPinnedProjectThreads)) {
        continue;
      }
      result.push(item);
      continue;
    }
    if (skipPinnedProjectThreads || skipNonPinnedProjectThreads) {
      continue;
    }
    result.push(item);
  }

  return result;
}

const DEFAULT_SIDEBAR_OVERSCAN = 8;

function ChevronIcon({ collapsed }: { readonly collapsed: boolean }) {
  return (
    <svg
      viewBox="0 0 16 16"
      width={12}
      height={12}
      fill="none"
      stroke="currentColor"
      strokeWidth={1.6}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      className={cn("shrink-0 text-muted transition-transform duration-150 motion-reduce:transition-none", collapsed ? "-rotate-90" : "rotate-0")}
    >
      <path d="M4.5 6.25 8 9.75l3.5-3.5" />
    </svg>
  );
}

function isRowInteractive(item: DisplaySidebarItem, hasPinnedToggle: boolean, hasProjectsToggle: boolean, hasRecentToggle: boolean): boolean {
  if (item.kind === "empty-project") return false;
  if (item.kind === "section") {
    if (item.sectionId === "projects") return hasProjectsToggle;
    if (item.sectionId === "recent") return hasRecentToggle;
    return hasPinnedToggle;
  }
  return true;
}

function findNextInteractiveIndex(
  items: readonly DisplaySidebarItem[],
  startIndex: number,
  step: 1 | -1,
  hasPinnedToggle: boolean,
  hasProjectsToggle: boolean,
  hasRecentToggle: boolean,
): number {
  const len = items.length;
  if (len === 0) return -1;
  let idx = startIndex + step;
  while (idx >= 0 && idx < len) {
    const item = items[idx];
    if (item && isRowInteractive(item, hasPinnedToggle, hasProjectsToggle, hasRecentToggle)) return idx;
    idx += step;
  }
  return -1;
}

function findEdgeInteractiveIndex(
  items: readonly DisplaySidebarItem[],
  edge: "first" | "last",
  hasPinnedToggle: boolean,
  hasProjectsToggle: boolean,
  hasRecentToggle: boolean,
): number {
  const len = items.length;
  if (len === 0) return -1;
  if (edge === "first") {
    for (let i = 0; i < len; i++) {
      const item = items[i];
      if (item && isRowInteractive(item, hasPinnedToggle, hasProjectsToggle, hasRecentToggle)) return i;
    }
    return -1;
  }
  for (let i = len - 1; i >= 0; i--) {
    const item = items[i];
    if (item && isRowInteractive(item, hasPinnedToggle, hasProjectsToggle, hasRecentToggle)) return i;
  }
  return -1;
}

function resolveThreadTitle(thread: VirtualSidebarThread): string {
  const title = thread.title?.trim();
  if (title) return title;
  return thread.id;
}

function isInteractiveDescendantEvent(target: EventTarget | null, currentTarget: EventTarget | null): boolean {
  if (typeof Element !== "function" || !(target instanceof Element) || target === currentTarget) return false;
  const interactive = target.closest('button, a, input, select, textarea, [role="button"], [role="menuitem"]');
  return Boolean(interactive && interactive !== currentTarget);
}

/**
 * 基于 `@tanstack/react-virtual` 的侧栏扁平化虚拟列表引擎。
 *
 * 严格遵循 `docs/product-standards/core/product-behavior.md#操作控件与内容的文字选择` 与 DESIGN.md 交互规范：
 * - 通过 `flattenSidebarTree` 在 O(N) 确定性展平置顶分组、项目分组标题与会话行；
 * - 轻量固定行高估计叠加 `measureElement` 动态测量，支持上千会话 60fps 流畅滚动；
 * - 所有操作行与标题控件统一应用 `select-none`（含 `-webkit-user-select: none`）禁选文字；
 * - 完整支持键盘上下导航（ArrowUp / ArrowDown / Home / End / ArrowLeft / ArrowRight / Enter / Space）
 *   及 `aria-selected` / `aria-current` / `aria-expanded` 无障碍状态。
 */
export function VirtualizedSidebarList({
  groups,
  pinnedThreads,
  recentThreads,
  collapsedProjectIds,
  filter,
  searchActive: explicitSearchActive,
  pinnedSectionLabel = "置顶",
  pinnedSectionCollapsed = false,
  showProjectsSection = true,
  projectsSectionLabel = "项目",
  projectsSectionCollapsed = false,
  recentSectionLabel = "最近",
  recentSectionCollapsed = false,
  deduplicatePinnedFromProjects = true,
  projectThreadLimit = null,
  expandedProjectLimits = null,
  onExpandProjectLimit,
  emptyProjectHint = null,
  selectedThreadId = null,
  activeProjectId = null,
  overscan = DEFAULT_SIDEBAR_OVERSCAN,
  estimateRowSize,
  onSelectThread,
  onToggleProject,
  onTogglePinnedSection,
  onToggleProjectsSection,
  onToggleRecentSection,
  renderSectionRow,
  renderProjectRow,
  renderThreadRow,
  freezeUpdates = false,
  emptyState,
  className,
  "aria-label": ariaLabel = "会话与项目侧栏列表",
}: VirtualizedSidebarListProps) {
  const scrollContainerRef = useRef<HTMLDivElement | null>(null);
  const rowControlRefs = useRef<Map<string, HTMLElement>>(new Map());
  const pendingFocusKeyRef = useRef<string | null>(null);

  const searchActive = explicitSearchActive === true || hasSearchFilterQuery(filter);

  const liveFlatItems = useMemo(() => {
    const baseItems = flattenSidebarTree(groups, {
      pinnedThreads,
      recentThreads,
      collapsedProjectIds,
      filter,
      searchActive,
      pinnedSectionLabel,
      pinnedSectionCollapsed,
      recentSectionLabel,
      recentSectionCollapsed,
      deduplicatePinnedFromProjects,
      projectThreadLimit,
      expandedProjectLimits,
      emptyProjectHint,
    });
    return buildDisplaySidebarItems(baseItems, {
      pinnedSectionLabel,
      pinnedSectionCollapsed,
      showProjectsSection,
      projectsSectionLabel,
      projectsSectionCollapsed,
      searchActive,
    });
  }, [
    groups,
    pinnedThreads,
    recentThreads,
    collapsedProjectIds,
    filter,
    pinnedSectionLabel,
    pinnedSectionCollapsed,
    showProjectsSection,
    projectsSectionLabel,
    projectsSectionCollapsed,
    recentSectionLabel,
    recentSectionCollapsed,
    searchActive,
    deduplicatePinnedFromProjects,
    projectThreadLimit,
    expandedProjectLimits,
    emptyProjectHint,
  ]);

  // 按 6072e9be6 恢复（LP-0044）：旧位置 assets/harness/features/sidebar/list.js:1265-1335；
  // 左键按压项目视图行/分组头/加载更多期间冻结 flatItems 重排，松手或 click 解锁后立即提交最新条目。
  const pressFreezeGateRef = useRef<PressFreezeGate<readonly DisplaySidebarItem[]> | null>(null);
  if (!pressFreezeGateRef.current) {
    pressFreezeGateRef.current = createPressFreezeGate<readonly DisplaySidebarItem[]>();
  }
  const flatItems = pressFreezeGateRef.current.resolve(liveFlatItems, freezeUpdates);

  const hasPinnedToggle = typeof onTogglePinnedSection === "function";
  const hasProjectsToggle = typeof onToggleProjectsSection === "function";
  const hasRecentToggle = typeof onToggleRecentSection === "function";

  // 维护当前键盘 roving focus 所在行的稳定键
  const [focusedKey, setFocusedKey] = useState<string | null>(null);

  const effectiveFocusedKey = useMemo(() => {
    if (focusedKey && flatItems.some(item => item.key === focusedKey && isRowInteractive(item, hasPinnedToggle, hasProjectsToggle, hasRecentToggle))) {
      return focusedKey;
    }
    if (selectedThreadId) {
      const selectedRow = flatItems.find(item => item.kind === "thread" && item.threadId === selectedThreadId);
      if (selectedRow) return selectedRow.key;
    }
    const firstIndex = findEdgeInteractiveIndex(flatItems, "first", hasPinnedToggle, hasProjectsToggle, hasRecentToggle);
    return firstIndex >= 0 ? (flatItems[firstIndex]?.key ?? null) : null;
  }, [flatItems, focusedKey, hasPinnedToggle, hasProjectsToggle, hasRecentToggle, selectedThreadId]);

  const estimateSize = useCallback(
    (index: number) => {
      const item = flatItems[index];
      if (!item) return SIDEBAR_THREAD_ROW_HEIGHT_PX;
      if (estimateRowSize) {
        const custom = estimateRowSize(item as FlattenedSidebarItem, index);
        if (Number.isFinite(custom) && custom > 0) return custom;
      }
      return item.estimatedHeight;
    },
    [estimateRowSize, flatItems],
  );

  const getItemKey = useCallback(
    (index: number) => {
      const item = flatItems[index];
      return item ? item.key : index;
    },
    [flatItems],
  );

  const virtualizer = useVirtualizer({
    count: flatItems.length,
    getScrollElement: () => scrollContainerRef.current,
    estimateSize,
    getItemKey,
    overscan,
  });

  const virtualItems = virtualizer.getVirtualItems();
  const totalSize = virtualizer.getTotalSize();

  // 外部指针交互或焦点切出列表时立即清空待补焦键，防止后续虚拟滚动异步劫持焦点
  useEffect(() => {
    if (typeof document === "undefined") return;
    const clearPendingIfOutside = (target: EventTarget | null) => {
      if (!pendingFocusKeyRef.current) return;
      const root = scrollContainerRef.current;
      if (!root || !(target instanceof Node) || !root.contains(target)) {
        pendingFocusKeyRef.current = null;
      }
    };
    const handlePointerDown = (event: PointerEvent) => {
      clearPendingIfOutside(event.target);
    };
    const handleFocusIn = (event: globalThis.FocusEvent) => {
      clearPendingIfOutside(event.target);
    };
    document.addEventListener("pointerdown", handlePointerDown, true);
    document.addEventListener("focusin", handleFocusIn, true);
    return () => {
      document.removeEventListener("pointerdown", handlePointerDown, true);
      document.removeEventListener("focusin", handleFocusIn, true);
    };
  }, []);

  // 虚拟列表滚入目标行后，将 DOM 键盘焦点同步落位至目标控件（仅当焦点仍在列表或文档空闲态）
  useEffect(() => {
    const pendingKey = pendingFocusKeyRef.current;
    if (!pendingKey) return;
    const root = scrollContainerRef.current;
    const active = typeof document !== "undefined" ? document.activeElement : null;
    if (active && active !== document.body && active !== document.documentElement && root && !root.contains(active)) {
      pendingFocusKeyRef.current = null;
      return;
    }
    const node = rowControlRefs.current.get(pendingKey);
    if (node) {
      pendingFocusKeyRef.current = null;
      node.focus({ preventScroll: true });
    }
  }, [virtualItems]);

  const handleListBlur = useCallback((event: FocusEvent<HTMLDivElement>) => {
    const root = scrollContainerRef.current;
    const nextTarget = event.relatedTarget as Node | null;
    if (!root || !nextTarget || !root.contains(nextTarget)) {
      pendingFocusKeyRef.current = null;
    }
  }, []);

  const handleListPointerDown = useCallback(() => {
    pendingFocusKeyRef.current = null;
  }, []);

  const moveFocusToIndex = useCallback(
    (targetIndex: number) => {
      const target = flatItems[targetIndex];
      if (!target) return;
      setFocusedKey(target.key);
      virtualizer.scrollToIndex(targetIndex, { align: "auto" });
      const existingNode = rowControlRefs.current.get(target.key);
      if (existingNode) {
        pendingFocusKeyRef.current = null;
        existingNode.focus({ preventScroll: true });
      } else {
        pendingFocusKeyRef.current = target.key;
      }
    },
    [flatItems, virtualizer],
  );

  const registerControlRef = useCallback((key: string, node: HTMLElement | null) => {
    if (node) {
      rowControlRefs.current.set(key, node);
    } else {
      rowControlRefs.current.delete(key);
    }
  }, []);

  const toggleSectionById = useCallback(
    (sectionId: "pinned" | "projects" | "recent", nextCollapsed: boolean) => {
      if (sectionId === "projects") onToggleProjectsSection?.(nextCollapsed);
      else if (sectionId === "recent") onToggleRecentSection?.(nextCollapsed);
      else onTogglePinnedSection?.(nextCollapsed);
    },
    [onTogglePinnedSection, onToggleProjectsSection, onToggleRecentSection],
  );

  const handleRowKeyDown = useCallback(
    (event: KeyboardEvent<HTMLElement>, index: number, item: DisplaySidebarItem) => {
      if (event.altKey || event.ctrlKey || event.metaKey) return;
      // 子操作按钮（如行内 `...` 菜单触发器）自带按键交互，不由外层行容器截获 Enter / Space
      if ((event.key === "Enter" || event.key === " ") && isInteractiveDescendantEvent(event.target, event.currentTarget)) {
        return;
      }

      switch (event.key) {
        case "ArrowDown": {
          event.preventDefault();
          const nextIndex = findNextInteractiveIndex(flatItems, index, 1, hasPinnedToggle, hasProjectsToggle, hasRecentToggle);
          if (nextIndex >= 0) moveFocusToIndex(nextIndex);
          break;
        }
        case "ArrowUp": {
          event.preventDefault();
          const prevIndex = findNextInteractiveIndex(flatItems, index, -1, hasPinnedToggle, hasProjectsToggle, hasRecentToggle);
          if (prevIndex >= 0) moveFocusToIndex(prevIndex);
          break;
        }
        case "Home": {
          event.preventDefault();
          const firstIndex = findEdgeInteractiveIndex(flatItems, "first", hasPinnedToggle, hasProjectsToggle, hasRecentToggle);
          if (firstIndex >= 0) moveFocusToIndex(firstIndex);
          break;
        }
        case "End": {
          event.preventDefault();
          const lastIndex = findEdgeInteractiveIndex(flatItems, "last", hasPinnedToggle, hasProjectsToggle, hasRecentToggle);
          if (lastIndex >= 0) moveFocusToIndex(lastIndex);
          break;
        }
        case "ArrowLeft": {
          if (item.kind === "project" && !item.collapsed) {
            event.preventDefault();
            onToggleProject?.(item.projectId, true, item);
          } else if (item.kind === "section" && !item.collapsed && isRowInteractive(item, hasPinnedToggle, hasProjectsToggle, hasRecentToggle)) {
            event.preventDefault();
            toggleSectionById(item.sectionId, true);
          } else if ((item.kind === "thread" && item.projectId && !item.isPinnedSection) || item.kind === "project-load-more") {
            // 在项目子会话或「查看更多」按钮按左方向键时回跳到所属项目标题行
            const parentIndex = flatItems.findIndex(entry => entry.kind === "project" && entry.projectId === item.projectId);
            if (parentIndex >= 0) {
              event.preventDefault();
              moveFocusToIndex(parentIndex);
            }
          }
          break;
        }
        case "ArrowRight": {
          if (item.kind === "project" && item.collapsed) {
            event.preventDefault();
            onToggleProject?.(item.projectId, false, item);
          } else if (item.kind === "section" && item.collapsed && isRowInteractive(item, hasPinnedToggle, hasProjectsToggle, hasRecentToggle)) {
            event.preventDefault();
            toggleSectionById(item.sectionId, false);
          }
          break;
        }
        case "Enter":
        case " ": {
          // project-load-more 为原生 <button>，由按钮自身 onClick 响应 Enter/Space，避免重复触发
          if (item.kind === "project-load-more") break;
          event.preventDefault();
          if (item.kind === "thread") {
            onSelectThread?.(item.thread, item);
          } else if (item.kind === "project") {
            onToggleProject?.(item.projectId, !item.collapsed, item);
          } else if (item.kind === "section" && isRowInteractive(item, hasPinnedToggle, hasProjectsToggle, hasRecentToggle)) {
            toggleSectionById(item.sectionId, !item.collapsed);
          }
          break;
        }
        default:
          break;
      }
    },
    [flatItems, hasPinnedToggle, hasProjectsToggle, hasRecentToggle, moveFocusToIndex, onSelectThread, onToggleProject, toggleSectionById],
  );

  const handleRowActivateClick = useCallback((event: MouseEvent<HTMLElement>, action: () => void) => {
    if (isInteractiveDescendantEvent(event.target, event.currentTarget)) return;
    action();
  }, []);

  if (flatItems.length === 0) {
    return (
      <div
        ref={scrollContainerRef}
        data-engine="virtual-sidebar"
        role="listbox"
        aria-label={ariaLabel}
        onBlur={handleListBlur}
        onPointerDown={handleListPointerDown}
        className={cn("min-h-0 flex-1 overflow-y-auto [scrollbar-width:thin]", className)}
      >
        {emptyState ?? null}
      </div>
    );
  }

  return (
    <div
      ref={scrollContainerRef}
      data-engine="virtual-sidebar"
      role="listbox"
      aria-label={ariaLabel}
      onBlur={handleListBlur}
      onPointerDown={handleListPointerDown}
      className={cn("relative min-h-0 flex-1 overflow-y-auto [scrollbar-width:thin]", className)}
    >
      <div data-role="virtual-sidebar-list" className="relative w-full" style={{ height: `${totalSize}px` }}>
        {virtualItems.map(virtualRow => {
          const item = flatItems[virtualRow.index];
          if (!item) return null;

          const isFocused = item.key === effectiveFocusedKey;
          const rowTabIndex = isFocused ? 0 : -1;

          if (item.kind === "section") {
            const canToggleSection = isRowInteractive(item, hasPinnedToggle, hasProjectsToggle, hasRecentToggle);
            const context: SidebarRowRenderContext = {
              index: virtualRow.index,
              isSelected: false,
              isFocused,
            };
            return (
              <div
                key={virtualRow.key}
                data-index={virtualRow.index}
                data-row-kind="section"
                data-section-id={item.sectionId}
                ref={virtualizer.measureElement}
                className="absolute top-0 left-0 w-full"
                style={{ transform: `translateY(${virtualRow.start}px)` }}
              >
                {canToggleSection ? (
                  <div
                    ref={node => registerControlRef(item.key, node)}
                    role="option"
                    aria-selected={false}
                    aria-expanded={!item.collapsed}
                    tabIndex={rowTabIndex}
                    onFocus={() => setFocusedKey(item.key)}
                    onClick={event => handleRowActivateClick(event, () => toggleSectionById(item.sectionId, !item.collapsed))}
                    onKeyDown={event => handleRowKeyDown(event, virtualRow.index, item)}
                    // 对齐 6072e9be6 layout.css:204-205：分组头 36px 高、内边距 4px 8px 0 8px、11px 常规字重、8px 图文间距。
                    className="elves-focus-ring flex min-h-[36px] w-full cursor-pointer select-none [-webkit-user-select:none] items-center justify-between gap-2 rounded-[var(--radius-control,8px)] border-0 bg-transparent px-2 pt-1 pb-0 text-left text-[length:var(--menu-description-font-size,11px)] font-normal text-muted"
                  >
                    {renderSectionRow ? (
                      renderSectionRow(item as FlattenedSidebarSectionRow, context)
                    ) : (
                      /* 对齐旧基线 sidebar/list.js:1707：分组头折叠箭头位于文字右侧，且不展示冗余数字计数。 */
                      <span className="inline-flex min-w-0 items-center gap-2 truncate">
                        <span className="truncate">{item.label}</span>
                        <ChevronIcon collapsed={item.collapsed} />
                      </span>
                    )}
                  </div>
                ) : (
                  <div
                    role="presentation"
                    className="flex min-h-[36px] w-full select-none [-webkit-user-select:none] items-center justify-between gap-2 px-2 pt-1 pb-0 text-[length:var(--menu-description-font-size,11px)] font-normal text-muted"
                  >
                    {renderSectionRow ? renderSectionRow(item as FlattenedSidebarSectionRow, context) : <span className="truncate">{item.label}</span>}
                  </div>
                )}
              </div>
            );
          }

          if (item.kind === "project") {
            const isSelected = Boolean(activeProjectId && activeProjectId === item.projectId);
            const context: SidebarRowRenderContext = {
              index: virtualRow.index,
              isSelected,
              isFocused,
            };
            return (
              <div
                key={virtualRow.key}
                data-index={virtualRow.index}
                data-row-kind="project"
                data-project-id={item.projectId}
                data-collapsed={item.collapsed ? "true" : "false"}
                ref={virtualizer.measureElement}
                className="absolute top-0 left-0 w-full"
                style={{ transform: `translateY(${virtualRow.start}px)` }}
              >
                <div
                  ref={node => registerControlRef(item.key, node)}
                  role="option"
                  aria-selected={isSelected}
                  aria-expanded={!item.collapsed}
                  tabIndex={rowTabIndex}
                  onFocus={() => setFocusedKey(item.key)}
                  onClick={event => handleRowActivateClick(event, () => onToggleProject?.(item.projectId, !item.collapsed, item))}
                  onKeyDown={event => handleRowKeyDown(event, virtualRow.index, item)}
                  className={cn(
                    // 对齐 6072e9be6 layout.css:267：项目行固定 32px 高、左 8px 右 0（行尾 34px 槽位与下方会话行对齐）、12px/20px 常规字重。
                    // 用户要求（2026-12-21）：去除项目行悬停底色变化，仅保留光标、选中态及行尾「…」悬停显隐。
                    "elves-focus-ring flex h-[32px] min-h-[32px] w-full cursor-pointer select-none [-webkit-user-select:none] items-center justify-between gap-2 rounded-[var(--radius-control,8px)] border-0 bg-transparent py-0 pl-2 pr-0 text-left text-[length:var(--control-font-size-sm,12px)] font-normal leading-[20px] text-fg",
                    isSelected && "bg-[var(--sidebar-row-highlight,var(--hover))]",
                  )}
                >
                  {renderProjectRow ? (
                    renderProjectRow(item, context)
                  ) : (
                    <span className="inline-flex min-w-0 flex-1 items-center gap-2">
                      <span className="truncate">{item.label}</span>
                    </span>
                  )}
                </div>
              </div>
            );
          }

          if (item.kind === "empty-project") {
            return (
              <div
                key={virtualRow.key}
                data-index={virtualRow.index}
                data-row-kind="empty-project"
                data-project-id={item.projectId}
                ref={virtualizer.measureElement}
                className="absolute top-0 left-0 w-full"
                style={{ transform: `translateY(${virtualRow.start}px)` }}
              >
                {/* 按 v0.1.3 基线还原（UIP-0093 / list.js:1592 & style.css:994）：展开态空项目下方渲染不可交互 <small class="empty-project">，padding 7px 24px、字号 0.78571rem（11px）。 */}
                <small className="empty-project block select-none [-webkit-user-select:none] px-6 py-[7px] text-[0.78571rem] leading-normal text-muted">
                  {item.text}
                </small>
              </div>
            );
          }

          if (item.kind === "project-load-more") {
            return (
              <div
                key={virtualRow.key}
                data-index={virtualRow.index}
                data-row-kind="project-load-more"
                data-project-id={item.projectId}
                ref={virtualizer.measureElement}
                className="absolute top-0 left-0 w-full"
                style={{ transform: `translateY(${virtualRow.start}px)` }}
              >
                {/* 按 v0.1.3 基线还原（UIP-0092 / list.js:1588 & style.css:1593,1930）：桌面高 24px（padding 4px 8px 4px 32px）、字号 0.85714rem（12px）、常规字重左对齐；手机/无悬停 min-height: 40px。 */}
                <button
                  ref={node => registerControlRef(item.key, node)}
                  type="button"
                  tabIndex={rowTabIndex}
                  data-project-expand-more={item.projectId}
                  title="查看更多"
                  aria-label="查看更多"
                  onFocus={() => setFocusedKey(item.key)}
                  onClick={() => onExpandProjectLimit?.(item.projectId, item.totalCount)}
                  onKeyDown={event => handleRowKeyDown(event, virtualRow.index, item)}
                  className="load-more project-load-more elves-focus-ring m-0 block w-full cursor-pointer select-none [-webkit-user-select:none] rounded-[var(--radius-control,8px)] border-0 bg-transparent py-1 pr-2 pl-8 text-left text-[0.85714rem] font-normal leading-normal text-muted max-[760px]:min-h-[40px] [@media(hover:none)]:min-h-[40px]"
                >
                  查看更多
                </button>
              </div>
            );
          }

          const isSelected = Boolean(selectedThreadId && selectedThreadId === item.threadId);
          const isUnread = Boolean(item.thread.unread || item.thread.hasUnreadTurn);
          const context: SidebarRowRenderContext = {
            index: virtualRow.index,
            isSelected,
            isFocused,
          };

          return (
            <div
              key={virtualRow.key}
              data-index={virtualRow.index}
              data-row-kind="thread"
              data-thread-id={item.threadId}
              data-pinned-section={item.isPinnedSection ? "true" : "false"}
              data-selected={isSelected ? "true" : "false"}
              ref={virtualizer.measureElement}
              // 对齐 6072e9be6 layout.css:220,269：置顶与无项目「最近」分区会话行上下保留 1px 间距（总 34px、高亮胶囊 32px），项目子会话行零间距紧排（32px）。
              className={cn("absolute top-0 left-0 w-full", (item.isPinnedSection || item.projectId === null) && "py-[1px]")}
              style={{ transform: `translateY(${virtualRow.start}px)` }}
            >
              <div
                ref={node => registerControlRef(item.key, node)}
                role="option"
                aria-selected={isSelected}
                aria-current={isSelected ? "page" : undefined}
                tabIndex={rowTabIndex}
                onFocus={() => setFocusedKey(item.key)}
                onClick={event => handleRowActivateClick(event, () => onSelectThread?.(item.thread, item))}
                onKeyDown={event => handleRowKeyDown(event, virtualRow.index, item)}
                className={cn(
                  // 用户要求选中会话时标题不额外加粗，字号统一使用 --control-font-size-md；对齐旧基线 layout.css:234,270（32px 行高、line-height 24px、子会话左缩进 32px，右侧 34px/42px 操作槽贴齐行尾）。
                  // 用户要求（2026-12-21）：去除会话行悬停底色变化，仅保留光标、选中态及行尾「…」悬停显隐。
                  "elves-focus-ring flex h-[32px] min-h-[32px] w-full cursor-pointer select-none [-webkit-user-select:none] items-center justify-between gap-2 rounded-[var(--radius-control,8px)] border-0 bg-transparent py-0 pr-0 text-left text-[length:var(--control-font-size-md,13px)] leading-[24px] text-fg",
                  item.depth === 1 ? "pl-[32px]" : "pl-[8px]",
                  isSelected && "bg-[var(--sidebar-row-highlight,var(--hover))]",
                )}
              >
                {renderThreadRow ? (
                  renderThreadRow(item, context)
                ) : (
                  <>
                    <span className="min-w-0 flex-1 truncate">{resolveThreadTitle(item.thread)}</span>
                    {isUnread ? <span aria-label="未读" className="h-1.5 w-1.5 shrink-0 rounded-full bg-[#3076df]" /> : null}
                  </>
                )}
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}
