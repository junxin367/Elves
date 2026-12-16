import { create, type StoreApi, type UseBoundStore } from "zustand";
import { normalizeUnixTimestampMs } from "../../../../assets/harness/format.js";
import { threadDeletionKey as protocolThreadDeletionKey } from "../protocol/sidebar/deletion-state";
import {
  isRecentPriorityPendingState as protocolIsRecentPriorityPendingState,
  parsePersistedPriorityStatusOrder as protocolParsePersistedPriorityStatusOrder,
  recentPriorityOrderStorageKey as protocolRecentPriorityOrderStorageKey,
  reconcileRecentPriorityStatusState as protocolReconcileRecentPriorityStatusState,
} from "../protocol/sidebar/list";
import {
  clientUnreadThreadCount as protocolClientUnreadThreadCount,
  sidebarRecentDateGroups as protocolSidebarRecentDateGroups,
} from "../protocol/sidebar/list-state";
import { SIDEBAR_SEARCH_AUTO_CLOSE_DELAY_MS } from "../protocol/sidebar/search-auto-close";
import {
  OWNERSHIP_RETRY_DELAY_MS as PROTOCOL_OWNERSHIP_RETRY_DELAY_MS,
  createSelectedThreadReconciler as protocolCreateSelectedThreadReconciler,
} from "../protocol/sidebar/selected-thread-reconcile";
import { PENDING_DELETION_POLL_DELAYS, deletionMessage as protocolDeletionMessage } from "../protocol/sidebar/thread-deletion";
import {
  type InstanceFilterValue,
  type PrioritySortMode,
  type SharedSidebarMode,
  type SidebarProjectEntry,
  type SidebarSearchAutoCloseMachine,
  type SidebarSearchAutoCloseOptions,
  type SidebarSortOrder,
  type SidebarThreadEntry,
  type SidebarViewMode,
  type ThreadDeletionRecord,
  type ThreadDeletionState,
  createSidebarSearchAutoCloseMachine,
  normalizeInstanceFilter,
  sidebarRecencyTimestamp,
} from "../workspace/shell/shellModel";
import type { WorkspaceInstanceSummary } from "./sessionStore";

/* ============================================================================
 * 1. 常量与纯函数基线（1:1 对齐 assets/harness/features/sidebar/* 语义）
 * ========================================================================== */

/** 最近视图默认展示条数与单次增量步长（每次点击「显示更多会话」增量 +40） */
export const DEFAULT_RECENT_LIMIT = 40;
export const RECENT_LIMIT_STEP = 40;

/** 项目视图单组默认展示条数与合法档位（与旧基线 appearance.projectThreadLimit 对齐） */
export const DEFAULT_PROJECT_THREAD_LIMIT = 5;
export const ALLOWED_PROJECT_THREAD_LIMITS = Object.freeze([5, 10, 20, 50] as const);

/** 优先事项「状态优先」排序持久化前缀与上限 */
export const PRIORITY_STATUS_SORT_STORAGE_PREFIX = "elves-priority-status-order-v1:";
export const PRIORITY_STATUS_SORT_MAX_IDS = 4096;
export const PRIORITY_MAX_CLEAR_IDS = 4096;

/**
 * 用户要求「状态优先」下沉延迟保护常量（对齐 list.js:648-656）：
 * - 切离无草稿当前会话保留 4000ms 短缓冲；
 * - 切离含未发送草稿的当前会话延长至 10000ms；
 * - 非当前会话从待处理变为已消除保留 3000ms 防抖宽限；
 * - 仅因弹层菜单展开阻断下沉时按 250ms 轻量复查。
 */
export const PRIORITY_DEMOTION_LEAVE_DELAY_MS = 4_000;
export const PRIORITY_DEMOTION_DRAFT_LEAVE_DELAY_MS = 10_000;
export const PRIORITY_DEMOTION_IDLE_GRACE_MS = 3_000;
export const PRIORITY_DEMOTION_POPUP_RECHECK_MS = 250;

/** 三端主会话已读 5000ms 防重复刷新抑制窗口（对齐 list-state.js:59-78） */
export const SIDEBAR_READ_SUPPRESSION_WINDOW_MS = 5_000;

/** 并发更新导致 recentPriorityClearableComplete=false 时的有界退避重试序列（ms） */
export const PRIORITY_CLEARABLE_BACKOFF_DELAYS_MS = Object.freeze([600, 1_500, 3_000] as const);

/** 40s 删除请求转 pending 后核对原回执的退避轮询序列（直接引用 `protocol/sidebar/thread-deletion.ts::PENDING_DELETION_POLL_DELAYS`） */
export const PENDING_DELETION_POLL_DELAYS_MS: readonly number[] = Object.freeze([...PENDING_DELETION_POLL_DELAYS]);

/** 选中会话外部占用持续不一致时，距上一次补读至少间隔 3000ms 才允许再补读最后 1 次（直接引用 `protocol/sidebar/selected-thread-reconcile.ts::OWNERSHIP_RETRY_DELAY_MS`） */
export const OWNERSHIP_RETRY_DELAY_MS: number = PROTOCOL_OWNERSHIP_RETRY_DELAY_MS;

/** 会话删除事务 sessionStorage 键名 */
export const THREAD_DELETION_STORAGE_KEY = "elves-thread-deletions";

export interface StorageLike {
  readonly getItem: (key: string) => string | null;
  readonly setItem: (key: string, value: string) => void;
  readonly removeItem?: (key: string) => void;
}

export interface SidebarStoreClockOptions {
  readonly now?: () => number;
  readonly setTimer?: (callback: () => void, ms: number) => unknown;
  readonly clearTimer?: (timerId: unknown) => void;
  readonly localStorage?: StorageLike | null;
  readonly sessionStorage?: StorageLike | null;
}

function resolveBrowserStorage(kind: "localStorage" | "sessionStorage", custom?: StorageLike | null): StorageLike | null {
  if (custom !== undefined) return custom;
  try {
    const candidate = globalThis[kind];
    if (candidate && typeof candidate.getItem === "function" && typeof candidate.setItem === "function") {
      return candidate;
    }
  } catch {
    // 严格隐私模式或受限 WebView 访问 storage getter 本身可能抛 SecurityError
    return null;
  }
  return null;
}

/* ============================================================================
 * 2. 双视图模式与共享偏好映射（sharedSettings.sidebar.mode）
 * ========================================================================== */

export interface SharedSidebarPreferences {
  readonly mode?: SharedSidebarMode | SidebarViewMode | string | null;
  readonly chats?: SidebarSortOrder | string | null;
  readonly projects?: SidebarSortOrder | string | null;
  readonly pinned?: SidebarSortOrder | string | null;
  readonly showPinned?: boolean;
  readonly prioritySort?: PrioritySortMode | string | null;
}

/** 将共享设置 `sharedSettings.sidebar.mode`（"project" | "list"）归一化为 Store 视图模式（"projects" | "recent"）。 */
export function fromSharedSidebarMode(raw: unknown, fallback: SidebarViewMode = "projects"): SidebarViewMode {
  if (raw === "list" || raw === "recent") return "recent";
  if (raw === "project" || raw === "projects") return "projects";
  return fallback;
}

/** 将 Store 视图模式（"projects" | "recent"）转换为共享设置协议字段（"project" | "list"）。 */
export function toSharedSidebarMode(mode: SidebarViewMode): SharedSidebarMode {
  return mode === "recent" ? "list" : "project";
}

function normalizeSortOrder(raw: unknown, fallback: SidebarSortOrder = "updated_at"): SidebarSortOrder {
  return raw === "manual" || raw === "updated_at" ? raw : fallback;
}

function normalizeProjectThreadLimit(raw: unknown): number {
  const num = Number(raw);
  return ALLOWED_PROJECT_THREAD_LIMITS.includes(num as 5 | 10 | 20 | 50) ? num : DEFAULT_PROJECT_THREAD_LIMIT;
}

/* ============================================================================
 * 3. 最近视图日期分组（支持旧基线日历分组与 4 档粗粒度分组）
 * ========================================================================== */

export type SidebarDateGroupStrategy = "calendar" | "coarse";

export interface SidebarDateGroup<T extends SidebarThreadEntry = SidebarThreadEntry> {
  readonly key: string;
  readonly label: string;
  readonly items: readonly T[];
}

/**
 * 最近视图日期分组：
 * - 默认 `strategy = "calendar"` 严格对齐旧基线 `list-state.js` 用户要求：
 *   今天 / 昨天 / 前天 / 近四个星期日历日 / 历史（固定顺序，排序基准优先使用原生 `recencyAt`）；
 * - 可选 `strategy = "coarse"` 按 今日 / 昨日 / 近 7 天 / 更早 4 档分组。
 */
export function groupRecentThreadsByDate<T extends SidebarThreadEntry>(
  items: readonly T[],
  nowMs: number = Date.now(),
  options: { readonly strategy?: SidebarDateGroupStrategy } = {},
): readonly SidebarDateGroup<T>[] {
  const strategy = options.strategy ?? "calendar";
  const today = new Date(nowMs);
  today.setHours(0, 0, 0, 0);
  const todayStart = today.getTime();

  if (strategy === "coarse") {
    const yesterdayDate = new Date(today);
    yesterdayDate.setDate(yesterdayDate.getDate() - 1);
    const yesterdayStart = yesterdayDate.getTime();

    const sevenDaysDate = new Date(today);
    sevenDaysDate.setDate(sevenDaysDate.getDate() - 6);
    const sevenDaysStart = sevenDaysDate.getTime();

    const todayItems: T[] = [];
    const yesterdayItems: T[] = [];
    const last7Items: T[] = [];
    const earlierItems: T[] = [];

    for (const item of items) {
      const ts = sidebarRecencyTimestamp(item);
      if (ts >= todayStart) todayItems.push(item);
      else if (ts >= yesterdayStart) yesterdayItems.push(item);
      else if (ts >= sevenDaysStart) last7Items.push(item);
      else earlierItems.push(item);
    }

    return [
      { key: "today", label: "今日", items: todayItems },
      { key: "yesterday", label: "昨日", items: yesterdayItems },
      { key: "last-7-days", label: "近 7 天", items: last7Items },
      { key: "earlier", label: "更早", items: earlierItems },
    ];
  }

  // 默认 strategy = "calendar" 直接委托原样迁移真源 `protocol/sidebar/list-state.ts::sidebarRecentDateGroups`。
  return protocolSidebarRecentDateGroups(items, nowMs) as readonly SidebarDateGroup<T>[];
}

/* ============================================================================
 * 4. 优先事项状态排序、并发防闪灰锁与悬停/按压延迟下沉保护
 * ========================================================================== */

export interface PriorityStatusOrderRecord {
  readonly order: readonly string[];
  readonly pending: Readonly<Record<string, boolean>>;
}

export interface PriorityDemotionEntry {
  readonly mode: "focus-hold" | "grace";
  readonly dueAt: number | null;
}

export interface PriorityDemotionState {
  readonly scope: string | null;
  readonly entries: Readonly<Record<string, PriorityDemotionEntry>>;
  readonly hoveringPriorityArea: boolean;
  readonly pressingSidebar: boolean;
  readonly popupOpenInSidebar: boolean;
  readonly demotionTick: number;
}

export interface PriorityClearableSnapshot {
  readonly priorityEpoch?: string | null;
  readonly priorityRevision?: number | null;
  readonly recentPriorityIds?: readonly string[];
  readonly recentPriorityClearableIds?: readonly string[];
  readonly recentPriorityClearableComplete?: boolean;
  readonly complete?: boolean;
  readonly sideThreadsComplete?: boolean;
  readonly recent?: readonly SidebarThreadEntry[];
  readonly pinnedThreads?: readonly SidebarThreadEntry[];
}

export interface PriorityClearReceiptResult {
  readonly removed?: number;
  readonly removedIds?: readonly string[];
  readonly recentPriorityIds?: readonly string[];
  readonly priorityRevision?: number | null;
  readonly priorityEpoch?: string | null;
}

