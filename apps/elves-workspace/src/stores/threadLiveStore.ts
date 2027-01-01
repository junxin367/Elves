// 多会话实时状态切片 Store
// 用户要求：对齐线上效果，协议规则以旧模块为准；本 Store 仅负责按 threadId 投影轻量切片与 4 项单调修订号（turnsRev / metaRev / queueRev / statusRev），
// 所有活跃判定、单调 revision 保护、排队快照版本门控、窗口态切换与空闲 LRU 淘汰规则均直接委托 `apps/elves-workspace/src/protocol/` 原样迁移模块：
// - `protocol/conversation/live-store.ts`（isLiveStoreActive / isVirtualSentTurn / selectPrunableLiveThreadKeys）
// - `protocol/conversation/session-model.ts`（evaluateQueueSnapshot / reconcileThreadReadSnapshot / subscribeSessionStore）
// - `protocol/conversation/windowed-transcript.ts`（WINDOW_MODES / createWindowedTranscriptController / reconcileLiveTailTurns）
// - `protocol/core/pane-registry.ts`（isProtectedLiveThread）

import { create, type StoreApi, type UseBoundStore } from "zustand";
import { preserveBackgroundTaskSnapshot } from "../../../../assets/harness/background-tasks.js";
import { isActiveStatusType, statusTypeOf } from "../../../../assets/harness/session-status.js";
import { completedItem, legacySentDisplayTurn } from "../protocol/conversation/history-state";
import { isLiveStoreActive, isVirtualSentTurn, selectPrunableLiveThreadKeys } from "../protocol/conversation/live-store";
import { evaluateQueueSnapshot, reconcileThreadReadSnapshot, subscribeSessionStore } from "../protocol/conversation/session-model";
import { mergeItemProjection } from "../protocol/conversation/transcript-events";
import { WINDOW_MODES, createWindowedTranscriptController, reconcileLiveTailTurns } from "../protocol/conversation/windowed-transcript";
import { isProtectedLiveThread } from "../protocol/core/pane-registry";
import { claudeThreadId } from "../protocol/session/capabilities";
import { createLiveItemTextBus, isPureStreamingTextSliceUpdate } from "./threadStructureModel";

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
  readonly remoteConfirmedBridgeItem?: boolean;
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
  readonly remoteConfirmedTurn?: boolean;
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
  readonly nativeSettings?: Readonly<Record<string, unknown>> | null;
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
  /** 服务端下发的权威全量轮次 ID 顺序（Claude / Antigravity），无全量顺序的后端为 null */
  readonly order: readonly string[] | null;
  /** 仅 Claude 会话维护会话级最新任务清单；Codex / Antigravity 按轮次保存在各自 turn.plan */
  readonly sessionPlan: readonly unknown[] | null;
  // 按 6072e9be6 恢复（LP-0069）：旧位置 scripts/harness-ui-state/09-claude-codex-history-models.case.mjs:4893
  readonly notifiedQueueEdits: readonly ThreadQueueEdit[];
  // 按 6072e9be6 恢复（LP-0354）：旧位置 assets/harness/features/conversation/session-reader.js:2097-2102
  readonly transcriptEvents: readonly Readonly<Record<string, unknown>>[];
  readonly savedView: Readonly<{ readonly followMessages?: boolean; readonly scrollTop?: number; readonly anchor?: unknown }> | null;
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
  // 按 6072e9be6 恢复（LP-0091）：记录最近一次历史加载错误与错误码（如 503 sessionStoreSyncing），供空态与顶部重试展示。
  readonly historyError: string;
  readonly historyErrorCode: string;
  // 按 6072e9be6 恢复（LP-0300）：旧位置 assets/harness/features/conversation/session-reader.js:2158-2163；
  // 切会话指纹失配或 stale 补拉期间置 true，锁定旧页分页请求以防跨页历史断层与游标冻结。
  readonly transcriptChecking: boolean;
  // 按 6072e9be6 恢复（LP-0307）：旧位置 assets/harness/features/conversation/live-store.js:235-293；
  // 单调 touchEpoch 谱系与 touchRevision 细粒度水位追踪，避免同谱系对象替换导致假阳性倒插陈旧轮次。
  readonly touchEpoch: number;
  readonly touchRevision: number;
  readonly touchedTurns: ReadonlySet<string>;
  readonly touchedTurnSeq: ReadonlyMap<string, number>;
  readonly touchedItems: ReadonlySet<string>;
  readonly touchedItemSeq: ReadonlyMap<string, number>;
  readonly touchedFields: ReadonlySet<string>;
  readonly touchedFieldSeq: ReadonlyMap<string, number>;
  readonly detachedTouchEpoch: number | null;
  readonly detachedTouchRevision: number;
  // 按 6072e9be6 恢复（LP-0199）：旧位置 assets/harness/features/conversation/session-reader.js:2367
  readonly tokenUsageVersion: number;
  readonly readMarkVersion: number;
  readonly revisions: ThreadLiveRevisions;
}

export interface AnchoredCompactionEntry {
  readonly turnId: string;
  readonly afterItemId?: string | null;
  readonly item: ThreadTurnItem & { readonly beforeItemId?: string | null };
}

export interface AnchoredCompactionsResult {
  readonly applied: boolean;
  readonly startedEntries: readonly { readonly turnId: string; readonly item: ThreadTurnItem }[];
}

export interface PutLiveSnapshotInput {
  readonly thread?: ThreadRecordLike | null;
  readonly turns?: readonly ThreadTurnRecord[];
  readonly order?: readonly string[] | null;
  readonly sessionPlan?: readonly unknown[] | null;
  readonly notifiedQueueEdits?: readonly ThreadQueueEdit[];
  readonly transcriptEvents?: readonly Readonly<Record<string, unknown>>[];
  readonly savedView?: Readonly<{ readonly followMessages?: boolean; readonly scrollTop?: number; readonly anchor?: unknown }> | null;
  readonly syncState?: ThreadSyncState;
  readonly olderCursor?: string | null;
  readonly hasOlder?: boolean;
  readonly hasNewer?: boolean;
  readonly totalTurns?: number | null;
  readonly updatedAt?: number;
}

export interface PutLiveSnapshotOptions {
  readonly resetTouches?: boolean;
  readonly touchTurns?: readonly string[];
  readonly touchItems?: readonly string[];
  readonly touchFields?: readonly string[];
}

export interface IngestTurnsPatchInput {
  /** replace 表示整窗替换；upsert（默认）表示按 turn.id 增量合入并保留未变 turn 引用 */
  readonly mode?: "replace" | "upsert";
  readonly turns?: readonly ThreadTurnRecord[];
  readonly removeTurnIds?: readonly string[];
  /** 权威轮次排序（如 Claude / AGY claudeOrder 或 Codex 窗口顺序） */
  readonly order?: readonly string[] | null;
  /** 按 6072e9be6 恢复（LP-0591）：LIVE_TAIL 默认 true 按权威 order 收敛连续尾部并清理空洞前孤立旧轮；加载更早历史等场景可显式传 false */
  readonly enforceContiguousTail?: boolean;
  /** 标记来自实时尾部流事件：当切片处于 detached 模式时不破坏历史阅读窗口，仅标记 hasNewer=true */
  readonly fromLiveTail?: boolean;
  /** 按 6072e9be6 恢复（LP-0112）：纯元数据更新（如 claude/history/updated metadataOnly:true）在 detached 模式下绝不误置 hasNewer */
  readonly metadataOnly?: boolean;
  /** 过滤前端 sent-display 虚拟承接轮（默认 false，宿主 live-store 投影时可置 true） */
  readonly stripVirtualTurns?: boolean;
  readonly compaction?: ThreadCompactionState | null;
  readonly sessionPlan?: readonly unknown[] | null;
  readonly transcriptEvents?: readonly Readonly<Record<string, unknown>>[];
  readonly savedView?: Readonly<{ readonly followMessages?: boolean; readonly scrollTop?: number; readonly anchor?: unknown }> | null;
  readonly olderCursor?: string | null;
  readonly hasOlder?: boolean;
  readonly hasNewer?: boolean;
  readonly totalTurns?: number | null;
  readonly historyError?: string;
  readonly historyErrorCode?: string;
  readonly transcriptChecking?: boolean;
  readonly touchTurns?: readonly string[];
  readonly touchItems?: readonly string[];
  readonly touchFields?: readonly string[];
  readonly syncState?: ThreadSyncState;
  readonly updatedAt?: number;
}

