// 写操作回执、活动态、审批/提问与已发送消息防消失守卫 Store
// （单向投影桥接 pending.js + pending-state.js + receipt-registry.js + receipt-context.js + approval-state.js + sent-display.js）：
// 1. 按 ownerKey（"main" 或 "side:<threadId>"）完全隔离多面板的 pending、activities、deferredErrors、approvals/questions 与 confirmedMessages；
// 2. 守住 AGENTS.md 远程会话发送铁律：
//    - 普通消息仅明确确认当前会话正在执行（排除自身启动占位与旧队列残留）时允许入队；
//    - 发送中/引导中/仅确认入队/结果未知的消息严禁提前插正文；
//    - 已确认展示的消息绝不因空队列、空快照或迟到快照消失，原生消息到达后按稳定身份接替去重；
// 3. 更换授权或登出时经 resetForAuthChange(authEpoch) 彻底清空全部敏感态并拦截旧授权代次迟到写入。

import { create, type StoreApi, type UseBoundStore } from "zustand";
import { mcpToolApprovalPresentation, replaceApprovalRequests, requestsSnapshotIsVersioned } from "../protocol/approval-state";
import { claudeGiveUpDelayMs, pendingFeedbackReady } from "../protocol/composer/send-state";
import { evaluateSendSubmissionPolicy } from "../protocol/composer/session-send-rules";
import { acceptedSendItem } from "../protocol/conversation/pending-state";
import {
  type MessageSendStatus,
  type SendDisposition,
  type SendDispositionInput,
  shouldShowOptimisticMessageInTranscript,
} from "../workspace/conversation/conversationModel";
import type { ThreadTurnItem, ThreadTurnRecord } from "./threadLiveStore";

export const MAIN_RECEIPT_OWNER_KEY = "main" as const;
/** Claude / AGY 明确送达未知后开放「放弃等待」的默认时长（直接引用 `protocol/composer/send-state.ts::claudeGiveUpDelayMs`） */
export const DEFAULT_ABANDONABLE_AFTER_MS: number = claudeGiveUpDelayMs;

export type ReceiptOwnerKey = typeof MAIN_RECEIPT_OWNER_KEY | `side:${string}` | (string & {});
export type PendingReceiptState = "sending" | "queued" | "unknown";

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
  readonly authEpoch?: number;
}

export interface ReceiptActivityState {
  readonly busy: boolean;
  readonly stopping: boolean;
  readonly sending: boolean;
  readonly activeTurnId: string | null;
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

export type ProtocolApprovalKind = "command" | "file" | "permission" | "mcp" | "native_dialog" | "unknown";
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
  readonly previousTurnId?: string | null;
  readonly nextTurnId?: string | null;
  readonly nextItemId?: string | null;
  readonly turnIndex?: number;
  readonly itemIndex?: number;
  readonly nativeMatched?: boolean;
  readonly settled?: boolean;
}

export interface ReconcileConfirmedMessagesOptions {
  /** 仅编辑回退、会话删除等显式操作允许移除已确认展示消息（匹配 clientMessageId / messageId / nativeId / id） */
  readonly explicitRemovalIds?: ReadonlyArray<string> | ReadonlySet<string>;
  /** 后端权威全量轮次顺序（AGY / Claude）：已被原生接替且滚出窗口的旧轮不再孤立补插提问（对齐 AGY-010） */
  readonly knownTurnIds?: ReadonlyArray<string> | ReadonlySet<string> | null;
}

export interface ReconcileConfirmedMessagesResult {
  readonly turns: readonly ThreadTurnRecord[];
  readonly matchedClientMessageIds: readonly string[];
  readonly preservedClientMessageIds: readonly string[];
  readonly rejectedUnconfirmedIds: readonly string[];
  readonly removedIds: readonly string[];
}

export interface IngestRequestsOptions {
  readonly partition?: "all" | "blocking" | "async";
  readonly threadId?: string | null;
  readonly requestsEpoch?: string | null;
  readonly requestsRevision?: number | null;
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
  readonly pending: PendingReceiptEntry | null;
  readonly activities: ReceiptActivityState;
  readonly deferredErrors: readonly DeferredErrorEntry[];
  readonly approvals: readonly ReceiptApprovalEntry[];
  readonly questions: readonly ReceiptQuestionEntry[];
  readonly confirmedMessages: readonly ConfirmedMessageRecord[];
  readonly blockingRequestsVersion: RequestPartitionVersion | null;
  readonly retiredRequestEpochs: readonly string[];
}

