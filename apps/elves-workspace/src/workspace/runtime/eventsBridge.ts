// 实时事件单向投影桥（eventsBridge.ts）：
// - 严禁重写底层 WebSocket / SharedWorker 传输：仅通过 RuntimeTransport.subscribeEvents 消费宿主 events-client.js 事件流；
// - 将服务端事件单向投影至 useSessionStore、useThreadLiveStore、useReceiptStore、useSidebarStore 与 streamPacerExternalStore；
// - 完整守住 5s 已读抑制、优先事项回声抑制、OPT-017 手动未读保护、队列单调版本门控与原生证据解锁 pending 回执语义。

import { replaceApprovalRequests } from "../../protocol/approval-state";
import { setPendingPassiveReadThreadId } from "../../protocol/conversation/event-sync";
import { applyOffsetTextDelta, completedItem, normalizeDisplayedTurnItems, normalizeDisplayedUserMessage } from "../../protocol/conversation/history-state";
import { applyAgyAskQuestionDedupe, mergeClaudeIncomingTurnWithExisting, shouldIgnoreStaleAgentMessageUpdate } from "../../protocol/conversation/live-ingest";
import { acceptedSendItem } from "../../protocol/conversation/pending-state";
import { applySideIdleReleasedToThread, applyThreadSettingsUpdate, visibleQueueMessageKey } from "../../protocol/conversation/session-model";
import { mergeItemProjection } from "../../protocol/conversation/transcript-events";
import { isVirtualSentTurn } from "../../protocol/conversation/live-store";
import {
  clearCompletedLocalEditReverts,
  clearEvictedEditTurns,
  collectEvictedBranchIdentities,
  consumeLocalEditRevertEcho,
  isMessageEditApplied,
  isTurnEvictedByEdit,
  isTurnIdEvictedByEdit,
  markMessageEditApplied,
  noteLocalEditReverted,
  recordEvictedEditTurns,
  settleLocalEditRevertAfterApply,
} from "../../protocol/messages/message-edit";
import { reconcileConfirmedInputOrder, sentMessageIdentities } from "../../protocol/queue/sent-display";
import { antigravityThreadId, claudeThreadId } from "../../protocol/session/capabilities";
import { stream as protocolStream } from "../../protocol/session/connection-state";
import { subscribePageLifecycleResume } from "../../protocol/session/page-lifecycle";
import { currentThreadDisplay, threadDisplayKey, threadDisplays } from "../../protocol/session/thread-cache";
import { rememberBackgroundThreadDisplay, rememberThreadDisplay, syncThreadSettingsDisplayCache } from "../../protocol/session/thread-display";
import { notifyThreadDisplayCacheRevision, registerBeforeHistoryCommitFlusher } from "./conversationController";
import { clearAllWaveWatermarks, clearWaveWatermarksForThread } from "../waveLifecycleModel";
import { normalizeTurnOutcome } from "../../protocol/sidebar/list-state";
import {
  MAIN_RECEIPT_OWNER_KEY,
  type PendingReceiptEntry,
  type RawProtocolRequest,
  type ReceiptOwnerKey,
  type ReceiptStoreHook,
  buildReceiptTargetKey,
  isReturnedPausedQueueMessage,
  sideReceiptOwnerKey,
  useReceiptStore,
} from "../../stores/receiptStore";
import { type SidebarProjectGroup, type SidebarState, type SidebarThreadSummary, useSessionStore } from "../../stores/sessionStore";
import { type SidebarStoreHook, type UnreadBadgeSnapshotInput, useSidebarStore } from "../../stores/sidebarStore";
import {
  type StreamPacerExternalStore,
  armStreamPacerReconnectCatchup,
  bindHostStreamPacer,
  clearProtocolStreamPacerForThread,
  disarmStreamPacerReconnectCatchup,
  streamPacerExternalStore,
} from "../../stores/streamPacerStore";
import {
  type AnchoredCompactionEntry,
  type IngestThreadMetaInput,
  type ThreadLiveStoreHook,
  type ThreadQueueEdit,
  type ThreadQueueMessage,
  type ThreadRecordLike,
  type ThreadStatusValue,
  type ThreadTurnItem,
  type ThreadTurnRecord,
  isThreadSliceActive,
  normalizeThreadStatusType,
  useThreadLiveStore,
} from "../../stores/threadLiveStore";
import type { SidebarProjectEntry, SidebarThreadEntry } from "../shell/shellModel";
import {
  type HostStreamPacerAdapter,
  type RuntimeServerEvent,
  type RuntimeTransport,
  asArray,
  asBoolean,
  asOptionalNumber,
  asOptionalString,
  asRecord,
  asString,
  compactRecord,
} from "./runtimeTransport";

type TouchedStoreName = "session" | "threadLive" | "receipt" | "sidebar" | "streamPacer";
type TurnUpsertFn = (
  turn: ThreadTurnRecord,
  compaction?: { readonly active: boolean; readonly completed: boolean; readonly turnId: string; readonly itemId: string; readonly updatedAt: number },
  extra?: {
    readonly sessionPlan?: readonly unknown[] | null;
    readonly touchTurns?: readonly string[];
    readonly touchFields?: readonly string[];
    readonly touchItems?: readonly string[];
    readonly syncState?: "live" | "stale";
    readonly removeTurnIds?: readonly string[];
  },
) => void;

const RECONNECT_MESSAGE_RE = /^Reconnecting(?:\.{3}|…)?\s+\d+\s*\/\s*\d+$/iu;
const ACTIVE_STATUS_SET = new Set<string>(["active", "inProgress", "running"]);
const IDLE_SETTLED_STATUS_SET = new Set<string>(["idle", "completed", "failed", "interrupted"]);
const VALID_SIDEBAR_STATUS_TYPES = new Set<string>(["active", "inProgress", "running", "idle", "completed", "failed", "interrupted", "waiting", "pending"]);
const SIDEBAR_REFRESH_METHODS = new Set<string>([
  "thread/started",
  "turn/started",
  "turn/completed",
  "remote/sidebarChanged",
  "thread/name/updated",
  "thread/status/changed",
  "project/changed",
  "thread/project/updated",
  "thread/readState/updated",
  "thread/readState/changed",
  "remote/requestsChanged",
  "serverRequest/resolved",
]);
const DELTA_ITEM_TYPES: ReadonlyArray<readonly [string, string]> = [
  ["commandExecution", "commandExecution"],
  ["reasoning", "reasoning"],
  ["fileChange", "fileChange"],
  ["/plan/", "plan"],
];

export interface EventsBridgeDispatchResult {
  readonly method: string;
  readonly threadId: string | null;
  readonly ignored: boolean;
  readonly sidebarRefreshScheduled: boolean;
  readonly storesTouched: readonly TouchedStoreName[];
}

// 按 6072e9be6 恢复（LP-0811）：旧位置 assets/harness/ui/icons.js:255-262；
// 统一判定页面隐藏态（同时检查 document.hidden 与 documentElement[data-page-hidden="true"]），覆盖桌面托盘隐藏与自定义 pageHidden 标记。
export function isWorkspaceDocumentHidden(doc: Document | null | undefined = typeof document === "undefined" ? null : document): boolean {
  if (!doc) return false;
  if (doc.hidden === true) return true;
  const root = doc.documentElement as (HTMLElement & { readonly dataset?: DOMStringMap }) | null | undefined;
  if (!root) return false;
  if (typeof root.getAttribute === "function") return root.getAttribute("data-page-hidden") === "true";
  return root.dataset?.pageHidden === "true";
}

export interface WorkspaceEventsBridgeOptions {
  readonly transport?: Pick<RuntimeTransport, "subscribeEvents" | "bindStreamPacer" | "getDeviceId" | "getScope" | "getAuthEpoch"> | null;
  readonly hostStreamPacer?: HostStreamPacerAdapter | null;
  readonly sessionStore?: typeof useSessionStore;
  readonly threadLiveStore?: ThreadLiveStoreHook;
  readonly receiptStore?: ReceiptStoreHook;
  readonly sidebarStore?: SidebarStoreHook;
  readonly streamPacerStore?: StreamPacerExternalStore;
  readonly now?: () => number;
  readonly getSelectedThreadId?: () => string | null;
  // 按 6072e9be6 恢复（LP-0024）：旧位置 assets/harness/features/conversation/events.js & 09-claude-codex-history-models.case.mjs:3470
  readonly isThreadVisible?: (threadId: string) => boolean;
  readonly isFollowingMessages?: (threadId: string) => boolean;
  readonly isDocumentHidden?: () => boolean;
  readonly onMarkVisibleThreadRead?: (threadId: string) => void;
  readonly onSideThreadUnreadChanged?: (
    threadId: string,
    unread: boolean,
    reason: "turn-completed" | "read-state" | "status",
    extra?: { readonly running?: boolean },
  ) => void;
  // 按 6072e9be6 恢复（LP-0315）：旧位置 assets/harness/features/conversation/history.js:1047-1050 & session-reader.js:2366；
  // 收到 thread/tokenUsage/updated 后先即时刷新上下文环再执行后续 composer 更新，确保下游异常不阻断用量环刷新。
  readonly onContextUsageUpdated?: (threadId: string, tokenUsage: unknown) => void;
  readonly onTokenUsageComposerUpdated?: (threadId: string) => void;
  // 按 6072e9be6 恢复（LP-0091 / AGY-003）：事件投影完成后派发给主会话面板与右侧非主会话面板，按终态与指纹执行轻量重读
  readonly onMainPaneEvent?: (threadId: string, event: RuntimeServerEvent) => void;
  readonly onSidePaneEvent?: (threadId: string, event: RuntimeServerEvent) => void;
  readonly onThreadNameUpdated?: (threadId: string, title: string) => void;
  readonly onSideIdleReleased?: (threadId: string, detail?: { readonly ephemeral: boolean; readonly expired: boolean }) => void;
  readonly resolveOwnerKeysForThread?: (threadId: string) => readonly ReceiptOwnerKey[];
  readonly onUnauthorized?: () => void;
  readonly onScheduleSidebarRefresh?: (reason: string) => void;
  readonly onReaderEvent?: (event: RuntimeServerEvent) => void;
  readonly onWorkspaceChanged?: (watchId?: string) => void;
  // 按 6072e9be6 恢复（LP-0006）：旧位置 assets/harness/features/conversation/events.js:839 & assets/harness/core/actions.js:253
  readonly onSkillsChanged?: (params: Readonly<Record<string, unknown>>) => void;
  readonly onSettingsChanged?: (params: Readonly<Record<string, unknown>>) => void;
  readonly onRelatedThreadsChanged?: (parentThreadId: string | null, closedIds: readonly string[], params: Readonly<Record<string, unknown>>) => void;
  readonly onScheduledMessagesChanged?: (threadId: string | null, params: Readonly<Record<string, unknown>>) => void;
  readonly onConversationNaming?: (params: Readonly<Record<string, unknown>>) => void;
  readonly onThreadDeleted?: (threadId: string, context?: { readonly deviceId?: string; readonly thread?: ThreadRecordLike | null }) => void;
  readonly onThreadReverted?: (threadId: string, params: Readonly<Record<string, unknown>>) => void;
  // 按 6072e9be6 恢复（LP-0626）：旧位置 assets/harness/features/conversation/events.js:569-571
  readonly onMessageEditProgress?: (threadId: string, stage: string) => void;
  // 按 6072e9be6 恢复（LP-0286）：旧位置 assets/harness/features/conversation/events.js:576-577,633-634,740-741
  readonly onAbortIdleMessageEdit?: (threadId: string, options: { readonly reason: string }) => void;
  // 行内编辑态单一真源桥接：供 item/*、claude/history/updated、remote/threadReverted 读写与同步清空 React inlineOp，杜绝死变量失步。
  readonly getActiveMessageEdit?: () => {
    readonly threadId: string;
    readonly turnId: string;
    readonly messageId: string;
    readonly submitting: boolean;
    readonly clientUserMessageId?: string | null;
  } | null;
  readonly onCancelMessageEdit?: (threadId?: string) => void;
  readonly onEditMessageSettledByStream?: (params: {
    readonly threadId: string;
    readonly receiptId?: string | null;
    readonly clientMessageId?: string | null;
  }) => void;
  // 按 6072e9be6 恢复（LP-0626）：吸收本地历史编辑自己的 remote/threadReverted 回声，防止触发整页清屏
  readonly shouldAbsorbThreadRevert?: (threadId: string, params: Readonly<Record<string, unknown>>) => boolean;
  // 按 6072e9be6 恢复（LP-0106）：吸收已确认编辑的晚到回退回声后触发静默补读；cutIndex < 0 退回全量重选；Claude Frame 2 恢复追随态并唤醒回执核对
  readonly onAbsorbedThreadRevertReload?: (threadId: string) => void;
  readonly onForceSelectThread?: (threadId: string, params?: Readonly<Record<string, unknown>>) => void;
  readonly onFollowMessagesChange?: (threadId: string, follow: boolean) => void;
  readonly onWakeEditReceipt?: (threadId: string, clientMessageId: string) => void;
  readonly onReconnectRefresh?: () => void;
  readonly onResyncAll?: () => void;
  readonly onResyncThread?: (threadId: string) => void;
  // 按 6072e9be6 恢复（LP-0255）：旧位置 assets/harness/features/conversation/events.js:230-260
  readonly onAnchoredCompaction?: (payload: {
    readonly threadId: string;
    readonly applied: boolean;
    readonly entries: readonly unknown[];
    readonly startedEntries: readonly { readonly turnId: string; readonly item: ThreadTurnItem }[];
  }) => void;
  readonly onCompactionLifecycle?: (
    event: { readonly method: string },
    payload: { readonly threadId: string; readonly turnId?: string | null; readonly item?: ThreadTurnItem; readonly turn?: Readonly<Record<string, unknown>> },
  ) => void;
  // 按 6072e9be6 恢复（LP-0454）：旧位置 assets/harness/features/approvals.js:213-264
  // 用户要求请求出现和处理完成时同步主侧栏与侧边标签，不能仅刷新审批卡片或等待执行状态变化。（LP-0454 按 6072e9be6 恢复）
  readonly onRequestsChanged?: (
    threadId: string,
    requests: readonly RawProtocolRequest[],
    meta: { readonly method: string; readonly isAntigravity: boolean },
  ) => void;
  // 按 6072e9be6 恢复（LP-0148）：旧位置 assets/harness/features/composer/send-state.js:17
  readonly onLiveTurnActivity?: (threadId: string) => void;
  /** 实时流原生消息或队列快照匹配待确认回执 clientMessageId 时委托发送控制器统一结案与清草稿，避免 HTTP 在途误删或慢回执残留草稿。 */
  readonly onPendingMatchedByStream?: (info: {
    readonly ownerKey: ReceiptOwnerKey;
    readonly threadId: string;
    readonly pending: PendingReceiptEntry;
    readonly isQueued: boolean;
    readonly messageId: string | null;
    readonly turnId?: string | null;
    readonly item?: ThreadTurnItem | null;
  }) => boolean;
  // 按 6072e9be6 恢复（LP-0054）：旧位置 assets/harness/features/conversation/live-ingest.js:477 & queue/queue.js:397
  // 跨 queueEpoch 迟到非权威队列快照触发 needsReload 时，立即补读权威 /api/read/queue。
  readonly onReloadQueue?: (threadId: string) => void | Promise<unknown>;
  readonly onStreamActivity?: (atMs: number, method: string) => void;
  readonly onConnectionFluctuation?: (reason: string, params: Readonly<Record<string, unknown>>) => boolean | void;
  readonly onDisconnected?: (reason: string, params: Readonly<Record<string, unknown>>) => boolean | void;
  readonly onReconnected?: (params: Readonly<Record<string, unknown>>) => boolean | void;
  readonly onNotice?: (message: string, isError?: boolean) => void;
}

interface ParsedNativeError {
  readonly threadId: string;
  readonly turnId: string;
  readonly terminal: boolean;
  readonly message: string;
  readonly statusCode: number | null;
  readonly retryItem: ThreadTurnItem | null;
  readonly turnError: Readonly<Record<string, unknown>>;
}

const asText = (v: unknown): string | null => asOptionalString(v) ?? null;
const extractThreadId = (p: Record<string, unknown>): string | null => asText(p.threadId) ?? asText(p.conversationId) ?? asText(asRecord(p.thread).id);
const addTouched = (set: Set<TouchedStoreName>, ...names: TouchedStoreName[]): void => {
  for (const name of names) set.add(name);
};
const getOrCreateTurn = (turns: readonly ThreadTurnRecord[], turnId: string): ThreadTurnRecord =>
  turns.find(turn => turn.id === turnId) ?? { id: turnId, status: "inProgress", items: [] };

function parseNativeErrorEvent(params: Record<string, unknown>): ParsedNativeError | null {
  const errObj = params.error && typeof params.error === "object" ? asRecord(params.error) : params;
  const message = asText(errObj.message) ?? asText(params.message);
  const threadId = asText(params.threadId) ?? asText(errObj.threadId);
  const turnId = asText(params.turnId) ?? asText(asRecord(params.turn).id) ?? asText(errObj.turnId);
  if (!threadId || !turnId || !message) return null;
  const willRetry =
    params.willRetry === true || params.will_retry === true || errObj.willRetry === true || errObj.will_retry === true || RECONNECT_MESSAGE_RE.test(message);
  const statusCode =
    [errObj.upstreamStatusCode, errObj.statusCode, errObj.status_code, errObj.httpStatusCode, errObj.code]
      .map(Number)
      .find(n => Number.isInteger(n) && n >= 400 && n <= 599) ?? null;
  const details = asText(errObj.additionalDetails) ?? asText(params.additionalDetails) ?? asText(errObj.detail);
  const extra = compactRecord({ additionalDetails: details ?? undefined, statusCode: statusCode ?? undefined });
  const retryItem: ThreadTurnItem | null = willRetry
    ? { id: `native-retry-${turnId}`, type: "error", message, status: "inProgress", threadId, turnId, ...extra }
    : null;
  return { threadId, turnId, terminal: !willRetry, message, statusCode, retryItem, turnError: { ...errObj, message, ...extra } };
}

/** 直接委托原样迁移真源 `protocol/conversation/pending-state.ts::acceptedSendItem`。 */
function itemMatchesClientId(item: ThreadTurnItem | null | undefined, clientId: string): boolean {
  if (!item || item.type !== "userMessage" || item.remotePendingInput === true) return false;
  return Boolean(acceptedSendItem([item], clientId)) || item.clientMessageId === clientId;
}

function collectItemUserIdentities(item: ThreadTurnItem | null | undefined): string[] {
  if (!item || item.type !== "userMessage") return [];
  const out = new Set<string>();
  for (const id of sentMessageIdentities(item) as string[]) {
    if (typeof id === "string" && id.trim()) out.add(id.trim());
  }
  for (const extra of [item.clientId, item.clientMessageId, item.serverUserMessageId, item.nativeId]) {
    if (typeof extra === "string" && extra.trim()) out.add(extra.trim());
  }
  return [...out];
}

function collectIncomingNativeUserIdentities(turns: readonly ThreadTurnRecord[]): Set<string> {
  const ids = new Set<string>();
  for (const turn of turns) {
    if (typeof turn?._nativeUserId === "string" && turn._nativeUserId.trim()) {
      ids.add(turn._nativeUserId.trim());
    }
    for (const item of asArray<ThreadTurnItem>(turn?.items)) {
      if (item?.type !== "userMessage" || (item.remotePendingInput === true && item.remoteConfirmedInput !== true)) continue;
      for (const id of collectItemUserIdentities(item)) ids.add(id);
    }
  }
  return ids;
}

function syntheticTurnSupersededByIdentities(turn: ThreadTurnRecord | null | undefined, nativeIds: ReadonlySet<string>): boolean {
  if (!turn || nativeIds.size === 0 || !isVirtualSentTurn(turn)) return false;
  return asArray<ThreadTurnItem>(turn.items).some(item => collectItemUserIdentities(item).some(id => nativeIds.has(id)));
}

function orderClaudeIncomingTurns(turns: readonly ThreadTurnRecord[], turnIds?: readonly string[]): ThreadTurnRecord[] {
  if (!Array.isArray(turnIds) || turnIds.length === 0 || turns.length <= 1) return [...turns];
  const indexById = new Map<string, number>();
  for (let i = 0; i < turnIds.length; i += 1) indexById.set(turnIds[i]!, i);
  return [...turns].sort((a, b) => {
    const ia = indexById.get(a.id) ?? Number.MAX_SAFE_INTEGER;
    const ib = indexById.get(b.id) ?? Number.MAX_SAFE_INTEGER;
    return ia - ib;
  });
}

