import { handleRemoteChannelEvent } from "../../../../../assets/harness/channels.js";
import { receiveDiagnosticRequest } from "../../../../../assets/harness/diagnostics.js";
import { notice } from "../ui/host-hooks";
import {
  loadSidebar,
  receiveSharedSettings,
  refreshSkillCatalog as defaultRefreshSkillCatalog,
  renderSidebar,
  requireAuthentication,
  resolvePending,
} from "../core/actions";
import { dispatchToSubscribedPanes, getMainConversationPane, getSubscribedConversationPanes, readMainSessionState } from "../core/pane-registry";
import { getConnected, noteCodexAvailability, session } from "../core/state";
import { readCache, transcriptCache } from "../core/stores";
import { applyBlockingRequestsSnapshot, invalidateBlockingRequests, syncAsyncQuestionsInBlockingState } from "../approval-requests";
import { blockingRequestState } from "../approval-state";
import { rememberRemoteFastPreference } from "../composer/model-catalog";
import { rememberPermissionSelection } from "../composer/options-state";
import { sending } from "../composer/send-state";
import { receiveCompactionLifecycle } from "./compaction";
import { scheduleSidebarRefresh } from "./event-sync";
import { clearThreadInlineError, normalizeDisplayedTurnItems, normalizeDisplayedUserMessage, setRecentHistoryPage } from "./history-state";
import { applyAnchoredCompactionsToLiveStore, ingestBackgroundThreadEvent, pruneLiveStoreBranch } from "./live-ingest";
import { markLiveThreadStale, removeLiveThreadStore } from "./live-store";
import { visibleQueueMessageKey } from "./session-model";
import { flushStreamPacer } from "./stream-pacer";
import { WINDOW_MODES } from "./windowed-transcript";
import { acceptedSendItem } from "./pending-state";
import { receiptActivityForThread } from "./receipt-context";
import { receiptForPayload } from "./receipt-registry";
import {
  abortIdleMessageEdit,
  cancelPendingTranscriptPersist,
  clearCompletedLocalEditReverts,
  consumeLocalEditRevertEcho,
  editingMessage,
  isLocalMessageEditInFlight,
  markMessageEditApplied,
  noteLocalEditReverted,
  setEditingMessage,
  settleLocalEditRevertAfterApply,
} from "../messages/message-edit";
import { isSubagentItem } from "../messages/subagents";
import { clearSentMessageDisplays, retiredSendPayloads } from "../queue/sent-display";
import { backendAvailable, privateInputScope } from "../session/capabilities";
import { stream, withRecoveryErrorSilence } from "../session/connection-state";
import { relatedMenuTimer, relatedSessionView, setRelatedMenuTimer } from "../session/related-state";
import { retireNativeSideThreads } from "../session/related";
import { readScope, threadDisplayKey, threadDisplays } from "../session/thread-cache";
import {
  applySidebarThreadOutcome,
  applySidebarThreadQueue,
  applySidebarThreadReadState,
  applySidebarThreadStarted,
  applySidebarThreadStatus,
  applySidebarThreadTitle,
  clearManualUnreadHold,
  holdManualUnread,
  isManualUnreadHeld,
  markSidebarThreadReadLocally,
  markSidebarThreadUnreadLocally,
  sidebarDeferredReadRefreshIds,
  sidebarPriorityRefreshSuppressions,
  sidebarReadRefreshSuppressions,
} from "../sidebar/list-state";
import { rememberBackgroundThreadDisplay } from "../session/thread-display";
import { sessionMenu, sessionTools } from "../session/shell-hooks";
import { threadDeleted } from "../sidebar/deletion-state";
import { applyThreadDeletion } from "../sidebar/thread-deletion";

// 按 6072e9be6 恢复（LP-0006）：旧位置 assets/harness/core/actions.js:253 & assets/harness/features/messages/message-edit.js:724 & assets/harness/features/session/connection.js:257,264
export const CONVERSATION_EVENTS_REQUIRED_HOST_HOOKS = Object.freeze([
  "refreshSkillCatalog",
  "applyMessageEditProgress",
  "refreshConnectedSession",
  "setConnection",
] as const);

let eventsHostHooks: any = {
  refreshSkillCatalog: defaultRefreshSkillCatalog,
};
export function registerConversationEventsHostHooks(hooks: any = {}): void {
  eventsHostHooks = { ...eventsHostHooks, ...hooks };
}
export function getConversationEventsHostHooks(): Readonly<Record<string, any>> {
  return eventsHostHooks;
}
export function createWorkspaceConversationEventsHostHooks(deps: {
  readonly refreshSkillCatalog: () => Promise<unknown> | unknown;
  readonly applyMessageEditProgress: (threadId: string, stage: string) => void;
  readonly refreshConnectedSession: (...args: any[]) => Promise<unknown> | unknown;
  readonly setConnection: (value?: any, opts?: any) => any;
}) {
  return {
    refreshSkillCatalog: () => Promise.resolve(deps.refreshSkillCatalog()),
    applyMessageEditProgress: (threadId: string, stage?: string) => deps.applyMessageEditProgress(threadId, typeof stage === "string" ? stage : ""),
    refreshConnectedSession: (...args: any[]) => Promise.resolve(deps.refreshConnectedSession(...args)),
    setConnection: (value?: any, opts?: any) => deps.setConnection(value, opts),
  };
}
const refreshSkillCatalog = (...args: any[]) =>
  Promise.resolve(
    typeof eventsHostHooks.refreshSkillCatalog === "function" ? eventsHostHooks.refreshSkillCatalog(...args) : defaultRefreshSkillCatalog(...args),
  );
