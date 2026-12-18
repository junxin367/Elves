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
import { session as protocolSession, setSession as setProtocolSession } from "../protocol/core/state";
import { confirmSendDisplay, sentMessageDisplays, sentMessageIdentities, withSentMessageDisplays } from "../protocol/queue/sent-display";
import { privateInputScope } from "../protocol/session/capabilities";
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
  readonly resetOwnerRequests: (ownerKey: ReceiptOwnerKey) => boolean;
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

function isConfirmedRecordAllowedInTranscript(record: ConfirmedMessageRecord): boolean {
  if (!record || typeof record.clientMessageId !== "string" || !record.clientMessageId.trim()) {
    return false;
  }
  if (record.status !== undefined) {
    return shouldShowOptimisticMessageInTranscript(record.status);
  }
  return record.confirmed !== false;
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

  // 先对 incomingTurns 执行显式删除过滤，并将 Store 别名字段（clientMessageId）映射为 sent-display 识别的 clientId。
  const cleanedTurns: ThreadTurnRecord[] = incomingTurns.map(turn => {
    const rawItems = Array.isArray(turn.items) ? turn.items : [];
    const nextItems: ThreadTurnItem[] = [];
    for (const item of rawItems) {
      if (!item) continue;
      const itemIdentities = collectTurnItemIdentities(item);
      if (itemIdentities.some(id => removalSet.has(id))) {
        if (item.id && !removedIds.includes(item.id)) removedIds.push(item.id);
        continue;
      }
      if (item.type === "userMessage" && !item.clientId && typeof item.clientMessageId === "string" && item.clientMessageId.trim()) {
        nextItems.push({ ...item, clientId: item.clientMessageId.trim() });
      } else {
        nextItems.push(item);
      }
    }
    return { ...turn, items: nextItems };
  });

  const targetThreadId = eligibleConfirmed.find(r => typeof r.threadId === "string" && r.threadId)?.threadId || "__receipt_store_reconcile__";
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
  const trackedEntries: Array<{
    readonly record: ConfirmedMessageRecord;
    readonly entry: any;
    readonly initialNativeMarker: unknown;
  }> = [];

  try {
    const scope = privateInputScope(protocolSession);
    for (let idx = 0; idx < eligibleConfirmed.length; idx += 1) {
      const record = eligibleConfirmed[idx]!;
      const payload = {
        threadId: targetThreadId,
        clientUserMessageId: record.clientMessageId,
        prompt: typeof record.text === "string" ? record.text : "",
      };
      confirmSendDisplay(payload, {
        ok: true,
        deliveryState: "accepted",
        threadId: targetThreadId,
        turnId: record.turnId ?? null,
        messageId: record.messageId ?? record.nativeId ?? null,
      });
      const displayKey = JSON.stringify([targetThreadId, record.clientMessageId]);
      const entry = sentMessageDisplays.get(displayKey);
      if (!entry) continue;
      entry.scope = scope;
      entry.confirmationOrder = typeof record.confirmationOrder === "number" ? record.confirmationOrder : idx + 1;
      if (record.turnId !== undefined) entry.turnId = record.turnId;
      if (record.messageId || record.nativeId) entry.messageId = record.messageId ?? record.nativeId;
      if (record.previousTurnId !== undefined) entry.previousTurnId = record.previousTurnId;
      if (record.nextTurnId !== undefined) entry.nextTurnId = record.nextTurnId;
      if (record.nextItemId !== undefined) entry.nextItemId = record.nextItemId;
      if (typeof record.turnIndex === "number" && record.turnIndex >= 0) entry.index = record.turnIndex;
      if (typeof record.itemIndex === "number" && record.itemIndex >= 0) entry.itemIndex = record.itemIndex;
      if (record.settled === true) entry.settled = true;
      const initialNativeMarker = record.nativeMatched === true ? { id: record.nativeId || record.clientMessageId } : null;
      if (initialNativeMarker) entry.nativeItem = initialNativeMarker;
      if (record.item) {
        entry.item = {
          ...record.item,
          id: record.item.id || `remote-confirmed-input:${record.clientMessageId}`,
          type: record.item.type || "userMessage",
          clientId: record.item.clientId ?? record.clientMessageId,
          clientMessageId: record.clientMessageId,
          remotePendingInput: record.item.remotePendingInput ?? true,
          remoteConfirmedInput: true,
        };
      } else if (Array.isArray(record.content) && record.content.length > 0 && entry.item) {
        entry.item = { ...entry.item, content: record.content };
      }
      trackedEntries.push({ record, entry, initialNativeMarker });
    }

    displayedTurns = withSentMessageDisplays(cleanedTurns, targetThreadId, knownTurnIds ? { knownTurnIds } : {}) as ThreadTurnRecord[];

    const displayedItemSet = new Set<unknown>();
    const displayedItems: ThreadTurnItem[] = [];
    for (const turn of displayedTurns) {
      for (const item of turn.items ?? []) {
        displayedItemSet.add(item);
        displayedItems.push(item);
      }
    }

    for (const { record, entry, initialNativeMarker } of trackedEntries) {
      const matchedByProtocol =
        (entry.nativeItem && entry.nativeItem !== initialNativeMarker) || Boolean(acceptedSendItem(displayedItems, record.clientMessageId));
      if (matchedByProtocol) {
        matchedClientMessageIds.push(record.clientMessageId);
      } else if (entry.item && displayedItemSet.has(entry.item)) {
        preservedClientMessageIds.push(record.clientMessageId);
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

  return {
    turns: displayedTurns,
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
        const versionCheck = advanceBlockingRequestVersion(base, input.requestsEpoch, input.requestsRevision);
        if (!versionCheck.accepted) return false;

        commitOwner(ownerKey, {
          ...base,
          approvals: input.approvals ? [...input.approvals] : base.approvals,
          questions: input.questions ? [...input.questions] : base.questions,
          blockingRequestsVersion: versionCheck.nextVersion,
          retiredRequestEpochs: versionCheck.nextRetired,
        });
        return true;
      },

      ingestProtocolRequests: (rawOwnerKey, rawRequests, ingestOptions = {}) => {
        const ownerKey = normalizeReceiptOwnerKey(rawOwnerKey);
        if (!ownerKey || !Array.isArray(rawRequests) || isStaleAuthEpoch(ingestOptions.authEpoch)) return false;

        const base = getOrCreateOwner(ownerKey);
        const partition = ingestOptions.partition ?? "all";
        let nextVersion = base.blockingRequestsVersion;
        let nextRetired = base.retiredRequestEpochs;

        if (partition !== "async") {
          const versionCheck = advanceBlockingRequestVersion(base, ingestOptions.requestsEpoch, ingestOptions.requestsRevision);
          if (!versionCheck.accepted) return false;
          nextVersion = versionCheck.nextVersion;
          nextRetired = versionCheck.nextRetired;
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

      resetOwnerRequests: rawOwnerKey => {
        const ownerKey = normalizeReceiptOwnerKey(rawOwnerKey);
        if (!ownerKey) return false;
        const existing = get().owners[ownerKey];
        if (
          !existing ||
          (existing.approvals.length === 0 &&
            existing.questions.length === 0 &&
            existing.blockingRequestsVersion === null &&
            existing.retiredRequestEpochs.length === 0)
        ) {
          return false;
        }
        // 主会话面板跨会话/跨后端切换时必须重置请求快照与 epoch 门控，
        // 避免前序后端的实例级 requestsEpoch 被写入 retiredRequestEpochs 后永久丢弃切回原后端的审批/问答请求。
        commitOwner(ownerKey, {
          ...existing,
          approvals: EMPTY_APPROVALS,
          questions: EMPTY_QUESTIONS,
          blockingRequestsVersion: null,
          retiredRequestEpochs: EMPTY_RETIRED_REQUEST_EPOCHS,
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
