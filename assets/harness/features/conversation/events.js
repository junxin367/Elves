// 实时事件处理：接收服务事件，经统一 live-ingest → dispatchToSubscribedPanes 管线驱动主会话与侧边/子智能体面板，
// 并协调侧栏、待确认回执、压缩生命周期与关联菜单刷新；不再直接修改主会话全局 turns/thread。

import { handleRemoteChannelEvent } from "../../channels.js";
import { receiveDiagnosticRequest } from "../../diagnostics.js";
import { notice } from "../../ui/notice.js";
import {
  loadSidebar, receiveSharedSettings, renderSidebar, requireAuthentication, resolvePending
} from "../../core/actions.js";
import {
  dispatchToSubscribedPanes, getMainConversationPane, getSubscribedConversationPanes, readMainSessionState
} from "../../core/pane-registry.js";
import {
  busy, connected, nativeConnectionVersion, session, setNativeConnectionVersion
} from "../../core/state.js";
import { readCache, transcriptCache } from "../../core/stores.js";
import {
  applyBlockingRequestsSnapshot, invalidateBlockingRequests, syncAsyncQuestionsInBlockingState
} from "../approval-requests.js";
import { blockingRequestState } from "../approval-state.js";
import { rememberRemoteFastPreference } from "../composer/model-catalog.js";
import { rememberPermissionSelection } from "../composer/options-state.js";
import { sending } from "../composer/send-state.js";
import { refreshSkillCatalog } from "../composer/skills.js";
import { retireScheduledMessageRead } from "../composer/scheduled-message.js";
import { receiveCompactionLifecycle } from "./compaction.js";
import { scheduleSidebarRefresh } from "./event-sync.js";
import {
  clearThreadInlineError, normalizeDisplayedTurnItems, normalizeDisplayedUserMessage, setRecentHistoryPage
} from "./history-state.js";
import {
  applyAnchoredCompactionsToLiveStore, ingestBackgroundThreadEvent, pruneLiveStoreBranch
} from "./live-ingest.js";
import { markLiveThreadStale, removeLiveThreadStore } from "./live-store.js";
import { flushStreamPacer } from "./stream-pacer.js";
import { WINDOW_MODES } from "./windowed-transcript.js";
import { acceptedSendItem } from "./pending-state.js";
import { receiptActivityForThread } from "./receipt-context.js";
import { receiptForPayload } from "./receipt-registry.js";
import { cancelPendingTranscriptPersist } from "./transcript.js";
import {
  abortIdleMessageEdit, applyMessageEditProgress, clearCompletedLocalEditReverts, consumeLocalEditRevertEcho,
  editingMessage, isLocalMessageEditInFlight, markMessageEditApplied, noteLocalEditReverted,
  setEditingMessage, settleLocalEditRevertAfterApply
} from "../messages/message-edit.js";
import { isSubagentItem } from "../messages/subagents.js";
import { clearSentMessageDisplays, retiredSendPayloads } from "../queue/sent-display.js";
import { backendAvailable, privateInputScope } from "../session/capabilities.js";
import { stream, withRecoveryErrorSilence } from "../session/connection-state.js";
import { refreshConnectedSession, setConnection } from "../session/connection.js";
import { relatedMenuTimer, relatedSessionView, setRelatedMenuTimer } from "../session/related-state.js";
import { retireNativeSideThreads } from "../session/related.js";
import { readScope, threadDisplayKey, threadDisplays } from "../session/thread-cache.js";
import {
  applySidebarThreadOutcome, applySidebarThreadQueue, applySidebarThreadReadState, applySidebarThreadStarted,
  applySidebarThreadStatus, applySidebarThreadTitle, sidebarDeferredReadRefreshIds,
  sidebarPriorityRefreshSuppressions, sidebarReadRefreshSuppressions
} from "../sidebar/list-state.js";
import { rememberBackgroundThreadDisplay } from "../session/thread-display.js";
import { sessionMenu, sessionTools } from "../shell-state.js";
import { threadDeleted } from "../sidebar/deletion-state.js";
import { applyThreadDeletion } from "../sidebar/thread-deletion.js";

const reconnectMessagePattern = /^Reconnecting(?:\.{3}|…)?\s+\d+\s*\/\s*\d+$/iu;

function dispatchBusEvent(threadId, packet, dispatched = null) {
  const eventName = packet?.event?.method || packet?.kind || "bus.event";
  const targetId = typeof threadId === "string" && threadId ? threadId : null;
  if (typeof dispatchToSubscribedPanes !== "function") {
    return { deliveredPanes: [], mainDelivered: false, errors: [] };
  }
  return dispatchToSubscribedPanes(
    targetId,
    pane => pane.handleBusEvent?.(packet),
    { includeMain: true, eventName, dispatched }
  );
}

