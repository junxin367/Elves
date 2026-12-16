import { cn } from "@elves/ui";
import { useVirtualizer } from "@tanstack/react-virtual";
import { type FocusEvent, type KeyboardEvent, type MouseEvent, type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  type FlattenedSidebarItem,
  type FlattenedSidebarProjectRow,
  type FlattenedSidebarSectionRow,
  type FlattenedSidebarThreadRow,
  type FlattenSidebarTreeOptions,
  flattenSidebarTree,
  SIDEBAR_PROJECT_ROW_HEIGHT_PX,
  SIDEBAR_SECTION_ROW_HEIGHT_PX,
  SIDEBAR_THREAD_ROW_HEIGHT_PX,
  type SidebarTreeFilter,
  type VirtualSidebarProjectGroup,
  type VirtualSidebarThread,
} from "./sidebarTree";

export {
  flattenSidebarTree,
  SIDEBAR_PROJECT_ROW_HEIGHT_PX,
  SIDEBAR_SECTION_ROW_HEIGHT_PX,
  SIDEBAR_THREAD_ROW_HEIGHT_PX,
  type FlattenedSidebarItem,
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
  /** 已折叠的项目 ID 集合 */
  readonly collapsedProjectIds?: ReadonlySet<string> | readonly string[] | null;
  /** 关键词或完整筛选条件 */
  readonly filter?: string | SidebarTreeFilter | null;
  /** 置顶分区标题文案，默认“置顶” */
  readonly pinnedSectionLabel?: string;
  /** 置顶分区是否折叠 */
  readonly pinnedSectionCollapsed?: boolean;
  /** 是否在原项目下隐藏已置顶会话，默认 `true` */
  readonly deduplicatePinnedFromProjects?: boolean;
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
  /** 自定义分区标题行内容 */
  readonly renderSectionRow?: (row: FlattenedSidebarSectionRow, context: SidebarRowRenderContext) => ReactNode;
  /** 自定义项目标题行内容 */
  readonly renderProjectRow?: (row: FlattenedSidebarProjectRow, context: SidebarRowRenderContext) => ReactNode;
  /** 自定义会话行内容 */
  readonly renderThreadRow?: (row: FlattenedSidebarThreadRow, context: SidebarRowRenderContext) => ReactNode;
  /** 无结果空态 */
  readonly emptyState?: ReactNode;
  /** 滚动容器类名 */
  readonly className?: string;
  /** 列表无障碍标签 */
  readonly "aria-label"?: string;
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

function isRowInteractive(item: FlattenedSidebarItem, hasPinnedToggle: boolean): boolean {
  if (item.kind === "section") return hasPinnedToggle;
  return true;
}

function findNextInteractiveIndex(items: readonly FlattenedSidebarItem[], startIndex: number, step: 1 | -1, hasPinnedToggle: boolean): number {
  const len = items.length;
  if (len === 0) return -1;
  let idx = startIndex + step;
  while (idx >= 0 && idx < len) {
    const item = items[idx];
    if (item && isRowInteractive(item, hasPinnedToggle)) return idx;
    idx += step;
  }
  return -1;
}

function findEdgeInteractiveIndex(items: readonly FlattenedSidebarItem[], edge: "first" | "last", hasPinnedToggle: boolean): number {
  const len = items.length;
  if (len === 0) return -1;
  if (edge === "first") {
    for (let i = 0; i < len; i++) {
      const item = items[i];
      if (item && isRowInteractive(item, hasPinnedToggle)) return i;
    }
    return -1;
  }
  for (let i = len - 1; i >= 0; i--) {
    const item = items[i];
    if (item && isRowInteractive(item, hasPinnedToggle)) return i;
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
 * 严格遵循 `docs/product-standards/core/product-behavior.md` 第 35 行与 DESIGN.md 交互规范：
 * - 通过 `flattenSidebarTree` 在 O(N) 确定性展平置顶分组、项目分组标题与会话行；
 * - 轻量固定行高估计叠加 `measureElement` 动态测量，支持上千会话 60fps 流畅滚动；
 * - 所有操作行与标题控件统一应用 `select-none`（含 `-webkit-user-select: none`）禁选文字；
 * - 完整支持键盘上下导航（ArrowUp / ArrowDown / Home / End / ArrowLeft / ArrowRight / Enter / Space）
 *   及 `aria-selected` / `aria-current` / `aria-expanded` 无障碍状态。
 */
export function VirtualizedSidebarList({
  groups,
  pinnedThreads,
  collapsedProjectIds,
  filter,
  pinnedSectionLabel = "置顶",
  pinnedSectionCollapsed = false,
  deduplicatePinnedFromProjects = true,
  selectedThreadId = null,
  activeProjectId = null,
  overscan = DEFAULT_SIDEBAR_OVERSCAN,
  estimateRowSize,
  onSelectThread,
  onToggleProject,
  onTogglePinnedSection,
  renderSectionRow,
  renderProjectRow,
  renderThreadRow,
  emptyState,
  className,
  "aria-label": ariaLabel = "会话与项目侧栏列表",
}: VirtualizedSidebarListProps) {
  const scrollContainerRef = useRef<HTMLDivElement | null>(null);
  const rowControlRefs = useRef<Map<string, HTMLElement>>(new Map());
  const pendingFocusKeyRef = useRef<string | null>(null);

  const flatItems = useMemo(
    () =>
      flattenSidebarTree(groups, {
        pinnedThreads,
        collapsedProjectIds,
        filter,
        pinnedSectionLabel,
        pinnedSectionCollapsed,
        deduplicatePinnedFromProjects,
      }),
    [groups, pinnedThreads, collapsedProjectIds, filter, pinnedSectionLabel, pinnedSectionCollapsed, deduplicatePinnedFromProjects],
  );

  const hasPinnedToggle = typeof onTogglePinnedSection === "function";

  // 维护当前键盘 roving focus 所在行的稳定键
  const [focusedKey, setFocusedKey] = useState<string | null>(null);

  const effectiveFocusedKey = useMemo(() => {
    if (focusedKey && flatItems.some(item => item.key === focusedKey && isRowInteractive(item, hasPinnedToggle))) {
      return focusedKey;
    }
    if (selectedThreadId) {
      const selectedRow = flatItems.find(item => item.kind === "thread" && item.threadId === selectedThreadId);
      if (selectedRow) return selectedRow.key;
    }
    const firstIndex = findEdgeInteractiveIndex(flatItems, "first", hasPinnedToggle);
    return firstIndex >= 0 ? (flatItems[firstIndex]?.key ?? null) : null;
  }, [flatItems, focusedKey, hasPinnedToggle, selectedThreadId]);

  const estimateSize = useCallback(
    (index: number) => {
      const item = flatItems[index];
      if (!item) return SIDEBAR_THREAD_ROW_HEIGHT_PX;
      if (estimateRowSize) {
        const custom = estimateRowSize(item, index);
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

  const handleRowKeyDown = useCallback(
    (event: KeyboardEvent<HTMLElement>, index: number, item: FlattenedSidebarItem) => {
      if (event.altKey || event.ctrlKey || event.metaKey) return;
      // 子操作按钮（如行内 `...` 菜单触发器）自带按键交互，不由外层行容器截获 Enter / Space
      if ((event.key === "Enter" || event.key === " ") && isInteractiveDescendantEvent(event.target, event.currentTarget)) {
        return;
      }

      switch (event.key) {
        case "ArrowDown": {
          event.preventDefault();
          const nextIndex = findNextInteractiveIndex(flatItems, index, 1, hasPinnedToggle);
          if (nextIndex >= 0) moveFocusToIndex(nextIndex);
          break;
        }
        case "ArrowUp": {
          event.preventDefault();
          const prevIndex = findNextInteractiveIndex(flatItems, index, -1, hasPinnedToggle);
          if (prevIndex >= 0) moveFocusToIndex(prevIndex);
          break;
        }
        case "Home": {
          event.preventDefault();
          const firstIndex = findEdgeInteractiveIndex(flatItems, "first", hasPinnedToggle);
          if (firstIndex >= 0) moveFocusToIndex(firstIndex);
          break;
        }
        case "End": {
          event.preventDefault();
          const lastIndex = findEdgeInteractiveIndex(flatItems, "last", hasPinnedToggle);
          if (lastIndex >= 0) moveFocusToIndex(lastIndex);
          break;
        }
        case "ArrowLeft": {
          if (item.kind === "project" && !item.collapsed) {
            event.preventDefault();
            onToggleProject?.(item.projectId, true, item);
          } else if (item.kind === "section" && !item.collapsed && onTogglePinnedSection) {
            event.preventDefault();
            onTogglePinnedSection(true);
          } else if (item.kind === "thread" && item.projectId && !item.isPinnedSection) {
            // 在项目子会话按左方向键时回跳到所属项目标题行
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
          } else if (item.kind === "section" && item.collapsed && onTogglePinnedSection) {
            event.preventDefault();
            onTogglePinnedSection(false);
          }
          break;
        }
        case "Enter":
        case " ": {
          event.preventDefault();
          if (item.kind === "thread") {
            onSelectThread?.(item.thread, item);
          } else if (item.kind === "project") {
            onToggleProject?.(item.projectId, !item.collapsed, item);
          } else if (item.kind === "section" && onTogglePinnedSection) {
            onTogglePinnedSection(!item.collapsed);
          }
          break;
        }
        default:
          break;
      }
    },
    [flatItems, hasPinnedToggle, moveFocusToIndex, onSelectThread, onTogglePinnedSection, onToggleProject],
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
                {hasPinnedToggle ? (
                  <div
                    ref={node => registerControlRef(item.key, node)}
                    role="option"
                    aria-selected={false}
                    aria-expanded={!item.collapsed}
                    tabIndex={rowTabIndex}
                    onFocus={() => setFocusedKey(item.key)}
                    onClick={event => handleRowActivateClick(event, () => onTogglePinnedSection?.(!item.collapsed))}
                    onKeyDown={event => handleRowKeyDown(event, virtualRow.index, item)}
                    className="elves-focus-ring flex w-full cursor-pointer select-none [-webkit-user-select:none] items-center justify-between gap-2 rounded-[var(--radius-control,8px)] border-0 bg-transparent px-2.5 py-1.5 text-left text-[11px] font-medium text-muted hover:bg-[var(--sidebar-row-highlight,var(--hover))]"
                  >
                    {renderSectionRow ? (
                      renderSectionRow(item, context)
                    ) : (
                      <>
                        <span className="inline-flex min-w-0 items-center gap-1.5 truncate">
                          <ChevronIcon collapsed={item.collapsed} />
                          <span className="truncate">{item.label}</span>
                        </span>
                        <span className="shrink-0 tabular-nums text-[11px] text-muted">{item.count}</span>
                      </>
                    )}
                  </div>
                ) : (
                  <div
                    role="presentation"
                    className="flex w-full select-none [-webkit-user-select:none] items-center justify-between gap-2 px-2.5 py-1.5 text-[11px] font-medium text-muted"
                  >
                    {renderSectionRow ? (
                      renderSectionRow(item, context)
                    ) : (
                      <>
                        <span className="truncate">{item.label}</span>
                        <span className="shrink-0 tabular-nums text-[11px] text-muted">{item.count}</span>
                      </>
                    )}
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
                    "elves-focus-ring flex w-full cursor-pointer select-none [-webkit-user-select:none] items-center justify-between gap-2 rounded-[var(--radius-control,8px)] border-0 bg-transparent px-2 py-2 text-left text-[12px] font-medium text-fg hover:bg-[var(--sidebar-row-highlight,var(--hover))]",
                    isSelected && "bg-[var(--sidebar-row-highlight,var(--hover))]",
                  )}
                >
                  {renderProjectRow ? (
                    renderProjectRow(item, context)
                  ) : (
                    <>
                      <span className="inline-flex min-w-0 flex-1 items-center gap-1.5">
                        <ChevronIcon collapsed={item.collapsed} />
                        <span className="truncate">{item.label}</span>
                      </span>
                      <span className="shrink-0 tabular-nums text-[11px] text-muted">{item.threadCount}</span>
                    </>
                  )}
                </div>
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
              className="absolute top-0 left-0 w-full"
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
                  "elves-focus-ring flex w-full cursor-pointer select-none [-webkit-user-select:none] items-center justify-between gap-2 rounded-[var(--radius-control,8px)] border-0 bg-transparent py-1.5 pr-2.5 text-left text-[12px] leading-[1.5] text-fg hover:bg-[var(--sidebar-row-highlight,var(--hover))]",
                  item.depth === 1 ? "pl-7" : "pl-2.5",
                  isSelected && "bg-[var(--sidebar-row-highlight,var(--hover))] font-medium",
                )}
              >
                {renderThreadRow ? (
                  renderThreadRow(item, context)
                ) : (
                  <>
                    <span className="min-w-0 flex-1 truncate">{resolveThreadTitle(item.thread)}</span>
                    {isUnread ? (
                      <span aria-label="未读" className="h-1.5 w-1.5 shrink-0 rounded-full bg-[var(--accent-indicator,var(--accent-solid))]" />
                    ) : null}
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
