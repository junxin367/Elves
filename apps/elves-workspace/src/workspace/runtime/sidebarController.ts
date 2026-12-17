// 侧栏运行时控制器（sidebarController.ts）：
// - 驱动 useSidebarStore 与 useSessionStore 对接真实 Harness 接口：
//   /api/read/sidebar、/api/settings/shared、/api/action/{pinThread,pinProject,removeProject,clearRecentPriority,markRead,markUnread,rename,nameConversation,deleteThread}
//   以及 /api/receipts/<id> 删除事务回执核对；
// - 完整覆盖并发防闪灰锁与 [600,1500,3000]ms 退避、删除回执落盘与退避轮询（绝不重发删除）、选中会话一致性复核及桌面未读角标同步。

import { mergeIncompleteSidebar as protocolMergeIncompleteSidebar, visibleProjectThreads } from "../../protocol/sidebar/list-state";
import { MAIN_RECEIPT_OWNER_KEY, type ReceiptStoreHook, sideReceiptOwnerKey, useReceiptStore } from "../../stores/receiptStore";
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
  isMainSidebarThread,
  toSharedSidebarMode,
  useSidebarStore,
} from "../../stores/sidebarStore";
import { type ThreadLiveStoreHook, useThreadLiveStore } from "../../stores/threadLiveStore";
import { normalizeUnixTimestampMs } from "../../../../../assets/harness/format.js";
import {
  type PrioritySortMode,
  type SidebarProjectEntry,
  type SidebarSortOrder,
  type SidebarThreadEntry,
  type SidebarViewMode,
  type ThreadDeletionRecord,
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
  readonly getCapabilities?: () => { readonly sharedSettings?: boolean; readonly nativePermanentDeletion?: boolean };
  readonly getActiveThreadState?: () => ActiveThreadReconcileContext | null;
  readonly hasDeletionConflict?: (threadId: string) => boolean;
  readonly onNotice?: (message: string, isError?: boolean) => void;
  readonly onReloadSelectedThread?: (reason: "ownership" | "content" | "rename") => Promise<unknown> | void;
  readonly onMarkVisibleThreadRead?: (threadId: string) => Promise<unknown> | void;
  readonly onThreadDeleted?: (threadId: string) => void;
  readonly onUnreadBadgeSync?: (count: number) => void;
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
        pinned: p.pinned,
        instanceId: p.instanceId,
        projectInstanceIds: p.projectInstanceIds,
        threads: (p.threads ?? []) as readonly SidebarThreadSummary[],
      }) satisfies SidebarProjectGroup,
  ),
  threads: (snapshot.recent ?? []) as readonly SidebarThreadSummary[],
  pinned: (snapshot.pinnedThreads ?? []) as readonly SidebarThreadSummary[],
  nextCursor: snapshot.nextCursor ?? null,
  hasMore: Boolean(snapshot.hasMore || snapshot.nextCursor),
});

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
  private sharedWriteChain: Promise<void> = Promise.resolve();
  private clearableRetryTimer: unknown = null;
  private clearableRetryAttempts = 0;
  private refreshDebounceTimer: unknown = null;
  private badgePollTimer: unknown = null;
  private badgeController: AbortController | null = null;
  private inFlightLoad: InFlightSidebarLoad | null = null;

  constructor(private readonly options: SidebarControllerOptions) {}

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
  private isHidden = () =>
    typeof this.options.isDocumentHidden === "function" ? this.options.isDocumentHidden() : typeof document !== "undefined" && document.hidden === true;
  private currentDeviceId = () => this.options.transport.getDeviceId?.() ?? this.session.deviceId ?? "";
  private currentScope = () => this.options.transport.getScope?.() ?? this.sb.scope ?? this.currentDeviceId();
  private enabledInstances = () => this.options.transport.getEnabledInstanceIds?.() ?? this.session.instances.filter(i => i.enabled !== false).map(i => i.id);
  private isReadOnly = () => Boolean(this.options.transport.getReadOnly?.() ?? this.session.readOnly);
  private isThreadMutable = (threadId: string) =>
    Boolean(threadId) && !this.isReadOnly() && !this.sb.isThreadDeletionLocked(threadId) && !this.sb.isThreadDeleted(threadId);
  private cancelClearableRetry(): void {
    this.clearableRetryTimer = this.clearTimerHandle(this.clearableRetryTimer);
    this.clearableRetryAttempts = 0;
  }
  private clearActiveWork(clearBadgeCount: boolean): void {
    this.loadVersion += 1;
    this.inFlightLoad?.controller.abort();
    this.inFlightLoad = null;
    this.cancelClearableRetry();
    this.refreshDebounceTimer = this.clearTimerHandle(this.refreshDebounceTimer);
    this.stopUnreadBadgePolling(clearBadgeCount);
  }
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
    if (decision.reload && decision.reason) void Promise.resolve(this.options.onReloadSelectedThread?.(decision.reason)).catch(() => {});
    if (row.hasUnreadTurn && !ctx.active) void Promise.resolve(this.options.onMarkVisibleThreadRead?.(row.id)).catch(() => {});
    return decision;
  };

  private commitSnapshot(snapshot: RawSidebarResponse, freshIds: ReadonlySet<string> | null): void {
    this.latestSnapshot = snapshot;
    this.sb.syncPrioritySnapshot(snapshot, freshIds);
    this.sb.setPagination({ nextCursor: snapshot.nextCursor ?? null, hasMore: Boolean(snapshot.hasMore || snapshot.nextCursor), loadingMore: false });
    this.session.syncFromCoreState({ sidebar: toSessionSidebarState(snapshot) });
    this.syncUnreadBadge(snapshot);
    this.reconcileSelectedThread(snapshot);
  }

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
    if (this.disposed) return null;
    const { cursor = null, fresh = false, lightweight = false } = opts;
    const deviceId = this.currentDeviceId();
    if (!clearableBackoff) this.cancelClearableRetry();
    if (!lightweight && this.inFlightLoad) {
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
    const controller = new AbortController();
    const signal = opts.signal ?? controller.signal;
    const rec: InFlightSidebarLoad = { version, deviceId, controller, cursor, nextCursor: cursor, again: false, promise: Promise.resolve(null) };
    const isStale = () => this.disposed || signal.aborted || version !== this.loadVersion || deviceId !== this.currentDeviceId();
    const runLoop = async (): Promise<RawSidebarResponse | null> => {
      let lastApplied: RawSidebarResponse | null = null;
      let clearableRetried = false;
      do {
        if (isStale()) return lastApplied;
        rec.again = false;
        rec.cursor = rec.nextCursor;
        const result = await this.options.transport.request<RawSidebarResponse>("/api/read/sidebar", {
          method: "POST",
          signal,
          resourcePriority: opts.resourcePriority ?? "foreground",
          body: compactRecord({ cursor: rec.cursor, enabledInstanceIds: this.enabledInstances(), lightweight: lightweight ? true : undefined }),
        });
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
  loadMoreSidebar = async (): Promise<RawSidebarResponse | null> => {
    const { loadingMore, nextCursor } = this.sb;
    if (loadingMore || !nextCursor) return this.latestSnapshot;
    this.sb.setLoadingMore(true);
    try {
      return await this.loadSidebar({ cursor: nextCursor, resourcePriority: "foreground" });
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
      if (strictRead) throw new Error("共享设置读取失败。");
      return;
    }
    const snap = asRecord(res.snapshot);
    this.sharedBaseline = asRecord(snap.settings);
    this.sharedEpoch = asOptionalString(snap.epoch) ?? this.sharedEpoch;
    this.sharedRevision = asOptionalNumber(snap.revision) ?? this.sharedRevision;
    this.sb.syncSharedPreferences({
      scope,
      epoch: this.sharedEpoch,
      ready: true,
      error: null,
      sidebar: (this.sharedBaseline.sidebar as SharedSidebarPreferences | undefined) ?? null,
    });
  }

  syncSharedPreferences = async (): Promise<void> => {
    if (this.options.getCapabilities?.().sharedSettings !== false) await this.requestShared(this.currentScope(), "GET", undefined, true);
  };

  private saveSharedPatch(patch: Partial<SharedSidebarPreferences>): Promise<void> {
    const scope = this.currentScope();
    const next = this.sharedWriteChain
      .catch(() => {})
      .then(async () => {
        if (this.disposed || scope !== this.currentScope() || this.isReadOnly()) return;
        await this.requestShared(
          scope,
          "POST",
          compactRecord({
            operation: "save",
            patch: { sidebar: patch },
            expectedRevision: this.sharedRevision ?? undefined,
            base: this.sharedBaseline,
          }),
        );
      });
    this.sharedWriteChain = next;
    return next;
  }

  private async savePendingPref(
    token: number | null,
    requireToken: boolean,
    applyLocal: () => void,
    patch: Partial<SharedSidebarPreferences>,
    clear: (t: number) => void,
  ): Promise<void> {
    if (requireToken && token === null) return;
    applyLocal();
    try {
      await this.saveSharedPatch(patch);
    } finally {
      if (token !== null) clear(token);
    }
  }

  setViewMode = async (mode: SidebarViewMode): Promise<void> => {
    this.sb.setViewMode(mode);
    await this.saveSharedPatch({ mode: toSharedSidebarMode(mode) });
  };
  toggleViewMode = async (): Promise<SidebarViewMode> => {
    const next = this.sb.toggleViewMode();
    await this.saveSharedPatch({ mode: toSharedSidebarMode(next) });
    return next;
  };
  setShowPinned = (show: boolean): Promise<void> =>
    this.savePendingPref(
      this.sb.beginPendingShowPinned(show),
      false,
      () => this.sb.setShowPinned(show),
      { showPinned: show },
      t => this.sb.clearPendingShowPinned(t),
    );
  toggleShowPinned = (): Promise<void> => this.setShowPinned(this.sb.toggleShowPinned());
  setPrioritySort = (sort: PrioritySortMode): Promise<void> =>
    this.savePendingPref(
      this.sb.beginPendingPrioritySort(sort),
      true,
      () => this.sb.setPrioritySort(sort),
      { prioritySort: sort },
      t => this.sb.clearPendingPrioritySort(t),
    );
  setSortOrder = (target: "chats" | "projects" | "pinned", mode: SidebarSortOrder): Promise<void> => this.saveSharedPatch({ [target]: mode });
  private async togglePin(actionName: "pinThread" | "pinProject", payload: Record<string, unknown>, guardThreadId?: string): Promise<boolean> {
    if (guardThreadId ? !this.isThreadMutable(guardThreadId) : this.isReadOnly()) return false;
    await this.options.transport.action(actionName, payload);
    await this.loadSidebar({ cursor: null, fresh: true });
    return true;
  }
  togglePinThread = (threadId: string, pinned: boolean): Promise<boolean> => this.togglePin("pinThread", { threadId, pinned }, threadId);
  togglePinProject = (projectId: string, pinned: boolean): Promise<boolean> =>
    projectId ? this.togglePin("pinProject", { projectId, pinned }) : Promise.resolve(false);

  removeProject = async (projectId: string): Promise<boolean> => {
    const scope = this.currentScope();
    if (this.disposed || !projectId || this.isReadOnly() || !this.latestSnapshot?.projects?.some(p => p.id === projectId)) return false;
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
      if (!this.disposed && scope === this.currentScope()) this.options.onNotice?.(toRuntimeApiError(error, "移除项目失败。").message, true);
      return false;
    }
  };

  clearRecentPriority = async (threadIds: readonly string[], opts: { readonly single?: boolean } = {}): Promise<boolean> => {
    const scope = this.currentScope();
    if (this.isReadOnly() || !scope || threadIds.length === 0 || this.sb.priorityClearingScope === scope) return false;
    const submittedIds = threadIds.slice(0, PRIORITY_MAX_CLEAR_IDS);
    const receiptId = generateIdempotencyKey("clear-priority");
    this.sb.setPriorityClearingScope(scope);
    // 发起请求前预先登记回声抑制，防止 WS 广播早于 HTTP 回执到达触发冗余全量刷新。
    this.sb.registerPriorityRefreshSuppression(`req:${receiptId}`, 30_000);
    let refreshMode: "blocking" | "background" | "none" = "blocking";
    try {
      const result = await this.options.transport.action<PriorityClearReceiptResult>(
        "clearRecentPriority",
        { threadIds: submittedIds, enabledInstanceIds: this.enabledInstances() },
        { receiptId },
      );
      if (scope !== this.currentScope()) return false;
      if (!result?.removed) {
        this.options.onNotice?.(opts.single ? "该会话当前非空闲或存在未读，未移出分组。" : "没有仍可清除的已读会话。", false);
        return false;
      }
      const outcome = this.sb.applyPriorityClearResult(result, submittedIds.length);
      if (outcome.applied) {
        this.loadVersion += 1;
        refreshMode = this.inFlightLoad || outcome.needsBackgroundRefresh ? "background" : "none";
        this.inFlightLoad?.controller.abort();
        this.inFlightLoad = null;
      }
      return outcome.applied;
    } catch (error) {
      if (scope === this.currentScope()) this.options.onNotice?.(toRuntimeApiError(error, "清除已读失败。").message, true);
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

  toggleThreadUnread = async (threadId: string, markUnread: boolean): Promise<boolean> => {
    const scope = this.currentScope();
    if (!this.isThreadMutable(threadId) || this.sb.unreadPendingIds.includes(threadId)) return false;
    this.sb.setThreadUnreadPending(threadId, true);
    const selectedAtStart = this.session.selectedThreadId === threadId;
    try {
      if (markUnread) {
        if (selectedAtStart) this.sb.holdManualUnread(threadId, scope);
        await this.options.transport.action("markUnread", { threadId });
        if (scope === this.currentScope() && this.session.selectedThreadId === threadId) this.sb.holdManualUnread(threadId, scope);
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
          this.sb.clearManualUnreadHold(threadId, scope);
          this.sb.markDeferredPriorityReadRefresh(threadId, token);
        }
      }
      if (scope === this.currentScope()) this.loadVersion += 1;
      return true;
    } catch (error) {
      if (markUnread && selectedAtStart && scope === this.currentScope()) this.sb.clearManualUnreadHold(threadId, scope);
      this.options.onNotice?.(toRuntimeApiError(error, markUnread ? "标记为未读失败，请重试。" : "标记为已读失败，请重试。").message, true);
      return false;
    } finally {
      this.sb.setThreadUnreadPending(threadId, false);
    }
  };

  private async runConfirmedThreadAction(
    threadId: string,
    actionName: "rename" | "nameConversation",
    payload: Record<string, unknown>,
    unconfirmedMsg: string,
  ): Promise<boolean> {
    if (!this.isThreadMutable(threadId)) return false;
    const result = await this.options.transport.action<{ readonly ok?: boolean }>(actionName, payload);
    if (result?.ok !== true) throw new Error(unconfirmedMsg);
    return true;
  }
  renameThread = async (threadId: string, rawTitle: string): Promise<boolean> => {
    const title = rawTitle.trim();
    if (!title || title.length > 200) {
      this.options.onNotice?.("会话名称需为 1–200 个字符。", true);
      return false;
    }
    if (!(await this.runConfirmedThreadAction(threadId, "rename", { threadId, title }, "会话名称尚未确认保存，请刷新后核对。"))) return false;
    void this.loadSidebar({ cursor: null, fresh: true }).catch(() => {});
    if (this.session.selectedThreadId === threadId) void Promise.resolve(this.options.onReloadSelectedThread?.("rename")).catch(() => {});
    return true;
  };
  triggerConversationNaming = async (threadId: string, mode: "regenerate" | "resume"): Promise<boolean> => {
    if (!(await this.runConfirmedThreadAction(threadId, "nameConversation", { threadId, mode }, "命名请求尚未确认，请稍后核对。"))) return false;
    this.options.onNotice?.(mode === "resume" ? "已恢复自动命名，正在生成标题。" : "正在重新生成标题。", false);
    return true;
  };

  private handleDeletionDecision(
    threadId: string,
    deviceId: string,
    outcome: DeletionOutcomeInput,
    opts: { readonly background?: boolean; readonly allowPoll: boolean },
  ): DeletionResolutionDecision {
    const decision = this.sb.resolveDeletionOutcome(threadId, outcome, deviceId);
    if (decision.nextState === "deleted") {
      this.threadLive.removeThread(threadId);
      this.receipt.removeOwner(sideReceiptOwnerKey(threadId));
      this.receipt.removeConfirmedMessages(MAIN_RECEIPT_OWNER_KEY, [threadId]);
      this.sb.clearManualUnreadHold(threadId);
      if (this.latestSnapshot) {
        this.latestSnapshot = mapSidebarThreads(this.latestSnapshot, list => (list ?? []).filter(i => i.id !== threadId));
        this.session.syncFromCoreState({ sidebar: toSessionSidebarState(this.latestSnapshot) });
        this.syncUnreadBadge(this.latestSnapshot);
      }
      this.options.onThreadDeleted?.(threadId);
      void this.loadSidebar({ cursor: null, fresh: true }).catch(() => {});
    } else if (decision.nextState === "pending" && opts.allowPoll) {
      // 40s 超时转 pending：仅按退避序列轮询 GET /api/receipts/<id>，绝不重发 deleteThread。
      this.sb.schedulePendingDeletionPoll(
        threadId,
        (liveRec, nextAttempt) => void this.checkThreadDeletion(liveRec, { background: true, followPending: true, attempt: nextAttempt }),
        deviceId,
      );
    }
    if (!opts.background || decision.nextState !== "pending") this.options.onNotice?.(decision.noticeMessage, decision.isErrorNotice);
    return decision;
  }

  checkThreadDeletion = async (
    record: ThreadDeletionRecord,
    opts: { readonly background?: boolean; readonly followPending?: boolean; readonly attempt?: number } = {},
  ): Promise<DeletionResolutionDecision | null> => {
    const { deviceId, threadId, id } = record;
    const isStale = () => this.disposed || deviceId !== this.currentDeviceId();
    if (isStale() || this.isReadOnly() || this.sb.isThreadDeletionChecking(threadId, deviceId) || this.sb.isThreadDeleted(threadId, deviceId)) return null;
    this.sb.clearDeletionPoll(threadId, deviceId);
    this.sb.setDeletionChecking(threadId, true, deviceId);
    try {
      const receipt = await this.options.transport.readReceipt<Record<string, unknown>>(id, {
        resourcePriority: opts.background ? "background" : "foreground",
      });
      if (isStale()) return null;
      return this.handleDeletionDecision(threadId, deviceId, buildDeletionOutcome(asRecord(receipt.result), receipt.state), {
        background: opts.background,
        allowPoll: !opts.background || opts.followPending === true,
      });
    } catch (error) {
      if (isAbortError(error) || isStale()) return null;
      const apiErr = toRuntimeApiError(error, "删除回执核对失败。");
      const notFound = apiErr.status === 404;
      return this.handleDeletionDecision(
        threadId,
        deviceId,
        {
          operationState: notFound ? "unknown" : opts.followPending ? "pending" : "unknown",
          outcomeUnknown: true,
          message: notFound ? "未找到删除回执，请在本机核对；不会自动重试删除。" : apiErr.message,
          errorCode: apiErr.status,
        },
        { background: opts.background, allowPoll: opts.followPending === true && !notFound },
      );
    } finally {
      this.sb.setDeletionChecking(threadId, false, deviceId);
    }
  };

  deleteThread = async (
    item: { readonly id: string; readonly title?: string },
    opts: { readonly requireStorage?: boolean } = {},
  ): Promise<DeletionResolutionDecision | null> => {
    const deviceId = this.currentDeviceId();
    if (!item?.id || this.isReadOnly() || this.options.hasDeletionConflict?.(item.id) || this.sb.getThreadDeletion(item.id, deviceId)) return null;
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
      return this.handleDeletionDecision(item.id, deviceId, buildDeletionOutcome(asRecord(res), "completed", true), { allowPoll: false });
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
        { background: errState === "pending", allowPoll: true },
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
  stopUnreadBadgePolling = (clearCount = false): void => {
    if (this.badgePollTimer !== null) (this.options.clearIntervalFn ?? (id => clearInterval(id as ReturnType<typeof setInterval>)))(this.badgePollTimer);
    this.badgePollTimer = null;
    this.badgeController?.abort();
    this.badgeController = null;
    if (clearCount) this.pushUnreadBadge(0);
  };
  startUnreadBadgePolling = (): void => {
    this.stopUnreadBadgePolling(false);
    if (this.disposed || !this.isHidden()) return;
    const tick = () => {
      if (this.disposed || !this.isHidden()) return;
      this.badgeController?.abort();
      this.badgeController = new AbortController();
      void this.loadSidebar({ cursor: null, lightweight: true, resourcePriority: "background", signal: this.badgeController.signal }).catch(() => {});
    };
    tick();
    this.badgePollTimer = (this.options.setIntervalFn ?? ((cb: () => void, ms: number) => setInterval(cb, ms)))(tick, UNREAD_BADGE_POLL_INTERVAL_MS);
  };
  getLatestSnapshot = (): RawSidebarResponse | null => this.latestSnapshot;
  handleAuthChanged = (nextScope = ""): void => {
    this.clearActiveWork(true);
    this.latestSnapshot = null;
    this.sharedRevision = null;
    this.sharedEpoch = "";
    this.sharedBaseline = {};
    this.sb.setScope(nextScope);
  };
  dispose = (): void => {
    this.disposed = true;
    this.clearActiveWork(false);
    this.sb.dispose();
  };
}

export type SidebarController = Pick<SidebarRuntimeController, keyof SidebarRuntimeController>;

/** 创建侧栏运行时控制器。 */
export function createSidebarController(options: SidebarControllerOptions): SidebarController {
  return new SidebarRuntimeController(options);
}
