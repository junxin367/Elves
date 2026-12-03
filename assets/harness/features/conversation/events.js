// 实时事件处理：接收服务事件并更新会话、侧栏、队列与审批，调度关联菜单刷新；已通知版本与延迟重载在 event-sync.js。

import { handleRemoteChannelEvent } from "../../channels.js";
import { receiveDiagnosticRequest } from "../../diagnostics.js";
import { notice } from "../../ui/notice.js";
import { receiveConversationNaming } from "../settings/conversation-naming.js";
import {
  loadSidebar, receiveSharedSettings, renderApprovals, renderGoalStatus, renderMessages, renderSidebar,
  requireAuthentication, resolvePending, scheduleMessages, scheduleStreamItemUpdate, selectThread, updateComposer
} from "../../core/actions.js";
import { updateMainSessionThread } from "../../core/main-session-bridge.js";
import { dispatchToSubscribedPanes, getMainConversationPane } from "../../core/pane-registry.js";
import {
  busy, connected, nativeConnectionVersion, selectedId, session, setNativeConnectionVersion,
  thread, turns
} from "../../core/state.js";
import { readCache, transcriptCache } from "../../core/stores.js";
import { randomId } from "../../core/util.js";
import {
  applyBlockingRequestsSnapshot, invalidateBlockingRequests, syncAsyncQuestionsInBlockingState
} from "../approval-requests.js";
import {
  blockingRequestState, notifiedQuestions, questionVersion, replaceAsyncQuestions,
  setNotifiedQuestions, setQuestionVersion
} from "../approval-state.js";
import { recoverFailedInput } from "../composer/draft-restore.js";
import { updateContextUsage } from "../composer/metrics.js";
import { rememberRemoteFastPreference } from "../composer/model-catalog.js";
import { rememberPermissionSelection } from "../composer/options-state.js";
import { sending } from "../composer/send-state.js";
import { refreshSkillCatalog } from "../composer/skills.js";
import { reloadScheduledMessages, retireScheduledMessageRead } from "../composer/scheduled-message.js";
import { receiveCompactionLifecycle, reconcileCompaction } from "./compaction.js";
import {
  notifiedStatus, scheduleReload, scheduleSidebarRefresh, setNotifiedPassiveState, setNotifiedStatus,
  setNotifiedTokenUsage, setPendingPassiveReadThreadId, setStatusVersion, setTokenUsageVersion, statusVersion, tokenUsageVersion
} from "./event-sync.js";
import {
  claudeHistoryCursor, clearThreadInlineError, completedItem, currentClaudeHistoryOrder, historyAutoFailed,
  historyError, historyInitialized, isKnownUnloadedHistoryTurn, itemVersions, messageVersion,
  normalizeDisplayedTurnItems, normalizeDisplayedUserMessage, orderClaudeHistoryTurns, partialItems,
  restoreClaudeHistoryOrder, setFollowMessages, setHistoryCursor, followMessages, setMessageVersion,
  setRecentHistoryPage, setSessionPlan, transcriptChecking, turnFieldVersions, turnVersions
} from "./history-state.js";
import { retireNativeHistoryTurns } from "./history.js";
import { ingestBackgroundThreadEvent } from "./live-ingest.js";
import { markLiveThreadStale, removeLiveThreadStore } from "./live-store.js";
import { flushMainStreamPacer, flushStreamPacer } from "./stream-pacer.js";
import { acceptedSendItem } from "./pending-state.js";
import { receiptForPayload } from "./receipt-registry.js";
import {
  enrichTurnTranscriptEvents, mergeItemProjection, mergeTranscriptEvents, transcriptEvents, transcriptEventTypes
} from "./transcript-events.js";
import { cancelPendingTranscriptPersist, rememberTranscript } from "./transcript.js";
import { goalVersion, notifiedGoal, setGoalVersion, setNotifiedGoal } from "../goal/state.js";
import {
  applyAcceptedMessageEdit, applyMessageEditProgress, clearCompletedLocalEditReverts, consumeLocalEditRevertEcho,
  editingMessage, isLocalMessageEditInFlight, markMessageEditApplied, noteLocalEditReverted, setEditingMessage,
  settleLocalEditRevertAfterApply
} from "../messages/message-edit.js";
import { isSubagentItem } from "../messages/subagents.js";
import { markVisibleThreadRead } from "../messages/user-content.js";
import { applyQueueSnapshot, reloadQueue } from "../queue/queue.js";
import { clearSentMessageDisplays, reconcileConfirmedInputOrder, reconcileSentMessageDisplays, retiredSendPayloads } from "../queue/sent-display.js";
import {
  queueVersion, setNotifiedQueue, setNotifiedQueueEdits, setQueueVersion, syncEditableMessageMetadata
} from "../queue/state.js";
import { backendAvailable, claudeThreadId, isActiveThread, privateInputScope } from "../session/capabilities.js";
import { stream, withRecoveryErrorSilence } from "../session/connection-state.js";
import { refreshConnectedSession, setConnection } from "../session/connection.js";
import { relatedMenuTimer, relatedSessionView, setRelatedMenuTimer } from "../session/related-state.js";
import { retireNativeSideThreads } from "../session/related.js";
import { currentThreadDisplay, readScope, threadDisplayKey, threadDisplays } from "../session/thread-cache.js";
import {
  applySidebarThreadOutcome, applySidebarThreadReadState, applySidebarThreadStarted, applySidebarThreadStatus,
  applySidebarThreadTitle, normalizeTurnOutcome,
  sidebarReadRefreshSuppressions
} from "../sidebar/list-state.js";
import { rememberBackgroundThreadDisplay, rememberThreadDisplay, renderOutcomeMarker } from "../session/thread-display.js";
import { sessionMenu, sessionTools } from "../shell-state.js";
import { threadDeleted } from "../sidebar/deletion-state.js";
import { applyThreadDeletion } from "../sidebar/thread-deletion.js";

const reconnectMessagePattern = /^Reconnecting(?:\.{3}|…)?\s+\d+\s*\/\s*\d+$/iu;

function dispatchBusEvent(threadId, packet, dispatched = null) {
  const eventName = packet?.event?.method || packet?.kind || "bus.event";
  const targetId = typeof threadId === "string" && threadId ? threadId : null;
  if (typeof dispatchToSubscribedPanes === "function") {
    const result = dispatchToSubscribedPanes(
      targetId,
      pane => pane.handleBusEvent?.(packet),
      { includeMain: true, eventName, dispatched }
    );
    // 兼容未挂载 mainPane 的独立 VM 切片测试环境：当主面板不存在且事件命中当前选中线程或广播时执行一次主处理。
    if (!result.mainDelivered && typeof packet?.mainHandler === "function"
        && (targetId == null || targetId === selectedId)) {
      const activeMain = typeof getMainConversationPane === "function" ? getMainConversationPane() : null;
      if (!activeMain) packet.mainHandler(null);
    }
    return result;
  }
  if (typeof packet?.mainHandler === "function" && (targetId == null || targetId === selectedId)) {
    packet.mainHandler(null);
  }
  return { deliveredPanes: [], mainDelivered: false, errors: [] };
}

