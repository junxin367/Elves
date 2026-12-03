// 正文暂存与重置：切换会话前记住已渲染的正文，切换后清空消息区状态。

import { connected, selectedId, session, sidebar, thread, turns } from "../../core/state.js";
import { transcriptCache } from "../../core/stores.js";
import { selectedEffort, selectedModel } from "../composer/options-state.js";
import { clearPendingFeedbackTimer } from "../composer/send-state.js";
import { resetNotifiedPassiveState, setNotifiedStatus } from "./event-sync.js";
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
import { currentLiveThreadLimit, getLiveThreadStore, putLiveThreadStore } from "./live-store.js";
import { clearStreamPacer } from "./stream-pacer.js";
import {
  selectionController, setRelatedReturnTranscript, setSelectionController, setThreadReadFailed
} from "./selection-state.js";
import { transcriptEvents } from "./transcript-events.js";
import { renderedActivities, stopActivityTimer } from "../messages/activity-state.js";
import { messageImageRefreshes } from "../messages/media-state.js";
import { registerTranscriptPersistCanceler } from "../messages/message-edit.js";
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
  if (typeof resetNotifiedPassiveState === "function") resetNotifiedPassiveState();
  setNotifiedQueue(null); setNotifiedQueueEdits(null); setQueueSnapshotVersion(null); retiredQueueEpochs.clear(); setQueueVersion(queueVersion + 1);
}
const pendingTranscriptPersists = new Map();

export function flushPendingTranscriptPersists() {
  if (!pendingTranscriptPersists.size) return;
  const tasks = [...pendingTranscriptPersists.values()];
  pendingTranscriptPersists.clear();
  for (const task of tasks) {
    if (task.timer != null) clearTimeout(task.timer);
    task.run();
  }
}

export function cancelPendingTranscriptPersist(threadId = null) {
  if (!pendingTranscriptPersists.size) return;
  for (const [key, task] of pendingTranscriptPersists) {
    if (threadId && task.threadId !== threadId) continue;
    if (task.timer != null) clearTimeout(task.timer);
    pendingTranscriptPersists.delete(key);
  }
}
if (typeof registerTranscriptPersistCanceler === "function")
  registerTranscriptPersistCanceler(cancelPendingTranscriptPersist);

export function rememberTranscript({ retainView = false, retainRelatedParent = false, markFresh = false, finishingHistoryRead = false, deferPersist = false } = {}) {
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
  // 单次采样阅读位置并复用至快照与 rememberReadingPosition，避免同一切会话帧触发两次全量 getBoundingClientRect reflow。
  const position = readingPosition();
  const snapshot = {
    turns: currentTurns, transcriptEvents: events, historyCursor, ...plan,
    ...(Array.isArray(historyOrder) ? { claudeOrder: historyOrder } : {}),
    ...(typeof ephemeral === "boolean" ? { ephemeral } : {}),
    ...position, recentWindow,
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
  const deviceId = session.device.id, targetId = selectedId;
  const persistQueue = typeof pendingTranscriptPersists !== "undefined" ? pendingTranscriptPersists : null;
  const persistKey = JSON.stringify([scope || deviceId, targetId]);
  const existingPersist = persistQueue?.get(persistKey);
  if (existingPersist) {
    if (existingPersist.timer != null) clearTimeout(existingPersist.timer);
    persistQueue.delete(persistKey);
  }
  const runPersist = () => {
    if (!session || session.device.id !== deviceId || threadDeleted(targetId)) return;
    if (scope && privateInputScope(session) !== scope) return;
    const retained = transcriptCache.put(deviceId, targetId, snapshot, managedByLiveStore ? null : view);
    if (retained) {
      const completed = retained.turns.filter(turn => ["completed", "failed", "interrupted"].includes(turn.status));
      if (completed.length) {
        if (completed.length === retained.turns.length) {
          // 全部轮次均已定稿时直接传 retained 原对象，命中 recovery-store 预序列化缓存，避免第二次 JSON.stringify + TextEncoder。
          cacheDisplayData("transcript", targetId, retained);
        } else {
          const completedIds = new Set(completed.map(turn => turn.id));
          cacheDisplayData("transcript", targetId, {
            ...retained, turns: completed,
            transcriptEvents: (retained.transcriptEvents || []).filter(event => completedIds.has(event.turnId)),
            followMessages: true, scrollTop: 0, anchor: null
          });
        }
      }
    }
  };
  // 切换会话且已进入 live-store 内存池（容量 > 1 防止立即连切淘汰）时，将离线快照的序列化与 IDB readwrite 写盘延后到 50ms 新会话读窗之后，
  // 消除切走长会话点击帧的同步卡顿，并避免大写事务阻塞紧随其后的目标会话 readCache.get。
  const canDeferPersist = deferPersist && managedByLiveStore && persistQueue && typeof setTimeout === "function"
    && (typeof currentLiveThreadLimit !== "function" || currentLiveThreadLimit() > 1);
  if (canDeferPersist) {
    const entry = {
      threadId: targetId,
      timer: null,
      run: () => {
        if (persistQueue.get(persistKey) === entry) persistQueue.delete(persistKey);
        runPersist();
      }
    };
    persistQueue.set(persistKey, entry);
    entry.timer = setTimeout(entry.run, 60);
  } else {
    runPersist();
  }
  rememberReadingPosition(position);
}