function computeStaleClaudeTurnIds(
  threadId: string,
  existingTurns: readonly ThreadTurnRecord[],
  incomingTurns: readonly ThreadTurnRecord[],
  turnIds?: readonly string[],
): string[] {
  const validIds = Array.isArray(turnIds) ? new Set(turnIds) : null;
  const incomingByNativeUid = new Map<string, string>();
  for (const inc of incomingTurns) {
    const nuid = typeof inc?._nativeUserId === "string" ? inc._nativeUserId.trim() : "";
    if (nuid && inc.id) incomingByNativeUid.set(nuid, inc.id);
  }
  const stale: string[] = [];
  for (const existing of existingTurns) {
    if (!existing?.id || isVirtualSentTurn(existing)) continue;
    if (isTurnEvictedByEdit(threadId, existing)) {
      stale.push(existing.id);
      continue;
    }
    if (validIds && !validIds.has(existing.id)) {
      stale.push(existing.id);
      continue;
    }
    const existingNativeUid = typeof existing._nativeUserId === "string" ? existing._nativeUserId.trim() : "";
    const promotedTurnId = existingNativeUid ? incomingByNativeUid.get(existingNativeUid) : undefined;
    if (promotedTurnId && promotedTurnId !== existing.id) {
      stale.push(existing.id);
    }
  }
  return stale;
}

/** 直接委托原样迁移真源 `protocol/conversation/session-model.ts::visibleQueueMessageKey`。 */
function queueMessageClientId(message: ThreadQueueMessage | null | undefined): string | null {
  if (!message || typeof message !== "object") return null;
  const key = visibleQueueMessageKey(message);
  if (typeof key === "string" && key.startsWith("client:")) return key.slice("client:".length);
  return (
    asText(message.clientUserMessageId) ?? asText(message.submissionOptions?.clientUserMessageId) ?? asText(message.serverQueuedMessageId) ?? asText(message.id)
  );
}

function patchSidebarSummary(
  sessionStore: typeof useSessionStore,
  sidebarStore: SidebarStoreHook,
  threadId: string,
  updater: (item: SidebarThreadSummary) => SidebarThreadSummary | null,
): boolean {
  const sidebar = sessionStore.getState().sidebar;
  if (!sidebar) return false;
  let changed = false;
  const mapList = (list?: readonly SidebarThreadSummary[]) => {
    if (!Array.isArray(list)) return list;
    let dirty = false;
    const next = list.map(item => {
      const updated = item?.id === threadId ? updater(item) : null;
      if (!updated || updated === item) return item;
      dirty = true;
      return updated;
    });
    if (dirty) changed = true;
    return dirty ? next : list;
  };
  const threads = mapList(sidebar.threads);
  const pinned = mapList(sidebar.pinned);
  const projects: readonly SidebarProjectGroup[] | undefined = Array.isArray(sidebar.projects)
    ? sidebar.projects.map(p => ({ ...p, threads: mapList(p.threads) }))
    : sidebar.projects;
  if (!changed) return false;
  sessionStore.getState().syncFromCoreState({ sidebar: { ...sidebar, threads, pinned, projects } satisfies SidebarState });
  sidebarStore.getState().updateUnreadBadgeFromSnapshot({
    recent: threads as readonly SidebarThreadEntry[] | undefined,
    pinnedThreads: pinned as readonly SidebarThreadEntry[] | undefined,
    projects: projects as readonly SidebarProjectEntry[] | undefined,
  } satisfies UnreadBadgeSnapshotInput);
  return true;
}

type ApplyItemDeltaResult =
  { readonly kind: "updated"; readonly turn: ThreadTurnRecord; readonly prevText: string } | { readonly kind: "gap"; readonly itemId: string } | null;

function applyItemDeltaToTurns(
  existingTurns: readonly ThreadTurnRecord[],
  turnId: string,
  method: string,
  params: Record<string, unknown>,
): ApplyItemDeltaResult {
  const itemId = asText(params.itemId);
  const delta = asString(params.delta) ?? "";
  if (!itemId || (!delta && method !== "item/reasoning/summaryPartAdded" && method !== "item/fileChange/patchUpdated")) return null;
  const isTextDelta = !method.includes("commandExecution") && !method.includes("reasoning") && method !== "item/fileChange/patchUpdated";
  const currentTurn = getOrCreateTurn(existingTurns, turnId);
  const items = [...currentTurn.items];
  let idx = items.findIndex(entry => entry.id === itemId);
  const prevItem = idx >= 0 ? (items[idx] as ThreadTurnItem) : null;
  if (prevItem && (normalizeThreadStatusType(prevItem.status) === "completed" || prevItem.remoteItemCompleted === true)) return null;
  const prevText = isTextDelta ? (asString((prevItem as Record<string, unknown> | null)?.text) ?? "") : "";
  let alignedText: string | null = null;
  if (isTextDelta) {
    const aligned = applyOffsetTextDelta(prevText, delta, params.textOffset);
    if (aligned.kind === "noop") return null;
    if (aligned.kind === "gap") return { kind: "gap", itemId };
    alignedText = aligned.text;
  }
  let item: Record<string, unknown>;
  if (idx < 0) {
    item = { id: itemId, type: DELTA_ITEM_TYPES.find(([token]) => method.includes(token))?.[1] ?? "agentMessage", status: "inProgress" };
    idx = items.length;
    items.push(item as ThreadTurnItem);
  } else {
    item = { ...(prevItem as ThreadTurnItem) };
  }
  if (method.includes("commandExecution")) {
    item.aggregatedOutput = `${asString(item.aggregatedOutput) ?? ""}${delta}`;
  } else if (method.includes("reasoning")) {
    const field = method === "item/reasoning/textDelta" ? "content" : "summary";
    const rawIdx = params[field === "content" ? "contentIndex" : "summaryIndex"];
    const partIdx = Number.isInteger(rawIdx) ? Number(rawIdx) : 0;
    const parts = Array.isArray(item[field]) ? [...(item[field] as unknown[])] : item[field] ? [item[field]] : [];
    while (parts.length <= partIdx) parts.push("");
    const prevPart = parts[partIdx];
    const prevPartText = asString(prevPart) ?? asString(asRecord(prevPart).text) ?? "";
    parts[partIdx] = prevPart && typeof prevPart === "object" ? { ...asRecord(prevPart), text: prevPartText + delta } : prevPartText + delta;
    item[field] = parts;
  } else if (method === "item/fileChange/patchUpdated") {
    item.changes = params.changes;
  } else {
    item.text = alignedText ?? `${prevText}${delta}`;
  }
  items[idx] = item as ThreadTurnItem;
  return { kind: "updated", turn: { ...currentTurn, items }, prevText };
}

// 按 6072e9be6 恢复（LP-0236）：旧位置 assets/harness/features/conversation/live-ingest.js:30-52 & 635；
// turn/completed 快照同时含同题干原生 ask_question 与 agy-question-reply-* fallback 时，清理同题干 fallback 且不误删不同题目。
function dedupAgyAskQuestionItemsOnCompleted(items: readonly ThreadTurnItem[]): ThreadTurnItem[] {
  const agyTitleKey = (entry: ThreadTurnItem): string => {
    const answers = (entry as Record<string, unknown>).questionAnswers;
    if (!Array.isArray(answers)) return "[]";
    return JSON.stringify(answers.map(a => String((a as { question?: unknown } | null)?.question ?? "").trim()).filter(Boolean));
  };
  const nativeTitleKeys = new Set<string>(
    items
      .filter(entry => {
        const rec = entry as Record<string, unknown>;
        return (
          rec.type === "dynamicToolCall" &&
          rec.source === "antigravity" &&
          rec.tool === "ask_question" &&
          Array.isArray(rec.questionAnswers) &&
          typeof entry.id === "string" &&
          !entry.id.startsWith("agy-question-reply-")
        );
      })
      .map(agyTitleKey)
      .filter(key => key !== "[]"),
  );
  if (nativeTitleKeys.size === 0) return [...items];
  return items.filter(entry => {
    const rec = entry as Record<string, unknown>;
    if (typeof entry.id !== "string" || !entry.id.startsWith("agy-question-reply-") || !Array.isArray(rec.questionAnswers)) return true;
    return !nativeTitleKeys.has(agyTitleKey(entry));
  });
}

function pendingSteeringInsertIndex(items: readonly ThreadTurnItem[]): number {
  let index = items.length;
  while (index > 0 && items[index - 1]?.pendingSteering === true) index -= 1;
  return index;
}

// 按 6072e9be6 恢复（LP-0301 / LP-0236 / UI-024）：旧位置 assets/harness/features/conversation/live-ingest.js:66-177
// 统一经 normalizeDisplayedUserMessage 与 mergeItemProjection 合并条目，维护双层引导分区单调不变式，
// 阻止无 agentThreadId 或迟到 item/started 回退已核对终态，同时允许同 ID item/updated 续跑唤醒；
// 并经 applyAgyAskQuestionDedupe 对 Antigravity 问答实时事件按题干双向精准去重（原位替换保序、反序忽略迟到 fallback、不误删不同题目）。
function upsertTurnItem(
  existingTurns: readonly ThreadTurnRecord[],
  turnId: string,
  method: string,
  params: Record<string, unknown>,
  incoming: ThreadTurnItem,
): ThreadTurnRecord | null {
  const currentTurn = getOrCreateTurn(existingTurns, turnId);
  const items = [...currentTurn.items];
  const normalizedIncoming = normalizeDisplayedUserMessage(incoming) as ThreadTurnItem;
  const incomingSentAtMs = asOptionalNumber((normalizedIncoming as Record<string, unknown>).sentAtMs);
  const paramSentAtMs = asOptionalNumber(params.sentAtMs);
  const nextItem: ThreadTurnItem = {
    ...normalizedIncoming,
    ...compactRecord({
      status: normalizedIncoming.status ?? (method === "item/completed" ? "completed" : method === "item/started" ? "inProgress" : undefined),
      remoteItemCompleted: method === "item/completed" ? true : undefined,
      completed:
        normalizedIncoming.type === "contextCompaction" && (method === "item/started" || method === "item/completed") ? method === "item/completed" : undefined,
      startedAtMs: asOptionalNumber(params.startedAtMs),
      completedAtMs: asOptionalNumber(params.completedAtMs),
      sentAtMs: incomingSentAtMs ?? (paramSentAtMs !== undefined && paramSentAtMs > 0 ? paramSentAtMs : undefined),
    }),
  };
  let idx = items.findIndex(entry => entry.id === nextItem.id);
  const nextClientId =
    typeof nextItem.clientId === "string"
      ? nextItem.clientId
      : typeof (nextItem as { readonly clientMessageId?: unknown }).clientMessageId === "string"
        ? (nextItem as { readonly clientMessageId: string }).clientMessageId
        : null;
  if (idx < 0 && nextItem.type === "userMessage" && nextClientId) {
    // 按 6072e9be6 恢复（LP-0293）并统一阶段 0.6-3（Codex/AGY/Claude 待生效引导接替）：
    // 原生 userMessage 到达时同时匹配 remotePendingInput、remoteConfirmedInput 与 pendingSteering 占位
    // （Codex 占位 id 为 {turnId}-steer-{clientId}，原生条目 id 为 CLI 生成的 UUID，两者靠 clientId 关联）。
    idx = items.findIndex(
      entry =>
        (entry.remotePendingInput === true || entry.remoteConfirmedInput === true || entry.pendingSteering === true) &&
        (entry.clientId === nextClientId || (entry as { readonly clientMessageId?: unknown }).clientMessageId === nextClientId),
    );
  }
  const previous = idx >= 0 ? items[idx] : null;
  if (previous && method === "item/started" && completedItem(previous)) return null;
  if (previous && method === "item/updated" && shouldIgnoreStaleAgentMessageUpdate(previous, nextItem)) return null;
  const replacingConfirmedPlaceholder = Boolean(
    previous &&
      (previous.remotePendingInput === true || previous.remoteConfirmedInput === true) &&
      nextItem.type === "userMessage" &&
      nextItem.remotePendingInput !== true &&
      nextItem.remoteConfirmedInput !== true,
  );
  const promotedNativeItem =
    previous?.pendingSteering === true &&
    nextItem.type === "userMessage" &&
    nextItem.pendingSteering !== true &&
    nextItem.sentAtMs == null &&
    typeof previous.sentAtMs === "number"
      ? ({ ...nextItem, sentAtMs: previous.sentAtMs } as ThreadTurnItem)
      : nextItem;
  let mergedItem = (
    replacingConfirmedPlaceholder ? promotedNativeItem : previous ? mergeItemProjection(previous, promotedNativeItem) : promotedNativeItem
  ) as ThreadTurnItem;
  // T16：刷新读历史已带回进行中的流式正文后，若迟到的 item/started 携带空或更短文本，保留已展示的更长正文防闪空。
  if (method === "item/started" && previous && (previous.type === "agentMessage" || previous.type === "assistantMessage" || previous.type === "plan")) {
    const prevText = asString((previous as Record<string, unknown>).text) ?? "";
    const mergedText = asString((mergedItem as Record<string, unknown>).text) ?? "";
    if (prevText.length > mergedText.length) {
      mergedItem = { ...mergedItem, text: prevText } as ThreadTurnItem;
    }
  }
  // 双层引导状态机单调不可逆（UI-024）：同一条 userMessage 已晋升进正式时间线后，迟到事件不得将其退回 pendingSteering: true。
  if (
    previous?.type === "userMessage" &&
    previous.remotePendingInput !== true &&
    previous.remoteConfirmedInput !== true &&
    previous.pendingSteering !== true &&
    mergedItem.pendingSteering === true
  ) {
    const promoted = { ...mergedItem } as Record<string, unknown>;
    delete promoted.pendingSteering;
    mergedItem = promoted as unknown as ThreadTurnItem;
  }
  const agyDedup = applyAgyAskQuestionDedupe(items, mergedItem, idx);
  if (
    previous &&
    method === "item/updated" &&
    previous.type === "agentMessage" &&
    agyDedup.index === idx &&
    !agyDedup.replacedFallbackInPlace &&
    !agyDedup.skipInsertFallback &&
    mergedItem === previous
  ) {
    return null;
  }
  if (!agyDedup.skipInsertFallback && !agyDedup.replacedFallbackInPlace) {
    if (agyDedup.index >= 0) {
      if (previous?.pendingSteering === true && mergedItem.pendingSteering !== true) {
        // 引导消息由底部待生效层晋升为正式时间线项：精确归位到所有正式条目之后、剩余待生效引导之前。
        items.splice(agyDedup.index, 1);
        items.splice(pendingSteeringInsertIndex(items), 0, mergedItem);
      } else {
        items[agyDedup.index] = mergedItem;
      }
    } else if (mergedItem.pendingSteering === true) {
      items.push(mergedItem);
    } else if (mergedItem.type === "userMessage" && !items.some(entry => entry.type === "userMessage" && entry.pendingSteering !== true)) {
      // UI-024：本轮首条正式 userMessage 晚于助手推理/回复到达时，必须归位到轮次首位而非插到回复下方。
      items.splice(0, 0, mergedItem);
    } else {
      // 保持双层分区不变式：正式条目始终插在尾部待生效引导之前。
      items.splice(pendingSteeringInsertIndex(items), 0, mergedItem);
    }
  }
  return { ...currentTurn, items };
}

const FRAME_MERGED_DELTAS = new Set([
  "item/agentMessage/delta",
  "item/plan/delta",
  "item/commandExecution/outputDelta",
  "item/reasoning/textDelta",
  "item/reasoning/summaryTextDelta",
]);
/** 阶段 1 返工 F1-4：流式增量每 100ms 合并提交一次，出字均匀度交由显示环节 stream-pacer 负责。 */
const DELTA_MERGE_WINDOW_MS = 100;

/** 单个条目最多先存这么多条接不上的增量；超过就全部丢掉，等下一次读历史。 */
const HELD_DELTAS_MAX = 4000;
interface HeldDelta {
  readonly turnId: string;
  readonly method: string;
  readonly params: Record<string, unknown>;
}

class WorkspaceEventsBridgeImpl {
  private readonly options: WorkspaceEventsBridgeOptions;
  private unsubscribeEvents: (() => void) | null = null;
  private unsubscribePacer: (() => void) | null = null;
  private unsubscribePageResume: (() => void) | null = null;
  private unsubscribeBeforeHistoryCommit: (() => void) | null = null;
  /** 接不上的正文增量先按到达次序存着，键是“会话:条目”；历史写进正文以后再接上。 */
  private readonly heldDeltas = new Map<string, HeldDelta[]>();
  private running = false;

  constructor(options: WorkspaceEventsBridgeOptions) {
    this.options = options;
    this.ensureBeforeHistoryCommitFlusher();
  }

  private get sessionStore(): typeof useSessionStore {
    return this.options.sessionStore ?? useSessionStore;
  }
  private get threadLiveStore(): ThreadLiveStoreHook {
    return this.options.threadLiveStore ?? useThreadLiveStore;
  }
  private get receiptStore(): ReceiptStoreHook {
    return this.options.receiptStore ?? useReceiptStore;
  }
  private get sidebarStore(): SidebarStoreHook {
    return this.options.sidebarStore ?? useSidebarStore;
  }
  private get streamPacerStore(): StreamPacerExternalStore {
    return this.options.streamPacerStore ?? streamPacerExternalStore;
  }
  private now = () => (this.options.now ? this.options.now() : Date.now());
  private getSelectedId = () => this.options.getSelectedThreadId?.() ?? this.sessionStore.getState().selectedThreadId;
  private isHidden = () => (typeof this.options.isDocumentHidden === "function" ? this.options.isDocumentHidden() : isWorkspaceDocumentHidden());
  private isVisibleThread = (threadId: string, selectedId: string | null) => threadId === selectedId || this.options.isThreadVisible?.(threadId) === true;

  private resolveOwners(threadId: string): readonly ReceiptOwnerKey[] {
    if (typeof this.options.resolveOwnerKeysForThread === "function") return this.options.resolveOwnerKeysForThread(threadId);
    const owners: ReceiptOwnerKey[] = [];
    if (this.getSelectedId() === threadId) owners.push(MAIN_RECEIPT_OWNER_KEY);
    const sideKey = sideReceiptOwnerKey(threadId);
    if (this.receiptStore.getState().owners[sideKey] || owners.length === 0) owners.push(sideKey);
    return owners;
  }

  private resolvePendingOwnersForThread(threadId: string): readonly ReceiptOwnerKey[] {
    const owners = new Set<ReceiptOwnerKey>([MAIN_RECEIPT_OWNER_KEY, sideReceiptOwnerKey(threadId)]);
    for (const ownerKey of this.resolveOwners(threadId)) {
      owners.add(ownerKey);
    }
    return [...owners];
  }

  private resolvePendingIfMatched(threadId: string, items: readonly ThreadTurnItem[], queued?: readonly ThreadQueueMessage[], turnId?: string | null): boolean {
    let resolved = false;
    const targetKey = buildReceiptTargetKey({ threadId });
    for (const ownerKey of this.resolvePendingOwnersForThread(threadId)) {
      const pending = this.receiptStore.getState().getPendingForTarget(ownerKey, targetKey);
      if (!pending || pending.threadId !== threadId) continue;
      const action = pending.action ?? "send";
      // 仅主/侧边输入提交（send / editMessage）允许由实时流按 clientMessageId 核销；
      // steerQueued 等队列操作共用原队列消息标识且无主输入草稿，误命中会提前结案并误清编辑区草稿与磁盘草稿。
      if (action !== "send" && action !== "editMessage") continue;
      const matchedItem = items.find(item => itemMatchesClientId(item, pending.clientMessageId));
      const matchedQueue = !matchedItem && action === "send" ? queued?.find(msg => queueMessageClientId(msg) === pending.clientMessageId) : undefined;
      if (matchedItem || matchedQueue) {
        if (typeof this.options.onPendingMatchedByStream === "function") {
          const messageId =
            asString((matchedItem as Record<string, unknown> | undefined)?.id ?? (matchedQueue as Record<string, unknown> | undefined)?.id) ?? null;
          if (
            this.options.onPendingMatchedByStream({
              ownerKey,
              threadId,
              pending,
              isQueued: Boolean(matchedQueue),
              messageId,
              ...(turnId ? { turnId } : {}),
              ...(matchedItem?.type === "userMessage" ? { item: matchedItem } : {}),
            })
          ) {
            resolved = true;
          }
          continue;
        }
        if (this.receiptStore.getState().clearPending(ownerKey, pending.clientMessageId)) resolved = true;
      }
    }
    return resolved;
  }

  private result(
    method: string,
    threadId: string | null,
    touched: Set<TouchedStoreName>,
    sidebarRefreshScheduled = false,
    ignored = false,
  ): EventsBridgeDispatchResult {
    return { method, threadId, ignored, sidebarRefreshScheduled, storesTouched: [...touched] };
  }

