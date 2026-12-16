// 多会话实时状态切片 Store（单向投影桥接 live-store.js + live-ingest.js + session-model.js）：
// 1. 按 threadId 独立维护轻量切片与 4 项单调修订号（turnsRev / metaRev / queueRev / statusRev）；
// 2. 任意后台会话或同会话子维度写入时严格保持未变切片与未变字段对象引用稳定，确保零误触发前台组件重渲染；
// 3. 完整保留 LIVE_TAIL / DETACHED 双模式窗口态、排队快照单调版本门控与受保护活跃会话 LRU 淘汰规则。

import { create, type StoreApi, type UseBoundStore } from "zustand";
import { isActiveStatusType, statusTypeOf } from "../../../../assets/harness/session-status.js";
import { isLiveStoreActive } from "../protocol/conversation/live-store";
import { evaluateQueueSnapshot, subscribeSessionStore } from "../protocol/conversation/session-model";
import { WINDOW_MODES } from "../protocol/conversation/windowed-transcript";

export const DEFAULT_MAX_CACHED_THREADS = 4;

export type ThreadWindowMode = "live_tail" | "detached";
export type ThreadSyncState = "live" | "stale";

export interface ThreadStatusObject {
  readonly type?: string;
  readonly activeFlags?: readonly string[];
  readonly status?: string | { readonly type?: string; readonly activeFlags?: readonly string[] };
}

export type ThreadStatusValue = string | ThreadStatusObject | null;

export interface ThreadTurnItem {
  readonly id: string;
  readonly type: string;
  readonly status?: ThreadStatusValue;
  readonly text?: string;
  readonly content?: readonly unknown[];
  readonly clientId?: string | null;
  readonly clientUserMessageId?: string | null;
  readonly serverClientUserMessageId?: string | null;
  readonly clientMessageId?: string | null;
  readonly serverUserMessageId?: string | null;
  readonly nativeId?: string | null;
  readonly remotePendingInput?: boolean;
  readonly remoteConfirmedInput?: boolean;
  readonly remoteCompactionInput?: boolean;
  readonly remoteDirectSend?: boolean;
  readonly remoteItemCompleted?: boolean;
  readonly pendingSteering?: boolean;
  readonly completedAtMs?: number;
  readonly startedAtMs?: number;
  readonly fileAttachments?: readonly unknown[];
  readonly remoteImages?: readonly unknown[];
  readonly remoteVideos?: readonly unknown[];
  readonly quotedReferences?: readonly unknown[];
  readonly quotePromptText?: string;
  readonly [key: string]: unknown;
}

export interface ThreadTurnRecord {
  readonly id: string;
  readonly turnId?: string;
  readonly status?: ThreadStatusValue;
  readonly items: readonly ThreadTurnItem[];
  readonly error?: unknown;
  readonly plan?: readonly unknown[];
  readonly diff?: unknown;
  readonly turnStartedAtMs?: number;
  readonly turnCompletedAtMs?: number;
  readonly pendingUserMessageAdmission?: boolean;
  readonly itemsComplete?: boolean;
  readonly [key: string]: unknown;
}

export interface ThreadCompactionState {
  readonly active: boolean;
  readonly completed?: boolean;
  readonly turnId?: string | null;
  readonly itemId?: string | null;
  readonly updatedAt?: number;
  readonly [key: string]: unknown;
}

export interface ThreadQueueVersion {
  readonly queueEpoch: string;
  readonly queueRevision: number;
}

export interface ThreadQueueMessage {
  readonly id?: string;
  readonly clientUserMessageId?: string | null;
  readonly serverQueuedMessageId?: string | null;
  readonly paused?: boolean;
  readonly manualPaused?: boolean;
  readonly remoteDeliveryState?: string | null;
  readonly submission?: { readonly status?: string | null } | null;
  readonly submissionOptions?: { readonly clientUserMessageId?: string | null } | null;
  readonly [key: string]: unknown;
}

export interface ThreadQueueEdit {
  readonly editId?: string;
  readonly state?: string | null;
  readonly editState?: string | null;
  readonly message?: ThreadQueueMessage | null;
  readonly [key: string]: unknown;
}

export interface ThreadQueueState {
  readonly messages: readonly ThreadQueueMessage[];
  readonly edits: readonly ThreadQueueEdit[];
  readonly version: ThreadQueueVersion | null;
  readonly retiredEpochs: readonly string[];
  readonly needsReload: boolean;
}

export interface ThreadRecordLike {
  readonly id: string;
  readonly nativeId?: string | null;
  readonly title?: string;
  readonly viewKind?: string;
  readonly serviceSide?: boolean;
  readonly ephemeral?: boolean | null;
  readonly status?: ThreadStatusValue;
  readonly sideThreadClosed?: boolean;
  readonly sideIdleReleased?: boolean;
  readonly sideThreadExpired?: boolean;
  readonly externalWriter?: boolean | null;
  readonly externalHolders?: readonly unknown[];
  readonly hasUnreadTurn?: boolean | null;
  readonly readState?: { readonly firstUnread?: unknown } | null;
  readonly priority?: unknown;
  readonly lastTurnOutcome?: unknown;
  readonly model?: string;
  readonly reasoningEffort?: string;
  readonly fastMode?: boolean;
  readonly permissionMode?: string;
  readonly permissionRevision?: number | null;
  readonly scheduledMessageSummary?: unknown;
  readonly scheduledMessageRevision?: number | null;
  readonly goal?: unknown;
  readonly tokenUsage?: unknown;
  readonly capabilities?: Readonly<Record<string, boolean | undefined>>;
  readonly nativeCapabilities?: Readonly<Record<string, boolean | undefined>>;
  readonly passiveActiveTurnId?: string | null;
  readonly passiveStartedAtMs?: number | null;
  readonly sessionMetrics?: unknown;
  readonly [key: string]: unknown;
}

