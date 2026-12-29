// 侧栏状态切片 Store
// 用户要求：对齐线上效果，协议规则以旧模块为准；本 Store 仅负责订阅、定时器生命周期与状态切片投影，
// 所有侧栏日期分组、优先事项防挤压排序、并发防闪灰锁、清理回执防倒写、状态消除下沉保护、
// 会话删除事务裁决与恢复校验、选中会话一致性复核、桌面未读角标汇总与 5s 已读抑制均直接委托 `apps/elves-workspace/src/protocol/sidebar/*`：
// - `protocol/sidebar/list.ts`（isRecentPriorityPendingState / preserveClearablePriorityIds / evaluatePriorityClearResult / reconcileRecentPriorityStatusState / projectPriorityIdsByKnownOrder / stepPriorityDemotionState / parsePersistedPriorityStatusOrder / recentPriorityOrderStorageKey）
// - `protocol/sidebar/list-state.ts`（sidebarRecentDateGroups / clientUnreadThreadCount / isMainSidebarThreadItem / applySidebarReadSuppressionToItems / manualUnreadHoldKey / SIDEBAR_READ_SUPPRESSION_WINDOW_MS）
// - `protocol/sidebar/deletion-state.ts`（threadDeletionKey / threadDeletionStorageKey / parseRestoredThreadDeletionRecords）
// - `protocol/sidebar/thread-deletion.ts`（PENDING_DELETION_POLL_DELAYS / deletionMessage / evaluateThreadDeletionOutcome）
// - `protocol/sidebar/selected-thread-reconcile.ts`（OWNERSHIP_RETRY_DELAY_MS / createSelectedThreadReconciler）
// - `protocol/sidebar/search-auto-close.ts`（SIDEBAR_SEARCH_AUTO_CLOSE_DELAY_MS）

import { create, type StoreApi, type UseBoundStore } from "zustand";
import { createSidebarPreferenceStore } from "../../../../assets/harness/recovery-store.js";
import {
  parseRestoredThreadDeletionRecords as protocolParseRestoredThreadDeletionRecords,
  threadDeletionKey as protocolThreadDeletionKey,
  threadDeletionStorageKey as PROTOCOL_THREAD_DELETION_STORAGE_KEY,
} from "../protocol/sidebar/deletion-state";
import {
  PRIORITY_CLEARABLE_BACKOFF_DELAYS_MS as PROTOCOL_PRIORITY_CLEARABLE_BACKOFF_DELAYS_MS,
  PRIORITY_DEMOTION_DRAFT_LEAVE_DELAY_MS as PROTOCOL_PRIORITY_DEMOTION_DRAFT_LEAVE_DELAY_MS,
  PRIORITY_DEMOTION_IDLE_GRACE_MS as PROTOCOL_PRIORITY_DEMOTION_IDLE_GRACE_MS,
  PRIORITY_DEMOTION_LEAVE_DELAY_MS as PROTOCOL_PRIORITY_DEMOTION_LEAVE_DELAY_MS,
  PRIORITY_DEMOTION_POPUP_RECHECK_MS as PROTOCOL_PRIORITY_DEMOTION_POPUP_RECHECK_MS,
  PRIORITY_MAX_CLEAR_IDS as PROTOCOL_PRIORITY_MAX_CLEAR_IDS,
  PRIORITY_STATUS_SORT_MAX_IDS as PROTOCOL_PRIORITY_STATUS_SORT_MAX_IDS,
  PRIORITY_STATUS_SORT_STORAGE_PREFIX as PROTOCOL_PRIORITY_STATUS_SORT_STORAGE_PREFIX,
  evaluatePriorityClearResult as protocolEvaluatePriorityClearResult,
  isRecentPriorityPendingState as protocolIsRecentPriorityPendingState,
  parsePersistedPriorityStatusOrder as protocolParsePersistedPriorityStatusOrder,
  preserveClearablePriorityIds as protocolPreserveClearablePriorityIds,
  projectPriorityIdsByKnownOrder as protocolProjectPriorityIdsByKnownOrder,
  recentPriorityOrderStorageKey as protocolRecentPriorityOrderStorageKey,
  reconcileRecentPriorityStatusState as protocolReconcileRecentPriorityStatusState,
  stepPriorityDemotionState as protocolStepPriorityDemotionState,
} from "../protocol/sidebar/list";
import {
  SIDEBAR_READ_SUPPRESSION_WINDOW_MS as PROTOCOL_SIDEBAR_READ_SUPPRESSION_WINDOW_MS,
  applySidebarReadSuppressionToItems as protocolApplySidebarReadSuppressionToItems,
  clientUnreadThreadCount as protocolClientUnreadThreadCount,
  isLocalPriorityThreadClearable as protocolIsLocalPriorityThreadClearable,
  isMainSidebarThreadItem as protocolIsMainSidebarThreadItem,
  manualUnreadHoldKey as protocolManualUnreadHoldKey,
  sidebarActiveQueueFromSnapshot as protocolSidebarActiveQueueFromSnapshot,
  sidebarRecentDateGroups as protocolSidebarRecentDateGroups,
} from "../protocol/sidebar/list-state";
import { SIDEBAR_SEARCH_AUTO_CLOSE_DELAY_MS } from "../protocol/sidebar/search-auto-close";
import {
  OWNERSHIP_RETRY_DELAY_MS as PROTOCOL_OWNERSHIP_RETRY_DELAY_MS,
  createSelectedThreadReconciler as protocolCreateSelectedThreadReconciler,
} from "../protocol/sidebar/selected-thread-reconcile";
import {
  PENDING_DELETION_POLL_DELAYS,
  deletionMessage as protocolDeletionMessage,
  evaluateThreadDeletionOutcome as protocolEvaluateThreadDeletionOutcome,
} from "../protocol/sidebar/thread-deletion";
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
  sortSidebarThreads,
} from "../workspace/shell/shellModel";
import type { WorkspaceInstanceSummary } from "./sessionStore";

/* ============================================================================
 * 1. 常量与纯函数基线（直接引用 protocol/sidebar/* 真源）
 * ========================================================================== */

/** 最近视图默认展示条数与单次增量步长（每次点击「显示更多会话」增量 +40） */
export const DEFAULT_RECENT_LIMIT = 40;
export const RECENT_LIMIT_STEP = 40;

/** 项目视图单组默认展示条数与合法档位（与旧基线 appearance.projectThreadLimit 对齐） */
export const DEFAULT_PROJECT_THREAD_LIMIT = 5;
export const ALLOWED_PROJECT_THREAD_LIMITS = Object.freeze([5, 10, 20, 50] as const);

/** 优先事项「状态优先」排序持久化前缀与上限（直接引用 `protocol/sidebar/list.ts`） */
export const PRIORITY_STATUS_SORT_STORAGE_PREFIX: string = PROTOCOL_PRIORITY_STATUS_SORT_STORAGE_PREFIX;
export const PRIORITY_STATUS_SORT_MAX_IDS: number = PROTOCOL_PRIORITY_STATUS_SORT_MAX_IDS;
export const PRIORITY_MAX_CLEAR_IDS: number = PROTOCOL_PRIORITY_MAX_CLEAR_IDS;

