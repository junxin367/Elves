import { recordDiagnostic } from "../../../../../assets/harness/diagnostics.js";
import { getConnected, getPageLeaving, session } from "../core/state";
import { SESSION_STORE_SYNCING_ERROR_CODE, isSessionStoreSyncingError, sessionStoreSyncingMessage } from "../core/store";
import * as conversationApi from "../api";
import { mergeBlockingRequestsRead, syncAsyncQuestionsInBlockingState } from "../approval-requests";
import { blockingRequestState, replaceApprovalRequests } from "../approval-state";
import { messageImageReadSequence, setMessageImageReadSequence } from "../messages/media-state";
import { confirmedSendDisplayFor, reconcileSentMessageDisplays } from "../queue/sent-display";
import { queueSnapshotRemovedMessage } from "../queue/state";
import { antigravityThreadId, backendConnected, claudeThreadId, panePollingEnabled, privateInputScope } from "../session/capabilities";
import { foregroundReadGeneration } from "../session/connection-state";
import { rememberThreadDisplay } from "../session/thread-display";
import { threadDeleted } from "../sidebar/deletion-state";
import { checkPendingCompactionReceipt, compactionVersion, currentCompaction, normalizeCompaction, reconcileCompaction } from "./compaction";
import { clearThreadInlineError, legacySentDisplayTurn, visibleMessageAnchor } from "./history-state";
import * as historyMod from "./history";
import {
  cloneTurnsMap,
  getLiveThreadStore,
  liveThreadMatchesFingerprint,
  preserveExistingThreadQueueState,
  putLiveThreadStore,
  removeLiveThreadStore,
} from "./live-store";
import {
  applySideIdleReleasedToThread,
  bumpStateTouchedVersions,
  canSessionAcceptEvents,
  canSessionReadHistory,
  evaluateQueueSnapshot,
  hasRicherQueueAttachments,
  hasRicherQueueEditAttachments,
  isMissingThreadErrorForSession,
  isQueueMessageUnconfirmed,
  isSessionEnded,
  isSessionExpired,
  isSessionHardEnded,
  isVersionedQueueSnapshot,
  mergeThreadMetaEvent,
  publishSessionStoreUpdate,
  reconcileThreadReadSnapshot,
  reduceSessionLifecycle,
  resolveAvailabilityFromThread,
  sameVisibleQueueEdits,
  sameVisibleQueueMessages,
  stripLiveThreadFields,
  subscribeSessionStore,
} from "./session-model";
import { clearStreamPacer, flushStreamPacer, seedStreamPacerFromTurns } from "./stream-pacer";
import { replaceTranscriptEvents } from "./transcript-events";
import { WINDOW_MODES, createWindowedTranscriptController } from "./windowed-transcript";

let markdownReadyCheck: () => boolean = () => true;
let markdownReadyWait: (timeoutMs?: number) => Promise<void> = () => Promise.resolve();
export function registerSessionReaderMarkdownHooks(hooks: { isReady?: () => boolean; waitReady?: (timeoutMs?: number) => Promise<void> } = {}): void {
  if (typeof hooks.isReady === "function") markdownReadyCheck = hooks.isReady;
  if (typeof hooks.waitReady === "function") markdownReadyWait = hooks.waitReady;
}
const isMarkdownRendererReady = () => markdownReadyCheck();
const waitForMarkdownRenderer = (timeoutMs?: any) => markdownReadyWait(timeoutMs);

const api = (...args: any[]) => conversationApi.api(...args);
const TERMINAL_TURN_STATUSES = new Set<any>(["completed", "failed", "interrupted", "cancelled", "canceled", "aborted", "error"]);

function cloneLiveTurnForOverlay(turn?: any): any {
  if (!turn || typeof turn !== "object") return turn;
  return {
    ...turn,
    ...(Array.isArray(turn.items)
      ? {
          items: turn.items.map((item: any) =>
            item && typeof item === "object"
              ? {
                  ...item,
                  ...(Array.isArray(item.summary) ? { summary: [...item.summary] } : {}),
                  ...(Array.isArray(item.content) ? { content: [...item.content] } : {}),
                }
              : item,
          ),
        }
      : {}),
  };
}

function isSameLiveStoreLineage(liveStore?: any, baselineStore?: any): any {
  if (!liveStore || !baselineStore) return false;
  if (liveStore === baselineStore) return true;
  return Number.isInteger(liveStore.touchEpoch) && liveStore.touchEpoch > 0 && liveStore.touchEpoch === baselineStore.touchEpoch;
}

function createLiveStoreTouchProbe(liveStore?: any, baselineStore?: any, baselineRev: any = 0): any {
  if (!liveStore) {
    return {
      isTurnTouchedAfter: () => false,
      isItemTouchedAfter: () => false,
      isFieldTouchedAfter: () => false,
    };
  }
  // 同一谱系（相同对象引用或经 putLiveThreadStore 继承同一 touchEpoch）严格按 seq > baselineRev 判定，
  // 避免 rememberTranscript / 兄弟面板常规写回替换对象引用后对历史全部 touched* 产生假阳性。
  const sameLineage: any = isSameLiveStoreLineage(liveStore, baselineStore);
  const checkTouch = (seqMap: any, touchedSet: any, key: any) => {
    if (!key) return false;
    if (sameLineage) {
      if (seqMap instanceof Map) {
        return (seqMap.get(key) || 0) > baselineRev;
      }
      return (liveStore.touchRevision || 0) > baselineRev && Boolean(touchedSet?.has?.(key));
    }
    return Boolean(touchedSet?.has?.(key));
  };
  return {
    isTurnTouchedAfter: (turnId: any) => checkTouch(liveStore.touchedTurnSeq, liveStore.touchedTurns, turnId),
    isItemTouchedAfter: (itemKey: any) => checkTouch(liveStore.touchedItemSeq, liveStore.touchedItems, itemKey),
    isFieldTouchedAfter: (fieldKey: any) => checkTouch(liveStore.touchedFieldSeq, liveStore.touchedFields, fieldKey),
  };
}

function computeMaxWindowTurnSeq(turns?: any): any {
  let maxSeq: any = null;
  if (!Array.isArray(turns)) return null;
  for (const turn of turns) {
    if (Number.isInteger(turn?.turnSeq) && turn.turnSeq >= 0) {
      maxSeq = maxSeq === null ? turn.turnSeq : Math.max(maxSeq, turn.turnSeq);
    }
  }
  return maxSeq;
}

/**
 * 统一判定未落入最新历史页/跳定位窗口的候选轮次是否可作为未落盘新尾轮追加至末尾：
 * 依次执行权威 turnIds、claudeOrder 顺序、窗口最大 turnSeq 以及位置/断层 4 条护栏，
 * 杜绝断网/休眠/多端续聊前遗留的旧轮或断层陈旧 inProgress 轮次倒插末尾掉底。
 */
function canIncludeUnpersistedTailTurn({
  turnId,
  turn,
  idx,
  lastSharedIdx,
  authoritativeTurnIds = null,
  claudeOrder = null,
  windowLastTurnId = null,
  maxWindowTurnSeq = null,
  source = "liveStore",
  liveStoreSyncState = null,
  touchedAfterStart = false,
  touchedSinceDetached = false,
  stateTurnNewer = false,
}: any): any {
  if (authoritativeTurnIds?.has(turnId)) return false;
  if (!authoritativeTurnIds && Array.isArray(claudeOrder) && windowLastTurnId) {
    const liveOrderIdx: any = claudeOrder.indexOf(turnId);
    const windowLastOrderIdx: any = claudeOrder.indexOf(windowLastTurnId);
    if (liveOrderIdx >= 0 && windowLastOrderIdx >= 0 && liveOrderIdx <= windowLastOrderIdx) {
      return false;
    }
  }
  if (Number.isInteger(turn?.turnSeq) && maxWindowTurnSeq !== null && turn.turnSeq <= maxWindowTurnSeq) {
    return false;
  }
  if (lastSharedIdx >= 0) {
    return idx > lastSharedIdx;
  }
  if (source === "state") {
    return Boolean(stateTurnNewer);
  }
  if (!touchedAfterStart && (liveStoreSyncState === "stale" || !touchedSinceDetached)) {
    return false;
  }
  return true;
}

function callReadTurnsAround(threadId?: any, params: any = {}, opts: any = {}): any {
  return conversationApi.readTurnsAround(threadId, params, opts);
}
function unpackTurnsAround(result?: any): any {
  return historyMod.unpackTurnsAroundResult(result);
}

