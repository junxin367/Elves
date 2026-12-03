// 会话正文视图：调度并渲染消息列表、恢复已暂存的正文；滚动、跟随与分页按钮等视图状态在 history-state.js，正文暂存在 transcript.js，加载占位在 history.js。

import { renderMessageActions } from "../../message-actions.js";
import { visibleTaskTurn } from "../../background-tasks.js";
import { copyText } from "../../ui/clipboard.js";
import { $, element } from "../../ui/dom.js";
import { icon } from "../../ui/icons.js";
import { notice } from "../../ui/notice.js";
import { mutate, reloadThread, renderItem, renderQueueArea, selectThread, updateComposer } from "../../core/actions.js";
import { replaceMainSessionTurns, updateMainSessionThread } from "../../core/main-session-bridge.js";
import { getMainConversationPane } from "../../core/pane-registry.js";
import {
  busy, connected, creating, selectedId, selectionVersion, session, stopping, thread, turns
} from "../../core/state.js";
import { readCache, transcriptCache } from "../../core/stores.js";
import { setSelectedEffort, setSelectedModel } from "../composer/options-state.js";
import { resizeEditorInput } from "../composer/prompt-editor.js";
import { skillRenderVersion } from "../composer/skill-catalog.js";
import { compactionLocked } from "./compaction.js";
import { forkAvailable, forkThread } from "./fork.js";
import {
  clearThreadInlineError, followMessages, historyCursor, historyError, historyInitialized, historyLoadButton,
  itemVersions, legacySentDisplayTurn, messageFrame, messageVersion, partialItems, renderTurnPlan, renderedItems, renderedTurns,
  restoreClaudeHistoryOrder, setFollowMessages, setHistoryCursor, setHistoryInitialized, setHistoryScrollTop,
  setMessageFrame, setMessageVersion, sessionPlan, setRecentHistoryPage, setSessionPlan, setTranscriptChecking,
  syncHistoryButtons, threadInlineError, turnFieldVersions, turnVersions, updateScrollControl, visibleMessageAnchor
} from "./history-state.js";
import { historyPlaceholder, loadHistory, scheduleHistoryLoad } from "./history.js";
import { getLiveThreadStore, removeLiveThreadStore, takeLiveThreadView } from "./live-store.js";
import { feedStreamText, pruneStreamPacer, seedStreamPacerFromTurns, streamPacerRenderState } from "./stream-pacer.js";
import { pending } from "./pending-state.js";
import { beginReceiptActivity, captureReceiptOwner, receiptNotice } from "./receipt-context.js";
import { relatedReturnTranscript, setRelatedReturnTranscript, welcomeNode } from "./selection-state.js";
import {
  compactionAfterTurn, replaceTranscriptEvents, transcriptEventTypes
} from "./transcript-events.js";
import {
  computeRetryChainState, isRetryableTurnError, nativeTurnErrorTexts, renderTurnErrorNotice,
  turnErrorSignature
} from "./turn-error.js";
import {
  activityPresentation, claudeTurnAwaitingStart, finalMessageIndex, renderedActivities,
  syncActivityTimer
} from "../messages/activity-state.js";
import { renderActivity } from "../messages/activity.js";
import { renderEditedFiles } from "../messages/edited-files.js";
import { reasoningPreviewText, reconcileChildren } from "../messages/item-presentation.js";
import { itemMediaReadVersion, markdownRenderVersion, scheduleMermaidBlocks } from "../messages/media-state.js";
import { beginMessageEdit, editingMessage } from "../messages/message-edit.js";
import { claudeQuestionReplies } from "../messages/question-reply.js";
import { isSubagentItem, subagentTool } from "../messages/subagents.js";
import {
  loadMessageSkillChoices, messageCopyText, textContent, userMessageHasSkills
} from "../messages/user-content.js";
import { reconcileSentMessageDisplays, withSentMessageDisplays } from "../queue/sent-display.js";
import { editingQueuedMessage } from "../queue/state.js";
import { threadSentMessageEditAllowed } from "../session/action-capabilities.js";
import {
  activeBackend, claudeThreadId, isActiveThread, normalizeRelatedView, privateInputScope, subagentsEnabled,
  threadForkAllowed, threadReadOnly
} from "../session/capabilities.js";
import { activeInstanceId, sessionInstanceEnabled } from "../session/instances.js";
import { relatedSessionView, relatedThreadViews, setRelatedSessionView } from "../session/related-state.js";
import { syncRelatedSessionLayout } from "../session/related.js";
import { currentThreadDisplay, readScope } from "../session/thread-cache.js";
import { composerScroll, messagesWidthAnchor } from "../shell-state.js";
import { threadDeleted, threadDeletionLocked } from "../sidebar/deletion-state.js";

const retryingTurnKeys = new Set();

function retryKey(threadId, turnId) {
  return `${threadId || ""}:${turnId || ""}`;
}

function canRetryFailedTurn(turn, lastRealTurn, backend) {
  // 用户明确要求：仅在支持原生空输入续跑的 Codex 实例显示重试按钮，且只对最新轮次的限额/过载失败开放；
  // Claude 与 Antigravity 绝不显示重试按钮。正在提交本次重试期间保留按钮于禁用加载态，避免界面闪烁跳动。
  const retryingCurrent = retryingTurnKeys.has(retryKey(selectedId, turn?.id));
  const instanceReady = typeof sessionInstanceEnabled !== "function"
    || typeof activeInstanceId !== "function"
    || sessionInstanceEnabled(activeInstanceId());
  const deletionFree = (typeof threadDeletionLocked !== "function" || !threadDeletionLocked(selectedId))
    && (typeof threadDeleted !== "function" || !threadDeleted(selectedId));
  return backend === "codex"
    && session?.capabilities?.codexTurnRetry === true
    && !!selectedId
    && thread?.id === selectedId
    && connected
    && instanceReady
    && deletionFree
    && !threadReadOnly(selectedId)
    && (!busy || retryingCurrent)
    && !stopping
    && !pending
    && !compactionLocked()
    && !isActiveThread()
    && !(thread?.requests?.length)
    && turn === lastRealTurn
    && (turn?.status === "failed" || !!turn?.error)
    && isRetryableTurnError(turn?.error);
}