  private syncQueuedMessagesWithIncomingUsers(threadId: string, turnId: string | null, items: readonly ThreadTurnItem[], touched: Set<TouchedStoreName>): void {
    const queueMessages = this.threadLiveStore.getState().byThreadId[threadId]?.queue.messages;
    if (!queueMessages?.length || items.length === 0) return;
    const userItems = items.filter(item => item?.type === "userMessage");
    if (userItems.length === 0) return;
    const authEpoch = this.options.transport?.getAuthEpoch?.();
    const owners = this.resolveOwners(threadId);
    if (owners.length === 0) return;
    for (const userItem of userItems) {
      const itemIds = new Set<string>(sentMessageIdentities(userItem) as string[]);
      if (itemIds.size === 0) continue;
      const matchedQueue = queueMessages.find(
        msg => msg && msg.action !== "compact" && !isReturnedPausedQueueMessage(msg) && (sentMessageIdentities(msg) as string[]).some(id => itemIds.has(id)),
      );
      if (!matchedQueue) continue;
      const clientMessageId =
        asString((userItem as Record<string, unknown>).clientId) ??
        asString((userItem as Record<string, unknown>).clientUserMessageId) ??
        asString(visibleQueueMessageKey(matchedQueue)) ??
        asString(matchedQueue.id) ??
        userItem.id;
      if (!clientMessageId) continue;
      const sentAtMs = asOptionalNumber((userItem as Record<string, unknown>).sentAtMs);
      const pendingSteering = userItem.pendingSteering === true;
      for (const ownerKey of owners) {
        if (
          this.receiptStore.getState().recordConfirmedMessage(
            ownerKey,
            {
              clientMessageId,
              threadId,
              turnId: turnId ?? asString((userItem as Record<string, unknown>).turnId) ?? null,
              messageId: asString(matchedQueue.id) ?? null,
              status: "confirmed",
              ...(sentAtMs !== undefined && sentAtMs > 0 ? { sentAtMs } : {}),
              ...(pendingSteering ? { pendingSteering: true } : {}),
              item: userItem,
            },
            authEpoch,
          )
        ) {
          touched.add("receipt");
        }
      }
    }
  }

  private clearReturnedSteeringsFromThread(threadId: string, queuedMessages: readonly ThreadQueueMessage[], touched: Set<TouchedStoreName>): void {
    if (!queuedMessages.length) return;
    // 阶段 0.6-4（C2）：只有版本门控通过的新权威队列快照才会进入本函数。
    // 凡后端队列里存在的非 accepted/非 compact 项（含已暂停、正常结束退回队头的普通 queued 及 outcome-unknown），
    // 一律清理正文中对应的 pendingSteering 占位和未转正回执（即使后端随后立刻 drain_queues 激活新轮也不漏清）。
    const hasCandidates = queuedMessages.some(msg => msg && msg.remoteDeliveryState !== "accepted" && msg.action !== "compact");
    if (!hasCandidates) return;
    const returnedIdSet = new Set<string>();
    for (const ownerKey of this.resolvePendingOwnersForThread(threadId)) {
      const ids = this.receiptStore.getState().clearReturnedPendingSteerings(ownerKey, threadId, queuedMessages, { includePlainQueued: true });
      for (const id of ids) returnedIdSet.add(id);
    }
    // 跨设备/刷新场景下本地 receiptStore 可能无该条记录，需直接纳入已退回排队项的稳定身份以同步清理正文待生效占位。
    for (const msg of queuedMessages) {
      if (!msg || msg.remoteDeliveryState === "accepted" || msg.action === "compact") continue;
      for (const id of sentMessageIdentities(msg) as string[]) returnedIdSet.add(id);
    }
    if (returnedIdSet.size === 0) return;
    touched.add("receipt");
    const slice = this.threadLiveStore.getState().byThreadId[threadId];
    if (!slice || slice.turns.length === 0) return;
    let mutated = false;
    const nextTurns: ThreadTurnRecord[] = [];
    for (const turn of slice.turns) {
      if (!Array.isArray(turn.items) || turn.items.length === 0) {
        nextTurns.push(turn);
        continue;
      }
      const hadOnlyPendingSteering = turn.items.every(it => it?.type === "userMessage" && it.pendingSteering === true);
      const filtered = turn.items.filter(it => {
        if (it?.type !== "userMessage" || it.pendingSteering !== true) return true;
        return !(sentMessageIdentities(it) as string[]).some(id => returnedIdSet.has(id));
      });
      if (filtered.length !== turn.items.length) {
        mutated = true;
        if (filtered.length === 0 && hadOnlyPendingSteering) continue;
        nextTurns.push({ ...turn, items: filtered });
      } else {
        nextTurns.push(turn);
      }
    }
    if (mutated) {
      this.threadLiveStore.getState().ingestTurnsPatch(threadId, {
        mode: "replace",
        turns: nextTurns,
        fromLiveTail: true,
        updatedAt: this.now(),
      });
      touched.add("threadLive");
    }
  }

  private ingestQueue(
    threadId: string,
    source: Record<string, unknown>,
    defaultEmpty: boolean,
    touched: Set<TouchedStoreName>,
  ): readonly ThreadQueueMessage[] | undefined {
    const queuedMessages = Array.isArray(source.queuedMessages) ? (source.queuedMessages as ThreadQueueMessage[]) : defaultEmpty ? [] : undefined;
    const queuedEdits = Array.isArray(source.queuedEdits) ? (source.queuedEdits as ThreadQueueEdit[]) : defaultEmpty ? [] : undefined;
    // 按 6072e9be6 恢复（LP-0054）：旧位置 assets/harness/features/conversation/live-ingest.js:291,477 & queue/queue.js:397
    // 严格遵守 ingestQueueSnapshot 版本门控裁决：needsReload 或 queueSyncPending 时立即触发权威重读；被拒绝快照绝不覆盖侧栏队列态。
    const outcome = this.threadLiveStore.getState().ingestQueueSnapshot(threadId, {
      queuedMessages,
      queuedEdits,
      queueEpoch: asString(source.queueEpoch) ?? null,
      queueRevision: asOptionalNumber(source.queueRevision) ?? null,
      authoritative: false,
      updatedAt: this.now(),
    });
    if (outcome.decision === "needsReload" || source.queueSyncPending === true) {
      touched.add("threadLive");
      void Promise.resolve(this.options.onReloadQueue?.(threadId)).catch(() => {});
    }
    if (outcome.decision !== "apply") {
      return undefined;
    }
    touched.add("threadLive");
    // 阶段 0.6-4：后端核实未生效引导退回排队区（标 paused，或轮次结束后退回队首）时，同步清除对应未生效的 pendingSteering 正文占位。
    if (Array.isArray(queuedMessages) && queuedMessages.length > 0) {
      this.clearReturnedSteeringsFromThread(threadId, queuedMessages, touched);
    }
    // 按 6072e9be6 恢复（LP-0080）：旧位置 assets/harness/features/sidebar/list-state.js:591-612（applySidebarThreadQueue）
    // 队列变更时同步更新主会话 hasActiveQueue 及所属父会话 sideThreadAttention.activeQueue，配合 3s 防抖实现排队保位。
    if (Array.isArray(queuedMessages)) {
      const { hasActiveQueue, parentThreadId, parentHasActiveQueue } = this.sidebarStore.getState().syncSideActiveQueue(threadId, {
        queuedMessages,
        queuePaused: source.queuePaused === true,
      });
      if (
        patchSidebarSummary(this.sessionStore, this.sidebarStore, threadId, item => {
          const prev = (item as SidebarThreadSummary & { readonly hasActiveQueue?: boolean }).hasActiveQueue === true;
          if (prev === hasActiveQueue) return null;
          return { ...item, hasActiveQueue } as SidebarThreadSummary;
        })
      ) {
        addTouched(touched, "session", "sidebar");
      }
      if (parentThreadId) {
        if (
          patchSidebarSummary(this.sessionStore, this.sidebarStore, parentThreadId, item => {
            const extended = item as SidebarThreadSummary & { readonly sideThreadAttention?: Readonly<Record<string, unknown>> | null };
            const prev = extended.sideThreadAttention?.activeQueue === true;
            if (prev === parentHasActiveQueue) return null;
            return {
              ...item,
              sideThreadAttention: { ...(extended.sideThreadAttention ?? {}), activeQueue: parentHasActiveQueue },
            } as SidebarThreadSummary;
          })
        ) {
          addTouched(touched, "session", "sidebar");
        }
      }
    }
    return queuedMessages;
  }

  private isThreadActivelyStreaming(threadId: string): boolean {
    if (!threadId) return false;
    const slice = this.threadLiveStore.getState().byThreadId[threadId];
    if (slice) {
      if (isThreadSliceActive(slice) || Boolean(slice.thread?.passiveActiveTurnId)) return true;
      if (
        Array.isArray(slice.turns) &&
        slice.turns.some(
          turn =>
            turn?.status === "inProgress" ||
            (Array.isArray(turn?.items) && turn.items.some((item: { readonly status?: unknown } | null | undefined) => item?.status === "inProgress")),
        )
      ) {
        return true;
      }
    }
    return this.streamPacerStore
      .getTrackedKeys()
      .some(key => (key.startsWith(`${threadId}:`) || key.includes(`:${threadId}:`)) && this.streamPacerStore.getDisplayedLengthSnapshot(key).isStreaming);
  }

  private armReconnectCatchupForStreamingThreads(threadId?: string | null): boolean {
    const target = typeof threadId === "string" ? threadId.trim() : "";
    if (target) {
      if (!this.isThreadActivelyStreaming(target)) return false;
      armStreamPacerReconnectCatchup(target);
      return true;
    }
    const activeIds = new Set<string>();
    for (const tid of Object.keys(this.threadLiveStore.getState().byThreadId)) {
      if (this.isThreadActivelyStreaming(tid)) activeIds.add(tid);
    }
    for (const key of this.streamPacerStore.getTrackedKeys()) {
      if (!this.streamPacerStore.getDisplayedLengthSnapshot(key).isStreaming) continue;
      const raw = key.startsWith("pane:") ? key.split(":")[2] : key.split(":")[0];
      if (raw) activeIds.add(raw);
    }
    if (activeIds.size === 0) return false;
    for (const tid of activeIds) {
      armStreamPacerReconnectCatchup(tid);
    }
    return true;
  }

  private clearThreadLiveRuntime(threadId: string, touched: Set<TouchedStoreName>): void {
    disarmStreamPacerReconnectCatchup(threadId);
    this.threadLiveStore.getState().removeThread(threadId);
    this.streamPacerStore.clearThreadPacerEntries(threadId, { force: true });
    addTouched(touched, "threadLive", "streamPacer", "receipt");
  }

  private handleGlobalEvent(method: string, params: Record<string, unknown>, touched: Set<TouchedStoreName>): EventsBridgeDispatchResult | null {
    if (method === "workspace/changed") {
      // 按 6072e9be6 恢复（LP-0251）：旧位置 assets/harness/features/conversation/events.js:271-274
      // 仅当携带有效字符串 watchId 时通知工作区变更，无监听身份的通知不得触发全部工作区页面读取。
      const watchId = asOptionalString(params.watchId);
      if (watchId) {
        this.options.onWorkspaceChanged?.(watchId);
      }
      return this.result(method, null, touched);
    }
    if (method === "skills/changed") {
      // 按 6072e9be6 恢复（LP-0006）：服务端推送 Skill 目录变更时刷新当前实例/项目的 Skill 补全目录。
      this.options.onSkillsChanged?.(params);
      return this.result(method, null, touched);
    }
    if (method === "remote/settingsChanged") {
      this.options.onSettingsChanged?.(params);
      return this.result(method, null, touched);
    }
    if (method === "remote/scheduledMessagesChanged") {
      const tid = asText(params.threadId);
      this.options.onScheduledMessagesChanged?.(tid, params);
      this.options.onScheduleSidebarRefresh?.(method);
      return this.result(method, tid, touched, true);
    }
    if (method === "remote/conversationNaming") {
      if (params.manual === true && (params.state === "failed" || params.state === "unknown")) {
        this.options.onNotice?.(asText(params.message) ?? "重新生成标题未完成，请检查会话命名设置。", true);
      }
      this.options.onConversationNaming?.(params);
      const refresh = params.state === "completed";
      if (refresh) this.options.onScheduleSidebarRefresh?.(method);
      return this.result(method, asText(params.threadId), touched, refresh);
    }
    if (method === "remote/fluctuation") {
      // 阶段 4（4-2）：网络波动断流前冻结活跃流式会话已展示前缀基准，供重连后 1 秒窗口平滑补出。
      this.armReconnectCatchupForStreamingThreads(null);
      this.options.onConnectionFluctuation?.(asText(params.reason) ?? "offline", params);
      return this.result(method, null, touched);
    }
    if (method === "remote/unauthorized" || method === "remote/authorizationChanged" || method === "remote/disconnected" || method === "remote/reconnected") {
      const available = method === "remote/reconnected";
      const isAuthInvalidated = method === "remote/unauthorized" || method === "remote/authorizationChanged";
      const serviceConnected = isAuthInvalidated ? false : (asBoolean(params.serviceConnected) ?? available);
      if (isAuthInvalidated) {
        // 设备 401 或授权变更事件也可能是本机 Cookie 续签，统一交由鉴权控制器核对身份并推进绑定代次（LP-0557）。
        this.options.onUnauthorized?.();
        return this.result(method, null, touched);
      } else if (available) {
        // 阶段 4（4-2）：重连恢复前武装活跃流式会话的 1 秒受控补出窗口，保留已渲染前缀零回退。
        this.armReconnectCatchupForStreamingThreads(null);
        // 按 6072e9be6 恢复（LP-0106）：旧位置 assets/harness/features/conversation/events.js:387
        // SSE 重连后立即失效未消费的一次性本地编辑回声凭证，绝不误吞重连后的外部真实回退。
        clearCompletedLocalEditReverts();
        this.options.onStreamActivity?.(this.now(), method);
        // 若连接生命周期编排层接管重连（由 protocol/session/lifecycle 决定增量游标续接或全量补读），不盲目标脏引起整页闪烁。
        if (this.options.onReconnected?.(params) === true) {
          return this.result(method, null, touched);
        }
        this.threadLiveStore.getState().markThreadStale(null);
        touched.add("threadLive");
        this.options.onReconnectRefresh?.();
      } else {
        // 阶段 4（4-2）：断线宽限期间保留活跃流式会话已展示前缀基准，不因清空游标造成闪白或重连瞬间整段突刺。
        const armedStreaming = this.armReconnectCatchupForStreamingThreads(null);
        // 若连接生命周期编排层接管断流并进入 4.5s～6s 软重连宽限态，保持界面交互与 connected=true 不中断。
        if (this.options.onDisconnected?.(asText(params.reason) ?? "stream-error", params) === true) {
          return this.result(method, null, touched);
        }
        if (!armedStreaming) {
          this.streamPacerStore.clearAllPacerEntries();
          touched.add("streamPacer");
        }
      }
      this.sessionStore.getState().syncFromCoreState({ connected: serviceConnected, transportConnected: available });
      touched.add("session");
      return this.result(method, null, touched);
    }
    if (method === "remote/resync") {
      const tid = asText(params.threadId);
      // 按 6072e9be6 恢复（LP-0106）：旧位置 assets/harness/features/conversation/events.js:395
      clearCompletedLocalEditReverts(tid || null);
      if (tid && params.reason === "antigravity_checkpoint" && Array.isArray(params.transcriptUpdates)) {
        // 按 6072e9be6 恢复（LP-0255）：旧位置 assets/harness/features/conversation/events.js:230-260,403-406
        // 正文压缩小事件按锚点原位合并，无关线程忽略，缺轮次或缺锚点不改正文并标脏通知订阅面板补拉；自动完成不影响执行锁。
        const selectedId = this.getSelectedId();
        const existingSlice = this.threadLiveStore.getState().byThreadId[tid];
        if (!existingSlice && tid !== selectedId) {
          return this.result(method, tid, touched, false, true);
        }
        const entries = params.transcriptUpdates as readonly AnchoredCompactionEntry[];
        const appliedResult = this.threadLiveStore.getState().applyAnchoredCompactions(tid, entries);
        if (appliedResult.applied) {
          touched.add("threadLive");
          for (const { turnId, item } of appliedResult.startedEntries) {
            this.options.onCompactionLifecycle?.({ method: "item/started" }, { threadId: tid, turnId, item });
          }
          this.options.onAnchoredCompaction?.({
            threadId: tid,
            applied: true,
            entries,
            startedEntries: appliedResult.startedEntries,
          });
          return this.result(method, tid, touched, false);
        }
        this.threadLiveStore.getState().markThreadStale(tid);
        touched.add("threadLive");
        if (this.options.onAnchoredCompaction) {
          this.options.onAnchoredCompaction({ threadId: tid, applied: false, entries, startedEntries: [] });
        } else {
          this.options.onResyncThread?.(tid);
        }
        const shouldRefreshSidebar = tid === selectedId;
        if (shouldRefreshSidebar) this.options.onScheduleSidebarRefresh?.(method);
        return this.result(method, tid, touched, shouldRefreshSidebar);
      }
      // 阶段 4（4-2）：流式执行中发生 remote/resync 补拉历史增量时保留已展示前缀基准，交由 StreamPacer 1 秒补出窗口平滑推进；
      // 仅在轮次已终结（非活跃流式）时释放旧节拍项与波次水位。
      if (tid) {
        if (!this.armReconnectCatchupForStreamingThreads(tid)) {
          this.streamPacerStore.clearThreadPacerEntries(tid, { force: true });
          clearWaveWatermarksForThread(tid);
        }
      } else if (!this.armReconnectCatchupForStreamingThreads(null)) {
        this.streamPacerStore.clearAllPacerEntries({ force: true });
        clearAllWaveWatermarks();
      } else {
        // 全局 remote/resync（如后端 RecvError::Lagged 下发无 threadId 的 resync）已武装活跃流式会话时，
        // 仅清理非活跃/未武装条目，严禁无参清空并解除流式前缀与 1 秒平滑补出保护。
        this.streamPacerStore.clearAllPacerEntries({ preserveReconnectCatchup: true });
      }
      addTouched(touched, "streamPacer", "threadLive");
      if (tid) {
        this.options.onScheduleSidebarRefresh?.(method);
        if (this.options.onResyncThread) this.options.onResyncThread(tid);
        else this.threadLiveStore.getState().markThreadStale(tid);
      } else if (this.options.onResyncAll) this.options.onResyncAll();
      else {
        this.threadLiveStore.getState().markThreadStale(null);
        this.options.onWorkspaceChanged?.();
      }
      return this.result(method, tid, touched, Boolean(tid));
    }
    return null;
  }