export interface ThreadLiveRevisions {
  readonly turnsRev: number;
  readonly metaRev: number;
  readonly queueRev: number;
  readonly statusRev: number;
}

export interface ThreadLiveSlice {
  readonly threadId: string;
  readonly thread: ThreadRecordLike | null;
  readonly turns: readonly ThreadTurnRecord[];
  readonly queue: ThreadQueueState;
  readonly status: ThreadStatusValue;
  readonly externalWriter: boolean;
  readonly compaction: ThreadCompactionState | null;
  readonly updatedAt: number;
  readonly syncState: ThreadSyncState;
  readonly windowMode: ThreadWindowMode;
  readonly anchorTurnId: string | null;
  readonly anchorTurnSeq: number | null;
  readonly olderCursor: string | null;
  readonly hasOlder: boolean;
  readonly hasNewer: boolean;
  readonly totalTurns: number | null;
  readonly turnsRev: number;
  readonly metaRev: number;
  readonly queueRev: number;
  readonly statusRev: number;
  readonly revisions: ThreadLiveRevisions;
}

export interface IngestTurnsPatchInput {
  /** replace 表示整窗替换；upsert（默认）表示按 turn.id 增量合入并保留未变 turn 引用 */
  readonly mode?: "replace" | "upsert";
  readonly turns?: readonly ThreadTurnRecord[];
  readonly removeTurnIds?: readonly string[];
  /** 权威轮次排序（如 Claude / AGY claudeOrder） */
  readonly order?: readonly string[];
  /** 标记来自实时尾部流事件：当切片处于 detached 模式时不破坏历史阅读窗口，仅标记 hasNewer=true */
  readonly fromLiveTail?: boolean;
  /** 过滤前端 sent-display 虚拟承接轮（默认 false，宿主 live-store 投影时可置 true） */
  readonly stripVirtualTurns?: boolean;
  readonly compaction?: ThreadCompactionState | null;
  readonly olderCursor?: string | null;
  readonly hasOlder?: boolean;
  readonly hasNewer?: boolean;
  readonly totalTurns?: number | null;
  readonly syncState?: ThreadSyncState;
  readonly updatedAt?: number;
}

export interface IngestThreadMetaInput extends Partial<ThreadRecordLike> {
  readonly compaction?: ThreadCompactionState | null;
  readonly syncState?: ThreadSyncState;
  readonly updatedAt?: number;
}

export interface IngestQueueSnapshotInput {
  readonly queuedMessages?: readonly ThreadQueueMessage[];
  readonly messages?: readonly ThreadQueueMessage[];
  readonly queuedEdits?: readonly ThreadQueueEdit[];
  readonly edits?: readonly ThreadQueueEdit[];
  readonly queueEpoch?: string | null;
  readonly queueRevision?: number | null;
  readonly retiredQueueEpochs?: readonly string[];
  readonly authoritative?: boolean;
  readonly updatedAt?: number;
}

export interface IngestQueueSnapshotResult {
  readonly decision: "apply" | "ignore" | "needsReload";
  readonly applied: boolean;
  readonly retiredEpoch: string | null;
}

export interface IngestStatusInput {
  readonly status?: ThreadStatusValue;
  readonly externalWriter?: boolean;
  readonly compaction?: ThreadCompactionState | null;
  readonly syncState?: ThreadSyncState;
  readonly updatedAt?: number;
}

export interface SetWindowModeInput {
  readonly windowMode: ThreadWindowMode;
  readonly anchorTurnId?: string | null;
  readonly anchorTurnSeq?: number | null;
  readonly olderCursor?: string | null;
  readonly hasOlder?: boolean;
  readonly hasNewer?: boolean;
  readonly totalTurns?: number | null;
  readonly updatedAt?: number;
}

export interface ThreadLiveStoreOptions {
  readonly now?: () => number;
}

export interface ThreadLiveStoreState {
  readonly byThreadId: Readonly<Record<string, ThreadLiveSlice>>;
  readonly ingestTurnsPatch: (threadId: string, patch: IngestTurnsPatchInput) => boolean;
  readonly ingestThreadMeta: (threadId: string, patch: IngestThreadMetaInput) => boolean;
  readonly ingestQueueSnapshot: (threadId: string, snapshot: IngestQueueSnapshotInput) => IngestQueueSnapshotResult;
  readonly ingestStatus: (threadId: string, input: ThreadStatusValue | IngestStatusInput) => boolean;
  readonly setWindowMode: (threadId: string, input: SetWindowModeInput) => boolean;
  readonly touchThread: (threadId: string) => void;
  readonly markThreadStale: (threadId?: string | null) => number;
  readonly evictStaleThreads: (maxCached?: number, protectedThreadIds?: Iterable<string> | null) => readonly string[];
  readonly removeThread: (threadId: string) => boolean;
  readonly reset: () => void;
}

export type ThreadLiveStoreHook = UseBoundStore<StoreApi<ThreadLiveStoreState>>;

const EMPTY_TURNS: readonly ThreadTurnRecord[] = Object.freeze([]);
const EMPTY_QUEUE_MESSAGES: readonly ThreadQueueMessage[] = Object.freeze([]);
const EMPTY_QUEUE_EDITS: readonly ThreadQueueEdit[] = Object.freeze([]);
const EMPTY_RETIRED_EPOCHS: readonly string[] = Object.freeze([]);

