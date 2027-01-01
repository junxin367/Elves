// 写操作回执、活动态、审批/提问与已发送消息防消失守卫 Store
// 用户要求：对齐线上效果，协议规则以旧模块为准；本 Store 仅负责按 ownerKey 订阅、隔离与状态切片投影，
// 所有发送路由、回执放弃门槛、审批分区与已发送消息对账/去重均直接委托 `apps/elves-workspace/src/protocol/` 原样迁移模块：
// - `protocol/queue/sent-display.ts`（withSentMessageDisplays / confirmSendDisplay / sentMessageIdentities）
// - `protocol/conversation/pending-state.ts`（acceptedSendItem）
// - `protocol/composer/send-state.ts`（claudeGiveUpDelayMs / pendingFeedbackReady）
// - `protocol/composer/session-send-rules.ts`（evaluateSendSubmissionPolicy）
// - `protocol/approval-state.ts`（mcpToolApprovalPresentation / replaceApprovalRequests / requestsSnapshotIsVersioned）

import { create, type StoreApi, type UseBoundStore } from "zustand";
import { mcpToolApprovalPresentation, replaceApprovalRequests, requestsSnapshotIsVersioned } from "../protocol/approval-state";
import { claudeGiveUpDelayMs, pendingFeedbackReady } from "../protocol/composer/send-state";
import { evaluateSendSubmissionPolicy } from "../protocol/composer/session-send-rules";
import { acceptedSendItem } from "../protocol/conversation/pending-state";
import { resetMessageEditProtocolState } from "../protocol/messages/message-edit";
import { receiptById, removeReceipt } from "../protocol/conversation/receipt-registry";
import { session as protocolSession, setSession as setProtocolSession } from "../protocol/core/state";
import {
  clearReturnedSentMessageDisplays,
  confirmSendDisplay,
  queuedMessageConfirmedItem,
  sentMessageDisplays,
  sentMessageIdentities,
  withSentMessageDisplays,
} from "../protocol/queue/sent-display";
import { queueMessageDisplayPrompt } from "../protocol/queue/state";
import { privateInputScope } from "../protocol/session/capabilities";
// 直接导入零运行时依赖的叶子辅助模块，禁止经 conversationModel.ts 聚合 barrel 导入，避免与 workspaceViewProjectors.ts 形成值循环依赖。
import {
  type PersistedDraftBaselineMeta,
  normalizePersistedDraftBaselineMeta,
  persistedDraftBaselineMetaEqual,
} from "../workspace/conversation/composerModelHelpers";
import { type MessageSendStatus, shouldShowOptimisticMessageInTranscript } from "../workspace/conversation/conversationCoreModelHelpers";
import type { SendDisposition, SendDispositionInput } from "../workspace/conversation/conversationModel";
import { type ThreadQueueMessage, type ThreadTurnItem, type ThreadTurnRecord, useThreadLiveStore } from "./threadLiveStore";

export const MAIN_RECEIPT_OWNER_KEY = "main" as const;
export const MAX_SETTLED_CONFIRMED_MESSAGES = 256;
/** Claude / AGY 明确送达未知后开放「放弃等待」的默认时长（直接引用 `protocol/composer/send-state.ts::claudeGiveUpDelayMs`） */
export const DEFAULT_ABANDONABLE_AFTER_MS: number = claudeGiveUpDelayMs;
// 按 6072e9be6 恢复（LP-0289）：旧位置 assets/harness/features/conversation/pending.js:154-176
// 待确认回执（含历史编辑与普通发送草稿）按授权域跨刷新持久化存储键前缀。
export const PENDING_RECEIPTS_STORAGE_KEY_PREFIX = "elves:pending-receipts:v1:" as const;
// 按 6072e9be6 恢复（LP-0319）：旧位置 assets/harness/features/conversation/receipt-context.js:11-36
export const LEGACY_PENDING_STORAGE_KEY = "elves-pending" as const;
export const LEGACY_GOAL_RECEIPT_STORAGE_KEY = "elves-goal-composer-recoveries" as const;

export interface PendingReceiptStorageLike {
  readonly getItem: (key: string) => string | null;
  readonly setItem: (key: string, value: string) => void;
  readonly removeItem?: (key: string) => void;
  readonly length?: number;
  readonly key?: (index: number) => string | null;
}

export type ReceiptOwnerKey = typeof MAIN_RECEIPT_OWNER_KEY | `side:${string}` | (string & {});
export type PendingReceiptState = "sending" | "queued" | "unknown" | "failed";

export interface PendingReceiptDraftSnapshot {
  readonly text: string;
  readonly fileMentions?: readonly unknown[];
  readonly skills?: readonly unknown[];
  readonly inlineQuotes?: readonly unknown[];
  readonly quotes?: readonly unknown[];
  readonly attachments?: readonly unknown[];
  readonly goalMode?: boolean | null;
  readonly scheduledAtMs?: number | null;
}

export interface PendingReceiptEditPayload {
  readonly threadId: string;
  readonly turnId: string;
  readonly messageId: string;
  readonly clientUserMessageId: string;
  readonly historyHead?: string;
}

export interface PendingReceiptEntry {
  readonly clientMessageId: string;
  readonly createdAt: number;
  readonly state: PendingReceiptState;
  /** 仅在明确 unknown 态且适用放弃等待倒计时时有效；正常在途不以计时作为送达证据 */
  readonly abandonableAfterMs: number | null;
  readonly error: string | null;
  readonly receiptId?: string | null;
  readonly threadId?: string | null;
  readonly action?: string;
  readonly receiptMissing?: boolean;
  readonly invalid?: boolean;
  readonly recoveryUnavailable?: boolean;
  readonly agySending?: boolean;
  // 按 6072e9be6 恢复（LP-0289）：旧位置 assets/harness/features/conversation/pending.js:135-144
  readonly draft?: PendingReceiptDraftSnapshot | null;
  readonly editPayload?: PendingReceiptEditPayload | null;
  readonly scope?: string | null;
  // 按 6072e9be6 恢复（LP-0319）：旧位置 11-compaction-fork-scheduled.case.mjs:2036,2838
  readonly projectId?: string | null;
  readonly instanceId?: string | null;
  readonly sourceThreadId?: string | null;
  readonly turnId?: string | null;
  // 按 6072e9be6 恢复（LP-0492 / LP-0568 / LP-0570 / LP-0571）：旧位置 assets/harness/features/conversation/pending.js:116-166
  readonly recoveryRef?: string | null;
  readonly deviceId?: string | null;
  readonly selectionToken?: string | null;
  readonly operationScope?: string | null;
  readonly messageId?: string | null;
  readonly editId?: string | null;
  readonly returnDraft?: boolean;
  readonly goalMode?: boolean;
  readonly backend?: string | null;
  readonly preSendDraftBaseline?: PersistedDraftBaselineMeta | null;
}

export interface PendingReceiptInput {
  readonly clientMessageId: string;
  readonly createdAt?: number;
  readonly state: PendingReceiptState;
  readonly abandonableAfterMs?: number | null;
  readonly error?: string | null;
  readonly receiptId?: string | null;
  readonly threadId?: string | null;
  readonly action?: string;
  readonly receiptMissing?: boolean;
  readonly invalid?: boolean;
  readonly recoveryUnavailable?: boolean;
  readonly agySending?: boolean;
  readonly draft?: PendingReceiptDraftSnapshot | null;
  readonly editPayload?: PendingReceiptEditPayload | null;
  readonly scope?: string | null;
  readonly projectId?: string | null;
  readonly instanceId?: string | null;
  readonly sourceThreadId?: string | null;
  readonly turnId?: string | null;
  readonly recoveryRef?: string | null;
  readonly deviceId?: string | null;
  readonly selectionToken?: string | null;
  readonly operationScope?: string | null;
  readonly messageId?: string | null;
  readonly editId?: string | null;
  readonly returnDraft?: boolean;
  readonly goalMode?: boolean;
  readonly backend?: string | null;
  readonly preSendDraftBaseline?: PersistedDraftBaselineMeta | null;
  readonly authEpoch?: number;
}

export interface ReceiptActivityState {
  readonly busy: boolean;
  readonly stopping: boolean;
  readonly sending: boolean;
  readonly activeTurnId: string | null;
  readonly sendingPhase?: "sending" | "syncing";
}

export interface ReceiptTargetIdentity {
  readonly threadId?: string | null;
  readonly creating?: boolean;
  readonly projectId?: string | null;
  readonly backend?: string | null;
  readonly instanceId?: string | null;
}

export interface ReceiptActivityToken {
  readonly id: string;
  readonly ownerKey: string;
  readonly targetKey: string;
  readonly kind: "send" | "write" | "stop";
  readonly phase?: "sending" | "syncing";
  readonly authEpoch: number;
}

export interface DeferredErrorEntry {
  readonly turnId: string;
  readonly message: string;
  readonly code?: string | number | null;
  readonly threadId?: string | null;
  readonly createdAt: number;
}

export interface DeferredErrorInput {
  readonly turnId: string;
  readonly message: string;
  readonly code?: string | number | null;
  readonly threadId?: string | null;
  readonly createdAt?: number;
  readonly authEpoch?: number;
}

export type ProtocolApprovalKind = "command" | "file" | "network" | "permission" | "mcp" | "native_dialog" | "unknown";
export type ProtocolQuestionKind = "question" | "async_question" | "elicitation";

export interface RawProtocolRequest {
  readonly id: string | number;
  readonly method: string;
  readonly params?: Readonly<Record<string, unknown>> | null;
  readonly threadId?: string | null;
  readonly status?: "pending" | "submitting" | "confirming";
}

export interface ReceiptApprovalEntry {
  readonly id: string;
  readonly method: string;
  readonly kind: ProtocolApprovalKind;
  readonly threadId: string | null;
  readonly isElicitation: boolean;
  readonly status: "pending" | "submitting" | "confirming";
  readonly serverName?: string | null;
  readonly params: Readonly<Record<string, unknown>> | null;
  readonly arrivalIndex?: number;
}

export interface ReceiptQuestionEntry {
  readonly id: string;
  readonly method: string;
  readonly kind: ProtocolQuestionKind;
  readonly threadId: string | null;
  readonly isAsync: boolean;
  readonly isElicitation: boolean;
  readonly mode?: string | null;
  readonly serverName?: string | null;
  readonly status: "pending" | "submitting" | "confirming";
  readonly params: Readonly<Record<string, unknown>> | null;
  readonly arrivalIndex?: number;
}

export interface RequestPartitionVersion {
  readonly epoch: string;
  readonly revision: number;
}

export interface ConfirmedMessageRecord {
  readonly clientMessageId: string;
  readonly threadId?: string | null;
  readonly turnId?: string | null;
  readonly messageId?: string | null;
  readonly nativeId?: string | null;
  /** 正文准入守卫：仅 "confirmed" | "native_received"（或未传 status 且 confirmed !== false）允许进入正文 */
  readonly status?: MessageSendStatus;
  readonly confirmed?: boolean;
  readonly text?: string;
  readonly content?: readonly unknown[];
  readonly item?: ThreadTurnItem;
  readonly confirmationOrder?: number;
  readonly sentAtMs?: number;
  readonly pendingSteering?: boolean;
  readonly nativeMatched?: boolean;
  readonly nativeTurnTerminal?: boolean;
  readonly nativeTurnSeq?: number | null;
  readonly settled?: boolean;
}

export interface ReconcileConfirmedMessagesOptions {
  /** 仅编辑回退、会话删除等显式操作允许移除已确认展示消息（匹配 clientMessageId / messageId / nativeId / id） */
  readonly explicitRemovalIds?: ReadonlyArray<string> | ReadonlySet<string>;
  /** 后端权威全量轮次顺序（AGY / Claude）：已被原生接替且滚出窗口的旧轮不再孤立补插提问（对齐 AGY-010） */
  readonly knownTurnIds?: ReadonlyArray<string> | ReadonlySet<string> | null;
  /** 当前窗口是否存在尚未加载的更早历史轮次（用于无全量 knownTurnIds 的分页后端识别已滑出窗口上方的旧已接替轮次） */
  readonly hasOlder?: boolean;
  /** 按 6072e9be6 恢复（LP-0065）：按目标会话隔离已确认展示池，切到其他会话时不串显原会话引导正文 */
  readonly threadId?: string | null;
}

export interface ReconcileConfirmedMessagesResult {
  readonly turns: readonly ThreadTurnRecord[];
  readonly matchedClientMessageIds: readonly string[];
  readonly preservedClientMessageIds: readonly string[];
  readonly rejectedUnconfirmedIds: readonly string[];
  readonly removedIds: readonly string[];
  readonly updatedRecords?: readonly ConfirmedMessageRecord[];
  readonly recordsChanged?: boolean;
}

export interface IngestRequestsOptions {
  readonly partition?: "all" | "blocking" | "async";
  readonly threadId?: string | null;
  readonly requestsEpoch?: string | null;
  readonly requestsRevision?: number | null;
  readonly authEpoch?: number;
  /** 按 6072e9be6 恢复（LP-0234）：读取发起前采集的线程请求代次，用于识别迟到旧读并阻止复活已答问题 */
  readonly readGeneration?: number | null;
  /** 按 6072e9be6 恢复（LP-0238）：显式 requestsKnown === false 时跳过请求覆写，不抹除共存异步提问 */
  readonly requestsKnown?: boolean;
}

export interface ThreadRequestTracker {
  readonly generation: number;
  readonly completedIds: readonly string[];
  readonly epoch: string | null;
  // 按 6072e9be6 恢复（LP-0235）：旧位置 assets/harness/features/approval-requests.js:46-116
  // 主会话与侧边会话按 threadId 共享请求快照版本与已退役 epoch，防止旧版本快照在不同面板复活已处理请求。
  readonly revision: number | null;
  readonly retiredEpochs: readonly string[];
  // 按 6072e9be6 恢复（LP-0229）：旧位置 assets/harness/features/approval-requests.js:45-64,100-102,128-143
  // 记录最近一次权威快照确认存活的异步问题 ID 与单调序号，供 approvalController 自动清理已消失问题的本地回执锁与草稿。
  readonly authoritativeAsyncQuestionIds?: readonly string[] | null;
  readonly asyncSnapshotSeq?: number;
}

export interface ResolveRequestOptions {
  readonly threadId?: string | null;
  readonly authEpoch?: number;
}

export interface SetApprovalsAndQuestionsInput {
  readonly approvals?: readonly ReceiptApprovalEntry[];
  readonly questions?: readonly ReceiptQuestionEntry[];
  readonly requestsEpoch?: string | null;
  readonly requestsRevision?: number | null;
  readonly authEpoch?: number;
}

export interface ReceiptOwnerSlice {
  readonly ownerKey: string;
  readonly activities: ReceiptActivityState;
  /** UI-026：直接通过 setActivity 写入面板活动态时绑定的目标键（如会话键或新建草稿键），防止跨会话/新建页回退泄漏。 */
  readonly activityTargetKey?: string | null;
  readonly deferredErrors: readonly DeferredErrorEntry[];
  readonly approvals: readonly ReceiptApprovalEntry[];
  readonly questions: readonly ReceiptQuestionEntry[];
  readonly confirmedMessages: readonly ConfirmedMessageRecord[];
  readonly blockingRequestsVersion: RequestPartitionVersion | null;
  readonly retiredRequestEpochs: readonly string[];
}

/** 视图层派生投影类型：显式携带当前目标隔离解析后的 pending，与 Store 内不含单槽 .pending 的 ReceiptOwnerSlice 严格区分。 */
export interface ReceiptTargetViewSlice extends ReceiptOwnerSlice {
  readonly pending: PendingReceiptEntry | null;
}

/** 构造视图层当前目标隔离投影：与 Store 内不含单槽 .pending 的 ReceiptOwnerSlice 严格区分。 */
export function buildReceiptTargetViewSlice(params: {
  readonly ownerKey: ReceiptOwnerKey;
  readonly rawOwner: ReceiptOwnerSlice | undefined;
  readonly pending: PendingReceiptEntry | null;
  readonly activities: ReceiptActivityState;
  readonly approvals?: readonly ReceiptApprovalEntry[];
  readonly questions?: readonly ReceiptQuestionEntry[];
  readonly confirmedMessages?: readonly ConfirmedMessageRecord[];
}): ReceiptTargetViewSlice | undefined {
  const { ownerKey, rawOwner, pending, activities, approvals, questions, confirmedMessages } = params;
  if (rawOwner) {
    return {
      ...rawOwner,
      pending,
      activities,
      ...(approvals !== undefined ? { approvals } : {}),
      ...(questions !== undefined ? { questions } : {}),
      ...(confirmedMessages !== undefined ? { confirmedMessages } : {}),
    };
  }
  if (pending || activities.busy || activities.sending || activities.stopping) {
    return {
      ownerKey,
      pending,
      activities,
      deferredErrors: EMPTY_DEFERRED_ERRORS,
      approvals: EMPTY_APPROVALS,
      questions: EMPTY_QUESTIONS,
      confirmedMessages: EMPTY_CONFIRMED_MESSAGES,
      blockingRequestsVersion: null,
      retiredRequestEpochs: EMPTY_RETIRED_REQUEST_EPOCHS,
    };
  }
  return undefined;
}

export interface PendingTargetEntry {
  readonly ownerKey: ReceiptOwnerKey;
  readonly targetKey: string;
  readonly entry: PendingReceiptEntry;
}

export interface ReceiptStoreOptions {
  readonly now?: () => number;
  readonly initialAuthEpoch?: number;
  readonly storage?: PendingReceiptStorageLike | null;
  readonly scope?: string;
  readonly getLiveThreadMap?: () => Readonly<Record<string, unknown>>;
}

export interface ReceiptStoreState {
  readonly authEpoch: number;
  readonly persistenceScope: string;
  readonly owners: Readonly<Record<string, ReceiptOwnerSlice>>;
  // 按 6072e9be6 恢复（LP-0258）：旧位置 assets/harness/features/conversation/receipt-context.js:45-216
  // 主面板按当前会话/新建目标隔离并发写活动与待确认回执，防止跨会话切页串显发送态或互相覆盖。
  readonly targetActivities: Readonly<Record<string, readonly ReceiptActivityToken[]>>;
  readonly manualTargetActivities: Readonly<Record<string, ReceiptActivityState>>;
  readonly pendingsByTarget: Readonly<Record<string, PendingReceiptEntry>>;
  // 按 6072e9be6 恢复（LP-0227 / LP-0234）：按 threadId 追踪提前结案的 completedIds 与单调代次 generation（随授权变更重置）。
  readonly threadRequestTrackers: Readonly<Record<string, ThreadRequestTracker>>;
  readonly setPersistenceScope: (scope: string) => void;
  readonly hydratePersistedPending: (scope?: string, options?: { readonly mainThreadId?: string | null }) => number;
  readonly setPending: (ownerKey: ReceiptOwnerKey, entry: PendingReceiptInput | null) => boolean;
  readonly updatePendingState: (
    ownerKey: ReceiptOwnerKey,
    clientMessageId: string,
    patch: Partial<Omit<PendingReceiptEntry, "clientMessageId">>,
    authEpoch?: number,
  ) => boolean;
  readonly clearPending: (ownerKey: ReceiptOwnerKey, clientMessageId?: string) => boolean;
  readonly clearPendingForTarget: (ownerKey: ReceiptOwnerKey, targetKey: string) => boolean;
  readonly listPendingEntries: (ownerKey?: ReceiptOwnerKey) => readonly PendingTargetEntry[];
  readonly setActivity: (ownerKey: ReceiptOwnerKey, patch: Partial<ReceiptActivityState>, authEpoch?: number, targetKey?: string | null) => boolean;
  readonly clearActivity: (ownerKey: ReceiptOwnerKey) => boolean;
  readonly beginTargetActivity: (ownerKey: ReceiptOwnerKey, targetKey: string, kind?: "send" | "write" | "stop", authEpoch?: number) => () => void;
  readonly setTargetActivityPhase: (ownerKey: ReceiptOwnerKey, targetKey: string, phase: "sending" | "syncing", authEpoch?: number) => boolean;
  readonly getActivityForTarget: (ownerKey: ReceiptOwnerKey, targetKey: string) => ReceiptActivityState;
  readonly getPendingForTarget: (ownerKey: ReceiptOwnerKey, targetKey: string) => PendingReceiptEntry | null;
  readonly getBlockingPendingForTarget: (ownerKey: ReceiptOwnerKey, targetKey: string) => PendingReceiptEntry | null;
  readonly findPendingByReceiptId: (ownerKey: ReceiptOwnerKey, receiptId: string) => PendingReceiptEntry | null;
  readonly getApprovalsForThread: (ownerKey: ReceiptOwnerKey, threadId: string) => readonly ReceiptApprovalEntry[];
  readonly getQuestionsForThread: (ownerKey: ReceiptOwnerKey, threadId: string) => readonly ReceiptQuestionEntry[];
  readonly getConfirmedMessagesForThread: (ownerKey: ReceiptOwnerKey, threadId: string) => readonly ConfirmedMessageRecord[];
  readonly clearConfirmedMessagesForThread: (ownerKey: ReceiptOwnerKey, threadId: string) => number;
  readonly pushDeferredError: (ownerKey: ReceiptOwnerKey, entry: DeferredErrorInput) => boolean;
  readonly dismissDeferredError: (ownerKey: ReceiptOwnerKey, turnId: string) => boolean;
  readonly consumeDeferredErrors: (ownerKey: ReceiptOwnerKey) => readonly DeferredErrorEntry[];
  // 按 6072e9be6 恢复（LP-0065 / LP-0078）：按 threadId 隔离延迟错误补显，已删除/退役会话的旧错误直接丢弃不覆盖成功提示。
  readonly consumeDeferredErrorsForThread: (
    ownerKey: ReceiptOwnerKey,
    threadId: string,
    options?: { readonly isRetired?: (threadId: string) => boolean },
  ) => readonly DeferredErrorEntry[];
  readonly discardDeferredErrorsForThread: (threadId: string) => number;
  readonly clearDeferredErrors: (ownerKey: ReceiptOwnerKey) => boolean;
  readonly setApprovalsAndQuestions: (ownerKey: ReceiptOwnerKey, input: SetApprovalsAndQuestionsInput) => boolean;
  readonly ingestProtocolRequests: (ownerKey: ReceiptOwnerKey, rawRequests: readonly RawProtocolRequest[], options?: IngestRequestsOptions) => boolean;
  readonly resetOwnerRequests: (ownerKey: ReceiptOwnerKey) => boolean;
  readonly getThreadRequestGeneration: (threadId: string) => number;
  readonly recordResolvedRequest: (threadId: string, requestId: string | number, authEpoch?: number) => boolean;
  readonly resolveRequest: (ownerKey: ReceiptOwnerKey, requestId: string | number, options?: ResolveRequestOptions) => boolean;
  readonly recordConfirmedMessage: (ownerKey: ReceiptOwnerKey, record: ConfirmedMessageRecord, authEpoch?: number) => boolean;
  /** 把队列快照中已受理的消息登记进已确认展示池；已登记且有内容的不重复提交，返回是否新增或补齐 */
  readonly recordAcceptedQueueMessages: (ownerKey: ReceiptOwnerKey, threadId: string, messages: readonly ThreadQueueMessage[], authEpoch?: number) => boolean;
  /** 后端核实未生效引导退回排队区（标 paused，或轮次结束后退回队列等待自动发出）时，清除该条已退回的待生效正文占位，返回被清理的稳定身份列表。 */
  readonly clearReturnedPendingSteerings: (
    ownerKey: ReceiptOwnerKey,
    threadId: string,
    messages: readonly ThreadQueueMessage[],
    opts?: { readonly includePlainQueued?: boolean },
  ) => readonly string[];
  readonly removeConfirmedMessages: (ownerKey: ReceiptOwnerKey, ids: ReadonlyArray<string>) => number;
  readonly removeConfirmedMessagesForBranch: (
    ownerKey: ReceiptOwnerKey,
    options: {
      readonly threadId: string;
      readonly evictedTurnIds?: ReadonlyArray<string>;
      readonly messageIdentities?: ReadonlyArray<string>;
      readonly clearAllForThread?: boolean;
    },
  ) => number;
  readonly acknowledgeNativeTurns: (
    ownerKey: ReceiptOwnerKey,
    incomingTurns: readonly ThreadTurnRecord[],
    options?: ReconcileConfirmedMessagesOptions,
  ) => boolean;
  readonly settleConfirmedMessages: (ownerKey: ReceiptOwnerKey, threadId?: string | null) => number;
  readonly reconcileOwnerTurns: (
    ownerKey: ReceiptOwnerKey,
    incomingTurns: readonly ThreadTurnRecord[],
    options?: ReconcileConfirmedMessagesOptions,
  ) => ReconcileConfirmedMessagesResult;
  readonly resolveSendDisposition: (
    ownerKey: ReceiptOwnerKey,
    input: SendDispositionInput & { readonly targetKey?: string | null; readonly threadId?: string | null },
  ) => SendDisposition;
  readonly removeOwner: (ownerKey: ReceiptOwnerKey) => boolean;
  readonly purgeThreadState: (threadId: string) => boolean;
  readonly resetForAuthChange: (nextAuthEpoch?: number) => number;
}