const retireScheduledMessageRead = (...args: any[]) => eventsHostHooks.retireScheduledMessageRead?.(...args);
const refreshConnectedSession = (...args: any[]) => Promise.resolve(eventsHostHooks.refreshConnectedSession?.(...args));
const setConnection = (...args: any[]) => eventsHostHooks.setConnection?.(...args);
const applyMessageEditProgress = (...args: any[]) => eventsHostHooks.applyMessageEditProgress?.(...args);

const reconnectMessagePattern: any = /^Reconnecting(?:\.{3}|…)?\s+\d+\s*\/\s*\d+$/iu;

function dispatchBusEvent(threadId?: any, packet?: any, dispatched: any = null): any {
  const eventName: any = packet?.event?.method || packet?.kind || "bus.event";
  const targetId: any = typeof threadId === "string" && threadId ? threadId : null;
  return dispatchToSubscribedPanes(targetId, (pane: any) => pane.handleBusEvent?.(packet), { includeMain: true, eventName, dispatched });
}

function seedOptionsForThread(threadId?: any): any {
  if (typeof threadId !== "string" || !threadId) {
    return {
      ensureForActivePane: false,
      initialThread: null,
      initialTurns: null,
      initialTranscriptEvents: null,
      initialPartialItems: null,
      initialSessionPlan: undefined,
      initialClaudeOrder: null,
      initialSideHistoryVersion: null,
      initialQueueSnapshotVersion: null,
      initialRetiredQueueEpochs: null,
    };
  }
  const subscribed: any = getSubscribedConversationPanes(threadId, { includeMain: true });
  // 优先选择已初始化且轮次最完整的非分离窗口订阅面板做冷启动种子：
  // 1) ARCH-004 Phase 4（P0-1）：跳过处于 detached-window 的面板，防止用历史中间片段冷建出残缺 liveStore；
  // 2) 避免主面板 force 重载清空 turns 期间把兄弟面板抹空。
  let seed: any = null;
  let liveEligibleCount: any = 0;
  for (const candidate of subscribed) {
    if (!candidate?.state) continue;
    if (candidate.windowController?.mode === WINDOW_MODES.DETACHED) {
      continue;
    }
    liveEligibleCount++;
    if (!seed) {
      seed = candidate;
      continue;
    }
    const candInit = candidate.state.historyInitialized === true;
    const seedInit = seed.state.historyInitialized === true;
    const candSize: any = candidate.state.turns?.size || 0;
    const seedSize: any = seed.state.turns?.size || 0;
    if ((candInit && !seedInit) || (candInit === seedInit && candSize > seedSize)) {
      seed = candidate;
    }
  }
  const seedTurns: any = seed?.state?.turns;
  const seedEvents: any = seed?.state?.transcriptEvents;
  const seedPartial: any = seed?.state?.partialItems;
  const seedRetiredEpochs: any = seed?.state?.retiredQueueEpochs;
  return {
    ensureForActivePane: liveEligibleCount > 0,
    initialThread: seed?.state?.thread?.id === threadId ? seed.state.thread : null,
    initialTurns: seedTurns && typeof seedTurns.values === "function" ? seedTurns : null,
    initialTranscriptEvents: seedEvents && typeof seedEvents.values === "function" && seedEvents.size ? seedEvents : null,
    initialPartialItems: seedPartial && typeof seedPartial.values === "function" && seedPartial.size ? seedPartial : null,
    initialSessionPlan: seed?.state?.sessionPlan !== undefined ? seed.state.sessionPlan : undefined,
    initialClaudeOrder: Array.isArray(seed?.state?.claudeOrder) ? seed.state.claudeOrder : null,
    initialSideHistoryVersion: typeof seed?.state?.sideHistoryVersion === "number" ? seed.state.sideHistoryVersion : null,
    initialQueueSnapshotVersion: seed?.state?.queueSnapshotVersion ? { ...seed.state.queueSnapshotVersion } : null,
    initialRetiredQueueEpochs: seedRetiredEpochs && typeof seedRetiredEpochs[Symbol.iterator] === "function" ? [...seedRetiredEpochs] : null,
  };
}

function ingestForThread(scope?: any, threadId?: any, event?: any, params?: any, extra: any = {}): any {
  if (!scope || typeof threadId !== "string" || !threadId) {
    return false;
  }
  const { selectedId } = readMainSessionState();
  const seed: any = seedOptionsForThread(threadId);
  return ingestBackgroundThreadEvent(scope, event, params, {
    selectedId,
    allowSelected: true,
    ...seed,
    ...extra,
  });
}