/**
 * 判定会话在「状态优先」下是否属于待处理状态层：
 * 直接委托原样迁移真源 `protocol/sidebar/list.ts::isRecentPriorityPendingState`。
 */
export function isRecentPriorityPendingState(item: SidebarThreadEntry | null | undefined): boolean {
  if (!item) return false;
  const normalized = typeof item.hasUnreadTurn === "boolean" || typeof item.unread !== "boolean" ? item : { ...item, hasUnreadTurn: item.unread };
  return Boolean(protocolIsRecentPriorityPendingState(normalized));
}

function isClaudeOrAntigravityThread(item: Pick<SidebarThreadEntry, "id" | "backend">): boolean {
  if (item.backend === "claude" || item.backend === "antigravity") return true;
  return /^claude-/i.test(item.id) || /^antigravity-/i.test(item.id);
}

/**
 * 并发防闪灰锁（对齐 list.js:407-440）：
 * 当并发执行会话推进 priorityRevision 导致服务端返回 recentPriorityClearableComplete=false 时，
 * 在同 priorityEpoch 下保留旧快照中仍留在优先事项且已核验非待处理的清除资格，避免已下沉会话「移出分组」瞬时闪灰。
 */
export function preserveClearableIdsOnConcurrentUpdate(
  prev: PriorityClearableSnapshot | null | undefined,
  next: PriorityClearableSnapshot,
  freshReturnedIds: ReadonlySet<string> | null = null,
): readonly string[] {
  const baseClearable = Array.isArray(next.recentPriorityClearableIds) ? [...next.recentPriorityClearableIds] : [];
  if (
    next.recentPriorityClearableComplete !== false ||
    !prev ||
    !Array.isArray(prev.recentPriorityClearableIds) ||
    prev.recentPriorityClearableIds.length === 0 ||
    !Array.isArray(next.recentPriorityIds)
  ) {
    return baseClearable;
  }

  const prevEpoch = typeof prev.priorityEpoch === "string" && prev.priorityEpoch ? prev.priorityEpoch : null;
  const nextEpoch = typeof next.priorityEpoch === "string" && next.priorityEpoch ? next.priorityEpoch : null;
  if (prevEpoch !== nextEpoch) return baseClearable;

  const nextPrioritySet = new Set(next.recentPriorityIds);
  const nextThreadsById = new Map<string, SidebarThreadEntry>();
  for (const item of [...(next.recent ?? []), ...(next.pinnedThreads ?? [])]) {
    if (item && typeof item.id === "string" && !nextThreadsById.has(item.id)) {
      nextThreadsById.set(item.id, item);
    }
  }

  const preserved = prev.recentPriorityClearableIds.filter(id => {
    if (!nextPrioritySet.has(id)) return false;
    if (freshReturnedIds && !freshReturnedIds.has(id)) return false;
    const item = nextThreadsById.get(id);
    if (!item || item.statusUnverified === true || item.requestsKnown === false) return false;
    if (!isClaudeOrAntigravityThread(item) && next.sideThreadsComplete === false) return false;
    return !isRecentPriorityPendingState(item);
  });

  if (preserved.length === 0) return baseClearable;
  return [...new Set([...baseClearable, ...preserved])];
}

/**
 * 优先事项「状态优先」防挤压排序演进：
 * 直接委托原样迁移真源 `protocol/sidebar/list.ts::reconcileRecentPriorityStatusState`。
 */
export function reconcileRecentPriorityStatusState(
  previous: PriorityStatusOrderRecord | null | undefined,
  baseIds: readonly string[],
  pendingById: ReadonlyMap<string, boolean>,
): PriorityStatusOrderRecord {
  const prevState = previous
    ? {
        order: [...previous.order],
        pending: new Map<string, boolean>(Object.entries(previous.pending)),
      }
    : null;
  const next = protocolReconcileRecentPriorityStatusState(prevState, [...baseIds], pendingById);
  const pending: Record<string, boolean> = {};
  for (const [id, isPending] of next.pending.entries()) {
    pending[id] = Boolean(isPending);
  }
  return { order: next.order, pending };
}

export function recentPriorityOrderStorageKey(scope: string | null | undefined): string | null {
  return protocolRecentPriorityOrderStorageKey(scope) ?? null;
}

export function parsePersistedPriorityStatusOrder(raw: string | null | undefined): (PriorityStatusOrderRecord & { readonly observedRaw: string }) | null {
  const parsed = protocolParsePersistedPriorityStatusOrder(raw);
  if (!parsed) return null;
  const pending: Record<string, boolean> = {};
  for (const [id, isPending] of parsed.pending.entries()) {
    pending[id] = Boolean(isPending);
  }
  return { order: parsed.order, pending, observedRaw: parsed.observedRaw };
}

export function projectRecentPriorityReadOnly(knownOrder: readonly string[] | null | undefined, baseIds: readonly string[]): readonly string[] {
  const uniqueBaseIds: string[] = [];
  const baseSet = new Set<string>();
  for (const id of baseIds) {
    if (typeof id !== "string" || !id || baseSet.has(id)) continue;
    baseSet.add(id);
    uniqueBaseIds.push(id);
  }
  if (!knownOrder || knownOrder.length === 0) return uniqueBaseIds;
  const placed = new Set<string>();
  const projected: string[] = [];
  for (const id of knownOrder) {
    if (baseSet.has(id) && !placed.has(id)) {
      placed.add(id);
      projected.push(id);
    }
  }
  for (const id of uniqueBaseIds) {
    if (!placed.has(id)) projected.push(id);
  }
  return projected;
}

/* ============================================================================
 * 5. 会话删除事务辅助（对齐 deletion-state.js + thread-deletion.js）
 * ========================================================================== */

const VALID_THREAD_ID_RE = /^[a-zA-Z0-9_-]{1,120}$/;
const VALID_RECEIPT_ID_RE = /^[a-zA-Z0-9-]{1,100}$/;

export function threadDeletionKey(threadId: string, deviceId: string = ""): string {
  return String(protocolThreadDeletionKey(threadId, deviceId));
}

/** 修正旧删除回执误用发送文案的历史缺陷：直接委托 `protocol/sidebar/thread-deletion.ts::deletionMessage`。 */
export function normalizeDeletionErrorMessage(message: string | null | undefined): string {
  const text = typeof message === "string" ? message : "";
  return String(protocolDeletionMessage(text));
}

export interface DeletionOutcomeInput {
  readonly ok?: boolean;
  readonly deleted?: boolean;
  readonly threadId?: string;
  readonly outcomeUnknown?: boolean;
  readonly operationState?: "pending" | "unknown" | "completed" | "failed" | string;
  readonly receiptState?: "pending" | "unknown" | "completed" | "failed" | string;
  readonly status?: string;
  readonly message?: string;
  readonly errorCode?: number;
}

export interface DeletionResolutionDecision {
  readonly nextState: ThreadDeletionState | "cleared";
  readonly nextPollDelayMs: number | null;
  readonly noticeMessage: string;
  readonly isErrorNotice: boolean;
}

/* ============================================================================
 * 6. 选中会话一致性复核（1:1 对齐 selected-thread-reconcile.js）
 * ========================================================================== */

export interface ReconcileSelectedThreadInput {
  readonly scope?: string | null;
  readonly id: string;
  readonly row: { readonly externalWriter?: boolean | null; readonly updatedAt?: number | null } | null;
  readonly thread: { readonly id: string; readonly externalWriter?: boolean | null } | null;
  readonly active?: boolean;
  readonly busy?: boolean;
  readonly contentReconcile?: boolean;
}

export interface ReconcileDecision {
  readonly needsReconcile: boolean;
  readonly reload: boolean;
  readonly reason: "" | "ownership" | "content";
}

export interface SelectedThreadReconciler {
  readonly evaluate: (input: ReconcileSelectedThreadInput) => ReconcileDecision;
  readonly reset: () => void;
}

/**
 * 当前主会话与侧栏列表行的一致性复核：
 * 直接委托原样迁移真源 `protocol/sidebar/selected-thread-reconcile.ts::createSelectedThreadReconciler`。
 */
export function createSelectedThreadReconciler(options: { readonly now?: () => number } = {}): SelectedThreadReconciler {
  const reconciler = protocolCreateSelectedThreadReconciler({ now: options.now });
  return {
    evaluate(input) {
      const result = reconciler.evaluate(input);
      return {
        needsReconcile: Boolean(result?.reload),
        reload: Boolean(result?.reload),
        reason: (result?.reason || "") as "" | "ownership" | "content",
      };
    },
    reset() {
      reconciler.reset();
    },
  };
}

/* ============================================================================
 * 7. 桌面未读角标汇总（1:1 对齐 list-state.js::clientUnreadThreadCount）
 * ========================================================================== */

export interface UnreadBadgeSnapshotInput {
  readonly recent?: readonly SidebarThreadEntry[];
  readonly pinnedThreads?: readonly SidebarThreadEntry[];
  readonly projects?: readonly SidebarProjectEntry[];
  readonly sideThreadIds?: readonly string[];
}

export function isMainSidebarThread(item: SidebarThreadEntry | null | undefined, sideIds?: ReadonlySet<string> | null): boolean {
  if (!item || !item.id) return false;
  if (item.archived === true) return false;
  if (sideIds?.has(item.id)) return false;
  if (item.parentThreadId && item.parentThreadId !== item.id) return false;
  if (item.threadSource === "subagent" || item.source?.subAgent || item.source?.subagent) return false;
  return true;
}

/**
 * 计算桌面任务栏未读角标总数：
 * 直接委托原样迁移真源 `protocol/sidebar/list-state.ts::clientUnreadThreadCount`。
 */
export function computeUnreadBadgeCount(
  snapshot: UnreadBadgeSnapshotInput | null | undefined,
  options: { readonly deletedIds?: ReadonlySet<string> | null } = {},
): number {
  if (!snapshot) return 0;
  const deletedIds = options.deletedIds ?? null;
  const normalizeItem = (item: SidebarThreadEntry) =>
    typeof item.hasUnreadTurn === "boolean" || typeof item.unread !== "boolean" ? item : { ...item, hasUnreadTurn: item.unread };
  const filterItems = (list?: readonly SidebarThreadEntry[]) => (list ?? []).filter(item => !deletedIds?.has(item.id)).map(normalizeItem);
  return Number(
    protocolClientUnreadThreadCount({
      sideThreadIds: snapshot.sideThreadIds ?? [],
      recent: filterItems(snapshot.recent),
      pinnedThreads: filterItems(snapshot.pinnedThreads),
      projects: (snapshot.projects ?? []).map(project => ({
        ...project,
        threads: filterItems(project.threads),
      })),
    }),
  );
}

/* ============================================================================
 * 8. 最近视图完整投影纯函数（供 WorkspaceSidebar 与单测复用）
 * ========================================================================== */

export interface PrepareRecentSidebarViewParams {
  readonly groups: readonly SidebarProjectEntry[];
  readonly recentThreads?: readonly SidebarThreadEntry[];
  readonly pinnedThreads?: readonly SidebarThreadEntry[];
  readonly instances?: readonly WorkspaceInstanceSummary[];
  readonly instanceFilter?: InstanceFilterValue;
  readonly query?: string;
  readonly recentPriorityIds?: readonly string[];
  readonly recentPriorityClearableIds?: readonly string[];
  readonly orderedPriorityIds?: readonly string[];
  readonly protectedPriorityIds?: ReadonlySet<string>;
  readonly showPinned?: boolean;
  readonly recentLimit?: number;
  readonly nextCursor?: string | null;
  readonly hasMore?: boolean;
  readonly deletedThreadIds?: ReadonlySet<string>;
  readonly sideThreadIds?: ReadonlySet<string>;
  readonly nowMs?: number;
  readonly dateGroupStrategy?: SidebarDateGroupStrategy;
}