export type ReceiptStoreHook = UseBoundStore<StoreApi<ReceiptStoreState>>;

export const IDLE_RECEIPT_ACTIVITY: ReceiptActivityState = Object.freeze({
  busy: false,
  stopping: false,
  sending: false,
  activeTurnId: null,
});

const EMPTY_DEFERRED_ERRORS: readonly DeferredErrorEntry[] = Object.freeze([]);
const EMPTY_APPROVALS: readonly ReceiptApprovalEntry[] = Object.freeze([]);
const EMPTY_QUESTIONS: readonly ReceiptQuestionEntry[] = Object.freeze([]);
const EMPTY_CONFIRMED_MESSAGES: readonly ConfirmedMessageRecord[] = Object.freeze([]);
const EMPTY_RETIRED_REQUEST_EPOCHS: readonly string[] = Object.freeze([]);

export const EMPTY_RECEIPT_OWNER_SLICE: ReceiptOwnerSlice = Object.freeze({
  ownerKey: "",
  activities: IDLE_RECEIPT_ACTIVITY,
  deferredErrors: EMPTY_DEFERRED_ERRORS,
  approvals: EMPTY_APPROVALS,
  questions: EMPTY_QUESTIONS,
  confirmedMessages: EMPTY_CONFIRMED_MESSAGES,
  blockingRequestsVersion: null,
  retiredRequestEpochs: EMPTY_RETIRED_REQUEST_EPOCHS,
});

export function sideReceiptOwnerKey(threadId: string): `side:${string}` {
  return `side:${threadId.trim()}`;
}

export function normalizeReceiptOwnerKey(ownerKey: string | null | undefined): string {
  if (typeof ownerKey !== "string") return "";
  const trimmed = ownerKey.trim();
  return trimmed.length > 0 ? trimmed : "";
}

// 按 6072e9be6 恢复（LP-0258）：旧位置 assets/harness/features/conversation/receipt-context.js:45-55
// 统一计算回执与发送活动的目标归属键：已有会话按 threadId 隔离，新建会话按 [backend, instanceId, projectId] 隔离。
export function buildReceiptTargetKey(target: ReceiptTargetIdentity | null | undefined): string {
  if (!target) return "";
  const tid = typeof target.threadId === "string" ? target.threadId.trim() : "";
  if (tid) return JSON.stringify(["thread", tid]);
  if (target.creating === true || "projectId" in target || "backend" in target || "instanceId" in target) {
    const backend = typeof target.backend === "string" && target.backend.trim() ? target.backend.trim() : "codex";
    const instanceId = typeof target.instanceId === "string" && target.instanceId.trim() ? target.instanceId.trim() : `${backend}:local`;
    const projectId = typeof target.projectId === "string" ? target.projectId.trim() : "";
    return JSON.stringify(["new", backend, instanceId, projectId]);
  }
  return "";
}

function sideOwnerThreadId(ownerKey: string): string {
  return ownerKey.startsWith("side:") ? ownerKey.slice("side:".length).trim() : "";
}

function extractThreadIdFromTargetKey(targetKey: string): string {
  if (!targetKey.startsWith("[")) return "";
  try {
    const parsed: unknown = JSON.parse(targetKey);
    if (Array.isArray(parsed) && parsed[0] === "thread" && typeof parsed[1] === "string") {
      return parsed[1].trim();
    }
  } catch {
    return "";
  }
  return "";
}

function resolveTargetKeyForOwner(ownerKey: string, rawTargetKey?: string | null): string {
  const explicit = typeof rawTargetKey === "string" ? rawTargetKey.trim() : "";
  if (explicit) return explicit;
  // 仅 side:<threadId> 允许由 ownerKey 推导默认线程目标；主面板 "main" 严禁跨目标回退或猜测。
  const sideTid = sideOwnerThreadId(ownerKey);
  return sideTid ? buildReceiptTargetKey({ threadId: sideTid }) : "";
}

function pendingEntryTargetKey(
  entry: Pick<PendingReceiptEntry, "threadId" | "action" | "backend" | "instanceId" | "projectId"> | null | undefined,
  ownerKey?: string,
): string {
  if (!entry) return "";
  const tid = typeof entry.threadId === "string" ? entry.threadId.trim() : "";
  if (tid) return buildReceiptTargetKey({ threadId: tid });
  if (entry.action === "create") {
    return buildReceiptTargetKey({
      creating: true,
      backend: entry.backend ?? "codex",
      instanceId: entry.instanceId ?? "",
      projectId: entry.projectId ?? "",
    });
  }
  const sideTid = ownerKey ? sideOwnerThreadId(ownerKey) : "";
  return sideTid ? buildReceiptTargetKey({ threadId: sideTid }) : "";
}

function makeTargetBucketKey(ownerKey: string, targetKey: string): string {
  return `${ownerKey}::${targetKey}`;
}

function parseTargetBucketKey(bucketKey: string): { readonly ownerKey: string; readonly targetKey: string } | null {
  const sep = bucketKey.indexOf("::");
  if (sep <= 0) return null;
  const ownerKey = normalizeReceiptOwnerKey(bucketKey.slice(0, sep));
  const targetKey = bucketKey.slice(sep + 2).trim();
  return ownerKey && targetKey ? { ownerKey, targetKey } : null;
}

function matchesEntryThread(entryThreadId: string | null | undefined, ownerKey: string, targetThreadId: string, allowUnscopedOnMain: boolean): boolean {
  const et = typeof entryThreadId === "string" ? entryThreadId.trim() : "";
  if (et) return et === targetThreadId;
  const sideTid = sideOwnerThreadId(ownerKey);
  if (sideTid) return sideTid === targetThreadId;
  return allowUnscopedOnMain && ownerKey === MAIN_RECEIPT_OWNER_KEY;
}

const STABLE_ACTIVITY_STATE_CACHE: Readonly<Record<string, ReceiptActivityState>> = Object.freeze({
  "000": IDLE_RECEIPT_ACTIVITY,
  "100": Object.freeze({ busy: true, stopping: false, sending: false, activeTurnId: null }),
  "010": Object.freeze({ busy: false, stopping: true, sending: false, activeTurnId: null }),
  "001": Object.freeze({ busy: false, stopping: false, sending: true, activeTurnId: null }),
  "110": Object.freeze({ busy: true, stopping: true, sending: false, activeTurnId: null }),
  "101": Object.freeze({ busy: true, stopping: false, sending: true, activeTurnId: null }),
  "011": Object.freeze({ busy: false, stopping: true, sending: true, activeTurnId: null }),
  "111": Object.freeze({ busy: true, stopping: true, sending: true, activeTurnId: null }),
});

const ACTIVE_TURN_ACTIVITY_CACHE = new Map<string, ReceiptActivityState>();

function stableActivityState(
  busy: boolean,
  stopping: boolean,
  sending: boolean,
  activeTurnId: string | null = null,
  sendingPhase?: "sending" | "syncing",
): ReceiptActivityState {
  const effectivePhase = sending && sendingPhase === "syncing" ? "syncing" : undefined;
  const key = `${busy ? "1" : "0"}${stopping ? "1" : "0"}${sending ? "1" : "0"}`;
  if (!activeTurnId && !effectivePhase) return STABLE_ACTIVITY_STATE_CACHE[key] ?? IDLE_RECEIPT_ACTIVITY;
  const fullKey = `${key}:${activeTurnId ?? ""}:${effectivePhase ?? ""}`;
  const cached = ACTIVE_TURN_ACTIVITY_CACHE.get(fullKey);
  if (cached) return cached;
  if (ACTIVE_TURN_ACTIVITY_CACHE.size >= 32) {
    const oldestKey = ACTIVE_TURN_ACTIVITY_CACHE.keys().next().value;
    if (oldestKey !== undefined) ACTIVE_TURN_ACTIVITY_CACHE.delete(oldestKey);
  }
  const next = Object.freeze({ busy, stopping, sending, activeTurnId, ...(effectivePhase ? { sendingPhase: effectivePhase } : {}) });
  ACTIVE_TURN_ACTIVITY_CACHE.set(fullKey, next);
  return next;
}

function reduceActivityTokens(tokens: Iterable<ReceiptActivityToken>): {
  readonly busy: boolean;
  readonly stopping: boolean;
  readonly sending: boolean;
  readonly sendingPhase: "sending" | "syncing" | undefined;
} {
  let busy = false;
  let stopping = false;
  let sending = false;
  let hasSendingToken = false;
  let hasSyncingToken = false;
  for (const token of tokens) {
    if (token.kind === "stop") stopping = true;
    else busy = true;
    if (token.kind === "send") {
      sending = true;
      if (token.phase === "syncing") hasSyncingToken = true;
      else hasSendingToken = true;
    }
  }
  const sendingPhase = sending && hasSyncingToken && !hasSendingToken ? "syncing" : undefined;
  return { busy, stopping, sending, sendingPhase };
}

/**
 * 判定待确认回执记录是否属于可沿用普通失败恢复入口的输入记录（send / create / editMessage 且携带草稿）。
 * 按 6072e9be6 恢复（LP-0289）：旧位置 assets/harness/features/composer/draft-restore.js::ordinaryInputRecord
 */
export function isOrdinaryInputPendingRecord(entry: PendingReceiptEntry | null | undefined): boolean {
  if (!entry?.draft) return false;
  return entry.action === "send" || entry.action === "create" || entry.action === "editMessage";
}

/**
 * 判定待确认回执是否已达到允许人工「放弃等待」的条件：
 * 用户要求：协议规则以旧模块为准，无条件委托 `protocol/composer/send-state.ts::pendingFeedbackReady` 判定。
 */
export function isPendingReceiptAbandonable(entry: PendingReceiptEntry | null | undefined, nowMs: number = Date.now()): boolean {
  if (!entry) return false;
  if (
    !pendingFeedbackReady({
      id: entry.receiptId ?? entry.clientMessageId,
      action: entry.action ?? "send",
      receiptState: entry.state,
      invalid: entry.invalid,
      receiptMissing: entry.receiptMissing,
      recoveryUnavailable: entry.recoveryUnavailable,
    })
  ) {
    return false;
  }
  if (entry.abandonableAfterMs === null || !Number.isFinite(entry.abandonableAfterMs) || entry.abandonableAfterMs < 0) return false;
  return nowMs - entry.createdAt >= entry.abandonableAfterMs;
}

/**
 * 发送路由判定：直接委托 `protocol/composer/session-send-rules.ts::evaluateSendSubmissionPolicy`（原样迁移自 6072e9be6 session-send-controller.js），
 * 严守 AGENTS.md 远程发送约束：仅明确确认当前会话正在执行且非本次启动占位时入队，空闲/未知/旧队列残留一律直发。
 */
export function decideReceiptSendDisposition(input: SendDispositionInput): SendDisposition {
  const ownToken = typeof input.pendingLaunchToken === "string" ? input.pendingLaunchToken.trim() : "";
  const activeToken = typeof input.activeLaunchToken === "string" ? input.activeLaunchToken.trim() : "";
  const isOwnPending = input.isOwnPendingLaunch === true || Boolean(ownToken && (!activeToken || activeToken === ownToken));
  const wasActiveOnSend = input.confirmedRunning === true && !isOwnPending;
  const policy = evaluateSendSubmissionPolicy({
    wasCreating: false,
    goalMode: false,
    scheduledAt: null,
    backend: "codex",
    compacting: false,
    wasActiveOnSend,
    supportsSteerNow: false,
    sessionSendModeCapability: false,
    configuredSendMode: "queue",
  });
  return policy.willQueueSubmission ? "enqueue" : "direct";
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

/**
 * 将宿主原始待处理请求数组分流为 approvals 与 questions（完整涵盖命令/文件/权限审批、阻塞/异步提问及 MCP Elicitation 请求）。
 */
export function classifyProtocolRequests(
  rawRequests: readonly RawProtocolRequest[],
  defaultThreadId: string | null = null,
): {
  readonly approvals: readonly ReceiptApprovalEntry[];
  readonly questions: readonly ReceiptQuestionEntry[];
} {
  const approvals: ReceiptApprovalEntry[] = [];
  const questions: ReceiptQuestionEntry[] = [];
  const seenIds = new Set<string>();
  let orderCounter = 0;

  for (const request of rawRequests) {
    if (!request || typeof request.method !== "string" || !request.method) continue;
    const id = String(request.id ?? "").trim();
    if (!id || seenIds.has(id)) continue;
    seenIds.add(id);
    const arrivalIndex = orderCounter++;

    const params = isPlainRecord(request.params) ? request.params : null;
    const threadId = typeof request.threadId === "string" && request.threadId ? request.threadId : defaultThreadId;
    const status = request.status ?? "pending";
    const serverName = typeof params?.serverName === "string" ? params.serverName : null;

    if (request.method === "item/tool/requestUserInput" || request.method === "remote/requestUserInputAsync") {
      const isAsync = request.method === "remote/requestUserInputAsync";
      // Antigravity 原生结构化表单（params.nativeForm === true）复用 item/tool/requestUserInput 方法名，
      // 须按 elicitation 表单卡片渲染并通过原 RPC 提交 { action: "accept"|"decline"|"cancel", content }。
      const isNativeForm = !isAsync && params?.nativeForm === true;
      questions.push({
        id,
        method: request.method,
        kind: isNativeForm ? "elicitation" : isAsync ? "async_question" : "question",
        threadId,
        isAsync,
        isElicitation: isNativeForm,
        mode: isNativeForm ? "form" : null,
        serverName,
        status,
        params,
        arrivalIndex,
      });
      continue;
    }

    if (request.method === "mcpServer/elicitation/request") {
      // 直接委托 `protocol/approval-state.ts::mcpToolApprovalPresentation` 判定 MCP 工具审批与普通表单提问。
      if (Boolean(mcpToolApprovalPresentation(params ?? {}))) {
        approvals.push({
          id,
          method: request.method,
          kind: "mcp",
          threadId,
          isElicitation: true,
          status,
          serverName,
          params,
          arrivalIndex,
        });
      } else {
        questions.push({
          id,
          method: request.method,
          kind: "elicitation",
          threadId,
          isAsync: false,
          isElicitation: true,
          mode: typeof params?.mode === "string" ? params.mode : null,
          serverName,
          status,
          params,
          arrivalIndex,
        });
      }
      continue;
    }

    let kind: ProtocolApprovalKind = "unknown";
    const explicitCategory = typeof params?.approvalCategory === "string" ? params.approvalCategory : "";
    if (params && isPlainRecord(params.nativeDialog)) kind = "native_dialog";
    else if (
      explicitCategory === "command" ||
      explicitCategory === "file" ||
      explicitCategory === "network" ||
      explicitCategory === "mcp" ||
      explicitCategory === "permission"
    ) {
      kind = explicitCategory;
    } else if (request.method === "item/commandExecution/requestApproval") {
      kind = params && isPlainRecord(params.networkApprovalContext) ? "network" : "command";
    } else if (request.method === "item/fileChange/requestApproval") kind = "file";
    else if (request.method === "item/permissions/requestApproval") kind = "permission";

    approvals.push({
      id,
      method: request.method,
      kind,
      threadId,
      isElicitation: false,
      status,
      serverName,
      params,
      arrivalIndex,
    });
  }

  return { approvals, questions };
}

/* ---------- 已发送消息防消失守卫（委托 protocol/queue/sent-display.ts 真源） ---------- */

function toNormalizedIdSet(ids?: ReadonlyArray<string> | ReadonlySet<string> | null): Set<string> {
  const result = new Set<string>();
  if (!ids) return result;
  for (const id of ids) {
    if (typeof id === "string" && id.trim()) {
      result.add(id.trim());
    }
  }
  return result;
}

function collectTurnItemIdentities(item: ThreadTurnItem | null | undefined): string[] {
  if (!item || typeof item !== "object") return [];
  // 协议规则以旧模块为准：以 `protocol/queue/sent-display.ts::sentMessageIdentities` 为基础，仅补齐 Store 契约别名字段。
  const base = sentMessageIdentities(item) as string[];
  const extra = [item.clientMessageId, item.serverUserMessageId, item.nativeId];
  const identities = [...base];
  for (const value of extra) {
    if (typeof value === "string" && value.trim() && !identities.includes(value.trim())) {
      identities.push(value.trim());
    }
  }
  return identities;
}

function collectConfirmedRecordIdentities(record: ConfirmedMessageRecord): string[] {
  const identities: string[] = [];
  const push = (value: unknown) => {
    if (typeof value === "string" && value.trim() && !identities.includes(value.trim())) {
      identities.push(value.trim());
    }
  };
  push(record.clientMessageId);
  push(record.messageId);
  push(record.nativeId);
  if (record.item) {
    for (const id of collectTurnItemIdentities(record.item)) push(id);
  }
  return identities;
}

/**
 * 判定队列消息是否属于“暂停/退回排队区或待核对”态（非 accepted 且显式 paused、manualPaused、带 pausedReason 或 outcome-unknown/awaitingReceipt）。
 * 退回排队区的消息严禁在排队区被隐藏，同时用于触发清除未生效的 pendingSteering 正文占位。
 */
export function isReturnedPausedQueueMessage(message: ThreadQueueMessage | null | undefined): boolean {
  if (!message || typeof message !== "object") return false;
  if (message.remoteDeliveryState === "accepted") return false;
  const rec = message as Record<string, unknown>;
  const pausedReason = typeof rec.pausedReason === "string" ? rec.pausedReason.trim() : "";
  const submission = rec.submission && typeof rec.submission === "object" ? (rec.submission as Record<string, unknown>) : null;
  const isOutcomeUnknown = rec.remoteDeliveryState === "outcome-unknown" || submission?.status === "outcome-unknown" || rec.awaitingReceipt === true;
  return rec.paused === true || rec.manualPaused === true || pausedReason.length > 0 || isOutcomeUnknown;
}

/**
 * 用户要求（2026-12-23）：Claude 引导取得受理证据（accepted）后立即从排队区移除并由正文展示，不等 CLI 真正读到。
 * 阶段 0.6-4（P12）：同时覆盖 AGY/Codex 引导推送或回执先于队列变更到达的窗口，使排队行消失与正文出现在同一次状态更新内完成：
 * - 压缩项、已暂停退回项及 outcome-unknown 待核对项绝不隐藏；
 * - 其余排队项只要按稳定身份在当前会话已确认展示池中命中且有可展示内容，即在同一次状态更新中隐藏。
 */
export function isQueueMessageInTranscript(
  records: readonly ConfirmedMessageRecord[] | null | undefined,
  threadId: string | null | undefined,
  message: ThreadQueueMessage,
): boolean {
  if (!message || !records?.length) return false;
  const rec = message as Record<string, unknown>;
  if (rec.action === "compact") return false;
  if (isReturnedPausedQueueMessage(message)) return false;
  const submission = rec.submission && typeof rec.submission === "object" ? (rec.submission as Record<string, unknown>) : null;
  if (submission?.status === "outcome-unknown" || rec.awaitingReceipt === true) return false;
  const identities: readonly string[] = sentMessageIdentities(message);
  if (identities.length === 0) return false;
  return records.some(
    record =>
      (!threadId || !record.threadId || record.threadId === threadId) &&
      Boolean(record.item || record.content?.length || record.text || record.nativeMatched) &&
      collectConfirmedRecordIdentities(record).some(id => identities.includes(id)),
  );
}

function isConfirmedRecordAllowedInTranscript(record: ConfirmedMessageRecord): boolean {
  if (!record || typeof record.clientMessageId !== "string" || !record.clientMessageId.trim()) {
    return false;
  }
  if (record.status !== undefined) {
    return shouldShowOptimisticMessageInTranscript(record.status);
  }
  return record.confirmed !== false;
}

function promoteConfirmedRecordItem(item: ThreadTurnItem | undefined): ThreadTurnItem | undefined {
  if (!item) return undefined;
  const hasPendingSteering = Object.hasOwn(item, "pendingSteering") && item.pendingSteering !== undefined;
  const needsPendingInputFalse = item.remotePendingInput !== false;
  if (!hasPendingSteering && !needsPendingInputFalse) return item;
  const { pendingSteering: _dropPendingSteering, ...rest } = item;
  return {
    ...rest,
    remotePendingInput: false,
  };
}

function hasNonEmptyArray(value: unknown): value is readonly unknown[] {
  return Array.isArray(value) && value.length > 0;
}

function readValidSentAtMs(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : undefined;
}

function pickMissingRichItemFields(baseRec: Record<string, unknown>, fallbackRec: Record<string, unknown>, fallbackSentAtMs?: number): Record<string, unknown> {
  const quoteFields =
    !hasNonEmptyArray(baseRec.quotedReferences) && hasNonEmptyArray(fallbackRec.quotedReferences)
      ? {
          quotedReferences: fallbackRec.quotedReferences,
          quotePromptText:
            typeof baseRec.quotePromptText === "string" && baseRec.quotePromptText
              ? baseRec.quotePromptText
              : typeof fallbackRec.quotePromptText === "string"
                ? fallbackRec.quotePromptText
                : "",
        }
      : typeof baseRec.quotePromptText !== "string" && typeof fallbackRec.quotePromptText === "string"
        ? { quotePromptText: fallbackRec.quotePromptText }
        : {};
  const resolvedSentAtMs = fallbackSentAtMs ?? readValidSentAtMs(fallbackRec.sentAtMs);
  return {
    ...(!hasNonEmptyArray(baseRec.remoteImages) && hasNonEmptyArray(fallbackRec.remoteImages) ? { remoteImages: fallbackRec.remoteImages } : {}),
    ...(!hasNonEmptyArray(baseRec.remoteVideos) && hasNonEmptyArray(fallbackRec.remoteVideos) ? { remoteVideos: fallbackRec.remoteVideos } : {}),
    // 对齐 sent-display.ts:387 与后端显式清空契约：仅当基底省略 fileAttachments 字段时回填旧附件，显式 [] 绝不复活脏附件
    ...(!Object.hasOwn(baseRec, "fileAttachments") && hasNonEmptyArray(fallbackRec.fileAttachments) ? { fileAttachments: fallbackRec.fileAttachments } : {}),
    ...quoteFields,
    ...(!hasNonEmptyArray(baseRec.quotes) && hasNonEmptyArray(fallbackRec.quotes) ? { quotes: fallbackRec.quotes } : {}),
    ...(!hasNonEmptyArray(baseRec.skills) && hasNonEmptyArray(fallbackRec.skills) ? { skills: fallbackRec.skills } : {}),
    ...(readValidSentAtMs(baseRec.sentAtMs) === undefined && resolvedSentAtMs !== undefined ? { sentAtMs: resolvedSentAtMs } : {}),
  };
}

// 回归（Helium R-1）：前置剥离旧合成桥接项后，若当前确认记录为瘦记录（直发仅存 text/content、编辑仅存 text 或兜底空字段），
// 需无损补回原桥接项上的图片等非文本 content、附件、引用胶囊与技能字段，且绝不复制 remoteConfirmedBridgeItem / pendingSteering。
function mergeStrippedBridgeItemFallback(baseItem: ThreadTurnItem, strippedItem: ThreadTurnItem): ThreadTurnItem {
  const baseRec = baseItem as Record<string, unknown>;
  const strippedRec = strippedItem as Record<string, unknown>;
  const baseContent = Array.isArray(baseItem.content) ? baseItem.content : [];
  const strippedContent = Array.isArray(strippedItem.content) ? strippedItem.content : [];
  let nextContent: readonly unknown[] | undefined;
  if (baseContent.length === 0 && strippedContent.length > 0) {
    nextContent = strippedContent;
  } else if (baseContent.length > 0 && !baseContent.some(part => part && typeof part === "object" && (part as { type?: unknown }).type !== "text")) {
    const strippedNonText = strippedContent.filter(part => part && typeof part === "object" && (part as { type?: unknown }).type !== "text");
    if (strippedNonText.length > 0) {
      nextContent = [...baseContent, ...strippedNonText];
    }
  }
  const richFallback = pickMissingRichItemFields(baseRec, strippedRec);
  const strippedText = typeof strippedRec.text === "string" && strippedRec.text.length > 0 ? strippedRec.text : null;
  const needsTextFallback = baseContent.length === 0 && (typeof baseRec.text !== "string" || !baseRec.text) && strippedText !== null;
  if (!nextContent && !needsTextFallback && Object.keys(richFallback).length === 0) {
    return baseItem;
  }
  return {
    ...baseItem,
    ...richFallback,
    ...(nextContent ? { content: nextContent } : {}),
    ...(needsTextFallback ? { text: strippedText } : {}),
  };
}

// MUST-R2-1：互补合并原生正式身份与迟到/既有富字段，防止 SSE 裸 userMessage 先晋升后丢弃附件、引用胶囊、技能或时间戳
function mergeConfirmedRecordItems(params: {
  readonly existingRecord: ConfirmedMessageRecord | undefined;
  readonly incomingRecord: ConfirmedMessageRecord;
  readonly alreadyNativeMatched: boolean;
}): ThreadTurnItem | undefined {
  const { existingRecord, incomingRecord, alreadyNativeMatched } = params;
  const existingItem = existingRecord?.item;
  const incomingItem = incomingRecord.item;
  const useExistingNativeAsBase = Boolean(alreadyNativeMatched && existingRecord?.nativeMatched === true && existingItem);
  const baseItem = useExistingNativeAsBase ? existingItem : (incomingItem ?? existingItem);
  const otherItem = useExistingNativeAsBase ? incomingItem : existingItem;
  if (!baseItem) return undefined;

  const baseRec = baseItem as Record<string, unknown>;
  const otherRec = (otherItem ?? {}) as Record<string, unknown>;
  const fallbackContent = hasNonEmptyArray(otherRec.content)
    ? otherRec.content
    : hasNonEmptyArray(incomingRecord.content)
      ? incomingRecord.content
      : hasNonEmptyArray(existingRecord?.content)
        ? existingRecord.content
        : undefined;
  const fallbackSentAtMs = readValidSentAtMs(otherRec.sentAtMs) ?? readValidSentAtMs(incomingRecord.sentAtMs) ?? readValidSentAtMs(existingRecord?.sentAtMs);

  const merged: ThreadTurnItem = {
    ...baseItem,
    ...(!hasNonEmptyArray(baseRec.content) && fallbackContent ? { content: fallbackContent } : {}),
    ...pickMissingRichItemFields(baseRec, otherRec, fallbackSentAtMs),
  };
  return alreadyNativeMatched ? promoteConfirmedRecordItem(merged) : merged;
}

export interface ReconciledTurnsStamp {
  readonly confirmedRef: readonly ConfirmedMessageRecord[];
  readonly scopedConfirmed: readonly ConfirmedMessageRecord[];
  readonly threadId: string | null;
  readonly hasOlder: boolean;
  readonly knownTurnIds: readonly string[] | null;
}

const reconciledTurnsCache = new WeakMap<readonly ThreadTurnRecord[], ReconciledTurnsStamp>();

function hasExplicitRemovalIds(ids: readonly string[] | ReadonlySet<string> | null | undefined): boolean {
  if (!ids) return false;
  if ("size" in ids) return ids.size > 0;
  return ids.length > 0;
}

function normalizeKnownTurnIdsList(ids: ReadonlyArray<string> | ReadonlySet<string> | null | undefined): readonly string[] | null {
  if (!ids) return null;
  const arr = Array.isArray(ids) ? ids : [...ids];
  return arr.length > 0 ? arr : null;
}

function sameKnownTurnIds(a: readonly string[] | null, b: ReadonlyArray<string> | ReadonlySet<string> | null | undefined): boolean {
  const normalizedB = normalizeKnownTurnIdsList(b);
  if (a === normalizedB) return true;
  if (!a || !normalizedB || a.length !== normalizedB.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== normalizedB[i]) return false;
  }
  return true;
}

