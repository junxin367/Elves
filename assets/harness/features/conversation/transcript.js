// 正文暂存与重置：切换会话前记住已渲染的正文，切换后清空消息区状态。

import { connected, selectedId, session, sidebar, thread, turns } from "../../core/state.js";
import { transcriptCache } from "../../core/stores.js";
import { selectedEffort, selectedModel } from "../composer/options-state.js";
import { clearPendingFeedbackTimer } from "../composer/send-state.js";
import { setNotifiedStatus } from "./event-sync.js";
import {
  currentClaudeHistoryOrder, historyController, historyCursor, historyInitialized, historyLoadFrame,
  historyRequest, itemVersions,
  latestHistoryReadFailed, messageFrame, partialItems, recentHistoryPage, renderedItems, renderedTurns, setFollowMessages,
  setHistoryAutoFailed, setHistoryController, setHistoryError, setHistoryLoadFrame,
  setHistoryLoadVisibleItems, setHistoryLoading, setHistoryLoadingOlder, setHistoryLoadingTurnId,
  setHistoryLoadingVersion, setHistoryRequest, setHistoryScrollTop, setLatestHistoryReadFailed,
  sessionPlan, setMessageFrame, setRecentHistoryPage, setSessionPlan, setThreadRequest, setTranscriptChecking,
  threadRequest, transcriptChecking,
  turnFieldVersions, turnVersions
} from "./history-state.js";
import { getLiveThreadStore, putLiveThreadStore } from "./live-store.js";
import { clearStreamPacer } from "./stream-pacer.js";
import {
  selectionController, setRelatedReturnTranscript, setSelectionController, setThreadReadFailed
} from "./selection-state.js";
import { transcriptEvents } from "./transcript-events.js";
import { renderedActivities, stopActivityTimer } from "../messages/activity-state.js";
import { messageImageRefreshes } from "../messages/media-state.js";
import { finishQueueDrag } from "../queue/queue.js";
import { withSentMessageDisplays } from "../queue/sent-display.js";
import {
  queueVersion, retiredQueueEpochs, setNotifiedQueue, setNotifiedQueueEdits,
  setQueueSnapshotVersion, setQueueVersion
} from "../queue/state.js";
import { isActiveThread, normalizeRelatedView, privateInputScope } from "../session/capabilities.js";
import { refreshTimer, setRefreshTimer } from "../session/connection-state.js";
import { relatedSessionView } from "../session/related-state.js";
import {
  cacheDisplayData, readingPosition, rememberReadingPosition, threadEphemeralState
} from "../session/thread-cache.js";
import { rememberThreadDisplay } from "../session/thread-display.js";
import { composerScroll } from "../shell-state.js";
import { threadDeleted } from "../sidebar/deletion-state.js";

