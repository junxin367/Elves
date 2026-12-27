// Elves 整壳审批、问答三段式卡片、MCP Elicitation 动态表单与排队消息控制（OPT-003）控制器（纯 TypeScript，零 React UI 依赖）：
// 1. 驱动 useReceiptStore 处理命令/文件/权限/MCP 工具审批与阻塞/异步问答；
// 2. 经 approvalElicitationModel.ts 校验 MCP Elicitation JSON Schema 动态表单后执行 accept / decline / cancel；
// 3. 驱动 useThreadLiveStore 与 useReceiptStore 完成排队消息排序、暂停/恢复、删除、撤回编辑（保留原位锚点）与引导发送（OPT-003），
//    严格遵守 AGENTS.md：引导中绝不提前插正文，未知回执仅只读核对绝不自动重发。

import { recordDiagnostic as defaultRecordDiagnostic } from "../../../../../assets/harness/diagnostics.js";
import { beginSendTiming as defaultBeginSendTiming } from "../../protocol/composer/send-timing";
import { session as coreSession } from "../../protocol/core/state";
import { getPendingHostHooks } from "../../protocol/conversation/pending";
import { savePending } from "../../protocol/conversation/pending-store";
import { receiptById, receiptForPayload } from "../../protocol/conversation/receipt-registry";
import { goalEditBaseline, sameGoalEditBaseline, validGoalEditPayload } from "../../protocol/goal/state";
import {
  confirmSendDisplay,
  confirmedInputItem,
  finishSendDisplay,
  queuedMessageConfirmedItem,
  queuedMessageSendPayload,
  rememberSendDisplay,
} from "../../protocol/queue/sent-display";
import {
  editingQueuedMessage,
  queueMessageDisplayPrompt,
  queuedEditActions,
  queuedEditById,
  queuedEditCheckVersion,
  queuedEditChecks,
  queuedEditFingerprint,
  queuedEdits,
  sanitizeQueuedEdit,
  setEditingQueuedMessage,
  setQueuedEditCheckVersion,
} from "../../protocol/queue/state";
import { backendConnected, privateInputScope, queueCapability, threadReadOnly } from "../../protocol/session/capabilities";
import { rememberThreadDisplay } from "../../protocol/session/thread-display";
import { confirmAction as protocolConfirmAction, notice as protocolNotice } from "../../protocol/ui/host-hooks";
import type { RawProtocolRequest, ReceiptApprovalEntry, ReceiptOwnerKey, ReceiptQuestionEntry } from "../../stores";
import { MAIN_RECEIPT_OWNER_KEY, buildReceiptTargetKey, type PendingReceiptDraftSnapshot, type PendingReceiptEntry } from "../../stores/receiptStore";
import type { ThreadQueueMessage, ThreadTurnItem, ThreadTurnRecord } from "../../stores";
import type { ExtendedQueuedEditRecoveryState } from "../conversation/QueueRowParts";
import type { ApprovalDecision, ElicitationRequestItem, ElicitationValidationResult, QuestionFieldItem } from "../conversation/conversationModel";
import { findFirstUnansweredRequiredIndex, resolveElicitationFields, validateElicitationDraft } from "../conversation/conversationModel";
import type { BaseRuntimeControllerOptions, QueueSnapshotFields, ReceiptEnvelope, ResolvedRuntimeDeps, SimpleStorageLike } from "./authController";
import {
  assertThreadWritable,
  classifyOperationErrorState,
  compactFields,
  createIdempotencyKey,
  createLocalApiError,
  normalizeReceiptEnvelopeState,
  resolveBrowserStorage,
  resolveRuntimeStores,
  syncQueueSnapshot,
  toApiError,
} from "./authController";

const QUESTION_RECEIPT_STORAGE_KEY = "elves-question-receipts";

export interface QueueRuntimeHooks {
  readonly onNotice?: (message: string, isError?: boolean) => void;
  readonly onClearThreadUnread?: (threadId: string) => void;
  readonly onReloadThread?: (threadId: string) => Promise<unknown>;
  readonly getRecoveryScope?: () => string | null;
  readonly getRecoveryGeneration?: () => number;
  readonly getSelectedThreadId?: () => string | null;
  readonly getDeviceId?: () => string;
  readonly isBackendOnline?: (threadId: string) => boolean;
  readonly isThreadReadOnly?: (threadId: string) => boolean;
  readonly isThreadActive?: (threadId: string) => boolean;
  readonly isThreadRetired?: (threadId: string) => boolean;
  readonly onScheduleReload?: (threadId: string) => void;
  readonly supportsQueueEditRecovery?: (threadId: string) => boolean;
  readonly confirmAction?: (title: string, body: string, confirmLabel?: string, danger?: boolean, kind?: string) => Promise<boolean>;
  readonly onFocusPromptEditor?: (threadId: string) => void;
  readonly onRefreshComposer?: () => void;
  // 按 6072e9be6 恢复（LP-0454）：审批/问答变更时即时通知主侧栏与侧边标签同步。
  readonly onRequestsChanged?: (threadId: string, requests: readonly RawProtocolRequest[]) => void;
  readonly getViewRoot?: (ownerKey: ReceiptOwnerKey, threadId: string) => Element | null;
  readonly recordDiagnostic?: (name: string, fields?: Record<string, unknown>) => void;
  readonly beginSendTiming?: typeof defaultBeginSendTiming;
}

export interface ApprovalControllerOptions extends BaseRuntimeControllerOptions {
  readonly queueHooks?: QueueRuntimeHooks;
  readonly storage?: SimpleStorageLike | null;
}

export interface ApprovalSubmitOptions {
  readonly decision: ApprovalDecision;
  readonly optionId?: string;
  readonly optionIndex?: number;
  readonly feedback?: string;
  readonly isSidePanel?: boolean;
}

export interface ApprovalActionOutcome {
  readonly status: "completed" | "pending" | "unknown" | "failed";
  readonly requestId: string;
  readonly error?: string;
}

export interface QuestionAnswerMap {
  readonly [questionId: string]: { readonly answers: readonly string[] };
}

export interface AsyncQuestionReceiptRecord {
  readonly receiptId: string;
  readonly deviceId?: string;
  readonly ownerKey: ReceiptOwnerKey;
  readonly threadId: string;
  readonly requestId: string;
  readonly state: "pending" | "unknown";
  readonly skip: boolean;
  readonly receiptMissing: boolean;
  readonly updatedAt: number;
}

export interface GoalOperationPayload {
  readonly threadId: string;
  readonly operation: "edit" | "pause" | "resume" | "delete";
  readonly objective: string;
  readonly expectedCreatedAt: number;
  readonly expectedObjective: string;
  readonly expectedStatus: string;
  readonly [key: string]: unknown;
}

export interface PendingGoalOperationRecord {
  readonly id: string;
  readonly deviceId: string;
  readonly threadId: string;
  readonly payload: GoalOperationPayload;
  readonly state: "submitting" | "pending" | "unknown";
  readonly updatedAt: number;
}

export interface GoalOperationOutcome {
  readonly status: "completed" | "pending" | "unknown" | "failed" | "stale";
  readonly receiptId: string;
  readonly blocked?: boolean;
  readonly error?: string;
}

export interface ElicitationSubmitOutcome {
  readonly status: "completed" | "pending" | "unknown" | "failed" | "validation_error";
  readonly requestId: string;
  readonly validation?: ElicitationValidationResult;
  readonly error?: string;
}

export interface QueueMutationOutcome {
  readonly status: "completed" | "pending" | "unknown" | "failed";
  readonly receiptId: string;
  readonly queuedMessages?: readonly ThreadQueueMessage[];
  readonly error?: string;
}

export interface WithdrawQueuedDraftOutcome extends QueueMutationOutcome {
  readonly withdrawnDraft?: Readonly<Record<string, unknown>> | null;
  readonly queueInsertBeforeIds?: readonly string[];
  readonly hasAuthoritativeAnchors?: boolean;
}

export interface SteerQueuedOutcome extends QueueMutationOutcome {
  readonly turnId?: string | null;
  readonly clientMessageId?: string;
}

interface RequestsSnapshotLike {
  readonly requests?: readonly RawProtocolRequest[];
  readonly requestsEpoch?: string | null;
  readonly requestsRevision?: number | null;
}

interface QueueSnapshotLike extends QueueSnapshotFields {
  readonly threadId?: string;
  readonly messageId?: string;
  readonly queueSyncPending?: boolean;
  readonly turnId?: string;
  readonly pendingSteering?: boolean;
  readonly sentAtMs?: number;
  readonly draft?: Readonly<Record<string, unknown>>;
  readonly queueInsertBeforeIds?: readonly string[] | null;
}

export interface QueueReorderPreviewRecord {
  readonly expectedMessageIds: readonly string[];
  readonly messageIds: readonly string[];
}

type TrackedQueueActionKind = "removeQueued" | "pauseQueued" | "resumeQueued" | "reorderQueued" | "steerQueued";

interface PendingTrackedAction {
  readonly threadId: string;
  readonly ownerKey: ReceiptOwnerKey;
  readonly requestId?: string;
  readonly action?: TrackedQueueActionKind;
  readonly messageId?: string;
  readonly clientMessageId?: string;
  readonly deviceId?: string;
  readonly compact?: boolean;
}

const QUEUE_ITEM_RECEIPT_ACTIONS = new Set<string>(["steerQueued", "removeQueued", "pauseQueued", "resumeQueued"]);
const GOAL_TOGGLE_ALLOWED_STATUSES = new Set<string>(["active", "paused", "blocked"]);

function isQueueReceiptAction(action: string | undefined): action is "steerQueued" | "removeQueued" | "pauseQueued" | "resumeQueued" {
  return typeof action === "string" && QUEUE_ITEM_RECEIPT_ACTIONS.has(action);
}

/**
 * 按 6072e9be6 恢复（LP-0065 C2-0589 / C2-0604）：旧位置 assets/harness/features/conversation/pending.js:586-599。
 * 队列操作 completed 回执核对严格校验 threadId 与 messageId；非 steerQueued 兼容升级前无 messageId 但含 queuedMessages 快照的旧回执。
 */
function isValidQueueCompletedReceipt(
  action: "steerQueued" | "removeQueued" | "pauseQueued" | "resumeQueued",
  threadId: string,
  messageId: string | undefined,
  result: QueueSnapshotLike | undefined,
): boolean {
  const sameThread = result?.threadId === threadId;
  const sameMessage = Boolean(messageId) && result?.messageId === messageId;
  const legacySnapshotCompatible = action !== "steerQueued" && result?.messageId === undefined && Array.isArray(result?.queuedMessages);
  return sameThread && (sameMessage || legacySnapshotCompatible);
}

interface QueueEditReadResponse extends QueueSnapshotLike {
  readonly threadId?: string;
  readonly editId?: string;
  readonly editState?: "editing" | "committed" | "canceled" | "missing" | "unknown";
  readonly operationPending?: boolean;
  readonly canResume?: boolean;
  readonly canDismiss?: boolean;
  readonly draftText?: string;
  readonly operationFingerprint?: string;
  readonly result?: { readonly ok?: boolean; readonly message?: string; readonly [key: string]: unknown };
}

const PROTOCOL_DECISION: Readonly<Record<ApprovalDecision, "accept" | "acceptForSession" | "decline" | "declineAlways" | "cancel">> = {
  allow_once: "accept",
  allow_always: "acceptForSession",
  deny: "decline",
  deny_always: "declineAlways",
  cancel_turn: "cancel",
};

function sameStringOrder(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((value, idx) => value === right[idx]);
}

function collectInsertBeforeIds(messages: readonly ThreadQueueMessage[], targetId: string): string[] {
  const idx = messages.findIndex(item => item.id === targetId);
  if (idx < 0) return [];
  return messages
    .slice(idx + 1)
    .map(item => item.id)
    .filter((id): id is string => typeof id === "string" && id.length > 0);
}

function validateRequiredQuestionFields(fields: readonly QuestionFieldItem[] | undefined, answers: QuestionAnswerMap): string | null {
  if (!Array.isArray(fields) || fields.length === 0) return null;
  const flat: Record<string, readonly string[]> = {};
  for (const [id, entry] of Object.entries(answers)) {
    const cleaned = (entry?.answers ?? []).map(v => v.trim()).filter(Boolean);
    if (cleaned.length > 0) flat[id] = cleaned;
  }
  const missingIdx = findFirstUnansweredRequiredIndex(fields, flat, {});
  if (missingIdx < 0) return null;
  const missing = fields[missingIdx];
  return `请先回答必填问题：${missing?.prompt || missing?.header || `#${missingIdx + 1}`}`;
}

function patchEntryStatus<T extends { readonly id: string; readonly status: "pending" | "submitting" | "confirming" }>(
  list: readonly T[],
  requestId: string,
  status: "pending" | "submitting" | "confirming",
) {
  let changed = false;
  const next = list.map(item => {
    if (item.id !== requestId || item.status === status) return item;
    changed = true;
    return { ...item, status };
  });
  return { next, changed };
}