export interface ReceiptStoreOptions {
  readonly now?: () => number;
  readonly initialAuthEpoch?: number;
}

export interface ReceiptStoreState {
  readonly authEpoch: number;
  readonly owners: Readonly<Record<string, ReceiptOwnerSlice>>;
  readonly setPending: (ownerKey: ReceiptOwnerKey, entry: PendingReceiptInput | null) => boolean;
  readonly updatePendingState: (
    ownerKey: ReceiptOwnerKey,
    clientMessageId: string,
    patch: Partial<Omit<PendingReceiptEntry, "clientMessageId">>,
    authEpoch?: number,
  ) => boolean;
  readonly clearPending: (ownerKey: ReceiptOwnerKey, clientMessageId?: string) => boolean;
  readonly setActivity: (ownerKey: ReceiptOwnerKey, patch: Partial<ReceiptActivityState>, authEpoch?: number) => boolean;
  readonly clearActivity: (ownerKey: ReceiptOwnerKey) => boolean;
  readonly pushDeferredError: (ownerKey: ReceiptOwnerKey, entry: DeferredErrorInput) => boolean;
  readonly dismissDeferredError: (ownerKey: ReceiptOwnerKey, turnId: string) => boolean;
  readonly consumeDeferredErrors: (ownerKey: ReceiptOwnerKey) => readonly DeferredErrorEntry[];
  readonly clearDeferredErrors: (ownerKey: ReceiptOwnerKey) => boolean;
  readonly setApprovalsAndQuestions: (ownerKey: ReceiptOwnerKey, input: SetApprovalsAndQuestionsInput) => boolean;
  readonly ingestProtocolRequests: (ownerKey: ReceiptOwnerKey, rawRequests: readonly RawProtocolRequest[], options?: IngestRequestsOptions) => boolean;
  readonly resolveRequest: (ownerKey: ReceiptOwnerKey, requestId: string | number) => boolean;
  readonly recordConfirmedMessage: (ownerKey: ReceiptOwnerKey, record: ConfirmedMessageRecord, authEpoch?: number) => boolean;
  readonly removeConfirmedMessages: (ownerKey: ReceiptOwnerKey, ids: ReadonlyArray<string>) => number;
  readonly reconcileOwnerTurns: (
    ownerKey: ReceiptOwnerKey,
    incomingTurns: readonly ThreadTurnRecord[],
    options?: ReconcileConfirmedMessagesOptions,
  ) => ReconcileConfirmedMessagesResult;
  readonly resolveSendDisposition: (ownerKey: ReceiptOwnerKey, input: SendDispositionInput) => SendDisposition;
  readonly removeOwner: (ownerKey: ReceiptOwnerKey) => boolean;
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
  pending: null,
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

/**
 * 判定待确认回执是否已达到允许人工「放弃等待」的条件：
 * 委托 `protocol/composer/send-state.ts::pendingFeedbackReady`（并兼容单测显式传入 `abandonableAfterMs` / `nowMs`）。
 */
export function isPendingReceiptAbandonable(entry: PendingReceiptEntry | null | undefined, nowMs: number = Date.now()): boolean {
  if (!entry) return false;
  const isUnknownOrBroken = entry.state === "unknown" || entry.invalid === true || entry.receiptMissing === true || entry.recoveryUnavailable === true;
  if (!isUnknownOrBroken) return false;
  if (entry.abandonableAfterMs === null) return false;
  if (!Number.isFinite(entry.abandonableAfterMs) || entry.abandonableAfterMs < 0) return false;
  if (entry.abandonableAfterMs === claudeGiveUpDelayMs && entry.createdAt && nowMs === Date.now()) {
    return Boolean(
      pendingFeedbackReady({
        id: entry.receiptId ?? entry.clientMessageId,
        action: entry.action ?? "send",
        feedbackState: entry.state === "unknown" ? "unknown" : "",
        feedbackSince: entry.createdAt,
        invalid: entry.invalid,
        receiptMissing: entry.receiptMissing,
        recoveryUnavailable: entry.recoveryUnavailable,
      }),
    );
  }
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

  for (const request of rawRequests) {
    if (!request || typeof request.method !== "string" || !request.method) continue;
    const id = String(request.id ?? "").trim();
    if (!id || seenIds.has(id)) continue;
    seenIds.add(id);

    const params = isPlainRecord(request.params) ? request.params : null;
    const threadId = typeof request.threadId === "string" && request.threadId ? request.threadId : defaultThreadId;
    const status = request.status ?? "pending";
    const serverName = typeof params?.serverName === "string" ? params.serverName : null;

    if (request.method === "item/tool/requestUserInput" || request.method === "remote/requestUserInputAsync") {
      const isAsync = request.method === "remote/requestUserInputAsync";
      questions.push({
        id,
        method: request.method,
        kind: isAsync ? "async_question" : "question",
        threadId,
        isAsync,
        isElicitation: false,
        mode: null,
        serverName,
        status,
        params,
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
        });
      }
      continue;
    }

    let kind: ProtocolApprovalKind = "unknown";
    if (request.method === "item/commandExecution/requestApproval") kind = "command";
    else if (request.method === "item/fileChange/requestApproval") kind = "file";
    else if (request.method === "item/permissions/requestApproval") kind = "permission";
    else if (params && isPlainRecord(params.nativeDialog)) kind = "native_dialog";

    approvals.push({
      id,
      method: request.method,
      kind,
      threadId,
      isElicitation: false,
      status,
      serverName,
      params,
    });
  }