function applyTurnsAroundWindow(targetState?: any, result?: any, options: any = {}): any {
  return historyMod.applyTurnsAroundWindowToState(targetState, result, options);
}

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
  onMarkVisibleRead,
  windowController: providedWindowController = null,
  onPrepareJumpTarget = null,
  onScrollToBottom = null,
  onSyncWindowControls = null,
}: any): any {
  const windowController: any = providedWindowController || createWindowedTranscriptController();
  let historyController: any = null;
  let historyRequest: any = null;
  let threadRequest: any = null;
  let queueRequest: any = null;
  let jumpRequest: any = null;
  let pollTimer: any = null;
  let reloadTimer: any = null;
  let reloadSkipHistoryIfFresh: any = false;
  let unsubscribeSibling: any = () => {};
  let lastExecutedEffects: any = [];
  let syncedLiveStoreRef: any = null;
  let syncedLiveTouchRevision: any = 0;
  const writableMode = paneMode !== "subagent";
  let pendingOpenRead: any = writableMode;

  const activeThreadId = () => {
    const raw: any = typeof getThreadId === "function" ? getThreadId() : (state.threadId ?? fixedThreadId);
    return typeof raw === "string" ? raw.trim() : "";
  };
  const activeBindingEpoch = () => (typeof getBindingEpoch === "function" ? getBindingEpoch() : (state.bindingEpoch ?? 0));
  const activeScope = () => (typeof getOwnerScope === "function" ? getOwnerScope() : ownerScope || privateInputScope(session));
  const isBindingCurrent = (threadId: any, epoch: any) => Boolean(threadId) && threadId === activeThreadId() && epoch === activeBindingEpoch();
  // 用户要求删除成功后不再弹旧读取错误；成功与失败必须核对同一会话、授权及读取代次。
  function isForegroundReadCurrent(request?: any, { requireNotDisposed = false, requireVisible = false, isBlocked = null }: any = {}): any {
    return (
      (!requireNotDisposed || !isDisposed()) &&
      isScopeValid() &&
      (!requireVisible || isVisible()) &&
      !getPageLeaving() &&
      !request?.controller?.signal?.aborted &&
      request?.generation === foregroundReadGeneration &&
      isBindingCurrent(request?.threadId, request?.epoch) &&
      request?.scope === activeScope() &&
      !threadDeleted(request?.threadId) &&
      !(typeof isBlocked === "function" && isBlocked())
    );
  }
  const effectiveSideMode = () => paneMode === "side" || state.relatedView?.kind === "side";
  const isDetachedWindow = () => windowController.mode === WINDOW_MODES.DETACHED;
  const markDetachedHasNewer = () => windowController.updateWindowMeta({ hasNewer: true });

  // 统一执行 reduceSessionLifecycle 返回的声明式副作用，消除调用方手工重复编排与状态漂移。
  function executeLifecycleEffects(effects?: any, context: any = {}): any {
    const list: any = Array.isArray(effects) ? effects : [];
    const targetThreadId: any = context.threadId || activeThreadId();
    const scope: any = activeScope();
    let historyPromise: any = null;
    const executed: any = [];
    for (const effect of list) {
      executed.push(effect);
      switch (effect) {
        case "abortThread": {
          ++state.threadReadVersion;
          const prevReq: any = threadRequest;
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
          windowController.setOlderCursor(null);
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
              passiveStartedAtMs: null,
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

  function dispatchLifecycle(action?: any, context: any = {}): any {
    const result: any = reduceSessionLifecycle(state.lifecycle, action);
    state.lifecycle = result.state;
    if (context.skipEffects === true) {
      return { effects: result.effects, historyPromise: null };
    }
    return executeLifecycleEffects(result.effects, context);
  }

  function isPaneOnline(): any {
    if (paneMode === "main") return getConnected();
    const threadId: any = activeThreadId();
    return backendConnected(state.thread || (threadId ? { id: threadId } : null));
  }

  function isEnded(): any {
    if (isSessionEnded(state.lifecycle)) return true;
    return (
      state.thread?.sideThreadClosed === true ||
      (state.thread?.ephemeral !== false && (state.thread?.sideThreadExpired === true || state.thread?.sideIdleReleased === true))
    );
  }

  function stopPolling(): any {
    clearTimeout(pollTimer);
    pollTimer = null;
    clearTimeout(reloadTimer);
    reloadTimer = null;
    reloadSkipHistoryIfFresh = false;
  }

  function maybeCheckPendingCompaction(): any {
    const threadId: any = activeThreadId();
    if (!threadId || !writableMode || isDisposed() || !isVisible() || !isPaneOnline() || document.hidden || getPageLeaving() || isEnded()) return;
    void checkPendingCompactionReceipt(threadId)?.catch?.(() => {});
  }

  function syncAuthoritativeRequests(targetThread?: any, threadId: any = activeThreadId()): any {
    if (!targetThread || !threadId || targetThread.id !== threadId) return;
    const reqState: any = blockingRequestState(threadId);
    if (
      reqState &&
      Array.isArray(reqState.requests) &&
      (reqState.authoritative || reqState.generation > 0 || reqState.completed?.size > 0 || reqState.resolvedRequestIds?.size > 0)
    ) {
      replaceApprovalRequests(targetThread, reqState.requests, "blocking");
      if (reqState.includesAsyncQuestions) {
        replaceApprovalRequests(targetThread, reqState.requests, "async");
        if (!targetThread.requests?.length && targetThread.priority?.attentionState === "waiting") {
          targetThread.priority = {
            ...targetThread.priority,
            attentionState: targetThread.priority.active === true ? "active" : targetThread.hasUnreadTurn ? "unread" : "idle",
          };
        }
      }
    } else if ((reqState?.completed?.size > 0 || reqState?.resolvedRequestIds?.size > 0) && Array.isArray(targetThread.requests)) {
      const remaining: any = targetThread.requests.filter(
        (req: any) => !reqState.completed?.has(JSON.stringify(req?.id)) && !reqState.resolvedRequestIds?.has(req?.id),
      );
      if (remaining.length !== targetThread.requests.length) {
        targetThread.requests = remaining;
        if (!remaining.length && targetThread.priority?.attentionState === "waiting") {
          targetThread.priority = {
            ...targetThread.priority,
            attentionState: targetThread.priority.active === true ? "active" : targetThread.hasUnreadTurn ? "unread" : "idle",
          };
        }
      }
    }
    if (!reqState?.includesAsyncQuestions && Array.isArray(state.notifiedQuestions)) {
      replaceApprovalRequests(targetThread, state.notifiedQuestions, "async");
    }
  }

  function syncLiveWatermark(liveStore?: any): any {
    syncedLiveStoreRef = liveStore || null;
    syncedLiveTouchRevision = liveStore?.touchRevision || 0;
  }

  function syncLiveStore({
    markFresh = false,
    broadcast = false,
    resetTouches = false,
    touchTurns = null,
    touchItems = null,
    touchFields = null,
  }: any = {}): any {
    const threadId: any = activeThreadId();
    const scope: any = activeScope();
    // 离页挂起（suspendPage 先置 pageLeaving=true）仍须将最后阅读锚点落盘到本地内存 liveStore，
    // 因此仅校验未销毁、未永久删除且属于当前授权，不因 pageLeaving 短路跳过，也绝不把已删会话写回 liveStore。
    if (
      !threadId ||
      isDisposed() ||
      !scope ||
      privateInputScope(session) !== scope ||
      threadDeleted(threadId) ||
      state.threadMissing ||
      state.thread?.sideThreadClosed
    )
      return;
    if (!state.historyInitialized && !state.turns.size) return;
    // 分离历史窗口（detached-window）只包含历史中间段，绝不把残缺窗口写回覆盖共享 liveStore 实时尾，
    // 仅在已有 liveStore 时镜像 thread 元数据。
    if (isDetachedWindow()) {
      if (state.thread?.id === threadId) {
        const existing: any = getLiveThreadStore(scope, threadId);
        if (existing) {
          existing.thread = existing.thread?.id === threadId ? { ...existing.thread, ...state.thread } : { ...state.thread };
          if (broadcast) publishSessionStoreUpdate(scope, threadId, paneId, "meta");
        }
      }
      return;
    }
    const messagesEl: any = getMessagesEl?.();
    const anchor: any = !state.followMessages && isVisible() && messagesEl?.isConnected ? visibleMessageAnchor(messagesEl) : null;
    const canMarkFresh: any =
      markFresh &&
      isPaneOnline() &&
      !state.transcriptChecking &&
      !state.latestHistoryReadFailed &&
      !(state.partialItems?.size > 0) &&
      historyRequest?.latestPending !== true &&
      reloadTimer == null;
    const saved: any = putLiveThreadStore(
      scope,
      threadId,
      {
        thread: state.thread?.id === threadId ? state.thread : null,
        turns: cloneTurnsMap(state.turns),
        transcriptEvents: state.transcriptEvents,
        olderCursor: windowController.olderCursor,
        sessionPlan: state.sessionPlan,
        claudeOrder: Array.isArray(state.claudeOrder) ? [...state.claudeOrder] : undefined,
        queueSnapshotVersion: state.queueSnapshotVersion ? { ...state.queueSnapshotVersion } : null,
        retiredQueueEpochs: new Set<any>(state.retiredQueueEpochs || []),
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
        markFresh: canMarkFresh,
      },
      { protectedThreadId: threadId, resetTouches, touchTurns, touchItems, touchFields },
    );
    if (saved) syncLiveWatermark(saved);
    if (broadcast) publishSessionStoreUpdate(scope, threadId, paneId, canMarkFresh ? "fresh" : "sync");
  }

  // 当面板动作更新 thread 元数据（排队/目标/权限/问答/压缩/定时/统计/已读）时同步 liveStore：
  // 若该线程已有 liveStore 且调用方提供了局部 patch，仅做字段级增量合并，避免全量克隆 turns
  // 或多面板循环中滞后面板用整份旧 thread 覆写主面板刚提交的字段。
  function mirrorThreadMetaToLiveStore(patch: any = null, { broadcast = true, syncQueue = false }: any = {}): any {
    if (
      patch &&
      typeof patch === "object" &&
      !Array.isArray(patch) &&
      (Object.hasOwn(patch, "broadcast") || Object.hasOwn(patch, "syncQueue")) &&
      Object.keys(patch).every((k: any) => k === "broadcast" || k === "syncQueue")
    ) {
      broadcast = patch.broadcast !== false;
      syncQueue = patch.syncQueue === true;
      patch = null;
    }
    const threadId: any = activeThreadId();
    const scope: any = activeScope();
    if (
      !threadId ||
      isDisposed() ||
      !scope ||
      privateInputScope(session) !== scope ||
      threadDeleted(threadId) ||
      state.threadMissing ||
      state.thread?.sideThreadClosed
    )
      return;
    const liveStore: any = getLiveThreadStore(scope, threadId);
    if (liveStore && state.thread?.id === threadId) {
      if (patch && typeof patch === "object") {
        liveStore.thread = liveStore.thread?.id === threadId ? { ...liveStore.thread, ...patch } : { ...state.thread, ...patch };
      } else {
        liveStore.thread = liveStore.thread?.id === threadId ? { ...liveStore.thread, ...state.thread } : { ...state.thread };
      }
      if (syncQueue) {
        if (!(liveStore.retiredQueueEpochs instanceof Set)) liveStore.retiredQueueEpochs = new Set<any>();
        for (const epoch of state.retiredQueueEpochs || []) liveStore.retiredQueueEpochs.add(epoch);
        const existingVer: any = isVersionedQueueSnapshot(liveStore.queueSnapshotVersion) ? liveStore.queueSnapshotVersion : null;
        if (state.queueSnapshotVersion) {
          const queueEval: any = evaluateQueueSnapshot({
            currentVersion: existingVer,
            retiredEpochs: liveStore.retiredQueueEpochs,
            snapshot: state.queueSnapshotVersion,
            authoritative: true,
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

  function ensureRetiredQueueEpochs(): any {
    if (!(state.retiredQueueEpochs instanceof Set)) state.retiredQueueEpochs = new Set<any>();
    return state.retiredQueueEpochs;
  }

  function applyNotifiedQueueFromThread(thread?: any): any {
    if (Array.isArray(thread?.queuedMessages)) state.notifiedQueue = thread.queuedMessages;
    if (Array.isArray(thread?.queuedEdits)) state.notifiedQueueEdits = thread.queuedEdits;
  }

  function syncQueueVersionFromStore(liveStore?: any, { replace = false }: any = {}): any {
    const retired: any = ensureRetiredQueueEpochs();
    if (replace) {
      retired.clear();
      for (const epoch of liveStore?.retiredQueueEpochs || []) retired.add(epoch);
      state.queueSnapshotVersion = liveStore?.queueSnapshotVersion
        ? { ...liveStore.queueSnapshotVersion }
        : isVersionedQueueSnapshot(state.thread)
          ? { queueEpoch: state.thread.queueEpoch, queueRevision: state.thread.queueRevision }
          : null;
      state.notifiedQueueRevision = state.queueSnapshotVersion?.queueRevision ?? null;
      applyNotifiedQueueFromThread(liveStore?.thread);
      return { adoptQueue: true };
    }
    for (const epoch of liveStore?.retiredQueueEpochs || []) retired.add(epoch);
    const candidate: any =
      liveStore?.queueSnapshotVersion ||
      (isVersionedQueueSnapshot(liveStore?.thread) ? { queueEpoch: liveStore.thread.queueEpoch, queueRevision: liveStore.thread.queueRevision } : null);
    if (candidate) {
      const evaluation: any = evaluateQueueSnapshot({
        currentVersion: state.queueSnapshotVersion,
        retiredEpochs: retired,
        snapshot: candidate,
        authoritative: true,
      });
      if (evaluation.decision === "apply") {
        if (evaluation.retireEpoch) retired.add(evaluation.retireEpoch);
        state.queueSnapshotVersion = evaluation.nextVersion;
        state.notifiedQueueRevision = evaluation.nextVersion?.queueRevision ?? null;
        applyNotifiedQueueFromThread(liveStore?.thread);
        state.queueVersion += 1;
        return { adoptQueue: true };
      }
      // liveStore 版本与面板一致时允许透传；若 liveStore 滞后于面板（更旧版本或已作废 epoch），不得倒灌旧队列。
      const sameVersion: any =
        state.queueSnapshotVersion &&
        candidate.queueEpoch === state.queueSnapshotVersion.queueEpoch &&
        candidate.queueRevision === state.queueSnapshotVersion.queueRevision;
      return { adoptQueue: Boolean(sameVersion) };
    }
    // 已有版本后，无版本的 liveStore 不得倒灌覆写面板当前队列。
    if (state.queueSnapshotVersion) {
      return { adoptQueue: false };
    }
    if (Array.isArray(liveStore?.thread?.queuedMessages) && liveStore.thread.queuedMessages !== state.thread?.queuedMessages) {
      state.notifiedQueue = liveStore.thread.queuedMessages;
      if (Array.isArray(liveStore?.thread?.queuedEdits)) {
        state.notifiedQueueEdits = liveStore.thread.queuedEdits;
      }
      state.queueVersion += 1;
    }
    return { adoptQueue: true };
  }

  function hydrateFromLiveStore(): any {
    const threadId: any = activeThreadId();
    const scope: any = activeScope();
    if (!threadId || !scope || !isScopeValid()) return false;
    const liveStore: any = getLiveThreadStore(scope, threadId, { touch: true });
    if (!liveStore?.hydrated) return false;
    if (effectiveSideMode() && liveStore.sideHistoryVersion !== 1) return false;
    state.turns = cloneTurnsMap(liveStore.turns, (turn: any) => !legacySentDisplayTurn(turn));
    if (liveStore.thread?.id === threadId) {
      const nextThread: any = { ...liveStore.thread };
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
    bumpStateTouchedVersions(state, liveStore);
    windowController.setOlderCursor(liveStore.olderCursor ?? null);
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
  function pullStateFromLiveStore({ fromLiveEvent = false, reason = "" }: any = {}): any {
    const threadId: any = activeThreadId();
    const scope: any = activeScope();
    if (!threadId || !scope || !isScopeValid() || state.threadMissing || state.threadMissingChecking) return false;
    const liveStore: any = getLiveThreadStore(scope, threadId);
    const allowMetaOnly = reason === "meta";
    if (!liveStore || (!liveStore.hydrated && !fromLiveEvent && !allowMetaOnly)) return false;
    if (liveStore.hydrated && effectiveSideMode() && liveStore.sideHistoryVersion !== 1) return false;
    const prevThread: any = state.thread?.id === threadId ? state.thread : null;
    const queueSync: any = syncQueueVersionFromStore(liveStore, { replace: false });
    if (liveStore.thread?.id === threadId) {
      const nextThread: any = { ...liveStore.thread };
      if (!queueSync.adoptQueue) {
        preserveExistingThreadQueueState(nextThread, prevThread, state.queueSnapshotVersion);
      }
      syncAuthoritativeRequests(nextThread, threadId);
      if (
        prevThread &&
        Object.hasOwn(prevThread, "goal") &&
        Object.hasOwn(liveStore.thread, "goal") &&
        JSON.stringify(prevThread.goal ?? null) !== JSON.stringify(nextThread.goal ?? null)
      ) {
        state.goalVersion = (state.goalVersion || 0) + 1;
        state.notifiedGoal = nextThread.goal ?? null;
      }
      state.thread = nextThread;
    }
    if (allowMetaOnly && !liveStore.hydrated) {
      return true;
    }
    const detached: any = isDetachedWindow();
    if (!detached && !(!liveStore.hydrated && state.historyInitialized && state.turns.size > 0 && liveStore.turns.size === 0)) {
      state.turns = cloneTurnsMap(liveStore.turns, (turn: any) => !legacySentDisplayTurn(turn));
    }
    if (!detached && (liveStore.hydrated || (liveStore.transcriptEvents?.size || 0) > 0 || state.transcriptEvents.size === 0)) {
      state.transcriptEvents.clear();
      for (const [k, v] of liveStore.transcriptEvents || []) state.transcriptEvents.set(k, v);
    }
    if (!detached && (liveStore.hydrated || (liveStore.partialItems?.size || 0) > 0)) {
      state.partialItems.clear();
      if (liveStore.partialItems?.size) {
        for (const key of liveStore.partialItems) state.partialItems.add(key);
      }
    }
    if (Array.isArray(liveStore.claudeOrder)) state.claudeOrder = [...liveStore.claudeOrder];
    if (claudeThreadId(threadId) && Array.isArray(liveStore.sessionPlan)) state.sessionPlan = liveStore.sessionPlan;
    if (liveStore.hydrated) {
      if (!detached && Object.hasOwn(liveStore, "olderCursor")) {
        windowController.setOlderCursor(liveStore.olderCursor ?? null);
      }
      state.knownTurnCount = liveStore.knownTurnCount ?? state.knownTurnCount;
      state.sideHistoryVersion = liveStore.sideHistoryVersion ?? state.sideHistoryVersion;
      const nextAvailability: any = state.thread ? resolveAvailabilityFromThread(state.thread) : "active";
      const nextFreshness: any = liveStore.syncState === "live" ? "fresh" : "stale";
      if (!fromLiveEvent || !state.historyInitialized || state.lifecycle.availability !== nextAvailability || state.lifecycle.freshness !== nextFreshness) {
        dispatchLifecycle({ type: "HYDRATE_LIVE", thread: state.thread, syncState: liveStore.syncState });
      }
    }
    // ARCH-004 Phase 4（结构性不变量）：DETACHED 期间数据面（turns/transcriptEvents/partialItems/olderCursor）冻结，
    // 版本面（turnVersions/itemVersions/turnFieldVersions/claudeOrderVersion）及同步水位线必须严格耦合保持冻结，
    // 防止后台 turn/completed 或 claude/history/updated 提前污染 state.turnVersions > readVersion 触发 history.js 误过滤蒸发。
    if (!detached) {
      const storeReplaced = !isSameLiveStoreLineage(liveStore, syncedLiveStoreRef);
      const currentRev: any = liveStore.touchRevision || 0;
      const hasNewTouches: any = storeReplaced
        ? Boolean(liveStore.touchedTurns?.size || liveStore.touchedItems?.size || liveStore.touchedFields?.size)
        : currentRev > syncedLiveTouchRevision;
      if (hasNewTouches) {
        const sinceRev: any = storeReplaced ? 0 : syncedLiveTouchRevision;
        const nextVer: any = ++state.messageVersion;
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
    }
    return true;
  }

  function scheduleSessionPoll(): any {
    clearTimeout(pollTimer);
    pollTimer = null;
    if (!allowPoll || !activeThreadId() || isDisposed() || !isVisible() || !isPaneOnline() || document.hidden || getPageLeaving() || isEnded()) return;
    const allowed: any = panePollingEnabled(paneMode, activeThreadId(), state.thread);
    if (!allowed) return;
    // 与原关联会话保持一致：仅在当前面板可见且在线时每 2 秒只读补齐，隐藏/后台/关闭标签立即停止。
    pollTimer = setTimeout(async () => {
      pollTimer = null;
      if (!allowPoll || !activeThreadId() || isDisposed() || !isVisible() || !isPaneOnline() || document.hidden || getPageLeaving() || !isScopeValid()) return;
      try {
        await reloadSessionThread();
      } catch {}
      scheduleSessionPoll();
    }, 2000);
  }

  function scheduleSessionReload(delay: any = 180, { skipInitialHistoryIfFresh = false }: any = {}): any {
    if (!activeThreadId() || isDisposed() || !isVisible() || !isScopeValid()) return;
    if (reloadTimer != null) {
      // 合并窗口内只要存在非指纹跳过的全量刷新请求，就降级为完整重读，避免漏拉历史。
      if (!skipInitialHistoryIfFresh) reloadSkipHistoryIfFresh = false;
      return;
    }
    reloadSkipHistoryIfFresh = skipInitialHistoryIfFresh === true;
    reloadTimer = setTimeout(() => {
      const skipHistory: any = reloadSkipHistoryIfFresh;
      reloadTimer = null;
      reloadSkipHistoryIfFresh = false;
      if (activeThreadId() && !isDisposed() && isVisible() && isScopeValid()) {
        void reloadSessionThread({ skipInitialHistoryIfFresh: skipHistory }).catch(() => {});
      }
    }, delay);
  }

  function abortHistoryRead(reason: any = ""): any {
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

  function abortJumpRead(reason: any = ""): any {
    if (!jumpRequest) return;
    const prevJump: any = jumpRequest;
    jumpRequest = null;
    if (prevJump.controller) {
      if (reason && typeof DOMException === "function") prevJump.controller.abort(new DOMException(reason, "AbortError"));
      else prevJump.controller.abort();
    }
  }

  function abortReads(reason: any = "读取已取消"): any {
    stopPolling();
    abortJumpRead(reason);
    abortHistoryRead(reason);
    historyRequest = null;
    const prevThreadReq: any = threadRequest;
    threadRequest = null;
    if (prevThreadReq?.controller) {
      if (reason && typeof DOMException === "function") prevThreadReq.controller.abort(new DOMException(reason, "AbortError"));
      else prevThreadReq.controller.abort();
    }
    const prevQueueReq: any = queueRequest;
    queueRequest = null;
    if (prevQueueReq?.controller) {
      if (reason && typeof DOMException === "function") prevQueueReq.controller.abort(new DOMException(reason, "AbortError"));
      else prevQueueReq.controller.abort();
    }
    onSyncHistoryButtons?.();
  }

  function applyPaneQueueSnapshot(
    messages?: any,
    edits?: any,
    snapshot: any = null,
    { authoritative = false, readVersion = null, threadId = null, render = true, syncLive = true, broadcast = true }: any = {},
  ): any {
    const targetId: any = threadId || activeThreadId();
    if (!targetId || targetId !== activeThreadId() || !Array.isArray(messages)) {
      return { decision: "ignore", applied: false, needsReload: false, removedMessage: false, sentDisplayChanged: false };
    }
    const retired: any = ensureRetiredQueueEpochs();
    const hadKnownQueue: any = (state.thread?.id === targetId && Array.isArray(state.thread.queuedMessages)) || Array.isArray(state.notifiedQueue);
    const previousMessages: any =
      state.thread?.id === targetId && Array.isArray(state.thread.queuedMessages)
        ? state.thread.queuedMessages
        : Array.isArray(state.notifiedQueue)
          ? state.notifiedQueue
          : [];
    const previousEdits: any =
      state.thread?.id === targetId && Array.isArray(state.thread.queuedEdits)
        ? state.thread.queuedEdits
        : Array.isArray(state.notifiedQueueEdits)
          ? state.notifiedQueueEdits
          : [];
    const removedMessage: any = queueSnapshotRemovedMessage(previousMessages, messages);
    const hadUnconfirmed: any = previousMessages.some(isQueueMessageUnconfirmed);
    const hasUnconfirmed: any = messages.some(isQueueMessageUnconfirmed);
    const evaluation: any = evaluateQueueSnapshot({
      currentVersion: state.queueSnapshotVersion,
      retiredEpochs: retired,
      snapshot,
      authoritative,
      readVersion,
      currentQueueVersion: state.queueVersion,
    });
    const sameVersionEnrich: any =
      evaluation.decision === "ignore" &&
      isVersionedQueueSnapshot(state.queueSnapshotVersion) &&
      isVersionedQueueSnapshot(snapshot) &&
      state.queueSnapshotVersion.queueEpoch === snapshot.queueEpoch &&
      snapshot.queueRevision === state.queueSnapshotVersion.queueRevision &&
      (hasRicherQueueAttachments(previousMessages, messages) || hasRicherQueueEditAttachments(previousEdits, edits));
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
    const editReadinessChanged: any =
      hasUnconfirmed && state.thread?.id === targetId && (state.thread.messageEditReady === true || state.thread.editableMessage != null);
    if (state.thread?.id === targetId) {
      const queuePatch: any = {
        queuedMessages: messages,
        ...(Array.isArray(edits) ? { queuedEdits: edits } : {}),
        ...(evaluation.nextVersion ? { queueEpoch: evaluation.nextVersion.queueEpoch, queueRevision: evaluation.nextVersion.queueRevision } : {}),
        ...(editReadinessChanged ? { messageEditReady: false, editableMessage: null } : {}),
      };
      state.thread = {
        ...state.thread,
        ...queuePatch,
      };
      if (syncLive) mirrorThreadMetaToLiveStore(queuePatch, { broadcast, syncQueue: true });
    }
    rememberThreadDisplay({ id: targetId, queuedMessages: messages, queueSnapshotVersion: state.queueSnapshotVersion });
    const sentDisplayChanged: any = reconcileSentMessageDisplays(targetId, messages);
    const hookResult: any =
      onQueueSnapshotApplied?.({
        threadId: targetId,
        messages,
        edits,
        snapshot,
        removedMessage,
        sentDisplayChanged,
        editReadinessChanged,
        render,
      }) || null;
    if (render) {
      onSyncTabState?.();
      if (isVisible()) {
        if (hookResult?.handledQueueRender !== true) onRenderQueueArea?.();
        if (editReadinessChanged && hookResult?.handledQueueRender !== true) onUpdateComposer?.();
        if (editReadinessChanged || sentDisplayChanged || messages.some((message: any) => confirmedSendDisplayFor(message, targetId))) {
          onScheduleMessages?.();
        }
      } else {
        state.pendingRenderDirty = true;
      }
    }
    const snapshotHasAuthoritativeEditReady = typeof snapshot?.messageEditReady === "boolean";
    // 队列未移除消息但原地从 sending/unknown 退回 paused/queued，或空闲会话下隐藏 direct-* 状态推高 queueRevision 时，
    // 同步触发轻量详情重载以对齐服务端 messageEditReady / editableMessage。
    const unconfirmedSettledInPlace: any = hadUnconfirmed && !hasUnconfirmed && !snapshotHasAuthoritativeEditReady;
    const hiddenQueueMutatedOnIdle: any =
      hadKnownQueue &&
      !authoritative &&
      !sameVersionEnrich &&
      !snapshotHasAuthoritativeEditReady &&
      !isActiveThread() &&
      !hasUnconfirmed &&
      sameVisibleQueueMessages(previousMessages, messages) &&
      sameVisibleQueueEdits(previousEdits, edits);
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
      queueSnapshotVersion: state.queueSnapshotVersion,
    };
  }

  function mergeThreadReadQueue(latest?: any, readVersion?: any): any {
    if (!latest) return { decision: "ignore", needsReload: false };
    const targetId: any = latest.id;
    const preserveCurrentQueue = () => {
      const preservedQueue: any =
        state.thread?.id === targetId && Array.isArray(state.thread.queuedMessages)
          ? state.thread.queuedMessages
          : Array.isArray(state.notifiedQueue)
            ? state.notifiedQueue
            : null;
      if (preservedQueue) {
        latest.queuedMessages = preservedQueue;
        if (preservedQueue.some(isQueueMessageUnconfirmed)) {
          latest.messageEditReady = false;
          latest.editableMessage = null;
        }
      }
      const preservedEdits: any =
        state.thread?.id === targetId && Array.isArray(state.thread.queuedEdits)
          ? state.thread.queuedEdits
          : Array.isArray(state.notifiedQueueEdits)
            ? state.notifiedQueueEdits
            : null;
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
    const retired: any = ensureRetiredQueueEpochs();
    const previousMessages: any =
      state.thread?.id === targetId && Array.isArray(state.thread.queuedMessages)
        ? state.thread.queuedMessages
        : Array.isArray(state.notifiedQueue)
          ? state.notifiedQueue
          : [];
    const removedMessage: any = queueSnapshotRemovedMessage(previousMessages, latest.queuedMessages);
    const evaluation: any = evaluateQueueSnapshot({
      currentVersion: state.queueSnapshotVersion,
      retiredEpochs: retired,
      snapshot: latest,
      authoritative: true,
      readVersion,
      currentQueueVersion: state.queueVersion,
    });
    const previousEdits: any =
      state.thread?.id === targetId && Array.isArray(state.thread.queuedEdits)
        ? state.thread.queuedEdits
        : Array.isArray(state.notifiedQueueEdits)
          ? state.notifiedQueueEdits
          : [];
    const sameVersionEnrich: any =
      evaluation.decision === "ignore" &&
      isVersionedQueueSnapshot(state.queueSnapshotVersion) &&
      isVersionedQueueSnapshot(latest) &&
      state.queueSnapshotVersion.queueEpoch === latest.queueEpoch &&
      latest.queueRevision === state.queueSnapshotVersion.queueRevision &&
      (hasRicherQueueAttachments(previousMessages, latest.queuedMessages) || hasRicherQueueEditAttachments(previousEdits, latest.queuedEdits));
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
      const sentDisplayChanged: any = reconcileSentMessageDisplays(targetId, latest.queuedMessages);
      onQueueSnapshotApplied?.({
        threadId: targetId,
        messages: latest.queuedMessages,
        edits: latest.queuedEdits,
        snapshot: latest,
        removedMessage,
        sentDisplayChanged,
        render: false,
      });
      return { decision: "apply", needsReload: false };
    }
    preserveCurrentQueue();
    return { decision: evaluation.decision, needsReload: evaluation.decision === "needsReload" };
  }

  async function reloadPaneQueue(): Promise<any> {
    const threadId: any = activeThreadId();
    const epoch: any = activeBindingEpoch();
    const scope: any = activeScope();
    if (!threadId || !scope || isDisposed() || !isScopeValid() || threadDeleted(threadId)) return;
    if (queueRequest && queueRequest.threadId === threadId && queueRequest.epoch === epoch && queueRequest.scope === scope) {
      queueRequest.again = true;
      return queueRequest.promise;
    }
    queueRequest?.controller?.abort();
    const controller: any = typeof AbortController === "function" ? new AbortController() : null;
    const generation: any = foregroundReadGeneration;
    const request: any = { threadId, epoch, scope, generation, controller, again: false, promise: null };
    request.promise = (async () => {
      let needsReloadRetries: any = 0;
      const maxNeedsReloadRetries = 2;
      do {
        if (!isForegroundReadCurrent(request, { requireNotDisposed: true })) return;
        request.again = false;
        const readVersion: any = state.queueVersion;
        const result: any = await api("/api/read/queue", { threadId }, undefined, controller?.signal);
        if (!isForegroundReadCurrent(request, { requireNotDisposed: true })) return;
        if (!Array.isArray(result?.queuedMessages)) return;
        const versioned: any = isVersionedQueueSnapshot(result);
        if (readVersion === state.queueVersion || versioned) {
          const outcome: any = applyPaneQueueSnapshot(result.queuedMessages, result.queuedEdits, result, {
            authoritative: true,
            readVersion,
            threadId,
          });
          // 仅在读请求在途期间发生并发变化（readVersion !== state.queueVersion）导致 needsReload 时有上限重试；
          // 若服务端在队列未变时持续返回无版本快照，不陷入 0ms 无限死循环。
          if (outcome.needsReload && readVersion !== state.queueVersion && needsReloadRetries < maxNeedsReloadRetries) {
            needsReloadRetries += 1;
            request.again = true;
          }
        }
      } while (request.again && isForegroundReadCurrent(request, { requireNotDisposed: true }));
    })();
    queueRequest = request;
    try {
      await request.promise;
    } finally {
      if (queueRequest === request) queueRequest = null;
    }
  }

  function hasInFlightRead(): any {
    return Boolean(threadRequest || historyRequest || historyController);
  }

  function getInFlightReadState(): any {
    return {
      historyInFlight: Boolean(historyRequest || historyController),
      historyLatestPending: historyRequest?.latestPending === true,
      threadInFlight: Boolean(threadRequest),
      reloadTimerPending: reloadTimer != null,
    };
  }

  function effectiveThreadForMissingCheck(): any {
    const ephemeral: any = state.thread?.ephemeral ?? state.lifecycle?.ephemeral;
    if (state.thread) {
      return typeof ephemeral === "boolean" && state.thread.ephemeral !== ephemeral ? { ...state.thread, ephemeral } : state.thread;
    }
    return typeof ephemeral === "boolean" ? { ephemeral } : null;
  }

  function handleMissingOrExpired(error?: any, targetThreadId: any = activeThreadId()): any {
    const threadId: any = targetThreadId || activeThreadId();
    const msg: any = typeof error?.message === "string" ? error.message : "";
    const code: any = Number(error?.code);
    const ephemeral: any = state.thread?.ephemeral ?? state.lifecycle?.ephemeral;
    // 未加载过正文的 404 unknown thread / no rollout 走 missing 占位（支持点击“重新检查”）；
    // 其余临时侧边缺失证据（410 / side_thread_expired / 503 / 中文404 / 已有正文）统一进 SIDE_EXPIRED 保留正文与草稿。
    const isUnknownNeverLoaded: any =
      code === 404 && state.turns.size === 0 && /(?:unknown thread:|no rollout found for thread id |session not found|trajectory not found)/i.test(msg);
    const isExpiredError: any = effectiveSideMode() && ephemeral !== false && !isUnknownNeverLoaded;
    if (isExpiredError) {
      dispatchLifecycle(
        {
          type: "SIDE_EXPIRED",
          mode: effectiveSideMode() ? "side" : paneMode,
          threadEphemeral: ephemeral,
          hasTurns: state.turns.size > 0,
          message: msg,
        },
        { threadId },
      );
      return;
    }
    // 经由 THREAD_MISSING 的声明式 effects 统一清空已缓存消息、共享 liveStore 与实时交互态，
    // 确保 history-view 进入 renderPlaceholder 展示错误态与“重新检查”入口，锁定输入区并释放 30 秒 sidePresence 租约。
    dispatchLifecycle({ type: "THREAD_MISSING", message: msg }, { threadId });
  }

  async function fetchSessionHistory(
    older: any = false,
    itemsTurnId: any = null,
    { expectedEpoch = null, replaceDetachedWindow = false }: any = {},
  ): Promise<any> {
    const threadId: any = activeThreadId();
    const epoch: any = activeBindingEpoch();
    const scope: any = activeScope();
    if (!threadId || !scope || (expectedEpoch != null && expectedEpoch !== epoch)) {
      return { ok: false, reason: "unavailable" };
    }
    if (!isScopeValid() || !isVisible() || getPageLeaving() || document.hidden || threadDeleted(threadId) || !canSessionReadHistory(state.lifecycle)) {
      return { ok: false, reason: "unavailable" };
    }
    const generation: any = foregroundReadGeneration;
    if ((older || itemsTurnId) && state.transcriptChecking) {
      return { ok: false, reason: "unavailable" };
    }
    if (historyRequest?.generation === generation && historyRequest.threadId === threadId && historyRequest.epoch === epoch && historyRequest.scope === scope) {
      if (!older) historyRequest.latestPending = true;
      return historyRequest.promise;
    }
    const request: any = { threadId, epoch, scope, generation, latestPending: false, promise: null };
    request.promise = Promise.resolve().then(async () => {
      let lastOutcome: any = { ok: false, reason: "unavailable" };
      let shouldReplaceDetached: any = replaceDetachedWindow === true;
      do {
        if (
          !isScopeValid() ||
          scope !== activeScope() ||
          generation !== foregroundReadGeneration ||
          !isVisible() ||
          getPageLeaving() ||
          !isBindingCurrent(threadId, epoch) ||
          !canSessionReadHistory(state.lifecycle)
        ) {
          return { ok: false, reason: "aborted_or_stale" };
        }
        request.latestPending = false;
        lastOutcome = await readSessionHistoryPage(older, itemsTurnId, generation, threadId, epoch, scope, {
          replaceDetachedWindow: shouldReplaceDetached,
        });
        older = false;
        itemsTurnId = null;
        shouldReplaceDetached = false;
      } while (
        request.latestPending &&
        isScopeValid() &&
        scope === activeScope() &&
        isVisible() &&
        !getPageLeaving() &&
        // 用户要求删除成功后不再弹旧读取错误；成功与失败必须核对同一会话、授权及读取代次。
        generation === foregroundReadGeneration &&
        isBindingCurrent(threadId, epoch) &&
        canSessionReadHistory(state.lifecycle)
      );
      return lastOutcome;
    });
    historyRequest = request;
    try {
      return await request.promise;
    } finally {
      if (historyRequest === request) historyRequest = null;
    }
  }

  function resolveOverlayActiveIds(liveStore?: any, threadId?: any): any {
    const activeTurnId: any = state.thread?.activeTurnId || liveStore?.thread?.activeTurnId || null;
    const isSubagentView: any = state.thread?.viewKind === "subagent" || liveStore?.thread?.viewKind === "subagent";
    const passiveActiveTurnId: any = isSubagentView
      ? null
      : state.thread?.passiveActiveTurnId || state.notifiedPassiveTurnId || liveStore?.thread?.passiveActiveTurnId || null;
    // 若 liveStore（或实时状态通知）已携带权威 passiveActiveTurnId 而 state.thread 尚未同步，
    // 须在进入 mergeHistoryTurn 前同步到 state.thread，使 history.js 识别 AGY 被动续跑防截断保护。
    if (!isSubagentView && passiveActiveTurnId) {
      if (state.thread && typeof state.thread === "object") {
        if (state.thread.passiveActiveTurnId !== passiveActiveTurnId) {
          state.thread = { ...state.thread, passiveActiveTurnId };
        }
      } else if (liveStore?.thread?.id === threadId) {
        state.thread = { ...liveStore.thread, passiveActiveTurnId };
      } else if (threadId) {
        state.thread = { id: threadId, passiveActiveTurnId };
      }
    }
    return { activeTurnId, passiveActiveTurnId };
  }

  function isActiveOrPreviewLiveTurn(liveTurnId?: any, liveTurn?: any, { activeTurnId = null, passiveActiveTurnId = null }: any = {}): any {
    if (!liveTurnId || !liveTurn || typeof liveTurn !== "object" || legacySentDisplayTurn(liveTurn)) return false;
    if (liveTurn.status === "inProgress") return true;
    if (Boolean(activeTurnId) && liveTurnId === activeTurnId && !TERMINAL_TURN_STATUSES.has(liveTurn.status)) {
      return true;
    }
    if (state.thread?.viewKind !== "subagent" && Boolean(passiveActiveTurnId) && liveTurnId === passiveActiveTurnId) {
      return true;
    }
    if (
      Boolean(liveTurn._nativeUserId) &&
      !liveTurn._nativeDone &&
      ["inProgress", "pending", "unknown"].includes(liveTurn.status) &&
      Array.isArray(liveTurn.items) &&
      liveTurn.items.some((it: any) => it?._nativePreview === true || (typeof it?.id === "string" && it.id.startsWith("native-live-")))
    ) {
      return true;
    }
    return false;
  }

  function collectTurnPartialKeys(partialSet?: any, turnId?: any): any {
    const keys: any = [];
    if (!partialSet?.size || !turnId) return keys;
    const prefix = `${turnId}:`;
    for (const key of partialSet) {
      if (typeof key === "string" && key.startsWith(prefix)) keys.push(key);
    }
    return keys;
  }

  function restoreTranscriptEventsFromLiveStore(liveStore?: any): any {
    if (!(liveStore?.transcriptEvents instanceof Map)) return;
    if (!liveStore.hydrated && liveStore.transcriptEvents.size === 0) return;
    state.transcriptEvents.clear();
    for (const [key, entry] of liveStore.transcriptEvents) {
      state.transcriptEvents.set(key, entry);
    }
  }

  function appendOverlayTurnsToClaudeOrder(overlayTurnIds?: any, version?: any): any {
    if (Array.isArray(state.claudeOrder) && overlayTurnIds.length > 0) {
      const existingOrder = new Set<any>(state.claudeOrder);
      let orderChanged: any = false;
      for (const id of overlayTurnIds) {
        if (!id || !state.turns.has(id) || existingOrder.has(id)) continue;
        state.claudeOrder.push(id);
        existingOrder.add(id);
        orderChanged = true;
      }
      if (orderChanged) {
        state.claudeOrderVersion = Math.max(state.claudeOrderVersion || 0, version || state.messageVersion || 0);
        if (Number.isInteger(state.knownTurnCount)) {
          state.knownTurnCount = Math.max(state.knownTurnCount, state.claudeOrder.length);
        }
      }
    }
    if (Number.isInteger(state.knownTurnCount) && state.turns.size > state.knownTurnCount) {
      state.knownTurnCount = state.turns.size;
    }
  }

  /**
   * 路径 A（`returnToLiveTail -> readSessionHistoryPage({ replaceDetachedWindow: true })`）：
   * 在清空分离窗口 `state.turns`/`state.partialItems` 之后、调用 `historyMod.applyHistoryPageToState` 之前，
   * 将共享 `liveStore` 中需要保留的实时尾叠加层轮次预灌入 `state`，统一借由 `applyHistoryPageToState -> mergeHistoryTurn`
   * 完成单调合并（同 ID 绝不截断且允许服务端终态自然推进，未落盘尾轮严格置于尾部不破坏 `refreshedTopCursor`）。
   */
  function seedLiveTailOverlayBeforeHistoryApply({ scope, threadId, result, readVersion, liveStoreAtStart = null, liveTouchRevAtStart = 0 }: any): any {
    if (!scope || !threadId) return { overlayTurnIds: [], elevatedVersion: null };
    const liveStore: any = getLiveThreadStore(scope, threadId);
    if (!(liveStore?.turns instanceof Map) || liveStore.turns.size === 0) {
      return { overlayTurnIds: [], elevatedVersion: null };
    }
    const activeIds: any = resolveOverlayActiveIds(liveStore, threadId);
    const pageTurns: any = Array.isArray(result?.data) ? result.data : [];
    const serverTurnById = new Map<any, any>();
    for (const turn of pageTurns) {
      if (turn?.id) serverTurnById.set(turn.id, turn);
    }
    const windowLastTurnId: any = pageTurns.find((t: any) => typeof t?.id === "string" && t.id)?.id || null;
    const maxWindowTurnSeq: any = computeMaxWindowTurnSeq(pageTurns);
    const authoritativeTurnIds: any = Array.isArray(result?.turnIds) ? new Set<any>(result.turnIds) : null;
    const claudeOrder: any = Array.isArray(state.claudeOrder) ? state.claudeOrder : Array.isArray(liveStore.claudeOrder) ? liveStore.claudeOrder : null;
    const liveEntries: any = [...liveStore.turns.entries()];
    let lastSharedIdx: any = -1;
    for (let i: any = 0; i < liveEntries.length; i++) {
      if (serverTurnById.has(liveEntries[i][0])) lastSharedIdx = i;
    }
    const afterStartProbe: any = createLiveStoreTouchProbe(liveStore, liveStoreAtStart, liveTouchRevAtStart);
    const sinceDetachedProbe: any = createLiveStoreTouchProbe(liveStore, syncedLiveStoreRef, syncedLiveTouchRevision);
    let elevatedVersion: any = null;
    const ensureElevatedVersion = () => {
      if (elevatedVersion === null) elevatedVersion = ++state.messageVersion;
      return elevatedVersion;
    };

    const overlayTurnIds: any = [];
    for (let idx: any = 0; idx < liveEntries.length; idx++) {
      const [liveTurnId, liveTurn] = liveEntries[idx];
      if (!liveTurnId || !liveTurn || typeof liveTurn !== "object" || legacySentDisplayTurn(liveTurn)) continue;
      const serverTurn: any = serverTurnById.get(liveTurnId) || null;
      const inPage = serverTurn !== null;
      const isActiveOrPreview: any = isActiveOrPreviewLiveTurn(liveTurnId, liveTurn, activeIds);
      const touchedAfterStart: any = afterStartProbe.isTurnTouchedAfter(liveTurnId);
      const touchedSinceDetached: any = sinceDetachedProbe.isTurnTouchedAfter(liveTurnId);
      const touchedInLiveStore: any = Boolean(liveStore.touchedTurns?.has?.(liveTurnId));
      // 本地已终态而服务端快照仍未终态（如 Claude _nativeUserId 滞后快照）时，必须提升版本防倒退；
      // 反向（服务端已终态而本地仍 inProgress）保持不提升，自然采纳服务端终态不死锁。
      const liveCompletedVsServerPending: any =
        TERMINAL_TURN_STATUSES.has(liveTurn.status) && Boolean(serverTurn) && !TERMINAL_TURN_STATUSES.has(serverTurn.status);
      const anyItemTouchedAfterStart: any =
        Array.isArray(liveTurn.items) &&
        liveTurn.items.some((item: any) => typeof item?.id === "string" && item.id && afterStartProbe.isItemTouchedAfter(`${liveTurnId}:${item.id}`));
      const elevatedFields: any = [];
      for (const field of ["diff", "plan"]) {
        if (afterStartProbe.isFieldTouchedAfter(`${liveTurnId}:${field}`)) elevatedFields.push(field);
      }

      const include: any = inPage
        ? isActiveOrPreview ||
          touchedAfterStart ||
          liveCompletedVsServerPending ||
          (touchedInLiveStore && TERMINAL_TURN_STATUSES.has(liveTurn.status)) ||
          anyItemTouchedAfterStart ||
          elevatedFields.length > 0
        : (isActiveOrPreview || touchedAfterStart || touchedSinceDetached) &&
          canIncludeUnpersistedTailTurn({
            turnId: liveTurnId,
            turn: liveTurn,
            idx,
            lastSharedIdx,
            authoritativeTurnIds,
            claudeOrder,
            windowLastTurnId,
            maxWindowTurnSeq,
            source: "liveStore",
            liveStoreSyncState: liveStore.syncState,
            touchedAfterStart,
            touchedSinceDetached,
          });
      if (!include) continue;

      const cloned: any = cloneLiveTurnForOverlay(liveTurn);
      state.turns.set(liveTurnId, cloned);
      for (const key of collectTurnPartialKeys(liveStore.partialItems, liveTurnId)) {
        state.partialItems.add(key);
      }
      overlayTurnIds.push(liveTurnId);

      const elevateTurn: any = inPage ? touchedAfterStart || liveCompletedVsServerPending : true;
      const turnVersion: any = elevateTurn ? ensureElevatedVersion() : readVersion;
      state.turnVersions.set(liveTurnId, turnVersion);
      if (Array.isArray(cloned.items)) {
        for (const item of cloned.items) {
          if (typeof item?.id !== "string" || !item.id) continue;
          const itemKey = `${liveTurnId}:${item.id}`;
          const itemVersion: any = elevateTurn || afterStartProbe.isItemTouchedAfter(itemKey) ? ensureElevatedVersion() : readVersion;
          state.itemVersions.set(itemKey, itemVersion);
        }
      }
      for (const field of elevatedFields) {
        state.turnFieldVersions.set(`${liveTurnId}:${field}`, ensureElevatedVersion());
      }
    }
    return { overlayTurnIds, elevatedVersion };
  }

  /**
   * 路径 B（`jumpToTurn` 安全进入 `LIVE_TAIL`）：
   * 在 `applyTurnsAroundWindow` 覆盖 `state.turns` 前，从共享 `liveStore` 与（未处于分离窗时的）`state.turns`
   * 统一采集实时尾叠加层候选轮次及对应 `partialItems`/版本提升信息。
   */
  function collectLiveTailOverlayCandidatesForJump({
    scope,
    threadId,
    result = null,
    unpacked,
    wasDetached,
    readVersion,
    liveStoreAtStart = null,
    liveTouchRevAtStart = 0,
  }: any): any {
    const candidates = new Map<any, any>();
    const liveStore: any = scope && threadId ? getLiveThreadStore(scope, threadId) : null;
    const activeIds: any = resolveOverlayActiveIds(liveStore, threadId);
    const aroundTurns: any = Array.isArray(unpacked?.turns) ? unpacked.turns : [];
    const aroundTurnById = new Map<any, any>();
    for (const turn of aroundTurns) {
      if (turn?.id) aroundTurnById.set(turn.id, turn);
    }
    let windowLastTurnId: any = null;
    for (let i: any = aroundTurns.length - 1; i >= 0; i--) {
      if (typeof aroundTurns[i]?.id === "string" && aroundTurns[i].id) {
        windowLastTurnId = aroundTurns[i].id;
        break;
      }
    }
    const maxWindowTurnSeq: any = computeMaxWindowTurnSeq(aroundTurns);
    const authoritativeTurnIds: any = Array.isArray(result?.turnIds) ? new Set<any>(result.turnIds) : null;

    if (liveStore?.turns instanceof Map && liveStore.turns.size > 0) {
      const claudeOrder: any = Array.isArray(state.claudeOrder) ? state.claudeOrder : Array.isArray(liveStore.claudeOrder) ? liveStore.claudeOrder : null;
      const liveEntries: any = [...liveStore.turns.entries()];
      let lastSharedIdx: any = -1;
      for (let i: any = 0; i < liveEntries.length; i++) {
        if (aroundTurnById.has(liveEntries[i][0])) lastSharedIdx = i;
      }
      const afterStartProbe: any = createLiveStoreTouchProbe(liveStore, liveStoreAtStart, liveTouchRevAtStart);
      const sinceDetachedProbe: any = createLiveStoreTouchProbe(liveStore, syncedLiveStoreRef, syncedLiveTouchRevision);
      for (let idx: any = 0; idx < liveEntries.length; idx++) {
        const [liveTurnId, liveTurn] = liveEntries[idx];
        if (!liveTurnId || !liveTurn || typeof liveTurn !== "object" || legacySentDisplayTurn(liveTurn)) continue;
        const serverTurn: any = aroundTurnById.get(liveTurnId) || null;
        const inAround = serverTurn !== null;
        const isActiveOrPreview: any = isActiveOrPreviewLiveTurn(liveTurnId, liveTurn, activeIds);
        const touchedAfterStart: any = afterStartProbe.isTurnTouchedAfter(liveTurnId);
        const touchedSinceDetached: any = sinceDetachedProbe.isTurnTouchedAfter(liveTurnId);
        const touchedInLiveStore: any = Boolean(liveStore.touchedTurns?.has?.(liveTurnId));
        const liveCompletedVsServerPending: any =
          TERMINAL_TURN_STATUSES.has(liveTurn.status) && Boolean(serverTurn) && !TERMINAL_TURN_STATUSES.has(serverTurn.status);
        const elevatedItemKeys = new Set<any>();
        if (Array.isArray(liveTurn.items)) {
          for (const item of liveTurn.items) {
            if (typeof item?.id !== "string" || !item.id) continue;
            const itemKey = `${liveTurnId}:${item.id}`;
            if (afterStartProbe.isItemTouchedAfter(itemKey)) elevatedItemKeys.add(itemKey);
          }
        }
        const elevatedFields = new Set<any>();
        for (const field of ["diff", "plan"]) {
          if (afterStartProbe.isFieldTouchedAfter(`${liveTurnId}:${field}`)) elevatedFields.add(field);
        }
        const include: any = inAround
          ? isActiveOrPreview ||
            touchedAfterStart ||
            liveCompletedVsServerPending ||
            (touchedInLiveStore && TERMINAL_TURN_STATUSES.has(liveTurn.status)) ||
            elevatedItemKeys.size > 0 ||
            elevatedFields.size > 0
          : (isActiveOrPreview || touchedAfterStart || (wasDetached && touchedSinceDetached)) &&
            canIncludeUnpersistedTailTurn({
              turnId: liveTurnId,
              turn: liveTurn,
              idx,
              lastSharedIdx,
              authoritativeTurnIds,
              claudeOrder,
              windowLastTurnId,
              maxWindowTurnSeq,
              source: "liveStore",
              liveStoreSyncState: liveStore.syncState,
              touchedAfterStart,
              touchedSinceDetached,
            });
        if (!include) continue;
        candidates.set(liveTurnId, {
          turn: cloneLiveTurnForOverlay(liveTurn),
          partialKeys: collectTurnPartialKeys(liveStore.partialItems, liveTurnId),
          elevateTurn: inAround ? touchedAfterStart || liveCompletedVsServerPending : true,
          elevatedItemKeys,
          elevatedFields,
        });
      }
    }

    if (!wasDetached && state.turns instanceof Map && state.turns.size > 0) {
      const stateClaudeOrder: any = Array.isArray(state.claudeOrder) ? state.claudeOrder : null;
      const stateEntries: any = [...state.turns.entries()];
      let stateLastSharedIdx: any = -1;
      for (let i: any = 0; i < stateEntries.length; i++) {
        if (aroundTurnById.has(stateEntries[i][0])) stateLastSharedIdx = i;
      }
      for (let idx: any = 0; idx < stateEntries.length; idx++) {
        const [tid, turn] = stateEntries[idx];
        if (!tid || !turn || typeof turn !== "object" || legacySentDisplayTurn(turn) || candidates.has(tid)) continue;
        const serverTurn: any = aroundTurnById.get(tid) || null;
        const inAround = serverTurn !== null;
        const isActiveOrPreview: any = isActiveOrPreviewLiveTurn(tid, turn, activeIds);
        const stateTurnNewer = (state.turnVersions.get(tid) || 0) > readVersion;
        const localCompletedVsServerPending: any =
          TERMINAL_TURN_STATUSES.has(turn.status) && Boolean(serverTurn) && !TERMINAL_TURN_STATUSES.has(serverTurn.status);
        const elevatedItemKeys = new Set<any>();
        if (Array.isArray(turn.items)) {
          for (const item of turn.items) {
            if (typeof item?.id !== "string" || !item.id) continue;
            const itemKey = `${tid}:${item.id}`;
            if ((state.itemVersions.get(itemKey) || 0) > readVersion) elevatedItemKeys.add(itemKey);
          }
        }
        const elevatedFields = new Set<any>();
        for (const field of ["diff", "plan"]) {
          if ((state.turnFieldVersions.get(`${tid}:${field}`) || 0) > readVersion) elevatedFields.add(field);
        }
        const include: any = inAround
          ? isActiveOrPreview || stateTurnNewer || localCompletedVsServerPending || elevatedItemKeys.size > 0 || elevatedFields.size > 0
          : (isActiveOrPreview || stateTurnNewer) &&
            canIncludeUnpersistedTailTurn({
              turnId: tid,
              turn,
              idx,
              lastSharedIdx: stateLastSharedIdx,
              authoritativeTurnIds,
              claudeOrder: stateClaudeOrder,
              windowLastTurnId,
              maxWindowTurnSeq,
              source: "state",
              stateTurnNewer,
            });
        if (!include) continue;
        candidates.set(tid, {
          turn: cloneLiveTurnForOverlay(turn),
          partialKeys: collectTurnPartialKeys(state.partialItems, tid),
          elevateTurn: inAround ? stateTurnNewer || localCompletedVsServerPending : true,
          elevatedItemKeys,
          elevatedFields,
        });
      }
    }
    return candidates;
  }

  /**
   * 将 `collectLiveTailOverlayCandidatesForJump` 采集的实时尾轮次单调合并入已落位的 `turnsAround` 窗口：
   * - 同 ID 命中：暂置 live 轮次并写入版本/partialItems 后调用 `historyMod.mergeHistoryTurn` 做单调合并（保留 `turnSeq`）；
   * - 未落盘新尾轮：写入尾部并统一推进 `turnVersions`、`itemVersions`、`partialItems`、`claudeOrder` 与 `knownTurnCount`。
   */
  function mergeLiveTailOverlayIntoJumpWindow({ candidates, readVersion }: any): any {
    if (!(candidates instanceof Map) || candidates.size === 0) return false;
    let elevatedVersion: any = null;
    const ensureElevatedVersion = () => {
      if (elevatedVersion === null) elevatedVersion = ++state.messageVersion;
      return elevatedVersion;
    };
    const appendedTurnIds: any = [];
    for (const [liveTurnId, entry] of candidates) {
      for (const key of entry.partialKeys) state.partialItems.add(key);
      if (state.turns.has(liveTurnId)) {
        const aroundSnapshot: any = state.turns.get(liveTurnId);
        state.turns.set(liveTurnId, entry.turn);
        const turnVersion: any = entry.elevateTurn ? ensureElevatedVersion() : readVersion;
        state.turnVersions.set(liveTurnId, turnVersion);
        if (Array.isArray(entry.turn.items)) {
          for (const item of entry.turn.items) {
            if (typeof item?.id !== "string" || !item.id) continue;
            const itemKey = `${liveTurnId}:${item.id}`;
            const itemVersion: any = entry.elevateTurn || entry.elevatedItemKeys.has(itemKey) ? ensureElevatedVersion() : readVersion;
            state.itemVersions.set(itemKey, itemVersion);
          }
        }
        if (entry.elevatedFields?.size) {
          for (const field of entry.elevatedFields) {
            state.turnFieldVersions.set(`${liveTurnId}:${field}`, ensureElevatedVersion());
          }
        }
        const merged: any = historyMod.mergeHistoryTurn(aroundSnapshot, readVersion, { state });
        const withSeq: any =
          Number.isInteger(aroundSnapshot?.turnSeq) && aroundSnapshot.turnSeq >= 0 && merged?.turnSeq !== aroundSnapshot.turnSeq
            ? { ...merged, turnSeq: aroundSnapshot.turnSeq }
            : merged;
        state.turns.set(liveTurnId, withSeq);
      } else {
        state.turns.set(liveTurnId, entry.turn);
        const nextVer: any = ensureElevatedVersion();
        state.turnVersions.set(liveTurnId, nextVer);
        if (Array.isArray(entry.turn.items)) {
          for (const item of entry.turn.items) {
            if (typeof item?.id !== "string" || !item.id) continue;
            state.itemVersions.set(`${liveTurnId}:${item.id}`, nextVer);
          }
        }
        if (entry.elevatedFields?.size) {
          for (const field of entry.elevatedFields) {
            state.turnFieldVersions.set(`${liveTurnId}:${field}`, nextVer);
          }
        }
        appendedTurnIds.push(liveTurnId);
      }
    }
    if (appendedTurnIds.length > 0) {
      appendOverlayTurnsToClaudeOrder(appendedTurnIds, elevatedVersion ?? state.messageVersion);
    }
    return true;
  }

  async function readSessionHistoryPage(
    older?: any,
    itemsTurnId?: any,
    generation?: any,
    threadId?: any,
    epoch?: any,
    scope: any = activeScope(),
    { replaceDetachedWindow = false }: any = {},
  ): Promise<any> {
    if (
      !isScopeValid() ||
      !scope ||
      scope !== activeScope() ||
      !isVisible() ||
      getPageLeaving() ||
      document.hidden ||
      generation !== foregroundReadGeneration ||
      !isBindingCurrent(threadId, epoch) ||
      threadDeleted(threadId) ||
      !canSessionReadHistory(state.lifecycle)
    ) {
      return { ok: false, reason: "unavailable" };
    }
    const itemTurn: any = itemsTurnId ? state.turns.get(itemsTurnId) : null;
    if ((itemsTurnId && !itemTurn?.itemsNextCursor) || (older && !itemsTurnId && !windowController.olderCursor)) {
      return { ok: false, reason: "unavailable" };
    }
    state.historyLoading = true;
    const latestPage: any = !older && !itemsTurnId;
    const replacingDetached: any = replaceDetachedWindow === true && latestPage;
    state.historyLoadingTurnId = itemsTurnId;
    state.historyLoadingOlder = older;
    state.historyLoadingVersion = epoch;
    state.historyAutoFailed = false;
    dispatchLifecycle({ type: "HISTORY_LOADING_START", latestPage });
    onSyncHistoryButtons?.();
    if (!state.historyInitialized) onRenderMessages?.(true);
    const readVersion: any = state.messageVersion;
    const liveStoreAtStart: any = replacingDetached ? getLiveThreadStore(scope, threadId) : null;
    const liveTouchRevAtStart: any = liveStoreAtStart ? liveStoreAtStart.touchRevision || 0 : 0;
    const checkingCached: any = state.transcriptChecking && latestPage;
    const mediaReadVersion: any = setMessageImageReadSequence(messageImageReadSequence + 1);
    const initialIds = new Set<any>(state.turns.keys());
    const controller = new AbortController();
    const historyStartedAt: any = typeof performance !== "undefined" ? performance.now() : Date.now();
    if (recordDiagnostics) recordDiagnostic("remote.history", { phase: "request" });
    historyController = controller;
    const cursorAnchor: any = itemTurn?.itemsCursorAnchor || itemTurn?.items?.[0]?.id;
    try {
      const lightInitialPage: any = latestPage && (antigravityThreadId(threadId) || claudeThreadId(threadId));
      const payload: any = itemsTurnId
        ? {
            threadId,
            turnId: itemsTurnId,
            itemCursor: itemTurn.itemsNextCursor,
            turnStatus: itemTurn.status,
            turnStartedAt: itemTurn.startedAt,
            turnCompletedAt: itemTurn.completedAt,
          }
        : {
            threadId,
            cursor: older ? windowController.olderCursor : null,
            // AGY 与 Claude 首次加载仅拉取最近 4 轮以大幅缩短首屏延迟，上翻更早消息时继续按默认分页无缝补齐。
            ...(lightInitialPage ? { limit: 4 } : {}),
          };
      let result: any;
      for (let attempt: any = 0; attempt < 2; attempt++) {
        try {
          result = await api("/api/read/history", payload, undefined, controller.signal);
          break;
        } catch (error: any) {
          if (
            attempt ||
            !error?.responseReadFailed ||
            controller.signal.aborted ||
            !isScopeValid() ||
            !isBindingCurrent(threadId, epoch) ||
            threadDeleted(threadId)
          )
            throw error;
        }
      }
      if (
        controller.signal.aborted ||
        generation !== foregroundReadGeneration ||
        !isScopeValid() ||
        scope !== activeScope() ||
        !isBindingCurrent(threadId, epoch) ||
        threadDeleted(threadId) ||
        !canSessionReadHistory(state.lifecycle)
      ) {
        return { ok: false, reason: "aborted_or_stale" };
      }
      if (!Array.isArray(result?.data)) throw new Error("会话历史返回格式无效");
      if (itemsTurnId && (result.scope !== "items" || result.turnId !== itemsTurnId)) throw new Error("会话消息分页归属无效");
      if (!state.historyInitialized && latestPage && result.data.length > 0 && !isMarkdownRendererReady()) {
        // 本机回环等极快首屏场景下，历史页可能早于并行预热中的 Markdown 渲染器返回；
        // 最多等待 80ms 汇合以实现首帧直接输出正式排版，超时则降级纯文本且立即重检代次/取消态。
        await waitForMarkdownRenderer(80);
        if (
          controller.signal.aborted ||
          generation !== foregroundReadGeneration ||
          !isScopeValid() ||
          scope !== activeScope() ||
          !isBindingCurrent(threadId, epoch) ||
          threadDeleted(threadId) ||
          !canSessionReadHistory(state.lifecycle)
        ) {
          return { ok: false, reason: "aborted_or_stale" };
        }
      }
      // 用户要求新开 Claude 页面显示完整会话的最新任务，翻旧页也不能回到旧清单；
      // 用户要求 Antigravity 遵循 agy 原生单轮 update_steps 语义，按轮次展示 turn.plan；仅 Claude 维护会话级 sessionPlan。
      if (claudeThreadId(threadId)) {
        const liveStoreForPlan: any = replacingDetached ? getLiveThreadStore(scope, threadId) : null;
        const planTouchedAfterStart: any =
          replacingDetached && createLiveStoreTouchProbe(liveStoreForPlan, liveStoreAtStart, liveTouchRevAtStart).isFieldTouchedAfter("$session:plan");
        if (planTouchedAfterStart && Array.isArray(liveStoreForPlan?.sessionPlan)) {
          // ARCH-004 Phase 4：DETACHED 回到最新尾挂起期间收到更新的 sessionPlan，优先采纳 liveStore 最新计划并推进字段版本防倒覆。
          state.sessionPlan = liveStoreForPlan.sessionPlan;
          state.turnFieldVersions.set("$session:plan", ++state.messageVersion);
        } else if (Array.isArray(result.sessionPlan) && (state.turnFieldVersions.get("$session:plan") || 0) <= readVersion) {
          state.sessionPlan = result.sessionPlan;
          state.turnFieldVersions.set("$session:plan", readVersion);
        }
      } else if (state.sessionPlan !== null) {
        state.sessionPlan = null;
      }
      const beforeApply: any = onBeforeApplyHistoryPage
        ? onBeforeApplyHistoryPage({ result, threadId, latestPage, historyInitialized: state.historyInitialized })
        : null;
      if (beforeApply?.skip) return { ok: false, reason: "skipped" };
      const wakeEditReceipt: any = beforeApply?.wakeEditReceipt || null;
      let overlaySeedResult: any = null;
      if (replacingDetached) {
        // ARCH-004 Phase 4 / ARCH-R11：仅在服务端返回有效最新尾页后原子切回 live-tail 并清空分离旧窗口，
        // 随后在 applyHistoryPageToState 之前同步 liveStore.transcriptEvents 并预灌共享 liveStore 实时尾叠加层。
        windowController.returnToLiveTail();
        state.turns.clear();
        state.partialItems.clear();
        state.followMessages = true;
        restoreTranscriptEventsFromLiveStore(getLiveThreadStore(scope, threadId));
        overlaySeedResult = seedLiveTailOverlayBeforeHistoryApply({
          scope,
          threadId,
          result,
          readVersion,
          liveStoreAtStart,
          liveTouchRevAtStart,
        });
      }
      const { order, skippedDetached } = historyMod.applyHistoryPageToState(result, {
        threadId,
        older,
        itemsTurnId,
        latestPage,
        checkingCached: replacingDetached ? false : checkingCached,
        readVersion,
        mediaReadVersion,
        initialIds: replacingDetached ? new Set<any>() : initialIds,
        cursorAnchor,
        protectedIds: getProtectedTurnIds?.() || null,
        state,
        windowController,
        onEphemeral: () => {
          if (state.thread?.id === threadId) state.thread = { ...state.thread, ephemeral: true };
          onEphemeral?.({ threadId, result });
        },
        onLatestPageSnapshot: onLatestPageSnapshot ? (pageData: any) => onLatestPageSnapshot(pageData, result) : null,
      });
      if (skippedDetached) {
        // 分离历史窗口期间不把后台最新页覆盖或拉回底部，也不标已读。
        return { ok: false, reason: "detached_skipped" };
      }
      if (!itemsTurnId && Array.isArray(order)) {
        state.knownTurnCount = order.length;
      } else if (latestPage && windowController.olderCursor == null) {
        state.knownTurnCount = state.turns.size;
      }
      if (replacingDetached && overlaySeedResult?.overlayTurnIds?.length) {
        appendOverlayTurnsToClaudeOrder(overlaySeedResult.overlayTurnIds, overlaySeedResult.elevatedVersion ?? state.messageVersion);
      }
      const wasInitialized: any = state.historyInitialized;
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
          durationMs: (typeof performance !== "undefined" ? performance.now() : Date.now()) - historyStartedAt,
        });
      }
      syncLiveStore({ markFresh: latestPage, broadcast: true });
      if (onAfterHistoryPage) {
        if (!isDetachedWindow()) {
          onAfterHistoryPage({ result, threadId, latestPage, older, itemsTurnId, wasInitialized, wakeEditReceipt });
        }
      } else if (!isDetachedWindow() && latestPage && paneMode === "side" && isVisible() && !isActiveThread() && state.thread?.hasUnreadTurn === true) {
        onMarkVisibleRead?.(!wasInitialized);
      }
      return { ok: true, applied: true };
    } catch (error: any) {
      if (controller.signal.aborted || generation !== foregroundReadGeneration) {
        return { ok: false, reason: "aborted_or_stale" };
      }
      if (recordDiagnostics) {
        recordDiagnostic("remote.history", {
          phase: "failure",
          durationMs: (typeof performance !== "undefined" ? performance.now() : Date.now()) - historyStartedAt,
          errorType: error?.name || "Error",
          reason: Number.isFinite(error?.code) ? "http-error" : "network-error",
        });
      }
      if (
        controller.signal.aborted ||
        !isScopeValid() ||
        scope !== activeScope() ||
        !isBindingCurrent(threadId, epoch) ||
        threadDeleted(threadId) ||
        !canSessionReadHistory(state.lifecycle)
      ) {
        return { ok: false, reason: "aborted_or_stale" };
      }
      if (onMissingThread) {
        const handledMissing: any = await onMissingThread(threadId, error);
        if (handledMissing) return { ok: false, reason: "missing_thread", error };
      } else if (isMissingThreadErrorForSession(error, threadId, effectiveSideMode() ? "side" : paneMode, effectiveThreadForMissingCheck(), activeScope())) {
        handleMissingOrExpired(error, threadId);
        return { ok: false, reason: "missing_thread", error };
      }
      if (latestPage) state.latestHistoryReadFailed = true;
      if (isRecoverySilent?.()) {
        state.historyAutoFailed = false;
        return { ok: false, reason: "read_failed", error };
      }
      state.historyAutoFailed = true;
      const initializedBefore: any = state.historyInitialized;
      if (!replacingDetached) {
        const syncing: any = isSessionStoreSyncingError(error);
        const errMessage: any = syncing
          ? sessionStoreSyncingMessage(error)
          : paneMode === "main"
            ? `最新消息加载失败：${error?.message || "读取会话历史失败"}`
            : error?.message || "读取会话历史失败";
        if (!initializedBefore || latestPage) {
          dispatchLifecycle({
            type: "HISTORY_FAILED",
            latestPage,
            message: errMessage,
            errorCode: syncing ? SESSION_STORE_SYNCING_ERROR_CODE : "",
          });
          onRenderMessages?.(true);
        }
      }
      onHistoryReadFailed?.(threadId, error, { latestPage, itemsTurnId, initialized: initializedBefore });
      return { ok: false, reason: "read_failed", error };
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

  function syncLoadedThreadToLiveStore(scope: any, threadId: any, latest: any): void {
    // 立刻同步已存在的 liveStore.thread 与队列版本状态，避免等待 historyRead 期间到达无关实时事件
    // （如 thread/tokenUsage/updated）经 pullStateFromLiveStore 用旧快照覆写刚提交的 latest。
    const existingLive: any = scope ? getLiveThreadStore(scope, threadId) : null;
    if (!existingLive) return;
    if (!(existingLive.retiredQueueEpochs instanceof Set)) existingLive.retiredQueueEpochs = new Set<any>();
    for (const retiredEpoch of state.retiredQueueEpochs || []) existingLive.retiredQueueEpochs.add(retiredEpoch);
    const mergedLiveThread: any = { ...latest };
    const liveVer: any = isVersionedQueueSnapshot(existingLive.queueSnapshotVersion) ? existingLive.queueSnapshotVersion : null;
    if (state.queueSnapshotVersion) {
      const liveQueueEval: any = evaluateQueueSnapshot({
        currentVersion: liveVer,
        retiredEpochs: existingLive.retiredQueueEpochs,
        snapshot: state.queueSnapshotVersion,
        authoritative: true,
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

  function reconcileAndCommitThreadRead(threadId: any, incomingLatest: any, versions: any): any {
    let latest: any = incomingLatest;
    const { readVer, usageVer, runtimeVer, goalVer, queueVer, compactionVer, questionVer, fastVer, readMarkVer, transcriptReadVer, requestsReadVersion } =
      versions;
    const readSnapshot: any = {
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
      questionChanged: questionVer !== state.questionVersion,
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
      readMarkChanged: readMarkVer !== (state.readMarkVersion ?? 0),
    });
    const queueReadOutcome: any = mergeThreadReadQueue(latest, queueVer);
    if (onReconcileThread) {
      const reconciled: any = onReconcileThread(latest, state.thread, readSnapshot);
      if (reconciled && typeof reconciled === "object") latest = reconciled;
    }
    latest.compaction = normalizeCompaction(
      compactionVer === compactionVersion ? reconcileCompaction(threadId, latest.compaction) : currentCompaction(threadId),
    );
    if (Array.isArray(latest.transcriptEvents)) {
      replaceTranscriptEvents(latest.transcriptEvents, transcriptReadVer, {
        targetMap: state.transcriptEvents,
        versionsMap: state.itemVersions,
      });
    }
    mergeBlockingRequestsRead(threadId, latest, requestsReadVersion);
    if (readSnapshot.questionChanged && Array.isArray(state.notifiedQuestions)) {
      replaceApprovalRequests(latest, state.notifiedQuestions, "async");
      syncAsyncQuestionsInBlockingState(threadId, state.notifiedQuestions);
    }
    state.thread = latest;
    return { latest, readSnapshot, queueReadOutcome };
  }

  function resolvePostThreadHistoryRead(scope: any, threadId: any, epoch: any, latest: any, useLiveFreshSkip: any, currentHistoryRead: any): any {
    if (useLiveFreshSkip && !isDetachedWindow()) {
      const currentLive: any = scope ? getLiveThreadStore(scope, threadId) : null;
      if (currentLive) currentLive.thread = { ...latest };
      const liveIds: any = currentLive?.turns ? [...currentLive.turns.keys()] : [];
      const lastLiveId: any = liveIds.at(-1) || null;
      const currentRealIds: any = [...state.turns.keys()].filter((turnId: any) => !turnId.startsWith("remote-confirmed-turn:"));
      const lastLiveIndex: any = lastLiveId ? currentRealIds.indexOf(lastLiveId) : -1;
      const addedTurns: any =
        lastLiveIndex >= 0
          ? currentRealIds.slice(lastLiveIndex + 1).length
          : currentLive
            ? currentRealIds.filter((turnId: any) => !currentLive.turns?.has(turnId)).length
            : 0;
      const effectiveStore: any = currentLive
        ? {
            ...currentLive,
            turns: state.turns,
            knownTurnCount: Number.isInteger(currentLive.knownTurnCount) ? currentLive.knownTurnCount + addedTurns : currentLive.knownTurnCount,
          }
        : null;
      const matched: any = liveThreadMatchesFingerprint(effectiveStore, latest);
      if (matched !== true || currentLive?.syncState !== "live") {
        // 补拉前必须开启 transcriptChecking 并中止在途上翻旧页请求，
        // 确保历史合并清理断层旧缓存并重设 nextCursor，不被过期分页结果覆盖。
        dispatchLifecycle({ type: "MARK_STALE" });
        if (state.historyLoadingOlder || state.historyLoadingTurnId != null) abortHistoryRead();
        return fetchSessionHistory(false, null, { expectedEpoch: epoch });
      }
      return currentHistoryRead;
    }
    if (!currentHistoryRead && !isDetachedWindow()) {
      return fetchSessionHistory(false, null, { expectedEpoch: epoch });
    }
    return currentHistoryRead;
  }

  function finalizeAfterThreadAndHistory(request: any, currentCheck: any, canFinalizeExpired: any, latest: any, threadId: any, epoch: any, readVer: any): void {
    if (onAfterThreadAndHistory) {
      onAfterThreadAndHistory(latest, { threadId, epoch, readVer, isCurrent: () => isForegroundReadCurrent(request, currentCheck) || canFinalizeExpired });
      return;
    }
    if (
      (isForegroundReadCurrent(request, currentCheck) || canFinalizeExpired) &&
      isVisible() &&
      !document.hidden &&
      writableMode &&
      state.historyInitialized &&
      !state.historyError &&
      !state.transcriptChecking &&
      !isActiveThread()
    ) {
      // 仅在存在未读且属于首次打开/切入标签，或用户贴底阅读时提交已读（含首次打开已退订/过期临时侧边消蓝点）；
      // 禁止常规 2 秒轮询无条件刷 POST /api/action/markRead 或消除上翻历史后的新未读提示。
      if (state.thread?.hasUnreadTurn === true) {
        const explicitOpen: any = pendingOpenRead;
        pendingOpenRead = false;
        if (explicitOpen || state.followMessages) {
          onMarkVisibleRead?.(explicitOpen);
        }
      } else {
        pendingOpenRead = false;
      }
    }
  }

  async function reloadSessionThread({
    allowMissingCheck = false,
    skipInitialHistoryIfFresh = false,
    expectedEpoch = null,
    initialSelection = false,
  }: any = {}): Promise<any> {
    const threadId: any = activeThreadId();
    const epoch: any = activeBindingEpoch();
    const scope: any = activeScope();
    if (!threadId || (expectedEpoch != null && expectedEpoch !== epoch)) return;
    const blockedByEnded = (allowMissing: any = allowMissingCheck) =>
      allowMissing
        ? isSessionHardEnded(state.lifecycle) ||
          state.thread?.sideThreadClosed === true ||
          (state.thread?.ephemeral !== false && (state.thread?.sideThreadExpired === true || state.thread?.sideIdleReleased === true))
        : isEnded();
    if (!isScopeValid() || !isVisible() || getPageLeaving() || document.hidden || threadDeleted(threadId) || blockedByEnded()) return;
    // 主动读取合并开始前已排队的定时刷新，避免 180ms 后重复发第二次请求；主动读取开始后的新刷新仍照常触发下一次。
    if (reloadTimer != null) {
      clearTimeout(reloadTimer);
      reloadTimer = null;
      reloadSkipHistoryIfFresh = false;
    }
    const generation: any = foregroundReadGeneration;
    if (threadRequest?.generation === generation && threadRequest.threadId === threadId && threadRequest.epoch === epoch && threadRequest.scope === scope) {
      threadRequest.again = true;
      threadRequest.nextAllowMissingCheck = threadRequest.nextAllowMissingCheck || allowMissingCheck;
      if (allowMissingCheck) threadRequest.allowMissingCheck = true;
      return threadRequest.promise;
    }
    const request: any = {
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
      promise: null,
    };
    const currentCheck: any = { requireVisible: true, isBlocked: () => blockedByEnded(request.allowMissingCheck) };
    request.promise = (async () => {
      let firstRun: any = true;
      do {
        if (!firstRun) {
          request.allowMissingCheck = request.nextAllowMissingCheck;
          request.nextAllowMissingCheck = false;
          request.skipInitialHistoryIfFresh = false;
          request.initialSelection = false;
        }
        firstRun = false;
        if (!isForegroundReadCurrent(request, currentCheck)) return;
        request.again = false;
        const versions: any = {
          readVer: ++state.threadReadVersion,
          usageVer: state.tokenUsageVersion,
          runtimeVer: state.statusVersion,
          goalVer: state.goalVersion,
          queueVer: state.queueVersion,
          compactionVer: compactionVersion,
          questionVer: state.questionVersion,
          fastVer: state.fastModeVersion,
          readMarkVer: state.readMarkVersion ?? 0,
          transcriptReadVer: state.messageVersion,
          requestsReadVersion: blockingRequestState(threadId).generation,
        };
        const { readVer, questionVer } = versions;
        const useLiveFreshSkip: any = request.skipInitialHistoryIfFresh && state.historyInitialized && !state.transcriptChecking;
        const skipHistoryForDetached: any = isDetachedWindow();
        // 缺失重查期间先等待 /api/read/thread 确认会话有效，再启动历史读取，
        // 防止并行 /api/read/history 抢先 200 写回 turns/liveStore 或在 /api/read/thread 报 500 时破坏缺失占位。
        // 命中 liveFresh 缓存切会话时先发 /api/read/thread 核对 historyFingerprint，一致则免发 /api/read/history。
        // 分离历史窗口（detached-window）期间同样跳过最新页重读，防止后台刷新清空或覆盖用户正在浏览的旧窗口。
        let historyRead: any =
          useLiveFreshSkip || skipHistoryForDetached
            ? Promise.resolve()
            : !canSessionReadHistory(state.lifecycle)
              ? null
              : fetchSessionHistory(false, null, { expectedEpoch: epoch });
        let latest: any;
        try {
          ({ thread: latest } = await api("/api/read/thread", { threadId }, undefined, request.controller.signal));
        } catch (error: any) {
          if (!isForegroundReadCurrent(request, currentCheck) || readVer !== state.threadReadVersion) return;
          if (onMissingThread) {
            const handledMissing: any = await onMissingThread(threadId, error, {
              awaitHistory: async () => {
                if (historyRead) {
                  abortHistoryRead();
                  await historyRead.catch(() => {});
                }
              },
              isStillCurrent: () => isForegroundReadCurrent(request, currentCheck) && readVer === state.threadReadVersion,
            });
            if (handledMissing) return;
          } else if (
            isMissingThreadErrorForSession(error, threadId, effectiveSideMode() ? "side" : paneMode, effectiveThreadForMissingCheck(), activeScope())
          ) {
            if (request.again && request.nextAllowMissingCheck) continue;
            if (historyRead) {
              abortHistoryRead();
              await historyRead.catch(() => {});
            }
            if (!isForegroundReadCurrent(request, currentCheck) || readVer !== state.threadReadVersion) return;
            if (request.again && request.nextAllowMissingCheck) continue;
            handleMissingOrExpired(error, threadId);
            return;
          }
          state.threadReadFailed = true;
          if (onThreadReadError?.(threadId, error, { epoch, initialSelection: request.initialSelection }) === true) {
            if (request.again && isForegroundReadCurrent(request, currentCheck)) continue;
            return;
          }
          if (request.again && isForegroundReadCurrent(request, currentCheck)) continue;
          throw error;
        }
        if (!isForegroundReadCurrent(request, currentCheck) || readVer !== state.threadReadVersion) return;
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
        const { latest: committedLatest, readSnapshot, queueReadOutcome } = reconcileAndCommitThreadRead(threadId, latest, versions);
        latest = committedLatest;
        syncLoadedThreadToLiveStore(scope, threadId, latest);
        if (queueReadOutcome.needsReload) {
          void reloadPaneQueue().catch((error: any) => onQueueReloadError?.(error, "队列正在重新核对"));
        }
        if (latest.sideThreadClosed === true && paneMode !== "main") {
          // 侧边已关闭且尚未首读完成时，先收尾在途历史读取再置 closed，避免 canSessionReadHistory=false 导致永久骨架屏。
          if (!state.historyInitialized) {
            if (!historyRead && canSessionReadHistory(state.lifecycle)) {
              historyRead = fetchSessionHistory(false, null, { expectedEpoch: epoch });
            }
            if (historyRead) await historyRead.catch(() => {});
          }
          if (!isForegroundReadCurrent(request, currentCheck)) return;
          dispatchLifecycle({ type: "THREAD_LOADED", thread: latest, requestId: readVer, historySettled: true }, { threadId, epoch });
          onSyncTabState?.(true);
          onRenderMessages?.(true);
          return;
        }
        const wasActiveBeforeThreadLoaded = !isSessionHardEnded(state.lifecycle);
        const { historyPromise: lifecycleHistoryRead } = dispatchLifecycle({ type: "THREAD_LOADED", thread: latest, requestId: readVer }, { threadId, epoch });
        if (lifecycleHistoryRead && !historyRead) historyRead = lifecycleHistoryRead;
        onSyncSubagentMetaBar?.();
        onThreadLoaded?.(latest);
        onThreadReadCommitted?.(latest, {
          threadId,
          epoch,
          readVer,
          initialSelection: request.initialSelection,
          liveFresh: useLiveFreshSkip,
          readSnapshot,
        });
        onSyncTabState?.();
        onSyncPresence?.();
        historyRead = resolvePostThreadHistoryRead(scope, threadId, epoch, latest, useLiveFreshSkip, historyRead);
        await historyRead;
        // 仅豁免刚由本轮首读切入 expired/idle_released 的 !blockedByEnded，完整保留 isForegroundReadCurrent() 其余 6 项守卫
        // 与 readVer 代次一致性，防止中途退订中止、面板隐藏、切页或换网后逃逸提交 syncLiveStore / markRead。
        const canFinalizeExpired: any =
          wasActiveBeforeThreadLoaded &&
          isSessionExpired(state.lifecycle) &&
          isScopeValid() &&
          isVisible() &&
          !getPageLeaving() &&
          !request.controller.signal.aborted &&
          generation === foregroundReadGeneration &&
          isBindingCurrent(threadId, epoch) &&
          scope === activeScope() &&
          readVer === state.threadReadVersion &&
          !isDisposed() &&
          !threadDeleted(threadId);
        if (!isForegroundReadCurrent(request, currentCheck) && !canFinalizeExpired) return;
        syncLiveStore({ broadcast: true });
        if (isDetachedWindow()) continue;
        finalizeAfterThreadAndHistory(request, currentCheck, canFinalizeExpired, latest, threadId, epoch, readVer);
      } while (request.again && isForegroundReadCurrent(request, currentCheck));
    })();
    threadRequest = request;
    try {
      await request.promise;
    } finally {
      if (threadRequest === request) threadRequest = null;
    }
  }

  function handleEvent(event?: any, rawParams?: any, { nativeError = null, ingestResult = null, editHandoff = null }: any = {}): any {
    const threadId: any = activeThreadId();
    if (!threadId || !isScopeValid() || !canSessionAcceptEvents(state.lifecycle)) return;
    const params: any = rawParams && typeof rawParams === "object" ? rawParams : event?.params || {};
    const method: any = event?.method || "";
    if (method === "claude/history/updated") {
      if (params.preview) {
        if (isDetachedWindow()) {
          // ARCH-004 Phase 4（Round 2 P2-1）：分离历史窗口收到 Claude 实时预览时，
          // 必须在 !ingestResult?.ingested 早退前无条件置位 hasNewer 并同步控件（不依赖 liveStore 是否为空），且跳过整页重绘。
          markDetachedHasNewer();
          onSyncWindowControls?.();
          onEventApplied?.(event, params, { nativeError, synced: false, ingestResult, editHandoff });
          return;
        }
        if (!ingestResult?.ingested) return;
      }
      const synced: any = pullStateFromLiveStore({ fromLiveEvent: true });
      if (!params.preview && state.thread?.id === threadId) {
        state.goalVersion++;
        state.notifiedGoal = state.thread.goal;
        if (state.thread.compaction) reconcileCompaction(threadId, state.thread.compaction);
        state.statusVersion++;
        state.notifiedStatus = state.thread.status;
        if (Array.isArray(params.thread?.queuedMessages)) {
          const queueOutcome: any = applyPaneQueueSnapshot(params.thread.queuedMessages, params.thread.queuedEdits, params.thread, {
            authoritative: false,
            threadId,
            render: false,
            syncLive: false,
            broadcast: false,
          });
          if (queueOutcome.needsReload) {
            void reloadPaneQueue().catch((error: any) => onQueueReloadError?.(error));
          }
        }
        if (Array.isArray(params.sessionPlan)) {
          state.sessionPlan = params.sessionPlan;
          // ARCH-004 Phase 4：DETACHED 期间版本面保持冻结，交由 liveStore.touchedFieldSeq 追踪。
          if (!isDetachedWindow()) {
            state.turnFieldVersions.set("$session:plan", Math.max(state.turnFieldVersions.get("$session:plan") || 0, state.messageVersion));
          }
        }
      }
      onSyncTabState?.();
      onSyncPresence?.();
      if (isDetachedWindow()) {
        // ARCH-004 Phase 4（Round 2 P2-1）：claude/history/updated 真实载荷携带 params.turns 数组与 params.metadataOnly；
        // 仅在非 metadataOnly 且存在实质内容轮次更新时才置位 hasNewer，纯元数据更新不误置 hasNewer；
        // 同时 DETACHED 下 state.turns 已冻结，一律跳过 onScheduleMessages 避免无效整页重绘。
        const hasSubstantiveTurns: any = params.metadataOnly !== true && Array.isArray(params.turns) && params.turns.length > 0;
        if (hasSubstantiveTurns) {
          markDetachedHasNewer();
          onSyncWindowControls?.();
        }
        const postResult: any = onEventApplied?.(event, params, { nativeError, synced, ingestResult, editHandoff }) || null;
        if (!isVisible()) {
          state.pendingRenderDirty = true;
          return;
        }
        if (postResult?.renderedSync === true) return;
        onUpdateComposer?.();
        return;
      }
      const postResult: any = onEventApplied?.(event, params, { nativeError, synced, ingestResult, editHandoff }) || null;
      if (!isDetachedWindow() && !params.preview && params.completed && writableMode && isVisible() && !document.hidden) {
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
      const next: any = mergeThreadMetaEvent(state.thread, method, params);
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
        dispatchLifecycle(
          {
            type: "SIDE_IDLE_RELEASED",
            mode: effectiveSideMode() ? "side" : paneMode,
            threadEphemeral: state.thread?.ephemeral ?? state.lifecycle?.ephemeral,
            paramEphemeral: params?.ephemeral,
            hasTurns: state.turns.size > 0,
          },
          { threadId, params },
        );
      }
      onEventApplied?.(event, params, { nativeError, synced: false, ingestResult });
      return;
    }
    if (method === "thread/status/changed") {
      state.statusVersion++;
      state.notifiedStatus = params.status;
      if (Object.hasOwn(params, "passiveActiveTurnId")) {
        state.notifiedPassiveTurnId = typeof params.passiveActiveTurnId === "string" && params.passiveActiveTurnId ? params.passiveActiveTurnId : null;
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
    const synced: any = pullStateFromLiveStore({ fromLiveEvent: true });
    if (state.thread?.id === threadId) {
      const prevThread: any = state.thread;
      const shouldApplyMeta: any = !synced || method === "thread/name/updated";
      if (shouldApplyMeta) {
        const nextThread: any = mergeThreadMetaEvent(prevThread, method, params, { nativeError });
        if (nextThread !== prevThread) {
          state.thread = nextThread;
          syncLiveStore({ broadcast: true });
        }
      }
    }

    onSyncTabState?.();
    onSyncPresence?.();
    const isDetachedStreamOrTurnEvent: any =
      Boolean(ingestResult?.pureStreamDelta) ||
      method === "turn/started" ||
      method === "turn/completed" ||
      method === "turn/plan/updated" ||
      method === "turn/diff/updated" ||
      (typeof method === "string" && method.startsWith("item/"));
    if (isDetachedWindow() && isDetachedStreamOrTurnEvent) {
      markDetachedHasNewer();
    }
    if (ingestResult?.createdNewDeltaItem && !isDetachedWindow()) {
      scheduleSessionReload(120);
    }
    const postResult: any = onEventApplied?.(event, params, { nativeError, synced, ingestResult, editHandoff }) || null;
    if (!isDetachedWindow() && writableMode && isVisible() && !document.hidden && method === "turn/completed") {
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
      const detachedTurnEvent: any = isDetachedWindow() && (method === "turn/started" || method === "turn/completed");
      if (detachedTurnEvent) {
        // ARCH-004 Phase 4（Round 2 P1-2）：DETACHED 模式下 state.turns 已冻结，
        // 无论 turn/started 或 turn/completed 是否命中窗内 turnId，一律短路跳过重绘并置位 hasNewer。
        markDetachedHasNewer();
        onSyncWindowControls?.();
      } else {
        onScheduleMessages?.();
      }
      // 主面板由 history.js 的 onEventApplied 在空闲/完成事件后调度重读；
      // 侧边与子智能体面板无 onEventApplied，仅对明确的终态/空闲状态触发轻量重读，
      // 并通过 skipInitialHistoryIfFresh 先查 /api/read/thread 核对 historyFingerprint，指纹一致时免发 /api/read/history。
      if (paneMode !== "main" && !detachedTurnEvent && isPaneOnline() && !isEnded() && !document.hidden && !getPageLeaving()) {
        if (method === "turn/completed" || nativeError?.terminal) {
          scheduleSessionReload(180, { skipInitialHistoryIfFresh: true });
        } else if (method === "thread/status/changed") {
          const raw: any = params?.status?.status || params?.status;
          const statusType: any = typeof raw === "string" ? raw : raw?.type;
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
    const isItemStreamOrLifecycleEvent: any =
      Boolean(ingestResult?.pureStreamDelta) ||
      (typeof method === "string" && method.startsWith("item/")) ||
      method === "turn/plan/updated" ||
      method === "turn/diff/updated";
    if (isDetachedWindow() && isItemStreamOrLifecycleEvent) {
      // ARCH-004 Phase 4（Round 2 P1-2）：DETACHED 模式下 state.turns 已冻结，
      // 所有 item/*、pureStreamDelta、turn/plan/updated、turn/diff/updated 无论是否命中窗内 turnId，
      // 一律短路跳过 onStreamItemUpdate 与 onScheduleMessages，仅置位 hasNewer 并同步回底控件。
      markDetachedHasNewer();
      onSyncWindowControls?.();
      return;
    }
    if (ingestResult?.pureStreamDelta) {
      const turnId: any = ingestResult.pureStreamDelta.turnId;
      const itemId: any = ingestResult.pureStreamDelta.item?.id;
      const turn: any = turnId ? state.turns.get(turnId) : null;
      const item: any = turn?.items?.find((entry: any) => entry.id === itemId) || ingestResult.pureStreamDelta.item;
      if (turnId && item) {
        onStreamItemUpdate?.(turnId, item);
        return;
      }
    }
    if (
      method === "item/delta" ||
      method === "item/agentMessage/delta" ||
      method === "item/reasoning/summaryTextDelta" ||
      method === "item/reasoning/textDelta" ||
      method === "item/commandExecution/outputDelta" ||
      method === "item/plan/delta"
    ) {
      const turnId: any = params.turnId || params.turn?.id;
      const turn: any = turnId ? state.turns.get(turnId) : null;
      const item: any = turn?.items?.find((entry: any) => entry.id === params.itemId) || null;
      if (turnId && item) {
        onStreamItemUpdate?.(turnId, item);
        return;
      }
    }
    onScheduleMessages?.();
  }

  function handleRequestsChanged(event?: any, params?: any, detail?: any): any {
    const threadId: any = activeThreadId();
    if (!threadId || !isScopeValid() || !canSessionAcceptEvents(state.lifecycle)) return;
    if (!pullStateFromLiveStore({ fromLiveEvent: true }) && state.thread?.id === threadId) {
      const nextThread: any = { ...state.thread };
      syncAuthoritativeRequests(nextThread, threadId);
      state.thread = nextThread;
    }
    onSyncTabState?.();
    const needsReload: any = !detail?.snapshot && !(event?.method === "serverRequest/resolved" && detail?.resolved);
    if (isVisible()) {
      onRequestsChanged?.(event, params, detail);
      onScheduleMessages?.();
      if (needsReload) scheduleSessionReload(120);
    } else {
      state.pendingRenderDirty = true;
    }
  }

  function handleAsyncQuestionsChanged(params?: any): any {
    const threadId: any = activeThreadId();
    if (!threadId || !isScopeValid() || !canSessionAcceptEvents(state.lifecycle)) return;
    const prevAsync: any = (state.thread?.requests || []).filter((req: any) => req?.method === "remote/requestUserInputAsync");
    state.questionVersion++;
    state.notifiedQuestions = Array.isArray(params?.requests) ? params.requests : null;
    if (Array.isArray(state.notifiedQuestions)) {
      syncAsyncQuestionsInBlockingState(threadId, state.notifiedQuestions);
    }
    if (!pullStateFromLiveStore({ fromLiveEvent: true }) && state.thread?.id === threadId) {
      const nextThread: any = { ...state.thread };
      syncAuthoritativeRequests(nextThread, threadId);
      state.thread = nextThread;
    }
    const nextAsync: any = Array.isArray(state.notifiedQuestions) ? state.notifiedQuestions : [];
    const removedAsyncQuestion: any = prevAsync.some((req: any) => !nextAsync.some((cur: any) => cur?.id === req?.id));
    onSyncTabState?.();
    if (isVisible()) {
      onAsyncQuestionsChanged?.(params, { removedAsyncQuestion });
      onScheduleMessages?.();
    } else {
      state.pendingRenderDirty = true;
    }
  }

  function handleQueueChanged(params?: any): any {
    const threadId: any = activeThreadId();
    if (!threadId || !isScopeValid() || !canSessionAcceptEvents(state.lifecycle)) return;
    if (!Array.isArray(params?.queuedMessages)) return;
    // events.js 已先通过 live-ingest 写入共享 liveStore，再向全部订阅面板逐个分发 queueChanged；
    // 这里传 broadcast: false 防止第 1 个面板同步广播抢跑截胡后续面板的 handleQueueChanged。
    const outcome: any = applyPaneQueueSnapshot(params.queuedMessages, params.queuedEdits, params, {
      authoritative: false,
      threadId,
      syncLive: false,
      broadcast: false,
    });
    if (outcome.needsReload) {
      void reloadPaneQueue().catch((error: any) => onQueueReloadError?.(error));
    }
  }

  function handleAnchoredCompaction(params?: any, { applied = false }: any = {}): any {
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

  function handleScheduledMessagesChanged(params?: any): any {
    if (!activeThreadId() || !isScopeValid() || !canSessionAcceptEvents(state.lifecycle)) return;
    const next: any = mergeThreadMetaEvent(state.thread, "remote/scheduledMessagesChanged", params);
    if (next !== state.thread) {
      state.thread = next;
      mirrorThreadMetaToLiveStore(
        {
          scheduledMessageSummary: next.scheduledMessageSummary,
          scheduledMessageRevision: next.scheduledMessageRevision,
        },
        { broadcast: false },
      );
    }
    onSyncTabState?.(true);
    if (isVisible()) onScheduledMessagesChanged?.(params);
  }

  function onSiblingStoreUpdate(event: any = null): any {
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

  /**
   * 双向随机跳定位至指定 `turnId` 或 `turnSeq`：
   * 1. 目标已在当前 `state.turns` 中时直接本地 Pin `"anchor"`、同步渲染并定位；
   * 2. 目标不在当前内存时调用 `/api/read/turnsAround` 进入 `detached-window`（禁止触发 `markThreadRead`、禁止开启底部跟随）；
   * 3. 竞态守卫（`signal.aborted` / 切会话 / `bindingEpoch` 变化）与空窗/未命中严格拦截，绝不误跳相邻轮次假报成功。
   */
  async function jumpToTurn({ turnId = null, turnSeq = null, signal = null, scroll = true }: any = {}): Promise<any> {
    const targetTurnId: any = typeof turnId === "string" && turnId.trim() ? turnId.trim() : null;
    const targetTurnSeq: any = Number.isInteger(turnSeq) && turnSeq >= 0 ? turnSeq : null;
    const shouldScroll = scroll !== false;
    if (!targetTurnId && targetTurnSeq === null) {
      return { ok: false, reason: "invalid_target" };
    }
    const threadId: any = activeThreadId();
    const epoch: any = activeBindingEpoch();
    const scope: any = activeScope();
    if (isDisposed() || !threadId || !scope || !isScopeValid() || threadDeleted(threadId)) {
      return { ok: false, reason: "disposed_or_unbound" };
    }
    if (signal?.aborted) {
      return { ok: false, reason: "aborted" };
    }

    // 1. 本地命中快路径（优先精确 turnId，其次显式携带 turnSeq 的本地轮次）
    let localTurn: any = targetTurnId ? state.turns.get(targetTurnId) || null : null;
    if (!localTurn && targetTurnSeq !== null) {
      for (const candidate of state.turns.values()) {
        if (candidate && Number.isInteger(candidate.turnSeq) && candidate.turnSeq === targetTurnSeq) {
          localTurn = candidate;
          break;
        }
      }
    }
    if (localTurn) {
      abortJumpRead("本地跳定位取代旧请求");
      state.followMessages = false;
      windowController?.setPinnedTurnIds?.("anchor", [localTurn.id]);
      onPrepareJumpTarget?.(localTurn.id, { scroll: shouldScroll });
      onRenderMessages?.(true);
      return {
        ok: true,
        mode: "local",
        turnId: localTurn.id,
        ...(Number.isInteger(localTurn.turnSeq) ? { turnSeq: localTurn.turnSeq } : {}),
      };
    }

    // 2. 远程 /api/read/turnsAround 跳入 detached-window（或安全衔接 live-tail）
    abortJumpRead("新跳定位请求取代旧请求");
    const readVersion: any = state.messageVersion;
    const liveStoreAtStart: any = getLiveThreadStore(scope, threadId);
    const liveTouchRevAtStart: any = liveStoreAtStart ? liveStoreAtStart.touchRevision || 0 : 0;
    const controller: any = typeof AbortController === "function" ? new AbortController() : null;
    const req: any = { threadId, epoch, scope, controller };
    jumpRequest = req;
    const onExternalAbort = () => {
      if (controller && !controller.signal.aborted) {
        if (typeof DOMException === "function") controller.abort(new DOMException("跳定位已取消", "AbortError"));
        else controller.abort();
      }
    };
    if (signal && typeof signal.addEventListener === "function") {
      signal.addEventListener("abort", onExternalAbort, { once: true });
    }
    const isStillCurrent = () =>
      !isDisposed() &&
      !getPageLeaving() &&
      isScopeValid() &&
      scope === activeScope() &&
      isBindingCurrent(threadId, epoch) &&
      !threadDeleted(threadId) &&
      !signal?.aborted &&
      !controller?.signal?.aborted &&
      jumpRequest === req;

    try {
      const requestParams: any = {
        ...(targetTurnId ? { turnId: targetTurnId } : {}),
        ...(targetTurnSeq !== null ? { turnSeq: targetTurnSeq } : {}),
        before: 12,
        after: 12,
      };
      const result: any = await callReadTurnsAround(threadId, requestParams, {
        signal: controller?.signal ?? signal ?? null,
        isSidePanel: paneMode !== "main",
      });
      if (!isStillCurrent()) {
        return { ok: false, reason: "aborted_or_stale" };
      }
      const unpacked: any = unpackTurnsAround(result);
      if (!unpacked.turns.length) {
        return { ok: false, reason: "not_found_or_unavailable" };
      }
      const matchedById: any = targetTurnId ? unpacked.turns.find((t: any) => t.id === targetTurnId) : null;
      const matchedBySeq: any =
        targetTurnSeq !== null && unpacked.anchorTurnSeq === targetTurnSeq
          ? unpacked.turns.find((t: any) => Number.isInteger(t.turnSeq) && t.turnSeq === targetTurnSeq)
          : null;
      const matchedTurn: any = matchedById || matchedBySeq || null;
      if (!matchedTurn) {
        return { ok: false, reason: "not_found_or_unavailable" };
      }
      const resolvedTurnId: any = matchedTurn.id;
      const resolvedTurnSeq: any = Number.isInteger(matchedTurn.turnSeq) ? matchedTurn.turnSeq : unpacked.anchorTurnSeq;

      const explicitOlderCursor: any = typeof result?.olderCursor === "string" && result.olderCursor ? result.olderCursor : null;
      // 仅校验窗口首轮 turnSeq，避免首轮缺 seq 或为 0 时向后跨取次轮 seq 导致上翻漏轮。
      const firstTurn: any = unpacked.turns[0];
      const firstTurnSeq: any = Number.isInteger(firstTurn?.turnSeq) && firstTurn.turnSeq > 0 ? firstTurn.turnSeq : null;
      const isIndexedCursorBackend: any = Boolean(claudeThreadId(threadId) || antigravityThreadId(threadId));
      const alignedOlderCursor: any = !unpacked.hasOlder
        ? null
        : explicitOlderCursor || (isIndexedCursorBackend && firstTurnSeq !== null ? String(firstTurnSeq) : null);
      // ARCH-004 Phase 4（结构性不变量）：进入 LIVE_TAIL 必须同时满足 hasNewer === false 且老历史游标与窗口首轮严格对齐
      // （已含首轮 / 后端显式返回 olderCursor / Claude·AGY 数字下标可由首轮 turnSeq 推导）。
      // 对于 Codex 等不透明游标后端，当 hasOlder === true 且缺失 olderCursor 时，严禁回填指向更晚窗口的旧游标污染 liveStore，
      // 须退入 DETACHED 窗口，由底部 .history-load-newer 与悬浮 .scroll-to-bottom 双出口经 returnToLiveTail 安全恢复。
      const canEnterLiveTail: any = unpacked.hasNewer === false && (!unpacked.hasOlder || alignedOlderCursor !== null);

      if (canEnterLiveTail) {
        abortHistoryRead("跳定位已触达最新尾，回归实时尾模式");
        const wasDetached: any = isDetachedWindow();
        const overlayCandidates: any = collectLiveTailOverlayCandidatesForJump({
          scope,
          threadId,
          result,
          unpacked,
          wasDetached,
          readVersion,
          liveStoreAtStart,
          liveTouchRevAtStart,
        });
        if (wasDetached) {
          restoreTranscriptEventsFromLiveStore(getLiveThreadStore(scope, threadId));
        }
        const applied: any = applyTurnsAroundWindow(state, result, { windowController });
        if (!applied.ok) {
          return { ok: false, reason: "not_found_or_unavailable" };
        }
        state.partialItems.clear();
        windowController.returnToLiveTail({
          olderCursor: alignedOlderCursor,
          hasOlder: unpacked.hasOlder,
          totalTurns: unpacked.totalTurns,
        });
        mergeLiveTailOverlayIntoJumpWindow({ candidates: overlayCandidates, readVersion });
        state.followMessages = false;
        windowController?.setPinnedTurnIds?.("anchor", [resolvedTurnId]);
        if (!state.historyInitialized) {
          dispatchLifecycle({ type: "HISTORY_LOADED", latestPage: true });
        }
        seedStreamPacerFromTurns(state.turns, streamKeyPrefix);
        onPrepareJumpTarget?.(resolvedTurnId, { scroll: shouldScroll });
        onRenderMessages?.(true);
        syncLiveStore({ markFresh: false, broadcast: true });
        onSyncWindowControls?.();
        return {
          ok: true,
          mode: WINDOW_MODES.LIVE_TAIL,
          turnId: resolvedTurnId,
          turnSeq: resolvedTurnSeq,
          hasOlder: applied.hasOlder,
          hasNewer: false,
          totalTurns: applied.totalTurns,
        };
      }

      abortHistoryRead("进入分离历史窗口");
      // ARCH-004 Phase 4（R5 根治）：从 LIVE_TAIL 进入 DETACHED 前始终锚定当前池中最新 liveStore 与 touchRevision，
      // 防止 rememberTranscript / 兄弟面板替换对象后携带陈旧水位进入分离窗导致退出时误判 touchedSinceDetached。
      if (!isDetachedWindow()) {
        const existingLive: any = getLiveThreadStore(scope, threadId);
        if (existingLive) syncLiveWatermark(existingLive);
      }
      state.followMessages = false;
      windowController.enterDetachedWindow({
        anchorTurnId: resolvedTurnId,
        anchorTurnSeq: resolvedTurnSeq,
        olderCursor: unpacked.hasOlder ? explicitOlderCursor : null,
        hasOlder: unpacked.hasOlder,
        hasNewer: unpacked.hasNewer,
        totalTurns: unpacked.totalTurns,
      });
      const applied: any = applyTurnsAroundWindow(state, result, { windowController });
      if (!applied.ok) {
        return { ok: false, reason: "not_found_or_unavailable" };
      }
      if (!state.historyInitialized) {
        dispatchLifecycle({ type: "HISTORY_LOADED", latestPage: false });
      }
      seedStreamPacerFromTurns(state.turns, streamKeyPrefix);
      onPrepareJumpTarget?.(resolvedTurnId, { scroll: shouldScroll });
      onRenderMessages?.(true);
      onSyncWindowControls?.();
      return {
        ok: true,
        mode: "detached",
        turnId: resolvedTurnId,
        turnSeq: resolvedTurnSeq,
        hasOlder: applied.hasOlder,
        hasNewer: applied.hasNewer,
        totalTurns: applied.totalTurns,
      };
    } catch (error: any) {
      if (signal?.aborted || controller?.signal?.aborted || error?.name === "AbortError") return { ok: false, reason: "aborted" };
      if (!isStillCurrent()) return { ok: false, reason: "aborted_or_stale" };
      if (isSessionStoreSyncingError(error)) {
        return {
          ok: false,
          reason: "session_store_syncing",
          errorCode: SESSION_STORE_SYNCING_ERROR_CODE,
          message: sessionStoreSyncingMessage(error),
          retryable: true,
          error,
        };
      }
      return { ok: false, reason: "not_found_or_unavailable", error };
    } finally {
      if (signal && typeof signal.removeEventListener === "function") {
        signal.removeEventListener("abort", onExternalAbort);
      }
      if (jumpRequest === req) jumpRequest = null;
    }
  }

  /**
   * 退出 `detached-window` 回到实时尾（`live-tail`）：
   * 先确认可读与备份原分离窗口快照，待服务端真正返回最新尾页后再原子切回 `live-tail`、替换 `state.turns` 并滚到底部；
   * 若不可读或读取失败，完整保留原分离窗口绝不白屏，且明确返回 `{ ok: false }`。
   */
  async function returnToLiveTail({ smooth = false }: any = {}): Promise<any> {
    const threadId: any = activeThreadId();
    const epoch: any = activeBindingEpoch();
    const scope: any = activeScope();
    if (isDisposed() || !threadId || !scope || !isScopeValid() || threadDeleted(threadId)) {
      return { ok: false, reason: "disposed_or_unbound" };
    }
    const hiddenDoc: any = typeof document !== "undefined" && Boolean(document?.hidden);
    if (!isVisible() || getPageLeaving() || hiddenDoc || !canSessionReadHistory(state.lifecycle)) {
      return { ok: false, reason: "unavailable" };
    }
    const wasDetached: any = isDetachedWindow();
    const prevSnapshot: any = wasDetached
      ? {
          mode: windowController.mode,
          anchorTurnId: windowController.anchorTurnId,
          anchorTurnSeq: windowController.anchorTurnSeq,
          hasOlder: windowController.hasOlder,
          hasNewer: windowController.hasNewer,
          totalTurns: windowController.totalTurns,
          turns: new Map<any, any>(state.turns),
          olderCursor: windowController.olderCursor,
          knownTurnCount: state.knownTurnCount,
          followMessages: state.followMessages,
        }
      : null;

    abortJumpRead("返回最新实时尾");
    abortHistoryRead("返回最新实时尾");
    if (historyRequest) {
      historyRequest.latestPending = false;
      historyRequest = null;
    }

    let readOutcome: any = null;
    try {
      readOutcome = await fetchSessionHistory(false, null, {
        expectedEpoch: epoch,
        replaceDetachedWindow: wasDetached,
      });
    } catch (error: any) {
      readOutcome = { ok: false, reason: "read_failed", error };
    }

    if (isDisposed() || !isBindingCurrent(threadId, epoch) || scope !== activeScope()) {
      return { ok: false, reason: "aborted_or_stale" };
    }
    if (readOutcome?.reason === "aborted_or_stale") {
      return { ok: false, reason: "aborted_or_stale" };
    }

    const failed: any = !readOutcome?.ok || state.latestHistoryReadFailed || isDetachedWindow();
    if (failed) {
      if (prevSnapshot && (windowController.mode !== prevSnapshot.mode || state.turns.size === 0)) {
        windowController.enterDetachedWindow({
          anchorTurnId: prevSnapshot.anchorTurnId,
          anchorTurnSeq: prevSnapshot.anchorTurnSeq,
          olderCursor: prevSnapshot.olderCursor,
          hasOlder: prevSnapshot.hasOlder,
          hasNewer: prevSnapshot.hasNewer,
          totalTurns: prevSnapshot.totalTurns,
        });
        state.turns = new Map<any, any>(prevSnapshot.turns);
        state.knownTurnCount = prevSnapshot.knownTurnCount;
        state.followMessages = prevSnapshot.followMessages;
        onRenderMessages?.(true);
      }
      return { ok: false, reason: readOutcome?.reason || "read_failed" };
    }

    // ARCH-004 Phase 4（结构性根治）：共享 liveStore 的实时尾叠加层已在 readSessionHistoryPage 的 replacingDetached 分支
    // 严格先于 applyHistoryPageToState / onRenderMessages / syncLiveStore / onAfterHistoryPage 完成单调合并，此处无需重复补写。
    windowController?.clearPinnedTurns?.("anchor");
    state.followMessages = true;
    onScrollToBottom?.({ smooth });
    return {
      ok: true,
      mode: WINDOW_MODES.LIVE_TAIL,
      wasDetached,
    };
  }

  function bindSiblingSubscription(threadId?: any): any {
    unsubscribeSibling();
    unsubscribeSibling = () => {};
    const scope: any = activeScope();
    if (!scope || !threadId) return;
    // 订阅同会话其他面板（主会话/侧边标签/子智能体）向 liveStore 发布的权威快照更新，实现多面板同会话实时同步。
    unsubscribeSibling = subscribeSessionStore(scope, threadId, paneId, onSiblingStoreUpdate);
  }

  function rebindThread(nextThreadId?: any): any {
    syncedLiveStoreRef = null;
    syncedLiveTouchRevision = 0;
    abortReads("切换会话");
    bindSiblingSubscription(nextThreadId);
  }

  bindSiblingSubscription(activeThreadId());

  function dispose(): any {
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
    jumpToTurn,
    returnToLiveTail,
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
    setPendingOpenRead: (value: any) => {
      pendingOpenRead = value === true;
    },
    dispose,
  };
}