export interface PreparedRecentSidebarView {
  readonly priorityThreads: readonly SidebarThreadEntry[];
  readonly pinnedThreads: readonly SidebarThreadEntry[];
  readonly dateGroups: readonly SidebarDateGroup<SidebarThreadEntry>[];
  readonly clearablePriorityIds: readonly string[];
  readonly hasActiveFilter: boolean;
  readonly hasMoreLocalRecent: boolean;
  readonly hasMoreServer: boolean;
  readonly totalDatedCount: number;
  readonly visibleDatedCount: number;
  readonly projectNameById: ReadonlyMap<string, string>;
}

function matchesSearchInRecent(normalizedQuery: string, item: SidebarThreadEntry, projectNameById: ReadonlyMap<string, string>): boolean {
  if (!normalizedQuery) return true;
  const haystack =
    `${item.title ?? ""} ${projectNameById.get(item.projectId ?? "") ?? ""} ${item.cwd ?? ""} ${(item.roots ?? []).join(" ")} ${item.id} ${item.nativeId ?? ""}`
      .toLowerCase()
      .replace(/[\\/]+/g, " ");
  return haystack.includes(normalizedQuery);
}

/**
 * 投影最近视图（`viewMode === "recent"`）全部区块：
 * 1. 「优先事项」（按加入顺序或状态优先序排列，计算可清除已读 ID 并扣除状态优先保护期条目）；
 * 2. 可选「置顶」（`showPinned === true` 时显示于优先事项下方、日期分组上方，并从日期分组去重）；
 * 3. 日期分组（按原生 `recencyAt` 降序，支持 `recentLimit` 本地分页 +40 与 `nextCursor` 服务端分页）。
 */
export function prepareRecentSidebarView(params: PrepareRecentSidebarViewParams): PreparedRecentSidebarView {
  const {
    groups,
    recentThreads,
    pinnedThreads = [],
    instances,
    instanceFilter = "all",
    query = "",
    recentPriorityIds,
    recentPriorityClearableIds = [],
    orderedPriorityIds,
    protectedPriorityIds,
    showPinned = false,
    recentLimit = DEFAULT_RECENT_LIMIT,
    nextCursor = null,
    hasMore = false,
    deletedThreadIds,
    sideThreadIds,
    nowMs = Date.now(),
    dateGroupStrategy = "calendar",
  } = params;

  const projectNameById = new Map<string, string>();
  const projectInstanceById = new Map<string, string>();
  for (const project of groups) {
    const label = project.name?.trim() || project.path?.trim() || project.cwd?.trim() || project.id;
    projectNameById.set(project.id, label);
    if (project.instanceId) projectInstanceById.set(project.id, project.instanceId);
  }

  const enabledInstanceIds = instances && instances.length > 0 ? new Set(instances.filter(item => item.enabled !== false).map(item => item.id)) : null;
  const normalizedFilter = normalizeInstanceFilter(instanceFilter, instances);
  const selectedInstanceIds = normalizedFilter === "all" ? null : new Set(normalizedFilter);
  const normalizedQuery = query
    .trim()
    .toLowerCase()
    .replace(/[\\/]+/g, " ");
  const hasActiveFilter = normalizedQuery.length > 0 || selectedInstanceIds !== null;

  const isVisibleByInstance = (item: SidebarThreadEntry): boolean => {
    const instanceId = item.instanceId ?? (item.projectId ? projectInstanceById.get(item.projectId) : undefined);
    if (enabledInstanceIds !== null && instanceId && !enabledInstanceIds.has(instanceId)) return false;
    if (selectedInstanceIds !== null) {
      if (!instanceId || !selectedInstanceIds.has(instanceId)) return false;
    }
    return true;
  };

  // 合并来源：优先使用显式 recentThreads + pinnedThreads，缺失时自动从 groups 聚合
  const sourceThreads: SidebarThreadEntry[] = recentThreads
    ? [...recentThreads, ...pinnedThreads]
    : [
        ...groups.flatMap(g => (g.threads ?? []).map(t => (t.projectId ? t : { ...t, projectId: g.id, instanceId: t.instanceId ?? g.instanceId }))),
        ...pinnedThreads,
      ];

  const mergedRecent: SidebarThreadEntry[] = [];
  const mergedById = new Map<string, SidebarThreadEntry>();
  const pinnedIdSet = new Set<string>();

  for (const item of pinnedThreads) {
    if (item?.id) pinnedIdSet.add(item.id);
  }
  for (const item of sourceThreads) {
    if (!isMainSidebarThread(item, sideThreadIds)) continue;
    if (deletedThreadIds?.has(item.id)) continue;
    if (item.pinned === true) pinnedIdSet.add(item.id);
    if (!mergedById.has(item.id)) {
      mergedById.set(item.id, item);
      mergedRecent.push(item);
    }
  }

  const basePriorityIds =
    Array.isArray(recentPriorityIds) && recentPriorityIds.length > 0
      ? [...new Set(recentPriorityIds)]
      : recentPriorityIds
        ? []
        : mergedRecent.filter(item => isRecentPriorityPendingState(item)).map(item => item.id);

  const effectiveOrderedPriorityIds = orderedPriorityIds && orderedPriorityIds.length > 0 ? orderedPriorityIds : basePriorityIds;
  const priorityIdSet = new Set(basePriorityIds);

  const sortByRecencyDesc = (list: readonly SidebarThreadEntry[]): SidebarThreadEntry[] =>
    [...list].sort(
      (left, right) =>
        sidebarRecencyTimestamp(right) - sidebarRecencyTimestamp(left) ||
        normalizeUnixTimestampMs(right.createdAt, 0) - normalizeUnixTimestampMs(left.createdAt, 0) ||
        left.id.localeCompare(right.id),
    );

  const filteredRecent = sortByRecencyDesc(
    mergedRecent.filter(item => isVisibleByInstance(item) && matchesSearchInRecent(normalizedQuery, item, projectNameById)),
  );
  const filteredById = new Map(filteredRecent.map(item => [item.id, item]));

  const priorityList: SidebarThreadEntry[] = [];
  for (const id of effectiveOrderedPriorityIds) {
    const matched = filteredById.get(id);
    if (matched) priorityList.push(matched);
  }

  const knownClearable = new Set(recentPriorityClearableIds);
  const clearablePriorityIds = mergedRecent
    .filter(item => priorityIdSet.has(item.id) && knownClearable.has(item.id) && !isRecentPriorityPendingState(item) && !protectedPriorityIds?.has(item.id))
    .map(item => item.id);

  const visiblePinnedThreads = showPinned
    ? sortByRecencyDesc(
        mergedRecent.filter(item => pinnedIdSet.has(item.id) && isVisibleByInstance(item) && matchesSearchInRecent(normalizedQuery, item, projectNameById)),
      )
    : [];

  // 置顶分组开启时不在日期分组重复显示；优先事项条目也不在日期分组重复显示
  const datedAll = filteredRecent.filter(item => !priorityIdSet.has(item.id) && (!showPinned || !pinnedIdSet.has(item.id)));
  const visibleDated = normalizedQuery.length > 0 ? datedAll : datedAll.slice(0, Math.max(1, recentLimit));
  const dateGroups = groupRecentThreadsByDate(visibleDated, nowMs, { strategy: dateGroupStrategy }).filter(group => group.items.length > 0);

  return {
    priorityThreads: priorityList,
    pinnedThreads: visiblePinnedThreads,
    dateGroups,
    clearablePriorityIds,
    hasActiveFilter,
    hasMoreLocalRecent: normalizedQuery.length === 0 && visibleDated.length < datedAll.length,
    hasMoreServer: Boolean(nextCursor || hasMore),
    totalDatedCount: datedAll.length,
    visibleDatedCount: visibleDated.length,
    projectNameById,
  };
}

/* ============================================================================
 * 9. Zustand 5 SidebarStore 状态契约与工厂实现
 * ========================================================================== */

export interface ReadRefreshSuppressionEntry {
  readonly token: number;
  readonly expiresAt: number;
}

export interface PendingSharedTargets {
  readonly scope: string;
  readonly epoch: string;
  readonly prioritySort: PrioritySortMode | null;
  readonly showPinned: boolean | null;
  readonly prioritySortToken: number;
  readonly showPinnedToken: number;
}

export interface ReconcileSignal {
  readonly threadId: string;
  readonly reason: "ownership" | "content";
  readonly detectedAt: number;
}

export interface SidebarStoreState {
  /* ---- 作用域与双视图偏好 ---- */
  scope: string;
  viewMode: SidebarViewMode;
  chatsSort: SidebarSortOrder;
  projectsSort: SidebarSortOrder;
  pinnedSort: SidebarSortOrder;
  showPinned: boolean;
  prioritySort: PrioritySortMode;
  sharedPreferencesReady: boolean;
  sharedPreferencesEpoch: string;
  sharedPreferencesError: string | null;
  pendingTargets: PendingSharedTargets;

  /* ---- 筛选、搜索、折叠与分页 ---- */
  instanceFilter: InstanceFilterValue;
  searchOpen: boolean;
  searchQuery: string;
  collapsedProjectIds: ReadonlyArray<string>;
  collapsedSectionIds: ReadonlyArray<string>;
  nextCursor: string | null;
  hasMore: boolean;
  loadingMore: boolean;
  recentLimit: number;
  projectThreadLimit: number;
  expandedProjectLimits: Readonly<Record<string, number>>;

  /* ---- 优先事项（list:priority）与状态优先下沉保护 ---- */
  recentPriorityIds: ReadonlyArray<string>;
  recentPriorityClearableIds: ReadonlyArray<string>;
  recentPriorityClearableComplete: boolean;
  priorityEpoch: string | null;
  priorityRevision: number | null;
  priorityClearingScope: string | null;
  priorityStatusOrder: PriorityStatusOrderRecord | null;
  priorityDemotionState: PriorityDemotionState;
  priorityRefreshSuppressions: Readonly<Record<string, number>>;

  /* ---- 会话删除事务状态机 ---- */
  deletions: Readonly<Record<string, ThreadDeletionRecord>>;
  deletionCheckingKeys: ReadonlyArray<string>;

  /* ---- 选中会话一致性复核信号 ---- */
  lastReconcileSignal: ReconcileSignal | null;

  /* ---- 未读角标、5s 已读刷新抑制与 OPT-017 手动未读保护 ---- */
  unreadBadgeCount: number;
  readRefreshSuppressions: Readonly<Record<string, ReadRefreshSuppressionEntry>>;
  deferredReadRefreshIds: ReadonlyArray<string>;
  manualUnreadHolds: ReadonlyArray<string>;
  unreadPendingIds: ReadonlyArray<string>;

  /* ---- 版本号 ---- */
  revision: number;

  /* ---- Actions: 作用域与视图偏好 ---- */
  setScope: (scope: string) => void;
  syncSharedPreferences: (params: {
    readonly scope: string;
    readonly epoch?: string;
    readonly ready?: boolean;
    readonly error?: string | null;
    readonly sidebar?: SharedSidebarPreferences | null;
  }) => void;
  setViewMode: (mode: SidebarViewMode) => void;
  toggleViewMode: () => SidebarViewMode;
  setShowPinned: (show: boolean) => void;
  toggleShowPinned: () => boolean;
  setPrioritySort: (sort: PrioritySortMode, options?: { readonly authoritative?: boolean }) => void;
  beginPendingPrioritySort: (target: PrioritySortMode) => number | null;
  clearPendingPrioritySort: (token: number) => void;
  hasPendingPrioritySort: () => boolean;
  beginPendingShowPinned: (target: boolean) => number | null;
  clearPendingShowPinned: (token: number) => void;

