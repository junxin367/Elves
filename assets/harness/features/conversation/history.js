// 历史读取：分页读取、Claude 历史排序、增量合并、重新读取会话，以及历史加载占位与调度；读取进度与正文视图状态在 history-state.js。

import { recordDiagnostic } from "../../diagnostics.js";
import { preserveBackgroundTaskSnapshot } from "../../background-tasks.js";
import { createButton } from "../../ui/button.js";
import { $, element } from "../../ui/dom.js";
import { notice } from "../../ui/notice.js";
import {
  renderApprovals, renderMessages, resolvePending, scheduleMessages, updateComposer
} from "../../core/actions.js";
import {
  bumpMainSessionBinding, replaceMainSessionTurns, updateMainSessionThread
} from "../../core/main-session-bridge.js";
import { getMainConversationPane } from "../../core/pane-registry.js";
import {
  pageLeaving, selectedId, selectionVersion, session, sidebar, thread, turns
} from "../../core/state.js";
import { transcriptCache } from "../../core/stores.js";
import { api } from "../api.js";
import { mergeBlockingRequestsRead } from "../approval-requests.js";
import { blockingRequestState, notifiedQuestions, questionVersion, replaceAsyncQuestions } from "../approval-state.js";
import { renderModelMenu } from "../composer/composer-menus.js";
import { reconcileRemoteFastPreference } from "../composer/model-catalog.js";
import { fastModeVersion } from "../composer/options-state.js";
import { compactionVersion, currentCompaction, normalizeCompaction, reconcileCompaction } from "./compaction.js";
import {
  notifiedPassiveStartedAtMs, notifiedPassiveTurnId, notifiedStatus, notifiedTokenUsage,
  pendingOpenReadVersion, pendingPassiveReadThreadId, setPendingOpenReadVersion, setPendingPassiveReadThreadId,
  statusVersion, tokenUsageVersion
} from "./event-sync.js";
import {
  claudeHistoryCursor, completedItem, historyAutoFailed, historyController, historyCursor,
  historyError, historyInitialized, historyLoadFrame, historyLoadVisibleItems, historyLoading,
  historyRequest, itemVersions, latestHistoryReadFailed, mergeLiveText, messageVersion, normalizeDisplayedTurnItems,
  orderClaudeHistoryTurns, partialItems, setHistoryAutoFailed, setHistoryController,
  setHistoryCursor, setHistoryError, setHistoryInitialized, setHistoryLoadFrame,
  setHistoryLoadVisibleItems, setHistoryLoading, setHistoryLoadingOlder, setHistoryLoadingTurnId,
  setHistoryLoadingVersion, setHistoryRequest, setLatestHistoryReadFailed, setMessageVersion,
  sessionPlan, setRecentHistoryPage, setSessionPlan, setThreadRequest, setTranscriptChecking, syncHistoryButtons, threadRequest,
  transcriptChecking, turnFieldVersions, turnVersions
} from "./history-state.js";
import { setThreadReadFailed, setThreadReadVersion, syncThreadHash, threadReadVersion } from "./selection-state.js";
import { preserveUnchangedHistoryItems, removeLiveThreadStore } from "./live-store.js";
import { publishSessionStoreUpdate } from "./session-model.js";
import { seedStreamPacerFromTurns } from "./stream-pacer.js";
import {
  enrichTurnTranscriptEvents, mergeItemProjection, mergeRemoteImageProjection,
  mergeTranscriptEvents, refreshTranscriptEvents, replaceTranscriptEvents, transcriptEvents
} from "./transcript-events.js";
import { cancelPendingTranscriptPersist, rememberTranscript, resetMessages } from "./transcript.js";
import { acceptedSendItem } from "./pending-state.js";
import { receiptForPayload } from "./receipt-registry.js";
import { goalVersion, notifiedGoal } from "../goal/state.js";
import { messageImageReadSequence, setMessageImageReadSequence } from "../messages/media-state.js";
import {
  editingMessage, isLocalMessageEditInFlight, noteLocalEditReverted, prepareHistoryPageEditHandoff
} from "../messages/message-edit.js";
import { markVisibleThreadRead } from "../messages/user-content.js";
import { applyQueueRead } from "../queue/queue.js";
import { reconcileConfirmedInputOrder } from "../queue/sent-display.js";
import { notifiedQueue, notifiedQueueEdits, queueVersion, syncEditableMessageMetadata } from "../queue/state.js";
import { antigravityThreadId, claudeThreadId, isActiveThread, normalizeRelatedView, privateInputScope } from "../session/capabilities.js";
import {
  foregroundReadGeneration, recoveryErrorSilenceDepth, refreshTimer, setRefreshTimer
} from "../session/connection-state.js";
import { threadLocation } from "../session/instances.js";
import { relatedSessionView, relatedThreadViews, setRelatedSessionView } from "../session/related-state.js";
import {
  applyRelatedThreadMetadata, clearMissingThreadSelection, isMissingThreadError, sideThreadExpired
} from "../session/related.js";
import {
  currentThreadDisplay, discardPersistentThreadDisplay, threadDisplayKey, threadDisplays, threadEphemeralState
} from "../session/thread-cache.js";
import { rememberThreadDisplay, renderOutcomeMarker } from "../session/thread-display.js";
import { threadDeleted } from "../sidebar/deletion-state.js";
import { sessionTools } from "../shell-state.js";

