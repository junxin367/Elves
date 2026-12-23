// 侧栏运行时控制器（sidebarController.ts）：
// - 驱动 useSidebarStore 与 useSessionStore 对接真实 Harness 接口：
//   /api/read/sidebar、/api/settings/shared、/api/action/{pinThread,pinProject,removeProject,clearRecentPriority,markRead,markUnread,rename,nameConversation,deleteThread}
//   以及 /api/receipts/<id> 删除事务回执核对；
// - 完整覆盖并发防闪灰锁与 [600,1500,3000]ms 退避、删除回执落盘与退避轮询（绝不重发删除）、选中会话一致性复核及桌面未读角标同步。

import { readMainSessionState } from "../../protocol/core/pane-registry";
import { getBusy, getPageLeaving, getStopping, session as protocolSession } from "../../protocol/core/state";
import { isWorkspaceDocumentHidden } from "./eventsBridge";
import { queuedActionBusy, queuedEdits } from "../../protocol/queue/state";
import { recordRuntimeDiagnostic } from "../../protocol/session/connection-state";
import { cacheDisplayData, sidebarSnapshot } from "../../protocol/session/thread-cache";
import {
  appendClearablePriorityId,
  computeBackgroundTasksSignature,
  isLocalPriorityClearableInSidebar,
  mergeIncompleteSidebar as protocolMergeIncompleteSidebar,
  visibleProjectThreads,
} from "../../protocol/sidebar/list-state";
import { sidebarBusy } from "../../protocol/sidebar/actions";
import { getQueuedEditPersistErrorSeq, threadDeletionConflict } from "../../protocol/sidebar/thread-deletion";
import {
  IDLE_RECEIPT_ACTIVITY,
  MAIN_RECEIPT_OWNER_KEY,
  type ReceiptStoreHook,
  buildReceiptTargetKey,
  sideReceiptOwnerKey,
  useReceiptStore,
} from "../../stores/receiptStore";
import { type SidebarProjectGroup, type SidebarState, type SidebarThreadSummary, useSessionStore } from "../../stores/sessionStore";
import {
  type DeletionOutcomeInput,
  type DeletionResolutionDecision,
  PRIORITY_CLEARABLE_BACKOFF_DELAYS_MS,
  PRIORITY_MAX_CLEAR_IDS,
  type PriorityClearReceiptResult,
  type PriorityClearableSnapshot,
  type ReconcileDecision,
  type SharedSidebarPreferences,
  type SidebarStoreHook,
  type UnreadBadgeSnapshotInput,
  fromSharedSidebarMode,
  isMainSidebarThread,
  toSharedSidebarMode,
  useSidebarStore,
} from "../../stores/sidebarStore";
import { type ThreadLiveStoreHook, type ThreadRecordLike, isThreadSliceActive, useThreadLiveStore } from "../../stores/threadLiveStore";
import { normalizeUnixTimestampMs } from "../../../../../assets/harness/format.js";
import {
  type InstanceFilterValue,
  type PrioritySortMode,
  type SidebarProjectEntry,
  type SidebarSortOrder,
  type SidebarThreadEntry,
  type SidebarViewMode,
  type ThreadDeletionRecord,
  normalizeInstanceFilter,
} from "../shell/shellModel";
import {
  type RuntimeResourcePriority,
  type RuntimeTransport,
  asBoolean,
  asOptionalNumber,
  asOptionalString,
  asRecord,
  classifyOperationErrorState,
  compactRecord,
  generateIdempotencyKey,
  isAbortError,
  toRuntimeApiError,
} from "./runtimeTransport";

const UNREAD_BADGE_POLL_INTERVAL_MS = 60_000;
const SIDEBAR_REFRESH_DEBOUNCE_MS = 1_200;

export interface RawSidebarResponse extends PriorityClearableSnapshot, UnreadBadgeSnapshotInput {
  readonly removedProjectIds?: readonly string[];
  readonly nextCursor?: string | null;
  readonly hasMore?: boolean;
  readonly pinnedThreadsComplete?: boolean;
  readonly nativeBridge?: string;
  readonly unreadSideThreads?: readonly SidebarThreadEntry[];
  readonly projectPreferencesWarning?: string | null;
  readonly scheduledMessagesError?: string | null;
}

export interface ActiveThreadReconcileContext {
  readonly selectedId: string | null;
  readonly thread: { readonly id: string; readonly externalWriter?: boolean | null } | null;
  readonly creating?: boolean;
  readonly active?: boolean;
  readonly busy?: boolean;
}

export interface SidebarSearchKeyEventLike {
  readonly key: string;
  readonly isComposing?: boolean;
  readonly query?: string;
}

// 按 6072e9be6 恢复（LP-0728）：旧位置 assets/harness/features/shell.js:537-548, 678-685
// 用户要求会话搜索有内容时始终显示右侧清除按钮，统一复用 ui/input.js applySearchInput；Esc 保留关闭侧栏搜索栏的既有交互。（LP-0728 按 6072e9be6 恢复）
export function resolveSidebarSearchKeyAction(event: SidebarSearchKeyEventLike): "close" | "none" {
  if (event.key === "Escape" && !event.isComposing) return "close";
  return "none";
}

// 按 6072e9be6 恢复（LP-0728）：旧位置 assets/harness/features/shell.js:555-560
// 侧栏实例筛选按钮按 ArrowDown 打开并聚焦首项，按 ArrowUp 打开并聚焦末项（同时匹配 menuitem / menuitemcheckbox / menuitemradio）。
export const INSTANCE_FILTER_MENU_ITEM_SELECTOR =
  '.sidebar-instance-filter-popup [role="menuitem"]:not([disabled]), .sidebar-instance-filter-popup [role="menuitemcheckbox"]:not([disabled]), .sidebar-instance-filter-popup [role="menuitemradio"]:not([disabled])';

export function resolveInstanceFilterTriggerKeyAction(event: { readonly key: string }): "first" | "last" | null {
  if (event.key === "ArrowDown") return "first";
  if (event.key === "ArrowUp") return "last";
  return null;
}

export interface SidebarControllerOptions {
  readonly transport: RuntimeTransport;
  readonly sidebarStore?: SidebarStoreHook;
  readonly sessionStore?: typeof useSessionStore;
  readonly threadLiveStore?: ThreadLiveStoreHook;
  readonly receiptStore?: ReceiptStoreHook;
  readonly setTimer?: (callback: () => void, ms: number) => unknown;
  readonly clearTimer?: (timerId: unknown) => void;
  readonly setIntervalFn?: (callback: () => void, ms: number) => unknown;
  readonly clearIntervalFn?: (timerId: unknown) => void;
  readonly isDocumentHidden?: () => boolean;
  /** 按 6072e9be6 恢复（LP-0045）：离页态短路侧栏读取与角标轮询，默认委托 protocol/core/state::getPageLeaving */
  readonly isPageLeaving?: () => boolean;
  /** 按 6072e9be6 恢复（LP-0034）：判定独立客户端未读角标桥是否可用，普通网页不启动后台 60s 轮询 */
  readonly isUnreadBadgeAvailable?: () => boolean;
  readonly getCapabilities?: () => { readonly sharedSettings?: boolean; readonly nativePermanentDeletion?: boolean };
  /** 按目标会话或全局判定传输与后端在线态（LP-0355 按 6072e9be6 恢复，旧位置 features/sidebar/actions.js:52,414） */
  readonly isBackendConnected?: (target?: string | { readonly id?: string; readonly backend?: string }) => boolean;
  /** 可选注入统一共享设置写入器，避免与 sharedSettingsBridge 双轨分叉（LP-0206 / LP-0733） */
  readonly saveSharedSettings?: (
    patch: { readonly sidebar?: Partial<SharedSidebarPreferences>; readonly sessionFilter?: InstanceFilterValue } & Record<string, unknown>,
  ) => Promise<unknown>;
  readonly getActiveThreadState?: () => ActiveThreadReconcileContext | null;
  readonly hasDeletionConflict?: (threadId: string) => boolean;
  readonly onNotice?: (message: string, isError?: boolean) => void;
  readonly onReloadSelectedThread?: (reason: "ownership" | "content" | "rename") => Promise<unknown> | void;
  readonly onMarkVisibleThreadRead?: (threadId: string) => Promise<unknown> | void;
  readonly onThreadDeleted?: (threadId: string, context?: { readonly deviceId?: string; readonly thread?: ThreadRecordLike | null }) => void;
  readonly onUnreadBadgeSync?: (count: number) => void;
  /** 按 6072e9be6 恢复（LP-0735）：可选覆盖运行诊断记录器，默认委托 protocol/session/connection-state::recordRuntimeDiagnostic */
  readonly recordDiagnostic?: (name: string, fields?: Record<string, unknown>) => void;
  /** 按 6072e9be6 恢复（LP-0036）：可选覆盖冷启动展示快照持久化，默认委托 thread-cache::cacheDisplayData("sidebar", "main", sidebarSnapshot(...)) */
  readonly onPersistDisplaySnapshot?: (snapshot: Record<string, unknown>) => void;
}

export interface LoadSidebarOptions {
  readonly cursor?: string | null;
  readonly fresh?: boolean;
  readonly resourcePriority?: RuntimeResourcePriority;
  readonly lightweight?: boolean;
  readonly signal?: AbortSignal;
}

interface InFlightSidebarLoad {
  readonly version: number;
  readonly deviceId: string;
  readonly controller: AbortController;
  cursor: string | null;
  nextCursor: string | null;
  again: boolean;
  promise: Promise<RawSidebarResponse | null>;
}

const isClaudeOrAgy = (id: string) => /^claude-/i.test(id) || /^antigravity-/i.test(id);
const collectIds = (list?: readonly { readonly id: string }[]) => (list ?? []).map(item => item.id);
const mapSidebarThreads = (snapshot: RawSidebarResponse, fn: (list?: readonly SidebarThreadEntry[]) => readonly SidebarThreadEntry[]): RawSidebarResponse => ({
  ...snapshot,
  recent: fn(snapshot.recent),
  pinnedThreads: fn(snapshot.pinnedThreads),
  projects: (snapshot.projects ?? []).map(p => ({ ...p, threads: fn(p.threads) })),
});

/** 直接委托原样迁移真源 `protocol/sidebar/list-state.ts::mergeIncompleteSidebar`。 */
function mergeIncompleteSidebar(previous: RawSidebarResponse | null, current: RawSidebarResponse): RawSidebarResponse {
  if (!previous) return current;
  return protocolMergeIncompleteSidebar(
    {
      ...previous,
      recent: previous.recent ?? [],
      pinnedThreads: previous.pinnedThreads ?? [],
      projects: (previous.projects ?? []).map(p => ({ ...p, threads: p.threads ?? [] })),
    },
    {
      ...current,
      recent: current.recent ?? [],
      pinnedThreads: current.pinnedThreads ?? [],
      projects: (current.projects ?? []).map(p => ({ ...p, threads: p.threads ?? [] })),
    },
  ) as RawSidebarResponse;
}

const toSessionSidebarState = (snapshot: RawSidebarResponse): SidebarState => ({
  removedProjectIds: snapshot.removedProjectIds,
  projects: (snapshot.projects ?? []).map(
    p =>
      ({
        id: p.id,
        name: p.name,
        path: p.path,
        cwd: p.cwd,
        // 按 6072e9be6 恢复（LP-0490）：透传多根路径 roots 与 synthetic 历史目录标记，供新建态项目选择器过滤与重名消歧。
        ...(Array.isArray(p.roots) ? { roots: p.roots } : {}),
        ...(typeof p.synthetic === "boolean" ? { synthetic: p.synthetic } : {}),
        pinned: p.pinned,
        instanceId: typeof p.instanceId === "string" && p.instanceId ? p.instanceId : undefined,
        projectInstanceIds: p.projectInstanceIds,
        threads: (p.threads ?? []) as readonly SidebarThreadSummary[],
      }) satisfies SidebarProjectGroup,
  ),
  threads: (snapshot.recent ?? []) as readonly SidebarThreadSummary[],
  pinned: (snapshot.pinnedThreads ?? []) as readonly SidebarThreadSummary[],
  nextCursor: snapshot.nextCursor ?? null,
  hasMore: Boolean(snapshot.hasMore || snapshot.nextCursor),
});

