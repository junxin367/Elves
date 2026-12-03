// 多实例会话面板数据与读取控制器（SessionReader）：
// 承载主会话（main）、侧边会话（side）与只读子智能体（subagent）的会话详情读取、历史分页、
// 单源 live-store 同步与兄弟面板广播；历史页合并统一调用 history.js 导出的 applyHistoryPageToState。

import { recordDiagnostic } from "../../diagnostics.js";
import { connected, pageLeaving, session } from "../../core/state.js";
import { api } from "../api.js";
import { mergeBlockingRequestsRead, syncAsyncQuestionsInBlockingState } from "../approval-requests.js";
import { blockingRequestState, replaceAsyncQuestions, replaceBlockingRequests } from "../approval-state.js";
import { messageImageReadSequence, setMessageImageReadSequence } from "../messages/media-state.js";
import { antigravityThreadId, claudeThreadId, privateInputScope, sideThreadsEnabled, subagentsEnabled } from "../session/capabilities.js";
import { foregroundReadGeneration } from "../session/connection-state.js";
import { threadDeleted } from "../sidebar/deletion-state.js";
import {
  checkPendingCompactionReceipt, compactionVersion, currentCompaction, normalizeCompaction, reconcileCompaction
} from "./compaction.js";
import { clearThreadInlineError, legacySentDisplayTurn, visibleMessageAnchor } from "./history-state.js";
import { applyHistoryPageToState } from "./history.js";
import {
  getLiveThreadStore, liveThreadMatchesFingerprint, putLiveThreadStore, removeLiveThreadStore
} from "./live-store.js";
import {
  applySideIdleReleasedToThread, canSessionAcceptEvents, canSessionReadHistory,
  isMissingThreadErrorForSession, isSessionEnded, isSessionHardEnded, mergeThreadMetaEvent,
  publishSessionStoreUpdate, reconcileThreadReadSnapshot, reduceSessionLifecycle,
  stripLiveThreadFields, subscribeSessionStore
} from "./session-model.js";
import { clearStreamPacer, flushStreamPacer, seedStreamPacerFromTurns } from "./stream-pacer.js";
import { replaceTranscriptEvents } from "./transcript-events.js";

