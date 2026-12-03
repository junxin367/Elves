// 能力驱动的多实例会话面板工厂（SessionPanel / ConversationPane）：
// 生产统一用于主会话（main）、右侧标签页中的侧边会话（side）与只读子智能体（subagent）；
// 面板数据读取由 session-reader.js + session-model.js + history.js 共享历史页合并承载，
// 主会话与侧边输入区统一由 session-composer.js 按 capabilities 实例化承载；
// 只读子智能体在视图层与命令/API 层双重拒绝写操作。

import { createWidthScrollAnchor } from "../../markdown.js";
import { sessionStatusPresentation } from "../../session-status.js";
import { button, element } from "../../ui/dom.js";
import { icon } from "../../ui/icons.js";
import { createStateBlock } from "../../ui/state-block.js";
import { syncMainSessionGlobals } from "../../core/main-session-bridge.js";
import { getOpenOverlaySnapshot } from "../../core/overlay-coordinator.js";
import {
  getPaneDispatchErrors, registerConversationPane, registerMainConversationPane,
  setFocusedConversationPane, unregisterConversationPane, unregisterMainConversationPane
} from "../../core/pane-registry.js";
import { connected, pageLeaving, selectionToken, selectionVersion, session } from "../../core/state.js";
import { randomId } from "../../core/util.js";
import { effortLabels } from "../composer/prompt-editor.js";
import { localFileReferenceActions } from "../local-files.js";
import {
  registerActivityMap, renderedActivities as hostRenderedActivities, unregisterActivityMap
} from "../messages/activity-state.js";
import { renderItem } from "../messages/items.js";
import { transcriptModelName } from "../messages/item-presentation.js";
import { markdownRenderVersion } from "../messages/media-state.js";
import { markVisibleThreadRead } from "../messages/user-content.js";
import { reconcileSentMessageDisplays, withSentMessageDisplays } from "../queue/sent-display.js";
import {
  antigravityThreadId, claudeThreadId, conversationBackend, privateInputScope, threadReadOnly
} from "../session/capabilities.js";
import { releasePaneSidePresence, syncPaneSidePresence } from "../session/side-panel.js";
import { sidebarAttentionState } from "../sidebar/list-state.js";
import { compactionLocked } from "./compaction.js";
import {
  itemVersions as hostItemVersions, partialItems as hostPartialItems,
  renderedItems as hostRenderedItems, renderedTurns as hostRenderedTurns,
  restoreClaudeHistoryOrder, setFollowMessages, setHistoryAutoFailed, setHistoryCursor,
  setHistoryError, setHistoryInitialized, setHistoryLoading, setHistoryLoadingOlder,
  setHistoryLoadingTurnId, setHistoryLoadingVersion, setHistoryScrollTop,
  setLatestHistoryReadFailed, setMessageVersion, setSessionPlan, setTranscriptChecking,
  turnFieldVersions as hostTurnFieldVersions, turnVersions as hostTurnVersions,
  visibleMessageAnchor
} from "./history-state.js";
import { flushStreamingTickFor, renderMessages, scheduleStreamItemUpdateFor } from "./history-view.js";
import { getLiveThreadStore, pruneLiveThreadStores, removeLiveThreadStore } from "./live-store.js";
import { syncReceiptNotices } from "./receipt-context.js";
import { setThreadReadFailed, setThreadReadVersion } from "./selection-state.js";
import {
  acquireSessionLease, createSessionLifecycleState, getSessionLeaseCount, getSessionLeaseOwners,
  getSessionSubscriberErrors, isSessionMissing, isSessionMissingChecking, isSessionReadOnlyByLifecycle,
  releaseSessionLease, resolveSessionBodyPlaceholder, stripLiveThreadFields
} from "./session-model.js";
import { createSessionDataController } from "./session-reader.js";
import {
  clearStreamPacer, registerStreamPacerListener, seedStreamPacerFromTurns, unregisterStreamPacerListener
} from "./stream-pacer.js";
import { mountTaskPlanScroll } from "./task-plan-scroll.js";
import { transcriptEvents as hostTranscriptEvents } from "./transcript-events.js";

function statusTypeOf(status) {
  const value = status?.status || status;
  return typeof value === "string" ? value : value?.type || "";
}

function createSkeletonPlaceholder() {
  // 遵循 DESIGN.md 第 28 / 101 / 102 条：首读无缓存时仅渲染纯结构骨架屏，
  // 绝不叠加“正在加载最新消息…”文字或 Harness 启动过渡提示。
  const skeleton = element("div", "conversation-pane-skeleton");
  skeleton.setAttribute("role", "status");
  skeleton.setAttribute("aria-label", "正在载入会话内容");
  for (const kind of ["user", "assistant", "assistant"]) {
    const group = element("div", `conversation-pane-skeleton-group is-${kind}`);
    const widths = kind === "user" ? ["56%", "38%"] : ["84%", "92%", "64%"];
    for (const width of widths) {
      const line = element("span", "ui-skel conversation-pane-skeleton-line");
      line.style.width = width;
      group.append(line);
    }
    skeleton.append(group);
  }
  return skeleton;
}

export const SESSION_PANEL_PROFILES = Object.freeze({
  main: Object.freeze({
    writable: true,
    fixedThread: false,
    headerKind: "none",
    composer: true,
    presence: false,
    readReceipts: true,
    poll: false,
    recordDiagnostics: true,
    allowEdit: true,
    allowFork: true,
    allowCreating: true
  }),
  side: Object.freeze({
    writable: true,
    fixedThread: true,
    headerKind: "none",
    composer: true,
    presence: true,
    readReceipts: true,
    poll: true,
    recordDiagnostics: false,
    allowEdit: false,
    allowFork: false,
    allowCreating: false
  }),
  subagent: Object.freeze({
    writable: false,
    fixedThread: true,
    headerKind: "subagent-meta",
    composer: false,
    presence: false,
    readReceipts: false,
    poll: true,
    recordDiagnostics: false,
    allowEdit: false,
    allowFork: false,
    allowCreating: false
  })
});

export function resolveSessionPanelCapabilities(mode = "subagent", overrides = null) {
  const normalizedMode = mode === "main" ? "main" : mode === "side" ? "side" : "subagent";
  const base = SESSION_PANEL_PROFILES[normalizedMode];
  const merged = overrides && typeof overrides === "object" ? { ...base, ...overrides } : { ...base };
  // 安全不变量：subagent 模式或显式 writable: false 永远不允许装配输入区。
  if (normalizedMode === "subagent" || merged.writable !== true) {
    merged.writable = false;
    merged.composer = false;
  }
  return Object.freeze(merged);
}