function seedOptionsForThread(threadId) {
  if (typeof threadId !== "string" || !threadId || typeof getSubscribedConversationPanes !== "function") {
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
      initialRetiredQueueEpochs: null
    };
  }
  const subscribed = getSubscribedConversationPanes(threadId, { includeMain: true });
  // 优先选择已初始化且轮次最完整的非分离窗口订阅面板做冷启动种子：
  // 1) ARCH-004 Phase 4（P0-1）：跳过处于 detached-window 的面板，防止用历史中间片段冷建出残缺 liveStore；
  // 2) 避免主面板 force 重载清空 turns 期间把兄弟面板抹空。
  let seed = null;
  let liveEligibleCount = 0;
  for (const candidate of subscribed) {
    if (!candidate?.state) continue;
    if (candidate.windowController?.mode === WINDOW_MODES.DETACHED
        || candidate.windowController?.shouldAllowPruneNonContiguous?.() === false) {
      continue;
    }
    liveEligibleCount++;
    if (!seed) { seed = candidate; continue; }
    const candInit = candidate.state.historyInitialized === true;
    const seedInit = seed.state.historyInitialized === true;
    const candSize = candidate.state.turns?.size || 0;
    const seedSize = seed.state.turns?.size || 0;
    if ((candInit && !seedInit) || (candInit === seedInit && candSize > seedSize)) {
      seed = candidate;
    }
  }
  const seedTurns = seed?.state?.turns;
  const seedEvents = seed?.state?.transcriptEvents;
  const seedPartial = seed?.state?.partialItems;
  const seedRetiredEpochs = seed?.state?.retiredQueueEpochs;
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
    initialRetiredQueueEpochs: seedRetiredEpochs && typeof seedRetiredEpochs[Symbol.iterator] === "function"
      ? [...seedRetiredEpochs] : null
  };
}

function ingestForThread(scope, threadId, event, params, extra = {}) {
  if (!scope || typeof threadId !== "string" || !threadId || typeof ingestBackgroundThreadEvent !== "function") {
    return false;
  }
  const { selectedId } = readMainSessionState();
  const seed = seedOptionsForThread(threadId);
  return ingestBackgroundThreadEvent(scope, event, params, {
    selectedId,
    allowSelected: true,
    ...seed,
    ...extra
  });
}

function receiveClaudeHistory(params, dispatched = null) {
  const id = params.threadId;
  const scope = privateInputScope(session);
  const { selectedId } = readMainSessionState();
  const claudeEvent = { method: "claude/history/updated", params };
  if (id !== selectedId) {
    const ingestResult = ingestForThread(scope, id, claudeEvent, params);
    dispatchBusEvent(id, { kind: "event", event: claudeEvent, params, ingestResult }, dispatched);
    if (!params.preview) scheduleSidebarRefresh();
    return;
  }
  if (!params.thread || params.thread.id !== id || !Array.isArray(params.turns)) return;

  // 用户要求（2026-12-03）：Claude 权威快照已携带本次编辑确认的新消息时，立即在同一帧内原位退出编辑态、清理旧分支并接替正文：
  // 1) 未带回本次编辑确认的新消息时，暂不写入 liveStore 或刷新主面板，保住行内编辑框与分阶段进度；
  // 2) 带回确认新消息时，先退出编辑态并在共享 liveStore 上裁剪旧分支，再经单源路径合并与同帧渲染。
  const activeEditReceipt = typeof receiptForPayload === "function" ? receiptForPayload({ threadId: id }) : null;
  const hasLocalEditor = typeof editingMessage !== "undefined" && editingMessage?.threadId === id;
  const hasEditReceipt = activeEditReceipt?.action === "editMessage" && activeEditReceipt.payload?.threadId === id;
  const localEditInFlight = !params.preview && (hasLocalEditor || hasEditReceipt) && (
    typeof isLocalMessageEditInFlight === "function"
      ? isLocalMessageEditInFlight(id, activeEditReceipt)
      : (hasEditReceipt || editingMessage?.submitting || (hasLocalEditor && busy))
  );
  let confirmedEditHandoff = false;
  let prunedEditTurnIds = null;
  if (localEditInFlight) {
    const activeEditClientId = (hasLocalEditor ? editingMessage.clientUserMessageId : null)
      || (hasEditReceipt ? (activeEditReceipt.payload?.clientUserMessageId ?? activeEditReceipt.confirmationClientUserMessageId) : null)
      || null;
    const confirmedEditTurn = typeof activeEditClientId === "string" && activeEditClientId
      && typeof acceptedSendItem === "function"
      ? params.turns.find(turn => acceptedSendItem(turn?.items || [], activeEditClientId))
      : null;
    if (!confirmedEditTurn) {
      const pendingTurnId = (hasLocalEditor ? editingMessage.turnId : null)
        || (hasEditReceipt ? activeEditReceipt.payload?.turnId : null) || null;
      if (pendingTurnId) {
        const snapshotIds = Array.isArray(params.turnIds)
          ? params.turnIds : params.turns.map(turn => turn?.id).filter(Boolean);
        if (!snapshotIds.includes(pendingTurnId)) {
          if (hasLocalEditor) editingMessage.reverted = true;
          if (typeof noteLocalEditReverted === "function") noteLocalEditReverted(id, activeEditClientId);
        }
      }
      scheduleSidebarRefresh();
      return;
    }
    confirmedEditHandoff = true;
    const editedTurnId = (hasLocalEditor ? editingMessage.turnId : null)
      || (hasEditReceipt ? activeEditReceipt.payload?.turnId : null) || null;
    if (hasLocalEditor && typeof setEditingMessage === "function") setEditingMessage(null);
    if (typeof clearSentMessageDisplays === "function") clearSentMessageDisplays(id, { retire: true });
    if (typeof setRecentHistoryPage === "function") setRecentHistoryPage(null);
    if (typeof markMessageEditApplied === "function") markMessageEditApplied(id, activeEditClientId);
    if (typeof settleLocalEditRevertAfterApply === "function") settleLocalEditRevertAfterApply(id, activeEditClientId);
    const mainPane = typeof getMainConversationPane === "function" ? getMainConversationPane() : null;
    mainPane?.setFollowMessages?.(true);
    if (editedTurnId) {
      const authoritativeIds = Array.isArray(params.turnIds)
        ? params.turnIds : params.turns.map(turn => turn?.id).filter(Boolean);
      prunedEditTurnIds = pruneLiveStoreBranch(scope, id, editedTurnId, authoritativeIds, seedOptionsForThread(id));
      if (mainPane?.state && prunedEditTurnIds.length) {
        const pruneVer = mainPane.bumpMessageVersion();
        for (const rid of prunedEditTurnIds) mainPane.state.turnVersions.set(rid, pruneVer);
      }
    }
    if (hasEditReceipt && typeof resolvePending === "function") {
      void resolvePending(activeEditReceipt, true);
    }
  }

  if (!params.preview && !params.metadataOnly && Array.isArray(params.turns) && params.turns.length
      && typeof clearThreadInlineError === "function") {
    clearThreadInlineError(id);
  }
  const ingestResult = ingestForThread(scope, id, claudeEvent, params, { prunedEditTurnIds });
  dispatchBusEvent(id, {
    kind: "event",
    event: claudeEvent,
    params,
    ingestResult,
    ...(confirmedEditHandoff ? { editHandoff: { confirmedEditHandoff: true, prunedEditTurnIds } } : {})
  }, dispatched);
  if (!params.preview) scheduleSidebarRefresh();
}