/**
 * 按 6072e9be6 恢复（LP-0089）：将 Zustand `sessionStore.sidebar`（threads/pinned/projects）
 * 转换回协议层 `core/state.ts` 预期的 `{ recent, pinnedThreads, projects }` 结构，避免
 * `markSidebarThreadReadLocally` 等协议函数读取 `value.recent.forEach` 抛出 TypeError。
 */
export function toProtocolSidebarMirror(sidebar: SidebarState): Record<string, unknown> {
  const raw = sidebar as SidebarState & {
    readonly recent?: readonly SidebarThreadSummary[];
    readonly pinnedThreads?: readonly SidebarThreadSummary[];
  };
  return {
    ...sidebar,
    recent: Array.isArray(raw.recent) ? [...raw.recent] : Array.isArray(sidebar.threads) ? [...sidebar.threads] : [],
    pinnedThreads: Array.isArray(raw.pinnedThreads) ? [...raw.pinnedThreads] : Array.isArray(sidebar.pinned) ? [...sidebar.pinned] : [],
    projects: (sidebar.projects ?? []).map(project => ({
      ...project,
      threads: Array.isArray(project.threads) ? [...project.threads] : [],
    })),
  };
}

const findThreadInSnapshot = (snapshot: RawSidebarResponse | null, threadId: string | null): SidebarThreadEntry | null =>
  snapshot && threadId
    ? ([snapshot.recent, snapshot.pinnedThreads, ...(snapshot.projects ?? []).map(p => p.threads)].flatMap(l => l ?? []).find(item => item.id === threadId) ??
      null)
    : null;

const buildDeletionOutcome = (res: Record<string, unknown>, receiptState?: string, strictBooleans = false): DeletionOutcomeInput => ({
  ok: strictBooleans ? res.ok === true : asBoolean(res.ok),
  deleted: strictBooleans ? res.deleted === true : asBoolean(res.deleted),
  threadId: asOptionalString(res.threadId),
  outcomeUnknown: res.outcomeUnknown === true,
  receiptState,
  status: asOptionalString(res.status),
  message: asOptionalString(res.message),
});

class SidebarRuntimeController {
  private disposed = false;
  private loadVersion = 0;
  private latestSnapshot: RawSidebarResponse | null = null;
  private sharedRevision: number | null = null;
  private sharedEpoch = "";
  private sharedBaseline: Record<string, unknown> = {};
  private confirmedViewMode: SidebarViewMode | null = null;
  private viewModeWriteToken = 0;
  private sharedWriteChain: Promise<void> = Promise.resolve();
  private clearableRetryTimer: unknown = null;
  private clearableRetryAttempts = 0;
  private refreshDebounceTimer: unknown = null;
  private badgePollTimer: unknown = null;
  private badgeController: AbortController | null = null;
  private inFlightBadgeLoad: {
    readonly controller: AbortController;
    again: boolean;
    promise: Promise<RawSidebarResponse | null>;
  } | null = null;
  private inFlightLoad: InFlightSidebarLoad | null = null;
  private foregroundReadGeneration = 0;
  private unsubscribeDemotionRefresh: (() => void) | null = null;
  private lastDemotionRefreshSeq = 0;
  private activeDeletionPollKeys = new Set<string>();

  private readonly options: SidebarControllerOptions;

  constructor(options: SidebarControllerOptions) {
    this.options = options;
    // 按 6072e9be6 恢复（LP-0740）：旧位置 assets/harness/features/sidebar/list.js:1919-1928；
    // 监听状态优先正式下沉且缺服务端清除资格的补拉信号，主动后台拉取一次侧栏同步解锁。
    const store = this.options.sidebarStore ?? useSidebarStore;
    this.lastDemotionRefreshSeq = store.getState().priorityDemotionRefreshSeq;
    this.unsubscribeDemotionRefresh = store.subscribe(state => {
      if (state.priorityDemotionRefreshSeq === this.lastDemotionRefreshSeq) return;
      this.lastDemotionRefreshSeq = state.priorityDemotionRefreshSeq;
      if (this.disposed || this.isHidden() || !this.currentScope()) return;
      void this.loadSidebar({ cursor: null, fresh: true, resourcePriority: "background" }).catch(() => {});
    });
  }

  private get sb() {
    return (this.options.sidebarStore ?? useSidebarStore).getState();
  }
  private get session() {
    return (this.options.sessionStore ?? useSessionStore).getState();
  }
  private get threadLive() {
    return (this.options.threadLiveStore ?? useThreadLiveStore).getState();
  }
  private get receipt() {
    return (this.options.receiptStore ?? useReceiptStore).getState();
  }
  private setTimerHandle = (cb: () => void, ms: number) => (this.options.setTimer ? this.options.setTimer(cb, ms) : setTimeout(cb, ms));
  private clearTimerHandle = (timer: unknown): null => {
    if (timer !== null) (this.options.clearTimer ?? (id => clearTimeout(id as ReturnType<typeof setTimeout>)))(timer);
    return null;
  };
  private isHidden = () => (typeof this.options.isDocumentHidden === "function" ? this.options.isDocumentHidden() : isWorkspaceDocumentHidden());
  private isPageLeaving = () => (typeof this.options.isPageLeaving === "function" ? this.options.isPageLeaving() : Boolean(getPageLeaving()));
  private isUnreadBadgeAvailable = (): boolean => {
    if (typeof this.options.isUnreadBadgeAvailable === "function") return this.options.isUnreadBadgeAvailable();
    if (typeof this.options.onUnreadBadgeSync === "function") return true;
    return typeof (globalThis as { __ELVES_UNREAD_BADGE__?: { setCount?: unknown } }).__ELVES_UNREAD_BADGE__?.setCount === "function";
  };
  private currentDeviceId = () => this.options.transport.getDeviceId?.() ?? this.session.deviceId ?? "";
  private currentScope = () => this.options.transport.getScope?.() ?? this.sb.scope ?? this.currentDeviceId();
  private enabledInstances = (): readonly string[] | undefined =>
    this.options.transport.getEnabledInstanceIds
      ? this.options.transport.getEnabledInstanceIds()
      : this.session.instances.filter(i => i.enabled !== false).map(i => i.id);
  private isReadOnly = () => Boolean(this.options.transport.getReadOnly?.() ?? this.session.readOnly);
  // 按 6072e9be6 恢复（LP-0355）：旧位置 assets/harness/features/sidebar/actions.js:52, 414
  // 控制器写操作守卫必须校验传输层与目标后端在线态，主面板 Codex 离线时仍允许操作在线 AGY/Claude 会话，传输离线时一律拦截。
  private isTransportOnline = (): boolean => {
    if (typeof this.options.transport.getConnected === "function") return Boolean(this.options.transport.getConnected());
    if (typeof this.session.transportConnected === "boolean") return this.session.transportConnected;
    return true;
  };
  private canConnectBackend = (threadId?: string): boolean => {
    if (!this.isTransportOnline()) return false;
    if (typeof this.options.isBackendConnected === "function") {
      return Boolean(this.options.isBackendConnected(threadId ? { id: threadId } : undefined));
    }
    return true;
  };
  private isThreadMutable = (threadId: string) =>
    Boolean(threadId) &&
    !this.isReadOnly() &&
    this.canConnectBackend(threadId) &&
    !this.sb.isThreadDeletionLocked(threadId) &&
    !this.sb.isThreadDeleted(threadId);
  private cancelClearableRetry(): void {
    this.clearableRetryTimer = this.clearTimerHandle(this.clearableRetryTimer);
    this.clearableRetryAttempts = 0;
  }
  private clearActiveWork(clearBadgeCount: boolean): void {
    this.loadVersion += 1;
    this.foregroundReadGeneration += 1;
    this.inFlightLoad?.controller.abort();
    this.inFlightLoad = null;
    this.cancelClearableRetry();
    this.activeDeletionPollKeys.clear();
    this.refreshDebounceTimer = this.clearTimerHandle(this.refreshDebounceTimer);
    this.stopUnreadBadgePolling(clearBadgeCount);
  }
  // 按 6072e9be6 恢复（LP-0037 C2-0613 / C2-0614）：旧位置 assets/harness/features/session/lifecycle.js:500-515
  // 退后台仅退役在途侧栏显示读取并释放所有权，不阻挡后续前台刷新、旧任务收尾不补发旧 again 也不覆盖新所有权，且不碰写请求与草稿。
  retireForegroundReads = (reason = "页面已进入后台"): boolean => {
    this.foregroundReadGeneration += 1;
    const active = this.inFlightLoad;
    this.inFlightLoad = null;
    this.cancelClearableRetry();
    this.refreshDebounceTimer = this.clearTimerHandle(this.refreshDebounceTimer);
    if (!active) return false;
    active.controller.abort(new DOMException(reason, "AbortError"));
    return true;
  };
  private pushUnreadBadge(count: number): number {
    if (typeof this.options.onUnreadBadgeSync === "function") this.options.onUnreadBadgeSync(count);
    else {
      try {
        (globalThis as { __ELVES_UNREAD_BADGE__?: { setCount?: (n: number) => void } }).__ELVES_UNREAD_BADGE__?.setCount?.(count);
      } catch {
        /* 忽略壳未注入 */
      }
    }
    return count;
  }
  syncUnreadBadge = (snapshot?: UnreadBadgeSnapshotInput | null): number =>
    this.pushUnreadBadge(this.sb.updateUnreadBadgeFromSnapshot(snapshot ?? this.latestSnapshot));

  // 用户要求（AGY-007）：先打开会话、之后才被 CLI 占用时，列表已显示占用，内容区输入区也要同步提示；释放同理，
  // 所有实例共用。用户要求（AGY-008 遗留）：外部 CLI 在已打开的 AGY 会话里继续或回退后，也要静默重读详情，
  // 否则后端不会同步原生转录。内容过期重读目前只开放给 Antigravity：只有它在读取详情时才惰性同步原生转录，
  // 外部变化语义已核对；Codex、Claude 另有各自的变化通道，未验证前不扩大，避免无谓重读。（LP-0735 按 6072e9be6 恢复）
  reconcileSelectedThread = (snapshot: RawSidebarResponse | null = this.latestSnapshot): ReconcileDecision | null => {
    const ctx = this.options.getActiveThreadState?.();
    const row = ctx && !ctx.creating && ctx.selectedId && ctx.thread?.id === ctx.selectedId ? findThreadInSnapshot(snapshot, ctx.selectedId) : null;
    if (!ctx?.thread || !row) return null;
    const decision = this.sb.evaluateSelectedThreadReconcile({
      scope: this.currentDeviceId(),
      id: row.id,
      row: { externalWriter: row.externalWriter, updatedAt: normalizeUnixTimestampMs(row.updatedAt, 0) },
      thread: ctx.thread,
      active: Boolean(ctx.active),
      busy: Boolean(ctx.busy),
      contentReconcile: /^antigravity-/i.test(row.id),
    });
    if (decision.reload && decision.reason) {
      // 按 6072e9be6 恢复（LP-0735）：旧位置 assets/harness/features/sidebar/list.js:106；重载选中会话时写入结构化诊断事件。
      const logDiag = this.options.recordDiagnostic ?? recordRuntimeDiagnostic;
      logDiag("sidebar.reconcileSelectedThread", { reason: decision.reason });
      void Promise.resolve(this.options.onReloadSelectedThread?.(decision.reason)).catch(() => {});
    }
    // 按 6072e9be6 恢复（LP-0731 / LP-0735）：旧位置 assets/harness/features/sidebar/actions.js:60-69 & list.js:467；
    // 当前已打开会话处于手动未读保护期时不得被动自动标已读，防止侧栏刷新反冲蓝点。
    if (row.hasUnreadTurn && !ctx.active && !this.sb.isManualUnreadHeld(row.id, this.currentScope())) {
      void Promise.resolve(this.options.onMarkVisibleThreadRead?.(row.id)).catch(() => {});
    }
    return decision;
  };