async function retryFailedTurn(threadId, turnId) {
  const key = retryKey(threadId, turnId);
  if (!threadId || !turnId || retryingTurnKeys.has(key) || threadId !== selectedId || !connected
      || busy || stopping || pending || compactionLocked() || isActiveThread() || threadReadOnly(threadId)
      || (typeof threadDeletionLocked === "function" && threadDeletionLocked(threadId))
      || (typeof threadDeleted === "function" && threadDeleted(threadId))
      || (typeof sessionInstanceEnabled === "function" && typeof activeInstanceId === "function"
        && !sessionInstanceEnabled(activeInstanceId()))) return;
  const version = selectionVersion, scope = privateInputScope(session);
  const owner = typeof captureReceiptOwner === "function" ? captureReceiptOwner({ threadId }) : null;
  const finishActivity = typeof beginReceiptActivity === "function"
    ? beginReceiptActivity(owner?.payload || { threadId }, "retry") : () => {};
  retryingTurnKeys.add(key);
  clearThreadInlineError(threadId);
  scheduleMessages();
  updateComposer();
  let started = false;
  try {
    await mutate("retryTurn", { threadId, expectedFailedTurnId: turnId });
    started = true;
  } catch (error) {
    if (scope === privateInputScope(session) && !error?.pendingFeedback) {
      if (owner && typeof receiptNotice === "function") receiptNotice(owner, error?.message || "重试失败", true);
      else notice(error?.message || "重试失败", true);
    }
  } finally {
    retryingTurnKeys.delete(key);
    finishActivity();
    scheduleMessages();
    updateComposer();
  }
  if (started && scope === privateInputScope(session) && version === selectionVersion && selectedId === threadId) {
    try {
      await reloadThread();
    } catch {
      // 重试已成功启动，后续刷新失败交由实时流和常规重连补齐，不误报“重试失败”。
    }
  }
}

function renderTurnError(error, turn = {}, { nativeTexts = nativeTurnErrorTexts(error), canRetry = false, existing = null } = {}) {
  const key = retryKey(selectedId, turn?.id);
  const retrying = canRetry && retryingTurnKeys.has(key);
  if (existing && typeof turnErrorSignature === "function") {
    const signature = turnErrorSignature(error, { nativeTexts, canRetry, retrying });
    if (existing.dataset?.errorSignature === signature) return existing;
  }
  return renderTurnErrorNotice(error, {
    nativeTexts,
    canRetry,
    retrying,
    onRetry: canRetry ? () => void retryFailedTurn(selectedId, turn.id) : null
  });
}

let pendingStreamItemFrame = null;
let pendingStreamSelection = null;
const pendingStreamItems = new Map();

function clearPendingStreamItems() {
  pendingStreamItems.clear();
  pendingStreamSelection = null;
  if (pendingStreamItemFrame != null && typeof cancelAnimationFrame === "function") {
    cancelAnimationFrame(pendingStreamItemFrame);
    pendingStreamItemFrame = null;
  }
}

export function scheduleMessages() {
  const mainPane = typeof getMainConversationPane === "function" ? getMainConversationPane() : null;
  if (mainPane) {
    mainPane.scheduleMessages();
    return;
  }
  clearPendingStreamItems();
  if (messageFrame != null) return;
  setMessageFrame(requestAnimationFrame(() => { setMessageFrame(null); renderMessages(); }));
}

function flushPendingStreamItems() {
  pendingStreamItemFrame = null;
  const expected = pendingStreamSelection;
  pendingStreamSelection = null;
  if (messageFrame != null || !pendingStreamItems.size
      || (expected && (expected.selectedId !== selectedId || expected.selectionVersion !== selectionVersion))) {
    pendingStreamItems.clear();
    return;
  }
  const entries = [...pendingStreamItems.entries()];
  pendingStreamItems.clear();
  const root = $("#messages");
  if (!root) return;
  const bottom = followMessages && !composerScroll?.collapsed;
  const oldTop = root.scrollTop;
  let needsFullRender = false;
  for (const [key, nextItem] of entries) {
    const cached = renderedItems.get(key);
    if (!cached || !cached.node?.isConnected) {
      needsFullRender = true;
      break;
    }
    const nextNode = renderItem(nextItem, cached.node, cached.inActivity, cached.running, key);
    if (nextNode !== cached.node) {
      needsFullRender = true;
      break;
    }
    cached.item = nextItem;
    if (cached.node.tagName === "DETAILS") cached.node._toolOutputItem = nextItem;
  }
  if (needsFullRender) {
    renderMessages();
    return;
  }
  if (bottom) root.scrollTop = root.scrollHeight;
  if (typeof messagesWidthAnchor !== "undefined") messagesWidthAnchor?.noteProgrammaticScroll?.(root, oldTop);
  setHistoryScrollTop(root.scrollTop);
  updateScrollControl();
}

// 纯流式 delta 快路径：已挂载条目直接喂给 StreamTextPacer 或原位刷新单节点，不置位 messageFrame，
// 防止每条 delta 击穿 flushStreamingTick() 退化为 60fps 全量 renderMessages() 拖慢切会话与点击响应；
// 仅在快路径确实接管渲染时才推进 cached.item，避免 prefers-reduced-motion 或同帧回退全量渲染时误判未变化而丢增量。
export function scheduleStreamItemUpdate(turnId, item) {
  const mainPane = typeof getMainConversationPane === "function" ? getMainConversationPane() : null;
  if (mainPane) {
    mainPane.scheduleStreamItemUpdate(turnId, item);
    return;
  }
  if (!turnId || !item?.id) { scheduleMessages(); return; }
  const key = `${turnId}:${item.id}`;
  const cached = renderedItems.get(key);
  if (!cached || !cached.node?.isConnected || cached.item?.type !== item.type) {
    scheduleMessages();
    return;
  }
  if (item.type === "reasoning" || item.type === "commandExecution") {
    // 折叠态 <details> 不渲染正文且摘要不随 delta 变化，同步引用后即可跳过整页重绘。
    if (cached.node.tagName === "DETAILS" && !cached.node.open) {
      cached.item = item;
      cached.node._toolOutputItem = item;
      return;
    }
    if (item.type === "reasoning") {
      const text = [item.summary, item.content]
        .flatMap(value => Array.isArray(value) ? value.map(entry => entry?.text || entry) : [value || ""])
        .join("\n\n");
      if (typeof feedStreamText === "function" && feedStreamText(key, text)) {
        cached.item = item;
        if (cached.node.tagName === "DETAILS") cached.node._toolOutputItem = item;
        return;
      }
    }
    if (messageFrame == null && typeof requestAnimationFrame === "function") {
      pendingStreamItems.set(key, item);
      pendingStreamSelection = { selectedId, selectionVersion };
      if (pendingStreamItemFrame == null) pendingStreamItemFrame = requestAnimationFrame(flushPendingStreamItems);
      return;
    }
    scheduleMessages();
    return;
  }
  if (item.type === "agentMessage" || item.type === "plan") {
    const text = textContent(item);
    if (!text.trim()) { scheduleMessages(); return; }
    if (typeof feedStreamText === "function" && feedStreamText(key, text)) {
      cached.item = item;
      return;
    }
  }
  scheduleMessages();
}

