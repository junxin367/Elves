// 历史读取：主/侧共享的历史页合并、Claude/AGY 轮次退役与缓存裁剪、增量轮次合并，
// 以及主会话面板的宿主回调集；所有读取与主会话状态统一由 ConversationPane + SessionReader 持有。

import { preserveBackgroundTaskSnapshot } from "../../background-tasks.js";
import { createButton } from "../../ui/button.js";
import { $, element } from "../../ui/dom.js";
import { icon } from "../../ui/icons.js";
import { notice } from "../../ui/notice.js";
import {
  renderApprovals, renderMessages, renderSidebar, resolvePending, scheduleMessages,
  selectThread, updateComposer
} from "../../core/actions.js";
import { getMainConversationPane, readMainSessionState } from "../../core/pane-registry.js";
import { getPageLeaving, session, getSidebar } from "../../core/state.js";
import { transcriptCache } from "../../core/stores.js";
import { randomId } from "../../core/util.js";
import { recoverFailedInput } from "../composer/draft-restore.js";
import { updateContextUsage } from "../composer/metrics.js";
import { reconcileRemoteFastPreference } from "../composer/model-catalog.js";
import { reloadScheduledMessages } from "../composer/scheduled-message.js";
import { sending } from "../composer/send-state.js";
import {
  pendingOpenReadVersion, pendingPassiveReadThreadId, scheduleReload,
  setPendingOpenReadVersion, setPendingPassiveReadThreadId
} from "./event-sync.js";
import {
  completedItem, mergeLiveText, normalizeDisplayedTurnItems,
  orderClaudeHistoryTurns, setRecentHistoryPage
} from "./history-state.js";
import { WINDOW_MODES, reconcileLiveTailTurns } from "./windowed-transcript.js";
import { syncThreadHash } from "./selection-state.js";
import { preserveUnchangedHistoryItems, removeLiveThreadStore } from "./live-store.js";
import {
  enrichTurnTranscriptEvents, mergeItemProjection, mergeRemoteImageProjection,
  mergeTranscriptEvents, refreshTranscriptEvents
} from "./transcript-events.js";
import { cancelPendingTranscriptPersist, rememberTranscript, resetMessages } from "./transcript.js";
import { acceptedSendItem } from "./pending-state.js";
import { receiptForPayload } from "./receipt-registry.js";
import {
  abortIdleMessageEdit, applyAcceptedMessageEdit, editingMessage, isLocalMessageEditInFlight, noteLocalEditReverted,
  prepareHistoryPageEditHandoff, setEditingMessage
} from "../messages/message-edit.js";
import { markVisibleThreadRead } from "../messages/user-content.js";
import { reconcileQueuedEditRecovery } from "../queue/queue.js";
import { reconcileConfirmedInputOrder, reconcileSentMessageDisplays } from "../queue/sent-display.js";
import { pendingSteer, setPendingSteer, syncEditableMessageMetadata } from "../queue/state.js";
import { claudeThreadId, isActiveThread, normalizeRelatedView, privateInputScope } from "../session/capabilities.js";
import { recoveryErrorSilenceDepth, refreshTimer, setRefreshTimer } from "../session/connection-state.js";
import { threadLocation } from "../session/instances.js";
import { relatedSessionView, relatedThreadViews, setRelatedSessionView } from "../session/related-state.js";
import {
  applyRelatedThreadMetadata, clearMissingThreadSelection, isMissingThreadError, sideThreadExpired
} from "../session/related.js";
import {
  currentThreadDisplay, discardPersistentThreadDisplay, threadDisplayKey, threadDisplays, threadEphemeralState
} from "../session/thread-cache.js";
import { rememberThreadDisplay } from "../session/thread-display.js";
import { threadDeleted } from "../sidebar/deletion-state.js";
import { sessionMenu, sessionTools } from "../shell-state.js";

export async function loadHistory(older = false, version = readMainSessionState().selectionVersion, itemsTurnId = null) {
  const mainPane = typeof getMainConversationPane === "function" ? getMainConversationPane() : null;
  if (!mainPane || version !== mainPane.bindingEpoch) return;
  return mainPane.loadHistory(older, itemsTurnId, { expectedEpoch: version });
}

// 共享的历史编辑交接守卫（供主面板 session-reader 钩子使用）：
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