  private handleThreadControlEvent(
    method: string,
    threadId: string | null,
    params: Record<string, unknown>,
    touched: Set<TouchedStoreName>,
  ): EventsBridgeDispatchResult | null {
    if (method === "remote/relatedThreadsChanged") {
      // 按 6072e9be6 恢复（LP-0555）：旧位置 assets/harness/features/conversation/conversation-pane.js:2707-2716
      const parentId = threadId ?? asText(params.parentThreadId);
      const closedIds = asArray(params.closedThreadIds).filter((id): id is string => typeof id === "string");
      this.options.onRelatedThreadsChanged?.(parentId, closedIds, params);
      this.options.onScheduleSidebarRefresh?.(method);
      return this.result(method, parentId, touched, true);
    }
    if (method === "thread/deleted" && threadId) {
      // 按 6072e9be6 恢复（LP-0018）：移除实时切片前保留线程快照（含侧边父会话关系），供删除收尾判定手机/Android 侧边退回父会话。
      const previousThread = this.threadLiveStore.getState().byThreadId[threadId]?.thread ?? null;
      const deviceId = this.options.transport?.getDeviceId?.() ?? this.sessionStore.getState().deviceId ?? undefined;
      clearEvictedEditTurns(threadId);
      clearWaveWatermarksForThread(threadId);
      this.clearThreadLiveRuntime(threadId, touched);
      this.receiptStore.getState().purgeThreadState(threadId);
      this.sidebarStore.getState().resolveDeletionOutcome(threadId, { ok: true, deleted: true, threadId, receiptState: "completed" });
      touched.add("sidebar");
      this.options.onThreadDeleted?.(threadId, { deviceId, thread: previousThread });
      this.options.onScheduleSidebarRefresh?.(method);
      return this.result(method, threadId, touched, true);
    }
    if (threadId && this.sidebarStore.getState().isThreadDeleted(threadId)) return this.result(method, threadId, touched, false, true);
    if (method === "claude/history/updated" && threadId) return this.handleClaudeHistory(threadId, params, touched);
    if (method === "remote/requestsChanged" || method === "serverRequest/resolved" || method === "remote/asyncQuestionsChanged") {
      const changed = threadId ? this.applyProtocolRequestsEvent(method, threadId, params, touched) : false;
      // 按 6072e9be6 恢复（LP-0238）：旧位置 assets/harness/features/approvals.js & 13-context-menu-live-store.case.mjs:654
      // 仅当待处理审批/提问内容或归属真实变化时才调度侧栏刷新，避免无审批或重复事件触发冗余侧栏重绘。
      if (changed) this.options.onScheduleSidebarRefresh?.(method);
      return this.result(method, threadId, touched, changed);
    }
    if (method === "thread/queue/changed") {
      if (threadId) {
        const ingestedQueue = this.ingestQueue(threadId, params, true, touched);
        if (this.resolvePendingIfMatched(threadId, [], ingestedQueue)) touched.add("receipt");
        // 按 6072e9be6 恢复（LP-0068）：旧位置 assets/harness/features/session/thread-display.js:130-156；
        // 同步前后台会话队列展示缓存，查看侧边期间后台父会话更新队列后返回即可立即展示。
        const selectedId = this.sessionStore.getState().selectedThreadId ?? null;
        if (threadId === selectedId && Array.isArray(params.queuedMessages)) {
          rememberThreadDisplay({ id: threadId, queuedMessages: params.queuedMessages });
        } else if (Array.isArray(params.queuedMessages) && threadDisplays.has(threadDisplayKey(threadId))) {
          rememberBackgroundThreadDisplay({ method: "thread/queue/changed" }, { ...params, threadId });
          const afterBg = threadDisplays.get(threadDisplayKey(threadId)) as { readonly queuedMessages?: unknown } | undefined;
          if (afterBg && afterBg.queuedMessages !== params.queuedMessages) {
            rememberThreadDisplay({ id: threadId, queuedMessages: params.queuedMessages });
          }
        }
        notifyThreadDisplayCacheRevision();
      }
      return this.result(method, threadId, touched);
    }
    if ((method === "thread/goal/updated" || method === "thread/goal/cleared") && threadId) {
      // 按 6072e9be6 恢复（LP-0068）：旧位置 assets/harness/features/session/thread-display.js:130-156 & 08-reconnect-side-drafts.case.mjs:5431-5460；
      // 同步目标实时更新至 liveStore（已加载会话）与前后台展示缓存，查看侧边期间父会话目标变化切回即生效。
      const nextGoal = method === "thread/goal/cleared" ? null : (params.goal ?? null);
      const selectedId = this.sessionStore.getState().selectedThreadId ?? null;
      if (threadId === selectedId || this.threadLiveStore.getState().byThreadId[threadId]?.thread) {
        if (this.threadLiveStore.getState().ingestThreadMeta(threadId, { goal: nextGoal, updatedAt: this.now() })) {
          touched.add("threadLive");
        }
      }
      if (threadId === selectedId) {
        rememberThreadDisplay({ id: threadId, goal: nextGoal });
      } else if (threadDisplays.has(threadDisplayKey(threadId))) {
        rememberBackgroundThreadDisplay({ method }, { ...params, threadId, goal: nextGoal });
        const afterBg = threadDisplays.get(threadDisplayKey(threadId)) as { readonly goal?: unknown } | undefined;
        if (afterBg && afterBg.goal !== nextGoal) {
          rememberThreadDisplay({ id: threadId, goal: nextGoal });
        }
      }
      notifyThreadDisplayCacheRevision();
      return this.result(method, threadId, touched);
    }
    if (method === "thread/editProgress" && threadId) {
      // 按 6072e9be6 恢复（LP-0626）：旧位置 assets/harness/features/conversation/events.js:569-571
      this.options.onMessageEditProgress?.(threadId, asString(params.stage) ?? "");
      return this.result(method, threadId, touched);
    }
    if (method === "remote/threadReverted" && threadId) {
      const activeEdit = this.findInFlightEditForThread(threadId);
      const localEditInFlight = activeEdit !== null;
      const echo = consumeLocalEditRevertEcho(threadId, {
        inFlight: localEditInFlight,
        clientUserMessageId: activeEdit?.clientMessageId ?? null,
      });
      if (echo?.matched || this.options.shouldAbsorbThreadRevert?.(threadId, params) === true) {
        // 按 6072e9be6 恢复（LP-0106）：旧位置 assets/harness/features/conversation/history.js:1207-1211
        // 本次本地编辑的 remote/threadReverted 回声晚于确认到达时，一次性消费凭证不触发清屏，仅静默补读保持元数据对齐。
        if (echo?.matched && !echo.inFlight) {
          (this.options.onAbsorbedThreadRevertReload ?? this.options.onResyncThread)?.(threadId);
        }
        return this.result(method, threadId, touched);
      }
      clearEvictedEditTurns(threadId);
      clearWaveWatermarksForThread(threadId);
      this.clearThreadLiveRuntime(threadId, touched);
      const threadTargetKey = buildReceiptTargetKey({ threadId });
      for (const ownerKey of this.resolvePendingOwnersForThread(threadId)) {
        this.receiptStore.getState().clearPendingForTarget(ownerKey, threadTargetKey);
      }
      this.receiptStore.getState().discardDeferredErrorsForThread(threadId);
      this.options.onThreadReverted?.(threadId, params);
      return this.result(method, threadId, touched);
    }
    return null;
  }

  private applyProtocolRequestsEvent(method: string, threadId: string, params: Record<string, unknown>, touched: Set<TouchedStoreName>): boolean {
    const authEpoch = this.options.transport?.getAuthEpoch?.();
    const store = this.receiptStore.getState();
    let changed = false;

    if (method === "serverRequest/resolved" && params.requestId !== undefined) {
      const requestId = params.requestId as string | number;
      // 按 6072e9be6 恢复（LP-0227）：旧位置 assets/harness/features/approval-requests.js:164-195
      // 未打开线程（resolveOwners 为空、requests===null）同样零崩溃记录 completedIds 并递增 generation，同时同步清理已挂载 owner。
      if (store.recordResolvedRequest(threadId, requestId, authEpoch)) {
        touched.add("receipt");
        changed = true;
      }
      for (const ownerKey of this.resolveOwners(threadId)) {
        if (store.resolveRequest(ownerKey, requestId, { threadId, authEpoch })) {
          touched.add("receipt");
        }
      }
    } else if (Array.isArray(params.requests)) {
      const partition = method === "remote/asyncQuestionsChanged" ? ("async" as const) : ("blocking" as const);
      for (const ownerKey of this.resolveOwners(threadId)) {
        if (
          store.ingestProtocolRequests(ownerKey, params.requests as RawProtocolRequest[], {
            partition,
            threadId,
            requestsEpoch: asString(params.requestsEpoch) ?? null,
            requestsRevision: asOptionalNumber(params.requestsRevision) ?? null,
            authEpoch,
          })
        ) {
          touched.add("receipt");
          changed = true;
        }
      }
    }

    const applyRequestsToTarget = (prevRequests: readonly RawProtocolRequest[] | undefined): readonly RawProtocolRequest[] | null => {
      const current = Array.isArray(prevRequests) ? [...prevRequests] : [];
      let next: RawProtocolRequest[];
      if (method === "serverRequest/resolved" && params.requestId !== undefined) {
        const targetId = String(params.requestId).trim();
        next = current.filter(req => String(req?.id ?? "").trim() !== targetId);
      } else if (Array.isArray(params.requests)) {
        const holder = { requests: current };
        const partition = method === "remote/asyncQuestionsChanged" ? "async" : "blocking";
        replaceApprovalRequests(holder, params.requests as RawProtocolRequest[], partition);
        next = holder.requests as RawProtocolRequest[];
      } else {
        return null;
      }
      const prevSig = JSON.stringify(current.map(r => [r?.id, r?.method]));
      const nextSig = JSON.stringify(next.map(r => [r?.id, r?.method]));
      return prevSig === nextSig ? null : next;
    };

    // 同步更新 liveStore 已加载线程的 thread.requests，保证主/侧面板读取一致
    let latestRequests: readonly RawProtocolRequest[] | null = null;
    const liveSlice = this.threadLiveStore.getState().byThreadId[threadId];
    if (liveSlice?.thread) {
      const nextLiveReqs = applyRequestsToTarget((liveSlice.thread as { readonly requests?: readonly RawProtocolRequest[] }).requests);
      if (nextLiveReqs) {
        latestRequests = nextLiveReqs;
        this.threadLiveStore.getState().ingestThreadMeta(threadId, { requests: nextLiveReqs, updatedAt: this.now() });
        touched.add("threadLive");
        changed = true;
      }
    }

    // 用户要求未打开的主会话同样提醒；更新同一授权下最近、置顶和项目中的同一会话，不新增角标计数。（LP-0233 按 6072e9be6 恢复：旧位置 assets/harness/features/approval-requests.js:36-44）
    const sidebarUpdated = patchSidebarSummary(this.sessionStore, this.sidebarStore, threadId, item => {
      const extended = item as SidebarThreadSummary & {
        readonly requests?: readonly RawProtocolRequest[];
        readonly priority?: Readonly<Record<string, unknown>> | null;
      };
      const nextReqs = applyRequestsToTarget(extended.requests);
      if (!nextReqs) return null;
      if (latestRequests === null) latestRequests = nextReqs;
      const prevPriority = extended.priority && typeof extended.priority === "object" ? extended.priority : null;
      let nextPriority = prevPriority;
      if (nextReqs.length === 0 && prevPriority?.attentionState === "waiting") {
        nextPriority = {
          ...prevPriority,
          attentionState: prevPriority.active === true ? "active" : item.hasUnreadTurn === true ? "unread" : "idle",
        };
      } else if (prevPriority && Object.hasOwn(prevPriority, "attentionState")) {
        const { attentionState: _staleAttention, ...restPriority } = prevPriority;
        nextPriority = restPriority;
      }
      return {
        ...item,
        requests: nextReqs,
        ...(nextPriority !== prevPriority ? { priority: nextPriority } : {}),
      } as SidebarThreadSummary;
    });
    if (sidebarUpdated) {
      addTouched(touched, "session", "sidebar");
      changed = true;
    }

    if (changed) {
      const fallbackRequests =
        latestRequests ??
        (Array.isArray(params.requests)
          ? (params.requests as RawProtocolRequest[])
          : ((this.threadLiveStore.getState().byThreadId[threadId]?.thread as { readonly requests?: readonly RawProtocolRequest[] } | undefined)?.requests ??
            []));
      const threadBackend = this.threadLiveStore.getState().byThreadId[threadId]?.thread?.backend;
      const isAntigravity = threadBackend === "antigravity" || Boolean(antigravityThreadId(threadId)) || threadId.startsWith("antigravity-");
      this.options.onRequestsChanged?.(threadId, fallbackRequests, { method, isAntigravity });
    }

    return changed;
  }

  private findInFlightEditForThread(threadId: string): {
    readonly ownerKey: ReceiptOwnerKey | null;
    readonly receiptId: string | null;
    readonly clientMessageId: string | null;
    readonly turnId: string | null;
    readonly messageId: string | null;
    readonly hasReceipt: boolean;
  } | null {
    const activeEdit = this.options.getActiveMessageEdit?.();
    const activeEditForThread = activeEdit?.threadId === threadId ? activeEdit : null;
    const threadTargetKey = buildReceiptTargetKey({ threadId });
    for (const ownerKey of this.resolvePendingOwnersForThread(threadId)) {
      const pending = this.receiptStore.getState().getPendingForTarget(ownerKey, threadTargetKey);
      if (pending && pending.action === "editMessage" && pending.threadId === threadId) {
        const clientMessageId = pending.clientMessageId || pending.editPayload?.clientUserMessageId || activeEditForThread?.clientUserMessageId || null;
        const turnId = pending.editPayload?.turnId || activeEditForThread?.turnId || null;
        const messageId = pending.editPayload?.messageId || activeEditForThread?.messageId || null;
        return { ownerKey, receiptId: pending.receiptId ?? null, clientMessageId, turnId, messageId, hasReceipt: true };
      }
    }
    if (activeEditForThread?.submitting) {
      return {
        ownerKey: null,
        receiptId: null,
        clientMessageId: typeof activeEditForThread.clientUserMessageId === "string" ? activeEditForThread.clientUserMessageId : null,
        turnId: typeof activeEditForThread.turnId === "string" ? activeEditForThread.turnId : null,
        messageId: typeof activeEditForThread.messageId === "string" ? activeEditForThread.messageId : null,
        hasReceipt: false,
      };
    }
    return null;
  }

  private acknowledgeOwnersNativeTurns(
    threadId: string,
    turns: readonly ThreadTurnRecord[],
    touched: Set<TouchedStoreName>,
    knownTurnIds?: readonly string[],
  ): void {
    if (turns.length === 0) return;
    const slice = this.threadLiveStore.getState().byThreadId[threadId];
    const effectiveKnown = knownTurnIds ?? slice?.order ?? undefined;
    for (const ownerKey of this.resolveOwners(threadId)) {
      if (
        this.receiptStore.getState().acknowledgeNativeTurns(ownerKey, turns, {
          threadId,
          knownTurnIds: effectiveKnown,
          hasOlder: slice?.hasOlder === true,
        })
      ) {
        touched.add("receipt");
      }
    }
  }

  private exitDetachedWindowOnEditRewind(threadId: string, nowMs: number, touched: Set<TouchedStoreName>): void {
    const slice = this.threadLiveStore.getState().byThreadId[threadId];
    if (slice?.windowMode === "detached") {
      if (
        this.threadLiveStore.getState().setWindowMode(threadId, {
          windowMode: "live_tail",
          anchorTurnId: null,
          anchorTurnSeq: null,
          hasNewer: false,
          olderCursor: slice.olderCursor,
          hasOlder: slice.hasOlder,
          updatedAt: nowMs,
        })
      ) {
        touched.add("threadLive");
      }
    }
    if (clearProtocolStreamPacerForThread(threadId, this.streamPacerStore, { force: true }) > 0) {
      addTouched(touched, "streamPacer");
    }
  }

  private purgeOwnersEvictedBranch(
    threadId: string,
    evictedTurns: readonly ThreadTurnRecord[],
    extraIds: readonly (string | null | undefined)[],
    clearAllForThread: boolean,
    touched: Set<TouchedStoreName>,
  ): void {
    const { turnIds, messageIdentities } = collectEvictedBranchIdentities(evictedTurns, extraIds);
    for (const ownerKey of this.resolveOwners(threadId)) {
      if (
        this.receiptStore.getState().removeConfirmedMessagesForBranch(ownerKey, {
          threadId,
          evictedTurnIds: turnIds,
          messageIdentities,
          clearAllForThread,
        }) > 0
      ) {
        touched.add("receipt");
      }
    }
  }

  private handleClaudeHistory(threadId: string, params: Record<string, unknown>, touched: Set<TouchedStoreName>): EventsBridgeDispatchResult {
    const threadObj = asRecord(params.thread);
    const rawTurns = asArray<ThreadTurnRecord>(params.turns);
    const rawTurnIds = Array.isArray(params.turnIds) ? params.turnIds.filter((id): id is string => typeof id === "string" && id.length > 0) : undefined;
    // 用户要求（2026-12-03）：Claude 权威快照已携带本次编辑确认的新消息时，立即在同一帧内原位退出编辑态、清理旧分支并接替正文：
    // 1) 未带回本次编辑确认的新消息时，暂不写入 liveStore 或刷新主面板，保住行内编辑框与分阶段进度；
    // 2) 带回确认新消息时，先退出编辑态并在共享 liveStore 上裁剪旧分支，再经单源路径合并与同帧渲染。（LP-0106 按 6072e9be6 恢复）
    const activeEdit = this.findInFlightEditForThread(threadId);
    let confirmedClaudeEditHandoff: {
      readonly editedTurnId: string | null;
      readonly editedMessageId: string | null;
      readonly clientMessageId: string;
      readonly confirmedTurnId: string;
    } | null = null;
    if (activeEdit) {
      const confirmedEditTurn = activeEdit.clientMessageId
        ? (rawTurns.find(turn => Boolean(acceptedSendItem(turn?.items || [], activeEdit.clientMessageId))) ?? null)
        : null;
      if (!confirmedEditTurn) {
        if (activeEdit.turnId) {
          const snapshotIds = rawTurnIds ?? rawTurns.map(t => t?.id).filter((id): id is string => typeof id === "string" && id.length > 0);
          if (!snapshotIds.includes(activeEdit.turnId)) {
            noteLocalEditReverted(threadId, activeEdit.clientMessageId);
          }
        }
        this.options.onScheduleSidebarRefresh?.("claude/history/updated");
        return this.result("claude/history/updated", threadId, touched, true);
      }
      // 同步清空 React 行内编辑态（单源真源）并取消挂起轮询，防止清 pending + 替换 turns 后缺失检测误报。
      this.options.onCancelMessageEdit?.(threadId);
      if (activeEdit.clientMessageId) {
        markMessageEditApplied(threadId, activeEdit.clientMessageId);
        settleLocalEditRevertAfterApply(threadId, activeEdit.clientMessageId);
        confirmedClaudeEditHandoff = {
          editedTurnId: activeEdit.turnId,
          editedMessageId: activeEdit.messageId,
          clientMessageId: activeEdit.clientMessageId,
          confirmedTurnId: confirmedEditTurn.id,
        };
      }
      this.options.onFollowMessagesChange?.(threadId, true);
      if (activeEdit.ownerKey && activeEdit.clientMessageId) {
        this.receiptStore.getState().clearPending(activeEdit.ownerKey, activeEdit.clientMessageId);
        touched.add("receipt");
        this.options.onEditMessageSettledByStream?.({
          threadId,
          receiptId: activeEdit.receiptId,
          clientMessageId: activeEdit.clientMessageId,
        });
      }
      if (activeEdit.hasReceipt && activeEdit.clientMessageId) {
        this.options.onWakeEditReceipt?.(threadId, activeEdit.clientMessageId);
      }
    }
    const turns = rawTurns.filter(turn => !isTurnEvictedByEdit(threadId, turn));
    const turnIds = rawTurnIds ? rawTurnIds.filter(id => !isTurnIdEvictedByEdit(threadId, id)) : rawTurnIds;
    if (threadObj.id === threadId) {
      const { queuedMessages, queuedEdits, queueEpoch, queueRevision, ...meta } = threadObj;
      const nowMs = this.now();
      const prevUsage = this.threadLiveStore.getState().byThreadId[threadId]?.thread?.tokenUsage;
      const hasValidUsage =
        Object.hasOwn(threadObj, "tokenUsage") &&
        (threadObj.tokenUsage === null || (typeof threadObj.tokenUsage === "object" && !Array.isArray(threadObj.tokenUsage)));
      const usageUpdated = hasValidUsage && !Object.is(prevUsage, threadObj.tokenUsage);
      if (
        this.threadLiveStore.getState().ingestThreadMeta(threadId, {
          ...(meta as Partial<ThreadRecordLike>),
          ...(usageUpdated ? { bumpTokenUsageVersion: true } : {}),
          updatedAt: nowMs,
        })
      ) {
        touched.add("threadLive");
      }
      if (usageUpdated) {
        this.syncTokenUsageDisplay(threadId, this.getSelectedId(), threadObj.tokenUsage);
      }
      if (threadObj.status !== undefined || typeof threadObj.externalWriter === "boolean") {
        if (
          this.threadLiveStore.getState().ingestStatus(threadId, {
            ...(threadObj.status !== undefined ? { status: threadObj.status as ThreadStatusValue } : {}),
            ...(typeof threadObj.externalWriter === "boolean" ? { externalWriter: threadObj.externalWriter } : {}),
            updatedAt: nowMs,
          })
        ) {
          touched.add("threadLive");
        }
        const statusType = normalizeThreadStatusType(threadObj.status as ThreadStatusValue);
        const hasInProgressTurn = turns.some(t => t?.status === "inProgress");
        if (threadObj.status !== undefined && !ACTIVE_STATUS_SET.has(statusType) && !hasInProgressTurn) {
          const authEpoch = this.options.transport?.getAuthEpoch?.();
          const threadTargetKey = buildReceiptTargetKey({ threadId });
          for (const ownerKey of this.resolveOwners(threadId)) {
            this.receiptStore.getState().setActivity(ownerKey, { stopping: false, activeTurnId: null }, authEpoch, threadTargetKey);
          }
          touched.add("receipt");
        }
      }
      if (typeof threadObj.title === "string" && threadObj.title.trim()) {
        if (patchSidebarSummary(this.sessionStore, this.sidebarStore, threadId, item => ({ ...item, title: threadObj.title as string }))) {
          addTouched(touched, "session", "sidebar");
        }
      }
      if (Array.isArray(queuedMessages) || (typeof queueEpoch === "string" && typeof queueRevision === "number")) {
        this.ingestQueue(threadId, { queuedMessages, queuedEdits, queueEpoch, queueRevision }, false, touched);
      }
      if (Array.isArray(threadObj.requests)) {
        const authEpoch = this.options.transport?.getAuthEpoch?.();
        const reqMeta = {
          partition: "all" as const,
          threadId,
          requestsEpoch: asString(threadObj.requestsEpoch) ?? null,
          requestsRevision: asOptionalNumber(threadObj.requestsRevision) ?? null,
          authEpoch,
        };
        for (const ownerKey of this.resolveOwners(threadId)) {
          if (this.receiptStore.getState().ingestProtocolRequests(ownerKey, threadObj.requests as RawProtocolRequest[], reqMeta)) {
            touched.add("receipt");
          }
        }
      }
    }
    const isMetadataOnly = params.metadataOnly === true;
    const existingSlice = this.threadLiveStore.getState().byThreadId[threadId];
    const existingTurns = existingSlice?.turns ?? [];
    const existingById = new Map(existingTurns.map(turn => [turn.id, turn]));
    // 复核 R1 修复：对同轮同代次的进行中快照保留本地经 item/updated 已推进的未完成流式正文，防止滞后快照截断或抹除刚上屏文字。
    const turnsToApply: readonly ThreadTurnRecord[] = orderClaudeIncomingTurns(turns, turnIds).map(turn =>
      mergeClaudeIncomingTurnWithExisting(existingById.get(turn.id), turn),
    );
    const sessionPlanPatch = Array.isArray(params.sessionPlan) ? { sessionPlan: params.sessionPlan as readonly unknown[] } : {};
    const staleNativeTurnIds = !isMetadataOnly ? computeStaleClaudeTurnIds(threadId, existingTurns, turnsToApply, turnIds) : [];
    const hasAuthoritativeMetaPatch = !isMetadataOnly && (turnIds !== undefined || Array.isArray(params.sessionPlan));
    if (turnsToApply.length > 0 || staleNativeTurnIds.length > 0 || hasAuthoritativeMetaPatch || confirmedClaudeEditHandoff !== null) {
      if (confirmedClaudeEditHandoff) {
        const authoritativeIds = new Set(turnIds ?? turnsToApply.map(t => t.id));
        const cutIndex = confirmedClaudeEditHandoff.editedTurnId ? existingTurns.findIndex(t => t.id === confirmedClaudeEditHandoff.editedTurnId) : -1;
        const evictedSlice = cutIndex >= 0 ? existingTurns.slice(cutIndex) : existingTurns.filter(t => !authoritativeIds.has(t.id));
        recordEvictedEditTurns(threadId, [...evictedSlice, confirmedClaudeEditHandoff.editedTurnId], confirmedClaudeEditHandoff.confirmedTurnId);
        clearWaveWatermarksForThread(threadId);
        this.purgeOwnersEvictedBranch(
          threadId,
          evictedSlice,
          [confirmedClaudeEditHandoff.editedTurnId, confirmedClaudeEditHandoff.editedMessageId],
          cutIndex === 0 && !existingSlice?.hasOlder,
          touched,
        );
        const preservedPrefix =
          cutIndex >= 0
            ? existingTurns.slice(0, cutIndex).filter(t => !isVirtualSentTurn(t) && !turnsToApply.some(inc => inc.id === t.id))
            : existingTurns.filter(t => !isVirtualSentTurn(t) && authoritativeIds.has(t.id) && !turnsToApply.some(inc => inc.id === t.id));
        const nextTurns = [...preservedPrefix, ...turnsToApply];
        const nextOrder = turnIds ?? nextTurns.map(t => t.id);
        const handoffNowMs = this.now();
        this.exitDetachedWindowOnEditRewind(threadId, handoffNowMs, touched);
        if (
          this.threadLiveStore.getState().ingestTurnsPatch(threadId, {
            mode: "replace",
            turns: nextTurns,
            order: nextOrder,
            touchFields: ["$session:claudeOrder"],
            ...sessionPlanPatch,
            fromLiveTail: true,
            metadataOnly: isMetadataOnly,
            updatedAt: this.now(),
          })
        ) {
          touched.add("threadLive");
        }
      } else {
        // 对齐 live-ingest.ts:335-346 与 LP-0293：
        // 1) 全量识别 sentMessageIdentities 及 _nativeUserId，移除已被原生轮次接替的 remote-confirmed-turn:* 合成轮；
        // 2) 同步剔除不在权威 turnIds 内（已回退或 _nativeUserId 晋升为 clientId）的陈旧原生轮，杜绝新旧 ID 双气泡与旧轮滞留。
        const incomingUserIdentities = collectIncomingNativeUserIdentities(turnsToApply);
        const hasSupersededSyntheticTurn =
          incomingUserIdentities.size > 0 && existingTurns.some(turn => syntheticTurnSupersededByIdentities(turn, incomingUserIdentities));
        let patchMode: "replace" | "upsert" = "upsert";
        let patchTurns: readonly ThreadTurnRecord[] = turnsToApply;
        let removeTurnIds: readonly string[] | undefined = staleNativeTurnIds.length > 0 ? staleNativeTurnIds : undefined;
        if (hasSupersededSyntheticTurn) {
          const staleSet = new Set(staleNativeTurnIds);
          const incomingById = new Map(turnsToApply.map(t => [t.id, t]));
          const filteredExisting = existingTurns.filter(turn => {
            if (staleSet.has(turn.id)) return false;
            if (syntheticTurnSupersededByIdentities(turn, incomingUserIdentities)) return false;
            return !incomingById.has(turn.id);
          });
          patchMode = "replace";
          patchTurns = orderClaudeIncomingTurns([...filteredExisting, ...turnsToApply], turnIds);
          removeTurnIds = undefined;
        }
        if (
          this.threadLiveStore.getState().ingestTurnsPatch(threadId, {
            mode: patchMode,
            turns: patchTurns,
            ...(removeTurnIds ? { removeTurnIds } : {}),
            ...(turnIds ? { order: turnIds, touchFields: ["$session:claudeOrder"] } : {}),
            ...sessionPlanPatch,
            fromLiveTail: true,
            metadataOnly: isMetadataOnly,
            updatedAt: this.now(),
          })
        ) {
          touched.add("threadLive");
        }
      }
      if (turnsToApply.length > 0) {
        for (const t of turnsToApply) {
          this.syncQueuedMessagesWithIncomingUsers(threadId, t.id, asArray<ThreadTurnItem>(t.items), touched);
        }
        this.acknowledgeOwnersNativeTurns(threadId, turnsToApply, touched, turnIds);
        if (
          this.resolvePendingIfMatched(
            threadId,
            turnsToApply.flatMap(t => asArray<ThreadTurnItem>(t.items)),
          )
        ) {
          touched.add("receipt");
        }
      }
    }
    this.options.onScheduleSidebarRefresh?.("claude/history/updated");
    this.options.onLiveTurnActivity?.(threadId);
    return this.result("claude/history/updated", threadId, touched, true);
  }