// StreamTextPacer 每帧推进优先走同帧局部原位更新快路径：直接复用当前 RAF 帧仅刷新脏节点并保持贴底，
// 消除二次 RAF 跳数与 60fps 全量遍历历史轮次/操作栏的开销；仅在节点未挂载、类型替换或退场收尾时回退完整 renderMessages()。
export function flushStreamingTick(dirtyKeys) {
  const mainPane = typeof getMainConversationPane === "function" ? getMainConversationPane() : null;
  if (mainPane) {
    mainPane.flushStreamingTick(dirtyKeys);
    return;
  }
  if (messageFrame != null || !Array.isArray(dirtyKeys) || !dirtyKeys.length) {
    scheduleMessages();
    return;
  }
  const root = $("#messages");
  if (!root) return;
  const bottom = followMessages && !composerScroll?.collapsed;
  const oldTop = root.scrollTop;
  let needsFullRender = false;
  for (const key of dirtyKeys) {
    const cached = renderedItems.get(key);
    if (!cached || !cached.node?.isConnected) {
      needsFullRender = true;
      break;
    }
    const streamState = typeof streamPacerRenderState === "function"
      ? streamPacerRenderState(key) : { displayedLength: -1, active: false };
    if (cached.streamDisplayedLength === streamState.displayedLength
        && cached.streamActive === streamState.active) {
      continue;
    }
    if (streamState.displayedLength < 0) {
      needsFullRender = true;
      break;
    }
    const nextNode = renderItem(cached.item, cached.node, cached.inActivity, cached.running, key);
    if (nextNode !== cached.node) {
      needsFullRender = true;
      break;
    }
    const nextStreamState = typeof streamPacerRenderState === "function"
      ? streamPacerRenderState(key) : { displayedLength: -1, active: false };
    cached.streamDisplayedLength = nextStreamState.displayedLength;
    cached.streamActive = nextStreamState.active;
  }
  if (needsFullRender) {
    renderMessages();
    return;
  }
  if (bottom) root.scrollTop = root.scrollHeight;
  if (typeof messagesWidthAnchor !== "undefined") messagesWidthAnchor?.noteProgrammaticScroll?.(root, oldTop);
  setHistoryScrollTop(root.scrollTop);
  updateScrollControl();
}
export function flushStreamingTickFor(pane, dirtyKeys) {
  if (!pane || pane.disposed || !pane.visible || !Array.isArray(dirtyKeys) || !dirtyKeys.length) return;
  if (pane.hasPendingRenderFrame?.()) {
    pane.scheduleMessages?.();
    return;
  }
  const root = pane.root;
  if (!root?.isConnected) return;
  const prefix = pane.streamKeyPrefix || "";
  const bottom = pane.followMessages && !(pane.isComposerCollapsed?.() === true);
  const oldTop = root.scrollTop;
  const itemCtx = pane.isMainHost ? null : {
    mode: pane.mode,
    threadId: pane.threadId,
    streamKeyPrefix: prefix,
    markdownOptions: pane.markdownOptions || null
  };
  let needsFullRender = false;
  for (const fullKey of dirtyKeys) {
    const key = prefix && fullKey.startsWith(prefix) ? fullKey.slice(prefix.length) : fullKey;
    const cached = pane.renderedItems.get(key);
    if (!cached || !cached.node?.isConnected) {
      needsFullRender = true;
      break;
    }
    const streamState = typeof streamPacerRenderState === "function"
      ? streamPacerRenderState(fullKey) : { displayedLength: -1, active: false };
    if (cached.streamDisplayedLength === streamState.displayedLength
        && cached.streamActive === streamState.active) continue;
    if (streamState.displayedLength < 0) {
      needsFullRender = true;
      break;
    }
    const nextNode = renderItem(cached.item, cached.node, cached.inActivity, cached.running, key, itemCtx);
    if (nextNode !== cached.node) {
      needsFullRender = true;
      break;
    }
    const nextStreamState = typeof streamPacerRenderState === "function"
      ? streamPacerRenderState(fullKey) : { displayedLength: -1, active: false };
    cached.streamDisplayedLength = nextStreamState.displayedLength;
    cached.streamActive = nextStreamState.active;
  }
  if (needsFullRender) {
    pane.renderMessages?.();
    return;
  }
  if (bottom) root.scrollTop = root.scrollHeight;
  pane.widthAnchor?.noteProgrammaticScroll?.(root, oldTop);
  pane.setHistoryScrollTop?.(root.scrollTop);
  pane.updateScrollControl?.();
}

export function scheduleStreamItemUpdateFor(pane, turnId, item) {
  if (!pane || pane.disposed || !pane.visible) return;
  if (!turnId || !item?.id) { pane.scheduleMessages?.(); return; }
  const key = `${turnId}:${item.id}`;
  const fullKey = pane.streamKeyPrefix ? `${pane.streamKeyPrefix}${key}` : key;
  const cached = pane.renderedItems.get(key);
  if (!cached || !cached.node?.isConnected || cached.item?.type !== item.type) {
    pane.scheduleMessages?.();
    return;
  }
  if (item.type === "reasoning" || item.type === "commandExecution") {
    if (cached.node.tagName === "DETAILS" && !cached.node.open) {
      cached.item = item;
      cached.node._toolOutputItem = item;
      return;
    }
    if (item.type === "reasoning") {
      const text = [item.summary, item.content]
        .flatMap(value => Array.isArray(value) ? value.map(entry => entry?.text || entry) : [value || ""])
        .join("\n\n");
      if (typeof feedStreamText === "function" && feedStreamText(fullKey, text)) {
        cached.item = item;
        if (cached.node.tagName === "DETAILS") cached.node._toolOutputItem = item;
        return;
      }
    }
    pane.schedulePendingStreamItem?.(key, item);
    return;
  }
  if (item.type === "agentMessage" || item.type === "plan") {
    const text = textContent(item);
    if (!text.trim()) { pane.scheduleMessages?.(); return; }
    if (typeof feedStreamText === "function" && feedStreamText(fullKey, text)) {
      cached.item = item;
      return;
    }
  }
  pane.scheduleMessages?.();
}

