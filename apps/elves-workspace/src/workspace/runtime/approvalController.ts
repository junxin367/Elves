// Elves 整壳审批、问答三段式卡片、MCP Elicitation 动态表单与排队消息控制（OPT-003）控制器（纯 TypeScript，零 React UI 依赖）：
// 1. 驱动 useReceiptStore 处理命令/文件/权限/MCP 工具审批与阻塞/异步问答；
// 2. 经 approvalElicitationModel.ts 校验 MCP Elicitation JSON Schema 动态表单后执行 accept / decline / cancel；
// 3. 驱动 useThreadLiveStore 与 useReceiptStore 完成排队消息排序、暂停/恢复、删除、撤回编辑（保留原位锚点）与引导发送（OPT-003），
//    严格遵守 AGENTS.md：引导中绝不提前插正文，未知回执仅只读核对绝不自动重发。

import type { RawProtocolRequest, ReceiptApprovalEntry, ReceiptOwnerKey, ReceiptQuestionEntry } from "../../stores";
import type { ThreadQueueMessage, ThreadTurnItem, ThreadTurnRecord } from "../../stores";
import type { ApprovalDecision, ElicitationRequestItem, ElicitationValidationResult, QuestionFieldItem } from "../conversation/conversationModel";
import { findFirstUnansweredRequiredIndex, resolveElicitationFields, validateElicitationDraft } from "../conversation/conversationModel";
import type { BaseRuntimeControllerOptions, QueueSnapshotFields, ReceiptEnvelope, ResolvedRuntimeDeps } from "./authController";
import {
  assertThreadWritable,
  classifyOperationErrorState,
  compactFields,
  createIdempotencyKey,
  createLocalApiError,
  normalizeReceiptEnvelopeState,
  resolveRuntimeStores,
  syncQueueSnapshot,
  toApiError,
} from "./authController";

export type ApprovalControllerOptions = BaseRuntimeControllerOptions;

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
  readonly ownerKey: ReceiptOwnerKey;
  readonly threadId: string;
  readonly requestId: string;
  readonly state: "pending" | "unknown";
  readonly skip: boolean;
  readonly receiptMissing: boolean;
  readonly updatedAt: number;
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
  readonly queueSyncPending?: boolean;
  readonly turnId?: string;
  readonly draft?: Readonly<Record<string, unknown>>;
}