export async function loadHistory(older = false, version = selectionVersion, itemsTurnId = null) {
  const mainPane = typeof getMainConversationPane === "function" ? getMainConversationPane() : null;
  if (mainPane) {
    if (version !== mainPane.bindingEpoch) return;
    return mainPane.loadHistory(older, itemsTurnId, { expectedEpoch: version });
  }
  if (pageLeaving || document.hidden || version !== selectionVersion || !selectedId || threadDeleted(selectedId)) return;
  const generation = foregroundReadGeneration;
  if ((older || itemsTurnId) && transcriptChecking) return;
  if (historyRequest?.version === version && historyRequest.generation === generation) {
    if (!older) historyRequest.latestPending = true;
    return historyRequest.promise;
  }
  const id = selectedId, request = { version, generation, latestPending: false, promise: null };
  request.promise = Promise.resolve().then(async () => {
    do {
      if (generation !== foregroundReadGeneration) return;
      request.latestPending = false;
      await readHistoryPage(older, version, itemsTurnId, generation);
      older = false; itemsTurnId = null;
    } while (request.latestPending && generation === foregroundReadGeneration && version === selectionVersion && selectedId === id);
  });
  setHistoryRequest(request);
  try { await request.promise; }
  finally { if (historyRequest === request) setHistoryRequest(null); }
}
async function readHistoryPage(older, version, itemsTurnId, generation = foregroundReadGeneration) {
  if (pageLeaving || document.hidden || generation !== foregroundReadGeneration
      || version !== selectionVersion || !selectedId || threadDeleted(selectedId)) return;
  // 执行过期不等于历史不可读取；仍从后台补齐最终回复和分页内容，不恢复发送能力。
  const itemTurn = itemsTurnId ? turns.get(itemsTurnId) : null;
  if ((itemsTurnId && !itemTurn?.itemsNextCursor) || (older && !itemsTurnId && !historyCursor)) return;
  setHistoryLoading(true); setHistoryLoadingVersion(version);
  const latestPage = !older && !itemsTurnId;
  setHistoryLoadingTurnId(itemsTurnId); setHistoryLoadingOlder(older); setHistoryAutoFailed(false);
  if (latestPage) setHistoryError("");
  syncHistoryButtons();
  if (!historyInitialized) renderMessages();
  const id = selectedId, readVersion = messageVersion, checkingCached = transcriptChecking && latestPage,
    mediaReadVersion = setMessageImageReadSequence(messageImageReadSequence + 1);
  const initialIds = new Set(turns.keys());
  const controller = new AbortController();
  const historyStartedAt = performance.now();
  recordDiagnostic("remote.history", { phase: "request" });
  setHistoryController(controller);
  const cursorAnchor = itemTurn?.itemsCursorAnchor || itemTurn?.items?.[0]?.id;
  try {
    const lightInitialPage = latestPage && (
      (typeof antigravityThreadId === "function" && antigravityThreadId(id))
      || (typeof claudeThreadId === "function" && claudeThreadId(id))
    );
    const payload = itemsTurnId ? {
      threadId: id, turnId: itemsTurnId, itemCursor: itemTurn.itemsNextCursor,
      turnStatus: itemTurn.status, turnStartedAt: itemTurn.startedAt, turnCompletedAt: itemTurn.completedAt
    } : {
      threadId: id,
      cursor: older ? historyCursor : null,
      // AGY 与 Claude 首次加载仅拉取最近 4 轮以大幅缩短首屏延迟，上翻更早消息时继续按默认分页无缝补齐。
      ...(lightInitialPage ? { limit: 4 } : {})
    };
    let result;
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        result = await api("/api/read/history", payload, undefined, controller.signal);
        break;
      } catch (error) {
        // 只重读未能取得完整正文的历史请求；业务错误和完整 JSON 的协议错误交给原有失败入口。
        if (attempt || !error.responseReadFailed || controller.signal.aborted || pageLeaving
            || version !== selectionVersion || selectedId !== id || threadDeleted(id)) throw error;
      }
    }
    if (controller.signal.aborted || generation !== foregroundReadGeneration
        || pageLeaving || version !== selectionVersion || selectedId !== id || threadDeleted(id)) return;
    if (!Array.isArray(result?.data)) throw new Error("会话历史返回格式无效");
    if (itemsTurnId && (result.scope !== "items" || result.turnId !== itemsTurnId)) throw new Error("会话消息分页归属无效");
    // 用户要求新开 Claude 页面显示完整会话的最新任务，翻旧页也不能回到旧清单；
    // 读取开始后收到的正式更新优先，缺字段不清空，明确 [] 才清空。
    // Codex 与 Antigravity 按轮次展示各轮自己的 turn.plan，不维护会话级 sessionPlan。
    if (claudeThreadId(id)) {
      if (Array.isArray(result.sessionPlan) && (turnFieldVersions.get("$session:plan") || 0) <= readVersion) {
        setSessionPlan(result.sessionPlan);
        turnFieldVersions.set("$session:plan", readVersion);
      }
    } else if (sessionPlan !== null) {
      setSessionPlan(null);
    }
    const editCheck = prepareMainHistoryEditHandoff({
      result,
      threadId: id,
      latestPage,
      initialized: historyInitialized
    });
    if (editCheck.skip) return;
    const wakeEditReceipt = editCheck.wakeEditReceipt;
    applyHistoryPageToState(result, {
      threadId: id,
      older,
      itemsTurnId,
      latestPage,
      checkingCached,
      readVersion,
      mediaReadVersion,
      initialIds,
      cursorAnchor,
      onEphemeral: () => {
        if (thread?.id === id) thread.ephemeral = true;
        if (relatedSessionView?.threadId === id) setRelatedSessionView({ ...relatedSessionView, ephemeral: true });
        const view = normalizeRelatedView(relatedThreadViews.get(id), id);
        if (view) relatedThreadViews.set(id, { ...view, ephemeral: true });
        discardPersistentThreadDisplay(id);
      },
      onLatestPageSnapshot: pageData => setRecentHistoryPage({
        turns: [...pageData].reverse(), transcriptEvents: result.transcriptEvents || [],
        historyCursor: result.nextCursor, followMessages: true, scrollTop: 0,
        ...(Array.isArray(result.turnIds) ? { knownTurnCount: result.turnIds.length }
          : result.nextCursor == null ? { knownTurnCount: pageData.length } : {}),
        ...(Array.isArray(sessionPlan) ? { sessionPlan } : {}),
        ...(typeof result.ephemeral === "boolean" ? { ephemeral: result.ephemeral }
          : typeof threadEphemeralState(id) === "boolean" ? { ephemeral: threadEphemeralState(id) } : {}),
        ...(result.sideHistoryVersion === 1 ? { sideHistoryVersion: 1 } : {})
      })
    });
    const wasInitialized = historyInitialized;
    setHistoryInitialized(true);
    if (latestPage) { setTranscriptChecking(false); setLatestHistoryReadFailed(false); }
    syncEditableMessageMetadata();
    // 首次加载、stale 缓存恢复、重连拉取或翻页时以已达全文打底（seed 具幂等保护，不打扰已在平稳推进中的活跃条目）。
    if ((!wasInitialized || older || checkingCached || !itemsTurnId)
        && typeof seedStreamPacerFromTurns === "function") {
      seedStreamPacerFromTurns(turns);
    }
    renderMessages(!older);
    recordDiagnostic("remote.history", {
      phase: "complete", durationMs: performance.now() - historyStartedAt
    });
    rememberTranscript({ markFresh: latestPage, finishingHistoryRead: true });
    if (wakeEditReceipt) void resolvePending(wakeEditReceipt, true);
    const passiveReadPending = latestPage && thread?.id === id
      && (thread._passiveReadPending === true
        || (typeof pendingPassiveReadThreadId === "string" && pendingPassiveReadThreadId === id))
      && (typeof isActiveThread !== "function" || !isActiveThread());
    if (passiveReadPending) {
      delete thread._passiveReadPending;
      if (typeof setPendingPassiveReadThreadId === "function") setPendingPassiveReadThreadId(null);
      void markVisibleThreadRead(id).catch(error => notice(error.message, true));
    } else if (latestPage && sideThreadExpired(id) && (thread?.hasUnreadTurn === true
        || sidebar?.unreadSideThreads?.some(item => item.id === id)))
      void markVisibleThreadRead(id).catch(error => notice(error.message, true));
  } catch (error) {
    if (controller.signal.aborted || generation !== foregroundReadGeneration) return;
    recordDiagnostic("remote.history", {
      phase: "failure", durationMs: performance.now() - historyStartedAt,
      errorType: error?.name || "Error",
      reason: Number.isFinite(error?.code) ? "http-error" : "network-error"
    });
    if (controller.signal.aborted || pageLeaving || version !== selectionVersion || selectedId !== id || threadDeleted(id)) return;
    if (isMissingThreadError(error, id) && selectedId === id) {
      await clearMissingThreadSelection(id).catch(expiredError => notice(expiredError.message, true));
      return;
    }
    if (!itemsTurnId && error.code === 404) retireMissingEphemeralTranscript(id, error);
    if (latestPage) setLatestHistoryReadFailed(true);
    if (recoveryErrorSilenceDepth) {
      setHistoryAutoFailed(false);
      return;
    }
    setHistoryAutoFailed(true);
    if (!historyInitialized) {
      setHistoryError(`最新消息加载失败：${error.message}`);
      renderMessages();
    } else {
      if (latestPage) {
        setHistoryError(`最新消息加载失败：${error.message}`);
        renderMessages();
      }
      notice(error.message, true);
    }
  }
  finally {
    if (historyController === controller) {
      setHistoryController(null); setHistoryLoading(false); setHistoryLoadingTurnId(null); setHistoryLoadingOlder(false);
      syncHistoryButtons();
    }
  }
}
// 共享的历史编辑交接守卫（供主面板 session-reader 钩子与存量回退共用，不复制）：
// 用户要求（2026-12-03）：历史消息编辑进行中发生最新页读取时，按两种状态分流：
// 1) 若本页已带回匹配 clientUserMessageId 的新消息：先轻量退出编辑态并裁掉旧分支（不推高新轮版本号，避免当轮 mergeHistoryTurn/orderClaudeHistoryTurns 丢弃权威数据），随后由本页正常落位并唤醒回执；
// 2) 若尚未包含新消息：早退保持编辑前历史与行内编辑框原位不动，防止 retireNativeHistoryTurns / pruneCachedHistory 提前把编辑框蒸发出空白，也避免 Codex 分页把更早历史倒插到编辑框下方。
function prepareMainHistoryEditHandoff({ result, threadId, latestPage, initialized }) {
  const activeEditReceipt = latestPage && typeof receiptForPayload === "function"
    ? receiptForPayload({ threadId }) : null;
  const hasEditReceipt = activeEditReceipt?.action === "editMessage" && activeEditReceipt.payload?.threadId === threadId;
  const localEditInFlight = latestPage && (
    typeof isLocalMessageEditInFlight === "function"
      ? isLocalMessageEditInFlight(threadId, activeEditReceipt)
      : Boolean(typeof editingMessage !== "undefined" && editingMessage?.threadId === threadId && editingMessage.submitting)
  );
  const activeEditClientId = localEditInFlight
    ? ((typeof editingMessage !== "undefined" && editingMessage?.threadId === threadId ? editingMessage.clientUserMessageId : null)
      || (hasEditReceipt ? (activeEditReceipt.payload?.clientUserMessageId ?? activeEditReceipt.confirmationClientUserMessageId) : null))
    : null;
  const activeEditTurnId = localEditInFlight
    ? ((typeof editingMessage !== "undefined" && editingMessage?.threadId === threadId ? editingMessage.turnId : null)
      || (hasEditReceipt ? activeEditReceipt.payload?.turnId : null))
    : null;
  const confirmedEditTurn = localEditInFlight && typeof activeEditClientId === "string" && activeEditClientId
    && typeof acceptedSendItem === "function"
    ? result.data.find(turn => acceptedSendItem(turn?.items || [], activeEditClientId))
    : null;
  let wakeEditReceipt = null;
  if (localEditInFlight && confirmedEditTurn && typeof prepareHistoryPageEditHandoff === "function") {
    const handoff = prepareHistoryPageEditHandoff({
      threadId,
      turnId: activeEditTurnId,
      clientUserMessageId: activeEditClientId,
      authoritativeTurnIds: Array.isArray(result.turnIds) ? result.turnIds : null,
      pageTurnIds: result.data.map(turn => turn?.id).filter(Boolean),
      confirmedTurnId: confirmedEditTurn.id,
      confirmedTurnStatus: confirmedEditTurn.status || null,
    });
    if (handoff?.handedOff && hasEditReceipt && typeof resolvePending === "function") {
      wakeEditReceipt = activeEditReceipt;
    }
    return { skip: false, wakeEditReceipt };
  }
  if (localEditInFlight && !confirmedEditTurn && initialized) {
    if (activeEditTurnId) {
      const missingFromTurnIds = Array.isArray(result.turnIds) && !result.turnIds.includes(activeEditTurnId);
      const missingFromCompleteData = !Array.isArray(result.turnIds) && result.nextCursor == null
        && !result.data.some(turn => turn?.id === activeEditTurnId);
      if (missingFromTurnIds || missingFromCompleteData) {
        if (typeof editingMessage !== "undefined" && editingMessage?.threadId === threadId) editingMessage.reverted = true;
        if (typeof noteLocalEditReverted === "function") noteLocalEditReverted(threadId, activeEditClientId);
      }
    }
    return { skip: true, wakeEditReceipt: null };
  }
  return { skip: false, wakeEditReceipt: null };
}
// 主会话与多实例会话读取器共享的单页历史合并实现（按 state 参数化，state=null 时操作主会话全局）：
// 统一执行 Claude / AGY 原生轮次退役、已删轮版本过滤、继承轮清理、缓存裁剪、isLiveTailTurn 尾轮保护与权威 turnIds 排序/游标校准。
export function applyHistoryPageToState(result, {
  threadId,
  older = false,
  itemsTurnId = null,
  latestPage = false,
  checkingCached = false,
  readVersion = 0,
  mediaReadVersion = 0,
  initialIds = new Set(),
  cursorAnchor = null,
  protectedIds = null,
  state = null,
  onEphemeral = null,
  onLatestPageSnapshot = null
} = {}) {
  const getTurns = () => (state ? state.turns : turns);
  const writeTurns = next => {
    if (state) state.turns = next;
    else replaceMainSessionTurns(next);
  };
  const writeCursor = next => {
    if (state) state.historyCursor = next ?? null;
    else setHistoryCursor(next);
  };
  const stateTurnVersions = state ? state.turnVersions : (typeof turnVersions !== "undefined" ? turnVersions : null);
  const stateTranscriptEvents = state ? state.transcriptEvents : transcriptEvents;
  const stateInitialized = state ? state.historyInitialized : historyInitialized;
  const nextMessageVersion = (state ? (state.messageVersion || 0) : messageVersion) + 1;

  if (!itemsTurnId && claudeThreadId(threadId)) {
    if (state) retireNativeHistoryTurns(result.turnIds, readVersion, nextMessageVersion, undefined, { state });
    else retireNativeHistoryTurns(result.turnIds, readVersion, nextMessageVersion);
  } else if (!itemsTurnId && result.backend === "antigravity" && result.nativeCheckpointTimeline === true) {
    // 只有旧分段的消息均已随本页返回才退役；翻页前不能丢掉已展示的回复或工具，待发消息和托管轮不动。
    const restored = new Set(result.data.flatMap(turn => (turn.items || []).map(item => item.id)));
    const predicate = (key, turn) => /^agy-local-compact-turn-\d+$/.test(key)
      && (turn.items || []).every(item => restored.has(item.id));
    if (state) retireNativeHistoryTurns(result.turnIds, readVersion, nextMessageVersion, predicate, { state });
    else retireNativeHistoryTurns(result.turnIds, readVersion, nextMessageVersion, predicate);
  }
  // 用户要求旧摘要与编辑回退后的旧轮次被同步删除后不能被迟到读取复活；
  // 仅过滤本次读取开始后已明确删除且写入更高 turnVersions 的轮次，不影响正常翻页或新读取。
  if (!itemsTurnId && stateTurnVersions) {
    const currentTurns = getTurns();
    result.data = result.data.filter(turn => currentTurns.has(turn.id) || (stateTurnVersions.get(turn.id) || 0) <= readVersion);
  }
  if (result.ephemeral === true) onEphemeral?.();
  if (result.sideHistoryVersion === 1) {
    if (state) state.sideHistoryVersion = 1;
    const inherited = new Set(result.inheritedTurnIds || []);
    const currentTurns = getTurns();
    for (const turnId of inherited) currentTurns.delete(turnId);
    for (const [key, event] of stateTranscriptEvents) if (inherited.has(event.turnId)) stateTranscriptEvents.delete(key);
  }
  if (latestPage && typeof onLatestPageSnapshot === "function") onLatestPageSnapshot(result.data);
  if (checkingCached) {
    const keptEarlier = state
      ? pruneCachedHistory(result.data, readVersion, protectedIds, { state })
      : (protectedIds ? pruneCachedHistory(result.data, readVersion, protectedIds) : pruneCachedHistory(result.data, readVersion));
    if (!keptEarlier) writeCursor(result.nextCursor);
  }
  if (state) mergeTranscriptEvents(result.transcriptEvents, stateTranscriptEvents);
  else mergeTranscriptEvents(result.transcriptEvents);
  if (itemsTurnId) {
    const merged = mergeHistoryTurn({
      id: itemsTurnId, items: result.data, itemsPageComplete: result.itemsPageComplete,
      itemsComplete: result.itemsComplete, itemsNextCursor: result.itemsNextCursor,
      ...(Array.isArray(result.plan) ? { plan: result.plan } : {}),
      ...(result.remotePlanEpoch ? { remotePlanEpoch: result.remotePlanEpoch,
        remotePlanRevision: result.remotePlanRevision } : {}),
      itemsView: result.itemsComplete ? "full" : "summary"
    }, readVersion, { older: true, beforeId: cursorAnchor, mediaReadVersion, ...(state ? { state } : {}) });
    getTurns().set(itemsTurnId, merged);
  } else {
    const chronological = [...result.data].reverse().map(turn =>
      mergeHistoryTurn(turn, readVersion, { cached: checkingCached, mediaReadVersion, ...(state ? { state } : {}) }));
    let refreshedTopCursor = false;
    const currentTurns = getTurns();
    if (older) {
      const ids = new Set(chronological.map(turn => turn.id));
      writeTurns(new Map([...chronological.map(turn => [turn.id, turn]), ...[...currentTurns].filter(([key]) => !ids.has(key))]));
    } else {
      const pageIds = new Set(chronological.map(turn => turn.id)), known = [...currentTurns.values()];
      const firstShared = known.findIndex(turn => pageIds.has(turn.id));
      // 若最新页与本地已加载轮次无交集（firstShared < 0），本地新建/进行中轮次属于最新页之后的新尾部，
      // 不能误判为 earlier 倒排到更早历史之前。
      const isLiveTailTurn = turn => turn.status === "inProgress"
        || (stateTurnVersions != null && (stateTurnVersions.get(turn.id) || 0) > readVersion);
      const earlier = stateInitialized ? known.filter((turn, index) => !pageIds.has(turn.id)
        && (firstShared < 0 ? initialIds.has(turn.id) && !isLiveTailTurn(turn) : index < firstShared)) : [];
      const earlierIds = new Set(earlier.map(turn => turn.id));
      const later = known.filter(turn => !pageIds.has(turn.id) && !earlierIds.has(turn.id));
      writeTurns(new Map([...earlier, ...chronological, ...later].map(turn => [turn.id, turn])));
      // 编辑原位裁剪首轮后，静默 reloadThread 拉回的最新页会向前补回更早轮次；
      // 当视图为空、最新页与当前视图存在交集且无更早保留轮次、或仅余未落盘尾部新轮时同步更新 historyCursor。
      refreshedTopCursor = !earlier.length && (
        !known.length
        || firstShared >= 0
        || (chronological.length > 0 && later.every(isLiveTailTurn))
      );
    }
    if (older || !stateInitialized || (refreshedTopCursor && Object.hasOwn(result, "nextCursor"))) {
      writeCursor(result.nextCursor);
    }
  }
  // 统一对所有返回权威全量 turnIds 的后端（Claude 与 Antigravity）按权威顺序校准已加载轮次；
  // 拉取最新页（!older）时启用连续后缀裁剪，按结构不变量自动清理旧缓存或未加载空洞前的孤立轮次，并同步正确游标。
  let order = null;
  if (!itemsTurnId && Array.isArray(result.turnIds)) {
    const currentTurns = getTurns();
    const beforeIds = !older ? new Set(currentTurns.keys()) : null;
    order = state
      ? orderClaudeHistoryTurns(result.turnIds, readVersion, { pruneNonContiguous: !older, state })
      : orderClaudeHistoryTurns(result.turnIds, readVersion, { pruneNonContiguous: !older });
    if (beforeIds) {
      for (const prunedId of beforeIds) {
        if (currentTurns.has(prunedId)) continue;
        for (const [key, event] of stateTranscriptEvents) if (event.turnId === prunedId) stateTranscriptEvents.delete(key);
      }
    }
    const cursor = state ? claudeHistoryCursor(order, state) : claudeHistoryCursor(order);
    if (cursor !== undefined && (!older || (Array.isArray(order) && order.length > 0 && currentTurns.has(order.at(-1))))) {
      writeCursor(cursor);
    }
  }
  return { order };
}
export function retireNativeHistoryTurns(ids, readVersion, version, native = (_key, value) => !!value._nativeUserId, { state = null } = {}) {
  if (!Array.isArray(ids)) return false;
  const targetTurns = state ? state.turns : turns;
  const targetTurnVersions = state ? state.turnVersions : turnVersions;
  const targetItemVersions = state ? state.itemVersions : itemVersions;
  const targetPartialItems = state ? state.partialItems : partialItems;
  const targetTranscriptEvents = state ? state.transcriptEvents : transcriptEvents;
  const current = new Set(ids);
  let changed = false;
  for (const [key, value] of targetTurns) {
    // 用户要求旧中断气泡从缓存退役；只处理已确认原生轮次，不能清掉待发送预览或迟于 HTTP 读取的新流消息。
    if (!native(key, value) || current.has(key) || (targetTurnVersions.get(key) || 0) > readVersion) continue;
    targetTurns.delete(key); targetTurnVersions.set(key, version); changed = true;
    for (const item of value.items || []) {
      targetItemVersions.set(`${key}:${item.id}`, version); targetPartialItems.delete(`${key}:${item.id}`);
    }
    for (const [eventId, event] of targetTranscriptEvents) if (event.turnId === key) targetTranscriptEvents.delete(eventId);
  }
  if (changed) {
    if (state) state.messageVersion = Math.max(state.messageVersion || 0, version);
    else setMessageVersion(Math.max(messageVersion, version));
  }
  return changed;
}
export function pruneCachedHistory(snapshots, readVersion, protectedIds = null, { state = null } = {}) {
  const targetTurns = state ? state.turns : turns;
  const targetTurnVersions = state ? state.turnVersions : turnVersions;
  const targetTurnFieldVersions = state ? state.turnFieldVersions : turnFieldVersions;
  const targetItemVersions = state ? state.itemVersions : itemVersions;
  const targetTranscriptEvents = state ? state.transcriptEvents : transcriptEvents;
  const ids = new Set(snapshots.map(turn => turn.id)), known = [...targetTurns.values()];
  const firstShared = known.findIndex(turn => ids.has(turn.id));
  const earlier = firstShared < 0 ? [] : known.slice(0, firstShared);
  const earlierIds = new Set(earlier.map(turn => turn.id));
  // 用户要求（2026-12-03）：历史消息编辑提交进行中，即使触发了缓存校验重读（transcriptChecking），
  // 也不得提前删掉承载行内编辑框的轮次及其后续旧分支，避免在服务端确认前画面闪空或局部闪删。
  let protectedEditIds = protectedIds;
  if (!protectedEditIds && !state && typeof editingMessage !== "undefined" && editingMessage?.threadId === selectedId
      && (typeof isLocalMessageEditInFlight === "function"
        ? isLocalMessageEditInFlight(selectedId)
        : Boolean(editingMessage.submitting))) {
    const editIndex = known.findIndex(turn => turn.id === editingMessage.turnId);
    if (editIndex >= 0) protectedEditIds = new Set(known.slice(editIndex).map(turn => turn.id));
  }
  const live = turn => (targetTurnVersions.get(turn.id) || 0) > readVersion
    || ["plan", "diff"].some(field => (targetTurnFieldVersions.get(`${turn.id}:${field}`) || 0) > readVersion)
    || (turn.items || []).some(item => (targetItemVersions.get(`${turn.id}:${item.id}`) || 0) > readVersion);
  for (const turn of known) if (!ids.has(turn.id) && !earlierIds.has(turn.id) && !protectedEditIds?.has(turn.id) && !live(turn)) {
    targetTurns.delete(turn.id);
    for (const [key, event] of targetTranscriptEvents) if (event.turnId === turn.id) targetTranscriptEvents.delete(key);
  }
  for (const snapshot of snapshots) {
    const current = targetTurns.get(snapshot.id);
    if (!current || snapshot.itemsPageComplete !== true || snapshot.itemsComplete === true) continue;
    const itemIds = new Set((snapshot.items || []).map(item => item.id));
    const anchors = new Set((snapshot.items || []).filter(item =>
      !item.remoteHistoryContext && !item.remoteCompactionInput).map(item => item.id));
    const first = (current.items || []).findIndex(item => anchors.has(item.id));
    const items = (current.items || []).filter((item, index) => itemIds.has(item.id)
      || first >= 0 && index < first || (targetItemVersions.get(`${current.id}:${item.id}`) || 0) > readVersion);
    targetTurns.set(current.id, { ...current, items });
  }
  return earlier.length > 0;
}
export function mergeHistoryTurn(snapshot, readVersion, { older = false, beforeId = null, cached = false, mediaReadVersion = 0, state = null } = {}) {
  const stateTurns = state ? state.turns : turns;
  const stateThread = state ? state.thread : thread;
  const stateTurnVersions = state ? state.turnVersions : turnVersions;
  const stateItemVersions = state ? state.itemVersions : itemVersions;
  const stateTurnFieldVersions = state ? state.turnFieldVersions : turnFieldVersions;
  const statePartialItems = state ? state.partialItems : partialItems;
  const stateTranscriptEvents = state ? state.transcriptEvents : undefined;
  if (Array.isArray(snapshot?.items)) {
    snapshot = { ...snapshot, items: normalizeDisplayedTurnItems(snapshot.items) };
  }
  const current = stateTurns.get(snapshot.id);
  const livePlan = (stateTurnFieldVersions.get(`${snapshot.id}:plan`) || 0) > readVersion
    || current?.remotePlanEpoch && current.remotePlanEpoch === snapshot.remotePlanEpoch
      && Number.isSafeInteger(current.remotePlanRevision) && Number.isSafeInteger(snapshot.remotePlanRevision)
      && current.remotePlanRevision > snapshot.remotePlanRevision;
  if (!Array.isArray(snapshot.plan)) {
    snapshot = { ...snapshot };
    delete snapshot.plan;
    // 服务重建后的新代次没有旧计划的恢复证据，不能继续把旧浏览器缓存当作当前任务。
    if (current && snapshot.remotePlanEpoch && current.remotePlanEpoch !== snapshot.remotePlanEpoch)
      Object.assign(snapshot, { plan: undefined, remotePlanRevision: undefined });
  }
  const withImages = turn => {
    if (!current?.items?.some(item => item.remoteImages?.length) && !snapshot.items?.some(item => item.remoteImages?.length))
      return turn;
    const previousImages = new Map((current?.items || []).map(item => [item.id, item]));
    const snapshotImages = new Map((snapshot.items || []).map(item => [item.id, item]));
    return { ...turn, items: (turn.items || []).map(item =>
      mergeRemoteImageProjection(previousImages.get(item.id), snapshotImages.get(item.id), item, mediaReadVersion)) };
  };
  const contextItems = (snapshot.items || []).filter(item => item.remoteHistoryContext);
  if (contextItems.length)
    snapshot = { ...snapshot, items: snapshot.items.filter(item => !item.remoteHistoryContext) };
  // 跨页补投影的轮次开头和压缩输入不能充当当前页的定位点。
  const snapshotAnchor = snapshot.items?.find(item => !item.remoteCompactionInput && !item.remoteHistoryContext)?.id || null;
  if (snapshot._nativeUserId && snapshot.itemsComplete === true) {
    // Claude 每页提供完整轮次；不能套用 Codex 增量“保留所有新条目”的规则，否则正式正文到达后仍留下旧终端预览。
    // 读取开始后收到的正式通知优先；同一正文基线内只合并可延长的临时气泡，不混合两份正式内容。
    const authoritative = current && (stateTurnVersions.get(snapshot.id) || 0) > readVersion ? current : snapshot;
    const isPreview = item => item._nativePreview === true
      || typeof item.id === "string" && item.id.startsWith("native-live-");
    const items = (authoritative.items || []).filter(item => !isPreview(item));
    if (authoritative === snapshot && current) {
      // 读取旧完整轮次期间刚收到的压缩小事件只保护该条目，不用旧轮正文覆盖此次读到的新消息。
      for (const [i, live] of (current.items || []).entries()) {
        if (live.type !== "contextCompaction") continue;
        const at = items.findIndex(item => item.id === live.id);
        if (at >= 0) items[at] = mergeItemProjection(live, items[at]);
        else if ((stateItemVersions.get(`${snapshot.id}:${live.id}`) || 0) > readVersion && i > 0) {
          const after = items.findIndex(item => item.id === current.items[i - 1].id);
          if (after >= 0) items.splice(after + 1, 0, live);
        }
      }
    }
    const basis = authoritative._nativePreviewBasis;
    let preview = null;
    if (["inProgress", "pending", "unknown"].includes(authoritative.status) && !authoritative._nativeDone
        && /^[0-9a-f]{64}$/i.test(basis || "")) {
      for (const candidate of [authoritative, current]) {
        if (!candidate || candidate._nativeUserId !== authoritative._nativeUserId
            || candidate._process !== authoritative._process || candidate._nativePreviewBasis !== basis) continue;
        const next = candidate.items?.find(item => item._nativePreview === true
          && item.id === `native-live-${authoritative._nativeUserId}` && typeof item.text === "string");
        if (next && (!preview || next.text.replace(/\s/gu, "").startsWith(preview.text.replace(/\s/gu, ""))))
          preview = next;
      }
    }
    if (preview) items.push(preview);
    const previousItems = current ? new Map((current.items || []).map(item => [item.id, item])) : null;
    const withImg = withImages({ ...authoritative, items,
      itemsCursorAnchor: items.find(item => !item.remoteCompactionInput)?.id || snapshotAnchor });
    const stableItems = typeof preserveUnchangedHistoryItems === "function" && previousItems
      ? preserveUnchangedHistoryItems(previousItems, withImg.items) : withImg.items;
    return enrichTurnTranscriptEvents(stableItems === withImg.items ? withImg : { ...withImg, items: stableItems }, stateTranscriptEvents);
  }
  if (!current) return enrichTurnTranscriptEvents(withImages({
    ...snapshot, items: [...contextItems, ...(snapshot.items || [])], itemsCursorAnchor: snapshotAnchor
  }), stateTranscriptEvents);
  // Antigravity 原生被动唤醒复用原终态末轮壳体；当非子代理视图且权威 passiveActiveTurnId 命中当前轮次时，
  // 赋予与常规 inProgress 轮次同等的流式防回退与缺失条目保留保护。
  const passiveStreaming = thread?.viewKind !== "subagent"
    && !state
    && !!thread?.passiveActiveTurnId && thread.passiveActiveTurnId === snapshot.id
    || !!state && stateThread?.viewKind !== "subagent"
    && !!stateThread?.passiveActiveTurnId && stateThread.passiveActiveTurnId === snapshot.id;
  const streaming = (snapshot.status === "inProgress" && current.status === "inProgress")
    || passiveStreaming;
  const originalItems = new Map((current.items || []).map(item => [item.id, item]));
  const previous = new Map(originalItems);
  let items = (snapshot.items || []).map(item => {
    if (item.remotePendingInput && typeof item.clientId === "string") {
      const delivered = [...previous.values()].find(previous => previous.type === "userMessage"
        && !previous.remotePendingInput && previous.clientId === item.clientId);
      if (delivered) item = delivered;
    }
    const live = previous.get(item.id), key = `${snapshot.id}:${item.id}`;
    previous.delete(item.id);
    if (!live) return item;
    // 旧缓存或迟到分页仍可能只含同 ID 的引导状态，不能退化已经恢复的正文。
    if (live.type === "userMessage" && item.type === "steered") return live;
    const newer = (stateItemVersions.get(key) || 0) > readVersion;
    const liveComplete = completedItem(live), snapshotComplete = completedItem(item);
    const liveTouched = stateItemVersions.has(key);
    // 仅纯静态旧缓存允许直接以服务端快照覆盖；若本地由实时 SSE 触达并已定稿或正在流式领先，
    // 禁止被校验期较慢的服务端快照回滚为 inProgress 或截断流式文本。
    if (cached && !newer && !(liveTouched && ((liveComplete && !snapshotComplete) || streaming)))
      return mergeItemProjection(live, item);
    if (liveComplete || snapshotComplete) {
      let keepLive = liveComplete && !snapshotComplete;
      if (liveComplete && snapshotComplete) {
        const comparable = Number.isFinite(live.completedAtMs) && Number.isFinite(item.completedAtMs);
        const snapshotTextLen = item.type === "agentMessage" ? String(item.text || "").length
          : item.type === "reasoning" ? (item.content || []).map(part => String(part?.text ?? part ?? "")).join("").length
          : -1;
        const liveTextLen = live.type === "agentMessage" ? String(live.text || "").length
          : live.type === "reasoning" ? (live.content || []).map(part => String(part?.text ?? part ?? "")).join("").length
          : -1;
        // 停止冷却期或本地转录重投影会对已 completed 的同 ID 文本/思考项补充更完整尾段内容；
        // 当本地在本次历史读取后未收到新更新（!newer）、双方时间戳不可比且服务端快照正文严格更长时，必须采纳更完整的服务端快照。
        const snapshotTextGrew = !newer && !comparable
          && liveTextLen >= 0 && snapshotTextLen > liveTextLen;
        keepLive = comparable && live.completedAtMs !== item.completedAtMs
          ? live.completedAtMs > item.completedAtMs
          : newer || !comparable && !snapshotTextGrew && (stateItemVersions.has(key) || Number.isFinite(live.completedAtMs));
      }
      statePartialItems.delete(key);
      // 完成记录的正文、分段、phase 和状态必须来自同一份权威内容。
      return keepLive ? mergeItemProjection(item, live) : mergeItemProjection(live, item);
    }
    if (live.type === "collabAgentToolCall" && item.type === "collabAgentToolCall") {
      statePartialItems.delete(key);
      // 子代理卡片合并统一经过 mergeItemProjection，避免无 ID 的迟到快照（含 active→active 路径）抹掉已绑定的 agentThreadId。
      return newer ? mergeItemProjection(item, live) : mergeItemProjection(live, item);
    }
    if (newer || streaming && stateItemVersions.has(key)) {
      const merged = newer ? { ...item, ...live } : { ...live, ...item };
      if (Array.isArray(item.remoteImages) || Array.isArray(live.remoteImages))
        merged.remoteImages = [...new Map([...(item.remoteImages || []), ...(live.remoteImages || [])].map(image => [image.source, image])).values()];
      if (Array.isArray(item.remoteVideos) || Array.isArray(live.remoteVideos))
        merged.remoteVideos = [...new Map([...(item.remoteVideos || []), ...(live.remoteVideos || [])].map(video => [video.source, video])).values()];
      for (const field of ["text", "aggregatedOutput"]) if (typeof item[field] === "string" || typeof live[field] === "string")
        merged[field] = mergeLiveText(item[field], live[field], statePartialItems.has(key), newer);
      for (const field of ["summary", "content"]) if (live.type === "reasoning" && Array.isArray(item[field]) && Array.isArray(live[field])) {
        merged[field] = item[field].map((part, index) => mergeLiveText(part?.text ?? part, live[field][index]?.text ?? live[field][index], statePartialItems.has(key), newer));
        merged[field].push(...live[field].slice(item[field].length));
      }
      statePartialItems.delete(key);
      return merged;
    }
    statePartialItems.delete(key);
    return JSON.stringify(live) === JSON.stringify(item) ? live : item;
  });
  const pagination = { itemsCursorAnchor: snapshotAnchor || current.itemsCursorAnchor || null };
  const liveTurnCompleted = stateTurnVersions.has(snapshot.id)
    && ["completed", "failed", "interrupted"].includes(current.status)
    && snapshot.status === "inProgress";
  if (snapshot.itemsPageComplete === true && (older || snapshot.itemsComplete !== true)) {
    const pageIds = new Set(items.map(item => item.id)), currentItems = current.items || [];
    const pageAnchors = new Set(items.filter(item => !item.remoteCompactionInput && !item.remoteHistoryContext).map(item => item.id));
    const overlap = currentItems.findIndex(item => pageAnchors.has(item.id));
    const remaining = currentItems.filter(item => !pageIds.has(item.id));
    let insertion = beforeId ? remaining.findIndex(item => item.id === beforeId) : -1;
    if (insertion < 0 && overlap >= 0)
      insertion = currentItems.slice(0, overlap).filter(item => !pageIds.has(item.id)).length;
    if (insertion < 0 && !older)
      insertion = remaining.findIndex(item => (stateItemVersions.get(`${snapshot.id}:${item.id}`) || 0) > readVersion);
    if (insertion < 0) insertion = older ? 0 : remaining.length;
    items = [...remaining.slice(0, insertion), ...items, ...remaining.slice(insertion)];
    if (!older && overlap >= 0) {
      const earlierPrefix = current.itemsCursorAnchor && pageIds.has(current.itemsCursorAnchor)
        && snapshotAnchor !== current.itemsCursorAnchor;
      if (current.itemsComplete === true || !earlierPrefix && current.itemsNextCursor) {
        pagination.itemsComplete = current.itemsComplete;
        pagination.itemsNextCursor = current.itemsNextCursor;
        pagination.itemsView = current.itemsComplete ? "full" : "summary";
        pagination.itemsCursorAnchor = current.itemsCursorAnchor;
      }
    }
  } else {
    for (const item of previous.values()) {
      const key = `${snapshot.id}:${item.id}`;
      // 历史分页可能尚未落盘当前轮的实时条目，不能将缺失当作删除。
      if ((stateItemVersions.get(key) || 0) <= readVersion
          && !((streaming || liveTurnCompleted) && stateItemVersions.has(key))) continue;
      const index = current.items.findIndex(candidate => candidate.id === item.id);
      const next = current.items.slice(index + 1).find(candidate => items.some(item => item.id === candidate.id));
      const insertion = next ? items.findIndex(item => item.id === next.id) : items.length;
      items.splice(insertion, 0, item);
    }
  }
  const newer = (stateTurnVersions.get(snapshot.id) || 0) > readVersion || liveTurnCompleted;
  const liveFields = Object.fromEntries(["diff"]
    .filter(field => (stateTurnFieldVersions.get(`${snapshot.id}:${field}`) || 0) > readVersion)
    .map(field => [field, current[field]]));
  if (livePlan) for (const field of ["plan", "remotePlanEpoch", "remotePlanRevision"])
    liveFields[field] = current[field];
  const timing = Object.fromEntries(["startedAt", "completedAt", "durationMs", "turnStartedAtMs", "turnCompletedAtMs"]
    .filter(field => Number.isFinite(current[field]) && (newer || !Number.isFinite(snapshot[field])))
    .map(field => [field, current[field]]));
  if (contextItems.length) {
    const contextIds = new Set(contextItems.map(item => item.id));
    const loaded = new Map(items.map(item => [item.id, item]));
    // 早期历史页可能已有旧缓存副本；合并时保留服务端刚补齐的附件字段，
    // 不能因为上下文条目先被移出分页而退回没有文件芯片的旧对象。
    items = [...contextItems.map(item => {
      const merged = loaded.has(item.id) ? mergeItemProjection(loaded.get(item.id), item) : item;
      // 上下文条目即使已有旧缓存副本，也必须以本次历史返回的附件清单为准。
      return Array.isArray(item.fileAttachments) && item.fileAttachments.length
        ? { ...merged, fileAttachments: item.fileAttachments } : merged;
    }),
    ...items.filter(item => !contextIds.has(item.id))];
  }
  const withImg = withImages({
    ...current, ...snapshot, ...pagination, ...timing, ...liveFields, items,
    ...(newer ? { status: current.status, error: current.error } : {})
  });
  const stableItems = typeof preserveUnchangedHistoryItems === "function"
    ? preserveUnchangedHistoryItems(originalItems, withImg.items) : withImg.items;
  const merged = enrichTurnTranscriptEvents(stableItems === withImg.items ? withImg : { ...withImg, items: stableItems }, stateTranscriptEvents);
  reconcileConfirmedInputOrder(merged, snapshot.items, state?.threadId || stateThread?.id || selectedId);
  return merged;
}
export async function reloadThread() {
  const mainPane = typeof getMainConversationPane === "function" ? getMainConversationPane() : null;
  if (mainPane) {
    if (pageLeaving || document.hidden || !mainPane.threadId || threadDeleted(mainPane.threadId)) return;
    clearTimeout(refreshTimer); setRefreshTimer(null);
    return mainPane.reloadThread();
  }
  if (pageLeaving || document.hidden || !selectedId || threadDeleted(selectedId)) return;
  clearTimeout(refreshTimer); setRefreshTimer(null);
  const generation = foregroundReadGeneration, scope = privateInputScope(session);
  const id = selectedId, version = selectionVersion;
  if (threadRequest?.version === version && threadRequest.generation === generation
      && threadRequest.threadId === id && threadRequest.scope === scope) {
    threadRequest.again = true; return threadRequest.promise;
  }
  const request = { threadId: id, version, generation, scope, controller: new AbortController(), again: false, promise: null };
  // 用户要求删除成功后不再弹旧读取错误；成功与失败必须核对同一会话、授权及读取代次。
  // transcript.js 负责主动取消，event-sync.js 在最终展示错误前再次核对，不能吞掉当前会话的真实失败。
  const isCurrentRead = () => !pageLeaving && !request.controller.signal.aborted
    && generation === foregroundReadGeneration && version === selectionVersion
    && selectedId === id && scope === privateInputScope(session) && !threadDeleted(id);
  request.promise = (async () => {
    do {
      if (!isCurrentRead()) return;
      request.again = false;
      const read = setThreadReadVersion(threadReadVersion + 1), usageVersion = tokenUsageVersion, fastReadVersion = fastModeVersion,
        transcriptReadVersion = messageVersion,
        questionReadVersion = questionVersion, requestsReadVersion = blockingRequestState(id).generation,
        runtimeVersion = statusVersion, goalReadVersion = goalVersion, compactionReadVersion = compactionVersion,
        queueReadVersion = queueVersion;
      const historyRead = loadHistory(false, version);
      let latest;
      try { ({ thread: latest } = await api("/api/read/thread", { threadId: id }, undefined, request.controller.signal)); }
      catch (error) {
        if (!isCurrentRead() || read !== threadReadVersion) return;
        if (version === selectionVersion && selectedId === id) {
          setThreadReadFailed(true);
          if (typeof sessionTools !== "undefined") sessionTools?.updateContext?.();
        }
        if (version === selectionVersion && selectedId === id && isMissingThreadError(error, id)) {
          await historyRead.catch(() => {});
          if (!isCurrentRead() || read !== threadReadVersion || !isMissingThreadError(error, id)) return;
          await clearMissingThreadSelection(id);
          return;
        }
        if (version === selectionVersion && selectedId === id && error.code === 404)
          retireMissingEphemeralTranscript(id, error);
        if (request.again && version === selectionVersion) continue;
        throw error;
      }
      if (!isCurrentRead() || read !== threadReadVersion) return;
      if (questionReadVersion !== questionVersion && !notifiedQuestions) {
        request.again = true;
        continue;
      }
      if (usageVersion !== tokenUsageVersion) latest.tokenUsage = notifiedTokenUsage;
      if (runtimeVersion !== statusVersion && notifiedStatus) {
        latest.status = notifiedStatus;
        const rawNotified = notifiedStatus?.status || notifiedStatus;
        const notifiedType = typeof rawNotified === "string" ? rawNotified : rawNotified?.type;
        if (typeof notifiedPassiveTurnId !== "undefined") {
          latest.passiveActiveTurnId = notifiedPassiveTurnId;
          latest.passiveStartedAtMs = notifiedPassiveStartedAtMs;
        }
        if ((typeof notifiedPassiveTurnId === "string" && notifiedPassiveTurnId)
            || ["active", "inProgress", "running"].includes(notifiedType)) {
          // 在途 /api/read/thread 返回的空闲旧快照不得复活被动唤醒或新轮次已撤下的编辑入口。
          latest.messageEditReady = false;
          latest.editableMessage = null;
        }
      }
      if (runtimeVersion !== statusVersion) preserveBackgroundTaskSnapshot(latest, thread);
      // 详情响应未携带 backgroundTaskItems（如 Codex 临时超时或未回填）时保留当前同会话轮询快照，
      // 防止持久侧边每 2 秒 reloadThread 把 watchTaskList 点亮的后台终端图标周期性抹除。
      else if (thread?.id === id && !Object.hasOwn(latest, "backgroundTaskItems")
          && Array.isArray(thread.backgroundTaskItems)) {
        latest.backgroundTaskItems = thread.backgroundTaskItems;
      }
      if (goalReadVersion !== goalVersion) latest.goal = notifiedGoal;
      applyQueueRead(id, latest, queueReadVersion);
      if (notifiedQueue) {
        latest.queuedMessages = notifiedQueue;
        if (notifiedQueueEdits) latest.queuedEdits = notifiedQueueEdits;
      }
      const carryPassiveReadPending = thread?.id === id && thread._passiveReadPending === true;
      updateMainSessionThread(reconcileRemoteFastPreference(latest, fastReadVersion));
      if (thread?.id !== id) throw new Error("会话返回内容与当前会话不一致");
      // 若 /api/read/thread 返回滞后快照（早于在途 passiveSettled 状态事件），其 hasUnreadTurn 仍可能为旧的 false；
      // 须同时在 runtimeVersion !== statusVersion 时保留 _passiveReadPending，避免历史落位后漏交 markRead。
      if (carryPassiveReadPending && (thread.hasUnreadTurn === true || runtimeVersion !== statusVersion))
        thread._passiveReadPending = true;
      setThreadReadFailed(false);
      rememberThreadDisplay();
      if (typeof renderOutcomeMarker === "function") renderOutcomeMarker(thread);
      applyRelatedThreadMetadata(thread);
      mergeBlockingRequestsRead(id, thread, requestsReadVersion);
      if (questionReadVersion !== questionVersion && notifiedQuestions)
        replaceAsyncQuestions(thread, notifiedQuestions);
      if (Array.isArray(thread.transcriptEvents))
        replaceTranscriptEvents(thread.transcriptEvents, transcriptReadVersion);
      refreshTranscriptEvents();
      syncEditableMessageMetadata();
      if (!$("#model-settings").hidden) renderModelMenu();
      if (compactionReadVersion === compactionVersion) reconcileCompaction(id, thread.compaction);
      else thread.compaction = normalizeCompaction(currentCompaction(id));
      $("#thread-title").textContent = thread.viewKind === "subagent" ? thread.agentName || thread.title || "子代理" : thread.title;
      $("#thread-path").textContent = threadLocation(thread); syncThreadHash(id);
      updateComposer(); renderApprovals();
      // 若冷切 selectThread 在途被 reloadThread 接管（推进了 threadReadVersion 导致原 selectThread 早退），
      // 须由接管方按原契约在详情落位后立即补交 opened: true 已读，防止空闲会话永久残留未读蓝点。
      if (typeof pendingOpenReadVersion === "number" && pendingOpenReadVersion === version) {
        if (typeof setPendingOpenReadVersion === "function") setPendingOpenReadVersion(null);
        if (typeof isActiveThread !== "function" || !isActiveThread()) {
          delete thread._passiveReadPending;
          if (typeof setPendingPassiveReadThreadId === "function" && pendingPassiveReadThreadId === id) {
            setPendingPassiveReadThreadId(null);
          }
          void markVisibleThreadRead(id, { opened: true }).catch(error => notice(error.message, true));
        }
      }
      await historyRead;
      if (typeof publishSessionStoreUpdate === "function" && scope) {
        publishSessionStoreUpdate(scope, id, "main", "reload");
      }
      // 必须核对当前读次仍有效、页面可见且历史确实落位成功（未失败/未中止/未处于校验态），
      // 才消费挂起的被动已读标记，避免瞬时历史失败点击重试或短暂切后台切回后漏交 markRead。
      if (isCurrentRead() && !document.hidden
          && (typeof historyInitialized !== "boolean" || historyInitialized)
          && !(typeof historyError === "string" && !!historyError)
          && !(typeof transcriptChecking === "boolean" && transcriptChecking)
          && !(typeof latestHistoryReadFailed === "boolean" && latestHistoryReadFailed)
          && thread?.id === id
          && (thread._passiveReadPending === true
            || (typeof pendingPassiveReadThreadId === "string" && pendingPassiveReadThreadId === id))
          && (typeof isActiveThread !== "function" || !isActiveThread())) {
        delete thread._passiveReadPending;
        if (typeof setPendingPassiveReadThreadId === "function") setPendingPassiveReadThreadId(null);
        void markVisibleThreadRead(id).catch(error => notice(error.message, true));
      }
    } while (request.again && isCurrentRead());
  })();
  setThreadRequest(request);
  try { await request.promise; }
  finally { if (threadRequest === request) setThreadRequest(null); }
}