function receiveClaudeHistory(params?: any, dispatched: any = null): any {
  const id: any = params.threadId;
  const scope: any = privateInputScope(session);
  const { selectedId } = readMainSessionState();
  const claudeEvent: any = { method: "claude/history/updated", params };
  if (id !== selectedId) {
    const ingestResult: any = ingestForThread(scope, id, claudeEvent, params);
    dispatchBusEvent(id, { kind: "event", event: claudeEvent, params, ingestResult }, dispatched);
    if (!params.preview) scheduleSidebarRefresh();
    return;
  }
  if (!params.thread || params.thread.id !== id || !Array.isArray(params.turns)) return;

  // 用户要求（2026-12-03）：Claude 权威快照已携带本次编辑确认的新消息时，立即在同一帧内原位退出编辑态、清理旧分支并接替正文：
  // 1) 未带回本次编辑确认的新消息时，暂不写入 liveStore 或刷新主面板，保住行内编辑框与分阶段进度；
  // 2) 带回确认新消息时，先退出编辑态并在共享 liveStore 上裁剪旧分支，再经单源路径合并与同帧渲染。
  const activeEditReceipt: any = receiptForPayload({ threadId: id });
  const hasLocalEditor: any = typeof editingMessage !== "undefined" && editingMessage?.threadId === id;
  const hasEditReceipt: any = activeEditReceipt?.action === "editMessage" && activeEditReceipt.payload?.threadId === id;
  const localEditInFlight: any = !params.preview && (hasLocalEditor || hasEditReceipt) && isLocalMessageEditInFlight(id, activeEditReceipt);
  let confirmedEditHandoff: any = false;
  let prunedEditTurnIds: any = null;
  if (localEditInFlight) {
    const activeEditClientId: any =
      (hasLocalEditor ? editingMessage.clientUserMessageId : null) ||
      (hasEditReceipt ? (activeEditReceipt.payload?.clientUserMessageId ?? activeEditReceipt.confirmationClientUserMessageId) : null) ||
      null;
    const confirmedEditTurn: any =
      typeof activeEditClientId === "string" && activeEditClientId
        ? params.turns.find((turn: any) => acceptedSendItem(turn?.items || [], activeEditClientId))
        : null;
    if (!confirmedEditTurn) {
      const pendingTurnId: any = (hasLocalEditor ? editingMessage.turnId : null) || (hasEditReceipt ? activeEditReceipt.payload?.turnId : null) || null;
      if (pendingTurnId) {
        const snapshotIds: any = Array.isArray(params.turnIds) ? params.turnIds : params.turns.map((turn: any) => turn?.id).filter(Boolean);
        if (!snapshotIds.includes(pendingTurnId)) {
          if (hasLocalEditor) editingMessage.reverted = true;
          noteLocalEditReverted(id, activeEditClientId);
        }
      }
      scheduleSidebarRefresh();
      return;
    }
    confirmedEditHandoff = true;
    const editedTurnId: any = (hasLocalEditor ? editingMessage.turnId : null) || (hasEditReceipt ? activeEditReceipt.payload?.turnId : null) || null;
    if (hasLocalEditor) setEditingMessage(null);
    clearSentMessageDisplays(id, { retire: true });
    setRecentHistoryPage(null);
    markMessageEditApplied(id, activeEditClientId);
    settleLocalEditRevertAfterApply(id, activeEditClientId);
    const mainPane: any = getMainConversationPane();
    mainPane?.setFollowMessages?.(true);
    if (editedTurnId) {
      const authoritativeIds: any = Array.isArray(params.turnIds) ? params.turnIds : params.turns.map((turn: any) => turn?.id).filter(Boolean);
      prunedEditTurnIds = pruneLiveStoreBranch(scope, id, editedTurnId, authoritativeIds, seedOptionsForThread(id));
      if (mainPane?.state && prunedEditTurnIds.length) {
        const pruneVer: any = mainPane.bumpMessageVersion();
        for (const rid of prunedEditTurnIds) mainPane.state.turnVersions.set(rid, pruneVer);
      }
    }
    if (hasEditReceipt) {
      void resolvePending(activeEditReceipt, true);
    }
  }

  if (!params.preview && !params.metadataOnly && Array.isArray(params.turns) && params.turns.length) {
    clearThreadInlineError(id);
  }
  const ingestResult: any = ingestForThread(scope, id, claudeEvent, params, { prunedEditTurnIds });
  dispatchBusEvent(
    id,
    {
      kind: "event",
      event: claudeEvent,
      params,
      ingestResult,
      ...(confirmedEditHandoff ? { editHandoff: { confirmedEditHandoff: true, prunedEditTurnIds } } : {}),
    },
    dispatched,
  );
  if (!params.preview) scheduleSidebarRefresh();
}

function applyAnchoredCompactionsEvent(eventThreadId?: any, entries?: any, event?: any, rawParams?: any, dispatched?: any): any {
  const scope: any = privateInputScope(session);
  const seed: any = seedOptionsForThread(eventThreadId);
  const result: any = applyAnchoredCompactionsToLiveStore(scope, eventThreadId, entries, seed);
  if (result?.applied) {
    for (const { turnId, item } of result.startedEntries || []) {
      receiveCompactionLifecycle({ method: "item/started" }, { threadId: eventThreadId, turnId, item });
    }
    dispatchBusEvent(
      eventThreadId,
      {
        kind: "anchoredCompaction",
        event,
        params: rawParams,
        applied: true,
      },
      dispatched,
    );
    return true;
  }
  markLiveThreadStale(scope, eventThreadId);
  dispatchBusEvent(
    eventThreadId,
    {
      kind: "anchoredCompaction",
      event,
      params: rawParams,
      applied: false,
    },
    dispatched,
  );
  return false;
}