function resolvePaneViewRootFromDom(ownerKey: ReceiptOwnerKey, threadId: string | null): Element | null {
  if (typeof document === "undefined" || typeof document.querySelector !== "function") return null;
  if (ownerKey === "main") {
    return document.querySelector('[data-role="conversation-pane"][data-pane-kind="main"]');
  }
  const tid = typeof threadId === "string" ? threadId.trim() : "";
  if (!tid) return null;
  const escaped = typeof CSS !== "undefined" && typeof CSS.escape === "function" ? CSS.escape(tid) : tid.replace(/["\\]/g, "\\$&");
  return document.querySelector(`[data-role="conversation-pane"][data-pane-kind="side"][data-thread-id="${escaped}"]`);
}

class ApprovalControllerRuntime {
  private readonly deps: ResolvedRuntimeDeps;
  private readonly storage: SimpleStorageLike | null;
  private readonly inFlightRequests = new Set<string>();
  private readonly inFlightQueueActions = new Set<string>();
  // 按 6072e9be6 恢复（LP-0232 / LP-0451）：旧位置 assets/harness/features/approval-state.js:17 & approval-requests.js:239-251
  private readonly approvalReplies = new Map<string, { readonly state: "pending" | "unknown"; readonly updatedAt: number }>();
  private readonly approvalConfirmTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly asyncQuestionReceipts = new Map<string, AsyncQuestionReceiptRecord>();
  private readonly asyncQuestionReceiptChecks = new Map<string, { readonly receiptId: string; readonly promise: Promise<boolean> }>();
  private readonly questionDrafts = new Map<string, Record<string, unknown>>();
  private readonly pendingGoalOperations = new Map<string, PendingGoalOperationRecord>();
  private readonly inFlightGoalReceiptChecks = new Map<string, { readonly receiptId: string; readonly promise: Promise<GoalOperationOutcome> }>();
  private readonly pendingActions = new Map<string, PendingTrackedAction>();
  private readonly inFlightQueueReceiptIds = new Set<string>();
  private readonly steerCompactIds = new Set<string>();
  private readonly queueReorderPreviews = new Map<string, QueueReorderPreviewRecord>();
  private readonly pendingQueueReads = new Set<string>();
  private readonly steerMessageIds = new Map<string, string>();
  private readonly queueEditListeners = new Set<() => void>();
  private readonly seenAsyncSnapshotSeq = new Map<string, number>();
  private lastPendingRefSnapshot = "";
  private unsubscribeReceiptStore: (() => void) | null = null;
  private queueHooks: QueueRuntimeHooks;
  private disposed = false;

  constructor(options: ApprovalControllerOptions) {
    this.deps = resolveRuntimeStores(options);
    this.storage = options.storage !== undefined ? options.storage : resolveBrowserStorage("sessionStorage");
    this.queueHooks = options.queueHooks ?? {};
    this.restoreAsyncQuestionReceipts();
    this.lastPendingRefSnapshot = this.buildPendingQueuedEditSignature(this.deps.receiptStore.getState());
    this.unsubscribeReceiptStore = this.deps.receiptStore.subscribe(state => {
      if (this.disposed) return;
      for (const [tid, tracker] of Object.entries(state.threadRequestTrackers)) {
        const seq = tracker.asyncSnapshotSeq ?? 0;
        if (seq <= 0 || this.seenAsyncSnapshotSeq.get(tid) === seq) continue;
        this.seenAsyncSnapshotSeq.set(tid, seq);
        if (Array.isArray(tracker.authoritativeAsyncQuestionIds)) {
          this.pruneResolvedAsyncQuestionReceipts(tid, tracker.authoritativeAsyncQuestionIds);
        }
      }
      const nextSig = this.buildPendingQueuedEditSignature(state);
      if (nextSig !== this.lastPendingRefSnapshot) {
        this.lastPendingRefSnapshot = nextSig;
        this.notifyQueueEditChanged();
      }
    });
  }

  private buildPendingQueuedEditSignature(state: ReturnType<ResolvedRuntimeDeps["receiptStore"]["getState"]>): string {
    const parts: string[] = [];
    for (const { ownerKey, targetKey, entry: p } of state.listPendingEntries()) {
      if (queuedEditActions.has(p.action)) {
        parts.push(`${ownerKey}::${targetKey}:${p.receiptId || p.clientMessageId}:${p.editId || ""}:${p.state}`);
      }
    }
    return parts.join("|");
  }

  notifyQueuedEditRecoveryChanged = (): void => {
    this.notifyQueueEditChanged();
  };

  // 按 6072e9be6 恢复（LP-0057）：统一解析当前会话的待确认排队编辑回执（先查 receipt-registry，再回退 receiptStore 的 owners 与 pendingsByTarget），
  // 严格校验同设备/同授权域，确保冷重载后 QueuedEditRecoveryBanner 与核对/解锁入口立即可用。
  private findQueuedEditPending(
    threadId: string,
    deviceId: string,
  ): {
    readonly editId: string;
    readonly action: string;
    readonly receiptId: string;
    readonly protocolReceipt: any;
    readonly storeEntry: PendingReceiptEntry | null;
    readonly storeOwnerKey: ReceiptOwnerKey | null;
  } | null {
    const scope = this.resolveRecoveryScope();
    const matchesOwnerAuth = (recDeviceId: unknown, recScope: unknown): boolean => {
      const d = typeof recDeviceId === "string" ? recDeviceId.trim() : "";
      const s = typeof recScope === "string" ? recScope.trim() : "";
      if (d && deviceId) return d === deviceId;
      if (s && scope) return s === scope;
      return !d && !s;
    };

    const activeReceipt = receiptForPayload({ threadId });
    const receiptMatched =
      activeReceipt &&
      queuedEditActions.has(activeReceipt.action) &&
      activeReceipt.payload?.threadId === threadId &&
      typeof activeReceipt.payload?.editId === "string" &&
      activeReceipt.payload.editId.length > 0 &&
      matchesOwnerAuth(activeReceipt.deviceId, activeReceipt.operationScope ?? activeReceipt.scope)
        ? activeReceipt
        : null;

    const receiptState = this.deps.receiptStore.getState();
    const threadTargetKey = buildReceiptTargetKey({ threadId });
    let storeEntry: PendingReceiptEntry | null = null;
    let storeOwnerKey: ReceiptOwnerKey | null = null;
    const candidateOwners: ReceiptOwnerKey[] = ["main", `side:${threadId}`];
    for (const key of candidateOwners) {
      const candidate = receiptState.getPendingForTarget(key, threadTargetKey);
      if (
        candidate &&
        queuedEditActions.has(candidate.action) &&
        candidate.threadId === threadId &&
        typeof candidate.editId === "string" &&
        candidate.editId.length > 0 &&
        matchesOwnerAuth(candidate.deviceId, candidate.operationScope ?? candidate.scope)
      ) {
        storeEntry = candidate;
        storeOwnerKey = key;
        break;
      }
    }
    if (!storeEntry) {
      for (const { ownerKey: bucketOwnerKey, entry: candidate } of receiptState.listPendingEntries()) {
        if (
          queuedEditActions.has(candidate.action) &&
          candidate.threadId === threadId &&
          typeof candidate.editId === "string" &&
          candidate.editId.length > 0 &&
          matchesOwnerAuth(candidate.deviceId, candidate.operationScope ?? candidate.scope)
        ) {
          storeEntry = candidate;
          storeOwnerKey = bucketOwnerKey;
          break;
        }
      }
    }

    if (receiptMatched) {
      return {
        editId: receiptMatched.payload.editId,
        action: receiptMatched.action,
        receiptId: String(receiptMatched.id || ""),
        protocolReceipt: receiptMatched,
        storeEntry,
        storeOwnerKey,
      };
    }
    if (storeEntry && storeEntry.editId && storeEntry.action) {
      return {
        editId: storeEntry.editId,
        action: storeEntry.action,
        receiptId: storeEntry.receiptId || storeEntry.clientMessageId,
        protocolReceipt: null,
        storeEntry,
        storeOwnerKey,
      };
    }
    return null;
  }

  private clearQueuedEditPending(
    threadId: string,
    editId: string,
    ownerKey: ReceiptOwnerKey,
    protocolReceipt: any,
    storeEntry: PendingReceiptEntry | null,
    storeOwnerKey: ReceiptOwnerKey | null,
  ): void {
    if (
      protocolReceipt &&
      queuedEditActions.has(protocolReceipt.action) &&
      protocolReceipt.payload?.threadId === threadId &&
      protocolReceipt.payload?.editId === editId
    ) {
      savePending(null, protocolReceipt);
    }
    const store = this.deps.receiptStore.getState();
    const targetIds = new Set<string>();
    if (storeEntry?.clientMessageId) targetIds.add(storeEntry.clientMessageId);
    if (storeEntry?.receiptId) targetIds.add(storeEntry.receiptId);
    if (protocolReceipt?.id) targetIds.add(String(protocolReceipt.id));
    const ownerKeys = new Set<ReceiptOwnerKey>([ownerKey, "main", `side:${threadId}`]);
    if (storeOwnerKey) ownerKeys.add(storeOwnerKey);
    for (const key of ownerKeys) {
      for (const id of targetIds) {
        store.clearPending(key, id);
      }
    }
  }

  getApprovalReplyState = (threadId: string, requestId: string): "pending" | "unknown" | null => {
    const key = `${threadId.trim()}:${requestId}`;
    return this.approvalReplies.get(key)?.state ?? null;
  };

  // 按 6072e9be6 恢复（LP-0232）：旧位置 assets/harness/features/approval-state.js:23-39,104-116
  // 异步问答未知回执仅持久化元数据到 sessionStorage("elves-question-receipts")，严禁写入未提交私密答案。
  private persistAsyncQuestionReceipts(): void {
    if (!this.storage) return;
    const records = [...this.asyncQuestionReceipts.values()].map(rec => ({
      receiptId: rec.receiptId,
      id: rec.receiptId,
      deviceId: rec.deviceId || "",
      ownerKey: rec.ownerKey,
      threadId: rec.threadId,
      requestId: rec.requestId,
      state: rec.state,
      skip: rec.skip === true,
      receiptMissing: rec.receiptMissing === true,
      updatedAt: rec.updatedAt,
    }));
    try {
      if (records.length > 0) this.storage.setItem(QUESTION_RECEIPT_STORAGE_KEY, JSON.stringify(records));
      else this.storage.removeItem?.(QUESTION_RECEIPT_STORAGE_KEY);
    } catch {}
  }

  restoreAsyncQuestionReceipts = (): number => {
    if (!this.storage) return 0;
    let raw: string | null = null;
    try {
      raw = this.storage.getItem(QUESTION_RECEIPT_STORAGE_KEY);
    } catch {
      return 0;
    }
    if (!raw) return 0;
    let parsed: unknown = null;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return 0;
    }
    if (!Array.isArray(parsed)) return 0;
    let loaded = 0;
    for (const item of parsed) {
      if (!item || typeof item !== "object") continue;
      const rec = item as Record<string, unknown>;
      // 按 6072e9be6 恢复（LP-0175 C2-0506）：兼容旧版 sessionStorage("elves-question-receipts") 的 id + deviceId 字段。
      const receiptId = typeof rec.receiptId === "string" && rec.receiptId.trim() ? rec.receiptId.trim() : typeof rec.id === "string" ? rec.id.trim() : "";
      const threadId = typeof rec.threadId === "string" ? rec.threadId.trim() : "";
      const requestId = typeof rec.requestId === "string" ? rec.requestId.trim() : "";
      const deviceId = typeof rec.deviceId === "string" ? rec.deviceId.trim() : "";
      if (!receiptId || !threadId || !requestId) continue;
      const mapKey = `${threadId}:${requestId}`;
      const ownerKey = (typeof rec.ownerKey === "string" && rec.ownerKey.trim() ? rec.ownerKey.trim() : "main") as ReceiptOwnerKey;
      const state: "pending" | "unknown" = rec.state === "pending" ? "pending" : "unknown";
      this.asyncQuestionReceipts.set(mapKey, {
        receiptId,
        ...(deviceId ? { deviceId } : {}),
        ownerKey,
        threadId,
        requestId,
        state,
        skip: rec.skip === true,
        receiptMissing: rec.receiptMissing === true,
        updatedAt: typeof rec.updatedAt === "number" && Number.isFinite(rec.updatedAt) ? rec.updatedAt : this.deps.now(),
      });
      loaded += 1;
    }
    this.syncAllAsyncQuestionReceiptMetadata();
    return loaded;
  };

  // 按 6072e9be6 恢复（LP-0229）：旧位置 assets/harness/features/approval-requests.js:45-64,100-102,151-163
  // 权威快照（含同 revision 读取）消失的异步问题自动清理本地回执锁（内存 + sessionStorage）与草稿，并维持仍存活问题的锁定投影。
  pruneResolvedAsyncQuestionReceipts = (threadId: string, activeRequestIds: readonly string[]): number => {
    const tid = threadId.trim();
    if (!tid || !Array.isArray(activeRequestIds)) return 0;
    const activeSet = new Set(activeRequestIds);
    const currentDeviceId = this.resolveDeviceId();
    let pruned = 0;
    for (const [mapKey, record] of [...this.asyncQuestionReceipts.entries()]) {
      if (record.threadId !== tid) continue;
      if (record.deviceId && currentDeviceId && record.deviceId !== currentDeviceId) continue;
      if (!activeSet.has(record.requestId)) {
        this.asyncQuestionReceipts.delete(mapKey);
        this.questionDrafts.delete(mapKey);
        pruned += 1;
      } else {
        this.syncAsyncQuestionReceiptMetadataForThread(tid, record);
      }
    }
    if (pruned > 0) {
      this.persistAsyncQuestionReceipts();
    }
    return pruned;
  };

  private syncAllAsyncQuestionReceiptMetadata(): void {
    for (const record of this.asyncQuestionReceipts.values()) {
      this.syncAsyncQuestionReceiptMetadataForThread(record.threadId, record);
    }
  }

  private syncAsyncQuestionReceiptMetadataForThread(threadId: string, record: AsyncQuestionReceiptRecord): void {
    this.patchAsyncQuestionReceiptStateForThread(threadId, record.requestId, "confirming", {
      submissionState: record.state,
      receiptSkip: record.skip,
      hasLocalReceipt: true,
    });
  }

  private notifyThreadRequestsChanged(threadId: string): void {
    const tid = threadId.trim();
    if (!tid || typeof this.queueHooks.onRequestsChanged !== "function") return;
    const owners = this.deps.receiptStore.getState().owners;
    const targetOwner = owners[`side:${tid}`] ?? owners.main;
    const remaining: RawProtocolRequest[] = [
      ...(targetOwner?.approvals ?? []).filter(a => a.threadId === null || a.threadId === tid).map(a => ({ id: a.id, method: a.method, params: a.params })),
      ...(targetOwner?.questions ?? []).filter(q => q.threadId === null || q.threadId === tid).map(q => ({ id: q.id, method: q.method, params: q.params })),
    ];
    this.queueHooks.onRequestsChanged(tid, remaining);
  }

  setQueueRuntimeHooks = (hooks: QueueRuntimeHooks): void => {
    this.queueHooks = { ...this.queueHooks, ...hooks };
  };

  subscribeQueueEditRecovery = (listener: () => void): (() => void) => {
    this.queueEditListeners.add(listener);
    return () => {
      this.queueEditListeners.delete(listener);
    };
  };

  private notifyQueueEditChanged(): void {
    for (const listener of [...this.queueEditListeners]) {
      listener();
    }
    this.queueHooks.onRefreshComposer?.();
  }

  private reportNotice(message: string, isError = false): void {
    if (!message) return;
    if (typeof this.queueHooks.onNotice === "function") this.queueHooks.onNotice(message, isError);
    else protocolNotice(message, isError);
  }

  // 按 6072e9be6 恢复（LP-0065 C2-0588 / LP-0078 C2-1320）：旧位置 features/conversation/receipt-context.js & queue.js:110-115
  // 后台/非当前会话的报错暂存至 receiptStore.deferredErrors 待切回补显，已删除/退役会话的错误直接丢弃不覆盖成功提示。
  private reportThreadNotice(threadId: string, message: string, isError = false, ownerKey: ReceiptOwnerKey = "main"): void {
    if (!message) return;
    const tid = threadId.trim();
    if (tid && this.queueHooks.isThreadRetired?.(tid)) return;
    const selectedId = this.resolveSelectedThreadId();
    if (tid && selectedId && selectedId !== tid) {
      this.deps.receiptStore.getState().pushDeferredError(ownerKey, {
        turnId: `thread-notice:${tid}:${message}`,
        threadId: tid,
        message,
        createdAt: this.deps.now(),
        authEpoch: this.deps.receiptStore.getState().authEpoch,
      });
      return;
    }
    this.reportNotice(message, isError);
  }

  private isThreadRunning(threadId: string): boolean {
    if (typeof this.queueHooks.isThreadActive === "function") return this.queueHooks.isThreadActive(threadId);
    const slice = this.deps.liveStore.getState().byThreadId[threadId];
    if (!slice) return false;
    if (slice.thread?.status === "running") return true;
    return Array.isArray(slice.turns) && slice.turns.some(turn => turn?.status === "inProgress");
  }

  private isClaudeOrAgyThread(threadId: string): boolean {
    if (threadId.startsWith("claude-") || threadId.startsWith("antigravity-")) return true;
    const backend = this.deps.liveStore.getState().byThreadId[threadId]?.thread?.backend;
    return backend === "claude" || backend === "antigravity";
  }

  // 按 6072e9be6 恢复（LP-0078 C2-1315）：旧位置 assets/harness/features/queue/state.js
  hasQueuedActionBusyForThread = (threadId: string | null | undefined): boolean => {
    const id = typeof threadId === "string" ? threadId.trim() : "";
    if (!id) return false;
    const directPrefix = `${id}:`;
    const steerPrefix = `steer:${id}:`;
    for (const key of this.inFlightQueueActions) {
      if (key.startsWith(directPrefix) || key.startsWith(steerPrefix)) return true;
    }
    return false;
  };

  // 按 6072e9be6 恢复（LP-0078 C2-1318）：旧位置 assets/harness/features/queue/state.js & queue.js:3534-3556
  // 按 threadId 独立保存队列重排预览，主/侧边多会话并发重排互不覆盖。
  setQueueReorderPreview = (threadId: string, preview: QueueReorderPreviewRecord | null): void => {
    const id = threadId.trim();
    if (!id) return;
    if (!preview) this.queueReorderPreviews.delete(id);
    else this.queueReorderPreviews.set(id, preview);
  };

  getQueueDisplayMessages = <T extends { readonly id?: string }>(threadId: string, messages: readonly T[]): readonly T[] => {
    const id = threadId.trim();
    const preview = id ? this.queueReorderPreviews.get(id) : null;
    if (!preview || !Array.isArray(messages) || messages.length === 0) return messages;
    const currentIds = messages.map(m => m?.id || "");
    if (!sameStringOrder(currentIds, preview.expectedMessageIds)) return messages;
    const byId = new Map(messages.map(m => [m?.id || "", m]));
    const ordered: T[] = [];
    for (const mid of preview.messageIds) {
      const hit = byId.get(mid);
      if (!hit) return messages;
      ordered.push(hit);
    }
    return ordered.length === messages.length ? ordered : messages;
  };

  private recordDiag(name: string, fields: Record<string, unknown>): void {
    if (typeof this.queueHooks.recordDiagnostic === "function") this.queueHooks.recordDiagnostic(name, fields);
    else defaultRecordDiagnostic(name, fields);
  }

  private resolveDeviceId(): string {
    return this.queueHooks.getDeviceId?.() || this.deps.sessionStore.getState().deviceId || coreSession?.device?.id || "";
  }

  private resolveRecoveryScope(): string | null {
    return this.queueHooks.getRecoveryScope?.() ?? privateInputScope(coreSession) ?? this.resolveDeviceId() ?? null;
  }

  private resolveRecoveryGeneration(): number {
    return this.queueHooks.getRecoveryGeneration?.() ?? this.deps.receiptStore.getState().authEpoch ?? 0;
  }

  private resolveSelectedThreadId(): string | null {
    return this.queueHooks.getSelectedThreadId?.() ?? this.deps.sessionStore.getState().selectedThreadId ?? null;
  }

  private isOnlineForThread(threadId: string): boolean {
    if (typeof this.queueHooks.isBackendOnline === "function") return this.queueHooks.isBackendOnline(threadId);
    // 按 6072e9be6 恢复（LP-0055）：独立 Store 运行时未初始化旧 coreSession 时以 sessionStore.connected 为准；
    // 已初始化 coreSession 时必须按目标线程所属后端独立走 backendConnected，避免主面板停在离线 Codex 时连坐拦截侧边 Claude/Antigravity。
    if (!coreSession) return this.deps.sessionStore.getState().connected !== false;
    const slice = this.deps.liveStore.getState().byThreadId[threadId];
    return Boolean(backendConnected(slice?.thread || threadId));
  }

  private isReadOnlyForThread(threadId: string): boolean {
    if (typeof this.queueHooks.isThreadReadOnly === "function") return this.queueHooks.isThreadReadOnly(threadId);
    return this.deps.sessionStore.getState().readOnly === true || threadReadOnly(threadId);
  }

  private isQueueEditRecoverySupported(threadId: string): boolean {
    if (typeof this.queueHooks.supportsQueueEditRecovery === "function") return this.queueHooks.supportsQueueEditRecovery(threadId);
    const slice = this.deps.liveStore.getState().byThreadId[threadId];
    return queueCapability("queueEditRecovery", threadId, slice?.thread);
  }

  private isOwnerBusy(ownerKey: ReceiptOwnerKey, threadId?: string): boolean {
    const state = this.deps.receiptStore.getState();
    const activity = threadId ? state.getActivityForTarget(ownerKey, buildReceiptTargetKey({ threadId })) : state.owners[ownerKey]?.activities;
    return Boolean(activity?.busy || activity?.sending);
  }

  private confirmUserAction(title: string, body: string, confirmLabel = "确认", danger = false, kind = ""): Promise<boolean> {
    if (typeof this.queueHooks.confirmAction === "function") {
      return this.queueHooks.confirmAction(title, body, confirmLabel, danger, kind);
    }
    return Promise.resolve(protocolConfirmAction(title, body, confirmLabel, danger, kind)).then(Boolean);
  }

  private finishLocalQueuedEdit(edit: any): void {
    if (!edit) return;
    const hookFinish = getPendingHostHooks().finishQueuedMessageEdit;
    if (typeof hookFinish === "function") {
      hookFinish(edit);
      return;
    }
    if (queuedEdits.get(edit.threadId) === edit) {
      queuedEdits.delete(edit.threadId);
    }
    if (editingQueuedMessage === edit) {
      setEditingQueuedMessage(null);
    }
    try {
      const storage = typeof globalThis.sessionStorage !== "undefined" ? globalThis.sessionStorage : null;
      if (storage) {
        const remaining = [...queuedEdits.values()].map(item => sanitizeQueuedEdit(item));
        if (remaining.length) storage.setItem("elves-queue-edits", JSON.stringify(remaining));
        else storage.removeItem("elves-queue-edits");
      }
    } catch {
      this.reportNotice("无法保存队列编辑草稿，请保持页面打开并完成发送。", true);
    }
  }

  private completeLocalQueuedEditAction(action: string, payload: { readonly threadId: string; readonly editId: string }, result?: QueueSnapshotLike): void {
    const hookComplete = getPendingHostHooks().completeQueuedEditAction;
    if (typeof hookComplete === "function") {
      hookComplete(action, payload, result);
      return;
    }
    const edit = queuedEditById(payload.threadId, payload.editId) || queuedEdits.get(payload.threadId);
    if (edit?.editId === payload.editId) {
      this.finishLocalQueuedEdit(edit);
    }
    if (Array.isArray(result?.queuedMessages)) {
      syncQueueSnapshot(this.deps.liveStore, payload.threadId, result, { authoritative: false, updatedAt: this.deps.now() });
    }
  }

  private updateRequestItemStatus(ownerKey: ReceiptOwnerKey, requestId: string, status: "pending" | "submitting" | "confirming"): void {
    const store = this.deps.receiptStore.getState();
    const owner = store.owners[ownerKey];
    if (!owner) return;
    const approvals = patchEntryStatus(owner.approvals, requestId, status);
    const questions = patchEntryStatus(owner.questions, requestId, status);
    if (approvals.changed || questions.changed) {
      store.setApprovalsAndQuestions(ownerKey, { approvals: approvals.next, questions: questions.next, authEpoch: store.authEpoch });
    }
  }

  private applyRequestsResult(
    ownerKey: ReceiptOwnerKey,
    threadId: string,
    requestId: string,
    result: RequestsSnapshotLike | undefined,
    partition: "blocking" | "async",
    authEpoch: number,
  ): void {
    const store = this.deps.receiptStore.getState();
    if (store.authEpoch !== authEpoch) return;
    const selectedId = this.deps.sessionStore.getState().selectedThreadId?.trim() ?? "";
    const mainSwitchedAway = ownerKey === MAIN_RECEIPT_OWNER_KEY && Boolean(selectedId && selectedId !== threadId);
    const sideKey: ReceiptOwnerKey = `side:${threadId}`;
    const hasSideOwner = Boolean(store.owners[sideKey]);
    if (Array.isArray(result?.requests)) {
      const ingestOpts = {
        partition,
        threadId,
        requestsEpoch: result.requestsEpoch ?? null,
        requestsRevision: result.requestsRevision ?? null,
        authEpoch,
      };
      if (!mainSwitchedAway) {
        store.ingestProtocolRequests(ownerKey, result.requests, ingestOpts);
      } else {
        store.recordResolvedRequest(threadId, requestId, authEpoch);
      }
      if (mainSwitchedAway && hasSideOwner) {
        store.ingestProtocolRequests(sideKey, result.requests, ingestOpts);
      }
      this.queueHooks.onRequestsChanged?.(threadId, result.requests);
      return;
    }
    store.recordResolvedRequest(threadId, requestId, authEpoch);
    if (!mainSwitchedAway) {
      store.resolveRequest(ownerKey, requestId, { threadId, authEpoch });
      const updatedOwner = this.deps.receiptStore.getState().owners[ownerKey];
      const remaining: RawProtocolRequest[] = [
        ...(updatedOwner?.approvals ?? []).filter(a => !a.threadId || a.threadId === threadId).map(a => ({ id: a.id, method: a.method, params: a.params })),
        ...(updatedOwner?.questions ?? []).filter(q => !q.threadId || q.threadId === threadId).map(q => ({ id: q.id, method: q.method, params: q.params })),
      ];
      this.queueHooks.onRequestsChanged?.(threadId, remaining);
      return;
    }
    if (hasSideOwner) {
      store.resolveRequest(sideKey, requestId, { threadId, authEpoch });
    }
    const targetId = String(requestId).trim();
    const prevRequests = this.deps.liveStore.getState().byThreadId[threadId]?.thread?.requests;
    if (Array.isArray(prevRequests)) {
      this.queueHooks.onRequestsChanged?.(
        threadId,
        prevRequests.filter(req => String((req as { readonly id?: unknown })?.id ?? "").trim() !== targetId),
      );
    }
  }

  private patchAsyncQuestionReceiptState(
    ownerKey: ReceiptOwnerKey,
    requestId: string,
    status: "pending" | "submitting" | "confirming",
    receiptMeta: { readonly submissionState?: "pending" | "unknown"; readonly receiptSkip?: boolean; readonly hasLocalReceipt?: boolean } | null,
    threadId?: string,
  ): boolean {
    const store = this.deps.receiptStore.getState();
    const owner = store.owners[ownerKey];
    if (!owner) return false;
    const tid = typeof threadId === "string" ? threadId.trim() : "";
    let changed = false;
    const nextQuestions = owner.questions.map(item => {
      if (item.id !== requestId) return item;
      if (tid && item.threadId !== null && item.threadId !== tid) return item;
      const prevParams = item.params ?? {};
      const nextSub = receiptMeta?.submissionState;
      const nextSkip = receiptMeta?.receiptSkip === true ? true : undefined;
      const nextLocal = receiptMeta?.hasLocalReceipt === true ? true : undefined;
      if (
        item.status === status &&
        prevParams.submissionState === nextSub &&
        (prevParams.receiptSkip === true ? true : undefined) === nextSkip &&
        (prevParams.hasLocalReceipt === true ? true : undefined) === nextLocal
      ) {
        return item;
      }
      changed = true;
      const nextParams: Record<string, unknown> = { ...prevParams };
      if (receiptMeta) {
        if (receiptMeta.submissionState) nextParams.submissionState = receiptMeta.submissionState;
        else delete nextParams.submissionState;
        if (receiptMeta.receiptSkip) nextParams.receiptSkip = true;
        else delete nextParams.receiptSkip;
        if (receiptMeta.hasLocalReceipt) nextParams.hasLocalReceipt = true;
        else delete nextParams.hasLocalReceipt;
      } else {
        delete nextParams.submissionState;
        delete nextParams.receiptSkip;
        delete nextParams.hasLocalReceipt;
      }
      return { ...item, status, params: nextParams };
    });
    if (changed) {
      store.setApprovalsAndQuestions(ownerKey, { approvals: owner.approvals, questions: nextQuestions, authEpoch: store.authEpoch });
    }
    return changed;
  }

  // 按 6072e9be6 恢复（LP-0229）：主/侧同时打开同一会话时同步更新所有匹配 owner 的异步问答锁态。
  private patchAsyncQuestionReceiptStateForThread(
    threadId: string,
    requestId: string,
    status: "pending" | "submitting" | "confirming",
    receiptMeta: { readonly submissionState?: "pending" | "unknown"; readonly receiptSkip?: boolean; readonly hasLocalReceipt?: boolean } | null,
  ): boolean {
    const owners = Object.keys(this.deps.receiptStore.getState().owners) as ReceiptOwnerKey[];
    let anyChanged = false;
    for (const ownerKey of owners) {
      if (this.patchAsyncQuestionReceiptState(ownerKey, requestId, status, receiptMeta, threadId)) {
        anyChanged = true;
      }
    }
    return anyChanged;
  }

  private settleAsyncErrorOrState(
    mapKey: string,
    record: AsyncQuestionReceiptRecord,
    state: "pending" | "unknown" | "failed",
    error?: string,
  ): ApprovalActionOutcome {
    // 按 6072e9be6 恢复（LP-0312）：旧位置 assets/harness/features/approval-requests.js:259-267,399
    // 修改或清理 asyncQuestionReceipts 前必须校验当前映射记录仍是原 receiptId，避免迟到的初始回执覆写或清除新写入的回执。
    if (this.asyncQuestionReceipts.get(mapKey)?.receiptId !== record.receiptId) {
      return { status: "unknown", requestId: record.requestId };
    }
    if (state === "failed") {
      this.asyncQuestionReceipts.delete(mapKey);
      this.persistAsyncQuestionReceipts();
      this.patchAsyncQuestionReceiptStateForThread(record.threadId, record.requestId, "pending", null);
      this.notifyThreadRequestsChanged(record.threadId);
      return { status: "failed", requestId: record.requestId, error: error || "回答提交失败" };
    }
    const nextState = state === "pending" ? "pending" : "unknown";
    this.asyncQuestionReceipts.set(mapKey, { ...record, state: nextState, updatedAt: this.deps.now() });
    this.persistAsyncQuestionReceipts();
    // 按 6072e9be6 恢复（LP-0452）：旧位置 assets/harness/features/approvals.js:52,132-191
    this.patchAsyncQuestionReceiptStateForThread(record.threadId, record.requestId, "confirming", {
      submissionState: nextState,
      receiptSkip: record.skip,
      hasLocalReceipt: true,
    });
    this.notifyThreadRequestsChanged(record.threadId);
    return { status: state, requestId: record.requestId, error };
  }

  private settleAsyncQuestionEnvelope(
    mapKey: string,
    record: AsyncQuestionReceiptRecord,
    env: ReceiptEnvelope<RequestsSnapshotLike & { readonly threadId?: string; readonly requestId?: string; readonly outcomeUnknown?: boolean }>,
    authEpoch: number,
  ): ApprovalActionOutcome {
    // 按 6072e9be6 恢复（LP-0312 / LP-0094）：旧位置 assets/harness/features/approval-requests.js:258-315
    if (
      this.deps.receiptStore.getState().authEpoch !== authEpoch ||
      this.asyncQuestionReceipts.get(mapKey)?.receiptId !== record.receiptId ||
      (typeof env.requestId === "string" && env.requestId !== record.receiptId) ||
      (typeof env.result?.threadId === "string" && env.result.threadId !== record.threadId) ||
      (typeof env.result?.requestId === "string" && env.result.requestId !== record.requestId)
    ) {
      return { status: "unknown", requestId: record.requestId };
    }
    const state = normalizeReceiptEnvelopeState(env);
    const outcomeUnknown = env.result?.outcomeUnknown === true;
    if (state === "completed" && env.result?.ok !== false && !outcomeUnknown) {
      this.asyncQuestionReceipts.delete(mapKey);
      this.persistAsyncQuestionReceipts();
      this.questionDrafts.delete(mapKey);
      // 按 6072e9be6 恢复（LP-0094）：切到另一会话后核对原回答，仅解除原锁，不得改写当前会话的问题列表与草稿。
      const selectedId = this.resolveSelectedThreadId();
      if (record.ownerKey !== "main" || !selectedId || selectedId === record.threadId) {
        this.applyRequestsResult(record.ownerKey, record.threadId, record.requestId, env.result, "async", authEpoch);
      }
      return { status: "completed", requestId: record.requestId };
    }
    if (state === "failed" && !outcomeUnknown) {
      return this.settleAsyncErrorOrState(mapKey, record, "failed", env.result?.message);
    }
    return this.settleAsyncErrorOrState(mapKey, record, state === "pending" && !outcomeUnknown ? "pending" : "unknown", env.result?.message);
  }

  private clearApprovalConfirmTimer(replyKey: string): void {
    const timer = this.approvalConfirmTimers.get(replyKey);
    if (timer) {
      clearTimeout(timer);
      this.approvalConfirmTimers.delete(replyKey);
    }
  }

  private scheduleApprovalConfirmEscalation(ownerKey: ReceiptOwnerKey, replyKey: string, requestId: string, authEpoch: number): void {
    this.clearApprovalConfirmTimer(replyKey);
    // 按 6072e9be6 恢复（LP-0451）：202 pending 刚落地时先保持 submitting（避免短暂处理闪现核对条），超过反馈阈值（1500ms）仍未结案再升级为 confirming 展示「核对状态」。
    const timer = setTimeout(() => {
      this.approvalConfirmTimers.delete(replyKey);
      if (this.disposed || this.deps.receiptStore.getState().authEpoch !== authEpoch) return;
      const current = this.approvalReplies.get(replyKey);
      if (!current || current.state !== "pending") return;
      this.approvalReplies.set(replyKey, { state: "unknown", updatedAt: this.deps.now() });
      this.updateRequestItemStatus(ownerKey, requestId, "confirming");
    }, 1500);
    this.approvalConfirmTimers.set(replyKey, timer);
  }

  private async sendBlockingDecision(params: {
    readonly ownerKey: ReceiptOwnerKey;
    readonly threadId: string;
    readonly requestId: string;
    readonly method: string;
    readonly action: "approve" | "answer";
    readonly fields: Record<string, unknown>;
    readonly isSidePanel?: boolean;
  }): Promise<ApprovalActionOutcome> {
    const id = assertThreadWritable(this.deps, params.threadId);
    const lockKey = `${params.ownerKey}:${id}:${params.requestId}`;
    const replyKey = `${id}:${params.requestId}`;
    if (this.inFlightRequests.has(lockKey)) return { status: "pending", requestId: params.requestId, error: "请求正在提交中，请稍候。" };
    const authEpoch = this.deps.receiptStore.getState().authEpoch;
    const receiptId = createIdempotencyKey(this.deps.transport);
    const track = () => this.pendingActions.set(receiptId, { threadId: id, ownerKey: params.ownerKey, requestId: params.requestId });
    this.inFlightRequests.add(lockKey);
    this.approvalReplies.set(replyKey, { state: "pending", updatedAt: this.deps.now() });
    this.updateRequestItemStatus(params.ownerKey, params.requestId, "submitting");
    try {
      const env = await this.deps.callJson<ReceiptEnvelope<RequestsSnapshotLike & { readonly outcomeUnknown?: boolean }>>(
        `/api/action/${params.action}`,
        { threadId: id, requestId: params.requestId, method: params.method, ...params.fields },
        { idempotencyKey: receiptId, isSidePanel: params.isSidePanel },
      );
      if (this.deps.receiptStore.getState().authEpoch !== authEpoch) return { status: "unknown", requestId: params.requestId };
      const state = normalizeReceiptEnvelopeState(env);
      if (state === "completed") {
        // 按 6072e9be6 恢复（LP-0232）：旧位置 assets/harness/features/approval-requests.js:236-241
        // 返回体含完整 requests 快照时直接应用并清理 approvalReplies；仅返回 { ok: true } 时保持 pending 等原生快照同步，
        // 随后静默刷新视图，已明确接受的答复不会因为只读刷新失败而退回“结果未知”、弹多余通知或清除后续审批。
        if (Array.isArray(env.result?.requests)) {
          this.clearApprovalConfirmTimer(replyKey);
          this.approvalReplies.delete(replyKey);
          this.applyRequestsResult(params.ownerKey, id, params.requestId, env.result, "blocking", authEpoch);
        } else {
          this.clearApprovalConfirmTimer(replyKey);
          const replyState: "pending" | "unknown" = env.result?.outcomeUnknown === true ? "unknown" : "pending";
          this.approvalReplies.set(replyKey, { state: replyState, updatedAt: this.deps.now() });
          // 按 6072e9be6 恢复（LP-0232）：已明确接受的审批在 reloadThread 刷新期间保持 submitting 等待态，仅 outcomeUnknown 才切入 confirming 未知核对态。
          this.updateRequestItemStatus(params.ownerKey, params.requestId, replyState === "unknown" ? "confirming" : "submitting");
          if (typeof this.queueHooks.onReloadThread === "function") {
            await Promise.resolve(this.queueHooks.onReloadThread(id)).catch(() => {});
          } else {
            this.applyRequestsResult(params.ownerKey, id, params.requestId, env.result, "blocking", authEpoch);
          }
        }
        return { status: "completed", requestId: params.requestId };
      }
      if (state === "failed") {
        this.clearApprovalConfirmTimer(replyKey);
        this.approvalReplies.delete(replyKey);
        const message = env.result?.message || "操作被拒绝";
        this.updateRequestItemStatus(params.ownerKey, params.requestId, "pending");
        this.reportNotice(message, true);
        return { status: "failed", requestId: params.requestId, error: message };
      }
      track();
      this.approvalReplies.set(replyKey, { state: state === "pending" ? "pending" : "unknown", updatedAt: this.deps.now() });
      // 按 6072e9be6 恢复（LP-0235 / LP-0451）：202 pending 等待期先保持 submitting 禁用按钮，超过反馈阈值（1500ms）仍未结案自动升级为 confirming 展示「核对状态」。
      this.updateRequestItemStatus(params.ownerKey, params.requestId, state === "pending" ? "submitting" : "confirming");
      if (state === "pending") {
        this.scheduleApprovalConfirmEscalation(params.ownerKey, replyKey, params.requestId, authEpoch);
      } else {
        this.clearApprovalConfirmTimer(replyKey);
      }
      return { status: state, requestId: params.requestId, error: env.result?.message };
    } catch (rawError) {
      const err = toApiError(rawError, "审批提交失败");
      if (this.deps.receiptStore.getState().authEpoch !== authEpoch) return { status: "unknown", requestId: params.requestId };
      const errState = classifyOperationErrorState(err);
      if (errState === "failed") {
        // 按 6072e9be6 恢复（LP-0232）：旧位置 assets/harness/features/approval-requests.js:244-251
        // 明确拒绝（503/409 等）立即清空 approvalReplies 不滞留核对态，并直接通知原生拒绝原文。
        this.approvalReplies.delete(replyKey);
        this.updateRequestItemStatus(params.ownerKey, params.requestId, "pending");
        this.reportNotice(err.message, true);
        return { status: "failed", requestId: params.requestId, error: err.message };
      }
      track();
      this.approvalReplies.set(replyKey, { state: errState === "pending" ? "pending" : "unknown", updatedAt: this.deps.now() });
      this.updateRequestItemStatus(params.ownerKey, params.requestId, errState === "pending" ? "submitting" : "confirming");
      return { status: errState, requestId: params.requestId, error: err.message };
    } finally {
      this.inFlightRequests.delete(lockKey);
    }
  }

  submitApproval = async (
    ownerKey: ReceiptOwnerKey,
    threadId: string,
    request: ReceiptApprovalEntry,
    opts: ApprovalSubmitOptions,
  ): Promise<ApprovalActionOutcome> => {
    const decision = PROTOCOL_DECISION[opts.decision];
    // OPT-020 安全白名单：若请求携带后端投影的 approvalOptions 且调用方传入了 optionId，
    // 直接回传 optionId 交由后端按挂起请求白名单还原原生响应（兼容 Codex 权限/MCP/对象决策、Claude updatedPermissions、AGY reject_always）。
    const hasStructuredOptions = Array.isArray(request.params?.approvalOptions) && request.params.approvalOptions.length > 0;
    const isPermissionRequest = request.method === "item/permissions/requestApproval";
    const isElicitation = request.isElicitation || request.method === "mcpServer/elicitation/request";
    const action: "approve" | "answer" = isPermissionRequest || isElicitation ? "answer" : "approve";
    const elicitAction = decision === "accept" || decision === "acceptForSession" ? "accept" : decision === "cancel" ? "cancel" : "decline";
    const elicitPersist: "session" | "always" = opts.optionId === "always" || opts.optionId === "accept_always" ? "always" : "session";
    const fields: Record<string, unknown> = isPermissionRequest
      ? {
          ...(hasStructuredOptions && opts.optionId ? { optionId: opts.optionId } : {}),
          response: {
            grant: decision === "accept" || decision === "acceptForSession",
            scope: decision === "acceptForSession" ? "session" : "turn",
          },
        }
      : isElicitation
        ? {
            ...(hasStructuredOptions && opts.optionId ? { optionId: opts.optionId } : {}),
            response: {
              action: elicitAction,
              content: elicitAction === "accept" ? {} : null,
              _meta: decision === "acceptForSession" ? { persist: elicitPersist } : null,
            },
          }
        : {
            decision,
            ...compactFields({ optionId: opts.optionId, feedback: opts.feedback }),
            ...(typeof opts.optionIndex === "number" ? { option: opts.optionIndex } : {}),
          };
    return this.sendBlockingDecision({ ownerKey, threadId, requestId: request.id, method: request.method, action, fields, isSidePanel: opts.isSidePanel });
  };

  submitBlockingQuestion = async (
    ownerKey: ReceiptOwnerKey,
    threadId: string,
    request: ReceiptQuestionEntry,
    answers: QuestionAnswerMap,
    fields?: readonly QuestionFieldItem[],
  ): Promise<ApprovalActionOutcome> => {
    const err = validateRequiredQuestionFields(fields, answers);
    if (err) return { status: "failed", requestId: request.id, error: err };
    const { id: requestId, method } = request;
    return this.sendBlockingDecision({ ownerKey, threadId, requestId, method, action: "answer", fields: { response: { answers } } });
  };

  skipBlockingQuestion = async (ownerKey: ReceiptOwnerKey, threadId: string, request: ReceiptQuestionEntry): Promise<ApprovalActionOutcome> => {
    return this.sendBlockingDecision({
      ownerKey,
      threadId,
      requestId: request.id,
      method: request.method,
      action: "answer",
      fields: { response: { skip: true } },
    });
  };

  submitAsyncQuestion = async (
    ownerKey: ReceiptOwnerKey,
    threadId: string,
    request: ReceiptQuestionEntry,
    answers: QuestionAnswerMap | null,
    opts: { readonly skip?: boolean; readonly fields?: readonly QuestionFieldItem[] } = {},
  ): Promise<ApprovalActionOutcome> => {
    const id = assertThreadWritable(this.deps, threadId);
    const skip = opts.skip === true;
    if (!skip) {
      const validationError = validateRequiredQuestionFields(opts.fields, answers ?? {});
      if (validationError) return { status: "failed", requestId: request.id, error: validationError };
    }
    const mapKey = `${id}:${request.id}`;
    if (this.asyncQuestionReceipts.has(mapKey)) return { status: "pending", requestId: request.id, error: "原回答回执仍在核对中，请勿重复提交。" };
    const authEpoch = this.deps.receiptStore.getState().authEpoch;
    const receiptId = createIdempotencyKey(this.deps.transport);
    const record: AsyncQuestionReceiptRecord = {
      receiptId,
      deviceId: this.resolveDeviceId(),
      ownerKey,
      threadId: id,
      requestId: request.id,
      state: "pending",
      skip,
      receiptMissing: false,
      updatedAt: this.deps.now(),
    };
    this.asyncQuestionReceipts.set(mapKey, record);
    this.persistAsyncQuestionReceipts();
    this.patchAsyncQuestionReceiptStateForThread(id, request.id, "submitting", {
      submissionState: "pending",
      receiptSkip: skip,
      hasLocalReceipt: true,
    });
    const response = skip ? { skip: true } : { answers: answers ?? {} };
    try {
      const env = await this.deps.callJson<ReceiptEnvelope<RequestsSnapshotLike>>(
        "/api/action/answer",
        { threadId: id, requestId: request.id, method: request.method, response },
        { idempotencyKey: receiptId },
      );
      if (this.deps.receiptStore.getState().authEpoch !== authEpoch || this.asyncQuestionReceipts.get(mapKey)?.receiptId !== record.receiptId) {
        return { status: "unknown", requestId: request.id };
      }
      return this.settleAsyncQuestionEnvelope(mapKey, record, env, authEpoch);
    } catch (rawError) {
      const err = toApiError(rawError, "回答提交失败");
      if (this.deps.receiptStore.getState().authEpoch !== authEpoch || this.asyncQuestionReceipts.get(mapKey)?.receiptId !== record.receiptId) {
        return { status: "unknown", requestId: request.id };
      }
      return this.settleAsyncErrorOrState(mapKey, record, classifyOperationErrorState(err), err.message);
    } finally {
      // 按 6072e9be6 恢复（LP-0229）：旧位置 assets/harness/features/approval-requests.js:411
      // 异步回答提交结束后立即触发回执核对，确保 202 pending 遇 404 时及时转为 unknown + receiptMissing 并开放「查回执 / 已人工确认」。
      void this.recoverAsyncQuestionReceipts();
    }
  };

  setQuestionDraft = (threadId: string, requestId: string, draft: Record<string, unknown> | null): void => {
    const key = `${threadId.trim()}:${requestId}`;
    if (!draft) this.questionDrafts.delete(key);
    else this.questionDrafts.set(key, { ...draft });
  };

  getQuestionDraft = (threadId: string, requestId: string): Readonly<Record<string, unknown>> | null =>
    this.questionDrafts.get(`${threadId.trim()}:${requestId}`) ?? null;

  getActiveQuestionCheckCount = (): number => this.asyncQuestionReceiptChecks.size;

  recoverAsyncQuestionReceipts = async (): Promise<number> => {
    if (typeof document !== "undefined" && document.hidden === true) return 0;
    if (typeof navigator !== "undefined" && navigator.onLine === false) return 0;
    const authEpoch = this.deps.receiptStore.getState().authEpoch;
    const currentDeviceId = this.resolveDeviceId();
    const scope = this.resolveRecoveryScope();
    const checks: Promise<boolean>[] = [];
    // 按 6072e9be6 恢复（LP-0094 / LP-0175 C2-0506）：旧位置 assets/harness/features/approval-requests.js:316-358
    // 查询既有问答回执不依赖原生连接且允许只读态核对，但后台页（document.hidden）与其他设备记录（deviceId 不匹配）零请求；
    // 并发问答回执核对按 (threadId:requestId, receiptId) 共用一次读取，结束仅清理本次 checking 句柄，绝不误删同键后建的新锁。
    for (const [mapKey, record] of [...this.asyncQuestionReceipts.entries()]) {
      if (this.deps.receiptStore.getState().authEpoch !== authEpoch) break;
      if (record.deviceId && currentDeviceId && record.deviceId !== currentDeviceId) continue;
      const active = this.asyncQuestionReceiptChecks.get(mapKey);
      if (active?.receiptId === record.receiptId) {
        checks.push(active.promise);
        continue;
      }
      let resolveHolder!: { readonly receiptId: string; promise: Promise<boolean> };
      const promise = (async (): Promise<boolean> => {
        try {
          // 仅查询既有回执，绝不重发回答或跳过
          const env = await this.deps.callJson<
            ReceiptEnvelope<RequestsSnapshotLike & { readonly threadId?: string; readonly requestId?: string; readonly outcomeUnknown?: boolean }>
          >(`/api/receipts/${encodeURIComponent(record.receiptId)}`, undefined, {
            resourcePriority: "background",
          });
          if (
            this.deps.receiptStore.getState().authEpoch !== authEpoch ||
            this.resolveRecoveryScope() !== scope ||
            this.asyncQuestionReceipts.get(mapKey)?.receiptId !== record.receiptId
          ) {
            return false;
          }
          const outcome = this.settleAsyncQuestionEnvelope(mapKey, record, env, authEpoch);
          if (outcome.status === "completed") {
            // 按 6072e9be6 恢复（LP-0232 / LP-0094）：问答未知回执核对完成后仅当仍停留在原会话（或非主面板）时重读线程，切走会话绝不误刷。
            const selectedId = this.resolveSelectedThreadId();
            if (record.ownerKey !== "main" || !selectedId || selectedId === record.threadId) {
              await Promise.resolve(this.queueHooks.onReloadThread?.(record.threadId)).catch(() => {});
            }
          }
          return outcome.status === "completed" || outcome.status === "failed";
        } catch (rawError) {
          if (
            this.deps.receiptStore.getState().authEpoch === authEpoch &&
            toApiError(rawError).code === 404 &&
            this.asyncQuestionReceipts.get(mapKey)?.receiptId === record.receiptId
          ) {
            this.asyncQuestionReceipts.set(mapKey, { ...record, state: "unknown", receiptMissing: true, updatedAt: this.deps.now() });
            this.persistAsyncQuestionReceipts();
            // 按 6072e9be6 恢复（LP-0229）：旧位置 assets/harness/features/approval-requests.js:341-348
            // 404 时标记 receiptMissing 并转为 unknown，同步刷新主/侧面板审批区与侧栏开放「查回执 / 已人工确认」。
            this.patchAsyncQuestionReceiptStateForThread(record.threadId, record.requestId, "confirming", {
              submissionState: "unknown",
              receiptSkip: record.skip,
              hasLocalReceipt: true,
            });
            this.notifyThreadRequestsChanged(record.threadId);
          }
          return false;
        } finally {
          if (this.asyncQuestionReceiptChecks.get(mapKey) === resolveHolder) {
            this.asyncQuestionReceiptChecks.delete(mapKey);
          }
        }
      })();
      resolveHolder = { receiptId: record.receiptId, promise };
      this.asyncQuestionReceiptChecks.set(mapKey, resolveHolder);
      checks.push(promise);
    }
    const results = await Promise.allSettled(checks);
    return results.filter(r => r.status === "fulfilled" && r.value === true).length;
  };

  getPendingGoalOperation = (threadId: string): PendingGoalOperationRecord | null => this.pendingGoalOperations.get(threadId.trim()) ?? null;

  private applyGoalOperationEnvelope(
    record: PendingGoalOperationRecord,
    env: ReceiptEnvelope<{ readonly threadId?: string; readonly goal?: unknown; readonly message?: string; readonly outcomeUnknown?: boolean }>,
    authEpoch: number,
  ): GoalOperationOutcome {
    const id = record.threadId;
    if (this.deps.receiptStore.getState().authEpoch !== authEpoch || this.pendingGoalOperations.get(id)?.id !== record.id) {
      return { status: "stale", receiptId: record.id };
    }
    const state = normalizeReceiptEnvelopeState(env);
    const outcomeUnknown = env.result?.outcomeUnknown === true;
    if (state === "pending" && !outcomeUnknown) {
      this.pendingGoalOperations.set(id, { ...record, state: "pending", updatedAt: this.deps.now() });
      return { status: "pending", receiptId: record.id };
    }
    if (state === "unknown" || outcomeUnknown) {
      this.pendingGoalOperations.set(id, { ...record, state: "unknown", updatedAt: this.deps.now() });
      return { status: "unknown", receiptId: record.id, error: env.result?.message };
    }
    if (state === "failed") {
      this.pendingGoalOperations.delete(id);
      const message = env.result?.message || "原生目标更新未完成";
      this.reportNotice(message, true);
      return { status: "failed", receiptId: record.id, error: message };
    }
    if (state !== "completed") {
      this.pendingGoalOperations.set(id, { ...record, state: "unknown", updatedAt: this.deps.now() });
      return { status: "unknown", receiptId: record.id };
    }
    const operation = record.payload.operation ?? "edit";
    const updated = env.result?.goal;
    const updatedBaseline = goalEditBaseline(updated);
    const expectedStatus = operation === "pause" ? "paused" : operation === "resume" ? "active" : record.payload.expectedStatus;
    const validResult =
      env.result?.threadId === id &&
      (operation === "delete"
        ? updated === null
        : Boolean(
            updatedBaseline &&
              updatedBaseline.createdAt === record.payload.expectedCreatedAt &&
              updatedBaseline.objective === record.payload.objective &&
              updatedBaseline.status === expectedStatus,
          ));
    if (!validResult) {
      this.pendingGoalOperations.set(id, { ...record, state: "unknown", updatedAt: this.deps.now() });
      return { status: "unknown", receiptId: record.id, error: "目标操作回执内容无效。不会重复提交，请在桌面核对" };
    }
    // 按 6072e9be6 恢复（LP-0094）：旧位置 assets/harness/features/goal/status.js:187-206
    // 结案清除原待决锁，仅当当前会话目标仍匹配原操作基线时才写入 goal，绝不覆盖后来新建的目标。
    this.pendingGoalOperations.delete(id);
    const expectedBaseline = {
      objective: record.payload.expectedObjective,
      status: record.payload.expectedStatus,
      createdAt: record.payload.expectedCreatedAt,
    };
    const currentGoal = this.deps.liveStore.getState().byThreadId[id]?.thread?.goal;
    if (sameGoalEditBaseline(currentGoal, expectedBaseline)) {
      this.deps.liveStore.getState().ingestThreadMeta(id, { goal: updated, updatedAt: this.deps.now() });
    }
    if (operation === "edit") this.reportNotice("目标已更新", false);
    return { status: "completed", receiptId: record.id };
  }

  /**
   * 提交目标控制操作（edit/pause/resume/delete）：结果未知保留原回执锁，防重复暂停/删除。
   * 按 6072e9be6 恢复（LP-0094）：旧位置 assets/harness/features/goal/status.js:391-405
   */
  submitGoalOperation = async (threadId: string, payload: GoalOperationPayload): Promise<GoalOperationOutcome> => {
    const id = assertThreadWritable(this.deps, threadId, "当前会话不可修改目标");
    const existing = this.pendingGoalOperations.get(id);
    if (existing) {
      return { status: existing.state === "submitting" ? "pending" : existing.state, receiptId: existing.id, blocked: true };
    }
    // 按 6072e9be6 恢复（LP-0175 C2-0450）：旧位置 assets/harness/features/goal/status.js:973-977
    // 预算受限（budgetLimited）/用量受限（usageLimited）等非 active/paused/blocked 状态严禁派发暂停/恢复写请求。
    if ((payload.operation === "pause" || payload.operation === "resume") && !GOAL_TOGGLE_ALLOWED_STATUSES.has(payload.expectedStatus)) {
      return {
        status: "failed",
        receiptId: "",
        error:
          payload.expectedStatus === "budgetLimited" ? "目标预算已用尽" : payload.expectedStatus === "usageLimited" ? "当前用量受限" : "当前目标状态不可切换",
      };
    }
    if (!validGoalEditPayload(payload)) {
      return { status: "failed", receiptId: "", error: "目标操作参数无效" };
    }
    const authEpoch = this.deps.receiptStore.getState().authEpoch;
    const receiptId = createIdempotencyKey(this.deps.transport);
    const record: PendingGoalOperationRecord = {
      id: receiptId,
      deviceId: this.resolveDeviceId(),
      threadId: id,
      payload,
      state: "submitting",
      updatedAt: this.deps.now(),
    };
    this.pendingGoalOperations.set(id, record);
    try {
      const env = await this.deps.callJson<
        ReceiptEnvelope<{ readonly threadId?: string; readonly goal?: unknown; readonly message?: string; readonly outcomeUnknown?: boolean }>
      >("/api/action/updateGoal", payload, { idempotencyKey: receiptId });
      return this.applyGoalOperationEnvelope(record, env, authEpoch);
    } catch (rawError) {
      const err = toApiError(rawError, "目标操作失败");
      const errState = classifyOperationErrorState(err);
      if (this.deps.receiptStore.getState().authEpoch === authEpoch && this.pendingGoalOperations.get(id)?.id === record.id) {
        if (errState === "failed") {
          this.pendingGoalOperations.delete(id);
          this.reportNotice(err.message, true);
        } else {
          this.pendingGoalOperations.set(id, { ...record, state: "unknown", updatedAt: this.deps.now() });
        }
      }
      return { status: errState === "failed" ? "failed" : "unknown", receiptId, error: err.message };
    }
  };

  /**
   * 核对原目标操作回执：只查 `/api/receipts/<id>`，绝不重发动作；结案不覆盖后来新建的目标。
   * 按 6072e9be6 恢复（LP-0094）：旧位置 assets/harness/features/goal/status.js:211-238
   */
  checkGoalOperationReceipt = async (threadId: string): Promise<GoalOperationOutcome | null> => {
    const id = threadId.trim();
    const record = this.pendingGoalOperations.get(id);
    if (!id || !record) return null;
    const active = this.inFlightGoalReceiptChecks.get(id);
    if (active?.receiptId === record.id) return active.promise;
    const authEpoch = this.deps.receiptStore.getState().authEpoch;
    let holder!: { readonly receiptId: string; promise: Promise<GoalOperationOutcome> };
    const promise = (async (): Promise<GoalOperationOutcome> => {
      try {
        const env = await this.deps.callJson<
          ReceiptEnvelope<{ readonly threadId?: string; readonly goal?: unknown; readonly message?: string; readonly outcomeUnknown?: boolean }>
        >(`/api/receipts/${encodeURIComponent(record.id)}`, undefined, { resourcePriority: "background" });
        return this.applyGoalOperationEnvelope(record, env, authEpoch);
      } catch (rawError) {
        const err = toApiError(rawError, "核对目标操作回执失败");
        if (this.deps.receiptStore.getState().authEpoch === authEpoch && this.pendingGoalOperations.get(id)?.id === record.id && err.code === 404) {
          this.pendingGoalOperations.set(id, { ...record, state: "unknown", updatedAt: this.deps.now() });
        }
        return { status: "unknown", receiptId: record.id, error: err.message };
      } finally {
        if (this.inFlightGoalReceiptChecks.get(id) === holder) {
          this.inFlightGoalReceiptChecks.delete(id);
        }
      }
    })();
    holder = { receiptId: record.id, promise };
    this.inFlightGoalReceiptChecks.set(id, holder);
    return promise;
  };

  listAsyncQuestionReceipts = (): readonly AsyncQuestionReceiptRecord[] => [...this.asyncQuestionReceipts.values()];

  private collectRecoverablePendingActions(): Array<readonly [string, PendingTrackedAction]> {
    const merged = new Map<string, PendingTrackedAction>(this.pendingActions.entries());
    for (const { ownerKey, entry: pending } of this.deps.receiptStore.getState().listPendingEntries()) {
      if (!pending.receiptId || !pending.threadId || !pending.action || pending.invalid) continue;
      if (!isQueueReceiptAction(pending.action) && pending.action !== "reorderQueued") continue;
      if (merged.has(pending.receiptId)) continue;
      merged.set(pending.receiptId, {
        threadId: pending.threadId,
        ownerKey,
        action: pending.action as TrackedQueueActionKind,
        messageId: pending.messageId ?? undefined,
        clientMessageId: pending.clientMessageId,
        deviceId: pending.deviceId ?? undefined,
        compact: this.steerCompactIds.has(pending.receiptId),
      });
    }
    return [...merged.entries()];
  }

  private async settleQueueReceiptRecovery(receiptId: string, action: PendingTrackedAction, epoch: number): Promise<void> {
    const queueAction = action.action;
    const clientMessageId = action.clientMessageId || receiptId;
    const ownerKey = action.ownerKey;
    const threadId = action.threadId;
    const { stale } = this.deps.captureReceipt(ownerKey, receiptId);
    try {
      const env = await this.deps.callJson<ReceiptEnvelope<RequestsSnapshotLike & QueueSnapshotLike>>(
        `/api/receipts/${encodeURIComponent(receiptId)}`,
        undefined,
        { resourcePriority: "background" },
      );
      if (this.deps.receiptStore.getState().authEpoch !== epoch || stale()) return;
      const state = normalizeReceiptEnvelopeState(env);
      if (state !== "completed" && state !== "failed") return;
      // 同一条消息可能已经重发并产生新一轮回执，迟到旧回执不得覆盖或清除新回执。
      const activePending = this.deps.receiptStore.getState().findPendingByReceiptId(ownerKey, receiptId);
      if (activePending && activePending.receiptId && activePending.receiptId !== receiptId) return;
      if (queueAction && isQueueReceiptAction(queueAction)) {
        if (state === "completed") {
          if (!isValidQueueCompletedReceipt(queueAction, threadId, action.messageId, env.result)) {
            if (activePending) {
              this.deps.receiptStore.getState().updatePendingState(ownerKey, activePending.clientMessageId, { state: "unknown" }, epoch);
            }
            this.reportThreadNotice(threadId, "队列操作回执的会话或消息不匹配，原请求标识已保留，请继续核对原回执。", true, ownerKey);
            return;
          }
          this.pendingActions.delete(receiptId);
          const compact = action.compact === true || this.steerCompactIds.has(receiptId);
          if (queueAction === "steerQueued") {
            const msgId = action.messageId || clientMessageId;
            this.confirmSteerDelivery(ownerKey, threadId, { messageId: msgId, clientMessageId, receiptId }, epoch, env.result, undefined, compact);
            if (typeof this.queueHooks.onReloadThread === "function") {
              void Promise.resolve(this.queueHooks.onReloadThread(threadId)).catch(() => {});
            }
          } else {
            this.deps.receiptStore.getState().clearPending(ownerKey, receiptId);
            const fallback =
              queueAction === "removeQueued" && action.messageId
                ? (this.deps.liveStore.getState().byThreadId[threadId]?.queue.messages ?? []).filter(m => m.id !== action.messageId)
                : undefined;
            this.applyQueueResult(threadId, env.result, fallback);
            // 按 6072e9be6 恢复（LP-0055）：旧位置 assets/harness/features/conversation/conversation-pane.js:428-431,2759-2774
            // pauseQueued / resumeQueued / removeQueued 已完成回执结案后统一追加权威 /api/read/queue 核对，保证主/侧队列视图一致。
            this.pendingQueueReads.add(threadId);
            if (queueAction === "resumeQueued" && !this.isThreadRunning(threadId)) {
              if (ownerKey === "main") this.queueHooks.onClearThreadUnread?.(threadId);
              this.queueHooks.onScheduleReload?.(threadId);
            }
          }
          return;
        }
        // 明确 failed：清除锁定，提示原文；仅 pauseQueued / resumeQueued 自动刷新队列同步服务端状态（LP-0055 按 6072e9be6 恢复：旧位置 conversation-pane.js:2779-2781）
        this.pendingActions.delete(receiptId);
        this.deps.receiptStore.getState().clearPending(ownerKey, receiptId);
        this.reportThreadNotice(threadId, env.result?.message || "队列操作未完成，请核对原消息", true, ownerKey);
        if (queueAction === "pauseQueued" || queueAction === "resumeQueued") {
          this.pendingQueueReads.add(threadId);
        }
        return;
      }
      this.pendingActions.delete(receiptId);
      this.deps.receiptStore.getState().clearPending(ownerKey, receiptId);
      if (action.requestId) {
        if (state === "completed") this.applyRequestsResult(ownerKey, threadId, action.requestId, env.result, "blocking", epoch);
        else this.updateRequestItemStatus(ownerKey, action.requestId, "pending");
      } else if (state === "completed") {
        // 队列可能已继续变化，不能用旧回执覆盖较新的排序、暂停或删除。
        this.pendingQueueReads.add(threadId);
      }
    } catch (rawError) {
      if (this.deps.receiptStore.getState().authEpoch !== epoch) return;
      if (this.inFlightQueueReceiptIds.has(receiptId)) return;
      const err = toApiError(rawError);
      if (action.requestId && !queueAction) {
        // 按 6072e9be6 恢复（LP-0235）：阻塞审批回执轮询返回 404 或错误时从 submitting 转入 confirming 未知态，展示「正在确认操作结果。」与「核对状态」。
        const replyKey = `${threadId}:${action.requestId}`;
        this.approvalReplies.set(replyKey, { state: "unknown", updatedAt: this.deps.now() });
        this.updateRequestItemStatus(ownerKey, action.requestId, "confirming");
        if (err.code === 404) {
          this.pendingActions.delete(receiptId);
          this.deps.receiptStore.getState().clearPending(ownerKey, receiptId);
        }
        return;
      }
      if (err.code === 404 && queueAction && isQueueReceiptAction(queueAction)) {
        // 按 6072e9be6 恢复（LP-0065 C2-0589 / C2-0604 / C2-0606）：旧位置 features/conversation/pending.js:800-825
        // 仅 steerQueued 且为 Claude/AGY 会话时查队列+历史核对原生接收；pause/resume/remove 遇 404 绝不误判为引导成功，静默置 receiptMissing=true 保锁。
        if (queueAction === "steerQueued" && action.messageId && this.isClaudeOrAgyThread(threadId)) {
          await this.verifySteerQueuedReceipt(ownerKey, threadId, action.messageId, receiptId);
          return;
        }
        const activePending = this.deps.receiptStore.getState().findPendingByReceiptId(ownerKey, receiptId);
        if (activePending) {
          this.deps.receiptStore.getState().updatePendingState(ownerKey, activePending.clientMessageId, { state: "unknown", receiptMissing: true }, epoch);
        }
      }
    }
  }

  // 只记录未确定的操作身份，不保存回答、命令或消息正文；恢复时查询原回执，绝不重发。
  recoverPendingActions = async (): Promise<void> => {
    const epoch = this.deps.receiptStore.getState().authEpoch;
    for (const [receiptId, action] of this.collectRecoverablePendingActions()) {
      if (this.deps.receiptStore.getState().authEpoch !== epoch) return;
      await this.settleQueueReceiptRecovery(receiptId, action, epoch);
    }
    // 回执完成和队列核对成功是两件事。失败后只保留待核对的会话，不重发操作，也不重复查已确认的回执。
    for (const id of [...this.pendingQueueReads]) {
      if (this.deps.receiptStore.getState().authEpoch !== epoch) return;
      try {
        await this.reloadQueue(id);
        if (this.deps.receiptStore.getState().authEpoch === epoch) this.pendingQueueReads.delete(id);
      } catch {
        continue;
      }
    }
  };

  private resolveTargetPendingForOwner(
    store: ReturnType<ResolvedRuntimeDeps["receiptStore"]["getState"]>,
    ownerKey: ReceiptOwnerKey,
    target?: { readonly threadId?: string | null; readonly receiptId?: string | null },
  ): PendingReceiptEntry | null {
    const receiptId = target?.receiptId?.trim();
    if (receiptId) return store.findPendingByReceiptId(ownerKey, receiptId);
    const explicitThreadId = target?.threadId?.trim();
    const resolvedThreadId =
      explicitThreadId ||
      (ownerKey.startsWith("side:") ? ownerKey.slice("side:".length).trim() : (this.deps.sessionStore.getState().selectedThreadId?.trim() ?? ""));
    return resolvedThreadId ? store.getPendingForTarget(ownerKey, buildReceiptTargetKey({ threadId: resolvedThreadId })) : null;
  }

  /**
   * 按 6072e9be6 恢复（LP-0065 C2-0589）：旧位置 scripts/harness-ui-state/06-sidebar:5522-5560 & session-aux-controller.js。
   * 队列回执 404（receiptMissing）或损坏（invalid）终态开放“已人工确认”入口，确认期间校验授权代次与设备身份防止误解锁。
   */
  manualUnlockPendingQueueReceipt = async (
    ownerKey: ReceiptOwnerKey,
    target?: { readonly threadId?: string | null; readonly receiptId?: string | null },
  ): Promise<boolean> => {
    const store = this.deps.receiptStore.getState();
    const beforePending = this.resolveTargetPendingForOwner(store, ownerKey, target);
    if (!beforePending || !isQueueReceiptAction(beforePending.action)) return false;
    if (beforePending.receiptMissing !== true && beforePending.invalid !== true) return false;
    const authEpoch = store.authEpoch;
    const deviceId = this.resolveDeviceId();
    const scope = this.resolveRecoveryScope();
    const generation = this.resolveRecoveryGeneration();
    const threadId = beforePending.threadId || "";
    const confirmed = await this.confirmUserAction(
      "解除队列操作锁定",
      "请先检查当前会话与队列状态，确认后再解除锁定；解除锁定不会重发原队列操作。",
      "已人工确认",
      true,
      "queue-receipt-unlock",
    );
    if (!confirmed) return false;
    const afterStore = this.deps.receiptStore.getState();
    const afterPending = beforePending.receiptId
      ? afterStore.findPendingByReceiptId(ownerKey, beforePending.receiptId)
      : afterStore.getPendingForTarget(ownerKey, buildReceiptTargetKey({ threadId }));
    if (
      this.disposed ||
      afterStore.authEpoch !== authEpoch ||
      this.resolveDeviceId() !== deviceId ||
      this.resolveRecoveryScope() !== scope ||
      this.resolveRecoveryGeneration() !== generation ||
      afterPending?.clientMessageId !== beforePending.clientMessageId ||
      afterPending?.receiptId !== beforePending.receiptId
    ) {
      return false;
    }
    if (beforePending.receiptId) {
      this.pendingActions.delete(beforePending.receiptId);
      this.steerMessageIds.delete(beforePending.receiptId);
      this.steerCompactIds.delete(beforePending.receiptId);
    }
    afterStore.clearPending(ownerKey, beforePending.clientMessageId);
    if (threadId && this.isOnlineForThread(threadId)) {
      await this.reloadQueue(threadId).catch(() => {});
    }
    return true;
  };
  // 按 6072e9be6 恢复（LP-0452 / LP-0229）：旧位置 assets/harness/features/approvals.js:158-186
  // 主/侧同时打开同一会话时，侧边解锁须同步刷新主面板与侧边面板审批区，避免主面板滞留失效锁卡片；同步持久化清理 sessionStorage 并在线重读主/侧会话。（LP-0229 按 6072e9be6 恢复）
  dismissAsyncQuestionReceipt = (
    threadId: string,
    requestId: string,
    options?: {
      readonly expectedDeviceId?: string;
      readonly expectedReceiptId?: string;
      readonly online?: boolean;
      readonly onRefresh?: () => void;
      readonly onReload?: () => Promise<unknown> | void;
      readonly reloadMain?: boolean;
    },
  ): boolean => {
    const tid = threadId.trim();
    const mapKey = `${tid}:${requestId}`;
    const existing = this.asyncQuestionReceipts.get(mapKey);
    if (options?.expectedDeviceId && this.resolveDeviceId() !== options.expectedDeviceId) {
      return false;
    }
    if (options?.expectedReceiptId && existing?.receiptId !== options.expectedReceiptId) {
      return false;
    }
    const removed = this.asyncQuestionReceipts.delete(mapKey);
    if (removed) {
      this.persistAsyncQuestionReceipts();
    }
    this.patchAsyncQuestionReceiptStateForThread(tid, requestId, "pending", null);
    if (typeof options?.onRefresh === "function") {
      options.onRefresh();
    }
    if (removed) {
      this.notifyThreadRequestsChanged(tid);
      const liveOnline = typeof options?.online === "boolean" ? options.online : this.isOnlineForThread(tid);
      if (liveOnline) {
        if (typeof options?.onReload === "function") {
          void Promise.resolve(options.onReload()).catch(() => {});
        }
        if (options?.reloadMain === true && this.resolveSelectedThreadId() === tid && typeof this.queueHooks.onReloadThread === "function") {
          void Promise.resolve(this.queueHooks.onReloadThread(tid)).catch(() => {});
        }
      }
    }
    return removed;
  };

  private respondElicitation(
    ownerKey: ReceiptOwnerKey,
    threadId: string,
    requestId: string,
    response: Record<string, unknown>,
    method = "mcpServer/elicitation/request",
  ) {
    return this.sendBlockingDecision({ ownerKey, threadId, requestId, method, action: "answer", fields: { response } });
  }

  submitElicitationForm = async (
    ownerKey: ReceiptOwnerKey,
    threadId: string,
    request: ElicitationRequestItem,
    draft: ReadonlyMap<string, unknown> | Readonly<Record<string, unknown>>,
  ): Promise<ElicitationSubmitOutcome> => {
    // 按 6072e9be6 恢复（LP-0460）：旧位置 assets/harness/features/approvals.js:741-763
    // 无 requestedSchema 的 form / openai/form 裸 JSON 工具询问直接透传已解析 JSON 对象，不得经空 schema 校验清洗为 {}。
    if (request.rawJsonMode) {
      const content = draft instanceof Map ? Object.fromEntries(draft) : draft;
      const outcome = await this.respondElicitation(
        ownerKey,
        threadId,
        request.id,
        { action: "accept", content },
        request.method || "mcpServer/elicitation/request",
      );
      return outcome;
    }
    const validation = validateElicitationDraft(resolveElicitationFields(request), draft);
    if (!validation.ok) return { status: "validation_error", requestId: request.id, validation, error: validation.firstErrorMessage };
    const outcome = await this.respondElicitation(
      ownerKey,
      threadId,
      request.id,
      { action: "accept", content: validation.content },
      request.method || "mcpServer/elicitation/request",
    );
    return { ...outcome, validation };
  };

  declineElicitation = (
    ownerKey: ReceiptOwnerKey,
    threadId: string,
    requestId: string,
    method = "mcpServer/elicitation/request",
  ): Promise<ApprovalActionOutcome> => this.respondElicitation(ownerKey, threadId, requestId, { action: "decline" }, method);

  cancelElicitation = (
    ownerKey: ReceiptOwnerKey,
    threadId: string,
    requestId: string,
    method = "mcpServer/elicitation/request",
  ): Promise<ApprovalActionOutcome> => this.respondElicitation(ownerKey, threadId, requestId, { action: "cancel" }, method);

  reloadQueue = async (threadId: string, signal?: AbortSignal): Promise<readonly ThreadQueueMessage[]> => {
    const id = threadId.trim();
    if (!id) return [];
    const epoch = this.deps.receiptStore.getState().authEpoch;
    const res = await this.deps.callJson<QueueSnapshotLike & { threadId?: string }>("/api/read/queue", { threadId: id }, { signal });
    if (epoch !== this.deps.receiptStore.getState().authEpoch || signal?.aborted) throw new DOMException("队列读取已失效", "AbortError");
    if (!Array.isArray(res?.queuedMessages) || (res.threadId != null && res.threadId !== id)) throw new Error("队列快照无效");
    const messages = res.queuedMessages;
    syncQueueSnapshot(this.deps.liveStore, id, { ...res, queuedMessages: messages }, { authoritative: true, updatedAt: this.deps.now() });
    // 按 6072e9be6 恢复（LP-0068）：队列刷新成功后同步刷新展示缓存（含持久化落盘）。
    rememberThreadDisplay({ id, queuedMessages: messages });
    return messages;
  };

  // 按 6072e9be6 恢复（LP-0642 / LP-0078 C2-1320）：旧位置 assets/harness/features/queue/queue.js:110-115
  private reloadPaneQueueWithNotice(threadId: string, prefix = "队列正在重新核对：", ownerKey: ReceiptOwnerKey = "main"): void {
    void this.reloadQueue(threadId).catch((error: unknown) => {
      const errObj = error as { readonly name?: string; readonly message?: string } | null;
      if (errObj?.name === "AbortError" || this.disposed) return;
      this.reportThreadNotice(threadId, `${prefix}${errObj?.message || "未知错误"}`, true, ownerKey);
    });
  }

  private applyQueueResult(
    threadId: string,
    result: QueueSnapshotLike | undefined,
    fallbackMessages?: readonly ThreadQueueMessage[],
    reloadNoticePrefix = "队列正在重新核对：",
  ) {
    const synced = syncQueueSnapshot(this.deps.liveStore, threadId, result, { authoritative: false, updatedAt: this.deps.now(), fallbackMessages });
    if (!synced) {
      if (result?.queueSyncPending === true || reloadNoticePrefix === "队列顺序同步失败：") {
        this.reloadPaneQueueWithNotice(threadId, reloadNoticePrefix);
      }
      return undefined;
    }
    if (synced.outcome.decision === "needsReload" || result?.queueSyncPending === true) {
      this.reloadPaneQueueWithNotice(threadId, reloadNoticePrefix);
    }
    return synced.messages;
  }

  private async executeQueueMutation(params: {
    readonly ownerKey: ReceiptOwnerKey;
    readonly threadId: string;
    readonly action: "removeQueued" | "pauseQueued" | "resumeQueued" | "reorderQueued";
    readonly body: Record<string, unknown>;
    readonly lockKey?: string;
    readonly fallbackMessages?: () => readonly ThreadQueueMessage[] | undefined;
    readonly errorFallback?: string;
    readonly reloadNoticePrefix?: string;
    readonly returnDraft?: boolean;
    readonly recoveryDraft?: Readonly<Record<string, unknown>> | null;
  }): Promise<{ readonly outcome: QueueMutationOutcome; readonly result?: QueueSnapshotLike }> {
    const existingPending = this.deps.receiptStore
      .getState()
      .getBlockingPendingForTarget(params.ownerKey, buildReceiptTargetKey({ threadId: params.threadId }));
    if (existingPending && existingPending.state !== "failed") {
      return { outcome: { status: "pending", receiptId: existingPending.receiptId || "", error: "存在待确认队列操作，请先核对原回执。" } };
    }
    if (params.lockKey && this.inFlightQueueActions.has(params.lockKey)) {
      return { outcome: { status: "pending", receiptId: "", error: "队列操作正在进行中，请稍候。" } };
    }
    const authEpoch = this.deps.receiptStore.getState().authEpoch;
    const receiptId = createIdempotencyKey(this.deps.transport);
    const messageId = typeof params.body.messageId === "string" ? params.body.messageId : undefined;
    const deviceId = this.resolveDeviceId();
    const operationScope = this.resolveRecoveryScope();
    const track = () => {
      this.pendingActions.set(receiptId, {
        threadId: params.threadId,
        ownerKey: params.ownerKey,
        action: params.action,
        messageId,
        clientMessageId: receiptId,
        deviceId,
      });
      this.deps.receiptStore.getState().updatePendingState(params.ownerKey, receiptId, { state: "unknown", error: null }, authEpoch);
    };
    const clearPending = () => {
      this.pendingActions.delete(receiptId);
      this.deps.receiptStore.getState().clearPending(params.ownerKey, receiptId);
    };
    const shouldReloadOnError = (err?: { readonly notSubmitted?: boolean; readonly code?: number } | null): boolean =>
      // 按 6072e9be6 恢复（LP-0652）：旧位置 assets/harness/features/queue/queued-edit.js:677-680
      // 排队撤回（removeQueued + returnDraft）遇明确失败（非 notSubmitted / 401）且在线时自动重载队列。
      (params.action === "pauseQueued" || params.action === "resumeQueued" || (params.action === "removeQueued" && params.returnDraft === true)) &&
      err?.notSubmitted !== true &&
      err?.code !== 401 &&
      this.isOnlineForThread(params.threadId);
    if (params.lockKey) this.inFlightQueueActions.add(params.lockKey);
    this.inFlightQueueReceiptIds.add(receiptId);
    // 按 6072e9be6 恢复（LP-0065 C2-0599 / C2-0600 / LP-0652）：队列写操作持久登记原回执 ID，撤回时同步持久化 returnDraft 与 recoveryDraft 供断网延迟回执恢复。
    this.deps.receiptStore.getState().setPending(params.ownerKey, {
      clientMessageId: receiptId,
      receiptId,
      threadId: params.threadId,
      action: params.action,
      messageId: messageId ?? null,
      deviceId: deviceId || null,
      operationScope: operationScope ?? null,
      returnDraft: params.returnDraft === true ? true : undefined,
      draft: (params.recoveryDraft as PendingReceiptDraftSnapshot | null | undefined) ?? null,
      state: "sending",
      authEpoch,
    });
    const targetKey = buildReceiptTargetKey({ threadId: params.threadId });
    const releaseActivity = this.deps.receiptStore.getState().beginTargetActivity(params.ownerKey, targetKey, "write", authEpoch);
    try {
      const env = await this.deps.callJson<ReceiptEnvelope<QueueSnapshotLike>>(
        `/api/action/${params.action}`,
        { threadId: params.threadId, ...params.body },
        { idempotencyKey: receiptId },
      );
      if (this.deps.receiptStore.getState().authEpoch !== authEpoch) return { outcome: { status: "unknown", receiptId } };
      const state = normalizeReceiptEnvelopeState(env);
      if (state === "completed") {
        clearPending();
        const applied = this.applyQueueResult(params.threadId, env.result, params.fallbackMessages?.(), params.reloadNoticePrefix);
        if (params.action === "resumeQueued" && !this.isThreadRunning(params.threadId)) {
          if (params.ownerKey === "main") this.queueHooks.onClearThreadUnread?.(params.threadId);
          this.queueHooks.onScheduleReload?.(params.threadId);
        }
        return { outcome: { status: "completed", receiptId, queuedMessages: applied }, result: env.result };
      }
      if (state === "failed") {
        clearPending();
        const resMeta = env.result as { readonly notSubmitted?: boolean; readonly code?: number } | undefined;
        if (shouldReloadOnError(resMeta)) {
          await this.reloadQueue(params.threadId).catch(() => {});
        }
        return { outcome: { status: state, receiptId, error: env.result?.message }, result: env.result };
      }
      track();
      return { outcome: { status: state, receiptId, error: env.result?.message }, result: env.result };
    } catch (rawError) {
      const err = toApiError(rawError, params.errorFallback ?? "队列操作失败");
      const rawMeta = rawError as { readonly notSubmitted?: boolean; readonly code?: number } | null;
      const errState = classifyOperationErrorState(err);
      if (this.deps.receiptStore.getState().authEpoch === authEpoch) {
        if (errState === "failed") {
          clearPending();
          if (shouldReloadOnError({ notSubmitted: rawMeta?.notSubmitted === true, code: err.code ?? rawMeta?.code })) {
            await this.reloadQueue(params.threadId).catch(() => {});
          }
        } else {
          track();
        }
      }
      return { outcome: { status: errState === "failed" ? "failed" : "unknown", receiptId, error: err.message } };
    } finally {
      this.inFlightQueueReceiptIds.delete(receiptId);
      if (params.lockKey) this.inFlightQueueActions.delete(params.lockKey);
      releaseActivity();
    }
  }

  reorderQueuedMessages = async (
    ownerKey: ReceiptOwnerKey,
    threadId: string,
    expectedMessageIds: readonly string[],
    messageIds: readonly string[],
  ): Promise<QueueMutationOutcome> => {
    const id = assertThreadWritable(this.deps, threadId);
    const currentMessages = this.deps.liveStore.getState().byThreadId[id]?.queue.messages ?? [];
    if (sameStringOrder(expectedMessageIds, messageIds)) {
      return { status: "completed", receiptId: createIdempotencyKey(this.deps.transport), queuedMessages: currentMessages };
    }
    // 用户要求（2026-12-23）：已受理（accepted）行已从排队区隐藏，且后端 reorder_visible_items 仅校验待发项；
    // 本地顺序基线同步排除 accepted 行，避免隐藏已受理行后拖动其余排队消息被误拒。
    const currentIds = currentMessages
      .filter(m => m.remoteDeliveryState !== "accepted")
      .map(m => m.id)
      .filter((v): v is string => typeof v === "string" && v.length > 0);
    if (!sameStringOrder(currentIds, expectedMessageIds)) {
      return { status: "failed", receiptId: createIdempotencyKey(this.deps.transport), error: "队列已变化，请重新调整顺序" };
    }
    const body = { messageIds: [...messageIds], expectedMessageIds: [...expectedMessageIds] };
    // 按 6072e9be6 恢复（LP-0642）：旧位置 assets/harness/features/queue/queue.js:170-187
    return (
      await this.executeQueueMutation({
        ownerKey,
        threadId: id,
        action: "reorderQueued",
        body,
        errorFallback: "调整队列顺序失败",
        reloadNoticePrefix: "队列顺序同步失败：",
      })
    ).outcome;
  };

  private runQueueItemAction(
    ownerKey: ReceiptOwnerKey,
    threadId: string,
    action: "removeQueued" | "pauseQueued" | "resumeQueued",
    messageId: string,
    extra: Record<string, unknown> = {},
    mutationOpts: { readonly returnDraft?: boolean; readonly recoveryDraft?: Readonly<Record<string, unknown>> | null } = {},
  ) {
    const id = assertThreadWritable(this.deps, threadId);
    const fallbackMessages =
      action === "removeQueued" ? () => (this.deps.liveStore.getState().byThreadId[id]?.queue.messages ?? []).filter(item => item.id !== messageId) : undefined;
    return this.executeQueueMutation({
      ownerKey,
      threadId: id,
      action,
      body: { messageId, ...extra },
      lockKey: `${id}:${messageId}`,
      fallbackMessages,
      returnDraft: mutationOpts.returnDraft,
      recoveryDraft: mutationOpts.recoveryDraft,
    });
  }

  removeQueuedMessage = async (ownerKey: ReceiptOwnerKey, threadId: string, messageId: string): Promise<QueueMutationOutcome> =>
    (await this.runQueueItemAction(ownerKey, threadId, "removeQueued", messageId)).outcome;

  pauseQueuedMessage = async (ownerKey: ReceiptOwnerKey, threadId: string, messageId: string): Promise<QueueMutationOutcome> =>
    (await this.runQueueItemAction(ownerKey, threadId, "pauseQueued", messageId)).outcome;

  resumeQueuedMessage = async (ownerKey: ReceiptOwnerKey, threadId: string, messageId: string): Promise<QueueMutationOutcome> =>
    (await this.runQueueItemAction(ownerKey, threadId, "resumeQueued", messageId)).outcome;

  // 按 6072e9be6 恢复（LP-0650 / LP-0652 / LP-0063）：旧位置 assets/harness/features/queue/queued-edit.js:437-488,601-680
  // 取回排队消息时附带 returnDraft、expectedClientUserMessageId / expectedCreatedAt 与 recoveryDraft 供断网恢复，
  // 服务端已权威返回 draft 且具备/显式声明锚点时，严格仅采纳服务端结果（队尾为空即无锚点），绝不穿透旧本地兜底。
  withdrawQueuedMessageToDraft = async (
    ownerKey: ReceiptOwnerKey,
    threadId: string,
    messageId: string,
    opts: { readonly recoveryDraft?: Readonly<Record<string, unknown>> | null } = {},
  ): Promise<WithdrawQueuedDraftOutcome> => {
    const messages = this.deps.liveStore.getState().byThreadId[threadId]?.queue.messages ?? [];
    const target = messages.find(item => item.id === messageId) as
      | (ThreadQueueMessage & { readonly createdAt?: number; readonly clientUserMessageId?: string })
      | undefined;
    const fallbackAnchors = collectInsertBeforeIds(messages, messageId);
    const extra: Record<string, unknown> = {
      returnDraft: true,
      ...(typeof target?.clientUserMessageId === "string" && target.clientUserMessageId ? { expectedClientUserMessageId: target.clientUserMessageId } : {}),
      ...(typeof target?.createdAt === "number" && Number.isFinite(target.createdAt) ? { expectedCreatedAt: target.createdAt } : {}),
    };
    const { outcome, result } = await this.runQueueItemAction(ownerKey, threadId, "removeQueued", messageId, extra, {
      returnDraft: true,
      recoveryDraft: opts.recoveryDraft ?? null,
    });
    const draftRec = result?.draft && typeof result.draft === "object" ? (result.draft as Record<string, unknown>) : null;
    const hasAuthoritativeAnchors = Boolean(
      draftRec &&
        ((coreSession as { readonly capabilities?: { readonly queueInsertAnchor?: boolean } } | null)?.capabilities?.queueInsertAnchor === true ||
          (result && Object.hasOwn(result, "queueInsertBeforeIds")) ||
          Object.hasOwn(draftRec, "queueInsertBeforeIds")),
    );
    const rawAuthoritative =
      result && Object.hasOwn(result, "queueInsertBeforeIds")
        ? result.queueInsertBeforeIds
        : draftRec && Object.hasOwn(draftRec, "queueInsertBeforeIds")
          ? draftRec.queueInsertBeforeIds
          : null;
    const normalizeAnchors = (raw: unknown): string[] => {
      if (!Array.isArray(raw)) return [];
      const seen = new Set<string>();
      const out: string[] = [];
      for (const entry of raw) {
        if (typeof entry !== "string") continue;
        const id = entry.trim();
        if (!id || id === messageId || seen.has(id)) continue;
        seen.add(id);
        out.push(id);
      }
      return out;
    };
    const queueInsertBeforeIds = hasAuthoritativeAnchors
      ? normalizeAnchors(rawAuthoritative)
      : Array.isArray(rawAuthoritative)
        ? normalizeAnchors(rawAuthoritative)
        : fallbackAnchors;
    return { ...outcome, withdrawnDraft: result?.draft ?? null, queueInsertBeforeIds, hasAuthoritativeAnchors };
  };

  private confirmSteerDelivery(
    ownerKey: ReceiptOwnerKey,
    threadId: string,
    ids: { readonly messageId: string; readonly clientMessageId: string; readonly receiptId?: string },
    authEpoch: number,
    snapshot?: QueueSnapshotLike | null,
    text?: string,
    compact = false,
    item?: ThreadTurnItem | null,
  ) {
    const store = this.deps.receiptStore.getState();
    const { messageId, clientMessageId } = ids;
    // 按 6072e9be6 恢复（LP-0065 C2-0590）：旧位置 assets/harness/features/queue/queue.js:503
    // 排队压缩（action==="compact"）成功回执绝不伪造用户正文记录。
    if (!compact) {
      const resolvedSentAtMs =
        typeof snapshot?.sentAtMs === "number" && Number.isFinite(snapshot.sentAtMs) && snapshot.sentAtMs > 0 ? snapshot.sentAtMs : undefined;
      const isPendingSteering = snapshot?.pendingSteering === true || item?.pendingSteering === true;
      let resolvedText = text;
      let resolvedItem = item ?? null;
      if (!resolvedItem) {
        const liveList = this.deps.liveStore.getState().byThreadId[threadId]?.queue.messages ?? [];
        const snapshotList = Array.isArray(snapshot?.queuedMessages) ? snapshot.queuedMessages : [];
        const matchedMsg =
          liveList.find(m => m.id === messageId || m.clientUserMessageId === clientMessageId) ??
          snapshotList.find(m => m.id === messageId || m.clientUserMessageId === clientMessageId);
        if (matchedMsg) {
          const derived = queuedMessageConfirmedItem(matchedMsg, threadId) as ThreadTurnItem | null;
          if (derived) {
            resolvedItem = {
              ...derived,
              ...(isPendingSteering ? { pendingSteering: true } : {}),
              ...(resolvedSentAtMs !== undefined ? { sentAtMs: resolvedSentAtMs } : {}),
            } as ThreadTurnItem;
          }
          if (resolvedText === undefined) {
            resolvedText = queueMessageDisplayPrompt(matchedMsg) || undefined;
          }
        }
      } else if (resolvedSentAtMs !== undefined && typeof (resolvedItem as { readonly sentAtMs?: unknown }).sentAtMs !== "number") {
        resolvedItem = {
          ...resolvedItem,
          ...(isPendingSteering ? { pendingSteering: true } : {}),
          sentAtMs: resolvedSentAtMs,
        } as ThreadTurnItem;
      }
      store.recordConfirmedMessage(
        ownerKey,
        {
          clientMessageId,
          threadId,
          turnId: snapshot?.turnId ?? null,
          messageId,
          status: "confirmed",
          text: resolvedText,
          ...(resolvedSentAtMs !== undefined ? { sentAtMs: resolvedSentAtMs } : {}),
          ...(isPendingSteering ? { pendingSteering: true } : {}),
          ...(resolvedItem ? { item: resolvedItem } : {}),
        },
        authEpoch,
      );
    }
    store.clearPending(ownerKey, ids.receiptId || clientMessageId);
    const fallback = (this.deps.liveStore.getState().byThreadId[threadId]?.queue.messages ?? []).filter(item => item.id !== messageId);
    return this.applyQueueResult(threadId, snapshot ?? undefined, fallback);
  }

  private settleSteerIncomplete(
    ownerKey: ReceiptOwnerKey,
    authEpoch: number,
    ids: { readonly receiptId: string; readonly clientMessageId: string },
    status: "pending" | "unknown" | "failed",
    error?: string,
  ): SteerQueuedOutcome {
    const store = this.deps.receiptStore.getState();
    if (status === "failed") store.clearPending(ownerKey, ids.receiptId || ids.clientMessageId);
    else store.updatePendingState(ownerKey, ids.clientMessageId, { state: "unknown", error: error ?? null }, authEpoch);
    return { status, ...ids, error };
  }

  steerQueuedMessage = async (ownerKey: ReceiptOwnerKey, threadId: string, messageId: string): Promise<SteerQueuedOutcome> => {
    const id = assertThreadWritable(this.deps, threadId);
    const store = this.deps.receiptStore.getState();
    // 用户要求普通消息不能被原生当成问答答案；表单等待期间仍可编辑、删除和排序队列。（LP-0645 按 6072e9be6 恢复）
    if (store.getQuestionsForThread(ownerKey, id).some(q => q.params?.nativeForm === true)) {
      this.reportNotice("请先回答或取消当前问题表单", true);
      throw createLocalApiError("请先回答或取消当前问题表单", 409);
    }
    const slice = this.deps.liveStore.getState().byThreadId[id];
    if (slice?.compaction?.active === true) throw createLocalApiError("上下文压缩进行中，暂不可引导发送", 409);
    const existingPending = store.getBlockingPendingForTarget(ownerKey, buildReceiptTargetKey({ threadId: id }));
    if (existingPending && existingPending.state !== "failed") {
      return {
        status: "pending",
        receiptId: existingPending.receiptId || "",
        clientMessageId: existingPending.clientMessageId,
        error: "存在待确认队列操作，请先核对原回执。",
      };
    }
    const targetMsg = slice?.queue.messages.find(item => item.id === messageId);
    const compact = (targetMsg as { readonly action?: string } | undefined)?.action === "compact";
    // 按 6072e9be6 恢复（LP-0065 C2-0590）：旧位置 assets/harness/features/queue/queue.js:987-989
    // 排队压缩不能引导或打断正在执行的轮次，仅在会话空闲时才允许发起重试执行。
    if (compact && this.isThreadRunning(id)) {
      return { status: "failed", receiptId: "", clientMessageId: messageId, error: "等待当前任务结束后压缩" };
    }
    const clientMessageId =
      (typeof targetMsg?.clientUserMessageId === "string" && targetMsg.clientUserMessageId) ||
      (typeof targetMsg?.submissionOptions?.clientUserMessageId === "string" && targetMsg.submissionOptions.clientUserMessageId) ||
      messageId;
    const lockKey = `steer:${id}:${messageId}`;
    if (this.inFlightQueueActions.has(lockKey)) return { status: "pending", receiptId: "", clientMessageId, error: "引导发送正在进行中" };
    const authEpoch = store.authEpoch;
    const receiptId = createIdempotencyKey(this.deps.transport);
    const deviceId = this.resolveDeviceId();
    const operationScope = this.resolveRecoveryScope();
    const isCurrent = () => !this.disposed && this.deps.receiptStore.getState().authEpoch === authEpoch;
    const steerPayload = targetMsg
      ? queuedMessageSendPayload(targetMsg, id)
      : { threadId: id, clientUserMessageId: clientMessageId, prompt: "", images: [], files: [], skills: [], quotes: [] };
    const displayPrompt = typeof steerPayload.prompt === "string" ? steerPayload.prompt : "";
    const images = Array.isArray(steerPayload.images) ? steerPayload.images : [];
    const files = Array.isArray(steerPayload.files) ? steerPayload.files : [];
    // 用户要求桌面、网页、Android 引导均记录点击到正文/队列渲染，不再依赖仅 Android 保存的 remote.steer。（LP-0645 / LP-0052 / LP-0515 按 6072e9be6 恢复）
    const beginTiming = this.queueHooks.beginSendTiming ?? defaultBeginSendTiming;
    const resolvedViewRoot = this.queueHooks.getViewRoot?.(ownerKey, id) ?? resolvePaneViewRootFromDom(ownerKey, id);
    const timing = !compact
      ? beginTiming({
          action: "steerQueued",
          backend: slice?.thread?.backend || "codex",
          instanceId: (slice?.thread as { readonly instanceId?: string } | null | undefined)?.instanceId || "",
          threadId: id,
          isCurrent,
          viewRoot: resolvedViewRoot,
        })
      : null;
    timing?.setContext({
      requestId: receiptId,
      messageId,
      clientUserMessageId: clientMessageId,
      promptChars: displayPrompt.length,
      imageCount: images.length,
      fileCount: files.length,
    });
    const sendDisplay = !compact ? rememberSendDisplay(steerPayload) : null;
    if (sendDisplay) {
      if (!sendDisplay.confirmed) {
        sendDisplay.payload = steerPayload;
        sendDisplay.item = null;
      }
      sendDisplay.messageId = messageId;
    }
    this.inFlightQueueActions.add(lockKey);
    this.inFlightQueueReceiptIds.add(receiptId);
    this.steerMessageIds.set(receiptId, messageId);
    if (compact) this.steerCompactIds.add(receiptId);
    // AGENTS.md 远程发送铁律：引导中绝不提前插入会话正文；仅记录 pending 与活动态
    store.setPending(ownerKey, {
      clientMessageId,
      receiptId,
      threadId: id,
      messageId,
      deviceId: deviceId || null,
      operationScope: operationScope ?? null,
      action: "steerQueued",
      state: "sending",
      authEpoch,
    });
    // 对齐基线 receipt-context.js / queue.js：引导排队消息只加 write 忙锁，不得置 sending: true 让编辑器发送按钮误转圈；
    // 同时使用目标级令牌避免与并发发送/写操作释放互相清零。
    const releaseActivity = store.beginTargetActivity(ownerKey, buildReceiptTargetKey({ threadId: id }), "write", authEpoch);
    this.recordDiag("remote.steer", { phase: "request" });
    const startedAt = typeof performance !== "undefined" && typeof performance.now === "function" ? performance.now() : this.deps.now();
    try {
      const body = { threadId: id, messageId };
      const requestStartedAt = timing?.now?.() ?? startedAt;
      const env = await this.deps.callJson<ReceiptEnvelope<QueueSnapshotLike>>("/api/action/steerQueued", body, { idempotencyKey: receiptId });
      if (timing?.now) timing.markStage("requestMs", Math.max(0, timing.now() - requestStartedAt));
      if (!isCurrent()) {
        timing?.setContext({ outcome: "aborted" });
        return { status: "unknown", receiptId, clientMessageId };
      }
      const state = normalizeReceiptEnvelopeState(env);
      if (state === "completed") {
        // 按 6072e9be6 恢复（LP-0052 / LP-0515）：仅在后端明确受理完成时记录 markAccepted，pending/unknown/failed 态不得伪造受理或可见耗时。
        timing?.markAccepted();
        timing?.setContext({ outcome: "completed", turnId: env.result?.turnId || "" });
        const postSyncStarted = timing?.now?.() ?? startedAt;
        if (sendDisplay) confirmSendDisplay(sendDisplay.payload, env.result, { steering: true });
        if (ownerKey === "main") {
          this.queueHooks.onClearThreadUnread?.(id);
        }
        const text =
          displayPrompt || (typeof targetMsg?.text === "string" ? targetMsg.text : typeof targetMsg?.prompt === "string" ? targetMsg.prompt : undefined);
        const rawConfirmedItem = !compact ? confirmedInputItem(steerPayload) : null;
        const steerSentAtMs =
          typeof env.result?.sentAtMs === "number" && Number.isFinite(env.result.sentAtMs) && env.result.sentAtMs > 0 ? env.result.sentAtMs : undefined;
        const confirmedItem =
          rawConfirmedItem && (rawConfirmedItem.content.length || rawConfirmedItem.quotedReferences?.length)
            ? ({
                ...rawConfirmedItem,
                ...(env.result?.pendingSteering === true ? { pendingSteering: true } : {}),
                ...(steerSentAtMs !== undefined ? { sentAtMs: steerSentAtMs } : {}),
              } as ThreadTurnItem)
            : null;
        const queuedMessages = this.confirmSteerDelivery(
          ownerKey,
          id,
          { messageId, clientMessageId, receiptId },
          authEpoch,
          env.result,
          text,
          compact,
          confirmedItem,
        );
        if (typeof this.queueHooks.onReloadThread === "function") {
          const reloadStartedAt = typeof performance !== "undefined" && typeof performance.now === "function" ? performance.now() : this.deps.now();
          void Promise.resolve(this.queueHooks.onReloadThread(id))
            .then(() => {
              if (!isCurrent()) return;
              const reloadEnd = typeof performance !== "undefined" && typeof performance.now === "function" ? performance.now() : this.deps.now();
              this.recordDiag("remote.steer.reload", { phase: "complete", durationMs: Math.max(0, reloadEnd - reloadStartedAt) });
            })
            .catch((reloadErr: unknown) => {
              if (!isCurrent()) return;
              const reloadEnd = typeof performance !== "undefined" && typeof performance.now === "function" ? performance.now() : this.deps.now();
              const errObj = reloadErr as { readonly name?: string; readonly message?: string } | null;
              this.recordDiag("remote.steer.reload", {
                phase: "failure",
                durationMs: Math.max(0, reloadEnd - reloadStartedAt),
                errorType: errObj?.name || "Error",
                reason: "network-error",
              });
              if (errObj?.message) this.reportNotice(errObj.message, true);
            });
        }
        const finishedAt = typeof performance !== "undefined" && typeof performance.now === "function" ? performance.now() : this.deps.now();
        this.recordDiag("remote.steer", { phase: "complete", durationMs: Math.max(0, finishedAt - startedAt) });
        if (timing?.now) timing.markStage("postSyncMs", Math.max(0, timing.now() - postSyncStarted));
        return { status: "completed", receiptId, clientMessageId, turnId: env.result?.turnId ?? null, queuedMessages };
      }
      timing?.setContext({ outcome: state === "pending" ? "pending" : state === "failed" ? "failed" : "unknown" });
      if (sendDisplay) finishSendDisplay(sendDisplay, state === "failed");
      const incompleteAt = typeof performance !== "undefined" && typeof performance.now === "function" ? performance.now() : this.deps.now();
      this.recordDiag("remote.steer", { phase: "failure", durationMs: Math.max(0, incompleteAt - startedAt), errorType: "ReceiptIncomplete", reason: state });
      return this.settleSteerIncomplete(ownerKey, authEpoch, { receiptId, clientMessageId }, state, env.result?.message);
    } catch (rawError) {
      const err = toApiError(rawError, "引导发送失败");
      const errState = classifyOperationErrorState(err);
      timing?.setContext({
        outcome: errState === "pending" ? "pending" : errState === "failed" ? "failed" : "unknown",
        ...(Number.isSafeInteger(err.code) && (err.code ?? 0) > 0 ? { errorCode: err.code } : {}),
      });
      if (!isCurrent()) return { status: "unknown", receiptId, clientMessageId };
      if (sendDisplay) finishSendDisplay(sendDisplay, errState === "failed");
      const failedAt = typeof performance !== "undefined" && typeof performance.now === "function" ? performance.now() : this.deps.now();
      this.recordDiag("remote.steer", {
        phase: "failure",
        durationMs: Math.max(0, failedAt - startedAt),
        errorType: err.name || "Error",
        reason: "network-error",
      });
      return this.settleSteerIncomplete(ownerKey, authEpoch, { receiptId, clientMessageId }, errState, err.message);
    } finally {
      timing?.flush?.();
      this.inFlightQueueReceiptIds.delete(receiptId);
      this.inFlightQueueActions.delete(lockKey);
      if (!this.deps.receiptStore.getState().findPendingByReceiptId(ownerKey, receiptId)) {
        this.steerMessageIds.delete(receiptId);
        this.steerCompactIds.delete(receiptId);
      }
      releaseActivity();
    }
  };

  verifySteerQueuedReceipt = async (
    ownerKey: ReceiptOwnerKey,
    threadId: string,
    messageId: string,
    receiptId: string,
  ): Promise<{ readonly confirmed: boolean; readonly state: "completed" | "unknown" | "failed" }> => {
    const { authEpoch, pending, stale } = this.deps.captureReceipt(ownerKey, receiptId);
    if (stale() || (pending?.threadId && pending.threadId !== threadId)) return { confirmed: false, state: "unknown" };
    const clientMessageId = pending?.clientMessageId ?? messageId;
    messageId = this.steerMessageIds.get(receiptId) ?? pending?.messageId ?? messageId;
    const compact = this.steerCompactIds.has(receiptId);
    try {
      const env = await this.deps.callJson<ReceiptEnvelope<QueueSnapshotLike>>(`/api/receipts/${encodeURIComponent(receiptId)}`, undefined, {
        resourcePriority: "background",
      });
      if (stale()) return { confirmed: false, state: "unknown" };
      const state = normalizeReceiptEnvelopeState(env);
      if (state === "completed") {
        if (!isValidQueueCompletedReceipt("steerQueued", threadId, messageId, env.result)) {
          this.deps.receiptStore.getState().updatePendingState(ownerKey, clientMessageId, { state: "unknown" }, authEpoch);
          return { confirmed: false, state: "unknown" };
        }
        this.confirmSteerDelivery(ownerKey, threadId, { messageId, clientMessageId, receiptId }, authEpoch, env.result, undefined, compact);
        if (typeof this.queueHooks.onReloadThread === "function") {
          await Promise.resolve(this.queueHooks.onReloadThread(threadId)).catch(() => {});
        }
        return { confirmed: true, state: "completed" };
      }
      if (state === "failed") {
        this.deps.receiptStore.getState().clearPending(ownerKey, receiptId);
        return { confirmed: false, state: "failed" };
      }
      return { confirmed: false, state: "unknown" };
    } catch (rawError) {
      // 按 6072e9be6 恢复（LP-0065 C2-0601 / C2-0604 / C2-0606）：写请求仍在途时并发读取的 404 不标记 receiptMissing；
      // 非在途 404 绝不凭空假定成功：Claude/AGY 先查队列+历史，命中非 pending 原生 userMessage 才释放，否则置 receiptMissing=true 保锁。
      if (stale() || toApiError(rawError).code !== 404) return { confirmed: false, state: "unknown" };
      if (this.inFlightQueueReceiptIds.has(receiptId)) return { confirmed: false, state: "unknown" };
      if (this.isClaudeOrAgyThread(threadId)) {
        const queue = await this.deps.callJson<QueueSnapshotLike>("/api/read/queue", { threadId }).catch(() => null);
        if (!stale() && queue?.threadId === threadId && Array.isArray(queue.queuedMessages) && !queue.queuedMessages.some(m => m.id === messageId)) {
          const history = await this.deps
            .callJson<{ readonly threadId?: string; readonly data?: readonly ThreadTurnRecord[] }>("/api/read/history", { threadId })
            .catch(() => null);
          if (stale()) return { confirmed: false, state: "unknown" };
          const hasNative = (item: ThreadTurnItem) =>
            item.type === "userMessage" && (item.clientId === clientMessageId || item.clientId === messageId) && !item.remotePendingInput;
          const nativeItem =
            history?.threadId === threadId && Array.isArray(history.data)
              ? history.data.flatMap(turn => (Array.isArray(turn.items) ? turn.items : [])).find(hasNative)
              : undefined;
          if (nativeItem) {
            // 按 6072e9be6 恢复（LP-0055）：旧位置 assets/harness/features/conversation/pending.js:817；
            // Claude/AGY 历史 userMessage 文本位于 content 文本块而非顶层 text，须兼容提取避免产生空气泡。
            const rawContent = (nativeItem as { readonly content?: unknown }).content;
            const contentText = Array.isArray(rawContent)
              ? rawContent
                  .map(part =>
                    part &&
                    typeof part === "object" &&
                    (part as { readonly type?: unknown }).type === "text" &&
                    typeof (part as { readonly text?: unknown }).text === "string"
                      ? (part as { readonly text: string }).text
                      : "",
                  )
                  .join("")
                  .trim()
              : "";
            const steeredText = typeof nativeItem.text === "string" && nativeItem.text.trim() ? nativeItem.text : contentText || undefined;
            syncQueueSnapshot(this.deps.liveStore, threadId, queue, { authoritative: true, updatedAt: this.deps.now() });
            this.confirmSteerDelivery(ownerKey, threadId, { messageId, clientMessageId, receiptId }, authEpoch, queue, steeredText, compact);
            // 按 6072e9be6 恢复（LP-0055）：旧位置 assets/harness/features/conversation/conversation-pane.js:2854-2860
            // steer_404_confirmed 确认后同步重读线程，确保主/侧面板正文与剩余队列一致。
            if (typeof this.queueHooks.onReloadThread === "function") {
              await Promise.resolve(this.queueHooks.onReloadThread(threadId)).catch(() => {});
            }
            return { confirmed: true, state: "completed" };
          }
        }
      }
      if (!stale()) {
        this.deps.receiptStore.getState().updatePendingState(ownerKey, clientMessageId, { state: "unknown", receiptMissing: true }, authEpoch);
      }
      return { confirmed: false, state: "unknown" };
    } finally {
      if (!this.deps.receiptStore.getState().findPendingByReceiptId(ownerKey, receiptId)) {
        this.steerMessageIds.delete(receiptId);
        this.steerCompactIds.delete(receiptId);
      }
    }
  };

  // 按 6072e9be6 恢复（LP-0646）：旧位置 assets/harness/features/queue/queued-edit-recovery.js:35-111
  checkQueuedMessageEdit = async (threadId: string, editId: string): Promise<QueueEditReadResponse | null> => {
    const id = threadId.trim();
    if (!id || !editId) return null;
    if (!this.isOnlineForThread(id) || !this.isQueueEditRecoverySupported(id)) return null;
    const deviceId = this.resolveDeviceId();
    const existing = queuedEditChecks.get(editId);
    if (existing?.deviceId === deviceId && existing.promise) {
      return existing.promise;
    }
    const request: {
      deviceId: string;
      loading: boolean;
      result: QueueEditReadResponse | null;
      error: string;
      notFound: boolean;
      promise: Promise<QueueEditReadResponse | null> | null;
    } = {
      deviceId,
      loading: true,
      result: null,
      error: "",
      notFound: false,
      promise: null,
    };
    queuedEditChecks.set(editId, request);
    setQueuedEditCheckVersion(queuedEditCheckVersion + 1);
    this.notifyQueueEditChanged();
    request.promise = (async () => {
      try {
        const result = await this.deps.callJson<QueueEditReadResponse>("/api/read/queueEdit", { threadId: id, editId });
        if (this.disposed || this.resolveDeviceId() !== deviceId || queuedEditChecks.get(editId) !== request) return null;
        if (result?.threadId !== id || result?.editId !== editId) {
          throw new Error("队列编辑状态归属不一致，请重新读取");
        }
        request.result = result;
        if (Array.isArray(result.queuedMessages)) {
          syncQueueSnapshot(this.deps.liveStore, id, result, { authoritative: true, updatedAt: this.deps.now() });
        }
        const matched = this.findQueuedEditPending(id, deviceId);
        const current = matched?.protocolReceipt ?? null;
        if (matched && matched.editId === editId && !result.operationPending) {
          const beginning = matched.action === "beginQueuedEdit" && ["editing", "committed", "canceled"].includes(result.editState || "");
          const dismissed = matched.action === "dismissQueuedEdit" && result.editState === "missing";
          const fingerprintPayload = current?.payload ?? { threadId: id, editId, prompt: matched.storeEntry?.draft?.text ?? "" };
          const terminal =
            ["committed", "canceled"].includes(result.editState || "") &&
            result.result?.ok === true &&
            result.operationFingerprint === (await queuedEditFingerprint(matched.action, fingerprintPayload));
          if ((!current || receiptById(current.id) === current) && (beginning || dismissed || terminal)) {
            this.clearQueuedEditPending(id, editId, matched.storeOwnerKey ?? "main", current, matched.storeEntry, matched.storeOwnerKey);
            this.completeLocalQueuedEditAction(matched.action, { threadId: id, editId }, { ...(result.result as QueueSnapshotLike | undefined), ...result });
            this.reportNotice(
              beginning && result.editState === "editing"
                ? "排队消息已取回输入框"
                : dismissed
                  ? "已结束待确认编辑，未保存、删除或重发消息"
                  : "队列编辑完成状态已核对",
              false,
            );
          }
        }
        return result;
      } catch (rawError) {
        const apiErr = toApiError(rawError, "无法核对队列编辑状态");
        if (!this.disposed && this.resolveDeviceId() === deviceId && queuedEditChecks.get(editId) === request) {
          request.error = apiErr.message || "无法核对队列编辑状态";
          request.notFound = apiErr.code === 404;
        }
        return null;
      } finally {
        request.loading = false;
        request.promise = null;
        setQueuedEditCheckVersion(queuedEditCheckVersion + 1);
        if (!this.disposed && this.resolveDeviceId() === deviceId) {
          this.notifyQueueEditChanged();
        }
      }
    })();
    return request.promise;
  };

  // 按 6072e9be6 恢复（LP-0647）：旧位置 assets/harness/features/queue/queued-edit-recovery.js:170-221
  manualUnlockQueuedMessageEdit = async (ownerKey: ReceiptOwnerKey, threadId: string, editId: string): Promise<boolean> => {
    const id = threadId.trim();
    if (!id || !editId) return false;
    const beforeCheck = queuedEditChecks.get(editId);
    if (!beforeCheck || !beforeCheck.error || beforeCheck.result || beforeCheck.loading) return false;
    if (this.isOwnerBusy(ownerKey, id) || this.isReadOnlyForThread(id)) return false;
    const deviceId = this.resolveDeviceId();
    const scope = this.resolveRecoveryScope();
    const generation = this.resolveRecoveryGeneration();
    const beforeMatched = this.findQueuedEditPending(id, deviceId);
    const body = beforeCheck.notFound
      ? "未找到该会话或编辑记录（可能已被其他端删除或服务已重启）。解除锁定不会修改队列或重发消息，需要保留的文字请先复制。"
      : "核对队列编辑状态失败。请先检查当前会话与队列状态，确认后再解除锁定；解除锁定不会修改队列或重发消息。";
    const confirmed = await this.confirmUserAction("解除队列编辑锁定", body, "已核对，解除锁定", true, "queued-edit-unlock");
    if (!confirmed) return false;
    const afterScope = this.resolveRecoveryScope();
    const afterGeneration = this.resolveRecoveryGeneration();
    if (
      this.disposed ||
      (ownerKey === "main" && this.resolveSelectedThreadId() !== id) ||
      this.resolveDeviceId() !== deviceId ||
      afterScope !== scope ||
      afterGeneration !== generation ||
      this.isOwnerBusy(ownerKey, id) ||
      this.isReadOnlyForThread(id) ||
      queuedEditChecks.get(editId) !== beforeCheck
    ) {
      return false;
    }
    const afterMatched = this.findQueuedEditPending(id, deviceId);
    if (beforeMatched && afterMatched?.receiptId !== beforeMatched.receiptId) return false;
    if (afterMatched && afterMatched.editId === editId) {
      this.clearQueuedEditPending(id, editId, ownerKey, afterMatched.protocolReceipt, afterMatched.storeEntry, afterMatched.storeOwnerKey);
    }
    const existingEdit = queuedEditById(id, editId) || queuedEdits.get(id);
    if (existingEdit?.editId === editId) {
      this.finishLocalQueuedEdit(existingEdit);
    }
    queuedEditChecks.delete(editId);
    setQueuedEditCheckVersion(queuedEditCheckVersion + 1);
    this.notifyQueueEditChanged();
    return true;
  };

  // 按 6072e9be6 恢复（LP-0649）：旧位置 assets/harness/features/queue/queued-edit-recovery.js:239-283
  resumePendingQueuedMessageEdit = async (ownerKey: ReceiptOwnerKey, threadId: string, editId: string): Promise<boolean> => {
    const id = threadId.trim();
    if (!id || !editId) return false;
    const current = receiptForPayload({ threadId: id });
    const deviceId = this.resolveDeviceId();
    const activeEdit = () => editingQueuedMessage || queuedEditById(id, editId) || queuedEdits.get(id);
    if (
      !current ||
      !queuedEditActions.has(current.action) ||
      current.deviceId !== deviceId ||
      current.payload?.threadId !== id ||
      current.payload?.editId !== editId ||
      activeEdit()?.editId !== editId ||
      (ownerKey === "main" && this.resolveSelectedThreadId() !== id) ||
      this.isOwnerBusy(ownerKey, id) ||
      this.isReadOnlyForThread(id)
    ) {
      return false;
    }
    const confirmed = await this.confirmUserAction(
      "继续队列编辑",
      "本机仍保留可恢复的编辑。继续只解除此页的待确认锁定，不会重发上次请求，也不会自动保存或取消；后续保存和取消仍由本机编辑标识防止重复恢复。",
      "继续编辑",
      false,
      "queued-edit-resume",
    );
    if (!confirmed) return false;
    const result = await this.checkQueuedMessageEdit(id, editId);
    const liveReceipt = receiptForPayload({ threadId: id });
    if (
      this.disposed ||
      liveReceipt !== current ||
      this.resolveDeviceId() !== deviceId ||
      (ownerKey === "main" && this.resolveSelectedThreadId() !== id) ||
      activeEdit()?.editId !== editId ||
      !result?.canResume ||
      !this.isOnlineForThread(id) ||
      this.isReadOnlyForThread(id) ||
      this.isOwnerBusy(ownerKey, id)
    ) {
      return false;
    }
    savePending(null, current);
    const liveMatched = this.findQueuedEditPending(id, deviceId);
    if (liveMatched?.storeEntry) {
      this.clearQueuedEditPending(id, editId, ownerKey, null, liveMatched.storeEntry, liveMatched.storeOwnerKey);
    }
    this.notifyQueueEditChanged();
    this.queueHooks.onFocusPromptEditor?.(id);
    return true;
  };

  // 按 6072e9be6 恢复（LP-0649）：旧位置 assets/harness/features/queue/queued-edit-recovery.js:284-344
  dismissQueuedMessageEdit = async (ownerKey: ReceiptOwnerKey, threadId: string, editId: string): Promise<boolean> => {
    const id = threadId.trim();
    if (!id || !editId) return false;
    const deviceId = this.resolveDeviceId();
    const check = queuedEditChecks.get(editId);
    if (
      !check?.result?.canDismiss ||
      !this.isOnlineForThread(id) ||
      this.isReadOnlyForThread(id) ||
      this.isOwnerBusy(ownerKey, id) ||
      (ownerKey === "main" && this.resolveSelectedThreadId() !== id)
    ) {
      return false;
    }
    const cur = receiptForPayload({ threadId: id });
    if (cur && (!queuedEditActions.has(cur.action) || cur.payload?.editId !== editId || cur.payload?.threadId !== id || cur.deviceId !== deviceId)) {
      return false;
    }
    // 精简确认文字，仍要求核对、备份，并明确不改动或重发队列消息。（LP-0649 按 6072e9be6 恢复）
    const confirmed = await this.confirmUserAction(
      "结束待确认编辑",
      "先核对会话和队列、备份修改及附件。仅结束编辑并恢复编辑前草稿，不改动或重发队列消息。",
      "已核对，结束编辑",
      true,
      "queued-edit-dismiss",
    );
    if (!confirmed) return false;
    const curAfter = receiptForPayload({ threadId: id });
    if (
      this.disposed ||
      this.resolveDeviceId() !== deviceId ||
      (ownerKey === "main" && this.resolveSelectedThreadId() !== id) ||
      !this.isOnlineForThread(id) ||
      this.isReadOnlyForThread(id) ||
      this.isOwnerBusy(ownerKey, id)
    ) {
      return false;
    }
    if (
      curAfter &&
      (!queuedEditActions.has(curAfter.action) || curAfter.payload?.editId !== editId || curAfter.payload?.threadId !== id || curAfter.deviceId !== deviceId)
    ) {
      return false;
    }
    const previousPending = curAfter;
    const beforeDismissMatched = this.findQueuedEditPending(id, deviceId);
    if (curAfter || beforeDismissMatched?.storeEntry) {
      this.clearQueuedEditPending(id, editId, ownerKey, curAfter, beforeDismissMatched?.storeEntry ?? null, beforeDismissMatched?.storeOwnerKey ?? null);
    }
    const authEpoch = this.deps.receiptStore.getState().authEpoch;
    const receiptId = createIdempotencyKey(this.deps.transport);
    const releaseActivity = this.deps.receiptStore.getState().beginTargetActivity(ownerKey, buildReceiptTargetKey({ threadId: id }), "write", authEpoch);
    this.notifyQueueEditChanged();
    let dismissed = false;
    try {
      const payload = { threadId: id, editId, confirmed: true };
      const env = await this.deps.callJson<ReceiptEnvelope<QueueSnapshotLike>>("/api/action/dismissQueuedEdit", payload, {
        idempotencyKey: receiptId,
      });
      const state = normalizeReceiptEnvelopeState(env);
      if (state !== "completed" || env.result?.ok === false) {
        throw new Error(env.result?.message || "结束待确认编辑失败");
      }
      dismissed = true;
      this.completeLocalQueuedEditAction("dismissQueuedEdit", { threadId: id, editId }, env.result);
      queuedEditChecks.delete(editId);
      setQueuedEditCheckVersion(queuedEditCheckVersion + 1);
      if (ownerKey !== "main" || this.resolveSelectedThreadId() === id) {
        await this.reloadQueue(id);
      }
      this.reportNotice("已结束待确认编辑，未保存、删除或重发消息", false);
      return true;
    } catch (rawError) {
      const err = toApiError(rawError, "结束待确认编辑失败");
      if (!dismissed && !receiptForPayload({ threadId: id }) && previousPending && this.resolveDeviceId() === deviceId) {
        savePending(previousPending);
      }
      this.reportNotice(err.message, true);
      return false;
    } finally {
      releaseActivity();
      this.notifyQueueEditChanged();
    }
  };

  // 按 6072e9be6 恢复（LP-0647 / LP-0648 / LP-0057）：派生当前会话待确认队列编辑恢复横幅状态（同时支持 receipt-registry 与 receiptStore 水合记录）。
  getQueuedEditRecoveryState = (threadId: string | null | undefined): ExtendedQueuedEditRecoveryState | null => {
    const id = typeof threadId === "string" ? threadId.trim() : "";
    if (!id) return null;
    const deviceId = this.resolveDeviceId();
    const matched = this.findQueuedEditPending(id, deviceId);
    const activeReceipt = matched?.protocolReceipt ?? null;
    const receiptEditId = matched?.editId ?? null;
    const localEdit = queuedEdits.get(id);
    const editId = receiptEditId || (localEdit?.deviceId === deviceId ? localEdit.editId : null);
    if (!editId) return null;
    const supported = this.isQueueEditRecoverySupported(id);
    const targetOnline = this.isOnlineForThread(id);
    if (!supported) {
      return { editId, threadId: id, supported: false, targetOnline };
    }
    const check = queuedEditChecks.get(editId);
    const result = check?.deviceId === deviceId ? (check.result as QueueEditReadResponse | null) : null;
    const edit = queuedEditById(id, editId) || localEdit;
    const draftText = edit?.editId === editId ? edit.text : matched?.storeEntry?.draft?.text || result?.draftText || "";
    const activeEdit = editingQueuedMessage?.threadId === id ? editingQueuedMessage : edit;
    const canResume = Boolean(result?.canResume && activeEdit?.editId === editId && (activeReceipt || matched?.storeEntry) && matched?.editId === editId);
    return {
      editId,
      threadId: id,
      supported: true,
      targetOnline,
      hasResult: Boolean(result),
      draftText: draftText || undefined,
      loading: Boolean(check?.loading),
      error: check?.error || undefined,
      notFound: Boolean(check?.notFound),
      canResume,
      canDismiss: Boolean(result?.canDismiss),
      operationPending: result?.operationPending,
      editState: result?.editState,
    };
  };

  dispose = (): void => {
    this.disposed = true;
    if (this.unsubscribeReceiptStore) {
      this.unsubscribeReceiptStore();
      this.unsubscribeReceiptStore = null;
    }
    this.seenAsyncSnapshotSeq.clear();
    this.pendingActions.clear();
    this.inFlightQueueReceiptIds.clear();
    this.steerCompactIds.clear();
    this.queueReorderPreviews.clear();
    this.pendingQueueReads.clear();
    this.steerMessageIds.clear();
    this.inFlightRequests.clear();
    this.inFlightQueueActions.clear();
    this.asyncQuestionReceipts.clear();
    this.asyncQuestionReceiptChecks.clear();
    this.questionDrafts.clear();
    this.pendingGoalOperations.clear();
    this.inFlightGoalReceiptChecks.clear();
    for (const timer of this.approvalConfirmTimers.values()) clearTimeout(timer);
    this.approvalConfirmTimers.clear();
    this.queueEditListeners.clear();
  };
}

export type ApprovalController = ApprovalControllerRuntime;

export function createApprovalController(options: ApprovalControllerOptions): ApprovalController {
  return new ApprovalControllerRuntime(options);
}