  // 按 6072e9be6 恢复（LP-0036）：旧位置 assets/harness/features/sidebar/list.js:459,606 & thread-deletion.js:157；
  // 持久化冷启动侧栏展示缓存前经 sidebarSnapshot 剥离 priorityRevision / priorityEpoch / recentPriorityClearableComplete 与实时状态。
  private persistSidebarDisplaySnapshot(snapshot: RawSidebarResponse | null): void {
    if (!snapshot) return;
    const stripped = sidebarSnapshot({
      ...snapshot,
      recent: snapshot.recent ?? [],
      pinnedThreads: snapshot.pinnedThreads ?? [],
      projects: (snapshot.projects ?? []).map(p => ({ ...p, threads: p.threads ?? [] })),
    }) as Record<string, unknown>;
    if (typeof this.options.onPersistDisplaySnapshot === "function") {
      this.options.onPersistDisplaySnapshot(stripped);
      return;
    }
    cacheDisplayData("sidebar", "main", stripped);
  }

  private commitSnapshot(snapshot: RawSidebarResponse, freshIds: ReadonlySet<string> | null): void {
    this.latestSnapshot = snapshot;
    this.sb.syncPrioritySnapshot(snapshot, freshIds);
    this.sb.setPagination({ nextCursor: snapshot.nextCursor ?? null, hasMore: Boolean(snapshot.hasMore || snapshot.nextCursor), loadingMore: false });
    this.session.syncFromCoreState({ sidebar: toSessionSidebarState(snapshot) });
    this.syncUnreadBadge(snapshot);
    this.persistSidebarDisplaySnapshot(snapshot);
    this.reconcileSelectedThread(snapshot);
  }

  // 按 6072e9be6 恢复（LP-0040 / LP-0080）：旧位置 assets/harness/features/session/thread-cache.js:573-620（sidebarSnapshot）；
  // 冷启动载入旧服务侧栏展示缓存时统一经 sidebarSnapshot 去除 synthetic 合成项目、清除陈旧 externalWriter/displayStatus/hasActiveQueue，
  // 并以 statusAuthoritative=false / statusUnverified=true 投影到侧栏，禁止覆写状态优先落盘或展示可写清除按钮。
  applyCachedSidebarSnapshot = (cached: RawSidebarResponse | null | undefined): RawSidebarResponse | null => {
    if (!cached || typeof cached !== "object") return null;
    const cleaned = sidebarSnapshot({
      ...cached,
      recent: cached.recent ?? [],
      pinnedThreads: cached.pinnedThreads ?? [],
      projects: (cached.projects ?? []).map(p => ({ ...p, threads: p.threads ?? [] })),
    }) as RawSidebarResponse | null;
    if (!cleaned) return null;
    this.latestSnapshot = cleaned;
    this.sb.syncPrioritySnapshot(cleaned, null);
    this.sb.setPagination({ nextCursor: cleaned.nextCursor ?? null, hasMore: Boolean(cleaned.hasMore || cleaned.nextCursor), loadingMore: false });
    this.session.syncFromCoreState({ sidebar: toSessionSidebarState(cleaned) });
    return cleaned;
  };

  private processSidebarResult(
    result: RawSidebarResponse | null,
    deviceId: string,
  ): { readonly merged: RawSidebarResponse; readonly freshIds: ReadonlySet<string> | null } {
    const sideIds = new Set<string>(result?.sideThreadIds ?? []);
    const filtered = mapSidebarThreads(result ?? {}, list =>
      this.sb.applyReadRefreshSuppressions((list ?? []).filter(i => isMainSidebarThread(i, sideIds) && !this.sb.isThreadDeleted(i.id, deviceId))),
    );
    const freshIds = filtered.complete === false ? new Set<string>([...collectIds(filtered.recent), ...collectIds(filtered.pinnedThreads)]) : null;
    const merged = mergeIncompleteSidebar(this.latestSnapshot, filtered);
    for (const key of ["projectPreferencesWarning", "scheduledMessagesError"] as const) {
      if (merged[key] && merged[key] !== this.latestSnapshot?.[key]) this.options.onNotice?.(merged[key]!, true);
    }
    return { merged, freshIds };
  }

  private async loadSidebarInternal(opts: LoadSidebarOptions = {}, clearableBackoff = false): Promise<RawSidebarResponse | null> {
    // 按 6072e9be6 恢复（LP-0045）：旧位置 assets/harness/features/sidebar/list.js:306-311；
    // 页面离开时直接短路发出 0 个侧栏请求；隐藏态或轻量标记取消可清除退避并走后台轻量未读角标通道。
    if (this.disposed || this.isPageLeaving()) return null;
    const { cursor = null, fresh = false, lightweight = false } = opts;
    if (lightweight || this.isHidden()) {
      this.cancelClearableRetry();
      return this.refreshUnreadBadge();
    }
    const deviceId = this.currentDeviceId();
    if (!clearableBackoff) this.cancelClearableRetry();
    if (this.inFlightLoad) {
      if (this.inFlightLoad.deviceId === deviceId && this.inFlightLoad.version === this.loadVersion) {
        if (fresh || cursor !== this.inFlightLoad.cursor) {
          this.inFlightLoad.again = true;
          this.inFlightLoad.nextCursor = fresh ? null : cursor;
        }
        return this.inFlightLoad.promise;
      }
      this.inFlightLoad.controller.abort();
      this.inFlightLoad = null;
    }
    const version = ++this.loadVersion;
    const generation = this.foregroundReadGeneration;
    const controller = new AbortController();
    const signal = opts.signal ?? controller.signal;
    const rec: InFlightSidebarLoad = { version, deviceId, controller, cursor, nextCursor: cursor, again: false, promise: Promise.resolve(null) };
    const isStale = () =>
      this.disposed || signal.aborted || generation !== this.foregroundReadGeneration || version !== this.loadVersion || deviceId !== this.currentDeviceId();
    const runLoop = async (): Promise<RawSidebarResponse | null> => {
      let lastApplied: RawSidebarResponse | null = null;
      let clearableRetried = false;
      do {
        if (isStale()) return lastApplied;
        rec.again = false;
        rec.cursor = rec.nextCursor;
        let result: RawSidebarResponse;
        try {
          result = await this.options.transport.request<RawSidebarResponse>("/api/read/sidebar", {
            method: "POST",
            signal,
            resourcePriority: opts.resourcePriority ?? "foreground",
            body: compactRecord({ cursor: rec.cursor, enabledInstanceIds: this.enabledInstances(), lightweight: lightweight ? true : undefined }),
          });
        } catch (error) {
          // 按 6072e9be6 恢复（LP-0037 / LP-0066 C2-0612）：旧位置 assets/harness/features/sidebar/list.js:372-381
          // 退役/中止静默收敛；旧读取失败而期间已排队新的 fresh 读取时继续完成第 2 次读取，普通并发读合并复用不发第 3 次。
          if (generation !== this.foregroundReadGeneration || signal.aborted) return lastApplied;
          if (rec.again && deviceId === this.currentDeviceId()) continue;
          throw error;
        }
        if (isStale()) return lastApplied;
        const { merged, freshIds } = this.processSidebarResult(result, deviceId);
        if (lightweight) {
          this.syncUnreadBadge(merged);
          return merged;
        }
        this.commitSnapshot(merged, freshIds);
        lastApplied = merged;
        if (merged.recentPriorityClearableComplete !== false) this.cancelClearableRetry();
        else if (!rec.again) {
          if (!clearableRetried) {
            clearableRetried = true;
            rec.again = true;
            rec.nextCursor = null;
          } else if (this.clearableRetryAttempts < PRIORITY_CLEARABLE_BACKOFF_DELAYS_MS.length && this.clearableRetryTimer === null && !this.isHidden()) {
            const delay = PRIORITY_CLEARABLE_BACKOFF_DELAYS_MS[this.clearableRetryAttempts++]!;
            this.clearableRetryTimer = this.setTimerHandle(() => {
              this.clearableRetryTimer = null;
              if (!this.disposed && !this.isHidden() && deviceId === this.currentDeviceId()) {
                void this.loadSidebarInternal({ cursor: null, fresh: true, resourcePriority: "background" }, true).catch(() => {});
              }
            }, delay);
          }
        }
      } while (rec.again && !isStale());
      return lastApplied;
    };
    rec.promise = runLoop().finally(() => {
      if (this.inFlightLoad === rec) this.inFlightLoad = null;
    });
    if (!lightweight) this.inFlightLoad = rec;
    return rec.promise;
  }

  loadSidebar = (opts: LoadSidebarOptions = {}): Promise<RawSidebarResponse | null> => this.loadSidebarInternal(opts, false);
  // 按 6072e9be6 恢复（LP-0737）：旧位置 assets/harness/features/sidebar/list.js:1083-1088（loadNextSidebarPage）；
  // 分页加载失败时向用户弹错误 Toast，避免静默或产生未处理 rejection。
  loadMoreSidebar = async (): Promise<RawSidebarResponse | null> => {
    const { loadingMore, nextCursor } = this.sb;
    if (loadingMore || !nextCursor) return this.latestSnapshot;
    const scope = this.currentScope();
    this.sb.setLoadingMore(true);
    try {
      return await this.loadSidebar({ cursor: nextCursor, resourcePriority: "foreground" });
    } catch (error) {
      if (!this.disposed && !isAbortError(error) && scope === this.currentScope()) {
        this.options.onNotice?.(toRuntimeApiError(error, "加载更多会话失败。").message, true);
      }
      return null;
    } finally {
      this.sb.setLoadingMore(false);
    }
  };
  scheduleRefresh = (delayMs = SIDEBAR_REFRESH_DEBOUNCE_MS): void => {
    if (this.disposed) return;
    this.refreshDebounceTimer = this.clearTimerHandle(this.refreshDebounceTimer);
    this.refreshDebounceTimer = this.setTimerHandle(
      () => {
        this.refreshDebounceTimer = null;
        if (!this.disposed) void this.loadSidebar({ cursor: null, fresh: true, resourcePriority: "background" }).catch(() => {});
      },
      Math.max(0, delayMs),
    );
  };

  private async requestShared(scope: string, method: "GET" | "POST", body?: Record<string, unknown>, strictRead = false): Promise<void> {
    const res = await this.options.transport.request<{ readonly ok?: boolean; readonly snapshot?: Record<string, unknown> }>("/api/settings/shared", {
      method,
      ...(body ? { body, preferWsRead: false } : { resourcePriority: "background" as const }),
    });
    if (this.disposed || scope !== this.currentScope()) return;
    if (res?.ok !== true || !res.snapshot) {
      if (strictRead || method === "POST") throw new Error(method === "POST" ? "共享设置保存失败。" : "共享设置读取失败。");
      return;
    }
    const snap = asRecord(res.snapshot);
    this.sharedBaseline = asRecord(snap.settings);
    this.sharedEpoch = asOptionalString(snap.epoch) ?? this.sharedEpoch;
    this.sharedRevision = asOptionalNumber(snap.revision) ?? this.sharedRevision;
    const sidebarPrefs = (this.sharedBaseline.sidebar as SharedSidebarPreferences | undefined) ?? null;
    const rawSessionFilter = this.sharedBaseline.sessionFilter as InstanceFilterValue | string | undefined;
    if (sidebarPrefs?.mode !== undefined && sidebarPrefs.mode !== null) {
      this.confirmedViewMode = fromSharedSidebarMode(sidebarPrefs.mode, this.sb.viewMode);
    }
    this.sb.syncSharedPreferences({
      scope,
      epoch: this.sharedEpoch,
      ready: true,
      error: null,
      sidebar: sidebarPrefs,
      sessionFilter: rawSessionFilter,
      instances: this.session.instances,
    });
  }