  private syncTokenUsageDisplay(targetThreadId: string, selectedId: string | null, rawUsage: unknown): void {
    if (targetThreadId === selectedId) {
      const display = currentThreadDisplay();
      const curThread = this.threadLiveStore.getState().byThreadId[targetThreadId]?.thread;
      rememberThreadDisplay(
        { ...(display && display.id === targetThreadId ? display : {}), id: targetThreadId, tokenUsage: rawUsage },
        { persist: Boolean(curThread || display?.model) },
      );
      this.options.onContextUsageUpdated?.(targetThreadId, rawUsage);
      this.options.onTokenUsageComposerUpdated?.(targetThreadId);
    } else {
      rememberBackgroundThreadDisplay({ method: "thread/tokenUsage/updated" }, { threadId: targetThreadId, tokenUsage: rawUsage });
    }
  }

  private applySidebarAndMeta(
    method: string,
    targetThreadId: string,
    params: Record<string, unknown>,
    ctx: {
      readonly scope: string;
      readonly selectedId: string | null;
      readonly isSuppressedRead: boolean;
      readonly suppressHeldRead: boolean;
      readonly statusType: string;
    },
    touched: Set<TouchedStoreName>,
  ): void {
    const patchSummary = (updater: (item: SidebarThreadSummary) => SidebarThreadSummary | null) => {
      if (patchSidebarSummary(this.sessionStore, this.sidebarStore, targetThreadId, updater)) addTouched(touched, "session", "sidebar");
    };
    const patchMeta = (patch: IngestThreadMetaInput) => {
      if (this.threadLiveStore.getState().ingestThreadMeta(targetThreadId, { ...patch, updatedAt: this.now() })) touched.add("threadLive");
    };
    if (method === "remote/sidebarChanged" && params.reason === "unread") {
      if (targetThreadId === ctx.selectedId) this.sidebarStore.getState().holdManualUnread(targetThreadId, ctx.scope);
      patchSummary(item => ({ ...item, hasUnreadTurn: true, unread: true }));
    } else if (method === "remote/sidebarChanged" && params.reason === "read" && !ctx.isSuppressedRead) {
      this.sidebarStore.getState().clearManualUnreadHold(targetThreadId, ctx.scope);
      patchSummary(item => {
        const extended = item as SidebarThreadSummary & { readonly priority?: Readonly<Record<string, unknown>> | null };
        const prevPriority = extended.priority && typeof extended.priority === "object" ? extended.priority : null;
        const nextPriority =
          prevPriority?.attentionState === "unread" ? { ...prevPriority, attentionState: prevPriority.active === true ? "active" : "idle" } : prevPriority;
        return { ...item, hasUnreadTurn: false, unread: false, ...(nextPriority !== prevPriority ? { priority: nextPriority } : {}) } as SidebarThreadSummary;
      });
    } else if ((method === "thread/readState/updated" || method === "thread/readState/changed") && !ctx.suppressHeldRead) {
      const readState = asRecord(params.readState);
      // 对齐基线 live-ingest.js:500 与 list-state.ts:540：缺失 firstUnread 字段时跳过，避免 undefined !== null 误标未读。
      if (Object.hasOwn(readState, "firstUnread")) {
        const unread = readState.firstUnread != null;
        // 按 6072e9be6 恢复（LP-0024 / LP-0035）：其他端已读事件同步更新 liveStore 与外层侧边标签，并同步收敛旧 priority.attentionState。
        const livePriority = asRecord(this.threadLiveStore.getState().byThreadId[targetThreadId]?.thread?.priority);
        const nextLivePriority =
          !unread && livePriority.attentionState === "unread"
            ? { ...livePriority, attentionState: livePriority.active === true ? "active" : "idle" }
            : undefined;
        patchMeta({
          hasUnreadTurn: unread,
          bumpReadMarkVersion: true,
          ...(nextLivePriority ? { priority: nextLivePriority } : {}),
        });
        patchSummary(item => {
          const extended = item as SidebarThreadSummary & { readonly priority?: Readonly<Record<string, unknown>> | null };
          const prevPriority = extended.priority && typeof extended.priority === "object" ? extended.priority : null;
          const nextPriority =
            !unread && prevPriority?.attentionState === "unread"
              ? { ...prevPriority, attentionState: prevPriority.active === true ? "active" : "idle" }
              : prevPriority;
          return { ...item, hasUnreadTurn: unread, unread, ...(nextPriority !== prevPriority ? { priority: nextPriority } : {}) } as SidebarThreadSummary;
        });
        this.options.onSideThreadUnreadChanged?.(targetThreadId, unread, "read-state");
      }
    } else if (method === "thread/tokenUsage/updated" && Object.hasOwn(params, "tokenUsage")) {
      // 用量事件可以不带 turnId，也可以明确清空；不能等到下一次打开会话才读取。
      // 按 6072e9be6 恢复（LP-0199 / LP-0315）：旧位置 assets/harness/features/conversation/session-reader.js:2367、history.js:1047-1050、thread-display.js:155；
      // 仅接收 null 或普通对象载荷，拒绝非法原始值与数组；同步更新 liveStore 与前后台展示缓存，并先即时刷新上下文环再通知 composer。
      const rawUsage = params.tokenUsage;
      const validUsage = rawUsage === null || (typeof rawUsage === "object" && !Array.isArray(rawUsage));
      if (!validUsage) return;
      if (
        this.threadLiveStore.getState().ingestThreadMeta(targetThreadId, {
          tokenUsage: rawUsage,
          bumpTokenUsageVersion: true,
          updatedAt: this.now(),
        })
      ) {
        touched.add("threadLive");
      }
      this.syncTokenUsageDisplay(targetThreadId, ctx.selectedId, rawUsage);
    } else if (method === "thread/name/updated" && (typeof params.name === "string" || typeof params.title === "string")) {
      const nextTitle = typeof params.name === "string" ? params.name : (params.title as string);
      patchMeta({ title: nextTitle });
      patchSummary(item => ({ ...item, title: nextTitle }));
      this.options.onThreadNameUpdated?.(targetThreadId, nextTitle);
    } else if (method === "thread/settings/updated") {
      // 按 6072e9be6 恢复（LP-0578）与 AC-R2-11 补全：
      // 统一经 applyThreadSettingsUpdate 执行 permissionRevision 单调保护、透传 model/reasoningEffort 并联动更新 nativeCapabilities 与 capabilities；
      // 同时同步更新已存在的 threadDisplays 与 readCache("thread", id) 缓存快照，不对未加载/已驱逐后台会话向 liveStore 写入空壳。
      const existingLiveThread = this.threadLiveStore.getState().byThreadId[targetThreadId]?.thread;
      const isSelected = targetThreadId === ctx.selectedId;
      if (existingLiveThread || isSelected) {
        const currentThread = existingLiveThread ?? { id: targetThreadId };
        const updated = applyThreadSettingsUpdate(currentThread, params) as Record<string, unknown>;
        patchMeta(
          compactRecord({
            fastMode: updated.fastMode,
            permissionMode: updated.permissionMode,
            permissionRevision: updated.permissionRevision,
            nativeSettings: updated.nativeSettings,
            model: updated.model,
            reasoningEffort: updated.reasoningEffort,
            nativeCapabilities: updated.nativeCapabilities,
            capabilities: updated.capabilities,
          }) as Partial<ThreadRecordLike>,
        );
        void syncThreadSettingsDisplayCache(targetThreadId, params, { isSelected, liveThread: existingLiveThread ? updated : null });
      } else {
        void syncThreadSettingsDisplayCache(targetThreadId, params);
      }
      notifyThreadDisplayCacheRevision();
    } else if (method === "remote/sideIdleReleased") {
      // 按 6072e9be6 恢复（LP-0162）：旧位置 assets/harness/features/conversation/session-model.js:430 & scripts/conversation-pane-dom.test.mjs:697
      // 统一经 applySideIdleReleasedToThread 分流：持久侧边（ephemeral === false）保持可写，仅标 notLoaded+stale；临时侧边才切入只读过期终态。
      const currentThread = this.threadLiveStore.getState().byThreadId[targetThreadId]?.thread ?? { id: targetThreadId };
      const outcome = applySideIdleReleasedToThread(currentThread, params) as {
        readonly ephemeral: boolean;
        readonly expired: boolean;
      };
      if (!outcome.expired) {
        if (
          this.threadLiveStore.getState().ingestThreadMeta(targetThreadId, {
            ephemeral: false,
            status: { type: "notLoaded" },
            syncState: "stale",
            updatedAt: this.now(),
          })
        ) {
          touched.add("threadLive");
        }
        if (this.threadLiveStore.getState().ingestStatus(targetThreadId, { status: { type: "notLoaded" }, updatedAt: this.now() })) {
          touched.add("threadLive");
        }
      } else {
        if (
          this.threadLiveStore.getState().ingestThreadMeta(targetThreadId, {
            ephemeral: true,
            sideIdleReleased: true,
            sideThreadExpired: true,
            status: { type: "idle" },
            hasUnreadTurn: false,
            requests: [],
            priority: null,
            passiveActiveTurnId: null,
            passiveStartedAtMs: null,
            syncState: "stale",
            updatedAt: this.now(),
          })
        ) {
          touched.add("threadLive");
        }
        if (this.threadLiveStore.getState().ingestStatus(targetThreadId, { status: { type: "idle" }, updatedAt: this.now() })) {
          touched.add("threadLive");
        }
        patchSummary(item => ({ ...item, hasUnreadTurn: false, unread: false }));
      }
      this.options.onSideIdleReleased?.(targetThreadId, { ephemeral: outcome.ephemeral, expired: outcome.expired });
    } else if (method === "thread/status/changed") {
      const currentSlice = this.threadLiveStore.getState().byThreadId[targetThreadId];
      const isDetached = currentSlice?.windowMode === "detached";
      const isVisible = this.isVisibleThread(targetThreadId, ctx.selectedId);
      const becomingIdle = IDLE_SETTLED_STATUS_SET.has(ctx.statusType);
      const passiveSettled = becomingIdle && params.passiveSettled === true;
      const unread = passiveSettled && (isDetached || !isVisible || !(this.options.isFollowingMessages?.(targetThreadId) ?? true) || this.isHidden());
      const nextStatus = (params.status ?? null) as ThreadStatusValue;
      if (this.threadLiveStore.getState().ingestStatus(targetThreadId, { status: nextStatus, updatedAt: this.now() })) touched.add("threadLive");
      // 对齐基线 live-ingest.ts:547-576：统一将 status / priority / passiveActiveTurnId / backgroundTaskItems 同步到 slice.thread，
      // 消除 slice.status 与 slice.thread 状态分裂导致侧边标签/菜单与输入区停止按钮出现互斥冲突。
      const hasPassiveField = Object.hasOwn(params, "passiveActiveTurnId");
      const passiveActiveTurnId = hasPassiveField
        ? typeof params.passiveActiveTurnId === "string" && params.passiveActiveTurnId
          ? params.passiveActiveTurnId
          : null
        : becomingIdle
          ? null
          : undefined;
      const passiveStartedAtMs = hasPassiveField
        ? typeof params.passiveStartedAtMs === "number" && Number.isFinite(params.passiveStartedAtMs)
          ? params.passiveStartedAtMs
          : null
        : becomingIdle
          ? null
          : undefined;
      const isActiveStatus = ACTIVE_STATUS_SET.has(ctx.statusType);
      const enteringActive = isActiveStatus || Boolean(passiveActiveTurnId);
      const validSidebarStatus = VALID_SIDEBAR_STATUS_TYPES.has(ctx.statusType);
      // 阶段 0.6-7（AGY P11）：会话进入空闲终态时若本地仍有任意未结束轮次，标 stale 强制补拉历史收敛，防止停止按钮常亮。
      const hasUnfinishedLocalTurnOnIdle =
        becomingIdle &&
        !passiveActiveTurnId &&
        Boolean(currentSlice?.turns.some(t => !isVirtualSentTurn(t) && ACTIVE_STATUS_SET.has(normalizeThreadStatusType(t?.status))));
      if (
        currentSlice?.thread ||
        hasPassiveField ||
        enteringActive ||
        Array.isArray(params.backgroundTaskItems) ||
        passiveSettled ||
        hasUnfinishedLocalTurnOnIdle
      ) {
        const prevThreadPriority = asRecord(currentSlice?.thread?.priority);
        const { attentionState: _staleThreadAttention, ...restThreadPriority } = prevThreadPriority;
        patchMeta({
          status: nextStatus,
          ...(passiveActiveTurnId !== undefined ? { passiveActiveTurnId, passiveStartedAtMs } : {}),
          ...(enteringActive ? { messageEditReady: false, editableMessage: null } : {}),
          ...(Array.isArray(params.backgroundTaskItems)
            ? {
                backgroundTaskItems: params.backgroundTaskItems,
                ...(params.backgroundTaskItems.length === 0 ? { backgroundTasks: null } : {}),
              }
            : {}),
          ...(validSidebarStatus
            ? {
                priority: {
                  ...restThreadPriority,
                  status: params.status,
                  active: isActiveStatus,
                },
              }
            : {}),
          ...(passiveSettled
            ? {
                hasUnreadTurn: unread,
                bumpReadMarkVersion: true,
                ...(!isVisible ? { syncState: "stale" as const } : {}),
              }
            : {}),
          ...(hasUnfinishedLocalTurnOnIdle ? { syncState: "stale" as const } : {}),
        });
      }
      if (enteringActive) {
        this.options.onSideThreadUnreadChanged?.(targetThreadId, false, "status", { running: true });
      }
      if (becomingIdle) {
        const authEpoch = this.options.transport?.getAuthEpoch?.();
        const threadTargetKey = buildReceiptTargetKey({ threadId: targetThreadId });
        for (const ownerKey of this.resolveOwners(targetThreadId)) {
          // 对齐基线 receipt-context.js：空闲状态通知只清理 activeTurnId 与 stopping，不得误清仍在途的前端写操作忙锁 busy。
          this.receiptStore.getState().setActivity(ownerKey, { stopping: false, activeTurnId: null }, authEpoch, threadTargetKey);
        }
        touched.add("receipt");
        if (passiveSettled) {
          // 按 6072e9be6 恢复（LP-0292）：未初始化历史时收到 passiveSettled，登记 pendingPassiveReadThreadId 待历史就绪后补交已读。
          if (!currentSlice || currentSlice.turns.length === 0) {
            setPendingPassiveReadThreadId(targetThreadId);
          }
          if (!unread && !isDetached) this.options.onMarkVisibleThreadRead?.(targetThreadId);
          this.options.onSideThreadUnreadChanged?.(targetThreadId, unread, "status", { running: false });
        }
      }
      // 按 6072e9be6 恢复（LP-0239）：旧位置 assets/harness/features/sidebar/list-state.js:508-538（applySidebarThreadStatus）
      // 去掉旧 priority.attentionState，由 shellModel::resolveSessionStatus 结合 status.activeFlags、requests、active、lastTurnOutcome 重新投影，
      // 保护 Codex waitingOnApproval/waitingOnUserInput 不被硬写成 active，并允许 AGY 被动唤醒隐藏红三角、回 idle 按 lastTurnOutcome 恢复错误态。
      if (validSidebarStatus) {
        const isActive = ACTIVE_STATUS_SET.has(ctx.statusType);
        patchSummary(item => {
          const extended = item as SidebarThreadSummary & { readonly priority?: Readonly<Record<string, unknown>> | null };
          const prevPriority = extended.priority && typeof extended.priority === "object" ? extended.priority : {};
          const { attentionState: _staleAttention, ...restPriority } = prevPriority;
          return {
            ...item,
            status: params.status,
            ...(unread ? { hasUnreadTurn: true, unread: true } : {}),
            ...(Array.isArray(params.backgroundTaskItems)
              ? {
                  backgroundTaskItems: params.backgroundTaskItems,
                  ...(params.backgroundTaskItems.length === 0 ? { backgroundTasks: undefined } : {}),
                }
              : {}),
            priority: {
              ...restPriority,
              status: params.status,
              active: isActive,
            },
          } as SidebarThreadSummary;
        });
      }
    }
  }