export const EMPTY_THREAD_QUEUE: ThreadQueueState = Object.freeze({
  messages: EMPTY_QUEUE_MESSAGES,
  edits: EMPTY_QUEUE_EDITS,
  version: null,
  retiredEpochs: EMPTY_RETIRED_EPOCHS,
  needsReload: false,
});

/** 归一化会话/轮次状态字符串：直接委托留存原件 `assets/harness/session-status.js::statusTypeOf`。 */
export function normalizeThreadStatusType(status: ThreadStatusValue | undefined): string {
  if (!status) return "";
  if (typeof status === "object" && status.status !== undefined) {
    const nested = statusTypeOf(status.status as any);
    if (nested) return nested;
  }
  return statusTypeOf(status as any);
}

/** 判定会话切片是否处于活跃执行态：直接委托 `protocol/conversation/live-store.ts::isLiveStoreActive` 与 `session-status.js::isActiveStatusType`。 */
export function isThreadSliceActive(slice: ThreadLiveSlice | null | undefined): boolean {
  if (!slice) return false;
  if (isActiveStatusType(normalizeThreadStatusType(slice.status))) return true;
  return Boolean(
    isLiveStoreActive({
      thread: slice.thread,
      turns: new Map(slice.turns.map(turn => [turn.id, turn])),
    }),
  );
}

function isVirtualConfirmedTurn(turn: ThreadTurnRecord | null | undefined): boolean {
  return !turn || typeof turn.id !== "string" || turn.id.startsWith("remote-confirmed-turn:");
}

function normalizeOptionalId(value: string | null | undefined): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function statusValuesEqual(left: ThreadStatusValue, right: ThreadStatusValue): boolean {
  if (Object.is(left, right)) return true;
  if (!left || !right || typeof left !== "object" || typeof right !== "object") return false;
  if (normalizeThreadStatusType(left) !== normalizeThreadStatusType(right)) return false;
  const leftFlags = Array.isArray(left.activeFlags) ? left.activeFlags : [];
  const rightFlags = Array.isArray(right.activeFlags) ? right.activeFlags : [];
  if (leftFlags.length !== rightFlags.length) return false;
  for (let i = 0; i < leftFlags.length; i += 1) {
    if (leftFlags[i] !== rightFlags[i]) return false;
  }
  return true;
}

function compactionEqual(left: ThreadCompactionState | null, right: ThreadCompactionState | null): boolean {
  if (Object.is(left, right)) return true;
  if (!left || !right) return false;
  return (
    left.active === right.active &&
    left.completed === right.completed &&
    (left.turnId ?? null) === (right.turnId ?? null) &&
    (left.itemId ?? null) === (right.itemId ?? null)
  );
}

function isIngestStatusObject(input: ThreadStatusValue | IngestStatusInput): input is IngestStatusInput {
  if (!input || typeof input !== "object") return false;
  return (
    Object.hasOwn(input, "status") ||
    Object.hasOwn(input, "externalWriter") ||
    Object.hasOwn(input, "compaction") ||
    Object.hasOwn(input, "syncState") ||
    Object.hasOwn(input, "updatedAt")
  );
}

function createInitialThreadSlice(threadId: string, nowMs: number): ThreadLiveSlice {
  const revisions: ThreadLiveRevisions = Object.freeze({
    turnsRev: 0,
    metaRev: 0,
    queueRev: 0,
    statusRev: 0,
  });
  return {
    threadId,
    thread: null,
    turns: EMPTY_TURNS,
    queue: EMPTY_THREAD_QUEUE,
    status: null,
    externalWriter: false,
    compaction: null,
    updatedAt: nowMs,
    syncState: "live",
    windowMode: "live_tail",
    anchorTurnId: null,
    anchorTurnSeq: null,
    olderCursor: null,
    hasOlder: false,
    hasNewer: false,
    totalTurns: null,
    turnsRev: 0,
    metaRev: 0,
    queueRev: 0,
    statusRev: 0,
    revisions,
  };
}

function buildRevisions(turnsRev: number, metaRev: number, queueRev: number, statusRev: number): ThreadLiveRevisions {
  return Object.freeze({ turnsRev, metaRev, queueRev, statusRev });
}

function applyTurnsPatchToList(
  currentTurns: readonly ThreadTurnRecord[],
  patch: IngestTurnsPatchInput,
): { readonly nextTurns: readonly ThreadTurnRecord[]; readonly changed: boolean } {
  const mode = patch.mode ?? "upsert";
  const stripVirtual = patch.stripVirtualTurns === true;

  const filterIncoming = (list: readonly ThreadTurnRecord[]): ThreadTurnRecord[] => {
    const out: ThreadTurnRecord[] = [];
    for (const turn of list) {
      if (!turn || typeof turn.id !== "string" || !turn.id) continue;
      if (stripVirtual && isVirtualConfirmedTurn(turn)) continue;
      out.push(turn);
    }
    return out;
  };

  if (mode === "replace") {
    const incoming = Array.isArray(patch.turns) ? filterIncoming(patch.turns) : [];
    const ordered = reorderTurnsIfNeeded(incoming, patch.order);
    if (ordered.length === currentTurns.length && ordered.every((turn, index) => Object.is(turn, currentTurns[index]))) {
      return { nextTurns: currentTurns, changed: false };
    }
    return { nextTurns: ordered, changed: true };
  }

  // mode === "upsert"：原位更新并保持未修改轮次对象引用完全稳定
  const removeSet = new Set<string>();
  if (Array.isArray(patch.removeTurnIds)) {
    for (const id of patch.removeTurnIds) {
      if (typeof id === "string" && id) removeSet.add(id);
    }
  }

  let changed = false;
  const byId = new Map<string, ThreadTurnRecord>();
  const orderedIds: string[] = [];

  for (const turn of currentTurns) {
    if (removeSet.has(turn.id)) {
      changed = true;
      continue;
    }
    byId.set(turn.id, turn);
    orderedIds.push(turn.id);
  }

  if (Array.isArray(patch.turns)) {
    for (const turn of filterIncoming(patch.turns)) {
      if (removeSet.has(turn.id)) continue;
      const existing = byId.get(turn.id);
      if (existing) {
        if (!Object.is(existing, turn)) {
          byId.set(turn.id, turn);
          changed = true;
        }
      } else {
        byId.set(turn.id, turn);
        orderedIds.push(turn.id);
        changed = true;
      }
    }
  }

  let assembled = orderedIds.map(id => byId.get(id)).filter((turn): turn is ThreadTurnRecord => turn !== undefined);
  if (Array.isArray(patch.order) && patch.order.length > 0) {
    const reordered = reorderTurnsIfNeeded(assembled, patch.order);
    if (reordered.length !== assembled.length || reordered.some((turn, idx) => !Object.is(turn, assembled[idx]))) {
      assembled = reordered;
      changed = true;
    }
  }

  if (!changed) {
    return { nextTurns: currentTurns, changed: false };
  }
  return { nextTurns: assembled, changed: true };
}

