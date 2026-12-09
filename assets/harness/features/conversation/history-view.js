// 会话正文视图：调度并渲染消息列表、恢复已暂存的正文；滚动、跟随与分页按钮等视图状态在 history-state.js，正文暂存在 transcript.js，加载占位在 history.js。

import {
  clearScrollShrinkBuffer, noteScrollShrinkBaseline, settleScrollAfterContentChange
} from "../../markdown.js";
import { renderMessageActions } from "../../message-actions.js";
import { visibleTaskTurn } from "../../background-tasks.js";
import { copyText } from "../../ui/clipboard.js";
import { $, element } from "../../ui/dom.js";
import { icon } from "../../ui/icons.js";
import { notice } from "../../ui/notice.js";
import { restoreTrackedScrollersIn } from "../../ui/scroll-follow.js";
import { syncExclusiveEmptyStage } from "../../ui/state-block.js";
import { renderItem, renderQueueArea, selectThread } from "../../core/actions.js";
import { getMainConversationPane, readMainSessionState } from "../../core/pane-registry.js";
import { busy, connected, session, stopping } from "../../core/state.js";
import { readCache, transcriptCache } from "../../core/stores.js";
import { blockingRequestState, replaceBlockingRequests } from "../approval-state.js";
import { setSelectedEffort, setSelectedModel } from "../composer/options-state.js";
import { resizeEditorInput } from "../composer/prompt-editor.js";
import { skillRenderVersion } from "../composer/skill-catalog.js";
import { observeSendTimingMessages } from "../composer/send-timing.js";
import { compactionLocked } from "./compaction.js";
import { forkAvailable, forkThread } from "./fork.js";
import {
  historyLoadButton, legacySentDisplayTurn, messageFrame, renderTurnPlan,
  setMessageFrame, setRecentHistoryPage, syncHistoryButtons, threadInlineError, updateScrollControl,
  visibleMessageAnchor
} from "./history-state.js";
import { historyPlaceholder, loadHistory, scheduleHistoryLoad } from "./history.js";
import { cloneTurnsMap, getLiveThreadStore, removeLiveThreadStore, takeLiveThreadView } from "./live-store.js";
import { feedStreamText, pruneStreamPacer, seedStreamPacerFromTurns, streamPacerRenderState } from "./stream-pacer.js";
import { pending } from "./pending-state.js";
import { relatedReturnTranscript, setRelatedReturnTranscript, welcomeNode } from "./selection-state.js";
import {
  compactionAfterTurn, replaceTranscriptEvents, transcriptEventTypes
} from "./transcript-events.js";
import {
  computeRetryChainState, nativeTurnErrorTexts, renderTurnErrorNotice,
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
import { resolvePendingFileReferencesInRoot } from "../messages/media.js";
import {
  abortIdleMessageEdit, beginMessageEdit, editingMessage, isLocalMessageEditInFlight, updateMessageEditor
} from "../messages/message-edit.js";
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
  threadForkAllowed, threadForkHistoryAllowed, threadReadOnly
} from "../session/capabilities.js";
import { relatedSessionView, relatedThreadViews, setRelatedSessionView } from "../session/related-state.js";
import { syncRelatedSessionLayout } from "../session/related.js";
import { currentThreadDisplay, readScope } from "../session/thread-cache.js";
import { composerScroll, messagesWidthAnchor } from "../shell-state.js";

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
  const mainState = readMainSessionState();
  if (messageFrame != null || !pendingStreamItems.size
      || (expected && (expected.selectedId !== mainState.selectedId || expected.selectionVersion !== mainState.selectionVersion))) {
    pendingStreamItems.clear();
    return;
  }
  const entries = [...pendingStreamItems.entries()];
  pendingStreamItems.clear();
  const root = $("#messages");
  if (!root) return;
  const bottom = mainState.followMessages && !composerScroll?.collapsed;
  const oldTop = root.scrollTop;
  const shrinkBaseline = bottom && typeof noteScrollShrinkBaseline === "function"
    ? noteScrollShrinkBaseline(root) : null;
  let needsFullRender = false;
  for (const [key, nextItem] of entries) {
    const cached = mainState.renderedItems.get(key);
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
  const hiddenByLayout = root.clientHeight === 0 && root.scrollHeight === 0;
  if (!hiddenByLayout) {
    let scrollMutated = false;
    if (bottom) {
      if (typeof settleScrollAfterContentChange === "function" && shrinkBaseline) {
        scrollMutated = settleScrollAfterContentChange(root, shrinkBaseline, { follow: true, allowAbsorb: true });
      } else root.scrollTop = root.scrollHeight;
    }
    if (typeof messagesWidthAnchor !== "undefined") messagesWidthAnchor?.noteProgrammaticScroll?.(root, oldTop, { force: scrollMutated });
    getMainConversationPane()?.setHistoryScrollTop?.(root.scrollTop);
    updateScrollControl();
  }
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
  const mainState = readMainSessionState();
  const key = `${turnId}:${item.id}`;
  const cached = mainState.renderedItems.get(key);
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
      pendingStreamSelection = { selectedId: mainState.selectedId, selectionVersion: mainState.selectionVersion };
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
  const mainState = readMainSessionState();
  const bottom = mainState.followMessages && !composerScroll?.collapsed;
  const oldTop = root.scrollTop;
  const shrinkBaseline = bottom && typeof noteScrollShrinkBaseline === "function"
    ? noteScrollShrinkBaseline(root) : null;
  let needsFullRender = false;
  for (const key of dirtyKeys) {
    const cached = mainState.renderedItems.get(key);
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
  const hiddenByLayout = root.clientHeight === 0 && root.scrollHeight === 0;
  if (!hiddenByLayout) {
    let scrollMutated = false;
    if (bottom) {
      if (typeof settleScrollAfterContentChange === "function" && shrinkBaseline) {
        scrollMutated = settleScrollAfterContentChange(root, shrinkBaseline, { follow: true, allowAbsorb: true });
      } else root.scrollTop = root.scrollHeight;
    }
    if (typeof messagesWidthAnchor !== "undefined") messagesWidthAnchor?.noteProgrammaticScroll?.(root, oldTop, { force: scrollMutated });
    getMainConversationPane()?.setHistoryScrollTop?.(root.scrollTop);
    updateScrollControl();
  }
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
  const shrinkBaseline = bottom && typeof noteScrollShrinkBaseline === "function"
    ? noteScrollShrinkBaseline(root) : null;
  const itemCtx = {
    mode: pane.mode,
    threadId: pane.threadId,
    streamKeyPrefix: prefix,
    markdownOptions: pane.markdownOptions || null,
    pane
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
  const hiddenByLayout = root.clientHeight === 0 && root.scrollHeight === 0;
  if (!hiddenByLayout) {
    let scrollMutated = false;
    if (bottom) {
      if (typeof settleScrollAfterContentChange === "function" && shrinkBaseline) {
        scrollMutated = settleScrollAfterContentChange(root, shrinkBaseline, { follow: true, allowAbsorb: true });
      } else root.scrollTop = root.scrollHeight;
    }
    pane.widthAnchor?.noteProgrammaticScroll?.(root, oldTop, { force: scrollMutated });
    if (scrollMutated || Math.abs(root.scrollTop - oldTop) >= 0.5) {
      pane.setHistoryScrollTop?.(root.scrollTop);
    }
    pane.updateScrollControl?.();
  }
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
// 用户要求会话区独占缺省态（欢迎页、空会话、历史/缺失错误 State Block）统一置于页面高度 4/6 线；
// 通过显式类名 .ui-state-stage 控制而不依赖 :has()，兼容旧版 Android WebView；骨架屏与真实消息轮次保持顶部起排。
export function syncMessagesEmptyState(root) {
  if (typeof syncExclusiveEmptyStage === "function") return syncExclusiveEmptyStage(root);
  if (!root?.classList?.toggle) return false;
  const sole = root.children?.length === 1 ? root.children[0] : null;
  const active = Boolean(
    sole && (
      sole.classList?.contains("welcome")
      || sole.classList?.contains("empty-conversation")
      || (sole.classList?.contains("ui-state-block") && !sole.classList?.contains("ui-state-block--compact"))
    )
  );
  root.classList.toggle("ui-state-stage", active);
  return active;
}
export function renderMessages(keepScroll = true, paneCtx = null) {
  const mainPane = !paneCtx && typeof getMainConversationPane === "function" ? getMainConversationPane() : null;
  if (mainPane) {
    mainPane.renderMessages(keepScroll);
    return;
  }
  const pane = paneCtx || null;
  const mainState = pane ? null : readMainSessionState();
  const allowEdit = pane ? pane.capabilities?.allowEdit === true : true;
  const allowFork = pane ? pane.capabilities?.allowFork === true : true;
  const allowCreating = pane ? pane.capabilities?.allowCreating === true : true;
  const useMainOrigin = !pane || pane.mode === "main";
  if (!pane) {
    if (typeof clearPendingStreamItems === "function") clearPendingStreamItems();
    cancelAnimationFrame(messageFrame); setMessageFrame(null);
  }
  const root = pane ? pane.root : $("#messages");
  if (!root) return;
  const timingRenderStarted = globalThis.performance?.now?.() ?? Date.now();
  scheduleMermaidBlocks();
  const activeThreadId = pane ? pane.threadId : mainState.selectedId;
  const activeTurns = pane ? pane.turns : mainState.turns;
  const activeFollow = pane ? pane.followMessages : mainState.followMessages;
  const activeSessionPlan = pane ? pane.sessionPlan : mainState.sessionPlan;
  const activeCreating = pane ? (pane.creating === true) : (mainState.creating === true);
  const bottom = activeFollow && !(pane ? (pane.isComposerCollapsed?.() === true) : Boolean(composerScroll?.collapsed));
  const oldHeight = root.scrollHeight, oldTop = root.scrollTop;
  const shrinkBaseline = keepScroll && bottom && typeof noteScrollShrinkBaseline === "function"
    ? noteScrollShrinkBaseline(root) : null;
  const prevOpenActivities = keepScroll && bottom && typeof root.querySelectorAll === "function"
    ? [...root.querySelectorAll(".activity-group[open]")] : [];
  const anchor = !keepScroll || !bottom ? visibleMessageAnchor(root) : null;
  const children = [], itemKeys = new Set(), turnKeys = new Set(), activityKeys = new Set();
  const relatedViewKind = useMainOrigin ? (relatedSessionView?.kind || "") : pane.mode;
  if (pane) {
    pane.reconcileSentDisplays?.();
  } else if (reconcileSentMessageDisplays(activeThreadId, currentThreadDisplay()?.queuedMessages)) {
    renderQueueArea();
  }
  const sorted = (pane ? pane.getSortedTurns() : withSentMessageDisplays()).map(visibleTaskTurn);
  const origin = useMainOrigin ? currentThreadDisplay()?.forkedFrom : null;
  if (origin?.threadId && origin.threadId !== activeThreadId) {
    // 遵循 DESIGN.md 第 12.1 / 56.1 条：折行首行居中由独立 .fork-source-icon 槽位容器承载，.ui-icon 仅保留 16px 图形规格。
    const source = element("button", "fork-source text-button");
    source.type = "button";
    const mark = element("span", "fork-source-icon");
    mark.setAttribute("aria-hidden", "true");
    mark.append(icon("fork"));
    source.append(mark, element("span", "fork-source-label", `继续自聊天：${origin.title || "原会话"}`));
    const scope = privateInputScope(session), sourceId = activeThreadId;
    source.onclick = () => {
      if (scope === privateInputScope(session) && readMainSessionState().selectedId === sourceId) void selectThread(origin.threadId);
    };
    children.push(source);
  }
  const lastRealTurn = [...sorted].reverse().find(turn => activeTurns.has(turn.id));
  const currentBackend = pane
    ? pane.backend
    : (typeof activeBackend === "function" ? activeBackend() : "codex");
  const { suppressedErrorTurnIds, hiddenTurnIds, continuationTurnIds } = typeof computeRetryChainState === "function"
    ? computeRetryChainState(sorted, currentBackend)
    : { suppressedErrorTurnIds: new Set(), hiddenTurnIds: new Set(), continuationTurnIds: new Set() };
  let lastVisibleTurn = null;
  for (let i = sorted.length - 1; i >= 0; i--) {
    if (!hiddenTurnIds.has(sorted[i].id)) {
      lastVisibleTurn = sorted[i];
      break;
    }
  }
  // Claude 通过原生轮次标记或会话级快照识别；任务展示仍以各轮次自己的 plan 快照为准。
  const claudeSession = sorted.some(turn => turn?._nativeUserId) || Array.isArray(activeSessionPlan);
  const activeThread = pane ? pane.thread : mainState.thread;
  loadMessageSkillChoices(sorted.flatMap(turn => turn.items || []), {
    threadId: activeThreadId,
    backend: currentBackend,
    thread: activeThread
  });
  const activeRenderedItems = pane ? pane.renderedItems : mainState.renderedItems;
  const activeRenderedTurns = pane ? pane.renderedTurns : mainState.renderedTurns;
  const activeRenderedActivities = pane ? pane.renderedActivities : (mainState.renderedActivities?.size ? mainState.renderedActivities : renderedActivities);
  const activeHistoryCursor = pane ? pane.historyCursor : mainState.historyCursor;
  const activeHistoryError = pane ? pane.historyError : mainState.historyError;
  const activeHistoryInitialized = pane ? pane.historyInitialized : mainState.historyInitialized;
  const activeWidthAnchor = pane ? pane.widthAnchor : (typeof messagesWidthAnchor !== "undefined" ? messagesWidthAnchor : null);
  const streamKeyPrefix = pane?.streamKeyPrefix || "";
  const isThreadRunning = () => pane ? pane.isActiveThread() : isActiveThread();
  const isCompactionLocked = () => pane ? pane.compactionLocked() : compactionLocked();
  const itemCtx = pane ? {
    mode: pane.mode,
    threadId: activeThreadId,
    backend: currentBackend,
    thread: activeThread,
    streamKeyPrefix,
    markdownOptions: pane.markdownOptions || null,
    pane: pane.paneRef || pane
  } : {
    mode: "main",
    threadId: activeThreadId,
    backend: currentBackend,
    thread: activeThread,
    streamKeyPrefix,
    markdownOptions: null,
    pane: typeof getMainConversationPane === "function" ? getMainConversationPane() : null
  };
  const activityCtx = pane ? {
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
  let hasRunningTurn = false;
  let renderedEditingNode = false;
  for (const turn of sorted) {
    if (hiddenTurnIds.has(turn.id)) continue;
    const group = activeRenderedTurns.get(turn.id) || element("section", "turn"), items = [];
    group.dataset.turnId = turn.id; activeRenderedTurns.set(turn.id, group); turnKeys.add(turn.id);
    let historyLoad = null;
    if (turn.itemsNextCursor) {
      historyLoad = group.querySelector(".history-load")
        || historyLoadButton("加载更早的过程记录",
          () => void (pane ? pane.loadHistory(true, turn.id) : loadHistory(true, readMainSessionState().selectionVersion, turn.id)), turn.id);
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
      && activeThread != null
      && activeThread.viewKind !== "subagent"
      && (!pane || pane.mode !== "subagent")
      && activeThread.passiveActiveTurnId === turn.id
      && isThreadRunning()
      && turn.status !== "inProgress"
      && !isCompactionLocked();
    const turnRunning = turn === lastRealTurn
      && (turn.status === "inProgress" || passiveAgyRunning)
      && (activeThread == null || isThreadRunning());
    if (turnRunning) hasRunningTurn = true;
    // 用户要求（2026-12-07）：Antigravity 运行中引导采用双层状态模型、1:1 对齐 Antigravity App 外发版视觉：
    // 当前慢步骤未结束前，已接单的引导消息（pendingSteering: true）固定渲染在正文最底部，
    // 复用标准用户消息气泡（无文字徽章、无呼吸动画），并把进行中的“正在思考”指示器移至新气泡下方承接；
    // 旧慢步骤后续流式产生的思考/工具/正文继续在上方自然生长，待原生落盘晋升后气泡与指示器原地无缝衔接。
    const pendingSteerings = turnRunning
      ? turnItems.filter(item => item.type === "userMessage" && item.pendingSteering === true)
      : [];
    const timelineItems = pendingSteerings.length
      ? turnItems.filter(item => !(item.type === "userMessage" && item.pendingSteering === true))
      : turnItems;
    const finalIndex = finalMessageIndex(turn, {
      ignoreItem: isDuplicateAgyErrorMessage,
      running: turnRunning
    });
    const timelineFinalIndex = finalIndex >= 0
      ? (pendingSteerings.length ? timelineItems.indexOf(turnItems[finalIndex]) : finalIndex)
      : -1;
    for (const item of turnItems) itemKeys.add(`${turn.id}:${item.id}`);
    const renderMessage = (item, inActivity = false) => {
      const key = `${turn.id}:${item.id}`, cached = activeRenderedItems.get(key);
      const streamKey = streamKeyPrefix ? `${streamKeyPrefix}${key}` : key;
      const running = turnRunning && (["inProgress", "running"].includes(item.status) || item.type === "reasoning" && item === timelineItems.at(-1));
      const editing = allowEdit && item.type === "userMessage" && editingMessage?.threadId === activeThreadId && editingMessage.messageId === item.id;
      const skillKey = userMessageHasSkills(item, activeThreadId, currentBackend)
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
      if (item.type === "userMessage") {
        if (turnRunning && item.pendingSteering === true) node.dataset.pendingSteering = "true";
        else delete node.dataset.pendingSteering;
      }
      if (streamKeyPrefix) node.dataset.streamKey = streamKey;
      if (cached?.node && cached.node !== node) {
        cached.node.messageActionBinding?.dispose?.();
      }
      activeRenderedItems.set(key, {
        item, node, inActivity, running, editing, skillKey, relatedViewKind, relatedEnabled, mediaVersion,
        markdownVersion: markdownRenderVersion,
        streamDisplayedLength: nextStreamState.displayedLength,
        streamActive: nextStreamState.active
      });
      if (editing) {
        renderedEditingNode = true;
        node.messageActionBinding?.dispose();
        if (cached?.node === node && typeof updateMessageEditor === "function") updateMessageEditor();
      }
      else if (item.type === "userMessage" || item.type === "agentMessage") {
        const threadId = activeThreadId;
        const paneReadOnly = pane ? pane.isReadOnly() : threadReadOnly(threadId);
        // 用户要求（2026-12-07）：Antigravity ACP `session/fork` 仅支持从最新进度分支（`forkHistory: false`），
        // 因此仅在最后一条已结束回复下方提供 ⋯ → 分支到新聊天，较早历史回复不渲染该入口。
        const forkHistoryAllowed = typeof threadForkHistoryAllowed === "function"
          ? threadForkHistoryAllowed(threadId)
          : activeThread?.capabilities?.forkHistory !== false;
        const turnForkEligible = forkHistoryAllowed
          || (turn === lastVisibleTurn && turn === lastRealTurn && !isThreadRunning());
        renderMessageActions(node, item, {
          threadId, inActivity,
          readOnly: !allowEdit ? true : (paneReadOnly || !threadSentMessageEditAllowed(threadId)),
          turnInProgress: isThreadRunning(),
          editSupported: allowEdit && !item.remoteDirectSend && activeThread?.id === activeThreadId && connected && !busy && !stopping && !pending
            && !editingMessage && !editingQueuedMessage && !isCompactionLocked()
            && threadSentMessageEditAllowed(threadId),
          completed: !turnRunning || item.status === "completed",
          turnId: turn.id,
          forkSupported: allowFork && threadForkAllowed(threadId) && !inActivity
            && ["completed", "failed", "interrupted"].includes(turn.status)
            && turnForkEligible,
          forkDisabled: !allowFork ? true : (!forkAvailable(threadId) || !!editingMessage || !!editingQueuedMessage)
        }, {
          icon,
          copy: message => {
            const text = messageCopyText(message);
            if (text) void copyText(text); else notice("这条消息没有可复制的文字");
          },
          edit: message => { if (allowEdit) beginMessageEdit(threadId, message); },
          fork: turnId => { if (allowFork) void forkThread(turnId, threadId); }
        });
      }
      return node;
    };
    let work = [];
    const content = [];
    // 用户要求恢复后单独压缩仍位于旧回复之后；最后回复独立展示时，只暂存其后的时间线事件，保留此前事件和活动折叠位置。
    const afterFinalEvents = [];
    const afterTurnEvents = [];
    const historyGap = historyGapIndex(pendingSteerings.length ? { ...turn, items: timelineItems } : turn);
    const flushActivity = () => {
      if (!work.length) return;
      const collapsible = timelineFinalIndex >= 0 && turn.status !== "interrupted" && timelineItems[timelineFinalIndex].phase !== "commentary"
        && (!turnRunning || timelineItems[timelineFinalIndex].phase === "final_answer");
      content.push({ work, collapsible });
      work = [];
    };
    for (let index = 0; index < timelineItems.length; index++) {
      if (historyLoad && index === historyGap) {
        flushActivity(); content.push({ historyLoad });
      }
      const item = timelineItems[index];
      if (index === timelineFinalIndex) continue;
      if (isDuplicateAgyErrorMessage(item)) continue;
      // 用户要求 Claude 压缩从开始就位于正确位置；同一锚点的运行、未知与终态共用尾部事件区。
      if ((timelineFinalIndex >= 0 || item.backend === "claude") && compactionAfterTurn(item, timelineItems, index)
          || afterTurnEvents[0]?.backend === "claude" && transcriptEventTypes.has(item.type)) {
        afterTurnEvents.push(item);
        continue;
      }
      // 用户要求报错独立成行展示：位于最终回复之后的 error 项随尾部时间线留在回复正下方独占一行，不并入前置折叠活动。
      if (timelineFinalIndex >= 0 && index > timelineFinalIndex && (transcriptEventTypes.has(item.type) || item.type === "error")) {
        afterFinalEvents.push(item);
        continue;
      }
      if (isSubagentItem(item) && ["wait", "wait_agent"].includes(subagentTool(item))) continue;
      if (item.type === "reasoning" && !reasoningPreviewText(item) && !(turnRunning && item === timelineItems.at(-1))) continue;
      if (["agentMessage", "plan"].includes(item.type) && !textContent(item).trim()) continue;
      // 已回答的 Claude 与 Antigravity 提问是用户发出的回复，与用户消息一样在原位置单独显示，不并入折叠的工作分组。
      if (item.type === "userMessage" || transcriptEventTypes.has(item.type) || claudeQuestionReplies(item)) {
        flushActivity(); content.push({ item });
      }
      else work.push(item);
    }
    flushActivity();
    if (historyLoad && historyGap === timelineItems.length) content.push({ historyLoad });
    const activeFlags = activeThread?.status?.status?.activeFlags || activeThread?.status?.activeFlags || [];
    // 轮次开始事件可能先于用户消息；空活动占位须等本轮用户消息可见后再出现。
    // 例外：Codex 空输入原位重试轮次没有 userMessage，启动后须立即显示处理中占位，避免短暂空白。
    // 当底部已挂载待生效引导气泡（pendingSteerings）时，不在此处追加空思考占位，统一移至新引导气泡正下方承接。
    const awaitingClaude = turn === lastRealTurn && claudeTurnAwaitingStart(turn);
    if ((turnRunning || awaitingClaude) && !pendingSteerings.length && timelineFinalIndex < 0 && !content.at(-1)?.work
        && (timelineItems.some(item => item.type === "userMessage") || continuationTurnIds.has(turn.id))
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
    const upperActivityCtx = pendingSteerings.length
      ? { ...(activityCtx || {}), thread: activeThread, deferWorkingBelow: true }
      : activityCtx;
    for (const part of content) {
      if (part.item) { items.push(renderMessage(part.item)); continue; }
      const activity = renderActivity(turn, part.work, live, part.collapsible, renderMessage, part === header, part.historyLoad, passiveStartedAtMs, upperActivityCtx);
      activityKeys.add(activity.dataset.activityKey); items.push(activity);
    }
    if (timelineFinalIndex >= 0) {
      items.push(renderMessage(timelineItems[timelineFinalIndex]));
      for (const item of afterFinalEvents) items.push(renderMessage(item));
    }
    if (timelineFinalIndex >= 0 && (!turnRunning || timelineItems[timelineFinalIndex].phase === "final_answer")) {
      const editedFiles = renderEditedFiles(turn, group.querySelector(":scope > .edited-files-card"), activeThread?.cwd);
      if (editedFiles) items.push(editedFiles);
    }
    // 三实例终态错误统一采用无边框扁平提示；已被后续原位重试接替或折叠的失败轮次不再展示旧错误。
    if (turn.error && !suppressedErrorTurnIds.has(turn.id)) {
      const existingNotice = group.querySelector?.(":scope > .turn-error-notice") || null;
      const retryPane = pane || (typeof getMainConversationPane === "function" ? getMainConversationPane() : null);
      const canRetry = typeof retryPane?.canRetryFailedTurn === "function"
        ? retryPane.canRetryFailedTurn(turn, lastRealTurn, currentBackend) === true
        : false;
      const retrying = canRetry && retryPane?.isRetryingTurn?.(turn.id) === true;
      const sig = typeof turnErrorSignature === "function"
        ? turnErrorSignature(turn.error, { nativeTexts: nativeErrorTexts, canRetry, retrying }) : "";
      if (existingNotice && sig && existingNotice.dataset?.errorSignature === sig) {
        items.push(existingNotice);
      } else {
        items.push(renderTurnErrorNotice(turn.error, {
          nativeTexts: nativeErrorTexts,
          canRetry,
          retrying,
          itemId: turn.id ? `turn-error:${turn.id}` : "",
          onRetry: canRetry ? () => void retryPane.retryFailedTurn?.(turn.id) : null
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
    if (pendingSteerings.length) {
      for (const pendingItem of pendingSteerings) {
        items.push(renderMessage(pendingItem));
      }
      if (turnRunning && !isCompactionLocked() && !activeThread?.requests?.length
          && !activeFlags.some(flag => ["waitingOnApproval", "waitingOnUserInput"].includes(flag))) {
        // 复用 `${turn.id}:pending-thinking` 节点：待生效引导转正进入正式时间线后，
        // 原位置无缝由上方空活动占位接手并平滑升级为下一步真实思考/工具组，零布局跳动。
        const tailActivity = renderActivity(turn, [], true, false, renderMessage, false, null, passiveStartedAtMs, activityCtx);
        activityKeys.add(tailActivity.dataset.activityKey);
        items.push(tailActivity);
      }
    }
    reconcileChildren(group, items);
    if (items.length) children.push(group);
  }
  if (allowEdit && activeHistoryInitialized && activeThreadId
      && editingMessage?.threadId === activeThreadId && !renderedEditingNode
      && typeof isLocalMessageEditInFlight === "function" && !isLocalMessageEditInFlight(activeThreadId)
      && typeof abortIdleMessageEdit === "function") {
    // 历史重读或分支变化导致承载行内编辑器的消息已不在当前记录中且并非本地编辑提交在途时，
    // 自动退出编辑并保留未提交文字，防止取消按钮消失后锁死主输入区。
    abortIdleMessageEdit(activeThreadId, { reason: "正在编辑的历史消息已不在当前记录中", reschedule: false });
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
      inlineSection.replaceChildren(renderTurnErrorNotice(inlineError, {
        canRetry: false,
        itemId: "inline-error"
      }));
      children.push(inlineSection);
    }
  }
  if (!sorted.length && !inlineError) {
    if (!allowCreating) {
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
  if (typeof syncMessagesEmptyState === "function") syncMessagesEmptyState(root);
  if (allowEdit) resizeEditorInput(editingMessage?.input);
  for (const key of activeRenderedItems.keys()) if (!itemKeys.has(key)) {
    activeRenderedItems.get(key).node?.messageActionBinding?.dispose();
    activeRenderedItems.delete(key);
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
  const activityAutoCollapsed = prevOpenActivities.some(node => node?.isConnected && !node.open);
  const hiddenByLayout = root.clientHeight === 0 && root.scrollHeight === 0;
  if ((!sorted.length || !keepScroll || !bottom || activityAutoCollapsed)
      && typeof clearScrollShrinkBuffer === "function") {
    clearScrollShrinkBuffer(root);
  }
  if (!hiddenByLayout) {
    let scrollMutated = false;
    if (keepScroll && bottom) {
      if (typeof settleScrollAfterContentChange === "function" && shrinkBaseline) {
        // 底部收缩缓冲仅用于吸收运行中/流式输出阶段的瞬时高度抖动；空闲或轮次结束后不再吸收并立即清零旧缓冲，
        // 避免无后续内容增长时在会话底部长期残留空白垫片。
        scrollMutated = settleScrollAfterContentChange(root, shrinkBaseline, {
          follow: true,
          allowAbsorb: sorted.length > 0 && !activityAutoCollapsed && (hasRunningTurn || isThreadRunning())
        });
      } else root.scrollTop = root.scrollHeight;
    }
    else {
      const node = anchor?.key ? activeRenderedItems.get(anchor.key)?.node : anchor?.node;
      if (node?.isConnected && node.getBoundingClientRect().height) {
        const delta = node.getBoundingClientRect().top - root.getBoundingClientRect().top - anchor.offset;
        // 仅当锚点实际发生纵向位移时才写 scrollTop，避免无位移的 scrollTop += 0 打断浏览器平滑滚轮动画。
        if (Math.abs(delta) >= 0.5) root.scrollTop += delta;
      }
      else if (!keepScroll) root.scrollTop = oldTop + root.scrollHeight - oldHeight;
    }
    activeWidthAnchor?.noteProgrammaticScroll?.(root, oldTop, { force: scrollMutated });
    const scrollSynced = scrollMutated || !keepScroll || Math.abs(root.scrollTop - oldTop) >= 0.5;
    if (pane) {
      if (scrollSynced) pane.setHistoryScrollTop?.(root.scrollTop);
      if (!activeFollow) activeWidthAnchor?.scheduleRefresh?.();
      pane.updateScrollControl?.();
      pane.scheduleHistoryLoad?.();
    } else {
      if (scrollSynced) getMainConversationPane()?.setHistoryScrollTop?.(root.scrollTop);
      if (!activeFollow) activeWidthAnchor?.scheduleRefresh();
      updateScrollControl();
      scheduleHistoryLoad();
    }
  }
  if (typeof resolvePendingFileReferencesInRoot === "function") {
    resolvePendingFileReferencesInRoot(root, pane?.markdownOptions || null);
  }
  if (typeof observeSendTimingMessages === "function")
    observeSendTimingMessages(activeThreadId, root, activeRenderedItems,
      (globalThis.performance?.now?.() ?? Date.now()) - timingRenderStarted);
}
export function restoreTranscript(id) {
  const scope = typeof privateInputScope === "function" ? privateInputScope(session) : null;
  const returning = relatedReturnTranscript?.scope === scope
    && relatedReturnTranscript.threadId === id ? relatedReturnTranscript : null;
  const liveStore = typeof getLiveThreadStore === "function" && scope
    ? getLiveThreadStore(scope, id, { touch: true }) : null;
  const mainPane = typeof getMainConversationPane === "function" ? getMainConversationPane() : null;
  if (liveStore?.hydrated) {
    const cachedView = normalizeRelatedView(liveStore.relatedView, id);
    if ((relatedSessionView?.kind === "side" || cachedView?.kind === "side") && liveStore.sideHistoryVersion !== 1) {
      if (typeof removeLiveThreadStore === "function") removeLiveThreadStore(scope, id);
      transcriptCache.remove(session?.device.id, id);
      if (readScope) void readCache.remove(readScope, "transcript", id).catch(() => {});
      return null;
    }
    // 命中多会话实时状态池（Per-Thread Live Store）：隔离克隆恢复最新纯数据与 DOM 视图池，实现切换会话零加载展示，
    // 同时确保主会话 turns 与 liveStore 绝不共享可变 turn.items 引用。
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
    const restoredTurns = cloneTurnsMap(liveStore.turns, turn => !legacySentDisplayTurn(turn));
    const eventsList = [...(liveStore.transcriptEvents?.values?.() || [])];
    if (mainPane) {
      replaceTranscriptEvents(eventsList, null, {
        targetMap: mainPane.state.transcriptEvents,
        versionsMap: mainPane.state.itemVersions
      });
      if (view) {
        for (const [key, value] of view.items) mainPane.state.renderedItems.set(key, value);
        for (const [key, value] of view.groups) mainPane.state.renderedTurns.set(key, value);
        for (const [key, value] of view.activities) mainPane.state.renderedActivities.set(key, value);
      }
      let restoredThread = liveStore.thread?.id === id ? { ...liveStore.thread } : undefined;
      if (restoredThread && typeof blockingRequestState === "function") {
        const blocking = blockingRequestState(id);
        if (Array.isArray(blocking?.requests)) {
          if (blocking.includesAsyncQuestions) restoredThread.requests = [...blocking.requests];
          else if (typeof replaceBlockingRequests === "function") replaceBlockingRequests(restoredThread, blocking.requests);
        } else if (blocking?.completed?.size && Array.isArray(restoredThread.requests)) {
          restoredThread.requests = restoredThread.requests.filter(req => !blocking.completed.has(JSON.stringify(req?.id)));
        }
      }
      mainPane.hydrateFromSnapshot({
        turns: restoredTurns,
        thread: restoredThread,
        claudeOrder: Array.isArray(liveStore.claudeOrder) ? liveStore.claudeOrder : null,
        sessionPlan: !mainPane.state.turnFieldVersions.has("$session:plan")
          ? (claudeThreadId(id) && Array.isArray(liveStore.sessionPlan) ? liveStore.sessionPlan : null)
          : undefined,
        partialItems: liveStore.partialItems,
        touchedTurns: liveStore.touchedTurns,
        touchedItems: liveStore.touchedItems,
        touchedFields: liveStore.touchedFields,
        liveStore,
        historyCursor: liveStore.historyCursor,
        knownTurnCount: liveStore.knownTurnCount,
        sideHistoryVersion: liveStore.sideHistoryVersion,
        followMessages: liveStore.followMessages,
        scrollTop: liveStore.scrollTop,
        syncState: liveStore.syncState
      });
    }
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
    // 切回已在后台流式输出的会话时，直接以当前已累计全文长度打底，绝不从第 0 字重播打字机。
    if (typeof seedStreamPacerFromTurns === "function") {
      seedStreamPacerFromTurns(restoredTurns, mainPane?.streamKeyPrefix || "");
    }
    renderMessages();
    if (mainPane?.restoreViewportScroll) {
      mainPane.restoreViewportScroll({ anchor: liveStore.anchor || null, scrollTop: liveStore.scrollTop || 0, force: true });
    } else {
      const root = mainPane?.refs?.messages || $("#messages");
      if (root) {
        if (typeof clearScrollShrinkBuffer === "function") clearScrollShrinkBuffer(root);
        if (!(root.clientHeight === 0 && root.scrollHeight === 0)) {
          const beforeTop = root.scrollTop;
          root.scrollTop = liveStore.followMessages ? root.scrollHeight : liveStore.scrollTop || 0;
          const activeRendered = mainPane?.state?.renderedItems || readMainSessionState().renderedItems;
          const anchor = liveStore.anchor && activeRendered.get(liveStore.anchor.key)?.node;
          if (!liveStore.followMessages && anchor?.isConnected)
            root.scrollTop += anchor.getBoundingClientRect().top - root.getBoundingClientRect().top - liveStore.anchor.offset;
          if (typeof messagesWidthAnchor !== "undefined") messagesWidthAnchor?.noteProgrammaticScroll?.(root, beforeTop);
          mainPane?.setHistoryScrollTop?.(root.scrollTop);
          if (typeof restoreTrackedScrollersIn === "function") restoreTrackedScrollersIn(root, ".tool-output, .turn-plan");
          if (!liveStore.followMessages && typeof messagesWidthAnchor !== "undefined") messagesWidthAnchor?.scheduleRefresh();
        }
      }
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
  const nextTurns = view?.turns
    ? cloneTurnsMap(view.turns, turn => !legacySentDisplayTurn(turn))
    : cloneTurnsMap(cached.turns, turn => !legacySentDisplayTurn(turn));
  if (mainPane) {
    replaceTranscriptEvents(cached.transcriptEvents, null, {
      targetMap: mainPane.state.transcriptEvents,
      versionsMap: mainPane.state.itemVersions
    });
    if (view) {
      for (const [key, value] of view.items) mainPane.state.renderedItems.set(key, value);
      for (const [key, value] of view.groups) mainPane.state.renderedTurns.set(key, value);
      for (const [key, value] of view.activities) mainPane.state.renderedActivities.set(key, value);
    }
    mainPane.hydrateFromSnapshot({
      turns: nextTurns,
      claudeOrder: Array.isArray(cached.claudeOrder) ? cached.claudeOrder : null,
      sessionPlan: !mainPane.state.turnFieldVersions.has("$session:plan")
        ? (claudeThreadId(id) && Array.isArray(cached.sessionPlan) ? cached.sessionPlan : null)
        : undefined,
      historyCursor: cached.historyCursor,
      knownTurnCount: cached.knownTurnCount ?? null,
      sideHistoryVersion: cached.sideHistoryVersion ?? null,
      followMessages: cached.followMessages,
      scrollTop: cached.scrollTop,
      syncState: "stale"
    });
  }
  setRecentHistoryPage(cached);
  if (typeof seedStreamPacerFromTurns === "function") {
    seedStreamPacerFromTurns(nextTurns, mainPane?.streamKeyPrefix || "");
  }
  renderMessages();
  if (mainPane?.restoreViewportScroll) {
    mainPane.restoreViewportScroll({ anchor: cached.anchor || null, scrollTop: cached.scrollTop || 0, force: true });
  } else {
    const root = mainPane?.refs?.messages || $("#messages");
    if (root) {
      if (typeof clearScrollShrinkBuffer === "function") clearScrollShrinkBuffer(root);
      if (!(root.clientHeight === 0 && root.scrollHeight === 0)) {
        const beforeTop = root.scrollTop;
        root.scrollTop = cached.followMessages ? root.scrollHeight : cached.scrollTop || 0;
        const activeRendered = mainPane?.state?.renderedItems || readMainSessionState().renderedItems;
        const anchor = cached.anchor && activeRendered.get(cached.anchor.key)?.node;
        if (!cached.followMessages && anchor?.isConnected)
          root.scrollTop += anchor.getBoundingClientRect().top - root.getBoundingClientRect().top - cached.anchor.offset;
        if (typeof messagesWidthAnchor !== "undefined") messagesWidthAnchor?.noteProgrammaticScroll?.(root, beforeTop);
        mainPane?.setHistoryScrollTop?.(root.scrollTop);
        if (typeof restoreTrackedScrollersIn === "function") restoreTrackedScrollersIn(root, ".tool-output, .turn-plan");
        if (!cached.followMessages && typeof messagesWidthAnchor !== "undefined") messagesWidthAnchor?.scheduleRefresh();
      }
    }
  }
  return cached;
}