export function resetMessages() {
  if (typeof refreshTimer !== "undefined" && typeof setRefreshTimer === "function") {
    clearTimeout(refreshTimer); setRefreshTimer(null);
  }
  for (const request of messageImageRefreshes.values()) request.controller.abort();
  messageImageRefreshes.clear();
  clearPendingFeedbackTimer();
  composerScroll?.expand();
  stopActivityTimer();
  finishQueueDrag({ render: false });
  historyController?.abort(); setHistoryController(null);
  setHistoryRequest(null);
  selectionController?.abort(); setSelectionController(null);
  // 删除后回到新建页或切换会话时，一并退役详情重读；只取消显示读取，不触碰写请求与原回执。
  // 先释放请求引用，旧请求结束时不能清除下一会话的新读取。
  const previousThreadRequest = threadRequest;
  setThreadRequest(null);
  previousThreadRequest?.controller.abort();
  setHistoryLoading(false); setHistoryLoadingVersion(-1); setHistoryLoadingTurnId(null); setHistoryLoadingOlder(false); setHistoryError("");
  setThreadReadFailed(false); setLatestHistoryReadFailed(false);
  cancelAnimationFrame(historyLoadFrame); setHistoryLoadFrame(null); setHistoryAutoFailed(false);
  setHistoryScrollTop(0); setHistoryLoadVisibleItems(false);
  cancelAnimationFrame(messageFrame); setMessageFrame(null);
  if (typeof clearStreamPacer === "function") clearStreamPacer();
  for (const entry of renderedItems.values()) entry.node.messageActionBinding?.dispose();
  renderedItems.clear(); renderedTurns.clear(); renderedActivities.clear(); itemVersions.clear(); turnVersions.clear(); turnFieldVersions.clear();
  partialItems.clear();
  setSessionPlan(null);
  setFollowMessages(true);
  setTranscriptChecking(false);
  setRecentHistoryPage(null);
  setNotifiedStatus(null);
  setNotifiedQueue(null); setNotifiedQueueEdits(null); setQueueSnapshotVersion(null); retiredQueueEpochs.clear(); setQueueVersion(queueVersion + 1);
}
export function rememberTranscript({ retainView = false, retainRelatedParent = false, markFresh = false, finishingHistoryRead = false } = {}) {
  rememberThreadDisplay();
  if (!session || !selectedId || !historyInitialized || threadDeleted(selectedId)) return;
  const ephemeral = threadEphemeralState(selectedId);
  const summary = [...(sidebar?.recent || []), ...(sidebar?.pinnedThreads || []),
    ...(sidebar?.projects || []).flatMap(project => project.threads || [])].find(item => item.id === selectedId);
  // 补插轮次只用于维持当前视图：缓存只保留已加载轮次和仍未见原生正文的成功投影，不把补出的原生副本写成历史轮次，
  // 避免用户切回会话或重启后，旧消息被当作真实历史插到执行中轮次前后。
  const currentTurns = withSentMessageDisplays().flatMap(turn => {
    if (turns.has(turn.id)) return [turn];
    const items = turn.items.filter(item => item.remotePendingInput);
    return items.length ? [{ ...turn, items }] : [];
  }), events = [...transcriptEvents.values()];
  const recentStart = currentTurns.findIndex(turn => turn.id === recentHistoryPage?.turns?.[0]?.id);
  // 最近页起点和游标来自服务器；合并该页之后收到的新轮次，避免回退窗口遗漏刚完成的回复。
  const recentTurns = recentStart >= 0 ? currentTurns.slice(recentStart) : null;
  const recentIds = new Set(recentTurns?.map(turn => turn.id));
  const plan = Array.isArray(sessionPlan) ? { sessionPlan } : {};
  const historyOrder = typeof currentClaudeHistoryOrder === "function" ? currentClaudeHistoryOrder() : null;
  const recentWindow = recentTurns ? { ...recentHistoryPage, ...plan, turns: recentTurns,
    transcriptEvents: events.filter(event => recentIds.has(event.turnId)) } : recentHistoryPage;
  const snapshot = {
    turns: currentTurns, transcriptEvents: events, historyCursor, ...plan,
    ...(Array.isArray(historyOrder) ? { claudeOrder: historyOrder } : {}),
    ...(typeof ephemeral === "boolean" ? { ephemeral } : {}),
    ...readingPosition(), recentWindow,
    recentPage: recentHistoryPage ? { ...recentHistoryPage, ...plan } : null,
    title: thread?.title || summary?.title || "",
    cwd: thread?.cwd || summary?.cwd || "",
    ...(recentHistoryPage?.sideHistoryVersion === 1 ? { sideHistoryVersion: 1 } : {}),
    ...(relatedSessionView ? { relatedView: normalizeRelatedView(relatedSessionView, selectedId) } : {})
  };
  // 仅离开会话时保留渲染节点，和正文共用容量限制；超限回退窗口时不复用整页视图。
  const view = retainView ? {
    turns: new Map(currentTurns.map(turn => [turn.id, turn])), items: new Map(renderedItems),
    groups: new Map(renderedTurns), activities: new Map(renderedActivities)
  } : null;
  // 子页仅保留一层返回位置，正文超出普通缓存窗口时也保留主会话原节点。
  const scope = privateInputScope(session);
  if (retainRelatedParent && view) setRelatedReturnTranscript({
    scope, threadId: selectedId, snapshot, view,
    selectedModel, selectedEffort
  });
  // 将当前已初始化会话写入多会话实时状态池（Per-Thread Live Store）：
  // 1. 只写入真实原生 turns Map（不混入 sentMessageDisplays 虚拟轮次），防止污染 knownTurnCount 或留幽灵空轮；
  // 2. 切走后继续在后台接收实时事件增量更新纯数据，切回时直接零加载显示最新内容；正在执行的会话永不淘汰。
  const managedByLiveStore = typeof putLiveThreadStore === "function" && !!scope;
  if (managedByLiveStore) {
    const active = typeof isActiveThread === "function" ? isActiveThread() : false;
    const realTurns = [...turns.values()];
    let knownTurnCount;
    if (historyCursor == null) {
      knownTurnCount = realTurns.length;
    } else if (Number.isInteger(recentHistoryPage?.knownTurnCount)) {
      const baseTurns = Array.isArray(recentHistoryPage?.turns) ? recentHistoryPage.turns : [];
      const lastBaseId = baseTurns.at(-1)?.id;
      const lastBaseIndex = lastBaseId ? realTurns.findIndex(turn => turn.id === lastBaseId) : -1;
      const addedAfterBase = lastBaseIndex >= 0 ? Math.max(0, realTurns.length - 1 - lastBaseIndex) : 0;
      knownTurnCount = recentHistoryPage.knownTurnCount + addedAfterBase;
    } else if (Number.isInteger(thread?.historyFingerprint?.turnCount)) {
      knownTurnCount = thread.historyFingerprint.turnCount;
    }
    const existingLive = typeof getLiveThreadStore === "function" ? getLiveThreadStore(scope, selectedId) : null;
    const historyInFlight = (markFresh || finishingHistoryRead)
      ? (typeof historyRequest !== "undefined" && historyRequest?.latestPending === true)
      : (typeof historyRequest !== "undefined" && historyRequest != null);
    const threadInFlight = !markFresh && typeof threadRequest !== "undefined" && threadRequest != null;
    const inFlightReload = historyInFlight || threadInFlight;
    const pendingReload = (typeof connected === "boolean" && !connected)
      || (typeof transcriptChecking === "boolean" && transcriptChecking)
      || (typeof partialItems !== "undefined" && partialItems.size > 0)
      || (typeof refreshTimer !== "undefined" && refreshTimer != null)
      || (typeof latestHistoryReadFailed === "boolean" && latestHistoryReadFailed)
      || inFlightReload;
    // 未经最新页历史加载明确认证（markFresh）时，不得把断连/重连/resync 标脏的 stale 状态洗白为 live。
    const keepExistingStale = !markFresh && existingLive?.syncState === "stale";
    const syncState = pendingReload || keepExistingStale ? "stale" : "live";
    const baseWindowTurns = Array.isArray(recentHistoryPage?.recentWindowTurns) && recentHistoryPage.recentWindowTurns.length
      ? recentHistoryPage.recentWindowTurns
      : (recentTurns ? recentTurns.filter(t => turns.has(t.id)) : recentHistoryPage?.turns || null);
    const baseWindowCursor = recentHistoryPage?.recentWindowCursor !== undefined
      ? recentHistoryPage.recentWindowCursor : recentHistoryPage?.historyCursor;
    putLiveThreadStore(scope, selectedId, {
      thread: thread?.id === selectedId ? thread : null,
      turns: realTurns,
      transcriptEvents: events,
      historyCursor,
      sessionPlan: Array.isArray(sessionPlan) ? sessionPlan : null,
      claudeOrder: historyOrder,
      followMessages: snapshot.followMessages,
      scrollTop: snapshot.scrollTop,
      anchor: snapshot.anchor,
      relatedView: snapshot.relatedView || null,
      sideHistoryVersion: snapshot.sideHistoryVersion ?? null,
      ephemeral,
      partialItems: typeof partialItems !== "undefined" ? [...partialItems] : [],
      view: retainRelatedParent ? null : view,
      recentWindowTurns: baseWindowTurns,
      recentWindowCursor: baseWindowCursor,
      knownTurnCount,
      active,
      syncState,
      hydrated: true
    }, { protectedThreadId: selectedId });
  }
  const retained = transcriptCache.put(session.device.id, selectedId, snapshot, managedByLiveStore ? null : view);
  if (retained) {
    const completed = retained.turns.filter(turn => ["completed", "failed", "interrupted"].includes(turn.status));
    const completedIds = new Set(completed.map(turn => turn.id));
    if (completed.length) cacheDisplayData("transcript", selectedId, {
      ...retained, turns: completed,
      transcriptEvents: (retained.transcriptEvents || []).filter(event => completedIds.has(event.turnId)),
      ...(completed.length === retained.turns.length ? {} : { followMessages: true, scrollTop: 0, anchor: null })
    });
  }
  rememberReadingPosition();
}