function scopeConfirmedRecordsForThread(records: readonly ConfirmedMessageRecord[], threadId: string | null): readonly ConfirmedMessageRecord[] {
  const normalizedThreadId = typeof threadId === "string" && threadId.trim() ? threadId.trim() : null;
  if (!normalizedThreadId || records.length === 0) return records;
  let allMatch = true;
  for (let i = 0; i < records.length; i += 1) {
    const rec = records[i];
    const recTid = typeof rec?.threadId === "string" ? rec.threadId.trim() : "";
    if (rec && recTid && recTid !== normalizedThreadId) {
      allMatch = false;
      break;
    }
  }
  if (allMatch) return records;
  const matched: ConfirmedMessageRecord[] = [];
  for (let i = 0; i < records.length; i += 1) {
    const rec = records[i];
    const recTid = typeof rec?.threadId === "string" ? rec.threadId.trim() : "";
    if (rec && (!recTid || recTid === normalizedThreadId)) matched.push(rec);
  }
  return matched;
}

function sameConfirmedRecordRefs(a: readonly ConfirmedMessageRecord[], b: readonly ConfirmedMessageRecord[]): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

export function isReconciledTurnsReusable(
  turns: readonly ThreadTurnRecord[],
  confirmed: readonly ConfirmedMessageRecord[] | undefined,
  options?: {
    readonly threadId?: string | null;
    readonly hasOlder?: boolean;
    readonly knownTurnIds?: ReadonlyArray<string> | ReadonlySet<string> | null;
    readonly explicitRemovalIds?: readonly string[] | ReadonlySet<string>;
  },
): boolean {
  if (!confirmed || confirmed.length === 0 || hasExplicitRemovalIds(options?.explicitRemovalIds)) {
    return false;
  }
  const stamp = reconciledTurnsCache.get(turns);
  if (!stamp || stamp.scopedConfirmed.length === 0) return false;
  const normalizedThreadId = typeof options?.threadId === "string" && options.threadId.trim() ? options.threadId.trim() : null;
  if (
    stamp.threadId !== normalizedThreadId ||
    stamp.hasOlder !== (options?.hasOlder === true) ||
    !sameKnownTurnIds(stamp.knownTurnIds, options?.knownTurnIds)
  ) {
    return false;
  }
  if (stamp.confirmedRef === confirmed) return true;
  return sameConfirmedRecordRefs(stamp.scopedConfirmed, scopeConfirmedRecordsForThread(confirmed, normalizedThreadId));
}

/**
 * 裁剪已离开实时驻留池且完全落定的历史确认回执（上限 `MAX_SETTLED_CONFIRMED_MESSAGES = 256`）：
 * 100% 保留所有未落定/未原生匹配/待生效引导记录及当前仍在 `threadLiveStore.byThreadId` 内的会话记录，
 * 仅按 `confirmationOrder` 升序裁剪超出上限的最旧已落定历史项。
 */
function pruneSettledConfirmedMessages(
  records: readonly ConfirmedMessageRecord[],
  liveByThreadId: Readonly<Record<string, unknown>>,
  maxSettled = MAX_SETTLED_CONFIRMED_MESSAGES,
  protectedThreadId?: string | null,
): readonly ConfirmedMessageRecord[] {
  if (records.length <= maxSettled) return records;
  const protectedTid = typeof protectedThreadId === "string" && protectedThreadId.trim() ? protectedThreadId.trim() : null;
  const prunable: Array<{ readonly index: number; readonly order: number }> = [];
  for (let i = 0; i < records.length; i += 1) {
    const record = records[i];
    if (!record) continue;
    if (record.settled !== true || record.nativeMatched !== true || record.pendingSteering === true || record.item?.pendingSteering === true) {
      continue;
    }
    const tid = typeof record.threadId === "string" ? record.threadId.trim() : "";
    if (tid && (tid === protectedTid || Object.hasOwn(liveByThreadId, tid))) continue;
    const order =
      typeof record.confirmationOrder === "number" && Number.isFinite(record.confirmationOrder) ? record.confirmationOrder : Number.NEGATIVE_INFINITY;
    prunable.push({ index: i, order });
  }
  if (prunable.length <= maxSettled) return records;
  const excess = prunable.length - maxSettled;
  prunable.sort((a, b) => a.order - b.order || a.index - b.index);
  const dropIndices = new Set<number>();
  for (let i = 0; i < excess; i += 1) {
    dropIndices.add(prunable[i]!.index);
  }
  return records.filter((_, idx) => !dropIndices.has(idx));
}

/**
 * 已发送消息防消失守卫：
 * 用户要求：对齐线上效果，协议规则以旧模块为准；Store 不自写对账、去重、顺序补插或 AGY-010 窗口退出规则，
 * 全程委托 `protocol/queue/sent-display.ts::withSentMessageDisplays`（配合 `confirmSendDisplay` 与 `pending-state.ts::acceptedSendItem`）执行，
 * 本函数仅负责显式删除前置过滤、临时隔离上下文切换与返回结果切片投影。
 */
export function reconcileConfirmedMessages(
  confirmed: readonly ConfirmedMessageRecord[],
  incomingTurns: readonly ThreadTurnRecord[],
  options: ReconcileConfirmedMessagesOptions = {},
): ReconcileConfirmedMessagesResult {
  const removalSet = toNormalizedIdSet(options.explicitRemovalIds);
  const removedIds: string[] = [];
  const rejectedUnconfirmedIds: string[] = [];
  const matchedClientMessageIds: string[] = [];
  const preservedClientMessageIds: string[] = [];

  const filterThreadId = typeof options.threadId === "string" && options.threadId.trim() ? options.threadId.trim() : null;
  const eligibleConfirmed: ConfirmedMessageRecord[] = [];
  for (const record of confirmed) {
    if (!record || typeof record.clientMessageId !== "string" || !record.clientMessageId.trim()) continue;
    const recordThreadId = typeof record.threadId === "string" ? record.threadId.trim() : "";
    if (filterThreadId && recordThreadId && recordThreadId !== filterThreadId) continue;
    const identities = collectConfirmedRecordIdentities(record);
    if (identities.some(id => removalSet.has(id))) {
      removedIds.push(record.clientMessageId);
      continue;
    }
    if (!isConfirmedRecordAllowedInTranscript(record)) {
      rejectedUnconfirmedIds.push(record.clientMessageId);
      continue;
    }
    eligibleConfirmed.push(record);
  }

  // OPT-052（MUST-1 / MUST-R2-2 / Helium R-1）：收集当前 eligibleConfirmed 身份集合，对上次对账尾插的纯合成桥接轮或真实轮内补插的合成桥接项
  // 做幂等剥离并暂存原桥接项，供下方重算时对瘦确认记录无损回填富字段；真实历史轮/编辑交接轮（LP-0293）与冷启动缓存条目均原样保留。
  const eligibleIdentitySet = new Set<string>();
  for (const record of eligibleConfirmed) {
    for (const id of collectConfirmedRecordIdentities(record)) eligibleIdentitySet.add(id);
  }
  const strippedBridgeByIdentity = new Map<string, ThreadTurnItem>();

  // 先对 incomingTurns 执行显式删除过滤与纯合成桥接轮幂等剥离，并将 Store 别名字段（clientMessageId）映射为 sent-display 识别的 clientId。
  const cleanedTurns: ThreadTurnRecord[] = [];
  for (const turn of incomingTurns) {
    const rawItems = Array.isArray(turn.items) ? turn.items : [];
    const isSyntheticBridgeTurn = turn.remoteConfirmedTurn === true || String(turn.id || "").startsWith("remote-confirmed-turn:");
    let strippedBridgeCount = 0;
    const nextItems: ThreadTurnItem[] = [];
    for (const item of rawItems) {
      if (!item) continue;
      const itemIdentities = collectTurnItemIdentities(item);
      if (itemIdentities.some(id => removalSet.has(id))) {
        if (item.id && !removedIds.includes(item.id)) removedIds.push(item.id);
        continue;
      }
      if (
        (isSyntheticBridgeTurn || item.remoteConfirmedBridgeItem === true) &&
        eligibleIdentitySet.size > 0 &&
        item.remoteConfirmedInput === true &&
        itemIdentities.some(id => eligibleIdentitySet.has(id))
      ) {
        strippedBridgeCount += 1;
        for (const id of itemIdentities) {
          if (!strippedBridgeByIdentity.has(id)) strippedBridgeByIdentity.set(id, item);
        }
        continue;
      }
      if (item.type === "userMessage" && !item.clientId && typeof item.clientMessageId === "string" && item.clientMessageId.trim()) {
        nextItems.push({ ...item, clientId: item.clientMessageId.trim() });
      } else {
        nextItems.push(item);
      }
    }
    if (isSyntheticBridgeTurn && nextItems.length === 0 && strippedBridgeCount > 0) {
      continue;
    }
    cleanedTurns.push({ ...turn, items: nextItems });
  }

  const firstEligibleThreadId = eligibleConfirmed.map(r => (typeof r.threadId === "string" ? r.threadId.trim() : "")).find(Boolean);
  const targetThreadId = filterThreadId || firstEligibleThreadId || "__receipt_store_reconcile__";
  const knownTurnIds = options.knownTurnIds ? [...options.knownTurnIds] : undefined;

  // 在同步隔离区内委托 `protocol/queue/sent-display.ts::withSentMessageDisplays`，结束后严格还原全局状态。
  const savedDisplays = [...sentMessageDisplays.entries()];
  const hadProtocolSession = Boolean(protocolSession);
  const previousSession = protocolSession;
  sentMessageDisplays.clear();
  if (!hadProtocolSession) {
    setProtocolSession({ device: { id: "__receipt_store_reconcile__" } });
  }

  let displayedTurns: ThreadTurnRecord[];
  const matchedUpdatesByClientId = new Map<string, ConfirmedMessageRecord>();
  const trackedEntries: Array<{
    readonly record: ConfirmedMessageRecord;
    readonly entry: any;
    readonly initialNativeMarker: unknown;
  }> = [];

  try {
    const scope = privateInputScope(protocolSession);
    for (let idx = 0; idx < eligibleConfirmed.length; idx += 1) {
      const record = eligibleConfirmed[idx]!;
      const itemSentAtMs = (record.item as { readonly sentAtMs?: unknown } | undefined)?.sentAtMs;
      const recordSentAtMs =
        typeof record.sentAtMs === "number" && Number.isFinite(record.sentAtMs) && record.sentAtMs > 0
          ? record.sentAtMs
          : typeof itemSentAtMs === "number" && Number.isFinite(itemSentAtMs) && itemSentAtMs > 0
            ? itemSentAtMs
            : undefined;
      // 用户要求（UI-046 / 阶段 3.8-4）：已被原生正式 userMessage 接替的记录禁止复活 pendingSteering，
      // 防止内嵌 item.pendingSteering 残留击穿跨轮滑出守卫导致历史引导全部沉底。
      const recordPendingSteering = record.nativeMatched === true ? false : record.pendingSteering === true || record.item?.pendingSteering === true;
      const payload = {
        threadId: targetThreadId,
        clientUserMessageId: record.clientMessageId,
        prompt: typeof record.text === "string" ? record.text : "",
        ...(recordSentAtMs !== undefined ? { sentAtMs: recordSentAtMs } : {}),
        ...(recordPendingSteering ? { pendingSteering: true } : {}),
      };
      confirmSendDisplay(payload, {
        ok: true,
        deliveryState: "accepted",
        threadId: targetThreadId,
        turnId: record.turnId ?? null,
        messageId: record.messageId ?? record.nativeId ?? null,
        ...(recordSentAtMs !== undefined ? { sentAtMs: recordSentAtMs } : {}),
        ...(recordPendingSteering ? { pendingSteering: true } : {}),
      });
      const displayKey = JSON.stringify([targetThreadId, record.clientMessageId]);
      const entry = sentMessageDisplays.get(displayKey);
      if (!entry) continue;
      entry.scope = scope;
      entry.confirmationOrder = typeof record.confirmationOrder === "number" ? record.confirmationOrder : idx + 1;
      if (record.turnId !== undefined) entry.turnId = record.turnId;
      if (record.messageId || record.nativeId) entry.messageId = record.messageId ?? record.nativeId;
      if (record.settled === true) entry.settled = true;
      if (record.nativeTurnTerminal === true) entry.nativeTurnTerminal = true;
      if (typeof record.nativeTurnSeq === "number") entry.nativeTurnSeq = record.nativeTurnSeq;
      const initialNativeMarker = record.nativeMatched === true ? { id: record.nativeId || record.clientMessageId } : null;
      if (initialNativeMarker) entry.nativeItem = initialNativeMarker;
      if (record.item) {
        const {
          pendingSteering: _dropStalePendingSteering,
          remoteConfirmedBridgeItem: _dropStaleBridgeItem,
          ...recordItemWithoutPendingSteering
        } = record.item;
        entry.item = {
          ...(recordPendingSteering ? { ...recordItemWithoutPendingSteering, pendingSteering: true } : recordItemWithoutPendingSteering),
          id: record.item.id || `remote-confirmed-input:${record.clientMessageId}`,
          type: record.item.type || "userMessage",
          clientId: record.item.clientId ?? record.clientMessageId,
          clientMessageId: record.clientMessageId,
          remotePendingInput: record.nativeMatched === true ? false : (record.item.remotePendingInput ?? true),
          remoteConfirmedInput: true,
          ...(recordPendingSteering ? { pendingSteering: true } : {}),
          ...(!hasNonEmptyArray(record.item.content) && hasNonEmptyArray(record.content) ? { content: record.content } : {}),
          ...(recordSentAtMs !== undefined && typeof (record.item as { readonly sentAtMs?: unknown }).sentAtMs !== "number"
            ? { sentAtMs: recordSentAtMs }
            : {}),
        };
      } else if (Array.isArray(record.content) && record.content.length > 0 && entry.item) {
        entry.item = { ...entry.item, content: record.content };
      }
      if (strippedBridgeByIdentity.size > 0 && entry.item) {
        for (const id of collectConfirmedRecordIdentities(record)) {
          const stripped = strippedBridgeByIdentity.get(id);
          if (stripped) {
            entry.item = mergeStrippedBridgeItemFallback(entry.item, stripped);
            break;
          }
        }
      }
      trackedEntries.push({ record, entry, initialNativeMarker });
    }

    displayedTurns = withSentMessageDisplays(cleanedTurns, targetThreadId, {
      ...(knownTurnIds ? { knownTurnIds } : {}),
      ...(options.hasOlder === true ? { hasOlder: true } : {}),
    }) as ThreadTurnRecord[];

    const displayedItemSet = new Set<unknown>();
    const displayedItems: ThreadTurnItem[] = [];
    for (const turn of displayedTurns) {
      for (const item of turn.items ?? []) {
        displayedItemSet.add(item);
        displayedItems.push(item);
      }
    }

    const queuePromotedUpdate = (
      record: ConfirmedMessageRecord,
      entry: { readonly nativeTurnTerminal?: unknown; readonly nativeTurnSeq?: unknown },
      nextTurnId: string | null,
      nextNativeId: string | null,
    ) => {
      const nextTurnTerminal = entry.nativeTurnTerminal === true ? true : record.nativeTurnTerminal;
      const nextTurnSeq = typeof entry.nativeTurnSeq === "number" ? entry.nativeTurnSeq : record.nativeTurnSeq;
      const nextItem = promoteConfirmedRecordItem(record.item);
      if (
        record.nativeMatched !== true ||
        nextTurnId !== (record.turnId ?? null) ||
        nextNativeId !== (record.nativeId ?? null) ||
        nextTurnTerminal !== record.nativeTurnTerminal ||
        nextTurnSeq !== record.nativeTurnSeq ||
        record.pendingSteering !== undefined ||
        nextItem !== record.item
      ) {
        matchedUpdatesByClientId.set(record.clientMessageId, {
          ...record,
          ...(nextItem !== undefined ? { item: nextItem } : {}),
          nativeMatched: true,
          turnId: nextTurnId,
          nativeId: nextNativeId,
          pendingSteering: undefined,
          nativeTurnTerminal: nextTurnTerminal,
          nativeTurnSeq: nextTurnSeq,
        });
      }
    };

    for (const { record, entry, initialNativeMarker } of trackedEntries) {
      const acceptedLiveItem = acceptedSendItem(displayedItems, record.clientMessageId) as ThreadTurnItem | null;
      const matchedPendingOnly = Boolean(acceptedLiveItem && acceptedLiveItem.pendingSteering === true);
      const matchedByProtocol = (entry.nativeItem && entry.nativeItem !== initialNativeMarker) || Boolean(acceptedLiveItem && !matchedPendingOnly);
      if (matchedByProtocol) {
        matchedClientMessageIds.push(record.clientMessageId);
        const nextTurnId =
          typeof entry.turnId === "string" && entry.turnId && !entry.turnId.startsWith("remote-confirmed-turn:") ? entry.turnId : (record.turnId ?? null);
        const rawNativeId =
          typeof (entry.nativeItem as { readonly id?: unknown } | null)?.id === "string" ? (entry.nativeItem as { readonly id: string }).id : null;
        const nextNativeId = rawNativeId && !rawNativeId.startsWith("remote-confirmed-input:") ? rawNativeId : (record.nativeId ?? null);
        queuePromotedUpdate(record, entry, nextTurnId, nextNativeId);
      } else if (entry.item && displayedItemSet.has(entry.item)) {
        preservedClientMessageIds.push(record.clientMessageId);
      } else if (record.nativeMatched === true) {
        // 断网重连错过实时 turn/completed 后直接读到终态分页空洞摘要（itemsComplete: false）时，
        // 虽未再次命中 turn.items，仍须回写终态元数据并清洗任何残留的 pendingSteering / 未晋升 item 标记，维护单向不可逆不变量。
        queuePromotedUpdate(record, entry, record.turnId ?? null, record.nativeId ?? null);
      }
    }

    // Store 投影归一化：被原生正文接替的已确认项统一将 `remotePendingInput` 规范化为 `false`，满足 ThreadTurnItem 视图契约。
    const nativeMatchedItems = new Set<unknown>();
    for (const { entry, initialNativeMarker } of trackedEntries) {
      if (entry.nativeItem && entry.nativeItem !== initialNativeMarker && entry.item) {
        nativeMatchedItems.add(entry.item);
      }
    }
    if (nativeMatchedItems.size > 0) {
      displayedTurns = displayedTurns.map(turn => {
        let changed = false;
        const nextItems = (turn.items ?? []).map(item => {
          if (nativeMatchedItems.has(item) && !item.remotePendingInput && item.remotePendingInput !== false) {
            changed = true;
            return { ...item, remotePendingInput: false };
          }
          return item;
        });
        return changed ? { ...turn, items: nextItems } : turn;
      });
    }
  } finally {
    sentMessageDisplays.clear();
    for (const [k, v] of savedDisplays) sentMessageDisplays.set(k, v);
    if (!hadProtocolSession) {
      setProtocolSession(previousSession);
    }
  }

  let recordsChanged = false;
  let updatedRecords: readonly ConfirmedMessageRecord[] = confirmed;
  if (matchedUpdatesByClientId.size > 0 || removalSet.size > 0) {
    const nextList: ConfirmedMessageRecord[] = [];
    for (const record of confirmed) {
      if (removalSet.size > 0 && collectConfirmedRecordIdentities(record).some(id => removalSet.has(id))) {
        recordsChanged = true;
        continue;
      }
      const patched = matchedUpdatesByClientId.get(record.clientMessageId);
      if (patched) {
        recordsChanged = true;
        nextList.push(patched);
      } else {
        nextList.push(record);
      }
    }
    if (recordsChanged) {
      updatedRecords = nextList.length > 0 ? nextList : EMPTY_CONFIRMED_MESSAGES;
    }
  }

  return {
    turns: displayedTurns,
    matchedClientMessageIds,
    preservedClientMessageIds,
    rejectedUnconfirmedIds,
    removedIds,
    updatedRecords,
    recordsChanged,
  };
}