  // 按 6072e9be6 恢复（LP-0005 / LP-0741）：旧位置 assets/harness/features/sidebar/list.js:1969-1976；
  // 共享设置不受支持或读取失败时写入 sharedPreferencesError 与 ready=false，供优先事项设置菜单展示明确禁用原因。
  syncSharedPreferences = async (): Promise<void> => {
    const scope = this.currentScope();
    if (this.options.getCapabilities?.().sharedSettings === false) {
      this.sb.syncSharedPreferences({
        scope,
        ready: false,
        error: "当前服务不支持共享设置，请更新服务后修改。",
      });
      return;
    }
    try {
      await this.requestShared(scope, "GET", undefined, true);
    } catch (error) {
      if (!this.disposed && !isAbortError(error) && scope === this.currentScope()) {
        this.sb.syncSharedPreferences({
          scope,
          ready: false,
          error: toRuntimeApiError(error, "共享设置尚未就绪，暂不可修改").message,
        });
      }
      throw error;
    }
  };

  private formatSharedSaveError(error: unknown): string {
    const raw = toRuntimeApiError(error, "共享设置保存失败").message;
    return raw.includes("共享设置保存失败") ? raw : `共享设置保存失败：${raw}`;
  }

  private emitNotice(message: string, isError: boolean): void {
    if (typeof this.options.onNotice === "function") this.options.onNotice(message, isError);
  }