function receiveClaudeHistory(params, dispatched = null) {
  const id = params.threadId;
  // 临时正文不改变其他会话的标题、未读或队列；但后台已加载会话仍需实时吸收正式快照与预览，确保切回即见最新内容。
  if (id !== selectedId) {
    if (typeof ingestBackgroundThreadEvent === "function")
      ingestBackgroundThreadEvent(privateInputScope(session), { method: "claude/history/updated" }, params, { selectedId });
    dispatchBusEvent(id, { kind: "event", event: { method: "claude/history/updated", params }, params }, dispatched);
    if (!params.preview) scheduleSidebarRefresh();
    return;
  }
  if (!params.thread || params.thread.id !== id || !Array.isArray(params.turns)) return;
  let shouldRefreshSidebar = false;
  let shouldMarkRead = false;
  const claudeEvent = { method: "claude/history/updated", params };
  dispatchBusEvent(id, {
    kind: "event",
    event: claudeEvent,
    params,
    mainHandler: () => {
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
          // 本页历史消息编辑提交进行中且新消息尚未进入权威快照（如回退后的中间帧）：
          // 暂不卸载正在展示加载态与分阶段进度的行内编辑框，避免画面闪空；若原编辑轮次已从快照消失则记下已回退标记。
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
          shouldRefreshSidebar = true;
          return;
        }
        // 用户要求（2026-12-03）：Claude 权威快照已携带本次编辑确认的新消息时，立即在同一帧内原位退出编辑态、
        // 清理旧分支并接替正文，保留编辑前历史且不触发整页清空重绘。
        confirmedEditHandoff = true;
        const editedTurnId = (hasLocalEditor ? editingMessage.turnId : null)
          || (hasEditReceipt ? activeEditReceipt.payload?.turnId : null) || null;
        if (hasLocalEditor && typeof setEditingMessage === "function") setEditingMessage(null);
        if (typeof clearSentMessageDisplays === "function") clearSentMessageDisplays(id, { retire: true });
        if (typeof setRecentHistoryPage === "function") setRecentHistoryPage(null);
        if (typeof markMessageEditApplied === "function") markMessageEditApplied(id, activeEditClientId);
        if (typeof settleLocalEditRevertAfterApply === "function") settleLocalEditRevertAfterApply(id, activeEditClientId);
        if (typeof setFollowMessages === "function") setFollowMessages(true);
        if (editedTurnId) {
          const authoritativeIds = new Set(Array.isArray(params.turnIds)
            ? params.turnIds : params.turns.map(turn => turn?.id).filter(Boolean));
          const entries = [...turns.entries()];
          const cutIndex = entries.findIndex(([turnKey]) => turnKey === editedTurnId);
          if (cutIndex >= 0) {
            const pruneVersion = messageVersion + 1;
            prunedEditTurnIds = [];
            for (const [turnKey] of entries.slice(cutIndex)) {
              if (authoritativeIds.has(turnKey)) continue;
              prunedEditTurnIds.push(turnKey);
              turns.delete(turnKey);
              turnVersions.set(turnKey, pruneVersion);
              for (const key of [...partialItems]) if (key.startsWith(`${turnKey}:`)) partialItems.delete(key);
              if (typeof turnFieldVersions !== "undefined") {
                for (const key of [...turnFieldVersions.keys()]) if (key.startsWith(`${turnKey}:`)) turnFieldVersions.delete(key);
              }
              if (typeof transcriptEvents !== "undefined") {
                for (const [eventKey, entry] of [...transcriptEvents.entries()]) {
                  if (entry?.turnId === turnKey) transcriptEvents.delete(eventKey);
                }
              }
            }
          }
        }
        if (hasEditReceipt && typeof resolvePending === "function")
          void resolvePending(activeEditReceipt, true);
      }
      const version = setMessageVersion(messageVersion + 1);
      if (!params.preview) {
        if (Array.isArray(params.sessionPlan)) {
          setSessionPlan(params.sessionPlan);
          turnFieldVersions.set("$session:plan", version);
        }
        updateMainSessionThread({ ...thread, ...params.thread });
        setNotifiedGoal(thread.goal); setGoalVersion(goalVersion + 1);
        if (thread.compaction) reconcileCompaction(id, thread.compaction);
        setNotifiedStatus(thread.status); setStatusVersion(statusVersion + 1);
        setNotifiedQueue(thread.queuedMessages); setNotifiedQueueEdits(thread.queuedEdits || []); setQueueVersion(queueVersion + 1);
      }
      // 用户要求同步后旧内部摘要气泡消失；完整快照给出全部有效轮次 ID，仅移除已失效的原生轮次，不删除待发送预览。
      if (!params.preview) retireNativeHistoryTurns(params.turnIds, version, version);
      // 共享会话提供同一原生历史的完整投影；替换对应轮次，CLI 消息不依赖刷新或再次发送。
      let applied = false;
      for (const snapshot of [...params.turns].reverse()) {
        if (!snapshot?.id || !Array.isArray(snapshot.items)) continue;
        let value = { ...snapshot, items: normalizeDisplayedTurnItems(snapshot.items) };
        if (!params.preview && value.items.some(i => i.type === "contextCompaction")) {
          const prior = turns.get(value.id)?.items || [];
          value.items = value.items.map(i => i.type === "contextCompaction"
            ? mergeItemProjection(prior.find(p => p.id === i.id), i) : i);
        }
        if (params.preview) {
          // 用户要求 Claude 正文稳定：终端预览只能更新当前临时气泡，不能用其附带的旧快照覆盖正式消息。
          // 原生正文基线变化、连接切换或轮次结束后，迟到预览必须丢弃；旧服务无基线时等待正式历史。
          const current = turns.get(value.id), basis = value._nativePreviewBasis;
          if (!current || current.status !== "inProgress" || !/^[0-9a-f]{64}$/i.test(basis || "")
              || current._nativePreviewBasis !== basis || !current._process || current._process !== value._process
              || current._nativeUserId !== value._nativeUserId) continue;
          const previewItemId = `native-live-${current._nativeUserId}`;
          const preview = value.items.find(item => item.id === previewItemId && item.type === "agentMessage"
            && item._nativePreview === true && typeof item.text === "string" && item.text.trim());
          if (!preview) continue;
          const previous = current.items?.find(item => item.id === previewItemId && item._nativePreview === true);
          if (previous) {
            const before = previous.text.replace(/\s/gu, ""), after = preview.text.replace(/\s/gu, "");
            if (before === after || !after.startsWith(before)) continue;
          }
          value = { ...current, items: [...(current.items || []).filter(item => item.id !== previewItemId), preview] };
        }
        turns.set(value.id, enrichTurnTranscriptEvents(value));
        applied = true;
        if (!params.preview) turnVersions.set(value.id, version);
        for (const item of value.items) {
          if (params.preview && item._nativePreview !== true) continue;
          itemVersions.set(`${value.id}:${item.id}`, version);
          partialItems.delete(`${value.id}:${item.id}`);
        }
      }
      if (!params.preview) {
        if (!Array.isArray(params.turnIds) && prunedEditTurnIds?.length
            && typeof currentClaudeHistoryOrder === "function" && typeof restoreClaudeHistoryOrder === "function") {
          const currentOrder = currentClaudeHistoryOrder();
          if (Array.isArray(currentOrder)) {
            const removedSet = new Set(prunedEditTurnIds);
            restoreClaudeHistoryOrder(currentOrder.filter(turnKey => !removedSet.has(turnKey)));
          }
        }
        const order = orderClaudeHistoryTurns(params.turnIds, version);
        const cursor = claudeHistoryCursor(order);
        if (cursor !== undefined) setHistoryCursor(cursor);
      }
      if (!params.preview && !params.metadataOnly && Array.isArray(params.turns) && params.turns.length
          && typeof clearThreadInlineError === "function") {
        clearThreadInlineError(id);
      }
      // 正文流只刷新消息；完整原生快照再保存缓存和更新侧栏，避免逐字重复写历史。
      // 同步阶段收到 Claude 实时预览时同样立即刷新发送按钮以退出“同步中…”。
      if (params.preview) {
        if (applied) {
          scheduleMessages();
          if (typeof sending !== "undefined" && sending?.phase === "syncing") updateComposer();
          const scope = privateInputScope(session);
          if (scope && typeof ingestBackgroundThreadEvent === "function") {
            ingestBackgroundThreadEvent(scope, claudeEvent, params, { selectedId, allowSelected: true });
          }
        }
        return;
      }
      reconcileSentMessageDisplays(id, thread.queuedMessages);
      rememberThreadDisplay(thread);
      if (typeof renderOutcomeMarker === "function") renderOutcomeMarker(thread);
      // 只有会话状态或队列变化时不重新序列化整份正文缓存；
      // 编辑原位接替先完成同步渲染再落盘快照，确保 rememberTranscript 记录最新的 DOM 与贴底跟随态。
      if (confirmedEditHandoff) {
        updateComposer();
        if (typeof renderMessages === "function") renderMessages();
        else scheduleMessages();
        if (!params.metadataOnly) rememberTranscript();
      } else {
        if (!params.metadataOnly) rememberTranscript();
        updateComposer();
        scheduleMessages();
      }
      if (params.metadataOnly) {
        const scope = privateInputScope(session);
        if (scope && typeof ingestBackgroundThreadEvent === "function") {
          if (!ingestBackgroundThreadEvent(scope, claudeEvent, params, { selectedId, allowSelected: true })
              && typeof getMainConversationPane === "function") {
            getMainConversationPane()?.syncLiveStore?.();
          }
        }
      }
      shouldRefreshSidebar = true;
      shouldMarkRead = Boolean(params.completed);
    }
  }, dispatched);
  if (shouldRefreshSidebar) scheduleSidebarRefresh();
  if (shouldMarkRead) void markVisibleThreadRead().catch(() => {});
}