export interface IngestThreadMetaInput extends Partial<ThreadRecordLike> {
  readonly compaction?: ThreadCompactionState | null;
  readonly syncState?: ThreadSyncState;
  readonly updatedAt?: number;
  readonly bumpTokenUsageVersion?: boolean;
  readonly bumpReadMarkVersion?: boolean;
  /** 按 6072e9be6 恢复（LP-0292）：透传给 reconcileThreadReadSnapshot 第 3 参数（runtimeChanged / notifiedStatus / notifiedPassiveTurnId 等） */
  readonly reconcileOptions?: Readonly<Record<string, unknown>>;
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

export type ThreadEvictionListener = (evictedThreadIds: readonly string[] | "all") => void;

export interface ThreadLiveStoreState {
  readonly byThreadId: Readonly<Record<string, ThreadLiveSlice>>;
  /** 阶段 2-1：仅在会话结构/状态/非流式文本变更时更新引用；流式正文纯文本增量期间保持原引用，由正在输出的消息组件独立订阅文字。 */
  readonly structureByThreadId: Readonly<Record<string, ThreadLiveSlice>>;
  readonly subscribeLiveItemText: (threadId: string, itemId: string, listener: () => void) => () => void;
  readonly subscribeThreadEviction: (listener: ThreadEvictionListener) => () => void;
  readonly ingestTurnsPatch: (threadId: string, patch: IngestTurnsPatchInput) => boolean;
  readonly ingestThreadMeta: (threadId: string, patch: IngestThreadMetaInput) => boolean;
  readonly ingestQueueSnapshot: (threadId: string, snapshot: IngestQueueSnapshotInput) => IngestQueueSnapshotResult;
  readonly ingestStatus: (threadId: string, input: ThreadStatusValue | IngestStatusInput) => boolean;
  /** 用户要求（UI-039）：停止回执确认本轮已结束或空闲终态时，同步收敛本地残留 inProgress 轮次/条目、复位被动唤醒并标 stale。 */
  readonly convergeIdleTurns: (
    threadId: string,
    options?: { readonly updatedAt?: number; readonly terminalStatus?: "completed" | "interrupted"; readonly markStale?: boolean },
  ) => boolean;
  readonly setWindowMode: (threadId: string, input: SetWindowModeInput) => boolean;
  readonly setTranscriptChecking: (threadId: string, checking: boolean) => boolean;
  readonly applyAnchoredCompactions: (threadId: string, entries: readonly AnchoredCompactionEntry[]) => AnchoredCompactionsResult;
  readonly putLiveSnapshot: (threadId: string, snapshot: PutLiveSnapshotInput, options?: PutLiveSnapshotOptions) => ThreadLiveSlice | null;
  readonly touchThread: (threadId: string) => void;
  readonly markThreadStale: (threadId?: string | null) => number;
  // 按 6072e9be6 恢复（LP-0296）：旧位置 assets/harness/features/conversation/live-store.js:180-220 & conversation-pane.test.mjs:1632
  readonly acquireSessionLease: (threadId: string, leaseOwner: string) => number;
  readonly releaseSessionLease: (threadId: string, leaseOwner: string, opts?: { readonly maxCached?: number }) => number;
  readonly getSessionLeaseCount: (threadId: string) => number;
  readonly hasSessionLease: (threadId: string) => boolean;
  readonly evictStaleThreads: (maxCached?: number, protectedThreadIds?: Iterable<string> | null) => readonly string[];
  readonly removeThread: (threadId: string) => boolean;
  readonly reset: () => void;
}

export type ThreadLiveStoreHook = UseBoundStore<StoreApi<ThreadLiveStoreState>>;

const EMPTY_TURNS: readonly ThreadTurnRecord[] = Object.freeze([]);
const EMPTY_QUEUE_MESSAGES: readonly ThreadQueueMessage[] = Object.freeze([]);
const EMPTY_QUEUE_EDITS: readonly ThreadQueueEdit[] = Object.freeze([]);
const EMPTY_TRANSCRIPT_EVENTS: readonly Readonly<Record<string, unknown>>[] = Object.freeze([]);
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
  // 按 6072e9be6 恢复（LP-0489）：ingestStatus 仅更新 slice.status 以保持 slice.thread 对象引用不变；
  // 判定活跃态时以实时权威 slice.status 覆盖快照残留的 thread.status，避免 thread/status/changed(idle) 后仍误判执行中。
  const effectiveThread = slice.thread && slice.status !== null && slice.status !== undefined ? { ...slice.thread, status: slice.status } : slice.thread;
  return Boolean(
    isLiveStoreActive({
      thread: effectiveThread,
      turns: new Map(slice.turns.map(turn => [turn.id, turn])),
    }),
  );
}