// 主会话与多实例会话读取器共享的单页历史合并实现（按 state 参数化）：
// 统一由 WindowedTranscript 双模式（LIVE_TAIL / DETACHED）管理历史窗口边界与连续尾收敛（ARCH-R11）：
// - DETACHED 模式下后台最新页刷新只更新权威顺序元数据，不覆盖或裁剪当前分离历史窗口；
// - LIVE_TAIL 模式下执行轮次退役、已删轮版本过滤、缓存裁剪、尾轮保护与连续尾窗口游标校准。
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
  windowController = null,
  onEphemeral = null,
  onLatestPageSnapshot = null
} = {}) {
  const mainState = state ? null : readMainSessionState();
  const mainPane = state ? null : (typeof getMainConversationPane === "function" ? getMainConversationPane() : null);
  const effectiveWindowController = windowController || (state ? null : mainPane?.windowController) || null;
  const inDetachedWindow = effectiveWindowController?.mode === WINDOW_MODES.DETACHED;
  const getTurns = () => (state ? state.turns : mainState.turns);
  const writeTurns = next => {
    if (state) state.turns = next;
    else mainPane?.setTurns?.(next);
  };
  const writeCursor = next => {
    const normalized = next ?? null;
    if (effectiveWindowController?.setOlderCursor) effectiveWindowController.setOlderCursor(normalized);
    else if (!state) mainPane?.setHistoryState?.({ cursor: normalized });
  };
  const stateTurnVersions = state ? state.turnVersions : mainState.turnVersions;
  const stateTranscriptEvents = state ? state.transcriptEvents : mainState.transcriptEvents;
  const stateInitialized = state ? state.historyInitialized : mainState.historyInitialized;
  const nextMessageVersion = (state ? (state.messageVersion || 0) : mainState.messageVersion) + 1;

  if (!older && !itemsTurnId && inDetachedWindow) {
    // 分离历史窗口（DETACHED）期间后台最新页刷新仅同步权威顺序元数据与总轮数，不改写分离窗口正文。
    if (result.ephemeral === true) onEphemeral?.();
    if (latestPage && typeof onLatestPageSnapshot === "function") onLatestPageSnapshot(result.data);
    let order = null;
    if (Array.isArray(result.turnIds)) {
      order = orderClaudeHistoryTurns(result.turnIds, readVersion, state ? { state } : undefined);
      effectiveWindowController?.updateWindowMeta?.({ totalTurns: result.turnIds.length });
    }
    return { order, skippedDetached: true };
  }

  if (!itemsTurnId && claudeThreadId(threadId)) {
    retireNativeHistoryTurns(result.turnIds, readVersion, nextMessageVersion, undefined, state ? { state } : undefined);
  } else if (!itemsTurnId && result.backend === "antigravity" && result.nativeCheckpointTimeline === true) {
    // 只有旧分段的消息均已随本页返回才退役；翻页前不能丢掉已展示的回复或工具，待发消息和托管轮不动。
    const restored = new Set(result.data.flatMap(turn => (turn.items || []).map(item => item.id)));
    const predicate = (key, turn) => /^agy-local-compact-turn-\d+$/.test(key)
      && (turn.items || []).every(item => restored.has(item.id));
    retireNativeHistoryTurns(result.turnIds, readVersion, nextMessageVersion, predicate, state ? { state } : undefined);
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
  if (checkingCached && !inDetachedWindow) {
    const keptEarlier = state
      ? pruneCachedHistory(result.data, readVersion, protectedIds, { state })
      : (protectedIds ? pruneCachedHistory(result.data, readVersion, protectedIds) : pruneCachedHistory(result.data, readVersion));
    if (!keptEarlier) writeCursor(result.nextCursor);
  }
  mergeTranscriptEvents(result.transcriptEvents, stateTranscriptEvents);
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
      // 当视图为空、最新页与当前视图存在交集且无更早保留轮次、或仅余未落盘尾部新轮时同步更新分页游标。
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
  // ARCH-R11：对返回权威全量 turnIds 的后端（Claude / Antigravity），交由 WindowedTranscript LIVE_TAIL 统一维护连续尾窗口与游标。
  let order = null;
  if (!itemsTurnId && Array.isArray(result.turnIds)) {
    const currentTurns = getTurns();
    order = orderClaudeHistoryTurns(result.turnIds, readVersion, state ? { state } : undefined);
    const syncOlderCursor = !inDetachedWindow
      && (!older || (Array.isArray(order) && order.length > 0 && currentTurns.has(order.at(-1))));
    const reconciled = effectiveWindowController?.reconcileLiveTail
      ? effectiveWindowController.reconcileLiveTail(order, currentTurns, {
        transcriptEvents: stateTranscriptEvents,
        enforceContiguousTail: !older,
        syncOlderCursor
      })
      : (inDetachedWindow ? null : reconcileLiveTailTurns(order, currentTurns, {
        transcriptEvents: stateTranscriptEvents,
        enforceContiguousTail: !older
      }));
    if (syncOlderCursor && reconciled?.olderCursor !== undefined) {
      writeCursor(reconciled.olderCursor);
    }
  }
  return { order };
}

function unwrapStoredWindowTurn(rawTurn) {
  if (!rawTurn || typeof rawTurn !== "object") return null;
  const hasPayload = rawTurn.payload && typeof rawTurn.payload === "object" && !Array.isArray(rawTurn.payload);
  const turn = hasPayload ? { ...rawTurn.payload } : { ...rawTurn };
  const storedId = typeof rawTurn.turnId === "string" && rawTurn.turnId.trim()
    ? rawTurn.turnId.trim()
    : (typeof rawTurn.turn_id === "string" && rawTurn.turn_id.trim() ? rawTurn.turn_id.trim() : "");
  const id = typeof turn.id === "string" && turn.id.trim()
    ? turn.id.trim()
    : (storedId || (typeof turn.turnId === "string" && turn.turnId.trim() ? turn.turnId.trim() : ""));
  if (!id) return null;
  turn.id = id;
  const seq = Number.isInteger(rawTurn.turnSeq) && rawTurn.turnSeq >= 0
    ? rawTurn.turnSeq
    : (Number.isInteger(rawTurn.turn_seq) && rawTurn.turn_seq >= 0
      ? rawTurn.turn_seq
      : (Number.isInteger(turn.turnSeq) && turn.turnSeq >= 0 ? turn.turnSeq : null));
  if (seq !== null) turn.turnSeq = seq;
  if (typeof rawTurn.hasDeferredOutput === "boolean") turn.hasDeferredOutput = rawTurn.hasDeferredOutput;
  else if (typeof rawTurn.has_deferred_output === "boolean") turn.hasDeferredOutput = rawTurn.has_deferred_output;
  turn.items = Array.isArray(turn.items) ? normalizeDisplayedTurnItems(turn.items) : [];
  return turn;
}

/**
 * 解包 `/api/read/turnsAround` 返回结果（纯函数，不修改状态），便于先校验目标命中再落盘。
 * 兼容 `StoredTurn`（含 `payload`）与扁平 `Turn` 对象。
 *
 * @param {unknown} result
 * @returns {{ turns: any[], anchorTurnId: string | null, anchorTurnSeq: number | null, hasOlder: boolean, hasNewer: boolean, totalTurns: number }}
 */
export function unpackTurnsAroundResult(result) {
  const input = result && typeof result === "object" ? result : {};
  const rawList = Array.isArray(input.turns) ? input.turns : [];
  const byId = new Map();
  for (const rawTurn of rawList) {
    const unwrapped = unwrapStoredWindowTurn(rawTurn);
    if (!unwrapped) continue;
    byId.set(unwrapped.id, unwrapped);
  }
  const unpacked = [...byId.values()];
  if (unpacked.length > 1 && unpacked.every(turn => Number.isInteger(turn.turnSeq) && turn.turnSeq >= 0)) {
    unpacked.sort((a, b) => a.turnSeq - b.turnSeq);
  }
  const anchorTurnSeq = Number.isInteger(input.anchorTurnSeq) && input.anchorTurnSeq >= 0
    ? input.anchorTurnSeq
    : null;
  const explicitAnchorId = typeof input.anchorTurnId === "string" && input.anchorTurnId.trim()
    ? input.anchorTurnId.trim()
    : null;
  const anchorTurn = (anchorTurnSeq !== null ? unpacked.find(turn => turn.turnSeq === anchorTurnSeq) : null)
    || (explicitAnchorId ? unpacked.find(turn => turn.id === explicitAnchorId) : null)
    || null;
  const hasOlder = input.hasOlder === true;
  const hasNewer = input.hasNewer === true;
  const totalTurns = Number.isInteger(input.totalTurns) && input.totalTurns >= 0
    ? input.totalTurns
    : unpacked.length;
  return {
    turns: unpacked,
    anchorTurnId: anchorTurn?.id ?? null,
    anchorTurnSeq,
    hasOlder,
    hasNewer,
    totalTurns
  };
}

/**
 * 将 `/api/read/turnsAround` 返回的分离历史窗口安全写入面板状态 `state.turns`，
 * 兼容 `StoredTurn.payload` 与直接扁平 `Turn`，并记录 `hasOlder`/`hasNewer`/`totalTurns` 元数据。
 *
 * @param {object} state
 * @param {unknown} result
 * @param {{ merge?: boolean, windowController?: object | null }} [options]
 */
export function applyTurnsAroundWindowToState(state, result, { merge = false, windowController = null } = {}) {
  const unpacked = unpackTurnsAroundResult(result);
  if (!state || typeof state !== "object" || !unpacked.turns.length) {
    return {
      ok: false,
      turns: [],
      anchorTurnId: unpacked.anchorTurnId,
      anchorTurnSeq: unpacked.anchorTurnSeq,
      hasOlder: unpacked.hasOlder,
      hasNewer: unpacked.hasNewer,
      totalTurns: unpacked.totalTurns
    };
  }
  const transcriptEvents = state.transcriptEvents instanceof Map ? state.transcriptEvents : null;
  const enriched = unpacked.turns.map(turn =>
    transcriptEvents ? enrichTurnTranscriptEvents(turn, transcriptEvents) : turn
  );
  let nextEntries;
  if (merge && state.turns instanceof Map && state.turns.size > 0) {
    const mergedMap = new Map(state.turns);
    for (const turn of enriched) mergedMap.set(turn.id, turn);
    const mergedList = [...mergedMap.values()];
    if (mergedList.length > 1 && mergedList.every(turn => Number.isInteger(turn.turnSeq) && turn.turnSeq >= 0)) {
      mergedList.sort((a, b) => a.turnSeq - b.turnSeq);
    }
    nextEntries = mergedList.map(turn => [turn.id, turn]);
  } else {
    nextEntries = enriched.map(turn => [turn.id, turn]);
  }
  state.turns = new Map(nextEntries);
  if (windowController?.updateWindowMeta) {
    const input = result && typeof result === "object" ? result : {};
    windowController.updateWindowMeta({
      hasOlder: unpacked.hasOlder,
      hasNewer: unpacked.hasNewer,
      totalTurns: unpacked.totalTurns,
      ...(!merge ? {
        olderCursor: unpacked.hasOlder
          ? (typeof input.olderCursor === "string" && input.olderCursor ? input.olderCursor : null)
          : null
      } : {})
    });
  }
  if (unpacked.totalTurns > 0) state.knownTurnCount = unpacked.totalTurns;
  return {
    ok: true,
    turns: enriched,
    anchorTurnId: unpacked.anchorTurnId,
    anchorTurnSeq: unpacked.anchorTurnSeq,
    hasOlder: unpacked.hasOlder,
    hasNewer: unpacked.hasNewer,
    totalTurns: unpacked.totalTurns
  };
}

export function retireNativeHistoryTurns(ids, readVersion, version, native = (_key, value) => !!value._nativeUserId, { state = null } = {}) {
  // 用户要求同步后旧内部摘要气泡消失；完整快照给出全部有效轮次 ID，仅移除已失效的原生轮次，不删除待发送预览。
  if (!Array.isArray(ids)) return false;
  const mainState = state ? null : readMainSessionState();
  const targetTurns = state ? state.turns : mainState.turns;
  const targetTurnVersions = state ? state.turnVersions : mainState.turnVersions;
  const targetItemVersions = state ? state.itemVersions : mainState.itemVersions;
  const targetPartialItems = state ? state.partialItems : mainState.partialItems;
  const targetTranscriptEvents = state ? state.transcriptEvents : mainState.transcriptEvents;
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
    else {
      const mainPane = typeof getMainConversationPane === "function" ? getMainConversationPane() : null;
      if (mainPane?.state) mainPane.state.messageVersion = Math.max(mainPane.state.messageVersion || 0, version);
    }
  }
  return changed;
}