function reorderTurnsIfNeeded(turns: ThreadTurnRecord[], order: readonly string[] | undefined): ThreadTurnRecord[] {
  if (!Array.isArray(order) || order.length === 0 || turns.length <= 1) {
    return turns;
  }
  const byId = new Map<string, ThreadTurnRecord>();
  for (const turn of turns) {
    byId.set(turn.id, turn);
  }
  const placed = new Set<string>();
  const ordered: ThreadTurnRecord[] = [];
  for (const id of order) {
    const matched = byId.get(id);
    if (matched && !placed.has(id)) {
      placed.add(id);
      ordered.push(matched);
    }
  }
  for (const turn of turns) {
    if (!placed.has(turn.id)) {
      ordered.push(turn);
    }
  }
  return ordered;
}

/**
 * 创建多会话实时状态 Store（支持注入时钟以供确定性单测）。
 */
export function createThreadLiveStore(options: ThreadLiveStoreOptions = {}): ThreadLiveStoreHook {
  const now = options.now ?? (() => Date.now());
  // 独立 LRU 访问表置于 Zustand state 外，使 touchThread / 读取访问序更新绝不触发任何组件重渲染。
  const lruOrder = new Map<string, number>();
  let accessSeq = 0;

  const markLru = (threadId: string): void => {
    lruOrder.delete(threadId);
    accessSeq += 1;
    lruOrder.set(threadId, accessSeq);
  };

  return create<ThreadLiveStoreState>()((set, get) => ({
    byThreadId: {},

    ingestTurnsPatch: (rawThreadId, patch) => {
      const threadId = normalizeOptionalId(rawThreadId);
      if (!threadId || !patch || typeof patch !== "object") return false;

      const currentMap = get().byThreadId;
      const existing = currentMap[threadId];
      const base = existing ?? createInitialThreadSlice(threadId, patch.updatedAt ?? now());

      // 分离历史窗口保护：处于 detached 模式时，来自实时尾部的流事件不得覆盖或污染当前阅读窗口，
      // 仅将 hasNewer 标为 true 提示用户有新消息到达。
      if (base.windowMode === "detached" && patch.fromLiveTail === true) {
        const nextCompaction = patch.compaction !== undefined ? patch.compaction : base.compaction;
        const compactionChanged = !compactionEqual(base.compaction, nextCompaction);
        const totalTurnsChanged = patch.totalTurns !== undefined && patch.totalTurns !== base.totalTurns;
        const syncStateChanged = patch.syncState !== undefined && patch.syncState !== base.syncState;
        const hasNewerChanged = base.hasNewer !== true;

        if (existing && !hasNewerChanged && !compactionChanged && !totalTurnsChanged && !syncStateChanged) {
          markLru(threadId);
          return false;
        }

        const nextTurnsRev = base.turnsRev + 1;
        const nextSlice: ThreadLiveSlice = {
          ...base,
          hasNewer: true,
          compaction: nextCompaction,
          totalTurns: patch.totalTurns !== undefined ? patch.totalTurns : base.totalTurns,
          syncState: patch.syncState ?? base.syncState,
          updatedAt: typeof patch.updatedAt === "number" && Number.isFinite(patch.updatedAt) ? patch.updatedAt : now(),
          turnsRev: nextTurnsRev,
          revisions: buildRevisions(nextTurnsRev, base.metaRev, base.queueRev, base.statusRev),
        };
        markLru(threadId);
        set({ byThreadId: { ...currentMap, [threadId]: nextSlice } });
        return true;
      }

      const { nextTurns, changed: turnsChanged } = applyTurnsPatchToList(base.turns, patch);
      const nextOlderCursor = patch.olderCursor !== undefined ? normalizeOptionalId(patch.olderCursor) : base.olderCursor;
      const nextHasOlder =
        typeof patch.hasOlder === "boolean"
          ? patch.hasOlder
          : patch.olderCursor !== undefined && base.windowMode === "live_tail"
            ? nextOlderCursor !== null
            : base.hasOlder;
      const nextHasNewer = typeof patch.hasNewer === "boolean" ? (base.windowMode === "detached" ? patch.hasNewer : false) : base.hasNewer;
      const nextTotalTurns = patch.totalTurns !== undefined ? patch.totalTurns : base.totalTurns;
      const nextCompaction = patch.compaction !== undefined ? patch.compaction : base.compaction;
      const nextSyncState = patch.syncState ?? base.syncState;

      const metaFieldChanged =
        nextOlderCursor !== base.olderCursor ||
        nextHasOlder !== base.hasOlder ||
        nextHasNewer !== base.hasNewer ||
        nextTotalTurns !== base.totalTurns ||
        nextSyncState !== base.syncState ||
        !compactionEqual(base.compaction, nextCompaction);

      if (existing && !turnsChanged && !metaFieldChanged) {
        markLru(threadId);
        return false;
      }

      const nextTurnsRev = base.turnsRev + 1;
      const nextSlice: ThreadLiveSlice = {
        ...base,
        turns: nextTurns,
        compaction: nextCompaction,
        olderCursor: nextOlderCursor,
        hasOlder: nextHasOlder,
        hasNewer: nextHasNewer,
        totalTurns: nextTotalTurns,
        syncState: nextSyncState,
        updatedAt: typeof patch.updatedAt === "number" && Number.isFinite(patch.updatedAt) ? patch.updatedAt : now(),
        // 严格只递增 turnsRev，保持 metaRev / queueRev / statusRev 与 thread / queue / status 引用不动
        turnsRev: nextTurnsRev,
        revisions: buildRevisions(nextTurnsRev, base.metaRev, base.queueRev, base.statusRev),
      };
      markLru(threadId);
      set({ byThreadId: { ...currentMap, [threadId]: nextSlice } });
      return true;
    },

    ingestThreadMeta: (rawThreadId, patch) => {
      const threadId = normalizeOptionalId(rawThreadId);
      if (!threadId || !patch || typeof patch !== "object") return false;

      const currentMap = get().byThreadId;
      const existing = currentMap[threadId];
      const base = existing ?? createInitialThreadSlice(threadId, patch.updatedAt ?? now());

      const { compaction: incomingCompaction, syncState: incomingSyncState, updatedAt: incomingUpdatedAt, ...rawThreadPatch } = patch;
      const prevThread = base.thread;
      const candidateThread: Record<string, unknown> = {
        ...(prevThread ?? { id: threadId }),
      };

      let threadChanged = prevThread === null;
      for (const [key, value] of Object.entries(rawThreadPatch)) {
        if (value === undefined) continue;
        // 单调保护（对齐 session-model.js & live-store.js）：禁止旧 revision 回退权限模式或定时消息摘要
        if (key === "permissionMode" || key === "permissionRevision") continue;
        if (key === "scheduledMessageSummary" || key === "scheduledMessageRevision") continue;
        if (!Object.is(candidateThread[key], value)) {
          candidateThread[key] = value;
          threadChanged = true;
        }
      }

      if (typeof rawThreadPatch.permissionMode === "string" || rawThreadPatch.permissionRevision !== undefined) {
        const curPermRev =
          typeof prevThread?.permissionRevision === "number" && Number.isSafeInteger(prevThread.permissionRevision) ? prevThread.permissionRevision : -1;
        const nextPermRev =
          typeof rawThreadPatch.permissionRevision === "number" && Number.isSafeInteger(rawThreadPatch.permissionRevision)
            ? rawThreadPatch.permissionRevision
            : null;
        if (nextPermRev === null || nextPermRev >= curPermRev) {
          if (typeof rawThreadPatch.permissionMode === "string" && candidateThread.permissionMode !== rawThreadPatch.permissionMode) {
            candidateThread.permissionMode = rawThreadPatch.permissionMode;
            threadChanged = true;
          }
          if (nextPermRev !== null && candidateThread.permissionRevision !== nextPermRev) {
            candidateThread.permissionRevision = nextPermRev;
            threadChanged = true;
          }
        }
      }

      if (rawThreadPatch.scheduledMessageSummary !== undefined || rawThreadPatch.scheduledMessageRevision !== undefined) {
        const curSchedRev =
          typeof prevThread?.scheduledMessageRevision === "number" && Number.isSafeInteger(prevThread.scheduledMessageRevision)
            ? prevThread.scheduledMessageRevision
            : -1;
        const nextSchedRev =
          typeof rawThreadPatch.scheduledMessageRevision === "number" && Number.isSafeInteger(rawThreadPatch.scheduledMessageRevision)
            ? rawThreadPatch.scheduledMessageRevision
            : null;
        if (nextSchedRev === null || nextSchedRev >= curSchedRev) {
          if (
            rawThreadPatch.scheduledMessageSummary !== undefined &&
            !Object.is(candidateThread.scheduledMessageSummary, rawThreadPatch.scheduledMessageSummary)
          ) {
            candidateThread.scheduledMessageSummary = rawThreadPatch.scheduledMessageSummary;
            threadChanged = true;
          }
          if (nextSchedRev !== null && candidateThread.scheduledMessageRevision !== nextSchedRev) {
            candidateThread.scheduledMessageRevision = nextSchedRev;
            threadChanged = true;
          }
        }
      }

      candidateThread.id = threadId;
      const nextThread: ThreadRecordLike = threadChanged ? (candidateThread as unknown as ThreadRecordLike) : (prevThread as ThreadRecordLike);
      const nextExternalWriter = typeof rawThreadPatch.externalWriter === "boolean" ? rawThreadPatch.externalWriter : base.externalWriter;
      const nextCompaction = incomingCompaction !== undefined ? incomingCompaction : base.compaction;
      const nextSyncState = incomingSyncState ?? base.syncState;

      const sliceFieldChanged =
        threadChanged || nextExternalWriter !== base.externalWriter || !compactionEqual(base.compaction, nextCompaction) || nextSyncState !== base.syncState;

      if (existing && !sliceFieldChanged) {
        markLru(threadId);
        return false;
      }

      const nextMetaRev = base.metaRev + 1;
      const nextSlice: ThreadLiveSlice = {
        ...base,
        thread: nextThread,
        externalWriter: nextExternalWriter,
        compaction: nextCompaction,
        syncState: nextSyncState,
        updatedAt: typeof incomingUpdatedAt === "number" && Number.isFinite(incomingUpdatedAt) ? incomingUpdatedAt : now(),
        // 严格只递增 metaRev，保持 turns / queue / status 引用与 turnsRev / queueRev / statusRev 不变
        metaRev: nextMetaRev,
        revisions: buildRevisions(base.turnsRev, nextMetaRev, base.queueRev, base.statusRev),
      };
      markLru(threadId);
      set({ byThreadId: { ...currentMap, [threadId]: nextSlice } });
      return true;
    },

    ingestQueueSnapshot: (rawThreadId, snapshot) => {
      const threadId = normalizeOptionalId(rawThreadId);
      if (!threadId || !snapshot || typeof snapshot !== "object") {
        return { decision: "ignore", applied: false, retiredEpoch: null };
      }

      const currentMap = get().byThreadId;
      const existing = currentMap[threadId];
      const base = existing ?? createInitialThreadSlice(threadId, snapshot.updatedAt ?? now());
      const currentQueue = base.queue;
      const authoritative = snapshot.authoritative === true;

      const retiredSet = new Set<string>(currentQueue.retiredEpochs);
      if (Array.isArray(snapshot.retiredQueueEpochs)) {
        for (const epoch of snapshot.retiredQueueEpochs) {
          if (typeof epoch === "string" && epoch) retiredSet.add(epoch);
        }
      }

      const currentVersion = currentQueue.version;
      // 单调版本门控：直接委托原样迁移真源 `protocol/conversation/session-model.ts::evaluateQueueSnapshot`。
      const evaluated = evaluateQueueSnapshot({
        currentVersion,
        retiredEpochs: retiredSet,
        snapshot,
        authoritative,
      });
      const decision: "apply" | "ignore" | "needsReload" = evaluated.decision;
      const retiredEpoch: string | null = typeof evaluated.retireEpoch === "string" && evaluated.retireEpoch ? evaluated.retireEpoch : null;
      if (retiredEpoch) retiredSet.add(retiredEpoch);
      const nextVersion: ThreadQueueVersion | null = evaluated.nextVersion
        ? Object.freeze({ queueEpoch: evaluated.nextVersion.queueEpoch, queueRevision: evaluated.nextVersion.queueRevision })
        : currentVersion;

      if (decision === "ignore") {
        markLru(threadId);
        return { decision: "ignore", applied: false, retiredEpoch: null };
      }

      if (decision === "needsReload") {
        // 拒收过期/跨 epoch 非权威快照：严禁覆盖既有队列，仅标记 needsReload 与 syncState="stale"
        if (existing && currentQueue.needsReload === true && base.syncState === "stale") {
          markLru(threadId);
          return { decision: "needsReload", applied: false, retiredEpoch: null };
        }
        const nextQueue: ThreadQueueState = {
          ...currentQueue,
          retiredEpochs: retiredSet.size === currentQueue.retiredEpochs.length ? currentQueue.retiredEpochs : [...retiredSet],
          needsReload: true,
        };
        const nextQueueRev = base.queueRev + 1;
        const nextSlice: ThreadLiveSlice = {
          ...base,
          queue: nextQueue,
          syncState: "stale",
          updatedAt: typeof snapshot.updatedAt === "number" && Number.isFinite(snapshot.updatedAt) ? snapshot.updatedAt : now(),
          queueRev: nextQueueRev,
          revisions: buildRevisions(base.turnsRev, base.metaRev, nextQueueRev, base.statusRev),
        };
        markLru(threadId);
        set({ byThreadId: { ...currentMap, [threadId]: nextSlice } });
        return { decision: "needsReload", applied: false, retiredEpoch: null };
      }

      const incomingMessages = snapshot.queuedMessages ?? snapshot.messages;
      const incomingEdits = snapshot.queuedEdits ?? snapshot.edits;
      const nextMessages = Array.isArray(incomingMessages) ? [...incomingMessages] : currentQueue.messages;
      const nextEdits = Array.isArray(incomingEdits) ? [...incomingEdits] : currentQueue.edits;
      const nextRetiredEpochs =
        retiredSet.size === currentQueue.retiredEpochs.length && currentQueue.retiredEpochs.every(ep => retiredSet.has(ep))
          ? currentQueue.retiredEpochs
          : [...retiredSet];

      const nextQueue: ThreadQueueState = {
        messages: nextMessages,
        edits: nextEdits,
        version: nextVersion,
        retiredEpochs: nextRetiredEpochs,
        needsReload: false,
      };
      const nextQueueRev = base.queueRev + 1;
      const nextSlice: ThreadLiveSlice = {
        ...base,
        queue: nextQueue,
        updatedAt: typeof snapshot.updatedAt === "number" && Number.isFinite(snapshot.updatedAt) ? snapshot.updatedAt : now(),
        // 严格只递增 queueRev，保持 turns / thread / status 引用与 turnsRev / metaRev / statusRev 不变
        queueRev: nextQueueRev,
        revisions: buildRevisions(base.turnsRev, base.metaRev, nextQueueRev, base.statusRev),
      };
      markLru(threadId);
      set({ byThreadId: { ...currentMap, [threadId]: nextSlice } });
      return { decision: "apply", applied: true, retiredEpoch };
    },

    ingestStatus: (rawThreadId, input) => {
      const threadId = normalizeOptionalId(rawThreadId);
      if (!threadId) return false;

      const currentMap = get().byThreadId;
      const existing = currentMap[threadId];
      const payload: IngestStatusInput = isIngestStatusObject(input) ? input : { status: input };
      const base = existing ?? createInitialThreadSlice(threadId, payload.updatedAt ?? now());

      const nextStatus = payload.status !== undefined ? payload.status : base.status;
      const nextExternalWriter = typeof payload.externalWriter === "boolean" ? payload.externalWriter : base.externalWriter;
      const nextCompaction = payload.compaction !== undefined ? payload.compaction : base.compaction;
      const nextSyncState = payload.syncState ?? base.syncState;

      const changed =
        !statusValuesEqual(base.status, nextStatus) ||
        nextExternalWriter !== base.externalWriter ||
        !compactionEqual(base.compaction, nextCompaction) ||
        nextSyncState !== base.syncState;

      if (existing && !changed) {
        markLru(threadId);
        return false;
      }

      const nextStatusRev = base.statusRev + 1;
      const nextSlice: ThreadLiveSlice = {
        ...base,
        status: nextStatus,
        externalWriter: nextExternalWriter,
        compaction: nextCompaction,
        syncState: nextSyncState,
        updatedAt: typeof payload.updatedAt === "number" && Number.isFinite(payload.updatedAt) ? payload.updatedAt : now(),
        // 严格只递增 statusRev，保持 turns / thread / queue 引用与 turnsRev / metaRev / queueRev 不变
        statusRev: nextStatusRev,
        revisions: buildRevisions(base.turnsRev, base.metaRev, base.queueRev, nextStatusRev),
      };
      markLru(threadId);
      set({ byThreadId: { ...currentMap, [threadId]: nextSlice } });
      return true;
    },

    setWindowMode: (rawThreadId, input) => {
      const threadId = normalizeOptionalId(rawThreadId);
      const rawMode = input?.windowMode as string | undefined;
      const normalizedMode: ThreadWindowMode | null =
        rawMode === "live_tail" || rawMode === WINDOW_MODES.LIVE_TAIL
          ? "live_tail"
          : rawMode === "detached" || rawMode === WINDOW_MODES.DETACHED
            ? "detached"
            : null;
      if (!threadId || !normalizedMode) return false;

      const currentMap = get().byThreadId;
      const existing = currentMap[threadId];
      const base = existing ?? createInitialThreadSlice(threadId, input.updatedAt ?? now());

      const isDetached = normalizedMode === "detached";
      const nextOlderCursor = input.olderCursor !== undefined ? normalizeOptionalId(input.olderCursor) : base.olderCursor;
      const nextAnchorTurnId = isDetached ? (input.anchorTurnId !== undefined ? normalizeOptionalId(input.anchorTurnId) : base.anchorTurnId) : null;
      const nextAnchorTurnSeq = isDetached
        ? input.anchorTurnSeq !== undefined
          ? typeof input.anchorTurnSeq === "number" && Number.isInteger(input.anchorTurnSeq) && input.anchorTurnSeq >= 0
            ? input.anchorTurnSeq
            : null
          : base.anchorTurnSeq
        : null;
      const nextHasOlder = typeof input.hasOlder === "boolean" ? input.hasOlder : isDetached ? base.hasOlder : nextOlderCursor !== null;
      const nextHasNewer = isDetached ? (typeof input.hasNewer === "boolean" ? input.hasNewer : base.hasNewer) : false;
      const nextTotalTurns = input.totalTurns !== undefined ? input.totalTurns : base.totalTurns;

      const changed =
        base.windowMode !== normalizedMode ||
        base.anchorTurnId !== nextAnchorTurnId ||
        base.anchorTurnSeq !== nextAnchorTurnSeq ||
        base.olderCursor !== nextOlderCursor ||
        base.hasOlder !== nextHasOlder ||
        base.hasNewer !== nextHasNewer ||
        base.totalTurns !== nextTotalTurns;

      if (existing && !changed) {
        markLru(threadId);
        return false;
      }

      const nextTurnsRev = base.turnsRev + 1;
      const nextSlice: ThreadLiveSlice = {
        ...base,
        windowMode: normalizedMode,
        anchorTurnId: nextAnchorTurnId,
        anchorTurnSeq: nextAnchorTurnSeq,
        olderCursor: nextOlderCursor,
        hasOlder: nextHasOlder,
        hasNewer: nextHasNewer,
        totalTurns: nextTotalTurns,
        updatedAt: typeof input.updatedAt === "number" && Number.isFinite(input.updatedAt) ? input.updatedAt : now(),
        // 窗口态归属轮次展示维度，仅递增 turnsRev，不牵动 meta / queue / status 引用
        turnsRev: nextTurnsRev,
        revisions: buildRevisions(nextTurnsRev, base.metaRev, base.queueRev, base.statusRev),
      };
      markLru(threadId);
      set({ byThreadId: { ...currentMap, [threadId]: nextSlice } });
      return true;
    },

    touchThread: rawThreadId => {
      const threadId = normalizeOptionalId(rawThreadId);
      if (!threadId || !get().byThreadId[threadId]) return;
      markLru(threadId);
    },

    markThreadStale: (rawThreadId = null) => {
      const currentMap = get().byThreadId;
      if (typeof rawThreadId === "string" && rawThreadId.trim()) {
        const threadId = rawThreadId.trim();
        const slice = currentMap[threadId];
        if (!slice || slice.syncState === "stale") return 0;
        const nextStatusRev = slice.statusRev + 1;
        set({
          byThreadId: {
            ...currentMap,
            [threadId]: {
              ...slice,
              syncState: "stale",
              statusRev: nextStatusRev,
              revisions: buildRevisions(slice.turnsRev, slice.metaRev, slice.queueRev, nextStatusRev),
            },
          },
        });
        return 1;
      }

      let count = 0;
      const nextMap: Record<string, ThreadLiveSlice> = { ...currentMap };
      for (const [threadId, slice] of Object.entries(currentMap)) {
        if (slice.syncState === "stale") continue;
        const nextStatusRev = slice.statusRev + 1;
        nextMap[threadId] = {
          ...slice,
          syncState: "stale",
          statusRev: nextStatusRev,
          revisions: buildRevisions(slice.turnsRev, slice.metaRev, slice.queueRev, nextStatusRev),
        };
        count += 1;
      }
      if (count > 0) {
        set({ byThreadId: nextMap });
      }
      return count;
    },

    evictStaleThreads: (maxCached = DEFAULT_MAX_CACHED_THREADS, protectedThreadIds = null) => {
      const limit = typeof maxCached === "number" && Number.isFinite(maxCached) ? Math.max(0, Math.floor(maxCached)) : DEFAULT_MAX_CACHED_THREADS;
      const protectedSet = new Set<string>();
      if (protectedThreadIds) {
        for (const id of protectedThreadIds) {
          if (typeof id === "string" && id.trim()) protectedSet.add(id.trim());
        }
      }

      const currentMap = get().byThreadId;
      const allIds = Object.keys(currentMap);
      if (allIds.length === 0) return [];

      // 对齐 live-store.js::pruneLiveThreadStores 规则：
      // 1. 活跃运行中会话永不淘汰，且不计入空闲总数；
      // 2. 受保护空闲会话（主/侧边正在查看或持有活跃租约）计入空闲总数以避免突破上限 N，但淘汰时跳过；
      // 3. 按 LRU（最早访问顺序）淘汰超出 totalIdle - limit 的可淘汰空闲会话。
      let totalIdle = 0;
      const evictableIdleIds: string[] = [];

      // 先按 lruOrder 的最旧插入序遍历，再补充未记录的孤立 key
      const orderedCandidates: string[] = [];
      const seen = new Set<string>();
      for (const id of lruOrder.keys()) {
        if (Object.hasOwn(currentMap, id)) {
          orderedCandidates.push(id);
          seen.add(id);
        }
      }
      for (const id of allIds) {
        if (!seen.has(id)) orderedCandidates.push(id);
      }

      for (const id of orderedCandidates) {
        const slice = currentMap[id];
        if (!slice) continue;
        if (isThreadSliceActive(slice)) continue;
        totalIdle += 1;
        if (protectedSet.has(id)) continue;
        evictableIdleIds.push(id);
      }

      const excess = totalIdle - limit;
      if (excess <= 0 || evictableIdleIds.length === 0) {
        return [];
      }

      const evicted = evictableIdleIds.slice(0, excess);
      const nextMap: Record<string, ThreadLiveSlice> = { ...currentMap };
      for (const id of evicted) {
        delete nextMap[id];
        lruOrder.delete(id);
      }
      set({ byThreadId: nextMap });
      return evicted;
    },

    removeThread: rawThreadId => {
      const threadId = normalizeOptionalId(rawThreadId);
      if (!threadId) return false;
      const currentMap = get().byThreadId;
      if (!Object.hasOwn(currentMap, threadId)) return false;
      const nextMap: Record<string, ThreadLiveSlice> = { ...currentMap };
      delete nextMap[threadId];
      lruOrder.delete(threadId);
      set({ byThreadId: nextMap });
      return true;
    },

    reset: () => {
      lruOrder.clear();
      accessSeq = 0;
      if (Object.keys(get().byThreadId).length === 0) return;
      set({ byThreadId: {} });
    },
  }));
}