/* ---------- Store 实现 ---------- */

function createInitialOwnerSlice(ownerKey: string): ReceiptOwnerSlice {
  return {
    ownerKey,
    activities: IDLE_RECEIPT_ACTIVITY,
    activityTargetKey: null,
    deferredErrors: EMPTY_DEFERRED_ERRORS,
    approvals: EMPTY_APPROVALS,
    questions: EMPTY_QUESTIONS,
    confirmedMessages: EMPTY_CONFIRMED_MESSAGES,
    blockingRequestsVersion: null,
    retiredRequestEpochs: EMPTY_RETIRED_REQUEST_EPOCHS,
  };
}

function pendingEntriesEqual(left: PendingReceiptEntry | null, right: PendingReceiptEntry | null): boolean {
  if (Object.is(left, right)) return true;
  if (!left || !right) return false;
  return (
    left.clientMessageId === right.clientMessageId &&
    left.createdAt === right.createdAt &&
    left.state === right.state &&
    left.abandonableAfterMs === right.abandonableAfterMs &&
    left.error === right.error &&
    left.receiptId === right.receiptId &&
    left.threadId === right.threadId &&
    left.action === right.action &&
    left.receiptMissing === right.receiptMissing &&
    left.invalid === right.invalid &&
    left.recoveryUnavailable === right.recoveryUnavailable &&
    left.agySending === right.agySending &&
    left.draft === right.draft &&
    left.editPayload === right.editPayload &&
    left.recoveryRef === right.recoveryRef &&
    left.deviceId === right.deviceId &&
    left.selectionToken === right.selectionToken &&
    left.operationScope === right.operationScope &&
    left.messageId === right.messageId &&
    left.editId === right.editId &&
    left.returnDraft === right.returnDraft &&
    left.goalMode === right.goalMode &&
    left.backend === right.backend &&
    persistedDraftBaselineMetaEqual(left.preSendDraftBaseline, right.preSendDraftBaseline)
  );
}

function normalizeRequestVersion(epoch: unknown, revision: unknown): RequestPartitionVersion | null {
  if (requestsSnapshotIsVersioned({ requestsEpoch: epoch, requestsRevision: revision })) {
    return Object.freeze({ epoch: epoch as string, revision: revision as number });
  }
  return null;
}

/**
 * 阻塞请求快照版本门控（与 `protocol/approval-state.ts::requestsSnapshotIsVersioned` 及 `protocol/conversation/live-ingest.ts:416-432` 同源）。
 */
function advanceBlockingRequestVersion(
  base: ReceiptOwnerSlice,
  epoch: unknown,
  revision: unknown,
): { readonly accepted: boolean; readonly nextVersion: RequestPartitionVersion | null; readonly nextRetired: readonly string[] } {
  const incomingVersion = normalizeRequestVersion(epoch, revision);
  if (!incomingVersion) {
    return { accepted: true, nextVersion: base.blockingRequestsVersion, nextRetired: base.retiredRequestEpochs };
  }
  if (base.retiredRequestEpochs.includes(incomingVersion.epoch)) {
    return { accepted: false, nextVersion: base.blockingRequestsVersion, nextRetired: base.retiredRequestEpochs };
  }
  if (
    base.blockingRequestsVersion &&
    base.blockingRequestsVersion.epoch === incomingVersion.epoch &&
    incomingVersion.revision < base.blockingRequestsVersion.revision
  ) {
    return { accepted: false, nextVersion: base.blockingRequestsVersion, nextRetired: base.retiredRequestEpochs };
  }
  const nextRetired =
    base.blockingRequestsVersion && base.blockingRequestsVersion.epoch !== incomingVersion.epoch
      ? [...base.retiredRequestEpochs, base.blockingRequestsVersion.epoch]
      : base.retiredRequestEpochs;
  return { accepted: true, nextVersion: incomingVersion, nextRetired };
}

function readGlobalPendingStorage(kind: "localStorage" | "sessionStorage"): PendingReceiptStorageLike | null {
  try {
    const g = globalThis as { readonly localStorage?: PendingReceiptStorageLike; readonly sessionStorage?: PendingReceiptStorageLike };
    const candidate = g[kind];
    if (candidate && typeof candidate.getItem === "function" && typeof candidate.setItem === "function") {
      return candidate;
    }
  } catch {
    // 受限 WebView 访问 localStorage/sessionStorage 可能抛 SecurityError，静默降级为仅内存态。
  }
  return null;
}

function resolvePendingStorage(custom?: PendingReceiptStorageLike | null): PendingReceiptStorageLike | null {
  if (custom !== undefined) return custom;
  return readGlobalPendingStorage("localStorage") ?? readGlobalPendingStorage("sessionStorage");
}

function normalizePersistenceScope(scope?: string | null): string {
  const trimmed = typeof scope === "string" ? scope.trim() : "";
  return trimmed || "default";
}

function pendingStorageKey(scope: string): string {
  return `${PENDING_RECEIPTS_STORAGE_KEY_PREFIX}${normalizePersistenceScope(scope)}`;
}

function legacyRecordScope(raw: Record<string, unknown>): string | null {
  if (typeof raw.operationScope === "string" && raw.operationScope.trim()) return raw.operationScope.trim();
  if (typeof raw.scope === "string" && raw.scope.trim()) return raw.scope.trim();
  return null;
}

function readLegacyPendingArray(storage: PendingReceiptStorageLike | null, scope: string, mainThreadId?: string | null): Record<string, PendingReceiptEntry> {
  if (!storage) return {};
  let raw: string | null = null;
  try {
    raw = storage.getItem(LEGACY_PENDING_STORAGE_KEY);
  } catch {
    return {};
  }
  if (!raw) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return {};
  }
  const list = Array.isArray(parsed) ? parsed : parsed && typeof parsed === "object" ? [parsed] : [];
  const out: Record<string, PendingReceiptEntry> = {};
  for (const item of list) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const rec = item as Record<string, unknown>;
    const recScope = legacyRecordScope(rec);
    if (recScope && recScope !== scope) continue;
    const id = typeof rec.id === "string" ? rec.id.trim() : "";
    if (!id) continue;
    const payload = rec.payload && typeof rec.payload === "object" && !Array.isArray(rec.payload) ? (rec.payload as Record<string, unknown>) : null;
    const threadId = typeof payload?.threadId === "string" ? payload.threadId.trim() : typeof rec.threadId === "string" ? rec.threadId.trim() : null;
    // 按 6072e9be6 恢复（LP-0057 / LP-0060）：未指定 mainThreadId 且旧 elves-pending 仅存单条记录时归属 main，
    // 避免冷重载选中会话前把主面板待确认回执误拆为 side:* 并与 v1 主键重复水合。
    const ownerKey: ReceiptOwnerKey =
      !threadId || (mainThreadId ? threadId === mainThreadId : list.length === 1) ? MAIN_RECEIPT_OWNER_KEY : sideReceiptOwnerKey(threadId);
    const clientMessageId = typeof payload?.clientUserMessageId === "string" && payload.clientUserMessageId.trim() ? payload.clientUserMessageId.trim() : id;
    const rawState = typeof rec.receiptState === "string" ? rec.receiptState : typeof rec.state === "string" ? rec.state : "unknown";
    const state: PendingReceiptState = rawState === "queued" || rawState === "failed" || rawState === "sending" ? rawState : "unknown";
    const entry: PendingReceiptEntry = Object.freeze({
      clientMessageId,
      createdAt: typeof rec.time === "number" && Number.isFinite(rec.time) ? rec.time : Date.now(),
      state,
      abandonableAfterMs: DEFAULT_ABANDONABLE_AFTER_MS,
      error: typeof rec.error === "string" ? rec.error : null,
      receiptId: id,
      threadId,
      action: typeof rec.action === "string" ? rec.action : undefined,
      draft: rec.draft && typeof rec.draft === "object" && !Array.isArray(rec.draft) ? (rec.draft as PendingReceiptDraftSnapshot) : null,
      projectId: typeof payload?.projectId === "string" ? payload.projectId : null,
      instanceId: typeof payload?.instanceId === "string" ? payload.instanceId : null,
      sourceThreadId: typeof payload?.sourceThreadId === "string" ? payload.sourceThreadId : threadId,
      turnId: typeof payload?.turnId === "string" ? payload.turnId : null,
      recoveryRef: typeof rec.recoveryRef === "string" ? rec.recoveryRef : null,
      deviceId: typeof rec.deviceId === "string" ? rec.deviceId : null,
      selectionToken: typeof rec.selectionToken === "string" ? rec.selectionToken : null,
      operationScope: recScope,
      messageId: typeof payload?.messageId === "string" ? payload.messageId : null,
      editId: typeof payload?.editId === "string" ? payload.editId : typeof rec.editId === "string" ? rec.editId : null,
      returnDraft: payload?.returnDraft === true ? true : undefined,
      goalMode: payload?.goalMode === true ? true : undefined,
      backend: typeof payload?.backend === "string" ? payload.backend : null,
      scope: recScope ?? scope,
    });
    const targetKey = pendingEntryTargetKey(entry, ownerKey);
    if (!targetKey) continue;
    out[makeTargetBucketKey(ownerKey, targetKey)] = entry;
  }
  return out;
}

// 按 6072e9be6 恢复（LP-0060）：合并 v1 与旧版 elves-pending 时按 receiptId/clientMessageId 与目标桶键去重，禁止把同一回执水合为双份。
function mergeHydratedPendingEntries(
  v1Entries: Record<string, PendingReceiptEntry>,
  legacyEntries: Record<string, PendingReceiptEntry>,
): Record<string, PendingReceiptEntry> {
  const seenIds = new Set<string>();
  for (const entry of Object.values(v1Entries)) {
    if (entry.receiptId) seenIds.add(entry.receiptId);
    if (entry.clientMessageId) seenIds.add(entry.clientMessageId);
  }
  const merged: Record<string, PendingReceiptEntry> = { ...v1Entries };
  for (const [bucketKey, entry] of Object.entries(legacyEntries)) {
    if (Object.hasOwn(merged, bucketKey)) continue;
    if ((entry.receiptId && seenIds.has(entry.receiptId)) || (entry.clientMessageId && seenIds.has(entry.clientMessageId))) {
      continue;
    }
    merged[bucketKey] = entry;
    if (entry.receiptId) seenIds.add(entry.receiptId);
    if (entry.clientMessageId) seenIds.add(entry.clientMessageId);
  }
  return merged;
}

function removeLegacyRecordsFromSingleStorage(
  storage: PendingReceiptStorageLike | null | undefined,
  targetScope: string | null,
  clearedIds: ReadonlySet<string>,
): void {
  if (!storage || clearedIds.size === 0) return;
  // 按 6072e9be6 恢复（LP-0319）：旧位置 assets/harness/features/conversation/receipt-context.js:13-40
  // 单条回执结案时同步清理 elves-pending 与历史 elves-pending:side:* 中匹配作用域与 ID 的残留记录。
  const keys = new Set<string>([LEGACY_PENDING_STORAGE_KEY]);
  const sidePrefix = `${LEGACY_PENDING_STORAGE_KEY}:side:`;
  const len = typeof storage.length === "number" ? storage.length : 0;
  if (typeof storage.key === "function") {
    for (let i = 0; i < len; i += 1) {
      const k = storage.key(i);
      if (k && k.startsWith(sidePrefix)) keys.add(k);
    }
  }
  for (const key of keys) {
    const raw = storage.getItem(key);
    if (!raw) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      continue;
    }
    const list = Array.isArray(parsed) ? parsed : parsed && typeof parsed === "object" ? [parsed] : [];
    let changed = false;
    const kept = list.filter(item => {
      if (!item || typeof item !== "object" || Array.isArray(item)) return true;
      const rec = item as Record<string, unknown>;
      const recScope = legacyRecordScope(rec);
      if (targetScope && recScope && recScope !== targetScope) return true;
      const recId = typeof rec.id === "string" ? rec.id.trim() : "";
      const payload = rec.payload && typeof rec.payload === "object" && !Array.isArray(rec.payload) ? (rec.payload as Record<string, unknown>) : null;
      const recClientId = typeof payload?.clientUserMessageId === "string" ? payload.clientUserMessageId.trim() : "";
      if ((recId && clearedIds.has(recId)) || (recClientId && clearedIds.has(recClientId))) {
        changed = true;
        return false;
      }
      return true;
    });
    if (!changed) continue;
    if (kept.length === 0) {
      storage.removeItem?.(key);
    } else {
      storage.setItem(key, JSON.stringify(Array.isArray(parsed) ? kept : kept[0]));
    }
  }
}

// 按 6072e9be6 恢复（LP-0057 / LP-0060）：结案清除待确认回执时同步移除旧版 elves-pending 与 receipt-registry 中的同 ID 记录，防重连/重载复燃。
function removeSettledPendingFromLegacyAndRegistry(
  storage: PendingReceiptStorageLike | null,
  targetScope: string | null,
  entries: readonly PendingReceiptEntry[],
  syncBrowserSessionStorage: boolean,
): void {
  if (entries.length === 0) return;
  const clearedIds = new Set<string>();
  for (const entry of entries) {
    if (entry.receiptId) clearedIds.add(entry.receiptId);
    if (entry.clientMessageId) clearedIds.add(entry.clientMessageId);
  }
  if (clearedIds.size === 0) return;
  removeLegacyRecordsFromSingleStorage(storage, targetScope, clearedIds);
  if (syncBrowserSessionStorage) {
    const browserSessionStorage = readGlobalPendingStorage("sessionStorage");
    if (browserSessionStorage && browserSessionStorage !== storage) {
      removeLegacyRecordsFromSingleStorage(browserSessionStorage, targetScope, clearedIds);
    }
  }
  for (const id of clearedIds) {
    const protoRec = receiptById(id);
    if (protoRec) removeReceipt(protoRec);
  }
}

// 按 6072e9be6 恢复（LP-0319）：旧位置 assets/harness/features/conversation/receipt-context.js:13-40
// 显式清理授权时同步移除 elves-pending、历史 elves-pending:side:*、elves-goal-composer-recoveries 及 v1 持久化键，保留不属于本次失效授权的记录。
export function clearStoredPendingReceipts(scope?: string | null, customStorage?: PendingReceiptStorageLike | null): void {
  const storage = resolvePendingStorage(customStorage);
  if (!storage || typeof storage.removeItem !== "function") return;
  const targetScope = typeof scope === "string" && scope.trim() ? scope.trim() : null;
  if (targetScope) {
    storage.removeItem(pendingStorageKey(targetScope));
  }
  const bases = [LEGACY_PENDING_STORAGE_KEY, LEGACY_GOAL_RECEIPT_STORAGE_KEY];
  const keys = new Set<string>(bases);
  const len = typeof storage.length === "number" ? storage.length : 0;
  if (typeof storage.key === "function") {
    for (let i = 0; i < len; i += 1) {
      const k = storage.key(i);
      if (!k) continue;
      if (bases.some(base => k.startsWith(`${base}:side:`))) keys.add(k);
      if (!targetScope && k.startsWith(PENDING_RECEIPTS_STORAGE_KEY_PREFIX)) keys.add(k);
    }
  }
  for (const key of keys) {
    if (key.startsWith(PENDING_RECEIPTS_STORAGE_KEY_PREFIX)) {
      storage.removeItem(key);
      continue;
    }
    const raw = storage.getItem(key);
    if (!raw) continue;
    if (!targetScope) {
      storage.removeItem(key);
      continue;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      storage.removeItem(key);
      continue;
    }
    const list = Array.isArray(parsed) ? parsed : parsed && typeof parsed === "object" ? [parsed] : [];
    const kept = list.filter(entry => {
      if (!entry || typeof entry !== "object") return false;
      const recScope = legacyRecordScope(entry as Record<string, unknown>);
      return Boolean(recScope && recScope !== targetScope);
    });
    if (kept.length === 0) {
      storage.removeItem(key);
    } else if (kept.length !== list.length) {
      storage.setItem(key, JSON.stringify(Array.isArray(parsed) ? kept : kept[0]));
    }
  }
}

export interface PendingOwnerMatchContext {
  readonly scope?: string | null;
  readonly creating?: boolean;
  readonly selectedThreadId?: string | null;
  readonly projectId?: string | null;
  readonly instanceId?: string | null;
}