function applyAnchoredCompactionsEvent(eventThreadId, entries, event, rawParams, dispatched) {
  const scope = privateInputScope(session);
  const seed = seedOptionsForThread(eventThreadId);
  const result = applyAnchoredCompactionsToLiveStore(scope, eventThreadId, entries, seed);
  if (result?.applied) {
    for (const { turnId, item } of result.startedEntries || []) {
      receiveCompactionLifecycle({ method: "item/started" }, { threadId: eventThreadId, turnId, item });
    }
    dispatchBusEvent(eventThreadId, {
      kind: "anchoredCompaction",
      event,
      params: rawParams,
      applied: true
    }, dispatched);
    return true;
  }
  if (typeof markLiveThreadStale === "function") markLiveThreadStale(scope, eventThreadId);
  dispatchBusEvent(eventThreadId, {
    kind: "anchoredCompaction",
    event,
    params: rawParams,
    applied: false
  }, dispatched);
  return false;
}

export function receive(event) {
  if (handleRemoteChannelEvent(event)) return;
  const dispatched = new Set();
  const rawParams = event.params || {};
  const mainState = readMainSessionState();
  const selectedId = mainState.selectedId;
  if (event.method === "workspace/changed") {
    if (typeof rawParams.watchId === "string") sessionTools?.workspaceChanged?.(rawParams.watchId);
    return;
  }
  if (event.method === "remote/settingsChanged") { receiveSharedSettings(rawParams); return; }
  if (event.method === "remote/managementChanged") {
    window.dispatchEvent(new CustomEvent("elves-management-updated"));
    return;
  }
  if (event.method === "remote/scheduledTasksChanged") {
    window.dispatchEvent(new Event("elves-scheduled-tasks-changed"));
    return;
  }
  if (event.method === "remote/scheduledMessagesChanged") {
    // 用户要求列表时钟随定时新增、撤回、取消和到期更新，未打开的会话也要补读服务端摘要。
    scheduleSidebarRefresh();
    scheduleRelatedMenuRefresh(event);
    if (typeof rawParams.threadId === "string") {
      dispatchBusEvent(rawParams.threadId, {
        kind: "scheduledMessages",
        event,
        params: rawParams
      }, dispatched);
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
        dispatchBusEvent(rawParams.threadId, {
          kind: "reload",
          event,
          params: rawParams
        }, dispatched);
      }
    }
    return;
  }
  const eventThreadId = rawParams.threadId ?? rawParams.conversationId ?? rawParams.thread?.id;
  if (rawParams.item?.type === "commandExecution" || event.method === "turn/completed"
      || event.method === "item/commandExecution/terminalInteraction") {
    sessionMenu?.observeTaskEvent?.(eventThreadId, event.method, rawParams.item);
  }
  if (event.method === "claude/history/updated") {
    receiveClaudeHistory(rawParams, dispatched);
    return;
  }
  const isOwnAppliedPriorityEcho = event.method === "remote/sidebarChanged"
    && rawParams.reason === "priority"
    && (!rawParams.originDeviceId || rawParams.originDeviceId === session?.device?.id)
    && typeof sidebarPriorityRefreshSuppressions !== "undefined"
    && (() => {
      const now = Date.now();
      const keys = [];
      if (typeof rawParams.originRequestId === "string" && rawParams.originRequestId) {
        keys.push(`req:${rawParams.originRequestId}`);
      }
      if (Number.isInteger(rawParams.priorityRevision)) {
        keys.push(`rev:${rawParams.priorityRevision}`);
      }
      for (const key of keys) {
        const expiresAt = sidebarPriorityRefreshSuppressions.get(key);
        if (expiresAt == null) continue;
        sidebarPriorityRefreshSuppressions.delete(key);
        if (expiresAt >= now) return true;
      }
      return false;
    })();
  // 用户要求（2026-12-10）：Codex / Claude / Antigravity 三端主会话已读统一保留 5 秒防重复刷新：
  // 同步抑制三端统一的 remote/sidebarChanged(reason: "read") 及 Codex 伴随的纯已读 thread/readState/*(firstUnread === null)，
  // 并登记到 sidebarDeferredReadRefreshIds，待保护期下沉或 5 秒到期后按需后台补拉侧栏解锁“移出分组”。
  const isSuppressedReadEvent = typeof eventThreadId === "string"
    && sidebarReadRefreshSuppressions.has(eventThreadId)
    && ((event.method === "remote/sidebarChanged" && rawParams.reason === "read")
      || (["thread/readState/updated", "thread/readState/changed"].includes(event.method)
        && rawParams.readState?.firstUnread === null));
  if (isSuppressedReadEvent && typeof sidebarDeferredReadRefreshIds !== "undefined") {
    sidebarDeferredReadRefreshIds.add(eventThreadId);
  }
  const suppressSidebarRefresh = isSuppressedReadEvent || isOwnAppliedPriorityEcho;
  scheduleRelatedMenuRefresh(event, { suppressReadRefresh: suppressSidebarRefresh });
  if (event.method === "remote/notification") return;
  if (event.method === "remote/unauthorized") { requireAuthentication(); return; }
  if (["remote/disconnected", "remote/reconnected"].includes(event.method)) {
    const available = event.method === "remote/reconnected";
    if (!available && typeof flushStreamPacer === "function") flushStreamPacer();
    const serviceAvailable = event.params?.serviceConnected ?? available;
    setNativeConnectionVersion(nativeConnectionVersion + 1);
    if (session) {
      session.serviceConnected = serviceAvailable;
    }
    const streamOpen = stream?.readyState === EventSource.OPEN;
    const effectiveConnected = backendAvailable() && streamOpen;
    // remote/disconnected 仅反映 Codex 服务连接变化，WS 传输在线时不得误把侧边 AGY/Claude 面板打成离线。
    setConnection(effectiveConnected, { transport: streamOpen });
    if (available) {
      if (typeof clearCompletedLocalEditReverts === "function") clearCompletedLocalEditReverts();
      if (typeof markLiveThreadStale === "function") markLiveThreadStale(privateInputScope(session));
      void withRecoveryErrorSilence(() => refreshConnectedSession()).catch(() => {});
    }
    dispatchBusEvent(null, { kind: "connection", event, connected: effectiveConnected }, dispatched);
    return;
  }
  if (event.method === "remote/resync") {
    if (typeof clearCompletedLocalEditReverts === "function")
      clearCompletedLocalEditReverts(typeof rawParams.threadId === "string" ? rawParams.threadId : null);
    if (!rawParams.threadId && typeof flushStreamPacer === "function") {
      flushStreamPacer();
    } else if (typeof rawParams.threadId === "string") {
      for (const pane of getSubscribedConversationPanes(rawParams.threadId, { includeMain: true })) {
        if (pane?.streamKeyPrefix) flushStreamPacer(pane.streamKeyPrefix);
      }
    }
    if (!rawParams.threadId) sessionTools?.workspaceChanged?.();
    if (typeof rawParams.threadId === "string") {
      if (rawParams.reason === "antigravity_checkpoint" && Array.isArray(rawParams.transcriptUpdates)) {
        const appliedAnchor = applyAnchoredCompactionsEvent(
          eventThreadId,
          rawParams.transcriptUpdates,
          event,
          rawParams,
          dispatched
        );
        if (!appliedAnchor && eventThreadId === selectedId) scheduleSidebarRefresh();
        return;
      }
      // 单会话重同步标脏共享 liveStore 并通知对应订阅面板静默校准。
      if (typeof markLiveThreadStale === "function") markLiveThreadStale(privateInputScope(session), rawParams.threadId);
      scheduleSidebarRefresh();
      dispatchBusEvent(rawParams.threadId, {
        kind: "resync",
        event,
        params: rawParams
      }, dispatched);
      return;
    }
    // 全量重同步可能漏过定时消息变更，即使授权和会话不变，也要在连接核对后重新读取列表；所有后台池会话统一标脏。
    if (typeof markLiveThreadStale === "function") markLiveThreadStale(privateInputScope(session));
    retireScheduledMessageRead();
    void withRecoveryErrorSilence(() => refreshConnectedSession()).catch(() => {});
    dispatchBusEvent(null, { kind: "resync", event, params: rawParams }, dispatched);
    return;
  }
  const params = { ...event.params || {} };
  const nativeError = (() => {
    if (event.method !== "error") return null;
    const error = params.error && typeof params.error === "object" ? params.error : params;
    const message = typeof error.message === "string" ? error.message.trim()
      : typeof params.message === "string" ? params.message.trim() : "";
    const threadId = typeof params.threadId === "string" ? params.threadId
      : typeof error.threadId === "string" ? error.threadId : "";
    const turnId = typeof params.turnId === "string" ? params.turnId
      : typeof params.turn?.id === "string" ? params.turn.id
        : typeof error.turnId === "string" ? error.turnId : "";
    const willRetry = params.willRetry === true || params.will_retry === true
      || error.willRetry === true || error.will_retry === true
      || reconnectMessagePattern.test(message);
    if (!threadId || !turnId || !message) return null;
    const isLocalFallback = error.statusCodeSource === "localFallback"
      || (error.source === "antigravity" && typeof error.code === "number" && error.code < 0);
    const statusCandidates = isLocalFallback
      ? [error.upstreamStatusCode]
      : [
        error.upstreamStatusCode,
        error.statusCode, error.status_code, error.httpStatusCode, error.http_status_code,
        error.error?.statusCode, error.error?.status_code, error.error?.status,
        error.codexErrorInfo?.httpConnectionFailed?.httpStatusCode,
        error.codexErrorInfo?.responseStreamConnectionFailed?.httpStatusCode,
        error.codexErrorInfo?.responseStreamDisconnected?.httpStatusCode,
        error.codexErrorInfo?.responseTooManyFailedAttempts?.httpStatusCode,
        error.codex_error_info?.http_connection_failed?.http_status_code,
        error.codex_error_info?.response_stream_connection_failed?.http_status_code,
        error.codex_error_info?.response_stream_disconnected?.http_status_code,
        error.codex_error_info?.response_too_many_failed_attempts?.http_status_code,
        typeof error.code === "number" || typeof error.code === "string" ? error.code : null
      ];
    const statusCode = statusCandidates.map(value => Number(value))
      .find(value => Number.isInteger(value) && value >= 400 && value <= 599) || null;
    const details = typeof error.additionalDetails === "string" ? error.additionalDetails.trim()
      : typeof params.additionalDetails === "string" ? params.additionalDetails.trim()
        : typeof error.detail === "string" ? error.detail.trim() : "";
    const turnError = {
      ...(typeof error === "object" ? error : {}),
      message,
      ...(details ? { additionalDetails: details } : {}),
      ...(statusCode ? { statusCode } : {})
    };
    return {
      threadId,
      turnId,
      terminal: !willRetry,
      turnError,
      item: willRetry ? {
        // 用户要求同一轮重连只显示一个状态条；次数变化是原位更新，不能按文案生成多条消息。
        id: `native-retry-${turnId}`,
        type: "error",
        message,
        status: "inProgress",
        ...(details ? { additionalDetails: details } : {}),
        threadId,
        turnId,
        ...(statusCode ? { statusCode } : {})
      } : null
    };
  })();
  if (nativeError?.item) params.item = nativeError.item;
  const displayItem = normalizeDisplayedUserMessage(params.item);
  const displayTurnItems = Array.isArray(params.turn?.items)
    ? normalizeDisplayedTurnItems(params.turn.items) : null;
  const turnChanged = displayTurnItems
    && (displayTurnItems.length !== params.turn.items.length
      || displayTurnItems.some((item, index) => item !== params.turn.items[index]));
  if (displayItem !== params.item) params.item = displayItem;
  if (turnChanged) params.turn = { ...params.turn, items: displayTurnItems };
  if (event.method === "remote/diagnosticsRequested") {
    receiveDiagnosticRequest(params);
    return;
  }
  const rawEventStatus = event.method === "thread/status/changed" ? (params.status?.status || params.status) : null;
  const eventStatusType = typeof rawEventStatus === "string" ? rawEventStatus : rawEventStatus?.type;
  if (typeof eventThreadId === "string" && (
    ["thread/started", "turn/started", "turn/completed"].includes(event.method)
    || event.method === "thread/status/changed"
      && (["active", "inProgress", "running"].includes(eventStatusType) || params.passiveSettled === true)
  )) {
    sidebarReadRefreshSuppressions.delete(eventThreadId);
    sidebarReadRefreshSuppressions._tokens?.delete(eventThreadId);
    if (typeof sidebarDeferredReadRefreshIds !== "undefined") sidebarDeferredReadRefreshIds.delete(eventThreadId);
  }
  if (event.method === "remote/relatedThreadsChanged") {
    const closedIds = Array.isArray(params.closedThreadIds) ? params.closedThreadIds : [];
    void retireNativeSideThreads(closedIds)
      .catch(error => notice(error.message, true));
    dispatchBusEvent(null, {
      kind: "relatedThreadsChanged",
      event,
      parentThreadId: eventThreadId,
      closedIds
    }, dispatched);
    scheduleSidebarRefresh();
    return;
  }
  if (event.method === "remote/sideIdleReleased") {
    const scope = privateInputScope(session);
    if (typeof eventThreadId === "string") {
      const ingestResult = ingestForThread(scope, eventThreadId, event, params);
      dispatchBusEvent(eventThreadId, {
        kind: "event",
        event,
        params,
        ingestResult
      }, dispatched);
    }
    return;
  }
  if (event.method === "thread/deleted" && typeof eventThreadId === "string") {
    if (typeof removeLiveThreadStore === "function") removeLiveThreadStore(privateInputScope(session), eventThreadId);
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
      if (typeof abortIdleMessageEdit === "function" && editingMessage?.threadId === eventThreadId) {
        abortIdleMessageEdit(eventThreadId, { reason: "会话已开始压缩上下文" });
      }
      applyAnchoredCompactionsEvent(eventThreadId, [rawParams], event, rawParams, dispatched);
    }
    return;
  }
  let sidebarChanged = false;
  if (nativeError?.terminal && typeof eventThreadId === "string") {
    const failedTurn = {
      id: nativeError.turnId,
      status: "failed",
      error: nativeError.turnError
    };
    sidebarChanged = (typeof applySidebarThreadOutcome === "function"
      && applySidebarThreadOutcome(eventThreadId, failedTurn, { unread: true })) || sidebarChanged;
  }
  if (event.method === "thread/name/updated" && typeof eventThreadId === "string"
      && typeof params.name === "string") {
    sessionTools?.updateThreadTitle?.(eventThreadId, params.name);
    sidebarChanged = applySidebarThreadTitle(eventThreadId, params.name) || sidebarChanged;
  }
  if (["thread/readState/updated", "thread/readState/changed"].includes(event.method)
      && typeof eventThreadId === "string") {
    sidebarChanged = applySidebarThreadReadState(eventThreadId, params.readState) || sidebarChanged;
  }
  if (event.method === "turn/completed" && typeof eventThreadId === "string") {
    // 对齐 Codex App：当前会话且仍跟随最新消息时不计未读；
    // 用户正在查看旧历史、切换到其他会话、页面隐藏或面板不可见时保留未读，
    // 回到底部或重新进入会话后再提交 markRead。
    const unread = eventThreadId !== selectedId
      || !mainState.followMessages
      || typeof document !== "undefined" && document.hidden;
    sidebarChanged = (typeof applySidebarThreadOutcome === "function"
      && applySidebarThreadOutcome(eventThreadId, params.turn, { unread })) || sidebarChanged;
  }
  if (event.method === "turn/started" && typeof eventThreadId === "string") {
    if (typeof clearThreadInlineError === "function") clearThreadInlineError(eventThreadId);
    if (typeof abortIdleMessageEdit === "function" && editingMessage?.threadId === eventThreadId) {
      abortIdleMessageEdit(eventThreadId, { reason: "会话已开始新轮次" });
    }
    sidebarChanged = applySidebarThreadStarted(eventThreadId, params.turn) || sidebarChanged;
  }
  if (event.method === "thread/status/changed" && typeof eventThreadId === "string") {
    const becomingIdle = ["idle", "completed", "failed", "interrupted"].includes(eventStatusType);
    // 被动唤醒收敛回 idle 时与 turn/completed 对齐：仅当未停留在当前会话底部可见区时才记未读，
    // 并即时刷新侧栏状态图标，避免等待 1200ms 侧栏防抖或误闪未读蓝点。
    const unread = becomingIdle && params.passiveSettled === true && (
      eventThreadId !== selectedId
      || !mainState.followMessages
      || typeof document !== "undefined" && document.hidden
    );
    sidebarChanged = (typeof applySidebarThreadStatus === "function"
      && applySidebarThreadStatus(eventThreadId, params.status, { unread })) || sidebarChanged;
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
    const id = params.threadId ?? params.conversationId;
    let resolved = event.method === "serverRequest/resolved";
    if (resolved && typeof id === "string") {
      const state = blockingRequestState(id);
      if (state.retiredEpochs.has(params.requestsEpoch)) return;
      if (state.epoch && params.requestsEpoch !== state.epoch) resolved = false;
    }
    const hadBlockingRequests = typeof id === "string" && id === selectedId
      && mainState.thread?.id === selectedId && (mainState.thread.requests?.length || 0) > 0;
    const snapshot = event.method === "remote/requestsChanged"
      && applyBlockingRequestsSnapshot(id, params.requests, params);
    if (!snapshot) {
      if (typeof id === "string") invalidateBlockingRequests(id, params.requestId, resolved);
      else if (selectedId) invalidateBlockingRequests(selectedId);
    }
    if (typeof id === "string") {
      ingestForThread(privateInputScope(session), id, event, params);
    }
    dispatchBusEvent(typeof id === "string" ? id : null, {
      kind: "requestsChanged",
      event,
      params,
      detail: { snapshot, resolved, hadBlockingRequests }
    }, dispatched);
    scheduleSidebarRefresh();
    return;
  }
  // 实时接受证据跟随事件的线程，不借用当前输入框；同请求的慢核对不能挡住已经到达的原生消息。
  const pending = params.threadId ? receiptForPayload({ threadId: params.threadId }) : null;
  const pendingClientId = pending?.payload?.clientUserMessageId ?? pending?.confirmationClientUserMessageId;
  const eventItems = params.item ? [params.item] : Array.isArray(params.turn?.items) ? params.turn.items : [];
  const matchedPendingItem = typeof pendingClientId === "string" && eventItems.length
    ? acceptedSendItem(eventItems, pendingClientId) : null;
  const threadSending = params.threadId && typeof receiptActivityForThread === "function"
    ? receiptActivityForThread(params.threadId)?.sending : sending;
  if ((!threadSending || threadSending.payload !== pending?.payload) && ["send", "editMessage"].includes(pending?.action)
      && params.threadId === pending.payload?.threadId && matchedPendingItem)
    void resolvePending(pending, true);
  // 用户要求（2026-12-03）：当本页历史编辑的新 userMessage 经实时事件先于 HTTP 返回到达时，
  // 在写入 turns 的同一帧内同步原位裁剪旧分支并渲染新气泡，消除“新气泡与旧编辑框并存”的双渲染及后续整页清屏。
  const activeEditClientId = pending?.action === "editMessage" && params.threadId === pending.payload?.threadId
    ? pendingClientId
    : (typeof editingMessage !== "undefined" && editingMessage && typeof params.threadId === "string"
        && editingMessage.threadId === params.threadId && editingMessage.submitting
        && typeof editingMessage.clientUserMessageId === "string"
      ? editingMessage.clientUserMessageId : null);
  const matchedEditItem = params.threadId === selectedId && typeof activeEditClientId === "string" && eventItems.length
    ? acceptedSendItem(eventItems, activeEditClientId) : null;
  const matchedEditPayload = matchedEditItem
    ? (pending?.action === "editMessage" && pending.payload?.threadId === selectedId ? pending.payload : null)
    : null;
  if (event.method === "remote/asyncQuestionsChanged") {
    scheduleSidebarRefresh();
    if (typeof syncAsyncQuestionsInBlockingState === "function"
        && typeof params.threadId === "string" && Array.isArray(params.requests)) {
      syncAsyncQuestionsInBlockingState(params.threadId, params.requests);
    }
    if (typeof params.threadId === "string") {
      ingestForThread(privateInputScope(session), params.threadId, event, params);
      dispatchBusEvent(params.threadId, {
        kind: "asyncQuestionsChanged",
        event,
        params
      }, dispatched);
    }
    return;
  }
  if (params.item?.type === "contextCompaction" && ["item/started", "item/completed"].includes(event.method)) {
    if (event.method === "item/started" && typeof eventThreadId === "string"
        && typeof abortIdleMessageEdit === "function" && editingMessage?.threadId === eventThreadId) {
      abortIdleMessageEdit(eventThreadId, { reason: "会话已开始压缩上下文" });
    }
    params.item = { ...params.item, completed: event.method === "item/completed" };
  }
  if (event.method === "thread/queue/changed") {
    if (typeof params.threadId === "string") {
      if (typeof applySidebarThreadQueue === "function" && applySidebarThreadQueue(params.threadId, params)) {
        renderSidebar();
      }
      ingestForThread(privateInputScope(session), params.threadId, event, params);
      dispatchBusEvent(params.threadId, {
        kind: "queueChanged",
        event,
        params
      }, dispatched);
    }
    if ((!threadSending || threadSending.payload !== pending?.payload) && pending?.action === "send" && params.threadId === pending.payload?.threadId
        && typeof pendingClientId === "string" && (params.queuedMessages || []).some(message =>
          (message.clientUserMessageId ?? message.submissionOptions?.clientUserMessageId
            ?? (!message.serverQueuedMessageId ? message.id : null)) === pendingClientId))
      void resolvePending(pending, true);
    return;
  }
  if (event.method === "remote/threadReverted" && typeof eventThreadId === "string") {
    if (typeof clearThreadInlineError === "function") clearThreadInlineError(eventThreadId);
    if (pending?.action === "send" && pending.payload?.threadId === eventThreadId)
      retiredSendPayloads.add(pending.payload);
    const localEditInFlight = typeof isLocalMessageEditInFlight === "function"
      ? isLocalMessageEditInFlight(eventThreadId, pending)
      : (pending?.action === "editMessage" && pending.payload?.threadId === eventThreadId
        || busy && editingMessage?.threadId === eventThreadId
        || editingMessage?.threadId === eventThreadId && editingMessage.submitting);
    if (localEditInFlight && typeof editingMessage !== "undefined" && editingMessage?.threadId === eventThreadId) {
      editingMessage.reverted = true;
    }
    const inFlightEditClientId = localEditInFlight
      ? ((typeof editingMessage !== "undefined" && editingMessage?.threadId === eventThreadId ? editingMessage.clientUserMessageId : null)
        || (pending?.action === "editMessage" && pending.payload?.threadId === eventThreadId ? pendingClientId : null))
      : null;
    const revertEcho = typeof consumeLocalEditRevertEcho === "function"
      ? consumeLocalEditRevertEcho(eventThreadId, { inFlight: localEditInFlight, clientUserMessageId: inFlightEditClientId }) : null;
    clearSentMessageDisplays(eventThreadId, {
      retire: true,
      ...(revertEcho && !revertEcho.inFlight && revertEcho.clientUserMessageId
        ? { keepClientId: revertEcho.clientUserMessageId } : {}),
    });
    if (typeof cancelPendingTranscriptPersist === "function") cancelPendingTranscriptPersist(eventThreadId);
    transcriptCache.remove(session?.device.id, eventThreadId);
    if (typeof removeLiveThreadStore === "function") removeLiveThreadStore(privateInputScope(session), eventThreadId);
    // 本页编辑在途收到 remote/threadReverted 时保留既有展示缓存（tokenUsage/sessionMetrics），
    // 等待随后 reloadThread 与新轮首步实测平滑更新，避免上下文环与底栏在回退重发过渡期短暂闪空；外部回退照常清理。
    if (!localEditInFlight) threadDisplays.delete(threadDisplayKey(eventThreadId));
    if (readScope) {
      void readCache.remove(readScope, "transcript", eventThreadId).catch(() => {});
      void readCache.remove(readScope, "thread", eventThreadId).catch(() => {});
    }
    dispatchBusEvent(eventThreadId, {
      kind: "reverted",
      event,
      params,
      localEditInFlight,
      revertEcho
    }, dispatched);
    return;
  }
  receiveCompactionLifecycle(event, params);
  const targetThreadId = eventThreadId ?? nativeError?.threadId ?? params.threadId;
  const eventScope = privateInputScope(session);
  let ingestResult = false;
  if (typeof targetThreadId === "string" && targetThreadId) {
    // 所有会话（主会话/侧边/子智能体）唯一通过 live-ingest 写入共享 liveStore，
    // 再经 dispatchBusEvent 推送给各订阅面板隔离克隆拉取，确保每个 turn.items 只有一个所有者。
    const foregroundUnread = targetThreadId === selectedId
      ? (!mainState.followMessages || (typeof document !== "undefined" && document.hidden))
      : undefined;
    ingestResult = ingestForThread(eventScope, targetThreadId, event, params, {
      nativeError,
      allowUnloadedCreate: Boolean(matchedEditItem),
      ...(typeof foregroundUnread === "boolean" ? { unread: foregroundUnread } : {})
    });
    dispatchBusEvent(targetThreadId, {
      kind: "event",
      event,
      params,
      nativeError,
      ingestResult,
      ...(matchedEditItem ? { editHandoff: { matchedEditItem, matchedEditPayload, activeEditClientId } } : {})
    }, dispatched);
  }
  if (event.method === "skills/changed") {
    void refreshSkillCatalog().catch(() => {});
  }
  if (!suppressSidebarRefresh
      && ["thread/started", "turn/started", "turn/completed", "remote/sidebarChanged", "thread/name/updated", "thread/status/changed",
    "project/changed", "thread/project/updated", "thread/readState/updated", "thread/readState/changed",
    "remote/requestsChanged", "serverRequest/resolved"].includes(event.method)) {
    scheduleSidebarRefresh();
  }
}