export function createSessionPanel({
  container = null,
  mode = "subagent",
  threadId = "",
  parentThreadId = null,
  initialTitle = "",
  initialState = null,
  callbacks = {},
  capabilities: capabilityOverrides = null,
  mountComposer = null,
  attachElements = null,
  syncMainGlobals = false
}) {
  // 架构硬不变量：右侧面板（fixedThread=true）一生绑定固定 threadId，绝不修改全局 selectedId；
  // 仅主会话宿主实例（mode="main", syncMainGlobals=true）负责单向同步过渡期主会话全局态。
  const initialThreadId = String(threadId || "").trim();
  const paneMode = mode === "main" ? "main" : mode === "side" ? "side" : "subagent";
  const isMainHost = paneMode === "main" && syncMainGlobals === true;
  const capabilities = resolveSessionPanelCapabilities(paneMode, {
    ...(isMainHost ? {
      hostComposerDom: true,
      permissions: true,
      claudeUsage: true,
      composerScroll: true,
      queuedEdit: true,
      warmOnInput: true,
      escComputerUseStop: true
    } : {}),
    ...capabilityOverrides
  });
  const paneId = `${paneMode}-${randomId()}`;
  const streamKeyPrefix = isMainHost ? "" : `pane:${paneId}:`;
  const fixedOwnerScope = privateInputScope(session);
  const activeScope = () => (isMainHost ? privateInputScope(session) : fixedOwnerScope);

  const attachedToHost = Boolean(attachElements?.root && attachElements?.messages);
  const root = attachedToHost
    ? attachElements.root
    : element(
      "section",
      `conversation conversation-pane conversation-pane--${paneMode}${capabilities.writable ? " conversation-pane--writable" : " conversation-pane--readonly"}`
    );
  root.dataset.paneId = paneId;
  root.dataset.paneMode = paneMode;
  root.dataset.threadId = initialThreadId;

  // 用户确认 PC 右侧只读子智能体保留 36px 极简单行元信息条（实例图标、模型/思考深度、终态失败角标、只读标识）；
  // 可写侧边会话名称和状态已由外层标签承载，不渲染冗余顶栏。
  let metaBar = null, backendIconSlot = null, modelSlot = null, outcomeSlot = null, readonlyBadge = null;
  if (!attachedToHost && capabilities.headerKind === "subagent-meta") {
    metaBar = element("div", "conversation-pane-meta");
    backendIconSlot = element("span", "thread-backend-icon");
    backendIconSlot.setAttribute("aria-hidden", "true");
    backendIconSlot.hidden = true;
    modelSlot = element("span", "related-session-model muted");
    modelSlot.hidden = true;
    outcomeSlot = element("span", "thread-state-header");
    outcomeSlot.setAttribute("role", "img");
    outcomeSlot.hidden = true;
    readonlyBadge = element("span", "related-session-readonly-badge muted", "只读子智能体");
    metaBar.append(backendIconSlot, modelSlot, outcomeSlot, readonlyBadge);
    root.append(metaBar);
  }

  let messagesShell, messagesEl, scrollToBottomBtn;
  if (attachedToHost) {
    messagesEl = attachElements.messages;
    messagesShell = attachElements.messagesShell || messagesEl.parentElement;
    scrollToBottomBtn = attachElements.scrollToBottom || null;
  } else {
    messagesShell = element("div", "messages-shell");
    messagesEl = element("div", "messages");
    messagesEl.setAttribute("role", "log");
    messagesEl.setAttribute("aria-live", "polite");
    scrollToBottomBtn = button("", "跳转到最新消息", null, "scroll-to-bottom");
    scrollToBottomBtn.hidden = true;
    messagesShell.append(messagesEl, scrollToBottomBtn);
    root.append(messagesShell);
  }

  const refs = {
    root,
    metaBar,
    backendIconSlot,
    modelSlot,
    outcomeSlot,
    readonlyBadge,
    messagesShell,
    messages: messagesEl,
    scrollToBottom: scrollToBottomBtn
  };

  const state = {
    threadId: initialThreadId,
    bindingEpoch: isMainHost ? selectionVersion : 0,
    bindingToken: isMainHost ? (selectionToken || randomId()) : randomId(),
    creating: false,
    relatedView: null,
    thread: initialTitle && initialThreadId ? { id: initialThreadId, title: initialTitle, viewKind: paneMode } : null,
    turns: new Map(),
    transcriptEvents: isMainHost ? hostTranscriptEvents : new Map(),
    renderedItems: isMainHost ? hostRenderedItems : new Map(),
    renderedTurns: isMainHost ? hostRenderedTurns : new Map(),
    renderedActivities: isMainHost ? hostRenderedActivities : new Map(),
    turnPlanNodes: new Map(),
    turnVersions: isMainHost ? hostTurnVersions : new Map(),
    itemVersions: isMainHost ? hostItemVersions : new Map(),
    turnFieldVersions: isMainHost ? hostTurnFieldVersions : new Map(),
    partialItems: isMainHost ? hostPartialItems : new Set(),
    sessionPlan: null,
    claudeOrder: null,
    claudeOrderVersion: 0,
    historyCursor: null,
    lifecycle: createSessionLifecycleState({ ephemeral: initialState?.ephemeral }),
    get historyInitialized() { return this.lifecycle.historyFetch.initialized; },
    get historyError() { return this.lifecycle.historyFetch.error; },
    get transcriptChecking() { return this.lifecycle.freshness === "stale"; },
    get threadMissing() { return isSessionMissing(this.lifecycle); },
    get threadMissingChecking() { return isSessionMissingChecking(this.lifecycle); },
    get threadMissingReason() { return this.lifecycle.missingReason; },
    historyLoading: false,
    historyLoadingOlder: false,
    historyLoadingTurnId: null,
    historyLoadingVersion: -1,
    historyAutoFailed: false,
    latestHistoryReadFailed: false,
    threadReadFailed: false,
    followMessages: true,
    historyScrollTop: 0,
    messageVersion: 0,
    threadReadVersion: 0,
    statusVersion: 0,
    tokenUsageVersion: 0,
    goalVersion: 0,
    queueVersion: 0,
    questionVersion: 0,
    fastModeVersion: 0,
    notifiedStatus: null,
    notifiedPassiveTurnId: undefined,
    notifiedPassiveStartedAtMs: null,
    notifiedTokenUsage: undefined,
    notifiedGoal: undefined,
    notifiedQueue: null,
    notifiedQueueEdits: null,
    notifiedQuestions: null,
    notifiedFastMode: undefined,
    knownTurnCount: null,
    sideHistoryVersion: null,
    pendingRenderDirty: false,
    pendingScrollKeep: true
  };
  root.dataset.bindingEpoch = String(state.bindingEpoch);

  let visible = false;
  let disposed = false;
  let constructed = false;
  const lifecycleAbort = new AbortController();
  let opened = false;
  let lastConnectionAvailable = connected === true;
  let messageFrame = null;
  let pendingStreamFrame = null;
  const pendingStreamItems = new Map();
  let historyLoadFrame = null;
  let historyLoadVisibleItems = false;
  let resizeObserver = null;
  let taskPlanScroll = null;
  let widthAnchor = null;
  let composerController = null;
  let lastTabStateSignature = "";
  let ownedMediaPreviewDialog = null;
  // 显式记录本面板实际获取的 (scope, threadId) 租约，确保登出/换授权时即使全局 session 已先置空也能准确归还旧 scope 租约。
  let activeLease = null;

  function acquireOwnedLease(scope, targetId) {
    if (!scope || !targetId) return 0;
    if (activeLease && activeLease.scope === scope && activeLease.threadId === targetId) {
      return getSessionLeaseCount(scope, targetId);
    }
    releaseOwnedLease();
    activeLease = { scope, threadId: targetId };
    return acquireSessionLease(scope, targetId, paneId);
  }

  function releaseOwnedLease({ prune = false, protectedThreadId = null } = {}) {
    const lease = activeLease;
    if (!lease) return { lease: null, remaining: 0 };
    activeLease = null;
    const remaining = releaseSessionLease(lease.scope, lease.threadId, paneId);
    if (prune && remaining === 0) pruneLiveThreadStores(lease.scope, protectedThreadId);
    return { lease, remaining };
  }

  function syncHostMirrors() {
    if (!isMainHost) return;
    syncMainSessionGlobals(state);
    setHistoryCursor(state.historyCursor);
    setHistoryInitialized(state.historyInitialized);
    setHistoryError(state.historyError);
    setHistoryLoading(state.historyLoading);
    setHistoryLoadingOlder(state.historyLoadingOlder);
    setHistoryLoadingTurnId(state.historyLoadingTurnId);
    setHistoryLoadingVersion(state.historyLoadingVersion);
    setHistoryAutoFailed(state.historyAutoFailed);
    setLatestHistoryReadFailed(state.latestHistoryReadFailed);
    setTranscriptChecking(state.transcriptChecking);
    setFollowMessages(state.followMessages);
    setHistoryScrollTop(state.historyScrollTop);
    setSessionPlan(state.sessionPlan);
    setMessageVersion(state.messageVersion);
    if (Array.isArray(state.claudeOrder)) restoreClaudeHistoryOrder(state.claudeOrder, state.claudeOrderVersion || state.messageVersion);
    setThreadReadVersion(state.threadReadVersion);
    setThreadReadFailed(state.threadReadFailed);
  }

  function paneCloseOwnedMediaPreview() {
    const dialog = ownedMediaPreviewDialog;
    ownedMediaPreviewDialog = null;
    if (dialog?.open) dialog.close?.();
  }

  const currentThreadId = () => state.threadId || "";

  const isScopeValid = () => {
    if (disposed || pageLeaving) return false;
    const scope = activeScope();
    if (!scope) return false;
    return isMainHost ? true : privateInputScope(session) === scope;
  };

  const paneBackend = () => {
    const id = currentThreadId();
    if (state.thread) return conversationBackend(state.thread);
    if (claudeThreadId(id)) return "claude";
    if (antigravityThreadId(id)) return "antigravity";
    return "codex";
  };

  const isPaneActiveThread = () => {
    if (!state.thread || state.thread.sideThreadClosed || (state.thread.ephemeral !== false && state.thread.sideThreadExpired)) return false;
    const type = statusTypeOf(state.thread.status);
    if (["active", "inProgress", "running"].includes(type)) return true;
    if (paneMode !== "subagent" && state.thread.viewKind !== "subagent" && state.thread.passiveActiveTurnId) return true;
    return false;
  };

  const isPaneReadOnly = () => {
    if (!capabilities.writable) return true;
    if (isSessionReadOnlyByLifecycle(state.lifecycle, paneMode)) return true;
    if (state.thread?.sideThreadClosed || (state.thread?.ephemeral !== false && state.thread?.sideThreadExpired)) return true;
    return threadReadOnly(currentThreadId());
  };

  const isPaneCompactionLocked = () => compactionLocked(currentThreadId());

  const fileActionsFactory = () => localFileReferenceActions({
    openFile: (path, line) => callbacks.onOpenFile?.(path, line),
    getThread: () => state.thread,
    getThreadId: () => currentThreadId()
  });

  const markdownOptions = isMainHost ? null : { fileActions: fileActionsFactory };

  function clearPendingStreamItems() {
    pendingStreamItems.clear();
    if (pendingStreamFrame != null && typeof cancelAnimationFrame === "function") {
      cancelAnimationFrame(pendingStreamFrame);
      pendingStreamFrame = null;
    }
  }

  function flushPendingStreamItems() {
    pendingStreamFrame = null;
    if (disposed || !visible || messageFrame != null || !pendingStreamItems.size) {
      pendingStreamItems.clear();
      return;
    }
    const entries = [...pendingStreamItems.entries()];
    pendingStreamItems.clear();
    const oldTop = messagesEl.scrollTop;
    let needsFullRender = false;
    const itemCtx = isMainHost ? null : { mode: paneMode, threadId: currentThreadId(), streamKeyPrefix, markdownOptions };
    for (const [key, nextItem] of entries) {
      const cached = state.renderedItems.get(key);
      if (!cached || !cached.node?.isConnected) {
        needsFullRender = true;
        break;
      }
      const nextNode = renderItem(nextItem, cached.node, cached.inActivity, cached.running, key, itemCtx);
      if (nextNode !== cached.node) {
        needsFullRender = true;
        break;
      }
      cached.item = nextItem;
      if (cached.node.tagName === "DETAILS") cached.node._toolOutputItem = nextItem;
    }
    if (needsFullRender) {
      doRenderMessages(true);
      return;
    }
    const following = state.followMessages && !(callbacks.isComposerCollapsed?.() === true);
    if (following) messagesEl.scrollTop = messagesEl.scrollHeight;
    widthAnchor?.noteProgrammaticScroll?.(messagesEl, oldTop);
    state.historyScrollTop = messagesEl.scrollTop;
    if (isMainHost) setHistoryScrollTop(state.historyScrollTop);
    updateScrollControl();
  }

  function schedulePendingStreamItem(key, item) {
    if (disposed || !visible || messageFrame != null) return;
    pendingStreamItems.set(key, item);
    if (pendingStreamFrame != null) return;
    pendingStreamFrame = requestAnimationFrame(flushPendingStreamItems);
  }

  function syncSubagentMetaBar() {
    if (paneMode !== "subagent" || !metaBar) return;
    const backend = paneBackend();
    if (backendIconSlot && backendIconSlot.dataset.backend !== backend) {
      backendIconSlot.dataset.backend = backend;
      backendIconSlot.hidden = !backend;
      backendIconSlot.replaceChildren(...(backend ? [icon(backend)] : []));
    }
    if (modelSlot) {
      const model = typeof state.thread?.model === "string" ? state.thread.model.trim() : "";
      const effort = typeof state.thread?.reasoningEffort === "string" ? state.thread.reasoningEffort.trim() : "";
      modelSlot.hidden = !model;
      if (!model) {
        if (modelSlot.dataset.relatedModelSig !== "") {
          modelSlot.dataset.relatedModelSig = "";
          modelSlot.replaceChildren();
          modelSlot.removeAttribute("title");
          modelSlot.removeAttribute("aria-label");
        }
      } else {
        const name = transcriptModelName(model);
        const effortLabel = effortLabels[effort] || effort;
        const description = `模型：${model}${name === model ? "" : `（${name}）`}`
          + `${effortLabel ? ` · 推理等级：${effortLabel}` : ""}`;
        const sig = JSON.stringify([name, effortLabel, description]);
        if (modelSlot.dataset.relatedModelSig !== sig) {
          modelSlot.dataset.relatedModelSig = sig;
          modelSlot.replaceChildren(element("span", "related-session-model-name", name));
          if (effortLabel) modelSlot.append(element("span", "related-session-model-effort", effortLabel));
          modelSlot.title = description;
          modelSlot.setAttribute("aria-label", description);
        }
      }
    }
    if (outcomeSlot) {
      const active = isPaneActiveThread();
      const outcome = state.thread?.lastTurnOutcome;
      const failed = !active && (outcome?.status === "failed" || ["failed", "rateLimit"].includes(outcome?.kind));
      outcomeSlot.hidden = !failed;
      if (!failed) {
        outcomeSlot.removeAttribute("title");
        outcomeSlot.removeAttribute("aria-label");
      } else {
        const label = outcome?.kind === "rateLimit" ? "会话触发流量限制" : "会话执行失败";
        outcomeSlot.title = label;
        outcomeSlot.setAttribute("aria-label", label);
      }
    }
  }

  function updateScrollControl() {
    if (disposed || !messagesEl || !scrollToBottomBtn) return;
    const away = messagesEl.scrollHeight - messagesEl.scrollTop - messagesEl.clientHeight >= 100;
    scrollToBottomBtn.hidden = (isMainHost && !currentThreadId()) || !away;
    const running = isPaneActiveThread();
    const nextState = running ? "working" : "latest";
    if (scrollToBottomBtn.dataset.state !== nextState) {
      scrollToBottomBtn.dataset.state = nextState;
      if (running) {
        const dots = element("span", "scroll-working-dots");
        dots.setAttribute("aria-hidden", "true");
        dots.append(element("span"), element("span"), element("span"));
        scrollToBottomBtn.replaceChildren(dots);
      } else {
        scrollToBottomBtn.replaceChildren(icon("arrowUp"));
      }
    }
    scrollToBottomBtn.setAttribute("aria-label", running ? "会话正在执行，跳转到最新消息" : "跳转到最新消息");
    scrollToBottomBtn.title = running ? "会话正在执行，回到最新消息" : "回到最新消息";
  }

  function syncHistoryButtons() {
    if (disposed || !messagesEl) return;
    const loading = isMainHost
      ? (state.historyLoading && state.historyLoadingVersion === state.bindingEpoch)
      : state.historyLoading;
    for (const node of messagesEl.querySelectorAll(".history-load")) {
      node.disabled = loading;
      const requested = state.historyLoadingTurnId ? node.dataset.turnId === state.historyLoadingTurnId
        : state.historyLoadingOlder ? node.dataset.historyPage === "older" && !node.dataset.turnId : !node.dataset.historyPage;
      node.textContent = loading && requested ? "加载中…" : node.dataset.label;
    }
  }

  function syncTabState(force = false) {
    const id = currentThreadId();
    if (!constructed || disposed || !id || !state.thread || state.thread.id !== id) return;
    const missing = state.threadMissing || state.threadMissingChecking;
    const effectiveThread = missing ? stripLiveThreadFields(state.thread) : state.thread;
    const rawStatus = effectiveThread.status?.status || effectiveThread.status;
    const type = typeof rawStatus === "string" ? rawStatus : rawStatus?.type;
    const attention = sidebarAttentionState(effectiveThread);
    const displayStatus = sessionStatusPresentation(effectiveThread);
    const unread = !missing && (typeof effectiveThread.hasUnreadTurn === "boolean"
      ? effectiveThread.hasUnreadTurn : attention === "unread");
    const title = typeof state.thread.title === "string" ? state.thread.title : undefined;
    const closed = state.thread.sideThreadClosed === true;
    const running = connected && !pageLeaving && !closed && !missing
      && ["active", "inProgress", "running"].includes(type)
      && attention !== "waiting";
    const composerReady = capabilities.writable && composerController?.isComposerReady?.() === true;
    const scheduled = !missing && Number.isSafeInteger(state.thread.scheduledMessageRevision)
      ? {
        scheduledMessageSummary: state.thread.scheduledMessageSummary,
        scheduledMessageRevision: state.thread.scheduledMessageRevision
      } : {};
    const signature = JSON.stringify([id, running, unread, displayStatus, scheduled, composerReady, title, closed]);
    if (!force && signature === lastTabStateSignature) return;
    lastTabStateSignature = signature;
    callbacks.onStateChange?.({
      threadId: id,
      running,
      unread,
      displayStatus,
      ...scheduled,
      composerReady,
      title,
      closed
    });
  }

  function syncPresence(leaving = false) {
    if (!capabilities.presence) return;
    const id = currentThreadId();
    if (disposed || !id || state.threadMissing) {
      releasePaneSidePresence(paneId);
      return;
    }
    syncPaneSidePresence(paneId, {
      threadId: id,
      thread: state.thread,
      getThread: () => state.thread,
      visible,
      isVisible: () => visible,
      leaving
    });
  }

  function doRenderMessages(keepScroll = true) {
    if (disposed) return;
    if (!visible) {
      state.pendingRenderDirty = true;
      state.pendingScrollKeep = state.pendingScrollKeep && keepScroll;
      return;
    }
    clearPendingStreamItems();
    if (messageFrame != null && typeof cancelAnimationFrame === "function") {
      cancelAnimationFrame(messageFrame);
      messageFrame = null;
    }
    state.pendingRenderDirty = false;
    state.pendingScrollKeep = true;
    renderMessages(keepScroll, buildRenderContext());
    syncSubagentMetaBar();
  }

  function schedulePaneMessages(keepScroll = true) {
    if (disposed) return;
    if (!visible) {
      state.pendingRenderDirty = true;
      state.pendingScrollKeep = state.pendingScrollKeep && keepScroll;
      return;
    }
    clearPendingStreamItems();
    state.pendingScrollKeep = state.pendingScrollKeep && keepScroll;
    if (messageFrame != null) return;
    messageFrame = requestAnimationFrame(() => {
      const keep = state.pendingScrollKeep;
      messageFrame = null;
      state.pendingScrollKeep = true;
      doRenderMessages(keep);
    });
  }

  const dataController = createSessionDataController({
    paneId,
    paneMode,
    fixedThreadId: initialThreadId,
    getThreadId: currentThreadId,
    getBindingEpoch: () => state.bindingEpoch,
    ownerScope: fixedOwnerScope,
    getOwnerScope: activeScope,
    streamKeyPrefix,
    allowPoll: capabilities.poll === true,
    recordDiagnostics: capabilities.recordDiagnostics === true,
    state,
    getMessagesEl: () => messagesEl,
    isDisposed: () => disposed,
    isVisible: () => visible,
    isScopeValid,
    isActiveThread: isPaneActiveThread,
    onSyncState: syncHostMirrors,
    onBeforeReadSync: callbacks.onBeforeReadSync ? () => callbacks.onBeforeReadSync(state) : null,
    onBeforeApplyHistoryPage: callbacks.onBeforeApplyHistoryPage || null,
    getProtectedTurnIds: callbacks.getProtectedTurnIds || null,
    onEphemeral: callbacks.onEphemeral || null,
    onLatestPageSnapshot: callbacks.onLatestPageSnapshot || null,
    onAfterHistoryPage: callbacks.onAfterHistoryPage || null,
    onMissingThread: callbacks.onMissingThread || null,
    isRecoverySilent: callbacks.isRecoverySilent || null,
    onHistoryReadFailed: callbacks.onHistoryReadFailed || null,
    onReconcileThread: callbacks.onReconcileThread || null,
    onThreadReadCommitted: callbacks.onThreadReadCommitted || null,
    onThreadReadError: callbacks.onThreadReadError || null,
    onAfterThreadAndHistory: callbacks.onAfterThreadAndHistory || null,
    onRenderMessages: doRenderMessages,
    onScheduleMessages: schedulePaneMessages,
    onStreamItemUpdate: (turnId, item) => scheduleStreamItemUpdateFor(buildRenderContext(), turnId, item),
    onSyncHistoryButtons: syncHistoryButtons,
    onSyncTabState: syncTabState,
    onSyncPresence: syncPresence,
    onReleasePresence: () => {
      if (capabilities.presence) releasePaneSidePresence(paneId);
    },
    onSyncSubagentMetaBar: syncSubagentMetaBar,
    onThreadLoaded: latest => composerController?.onThreadLoaded?.(latest),
    onUpdateComposer: () => {
      composerController?.updateComposer?.();
      callbacks.onUpdateComposer?.();
    },
    onUpdateContextUsage: () => composerController?.updateContextUsage?.(),
    onRenderGoalStatus: () => composerController?.renderGoalStatus?.(),
    onRenderQueueArea: () => composerController?.renderQueueArea?.(),
    onRequestsChanged: (event, params, detail) => composerController?.onRequestsChanged?.(event, params, detail),
    onAsyncQuestionsChanged: params => composerController?.onAsyncQuestionsChanged?.(params),
    onScheduledMessagesChanged: params => composerController?.onScheduledMessagesChanged?.(params),
    onMarkVisibleRead: explicitOpen => {
      const id = currentThreadId();
      if (!id) return;
      void markVisibleThreadRead(id, isMainHost ? { opened: explicitOpen } : { opened: explicitOpen, pane }).catch(() => {});
    }
  });

  function renderPlaceholder() {
    if (typeof callbacks.renderPlaceholder === "function") {
      return callbacks.renderPlaceholder(state, pane);
    }
    const kind = resolveSessionBodyPlaceholder(state.lifecycle, false);
    if (kind === "missing_error") {
      return createStateBlock({
        kind: "error",
        density: "default",
        title: paneMode === "subagent" ? "子智能体记录不可用" : "侧边会话已关闭或不存在",
        description: state.threadMissingReason || "原生会话已关闭、过期或无法找到，当前标签不会影响主会话。",
        actions: [
          {
            label: "重新检查",
            variant: "secondary",
            onClick: () => {
              if (state.threadMissingChecking) return;
              if (!connected) {
                dataController.dispatchLifecycle({ type: "THREAD_FETCH_FAILED", message: "当前已离线，请待连接恢复后再重新检查。" });
                return;
              }
              // 借助正交状态模型：THREAD_FETCH_START 仅推进 threadFetch.status = "loading"，
              // availability 天然保持 "missing"，绝不因离线、切后台或并发早退擦除缺失保护。
              dataController.dispatchLifecycle({ type: "THREAD_FETCH_START", allowMissingCheck: true });
              doRenderMessages(true);
              composerController?.updateComposer?.();
              void dataController.reloadThread({ allowMissingCheck: true }).catch(error => {
                if (disposed) return;
                dataController.dispatchLifecycle({
                  type: "THREAD_FETCH_FAILED",
                  message: error?.message || "重新检查会话失败，请稍后重试。"
                });
              }).finally(() => {
                if (disposed) return;
                dataController.dispatchLifecycle({ type: "THREAD_FETCH_SETTLED" });
                if (!state.threadMissing && visible && !dataController.isEnded()) dataController.schedulePoll();
                composerController?.updateComposer?.();
                doRenderMessages(true);
                syncTabState(true);
              });
            }
          }
        ]
      }).root;
    }
    if (kind === "history_error") {
      return createStateBlock({
        kind: "error",
        density: "default",
        title: "最新消息加载失败",
        description: state.historyError,
        actions: [
          {
            label: "重试",
            variant: "secondary",
            onClick: () => void dataController.loadHistory(false)
          }
        ]
      }).root;
    }
    return createSkeletonPlaceholder();
  }

  function buildRenderContext() {
    const id = currentThreadId();
    return {
      mode: paneMode,
      isMainHost,
      creating: state.creating === true,
      disposed,
      visible,
      root: messagesEl,
      threadId: id,
      thread: state.thread,
      turns: state.turns,
      renderedItems: state.renderedItems,
      renderedTurns: state.renderedTurns,
      renderedActivities: state.renderedActivities,
      turnPlanNodes: isMainHost ? undefined : state.turnPlanNodes,
      followMessages: state.followMessages,
      isComposerCollapsed: () => callbacks.isComposerCollapsed?.() === true,
      historyCursor: state.historyCursor,
      historyError: state.historyError,
      historyInitialized: state.historyInitialized,
      sessionPlan: state.sessionPlan,
      backend: paneBackend(),
      widthAnchor,
      streamKeyPrefix,
      markdownOptions,
      nativeDialog: state.thread?.nativeDialog ?? null,
      isActiveThread: isPaneActiveThread,
      isReadOnly: isPaneReadOnly,
      compactionLocked: isPaneCompactionLocked,
      hasPendingRenderFrame: () => messageFrame != null,
      getSortedTurns: () => capabilities.writable
        ? withSentMessageDisplays([...state.turns.values()], id)
        : [...state.turns.values()],
      reconcileSentDisplays: () => {
        if (isMainHost) {
          callbacks.onReconcileSentDisplays?.();
          return;
        }
        if (capabilities.writable && reconcileSentMessageDisplays(id, state.thread?.queuedMessages)) {
          composerController?.renderQueueArea?.();
        }
      },
      renderPlaceholder,
      loadHistory: (older = false, itemsTurnId = null) => dataController.loadHistory(older, itemsTurnId),
      scheduleMessages: () => schedulePaneMessages(),
      renderMessages: (keep = true) => doRenderMessages(keep),
      scheduleHistoryLoad: (visibleItems = false) => schedulePaneHistoryLoad(visibleItems),
      schedulePendingStreamItem,
      syncHistoryButtons,
      setHistoryScrollTop: value => {
        state.historyScrollTop = value;
        if (isMainHost) setHistoryScrollTop(value);
      },
      updateScrollControl,
      canRetryFailedTurn: (turn, lastRealTurn, backend) =>
        composerController?.canRetryFailedTurn?.(turn, lastRealTurn, backend) === true,
      isRetryingTurn: turnId => composerController?.isRetryingTurn?.(turnId) === true,
      retryFailedTurn: turnId => composerController?.retryFailedTurn?.(turnId)
    };
  }

  function schedulePaneHistoryLoad(visibleItems = false) {
    historyLoadVisibleItems ||= visibleItems;
    if (historyLoadFrame != null || disposed || !visible) return;
    historyLoadFrame = requestAnimationFrame(() => {
      historyLoadFrame = null;
      const includeVisibleItems = historyLoadVisibleItems;
      historyLoadVisibleItems = false;
      const id = currentThreadId();
      if (disposed || !visible || !id || !messagesEl?.isConnected || !state.historyInitialized
          || state.transcriptChecking || state.historyLoading || state.historyAutoFailed || pageLeaving) return;
      const box = messagesEl.getBoundingClientRect();
      for (const node of messagesEl.querySelectorAll(".history-load[data-history-page]")) {
        if (node.dataset.turnId && node.closest("details:not([open])")) continue;
        const rect = node.getBoundingClientRect();
        if (!node.disabled && rect.height && rect.bottom >= box.top - 120
            && rect.top <= (includeVisibleItems && node.dataset.turnId ? box.bottom : Math.min(box.bottom, box.top + 120))) {
          const epoch = state.bindingEpoch;
          void dataController.loadHistory(true, node.dataset.turnId || null, { expectedEpoch: epoch }).then(() => {
            if (!disposed && visible && epoch === state.bindingEpoch) schedulePaneHistoryLoad(includeVisibleItems);
          });
          break;
        }
      }
    });
  }

  function handleAnchoredCompaction(rawParams) {
    if (!isScopeValid()) return;
    if (visible) dataController.scheduleReload(100);
    else state.pendingRenderDirty = true;
    void rawParams;
  }

  function handleConnectionChange(available) {
    const next = available === true;
    // sessionTools.updateContext() 会在主会话每次按键/updateComposer 时透传 setConnection；
    // 必须按连接态变更去重，避免主输入区打字反复触发右侧面板重读、重置轮询和全量输入区重算。
    if (disposed || next === lastConnectionAvailable) return;
    lastConnectionAvailable = next;
    syncTabState(true);
    syncPresence();
    if (next && visible && !dataController.isEnded() && !isMainHost) {
      dataController.scheduleReload(120);
      dataController.schedulePoll();
      dataController.maybeCheckPendingCompaction();
    } else if (!next) {
      dataController.stopPolling();
    }
    composerController?.updateComposer?.();
  }

  function handleResync() {
    if (!isScopeValid()) return;
    if (visible) dataController.scheduleReload(80);
    else state.pendingRenderDirty = true;
  }

  function handleReverted() {
    if (!isScopeValid()) return;
    // 回退后清空旧轮次与正文事件并标记 stale，防止重载时增量合并把已回退轮次保留并反污染 liveStore。
    dataController.abortReads("会话已回退");
    state.turns.clear();
    state.transcriptEvents.clear();
    state.partialItems.clear();
    state.historyCursor = null;
    state.claudeOrder = null;
    state.knownTurnCount = null;
    clearStreamPacer(streamKeyPrefix);
    dataController.dispatchLifecycle({ type: "MARK_STALE" });
    state.lifecycle = {
      ...state.lifecycle,
      historyFetch: { ...state.lifecycle.historyFetch, initialized: false, error: "" }
    };
    syncHostMirrors();
    if (visible) {
      doRenderMessages(true);
      dataController.scheduleReload(50);
    } else {
      state.pendingRenderDirty = true;
    }
  }

  function handleClosed() {
    if (disposed) return;
    const id = currentThreadId();
    const scope = activeScope();
    const hadMatchingThread = state.thread?.id === id;
    if (hadMatchingThread) {
      state.thread = { ...state.thread, sideThreadClosed: true };
    }
    if (scope && id) removeLiveThreadStore(scope, id);
    dataController.dispatchLifecycle({ type: "SIDE_CLOSED" }, { threadId: id });
    if (!disposed) syncHostMirrors();
    if (!hadMatchingThread && !disposed) {
      callbacks.onStateChange?.({
        threadId: id,
        running: false,
        unread: false,
        closed: true
      });
    }
  }

  function handleMarkdownRefresh() {
    if (disposed) return;
    for (const cached of state.renderedItems.values()) {
      if (cached.node?.isConnected) cached.markdownVersion = markdownRenderVersion;
    }
    if (visible && messagesEl?.isConnected) {
      state.historyScrollTop = messagesEl.scrollTop;
      if (isMainHost) setHistoryScrollTop(state.historyScrollTop);
      if (!state.followMessages) widthAnchor?.scheduleRefresh?.();
      updateScrollControl();
      schedulePaneHistoryLoad();
    }
  }

  // 宽度锚点与滚轮、滚动条、ResizeObserver 生命周期
  widthAnchor = createWidthScrollAnchor({
    getRoot: () => messagesEl,
    isFollowing: () => state.followMessages && !(callbacks.isComposerCollapsed?.() === true),
    onAdjust: node => {
      state.historyScrollTop = node.scrollTop;
      if (isMainHost) setHistoryScrollTop(state.historyScrollTop);
      updateScrollControl();
    }
  });

  messagesEl.onscroll = () => {
    if (disposed) return;
    // 宽度变化触发的锚点回补会引发一次程序滚动事件；跳过本次判底与加载更早历史，避免误改 followMessages 或误触发已读。
    if (widthAnchor.consumeProgrammaticScroll(messagesEl)) {
      state.historyScrollTop = messagesEl.scrollTop;
      if (isMainHost) setHistoryScrollTop(state.historyScrollTop);
      updateScrollControl();
      return;
    }
    const wasFollowing = state.followMessages;
    const scrollingUp = messagesEl.scrollTop < state.historyScrollTop;
    state.historyScrollTop = messagesEl.scrollTop;
    const collapsed = callbacks.isComposerCollapsed?.() === true;
    state.followMessages = !collapsed && messagesEl.scrollHeight - messagesEl.scrollTop - messagesEl.clientHeight < 100;
    if (isMainHost) {
      setHistoryScrollTop(state.historyScrollTop);
      setFollowMessages(state.followMessages);
    }
    widthAnchor.onUserScroll();
    updateScrollControl();
    schedulePaneHistoryLoad(scrollingUp);
    callbacks.onUserScroll?.();
    const id = currentThreadId();
    if (!wasFollowing && state.followMessages && capabilities.readReceipts && visible && id && !isPaneActiveThread()) {
      if (callbacks.onReachedBottomRead) callbacks.onReachedBottomRead(id);
      else void markVisibleThreadRead(id, isMainHost ? {} : { pane }).catch(() => {});
    }
  };

  if (scrollToBottomBtn) {
    scrollToBottomBtn.onclick = () => {
      if (disposed) return;
      callbacks.onBeforeScrollToBottom?.();
      state.followMessages = true;
      if (isMainHost) setFollowMessages(true);
      widthAnchor.invalidate();
      const beforeTop = messagesEl.scrollTop;
      messagesEl.scrollTop = messagesEl.scrollHeight;
      widthAnchor.noteProgrammaticScroll(messagesEl, beforeTop);
      state.historyScrollTop = messagesEl.scrollTop;
      if (isMainHost) setHistoryScrollTop(state.historyScrollTop);
      updateScrollControl();
      const id = currentThreadId();
      if (capabilities.readReceipts && visible && id && !isPaneActiveThread()) {
        if (callbacks.onReachedBottomRead) callbacks.onReachedBottomRead(id);
        else void markVisibleThreadRead(id, isMainHost ? {} : { pane }).catch(() => {});
      }
    };
  }

  taskPlanScroll = mountTaskPlanScroll(messagesEl, {
    getScope: () => JSON.stringify([activeScope(), currentThreadId(), isMainHost ? state.bindingEpoch : paneId]),
    onConversationScroll: delta => {
      if (delta < 0) {
        state.followMessages = false;
        if (isMainHost) setFollowMessages(false);
      }
      if (callbacks.onScrollConversation) callbacks.onScrollConversation(delta);
      else messagesEl.scrollTop += delta;
    }
  });

  if (typeof ResizeObserver === "function") {
    resizeObserver = new ResizeObserver(() => {
      if (disposed || !visible) return;
      callbacks.onResize?.();
      // 窗口拉伸等被动宽度变化由 widthAnchor 保持原阅读正文；仅高度变化（如编辑框增高）时维持原贴底行为。
      const widthAdjusted = widthAnchor.handleResize();
      if (!widthAdjusted && state.followMessages) {
        const beforeTop = messagesEl.scrollTop;
        messagesEl.scrollTop = messagesEl.scrollHeight;
        // 二次贴底修正会产生异步 scroll 事件，传入变更前 scrollTop 仅在发生位移时武装抑制窗口，避免无位移误压 80ms 滚动。
        widthAnchor.noteProgrammaticScroll(messagesEl, beforeTop);
      }
      composerController?.onResize?.();
      updateScrollControl();
      schedulePaneHistoryLoad();
    });
    resizeObserver.observe(messagesEl);
    for (const extraNode of callbacks.observeExtraNodes?.() || []) {
      if (extraNode) resizeObserver.observe(extraNode);
    }
  }

  if (!isMainHost) {
    root.addEventListener("pointerdown", () => {
      if (!disposed) setFocusedConversationPane(pane);
    }, { capture: true, signal: lifecycleAbort.signal });
    root.addEventListener("focusin", () => {
      if (!disposed) setFocusedConversationPane(pane);
    }, { capture: true, signal: lifecycleAbort.signal });
  }

  // ---- 主会话面板动态绑定与状态操作（固定线程面板拒绝 rebind） ----

  function rebind({
    threadId: nextRawId = null,
    creating = false,
    initialThread = null,
    relatedView = null,
    resetView = true
  } = {}) {
    if (disposed || capabilities.fixedThread) return null;
    const nextThreadId = typeof nextRawId === "string" ? nextRawId.trim() : "";
    const released = releaseOwnedLease();
    dataController.rebindThread(nextThreadId);
    clearPendingStreamItems();
    if (messageFrame != null && typeof cancelAnimationFrame === "function") {
      cancelAnimationFrame(messageFrame);
      messageFrame = null;
    }
    if (historyLoadFrame != null && typeof cancelAnimationFrame === "function") {
      cancelAnimationFrame(historyLoadFrame);
      historyLoadFrame = null;
    }
    state.bindingEpoch += 1;
    state.bindingToken = randomId();
    state.threadId = nextThreadId;
    state.creating = creating === true;
    state.thread = initialThread ?? null;
    state.relatedView = relatedView ?? null;
    state.threadReadFailed = false;
    state.threadReadVersion += 1;
    if (resetView) {
      clearStreamPacer(streamKeyPrefix);
      state.turns = new Map();
      state.transcriptEvents.clear();
      state.turnVersions.clear();
      state.itemVersions.clear();
      state.turnFieldVersions.clear();
      state.partialItems.clear();
      state.sessionPlan = null;
      state.claudeOrder = null;
      state.historyCursor = null;
      state.knownTurnCount = null;
      state.sideHistoryVersion = null;
      state.followMessages = true;
      state.historyScrollTop = 0;
      state.historyLoading = false;
      state.historyLoadingOlder = false;
      state.historyLoadingTurnId = null;
      state.historyLoadingVersion = -1;
      state.historyAutoFailed = false;
      state.latestHistoryReadFailed = false;
      state.notifiedStatus = null;
      state.notifiedPassiveTurnId = undefined;
      state.notifiedPassiveStartedAtMs = null;
      state.notifiedTokenUsage = undefined;
      state.notifiedGoal = undefined;
      state.notifiedQueue = null;
      state.notifiedQueueEdits = null;
      state.notifiedQuestions = null;
      state.notifiedFastMode = undefined;
      dataController.dispatchLifecycle({
        type: "REBIND",
        threadId: nextThreadId,
        ephemeral: initialThread?.ephemeral
      });
    }
    root.dataset.threadId = nextThreadId;
    root.dataset.bindingEpoch = String(state.bindingEpoch);
    const nextScope = activeScope();
    if (nextThreadId && nextScope) acquireOwnedLease(nextScope, nextThreadId);
    if (released.lease && released.lease.threadId !== nextThreadId && released.remaining === 0) {
      pruneLiveThreadStores(released.lease.scope, nextThreadId || null);
    }
    syncHostMirrors();
    composerController?.onRebind?.();
    return {
      bindingEpoch: state.bindingEpoch,
      bindingToken: state.bindingToken,
      threadId: nextThreadId
    };
  }

  function bumpBinding({ resetToken = true } = {}) {
    if (disposed || capabilities.fixedThread) return null;
    dataController.abortReads("会话绑定代次变更");
    state.bindingEpoch += 1;
    if (resetToken) state.bindingToken = randomId();
    root.dataset.bindingEpoch = String(state.bindingEpoch);
    syncHostMirrors();
    composerController?.onRebind?.();
    return { bindingEpoch: state.bindingEpoch, bindingToken: state.bindingToken };
  }

  function clearBinding({ keepVersion = false, resetToken = false } = {}) {
    if (disposed || capabilities.fixedThread) return null;
    const released = releaseOwnedLease();
    dataController.rebindThread("");
    clearPendingStreamItems();
    if (messageFrame != null && typeof cancelAnimationFrame === "function") {
      cancelAnimationFrame(messageFrame);
      messageFrame = null;
    }
    if (!keepVersion) state.bindingEpoch += 1;
    if (resetToken) state.bindingToken = randomId();
    state.threadId = "";
    state.creating = false;
    state.thread = null;
    state.relatedView = null;
    state.turns = new Map();
    state.transcriptEvents.clear();
    state.historyCursor = null;
    state.sessionPlan = null;
    state.claudeOrder = null;
    state.threadReadFailed = false;
    dataController.dispatchLifecycle({ type: "REBIND", threadId: "" });
    root.dataset.threadId = "";
    root.dataset.bindingEpoch = String(state.bindingEpoch);
    if (released.lease && released.remaining === 0) pruneLiveThreadStores(released.lease.scope);
    syncHostMirrors();
    composerController?.onRebind?.();
    return { bindingEpoch: state.bindingEpoch, bindingToken: state.bindingToken, threadId: "" };
  }

  function setThread(nextThread) {
    if (disposed) return nextThread;
    state.thread = nextThread ?? null;
    if (state.thread && state.thread.id === currentThreadId()) {
      dataController.dispatchLifecycle({ type: "THREAD_LOADED", thread: state.thread });
    }
    syncHostMirrors();
    return state.thread;
  }

  function setTurns(nextTurns) {
    if (disposed) return nextTurns;
    state.turns = nextTurns instanceof Map ? nextTurns : new Map();
    syncHostMirrors();
    return state.turns;
  }

  function setHistoryState({ initialized, checking, error } = {}) {
    if (disposed) return;
    if (initialized === true) {
      dataController.dispatchLifecycle({ type: "HISTORY_LOADED", latestPage: checking === false });
    } else if (initialized === false) {
      state.lifecycle = {
        ...state.lifecycle,
        historyFetch: { ...state.lifecycle.historyFetch, initialized: false }
      };
    }
    if (checking === true) {
      dataController.dispatchLifecycle({ type: "MARK_STALE" });
    } else if (checking === false) {
      state.lifecycle = { ...state.lifecycle, freshness: "fresh" };
    }
    if (typeof error === "string") {
      state.lifecycle = {
        ...state.lifecycle,
        historyFetch: { ...state.lifecycle.historyFetch, error }
      };
    }
    syncHostMirrors();
  }

  function hydrateFromSnapshot({
    turns: nextTurns,
    thread: nextThread = undefined,
    claudeOrder = null,
    sessionPlan = undefined,
    partialItems = null,
    touchedTurns = null,
    touchedItems = null,
    touchedFields = null,
    historyCursor = null,
    knownTurnCount = null,
    sideHistoryVersion = null,
    followMessages = true,
    scrollTop = 0,
    syncState = "stale"
  } = {}) {
    if (disposed) return;
    if (nextTurns instanceof Map) state.turns = nextTurns;
    if (nextThread !== undefined) state.thread = nextThread;
    if (Array.isArray(claudeOrder)) state.claudeOrder = [...claudeOrder];
    if (sessionPlan !== undefined) state.sessionPlan = sessionPlan;
    if (partialItems) {
      for (const key of partialItems) state.partialItems.add(key);
    }
    if (touchedTurns?.size || touchedItems?.size || touchedFields?.size) {
      const nextVer = ++state.messageVersion;
      for (const id of touchedTurns || []) state.turnVersions.set(id, nextVer);
      for (const key of touchedItems || []) state.itemVersions.set(key, nextVer);
      for (const key of touchedFields || []) state.turnFieldVersions.set(key, nextVer);
    }
    state.historyCursor = historyCursor ?? null;
    state.knownTurnCount = knownTurnCount ?? null;
    state.sideHistoryVersion = sideHistoryVersion ?? null;
    state.followMessages = followMessages !== false;
    state.historyScrollTop = scrollTop || 0;
    dataController.dispatchLifecycle({
      type: "HYDRATE_LIVE",
      thread: state.thread,
      syncState
    });
    syncHostMirrors();
  }

  // 暴露给 pane-registry / media / events / session-composer / session-tools / shell 的统一面板对象
  const pane = {
    id: paneId,
    mode: paneMode,
    isMainHost,
    capabilities,
    get threadId() { return state.threadId; },
    get bindingEpoch() { return state.bindingEpoch; },
    get bindingToken() { return state.bindingToken; },
    get creating() { return state.creating; },
    parentThreadId,
    streamKeyPrefix,
    root,
    refs,
    state,
    callbacks,
    widthAnchor,
    taskPlanScroll,
    get composerScroll() { return composerController?.composerScroll || null; },
    get composerController() { return composerController; },
    get visible() { return visible; },
    get disposed() { return disposed; },
    get backend() { return paneBackend(); },
    isVisible: () => visible && !disposed,
    isActiveThread: isPaneActiveThread,
    isReadOnly: isPaneReadOnly,
    hasInFlightRead: () => dataController.hasInFlightRead(),
    getDiagnostics: () => ({
      paneId,
      mode: paneMode,
      isMainHost,
      capabilities,
      threadId: currentThreadId(),
      bindingEpoch: state.bindingEpoch,
      creating: state.creating,
      visible,
      disposed,
      lifecycle: state.lifecycle,
      lastLifecycleEffects: dataController.getLastExecutedEffects(),
      leases: getSessionLeaseOwners(activeLease?.scope || activeScope(), activeLease?.threadId || currentThreadId()),
      overlays: getOpenOverlaySnapshot(),
      dispatchErrors: getPaneDispatchErrors(),
      subscriberErrors: getSessionSubscriberErrors()
    }),
    // 命令层只读硬守卫：只读面板（如 subagent）即使绕过 DOM 直接调用写命令也必须明确拒绝。
    sendMessage: () => {
      if (disposed || !capabilities.writable || !composerController?.sendMessage) {
        return Promise.resolve({ ok: false, rejected: true, reason: "read_only_panel" });
      }
      return composerController.sendMessage();
    },
    stopGeneration: () => {
      if (disposed || !capabilities.writable || !composerController?.stopGeneration) {
        return Promise.resolve({ ok: false, rejected: true, reason: "read_only_panel" });
      }
      return composerController.stopGeneration();
    },
    rebind,
    bumpBinding,
    clearBinding,
    setThread,
    setTurns,
    setHistoryState,
    hydrateFromSnapshot,
    abortReads: reason => dataController.abortReads(reason),
    renderMessages: (keep = true) => doRenderMessages(keep),
    scheduleMessages: (keep = true) => schedulePaneMessages(keep),
    scheduleHistoryLoad: (visibleItems = false) => schedulePaneHistoryLoad(visibleItems),
    scheduleStreamItemUpdate: (turnId, item) => scheduleStreamItemUpdateFor(buildRenderContext(), turnId, item),
    flushStreamingTick: dirtyKeys => flushStreamingTickFor(buildRenderContext(), dirtyKeys),
    reloadThread: options => dataController.reloadThread(options),
    scheduleReload: delay => dataController.scheduleReload(delay),
    loadHistory: (older = false, itemsTurnId = null, options = undefined) =>
      dataController.loadHistory(older, itemsTurnId, options),
    syncTabState,
    syncPresence,
    syncLiveStore: options => dataController.syncLiveStore(options),
    syncHostMirrors,
    syncMetaBar: syncSubagentMetaBar,
    syncHistoryButtons,
    updateScrollControl,
    renderQueueArea: () => composerController?.renderQueueArea?.(),
    renderGoalStatus: () => composerController?.renderGoalStatus?.(),
    clearSubmittedInput: (payload, options) => composerController?.clearSubmittedInput?.(payload, options),
    restoreDraftFromRecovery: (payload, options) => composerController?.restoreDraftFromRecovery?.(payload, options),
    updateComposer: (...args) => composerController?.updateComposer?.(...args),
    closeMenus: options => composerController?.closeMenus?.(options),
    refitMenus: () => composerController?.refitMenus?.(),
    handleEvent: (event, params, options) => dataController.handleEvent(event, params, options),
    handleBusEvent(packet) {
      if (disposed || !packet || typeof packet !== "object") return;
      if (isMainHost) {
        if (typeof packet.mainHandler === "function") packet.mainHandler(pane);
        return;
      }
      switch (packet.kind) {
        case "event":
          dataController.handleEvent(packet.event, packet.params, { nativeError: packet.nativeError ?? null });
          break;
        case "scheduledMessages":
          dataController.handleScheduledMessagesChanged(packet.params);
          break;
        case "reload":
          dataController.scheduleReload();
          break;
        case "connection":
          handleConnectionChange(packet.connected);
          break;
        case "resync":
          handleResync(packet.params);
          break;
        case "relatedThreadsChanged":
          if (Array.isArray(packet.closedIds) && packet.closedIds.includes(currentThreadId())) handleClosed();
          else if (paneMode === "side" && parentThreadId && parentThreadId === packet.parentThreadId) dataController.scheduleReload();
          break;
        case "closed":
          handleClosed();
          break;
        case "anchoredCompaction":
          handleAnchoredCompaction(packet.params);
          break;
        case "requestsChanged":
          dataController.handleRequestsChanged(packet.event, packet.params, packet.detail);
          break;
        case "asyncQuestionsChanged":
          dataController.handleAsyncQuestionsChanged(packet.params);
          break;
        case "queueChanged":
          dataController.handleQueueChanged(packet.params);
          break;
        case "reverted":
          handleReverted();
          break;
        case "sentDisplayFinished":
          composerController?.renderQueueArea?.();
          schedulePaneMessages();
          break;
        default:
          break;
      }
    },
    handleReceiptResult(receiptEvent) {
      if (disposed || !receiptEvent || typeof receiptEvent !== "object") return;
      if (isMainHost) {
        if (typeof receiptEvent.mainHandler === "function") receiptEvent.mainHandler(pane);
        return;
      }
      switch (receiptEvent.kind) {
        case "queue_completed": {
          const id = currentThreadId();
          const res = receiptEvent.result;
          if (state.thread?.id === id) {
            const nextRev = Number.isSafeInteger(res?.queueRevision) ? res.queueRevision : null;
            const currentRev = state.thread.queueRevision;
            const stale = nextRev != null && Number.isSafeInteger(currentRev) && nextRev < currentRev;
            if (!stale) {
              if (Array.isArray(res?.queuedMessages)) {
                state.queueVersion++;
                state.notifiedQueue = res.queuedMessages;
                if (Array.isArray(res.queuedEdits)) state.notifiedQueueEdits = res.queuedEdits;
                if (nextRev != null) state.notifiedQueueRevision = nextRev;
                state.thread = {
                  ...state.thread,
                  queuedMessages: res.queuedMessages,
                  ...(Array.isArray(res.queuedEdits) ? { queuedEdits: res.queuedEdits } : {}),
                  ...(nextRev != null ? { queueRevision: nextRev } : {})
                };
                dataController.syncLiveStore({ broadcast: true });
              } else if (["steerQueued", "removeQueued"].includes(receiptEvent.action) && receiptEvent.payload?.messageId) {
                const filtered = (state.thread.queuedMessages || []).filter(msg => msg?.id !== receiptEvent.payload.messageId);
                state.queueVersion++;
                state.notifiedQueue = filtered;
                state.thread = { ...state.thread, queuedMessages: filtered };
                dataController.syncLiveStore({ broadcast: true });
              }
            }
          }
          if (receiptEvent.action === "steerQueued" && typeof receiptEvent.confirmSendDisplay === "function") {
            receiptEvent.confirmSendDisplay(receiptEvent.payload, receiptEvent.result, { steering: true, paneTurns: state.turns });
          }
          composerController?.renderQueueArea?.();
          composerController?.updateComposer?.();
          schedulePaneMessages();
          void dataController.reloadThread().catch(() => {});
          break;
        }
        case "queue_failed":
          composerController?.renderQueueArea?.();
          composerController?.updateComposer?.();
          if (["pauseQueued", "resumeQueued"].includes(receiptEvent.action)) {
            void dataController.reloadThread().catch(() => {});
          }
          break;
        case "send_settled":
          if (receiptEvent.completed && receiptEvent.action === "send" && !receiptEvent.queued
              && typeof receiptEvent.confirmSendDisplay === "function") {
            receiptEvent.confirmSendDisplay(receiptEvent.payload, receiptEvent.result, { paneTurns: state.turns });
            schedulePaneMessages();
          }
          composerController?.updateComposer?.();
          void dataController.reloadThread().catch(() => {});
          break;
        case "steer_404_confirmed": {
          const id = currentThreadId();
          const res = receiptEvent.result;
          if (state.thread?.id === id) {
            if (Array.isArray(res?.queuedMessages)) {
              state.queueVersion++;
              state.notifiedQueue = res.queuedMessages;
              if (Array.isArray(res.queuedEdits)) state.notifiedQueueEdits = res.queuedEdits;
              if (Number.isSafeInteger(res.queueRevision)) state.notifiedQueueRevision = res.queueRevision;
              state.thread = {
                ...state.thread,
                queuedMessages: res.queuedMessages,
                ...(Array.isArray(res.queuedEdits) ? { queuedEdits: res.queuedEdits } : {}),
                ...(Number.isSafeInteger(res.queueRevision) ? { queueRevision: res.queueRevision } : {})
              };
              dataController.syncLiveStore({ broadcast: true });
            } else if (receiptEvent.payload?.messageId) {
              const filtered = (state.thread.queuedMessages || []).filter(msg => msg?.id !== receiptEvent.payload.messageId);
              state.queueVersion++;
              state.notifiedQueue = filtered;
              state.thread = { ...state.thread, queuedMessages: filtered };
              dataController.syncLiveStore({ broadcast: true });
            }
          }
          composerController?.renderQueueArea?.();
          composerController?.updateComposer?.();
          schedulePaneMessages();
          void dataController.reloadThread().catch(() => {});
          break;
        }
        case "send_404_confirmed":
          if (receiptEvent.deliveryState !== "queued" && typeof receiptEvent.confirmSendDisplay === "function") {
            receiptEvent.confirmSendDisplay(receiptEvent.payload, receiptEvent.confirmed, { paneTurns: state.turns });
            schedulePaneMessages();
          }
          composerController?.updateComposer?.();
          void dataController.reloadThread().catch(() => {});
          break;
        default:
          break;
      }
    },
    handleAnchoredCompaction,
    handleRequestsChanged: (event, params, detail) => dataController.handleRequestsChanged(event, params, detail),
    handleAsyncQuestionsChanged: params => dataController.handleAsyncQuestionsChanged(params),
    handleQueueChanged: params => dataController.handleQueueChanged(params),
    handleScheduledMessagesChanged: params => dataController.handleScheduledMessagesChanged(params),
    handleConnectionChange,
    setConnection: handleConnectionChange,
    handlePageVisibilityChange: pageVisible => {
      if (disposed) return;
      if (!pageVisible) {
        dataController.syncLiveStore();
        dataController.abortReads("页面进入后台");
        composerController?.onPageHidden?.();
        syncPresence();
        return;
      }
      if (!visible) return;
      composerController?.onPageVisible?.();
      syncPresence();
      if (opened && connected && !dataController.isEnded() && !isMainHost) {
        dataController.scheduleReload(120);
        dataController.schedulePoll();
        dataController.maybeCheckPendingCompaction();
      }
    },
    handleResync,
    handleReverted,
    handleClosed,
    handleMarkdownRefresh,
    handleModelsUpdated: () => composerController?.onModelsUpdated?.(),
    handleSkillsUpdated: scope => {
      const id = currentThreadId();
      composerController?.onSkillsUpdated?.(scope);
      if (visible && id && state.turns.size && (!scope || scope === `thread:${id}` || scope.endsWith(`:thread:${id}`))) {
        schedulePaneMessages();
      }
    },
    handleReceiptChanged: () => composerController?.onReceiptChanged?.(),
    handleApprovalChanged: () => composerController?.onApprovalChanged?.(),
    handleCompactionChanged: () => {
      composerController?.updateComposer?.();
      if (visible) schedulePaneMessages();
    },
    handleLayoutChanged: () => {
      if (visible) {
        composerController?.refitMenus?.();
        updateScrollControl();
      }
    },
    noteOpenedMediaPreview: dialog => {
      ownedMediaPreviewDialog = dialog || null;
      dialog?.addEventListener?.("close", () => {
        if (ownedMediaPreviewDialog === dialog) ownedMediaPreviewDialog = null;
      }, { once: true });
    },
    // 供 session-tools.js 标签栏或宿主调用的标准开启接口
    open() {
      if (disposed || opened) return;
      opened = true;
      const id = currentThreadId();
      const scope = activeScope();
      if (id && scope) acquireOwnedLease(scope, id);
      if (capabilities.readReceipts) dataController.setPendingOpenRead(true);
      if (!id) return;
      if (dataController.hydrateFromLiveStore()) {
        // 命中共享 live-store 时零加载秒显最新内容，仅对 stale 状态静默校准。
        if (visible) {
          const liveAnchor = !state.followMessages ? getLiveThreadStore(scope, id)?.anchor || null : null;
          doRenderMessages(true);
          const beforeTop = messagesEl.scrollTop;
          if (state.followMessages) {
            messagesEl.scrollTop = messagesEl.scrollHeight;
          } else {
            const anchorNode = liveAnchor?.key ? state.renderedItems.get(liveAnchor.key)?.node : null;
            if (anchorNode?.isConnected && anchorNode.getBoundingClientRect().height) {
              messagesEl.scrollTop += anchorNode.getBoundingClientRect().top - messagesEl.getBoundingClientRect().top - liveAnchor.offset;
            } else {
              messagesEl.scrollTop = state.historyScrollTop;
            }
          }
          widthAnchor.noteProgrammaticScroll(messagesEl, beforeTop);
          state.historyScrollTop = messagesEl.scrollTop;
          updateScrollControl();
        }
        syncTabState(true);
      } else if (visible) {
        doRenderMessages(true);
      }
      if (visible && !dataController.isEnded()) {
        void dataController.reloadThread().catch(() => {});
        dataController.schedulePoll();
        dataController.maybeCheckPendingCompaction();
      }
    },
    updateTitle(nextTitle) {
      const id = currentThreadId();
      if (disposed || !id || typeof nextTitle !== "string" || !nextTitle.trim()) return;
      if (!state.thread) state.thread = { id, title: nextTitle.trim(), viewKind: paneMode };
      else if (state.thread.title !== nextTitle.trim()) state.thread = { ...state.thread, title: nextTitle.trim() };
      syncHostMirrors();
    },
    focusComposer() {
      if (disposed || !visible || !capabilities.writable || !composerController) return false;
      composerController.focusComposer?.();
      return true;
    },
    setVisible(nextVisible) {
      const target = nextVisible === true;
      if (disposed || visible === target) return;
      const id = currentThreadId();
      const scope = activeScope();
      if (!target) {
        // 先在节点仍然可见、scrollTop/几何信息尚未被 display:none 归零前记录阅读锚点并写入 liveStore。
        const savedAnchor = !state.followMessages && messagesEl?.isConnected ? visibleMessageAnchor(messagesEl) : null;
        if (messagesEl?.isConnected) state.historyScrollTop = messagesEl.scrollTop;
        state.savedAnchor = savedAnchor?.key ? { key: savedAnchor.key, offset: savedAnchor.offset } : null;
        dataController.syncLiveStore();
        visible = false;
        dataController.stopPolling();
        clearPendingStreamItems();
        if (messageFrame != null && typeof cancelAnimationFrame === "function") {
          cancelAnimationFrame(messageFrame);
          messageFrame = null;
        }
        if (historyLoadFrame != null && typeof cancelAnimationFrame === "function") {
          cancelAnimationFrame(historyLoadFrame);
          historyLoadFrame = null;
        }
        composerController?.onHidden?.();
        paneCloseOwnedMediaPreview();
        syncPresence();
        return;
      }
      visible = true;
      if (isMainHost && !id) return;
      if (capabilities.readReceipts) dataController.setPendingOpenRead(true);
      syncReceiptNotices();
      // 标签恢复可见：合并隐藏期间累积数据，1 帧内恢复展示，并精确还原非贴底阅读位置、在线租约与已读确认。
      const savedScrollTop = state.historyScrollTop;
      const restoreAnchor = state.savedAnchor || (!state.followMessages && scope && id ? getLiveThreadStore(scope, id)?.anchor || null : null);
      dataController.pullStateFromLiveStore();
      seedStreamPacerFromTurns(state.turns, streamKeyPrefix);
      composerController?.onVisible?.();
      doRenderMessages(state.pendingScrollKeep);
      const beforeTop = messagesEl.scrollTop;
      if (state.followMessages) {
        messagesEl.scrollTop = messagesEl.scrollHeight;
      } else {
        const anchorNode = restoreAnchor?.key ? state.renderedItems.get(restoreAnchor.key)?.node : null;
        if (anchorNode?.isConnected && anchorNode.getBoundingClientRect().height) {
          messagesEl.scrollTop += anchorNode.getBoundingClientRect().top - messagesEl.getBoundingClientRect().top - restoreAnchor.offset;
        } else if (savedScrollTop > 0) {
          messagesEl.scrollTop = savedScrollTop;
        }
      }
      state.savedAnchor = null;
      widthAnchor.noteProgrammaticScroll(messagesEl, beforeTop);
      state.historyScrollTop = messagesEl.scrollTop;
      updateScrollControl();
      syncPresence();
      syncTabState(true);
      if (opened && !dataController.isEnded() && !isMainHost) {
        void dataController.reloadThread().catch(() => {});
        dataController.schedulePoll();
        dataController.maybeCheckPendingCompaction();
      }
      if (capabilities.readReceipts && state.historyInitialized && !state.historyError
          && !state.transcriptChecking && !isPaneActiveThread() && state.thread?.hasUnreadTurn === true && id) {
        dataController.setPendingOpenRead(false);
        void markVisibleThreadRead(id, isMainHost ? { opened: true } : { opened: true, pane }).catch(() => {});
      }
    },
    dispose() {
      if (disposed) return;
      const id = currentThreadId();
      const scope = activeScope();
      // 必须在 disposed = true 之前落盘到 liveStore，否则 isScopeValid() 立即拦截导致最后滚动位置丢失。
      dataController.syncLiveStore();
      disposed = true;
      visible = false;
      lifecycleAbort.abort();
      dataController.dispose();
      clearPendingStreamItems();
      if (messageFrame != null && typeof cancelAnimationFrame === "function") {
        cancelAnimationFrame(messageFrame);
        messageFrame = null;
      }
      if (historyLoadFrame != null && typeof cancelAnimationFrame === "function") {
        cancelAnimationFrame(historyLoadFrame);
        historyLoadFrame = null;
      }
      releasePaneSidePresence(paneId);
      if (streamKeyPrefix) unregisterStreamPacerListener(paneId);
      clearStreamPacer(streamKeyPrefix);
      if (!isMainHost) unregisterActivityMap(state.renderedActivities);
      for (const activity of state.renderedActivities.values()) {
        for (const group of activity?.commandGroups?.values?.() || []) {
          group?.commandGroupState?.cancelTransition?.();
        }
      }
      for (const cached of state.renderedItems.values()) cached.node?.messageActionBinding?.dispose?.();
      for (const view of state.turnPlanNodes.values()) view?.resizeObserver?.disconnect?.();
      state.renderedItems.clear();
      state.renderedTurns.clear();
      state.renderedActivities.clear();
      state.turnPlanNodes.clear();
      composerController?.dispose?.();
      composerController = null;
      taskPlanScroll?.dispose?.();
      taskPlanScroll = null;
      resizeObserver?.disconnect?.();
      resizeObserver = null;
      widthAnchor?.dispose?.();
      widthAnchor = null;
      if (messagesEl) messagesEl.onscroll = null;
      if (scrollToBottomBtn) scrollToBottomBtn.onclick = null;
      paneCloseOwnedMediaPreview();
      if (isMainHost) unregisterMainConversationPane(pane);
      else unregisterConversationPane(pane);
      releaseOwnedLease({ prune: true });
      if (!attachedToHost) root.remove();
    }
  };

  if (isMainHost) {
    registerMainConversationPane(pane);
    syncHostMirrors();
  } else {
    registerConversationPane(pane);
    registerActivityMap(state.renderedActivities);
    registerStreamPacerListener(paneId, dirtyKeys => {
      if (!Array.isArray(dirtyKeys)) {
        if (!disposed) schedulePaneMessages();
        return;
      }
      const mine = dirtyKeys.filter(key => key.startsWith(streamKeyPrefix));
      if (mine.length) flushStreamingTickFor(buildRenderContext(), mine);
    });
  }

  if (capabilities.writable && capabilities.composer && typeof mountComposer === "function") {
    composerController = mountComposer(pane, capabilities);
    if (composerController?.refs && typeof composerController.refs === "object") {
      Object.assign(refs, composerController.refs);
    }
    if (composerController?.observeNodes && resizeObserver) {
      for (const node of composerController.observeNodes()) if (node) resizeObserver.observe(node);
    }
  }

  if (!attachedToHost && container) container.append(root);
  if (initialState && typeof initialState === "object" && initialThreadId) {
    state.thread = {
      id: initialThreadId,
      title: initialTitle || initialState.title || "",
      viewKind: paneMode,
      ...(typeof initialState.ephemeral === "boolean" ? { ephemeral: initialState.ephemeral } : {}),
      ...(typeof initialState.unread === "boolean" ? { hasUnreadTurn: initialState.unread } : {}),
      ...(initialState.running === true ? { status: { type: "active" } } : {})
    };
  }
  syncSubagentMetaBar();
  constructed = true;
  return pane;
}