export function receive(event?: any): any {
  if (handleRemoteChannelEvent(event)) return;
  const dispatched = new Set<any>();
  const rawParams: any = event.params || {};
  const mainState: any = readMainSessionState();
  const selectedId: any = mainState.selectedId;
  if (event.method === "workspace/changed") {
    if (typeof rawParams.watchId === "string") sessionTools?.workspaceChanged?.(rawParams.watchId);
    return;
  }
  if (event.method === "remote/settingsChanged") {
    receiveSharedSettings(rawParams);
    return;
  }
  if (event.method === "remote/managementChanged") {
    window.dispatchEvent(new CustomEvent("elves-management-updated"));
    return;
  }
  if (event.method === "remote/scheduledMessagesChanged") {
    // 用户要求列表时钟随定时新增、撤回、取消和到期更新，未打开的会话也要补读服务端摘要。
    scheduleSidebarRefresh();
    scheduleRelatedMenuRefresh(event);
    if (typeof rawParams.threadId === "string") {
      dispatchBusEvent(
        rawParams.threadId,
        {
          kind: "scheduledMessages",
          event,
          params: rawParams,
        },
        dispatched,
      );
    }
    return;
  }
  if (event.method === "remote/conversationNaming") {
    // 用户要求自动命名静默更新，仅当用户从重命名弹窗主动触发（manual: true）立即失败时提示一次；
    // 此 3 行逻辑直接内联，避免为了这句 Toast 把设置页独占模块 conversation-naming.js 与 instance-settings-cache.js 拉入首屏静态闭包（ARCH-007）。
    if (rawParams?.manual === true && ["failed", "unknown"].includes(rawParams?.state)) {
      notice(rawParams.message || "重新生成标题未完成，请检查会话命名设置。", true);
    }
    if (rawParams.state === "completed") {
      scheduleSidebarRefresh();
      if (typeof rawParams.threadId === "string") {
        dispatchBusEvent(
          rawParams.threadId,
          {
            kind: "reload",
            event,
            params: rawParams,
          },
          dispatched,
        );
      }
    }
    return;
  }
  const eventThreadId: any = rawParams.threadId ?? rawParams.conversationId ?? rawParams.thread?.id;
  if (rawParams.item?.type === "commandExecution" || event.method === "turn/completed" || event.method === "item/commandExecution/terminalInteraction") {
    sessionMenu?.observeTaskEvent?.(eventThreadId, event.method, rawParams.item);
  }
  if (event.method === "claude/history/updated") {
    receiveClaudeHistory(rawParams, dispatched);
    return;
  }
  const isOwnAppliedPriorityEcho: any =
    event.method === "remote/sidebarChanged" &&
    rawParams.reason === "priority" &&
    (!rawParams.originDeviceId || rawParams.originDeviceId === session?.device?.id) &&
    typeof sidebarPriorityRefreshSuppressions !== "undefined" &&
    (() => {
      const now: any = Date.now();
      const keys: any = [];
      if (typeof rawParams.originRequestId === "string" && rawParams.originRequestId) {
        keys.push(`req:${rawParams.originRequestId}`);
      }
      if (Number.isInteger(rawParams.priorityRevision)) {
        keys.push(`rev:${rawParams.priorityRevision}`);
      }
      for (const key of keys) {
        const expiresAt: any = sidebarPriorityRefreshSuppressions.get(key);
        if (expiresAt == null) continue;
        sidebarPriorityRefreshSuppressions.delete(key);
        if (expiresAt >= now) return true;
      }
      return false;
    })();
  // 用户要求（2026-12-10）：Codex / Claude / Antigravity 三端主会话已读统一保留 5 秒防重复刷新：
  // 同步抑制三端统一的 remote/sidebarChanged(reason: "read") 及 Codex 伴随的纯已读 thread/readState/*(firstUnread === null)，
  // 并登记到 sidebarDeferredReadRefreshIds，待保护期下沉或 5 秒到期后按需后台补拉侧栏解锁“移出分组”。
  const isSuppressedReadEvent: any =
    typeof eventThreadId === "string" &&
    sidebarReadRefreshSuppressions.has(eventThreadId) &&
    ((event.method === "remote/sidebarChanged" && rawParams.reason === "read") ||
      (["thread/readState/updated", "thread/readState/changed"].includes(event.method) && rawParams.readState?.firstUnread === null));
  if (isSuppressedReadEvent && typeof sidebarDeferredReadRefreshIds !== "undefined") {
    sidebarDeferredReadRefreshIds.add(eventThreadId);
  }
  const suppressSidebarRefresh: any = isSuppressedReadEvent || isOwnAppliedPriorityEcho;
  scheduleRelatedMenuRefresh(event, { suppressReadRefresh: suppressSidebarRefresh });
  if (event.method === "remote/notification") return;
  if (event.method === "remote/unauthorized") {
    requireAuthentication();
    return;
  }
  if (["remote/disconnected", "remote/reconnected"].includes(event.method)) {
    const available = event.method === "remote/reconnected";
    if (!available) flushStreamPacer();
    const serviceAvailable: any = event.params?.serviceConnected ?? available;
    noteCodexAvailability(serviceAvailable);
    const streamOpen = stream?.readyState === EventSource.OPEN;
    const effectiveConnected: any = backendAvailable() && streamOpen;
    // remote/disconnected 仅反映 Codex 服务连接变化，WS 传输在线时不得误把侧边 AGY/Claude 面板打成离线。
    setConnection(effectiveConnected, { transport: streamOpen });
    if (available) {
      clearCompletedLocalEditReverts();
      markLiveThreadStale(privateInputScope(session));
      void withRecoveryErrorSilence(() => refreshConnectedSession()).catch(() => {});
    }
    dispatchBusEvent(null, { kind: "connection", event, connected: effectiveConnected }, dispatched);
    return;
  }
  if (event.method === "remote/resync") {
    clearCompletedLocalEditReverts(typeof rawParams.threadId === "string" ? rawParams.threadId : null);
    if (!rawParams.threadId) {
      flushStreamPacer();
    } else if (typeof rawParams.threadId === "string") {
      for (const pane of getSubscribedConversationPanes(rawParams.threadId, { includeMain: true })) {
        if (pane?.streamKeyPrefix) flushStreamPacer(pane.streamKeyPrefix);
      }
    }
    if (!rawParams.threadId) sessionTools?.workspaceChanged?.();
    if (typeof rawParams.threadId === "string") {
      if (rawParams.reason === "antigravity_checkpoint" && Array.isArray(rawParams.transcriptUpdates)) {
        const appliedAnchor: any = applyAnchoredCompactionsEvent(eventThreadId, rawParams.transcriptUpdates, event, rawParams, dispatched);
        if (!appliedAnchor && eventThreadId === selectedId) scheduleSidebarRefresh();
        return;
      }
      // 单会话重同步标脏共享 liveStore 并通知对应订阅面板静默校准。
      markLiveThreadStale(privateInputScope(session), rawParams.threadId);
      scheduleSidebarRefresh();
      dispatchBusEvent(
        rawParams.threadId,
        {
          kind: "resync",
          event,
          params: rawParams,
        },
        dispatched,
      );
      return;
    }
    // 全量重同步可能漏过定时消息变更，即使授权和会话不变，也要在连接核对后重新读取列表；所有后台池会话统一标脏。
    markLiveThreadStale(privateInputScope(session));
    retireScheduledMessageRead();
    void withRecoveryErrorSilence(() => refreshConnectedSession()).catch(() => {});
    dispatchBusEvent(null, { kind: "resync", event, params: rawParams }, dispatched);
    return;
  }
  const params: any = { ...(event.params || {}) };
  const nativeError: any = (() => {
    if (event.method !== "error") return null;
    const error: any = params.error && typeof params.error === "object" ? params.error : params;
    const message: any = typeof error.message === "string" ? error.message.trim() : typeof params.message === "string" ? params.message.trim() : "";
    const threadId: any = typeof params.threadId === "string" ? params.threadId : typeof error.threadId === "string" ? error.threadId : "";
    const turnId: any =
      typeof params.turnId === "string"
        ? params.turnId
        : typeof params.turn?.id === "string"
          ? params.turn.id
          : typeof error.turnId === "string"
            ? error.turnId
            : "";
    const willRetry: any =
      params.willRetry === true || params.will_retry === true || error.willRetry === true || error.will_retry === true || reconnectMessagePattern.test(message);
    if (!threadId || !turnId || !message) return null;
    const isLocalFallback: any =
      error.statusCodeSource === "localFallback" || (error.source === "antigravity" && typeof error.code === "number" && error.code < 0);
    const statusCandidates: any = isLocalFallback
      ? [error.upstreamStatusCode]
      : [
          error.upstreamStatusCode,
          error.statusCode,
          error.status_code,
          error.httpStatusCode,
          error.http_status_code,
          error.error?.statusCode,
          error.error?.status_code,
          error.error?.status,
          error.codexErrorInfo?.httpConnectionFailed?.httpStatusCode,
          error.codexErrorInfo?.responseStreamConnectionFailed?.httpStatusCode,
          error.codexErrorInfo?.responseStreamDisconnected?.httpStatusCode,
          error.codexErrorInfo?.responseTooManyFailedAttempts?.httpStatusCode,
          error.codex_error_info?.http_connection_failed?.http_status_code,
          error.codex_error_info?.response_stream_connection_failed?.http_status_code,
          error.codex_error_info?.response_stream_disconnected?.http_status_code,
          error.codex_error_info?.response_too_many_failed_attempts?.http_status_code,
          typeof error.code === "number" || typeof error.code === "string" ? error.code : null,
        ];
    const statusCode: any =
      statusCandidates.map((value: any) => Number(value)).find((value: any) => Number.isInteger(value) && value >= 400 && value <= 599) || null;
    const details: any =
      typeof error.additionalDetails === "string"
        ? error.additionalDetails.trim()
        : typeof params.additionalDetails === "string"
          ? params.additionalDetails.trim()
          : typeof error.detail === "string"
            ? error.detail.trim()
            : "";
    const turnError: any = {
      ...(typeof error === "object" ? error : {}),
      message,
      ...(details ? { additionalDetails: details } : {}),
      ...(statusCode ? { statusCode } : {}),
    };
    return {
      threadId,
      turnId,
      terminal: !willRetry,
      turnError,
      item: willRetry
        ? {
            // 用户要求同一轮重连只显示一个状态条；次数变化是原位更新，不能按文案生成多条消息。
            id: `native-retry-${turnId}`,
            type: "error",
            message,
            status: "inProgress",
            ...(details ? { additionalDetails: details } : {}),
            threadId,
            turnId,
            ...(statusCode ? { statusCode } : {}),
          }
        : null,
    };
  })();
  if (nativeError?.item) params.item = nativeError.item;
  const displayItem: any = normalizeDisplayedUserMessage(params.item);
  const displayTurnItems: any = Array.isArray(params.turn?.items) ? normalizeDisplayedTurnItems(params.turn.items) : null;
  const turnChanged: any =
    displayTurnItems &&
    (displayTurnItems.length !== params.turn.items.length || displayTurnItems.some((item: any, index: any) => item !== params.turn.items[index]));
  if (displayItem !== params.item) params.item = displayItem;
  if (turnChanged) params.turn = { ...params.turn, items: displayTurnItems };
  if (event.method === "remote/diagnosticsRequested") {
    receiveDiagnosticRequest(params);
    return;
  }
  const rawEventStatus: any = event.method === "thread/status/changed" ? params.status?.status || params.status : null;
  const eventStatusType: any = typeof rawEventStatus === "string" ? rawEventStatus : rawEventStatus?.type;
  if (
    typeof eventThreadId === "string" &&
    (["thread/started", "turn/started", "turn/completed"].includes(event.method) ||
      (event.method === "thread/status/changed" && (["active", "inProgress", "running"].includes(eventStatusType) || params.passiveSettled === true)))
  ) {
    sidebarReadRefreshSuppressions.delete(eventThreadId);
    sidebarReadRefreshSuppressions._tokens?.delete(eventThreadId);
    if (typeof sidebarDeferredReadRefreshIds !== "undefined") sidebarDeferredReadRefreshIds.delete(eventThreadId);
  }
  if (event.method === "remote/relatedThreadsChanged") {
    const closedIds: any = Array.isArray(params.closedThreadIds) ? params.closedThreadIds : [];
    void retireNativeSideThreads(closedIds).catch((error: any) => {
      if (error?.name !== "AbortError") notice(error.message, true);
    });
    dispatchBusEvent(
      null,
      {
        kind: "relatedThreadsChanged",
        event,
        parentThreadId: eventThreadId,
        closedIds,
      },
      dispatched,
    );
    scheduleSidebarRefresh();
    return;
  }
  if (event.method === "remote/sideIdleReleased") {
    const scope: any = privateInputScope(session);
    if (typeof eventThreadId === "string") {
      const ingestResult: any = ingestForThread(scope, eventThreadId, event, params);
      dispatchBusEvent(
        eventThreadId,
        {
          kind: "event",
          event,
          params,
          ingestResult,
        },
        dispatched,
      );
    }
    return;
  }
  if (event.method === "thread/deleted" && typeof eventThreadId === "string") {
    removeLiveThreadStore(privateInputScope(session), eventThreadId);
    dispatchBusEvent(eventThreadId, { kind: "closed", event, params }, dispatched);
    applyThreadDeletion(eventThreadId);
    void loadSidebar(null, { fresh: true }).catch(() => {});
    return;
  }
  if (typeof eventThreadId === "string" && threadDeleted(eventThreadId)) return;
  // 历史消息编辑分阶段进度事件：经统一 WS/SSE 广播总线按 threadId 精确路由给当前主会话行内编辑器，不写入正文历史。
  if (event.method === "thread/editProgress" && typeof eventThreadId === "string") {
    applyMessageEditProgress(eventThreadId, params.stage);
    return;
  }
  if (event.method === "item/started" && rawParams.item?.type === "contextCompaction" && rawParams.afterItemId) {
    if (typeof eventThreadId === "string") {
      if (editingMessage?.threadId === eventThreadId) {
        abortIdleMessageEdit(eventThreadId, { reason: "会话已开始压缩上下文" });
      }
      applyAnchoredCompactionsEvent(eventThreadId, [rawParams], event, rawParams, dispatched);
    }
    return;
  }
  let sidebarChanged: any = false;
  if (nativeError?.terminal && typeof eventThreadId === "string") {
    const failedTurn: any = {
      id: nativeError.turnId,
      status: "failed",
      error: nativeError.turnError,
    };
    sidebarChanged = applySidebarThreadOutcome(eventThreadId, failedTurn, { unread: true }) || sidebarChanged;
  }
  if (event.method === "thread/name/updated" && typeof eventThreadId === "string" && typeof params.name === "string") {
    sessionTools?.updateThreadTitle?.(eventThreadId, params.name);
    sidebarChanged = applySidebarThreadTitle(eventThreadId, params.name) || sidebarChanged;
  }
  const authScope: any = privateInputScope(session);
  if (event.method === "remote/sidebarChanged" && typeof eventThreadId === "string") {
    if (rawParams.reason === "unread") {
      // 用户要求（OPT-017）：另一窗口或设备对当前打开主会话标未读时，本窗口同样登记保护并同步蓝点，
      // 避免随后侧栏刷新把远端刚标上的未读反冲回已读。
      if (eventThreadId === selectedId) {
        holdManualUnread(eventThreadId, authScope);
        getMainConversationPane()?.markThreadUnreadLocally?.({ threadId: eventThreadId, broadcast: false });
      }
      if (markSidebarThreadUnreadLocally(eventThreadId)) sidebarChanged = true;
    } else if (rawParams.reason === "read" && !isSuppressedReadEvent) {
      clearManualUnreadHold(eventThreadId, authScope);
      const paneCleared = getMainConversationPane()?.markThreadReadLocally?.({ threadId: eventThreadId, broadcast: false }) === true;
      const sidebarCleared = markSidebarThreadReadLocally(eventThreadId) === true;
      if (paneCleared || sidebarCleared) sidebarChanged = true;
    }
  }
  const suppressHeldReadState: any =
    ["thread/readState/updated", "thread/readState/changed"].includes(event.method) &&
    typeof eventThreadId === "string" &&
    params.readState?.firstUnread === null &&
    isManualUnreadHeld(eventThreadId, authScope);
  if (["thread/readState/updated", "thread/readState/changed"].includes(event.method) && typeof eventThreadId === "string") {
    if (!suppressHeldReadState) {
      sidebarChanged = applySidebarThreadReadState(eventThreadId, params.readState) || sidebarChanged;
    }
  }
  if (event.method === "turn/completed" && typeof eventThreadId === "string") {
    // 对齐 Codex App：当前会话且仍跟随最新消息时不计未读；
    // 用户正在查看旧历史、切换到其他会话、页面隐藏或面板不可见时保留未读，
    // 回到底部或重新进入会话后再提交 markRead。
    const unread: any = eventThreadId !== selectedId || !mainState.followMessages || (typeof document !== "undefined" && document.hidden);
    sidebarChanged = applySidebarThreadOutcome(eventThreadId, params.turn, { unread }) || sidebarChanged;
  }
  if (event.method === "turn/started" && typeof eventThreadId === "string") {
    clearManualUnreadHold(eventThreadId, authScope);
    clearThreadInlineError(eventThreadId);
    if (editingMessage?.threadId === eventThreadId) {
      abortIdleMessageEdit(eventThreadId, { reason: "会话已开始新轮次" });
    }
    sidebarChanged = applySidebarThreadStarted(eventThreadId, params.turn) || sidebarChanged;
  }
  if (event.method === "thread/status/changed" && typeof eventThreadId === "string") {
    const becomingIdle: any = ["idle", "completed", "failed", "interrupted"].includes(eventStatusType);
    // 被动唤醒收敛回 idle 时与 turn/completed 对齐：仅当未停留在当前会话底部可见区时才记未读，
    // 并即时刷新侧栏状态图标，避免等待 1200ms 侧栏防抖或误闪未读蓝点。
    const unread: any =
      becomingIdle &&
      params.passiveSettled === true &&
      (eventThreadId !== selectedId || !mainState.followMessages || (typeof document !== "undefined" && document.hidden));
    sidebarChanged = applySidebarThreadStatus(eventThreadId, params.status, { unread }) || sidebarChanged;
  }
  if (sidebarChanged) renderSidebar();
  if (event.method === "thread/settings/updated" && typeof params.fastMode === "boolean") {
    rememberRemoteFastPreference(params.threadId, params.fastMode, { bumpVersion: false });
  }
  if (event.method === "thread/settings/updated" && typeof params.permissionMode === "string") {
    rememberPermissionSelection(params.threadId, params.permissionMode, params.permissionRevision || 0);
  }
  rememberBackgroundThreadDisplay(event, params);
  if (event.method === "remote/requestsChanged" || event.method === "serverRequest/resolved") {
    const id: any = params.threadId ?? params.conversationId;
    let resolved: any = event.method === "serverRequest/resolved";
    if (resolved && typeof id === "string") {
      const state: any = blockingRequestState(id);
      if (state.retiredEpochs.has(params.requestsEpoch)) return;
      if (state.epoch && params.requestsEpoch !== state.epoch) resolved = false;
    }
    const hadBlockingRequests: any =
      typeof id === "string" && id === selectedId && mainState.thread?.id === selectedId && (mainState.thread.requests?.length || 0) > 0;
    const snapshot: any = event.method === "remote/requestsChanged" && applyBlockingRequestsSnapshot(id, params.requests, params);
    if (!snapshot) {
      if (typeof id === "string") invalidateBlockingRequests(id, params.requestId, resolved);
      else if (selectedId) invalidateBlockingRequests(selectedId);
    }
    if (typeof id === "string") {
      ingestForThread(privateInputScope(session), id, event, params);
    }
    dispatchBusEvent(
      typeof id === "string" ? id : null,
      {
        kind: "requestsChanged",
        event,
        params,
        detail: { snapshot, resolved, hadBlockingRequests },
      },
      dispatched,
    );
    scheduleSidebarRefresh();
    return;
  }
  // 实时接受证据跟随事件的线程，不借用当前输入框；同请求的慢核对不能挡住已经到达的原生消息。
  const pending: any = params.threadId ? receiptForPayload({ threadId: params.threadId }) : null;
  const pendingClientId: any = pending?.payload?.clientUserMessageId ?? pending?.confirmationClientUserMessageId;
  const eventItems: any = params.item ? [params.item] : Array.isArray(params.turn?.items) ? params.turn.items : [];
  const matchedPendingItem: any = typeof pendingClientId === "string" && eventItems.length ? acceptedSendItem(eventItems, pendingClientId) : null;
  const threadSending: any = params.threadId ? receiptActivityForThread(params.threadId)?.sending : sending;
  if (
    (!threadSending || threadSending.payload !== pending?.payload) &&
    ["send", "editMessage"].includes(pending?.action) &&
    params.threadId === pending.payload?.threadId &&
    matchedPendingItem
  )
    void resolvePending(pending, true);
  // 用户要求（2026-12-03）：当本页历史编辑的新 userMessage 经实时事件先于 HTTP 返回到达时，
  // 在写入 turns 的同一帧内同步原位裁剪旧分支并渲染新气泡，消除“新气泡与旧编辑框并存”的双渲染及后续整页清屏。
  const activeEditClientId: any =
    pending?.action === "editMessage" && params.threadId === pending.payload?.threadId
      ? pendingClientId
      : typeof editingMessage !== "undefined" &&
          editingMessage &&
          typeof params.threadId === "string" &&
          editingMessage.threadId === params.threadId &&
          editingMessage.submitting &&
          typeof editingMessage.clientUserMessageId === "string"
        ? editingMessage.clientUserMessageId
        : null;
  const matchedEditItem: any =
    params.threadId === selectedId && typeof activeEditClientId === "string" && eventItems.length ? acceptedSendItem(eventItems, activeEditClientId) : null;
  const matchedEditPayload: any = matchedEditItem
    ? pending?.action === "editMessage" && pending.payload?.threadId === selectedId
      ? pending.payload
      : null
    : null;
  if (event.method === "remote/asyncQuestionsChanged") {
    scheduleSidebarRefresh();
    if (typeof params.threadId === "string" && Array.isArray(params.requests)) {
      syncAsyncQuestionsInBlockingState(params.threadId, params.requests);
    }
    if (typeof params.threadId === "string") {
      ingestForThread(privateInputScope(session), params.threadId, event, params);
      dispatchBusEvent(
        params.threadId,
        {
          kind: "asyncQuestionsChanged",
          event,
          params,
        },
        dispatched,
      );
    }
    return;
  }
  if (params.item?.type === "contextCompaction" && ["item/started", "item/completed"].includes(event.method)) {
    if (event.method === "item/started" && typeof eventThreadId === "string" && editingMessage?.threadId === eventThreadId) {
      abortIdleMessageEdit(eventThreadId, { reason: "会话已开始压缩上下文" });
    }
    params.item = { ...params.item, completed: event.method === "item/completed" };
  }
  if (event.method === "thread/queue/changed") {
    if (typeof params.threadId === "string") {
      if (applySidebarThreadQueue(params.threadId, params)) {
        renderSidebar();
      }
      ingestForThread(privateInputScope(session), params.threadId, event, params);
      dispatchBusEvent(
        params.threadId,
        {
          kind: "queueChanged",
          event,
          params,
        },
        dispatched,
      );
    }
    if (
      (!threadSending || threadSending.payload !== pending?.payload) &&
      pending?.action === "send" &&
      params.threadId === pending.payload?.threadId &&
      typeof pendingClientId === "string" &&
      (params.queuedMessages || []).some((message: any) => visibleQueueMessageKey(message) === pendingClientId)
    )
      void resolvePending(pending, true);
    return;
  }
  if (event.method === "remote/threadReverted" && typeof eventThreadId === "string") {
    clearThreadInlineError(eventThreadId);
    if (pending?.action === "send" && pending.payload?.threadId === eventThreadId) retiredSendPayloads.add(pending.payload);
    const localEditInFlight: any = isLocalMessageEditInFlight(eventThreadId, pending);
    if (localEditInFlight && typeof editingMessage !== "undefined" && editingMessage?.threadId === eventThreadId) {
      editingMessage.reverted = true;
    }
    const inFlightEditClientId: any = localEditInFlight
      ? (typeof editingMessage !== "undefined" && editingMessage?.threadId === eventThreadId ? editingMessage.clientUserMessageId : null) ||
        (pending?.action === "editMessage" && pending.payload?.threadId === eventThreadId ? pendingClientId : null)
      : null;
    const revertEcho: any = consumeLocalEditRevertEcho(eventThreadId, {
      inFlight: localEditInFlight,
      clientUserMessageId: inFlightEditClientId,
    });
    clearSentMessageDisplays(eventThreadId, {
      retire: true,
      ...(revertEcho && !revertEcho.inFlight && revertEcho.clientUserMessageId ? { keepClientId: revertEcho.clientUserMessageId } : {}),
    });
    cancelPendingTranscriptPersist(eventThreadId);
    transcriptCache.remove(session?.device.id, eventThreadId);
    removeLiveThreadStore(privateInputScope(session), eventThreadId);
    // 本页编辑在途收到 remote/threadReverted 时保留既有展示缓存（tokenUsage/sessionMetrics），
    // 等待随后 reloadThread 与新轮首步实测平滑更新，避免上下文环与底栏在回退重发过渡期短暂闪空；外部回退照常清理。
    if (!localEditInFlight) threadDisplays.delete(threadDisplayKey(eventThreadId));
    if (readScope) {
      void readCache.remove(readScope, "transcript", eventThreadId).catch(() => {});
      void readCache.remove(readScope, "thread", eventThreadId).catch(() => {});
    }
    dispatchBusEvent(
      eventThreadId,
      {
        kind: "reverted",
        event,
        params,
        localEditInFlight,
        revertEcho,
      },
      dispatched,
    );
    return;
  }
  receiveCompactionLifecycle(event, params);
  const targetThreadId: any = eventThreadId ?? nativeError?.threadId ?? params.threadId;
  const eventScope: any = privateInputScope(session);
  let ingestResult: any = false;
  if (typeof targetThreadId === "string" && targetThreadId && !suppressHeldReadState) {
    // 所有会话（主会话/侧边/子智能体）唯一通过 live-ingest 写入共享 liveStore，
    // 再经 dispatchBusEvent 推送给各订阅面板隔离克隆拉取，确保每个 turn.items 只有一个所有者。
    const foregroundUnread: any = targetThreadId === selectedId ? !mainState.followMessages || (typeof document !== "undefined" && document.hidden) : undefined;
    ingestResult = ingestForThread(eventScope, targetThreadId, event, params, {
      nativeError,
      allowUnloadedCreate: Boolean(matchedEditItem),
      ...(typeof foregroundUnread === "boolean" ? { unread: foregroundUnread } : {}),
    });
    dispatchBusEvent(
      targetThreadId,
      {
        kind: "event",
        event,
        params,
        nativeError,
        ingestResult,
        ...(matchedEditItem ? { editHandoff: { matchedEditItem, matchedEditPayload, activeEditClientId } } : {}),
      },
      dispatched,
    );
  }
  if (event.method === "skills/changed") {
    void refreshSkillCatalog().catch(() => {});
  }
  if (
    !suppressSidebarRefresh &&
    [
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
    ].includes(event.method)
  ) {
    scheduleSidebarRefresh();
  }
}

