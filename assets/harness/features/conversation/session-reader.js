// 多实例会话面板数据与读取控制器（SessionReader）：
// 承载主会话（main）、侧边会话（side）与只读子智能体（subagent）的会话详情读取、历史分页、
// 单源 live-store 同步与兄弟面板广播；历史页合并统一调用 history.js 导出的 applyHistoryPageToState。

import { recordDiagnostic } from "../../diagnostics.js";
import { isMarkdownRendererReady, waitForMarkdownRenderer } from "../../markdown.js";
import { connected, pageLeaving, session } from "../../core/state.js";
import { api } from "../api.js";
import { mergeBlockingRequestsRead, syncAsyncQuestionsInBlockingState } from "../approval-requests.js";
import { blockingRequestState, replaceAsyncQuestions, replaceBlockingRequests } from "../approval-state.js";
import { messageImageReadSequence, setMessageImageReadSequence } from "../messages/media-state.js";
import { confirmedSendDisplayFor, reconcileSentMessageDisplays } from "../queue/sent-display.js";
import { queueSnapshotRemovedMessage } from "../queue/state.js";
import { antigravityThreadId, backendConnected, claudeThreadId, panePollingEnabled, privateInputScope } from "../session/capabilities.js";
import { foregroundReadGeneration } from "../session/connection-state.js";
import { rememberThreadDisplay } from "../session/thread-display.js";
import { threadDeleted } from "../sidebar/deletion-state.js";
import {
  checkPendingCompactionReceipt, compactionVersion, currentCompaction, normalizeCompaction, reconcileCompaction
} from "./compaction.js";
import { clearThreadInlineError, legacySentDisplayTurn, visibleMessageAnchor } from "./history-state.js";
import { applyHistoryPageToState } from "./history.js";
import {
  cloneTurnsMap, getLiveThreadStore, liveThreadMatchesFingerprint, putLiveThreadStore, removeLiveThreadStore
} from "./live-store.js";
import {
  applySideIdleReleasedToThread, canSessionAcceptEvents, canSessionReadHistory,
  evaluateQueueSnapshot, hasRicherQueueAttachments, hasRicherQueueEditAttachments,
  isMissingThreadErrorForSession, isQueueMessageUnconfirmed, isSessionEnded, isSessionExpired,
  isSessionHardEnded, isVersionedQueueSnapshot, mergeThreadMetaEvent, publishSessionStoreUpdate,
  reconcileThreadReadSnapshot, reduceSessionLifecycle, resolveAvailabilityFromThread,
  sameVisibleQueueEdits, sameVisibleQueueMessages, stripLiveThreadFields, subscribeSessionStore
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
  onBeforeApplyHistoryPage = null,
  onBeforeRenderHistoryPage = null,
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
  onEventApplied = null,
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
  onQueueSnapshotApplied = null,
  onQueueRemovedReload = null,
  onQueueReloadError = null,
  onRequestsChanged,
  onAsyncQuestionsChanged,
  onScheduledMessagesChanged,
  onMarkVisibleRead
}) {
  let historyController = null;
  let historyRequest = null;
  let threadRequest = null;
  let queueRequest = null;
  let pollTimer = null;
  let reloadTimer = null;
  let reloadSkipHistoryIfFresh = false;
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
          break;
        case "removeLiveStore":
          if (scope && targetThreadId) removeLiveThreadStore(scope, targetThreadId);
          break;
        case "stripLiveFields":
          if (state.thread?.id === targetThreadId) {
            state.thread = stripLiveThreadFields(state.thread);
          }
          break;
        case "markThreadExpired":
          if (state.thread?.id === targetThreadId) {
            state.thread = {
              ...state.thread,
              readOnly: true,
              sideThreadExpired: true,
              sideThreadClosed: false,
              status: { type: "idle" },
              hasUnreadTurn: false,
              requests: [],
              priority: null,
              passiveActiveTurnId: null,
              passiveStartedAtMs: null
            };
          }
          break;
        case "markThreadNotLoaded":
          if (state.thread?.id === targetThreadId) {
            state.thread = applySideIdleReleasedToThread(state.thread, context.params || { ephemeral: false }, false).nextThread;
          }
          break;
        case "markThreadIdleReleased":
          if (state.thread?.id === targetThreadId) {
            state.thread = applySideIdleReleasedToThread(state.thread, context.params || { ephemeral: true }, true).nextThread;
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
          if (isVisible() && isPaneOnline() && !document.hidden) scheduleSessionReload(180);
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
    if (context.skipEffects === true) {
      return { effects: result.effects, historyPromise: null };
    }
    return executeLifecycleEffects(result.effects, context);
  }

  function isPaneOnline() {
    if (paneMode === "main") return connected;
    if (typeof backendConnected !== "function") return connected;
    const threadId = activeThreadId();
    return backendConnected(state.thread || (threadId ? { id: threadId } : null));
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
    reloadSkipHistoryIfFresh = false;
  }

  function maybeCheckPendingCompaction() {
    const threadId = activeThreadId();
    if (!threadId || !writableMode || isDisposed() || !isVisible() || !isPaneOnline() || document.hidden || pageLeaving || isEnded()) return;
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

  function syncLiveWatermark(liveStore) {
    syncedLiveStoreRef = liveStore || null;
    syncedLiveTouchRevision = liveStore?.touchRevision || 0;
  }

  function syncLiveStore({
    markFresh = false,
    broadcast = false,
    resetTouches = false,
    touchTurns = null,
    touchItems = null,
    touchFields = null
  } = {}) {
    const threadId = activeThreadId();
    const scope = activeScope();
    // 离页挂起（suspendPage 先置 pageLeaving=true）仍须将最后阅读锚点落盘到本地内存 liveStore，
    // 因此仅校验未销毁、未永久删除且属于当前授权，不因 pageLeaving 短路跳过，也绝不把已删会话写回 liveStore。
    if (!threadId || isDisposed() || !scope || privateInputScope(session) !== scope
        || threadDeleted(threadId) || state.threadMissing || state.thread?.sideThreadClosed) return;
    if (!state.historyInitialized && !state.turns.size) return;
    const messagesEl = getMessagesEl?.();
    const anchor = !state.followMessages && isVisible() && messagesEl?.isConnected ? visibleMessageAnchor(messagesEl) : null;
    const canMarkFresh = markFresh && isPaneOnline() && !state.transcriptChecking && !state.latestHistoryReadFailed
      && !(state.partialItems?.size > 0) && historyRequest?.latestPending !== true && reloadTimer == null;
    const saved = putLiveThreadStore(scope, threadId, {
      thread: state.thread?.id === threadId ? state.thread : null,
      turns: cloneTurnsMap(state.turns),
      transcriptEvents: state.transcriptEvents,
      historyCursor: state.historyCursor,
      sessionPlan: state.sessionPlan,
      claudeOrder: Array.isArray(state.claudeOrder) ? [...state.claudeOrder] : undefined,
      queueSnapshotVersion: state.queueSnapshotVersion ? { ...state.queueSnapshotVersion } : null,
      retiredQueueEpochs: new Set(state.retiredQueueEpochs || []),
      partialItems: state.partialItems,
      followMessages: state.followMessages,
      scrollTop: messagesEl?.scrollTop || state.historyScrollTop || 0,
      anchor: anchor?.key ? { key: anchor.key, offset: anchor.offset } : null,
      active: isActiveThread(),
      knownTurnCount: state.knownTurnCount,
      sideHistoryVersion: state.sideHistoryVersion,
      relatedView: state.relatedView ?? undefined,
      ephemeral: state.thread?.ephemeral,
      syncState: canMarkFresh ? "live" : undefined,
      markFresh: canMarkFresh
    }, { protectedThreadId: threadId, resetTouches, touchTurns, touchItems, touchFields });
    if (saved) syncLiveWatermark(saved);
    if (broadcast) publishSessionStoreUpdate(scope, threadId, paneId, canMarkFresh ? "fresh" : "sync");
  }

  // 当面板动作更新 thread 元数据（排队/目标/权限/问答/压缩/定时/统计/已读）时同步 liveStore：
  // 若该线程已有 liveStore 且调用方提供了局部 patch，仅做字段级增量合并，避免全量克隆 turns
  // 或多面板循环中滞后面板用整份旧 thread 覆写主面板刚提交的字段。
  function mirrorThreadMetaToLiveStore(patch = null, { broadcast = true, syncQueue = false } = {}) {
    if (patch && typeof patch === "object" && !Array.isArray(patch)
        && (Object.hasOwn(patch, "broadcast") || Object.hasOwn(patch, "syncQueue"))
        && Object.keys(patch).every(k => k === "broadcast" || k === "syncQueue")) {
      broadcast = patch.broadcast !== false;
      syncQueue = patch.syncQueue === true;
      patch = null;
    }
    const threadId = activeThreadId();
    const scope = activeScope();
    if (!threadId || isDisposed() || !scope || privateInputScope(session) !== scope
        || threadDeleted(threadId) || state.threadMissing || state.thread?.sideThreadClosed) return;
    const liveStore = getLiveThreadStore(scope, threadId);
    if (liveStore && state.thread?.id === threadId) {
      if (patch && typeof patch === "object") {
        liveStore.thread = liveStore.thread?.id === threadId
          ? { ...liveStore.thread, ...patch }
          : { ...state.thread, ...patch };
      } else {
        liveStore.thread = liveStore.thread?.id === threadId
          ? { ...liveStore.thread, ...state.thread }
          : { ...state.thread };
      }
      if (syncQueue) {
        if (!(liveStore.retiredQueueEpochs instanceof Set)) liveStore.retiredQueueEpochs = new Set();
        for (const epoch of state.retiredQueueEpochs || []) liveStore.retiredQueueEpochs.add(epoch);
        const existingVer = isVersionedQueueSnapshot(liveStore.queueSnapshotVersion)
          ? liveStore.queueSnapshotVersion : null;
        if (state.queueSnapshotVersion) {
          const queueEval = evaluateQueueSnapshot({
            currentVersion: existingVer,
            retiredEpochs: liveStore.retiredQueueEpochs,
            snapshot: state.queueSnapshotVersion,
            authoritative: true
          });
          if (queueEval.decision === "apply") {
            if (queueEval.retireEpoch) liveStore.retiredQueueEpochs.add(queueEval.retireEpoch);
            liveStore.queueSnapshotVersion = queueEval.nextVersion;
          }
        }
      }
      if (broadcast) publishSessionStoreUpdate(scope, threadId, paneId, "meta");
      return;
    }
    if (state.historyInitialized || state.turns.size > 0) {
      syncLiveStore({ broadcast });
    }
  }

  function ensureRetiredQueueEpochs() {
    if (!(state.retiredQueueEpochs instanceof Set)) state.retiredQueueEpochs = new Set();
    return state.retiredQueueEpochs;
  }

  function syncQueueVersionFromStore(liveStore, { replace = false } = {}) {
    const retired = ensureRetiredQueueEpochs();
    if (replace) {
      retired.clear();
      for (const epoch of liveStore?.retiredQueueEpochs || []) retired.add(epoch);
      state.queueSnapshotVersion = liveStore?.queueSnapshotVersion
        ? { ...liveStore.queueSnapshotVersion }
        : (isVersionedQueueSnapshot(state.thread)
          ? { queueEpoch: state.thread.queueEpoch, queueRevision: state.thread.queueRevision }
          : null);
      state.notifiedQueueRevision = state.queueSnapshotVersion?.queueRevision ?? null;
      if (Array.isArray(liveStore?.thread?.queuedMessages)) {
        state.notifiedQueue = liveStore.thread.queuedMessages;
      }
      if (Array.isArray(liveStore?.thread?.queuedEdits)) {
        state.notifiedQueueEdits = liveStore.thread.queuedEdits;
      }
      return { adoptQueue: true };
    }
    for (const epoch of liveStore?.retiredQueueEpochs || []) retired.add(epoch);
    const candidate = liveStore?.queueSnapshotVersion
      || (isVersionedQueueSnapshot(liveStore?.thread)
        ? { queueEpoch: liveStore.thread.queueEpoch, queueRevision: liveStore.thread.queueRevision }
        : null);
    if (candidate) {
      const evaluation = evaluateQueueSnapshot({
        currentVersion: state.queueSnapshotVersion,
        retiredEpochs: retired,
        snapshot: candidate,
        authoritative: true
      });
      if (evaluation.decision === "apply") {
        if (evaluation.retireEpoch) retired.add(evaluation.retireEpoch);
        state.queueSnapshotVersion = evaluation.nextVersion;
        state.notifiedQueueRevision = evaluation.nextVersion?.queueRevision ?? null;
        if (Array.isArray(liveStore?.thread?.queuedMessages)) {
          state.notifiedQueue = liveStore.thread.queuedMessages;
        }
        if (Array.isArray(liveStore?.thread?.queuedEdits)) {
          state.notifiedQueueEdits = liveStore.thread.queuedEdits;
        }
        state.queueVersion += 1;
        return { adoptQueue: true };
      }
      // liveStore 版本与面板一致时允许透传；若 liveStore 滞后于面板（更旧版本或已作废 epoch），不得倒灌旧队列。
      const sameVersion = state.queueSnapshotVersion
        && candidate.queueEpoch === state.queueSnapshotVersion.queueEpoch
        && candidate.queueRevision === state.queueSnapshotVersion.queueRevision;
      return { adoptQueue: Boolean(sameVersion) };
    }
    // 已有版本后，无版本的 liveStore 不得倒灌覆写面板当前队列。
    if (state.queueSnapshotVersion) {
      return { adoptQueue: false };
    }
    if (Array.isArray(liveStore?.thread?.queuedMessages)
        && liveStore.thread.queuedMessages !== state.thread?.queuedMessages) {
      state.notifiedQueue = liveStore.thread.queuedMessages;
      if (Array.isArray(liveStore?.thread?.queuedEdits)) {
        state.notifiedQueueEdits = liveStore.thread.queuedEdits;
      }
      state.queueVersion += 1;
    }
    return { adoptQueue: true };
  }

  function hydrateFromLiveStore() {
    const threadId = activeThreadId();
    const scope = activeScope();
    if (!threadId || !scope || !isScopeValid()) return false;
    const liveStore = getLiveThreadStore(scope, threadId, { touch: true });
    if (!liveStore?.hydrated) return false;
    if (effectiveSideMode() && liveStore.sideHistoryVersion !== 1) return false;
    state.turns = cloneTurnsMap(liveStore.turns, turn => !legacySentDisplayTurn(turn));
    if (liveStore.thread?.id === threadId) {
      const nextThread = { ...liveStore.thread };
      syncAuthoritativeRequests(nextThread, threadId);
      state.thread = nextThread;
    }
    syncQueueVersionFromStore(liveStore, { replace: true });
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
      for (const key of liveStore.touchedFields || []) {
        state.turnFieldVersions.set(key, nextVer);
        if (key === "$session:claudeOrder") state.claudeOrderVersion = nextVer;
      }
    }
    state.historyCursor = liveStore.historyCursor ?? null;
    state.knownTurnCount = liveStore.knownTurnCount ?? null;
    state.sideHistoryVersion = liveStore.sideHistoryVersion ?? null;
    state.followMessages = liveStore.followMessages !== false;
    state.historyScrollTop = liveStore.scrollTop || 0;
    dispatchLifecycle({ type: "HYDRATE_LIVE", thread: state.thread, syncState: liveStore.syncState });
    seedStreamPacerFromTurns(state.turns, streamKeyPrefix);
    return true;
  }

  // 所有面板（主会话/侧边/子智能体）统一从同一权威 liveStore 同步最新数据，
  // 彻底消除“主会话选中时拷贝主全局、切走后切换数据源”的双源交接窗口。
  function pullStateFromLiveStore({ fromLiveEvent = false, reason = "" } = {}) {
    const threadId = activeThreadId();
    const scope = activeScope();
    if (!threadId || !scope || !isScopeValid() || state.threadMissing || state.threadMissingChecking) return false;
    const liveStore = getLiveThreadStore(scope, threadId);
    const allowMetaOnly = reason === "meta";
    if (!liveStore || (!liveStore.hydrated && !fromLiveEvent && !allowMetaOnly)) return false;
    if (liveStore.hydrated && effectiveSideMode() && liveStore.sideHistoryVersion !== 1) return false;
    const prevThread = state.thread?.id === threadId ? state.thread : null;
    const queueSync = syncQueueVersionFromStore(liveStore, { replace: false });
    if (liveStore.thread?.id === threadId) {
      const nextThread = { ...liveStore.thread };
      if (!queueSync.adoptQueue && prevThread) {
        if (Array.isArray(prevThread.queuedMessages)) nextThread.queuedMessages = prevThread.queuedMessages;
        if (Array.isArray(prevThread.queuedEdits)) nextThread.queuedEdits = prevThread.queuedEdits;
        if (state.queueSnapshotVersion) {
          nextThread.queueEpoch = state.queueSnapshotVersion.queueEpoch;
          nextThread.queueRevision = state.queueSnapshotVersion.queueRevision;
        }
      }
      syncAuthoritativeRequests(nextThread, threadId);
      if (prevThread && Object.hasOwn(prevThread, "goal") && Object.hasOwn(liveStore.thread, "goal")
          && JSON.stringify(prevThread.goal ?? null) !== JSON.stringify(nextThread.goal ?? null)) {
        state.goalVersion = (state.goalVersion || 0) + 1;
        state.notifiedGoal = nextThread.goal ?? null;
      }
      state.thread = nextThread;
    }
    if (allowMetaOnly && !liveStore.hydrated) {
      return true;
    }
    if (!(!liveStore.hydrated && state.historyInitialized && state.turns.size > 0 && liveStore.turns.size === 0)) {
      state.turns = cloneTurnsMap(liveStore.turns, turn => !legacySentDisplayTurn(turn));
    }
    if (liveStore.hydrated || (liveStore.transcriptEvents?.size || 0) > 0 || state.transcriptEvents.size === 0) {
      state.transcriptEvents.clear();
      for (const [k, v] of liveStore.transcriptEvents || []) state.transcriptEvents.set(k, v);
    }
    if (liveStore.hydrated || (liveStore.partialItems?.size || 0) > 0) {
      state.partialItems.clear();
      if (liveStore.partialItems?.size) {
        for (const key of liveStore.partialItems) state.partialItems.add(key);
      }
    }
    if (Array.isArray(liveStore.claudeOrder)) state.claudeOrder = [...liveStore.claudeOrder];
    if (claudeThreadId(threadId) && Array.isArray(liveStore.sessionPlan)) state.sessionPlan = liveStore.sessionPlan;
    if (liveStore.hydrated) {
      if (Object.hasOwn(liveStore, "historyCursor")) {
        state.historyCursor = liveStore.historyCursor ?? null;
      }
      state.knownTurnCount = liveStore.knownTurnCount ?? state.knownTurnCount;
      state.sideHistoryVersion = liveStore.sideHistoryVersion ?? state.sideHistoryVersion;
      const nextAvailability = state.thread ? resolveAvailabilityFromThread(state.thread) : "active";
      const nextFreshness = liveStore.syncState === "live" ? "fresh" : "stale";
      if (!fromLiveEvent || !state.historyInitialized
          || state.lifecycle.availability !== nextAvailability
          || state.lifecycle.freshness !== nextFreshness) {
        dispatchLifecycle({ type: "HYDRATE_LIVE", thread: state.thread, syncState: liveStore.syncState });
      }
    }
    const storeReplaced = liveStore !== syncedLiveStoreRef;
    const currentRev = liveStore.touchRevision || 0;
    const hasNewTouches = storeReplaced
      ? Boolean(liveStore.touchedTurns?.size || liveStore.touchedItems?.size || liveStore.touchedFields?.size)
      : currentRev > syncedLiveTouchRevision;
    if (hasNewTouches) {
      const sinceRev = storeReplaced ? 0 : syncedLiveTouchRevision;
      const nextVer = ++state.messageVersion;
      if (liveStore.touchedTurnSeq && typeof liveStore.touchedTurnSeq.entries === "function" && !storeReplaced) {
        for (const [id, seq] of liveStore.touchedTurnSeq) if (seq > sinceRev) state.turnVersions.set(id, nextVer);
      } else {
        for (const id of liveStore.touchedTurns || []) state.turnVersions.set(id, nextVer);
      }
      if (liveStore.touchedItemSeq && typeof liveStore.touchedItemSeq.entries === "function" && !storeReplaced) {
        for (const [key, seq] of liveStore.touchedItemSeq) if (seq > sinceRev) state.itemVersions.set(key, nextVer);
      } else {
        for (const key of liveStore.touchedItems || []) state.itemVersions.set(key, nextVer);
      }
      if (liveStore.touchedFieldSeq && typeof liveStore.touchedFieldSeq.entries === "function" && !storeReplaced) {
        for (const [key, seq] of liveStore.touchedFieldSeq) {
          if (seq > sinceRev) {
            state.turnFieldVersions.set(key, nextVer);
            if (key === "$session:claudeOrder") state.claudeOrderVersion = nextVer;
          }
        }
      } else {
        for (const key of liveStore.touchedFields || []) {
          state.turnFieldVersions.set(key, nextVer);
          if (key === "$session:claudeOrder") state.claudeOrderVersion = nextVer;
        }
      }
    }
    syncedLiveStoreRef = liveStore;
    syncedLiveTouchRevision = currentRev;
    return true;
  }

  function scheduleSessionPoll() {
    clearTimeout(pollTimer);
    pollTimer = null;
    if (!allowPoll || !activeThreadId() || isDisposed() || !isVisible() || !isPaneOnline() || document.hidden || pageLeaving || isEnded()) return;
    const allowed = panePollingEnabled(paneMode, activeThreadId(), state.thread);
    if (!allowed) return;
    // 与原关联会话保持一致：仅在当前面板可见且在线时每 2 秒只读补齐，隐藏/后台/关闭标签立即停止。
    pollTimer = setTimeout(async () => {
      pollTimer = null;
      if (!allowPoll || !activeThreadId() || isDisposed() || !isVisible() || !isPaneOnline() || document.hidden || pageLeaving || !isScopeValid()) return;
      try { await reloadSessionThread(); } catch {}
      scheduleSessionPoll();
    }, 2000);
  }

  function scheduleSessionReload(delay = 180, { skipInitialHistoryIfFresh = false } = {}) {
    if (!activeThreadId() || isDisposed() || !isVisible() || !isScopeValid()) return;
    if (reloadTimer != null) {
      // 合并窗口内只要存在非指纹跳过的全量刷新请求，就降级为完整重读，避免漏拉历史。
      if (!skipInitialHistoryIfFresh) reloadSkipHistoryIfFresh = false;
      return;
    }
    reloadSkipHistoryIfFresh = skipInitialHistoryIfFresh === true;
    reloadTimer = setTimeout(() => {
      const skipHistory = reloadSkipHistoryIfFresh;
      reloadTimer = null;
      reloadSkipHistoryIfFresh = false;
      if (activeThreadId() && !isDisposed() && isVisible() && isScopeValid()) {
        void reloadSessionThread({ skipInitialHistoryIfFresh: skipHistory }).catch(() => {});
      }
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
    const prevQueueReq = queueRequest;
    queueRequest = null;
    if (prevQueueReq?.controller) {
      if (reason && typeof DOMException === "function") prevQueueReq.controller.abort(new DOMException(reason, "AbortError"));
      else prevQueueReq.controller.abort();
    }
    onSyncHistoryButtons?.();
  }

  function applyPaneQueueSnapshot(messages, edits, snapshot = null, {
    authoritative = false,
    readVersion = null,
    threadId = null,
    render = true,
    syncLive = true,
    broadcast = true
  } = {}) {
    const targetId = threadId || activeThreadId();
    if (!targetId || targetId !== activeThreadId() || !Array.isArray(messages)) {
      return { decision: "ignore", applied: false, needsReload: false, removedMessage: false, sentDisplayChanged: false };
    }
    const retired = ensureRetiredQueueEpochs();
    const hadKnownQueue = (state.thread?.id === targetId && Array.isArray(state.thread.queuedMessages))
      || Array.isArray(state.notifiedQueue);
    const previousMessages = state.thread?.id === targetId && Array.isArray(state.thread.queuedMessages)
      ? state.thread.queuedMessages
      : (Array.isArray(state.notifiedQueue) ? state.notifiedQueue : []);
    const previousEdits = state.thread?.id === targetId && Array.isArray(state.thread.queuedEdits)
      ? state.thread.queuedEdits
      : (Array.isArray(state.notifiedQueueEdits) ? state.notifiedQueueEdits : []);
    const removedMessage = queueSnapshotRemovedMessage(previousMessages, messages);
    const hadUnconfirmed = previousMessages.some(isQueueMessageUnconfirmed);
    const hasUnconfirmed = messages.some(isQueueMessageUnconfirmed);
    const evaluation = evaluateQueueSnapshot({
      currentVersion: state.queueSnapshotVersion,
      retiredEpochs: retired,
      snapshot,
      authoritative,
      readVersion,
      currentQueueVersion: state.queueVersion
    });
    const sameVersionEnrich = evaluation.decision === "ignore"
      && isVersionedQueueSnapshot(state.queueSnapshotVersion)
      && isVersionedQueueSnapshot(snapshot)
      && state.queueSnapshotVersion.queueEpoch === snapshot.queueEpoch
      && snapshot.queueRevision === state.queueSnapshotVersion.queueRevision
      && (hasRicherQueueAttachments(previousMessages, messages)
        || hasRicherQueueEditAttachments(previousEdits, edits));
    if (evaluation.decision === "ignore" && !sameVersionEnrich) {
      return { decision: "ignore", applied: false, needsReload: false, removedMessage: false, sentDisplayChanged: false };
    }
    if (evaluation.decision === "needsReload") {
      return { decision: "needsReload", applied: false, needsReload: true, removedMessage: false, sentDisplayChanged: false };
    }
    if (evaluation.retireEpoch) retired.add(evaluation.retireEpoch);
    if (!sameVersionEnrich) {
      state.queueSnapshotVersion = evaluation.nextVersion;
      state.queueVersion += 1;
      state.notifiedQueueRevision = evaluation.nextVersion ? evaluation.nextVersion.queueRevision : null;
    }
    state.notifiedQueue = messages;
    if (Array.isArray(edits)) state.notifiedQueueEdits = edits;
    const editReadinessChanged = hasUnconfirmed
      && state.thread?.id === targetId
      && (state.thread.messageEditReady === true || state.thread.editableMessage != null);
    if (state.thread?.id === targetId) {
      const queuePatch = {
        queuedMessages: messages,
        ...(Array.isArray(edits) ? { queuedEdits: edits } : {}),
        ...(evaluation.nextVersion
          ? { queueEpoch: evaluation.nextVersion.queueEpoch, queueRevision: evaluation.nextVersion.queueRevision }
          : {}),
        ...(editReadinessChanged ? { messageEditReady: false, editableMessage: null } : {})
      };
      state.thread = {
        ...state.thread,
        ...queuePatch
      };
      if (syncLive) mirrorThreadMetaToLiveStore(queuePatch, { broadcast, syncQueue: true });
    }
    rememberThreadDisplay({ id: targetId, queuedMessages: messages, queueSnapshotVersion: state.queueSnapshotVersion });
    const sentDisplayChanged = reconcileSentMessageDisplays(targetId, messages);
    const hookResult = onQueueSnapshotApplied?.({
      threadId: targetId,
      messages,
      edits,
      snapshot,
      removedMessage,
      sentDisplayChanged,
      editReadinessChanged,
      render
    }) || null;
    if (render) {
      onSyncTabState?.();
      if (isVisible()) {
        if (hookResult?.handledQueueRender !== true) onRenderQueueArea?.();
        if (editReadinessChanged && hookResult?.handledQueueRender !== true) onUpdateComposer?.();
        if (editReadinessChanged || sentDisplayChanged || messages.some(message => confirmedSendDisplayFor(message, targetId))) {
          onScheduleMessages?.();
        }
      } else {
        state.pendingRenderDirty = true;
      }
    }
    const snapshotHasAuthoritativeEditReady = typeof snapshot?.messageEditReady === "boolean";
    // 队列未移除消息但原地从 sending/unknown 退回 paused/queued，或空闲会话下隐藏 direct-* 状态推高 queueRevision 时，
    // 同步触发轻量详情重载以对齐服务端 messageEditReady / editableMessage。
    const unconfirmedSettledInPlace = hadUnconfirmed && !hasUnconfirmed && !snapshotHasAuthoritativeEditReady;
    const hiddenQueueMutatedOnIdle = hadKnownQueue && !authoritative && !sameVersionEnrich
      && !snapshotHasAuthoritativeEditReady && !isActiveThread() && !hasUnconfirmed
      && sameVisibleQueueMessages(previousMessages, messages)
      && sameVisibleQueueEdits(previousEdits, edits);
    if (removedMessage || unconfirmedSettledInPlace || hiddenQueueMutatedOnIdle) {
      if (typeof onQueueRemovedReload === "function") onQueueRemovedReload();
      else scheduleSessionReload(180);
    }
    return {
      decision: "apply",
      applied: true,
      needsReload: false,
      removedMessage,
      sentDisplayChanged,
      editReadinessChanged,
      queueSnapshotVersion: state.queueSnapshotVersion
    };
  }

  function mergeThreadReadQueue(latest, readVersion) {
    if (!latest) return { decision: "ignore", needsReload: false };
    const targetId = latest.id;
    const preserveCurrentQueue = () => {
      const preservedQueue = state.thread?.id === targetId && Array.isArray(state.thread.queuedMessages)
        ? state.thread.queuedMessages
        : (Array.isArray(state.notifiedQueue) ? state.notifiedQueue : null);
      if (preservedQueue) {
        latest.queuedMessages = preservedQueue;
        if (preservedQueue.some(isQueueMessageUnconfirmed)) {
          latest.messageEditReady = false;
          latest.editableMessage = null;
        }
      }
      const preservedEdits = state.thread?.id === targetId && Array.isArray(state.thread.queuedEdits)
        ? state.thread.queuedEdits
        : (Array.isArray(state.notifiedQueueEdits) ? state.notifiedQueueEdits : null);
      if (preservedEdits) latest.queuedEdits = preservedEdits;
      if (state.queueSnapshotVersion) {
        latest.queueEpoch = state.queueSnapshotVersion.queueEpoch;
        latest.queueRevision = state.queueSnapshotVersion.queueRevision;
      }
    };
    if (!Array.isArray(latest.queuedMessages)) {
      preserveCurrentQueue();
      return { decision: "ignore", needsReload: false };
    }
    if (readVersion !== state.queueVersion && !isVersionedQueueSnapshot(latest)) {
      preserveCurrentQueue();
      return { decision: "ignore", needsReload: false };
    }
    const retired = ensureRetiredQueueEpochs();
    const previousMessages = state.thread?.id === targetId && Array.isArray(state.thread.queuedMessages)
      ? state.thread.queuedMessages
      : (Array.isArray(state.notifiedQueue) ? state.notifiedQueue : []);
    const removedMessage = queueSnapshotRemovedMessage(previousMessages, latest.queuedMessages);
    const evaluation = evaluateQueueSnapshot({
      currentVersion: state.queueSnapshotVersion,
      retiredEpochs: retired,
      snapshot: latest,
      authoritative: true,
      readVersion,
      currentQueueVersion: state.queueVersion
    });
    const previousEdits = state.thread?.id === targetId && Array.isArray(state.thread.queuedEdits)
      ? state.thread.queuedEdits
      : (Array.isArray(state.notifiedQueueEdits) ? state.notifiedQueueEdits : []);
    const sameVersionEnrich = evaluation.decision === "ignore"
      && isVersionedQueueSnapshot(state.queueSnapshotVersion)
      && isVersionedQueueSnapshot(latest)
      && state.queueSnapshotVersion.queueEpoch === latest.queueEpoch
      && latest.queueRevision === state.queueSnapshotVersion.queueRevision
      && (hasRicherQueueAttachments(previousMessages, latest.queuedMessages)
        || hasRicherQueueEditAttachments(previousEdits, latest.queuedEdits));
    if (evaluation.decision === "apply" || sameVersionEnrich) {
      if (evaluation.retireEpoch) retired.add(evaluation.retireEpoch);
      if (!sameVersionEnrich) {
        state.queueSnapshotVersion = evaluation.nextVersion;
        state.notifiedQueueRevision = evaluation.nextVersion ? evaluation.nextVersion.queueRevision : null;
        state.queueVersion += 1;
      }
      state.notifiedQueue = latest.queuedMessages;
      if (Array.isArray(latest.queuedEdits)) state.notifiedQueueEdits = latest.queuedEdits;
      rememberThreadDisplay({ id: targetId, queuedMessages: latest.queuedMessages, queueSnapshotVersion: state.queueSnapshotVersion });
      const sentDisplayChanged = reconcileSentMessageDisplays(targetId, latest.queuedMessages);
      onQueueSnapshotApplied?.({
        threadId: targetId,
        messages: latest.queuedMessages,
        edits: latest.queuedEdits,
        snapshot: latest,
        removedMessage,
        sentDisplayChanged,
        render: false
      });
      return { decision: "apply", needsReload: false };
    }
    preserveCurrentQueue();
    return { decision: evaluation.decision, needsReload: evaluation.decision === "needsReload" };
  }

  async function reloadPaneQueue() {
    const threadId = activeThreadId();
    const epoch = activeBindingEpoch();
    const scope = activeScope();
    if (!threadId || !scope || isDisposed() || !isScopeValid() || threadDeleted(threadId)) return;
    if (queueRequest && queueRequest.threadId === threadId && queueRequest.epoch === epoch && queueRequest.scope === scope) {
      queueRequest.again = true;
      return queueRequest.promise;
    }
    queueRequest?.controller?.abort();
    const controller = typeof AbortController === "function" ? new AbortController() : null;
    const generation = foregroundReadGeneration;
    const request = { threadId, epoch, scope, generation, controller, again: false, promise: null };
    const stillValid = () => !isDisposed() && isScopeValid() && !pageLeaving && !controller?.signal?.aborted
      && generation === foregroundReadGeneration && isBindingCurrent(threadId, epoch)
      && scope === activeScope() && !threadDeleted(threadId);
    request.promise = (async () => {
      let needsReloadRetries = 0;
      const maxNeedsReloadRetries = 2;
      do {
        if (!stillValid()) return;
        request.again = false;
        const readVersion = state.queueVersion;
        const result = await api("/api/read/queue", { threadId }, undefined, controller?.signal);
        if (!stillValid()) return;
        if (!Array.isArray(result?.queuedMessages)) return;
        const versioned = isVersionedQueueSnapshot(result);
        if (readVersion === state.queueVersion || versioned) {
          const outcome = applyPaneQueueSnapshot(result.queuedMessages, result.queuedEdits, result, {
            authoritative: true,
            readVersion,
            threadId
          });
          // 仅在读请求在途期间发生并发变化（readVersion !== state.queueVersion）导致 needsReload 时有上限重试；
          // 若服务端在队列未变时持续返回无版本快照，不陷入 0ms 无限死循环。
          if (outcome.needsReload && readVersion !== state.queueVersion && needsReloadRetries < maxNeedsReloadRetries) {
            needsReloadRetries += 1;
            request.again = true;
          }
        }
      } while (request.again && stillValid());
    })();
    queueRequest = request;
    try { await request.promise; }
    finally { if (queueRequest === request) queueRequest = null; }
  }

  function hasInFlightRead() {
    return Boolean(threadRequest || historyRequest || historyController);
  }

  function getInFlightReadState() {
    return {
      historyInFlight: Boolean(historyRequest || historyController),
      historyLatestPending: historyRequest?.latestPending === true,
      threadInFlight: Boolean(threadRequest),
      reloadTimerPending: reloadTimer != null
    };
  }

  function effectiveThreadForMissingCheck() {
    const ephemeral = state.thread?.ephemeral ?? state.lifecycle?.ephemeral;
    if (state.thread) {
      return typeof ephemeral === "boolean" && state.thread.ephemeral !== ephemeral
        ? { ...state.thread, ephemeral } : state.thread;
    }
    return typeof ephemeral === "boolean" ? { ephemeral } : null;
  }

  function handleMissingOrExpired(error, targetThreadId = activeThreadId()) {
    const threadId = targetThreadId || activeThreadId();
    const msg = typeof error?.message === "string" ? error.message : "";
    const code = Number(error?.code);
    const ephemeral = state.thread?.ephemeral ?? state.lifecycle?.ephemeral;
    // 未加载过正文的 404 unknown thread / no rollout 走 missing 占位（支持点击“重新检查”）；
    // 其余临时侧边缺失证据（410 / side_thread_expired / 503 / 中文404 / 已有正文）统一进 SIDE_EXPIRED 保留正文与草稿。
    const isUnknownNeverLoaded = code === 404 && state.turns.size === 0
      && /(?:unknown thread:|no rollout found for thread id |session not found|trajectory not found)/i.test(msg);
    const isExpiredError = effectiveSideMode() && ephemeral !== false && !isUnknownNeverLoaded;
    if (isExpiredError) {
      dispatchLifecycle({
        type: "SIDE_EXPIRED",
        mode: effectiveSideMode() ? "side" : paneMode,
        threadEphemeral: ephemeral,
        hasTurns: state.turns.size > 0,
        message: msg
      }, { threadId });
      return;
    }
    // 经由 THREAD_MISSING 的声明式 effects 统一清空已缓存消息、共享 liveStore 与实时交互态，
    // 确保 history-view 进入 renderPlaceholder 展示错误态与“重新检查”入口，锁定输入区并释放 30 秒 sidePresence 租约。
    dispatchLifecycle({ type: "THREAD_MISSING", message: msg }, { threadId });
  }

  async function fetchSessionHistory(older = false, itemsTurnId = null, { expectedEpoch = null } = {}) {
    const threadId = activeThreadId();
    const epoch = activeBindingEpoch();
    const scope = activeScope();
    if (!threadId || !scope || (expectedEpoch != null && expectedEpoch !== epoch)) return;
    if (!isScopeValid() || !isVisible() || pageLeaving || document.hidden || threadDeleted(threadId)
        || !canSessionReadHistory(state.lifecycle)) return;
    const generation = foregroundReadGeneration;
    if ((older || itemsTurnId) && state.transcriptChecking) return;
    if (historyRequest?.generation === generation && historyRequest.threadId === threadId
        && historyRequest.epoch === epoch && historyRequest.scope === scope) {
      if (!older) historyRequest.latestPending = true;
      return historyRequest.promise;
    }
    const request = { threadId, epoch, scope, generation, latestPending: false, promise: null };
    request.promise = Promise.resolve().then(async () => {
      do {
        if (!isScopeValid() || scope !== activeScope() || generation !== foregroundReadGeneration || !isVisible() || pageLeaving
            || !isBindingCurrent(threadId, epoch) || !canSessionReadHistory(state.lifecycle)) return;
        request.latestPending = false;
        await readSessionHistoryPage(older, itemsTurnId, generation, threadId, epoch, scope);
        older = false;
        itemsTurnId = null;
      } while (request.latestPending && isScopeValid() && scope === activeScope() && isVisible() && !pageLeaving
          // 用户要求删除成功后不再弹旧读取错误；成功与失败必须核对同一会话、授权及读取代次。
      && generation === foregroundReadGeneration && isBindingCurrent(threadId, epoch)
          && canSessionReadHistory(state.lifecycle));
    });
    historyRequest = request;
    try { await request.promise; }
    finally { if (historyRequest === request) historyRequest = null; }
  }

  async function readSessionHistoryPage(older, itemsTurnId, generation, threadId, epoch, scope = activeScope()) {
    if (!isScopeValid() || !scope || scope !== activeScope() || !isVisible() || pageLeaving || document.hidden
        || generation !== foregroundReadGeneration || !isBindingCurrent(threadId, epoch) || threadDeleted(threadId)
        || !canSessionReadHistory(state.lifecycle)) return;
    const itemTurn = itemsTurnId ? state.turns.get(itemsTurnId) : null;
    if ((itemsTurnId && !itemTurn?.itemsNextCursor) || (older && !itemsTurnId && !state.historyCursor)) return;
    state.historyLoading = true;
    const latestPage = !older && !itemsTurnId;
    state.historyLoadingTurnId = itemsTurnId;
    state.historyLoadingOlder = older;
    state.historyLoadingVersion = epoch;
    state.historyAutoFailed = false;
    dispatchLifecycle({ type: "HISTORY_LOADING_START", latestPage });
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
          || !isScopeValid() || scope !== activeScope() || !isBindingCurrent(threadId, epoch) || threadDeleted(threadId)
          || !canSessionReadHistory(state.lifecycle)) return;
      if (!Array.isArray(result?.data)) throw new Error("会话历史返回格式无效");
      if (itemsTurnId && (result.scope !== "items" || result.turnId !== itemsTurnId)) throw new Error("会话消息分页归属无效");
      if (!state.historyInitialized && latestPage && result.data.length > 0
          && typeof isMarkdownRendererReady === "function"
          && typeof waitForMarkdownRenderer === "function"
          && !isMarkdownRendererReady()) {
        // 本机回环等极快首屏场景下，历史页可能早于并行预热中的 Markdown 渲染器返回；
        // 最多等待 80ms 汇合以实现首帧直接输出正式排版，超时则降级纯文本且立即重检代次/取消态。
        await waitForMarkdownRenderer(80);
        if (controller.signal.aborted || generation !== foregroundReadGeneration
            || !isScopeValid() || scope !== activeScope() || !isBindingCurrent(threadId, epoch) || threadDeleted(threadId)
            || !canSessionReadHistory(state.lifecycle)) return;
      }
      // 用户要求新开 Claude 页面显示完整会话的最新任务，翻旧页也不能回到旧清单；
      // 用户要求 Antigravity 遵循 agy 原生单轮 update_steps 语义，按轮次展示 turn.plan；仅 Claude 维护会话级 sessionPlan。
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
      onBeforeRenderHistoryPage?.({ result, threadId, latestPage, older, itemsTurnId, wasInitialized });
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
      if (controller.signal.aborted || !isScopeValid() || scope !== activeScope() || !isBindingCurrent(threadId, epoch)
          || threadDeleted(threadId) || !canSessionReadHistory(state.lifecycle)) return;
      if (onMissingThread) {
        const handledMissing = await onMissingThread(threadId, error);
        if (handledMissing) return;
      } else if (isMissingThreadErrorForSession(error, threadId, effectiveSideMode() ? "side" : paneMode, effectiveThreadForMissingCheck(), activeScope())) {
        handleMissingOrExpired(error, threadId);
        return;
      }
      if (latestPage) state.latestHistoryReadFailed = true;
      if (isRecoverySilent?.()) {
        state.historyAutoFailed = false;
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
      if (!initializedBefore || latestPage) onRenderMessages?.(true);
      onHistoryReadFailed?.(threadId, error, { latestPage, itemsTurnId, initialized: initializedBefore });
    } finally {
      if (historyController === controller) {
        historyController = null;
        state.historyLoading = false;
        state.historyLoadingTurnId = null;
        state.historyLoadingOlder = false;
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
    if (!isScopeValid() || !isVisible() || pageLeaving || document.hidden || threadDeleted(threadId) || blockedByEnded()) return;
    // 主动读取合并开始前已排队的定时刷新，避免 180ms 后重复发第二次请求；主动读取开始后的新刷新仍照常触发下一次。
    if (reloadTimer != null) {
      clearTimeout(reloadTimer);
      reloadTimer = null;
      reloadSkipHistoryIfFresh = false;
    }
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
    const isCurrent = () => isScopeValid() && isVisible() && !pageLeaving && !request.controller.signal.aborted
      // 用户要求删除成功后不再弹旧读取错误；成功与失败必须核对同一会话、授权及读取代次。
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
        const readVer = ++state.threadReadVersion;
        const usageVer = state.tokenUsageVersion;
        const runtimeVer = state.statusVersion;
        const goalVer = state.goalVersion;
        const queueVer = state.queueVersion;
        const compactionVer = compactionVersion;
        const questionVer = state.questionVersion;
        const fastVer = state.fastModeVersion;
        const readMarkVer = state.readMarkVersion ?? 0;
        const transcriptReadVer = state.messageVersion;
        const requestsReadVersion = blockingRequestState(threadId).generation;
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
          } else if (isMissingThreadErrorForSession(error, threadId, effectiveSideMode() ? "side" : paneMode, effectiveThreadForMissingCheck(), activeScope())) {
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
          state.threadReadFailed = true;
          if (onThreadReadError?.(threadId, error, { epoch, initialSelection: request.initialSelection }) === true) {
            if (request.again && isCurrent()) continue;
            return;
          }
          if (request.again && isCurrent()) continue;
          throw error;
        }
        if (!isCurrent() || readVer !== state.threadReadVersion) return;
        state.threadReadFailed = false;
        if (request.again && request.nextAllowMissingCheck) continue;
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
          // 队列快照版本与过期判断统一由下方 mergeThreadReadQueue（唯一纯函数 evaluateQueueSnapshot）承担，
          // 主面板与侧边面板走完全同一份规则。
          queueChanged: false,
          fastChanged: readSnapshot.fastChanged,
          notifiedFastMode: state.notifiedFastMode,
          readMarkChanged: readMarkVer !== (state.readMarkVersion ?? 0)
        });
        const queueReadOutcome = mergeThreadReadQueue(latest, queueVer);
        if (onReconcileThread) {
          const reconciled = onReconcileThread(latest, state.thread, readSnapshot);
          if (reconciled && typeof reconciled === "object") latest = reconciled;
        }
        latest.compaction = normalizeCompaction(
          compactionVer === compactionVersion ? reconcileCompaction(threadId, latest.compaction) : currentCompaction(threadId)
        );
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
        // 立刻同步已存在的 liveStore.thread 与队列版本状态，避免等待 historyRead 期间到达无关实时事件
        // （如 thread/tokenUsage/updated）经 pullStateFromLiveStore 用旧快照覆写刚提交的 latest。
        const existingLive = scope ? getLiveThreadStore(scope, threadId) : null;
        if (existingLive) {
          if (!(existingLive.retiredQueueEpochs instanceof Set)) existingLive.retiredQueueEpochs = new Set();
          for (const epoch of state.retiredQueueEpochs || []) existingLive.retiredQueueEpochs.add(epoch);
          const mergedLiveThread = { ...latest };
          const liveVer = isVersionedQueueSnapshot(existingLive.queueSnapshotVersion)
            ? existingLive.queueSnapshotVersion : null;
          if (state.queueSnapshotVersion) {
            const liveQueueEval = evaluateQueueSnapshot({
              currentVersion: liveVer,
              retiredEpochs: existingLive.retiredQueueEpochs,
              snapshot: state.queueSnapshotVersion,
              authoritative: true
            });
            if (liveQueueEval.decision === "apply") {
              if (liveQueueEval.retireEpoch) existingLive.retiredQueueEpochs.add(liveQueueEval.retireEpoch);
              existingLive.queueSnapshotVersion = liveQueueEval.nextVersion;
            } else if (liveVer && existingLive.thread?.id === threadId) {
              if (Array.isArray(existingLive.thread.queuedMessages)) mergedLiveThread.queuedMessages = existingLive.thread.queuedMessages;
              if (Array.isArray(existingLive.thread.queuedEdits)) mergedLiveThread.queuedEdits = existingLive.thread.queuedEdits;
              mergedLiveThread.queueEpoch = liveVer.queueEpoch;
              mergedLiveThread.queueRevision = liveVer.queueRevision;
            }
          }
          existingLive.thread = mergedLiveThread;
        }
        if (queueReadOutcome.needsReload) {
          void reloadPaneQueue().catch(error => onQueueReloadError?.(error, "队列正在重新核对"));
        }
        if (latest.sideThreadClosed === true && paneMode !== "main") {
          // 侧边已关闭且尚未首读完成时，先收尾在途历史读取再置 closed，避免 canSessionReadHistory=false 导致永久骨架屏。
          if (!state.historyInitialized) {
            if (!historyRead && canSessionReadHistory(state.lifecycle)) {
              historyRead = fetchSessionHistory(false, null, { expectedEpoch: epoch });
            }
            if (historyRead) await historyRead.catch(() => {});
          }
          if (!isCurrent()) return;
          dispatchLifecycle({ type: "THREAD_LOADED", thread: latest, requestId: readVer, historySettled: true }, { threadId, epoch });
          onSyncTabState?.(true);
          onRenderMessages?.(true);
          return;
        }
        const wasActiveBeforeThreadLoaded = !isSessionHardEnded(state.lifecycle);
        const { historyPromise: lifecycleHistoryRead } = dispatchLifecycle(
          { type: "THREAD_LOADED", thread: latest, requestId: readVer },
          { threadId, epoch }
        );
        if (lifecycleHistoryRead && !historyRead) historyRead = lifecycleHistoryRead;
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
          if (currentLive) currentLive.thread = { ...latest };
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
        // 仅豁免刚由本轮首读切入 expired/idle_released 的 !blockedByEnded，完整保留 isCurrent() 其余 6 项守卫
        // 与 readVer 代次一致性，防止中途退订中止、面板隐藏、切页或换网后逃逸提交 syncLiveStore / markRead。
        const canFinalizeExpired = wasActiveBeforeThreadLoaded && isSessionExpired(state.lifecycle)
          && isScopeValid() && isVisible() && !pageLeaving && !request.controller.signal.aborted
          && generation === foregroundReadGeneration && isBindingCurrent(threadId, epoch)
          && scope === activeScope() && readVer === state.threadReadVersion
          && !isDisposed() && !threadDeleted(threadId);
        if (!isCurrent() && !canFinalizeExpired) return;
        syncLiveStore({ broadcast: true });
        if (onAfterThreadAndHistory) {
          onAfterThreadAndHistory(latest, { threadId, epoch, readVer, isCurrent: () => isCurrent() || canFinalizeExpired });
        } else if ((isCurrent() || canFinalizeExpired) && isVisible() && !document.hidden && writableMode
            && state.historyInitialized && !state.historyError && !state.transcriptChecking
            && !isActiveThread()) {
          // 仅在存在未读且属于首次打开/切入标签，或用户贴底阅读时提交已读（含首次打开已退订/过期临时侧边消蓝点）；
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

  function handleEvent(event, rawParams, { nativeError = null, ingestResult = null, editHandoff = null } = {}) {
    const threadId = activeThreadId();
    if (!threadId || !isScopeValid() || !canSessionAcceptEvents(state.lifecycle)) return;
    const params = rawParams && typeof rawParams === "object" ? rawParams : (event?.params || {});
    const method = event?.method || "";
    if (method === "claude/history/updated") {
      if (params.preview && !ingestResult?.ingested) return;
      const synced = pullStateFromLiveStore({ fromLiveEvent: true });
      if (!params.preview && state.thread?.id === threadId) {
        state.goalVersion++;
        state.notifiedGoal = state.thread.goal;
        if (state.thread.compaction) reconcileCompaction(threadId, state.thread.compaction);
        state.statusVersion++;
        state.notifiedStatus = state.thread.status;
        if (Array.isArray(params.thread?.queuedMessages)) {
          const queueOutcome = applyPaneQueueSnapshot(
            params.thread.queuedMessages,
            params.thread.queuedEdits,
            params.thread,
            { authoritative: false, threadId, render: false, syncLive: false, broadcast: false }
          );
          if (queueOutcome.needsReload) {
            void reloadPaneQueue().catch(error => onQueueReloadError?.(error));
          }
        }
        if (Array.isArray(params.sessionPlan)) {
          state.sessionPlan = params.sessionPlan;
          state.turnFieldVersions.set("$session:plan", state.messageVersion);
        }
      }
      onSyncTabState?.();
      onSyncPresence?.();
      const postResult = onEventApplied?.(event, params, { nativeError, synced, ingestResult, editHandoff }) || null;
      if (!params.preview && params.completed && writableMode && isVisible() && !document.hidden) {
        onMarkVisibleRead?.(false);
      }
      if (!isVisible()) {
        state.pendingRenderDirty = true;
        return;
      }
      if (postResult?.renderedSync === true) return;
      if (params.preview) {
        onScheduleMessages?.();
        return;
      }
      onUpdateComposer?.();
      onScheduleMessages?.();
      return;
    }
    if (method === "remote/sidebarChanged" && typeof params.title === "string") {
      const next = mergeThreadMetaEvent(state.thread, method, params);
      if (next !== state.thread) {
        state.thread = next;
        syncLiveStore({ broadcast: true });
        onSyncTabState?.(true);
      }
      onEventApplied?.(event, params, { nativeError, synced: false, ingestResult });
      return;
    }
    if (method === "remote/sideIdleReleased") {
      if (!state.thread || state.thread.id === threadId) {
        dispatchLifecycle({
          type: "SIDE_IDLE_RELEASED",
          mode: effectiveSideMode() ? "side" : paneMode,
          threadEphemeral: state.thread?.ephemeral ?? state.lifecycle?.ephemeral,
          paramEphemeral: params?.ephemeral,
          hasTurns: state.turns.size > 0
        }, { threadId, params });
      }
      onEventApplied?.(event, params, { nativeError, synced: false, ingestResult });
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
    // 面板统一从 liveStore 隔离拉取最新快照，并对未被 liveStore 写入的元数据更新执行单源归并并向同会话兄弟面板广播。
    const synced = pullStateFromLiveStore({ fromLiveEvent: true });
    if (state.thread?.id === threadId) {
      const prevThread = state.thread;
      const shouldApplyMeta = !synced || method === "thread/name/updated";
      if (shouldApplyMeta) {
        const nextThread = mergeThreadMetaEvent(prevThread, method, params, { nativeError });
        if (nextThread !== prevThread) {
          state.thread = nextThread;
          syncLiveStore({ broadcast: true });
        }
      }
    }

    onSyncTabState?.();
    onSyncPresence?.();
    if (ingestResult?.createdNewDeltaItem) {
      scheduleSessionReload(120);
    }
    const postResult = onEventApplied?.(event, params, { nativeError, synced, ingestResult, editHandoff }) || null;
    if (writableMode && isVisible() && !document.hidden && method === "turn/completed") {
      onMarkVisibleRead?.(false);
    }

    if (!isVisible()) {
      state.pendingRenderDirty = true;
      return;
    }

    if (postResult?.renderedSync === true) {
      return;
    }

    if (method === "turn/completed" || method === "turn/started" || method === "thread/status/changed" || nativeError?.terminal) {
      if (nativeError?.terminal) flushStreamPacer(streamKeyPrefix);
      onUpdateComposer?.();
      onRenderGoalStatus?.();
      onSyncSubagentMetaBar?.();
      onScheduleMessages?.();
      // 主面板由 history.js 的 onEventApplied 在空闲/完成事件后调度重读；
      // 侧边与子智能体面板无 onEventApplied，仅对明确的终态/空闲状态触发轻量重读，
      // 并通过 skipInitialHistoryIfFresh 先查 /api/read/thread 核对 historyFingerprint，指纹一致时免发 /api/read/history。
      if (paneMode !== "main" && isPaneOnline() && !isEnded() && !document.hidden && !pageLeaving) {
        if (method === "turn/completed" || nativeError?.terminal) {
          scheduleSessionReload(180, { skipInitialHistoryIfFresh: true });
        } else if (method === "thread/status/changed") {
          const raw = params?.status?.status || params?.status;
          const statusType = typeof raw === "string" ? raw : raw?.type;
          if (["idle", "completed", "failed", "interrupted"].includes(statusType)) {
            scheduleSessionReload(180, { skipInitialHistoryIfFresh: true });
          }
        }
      }
      return;
    }
    if (method === "thread/tokenUsage/updated") {
      onUpdateContextUsage?.();
      onUpdateComposer?.();
      return;
    }
    if (method === "thread/goal/updated" || method === "thread/goal/cleared") {
      onRenderGoalStatus?.();
      onUpdateComposer?.();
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
    if (ingestResult?.pureStreamDelta) {
      const turnId = ingestResult.pureStreamDelta.turnId;
      const itemId = ingestResult.pureStreamDelta.item?.id;
      const turn = turnId ? state.turns.get(turnId) : null;
      const item = turn?.items?.find(entry => entry.id === itemId) || ingestResult.pureStreamDelta.item;
      if (turnId && item) {
        onStreamItemUpdate?.(turnId, item);
        return;
      }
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
    if (!pullStateFromLiveStore({ fromLiveEvent: true }) && state.thread?.id === threadId) {
      const nextThread = { ...state.thread };
      syncAuthoritativeRequests(nextThread, threadId);
      state.thread = nextThread;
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
    const prevAsync = (state.thread?.requests || []).filter(req => req?.method === "remote/requestUserInputAsync");
    state.questionVersion++;
    state.notifiedQuestions = Array.isArray(params?.requests) ? params.requests : null;
    if (Array.isArray(state.notifiedQuestions)) {
      syncAsyncQuestionsInBlockingState(threadId, state.notifiedQuestions);
    }
    if (!pullStateFromLiveStore({ fromLiveEvent: true }) && state.thread?.id === threadId) {
      const nextThread = { ...state.thread };
      syncAuthoritativeRequests(nextThread, threadId);
      state.thread = nextThread;
    }
    const nextAsync = Array.isArray(state.notifiedQuestions) ? state.notifiedQuestions : [];
    const removedAsyncQuestion = prevAsync.some(req => !nextAsync.some(cur => cur?.id === req?.id));
    onSyncTabState?.();
    if (isVisible()) {
      onAsyncQuestionsChanged?.(params, { removedAsyncQuestion });
      onScheduleMessages?.();
    } else {
      state.pendingRenderDirty = true;
    }
  }

  function handleQueueChanged(params) {
    const threadId = activeThreadId();
    if (!threadId || !isScopeValid() || !canSessionAcceptEvents(state.lifecycle)) return;
    if (!Array.isArray(params?.queuedMessages)) return;
    // events.js 已先通过 live-ingest 写入共享 liveStore，再向全部订阅面板逐个分发 queueChanged；
    // 这里传 broadcast: false 防止第 1 个面板同步广播抢跑截胡后续面板的 handleQueueChanged。
    const outcome = applyPaneQueueSnapshot(params.queuedMessages, params.queuedEdits, params, {
      authoritative: false,
      threadId,
      syncLive: false,
      broadcast: false
    });
    if (outcome.needsReload) {
      void reloadPaneQueue().catch(error => onQueueReloadError?.(error));
    }
  }

  function handleAnchoredCompaction(params, { applied = false } = {}) {
    if (!activeThreadId() || !isScopeValid() || !canSessionAcceptEvents(state.lifecycle)) return;
    if (applied) {
      pullStateFromLiveStore({ fromLiveEvent: true });
      if (isVisible()) onScheduleMessages?.();
      else state.pendingRenderDirty = true;
      return;
    }
    if (isVisible()) scheduleSessionReload(100);
    else state.pendingRenderDirty = true;
    void params;
  }

  function handleScheduledMessagesChanged(params) {
    if (!activeThreadId() || !isScopeValid() || !canSessionAcceptEvents(state.lifecycle)) return;
    const next = mergeThreadMetaEvent(state.thread, "remote/scheduledMessagesChanged", params);
    if (next !== state.thread) {
      state.thread = next;
      mirrorThreadMetaToLiveStore({
        scheduledMessageSummary: next.scheduledMessageSummary,
        scheduledMessageRevision: next.scheduledMessageRevision
      }, { broadcast: false });
    }
    onSyncTabState?.(true);
    if (isVisible()) onScheduledMessagesChanged?.(params);
  }

  function onSiblingStoreUpdate(event = null) {
    if (isDisposed() || !isScopeValid() || !canSessionAcceptEvents(state.lifecycle)) return;
    if (!pullStateFromLiveStore({ reason: event?.reason || "" })) return;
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
    mirrorThreadMetaToLiveStore,
    syncLiveWatermark,
    hydrateFromLiveStore,
    pullStateFromLiveStore,
    applyQueueSnapshot: applyPaneQueueSnapshot,
    reloadQueue: reloadPaneQueue,
    schedulePoll: scheduleSessionPoll,
    scheduleReload: scheduleSessionReload,
    loadHistory: fetchSessionHistory,
    reloadThread: reloadSessionThread,
    rebindThread,
    abortReads,
    hasInFlightRead,
    getInFlightReadState,
    handleMissingOrExpired,
    handleEvent,
    handleRequestsChanged,
    handleAsyncQuestionsChanged,
    handleQueueChanged,
    handleAnchoredCompaction,
    handleScheduledMessagesChanged,
    setPendingOpenRead: value => { pendingOpenRead = value === true; },
    dispose
  };
}