export function retireMissingEphemeralTranscript(id, error) {
  if (id !== selectedId || threadEphemeralState(id) !== true
      || relatedSessionView?.kind === "side" || relatedThreadViews.get(id)?.kind === "side"
      || thread?.id === id && thread.viewKind === "side"
      || /thread not loaded:/i.test(error?.message || "")) return;
  // 原生已确认不存在：使同轮回包失效，并允许重新选择同一 ID 核对原生状态。
  bumpMainSessionBinding({ resetToken: false });
  resetMessages();
  updateMainSessionThread(null);
  threadDisplays.delete(threadDisplayKey(id));
  if (typeof cancelPendingTranscriptPersist === "function") cancelPendingTranscriptPersist(id);
  transcriptCache.remove(session?.device.id, id);
  if (typeof removeLiveThreadStore === "function") removeLiveThreadStore(privateInputScope(session), id);
  discardPersistentThreadDisplay(id);
  turns.clear(); transcriptEvents.clear(); setRecentHistoryPage(null); setHistoryCursor(null);
  const activeMainPane = typeof getMainConversationPane === "function" ? getMainConversationPane() : null;
  if (activeMainPane) {
    activeMainPane.setHistoryState({
      initialized: false,
      checking: false,
      error: "此原生临时会话已关闭或不存在"
    });
  } else {
    setHistoryInitialized(false); setTranscriptChecking(false);
    setHistoryError("此原生临时会话已关闭或不存在");
  }
  renderMessages();
}