  private applySidebarOutcomeProjection(threadId: string, turn: Record<string, unknown>, unread: boolean, touched: Set<TouchedStoreName>): void {
    // 按 6072e9be6 恢复（LP-0734）：旧位置 assets/harness/features/sidebar/list-state.js:432-460（applySidebarThreadOutcome）
    // 经 normalizeTurnOutcome 即时区分执行失败/触发流量限制/中断，并确保展示层只得到一个互斥状态。
    const next = normalizeTurnOutcome(turn) as {
      readonly turnId: string | null;
      readonly status: string;
      readonly kind: string;
      readonly error: unknown;
      readonly completedAtMs?: number;
    };
    this.threadLiveStore.getState().ingestThreadMeta(threadId, { lastTurnOutcome: next, updatedAt: this.now() });
    touched.add("threadLive");
    const updated = patchSidebarSummary(this.sessionStore, this.sidebarStore, threadId, item => {
      const extended = item as SidebarThreadSummary & {
        readonly priority?: Readonly<Record<string, unknown>> | null;
        readonly lastTurnOutcome?: unknown;
      };
      const nextStatus = (turn.status ?? item.status) as ThreadStatusValue;
      // 用户要求完成事件先结束执行态，再按阅读位置决定未读态；展示层只能得到一个互斥状态，
      // 避免旧的 priority.active 与本次完成产生的蓝点同时落到同一个会话节点。（LP-0734 按 6072e9be6 恢复）
      const nextUnread = unread && ["completed", "failed", "interrupted"].includes(next.status) ? true : item.hasUnreadTurn === true;
      const failed = next.status === "failed" || ["failed", "rateLimit"].includes(next.kind);
      const prevPriority = extended.priority && typeof extended.priority === "object" ? extended.priority : {};
      const nextPriority = {
        ...prevPriority,
        status: nextStatus,
        active: false,
        attentionState: failed ? "error" : nextUnread ? "unread" : "idle",
      };
      return {
        ...item,
        status: nextStatus,
        lastTurnOutcome: next,
        hasUnreadTurn: nextUnread,
        unread: nextUnread,
        priority: nextPriority,
      } as SidebarThreadSummary;
    });
    if (updated) addTouched(touched, "session", "sidebar");
  }

  private applySidebarStartedProjection(threadId: string, turn: Record<string, unknown>, touched: Set<TouchedStoreName>): void {
    // 按 6072e9be6 恢复（LP-0734）：旧位置 assets/harness/features/sidebar/list-state.js:461-480（applySidebarThreadStarted）
    const turnId = typeof turn.id === "string" && turn.id ? turn.id : null;
    const liveOutcome = this.threadLiveStore.getState().byThreadId[threadId]?.thread?.lastTurnOutcome as
      | { readonly turnId?: string | null; readonly status?: string }
      | null
      | undefined;
    const isStaleLiveReplay = Boolean(
      turnId && liveOutcome?.turnId === turnId && typeof liveOutcome.status === "string" && ["completed", "failed", "interrupted"].includes(liveOutcome.status),
    );
    if (!isStaleLiveReplay && liveOutcome != null) {
      this.threadLiveStore.getState().ingestThreadMeta(threadId, { lastTurnOutcome: null, updatedAt: this.now() });
      touched.add("threadLive");
    }
    const updated = patchSidebarSummary(this.sessionStore, this.sidebarStore, threadId, item => {
      const extended = item as SidebarThreadSummary & {
        readonly priority?: Readonly<Record<string, unknown>> | null;
        readonly lastTurnOutcome?: { readonly turnId?: string | null; readonly status?: string } | null;
      };
      // Codex App 的终态投影不能被迟到的同一轮 turn/started 复活；原生事件重放时保留完成结果。（LP-0734 按 6072e9be6 恢复）
      if (
        turnId &&
        extended.lastTurnOutcome?.turnId === turnId &&
        typeof extended.lastTurnOutcome.status === "string" &&
        ["completed", "failed", "interrupted"].includes(extended.lastTurnOutcome.status)
      ) {
        return null;
      }
      const nextStatus = (turn.status ?? { type: "active" }) as ThreadStatusValue;
      const prevPriority = extended.priority && typeof extended.priority === "object" ? extended.priority : {};
      return {
        ...item,
        lastTurnOutcome: null,
        hasUnreadTurn: false,
        unread: false,
        status: nextStatus,
        priority: {
          ...prevPriority,
          status: nextStatus,
          active: true,
          attentionState: "active",
        },
      } as SidebarThreadSummary;
    });
    if (updated) addTouched(touched, "session", "sidebar");
  }

  private commitTurnActivity(
    threadId: string,
    status: ThreadStatusValue,
    activeTurnId: string | null,
    unread: boolean,
    touched: Set<TouchedStoreName>,
    deferredError?: { readonly turnId: string; readonly message: string; readonly code: number | null },
    options?: { readonly skipSidebarPatch?: boolean },
  ): void {
    const authEpoch = this.options.transport?.getAuthEpoch?.();
    const nowMs = this.now();
    this.threadLiveStore.getState().ingestStatus(threadId, { status, updatedAt: nowMs });
    const threadTargetKey = buildReceiptTargetKey({ threadId });
    for (const ownerKey of this.resolveOwners(threadId)) {
      // 对齐基线 receipt-context.js：receiptStore.activities.busy 仅表示前端写操作在途锁；
      // 轮次运行态单一真源在 threadLiveStore（slice.status / turns），严禁在 turn/started 写入 busy，
      // 且显式绑定 threadTargetKey 防止跨会话泄漏。
      this.receiptStore.getState().setActivity(ownerKey, { stopping: false, activeTurnId }, authEpoch, threadTargetKey);
      if (deferredError) this.receiptStore.getState().pushDeferredError(ownerKey, { ...deferredError, threadId, createdAt: nowMs, authEpoch });
    }
    if (!options?.skipSidebarPatch) {
      patchSidebarSummary(this.sessionStore, this.sidebarStore, threadId, item => ({
        ...item,
        status,
        ...(unread ? { hasUnreadTurn: true, unread: true } : {}),
      }));
    }
    addTouched(touched, "receipt", "sidebar");
  }

  private applyTurnLifecycleEvent(
    method: "turn/started" | "turn/completed",
    targetThreadId: string,
    turnId: string,
    turnObj: Record<string, unknown>,
    params: Record<string, unknown>,
    existingTurns: readonly ThreadTurnRecord[],
    ctx: { readonly scope: string; readonly selectedId: string | null },
    touched: Set<TouchedStoreName>,
    upsertTurn: TurnUpsertFn,
  ): void {
    if (isTurnEvictedByEdit(targetThreadId, { ...turnObj, id: turnId })) return;
    const started = method === "turn/started";
    if (started) {
      // Codex App 的终态投影不能被迟到的同一轮 turn/started 复活；原生事件重放时保留完成结果。（LP-0035 / LP-0734 按 6072e9be6 恢复）
      const liveOutcome = this.threadLiveStore.getState().byThreadId[targetThreadId]?.thread?.lastTurnOutcome as
        | { readonly turnId?: string | null; readonly status?: string }
        | null
        | undefined;
      const sidebarRows = [...(this.sessionStore.getState().sidebar?.threads ?? []), ...(this.sessionStore.getState().sidebar?.pinned ?? [])];
      const sidebarOutcome = (
        sidebarRows.find(item => item?.id === targetThreadId) as
          | (SidebarThreadSummary & { readonly lastTurnOutcome?: { readonly turnId?: string | null; readonly status?: string } | null })
          | undefined
      )?.lastTurnOutcome;
      const isTerminalOutcome = (outcome: { readonly turnId?: string | null; readonly status?: string } | null | undefined) =>
        Boolean(outcome?.turnId === turnId && typeof outcome.status === "string" && ["completed", "failed", "interrupted"].includes(outcome.status));
      if (isTerminalOutcome(liveOutcome) || isTerminalOutcome(sidebarOutcome)) {
        return;
      }
      this.sidebarStore.getState().clearManualUnreadHold(targetThreadId, ctx.scope);
      // 按 6072e9be6 恢复（LP-0286）：旧位置 assets/harness/features/conversation/events.js:633-634
      this.options.onAbortIdleMessageEdit?.(targetThreadId, { reason: "会话已开始新轮次" });
    }
    const existing = existingTurns.find(entry => entry.id === turnId);
    const rawTurnStatus = typeof turnObj.status === "string" ? turnObj.status : "";
    // 用户要求（UI-023）：turn/completed 必须收敛为明确终态（completed / failed / interrupted），防止残留 inProgress 让会话结束后仍卡在执行中状态。
    const terminalStatus = turnObj.error
      ? "failed"
      : rawTurnStatus === "failed" || rawTurnStatus === "interrupted" || rawTurnStatus === "completed"
        ? rawTurnStatus
        : "completed";
    const nextStatus: ThreadStatusValue = started ? "inProgress" : (terminalStatus as ThreadStatusValue);
    const rawItemsView = asString(turnObj.itemsView) ?? asString(params.itemsView) ?? "";
    const isPartialItemsView = rawItemsView === "summary" || rawItemsView === "notLoaded";
    const returnedQueueIds = !started
      ? new Set<string>(
          (this.threadLiveStore.getState().byThreadId[targetThreadId]?.queue.messages ?? [])
            .filter(msg => msg && msg.remoteDeliveryState !== "accepted" && msg.action !== "compact")
            .flatMap(msg => sentMessageIdentities(msg) as string[]),
        )
      : new Set<string>();
    // 阶段 0.6 第 2.2 节（C1）：状态只由后端给出，前端绝不在部分/空 items 的 turn/completed 里擅自删掉 pendingSteering。
    // 若队列快照中已有对应退回项（已暂停/退回队头/待核对），立即滤除占位；其余仍在等待后端 1 秒两遍核对的待生效项保持 pendingSteering: true，
    // 直到后端推送无 pendingSteering 的原生条目归位，或推送 thread/queue/changed 退回清除。
    const settleExistingCompletedItems = (sourceItems: readonly ThreadTurnItem[]): ThreadTurnItem[] =>
      sourceItems.filter(it => !(it?.pendingSteering === true && (sentMessageIdentities(it) as string[]).some(id => returnedQueueIds.has(id))));
    let mergedItems: readonly ThreadTurnItem[];
    if (Array.isArray(turnObj.items)) {
      const incomingItems = normalizeDisplayedTurnItems(turnObj.items) as ThreadTurnItem[];
      if (incomingItems.length === 0 && existing?.items.length) {
        // UI-024：Codex turn/started 与部分 turn/completed 常携带空 items: []，严禁用空数组覆盖已收到的 userMessage / 过程条目。
        // 阶段 0.6-4：轮次结束若队列快照中已有对应的已暂停退回项，严禁把未生效的 pendingSteering 误转正留在正文。
        mergedItems = started ? existing.items : dedupAgyAskQuestionItemsOnCompleted(settleExistingCompletedItems(existing.items));
      } else if (!started && existing?.items.length && isPartialItemsView) {
        // 阶段 0.6-5（Codex P3）：turn/completed 的 itemsView 为 "summary" 或 "notLoaded" 时仅带部分条目，
        // 必须原地按编号更新已有条目、新条目按原生顺序补上，绝不删除或重排已有提问、过程与引导。
        const merged = settleExistingCompletedItems(existing.items);
        const indexById = new Map<string, number>();
        for (let i = 0; i < merged.length; i += 1) {
          const id = merged[i]?.id;
          if (id) indexById.set(id, i);
        }
        for (const incoming of incomingItems) {
          if (incoming?.id && indexById.has(incoming.id)) {
            const idx = indexById.get(incoming.id)!;
            merged[idx] = mergeItemProjection(merged[idx], incoming, { fromTurnCompleted: true }) as ThreadTurnItem;
            continue;
          }
          if (incoming?.type === "userMessage") {
            const incomingIds = new Set<string>(sentMessageIdentities(incoming) as string[]);
            const placeholderIdx =
              incomingIds.size > 0
                ? merged.findIndex(
                    entry =>
                      entry?.type === "userMessage" &&
                      (entry.remotePendingInput === true || entry.remoteConfirmedInput === true || entry.pendingSteering === true) &&
                      (sentMessageIdentities(entry) as string[]).some(id => incomingIds.has(id)),
                  )
                : -1;
            if (placeholderIdx >= 0) {
              merged[placeholderIdx] = mergeItemProjection(merged[placeholderIdx], incoming, { fromTurnCompleted: true }) as ThreadTurnItem;
              if (incoming.id) indexById.set(incoming.id, placeholderIdx);
              continue;
            }
          }
          merged.push(incoming);
          if (incoming?.id) indexById.set(incoming.id, merged.length - 1);
        }
        mergedItems = dedupAgyAskQuestionItemsOnCompleted(merged);
      } else if (!started && existing?.items.length) {
        // 按 6072e9be6 恢复（LP-0301）：旧位置 assets/harness/features/conversation/live-ingest.js:620
        // turn/completed 合并携带项时透传 { fromTurnCompleted: true }，防止父轮结束快照回退已核对终态子代理卡片。
        const prevById = new Map(existing.items.map(it => [it.id, it]));
        const mutableItems = incomingItems.map(it =>
          it?.id && prevById.has(it.id) ? (mergeItemProjection(prevById.get(it.id), it, { fromTurnCompleted: true }) as ThreadTurnItem) : it,
        );
        // 按 6072e9be6 恢复（LP-0069 / LP-0236）：旧位置 assets/harness/features/conversation/live-ingest.js:635-639
        // Codex turn/completed 通过 reconcileConfirmedInputOrder 按有序原生快照纠正乱序/连续/逆序引导项位置，并清理同题 AGY fallback。
        reconcileConfirmedInputOrder({ id: turnId, items: mutableItems }, incomingItems, targetThreadId);
        mergedItems = dedupAgyAskQuestionItemsOnCompleted(mutableItems);
      } else if (started && existing?.items.length) {
        const prevById = new Map(existing.items.map(it => [it.id, it]));
        const incomingIds = new Set(incomingItems.map(it => it.id));
        const merged = incomingItems.map(it => (it?.id && prevById.has(it.id) ? (mergeItemProjection(prevById.get(it.id), it) as ThreadTurnItem) : it));
        for (const prev of existing.items) {
          if (prev?.id && incomingIds.has(prev.id)) continue;
          if (prev?.type === "userMessage" && prev.pendingSteering !== true && !merged.some(it => it.type === "userMessage" && it.pendingSteering !== true)) {
            merged.splice(0, 0, prev);
          } else if (prev?.pendingSteering === true) {
            merged.push(prev);
          } else {
            merged.splice(pendingSteeringInsertIndex(merged), 0, prev);
          }
        }
        mergedItems = merged;
      } else {
        const mutableItems = [...incomingItems];
        if (!started) reconcileConfirmedInputOrder({ id: turnId, items: mutableItems }, incomingItems, targetThreadId);
        mergedItems = !started ? dedupAgyAskQuestionItemsOnCompleted(mutableItems) : mutableItems;
      }
    } else {
      mergedItems = existing?.items ?? [];
    }
    const turnRecord: ThreadTurnRecord = {
      ...(existing ?? { id: turnId, items: [] }),
      ...(turnObj as Partial<ThreadTurnRecord>),
      id: turnId,
      status: nextStatus,
      items: mergedItems,
      ...(started && typeof params.startedAtMs === "number" ? { turnStartedAtMs: params.startedAtMs } : {}),
      ...(!started && typeof params.completedAtMs === "number" ? { turnCompletedAtMs: params.completedAtMs } : {}),
    };
    // 按 6072e9be6 恢复（live-ingest.ts:700-708）：Codex 逐条编辑元数据（messageMetadata.editable）仅由 /api/read/history 下发，
    // 本轮完成/停止后若用户消息缺失 messageMetadata，按需标 stale 以便紧随其后的终态轻量重读静默补齐。
    const historyEditCap =
      (this.threadLiveStore.getState().byThreadId[targetThreadId]?.thread?.capabilities as { readonly messageEditHistory?: boolean } | null | undefined)
        ?.messageEditHistory === true;
    const needsHistoryEditMetadata =
      !started && historyEditCap && turnRecord.items.some(it => it?.type === "userMessage" && !(it as { readonly messageMetadata?: unknown }).messageMetadata);
    // 阶段 0.6（AGY 拆轮 0 帧闪烁）：当拆轮首条 turn/completed 携带完整 splitTurns 时，在同一次 ingestTurnsPatch 原子落位全部拆出轮次。
    const atomicSplitTurns: readonly ThreadTurnRecord[] | null =
      !started && Array.isArray(params.splitTurns) && params.splitTurns.length > 1
        ? (params.splitTurns as readonly Record<string, unknown>[])
            .filter(entry => entry && typeof entry === "object" && typeof entry.id === "string" && entry.id.trim())
            .map(entry => {
              const id = String(entry.id);
              if (id === turnId) return turnRecord;
              const entryItems = Array.isArray(entry.items)
                ? dedupAgyAskQuestionItemsOnCompleted(normalizeDisplayedTurnItems(entry.items) as ThreadTurnItem[])
                : [];
              return {
                ...(entry as Partial<ThreadTurnRecord>),
                id,
                status: (typeof entry.status === "string" && entry.status ? entry.status : nextStatus) as ThreadStatusValue,
                items: entryItems,
              };
            })
        : null;
    const turnsToCommit = atomicSplitTurns && atomicSplitTurns.length > 1 ? atomicSplitTurns : [turnRecord];
    const committedIds = new Set(turnsToCommit.map(t => t.id));
    // 阶段 0.6-7（AGY P11）：收到轮次开始/结束事件时检查是否残留其他未结束轮次（如 AGY 拆轮漏发前轮结束通知），
    // 若存在则标 stale 触发轻量重读补拉历史收敛，不让前轮残留 inProgress 卡住停止按钮。
    const hasOtherUnfinishedTurn = existingTurns.some(
      t => !committedIds.has(t.id) && !isVirtualSentTurn(t) && ACTIVE_STATUS_SET.has(normalizeThreadStatusType(t.status)),
    );
    const turnNativeIds = collectIncomingNativeUserIdentities(turnsToCommit);
    const supersededSyntheticIds =
      turnNativeIds.size > 0 ? existingTurns.filter(t => !committedIds.has(t.id) && syntheticTurnSupersededByIdentities(t, turnNativeIds)).map(t => t.id) : [];
    if (turnsToCommit.length > 1) {
      this.threadLiveStore.getState().ingestTurnsPatch(targetThreadId, {
        mode: "upsert",
        turns: turnsToCommit,
        ...(supersededSyntheticIds.length > 0 ? { removeTurnIds: supersededSyntheticIds } : {}),
        ...(needsHistoryEditMetadata || hasOtherUnfinishedTurn ? { syncState: "stale" as const } : {}),
        fromLiveTail: true,
        updatedAt: this.now(),
      });
    } else {
      upsertTurn(turnRecord, undefined, {
        ...(needsHistoryEditMetadata || hasOtherUnfinishedTurn ? { syncState: "stale" as const } : {}),
        ...(supersededSyntheticIds.length > 0 ? { removeTurnIds: supersededSyntheticIds } : {}),
      });
    }
    this.acknowledgeOwnersNativeTurns(targetThreadId, turnsToCommit, touched);
    // 按 6072e9be6 恢复（UI-023 / events.js:689-698）：turn/started 与 turn/completed 携带 items 时均核销匹配的慢回执，避免轮次已结束仍滞留隐藏 sending 回执锁死下次发送。
    this.resolvePendingIfMatched(targetThreadId, turnRecord.items, undefined, turnId);
    if (!started) {
      for (const key of [...this.heldDeltas.keys()]) {
        if (key.startsWith(`${targetThreadId}:`)) this.heldDeltas.delete(key);
      }
      // 阶段 1-1：正常完成交由显示环节在 8 帧内平滑补完尾字；仅停止/报错终态立即清空游标直出当前全文。
      const completedStatusType = normalizeThreadStatusType(nextStatus);
      if (
        (completedStatusType === "failed" ||
          completedStatusType === "interrupted" ||
          completedStatusType === "cancelled" ||
          completedStatusType === "canceled") &&
        clearProtocolStreamPacerForThread(targetThreadId, this.streamPacerStore, { force: true }) > 0
      ) {
        addTouched(touched, "streamPacer");
      }
      this.options.onCompactionLifecycle?.({ method }, { threadId: targetThreadId, turnId, turn: turnObj });
    }
    // 按 6072e9be6 恢复（LP-0024 / LP-0112 & UI-023 / live-ingest.js:647-662）：
    // turn/started 与 turn/completed 同步清空残留 passiveActiveTurnId，防止 AGY 被动唤醒标记在轮次结束后悬留。
    const currentSlice = this.threadLiveStore.getState().byThreadId[targetThreadId];
    const isVisible = this.isVisibleThread(targetThreadId, ctx.selectedId);
    const isDetached = currentSlice?.windowMode === "detached";
    const unread = !started && (isDetached || !isVisible || !(this.options.isFollowingMessages?.(targetThreadId) ?? true) || this.isHidden());
    const prevThreadPriority = asRecord(currentSlice?.thread?.priority);
    if (started) {
      const activeStatus: ThreadStatusValue = { type: "active" };
      this.threadLiveStore.getState().ingestThreadMeta(targetThreadId, {
        status: activeStatus,
        hasUnreadTurn: false,
        bumpReadMarkVersion: true,
        passiveActiveTurnId: null,
        passiveStartedAtMs: null,
        messageEditReady: false,
        editableMessage: null,
        priority: {
          ...prevThreadPriority,
          status: activeStatus,
          active: true,
          attentionState: "active",
        },
        updatedAt: this.now(),
      });
      touched.add("threadLive");
    } else {
      const outcome = normalizeTurnOutcome({
        ...turnObj,
        id: turnId,
        status: nextStatus,
        ...(typeof params.completedAtMs === "number" ? { completedAtMs: params.completedAtMs } : {}),
      }) as { readonly status?: string; readonly kind?: string };
      const failed = outcome?.status === "failed" || (typeof outcome?.kind === "string" && ["failed", "rateLimit"].includes(outcome.kind));
      this.threadLiveStore.getState().ingestThreadMeta(targetThreadId, {
        status: nextStatus,
        hasUnreadTurn: unread,
        bumpReadMarkVersion: true,
        passiveActiveTurnId: null,
        passiveStartedAtMs: null,
        lastTurnOutcome: outcome,
        priority: {
          ...prevThreadPriority,
          status: nextStatus,
          active: false,
          attentionState: failed ? "error" : unread ? "unread" : "idle",
        },
        updatedAt: this.now(),
      });
      touched.add("threadLive");
    }
    this.commitTurnActivity(targetThreadId, started ? { type: "active" } : nextStatus, started ? turnId : null, unread, touched, undefined, {
      skipSidebarPatch: true,
    });
    this.options.onLiveTurnActivity?.(targetThreadId);
    if (started) {
      this.applySidebarStartedProjection(targetThreadId, { ...turnObj, id: turnId, status: turnObj.status ?? { type: "active" } }, touched);
      this.options.onSideThreadUnreadChanged?.(targetThreadId, false, "status", { running: true });
    } else {
      this.applySidebarOutcomeProjection(
        targetThreadId,
        {
          ...turnObj,
          id: turnId,
          status: nextStatus,
          ...(typeof params.completedAtMs === "number" ? { completedAtMs: params.completedAtMs } : {}),
        },
        unread,
        touched,
      );
      if (!unread && !isDetached) this.options.onMarkVisibleThreadRead?.(targetThreadId);
      this.options.onSideThreadUnreadChanged?.(targetThreadId, unread, "turn-completed", { running: false });
    }
    return;
  }