// 按 6072e9be6 恢复（LP-0319 C2-0948）：旧位置 assets/harness/features/conversation/receipt-context.js
// 新建首条回执按项目+实例+授权隔离，已有会话按 threadId+授权隔离，非法无归属记录绝不命中当前草稿。
export function isPendingOwnerMatch(entry: PendingReceiptEntry | null | undefined, ctx: PendingOwnerMatchContext): boolean {
  if (!entry || entry.invalid === true) return false;
  const targetScope = typeof ctx.scope === "string" ? ctx.scope.trim() : "";
  const entryScope = typeof entry.scope === "string" ? entry.scope.trim() : "";
  if (!targetScope || !entryScope || entryScope !== targetScope) return false;
  if (entry.action === "create") {
    if (!ctx.creating) return false;
    const entryProject = typeof entry.projectId === "string" ? entry.projectId.trim() : "";
    const entryInstance = typeof entry.instanceId === "string" ? entry.instanceId.trim() : "";
    const ctxProject = typeof ctx.projectId === "string" ? ctx.projectId.trim() : "";
    const ctxInstance = typeof ctx.instanceId === "string" ? ctx.instanceId.trim() : "";
    if (!entryInstance || !ctxInstance || entryInstance !== ctxInstance) return false;
    return entryProject === ctxProject;
  }
  if (ctx.creating) return false;
  const entryThread = typeof entry.threadId === "string" ? entry.threadId.trim() : "";
  const ctxThread = typeof ctx.selectedThreadId === "string" ? ctx.selectedThreadId.trim() : "";
  return Boolean(entryThread && ctxThread && entryThread === ctxThread);
}

const COMPOSER_SENDING_RECEIPT_ACTIONS = new Set(["send", "sendMessage", "create", "setGoal", "createScheduledMessage"]);

// 按 6072e9be6 恢复（LP-0319 C2-0950）：旧位置 11-compaction-fork-scheduled.case.mjs:2890
// 三种实例正常等待只用原会话的发送按钮，不覆盖其他会话、换授权记录和真实执行中的停止入口；
// 同时排除 steerQueued / editMessage 等非主输入发送动作，防止空闲态引导重试或编辑提交误让编辑器发送按钮转圈。
export function isReceiptSending(entry: PendingReceiptEntry | null | undefined, ctx: PendingOwnerMatchContext & { readonly active?: boolean }): boolean {
  if (!entry || ctx.active === true) return false;
  if (entry.action && !COMPOSER_SENDING_RECEIPT_ACTIONS.has(entry.action)) return false;
  if (!isPendingOwnerMatch(entry, ctx)) return false;
  if (entry.agySending === true) return entry.state !== "unknown" && entry.state !== "failed";
  return entry.state === "sending";
}

function normalizePersistedPendingEntry(value: unknown, scope: string): PendingReceiptEntry | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const rec = value as Partial<PendingReceiptEntry>;
  const clientMessageId = typeof rec.clientMessageId === "string" ? rec.clientMessageId.trim() : "";
  if (!clientMessageId) return null;
  const state: PendingReceiptState =
    rec.state === "queued" || rec.state === "unknown" || rec.state === "sending" || rec.state === "failed" ? rec.state : "unknown";
  return Object.freeze({
    clientMessageId,
    createdAt: typeof rec.createdAt === "number" && Number.isFinite(rec.createdAt) ? rec.createdAt : Date.now(),
    state,
    abandonableAfterMs: typeof rec.abandonableAfterMs === "number" && Number.isFinite(rec.abandonableAfterMs) ? rec.abandonableAfterMs : null,
    error: typeof rec.error === "string" ? rec.error : null,
    receiptId: typeof rec.receiptId === "string" ? rec.receiptId : null,
    threadId: typeof rec.threadId === "string" ? rec.threadId : null,
    action: typeof rec.action === "string" ? rec.action : undefined,
    receiptMissing: rec.receiptMissing === true ? true : undefined,
    invalid: rec.invalid === true ? true : undefined,
    recoveryUnavailable: rec.recoveryUnavailable === true ? true : undefined,
    agySending: rec.agySending === true ? true : undefined,
    draft: rec.draft && typeof rec.draft === "object" ? rec.draft : null,
    editPayload: rec.editPayload && typeof rec.editPayload === "object" ? rec.editPayload : null,
    projectId: typeof rec.projectId === "string" ? rec.projectId : null,
    instanceId: typeof rec.instanceId === "string" ? rec.instanceId : null,
    sourceThreadId: typeof rec.sourceThreadId === "string" ? rec.sourceThreadId : null,
    turnId: typeof rec.turnId === "string" ? rec.turnId : null,
    recoveryRef: typeof rec.recoveryRef === "string" ? rec.recoveryRef : null,
    deviceId: typeof rec.deviceId === "string" ? rec.deviceId : null,
    selectionToken: typeof rec.selectionToken === "string" ? rec.selectionToken : null,
    operationScope: typeof rec.operationScope === "string" ? rec.operationScope : null,
    messageId: typeof rec.messageId === "string" ? rec.messageId : null,
    editId: typeof rec.editId === "string" ? rec.editId : null,
    returnDraft: rec.returnDraft === true ? true : undefined,
    goalMode: rec.goalMode === true ? true : undefined,
    backend: typeof rec.backend === "string" ? rec.backend : null,
    preSendDraftBaseline: normalizePersistedDraftBaselineMeta(rec.preSendDraftBaseline),
    scope: typeof rec.scope === "string" ? rec.scope : scope,
  });
}

function readPersistedPendingMap(storage: PendingReceiptStorageLike | null, scope: string): Record<string, PendingReceiptEntry> {
  if (!storage) return {};
  let raw: string | null = null;
  try {
    raw = storage.getItem(pendingStorageKey(scope));
  } catch {
    return {};
  }
  if (!raw) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return {};
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
  const out: Record<string, PendingReceiptEntry> = {};
  for (const [rawKey, value] of Object.entries(parsed as Record<string, unknown>)) {
    const entry = normalizePersistedPendingEntry(value, scope);
    if (!entry) continue;
    // 兼容新版 `${ownerKey}::${targetKey}` 多目标桶字典与旧版 `{ main, "side:xxx" }` 单槽对象。
    const parsedBucket = parseTargetBucketKey(rawKey);
    const ownerKey = parsedBucket ? parsedBucket.ownerKey : normalizeReceiptOwnerKey(rawKey);
    if (!ownerKey) continue;
    const targetKey = pendingEntryTargetKey(entry, ownerKey) || parsedBucket?.targetKey || "";
    if (!targetKey) continue;
    out[makeTargetBucketKey(ownerKey, targetKey)] = entry;
  }
  return out;
}

function writePersistedPendingMap(
  storage: PendingReceiptStorageLike | null,
  scope: string,
  pendingsByTarget: Readonly<Record<string, PendingReceiptEntry>>,
): void {
  if (!storage) return;
  const map: Record<string, PendingReceiptEntry> = {};
  let count = 0;
  for (const [bucketKey, entry] of Object.entries(pendingsByTarget)) {
    if (!entry || !parseTargetBucketKey(bucketKey)) continue;
    map[bucketKey] = entry;
    count += 1;
  }
  const key = pendingStorageKey(scope);
  try {
    if (count === 0) {
      storage.removeItem?.(key);
      return;
    }
    storage.setItem(key, JSON.stringify(map));
  } catch {
    // 受限 WebView 或配额满时静默忽略持久化写入失败，保持内存态可用。
  }
}

/**
 * 创建多面板隔离的写操作回执、活动态、审批/提问与已发送消息守卫 Store。
 */