  /* ---- Actions: 搜索、筛选、折叠与分页 ---- */
  setInstanceFilter: (filter: InstanceFilterValue) => void;
  setSearchOpen: (open: boolean) => void;
  setSearchQuery: (query: string) => void;
  closeSearchIfEmpty: () => boolean;
  toggleProjectCollapsed: (projectId: string, nextCollapsed?: boolean) => boolean;
  toggleSectionCollapsed: (sectionKey: string, nextCollapsed?: boolean) => boolean;
  setPagination: (patch: { readonly nextCursor?: string | null; readonly hasMore?: boolean; readonly loadingMore?: boolean }) => void;
  setLoadingMore: (loading: boolean) => void;
  expandRecentLimit: (step?: number) => number;
  resetRecentLimit: () => void;
  setProjectThreadLimit: (limit: number) => void;
  expandProjectLimit: (projectId: string, totalAvailable?: number, step?: number) => number;
  collapseProjectLimit: (projectId: string) => void;
  resetExpandedProjectLimits: () => void;

  /* ---- Actions: 优先事项与状态优先下沉保护 ---- */
  syncPrioritySnapshot: (snapshot: PriorityClearableSnapshot, freshReturnedIds?: ReadonlySet<string> | null) => void;
  setPriorityClearingScope: (scope: string | null) => void;
  applyPriorityClearResult: (
    result: PriorityClearReceiptResult,
    submittedCount?: number,
  ) => { readonly applied: boolean; readonly needsBackgroundRefresh: boolean };
  removeFromPriorityLocally: (threadIds: readonly string[]) => void;
  registerPriorityRefreshSuppression: (key: string, ttlMs?: number) => void;
  isPriorityRefreshSuppressed: (key: string) => boolean;
  evaluatePriorityStatusOrder: (params: {
    readonly baseIds: readonly string[];
    readonly pendingById: ReadonlyMap<string, boolean>;
    readonly focusedThreadId?: string | null;
    readonly hasUnsentDraft?: (threadId: string) => boolean;
    readonly readOnlyProjection?: boolean;
    readonly onDemotionSettled?: (demotedIds: readonly string[]) => void;
  }) => {
    readonly order: readonly string[];
    readonly effectivePending: ReadonlyMap<string, boolean>;
    readonly demotedIds: ReadonlySet<string>;
    readonly protectedIds: ReadonlySet<string>;
  };
  setPriorityHovering: (hovering: boolean, pointerType?: string) => void;
  setSidebarPressing: (pressing: boolean) => void;
  setSidebarPopupOpen: (open: boolean) => void;
  isPriorityDemotionBlocked: () => boolean;
  hasExpiredPriorityDemotion: (nowMs?: number) => boolean;
  isThreadProtectedFromPriorityClear: (threadId: string, item?: SidebarThreadEntry | null) => boolean;
  resetPriorityStatusOrder: (authoritative?: boolean) => void;

  /* ---- Actions: 会话删除事务状态机 ---- */
  restoreDeletionsFromStorage: () => void;
  beginDeletionConfirm: (threadId: string, title: string, receiptId: string, deviceId?: string) => ThreadDeletionRecord | null;
  cancelDeletionConfirm: (threadId: string, deviceId?: string) => void;
  markDeletionSubmitting: (threadId: string, deviceId?: string, options?: { readonly requiredStorage?: boolean }) => ThreadDeletionRecord | null;
  resolveDeletionOutcome: (threadId: string, outcome: DeletionOutcomeInput, deviceId?: string) => DeletionResolutionDecision;
  setDeletionChecking: (threadId: string, checking: boolean, deviceId?: string) => void;
  clearDeletionRecord: (threadId: string, deviceId?: string) => void;
  getThreadDeletion: (threadId: string, deviceId?: string) => ThreadDeletionRecord | null;
  isThreadDeletionLocked: (threadId: string, deviceId?: string) => boolean;
  isThreadDeleted: (threadId: string, deviceId?: string) => boolean;
  isThreadDeletionChecking: (threadId: string, deviceId?: string) => boolean;
  schedulePendingDeletionPoll: (threadId: string, onCheck: (record: ThreadDeletionRecord, attempt: number) => void, deviceId?: string) => number | null;
  clearDeletionPoll: (threadId: string, deviceId?: string) => void;
  clearAllDeletionPolls: () => void;

  /* ---- Actions: 选中会话一致性复核 ---- */
  evaluateSelectedThreadReconcile: (input: ReconcileSelectedThreadInput) => ReconcileDecision;
  acknowledgeReconcileSignal: () => void;
  resetSelectedThreadReconciler: () => void;

  /* ---- Actions: 未读角标、5s 已读抑制与 OPT-017 ---- */
  updateUnreadBadgeFromSnapshot: (snapshot: UnreadBadgeSnapshotInput | null | undefined) => number;
  beginReadRefreshSuppression: (
    threadId: string,
    options?: {
      readonly isCurrentScope?: () => boolean;
      readonly onDeferredReload?: () => void;
    },
  ) => number;
  cancelReadRefreshSuppression: (threadId: string, token?: number | null) => void;
  markDeferredPriorityReadRefresh: (threadId: string, token: number) => void;
  isReadRefreshSuppressed: (threadId: string) => boolean;
  applyReadRefreshSuppressions: <T extends SidebarThreadEntry>(items: readonly T[]) => T[];
  holdManualUnread: (threadId: string, scope?: string) => void;
  clearManualUnreadHold: (threadId: string, scope?: string) => void;
  isManualUnreadHeld: (threadId: string, scope?: string) => boolean;
  clearAllManualUnreadHolds: () => void;
  setThreadUnreadPending: (threadId: string, pending: boolean) => void;

  /* ---- 生命周期清理 ---- */
  dispose: () => void;
  reset: () => void;
}

export type SidebarStoreHook = UseBoundStore<StoreApi<SidebarStoreState>>;

function createInitialDemotionState(): PriorityDemotionState {
  return {
    scope: null,
    entries: {},
    hoveringPriorityArea: false,
    pressingSidebar: false,
    popupOpenInSidebar: false,
    demotionTick: 0,
  };
}

function createInitialPendingTargets(): PendingSharedTargets {
  return {
    scope: "",
    epoch: "",
    prioritySort: null,
    showPinned: null,
    prioritySortToken: 0,
    showPinnedToken: 0,
  };
}

/**
 * 创建独立的零 DOM Zustand 5 SidebarStore 实例（既供 React 工作区订阅，也支持 Node 单元测试注入假时钟隔离验证）。
 */