export function historyPlaceholder() {
  const node = element("div", "empty-conversation");
  if (historyError) {
    node.append(element("p", "error-text", historyError),
      // 带可见文字的重试按钮不设原生 title，仅保留 aria-label。
      createButton({ label: "重试", accessibleLabel: "重试加载最新消息", title: false, variant: "text", onClick: () => void loadHistory() }));
  } else {
    node.setAttribute("role", "status");
    node.append(element("span", "spinner"), document.createTextNode(" 正在加载最新消息…"));
  }
  return node;
}
export function scheduleHistoryLoad(visibleItems = false) {
  const mainPane = typeof getMainConversationPane === "function" ? getMainConversationPane() : null;
  if (mainPane) {
    mainPane.scheduleHistoryLoad(visibleItems);
    return;
  }
  (historyLoadVisibleItems || setHistoryLoadVisibleItems(visibleItems));
  if (historyLoadFrame != null) return;
  setHistoryLoadFrame(requestAnimationFrame(() => {
    setHistoryLoadFrame(null);
    const includeVisibleItems = historyLoadVisibleItems;
    setHistoryLoadVisibleItems(false);
    const root = $("#messages");
    if (!root || !selectedId || !historyInitialized || transcriptChecking || historyLoading || historyAutoFailed || pageLeaving) return;
    const box = root.getBoundingClientRect();
    for (const node of root.querySelectorAll(".history-load[data-history-page]")) {
      if (node.dataset.turnId && node.closest("details:not([open])")) continue;
      const rect = node.getBoundingClientRect();
      if (!node.disabled && rect.height && rect.bottom >= box.top - 120
          && rect.top <= (includeVisibleItems && node.dataset.turnId ? box.bottom : Math.min(box.bottom, box.top + 120))) {
        const version = selectionVersion;
        void loadHistory(true, version, node.dataset.turnId || null).then(() => {
          if (version === selectionVersion) scheduleHistoryLoad(includeVisibleItems);
        });
        break;
      }
    }
  }));
}