export function createReceiptStore(options: ReceiptStoreOptions = {}): ReceiptStoreHook {
  const now = options.now ?? (() => Date.now());
  const initialEpoch = typeof options.initialAuthEpoch === "number" && Number.isSafeInteger(options.initialAuthEpoch) ? options.initialAuthEpoch : 1;
  const initialScope = normalizePersistenceScope(options.scope);
  const getStorage = () => resolvePendingStorage(options.storage);
  const getLiveThreadMap = options.getLiveThreadMap ?? (() => useThreadLiveStore.getState().byThreadId);
  const pruneConfirmed = (records: readonly ConfirmedMessageRecord[], protectedThreadId?: string | null): readonly ConfirmedMessageRecord[] =>
    pruneSettledConfirmedMessages(records, getLiveThreadMap(), MAX_SETTLED_CONFIRMED_MESSAGES, protectedThreadId);

  return create<ReceiptStoreState>()((set, get) => {
    const isStaleAuthEpoch = (incomingAuthEpoch?: number): boolean => {
      return typeof incomingAuthEpoch === "number" && incomingAuthEpoch !== get().authEpoch;
    };

    const getOrCreateOwner = (ownerKey: string): ReceiptOwnerSlice => {
      return get().owners[ownerKey] ?? createInitialOwnerSlice(ownerKey);
    };

    const commitOwner = (ownerKey: string, nextOwner: ReceiptOwnerSlice): void => {
      const currentOwners = get().owners;
      set({
        owners: {
          ...currentOwners,
          [ownerKey]: nextOwner,
        },
      });
    };

    const persistCurrentPending = (scopeOverride?: string | null): void => {
      const targetScope = scopeOverride ? normalizePersistenceScope(scopeOverride) : get().persistenceScope;
      writePersistedPendingMap(getStorage(), targetScope, get().pendingsByTarget);
    };

    const requestListsSignature = (approvals: readonly ReceiptApprovalEntry[], questions: readonly ReceiptQuestionEntry[]): string =>
      JSON.stringify([
        approvals.map(a => [a.id, a.method, a.status, a.threadId]),
        questions.map(q => {
          const params = q.params;
          return [
            q.id,
            q.method,
            q.status,
            q.threadId,
            params ? (params.submissionState ?? null) : null,
            params ? (params.receiptSkip ?? null) : null,
            params ? (params.hasLocalReceipt ?? null) : null,
          ];
        }),
      ]);

    const normalizedThreadKey = (rawThreadId?: string | null): string | null => {
      if (typeof rawThreadId !== "string") return null;
      const trimmed = rawThreadId.trim();
      return trimmed ? trimmed : null;
    };

    const requestCompletedKey = (requestId: string | number): string => JSON.stringify(requestId);

    const recordThreadCompleted = (threadId: string, requestId: string | number): ThreadRequestTracker => {
      const currentTrackers = get().threadRequestTrackers;
      const prev = currentTrackers[threadId] ?? { generation: 0, completedIds: [], epoch: null, revision: null, retiredEpochs: [] };
      const key = requestCompletedKey(requestId);
      const nextCompleted = prev.completedIds.includes(key) ? prev.completedIds : [...prev.completedIds, key];
      const targetId = String(requestId ?? "").trim();
      const prevAsyncIds = prev.authoritativeAsyncQuestionIds ?? null;
      const asyncRemoved = Boolean(prevAsyncIds && targetId && prevAsyncIds.includes(targetId));
      const nextAsyncIds = asyncRemoved ? Object.freeze(prevAsyncIds!.filter(id => id !== targetId)) : prevAsyncIds;
      const nextTracker: ThreadRequestTracker = Object.freeze({
        generation: prev.generation + 1,
        completedIds: nextCompleted,
        epoch: prev.epoch,
        revision: prev.revision,
        retiredEpochs: prev.retiredEpochs,
        authoritativeAsyncQuestionIds: nextAsyncIds,
        asyncSnapshotSeq: asyncRemoved ? (prev.asyncSnapshotSeq ?? 0) + 1 : (prev.asyncSnapshotSeq ?? 0),
      });
      set({
        threadRequestTrackers: {
          ...currentTrackers,
          [threadId]: nextTracker,
        },
      });
      return nextTracker;
    };

    let activityTokenSeq = 0;

    const aggregateOwnerActivityFromTargets = (
      ownerKey: string,
      targetMap: Readonly<Record<string, readonly ReceiptActivityToken[]>>,
      prevActiveTurnId: string | null,
      manualMap: Readonly<Record<string, ReceiptActivityState>> = get().manualTargetActivities,
    ): ReceiptActivityState => {
      const prefix = `${ownerKey}::`;
      const allTokens: ReceiptActivityToken[] = [];
      for (const [bucketKey, tokens] of Object.entries(targetMap)) {
        if (!bucketKey.startsWith(prefix) || tokens.length === 0) continue;
        allTokens.push(...tokens);
      }
      const reduced = reduceActivityTokens(allTokens);
      let { busy, stopping, sending } = reduced;
      let manualTurnId: string | null = null;
      for (const [bucketKey, act] of Object.entries(manualMap)) {
        if (!bucketKey.startsWith(prefix) || !act) continue;
        if (act.busy) busy = true;
        if (act.stopping) stopping = true;
        if (act.sending) sending = true;
        if (act.activeTurnId) manualTurnId = act.activeTurnId;
      }
      return stableActivityState(busy, stopping, sending, manualTurnId ?? prevActiveTurnId, reduced.sendingPhase);
    };

    const finalizeClearedPending = (clearedEntries: readonly PendingReceiptEntry[], nextTargetPendings: Record<string, PendingReceiptEntry>): void => {
      const clearedScope = clearedEntries.find(entry => entry.scope)?.scope;
      set({ pendingsByTarget: nextTargetPendings });
      persistCurrentPending(clearedScope);
      if (clearedScope && clearedScope !== get().persistenceScope) {
        persistCurrentPending(get().persistenceScope);
      }
      removeSettledPendingFromLegacyAndRegistry(getStorage(), clearedScope ?? get().persistenceScope, clearedEntries, options.storage === undefined);
    };

    return {
      authEpoch: initialEpoch,
      persistenceScope: initialScope,
      owners: {},
      targetActivities: {},
      manualTargetActivities: {},
      pendingsByTarget: {},
      threadRequestTrackers: {},

      setPersistenceScope: rawScope => {
        const nextScope = normalizePersistenceScope(rawScope);
        if (nextScope !== get().persistenceScope) {
          set({ persistenceScope: nextScope });
        }
      },

      // 按 6072e9be6 恢复（LP-0289 / LP-0319）：旧位置 assets/harness/features/conversation/pending.js:465-510
      // 页面刷新重连后从存储恢复未结案的待确认回执（同时兼容旧版同文档 elves-pending 主会话+侧边数组，sending 态收敛为 unknown 以便立刻核对 /api/receipts/:id）。
      hydratePersistedPending: (rawScope, hydrateOptions) => {
        const storage = getStorage();
        const targetScope = normalizePersistenceScope(rawScope ?? get().persistenceScope);
        if (targetScope !== get().persistenceScope) {
          set({ persistenceScope: targetScope });
        }
        if (!storage) return 0;
        let entries = readPersistedPendingMap(storage, targetScope);
        if (Object.keys(entries).length === 0 && targetScope !== "default") {
          const fallbackEntries = readPersistedPendingMap(storage, "default");
          if (Object.keys(fallbackEntries).length > 0) {
            entries = fallbackEntries;
            storage.removeItem?.(pendingStorageKey("default"));
          }
        }
        const legacyEntries = readLegacyPendingArray(storage, targetScope, hydrateOptions?.mainThreadId);
        if (Object.keys(legacyEntries).length > 0) {
          entries = mergeHydratedPendingEntries(entries, legacyEntries);
        }
        if (options.storage === undefined) {
          const browserSessionStorage = readGlobalPendingStorage("sessionStorage");
          if (browserSessionStorage && browserSessionStorage !== storage) {
            const sessionLegacy = readLegacyPendingArray(browserSessionStorage, targetScope, hydrateOptions?.mainThreadId);
            if (Object.keys(sessionLegacy).length > 0) {
              entries = mergeHydratedPendingEntries(entries, sessionLegacy);
            }
          }
        }
        const currentTargetPendings = get().pendingsByTarget;
        let nextTargetPendings: Record<string, PendingReceiptEntry> | null = null;
        let hydratedCount = 0;
        for (const [bucketKey, entry] of Object.entries(entries)) {
          const existing = (nextTargetPendings ?? currentTargetPendings)[bucketKey];
          if (existing && existing.clientMessageId === entry.clientMessageId) continue;
          const recoveredEntry: PendingReceiptEntry = Object.freeze({
            ...entry,
            state: entry.state === "sending" ? "unknown" : entry.state,
            abandonableAfterMs: entry.abandonableAfterMs ?? DEFAULT_ABANDONABLE_AFTER_MS,
            agySending: false,
            scope: targetScope,
          });
          if (!nextTargetPendings) nextTargetPendings = { ...currentTargetPendings };
          nextTargetPendings[bucketKey] = recoveredEntry;
          hydratedCount += 1;
        }
        if (hydratedCount > 0 && nextTargetPendings) {
          set({ pendingsByTarget: nextTargetPendings });
          writePersistedPendingMap(storage, targetScope, nextTargetPendings);
        }
        return hydratedCount;
      },

      setPending: (rawOwnerKey, input) => {
        const ownerKey = normalizeReceiptOwnerKey(rawOwnerKey);
        if (!ownerKey) return false;
        if (input && isStaleAuthEpoch(input.authEpoch)) return false;

        if (!input) {
          // 主面板 "main" 严禁无目标/无 ID 盲清全部会话；仅 side:<threadId> 允许推导自身线程目标清除。
          const targetKey = resolveTargetKeyForOwner(ownerKey);
          return targetKey ? get().clearPendingForTarget(ownerKey, targetKey) : false;
        }

        const clientMessageId = typeof input.clientMessageId === "string" ? input.clientMessageId.trim() : "";
        if (!clientMessageId) return false;

        const entryScope = input.scope ? normalizePersistenceScope(input.scope) : get().persistenceScope;
        if (input.scope && entryScope !== get().persistenceScope) {
          set({ persistenceScope: entryScope });
        }
        const nextEntry: PendingReceiptEntry = Object.freeze({
          clientMessageId,
          createdAt: typeof input.createdAt === "number" && Number.isFinite(input.createdAt) ? input.createdAt : now(),
          state: input.state,
          abandonableAfterMs: input.abandonableAfterMs !== undefined ? input.abandonableAfterMs : null,
          error: input.error !== undefined ? input.error : null,
          receiptId: input.receiptId ?? null,
          threadId: input.threadId ?? null,
          action: input.action,
          receiptMissing: input.receiptMissing,
          invalid: input.invalid,
          recoveryUnavailable: input.recoveryUnavailable,
          agySending: input.agySending,
          draft: input.draft ?? null,
          editPayload: input.editPayload ?? null,
          projectId: input.projectId ?? null,
          instanceId: input.instanceId ?? null,
          sourceThreadId: input.sourceThreadId ?? null,
          turnId: input.turnId ?? null,
          recoveryRef: input.recoveryRef ?? null,
          deviceId: input.deviceId ?? null,
          selectionToken: input.selectionToken ?? null,
          operationScope: input.operationScope ?? null,
          messageId: input.messageId ?? null,
          editId: input.editId ?? null,
          returnDraft: input.returnDraft === true ? true : undefined,
          goalMode: input.goalMode === true ? true : undefined,
          backend: input.backend ?? null,
          preSendDraftBaseline: normalizePersistedDraftBaselineMeta(input.preSendDraftBaseline),
          scope: entryScope,
        });

        const nextTargetKey = pendingEntryTargetKey(nextEntry, ownerKey);
        // 无有效目标归属键（例如主面板 "main" 下既无 threadId 又非 create）直接拒绝写入，防跨会话单槽回退。
        if (!nextTargetKey) return false;
        const bucketKey = makeTargetBucketKey(ownerKey, nextTargetKey);
        const existingTargetEntry = get().pendingsByTarget[bucketKey];
        if (pendingEntriesEqual(existingTargetEntry ?? null, nextEntry)) {
          return false;
        }
        set({
          pendingsByTarget: { ...get().pendingsByTarget, [bucketKey]: nextEntry },
        });
        persistCurrentPending(entryScope);
        return true;
      },

      updatePendingState: (rawOwnerKey, clientMessageId, patch, authEpoch) => {
        const ownerKey = normalizeReceiptOwnerKey(rawOwnerKey);
        if (!ownerKey || !clientMessageId || isStaleAuthEpoch(authEpoch)) return false;
        const currentTargetPendings = get().pendingsByTarget;
        const prefix = `${ownerKey}::`;
        let matchedBucketKey = "";
        let sourceEntry: PendingReceiptEntry | null = null;
        for (const [bucketKey, entry] of Object.entries(currentTargetPendings)) {
          if (bucketKey.startsWith(prefix) && entry.clientMessageId === clientMessageId) {
            matchedBucketKey = bucketKey;
            sourceEntry = entry;
            break;
          }
        }
        if (!sourceEntry || !matchedBucketKey) return false;
        // 按 6072e9be6 恢复（LP-0037 C2-0603）：旧位置 features/conversation/pending.js:440 & 06-sidebar:6031
        // 发送已明确进入 failed 态后，草稿恢复出错不得再次把回执改回 unknown 或 sending。
        if (sourceEntry.state === "failed" && patch.state !== undefined && patch.state !== "failed") {
          return false;
        }

        const nextEntry: PendingReceiptEntry = Object.freeze({
          ...sourceEntry,
          ...patch,
          clientMessageId: sourceEntry.clientMessageId,
        });
        if (pendingEntriesEqual(sourceEntry, nextEntry)) return false;
        const nextTargetKey = pendingEntryTargetKey(nextEntry, ownerKey);
        const nextBucketKey = nextTargetKey ? makeTargetBucketKey(ownerKey, nextTargetKey) : matchedBucketKey;
        const nextTargetPendings: Record<string, PendingReceiptEntry> = { ...currentTargetPendings };
        if (nextBucketKey !== matchedBucketKey) delete nextTargetPendings[matchedBucketKey];
        nextTargetPendings[nextBucketKey] = nextEntry;
        set({ pendingsByTarget: nextTargetPendings });
        persistCurrentPending(nextEntry.scope);
        return true;
      },

      clearPending: (rawOwnerKey, clientMessageId) => {
        const ownerKey = normalizeReceiptOwnerKey(rawOwnerKey);
        if (!ownerKey) return false;
        if (clientMessageId === undefined) {
          // 主面板 "main" 未指定回执 ID 时严禁盲清所有会话；仅 side:<threadId> 允许按自身线程目标清理。
          const targetKey = resolveTargetKeyForOwner(ownerKey);
          return targetKey ? get().clearPendingForTarget(ownerKey, targetKey) : false;
        }
        const normalizedId = clientMessageId.trim();
        if (!normalizedId) return false;
        const currentTargetPendings = get().pendingsByTarget;
        const prefix = `${ownerKey}::`;
        const clearedEntries: PendingReceiptEntry[] = [];
        const nextTargetPendings: Record<string, PendingReceiptEntry> = { ...currentTargetPendings };
        for (const [bucketKey, entry] of Object.entries(currentTargetPendings)) {
          if (!bucketKey.startsWith(prefix)) continue;
          if (entry.clientMessageId === normalizedId || entry.receiptId === normalizedId) {
            delete nextTargetPendings[bucketKey];
            clearedEntries.push(entry);
          }
        }
        if (clearedEntries.length === 0) return false;
        const clearedIds = new Set<string>();
        for (const entry of clearedEntries) {
          if (entry.clientMessageId) clearedIds.add(entry.clientMessageId);
          if (entry.receiptId) clearedIds.add(entry.receiptId);
        }
        if (clearedIds.size > 0) {
          for (const [bucketKey, entry] of Object.entries(nextTargetPendings)) {
            if (clearedIds.has(entry.clientMessageId) || (entry.receiptId && clearedIds.has(entry.receiptId))) {
              delete nextTargetPendings[bucketKey];
            }
          }
        }
        finalizeClearedPending(clearedEntries, nextTargetPendings);
        return true;
      },

      clearPendingForTarget: (rawOwnerKey, rawTargetKey) => {
        const ownerKey = normalizeReceiptOwnerKey(rawOwnerKey);
        const targetKey = resolveTargetKeyForOwner(ownerKey, rawTargetKey);
        if (!ownerKey || !targetKey) return false;
        const bucketKey = makeTargetBucketKey(ownerKey, targetKey);
        const currentTargetPendings = get().pendingsByTarget;
        const entry = currentTargetPendings[bucketKey];
        if (!entry) return false;
        const nextTargetPendings: Record<string, PendingReceiptEntry> = { ...currentTargetPendings };
        delete nextTargetPendings[bucketKey];
        finalizeClearedPending([entry], nextTargetPendings);
        return true;
      },

      listPendingEntries: rawOwnerKey => {
        const filterOwner = rawOwnerKey !== undefined ? normalizeReceiptOwnerKey(rawOwnerKey) : null;
        if (rawOwnerKey !== undefined && !filterOwner) return [];
        const entries: PendingTargetEntry[] = [];
        for (const [bucketKey, entry] of Object.entries(get().pendingsByTarget)) {
          const parsed = parseTargetBucketKey(bucketKey);
          if (!parsed) continue;
          if (filterOwner && parsed.ownerKey !== filterOwner) continue;
          entries.push({ ownerKey: parsed.ownerKey as ReceiptOwnerKey, targetKey: parsed.targetKey, entry });
        }
        return entries;
      },

      setActivity: (rawOwnerKey, patch, authEpoch, rawTargetKey) => {
        const ownerKey = normalizeReceiptOwnerKey(rawOwnerKey);
        if (!ownerKey || !patch || isStaleAuthEpoch(authEpoch)) return false;

        const explicitTarget =
          typeof rawTargetKey === "string" ? rawTargetKey.trim() || null : rawTargetKey === null ? null : resolveTargetKeyForOwner(ownerKey) || undefined;
        const existing = get().owners[ownerKey];
        const base = existing ?? createInitialOwnerSlice(ownerKey);
        if (explicitTarget) {
          const bucketKey = makeTargetBucketKey(ownerKey, explicitTarget);
          const currentManual = get().manualTargetActivities;
          const cur = currentManual[bucketKey] ?? IDLE_RECEIPT_ACTIVITY;
          const nextBusy = typeof patch.busy === "boolean" ? patch.busy : cur.busy;
          const nextStopping = typeof patch.stopping === "boolean" ? patch.stopping : cur.stopping;
          const nextSending = typeof patch.sending === "boolean" ? patch.sending : cur.sending;
          const nextActiveTurnId = patch.activeTurnId !== undefined ? (patch.activeTurnId ? patch.activeTurnId.trim() || null : null) : cur.activeTurnId;
          const nextManual: ReceiptActivityState = stableActivityState(nextBusy, nextStopping, nextSending, nextActiveTurnId);
          const hasAnyActiveFlag = nextBusy || nextStopping || nextSending || Boolean(nextActiveTurnId);
          if (
            cur.busy === nextManual.busy &&
            cur.stopping === nextManual.stopping &&
            cur.sending === nextManual.sending &&
            cur.activeTurnId === nextManual.activeTurnId &&
            Boolean(currentManual[bucketKey]) === hasAnyActiveFlag
          ) {
            return false;
          }
          const nextManualMap: Record<string, ReceiptActivityState> = { ...currentManual };
          if (hasAnyActiveFlag) nextManualMap[bucketKey] = nextManual;
          else delete nextManualMap[bucketKey];
          const aggregated = aggregateOwnerActivityFromTargets(ownerKey, get().targetActivities, null, nextManualMap);
          set({
            manualTargetActivities: nextManualMap,
            owners: {
              ...get().owners,
              [ownerKey]: {
                ...base,
                activities: aggregated,
                activityTargetKey: aggregated === IDLE_RECEIPT_ACTIVITY ? null : hasAnyActiveFlag ? explicitTarget : base.activityTargetKey,
              },
            },
          });
          return true;
        }
        const prevTargetKey = base.activityTargetKey ?? null;
        // UI-026：若旧会话延迟收尾（如后台 stop finally 或迟到 idle 事件）显式携带旧 targetKey，且面板已切到新目标，禁止跨目标误改当前目标活动态。
        if (explicitTarget && prevTargetKey && explicitTarget !== prevTargetKey) {
          const isOnlyClearing =
            patch.busy !== true &&
            patch.stopping !== true &&
            patch.sending !== true &&
            (patch.activeTurnId === undefined || !patch.activeTurnId || !patch.activeTurnId.trim());
          if (isOnlyClearing) return false;
        }
        const cur = base.activities;
        const nextBusy = typeof patch.busy === "boolean" ? patch.busy : cur.busy;
        const nextStopping = typeof patch.stopping === "boolean" ? patch.stopping : cur.stopping;
        const nextSending = typeof patch.sending === "boolean" ? patch.sending : cur.sending;
        const nextActiveTurnId = patch.activeTurnId !== undefined ? (patch.activeTurnId ? patch.activeTurnId.trim() || null : null) : cur.activeTurnId;
        const nextActivity: ReceiptActivityState = stableActivityState(nextBusy, nextStopping, nextSending, nextActiveTurnId);
        const hasAnyActiveFlag = nextBusy || nextStopping || nextSending || Boolean(nextActiveTurnId);
        const nextTargetKey = !hasAnyActiveFlag ? null : explicitTarget !== undefined ? explicitTarget : prevTargetKey;

        if (
          existing &&
          cur.busy === nextActivity.busy &&
          cur.stopping === nextActivity.stopping &&
          cur.sending === nextActivity.sending &&
          cur.activeTurnId === nextActivity.activeTurnId &&
          prevTargetKey === nextTargetKey
        ) {
          return false;
        }
        commitOwner(ownerKey, { ...base, activities: nextActivity, activityTargetKey: nextTargetKey });
        return true;
      },

      clearActivity: rawOwnerKey => {
        const ownerKey = normalizeReceiptOwnerKey(rawOwnerKey);
        if (!ownerKey) return false;
        const existing = get().owners[ownerKey];
        const currentTargets = get().targetActivities;
        const prefix = `${ownerKey}::`;
        let clearedTargets = false;
        const nextTargets: Record<string, readonly ReceiptActivityToken[]> = { ...currentTargets };
        for (const bucketKey of Object.keys(currentTargets)) {
          if (bucketKey.startsWith(prefix)) {
            delete nextTargets[bucketKey];
            clearedTargets = true;
          }
        }
        const currentManual = get().manualTargetActivities;
        let clearedManual = false;
        const nextManual: Record<string, ReceiptActivityState> = { ...currentManual };
        for (const bucketKey of Object.keys(currentManual)) {
          if (bucketKey.startsWith(prefix)) {
            delete nextManual[bucketKey];
            clearedManual = true;
          }
        }
        if ((!existing || (existing.activities === IDLE_RECEIPT_ACTIVITY && !existing.activityTargetKey)) && !clearedTargets && !clearedManual) return false;
        set({
          ...(existing ? { owners: { ...get().owners, [ownerKey]: { ...existing, activities: IDLE_RECEIPT_ACTIVITY, activityTargetKey: null } } } : {}),
          ...(clearedTargets ? { targetActivities: nextTargets } : {}),
          ...(clearedManual ? { manualTargetActivities: nextManual } : {}),
        });
        return true;
      },

      // 按 6072e9be6 恢复（LP-0258）：旧位置 assets/harness/features/conversation/receipt-context.js:184-216
      // 按目标归属键登记/释放写活动令牌，并发发送彼此独立且单会话结束绝不误清仍在途的其他会话活动态。
      beginTargetActivity: (rawOwnerKey, rawTargetKey, kind = "write", authEpoch) => {
        const ownerKey = normalizeReceiptOwnerKey(rawOwnerKey);
        if (!ownerKey || isStaleAuthEpoch(authEpoch)) return () => {};
        const targetKey = typeof rawTargetKey === "string" ? rawTargetKey.trim() : "";
        const effectiveEpoch = typeof authEpoch === "number" ? authEpoch : get().authEpoch;
        const token: ReceiptActivityToken = Object.freeze({
          id: `act-${++activityTokenSeq}`,
          ownerKey,
          targetKey,
          kind,
          authEpoch: effectiveEpoch,
        });
        const bucketKey = makeTargetBucketKey(ownerKey, targetKey || "*");
        const currentTargets = get().targetActivities;
        const nextTargets: Record<string, readonly ReceiptActivityToken[]> = {
          ...currentTargets,
          [bucketKey]: [...(currentTargets[bucketKey] ?? []), token],
        };
        const base = getOrCreateOwner(ownerKey);
        const aggregated = aggregateOwnerActivityFromTargets(ownerKey, nextTargets, base.activities.activeTurnId);
        set({
          targetActivities: nextTargets,
          owners: { ...get().owners, [ownerKey]: { ...base, activities: aggregated } },
        });
        let released = false;
        return () => {
          if (released) return;
          released = true;
          const st = get();
          if (st.authEpoch !== effectiveEpoch) return;
          const bucket = st.targetActivities[bucketKey];
          if (!bucket || !bucket.some(item => item.id === token.id)) return;
          const remaining = bucket.filter(item => item.id !== token.id);
          const updatedTargets: Record<string, readonly ReceiptActivityToken[]> = { ...st.targetActivities };
          if (remaining.length > 0) updatedTargets[bucketKey] = remaining;
          else delete updatedTargets[bucketKey];
          const curOwner = st.owners[ownerKey];
          const nextAggregated = curOwner
            ? aggregateOwnerActivityFromTargets(ownerKey, updatedTargets, curOwner.activities.activeTurnId)
            : IDLE_RECEIPT_ACTIVITY;
          const nextOwners = curOwner
            ? {
                ...st.owners,
                [ownerKey]: {
                  ...curOwner,
                  activities: nextAggregated,
                  activityTargetKey: nextAggregated === IDLE_RECEIPT_ACTIVITY ? null : (curOwner.activityTargetKey ?? null),
                },
              }
            : st.owners;
          set({
            targetActivities: updatedTargets,
            owners: nextOwners,
          });
        };
      },

      setTargetActivityPhase: (rawOwnerKey, rawTargetKey, phase, authEpoch) => {
        const ownerKey = normalizeReceiptOwnerKey(rawOwnerKey);
        if (!ownerKey || isStaleAuthEpoch(authEpoch)) return false;
        const targetKey = typeof rawTargetKey === "string" ? rawTargetKey.trim() : "";
        const bucketKey = makeTargetBucketKey(ownerKey, targetKey || "*");
        const st = get();
        const bucket = st.targetActivities[bucketKey];
        if (!bucket || bucket.length === 0) return false;
        let changed = false;
        const nextBucket = bucket.map(token => {
          if (token.kind !== "send") return token;
          const nextPhase = phase === "syncing" ? "syncing" : undefined;
          if (token.phase === nextPhase) return token;
          changed = true;
          return Object.freeze({ ...token, phase: nextPhase });
        });
        if (!changed) return false;
        const nextTargets: Record<string, readonly ReceiptActivityToken[]> = { ...st.targetActivities, [bucketKey]: nextBucket };
        const curOwner = st.owners[ownerKey];
        const nextOwners = curOwner
          ? {
              ...st.owners,
              [ownerKey]: {
                ...curOwner,
                activities: aggregateOwnerActivityFromTargets(ownerKey, nextTargets, curOwner.activities.activeTurnId),
              },
            }
          : st.owners;
        set({ targetActivities: nextTargets, owners: nextOwners });
        return true;
      },

      getActivityForTarget: (rawOwnerKey, rawTargetKey) => {
        const ownerKey = normalizeReceiptOwnerKey(rawOwnerKey);
        if (!ownerKey) return IDLE_RECEIPT_ACTIVITY;
        const targetKey = resolveTargetKeyForOwner(ownerKey, rawTargetKey);
        const st = get();
        const owner = st.owners[ownerKey];
        if (targetKey) {
          const bucketKey = makeTargetBucketKey(ownerKey, targetKey);
          const matched = st.targetActivities[bucketKey];
          const manual = st.manualTargetActivities[bucketKey];
          if ((matched && matched.length > 0) || manual) {
            const reduced = matched && matched.length > 0 ? reduceActivityTokens(matched) : IDLE_RECEIPT_ACTIVITY;
            const legacyMatches = Boolean(owner && !owner.activityTargetKey);
            const busy = reduced.busy || Boolean(manual?.busy);
            const stopping = reduced.stopping || Boolean(manual?.stopping) || Boolean(legacyMatches && owner?.activities.stopping === true);
            const sending = reduced.sending || Boolean(manual?.sending);
            const activeTurnId = manual?.activeTurnId ?? (legacyMatches ? (owner?.activities.activeTurnId ?? null) : null);
            return stableActivityState(busy, stopping, sending, activeTurnId, reduced.sendingPhase);
          }
        }
        const prefix = `${ownerKey}::`;
        for (const [bucketKey, tokens] of Object.entries(st.targetActivities)) {
          if (bucketKey.startsWith(prefix) && tokens.length > 0) {
            return IDLE_RECEIPT_ACTIVITY;
          }
        }
        for (const bucketKey of Object.keys(st.manualTargetActivities)) {
          if (bucketKey.startsWith(prefix)) {
            return IDLE_RECEIPT_ACTIVITY;
          }
        }
        if (!owner || owner.activities === IDLE_RECEIPT_ACTIVITY) return IDLE_RECEIPT_ACTIVITY;
        // UI-026：若面板级活动态已绑定明确目标键（如上一会话），查询新建会话或其他会话目标时严禁跨目标回退泄漏。
        if (owner.activityTargetKey && targetKey && owner.activityTargetKey !== targetKey) {
          return IDLE_RECEIPT_ACTIVITY;
        }
        return owner.activities;
      },

      getPendingForTarget: (rawOwnerKey, rawTargetKey) => {
        const ownerKey = normalizeReceiptOwnerKey(rawOwnerKey);
        const targetKey = resolveTargetKeyForOwner(ownerKey, rawTargetKey);
        if (!ownerKey || !targetKey) return null;
        return get().pendingsByTarget[makeTargetBucketKey(ownerKey, targetKey)] ?? null;
      },

      getBlockingPendingForTarget: (rawOwnerKey, rawTargetKey) => {
        const ownerKey = normalizeReceiptOwnerKey(rawOwnerKey);
        const targetKey = resolveTargetKeyForOwner(ownerKey, rawTargetKey);
        if (!ownerKey || !targetKey) return null;
        const pendings = get().pendingsByTarget;
        const own = pendings[makeTargetBucketKey(ownerKey, targetKey)];
        if (own && own.state !== "failed") return own;
        // 同一线程同时在主面板与右侧多标签侧边栏打开时共享防重保护，阻断跨面板对同一会话并发双发，跨会话仍严格隔离。
        const tid = extractThreadIdFromTargetKey(targetKey);
        if (tid) {
          const peerOwner = ownerKey === MAIN_RECEIPT_OWNER_KEY ? sideReceiptOwnerKey(tid) : MAIN_RECEIPT_OWNER_KEY;
          const peer = pendings[makeTargetBucketKey(peerOwner, targetKey)];
          if (peer && peer.state !== "failed") return peer;
        }
        return null;
      },

      findPendingByReceiptId: (rawOwnerKey, rawReceiptId) => {
        const ownerKey = normalizeReceiptOwnerKey(rawOwnerKey);
        const receiptId = typeof rawReceiptId === "string" ? rawReceiptId.trim() : "";
        if (!ownerKey || !receiptId) return null;
        const prefix = `${ownerKey}::`;
        for (const [bucketKey, entry] of Object.entries(get().pendingsByTarget)) {
          if (!bucketKey.startsWith(prefix)) continue;
          if (entry.receiptId === receiptId || entry.clientMessageId === receiptId) return entry;
        }
        return null;
      },

      getApprovalsForThread: (rawOwnerKey, rawThreadId) => {
        const ownerKey = normalizeReceiptOwnerKey(rawOwnerKey);
        const tid = normalizedThreadKey(rawThreadId);
        if (!ownerKey || !tid) return EMPTY_APPROVALS;
        const approvals = get().owners[ownerKey]?.approvals;
        if (!approvals || approvals.length === 0) return EMPTY_APPROVALS;
        const matched = approvals.filter(entry => matchesEntryThread(entry.threadId, ownerKey, tid, true));
        return matched.length === approvals.length ? approvals : matched.length > 0 ? matched : EMPTY_APPROVALS;
      },

      getQuestionsForThread: (rawOwnerKey, rawThreadId) => {
        const ownerKey = normalizeReceiptOwnerKey(rawOwnerKey);
        const tid = normalizedThreadKey(rawThreadId);
        if (!ownerKey || !tid) return EMPTY_QUESTIONS;
        const questions = get().owners[ownerKey]?.questions;
        if (!questions || questions.length === 0) return EMPTY_QUESTIONS;
        const matched = questions.filter(entry => matchesEntryThread(entry.threadId, ownerKey, tid, true));
        return matched.length === questions.length ? questions : matched.length > 0 ? matched : EMPTY_QUESTIONS;
      },

      getConfirmedMessagesForThread: (rawOwnerKey, rawThreadId) => {
        const ownerKey = normalizeReceiptOwnerKey(rawOwnerKey);
        const tid = normalizedThreadKey(rawThreadId);
        if (!ownerKey || !tid) return EMPTY_CONFIRMED_MESSAGES;
        const records = get().owners[ownerKey]?.confirmedMessages;
        if (!records || records.length === 0) return EMPTY_CONFIRMED_MESSAGES;
        const matched = records.filter(entry => matchesEntryThread(entry.threadId, ownerKey, tid, false));
        return matched.length === records.length ? records : matched.length > 0 ? matched : EMPTY_CONFIRMED_MESSAGES;
      },

      clearConfirmedMessagesForThread: (rawOwnerKey, rawThreadId) => {
        const ownerKey = normalizeReceiptOwnerKey(rawOwnerKey);
        const tid = normalizedThreadKey(rawThreadId);
        if (!ownerKey || !tid) return 0;
        const existing = get().owners[ownerKey];
        if (!existing || existing.confirmedMessages.length === 0) return 0;
        const remaining = existing.confirmedMessages.filter(entry => !matchesEntryThread(entry.threadId, ownerKey, tid, false));
        const removed = existing.confirmedMessages.length - remaining.length;
        if (removed === 0) return 0;
        commitOwner(ownerKey, {
          ...existing,
          confirmedMessages: remaining.length > 0 ? remaining : EMPTY_CONFIRMED_MESSAGES,
        });
        return removed;
      },

      pushDeferredError: (rawOwnerKey, input) => {
        const ownerKey = normalizeReceiptOwnerKey(rawOwnerKey);
        if (!ownerKey || !input || isStaleAuthEpoch(input.authEpoch)) return false;
        const turnId = typeof input.turnId === "string" ? input.turnId.trim() : "";
        const message = typeof input.message === "string" ? input.message.trim() : "";
        if (!turnId || !message) return false;

        const existing = get().owners[ownerKey];
        const base = existing ?? createInitialOwnerSlice(ownerKey);
        const existingIndex = base.deferredErrors.findIndex(item => item.turnId === turnId);
        const nextEntry: DeferredErrorEntry = Object.freeze({
          turnId,
          message,
          code: input.code ?? null,
          threadId: input.threadId ?? null,
          createdAt: typeof input.createdAt === "number" && Number.isFinite(input.createdAt) ? input.createdAt : now(),
        });

        // 按 turnId 去重：同 turnId 重复错误原位覆盖，完全相同时跳过写入
        if (existingIndex >= 0) {
          const prev = base.deferredErrors[existingIndex]!;
          if (prev.message === nextEntry.message && prev.code === nextEntry.code && prev.threadId === nextEntry.threadId) {
            return false;
          }
          const updated = [...base.deferredErrors];
          updated[existingIndex] = nextEntry;
          commitOwner(ownerKey, { ...base, deferredErrors: updated });
          return true;
        }

        commitOwner(ownerKey, {
          ...base,
          deferredErrors: [...base.deferredErrors, nextEntry],
        });
        return true;
      },

      dismissDeferredError: (rawOwnerKey, turnId) => {
        const ownerKey = normalizeReceiptOwnerKey(rawOwnerKey);
        const normalizedTurnId = typeof turnId === "string" ? turnId.trim() : "";
        if (!ownerKey || !normalizedTurnId) return false;
        const existing = get().owners[ownerKey];
        if (!existing || !existing.deferredErrors.some(item => item.turnId === normalizedTurnId)) return false;
        const remaining = existing.deferredErrors.filter(item => item.turnId !== normalizedTurnId);
        commitOwner(ownerKey, {
          ...existing,
          deferredErrors: remaining.length > 0 ? remaining : EMPTY_DEFERRED_ERRORS,
        });
        return true;
      },

      consumeDeferredErrors: rawOwnerKey => {
        const ownerKey = normalizeReceiptOwnerKey(rawOwnerKey);
        if (!ownerKey) return EMPTY_DEFERRED_ERRORS;
        const existing = get().owners[ownerKey];
        if (!existing || existing.deferredErrors.length === 0) return EMPTY_DEFERRED_ERRORS;
        const consumed = existing.deferredErrors;
        commitOwner(ownerKey, { ...existing, deferredErrors: EMPTY_DEFERRED_ERRORS });
        return consumed;
      },

      // 按 6072e9be6 恢复（LP-0065 / LP-0078）：旧位置 scripts/harness-ui-state/06-sidebar:5048 & 20-theme:3569-3784
      // 仅消费目标会话的延迟错误并保留其他会话待补显记录；已退役/删除会话的错误直接丢弃，不覆盖删除成功提示。
      consumeDeferredErrorsForThread: (rawOwnerKey, rawThreadId, consumeOptions = {}) => {
        const ownerKey = normalizeReceiptOwnerKey(rawOwnerKey);
        const targetId = normalizedThreadKey(rawThreadId);
        if (!ownerKey || !targetId) return EMPTY_DEFERRED_ERRORS;
        const existing = get().owners[ownerKey];
        if (!existing || existing.deferredErrors.length === 0) return EMPTY_DEFERRED_ERRORS;
        const isRetired = consumeOptions.isRetired;
        const matched: DeferredErrorEntry[] = [];
        const remaining: DeferredErrorEntry[] = [];
        for (const item of existing.deferredErrors) {
          const itemThreadId = normalizedThreadKey(item.threadId);
          if (itemThreadId && isRetired?.(itemThreadId)) {
            continue;
          }
          if (itemThreadId === targetId) {
            matched.push(item);
          } else {
            remaining.push(item);
          }
        }
        if (remaining.length !== existing.deferredErrors.length) {
          commitOwner(ownerKey, {
            ...existing,
            deferredErrors: remaining.length > 0 ? remaining : EMPTY_DEFERRED_ERRORS,
          });
        }
        return matched.length > 0 ? matched : EMPTY_DEFERRED_ERRORS;
      },

      // 按 6072e9be6 恢复（LP-0065 C2-0588）：旧位置 scripts/harness-ui-state/06-sidebar:5048
      // 会话删除/退役后立即清理该会话在全部面板中已入队的延迟错误，避免迟到提示覆盖删除成功通知。
      discardDeferredErrorsForThread: rawThreadId => {
        const targetId = normalizedThreadKey(rawThreadId);
        if (!targetId) return 0;
        const currentOwners = get().owners;
        let nextOwners: Record<string, ReceiptOwnerSlice> | null = null;
        let removedCount = 0;
        for (const [ownerKey, slice] of Object.entries(currentOwners)) {
          if (slice.deferredErrors.length === 0) continue;
          const remaining = slice.deferredErrors.filter(item => normalizedThreadKey(item.threadId) !== targetId);
          const diff = slice.deferredErrors.length - remaining.length;
          if (diff === 0) continue;
          removedCount += diff;
          if (!nextOwners) nextOwners = { ...currentOwners };
          nextOwners[ownerKey] = {
            ...slice,
            deferredErrors: remaining.length > 0 ? remaining : EMPTY_DEFERRED_ERRORS,
          };
        }
        if (nextOwners) {
          set({ owners: nextOwners });
        }
        return removedCount;
      },

      clearDeferredErrors: rawOwnerKey => {
        const ownerKey = normalizeReceiptOwnerKey(rawOwnerKey);
        if (!ownerKey) return false;
        const existing = get().owners[ownerKey];
        if (!existing || existing.deferredErrors.length === 0) return false;
        commitOwner(ownerKey, { ...existing, deferredErrors: EMPTY_DEFERRED_ERRORS });
        return true;
      },

      setApprovalsAndQuestions: (rawOwnerKey, input) => {
        const ownerKey = normalizeReceiptOwnerKey(rawOwnerKey);
        if (!ownerKey || !input || isStaleAuthEpoch(input.authEpoch)) return false;

        const base = getOrCreateOwner(ownerKey);
        const versionCheck = advanceBlockingRequestVersion(base, input.requestsEpoch, input.requestsRevision);
        if (!versionCheck.accepted) return false;

        const nextApprovals = input.approvals ? [...input.approvals] : base.approvals;
        const nextQuestions = input.questions ? [...input.questions] : base.questions;
        const versionChanged =
          versionCheck.nextVersion?.epoch !== base.blockingRequestsVersion?.epoch ||
          versionCheck.nextVersion?.revision !== base.blockingRequestsVersion?.revision ||
          versionCheck.nextRetired.length !== base.retiredRequestEpochs.length;
        // 按 6072e9be6 恢复（LP-0068）：旧位置 scripts/harness-ui-state/08-reconnect-side-drafts.case.mjs:4929-4984
        // 审批与提问签名及版本均未变化时跳过提交，避免无变化触发重复侧栏重绘。
        if (!versionChanged && requestListsSignature(base.approvals, base.questions) === requestListsSignature(nextApprovals, nextQuestions)) {
          return false;
        }

        commitOwner(ownerKey, {
          ...base,
          approvals: nextApprovals.length > 0 ? nextApprovals : EMPTY_APPROVALS,
          questions: nextQuestions.length > 0 ? nextQuestions : EMPTY_QUESTIONS,
          blockingRequestsVersion: versionCheck.nextVersion,
          retiredRequestEpochs: versionCheck.nextRetired,
        });
        return true;
      },

      ingestProtocolRequests: (rawOwnerKey, rawRequests, ingestOptions = {}) => {
        const ownerKey = normalizeReceiptOwnerKey(rawOwnerKey);
        if (!ownerKey || !Array.isArray(rawRequests) || isStaleAuthEpoch(ingestOptions.authEpoch)) return false;
        // 按 6072e9be6 恢复（LP-0238）：旧位置 assets/harness/features/approval-requests.js:66
        if (ingestOptions.requestsKnown === false) return false;

        const base = getOrCreateOwner(ownerKey);
        const partition = ingestOptions.partition ?? "all";
        const threadId = normalizedThreadKey(ingestOptions.threadId);
        const tracker = threadId ? get().threadRequestTrackers[threadId] : undefined;
        const hasReadGeneration = typeof ingestOptions.readGeneration === "number";
        const isStaleReadGeneration = hasReadGeneration && tracker !== undefined && ingestOptions.readGeneration !== tracker.generation;
        const incomingEpoch = typeof ingestOptions.requestsEpoch === "string" && ingestOptions.requestsEpoch.trim() ? ingestOptions.requestsEpoch.trim() : null;
        const incomingRevision =
          typeof ingestOptions.requestsRevision === "number" && Number.isSafeInteger(ingestOptions.requestsRevision) ? ingestOptions.requestsRevision : null;
        const incomingVersioned = incomingEpoch !== null && incomingRevision !== null;

        let effectiveCompletedIds: readonly string[] = tracker?.completedIds ?? [];
        let nextTrackerEpoch: string | null = tracker?.epoch ?? null;
        let nextTrackerRevision: number | null = tracker?.revision ?? null;
        let nextTrackerRetiredEpochs: readonly string[] = tracker?.retiredEpochs ?? EMPTY_RETIRED_REQUEST_EPOCHS;
        if (threadId && incomingVersioned && partition !== "async") {
          // 按 6072e9be6 恢复（LP-0235）：旧位置 assets/harness/features/approval-requests.js:46-116
          // 按 threadId 跨主会话与侧边会话共享 requestsEpoch / requestsRevision 门控，防止旧快照在不同面板复活已处理请求。
          if (tracker?.retiredEpochs.includes(incomingEpoch)) {
            return false;
          }
          if (tracker?.epoch === incomingEpoch && tracker.revision !== null && incomingRevision < tracker.revision) {
            return false;
          }
          if (incomingEpoch !== tracker?.epoch) {
            // 仅当 tracker 之前已有另一个旧 epoch 时，跨 requestsEpoch 的迟到旧读直接拒绝；
            // 若之前为 null（例如首读在途或未打开线程先收到 serverRequest/resolved），继续过滤 completedIds 以保留未结案的审批与问题（LP-0227 / LP-0234）。
            if (tracker?.epoch !== null && tracker?.epoch !== undefined) {
              if (isStaleReadGeneration) return false;
              effectiveCompletedIds = [];
              nextTrackerRetiredEpochs = [...nextTrackerRetiredEpochs, tracker.epoch];
            }
            nextTrackerEpoch = incomingEpoch;
            nextTrackerRevision = incomingRevision;
          } else {
            nextTrackerRevision = tracker.revision !== null ? Math.max(tracker.revision, incomingRevision) : incomingRevision;
          }
        } else if (threadId && incomingVersioned && incomingEpoch !== tracker?.epoch) {
          if (tracker?.epoch !== null && tracker?.epoch !== undefined) {
            if (isStaleReadGeneration) return false;
            effectiveCompletedIds = [];
          }
          nextTrackerEpoch = incomingEpoch;
        }

        let nextVersion = base.blockingRequestsVersion;
        let nextRetired = base.retiredRequestEpochs;
        let versionChanged = false;

        if (partition !== "async") {
          const versionCheck = advanceBlockingRequestVersion(base, ingestOptions.requestsEpoch, ingestOptions.requestsRevision);
          if (!versionCheck.accepted) return false;
          versionChanged =
            versionCheck.nextVersion?.epoch !== base.blockingRequestsVersion?.epoch ||
            versionCheck.nextVersion?.revision !== base.blockingRequestsVersion?.revision ||
            versionCheck.nextRetired.length !== base.retiredRequestEpochs.length;
          nextVersion = versionCheck.nextVersion;
          nextRetired = versionCheck.nextRetired;
        }

        // 按 6072e9be6 恢复（LP-0227 / LP-0234）：过滤已提前结案（serverRequest/resolved 或问答已回复）的请求，零 TypeError 且不复活已处理项。
        const filteredRawRequests =
          effectiveCompletedIds.length > 0
            ? rawRequests.filter(req => !effectiveCompletedIds.includes(requestCompletedKey(req?.id as string | number)))
            : rawRequests;

        // 直接委托原样迁移真源 `protocol/approval-state.ts::replaceApprovalRequests` 按 blocking / async / all 分区替换，互不抹除另一分区请求。
        const target = {
          requests: [
            ...base.approvals.map(a => ({ id: a.id, method: a.method, threadId: a.threadId, status: a.status, params: a.params })),
            ...base.questions.map(q => ({ id: q.id, method: q.method, threadId: q.threadId, status: q.status, params: q.params })),
          ],
        };
        const hasTrackedEpoch = tracker?.epoch !== null && tracker?.epoch !== undefined;
        const sameVersionStaleRead =
          isStaleReadGeneration &&
          incomingVersioned &&
          hasTrackedEpoch &&
          tracker.epoch === incomingEpoch &&
          tracker.revision !== null &&
          incomingRevision <= tracker.revision;
        if (partition === "all") {
          replaceApprovalRequests(target, filteredRawRequests, "blocking");
          // 按 6072e9be6 恢复（LP-0229）：旧位置 assets/harness/features/approval-requests.js:128-144
          // 同一 requestsEpoch/requestsRevision 下，仅当本次读取期间无更新快照/结案推进（!isStaleReadGeneration）时同步异步问答，
          // 防止陈旧读取复活其他端已回答的异步问答（即便本地已清空异步列表也不复活）；首次加载尚未建立 epoch 时仍写入已过滤 completedIds 的剩余题。
          if ((!isStaleReadGeneration || (!hasTrackedEpoch && base.questions.length === 0)) && !sameVersionStaleRead) {
            replaceApprovalRequests(target, filteredRawRequests, "async");
          }
        } else {
          replaceApprovalRequests(target, filteredRawRequests, partition);
        }
        const mergedClassified = classifyProtocolRequests(target.requests, ingestOptions.threadId ?? null);
        // 按 6072e9be6 恢复（LP-0451 / LP-0232）：重读 /api/read/thread 返回相同未结案请求时保留本地 submitting / confirming 态，防止覆盖「核对状态」入口。
        const prevApprovalStatusById = new Map(base.approvals.map(a => [a.id, a.status] as const));
        const prevQuestionStatusById = new Map(base.questions.map(q => [q.id, q.status] as const));
        const nextApprovals = mergedClassified.approvals.map(a => {
          const prevStatus = prevApprovalStatusById.get(a.id);
          return a.status === "pending" && (prevStatus === "confirming" || prevStatus === "submitting") ? { ...a, status: prevStatus } : a;
        });
        const nextQuestions = mergedClassified.questions.map(q => {
          const prevStatus = prevQuestionStatusById.get(q.id);
          return q.status === "pending" && (prevStatus === "confirming" || prevStatus === "submitting") ? { ...q, status: prevStatus } : q;
        });
        const prevSig = requestListsSignature(base.approvals, base.questions);
        const nextSig = requestListsSignature(nextApprovals, nextQuestions);
        const listChanged = prevSig !== nextSig;
        const includesAsyncSnapshot =
          partition !== "blocking" && (incomingVersioned || ingestOptions.requestsKnown === true) && !isStaleReadGeneration && !sameVersionStaleRead;

        if (!listChanged && (isStaleReadGeneration || !versionChanged)) {
          if (threadId && includesAsyncSnapshot) {
            const currentTrackers = get().threadRequestTrackers;
            const prevTracker = currentTrackers[threadId] ?? { generation: 0, completedIds: [], epoch: null, revision: null, retiredEpochs: [] };
            set({
              threadRequestTrackers: {
                ...currentTrackers,
                [threadId]: Object.freeze({
                  ...prevTracker,
                  authoritativeAsyncQuestionIds: Object.freeze(nextQuestions.filter(q => q.isAsync).map(q => q.id)),
                  asyncSnapshotSeq: (prevTracker.asyncSnapshotSeq ?? 0) + 1,
                }),
              },
            });
          }
          return false;
        }

        commitOwner(ownerKey, {
          ...base,
          approvals: nextApprovals.length > 0 ? nextApprovals : EMPTY_APPROVALS,
          questions: nextQuestions.length > 0 ? nextQuestions : EMPTY_QUESTIONS,
          blockingRequestsVersion: nextVersion,
          retiredRequestEpochs: nextRetired,
        });
        if (threadId) {
          const currentTrackers = get().threadRequestTrackers;
          const prevTracker = currentTrackers[threadId] ?? { generation: 0, completedIds: [], epoch: null, revision: null, retiredEpochs: [] };
          set({
            threadRequestTrackers: {
              ...currentTrackers,
              [threadId]: Object.freeze({
                generation: listChanged ? prevTracker.generation + 1 : prevTracker.generation,
                completedIds: effectiveCompletedIds,
                epoch: nextTrackerEpoch ?? prevTracker.epoch,
                revision: nextTrackerRevision ?? prevTracker.revision,
                retiredEpochs: nextTrackerRetiredEpochs.length > 0 ? nextTrackerRetiredEpochs : prevTracker.retiredEpochs,
                authoritativeAsyncQuestionIds: includesAsyncSnapshot
                  ? Object.freeze(nextQuestions.filter(q => q.isAsync).map(q => q.id))
                  : (prevTracker.authoritativeAsyncQuestionIds ?? null),
                asyncSnapshotSeq: includesAsyncSnapshot ? (prevTracker.asyncSnapshotSeq ?? 0) + 1 : (prevTracker.asyncSnapshotSeq ?? 0),
              }),
            },
          });
        }
        return listChanged || versionChanged;
      },

      resetOwnerRequests: rawOwnerKey => {
        const ownerKey = normalizeReceiptOwnerKey(rawOwnerKey);
        if (!ownerKey) return false;
        const existing = get().owners[ownerKey];
        if (!existing) return false;
        // UI-026：主面板切换会话或进入新建会话时，同步清除未绑定在途目标令牌的遗留面板级活动态（busy / stopping / sending / activeTurnId），
        // 仅保留真实仍在途的 targetActivities 聚合结果与各会话自身有 finally 释放保障的在途 stopping，彻底杜绝遗留忙态跨会话污染。
        const reconciledActivities = aggregateOwnerActivityFromTargets(ownerKey, get().targetActivities, null, {});
        const prefix = `${ownerKey}::`;
        const currentManual = get().manualTargetActivities;
        let nextManual: Record<string, ReceiptActivityState> | null = null;
        for (const [bucketKey, act] of Object.entries(currentManual)) {
          if (!bucketKey.startsWith(prefix) || !act) continue;
          if (act.busy || act.sending) {
            if (!nextManual) nextManual = { ...currentManual };
            if (act.stopping || act.activeTurnId) {
              nextManual[bucketKey] = stableActivityState(false, act.stopping, false, act.activeTurnId);
            } else {
              delete nextManual[bucketKey];
            }
          }
        }
        const requestsClean =
          existing.approvals.length === 0 &&
          existing.questions.length === 0 &&
          existing.blockingRequestsVersion === null &&
          existing.retiredRequestEpochs.length === 0;
        const activityClean = existing.activities === reconciledActivities && (existing.activityTargetKey ?? null) === null;
        if (requestsClean && activityClean && !nextManual) {
          return false;
        }
        // 主会话面板跨会话/跨后端切换时必须重置请求快照与 epoch 门控，
        // 避免前序后端的实例级 requestsEpoch 被写入 retiredRequestEpochs 后永久丢弃切回原后端的审批/问答请求。
        set({
          ...(nextManual ? { manualTargetActivities: nextManual } : {}),
          owners: {
            ...get().owners,
            [ownerKey]: {
              ...existing,
              activities: reconciledActivities,
              activityTargetKey: null,
              approvals: EMPTY_APPROVALS,
              questions: EMPTY_QUESTIONS,
              blockingRequestsVersion: null,
              retiredRequestEpochs: EMPTY_RETIRED_REQUEST_EPOCHS,
            },
          },
        });
        return true;
      },

      getThreadRequestGeneration: rawThreadId => {
        const tid = normalizedThreadKey(rawThreadId);
        return tid ? (get().threadRequestTrackers[tid]?.generation ?? 0) : 0;
      },

      // 按 6072e9be6 恢复（LP-0227 / LP-0234）：旧位置 assets/harness/features/approval-requests.js:164-195
      // 未打开线程收到 serverRequest/resolved 时，在 requests===null 下零崩溃记录 completedIds 并递增 generation，同时同步清理已挂载 owner。
      recordResolvedRequest: (rawThreadId, requestId, authEpoch) => {
        if (isStaleAuthEpoch(authEpoch)) return false;
        const tid = normalizedThreadKey(rawThreadId);
        const targetId = String(requestId ?? "").trim();
        if (!tid || !targetId) return false;

        const prevCompleted = get().threadRequestTrackers[tid]?.completedIds ?? [];
        const completedKey = requestCompletedKey(requestId);
        const alreadyRecorded = prevCompleted.includes(completedKey);
        recordThreadCompleted(tid, requestId);

        const currentOwners = get().owners;
        let nextOwners: Record<string, ReceiptOwnerSlice> | null = null;
        let removedAny = false;
        for (const [ownerKey, slice] of Object.entries(currentOwners)) {
          const matchesThread = (entry: { readonly threadId: string | null }) => entry.threadId === null || entry.threadId === tid;
          const hasApproval = slice.approvals.some(item => item.id === targetId && matchesThread(item));
          const hasQuestion = slice.questions.some(item => item.id === targetId && matchesThread(item));
          if (!hasApproval && !hasQuestion) continue;
          if (!nextOwners) nextOwners = { ...currentOwners };
          const nextApprovals = hasApproval ? slice.approvals.filter(item => !(item.id === targetId && matchesThread(item))) : slice.approvals;
          const nextQuestions = hasQuestion ? slice.questions.filter(item => !(item.id === targetId && matchesThread(item))) : slice.questions;
          nextOwners[ownerKey] = {
            ...slice,
            approvals: nextApprovals.length > 0 ? nextApprovals : EMPTY_APPROVALS,
            questions: nextQuestions.length > 0 ? nextQuestions : EMPTY_QUESTIONS,
          };
          removedAny = true;
        }
        if (nextOwners) {
          set({ owners: nextOwners });
        }
        return removedAny || !alreadyRecorded;
      },

      resolveRequest: (rawOwnerKey, requestId, resolveOptions) => {
        if (isStaleAuthEpoch(resolveOptions?.authEpoch)) return false;
        const ownerKey = normalizeReceiptOwnerKey(rawOwnerKey);
        const targetId = String(requestId ?? "").trim();
        if (!ownerKey || !targetId) return false;
        const existing = get().owners[ownerKey];

        const matchedApproval = existing?.approvals.find(item => item.id === targetId);
        const matchedQuestion = existing?.questions.find(item => item.id === targetId);
        const inferredThreadId =
          normalizedThreadKey(resolveOptions?.threadId) ??
          normalizedThreadKey(ownerKey.startsWith("side:") ? ownerKey.slice("side:".length) : null) ??
          normalizedThreadKey(matchedApproval?.threadId) ??
          normalizedThreadKey(matchedQuestion?.threadId);

        if (inferredThreadId) {
          recordThreadCompleted(inferredThreadId, requestId);
        }
        if (!existing) return Boolean(inferredThreadId);

        const hasApproval = Boolean(matchedApproval);
        const hasQuestion = Boolean(matchedQuestion);
        if (!hasApproval && !hasQuestion) return Boolean(inferredThreadId);

        const nextApprovals = hasApproval ? existing.approvals.filter(item => item.id !== targetId) : existing.approvals;
        const nextQuestions = hasQuestion ? existing.questions.filter(item => item.id !== targetId) : existing.questions;
        commitOwner(ownerKey, {
          ...existing,
          approvals: nextApprovals.length > 0 ? nextApprovals : EMPTY_APPROVALS,
          questions: nextQuestions.length > 0 ? nextQuestions : EMPTY_QUESTIONS,
        });
        return true;
      },

      recordConfirmedMessage: (rawOwnerKey, record, authEpoch) => {
        const ownerKey = normalizeReceiptOwnerKey(rawOwnerKey);
        if (!ownerKey || isStaleAuthEpoch(authEpoch)) return false;
        // 发送中、引导中、仅确认入队或结果未知消息绝不录入已确认展示池
        if (!isConfirmedRecordAllowedInTranscript(record)) return false;

        const base = getOrCreateOwner(ownerKey);
        const normalizedRecordThreadId = typeof record.threadId === "string" ? record.threadId.trim() || null : record.threadId;
        const incomingIdentities = new Set(collectConfirmedRecordIdentities(record));
        const index = base.confirmedMessages.findIndex(item => {
          if (item.clientMessageId === record.clientMessageId) return true;
          const itemTid = typeof item.threadId === "string" ? item.threadId.trim() : "";
          if (normalizedRecordThreadId && itemTid && itemTid !== normalizedRecordThreadId) return false;
          return collectConfirmedRecordIdentities(item).some(id => incomingIdentities.has(id));
        });
        const existingRecord = index >= 0 ? base.confirmedMessages[index] : undefined;
        const nextOrder =
          typeof record.confirmationOrder === "number"
            ? record.confirmationOrder
            : typeof existingRecord?.confirmationOrder === "number"
              ? existingRecord.confirmationOrder
              : base.confirmedMessages.reduce((max, item) => Math.max(max, item.confirmationOrder ?? 0), 0) + 1;
        const existingWasNativeMatched = existingRecord?.nativeMatched === true;
        const alreadyNativeMatched = existingWasNativeMatched || record.nativeMatched === true;
        const hasExistingRealTurn =
          typeof existingRecord?.turnId === "string" && existingRecord.turnId.length > 0 && !existingRecord.turnId.startsWith("remote-confirmed-turn:");
        const hasIncomingRealTurn = typeof record.turnId === "string" && record.turnId.length > 0 && !record.turnId.startsWith("remote-confirmed-turn:");
        const resolvedTurnId =
          existingWasNativeMatched && hasExistingRealTurn
            ? existingRecord.turnId
            : hasIncomingRealTurn
              ? record.turnId
              : (existingRecord?.turnId ?? record.turnId ?? null);
        const hasExistingRealNativeId =
          typeof existingRecord?.nativeId === "string" && existingRecord.nativeId.length > 0 && !existingRecord.nativeId.startsWith("remote-confirmed-input:");
        const resolvedNativeId =
          existingWasNativeMatched && hasExistingRealNativeId ? existingRecord.nativeId : (record.nativeId ?? existingRecord?.nativeId ?? null);
        const resolvedTurnTerminal =
          existingRecord?.nativeTurnTerminal === true || record.nativeTurnTerminal === true
            ? true
            : (record.nativeTurnTerminal ?? existingRecord?.nativeTurnTerminal);
        const resolvedTurnSeq =
          typeof existingRecord?.nativeTurnSeq === "number"
            ? existingRecord.nativeTurnSeq
            : typeof record.nativeTurnSeq === "number"
              ? record.nativeTurnSeq
              : undefined;
        // MUST-4 / MUST-R2-1：互补合并原生正式身份与富字段，并维持 nativeMatched=true 后单向不可逆清除 pendingSteering
        const resolvedItem = mergeConfirmedRecordItems({ existingRecord, incomingRecord: record, alreadyNativeMatched });
        const resolvedContent = hasNonEmptyArray(record.content)
          ? record.content
          : hasNonEmptyArray(existingRecord?.content)
            ? existingRecord.content
            : record.content;
        const resolvedSentAtMs = readValidSentAtMs(record.sentAtMs) ?? readValidSentAtMs(existingRecord?.sentAtMs);
        const normalized: ConfirmedMessageRecord = {
          ...(existingRecord ?? {}),
          ...record,
          ...(normalizedRecordThreadId !== undefined ? { threadId: normalizedRecordThreadId } : {}),
          clientMessageId: existingRecord?.clientMessageId || record.clientMessageId,
          turnId: resolvedTurnId,
          messageId: record.messageId ?? existingRecord?.messageId ?? null,
          nativeId: resolvedNativeId,
          text: record.text !== undefined ? record.text : existingRecord?.text,
          ...(resolvedContent !== undefined ? { content: resolvedContent } : {}),
          ...(resolvedSentAtMs !== undefined ? { sentAtMs: resolvedSentAtMs } : {}),
          ...(resolvedItem !== undefined ? { item: resolvedItem } : {}),
          confirmationOrder: nextOrder,
          confirmed: true,
          ...(alreadyNativeMatched
            ? {
                nativeMatched: true,
                pendingSteering: undefined,
                ...(resolvedTurnTerminal !== undefined ? { nativeTurnTerminal: resolvedTurnTerminal } : {}),
                ...(resolvedTurnSeq !== undefined ? { nativeTurnSeq: resolvedTurnSeq } : {}),
              }
            : {}),
        };

        if (index >= 0) {
          const updated = [...base.confirmedMessages];
          updated[index] = normalized;
          commitOwner(ownerKey, { ...base, confirmedMessages: pruneConfirmed(updated) });
        } else {
          commitOwner(ownerKey, { ...base, confirmedMessages: pruneConfirmed([...base.confirmedMessages, normalized]) });
        }
        return true;
      },

      recordAcceptedQueueMessages: (rawOwnerKey, threadId, messages, authEpoch) => {
        const ownerKey = normalizeReceiptOwnerKey(rawOwnerKey);
        if (!ownerKey || !threadId || !Array.isArray(messages) || messages.length === 0) return false;
        let recorded = false;
        for (const message of messages) {
          // 用户要求（2026-12-23）：只认原生受理证据（accepted），排队、暂停、待确认的行仍留在排队区；压缩操作不是用户消息，不进正文。
          if (!message || message.remoteDeliveryState !== "accepted" || message.action === "compact") continue;
          if (isQueueMessageInTranscript(get().owners[ownerKey]?.confirmedMessages, threadId, message)) continue;
          const item = queuedMessageConfirmedItem(message, threadId) as ThreadTurnItem | null;
          if (!item?.clientId) continue;
          const msgRec = message as Record<string, unknown>;
          const sentAtMs = typeof msgRec.sentAtMs === "number" && Number.isFinite(msgRec.sentAtMs) && msgRec.sentAtMs > 0 ? msgRec.sentAtMs : undefined;
          const turnId = typeof msgRec.turnId === "string" && msgRec.turnId.trim() ? msgRec.turnId.trim() : null;
          const pendingSteering = msgRec.pendingSteering === true;
          const record: ConfirmedMessageRecord = {
            clientMessageId: item.clientId,
            threadId,
            turnId,
            messageId: message.id ?? null,
            status: "confirmed",
            text: queueMessageDisplayPrompt(message),
            ...(sentAtMs !== undefined ? { sentAtMs } : {}),
            ...(pendingSteering ? { pendingSteering: true } : {}),
            item,
          };
          recorded = get().recordConfirmedMessage(ownerKey, record, authEpoch) || recorded;
        }
        return recorded;
      },

      clearReturnedPendingSteerings: (rawOwnerKey, threadId, messages, opts = {}) => {
        const ownerKey = normalizeReceiptOwnerKey(rawOwnerKey);
        if (!ownerKey || !threadId || !Array.isArray(messages) || messages.length === 0) return [];
        const returnedIdSet = new Set<string>();
        for (const message of messages) {
          if (!message || message.remoteDeliveryState === "accepted" || message.action === "compact") continue;
          if (!isReturnedPausedQueueMessage(message) && opts.includePlainQueued !== true) continue;
          for (const id of sentMessageIdentities(message) as string[]) {
            if (typeof id === "string" && id.trim()) returnedIdSet.add(id.trim());
          }
        }
        if (returnedIdSet.size === 0) return [];
        const returnedIds = [...returnedIdSet];
        clearReturnedSentMessageDisplays(threadId, returnedIds);
        const existing = get().owners[ownerKey];
        if (!existing || existing.confirmedMessages.length === 0) return returnedIds;
        const remaining = existing.confirmedMessages.filter(record => {
          if (record.threadId && record.threadId !== threadId) return true;
          // MUST-4：已原生晋升（nativeMatched=true）的正式记录单向不可逆，绝不得被迟到退回排队信号误删
          const isUnpromoted = record.nativeMatched !== true;
          if (!isUnpromoted) return true;
          return !collectConfirmedRecordIdentities(record).some(id => returnedIdSet.has(id));
        });
        if (remaining.length !== existing.confirmedMessages.length) {
          commitOwner(ownerKey, {
            ...existing,
            confirmedMessages: remaining.length > 0 ? remaining : EMPTY_CONFIRMED_MESSAGES,
          });
        }
        return returnedIds;
      },

      removeConfirmedMessages: (rawOwnerKey, ids) => {
        const ownerKey = normalizeReceiptOwnerKey(rawOwnerKey);
        if (!ownerKey || !Array.isArray(ids) || ids.length === 0) return 0;
        const existing = get().owners[ownerKey];
        if (!existing || existing.confirmedMessages.length === 0) return 0;

        const removeSet = toNormalizedIdSet(ids);
        const remaining = existing.confirmedMessages.filter(record => !collectConfirmedRecordIdentities(record).some(id => removeSet.has(id)));
        const removedCount = existing.confirmedMessages.length - remaining.length;
        if (removedCount === 0) return 0;
        commitOwner(ownerKey, {
          ...existing,
          confirmedMessages: remaining.length > 0 ? remaining : EMPTY_CONFIRMED_MESSAGES,
        });
        return removedCount;
      },

      removeConfirmedMessagesForBranch: (rawOwnerKey, branchOpts) => {
        const ownerKey = normalizeReceiptOwnerKey(rawOwnerKey);
        const targetThreadId = typeof branchOpts?.threadId === "string" ? branchOpts.threadId.trim() : "";
        if (!ownerKey || !targetThreadId) return 0;
        const existing = get().owners[ownerKey];
        if (!existing || existing.confirmedMessages.length === 0) return 0;
        const evictedTurnSet = toNormalizedIdSet(branchOpts.evictedTurnIds);
        const msgIdSet = toNormalizedIdSet(branchOpts.messageIdentities);
        const clearAll = branchOpts.clearAllForThread === true;
        const remaining = existing.confirmedMessages.filter(record => {
          const sameThread = !record.threadId || record.threadId === targetThreadId;
          if (!sameThread) return true;
          if (clearAll && record.threadId === targetThreadId) return false;
          if (record.turnId && evictedTurnSet.has(record.turnId)) return false;
          if (msgIdSet.size > 0 && collectConfirmedRecordIdentities(record).some(id => msgIdSet.has(id))) return false;
          return true;
        });
        const removedCount = existing.confirmedMessages.length - remaining.length;
        if (removedCount === 0) return 0;
        commitOwner(ownerKey, {
          ...existing,
          confirmedMessages: remaining.length > 0 ? remaining : EMPTY_CONFIRMED_MESSAGES,
        });
        return removedCount;
      },

      acknowledgeNativeTurns: (rawOwnerKey, incomingTurns, reconcileOptions = {}) => {
        const ownerKey = normalizeReceiptOwnerKey(rawOwnerKey);
        if (!ownerKey || !Array.isArray(incomingTurns) || incomingTurns.length === 0) return false;
        const existing = get().owners[ownerKey];
        if (!existing || existing.confirmedMessages.length === 0) return false;
        const result = reconcileConfirmedMessages(existing.confirmedMessages, incomingTurns, reconcileOptions);
        if (!result.recordsChanged || !result.updatedRecords) return false;
        commitOwner(ownerKey, {
          ...existing,
          confirmedMessages: pruneConfirmed(result.updatedRecords),
        });
        return true;
      },

      settleConfirmedMessages: (rawOwnerKey, threadId = null) => {
        const ownerKey = normalizeReceiptOwnerKey(rawOwnerKey);
        if (!ownerKey) return 0;
        const existing = get().owners[ownerKey];
        if (!existing || existing.confirmedMessages.length === 0) return 0;
        const targetThreadId = typeof threadId === "string" && threadId.trim() ? threadId.trim() : null;
        let settledCount = 0;
        const nextList = existing.confirmedMessages.map(record => {
          const recTid = typeof record.threadId === "string" ? record.threadId.trim() : "";
          if (targetThreadId && recTid && recTid !== targetThreadId) return record;
          if (record.nativeMatched === true && record.settled !== true) {
            settledCount += 1;
            return { ...record, settled: true };
          }
          return record;
        });
        if (settledCount === 0) return 0;
        commitOwner(ownerKey, {
          ...existing,
          confirmedMessages: pruneConfirmed(nextList),
        });
        return settledCount;
      },

      reconcileOwnerTurns: (rawOwnerKey, incomingTurns, reconcileOptions = {}) => {
        const ownerKey = normalizeReceiptOwnerKey(rawOwnerKey);
        const existing = ownerKey ? get().owners[ownerKey] : undefined;
        const confirmed = existing?.confirmedMessages ?? EMPTY_CONFIRMED_MESSAGES;
        const normalizedThreadId = typeof reconcileOptions.threadId === "string" && reconcileOptions.threadId.trim() ? reconcileOptions.threadId.trim() : null;
        const result = reconcileConfirmedMessages(confirmed, incomingTurns, reconcileOptions);
        let effectiveConfirmed = confirmed;
        if (ownerKey && existing && result.recordsChanged && result.updatedRecords) {
          // 保护正在冷切回对账的 normalizedThreadId：ingestTurnsPatch 尚未把该会话写入 liveByThreadId 前不得误裁其已落定历史回执（Helium R-5 / Neon #4）。
          effectiveConfirmed = pruneConfirmed(result.updatedRecords, normalizedThreadId);
          commitOwner(ownerKey, {
            ...existing,
            confirmedMessages: effectiveConfirmed,
          });
        }
        if (effectiveConfirmed.length > 0 && !hasExplicitRemovalIds(reconcileOptions.explicitRemovalIds)) {
          const scopedConfirmed = scopeConfirmedRecordsForThread(effectiveConfirmed, normalizedThreadId);
          if (scopedConfirmed.length > 0) {
            reconciledTurnsCache.set(result.turns, {
              confirmedRef: effectiveConfirmed,
              scopedConfirmed,
              threadId: normalizedThreadId,
              hasOlder: reconcileOptions.hasOlder === true,
              knownTurnIds: normalizeKnownTurnIdsList(reconcileOptions.knownTurnIds),
            });
          }
        }
        return result;
      },

      resolveSendDisposition: (rawOwnerKey, input) => {
        const ownerKey = normalizeReceiptOwnerKey(rawOwnerKey);
        const explicitTargetKey =
          (typeof input.targetKey === "string" && input.targetKey.trim()) ||
          (typeof input.threadId === "string" && input.threadId.trim() ? buildReceiptTargetKey({ threadId: input.threadId.trim() }) : "") ||
          resolveTargetKeyForOwner(ownerKey);
        const owner = ownerKey ? get().owners[ownerKey] : undefined;
        const activeTurnId =
          ownerKey && explicitTargetKey
            ? get().getActivityForTarget(ownerKey, explicitTargetKey).activeTurnId
            : owner && !owner.activityTargetKey
              ? owner.activities.activeTurnId
              : null;
        const enrichedInput: SendDispositionInput = {
          ...input,
          ...(input.activeLaunchToken === undefined && activeTurnId ? { activeLaunchToken: activeTurnId } : {}),
        };
        return decideReceiptSendDisposition(enrichedInput);
      },

      removeOwner: rawOwnerKey => {
        const ownerKey = normalizeReceiptOwnerKey(rawOwnerKey);
        if (!ownerKey) return false;
        const currentOwners = get().owners;
        const prefix = `${ownerKey}::`;
        const nextTargets: Record<string, readonly ReceiptActivityToken[]> = { ...get().targetActivities };
        let removedTargetActivity = false;
        for (const key of Object.keys(nextTargets)) {
          if (key.startsWith(prefix)) {
            delete nextTargets[key];
            removedTargetActivity = true;
          }
        }
        const nextManual: Record<string, ReceiptActivityState> = { ...get().manualTargetActivities };
        for (const key of Object.keys(nextManual)) {
          if (key.startsWith(prefix)) {
            delete nextManual[key];
            removedTargetActivity = true;
          }
        }
        const nextTargetPendings: Record<string, PendingReceiptEntry> = { ...get().pendingsByTarget };
        let hadPending = false;
        for (const key of Object.keys(nextTargetPendings)) {
          if (key.startsWith(prefix)) {
            delete nextTargetPendings[key];
            hadPending = true;
          }
        }
        if (!Object.hasOwn(currentOwners, ownerKey) && !removedTargetActivity && !hadPending) return false;
        const nextOwners = { ...currentOwners };
        delete nextOwners[ownerKey];
        set({
          owners: nextOwners,
          targetActivities: nextTargets,
          manualTargetActivities: nextManual,
          pendingsByTarget: nextTargetPendings,
        });
        if (hadPending) persistCurrentPending();
        return true;
      },

      purgeThreadState: rawThreadId => {
        const tid = normalizedThreadKey(rawThreadId);
        if (!tid) return false;
        const threadTargetKey = buildReceiptTargetKey({ threadId: tid });
        const mainBucket = makeTargetBucketKey(MAIN_RECEIPT_OWNER_KEY, threadTargetKey);
        let changed = get().removeOwner(sideReceiptOwnerKey(tid));
        if (get().clearPendingForTarget(MAIN_RECEIPT_OWNER_KEY, threadTargetKey)) changed = true;
        if (get().clearConfirmedMessagesForThread(MAIN_RECEIPT_OWNER_KEY, tid) > 0) changed = true;
        if (get().discardDeferredErrorsForThread(tid) > 0) changed = true;
        const st = get();
        let nextTargets = st.targetActivities;
        if (Object.hasOwn(nextTargets, mainBucket)) {
          const copy = { ...nextTargets };
          delete copy[mainBucket];
          nextTargets = copy;
          changed = true;
        }
        let nextManual = st.manualTargetActivities;
        if (Object.hasOwn(nextManual, mainBucket)) {
          const copy = { ...nextManual };
          delete copy[mainBucket];
          nextManual = copy;
          changed = true;
        }
        let nextTrackers = st.threadRequestTrackers;
        if (Object.hasOwn(nextTrackers, tid)) {
          const copy = { ...nextTrackers };
          delete copy[tid];
          nextTrackers = copy;
          changed = true;
        }
        const mainOwner = st.owners[MAIN_RECEIPT_OWNER_KEY];
        let nextOwners = st.owners;
        if (mainOwner) {
          const nextApprovals = mainOwner.approvals.filter(item => item.threadId !== tid);
          const nextQuestions = mainOwner.questions.filter(item => item.threadId !== tid);
          const clearOwnerTarget = mainOwner.activityTargetKey === threadTargetKey;
          if (nextApprovals.length !== mainOwner.approvals.length || nextQuestions.length !== mainOwner.questions.length || clearOwnerTarget) {
            const agg = aggregateOwnerActivityFromTargets(MAIN_RECEIPT_OWNER_KEY, nextTargets, null, nextManual);
            nextOwners = {
              ...st.owners,
              [MAIN_RECEIPT_OWNER_KEY]: {
                ...mainOwner,
                approvals: nextApprovals.length > 0 ? nextApprovals : EMPTY_APPROVALS,
                questions: nextQuestions.length > 0 ? nextQuestions : EMPTY_QUESTIONS,
                activities: clearOwnerTarget ? agg : mainOwner.activities,
                activityTargetKey: clearOwnerTarget ? null : mainOwner.activityTargetKey,
              },
            };
            changed = true;
          }
        }
        if (
          nextTargets !== st.targetActivities ||
          nextManual !== st.manualTargetActivities ||
          nextTrackers !== st.threadRequestTrackers ||
          nextOwners !== st.owners
        ) {
          set({
            targetActivities: nextTargets,
            manualTargetActivities: nextManual,
            threadRequestTrackers: nextTrackers,
            owners: nextOwners,
          });
        }
        return changed;
      },

      resetForAuthChange: nextAuthEpoch => {
        resetMessageEditProtocolState();
        // 更换授权/登出时彻底清空所有面板的 pending、activities、deferredErrors、approvals、questions 与 confirmedMessages，
        // 同时推进单调 authEpoch 阻断旧授权下仍在途的异步响应回灌。
        const currentEpoch = get().authEpoch;
        const resolvedEpoch =
          typeof nextAuthEpoch === "number" && Number.isSafeInteger(nextAuthEpoch) && nextAuthEpoch > currentEpoch ? nextAuthEpoch : currentEpoch + 1;
        set({
          authEpoch: resolvedEpoch,
          owners: {},
          targetActivities: {},
          manualTargetActivities: {},
          pendingsByTarget: {},
          threadRequestTrackers: {},
        });
        return resolvedEpoch;
      },
    };
  });
}

