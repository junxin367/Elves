import {
  Badge,
  Button,
  COMPACT_CONTEXT_MENU_MIN_WIDTH,
  ContextMenu,
  type ContextMenuItem,
  type ContextMenuPoint,
  Icon,
  MENU_EXIT_DURATION_MS,
  MOTION_ENTER_FALLBACK_MS,
  MOTION_EXIT_FALLBACK_MS,
  PRODUCT_LOGO_SRC,
  PopoverMenu,
  type PopoverMenuItem,
  RevalidatingContainer,
  SearchInput,
  SkeletonLine,
  StateBlock,
  Tooltip,
  cn,
  copyText,
  pulseEnteringAttribute,
} from "@elves/ui";
import {
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
  type RefObject,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { prefersReducedMotion, waitForMotionEnd } from "../../../../../packages/elves-ui/src/lib/motion";
import { DEFAULT_LEFT_PANEL_WIDTH_PX, type PanelPushController, type PanelSideSnapshot } from "../../engines/panel/index";
import {
  type FlattenedSidebarProjectRow,
  type FlattenedSidebarThreadRow,
  type VirtualSidebarProjectGroup,
  VirtualizedSidebarList,
} from "../../engines/virtual/index";
import type { WorkspaceInstanceSummary } from "../../stores/sessionStore";
import {
  DEFAULT_RECENT_LIMIT,
  RECENT_LIMIT_STEP,
  type SidebarDateGroupStrategy,
  type SidebarStoreHook,
  isRecentPriorityPendingState,
  prepareRecentSidebarView,
  projectRecentPriorityReadOnly,
  useSidebarStore,
} from "../../stores/sidebarStore";
import { MobileBottomNav } from "./MobileBottomNav";
import {
  FolderClosedIcon,
  InstanceBackendIcon,
  MarkReadIcon,
  MarkUnreadIcon,
  RecentViewIcon,
  RemoveFromGroupIcon,
  SortOrderIcon,
  SortStatusIcon,
} from "./ShellIcons";
import { SidebarRecentView } from "./SidebarRecentView";
import { SidebarRenameDialog, type ThreadAutoNamingMode } from "./SidebarRenameDialog";
import { SidebarThreadActionSlot } from "./SidebarRowBadges";
import { renderOpenInTargetIcon } from "./WorkspaceHeaderControls";
import {
  OPEN_IN_SUBMENU_CACHE_TTL_MS,
  OPEN_IN_SUBMENU_WIDTH,
  buildOpenInContextKey,
  createOpenInTargetsCache,
  filterOpenInTargetsForInstance,
  type OpenInTargetItem,
  type OpenInTargetsCache,
} from "./openInModel";
import {
  buildPriorityHeaderMenuItems,
  buildProjectContextMenuItems,
  buildThreadContextMenuItems,
  copySessionId,
  createSidebarSearchAutoCloseMachine,
  filterAndFlattenSidebar,
  getInstanceFilterSummary,
  type InstanceFilterSummary,
  type InstanceFilterValue,
  type MainNavRouteId,
  normalizeInstanceFilter,
  type PrioritySortMode,
  type ProjectContextActionId,
  resolveInstanceDisplayName,
  resolveSessionStatus,
  resolveThreadSecondaryBadges,
  type SearchPointerArea,
  type ShellPlatform,
  SIDEBAR_SEARCH_AUTO_CLOSE_MS,
  type SidebarProjectEntry,
  type SidebarSearchAutoCloseMachine,
  type SidebarSortOrder,
  type SidebarThreadEntry,
  type SidebarViewMode,
  type ThreadContextActionId,
  type ThreadDeletionRecord,
  toggleInstanceFilterSelection,
} from "./shellModel";

const LONG_PRESS_DURATION_MS = 550;
const LONG_PRESS_MOVE_TOLERANCE_PX = 10;

export interface WorkspaceSidebarProps {
  /** 当前运行端（用于控制本地应用打开、独立窗口打开、移动端底栏等跨端能力） */
  readonly platform: ShellPlatform;
  /** 项目与会话树数据 */
  readonly groups: readonly SidebarProjectEntry[];
  /** 最近视图会话列表（缺省时自动从 groups + pinnedThreads 去重聚合） */
  readonly recentThreads?: readonly SidebarThreadEntry[];
  /** 置顶会话列表 */
  readonly pinnedThreads?: readonly SidebarThreadEntry[];
  /** 可用会话实例列表（Codex / Claude / Antigravity 本机与 WSL） */
  readonly instances?: readonly WorkspaceInstanceSummary[];
  /** 当前选中的会话 ID */
  readonly selectedThreadId?: string | null;
  /** 当前激活的项目 ID */
  readonly activeProjectId?: string | null;
  /** 当前主导航路由（用于移动端底栏高亮） */
  readonly activeRoute?: MainNavRouteId;
  /** 双视图模式（projects=项目视图 | recent=最近视图；未传时接入 sidebarStore） */
  readonly viewMode?: SidebarViewMode;
  /** 最近视图日期分组策略（默认 calendar 对齐旧基线，可选 coarse） */
  readonly dateGroupStrategy?: SidebarDateGroupStrategy;
  /** 已折叠的项目 ID 集合（受控；未传时由组件内部维护） */
  readonly collapsedProjectIds?: ReadonlySet<string> | readonly string[];
  /** 置顶分区是否折叠（受控；未传时由组件内部维护） */
  readonly pinnedSectionCollapsed?: boolean;
  /** 实例多选筛选值（受控；未传时由组件内部维护） */
  readonly instanceFilter?: InstanceFilterValue;
  /** 侧栏标题搜索关键词（受控；仅限会话标题/项目名筛选） */
  readonly searchQuery?: string;
  /** 侧栏当前是否可见/展开（折叠或切离会话页时立即静默关闭空搜索框） */
  readonly sidebarVisible?: boolean;
  /** 侧栏自身展开/折叠状态（不随主导航切往设置/远程会话变化，专供桌面左推栏控制器驱动；未传时回退 sidebarVisible） */
  readonly sidebarOpen?: boolean;
  /** 可选共享 Phase 1 OPT-025 推栏控制器，用于与右侧阅读面板同步协调左右推栏与独立锚点令牌 */
  readonly panelPushController?: PanelPushController;
  /** 侧栏当前是否以抽屉模式（<= 760px 或移动端）覆盖展示；抽屉态由外层抽屉过渡接管，不叠加桌面左推栏 */
  readonly drawerMode?: boolean;
  /** 是否处于桌面宽屏视口（> 760px）；仅真实桌面宽屏才允许显示「独立窗口打开」 */
  readonly isWideViewport?: boolean;
  /** 接入 panelPushController 时的侧栏展开宽度（px），默认 280 */
  readonly sidebarWidthPx?: number;
  /** 优先关注分组内的会话 ID 集合（透传至会话右键菜单激活「移出分组」及最近视图优先分组） */
  readonly priorityThreadIds?: ReadonlySet<string> | readonly string[];
  /** 服务端下发的优先关注有序名单（优先于 priorityThreadIds 决定加入顺序） */
  readonly recentPriorityIds?: readonly string[];
  /** 服务端下发的已核验可清除优先事项会话 ID 列表 */
  readonly recentPriorityClearableIds?: readonly string[];
  /** 最近视图是否展示「置顶」分组（受控；未传时接入 sidebarStore） */
  readonly showPinnedInRecent?: boolean;
  /** 置顶分组排序模式（manual=保持服务端原序 | updated_at=按最近活动时间降序；未传时接入 sidebarStore） */
  readonly pinnedSort?: SidebarSortOrder;
  /** 项目视图各项目内会话排序模式（默认 updated_at 降序混排；未传时接入 sidebarStore） */
  readonly projectsSort?: SidebarSortOrder;
  /** 优先事项排序模式（default=加入顺序 | status=状态优先；未传时接入 sidebarStore） */
  readonly prioritySort?: PrioritySortMode;
  /** 优先事项一键清除/移出请求进行中 */
  readonly priorityClearing?: boolean;
  /** 动态判断指定会话是否允许从优先分组移出（缺省当提供 onRemoveThreadFromPriority 时为 true） */
  readonly canRemoveThreadFromPriority?: (thread: SidebarThreadEntry) => boolean;
  /** 服务端分页游标、是否还有更多与加载中态 */
  readonly nextCursor?: string | null;
  readonly hasMore?: boolean;
  readonly loadingMore?: boolean;
  /** 项目视图单组默认展示条数上限（设置后自动在超限项目末尾渲染「显示更多会话」展开行） */
  readonly projectThreadLimit?: number;
  /** 受控项目内单组展开条数映射 */
  readonly expandedProjectLimits?: Readonly<Record<string, number>>;
  /** 删除事务记录映射（按 threadId 索引，未传时自动回退 sidebarStore 删除状态机） */
  readonly threadDeletions?: Readonly<Record<string, ThreadDeletionRecord>>;
  /** 正在核对删除回执的会话 ID 集合 */
  readonly checkingDeletionIds?: ReadonlySet<string> | readonly string[];
  /** 存在并发写冲突、暂不可删除的会话 ID 集合 */
  readonly deletionConflictIds?: ReadonlySet<string> | readonly string[];
  /** OPT-017：正在提交已读/未读切换的会话 ID 集合 */
  readonly unreadPendingIds?: ReadonlySet<string> | readonly string[];
  /** 判断指定会话是否存在未发送草稿（用于「状态优先」切离延迟 10000ms vs 4000ms） */
  readonly hasUnsentDraft?: (threadId: string) => boolean;
  /** 是否开启重命名弹窗中的「重新生成标题 / 恢复自动命名」自动命名入口 */
  readonly canAutoNameThread?: boolean;
  /** 可选外部注入的 SidebarStore 实例（默认使用全局 useSidebarStore） */
  readonly sidebarStore?: SidebarStoreHook;
  /** 首次加载态：展示整行纯骨架 SkeletonLine */
  readonly loading?: boolean;
  /** 后台刷新态：保留原列表与滚动位置，顶部叠加 2px 扫描线 */
  readonly revalidating?: boolean;
  /** 阻断错误文案（无已有数据时以 StateBlock(kind="error", density="compact") 呈现） */
  readonly error?: string | null;
  /** 当前设备是否只读（仅限全局只读授权，不得用主会话局部只读连坐禁用全局新建与行菜单） */
  readonly readOnly?: boolean;
  /** W-02：任意已启用后端是否在线（false 时禁用全局新建会话与侧栏行菜单；默认 true） */
  readonly anyBackendConnected?: boolean;
  /** W-02：侧栏结构写操作进行中（true 时临时锁定侧栏行菜单按钮） */
  readonly sidebarBusy?: boolean;
  /** W-01：按单条会话所属后端独立判定连接可用性（缺省回退 anyBackendConnected） */
  readonly isThreadBackendConnected?: (thread: SidebarThreadEntry) => boolean;
  /** 桌面本机端是否允许独立窗口打开会话 */
  readonly canOpenInWindow?: boolean;
  /** 桌面本机端是否允许在资源管理器打开项目 */
  readonly canOpenInExplorer?: boolean;
  /** 服务端下发的本机 File Explorer 原生彩色 PNG（data:image/png;base64,...），供项目右键「在资源管理器中打开」复用 */
  readonly explorerIconFallback?: string | null;
  /** 桌面本机端是否允许在本地应用/资源管理器打开 */
  readonly canOpenInLocalApp?: boolean;
  /** 是否在侧栏底部挂载移动端双按钮栏（仅非桌面端生效） */
  readonly showMobileBottomNav?: boolean;
  /** 退出登录请求中 */
  readonly loggingOut?: boolean;
  /** 空搜索自动收起延迟毫秒数，默认 4000ms */
  readonly searchAutoCloseMs?: number;

  /* ---- 交互回调 ---- */
  readonly onSelectThread?: (thread: SidebarThreadEntry) => void;
  readonly onViewModeChange?: (mode: SidebarViewMode) => void;
  readonly onToggleShowPinnedInRecent?: (nextShowPinned: boolean) => void;
  readonly onPrioritySortChange?: (nextSort: PrioritySortMode) => void;
  readonly onClearPriorityRead?: (threadIds: readonly string[]) => void;
  readonly onLoadMore?: () => void;
  readonly onExpandProjectLimit?: (projectId: string, nextLimit: number) => void;
  readonly onToggleProject?: (projectId: string, nextCollapsed: boolean) => void;
  readonly onTogglePinnedSection?: (nextCollapsed: boolean) => void;
  readonly onInstanceFilterChange?: (nextFilter: InstanceFilterValue) => void;
  readonly onSearchQueryChange?: (nextQuery: string) => void;
  readonly onNewSession?: () => void;
  readonly onAddProject?: () => void;
  readonly onAddFolder?: (project?: SidebarProjectEntry) => void;
  readonly onRefreshProject?: (project: SidebarProjectEntry) => void;
  readonly onRetryLoad?: () => void;
  readonly onOpenSettings?: () => void;
  readonly onLogout?: () => void;

  /* ---- 右键菜单与重命名动作回调 ---- */
  readonly onNewSessionInProject?: (project: SidebarProjectEntry) => void;
  readonly onTogglePinProject?: (project: SidebarProjectEntry) => void;
  readonly onRemoveProject?: (project: SidebarProjectEntry) => void;
  readonly onOpenProjectInExplorer?: (project: SidebarProjectEntry) => void;
  readonly onOpenProjectInLocalApp?: (project: SidebarProjectEntry) => void;
  readonly onRenameThread?: (thread: SidebarThreadEntry) => void;
  readonly onSubmitRenameThread?: (thread: SidebarThreadEntry, nextTitle: string) => void | Promise<void>;
  readonly onAutoNameThread?: (thread: SidebarThreadEntry, mode: ThreadAutoNamingMode) => void | Promise<void>;
  readonly onTogglePinThread?: (thread: SidebarThreadEntry) => void;
  readonly onToggleReadThread?: (thread: SidebarThreadEntry) => void;
  readonly onOpenThreadInWindow?: (thread: SidebarThreadEntry) => void;
  readonly onCopyThreadCwd?: (thread: SidebarThreadEntry) => void;
  readonly onCopyThreadSessionId?: (thread: SidebarThreadEntry) => void;
  readonly onOpenThreadInLocalApp?: (thread: SidebarThreadEntry) => void;
  /** 侧栏会话右键「打开方式 >」二级子菜单静态目标列表（可选） */
  readonly threadOpenInTargets?: readonly OpenInTargetItem[];
  /** 按目标会话异步拉取「打开方式 >」二级子菜单应用列表（配合 30s 上下文隔离缓存预加载） */
  readonly onLoadThreadOpenInTargets?: (thread: SidebarThreadEntry, signal?: AbortSignal) => Promise<readonly OpenInTargetItem[]>;
  /** 在侧栏会话右键「打开方式 >」二级子菜单中启动指定目标应用 */
  readonly onOpenThreadInTarget?: (thread: SidebarThreadEntry, target: OpenInTargetItem) => void | Promise<void>;
  readonly onRemoveThreadFromPriority?: (thread: SidebarThreadEntry) => void;
  readonly onDeleteThread?: (thread: SidebarThreadEntry) => void;
  readonly onCheckThreadDeletion?: (thread: SidebarThreadEntry, record: ThreadDeletionRecord) => void;

  readonly className?: string;
}

type ActiveContextMenuTarget =
  | { readonly kind: "project"; readonly project: SidebarProjectEntry; readonly point: ContextMenuPoint }
  | { readonly kind: "thread"; readonly thread: SidebarThreadEntry; readonly inPrioritySection: boolean; readonly point: ContextMenuPoint };

/** 侧栏首次加载态纯骨架：遵循 DESIGN.md 第 28 / 102 条，整行纯骨架且不叠放冗余文字。 */
function SidebarSkeletonList() {
  const skeletonRows = [
    { key: "proj-1", isProject: true, width: "58%" },
    { key: "th-1", isProject: false, width: "86%" },
    { key: "th-2", isProject: false, width: "74%" },
    { key: "th-3", isProject: false, width: "68%" },
    { key: "proj-2", isProject: true, width: "52%" },
    { key: "th-4", isProject: false, width: "82%" },
    { key: "th-5", isProject: false, width: "64%" },
  ];
  return (
    <div role="status" aria-label="正在加载会话列表" className="flex flex-1 flex-col gap-1.5 px-2 py-1.5">
      {skeletonRows.map(row => (
        <div key={row.key} className={cn("flex items-center", row.isProject ? "h-9 px-2" : "h-[34px] pr-2.5 pl-7")}>
          <SkeletonLine variant={row.isProject ? "title" : "sm"} width={row.width} />
        </div>
      ))}
    </div>
  );
}

function mapActionIcon(icon: string | undefined) {
  switch (icon) {
    case "plus":
      return <Icon name="plus" size={14} />;
    case "pin":
      return <Icon name="pin" size={14} />;
    case "refresh":
      return <Icon name="refresh" size={14} />;
    case "folder":
      return <Icon name="folder" size={14} />;
    case "folderClosed":
      return <FolderClosedIcon size={14} />;
    case "window":
      return <Icon name="window" size={14} />;
    case "edit":
      return <Icon name="edit" size={14} />;
    case "check":
      return <Icon name="check" size={14} />;
    case "markRead":
      return <MarkReadIcon size={14} />;
    case "markUnread":
      return <MarkUnreadIcon size={14} />;
    case "externalLink":
      return <Icon name="externalLink" size={14} />;
    case "copy":
      return <Icon name="copy" size={14} />;
    case "trash":
      return <Icon name="trash" size={14} />;
    case "close":
      return <Icon name="close" size={14} />;
    case "removeFromGroup":
      return <RemoveFromGroupIcon size={14} />;
    case "sortOrder":
      return <SortOrderIcon size={14} />;
    case "sortStatus":
      return <SortStatusIcon size={14} />;
    default:
      return undefined;
  }
}

/**
 * 构造侧栏会话右键「打开方式 >」二级子菜单绑定（对齐旧基线 sidebar/list.js:179 + open-in.js 30s 预加载缓存）：
 * - 按目标会话实际执行实例（backend / instanceId / wslDistribution）严格过滤 WSL 与实例 CLI 项；
 * - 优先走 `onLoadThreadOpenInTargets` + 30s TTL 缓存预加载，点击前即时可见；无异步加载器时优雅回落静态列表或单入口。
 */
function buildThreadOpenInSubmenuBinding(params: {
  readonly thread: SidebarThreadEntry;
  readonly scopeKey: string;
  readonly cache: OpenInTargetsCache;
  readonly staticTargets?: readonly OpenInTargetItem[];
  readonly explorerIconFallback?: string | null;
  readonly onLoadTargets?: (thread: SidebarThreadEntry, signal?: AbortSignal) => Promise<readonly OpenInTargetItem[]>;
  readonly onOpenTarget?: (thread: SidebarThreadEntry, target: OpenInTargetItem) => void | Promise<void>;
  readonly onOpenLocalFallback?: (thread: SidebarThreadEntry) => void;
}): Pick<Extract<ContextMenuItem, { id: string }>, "submenu" | "loadSubmenu" | "peekSubmenu" | "preloadSubmenu" | "submenuKey"> {
  const { thread, scopeKey, cache, staticTargets, explorerIconFallback, onLoadTargets, onOpenTarget, onOpenLocalFallback } = params;

  const mapTargetsToMenuItems = (rawTargets: readonly OpenInTargetItem[]): ContextMenuItem[] => {
    const filtered = filterOpenInTargetsForInstance(rawTargets, {
      backend: thread.backend,
      instanceId: thread.instanceId,
      wslDistribution: thread.wslDistribution,
    });
    if (filtered.length === 0) {
      return [{ id: "open-in-empty", label: "暂无可用打开方式", disabled: true }];
    }
    return filtered.map(target => ({
      id: `open-in-target-${target.target}`,
      label: target.label,
      icon: renderOpenInTargetIcon(target, "size-[1em]", explorerIconFallback),
      disabled: target.disabled === true || (!onOpenTarget && !onOpenLocalFallback),
      onSelect: () => {
        if (onOpenTarget) void onOpenTarget(thread, target);
        else onOpenLocalFallback?.(thread);
      },
    }));
  };

  if (onLoadTargets) {
    const contextKey = buildOpenInContextKey({
      scope: scopeKey,
      threadId: thread.id,
      cwd: thread.cwd,
      instanceId: thread.instanceId,
    });
    return {
      submenuKey: contextKey,
      preloadSubmenu: true,
      peekSubmenu: () => {
        const cached = cache.peek(contextKey);
        return cached ? mapTargetsToMenuItems(cached.targets) : null;
      },
      loadSubmenu: async ({ signal }) => {
        const entry = await cache.getOrFetch(
          contextKey,
          async fetchSignal => {
            const list = await onLoadTargets(thread, fetchSignal);
            return { targets: Array.isArray(list) ? [...list] : [] };
          },
          { signal },
        );
        return mapTargetsToMenuItems(entry.targets);
      },
    };
  }

  if (staticTargets && staticTargets.length > 0) {
    return { submenu: mapTargetsToMenuItems(staticTargets) };
  }

  if (onOpenLocalFallback) {
    return {
      submenu: [
        {
          id: "open-in-local-default",
          label: "在本地应用打开",
          icon: <Icon name="externalLink" size={14} />,
          onSelect: () => onOpenLocalFallback(thread),
        },
      ],
    };
  }

  return {
    submenu: [{ id: "open-in-empty", label: "暂无可用打开方式", disabled: true }],
  };
}

/**
 * 移动端触屏/触控笔 550ms 长按手势绑定（1:1 对齐 actions.js:165-266）：
 * - 移动超过 10px、多指触控或列表滚动时立即取消；
 * - 长按成功弹出菜单后吞掉紧随的合成 click，避免误触发选中会话或展开项目。
 */
function useSidebarLongPress() {
  const activePressRef = useRef<{ dispose: () => void } | null>(null);
  const swallowedClickRef = useRef<{ rowKey: string; until: number } | null>(null);

  useEffect(() => {
    return () => {
      activePressRef.current?.dispose();
      activePressRef.current = null;
    };
  }, []);

  const handleRowPointerDown = useCallback((event: ReactPointerEvent<HTMLElement>, openMenu: (point: ContextMenuPoint) => void, rowKey: string) => {
    if (!event.isPrimary || event.button !== 0) return;
    if (event.pointerType !== "touch" && event.pointerType !== "pen") return;
    const target = event.target instanceof Element ? event.target : null;
    if (target?.closest('[data-row-menu-button="true"]')) return;

    activePressRef.current?.dispose();
    const startX = event.clientX;
    const startY = event.clientY;
    const pointerId = event.pointerId;
    const controller = new AbortController();
    let opened = false;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;

    const dispose = () => {
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
      controller.abort();
      if (activePressRef.current?.dispose === dispose) {
        activePressRef.current = null;
      }
    };

    const cancel = () => {
      cancelled = true;
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
    };

    const triggerOpen = () => {
      if (opened || cancelled) return;
      opened = true;
      swallowedClickRef.current = { rowKey, until: Date.now() + 800 };
      openMenu({ x: startX, y: startY });
    };

    activePressRef.current = { dispose };

    if (typeof window !== "undefined") {
      const onPointerMove = (moveEvent: PointerEvent) => {
        if (moveEvent.pointerId === pointerId && Math.hypot(moveEvent.clientX - startX, moveEvent.clientY - startY) > LONG_PRESS_MOVE_TOLERANCE_PX) {
          cancel();
        }
      };
      const onPointerDownOther = (otherEvent: PointerEvent) => {
        if (otherEvent.pointerId !== pointerId && (otherEvent.pointerType === "touch" || otherEvent.pointerType === "pen")) {
          cancel();
        }
      };
      const onPointerFinish = (finishEvent: PointerEvent) => {
        if (finishEvent.pointerId !== pointerId) return;
        if (opened) {
          finishEvent.preventDefault();
          finishEvent.stopPropagation();
        }
        dispose();
      };
      const onScroll = () => {
        if (!opened) cancel();
      };

      window.addEventListener("pointermove", onPointerMove, { capture: true, signal: controller.signal });
      window.addEventListener("pointerdown", onPointerDownOther, { capture: true, signal: controller.signal });
      window.addEventListener("pointerup", onPointerFinish, { capture: true, signal: controller.signal });
      window.addEventListener("pointercancel", onPointerFinish, { capture: true, signal: controller.signal });
      window.addEventListener("scroll", onScroll, { capture: true, signal: controller.signal });
      window.addEventListener("blur", dispose, { signal: controller.signal });
    }

    timer = setTimeout(triggerOpen, LONG_PRESS_DURATION_MS);
  }, []);

  const consumeSwallowedClick = useCallback((rowKey: string): boolean => {
    const entry = swallowedClickRef.current;
    if (!entry) return false;
    if (entry.rowKey === rowKey && Date.now() <= entry.until) {
      swallowedClickRef.current = null;
      return true;
    }
    if (Date.now() > entry.until) {
      swallowedClickRef.current = null;
    }
    return false;
  }, []);

  return { handleRowPointerDown, consumeSwallowedClick };
}

interface UseSidebarSearchAutoCloseBindingParams {
  readonly searchOpen: boolean;
  readonly query: string;
  readonly sidebarVisible: boolean;
  readonly instanceMenuOpen: boolean;
  readonly delayMs: number;
  readonly searchControlRef: RefObject<HTMLDivElement | null>;
  readonly searchToggleRef: RefObject<HTMLButtonElement | null>;
  readonly viewToggleRef: RefObject<HTMLButtonElement | null>;
  readonly instanceFilterTriggerRef: RefObject<HTMLButtonElement | null>;
  readonly onAutoClose: () => void;
}

/** 将 4 秒空搜索自动收起纯状态机绑定到 document / window 事件（含视图切换按钮相关区保护，卸载时完整清理）。 */
function useSidebarSearchAutoCloseBinding({
  searchOpen,
  query,
  sidebarVisible,
  instanceMenuOpen,
  delayMs,
  searchControlRef,
  searchToggleRef,
  viewToggleRef,
  instanceFilterTriggerRef,
  onAutoClose,
}: UseSidebarSearchAutoCloseBindingParams): RefObject<SidebarSearchAutoCloseMachine | null> {
  const onAutoCloseRef = useRef(onAutoClose);
  onAutoCloseRef.current = onAutoClose;

  const machineRef = useRef<SidebarSearchAutoCloseMachine | null>(null);
  if (!machineRef.current) {
    machineRef.current = createSidebarSearchAutoCloseMachine({
      initialOpen: searchOpen,
      initialQuery: query,
      delayMs,
      onAutoClose: () => {
        onAutoCloseRef.current();
      },
    });
  }

  useEffect(() => {
    const machine = machineRef.current;
    return () => {
      machine?.dispose();
    };
  }, []);

  useEffect(() => {
    machineRef.current?.setOpen(searchOpen);
  }, [searchOpen]);

  useEffect(() => {
    machineRef.current?.setQuery(query);
  }, [query]);

  useEffect(() => {
    machineRef.current?.setRelatedPopupOpen(instanceMenuOpen);
  }, [instanceMenuOpen]);

  useEffect(() => {
    // 侧栏隐藏/折叠或主导航切离会话页时立即静默关闭空搜索框
    machineRef.current?.onSidebarVisibilityChange(sidebarVisible);
  }, [sidebarVisible]);

  const classifyPointerTarget = useCallback(
    (target: EventTarget | null): SearchPointerArea => {
      const node = target instanceof Node ? target : null;
      if (!node) return "external";
      if (searchControlRef.current?.contains(node)) return "search";
      if (searchToggleRef.current?.contains(node) || viewToggleRef.current?.contains(node) || instanceFilterTriggerRef.current?.contains(node)) {
        return "related";
      }
      const element = node.nodeType === 1 ? (node as Element) : node.parentElement;
      if (element?.closest?.('.sidebar-instance-filter-popup, [role="menu"][aria-label="会话实例多选筛选"]')) {
        return "related";
      }
      return "external";
    },
    [instanceFilterTriggerRef, searchControlRef, searchToggleRef, viewToggleRef],
  );

  useEffect(() => {
    if (!searchOpen || typeof document === "undefined") return;
    const machine = machineRef.current;
    if (!machine) return;

    const onPointerDown = (event: PointerEvent) => {
      machine.onPointerDown({
        area: classifyPointerTarget(event.target),
        button: event.button,
        pointerId: event.pointerId,
        isPrimary: event.isPrimary,
      });
    };
    const onPointerUp = (event: PointerEvent) => {
      machine.onPointerUp({ area: classifyPointerTarget(event.target), pointerId: event.pointerId });
    };
    const onPointerCancel = (event: PointerEvent) => {
      machine.onPointerCancel({ area: classifyPointerTarget(event.target), pointerId: event.pointerId });
    };
    const onPointerMove = (event: PointerEvent) => {
      machine.onPointerMove({
        area: classifyPointerTarget(event.target),
        pointerType: event.pointerType,
        pointerId: event.pointerId,
        buttons: event.buttons,
      });
    };
    const onContextMenu = (event: MouseEvent) => {
      machine.onContextMenu(classifyPointerTarget(event.target));
    };
    const onFocusIn = (event: FocusEvent) => {
      machine.onFocusIn(classifyPointerTarget(event.target));
    };
    const onCopy = (event: Event) => {
      const targetArea = classifyPointerTarget(event.target);
      const activeArea = classifyPointerTarget(document.activeElement);
      machine.onCopy(targetArea !== "external" || activeArea !== "external" ? "related" : "external");
    };
    const onWindowBlur = () => {
      machine.onWindowBlur();
    };

    document.addEventListener("pointerdown", onPointerDown, true);
    document.addEventListener("pointerup", onPointerUp, true);
    document.addEventListener("pointercancel", onPointerCancel, true);
    document.addEventListener("pointermove", onPointerMove, { capture: true, passive: true });
    document.addEventListener("contextmenu", onContextMenu, true);
    document.addEventListener("focusin", onFocusIn, true);
    document.addEventListener("copy", onCopy, true);
    document.addEventListener("elves-copy", onCopy, true);
    window.addEventListener("blur", onWindowBlur);

    return () => {
      document.removeEventListener("pointerdown", onPointerDown, true);
      document.removeEventListener("pointerup", onPointerUp, true);
      document.removeEventListener("pointercancel", onPointerCancel, true);
      document.removeEventListener("pointermove", onPointerMove, true);
      document.removeEventListener("contextmenu", onContextMenu, true);
      document.removeEventListener("focusin", onFocusIn, true);
      document.removeEventListener("copy", onCopy, true);
      document.removeEventListener("elves-copy", onCopy, true);
      window.removeEventListener("blur", onWindowBlur);
    };
  }, [classifyPointerTarget, searchOpen]);

  return machineRef;
}

interface SidebarToolbarProps {
  readonly viewMode: SidebarViewMode;
  readonly searchOpen: boolean;
  readonly query: string;
  /** W-02：是否允许点击「新建会话」（!readOnly && anyBackendConnected，不被主会话局部只读连坐禁用） */
  readonly canCreateNewSession: boolean;
  readonly hasInstances: boolean;
  readonly instanceMenuOpen: boolean;
  readonly instanceMenuItems: readonly PopoverMenuItem[];
  readonly instanceSummary: InstanceFilterSummary;
  readonly searchControlRef: RefObject<HTMLDivElement | null>;
  readonly searchInputRef: RefObject<HTMLInputElement | null>;
  readonly searchToggleRef: RefObject<HTMLButtonElement | null>;
  readonly viewToggleRef: RefObject<HTMLButtonElement | null>;
  readonly instanceFilterTriggerRef: RefObject<HTMLButtonElement | null>;
  readonly autoCloseMachineRef: RefObject<SidebarSearchAutoCloseMachine | null>;
  readonly onToggleViewMode: () => void;
  readonly onQueryChange: (nextValue: string) => void;
  readonly onCloseSearch: () => void;
  readonly onToggleSearch: () => void;
  readonly onInstanceMenuOpenChange: (nextOpen: boolean) => void;
  readonly onNewSession?: () => void;
}

/**
 * 侧栏顶部工具条：
 * - 用户指定产品 logo 使用原始 SVG；这里只约束显示尺寸，保留实例与项目原有图标。
 * - 用户要求顶部两图标更紧凑，新增类型筛选在其左侧；0px 容器间距、28px 按钮保留独立点击区域；
 *   类型筛选图标与右侧切换、搜索图标等大：三者统一为 16×16px，保留原 28px 按钮宽度。
 * - 用户要求视图切换按钮只显示一个图标；实际视图图标统一随模式切换。
 * - 用户要求会话搜索有内容时始终显示右侧清除按钮，Esc 保留关闭侧栏搜索栏的既有交互；
 * - 用户要求（2026-12-09）：单击搜索展开/收起搜索输入框统一接入 --motion-* 微缩放（0.96↔1）与透明度（0%↔100%）动效，同格叠放保持 36px 恒高零跳动。
 * - 用户要求：侧栏搜索有关键词时一律保留；仅搜索框为空且用户离开搜索相关区域时延迟 4 秒自动收起并还原“＋ 新建会话”。
 */
function SidebarToolbar({
  viewMode,
  searchOpen,
  query,
  canCreateNewSession,
  hasInstances,
  instanceMenuOpen,
  instanceMenuItems,
  instanceSummary,
  searchControlRef,
  searchInputRef,
  searchToggleRef,
  viewToggleRef,
  instanceFilterTriggerRef,
  autoCloseMachineRef,
  onToggleViewMode,
  onQueryChange,
  onCloseSearch,
  onToggleSearch,
  onInstanceMenuOpenChange,
  onNewSession,
}: SidebarToolbarProps) {
  const viewSwitchLabel = viewMode === "projects" ? "切换到最近会话" : "切换到项目视图";

  // 用户要求（2026-12-09 / DESIGN.md 99.4）：搜索框与“新建会话”按钮在同一 36px 槽位原地互斥，开合时交叉过渡并保持恒高、不引发下方列表跳动。
  // 对齐 6072e9be6 features/shell.js:566-632：展开时搜索框 220ms 微缩放淡入（sidebar-search-in）；收起时搜索框 165ms 淡出（sidebar-search-out，
  // 期间保持挂载并 inert），“新建会话”同时 220ms 淡入（sidebar-new-chat-in）。时长曲线由 motion-shell.css 引用 --motion-* 变量；
  // 首次挂载（含带关键词恢复的已展开状态）与 prefers-reduced-motion: reduce 下不播过渡、直接切换。
  const [searchSwap, setSearchSwap] = useState<{ readonly prevOpen: boolean; readonly closing: boolean }>({ prevOpen: searchOpen, closing: false });
  if (searchSwap.prevOpen !== searchOpen) {
    setSearchSwap({ prevOpen: searchOpen, closing: !searchOpen && !prefersReducedMotion() });
  }
  const searchClosing = searchSwap.closing;
  const newSessionRef = useRef<HTMLButtonElement | null>(null);
  const searchSwapMountedRef = useRef(false);
  useLayoutEffect(() => {
    if (!searchSwapMountedRef.current) {
      searchSwapMountedRef.current = true;
      return;
    }
    pulseEnteringAttribute(searchOpen ? searchControlRef.current : newSessionRef.current, MOTION_ENTER_FALLBACK_MS);
  }, [searchOpen, searchControlRef]);
  useEffect(() => {
    if (!searchClosing) return undefined;
    const handle = waitForMotionEnd(searchControlRef.current, {
      type: "animation",
      name: "sidebar-search-out",
      fallbackMs: MOTION_EXIT_FALLBACK_MS,
      onFinish: () => setSearchSwap(prev => (prev.closing ? { prevOpen: prev.prevOpen, closing: false } : prev)),
    });
    return () => handle.cancel();
  }, [searchClosing, searchControlRef]);

  return (
    /* 对齐旧基线 layout.css:170-203 与 shell.js:157-160（2026-12-18 13:04 用户明确要求左侧会话列表触发按钮按原基线对齐主会话顶栏最左 #open-sidebar）：
       由父级 workspace-sidebar-inner 提供 16px 12px 外边距；顶栏 .sidebar-header 内边距 0 8px 16px（高 48px）、品牌 7px 间距 24px 行高、
       右侧 3 个按钮固定 28×32px 零间距，下方紧接 36px 恒高新建会话/搜索槽。 */
    <div className="flex shrink-0 flex-col" data-slot="sidebar-header-block">
      <div className="sidebar-header flex items-center justify-between gap-2 px-2 pb-4">
        <div className="sidebar-brand flex min-w-0 items-center gap-[7px]" data-slot="sidebar-brand">
          <img src={PRODUCT_LOGO_SRC} alt="Elves" width={24} height={24} className="block size-6 shrink-0 object-contain" />
          <span className="truncate text-[1.14286rem] font-semibold leading-[24px] text-fg">Elves</span>
        </div>

        <div className="sidebar-header-actions flex shrink-0 items-center gap-0" data-slot="sidebar-header-actions">
          {hasInstances ? (
            <PopoverMenu
              open={instanceMenuOpen}
              onOpenChange={onInstanceMenuOpenChange}
              items={instanceMenuItems}
              searchMode="off"
              menuLabel="会话实例多选筛选"
              side="bottom"
              className="w-max min-w-[180px] max-w-[min(220px,calc(100vw-16px))] sidebar-instance-filter-popup"
              trigger={
                <Button
                  ref={instanceFilterTriggerRef}
                  variant="ghost"
                  size="sm"
                  iconOnly
                  aria-label={instanceSummary.ariaLabel}
                  title={instanceSummary.label}
                  data-sidebar-instance-filter="true"
                  data-backend={instanceSummary.iconBackend}
                  // 按 v0.1.3 基线还原（UIP-0079 / UIP-0080）：实例筛选按钮悬停与菜单展开态背景恒透明 rgba(0, 0, 0, 0)，全部会话态图标维持 muted 色（rgba(212, 212, 212, 0.675)）不提亮，桌面与手机抽屉共用。
                  className={cn(
                    "relative h-8 min-h-8 w-7 min-w-7 border-0 p-0 hover:enabled:bg-transparent active:enabled:bg-transparent",
                    instanceSummary.iconBackend === "claude"
                      ? "text-[#d97757]"
                      : instanceSummary.iconBackend === "antigravity"
                        ? "text-[#3186ff]"
                        : instanceSummary.iconBackend === "codex"
                          ? "text-fg"
                          : "text-muted",
                  )}
                >
                  <InstanceBackendIcon backend={instanceSummary.iconBackend} size={16} />
                  {instanceSummary.selectedCount > 1 ? (
                    <Badge
                      size="sm"
                      variant="accent"
                      aria-hidden="true"
                      className="pointer-events-none absolute -top-0.5 -right-0.5 h-3.5 min-w-3.5 rounded-full border-0 px-1 text-[0.64286rem] leading-none"
                    >
                      {instanceSummary.selectedCount}
                    </Badge>
                  ) : null}
                </Button>
              }
            />
          ) : null}

          <Tooltip content={viewSwitchLabel} side="bottom">
            <Button
              ref={viewToggleRef}
              variant="ghost"
              size="sm"
              iconOnly
              aria-label={viewSwitchLabel}
              data-sidebar-view-toggle="true"
              data-mode={viewMode}
              onClick={onToggleViewMode}
              className="h-8 min-h-8 w-7 min-w-7 border-0 p-0 text-muted hover:bg-hover hover:text-fg"
            >
              {viewMode === "projects" ? <RecentViewIcon size={16} /> : <FolderClosedIcon size={16} />}
            </Button>
          </Tooltip>

          {/* 按 v0.1.3 基线还原（UIP-0069 / UIP-0087 / UIP-0088）：搜索切换按钮名称固定「搜索会话与项目」，常态/悬停/激活态背景透明 rgba(0, 0, 0, 0)，激活态（aria-pressed=true）图标色固定 #3076df（rgb(48, 118, 223)），桌面与手机抽屉共用。 */}
          <Tooltip content="搜索会话与项目" side="bottom">
            <Button
              ref={searchToggleRef}
              variant="ghost"
              size="sm"
              iconOnly
              aria-label="搜索会话与项目"
              aria-expanded={searchOpen}
              aria-pressed={searchOpen}
              data-sidebar-search-toggle="true"
              onClick={onToggleSearch}
              className={cn(
                "h-8 min-h-8 w-7 min-w-7 border-0 p-0 hover:enabled:bg-transparent active:enabled:bg-transparent",
                searchOpen ? "text-[#3076df] hover:text-[#3076df]" : "text-muted hover:text-fg",
              )}
            >
              <Icon name="search" size={16} />
            </Button>
          </Tooltip>
        </div>
      </div>

      {/* sidebar-action：36px 恒高新建会话 / 搜索框原地互斥，杜绝切换跳动；两者叠放同一网格单元，收起期间交叉过渡（6072e9be6 layout.css:190-192） */}
      <div className="sidebar-action grid h-9 min-h-[36px] min-w-0 grid-cols-1 items-center [&>*]:col-start-1 [&>*]:row-start-1" data-slot="sidebar-action">
        {searchOpen || searchClosing ? (
          <div
            ref={searchControlRef}
            data-sidebar-search-control="true"
            data-closing={!searchOpen ? "true" : undefined}
            inert={!searchOpen}
            className="w-full min-w-0"
          >
            {/* 按 v0.1.3 基线还原（UIP-0089 / UIP-0090 / UIP-0091）：外框 36px（md、y=64、输入框 34px）与新建会话等高，无前置放大镜图标，占位符与无障碍名称固定「搜索会话与项目」，左右内边距默认 10px（360px～760px 线性收缩至 5px），保留 12px/1.4 紧凑字号。 */}
            <SearchInput
              ref={searchInputRef}
              size="md"
              showSearchIcon={false}
              aria-label="搜索会话与项目"
              placeholder="搜索会话与项目"
              className="text-[length:var(--control-font-size-sm,12px)] leading-[1.4]"
              value={query}
              onValueChange={nextValue => {
                onQueryChange(nextValue);
                autoCloseMachineRef.current?.setQuery(nextValue);
              }}
              onCompositionStart={() => autoCloseMachineRef.current?.onCompositionStart()}
              onCompositionEnd={event => autoCloseMachineRef.current?.onCompositionEnd(event.currentTarget.value)}
              onKeyDown={event => {
                autoCloseMachineRef.current?.onSearchKeyDown(event.key);
                if (event.key === "Escape" && !event.nativeEvent.isComposing && query.length === 0) {
                  event.preventDefault();
                  event.stopPropagation();
                  onCloseSearch();
                }
              }}
              onClear={() => {
                onQueryChange("");
                autoCloseMachineRef.current?.setQuery("");
              }}
            />
          </div>
        ) : null}
        {!searchOpen ? (
          <Button
            ref={newSessionRef}
            variant="ghost"
            size="sm"
            compact
            data-sidebar-new-session="true"
            disabled={!canCreateNewSession || !onNewSession}
            onClick={() => onNewSession?.()}
            // 对齐 6072e9be6 shell.js:157 与 layout.css:203：使用全角「＋ 新建会话」、13px（--control-font-size-md）字号与 0 8px 内边距。
            className="new-chat h-9 min-h-[36px] w-full justify-start border-0 px-2 text-[length:var(--control-font-size-md,13px)] font-medium text-fg hover:bg-hover"
          >
            ＋ 新建会话
          </Button>
        ) : null}
      </div>
    </div>
  );
}

function toOptionalIdSet(source: ReadonlySet<string> | readonly string[] | undefined): ReadonlySet<string> | null {
  if (!source) return null;
  return source instanceof Set ? source : new Set(source);
}

/**
 * 全量基线工作区会话侧栏：
 * - 双视图（项目视图 ↔ 最近视图）：支持优先事项分组头（显示置顶、加入顺序/状态优先、一键清除已读）与悬停/按压延迟下沉保护、日期分组、本地 +40 与服务端分页及项目内单组展开；
 * - 行副态完整指示：复用 SidebarRowBadges（9 态主图标、后台任务数、定时发送标签、等待审批/回复、外部占用锁、删除中/待核对态灰显锁定）；
 * - 完整交互：桌面右键 + 键盘 + 移动端 550ms 长按菜单、SidebarRenameDialog 重命名与自动命名、OPT-017 对称已读/未读、4000ms 空搜索自动收起。
 */
export function WorkspaceSidebar({
  platform,
  groups,
  recentThreads,
  pinnedThreads = [],
  instances = [],
  selectedThreadId = null,
  activeProjectId = null,
  activeRoute = "sessions",
  viewMode: controlledViewMode,
  dateGroupStrategy = "calendar",
  collapsedProjectIds,
  pinnedSectionCollapsed,
  instanceFilter,
  searchQuery,
  sidebarVisible = true,
  sidebarOpen,
  panelPushController,
  drawerMode = false,
  isWideViewport = true,
  sidebarWidthPx = DEFAULT_LEFT_PANEL_WIDTH_PX,
  priorityThreadIds,
  recentPriorityIds: controlledPriorityIds,
  recentPriorityClearableIds: controlledClearableIds,
  showPinnedInRecent: controlledShowPinned,
  pinnedSort: controlledPinnedSort,
  projectsSort: controlledProjectsSort,
  prioritySort: controlledPrioritySort,
  priorityClearing = false,
  canRemoveThreadFromPriority,
  nextCursor: controlledNextCursor,
  hasMore: controlledHasMore,
  loadingMore: controlledLoadingMore,
  projectThreadLimit,
  expandedProjectLimits: controlledExpandedProjectLimits,
  threadDeletions: controlledThreadDeletions,
  checkingDeletionIds,
  deletionConflictIds,
  unreadPendingIds: controlledUnreadPendingIds,
  hasUnsentDraft,
  canAutoNameThread = false,
  sidebarStore = useSidebarStore,
  loading = false,
  revalidating = false,
  error = null,
  readOnly = false,
  anyBackendConnected = true,
  sidebarBusy = false,
  isThreadBackendConnected,
  canOpenInWindow = false,
  canOpenInExplorer = false,
  explorerIconFallback = null,
  canOpenInLocalApp = false,
  showMobileBottomNav = false,
  loggingOut = false,
  searchAutoCloseMs = SIDEBAR_SEARCH_AUTO_CLOSE_MS,
  onSelectThread,
  onViewModeChange,
  onToggleShowPinnedInRecent,
  onPrioritySortChange,
  onClearPriorityRead,
  onLoadMore,
  onExpandProjectLimit,
  onToggleProject,
  onTogglePinnedSection,
  onInstanceFilterChange,
  onSearchQueryChange,
  onNewSession,
  onAddProject,
  onAddFolder,
  onRefreshProject,
  onRetryLoad,
  onOpenSettings,
  onLogout,
  onNewSessionInProject,
  onTogglePinProject,
  onRemoveProject,
  onOpenProjectInExplorer,
  onOpenProjectInLocalApp,
  onRenameThread,
  onSubmitRenameThread,
  onAutoNameThread,
  onTogglePinThread,
  onToggleReadThread,
  onOpenThreadInWindow,
  onCopyThreadCwd,
  onCopyThreadSessionId,
  onOpenThreadInLocalApp,
  threadOpenInTargets,
  onLoadThreadOpenInTargets,
  onOpenThreadInTarget,
  onRemoveThreadFromPriority,
  onDeleteThread,
  onCheckThreadDeletion,
  className,
}: WorkspaceSidebarProps) {
  const storeViewMode = sidebarStore(state => state.viewMode);
  const storeShowPinned = sidebarStore(state => state.showPinned);
  const storePinnedSort = sidebarStore(state => state.pinnedSort);
  const storeProjectsSort = sidebarStore(state => state.projectsSort);
  const storePrioritySort = sidebarStore(state => state.prioritySort);
  const storeRecentLimit = sidebarStore(state => state.recentLimit);
  const storeProjectThreadLimit = sidebarStore(state => state.projectThreadLimit);
  const storeExpandedProjectLimits = sidebarStore(state => state.expandedProjectLimits);
  const storeCollapsedSectionIds = sidebarStore(state => state.collapsedSectionIds);
  const storeNextCursor = sidebarStore(state => state.nextCursor);
  const storeHasMore = sidebarStore(state => state.hasMore);
  const storeLoadingMore = sidebarStore(state => state.loadingMore);
  const storePriorityIds = sidebarStore(state => state.recentPriorityIds);
  const storeClearableIds = sidebarStore(state => state.recentPriorityClearableIds);
  const storeDeletions = sidebarStore(state => state.deletions);
  const storeScope = sidebarStore(state => state.scope);
  const storeUnreadPendingIds = sidebarStore(state => state.unreadPendingIds);
  const storeDemotionTick = sidebarStore(state => state.priorityDemotionState.demotionTick);
  const storePriorityStatusOrder = sidebarStore(state => state.priorityStatusOrder);
  const storePriorityDemotionEntries = sidebarStore(state => state.priorityDemotionState.entries);

  const effectiveViewMode: SidebarViewMode = controlledViewMode ?? storeViewMode;
  const effectiveShowPinned = controlledShowPinned ?? storeShowPinned;
  const effectivePinnedSort: SidebarSortOrder = controlledPinnedSort ?? storePinnedSort;
  const effectiveProjectsSort: SidebarSortOrder = controlledProjectsSort ?? storeProjectsSort;
  const effectivePrioritySort: PrioritySortMode = controlledPrioritySort ?? storePrioritySort;
  const effectiveNextCursor = controlledNextCursor !== undefined ? controlledNextCursor : storeNextCursor;
  const effectiveHasMore = controlledHasMore !== undefined ? controlledHasMore : storeHasMore;
  const effectiveLoadingMore = controlledLoadingMore !== undefined ? controlledLoadingMore : storeLoadingMore;
  // 按 v0.1.3 基线还原（UIP-0092）：未传 projectThreadLimit prop 时接入 sidebarStore.projectThreadLimit（默认 5）。
  const effectiveProjectThreadLimit =
    typeof projectThreadLimit === "number" && Number.isInteger(projectThreadLimit) && projectThreadLimit > 0 ? projectThreadLimit : storeProjectThreadLimit;
  const effectiveExpandedProjectLimits = controlledExpandedProjectLimits ?? storeExpandedProjectLimits;

  const [uncontrolledCollapsed, setUncontrolledCollapsed] = useState<ReadonlySet<string>>(() => new Set());
  const effectiveCollapsed = collapsedProjectIds ?? uncontrolledCollapsed;

  const [uncontrolledPinnedCollapsed, setUncontrolledPinnedCollapsed] = useState(false);
  const effectivePinnedCollapsed = pinnedSectionCollapsed ?? uncontrolledPinnedCollapsed;

  const [uncontrolledInstanceFilter, setUncontrolledInstanceFilter] = useState<InstanceFilterValue>("all");
  const effectiveInstanceFilter = useMemo(
    () => normalizeInstanceFilter(instanceFilter ?? uncontrolledInstanceFilter, instances),
    [instanceFilter, instances, uncontrolledInstanceFilter],
  );

  const [uncontrolledQuery, setUncontrolledQuery] = useState("");
  const effectiveQuery = searchQuery !== undefined ? searchQuery : uncontrolledQuery;
  const [searchOpen, setSearchOpen] = useState(() => effectiveQuery.length > 0);
  const [instanceMenuOpen, setInstanceMenuOpen] = useState(false);
  const [priorityOptionsMenuOpen, setPriorityOptionsMenuOpen] = useState(false);
  const keepInstanceMenuOpenRef = useRef(false);
  const keepPriorityMenuOpenRef = useRef(false);

  const [contextMenuTarget, setContextMenuTarget] = useState<ActiveContextMenuTarget | null>(null);
  const [contextMenuOpen, setContextMenuOpen] = useState(false);
  const [renameTarget, setRenameTarget] = useState<SidebarThreadEntry | null>(null);

  const { handleRowPointerDown, consumeSwallowedClick } = useSidebarLongPress();

  // 同步侧栏弹层开启态到 priorityDemotionState（菜单展开期间挂起过期下沉，关闭后立即结算）
  useEffect(() => {
    sidebarStore.getState().setSidebarPopupOpen(contextMenuOpen || priorityOptionsMenuOpen || instanceMenuOpen);
  }, [contextMenuOpen, instanceMenuOpen, priorityOptionsMenuOpen, sidebarStore]);

  // 抽屉模式（含 <= 760px 桌面窄窗与移动端）由外层抽屉过渡接管，不叠加桌面左栏推栏控制器；
  // 用户要求（2026-12-18 15:09，对齐旧基线 main-navigation.js）：桌面左推栏仅由侧栏自身展开态 effectiveSidebarOpen 驱动，
  // 切往设置/远程会话页仅隐藏外层 .workspace，不得借 sidebarVisible=false 误触发「收起再弹出」推栏动画。
  const effectiveSidebarOpen = sidebarOpen ?? sidebarVisible;
  const activeLeftPushController = drawerMode ? undefined : panelPushController;
  const [leftPanelSnapshot, setLeftPanelSnapshot] = useState<PanelSideSnapshot | null>(() =>
    activeLeftPushController ? activeLeftPushController.getSideState("left") : null,
  );
  const leftFallbackTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const leftCommitRafRef = useRef<number | null>(null);
  const leftCommitRaf2Ref = useRef<number | null>(null);
  const leftActiveTokenRef = useRef<number | null>(null);
  const prevSidebarOpenRef = useRef<boolean>(effectiveSidebarOpen);
  const prevLeftPushControllerRef = useRef<PanelPushController | undefined>(activeLeftPushController);

  // 订阅共享 panelPushController，桌面三列网格宿主触发 transitionend 收尾时同帧收敛本侧状态并清理兜底定时器
  useEffect(() => {
    if (!activeLeftPushController) return undefined;
    return activeLeftPushController.subscribe(state => {
      setLeftPanelSnapshot(state.left);
      if (!state.left.isTransitioning && leftFallbackTimerRef.current !== null) {
        clearTimeout(leftFallbackTimerRef.current);
        leftFallbackTimerRef.current = null;
      }
      if (!state.left.isTransitioning && leftActiveTokenRef.current !== null && state.left.anchorToken === null) {
        leftActiveTokenRef.current = null;
      }
    });
  }, [activeLeftPushController]);

  // T-09 + 2026-12-16 动效对齐：useLayoutEffect 同步落位准备态 + 双 rAF 提交目标过渡，避免收起首帧瞬隐跳变
  useLayoutEffect(() => {
    const controllerSwitched = prevLeftPushControllerRef.current !== activeLeftPushController;
    prevLeftPushControllerRef.current = activeLeftPushController;
    if (!activeLeftPushController) {
      prevSidebarOpenRef.current = effectiveSidebarOpen;
      setLeftPanelSnapshot(null);
      return;
    }
    if (leftCommitRafRef.current !== null && typeof cancelAnimationFrame === "function") {
      cancelAnimationFrame(leftCommitRafRef.current);
      leftCommitRafRef.current = null;
    }
    if (leftCommitRaf2Ref.current !== null && typeof cancelAnimationFrame === "function") {
      cancelAnimationFrame(leftCommitRaf2Ref.current);
      leftCommitRaf2Ref.current = null;
    }
    if (leftFallbackTimerRef.current !== null) {
      clearTimeout(leftFallbackTimerRef.current);
      leftFallbackTimerRef.current = null;
    }
    const openChanged = prevSidebarOpenRef.current !== effectiveSidebarOpen;
    prevSidebarOpenRef.current = effectiveSidebarOpen;
    // 跨响应式断点（抽屉 <-> 桌面推栏）时强制 0ms 瞬时收敛，避免拉宽窗口触发误动画；
    // 桌面展开（从 hidden=true 切入）保留 twoPhase 双帧落位 0px 起点，收起（面板已在屏上展开）直接进入 closing 态同步滑出。
    const snap = controllerSwitched
      ? activeLeftPushController.convergeInstant("left", "breakpoint", { open: effectiveSidebarOpen, widthPx: sidebarWidthPx })
      : openChanged
        ? activeLeftPushController.transition({
            side: "left",
            open: effectiveSidebarOpen,
            widthPx: sidebarWidthPx,
            reason: "toggle",
            twoPhase: effectiveSidebarOpen,
          })
        : activeLeftPushController.convergeInstant("left", "resize", { open: effectiveSidebarOpen, widthPx: sidebarWidthPx });
    leftActiveTokenRef.current = snap.anchorToken;
    setLeftPanelSnapshot(snap);

    const boundToken = snap.anchorToken;
    const scheduleLeftFallback = (fallbackMs: number) => {
      if (fallbackMs <= 0) return;
      leftFallbackTimerRef.current = setTimeout(() => {
        leftFallbackTimerRef.current = null;
        if (leftActiveTokenRef.current === boundToken) {
          leftActiveTokenRef.current = null;
        }
        setLeftPanelSnapshot(activeLeftPushController.completeTransition("left", boundToken));
      }, fallbackMs);
    };

    if (snap.isPreparing && typeof requestAnimationFrame === "function") {
      leftCommitRafRef.current = requestAnimationFrame(() => {
        leftCommitRafRef.current = null;
        if (leftActiveTokenRef.current !== boundToken) return;
        leftCommitRaf2Ref.current = requestAnimationFrame(() => {
          leftCommitRaf2Ref.current = null;
          if (leftActiveTokenRef.current !== boundToken) return;
          const committed = activeLeftPushController.commitTransitionFrame("left", boundToken);
          setLeftPanelSnapshot(committed);
          if (committed.isTransitioning) {
            scheduleLeftFallback(committed.fallbackMs);
          }
        });
      });
    } else if (snap.isPreparing) {
      const committed = activeLeftPushController.commitTransitionFrame("left", boundToken);
      setLeftPanelSnapshot(committed);
      if (committed.isTransitioning) {
        scheduleLeftFallback(committed.fallbackMs);
      }
    } else if (snap.isTransitioning) {
      scheduleLeftFallback(snap.fallbackMs);
    }

    return () => {
      if (leftCommitRafRef.current !== null && typeof cancelAnimationFrame === "function") {
        cancelAnimationFrame(leftCommitRafRef.current);
        leftCommitRafRef.current = null;
      }
      if (leftCommitRaf2Ref.current !== null && typeof cancelAnimationFrame === "function") {
        cancelAnimationFrame(leftCommitRaf2Ref.current);
        leftCommitRaf2Ref.current = null;
      }
      if (leftFallbackTimerRef.current !== null) {
        clearTimeout(leftFallbackTimerRef.current);
        leftFallbackTimerRef.current = null;
      }
      if (leftActiveTokenRef.current !== null) {
        activeLeftPushController.completeTransition("left", leftActiveTokenRef.current);
        leftActiveTokenRef.current = null;
      }
    };
  }, [activeLeftPushController, effectiveSidebarOpen, sidebarWidthPx]);

  const priorityThreadIdSet = useMemo(() => {
    if (controlledPriorityIds) return new Set(controlledPriorityIds);
    if (priorityThreadIds) return priorityThreadIds instanceof Set ? priorityThreadIds : new Set(priorityThreadIds);
    if (storePriorityIds.length > 0) return new Set(storePriorityIds);
    return null;
  }, [controlledPriorityIds, priorityThreadIds, storePriorityIds]);

  const checkingDeletionSet = useMemo(() => toOptionalIdSet(checkingDeletionIds), [checkingDeletionIds]);
  const deletionConflictSet = useMemo(() => toOptionalIdSet(deletionConflictIds), [deletionConflictIds]);
  const unreadPendingSet = useMemo(
    () => toOptionalIdSet(controlledUnreadPendingIds) ?? (storeUnreadPendingIds.length > 0 ? new Set(storeUnreadPendingIds) : null),
    [controlledUnreadPendingIds, storeUnreadPendingIds],
  );

  const getThreadDeletion = useCallback(
    (threadId: string): ThreadDeletionRecord | null => {
      if (controlledThreadDeletions && Object.hasOwn(controlledThreadDeletions, threadId)) {
        return controlledThreadDeletions[threadId] ?? null;
      }
      return sidebarStore.getState().getThreadDeletion(threadId, storeScope);
    },
    [controlledThreadDeletions, sidebarStore, storeScope],
  );

  const deletedThreadIdSet = useMemo(() => {
    const ids = new Set<string>();
    if (controlledThreadDeletions) {
      for (const [id, rec] of Object.entries(controlledThreadDeletions)) {
        if (rec?.state === "deleted") ids.add(id);
      }
    }
    for (const rec of Object.values(storeDeletions)) {
      if (rec.deviceId === storeScope && rec.state === "deleted") ids.add(rec.threadId);
    }
    return ids;
  }, [controlledThreadDeletions, storeDeletions, storeScope]);

  const searchControlRef = useRef<HTMLDivElement | null>(null);
  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const searchToggleRef = useRef<HTMLButtonElement | null>(null);
  const viewToggleRef = useRef<HTMLButtonElement | null>(null);
  const instanceFilterTriggerRef = useRef<HTMLButtonElement | null>(null);

  const autoCloseMachineRef = useSidebarSearchAutoCloseBinding({
    searchOpen,
    query: effectiveQuery,
    sidebarVisible,
    instanceMenuOpen,
    delayMs: searchAutoCloseMs,
    searchControlRef,
    searchToggleRef,
    viewToggleRef,
    instanceFilterTriggerRef,
    onAutoClose: () => setSearchOpen(false),
  });

  const updateSearchQuery = useCallback(
    (nextQuery: string) => {
      if (searchQuery === undefined) setUncontrolledQuery(nextQuery);
      onSearchQueryChange?.(nextQuery);
    },
    [onSearchQueryChange, searchQuery],
  );

  const handleToggleViewMode = useCallback(() => {
    const nextMode: SidebarViewMode = effectiveViewMode === "projects" ? "recent" : "projects";
    if (controlledViewMode === undefined) {
      sidebarStore.getState().setViewMode(nextMode);
    }
    onViewModeChange?.(nextMode);
  }, [controlledViewMode, effectiveViewMode, onViewModeChange, sidebarStore]);

  const handleToggleProject = useCallback(
    (projectId: string, nextCollapsed: boolean) => {
      if (collapsedProjectIds === undefined) {
        setUncontrolledCollapsed(prev => {
          const next = new Set(prev);
          if (nextCollapsed) next.add(projectId);
          else next.delete(projectId);
          return next;
        });
      }
      if (nextCollapsed && controlledExpandedProjectLimits === undefined) {
        sidebarStore.getState().collapseProjectLimit(projectId);
      }
      onToggleProject?.(projectId, nextCollapsed);
    },
    [collapsedProjectIds, controlledExpandedProjectLimits, onToggleProject, sidebarStore],
  );

  const handleTogglePinnedSection = useCallback(
    (nextCollapsed: boolean) => {
      if (pinnedSectionCollapsed === undefined) setUncontrolledPinnedCollapsed(nextCollapsed);
      onTogglePinnedSection?.(nextCollapsed);
    },
    [onTogglePinnedSection, pinnedSectionCollapsed],
  );

  const handleClearFilters = useCallback(() => {
    updateSearchQuery("");
    if (instanceFilter === undefined) setUncontrolledInstanceFilter("all");
    onInstanceFilterChange?.("all");
  }, [instanceFilter, onInstanceFilterChange, updateSearchQuery]);

  const enabledInstances = useMemo(() => instances.filter(item => item.enabled !== false), [instances]);
  const instanceSummary = useMemo(() => getInstanceFilterSummary(effectiveInstanceFilter, enabledInstances), [effectiveInstanceFilter, enabledInstances]);

  const handleToggleInstance = useCallback(
    (targetId: string) => {
      const nextFilter = toggleInstanceFilterSelection(effectiveInstanceFilter, targetId, enabledInstances);
      if (instanceFilter === undefined) setUncontrolledInstanceFilter(nextFilter);
      sidebarStore.getState().resetRecentLimit();
      sidebarStore.getState().resetExpandedProjectLimits();
      onInstanceFilterChange?.(nextFilter);
    },
    [effectiveInstanceFilter, enabledInstances, instanceFilter, onInstanceFilterChange, sidebarStore],
  );

  // 用户要求仅一个已开启实例时点击关闭，多个时保留；options 含“全部会话”，故超过两项才表示多个实例。
  // 筛选改为实例 ID 后仍保留用户要求的品牌配色，兼容旧类型值与各实例值；
  // 用户要求实例多选连续操作；勾选区由公共菜单保留 1em 占位，不因选中与否跳动。
  const instanceMenuItems = useMemo<PopoverMenuItem[]>(() => {
    const keepOpenOnMulti = enabledInstances.length > 1;
    const isAllSelected = effectiveInstanceFilter === "all";
    return [
      {
        id: "all",
        label: "全部会话",
        icon: <InstanceBackendIcon backend="all" size={14} />,
        // 按 v0.1.3 基线还原（UIP-0081）：实例多选筛选菜单项暴露 menuitemcheckbox 角色与 aria-checked 状态。
        role: "menuitemcheckbox",
        checkable: true,
        selected: isAllSelected,
        onSelect: () => {
          if (keepOpenOnMulti) keepInstanceMenuOpenRef.current = true;
          handleToggleInstance("all");
        },
      },
      ...enabledInstances.map(instance => ({
        id: instance.id,
        label: resolveInstanceDisplayName(instance),
        icon: <InstanceBackendIcon backend={instance.backend} size={14} />,
        role: "menuitemcheckbox" as const,
        checkable: true,
        selected: !isAllSelected && effectiveInstanceFilter.includes(instance.id),
        keywords: [instance.id, instance.backend ?? "", instance.wslDistribution ?? ""].filter(Boolean),
        onSelect: () => {
          if (keepOpenOnMulti) keepInstanceMenuOpenRef.current = true;
          handleToggleInstance(instance.id);
        },
      })),
    ];
  }, [effectiveInstanceFilter, enabledInstances, handleToggleInstance]);

  // 优先事项分组头「更多功能」菜单项（置顶开关 + 加入顺序/状态优先互斥单选）
  const priorityMenuItems = useMemo<PopoverMenuItem[]>(() => {
    const descriptors = buildPriorityHeaderMenuItems({
      showPinned: effectiveShowPinned,
      prioritySort: effectivePrioritySort,
      disabled: readOnly,
      disabledReason: readOnly ? "只读模式下不可修改" : "",
    });
    return descriptors.map(desc => ({
      id: desc.id,
      group: desc.group,
      label: desc.label,
      icon: mapActionIcon(desc.icon),
      // 按 v0.1.3 基线还原（UIP-0086）：透传“置顶”menuitemcheckbox 与排序项 menuitemradio 角色及 aria-checked 状态。
      role: desc.role,
      selected: desc.selected,
      disabled: desc.disabled,
      onSelect: () => {
        keepPriorityMenuOpenRef.current = true;
        if (desc.id === "show-pinned") {
          const nextShow = !effectiveShowPinned;
          if (controlledShowPinned === undefined) sidebarStore.getState().setShowPinned(nextShow);
          onToggleShowPinnedInRecent?.(nextShow);
        } else {
          const nextSort: PrioritySortMode = desc.id === "priority-sort-status" ? "status" : "default";
          if (controlledPrioritySort === undefined) sidebarStore.getState().setPrioritySort(nextSort);
          onPrioritySortChange?.(nextSort);
        }
      },
    }));
  }, [
    controlledPrioritySort,
    controlledShowPinned,
    effectivePrioritySort,
    effectiveShowPinned,
    onPrioritySortChange,
    onToggleShowPinnedInRecent,
    readOnly,
    sidebarStore,
  ]);

  // 过滤已彻底删除的会话
  const liveGroups = useMemo(() => {
    if (deletedThreadIdSet.size === 0) return groups;
    return groups.map(group => ({
      ...group,
      threads: (group.threads ?? []).filter(thread => !deletedThreadIdSet.has(thread.id)),
    }));
  }, [deletedThreadIdSet, groups]);

  const livePinnedThreads = useMemo(() => {
    if (deletedThreadIdSet.size === 0) return pinnedThreads;
    return pinnedThreads.filter(thread => !deletedThreadIdSet.has(thread.id));
  }, [deletedThreadIdSet, pinnedThreads]);

  // S6 BUG ①：pinnedThreads 数组中的条目未必显式自带 pinned: true，统一以 ID 集合核验真实置顶态（对齐旧基线 list.js:1635）。
  const pinnedThreadIdSet = useMemo(() => new Set(livePinnedThreads.map(thread => thread.id)), [livePinnedThreads]);

  // 侧栏右键「打开方式 >」二级子菜单 30s 上下文隔离缓存，授权范围变更时立即清空避免跨授权串台。
  const openInTargetsCacheRef = useRef<OpenInTargetsCache | null>(null);
  if (!openInTargetsCacheRef.current) {
    openInTargetsCacheRef.current = createOpenInTargetsCache(OPEN_IN_SUBMENU_CACHE_TTL_MS);
  }
  useEffect(() => {
    openInTargetsCacheRef.current?.invalidateAll();
  }, [storeScope]);

  const preparedTree = useMemo(
    () =>
      filterAndFlattenSidebar({
        groups: liveGroups,
        pinnedThreads: livePinnedThreads,
        instances,
        instanceFilter: effectiveInstanceFilter,
        query: effectiveQuery,
        collapsedProjectIds: effectiveCollapsed,
        pinnedSectionCollapsed: effectivePinnedCollapsed,
        pinnedSort: effectivePinnedSort,
        // 按 v0.1.3 基线还原（UIP-0094）：接入 projectsSort（默认 updated_at）按最近活动时间降序混排项目内会话，桌面与手机抽屉共用。
        projectsSort: effectiveProjectsSort,
      }),
    [
      effectiveCollapsed,
      effectiveInstanceFilter,
      effectivePinnedCollapsed,
      effectivePinnedSort,
      effectiveProjectsSort,
      effectiveQuery,
      instances,
      liveGroups,
      livePinnedThreads,
    ],
  );

  // 按 v0.1.3 基线还原（UIP-0093 / list.js:1592-1593）：展开态空项目按「已移至置顶区 / 不符合实例筛选 / 暂无会话」三态区分占位文案。
  const rawGroupsById = useMemo(() => new Map(liveGroups.map(group => [group.id, group])), [liveGroups]);
  const visiblePinnedIdSet = useMemo(() => new Set(preparedTree.pinnedThreads.map(item => item.id)), [preparedTree.pinnedThreads]);
  const resolveEmptyProjectHint = useCallback(
    (group: VirtualSidebarProjectGroup): string => {
      const rawThreads = rawGroupsById.get(group.id)?.threads ?? [];
      if (rawThreads.length === 0) return "暂无会话";
      return rawThreads.some(thread => visiblePinnedIdSet.has(thread.id)) ? "会话已移至置顶区" : "没有符合实例筛选的会话";
    },
    [rawGroupsById, visiblePinnedIdSet],
  );

  // 最近视图优先事项状态排序与下沉保护结算
  const effectivePriorityIdsList = useMemo(() => {
    if (controlledPriorityIds) return controlledPriorityIds;
    if (priorityThreadIdSet) return [...priorityThreadIdSet];
    return undefined;
  }, [controlledPriorityIds, priorityThreadIdSet]);

  const effectiveClearableIdsList = controlledClearableIds ?? storeClearableIds;

  const recentPriorityInputs = useMemo(() => {
    const allSourceThreads: SidebarThreadEntry[] = recentThreads
      ? [...recentThreads, ...livePinnedThreads]
      : [...liveGroups.flatMap(g => g.threads ?? []), ...livePinnedThreads];
    const byId = new Map<string, SidebarThreadEntry>();
    for (const item of allSourceThreads) {
      if (item?.id && !byId.has(item.id)) byId.set(item.id, item);
    }
    const baseIds = effectivePriorityIdsList ?? allSourceThreads.filter(item => isRecentPriorityPendingState(item)).map(item => item.id);
    const pendingById = new Map<string, boolean>();
    for (const id of baseIds) {
      const item = byId.get(id);
      if (item) pendingById.set(id, isRecentPriorityPendingState(item));
    }
    return { baseIds, pendingById };
  }, [effectivePriorityIdsList, liveGroups, livePinnedThreads, recentThreads]);

  // 严格在 effect 中结算「状态优先」排序演进与延迟下沉状态机，禁止在 render / useMemo 内触发 Zustand set
  useEffect(() => {
    if (effectiveViewMode !== "recent" || effectivePrioritySort !== "status") return;
    const storeState = sidebarStore.getState();
    if (storeState.prioritySort !== "status") {
      storeState.setPrioritySort("status", { authoritative: false });
    }
    sidebarStore.getState().evaluatePriorityStatusOrder({
      baseIds: recentPriorityInputs.baseIds,
      pendingById: recentPriorityInputs.pendingById,
      focusedThreadId: sidebarVisible ? selectedThreadId : null,
      hasUnsentDraft,
    });
  }, [effectivePrioritySort, effectiveViewMode, hasUnsentDraft, recentPriorityInputs, selectedThreadId, sidebarStore, sidebarVisible, storeDemotionTick]);

  const { orderedPriorityIds, protectedPriorityIds } = useMemo(() => {
    if (effectiveViewMode !== "recent" || effectivePrioritySort !== "status") {
      return { orderedPriorityIds: effectivePriorityIdsList, protectedPriorityIds: new Set<string>() };
    }
    const ordered = projectRecentPriorityReadOnly(storePriorityStatusOrder?.order, recentPriorityInputs.baseIds);
    const protectedSet = new Set<string>(Object.keys(storePriorityDemotionEntries));
    return { orderedPriorityIds: ordered, protectedPriorityIds: protectedSet };
  }, [
    effectivePriorityIdsList,
    effectivePrioritySort,
    effectiveViewMode,
    recentPriorityInputs.baseIds,
    storePriorityDemotionEntries,
    storePriorityStatusOrder,
  ]);

  const recentView = useMemo(
    () =>
      prepareRecentSidebarView({
        groups: liveGroups,
        recentThreads,
        pinnedThreads: livePinnedThreads,
        instances,
        instanceFilter: effectiveInstanceFilter,
        query: effectiveQuery,
        recentPriorityIds: effectivePriorityIdsList,
        recentPriorityClearableIds: effectiveClearableIdsList,
        orderedPriorityIds,
        protectedPriorityIds,
        showPinned: effectiveShowPinned,
        pinnedSort: effectivePinnedSort,
        recentLimit: storeRecentLimit || DEFAULT_RECENT_LIMIT,
        nextCursor: effectiveNextCursor,
        hasMore: effectiveHasMore,
        deletedThreadIds: deletedThreadIdSet,
        dateGroupStrategy,
      }),
    [
      dateGroupStrategy,
      deletedThreadIdSet,
      effectiveClearableIdsList,
      effectiveHasMore,
      effectiveInstanceFilter,
      effectiveNextCursor,
      effectivePinnedSort,
      effectivePriorityIdsList,
      effectiveQuery,
      effectiveShowPinned,
      instances,
      liveGroups,
      livePinnedThreads,
      orderedPriorityIds,
      protectedPriorityIds,
      recentThreads,
      storeRecentLimit,
    ],
  );

  const collapsedSectionSet = useMemo(() => new Set(storeCollapsedSectionIds), [storeCollapsedSectionIds]);

  const handleExpandProject = useCallback(
    (projectId: string, totalCount: number) => {
      const step = effectiveProjectThreadLimit > 0 ? effectiveProjectThreadLimit : 5;
      const currentLimit = effectiveExpandedProjectLimits[projectId] ?? step;
      const nextLimit = Math.min(totalCount, currentLimit + step);
      if (controlledExpandedProjectLimits === undefined) {
        sidebarStore.getState().expandProjectLimit(projectId, totalCount, step);
      }
      onExpandProjectLimit?.(projectId, nextLimit);
    },
    [controlledExpandedProjectLimits, effectiveExpandedProjectLimits, effectiveProjectThreadLimit, onExpandProjectLimit, sidebarStore],
  );

  const dispatchProjectAction = useCallback(
    (actionId: ProjectContextActionId, project: SidebarProjectEntry) => {
      if (actionId === "new-session") onNewSessionInProject?.(project);
      else if (actionId === "toggle-pin-project") onTogglePinProject?.(project);
      else if (actionId === "remove-project") onRemoveProject?.(project);
      else if (actionId === "refresh-project") onRefreshProject?.(project);
      else if (actionId === "add-folder") (onAddFolder ?? onAddProject)?.(project);
      else if (actionId === "open-in-explorer") (onOpenProjectInExplorer ?? onOpenProjectInLocalApp)?.(project);
      else if (actionId === "open-in-local") onOpenProjectInLocalApp?.(project);
    },
    [onAddFolder, onAddProject, onNewSessionInProject, onOpenProjectInExplorer, onOpenProjectInLocalApp, onRefreshProject, onRemoveProject, onTogglePinProject],
  );

  const dispatchThreadAction = useCallback(
    (actionId: ThreadContextActionId, thread: SidebarThreadEntry) => {
      const deletion = getThreadDeletion(thread.id);
      const isDeleting = Boolean(deletion && deletion.state !== "confirming" && deletion.state !== "deleted");
      switch (actionId) {
        case "rename":
          // 用户要求从左侧菜单弹窗改名；沿用后端 1–200 字符限制，只有成功回执才能更新各列表和当前标题。
          if (onSubmitRenameThread) setRenameTarget(thread);
          else onRenameThread?.(thread);
          break;
        case "toggle-pin":
          onTogglePinThread?.(thread);
          break;
        case "toggle-read":
          onToggleReadThread?.(thread);
          break;
        case "open-in-window":
          onOpenThreadInWindow?.(thread);
          break;
        case "copy-cwd":
          if (onCopyThreadCwd) onCopyThreadCwd(thread);
          else if (thread.cwd) void copyText(thread.cwd);
          break;
        case "copy-session-id":
          if (onCopyThreadSessionId) onCopyThreadSessionId(thread);
          else void copySessionId(thread, { writeText: text => copyText(text) });
          break;
        case "open-in-local":
          onOpenThreadInLocalApp?.(thread);
          break;
        case "remove-from-priority":
          onRemoveThreadFromPriority?.(thread);
          break;
        case "delete":
          if (isDeleting && deletion) {
            if (onCheckThreadDeletion) onCheckThreadDeletion(thread, deletion);
            else onDeleteThread?.(thread);
          } else {
            onDeleteThread?.(thread);
          }
          break;
      }
    },
    [
      getThreadDeletion,
      onCheckThreadDeletion,
      onCopyThreadCwd,
      onCopyThreadSessionId,
      onDeleteThread,
      onOpenThreadInLocalApp,
      onOpenThreadInWindow,
      onRemoveThreadFromPriority,
      onRenameThread,
      onSubmitRenameThread,
      onTogglePinThread,
      onToggleReadThread,
    ],
  );

  // W-02：全局新建会话按钮仅受 readOnly || !anyBackendConnected 约束；侧栏行菜单按钮受 readOnly || sidebarBusy || !anyBackendConnected 约束（不被主会话局部只读连坐）。
  const canCreateNewSession = !readOnly && anyBackendConnected !== false;
  const rowMenuDisabled = readOnly || sidebarBusy || anyBackendConnected === false;
  // 手机端/抽屉模式/无悬停设备上会话行与项目行的 `...` 菜单按钮保持常显，桌面端保留悬停显现。
  const showRowMenuAlways = showMobileBottomNav || drawerMode;
  // S6 BUG ④：仅真实桌面宽屏环境且 canOpenInWindow 为真时显示「独立窗口打开」（对齐 openInModel.ts:436）。
  const effectiveCanOpenInWindow = platform === "desktop" && canOpenInWindow && isWideViewport !== false && !drawerMode;

  // 用户要求右键菜单不能因侧栏刷新再次弹出，也不能沿用刷新前的屏幕坐标；
  // 侧栏原位复用同一触发按钮时直接保留原绑定并跳过无变化菜单重建，换绑新行时按行内偏移重算锚点。
  const contextMenuItems = useMemo<ContextMenuItem[]>(() => {
    if (!contextMenuTarget) return [];
    if (contextMenuTarget.kind === "project") {
      const openInExplorerAvailable = canOpenInExplorer || Boolean(onOpenProjectInExplorer);
      const projectHasDirectory = Boolean((contextMenuTarget.project.cwd ?? contextMenuTarget.project.path)?.trim());
      return buildProjectContextMenuItems({
        pinned: contextMenuTarget.project.pinned,
        platform,
        canOpenInExplorer: openInExplorerAvailable,
        openInExplorerDisabled: openInExplorerAvailable && !projectHasDirectory,
        // 按 v0.1.3 基线还原（UIP-0099 / UIP-0100）：本机桌面项目右键第 3 项统一渲染「在资源管理器中打开」与 13×13px 彩色 File Explorer PNG，避免回落为「在本地应用打开」。
        canOpenInLocalApp: openInExplorerAvailable ? false : canOpenInLocalApp,
        canRefreshProject: Boolean(onRefreshProject),
        canAddFolder: Boolean(onAddFolder),
        readOnly: readOnly || anyBackendConnected === false,
      }).map(desc => ({
        id: desc.id,
        label: desc.label,
        icon:
          desc.id === "open-in-explorer"
            ? renderOpenInTargetIcon({ target: "fileManager", label: "File Explorer" }, "size-[1em]", explorerIconFallback)
            : mapActionIcon(desc.icon),
        disabled: desc.disabled || (desc.id === "remove-project" && !onRemoveProject),
        danger: desc.danger,
        separatorBefore: desc.separatorBefore,
        onSelect: () => dispatchProjectAction(desc.id, contextMenuTarget.project),
      }));
    }

    const rawThread = contextMenuTarget.thread;
    const isPinned = Boolean(rawThread.pinned || pinnedThreadIdSet.has(rawThread.id));
    const thread = isPinned !== Boolean(rawThread.pinned) ? { ...rawThread, pinned: isPinned } : rawThread;
    const status = resolveSessionStatus(thread);
    const deletion = getThreadDeletion(thread.id);
    const isProtected = protectedPriorityIds.has(thread.id);
    const clearableByCallback = canRemoveThreadFromPriority ? canRemoveThreadFromPriority(thread) : Boolean(onRemoveThreadFromPriority);
    const canRemoveFromPriority = !isProtected && !priorityClearing && clearableByCallback;
    const removeReason = priorityClearing
      ? "正在移出优先事项"
      : isProtected
        ? "保护期内暂不可移出分组，下沉后可移出"
        : !clearableByCallback
          ? "仅空闲且已读的会话可移出分组"
          : "";
    // W-01：按目标会话所属后端独立裁决连接可用性，不因主面板选中离线后端而锁死在线后端的会话动作。
    const targetBackendConnected = isThreadBackendConnected ? isThreadBackendConnected(thread) : anyBackendConnected !== false;

    return buildThreadContextMenuItems({
      thread,
      status,
      platform,
      isPinned,
      canOpenInWindow: effectiveCanOpenInWindow,
      canOpenInLocalApp,
      readOnly,
      backendConnected: targetBackendConnected,
      inPrioritySection: contextMenuTarget.inPrioritySection,
      canRemoveFromPriority,
      removeFromPriorityDisabledReason: removeReason,
      unreadPending: Boolean(unreadPendingSet?.has(thread.id)),
      deletion,
      deletionCheckPending: Boolean(checkingDeletionSet?.has(thread.id) || sidebarStore.getState().isThreadDeletionChecking(thread.id, storeScope)),
      deletionConflict: Boolean(deletionConflictSet?.has(thread.id)),
    }).map<ContextMenuItem>(desc => {
      if (desc.id === "open-in-local") {
        // S6 BUG ③：恢复「打开方式 >」二级子菜单，结合 openInModel.ts 30s 缓存与按实例过滤。
        const openInSubmenu = buildThreadOpenInSubmenuBinding({
          thread,
          scopeKey: storeScope,
          cache: openInTargetsCacheRef.current as OpenInTargetsCache,
          staticTargets: threadOpenInTargets,
          explorerIconFallback,
          onLoadTargets: onLoadThreadOpenInTargets,
          onOpenTarget: onOpenThreadInTarget,
          onOpenLocalFallback: onOpenThreadInLocalApp,
        });
        return {
          id: desc.id,
          label: desc.label,
          icon: mapActionIcon(desc.icon),
          disabled: desc.disabled,
          separatorBefore: desc.separatorBefore,
          submenuWidth: OPEN_IN_SUBMENU_WIDTH,
          submenuAutoWidth: false,
          ...openInSubmenu,
        };
      }
      return {
        id: desc.id,
        label: desc.label,
        icon: mapActionIcon(desc.icon),
        danger: desc.danger,
        disabled: desc.disabled,
        separatorBefore: desc.separatorBefore,
        submenuMinWidth: desc.submenu ? COMPACT_CONTEXT_MENU_MIN_WIDTH : undefined,
        submenuAutoWidth: desc.submenu ? true : undefined,
        submenu: desc.submenu?.map(sub => ({
          id: sub.id,
          label: sub.label,
          icon: mapActionIcon(sub.icon),
          disabled: sub.disabled,
          onSelect: () => dispatchThreadAction(sub.id, thread),
        })),
        onSelect: desc.submenu ? undefined : () => dispatchThreadAction(desc.id, thread),
      };
    });
  }, [
    anyBackendConnected,
    canOpenInExplorer,
    canOpenInLocalApp,
    canRemoveThreadFromPriority,
    checkingDeletionSet,
    contextMenuTarget,
    deletionConflictSet,
    dispatchProjectAction,
    dispatchThreadAction,
    effectiveCanOpenInWindow,
    explorerIconFallback,
    getThreadDeletion,
    isThreadBackendConnected,
    onAddFolder,
    onLoadThreadOpenInTargets,
    onOpenProjectInExplorer,
    onOpenThreadInLocalApp,
    onOpenThreadInTarget,
    onRefreshProject,
    onRemoveProject,
    onRemoveThreadFromPriority,
    pinnedThreadIdSet,
    platform,
    priorityClearing,
    protectedPriorityIds,
    readOnly,
    sidebarStore,
    storeScope,
    threadOpenInTargets,
    unreadPendingSet,
  ]);

  const showMultiInstanceBadge = enabledInstances.length > 1;
  const hasRawData = liveGroups.length > 0 || livePinnedThreads.length > 0 || (recentThreads?.length ?? 0) > 0;

  const openThreadContextMenu = useCallback((thread: SidebarThreadEntry, inPrioritySection: boolean, point: ContextMenuPoint) => {
    setContextMenuTarget({ kind: "thread", thread, inPrioritySection, point });
    setContextMenuOpen(true);
  }, []);

  const renderProjectRow = useCallback(
    (row: FlattenedSidebarProjectRow) => {
      const project = row.group as SidebarProjectEntry;
      const rowKey = `project:${project.id}`;
      const isProjectMenuOpen = contextMenuOpen && contextMenuTarget?.kind === "project" && contextMenuTarget.project.id === project.id;
      const openMenuAt = (point: ContextMenuPoint) => {
        setContextMenuTarget({ kind: "project", project, point });
        setContextMenuOpen(true);
      };
      return (
        <div
          onPointerDown={event => handleRowPointerDown(event, openMenuAt, rowKey)}
          onContextMenu={(event: ReactMouseEvent<HTMLDivElement>) => {
            event.preventDefault();
            event.stopPropagation();
            openMenuAt({ x: event.clientX, y: event.clientY });
          }}
          onKeyDown={(event: ReactKeyboardEvent<HTMLDivElement>) => {
            if (event.key === "ContextMenu" || (event.shiftKey && event.key === "F10")) {
              event.preventDefault();
              const rect = event.currentTarget.getBoundingClientRect();
              openMenuAt({ x: Math.round(rect.right), y: Math.round(rect.bottom) });
            }
          }}
          className="group/project flex min-w-0 flex-1 items-center justify-between gap-2"
        >
          {/* 对齐旧基线 sidebar/list.js:1757：项目行仅使用展开/折叠文件夹图标 + 项目名称，不加左侧箭头与右侧数字计数。 */}
          <span className="inline-flex min-w-0 flex-1 items-center gap-2">
            {row.collapsed ? <FolderClosedIcon size={16} className="shrink-0 text-muted" /> : <Icon name="folder" size={16} className="shrink-0 text-muted" />}
            <span className="min-w-0 truncate">{row.label}</span>
          </span>

          <button
            type="button"
            data-row-menu-button="true"
            disabled={rowMenuDisabled}
            aria-expanded={isProjectMenuOpen}
            aria-label={`项目「${row.label}」更多操作`}
            onClick={event => {
              event.preventDefault();
              event.stopPropagation();
              if (rowMenuDisabled) return;
              const rect = event.currentTarget.getBoundingClientRect();
              openMenuAt({ x: Math.round(rect.right), y: Math.round(rect.bottom) });
            }}
            className={cn(
              // 按 v0.1.3 基线还原（UIP-0074 / UIP-0123）：项目分组标题行“…”图标继承主前景色 text-fg（深色 rgb(212, 212, 212)），
              // 右外边距还原为 2px（mr-[2px]，桌面 16px 图标 x=293px），移动端常显分支（showRowMenuAlways / max-[760px] / hover:none）同步对齐。
              "elves-focus-ring mr-[2px] inline-flex h-8 w-8 shrink-0 cursor-pointer items-center justify-center rounded-[var(--radius-control,8px)] border-0 bg-transparent p-0 text-fg transition-opacity duration-150 hover:bg-hover focus-visible:opacity-100 disabled:cursor-not-allowed disabled:opacity-45",
              showRowMenuAlways || isProjectMenuOpen
                ? "opacity-100"
                : "opacity-0 group-hover/project:opacity-100 max-[760px]:opacity-100 [@media(hover:none)]:opacity-100",
            )}
          >
            {/* 对齐 6072e9be6 shared-ui.css:352：侧栏项目行「…」操作按钮图标保持 16px。 */}
            <Icon name="moreHorizontal" size={16} />
          </button>
        </div>
      );
    },
    [contextMenuOpen, contextMenuTarget, handleRowPointerDown, rowMenuDisabled, showRowMenuAlways],
  );

  const renderThreadRow = useCallback(
    (row: FlattenedSidebarThreadRow) => {
      const thread = row.thread as SidebarThreadEntry;
      const rowKey = `thread:${row.projectId ?? "pinned"}:${thread.id}`;
      const status = resolveSessionStatus(thread);
      const deletion = getThreadDeletion(thread.id);
      const badges = resolveThreadSecondaryBadges(thread, { deletion });
      const titleText = thread.title?.trim() || thread.id;
      // S6 BUG ②：项目视图中不存在「优先事项」分组，inPrioritySection 恒为 false，禁止误显「移出分组」（仅最近视图优先事项分组显示）。
      const openMenuAt = (point: ContextMenuPoint) => openThreadContextMenu(thread, false, point);

      return (
        <div
          data-deletion-locked={badges.isDeletionLocked ? "true" : undefined}
          onPointerDown={event => handleRowPointerDown(event, openMenuAt, rowKey)}
          onContextMenu={(event: ReactMouseEvent<HTMLDivElement>) => {
            event.preventDefault();
            event.stopPropagation();
            openMenuAt({ x: event.clientX, y: event.clientY });
          }}
          onKeyDown={(event: ReactKeyboardEvent<HTMLDivElement>) => {
            if (event.key === "ContextMenu" || (event.shiftKey && event.key === "F10")) {
              event.preventDefault();
              const rect = event.currentTarget.getBoundingClientRect();
              openMenuAt({ x: Math.round(rect.right), y: Math.round(rect.bottom) });
            }
          }}
          className={cn("group/thread flex min-w-0 flex-1 items-center justify-between gap-2", badges.isDeletionLocked && "opacity-60")}
        >
          {/* 对齐旧基线 sidebar/list.js:1841 与 conversation.css:426：项目/置顶会话行均为单行，品牌图标按文字 1em（13px 且随字号缩放）保留原色。 */}
          <div className="flex min-w-0 flex-1 items-center gap-[3px]">
            {showMultiInstanceBadge && thread.backend ? <InstanceBackendIcon backend={thread.backend} size="1em" className="shrink-0" /> : null}
            <span className="min-w-0 flex-1 truncate">{titleText}</span>
          </div>

          {/* 对齐旧基线 layout.css:220-224,286-325：状态图标与「…」按钮叠放于最右侧 34px（手机 42px）同一槽位；
              PC 悬停/菜单展开/聚焦时隐藏状态图标并原地显现「…」，手机/触屏隐藏会话行「…」按钮（保留占位与长按菜单）。 */}
          <SidebarThreadActionSlot
            titleText={titleText}
            status={status}
            badges={badges}
            disabled={rowMenuDisabled}
            hideMenuOnTouch={showRowMenuAlways}
            menuOpen={contextMenuOpen && contextMenuTarget?.kind === "thread" && contextMenuTarget.thread.id === thread.id}
            onOpenMenu={openMenuAt}
          />
        </div>
      );
    },
    [
      contextMenuOpen,
      contextMenuTarget,
      getThreadDeletion,
      handleRowPointerDown,
      openThreadContextMenu,
      rowMenuDisabled,
      showMultiInstanceBadge,
      showRowMenuAlways,
    ],
  );

  const hasActiveFilter = effectiveViewMode === "recent" ? recentView.hasActiveFilter : preparedTree.hasActiveFilter;

  // 用户要求（2026-12-18 15:30，按 v0.1.3 基线 features/sidebar/list.js:1786 & style.css:994 还原）：
  // 全部无会话与搜索/筛选无匹配均使用极简纯文字 <p class="empty-project">，无 StateBlock 卡片框、无点阵底纹与重复按钮（padding 7px 24px、0.78571rem 次要灰字）。
  const emptyStateNode = (
    <p
      data-role="sidebar-empty-hint"
      className="empty-project m-0 block select-none [-webkit-user-select:none] px-6 py-[7px] text-[0.78571rem] leading-normal text-muted"
    >
      {hasActiveFilter ? "没有匹配的会话或项目" : "暂无最近会话"}
    </p>
  );

  const isLeftPushManaged = Boolean(activeLeftPushController && leftPanelSnapshot);
  const isLeftPushVisible = !isLeftPushManaged || effectiveSidebarOpen || leftPanelSnapshot?.open === true || leftPanelSnapshot?.isTransitioning === true;
  const leftLockedInnerWidth = leftPanelSnapshot?.lockedInnerWidthPx ?? sidebarWidthPx;
  const projectsSectionCollapsed = collapsedSectionSet.has("project:projects");

  // 用户要求会话栏滚动条位于右侧边距内、不占用内容区域：
  // 实测 #sidebar-content 的真实滚动条占位宽度（配合 scrollbar-gutter:stable 与负右边距），写入 --sidebar-scrollbar-width 以精确抵消右侧内边距；
  // 隐藏或桌面折叠态（sidebarPanel.offsetWidth <= 0）保留上次有效值避免误写；Windows/Linux 经典细滚动条落入右侧 12px 边距槽位，macOS/Android 覆盖式滚动条（0px）保留完整 12px 右侧留白。
  const sidebarPanelRef = useRef<HTMLElement | null>(null);
  const sidebarContentRef = useRef<HTMLDivElement | null>(null);
  const lastScrollbarWidthRef = useRef<number>(0);

  useEffect(() => {
    const panel = sidebarPanelRef.current;
    const content = sidebarContentRef.current;
    if (!panel || !content) return;
    const measure = () => {
      if (panel.offsetWidth <= 0) return;
      // 真实纵向滚动容器为内部虚拟列表或最近视图列表（缺省回退 #sidebar-content 自身），实测其真实滚动条占位宽度。
      const scroller = content.querySelector<HTMLElement>('[data-engine="virtual-sidebar"], [data-sidebar-view="recent"]') ?? content;
      const measured = Math.max(0, scroller.offsetWidth - scroller.clientWidth);
      if (measured !== lastScrollbarWidthRef.current || !panel.style.getPropertyValue("--sidebar-scrollbar-width")) {
        lastScrollbarWidthRef.current = measured;
        panel.style.setProperty("--sidebar-scrollbar-width", `${measured}px`);
      }
    };
    measure();
    if (typeof ResizeObserver === "function") {
      const ro = new ResizeObserver(measure);
      ro.observe(content);
      const scroller = content.querySelector<HTMLElement>('[data-engine="virtual-sidebar"], [data-sidebar-view="recent"]');
      if (scroller && scroller !== content) ro.observe(scroller);
      return () => ro.disconnect();
    }
    return undefined;
  }, [sidebarVisible, effectiveViewMode, loading, error]);

  // 按 v0.1.3 基线还原（UIP-0097 / UIP-0102）：右键菜单容器无障碍名称携带目标标题（「<项目名> 的项目菜单」/「<会话标题> 的会话菜单」），桌面与手机长按共用。
  const contextMenuAriaLabel =
    contextMenuTarget?.kind === "project"
      ? `${contextMenuTarget.project.name?.trim() || contextMenuTarget.project.id} 的项目菜单`
      : contextMenuTarget?.kind === "thread"
        ? `${contextMenuTarget.thread.title?.trim() || contextMenuTarget.thread.id} 的会话菜单`
        : "会话操作菜单";

  return (
    <aside
      ref={sidebarPanelRef}
      id="session-sidebar"
      // 按 v0.1.3 基线还原（UIP-0068）：左侧栏容器无障碍名称统一为「会话侧边栏」，桌面与手机抽屉共用。
      aria-label="会话侧边栏"
      data-slot="workspace-sidebar"
      data-workspace-sidebar="true"
      data-sidebar-visible={sidebarVisible ? "true" : "false"}
      data-sidebar-mode={effectiveViewMode}
      data-menu-exit-ms={MENU_EXIT_DURATION_MS}
      data-phase={leftPanelSnapshot?.phase}
      data-anchor-token={leftPanelSnapshot?.anchorToken ?? undefined}
      hidden={isLeftPushManaged ? !isLeftPushVisible : undefined}
      onTransitionEnd={event => {
        if (!activeLeftPushController || !leftPanelSnapshot?.isTransitioning) return;
        if (event.target === event.currentTarget && event.propertyName === "transform") {
          const token = leftPanelSnapshot.anchorToken;
          if (leftActiveTokenRef.current === token) {
            leftActiveTokenRef.current = null;
          }
          setLeftPanelSnapshot(activeLeftPushController.completeTransition("left", token));
        }
      }}
      className={cn(
        // OPT-025：桌面三列网格模式下外层随 --sidebar-layout-width 真实列宽过渡，全程保留在文档流第 1 列；
        // 对齐 6072e9be6 layout.css:163,305：侧栏统一保留右侧 1px 分隔线，外边距由内部锁定宽容器承载；移动端底栏启用时底部内边距归零由底栏独占。
        "sidebar flex h-full min-h-0 w-full flex-col border-r border-line bg-side text-fg select-none [-webkit-user-select:none]",
        isLeftPushManaged && "min-w-0 overflow-hidden",
        isLeftPushManaged && !isLeftPushVisible && "pointer-events-none border-r-0",
        className,
      )}
    >
      <div
        data-role="workspace-sidebar-inner"
        style={isLeftPushManaged ? { width: `${Math.max(0, leftLockedInnerWidth - 1)}px`, minWidth: `${Math.max(0, leftLockedInnerWidth - 1)}px` } : undefined}
        className={cn(
          // 对齐旧基线 layout.css:163,305：统一顶部 16px、左右 12px 内边距；移动端底栏启用时底部内边距归零由底栏独占。
          "flex h-full min-h-0 w-full flex-1 flex-col pt-[calc(16px+var(--safe-area-top,0px))] pr-[12px] pl-[calc(12px+var(--safe-area-left,0px))]",
          showMobileBottomNav ? "pb-0" : "pb-[12px]",
        )}
      >
        <SidebarToolbar
          viewMode={effectiveViewMode}
          searchOpen={searchOpen}
          query={effectiveQuery}
          canCreateNewSession={canCreateNewSession}
          hasInstances={enabledInstances.length > 0}
          instanceMenuOpen={instanceMenuOpen}
          instanceMenuItems={instanceMenuItems}
          instanceSummary={instanceSummary}
          searchControlRef={searchControlRef}
          searchInputRef={searchInputRef}
          searchToggleRef={searchToggleRef}
          viewToggleRef={viewToggleRef}
          instanceFilterTriggerRef={instanceFilterTriggerRef}
          autoCloseMachineRef={autoCloseMachineRef}
          onToggleViewMode={handleToggleViewMode}
          onQueryChange={updateSearchQuery}
          onCloseSearch={() => setSearchOpen(false)}
          onToggleSearch={() => {
            if (searchOpen) {
              updateSearchQuery("");
              setSearchOpen(false);
            } else {
              setSearchOpen(true);
              requestAnimationFrame(() => searchInputRef.current?.focus());
            }
          }}
          onInstanceMenuOpenChange={nextOpen => {
            if (!nextOpen && keepInstanceMenuOpenRef.current) {
              keepInstanceMenuOpenRef.current = false;
              return;
            }
            keepInstanceMenuOpenRef.current = false;
            setInstanceMenuOpen(nextOpen);
          }}
          onNewSession={onNewSession}
        />

        {/* 对齐 6072e9be6 layout.css:169：通过 -mr-[12px] 将滚动容器延伸至侧栏右缘，配合内部 [scrollbar-gutter:stable] 与 --sidebar-scrollbar-width 让滚动条落入右侧 12px 边距槽。 */}
        <div ref={sidebarContentRef} id="sidebar-content" className="sidebar-content -mr-[12px] flex min-h-0 flex-1 flex-col overflow-x-hidden">
          {loading && !hasRawData ? (
            <SidebarSkeletonList />
          ) : error && !hasRawData ? (
            <div className="p-2.5">
              <StateBlock
                kind="error"
                density="compact"
                title="无法加载会话列表"
                description={error}
                actions={
                  onRetryLoad ? (
                    <Button variant="secondary" size="sm" compact onClick={onRetryLoad}>
                      重试
                    </Button>
                  ) : hasActiveFilter ? (
                    <Button variant="secondary" size="sm" compact onClick={handleClearFilters}>
                      清除筛选
                    </Button>
                  ) : undefined
                }
              />
            </div>
          ) : (
            <RevalidatingContainer revalidating={revalidating} className="flex min-h-0 flex-1 flex-col" bodyClassName="flex min-h-0 flex-1 flex-col">
              {effectiveViewMode === "recent" ? (
                <SidebarRecentView
                  view={recentView}
                  selectedThreadId={selectedThreadId}
                  collapsedSectionIds={collapsedSectionSet}
                  searchActive={effectiveQuery.trim().length > 0}
                  showPinned={effectiveShowPinned}
                  showMultiInstanceBadge={showMultiInstanceBadge}
                  readOnly={readOnly}
                  rowMenuDisabled={rowMenuDisabled}
                  showRowMenuAlways={showRowMenuAlways}
                  activeMenuThreadId={contextMenuOpen && contextMenuTarget?.kind === "thread" ? contextMenuTarget.thread.id : null}
                  priorityClearing={priorityClearing}
                  priorityOptionsMenuOpen={priorityOptionsMenuOpen}
                  priorityMenuItems={priorityMenuItems}
                  loadingMore={effectiveLoadingMore}
                  emptyState={emptyStateNode}
                  getThreadDeletion={getThreadDeletion}
                  onToggleSection={sectionKey => sidebarStore.getState().toggleSectionCollapsed(sectionKey)}
                  onClearPriorityRead={ids => onClearPriorityRead?.(ids)}
                  onPriorityOptionsMenuOpenChange={nextOpen => {
                    if (!nextOpen && keepPriorityMenuOpenRef.current) {
                      keepPriorityMenuOpenRef.current = false;
                      return;
                    }
                    keepPriorityMenuOpenRef.current = false;
                    setPriorityOptionsMenuOpen(nextOpen);
                  }}
                  onPriorityAreaHoverChange={(hovering, pointerType) => sidebarStore.getState().setPriorityHovering(hovering, pointerType)}
                  onSidebarPressChange={pressing => sidebarStore.getState().setSidebarPressing(pressing)}
                  onSelectThread={thread => onSelectThread?.(thread)}
                  onOpenThreadContextMenu={openThreadContextMenu}
                  onRowPointerDown={handleRowPointerDown}
                  consumeSwallowedLongPressClick={consumeSwallowedClick}
                  onShowMoreLocalRecent={() => sidebarStore.getState().expandRecentLimit(RECENT_LIMIT_STEP)}
                  onLoadMoreServer={onLoadMore}
                />
              ) : (
                <>
                  <VirtualizedSidebarList
                    groups={preparedTree.groups}
                    pinnedThreads={preparedTree.pinnedThreads}
                    collapsedProjectIds={effectiveCollapsed}
                    pinnedSectionCollapsed={effectivePinnedCollapsed}
                    projectsSectionCollapsed={effectiveQuery.trim().length > 0 ? false : projectsSectionCollapsed}
                    projectThreadLimit={effectiveQuery.trim().length > 0 ? null : effectiveProjectThreadLimit}
                    expandedProjectLimits={effectiveExpandedProjectLimits}
                    onExpandProjectLimit={handleExpandProject}
                    emptyProjectHint={effectiveQuery.trim().length > 0 ? null : resolveEmptyProjectHint}
                    selectedThreadId={selectedThreadId}
                    activeProjectId={activeProjectId}
                    filter={{ keepEmptyProjects: true }}
                    onSelectThread={(thread, row) => {
                      const entry = thread as SidebarThreadEntry;
                      const rowKey = `thread:${row.projectId ?? "pinned"}:${entry.id}`;
                      if (consumeSwallowedClick(rowKey)) return;
                      const deletion = getThreadDeletion(entry.id);
                      if (deletion && deletion.state !== "deleted") return;
                      onSelectThread?.(entry);
                    }}
                    onToggleProject={(projectId, nextCollapsed) => {
                      if (consumeSwallowedClick(`project:${projectId}`)) return;
                      handleToggleProject(projectId, nextCollapsed);
                    }}
                    onTogglePinnedSection={handleTogglePinnedSection}
                    onToggleProjectsSection={() => sidebarStore.getState().toggleSectionCollapsed("project:projects")}
                    renderProjectRow={renderProjectRow}
                    renderThreadRow={renderThreadRow}
                    emptyState={emptyStateNode}
                    className="[scrollbar-gutter:stable] pr-[max(0px,calc(12px-var(--sidebar-scrollbar-width,0px)))]"
                  />
                  {Boolean(effectiveNextCursor || effectiveHasMore) && onLoadMore ? (
                    <div className="flex shrink-0 justify-center border-t border-line/60 py-1.5">
                      <Button
                        variant="ghost"
                        size="sm"
                        compact
                        loading={effectiveLoadingMore}
                        disabled={effectiveLoadingMore}
                        data-sidebar-load-more="true"
                        onClick={onLoadMore}
                        className="border-0 text-[length:var(--control-font-size-sm,12px)] text-muted hover:bg-hover hover:text-fg"
                      >
                        加载更多会话
                      </Button>
                    </div>
                  ) : null}
                </>
              )}
            </RevalidatingContainer>
          )}
        </div>

        {showMobileBottomNav && onOpenSettings ? (
          <MobileBottomNav platform={platform} activeRoute={activeRoute} onOpenSettings={onOpenSettings} onLogout={onLogout} loggingOut={loggingOut} />
        ) : null}

        {/* 对齐 6072e9be6 features/sidebar/list.js:1666,1797：会话右键菜单固定 224px 宽，项目右键菜单采用 112px 紧凑自适应宽。 */}
        <ContextMenu
          open={contextMenuOpen}
          anchorPoint={contextMenuTarget?.point ?? null}
          items={contextMenuItems}
          width={contextMenuTarget?.kind === "thread" ? 224 : undefined}
          minWidth={contextMenuTarget?.kind === "project" ? COMPACT_CONTEXT_MENU_MIN_WIDTH : undefined}
          onOpenChange={nextOpen => {
            setContextMenuOpen(nextOpen);
            if (!nextOpen) setContextMenuTarget(null);
          }}
          isDesktopClient={platform === "desktop"}
          isAndroidContainer={platform === "android"}
          ariaLabel={contextMenuAriaLabel}
        />

        {onSubmitRenameThread ? (
          <SidebarRenameDialog
            open={Boolean(renameTarget)}
            thread={renameTarget}
            readOnly={readOnly}
            deletionLocked={renameTarget ? Boolean(getThreadDeletion(renameTarget.id) && getThreadDeletion(renameTarget.id)?.state !== "deleted") : false}
            canAutoName={canAutoNameThread}
            onOpenChange={nextOpen => {
              if (!nextOpen) setRenameTarget(null);
            }}
            onSubmitRename={onSubmitRenameThread}
            onAutoName={onAutoNameThread}
          />
        ) : null}
      </div>
    </aside>
  );
}