/** 工作区全局单例多会话实时状态 Store */
export const useThreadLiveStore: ThreadLiveStoreHook = createThreadLiveStore();

/**
 * 订阅协议层 `protocol/conversation/session-model.ts::subscribeSessionStore` 会话推送并投影至 `useThreadLiveStore`。
 */
export function bindSessionModelToThreadLiveStore(store: ThreadLiveStoreHook = useThreadLiveStore): () => void {
  return subscribeSessionStore((event: any) => {
    const threadId = typeof event?.threadId === "string" ? event.threadId : "";
    if (!threadId) return;
    if (event.thread) {
      store.getState().ingestThreadMeta(threadId, event.thread);
    }
    if (event.turns instanceof Map) {
      store.getState().ingestTurnsPatch(threadId, { mode: "replace", turns: [...event.turns.values()] });
    }
  });
}

/* ---------- 细粒度选择器辅助（供组件按需订阅单维度切片） ---------- */

export function selectThreadSlice(threadId: string | null | undefined) {
  return (state: ThreadLiveStoreState): ThreadLiveSlice | null => (threadId ? (state.byThreadId[threadId] ?? null) : null);
}

export function selectThreadTurns(threadId: string | null | undefined) {
  return (state: ThreadLiveStoreState): readonly ThreadTurnRecord[] => (threadId ? (state.byThreadId[threadId]?.turns ?? EMPTY_TURNS) : EMPTY_TURNS);
}

export function selectThreadMeta(threadId: string | null | undefined) {
  return (state: ThreadLiveStoreState): ThreadRecordLike | null => (threadId ? (state.byThreadId[threadId]?.thread ?? null) : null);
}

export function selectThreadQueue(threadId: string | null | undefined) {
  return (state: ThreadLiveStoreState): ThreadQueueState => (threadId ? (state.byThreadId[threadId]?.queue ?? EMPTY_THREAD_QUEUE) : EMPTY_THREAD_QUEUE);
}

export function selectThreadStatus(threadId: string | null | undefined) {
  return (state: ThreadLiveStoreState): ThreadStatusValue => (threadId ? (state.byThreadId[threadId]?.status ?? null) : null);
}
