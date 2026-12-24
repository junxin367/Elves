import {
  Badge,
  Button,
  COMPACT_CONTEXT_MENU_MIN_WIDTH,
  ContextMenu,
  type ContextMenuItem,
  type ContextMenuPoint,
  Icon,
  type IconName,
  MENU_EXIT_DURATION_MS,
  MOTION_ENTER_FALLBACK_MS,
  MOTION_EXIT_FALLBACK_MS,
  PRODUCT_LOGO_SRC,
  PopoverMenu,
  type PopoverMenuItem,
  RevalidatingContainer,
  SearchInput,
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
  type ReactNode,
  type Ref,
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
import { type PressFreezeGate, createPressFreezeGate } from "../../engines/virtual/sidebarTree";
import { type WorkspaceInstanceSummary, useSessionStore } from "../../stores/sessionStore";
import { validRelatedThreadId } from "../../protocol/session/capabilities";
import { isLocalPriorityThreadClearable } from "../../protocol/sidebar/list-state";
import { MAIN_RECEIPT_OWNER_KEY, type ReceiptStoreHook, buildReceiptTargetKey, sideReceiptOwnerKey, useReceiptStore } from "../../stores/receiptStore";
import { useThreadLiveStore } from "../../stores/threadLiveStore";
import {
  DEFAULT_RECENT_LIMIT,
  RECENT_LIMIT_STEP,
  type SidebarDateGroupStrategy,
  type SidebarStoreHook,
  installSidebarPriorityStorageSync,
  isRecentPriorityPendingState,
  prepareRecentSidebarView,
  projectRecentPriorityReadOnly,
  useSidebarStore,
} from "../../stores/sidebarStore";
import {
  ELVES_FLUSH_DEFERRED_SIDEBAR_EVENT,
  type DeferredSidebarRootElement,
  createSidebarHiddenRenderController,
  isWorkspaceDocumentHidden,
} from "../runtime/eventsBridge";
import { INSTANCE_FILTER_MENU_ITEM_SELECTOR, resolveInstanceFilterTriggerKeyAction, resolveSidebarSearchKeyAction } from "../runtime/sidebarController";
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
import { type RowMenuOpenOptions, SidebarThreadActionSlot, handleRowMenuButtonKeyDown } from "./SidebarRowBadges";
import { type SidebarMenuRowAnchorSnapshot, captureSidebarMenuRowAnchor, useSidebarContextMenuAnchorSync } from "./sidebarContextMenuAnchor";
import { renderOpenInTargetIcon } from "./WorkspaceHeaderControls";
import {
  OPEN_IN_SUBMENU_CACHE_TTL_MS,
  OPEN_IN_SUBMENU_WIDTH,
  buildOpenInContextKey,
  createOpenInTargetsCache,
  filterOpenInTargetsForInstance,
  isWslExecutionInstance,
  type OpenInTargetItem,
  type OpenInTargetsCache,
} from "./openInModel";
import {
  buildPriorityHeaderMenuItems,
  buildProjectContextMenuItems,
  buildThreadContextMenuItems,
  buildThreadRowTitleTooltip,
  copySessionId,
  createSidebarSearchAutoCloseMachine,
  filterAndFlattenSidebar,
  getInstanceFilterSummary,
  installPriorityHoverResetListeners,
  installSidebarPressGuard,
  type InstanceFilterSummary,
  type InstanceFilterValue,
  type MainNavRouteId,
  mergeSelectedThreadRequests,
  normalizeInstanceFilter,
  type PrioritySortMode,
  type ProjectContextActionId,
  resolveInstanceDisplayName,
  resolvePriorityControlsState,
  resolvePriorityRemoveState,
  resolveSessionStatus,
  resolveSidebarThreadUnreadState,
  resolveThreadBackend,
  resolveThreadSecondaryBadges,
  type SearchPointerArea,
  type ShellPlatform,
  shouldTriggerPrioritySortSwitch,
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
  /** 新建会话发送已受理刚插入侧栏时的会话 ID（驱动最近与项目视图会话行纯原地 240ms 透明度淡入，零位移） */
  readonly enteringThreadId?: string | null;
  /** 按 6072e9be6 恢复（LP-0049）：当前聚焦的主会话 ID（手机/整页进入侧边或子智能体时为所属主会话 ID；新建或离开会话页为 null） */
  readonly focusedThreadId?: string | null;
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
  /** 置顶分区是否折叠（受控；未传时接入 sidebarStore 的 project:pinned） */
  readonly pinnedSectionCollapsed?: boolean;
  /** 按 6072e9be6 恢复（LP-0005）：项目视图底部「最近」分区是否折叠（受控；未传时接入 sidebarStore 的 project:recent） */
  readonly recentSectionCollapsed?: boolean;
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
  /** 按 6072e9be6 恢复（LP-0005）：项目视图底部无项目「最近」分区排序模式（未传时接入 sidebarStore.chatsSort） */
  readonly chatsSort?: SidebarSortOrder;
  /** 优先事项排序模式（default=加入顺序 | status=状态优先；未传时接入 sidebarStore） */
  readonly prioritySort?: PrioritySortMode;
  /** 可选受控作用域/共享设置就绪态与错误（未传时接入 sidebarStore） */
  readonly scope?: string;
  readonly sharedPreferencesReady?: boolean;
  readonly sharedPreferencesError?: string | null;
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
  /** 可选外部注入的 ReceiptStore 实例（默认使用全局 useReceiptStore，用于当前选中行审批/问答实时聚合） */
  readonly receiptStore?: ReceiptStoreHook;
  /** 首次无缓存加载态（按 6072e9be6 基线保持侧栏空白，不展示骨架屏） */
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
  readonly onToggleRecentSection?: (nextCollapsed: boolean) => void;
  readonly onDemotionRefreshSidebar?: (demotedIds: readonly string[]) => void;
  readonly onInstanceFilterChange?: (nextFilter: InstanceFilterValue) => void;
  readonly onSearchQueryChange?: (nextQuery: string) => void;
  readonly onNewSession?: () => void;
  readonly onAddProject?: () => void;
  readonly onAddFolder?: (project?: SidebarProjectEntry) => void;
  readonly onRefreshProject?: (project: SidebarProjectEntry) => void;
  readonly onRetryLoad?: () => void;
  readonly onOpenSettings?: () => void;
  /** 移动端底栏设置按钮引用：用于从设置页返回后回焦设置入口（LP-0203 按 6072e9be6 恢复） */
  readonly mobileSettingsButtonRef?: Ref<HTMLButtonElement>;
  readonly onLogout?: () => void;

  /* ---- 右键菜单与重命名动作回调 ---- */
  readonly onNewSessionInProject?: (project: SidebarProjectEntry) => void;
  readonly onTogglePinProject?: (project: SidebarProjectEntry) => void;
  readonly onRemoveProject?: (project: SidebarProjectEntry) => void;
  readonly onOpenProjectInExplorer?: (project: SidebarProjectEntry) => void;
  readonly onOpenProjectInLocalApp?: (project: SidebarProjectEntry) => void;
  readonly onCopyProjectPath?: (project: SidebarProjectEntry) => void;
  readonly onRenameThread?: (thread: SidebarThreadEntry) => void;
  readonly onSubmitRenameThread?: (thread: SidebarThreadEntry, nextTitle: string) => void | boolean | Promise<void | boolean>;
  readonly onAutoNameThread?: (thread: SidebarThreadEntry, mode: ThreadAutoNamingMode) => void | boolean | Promise<void | boolean>;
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
  | {
      readonly kind: "project";
      readonly project: SidebarProjectEntry;
      readonly point: ContextMenuPoint;
      readonly restoreFocusOnClose?: boolean;
      readonly restoreFocusTarget?: HTMLElement | null;
    }
  | {
      readonly kind: "thread";
      readonly thread: SidebarThreadEntry;
      readonly inPrioritySection: boolean;
      readonly point: ContextMenuPoint;
      readonly restoreFocusOnClose?: boolean;
      readonly restoreFocusTarget?: HTMLElement | null;
    };

export interface LiveThreadDeletionConflictSnapshot {
  readonly sidebarBusy: boolean;
  readonly selectedThreadId?: string | null;
  readonly threadLiveById: Readonly<
    Record<
      string,
      | {
          readonly status?: string | { readonly type?: string | null } | null;
          readonly turns?: readonly { readonly status?: string | { readonly type?: string | null } | null }[] | null;
          readonly compaction?: { readonly state?: string | null; readonly active?: boolean | null } | null;
        }
      | undefined
    >
  >;
  readonly receiptOwners: Readonly<
    Record<
      string,
      | {
          readonly activities?: { readonly busy?: boolean | null; readonly stopping?: boolean | null } | null;
          readonly activityTargetKey?: string | null;
          readonly approvals?: readonly { readonly threadId?: string | null; readonly status?: string | null }[];
          readonly questions?: readonly { readonly threadId?: string | null; readonly status?: string | null }[];
        }
      | undefined
    >
  >;
  readonly receiptPendings?: Readonly<Record<string, { readonly threadId?: string | null } | undefined>>;
  readonly receiptTargetActivities?: Readonly<Record<string, readonly { readonly kind?: string | null }[] | undefined>>;
}

// 按 6072e9be6 恢复（LP-0735 / LP-0838）：旧位置 assets/harness/features/sidebar/list.js:194 & thread-deletion.js:167-183；
// 当调用方未显式传入 deletionConflictIds 时，按目标会话实时执行（active/running/inProgress 及运行中轮次）/停止/待确认回执/压缩/审批/侧栏忙判定删除冲突，绝不误伤其他空闲会话。
export function hasLiveThreadDeletionConflict(threadId: string, snapshot: LiveThreadDeletionConflictSnapshot): boolean {
  const id = typeof threadId === "string" ? threadId.trim() : "";
  if (!id) return false;
  if (snapshot.sidebarBusy) return true;
  const liveSlice = snapshot.threadLiveById[id];
  const mainOwner = snapshot.receiptOwners[MAIN_RECEIPT_OWNER_KEY];
  const sideOwner = snapshot.receiptOwners[sideReceiptOwnerKey(id)];
  const selectedIsTarget = snapshot.selectedThreadId === id;
  const liveStatusType = typeof liveSlice?.status === "string" ? liveSlice.status : liveSlice?.status?.type;
  const liveStatusActive =
    liveStatusType === "inProgress" ||
    liveStatusType === "active" ||
    liveStatusType === "running" ||
    Boolean(
      liveSlice?.turns?.some(turn => {
        const ts = typeof turn?.status === "string" ? turn.status : turn?.status?.type;
        return ts === "inProgress";
      }),
    );
  // UI-026：按目标键隔离主面板在途活动令牌与 activityTargetKey，避免其他会话写活动或遗留忙态误禁当前空闲会话删除。
  const threadTargetKey = buildReceiptTargetKey({ threadId: id });
  const targetTokens = snapshot.receiptTargetActivities?.[`${MAIN_RECEIPT_OWNER_KEY}::${threadTargetKey}`];
  const hasAnyMainTokens =
    snapshot.receiptTargetActivities != null &&
    Object.entries(snapshot.receiptTargetActivities).some(([key, list]) => key.startsWith(`${MAIN_RECEIPT_OWNER_KEY}::`) && (list?.length ?? 0) > 0);
  const mainTargetBusyOrStopping =
    targetTokens && targetTokens.length > 0
      ? true
      : !hasAnyMainTokens &&
        selectedIsTarget &&
        (!mainOwner?.activityTargetKey || mainOwner.activityTargetKey === threadTargetKey) &&
        (mainOwner?.activities?.busy === true || mainOwner?.activities?.stopping === true);
  if ((selectedIsTarget && liveStatusActive) || mainTargetBusyOrStopping || sideOwner?.activities?.busy === true || sideOwner?.activities?.stopping === true) {
    return true;
  }
  if ((liveSlice?.compaction?.state && liveSlice.compaction.state !== "idle") || liveSlice?.compaction?.active === true) {
    return true;
  }
  for (const owner of Object.values(snapshot.receiptOwners)) {
    if (!owner) continue;
    if (owner.approvals?.some(item => item.threadId === id && (item.status === "submitting" || item.status === "confirming"))) return true;
    if (owner.questions?.some(item => item.threadId === id && (item.status === "submitting" || item.status === "confirming"))) return true;
  }
  if (snapshot.receiptPendings) {
    for (const entry of Object.values(snapshot.receiptPendings)) {
      if (entry?.threadId === id) return true;
    }
  }
  return false;
}

// 按 6072e9be6 恢复（LP-0743）：删除记录以 deviceId 为键落盘，而 sidebarStore.scope 为 JSON 数组 '["<deviceId>", <time>]'；
// 统一解析真实 deviceId，避免右键菜单查不到 unknown 删除记录而漏显「核对删除结果」。
export function resolveDeletionDeviceId(sessionDeviceId: string | null | undefined, scope: string | null | undefined): string {
  const direct = typeof sessionDeviceId === "string" ? sessionDeviceId.trim() : "";
  if (direct) return direct;
  const rawScope = typeof scope === "string" ? scope.trim() : "";
  if (!rawScope) return "";
  if (rawScope.startsWith("[")) {
    try {
      const parsed = JSON.parse(rawScope);
      if (Array.isArray(parsed) && typeof parsed[0] === "string" && parsed[0].trim()) return parsed[0].trim();
    } catch {}
  }
  return rawScope;
}

const STANDARD_ACTION_ICONS: Readonly<Record<string, IconName>> = {
  plus: "plus",
  pin: "pin",
  refresh: "refresh",
  folder: "folder",
  window: "window",
  edit: "edit",
  check: "check",
  externalLink: "externalLink",
  copy: "copy",
  trash: "trash",
  close: "close",
};

const CUSTOM_ACTION_ICONS: Readonly<Record<string, () => ReactNode>> = {
  folderClosed: () => <FolderClosedIcon size={14} />,
  markRead: () => <MarkReadIcon size={14} />,
  markUnread: () => <MarkUnreadIcon size={14} />,
  removeFromGroup: () => <RemoveFromGroupIcon size={14} />,
  sortOrder: () => <SortOrderIcon size={14} />,
  sortStatus: () => <SortStatusIcon size={14} />,
};

function resolveProjectThreadRowMeta(thread: SidebarThreadEntry, deletion: Parameters<typeof buildThreadRowTitleTooltip>[2]) {
  const status = resolveSessionStatus(thread);
  return {
    status,
    threadBackend: resolveThreadBackend(thread),
    titleText: thread.title?.trim() || thread.id,
    titleTooltip: buildThreadRowTitleTooltip(thread, status, deletion),
    badges: resolveThreadSecondaryBadges(thread, { deletion }),
  };
}

function mapActionIcon(icon: string | undefined) {
  if (!icon) return undefined;
  const standardIcon = Object.hasOwn(STANDARD_ACTION_ICONS, icon) ? STANDARD_ACTION_ICONS[icon] : undefined;
  if (standardIcon) {
    return <Icon name={standardIcon} size={14} />;
  }
  const customIcon = Object.hasOwn(CUSTOM_ACTION_ICONS, icon) ? CUSTOM_ACTION_ICONS[icon] : undefined;
  return customIcon ? customIcon() : undefined;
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
    const threadIsWsl = isWslExecutionInstance(thread.instanceId, thread.wslDistribution);
    return filtered.map(target => ({
      id: `open-in-target-${target.target}`,
      label: target.label,
      icon: renderOpenInTargetIcon(target, "size-[1em]", explorerIconFallback, threadIsWsl),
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

export interface SidebarRowPointerDownEventLike {
  readonly button: number;
  readonly isPrimary: boolean;
  readonly pointerType: string;
  readonly pointerId: number;
  readonly clientX: number;
  readonly clientY: number;
  readonly target: EventTarget | null;
}

export interface SidebarRowContextMenuEventLike {
  readonly clientX: number;
  readonly clientY: number;
  readonly button?: number;
  readonly pointerType?: string;
  readonly pointerId?: number;
}

export interface SidebarRowMenuGestureControllerOptions {
  readonly targetWindow?: Pick<Window, "addEventListener"> | null;
  readonly setTimer?: (callback: () => void, ms: number) => unknown;
  readonly clearTimer?: (handle: unknown) => void;
  readonly now?: () => number;
}

/**
 * 侧栏行右键预热、移动端 550ms 长按及 Android pointercancel -> contextmenu 衔接控制器（LP-0731 按 6072e9be6 恢复：旧位置 assets/harness/features/sidebar/actions.js:165-286）：
 * - 鼠标右键按下（button===2）与触屏/笔按下均提前预热「打开方式」等异步子菜单；
 * - 移动超 10px、多指触控或滚动时取消本地定时器并标记 cancelled，防止后续 contextmenu 误弹；
 * - pointercancel / pointerup 取消本地定时器并设 ended=true，但保留 press 记录供浏览器后续 contextmenu 接管打开；
 * - 用户反馈（UI-003）：指针右键或触屏长按按坐标展开菜单时传 restoreFocusOnClose: false，防「…」滞留焦点框；键盘触发保留回焦。（LP-0731 按 6072e9be6 恢复）
 */
export function createSidebarRowMenuGestureController(options: SidebarRowMenuGestureControllerOptions = {}) {
  const targetWindow = options.targetWindow !== undefined ? options.targetWindow : typeof window !== "undefined" ? window : null;
  const setTimer = options.setTimer ?? ((cb: () => void, ms: number) => setTimeout(cb, ms));
  const clearTimer = options.clearTimer ?? ((handle: unknown) => clearTimeout(handle as ReturnType<typeof setTimeout>));
  const now = options.now ?? (() => Date.now());

  interface ActivePress {
    readonly rowKey: string;
    readonly pointerId: number;
    opened: boolean;
    cancelled: boolean;
    ended: boolean;
    timer: unknown;
    readonly open: (point: ContextMenuPoint, openFn: (point: ContextMenuPoint, opts?: RowMenuOpenOptions) => void) => boolean;
    readonly dispose: () => void;
  }

  let activePress: ActivePress | null = null;
  let swallowedClick: { readonly rowKey: string; readonly until: number } | null = null;

  const dispose = () => {
    activePress?.dispose();
    activePress = null;
  };

  const onPointerDown = (
    event: SidebarRowPointerDownEventLike,
    params: {
      readonly rowKey: string;
      readonly disabled?: boolean;
      readonly onOpen: (point: ContextMenuPoint, opts?: RowMenuOpenOptions) => void;
      readonly onPrefetch?: () => void;
    },
  ) => {
    if (params.disabled) return;
    // 鼠标右键按下（button===2）时提前预热「打开方式」等异步子菜单。（LP-0731 按 6072e9be6 恢复）
    if (event.button === 2) {
      params.onPrefetch?.();
      return;
    }
    if (!event.isPrimary || event.button !== 0) return;
    if (event.pointerType !== "touch" && event.pointerType !== "pen") return;
    const targetEl = typeof Element !== "undefined" && event.target instanceof Element ? event.target : null;
    if (targetEl?.closest('[data-row-menu-button="true"]')) return;
    if (activePress && !activePress.ended && activePress.pointerId !== event.pointerId) return;

    activePress?.dispose();
    params.onPrefetch?.();

    const startX = event.clientX;
    const startY = event.clientY;
    const pointerId = event.pointerId;
    const controller = new AbortController();

    const press: ActivePress = {
      rowKey: params.rowKey,
      pointerId,
      opened: false,
      cancelled: false,
      ended: false,
      timer: null,
      open(point, openFn) {
        if (press.timer !== null) {
          clearTimer(press.timer);
          press.timer = null;
        }
        if (press.opened || press.cancelled) return false;
        press.opened = true;
        swallowedClick = { rowKey: press.rowKey, until: now() + 800 };
        openFn(point, { restoreFocusOnClose: false });
        return true;
      },
      dispose() {
        if (press.timer !== null) {
          clearTimer(press.timer);
          press.timer = null;
        }
        controller.abort();
        if (activePress === press) {
          activePress = null;
        }
      },
    };

    const invalidate = () => {
      press.cancelled = true;
      if (press.timer !== null) {
        clearTimer(press.timer);
        press.timer = null;
      }
    };

    activePress = press;

    if (targetWindow) {
      const onPointerMove = (moveEvent: Event) => {
        const pe = moveEvent as PointerEvent;
        if (pe.pointerId === pointerId && Math.hypot(pe.clientX - startX, pe.clientY - startY) > LONG_PRESS_MOVE_TOLERANCE_PX) {
          invalidate();
        }
      };
      const onPointerDownOther = (otherEvent: Event) => {
        const pe = otherEvent as PointerEvent;
        if (!press.ended && pe.pointerId !== pointerId && (pe.pointerType === "touch" || pe.pointerType === "pen")) {
          invalidate();
        } else {
          press.dispose();
        }
      };
      const onPointerFinish = (finishEvent: Event) => {
        const pe = finishEvent as PointerEvent;
        if (pe.pointerId !== pointerId) return;
        if (press.timer !== null) {
          clearTimer(press.timer);
          press.timer = null;
        }
        press.ended = true;
        // 浏览器可能先用 pointercancel 接管长按，再派发 contextmenu。
        // 取消本地定时器，保留 press 记录由后续 contextmenu 决定是否打开；滑动和多指保持取消。（LP-0731 按 6072e9be6 恢复）
        if (press.opened) {
          pe.preventDefault?.();
          pe.stopPropagation?.();
        }
      };
      const onScroll = () => {
        if (!press.opened) invalidate();
      };

      targetWindow.addEventListener("pointermove", onPointerMove, { capture: true, signal: controller.signal });
      targetWindow.addEventListener("pointerdown", onPointerDownOther, { capture: true, signal: controller.signal });
      targetWindow.addEventListener("pointerup", onPointerFinish, { capture: true, signal: controller.signal });
      targetWindow.addEventListener("pointercancel", onPointerFinish, { capture: true, signal: controller.signal });
      targetWindow.addEventListener("scroll", onScroll, { capture: true, signal: controller.signal });
      targetWindow.addEventListener("keydown", press.dispose, { capture: true, signal: controller.signal });
      targetWindow.addEventListener("blur", press.dispose, { signal: controller.signal });
    }

    press.timer = setTimer(() => {
      press.open({ x: startX, y: startY }, params.onOpen);
    }, LONG_PRESS_DURATION_MS);
  };

  const onContextMenu = (
    event: SidebarRowContextMenuEventLike,
    params: {
      readonly rowKey: string;
      readonly fallbackPoint?: ContextMenuPoint;
      readonly triggerEl?: HTMLElement | null;
      readonly onOpen: (point: ContextMenuPoint, opts?: RowMenuOpenOptions) => void;
    },
  ): boolean => {
    const hasPoint =
      Number.isFinite(event.clientX) && Number.isFinite(event.clientY) && event.clientX >= 0 && event.clientY >= 0 && (event.clientX > 0 || event.clientY > 0);
    const touchOrPen = (event.pointerType === "touch" || event.pointerType === "pen") && hasPoint;
    const keyboardTrigger = !touchOrPen && (event.button === -1 || event.pointerType === "" || event.pointerId === -1 || !hasPoint);
    const point = keyboardTrigger ? (params.fallbackPoint ?? { x: event.clientX, y: event.clientY }) : { x: event.clientX, y: event.clientY };

    if (activePress && activePress.rowKey === params.rowKey) {
      return activePress.open(point, params.onOpen);
    }
    params.onOpen(point, keyboardTrigger ? { restoreFocusOnClose: true, restoreFocusTarget: params.triggerEl ?? null } : { restoreFocusOnClose: false });
    return true;
  };

  const consumeRecentContextMenu = (
    rowKey: string,
    point: ContextMenuPoint,
    openFn: (point: ContextMenuPoint, opts?: RowMenuOpenOptions) => void,
  ): boolean | null => {
    if (!activePress || activePress.rowKey !== rowKey) return null;
    return activePress.open(point, openFn);
  };

  const consumeSwallowedClick = (rowKey: string): boolean => {
    const entry = swallowedClick;
    if (!entry) return false;
    const current = now();
    if (entry.rowKey === rowKey && current <= entry.until) {
      swallowedClick = null;
      return true;
    }
    if (current > entry.until) {
      swallowedClick = null;
    }
    return false;
  };

  return {
    onPointerDown,
    onContextMenu,
    consumeRecentContextMenu,
    consumeSwallowedClick,
    dispose,
  };
}

function useSidebarLongPress() {
  const controllerRef = useRef<ReturnType<typeof createSidebarRowMenuGestureController> | null>(null);
  if (!controllerRef.current) {
    controllerRef.current = createSidebarRowMenuGestureController();
  }

  useEffect(() => {
    return () => {
      controllerRef.current?.dispose();
    };
  }, []);

  const handleRowPointerDown = useCallback(
    (
      event: ReactPointerEvent<HTMLElement>,
      openMenu: (point: ContextMenuPoint, opts?: RowMenuOpenOptions) => void,
      rowKey: string,
      onPrefetch?: () => void,
    ) => {
      controllerRef.current?.onPointerDown(event, { rowKey, onOpen: openMenu, onPrefetch });
    },
    [],
  );

  const handleRowContextMenu = useCallback(
    (event: ReactMouseEvent<HTMLElement>, openMenu: (point: ContextMenuPoint, opts?: RowMenuOpenOptions) => void, rowKey: string) => {
      const rect = event.currentTarget.getBoundingClientRect();
      controllerRef.current?.onContextMenu(
        {
          clientX: event.clientX,
          clientY: event.clientY,
          button: event.button,
          pointerType: (event.nativeEvent as PointerEvent | undefined)?.pointerType,
          pointerId: (event.nativeEvent as PointerEvent | undefined)?.pointerId,
        },
        {
          rowKey,
          fallbackPoint: { x: Math.round(rect.right), y: Math.round(rect.bottom) },
          triggerEl: event.currentTarget,
          onOpen: openMenu,
        },
      );
    },
    [],
  );

  const consumeRecentContextMenu = useCallback(
    (rowKey: string, point: ContextMenuPoint, openMenu: (point: ContextMenuPoint, opts?: RowMenuOpenOptions) => void): boolean | null =>
      controllerRef.current ? controllerRef.current.consumeRecentContextMenu(rowKey, point, openMenu) : null,
    [],
  );

  const consumeSwallowedClick = useCallback((rowKey: string): boolean => {
    return controllerRef.current ? controllerRef.current.consumeSwallowedClick(rowKey) : false;
  }, []);

  const disposeGesture = useCallback(() => {
    controllerRef.current?.dispose();
  }, []);

  return { handleRowPointerDown, handleRowContextMenu, consumeRecentContextMenu, consumeSwallowedClick, disposeGesture };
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
  // 按 6072e9be6 恢复（LP-0728）：旧位置 assets/harness/features/shell.js:555-560，实例筛选按钮按 ArrowDown/ArrowUp 打开后聚焦首项或末项。
  const pendingInstanceFocusEdgeRef = useRef<"first" | "last" | null>(null);
  useEffect(() => {
    if (!instanceMenuOpen || pendingInstanceFocusEdgeRef.current === null || typeof document === "undefined") return undefined;
    const edge = pendingInstanceFocusEdgeRef.current;
    pendingInstanceFocusEdgeRef.current = null;
    let frame2 = 0;
    const applyFocus = () => {
      const items = document.querySelectorAll<HTMLElement>(INSTANCE_FILTER_MENU_ITEM_SELECTOR);
      if (items.length === 0) return;
      const target = edge === "last" ? items[items.length - 1] : items[0];
      if (target) {
        target.focus();
        target.scrollIntoView({ block: "nearest" });
      }
    };
    const frame1 = requestAnimationFrame(() => {
      applyFocus();
      frame2 = requestAnimationFrame(applyFocus);
    });
    return () => {
      cancelAnimationFrame(frame1);
      if (frame2) cancelAnimationFrame(frame2);
    };
  }, [instanceMenuOpen]);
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

  // 仅 macOS Overlay 标题栏桌面端开启拖拽属性，Windows/Web/Android 禁止通过侧栏顶栏拖动窗口。
  const macDragRegion = typeof document !== "undefined" && document.documentElement.dataset.platform === "macos" ? "" : undefined;

  return (
    /* 对齐旧基线 layout.css:170-203 与 shell.js:157-160（2026-12-18 13:04 用户明确要求左侧会话列表触发按钮按原基线对齐主会话顶栏最左 #open-sidebar）：
       由父级 workspace-sidebar-inner 提供 16px 12px 外边距；顶栏 .sidebar-header 内边距 0 8px 16px（高 48px）、品牌 7px 间距 24px 行高、
       右侧 3 个按钮固定 28×32px 零间距，下方紧接 36px 恒高新建会话/搜索槽。 */
    <div className="flex shrink-0 flex-col" data-slot="sidebar-header-block">
      <div data-tauri-drag-region={macDragRegion} className="sidebar-header flex items-center justify-between gap-2 px-2 pb-4">
        <div data-tauri-drag-region={macDragRegion} className="sidebar-brand flex min-w-0 items-center gap-[7px]" data-slot="sidebar-brand">
          <img
            data-tauri-drag-region={macDragRegion}
            src={PRODUCT_LOGO_SRC}
            alt="Elves"
            width={24}
            height={24}
            className="block size-6 shrink-0 object-contain"
          />
          <span data-tauri-drag-region={macDragRegion} className="truncate text-[1.14286rem] font-semibold leading-[24px] text-fg">
            Elves
          </span>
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
                  variant="plain"
                  size="sm"
                  iconOnly
                  aria-label={instanceSummary.ariaLabel}
                  title={instanceSummary.label}
                  data-sidebar-instance-filter="true"
                  data-backend={instanceSummary.iconBackend}
                  onKeyDown={event => {
                    const edge = resolveInstanceFilterTriggerKeyAction(event);
                    if (!edge) return;
                    event.preventDefault();
                    pendingInstanceFocusEdgeRef.current = edge;
                    if (!instanceMenuOpen) onInstanceMenuOpenChange(true);
                  }}
                  // 按 v0.1.3 基线还原（UIP-0079 / UIP-0080）：实例筛选按钮悬停与菜单展开态背景恒透明 rgba(0, 0, 0, 0)，全部会话态图标维持 muted 色（rgba(212, 212, 212, 0.675)）不提亮，桌面与手机抽屉共用。
                  className={cn(
                    "relative h-8 min-h-8 w-7 min-w-7 border-0 p-0",
                    instanceSummary.iconBackend === "claude"
                      ? "text-[#d97757]"
                      : instanceSummary.iconBackend === "antigravity"
                        ? "text-[#3186ff]"
                        : instanceSummary.iconBackend === "codex"
                          ? "text-fg"
                          : "text-muted",
                  )}
                >
                  <InstanceBackendIcon backend={instanceSummary.iconBackend} isWsl={instanceSummary.isWsl} size={16} />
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
              variant="plain"
              size="sm"
              iconOnly
              aria-label={viewSwitchLabel}
              data-sidebar-view-toggle="true"
              data-mode={viewMode}
              onClick={onToggleViewMode}
              // 用户要求（2026-12-18，对齐 6072e9be6 layout.css:188）：侧栏视图切换纯图标按钮悬停仅提亮图标色、不显示 hover 背景。
              className="h-8 min-h-8 w-7 min-w-7 border-0 p-0 text-muted hover:text-fg"
            >
              {viewMode === "projects" ? <RecentViewIcon size={16} /> : <FolderClosedIcon size={16} />}
            </Button>
          </Tooltip>

          {/* 按 v0.1.3 基线还原（UIP-0069 / UIP-0087 / UIP-0088）：搜索切换按钮名称固定「搜索会话与项目」，常态/悬停/激活态背景透明 rgba(0, 0, 0, 0)，激活态（aria-pressed=true）图标色固定 #3076df（rgb(48, 118, 223)），桌面与手机抽屉共用。 */}
          <Tooltip content="搜索会话与项目" side="bottom">
            <Button
              ref={searchToggleRef}
              variant="plain"
              size="sm"
              iconOnly
              aria-label="搜索会话与项目"
              aria-expanded={searchOpen}
              aria-pressed={searchOpen}
              data-sidebar-search-toggle="true"
              onClick={onToggleSearch}
              className={cn("h-8 min-h-8 w-7 min-w-7 border-0 p-0", searchOpen ? "text-[#3076df] hover:text-[#3076df]" : "text-muted hover:text-fg")}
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
            // 用户要求会话搜索有内容时始终显示右侧清除按钮，统一复用 ui/input.js applySearchInput；Esc 保留关闭侧栏搜索栏的既有交互。（LP-0728 按 6072e9be6 恢复）
            // Esc 监听挂在 searchControl 容器上，同时覆盖输入框与右侧清除按钮焦点。
            onKeyDown={event => {
              if (resolveSidebarSearchKeyAction({ key: event.key, isComposing: event.nativeEvent.isComposing, query }) === "close") {
                event.preventDefault();
                event.stopPropagation();
                onCloseSearch();
              }
            }}
          >
            {/* 按 v0.1.3 基线还原（UIP-0089 / UIP-0090 / UIP-0091）：外框 36px（md、y=64、输入框 34px）与新建会话等高，无前置放大镜图标，占位符与无障碍名称固定「搜索会话与项目」，左右内边距默认 10px（360px～760px 线性收缩至 5px），保留 12px/1.4 紧凑字号。 */}
            <SearchInput
              ref={searchInputRef}
              size="md"
              showSearchIcon={false}
              clearOnEscape={false}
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
 * - 双视图（项目视图 ↔ 最近视图）：支持优先事项分组头（显示置顶、状态优先/加入顺序、一键清除已读）与悬停/按压延迟下沉保护、日期分组、本地 +40 与服务端分页及项目内单组展开；
 * - 行状态指示：复用 SidebarThreadActionSlot（按 6072e9be6 基线，右侧固定槽位仅显示单一 9 态主状态图标并与「…」互斥，删除锁定态保持行级灰显，低优先级及删除说明经 title 提示）；
 * - 完整交互：桌面右键 + 键盘 + 移动端 550ms 长按菜单、SidebarRenameDialog 重命名与自动命名、OPT-017 对称已读/未读、4000ms 空搜索自动收起。
 */
// 按 6072e9be6 恢复（LP-0176）：旧位置 assets/harness/features/sidebar/list.js & 06-sidebar-prompt-queue-receipts.case.mjs:794
// 外部提供 onViewModeChange 时由 sidebarController.setViewMode 统一执行只读/离线门禁与失败回滚，禁止在组件内提前覆写 sidebarStore；
// 未提供回调且非受控时，只读态同样禁止改写本地视图。
export function applySidebarViewModeToggle(params: {
  readonly effectiveViewMode: SidebarViewMode;
  readonly controlledViewMode?: SidebarViewMode;
  readonly readOnly?: boolean;
  readonly onViewModeChange?: (mode: SidebarViewMode) => void;
  readonly sidebarStore: SidebarStoreHook;
}): SidebarViewMode {
  const nextMode: SidebarViewMode = params.effectiveViewMode === "projects" ? "recent" : "projects";
  if (params.onViewModeChange) {
    params.onViewModeChange(nextMode);
    return nextMode;
  }
  if (params.controlledViewMode === undefined && !params.readOnly) {
    params.sidebarStore.getState().setViewMode(nextMode);
  }
  return nextMode;
}

export function WorkspaceSidebar({
  platform,
  groups,
  recentThreads,
  pinnedThreads = [],
  instances = [],
  selectedThreadId = null,
  enteringThreadId = null,
  focusedThreadId,
  activeProjectId = null,
  activeRoute = "sessions",
  viewMode: controlledViewMode,
  dateGroupStrategy = "calendar",
  collapsedProjectIds,
  pinnedSectionCollapsed,
  recentSectionCollapsed,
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
  chatsSort: controlledChatsSort,
  prioritySort: controlledPrioritySort,
  scope: controlledScope,
  sharedPreferencesReady: controlledSharedPreferencesReady,
  sharedPreferencesError: controlledSharedPreferencesError,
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
  receiptStore = useReceiptStore,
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
  onToggleRecentSection,
  onDemotionRefreshSidebar,
  onInstanceFilterChange,
  onSearchQueryChange,
  onNewSession,
  onAddProject,
  onAddFolder,
  onRefreshProject,
  onRetryLoad,
  onOpenSettings,
  mobileSettingsButtonRef,
  onLogout,
  onNewSessionInProject,
  onTogglePinProject,
  onRemoveProject,
  onOpenProjectInExplorer,
  onOpenProjectInLocalApp,
  onCopyProjectPath,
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
  // 按 6072e9be6 恢复（LP-0005）：旧位置 assets/harness/features/sidebar/list.js:1469,1477；消费 chatsSort 与 sharedPreferencesReady/Error。
  const storeChatsSort = sidebarStore(state => state.chatsSort);
  const storePrioritySort = sidebarStore(state => state.prioritySort);
  const storeSharedPreferencesReady = sidebarStore(state => state.sharedPreferencesReady);
  const storeSharedPreferencesError = sidebarStore(state => state.sharedPreferencesError);
  const storeRecentLimit = sidebarStore(state => state.recentLimit);
  const storeProjectThreadLimit = sidebarStore(state => state.projectThreadLimit);
  const storeExpandedProjectLimits = sidebarStore(state => state.expandedProjectLimits);
  const storeCollapsedProjectIds = sidebarStore(state => state.collapsedProjectIds);
  const storeCollapsedSectionIds = sidebarStore(state => state.collapsedSectionIds);
  const storeNextCursor = sidebarStore(state => state.nextCursor);
  const storeHasMore = sidebarStore(state => state.hasMore);
  const storeLoadingMore = sidebarStore(state => state.loadingMore);
  const storePriorityIds = sidebarStore(state => state.recentPriorityIds);
  const storeClearableIds = sidebarStore(state => state.recentPriorityClearableIds);
  const storeSidebarStatusAuthoritative = sidebarStore(state => state.sidebarStatusAuthoritative);
  const storeSidebarComplete = sidebarStore(state => state.sidebarComplete);
  const storeSideThreadsComplete = sidebarStore(state => state.sideThreadsComplete);
  const storeDeletions = sidebarStore(state => state.deletions);
  const storeScope = sidebarStore(state => state.scope);
  const sessionDeviceId = useSessionStore(state => state.deviceId);
  const deletionDeviceId = useMemo(() => resolveDeletionDeviceId(sessionDeviceId, storeScope), [sessionDeviceId, storeScope]);
  const storeUnreadPendingIds = sidebarStore(state => state.unreadPendingIds);
  const storeDemotionTick = sidebarStore(state => state.priorityDemotionState.demotionTick);
  const storePressingSidebar = sidebarStore(state => state.priorityDemotionState.pressingSidebar);
  const storePriorityStatusOrder = sidebarStore(state => state.priorityStatusOrder);
  const mainReceiptOwner = receiptStore(state => state.owners[MAIN_RECEIPT_OWNER_KEY]);

  const effectiveViewMode: SidebarViewMode = controlledViewMode ?? storeViewMode;
  const effectiveShowPinned = controlledShowPinned ?? storeShowPinned;
  const effectivePinnedSort: SidebarSortOrder = controlledPinnedSort ?? storePinnedSort;
  const effectiveProjectsSort: SidebarSortOrder = controlledProjectsSort ?? storeProjectsSort;
  const effectiveChatsSort: SidebarSortOrder = controlledChatsSort ?? storeChatsSort;
  const effectivePrioritySort: PrioritySortMode = controlledPrioritySort ?? storePrioritySort;
  const effectiveScope = controlledScope !== undefined ? controlledScope : storeScope;
  const effectiveSharedPreferencesReady = controlledSharedPreferencesReady !== undefined ? controlledSharedPreferencesReady : storeSharedPreferencesReady;
  const effectiveSharedPreferencesError = controlledSharedPreferencesError !== undefined ? controlledSharedPreferencesError : storeSharedPreferencesError;
  const effectiveNextCursor = controlledNextCursor !== undefined ? controlledNextCursor : storeNextCursor;
  const effectiveHasMore = controlledHasMore !== undefined ? controlledHasMore : storeHasMore;
  const effectiveLoadingMore = controlledLoadingMore !== undefined ? controlledLoadingMore : storeLoadingMore;
  // 按 v0.1.3 基线还原（UIP-0092）：未传 projectThreadLimit prop 时接入 sidebarStore.projectThreadLimit（默认 5）。
  const effectiveProjectThreadLimit =
    typeof projectThreadLimit === "number" && Number.isInteger(projectThreadLimit) && projectThreadLimit > 0 ? projectThreadLimit : storeProjectThreadLimit;
  const effectiveExpandedProjectLimits = controlledExpandedProjectLimits ?? storeExpandedProjectLimits;

  // 按 6072e9be6 恢复（LP-0738 / LP-0739）：项目折叠集合与顶级分组（project:pinned / project:projects / project:recent）折叠态统一接入 sidebarStore。
  const storeCollapsedProjectSet = useMemo(() => new Set(storeCollapsedProjectIds), [storeCollapsedProjectIds]);
  const effectiveCollapsed = collapsedProjectIds ?? storeCollapsedProjectSet;
  const collapsedSectionSet = useMemo(() => new Set(storeCollapsedSectionIds), [storeCollapsedSectionIds]);
  const effectivePinnedCollapsed = pinnedSectionCollapsed ?? collapsedSectionSet.has("project:pinned");
  const effectiveRecentCollapsed = recentSectionCollapsed ?? collapsedSectionSet.has("project:recent");

  const [uncontrolledInstanceFilter, setUncontrolledInstanceFilter] = useState<InstanceFilterValue>("all");
  const effectiveInstanceFilter = useMemo(
    () => normalizeInstanceFilter(instanceFilter ?? uncontrolledInstanceFilter, instances),
    [instanceFilter, instances, uncontrolledInstanceFilter],
  );

  const [uncontrolledQuery, setUncontrolledQuery] = useState("");
  const effectiveQuery = searchQuery !== undefined ? searchQuery : uncontrolledQuery;
  const isSearchActive = effectiveQuery.trim().length > 0;
  const [searchOpen, setSearchOpen] = useState(() => effectiveQuery.length > 0);
  const [instanceMenuOpen, setInstanceMenuOpen] = useState(false);
  const [priorityOptionsMenuOpen, setPriorityOptionsMenuOpen] = useState(false);
  const keepInstanceMenuOpenRef = useRef(false);
  const keepPriorityMenuOpenRef = useRef(false);

  const [contextMenuTarget, setContextMenuTarget] = useState<ActiveContextMenuTarget | null>(null);
  const [contextMenuOpen, setContextMenuOpen] = useState(false);
  const [renameTarget, setRenameTarget] = useState<SidebarThreadEntry | null>(null);
  const sidebarPanelRef = useRef<HTMLElement | null>(null);
  const sidebarContentRef = useRef<HTMLDivElement | null>(null);
  const lastScrollbarWidthRef = useRef<number>(0);
  const menuAnchorSnapshotRef = useRef<SidebarMenuRowAnchorSnapshot | null>(null);

  const { handleRowPointerDown, handleRowContextMenu, consumeRecentContextMenu, consumeSwallowedClick, disposeGesture } = useSidebarLongPress();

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
    const clearLeftTransitionTimers = () => {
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
    };
    clearLeftTransitionTimers();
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
      clearLeftTransitionTimers();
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
      // 显式依赖 storeDeletions 并在 LP-0743 中以真实 deletionDeviceId 查询，确保矛盾删除写入 unknown 后菜单立即切换「核对删除结果」。
      void storeDeletions;
      return sidebarStore.getState().getThreadDeletion(threadId, deletionDeviceId);
    },
    [controlledThreadDeletions, deletionDeviceId, sidebarStore, storeDeletions],
  );

  const deletedThreadIdSet = useMemo(() => {
    const ids = new Set<string>();
    if (controlledThreadDeletions) {
      for (const [id, rec] of Object.entries(controlledThreadDeletions)) {
        if (rec?.state === "deleted") ids.add(id);
      }
    }
    for (const rec of Object.values(storeDeletions)) {
      if ((rec.deviceId === deletionDeviceId || rec.deviceId === storeScope) && rec.state === "deleted") ids.add(rec.threadId);
    }
    return ids;
  }, [controlledThreadDeletions, deletionDeviceId, storeDeletions, storeScope]);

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
    applySidebarViewModeToggle({
      effectiveViewMode,
      controlledViewMode,
      readOnly,
      onViewModeChange,
      sidebarStore,
    });
  }, [controlledViewMode, effectiveViewMode, onViewModeChange, readOnly, sidebarStore]);

  const handleToggleProject = useCallback(
    (projectId: string, nextCollapsed: boolean) => {
      // 按 6072e9be6 恢复（LP-0739）：旧位置 assets/harness/features/sidebar/list.js:1738-1746；搜索态点击项目头短路，不改已保存折叠态。
      if (isSearchActive) return;
      if (collapsedProjectIds === undefined) {
        sidebarStore.getState().toggleProjectCollapsed(projectId, nextCollapsed);
      } else if (nextCollapsed && controlledExpandedProjectLimits === undefined) {
        sidebarStore.getState().collapseProjectLimit(projectId);
      }
      onToggleProject?.(projectId, nextCollapsed);
    },
    [collapsedProjectIds, controlledExpandedProjectLimits, isSearchActive, onToggleProject, sidebarStore],
  );

  const handleTogglePinnedSection = useCallback(
    (nextCollapsed: boolean) => {
      // 按 6072e9be6 恢复（LP-0738）：旧位置 assets/harness/features/sidebar/list.js:1692-1696；搜索态点击分组头短路，不改已保存折叠态。
      if (isSearchActive) return;
      if (pinnedSectionCollapsed === undefined) sidebarStore.getState().toggleSectionCollapsed("project:pinned", nextCollapsed);
      onTogglePinnedSection?.(nextCollapsed);
    },
    [isSearchActive, onTogglePinnedSection, pinnedSectionCollapsed, sidebarStore],
  );

  const handleToggleProjectsSection = useCallback(
    (nextCollapsed: boolean) => {
      if (isSearchActive) return;
      sidebarStore.getState().toggleSectionCollapsed("project:projects", nextCollapsed);
    },
    [isSearchActive, sidebarStore],
  );

  const handleToggleRecentSection = useCallback(
    (nextCollapsed: boolean) => {
      // 按 6072e9be6 恢复（LP-0005 / LP-0738）：项目视图底部「最近」分区折叠态持久化至 sidebarStore（project:recent），搜索态点击短路。
      if (isSearchActive) return;
      if (recentSectionCollapsed === undefined) sidebarStore.getState().toggleSectionCollapsed("project:recent", nextCollapsed);
      onToggleRecentSection?.(nextCollapsed);
    },
    [isSearchActive, onToggleRecentSection, recentSectionCollapsed, sidebarStore],
  );

  const handleClearFilters = useCallback(() => {
    updateSearchQuery("");
    if (instanceFilter === undefined) setUncontrolledInstanceFilter("all");
    onInstanceFilterChange?.("all");
  }, [instanceFilter, onInstanceFilterChange, updateSearchQuery]);

  const enabledInstances = useMemo(() => instances.filter(item => item.enabled !== false), [instances]);
  const instanceSummary = useMemo(() => getInstanceFilterSummary(effectiveInstanceFilter, enabledInstances), [effectiveInstanceFilter, enabledInstances]);

  // 按 6072e9be6 恢复（LP-0733）：旧位置 assets/harness/features/sidebar/filters.js:69-79；
  // 受控持久化模式下将目标筛选交给外部共享设置保存成功后再更新分页与状态；非受控模式下立即更新本地状态并重置分页。
  const handleToggleInstance = useCallback(
    (targetId: string) => {
      const nextFilter = toggleInstanceFilterSelection(effectiveInstanceFilter, targetId, enabledInstances);
      if (onInstanceFilterChange) {
        if (instanceFilter === undefined) setUncontrolledInstanceFilter(nextFilter);
        onInstanceFilterChange(nextFilter);
        return;
      }
      if (instanceFilter === undefined) setUncontrolledInstanceFilter(nextFilter);
      sidebarStore.getState().resetRecentLimit();
      sidebarStore.getState().resetExpandedProjectLimits();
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
        icon: <InstanceBackendIcon backend={instance.backend} instanceId={instance.id} wslDistribution={instance.wslDistribution} size={14} />,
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

  // 按 6072e9be6 恢复（LP-0005 / LP-0740 / LP-0741）：旧位置 assets/harness/features/sidebar/list.js:1966-1992；
  // 统一基于 scope / 在线态 / readOnly / sharedPreferencesReady 与 sharedPreferencesError 计算优先事项按钮与菜单门控。
  const priorityControls = useMemo(
    () =>
      resolvePriorityControlsState({
        scope: effectiveScope,
        online: anyBackendConnected !== false,
        readOnly,
        clearing: priorityClearing,
        sharedPreferencesReady: effectiveSharedPreferencesReady,
        sharedPreferencesError: effectiveSharedPreferencesError,
      }),
    [anyBackendConnected, effectiveScope, effectiveSharedPreferencesError, effectiveSharedPreferencesReady, priorityClearing, readOnly],
  );

  // 按 6072e9be6 恢复（LP-0005）：旧位置 assets/harness/features/sidebar/list.js:1477-1483；
  // 仅当共享偏好已就绪（sharedPreferencesReady=true）且为 default 排序时权威重置本地持久化状态优先序，冷启动未就绪时保护本地缓存不被擦除。
  useEffect(() => {
    if (effectivePrioritySort !== "status" && effectiveSharedPreferencesReady) {
      sidebarStore.getState().resetPriorityStatusOrder(true);
    }
  }, [effectivePrioritySort, effectiveSharedPreferencesReady, sidebarStore]);

  // 优先事项分组头「更多功能」菜单项（置顶开关 + 状态优先/加入顺序互斥单选）
  // 按 6072e9be6 恢复（LP-0736 / LP-0741）：旧位置 assets/harness/features/sidebar/list.js:1090-1148,1969-1992；
  // 透传 accessibleLabel 至 PopoverMenuItem.ariaLabel，点击前二次校验在线与共享设置就绪态，
  // 且当外部提供 onPrioritySortChange / onToggleShowPinnedInRecent 时不再提前改写 store 导致 beginPendingPrioritySort 短路丢弃服务端写入。
  const priorityMenuItems = useMemo<PopoverMenuItem[]>(() => {
    const descriptors = buildPriorityHeaderMenuItems({
      showPinned: effectiveShowPinned,
      prioritySort: effectivePrioritySort,
      disabled: priorityControls.menuDisabled,
      disabledReason: priorityControls.menuDisabledReason,
    });
    return descriptors.map(desc => ({
      id: desc.id,
      group: desc.group,
      label: desc.label,
      ariaLabel: desc.accessibleLabel,
      icon: mapActionIcon(desc.icon),
      // 按 v0.1.3 基线还原（UIP-0086）：透传“置顶”menuitemcheckbox 与排序项 menuitemradio 角色及 aria-checked 状态。
      role: desc.role,
      selected: desc.selected,
      disabled: desc.disabled,
      onSelect: () => {
        keepPriorityMenuOpenRef.current = true;
        const liveStore = sidebarStore.getState();
        const liveScope = controlledScope !== undefined ? controlledScope : liveStore.scope;
        const liveReady = controlledSharedPreferencesReady !== undefined ? controlledSharedPreferencesReady : liveStore.sharedPreferencesReady;
        if (!liveScope || liveScope !== effectiveScope || anyBackendConnected === false || readOnly || !liveReady) return;
        if (desc.id === "show-pinned") {
          const nextShow = !effectiveShowPinned;
          if (onToggleShowPinnedInRecent) onToggleShowPinnedInRecent(nextShow);
          else if (controlledShowPinned === undefined) liveStore.setShowPinned(nextShow);
        } else {
          const nextSort: PrioritySortMode = desc.id === "priority-sort-status" ? "status" : "default";
          if (!shouldTriggerPrioritySortSwitch(nextSort, effectivePrioritySort, () => liveStore.hasPendingPrioritySort())) return;
          if (onPrioritySortChange) onPrioritySortChange(nextSort);
          else if (controlledPrioritySort === undefined) liveStore.setPrioritySort(nextSort);
        }
      },
    }));
  }, [
    anyBackendConnected,
    controlledPrioritySort,
    controlledScope,
    controlledSharedPreferencesReady,
    controlledShowPinned,
    effectivePrioritySort,
    effectiveScope,
    effectiveShowPinned,
    onPrioritySortChange,
    onToggleShowPinnedInRecent,
    priorityControls.menuDisabled,
    priorityControls.menuDisabledReason,
    readOnly,
    sidebarStore,
  ]);

  // 按 6072e9be6 恢复（LP-0738）：旧位置 assets/harness/features/sidebar/list.js:1395-1404；
  // 提取当前主会话实时待处理审批与提问，仅合并至当前选中行的 requests 字段，不覆盖侧栏条目原有执行/未读状态。
  const liveSelectedRequests = useMemo(() => {
    if (!selectedThreadId || !mainReceiptOwner) return null;
    const requests: { readonly method?: string }[] = [];
    for (const item of mainReceiptOwner.approvals) {
      if (!item.threadId || item.threadId === selectedThreadId) requests.push({ method: item.method });
    }
    for (const item of mainReceiptOwner.questions) {
      if (!item.threadId || item.threadId === selectedThreadId) requests.push({ method: item.method });
    }
    return requests;
  }, [mainReceiptOwner, selectedThreadId]);

  // 过滤已彻底删除的会话，并为当前选中行合并正文实时审批/问答请求
  const liveGroups = useMemo(() => {
    if (deletedThreadIdSet.size === 0 && !liveSelectedRequests) return groups;
    return groups.map(group => ({
      ...group,
      threads: (group.threads ?? [])
        .filter(thread => !deletedThreadIdSet.has(thread.id))
        .map(thread => mergeSelectedThreadRequests(thread, selectedThreadId, liveSelectedRequests)),
    }));
  }, [deletedThreadIdSet, groups, liveSelectedRequests, selectedThreadId]);

  const livePinnedThreads = useMemo(() => {
    if (deletedThreadIdSet.size === 0 && !liveSelectedRequests) return pinnedThreads;
    return pinnedThreads
      .filter(thread => !deletedThreadIdSet.has(thread.id))
      .map(thread => mergeSelectedThreadRequests(thread, selectedThreadId, liveSelectedRequests));
  }, [deletedThreadIdSet, liveSelectedRequests, pinnedThreads, selectedThreadId]);

  const liveRecentThreads = useMemo(() => {
    if (!recentThreads) return undefined;
    if (deletedThreadIdSet.size === 0 && !liveSelectedRequests) return recentThreads;
    return recentThreads
      .filter(thread => !deletedThreadIdSet.has(thread.id))
      .map(thread => mergeSelectedThreadRequests(thread, selectedThreadId, liveSelectedRequests));
  }, [deletedThreadIdSet, liveSelectedRequests, recentThreads, selectedThreadId]);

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
        recentThreads: liveRecentThreads,
        instances,
        instanceFilter: effectiveInstanceFilter,
        query: effectiveQuery,
        collapsedProjectIds: effectiveCollapsed,
        pinnedSectionCollapsed: effectivePinnedCollapsed,
        recentSectionCollapsed: effectiveRecentCollapsed,
        pinnedSort: effectivePinnedSort,
        // 按 v0.1.3 基线还原（UIP-0094）：接入 projectsSort（默认 updated_at）按最近活动时间降序混排项目内会话，桌面与手机抽屉共用。
        projectsSort: effectiveProjectsSort,
        // 按 6072e9be6 恢复（LP-0005）：旧位置 assets/harness/features/sidebar/list.js:1469,1854-1862；项目视图底部「最近」分区按 chatsSort 排序。
        chatsSort: effectiveChatsSort,
      }),
    [
      effectiveChatsSort,
      effectiveCollapsed,
      effectiveInstanceFilter,
      effectivePinnedCollapsed,
      effectivePinnedSort,
      effectiveProjectsSort,
      effectiveQuery,
      effectiveRecentCollapsed,
      instances,
      liveGroups,
      livePinnedThreads,
      liveRecentThreads,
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

  // 按 6072e9be6 恢复（LP-0035 / LP-0080）：旧位置 assets/harness/features/sidebar/list.js:1879-1896；
  // 展示缓存态（statusAuthoritative === false）剥离可写清除资格且保持只读投影，防止冷启动误渲染清除按钮或改写 localStorage。
  const effectiveClearableIdsList = storeSidebarStatusAuthoritative ? (controlledClearableIds ?? storeClearableIds) : [];

  const recentPriorityInputs = useMemo(() => {
    const allSourceThreads: SidebarThreadEntry[] = liveRecentThreads
      ? [...liveRecentThreads, ...livePinnedThreads]
      : [...liveGroups.flatMap(g => g.threads ?? []), ...livePinnedThreads];
    const byId = new Map<string, SidebarThreadEntry>();
    for (const item of allSourceThreads) {
      if (item?.id && !byId.has(item.id)) byId.set(item.id, item);
    }
    const liveSelectedRequests =
      selectedThreadId && mainReceiptOwner
        ? [
            ...(mainReceiptOwner.approvals ?? []).filter(req => !req.threadId || req.threadId === selectedThreadId),
            ...(mainReceiptOwner.questions ?? []).filter(req => !req.threadId || req.threadId === selectedThreadId),
          ]
        : [];
    const enrichItemForPending = (item: SidebarThreadEntry): SidebarThreadEntry =>
      item.id === selectedThreadId && liveSelectedRequests.length > 0 && !(Array.isArray(item.requests) && item.requests.length > 0)
        ? ({ ...item, requests: liveSelectedRequests } as SidebarThreadEntry)
        : item;
    const baseIds = effectivePriorityIdsList ?? allSourceThreads.filter(item => isRecentPriorityPendingState(enrichItemForPending(item))).map(item => item.id);
    const pendingById = new Map<string, boolean>();
    let hasUnverified = !storeSidebarStatusAuthoritative;
    for (const id of baseIds) {
      const item = byId.get(id) as (SidebarThreadEntry & { readonly statusUnverified?: boolean }) | undefined;
      if (item?.statusUnverified === true || (!item && !storeSidebarComplete)) {
        hasUnverified = true;
      } else if (item) {
        pendingById.set(id, isRecentPriorityPendingState(enrichItemForPending(item)));
      }
    }
    return { baseIds, pendingById, hasUnverified };
  }, [
    effectivePriorityIdsList,
    liveGroups,
    livePinnedThreads,
    liveRecentThreads,
    mainReceiptOwner,
    selectedThreadId,
    storeSidebarComplete,
    storeSidebarStatusAuthoritative,
  ]);

  // 按 6072e9be6 恢复（LP-0192）：旧位置 assets/harness/features/sidebar/list.js:1149-1167,2078-2097 & scripts/session-active-sync.test.mjs:338；
  // 隐藏态跳过侧栏优先序写盘与 DOM 重排，仅维护 #sidebar-content._sidebarHiddenDeferred 标记；回前台经 flushDeferredSidebarRender 补绘，纯跨页 storage 投影保持只读不回写 localStorage。
  const deferredFlushProjectionOnlyRef = useRef(false);
  const [deferredFlushTick, setDeferredFlushTick] = useState(0);
  const hiddenRenderCtrlRef = useRef<ReturnType<typeof createSidebarHiddenRenderController> | null>(null);
  if (!hiddenRenderCtrlRef.current) {
    hiddenRenderCtrlRef.current = createSidebarHiddenRenderController({
      getDocument: () => (typeof document !== "undefined" ? document : null),
      getRoot: () => sidebarContentRef.current as DeferredSidebarRootElement | null,
      onRender: ({ projectionOnly }) => {
        deferredFlushProjectionOnlyRef.current = projectionOnly;
        setDeferredFlushTick(v => v + 1);
      },
    });
  }

  // 严格在 effect 中结算「状态优先」排序演进与延迟下沉状态机，禁止在 render / useMemo 内触发 Zustand set
  // 用户要求（2026-12-10）：在“状态优先”保护期（当前聚焦保位或切离/防抖宽限期，尚未沉至执行中/待处理会话之后）内，
  // “移出分组”与“清除已读会话”同步保持不可用；正式下沉至已消除层时立即解锁，若此前因 5 秒防重复刷新尚缺服务端
  // recentPriorityClearableIds，则在正式下沉帧主动后台补拉一次侧栏同步解锁并消重 5 秒定时器。（LP-0740 按 6072e9be6 恢复）
  useEffect(() => {
    if (effectiveViewMode !== "recent" || effectivePrioritySort !== "status") return;
    if (isWorkspaceDocumentHidden()) {
      hiddenRenderCtrlRef.current?.requestRender({ projectionOnly: false });
      return;
    }
    const storeState = sidebarStore.getState();
    if (storeState.prioritySort !== "status") {
      storeState.setPrioritySort("status", { authoritative: false });
    }
    const isDeferredProjectionOnly = deferredFlushProjectionOnlyRef.current;
    deferredFlushProjectionOnlyRef.current = false;
    const canRefreshClearable = Boolean(effectiveScope && anyBackendConnected !== false);
    // 按 6072e9be6 恢复（LP-0049）：旧位置 assets/harness/features/sidebar/list.js:673-688；
    // 离开主会话页（activeRoute !== "sessions"）返回 null 触发 4s/10s 下沉；在会话页内（含折叠侧栏或手机合起抽屉）透传所属主会话 focusedThreadId 持续保位。
    const effectiveFocusedThreadId = activeRoute !== "sessions" ? null : focusedThreadId !== undefined ? focusedThreadId : selectedThreadId;
    sidebarStore.getState().evaluatePriorityStatusOrder({
      baseIds: recentPriorityInputs.baseIds,
      pendingById: recentPriorityInputs.pendingById,
      focusedThreadId: effectiveFocusedThreadId,
      hasUnsentDraft,
      readOnlyProjection: isDeferredProjectionOnly || !storeSidebarStatusAuthoritative || !storeSidebarComplete || recentPriorityInputs.hasUnverified,
      complete: storeSidebarComplete,
      statusAuthoritative: storeSidebarStatusAuthoritative,
      hasUnverified: recentPriorityInputs.hasUnverified,
      canRefreshClearable,
      onDemotionSettled: demotedIds => {
        if (!canRefreshClearable || demotedIds.length === 0) return;
        const knownClearable = new Set(effectiveClearableIdsList);
        const priorityIdSet = new Set(recentPriorityInputs.baseIds);
        const missingIds = demotedIds.filter(id => priorityIdSet.has(id) && !knownClearable.has(id));
        if (missingIds.length === 0) return;
        if (onDemotionRefreshSidebar) onDemotionRefreshSidebar(missingIds);
        else sidebarStore.getState().requestPriorityDemotionRefresh(missingIds);
      },
    });
  }, [
    activeRoute,
    anyBackendConnected,
    deferredFlushTick,
    effectiveClearableIdsList,
    effectivePrioritySort,
    effectiveScope,
    effectiveViewMode,
    focusedThreadId,
    hasUnsentDraft,
    onDemotionRefreshSidebar,
    recentPriorityInputs,
    selectedThreadId,
    sidebarStore,
    storeDemotionTick,
    storeSidebarComplete,
    storeSidebarStatusAuthoritative,
  ]);

  const orderedPriorityIds = useMemo(() => {
    if (effectiveViewMode !== "recent" || effectivePrioritySort !== "status") {
      return effectivePriorityIdsList;
    }
    return projectRecentPriorityReadOnly(storePriorityStatusOrder?.order, recentPriorityInputs.baseIds);
  }, [effectivePriorityIdsList, effectivePrioritySort, effectiveViewMode, recentPriorityInputs.baseIds, storePriorityStatusOrder]);

  const recentView = useMemo(
    () =>
      prepareRecentSidebarView({
        groups: liveGroups,
        recentThreads: liveRecentThreads,
        pinnedThreads: livePinnedThreads,
        instances,
        instanceFilter: effectiveInstanceFilter,
        query: effectiveQuery,
        recentPriorityIds: effectivePriorityIdsList,
        recentPriorityClearableIds: effectiveClearableIdsList,
        orderedPriorityIds,
        showPinned: effectiveShowPinned,
        pinnedSort: effectivePinnedSort,
        recentLimit: storeRecentLimit || DEFAULT_RECENT_LIMIT,
        nextCursor: effectiveNextCursor,
        hasMore: effectiveHasMore,
        deletedThreadIds: deletedThreadIdSet,
        statusAuthoritative: storeSidebarStatusAuthoritative,
        sideThreadsComplete: storeSideThreadsComplete,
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
      liveRecentThreads,
      orderedPriorityIds,
      storeRecentLimit,
      storeSideThreadsComplete,
      storeSidebarStatusAuthoritative,
    ],
  );

  // 按 6072e9be6 恢复（LP-0044）：旧位置 assets/harness/features/sidebar/list.js:1265-1335；
  // 左键按压侧栏行/分组头/加载更多期间同时冻结项目视图与最近视图后台重排，click 或松手释放后立即提交最新快照。
  const isPressingNow = storePressingSidebar || sidebarStore.getState().priorityDemotionState.pressingSidebar;
  const projectTreeFreezeGateRef = useRef<PressFreezeGate<typeof preparedTree> | null>(null);
  if (!projectTreeFreezeGateRef.current) {
    projectTreeFreezeGateRef.current = createPressFreezeGate<typeof preparedTree>();
  }
  const displayedTree = projectTreeFreezeGateRef.current.resolve(preparedTree, isPressingNow);
  const recentViewFreezeGateRef = useRef<PressFreezeGate<typeof recentView> | null>(null);
  if (!recentViewFreezeGateRef.current) {
    recentViewFreezeGateRef.current = createPressFreezeGate<typeof recentView>();
  }
  const displayedRecentView = recentViewFreezeGateRef.current.resolve(recentView, isPressingNow);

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
      else if (actionId === "copy-cwd") {
        if (onCopyProjectPath) {
          onCopyProjectPath(project);
        } else {
          const dir = (project.cwd ?? project.path)?.trim() ?? "";
          if (dir) void copyText(dir);
        }
      }
    },
    [
      onAddFolder,
      onAddProject,
      onCopyProjectPath,
      onNewSessionInProject,
      onOpenProjectInExplorer,
      onOpenProjectInLocalApp,
      onRefreshProject,
      onRemoveProject,
      onTogglePinProject,
    ],
  );

  const dispatchThreadAction = useCallback(
    (actionId: ThreadContextActionId, thread: SidebarThreadEntry) => {
      const deletion = getThreadDeletion(thread.id);
      const isDeleting = Boolean(deletion && deletion.state !== "confirming" && deletion.state !== "deleted");
      switch (actionId) {
        case "rename":
          // 按 6072e9be6 恢复（LP-0399）：旧位置 assets/harness/features/sidebar/actions.js:611-612；只读或全局离线时拦截打开重命名弹窗。
          if (readOnly || anyBackendConnected === false) break;
          // 用户要求从左侧菜单弹窗改名；沿用后端 1–200 字符限制，只有成功回执才能更新各列表和当前标题。
          if (onSubmitRenameThread) setRenameTarget(thread);
          else onRenameThread?.(thread);
          break;
        case "toggle-pin":
          onTogglePinThread?.(thread);
          break;
        case "toggle-read": {
          // 按 6072e9be6 恢复（LP-0738）：旧位置 assets/harness/features/sidebar/list.js:1647-1649；
          // 统一右键菜单显示与点击动作的未读口径，避免仅含 unread 标记的会话动作反转。
          const status = resolveSessionStatus(thread);
          const underlyingStatus = status.state === "occupied" ? resolveSessionStatus({ ...thread, externalWriter: false }) : status;
          const isUnread = resolveSidebarThreadUnreadState(thread, underlyingStatus);
          onToggleReadThread?.(thread.hasUnreadTurn === isUnread ? thread : { ...thread, hasUnreadTurn: isUnread });
          break;
        }
        case "open-in-window":
          // 按 6072e9be6 恢复（LP-0731）：旧位置 assets/harness/features/sidebar/actions.js:600；仅对合法会话 ID 派发独立窗口打开。
          if (validRelatedThreadId(thread.id)) onOpenThreadInWindow?.(thread);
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
      anyBackendConnected,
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
      readOnly,
    ],
  );

  // W-02：全局新建会话按钮仅受 readOnly || !anyBackendConnected 约束；侧栏行菜单按钮受 readOnly || sidebarBusy || !anyBackendConnected 约束（不被主会话局部只读连坐）。
  const canCreateNewSession = !readOnly && anyBackendConnected !== false;
  const rowMenuDisabled = readOnly || sidebarBusy || anyBackendConnected === false;
  // 手机端/抽屉模式/无悬停设备上会话行与项目行的 `...` 菜单按钮保持常显，桌面端保留悬停显现。
  const showRowMenuAlways = showMobileBottomNav || drawerMode;
  // S6 BUG ④：仅真实桌面宽屏环境且 canOpenInWindow 为真时显示「独立窗口打开」（对齐 openInModel.ts:436）。
  const effectiveCanOpenInWindow = platform === "desktop" && canOpenInWindow && isWideViewport !== false && !drawerMode;

  const findThreadByRowKey = useCallback(
    (rowKey: string): SidebarThreadEntry | null => {
      const idx = rowKey.lastIndexOf(":");
      const threadId = idx >= 0 ? rowKey.slice(idx + 1) : rowKey;
      if (!threadId) return null;
      for (const item of [...(liveRecentThreads ?? []), ...livePinnedThreads]) {
        if (item.id === threadId) return item;
      }
      for (const group of liveGroups) {
        const hit = (group.threads ?? []).find(item => item.id === threadId);
        if (hit) return hit;
      }
      return null;
    },
    [liveGroups, livePinnedThreads, liveRecentThreads],
  );

  // 用户要求右键菜单不能因侧栏刷新再次弹出，也不能沿用刷新前的屏幕坐标；
  // 侧栏原位复用同一触发按钮时直接保留原绑定并跳过无变化菜单重建，换绑新行时按行内偏移重算锚点。
  const contextMenuItems = useMemo<ContextMenuItem[]>(() => {
    if (!contextMenuTarget) return [];
    if (contextMenuTarget.kind === "project") {
      const liveProject = liveGroups.find(item => item.id === contextMenuTarget.project.id) ?? contextMenuTarget.project;
      const openInExplorerAvailable = canOpenInExplorer || Boolean(onOpenProjectInExplorer);
      const projectHasDirectory = Boolean((liveProject.cwd ?? liveProject.path)?.trim());
      return buildProjectContextMenuItems({
        pinned: liveProject.pinned,
        platform,
        canOpenInExplorer: openInExplorerAvailable,
        openInExplorerDisabled: openInExplorerAvailable && !projectHasDirectory,
        copyWorkingPathDisabled: !projectHasDirectory,
        // 本机桌面项目右键第 3 项统一渲染「在资源管理器中打开」与 13×13px 彩色 File Explorer PNG，紧跟其后为「复制工作路径」。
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
        onSelect: () => dispatchProjectAction(desc.id, liveProject),
      }));
    }

    const rawThread = findThreadByRowKey(contextMenuTarget.thread.id) ?? contextMenuTarget.thread;
    const isPinned = Boolean(rawThread.pinned || pinnedThreadIdSet.has(rawThread.id));
    const thread = isPinned !== Boolean(rawThread.pinned) ? { ...rawThread, pinned: isPinned } : rawThread;
    const status = resolveSessionStatus(thread);
    const deletion = getThreadDeletion(thread.id);
    // 用户要求：优先事项分组内已读且空闲无待处理，或异常状态（无运行/等待/活跃队列）的会话均可立即移出分组，不再受排序保护期拦截；
    // 非异常会话继续依赖服务端 recentPriorityClearableIds，异常会话复用 isLocalPriorityThreadClearable（allowError+requireError）本地判定并由服务端复核。
    const isLiveErrorRemovable =
      Boolean(onRemoveThreadFromPriority) &&
      storeSidebarStatusAuthoritative &&
      isLocalPriorityThreadClearable(
        thread,
        {
          statusAuthoritative: storeSidebarStatusAuthoritative,
          sideThreadsComplete: storeSideThreadsComplete,
        },
        { allowError: true, requireError: true },
      );
    const clearableByCallback = canRemoveThreadFromPriority
      ? canRemoveThreadFromPriority(thread)
      : Boolean(onRemoveThreadFromPriority) && (recentView.clearablePriorityIds.includes(thread.id) || isLiveErrorRemovable);
    const priorityRemove = resolvePriorityRemoveState({
      scope: effectiveScope,
      online: anyBackendConnected !== false,
      readOnly,
      clearing: priorityClearing,
      clearable: clearableByCallback,
    });
    const canRemoveFromPriority = !priorityRemove.disabled;
    const removeReason = priorityRemove.disabledReason;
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
      deletionConflict: deletionConflictSet
        ? deletionConflictSet.has(thread.id)
        : (() => {
            const liveReceipt = receiptStore.getState();
            return hasLiveThreadDeletionConflict(thread.id, {
              sidebarBusy,
              selectedThreadId,
              threadLiveById: useThreadLiveStore.getState().byThreadId,
              receiptOwners: liveReceipt.owners,
              receiptTargetActivities: liveReceipt.targetActivities,
              receiptPendings: liveReceipt.pendingsByTarget,
            });
          })(),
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
      // 按 6072e9be6 恢复（LP-0197 / LP-0741）：旧位置 assets/harness/features/sidebar/list.js:2002-2016；透传禁用原因至菜单项 title 与 aria-label。
      return {
        id: desc.id,
        label: desc.label,
        title: desc.accessibleLabel,
        ariaLabel: desc.accessibleLabel,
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
    effectiveScope,
    explorerIconFallback,
    findThreadByRowKey,
    getThreadDeletion,
    isThreadBackendConnected,
    liveGroups,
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
    readOnly,
    receiptStore,
    recentView.clearablePriorityIds,
    selectedThreadId,
    sidebarBusy,
    sidebarStore,
    storeScope,
    storeSideThreadsComplete,
    storeSidebarStatusAuthoritative,
    threadOpenInTargets,
    unreadPendingSet,
  ]);

  // 用户要求 Codex、Claude 与 Antigravity 列表均显示对应品牌，置顶不再用通用聊天图标。（LP-0738 按 6072e9be6 恢复）
  const showMultiInstanceBadge = true;
  const hasRawData = liveGroups.length > 0 || livePinnedThreads.length > 0 || (liveRecentThreads?.length ?? 0) > 0;

  const prefetchThreadOpenInTargets = useCallback(
    (thread: SidebarThreadEntry | undefined | null) => {
      if (!thread || !canOpenInLocalApp || !onLoadThreadOpenInTargets || rowMenuDisabled) return;
      const cache = openInTargetsCacheRef.current;
      if (!cache) return;
      const contextKey = buildOpenInContextKey({
        scope: storeScope,
        threadId: thread.id,
        cwd: thread.cwd,
        instanceId: thread.instanceId,
      });
      if (cache.peek(contextKey)) return;
      void cache
        .getOrFetch(contextKey, async fetchSignal => {
          const list = await onLoadThreadOpenInTargets(thread, fetchSignal);
          return { targets: Array.isArray(list) ? [...list] : [] };
        })
        .catch(() => {});
    },
    [canOpenInLocalApp, onLoadThreadOpenInTargets, rowMenuDisabled, storeScope],
  );

  const openThreadContextMenu = useCallback(
    (thread: SidebarThreadEntry, inPrioritySection: boolean, point: ContextMenuPoint, opts?: RowMenuOpenOptions, rowKey?: string) => {
      menuAnchorSnapshotRef.current = captureSidebarMenuRowAnchor({
        root: sidebarContentRef.current,
        descriptor: { kind: "thread", targetId: thread.id, rowKey: rowKey ?? null },
        point,
        alignRightEdge: Boolean(opts?.restoreFocusTarget),
      });
      setContextMenuTarget({
        kind: "thread",
        thread,
        inPrioritySection,
        point,
        restoreFocusOnClose: opts?.restoreFocusOnClose ?? false,
        restoreFocusTarget: opts?.restoreFocusTarget ?? null,
      });
      setContextMenuOpen(true);
    },
    [],
  );

  const handleRecentOpenThreadContextMenu = useCallback(
    (thread: SidebarThreadEntry, inPrioritySection: boolean, point: ContextMenuPoint, opts?: RowMenuOpenOptions, rowKey?: string) => {
      if (!opts) {
        const candidateKeys = rowKey
          ? [rowKey]
          : [
              `${inPrioritySection ? "priority" : "pinned"}:${thread.id}`,
              `recent:${inPrioritySection ? "priority:" : ""}${thread.id}`,
              `recent:pinned:${thread.id}`,
              `recent:regular:${thread.id}`,
            ];
        for (const key of candidateKeys) {
          const handled = consumeRecentContextMenu(key, point, (pt, openOpts) => openThreadContextMenu(thread, inPrioritySection, pt, openOpts, key));
          if (handled !== null) return;
        }
      }
      openThreadContextMenu(thread, inPrioritySection, point, opts, rowKey);
    },
    [consumeRecentContextMenu, openThreadContextMenu],
  );

  const handleRecentRowPointerDown = useCallback(
    (event: ReactPointerEvent<HTMLElement>, openMenu: (point: ContextMenuPoint, opts?: RowMenuOpenOptions) => void, rowKey: string) => {
      handleRowPointerDown(event, openMenu, rowKey, () => prefetchThreadOpenInTargets(findThreadByRowKey(rowKey)));
    },
    [findThreadByRowKey, handleRowPointerDown, prefetchThreadOpenInTargets],
  );

  const buildRowContextMenuHandlers = useCallback(
    (rowKey: string, openMenuAt: (point: ContextMenuPoint, opts?: RowMenuOpenOptions) => void, onPointerPrefetch?: () => void) => ({
      onPointerDown: (event: ReactPointerEvent<HTMLDivElement>) => handleRowPointerDown(event, openMenuAt, rowKey, onPointerPrefetch),
      onContextMenu: (event: ReactMouseEvent<HTMLDivElement>) => {
        event.preventDefault();
        event.stopPropagation();
        handleRowContextMenu(event, openMenuAt, rowKey);
      },
      onKeyDown: (event: ReactKeyboardEvent<HTMLDivElement>) => {
        if (event.key === "ContextMenu" || (event.shiftKey && event.key === "F10")) {
          event.preventDefault();
          disposeGesture();
          const rect = event.currentTarget.getBoundingClientRect();
          openMenuAt({ x: Math.round(rect.right), y: Math.round(rect.bottom) }, { restoreFocusOnClose: true, restoreFocusTarget: event.currentTarget });
        }
      },
    }),
    [disposeGesture, handleRowContextMenu, handleRowPointerDown],
  );

  const renderProjectRow = useCallback(
    (row: FlattenedSidebarProjectRow) => {
      const project = row.group as SidebarProjectEntry;
      const rowKey = `project:${project.id}`;
      const isProjectMenuOpen = contextMenuOpen && contextMenuTarget?.kind === "project" && contextMenuTarget.project.id === project.id;
      const openMenuAt = (point: ContextMenuPoint, opts?: RowMenuOpenOptions) => {
        menuAnchorSnapshotRef.current = captureSidebarMenuRowAnchor({
          root: sidebarContentRef.current,
          descriptor: { kind: "project", targetId: project.id, rowKey },
          point,
          alignRightEdge: Boolean(opts?.restoreFocusTarget),
        });
        setContextMenuTarget({
          kind: "project",
          project,
          point,
          restoreFocusOnClose: opts?.restoreFocusOnClose ?? false,
          restoreFocusTarget: opts?.restoreFocusTarget ?? null,
        });
        setContextMenuOpen(true);
      };
      return (
        <div
          data-sidebar-row-key={rowKey}
          {...buildRowContextMenuHandlers(rowKey, openMenuAt)}
          className="group/project flex min-w-0 flex-1 items-center justify-between gap-2"
        >
          {/* 对齐旧基线 sidebar/list.js:1757：项目行仅使用展开/折叠文件夹图标 + 项目名称，不加左侧箭头与右侧数字计数。 */}
          {/* 按 6072e9be6 恢复（LP-0739）：旧位置 assets/harness/features/sidebar/list.js:1747,1757；悬浮提示完整项目目录。 */}
          <span title={project.cwd || project.path || project.name || row.label} className="inline-flex min-w-0 flex-1 items-center gap-2">
            {row.collapsed ? <FolderClosedIcon size={16} className="shrink-0 text-muted" /> : <Icon name="folder" size={16} className="shrink-0 text-muted" />}
            <span className="min-w-0 truncate">{row.label}</span>
          </span>

          {/* 按 6072e9be6 恢复（LP-0182）：设备级 session.readOnly === true 时 DOM 不渲染项目行菜单按钮。 */}
          {!readOnly ? (
            <button
              type="button"
              data-row-menu-button="true"
              disabled={rowMenuDisabled}
              aria-haspopup="menu"
              aria-expanded={isProjectMenuOpen}
              aria-label={`项目「${row.label}」更多操作`}
              onClick={event => {
                event.preventDefault();
                event.stopPropagation();
                if (rowMenuDisabled) return;
                const rect = event.currentTarget.getBoundingClientRect();
                openMenuAt({ x: Math.round(rect.right), y: Math.round(rect.bottom) }, { restoreFocusOnClose: true, restoreFocusTarget: event.currentTarget });
              }}
              onKeyDown={event => {
                handleRowMenuButtonKeyDown(event, { disabled: rowMenuDisabled, onOpenMenu: openMenuAt });
              }}
              className={cn(
                // 按 v0.1.3 基线还原（UIP-0074 / UIP-0123，tokens.css:142 & layout.css:273）：项目分组标题行“…”图标继承主前景色 text-fg（深色 rgb(212, 212, 212)）、悬停保持透明无灰底，
                // 右外边距还原为 2px（mr-[2px]，桌面 16px 图标 x=293px），移动端常显分支（showRowMenuAlways / max-[760px] / hover:none）同步对齐。
                "elves-focus-ring mr-[2px] inline-flex h-8 w-8 shrink-0 cursor-pointer items-center justify-center rounded-[var(--radius-control,8px)] border-0 bg-transparent p-0 text-fg transition-opacity duration-150 active:enabled:opacity-65 focus-visible:opacity-100 disabled:cursor-not-allowed disabled:opacity-45",
                showRowMenuAlways || isProjectMenuOpen
                  ? "opacity-100"
                  : "opacity-0 group-hover/project:opacity-100 max-[760px]:opacity-100 [@media(hover:none)]:opacity-100",
              )}
            >
              {/* 对齐 6072e9be6 shared-ui.css:352：侧栏项目行「…」操作按钮图标保持 16px。 */}
              <Icon name="moreHorizontal" size={16} />
            </button>
          ) : null}
        </div>
      );
    },
    [buildRowContextMenuHandlers, contextMenuOpen, contextMenuTarget, readOnly, rowMenuDisabled, showRowMenuAlways],
  );

  const renderThreadRow = useCallback(
    (row: FlattenedSidebarThreadRow) => {
      const thread = row.thread as SidebarThreadEntry;
      const rowKey = `thread:${row.projectId ?? "pinned"}:${thread.id}`;
      const { status, badges, titleText, titleTooltip, threadBackend } = resolveProjectThreadRowMeta(thread, getThreadDeletion(thread.id));
      // S6 BUG ②：项目视图中不存在「优先事项」分组，inPrioritySection 恒为 false，禁止误显「移出分组」（仅最近视图优先事项分组显示）。
      const openMenuAt = (point: ContextMenuPoint, opts?: RowMenuOpenOptions) => openThreadContextMenu(thread, false, point, opts, rowKey);

      return (
        <div
          data-sidebar-row-key={rowKey}
          data-deletion-locked={badges.isDeletionLocked ? "true" : undefined}
          {...buildRowContextMenuHandlers(rowKey, openMenuAt, () => prefetchThreadOpenInTargets(thread))}
          className={cn(
            "group/thread flex min-w-0 flex-1 items-center justify-between gap-2",
            enteringThreadId === thread.id && "thread-row-handover-enter",
            badges.isDeletionLocked && "opacity-60",
          )}
        >
          {/* 对齐旧基线 sidebar/list.js:1536,1620,1841 与 conversation.css:426：项目/置顶/最近会话行均为单行，始终显示品牌图标与状态/删除悬浮提示。 */}
          <div title={titleTooltip} className="flex min-w-0 flex-1 items-center gap-[3px]">
            <InstanceBackendIcon
              backend={threadBackend}
              instanceId={thread.instanceId}
              wslDistribution={thread.wslDistribution}
              size="1em"
              className="shrink-0"
            />
            <span className="min-w-0 flex-1 truncate">{titleText}</span>
          </div>

          {/* 对齐旧基线 layout.css:220-224,286-325：状态图标与「…」按钮叠放于最右侧 34px（手机 42px）同一槽位；
              PC 悬停/菜单展开/聚焦时隐藏状态图标并原地显现「…」，手机/触屏隐藏会话行「…」按钮（保留占位与长按菜单）。 */}
          <SidebarThreadActionSlot
            titleText={titleText}
            status={status}
            badges={badges}
            disabled={rowMenuDisabled}
            hideMenuButton={readOnly}
            hideMenuOnTouch={showRowMenuAlways}
            menuOpen={contextMenuOpen && contextMenuTarget?.kind === "thread" && contextMenuTarget.thread.id === thread.id}
            onOpenMenu={openMenuAt}
          />
        </div>
      );
    },
    [
      buildRowContextMenuHandlers,
      contextMenuOpen,
      contextMenuTarget,
      enteringThreadId,
      getThreadDeletion,
      openThreadContextMenu,
      prefetchThreadOpenInTargets,
      readOnly,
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
  const closeSidebarContextMenu = useCallback(() => {
    menuAnchorSnapshotRef.current = null;
    setContextMenuOpen(false);
    setContextMenuTarget(null);
  }, []);
  const moveSidebarContextMenuPoint = useCallback((nextPoint: ContextMenuPoint) => {
    setContextMenuTarget(prev => (prev ? { ...prev, point: nextPoint } : prev));
  }, []);
  useSidebarContextMenuAnchorSync({
    open: contextMenuOpen,
    sidebarVisible,
    sidebarOpen: effectiveSidebarOpen,
    drawerMode,
    contentRef: sidebarContentRef,
    snapshotRef: menuAnchorSnapshotRef,
    currentPoint: contextMenuTarget?.point ?? null,
    syncKey: effectiveViewMode === "recent" ? displayedRecentView : displayedTree,
    onMovePoint: moveSidebarContextMenuPoint,
    onClose: closeSidebarContextMenu,
  });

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

  // 按 6072e9be6 恢复（LP-0190 / LP-0192）：旧位置 assets/harness/features/sidebar/list.js:908-926,1149-1167,2078-2097；
  // 浏览器多标签页/多窗口共享同一授权 scope 时，监听其他页对状态优先序的写入或清空并严格只做只读投影；
  // 隐藏态收到跨页 storage 时仅标记只读延后重绘，回前台经 flushDeferredSidebarRender 一次性补绘且保持只读不回写 localStorage。
  useEffect(() => {
    if (typeof window === "undefined") return undefined;
    const disposeStorageSync = installSidebarPriorityStorageSync({
      win: window,
      doc: typeof document !== "undefined" ? document : null,
      sidebarStore,
    });
    const onHiddenStorage = () => {
      if (isWorkspaceDocumentHidden()) {
        hiddenRenderCtrlRef.current?.requestRender({ projectionOnly: true });
      }
    };
    const onFlushDeferred = (ev: Event) => {
      const detail = (ev as CustomEvent<{ readonly projectionOnly?: boolean }>).detail;
      deferredFlushProjectionOnlyRef.current = detail?.projectionOnly === true;
      setDeferredFlushTick(v => v + 1);
    };
    const onVisibilityReturn = () => {
      hiddenRenderCtrlRef.current?.flushDeferred();
    };
    window.addEventListener("storage", onHiddenStorage);
    window.addEventListener(ELVES_FLUSH_DEFERRED_SIDEBAR_EVENT, onFlushDeferred);
    window.addEventListener("pageshow", onVisibilityReturn);
    if (typeof document !== "undefined") {
      document.addEventListener("visibilitychange", onVisibilityReturn);
    }
    return () => {
      disposeStorageSync();
      window.removeEventListener("storage", onHiddenStorage);
      window.removeEventListener(ELVES_FLUSH_DEFERRED_SIDEBAR_EVENT, onFlushDeferred);
      window.removeEventListener("pageshow", onVisibilityReturn);
      if (typeof document !== "undefined") {
        document.removeEventListener("visibilitychange", onVisibilityReturn);
      }
    };
  }, [sidebarStore]);

  // 按 6072e9be6 恢复（LP-0736）：旧位置 assets/harness/features/sidebar/list.js:1174-1320；
  // 在 #sidebar-content 上安装完整按压守卫（含 window 级释放、同行 60ms/拖出 0ms/click 立即解锁与 1500ms 兜底），覆盖项目视图与最近视图全部可点击行。
  useEffect(() => {
    const content = sidebarContentRef.current;
    if (!content || typeof window === "undefined") return undefined;
    return installSidebarPressGuard({
      root: content,
      win: window,
      onPressingChange: pressing => sidebarStore.getState().setSidebarPressing(pressing),
    });
  }, [sidebarStore]);

  // 按 6072e9be6 恢复（LP-0737）：旧位置 assets/harness/features/sidebar/list.js:1358-1373；
  // 窗口失焦或页面切后台（document.hidden）时立即复位 hoveringPriorityArea，防止优先事项沉降永久挂起。
  useEffect(() => {
    if (typeof window === "undefined" && typeof document === "undefined") return undefined;
    const dispose = installPriorityHoverResetListeners({
      win: typeof window !== "undefined" ? window : null,
      doc: typeof document !== "undefined" ? document : null,
      onReset: () => sidebarStore.getState().setPriorityHovering(false),
    });
    return () => {
      dispose();
      sidebarStore.getState().setPriorityHovering(false);
    };
  }, [effectiveViewMode, sidebarStore]);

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
          {loading && !hasRawData ? null : error && !hasRawData ? (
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
                  view={displayedRecentView}
                  selectedThreadId={selectedThreadId}
                  enteringThreadId={enteringThreadId}
                  collapsedSectionIds={collapsedSectionSet}
                  searchActive={isSearchActive}
                  showPinned={effectiveShowPinned}
                  showMultiInstanceBadge={showMultiInstanceBadge}
                  readOnly={readOnly}
                  rowMenuDisabled={rowMenuDisabled}
                  showRowMenuAlways={showRowMenuAlways}
                  activeMenuThreadId={contextMenuOpen && contextMenuTarget?.kind === "thread" ? contextMenuTarget.thread.id : null}
                  priorityClearing={priorityClearing}
                  priorityClearDisabled={priorityControls.clearDisabled}
                  priorityOptionsMenuOpen={priorityOptionsMenuOpen}
                  priorityMenuItems={priorityMenuItems}
                  loadingMore={effectiveLoadingMore}
                  emptyState={emptyStateNode}
                  getThreadDeletion={getThreadDeletion}
                  onToggleSection={sectionKey => {
                    if (isSearchActive) return;
                    sidebarStore.getState().toggleSectionCollapsed(sectionKey);
                  }}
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
                  onSelectThread={thread => onSelectThread?.(thread)}
                  onOpenThreadContextMenu={handleRecentOpenThreadContextMenu}
                  onRowPointerDown={handleRecentRowPointerDown}
                  onRowContextMenu={handleRowContextMenu}
                  onDisposeRowMenuGesture={disposeGesture}
                  consumeSwallowedLongPressClick={consumeSwallowedClick}
                  onShowMoreLocalRecent={() => sidebarStore.getState().expandRecentLimit(RECENT_LIMIT_STEP)}
                  onLoadMoreServer={onLoadMore}
                />
              ) : (
                <>
                  <VirtualizedSidebarList
                    groups={displayedTree.groups}
                    pinnedThreads={displayedTree.pinnedThreads}
                    recentThreads={displayedTree.recentThreads}
                    freezeUpdates={isPressingNow}
                    collapsedProjectIds={effectiveCollapsed}
                    pinnedSectionCollapsed={isSearchActive ? false : effectivePinnedCollapsed}
                    projectsSectionCollapsed={isSearchActive ? false : projectsSectionCollapsed}
                    recentSectionCollapsed={isSearchActive ? false : effectiveRecentCollapsed}
                    searchActive={isSearchActive}
                    projectThreadLimit={isSearchActive ? null : effectiveProjectThreadLimit}
                    expandedProjectLimits={effectiveExpandedProjectLimits}
                    onExpandProjectLimit={handleExpandProject}
                    emptyProjectHint={isSearchActive ? null : resolveEmptyProjectHint}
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
                    onToggleProjectsSection={handleToggleProjectsSection}
                    onToggleRecentSection={handleToggleRecentSection}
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
          <MobileBottomNav
            platform={platform}
            activeRoute={activeRoute}
            onOpenSettings={onOpenSettings}
            settingsButtonRef={mobileSettingsButtonRef}
            onLogout={onLogout}
            loggingOut={loggingOut}
          />
        ) : null}

        {/* 对齐 6072e9be6 features/sidebar/list.js:1666,1797：会话右键菜单固定 224px 宽，项目右键菜单采用 112px 紧凑自适应宽。 */}
        <ContextMenu
          open={contextMenuOpen}
          anchorPoint={contextMenuTarget?.point ?? null}
          items={contextMenuItems}
          width={contextMenuTarget?.kind === "thread" ? 224 : undefined}
          minWidth={contextMenuTarget?.kind === "project" ? COMPACT_CONTEXT_MENU_MIN_WIDTH : undefined}
          restoreFocusOnClose={contextMenuTarget?.restoreFocusOnClose}
          restoreFocusTarget={contextMenuTarget?.restoreFocusTarget ?? null}
          onOpenChange={nextOpen => {
            setContextMenuOpen(nextOpen);
            if (!nextOpen) {
              menuAnchorSnapshotRef.current = null;
              setContextMenuTarget(null);
            }
          }}
          isDesktopClient={platform === "desktop"}
          isAndroidContainer={platform === "android"}
          ariaLabel={contextMenuAriaLabel}
        />

        {onSubmitRenameThread ? (
          // 按 6072e9be6 恢复（LP-0399）：旧位置 assets/harness/channels.js:532 & features/sidebar/actions.js:612,675,738；
          // 透传全局在线态，离线时禁用重命名保存与自动命名按钮并在提交时拦截报错。
          <SidebarRenameDialog
            open={Boolean(renameTarget)}
            thread={renameTarget}
            readOnly={readOnly}
            online={anyBackendConnected !== false}
            deletionLocked={renameTarget ? Boolean(getThreadDeletion(renameTarget.id) && getThreadDeletion(renameTarget.id)?.state !== "deleted") : false}
            canAutoName={canAutoNameThread}
            authScope={effectiveScope}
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