// 供 shell.js 挂载主会话 createSessionPanel({ mode: "main" }) 使用的宿主回调集：
// 把主会话专属的编辑交接、顶栏标题、未读清除与离线持久化接到共享 session-reader / session-model 管线。
export function createMainSessionPanelCallbacks({ ensureAntigravityCommandCatalog = null } = {}) {
  return {
    onBeforeReadSync(paneState) {
      if (!paneState) return;
      paneState.messageVersion = Math.max(paneState.messageVersion || 0, messageVersion || 0);
      paneState.statusVersion = statusVersion;
      paneState.notifiedStatus = notifiedStatus;
      paneState.notifiedPassiveTurnId = notifiedPassiveTurnId;
      paneState.notifiedPassiveStartedAtMs = notifiedPassiveStartedAtMs;
      paneState.tokenUsageVersion = tokenUsageVersion;
      paneState.notifiedTokenUsage = notifiedTokenUsage;
      paneState.goalVersion = goalVersion;
      paneState.notifiedGoal = notifiedGoal;
      paneState.queueVersion = queueVersion;
      paneState.notifiedQueue = notifiedQueue;
      paneState.notifiedQueueEdits = notifiedQueueEdits;
      paneState.questionVersion = questionVersion;
      paneState.notifiedQuestions = notifiedQuestions;
      paneState.fastModeVersion = fastModeVersion;
    },
    onBeforeApplyHistoryPage({ result, threadId, latestPage, historyInitialized: initialized }) {
      return prepareMainHistoryEditHandoff({ result, threadId, latestPage, initialized });
    },
    getProtectedTurnIds() {
      const mainPane = getMainConversationPane();
      const id = mainPane?.threadId || selectedId;
      if (editingMessage?.threadId !== id || !editingMessage?.turnId
          || typeof isLocalMessageEditInFlight !== "function" || !isLocalMessageEditInFlight(id)) {
        return null;
      }
      const targetTurns = mainPane ? mainPane.state.turns : turns;
      const keys = [...targetTurns.keys()];
      const editIndex = keys.indexOf(editingMessage.turnId);
      if (editIndex < 0) return null;
      // 保留编辑提交确认前的原编辑轮及之后全部旧分支轮次，防止并发历史校准提前闪删旧分支。
      return new Set(keys.slice(editIndex));
    },
    onEphemeral({ threadId }) {
      if (relatedSessionView?.threadId === threadId) setRelatedSessionView({ ...relatedSessionView, ephemeral: true });
      const view = normalizeRelatedView(relatedThreadViews.get(threadId), threadId);
      if (view) relatedThreadViews.set(threadId, { ...view, ephemeral: true });
      discardPersistentThreadDisplay(threadId);
    },
    onLatestPageSnapshot(pageData, result) {
      const mainPane = getMainConversationPane();
      const id = mainPane?.threadId || selectedId;
      const plan = mainPane ? mainPane.state.sessionPlan : sessionPlan;
      setRecentHistoryPage({
        turns: [...pageData].reverse(),
        transcriptEvents: result.transcriptEvents || [],
        historyCursor: result.nextCursor,
        followMessages: true,
        scrollTop: 0,
        ...(Array.isArray(result.turnIds) ? { knownTurnCount: result.turnIds.length }
          : result.nextCursor == null ? { knownTurnCount: pageData.length } : {}),
        ...(Array.isArray(plan) ? { sessionPlan: plan } : {}),
        ...(typeof result.ephemeral === "boolean" ? { ephemeral: result.ephemeral }
          : typeof threadEphemeralState(id) === "boolean" ? { ephemeral: threadEphemeralState(id) } : {}),
        ...(result.sideHistoryVersion === 1 ? { sideHistoryVersion: 1 } : {})
      });
    },
    onAfterHistoryPage({ threadId, latestPage, wakeEditReceipt }) {
      syncEditableMessageMetadata();
      rememberTranscript({ markFresh: latestPage, finishingHistoryRead: true });
      if (wakeEditReceipt && typeof resolvePending === "function") void resolvePending(wakeEditReceipt, true);
      const mainPane = getMainConversationPane();
      const currentThread = mainPane?.state?.thread || thread;
      const passiveReadPending = latestPage && currentThread?.id === threadId
        && (currentThread._passiveReadPending === true
          || (typeof pendingPassiveReadThreadId === "string" && pendingPassiveReadThreadId === threadId))
        && !isActiveThread();
      if (passiveReadPending) {
        delete currentThread._passiveReadPending;
        if (typeof setPendingPassiveReadThreadId === "function") setPendingPassiveReadThreadId(null);
        void markVisibleThreadRead(threadId).catch(error => notice(error.message, true));
      } else if (latestPage && sideThreadExpired(threadId) && (currentThread?.hasUnreadTurn === true
          || sidebar?.unreadSideThreads?.some(item => item.id === threadId))) {
        void markVisibleThreadRead(threadId).catch(error => notice(error.message, true));
      }
    },
    async onMissingThread(threadId, error, extra = null) {
      if (!isMissingThreadError(error, threadId)) return false;
      if (extra?.awaitHistory) {
        await extra.awaitHistory();
        if (!extra.isStillCurrent() || !isMissingThreadError(error, threadId)) return true;
      }
      await clearMissingThreadSelection(threadId).catch(expiredError => notice(expiredError.message, true));
      return true;
    },
    isRecoverySilent: () => Boolean(recoveryErrorSilenceDepth),
    onHistoryReadFailed(threadId, error, { itemsTurnId, initialized }) {
      if (!itemsTurnId && error?.code === 404) retireMissingEphemeralTranscript(threadId, error);
      if (initialized) notice(error.message, true);
    },
    onReconcileThread(latest, prevThread, snap) {
      if (snap.runtimeChanged) preserveBackgroundTaskSnapshot(latest, prevThread);
      applyQueueRead(latest.id, latest, snap.queueVer);
      if (notifiedQueue) {
        latest.queuedMessages = notifiedQueue;
        if (notifiedQueueEdits) latest.queuedEdits = notifiedQueueEdits;
      }
      const carryPassiveReadPending = prevThread?.id === latest.id && prevThread._passiveReadPending === true;
      const next = reconcileRemoteFastPreference(latest, snap.fastVer);
      // 若 /api/read/thread 返回滞后快照（早于在途 passiveSettled 状态事件），其 hasUnreadTurn 仍可能为旧的 false；
      // 须同时在 runtimeChanged 时保留 _passiveReadPending，避免历史落位后漏交 markRead。
      if (carryPassiveReadPending && (next.hasUnreadTurn === true || snap.runtimeChanged)) {
        next._passiveReadPending = true;
      }
      return next;
    },
    onThreadReadCommitted(latest, { threadId, epoch, initialSelection }) {
      const mainPane = getMainConversationPane();
      if (mainPane) {
        mainPane.state.threadReadFailed = false;
        mainPane.syncHostMirrors();
      } else {
        setThreadReadFailed(false);
      }
      rememberThreadDisplay();
      if (typeof renderOutcomeMarker === "function") renderOutcomeMarker(latest);
      applyRelatedThreadMetadata(latest);
      refreshTranscriptEvents();
      syncEditableMessageMetadata();
      if (!$("#model-settings")?.hidden) renderModelMenu();
      const titleNode = $("#thread-title");
      const pathNode = $("#thread-path");
      if (titleNode) titleNode.textContent = latest.viewKind === "subagent" ? latest.agentName || latest.title || "子代理" : latest.title;
      if (pathNode) pathNode.textContent = threadLocation(latest);
      if (!initialSelection) syncThreadHash(threadId);
      updateComposer();
      renderApprovals();
      if (initialSelection && latest.backend === "antigravity" && latest.viewKind !== "subagent"
          && typeof latest.nativeCapabilities?.goal !== "boolean") {
        ensureAntigravityCommandCatalog?.();
      }
      if (initialSelection && (mainPane ? mainPane.state.historyInitialized : historyInitialized)) {
        scheduleMessages();
      }
      // 用户要求点击进入后立即清除侧栏未读；会话详情已确认后即可提交，
      // 若冷切在途被 reloadThread 接管同样按原契约立即补交 opened: true 已读。
      if (typeof pendingOpenReadVersion === "number" && pendingOpenReadVersion === epoch) {
        setPendingOpenReadVersion(null);
        if (!isActiveThread()) {
          delete latest._passiveReadPending;
          if (pendingPassiveReadThreadId === threadId) setPendingPassiveReadThreadId(null);
          void markVisibleThreadRead(threadId, { opened: true }).catch(error => notice(error.message, true));
        }
      }
    },
    onThreadReadError(threadId, error, { initialSelection }) {
      const mainPane = getMainConversationPane();
      if (mainPane) {
        mainPane.state.threadReadFailed = true;
        mainPane.syncHostMirrors();
      } else {
        setThreadReadFailed(true);
      }
      sessionTools?.updateContext?.();
      if (error?.code === 404) retireMissingEphemeralTranscript(threadId, error);
      if (initialSelection) {
        if (!recoveryErrorSilenceDepth && (error?.code === 404 || !currentThreadDisplay())) {
          notice(`会话设置读取失败，可点击刷新重试：${error.message}`, true);
        }
        return true;
      }
      return false;
    },
    onAfterThreadAndHistory(latest, { threadId, isCurrent }) {
      const mainPane = getMainConversationPane();
      const st = mainPane?.state;
      const initialized = st ? st.historyInitialized : historyInitialized;
      const err = st ? st.historyError : historyError;
      const checking = st ? st.transcriptChecking : transcriptChecking;
      const latestFailed = st ? st.latestHistoryReadFailed : latestHistoryReadFailed;
      if (isCurrent() && !document.hidden && initialized && !err && !checking && !latestFailed
          && latest?.id === threadId
          && (latest._passiveReadPending === true || pendingPassiveReadThreadId === threadId)
          && !isActiveThread()) {
        delete latest._passiveReadPending;
        setPendingPassiveReadThreadId(null);
        void markVisibleThreadRead(threadId).catch(error => notice(error.message, true));
      }
    },
    renderPlaceholder: () => historyPlaceholder()
  };
}