  return { approvals, questions };
}

/* ---------- 已发送消息防消失守卫（AGENTS.md 远程会话发送与显示铁律） ---------- */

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
  const candidates = [
    item.clientId,
    item.clientUserMessageId,
    item.serverClientUserMessageId,
    item.clientMessageId,
    item.serverUserMessageId,
    item.nativeId,
    item.id,
  ];
  const identities: string[] = [];
  for (const value of candidates) {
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

function isConfirmedRecordAllowedInTranscript(record: ConfirmedMessageRecord): boolean {
  if (!record || typeof record.clientMessageId !== "string" || !record.clientMessageId.trim()) {
    return false;
  }
  if (record.status !== undefined) {
    return shouldShowOptimisticMessageInTranscript(record.status);
  }
  return record.confirmed !== false;
}

function buildConfirmedDisplayItem(record: ConfirmedMessageRecord): ThreadTurnItem {
  if (record.item) {
    return {
      ...record.item,
      id: record.item.id || `remote-confirmed-input:${record.clientMessageId}`,
      type: record.item.type || "userMessage",
      clientId: record.item.clientId ?? record.clientMessageId,
      clientMessageId: record.clientMessageId,
      remotePendingInput: record.item.remotePendingInput ?? true,
      remoteConfirmedInput: true,
    };
  }
  const content =
    Array.isArray(record.content) && record.content.length > 0
      ? record.content
      : typeof record.text === "string" && record.text.length > 0
        ? [{ type: "text", text: record.text }]
        : [];
  return {
    id: `remote-confirmed-input:${record.clientMessageId}`,
    type: "userMessage",
    clientId: record.clientMessageId,
    clientMessageId: record.clientMessageId,
    remotePendingInput: true,
    remoteConfirmedInput: true,
    remoteDirectSend: true,
    ...(typeof record.text === "string" ? { text: record.text } : {}),
    content,
  };
}

function mergeNativeWithConfirmedFallback(nativeItem: ThreadTurnItem, fallbackItem: ThreadTurnItem | null): ThreadTurnItem {
  if (!fallbackItem) {
    return nativeItem.remoteConfirmedInput === true ? nativeItem : { ...nativeItem, remoteConfirmedInput: true };
  }
  const hasNativeContent = Array.isArray(nativeItem.content) && nativeItem.content.length > 0;
  const hasFallbackContent = Array.isArray(fallbackItem.content) && fallbackItem.content.length > 0;
  const hasNativeImages = Array.isArray(nativeItem.remoteImages) && nativeItem.remoteImages.length > 0;
  const hasNativeVideos = Array.isArray(nativeItem.remoteVideos) && nativeItem.remoteVideos.length > 0;
  const hasNativeFiles = Array.isArray(nativeItem.fileAttachments) && nativeItem.fileAttachments.length > 0;
  const hasNativeQuotes = Array.isArray(nativeItem.quotedReferences) && nativeItem.quotedReferences.length > 0;

  return {
    ...nativeItem,
    clientId: nativeItem.clientId ?? fallbackItem.clientId ?? fallbackItem.clientMessageId ?? null,
    remotePendingInput: false,
    remoteConfirmedInput: true,
    ...(!hasNativeContent && hasFallbackContent ? { content: fallbackItem.content } : {}),
    ...(!hasNativeImages && Array.isArray(fallbackItem.remoteImages) && fallbackItem.remoteImages.length > 0
      ? { remoteImages: fallbackItem.remoteImages }
      : {}),
    ...(!hasNativeVideos && Array.isArray(fallbackItem.remoteVideos) && fallbackItem.remoteVideos.length > 0
      ? { remoteVideos: fallbackItem.remoteVideos }
      : {}),
    ...(!hasNativeFiles && Array.isArray(fallbackItem.fileAttachments) && fallbackItem.fileAttachments.length > 0
      ? { fileAttachments: fallbackItem.fileAttachments }
      : {}),
    ...(!hasNativeQuotes && Array.isArray(fallbackItem.quotedReferences) && fallbackItem.quotedReferences.length > 0
      ? { quotedReferences: fallbackItem.quotedReferences, quotePromptText: fallbackItem.quotePromptText ?? "" }
      : {}),
  };
}

/**
 * 已发送消息防消失守卫（对齐 AGENTS.md 远程会话发送与显示约束及 sent-display.js::withSentMessageDisplays）：
 * 1. 发送中 / 引导中 / 仅确认入队 / 结果未知 / 失败的消息严禁提前插入正文（记入 rejectedUnconfirmedIds）；
 * 2. 已确认展示的消息绝不因空快照（incomingTurns = []）、空队列或迟到快照而消失；
 * 3. 原生 userMessage 到达后按稳定身份（clientMessageId / clientId / messageId / nativeId / id）接替已确认投影并去重；
 * 4. 仅 explicitRemovalIds（编辑回退、会话删除）或权威轮次顺序下自然滚出窗口且已被原生接替的旧轮允许移除。
 */
export function reconcileConfirmedMessages(
  confirmed: readonly ConfirmedMessageRecord[],
  incomingTurns: readonly ThreadTurnRecord[],
  options: ReconcileConfirmedMessagesOptions = {},
): ReconcileConfirmedMessagesResult {
  const removalSet = toNormalizedIdSet(options.explicitRemovalIds);
  const knownTurnIdSet = options.knownTurnIds ? toNormalizedIdSet(options.knownTurnIds) : null;
  const removedIds: string[] = [];
  const rejectedUnconfirmedIds: string[] = [];
  const matchedClientMessageIds: string[] = [];
  const preservedClientMessageIds: string[] = [];

  const eligibleConfirmed: ConfirmedMessageRecord[] = [];
  for (const record of confirmed) {
    if (!record || typeof record.clientMessageId !== "string" || !record.clientMessageId.trim()) continue;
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

  const byIdentity = new Map<string, ConfirmedMessageRecord>();
  for (const record of eligibleConfirmed) {
    for (const id of collectConfirmedRecordIdentities(record)) {
      byIdentity.set(id, record);
    }
  }

  const windowIsKnown = Boolean(knownTurnIdSet && knownTurnIdSet.size > 0) && incomingTurns.some(turn => knownTurnIdSet?.has(turn.id));

  // 先收集快照中全部真实原生 userMessage 的身份，用于消除同时存在的临时投影副本
  const nativeIdentities = new Set<string>();
  for (const turn of incomingTurns) {
    for (const item of turn.items ?? []) {
      if (item?.type === "userMessage" && !item.remotePendingInput && !item.remoteCompactionInput) {
        for (const id of collectTurnItemIdentities(item)) nativeIdentities.add(id);
      }
    }
  }

  const sourceTurnIds = new Set<string>(incomingTurns.map(turn => turn.id));
  const matchedRecords = new Set<ConfirmedMessageRecord>();

  const displayedTurns: Array<{
    readonly base: ThreadTurnRecord;
    id: string;
    status?: ThreadTurnRecord["status"];
    items: ThreadTurnItem[];
    mutated: boolean;
  }> = [];

  for (const turn of incomingTurns) {
    const rawItems = Array.isArray(turn.items) ? turn.items : [];
    const nextItems: ThreadTurnItem[] = [];
    let turnMutated = false;

    for (const item of rawItems) {
      if (!item) continue;
      const itemIdentities = collectTurnItemIdentities(item);
      if (itemIdentities.some(id => removalSet.has(id))) {
        turnMutated = true;
        if (item.id && !removedIds.includes(item.id)) removedIds.push(item.id);
        continue;
      }

      // 拦截快照中残留的未确认发送占位（非压缩、非已确认）
      if (item.remotePendingInput === true && !item.remoteConfirmedInput && !item.remoteCompactionInput) {
        turnMutated = true;
        continue;
      }

      // 若同一消息的真实原生正文已存在，丢弃快照中重复的临时投影副本
      if (item.remotePendingInput === true && item.remoteConfirmedInput === true && itemIdentities.some(id => nativeIdentities.has(id))) {
        turnMutated = true;
        continue;
      }

      if (item.type === "userMessage" && !item.remoteCompactionInput) {
        let matched: ConfirmedMessageRecord | undefined;
        for (const id of itemIdentities) {
          const hit = byIdentity.get(id);
          if (hit) {
            matched = hit;
            break;
          }
        }
        if (!matched) {
          // 兜底委托 `protocol/conversation/pending-state.ts::acceptedSendItem` 做原生发送身份匹配。
          for (const candidate of eligibleConfirmed) {
            if (acceptedSendItem([item], candidate.clientMessageId)) {
              matched = candidate;
              break;
            }
          }
        }
        if (matched) {
          // 同一已确认记录只能展示一次，防止重复副本
          if (matchedRecords.has(matched)) {
            turnMutated = true;
            continue;
          }
          matchedRecords.add(matched);
          matchedClientMessageIds.push(matched.clientMessageId);
          if (!item.remotePendingInput) {
            const fallbackItem = matched.item ?? null;
            const merged = mergeNativeWithConfirmedFallback(item, fallbackItem);
            if (!Object.is(merged, item)) turnMutated = true;
            nextItems.push(merged);
            continue;
          }
        }
      }

      nextItems.push(item);
    }

    displayedTurns.push({
      base: turn,
      id: turn.id,
      status: turn.status,
      items: nextItems,
      mutated: turnMutated,
    });
  }

  // 对尚未被原生正文接替（或因空快照/迟到快照缺席）的已确认记录执行防消失补回
  const sortedConfirmed = [...eligibleConfirmed].sort(
    (left, right) => (left.confirmationOrder ?? Number.MAX_SAFE_INTEGER) - (right.confirmationOrder ?? Number.MAX_SAFE_INTEGER),
  );

  for (const record of sortedConfirmed) {
    if (matchedRecords.has(record)) continue;

    let targetTurn = record.turnId ? displayedTurns.find(turn => turn.id === record.turnId) : undefined;
    // 对齐 sent-display.js:341 & 343：已结算旧视图记录或权威顺序下自然滚出窗口的旧轮不补插孤立提问
    if (!targetTurn && record.settled === true) continue;
    if (!targetTurn && record.nativeMatched === true && windowIsKnown && record.turnId && knownTurnIdSet?.has(record.turnId)) {
      continue;
    }

    const displayItem = buildConfirmedDisplayItem(record);
    if (!targetTurn) {
      const syntheticTurnId = record.turnId || `remote-confirmed-turn:${record.clientMessageId}`;
      const syntheticTurn: ThreadTurnRecord = {
        id: syntheticTurnId,
        status: "completed",
        items: [displayItem],
      };
      const entry = {
        base: syntheticTurn,
        id: syntheticTurnId,
        status: syntheticTurn.status,
        items: [displayItem],
        mutated: true,
      };
      const nextIdx = record.nextTurnId ? displayedTurns.findIndex(turn => turn.id === record.nextTurnId) : -1;
      const prevIdx = record.previousTurnId ? displayedTurns.findIndex(turn => turn.id === record.previousTurnId) : -1;
      let insertAt =
        nextIdx >= 0
          ? nextIdx
          : prevIdx >= 0
            ? prevIdx + 1
            : Math.min(typeof record.turnIndex === "number" && record.turnIndex >= 0 ? record.turnIndex : displayedTurns.length, displayedTurns.length);
      if (nextIdx < 0) {
        while (insertAt < displayedTurns.length && !sourceTurnIds.has(displayedTurns[insertAt]!.id)) {
          insertAt += 1;
        }
      }
      displayedTurns.splice(insertAt, 0, entry);
      preservedClientMessageIds.push(record.clientMessageId);
      continue;
    }

    const nextItemIdx = record.nextItemId ? targetTurn.items.findIndex(item => item.id === record.nextItemId) : -1;
    const insertItemAt =
      nextItemIdx >= 0
        ? nextItemIdx
        : Math.min(typeof record.itemIndex === "number" && record.itemIndex >= 0 ? record.itemIndex : targetTurn.items.length, targetTurn.items.length);
    targetTurn.items.splice(insertItemAt, 0, displayItem);
    targetTurn.mutated = true;
    preservedClientMessageIds.push(record.clientMessageId);
  }

  const finalTurns: ThreadTurnRecord[] = displayedTurns.map(entry => (entry.mutated ? { ...entry.base, items: entry.items } : entry.base));

  return {
    turns: finalTurns,
    matchedClientMessageIds,
    preservedClientMessageIds,
    rejectedUnconfirmedIds,
    removedIds,
  };
}

/* ---------- Store 实现 ---------- */

function createInitialOwnerSlice(ownerKey: string): ReceiptOwnerSlice {
  return {
    ownerKey,
    pending: null,
    activities: IDLE_RECEIPT_ACTIVITY,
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
    left.agySending === right.agySending
  );
}

function normalizeRequestVersion(epoch: unknown, revision: unknown): RequestPartitionVersion | null {
  if (requestsSnapshotIsVersioned({ requestsEpoch: epoch, requestsRevision: revision })) {
    return Object.freeze({ epoch: epoch as string, revision: revision as number });
  }
  return null;
}

/**
 * 创建多面板隔离的写操作回执、活动态、审批/提问与已发送消息守卫 Store。
 */
export function createReceiptStore(options: ReceiptStoreOptions = {}): ReceiptStoreHook {
  const now = options.now ?? (() => Date.now());
  const initialEpoch = typeof options.initialAuthEpoch === "number" && Number.isSafeInteger(options.initialAuthEpoch) ? options.initialAuthEpoch : 1;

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

    return {
      authEpoch: initialEpoch,
      owners: {},

      setPending: (rawOwnerKey, input) => {
        const ownerKey = normalizeReceiptOwnerKey(rawOwnerKey);
        if (!ownerKey) return false;
        if (input && isStaleAuthEpoch(input.authEpoch)) return false;

        const existing = get().owners[ownerKey];
        if (!input) {
          if (!existing || existing.pending === null) return false;
          commitOwner(ownerKey, { ...existing, pending: null });
          return true;
        }

        const clientMessageId = typeof input.clientMessageId === "string" ? input.clientMessageId.trim() : "";
        if (!clientMessageId) return false;

        const base = existing ?? createInitialOwnerSlice(ownerKey);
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
        });

        if (existing && pendingEntriesEqual(existing.pending, nextEntry)) {
          return false;
        }
        commitOwner(ownerKey, { ...base, pending: nextEntry });
        return true;
      },

      updatePendingState: (rawOwnerKey, clientMessageId, patch, authEpoch) => {
        const ownerKey = normalizeReceiptOwnerKey(rawOwnerKey);
        if (!ownerKey || !clientMessageId || isStaleAuthEpoch(authEpoch)) return false;
        const existing = get().owners[ownerKey];
        if (!existing?.pending || existing.pending.clientMessageId !== clientMessageId) return false;

        const nextEntry: PendingReceiptEntry = Object.freeze({
          ...existing.pending,
          ...patch,
          clientMessageId: existing.pending.clientMessageId,
        });
        if (pendingEntriesEqual(existing.pending, nextEntry)) return false;
        commitOwner(ownerKey, { ...existing, pending: nextEntry });
        return true;
      },

      clearPending: (rawOwnerKey, clientMessageId) => {
        const ownerKey = normalizeReceiptOwnerKey(rawOwnerKey);
        if (!ownerKey) return false;
        const existing = get().owners[ownerKey];
        if (!existing?.pending) return false;
        // 传入 clientMessageId 时执行严格身份核对，防止慢回执清理误杀新发起的发送请求
        if (clientMessageId !== undefined && existing.pending.clientMessageId !== clientMessageId) {
          return false;
        }
        commitOwner(ownerKey, { ...existing, pending: null });
        return true;
      },

      setActivity: (rawOwnerKey, patch, authEpoch) => {
        const ownerKey = normalizeReceiptOwnerKey(rawOwnerKey);
        if (!ownerKey || !patch || isStaleAuthEpoch(authEpoch)) return false;

        const existing = get().owners[ownerKey];
        const base = existing ?? createInitialOwnerSlice(ownerKey);
        const cur = base.activities;
        const nextActivity: ReceiptActivityState = Object.freeze({
          busy: typeof patch.busy === "boolean" ? patch.busy : cur.busy,
          stopping: typeof patch.stopping === "boolean" ? patch.stopping : cur.stopping,
          sending: typeof patch.sending === "boolean" ? patch.sending : cur.sending,
          activeTurnId: patch.activeTurnId !== undefined ? (patch.activeTurnId ? patch.activeTurnId.trim() || null : null) : cur.activeTurnId,
        });

        if (
          existing &&
          cur.busy === nextActivity.busy &&
          cur.stopping === nextActivity.stopping &&
          cur.sending === nextActivity.sending &&
          cur.activeTurnId === nextActivity.activeTurnId
        ) {
          return false;
        }
        commitOwner(ownerKey, { ...base, activities: nextActivity });
        return true;
      },

      clearActivity: rawOwnerKey => {
        const ownerKey = normalizeReceiptOwnerKey(rawOwnerKey);
        if (!ownerKey) return false;
        const existing = get().owners[ownerKey];
        if (!existing || existing.activities === IDLE_RECEIPT_ACTIVITY) return false;
        commitOwner(ownerKey, { ...existing, activities: IDLE_RECEIPT_ACTIVITY });
        return true;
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
        const incomingVersion = normalizeRequestVersion(input.requestsEpoch, input.requestsRevision);
        let nextVersion = base.blockingRequestsVersion;
        let nextRetired = base.retiredRequestEpochs;

        if (incomingVersion) {
          if (base.retiredRequestEpochs.includes(incomingVersion.epoch)) {
            return false;
          }
          if (
            base.blockingRequestsVersion &&
            base.blockingRequestsVersion.epoch === incomingVersion.epoch &&
            incomingVersion.revision < base.blockingRequestsVersion.revision
          ) {
            return false;
          }
          if (base.blockingRequestsVersion && base.blockingRequestsVersion.epoch !== incomingVersion.epoch) {
            nextRetired = [...base.retiredRequestEpochs, base.blockingRequestsVersion.epoch];
          }
          nextVersion = incomingVersion;
        }

        commitOwner(ownerKey, {
          ...base,
          approvals: input.approvals ? [...input.approvals] : base.approvals,
          questions: input.questions ? [...input.questions] : base.questions,
          blockingRequestsVersion: nextVersion,
          retiredRequestEpochs: nextRetired,
        });
        return true;
      },

      ingestProtocolRequests: (rawOwnerKey, rawRequests, ingestOptions = {}) => {
        const ownerKey = normalizeReceiptOwnerKey(rawOwnerKey);
        if (!ownerKey || !Array.isArray(rawRequests) || isStaleAuthEpoch(ingestOptions.authEpoch)) return false;

        const base = getOrCreateOwner(ownerKey);
        const partition = ingestOptions.partition ?? "all";
        const incomingVersion = normalizeRequestVersion(ingestOptions.requestsEpoch, ingestOptions.requestsRevision);
        let nextVersion = base.blockingRequestsVersion;
        let nextRetired = base.retiredRequestEpochs;

        if (partition !== "async" && incomingVersion) {
          if (base.retiredRequestEpochs.includes(incomingVersion.epoch)) {
            return false;
          }
          if (
            base.blockingRequestsVersion &&
            base.blockingRequestsVersion.epoch === incomingVersion.epoch &&
            incomingVersion.revision < base.blockingRequestsVersion.revision
          ) {
            return false;
          }
          if (base.blockingRequestsVersion && base.blockingRequestsVersion.epoch !== incomingVersion.epoch) {
            nextRetired = [...base.retiredRequestEpochs, base.blockingRequestsVersion.epoch];
          }
          nextVersion = incomingVersion;
        }

        // 直接委托原样迁移真源 `protocol/approval-state.ts::replaceApprovalRequests` 按 blocking / async / all 分区替换，互不抹除另一分区请求。
        const target = {
          requests: [
            ...base.approvals.map(a => ({ id: a.id, method: a.method, threadId: a.threadId, status: a.status, params: a.params })),
            ...base.questions.map(q => ({ id: q.id, method: q.method, threadId: q.threadId, status: q.status, params: q.params })),
          ],
        };
        if (partition === "all") {
          replaceApprovalRequests(target, rawRequests, "blocking");
          replaceApprovalRequests(target, rawRequests, "async");
        } else {
          replaceApprovalRequests(target, rawRequests, partition);
        }
        const mergedClassified = classifyProtocolRequests(target.requests, ingestOptions.threadId ?? null);
        const nextApprovals = mergedClassified.approvals;
        const nextQuestions = mergedClassified.questions;

        commitOwner(ownerKey, {
          ...base,
          approvals: nextApprovals.length > 0 ? nextApprovals : EMPTY_APPROVALS,
          questions: nextQuestions.length > 0 ? nextQuestions : EMPTY_QUESTIONS,
          blockingRequestsVersion: nextVersion,
          retiredRequestEpochs: nextRetired,
        });
        return true;
      },

      resolveRequest: (rawOwnerKey, requestId) => {
        const ownerKey = normalizeReceiptOwnerKey(rawOwnerKey);
        const targetId = String(requestId ?? "").trim();
        if (!ownerKey || !targetId) return false;
        const existing = get().owners[ownerKey];
        if (!existing) return false;

        const hasApproval = existing.approvals.some(item => item.id === targetId);
        const hasQuestion = existing.questions.some(item => item.id === targetId);
        if (!hasApproval && !hasQuestion) return false;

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
        const index = base.confirmedMessages.findIndex(item => item.clientMessageId === record.clientMessageId);
        const nextOrder =
          typeof record.confirmationOrder === "number"
            ? record.confirmationOrder
            : base.confirmedMessages.reduce((max, item) => Math.max(max, item.confirmationOrder ?? 0), 0) + 1;
        const normalized: ConfirmedMessageRecord = {
          ...record,
          confirmationOrder: nextOrder,
          confirmed: true,
        };

        if (index >= 0) {
          const updated = [...base.confirmedMessages];
          updated[index] = normalized;
          commitOwner(ownerKey, { ...base, confirmedMessages: updated });
        } else {
          commitOwner(ownerKey, { ...base, confirmedMessages: [...base.confirmedMessages, normalized] });
        }
        return true;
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

      reconcileOwnerTurns: (rawOwnerKey, incomingTurns, reconcileOptions = {}) => {
        const ownerKey = normalizeReceiptOwnerKey(rawOwnerKey);
        const confirmed = ownerKey ? (get().owners[ownerKey]?.confirmedMessages ?? EMPTY_CONFIRMED_MESSAGES) : EMPTY_CONFIRMED_MESSAGES;
        return reconcileConfirmedMessages(confirmed, incomingTurns, reconcileOptions);
      },

      resolveSendDisposition: (rawOwnerKey, input) => {
        const ownerKey = normalizeReceiptOwnerKey(rawOwnerKey);
        const owner = ownerKey ? get().owners[ownerKey] : undefined;
        // 若调用方未显式传 activeLaunchToken 且当前 owner 持有 activeTurnId，则透传核对，防止误把自身启动占位当成另一条任务
        const enrichedInput: SendDispositionInput = {
          ...input,
          ...(input.activeLaunchToken === undefined && owner?.activities.activeTurnId ? { activeLaunchToken: owner.activities.activeTurnId } : {}),
        };
        return decideReceiptSendDisposition(enrichedInput);
      },

      removeOwner: rawOwnerKey => {
        const ownerKey = normalizeReceiptOwnerKey(rawOwnerKey);
        if (!ownerKey) return false;
        const currentOwners = get().owners;
        if (!Object.hasOwn(currentOwners, ownerKey)) return false;
        const nextOwners = { ...currentOwners };
        delete nextOwners[ownerKey];
        set({ owners: nextOwners });
        return true;
      },

      resetForAuthChange: nextAuthEpoch => {
        // 更换授权/登出时彻底清空所有面板的 pending、activities、deferredErrors、approvals、questions 与 confirmedMessages，
        // 同时推进单调 authEpoch 阻断旧授权下仍在途的异步响应回灌。
        const currentEpoch = get().authEpoch;
        const resolvedEpoch =
          typeof nextAuthEpoch === "number" && Number.isSafeInteger(nextAuthEpoch) && nextAuthEpoch > currentEpoch ? nextAuthEpoch : currentEpoch + 1;
        set({
          authEpoch: resolvedEpoch,
          owners: {},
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

export function selectOwnerPending(ownerKey: ReceiptOwnerKey) {
  const normalized = normalizeReceiptOwnerKey(ownerKey);
  return (state: ReceiptStoreState): PendingReceiptEntry | null => (normalized ? (state.owners[normalized]?.pending ?? null) : null);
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