export function createSidebarStore(options: SidebarStoreClockOptions = {}): SidebarStoreHook {
  const now = options.now ?? (() => Date.now());
  const setTimer = options.setTimer ?? ((cb: () => void, ms: number) => setTimeout(cb, ms));
  const clearTimer = options.clearTimer ?? ((id: unknown) => clearTimeout(id as ReturnType<typeof setTimeout>));

  const getLocalStorage = () => resolveBrowserStorage("localStorage", options.localStorage);
  const getSessionStorage = () => resolveBrowserStorage("sessionStorage", options.sessionStorage);

  // 运行时定时器句柄表（独立于 Zustand 不可变状态快照，避免不可序列化对象进入 state）
  const demotionTimers = new Map<string, unknown>();
  let popupRecheckTimer: unknown = null;
  const readSuppressionTimers = new Map<string, unknown>();
  let readSuppressionTokenSeq = 0;
  const deletionPollTimers = new Map<string, unknown>();
  let observedPriorityStorageRaw: string | null = null;
  const selectedReconciler = createSelectedThreadReconciler({ now });

  const clearDemotionTimers = () => {
    for (const timerId of demotionTimers.values()) clearTimer(timerId);
    demotionTimers.clear();
    if (popupRecheckTimer !== null) {
      clearTimer(popupRecheckTimer);
      popupRecheckTimer = null;
    }
  };

  const clearReadSuppressionTimers = () => {
    for (const timerId of readSuppressionTimers.values()) clearTimer(timerId);
    readSuppressionTimers.clear();
  };

  const clearAllDeletionPollTimers = () => {
    for (const timerId of deletionPollTimers.values()) clearTimer(timerId);
    deletionPollTimers.clear();
  };

  const persistDeletions = (deletions: Readonly<Record<string, ThreadDeletionRecord>>, required: boolean) => {
    const storage = getSessionStorage();
    if (!storage) {
      if (required) throw new Error("无法保存删除回执，会话未删除。请允许此网页使用浏览器会话存储。");
      return;
    }
    const serializable = Object.values(deletions).filter(item => item.state !== "confirming");
    try {
      storage.setItem(THREAD_DELETION_STORAGE_KEY, JSON.stringify(serializable));
    } catch {
      if (required) throw new Error("无法保存删除回执，会话未删除。请允许此网页使用浏览器会话存储。");
    }
  };

  const persistPriorityStatusOrder = (scope: string, orderRecord: PriorityStatusOrderRecord) => {
    const storage = getLocalStorage();
    const key = recentPriorityOrderStorageKey(scope);
    if (!storage || !key) return;
    const order = orderRecord.order.slice(0, PRIORITY_STATUS_SORT_MAX_IDS);
    const pending = order.filter(id => orderRecord.pending[id] === true);
    const serialized = JSON.stringify({ version: 1, order, pending });
    if (serialized === observedPriorityStorageRaw) return;
    try {
      storage.setItem(key, serialized);
      observedPriorityStorageRaw = serialized;
    } catch {
      // 忽略配额异常并保留原观察值，防止下一帧误判为跨页修改
    }
  };

  const clearPersistedPriorityOrder = (scope: string) => {
    const storage = getLocalStorage();
    const key = recentPriorityOrderStorageKey(scope);
    observedPriorityStorageRaw = null;
    if (!storage || !key || typeof storage.removeItem !== "function") return;
    try {
      storage.removeItem(key);
    } catch {
      // 忽略受限存储异常
    }
  };

  const createInitialState = () => ({
    scope: "",
    viewMode: "projects" as SidebarViewMode,
    chatsSort: "updated_at" as SidebarSortOrder,
    projectsSort: "updated_at" as SidebarSortOrder,
    pinnedSort: "updated_at" as SidebarSortOrder,
    showPinned: false,
    prioritySort: "default" as PrioritySortMode,
    sharedPreferencesReady: false,
    sharedPreferencesEpoch: "",
    sharedPreferencesError: null as string | null,
    pendingTargets: createInitialPendingTargets(),

    instanceFilter: "all" as InstanceFilterValue,
    searchOpen: false,
    searchQuery: "",
    collapsedProjectIds: [] as ReadonlyArray<string>,
    collapsedSectionIds: [] as ReadonlyArray<string>,
    nextCursor: null as string | null,
    hasMore: false,
    loadingMore: false,
    recentLimit: DEFAULT_RECENT_LIMIT,
    projectThreadLimit: DEFAULT_PROJECT_THREAD_LIMIT,
    expandedProjectLimits: {} as Readonly<Record<string, number>>,

    recentPriorityIds: [] as ReadonlyArray<string>,
    recentPriorityClearableIds: [] as ReadonlyArray<string>,
    recentPriorityClearableComplete: true,
    priorityEpoch: null as string | null,
    priorityRevision: null as number | null,
    priorityClearingScope: null as string | null,
    priorityStatusOrder: null as PriorityStatusOrderRecord | null,
    priorityDemotionState: createInitialDemotionState(),
    priorityRefreshSuppressions: {} as Readonly<Record<string, number>>,

    deletions: {} as Readonly<Record<string, ThreadDeletionRecord>>,
    deletionCheckingKeys: [] as ReadonlyArray<string>,

    lastReconcileSignal: null as ReconcileSignal | null,

    unreadBadgeCount: 0,
    readRefreshSuppressions: {} as Readonly<Record<string, ReadRefreshSuppressionEntry>>,
    deferredReadRefreshIds: [] as ReadonlyArray<string>,
    manualUnreadHolds: [] as ReadonlyArray<string>,
    unreadPendingIds: [] as ReadonlyArray<string>,

    revision: 0,
  });

  return create<SidebarStoreState>()((set, get) => {
    const resolveDevice = (explicitDeviceId?: string): string => (explicitDeviceId !== undefined ? explicitDeviceId : get().scope);

    const scheduleDemotionWakeup = (threadId: string, dueAt: number, currentNow: number) => {
      const existingTimer = demotionTimers.get(threadId);
      if (existingTimer !== undefined) clearTimer(existingTimer);
      const delay = Math.max(0, dueAt - currentNow);
      const timerId = setTimer(() => {
        demotionTimers.delete(threadId);
        const state = get();
        if (state.prioritySort !== "status") return;
        if (!state.hasExpiredPriorityDemotion(now())) return;
        if (state.isPriorityDemotionBlocked()) {
          const demotion = state.priorityDemotionState;
          if (!demotion.pressingSidebar && !demotion.hoveringPriorityArea && popupRecheckTimer === null) {
            popupRecheckTimer = setTimer(() => {
              popupRecheckTimer = null;
              const live = get();
              if (live.prioritySort === "status" && live.hasExpiredPriorityDemotion(now()) && !live.isPriorityDemotionBlocked()) {
                set(s => ({
                  priorityDemotionState: { ...s.priorityDemotionState, demotionTick: s.priorityDemotionState.demotionTick + 1 },
                  revision: s.revision + 1,
                }));
              }
            }, PRIORITY_DEMOTION_POPUP_RECHECK_MS);
          }
          return;
        }
        set(s => ({
          priorityDemotionState: { ...s.priorityDemotionState, demotionTick: s.priorityDemotionState.demotionTick + 1 },
          revision: s.revision + 1,
        }));
      }, delay);
      demotionTimers.set(threadId, timerId);
    };

    const triggerDemotionCheckIfUnblocked = () => {
      const state = get();
      if (state.prioritySort !== "status") return;
      if (!state.hasExpiredPriorityDemotion(now())) return;
      if (state.isPriorityDemotionBlocked()) return;
      if (popupRecheckTimer !== null) {
        clearTimer(popupRecheckTimer);
        popupRecheckTimer = null;
      }
      set(s => ({
        priorityDemotionState: { ...s.priorityDemotionState, demotionTick: s.priorityDemotionState.demotionTick + 1 },
        revision: s.revision + 1,
      }));
    };

    const manualHoldKey = (threadId: string, scopeOverride?: string): string => {
      const trimmed = threadId.trim();
      if (!trimmed) return "";
      const resolvedScope = scopeOverride !== undefined ? scopeOverride : get().scope;
      return `${resolvedScope || "default"}:${trimmed}`;
    };

    return {
      ...createInitialState(),

      setScope: nextScope => {
        const normalized = String(nextScope ?? "").trim();
        if (get().scope === normalized) return;
        clearDemotionTimers();
        clearReadSuppressionTimers();
        clearAllDeletionPollTimers();
        selectedReconciler.reset();
        observedPriorityStorageRaw = null;
        set(state => ({
          scope: normalized,
          expandedProjectLimits: {},
          collapsedSectionIds: [],
          readRefreshSuppressions: {},
          deferredReadRefreshIds: [],
          priorityRefreshSuppressions: {},
          priorityStatusOrder: null,
          priorityDemotionState: { ...createInitialDemotionState(), scope: normalized || null },
          lastReconcileSignal: null,
          pendingTargets: {
            ...state.pendingTargets,
            scope: normalized,
            prioritySort: null,
            showPinned: null,
          },
          revision: state.revision + 1,
        }));
      },

      syncSharedPreferences: ({ scope, epoch = "", ready = true, error = null, sidebar }) => {
        const current = get();
        const scopeChanged = scope !== current.scope;
        const epochChanged = epoch !== current.sharedPreferencesEpoch;
        const nextPendingTargets: PendingSharedTargets =
          scopeChanged || epochChanged
            ? {
                ...current.pendingTargets,
                scope,
                epoch,
                prioritySort: null,
                showPinned: null,
              }
            : current.pendingTargets;

        const nextViewMode = sidebar?.mode !== undefined && sidebar.mode !== null ? fromSharedSidebarMode(sidebar.mode, current.viewMode) : current.viewMode;
        const nextShowPinned = typeof sidebar?.showPinned === "boolean" ? sidebar.showPinned : scopeChanged ? false : current.showPinned;
        const nextPrioritySort: PrioritySortMode =
          sidebar?.prioritySort === "status" ? "status" : sidebar?.prioritySort === "default" ? "default" : scopeChanged ? "default" : current.prioritySort;

        if (ready && nextPrioritySort !== "status") {
          clearDemotionTimers();
          clearPersistedPriorityOrder(scope);
        }

        set(state => ({
          scope,
          sharedPreferencesReady: ready,
          sharedPreferencesEpoch: epoch,
          sharedPreferencesError: error,
          pendingTargets: nextPendingTargets,
          viewMode: nextViewMode,
          chatsSort: sidebar?.chats !== undefined ? normalizeSortOrder(sidebar.chats, state.chatsSort) : state.chatsSort,
          projectsSort: sidebar?.projects !== undefined ? normalizeSortOrder(sidebar.projects, state.projectsSort) : state.projectsSort,
          pinnedSort: sidebar?.pinned !== undefined ? normalizeSortOrder(sidebar.pinned, state.pinnedSort) : state.pinnedSort,
          showPinned: nextShowPinned,
          prioritySort: nextPrioritySort,
          ...(ready && nextPrioritySort !== "status"
            ? {
                priorityStatusOrder: null,
                priorityDemotionState: { ...createInitialDemotionState(), scope: scope || null },
              }
            : {}),
          revision: state.revision + 1,
        }));
      },

      setViewMode: mode => {
        const normalized: SidebarViewMode = mode === "recent" ? "recent" : "projects";
        if (get().viewMode === normalized) return;
        set(state => ({ viewMode: normalized, revision: state.revision + 1 }));
      },

      toggleViewMode: () => {
        const next: SidebarViewMode = get().viewMode === "projects" ? "recent" : "projects";
        set(state => ({ viewMode: next, revision: state.revision + 1 }));
        return next;
      },

      setShowPinned: show => {
        const next = Boolean(show);
        if (get().showPinned === next) return;
        set(state => ({ showPinned: next, revision: state.revision + 1 }));
      },

      toggleShowPinned: () => {
        const state = get();
        const effective = state.pendingTargets.showPinned ?? state.showPinned;
        const next = !effective;
        set(s => ({ showPinned: next, revision: s.revision + 1 }));
        return next;
      },

      setPrioritySort: (sort, opts = {}) => {
        const normalized: PrioritySortMode = sort === "status" ? "status" : "default";
        const current = get();
        if (normalized !== "status" && opts.authoritative !== false) {
          clearDemotionTimers();
          clearPersistedPriorityOrder(current.scope);
        }
        set(state => ({
          prioritySort: normalized,
          ...(normalized !== "status" && opts.authoritative !== false
            ? {
                priorityStatusOrder: null,
                priorityDemotionState: { ...createInitialDemotionState(), scope: state.scope || null },
              }
            : {}),
          revision: state.revision + 1,
        }));
      },

      beginPendingPrioritySort: target => {
        const state = get();
        const effectiveCurrent = state.pendingTargets.prioritySort ?? state.prioritySort;
        // 连点同项不发重复写入，在途反向切回则保留最后一次操作
        if (effectiveCurrent === target) return null;
        const token = state.pendingTargets.prioritySortToken + 1;
        set(s => ({
          pendingTargets: {
            ...s.pendingTargets,
            scope: s.scope,
            epoch: s.sharedPreferencesEpoch,
            prioritySort: target,
            prioritySortToken: token,
          },
          revision: s.revision + 1,
        }));
        return token;
      },

      clearPendingPrioritySort: token => {
        const state = get();
        if (state.pendingTargets.prioritySortToken !== token) return;
        set(s => ({
          pendingTargets: { ...s.pendingTargets, prioritySort: null },
          revision: s.revision + 1,
        }));
      },

      hasPendingPrioritySort: () => get().pendingTargets.prioritySort !== null,

      beginPendingShowPinned: target => {
        const state = get();
        const token = state.pendingTargets.showPinnedToken + 1;
        set(s => ({
          pendingTargets: {
            ...s.pendingTargets,
            scope: s.scope,
            epoch: s.sharedPreferencesEpoch,
            showPinned: target,
            showPinnedToken: token,
          },
          revision: s.revision + 1,
        }));
        return token;
      },

      clearPendingShowPinned: token => {
        const state = get();
        if (state.pendingTargets.showPinnedToken !== token) return;
        set(s => ({
          pendingTargets: { ...s.pendingTargets, showPinned: null },
          revision: s.revision + 1,
        }));
      },

      setInstanceFilter: filter => {
        const normalized = normalizeInstanceFilter(filter);
        // 对齐 filters.js:74-75：切换实例筛选时重置最近条数与项目内展开上限
        set(state => ({
          instanceFilter: normalized,
          recentLimit: DEFAULT_RECENT_LIMIT,
          expandedProjectLimits: {},
          revision: state.revision + 1,
        }));
      },

      setSearchOpen: open => {
        const next = Boolean(open);
        if (get().searchOpen === next) return;
        set(state => ({ searchOpen: next, revision: state.revision + 1 }));
      },

      setSearchQuery: query => {
        const next = String(query ?? "");
        if (get().searchQuery === next) return;
        set(state => ({ searchQuery: next, revision: state.revision + 1 }));
      },

      closeSearchIfEmpty: () => {
        const state = get();
        if (!state.searchOpen || state.searchQuery.length > 0) return false;
        set(s => ({ searchOpen: false, revision: s.revision + 1 }));
        return true;
      },

      toggleProjectCollapsed: (projectId, nextCollapsed) => {
        const state = get();
        const isCurrentlyCollapsed = state.collapsedProjectIds.includes(projectId);
        const targetCollapsed = nextCollapsed !== undefined ? Boolean(nextCollapsed) : !isCurrentlyCollapsed;
        if (targetCollapsed === isCurrentlyCollapsed) return targetCollapsed;

        const nextCollapsedList = targetCollapsed ? [...state.collapsedProjectIds, projectId] : state.collapsedProjectIds.filter(id => id !== projectId);
        // 折叠项目时同步重置该项目单组展开上限（对齐 list.js:1743）
        let nextExpandedLimits = state.expandedProjectLimits;
        if (targetCollapsed && Object.hasOwn(state.expandedProjectLimits, projectId)) {
          const clone = { ...state.expandedProjectLimits };
          delete clone[projectId];
          nextExpandedLimits = clone;
        }
        set(s => ({
          collapsedProjectIds: nextCollapsedList,
          expandedProjectLimits: nextExpandedLimits,
          revision: s.revision + 1,
        }));
        return targetCollapsed;
      },

      toggleSectionCollapsed: (sectionKey, nextCollapsed) => {
        const state = get();
        const isCurrentlyCollapsed = state.collapsedSectionIds.includes(sectionKey);
        const targetCollapsed = nextCollapsed !== undefined ? Boolean(nextCollapsed) : !isCurrentlyCollapsed;
        if (targetCollapsed === isCurrentlyCollapsed) return targetCollapsed;
        const nextList = targetCollapsed ? [...state.collapsedSectionIds, sectionKey] : state.collapsedSectionIds.filter(key => key !== sectionKey);
        set(s => ({ collapsedSectionIds: nextList, revision: s.revision + 1 }));
        return targetCollapsed;
      },

      setPagination: patch => {
        set(state => ({
          nextCursor: patch.nextCursor !== undefined ? patch.nextCursor : state.nextCursor,
          hasMore: patch.hasMore !== undefined ? Boolean(patch.hasMore) : patch.nextCursor !== undefined ? Boolean(patch.nextCursor) : state.hasMore,
          loadingMore: patch.loadingMore !== undefined ? Boolean(patch.loadingMore) : state.loadingMore,
          revision: state.revision + 1,
        }));
      },

      setLoadingMore: loading => {
        const next = Boolean(loading);
        if (get().loadingMore === next) return;
        set(state => ({ loadingMore: next, revision: state.revision + 1 }));
      },

      expandRecentLimit: (step = RECENT_LIMIT_STEP) => {
        const increment = Number.isInteger(step) && step > 0 ? step : RECENT_LIMIT_STEP;
        const nextLimit = get().recentLimit + increment;
        set(state => ({ recentLimit: nextLimit, revision: state.revision + 1 }));
        return nextLimit;
      },

      resetRecentLimit: () => {
        if (get().recentLimit === DEFAULT_RECENT_LIMIT) return;
        set(state => ({ recentLimit: DEFAULT_RECENT_LIMIT, revision: state.revision + 1 }));
      },

      setProjectThreadLimit: limit => {
        const normalized = normalizeProjectThreadLimit(limit);
        if (get().projectThreadLimit === normalized) return;
        set(state => ({ projectThreadLimit: normalized, revision: state.revision + 1 }));
      },

      expandProjectLimit: (projectId, totalAvailable, step) => {
        const state = get();
        const increment = typeof step === "number" && Number.isInteger(step) && step > 0 ? step : state.projectThreadLimit;
        const currentLimit = state.expandedProjectLimits[projectId] ?? state.projectThreadLimit;
        const rawNext = currentLimit + increment;
        const nextLimit = typeof totalAvailable === "number" && Number.isFinite(totalAvailable) ? Math.min(totalAvailable, rawNext) : rawNext;
        set(s => ({
          expandedProjectLimits: { ...s.expandedProjectLimits, [projectId]: nextLimit },
          revision: s.revision + 1,
        }));
        return nextLimit;
      },

      collapseProjectLimit: projectId => {
        const state = get();
        if (!Object.hasOwn(state.expandedProjectLimits, projectId)) return;
        const next = { ...state.expandedProjectLimits };
        delete next[projectId];
        set(s => ({ expandedProjectLimits: next, revision: s.revision + 1 }));
      },

      resetExpandedProjectLimits: () => {
        if (Object.keys(get().expandedProjectLimits).length === 0) return;
        set(state => ({ expandedProjectLimits: {}, revision: state.revision + 1 }));
      },

      syncPrioritySnapshot: (snapshot, freshReturnedIds = null) => {
        const state = get();
        const prevSnapshot: PriorityClearableSnapshot = {
          priorityEpoch: state.priorityEpoch,
          priorityRevision: state.priorityRevision,
          recentPriorityIds: state.recentPriorityIds,
          recentPriorityClearableIds: state.recentPriorityClearableIds,
          recentPriorityClearableComplete: state.recentPriorityClearableComplete,
        };
        const mergedClearableIds = preserveClearableIdsOnConcurrentUpdate(prevSnapshot, snapshot, freshReturnedIds);
        const nextPriorityIds = Array.isArray(snapshot.recentPriorityIds) ? [...new Set(snapshot.recentPriorityIds)] : state.recentPriorityIds;
        const nextClearableComplete = snapshot.recentPriorityClearableComplete !== false;
        const nextEpoch =
          typeof snapshot.priorityEpoch === "string" && snapshot.priorityEpoch
            ? snapshot.priorityEpoch
            : snapshot.priorityEpoch === null
              ? null
              : state.priorityEpoch;
        const nextRev = Number.isInteger(snapshot.priorityRevision) ? (snapshot.priorityRevision as number) : state.priorityRevision;

        // 完整可清除名单已返回时，自动消重延迟补拉集合中已拿到资格或已离开优先事项的条目
        let nextDeferred = state.deferredReadRefreshIds;
        if (nextClearableComplete && state.deferredReadRefreshIds.length > 0) {
          const clearableSet = new Set(mergedClearableIds);
          const prioritySet = new Set(nextPriorityIds);
          nextDeferred = state.deferredReadRefreshIds.filter(
            id => !clearableSet.has(id) && prioritySet.has(id) && Object.hasOwn(state.readRefreshSuppressions, id),
          );
        }

        set(s => ({
          recentPriorityIds: nextPriorityIds,
          recentPriorityClearableIds: mergedClearableIds,
          recentPriorityClearableComplete: nextClearableComplete,
          priorityEpoch: nextEpoch,
          priorityRevision: nextRev,
          deferredReadRefreshIds: nextDeferred,
          revision: s.revision + 1,
        }));
      },

      setPriorityClearingScope: scope => {
        if (get().priorityClearingScope === scope) return;
        set(state => ({ priorityClearingScope: scope, revision: state.revision + 1 }));
      },

      applyPriorityClearResult: (result, submittedCount = 0) => {
        const state = get();
        if (!result.removed || !Array.isArray(result.recentPriorityIds)) {
          return { applied: false, needsBackgroundRefresh: false };
        }
        const serverRev = Number.isInteger(result.priorityRevision) ? (result.priorityRevision as number) : null;
        const localRev = state.priorityRevision;
        const serverEpoch = typeof result.priorityEpoch === "string" && result.priorityEpoch ? result.priorityEpoch : null;
        const localEpoch = state.priorityEpoch;
        const epochChanged = serverEpoch !== null && localEpoch !== null && serverEpoch !== localEpoch;
        const sameEpoch = !epochChanged && ((serverEpoch !== null && localEpoch !== null) || (serverEpoch === null && localEpoch === null));
        const staleByRev = sameEpoch && serverRev !== null && localRev !== null && serverRev <= localRev;

        if (staleByRev) {
          return {
            applied: false,
            needsBackgroundRefresh: state.recentPriorityClearableComplete === false,
          };
        }

        const remainingIds = new Set(result.recentPriorityIds);
        const removedIds = new Set(result.removedIds ?? []);
        const nextClearableIds = state.recentPriorityClearableIds.filter(id => remainingIds.has(id) && !removedIds.has(id));
        const partialRemoval = submittedCount > 0 && result.removed < submittedCount;

        set(s => ({
          recentPriorityIds: [...new Set(result.recentPriorityIds ?? [])],
          recentPriorityClearableIds: nextClearableIds,
          priorityRevision: serverRev !== null ? serverRev : s.priorityRevision,
          priorityEpoch: serverEpoch !== null ? serverEpoch : s.priorityEpoch,
          revision: s.revision + 1,
        }));

        return {
          applied: true,
          needsBackgroundRefresh: epochChanged || partialRemoval,
        };
      },

      removeFromPriorityLocally: threadIds => {
        const removeSet = new Set(threadIds);
        if (removeSet.size === 0) return;
        set(state => ({
          recentPriorityIds: state.recentPriorityIds.filter(id => !removeSet.has(id)),
          recentPriorityClearableIds: state.recentPriorityClearableIds.filter(id => !removeSet.has(id)),
          revision: state.revision + 1,
        }));
      },

      registerPriorityRefreshSuppression: (key, ttlMs = 30_000) => {
        if (!key) return;
        const currentNow = now();
        const next: Record<string, number> = {};
        for (const [k, exp] of Object.entries(get().priorityRefreshSuppressions)) {
          if (exp >= currentNow) next[k] = exp;
        }
        next[key] = currentNow + Math.max(0, ttlMs);
        set(state => ({ priorityRefreshSuppressions: next, revision: state.revision + 1 }));
      },

      isPriorityRefreshSuppressed: key => {
        if (!key) return false;
        const exp = get().priorityRefreshSuppressions[key];
        return typeof exp === "number" && exp >= now();
      },

      evaluatePriorityStatusOrder: ({ baseIds, pendingById, focusedThreadId = null, hasUnsentDraft, readOnlyProjection = false, onDemotionSettled }) => {
        const state = get();
        const scope = state.scope;

        if (state.prioritySort !== "status") {
          return {
            order: baseIds,
            effectivePending: pendingById,
            demotedIds: new Set<string>(),
            protectedIds: new Set<string>(),
          };
        }

        // 只读投影（冷启动缓存或目录不完整）：严格只读取已保存次序，不覆写状态机或 localStorage
        if (readOnlyProjection) {
          let knownOrder = state.priorityStatusOrder?.order ?? null;
          if (!knownOrder) {
            const storage = getLocalStorage();
            const key = recentPriorityOrderStorageKey(scope);
            if (storage && key) {
              try {
                const parsed = parsePersistedPriorityStatusOrder(storage.getItem(key));
                knownOrder = parsed?.order ?? null;
              } catch {
                knownOrder = null;
              }
            }
          }
          return {
            order: projectRecentPriorityReadOnly(knownOrder, baseIds),
            effectivePending: pendingById,
            demotedIds: new Set<string>(),
            protectedIds: new Set<string>(),
          };
        }

        // 从内存或 localStorage 恢复上一帧演进态
        let previous = state.priorityStatusOrder;
        if (!previous && scope) {
          const storage = getLocalStorage();
          const key = recentPriorityOrderStorageKey(scope);
          if (storage && key) {
            try {
              const raw = storage.getItem(key);
              const parsed = parsePersistedPriorityStatusOrder(raw);
              if (parsed) {
                previous = { order: parsed.order, pending: parsed.pending };
                observedPriorityStorageRaw = parsed.observedRaw;
              }
            } catch {
              // 忽略存储读取异常
            }
          }
        }

        const currentNow = now();
        const blocked = state.isPriorityDemotionBlocked();
        const prevDemotion = state.priorityDemotionState;
        const nextEntries: Record<string, PriorityDemotionEntry> = prevDemotion.scope === scope ? { ...prevDemotion.entries } : {};
        if (prevDemotion.scope !== scope) {
          clearDemotionTimers();
        }

        const effectivePending = new Map<string, boolean>();
        const demotedIds = new Set<string>();
        const protectedIds = new Set<string>();

        // 首次切入「状态优先」尚无上一帧演进态时，按真实状态一次性分层，不人为滞留旧已读会话
        if (!previous || previous.order.length === 0) {
          clearDemotionTimers();
          for (const id of baseIds) {
            if (pendingById.has(id)) effectivePending.set(id, pendingById.get(id) === true);
          }
          const nextOrder = reconcileRecentPriorityStatusState(null, baseIds, effectivePending);
          if (scope) persistPriorityStatusOrder(scope, nextOrder);
          set(s => ({
            priorityStatusOrder: nextOrder,
            priorityDemotionState: { ...s.priorityDemotionState, scope: scope || null, entries: {} },
            revision: s.revision + 1,
          }));
          return { order: nextOrder.order, effectivePending, demotedIds, protectedIds };
        }

        const baseSet = new Set(baseIds);
        for (const id of Object.keys(nextEntries)) {
          if (!baseSet.has(id)) {
            const timerId = demotionTimers.get(id);
            if (timerId !== undefined) {
              clearTimer(timerId);
              demotionTimers.delete(id);
            }
            delete nextEntries[id];
          }
        }

        let needsPopupRecheck = false;
        for (const id of baseIds) {
          if (!pendingById.has(id)) continue;
          const rawPending = pendingById.get(id) === true;
          const wasPending = previous.pending[id] === true;
          const existing = nextEntries[id] ?? null;

          if (rawPending) {
            if (existing) {
              const timerId = demotionTimers.get(id);
              if (timerId !== undefined) {
                clearTimer(timerId);
                demotionTimers.delete(id);
              }
              delete nextEntries[id];
            }
            effectivePending.set(id, true);
            continue;
          }

          if (!wasPending) {
            if (existing) {
              const timerId = demotionTimers.get(id);
              if (timerId !== undefined) {
                clearTimer(timerId);
                demotionTimers.delete(id);
              }
              delete nextEntries[id];
            }
            effectivePending.set(id, false);
            continue;
          }

          // wasPending === true && rawPending === false：进入状态消除保护与延迟下沉流程
          if (focusedThreadId === id) {
            const timerId = demotionTimers.get(id);
            if (timerId !== undefined) {
              clearTimer(timerId);
              demotionTimers.delete(id);
            }
            nextEntries[id] = { mode: "focus-hold", dueAt: null };
            effectivePending.set(id, true);
            protectedIds.add(id);
            continue;
          }

          if (!existing) {
            const dueAt = currentNow + PRIORITY_DEMOTION_IDLE_GRACE_MS;
            nextEntries[id] = { mode: "grace", dueAt };
            scheduleDemotionWakeup(id, dueAt, currentNow);
            effectivePending.set(id, true);
            protectedIds.add(id);
            continue;
          }

          if (existing.mode === "focus-hold") {
            const delay = hasUnsentDraft?.(id) ? PRIORITY_DEMOTION_DRAFT_LEAVE_DELAY_MS : PRIORITY_DEMOTION_LEAVE_DELAY_MS;
            const dueAt = currentNow + delay;
            nextEntries[id] = { mode: "grace", dueAt };
            scheduleDemotionWakeup(id, dueAt, currentNow);
            effectivePending.set(id, true);
            protectedIds.add(id);
            continue;
          }

          if (existing.dueAt !== null && currentNow < existing.dueAt) {
            if (!demotionTimers.has(id)) {
              scheduleDemotionWakeup(id, existing.dueAt, currentNow);
            }
            effectivePending.set(id, true);
            protectedIds.add(id);
            continue;
          }

          // 倒计时已到期，但用户正悬停优先事项区 / 按压侧栏 / 展开侧栏菜单：挂起下沉直到交互结束
          if (blocked) {
            if (!prevDemotion.pressingSidebar && !prevDemotion.hoveringPriorityArea) {
              needsPopupRecheck = true;
            }
            effectivePending.set(id, true);
            protectedIds.add(id);
            continue;
          }

          // 正式结算下沉至已消除层顶部
          const timerId = demotionTimers.get(id);
          if (timerId !== undefined) {
            clearTimer(timerId);
            demotionTimers.delete(id);
          }
          delete nextEntries[id];
          effectivePending.set(id, false);
          demotedIds.add(id);
        }

        if (needsPopupRecheck && popupRecheckTimer === null) {
          popupRecheckTimer = setTimer(() => {
            popupRecheckTimer = null;
            triggerDemotionCheckIfUnblocked();
          }, PRIORITY_DEMOTION_POPUP_RECHECK_MS);
        } else if (!needsPopupRecheck && popupRecheckTimer !== null) {
          clearTimer(popupRecheckTimer);
          popupRecheckTimer = null;
        }

        const nextOrder = reconcileRecentPriorityStatusState(previous, baseIds, effectivePending);
        if (scope) persistPriorityStatusOrder(scope, nextOrder);

        // 若有正式下沉的会话，同步从 deferredReadRefreshIds 消重
        const nextDeferred = demotedIds.size > 0 ? state.deferredReadRefreshIds.filter(id => !demotedIds.has(id)) : state.deferredReadRefreshIds;

        set(s => ({
          priorityStatusOrder: nextOrder,
          priorityDemotionState: { ...s.priorityDemotionState, scope: scope || null, entries: nextEntries },
          deferredReadRefreshIds: nextDeferred,
          revision: s.revision + 1,
        }));

        if (demotedIds.size > 0) {
          onDemotionSettled?.([...demotedIds]);
        }

        return { order: nextOrder.order, effectivePending, demotedIds, protectedIds };
      },

      setPriorityHovering: (hovering, pointerType) => {
        // 严格对齐 list.js:1322：排除 touch 指针，防止触屏点按后缺少 pointerleave 导致长期卡死不沉降
        if (pointerType === "touch") return;
        const next = Boolean(hovering);
        if (get().priorityDemotionState.hoveringPriorityArea === next) return;
        set(state => ({
          priorityDemotionState: { ...state.priorityDemotionState, hoveringPriorityArea: next },
          revision: state.revision + 1,
        }));
        if (!next) triggerDemotionCheckIfUnblocked();
      },

      setSidebarPressing: pressing => {
        const next = Boolean(pressing);
        if (get().priorityDemotionState.pressingSidebar === next) return;
        set(state => ({
          priorityDemotionState: { ...state.priorityDemotionState, pressingSidebar: next },
          revision: state.revision + 1,
        }));
        if (!next) triggerDemotionCheckIfUnblocked();
      },

      setSidebarPopupOpen: open => {
        const next = Boolean(open);
        if (get().priorityDemotionState.popupOpenInSidebar === next) return;
        set(state => ({
          priorityDemotionState: { ...state.priorityDemotionState, popupOpenInSidebar: next },
          revision: state.revision + 1,
        }));
        if (!next) triggerDemotionCheckIfUnblocked();
      },

      isPriorityDemotionBlocked: () => {
        const demotion = get().priorityDemotionState;
        return demotion.hoveringPriorityArea || demotion.pressingSidebar || demotion.popupOpenInSidebar;
      },

      hasExpiredPriorityDemotion: (nowMs = now()) => {
        const entries = Object.values(get().priorityDemotionState.entries);
        return entries.some(entry => entry.mode === "grace" && entry.dueAt !== null && Number.isFinite(entry.dueAt) && nowMs >= entry.dueAt);
      },

      isThreadProtectedFromPriorityClear: (threadId, item = null) => {
        const state = get();
        if (state.prioritySort !== "status") return false;
        if (item && isRecentPriorityPendingState(item)) return false;
        if (Object.hasOwn(state.priorityDemotionState.entries, threadId)) return true;
        return state.priorityStatusOrder?.pending[threadId] === true && Boolean(item && !isRecentPriorityPendingState(item));
      },

      resetPriorityStatusOrder: (authoritative = true) => {
        clearDemotionTimers();
        if (authoritative) clearPersistedPriorityOrder(get().scope);
        set(state => ({
          priorityStatusOrder: null,
          priorityDemotionState: { ...createInitialDemotionState(), scope: state.scope || null },
          revision: state.revision + 1,
        }));
      },

      /* ---- 会话删除事务状态机 ---- */

      restoreDeletionsFromStorage: () => {
        const storage = getSessionStorage();
        if (!storage) return;
        try {
          const raw = storage.getItem(THREAD_DELETION_STORAGE_KEY);
          if (!raw) return;
          const records = JSON.parse(raw);
          if (!Array.isArray(records)) return;
          const restored: Record<string, ThreadDeletionRecord> = { ...get().deletions };
          for (const rec of records) {
            if (
              !rec ||
              typeof rec !== "object" ||
              typeof rec.deviceId !== "string" ||
              typeof rec.threadId !== "string" ||
              !VALID_THREAD_ID_RE.test(rec.threadId) ||
              !["submitting", "pending", "unknown", "deleted"].includes(rec.state) ||
              (rec.state !== "deleted" && (typeof rec.id !== "string" || !VALID_RECEIPT_ID_RE.test(rec.id)))
            ) {
              continue;
            }
            const key = threadDeletionKey(rec.threadId, rec.deviceId);
            // 提交中的记录刷新恢复后一律转为 unknown，避免重复删除
            restored[key] = {
              id: typeof rec.id === "string" ? rec.id : "",
              deviceId: rec.deviceId,
              threadId: rec.threadId,
              title: typeof rec.title === "string" ? rec.title : "未命名会话",
              state: rec.state === "submitting" ? "unknown" : (rec.state as ThreadDeletionState),
              time: Number.isFinite(rec.time) ? Number(rec.time) : now(),
            };
          }
          set(state => ({ deletions: restored, revision: state.revision + 1 }));
        } catch {
          // 忽略损坏的会话存储数据
        }
      },

      beginDeletionConfirm: (threadId, title, receiptId, deviceId) => {
        const resolvedDevice = resolveDevice(deviceId);
        const key = threadDeletionKey(threadId, resolvedDevice);
        if (Object.hasOwn(get().deletions, key)) return null;
        const record: ThreadDeletionRecord = {
          id: receiptId,
          deviceId: resolvedDevice,
          threadId,
          title: title || "未命名会话",
          state: "confirming",
          time: now(),
        };
        set(state => ({
          deletions: { ...state.deletions, [key]: record },
          revision: state.revision + 1,
        }));
        return record;
      },

      cancelDeletionConfirm: (threadId, deviceId) => {
        const key = threadDeletionKey(threadId, resolveDevice(deviceId));
        const current = get().deletions[key];
        if (!current || current.state !== "confirming") return;
        const next = { ...get().deletions };
        delete next[key];
        set(state => ({ deletions: next, revision: state.revision + 1 }));
      },

      markDeletionSubmitting: (threadId, deviceId, opts = {}) => {
        const key = threadDeletionKey(threadId, resolveDevice(deviceId));
        const current = get().deletions[key];
        if (!current) return null;
        const updated: ThreadDeletionRecord = { ...current, state: "submitting", time: now() };
        const next = { ...get().deletions, [key]: updated };
        // requiredStorage=true 时落盘失败必须抛错并保持回滚（对齐 deletion-state.js:49-55）
        persistDeletions(next, opts.requiredStorage === true);
        set(state => ({ deletions: next, revision: state.revision + 1 }));
        return updated;
      },

      resolveDeletionOutcome: (threadId, outcome, deviceId) => {
        const resolvedDevice = resolveDevice(deviceId);
        const key = threadDeletionKey(threadId, resolvedDevice);
        const current = get().deletions[key];
        const baseRecord: ThreadDeletionRecord = current ?? {
          id: "",
          deviceId: resolvedDevice,
          threadId,
          title: "未命名会话",
          state: "unknown",
          time: now(),
        };

        const isConfirmedDeleted =
          outcome.ok === true &&
          outcome.deleted === true &&
          outcome.threadId === threadId &&
          outcome.outcomeUnknown !== true &&
          (outcome.receiptState === undefined || outcome.receiptState === "completed");

        if (isConfirmedDeleted) {
          get().clearDeletionPoll(threadId, resolvedDevice);
          const nextRecord: ThreadDeletionRecord = { ...baseRecord, state: "deleted", time: now() };
          const nextDeletions = { ...get().deletions, [key]: nextRecord };
          persistDeletions(nextDeletions, false);
          set(state => ({
            deletions: nextDeletions,
            recentPriorityIds: state.recentPriorityIds.filter(id => id !== threadId),
            recentPriorityClearableIds: state.recentPriorityClearableIds.filter(id => id !== threadId),
            revision: state.revision + 1,
          }));
          const isPartial = outcome.status === "partial";
          return {
            nextState: "deleted",
            nextPollDelayMs: null,
            noticeMessage: isPartial ? outcome.message || "会话已永久删除，部分列表清理未完成。" : outcome.message || "会话已永久删除",
            isErrorNotice: isPartial,
          };
        }

        const isExplicitNotDeleted = outcome.outcomeUnknown !== true && outcome.ok === false && outcome.deleted !== true && outcome.receiptState === "failed";

        if (isExplicitNotDeleted) {
          get().clearDeletionPoll(threadId, resolvedDevice);
          const nextDeletions = { ...get().deletions };
          delete nextDeletions[key];
          persistDeletions(nextDeletions, false);
          set(state => ({ deletions: nextDeletions, revision: state.revision + 1 }));
          return {
            nextState: "cleared",
            nextPollDelayMs: null,
            noticeMessage: normalizeDeletionErrorMessage(outcome.message) || "会话未删除，可重新操作",
            isErrorNotice: true,
          };
        }

        const isPending = outcome.operationState === "pending" || outcome.receiptState === "pending";
        const currentAttempt = current?.pollAttempt ?? 0;
        const exhausted = isPending && currentAttempt >= PENDING_DELETION_POLL_DELAYS_MS.length;
        const nextState: ThreadDeletionState = isPending && !exhausted ? "pending" : "unknown";
        const nextPollDelayMs = nextState === "pending" ? (PENDING_DELETION_POLL_DELAYS_MS[currentAttempt] ?? null) : null;

        if (nextState !== "pending") {
          get().clearDeletionPoll(threadId, resolvedDevice);
        }

        const nextRecord: ThreadDeletionRecord = {
          ...baseRecord,
          state: nextState,
          time: now(),
          pollAttempt: nextState === "pending" ? currentAttempt + 1 : currentAttempt,
          message: outcome.message,
        };
        const nextDeletions = { ...get().deletions, [key]: nextRecord };
        persistDeletions(nextDeletions, false);
        set(state => ({ deletions: nextDeletions, revision: state.revision + 1 }));

        const trustedMsg =
          isPending || outcome.operationState === "unknown" || outcome.receiptState === "unknown" || outcome.outcomeUnknown === true
            ? normalizeDeletionErrorMessage(outcome.message)
            : "";

        return {
          nextState,
          nextPollDelayMs,
          noticeMessage: exhausted
            ? "删除处理超时，结果尚未确认，请在侧栏菜单点击「核对删除结果」，勿重复删除。"
            : trustedMsg || (nextState === "pending" ? "删除仍在处理中，请稍后再核对。" : "删除结果尚未确认，请在本机核对；不会自动重试删除。"),
          isErrorNotice: nextState !== "pending",
        };
      },

      setDeletionChecking: (threadId, checking, deviceId) => {
        const key = threadDeletionKey(threadId, resolveDevice(deviceId));
        const exists = get().deletionCheckingKeys.includes(key);
        if (checking === exists) return;
        set(state => ({
          deletionCheckingKeys: checking ? [...state.deletionCheckingKeys, key] : state.deletionCheckingKeys.filter(k => k !== key),
          revision: state.revision + 1,
        }));
      },

      clearDeletionRecord: (threadId, deviceId) => {
        const resolvedDevice = resolveDevice(deviceId);
        const key = threadDeletionKey(threadId, resolvedDevice);
        get().clearDeletionPoll(threadId, resolvedDevice);
        if (!Object.hasOwn(get().deletions, key)) return;
        const next = { ...get().deletions };
        delete next[key];
        persistDeletions(next, false);
        set(state => ({
          deletions: next,
          deletionCheckingKeys: state.deletionCheckingKeys.filter(k => k !== key),
          revision: state.revision + 1,
        }));
      },

      getThreadDeletion: (threadId, deviceId) => {
        const key = threadDeletionKey(threadId, resolveDevice(deviceId));
        return get().deletions[key] ?? null;
      },

      isThreadDeletionLocked: (threadId, deviceId) => {
        const record = get().getThreadDeletion(threadId, deviceId);
        return Boolean(record && record.state !== "deleted");
      },

      isThreadDeleted: (threadId, deviceId) => {
        return get().getThreadDeletion(threadId, deviceId)?.state === "deleted";
      },

      isThreadDeletionChecking: (threadId, deviceId) => {
        const key = threadDeletionKey(threadId, resolveDevice(deviceId));
        return get().deletionCheckingKeys.includes(key);
      },

      schedulePendingDeletionPoll: (threadId, onCheck, deviceId) => {
        const resolvedDevice = resolveDevice(deviceId);
        const key = threadDeletionKey(threadId, resolvedDevice);
        const record = get().deletions[key];
        if (!record || record.state !== "pending") return null;
        const attemptIndex = Math.max(0, (record.pollAttempt ?? 1) - 1);
        const delayMs = PENDING_DELETION_POLL_DELAYS_MS[attemptIndex];
        if (delayMs === undefined) return null;

        get().clearDeletionPoll(threadId, resolvedDevice);
        const timerId = setTimer(() => {
          deletionPollTimers.delete(key);
          const live = get().deletions[key];
          if (!live || live.id !== record.id || live.state !== "pending") return;
          onCheck(live, attemptIndex);
        }, delayMs);
        deletionPollTimers.set(key, timerId);
        return delayMs;
      },

      clearDeletionPoll: (threadId, deviceId) => {
        const key = threadDeletionKey(threadId, resolveDevice(deviceId));
        const timerId = deletionPollTimers.get(key);
        if (timerId !== undefined) {
          clearTimer(timerId);
          deletionPollTimers.delete(key);
        }
      },

      clearAllDeletionPolls: () => {
        clearAllDeletionPollTimers();
      },

      /* ---- 选中会话一致性复核 ---- */

      evaluateSelectedThreadReconcile: input => {
        const decision = selectedReconciler.evaluate({
          ...input,
          scope: input.scope !== undefined ? input.scope : get().scope,
        });
        if (decision.needsReconcile && decision.reason) {
          const reason = decision.reason;
          set(state => ({
            lastReconcileSignal: { threadId: input.id, reason, detectedAt: now() },
            revision: state.revision + 1,
          }));
        }
        return decision;
      },

      acknowledgeReconcileSignal: () => {
        if (get().lastReconcileSignal === null) return;
        set(state => ({ lastReconcileSignal: null, revision: state.revision + 1 }));
      },

      resetSelectedThreadReconciler: () => {
        selectedReconciler.reset();
        if (get().lastReconcileSignal !== null) {
          set(state => ({ lastReconcileSignal: null, revision: state.revision + 1 }));
        }
      },

      /* ---- 桌面未读角标、5s 已读抑制与 OPT-017 手动未读保护 ---- */

      updateUnreadBadgeFromSnapshot: snapshot => {
        const deviceId = get().scope;
        const deletedIds = new Set<string>();
        for (const rec of Object.values(get().deletions)) {
          if (rec.deviceId === deviceId && rec.state === "deleted") {
            deletedIds.add(rec.threadId);
          }
        }
        const count = computeUnreadBadgeCount(snapshot, { deletedIds });
        if (get().unreadBadgeCount !== count) {
          set(state => ({ unreadBadgeCount: count, revision: state.revision + 1 }));
        }
        return count;
      },

      beginReadRefreshSuppression: (threadId, opts = {}) => {
        const prevTimer = readSuppressionTimers.get(threadId);
        if (prevTimer !== undefined) clearTimer(prevTimer);
        const token = ++readSuppressionTokenSeq;
        const expiresAt = now() + SIDEBAR_READ_SUPPRESSION_WINDOW_MS;

        set(state => ({
          readRefreshSuppressions: { ...state.readRefreshSuppressions, [threadId]: { token, expiresAt } },
          revision: state.revision + 1,
        }));

        const timerId = setTimer(() => {
          readSuppressionTimers.delete(threadId);
          const current = get();
          if (current.readRefreshSuppressions[threadId]?.token !== token) return;
          const nextSuppressions = { ...current.readRefreshSuppressions };
          delete nextSuppressions[threadId];
          const hadDeferred = current.deferredReadRefreshIds.includes(threadId);
          const nextDeferred = hadDeferred ? current.deferredReadRefreshIds.filter(id => id !== threadId) : current.deferredReadRefreshIds;

          set(s => ({
            readRefreshSuppressions: nextSuppressions,
            deferredReadRefreshIds: nextDeferred,
            revision: s.revision + 1,
          }));

          if (!hadDeferred) return;
          if (typeof opts.isCurrentScope === "function" && !opts.isCurrentScope()) return;
          const live = get();
          const inPriority = live.recentPriorityIds.includes(threadId);
          const alreadyClearable = live.recentPriorityClearableIds.includes(threadId);
          if (inPriority && !alreadyClearable) {
            opts.onDeferredReload?.();
          }
        }, SIDEBAR_READ_SUPPRESSION_WINDOW_MS);

        readSuppressionTimers.set(threadId, timerId);
        return token;
      },

      cancelReadRefreshSuppression: (threadId, token = null) => {
        const current = get().readRefreshSuppressions[threadId];
        if (token !== null && current?.token !== token) return;
        const timerId = readSuppressionTimers.get(threadId);
        if (timerId !== undefined) {
          clearTimer(timerId);
          readSuppressionTimers.delete(threadId);
        }
        if (!current && !get().deferredReadRefreshIds.includes(threadId)) return;
        const nextSuppressions = { ...get().readRefreshSuppressions };
        delete nextSuppressions[threadId];
        set(state => ({
          readRefreshSuppressions: nextSuppressions,
          deferredReadRefreshIds: state.deferredReadRefreshIds.filter(id => id !== threadId),
          revision: state.revision + 1,
        }));
      },

      markDeferredPriorityReadRefresh: (threadId, token) => {
        const state = get();
        if (state.readRefreshSuppressions[threadId]?.token !== token) return;
        const inPriority = state.recentPriorityIds.includes(threadId);
        const alreadyClearable = state.recentPriorityClearableIds.includes(threadId);
        if (inPriority && !alreadyClearable && !state.deferredReadRefreshIds.includes(threadId)) {
          set(s => ({
            deferredReadRefreshIds: [...s.deferredReadRefreshIds, threadId],
            revision: s.revision + 1,
          }));
        }
      },

      isReadRefreshSuppressed: threadId => Object.hasOwn(get().readRefreshSuppressions, threadId),

      applyReadRefreshSuppressions: items => {
        const suppressions = get().readRefreshSuppressions;
        if (Object.keys(suppressions).length === 0) return [...items];
        return items.map(item => {
          if (!Object.hasOwn(suppressions, item.id)) return item;
          const priority =
            item.priority?.attentionState === "unread"
              ? { ...item.priority, attentionState: item.priority.active === true ? "active" : "idle" }
              : item.priority;
          return {
            ...item,
            hasUnreadTurn: false,
            unread: false,
            ...(priority ? { priority } : {}),
          };
        });
      },

      holdManualUnread: (threadId, scopeOverride) => {
        const key = manualHoldKey(threadId, scopeOverride);
        if (!key || get().manualUnreadHolds.includes(key)) return;
        set(state => ({
          manualUnreadHolds: [...state.manualUnreadHolds, key],
          revision: state.revision + 1,
        }));
      },

      clearManualUnreadHold: (threadId, scopeOverride) => {
        const trimmed = threadId.trim();
        if (!trimmed) return;
        const holds = get().manualUnreadHolds;
        let next: string[];
        if (scopeOverride !== undefined) {
          const target = `${scopeOverride || "default"}:${trimmed}`;
          next = holds.filter(key => key !== target);
        } else {
          const suffix = `:${trimmed}`;
          next = holds.filter(key => !key.endsWith(suffix));
        }
        if (next.length === holds.length) return;
        set(state => ({ manualUnreadHolds: next, revision: state.revision + 1 }));
      },

      isManualUnreadHeld: (threadId, scopeOverride) => {
        const key = manualHoldKey(threadId, scopeOverride);
        return Boolean(key && get().manualUnreadHolds.includes(key));
      },

      clearAllManualUnreadHolds: () => {
        if (get().manualUnreadHolds.length === 0) return;
        set(state => ({ manualUnreadHolds: [], revision: state.revision + 1 }));
      },

      setThreadUnreadPending: (threadId, pending) => {
        const exists = get().unreadPendingIds.includes(threadId);
        if (pending === exists) return;
        set(state => ({
          unreadPendingIds: pending ? [...state.unreadPendingIds, threadId] : state.unreadPendingIds.filter(id => id !== threadId),
          revision: state.revision + 1,
        }));
      },

      dispose: () => {
        clearDemotionTimers();
        clearReadSuppressionTimers();
        clearAllDeletionPollTimers();
        selectedReconciler.reset();
      },

      reset: () => {
        clearDemotionTimers();
        clearReadSuppressionTimers();
        clearAllDeletionPollTimers();
        selectedReconciler.reset();
        observedPriorityStorageRaw = null;
        set(state => ({
          ...createInitialState(),
          revision: state.revision + 1,
        }));
      },
    };
  });
}

/**
 * 创建与指定 SidebarStore 双向联动的空搜索 4000ms 自动收起控制器（零 DOM，供组件与单测共用）。
 */
export function createSidebarSearchAutoCloseController(
  store: SidebarStoreHook,
  options: Omit<SidebarSearchAutoCloseOptions, "initialOpen" | "initialQuery"> = {},
): SidebarSearchAutoCloseMachine {
  const snapshot = store.getState();
  return createSidebarSearchAutoCloseMachine({
    initialOpen: snapshot.searchOpen,
    initialQuery: snapshot.searchQuery,
    delayMs: options.delayMs ?? SIDEBAR_SEARCH_AUTO_CLOSE_DELAY_MS,
    setTimer: options.setTimer,
    clearTimer: options.clearTimer,
    onAutoClose: () => {
      store.getState().closeSearchIfEmpty();
      options.onAutoClose?.();
    },
  });
}

/** 工作区全局共享侧栏状态 Store 单例 */
export const useSidebarStore: SidebarStoreHook = createSidebarStore();