export function scheduleRelatedMenuRefresh(event?: any, { suppressReadRefresh = false }: any = {}): any {
  const params: any = event.params || {},
    id: any = params.threadId ?? params.conversationId ?? params.thread?.id;
  if (
    ![
      "thread/started",
      "thread/deleted",
      "turn/started",
      "turn/completed",
      "thread/status/changed",
      "thread/name/updated",
      "remote/sidebarChanged",
      "remote/relatedThreadsChanged",
      "remote/scheduledMessagesChanged",
      "remote/requestsChanged",
      "serverRequest/resolved",
      "thread/readState/updated",
      "thread/readState/changed",
      "remote/resync",
      "remote/reconnected",
      "item/started",
      "item/completed",
    ].includes(event.method) ||
    (event.method.startsWith("item/") && !isSubagentItem(params.item || {}))
  )
    return;
  if (suppressReadRefresh && event.method === "remote/sidebarChanged") return;
  const relevant: any = sessionMenu?.invalidate(event.method === "thread/deleted" ? null : id, params.parentThreadId);
  const { selectedId } = readMainSessionState();
  if (!relevant || relatedSessionView || !selectedId || !getConnected() || relatedMenuTimer || (typeof document !== "undefined" && document.hidden)) return;
  const scope: any = privateInputScope(session),
    parent: any = selectedId;
  setRelatedMenuTimer(
    setTimeout(() => {
      setRelatedMenuTimer(null);
      if (typeof document !== "undefined" && document.hidden) return;
      if (scope === privateInputScope(session) && readMainSessionState().selectedId === parent && !relatedSessionView)
        void Promise.resolve(sessionMenu.refresh({ background: true })).catch(() => {});
    }, 450),
  );
}