/**
 * 用户要求「状态优先」下沉延迟保护常量（直接引用 `protocol/sidebar/list.ts`）：
 * - 切离无草稿当前会话保留 4000ms 短缓冲；
 * - 切离含未发送草稿的当前会话延长至 10000ms；
 * - 非当前会话从待处理变为已消除保留 3000ms 防抖宽限；
 * - 仅因弹层菜单展开阻断下沉时按 250ms 轻量复查。
 */
export const PRIORITY_DEMOTION_LEAVE_DELAY_MS: number = PROTOCOL_PRIORITY_DEMOTION_LEAVE_DELAY_MS;
export const PRIORITY_DEMOTION_DRAFT_LEAVE_DELAY_MS: number = PROTOCOL_PRIORITY_DEMOTION_DRAFT_LEAVE_DELAY_MS;
export const PRIORITY_DEMOTION_IDLE_GRACE_MS: number = PROTOCOL_PRIORITY_DEMOTION_IDLE_GRACE_MS;
export const PRIORITY_DEMOTION_POPUP_RECHECK_MS: number = PROTOCOL_PRIORITY_DEMOTION_POPUP_RECHECK_MS;

/** 三端主会话已读 5000ms 防重复刷新抑制窗口（直接引用 `protocol/sidebar/list-state.ts`） */
export const SIDEBAR_READ_SUPPRESSION_WINDOW_MS: number = PROTOCOL_SIDEBAR_READ_SUPPRESSION_WINDOW_MS;

/** 并发更新导致 recentPriorityClearableComplete=false 时的有界退避重试序列（直接引用 `protocol/sidebar/list.ts`） */
export const PRIORITY_CLEARABLE_BACKOFF_DELAYS_MS: readonly number[] = PROTOCOL_PRIORITY_CLEARABLE_BACKOFF_DELAYS_MS;

/** 40s 删除请求转 pending 后核对原回执的退避轮询序列（直接引用 `protocol/sidebar/thread-deletion.ts::PENDING_DELETION_POLL_DELAYS`） */
export const PENDING_DELETION_POLL_DELAYS_MS: readonly number[] = Object.freeze([...PENDING_DELETION_POLL_DELAYS]);

/** 选中会话外部占用持续不一致时，距上一次补读至少间隔 3000ms 才允许再补读最后 1 次（直接引用 `protocol/sidebar/selected-thread-reconcile.ts::OWNERSHIP_RETRY_DELAY_MS`） */
export const OWNERSHIP_RETRY_DELAY_MS: number = PROTOCOL_OWNERSHIP_RETRY_DELAY_MS;

/** 会话删除事务 sessionStorage 键名（直接引用 `protocol/sidebar/deletion-state.ts::threadDeletionStorageKey`） */
export const THREAD_DELETION_STORAGE_KEY: string = PROTOCOL_THREAD_DELETION_STORAGE_KEY;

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
  readonly statusAuthoritative?: boolean;
  readonly sideThreadsComplete?: boolean;
  readonly sideThreadParents?: Readonly<Record<string, string>>;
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

/**
 * 并发防闪灰锁：
 * 用户要求：对齐线上效果，协议规则以旧模块为准，直接委托 `protocol/sidebar/list.ts::preserveClearablePriorityIds`。
 */