export function pruneCachedHistory(snapshots, readVersion, protectedIds = null, { state = null } = {}) {
  const mainState = state ? null : readMainSessionState();
  const targetTurns = state ? state.turns : mainState.turns;
  const targetTurnVersions = state ? state.turnVersions : mainState.turnVersions;
  const targetTurnFieldVersions = state ? state.turnFieldVersions : mainState.turnFieldVersions;
  const targetItemVersions = state ? state.itemVersions : mainState.itemVersions;
  const targetTranscriptEvents = state ? state.transcriptEvents : mainState.transcriptEvents;
  const activeSelectedId = state ? state.threadId : mainState.selectedId;
  const ids = new Set(snapshots.map(turn => turn.id)), known = [...targetTurns.values()];
  const firstShared = known.findIndex(turn => ids.has(turn.id));
  const earlier = firstShared < 0 ? [] : known.slice(0, firstShared);
  const earlierIds = new Set(earlier.map(turn => turn.id));
  // 用户要求（2026-12-03）：历史消息编辑提交进行中，即使触发了缓存校验重读（transcriptChecking），
  // 也不得提前删掉承载行内编辑框的轮次及其后续旧分支，避免在服务端确认前画面闪空或局部闪删。
  let protectedEditIds = protectedIds;
  if (!protectedEditIds && !state && typeof editingMessage !== "undefined" && editingMessage?.threadId === activeSelectedId
      && (typeof isLocalMessageEditInFlight === "function"
        ? isLocalMessageEditInFlight(activeSelectedId)
        : Boolean(editingMessage.submitting))) {
    const editIndex = known.findIndex(turn => turn.id === editingMessage.turnId);
    if (editIndex >= 0) protectedEditIds = new Set(known.slice(editIndex).map(turn => turn.id));
  }
  const live = turn => (targetTurnVersions.get(turn.id) || 0) > readVersion
    || ["plan", "diff"].some(field => (targetTurnFieldVersions.get(`${turn.id}:${field}`) || 0) > readVersion)
    || (turn.items || []).some(item => (targetItemVersions.get(`${turn.id}:${item.id}`) || 0) > readVersion);
  let prunedEditingTurn = false;
  for (const turn of known) if (!ids.has(turn.id) && !earlierIds.has(turn.id) && !protectedEditIds?.has(turn.id) && !live(turn)) {
    if (!state && typeof editingMessage !== "undefined" && editingMessage?.threadId === activeSelectedId
        && editingMessage.turnId === turn.id) {
      prunedEditingTurn = true;
    }
    targetTurns.delete(turn.id);
    for (const [key, event] of targetTranscriptEvents) if (event.turnId === turn.id) targetTranscriptEvents.delete(key);
  }
  if (prunedEditingTurn && typeof abortIdleMessageEdit === "function") {
    abortIdleMessageEdit(activeSelectedId, { reason: "目标历史消息已变化" });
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
  const mainState = state ? null : readMainSessionState();
  const stateTurns = state ? state.turns : mainState.turns;
  const stateThread = state ? state.thread : mainState.thread;
  const stateTurnVersions = state ? state.turnVersions : mainState.turnVersions;
  const stateItemVersions = state ? state.itemVersions : mainState.itemVersions;
  const stateTurnFieldVersions = state ? state.turnFieldVersions : mainState.turnFieldVersions;
  const statePartialItems = state ? state.partialItems : mainState.partialItems;
  const stateTranscriptEvents = state ? state.transcriptEvents : mainState.transcriptEvents;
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
  const passiveStreaming = stateThread?.viewKind !== "subagent"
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
    // 双层引导状态机单调不可逆：任一权威端已晋升（无 pendingSteering）的 userMessage 不得被旧快照退回 pendingSteering。
    if (live.type === "userMessage" && item.type === "userMessage") {
      if (!cached && item.pendingSteering !== true && live.pendingSteering === true) {
        const promoted = mergeItemProjection(live, item);
        if (promoted.pendingSteering === true) {
          const clean = { ...promoted };
          delete clean.pendingSteering;
          return clean;
        }
        return promoted;
      }
      if (!live.remotePendingInput && live.pendingSteering !== true && item.pendingSteering === true) {
        const clean = { ...item };
        delete clean.pendingSteering;
        item = clean;
      }
    }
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
      let insertion = next ? items.findIndex(item => item.id === next.id) : items.length;
      if (!next && item.pendingSteering !== true) {
        while (insertion > 0 && items[insertion - 1]?.pendingSteering === true) insertion -= 1;
      }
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
  if (withImg.status !== "inProgress" && Array.isArray(withImg.items)
      && withImg.items.some(entry => entry?.pendingSteering === true)) {
    withImg.items = withImg.items.map(entry => {
      if (entry?.pendingSteering !== true) return entry;
      const settled = { ...entry };
      delete settled.pendingSteering;
      return settled;
    });
  }
  const stableItems = typeof preserveUnchangedHistoryItems === "function"
    ? preserveUnchangedHistoryItems(originalItems, withImg.items) : withImg.items;
  const merged = enrichTurnTranscriptEvents(stableItems === withImg.items ? withImg : { ...withImg, items: stableItems }, stateTranscriptEvents);
  reconcileConfirmedInputOrder(merged, snapshot.items, state?.threadId || stateThread?.id || mainState?.selectedId);
  return merged;
}

export async function reloadThread() {
  const mainPane = typeof getMainConversationPane === "function" ? getMainConversationPane() : null;
  if (!mainPane || getPageLeaving() || document.hidden || !mainPane.threadId || threadDeleted(mainPane.threadId)) return;
  clearTimeout(refreshTimer); setRefreshTimer(null);
  return mainPane.reloadThread();
}

export function retireMissingEphemeralTranscript(id, error) {
  const mainState = readMainSessionState();
  if (id !== mainState.selectedId || threadEphemeralState(id) !== true
      || relatedSessionView?.kind === "side" || relatedThreadViews.get(id)?.kind === "side"
      || mainState.thread?.id === id && mainState.thread.viewKind === "side"
      || /thread not loaded:/i.test(error?.message || "")) return;
  // 原生已确认不存在：使同轮回包失效，并允许重新选择同一 ID 核对原生状态。
  const activeMainPane = typeof getMainConversationPane === "function" ? getMainConversationPane() : null;
  activeMainPane?.bumpBinding?.({ resetToken: false });
  resetMessages();
  activeMainPane?.setThread?.(null);
  threadDisplays.delete(threadDisplayKey(id));
  if (typeof cancelPendingTranscriptPersist === "function") cancelPendingTranscriptPersist(id);
  transcriptCache.remove(session?.device.id, id);
  if (typeof removeLiveThreadStore === "function") removeLiveThreadStore(privateInputScope(session), id);
  discardPersistentThreadDisplay(id);
  activeMainPane?.state?.turns?.clear?.();
  activeMainPane?.state?.transcriptEvents?.clear?.();
  setRecentHistoryPage(null);
  activeMainPane?.setHistoryState?.({
    cursor: null,
    initialized: false,
    checking: false,
    error: "此原生临时会话已关闭或不存在"
  });
  renderMessages();
}

export function historyPlaceholder() {
  const { historyError } = readMainSessionState();
  const node = element("div", "empty-conversation");
  if (historyError) {
    node.append(element("p", "error-text", historyError),
      // 带可见文字的重试按钮不设原生 title，仅保留 aria-label。
      createButton({ label: "重试", accessibleLabel: "重试加载最新消息", title: false, variant: "text", onClick: () => void loadHistory() }));
  } else {
    node.setAttribute("role", "status");
    const spin = element("span", "spinner");
    spin.setAttribute("aria-hidden", "true");
    if (typeof icon === "function") spin.append(icon("sessionActive"));
    node.append(spin, document.createTextNode(" 正在加载最新消息…"));
  }
  return node;
}

export function scheduleHistoryLoad(visibleItems = false) {
  const mainPane = typeof getMainConversationPane === "function" ? getMainConversationPane() : null;
  mainPane?.scheduleHistoryLoad?.(visibleItems);
}

// 供 shell.js 挂载主会话 createSessionPanel({ mode: "main" }) 使用的宿主回调集：
// 把主会话专属的编辑交接、顶栏标题、未读清除、队列联动与离线持久化接到共享 session-reader / session-model 管线。
export function createMainSessionPanelCallbacks({ ensureAntigravityCommandCatalog = null } = {}) {
  return {
    onBeforeApplyHistoryPage({ result, threadId, latestPage, historyInitialized: initialized }) {
      return prepareMainHistoryEditHandoff({ result, threadId, latestPage, initialized });
    },
    getProtectedTurnIds() {
      const mainPane = getMainConversationPane();
      const id = mainPane?.threadId || null;
      if (!id || editingMessage?.threadId !== id || !editingMessage?.turnId
          || typeof isLocalMessageEditInFlight !== "function" || !isLocalMessageEditInFlight(id)) {
        return null;
      }
      const keys = [...mainPane.state.turns.keys()];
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
      const id = mainPane?.threadId || null;
      const plan = mainPane?.state?.sessionPlan ?? null;
      setRecentHistoryPage({
        turns: [...pageData].reverse(),
        transcriptEvents: result.transcriptEvents || [],
        olderCursor: result.nextCursor,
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
    onBeforeRenderHistoryPage() {
      // 在首屏渲染与 syncLiveStore 前补齐非 messageEditHistory 后端的 editable 标记，防止首屏丢失编辑按钮。
      syncEditableMessageMetadata();
    },
    onAfterHistoryPage({ threadId, latestPage, wakeEditReceipt }) {
      rememberTranscript({ markFresh: latestPage, finishingHistoryRead: true });
      if (wakeEditReceipt && typeof resolvePending === "function") void resolvePending(wakeEditReceipt, true);
      const mainPane = getMainConversationPane();
      const currentThread = mainPane?.state?.thread || null;
      const passiveReadPending = latestPage && currentThread?.id === threadId
        && (mainPane?.state?.passiveReadPending === true
          || (typeof pendingPassiveReadThreadId === "string" && pendingPassiveReadThreadId === threadId))
        && !isActiveThread();
      if (passiveReadPending) {
        if (mainPane?.state) mainPane.state.passiveReadPending = false;
        if (typeof setPendingPassiveReadThreadId === "function") setPendingPassiveReadThreadId(null);
        void markVisibleThreadRead(threadId).catch(error => notice(error.message, true));
      } else if (latestPage && sideThreadExpired(threadId) && (currentThread?.hasUnreadTurn === true
          || getSidebar()?.unreadSideThreads?.some(item => item.id === threadId))) {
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
      const next = snap.fastChanged ? latest : reconcileRemoteFastPreference(latest, snap.fastVer);
      const mainPane = getMainConversationPane();
      // 若 /api/read/thread 返回滞后快照（早于在途 passiveSettled 状态事件），其 hasUnreadTurn 仍可能为旧的 false；
      // 须同时在 runtimeChanged 时保留 passiveReadPending，避免历史落位后漏交 markRead。
      if (mainPane?.state && mainPane.state.passiveReadPending === true
          && !(next.hasUnreadTurn === true || snap.runtimeChanged)) {
        mainPane.state.passiveReadPending = false;
      }
      return next;
    },
    onThreadReadCommitted(latest, { threadId, epoch, initialSelection }) {
      const mainPane = getMainConversationPane();
      mainPane?.setThreadReadState?.({ failed: false });
      rememberThreadDisplay();
      applyRelatedThreadMetadata(latest);
      refreshTranscriptEvents();
      syncEditableMessageMetadata();
      mainPane?.handleModelsUpdated?.();
      const titleNode = $("#thread-title");
      const pathNode = $("#thread-path");
      if (titleNode) titleNode.textContent = latest.viewKind === "subagent" ? latest.agentName || latest.title || "子代理" : latest.title;
      if (pathNode) pathNode.textContent = threadLocation(latest);
      if (!initialSelection) syncThreadHash(threadId);
      updateComposer();
      renderApprovals();
      if (initialSelection && latest.backend === "antigravity" && latest.viewKind !== "subagent"
          && (typeof latest.nativeCapabilities?.goal !== "boolean"
            || typeof latest.nativeCapabilities?.fork !== "boolean"
            || typeof latest.nativeCapabilities?.forkHistory !== "boolean"
            || typeof latest.nativeCapabilities?.side !== "boolean")) {
        ensureAntigravityCommandCatalog?.();
      }
      // 用户要求（AGY-003）：非首次切换会话重载（如停止或轮次结束后并行拉取 `/api/read/history` 与 `/api/read/thread`）时，
      // 若历史先于详情返回，正文会以旧 `messageEditReady: false` / `editableMessage: null` 渲染并丢掉编辑按钮；
      // 详情提交并同步完 `editable` 元数据后，只要正文已初始化即调度重绘（renderMessageActions 签名未变时零 DOM 改动）。
      if (mainPane?.state?.historyInitialized) {
        scheduleMessages();
      }
      // 用户要求点击进入后立即清除侧栏未读；会话详情已确认后即可提交，
      // 若冷切在途被 reloadThread 接管同样按原契约立即补交 opened: true 已读。
      if (typeof pendingOpenReadVersion === "number" && pendingOpenReadVersion === epoch) {
        setPendingOpenReadVersion(null);
        if (!isActiveThread()) {
          if (mainPane?.state) mainPane.state.passiveReadPending = false;
          if (pendingPassiveReadThreadId === threadId) setPendingPassiveReadThreadId(null);
          void markVisibleThreadRead(threadId, { opened: true }).catch(error => notice(error.message, true));
        }
      }
    },
    onThreadReadError(threadId, error, { initialSelection }) {
      const mainPane = getMainConversationPane();
      mainPane?.setThreadReadState?.({ failed: true });
      sessionTools?.updateContext?.();
      sessionMenu?.updateContext?.();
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
      if (!st) return;
      if (isCurrent() && !document.hidden && st.historyInitialized && !st.historyError
          && !st.transcriptChecking && !st.latestHistoryReadFailed
          && latest?.id === threadId
          && (st.passiveReadPending === true || pendingPassiveReadThreadId === threadId)
          && !isActiveThread()) {
        st.passiveReadPending = false;
        setPendingPassiveReadThreadId(null);
        void markVisibleThreadRead(threadId).catch(error => notice(error.message, true));
      }
    },
    onEventApplied(event, params, { nativeError, ingestResult, editHandoff }, pane) {
      const id = pane.threadId;
      const curThread = pane.state.thread;
      const method = event?.method || "";
      if (method === "claude/history/updated") {
        if (params?.preview) {
          if (sending?.phase === "syncing") updateComposer();
          return null;
        }
        if (curThread?.id === id) {
          reconcileSentMessageDisplays(id, curThread.queuedMessages);
          rememberThreadDisplay(curThread);
        }
        if (editHandoff?.confirmedEditHandoff) {
          updateComposer();
          pane.renderMessages(true);
          if (!params?.metadataOnly) rememberTranscript();
          return { renderedSync: true };
        }
        if (!params?.metadataOnly) rememberTranscript();
        return null;
      }
      if (method === "remote/sidebarChanged") {
        if (relatedSessionView?.kind === "side" && typeof params?.title === "string") {
          scheduleReload();
        }
        return null;
      }
      if (method === "remote/sideIdleReleased") {
        // 持久侧边的延迟重载已由 session-model 的 scheduleReloadIfVisible 统一调度，此处不重复排队。
        return null;
      }
      if (method === "thread/goal/updated" || method === "thread/goal/cleared") {
        rememberThreadDisplay({ id, goal: pane.state.notifiedGoal });
      }
      if (method === "thread/tokenUsage/updated") {
        const display = currentThreadDisplay();
        rememberThreadDisplay({ ...display, id, tokenUsage: params.tokenUsage },
          { persist: !!curThread || !!display?.model });
      }
      if (method === "thread/name/updated" && typeof params?.name === "string") {
        const title = typeof document === "undefined" ? null : document.getElementById("thread-title");
        if (title) title.textContent = curThread?.viewKind === "subagent"
          ? curThread.agentName || params.name : params.name;
        rememberThreadDisplay({ id, title: params.name });
      }
      if (["thread/readState/updated", "thread/readState/changed"].includes(method) && curThread?.viewKind === "side") {
        renderSidebar();
      }
      if (method === "thread/settings/updated"
          && (typeof params?.model === "string" || typeof params?.reasoningEffort === "string"
            || typeof params?.nativeCapabilities?.fork === "boolean"
            || typeof params?.nativeCapabilities?.forkHistory === "boolean"
            || typeof params?.nativeCapabilities?.side === "boolean")) {
        rememberThreadDisplay();
        if ((typeof params?.nativeCapabilities?.fork === "boolean"
            || typeof params?.nativeCapabilities?.forkHistory === "boolean")
            && pane.state?.historyInitialized) {
          scheduleMessages();
        }
        if (typeof params?.nativeCapabilities?.side === "boolean") {
          sessionTools?.updateContext?.();
          sessionMenu?.updateContext?.();
        }
      }
      if (method === "thread/status/changed") {
        const raw = params?.status?.status || params?.status;
        const statusType = typeof raw === "string" ? raw : raw?.type;
        const becomingIdle = ["idle", "completed", "failed", "interrupted"].includes(statusType);
        if (Object.hasOwn(params || {}, "passiveActiveTurnId")) {
          const passiveTurnId = typeof params.passiveActiveTurnId === "string" && params.passiveActiveTurnId
            ? params.passiveActiveTurnId : null;
          if (passiveTurnId) {
            if (typeof syncEditableMessageMetadata === "function") syncEditableMessageMetadata();
            if (typeof setPendingPassiveReadThreadId === "function") setPendingPassiveReadThreadId(null);
            if (!pane.state.historyInitialized || !pane.state.turns.has(passiveTurnId)) {
              scheduleReload();
            }
          }
        }
        if (curThread?.viewKind === "side" && becomingIdle && params?.passiveSettled === true) {
          renderSidebar();
        }
        if (!["active", "inProgress", "running", "pending"].includes(statusType)) {
          scheduleReload();
          if (params?.passiveSettled === true && becomingIdle) {
            if (!curThread || !pane.state.historyInitialized || pane.state.historyError || pane.state.transcriptChecking) {
              if (typeof setPendingPassiveReadThreadId === "function") setPendingPassiveReadThreadId(id);
              if (pane.state) pane.state.passiveReadPending = true;
            }
            void markVisibleThreadRead().catch(error => notice(error.message, true));
          }
        }
      }
      if (method === "turn/started") {
        const isLate = curThread?.lastTurnOutcome?.turnId === params?.turn?.id
          && ["completed", "failed", "interrupted"].includes(curThread?.lastTurnOutcome?.status);
        if (!isLate) {
          rememberThreadDisplay({ id, lastTurnOutcome: null });
          syncEditableMessageMetadata();
          renderSidebar();
        }
        // AGY 的手动压缩 turn/started 只含真实压缩项；开始所需正文已齐，不为该轮再触发整页下载。
        if (!(params?.turn?.items?.length === 1 && params.turn.items[0]?.type === "contextCompaction")) {
          scheduleReload(params?.turn?.id && !params.turn.items?.length
            ? { threadId: id, turnId: params.turn.id } : null);
        }
      }
      if (method === "turn/completed") {
        if (curThread) {
          rememberThreadDisplay({ id, lastTurnOutcome: curThread.lastTurnOutcome });
          if (curThread.viewKind === "side") renderSidebar();
        }
        rememberTranscript();
        scheduleReload();
      }
      if (nativeError?.terminal && curThread) {
        rememberThreadDisplay({ id, lastTurnOutcome: curThread.lastTurnOutcome });
      }
      const turnId = params?.turnId || params?.turn?.id;
      if (turnId && !pane.state.turns.has(turnId) && !ingestResult?.ingested
          && !pane.state.historyInitialized && !pane.state.historyAutoFailed) {
        scheduleReload();
      }
      if (turnId && pane.state.turns.has(turnId) && sending?.phase === "syncing") {
        updateComposer();
      }
      if (editHandoff?.matchedEditItem && typeof applyAcceptedMessageEdit === "function") {
        const handoff = applyAcceptedMessageEdit({
          threadId: id,
          turnId: editHandoff.matchedEditPayload?.turnId || editingMessage?.turnId || null,
          messageId: editHandoff.matchedEditPayload?.messageId || editingMessage?.messageId || null,
          prompt: editHandoff.matchedEditPayload?.prompt || editingMessage?.text || "",
          quotes: editHandoff.matchedEditPayload?.quotes ?? editingMessage?.quotes ?? null,
          clientUserMessageId: editHandoff.activeEditClientId,
          originalAttachments: editingMessage?.threadId === id ? editingMessage.preservedAttachments : null,
          result: {
            ok: true,
            confirmed: true,
            deliveryState: "accepted",
            threadId: id,
            turnId,
            clientUserMessageId: editHandoff.activeEditClientId,
            item: editHandoff.matchedEditItem,
          },
        });
        if (handoff?.needsFullSelect) {
          void selectThread(id, { closeSidebar: false, force: true })
            .catch(error => notice(error.message, true));
          return { renderedSync: true };
        }
        if (handoff?.rendered) return { renderedSync: true };
      }
      return null;
    },
    onUpdateContextUsage: () => {
      if (typeof updateContextUsage === "function") updateContextUsage();
    },
    onQueueSnapshotApplied({ threadId, edits, editReadinessChanged }) {
      reconcileQueuedEditRecovery(threadId, edits);
      if (editReadinessChanged && typeof syncEditableMessageMetadata === "function") {
        syncEditableMessageMetadata();
      }
      return null;
    },
    onQueueRemovedReload: () => { scheduleReload(); },
    onQueueReloadError: (error, prefix) => {
      notice(prefix ? `${prefix}：${error.message}` : error.message, true);
    },
    onReceiptSettled(receiptEvent, pane) {
      if (receiptEvent?.kind === "queue_completed"
          && pendingSteer?.threadId === pane.threadId
          && pendingSteer.messageId === receiptEvent.payload?.messageId) {
        setPendingSteer(null);
        renderMessages();
      }
    },
    onForceSelectThread: id => selectThread(id, { closeSidebar: false, force: true }),
    onRequestsChanged(_event, _params, detail, pane) {
      renderApprovals();
      updateComposer();
      if (!detail?.snapshot && !detail?.resolved) {
        scheduleReload();
      } else if (detail?.snapshot && detail?.hadBlockingRequests
          && (pane.state.thread?.requests?.length || 0) === 0 && !isActiveThread()) {
        scheduleReload();
      }
    },
    onAsyncQuestionsChanged(_params, detail) {
      renderApprovals();
      updateComposer();
      if (detail?.removedAsyncQuestion) scheduleReload();
    },
    onScheduledMessagesChanged(params) {
      void reloadScheduledMessages(params?.threadId);
    },
    onReverted(packet, pane) {
      if (packet?.localEditInFlight) return true;
      if (packet?.revertEcho?.matched) {
        // 本次本地编辑的 remote/threadReverted 回声晚于 HTTP 200 / 原生确认到达：
        // 已一次性消费回声凭证，绝不触发 selectThread 清屏，仅静默补拉保持元数据对齐。
        scheduleReload();
        return true;
      }
      const eventThreadId = pane.threadId;
      const editQuotes = Array.isArray(editingMessage?.quotes) ? editingMessage.quotes : [];
      const origQuotes = Array.isArray(editingMessage?.originalQuotes) ? editingMessage.originalQuotes : [];
      const editQuotesChanged = JSON.stringify(editQuotes) !== JSON.stringify(origQuotes);
      if (editingMessage?.threadId === eventThreadId
          && (editingMessage.text !== editingMessage.originalText || editQuotesChanged)
          && (editingMessage.text.trim() || editQuotes.length > 0)) {
        const unsavedText = editingMessage.text;
        const unsavedQuotes = editQuotes.map(entry => ({ ...entry }));
        setEditingMessage(null);
        void recoverFailedInput({
          id: `reverted-edit-${randomId()}`,
          action: "editMessage",
          deviceId: session?.device.id,
          payload: {
            threadId: eventThreadId,
            prompt: unsavedText,
            ...(unsavedQuotes.length ? { quotes: unsavedQuotes } : {})
          },
          draft: { text: unsavedText, skills: [], attachments: [], quotes: unsavedQuotes, goalMode: null },
        }).catch(() => {});
        notice("其他端已回退该会话，你未提交的编辑内容已保留。", true);
      }
      if (eventThreadId) {
        void selectThread(eventThreadId, { closeSidebar: false, force: true })
          .catch(error => notice(error.message, true));
      }
      return true;
    },
    onBusReload: () => { scheduleReload(); },
    onBusResync: params => {
      if (typeof params?.threadId === "string" && params.threadId) scheduleReload();
    },
    onRelatedThreadsChanged: () => { scheduleReload(); },
    renderPlaceholder: () => historyPlaceholder()
  };
}