/** 工作区全局单例写操作回执与审批 Store */
export const useReceiptStore: ReceiptStoreHook = createReceiptStore();

/* ---------- 细粒度按 ownerKey 隔离选择器 ---------- */

export function selectReceiptOwner(ownerKey: ReceiptOwnerKey) {
  const normalized = normalizeReceiptOwnerKey(ownerKey);
  return (state: ReceiptStoreState): ReceiptOwnerSlice => (normalized ? (state.owners[normalized] ?? EMPTY_RECEIPT_OWNER_SLICE) : EMPTY_RECEIPT_OWNER_SLICE);
}

export function selectTargetPending(ownerKey: ReceiptOwnerKey, targetKey: string) {
  const normalizedOwner = normalizeReceiptOwnerKey(ownerKey);
  const resolvedTarget = resolveTargetKeyForOwner(normalizedOwner, targetKey);
  return (state: ReceiptStoreState): PendingReceiptEntry | null =>
    normalizedOwner && resolvedTarget ? state.getPendingForTarget(normalizedOwner, resolvedTarget) : null;
}

export function selectOwnerActivity(ownerKey: ReceiptOwnerKey) {
  const normalized = normalizeReceiptOwnerKey(ownerKey);
  return (state: ReceiptStoreState): ReceiptActivityState =>
    normalized ? (state.owners[normalized]?.activities ?? IDLE_RECEIPT_ACTIVITY) : IDLE_RECEIPT_ACTIVITY;
}

export function selectOwnerApprovals(ownerKey: ReceiptOwnerKey) {
  const normalized = normalizeReceiptOwnerKey(ownerKey);
  return (state: ReceiptStoreState): readonly ReceiptApprovalEntry[] =>
    normalized ? (state.owners[normalized]?.approvals ?? EMPTY_APPROVALS) : EMPTY_APPROVALS;
}

export function selectOwnerQuestions(ownerKey: ReceiptOwnerKey) {
  const normalized = normalizeReceiptOwnerKey(ownerKey);
  return (state: ReceiptStoreState): readonly ReceiptQuestionEntry[] =>
    normalized ? (state.owners[normalized]?.questions ?? EMPTY_QUESTIONS) : EMPTY_QUESTIONS;
}

export function selectOwnerDeferredErrors(ownerKey: ReceiptOwnerKey) {
  const normalized = normalizeReceiptOwnerKey(ownerKey);
  return (state: ReceiptStoreState): readonly DeferredErrorEntry[] =>
    normalized ? (state.owners[normalized]?.deferredErrors ?? EMPTY_DEFERRED_ERRORS) : EMPTY_DEFERRED_ERRORS;
}
