// 会话正文视图：调度并渲染消息列表、恢复已暂存的正文；滚动、跟随与分页按钮等视图状态在 history-state.js，正文暂存在 transcript.js，加载占位在 history.js。

import {
  clearScrollShrinkBuffer, noteScrollShrinkBaseline, settleScrollAfterContentChange, stripGoalSentinelForDisplay
} from "../../markdown.js";
import { renderMessageActions } from "../messages/message-actions.js";
import { visibleTaskTurn } from "../../background-tasks.js";
import { copyText } from "../../ui/clipboard.js";
import { $, element } from "../../ui/dom.js";
import { icon } from "../../ui/icons.js";
import { notice } from "../../ui/notice.js";
import { restoreTrackedScrollersIn } from "../../ui/scroll-follow.js";
import { syncExclusiveEmptyStage } from "../../ui/state-block.js";
import { renderItem, selectThread } from "../../core/actions.js";
import { describeMessageObject } from "../../core/object-capabilities.js";
import { getMainConversationPane, readMainSessionState } from "../../core/pane-registry.js";
import { getBusy, getConnected, session, getStopping } from "../../core/state.js";
import { readCache, transcriptCache } from "../../core/stores.js";
import { blockingRequestState, replaceBlockingRequests } from "../approval-state.js";
import { setSelectedEffort, setSelectedModel } from "../composer/options-state.js";
import { resizeEditorInput } from "../composer/prompt-editor.js";
import { skillRenderVersion } from "../composer/skill-catalog.js";
import { observeSendTimingMessages } from "../composer/send-timing.js";
import { forkAvailable, forkThread } from "./fork.js";
import {
  historyLoadButton, legacySentDisplayTurn, renderTurnPlan,
  setRecentHistoryPage, threadInlineError, visibleMessageAnchor
} from "./history-state.js";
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
import { WINDOW_MODES } from "./windowed-transcript.js";
import {
  activityPresentation, claudeTurnAwaitingStart, finalMessageIndex, syncActivityTimer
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
import { editingQueuedMessage } from "../queue/state.js";
import { threadSentMessageEditAllowed } from "../session/action-capabilities.js";
import {
  claudeThreadId, normalizeRelatedView, privateInputScope, subagentsEnabled,
  threadForkAllowed, threadForkHistoryAllowed
} from "../session/capabilities.js";
import { relatedSessionView, relatedThreadViews, setRelatedSessionView } from "../session/related-state.js";
import { syncRelatedSessionLayout } from "../session/related.js";
import { currentThreadDisplay, readScope } from "../session/thread-cache.js";
import { messagesWidthAnchor } from "../shell-state.js";

// 架构统一（2026-12-09）：主/侧/子智能体正文调度与流式快速路径全部收归 ConversationPane 实例，
// 以下全局入口仅保留为主面板实例的薄委托，不再维护无 mainPane 的历史单面板回退轨。
export function scheduleMessages() {
  getMainConversationPane()?.scheduleMessages?.();
}

function settleFastPathScroll(root, {
  bottom,
  oldTop,
  shrinkBaseline,
  widthAnchor = null,
  onScrollTop = null,
  syncScrollControl = null,
  onlyNotifyMoved = true
}) {
  const hiddenByLayout = !root || root.isConnected === false || (root.clientHeight === 0 && root.scrollHeight === 0);
  if (hiddenByLayout) return;
  let scrollMutated = false;
  if (bottom) {
    if (typeof settleScrollAfterContentChange === "function" && shrinkBaseline) {
      scrollMutated = settleScrollAfterContentChange(root, shrinkBaseline, { follow: true, allowAbsorb: true });
    } else {
      root.scrollTop = root.scrollHeight;
      scrollMutated = root.scrollTop !== oldTop;
    }
  }
  widthAnchor?.noteProgrammaticScroll?.(root, oldTop, { force: scrollMutated });
  if (!onlyNotifyMoved || scrollMutated || Math.abs(root.scrollTop - oldTop) >= 0.5) {
    onScrollTop?.(root.scrollTop);
  }
  syncScrollControl?.();
}

function buildItemMarkdownOptions(pane) {
  const base = pane?.markdownOptions && typeof pane.markdownOptions === "object"
    ? pane.markdownOptions
    : null;
  const getPendingHydration = typeof pane?.getPendingHydration === "function"
    ? pane.getPendingHydration
    : (typeof pane?.paneRef?.getPendingHydration === "function" ? pane.paneRef.getPendingHydration : null);
  if (!getPendingHydration) return base;
  const wrapped = base ? { ...base } : {};
  // 不可枚举挂接在途补水查询器，避免污染 setMarkdown 的浅展开参数并零副作用穿越 items.js 到达 tool-output.js。
  Object.defineProperty(wrapped, "getPendingHydration", {
    value: getPendingHydration,
    enumerable: false,
    configurable: true
  });
  return wrapped;
}

function buildPaneFastPathItemCtx(pane, prefix) {
  const onHydrate = typeof pane?.onHydrate === "function"
    ? pane.onHydrate
    : (typeof pane?.paneRef?.onHydrate === "function" ? pane.paneRef.onHydrate : null);
  return {
    mode: pane.mode,
    threadId: pane.threadId,
    backend: pane.backend,
    thread: pane.thread,
    streamKeyPrefix: prefix,
    markdownOptions: buildItemMarkdownOptions(pane),
    ...(onHydrate ? { onHydrate } : {}),
    pane: pane.paneRef || pane
  };
}

// 纯流式 delta 快路径：已挂载条目直接喂给 StreamTextPacer 或原位合帧刷新单节点，不置位 messageFrame。
export function scheduleStreamItemUpdate(turnId, item) {
  getMainConversationPane()?.scheduleStreamItemUpdate?.(turnId, item);
}

export function scheduleStreamItemUpdateFor(pane, turnId, item) {
  if (!pane || pane.disposed || !pane.visible) return;
  if (!turnId || !item?.id) { pane.scheduleMessages?.(); return; }
  const key = `${turnId}:${item.id}`;
  const fullKey = pane.streamKeyPrefix ? `${pane.streamKeyPrefix}${key}` : key;
  const cached = pane.renderedItems?.get(key);
  if (!cached || !cached.node?.isConnected || cached.item?.type !== item.type) {
    pane.scheduleMessages?.();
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
    const visibleText = (typeof stripGoalSentinelForDisplay === "function"
      ? stripGoalSentinelForDisplay(text, { streaming: true })
      : text).trim();
    if (!visibleText) { pane.scheduleMessages?.(); return; }
    if (typeof feedStreamText === "function" && feedStreamText(fullKey, text)) {
      cached.item = item;
      return;
    }
  }
  pane.scheduleMessages?.();
}

// StreamTextPacer 每帧推进走同帧局部原位更新快路径：直接复用当前 RAF 帧仅刷新脏节点并保持贴底，
// 仅在节点未挂载、类型替换或退场收尾时回退完整 renderMessages()。
export function flushStreamingTick(dirtyKeys) {
  getMainConversationPane()?.flushStreamingTick?.(dirtyKeys);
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
  const inDetachedWindow = pane.windowController?.mode === WINDOW_MODES.DETACHED;
  const followBottom = pane.followMessages && !(pane.isComposerCollapsed?.() === true) && !inDetachedWindow;
  const oldTop = root.scrollTop;
  const shrinkBaseline = followBottom && typeof noteScrollShrinkBaseline === "function"
    ? noteScrollShrinkBaseline(root) : null;
  const itemCtx = buildPaneFastPathItemCtx(pane, prefix);
  let needsFullRender = false;
  let updatedAny = false;
  const touchedTurnIds = pane.windowController ? new Set() : null;
  for (const fullKey of dirtyKeys) {
    if (typeof fullKey !== "string") continue;
    if (prefix) {
      if (!fullKey.startsWith(prefix)) continue;
    } else if (fullKey.startsWith("pane:")) {
      continue;
    }
    const key = prefix ? fullKey.slice(prefix.length) : fullKey;
    const cached = pane.renderedItems?.get(key);
    if (!cached || !cached.node?.isConnected) {
      needsFullRender = true;
      break;
    }
    const streamState = typeof streamPacerRenderState === "function"
      ? streamPacerRenderState(fullKey) : { displayedLength: -1, active: false };
    if (cached.streamDisplayedLength === streamState.displayedLength
        && cached.streamActive === streamState.active) {
      continue;
    }
    if (streamState.displayedLength < 0) {
      needsFullRender = true;
      break;
    }
    const turnElForFast = cached.node.closest?.("[data-turn-id]") || null;
    const fastTurnId = turnElForFast?.dataset?.turnId || (key.includes(":") ? key.slice(0, key.lastIndexOf(":")) : "");
    const nextNode = renderItem(
      cached.item,
      cached.node,
      cached.inActivity,
      cached.running,
      key,
      fastTurnId ? { ...itemCtx, turnId: fastTurnId } : itemCtx
    );
    if (nextNode !== cached.node) {
      needsFullRender = true;
      break;
    }
    const nextStreamState = typeof streamPacerRenderState === "function"
      ? streamPacerRenderState(fullKey) : { displayedLength: -1, active: false };
    cached.streamDisplayedLength = nextStreamState.displayedLength;
    cached.streamActive = nextStreamState.active;
    updatedAny = true;
    if (touchedTurnIds) {
      const turnEl = cached.node.closest?.("[data-turn-id]") || null;
      const tid = turnEl?.dataset?.turnId || "";
      if (tid) touchedTurnIds.add(tid);
    }
  }
  if (needsFullRender) {
    pane.renderMessages?.();
    return;
  }
  if (!updatedAny) return;
  if (touchedTurnIds?.size && pane.windowController) {
    for (const tid of touchedTurnIds) {
      const turnNode = pane.renderedTurns?.get(tid);
      const h = typeof turnNode?.offsetHeight === "number" ? turnNode.offsetHeight : 0;
      if (h > 0) pane.windowController.recordTurnHeight(tid, h);
    }
  }
  settleFastPathScroll(root, {
    bottom: followBottom,
    oldTop,
    shrinkBaseline,
    widthAnchor: pane.widthAnchor || null,
    onScrollTop: top => pane.setHistoryScrollTop?.(top),
    syncScrollControl: () => pane.updateScrollControl?.(),
    onlyNotifyMoved: true
  });
}

export function flushPendingStreamItemsFor(pane, entries) {
  if (!pane || pane.disposed || !pane.visible || !Array.isArray(entries) || !entries.length) return;
  if (pane.hasPendingRenderFrame?.()) return;
  const root = pane.root;
  if (!root?.isConnected) return;
  const prefix = pane.streamKeyPrefix || "";
  const inDetachedWindow = pane.windowController?.mode === WINDOW_MODES.DETACHED;
  const followBottom = pane.followMessages && !(pane.isComposerCollapsed?.() === true) && !inDetachedWindow;
  const oldTop = root.scrollTop;
  const shrinkBaseline = followBottom && typeof noteScrollShrinkBaseline === "function"
    ? noteScrollShrinkBaseline(root) : null;
  const itemCtx = buildPaneFastPathItemCtx(pane, prefix);
  let needsFullRender = false;
  const touchedTurnIds = pane.windowController ? new Set() : null;
  for (const [key, nextItem] of entries) {
    const cached = pane.renderedItems?.get(key);
    if (!cached || !cached.node?.isConnected) {
      needsFullRender = true;
      break;
    }
    const turnElForPending = cached.node.closest?.("[data-turn-id]") || null;
    const pendingTurnId = turnElForPending?.dataset?.turnId || (key.includes(":") ? key.slice(0, key.lastIndexOf(":")) : "");
    const nextNode = renderItem(
      nextItem,
      cached.node,
      cached.inActivity,
      cached.running,
      key,
      pendingTurnId ? { ...itemCtx, turnId: pendingTurnId } : itemCtx
    );
    if (nextNode !== cached.node) {
      needsFullRender = true;
      break;
    }
    cached.item = nextItem;
    if (cached.node.tagName === "DETAILS") cached.node._toolOutputItem = nextItem;
    if (typeof streamPacerRenderState === "function") {
      const fullKey = prefix ? `${prefix}${key}` : key;
      const nextStreamState = streamPacerRenderState(fullKey);
      cached.streamDisplayedLength = nextStreamState.displayedLength;
      cached.streamActive = nextStreamState.active;
    }
    if (touchedTurnIds) {
      const turnEl = cached.node.closest?.("[data-turn-id]") || null;
      const tid = turnEl?.dataset?.turnId || "";
      if (tid) touchedTurnIds.add(tid);
    }
  }
  if (needsFullRender) {
    pane.renderMessages?.();
    return;
  }
  if (touchedTurnIds?.size && pane.windowController) {
    for (const tid of touchedTurnIds) {
      const turnNode = pane.renderedTurns?.get(tid);
      const h = typeof turnNode?.offsetHeight === "number" ? turnNode.offsetHeight : 0;
      if (h > 0) pane.windowController.recordTurnHeight(tid, h);
    }
  }
  settleFastPathScroll(root, {
    bottom: followBottom,
    oldTop,
    shrinkBaseline,
    widthAnchor: pane.widthAnchor || null,
    onScrollTop: top => pane.setHistoryScrollTop?.(top),
    syncScrollControl: () => pane.updateScrollControl?.(),
    onlyNotifyMoved: true
  });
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
const TERMINAL_TURN_STATUSES = new Set(["completed", "failed", "interrupted", "cancelled", "canceled"]);
const ACTIVE_ITEM_STATUSES = new Set(["inProgress", "running", "pending", "streaming"]);

function turnHasActiveStreamingItem(turn, streamKeyPrefix = "") {
  const items = Array.isArray(turn?.items) ? turn.items : [];
  for (const item of items) {
    if (!item || typeof item !== "object") continue;
    if (ACTIVE_ITEM_STATUSES.has(item.status)
        || item._nativePreview === true
        || item.remotePendingInput === true
        || item.pendingSteering === true) {
      return true;
    }
    if (item.id && typeof streamPacerRenderState === "function") {
      const key = `${turn.id}:${item.id}`;
      const fullKey = streamKeyPrefix ? `${streamKeyPrefix}${key}` : key;
      if (streamPacerRenderState(fullKey)?.active === true) return true;
    }
  }
  return false;
}

function turnHasBlockingApproval(turn, activeThread, lastRealTurn) {
  const requests = Array.isArray(activeThread?.requests) ? activeThread.requests : [];
  if (!requests.length) return false;
  if (turn === lastRealTurn) return true;
  return requests.some(req => req?.turnId === turn.id || req?.params?.turnId === turn.id);
}

function turnNodeHasOpenOverlay(group) {
  if (!group || typeof group.querySelector !== "function") return false;
  return Boolean(group.querySelector(
    "dialog[open], .is-previewing, .message-actions-menu:not([hidden]), [aria-expanded='true'], .approval-card, .tool-hydrate-loading"
  ));
}

function resolveAnchorTurnId(anchor) {
  if (!anchor) return "";
  if (anchor.node && typeof anchor.node.closest === "function") {
    const turnEl = anchor.node.closest("[data-turn-id]");
    const tid = turnEl?.dataset?.turnId || turnEl?.getAttribute?.("data-turn-id") || "";
    if (tid) return tid;
  }
  const direct = anchor.node?.dataset?.turnId || anchor.node?.getAttribute?.("data-turn-id") || "";
  if (direct) return direct;
  if (typeof anchor.key === "string" && anchor.key.includes(":")) {
    return anchor.key.slice(0, anchor.key.lastIndexOf(":"));
  }
  return "";
}

function obtainWindowSpacerNode(spacerCache, key, segment, totalCount) {
  let gap = spacerCache?.get(key) || null;
  if (!gap) {
    gap = element("div", "transcript-window-gap");
    gap.setAttribute("aria-hidden", "true");
    spacerCache?.set(key, gap);
  }
  const kind = segment.startIdx === 0
    ? "top"
    : (segment.endIdx === totalCount - 1 ? "bottom" : "middle");
  gap.dataset.windowGap = kind;
  gap.dataset.omittedCount = String(segment.omittedCount);
  gap.style.height = `${segment.heightPx}px`;
  return gap;
}

export function renderMessages(keepScroll = true, paneCtx = null) {
  if (!paneCtx) {
    getMainConversationPane()?.renderMessages?.(keepScroll);
    return;
  }
  const pane = paneCtx;
  const allowEdit = pane.capabilities?.allowEdit === true;
  const allowFork = pane.capabilities?.allowFork === true;
  const allowCreating = pane.capabilities?.allowCreating === true;
  const useMainOrigin = pane.mode === "main";
  const root = pane.root;
  if (!root) return;
  const timingRenderStarted = globalThis.performance?.now?.() ?? Date.now();
  scheduleMermaidBlocks();
  const activeThreadId = pane.threadId;
  const activeTurns = pane.turns;
  const activeFollow = pane.followMessages;
  const activeSessionPlan = pane.sessionPlan;
  const activeCreating = pane.creating === true;
  const windowController = pane.windowController || null;
  const inDetachedWindow = windowController?.mode === WINDOW_MODES.DETACHED;
  const bottom = activeFollow && !(pane.isComposerCollapsed?.() === true) && !inDetachedWindow;
  const rawPendingJump = typeof pane.consumePendingJumpTarget === "function"
    ? pane.consumePendingJumpTarget()
    : null;
  const pendingJumpTargetId = typeof rawPendingJump === "string"
    ? (rawPendingJump || null)
    : (typeof rawPendingJump?.turnId === "string" && rawPendingJump.turnId ? rawPendingJump.turnId : null);
  const pendingJumpShouldScroll = typeof rawPendingJump === "object" && rawPendingJump !== null
    ? rawPendingJump.scroll !== false
    : true;
  const oldHeight = root.scrollHeight, oldTop = root.scrollTop;
  const shrinkBaseline = keepScroll && bottom && typeof noteScrollShrinkBaseline === "function"
    ? noteScrollShrinkBaseline(root) : null;
  const prevOpenActivities = keepScroll && bottom && typeof root.querySelectorAll === "function"
    ? [...root.querySelectorAll(".activity-group[open]")] : [];
  const anchor = !pendingJumpTargetId && (!keepScroll || !bottom) ? visibleMessageAnchor(root) : null;
  const children = [], itemKeys = new Set(), turnKeys = new Set(), activityKeys = new Set();
  const relatedViewKind = useMainOrigin ? (relatedSessionView?.kind || "") : pane.mode;
  pane.reconcileSentDisplays?.();
  const sorted = pane.getSortedTurns().map(visibleTaskTurn);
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
  const currentBackend = pane.backend || "codex";
  const { suppressedErrorTurnIds, hiddenTurnIds, continuationTurnIds } = typeof computeRetryChainState === "function"
    ? computeRetryChainState(sorted, currentBackend)
    : { suppressedErrorTurnIds: new Set(), hiddenTurnIds: new Set(), continuationTurnIds: new Set() };
  const renderableTurns = sorted.filter(turn => !hiddenTurnIds.has(turn.id));
  const lastVisibleTurn = renderableTurns.length ? renderableTurns[renderableTurns.length - 1] : null;
  // Claude 通过原生轮次标记或会话级快照识别；任务展示仍以各轮次自己的 plan 快照为准。
  const claudeSession = sorted.some(turn => turn?._nativeUserId) || Array.isArray(activeSessionPlan);
  const activeThread = pane.thread;
  const activeRenderedItems = pane.renderedItems;
  const activeRenderedTurns = pane.renderedTurns;
  const activeRenderedActivities = pane.renderedActivities;
  const activeOlderCursor = windowController ? windowController.olderCursor : (pane.olderCursor ?? null);
  const activeHistoryError = pane.historyError;
  const activeHistoryInitialized = pane.historyInitialized;
  const activeWidthAnchor = pane.widthAnchor || null;
  const streamKeyPrefix = pane.streamKeyPrefix || "";
  const isThreadRunning = () => pane.isActiveThread();
  const isCompactionLocked = () => pane.compactionLocked();
  const onHydrate = typeof pane?.onHydrate === "function"
    ? pane.onHydrate
    : (typeof pane?.paneRef?.onHydrate === "function" ? pane.paneRef.onHydrate : null);
  const itemCtx = {
    mode: pane.mode,
    threadId: activeThreadId,
    backend: currentBackend,
    thread: activeThread,
    streamKeyPrefix,
    markdownOptions: buildItemMarkdownOptions(pane),
    ...(onHydrate ? { onHydrate } : {}),
    pane: pane.paneRef || pane
  };
  const activityCtx = {
    renderedActivities: activeRenderedActivities,
    thread: activeThread,
    scheduleMessages: pane.scheduleMessages,
    scheduleHistoryLoad: pane.scheduleHistoryLoad,
    compactionLocked: isCompactionLocked,
    nativeDialog: pane.nativeDialog ?? null
  };

  // ARCH-004 Phase 4：同步编辑中与流式活跃轮次的 Pin 集合，并在超阈值长会话且具真实视口高度时计算虚拟窗口切片；
  // 短会话（<= minWindowTurns）或无布局高度的轻量单测 DOM（clientHeight === 0）保持全量渲染且 0 个 spacer。
  if (windowController) {
    const editingPins = [];
    if (allowEdit && activeThreadId && editingMessage?.threadId === activeThreadId) {
      if (typeof editingMessage.turnId === "string" && editingMessage.turnId) {
        editingPins.push(editingMessage.turnId);
      } else if (typeof editingMessage.messageId === "string" && editingMessage.messageId) {
        const matchedTurn = renderableTurns.find(turn =>
          (turn.items || []).some(item => item?.type === "userMessage" && item.id === editingMessage.messageId)
        );
        if (matchedTurn?.id) editingPins.push(matchedTurn.id);
      }
    }
    windowController.setPinnedTurnIds("editing", editingPins);

    const streamingPins = [];
    const activeThreadRunning = isThreadRunning();
    const compactionIsLocked = isCompactionLocked();
    if (typeof activeThread?.activeTurnId === "string" && activeThread.activeTurnId) {
      streamingPins.push(activeThread.activeTurnId);
    }
    if (typeof activeThread?.passiveActiveTurnId === "string" && activeThread.passiveActiveTurnId) {
      streamingPins.push(activeThread.passiveActiveTurnId);
    }
    for (const turn of renderableTurns) {
      const passiveAgy = turn === lastRealTurn
        && currentBackend === "antigravity"
        && activeThread != null
        && activeThread.viewKind !== "subagent"
        && pane.mode !== "subagent"
        && activeThread.passiveActiveTurnId === turn.id
        && activeThreadRunning
        && turn.status !== "inProgress"
        && !compactionIsLocked;
      const isStreamingTurn = turn.status === "inProgress"
        || passiveAgy
        || (turn === lastRealTurn && claudeTurnAwaitingStart(turn))
        || turnHasActiveStreamingItem(turn, streamKeyPrefix);
      if (isStreamingTurn) streamingPins.push(turn.id);
    }
    windowController.setPinnedTurnIds("streaming", streamingPins);
  }

  const viewportHeight = typeof root.clientHeight === "number" && Number.isFinite(root.clientHeight)
    ? root.clientHeight
    : 0;
  const minWindowTurns = windowController?.minWindowTurns ?? 18;
  const canVirtualize = Boolean(windowController && renderableTurns.length > minWindowTurns && viewportHeight > 0);
  let windowPlan = null;
  if (canVirtualize) {
    let viewportTop = Math.max(0, Number.isFinite(root.scrollTop) ? root.scrollTop : 0);
    if (pendingJumpTargetId) {
      const estimatedOffset = typeof windowController.estimateTurnOffset === "function"
        ? windowController.estimateTurnOffset(renderableTurns, pendingJumpTargetId)
        : -1;
      if (estimatedOffset >= 0) {
        viewportTop = Math.max(0, estimatedOffset - Math.round(viewportHeight / 3));
      }
    } else if (keepScroll && bottom) {
      // 贴底跟随模式下直接锚定底部窗口，避免首帧 scrollTop=0 时先渲染顶部轮次再瞬移到底部空白 spacer。
      viewportTop = Number.MAX_SAFE_INTEGER;
    }
    const transientPins = [];
    if (pendingJumpTargetId) transientPins.push(pendingJumpTargetId);
    // ARCH-004 Phase 4（P2-1）：非贴底态下无论 keepScroll 真假，只要存在阅读锚点就钉住 anchorTid 防重绘被虚拟卸载。
    if (!bottom && anchor) {
      const anchorTid = resolveAnchorTurnId(anchor);
      if (anchorTid) transientPins.push(anchorTid);
    }
    windowPlan = windowController.computeVisibleWindow({
      turns: renderableTurns,
      viewportTop,
      viewportHeight,
      ...(transientPins.length ? { pinnedTurnIds: transientPins } : {})
    });
  }

  const turnsForSkillScan = windowPlan?.virtualized ? windowPlan.renderedTurns : renderableTurns;
  loadMessageSkillChoices(turnsForSkillScan.flatMap(turn => turn.items || []), {
    threadId: activeThreadId,
    backend: currentBackend,
    thread: activeThread
  });

  if (activeHistoryError && sorted.length)
    children.push(historyLoadButton("最新记录加载失败，重试", () => void pane.loadHistory(false)));
  if (activeOlderCursor) {
    const load = root.querySelector(":scope > .history-load[data-history-page='older']")
      || historyLoadButton("加载更早的消息", () => void pane.loadHistory(true));
    load.dataset.turnId = "";
    load.dataset.historyPage = "older";
    children.push(load);
  }
  let hasRunningTurn = false;
  let renderedEditingNode = false;
  const mountedTurnNodes = [];
  const renderTurnSection = turn => {
    const group = activeRenderedTurns.get(turn.id) || element("section", "turn"), items = [];
    group.dataset.turnId = turn.id; activeRenderedTurns.set(turn.id, group); turnKeys.add(turn.id);
    // ARCH-004 Phase 4（P2-2）：显式透传当前轮次 turnId，防止含冒号 turnId 经 itemKey 切割时歧义截断。
    const turnItemCtx = { ...itemCtx, turnId: turn.id };
    let historyLoad = null;
    if (turn.itemsNextCursor) {
      historyLoad = group.querySelector(".history-load")
        || historyLoadButton("加载更早的过程记录", () => void pane.loadHistory(true, turn.id), turn.id);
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
      && pane.mode !== "subagent"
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
    let turnHasEditingNode = false;
    let turnHasActiveStream = false;
    const renderMessage = (item, inActivity = false) => {
      const key = `${turn.id}:${item.id}`, cached = activeRenderedItems.get(key);
      // 仅对实际进入渲染挂载的条目登记 itemKeys，确保纯哨兵、空 reasoning、wait_agent 等跳过分支能及时回收缓存与 StreamTextPacer。
      itemKeys.add(key);
      const streamKey = streamKeyPrefix ? `${streamKeyPrefix}${key}` : key;
      const running = turnRunning && (["inProgress", "running"].includes(item.status)
        || (item.type === "reasoning" && item === timelineItems.at(-1)
          && !["completed", "failed", "interrupted", "cancelled", "canceled"].includes(item.status)));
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
        : renderItem(item, cached?.item.type === item.type ? cached.node : null, inActivity, running, key, turnItemCtx);
      const nextStreamState = typeof streamPacerRenderState === "function"
        ? streamPacerRenderState(streamKey) : { displayedLength: -1, active: false };
      if (nextStreamState.active === true) turnHasActiveStream = true;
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
        turnHasEditingNode = true;
        node.messageActionBinding?.dispose();
        if (cached?.node === node && typeof updateMessageEditor === "function") updateMessageEditor();
      }
      else if (item.type === "userMessage" || item.type === "agentMessage") {
        const threadId = activeThreadId;
        const paneReadOnly = Boolean(pane.isReadOnly());
        const isSideThread = pane.mode === "side" || relatedViewKind === "side"
          || activeThread?.viewKind === "side" || activeThread?.serviceSide === true;
        const isSubagent = pane.mode === "subagent" || relatedViewKind === "subagent"
          || activeThread?.viewKind === "subagent";
        const sessionAvailable = activeThread?.id === activeThreadId;
        const compacting = Boolean(isCompactionLocked());
        const turnInProgress = Boolean(isThreadRunning());
        const hasPendingRequests = Boolean(Array.isArray(activeThread?.requests) && activeThread.requests.length > 0);
        const editingMsgActive = Boolean(editingMessage);
        const editingQueuedActive = Boolean(editingQueuedMessage);
        const sentMessageEditAllowed = Boolean(threadSentMessageEditAllowed(threadId));
        const rawThreadCaps = activeThread?.capabilities && typeof activeThread.capabilities === "object"
          ? activeThread.capabilities
          : null;
        const threadCapabilities = rawThreadCaps
          ? {
            ...rawThreadCaps,
            ...(typeof rawThreadCaps.fork === "boolean"
              ? {}
              : (typeof rawThreadCaps.forkThread === "boolean" ? { fork: rawThreadCaps.forkThread } : {}))
          }
          : null;
        // Antigravity ACP 1.5.28+ 声明 `forkHistory: true` 开放任意已结束历史回复的 ⋯ → 分支到新聊天；
        // 旧版 CLI 声明 `forkHistory: false`，仅在最后一条已结束回复下方渲染分支入口。
        const forkHistoryAllowed = typeof threadForkHistoryAllowed === "function"
          ? threadForkHistoryAllowed(threadId)
          : activeThread?.capabilities?.forkHistory !== false;
        const isLastVisibleTurn = turn === lastVisibleTurn && turn === lastRealTurn;
        const turnForkEligible = forkHistoryAllowed || (isLastVisibleTurn && !turnInProgress);
        const forkDisabled = !allowFork
          || paneReadOnly
          || !getConnected()
          || Boolean(getBusy())
          || Boolean(getStopping())
          || Boolean(pending)
          || compacting
          || editingMsgActive
          || editingQueuedActive
          || !forkAvailable(threadId);
        // ARCH-005 / ARCH-R12：features/messages/message-actions.js 已直接静态导入 core/object-capabilities.js::describeMessageObject，
        // 此处继续显式传入 describeMessageObject 与全部运行态上下文，保持测试观测点与能力裁决一致。
        renderMessageActions(node, item, {
          threadId,
          inActivity,
          describeMessage: describeMessageObject,
          backend: currentBackend,
          capabilities: threadCapabilities,
          ...(typeof activeThread?.messageEditReady === "boolean"
            ? { messageEditReady: activeThread.messageEditReady }
            : {}),
          isSideThread,
          isSubagent,
          connected: Boolean(getConnected()),
          sessionAvailable,
          busy: Boolean(getBusy()),
          stopping: Boolean(getStopping()),
          pending: Boolean(pending),
          compacting,
          hasPendingRequests,
          editingMessage: editingMsgActive,
          editingQueuedMessage: editingQueuedActive,
          readOnly: paneReadOnly,
          turnInProgress,
          turnStatus: typeof turn.status === "string" ? turn.status : "",
          editSupported: Boolean(allowEdit && sentMessageEditAllowed),
          completed: !turnRunning || item.status === "completed",
          turnId: turn.id,
          forkHistorySupported: Boolean(forkHistoryAllowed),
          isLastVisibleTurn,
          forkSupported: Boolean(allowFork && threadForkAllowed(threadId) && !inActivity
            && ["completed", "failed", "interrupted"].includes(turn.status)
            && turnForkEligible),
          forkDisabled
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
      // 用户要求目标已完成事件行（方案 A）置于该轮附属卡片（已编辑文件等）之后；仅当后续无实际可见正文/工具时归入尾部事件区。
      const isVisibleNonEventItem = (candidate, candidateIndex) => {
        if (transcriptEventTypes.has(candidate.type) || candidate.remoteHistoryContext) return false;
        if (isDuplicateAgyErrorMessage(candidate)) return false;
        if (isSubagentItem(candidate) && ["wait", "wait_agent"].includes(subagentTool(candidate))) return false;
        if (candidate.type === "reasoning" && !reasoningPreviewText(candidate)
            && !(turnRunning && candidateIndex === timelineItems.length - 1)) return false;
        if (["agentMessage", "plan"].includes(candidate.type)
            && !stripGoalSentinelForDisplay(textContent(candidate), { streaming: turnRunning }).trim()) return false;
        return true;
      };
      const goalAfterTurn = item.type === "goalCompleted"
        && !timelineItems.slice(index + 1).some((candidate, offset) => isVisibleNonEventItem(candidate, index + 1 + offset));
      if ((timelineFinalIndex >= 0 || item.backend === "claude") && compactionAfterTurn(item, timelineItems, index)
          || goalAfterTurn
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
      if (["agentMessage", "plan"].includes(item.type)
          && !stripGoalSentinelForDisplay(textContent(item), { streaming: turnRunning }).trim()) continue;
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
      const canRetry = typeof pane.canRetryFailedTurn === "function"
        ? pane.canRetryFailedTurn(turn, lastRealTurn, currentBackend) === true
        : false;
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
          itemId: turn.id ? `turn-error:${turn.id}` : "",
          onRetry: canRetry ? () => void pane.retryFailedTurn?.(turn.id) : null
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
    // 仅给历史终态、非流式活跃、非行内编辑中、非存在活跃审批/展开浮层的轮次标注 .is-settled-turn，
    // 避免流式生长或行内编辑轮次触发 content-visibility 固有高度抖动。
    const isTerminalStatus = TERMINAL_TURN_STATUSES.has(turn.status) && turn._nativeDone !== false;
    const isEditingTurn = turnHasEditingNode
      || (allowEdit && activeThreadId && editingMessage?.threadId === activeThreadId && editingMessage?.turnId === turn.id);
    const isActiveOrStreamingTurn = turnRunning
      || awaitingClaude
      || turnHasActiveStream
      || turnHasActiveStreamingItem(turn, streamKeyPrefix)
      || turn.id === activeThread?.activeTurnId
      || turn.id === activeThread?.passiveActiveTurnId
      || (turn === lastRealTurn && isThreadRunning());
    const hasActiveApprovalOrPopup = turnHasBlockingApproval(turn, activeThread, lastRealTurn)
      || turnNodeHasOpenOverlay(group);
    const isSettledTurn = isTerminalStatus && !isActiveOrStreamingTurn && !isEditingTurn && !hasActiveApprovalOrPopup;
    group.classList?.toggle?.("is-settled-turn", isSettledTurn);
    if (items.length) {
      children.push(group);
      mountedTurnNodes.push([turn.id, group]);
    }
  };

  const spacerCache = pane.windowSpacers instanceof Map ? pane.windowSpacers : null;
  const usedSpacerKeys = spacerCache ? new Set() : null;
  if (windowPlan?.virtualized) {
    for (const segment of windowPlan.segments) {
      if (segment.type === "spacer") {
        if (segment.heightPx > 0) {
          const spacerKey = segment.startIdx === 0
            ? "top"
            : (segment.endIdx === renderableTurns.length - 1 ? "bottom" : `mid:${segment.startIdx}:${segment.endIdx}`);
          usedSpacerKeys?.add(spacerKey);
          children.push(obtainWindowSpacerNode(spacerCache, spacerKey, segment, renderableTurns.length));
        }
        continue;
      }
      for (const turn of segment.turns) {
        renderTurnSection(turn);
      }
    }
  } else {
    for (const turn of renderableTurns) {
      renderTurnSection(turn);
    }
  }
  if (spacerCache) {
    for (const key of spacerCache.keys()) {
      if (!usedSpacerKeys.has(key)) spacerCache.delete(key);
    }
  }

  // ARCH-004 Phase 4（Round 2 P1-2）：只要处于分离历史窗口（DETACHED），无论 hasNewer 布尔值如何，
  // 底部始终渲染复用 .history-load 视觉的“回到最新消息”按钮，从结构上杜绝无出口 DETACHED 死锁。
  if (inDetachedWindow && renderableTurns.length > 0) {
    const loadNewer = root.querySelector(":scope > .history-load[data-history-page='newer']")
      || historyLoadButton("回到最新消息", () => void pane.returnToLiveTail?.());
    loadNewer.classList?.add?.("history-load-newer");
    loadNewer.dataset.turnId = "";
    loadNewer.dataset.historyPage = "newer";
    children.push(loadNewer);
  }

  // 仅当被编辑的历史消息确实已不在 pane.state.turns 完整数据中时才触发 abortIdleMessageEdit，
  // 绝不因窗口虚拟卸载离屏而误中断用户行内编辑！
  const editingMessageStillInTranscript = Boolean(
    allowEdit && activeThreadId && editingMessage?.threadId === activeThreadId
    && renderableTurns.some(turn =>
      (!editingMessage.turnId || turn.id === editingMessage.turnId)
      && (turn.items || []).some(item => item?.type === "userMessage" && item.id === editingMessage.messageId)
    )
  );
  if (allowEdit && activeHistoryInitialized && activeThreadId
      && editingMessage?.threadId === activeThreadId && !renderedEditingNode && !editingMessageStillInTranscript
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
          ? pane.renderPlaceholder()
        : !activeThreadId ? welcomeNode()
        : element("div", "empty-conversation", "此会话暂无消息。"));
    }
  }
  reconcileChildren(root, children);
  if (typeof syncMessagesEmptyState === "function") syncMessagesEmptyState(root);
  // 挂载到 DOM 后实时采集所有可见轮次的布局高度并写回窗口高度缓存（offsetHeight > 0 才记录，兼容轻量单测 DOM）。
  let needsHeightShrinkBackfill = false;
  if (windowController && mountedTurnNodes.length) {
    let significantShrink = false;
    let windowMountedHeightSum = 0;
    let windowMountedCount = 0;
    const windowTurnIdSet = windowPlan?.virtualized && Array.isArray(windowPlan.windowTurnIds)
      ? new Set(windowPlan.windowTurnIds)
      : null;
    for (const [turnId, group] of mountedTurnNodes) {
      const measuredHeight = typeof group?.offsetHeight === "number" ? group.offsetHeight : 0;
      if (measuredHeight > 0) {
        const prevHeight = typeof windowController.getTurnHeight === "function"
          ? windowController.getTurnHeight(turnId)
          : 0;
        if (prevHeight > 0 && measuredHeight < prevHeight * 0.85) {
          significantShrink = true;
        }
        // 仅累计当前连续可见窗口切片内的实测高度，避免离屏 Pinned 轮次（如远处编辑轮次）的高度掩盖视口欠填。
        if (!windowTurnIdSet || windowTurnIdSet.has(turnId)) {
          windowMountedHeightSum += measuredHeight;
          windowMountedCount += 1;
        }
        windowController.recordTurnHeight(turnId, measuredHeight);
      }
    }
    if (significantShrink
        && windowPlan?.virtualized
        && viewportHeight > 0
        && windowMountedHeightSum > 0
        && windowMountedHeightSum < viewportHeight
        && (windowPlan.omittedBefore > 0 || windowPlan.omittedAfter > 0)) {
      // ARCH-004 Phase 4（P2）：实测高度相对估算显著收缩且视口欠填时，按本次连续窗口实测均高同步修正未实测轮次估算高度，
      // 使后续补帧一次性扩张覆盖超高视口，消除静态 240px 估算在有限补帧后残留顶部 .transcript-window-gap 空白的问题。
      if (windowMountedCount > 0 && typeof windowController.setEstimatedTurnHeight === "function") {
        const avgMeasuredHeight = windowMountedHeightSum / windowMountedCount;
        const currentEstimate = typeof windowController.estimatedTurnHeight === "number"
          ? windowController.estimatedTurnHeight
          : 0;
        if (avgMeasuredHeight > 0 && (currentEstimate <= 0 || avgMeasuredHeight < currentEstimate * 0.9)) {
          windowController.setEstimatedTurnHeight(avgMeasuredHeight);
        }
      }
      needsHeightShrinkBackfill = true;
    }
  }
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
  for (const key of [...activeRenderedActivities.keys()]) if (!activityKeys.has(key)) {
    retiredActivities.push(activeRenderedActivities.get(key));
    activeRenderedActivities.delete(key);
  }
  if (retiredActivities.length) {
    const activeCommandGroups = new Set();
    for (const activity of activeRenderedActivities.values()) {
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
  pane.syncHistoryButtons?.();
  let anchorAdjustedScroll = false;
  const activityAutoCollapsed = prevOpenActivities.some(node => node?.isConnected && !node.open);
  const hiddenByLayout = root.clientHeight === 0 && root.scrollHeight === 0;
  if ((!sorted.length || !keepScroll || !bottom || activityAutoCollapsed)
      && typeof clearScrollShrinkBuffer === "function") {
    clearScrollShrinkBuffer(root);
  }
  if (!hiddenByLayout) {
    let scrollMutated = false;
    if (pendingJumpTargetId) {
      if (pendingJumpShouldScroll) {
        pane.scrollToRenderedTurn?.(pendingJumpTargetId);
        scrollMutated = Math.abs(root.scrollTop - oldTop) >= 0.5;
      }
    }
    else if (keepScroll && bottom) {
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
        if (Math.abs(delta) >= 0.5) anchorAdjustedScroll = true;
      }
      else if (!keepScroll) {
        root.scrollTop = oldTop + root.scrollHeight - oldHeight;
        anchorAdjustedScroll = Math.abs(root.scrollTop - oldTop) >= 0.5;
      }
    }
    activeWidthAnchor?.noteProgrammaticScroll?.(root, oldTop, { force: scrollMutated });
    const scrollSynced = scrollMutated || !keepScroll || Math.abs(root.scrollTop - oldTop) >= 0.5;
    if (scrollSynced) pane.setHistoryScrollTop?.(root.scrollTop);
    if (!activeFollow) activeWidthAnchor?.scheduleRefresh?.();
    pane.updateScrollControl?.();
    pane.scheduleHistoryLoad?.();
  }
  if (typeof resolvePendingFileReferencesInRoot === "function") {
    resolvePendingFileReferencesInRoot(root, pane?.markdownOptions || null);
  }
  pane.onRenderComplete?.({
    renderableTurns,
    windowPlan,
    visibleTurnIds: mountedTurnNodes.map(([id]) => id),
    totalTurns: renderableTurns.length
  });
  if (needsHeightShrinkBackfill) {
    // ARCH-004 Phase 4（P2-1）：实测高度相对旧预估值显著收缩且已挂载窗口切片不足以填满视口时，
    // 在 onRenderComplete 刷新 lastWindowPlan 之后补调一次 rAF 窗口同步（单渲染周期最多补调 2 次由宿主熔断）。
    pane.scheduleWindowSyncOnScroll?.({ reason: "height-shrink-backfill" });
  } else if (anchorAdjustedScroll && windowPlan?.virtualized && !pendingJumpTargetId) {
    // 非贴底锚点回拉 scrollTop 后，同步对齐新视口位置周围的虚拟窗口切片，避免被 Pin 锚点四周残留空白 spacer。
    pane.scheduleWindowSyncOnScroll?.();
  }
  if (typeof observeSendTimingMessages === "function")
    observeSendTimingMessages(activeThreadId, root, activeRenderedItems,
      (globalThis.performance?.now?.() ?? Date.now()) - timingRenderStarted);
}
function restoreTranscriptViewport(mainPane, { followMessages, scrollTop, anchor }) {
  if (mainPane?.restoreViewportScroll) {
    mainPane.restoreViewportScroll({ anchor: anchor || null, scrollTop: scrollTop || 0, force: true });
    return;
  }
  const root = mainPane?.refs?.messages || $("#messages");
  if (!root) return;
  if (typeof clearScrollShrinkBuffer === "function") clearScrollShrinkBuffer(root);
  if (root.clientHeight === 0 && root.scrollHeight === 0) return;
  const beforeTop = root.scrollTop;
  root.scrollTop = followMessages ? root.scrollHeight : scrollTop || 0;
  const activeRendered = mainPane?.state?.renderedItems || readMainSessionState().renderedItems;
  const anchorNode = anchor && activeRendered.get(anchor.key)?.node;
  if (!followMessages && anchorNode?.isConnected)
    root.scrollTop += anchorNode.getBoundingClientRect().top - root.getBoundingClientRect().top - anchor.offset;
  if (typeof messagesWidthAnchor !== "undefined") messagesWidthAnchor?.noteProgrammaticScroll?.(root, beforeTop);
  mainPane?.setHistoryScrollTop?.(root.scrollTop);
  if (typeof restoreTrackedScrollersIn === "function") restoreTrackedScrollersIn(root, ".tool-output, .turn-plan");
  if (!followMessages && typeof messagesWidthAnchor !== "undefined") messagesWidthAnchor?.scheduleRefresh();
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
        olderCursor: liveStore.olderCursor,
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
      olderCursor: liveStore.olderCursor,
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
    if (mainPane && typeof seedStreamPacerFromTurns === "function") {
      seedStreamPacerFromTurns(restoredTurns, mainPane.streamKeyPrefix || "", mainPane.state?.renderedItems || null);
    }
    renderMessages();
    restoreTranscriptViewport(mainPane, liveStore);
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
      olderCursor: cached.olderCursor,
      knownTurnCount: cached.knownTurnCount ?? null,
      sideHistoryVersion: cached.sideHistoryVersion ?? null,
      followMessages: cached.followMessages,
      scrollTop: cached.scrollTop,
      syncState: "stale"
    });
  }
  setRecentHistoryPage(cached);
  if (mainPane && typeof seedStreamPacerFromTurns === "function") {
    seedStreamPacerFromTurns(nextTurns, mainPane.streamKeyPrefix || "", mainPane.state?.renderedItems || null);
  }
  renderMessages();
  restoreTranscriptViewport(mainPane, cached);
  return cached;
}