  private saveSharedRootPatch(patch: Record<string, unknown>): Promise<void> {
    const scope = this.currentScope();
    if (typeof this.options.saveSharedSettings === "function") {
      if (this.disposed || scope !== this.currentScope()) return Promise.resolve();
      if (this.isReadOnly()) return Promise.reject(new Error("当前为只读访问，不能修改共享设置。"));
      if (this.options.getCapabilities?.().sharedSettings === false) {
        return Promise.reject(new Error("当前服务不支持共享设置，请更新服务后修改。"));
      }
      return Promise.resolve(this.options.saveSharedSettings(patch)).then(() => undefined);
    }
    const runWrite = async (): Promise<void> => {
      if (this.disposed || scope !== this.currentScope()) return;
      if (this.isReadOnly()) throw new Error("当前为只读访问，不能修改共享设置。");
      if (this.options.getCapabilities?.().sharedSettings === false) {
        throw new Error("当前服务不支持共享设置，请更新服务后修改。");
      }
      await this.requestShared(
        scope,
        "POST",
        compactRecord({
          operation: "save",
          patch,
          expectedRevision: this.sharedRevision ?? undefined,
          base: this.sharedBaseline,
        }),
      );
    };
    const next = this.sharedWriteChain.then(runWrite, runWrite);
    this.sharedWriteChain = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  private saveSharedPatch(patch: Partial<SharedSidebarPreferences>): Promise<void> {
    // 按 6072e9be6 恢复（LP-0224）：旧位置 assets/harness/features/sidebar/actions.js:343；
    // 注入统一 saveSharedSettings 写队列时立即同步排入其串行队列，保证快速连点/反向切换按序提交不丢失。
    return this.saveSharedRootPatch({ sidebar: patch });
  }

  // 按 6072e9be6 恢复（LP-0733）：旧位置 assets/harness/features/sidebar/filters.js:69-79；
  // 切换侧栏实例筛选时持久化至共享设置 { sessionFilter }，成功后更新本地筛选并重置最近/项目分页上限，失败弹错误提示且不覆写本地状态。
  setSessionFilter = async (nextFilter: InstanceFilterValue, saveOverride?: (patch: Record<string, unknown>) => Promise<unknown>): Promise<boolean> => {
    const scope = this.currentScope();
    const normalized = normalizeInstanceFilter(nextFilter, this.session.instances);
    if (this.isReadOnly()) {
      this.emitNotice("当前为只读访问，不能修改共享设置。", true);
      return false;
    }
    if (!scope || !this.canConnectBackend()) {
      this.emitNotice("当前离线，暂不可修改", true);
      return false;
    }
    if (this.options.getCapabilities?.().sharedSettings === false) {
      this.emitNotice("当前服务不支持共享设置，请更新服务后修改。", true);
      return false;
    }
    try {
      if (typeof saveOverride === "function") {
        await saveOverride({ sessionFilter: normalized });
      } else {
        await this.saveSharedRootPatch({ sessionFilter: normalized });
      }
      if (this.disposed || scope !== this.currentScope()) return false;
      this.sb.setInstanceFilter(normalized, this.session.instances);
      return true;
    } catch (error) {
      if (!this.disposed && scope === this.currentScope()) {
        this.emitNotice(this.formatSharedSaveError(error), true);
      }
      return false;
    }
  };

  // 按 6072e9be6 恢复（LP-0190）：旧位置 assets/harness/features/sidebar/list.js:1969-1992 & actions.js:379；
  // 只读、离线或共享设置未就绪/不支持时拒绝改写本地排序/显隐状态且不发保存请求。
  private async savePendingPref(
    token: number | null,
    requireToken: boolean,
    applyLocal: () => void,
    patch: Partial<SharedSidebarPreferences>,
    clear: (t: number) => void,
    rollbackLocal?: () => void,
    onSuccess?: () => void,
  ): Promise<void> {
    if (requireToken && token === null) return;
    const scope = this.currentScope();
    if (this.isReadOnly()) {
      this.emitNotice("当前为只读访问，不能修改共享设置。", true);
      if (token !== null) clear(token);
      return;
    }
    if (!scope || !this.canConnectBackend()) {
      this.emitNotice("当前离线，暂不可修改", true);
      if (token !== null) clear(token);
      return;
    }
    if (this.options.getCapabilities?.().sharedSettings === false) {
      this.emitNotice("当前服务不支持共享设置，请更新服务后修改。", true);
      if (token !== null) clear(token);
      return;
    }
    if (!this.sb.sharedPreferencesReady) {
      this.emitNotice(this.sb.sharedPreferencesError || "共享设置尚未就绪，暂不可修改", true);
      if (token !== null) clear(token);
      return;
    }
    applyLocal();
    try {
      await this.saveSharedPatch(patch);
      if (!this.disposed && scope === this.currentScope()) onSuccess?.();
    } catch (error) {
      rollbackLocal?.();
      if (!this.disposed) this.emitNotice(this.formatSharedSaveError(error), true);
    } finally {
      if (token !== null) clear(token);
    }
  }

  // 按 6072e9be6 恢复（LP-0206 / LP-0176）：旧位置 assets/harness/features/sidebar/actions.js:339-350
  // 只读、离线或保存失败时保留先前已确认视图且不发共享写请求，明确提示原因；快速切换以最后一次共享选择为准。
  setViewMode = async (mode: SidebarViewMode): Promise<void> => {
    const scope = this.currentScope();
    if (this.isReadOnly()) {
      this.emitNotice("当前为只读访问，不能修改共享设置。", true);
      return;
    }
    if (!scope || !this.canConnectBackend()) {
      this.emitNotice("当前离线，暂不可修改", true);
      return;
    }
    if (this.options.getCapabilities?.().sharedSettings === false) {
      this.emitNotice("当前服务不支持共享设置，请更新服务后修改。", true);
      return;
    }
    // 按 6072e9be6 恢复（LP-0741）：旧位置 assets/harness/features/settings/shared.js:393；
    // 共享设置未就绪时禁止发 POST /api/settings/shared，防止旧缓存覆写将 sharedPreferencesReady 误置为 true。
    if (!this.sb.sharedPreferencesReady) {
      this.emitNotice(this.sb.sharedPreferencesError || "共享设置尚未就绪，暂不可修改", true);
      return;
    }
    const previousConfirmed = this.confirmedViewMode ?? this.sb.viewMode;
    const writeToken = ++this.viewModeWriteToken;
    this.sb.setViewMode(mode);
    try {
      await this.saveSharedPatch({ mode: toSharedSidebarMode(mode) });
      if (!this.disposed && scope === this.currentScope() && writeToken === this.viewModeWriteToken) {
        this.confirmedViewMode = mode;
      }
    } catch (error) {
      if (!this.disposed && scope === this.currentScope()) {
        if (writeToken === this.viewModeWriteToken) {
          this.sb.setViewMode(this.confirmedViewMode ?? previousConfirmed);
        }
        this.emitNotice(this.formatSharedSaveError(error), true);
      }
    }
  };
  toggleViewMode = async (): Promise<SidebarViewMode> => {
    const current = this.sb.viewMode;
    const target: SidebarViewMode = current === "projects" ? "recent" : "projects";
    await this.setViewMode(target);
    return this.sb.viewMode;
  };
  // 按 6072e9be6 恢复（LP-0176）：旧位置 assets/harness/features/sidebar/actions.js:351-370
  // 用户要求非外观设置跨端共享；只读、离线或保存失败均不产生本地覆盖，不派发会话置顶操作。（LP-0176 按 6072e9be6 恢复）
  setShowPinned = (show: boolean): Promise<void> => {
    const previousShowPinned = this.sb.showPinned;
    const token = this.sb.beginPendingShowPinned(show);
    return this.savePendingPref(
      token,
      false,
      () => this.sb.setShowPinned(show),
      { showPinned: show },
      t => this.sb.clearPendingShowPinned(t),
      () => {
        if (token !== null && this.sb.pendingTargets.showPinnedToken === token) {
          this.sb.setShowPinned(previousShowPinned);
        }
      },
    );
  };
  toggleShowPinned = (): Promise<void> => {
    const effective = this.sb.pendingTargets.showPinned ?? this.sb.showPinned;
    return this.setShowPinned(!effective);
  };
  setPrioritySort = (sort: PrioritySortMode): Promise<void> => {
    const previousSort = this.sb.prioritySort;
    const token = this.sb.beginPendingPrioritySort(sort);
    return this.savePendingPref(
      token,
      true,
      () => this.sb.setPrioritySort(sort, { authoritative: false }),
      { prioritySort: sort },
      t => this.sb.clearPendingPrioritySort(t),
      () => {
        if (token !== null && this.sb.pendingTargets.prioritySortToken === token) {
          this.sb.setPrioritySort(previousSort, { authoritative: false });
        }
      },
      () => {
        if (token !== null && this.sb.pendingTargets.prioritySortToken === token && sort !== "status") {
          this.sb.setPrioritySort(sort, { authoritative: true });
        }
      },
    );
  };
  setSortOrder = (target: "chats" | "projects" | "pinned", mode: SidebarSortOrder): Promise<void> => this.saveSharedPatch({ [target]: mode });
  private async togglePin(actionName: "pinThread" | "pinProject", payload: Record<string, unknown>, guardThreadId?: string): Promise<boolean> {
    if (guardThreadId ? !this.isThreadMutable(guardThreadId) : this.isReadOnly() || !this.canConnectBackend()) return false;
    await this.options.transport.action(actionName, payload);
    await this.loadSidebar({ cursor: null, fresh: true });
    return true;
  }
  togglePinThread = (threadId: string, pinned: boolean): Promise<boolean> => this.togglePin("pinThread", { threadId, pinned }, threadId);
  togglePinProject = (projectId: string, pinned: boolean): Promise<boolean> =>
    projectId ? this.togglePin("pinProject", { projectId, pinned }) : Promise.resolve(false);

  removeProject = async (projectId: string): Promise<boolean> => {
    const scope = this.currentScope();
    if (this.disposed || !projectId || this.isReadOnly() || !this.canConnectBackend() || !this.latestSnapshot?.projects?.some(p => p.id === projectId))
      return false;
    try {
      const result = await this.options.transport.action("removeProject", { projectId }, { requireMatchingRequestId: true });
      if (this.disposed || scope !== this.currentScope()) return false;
      if (result?.ok !== true || result.projectId !== projectId) throw new Error("未能确认项目移除结果，请刷新列表核对。");
      // 确认后立即同步隐藏项目和关联会话，令旧读取失效；不调用会话删除，不关闭正文或清空草稿。
      this.loadVersion += 1;
      this.inFlightLoad?.controller.abort();
      this.inFlightLoad = null;
      const snapshot = this.latestSnapshot;
      if (snapshot) {
        const removedProjectIds = [...new Set([...(snapshot.removedProjectIds ?? []), projectId])];
        const visible = visibleProjectThreads(snapshot.projects ?? [], removedProjectIds);
        const next = {
          ...snapshot,
          recent: snapshot.recent?.filter(visible),
          pinnedThreads: snapshot.pinnedThreads?.filter(visible),
          projects: snapshot.projects?.filter(p => p.id !== projectId),
          removedProjectIds,
        };
        this.commitSnapshot(next, null);
      }
      this.scheduleRefresh();
      return true;
    } catch (error) {
      if (!this.disposed && !isAbortError(error) && scope === this.currentScope())
        this.options.onNotice?.(toRuntimeApiError(error, "移除项目失败。").message, true);
      return false;
    }
  };

  // 按 6072e9be6 恢复（LP-0036）：旧位置 assets/harness/features/sidebar/list.js:536-635；
  // 服务端返回权威 recentPriorityIds 时跳过阻塞 loadSidebar，staleByRev 仅在 recentPriorityClearableComplete=false 时后台补拉，
  // 应用成功后中止旧在途侧栏请求、持久化剥离版本的展示快照并按需后台非阻塞补拉。
  clearRecentPriority = async (threadIds: readonly string[], opts: { readonly single?: boolean; readonly allowError?: boolean } = {}): Promise<boolean> => {
    const scope = this.currentScope();
    if (this.isReadOnly() || !this.canConnectBackend() || !scope || threadIds.length === 0 || this.sb.priorityClearingScope === scope) return false;
    const submittedIds = threadIds.slice(0, PRIORITY_MAX_CLEAR_IDS);
    const receiptId = generateIdempotencyKey("clear-priority");
    const suppressionKey = `req:${receiptId}`;
    const versionBefore = this.loadVersion;
    const localRevBefore = this.sb.priorityRevision;
    this.sb.setPriorityClearingScope(scope);
    // 发起请求前预先登记回声抑制，防止 WS 广播早于 HTTP 回执到达触发冗余全量刷新。
    this.sb.registerPriorityRefreshSuppression(suppressionKey, 30_000);
    let refreshMode: "blocking" | "background" | "none" = "blocking";
    try {
      const result = await this.options.transport.action<PriorityClearReceiptResult>(
        "clearRecentPriority",
        {
          threadIds: submittedIds,
          enabledInstanceIds: this.enabledInstances(),
          ...(opts.allowError ? { allowError: true } : {}),
        },
        { receiptId },
      );
      if (scope !== this.currentScope()) {
        this.sb.clearPriorityRefreshSuppression(suppressionKey);
        return false;
      }
      if (!result?.removed) {
        this.sb.clearPriorityRefreshSuppression(suppressionKey);
        this.options.onNotice?.(
          opts.single
            ? opts.allowError
              ? "该会话当前非空闲或存在待处理请求，未移出分组。"
              : "该会话当前非空闲或存在未读，未移出分组。"
            : opts.allowError
              ? "没有仍可清除的已读或异常会话。"
              : "没有仍可清除的已读会话。",
          false,
        );
        return false;
      }
      if (!Array.isArray(result.recentPriorityIds)) {
        this.sb.clearPriorityRefreshSuppression(suppressionKey);
        return false;
      }
      refreshMode = "none";
      const concurrentLegacySidebar = localRevBefore === null && this.loadVersion !== versionBefore;
      if (concurrentLegacySidebar) {
        refreshMode = "background";
        return false;
      }
      const outcome = this.sb.applyPriorityClearResult(result, submittedIds.length);
      if (outcome.applied) {
        this.loadVersion += 1;
        let abortedInFlight = false;
        const deviceId = this.currentDeviceId();
        if (this.inFlightLoad && this.inFlightLoad.deviceId === deviceId) {
          this.inFlightLoad.controller.abort();
          this.inFlightLoad = null;
          abortedInFlight = true;
        }
        const liveSidebar = this.sb;
        const nextSnapshot: RawSidebarResponse = {
          ...(this.latestSnapshot ?? { recent: [], pinnedThreads: [], projects: [] }),
          recentPriorityIds: liveSidebar.recentPriorityIds,
          recentPriorityClearableIds: liveSidebar.recentPriorityClearableIds,
          priorityRevision: liveSidebar.priorityRevision ?? undefined,
          priorityEpoch: liveSidebar.priorityEpoch ?? undefined,
        };
        this.latestSnapshot = nextSnapshot;
        this.persistSidebarDisplaySnapshot(nextSnapshot);
        refreshMode = abortedInFlight || outcome.needsBackgroundRefresh ? "background" : "none";
      } else if (outcome.needsBackgroundRefresh) {
        refreshMode = "background";
      }
      return outcome.applied;
    } catch (error) {
      this.sb.clearPriorityRefreshSuppression(suppressionKey);
      if (!isAbortError(error) && scope === this.currentScope()) this.options.onNotice?.(toRuntimeApiError(error, "清除已读失败。").message, true);
      return false;
    } finally {
      if (this.sb.priorityClearingScope === scope) this.sb.setPriorityClearingScope(null);
      if (!this.disposed && scope === this.currentScope() && refreshMode !== "none") {
        const req = this.loadSidebar({ cursor: null, fresh: true, ...(refreshMode === "background" ? { resourcePriority: "background" as const } : {}) }).catch(
          () => {},
        );
        if (refreshMode === "blocking") await req;
      }
    }
  };

  // 本地未读/已读状态变更时递增版本并中止更早发起的在途侧栏请求，防止慢响应旧快照整棵覆盖刚更新的蓝点与优先事项。（LP-0048 按 6072e9be6 恢复：旧位置 assets/harness/features/sidebar/list-state.js:151-157）
  private invalidatePendingSidebarReads(): void {
    this.loadVersion += 1;
    if (this.inFlightLoad) {
      this.inFlightLoad.controller.abort();
      this.inFlightLoad = null;
    }
  }

  // 用户要求（OPT-017）：主会话“标记为未读 / 标记为已读”成功后即时在本地侧栏与正文面板生效：
  // 标未读置 hasUnreadTurn=true、从可清除名单移出、自动加入优先事项队头并清除残留已读刷新抑制；
  // 标已读清 hasUnreadTurn=false 并恢复 priority.attentionState。（LP-0048 按 6072e9be6 恢复：旧位置 assets/harness/features/sidebar/list-state.js:659-720 & actions.js:64-91）
  private applyLocalThreadUnreadState(threadId: string, markUnread: boolean): boolean {
    if (markUnread) this.sb.cancelReadRefreshSuppression(threadId);
    let sidebarChanged = false;
    const patchEntry = <T extends { readonly id: string }>(item: T): T => {
      if (item.id !== threadId) return item;
      const rec = item as T & {
        readonly hasUnreadTurn?: boolean;
        readonly unread?: boolean;
        readonly priority?: Readonly<Record<string, unknown>> | null;
      };
      const prevPriority = rec.priority && typeof rec.priority === "object" ? rec.priority : null;
      const prevAttention = typeof prevPriority?.attentionState === "string" ? prevPriority.attentionState : "";
      if (markUnread) {
        const needsUnread = rec.hasUnreadTurn !== true || rec.unread !== true;
        const needsPriority = !prevAttention || prevAttention === "idle";
        if (!needsUnread && !needsPriority) return item;
        sidebarChanged = true;
        return {
          ...item,
          hasUnreadTurn: true,
          unread: true,
          ...(needsPriority ? { priority: { ...(prevPriority ?? {}), attentionState: "unread" } } : {}),
        };
      }
      const needsRead = rec.hasUnreadTurn === true || rec.unread === true;
      const needsPriority = prevAttention === "unread";
      if (!needsRead && !needsPriority) return item;
      sidebarChanged = true;
      return {
        ...item,
        hasUnreadTurn: false,
        unread: false,
        ...(needsPriority ? { priority: { ...(prevPriority ?? {}), attentionState: prevPriority?.active === true ? "active" : "idle" } } : {}),
      };
    };

    if (this.latestSnapshot) {
      let nextSnapshot = mapSidebarThreads(this.latestSnapshot, list => (list ?? []).map(patchEntry));
      if (markUnread) {
        if (Array.isArray(nextSnapshot.recentPriorityClearableIds)) {
          const nextClearable = nextSnapshot.recentPriorityClearableIds.filter(itemId => itemId !== threadId);
          if (nextClearable.length !== nextSnapshot.recentPriorityClearableIds.length) {
            nextSnapshot = { ...nextSnapshot, recentPriorityClearableIds: nextClearable };
            sidebarChanged = true;
          }
        }
        if (Array.isArray(nextSnapshot.recentPriorityIds) && !nextSnapshot.recentPriorityIds.includes(threadId)) {
          nextSnapshot = { ...nextSnapshot, recentPriorityIds: [threadId, ...nextSnapshot.recentPriorityIds] };
          sidebarChanged = true;
        }
      } else if (
        Array.isArray(nextSnapshot.recentPriorityIds) &&
        nextSnapshot.recentPriorityIds.includes(threadId) &&
        isLocalPriorityClearableInSidebar(threadId, nextSnapshot)
      ) {
        // 用户要求（2026-12-23）：标已读后符合空闲/无异常/无待处理条件立即解锁“移出分组”，不等 5 秒抑制到期补拉。
        const nextClearable = appendClearablePriorityId(nextSnapshot.recentPriorityClearableIds, threadId);
        if (nextClearable !== nextSnapshot.recentPriorityClearableIds) {
          nextSnapshot = { ...nextSnapshot, recentPriorityClearableIds: nextClearable };
          sidebarChanged = true;
        }
      }
      if (sidebarChanged) {
        this.latestSnapshot = nextSnapshot;
        this.sb.syncPrioritySnapshot(nextSnapshot, null);
        this.session.syncFromCoreState({ sidebar: toSessionSidebarState(nextSnapshot) });
        this.syncUnreadBadge(nextSnapshot);
      }
    } else {
      const sessionSidebar = this.session.sidebar;
      if (sessionSidebar) {
        const nextThreads = (sessionSidebar.threads ?? []).map(patchEntry);
        const nextPinned = (sessionSidebar.pinned ?? []).map(patchEntry);
        const nextProjects = (sessionSidebar.projects ?? []).map(project => ({
          ...project,
          threads: (project.threads ?? []).map(patchEntry),
        }));
        if (
          !markUnread &&
          this.sb.sidebarStatusAuthoritative &&
          this.sb.recentPriorityIds.includes(threadId) &&
          isLocalPriorityClearableInSidebar(threadId, {
            statusAuthoritative: this.sb.sidebarStatusAuthoritative,
            sideThreadsComplete: this.sb.sideThreadsComplete,
            recent: nextThreads,
            pinnedThreads: nextPinned,
            projects: nextProjects,
          })
        ) {
          this.sb.markPriorityThreadClearable(threadId);
        }
        if (sidebarChanged) {
          this.session.syncFromCoreState({
            sidebar: { ...sessionSidebar, threads: nextThreads, pinned: nextPinned, projects: nextProjects },
          });
          // 按 6072e9be6 恢复（LP-0731）：旧位置 assets/harness/features/sidebar/list-state.js:698；无 latestSnapshot 兜底分支同步未读角标。
          this.syncUnreadBadge({
            recent: nextThreads as readonly SidebarThreadEntry[],
            pinnedThreads: nextPinned as readonly SidebarThreadEntry[],
            projects: nextProjects as readonly SidebarProjectEntry[],
          });
        }
      }
    }

    const liveStoreHook = this.options.threadLiveStore ?? useThreadLiveStore;
    const liveSlice = liveStoreHook.getState().byThreadId[threadId];
    if (liveSlice?.thread) {
      const prevPriority =
        liveSlice.thread.priority && typeof liveSlice.thread.priority === "object" ? (liveSlice.thread.priority as Readonly<Record<string, unknown>>) : null;
      const prevAttention = typeof prevPriority?.attentionState === "string" ? prevPriority.attentionState : "";
      if (markUnread) {
        const needsAttention = !prevAttention || prevAttention === "idle";
        if (liveSlice.thread.hasUnreadTurn !== true || needsAttention) {
          liveStoreHook.getState().ingestThreadMeta(threadId, {
            hasUnreadTurn: true,
            ...(needsAttention ? { priority: { ...(prevPriority ?? {}), attentionState: "unread" } } : {}),
            updatedAt: Date.now(),
          });
        }
      } else {
        const needsAttention = prevAttention === "unread";
        if (liveSlice.thread.hasUnreadTurn === true || needsAttention) {
          liveStoreHook.getState().ingestThreadMeta(threadId, {
            hasUnreadTurn: false,
            ...(needsAttention ? { priority: { ...(prevPriority ?? {}), attentionState: prevPriority?.active === true ? "active" : "idle" } } : {}),
            updatedAt: Date.now(),
          });
        }
      }
    }
    return sidebarChanged;
  }

  toggleThreadUnread = async (threadId: string, markUnread: boolean): Promise<boolean> => {
    const scope = this.currentScope();
    if (!this.isThreadMutable(threadId) || this.sb.unreadPendingIds.includes(threadId)) return false;
    this.sb.setThreadUnreadPending(threadId, true);
    const selectedAtStart = this.session.selectedThreadId === threadId;
    try {
      if (markUnread) {
        if (selectedAtStart) this.sb.holdManualUnread(threadId, scope);
        await this.options.transport.action("markUnread", { threadId });
        if (scope === this.currentScope()) {
          if (this.session.selectedThreadId === threadId) this.sb.holdManualUnread(threadId, scope);
          this.applyLocalThreadUnreadState(threadId, true);
          this.invalidatePendingSidebarReads();
        }
      } else {
        const token = this.sb.beginReadRefreshSuppression(threadId, {
          isCurrentScope: () => !this.disposed && scope === this.currentScope(),
          onDeferredReload: () => void this.loadSidebar({ cursor: null, fresh: true, resourcePriority: "background" }).catch(() => {}),
        });
        try {
          await this.options.transport.action("markRead", { threadId });
        } catch (err) {
          this.sb.cancelReadRefreshSuppression(threadId, token);
          throw err;
        }
        if (scope === this.currentScope()) {
          // 仅在 markRead 成功后解除手动未读保护，避免请求失败或离线时提前拆除防反冲保护。（LP-0048 按 6072e9be6 恢复）
          this.sb.clearManualUnreadHold(threadId, scope);
          const sidebarChanged = this.applyLocalThreadUnreadState(threadId, false);
          this.invalidatePendingSidebarReads();
          // 按 6072e9be6 恢复（LP-0731）：旧位置 assets/harness/features/sidebar/actions.js:88-90；仅在侧栏本地未读态实际变更时登记延迟刷新。
          if (sidebarChanged) this.sb.markDeferredPriorityReadRefresh(threadId, token);
        }
      }
      return true;
    } catch (error) {
      if (markUnread && selectedAtStart && scope === this.currentScope()) this.sb.clearManualUnreadHold(threadId, scope);
      if (!isAbortError(error)) {
        this.options.onNotice?.(toRuntimeApiError(error, markUnread ? "标记为未读失败，请重试。" : "标记为已读失败，请重试。").message, true);
      }
      return false;
    } finally {
      this.sb.setThreadUnreadPending(threadId, false);
    }
  };

  // 按 6072e9be6 恢复（LP-0338）：旧位置 assets/harness/features/sidebar/list-state.js:534-545 & features/shell.js:772-783；
  // 跨最近/置顶/项目列表实时同步会话后台任务明细，复用 computeBackgroundTasksSignature 过滤 undefined->[] 与 elapsedMs 抖动，仅在任务集合变化或撤下旧摘要时触发侧栏刷新。
  applyThreadBackgroundTasks = (threadId: string, items: readonly unknown[]): boolean => {
    if (!threadId || !Array.isArray(items)) return false;
    const nextSig = computeBackgroundTasksSignature(items, "");
    let changed = false;
    const patchEntry = <T extends { readonly id: string }>(item: T): T => {
      if (item.id !== threadId) return item;
      const rec = item as T & {
        readonly backgroundTaskItems?: readonly unknown[];
        readonly backgroundTasks?: unknown;
      };
      const prevSig = computeBackgroundTasksSignature(rec.backgroundTaskItems, rec.backgroundTasks);
      if (prevSig === nextSig && rec.backgroundTaskItems !== undefined) {
        return item;
      }
      if (prevSig !== nextSig) {
        changed = true;
      }
      // 按 6072e9be6 恢复（LP-0340）：空明细 [] 覆盖并撤下旧 backgroundTasks 字符串摘要，防止侧栏滞留后台图标。
      return items.length === 0 ? { ...item, backgroundTaskItems: [], backgroundTasks: undefined } : { ...item, backgroundTaskItems: [...items] };
    };

    if (this.latestSnapshot) {
      const nextSnapshot = mapSidebarThreads(this.latestSnapshot, list => (list ?? []).map(patchEntry));
      this.latestSnapshot = nextSnapshot;
      if (changed) {
        this.session.syncFromCoreState({ sidebar: toSessionSidebarState(nextSnapshot) });
      }
      return changed;
    }

    const sessionSidebar = this.session.sidebar;
    if (!sessionSidebar) return false;
    const nextThreads = (sessionSidebar.threads ?? []).map(patchEntry);
    const nextPinned = (sessionSidebar.pinned ?? []).map(patchEntry);
    const nextProjects = (sessionSidebar.projects ?? []).map(project => ({
      ...project,
      threads: (project.threads ?? []).map(patchEntry),
    }));
    if (changed) {
      this.session.syncFromCoreState({
        sidebar: { ...sessionSidebar, threads: nextThreads, pinned: nextPinned, projects: nextProjects },
      });
    }
    return changed;
  };

  private async runConfirmedThreadAction(
    threadId: string,
    actionName: "rename" | "nameConversation",
    payload: Record<string, unknown>,
    unconfirmedMsg: string,
    expectedScope: string,
  ): Promise<boolean> {
    if (!this.isThreadMutable(threadId)) return false;
    const result = await this.options.transport.action<{ readonly ok?: boolean }>(actionName, payload);
    // 按 6072e9be6 恢复（LP-0732）：旧位置 assets/harness/features/sidebar/actions.js:682-685,757-760；
    // 写请求返回时若授权 scope 已切换，立即中止且不触发后续提示或刷新。
    if (this.disposed || !expectedScope || expectedScope !== this.currentScope()) return false;
    if (result?.ok !== true) throw new Error(unconfirmedMsg);
    return true;
  }
  // 按 6072e9be6 恢复（LP-0732）：旧位置 assets/harness/features/sidebar/actions.js:756-773；
  // 重命名成功后校验授权 scope，列表刷新或顶部标题刷新失败时向用户弹明确错误 Toast，不得静默吞错。
  renameThread = async (threadId: string, rawTitle: string, opts?: { readonly reloadSelectedThread?: () => Promise<unknown> }): Promise<boolean> => {
    const title = rawTitle.trim();
    if (!title || title.length > 200) {
      this.options.onNotice?.("会话名称需为 1–200 个字符。", true);
      return false;
    }
    const scope = this.currentScope();
    const isCurrentAuth = () => !this.disposed && Boolean(scope) && scope === this.currentScope();
    if (!(await this.runConfirmedThreadAction(threadId, "rename", { threadId, title }, "会话名称尚未确认保存，请刷新后核对。", scope))) {
      return false;
    }
    void this.loadSidebar({ cursor: null, fresh: true }).catch(failure => {
      if (isCurrentAuth() && !isAbortError(failure)) {
        this.emitNotice(`名称已保存，列表刷新失败：${toRuntimeApiError(failure, "请稍后重试").message}`, true);
      }
    });
    if (this.getSelectedThreadId() === threadId) {
      const reloadPromise = typeof opts?.reloadSelectedThread === "function" ? opts.reloadSelectedThread() : this.options.onReloadSelectedThread?.("rename");
      void Promise.resolve(reloadPromise).catch(failure => {
        if (isCurrentAuth() && !isAbortError(failure)) {
          this.emitNotice(`名称已保存，顶部标题刷新失败：${toRuntimeApiError(failure, "请稍后重试").message}`, true);
        }
      });
    }
    return true;
  };
  triggerConversationNaming = async (threadId: string, mode: "regenerate" | "resume"): Promise<boolean> => {
    const scope = this.currentScope();
    if (!(await this.runConfirmedThreadAction(threadId, "nameConversation", { threadId, mode }, "命名请求尚未确认，请稍后核对。", scope))) {
      return false;
    }
    this.options.onNotice?.(mode === "resume" ? "已恢复自动命名，正在生成标题。" : "正在重新生成标题。", false);
    return true;
  };

  private getSelectedThreadId(): string | null {
    const active = this.options.getActiveThreadState?.();
    if (active && typeof active.selectedId === "string" && active.selectedId) return active.selectedId;
    return this.session.selectedThreadId ?? null;
  }

  private handleDeletionDecision(
    threadId: string,
    deviceId: string,
    outcome: DeletionOutcomeInput,
    opts: {
      readonly background?: boolean;
      readonly followPending?: boolean;
      readonly manualCheck?: boolean;
      readonly forceNotice?: boolean;
      readonly allowPoll: boolean;
    },
  ): DeletionResolutionDecision {
    const decision = this.sb.resolveDeletionOutcome(threadId, outcome, deviceId);
    const isCurrentDevice = deviceId === this.currentDeviceId();
    if (decision.nextState === "deleted") {
      // 按 6072e9be6 恢复（LP-0095 / C2-0648）：旧位置 assets/harness/features/sidebar/thread-deletion.js:126-148；
      // 其他设备同 ID 已删除仅在对应 deviceId 键下记录，绝不清除当前设备的会话、草稿、侧栏条目或未确认删除回执。
      if (isCurrentDevice) {
        // 按 6072e9be6 恢复（LP-0018）：移除实时切片前保留线程快照（含侧边父会话关系），供删除收尾判定手机/Android 侧边退回父会话。
        const previousThread = this.threadLive.byThreadId[threadId]?.thread ?? null;
        this.threadLive.removeThread(threadId);
        this.receipt.removeOwner(sideReceiptOwnerKey(threadId));
        this.receipt.removeConfirmedMessages(MAIN_RECEIPT_OWNER_KEY, [threadId]);
        this.sb.clearManualUnreadHold(threadId);
        if (this.latestSnapshot) {
          this.latestSnapshot = mapSidebarThreads(this.latestSnapshot, list => (list ?? []).filter(i => i.id !== threadId));
          this.session.syncFromCoreState({ sidebar: toSessionSidebarState(this.latestSnapshot) });
          this.syncUnreadBadge(this.latestSnapshot);
          this.persistSidebarDisplaySnapshot(this.latestSnapshot);
        }
        const persistErrSeqBefore = getQueuedEditPersistErrorSeq();
        this.options.onThreadDeleted?.(threadId, { deviceId, thread: previousThread });
        const hadQueuedEditStorageError = getQueuedEditPersistErrorSeq() !== persistErrSeqBefore;
        if (!opts.background || opts.followPending) {
          void this.loadSidebar({ cursor: null, fresh: true }).catch(() => {});
        }
        // 按 6072e9be6 恢复（LP-0493）：若删除清理队列编辑草稿时触发了存储异常告警，后续普通非错误删除提示不得同步覆盖该告警。
        if (hadQueuedEditStorageError && !decision.isErrorNotice) {
          return decision;
        }
      }
    } else if (decision.nextState === "pending" && opts.allowPoll) {
      // 40s 超时转 pending：仅按退避序列轮询 GET /api/receipts/<id>，绝不重发 deleteThread。
      const pollKey = `${deviceId}:${threadId}`;
      const timerId = this.sb.schedulePendingDeletionPoll(
        threadId,
        (liveRec, nextAttempt) => {
          this.activeDeletionPollKeys.delete(pollKey);
          void this.checkThreadDeletion(liveRec, { background: true, followPending: true, attempt: nextAttempt });
        },
        deviceId,
      );
      if (timerId !== null) this.activeDeletionPollKeys.add(pollKey);
    } else {
      this.activeDeletionPollKeys.delete(`${deviceId}:${threadId}`);
    }
    // 按 6072e9be6 恢复（LP-0198）：旧位置 assets/harness/features/sidebar/thread-deletion.js:289-325；
    // 区分前台手动核对（「已确认会话永久删除」）、普通后台静默与 followPending 退避收敛提示。
    const shouldNotify =
      isCurrentDevice &&
      (opts.forceNotice === true ||
        decision.nextState === "cleared" ||
        (decision.nextState === "deleted"
          ? !opts.background || opts.followPending === true
          : !opts.background || (opts.followPending === true && decision.nextState !== "pending")));
    if (shouldNotify) {
      const manualConfirmedMessage =
        opts.manualCheck === true && decision.nextState === "deleted" && !outcome.message && outcome.status !== "partial"
          ? "已确认会话永久删除"
          : decision.noticeMessage;
      this.options.onNotice?.(manualConfirmedMessage, decision.isErrorNotice);
    }
    return decision;
  }

  // 按 6072e9be6 恢复（LP-0095 / C2-0648）：旧位置 assets/harness/features/sidebar/thread-deletion.js:126-148；
  // 供外部事件/原生删除按 deviceId 隔离登记已删除状态，其他设备同 ID 已删除绝不清理当前设备的未确认回执与实时会话。
  applyExternalThreadDeletion = (threadId: string, deviceId = this.currentDeviceId()): DeletionResolutionDecision | null => {
    const id = typeof threadId === "string" ? threadId.trim() : "";
    if (!id) return null;
    const resolvedDevice = typeof deviceId === "string" && deviceId.trim() ? deviceId.trim() : this.currentDeviceId();
    return this.handleDeletionDecision(
      id,
      resolvedDevice,
      { ok: true, deleted: true, threadId: id, receiptState: "completed" },
      { background: true, allowPoll: false },
    );
  };

  checkThreadDeletion = async (
    record: ThreadDeletionRecord,
    opts: { readonly background?: boolean; readonly followPending?: boolean; readonly attempt?: number; readonly fromConnection?: boolean } = {},
  ): Promise<DeletionResolutionDecision | null> => {
    const { deviceId, threadId, id } = record;
    const pollKey = `${deviceId}:${threadId}`;
    const isStale = () => this.disposed || deviceId !== this.currentDeviceId();
    const recordMatches = () => this.sb.getThreadDeletion(threadId, deviceId)?.id === id;
    if (
      isStale() ||
      this.isReadOnly() ||
      !this.isTransportOnline() ||
      this.sb.isThreadDeletionChecking(threadId, deviceId) ||
      !recordMatches() ||
      this.sb.isThreadDeleted(threadId, deviceId)
    )
      return null;
    // 按 6072e9be6 恢复（LP-0743）：旧位置 assets/harness/features/sidebar/thread-deletion.js:268；
    // 连接恢复触发的后台核对若已有退避轮询定时器在途，不得打断或覆盖原轮询节奏。
    if (opts.fromConnection && this.activeDeletionPollKeys.has(pollKey)) return null;
    this.activeDeletionPollKeys.delete(pollKey);
    this.sb.clearDeletionPoll(threadId, deviceId);
    this.sb.setDeletionChecking(threadId, true, deviceId);
    try {
      const receipt = await this.options.transport.readReceipt<Record<string, unknown>>(id, {
        resourcePriority: opts.background ? "background" : "foreground",
      });
      if (isStale() || this.isReadOnly()) return null;
      // 按 6072e9be6 恢复（LP-0198）：旧位置 assets/harness/features/sidebar/thread-deletion.js:274-279；
      // 普通后台核对切走会话后丢弃迟到结果；requestId 串回执保留原记录并提示专属中文说明。
      if (opts.background && !opts.followPending && this.getSelectedThreadId() !== threadId) return null;
      if (this.sb.isThreadDeleted(threadId, deviceId) || !recordMatches()) return null;
      if (receipt.requestId !== id) {
        return this.handleDeletionDecision(
          threadId,
          deviceId,
          {
            operationState: "unknown",
            receiptState: "unknown",
            outcomeUnknown: true,
            message: "删除回执与原请求不匹配，原记录已保留；不会重复删除。",
          },
          { background: opts.background, followPending: opts.followPending, forceNotice: true, allowPoll: false },
        );
      }
      return this.handleDeletionDecision(threadId, deviceId, buildDeletionOutcome(asRecord(receipt.result), receipt.state), {
        background: opts.background,
        followPending: opts.followPending,
        manualCheck: !opts.background,
        allowPoll: !opts.background || opts.followPending === true,
      });
    } catch (error) {
      if (
        isAbortError(error) ||
        isStale() ||
        this.sb.isThreadDeleted(threadId, deviceId) ||
        !recordMatches() ||
        (opts.background && !opts.followPending && this.getSelectedThreadId() !== threadId)
      )
        return null;
      const apiErr = toRuntimeApiError(error, "删除回执核对失败。");
      if (apiErr.message.includes("与原请求不匹配") || apiErr.message.includes("与原请求不一致")) {
        return this.handleDeletionDecision(
          threadId,
          deviceId,
          {
            operationState: "unknown",
            receiptState: "unknown",
            outcomeUnknown: true,
            message: "删除回执与原请求不匹配，原记录已保留；不会重复删除。",
          },
          { background: opts.background, followPending: opts.followPending, forceNotice: true, allowPoll: false },
        );
      }
      const notFound = apiErr.status === 404;
      if (opts.followPending) {
        if (!this.isTransportOnline() || this.isReadOnly()) return null;
        return this.handleDeletionDecision(
          threadId,
          deviceId,
          {
            operationState: notFound ? "unknown" : "pending",
            receiptState: notFound ? "unknown" : "pending",
            outcomeUnknown: true,
            message: notFound ? "未找到删除回执，请在本机核对；不会自动重试删除。" : apiErr.message,
            errorCode: apiErr.status,
          },
          { background: true, followPending: true, allowPoll: !notFound },
        );
      }
      return this.handleDeletionDecision(
        threadId,
        deviceId,
        {
          operationState: "unknown",
          receiptState: "unknown",
          outcomeUnknown: true,
          message: notFound ? "未找到删除回执，请在本机核对；不会自动重试删除。" : apiErr.message,
          errorCode: apiErr.status,
        },
        {
          background: opts.background,
          forceNotice: !opts.background || this.getSelectedThreadId() === threadId,
          allowPoll: false,
        },
      );
    } finally {
      this.sb.setDeletionChecking(threadId, false, deviceId);
    }
  };

  // 按 6072e9be6 恢复（LP-0067 / LP-0838）：旧位置 assets/harness/features/sidebar/thread-deletion.js:167-183, 196, 216；
  // 统一合并显式注入的 hasDeletionConflict、Zustand Store 实时状态与协议层 threadDeletionConflict，
  // 拦截当前会话自身 busy/stopping、侧栏写忙、待确认回执、压缩锁、取回在途、目标编辑、队列忙与审批/提问回复，绝不因另一会话运行误阻空闲会话。
  hasDeletionConflict = (threadId: string): boolean => {
    const id = typeof threadId === "string" ? threadId.trim() : "";
    if (!id) return false;
    if (typeof this.options.hasDeletionConflict === "function") {
      return Boolean(this.options.hasDeletionConflict(id));
    }
    const sbState = this.sb;
    const sessionState = this.session;
    const liveSlice = this.threadLive.byThreadId[id];
    const receiptOwners = Object.values(this.receipt.owners);
    const sideOwner = this.receipt.owners[sideReceiptOwnerKey(id)];
    const activeState = this.options.getActiveThreadState?.();
    const selectedIsTarget = sessionState.selectedThreadId === id;
    const threadTargetKey = buildReceiptTargetKey({ threadId: id });
    const hasTargetTokens = (this.receipt.targetActivities[`${MAIN_RECEIPT_OWNER_KEY}::${threadTargetKey}`]?.length ?? 0) > 0;
    const mainTargetActivity =
      selectedIsTarget || hasTargetTokens ? this.receipt.getActivityForTarget(MAIN_RECEIPT_OWNER_KEY, threadTargetKey) : IDLE_RECEIPT_ACTIVITY;
    const storeBusyOrStopping =
      (selectedIsTarget && isThreadSliceActive(liveSlice)) ||
      mainTargetActivity.busy === true ||
      mainTargetActivity.stopping === true ||
      (activeState?.selectedId === id && (activeState.active === true || activeState.busy === true)) ||
      sideOwner?.activities.busy === true ||
      sideOwner?.activities.stopping === true;
    const storeSidebarBusy = Boolean(sbState.priorityClearingScope) || Boolean(sidebarBusy);
    const storePendingReceipt = receiptOwners.some(owner => owner?.pending?.threadId === id);
    const storeCompactionLocked = Boolean((liveSlice?.compaction?.state && liveSlice.compaction.state !== "idle") || liveSlice?.compaction?.active === true);
    const storeApprovalOrQuestionInFlight = receiptOwners.some(
      owner =>
        owner?.approvals.some(item => item.threadId === id && (item.status === "submitting" || item.status === "confirming")) ||
        owner?.questions.some(item => item.threadId === id && (item.status === "submitting" || item.status === "confirming")),
    );
    const protocolConflict = protocolSession?.device?.id
      ? Boolean(threadDeletionConflict(id))
      : (readMainSessionState().selectedId === id && (Boolean(getBusy()) || Boolean(getStopping()))) ||
        queuedEdits.get(id)?.state === "starting" ||
        [...queuedActionBusy].some((key: unknown) => typeof key === "string" && key.startsWith(`${id}:`));
    return Boolean(
      storeBusyOrStopping || storeSidebarBusy || storePendingReceipt || storeCompactionLocked || storeApprovalOrQuestionInFlight || protocolConflict,
    );
  };

  deleteThread = async (
    item: { readonly id: string; readonly title?: string },
    opts: { readonly requireStorage?: boolean } = {},
  ): Promise<DeletionResolutionDecision | null> => {
    const deviceId = this.currentDeviceId();
    if (!item?.id || this.isReadOnly() || !this.canConnectBackend(item.id) || this.hasDeletionConflict(item.id) || this.sb.getThreadDeletion(item.id, deviceId))
      return null;
    const nativePermanent = isClaudeOrAgy(item.id);
    if (nativePermanent && this.options.getCapabilities?.().nativePermanentDeletion === false) {
      const msg = "当前服务尚不支持该实例的永久删除，请更新 Elves 后重试。";
      this.options.onNotice?.(msg, true);
      throw new Error(msg);
    }
    const receiptId = generateIdempotencyKey("del");
    if (!this.sb.beginDeletionConfirm(item.id, item.title ?? "未命名会话", receiptId, deviceId)) return null;
    try {
      this.sb.markDeletionSubmitting(item.id, deviceId, { requiredStorage: opts.requireStorage ?? true });
      const res = await this.options.transport.action<Record<string, unknown>>(
        "deleteThread",
        compactRecord({ threadId: item.id, permanent: nativePermanent ? true : undefined }),
        { receiptId, requireMatchingRequestId: true },
      );
      const resRecord = asRecord(res);
      const outcome = buildDeletionOutcome(resRecord, "completed", true);
      // 按 6072e9be6 恢复（LP-0743）：旧位置 assets/harness/features/sidebar/thread-deletion.js:222-226；
      // 矛盾成功（ok=true 但 deleted!=true 或 threadId 不匹配）禁止透传可能含“已删除”的 result.message，统一提示核对回执。
      const isIncompleteOrContradictory =
        resRecord.ok !== true || resRecord.deleted !== true || resRecord.threadId !== item.id || resRecord.outcomeUnknown === true;
      const normalizedOutcome: DeletionOutcomeInput = isIncompleteOrContradictory
        ? {
            ...outcome,
            outcomeUnknown: true,
            message:
              resRecord.outcomeUnknown === true || resRecord.ok === false
                ? asOptionalString(resRecord.message) || "删除结果尚未确认，请核对回执，勿重复删除。"
                : "删除结果尚未确认，请核对回执，勿重复删除。",
          }
        : outcome;
      return this.handleDeletionDecision(item.id, deviceId, normalizedOutcome, { allowPoll: false });
    } catch (error) {
      if (this.sb.isThreadDeleted(item.id, deviceId)) return null;
      const apiErr = toRuntimeApiError(error, "删除结果尚未确认，请在侧栏菜单点击「核对删除结果」，勿重复删除。");
      const errState = classifyOperationErrorState(apiErr);
      return this.handleDeletionDecision(
        item.id,
        deviceId,
        {
          ok: false,
          deleted: false,
          outcomeUnknown: apiErr.outcomeUnknown || errState !== "failed",
          operationState: errState,
          receiptState: errState,
          message: apiErr.message,
          errorCode: apiErr.status,
        },
        { background: errState === "pending", followPending: errState === "pending", allowPoll: true },
      );
    }
  };

  restorePendingDeletions = (): void => {
    this.sb.restoreDeletionsFromStorage();
    const deviceId = this.currentDeviceId();
    for (const rec of Object.values(this.sb.deletions)) {
      if (rec.deviceId === deviceId && (rec.state === "pending" || rec.state === "unknown")) {
        void this.checkThreadDeletion(rec, { background: true, followPending: rec.state === "pending" });
      }
    }
  };
  // 按 6072e9be6 恢复（LP-0034）：旧位置 assets/harness/features/sidebar/list.js:231-285；
  // 独立客户端后台轻量未读刷新：共享在途请求并合并后续刷新（again=true），携带 lightweight:true，
  // 校验授权作用域/实例/隐藏态/离页态拒绝陈旧结果，网络错误保留最后确认角标且不替换主侧栏对象。
  refreshUnreadBadge = async (): Promise<RawSidebarResponse | null> => {
    if (
      this.disposed ||
      !this.isUnreadBadgeAvailable() ||
      !this.currentDeviceId() ||
      this.isPageLeaving() ||
      !this.isHidden() ||
      (typeof navigator !== "undefined" && navigator.onLine === false)
    ) {
      return null;
    }
    if (this.inFlightBadgeLoad) {
      this.inFlightBadgeLoad.again = true;
      return this.inFlightBadgeLoad.promise;
    }
    const deviceId = this.currentDeviceId();
    const scope = this.currentScope();
    const instances = this.enabledInstances();
    const instancesKey = JSON.stringify(instances);
    const controller = new AbortController();
    const request: { readonly controller: AbortController; again: boolean; promise: Promise<RawSidebarResponse | null> } = {
      controller,
      again: false,
      promise: Promise.resolve(null),
    };
    const isCurrent = () =>
      !this.disposed &&
      this.inFlightBadgeLoad === request &&
      !controller.signal.aborted &&
      this.isHidden() &&
      !this.isPageLeaving() &&
      this.currentDeviceId() === deviceId &&
      this.currentScope() === scope &&
      JSON.stringify(this.enabledInstances()) === instancesKey;
    this.inFlightBadgeLoad = request;
    this.badgeController = controller;
    request.promise = (async (): Promise<RawSidebarResponse | null> => {
      let lastMerged: RawSidebarResponse | null = null;
      try {
        do {
          request.again = false;
          // 托盘后台未读角标轮询只需纯内存未读计数，携带 lightweight=true 让服务端跳过全部目录发现与外部占用扫描。（LP-0034 按 6072e9be6 恢复）
          const value = await this.options.transport.request<RawSidebarResponse>("/api/read/sidebar", {
            method: "POST",
            signal: controller.signal,
            resourcePriority: "background",
            body: compactRecord({ cursor: null, enabledInstanceIds: instances, lightweight: true }),
          });
          if (!isCurrent()) return lastMerged;
          const { merged } = this.processSidebarResult(value, deviceId);
          lastMerged = merged;
          this.syncUnreadBadge(merged);
        } while (request.again && isCurrent());
        return lastMerged;
      } catch {
        // 后台读取失败保留最后确认的数字，不伪造零值或阻塞聊天。（LP-0034 按 6072e9be6 恢复）
        return lastMerged;
      } finally {
        if (this.inFlightBadgeLoad === request) this.inFlightBadgeLoad = null;
        if (this.badgeController === controller) this.badgeController = null;
      }
    })();
    return request.promise;
  };
  stopUnreadBadgePolling = (clearCount = false): void => {
    if (this.badgePollTimer !== null) (this.options.clearIntervalFn ?? (id => clearInterval(id as ReturnType<typeof setInterval>)))(this.badgePollTimer);
    this.badgePollTimer = null;
    this.inFlightBadgeLoad?.controller.abort();
    this.inFlightBadgeLoad = null;
    this.badgeController?.abort();
    this.badgeController = null;
    if (clearCount && this.isUnreadBadgeAvailable()) this.pushUnreadBadge(0);
  };
  startUnreadBadgePolling = (): void => {
    this.stopUnreadBadgePolling(false);
    if (this.disposed || !this.isUnreadBadgeAvailable() || !this.currentDeviceId() || !this.isHidden() || this.isPageLeaving()) return;
    // 仅独立客户端主窗口在后台保留轻量未读刷新；无事件或断线后以 60 秒纯内存轻量只读查询（lightweight: true）补齐。（LP-0034 按 6072e9be6 恢复）
    void this.refreshUnreadBadge();
    this.badgePollTimer = (this.options.setIntervalFn ?? ((cb: () => void, ms: number) => setInterval(cb, ms)))(
      () => void this.refreshUnreadBadge(),
      UNREAD_BADGE_POLL_INTERVAL_MS,
    );
  };
  getLatestSnapshot = (): RawSidebarResponse | null => this.latestSnapshot;
  handleAuthChanged = (nextScope = ""): void => {
    this.clearActiveWork(true);
    this.latestSnapshot = null;
    this.sharedRevision = null;
    this.sharedEpoch = "";
    this.sharedBaseline = {};
    this.confirmedViewMode = null;
    this.sb.setScope(nextScope);
  };
  dispose = (): void => {
    this.disposed = true;
    this.unsubscribeDemotionRefresh?.();
    this.unsubscribeDemotionRefresh = null;
    this.clearActiveWork(false);
    this.sb.dispose();
  };
}

export type SidebarController = Pick<SidebarRuntimeController, keyof SidebarRuntimeController>;

/** 创建侧栏运行时控制器。 */
export function createSidebarController(options: SidebarControllerOptions): SidebarController {
  return new SidebarRuntimeController(options);
}

export interface NativeProjectBridgeAuthLike {
  readonly getState: () => {
    readonly authenticated: boolean;
    readonly readOnly: boolean;
    readonly authScope?: string;
    readonly authEpoch?: number;
  };
}

export interface NativeProjectBridgeSidebarLike {
  readonly loadSidebar: (opts?: LoadSidebarOptions) => Promise<RawSidebarResponse | null>;
  readonly getLatestSnapshot?: () => RawSidebarResponse | null;
}

export interface NativeProjectBridgeOptions {
  readonly getSelectionVersion?: () => number;
  readonly showConversationPage?: () => Promise<boolean | undefined | void> | boolean | undefined | void;
}

let inFlightNativeProjectNavigation: Promise<void> | null = null;

// 按 6072e9be6 恢复（LP-0319 C2-0925）：旧位置 assets/harness/features/session/native-projects.js:10-56
// 文件夹读取期间用户手动切换会话时取消旧跳转并消费原生确认请求；授权变化时取消跳转并保留原待处理请求供新授权处理；只读与独立会话窗口不消费。
export function consumeNativeProjectBridge(
  auth: NativeProjectBridgeAuthLike,
  sidebar: NativeProjectBridgeSidebarLike,
  isSessionWindow: boolean,
  onReady: (projectId: string) => void | Promise<void>,
  opts: NativeProjectBridgeOptions = {},
): Promise<void> {
  const bridge = (
    globalThis as {
      readonly __ELVES_CLIENT__?: {
        readonly projectNavigation?: (ackId?: string) => Promise<{ readonly projectId?: string; readonly requestId?: string } | null | undefined>;
      };
    }
  ).__ELVES_CLIENT__;
  const initialState = auth.getState();
  const isIndependentWindow = isSessionWindow || (typeof document !== "undefined" && document.documentElement?.dataset?.sessionWindow === "true");
  if (typeof bridge?.projectNavigation !== "function" || !initialState.authenticated || initialState.readOnly || isIndependentWindow) {
    return Promise.resolve();
  }
  if (inFlightNativeProjectNavigation) return inFlightNativeProjectNavigation;
  const initialScope = initialState.authScope ?? "";
  const initialEpoch = initialState.authEpoch;
  const isCurrentAuth = () => {
    const st = auth.getState();
    return Boolean(st.authenticated && !st.readOnly && (st.authScope ?? "") === initialScope && st.authEpoch === initialEpoch);
  };
  const readSelectionVersion = () =>
    typeof opts.getSelectionVersion === "function" ? opts.getSelectionVersion() : Number(readMainSessionState().selectionVersion ?? 0);
  let navigationVersion = readSelectionVersion();

  const run = (async () => {
    let pending = await bridge.projectNavigation!();
    while (pending && isCurrentAuth()) {
      if (
        typeof pending.projectId !== "string" ||
        !/^elves-project-[0-9a-f]{64}$/.test(pending.projectId) ||
        typeof pending.requestId !== "string" ||
        !pending.requestId ||
        pending.requestId.length > 100
      ) {
        throw new Error("原生项目选择无效，请重新添加文件夹。");
      }
      const snapshot = await sidebar.loadSidebar({ fresh: true });
      if (!isCurrentAuth()) return;
      if (readSelectionVersion() !== navigationVersion) {
        // 文件夹已经保存；用户后续手动切换会话时取消旧的自动跳转并消费确认，不能迟到覆盖当前会话。（LP-0319 按 6072e9be6 恢复）
        await bridge.projectNavigation!(pending.requestId);
        return;
      }
      const projects = snapshot?.projects ?? sidebar.getLatestSnapshot?.()?.projects ?? [];
      if (!projects.some(project => project.id === pending!.projectId)) {
        throw new Error("所选文件夹尚未出现在项目列表，请刷新后重试。");
      }
      if (typeof opts.showConversationPage === "function" && (await opts.showConversationPage()) === false) {
        return;
      }
      if (!isCurrentAuth()) return;
      await onReady(pending.projectId);
      navigationVersion = readSelectionVersion();
      if (!isCurrentAuth()) return;
      pending = await bridge.projectNavigation!(pending.requestId);
    }
  })().finally(() => {
    if (inFlightNativeProjectNavigation === run) inFlightNativeProjectNavigation = null;
  });
  inFlightNativeProjectNavigation = run;
  return run;
}