export function createSessionDataController({
  paneId,
  paneMode,
  fixedThreadId = "",
  getThreadId = null,
  getBindingEpoch = null,
  ownerScope = null,
  getOwnerScope = null,
  streamKeyPrefix = "",
  allowPoll = paneMode !== "main",
  recordDiagnostics = paneMode === "main",
  state,
  getMessagesEl,
  isDisposed,
  isVisible,
  isScopeValid,
  isActiveThread,
  onSyncState = null,
  onBeforeReadSync = null,
  onBeforeApplyHistoryPage = null,
  getProtectedTurnIds = null,
  onEphemeral = null,
  onLatestPageSnapshot = null,
  onAfterHistoryPage = null,
  onMissingThread = null,
  isRecoverySilent = null,
  onHistoryReadFailed = null,
  onReconcileThread = null,
  onThreadReadCommitted = null,
  onThreadReadError = null,
  onAfterThreadAndHistory = null,
  onRenderMessages,
  onScheduleMessages,
  onStreamItemUpdate,
  onSyncHistoryButtons,
  onSyncTabState,
  onSyncPresence,
  onReleasePresence = null,
  onSyncSubagentMetaBar,
  onThreadLoaded,
  onUpdateComposer,
  onUpdateContextUsage,
  onRenderGoalStatus,
  onRenderQueueArea,
  onRequestsChanged,
  onAsyncQuestionsChanged,
  onScheduledMessagesChanged,
  onMarkVisibleRead
}) {
  let historyController = null;
  let historyRequest = null;
  let threadRequest = null;
  let pollTimer = null;
  let reloadTimer = null;
  let unsubscribeSibling = () => {};
  let lastExecutedEffects = [];
  let syncedLiveStoreRef = null;
  let syncedLiveTouchRevision = 0;
  const writableMode = paneMode !== "subagent";
  let pendingOpenRead = writableMode;

  const activeThreadId = () => {
    const raw = typeof getThreadId === "function" ? getThreadId() : (state.threadId ?? fixedThreadId);
    return typeof raw === "string" ? raw.trim() : "";
  };
  const activeBindingEpoch = () => (typeof getBindingEpoch === "function" ? getBindingEpoch() : (state.bindingEpoch ?? 0));
  const activeScope = () => (typeof getOwnerScope === "function" ? getOwnerScope() : (ownerScope || privateInputScope(session)));
  const isBindingCurrent = (threadId, epoch) => Boolean(threadId) && threadId === activeThreadId() && epoch === activeBindingEpoch();
  const effectiveSideMode = () => paneMode === "side" || state.relatedView?.kind === "side";

  // 统一执行 reduceSessionLifecycle 返回的声明式副作用，消除调用方手工重复编排与状态漂移。
  function executeLifecycleEffects(effects, context = {}) {
    const list = Array.isArray(effects) ? effects : [];
    const targetThreadId = context.threadId || activeThreadId();
    const scope = activeScope();
    let historyPromise = null;
    const executed = [];
    for (const effect of list) {
      executed.push(effect);
      switch (effect) {
        case "abortThread": {
          ++state.threadReadVersion;
          const prevReq = threadRequest;
          threadRequest = null;
          prevReq?.controller?.abort();
          onSyncState?.();
          break;
        }
        case "abortHistory":
          abortHistoryRead();
          break;
        case "stopPolling":
          stopPolling();
          break;
        case "clearTranscript":
          state.turns.clear();
          state.transcriptEvents.clear();
          state.historyCursor = null;
          clearStreamPacer(streamKeyPrefix);
          if (targetThreadId) clearThreadInlineError(targetThreadId);
          onSyncState?.();
          break;
        case "removeLiveStore":
          if (scope && targetThreadId) removeLiveThreadStore(scope, targetThreadId);
          break;
        case "stripLiveFields":
          if (state.thread?.id === targetThreadId) {
            state.thread = stripLiveThreadFields(state.thread);
            onSyncState?.();
          }
          break;
        case "markThreadExpired":
          if (state.thread?.id === targetThreadId) {
            state.thread = {
              ...state.thread,
              sideThreadExpired: true,
              status: { type: "idle" },
              hasUnreadTurn: false,
              requests: [],
              priority: null,
              passiveActiveTurnId: null,
              passiveStartedAtMs: null
            };
            onSyncState?.();
          }
          break;
        case "markThreadNotLoaded":
          if (state.thread?.id === targetThreadId) {
            state.thread = applySideIdleReleasedToThread(state.thread, context.params || { ephemeral: false }, false).nextThread;
            onSyncState?.();
          }
          break;
        case "markThreadIdleReleased":
          if (state.thread?.id === targetThreadId) {
            state.thread = applySideIdleReleasedToThread(state.thread, context.params || { ephemeral: true }, true).nextThread;
            onSyncState?.();
          }
          break;
        case "syncLiveStore":
          syncLiveStore({ broadcast: true });
          break;
        case "releasePresence":
          if (typeof onReleasePresence === "function") onReleasePresence();
          else onSyncPresence?.(true);
          break;
        case "syncPresence":
          onSyncPresence?.();
          break;
        case "updateComposer":
          onUpdateComposer?.();
          break;
        case "renderMessages":
          onRenderMessages?.(true);
          break;
        case "syncTabState":
          onSyncTabState?.(true);
          break;
        case "schedulePoll":
          scheduleSessionPoll();
          break;
        case "scheduleReloadIfVisible":
          if (isVisible() && connected && !document.hidden) scheduleSessionReload(180);
          break;
        case "fetchHistory":
          historyPromise = fetchSessionHistory(false, null, { expectedEpoch: context.epoch ?? activeBindingEpoch() });
          break;
        default:
          break;
      }
    }
    if (executed.length) lastExecutedEffects = executed;
    return { effects: executed, historyPromise };
  }

  function dispatchLifecycle(action, context = {}) {
    const result = reduceSessionLifecycle(state.lifecycle, action);
    state.lifecycle = result.state;
    onSyncState?.();
    if (context.skipEffects === true) {
      return { effects: result.effects, historyPromise: null };
    }
    return executeLifecycleEffects(result.effects, context);
  }

  function isEnded() {
    if (isSessionEnded(state.lifecycle)) return true;
    return state.thread?.sideThreadClosed === true
      || (state.thread?.ephemeral !== false && (state.thread?.sideThreadExpired === true || state.thread?.sideIdleReleased === true));
  }

  function stopPolling() {
    clearTimeout(pollTimer);
    pollTimer = null;
    clearTimeout(reloadTimer);
    reloadTimer = null;
  }

  function maybeCheckPendingCompaction() {
    const threadId = activeThreadId();
    if (!threadId || !writableMode || isDisposed() || !isVisible() || !connected || document.hidden || pageLeaving || isEnded()) return;
    void checkPendingCompactionReceipt(threadId)?.catch?.(() => {});
  }

  function syncAuthoritativeRequests(targetThread, threadId = activeThreadId()) {
    if (!targetThread || !threadId || targetThread.id !== threadId) return;
    const reqState = blockingRequestState(threadId);
    if (reqState && Array.isArray(reqState.requests)
        && (reqState.authoritative || reqState.generation > 0 || reqState.completed?.size > 0 || reqState.resolvedRequestIds?.size > 0)) {
      replaceBlockingRequests(targetThread, reqState.requests, reqState.epoch, reqState.revision);
      if (reqState.includesAsyncQuestions) {
        replaceAsyncQuestions(targetThread, reqState.requests);
        if (!targetThread.requests?.length && targetThread.priority?.attentionState === "waiting") {
          targetThread.priority = {
            ...targetThread.priority,
            attentionState: targetThread.priority.active === true ? "active"
              : targetThread.hasUnreadTurn ? "unread" : "idle"
          };
        }
      }
    } else if ((reqState?.completed?.size > 0 || reqState?.resolvedRequestIds?.size > 0) && Array.isArray(targetThread.requests)) {
      const remaining = targetThread.requests.filter(req =>
        !reqState.completed?.has(JSON.stringify(req?.id))
        && !reqState.resolvedRequestIds?.has(req?.id)
      );
      if (remaining.length !== targetThread.requests.length) {
        targetThread.requests = remaining;
        if (!remaining.length && targetThread.priority?.attentionState === "waiting") {
          targetThread.priority = {
            ...targetThread.priority,
            attentionState: targetThread.priority.active === true ? "active"
              : targetThread.hasUnreadTurn ? "unread" : "idle"
          };
        }
      }
    }
    if (!reqState?.includesAsyncQuestions && Array.isArray(state.notifiedQuestions)) {
      replaceAsyncQuestions(targetThread, state.notifiedQuestions);
    }
  }

  function syncLiveStore({ markFresh = false, broadcast = false } = {}) {
    const threadId = activeThreadId();
    const scope = activeScope();
    // 离页挂起（suspendPage 先置 pageLeaving=true）仍须将最后阅读锚点落盘到本地内存 liveStore，
    // 因此仅校验未销毁、未永久删除且属于当前授权，不因 pageLeaving 短路跳过，也绝不把已删会话写回 liveStore。
    if (!threadId || isDisposed() || !scope || privateInputScope(session) !== scope
        || threadDeleted(threadId) || state.threadMissing || state.thread?.sideThreadClosed) return;
    if (!state.historyInitialized && !state.turns.size) return;
    const messagesEl = getMessagesEl?.();
    const anchor = !state.followMessages && isVisible() && messagesEl?.isConnected ? visibleMessageAnchor(messagesEl) : null;
    putLiveThreadStore(scope, threadId, {
      thread: state.thread?.id === threadId ? state.thread : null,
      turns: state.turns,
      transcriptEvents: state.transcriptEvents,
      historyCursor: state.historyCursor,
      sessionPlan: state.sessionPlan,
      claudeOrder: Array.isArray(state.claudeOrder) ? [...state.claudeOrder] : undefined,
      partialItems: state.partialItems,
      followMessages: state.followMessages,
      scrollTop: messagesEl?.scrollTop || state.historyScrollTop || 0,
      anchor: anchor?.key ? { key: anchor.key, offset: anchor.offset } : null,
      active: isActiveThread(),
      knownTurnCount: state.knownTurnCount,
      sideHistoryVersion: state.sideHistoryVersion,
      relatedView: state.relatedView ?? undefined,
      ephemeral: state.thread?.ephemeral,
      syncState: markFresh ? "live" : undefined,
      markFresh
    }, { protectedThreadId: threadId });
    if (broadcast) publishSessionStoreUpdate(scope, threadId, paneId, markFresh ? "fresh" : "sync");
  }

  function hydrateFromLiveStore() {
    const threadId = activeThreadId();
    const scope = activeScope();
    if (!threadId || !scope || !isScopeValid()) return false;
    const liveStore = getLiveThreadStore(scope, threadId, { touch: true });
    if (!liveStore?.hydrated) return false;
    if (effectiveSideMode() && liveStore.sideHistoryVersion !== 1) return false;
    state.turns = new Map([...liveStore.turns.entries()].filter(([, turn]) => !legacySentDisplayTurn(turn)));
    if (liveStore.thread?.id === threadId) {
      const nextThread = { ...liveStore.thread };
      syncAuthoritativeRequests(nextThread, threadId);
      state.thread = nextThread;
    }
    state.transcriptEvents.clear();
    for (const [k, v] of liveStore.transcriptEvents || []) state.transcriptEvents.set(k, v);
    if (Array.isArray(liveStore.claudeOrder)) state.claudeOrder = [...liveStore.claudeOrder];
    if (claudeThreadId(threadId) && Array.isArray(liveStore.sessionPlan)) state.sessionPlan = liveStore.sessionPlan;
    if (liveStore.partialItems?.size) {
      for (const key of liveStore.partialItems) state.partialItems.add(key);
    }
    syncedLiveStoreRef = liveStore;
    syncedLiveTouchRevision = liveStore.touchRevision || 0;
    if (liveStore.touchedTurns?.size || liveStore.touchedItems?.size || liveStore.touchedFields?.size) {
      const nextVer = ++state.messageVersion;
      for (const id of liveStore.touchedTurns || []) state.turnVersions.set(id, nextVer);
      for (const key of liveStore.touchedItems || []) state.itemVersions.set(key, nextVer);
      for (const key of liveStore.touchedFields || []) state.turnFieldVersions.set(key, nextVer);
    }
    state.historyCursor = liveStore.historyCursor ?? null;
    state.knownTurnCount = liveStore.knownTurnCount ?? null;
    state.sideHistoryVersion = liveStore.sideHistoryVersion ?? null;
    state.followMessages = liveStore.followMessages !== false;
    state.historyScrollTop = liveStore.scrollTop || 0;
    dispatchLifecycle({ type: "HYDRATE_LIVE", thread: state.thread, syncState: liveStore.syncState });
    seedStreamPacerFromTurns(state.turns, streamKeyPrefix);
    onSyncState?.();
    return true;
  }

  // 所有面板（主会话/侧边/子智能体）统一从同一权威 liveStore 同步最新数据，
  // 彻底消除“主会话选中时拷贝主全局、切走后切换数据源”的双源交接窗口。
  function pullStateFromLiveStore() {
    const threadId = activeThreadId();
    const scope = activeScope();
    if (!threadId || !scope || !isScopeValid() || state.threadMissing || state.threadMissingChecking) return false;
    const liveStore = getLiveThreadStore(scope, threadId);
    if (!liveStore?.hydrated) return false;
    if (effectiveSideMode() && liveStore.sideHistoryVersion !== 1) return false;
    if (liveStore.thread?.id === threadId) {
      const nextThread = { ...liveStore.thread };
      syncAuthoritativeRequests(nextThread, threadId);
      state.thread = nextThread;
    }
    state.turns = new Map([...liveStore.turns.entries()].filter(([, turn]) => !legacySentDisplayTurn(turn)));
    state.transcriptEvents.clear();
    for (const [k, v] of liveStore.transcriptEvents || []) state.transcriptEvents.set(k, v);
    state.partialItems.clear();
    if (liveStore.partialItems?.size) {
      for (const key of liveStore.partialItems) state.partialItems.add(key);
    }
    if (Array.isArray(liveStore.claudeOrder)) state.claudeOrder = [...liveStore.claudeOrder];
    if (claudeThreadId(threadId) && Array.isArray(liveStore.sessionPlan)) state.sessionPlan = liveStore.sessionPlan;
    if (Object.hasOwn(liveStore, "historyCursor")) {
      state.historyCursor = liveStore.historyCursor ?? null;
    }
    state.knownTurnCount = liveStore.knownTurnCount ?? state.knownTurnCount;
    state.sideHistoryVersion = liveStore.sideHistoryVersion ?? state.sideHistoryVersion;
    dispatchLifecycle({ type: "HYDRATE_LIVE", thread: state.thread, syncState: liveStore.syncState });
    const storeReplaced = liveStore !== syncedLiveStoreRef;
    const currentRev = liveStore.touchRevision || 0;
    const hasNewTouches = storeReplaced
      ? Boolean(liveStore.touchedTurns?.size || liveStore.touchedItems?.size || liveStore.touchedFields?.size)
      : currentRev > syncedLiveTouchRevision;
    if (hasNewTouches) {
      const sinceRev = storeReplaced ? 0 : syncedLiveTouchRevision;
      const nextVer = ++state.messageVersion;
      if (liveStore.touchedTurnSeq instanceof Map && !storeReplaced) {
        for (const [id, seq] of liveStore.touchedTurnSeq) if (seq > sinceRev) state.turnVersions.set(id, nextVer);
      } else {
        for (const id of liveStore.touchedTurns || []) state.turnVersions.set(id, nextVer);
      }
      if (liveStore.touchedItemSeq instanceof Map && !storeReplaced) {
        for (const [key, seq] of liveStore.touchedItemSeq) if (seq > sinceRev) state.itemVersions.set(key, nextVer);
      } else {
        for (const key of liveStore.touchedItems || []) state.itemVersions.set(key, nextVer);
      }
      if (liveStore.touchedFieldSeq instanceof Map && !storeReplaced) {
        for (const [key, seq] of liveStore.touchedFieldSeq) if (seq > sinceRev) state.turnFieldVersions.set(key, nextVer);
      } else {
        for (const key of liveStore.touchedFields || []) state.turnFieldVersions.set(key, nextVer);
      }
    }
    syncedLiveStoreRef = liveStore;
    syncedLiveTouchRevision = currentRev;
    onSyncState?.();
    return true;
  }

  function scheduleSessionPoll() {
    clearTimeout(pollTimer);
    pollTimer = null;
    if (!allowPoll || !activeThreadId() || isDisposed() || !isVisible() || !connected || document.hidden || pageLeaving || isEnded()) return;
    const allowed = paneMode === "subagent" ? subagentsEnabled() : sideThreadsEnabled();
    if (!allowed) return;
    // 与原关联会话保持一致：仅在当前面板可见且在线时每 2 秒只读补齐，隐藏/后台/关闭标签立即停止。
    pollTimer = setTimeout(async () => {
      pollTimer = null;
      if (!allowPoll || !activeThreadId() || isDisposed() || !isVisible() || !connected || document.hidden || pageLeaving || !isScopeValid()) return;
      try { await reloadSessionThread(); } catch {}
      scheduleSessionPoll();
    }, 2000);
  }

  function scheduleSessionReload(delay = 180) {
    if (!activeThreadId() || isDisposed() || !isVisible() || !isScopeValid() || reloadTimer != null) return;
    reloadTimer = setTimeout(() => {
      reloadTimer = null;
      if (activeThreadId() && !isDisposed() && isVisible() && isScopeValid()) void reloadSessionThread().catch(() => {});
    }, delay);
  }

  function abortHistoryRead(reason = "") {
    if (historyController) {
      if (reason && typeof DOMException === "function") historyController.abort(new DOMException(reason, "AbortError"));
      else historyController.abort();
      historyController = null;
    }
    if (historyRequest) historyRequest.latestPending = false;
    state.historyLoading = false;
    state.historyLoadingTurnId = null;
    state.historyLoadingOlder = false;
    onSyncState?.();
  }

  function abortReads(reason = "读取已取消") {
    stopPolling();
    abortHistoryRead(reason);
    historyRequest = null;
    const prevThreadReq = threadRequest;
    threadRequest = null;
    if (prevThreadReq?.controller) {
      if (reason && typeof DOMException === "function") prevThreadReq.controller.abort(new DOMException(reason, "AbortError"));
      else prevThreadReq.controller.abort();
    }
    onSyncState?.();
    onSyncHistoryButtons?.();
  }

  function hasInFlightRead() {
    return Boolean(threadRequest || historyRequest || historyController);
  }

  function handleMissingOrExpired(error, targetThreadId = activeThreadId()) {
    const threadId = targetThreadId || activeThreadId();
    const isExpiredError = effectiveSideMode() && state.thread?.id === threadId && state.thread?.ephemeral !== false
      && (error?.code === 410 || error?.reason === "side_thread_expired");
    if (isExpiredError) {
      dispatchLifecycle({
        type: "SIDE_EXPIRED",
        mode: effectiveSideMode() ? "side" : paneMode,
        threadEphemeral: state.thread?.ephemeral,
        message: error?.message || ""
      }, { threadId });
      return;
    }
    // 经由 THREAD_MISSING 的声明式 effects 统一清空已缓存消息、共享 liveStore 与实时交互态，
    // 确保 history-view 进入 renderPlaceholder 展示错误态与“重新检查”入口，锁定输入区并释放 30 秒 sidePresence 租约。
    dispatchLifecycle({ type: "THREAD_MISSING", message: error?.message || "" }, { threadId });
  }

  async function fetchSessionHistory(older = false, itemsTurnId = null, { expectedEpoch = null } = {}) {
    const threadId = activeThreadId();
    const epoch = activeBindingEpoch();
    if (!threadId || (expectedEpoch != null && expectedEpoch !== epoch)) return;
    if (!isScopeValid() || !isVisible() || document.hidden || threadDeleted(threadId)
        || !canSessionReadHistory(state.lifecycle)) return;
    const generation = foregroundReadGeneration;
    if ((older || itemsTurnId) && state.transcriptChecking) return;
    if (historyRequest?.generation === generation && historyRequest.threadId === threadId && historyRequest.epoch === epoch) {
      if (!older) historyRequest.latestPending = true;
      return historyRequest.promise;
    }
    const request = { threadId, epoch, generation, latestPending: false, promise: null };
    request.promise = Promise.resolve().then(async () => {
      do {
        if (!isScopeValid() || generation !== foregroundReadGeneration || !isVisible()
            || !isBindingCurrent(threadId, epoch) || !canSessionReadHistory(state.lifecycle)) return;
        request.latestPending = false;
        await readSessionHistoryPage(older, itemsTurnId, generation, threadId, epoch);
        older = false;
        itemsTurnId = null;
      } while (request.latestPending && isScopeValid() && isVisible() && generation === foregroundReadGeneration
          && isBindingCurrent(threadId, epoch) && canSessionReadHistory(state.lifecycle));
    });
    historyRequest = request;
    try { await request.promise; }
    finally { if (historyRequest === request) historyRequest = null; }
  }

  async function readSessionHistoryPage(older, itemsTurnId, generation, threadId, epoch) {
    if (!isScopeValid() || !isVisible() || document.hidden || generation !== foregroundReadGeneration
        || !isBindingCurrent(threadId, epoch) || threadDeleted(threadId)
        || !canSessionReadHistory(state.lifecycle)) return;
    onBeforeReadSync?.();
    const itemTurn = itemsTurnId ? state.turns.get(itemsTurnId) : null;
    if ((itemsTurnId && !itemTurn?.itemsNextCursor) || (older && !itemsTurnId && !state.historyCursor)) return;
    state.historyLoading = true;
    const latestPage = !older && !itemsTurnId;
    state.historyLoadingTurnId = itemsTurnId;
    state.historyLoadingOlder = older;
    state.historyLoadingVersion = epoch;
    state.historyAutoFailed = false;
    dispatchLifecycle({ type: "HISTORY_LOADING_START", latestPage });
    onSyncState?.();
    onSyncHistoryButtons?.();
    if (!state.historyInitialized) onRenderMessages?.(true);
    const readVersion = state.messageVersion;
    const checkingCached = state.transcriptChecking && latestPage;
    const mediaReadVersion = setMessageImageReadSequence(messageImageReadSequence + 1);
    const initialIds = new Set(state.turns.keys());
    const controller = new AbortController();
    const historyStartedAt = typeof performance !== "undefined" ? performance.now() : Date.now();
    if (recordDiagnostics) recordDiagnostic("remote.history", { phase: "request" });
    historyController = controller;
    const cursorAnchor = itemTurn?.itemsCursorAnchor || itemTurn?.items?.[0]?.id;
    try {
      const lightInitialPage = latestPage && (antigravityThreadId(threadId) || claudeThreadId(threadId));
      const payload = itemsTurnId ? {
        threadId, turnId: itemsTurnId, itemCursor: itemTurn.itemsNextCursor,
        turnStatus: itemTurn.status, turnStartedAt: itemTurn.startedAt, turnCompletedAt: itemTurn.completedAt
      } : {
        threadId,
        cursor: older ? state.historyCursor : null,
        // AGY 与 Claude 首次加载仅拉取最近 4 轮以大幅缩短首屏延迟，上翻更早消息时继续按默认分页无缝补齐。
        ...(lightInitialPage ? { limit: 4 } : {})
      };
      let result;
      for (let attempt = 0; attempt < 2; attempt++) {
        try {
          result = await api("/api/read/history", payload, undefined, controller.signal);
          break;
        } catch (error) {
          if (attempt || !error?.responseReadFailed || controller.signal.aborted
              || !isScopeValid() || !isBindingCurrent(threadId, epoch) || threadDeleted(threadId)) throw error;
        }
      }
      if (controller.signal.aborted || generation !== foregroundReadGeneration
          || !isScopeValid() || !isBindingCurrent(threadId, epoch) || threadDeleted(threadId)
          || !canSessionReadHistory(state.lifecycle)) return;
      if (!Array.isArray(result?.data)) throw new Error("会话历史返回格式无效");
      if (itemsTurnId && (result.scope !== "items" || result.turnId !== itemsTurnId)) throw new Error("会话消息分页归属无效");
      if (claudeThreadId(threadId)) {
        if (Array.isArray(result.sessionPlan) && (state.turnFieldVersions.get("$session:plan") || 0) <= readVersion) {
          state.sessionPlan = result.sessionPlan;
          state.turnFieldVersions.set("$session:plan", readVersion);
        }
      } else if (state.sessionPlan !== null) {
        state.sessionPlan = null;
      }
      const beforeApply = onBeforeApplyHistoryPage
        ? onBeforeApplyHistoryPage({ result, threadId, latestPage, historyInitialized: state.historyInitialized })
        : null;
      if (beforeApply?.skip) return;
      const wakeEditReceipt = beforeApply?.wakeEditReceipt || null;
      const { order } = applyHistoryPageToState(result, {
        threadId,
        older,
        itemsTurnId,
        latestPage,
        checkingCached,
        readVersion,
        mediaReadVersion,
        initialIds,
        cursorAnchor,
        protectedIds: getProtectedTurnIds?.() || null,
        state,
        onEphemeral: () => {
          if (state.thread?.id === threadId) state.thread = { ...state.thread, ephemeral: true };
          onEphemeral?.({ threadId, result });
        },
        onLatestPageSnapshot: onLatestPageSnapshot ? pageData => onLatestPageSnapshot(pageData, result) : null
      });
      if (!itemsTurnId && Array.isArray(order)) {
        state.knownTurnCount = order.length;
      } else if (latestPage && state.historyCursor == null) {
        state.knownTurnCount = state.turns.size;
      }
      const wasInitialized = state.historyInitialized;
      dispatchLifecycle({ type: "HISTORY_LOADED", latestPage, ephemeral: result.ephemeral === true ? true : undefined });
      if (latestPage) state.latestHistoryReadFailed = false;
      onSyncState?.();
      if (!wasInitialized || older || checkingCached || !itemsTurnId) {
        seedStreamPacerFromTurns(state.turns, streamKeyPrefix);
      }
      onRenderMessages?.(!older);
      if (recordDiagnostics) {
        recordDiagnostic("remote.history", {
          phase: "complete",
          durationMs: (typeof performance !== "undefined" ? performance.now() : Date.now()) - historyStartedAt
        });
      }
      syncLiveStore({ markFresh: latestPage, broadcast: true });
      if (onAfterHistoryPage) {
        onAfterHistoryPage({ result, threadId, latestPage, older, itemsTurnId, wasInitialized, wakeEditReceipt });
      } else if (latestPage && paneMode === "side" && isVisible() && !isActiveThread() && state.thread?.hasUnreadTurn === true) {
        onMarkVisibleRead?.(!wasInitialized);
      }
    } catch (error) {
      if (controller.signal.aborted || generation !== foregroundReadGeneration) return;
      if (recordDiagnostics) {
        recordDiagnostic("remote.history", {
          phase: "failure",
          durationMs: (typeof performance !== "undefined" ? performance.now() : Date.now()) - historyStartedAt,
          errorType: error?.name || "Error",
          reason: Number.isFinite(error?.code) ? "http-error" : "network-error"
        });
      }
      if (controller.signal.aborted || !isScopeValid() || !isBindingCurrent(threadId, epoch)
          || threadDeleted(threadId) || !canSessionReadHistory(state.lifecycle)) return;
      if (onMissingThread) {
        const handledMissing = await onMissingThread(threadId, error);
        if (handledMissing) return;
      } else if (isMissingThreadErrorForSession(error, threadId, effectiveSideMode() ? "side" : paneMode, state.thread)) {
        handleMissingOrExpired(error, threadId);
        return;
      }
      if (latestPage) state.latestHistoryReadFailed = true;
      if (isRecoverySilent?.()) {
        state.historyAutoFailed = false;
        onSyncState?.();
        return;
      }
      state.historyAutoFailed = true;
      const initializedBefore = state.historyInitialized;
      const errMessage = paneMode === "main"
        ? `最新消息加载失败：${error?.message || "读取会话历史失败"}`
        : (error?.message || "读取会话历史失败");
      if (!initializedBefore || latestPage) {
        dispatchLifecycle({ type: "HISTORY_FAILED", latestPage, message: errMessage });
      }
      onSyncState?.();
      if (!initializedBefore || latestPage) onRenderMessages?.(true);
      onHistoryReadFailed?.(threadId, error, { latestPage, itemsTurnId, initialized: initializedBefore });
    } finally {
      if (historyController === controller) {
        historyController = null;
        state.historyLoading = false;
        state.historyLoadingTurnId = null;
        state.historyLoadingOlder = false;
        onSyncState?.();
        onSyncHistoryButtons?.();
      }
    }
  }

  async function reloadSessionThread({
    allowMissingCheck = false,
    skipInitialHistoryIfFresh = false,
    expectedEpoch = null,
    initialSelection = false
  } = {}) {
    const threadId = activeThreadId();
    const epoch = activeBindingEpoch();
    const scope = activeScope();
    if (!threadId || (expectedEpoch != null && expectedEpoch !== epoch)) return;
    const blockedByEnded = (allowMissing = allowMissingCheck) => allowMissing
      ? (isSessionHardEnded(state.lifecycle) || state.thread?.sideThreadClosed === true
        || (state.thread?.ephemeral !== false && (state.thread?.sideThreadExpired === true || state.thread?.sideIdleReleased === true)))
      : isEnded();
    if (!isScopeValid() || !isVisible() || document.hidden || threadDeleted(threadId) || blockedByEnded()) return;
    const generation = foregroundReadGeneration;
    if (threadRequest?.generation === generation && threadRequest.threadId === threadId
        && threadRequest.epoch === epoch && threadRequest.scope === scope) {
      threadRequest.again = true;
      threadRequest.nextAllowMissingCheck = threadRequest.nextAllowMissingCheck || allowMissingCheck;
      if (allowMissingCheck) threadRequest.allowMissingCheck = true;
      return threadRequest.promise;
    }
    const request = {
      threadId,
      epoch,
      scope,
      generation,
      controller: new AbortController(),
      again: false,
      allowMissingCheck,
      nextAllowMissingCheck: false,
      skipInitialHistoryIfFresh,
      initialSelection,
      promise: null
    };
    const isCurrent = () => isScopeValid() && !request.controller.signal.aborted
      && generation === foregroundReadGeneration && isBindingCurrent(threadId, epoch)
      && scope === activeScope() && !threadDeleted(threadId)
      && !blockedByEnded(request.allowMissingCheck);
    request.promise = (async () => {
      let firstRun = true;
      do {
        if (!firstRun) {
          request.allowMissingCheck = request.nextAllowMissingCheck;
          request.nextAllowMissingCheck = false;
          request.skipInitialHistoryIfFresh = false;
          request.initialSelection = false;
        }
        firstRun = false;
        if (!isCurrent()) return;
        request.again = false;
        onBeforeReadSync?.();
        const readVer = ++state.threadReadVersion;
        const usageVer = state.tokenUsageVersion;
        const runtimeVer = state.statusVersion;
        const goalVer = state.goalVersion;
        const queueVer = state.queueVersion;
        const compactionVer = compactionVersion;
        const questionVer = state.questionVersion;
        const fastVer = state.fastModeVersion;
        const transcriptReadVer = state.messageVersion;
        const requestsReadVersion = blockingRequestState(threadId).generation;
        onSyncState?.();
        const useLiveFreshSkip = request.skipInitialHistoryIfFresh && state.historyInitialized && !state.transcriptChecking;
        // 缺失重查期间先等待 /api/read/thread 确认会话有效，再启动历史读取，
        // 防止并行 /api/read/history 抢先 200 写回 turns/liveStore 或在 /api/read/thread 报 500 时破坏缺失占位。
        // 命中 liveFresh 缓存切会话时先发 /api/read/thread 核对 historyFingerprint，一致则免发 /api/read/history。
        let historyRead = useLiveFreshSkip
          ? Promise.resolve()
          : (!canSessionReadHistory(state.lifecycle) ? null : fetchSessionHistory(false, null, { expectedEpoch: epoch }));
        let latest;
        try {
          ({ thread: latest } = await api("/api/read/thread", { threadId }, undefined, request.controller.signal));
        } catch (error) {
          if (!isCurrent() || readVer !== state.threadReadVersion) return;
          if (onMissingThread) {
            const handledMissing = await onMissingThread(threadId, error, {
              awaitHistory: async () => {
                if (historyRead) {
                  abortHistoryRead();
                  await historyRead.catch(() => {});
                }
              },
              isStillCurrent: () => isCurrent() && readVer === state.threadReadVersion
            });
            if (handledMissing) return;
          } else if (isMissingThreadErrorForSession(error, threadId, effectiveSideMode() ? "side" : paneMode, state.thread)) {
            if (request.again && request.nextAllowMissingCheck) continue;
            if (historyRead) {
              abortHistoryRead();
              await historyRead.catch(() => {});
            }
            if (!isCurrent() || readVer !== state.threadReadVersion) return;
            if (request.again && request.nextAllowMissingCheck) continue;
            handleMissingOrExpired(error, threadId);
            return;
          }
          if (onThreadReadError?.(threadId, error, { epoch, initialSelection: request.initialSelection }) === true) {
            if (request.again && isCurrent()) continue;
            return;
          }
          if (request.again && isCurrent()) continue;
          throw error;
        }
        if (!isCurrent() || readVer !== state.threadReadVersion) return;
        if (request.again && request.nextAllowMissingCheck) continue;
        onBeforeReadSync?.();
        if (questionVer !== state.questionVersion && !Array.isArray(state.notifiedQuestions)) {
          request.again = true;
          continue;
        }
        if (!latest || latest.id !== threadId) {
          if (paneMode === "main") throw new Error("会话返回内容与当前会话不一致");
          return;
        }
        const readSnapshot = {
          readVer,
          usageVer,
          runtimeVer,
          goalVer,
          queueVer,
          compactionVer,
          questionVer,
          fastVer,
          transcriptReadVer,
          requestsReadVersion,
          usageChanged: usageVer !== state.tokenUsageVersion,
          runtimeChanged: runtimeVer !== state.statusVersion,
          goalChanged: goalVer !== state.goalVersion,
          queueChanged: queueVer !== state.queueVersion,
          fastChanged: fastVer !== state.fastModeVersion,
          questionChanged: questionVer !== state.questionVersion
        };
        reconcileThreadReadSnapshot(latest, state.thread, {
          usageChanged: readSnapshot.usageChanged,
          notifiedTokenUsage: state.notifiedTokenUsage,
          runtimeChanged: readSnapshot.runtimeChanged,
          notifiedStatus: state.notifiedStatus,
          notifiedPassiveTurnId: state.notifiedPassiveTurnId,
          notifiedPassiveStartedAtMs: state.notifiedPassiveStartedAtMs,
          goalChanged: readSnapshot.goalChanged,
          notifiedGoal: state.notifiedGoal,
          // 宿主提供 onReconcileThread 时须先用服务端原始 latest 执行 applyQueueRead 核对版本号，
          // 防止旧 SSE 队列提前覆写更高 queueRevision 导致排队消息永久丢失。
          queueChanged: !onReconcileThread && readSnapshot.queueChanged,
          notifiedQueue: state.notifiedQueue,
          notifiedQueueEdits: state.notifiedQueueEdits,
          notifiedQueueRevision: state.notifiedQueueRevision ?? null,
          fastChanged: readSnapshot.fastChanged,
          notifiedFastMode: state.notifiedFastMode
        });
        if (onReconcileThread) {
          const reconciled = onReconcileThread(latest, state.thread, readSnapshot);
          if (reconciled && typeof reconciled === "object") latest = reconciled;
        }
        if (compactionVer === compactionVersion) reconcileCompaction(threadId, latest.compaction);
        else latest.compaction = normalizeCompaction(currentCompaction(threadId));
        if (Array.isArray(latest.transcriptEvents)) {
          replaceTranscriptEvents(latest.transcriptEvents, transcriptReadVer, {
            targetMap: state.transcriptEvents,
            versionsMap: state.itemVersions
          });
        }
        mergeBlockingRequestsRead(threadId, latest, requestsReadVersion);
        if (readSnapshot.questionChanged && Array.isArray(state.notifiedQuestions)) {
          replaceAsyncQuestions(latest, state.notifiedQuestions);
          syncAsyncQuestionsInBlockingState(threadId, state.notifiedQuestions);
        }
        state.thread = latest;
        const { historyPromise: lifecycleHistoryRead } = dispatchLifecycle(
          { type: "THREAD_LOADED", thread: latest, requestId: readVer },
          { threadId, epoch }
        );
        if (lifecycleHistoryRead && !historyRead) historyRead = lifecycleHistoryRead;
        if (latest.sideThreadClosed === true && paneMode !== "main") {
          if (!historyRead) void fetchSessionHistory(false, null, { expectedEpoch: epoch });
          return;
        }
        onSyncSubagentMetaBar?.();
        onThreadLoaded?.(latest);
        onThreadReadCommitted?.(latest, {
          threadId,
          epoch,
          readVer,
          initialSelection: request.initialSelection,
          liveFresh: useLiveFreshSkip,
          readSnapshot
        });
        onSyncTabState?.();
        onSyncPresence?.();
        if (useLiveFreshSkip) {
          const currentLive = scope ? getLiveThreadStore(scope, threadId) : null;
          if (currentLive) currentLive.thread = latest;
          const liveIds = currentLive?.turns ? [...currentLive.turns.keys()] : [];
          const lastLiveId = liveIds.at(-1) || null;
          const currentRealIds = [...state.turns.keys()].filter(turnId => !turnId.startsWith("remote-confirmed-turn:"));
          const lastLiveIndex = lastLiveId ? currentRealIds.indexOf(lastLiveId) : -1;
          const addedTurns = lastLiveIndex >= 0
            ? currentRealIds.slice(lastLiveIndex + 1).length
            : (currentLive ? currentRealIds.filter(turnId => !currentLive.turns?.has(turnId)).length : 0);
          const effectiveStore = currentLive ? {
            ...currentLive,
            turns: state.turns,
            knownTurnCount: Number.isInteger(currentLive.knownTurnCount)
              ? currentLive.knownTurnCount + addedTurns : currentLive.knownTurnCount
          } : null;
          const matched = liveThreadMatchesFingerprint(effectiveStore, latest);
          if (matched !== true || currentLive?.syncState !== "live") {
            // 补拉前必须开启 transcriptChecking 并中止在途上翻旧页请求，
            // 确保历史合并清理断层旧缓存并重设 nextCursor，不被过期分页结果覆盖。
            dispatchLifecycle({ type: "MARK_STALE" });
            if (state.historyLoadingOlder || state.historyLoadingTurnId != null) abortHistoryRead();
            historyRead = fetchSessionHistory(false, null, { expectedEpoch: epoch });
          }
        } else if (!historyRead) {
          historyRead = fetchSessionHistory(false, null, { expectedEpoch: epoch });
        }
        await historyRead;
        if (!isCurrent()) return;
        syncLiveStore({ broadcast: true });
        if (onAfterThreadAndHistory) {
          onAfterThreadAndHistory(latest, { threadId, epoch, readVer, isCurrent });
        } else if (isCurrent() && isVisible() && !document.hidden && writableMode
            && state.historyInitialized && !state.historyError && !state.transcriptChecking
            && !isActiveThread()) {
          // 仅在存在未读且属于首次打开/切入标签，或用户贴底阅读时提交已读；
          // 禁止常规 2 秒轮询无条件刷 POST /api/action/markRead 或消除上翻历史后的新未读提示。
          if (state.thread?.hasUnreadTurn === true) {
            const explicitOpen = pendingOpenRead;
            pendingOpenRead = false;
            if (explicitOpen || state.followMessages) {
              onMarkVisibleRead?.(explicitOpen);
            }
          } else {
            pendingOpenRead = false;
          }
        }
      } while (request.again && isCurrent());
    })();
    threadRequest = request;
    try { await request.promise; }
    finally { if (threadRequest === request) threadRequest = null; }
  }

  function handleEvent(event, rawParams, { nativeError = null } = {}) {
    const threadId = activeThreadId();
    if (!threadId || !isScopeValid() || !canSessionAcceptEvents(state.lifecycle)) return;
    const params = rawParams && typeof rawParams === "object" ? rawParams : (event?.params || {});
    const method = event?.method || "";
    if (method === "remote/sidebarChanged" && typeof params.title === "string") {
      const next = mergeThreadMetaEvent(state.thread, method, params);
      if (next !== state.thread) {
        state.thread = next;
        onSyncState?.();
        syncLiveStore({ broadcast: true });
        onSyncTabState?.(true);
      }
      return;
    }
    if (method === "remote/sideIdleReleased") {
      if (state.thread?.id === threadId) {
        dispatchLifecycle({
          type: "SIDE_IDLE_RELEASED",
          mode: effectiveSideMode() ? "side" : paneMode,
          threadEphemeral: state.thread?.ephemeral,
          paramEphemeral: params?.ephemeral
        }, { threadId, params });
      }
      return;
    }
    if (method === "thread/status/changed") {
      state.statusVersion++;
      state.notifiedStatus = params.status;
      if (Object.hasOwn(params, "passiveActiveTurnId")) {
        state.notifiedPassiveTurnId = typeof params.passiveActiveTurnId === "string" && params.passiveActiveTurnId
          ? params.passiveActiveTurnId : null;
        state.notifiedPassiveStartedAtMs = Number.isFinite(params.passiveStartedAtMs) ? params.passiveStartedAtMs : null;
      }
    } else if (method === "thread/tokenUsage/updated") {
      state.tokenUsageVersion++;
      state.notifiedTokenUsage = params.tokenUsage;
    } else if (method === "thread/goal/updated" || method === "thread/goal/cleared") {
      state.goalVersion++;
      state.notifiedGoal = method === "thread/goal/updated" ? params.goal : null;
    } else if (method === "turn/started" || method === "turn/completed") {
      if (method === "turn/started") clearThreadInlineError(threadId);
      state.statusVersion++;
      state.notifiedStatus = { type: method === "turn/started" ? "active" : "idle" };
      state.notifiedPassiveTurnId = null;
      state.notifiedPassiveStartedAtMs = null;
    } else if (method === "thread/settings/updated" && typeof params.fastMode === "boolean") {
      state.fastModeVersion++;
      state.notifiedFastMode = params.fastMode;
    } else if (nativeError?.terminal) {
      clearThreadInlineError(threadId);
      state.statusVersion++;
      state.notifiedStatus = { type: "idle" };
      state.notifiedPassiveTurnId = null;
      state.notifiedPassiveStartedAtMs = null;
    }

    // 实时数据已由 events.js 先行经 live-ingest.js 写入共享 liveStore；
    // 面板直接同步最新数据指针，并对未被 liveStore 写入的元数据更新执行单源归并并向同会话兄弟面板广播。
    const synced = pullStateFromLiveStore();
    if (state.thread?.id === threadId) {
      const prevThread = state.thread;
      const shouldApplyMeta = !synced || method === "thread/name/updated";
      if (shouldApplyMeta) {
        const nextThread = mergeThreadMetaEvent(prevThread, method, params, { nativeError });
        if (nextThread !== prevThread) {
          state.thread = nextThread;
          onSyncState?.();
          syncLiveStore({ broadcast: true });
        }
      }
    }

    onSyncTabState?.();
    onSyncPresence?.();
    if (writableMode && isVisible() && !document.hidden && method === "turn/completed") {
      onMarkVisibleRead?.(false);
    }

    if (!isVisible()) {
      state.pendingRenderDirty = true;
      return;
    }

    if (method === "turn/completed" || method === "turn/started" || method === "thread/status/changed" || nativeError?.terminal) {
      if (method === "turn/completed" || nativeError?.terminal) flushStreamPacer(streamKeyPrefix);
      onUpdateComposer?.();
      onRenderGoalStatus?.();
      onSyncSubagentMetaBar?.();
      onScheduleMessages?.();
      return;
    }
    if (method === "thread/tokenUsage/updated") {
      onUpdateContextUsage?.();
      return;
    }
    if (method === "thread/goal/updated" || method === "thread/goal/cleared") {
      onRenderGoalStatus?.();
      return;
    }
    if (method === "thread/settings/updated") {
      onUpdateComposer?.();
      onSyncSubagentMetaBar?.();
      scheduleSessionReload(150);
      return;
    }
    if (method === "thread/name/updated" || method === "thread/readState/updated" || method === "thread/readState/changed") {
      onSyncTabState?.(true);
      return;
    }
    if (method === "item/agentMessage/delta" || method === "item/reasoning/summaryTextDelta"
        || method === "item/reasoning/textDelta" || method === "item/commandExecution/outputDelta"
        || method === "item/plan/delta") {
      const turnId = params.turnId || params.turn?.id;
      const turn = turnId ? state.turns.get(turnId) : null;
      const item = turn?.items?.find(entry => entry.id === params.itemId) || null;
      if (turnId && item) {
        onStreamItemUpdate?.(turnId, item);
        return;
      }
    }
    onScheduleMessages?.();
  }

  function handleRequestsChanged(event, params, detail) {
    const threadId = activeThreadId();
    if (!threadId || !isScopeValid() || !canSessionAcceptEvents(state.lifecycle)) return;
    if (!pullStateFromLiveStore() && state.thread?.id === threadId) {
      const nextThread = { ...state.thread };
      syncAuthoritativeRequests(nextThread, threadId);
      state.thread = nextThread;
      onSyncState?.();
    }
    onSyncTabState?.();
    const needsReload = !detail?.snapshot && !(event?.method === "serverRequest/resolved" && detail?.resolved);
    if (isVisible()) {
      onRequestsChanged?.(event, params, detail);
      onScheduleMessages?.();
      if (needsReload) scheduleSessionReload(120);
    } else {
      state.pendingRenderDirty = true;
    }
  }

  function handleAsyncQuestionsChanged(params) {
    const threadId = activeThreadId();
    if (!threadId || !isScopeValid() || !canSessionAcceptEvents(state.lifecycle)) return;
    state.questionVersion++;
    state.notifiedQuestions = Array.isArray(params?.requests) ? params.requests : null;
    if (Array.isArray(state.notifiedQuestions)) {
      syncAsyncQuestionsInBlockingState(threadId, state.notifiedQuestions);
    }
    if (!pullStateFromLiveStore() && state.thread?.id === threadId) {
      const nextThread = { ...state.thread };
      syncAuthoritativeRequests(nextThread, threadId);
      state.thread = nextThread;
      onSyncState?.();
    }
    onSyncTabState?.();
    if (isVisible()) {
      onAsyncQuestionsChanged?.(params);
      onScheduleMessages?.();
    } else {
      state.pendingRenderDirty = true;
    }
  }

  function handleQueueChanged(params) {
    const threadId = activeThreadId();
    if (!threadId || !isScopeValid() || !canSessionAcceptEvents(state.lifecycle)) return;
    state.queueVersion++;
    if (Array.isArray(params?.queuedMessages)) {
      state.notifiedQueue = params.queuedMessages;
      if (Array.isArray(params.queuedEdits)) state.notifiedQueueEdits = params.queuedEdits;
      if (Number.isSafeInteger(params.queueRevision)) state.notifiedQueueRevision = params.queueRevision;
    }
    pullStateFromLiveStore();
    onSyncTabState?.();
    if (isVisible()) {
      onRenderQueueArea?.();
      onScheduleMessages?.();
    } else {
      state.pendingRenderDirty = true;
    }
  }

  function handleScheduledMessagesChanged(params) {
    if (!activeThreadId() || !isScopeValid() || !canSessionAcceptEvents(state.lifecycle)) return;
    state.thread = mergeThreadMetaEvent(state.thread, "remote/scheduledMessagesChanged", params);
    onSyncState?.();
    onSyncTabState?.(true);
    if (isVisible()) onScheduledMessagesChanged?.(params);
  }

  function onSiblingStoreUpdate() {
    if (isDisposed() || !isScopeValid() || !canSessionAcceptEvents(state.lifecycle)) return;
    if (!pullStateFromLiveStore()) return;
    if (isSessionHardEnded(state.lifecycle)) {
      stopPolling();
      abortHistoryRead();
      if (typeof onReleasePresence === "function") onReleasePresence();
      else onSyncPresence?.(true);
    }
    onSyncTabState?.();
    onSyncSubagentMetaBar?.();
    if (isVisible()) {
      onUpdateComposer?.();
      onScheduleMessages?.();
    } else {
      state.pendingRenderDirty = true;
    }
  }

  function bindSiblingSubscription(threadId) {
    unsubscribeSibling();
    unsubscribeSibling = () => {};
    const scope = activeScope();
    if (!scope || !threadId) return;
    // 订阅同会话其他面板（主会话/侧边标签/子智能体）向 liveStore 发布的权威快照更新，实现多面板同会话实时同步。
    unsubscribeSibling = subscribeSessionStore(scope, threadId, paneId, onSiblingStoreUpdate);
  }

  function rebindThread(nextThreadId) {
    syncedLiveStoreRef = null;
    syncedLiveTouchRevision = 0;
    abortReads("切换会话");
    bindSiblingSubscription(nextThreadId);
  }

  bindSiblingSubscription(activeThreadId());

  function dispose() {
    unsubscribeSibling();
    unsubscribeSibling = () => {};
    abortReads("面板销毁");
  }

  return {
    dispatchLifecycle,
    getLastExecutedEffects: () => [...lastExecutedEffects],
    isEnded,
    stopPolling,
    maybeCheckPendingCompaction,
    syncLiveStore,
    hydrateFromLiveStore,
    pullStateFromLiveStore,
    schedulePoll: scheduleSessionPoll,
    scheduleReload: scheduleSessionReload,
    loadHistory: fetchSessionHistory,
    reloadThread: reloadSessionThread,
    rebindThread,
    abortReads,
    hasInFlightRead,
    handleMissingOrExpired,
    handleEvent,
    handleRequestsChanged,
    handleAsyncQuestionsChanged,
    handleQueueChanged,
    handleScheduledMessagesChanged,
    setPendingOpenRead: value => { pendingOpenRead = value === true; },
    dispose
  };
}