export function preserveClearableIdsOnConcurrentUpdate(
  prev: PriorityClearableSnapshot | null | undefined,
  next: PriorityClearableSnapshot,
  freshReturnedIds: ReadonlySet<string> | null = null,
): readonly string[] {
  const normalizeThreads = (list?: readonly SidebarThreadEntry[]) =>
    list?.map(item => (typeof item.hasUnreadTurn === "boolean" || typeof item.unread !== "boolean" ? item : { ...item, hasUnreadTurn: item.unread }));
  const normalizedNext = {
    ...next,
    ...(next.recent ? { recent: normalizeThreads(next.recent) } : {}),
    ...(next.pinnedThreads ? { pinnedThreads: normalizeThreads(next.pinnedThreads) } : {}),
  };
  return protocolPreserveClearablePriorityIds(prev, normalizedNext, freshReturnedIds) as readonly string[];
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

/**
 * 只读投影已知状态优先序：
 * 用户要求：协议规则以旧模块为准，直接委托 `protocol/sidebar/list.ts::projectPriorityIdsByKnownOrder`。
 */
export function projectRecentPriorityReadOnly(knownOrder: readonly string[] | null | undefined, baseIds: readonly string[]): readonly string[] {
  return protocolProjectPriorityIdsByKnownOrder(knownOrder, baseIds) as readonly string[];
}

/* ============================================================================
 * 5. 会话删除事务辅助（委托 protocol/sidebar/deletion-state.ts + thread-deletion.ts）
 * ========================================================================== */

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

/** 判定是否属于侧栏主会话行：直接委托 `protocol/sidebar/list-state.ts::isMainSidebarThreadItem`。 */
export function isMainSidebarThread(item: SidebarThreadEntry | null | undefined, sideIds?: ReadonlySet<string> | null): boolean {
  return Boolean(protocolIsMainSidebarThreadItem(item, sideIds));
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
  readonly showPinned?: boolean;
  readonly pinnedSort?: SidebarSortOrder;
  readonly recentLimit?: number;
  readonly nextCursor?: string | null;
  readonly hasMore?: boolean;
  readonly deletedThreadIds?: ReadonlySet<string>;
  readonly sideThreadIds?: ReadonlySet<string>;
  readonly statusAuthoritative?: boolean;
  readonly sideThreadsComplete?: boolean;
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
 * 1. 「优先事项」（按加入顺序或状态优先序排列，计算可清除已读 ID；只要已读且空闲无待处理即可移出，不受排序保护期限制）；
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
    showPinned = false,
    pinnedSort = "manual",
    recentLimit = DEFAULT_RECENT_LIMIT,
    nextCursor = null,
    hasMore = false,
    deletedThreadIds,
    sideThreadIds,
    statusAuthoritative = true,
    sideThreadsComplete = true,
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

  // 用户要求 App 添加及置顶的项目全部可见：项目所属 Codex 实例命中即可展示，不能要求先有会话。
  // 只筛选 Claude 时，共享项目仍按其匹配会话显示；关闭 Codex 后不凭空展示 Codex 空项目。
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

  const filteredRecent = sortSidebarThreads(
    mergedRecent.filter(item => isVisibleByInstance(item) && matchesSearchInRecent(normalizedQuery, item, projectNameById)),
    "updated_at",
  );
  const filteredById = new Map(filteredRecent.map(item => [item.id, item]));

  const priorityList: SidebarThreadEntry[] = [];
  for (const id of effectiveOrderedPriorityIds) {
    const matched = filteredById.get(id);
    if (matched) priorityList.push(matched);
  }

  const knownClearable = new Set(recentPriorityClearableIds);
  const clearableContext = { statusAuthoritative, sideThreadsComplete };
  // 用户要求：优先事项分组统一清除按钮与右键“移出分组”共用同一识别口径——
  // 1) 仅基于当前可见的 priorityList 计算，避免筛选/搜索态下误清除分组外不可见会话；
  // 2) 非权威展示缓存（statusAuthoritative === false）不解锁清除；
  // 3) 异常状态且无运行/等待/活跃队列的会话（含伴随未读或 status="failed"）直接允许移出，不再被 !isRecentPriorityPendingState 误杀；
  // 4) 非异常会话保持依赖服务端 recentPriorityClearableIds 且非待处理/非未验证/无队列。
  const clearablePriorityIds = !statusAuthoritative
    ? []
    : priorityList
        .filter(item => {
          if (protocolIsLocalPriorityThreadClearable(item, clearableContext, { allowError: true, requireError: true })) return true;
          if (!knownClearable.has(item.id) || isRecentPriorityPendingState(item)) return false;
          return item.statusUnverified !== true && item.requestsKnown !== false && item.running !== true;
        })
        .map(item => item.id);

  // 对齐旧基线 list.js:2028：以服务端 pinnedThreads 原序为主序（再补齐仅在 groups/recent 中标记 pinned: true 的兜底项），
  // 再按 pinnedSort（默认 manual 保序，updated_at 按最近活动时间降序）排序，避免被 recentThreads 时间序覆盖。
  const orderedPinnedCandidates: SidebarThreadEntry[] = [];
  const seenPinnedIds = new Set<string>();
  for (const item of pinnedThreads) {
    if (!item?.id || seenPinnedIds.has(item.id)) continue;
    const resolved = mergedById.get(item.id);
    if (!resolved) continue;
    seenPinnedIds.add(item.id);
    orderedPinnedCandidates.push(resolved);
  }
  for (const item of mergedRecent) {
    if (!pinnedIdSet.has(item.id) || seenPinnedIds.has(item.id)) continue;
    seenPinnedIds.add(item.id);
    orderedPinnedCandidates.push(item);
  }

  const visiblePinnedThreads = showPinned
    ? sortSidebarThreads(
        orderedPinnedCandidates.filter(item => isVisibleByInstance(item) && matchesSearchInRecent(normalizedQuery, item, projectNameById)),
        pinnedSort,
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
  // 按 6072e9be6 恢复（LP-0035 / LP-0080）：旧位置 assets/harness/features/sidebar/list.js:1879-1896；
  // 暴露冷启动展示缓存状态（statusAuthoritative）与目录完整性（complete），供 WorkspaceSidebar 透传只读投影与隐藏展示缓存清除按钮。
  sidebarStatusAuthoritative: boolean;
  sidebarComplete: boolean;
  sideThreadsComplete: boolean;
  // 按 6072e9be6 恢复（LP-0080）：旧位置 assets/harness/features/sidebar/list-state.js:591-612；
  // 维护侧边会话到父会话的映射以实时聚合 sideThreadAttention.activeQueue。
  sideThreadParents: Readonly<Record<string, string>>;
  priorityEpoch: string | null;
  priorityRevision: number | null;
  priorityClearingScope: string | null;
  priorityStatusOrder: PriorityStatusOrderRecord | null;
  priorityDemotionState: PriorityDemotionState;
  priorityRefreshSuppressions: Readonly<Record<string, number>>;
  /** 按 6072e9be6 恢复（LP-0740）：旧位置 assets/harness/features/sidebar/list.js:1919-1928；状态优先正式下沉且缺服务端清除资格时的后台补拉信号 */
  priorityDemotionRefreshSeq: number;
  lastDemotionRefreshIds: ReadonlyArray<string>;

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
  restoreLocalPreferences: (scopeOverride?: string) => SharedSidebarPreferences;
  persistLocalPreferences: (patch: Partial<SharedSidebarPreferences> & Readonly<Record<string, unknown>>, scopeOverride?: string) => SharedSidebarPreferences;
  ownsPreferenceStorageEvent: (event: { readonly key?: string | null }, scopeOverride?: string | null) => boolean;
  handleSidebarPreferenceStorageEvent: (event: { readonly key?: string | null; readonly newValue?: string | null }) => boolean;
  syncSharedPreferences: (params: {
    readonly scope: string;
    readonly epoch?: string;
    readonly ready?: boolean;
    readonly error?: string | null;
    readonly sidebar?: SharedSidebarPreferences | null;
    /** 按 6072e9be6 恢复（LP-0733）：同步共享设置中的 sessionFilter 偏好至 sidebarStore。 */
    readonly sessionFilter?: InstanceFilterValue | string | null;
    readonly instances?: readonly WorkspaceInstanceSummary[];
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
  setInstanceFilter: (filter: InstanceFilterValue | string, instances?: readonly WorkspaceInstanceSummary[]) => void;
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
  syncSideActiveQueue: (
    threadId: string,
    snapshot: unknown,
  ) => { readonly hasActiveQueue: boolean; readonly parentThreadId: string | null; readonly parentHasActiveQueue: boolean };
  setPriorityClearingScope: (scope: string | null) => void;
  applyPriorityClearResult: (
    result: PriorityClearReceiptResult,
    submittedCount?: number,
  ) => { readonly applied: boolean; readonly needsBackgroundRefresh: boolean };
  removeFromPriorityLocally: (threadIds: readonly string[]) => void;
  markPriorityThreadClearable: (threadId: string) => void;
  registerPriorityRefreshSuppression: (key: string, ttlMs?: number) => void;
  clearPriorityRefreshSuppression: (key: string) => void;
  isPriorityRefreshSuppressed: (key: string) => boolean;
  /**
   * 浏览器多标签页/多窗口共享同一授权 scope 时，监听其他页对状态优先序的写入或清空：
   * 严格只做只读投影重绘，绝不在 storage 回调中回写或删写 localStorage，杜绝跨页乒乓循环与陈旧快照覆写新序。（LP-0190 按 6072e9be6 恢复）
   */
  handlePriorityOrderStorageEvent: (
    event: { readonly key?: string | null; readonly newValue?: string | null },
    options?: { readonly documentHidden?: boolean },
  ) => "ignored" | "deferred" | "cleared" | "projected";
  evaluatePriorityStatusOrder: (params: {
    readonly baseIds: readonly string[];
    readonly pendingById: ReadonlyMap<string, boolean>;
    readonly focusedThreadId?: string | null;
    readonly hasUnsentDraft?: (threadId: string) => boolean;
    readonly readOnlyProjection?: boolean;
    readonly complete?: boolean;
    readonly statusAuthoritative?: boolean;
    readonly hasUnverified?: boolean;
    /** 按 6072e9be6 恢复（LP-0740）：离线或页面隐藏时为 false，禁止在未补拉时提前清除 deferredReadRefreshIds */
    readonly canRefreshClearable?: boolean;
    readonly onDemotionSettled?: (demotedIds: readonly string[]) => void;
  }) => {
    readonly order: readonly string[];
    readonly effectivePending: ReadonlyMap<string, boolean>;
    readonly demotedIds: ReadonlySet<string>;
    readonly protectedIds: ReadonlySet<string>;
  };
  requestPriorityDemotionRefresh: (demotedIds: readonly string[]) => void;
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
  // 按 6072e9be6 恢复（LP-0310）：旧位置 assets/harness/recovery-store.js:5-44；
  // 复用 SidebarPreferenceStore 执行按授权 scope 隔离的本地持久化、未知字段/损坏 JSON/未来版本过滤、空 scope 校验与 storage 事件匹配。
  const getPreferenceStore = () => {
    const storage = getLocalStorage();
    return (
      createSidebarPreferenceStore as unknown as (opts?: { readonly storage?: StorageLike | null; readonly prefix?: string }) => {
        readonly read: (scope: string) => SharedSidebarPreferences;
        readonly write: (scope: string, patch: Readonly<Record<string, unknown>>) => SharedSidebarPreferences;
        readonly ownsStorageEvent: (scope: string | null | undefined, event: { readonly key?: string | null }) => boolean;
      }
    )({ storage });
  };
  const buildLocalPreferencePatch = (prefs: SharedSidebarPreferences, current: SidebarStoreState): Partial<SidebarStoreState> | null => {
    if (!prefs || Object.keys(prefs).length === 0) return null;
    const patch: {
      viewMode?: SidebarViewMode;
      chatsSort?: SidebarSortOrder;
      projectsSort?: SidebarSortOrder;
      pinnedSort?: SidebarSortOrder;
      showPinned?: boolean;
      prioritySort?: PrioritySortMode;
    } = {};
    if (prefs.mode === "project" || prefs.mode === "list") {
      patch.viewMode = fromSharedSidebarMode(prefs.mode, current.viewMode);
    }
    if (prefs.chats === "manual" || prefs.chats === "updated_at") patch.chatsSort = prefs.chats;
    if (prefs.projects === "manual" || prefs.projects === "updated_at") patch.projectsSort = prefs.projects;
    if (prefs.pinned === "manual" || prefs.pinned === "updated_at") patch.pinnedSort = prefs.pinned;
    // 用户要求最近视图可勾选显示“置顶”分组；仅保存本客户端选择，不改变会话实际置顶状态。（LP-0310 按 6072e9be6 恢复）
    if (typeof prefs.showPinned === "boolean") patch.showPinned = prefs.showPinned;
    // 用户要求最近会话“优先事项”支持在“加入顺序”（default）与“状态优先”（status）之间互斥切换。（LP-0310 按 6072e9be6 恢复）
    if (prefs.prioritySort === "default" || prefs.prioritySort === "status") patch.prioritySort = prefs.prioritySort;
    return Object.keys(patch).length > 0 ? patch : null;
  };

  // 运行时定时器句柄表（独立于 Zustand 不可变状态快照，避免不可序列化对象进入 state）
  const demotionTimers = new Map<string, unknown>();
  let popupRecheckTimer: unknown = null;
  const readSuppressionTimers = new Map<string, unknown>();
  let readSuppressionTokenSeq = 0;
  // 按 6072e9be6 恢复（LP-0326）：旧位置 assets/harness/features/sidebar/actions.js:329
  // token 永不归零，避免切 epoch 或授权 A -> B -> A 切回后旧周期迟到请求误清当前在途目标。
  let prioritySortTokenSeq = 0;
  let showPinnedTokenSeq = 0;
  let prioritySnapshotReadOnly = false;
  const sideActiveQueues = new Map<string, boolean>();
  const deletionPollTimers = new Map<string, unknown>();
  let observedPriorityStorageRaw: string | null = null;
  let deferredPressPriorityInput: Parameters<SidebarStoreState["evaluatePriorityStatusOrder"]>[0] | null = null;
  let deferredPressStorageEvent: { readonly newValue: string | null } | null = null;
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

  const readRawPersistedPriorityOrder = (scope: string): { readonly available: boolean; readonly raw: string | null } => {
    const storage = getLocalStorage();
    const key = recentPriorityOrderStorageKey(scope);
    if (!storage || !key) return { available: false, raw: null };
    try {
      const raw = storage.getItem(key);
      return { available: true, raw: typeof raw === "string" ? raw : null };
    } catch {
      return { available: false, raw: null };
    }
  };

  const persistPriorityStatusOrder = (
    scope: string,
    orderRecord: PriorityStatusOrderRecord,
    observedDiskRaw: string | null,
  ): { readonly serialized: string; readonly persisted: boolean } => {
    const storage = getLocalStorage();
    const key = recentPriorityOrderStorageKey(scope);
    if (!storage || !key) return { serialized: "", persisted: false };
    const order = orderRecord.order.slice(0, PRIORITY_STATUS_SORT_MAX_IDS);
    const pending = order.filter(id => orderRecord.pending[id] === true);
    const serialized = JSON.stringify({ version: 1, order, pending });
    if (serialized === observedDiskRaw) return { serialized, persisted: true };
    try {
      storage.setItem(key, serialized);
      return { serialized, persisted: true };
    } catch {
      return { serialized, persisted: false };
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
    // 对齐后端默认 preferences.pinned = "manual" 与旧基线 list.js:1471，默认保持服务端置顶原序
    pinnedSort: "manual" as SidebarSortOrder,
    showPinned: false,
    // 用户要求最近会话“优先事项”默认使用状态优先（status），与服务端 shared_settings.rs 同源。
    prioritySort: "status" as PrioritySortMode,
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
    sidebarStatusAuthoritative: true,
    sidebarComplete: true,
    sideThreadsComplete: true,
    sideThreadParents: {} as Readonly<Record<string, string>>,
    priorityEpoch: null as string | null,
    priorityRevision: null as number | null,
    priorityClearingScope: null as string | null,
    priorityStatusOrder: null as PriorityStatusOrderRecord | null,
    priorityDemotionState: createInitialDemotionState(),
    priorityRefreshSuppressions: {} as Readonly<Record<string, number>>,
    priorityDemotionRefreshSeq: 0,
    lastDemotionRefreshIds: [] as ReadonlyArray<string>,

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
      return String(protocolManualUnreadHoldKey(trimmed, resolvedScope));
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
        prioritySnapshotReadOnly = false;
        sideActiveQueues.clear();
        deferredPressPriorityInput = null;
        deferredPressStorageEvent = null;
        let restoredLocalPrefs: SharedSidebarPreferences = {};
        if (normalized && getLocalStorage()) {
          try {
            restoredLocalPrefs = getPreferenceStore().read(normalized);
          } catch {}
        }
        set(state => {
          const localPatch = buildLocalPreferencePatch(restoredLocalPrefs, state);
          return {
            scope: normalized,
            ...(localPatch ?? {}),
            sharedPreferencesReady: false,
            sharedPreferencesError: null,
            collapsedProjectIds: [],
            expandedProjectLimits: {},
            collapsedSectionIds: [],
            readRefreshSuppressions: {},
            deferredReadRefreshIds: [],
            priorityRefreshSuppressions: {},
            priorityStatusOrder: null,
            priorityDemotionState: { ...createInitialDemotionState(), scope: normalized || null },
            lastDemotionRefreshIds: [],
            lastReconcileSignal: null,
            pendingTargets: {
              ...state.pendingTargets,
              scope: normalized,
              prioritySort: null,
              showPinned: null,
            },
            revision: state.revision + 1,
          };
        });
      },

      // 按 6072e9be6 恢复（LP-0310）：旧位置 assets/harness/recovery-store.js:5-44
      restoreLocalPreferences: scopeOverride => {
        const targetScope = scopeOverride !== undefined ? scopeOverride : get().scope;
        const prefs = getPreferenceStore().read(targetScope);
        const current = get();
        const patch = buildLocalPreferencePatch(prefs, current);
        if (patch) {
          set(state => ({ ...patch, revision: state.revision + 1 }));
        }
        return prefs;
      },

      persistLocalPreferences: (patch, scopeOverride) => {
        const targetScope = scopeOverride !== undefined ? scopeOverride : get().scope;
        const persisted = getPreferenceStore().write(targetScope, patch);
        const current = get();
        if (!current.scope || current.scope === targetScope) {
          const nextPatch = buildLocalPreferencePatch(persisted, current);
          if (nextPatch) {
            set(state => ({ ...nextPatch, revision: state.revision + 1 }));
          }
        }
        return persisted;
      },

      ownsPreferenceStorageEvent: (event, scopeOverride) => {
        const targetScope = scopeOverride !== undefined ? scopeOverride : get().scope;
        return getPreferenceStore().ownsStorageEvent(targetScope, event);
      },

      handleSidebarPreferenceStorageEvent: event => {
        const currentScope = get().scope;
        if (!currentScope || !getPreferenceStore().ownsStorageEvent(currentScope, event)) return false;
        let prefs: SharedSidebarPreferences = {};
        try {
          prefs = getPreferenceStore().read(currentScope);
        } catch {
          return false;
        }
        const patch = buildLocalPreferencePatch(prefs, get());
        if (patch) {
          set(state => ({ ...patch, revision: state.revision + 1 }));
        }
        return true;
      },

      syncSharedPreferences: ({ scope, epoch = "", ready = true, error = null, sidebar, sessionFilter, instances }) => {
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
          sidebar?.prioritySort === "status" ? "status" : sidebar?.prioritySort === "default" ? "default" : scopeChanged ? "status" : current.prioritySort;
        const nextInstanceFilter: InstanceFilterValue =
          sessionFilter !== undefined ? normalizeInstanceFilter(sessionFilter, instances) : scopeChanged ? "all" : current.instanceFilter;

        if (ready && nextPrioritySort !== "status") {
          clearDemotionTimers();
          clearPersistedPriorityOrder(scope);
        }
        // 按 6072e9be6 恢复（LP-0741 / LP-0310）：服务端权威确认共享侧栏偏好后同步落盘，
        // 供同 scope 重载冷启动或后续共享设置读取失败（如 GET 500）时保留上次已确认视图而不修改 sharedPreferencesReady。
        if (ready && scope && sidebar && getLocalStorage()) {
          try {
            getPreferenceStore().write(scope, sidebar as Readonly<Record<string, unknown>>);
          } catch {}
        }

        set(state => ({
          scope,
          sharedPreferencesReady: ready,
          sharedPreferencesEpoch: epoch,
          sharedPreferencesError: error,
          pendingTargets: nextPendingTargets,
          viewMode: nextViewMode,
          chatsSort: sidebar?.chats !== undefined ? normalizeSortOrder(sidebar.chats, scopeChanged ? "updated_at" : state.chatsSort) : state.chatsSort,
          projectsSort:
            sidebar?.projects !== undefined ? normalizeSortOrder(sidebar.projects, scopeChanged ? "updated_at" : state.projectsSort) : state.projectsSort,
          pinnedSort:
            sidebar?.pinned !== undefined
              ? normalizeSortOrder(sidebar.pinned, scopeChanged ? "manual" : state.pinnedSort)
              : scopeChanged
                ? "manual"
                : state.pinnedSort,
          showPinned: nextShowPinned,
          prioritySort: nextPrioritySort,
          instanceFilter: nextInstanceFilter,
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
        const normalized: PrioritySortMode = sort === "default" ? "default" : "status";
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
        const token = ++prioritySortTokenSeq;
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
        if (
          state.pendingTargets.scope !== state.scope ||
          state.pendingTargets.epoch !== state.sharedPreferencesEpoch ||
          state.pendingTargets.prioritySortToken !== token
        ) {
          return;
        }
        set(s => ({
          pendingTargets: { ...s.pendingTargets, prioritySort: null },
          revision: s.revision + 1,
        }));
      },

      hasPendingPrioritySort: () => get().pendingTargets.prioritySort !== null,

      beginPendingShowPinned: target => {
        const token = ++showPinnedTokenSeq;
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
        if (
          state.pendingTargets.scope !== state.scope ||
          state.pendingTargets.epoch !== state.sharedPreferencesEpoch ||
          state.pendingTargets.showPinnedToken !== token
        ) {
          return;
        }
        set(s => ({
          pendingTargets: { ...s.pendingTargets, showPinned: null },
          revision: s.revision + 1,
        }));
      },

      setInstanceFilter: (filter, instances) => {
        const normalized = normalizeInstanceFilter(filter, instances);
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
        // 按 v0.1.3 基线还原（UIP-0092 / dialog.js:1451）：修改每项目默认展示条数时清空单组展开覆盖计数。
        set(state => ({ projectThreadLimit: normalized, expandedProjectLimits: {}, revision: state.revision + 1 }));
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
        const isDisplayCacheSnapshot = snapshot.statusAuthoritative === false;
        const mergedClearableIds = isDisplayCacheSnapshot ? [] : preserveClearableIdsOnConcurrentUpdate(prevSnapshot, snapshot, freshReturnedIds);
        const nextPriorityIds = Array.isArray(snapshot.recentPriorityIds) ? [...new Set(snapshot.recentPriorityIds)] : state.recentPriorityIds;
        // 按 6072e9be6 恢复（LP-0326 / LP-0035 / LP-0080）：旧位置 assets/harness/features/sidebar/list.js:1879-1890
        // 冷启动缓存、mergeIncompleteSidebar 保留的未核验条目，以及 complete:false 目录尚未补齐的缺项，
        // 均保持只读投影，防止把未加载或剥离状态的待处理会话误落盘为已消除；展示缓存阶段同时清空可写清除资格。
        let hasUnverifiedPriority = isDisplayCacheSnapshot;
        if (!hasUnverifiedPriority && (snapshot.complete === false || snapshot.recent || snapshot.pinnedThreads)) {
          if (snapshot.complete === false && !snapshot.recent && !snapshot.pinnedThreads) {
            hasUnverifiedPriority = true;
          } else {
            const mergedById = new Map<string, SidebarThreadEntry & { readonly statusUnverified?: boolean }>();
            for (const item of [...(snapshot.recent ?? []), ...(snapshot.pinnedThreads ?? [])]) {
              if (item?.id && !mergedById.has(item.id)) {
                mergedById.set(item.id, item as SidebarThreadEntry & { readonly statusUnverified?: boolean });
              }
            }
            for (const id of nextPriorityIds) {
              const item = mergedById.get(id);
              if (item?.statusUnverified === true || (!item && snapshot.complete === false)) {
                hasUnverifiedPriority = true;
                break;
              }
            }
          }
        }
        prioritySnapshotReadOnly = hasUnverifiedPriority;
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

        const nextSideThreadParents =
          snapshot.sideThreadParents && typeof snapshot.sideThreadParents === "object" ? { ...snapshot.sideThreadParents } : state.sideThreadParents;
        if (snapshot.sideThreadParents && typeof snapshot.sideThreadParents === "object") {
          for (const sideId of [...sideActiveQueues.keys()]) {
            if (!Object.hasOwn(nextSideThreadParents, sideId)) sideActiveQueues.delete(sideId);
          }
        }

        set(s => ({
          recentPriorityIds: nextPriorityIds,
          recentPriorityClearableIds: mergedClearableIds,
          recentPriorityClearableComplete: nextClearableComplete,
          sidebarStatusAuthoritative: !isDisplayCacheSnapshot,
          sidebarComplete: snapshot.complete !== false,
          sideThreadsComplete: snapshot.sideThreadsComplete !== false,
          sideThreadParents: nextSideThreadParents,
          priorityEpoch: nextEpoch,
          priorityRevision: nextRev,
          deferredReadRefreshIds: nextDeferred,
          revision: s.revision + 1,
        }));
      },

      // 按 6072e9be6 恢复（LP-0080）：旧位置 assets/harness/features/sidebar/list-state.js:577-612（applySidebarThreadQueue）
      // 统一委托 sidebarActiveQueueFromSnapshot 计算活跃队列态，并按 sideThreadParents 聚合父会话 sideThreadAttention.activeQueue。
      syncSideActiveQueue: (threadId, snapshot) => {
        const hasActiveQueue = Boolean(protocolSidebarActiveQueueFromSnapshot(snapshot));
        const parents = get().sideThreadParents;
        const rawParent = typeof threadId === "string" && threadId ? parents[threadId] : undefined;
        const parentThreadId = typeof rawParent === "string" && rawParent && rawParent !== threadId ? rawParent : null;
        if (!parentThreadId) {
          return { hasActiveQueue, parentThreadId: null, parentHasActiveQueue: false };
        }
        if (hasActiveQueue) sideActiveQueues.set(threadId, true);
        else sideActiveQueues.delete(threadId);
        const parentHasActiveQueue = Object.entries(parents).some(([sideId, ownerId]) => ownerId === parentThreadId && sideActiveQueues.get(sideId) === true);
        return { hasActiveQueue, parentThreadId, parentHasActiveQueue };
      },

      setPriorityClearingScope: scope => {
        if (get().priorityClearingScope === scope) return;
        set(state => ({ priorityClearingScope: scope, revision: state.revision + 1 }));
      },

      applyPriorityClearResult: (result, submittedCount = 0) => {
        const state = get();
        // 用户要求：对齐线上效果，协议规则以旧模块为准；委托 `protocol/sidebar/list.ts::evaluatePriorityClearResult` 执行版本防倒写裁决。
        const evaluated = protocolEvaluatePriorityClearResult(
          {
            priorityRevision: state.priorityRevision,
            priorityEpoch: state.priorityEpoch,
            recentPriorityClearableIds: state.recentPriorityClearableIds,
            recentPriorityClearableComplete: state.recentPriorityClearableComplete,
          },
          result,
          submittedCount,
        );
        if (!evaluated.applied) {
          return {
            applied: false,
            needsBackgroundRefresh: Boolean(evaluated.needsBackgroundRefresh),
          };
        }

        set(s => ({
          recentPriorityIds: evaluated.nextPriorityIds,
          recentPriorityClearableIds: evaluated.nextClearableIds,
          priorityRevision: evaluated.nextPriorityRevision,
          priorityEpoch: evaluated.nextPriorityEpoch,
          revision: s.revision + 1,
        }));

        return {
          applied: true,
          needsBackgroundRefresh: Boolean(evaluated.needsBackgroundRefresh),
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

      markPriorityThreadClearable: threadId => {
        if (!threadId) return;
        const state = get();
        if (!state.sidebarStatusAuthoritative || !state.recentPriorityIds.includes(threadId)) return;
        const alreadyClearable = state.recentPriorityClearableIds.includes(threadId);
        const hadDeferred = state.deferredReadRefreshIds.includes(threadId);
        if (alreadyClearable && !hadDeferred) return;
        set(s => ({
          recentPriorityClearableIds: alreadyClearable ? s.recentPriorityClearableIds : [...s.recentPriorityClearableIds, threadId],
          deferredReadRefreshIds: hadDeferred ? s.deferredReadRefreshIds.filter(id => id !== threadId) : s.deferredReadRefreshIds,
          revision: s.revision + 1,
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

      // 按 6072e9be6 恢复（LP-0036）：旧位置 assets/harness/features/sidebar/list.js:564,571,615,619；
      // clearRecentPriority 未生效、作用域切换或请求失败时撤销预先登记的回声抑制键，避免误抑后续广播。
      clearPriorityRefreshSuppression: key => {
        if (!key || !Object.hasOwn(get().priorityRefreshSuppressions, key)) return;
        const next = { ...get().priorityRefreshSuppressions };
        delete next[key];
        set(state => ({ priorityRefreshSuppressions: next, revision: state.revision + 1 }));
      },

      isPriorityRefreshSuppressed: key => {
        if (!key) return false;
        const exp = get().priorityRefreshSuppressions[key];
        return typeof exp === "number" && exp >= now();
      },

      // 浏览器多标签页/多窗口共享同一授权 scope 时，监听其他页对状态优先序的写入或清空：
      // 严格只做只读投影重绘，绝不在 storage 回调中回写或删写 localStorage，杜绝跨页乒乓循环与陈旧快照覆写新序。（LP-0190 按 6072e9be6 恢复）
      handlePriorityOrderStorageEvent: (event, opts = {}) => {
        const state = get();
        const scope = state.scope;
        const key = recentPriorityOrderStorageKey(scope);
        const eventKey = event?.key ?? null;
        if (!key || (eventKey !== null && eventKey !== key)) return "ignored";
        const nextRaw = typeof event?.newValue === "string" ? event.newValue : null;
        if (state.priorityDemotionState.pressingSidebar && opts.documentHidden !== true && state.prioritySort === "status") {
          deferredPressStorageEvent = { newValue: nextRaw };
          return "deferred";
        }
        observedPriorityStorageRaw = null;
        if (nextRaw === null) {
          clearDemotionTimers();
          set(s => ({
            priorityStatusOrder: null,
            priorityDemotionState: { ...s.priorityDemotionState, entries: {} },
            revision: s.revision + 1,
          }));
          return "cleared";
        }
        if (opts.documentHidden === true || state.prioritySort !== "status") {
          if (state.priorityStatusOrder !== null) {
            set(s => ({ priorityStatusOrder: null, revision: s.revision + 1 }));
          }
          return "ignored";
        }
        const parsed = parsePersistedPriorityStatusOrder(nextRaw);
        if (parsed) {
          observedPriorityStorageRaw = parsed.observedRaw;
          set(s => ({
            priorityStatusOrder: { order: parsed.order, pending: parsed.pending },
            revision: s.revision + 1,
          }));
        } else {
          observedPriorityStorageRaw = nextRaw;
          set(s => ({ priorityStatusOrder: null, revision: s.revision + 1 }));
        }
        return "projected";
      },

      evaluatePriorityStatusOrder: input => {
        const {
          baseIds,
          pendingById,
          focusedThreadId = null,
          hasUnsentDraft,
          readOnlyProjection = false,
          complete,
          statusAuthoritative,
          hasUnverified = false,
          canRefreshClearable = true,
          onDemotionSettled,
        } = input;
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

        // 按 6072e9be6 恢复（LP-0190 / LP-0044）：旧位置 assets/harness/features/sidebar/list.js:1265-1335, 1388；
        // 按压守卫激活期间延后权威重排与落盘，待松手解锁后再按是否夹杂权威刷新决定只读投影或权威演进。
        if (state.priorityDemotionState.pressingSidebar) {
          if (!readOnlyProjection) {
            deferredPressPriorityInput = input;
          }
          return {
            order: projectRecentPriorityReadOnly(state.priorityStatusOrder?.order ?? null, baseIds),
            effectivePending: pendingById,
            demotedIds: new Set<string>(),
            protectedIds: new Set<string>(Object.keys(state.priorityDemotionState.entries)),
          };
        }

        const { available, raw } = scope ? readRawPersistedPriorityOrder(scope) : { available: false, raw: null };

        // 只读投影（冷启动缓存、未核验条目或目录不完整）：严格只读取已保存次序，不覆写状态机或 localStorage
        const effectiveReadOnlyProjection =
          readOnlyProjection || prioritySnapshotReadOnly || complete === false || statusAuthoritative === false || hasUnverified === true;
        if (effectiveReadOnlyProjection) {
          let knownOrder: readonly string[] | null = null;
          let externalOrder: PriorityStatusOrderRecord | null = null;
          if (state.priorityStatusOrder && (!available || raw === observedPriorityStorageRaw)) {
            knownOrder = state.priorityStatusOrder.order;
          } else if (available) {
            const parsed = parsePersistedPriorityStatusOrder(raw);
            if (parsed) {
              knownOrder = parsed.order;
              externalOrder = { order: parsed.order, pending: parsed.pending };
              observedPriorityStorageRaw = parsed.observedRaw;
            } else {
              observedPriorityStorageRaw = raw;
            }
          }
          if (externalOrder) {
            set(s => ({ priorityStatusOrder: externalOrder, revision: s.revision + 1 }));
          }
          return {
            order: projectRecentPriorityReadOnly(knownOrder, baseIds),
            effectivePending: pendingById,
            demotedIds: new Set<string>(),
            protectedIds: new Set<string>(),
          };
        }

        // 从内存或 localStorage 恢复上一帧演进态：仅当磁盘未发生外部改写（raw === observedPriorityStorageRaw）时复用内存态，
        // 配额满时 observedPriorityStorageRaw 保留陈旧磁盘 raw 以防回滚，外部标签页改写磁盘时仍能立即感知。（LP-0190 按 6072e9be6 恢复）
        let previous: PriorityStatusOrderRecord | null = null;
        if (state.priorityStatusOrder && (!available || raw === observedPriorityStorageRaw)) {
          previous = state.priorityStatusOrder;
        } else if (available) {
          const parsed = parsePersistedPriorityStatusOrder(raw);
          if (parsed) {
            previous = { order: parsed.order, pending: parsed.pending };
            observedPriorityStorageRaw = parsed.observedRaw;
          } else {
            observedPriorityStorageRaw = raw;
          }
        } else {
          observedPriorityStorageRaw = null;
        }

        const currentNow = now();
        const blocked = state.isPriorityDemotionBlocked();
        const prevDemotion = state.priorityDemotionState;
        const prevEntries: Readonly<Record<string, PriorityDemotionEntry>> = prevDemotion.scope === scope ? prevDemotion.entries : {};
        if (prevDemotion.scope !== scope) {
          clearDemotionTimers();
        }

        // 首次切入「状态优先」尚无上一帧演进态时，按真实状态一次性分层，不人为滞留旧已读会话
        if (!previous || previous.order.length === 0) {
          clearDemotionTimers();
          const initialEffective = new Map<string, boolean>();
          for (const id of baseIds) {
            if (pendingById.has(id)) initialEffective.set(id, pendingById.get(id) === true);
          }
          const nextOrder = reconcileRecentPriorityStatusState(null, baseIds, initialEffective);
          if (scope) {
            const { serialized, persisted } = persistPriorityStatusOrder(scope, nextOrder, available ? raw : null);
            observedPriorityStorageRaw = available ? (persisted ? serialized : raw) : null;
          }
          set(s => ({
            priorityStatusOrder: nextOrder,
            priorityDemotionState: { ...s.priorityDemotionState, scope: scope || null, entries: {} },
            revision: s.revision + 1,
          }));
          return { order: nextOrder.order, effectivePending: initialEffective, demotedIds: new Set<string>(), protectedIds: new Set<string>() };
        }

        // 用户要求：对齐线上效果，协议规则以旧模块为准；委托 `protocol/sidebar/list.ts::stepPriorityDemotionState` 推进下沉状态机，Store 只负责调度定时器与投影。
        const stepped = protocolStepPriorityDemotionState({
          previousPending: previous.pending,
          baseIds,
          pendingById,
          existingEntries: prevEntries,
          nowMs: currentNow,
          focusedId: focusedThreadId,
          blocked,
          popupOnlyBlock: !prevDemotion.pressingSidebar && !prevDemotion.hoveringPriorityArea,
          hasUnsentDraft,
        });

        for (const id of stepped.removedIds as Set<string>) {
          const timerId = demotionTimers.get(id);
          if (timerId !== undefined) {
            clearTimer(timerId);
            demotionTimers.delete(id);
          }
        }

        const nextEntries: Record<string, PriorityDemotionEntry> = {};
        for (const [id, entry] of stepped.nextEntries as Map<string, PriorityDemotionEntry>) {
          nextEntries[id] = entry;
          const dueAt = (stepped.scheduledDueAt as Map<string, number>).get(id);
          if (dueAt !== undefined) {
            const prevEntry = prevEntries[id];
            if (!prevEntry || prevEntry.mode !== entry.mode || prevEntry.dueAt !== entry.dueAt || !demotionTimers.has(id)) {
              scheduleDemotionWakeup(id, dueAt, currentNow);
            }
          }
        }

        const effectivePending = stepped.effectivePending as Map<string, boolean>;
        const demotedIds = stepped.demotedIds as Set<string>;
        const protectedIds = stepped.protectedIds as Set<string>;
        const needsPopupRecheck = Boolean(stepped.needsPopupRecheck);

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
        if (scope) {
          // 配额满导致 setItem 失败时保留本次观察到的磁盘 raw，避免下一帧误判为跨页修改而将内存最新序回滚到旧快照。（LP-0190 按 6072e9be6 恢复）
          const { serialized, persisted } = persistPriorityStatusOrder(scope, nextOrder, available ? raw : null);
          observedPriorityStorageRaw = available ? (persisted ? serialized : raw) : null;
        }

        // 若有正式下沉的会话且当前在线可补拉，同步从 deferredReadRefreshIds 消重；离线未补拉时保留待补拉标记（LP-0740 按 6072e9be6 恢复）
        const nextDeferred =
          demotedIds.size > 0 && canRefreshClearable !== false ? state.deferredReadRefreshIds.filter(id => !demotedIds.has(id)) : state.deferredReadRefreshIds;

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

      requestPriorityDemotionRefresh: demotedIds => {
        if (!Array.isArray(demotedIds) || demotedIds.length === 0) return;
        set(state => ({
          priorityDemotionRefreshSeq: state.priorityDemotionRefreshSeq + 1,
          lastDemotionRefreshIds: [...demotedIds],
          revision: state.revision + 1,
        }));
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
        if (!next) {
          const pendingAuth = deferredPressPriorityInput;
          const pendingStorage = deferredPressStorageEvent;
          deferredPressPriorityInput = null;
          deferredPressStorageEvent = null;
          if (pendingAuth) {
            if (pendingStorage) {
              observedPriorityStorageRaw = null;
              if (pendingStorage.newValue === null) {
                clearDemotionTimers();
                set(s => ({
                  priorityStatusOrder: null,
                  priorityDemotionState: { ...s.priorityDemotionState, entries: {} },
                  revision: s.revision + 1,
                }));
              }
            }
            get().evaluatePriorityStatusOrder(pendingAuth);
            return;
          }
          if (pendingStorage) {
            const scope = get().scope;
            const key = recentPriorityOrderStorageKey(scope);
            if (key) {
              get().handlePriorityOrderStorageEvent({ key, newValue: pendingStorage.newValue }, { documentHidden: false });
            }
            return;
          }
          triggerDemotionCheckIfUnblocked();
        }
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
        deferredPressPriorityInput = null;
        deferredPressStorageEvent = null;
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
          // 用户要求：对齐线上效果，协议规则以旧模块为准；委托 `protocol/sidebar/deletion-state.ts::parseRestoredThreadDeletionRecords` 执行格式校验与 submitting -> unknown 降级。
          const records = protocolParseRestoredThreadDeletionRecords(raw) as Array<Record<string, unknown>>;
          const restored: Record<string, ThreadDeletionRecord> = { ...get().deletions };
          for (const rec of records) {
            const threadId = String(rec.threadId);
            const deviceId = String(rec.deviceId);
            const key = threadDeletionKey(threadId, deviceId);
            restored[key] = {
              id: typeof rec.id === "string" ? rec.id : "",
              deviceId,
              threadId,
              title: typeof rec.title === "string" ? rec.title : "未命名会话",
              state: rec.state as ThreadDeletionState,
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

        // 用户要求：对齐线上效果，协议规则以旧模块为准；委托 `protocol/sidebar/thread-deletion.ts::evaluateThreadDeletionOutcome` 执行删除回执裁决。
        const evaluated = protocolEvaluateThreadDeletionOutcome(threadId, outcome, {
          currentAttempt: current?.pollAttempt ?? 0,
        }) as {
          readonly nextState: ThreadDeletionState | "cleared";
          readonly nextPollDelayMs: number | null;
          readonly nextAttempt: number;
          readonly noticeMessage: string;
          readonly isErrorNotice: boolean;
        };

        if (evaluated.nextState === "deleted") {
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
        } else if (evaluated.nextState === "cleared") {
          get().clearDeletionPoll(threadId, resolvedDevice);
          const nextDeletions = { ...get().deletions };
          delete nextDeletions[key];
          persistDeletions(nextDeletions, false);
          set(state => ({ deletions: nextDeletions, revision: state.revision + 1 }));
        } else {
          if (evaluated.nextState !== "pending") {
            get().clearDeletionPoll(threadId, resolvedDevice);
          }
          const nextRecord: ThreadDeletionRecord = {
            ...baseRecord,
            state: evaluated.nextState,
            time: now(),
            pollAttempt: evaluated.nextAttempt,
            message: outcome.message,
          };
          const nextDeletions = { ...get().deletions, [key]: nextRecord };
          persistDeletions(nextDeletions, false);
          set(state => ({ deletions: nextDeletions, revision: state.revision + 1 }));
        }

        return {
          nextState: evaluated.nextState,
          nextPollDelayMs: evaluated.nextPollDelayMs,
          noticeMessage: evaluated.noticeMessage,
          isErrorNotice: evaluated.isErrorNotice,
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
        // 用户要求：对齐线上效果，协议规则以旧模块为准；直接委托 `protocol/sidebar/list-state.ts::applySidebarReadSuppressionToItems`。
        return protocolApplySidebarReadSuppressionToItems(items, suppressions) as typeof items & Array<(typeof items)[number]>;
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
        deferredPressPriorityInput = null;
        deferredPressStorageEvent = null;
      },

      reset: () => {
        clearDemotionTimers();
        clearReadSuppressionTimers();
        clearAllDeletionPollTimers();
        selectedReconciler.reset();
        observedPriorityStorageRaw = null;
        prioritySnapshotReadOnly = false;
        sideActiveQueues.clear();
        deferredPressPriorityInput = null;
        deferredPressStorageEvent = null;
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

/**
 * 浏览器多标签页/多窗口共享同一授权 scope 时，监听其他页对状态优先序的写入或清空：
 * 严格只做只读投影重绘，绝不在 storage 回调中回写或删写 localStorage，杜绝跨页乒乓循环与陈旧快照覆写新序。（LP-0190 / LP-0224 按 6072e9be6 恢复）
 */
export function installSidebarPriorityStorageSync(options: {
  readonly win?: {
    addEventListener: (type: string, listener: (event: unknown) => void) => void;
    removeEventListener: (type: string, listener: (event: unknown) => void) => void;
  } | null;
  readonly doc?: {
    readonly hidden?: boolean;
    readonly documentElement?: {
      readonly getAttribute?: (name: string) => string | null;
      readonly dataset?: { readonly pageHidden?: string };
    } | null;
  } | null;
  readonly sidebarStore: SidebarStoreHook;
}): () => void {
  const { win, doc, sidebarStore } = options;
  if (!win || typeof win.addEventListener !== "function") return () => {};
  // 按 6072e9be6 恢复（LP-0224 / LP-0811）：旧位置 assets/harness/ui/icons.js:255-262；同时检查 document.hidden 与 data-page-hidden="true"。
  const isDocHidden = () => {
    if (!doc) return false;
    if (doc.hidden === true) return true;
    const root = doc.documentElement;
    if (!root) return false;
    if (typeof root.getAttribute === "function") return root.getAttribute("data-page-hidden") === "true";
    return root.dataset?.pageHidden === "true";
  };
  const onStorage = (rawEvent: unknown) => {
    const event = (rawEvent ?? {}) as { readonly key?: string | null; readonly newValue?: string | null };
    sidebarStore.getState().handlePriorityOrderStorageEvent(event, { documentHidden: isDocHidden() });
  };
  win.addEventListener("storage", onStorage);
  return () => {
    win.removeEventListener("storage", onStorage);
  };
}

// 按 6072e9be6 恢复（LP-0310）：旧位置 assets/harness/recovery-store.js:40-42；
// 浏览器多标签页共享同一授权 scope 时，监听侧栏偏好 storage 事件只读同步内存态，绝不回写 localStorage。
export function installSidebarPreferenceStorageSync(options: {
  readonly win?: {
    addEventListener: (type: string, listener: (event: unknown) => void) => void;
    removeEventListener: (type: string, listener: (event: unknown) => void) => void;
  } | null;
  readonly sidebarStore: SidebarStoreHook;
}): () => void {
  const { win, sidebarStore } = options;
  if (!win || typeof win.addEventListener !== "function") return () => {};
  const onStorage = (rawEvent: unknown) => {
    const event = (rawEvent ?? {}) as { readonly key?: string | null; readonly newValue?: string | null };
    sidebarStore.getState().handleSidebarPreferenceStorageEvent(event);
  };
  win.addEventListener("storage", onStorage);
  return () => {
    win.removeEventListener("storage", onStorage);
  };
}

/** 工作区全局共享侧栏状态 Store 单例 */
export const useSidebarStore: SidebarStoreHook = createSidebarStore();