  private applyTurnProjection(
    method: string,
    targetThreadId: string,
    params: Record<string, unknown>,
    nativeError: ParsedNativeError | null,
    ctx: { readonly scope: string; readonly selectedId: string | null },
    touched: Set<TouchedStoreName>,
  ): void {
    const turnObj = asRecord(params.turn);
    const turnId = asText(params.turnId) ?? asText(turnObj.id) ?? nativeError?.turnId ?? null;
    if (!turnId) return;
    const existingTurns = this.threadLiveStore.getState().byThreadId[targetThreadId]?.turns ?? [];
    const upsertTurn: TurnUpsertFn = (turn, compaction, extra) => {
      this.threadLiveStore.getState().ingestTurnsPatch(targetThreadId, {
        mode: "upsert",
        turns: [turn],
        ...(extra?.removeTurnIds?.length ? { removeTurnIds: extra.removeTurnIds } : {}),
        ...(compaction ? { compaction } : {}),
        ...(extra?.sessionPlan !== undefined ? { sessionPlan: extra.sessionPlan } : {}),
        ...(extra?.touchTurns !== undefined ? { touchTurns: extra.touchTurns } : {}),
        ...(extra?.touchFields?.length ? { touchFields: extra.touchFields } : {}),
        ...(extra?.touchItems?.length ? { touchItems: extra.touchItems } : {}),
        ...(extra?.syncState ? { syncState: extra.syncState } : {}),
        fromLiveTail: true,
        updatedAt: this.now(),
      });
      touched.add("threadLive");
    };
    if (method === "turn/started" || method === "turn/completed") {
      this.applyTurnLifecycleEvent(method, targetThreadId, turnId, turnObj, params, existingTurns, ctx, touched, upsertTurn);
      return;
    }
    if ((method === "item/started" || method === "item/updated" || method === "item/completed") && params.item && typeof params.item === "object") {
      const incoming = params.item as ThreadTurnItem;
      // 按 6072e9be6 恢复（LP-0106）：旧位置 assets/harness/features/messages/message-edit.js:467-547 & 17-history-edit-handoff.case.mjs:2689,2883
      // 在途编辑的新 userMessage 经实时 item/* 到达时：cutIndex < 0 不渲染脏中间帧并触发一次全量重选（登记幂等防二次清屏）；
      // cutIndex >= 0（含后端复用同 turnId）原地裁剪旧分支并彻底清除旧轮 error/plan/旧项，重建为 inProgress 并进入活跃态。
      if (incoming.type === "userMessage") {
        const activeEdit = this.findInFlightEditForThread(targetThreadId);
        if (activeEdit?.clientMessageId && acceptedSendItem([incoming], activeEdit.clientMessageId)) {
          const alreadyApplied = isMessageEditApplied(targetThreadId, activeEdit.clientMessageId);
          if (!alreadyApplied) {
            // 必须在清 pending 与替换 turns 之前同步清空 React 行内编辑态（单源真源），
            // 否则 8s Fast-Ack 返回 pending 释放 editBusy 后，下一帧缺失检测会误报「正在编辑的历史消息已不在当前记录中」。
            this.options.onCancelMessageEdit?.(targetThreadId);
            markMessageEditApplied(targetThreadId, activeEdit.clientMessageId);
            settleLocalEditRevertAfterApply(targetThreadId, activeEdit.clientMessageId);
            if (activeEdit.ownerKey) {
              this.receiptStore.getState().clearPending(activeEdit.ownerKey, activeEdit.clientMessageId);
              touched.add("receipt");
              this.options.onEditMessageSettledByStream?.({
                threadId: targetThreadId,
                receiptId: activeEdit.receiptId,
                clientMessageId: activeEdit.clientMessageId,
              });
            }
            const cutIndex = activeEdit.turnId ? existingTurns.findIndex(t => t.id === activeEdit.turnId) : -1;
            if (cutIndex < 0) {
              // 仅当前台正处于目标会话时才触发全量重选；后台会话切点缺失时仅移除旧 live 切片，绝不抢切前台当前会话。
              if (targetThreadId === ctx.selectedId) {
                (this.options.onForceSelectThread ?? this.options.onThreadReverted)?.(targetThreadId, params);
              } else {
                this.threadLiveStore.getState().removeThread(targetThreadId);
                touched.add("threadLive");
              }
              return;
            }
            const nowMs = this.now();
            const currentSlice = this.threadLiveStore.getState().byThreadId[targetThreadId];
            const evictedSlice = existingTurns.slice(cutIndex);
            recordEvictedEditTurns(targetThreadId, evictedSlice, turnId);
            clearWaveWatermarksForThread(
              targetThreadId,
              evictedSlice.map(t => t.id),
            );
            this.purgeOwnersEvictedBranch(
              targetThreadId,
              evictedSlice,
              [activeEdit.turnId, activeEdit.messageId],
              cutIndex === 0 && !currentSlice?.hasOlder,
              touched,
            );
            const evictedIdSet = new Set(evictedSlice.map(t => t.id).filter(id => id !== turnId));
            const prunedOrder = currentSlice?.order ? currentSlice.order.filter(oid => !evictedIdSet.has(oid)) : undefined;
            const preserved = existingTurns.slice(0, cutIndex).filter(t => t.id !== turnId && !isVirtualSentTurn(t));
            const rebuiltTurn: ThreadTurnRecord = {
              id: turnId,
              status: "inProgress",
              items: [incoming],
              turnStartedAtMs: nowMs,
            };
            this.exitDetachedWindowOnEditRewind(targetThreadId, nowMs, touched);
            this.threadLiveStore.getState().ingestTurnsPatch(targetThreadId, {
              mode: "replace",
              turns: [...preserved, rebuiltTurn],
              ...(prunedOrder ? { order: prunedOrder } : {}),
              fromLiveTail: true,
              updatedAt: nowMs,
            });
            this.acknowledgeOwnersNativeTurns(targetThreadId, [rebuiltTurn], touched, prunedOrder);
            this.threadLiveStore.getState().ingestThreadMeta(targetThreadId, {
              status: { type: "active" },
              lastTurnOutcome: null,
              messageEditReady: false,
              editableMessage: null,
              passiveActiveTurnId: null,
              passiveStartedAtMs: null,
              updatedAt: nowMs,
            });
            this.threadLiveStore.getState().ingestStatus(targetThreadId, { status: { type: "active" }, updatedAt: nowMs });
            touched.add("threadLive");
            if (activeEdit.hasReceipt) this.options.onWakeEditReceipt?.(targetThreadId, activeEdit.clientMessageId);
            this.options.onLiveTurnActivity?.(targetThreadId);
            return;
          }
        }
      }
      if (isTurnEvictedByEdit(targetThreadId, { id: turnId, items: [incoming] })) return;
      if (method === "item/started" && incoming.type === "contextCompaction") {
        // 按 6072e9be6 恢复（LP-0286）：旧位置 assets/harness/features/conversation/events.js:740-741
        this.options.onAbortIdleMessageEdit?.(targetThreadId, { reason: "会话正在压缩上下文" });
      }
      const compaction =
        incoming.type === "contextCompaction" && (method === "item/started" || method === "item/completed")
          ? { active: method === "item/started", completed: method === "item/completed", turnId, itemId: incoming.id, updatedAt: this.now() }
          : undefined;
      const updatedTurn = upsertTurnItem(existingTurns, turnId, method, params, incoming);
      // 阶段 1-1 & 阶段 1-A（Carbon #3）：平滑出字统一收口至显示环节；任意条目完成时清理该条目暂存的缺口增量（含 agentMessage 与 plan）。
      if (method === "item/completed" && incoming.id) {
        this.heldDeltas.delete(`${targetThreadId}:${incoming.id}`);
      }
      // 按 6072e9be6 恢复（LP-0098）：单条目事件（如 contextCompaction）只推进 item touch，不推高整轮 turn touch，
      // 防止先发起的 Claude HTTP 完整历史读取被整轮旧正文挡掉。
      if (updatedTurn) {
        const isExistingTurn = existingTurns.some(t => t.id === turnId);
        const itemNativeIds = incoming.type === "userMessage" ? collectIncomingNativeUserIdentities([updatedTurn]) : new Set<string>();
        const supersededSyntheticIds =
          itemNativeIds.size > 0 ? existingTurns.filter(t => t.id !== turnId && syntheticTurnSupersededByIdentities(t, itemNativeIds)).map(t => t.id) : [];
        upsertTurn(updatedTurn, compaction, {
          ...(isExistingTurn ? { touchTurns: [] } : {}),
          ...(incoming.id ? { touchItems: [`${turnId}:${incoming.id}`] } : {}),
          ...(supersededSyntheticIds.length > 0 ? { removeTurnIds: supersededSyntheticIds } : {}),
        });
        if (incoming.type === "userMessage") {
          this.syncQueuedMessagesWithIncomingUsers(targetThreadId, turnId, [incoming], touched);
          this.acknowledgeOwnersNativeTurns(targetThreadId, [updatedTurn], touched);
        }
      }
      if (incoming.type === "contextCompaction" && (method === "item/started" || method === "item/completed")) {
        this.options.onCompactionLifecycle?.({ method }, { threadId: targetThreadId, turnId, item: incoming });
      }
      if (this.resolvePendingIfMatched(targetThreadId, [incoming], undefined, turnId)) touched.add("receipt");
      this.options.onLiveTurnActivity?.(targetThreadId);
      return;
    }
    if ((method === "turn/plan/updated" && Array.isArray(params.plan)) || method === "turn/diff/updated") {
      const base = getOrCreateTurn(existingTurns, turnId);
      if (method === "turn/plan/updated" && Array.isArray(params.plan)) {
        // 按 6072e9be6 恢复（LP-0098）：旧位置 assets/harness/features/conversation/live-ingest.js:693-702 & 09-claude-codex-history-models.case.mjs:3984
        // 同 remotePlanEpoch 下乱序低修订号任务计划事件不得倒退已确认新状态，并落盘 epoch/revision 与字段 touch 供历史合流防回滚。
        const baseRecord = base as ThreadTurnRecord & { readonly remotePlanEpoch?: unknown; readonly remotePlanRevision?: unknown };
        const incomingEpoch = typeof params.remotePlanEpoch === "string" && params.remotePlanEpoch ? params.remotePlanEpoch : undefined;
        const incomingRevision =
          typeof params.remotePlanRevision === "number" && Number.isSafeInteger(params.remotePlanRevision) ? params.remotePlanRevision : undefined;
        const currentEpoch = typeof baseRecord.remotePlanEpoch === "string" && baseRecord.remotePlanEpoch ? baseRecord.remotePlanEpoch : undefined;
        const currentRevision =
          typeof baseRecord.remotePlanRevision === "number" && Number.isSafeInteger(baseRecord.remotePlanRevision) ? baseRecord.remotePlanRevision : undefined;
        if (
          incomingEpoch &&
          currentEpoch === incomingEpoch &&
          incomingRevision !== undefined &&
          currentRevision !== undefined &&
          incomingRevision < currentRevision
        ) {
          return;
        }
        // 按 6072e9be6 恢复（LP-0351）：旧位置 assets/harness/features/conversation/events.js:128
        // 识别真实 claude- 会话 ID 与 backend === "claude"，Antigravity / Codex 仅更新轮次 plan 绝不写 sessionPlan。
        const sliceBackend = this.threadLiveStore.getState().byThreadId[targetThreadId]?.thread?.backend;
        const isClaudeThread =
          sliceBackend === "claude" || Boolean(claudeThreadId(targetThreadId)) || targetThreadId.startsWith("claude-") || targetThreadId.startsWith("claude:");
        const nextPlanTurn: ThreadTurnRecord = {
          ...base,
          plan: params.plan,
          ...(incomingEpoch !== undefined ? { remotePlanEpoch: incomingEpoch } : {}),
          ...(incomingRevision !== undefined ? { remotePlanRevision: incomingRevision } : {}),
        };
        upsertTurn(nextPlanTurn, undefined, {
          ...(isClaudeThread ? { sessionPlan: params.plan } : {}),
          ...(existingTurns.some(t => t.id === turnId) ? { touchTurns: [] } : {}),
          touchFields: [`${turnId}:plan`],
        });
      } else {
        upsertTurn({ ...base, diff: params.diff }, undefined, {
          ...(existingTurns.some(t => t.id === turnId) ? { touchTurns: [] } : {}),
          touchFields: [`${turnId}:diff`],
        });
      }
      return;
    }
    if (nativeError) {
      if (nativeError.terminal) {
        if (clearProtocolStreamPacerForThread(targetThreadId, this.streamPacerStore, { force: true }) > 0) {
          addTouched(touched, "streamPacer");
        }
        const base = existingTurns.find(entry => entry.id === turnId) ?? { id: turnId, items: [] };
        upsertTurn({ ...base, status: "failed", error: nativeError.turnError, turnCompletedAtMs: this.now() });
        this.commitTurnActivity(
          targetThreadId,
          "failed",
          null,
          true,
          touched,
          { turnId, message: nativeError.message, code: nativeError.statusCode },
          { skipSidebarPatch: true },
        );
        this.applySidebarOutcomeProjection(targetThreadId, { id: nativeError.turnId || turnId, status: "failed", error: nativeError.turnError }, true, touched);
      } else if (nativeError.retryItem) {
        const updatedRetry = upsertTurnItem(existingTurns, turnId, "item/started", params, nativeError.retryItem);
        if (updatedRetry) upsertTurn(updatedRetry);
      }
      return;
    }
    // 对齐原样迁移真源 protocol/conversation/live-ingest.ts:163：覆盖所有小写 /delta（item/agentMessage/delta、item/plan/delta 等）
    // 与大驼峰 *Delta 增量事件，以及 summaryPartAdded / patchUpdated。
    if (params.itemId && (params.delta != null || method === "item/reasoning/summaryPartAdded" || method === "item/fileChange/patchUpdated")) {
      if (isTurnIdEvictedByEdit(targetThreadId, turnId)) return;
      const deltaResult = applyItemDeltaToTurns(existingTurns, turnId, method, params);
      if (deltaResult?.kind === "gap") {
        // 1-A（T16 / R6）：增量 textOffset 与本地已有长度对不上（缺字或刷新前历史未到），绝不硬拼断层片段；
        // 按到达次序先暂存，单条目最多存 4,000 条（超限清空重来），标 stale 并通知会话控制器统一合并补读历史。
        const gapKey = `${targetThreadId}:${deltaResult.itemId}`;
        const held = this.heldDeltas.get(gapKey) ?? [];
        if (held.length >= HELD_DELTAS_MAX) held.length = 0;
        held.push({ turnId, method, params });
        this.heldDeltas.set(gapKey, held);
        if (this.threadLiveStore.getState().byThreadId[targetThreadId]?.syncState !== "stale") {
          this.threadLiveStore.getState().ingestTurnsPatch(targetThreadId, { mode: "upsert", turns: [], syncState: "stale", updatedAt: this.now() });
          touched.add("threadLive");
        }
        const resyncEvent: RuntimeServerEvent = {
          method: "remote/deltaGapResync",
          params: { threadId: targetThreadId, turnId, itemId: deltaResult.itemId },
        };
        this.options.onMainPaneEvent?.(targetThreadId, resyncEvent);
        this.options.onSidePaneEvent?.(targetThreadId, resyncEvent);
        return;
      }
      if (deltaResult?.kind === "updated") {
        upsertTurn(deltaResult.turn);
      }
    }
  }

  /** 历史写进正文以后调用：把先存着的增量按偏移接上。返回 true 表示还有接不上的，需要再读一次。 */
  replayHeldDeltas = (threadId: string): boolean => {
    let unresolved = false;
    for (const [key, allHeld] of [...this.heldDeltas]) {
      if (!key.startsWith(`${threadId}:`)) continue;
      // 编辑消息后被换掉的旧轮次不再接增量：继续回放会把它重新建出来，或者一直接不上、每 1.5 秒重读一次历史。
      const held = allHeld.filter(one => !isTurnIdEvictedByEdit(threadId, one.turnId));
      const itemId = key.slice(threadId.length + 1);
      let turns: readonly ThreadTurnRecord[] = this.threadLiveStore.getState().byThreadId[threadId]?.turns ?? [];
      let done = 0;
      let changed: ThreadTurnRecord | null = null;
      for (; done < held.length; done += 1) {
        const one = held[done]!;
        const result = applyItemDeltaToTurns(turns, one.turnId, one.method, one.params);
        if (result?.kind === "gap") break;
        if (result?.kind === "updated") {
          const next = result.turn;
          changed = next;
          turns = turns.some(t => t.id === next.id) ? turns.map(t => (t.id === next.id ? next : t)) : [...turns, next];
        }
      }
      if (changed) {
        this.threadLiveStore
          .getState()
          .ingestTurnsPatch(threadId, { mode: "upsert", turns: [changed], touchItems: [`${changed.id}:${itemId}`], updatedAt: this.now() });
      }
      if (done >= held.length) this.heldDeltas.delete(key);
      else {
        this.heldDeltas.set(key, held.slice(done));
        unresolved = true;
      }
    }
    return unresolved;
  };

  /** 100ms 合并窗内到的 5 类增量先按会话/轮次/条目/种类拼成一条，到期或遇非合并事件/后台/写历史前一起写进状态。 */
  private readonly frameDeltas = new Map<string, RuntimeServerEvent>();
  private frameHandle: ReturnType<typeof setTimeout> | null = null;
  private unsubscribeFrameVisibility: (() => void) | null = null;