// Claude 的开始、AGY 的自动完成只携带一个原生条目。位置不存在时整批交给历史核对，不创建空轮次。
function applyAnchoredCompactions(id, entries) {
  if (selectedId !== id || thread?.id !== id || !Array.isArray(entries) || !entries.length) return false;
  for (const entry of entries) {
    if (!entry || typeof entry.turnId !== "string") return false;
    const { turnId, item, afterItemId } = entry;
    const row = turns.get(turnId), anchor = afterItemId || item?.beforeItemId;
    if (!row || !Array.isArray(row.items) || item?.type !== "contextCompaction" || !item.id
        || anchor && !row.items.some(i => i.id === anchor)) return false;
  }
  const version = setMessageVersion(messageVersion + 1);
  for (const { turnId, item, afterItemId } of entries) {
    const turn = turns.get(turnId), items = [...turn.items], i = items.findIndex(v => v.id === item.id);
    const previous = items[i];
    if (afterItemId && completedItem(previous)) continue;
    if (i >= 0) items.splice(i, 1);
    const at = afterItemId ? items.findIndex(v => v.id === afterItemId) + 1
      : item.beforeItemId ? items.findIndex(v => v.id === item.beforeItemId) : items.length;
    items.splice(at, 0, mergeItemProjection(previous, item));
    turns.set(turnId, enrichTurnTranscriptEvents({ ...turn, items }));
    itemVersions.set(`${turnId}:${item.id}`, version);
    // 自动完成检查点只属于正文，不证明另一次手动压缩已结束。
    if (afterItemId)
      receiveCompactionLifecycle({ method: "item/started" }, { threadId: id, turnId, item });
  }
  scheduleMessages();
  return true;
}
export function receive(event) {
  if (handleRemoteChannelEvent(event)) return;
  const dispatched = new Set();
  const rawParams = event.params || {};
  if (event.method === "workspace/changed") {
    if (typeof rawParams.watchId === "string") sessionTools?.workspaceChanged?.(rawParams.watchId);
    return;
  }
  if (event.method === "remote/settingsChanged") { receiveSharedSettings(rawParams); return; }
  if (event.method === "remote/managementChanged") {
    window.dispatchEvent(new CustomEvent("codex-elves-management-updated"));
    return;
  }
  if (event.method === "remote/scheduledTasksChanged") {
    window.dispatchEvent(new Event("codex-elves-scheduled-tasks-changed"));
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
        params: rawParams,
        mainHandler: () => { void reloadScheduledMessages(rawParams.threadId); }
      }, dispatched);
    }
    return;
  }
  if (event.method === "remote/conversationNaming") {
    receiveConversationNaming(rawParams);
    if (rawParams.state === "completed") {
      scheduleSidebarRefresh();
      if (typeof rawParams.threadId === "string") {
        dispatchBusEvent(rawParams.threadId, {
          kind: "reload",
          event,
          params: rawParams,
          mainHandler: () => { scheduleReload(); }
        }, dispatched);
      }
    }
    return;
  }
  const eventThreadId = rawParams.threadId ?? rawParams.conversationId ?? rawParams.thread?.id;
  if (event.method === "claude/history/updated") {
    receiveClaudeHistory(rawParams, dispatched);
    return;
  }
  const suppressSidebarRefresh = event.method === "remote/sidebarChanged"
    && rawParams.reason === "read"
    && typeof eventThreadId === "string" && sidebarReadRefreshSuppressions.has(eventThreadId);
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
    const effectiveConnected = backendAvailable() && stream?.readyState === EventSource.OPEN;
    setConnection(effectiveConnected);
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
    if (!rawParams.threadId && typeof flushStreamPacer === "function") flushStreamPacer();
    else if (rawParams.threadId === selectedId) {
      if (typeof flushMainStreamPacer === "function") flushMainStreamPacer();
      else if (typeof flushStreamPacer === "function") flushStreamPacer();
    }
    if (!rawParams.threadId) sessionTools?.workspaceChanged?.();
    if (typeof rawParams.threadId === "string") {
      if (rawParams.reason === "antigravity_checkpoint" && Array.isArray(rawParams.transcriptUpdates)) {
        let appliedAnchor = false;
        dispatchBusEvent(eventThreadId, {
          kind: "resync",
          event,
          params: rawParams,
          mainHandler: () => {
            appliedAnchor = applyAnchoredCompactions(eventThreadId, rawParams.transcriptUpdates);
            if (!appliedAnchor) scheduleReload();
          }
        }, dispatched);
        if (eventThreadId !== selectedId) {
          if (typeof markLiveThreadStale === "function") markLiveThreadStale(privateInputScope(session), eventThreadId);
          return;
        }
        if (!appliedAnchor) scheduleSidebarRefresh();
        return;
      }
      // 单会话重同步只补对应正文，避免重复刷新整个页面；后台已缓存会话标脏待切回静默校准。
      if (rawParams.threadId !== selectedId && typeof markLiveThreadStale === "function")
        markLiveThreadStale(privateInputScope(session), rawParams.threadId);
      scheduleSidebarRefresh();
      dispatchBusEvent(rawParams.threadId, {
        kind: "resync",
        event,
        params: rawParams,
        mainHandler: () => { scheduleReload(); }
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
  ))
    sidebarReadRefreshSuppressions.delete(eventThreadId);
  if (event.method === "remote/relatedThreadsChanged") {
    const closedIds = Array.isArray(params.closedThreadIds) ? params.closedThreadIds : [];
    void retireNativeSideThreads(closedIds)
      .catch(error => notice(error.message, true));
    dispatchBusEvent(null, {
      kind: "relatedThreadsChanged",
      event,
      parentThreadId: eventThreadId,
      closedIds,
      mainHandler: () => {
        if (relatedSessionView?.kind === "side" && relatedSessionView.parentThreadId === eventThreadId)
          scheduleReload();
      }
    }, dispatched);
    scheduleSidebarRefresh();
    return;
  }
  if (event.method === "remote/sideIdleReleased") {
    if (typeof eventThreadId === "string" && typeof ingestBackgroundThreadEvent === "function")
      ingestBackgroundThreadEvent(privateInputScope(session), event, params, { selectedId, allowSelected: true });
    if (typeof eventThreadId === "string") {
      dispatchBusEvent(eventThreadId, {
        kind: "event",
        event,
        params,
        mainHandler: () => { scheduleReload(); }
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
    if (eventThreadId !== selectedId && typeof markLiveThreadStale === "function")
      markLiveThreadStale(privateInputScope(session), eventThreadId);
    if (typeof eventThreadId === "string") {
      dispatchBusEvent(eventThreadId, {
        kind: "anchoredCompaction",
        event,
        params: rawParams,
        mainHandler: () => {
          if (applyAnchoredCompactions(eventThreadId, [rawParams])) {
            if (typeof getMainConversationPane === "function") getMainConversationPane()?.syncLiveStore?.();
          } else {
            if (typeof markLiveThreadStale === "function") markLiveThreadStale(privateInputScope(session), eventThreadId);
            scheduleReload();
          }
        }
      }, dispatched);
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
    if (eventThreadId === selectedId && thread) {
      thread.lastTurnOutcome = normalizeTurnOutcome(failedTurn);
      thread.status = "failed";
      thread.priority = { ...(thread.priority || {}), active: false, attentionState: "error" };
      if (typeof renderOutcomeMarker === "function") renderOutcomeMarker(thread);
      if (typeof rememberThreadDisplay === "function")
        rememberThreadDisplay({ id: eventThreadId, lastTurnOutcome: thread.lastTurnOutcome });
    }
  }
  if (event.method === "thread/name/updated" && typeof eventThreadId === "string"
      && typeof params.name === "string") {
    sessionTools?.updateThreadTitle?.(eventThreadId, params.name);
    sidebarChanged = applySidebarThreadTitle(eventThreadId, params.name) || sidebarChanged;
    if (eventThreadId === selectedId && thread) {
      thread.title = params.name;
      const title = typeof document === "undefined" ? null : document.getElementById("thread-title");
      if (title) title.textContent = thread.viewKind === "subagent"
        ? thread.agentName || params.name : params.name;
      rememberThreadDisplay({ id: eventThreadId, title: params.name });
    }
  }
  if (["thread/readState/updated", "thread/readState/changed"].includes(event.method)
      && typeof eventThreadId === "string") {
    sidebarChanged = applySidebarThreadReadState(eventThreadId, params.readState) || sidebarChanged;
    if (eventThreadId === selectedId && thread) {
      thread.readState = params.readState;
      thread.hasUnreadTurn = params.readState?.firstUnread != null;
      if (thread.viewKind === "side") sidebarChanged = true;
    }
  }
  if (event.method === "turn/completed" && typeof eventThreadId === "string") {
    // 对齐 Codex App：当前会话且仍跟随最新消息时不计未读；
    // 用户正在查看旧历史、切换到其他会话、页面隐藏或面板不可见时保留未读，
    // 回到底部或重新进入会话后再提交 markRead。
    const unread = eventThreadId !== selectedId
      || !followMessages
      || typeof document !== "undefined" && document.hidden;
    sidebarChanged = (typeof applySidebarThreadOutcome === "function"
      && applySidebarThreadOutcome(eventThreadId, params.turn, { unread })) || sidebarChanged;
    if (eventThreadId === selectedId && thread) {
      if (thread.viewKind === "side") thread.hasUnreadTurn = unread;
      thread.lastTurnOutcome = normalizeTurnOutcome(params.turn);
      // 侧边没有可依赖的主侧栏行，完成事件须同时结束详情里的旧执行快照，再同步七种状态。
      thread.status = params.turn?.status || "completed";
      thread.priority = { ...(thread.priority || {}), active: false,
        attentionState: thread.lastTurnOutcome.status === "failed" ? "error" : thread.hasUnreadTurn ? "unread" : "idle" };
      if (typeof renderOutcomeMarker === "function") renderOutcomeMarker(thread);
      if (typeof rememberThreadDisplay === "function")
        rememberThreadDisplay({ id: eventThreadId, lastTurnOutcome: thread.lastTurnOutcome });
      // 侧边页面没有主会话侧栏，仍需立即把“可见/跟随”判定同步到外层标签；
      // 已读回执成功后会再次强制发送 false，隐藏或滚离底部则发送 true。
      if (thread.viewKind === "side") sidebarChanged = true;
    }
  }
  if (event.method === "turn/started" && typeof eventThreadId === "string") {
    if (typeof clearThreadInlineError === "function") clearThreadInlineError(eventThreadId);
    sidebarChanged = applySidebarThreadStarted(eventThreadId, params.turn) || sidebarChanged;
    if (eventThreadId === selectedId && thread && !(thread.lastTurnOutcome?.turnId === params.turn?.id
        && ["completed", "failed", "interrupted"].includes(thread.lastTurnOutcome?.status))) {
      thread.status = params.turn?.status || { type: "active" };
      thread.lastTurnOutcome = null;
      thread.priority = { ...(thread.priority || {}), active: true, attentionState: "active" };
      if (typeof renderOutcomeMarker === "function") renderOutcomeMarker(thread);
      if (typeof rememberThreadDisplay === "function")
        rememberThreadDisplay({ id: eventThreadId, lastTurnOutcome: null });
      // 新轮次启动瞬间立即撤下旧末轮编辑能力，避免 < 450ms 快轮次结束时与旧末轮同时出现两个编辑按钮。
      thread.messageEditReady = false;
      thread.editableMessage = null;
      syncEditableMessageMetadata();
      sidebarChanged = true;
    }
  }
  if (event.method === "thread/status/changed" && typeof eventThreadId === "string") {
    const becomingIdle = ["idle", "completed", "failed", "interrupted"].includes(eventStatusType);
    // 被动唤醒收敛回 idle 时与 turn/completed 对齐：仅当未停留在当前会话底部可见区时才记未读，
    // 并即时刷新侧栏状态图标，避免等待 1200ms 侧栏防抖或误闪未读蓝点。
    const unread = becomingIdle && params.passiveSettled === true && (
      eventThreadId !== selectedId
      || !followMessages
      || typeof document !== "undefined" && document.hidden
    );
    sidebarChanged = (typeof applySidebarThreadStatus === "function"
      && applySidebarThreadStatus(eventThreadId, params.status, { unread })) || sidebarChanged;
    if (eventThreadId === selectedId && thread && thread.viewKind === "side"
        && becomingIdle && params.passiveSettled === true) {
      thread.hasUnreadTurn = unread;
      sidebarChanged = true;
    }
  }
  if (sidebarChanged) renderSidebar();
  if (event.method === "thread/settings/updated" && typeof params.fastMode === "boolean") {
    rememberRemoteFastPreference(params.threadId, params.fastMode);
    if (params.threadId === selectedId) updateComposer();
  }
  if (event.method === "thread/settings/updated" && typeof params.permissionMode === "string") {
    rememberPermissionSelection(params.threadId, params.permissionMode, params.permissionRevision || 0);
    if (selectedId === params.threadId) updateComposer();
  }
  if (event.method === "thread/settings/updated" && params.nativeCapabilities && typeof params.nativeCapabilities === "object") {
    if (thread?.id === params.threadId) {
      thread.nativeCapabilities = { ...(thread.nativeCapabilities || {}), ...params.nativeCapabilities };
      thread.capabilities = {
        ...(thread.capabilities || {}),
        ...(typeof params.nativeCapabilities.goal === "boolean" ? { goalComposer: params.nativeCapabilities.goal } : {}),
        ...(typeof params.nativeCapabilities.compact === "boolean" ? { compact: params.nativeCapabilities.compact } : {}),
      };
    }
    if (selectedId === params.threadId) updateComposer();
  }
  if (event.method === "thread/settings/updated"
      && (typeof params.model === "string" || typeof params.reasoningEffort === "string")) {
    if (thread?.id === params.threadId) {
      if (typeof params.model === "string" && params.model) thread.model = params.model;
      if (typeof params.reasoningEffort === "string") thread.reasoningEffort = params.reasoningEffort;
      rememberThreadDisplay();
    }
    if (selectedId === params.threadId) updateComposer();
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
      && thread?.id === selectedId && (thread.requests?.length || 0) > 0;
    const snapshot = event.method === "remote/requestsChanged"
      && applyBlockingRequestsSnapshot(id, params.requests, params);
    if (!snapshot && (typeof id !== "string" || id === selectedId)) {
      if (typeof id === "string") invalidateBlockingRequests(id, params.requestId, resolved);
      else if (selectedId) invalidateBlockingRequests(selectedId);
      scheduleReload();
    } else if (!snapshot && typeof id === "string") {
      invalidateBlockingRequests(id, params.requestId, resolved);
    } else if (snapshot && hadBlockingRequests && (thread?.requests?.length || 0) === 0 && !isActiveThread()) {
      // 空闲态阻塞问答/审批表单清空后补一次延迟重载，同步刷新后端 messageEditReady 与 editableMessage。
      scheduleReload();
    }
    if (typeof id === "string" && typeof ingestBackgroundThreadEvent === "function") {
      ingestBackgroundThreadEvent(privateInputScope(session), event, params, { selectedId, allowSelected: true });
    }
    dispatchBusEvent(typeof id === "string" ? id : null, {
      kind: "requestsChanged",
      event,
      params,
      detail: { snapshot, resolved },
      mainHandler: () => { scheduleMessages(); }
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
  if ((!sending || sending.payload !== pending?.payload) && ["send", "editMessage"].includes(pending?.action)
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
    if (typeof params.threadId === "string" && typeof ingestBackgroundThreadEvent === "function") {
      ingestBackgroundThreadEvent(privateInputScope(session), event, params, { selectedId, allowSelected: true });
    }
    if (typeof params.threadId === "string") {
      dispatchBusEvent(params.threadId, {
        kind: "asyncQuestionsChanged",
        event,
        params,
        mainHandler: () => {
          setNotifiedQuestions(Array.isArray(params.requests) ? params.requests : []);
          setQuestionVersion(questionVersion + 1);
          if (thread?.id === selectedId) {
            const previous = (thread.requests || []).filter(request => request.method === "remote/requestUserInputAsync");
            replaceAsyncQuestions(thread, notifiedQuestions); renderApprovals();
            if (previous.some(request => !notifiedQuestions.some(current => current.id === request.id))) scheduleReload();
          }
        }
      }, dispatched);
    }
    return;
  }
  if (params.item?.type === "contextCompaction" && ["item/started", "item/completed"].includes(event.method)) {
    params.item = { ...params.item, completed: event.method === "item/completed" };
  }
  if (event.method === "thread/queue/changed") {
    if (typeof params.threadId === "string" && typeof ingestBackgroundThreadEvent === "function")
      ingestBackgroundThreadEvent(privateInputScope(session), event, params, { selectedId, allowSelected: true });
    if (typeof params.threadId === "string") {
      dispatchBusEvent(params.threadId, {
        kind: "queueChanged",
        event,
        params,
        mainHandler: () => {
          if (!applyQueueSnapshot(params.threadId, params.queuedMessages, params.queuedEdits, params))
            void reloadQueue().catch(error => notice(error.message, true));
        }
      }, dispatched);
    }
    if ((!sending || sending.payload !== pending?.payload) && pending?.action === "send" && params.threadId === pending.payload?.threadId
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
    threadDisplays.delete(threadDisplayKey(eventThreadId));
    if (readScope) {
      void readCache.remove(readScope, "transcript", eventThreadId).catch(() => {});
      void readCache.remove(readScope, "thread", eventThreadId).catch(() => {});
    }
    dispatchBusEvent(eventThreadId, {
      kind: "reverted",
      event,
      params,
      mainHandler: () => {
        if (localEditInFlight) return;
        if (revertEcho?.matched) {
          // 本次本地编辑的 remote/threadReverted 回声晚于 HTTP 200 / 原生确认到达（如 Claude 热会话 emit_snapshot: false）：
          // 已一次性消费回声凭证，绝不触发 selectThread 清屏，仅静默补拉保持元数据对齐。
          scheduleReload();
        } else {
          // 其他端回退当前会话时，若本页编辑框已有未提交的修改内容，先保留草稿再重载，避免静默丢稿。
          if (editingMessage?.threadId === eventThreadId
              && editingMessage.text.trim()
              && editingMessage.text !== editingMessage.originalText) {
            const unsavedText = editingMessage.text;
            setEditingMessage(null);
            void recoverFailedInput({
              id: `reverted-edit-${randomId()}`,
              action: "editMessage",
              deviceId: session?.device.id,
              payload: { threadId: eventThreadId, prompt: unsavedText },
              draft: { text: unsavedText, skills: [], attachments: [], goalMode: null },
            }).catch(() => {});
            notice("其他端已回退该会话，你未提交的编辑文字已保留。", true);
          }
          void selectThread(selectedId, { closeSidebar: false, force: true }).catch(error => notice(error.message, true));
        }
      }
    }, dispatched);
    return;
  }
  receiveCompactionLifecycle(event, params);
  const targetThreadId = eventThreadId ?? nativeError?.threadId ?? params.threadId;
  const eventScope = privateInputScope(session);
  let ingestedIntoLiveStore = false;
  if (typeof targetThreadId === "string" && targetThreadId
      && typeof ingestBackgroundThreadEvent === "function") {
    // 所有会话（含当前主会话）先统一写入已隔离克隆引用的共享 liveStore，再经由 dispatchBusEvent 分发给全部订阅面板：
    // 1. 彻底解除主处理器异常对同线程侧边面板的数据阻断；
    // 2. 前台可见且贴底的当前会话显式透传 unread 判定，避免覆盖已读态。
    const foregroundUnread = targetThreadId === selectedId
      ? ((typeof followMessages === "boolean" && !followMessages) || (typeof document !== "undefined" && document.hidden))
      : undefined;
    ingestedIntoLiveStore = Boolean(ingestBackgroundThreadEvent(eventScope, event, params, {
      nativeError,
      selectedId,
      allowSelected: true,
      ...(typeof foregroundUnread === "boolean" ? { unread: foregroundUnread } : {})
    }));
  }
  if (typeof targetThreadId === "string" && targetThreadId) {
    dispatchBusEvent(targetThreadId, {
      kind: "event",
      event,
      params,
      nativeError,
      mainHandler: () => {
        if (event.method === "remote/sidebarChanged" && relatedSessionView?.kind === "side"
            && typeof params.title === "string" && params.title !== thread?.title) {
          scheduleReload();
        }
        if (targetThreadId !== selectedId) return;
        const version = setMessageVersion(messageVersion + 1);
        if (event.method === "thread/goal/updated" || event.method === "thread/goal/cleared") {
          setNotifiedGoal(event.method === "thread/goal/updated" ? params.goal : null);
          setGoalVersion(goalVersion + 1);
          if (thread) thread.goal = notifiedGoal;
          rememberThreadDisplay({ id: selectedId, goal: notifiedGoal });
          renderGoalStatus();
        }
        if (event.method === "thread/tokenUsage/updated") {
          setNotifiedTokenUsage(params.tokenUsage); setTokenUsageVersion(tokenUsageVersion + 1);
          if (thread) thread.tokenUsage = params.tokenUsage;
          const display = currentThreadDisplay();
          rememberThreadDisplay({ ...display, id: selectedId, tokenUsage: params.tokenUsage },
            { persist: !!thread || !!display?.model });
          // 先独立刷新上下文圆环与已展开弹层，避免后续整块 updateComposer 异常或重构波及实时显示。
          if (typeof updateContextUsage === "function") updateContextUsage();
          updateComposer();
        }
        if (event.method === "thread/status/changed") {
          setNotifiedStatus(params.status); setStatusVersion(statusVersion + 1);
          const status = params.status?.status || params.status;
          const statusType = typeof status === "string" ? status : status?.type;
          const becomingIdle = ["idle", "completed", "failed", "interrupted"].includes(statusType);
          if (Object.hasOwn(params, "passiveActiveTurnId")) {
            const passiveTurnId = typeof params.passiveActiveTurnId === "string" && params.passiveActiveTurnId
              ? params.passiveActiveTurnId : null;
            const passiveStartedAtMs = Number.isFinite(params.passiveStartedAtMs) ? params.passiveStartedAtMs : null;
            if (typeof setNotifiedPassiveState === "function") setNotifiedPassiveState(passiveTurnId, passiveStartedAtMs);
            if (thread) {
              thread.passiveActiveTurnId = passiveTurnId;
              thread.passiveStartedAtMs = passiveStartedAtMs;
              if (passiveTurnId) {
                // 进入被动唤醒后原末轮会继续追加内容或积压队列，立即撤下旧编辑入口，待收尾重读后由权威快照重新判定。
                thread.messageEditReady = false;
                thread.editableMessage = null;
                if (typeof syncEditableMessageMetadata === "function") syncEditableMessageMetadata();
              }
            }
            if (passiveTurnId && typeof setPendingPassiveReadThreadId === "function") {
              setPendingPassiveReadThreadId(null);
            }
            if (passiveTurnId && ((typeof historyInitialized === "boolean" && !historyInitialized)
                || !turns.has(passiveTurnId))) {
              // 冷切会话在途期间进入被动唤醒时，末轮尚未载入 `turns` 会导致首段 `item/updated` 被 `skipUnloadedTurn` 丢弃；
              // 立即调度一次补拉，确保新思考/工具卡片与流光不会在旧快照上长时间缺失。
              scheduleReload();
            }
          } else if (becomingIdle) {
            if (typeof setNotifiedPassiveState === "function") setNotifiedPassiveState(null, null);
            if (thread) {
              thread.passiveActiveTurnId = null;
              thread.passiveStartedAtMs = null;
            }
          }
          if (thread) thread.status = notifiedStatus;
          if (thread && ["active", "inProgress", "running", "idle", "completed", "failed", "interrupted", "waiting", "pending"].includes(statusType)) {
            // 原生状态事件比详情快照新；去掉旧 attentionState，让共用判断结合当前请求、结果及未读重新投影。
            const { attentionState, ...priority } = thread.priority || {};
            thread.priority = { ...priority, active: ["active", "inProgress", "running"].includes(statusType) };
          }
          if (thread && typeof renderOutcomeMarker === "function") renderOutcomeMarker(thread);
          updateComposer(); scheduleMessages();
          if (!["active", "inProgress", "running", "pending"].includes(statusType)) {
            scheduleReload();
            if (params.passiveSettled === true && becomingIdle) {
              // 若 passiveSettled 恰好在冷切（thread 尚为 null 或 !historyInitialized）/历史失败/校验期间到达，
              // markVisibleThreadRead 会早退；改用模块级 pendingPassiveReadThreadId 挂起，待详情/历史落位后补交已读。
              if (!thread || (typeof historyInitialized === "boolean" && !historyInitialized)
                  || (typeof historyError === "string" && !!historyError)
                  || (typeof transcriptChecking === "boolean" && transcriptChecking)) {
                if (typeof setPendingPassiveReadThreadId === "function") setPendingPassiveReadThreadId(selectedId);
                if (thread) thread._passiveReadPending = true;
              }
              void markVisibleThreadRead().catch(error => notice(error.message, true));
            }
          }
        }
        const turnId = params.turnId || params.turn?.id;
        // 统一分页窗口准入不变量：
        // 1. 若 turnId 已在权威全量轮次顺序（turnIds）中但尚未翻页加载，任何实时事件均不得将其尾插建壳；
        // 2. 纯修补类更新事件（item/updated、turn/plan/updated、turn/diff/updated）仅原位更新已加载轮次，不得凭空创建空壳轮次。
        const skipUnloadedTurn = !!turnId && !turns.has(turnId) && (
          (typeof isKnownUnloadedHistoryTurn === "function" && isKnownUnloadedHistoryTurn(turnId))
          || (!matchedEditItem && ["item/updated", "turn/plan/updated", "turn/diff/updated"].includes(event.method))
        );
        if (skipUnloadedTurn && typeof historyInitialized === "boolean" && !historyInitialized
            && !(typeof historyAutoFailed === "boolean" && historyAutoFailed)) {
          // 冷切会话首次历史页尚在途中时，已进入活跃/被动活跃态会话的实时更新会被跳过；
          // 触发一次补拉，防止初始快照返回旧内容后丢失在途新增的思考/工具卡片（已触发自动失败熔断时尊重手动重试按钮，避免 450ms 循环闪烁）。
          scheduleReload();
        }
        if (turnId && !skipUnloadedTurn) {
          if (transcriptEventTypes.has(params.item?.type))
            mergeTranscriptEvents([{ turnId, item: params.item }]);
          mergeTranscriptEvents((params.turn?.items || []).filter(item => transcriptEventTypes.has(item?.type))
            .map(item => ({ turnId, item })));
          let turn = turns.get(turnId);
          if (!turn) { turn = { id: turnId, status: "inProgress", items: [] }; turns.set(turnId, turn); }
          if (["turn/started", "turn/completed"].includes(event.method)) {
            if (typeof clearThreadInlineError === "function") clearThreadInlineError(selectedId);
            const timing = Object.fromEntries(["startedAt", "completedAt", "durationMs", "turnStartedAtMs", "turnCompletedAtMs"]
              .filter(field => Number.isFinite(turn[field])).map(field => [field, turn[field]]));
            const preservedTerminalError = event.method === "turn/completed" && turn.error && !params.turn?.error
              ? turn.error : null;
            const items = new Map((turn.items || []).map(item => [item.id, item]));
            for (const item of params.turn?.items || []) {
              const skipRemoteCompleted = item?.type === "collabAgentToolCall" && item.source === "antigravity" && !completedItem(item);
              const incoming = event.method === "turn/completed" && !skipRemoteCompleted
                ? { ...item, remoteItemCompleted: true } : item;
              items.set(item.id, mergeItemProjection(items.get(item.id), incoming,
                event.method === "turn/completed" ? { fromTurnCompleted: true } : null));
              itemVersions.set(`${turnId}:${item.id}`, version); partialItems.delete(`${turnId}:${item.id}`);
            }
            Object.assign(turn, params.turn, { items: [...items.values()] });
            if (preservedTerminalError) {
              turn.error = preservedTerminalError;
              turn.status = "failed";
            }
            if (event.method === "turn/completed") {
              // 轮次结束合并后，剔除已被同轮原生 ask_question（同题干序列）覆盖的临时 agy-question-reply-* 兜底项。
              const nativeTitleKeys = new Set(
                turn.items
                  .filter(entry => entry?.type === "dynamicToolCall" && entry?.source === "antigravity" && entry?.tool === "ask_question"
                    && Array.isArray(entry.questionAnswers) && typeof entry.id === "string" && !entry.id.startsWith("agy-question-reply-"))
                  .map(entry => JSON.stringify(entry.questionAnswers.map(a => String(a?.question || "").trim()).filter(Boolean)))
                  .filter(key => key !== "[]")
              );
              if (nativeTitleKeys.size) {
                turn.items = turn.items.filter(entry => {
                  if (typeof entry?.id !== "string" || !entry.id.startsWith("agy-question-reply-") || !Array.isArray(entry.questionAnswers))
                    return true;
                  const key = JSON.stringify(entry.questionAnswers.map(a => String(a?.question || "").trim()).filter(Boolean));
                  return !nativeTitleKeys.has(key);
                });
              }
            }
            reconcileConfirmedInputOrder(turn, params.turn?.items);
            for (const [field, value] of Object.entries(timing)) if (!Number.isFinite(turn[field])) turn[field] = value;
            if (Number.isFinite(params.startedAtMs)) turn.turnStartedAtMs = params.startedAtMs;
            if (Number.isFinite(params.completedAtMs)) turn.turnCompletedAtMs = params.completedAtMs;
            turn.status = event.method === "turn/started" ? "inProgress"
              : (turn.error ? "failed" : params.turn?.status || "completed");
            turnVersions.set(turnId, version);
            setNotifiedStatus({ type: event.method === "turn/started" ? "active" : "idle" }); setStatusVersion(statusVersion + 1);
            if (typeof setNotifiedPassiveState === "function") setNotifiedPassiveState(null, null);
            if (thread) {
              thread.status = notifiedStatus;
              thread.passiveActiveTurnId = null;
              thread.passiveStartedAtMs = null;
            }
            updateComposer();
            if (event.method === "turn/completed") {
              if (["failed", "interrupted", "cancelled", "canceled"].includes(turn.status)) {
                if (typeof flushMainStreamPacer === "function") flushMainStreamPacer();
                else if (typeof flushStreamPacer === "function") flushStreamPacer();
              }
              scheduleReload();
              void markVisibleThreadRead().catch(error => notice(error.message, true));
            }
          }
          if (params.item) {
            let index = turn.items.findIndex(item => item.id === params.item.id);
            if (index < 0 && params.item.type === "userMessage" && typeof params.item.clientId === "string")
              index = turn.items.findIndex(item => item.remotePendingInput && item.clientId === params.item.clientId);
            const previous = index >= 0 ? turn.items[index] : null;
            if (event.method !== "item/started" || !completedItem(previous)) {
              const skipRemoteCompleted = params.item?.type === "collabAgentToolCall"
                && params.item.source === "antigravity" && !completedItem(params.item);
              let item = { ...mergeItemProjection(previous, params.item), ...(!params.item.status
                ? event.method === "item/completed" ? { status: "completed" } : event.method === "item/started" ? { status: "inProgress" } : {} : {}),
                ...(event.method === "item/completed" && !skipRemoteCompleted ? { remoteItemCompleted: true } : {}) };
              if (Number.isFinite(params.startedAtMs)) item.startedAtMs = params.startedAtMs;
              if (Number.isFinite(params.completedAtMs)) item.completedAtMs = params.completedAtMs;
              if (event.method === "item/completed" && completedItem(previous)
                  && Number.isFinite(previous.completedAtMs) && Number.isFinite(item.completedAtMs)
                  && previous.completedAtMs > item.completedAtMs)
                item = mergeItemProjection(item, previous);
              // Antigravity 问答实时双向精准去重：仅按完整规范化题干序列匹配（绝不按题数盲删），
              // 支持正序原位替换（保持时间线位置不跳动）、乱序完成与反序竞态（先原生后兜底时忽略多余兜底项）。
              const isAgyAskWithAnswers = item.type === "dynamicToolCall" && item.source === "antigravity"
                && item.tool === "ask_question" && Array.isArray(item.questionAnswers) && typeof item.id === "string";
              const agyQuestionKey = entry => JSON.stringify(
                (Array.isArray(entry?.questionAnswers) ? entry.questionAnswers : [])
                  .map(answer => String(answer?.question || "").trim())
                  .filter(Boolean)
              );
              let skipInsertFallback = false;
              if (isAgyAskWithAnswers && item.id.startsWith("agy-question-reply-")) {
                const key = agyQuestionKey(item);
                if (key !== "[]" && turn.items.some(candidate =>
                  candidate !== item && candidate?.type === "dynamicToolCall" && candidate?.source === "antigravity"
                  && candidate?.tool === "ask_question" && typeof candidate.id === "string"
                  && !candidate.id.startsWith("agy-question-reply-") && agyQuestionKey(candidate) === key
                )) {
                  skipInsertFallback = true;
                }
              }
              if (!skipInsertFallback) {
                let replacedFallbackInPlace = false;
                if (isAgyAskWithAnswers && !item.id.startsWith("agy-question-reply-")) {
                  const key = agyQuestionKey(item);
                  if (key !== "[]") {
                    for (let i = turn.items.length - 1; i >= 0; i--) {
                      const candidate = turn.items[i];
                      if (candidate === item) continue;
                      if (typeof candidate?.id === "string" && candidate.id.startsWith("agy-question-reply-")
                          && agyQuestionKey(candidate) === key) {
                        if (index < 0) {
                          turn.items[i] = item;
                          replacedFallbackInPlace = true;
                        } else {
                          turn.items.splice(i, 1);
                          if (i < index) index--;
                        }
                        break;
                      }
                    }
                  }
                }
                if (!replacedFallbackInPlace) {
                  if (index < 0) turn.items.push(item); else turn.items[index] = item;
                }
              }
              // 兼容升级前已经按文案生成的旧重连条目，收到新状态时合并回同一轮次。
              if (item.type === "error" && typeof item.id === "string" && item.id.startsWith("native-retry-"))
                turn.items = normalizeDisplayedTurnItems(turn.items);
              itemVersions.set(`${turnId}:${item.id}`, version); partialItems.delete(`${turnId}:${item.id}`);
            }
          }
          if (event.method === "turn/plan/updated" && Array.isArray(params.plan)) {
            const stale = params.remotePlanEpoch && params.remotePlanEpoch === turn.remotePlanEpoch
              && Number.isSafeInteger(params.remotePlanRevision) && Number.isSafeInteger(turn.remotePlanRevision)
              && params.remotePlanRevision < turn.remotePlanRevision;
            if (!stale) {
              turn.plan = params.plan;
              if (params.remotePlanEpoch) {
                turn.remotePlanEpoch = params.remotePlanEpoch;
                turn.remotePlanRevision = params.remotePlanRevision;
              }
              turnFieldVersions.set(`${turnId}:plan`, version);
              // 用户要求 Antigravity 遵循 agy 原生单轮 update_steps 语义，按轮次展示 turn.plan；仅 Claude 维护会话级 sessionPlan。
              if (claudeThreadId(selectedId)) {
                setSessionPlan(params.plan); turnFieldVersions.set("$session:plan", version);
              }
            }
          }
          if (event.method === "turn/diff/updated") {
            turn.diff = params.diff; turnFieldVersions.set(`${turnId}:diff`, version);
          }
          let pureStreamDelta = null;
          if (params.itemId && (params.delta != null || event.method === "item/reasoning/summaryPartAdded" || event.method === "item/fileChange/patchUpdated")) {
            let index = turn.items.findIndex(item => item.id === params.itemId);
            let item = index < 0 ? null : turn.items[index];
            const createdNewItem = !item;
            if (!item) {
              const type = event.method.includes("commandExecution") ? "commandExecution" : event.method.includes("reasoning") ? "reasoning"
                : event.method.includes("fileChange") ? "fileChange" : event.method.includes("/plan/") ? "plan" : "agentMessage";
              item = { id: params.itemId, type, status: "inProgress" };
              index = turn.items.length; turn.items.push(item);
              partialItems.add(`${turnId}:${item.id}`); scheduleReload();
            } else if (completedItem(item)) {
              return;
            }
            item = { ...item };
            if (event.method.includes("commandExecution")) item.aggregatedOutput = (item.aggregatedOutput || "") + params.delta;
            else if (event.method.includes("reasoning")) {
              const field = event.method === "item/reasoning/textDelta" ? "content" : "summary";
              const partIndex = params[field === "content" ? "contentIndex" : "summaryIndex"] || 0;
              const parts = Array.isArray(item[field]) ? [...item[field]] : item[field] ? [item[field]] : [];
              while (parts.length <= partIndex) parts.push("");
              const part = parts[partIndex], text = (typeof part === "string" ? part : part?.text || "") + (params.delta || "");
              parts[partIndex] = typeof part === "object" && part ? { ...part, text } : text;
              item[field] = parts;
            } else if (event.method === "item/fileChange/patchUpdated") item.changes = params.changes;
            else item.text = (item.text || "") + params.delta;
            turn.items[index] = item; itemVersions.set(`${turnId}:${item.id}`, version);
            if (!createdNewItem && !params.turn && !params.item && event.method !== "item/fileChange/patchUpdated"
                && event.method !== "turn/plan/updated" && event.method !== "turn/diff/updated"
                && event.method !== "turn/started" && event.method !== "turn/completed") {
              pureStreamDelta = item;
            }
          }
          if (nativeError?.terminal && nativeError.turnId === turnId) {
            if (typeof clearThreadInlineError === "function") clearThreadInlineError(selectedId);
            if (typeof flushMainStreamPacer === "function") flushMainStreamPacer();
            else if (typeof flushStreamPacer === "function") flushStreamPacer();
            turn.status = "failed";
            turn.error = nativeError.turnError;
            turn.turnCompletedAtMs = Date.now();
            turnVersions.set(turnId, version);
            setNotifiedStatus({ type: "idle" }); setStatusVersion(statusVersion + 1);
            if (typeof setNotifiedPassiveState === "function") setNotifiedPassiveState(null, null);
            if (thread) {
              thread.status = notifiedStatus;
              thread.passiveActiveTurnId = null;
              thread.passiveStartedAtMs = null;
            }
            updateComposer();
            pureStreamDelta = null;
          }
          turns.set(turnId, enrichTurnTranscriptEvents(turn));
          let editRenderedSync = false;
          if (matchedEditItem && typeof applyAcceptedMessageEdit === "function") {
            const handoff = applyAcceptedMessageEdit({
              threadId: selectedId,
              turnId: matchedEditPayload?.turnId || editingMessage?.turnId || null,
              messageId: matchedEditPayload?.messageId || editingMessage?.messageId || null,
              prompt: matchedEditPayload?.prompt || editingMessage?.text || "",
              clientUserMessageId: activeEditClientId,
              originalAttachments: editingMessage?.threadId === selectedId ? editingMessage.preservedAttachments : null,
              result: {
                ok: true,
                confirmed: true,
                deliveryState: "accepted",
                threadId: selectedId,
                turnId,
                clientUserMessageId: activeEditClientId,
                item: matchedEditItem,
              },
            });
            if (handoff?.needsFullSelect) {
              // 原编辑轮次已滑出当前视图窗口或历史尚未初始化：由 selectThread(force: true) 一次性加载权威历史，
              // 阻止本帧 scheduleMessages() 将乱序中间轮次渲染上屏。
              editRenderedSync = true;
              void selectThread(selectedId, { closeSidebar: false, force: true })
                .catch(error => notice(error.message, true));
            } else {
              editRenderedSync = Boolean(handoff?.rendered);
            }
          }
          if (!editRenderedSync) {
            if (pureStreamDelta && typeof scheduleStreamItemUpdate === "function") scheduleStreamItemUpdate(turnId, pureStreamDelta);
            else scheduleMessages();
          }
          // 同步阶段一旦收到本轮思考/回复/工具等实时条目，立即刷新按钮以退出“同步中…”并恢复停止入口。
          if (sending?.phase === "syncing") updateComposer();
          if (event.method === "turn/completed") rememberTranscript();
        }
        // AGY 的手动压缩 turn/started 只含真实压缩项；开始所需正文已齐，不为该轮再触发整页下载。
        if (event.method === "thread/settings/updated") scheduleReload();
        if (event.method === "turn/started" && !(params.turn?.items?.length === 1
            && params.turn.items[0]?.type === "contextCompaction")) {
          scheduleReload(params.turn?.id && !params.turn.items?.length
            ? { threadId: selectedId, turnId: params.turn.id } : null);
        }
        // 若事件到达前主会话尚未建立 liveStore（例如冷启动首帧），在主处理完成后补写一份克隆快照。
        if (!ingestedIntoLiveStore && eventScope && typeof selectedId === "string" && selectedId
            && typeof getMainConversationPane === "function") {
          getMainConversationPane()?.syncLiveStore?.();
        }
      }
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
  if (!relevant || relatedSessionView || !selectedId || !connected || relatedMenuTimer) return;
  const scope = privateInputScope(session), parent = selectedId;
  setRelatedMenuTimer(setTimeout(() => {
    setRelatedMenuTimer(null);
    if (scope === privateInputScope(session) && selectedId === parent && !relatedSessionView)
      void Promise.resolve(sessionMenu.refresh({ background: true })).catch(() => {});
  }, 450));
}