export function scheduleRelatedMenuRefresh(event, { suppressReadRefresh = false } = {}) {
  const params = event.params || {}, id = params.threadId ?? params.conversationId ?? params.thread?.id;
  if (!["thread/started", "thread/deleted", "turn/started", "turn/completed",
    "thread/status/changed", "thread/name/updated", "remote/sidebarChanged", "remote/relatedThreadsChanged",
    "remote/scheduledMessagesChanged", "remote/requestsChanged", "serverRequest/resolved",
    "thread/readState/updated", "thread/readState/changed",
    "remote/resync", "remote/reconnected",
    "item/started", "item/completed"].includes(event.method)
    || event.method.startsWith("item/") && !isSubagentItem(params.item || {})) return;
  if (suppressReadRefresh && event.method === "remote/sidebarChanged") return;
  const relevant = sessionMenu?.invalidate(event.method === "thread/deleted" ? null : id, params.parentThreadId);
  const { selectedId } = readMainSessionState();
  if (!relevant || relatedSessionView || !selectedId || !connected || relatedMenuTimer
      || (typeof document !== "undefined" && document.hidden)) return;
  const scope = privateInputScope(session), parent = selectedId;
  setRelatedMenuTimer(setTimeout(() => {
    setRelatedMenuTimer(null);
    if (typeof document !== "undefined" && document.hidden) return;
    if (scope === privateInputScope(session) && readMainSessionState().selectedId === parent && !relatedSessionView)
      void Promise.resolve(sessionMenu.refresh({ background: true })).catch(() => {});
  }, 450));
}