  private ensureBeforeHistoryCommitFlusher = (): void => {
    if (this.unsubscribeBeforeHistoryCommit) return;
    this.unsubscribeBeforeHistoryCommit = registerBeforeHistoryCommitFlusher(this.threadLiveStore, threadId => {
      if (this.frameDeltas.size > 0) this.flushFrameDeltas(threadId);
    });
  };

  private detachBeforeHistoryCommitFlusher = (): void => {
    this.unsubscribeBeforeHistoryCommit?.();
    this.unsubscribeBeforeHistoryCommit = null;
  };

  private ensureFrameVisibilityListener = (): void => {
    if (this.unsubscribeFrameVisibility) return;
    const doc = globalThis.document;
    if (!doc || typeof doc.addEventListener !== "function") return;
    const onVisibilityChange = () => {
      if (doc.hidden && this.frameDeltas.size > 0) this.flushFrameDeltas();
    };
    doc.addEventListener("visibilitychange", onVisibilityChange);
    this.unsubscribeFrameVisibility = () => {
      doc.removeEventListener?.("visibilitychange", onVisibilityChange);
    };
  };

  private detachFrameVisibilityListener = (): void => {
    this.unsubscribeFrameVisibility?.();
    this.unsubscribeFrameVisibility = null;
  };

  flushFrameDeltas = (threadId?: string): void => {
    if (!this.frameDeltas.size) {
      if (this.frameHandle != null) {
        clearTimeout(this.frameHandle);
        this.frameHandle = null;
      }
      return;
    }
    const target = typeof threadId === "string" ? threadId.trim() : "";
    let events: RuntimeServerEvent[];
    if (target) {
      events = [];
      for (const [key, event] of [...this.frameDeltas.entries()]) {
        if (extractThreadId(asRecord(event.params)) !== target) continue;
        this.frameDeltas.delete(key);
        events.push(event);
      }
    } else {
      events = [...this.frameDeltas.values()];
      this.frameDeltas.clear();
    }
    if (this.frameDeltas.size === 0) {
      if (this.frameHandle != null) {
        clearTimeout(this.frameHandle);
        this.frameHandle = null;
      }
      if (!this.running) this.detachFrameVisibilityListener();
    }
    for (const event of events) this.receiveNow(event);
  };

  receive = (event: RuntimeServerEvent | null | undefined): EventsBridgeDispatchResult => {
    const params = asRecord(event?.params);
    if (
      event &&
      FRAME_MERGED_DELTAS.has(event.method) &&
      typeof params.delta === "string" &&
      typeof requestAnimationFrame === "function" &&
      !globalThis.document?.hidden
    ) {
      const key = [params.threadId, params.turnId, params.itemId, event.method, params.contentIndex ?? params.summaryIndex ?? ""].join("|");
      const prev = this.frameDeltas.get(key);
      if (prev) {
        const prevParams = asRecord(prev.params);
        const prevDelta = String(prevParams.delta);
        const prevOffset = typeof prevParams.textOffset === "number" ? prevParams.textOffset : null;
        const nextOffset = typeof params.textOffset === "number" ? params.textOffset : null;
        if (prevOffset !== null && nextOffset !== null && prevOffset + prevDelta.length !== nextOffset) {
          this.flushFrameDeltas();
          this.frameDeltas.set(key, event);
        } else {
          this.frameDeltas.set(key, { ...prev, params: { ...prevParams, delta: prevDelta + params.delta } });
        }
      } else {
        this.frameDeltas.set(key, event);
      }
      this.ensureBeforeHistoryCommitFlusher();
      this.ensureFrameVisibilityListener();
      if (this.frameHandle == null) this.frameHandle = setTimeout(() => this.flushFrameDeltas(), DELTA_MERGE_WINDOW_MS);
      return this.result(event.method, extractThreadId(params), new Set<TouchedStoreName>(), true, false);
    }
    if (this.frameDeltas.size) this.flushFrameDeltas();
    return this.receiveNow(event);
  };

  private receiveNow = (event: RuntimeServerEvent | null | undefined): EventsBridgeDispatchResult => {
    const touched = new Set<TouchedStoreName>();
    if (!event || typeof event.method !== "string" || !event.method) return this.result("", null, touched, false, true);
    const method = event.method;
    const params = asRecord(event.params);
    if (method !== "workspace/changed" && (method !== "remote/resync" || params.threadId)) this.options.onReaderEvent?.(event);
    if (method !== "remote/disconnected" && method !== "remote/unauthorized" && method !== "remote/fluctuation" && method !== "remote/reconnected") {
      this.options.onStreamActivity?.(this.now(), method);
    }
    const globalResult = this.handleGlobalEvent(method, params, touched);
    if (globalResult) return globalResult;
    const eventThreadId = extractThreadId(params);
    const controlResult = this.handleThreadControlEvent(method, eventThreadId, params, touched);
    if (controlResult) return controlResult;
    if (method === "remote/notification") return this.result(method, eventThreadId, touched, false, true);
    const deviceId = this.options.transport?.getDeviceId?.() ?? this.sessionStore.getState().deviceId;
    const sidebarState = this.sidebarStore.getState();
    const isReadStateCleared =
      (method === "thread/readState/updated" || method === "thread/readState/changed") && asRecord(params.readState).firstUnread === null;
    const isOwnPriorityEcho =
      method === "remote/sidebarChanged" &&
      params.reason === "priority" &&
      (!params.originDeviceId || params.originDeviceId === deviceId) &&
      ((typeof params.originRequestId === "string" && sidebarState.isPriorityRefreshSuppressed(`req:${params.originRequestId}`)) ||
        (Number.isInteger(params.priorityRevision) && sidebarState.isPriorityRefreshSuppressed(`rev:${params.priorityRevision}`)));
    const isSuppressedRead =
      Boolean(eventThreadId) &&
      sidebarState.isReadRefreshSuppressed(eventThreadId!) &&
      ((method === "remote/sidebarChanged" && params.reason === "read") || isReadStateCleared);
    if (isSuppressedRead && eventThreadId) {
      // 对齐基线 events.js:364-366：被抑制的已读事件立即补登延迟补拉，避免本端侧栏未变时 5 秒到期漏拉 recentPriorityClearableIds。
      const suppressionToken = sidebarState.readRefreshSuppressions[eventThreadId]?.token;
      if (typeof suppressionToken === "number") {
        sidebarState.markDeferredPriorityReadRefresh(eventThreadId, suppressionToken);
        touched.add("sidebar");
      }
    }
    const statusType = normalizeThreadStatusType(
      (method === "thread/status/changed" ? (asRecord(params.status).status ?? params.status) : null) as ThreadStatusValue,
    );
    if (
      eventThreadId &&
      (method === "thread/started" ||
        method === "turn/started" ||
        method === "turn/completed" ||
        (method === "thread/status/changed" && (ACTIVE_STATUS_SET.has(statusType) || params.passiveSettled === true)))
    ) {
      sidebarState.cancelReadRefreshSuppression(eventThreadId);
      touched.add("sidebar");
    }
    const scope = this.options.transport?.getScope?.() ?? sidebarState.scope;
    const selectedId = this.getSelectedId();
    const nativeError = method === "error" ? parseNativeErrorEvent(params) : null;
    const targetThreadId = eventThreadId ?? nativeError?.threadId ?? null;
    const suppressHeldRead = isReadStateCleared && Boolean(targetThreadId) && sidebarState.isManualUnreadHeld(targetThreadId!, scope);
    if (targetThreadId) {
      this.applySidebarAndMeta(method, targetThreadId, params, { scope, selectedId, isSuppressedRead, suppressHeldRead, statusType }, touched);
      if (!suppressHeldRead) this.applyTurnProjection(method, targetThreadId, params, nativeError, { scope, selectedId }, touched);
      // 按 6072e9be6 恢复（LP-0091 / AGY-003）：旧位置 assets/harness/features/conversation/history.js:1349,1379 & session-reader.js:2415-2428；
      // 投影完成后同步向主面板与已注册的非主面板派发事件，由 handlePaneEvent 裁决终态轻量重读与 historyFingerprint 跳过。
      this.options.onMainPaneEvent?.(targetThreadId, event);
      this.options.onSidePaneEvent?.(targetThreadId, event);
    }
    const shouldRefresh = !(isSuppressedRead || isOwnPriorityEcho) && SIDEBAR_REFRESH_METHODS.has(method);
    if (shouldRefresh) this.options.onScheduleSidebarRefresh?.(method);
    return this.result(method, targetThreadId, touched, shouldRefresh);
  };

  start = (): void => {
    if (this.running) return;
    this.running = true;
    this.ensureBeforeHistoryCommitFlusher();
    this.ensureFrameVisibilityListener();
    this.unsubscribeEvents = this.options.transport?.subscribeEvents?.(event => this.receive(event)) ?? null;
    // 按 6072e9be6 恢复（LP-0684）：旧位置 assets/harness/features/session/page-lifecycle.js:186；
    // pagehide 经 suspendPage 关闭宿主真实事件流后，pageshow 恢复前台时同步重建 transport.subscribeEvents，
    // 保证事件通道与宿主 Read-Over-WS 桥同时恢复，并同步绑定新 stream 避免旧 ensureStream 重复开流。
    this.unsubscribePageResume = subscribePageLifecycleResume(detail => {
      if (!this.running || !detail.online || !detail.hasSession) return;
      if (typeof document !== "undefined" && document.hidden) return;
      const closedState = typeof EventSource !== "undefined" ? EventSource.CLOSED : 2;
      if (protocolStream && protocolStream.readyState !== closedState) return;
      this.unsubscribeEvents?.();
      this.unsubscribeEvents = this.options.transport?.subscribeEvents?.(event => this.receive(event)) ?? null;
    });
    this.unsubscribePacer =
      this.options.transport?.bindStreamPacer?.(this.streamPacerStore) ??
      (this.options.hostStreamPacer?.registerListener
        ? bindHostStreamPacer(this.options.hostStreamPacer.registerListener, { ...(this.options.hostStreamPacer.options ?? {}), store: this.streamPacerStore })
        : null);
  };

  stop = (): void => {
    this.detachBeforeHistoryCommitFlusher();
    this.detachFrameVisibilityListener();
    if (this.frameHandle != null) clearTimeout(this.frameHandle);
    this.frameHandle = null;
    this.frameDeltas.clear();
    if (!this.running) return;
    this.running = false;
    this.unsubscribePageResume?.();
    this.unsubscribePageResume = null;
    this.unsubscribeEvents?.();
    this.unsubscribeEvents = null;
    this.unsubscribePacer?.();
    this.unsubscribePacer = null;
    this.heldDeltas.clear();
  };

  isRunning = (): boolean => this.running;
  dispose = (): void => this.stop();
}

export type WorkspaceEventsBridge = Pick<WorkspaceEventsBridgeImpl, keyof WorkspaceEventsBridgeImpl>;

/** 创建工作区实时事件投影桥，单向投影至 5 大 Store，绝不重写底层 WS / SharedWorker。 */
export function createWorkspaceEventsBridge(options: WorkspaceEventsBridgeOptions = {}): WorkspaceEventsBridge {
  return new WorkspaceEventsBridgeImpl(options);
}

export interface WorkspaceStreamLike {
  readonly readyState?: number;
  readonly hasContinuousCursor?: boolean;
}

export interface WorkspaceStreamSupervisorDeps {
  readonly getStream: () => WorkspaceStreamLike | null | undefined;
  readonly isTransportConnected: () => boolean;
  readonly isSoftReconnecting: () => boolean;
  readonly isForegroundReadsRetired: () => boolean;
  readonly setForegroundReadsRetired: (value: boolean) => void;
  readonly isSelectedThreadReadIncomplete: () => boolean;
  readonly isPageLeaving: () => boolean;
  readonly isDocumentHidden: () => boolean;
  readonly isSharedEventsAvailable: () => boolean;
  readonly isAuthenticated: () => boolean;
  readonly getRequestSignal: () => AbortSignal | { readonly aborted: boolean };
  readonly getStreamRetry: () => unknown;
  readonly setStreamRetry: (handle: unknown) => void;
  readonly getStreamBackoff: () => number;
  readonly setStreamBackoff: (delayMs: number) => void;
  readonly observeStreamOpen: () => boolean;
  readonly observeBackendAvailability: (available: boolean) => void;
  readonly superviseStreamLoss: (reason: string, disconnected: boolean) => void;
  readonly syncConnectionState: (
    source: unknown,
    options: { readonly preserveGrace?: boolean; readonly recoveryProbe?: boolean; readonly reason: string },
  ) => Promise<boolean>;
  readonly recoverOperations: () => void;
  readonly invalidateRecovery: () => void;
  readonly flushRecovery: () => void;
  readonly restartStream: () => void;
  readonly recordDiagnostic: (name: string, fields?: Readonly<Record<string, unknown>>) => void;
  readonly scheduleTimer?: (callback: () => void, delayMs: number) => unknown;
  readonly clearTimer?: (handle: unknown) => void;
}

// 按 6072e9be6 恢复（LP-0670）：旧位置 assets/harness/features/session/lifecycle.js:229-354
// 统一编排实时事件流 onopen（连续游标软重连不整页标脏重读）、onmessage 消费异常诊断捕获（stream.receiveError）与 CLOSED 外层指数退避重建流（1s~30s）。
export function createWorkspaceStreamSupervisor(deps: WorkspaceStreamSupervisorDeps) {
  const scheduleTimer = deps.scheduleTimer ?? ((cb: () => void, ms: number) => setTimeout(cb, ms));
  const clearTimer = deps.clearTimer ?? ((handle: unknown) => clearTimeout(handle as ReturnType<typeof setTimeout>));

  const cancelRetry = () => {
    const existing = deps.getStreamRetry();
    if (existing != null) {
      clearTimer(existing);
      deps.setStreamRetry(null);
    }
  };

  const handleReconnected = async (params: Readonly<Record<string, unknown>>): Promise<boolean> => {
    if (typeof params.initial !== "boolean") {
      deps.observeBackendAvailability(true);
      return true;
    }
    // 内层线路已经恢复时，撤销外层旧重试并重置退避，避免刚连上的 socket 又被旧定时器关闭。
    cancelRetry();
    deps.recordDiagnostic("stream.open", { phase: "open" });
    deps.setStreamBackoff(1000);
    // 必须在 observeStreamOpen() 清除 connectionReconnecting 之前采样软重连宽限态。
    const wasSoftReconnecting = deps.isTransportConnected() && deps.isSoftReconnecting();
    if (!deps.observeStreamOpen()) return true;
    const source = deps.getStream();
    const generation = deps.getRequestSignal();
    try {
      // 按 6072e9be6 恢复（LP-0095 / LP-0519 / LP-0652）：WS 重连已证实服务端可达，stream-open 探测须携带 recoveryProbe: true，
      // 避免替换掉 online 刚发出的恢复探测后被离线 15s 退避挡回并吞错，导致顶栏停在「连接中…」且写操作/查回执失败。
      const applied = await deps.syncConnectionState(source, { preserveGrace: wasSoftReconnecting, recoveryProbe: true, reason: "stream-open" });
      if (!applied || generation.aborted || source !== deps.getStream()) return true;
      deps.recoverOperations();
      const retiredReads = deps.isForegroundReadsRetired();
      const needsFullRefresh = !wasSoftReconnecting || retiredReads || source?.hasContinuousCursor !== true || deps.isSelectedThreadReadIncomplete();
      if (params.initial === true || !needsFullRefresh) {
        deps.flushRecovery();
      } else {
        deps.setForegroundReadsRetired(false);
        deps.invalidateRecovery();
      }
    } catch {
      // syncConnectionState 自身已按连接态规则处理失败与宽限，此处不向事件派发器冒泡未捕获拒绝。
    }
    return true;
  };

  const deliverSafely = (event: RuntimeServerEvent | null | undefined, dispatch: (event: RuntimeServerEvent) => void): void => {
    if (!event) return;
    try {
      dispatch(event);
    } catch (error) {
      // 避免单条事件处理异常冒泡中断整个事件流；只记录非敏感方法名与错误类型。（LP-0670 按 6072e9be6 恢复）
      deps.recordDiagnostic("stream.receiveError", {
        method: typeof event?.method === "string" ? event.method : "",
        errorType: error instanceof Error && error.name ? error.name : "Error",
      });
    }
  };

  const handleDisconnected = (reason: string, params: Readonly<Record<string, unknown>>): boolean => {
    deps.recordDiagnostic("stream.error", { phase: "failure", reason });
    if (params.serviceConnected === false) {
      deps.observeBackendAvailability(false);
    } else {
      deps.superviseStreamLoss(reason, true);
    }
    const closedReadyState = typeof EventSource !== "undefined" ? EventSource.CLOSED : 2;
    const source = deps.getStream();
    // 内层 channels.js（readyState !== CLOSED）自带 500ms 退避与增量游标；外层仅在流彻底 CLOSED 时才按 1s~30s 指数退避重建。
    if (source?.readyState !== closedReadyState || deps.getStreamRetry() != null) return true;
    if (deps.isPageLeaving() || (deps.isDocumentHidden() && !deps.isSharedEventsAvailable())) return true;
    const currentBackoff = deps.getStreamBackoff();
    const delay = typeof currentBackoff === "number" && currentBackoff >= 1000 ? currentBackoff : 1000;
    deps.setStreamBackoff(Math.min(delay * 2, 30000));
    deps.recordDiagnostic("stream.retry", { phase: "retry", delayMs: delay });
    const handle = scheduleTimer(() => {
      deps.setStreamRetry(null);
      if (!deps.isAuthenticated() || deps.isPageLeaving() || (deps.isDocumentHidden() && !deps.isSharedEventsAvailable())) return;
      deps.restartStream();
    }, delay);
    deps.setStreamRetry(handle);
    return true;
  };

  return {
    handleReconnected,
    deliverSafely,
    handleDisconnected,
    cancelRetry,
  };
}

// 按 6072e9be6 恢复（LP-0192）：旧位置 assets/harness/features/sidebar/list.js:1149-1167,2078-2097 & scripts/session-active-sync.test.mjs:338
// 隐藏态跳过侧栏 DOM 重排、仅同步过滤与桌面托盘未读角标，切回前台经 flushDeferredSidebarRender 一次性补绘，且纯跨页 storage 投影保持只读不回写 localStorage。
export const ELVES_FLUSH_DEFERRED_SIDEBAR_EVENT = "elves:flush-deferred-sidebar-render";

export interface DeferredSidebarRootElement {
  _sidebarHiddenDeferred?: boolean;
  _sidebarHiddenDeferredProjectionOnly?: boolean;
}

export interface SidebarHiddenRenderControllerDeps {
  readonly getDocument?: () => {
    readonly hidden?: boolean;
    readonly documentElement?: {
      readonly getAttribute?: (name: string) => string | null;
      readonly dataset?: { readonly pageHidden?: string };
    } | null;
  } | null;
  readonly getRoot: () => DeferredSidebarRootElement | null;
  readonly onHiddenSync?: () => void;
  readonly onRender: (options: { readonly projectionOnly: boolean }) => void;
}

function isHiddenDocState(doc: ReturnType<NonNullable<SidebarHiddenRenderControllerDeps["getDocument"]>>): boolean {
  if (!doc) return false;
  if (doc.hidden === true) return true;
  const el = doc.documentElement;
  if (!el) return false;
  if (typeof el.getAttribute === "function") return el.getAttribute("data-page-hidden") === "true";
  return el.dataset?.pageHidden === "true";
}

export function createSidebarHiddenRenderController(deps: SidebarHiddenRenderControllerDeps) {
  const resolveDoc = () => (deps.getDocument ? deps.getDocument() : typeof document !== "undefined" ? document : null);

  const requestRender = (options: { readonly projectionOnly?: boolean } = {}): boolean => {
    const projectionOnly = options.projectionOnly === true;
    const root = deps.getRoot();
    if (isHiddenDocState(resolveDoc())) {
      if (deps.onHiddenSync) deps.onHiddenSync();
      if (root) {
        root._sidebarHiddenDeferredProjectionOnly = root._sidebarHiddenDeferred
          ? root._sidebarHiddenDeferredProjectionOnly === true && projectionOnly
          : projectionOnly;
        root._sidebarHiddenDeferred = true;
      }
      return false;
    }
    if (root) {
      root._sidebarHiddenDeferred = false;
      root._sidebarHiddenDeferredProjectionOnly = false;
    }
    deps.onRender({ projectionOnly });
    return true;
  };

  const flushDeferred = (): boolean => {
    if (isHiddenDocState(resolveDoc())) return false;
    const root = deps.getRoot();
    if (!root || root._sidebarHiddenDeferred !== true) return false;
    const projectionOnly = root._sidebarHiddenDeferredProjectionOnly === true;
    root._sidebarHiddenDeferred = false;
    root._sidebarHiddenDeferredProjectionOnly = false;
    deps.onRender({ projectionOnly });
    return true;
  };

  return { requestRender, flushDeferred };
}
