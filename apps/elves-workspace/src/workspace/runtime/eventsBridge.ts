// 实时事件单向投影桥（eventsBridge.ts）：
// - 严禁重写底层 WebSocket / SharedWorker 传输：仅通过 RuntimeTransport.subscribeEvents 消费宿主 events-client.js 事件流；
// - 将服务端事件单向投影至 useSessionStore、useThreadLiveStore、useReceiptStore、useSidebarStore 与 streamPacerExternalStore；
// - 完整守住 5s 已读抑制、优先事项回声抑制、OPT-017 手动未读保护、队列单调版本门控与原生证据解锁 pending 回执语义。

import { acceptedSendItem } from "../../protocol/conversation/pending-state";
import { visibleQueueMessageKey } from "../../protocol/conversation/session-model";
import {
  MAIN_RECEIPT_OWNER_KEY,
  type RawProtocolRequest,
  type ReceiptOwnerKey,
  type ReceiptStoreHook,
  sideReceiptOwnerKey,
  useReceiptStore,
} from "../../stores/receiptStore";
import { type SidebarProjectGroup, type SidebarState, type SidebarThreadSummary, useSessionStore } from "../../stores/sessionStore";
import { type SidebarStoreHook, type UnreadBadgeSnapshotInput, useSidebarStore } from "../../stores/sidebarStore";
import { type StreamPacerExternalStore, bindHostStreamPacer, streamPacerExternalStore } from "../../stores/streamPacerStore";
import {
  type ThreadLiveStoreHook,
  type ThreadQueueEdit,
  type ThreadQueueMessage,
  type ThreadRecordLike,
  type ThreadStatusValue,
  type ThreadTurnItem,
  type ThreadTurnRecord,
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

const RECONNECT_MESSAGE_RE = /^Reconnecting(?:\.{3}|…)?\s+\d+\s*\/\s*\d+$/iu;
const ACTIVE_STATUS_SET = new Set<string>(["active", "inProgress", "running"]);
const IDLE_SETTLED_STATUS_SET = new Set<string>(["idle", "completed", "failed", "interrupted"]);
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
  readonly isFollowingMessages?: (threadId: string) => boolean;
  readonly isDocumentHidden?: () => boolean;
  readonly resolveOwnerKeysForThread?: (threadId: string) => readonly ReceiptOwnerKey[];
  readonly onUnauthorized?: () => void;
  readonly onScheduleSidebarRefresh?: (reason: string) => void;
  readonly onReaderEvent?: (event: RuntimeServerEvent) => void;
  readonly onWorkspaceChanged?: (watchId?: string) => void;
  readonly onSettingsChanged?: (params: Readonly<Record<string, unknown>>) => void;
  readonly onRelatedThreadsChanged?: (parentThreadId: string | null, closedIds: readonly string[], params: Readonly<Record<string, unknown>>) => void;
  readonly onScheduledMessagesChanged?: (threadId: string | null, params: Readonly<Record<string, unknown>>) => void;
  readonly onConversationNaming?: (params: Readonly<Record<string, unknown>>) => void;
  readonly onThreadDeleted?: (threadId: string) => void;
  readonly onThreadReverted?: (threadId: string, params: Readonly<Record<string, unknown>>) => void;
  readonly onReconnectRefresh?: () => void;
  readonly onResyncAll?: () => void;
  readonly onResyncThread?: (threadId: string) => void;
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

function applyItemDeltaToTurns(
  existingTurns: readonly ThreadTurnRecord[],
  turnId: string,
  method: string,
  params: Record<string, unknown>,
): ThreadTurnRecord | null {
  const itemId = asText(params.itemId);
  const delta = asString(params.delta) ?? "";
  if (!itemId || (!delta && method !== "item/reasoning/summaryPartAdded" && method !== "item/fileChange/patchUpdated")) return null;
  const currentTurn = getOrCreateTurn(existingTurns, turnId);
  const items = [...currentTurn.items];
  let idx = items.findIndex(entry => entry.id === itemId);
  let item: Record<string, unknown>;
  if (idx < 0) {
    item = { id: itemId, type: DELTA_ITEM_TYPES.find(([token]) => method.includes(token))?.[1] ?? "agentMessage", status: "inProgress" };
    idx = items.length;
    items.push(item as ThreadTurnItem);
  } else {
    const prev = items[idx] as ThreadTurnItem;
    if (normalizeThreadStatusType(prev.status) === "completed" || prev.remoteItemCompleted === true) return null;
    item = { ...prev };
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
    const prevText = asString(prevPart) ?? asString(asRecord(prevPart).text) ?? "";
    parts[partIdx] = prevPart && typeof prevPart === "object" ? { ...asRecord(prevPart), text: prevText + delta } : prevText + delta;
    item[field] = parts;
  } else if (method === "item/fileChange/patchUpdated") {
    item.changes = params.changes;
  } else {
    item.text = `${asString(item.text) ?? ""}${delta}`;
  }
  items[idx] = item as ThreadTurnItem;
  return { ...currentTurn, items };
}

function upsertTurnItem(
  existingTurns: readonly ThreadTurnRecord[],
  turnId: string,
  method: string,
  params: Record<string, unknown>,
  incoming: ThreadTurnItem,
): ThreadTurnRecord {
  const currentTurn = getOrCreateTurn(existingTurns, turnId);
  const items = [...currentTurn.items];
  const nextItem: ThreadTurnItem = {
    ...incoming,
    ...compactRecord({
      status: incoming.status ?? (method === "item/completed" ? "completed" : method === "item/started" ? "inProgress" : undefined),
      remoteItemCompleted: method === "item/completed" ? true : undefined,
      completed: incoming.type === "contextCompaction" && (method === "item/started" || method === "item/completed") ? method === "item/completed" : undefined,
      startedAtMs: asOptionalNumber(params.startedAtMs),
      completedAtMs: asOptionalNumber(params.completedAtMs),
    }),
  };
  let idx = items.findIndex(entry => entry.id === nextItem.id);
  if (idx < 0 && nextItem.type === "userMessage" && typeof nextItem.clientId === "string") {
    idx = items.findIndex(entry => entry.remotePendingInput === true && entry.clientId === nextItem.clientId);
  }
  if (idx >= 0) items[idx] = { ...items[idx], ...nextItem };
  else items.push(nextItem);
  return { ...currentTurn, items };
}

class WorkspaceEventsBridgeImpl {
  private readonly options: WorkspaceEventsBridgeOptions;
  private unsubscribeEvents: (() => void) | null = null;
  private unsubscribePacer: (() => void) | null = null;
  private running = false;

  constructor(options: WorkspaceEventsBridgeOptions) {
    this.options = options;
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
  private isHidden = () =>
    typeof this.options.isDocumentHidden === "function" ? this.options.isDocumentHidden() : typeof document !== "undefined" && document.hidden === true;

  private resolveOwners(threadId: string): readonly ReceiptOwnerKey[] {
    if (typeof this.options.resolveOwnerKeysForThread === "function") return this.options.resolveOwnerKeysForThread(threadId);
    const owners: ReceiptOwnerKey[] = [];
    if (this.getSelectedId() === threadId) owners.push(MAIN_RECEIPT_OWNER_KEY);
    const sideKey = sideReceiptOwnerKey(threadId);
    if (this.receiptStore.getState().owners[sideKey] || owners.length === 0) owners.push(sideKey);
    return owners;
  }

  private resolvePendingIfMatched(threadId: string, items: readonly ThreadTurnItem[], queued?: readonly ThreadQueueMessage[]): boolean {
    let resolved = false;
    for (const ownerKey of this.resolveOwners(threadId)) {
      const pending = this.receiptStore.getState().owners[ownerKey]?.pending;
      if (!pending || pending.threadId !== threadId) continue;
      if (
        items.some(item => itemMatchesClientId(item, pending.clientMessageId)) ||
        (queued?.some(msg => queueMessageClientId(msg) === pending.clientMessageId) ?? false)
      ) {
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

  private ingestQueue(
    threadId: string,
    source: Record<string, unknown>,
    defaultEmpty: boolean,
    touched: Set<TouchedStoreName>,
  ): readonly ThreadQueueMessage[] | undefined {
    const queuedMessages = Array.isArray(source.queuedMessages) ? (source.queuedMessages as ThreadQueueMessage[]) : defaultEmpty ? [] : undefined;
    const queuedEdits = Array.isArray(source.queuedEdits) ? (source.queuedEdits as ThreadQueueEdit[]) : defaultEmpty ? [] : undefined;
    this.threadLiveStore.getState().ingestQueueSnapshot(threadId, {
      queuedMessages,
      queuedEdits,
      queueEpoch: asString(source.queueEpoch) ?? null,
      queueRevision: asOptionalNumber(source.queueRevision) ?? null,
      authoritative: false,
      updatedAt: this.now(),
    });
    touched.add("threadLive");
    return queuedMessages;
  }

  private clearThreadLiveRuntime(threadId: string, touched: Set<TouchedStoreName>): void {
    this.threadLiveStore.getState().removeThread(threadId);
    this.streamPacerStore.clearThreadPacerEntries(threadId);
    addTouched(touched, "threadLive", "streamPacer", "receipt");
  }

  private handleGlobalEvent(method: string, params: Record<string, unknown>, touched: Set<TouchedStoreName>): EventsBridgeDispatchResult | null {
    if (method === "workspace/changed") {
      this.options.onWorkspaceChanged?.(asOptionalString(params.watchId));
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
      this.options.onConnectionFluctuation?.(asText(params.reason) ?? "offline", params);
      return this.result(method, null, touched);
    }
    if (method === "remote/unauthorized" || method === "remote/disconnected" || method === "remote/reconnected") {
      const available = method === "remote/reconnected";
      const serviceConnected = method === "remote/unauthorized" ? false : (asBoolean(params.serviceConnected) ?? available);
      if (method === "remote/unauthorized") {
        // 设备 401 也可能只是本机 Cookie 续签，只有鉴权控制器核对身份后才可清除现场。
        this.options.onUnauthorized?.();
        return this.result(method, null, touched);
      } else if (available) {
        this.options.onStreamActivity?.(this.now(), method);
        // 若连接生命周期编排层接管重连（由 protocol/session/lifecycle 决定增量游标续接或全量补读），不盲目标脏引起整页闪烁。
        if (this.options.onReconnected?.(params) === true) {
          return this.result(method, null, touched);
        }
        this.threadLiveStore.getState().markThreadStale(null);
        touched.add("threadLive");
        this.options.onReconnectRefresh?.();
      } else {
        // 若连接生命周期编排层接管断流并进入 4.5s～6s 软重连宽限态，保持界面交互与 connected=true 不中断。
        if (this.options.onDisconnected?.(asText(params.reason) ?? "stream-error", params) === true) {
          return this.result(method, null, touched);
        }
        this.streamPacerStore.clearAllPacerEntries();
        touched.add("streamPacer");
      }
      this.sessionStore.getState().syncFromCoreState({ connected: serviceConnected, transportConnected: available });
      touched.add("session");
      return this.result(method, null, touched);
    }
    if (method === "remote/resync") {
      const tid = asText(params.threadId);
      if (tid) this.streamPacerStore.clearThreadPacerEntries(tid);
      else this.streamPacerStore.clearAllPacerEntries();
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
      const closedIds = asArray(params.closedThreadIds).filter((id): id is string => typeof id === "string");
      this.options.onRelatedThreadsChanged?.(threadId, closedIds, params);
      this.options.onScheduleSidebarRefresh?.(method);
      return this.result(method, threadId, touched, true);
    }
    if (method === "thread/deleted" && threadId) {
      this.clearThreadLiveRuntime(threadId, touched);
      this.receiptStore.getState().removeOwner(sideReceiptOwnerKey(threadId));
      this.receiptStore.getState().removeConfirmedMessages(MAIN_RECEIPT_OWNER_KEY, [threadId]);
      this.sidebarStore.getState().resolveDeletionOutcome(threadId, { ok: true, deleted: true, threadId, receiptState: "completed" });
      touched.add("sidebar");
      this.options.onThreadDeleted?.(threadId);
      this.options.onScheduleSidebarRefresh?.(method);
      return this.result(method, threadId, touched, true);
    }
    if (threadId && this.sidebarStore.getState().isThreadDeleted(threadId)) return this.result(method, threadId, touched, false, true);
    if (method === "claude/history/updated" && threadId) return this.handleClaudeHistory(threadId, params, touched);
    if (method === "remote/requestsChanged" || method === "serverRequest/resolved" || method === "remote/asyncQuestionsChanged") {
      if (threadId) this.applyProtocolRequestsEvent(method, threadId, params, touched);
      this.options.onScheduleSidebarRefresh?.(method);
      return this.result(method, threadId, touched, true);
    }
    if (method === "thread/queue/changed") {
      if (threadId && this.resolvePendingIfMatched(threadId, [], this.ingestQueue(threadId, params, true, touched))) touched.add("receipt");
      return this.result(method, threadId, touched);
    }
    if (method === "remote/threadReverted" && threadId) {
      this.clearThreadLiveRuntime(threadId, touched);
      for (const ownerKey of this.resolveOwners(threadId)) {
        this.receiptStore.getState().clearPending(ownerKey);
        this.receiptStore.getState().clearDeferredErrors(ownerKey);
      }
      this.options.onThreadReverted?.(threadId, params);
      return this.result(method, threadId, touched);
    }
    return null;
  }

  private applyProtocolRequestsEvent(method: string, threadId: string, params: Record<string, unknown>, touched: Set<TouchedStoreName>): void {
    const authEpoch = this.options.transport?.getAuthEpoch?.();
    const store = this.receiptStore.getState();
    for (const ownerKey of this.resolveOwners(threadId)) {
      if (method === "serverRequest/resolved" && params.requestId !== undefined) {
        if (store.resolveRequest(ownerKey, params.requestId as string | number)) touched.add("receipt");
      } else if (Array.isArray(params.requests)) {
        if (
          store.ingestProtocolRequests(ownerKey, params.requests as RawProtocolRequest[], {
            partition: method === "remote/asyncQuestionsChanged" ? "async" : "blocking",
            threadId,
            requestsEpoch: asString(params.requestsEpoch) ?? null,
            requestsRevision: asOptionalNumber(params.requestsRevision) ?? null,
            authEpoch,
          })
        )
          touched.add("receipt");
      }
    }
  }

  private handleClaudeHistory(threadId: string, params: Record<string, unknown>, touched: Set<TouchedStoreName>): EventsBridgeDispatchResult {
    const threadObj = asRecord(params.thread);
    const turns = asArray<ThreadTurnRecord>(params.turns);
    const turnIds = Array.isArray(params.turnIds) ? params.turnIds.filter((id): id is string => typeof id === "string" && id.length > 0) : undefined;
    if (!params.preview && threadObj.id === threadId) {
      const { queuedMessages, queuedEdits, queueEpoch, queueRevision, ...meta } = threadObj;
      const nowMs = this.now();
      if (this.threadLiveStore.getState().ingestThreadMeta(threadId, { ...(meta as Partial<ThreadRecordLike>), updatedAt: nowMs })) touched.add("threadLive");
      // 同步更新切片状态与外部占用，防止 Claude 轮次完成后 slice.status 滞留 active 导致输入框停在停止按钮态。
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
          for (const ownerKey of this.resolveOwners(threadId)) {
            this.receiptStore.getState().setActivity(ownerKey, { busy: false, stopping: false, activeTurnId: null }, authEpoch);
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
    if (turns.length > 0) {
      if (
        this.threadLiveStore
          .getState()
          .ingestTurnsPatch(threadId, { mode: "upsert", turns, ...(turnIds ? { order: turnIds } : {}), fromLiveTail: true, updatedAt: this.now() })
      ) {
        touched.add("threadLive");
      }
      if (
        this.resolvePendingIfMatched(
          threadId,
          turns.flatMap(t => asArray<ThreadTurnItem>(t.items)),
        )
      )
        touched.add("receipt");
    }
    const refresh = !params.preview;
    if (refresh) this.options.onScheduleSidebarRefresh?.("claude/history/updated");
    return this.result("claude/history/updated", threadId, touched, refresh);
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
    const patchMeta = (patch: Partial<ThreadRecordLike>) => {
      if (this.threadLiveStore.getState().ingestThreadMeta(targetThreadId, { ...patch, updatedAt: this.now() })) touched.add("threadLive");
    };
    if (method === "remote/sidebarChanged" && params.reason === "unread") {
      if (targetThreadId === ctx.selectedId) this.sidebarStore.getState().holdManualUnread(targetThreadId, ctx.scope);
      patchSummary(item => ({ ...item, hasUnreadTurn: true, unread: true }));
    } else if (method === "remote/sidebarChanged" && params.reason === "read" && !ctx.isSuppressedRead) {
      this.sidebarStore.getState().clearManualUnreadHold(targetThreadId, ctx.scope);
      patchSummary(item => ({ ...item, hasUnreadTurn: false, unread: false }));
    } else if ((method === "thread/readState/updated" || method === "thread/readState/changed") && !ctx.suppressHeldRead) {
      const unread = asRecord(params.readState).firstUnread !== null;
      patchSummary(item => ({ ...item, hasUnreadTurn: unread, unread }));
    } else if (method === "thread/tokenUsage/updated" && Object.hasOwn(params, "tokenUsage")) {
      // 用量事件可以不带 turnId，也可以明确清空；不能等到下一次打开会话才读取。
      patchMeta({ tokenUsage: params.tokenUsage });
    } else if (method === "thread/name/updated" && (typeof params.name === "string" || typeof params.title === "string")) {
      const nextTitle = typeof params.name === "string" ? params.name : (params.title as string);
      patchMeta({ title: nextTitle });
      patchSummary(item => ({ ...item, title: nextTitle }));
    } else if (method === "thread/settings/updated") {
      patchMeta(
        compactRecord({
          fastMode: asBoolean(params.fastMode),
          permissionMode: asString(params.permissionMode),
          permissionRevision: asOptionalNumber(params.permissionRevision),
        }) as Partial<ThreadRecordLike>,
      );
    } else if (method === "remote/sideIdleReleased") {
      patchMeta({ sideIdleReleased: true });
    } else if (method === "thread/status/changed") {
      const unread =
        IDLE_SETTLED_STATUS_SET.has(ctx.statusType) &&
        params.passiveSettled === true &&
        (targetThreadId !== ctx.selectedId || !(this.options.isFollowingMessages?.(targetThreadId) ?? true) || this.isHidden());
      if (this.threadLiveStore.getState().ingestStatus(targetThreadId, { status: (params.status ?? null) as ThreadStatusValue, updatedAt: this.now() }))
        touched.add("threadLive");
      if (IDLE_SETTLED_STATUS_SET.has(ctx.statusType)) {
        const authEpoch = this.options.transport?.getAuthEpoch?.();
        for (const ownerKey of this.resolveOwners(targetThreadId)) {
          this.receiptStore.getState().setActivity(ownerKey, { busy: false, stopping: false, activeTurnId: null }, authEpoch);
        }
        touched.add("receipt");
      }
      patchSummary(item => ({ ...item, status: params.status, ...(unread ? { hasUnreadTurn: true, unread: true } : {}) }));
    }
  }

  private commitTurnActivity(
    threadId: string,
    status: ThreadStatusValue,
    busy: boolean,
    activeTurnId: string | null,
    unread: boolean,
    touched: Set<TouchedStoreName>,
    deferredError?: { readonly turnId: string; readonly message: string; readonly code: number | null },
  ): void {
    const authEpoch = this.options.transport?.getAuthEpoch?.();
    const nowMs = this.now();
    this.threadLiveStore.getState().ingestStatus(threadId, { status, updatedAt: nowMs });
    for (const ownerKey of this.resolveOwners(threadId)) {
      this.receiptStore.getState().setActivity(ownerKey, { busy, stopping: false, activeTurnId }, authEpoch);
      if (deferredError) this.receiptStore.getState().pushDeferredError(ownerKey, { ...deferredError, threadId, createdAt: nowMs, authEpoch });
    }
    patchSidebarSummary(this.sessionStore, this.sidebarStore, threadId, item => ({
      ...item,
      status,
      ...(unread ? { hasUnreadTurn: true, unread: true } : {}),
    }));
    addTouched(touched, "receipt", "sidebar");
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
    const upsertTurn = (
      turn: ThreadTurnRecord,
      compaction?: { readonly active: boolean; readonly completed: boolean; readonly turnId: string; readonly itemId: string; readonly updatedAt: number },
      extra?: { readonly sessionPlan?: readonly unknown[] | null },
    ) => {
      this.threadLiveStore.getState().ingestTurnsPatch(targetThreadId, {
        mode: "upsert",
        turns: [turn],
        ...(compaction ? { compaction } : {}),
        ...(extra?.sessionPlan !== undefined ? { sessionPlan: extra.sessionPlan } : {}),
        fromLiveTail: true,
        updatedAt: this.now(),
      });
      touched.add("threadLive");
    };
    if (method === "turn/started" || method === "turn/completed") {
      const started = method === "turn/started";
      if (started) this.sidebarStore.getState().clearManualUnreadHold(targetThreadId, ctx.scope);
      const existing = existingTurns.find(entry => entry.id === turnId);
      const nextStatus: ThreadStatusValue = started ? "inProgress" : ((turnObj.error ? "failed" : (turnObj.status ?? "completed")) as ThreadStatusValue);
      const turnRecord: ThreadTurnRecord = {
        ...(existing ?? { id: turnId, items: [] }),
        ...(turnObj as Partial<ThreadTurnRecord>),
        id: turnId,
        status: nextStatus,
        items: Array.isArray(turnObj.items) ? (turnObj.items as ThreadTurnItem[]) : (existing?.items ?? []),
        ...(started && typeof params.startedAtMs === "number" ? { turnStartedAtMs: params.startedAtMs } : {}),
        ...(!started && typeof params.completedAtMs === "number" ? { turnCompletedAtMs: params.completedAtMs } : {}),
      };
      upsertTurn(turnRecord);
      if (started) this.resolvePendingIfMatched(targetThreadId, turnRecord.items);
      const unread = !started && (targetThreadId !== ctx.selectedId || !(this.options.isFollowingMessages?.(targetThreadId) ?? true) || this.isHidden());
      this.commitTurnActivity(targetThreadId, started ? { type: "active" } : nextStatus, started, started ? turnId : null, unread, touched);
      return;
    }
    if ((method === "item/started" || method === "item/completed") && params.item && typeof params.item === "object") {
      const incoming = params.item as ThreadTurnItem;
      const compaction =
        incoming.type === "contextCompaction"
          ? { active: method === "item/started", completed: method === "item/completed", turnId, itemId: incoming.id, updatedAt: this.now() }
          : undefined;
      upsertTurn(upsertTurnItem(existingTurns, turnId, method, params, incoming), compaction);
      if (this.resolvePendingIfMatched(targetThreadId, [incoming])) touched.add("receipt");
      return;
    }
    if ((method === "turn/plan/updated" && Array.isArray(params.plan)) || method === "turn/diff/updated") {
      const base = getOrCreateTurn(existingTurns, turnId);
      if (method === "turn/plan/updated" && Array.isArray(params.plan)) {
        const isClaudeThread = targetThreadId.startsWith("claude:");
        upsertTurn({ ...base, plan: params.plan }, undefined, isClaudeThread ? { sessionPlan: params.plan } : undefined);
      } else {
        upsertTurn({ ...base, diff: params.diff });
      }
      return;
    }
    if (nativeError) {
      if (nativeError.terminal) {
        const base = existingTurns.find(entry => entry.id === turnId) ?? { id: turnId, items: [] };
        upsertTurn({ ...base, status: "failed", error: nativeError.turnError, turnCompletedAtMs: this.now() });
        this.commitTurnActivity(targetThreadId, "failed", false, null, true, touched, { turnId, message: nativeError.message, code: nativeError.statusCode });
      } else if (nativeError.retryItem) {
        upsertTurn(upsertTurnItem(existingTurns, turnId, "item/started", params, nativeError.retryItem));
      }
      return;
    }
    // 对齐原样迁移真源 protocol/conversation/live-ingest.ts:163：覆盖所有小写 /delta（item/agentMessage/delta、item/plan/delta 等）
    // 与大驼峰 *Delta 增量事件，以及 summaryPartAdded / patchUpdated。
    if (params.itemId && (params.delta != null || method === "item/reasoning/summaryPartAdded" || method === "item/fileChange/patchUpdated")) {
      const updated = applyItemDeltaToTurns(existingTurns, turnId, method, params);
      if (updated) upsertTurn(updated);
    }
  }

  receive = (event: RuntimeServerEvent | null | undefined): EventsBridgeDispatchResult => {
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
    }
    const shouldRefresh = !(isSuppressedRead || isOwnPriorityEcho) && SIDEBAR_REFRESH_METHODS.has(method);
    if (shouldRefresh) this.options.onScheduleSidebarRefresh?.(method);
    return this.result(method, targetThreadId, touched, shouldRefresh);
  };

  start = (): void => {
    if (this.running) return;
    this.running = true;
    this.unsubscribeEvents = this.options.transport?.subscribeEvents?.(event => this.receive(event)) ?? null;
    this.unsubscribePacer =
      this.options.transport?.bindStreamPacer?.(this.streamPacerStore) ??
      (this.options.hostStreamPacer?.registerListener
        ? bindHostStreamPacer(this.options.hostStreamPacer.registerListener, { ...(this.options.hostStreamPacer.options ?? {}), store: this.streamPacerStore })
        : null);
  };

  stop = (): void => {
    if (!this.running) return;
    this.running = false;
    this.unsubscribeEvents?.();
    this.unsubscribeEvents = null;
    this.unsubscribePacer?.();
    this.unsubscribePacer = null;
  };

  isRunning = (): boolean => this.running;
  dispose = (): void => this.stop();
}

export type WorkspaceEventsBridge = Pick<WorkspaceEventsBridgeImpl, keyof WorkspaceEventsBridgeImpl>;

/** 创建工作区实时事件投影桥，单向投影至 5 大 Store，绝不重写底层 WS / SharedWorker。 */
export function createWorkspaceEventsBridge(options: WorkspaceEventsBridgeOptions = {}): WorkspaceEventsBridge {
  return new WorkspaceEventsBridgeImpl(options);
}