function historyGapIndex(turn) {
  const items = turn.items || [];
  let index = items.findIndex(item => item.id === turn.itemsCursorAnchor);
  if (index < 0) index = items.findIndex(item => !["userMessage", "modelChanged", "modelRerouted"].includes(item.type));
  if (index < 0) index = items.length;
  while (index > 0 && transcriptEventTypes.has(items[index - 1].type) && !items[index - 1].remoteHistoryContext) index--;
  return index;
}
export function renderMessages(keepScroll = true, paneCtx = null) {
  const mainPane = !paneCtx && typeof getMainConversationPane === "function" ? getMainConversationPane() : null;
  if (mainPane) {
    mainPane.renderMessages(keepScroll);
    return;
  }
  const pane = paneCtx || null;
  const mainBehavior = !pane || pane.isMainHost === true;
  if (!pane) {
    if (typeof clearPendingStreamItems === "function") clearPendingStreamItems();
    cancelAnimationFrame(messageFrame); setMessageFrame(null);
  }
  const root = pane ? pane.root : $("#messages");
  if (!root) return;
  scheduleMermaidBlocks();
  const activeThreadId = pane ? pane.threadId : selectedId;
  const activeTurns = pane ? pane.turns : turns;
  const activeFollow = pane ? pane.followMessages : followMessages;
  const activeSessionPlan = pane ? pane.sessionPlan : sessionPlan;
  const activeCreating = pane ? (pane.creating === true) : (typeof creating !== "undefined" && creating === true);
  const bottom = pane
    ? (pane.isMainHost ? activeFollow && !(pane.isComposerCollapsed?.() === true) : activeFollow)
    : activeFollow && !composerScroll?.collapsed;
  const oldHeight = root.scrollHeight, oldTop = root.scrollTop;
  const anchor = !keepScroll || !bottom ? visibleMessageAnchor(root) : null;
  const children = [], itemKeys = new Set(), turnKeys = new Set(), activityKeys = new Set();
  const relatedViewKind = mainBehavior ? (relatedSessionView?.kind || "") : pane.mode;
  if (pane && !pane.isMainHost) {
    pane.reconcileSentDisplays?.();
  } else if (reconcileSentMessageDisplays(activeThreadId, currentThreadDisplay()?.queuedMessages)) {
    renderQueueArea();
  }
  const sorted = (pane ? pane.getSortedTurns() : withSentMessageDisplays()).map(visibleTaskTurn);
  const origin = mainBehavior ? currentThreadDisplay()?.forkedFrom : null;
  if (origin?.threadId && origin.threadId !== activeThreadId) {
    const source = element("button", "fork-source text-button", `继续自聊天：${origin.title || "原会话"}`);
    source.type = "button"; source.prepend(icon("fork"));
    const scope = privateInputScope(session), sourceId = activeThreadId;
    source.onclick = () => {
      if (scope === privateInputScope(session) && selectedId === sourceId) void selectThread(origin.threadId);
    };
    children.push(source);
  }
  const lastRealTurn = [...sorted].reverse().find(turn => activeTurns.has(turn.id));
  const currentBackend = mainBehavior
    ? (typeof activeBackend === "function" ? activeBackend() : (pane ? pane.backend : "codex"))
    : pane.backend;
  const { suppressedErrorTurnIds, hiddenTurnIds, continuationTurnIds } = typeof computeRetryChainState === "function"
    ? computeRetryChainState(sorted, currentBackend)
    : { suppressedErrorTurnIds: new Set(), hiddenTurnIds: new Set(), continuationTurnIds: new Set() };
  // Claude 通过原生轮次标记或会话级快照识别；任务展示仍以各轮次自己的 plan 快照为准。
  const claudeSession = sorted.some(turn => turn?._nativeUserId) || Array.isArray(activeSessionPlan);
  loadMessageSkillChoices(sorted.flatMap(turn => turn.items || []), mainBehavior ? null : { threadId: activeThreadId, backend: currentBackend });
  const activeThread = pane ? pane.thread : thread;
  const activeRenderedItems = pane ? pane.renderedItems : renderedItems;
  const activeRenderedTurns = pane ? pane.renderedTurns : renderedTurns;
  const activeRenderedActivities = pane ? pane.renderedActivities : renderedActivities;
  const activeHistoryCursor = pane ? pane.historyCursor : historyCursor;
  const activeHistoryError = pane ? pane.historyError : historyError;
  const activeHistoryInitialized = pane ? pane.historyInitialized : historyInitialized;
  const activeWidthAnchor = pane ? pane.widthAnchor : (typeof messagesWidthAnchor !== "undefined" ? messagesWidthAnchor : null);
  const streamKeyPrefix = pane?.streamKeyPrefix || "";
  const isThreadRunning = () => pane ? pane.isActiveThread() : isActiveThread();
  const isCompactionLocked = () => pane ? pane.compactionLocked() : compactionLocked();
  const itemCtx = !mainBehavior ? {
    mode: pane.mode,
    threadId: activeThreadId,
    streamKeyPrefix,
    markdownOptions: pane.markdownOptions || null
  } : null;
  const activityCtx = !mainBehavior ? {
    renderedActivities: activeRenderedActivities,
    thread: activeThread,
    scheduleMessages: pane.scheduleMessages,
    scheduleHistoryLoad: pane.scheduleHistoryLoad,
    compactionLocked: isCompactionLocked,
    nativeDialog: pane.nativeDialog ?? null
  } : null;
  if (activeHistoryError && sorted.length)
    children.push(historyLoadButton("最新记录加载失败，重试", () => void (pane ? pane.loadHistory(false) : loadHistory())));
  if (activeHistoryCursor) {
    const load = root.querySelector(":scope > .history-load[data-history-page='older']")
      || historyLoadButton("加载更早的消息", () => void (pane ? pane.loadHistory(true) : loadHistory(true)));
    load.dataset.turnId = "";
    load.dataset.historyPage = "older";
    children.push(load);
  }
  for (const turn of sorted) {
    if (hiddenTurnIds.has(turn.id)) continue;
    const group = activeRenderedTurns.get(turn.id) || element("section", "turn"), items = [];
    group.dataset.turnId = turn.id; activeRenderedTurns.set(turn.id, group); turnKeys.add(turn.id);
    let historyLoad = null;
    if (turn.itemsNextCursor) {
      historyLoad = group.querySelector(".history-load")
        || historyLoadButton("加载更早的过程记录",
          () => void (pane ? pane.loadHistory(true, turn.id) : loadHistory(true, selectionVersion, turn.id)), turn.id);
      historyLoad.dataset.historyPage = "older";
    }
    const nativeErrorTexts = typeof nativeTurnErrorTexts === "function" ? nativeTurnErrorTexts(turn.error) : null;
    const isDuplicateAgyErrorMessage = item => turn.error?.source === "antigravity"
      && (item?.type === "agentMessage" && !!nativeErrorTexts?.includes(textContent(item))
        || item?.type === "error" && item.source === "antigravity"
          && typeof item.id === "string" && item.id.startsWith("agy-error-")
          && !!nativeErrorTexts?.includes(item.nativeMessage ?? item.message));
    const turnItems = turn.items || [];
    // 用户要求兼容 Antigravity 原生异步唤醒（主 session/prompt 返回后由后台任务/子代理唤醒续跑）：
    // 后端保留末轮原终态，经 Conversation::view 与 thread/status/changed 下发权威 passiveActiveTurnId / passiveStartedAtMs；
    // 前端仅在非子代理视图且权威 passiveActiveTurnId 精确命中当前末轮时启用被动续跑动效，避免并发读、发新消息空窗或子代理视图误把旧末轮复活。
    const passiveAgyRunning = turn === lastRealTurn
      && currentBackend === "antigravity"
      && (pane
        ? activeThread != null
          && activeThread.viewKind !== "subagent"
          && pane.mode !== "subagent"
          && activeThread.passiveActiveTurnId === turn.id
          && isThreadRunning()
          && turn.status !== "inProgress"
          && !isCompactionLocked()
        : thread != null
          && thread.viewKind !== "subagent"
          && thread.passiveActiveTurnId === turn.id
          && isActiveThread()
          && turn.status !== "inProgress"
          && !compactionLocked());
    const turnRunning = turn === lastRealTurn
      && (turn.status === "inProgress" || passiveAgyRunning)
      && (activeThread == null || isThreadRunning());
    const finalIndex = finalMessageIndex(turn, {
      ignoreItem: isDuplicateAgyErrorMessage,
      running: turnRunning
    });
    for (const item of turnItems) itemKeys.add(`${turn.id}:${item.id}`);
    const renderMessage = (item, inActivity = false) => {
      const key = `${turn.id}:${item.id}`, cached = activeRenderedItems.get(key);
      const streamKey = streamKeyPrefix ? `${streamKeyPrefix}${key}` : key;
      const running = turnRunning && (["inProgress", "running"].includes(item.status) || item.type === "reasoning" && item === turnItems.at(-1));
      const editing = mainBehavior && item.type === "userMessage" && editingMessage?.threadId === activeThreadId && editingMessage.messageId === item.id;
      const skillKey = userMessageHasSkills(item)
        ? JSON.stringify([skillRenderVersion, (item.content || []).filter(part => part.type === "skill")]) : "";
      const relatedEnabled = subagentsEnabled();
      // 服务重启后内联图片重新注册的 URL 与缓存一致；mediaVersion 推进时须打破旧节点短路，重新加载失败占位图。
      const mediaVersion = itemMediaReadVersion(item);
      const streamState = typeof streamPacerRenderState === "function"
        ? streamPacerRenderState(streamKey) : { displayedLength: -1, active: false };
      const node = cached?.item === item
        && cached.inActivity === inActivity && cached.running === running
        && cached.editing === editing && cached.skillKey === skillKey && cached.markdownVersion === markdownRenderVersion
        && cached.relatedViewKind === relatedViewKind && cached.relatedEnabled === relatedEnabled
        && cached.mediaVersion === mediaVersion
        && cached.streamDisplayedLength === streamState.displayedLength
        && cached.streamActive === streamState.active
        ? cached.node
        : renderItem(item, cached?.item.type === item.type ? cached.node : null, inActivity, running, key, itemCtx);
      const nextStreamState = typeof streamPacerRenderState === "function"
        ? streamPacerRenderState(streamKey) : { displayedLength: -1, active: false };
      node.dataset.key = key;
      if (streamKeyPrefix) node.dataset.streamKey = streamKey;
      activeRenderedItems.set(key, {
        item, node, inActivity, running, editing, skillKey, relatedViewKind, relatedEnabled, mediaVersion,
        markdownVersion: markdownRenderVersion,
        streamDisplayedLength: nextStreamState.displayedLength,
        streamActive: nextStreamState.active
      });
      if (editing) node.messageActionBinding?.dispose();
      else if (item.type === "userMessage" || item.type === "agentMessage") {
        const threadId = activeThreadId;
        const paneReadOnly = pane ? pane.isReadOnly() : threadReadOnly(threadId);
        renderMessageActions(node, item, {
          threadId, inActivity,
          readOnly: !mainBehavior ? true : (paneReadOnly || !threadSentMessageEditAllowed(threadId)),
          turnInProgress: isThreadRunning(),
          editSupported: mainBehavior && !item.remoteDirectSend && activeThread?.id === activeThreadId && connected && !busy && !stopping && !pending
            && !editingMessage && !editingQueuedMessage && !isCompactionLocked()
            && threadSentMessageEditAllowed(threadId),
          completed: !turnRunning || item.status === "completed",
          turnId: turn.id,
          forkSupported: mainBehavior && threadForkAllowed(threadId) && !inActivity
            && ["completed", "failed", "interrupted"].includes(turn.status),
          forkDisabled: !mainBehavior ? true : (!forkAvailable(threadId) || !!editingMessage || !!editingQueuedMessage)
        }, {
          icon,
          copy: message => {
            const text = messageCopyText(message);
            if (text) void copyText(text); else notice("这条消息没有可复制的文字");
          },
          edit: message => { if (mainBehavior) beginMessageEdit(threadId, message); },
          fork: turnId => { if (mainBehavior) void forkThread(turnId, threadId); }
        });
      }
      return node;
    };
    let work = [];
    const content = [];
    // 用户要求恢复后单独压缩仍位于旧回复之后；最后回复独立展示时，只暂存其后的时间线事件，保留此前事件和活动折叠位置。
    const afterFinalEvents = [];
    const afterTurnEvents = [];
    const historyGap = historyGapIndex(turn);
    const flushActivity = () => {
      if (!work.length) return;
      const collapsible = finalIndex >= 0 && turn.status !== "interrupted" && turnItems[finalIndex].phase !== "commentary"
        && (!turnRunning || turnItems[finalIndex].phase === "final_answer");
      content.push({ work, collapsible });
      work = [];
    };
    for (let index = 0; index < turnItems.length; index++) {
      if (historyLoad && index === historyGap) {
        flushActivity(); content.push({ historyLoad });
      }
      const item = turnItems[index];
      if (index === finalIndex) continue;
      if (isDuplicateAgyErrorMessage(item)) continue;
      // 用户要求 Claude 压缩从开始就位于正确位置；同一锚点的运行、未知与终态共用尾部事件区。
      if ((finalIndex >= 0 || item.backend === "claude") && compactionAfterTurn(item, turnItems, index)
          || afterTurnEvents[0]?.backend === "claude" && transcriptEventTypes.has(item.type)) {
        afterTurnEvents.push(item);
        continue;
      }
      // 用户要求报错独立成行展示：位于最终回复之后的 error 项随尾部时间线留在回复正下方独占一行，不并入前置折叠活动。
      if (finalIndex >= 0 && index > finalIndex && (transcriptEventTypes.has(item.type) || item.type === "error")) {
        afterFinalEvents.push(item);
        continue;
      }
      if (isSubagentItem(item) && ["wait", "wait_agent"].includes(subagentTool(item))) continue;
      if (item.type === "reasoning" && !reasoningPreviewText(item) && !(turnRunning && item === turnItems.at(-1))) continue;
      if (["agentMessage", "plan"].includes(item.type) && !textContent(item).trim()) continue;
      // 已回答的 Claude 与 Antigravity 提问是用户发出的回复，与用户消息一样在原位置单独显示，不并入折叠的工作分组。
      if (item.type === "userMessage" || transcriptEventTypes.has(item.type) || claudeQuestionReplies(item)) {
        flushActivity(); content.push({ item });
      }
      else work.push(item);
    }
    flushActivity();
    if (historyLoad && historyGap === turnItems.length) content.push({ historyLoad });
    const activeFlags = activeThread?.status?.status?.activeFlags || activeThread?.status?.activeFlags || [];
    // 轮次开始事件可能先于用户消息；空活动占位须等本轮用户消息可见后再出现。
    // 例外：Codex 空输入原位重试轮次没有 userMessage，启动后须立即显示处理中占位，避免短暂空白。
    const awaitingClaude = turn === lastRealTurn && claudeTurnAwaitingStart(turn);
    if ((turnRunning || awaitingClaude) && finalIndex < 0 && !content.at(-1)?.work
        && (turnItems.some(item => item.type === "userMessage") || continuationTurnIds.has(turn.id))
        && !isCompactionLocked() && !activeThread?.requests?.length
        && !activeFlags.some(flag => ["waitingOnApproval", "waitingOnUserInput"].includes(flag)))
      content.push({ work: [], collapsible: false });
    if (historyLoad) {
      const index = content.findIndex(part => part.historyLoad);
      let activity = content.slice(index + 1).find(part => part.work);
      if (!activity) {
        activity = { work: [], collapsible: false };
        content.splice(index, 1, activity);
      } else content.splice(index, 1);
      activity.historyLoad = historyLoad;
    }
    const activities = content.filter(part => part.work);
    const passiveStartedAtMs = passiveAgyRunning ? activeThread.passiveStartedAtMs ?? null : null;
    const live = activityPresentation(turn, turnRunning, Date.now(), {
      passiveStartedAtMs,
      ...(pane ? { nativeDialog: pane.nativeDialog ?? null } : {})
    }).live;
    const header = live ? activities[0] : activities.at(-1);
    for (const part of content) {
      if (part.item) { items.push(renderMessage(part.item)); continue; }
      const activity = renderActivity(turn, part.work, live, part.collapsible, renderMessage, part === header, part.historyLoad, passiveStartedAtMs, activityCtx);
      activityKeys.add(activity.dataset.activityKey); items.push(activity);
    }
    if (finalIndex >= 0) {
      items.push(renderMessage(turnItems[finalIndex]));
      for (const item of afterFinalEvents) items.push(renderMessage(item));
    }
    if (finalIndex >= 0 && (!turnRunning || turnItems[finalIndex].phase === "final_answer")) {
      const editedFiles = renderEditedFiles(turn, group.querySelector(":scope > .edited-files-card"), activeThread?.cwd);
      if (editedFiles) items.push(editedFiles);
    }
    // 三实例终态错误统一采用无边框扁平提示；已被后续原位重试接替或折叠的失败轮次不再展示旧错误。
    if (turn.error && !suppressedErrorTurnIds.has(turn.id)) {
      const existingNotice = group.querySelector?.(":scope > .turn-error-notice") || null;
      if (!mainBehavior) {
        const canRetry = pane.canRetryFailedTurn?.(turn, lastRealTurn, currentBackend) === true;
        const retrying = canRetry && pane.isRetryingTurn?.(turn.id) === true;
        const sig = typeof turnErrorSignature === "function"
          ? turnErrorSignature(turn.error, { nativeTexts: nativeErrorTexts, canRetry, retrying }) : "";
        if (existingNotice && sig && existingNotice.dataset?.errorSignature === sig) {
          items.push(existingNotice);
        } else {
          items.push(renderTurnErrorNotice(turn.error, {
            nativeTexts: nativeErrorTexts,
            canRetry,
            retrying,
            onRetry: canRetry ? () => void pane.retryFailedTurn?.(turn.id) : null
          }));
        }
      } else {
        items.push(renderTurnError(turn.error, turn, {
          nativeTexts: nativeErrorTexts,
          canRetry: canRetryFailedTurn(turn, lastRealTurn, currentBackend),
          existing: existingNotice
        }));
      }
    }
    // 原生已结束但没有回复时保留已接收消息，结束等待提示；不把未知的结束原因说成用户主动停止。
    // 出字前停止由连接端按终端输入框确认为原生撤回（Rust _nativeWithdrawn）：原文回到原版终端输入框，不进入对话。
    if (turn._nativeEndedWithoutReply === true)
      items.push(element("small", "turn-end muted", turn._nativeWithdrawn === true
        ? "已撤回：Claude 在开始回复前停止，原文已放回原版终端输入框，不会进入对话"
        : "本轮已结束，未生成回复"));
    if (turn.status === "interrupted" && !turnRunning && (!turn._claudeAutoTurn || items.length || turn.nativeInterruption)) {
      // 用户要求 Claude 与 Codex 的轮次中断统一显示“已停止”；原生原文仅保留在悬浮说明，工具状态独立展示。
      // 仅使用已确认的中断状态，不伪装成用户正文，也不据此推断用户按了哪个按钮。
      const native = turn.nativeInterruption?.source === "claude";
      const note = element("small", "turn-end muted", "已停止");
      if (native) {
        note.dataset.nativeInterruption = turn.nativeInterruption.id;
        note.title = `Claude 原生中断记录：${turn.nativeInterruption.text}`;
      }
      items.push(note);
    }
    // Codex 与 Antigravity 每轮显示自己的快照；Claude 只在最新轮次底部显示会话级最新清单，
    // 旧轮次的 plan 仍保留在数据中用于恢复，但不重复渲染为多份用户界面清单。
    const latestClaudeTurn = claudeSession && turn === lastRealTurn;
    const plan = claudeSession
      ? latestClaudeTurn
        ? Array.isArray(activeSessionPlan) ? activeSessionPlan : Array.isArray(turn.plan) ? turn.plan : null
        : null
      : turn.plan;
    const turnPlan = renderTurnPlan(
      plan,
      turn.id,
      claudeSession ? "claude-session" : turn.id,
      pane?.turnPlanNodes ? { threadId: activeThreadId, nodesMap: pane.turnPlanNodes } : undefined
    );
    if (turnPlan) items.push(turnPlan);
    for (const item of afterTurnEvents) items.push(renderMessage(item));
    reconcileChildren(group, items);
    if (items.length) children.push(group);
  }
  // 场景 04b：已有会话发送遇到鉴权失效、未登录或 CLI 启动/退出失败时，在会话流末尾展示统一无边框错误提示。
  const inlineError = !activeCreating && activeThreadId && !isThreadRunning()
    && typeof threadInlineError === "function"
    ? threadInlineError(activeThreadId) : null;
  if (inlineError && typeof renderTurnErrorNotice === "function") {
    const existingInlineSection = root.querySelector?.(":scope > .turn-inline-error") || null;
    const existingInlineNotice = existingInlineSection?.querySelector?.(":scope > .turn-error-notice") || null;
    const inlineSig = typeof turnErrorSignature === "function"
      ? turnErrorSignature(inlineError, { canRetry: false, retrying: false }) : "";
    if (existingInlineSection && existingInlineNotice && inlineSig && existingInlineNotice.dataset?.errorSignature === inlineSig) {
      children.push(existingInlineSection);
    } else {
      const inlineSection = existingInlineSection || element("section", "turn turn-inline-error");
      inlineSection.dataset.inlineError = "true";
      inlineSection.replaceChildren(renderTurnErrorNotice(inlineError, { canRetry: false }));
      children.push(inlineSection);
    }
  }
  if (!sorted.length && !inlineError) {
    if (!mainBehavior) {
      children.push(!activeHistoryInitialized || activeHistoryError
        ? pane.renderPlaceholder()
        : element("div", "empty-conversation", "此会话暂无消息。"));
    } else {
      children.push(activeCreating ? welcomeNode()
        : activeThreadId && (!activeHistoryInitialized || activeHistoryError)
          ? (pane?.renderPlaceholder ? pane.renderPlaceholder() : historyPlaceholder())
        : !activeThreadId ? welcomeNode()
        : element("div", "empty-conversation", "此会话暂无消息。"));
    }
  }
  reconcileChildren(root, children);
  if (mainBehavior) resizeEditorInput(editingMessage?.input);
  for (const key of activeRenderedItems.keys()) if (!itemKeys.has(key)) {
    activeRenderedItems.get(key).node.messageActionBinding?.dispose(); activeRenderedItems.delete(key);
  }
  if (typeof pruneStreamPacer === "function") {
    pruneStreamPacer(
      streamKeyPrefix ? new Set([...itemKeys].map(key => `${streamKeyPrefix}${key}`)) : itemKeys,
      streamKeyPrefix
    );
  }
  for (const key of activeRenderedTurns.keys()) if (!turnKeys.has(key)) activeRenderedTurns.delete(key);
  const retiredActivities = [];
  const activitiesMap = typeof activeRenderedActivities !== "undefined" ? activeRenderedActivities : renderedActivities;
  for (const key of [...activitiesMap.keys()]) if (!activityKeys.has(key)) {
    retiredActivities.push(activitiesMap.get(key));
    activitiesMap.delete(key);
  }
  if (retiredActivities.length) {
    const activeCommandGroups = new Set();
    for (const activity of activitiesMap.values()) {
      if (!activity?.commandGroups) continue;
      for (const group of activity.commandGroups.values()) activeCommandGroups.add(group);
    }
    for (const retired of retiredActivities) {
      if (!retired?.commandGroups) continue;
      for (const group of retired.commandGroups.values()) {
        if (!activeCommandGroups.has(group)) group?.commandGroupState?.cancelTransition?.();
      }
    }
  }
  syncActivityTimer();
  if (pane) pane.syncHistoryButtons?.();
  else syncHistoryButtons();
  if (keepScroll && bottom) root.scrollTop = root.scrollHeight;
  else {
    const node = anchor?.key ? activeRenderedItems.get(anchor.key)?.node : anchor?.node;
    if (node?.isConnected && node.getBoundingClientRect().height)
      root.scrollTop += node.getBoundingClientRect().top - root.getBoundingClientRect().top - anchor.offset;
    else if (!keepScroll) root.scrollTop = oldTop + root.scrollHeight - oldHeight;
  }
  activeWidthAnchor?.noteProgrammaticScroll?.(root, oldTop);
  if (pane) {
    pane.setHistoryScrollTop?.(root.scrollTop);
    if (!activeFollow) activeWidthAnchor?.scheduleRefresh?.();
    pane.updateScrollControl?.();
    pane.scheduleHistoryLoad?.();
  } else {
    setHistoryScrollTop(root.scrollTop);
    if (!activeFollow) activeWidthAnchor?.scheduleRefresh();
    updateScrollControl();
    scheduleHistoryLoad();
  }
}
export function restoreTranscript(id) {
  const scope = typeof privateInputScope === "function" ? privateInputScope(session) : null;
  const returning = relatedReturnTranscript?.scope === scope
    && relatedReturnTranscript.threadId === id ? relatedReturnTranscript : null;
  const liveStore = typeof getLiveThreadStore === "function" && scope
    ? getLiveThreadStore(scope, id, { touch: true }) : null;
  if (liveStore?.hydrated) {
    const cachedView = normalizeRelatedView(liveStore.relatedView, id);
    if ((relatedSessionView?.kind === "side" || cachedView?.kind === "side") && liveStore.sideHistoryVersion !== 1) {
      if (typeof removeLiveThreadStore === "function") removeLiveThreadStore(scope, id);
      transcriptCache.remove(session?.device.id, id);
      if (readScope) void readCache.remove(readScope, "transcript", id).catch(() => {});
      return null;
    }
    // 命中多会话实时状态池（Per-Thread Live Store）：直接恢复最新纯数据与 DOM 视图池，实现切换会话零加载展示；
    // 若同时来自子页返回（returning），沿用父页保留的 DOM 节点并采用后台实时同步后的最新数据。
    const view = returning?.view || (typeof takeLiveThreadView === "function" ? takeLiveThreadView(scope, id) : null);
    if (returning) {
      setSelectedModel(returning.selectedModel); setSelectedEffort(returning.selectedEffort);
      setRelatedReturnTranscript(null);
    }
    if (!relatedSessionView && cachedView) {
      setRelatedSessionView(cachedView);
      if (!relatedThreadViews.has(id)) relatedThreadViews.set(id, cachedView);
      syncRelatedSessionLayout();
    }
    const restoredTurns = new Map([...liveStore.turns.entries()].filter(([, turn]) => !legacySentDisplayTurn(turn)));
    const mainPane = typeof getMainConversationPane === "function" ? getMainConversationPane() : null;
    if (mainPane) {
      const restoredEvents = [...(liveStore.transcriptEvents?.values?.() || [])];
      replaceTranscriptEvents(restoredEvents);
      if (view) {
        for (const [key, value] of view.items) mainPane.state.renderedItems.set(key, value);
        for (const [key, value] of view.groups) mainPane.state.renderedTurns.set(key, value);
        for (const [key, value] of view.activities) mainPane.state.renderedActivities.set(key, value);
      }
      mainPane.hydrateFromSnapshot({
        turns: restoredTurns,
        thread: liveStore.thread?.id === id ? liveStore.thread : undefined,
        claudeOrder: Array.isArray(liveStore.claudeOrder) ? liveStore.claudeOrder : null,
        sessionPlan: !turnFieldVersions.has("$session:plan")
          ? (claudeThreadId(id) && Array.isArray(liveStore.sessionPlan) ? liveStore.sessionPlan : null)
          : undefined,
        partialItems: liveStore.partialItems,
        touchedTurns: liveStore.touchedTurns,
        touchedItems: liveStore.touchedItems,
        touchedFields: liveStore.touchedFields,
        historyCursor: liveStore.historyCursor,
        knownTurnCount: liveStore.knownTurnCount,
        sideHistoryVersion: liveStore.sideHistoryVersion,
        followMessages: liveStore.followMessages,
        scrollTop: liveStore.scrollTop,
        syncState: liveStore.syncState
      });
    } else {
      replaceMainSessionTurns(restoredTurns);
      if (liveStore.thread?.id === id) updateMainSessionThread(liveStore.thread);
      if (Array.isArray(liveStore.claudeOrder) && typeof restoreClaudeHistoryOrder === "function") {
        restoreClaudeHistoryOrder(liveStore.claudeOrder);
      }
      // 仅 Claude 恢复会话级 sessionPlan；须在登记 turnFieldVersions 之前执行，避免刚写入 "$session:plan" 后把自己拦截清空。
      if (!turnFieldVersions.has("$session:plan")) setSessionPlan(claudeThreadId(id) && Array.isArray(liveStore.sessionPlan) ? liveStore.sessionPlan : null);
      if (typeof partialItems !== "undefined" && liveStore.partialItems?.size) {
        for (const partialKey of liveStore.partialItems) partialItems.add(partialKey);
      }
      // 将后台实时摄入修改过的轮次/条目/字段同步登记到前台版本表，配合 mergeHistoryTurn 的 liveTouched 保护，
      // 防止随后触发的静默历史校准把已定稿或流式领先的实时条目回滚到较慢快照。
      if ((liveStore.touchedTurns?.size || liveStore.touchedItems?.size || liveStore.touchedFields?.size)
          && typeof setMessageVersion === "function" && typeof turnVersions !== "undefined"
          && typeof itemVersions !== "undefined") {
        const nextVer = setMessageVersion((typeof messageVersion === "number" ? messageVersion : 0) + 1);
        for (const turnId of liveStore.touchedTurns || []) turnVersions.set(turnId, nextVer);
        for (const itemKey of liveStore.touchedItems || []) itemVersions.set(itemKey, nextVer);
        for (const fieldKey of liveStore.touchedFields || []) turnFieldVersions.set(fieldKey, nextVer);
      }
      if (view) {
        for (const [key, value] of view.items) renderedItems.set(key, value);
        for (const [key, value] of view.groups) renderedTurns.set(key, value);
        for (const [key, value] of view.activities) renderedActivities.set(key, value);
      }
      const eventsList = [...(liveStore.transcriptEvents?.values?.() || [])];
      replaceTranscriptEvents(eventsList);
      setHistoryCursor(liveStore.historyCursor); setHistoryInitialized(true);
    }
    const eventsList = [...(liveStore.transcriptEvents?.values?.() || [])];
    const snapshot = {
      turns: [...restoredTurns.values()],
      transcriptEvents: eventsList,
      historyCursor: liveStore.historyCursor,
      recentWindowTurns: liveStore.recentWindowTurns,
      recentWindowCursor: liveStore.recentWindowCursor,
      sessionPlan: liveStore.sessionPlan,
      followMessages: liveStore.followMessages,
      scrollTop: liveStore.scrollTop,
      anchor: liveStore.anchor,
      relatedView: liveStore.relatedView,
      sideHistoryVersion: liveStore.sideHistoryVersion,
      ephemeral: liveStore.ephemeral,
      knownTurnCount: liveStore.knownTurnCount,
      title: liveStore.thread?.title || returning?.snapshot?.title || "",
      cwd: liveStore.thread?.cwd || returning?.snapshot?.cwd || "",
      _fromLiveStore: true,
      _liveSyncState: liveStore.syncState
    };
    setRecentHistoryPage(snapshot);
    setFollowMessages(liveStore.followMessages);
    // live 状态无需进入待校准锁，切入后即可立即上翻加载更早历史；stale 状态保留旧画面同时等待静默补拉。
    setTranscriptChecking(liveStore.syncState !== "live");
    // 切回已在后台流式输出的会话时，直接以当前已累计全文长度打底，绝不从第 0 字重播打字机。
    if (typeof seedStreamPacerFromTurns === "function") seedStreamPacerFromTurns(restoredTurns);
    renderMessages();
    const root = $("#messages");
    if (root) {
      const beforeTop = root.scrollTop;
      root.scrollTop = liveStore.followMessages ? root.scrollHeight : liveStore.scrollTop || 0;
      const anchor = liveStore.anchor && renderedItems.get(liveStore.anchor.key)?.node;
      if (!liveStore.followMessages && anchor?.isConnected)
        root.scrollTop += anchor.getBoundingClientRect().top - root.getBoundingClientRect().top - liveStore.anchor.offset;
      if (typeof messagesWidthAnchor !== "undefined") messagesWidthAnchor?.noteProgrammaticScroll?.(root, beforeTop);
      setHistoryScrollTop(root.scrollTop);
      if (!liveStore.followMessages && typeof messagesWidthAnchor !== "undefined") messagesWidthAnchor?.scheduleRefresh();
    }
    return snapshot;
  }
  const cached = returning?.snapshot || transcriptCache.get(session?.device.id, id);
  if (!cached) return null;
  const cachedView = normalizeRelatedView(cached.relatedView, id);
  if ((relatedSessionView?.kind === "side" || cachedView?.kind === "side") && cached.sideHistoryVersion !== 1) {
    transcriptCache.remove(session?.device.id, id);
    if (readScope) void readCache.remove(readScope, "transcript", id).catch(() => {});
    return null;
  }
  const view = returning?.view || transcriptCache.takeView(session.device.id, id);
  if (returning) {
    setSelectedModel(returning.selectedModel); setSelectedEffort(returning.selectedEffort);
    setRelatedReturnTranscript(null);
  }
  if (!relatedSessionView && cachedView) {
    setRelatedSessionView(cachedView);
    if (!relatedThreadViews.has(id)) relatedThreadViews.set(id, cachedView);
    syncRelatedSessionLayout();
  }
  const nextTurns = view?.turns || new Map(cached.turns.filter(turn => !legacySentDisplayTurn(turn)).map(turn => [turn.id, turn]));
  const mainPane = typeof getMainConversationPane === "function" ? getMainConversationPane() : null;
  if (mainPane) {
    replaceTranscriptEvents(cached.transcriptEvents);
    if (view) {
      for (const [key, value] of view.items) mainPane.state.renderedItems.set(key, value);
      for (const [key, value] of view.groups) mainPane.state.renderedTurns.set(key, value);
      for (const [key, value] of view.activities) mainPane.state.renderedActivities.set(key, value);
    }
    mainPane.hydrateFromSnapshot({
      turns: nextTurns,
      claudeOrder: Array.isArray(cached.claudeOrder) ? cached.claudeOrder : null,
      sessionPlan: !turnFieldVersions.has("$session:plan")
        ? (claudeThreadId(id) && Array.isArray(cached.sessionPlan) ? cached.sessionPlan : null)
        : undefined,
      historyCursor: cached.historyCursor,
      knownTurnCount: cached.knownTurnCount ?? null,
      sideHistoryVersion: cached.sideHistoryVersion ?? null,
      followMessages: cached.followMessages,
      scrollTop: cached.scrollTop,
      syncState: "stale"
    });
  } else {
    replaceMainSessionTurns(nextTurns);
    if (Array.isArray(cached.claudeOrder) && typeof restoreClaudeHistoryOrder === "function") {
      restoreClaudeHistoryOrder(cached.claudeOrder);
    }
    // 仅 Claude 恢复会话级 sessionPlan；Codex 与 Antigravity 按轮次使用各自 turn.plan。
    if (!turnFieldVersions.has("$session:plan")) setSessionPlan(claudeThreadId(id) && Array.isArray(cached.sessionPlan) ? cached.sessionPlan : null);
    if (view) {
      for (const [key, value] of view.items) renderedItems.set(key, value);
      for (const [key, value] of view.groups) renderedTurns.set(key, value);
      for (const [key, value] of view.activities) renderedActivities.set(key, value);
    }
    replaceTranscriptEvents(cached.transcriptEvents);
    setHistoryCursor(cached.historyCursor); setHistoryInitialized(true);
  }
  setRecentHistoryPage(cached);
  setFollowMessages(cached.followMessages); setTranscriptChecking(true);
  if (typeof seedStreamPacerFromTurns === "function") seedStreamPacerFromTurns(turns);
  renderMessages();
  const root = $("#messages");
  if (root) {
    const beforeTop = root.scrollTop;
    root.scrollTop = cached.followMessages ? root.scrollHeight : cached.scrollTop || 0;
    const anchor = cached.anchor && renderedItems.get(cached.anchor.key)?.node;
    if (!cached.followMessages && anchor?.isConnected)
      root.scrollTop += anchor.getBoundingClientRect().top - root.getBoundingClientRect().top - cached.anchor.offset;
    if (typeof messagesWidthAnchor !== "undefined") messagesWidthAnchor?.noteProgrammaticScroll?.(root, beforeTop);
    setHistoryScrollTop(root.scrollTop);
    if (!cached.followMessages && typeof messagesWidthAnchor !== "undefined") messagesWidthAnchor?.scheduleRefresh();
  }
  return cached;
}