function isVirtualConfirmedTurn(turn: ThreadTurnRecord | null | undefined): boolean {
  // 协议规则以旧模块为准：直接委托 `protocol/conversation/live-store.ts::isVirtualSentTurn`。
  return Boolean(isVirtualSentTurn(turn));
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

function sessionPlanEqual(left: readonly unknown[] | null, right: readonly unknown[] | null): boolean {
  if (Object.is(left, right)) return true;
  if (!left || !right) return false;
  if (left.length !== right.length) return false;
  for (let i = 0; i < left.length; i += 1) {
    const a = left[i] as Record<string, unknown> | null;
    const b = right[i] as Record<string, unknown> | null;
    if (Object.is(a, b)) continue;
    if (!a || !b || typeof a !== "object" || typeof b !== "object") return false;
    if (a.status !== b.status || a.step !== b.step || a.content !== b.content || a.title !== b.title) return false;
  }
  return true;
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

let nextGlobalTouchEpoch = 1;

interface TouchTrackerSnapshot {
  readonly touchEpoch: number;
  readonly touchRevision: number;
  readonly touchedTurns: ReadonlySet<string>;
  readonly touchedTurnSeq: ReadonlyMap<string, number>;
  readonly touchedItems: ReadonlySet<string>;
  readonly touchedItemSeq: ReadonlyMap<string, number>;
  readonly touchedFields: ReadonlySet<string>;
  readonly touchedFieldSeq: ReadonlyMap<string, number>;
}

function createInitialTouchTracker(): TouchTrackerSnapshot {
  return {
    touchEpoch: nextGlobalTouchEpoch++,
    touchRevision: 0,
    touchedTurns: new Set<string>(),
    touchedTurnSeq: new Map<string, number>(),
    touchedItems: new Set<string>(),
    touchedItemSeq: new Map<string, number>(),
    touchedFields: new Set<string>(),
    touchedFieldSeq: new Map<string, number>(),
  };
}

function advanceTouchTracker(
  base: TouchTrackerSnapshot,
  delta: {
    readonly resetTouches?: boolean;
    readonly touchTurns?: readonly string[];
    readonly touchItems?: readonly string[];
    readonly touchFields?: readonly string[];
  },
): TouchTrackerSnapshot {
  const reset = delta.resetTouches === true;
  const touchEpoch = reset ? nextGlobalTouchEpoch++ : Number.isInteger(base.touchEpoch) && base.touchEpoch > 0 ? base.touchEpoch : nextGlobalTouchEpoch++;
  let touchRevision = reset ? 0 : Number.isFinite(base.touchRevision) ? base.touchRevision : 0;
  const turnsDelta = (delta.touchTurns ?? []).filter((id): id is string => typeof id === "string" && id.length > 0);
  const itemsDelta = (delta.touchItems ?? []).filter((id): id is string => typeof id === "string" && id.length > 0);
  const fieldsDelta = (delta.touchFields ?? []).filter((id): id is string => typeof id === "string" && id.length > 0);
  if (!reset && turnsDelta.length === 0 && itemsDelta.length === 0 && fieldsDelta.length === 0) {
    return {
      touchEpoch,
      touchRevision,
      touchedTurns: base.touchedTurns,
      touchedTurnSeq: base.touchedTurnSeq,
      touchedItems: base.touchedItems,
      touchedItemSeq: base.touchedItemSeq,
      touchedFields: base.touchedFields,
      touchedFieldSeq: base.touchedFieldSeq,
    };
  }
  const touchedTurns = reset ? new Set<string>() : new Set<string>(base.touchedTurns);
  const touchedTurnSeq = reset ? new Map<string, number>() : new Map<string, number>(base.touchedTurnSeq);
  const touchedItems = reset ? new Set<string>() : new Set<string>(base.touchedItems);
  const touchedItemSeq = reset ? new Map<string, number>() : new Map<string, number>(base.touchedItemSeq);
  const touchedFields = reset ? new Set<string>() : new Set<string>(base.touchedFields);
  const touchedFieldSeq = reset ? new Map<string, number>() : new Map<string, number>(base.touchedFieldSeq);
  for (const id of turnsDelta) {
    touchRevision += 1;
    touchedTurns.add(id);
    touchedTurnSeq.set(id, touchRevision);
  }
  for (const key of itemsDelta) {
    touchRevision += 1;
    touchedItems.add(key);
    touchedItemSeq.set(key, touchRevision);
  }
  for (const key of fieldsDelta) {
    touchRevision += 1;
    touchedFields.add(key);
    touchedFieldSeq.set(key, touchRevision);
  }
  return {
    touchEpoch,
    touchRevision,
    touchedTurns,
    touchedTurnSeq,
    touchedItems,
    touchedItemSeq,
    touchedFields,
    touchedFieldSeq,
  };
}

function createInitialThreadSlice(threadId: string, nowMs: number): ThreadLiveSlice {
  const revisions: ThreadLiveRevisions = Object.freeze({
    turnsRev: 0,
    metaRev: 0,
    queueRev: 0,
    statusRev: 0,
  });
  const tracker = createInitialTouchTracker();
  return {
    threadId,
    thread: null,
    turns: EMPTY_TURNS,
    order: null,
    sessionPlan: null,
    notifiedQueueEdits: EMPTY_QUEUE_EDITS,
    transcriptEvents: EMPTY_TRANSCRIPT_EVENTS,
    savedView: null,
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
    historyError: "",
    historyErrorCode: "",
    transcriptChecking: false,
    ...tracker,
    detachedTouchEpoch: null,
    detachedTouchRevision: 0,
    tokenUsageVersion: 0,
    readMarkVersion: 0,
    revisions,
  };
}

function resolveNextSliceOrder(
  baseOrder: readonly string[] | null,
  patchOrder: readonly string[] | null | undefined,
  removeTurnIds?: readonly string[],
): readonly string[] | null {
  if (patchOrder === null) return null;
  if (Array.isArray(patchOrder)) {
    const normalized = patchOrder.filter((id): id is string => typeof id === "string" && id.length > 0);
    if (baseOrder && baseOrder.length === normalized.length && baseOrder.every((id, idx) => id === normalized[idx])) {
      return baseOrder;
    }
    return Object.freeze(normalized);
  }
  if (baseOrder && Array.isArray(removeTurnIds) && removeTurnIds.length > 0) {
    const removeSet = new Set(removeTurnIds.filter((id): id is string => typeof id === "string" && id.length > 0));
    if (removeSet.size > 0) {
      const pruned = baseOrder.filter(id => !removeSet.has(id));
      return pruned.length === baseOrder.length ? baseOrder : Object.freeze(pruned);
    }
  }
  return baseOrder;
}

function buildRevisions(turnsRev: number, metaRev: number, queueRev: number, statusRev: number): ThreadLiveRevisions {
  return Object.freeze({ turnsRev, metaRev, queueRev, statusRev });
}

function isClaudeSessionPlanThread(threadId: string, thread: ThreadRecordLike | null | undefined): boolean {
  // 按 6072e9be6 恢复（LP-0351）：旧位置 assets/harness/features/conversation/history-view.js:1311-1316,1356-1361
  // 用户要求新开 Claude 页面显示完整会话的最新任务，翻旧页也不能回到旧清单；
  // 用户要求 Antigravity 遵循 agy 原生单轮 update_steps 语义，按轮次展示 turn.plan；仅 Claude 维护会话级 sessionPlan。
  return thread?.backend === "claude" || Boolean(claudeThreadId(threadId)) || threadId.startsWith("claude-") || threadId.startsWith("claude:");
}

function applyTurnsPatchToList(
  currentTurns: readonly ThreadTurnRecord[],
  patch: IngestTurnsPatchInput,
  defaultEnforceContiguousTail: boolean,
): { readonly nextTurns: readonly ThreadTurnRecord[]; readonly changed: boolean } {
  const mode = patch.mode ?? "upsert";
  const stripVirtual = patch.stripVirtualTurns === true;
  const enforceContiguousTail = patch.enforceContiguousTail ?? defaultEnforceContiguousTail;

  const filterIncoming = (list: readonly ThreadTurnRecord[]): readonly ThreadTurnRecord[] => {
    let filtered: ThreadTurnRecord[] | null = null;
    for (let i = 0; i < list.length; i += 1) {
      const turn = list[i];
      // 按 6072e9be6 恢复（LP-0234）：旧位置 assets/harness/features/conversation/history-view.js:1268,1343
      // 升级/重启恢复旧缓存时自动剔除旧版补插的提问轮次，真实轮次与仍未同步的 remote-confirmed-turn:* 保留。
      const keep = Boolean(turn && typeof turn.id === "string" && turn.id && !legacySentDisplayTurn(turn) && !(stripVirtual && isVirtualConfirmedTurn(turn)));
      if (!keep) {
        if (!filtered) filtered = list.slice(0, i);
        continue;
      }
      if (filtered) filtered.push(turn!);
    }
    return filtered ?? list;
  };

  if (mode === "replace") {
    const incoming = Array.isArray(patch.turns) ? filterIncoming(patch.turns) : [];
    const ordered = reorderTurnsIfNeeded(incoming, patch.order, enforceContiguousTail);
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

  let assembled: readonly ThreadTurnRecord[] = orderedIds.map(id => byId.get(id)).filter((turn): turn is ThreadTurnRecord => turn !== undefined);
  if (Array.isArray(patch.order) && patch.order.length > 0) {
    const reordered = reorderTurnsIfNeeded(assembled, patch.order, enforceContiguousTail);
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

function reorderTurnsIfNeeded(
  turns: readonly ThreadTurnRecord[],
  order: readonly string[] | null | undefined,
  enforceContiguousTail = true,
): readonly ThreadTurnRecord[] {
  if (!Array.isArray(order) || order.length === 0 || turns.length === 0) {
    return turns;
  }
  // 按 6072e9be6 恢复（LP-0591）：旧位置 assets/harness/features/conversation/windowed-transcript.js:343-380
  // LIVE_TAIL 下默认 enforceContiguousTail=true，按权威 order 重排并清理空洞前孤立旧轮次、保留末尾连续实时新轮。
  const turnsMap = new Map<string, ThreadTurnRecord>();
  for (const turn of turns) {
    turnsMap.set(turn.id, turn);
  }
  reconcileLiveTailTurns([...order], turnsMap, { enforceContiguousTail });
  const ordered = [...turnsMap.values()];
  if (ordered.length === turns.length && ordered.every((turn, idx) => Object.is(turn, turns[idx]))) {
    return turns;
  }
  return ordered;
}

function isEmptyBackgroundTaskField(key: string, value: unknown): boolean {
  if (key !== "backgroundTaskItems" && key !== "backgroundTasks") return false;
  return value === undefined || value === null || (Array.isArray(value) && value.length === 0);
}

function shallowRecordsEqual(left: Record<string, unknown> | null, right: Record<string, unknown> | null): boolean {
  if (Object.is(left, right)) return true;
  if (!left || !right) return false;
  const allKeys = new Set([...Object.keys(left), ...Object.keys(right)]);
  for (const key of allKeys) {
    const lv = left[key];
    const rv = right[key];
    if (Object.is(lv, rv)) continue;
    // 阶段 2-3：后台任务空列表（undefined / null / []）语义等价，避免首次轮询返回空数组时触发整页 thread 引用抖动。
    if (isEmptyBackgroundTaskField(key, lv) && isEmptyBackgroundTaskField(key, rv)) continue;
    return false;
  }
  return true;
}

/**
 * 创建多会话实时状态 Store（支持注入时钟以供确定性单测）。
 */
export function createThreadLiveStore(options: ThreadLiveStoreOptions = {}): ThreadLiveStoreHook {
  const now = options.now ?? (() => Date.now());
  // 独立 LRU 访问表与窗口控制器池置于 Zustand state 外，使访问序更新与窗口状态机推进只按需触发切片投影。
  const lruOrder = new Map<string, number>();
  // 按 6072e9be6 恢复（LP-0296）：多面板共享同一会话的活跃租约引用计数，租约 > 0 保护 live-store 不被 LRU 淘汰。
  const sessionLeases = new Map<string, Set<string>>();
  const windowControllers = new Map<string, ReturnType<typeof createWindowedTranscriptController>>();
  const liveItemTextBus = createLiveItemTextBus();
  const evictionListeners = new Set<ThreadEvictionListener>();
  let accessSeq = 0;

  const notifyThreadEviction = (payload: readonly string[] | "all"): void => {
    if (evictionListeners.size === 0) return;
    for (const listener of [...evictionListeners]) {
      try {
        listener(payload);
      } catch {}
    }
  };

  const markLru = (threadId: string): void => {
    lruOrder.delete(threadId);
    accessSeq += 1;
    lruOrder.set(threadId, accessSeq);
  };

  const getOrCreateWindowController = (threadId: string) => {
    let controller = windowControllers.get(threadId);
    if (!controller) {
      controller = createWindowedTranscriptController();
      windowControllers.set(threadId, controller);
    }
    return controller;
  };

  const toSliceWindowMode = (mode: unknown): ThreadWindowMode => (mode === WINDOW_MODES.DETACHED ? "detached" : "live_tail");

  return create<ThreadLiveStoreState>()((set, get) => {
    const commitSlice = (
      threadId: string,
      nextSlice: ThreadLiveSlice,
      options?: { readonly preserveStructure?: boolean; readonly notifyItems?: readonly string[] },
    ) => {
      const state = get();
      if (options?.preserveStructure === true) {
        set({ byThreadId: { ...state.byThreadId, [threadId]: nextSlice } });
        if (options.notifyItems && options.notifyItems.length > 0) {
          liveItemTextBus.notifyItems(threadId, options.notifyItems);
        }
        return;
      }
      set({
        byThreadId: { ...state.byThreadId, [threadId]: nextSlice },
        structureByThreadId: { ...state.structureByThreadId, [threadId]: nextSlice },
      });
      liveItemTextBus.notifyThread(threadId);
    };

    return {
      byThreadId: {},
      structureByThreadId: {},
      subscribeLiveItemText: (threadId, itemId, listener) => liveItemTextBus.subscribe(threadId, itemId, listener),
      subscribeThreadEviction: listener => {
        evictionListeners.add(listener);
        return () => {
          evictionListeners.delete(listener);
        };
      },

      ingestTurnsPatch: (rawThreadId, patch) => {
        const threadId = normalizeOptionalId(rawThreadId);
        if (!threadId || !patch || typeof patch !== "object") return false;

        const currentMap = get().byThreadId;
        const existing = currentMap[threadId];
        const base = existing ?? createInitialThreadSlice(threadId, patch.updatedAt ?? now());
        const controller = getOrCreateWindowController(threadId);

        // 分离历史窗口保护：委托 `windowed-transcript.ts` 窗口控制器判定 DETACHED 态，
        // 处于 detached 模式时来自实时尾部的流事件不得覆盖或污染当前阅读窗口，仅在非 metadataOnly 时将 hasNewer 标为 true。
        const allowSessionPlan = isClaudeSessionPlanThread(threadId, base.thread);
        if (controller.isDetached() && patch.fromLiveTail === true) {
          const nextOrder = resolveNextSliceOrder(base.order, patch.order, patch.removeTurnIds);
          const orderChanged = nextOrder !== base.order;
          const nextCompaction = patch.compaction !== undefined ? patch.compaction : base.compaction;
          const nextSessionPlan = allowSessionPlan ? (patch.sessionPlan !== undefined ? patch.sessionPlan : base.sessionPlan) : null;
          const nextHistoryError = patch.historyError !== undefined ? patch.historyError : base.historyError;
          const nextHistoryErrorCode = patch.historyErrorCode !== undefined ? patch.historyErrorCode : base.historyErrorCode;
          const compactionChanged = !compactionEqual(base.compaction, nextCompaction);
          const sessionPlanChanged = !sessionPlanEqual(base.sessionPlan, nextSessionPlan);
          const totalTurnsChanged = patch.totalTurns !== undefined && patch.totalTurns !== base.totalTurns;
          const syncStateChanged = patch.syncState !== undefined && patch.syncState !== base.syncState;
          const historyErrChanged = nextHistoryError !== base.historyError || nextHistoryErrorCode !== base.historyErrorCode;
          // 按 6072e9be6 恢复（LP-0112）：旧位置 assets/harness/features/conversation/session-reader.js:2250-2280
          // metadataOnly: true 绝不得误置 hasNewer。
          const shouldMarkHasNewer = patch.metadataOnly !== true;
          const hasNewerChanged = shouldMarkHasNewer && base.hasNewer !== true;

          if (
            existing &&
            !hasNewerChanged &&
            !orderChanged &&
            !compactionChanged &&
            !sessionPlanChanged &&
            !totalTurnsChanged &&
            !syncStateChanged &&
            !historyErrChanged
          ) {
            markLru(threadId);
            return false;
          }

          if (shouldMarkHasNewer || patch.totalTurns !== undefined) {
            controller.updateWindowMeta({
              ...(shouldMarkHasNewer ? { hasNewer: true } : {}),
              ...(patch.totalTurns !== undefined ? { totalTurns: patch.totalTurns } : {}),
            });
          }
          const snap = controller.getSnapshot();
          const nextTurnsRev = base.turnsRev + 1;
          const autoTouchTurns =
            patch.touchTurns ??
            (patch.metadataOnly !== true && Array.isArray(patch.turns)
              ? patch.turns.map(t => t?.id).filter((id): id is string => typeof id === "string" && id.length > 0)
              : []);
          const nextTracker = advanceTouchTracker(base, {
            touchTurns: autoTouchTurns,
            touchItems: patch.touchItems,
            touchFields: [
              ...(patch.touchFields ?? []),
              ...(allowSessionPlan && patch.sessionPlan !== undefined && sessionPlanChanged ? ["$session:plan"] : []),
            ],
          });
          const nextSlice: ThreadLiveSlice = {
            ...base,
            ...nextTracker,
            order: nextOrder,
            sessionPlan: nextSessionPlan,
            hasNewer: Boolean(snap.hasNewer),
            compaction: nextCompaction,
            totalTurns: patch.totalTurns !== undefined ? patch.totalTurns : base.totalTurns,
            historyError: nextHistoryError,
            historyErrorCode: nextHistoryErrorCode,
            transcriptChecking: patch.transcriptChecking !== undefined ? patch.transcriptChecking : base.transcriptChecking,
            syncState: patch.syncState ?? base.syncState,
            updatedAt: typeof patch.updatedAt === "number" && Number.isFinite(patch.updatedAt) ? patch.updatedAt : now(),
            turnsRev: nextTurnsRev,
            revisions: buildRevisions(nextTurnsRev, base.metaRev, base.queueRev, base.statusRev),
          };
          markLru(threadId);
          commitSlice(threadId, nextSlice);
          return true;
        }

        const nextOrder = resolveNextSliceOrder(base.order, patch.order, patch.removeTurnIds);
        const effectivePatch = patch.order === undefined && nextOrder !== null && !controller.isDetached() ? { ...patch, order: nextOrder } : patch;
        const { nextTurns, changed: turnsChanged } = applyTurnsPatchToList(base.turns, effectivePatch, !controller.isDetached());
        // 窗口元数据更新委托 `protocol/conversation/windowed-transcript.ts::updateWindowMeta`
        const metaUpdate: Record<string, unknown> = {};
        if (patch.olderCursor !== undefined) metaUpdate.olderCursor = normalizeOptionalId(patch.olderCursor);
        if (typeof patch.hasOlder === "boolean") metaUpdate.hasOlder = patch.hasOlder;
        if (typeof patch.hasNewer === "boolean") metaUpdate.hasNewer = patch.hasNewer;
        if (patch.totalTurns !== undefined) metaUpdate.totalTurns = patch.totalTurns;
        if (Object.keys(metaUpdate).length > 0) {
          controller.updateWindowMeta(metaUpdate);
        }
        const snap = controller.getSnapshot();
        const nextOlderCursor: string | null = snap.olderCursor ?? null;
        const nextHasOlder = Boolean(snap.hasOlder);
        const nextHasNewer = Boolean(snap.hasNewer);
        const nextTotalTurns = patch.totalTurns !== undefined ? patch.totalTurns : base.totalTurns;
        const nextCompaction = patch.compaction !== undefined ? patch.compaction : base.compaction;
        // 按 6072e9be6 恢复（LP-0351）：仅 Claude 会话保留 sessionPlan，Antigravity / Codex 忽略旧缓存或外部传入的 sessionPlan。
        const nextSessionPlan = allowSessionPlan ? (patch.sessionPlan !== undefined ? patch.sessionPlan : base.sessionPlan) : null;
        const nextHistoryError = patch.historyError !== undefined ? patch.historyError : base.historyError;
        const nextHistoryErrorCode = patch.historyErrorCode !== undefined ? patch.historyErrorCode : base.historyErrorCode;
        const nextTranscriptChecking = patch.transcriptChecking !== undefined ? patch.transcriptChecking : base.transcriptChecking;
        const nextSyncState = patch.syncState ?? base.syncState;

        const nextTranscriptEvents = Array.isArray(patch.transcriptEvents) ? [...patch.transcriptEvents] : base.transcriptEvents;
        const nextSavedView = patch.savedView !== undefined ? patch.savedView : base.savedView;

        const metaFieldChanged =
          nextOrder !== base.order ||
          nextOlderCursor !== base.olderCursor ||
          nextHasOlder !== base.hasOlder ||
          nextHasNewer !== base.hasNewer ||
          nextTotalTurns !== base.totalTurns ||
          nextHistoryError !== base.historyError ||
          nextHistoryErrorCode !== base.historyErrorCode ||
          nextTranscriptChecking !== base.transcriptChecking ||
          nextSyncState !== base.syncState ||
          Array.isArray(patch.transcriptEvents) ||
          patch.savedView !== undefined ||
          !compactionEqual(base.compaction, nextCompaction) ||
          !sessionPlanEqual(base.sessionPlan, nextSessionPlan);

        if (existing && !turnsChanged && !metaFieldChanged) {
          markLru(threadId);
          return false;
        }

        const nextTurnsRev = base.turnsRev + 1;
        const autoTouchTurns =
          patch.touchTurns ??
          (patch.fromLiveTail === true && patch.metadataOnly !== true && Array.isArray(patch.turns)
            ? patch.turns.map(t => t?.id).filter((id): id is string => typeof id === "string" && id.length > 0)
            : []);
        const nextTracker = advanceTouchTracker(base, {
          touchTurns: autoTouchTurns,
          touchItems: patch.touchItems,
          touchFields: [
            ...(patch.touchFields ?? []),
            ...(patch.fromLiveTail === true && allowSessionPlan && patch.sessionPlan !== undefined && !sessionPlanEqual(base.sessionPlan, nextSessionPlan)
              ? ["$session:plan"]
              : []),
          ],
        });
        const nextSlice: ThreadLiveSlice = {
          ...base,
          ...nextTracker,
          turns: nextTurns,
          order: nextOrder,
          sessionPlan: nextSessionPlan,
          transcriptEvents: nextTranscriptEvents,
          savedView: nextSavedView,
          compaction: nextCompaction,
          olderCursor: nextOlderCursor,
          hasOlder: nextHasOlder,
          hasNewer: nextHasNewer,
          totalTurns: nextTotalTurns,
          historyError: nextHistoryError,
          historyErrorCode: nextHistoryErrorCode,
          transcriptChecking: nextTranscriptChecking,
          syncState: nextSyncState,
          updatedAt: typeof patch.updatedAt === "number" && Number.isFinite(patch.updatedAt) ? patch.updatedAt : now(),
          // 严格只递增 turnsRev，保持 metaRev / queueRev / statusRev 与 thread / queue / status 引用不动
          turnsRev: nextTurnsRev,
          revisions: buildRevisions(nextTurnsRev, base.metaRev, base.queueRev, base.statusRev),
        };
        markLru(threadId);
        const streamingCheck =
          existing && patch.mode !== "replace" && patch.fromLiveTail === true
            ? isPureStreamingTextSliceUpdate(get().structureByThreadId[threadId] ?? existing, nextSlice)
            : null;
        if (streamingCheck?.pure) {
          commitSlice(threadId, nextSlice, { preserveStructure: true, notifyItems: streamingCheck.changedItemIds });
        } else {
          commitSlice(threadId, nextSlice);
        }
        return true;
      },

      ingestThreadMeta: (rawThreadId, patch) => {
        const threadId = normalizeOptionalId(rawThreadId);
        if (!threadId || !patch || typeof patch !== "object") return false;

        const currentMap = get().byThreadId;
        const existing = currentMap[threadId];
        const base = existing ?? createInitialThreadSlice(threadId, patch.updatedAt ?? now());

        const {
          compaction: incomingCompaction,
          syncState: incomingSyncState,
          updatedAt: incomingUpdatedAt,
          bumpTokenUsageVersion,
          bumpReadMarkVersion,
          reconcileOptions,
          ...rawThreadPatch
        } = patch;
        const prevThread = base.thread;
        const candidateThread: Record<string, unknown> = {
          ...(prevThread ?? { id: threadId }),
        };
        for (const [key, value] of Object.entries(rawThreadPatch)) {
          if (value !== undefined) {
            candidateThread[key] = value;
          }
        }
        // 外部占用释放后服务端不再下发 externalHolders / readOnlyReason 字段；显式清除旧缓存防下次占用时残留过期进程清单。
        if (rawThreadPatch.externalWriter === false && rawThreadPatch.externalHolders === undefined) {
          delete candidateThread.externalHolders;
        }
        if (rawThreadPatch.readOnly === false && rawThreadPatch.readOnlyReason === undefined) {
          delete candidateThread.readOnlyReason;
        }
        candidateThread.id = threadId;

        // 用户要求：对齐线上效果，协议规则以旧模块为准；
        // 单调保护与被动唤醒防复活（LP-0292 按 6072e9be6 恢复：旧位置 assets/harness/features/conversation/session-reader.js:2041）
        // 直接委托 `protocol/conversation/session-model.ts::reconcileThreadReadSnapshot` 并透传第 3 参数 reconcileOptions。
        const reconciledThread = (
          prevThread || reconcileOptions ? reconcileThreadReadSnapshot(candidateThread, prevThread, reconcileOptions) : candidateThread
        ) as Record<string, unknown>;
        // 按 6072e9be6 恢复（LP-0331）：旧位置 assets/harness/features/conversation/history.js:925 & background-tasks.js:119-125；
        // 较慢的 HTTP 读取（runtimeChanged=true）不得覆盖当前同会话已收到的实时后台任务结束快照，也不得跨会话覆盖。
        if (reconcileOptions?.runtimeChanged && prevThread) {
          preserveBackgroundTaskSnapshot(reconciledThread, prevThread);
        }
        const threadChanged = prevThread === null || !shallowRecordsEqual(prevThread as Record<string, unknown>, reconciledThread);

        const nextThread: ThreadRecordLike = threadChanged ? (reconciledThread as unknown as ThreadRecordLike) : (prevThread as ThreadRecordLike);
        const nextExternalWriter = typeof rawThreadPatch.externalWriter === "boolean" ? rawThreadPatch.externalWriter : base.externalWriter;
        const nextCompaction = incomingCompaction !== undefined ? incomingCompaction : base.compaction;
        const nextSyncState = incomingSyncState ?? base.syncState;
        const nextTokenUsageVersion = bumpTokenUsageVersion === true ? base.tokenUsageVersion + 1 : base.tokenUsageVersion;
        const nextReadMarkVersion = bumpReadMarkVersion === true ? base.readMarkVersion + 1 : base.readMarkVersion;

        const sliceFieldChanged =
          threadChanged ||
          nextExternalWriter !== base.externalWriter ||
          !compactionEqual(base.compaction, nextCompaction) ||
          nextSyncState !== base.syncState ||
          nextTokenUsageVersion !== base.tokenUsageVersion ||
          nextReadMarkVersion !== base.readMarkVersion;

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
          tokenUsageVersion: nextTokenUsageVersion,
          readMarkVersion: nextReadMarkVersion,
          revisions: buildRevisions(base.turnsRev, nextMetaRev, base.queueRev, base.statusRev),
        };
        markLru(threadId);
        commitSlice(threadId, nextSlice);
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
          commitSlice(threadId, nextSlice);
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
        // 按 6072e9be6 恢复（LP-0069）：实时队列快照保留 notifiedQueueEdits 供迟到读取合并。
        const nextNotifiedQueueEdits = Array.isArray(incomingEdits) ? [...incomingEdits] : base.notifiedQueueEdits;
        const nextSlice: ThreadLiveSlice = {
          ...base,
          queue: nextQueue,
          notifiedQueueEdits: nextNotifiedQueueEdits,
          updatedAt: typeof snapshot.updatedAt === "number" && Number.isFinite(snapshot.updatedAt) ? snapshot.updatedAt : now(),
          // 严格只递增 queueRev，保持 turns / thread / status 引用与 turnsRev / metaRev / statusRev 不变
          queueRev: nextQueueRev,
          revisions: buildRevisions(base.turnsRev, base.metaRev, nextQueueRev, base.statusRev),
        };
        markLru(threadId);
        commitSlice(threadId, nextSlice);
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
        commitSlice(threadId, nextSlice);
        return true;
      },

      convergeIdleTurns: (rawThreadId, options = {}) => {
        const threadId = normalizeOptionalId(rawThreadId);
        if (!threadId) return false;
        const currentMap = get().byThreadId;
        const existing = currentMap[threadId];
        if (!existing) return false;
        const terminalStatus = options.terminalStatus ?? "completed";
        const markStale = options.markStale !== false;
        let turnsChanged = false;
        const nextTurns = existing.turns.map(turn => {
          const turnInProgress = turn?.status === "inProgress";
          const items = Array.isArray(turn?.items) ? turn.items : null;
          let itemsChanged = false;
          const nextItems = items
            ? items.map(item => {
                if (item?.status !== "inProgress") return item;
                itemsChanged = true;
                return { ...item, status: terminalStatus };
              })
            : turn?.items;
          if (!turnInProgress && !itemsChanged) return turn;
          turnsChanged = true;
          return {
            ...turn,
            ...(turnInProgress ? { status: terminalStatus } : {}),
            ...(itemsChanged ? { items: nextItems } : {}),
          };
        });
        const nextStatus: ThreadStatusValue = { type: "idle" };
        const statusChanged = !statusValuesEqual(existing.status, nextStatus);
        const nextThread = existing.thread
          ? {
              ...existing.thread,
              status: nextStatus,
              passiveActiveTurnId: null,
              passiveStartedAtMs: null,
            }
          : existing.thread;
        const metaChanged = Boolean(
          existing.thread &&
            (existing.thread.passiveActiveTurnId !== null ||
              existing.thread.passiveStartedAtMs !== null ||
              !statusValuesEqual(existing.thread.status ?? null, nextStatus)),
        );
        const nextSyncState: ThreadSyncState = markStale ? "stale" : existing.syncState;
        const syncChanged = nextSyncState !== existing.syncState;
        if (!turnsChanged && !statusChanged && !metaChanged && !syncChanged) {
          markLru(threadId);
          return false;
        }
        const nextTurnsRev = turnsChanged ? existing.turnsRev + 1 : existing.turnsRev;
        const nextMetaRev = metaChanged ? existing.metaRev + 1 : existing.metaRev;
        const nextStatusRev = statusChanged || syncChanged ? existing.statusRev + 1 : existing.statusRev;
        const nextSlice: ThreadLiveSlice = {
          ...existing,
          thread: nextThread,
          turns: turnsChanged ? nextTurns : existing.turns,
          status: nextStatus,
          syncState: nextSyncState,
          updatedAt: typeof options.updatedAt === "number" && Number.isFinite(options.updatedAt) ? options.updatedAt : now(),
          turnsRev: nextTurnsRev,
          metaRev: nextMetaRev,
          statusRev: nextStatusRev,
          revisions: buildRevisions(nextTurnsRev, nextMetaRev, existing.queueRev, nextStatusRev),
        };
        markLru(threadId);
        commitSlice(threadId, nextSlice);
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
        const controller = getOrCreateWindowController(threadId);

        // 用户要求：对齐线上效果，协议规则以旧模块为准；双模式切换与锚点/边界复位直接委托 `protocol/conversation/windowed-transcript.ts`。
        const effectiveOlderCursor = input.olderCursor !== undefined ? normalizeOptionalId(input.olderCursor) : base.olderCursor;
        if (normalizedMode === "detached") {
          controller.enterDetachedWindow({
            anchorTurnId: input.anchorTurnId !== undefined ? input.anchorTurnId : base.anchorTurnId,
            anchorTurnSeq: input.anchorTurnSeq !== undefined ? input.anchorTurnSeq : base.anchorTurnSeq,
            olderCursor: effectiveOlderCursor,
            hasOlder: typeof input.hasOlder === "boolean" ? input.hasOlder : base.hasOlder,
            hasNewer: typeof input.hasNewer === "boolean" ? input.hasNewer : base.hasNewer,
            ...(input.totalTurns !== undefined ? { totalTurns: input.totalTurns } : {}),
          });
        } else {
          controller.returnToLiveTail({
            olderCursor: effectiveOlderCursor,
            ...(typeof input.hasOlder === "boolean" ? { hasOlder: input.hasOlder } : {}),
            ...(input.totalTurns !== undefined ? { totalTurns: input.totalTurns } : {}),
          });
        }

        const snap = controller.getSnapshot();
        const nextWindowMode = toSliceWindowMode(snap.mode);
        const nextOlderCursor: string | null = snap.olderCursor ?? null;
        const nextAnchorTurnId: string | null = snap.anchorTurnId ?? null;
        const nextAnchorTurnSeq: number | null = snap.anchorTurnSeq ?? null;
        const nextHasOlder = Boolean(snap.hasOlder);
        const nextHasNewer = Boolean(snap.hasNewer);
        const nextTotalTurns = input.totalTurns !== undefined ? input.totalTurns : base.totalTurns;

        const changed =
          base.windowMode !== nextWindowMode ||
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

        // 按 6072e9be6 恢复（LP-0307）：旧位置 assets/harness/features/conversation/session-reader.js:2764-2770；
        // 进入 DETACHED 历史窗口时强制锚定当前 touchEpoch 与 touchRevision 水位，防止回尾或跳定位误判历史 touchedTurns 倒插。
        const enteringDetached = nextWindowMode === "detached" && base.windowMode !== "detached";
        const nextDetachedTouchEpoch = enteringDetached ? base.touchEpoch : nextWindowMode === "live_tail" ? null : base.detachedTouchEpoch;
        const nextDetachedTouchRevision = enteringDetached ? base.touchRevision : nextWindowMode === "live_tail" ? 0 : base.detachedTouchRevision;

        const nextTurnsRev = base.turnsRev + 1;
        const nextSlice: ThreadLiveSlice = {
          ...base,
          windowMode: nextWindowMode,
          anchorTurnId: nextAnchorTurnId,
          anchorTurnSeq: nextAnchorTurnSeq,
          olderCursor: nextOlderCursor,
          hasOlder: nextHasOlder,
          hasNewer: nextHasNewer,
          totalTurns: nextTotalTurns,
          detachedTouchEpoch: nextDetachedTouchEpoch,
          detachedTouchRevision: nextDetachedTouchRevision,
          updatedAt: typeof input.updatedAt === "number" && Number.isFinite(input.updatedAt) ? input.updatedAt : now(),
          // 窗口态归属轮次展示维度，仅递增 turnsRev，不牵动 meta / queue / status 引用
          turnsRev: nextTurnsRev,
          revisions: buildRevisions(nextTurnsRev, base.metaRev, base.queueRev, base.statusRev),
        };
        markLru(threadId);
        commitSlice(threadId, nextSlice);
        return true;
      },

      // 按 6072e9be6 恢复（LP-0300 & UI-023）：旧位置 assets/harness/features/conversation/session-reader.js:2158-2163
      // transcriptChecking 仅标记前端历史分页指纹核对中，与 ingestTurnsPatch 同属轮次展示维度（递增 turnsRev），
      // 严禁递增 statusRev，否则 reloadThread 内部切换 transcriptChecking 会误触发 runtimeChanged=true 并用旧 active 状态覆盖服务端 idle 快照。
      setTranscriptChecking: (rawThreadId, checking) => {
        const threadId = normalizeOptionalId(rawThreadId);
        if (!threadId) return false;
        const currentMap = get().byThreadId;
        const existing = currentMap[threadId];
        const base = existing ?? createInitialThreadSlice(threadId, now());
        const nextChecking = checking === true;
        if (existing && base.transcriptChecking === nextChecking) return false;
        const nextTurnsRev = base.turnsRev + 1;
        const nextSlice: ThreadLiveSlice = {
          ...base,
          transcriptChecking: nextChecking,
          turnsRev: nextTurnsRev,
          revisions: buildRevisions(nextTurnsRev, base.metaRev, base.queueRev, base.statusRev),
        };
        markLru(threadId);
        commitSlice(threadId, nextSlice);
        return true;
      },

      // 按 6072e9be6 恢复（LP-0255）：旧位置 assets/harness/features/conversation/live-ingest.js:754-790
      // 整批预检轮次与 afterItemId/beforeItemId 锚点，全部命中后原位合并去重并仅返回手动开始条目；缺轮次或缺锚点不改正文。
      applyAnchoredCompactions: (rawThreadId, entries) => {
        const threadId = normalizeOptionalId(rawThreadId);
        if (!threadId || !Array.isArray(entries) || entries.length === 0) {
          return { applied: false, startedEntries: [] };
        }
        const currentMap = get().byThreadId;
        const existing = currentMap[threadId];
        if (!existing || existing.turns.length === 0) {
          return { applied: false, startedEntries: [] };
        }
        const turnById = new Map<string, ThreadTurnRecord>(existing.turns.map(t => [t.id, t]));
        for (const entry of entries) {
          if (!entry || typeof entry.turnId !== "string") return { applied: false, startedEntries: [] };
          const { turnId, item, afterItemId } = entry;
          const row = turnById.get(turnId);
          const anchor = afterItemId || item?.beforeItemId;
          if (!row || !Array.isArray(row.items) || item?.type !== "contextCompaction" || !item.id || (anchor && !row.items.some(i => i.id === anchor))) {
            return { applied: false, startedEntries: [] };
          }
        }
        const startedEntries: Array<{ readonly turnId: string; readonly item: ThreadTurnItem }> = [];
        const touchedItems: string[] = [];
        const updatedTurnById = new Map<string, ThreadTurnRecord>(turnById);
        for (const { turnId, item, afterItemId } of entries) {
          const turn = updatedTurnById.get(turnId)!;
          const items = [...turn.items];
          const idx = items.findIndex(v => v.id === item.id);
          const previous = idx >= 0 ? items[idx] : undefined;
          if (afterItemId && completedItem(previous)) continue;
          if (idx >= 0) items.splice(idx, 1);
          const at = afterItemId
            ? items.findIndex(v => v.id === afterItemId) + 1
            : item.beforeItemId
              ? items.findIndex(v => v.id === item.beforeItemId)
              : items.length;
          items.splice(at, 0, mergeItemProjection(previous, item) as ThreadTurnItem);
          updatedTurnById.set(turnId, { ...turn, items });
          touchedItems.push(`${turnId}:${item.id}`);
          if (afterItemId) startedEntries.push({ turnId, item });
        }
        const nextTurns = existing.turns.map(t => updatedTurnById.get(t.id) ?? t);
        const nextTurnsRev = existing.turnsRev + 1;
        const nextTracker = advanceTouchTracker(existing, { touchItems: touchedItems });
        const nextSlice: ThreadLiveSlice = {
          ...existing,
          ...nextTracker,
          turns: nextTurns,
          updatedAt: now(),
          turnsRev: nextTurnsRev,
          revisions: buildRevisions(nextTurnsRev, existing.metaRev, existing.queueRev, existing.statusRev),
        };
        markLru(threadId);
        commitSlice(threadId, nextSlice);
        return { applied: true, startedEntries };
      },

      // 按 6072e9be6 恢复（LP-0307）：旧位置 assets/harness/features/conversation/live-store.js:255-293（putLiveThreadStore）
      // 常规替换切片对象引用继承同一 touchEpoch / touchRevision 及既有 touched* 水位；仅 resetTouches: true 递增分配新谱系。
      putLiveSnapshot: (rawThreadId, snapshot, options = {}) => {
        const threadId = normalizeOptionalId(rawThreadId);
        if (!threadId || !snapshot || typeof snapshot !== "object") return null;
        const currentMap = get().byThreadId;
        const existing = currentMap[threadId];
        const nowMs = typeof snapshot.updatedAt === "number" && Number.isFinite(snapshot.updatedAt) ? snapshot.updatedAt : now();
        const base = existing ?? createInitialThreadSlice(threadId, nowMs);
        const nextThread = snapshot.thread !== undefined ? snapshot.thread : base.thread;
        const nextTurns = Array.isArray(snapshot.turns) ? [...snapshot.turns] : base.turns;
        const nextOrder = resolveNextSliceOrder(base.order, snapshot.order);
        const allowSessionPlan = isClaudeSessionPlanThread(threadId, nextThread);
        const nextSessionPlan = allowSessionPlan ? (snapshot.sessionPlan !== undefined ? snapshot.sessionPlan : base.sessionPlan) : null;
        const nextTracker = advanceTouchTracker(base, {
          resetTouches: options.resetTouches === true,
          touchTurns: options.touchTurns,
          touchItems: options.touchItems,
          touchFields: options.touchFields,
        });
        const nextOlderCursor = snapshot.olderCursor !== undefined ? normalizeOptionalId(snapshot.olderCursor) : base.olderCursor;
        const nextHasOlder = typeof snapshot.hasOlder === "boolean" ? snapshot.hasOlder : base.hasOlder;
        const nextHasNewer = typeof snapshot.hasNewer === "boolean" ? snapshot.hasNewer : base.hasNewer;
        const nextTotalTurns = snapshot.totalTurns !== undefined ? snapshot.totalTurns : base.totalTurns;
        // 按 6072e9be6 恢复（LP-0354）：putLiveSnapshot 须同步窗口控制器元数据，防止后续 ingestTurnsPatch 用空游标覆写 olderCursor。
        getOrCreateWindowController(threadId).updateWindowMeta({
          olderCursor: nextOlderCursor,
          hasOlder: nextHasOlder,
          hasNewer: nextHasNewer,
          totalTurns: nextTotalTurns,
        });
        const nextTurnsRev = base.turnsRev + 1;
        const nextSlice: ThreadLiveSlice = {
          ...base,
          ...nextTracker,
          thread: nextThread,
          turns: nextTurns,
          order: nextOrder,
          sessionPlan: nextSessionPlan,
          notifiedQueueEdits: Array.isArray(snapshot.notifiedQueueEdits) ? [...snapshot.notifiedQueueEdits] : base.notifiedQueueEdits,
          transcriptEvents: Array.isArray(snapshot.transcriptEvents) ? [...snapshot.transcriptEvents] : base.transcriptEvents,
          savedView: snapshot.savedView !== undefined ? snapshot.savedView : base.savedView,
          syncState: snapshot.syncState ?? base.syncState,
          olderCursor: nextOlderCursor,
          hasOlder: nextHasOlder,
          hasNewer: nextHasNewer,
          totalTurns: nextTotalTurns,
          updatedAt: nowMs,
          turnsRev: nextTurnsRev,
          revisions: buildRevisions(nextTurnsRev, base.metaRev, base.queueRev, base.statusRev),
        };
        markLru(threadId);
        commitSlice(threadId, nextSlice);
        return nextSlice;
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
          const staleSlice: ThreadLiveSlice = {
            ...slice,
            syncState: "stale",
            statusRev: nextStatusRev,
            revisions: buildRevisions(slice.turnsRev, slice.metaRev, slice.queueRev, nextStatusRev),
          };
          commitSlice(threadId, staleSlice);
          return 1;
        }

        let count = 0;
        const nextMap: Record<string, ThreadLiveSlice> = { ...currentMap };
        const nextStructureMap: Record<string, ThreadLiveSlice> = { ...get().structureByThreadId };
        for (const [threadId, slice] of Object.entries(currentMap)) {
          if (slice.syncState === "stale") continue;
          const nextStatusRev = slice.statusRev + 1;
          const staleSlice: ThreadLiveSlice = {
            ...slice,
            syncState: "stale",
            statusRev: nextStatusRev,
            revisions: buildRevisions(slice.turnsRev, slice.metaRev, slice.queueRev, nextStatusRev),
          };
          nextMap[threadId] = staleSlice;
          nextStructureMap[threadId] = staleSlice;
          count += 1;
        }
        if (count > 0) {
          set({ byThreadId: nextMap, structureByThreadId: nextStructureMap });
        }
        return count;
      },

      acquireSessionLease: (rawThreadId, rawOwner) => {
        const threadId = normalizeOptionalId(rawThreadId);
        const owner = normalizeOptionalId(rawOwner);
        if (!threadId || !owner) return 0;
        let holders = sessionLeases.get(threadId);
        if (!holders) {
          holders = new Set<string>();
          sessionLeases.set(threadId, holders);
        }
        holders.add(owner);
        return holders.size;
      },

      releaseSessionLease: (rawThreadId, rawOwner, opts) => {
        const threadId = normalizeOptionalId(rawThreadId);
        const owner = normalizeOptionalId(rawOwner);
        if (!threadId || !owner) return 0;
        const holders = sessionLeases.get(threadId);
        if (!holders) return 0;
        holders.delete(owner);
        const remaining = holders.size;
        if (remaining === 0) {
          sessionLeases.delete(threadId);
          // 按 6072e9be6 恢复（LP-0296）：所有面板租约归零后立即驱动零租约 LRU 回收。
          if (typeof opts?.maxCached === "number" && Number.isFinite(opts.maxCached)) {
            get().evictStaleThreads(opts.maxCached);
          }
        }
        return remaining;
      },

      getSessionLeaseCount: rawThreadId => {
        const threadId = normalizeOptionalId(rawThreadId);
        if (!threadId) return 0;
        return sessionLeases.get(threadId)?.size ?? 0;
      },

      hasSessionLease: rawThreadId => {
        const threadId = normalizeOptionalId(rawThreadId);
        if (!threadId) return false;
        return (sessionLeases.get(threadId)?.size ?? 0) > 0;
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

        // 按 lruOrder 的最旧插入序组织条目，委托 `protocol/conversation/live-store.ts::selectPrunableLiveThreadKeys` 执行唯一淘汰真源规则：
        // 1. 活跃运行中会话永不淘汰且不计入空闲总数；
        // 2. 受保护空闲会话计入空闲总数但在淘汰遍历时跳过；
        // 3. 按 LRU 淘汰超出 totalIdle - limit 的空闲会话。
        const orderedEntries: Array<
          [string, { readonly active: boolean; readonly thread: ThreadRecordLike | null; readonly turns: Map<string, ThreadTurnRecord> }]
        > = [];
        const seen = new Set<string>();
        const pushCandidate = (id: string) => {
          const slice = currentMap[id];
          if (!slice) return;
          orderedEntries.push([
            id,
            {
              active: isThreadSliceActive(slice),
              thread: slice.thread,
              turns: new Map(slice.turns.map(turn => [turn.id, turn])),
            },
          ]);
        };
        for (const id of lruOrder.keys()) {
          if (Object.hasOwn(currentMap, id)) {
            pushCandidate(id);
            seen.add(id);
          }
        }
        for (const id of allIds) {
          if (!seen.has(id)) pushCandidate(id);
        }

        const evicted = selectPrunableLiveThreadKeys(
          orderedEntries,
          limit,
          (_store: unknown, id: string) => protectedSet.has(id) || (sessionLeases.get(id)?.size ?? 0) > 0 || isProtectedLiveThread(id),
        ) as string[];
        if (evicted.length === 0) {
          return [];
        }

        const nextMap: Record<string, ThreadLiveSlice> = { ...currentMap };
        const nextStructureMap: Record<string, ThreadLiveSlice> = { ...get().structureByThreadId };
        for (const id of evicted) {
          delete nextMap[id];
          delete nextStructureMap[id];
          lruOrder.delete(id);
          windowControllers.delete(id);
        }
        set({ byThreadId: nextMap, structureByThreadId: nextStructureMap });
        for (const id of evicted) liveItemTextBus.notifyThread(id);
        notifyThreadEviction(evicted);
        return evicted;
      },

      removeThread: rawThreadId => {
        const threadId = normalizeOptionalId(rawThreadId);
        if (!threadId) return false;
        const currentMap = get().byThreadId;
        if (!Object.hasOwn(currentMap, threadId)) return false;
        const nextMap: Record<string, ThreadLiveSlice> = { ...currentMap };
        const nextStructureMap: Record<string, ThreadLiveSlice> = { ...get().structureByThreadId };
        delete nextMap[threadId];
        delete nextStructureMap[threadId];
        lruOrder.delete(threadId);
        windowControllers.delete(threadId);
        set({ byThreadId: nextMap, structureByThreadId: nextStructureMap });
        liveItemTextBus.notifyThread(threadId);
        notifyThreadEviction([threadId]);
        return true;
      },

      reset: () => {
        lruOrder.clear();
        sessionLeases.clear();
        windowControllers.clear();
        accessSeq = 0;
        if (Object.keys(get().byThreadId).length === 0 && Object.keys(get().structureByThreadId).length === 0) {
          notifyThreadEviction("all");
          return;
        }
        set({ byThreadId: {}, structureByThreadId: {} });
        liveItemTextBus.notifyAll();
        notifyThreadEviction("all");
      },
    };
  });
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

export function selectThreadTokenUsageVersion(threadId: string | null | undefined) {
  return (state: ThreadLiveStoreState): number => (threadId ? (state.byThreadId[threadId]?.tokenUsageVersion ?? 0) : 0);
}