const PROTOCOL_DECISION: Readonly<Record<ApprovalDecision, "accept" | "acceptForSession" | "decline" | "cancel">> = {
  allow_once: "accept",
  allow_always: "acceptForSession",
  deny: "decline",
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

class ApprovalControllerRuntime {
  private readonly deps: ResolvedRuntimeDeps;
  private readonly inFlightRequests = new Set<string>();
  private readonly inFlightQueueActions = new Set<string>();
  private readonly asyncQuestionReceipts = new Map<string, AsyncQuestionReceiptRecord>();
  private readonly pendingActions = new Map<string, { threadId: string; ownerKey: ReceiptOwnerKey; requestId?: string }>();
  private readonly pendingQueueReads = new Set<string>();
  private readonly steerMessageIds = new Map<string, string>();

  constructor(options: ApprovalControllerOptions) {
    this.deps = resolveRuntimeStores(options);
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
    if (Array.isArray(result?.requests)) {
      store.ingestProtocolRequests(ownerKey, result.requests, {
        partition,
        threadId,
        requestsEpoch: result.requestsEpoch ?? null,
        requestsRevision: result.requestsRevision ?? null,
        authEpoch,
      });
      return;
    }
    store.resolveRequest(ownerKey, requestId);
  }

  private settleAsyncErrorOrState(
    mapKey: string,
    record: AsyncQuestionReceiptRecord,
    state: "pending" | "unknown" | "failed",
    error?: string,
  ): ApprovalActionOutcome {
    if (state === "failed") {
      this.asyncQuestionReceipts.delete(mapKey);
      this.updateRequestItemStatus(record.ownerKey, record.requestId, "pending");
      return { status: "failed", requestId: record.requestId, error: error || "回答提交失败" };
    }
    this.asyncQuestionReceipts.set(mapKey, { ...record, state: state === "pending" ? "pending" : "unknown", updatedAt: this.deps.now() });
    this.updateRequestItemStatus(record.ownerKey, record.requestId, "confirming");
    return { status: state, requestId: record.requestId, error };
  }

  private settleAsyncQuestionEnvelope(
    mapKey: string,
    record: AsyncQuestionReceiptRecord,
    env: ReceiptEnvelope<RequestsSnapshotLike>,
    authEpoch: number,
  ): ApprovalActionOutcome {
    const state = normalizeReceiptEnvelopeState(env);
    if (state === "completed" && env.result?.ok !== false) {
      this.asyncQuestionReceipts.delete(mapKey);
      this.applyRequestsResult(record.ownerKey, record.threadId, record.requestId, env.result, "async", authEpoch);
      return { status: "completed", requestId: record.requestId };
    }
    return this.settleAsyncErrorOrState(mapKey, record, state === "completed" ? "failed" : state, env.result?.message);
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
    if (this.inFlightRequests.has(lockKey)) return { status: "pending", requestId: params.requestId, error: "请求正在提交中，请稍候。" };
    const authEpoch = this.deps.receiptStore.getState().authEpoch;
    const receiptId = createIdempotencyKey(this.deps.transport);
    const track = () => this.pendingActions.set(receiptId, { threadId: id, ownerKey: params.ownerKey, requestId: params.requestId });
    this.inFlightRequests.add(lockKey);
    this.updateRequestItemStatus(params.ownerKey, params.requestId, "submitting");
    try {
      const env = await this.deps.callJson<ReceiptEnvelope<RequestsSnapshotLike>>(
        `/api/action/${params.action}`,
        { threadId: id, requestId: params.requestId, method: params.method, ...params.fields },
        { idempotencyKey: receiptId, isSidePanel: params.isSidePanel },
      );
      if (this.deps.receiptStore.getState().authEpoch !== authEpoch) return { status: "unknown", requestId: params.requestId };
      const state = normalizeReceiptEnvelopeState(env);
      if (state === "completed") {
        this.applyRequestsResult(params.ownerKey, id, params.requestId, env.result, "blocking", authEpoch);
        return { status: "completed", requestId: params.requestId };
      }
      if (state !== "failed") track();
      this.updateRequestItemStatus(params.ownerKey, params.requestId, state === "failed" ? "pending" : "confirming");
      return { status: state, requestId: params.requestId, error: env.result?.message || (state === "failed" ? "操作被拒绝" : undefined) };
    } catch (rawError) {
      const err = toApiError(rawError, "审批提交失败");
      if (this.deps.receiptStore.getState().authEpoch !== authEpoch) return { status: "unknown", requestId: params.requestId };
      const errState = classifyOperationErrorState(err);
      if (errState !== "failed") track();
      this.updateRequestItemStatus(params.ownerKey, params.requestId, errState === "failed" ? "pending" : "confirming");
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
    // Codex 权限请求（item/permissions/requestApproval）须走 /api/action/answer 并提交 { response: { grant, scope } }（codex/commands.rs:3006-3016）；
    // MCP 工具审批（mcpServer/elicitation/request）同样走 /api/action/answer；命令/文件审批走 /api/action/approve。
    const isPermissionRequest = request.method === "item/permissions/requestApproval";
    const isElicitation = request.isElicitation || request.method === "mcpServer/elicitation/request";
    const action: "approve" | "answer" = isPermissionRequest || isElicitation ? "answer" : "approve";
    const elicitAction = decision === "accept" || decision === "acceptForSession" ? "accept" : decision === "cancel" ? "cancel" : "decline";
    const fields: Record<string, unknown> = isPermissionRequest
      ? {
          response: {
            grant: decision === "accept" || decision === "acceptForSession",
            scope: decision === "acceptForSession" ? "session" : "turn",
          },
        }
      : isElicitation
        ? {
            response: {
              action: elicitAction,
              content: elicitAction === "accept" ? {} : null,
              _meta: decision === "acceptForSession" ? { persist: "session" } : null,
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
      ownerKey,
      threadId: id,
      requestId: request.id,
      state: "pending",
      skip,
      receiptMissing: false,
      updatedAt: this.deps.now(),
    };
    this.asyncQuestionReceipts.set(mapKey, record);
    this.updateRequestItemStatus(ownerKey, request.id, "submitting");
    const response = skip ? { skip: true } : { answers: answers ?? {} };
    try {
      const env = await this.deps.callJson<ReceiptEnvelope<RequestsSnapshotLike>>(
        "/api/action/answer",
        { threadId: id, requestId: request.id, method: request.method, response },
        { idempotencyKey: receiptId },
      );
      if (this.deps.receiptStore.getState().authEpoch !== authEpoch) return { status: "unknown", requestId: request.id };
      return this.settleAsyncQuestionEnvelope(mapKey, record, env, authEpoch);
    } catch (rawError) {
      const err = toApiError(rawError, "回答提交失败");
      if (this.deps.receiptStore.getState().authEpoch !== authEpoch) return { status: "unknown", requestId: request.id };
      return this.settleAsyncErrorOrState(mapKey, record, classifyOperationErrorState(err), err.message);
    }
  };

  recoverAsyncQuestionReceipts = async (): Promise<number> => {
    const authEpoch = this.deps.receiptStore.getState().authEpoch;
    let settled = 0;
    for (const [mapKey, record] of [...this.asyncQuestionReceipts.entries()]) {
      if (this.deps.receiptStore.getState().authEpoch !== authEpoch) break;
      try {
        // 仅查询既有回执，绝不重发回答或跳过
        const env = await this.deps.callJson<ReceiptEnvelope<RequestsSnapshotLike>>(`/api/receipts/${encodeURIComponent(record.receiptId)}`, undefined, {
          resourcePriority: "background",
        });
        if (this.deps.receiptStore.getState().authEpoch !== authEpoch || this.asyncQuestionReceipts.get(mapKey)?.receiptId !== record.receiptId) continue;
        const outcome = this.settleAsyncQuestionEnvelope(mapKey, record, env, authEpoch);
        if (outcome.status === "completed" || outcome.status === "failed") settled += 1;
      } catch (rawError) {
        if (toApiError(rawError).code === 404 && this.asyncQuestionReceipts.get(mapKey)?.receiptId === record.receiptId) {
          this.asyncQuestionReceipts.set(mapKey, { ...record, state: "unknown", receiptMissing: true, updatedAt: this.deps.now() });
        }
      }
    }
    return settled;
  };

  listAsyncQuestionReceipts = (): readonly AsyncQuestionReceiptRecord[] => [...this.asyncQuestionReceipts.values()];

  // 只记录未确定的操作身份，不保存回答、命令或消息正文；恢复时查询原回执，绝不重发。
  recoverPendingActions = async (): Promise<void> => {
    const epoch = this.deps.receiptStore.getState().authEpoch;
    for (const [receiptId, action] of [...this.pendingActions]) {
      if (this.deps.receiptStore.getState().authEpoch !== epoch) return;
      const env = await this.deps
        .callJson<ReceiptEnvelope<RequestsSnapshotLike & QueueSnapshotLike>>(`/api/receipts/${encodeURIComponent(receiptId)}`, undefined, {
          resourcePriority: "background",
        })
        .catch(() => null);
      if (!env || this.pendingActions.get(receiptId) !== action || this.deps.receiptStore.getState().authEpoch !== epoch) continue;
      const state = normalizeReceiptEnvelopeState(env);
      if (state !== "completed" && state !== "failed") continue;
      this.pendingActions.delete(receiptId);
      if (action.requestId) {
        if (state === "completed") this.applyRequestsResult(action.ownerKey, action.threadId, action.requestId, env.result, "blocking", epoch);
        else this.updateRequestItemStatus(action.ownerKey, action.requestId, "pending");
      } else if (state === "completed") {
        // 队列可能已继续变化，不能用旧回执覆盖较新的排序、暂停或删除。
        this.pendingQueueReads.add(action.threadId);
      }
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
  dismissAsyncQuestionReceipt = (threadId: string, requestId: string): boolean => this.asyncQuestionReceipts.delete(`${threadId}:${requestId}`);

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
    return messages;
  };

  private applyQueueResult(threadId: string, result: QueueSnapshotLike | undefined, fallbackMessages?: readonly ThreadQueueMessage[]) {
    const synced = syncQueueSnapshot(this.deps.liveStore, threadId, result, { authoritative: false, updatedAt: this.deps.now(), fallbackMessages });
    if (!synced) return undefined;
    if (synced.outcome.decision === "needsReload" || result?.queueSyncPending === true) void this.reloadQueue(threadId).catch(() => {});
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
  }): Promise<{ readonly outcome: QueueMutationOutcome; readonly result?: QueueSnapshotLike }> {
    if (params.lockKey && this.inFlightQueueActions.has(params.lockKey)) {
      return { outcome: { status: "pending", receiptId: "", error: "队列操作正在进行中，请稍候。" } };
    }
    const authEpoch = this.deps.receiptStore.getState().authEpoch;
    const receiptId = createIdempotencyKey(this.deps.transport);
    const track = () => this.pendingActions.set(receiptId, { threadId: params.threadId, ownerKey: params.ownerKey });
    if (params.lockKey) this.inFlightQueueActions.add(params.lockKey);
    this.deps.receiptStore.getState().setActivity(params.ownerKey, { busy: true }, authEpoch);
    try {
      const env = await this.deps.callJson<ReceiptEnvelope<QueueSnapshotLike>>(
        `/api/action/${params.action}`,
        { threadId: params.threadId, ...params.body },
        { idempotencyKey: receiptId },
      );
      if (this.deps.receiptStore.getState().authEpoch !== authEpoch) return { outcome: { status: "unknown", receiptId } };
      const state = normalizeReceiptEnvelopeState(env);
      if (state === "completed") {
        const applied = this.applyQueueResult(params.threadId, env.result, params.fallbackMessages?.());
        return { outcome: { status: "completed", receiptId, queuedMessages: applied }, result: env.result };
      }
      if (state !== "failed") track();
      return { outcome: { status: state, receiptId, error: env.result?.message }, result: env.result };
    } catch (rawError) {
      const err = toApiError(rawError, params.errorFallback ?? "队列操作失败");
      if (classifyOperationErrorState(err) !== "failed" && this.deps.receiptStore.getState().authEpoch === authEpoch) track();
      return { outcome: { status: classifyOperationErrorState(err) === "failed" ? "failed" : "unknown", receiptId, error: err.message } };
    } finally {
      if (params.lockKey) this.inFlightQueueActions.delete(params.lockKey);
      this.deps.receiptStore.getState().setActivity(params.ownerKey, { busy: false }, authEpoch);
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
    const currentIds = currentMessages.map(m => m.id).filter((v): v is string => typeof v === "string" && v.length > 0);
    if (!sameStringOrder(currentIds, expectedMessageIds)) {
      return { status: "failed", receiptId: createIdempotencyKey(this.deps.transport), error: "队列已变化，请重新调整顺序" };
    }
    const body = { messageIds: [...messageIds], expectedMessageIds: [...expectedMessageIds] };
    return (await this.executeQueueMutation({ ownerKey, threadId: id, action: "reorderQueued", body, errorFallback: "调整队列顺序失败" })).outcome;
  };

  private runQueueItemAction(
    ownerKey: ReceiptOwnerKey,
    threadId: string,
    action: "removeQueued" | "pauseQueued" | "resumeQueued",
    messageId: string,
    extra: Record<string, unknown> = {},
  ) {
    const id = assertThreadWritable(this.deps, threadId);
    const fallbackMessages =
      action === "removeQueued" ? () => (this.deps.liveStore.getState().byThreadId[id]?.queue.messages ?? []).filter(item => item.id !== messageId) : undefined;
    return this.executeQueueMutation({ ownerKey, threadId: id, action, body: { messageId, ...extra }, lockKey: `${id}:${messageId}`, fallbackMessages });
  }

  removeQueuedMessage = async (ownerKey: ReceiptOwnerKey, threadId: string, messageId: string): Promise<QueueMutationOutcome> =>
    (await this.runQueueItemAction(ownerKey, threadId, "removeQueued", messageId)).outcome;

  pauseQueuedMessage = async (ownerKey: ReceiptOwnerKey, threadId: string, messageId: string): Promise<QueueMutationOutcome> =>
    (await this.runQueueItemAction(ownerKey, threadId, "pauseQueued", messageId)).outcome;

  resumeQueuedMessage = async (ownerKey: ReceiptOwnerKey, threadId: string, messageId: string): Promise<QueueMutationOutcome> =>
    (await this.runQueueItemAction(ownerKey, threadId, "resumeQueued", messageId)).outcome;

  withdrawQueuedMessageToDraft = async (ownerKey: ReceiptOwnerKey, threadId: string, messageId: string): Promise<WithdrawQueuedDraftOutcome> => {
    const queueInsertBeforeIds = collectInsertBeforeIds(this.deps.liveStore.getState().byThreadId[threadId]?.queue.messages ?? [], messageId);
    const { outcome, result } = await this.runQueueItemAction(ownerKey, threadId, "removeQueued", messageId, { returnDraft: true });
    return { ...outcome, withdrawnDraft: result?.draft ?? null, queueInsertBeforeIds };
  };

  private confirmSteerDelivery(
    ownerKey: ReceiptOwnerKey,
    threadId: string,
    ids: { readonly messageId: string; readonly clientMessageId: string },
    authEpoch: number,
    snapshot?: QueueSnapshotLike | null,
    text?: string,
  ) {
    const store = this.deps.receiptStore.getState();
    const { messageId, clientMessageId } = ids;
    store.recordConfirmedMessage(ownerKey, { clientMessageId, threadId, turnId: snapshot?.turnId ?? null, messageId, status: "confirmed", text }, authEpoch);
    store.clearPending(ownerKey, clientMessageId);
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
    if (status === "failed") store.clearPending(ownerKey, ids.clientMessageId);
    else store.updatePendingState(ownerKey, ids.clientMessageId, { state: "unknown", error: error ?? null }, authEpoch);
    return { status, ...ids, error };
  }

  steerQueuedMessage = async (ownerKey: ReceiptOwnerKey, threadId: string, messageId: string): Promise<SteerQueuedOutcome> => {
    const id = assertThreadWritable(this.deps, threadId);
    const store = this.deps.receiptStore.getState();
    if (store.owners[ownerKey]?.questions.some(q => q.params?.nativeForm === true)) throw createLocalApiError("请先回答或取消当前问题表单", 409);
    const slice = this.deps.liveStore.getState().byThreadId[id];
    if (slice?.compaction?.active === true) throw createLocalApiError("上下文压缩进行中，暂不可引导发送", 409);
    const targetMsg = slice?.queue.messages.find(item => item.id === messageId);
    const clientMessageId =
      (typeof targetMsg?.clientUserMessageId === "string" && targetMsg.clientUserMessageId) ||
      (typeof targetMsg?.submissionOptions?.clientUserMessageId === "string" && targetMsg.submissionOptions.clientUserMessageId) ||
      messageId;
    const lockKey = `steer:${id}:${messageId}`;
    if (this.inFlightQueueActions.has(lockKey)) return { status: "pending", receiptId: "", clientMessageId, error: "引导发送正在进行中" };
    const authEpoch = store.authEpoch;
    const receiptId = createIdempotencyKey(this.deps.transport);
    this.inFlightQueueActions.add(lockKey);
    this.steerMessageIds.set(receiptId, messageId);
    // AGENTS.md 远程发送铁律：引导中绝不提前插入会话正文；仅记录 pending 与活动态
    store.setPending(ownerKey, { clientMessageId, receiptId, threadId: id, action: "steerQueued", state: "sending", authEpoch });
    store.setActivity(ownerKey, { busy: true, sending: true }, authEpoch);
    try {
      const body = { threadId: id, messageId };
      const env = await this.deps.callJson<ReceiptEnvelope<QueueSnapshotLike>>("/api/action/steerQueued", body, { idempotencyKey: receiptId });
      if (this.deps.receiptStore.getState().authEpoch !== authEpoch) return { status: "unknown", receiptId, clientMessageId };
      const state = normalizeReceiptEnvelopeState(env);
      if (state === "completed") {
        const text = typeof targetMsg?.text === "string" ? targetMsg.text : typeof targetMsg?.prompt === "string" ? targetMsg.prompt : undefined;
        const queuedMessages = this.confirmSteerDelivery(ownerKey, id, { messageId, clientMessageId }, authEpoch, env.result, text);
        return { status: "completed", receiptId, clientMessageId, turnId: env.result?.turnId ?? null, queuedMessages };
      }
      return this.settleSteerIncomplete(ownerKey, authEpoch, { receiptId, clientMessageId }, state, env.result?.message);
    } catch (rawError) {
      const err = toApiError(rawError, "引导发送失败");
      if (this.deps.receiptStore.getState().authEpoch !== authEpoch) return { status: "unknown", receiptId, clientMessageId };
      return this.settleSteerIncomplete(ownerKey, authEpoch, { receiptId, clientMessageId }, classifyOperationErrorState(err), err.message);
    } finally {
      this.inFlightQueueActions.delete(lockKey);
      if (this.deps.receiptStore.getState().owners[ownerKey]?.pending?.receiptId !== receiptId) this.steerMessageIds.delete(receiptId);
      this.deps.receiptStore.getState().setActivity(ownerKey, { busy: false, sending: false }, authEpoch);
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
    messageId = this.steerMessageIds.get(receiptId) ?? messageId;
    try {
      const env = await this.deps.callJson<ReceiptEnvelope<QueueSnapshotLike>>(`/api/receipts/${encodeURIComponent(receiptId)}`, undefined, {
        resourcePriority: "background",
      });
      if (stale()) return { confirmed: false, state: "unknown" };
      const state = normalizeReceiptEnvelopeState(env);
      if (state === "completed") {
        this.confirmSteerDelivery(ownerKey, threadId, { messageId, clientMessageId }, authEpoch, env.result);
        return { confirmed: true, state: "completed" };
      }
      if (state === "failed") {
        this.deps.receiptStore.getState().clearPending(ownerKey, clientMessageId);
        return { confirmed: false, state: "failed" };
      }
      return { confirmed: false, state: "unknown" };
    } catch (rawError) {
      // 回执 404 不凭空假定成功：仅当队列已移除且历史中出现同 clientId 的非 pending 原生 userMessage 时才确认落地
      if (stale() || toApiError(rawError).code !== 404) return { confirmed: false, state: "unknown" };
      const queue = await this.deps.callJson<QueueSnapshotLike>("/api/read/queue", { threadId }).catch(() => null);
      if (stale() || !queue?.queuedMessages || queue.queuedMessages.some(m => m.id === messageId)) return { confirmed: false, state: "unknown" };
      const history = await this.deps
        .callJson<{ readonly threadId?: string; readonly data?: readonly ThreadTurnRecord[] }>("/api/read/history", { threadId })
        .catch(() => null);
      if (stale()) return { confirmed: false, state: "unknown" };
      const hasNative = (item: ThreadTurnItem) => item.type === "userMessage" && item.clientId === clientMessageId && !item.remotePendingInput;
      if (history?.threadId === threadId && Array.isArray(history.data) && history.data.some(turn => turn.items.some(hasNative))) {
        this.confirmSteerDelivery(ownerKey, threadId, { messageId, clientMessageId }, authEpoch, queue);
        return { confirmed: true, state: "completed" };
      }
      return { confirmed: false, state: "unknown" };
    } finally {
      if (this.deps.receiptStore.getState().owners[ownerKey]?.pending?.receiptId !== receiptId) this.steerMessageIds.delete(receiptId);
    }
  };

  dispose = (): void => {
    this.pendingActions.clear();
    this.pendingQueueReads.clear();
    this.steerMessageIds.clear();
    this.inFlightRequests.clear();
    this.inFlightQueueActions.clear();
    this.asyncQuestionReceipts.clear();
  };
}

export type ApprovalController = ApprovalControllerRuntime;

export function createApprovalController(options: ApprovalControllerOptions): ApprovalController {
  return new ApprovalControllerRuntime(options);
}
