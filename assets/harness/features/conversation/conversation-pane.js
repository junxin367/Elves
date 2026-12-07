// 能力驱动的多实例会话面板工厂（SessionPanel / ConversationPane）：
// 生产统一用于主会话（main）、右侧标签页中的侧边会话（side）与只读子智能体（subagent）；
// 面板数据读取由 session-reader.js + session-model.js + history.js 共享历史页合并承载，
// 主会话与侧边输入区统一由 session-composer.js 按 capabilities 实例化承载；
// 只读子智能体在视图层与命令/API 层双重拒绝写操作。

import {
  clearScrollShrinkBuffer, createWidthScrollAnchor, decayScrollShrinkBufferOnUserScroll,
  getScrollShrinkBufferPx, noteScrollShrinkBaseline, settleScrollAfterContentChange, withStableMessageLayout
} from "../../markdown.js";
import { formatReasoningEffortLabel } from "../../display-labels.js";
import { sessionStatusPresentation } from "../../session-status.js";
import { button, element } from "../../ui/dom.js";
import { icon } from "../../ui/icons.js";
import { createStateBlock } from "../../ui/state-block.js";
import { getOpenOverlaySnapshot } from "../../core/overlay-coordinator.js";
import {
  getPaneDispatchErrors, registerConversationPane, registerMainConversationPane,
  setFocusedConversationPane, unregisterConversationPane, unregisterMainConversationPane
} from "../../core/pane-registry.js";
import { connected, pageLeaving, session } from "../../core/state.js";
import { randomId } from "../../core/util.js";
import { sendSyncSatisfied } from "../composer/send-state.js";
import { skillScopeKey } from "../composer/skill-catalog.js";
import { replaceAsyncQuestions, replaceBlockingRequests } from "../approval-state.js";
import { localFileReferenceActions } from "../local-files.js";
import { registerActivityMap, unregisterActivityMap } from "../messages/activity-state.js";
import { renderItem } from "../messages/items.js";
import { transcriptModelName } from "../messages/item-presentation.js";
import { abortMessageImageRefreshes, markdownRenderVersion } from "../messages/media-state.js";
import { resolvePendingFileReferencesInRoot } from "../messages/media.js";
import { markVisibleThreadRead } from "../messages/user-content.js";
import {
  reconcileSentMessageDisplays, sentMessageDisplayFor, withSentMessageDisplays
} from "../queue/sent-display.js";
import {
  antigravityThreadId, claudeThreadId, conversationBackend, privateInputScope, threadReadOnly
} from "../session/capabilities.js";
import { releasePaneSidePresence, syncPaneSidePresence } from "../session/side-panel.js";
import { sidebarAttentionState } from "../sidebar/list-state.js";
import { compactionLocked } from "./compaction.js";
import { visibleMessageAnchor } from "./history-state.js";
import { flushStreamingTickFor, renderMessages, scheduleStreamItemUpdateFor } from "./history-view.js";
import { cloneTurnsMap, getLiveThreadStore, pruneLiveThreadStores, removeLiveThreadStore } from "./live-store.js";
import { beginReceiptActivity, syncReceiptNotices } from "./receipt-context.js";
import {
  acquireSessionLease, createSessionLifecycleState, getSessionLeaseCount, getSessionLeaseOwners,
  getSessionSubscriberErrors, isSessionMissing, isSessionMissingChecking, isSessionReadOnlyByLifecycle,
  isVersionedQueueSnapshot, releaseSessionLease, resolveSessionBodyPlaceholder, stripLiveThreadFields
} from "./session-model.js";
import { createSessionDataController } from "./session-reader.js";
import {
  clearStreamPacer, flushStreamPacer, registerStreamPacerListener, seedStreamPacerFromTurns, unregisterStreamPacerListener
} from "./stream-pacer.js";
import { mountTaskPlanScroll } from "./task-plan-scroll.js";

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
    allowCreating: true,
    permissions: true,
    claudeUsage: true,
    composerScroll: true,
    queuedEdit: true,
    warmOnInput: true,
    escComputerUseStop: true,
    backgroundTasksIndicator: true,
    fullGoalControls: true,
    fullScheduledControls: true,
    floatingModelPopover: false,
    semanticIds: true,
    promptAriaLabel: "消息输入",
    promptPlaceholder: "给 Codex 发送消息，输入 / 选择命令或 Skill…",
    modelButtonInitialLabel: "正在读取模型…",
    ownershipDescription: "请先在那边关闭会话，才能在这里继续。",
    ownershipButtonVariant: "text"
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
    allowCreating: false,
    permissions: false,
    claudeUsage: false,
    composerScroll: false,
    queuedEdit: false,
    warmOnInput: false,
    escComputerUseStop: false,
    backgroundTasksIndicator: false,
    fullGoalControls: false,
    fullScheduledControls: false,
    floatingModelPopover: true,
    semanticIds: false,
    promptAriaLabel: "发送侧边消息",
    promptPlaceholder: "向侧边会话提问，Ctrl+Enter 发送，/ 使用技能或命令",
    modelButtonInitialLabel: "选择模型",
    ownershipDescription: "另一个 Codex 或终端当前正持有此会话的写入权限。",
    ownershipButtonVariant: "secondary"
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
    allowCreating: false,
    permissions: false,
    claudeUsage: false,
    composerScroll: false,
    queuedEdit: false,
    warmOnInput: false,
    escComputerUseStop: false,
    backgroundTasksIndicator: false,
    fullGoalControls: false,
    fullScheduledControls: false,
    floatingModelPopover: false,
    semanticIds: false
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
  registerAsMain = false
}) {
  // 架构硬不变量：右侧面板（fixedThread=true）一生绑定固定 threadId；
  // 主会话实例（mode="main", registerAsMain=true）作为注册中心唯一主面板，与侧边/子智能体共享同一套状态容器与事件管线。
  const initialThreadId = String(threadId || "").trim();
  const paneMode = mode === "main" ? "main" : mode === "side" ? "side" : "subagent";
  const registerMain = paneMode === "main" && registerAsMain === true;
  const capabilities = resolveSessionPanelCapabilities(paneMode, {
    ...(registerMain ? { semanticIds: true } : { semanticIds: false }),
    ...capabilityOverrides
  });
  const paneId = `${paneMode}-${randomId()}`;
  const streamKeyPrefix = `pane:${paneId}:`;
  const fixedOwnerScope = privateInputScope(session);
  const activeScope = () => (capabilities.fixedThread ? fixedOwnerScope : privateInputScope(session));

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

  // 用户确认 PC 右侧只读子智能体保留 36px 极简单行元信息条（实例图标、模型/思考深度、只读标识）；
  // 按用户要求（UI-001）去除标题区及元信息条的状态图标（原终态失败角标）；
  // 可写侧边会话名称和状态已由外层标签承载，不渲染冗余顶栏。
  let metaBar = null, backendIconSlot = null, modelSlot = null, readonlyBadge = null;
  if (!attachedToHost && capabilities.headerKind === "subagent-meta") {
    metaBar = element("div", "conversation-pane-meta");
    backendIconSlot = element("span", "thread-backend-icon");
    backendIconSlot.setAttribute("aria-hidden", "true");
    backendIconSlot.hidden = true;
    modelSlot = element("span", "related-session-model muted");
    modelSlot.hidden = true;
    readonlyBadge = element("span", "related-session-readonly-badge muted", "只读子智能体");
    metaBar.append(backendIconSlot, modelSlot, readonlyBadge);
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
    readonlyBadge,
    messagesShell,
    messages: messagesEl,
    scrollToBottom: scrollToBottomBtn
  };

  const state = {
    threadId: initialThreadId,
    bindingEpoch: 0,
    bindingToken: randomId(),
    creating: false,
    relatedView: null,
    thread: initialTitle && initialThreadId ? { id: initialThreadId, title: initialTitle, viewKind: paneMode } : null,
    turns: new Map(),
    transcriptEvents: new Map(),
    renderedItems: new Map(),
    renderedTurns: new Map(),
    renderedActivities: new Map(),
    turnPlanNodes: new Map(),
    turnVersions: new Map(),
    itemVersions: new Map(),
    turnFieldVersions: new Map(),
    partialItems: new Set(),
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
    readMarkVersion: 0,
    passiveReadPending: false,
    notifiedStatus: null,
    notifiedPassiveTurnId: undefined,
    notifiedPassiveStartedAtMs: null,
    notifiedTokenUsage: undefined,
    notifiedGoal: undefined,
    notifiedQueue: null,
    notifiedQueueEdits: null,
    notifiedQueueRevision: null,
    queueSnapshotVersion: null,
    retiredQueueEpochs: new Set(),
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
    return capabilities.fixedThread ? privateInputScope(session) === scope : true;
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
    getThreadId: () => currentThreadId(),
    getParentThreadId: () => parentThreadId || state.relatedView?.openedFromThreadId || state.relatedView?.parentThreadId || null
  });

  const markdownOptions = registerMain ? null : { fileActions: fileActionsFactory };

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
    const following = state.followMessages && !(callbacks.isComposerCollapsed?.() === true);
    const oldTop = messagesEl.scrollTop;
    const shrinkBaseline = following ? noteScrollShrinkBaseline(messagesEl) : null;
    let needsFullRender = false;
    const itemCtx = { mode: paneMode, threadId: currentThreadId(), streamKeyPrefix, markdownOptions };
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
    const hiddenByLayout = messagesEl.clientHeight === 0 && messagesEl.scrollHeight === 0;
    if (!hiddenByLayout) {
      let scrollMutated = false;
      if (following) scrollMutated = settleScrollAfterContentChange(messagesEl, shrinkBaseline, { follow: true, allowAbsorb: true });
      widthAnchor?.noteProgrammaticScroll?.(messagesEl, oldTop, { force: scrollMutated });
      state.historyScrollTop = messagesEl.scrollTop;
      updateScrollControl();
    }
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
        const effortLabel = formatReasoningEffortLabel(effort);
        // 用户要求（UI-004）：可见名称与无障碍/悬停文案统一称“思考深度”，不混用旧称“推理等级”。
        const description = `模型：${model}${name === model ? "" : `（${name}）`}`
          + `${effortLabel ? ` · 思考深度：${effortLabel}` : ""}`;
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
  }

  function updateScrollControl() {
    if (disposed || !messagesEl || !scrollToBottomBtn) return;
    const away = messagesEl.scrollHeight - messagesEl.scrollTop - messagesEl.clientHeight >= 100;
    scrollToBottomBtn.hidden = !currentThreadId() || !away;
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
    const loading = state.historyLoading && (capabilities.fixedThread || state.historyLoadingVersion === state.bindingEpoch);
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
    // 用户确认侧边完整同步审批、回复、后台任务等展示状态，不借正文未读表达待处理请求。
    const displayStatus = sessionStatusPresentation(effectiveThread);
    const unread = !missing && (typeof effectiveThread.hasUnreadTurn === "boolean"
      ? effectiveThread.hasUnreadTurn : attention === "unread");
    const title = typeof state.thread.title === "string" ? state.thread.title : undefined;
    const closed = state.thread.sideThreadClosed === true;
    // 用户要求侧边标签显示真实执行状态：沿用原生状态及等待判断，不把发送中、排队或待确认占位当成执行中。
    const running = connected && !pageLeaving && !closed && !missing
      && ["active", "inProgress", "running"].includes(type)
      && attention !== "waiting";
    const composerReady = capabilities.writable && composerController?.isComposerReady?.() === true;
    const scheduled = !missing && Number.isSafeInteger(state.thread.scheduledMessageRevision)
      ? {
        scheduledMessageSummary: state.thread.scheduledMessageSummary,
        scheduledMessageRevision: state.thread.scheduledMessageRevision
      } : {};
    // 用户要求命名和确认关闭同步外层标签；这些变化即使没有伴随运行/未读变化，也不能被去重丢弃。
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
    onBeforeApplyHistoryPage: callbacks.onBeforeApplyHistoryPage || null,
    onBeforeRenderHistoryPage: callbacks.onBeforeRenderHistoryPage || null,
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
    onEventApplied: callbacks.onEventApplied ? (event, params, detail) => callbacks.onEventApplied(event, params, detail, pane) : null,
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
    onThreadLoaded: latest => {
      composerController?.onThreadLoaded?.(latest);
      // 会话详情晚于历史/审批事件返回或从无 cwd 的 stub 补全时，主动补探消息区与审批区内挂起的待校验路径。
      if (typeof resolvePendingFileReferencesInRoot === "function") {
        if (messagesEl?.isConnected) resolvePendingFileReferencesInRoot(messagesEl, markdownOptions);
        if (refs.approvalArea?.isConnected) resolvePendingFileReferencesInRoot(refs.approvalArea, markdownOptions);
      }
    },
    onUpdateComposer: () => {
      composerController?.updateComposer?.();
      callbacks.onUpdateComposer?.();
    },
    onUpdateContextUsage: () => {
      composerController?.updateContextUsage?.();
      callbacks.onUpdateContextUsage?.();
    },
    onRenderGoalStatus: () => {
      composerController?.renderGoalStatus?.();
      callbacks.onRenderGoalStatus?.();
    },
    onRenderQueueArea: () => composerController?.renderQueueArea?.(),
    onQueueSnapshotApplied: detail => callbacks.onQueueSnapshotApplied?.(detail, pane) || null,
    onQueueRemovedReload: callbacks.onQueueRemovedReload ? () => callbacks.onQueueRemovedReload(pane) : null,
    onQueueReloadError: (error, prefix) => callbacks.onQueueReloadError?.(error, prefix, pane),
    onRequestsChanged: (event, params, detail) => {
      composerController?.onRequestsChanged?.(event, params, detail);
      callbacks.onRequestsChanged?.(event, params, detail, pane);
    },
    onAsyncQuestionsChanged: (params, detail) => {
      composerController?.onAsyncQuestionsChanged?.(params, detail);
      callbacks.onAsyncQuestionsChanged?.(params, detail, pane);
    },
    onScheduledMessagesChanged: params => {
      composerController?.onScheduledMessagesChanged?.(params);
      callbacks.onScheduledMessagesChanged?.(params, pane);
    },
    onMarkVisibleRead: explicitOpen => {
      const id = currentThreadId();
      if (!id) return;
      void markVisibleThreadRead(id, capabilities.fixedThread ? { opened: explicitOpen, pane } : { opened: explicitOpen }).catch(() => {});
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
      capabilities,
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
      turnPlanNodes: state.turnPlanNodes,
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
        ? withSentMessageDisplays([...state.turns.values()], id, { knownTurnIds: state.claudeOrder })
        : [...state.turns.values()],
      reconcileSentDisplays: () => {
        if (capabilities.writable && reconcileSentMessageDisplays(id, state.thread?.queuedMessages)) {
          if (callbacks.onReconcileSentDisplays) callbacks.onReconcileSentDisplays();
          else composerController?.renderQueueArea?.();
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

  function handleAnchoredCompaction(rawParams, { applied = false } = {}) {
    if (!isScopeValid()) return;
    dataController.handleAnchoredCompaction(rawParams, { applied });
    callbacks.onAnchoredCompaction?.(rawParams, { applied });
  }

  function handleConnectionChange(available) {
    const next = available === true;
    // sessionTools.updateContext() 会在主会话每次按键/updateComposer 时透传 setConnection；
    // 必须按连接态变更去重，避免主输入区打字反复触发右侧面板重读、重置轮询和全量输入区重算。
    if (disposed || next === lastConnectionAvailable) return;
    lastConnectionAvailable = next;
    syncTabState(true);
    syncPresence();
    if (next && visible && !dataController.isEnded() && capabilities.poll) {
      dataController.scheduleReload(120);
      dataController.schedulePoll();
      dataController.maybeCheckPendingCompaction();
    } else if (!next) {
      dataController.stopPolling();
    }
    composerController?.updateComposer?.();
  }

  function handleResync(rawParams = null) {
    if (!isScopeValid()) return;
    if (typeof callbacks.onBusResync === "function") {
      callbacks.onBusResync(rawParams, pane);
      return;
    }
    if (visible) dataController.scheduleReload(80);
    else state.pendingRenderDirty = true;
  }

  function handleReverted(packet = null) {
    if (!isScopeValid()) return;
    if (typeof callbacks.onReverted === "function" && callbacks.onReverted(packet, pane) === true) {
      return;
    }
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
    if (!hadMatchingThread && !disposed) {
      callbacks.onStateChange?.({
        threadId: id,
        running: false,
        unread: false,
        closed: true
      });
    }
  }

  function handleMarkdownRefresh(refreshContainer) {
    if (disposed) return;
    const runRefresh = () => {
      if (typeof refreshContainer === "function" && messagesEl?.isConnected) refreshContainer(messagesEl);
      for (const cached of state.renderedItems.values()) {
        if (cached.node?.isConnected) cached.markdownVersion = markdownRenderVersion;
      }
    };
    if (visible && messagesEl?.isConnected && messagesEl.clientHeight > 0) {
      withStableMessageLayout(messagesEl, runRefresh, {
        follow: state.followMessages && !(callbacks.isComposerCollapsed?.() === true),
        onScrollChange: (node, beforeTop, meta) => widthAnchor?.noteProgrammaticScroll?.(node, beforeTop, meta)
      });
      state.historyScrollTop = messagesEl.scrollTop;
      if (!state.followMessages) widthAnchor?.scheduleRefresh?.();
      updateScrollControl();
      schedulePaneHistoryLoad();
    } else {
      runRefresh();
    }
  }

  // 宽度锚点与滚轮、滚动条、ResizeObserver 生命周期
  widthAnchor = createWidthScrollAnchor({
    getRoot: () => messagesEl,
    isFollowing: () => state.followMessages && !(callbacks.isComposerCollapsed?.() === true),
    onAdjust: node => {
      state.historyScrollTop = node.scrollTop;
      updateScrollControl();
    }
  });

  // 用户要求流式输出期间手动滚动（尤其鼠标滚轮上滚）立即接管阅读位置，不再被自动拉回最新内容：
  // 将自动跟随重吸附阈值（24px，约 1 行正文高度，吸收向下回底平滑滚动期间新换 1 行的位移）
  // 与“回到底部”悬浮按钮显现阈值（100px）解耦，避免 1～99px 上滚或平滑滚轮首帧被误判贴底回拽。
  const FOLLOW_REENGAGE_THRESHOLD_PX = 24;
  const USER_SCROLL_UP_HOLD_MS = 250;
  let userScrollHoldUntil = 0;
  let lastTouchX = null;
  let lastTouchY = null;

  const nestedVerticalScrollCanConsume = (target, deltaY) => {
    if (!deltaY || !messagesEl) return false;
    for (let node = target instanceof Element ? target : target?.parentElement;
      node && node !== messagesEl; node = node.parentElement) {
      if (!(node.scrollHeight > node.clientHeight + 1)) continue;
      const style = typeof getComputedStyle === "function" ? getComputedStyle(node) : null;
      if (!style || !/auto|scroll/.test(style.overflowY || "")) continue;
      const canScrollInDir = deltaY < 0
        ? node.scrollTop > 0.5
        : node.scrollTop + node.clientHeight < node.scrollHeight - 0.5;
      if (canScrollInDir || style.overscrollBehaviorY === "contain" || style.overscrollBehaviorY === "none") {
        return true;
      }
    }
    return false;
  };

  const disengageFollowByUser = ({ holdUpward = true } = {}) => {
    state.followMessages = false;
    if (holdUpward) {
      userScrollHoldUntil = (typeof performance !== "undefined" ? performance.now() : Date.now()) + USER_SCROLL_UP_HOLD_MS;
    } else {
      userScrollHoldUntil = 0;
    }
    widthAnchor.onUserScroll();
    decayScrollShrinkBufferOnUserScroll(messagesEl);
    updateScrollControl();
  };

  const tryReengageFollowAtBottom = ({ extraTolerance = 0 } = {}) => {
    const collapsed = callbacks.isComposerCollapsed?.() === true;
    if (collapsed || state.followMessages || !(messagesEl?.clientHeight > 0)) return;
    const distanceFromBottom = messagesEl.scrollHeight - messagesEl.scrollTop - messagesEl.clientHeight;
    if (distanceFromBottom > FOLLOW_REENGAGE_THRESHOLD_PX + extraTolerance) return;
    state.followMessages = true;
    updateScrollControl();
    const id = currentThreadId();
    if (capabilities.readReceipts && visible && id && !isPaneActiveThread()) {
      if (callbacks.onReachedBottomRead) callbacks.onReachedBottomRead(id);
      else void markVisibleThreadRead(id, { pane }).catch(() => {});
    }
  };

  if (typeof messagesEl.addEventListener === "function") {
    messagesEl.addEventListener("wheel", event => {
      if (disposed || !visible || event.defaultPrevented || event.ctrlKey || event.metaKey) return;
      if (!Number.isFinite(event.deltaY) || !event.deltaY || Math.abs(event.deltaX) > Math.abs(event.deltaY)) return;
      if (messagesEl.scrollHeight <= messagesEl.clientHeight + 1) return;
      if (nestedVerticalScrollCanConsume(event.target, event.deltaY)) return;
      if (event.deltaY < 0) {
        // 在浏览器首帧平滑滚轮动画与异步 scroll 事件之前同步退出跟随并清除 80ms 程序滚动抑制窗口，
        // 彻底阻断下一帧流式吐字写入 scrollTop 取消用户平滑滚动并将页面拉回底部。
        disengageFollowByUser({ holdUpward: true });
      } else {
        userScrollHoldUntil = 0;
        tryReengageFollowAtBottom();
      }
    }, { passive: true, signal: lifecycleAbort.signal });

    messagesEl.addEventListener("pointerdown", event => {
      if (disposed || !visible || messagesEl.scrollHeight <= messagesEl.clientHeight + 1) return;
      // 点击或拖拽原生纵向滚动条轨道/滑块时立即解除自动跟随与抑制窗口，避免流式输出把滑块从鼠标下拉走；
      // 结合书写方向仅命中真正滚动条一侧（排除 scrollbar-gutter: stable both-edges 左侧对称留白槽）。
      const isRtl = typeof getComputedStyle === "function" && getComputedStyle(messagesEl).direction === "rtl";
      const onVerticalScrollbar = event.target === messagesEl
        && event.offsetY >= 0 && event.offsetY < messagesEl.clientHeight
        && (isRtl ? event.offsetX < 0 : event.offsetX >= messagesEl.clientWidth);
      if (onVerticalScrollbar) {
        disengageFollowByUser({ holdUpward: false });
      }
    }, { passive: true, signal: lifecycleAbort.signal });

    messagesEl.addEventListener("touchstart", event => {
      if (event.touches?.length === 1) {
        lastTouchX = event.touches[0].clientX;
        lastTouchY = event.touches[0].clientY;
      } else {
        lastTouchX = null;
        lastTouchY = null;
      }
    }, { passive: true, signal: lifecycleAbort.signal });

    messagesEl.addEventListener("touchmove", event => {
      if (disposed || !visible || event.touches?.length !== 1 || lastTouchY == null || lastTouchX == null) return;
      const nextX = event.touches[0].clientX;
      const nextY = event.touches[0].clientY;
      const dx = nextX - lastTouchX;
      const dy = nextY - lastTouchY;
      if (Math.abs(dx) < 2 && Math.abs(dy) < 2) return;
      lastTouchX = nextX;
      lastTouchY = nextY;
      // 过滤横向主手势，防止移动端横滑代码块/表格伴随轻微纵向抖动时误退会话贴底跟随。
      if (Math.abs(dx) > Math.abs(dy)) return;
      if (messagesEl.scrollHeight <= messagesEl.clientHeight + 1) return;
      // 手指向下划动（dy > 0）对应向上翻阅历史消息，立即退出贴底跟随；向上划动（dy < 0）在已处底部时恢复跟随。
      if (dy > 0) {
        if (!nestedVerticalScrollCanConsume(event.target, -1)) disengageFollowByUser({ holdUpward: true });
      } else if (dy < 0 && !nestedVerticalScrollCanConsume(event.target, 1)) {
        userScrollHoldUntil = 0;
        tryReengageFollowAtBottom();
      }
    }, { passive: true, signal: lifecycleAbort.signal });

    const clearTouchTracking = () => { lastTouchX = null; lastTouchY = null; };
    messagesEl.addEventListener("touchend", clearTouchTracking, { passive: true, signal: lifecycleAbort.signal });
    messagesEl.addEventListener("touchcancel", clearTouchTracking, { passive: true, signal: lifecycleAbort.signal });

    messagesEl.addEventListener("keydown", event => {
      if (disposed || !visible || event.defaultPrevented) return;
      if (event.target instanceof Element && event.target.closest("input, textarea, select, [contenteditable]")) return;
      if (messagesEl.scrollHeight <= messagesEl.clientHeight + 1) return;
      if (event.key === "ArrowUp" || event.key === "PageUp" || event.key === "Home"
          || (event.key === " " && event.shiftKey)) {
        disengageFollowByUser({ holdUpward: true });
      } else if (event.key === "ArrowDown" || event.key === "PageDown" || event.key === "End"
          || (event.key === " " && !event.shiftKey)) {
        userScrollHoldUntil = 0;
        tryReengageFollowAtBottom();
      }
    }, { passive: true, signal: lifecycleAbort.signal });
  }

  messagesEl.onscroll = () => {
    if (disposed || !visible || (messagesEl.clientHeight === 0 && messagesEl.scrollHeight === 0)) return;
    // 宽度变化触发的锚点回补会引发一次程序滚动事件；跳过本次判底与加载更早历史，避免误改 followMessages 或误触发已读。
    if (widthAnchor.consumeProgrammaticScroll(messagesEl)) {
      state.historyScrollTop = messagesEl.scrollTop;
      updateScrollControl();
      return;
    }
    const wasFollowing = state.followMessages;
    const maxScrollTop = Math.max(0, messagesEl.scrollHeight - messagesEl.clientHeight);
    // 将比较基准钳制到合法滚动区间 [0, maxScrollTop]，防止 macOS/iOS 底部弹性越界回弹被误判为 scrollingUp 退出跟随。
    const prevClamped = Math.max(0, Math.min(maxScrollTop, state.historyScrollTop));
    const nextTop = messagesEl.scrollTop;
    const nextClamped = Math.max(0, Math.min(maxScrollTop, nextTop));
    const scrollingUp = nextClamped < prevClamped - 0.5;
    const scrollingDown = nextClamped > prevClamped + 0.5;
    if (scrollingUp) decayScrollShrinkBufferOnUserScroll(messagesEl);
    state.historyScrollTop = nextClamped;
    const collapsed = callbacks.isComposerCollapsed?.() === true;
    const distanceFromBottom = Math.max(0, maxScrollTop - nextClamped);
    const now = typeof performance !== "undefined" ? performance.now() : Date.now();
    // 方向感知贴底判定：任意上滚立即退出跟随；退出后仅当用户主动下滚回到真实底部（<= 24px）且不在刚触发的上滚保护期内才恢复自动跟随。
    if (scrollingUp) {
      state.followMessages = false;
    } else if (collapsed) {
      if (scrollingDown && now >= userScrollHoldUntil && distanceFromBottom <= FOLLOW_REENGAGE_THRESHOLD_PX
          && typeof callbacks.onExpandComposerAtBottom === "function") {
        // 移动端松手惯性滑到底部时已确认到达底边阈值；展开输入区同步增加 --composer-toolbar-gap(6px) 时
        // 不应因额外 6px 视口缩窄反推回非跟随，直接恢复贴底跟随并由本次 onscroll 尾部统一上报一次已读。
        callbacks.onExpandComposerAtBottom();
        state.followMessages = !(callbacks.isComposerCollapsed?.() === true);
      } else {
        state.followMessages = false;
      }
    } else if (wasFollowing) {
      state.followMessages = distanceFromBottom <= FOLLOW_REENGAGE_THRESHOLD_PX;
    } else if (scrollingDown && now >= userScrollHoldUntil && distanceFromBottom <= FOLLOW_REENGAGE_THRESHOLD_PX) {
      state.followMessages = true;
    }
    widthAnchor.onUserScroll();
    updateScrollControl();
    schedulePaneHistoryLoad(scrollingUp);
    callbacks.onUserScroll?.();
    const id = currentThreadId();
    if (!wasFollowing && state.followMessages && capabilities.readReceipts && visible && id && !isPaneActiveThread()) {
      if (callbacks.onReachedBottomRead) callbacks.onReachedBottomRead(id);
      else void markVisibleThreadRead(id, { pane }).catch(() => {});
    }
  };

  if (scrollToBottomBtn) {
    scrollToBottomBtn.onclick = () => {
      if (disposed) return;
      callbacks.onBeforeScrollToBottom?.();
      userScrollHoldUntil = 0;
      state.followMessages = true;
      clearScrollShrinkBuffer(messagesEl);
      widthAnchor.invalidate();
      const beforeTop = messagesEl.scrollTop;
      messagesEl.scrollTop = messagesEl.scrollHeight;
      widthAnchor.noteProgrammaticScroll(messagesEl, beforeTop);
      state.historyScrollTop = messagesEl.scrollTop;
      updateScrollControl();
      const id = currentThreadId();
      if (capabilities.readReceipts && visible && id && !isPaneActiveThread()) {
        if (callbacks.onReachedBottomRead) callbacks.onReachedBottomRead(id);
        else void markVisibleThreadRead(id, { pane }).catch(() => {});
      }
    };
  }

  taskPlanScroll = mountTaskPlanScroll(messagesEl, {
    getScope: () => JSON.stringify([activeScope(), currentThreadId(), capabilities.fixedThread ? paneId : state.bindingEpoch]),
    onConversationScroll: (delta, meta) => {
      if (delta < 0) {
        disengageFollowByUser({ holdUpward: true });
      } else if (delta > 0 || meta?.atBottomDown) {
        userScrollHoldUntil = 0;
      }
      const forwardDelta = delta || (meta?.atBottomDown ? (meta.remaining || 0) : 0);
      if (forwardDelta && callbacks.onScrollConversation) {
        callbacks.onScrollConversation(forwardDelta);
      } else if (delta) {
        messagesEl.scrollTop += delta;
      }
      if (meta?.atBottomDown) tryReengageFollowAtBottom();
    }
  });

  let lastObservedClientHeight = 0;
  if (typeof ResizeObserver === "function") {
    resizeObserver = new ResizeObserver(() => {
      // 主导航切页设置 workspace.hidden = true 时 pane.visible 仍为 true，但容器尺寸退化为 0x0；
      // 必须跳过隐藏布局回调，防止清零既有收缩缓冲或把 historyScrollTop 覆写为 0。
      if (disposed || !visible || !messagesEl?.isConnected || !(messagesEl.clientHeight > 0)) return;
      callbacks.onResize?.();
      // 窗口拉伸等被动宽度变化由 widthAnchor 保持原阅读正文；仅高度变化（如编辑框增高）时维持原贴底行为。
      const widthAdjusted = widthAnchor.handleResize();
      if (!widthAdjusted) {
        const prevHistoryTop = state.historyScrollTop;
        const prevBuffer = getScrollShrinkBufferPx(messagesEl);
        const nextClientHeight = messagesEl.clientHeight || 0;
        // 视口仅增高（如输入区缩回、审批卡收起）时，贴底态旧收缩缓冲不再需要且立即清零，避免底部留白随视口上移；
        // 其他情况仍按衰减清理已不再溢出的幽灵缓冲。
        if (state.followMessages && prevBuffer > 0 && lastObservedClientHeight > 0 && nextClientHeight > lastObservedClientHeight + 0.5) {
          clearScrollShrinkBuffer(messagesEl);
        } else {
          decayScrollShrinkBufferOnUserScroll(messagesEl);
        }
        const bufferChanged = getScrollShrinkBufferPx(messagesEl) !== prevBuffer;
        const maxScrollTop = Math.max(0, messagesEl.scrollHeight - nextClientHeight);
        const clampedToBottomBeforeCallback = Number.isFinite(prevHistoryTop)
          && messagesEl.scrollTop < prevHistoryTop - 0.5
          && Math.abs(messagesEl.scrollTop - maxScrollTop) <= 1;
        if (state.followMessages && !(callbacks.isComposerCollapsed?.() === true)) {
          const beforeTop = messagesEl.scrollTop;
          if (maxScrollTop - beforeTop >= 0.5 || bufferChanged || clampedToBottomBeforeCallback) {
            messagesEl.scrollTop = messagesEl.scrollHeight;
          }
          // 浏览器在 ResizeObserver 回调前可能已同步 clamp scrollTop 到新底部并排队异步 scroll 事件；
          // 此时 beforeTop 已等于新底部，必须按 clamp/缓冲变化强制武装抑制窗口，避免误判为用户上滑。
          widthAnchor.noteProgrammaticScroll(messagesEl, beforeTop, { force: clampedToBottomBeforeCallback || bufferChanged });
          state.historyScrollTop = messagesEl.scrollTop;
        } else if (bufferChanged) {
          widthAnchor.noteProgrammaticScroll(messagesEl, messagesEl.scrollTop, { force: true });
          state.historyScrollTop = messagesEl.scrollTop;
        }
      }
      if (messagesEl.clientHeight > 0) lastObservedClientHeight = messagesEl.clientHeight;
      composerController?.onResize?.();
      updateScrollControl();
      schedulePaneHistoryLoad();
    });
    resizeObserver.observe(messagesEl);
    for (const extraNode of callbacks.observeExtraNodes?.() || []) {
      if (extraNode) resizeObserver.observe(extraNode);
    }
  }

  root.addEventListener("pointerdown", () => {
    if (!disposed) setFocusedConversationPane(pane);
  }, { capture: true, signal: lifecycleAbort.signal });
  root.addEventListener("focusin", () => {
    if (!disposed) setFocusedConversationPane(pane);
  }, { capture: true, signal: lifecycleAbort.signal });

  // ---- 主会话面板动态绑定与状态操作（固定线程面板拒绝 rebind） ----

  function clearRenderedDomState() {
    for (const activity of state.renderedActivities.values()) {
      for (const group of activity?.commandGroups?.values?.() || []) {
        group?.commandGroupState?.cancelTransition?.();
      }
    }
    for (const entry of state.renderedItems.values()) entry.node?.messageActionBinding?.dispose?.();
    state.renderedItems.clear();
    state.renderedTurns.clear();
    state.renderedActivities.clear();
  }

  function resetPaneTransientFields({ clearVersions = true } = {}) {
    clearPendingStreamItems();
    clearScrollShrinkBuffer(messagesEl);
    userScrollHoldUntil = 0;
    lastTouchX = null;
    lastTouchY = null;
    lastObservedClientHeight = messagesEl?.isConnected && messagesEl.clientHeight > 0 ? messagesEl.clientHeight : 0;
    if (messageFrame != null && typeof cancelAnimationFrame === "function") {
      cancelAnimationFrame(messageFrame);
      messageFrame = null;
    }
    if (historyLoadFrame != null && typeof cancelAnimationFrame === "function") {
      cancelAnimationFrame(historyLoadFrame);
      historyLoadFrame = null;
    }
    historyLoadVisibleItems = false;
    state.pendingScrollKeep = true;
    state.pendingRenderDirty = false;
    state.savedAnchor = null;
    state.followMessages = true;
    state.historyScrollTop = 0;
    state.historyLoading = false;
    state.historyLoadingOlder = false;
    state.historyLoadingTurnId = null;
    state.historyLoadingVersion = -1;
    state.historyAutoFailed = false;
    state.latestHistoryReadFailed = false;
    state.threadReadFailed = false;
    if (clearVersions) {
      state.turnVersions.clear();
      state.itemVersions.clear();
      state.turnFieldVersions.clear();
      state.partialItems.clear();
      state.sessionPlan = null;
      state.claudeOrder = null;
      state.claudeOrderVersion = 0;
      state.historyCursor = null;
      state.knownTurnCount = null;
      state.sideHistoryVersion = null;
      state.notifiedStatus = null;
      state.notifiedPassiveTurnId = undefined;
      state.notifiedPassiveStartedAtMs = null;
      state.notifiedTokenUsage = undefined;
      state.notifiedGoal = undefined;
      state.notifiedQueue = null;
      state.notifiedQueueEdits = null;
      state.notifiedQueueRevision = null;
      state.queueSnapshotVersion = null;
      if (state.retiredQueueEpochs instanceof Set) state.retiredQueueEpochs.clear();
      else state.retiredQueueEpochs = new Set();
      state.notifiedQuestions = null;
      state.notifiedFastMode = undefined;
      state.passiveReadPending = false;
    }
  }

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
    state.bindingEpoch += 1;
    state.bindingToken = randomId();
    state.threadId = nextThreadId;
    state.creating = creating === true;
    state.thread = initialThread ?? null;
    state.relatedView = relatedView ?? null;
    state.threadReadVersion += 1;
    if (resetView) {
      clearStreamPacer(streamKeyPrefix);
      clearRenderedDomState();
      state.turns = new Map();
      state.transcriptEvents.clear();
      resetPaneTransientFields({ clearVersions: true });
      dataController.dispatchLifecycle({
        type: "REBIND",
        threadId: nextThreadId,
        ephemeral: initialThread?.ephemeral
      });
    } else {
      resetPaneTransientFields({ clearVersions: false });
    }
    root.dataset.threadId = nextThreadId;
    root.dataset.bindingEpoch = String(state.bindingEpoch);
    const nextScope = activeScope();
    if (nextThreadId && nextScope) acquireOwnedLease(nextScope, nextThreadId);
    if (released.lease && released.lease.threadId !== nextThreadId && released.remaining === 0) {
      pruneLiveThreadStores(released.lease.scope, nextThreadId || null);
    }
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
    composerController?.onRebind?.();
    return { bindingEpoch: state.bindingEpoch, bindingToken: state.bindingToken };
  }

  function clearBinding({ keepVersion = false, resetToken = false } = {}) {
    if (disposed || capabilities.fixedThread) return null;
    const released = releaseOwnedLease();
    dataController.rebindThread("");
    clearStreamPacer(streamKeyPrefix);
    clearRenderedDomState();
    if (!keepVersion) state.bindingEpoch += 1;
    if (resetToken) state.bindingToken = randomId();
    state.threadId = "";
    state.creating = false;
    state.thread = null;
    state.relatedView = null;
    state.turns = new Map();
    state.transcriptEvents.clear();
    state.threadReadVersion += 1;
    resetPaneTransientFields({ clearVersions: true });
    dataController.dispatchLifecycle({ type: "REBIND", threadId: "" });
    root.dataset.threadId = "";
    root.dataset.bindingEpoch = String(state.bindingEpoch);
    if (released.lease && released.remaining === 0) pruneLiveThreadStores(released.lease.scope);
    composerController?.onRebind?.();
    return { bindingEpoch: state.bindingEpoch, bindingToken: state.bindingToken, threadId: "" };
  }

  function setThread(nextThread) {
    if (disposed) return nextThread;
    state.thread = nextThread ?? null;
    if (state.thread && state.thread.id === currentThreadId()) {
      dataController.dispatchLifecycle({ type: "THREAD_LOADED", thread: state.thread });
      if (typeof resolvePendingFileReferencesInRoot === "function") {
        if (messagesEl?.isConnected) resolvePendingFileReferencesInRoot(messagesEl, markdownOptions);
        if (refs.approvalArea?.isConnected) resolvePendingFileReferencesInRoot(refs.approvalArea, markdownOptions);
      }
    }
    return state.thread;
  }

  function setTurns(nextTurns) {
    if (disposed) return nextTurns;
    state.turns = nextTurns instanceof Map ? nextTurns : new Map();
    return state.turns;
  }

  function setFollowMessages(value) {
    if (disposed) return state.followMessages;
    state.followMessages = value !== false;
    if (state.followMessages) userScrollHoldUntil = 0;
    return state.followMessages;
  }

  function setHistoryScrollTop(value) {
    if (disposed) return state.historyScrollTop;
    state.historyScrollTop = Number.isFinite(value) ? value : 0;
    return state.historyScrollTop;
  }

  function setSessionPlan(plan, { version = null } = {}) {
    if (disposed) return state.sessionPlan;
    state.sessionPlan = plan ?? null;
    if (Number.isFinite(version)) state.turnFieldVersions.set("$session:plan", version);
    return state.sessionPlan;
  }

  function setClaudeOrder(order, version = state.messageVersion) {
    if (disposed) return state.claudeOrder;
    state.claudeOrder = Array.isArray(order) ? [...order] : null;
    state.claudeOrderVersion = Number.isFinite(version) ? version : state.messageVersion;
    return state.claudeOrder;
  }

  function bumpMessageVersion() {
    if (disposed) return state.messageVersion;
    state.messageVersion += 1;
    return state.messageVersion;
  }

  function setThreadReadState({ version, bumpVersion = false, failed } = {}) {
    if (disposed) return;
    if (bumpVersion) state.threadReadVersion += 1;
    else if (Number.isFinite(version)) state.threadReadVersion = version;
    if (typeof failed === "boolean") state.threadReadFailed = failed;
  }

  function resetTranscriptState() {
    if (disposed) return;
    dataController.abortReads("重置正文视图");
    clearStreamPacer(streamKeyPrefix);
    clearRenderedDomState();
    resetPaneTransientFields({ clearVersions: false });
    state.itemVersions.clear();
    state.turnVersions.clear();
    state.turnFieldVersions.clear();
    state.partialItems.clear();
    state.sessionPlan = null;
    state.claudeOrderVersion = 0;
    state.lifecycle = {
      ...state.lifecycle,
      historyFetch: { ...state.lifecycle.historyFetch, status: "idle", error: "" },
      freshness: state.lifecycle.freshness === "stale" ? "unknown" : state.lifecycle.freshness
    };
  }

  function setHistoryState({
    initialized,
    checking,
    error,
    cursor,
    loading,
    loadingOlder,
    loadingTurnId,
    loadingVersion,
    autoFailed,
    latestReadFailed
  } = {}) {
    if (disposed) return;
    const blockedByEnded = state.lifecycle.availability === "missing" || state.lifecycle.availability === "closed";
    if (initialized === true) {
      dataController.dispatchLifecycle({ type: "HISTORY_LOADED", latestPage: checking === false });
    } else if (initialized === false && !blockedByEnded) {
      state.lifecycle = {
        ...state.lifecycle,
        historyFetch: { ...state.lifecycle.historyFetch, initialized: false }
      };
    }
    if (checking === true) {
      dataController.dispatchLifecycle({ type: "MARK_STALE" });
    } else if (checking === false && !blockedByEnded && initialized !== false && state.lifecycle.historyFetch.initialized) {
      state.lifecycle = { ...state.lifecycle, freshness: "fresh" };
    }
    if (typeof error === "string" && !blockedByEnded) {
      state.lifecycle = {
        ...state.lifecycle,
        historyFetch: { ...state.lifecycle.historyFetch, error }
      };
    }
    if (cursor !== undefined) state.historyCursor = cursor ?? null;
    if (typeof loading === "boolean") state.historyLoading = loading;
    if (typeof loadingOlder === "boolean") state.historyLoadingOlder = loadingOlder;
    if (loadingTurnId !== undefined) state.historyLoadingTurnId = loadingTurnId ?? null;
    if (Number.isFinite(loadingVersion)) state.historyLoadingVersion = loadingVersion;
    if (typeof autoFailed === "boolean") state.historyAutoFailed = autoFailed;
    if (typeof latestReadFailed === "boolean") state.latestHistoryReadFailed = latestReadFailed;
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
    liveStore = null,
    historyCursor = null,
    knownTurnCount = null,
    sideHistoryVersion = null,
    followMessages = true,
    scrollTop = 0,
    syncState = "stale"
  } = {}) {
    if (disposed) return;
    if (nextTurns instanceof Map) state.turns = cloneTurnsMap(nextTurns);
    if (nextThread !== undefined) state.thread = nextThread;
    state.claudeOrder = Array.isArray(claudeOrder) ? [...claudeOrder] : null;
    if (sessionPlan !== undefined) state.sessionPlan = sessionPlan;
    state.partialItems.clear();
    if (partialItems) {
      for (const key of partialItems) state.partialItems.add(key);
    }
    if (touchedTurns?.size || touchedItems?.size || touchedFields?.size) {
      const nextVer = ++state.messageVersion;
      for (const id of touchedTurns || []) state.turnVersions.set(id, nextVer);
      for (const key of touchedItems || []) state.itemVersions.set(key, nextVer);
      for (const key of touchedFields || []) {
        state.turnFieldVersions.set(key, nextVer);
        if (key === "$session:claudeOrder") state.claudeOrderVersion = nextVer;
      }
    }
    if (liveStore) {
      dataController.syncLiveWatermark(liveStore);
      state.queueSnapshotVersion = liveStore.queueSnapshotVersion ? { ...liveStore.queueSnapshotVersion } : null;
      state.notifiedQueueRevision = state.queueSnapshotVersion?.queueRevision ?? null;
      state.retiredQueueEpochs = new Set(liveStore.retiredQueueEpochs || []);
    } else if (isVersionedQueueSnapshot(state.thread)) {
      state.queueSnapshotVersion = {
        queueEpoch: state.thread.queueEpoch,
        queueRevision: state.thread.queueRevision
      };
      state.notifiedQueueRevision = state.thread.queueRevision;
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
  }

  // ---- 统一单源面板写动作（全部经面板写入 state.thread/版本号并同步 liveStore，禁止绕过只读视图原地改写） ----

  function patchThread(patch, { threadId = null, syncLive = true, broadcast = true } = {}) {
    if (disposed || !patch || typeof patch !== "object") return false;
    const targetId = threadId || currentThreadId();
    if (!targetId || !state.thread || state.thread.id !== targetId) return false;
    state.thread = { ...state.thread, ...patch };
    if (syncLive) dataController.mirrorThreadMetaToLiveStore(patch, { broadcast });
    return true;
  }

  function removeQueuedEditFromState(editId, { threadId = null, broadcast = true } = {}) {
    if (disposed || !editId) return false;
    const targetId = threadId || currentThreadId();
    if (!targetId || currentThreadId() !== targetId) return false;
    let changed = false;
    let nextEdits = null;
    if (state.thread?.id === targetId) {
      nextEdits = (state.thread.queuedEdits || []).filter(value => value?.editId !== editId);
      state.thread = { ...state.thread, queuedEdits: nextEdits };
      changed = true;
    }
    if (Array.isArray(state.notifiedQueueEdits)) {
      state.notifiedQueueEdits = state.notifiedQueueEdits.filter(value => value?.editId !== editId);
      changed = true;
    }
    if (changed) {
      state.queueVersion += 1;
      if (nextEdits) dataController.mirrorThreadMetaToLiveStore({ queuedEdits: nextEdits }, { broadcast });
    }
    return changed;
  }

  function applyGoalUpdate(goal, {
    threadId = null,
    expectedVersion = null,
    matchBaseline = null,
    render = true,
    broadcast = true
  } = {}) {
    if (disposed) return false;
    const targetId = threadId || currentThreadId();
    if (!targetId || currentThreadId() !== targetId || state.thread?.id !== targetId) return false;
    if (expectedVersion !== null && expectedVersion !== state.goalVersion) return false;
    if (typeof matchBaseline === "function" && !matchBaseline(state.thread.goal)) return false;
    state.notifiedGoal = goal;
    state.goalVersion += 1;
    state.thread = { ...state.thread, goal };
    dataController.mirrorThreadMetaToLiveStore({ goal }, { broadcast });
    syncTabState();
    if (render && visible) composerController?.renderGoalStatus?.();
    return true;
  }

  function applyRequestsSnapshot(blockingState, {
    threadId = null,
    syncAsyncQuestions = false,
    bumpQuestionVersion = false,
    syncLive = true
  } = {}) {
    if (disposed || !blockingState || !Array.isArray(blockingState.requests)) return false;
    const targetId = threadId || currentThreadId();
    if (!targetId || currentThreadId() !== targetId || state.thread?.id !== targetId
        || state.threadMissing || state.threadMissingChecking) return false;
    const nextThread = { ...state.thread };
    replaceBlockingRequests(nextThread, blockingState.requests);
    const metaPatch = { requests: nextThread.requests };
    if (blockingState.includesAsyncQuestions) {
      replaceAsyncQuestions(nextThread, blockingState.requests);
      metaPatch.requests = nextThread.requests;
      // 完整请求快照已确认全部处理后撤销旧 waiting，避免蓝点等待另一条状态事件才消失。
      if (!nextThread.requests.length && nextThread.priority?.attentionState === "waiting") {
        nextThread.priority = {
          ...nextThread.priority,
          attentionState: nextThread.priority.active === true ? "active" : nextThread.hasUnreadTurn ? "unread" : "idle"
        };
        metaPatch.priority = nextThread.priority;
      }
    }
    state.thread = nextThread;
    if (syncAsyncQuestions && bumpQuestionVersion) {
      state.notifiedQuestions = nextThread.requests.filter(request => request.method === "remote/requestUserInputAsync");
      state.questionVersion += 1;
    }
    if (syncLive) dataController.mirrorThreadMetaToLiveStore(metaPatch, { broadcast: false });
    syncTabState();
    return true;
  }

  function applyAsyncQuestionResolved(requestId, { threadId = null, syncLive = true, broadcast = false } = {}) {
    if (disposed || requestId == null) return false;
    const targetId = threadId || currentThreadId();
    if (!targetId || currentThreadId() !== targetId) return false;
    const sourceRequests = state.thread?.id === targetId ? state.thread.requests : state.notifiedQuestions;
    const nextAsync = Array.isArray(sourceRequests)
      ? sourceRequests.filter(request => request?.method === "remote/requestUserInputAsync" && request.id !== requestId)
      : null;
    state.questionVersion += 1;
    state.notifiedQuestions = nextAsync;
    if (state.thread?.id === targetId) {
      const nextThread = { ...state.thread };
      replaceAsyncQuestions(nextThread, nextAsync || []);
      const metaPatch = { requests: nextThread.requests };
      if (!nextThread.requests.length && nextThread.priority?.attentionState === "waiting") {
        nextThread.priority = {
          ...nextThread.priority,
          attentionState: nextThread.priority.active === true ? "active" : nextThread.hasUnreadTurn ? "unread" : "idle"
        };
        metaPatch.priority = nextThread.priority;
      }
      state.thread = nextThread;
      if (syncLive) dataController.mirrorThreadMetaToLiveStore(metaPatch, { broadcast });
      syncTabState();
    }
    return true;
  }

  function applyPermissionMode(mode, revision = 0, { threadId = null, broadcast = true } = {}) {
    if (disposed || typeof mode !== "string" || !mode) return false;
    const targetId = threadId || currentThreadId();
    if (!targetId || state.thread?.id !== targetId) return false;
    const currentRevision = Number.isSafeInteger(state.thread.permissionRevision) ? state.thread.permissionRevision : 0;
    if (state.thread.permissionMode === mode && currentRevision >= revision) return false;
    const nextPatch = { permissionMode: mode, permissionRevision: revision };
    state.thread = {
      ...state.thread,
      ...nextPatch
    };
    dataController.mirrorThreadMetaToLiveStore(nextPatch, { broadcast });
    return true;
  }

  function applyFastMode(enabled, { threadId = null, bumpVersion = true, broadcast = true } = {}) {
    if (disposed) return false;
    const targetId = threadId || currentThreadId();
    const matchesCurrent = !threadId || currentThreadId() === targetId;
    if (bumpVersion && matchesCurrent) {
      state.fastModeVersion += 1;
      if (typeof enabled === "boolean") state.notifiedFastMode = enabled;
    }
    if (typeof enabled === "boolean" && targetId && state.thread?.id === targetId) {
      if (state.thread.fastMode !== enabled) {
        state.thread = { ...state.thread, fastMode: enabled };
        dataController.mirrorThreadMetaToLiveStore({ fastMode: enabled }, { broadcast });
      }
      return true;
    }
    return bumpVersion && matchesCurrent;
  }

  function applyCompaction(normalizedCompaction, { threadId = null } = {}) {
    if (disposed || !normalizedCompaction) return false;
    const targetId = threadId || currentThreadId();
    if (!targetId || state.thread?.id !== targetId) return false;
    state.thread = { ...state.thread, compaction: normalizedCompaction };
    dataController.mirrorThreadMetaToLiveStore({ compaction: normalizedCompaction }, { broadcast: false });
    return true;
  }

  function applyScheduledMessagesSummary(summary, revision, { threadId = null, broadcast = true } = {}) {
    if (disposed || !Number.isSafeInteger(revision)) return false;
    const targetId = threadId || currentThreadId();
    if (!targetId || state.thread?.id !== targetId) return false;
    if (revision < (state.thread.scheduledMessageRevision ?? -1)) return false;
    const nextPatch = {
      scheduledMessageSummary: summary,
      scheduledMessageRevision: revision
    };
    state.thread = {
      ...state.thread,
      ...nextPatch
    };
    dataController.mirrorThreadMetaToLiveStore(nextPatch, { broadcast });
    syncTabState(true);
    return true;
  }

  function applySessionMetrics(metrics, { threadId = null } = {}) {
    if (disposed || !metrics) return false;
    const targetId = threadId || currentThreadId();
    if (!targetId || state.thread?.id !== targetId) return false;
    state.thread = { ...state.thread, sessionMetrics: metrics };
    dataController.mirrorThreadMetaToLiveStore({ sessionMetrics: metrics }, { broadcast: false });
    return true;
  }

  function markThreadReadLocally({ threadId = null, expectedMessageVersion = null, broadcast = true } = {}) {
    if (disposed) return false;
    const targetId = threadId || currentThreadId();
    if (!targetId || currentThreadId() !== targetId || state.thread?.id !== targetId) return false;
    if (expectedMessageVersion !== null && expectedMessageVersion !== state.messageVersion) return false;
    const hadUnread = state.thread.hasUnreadTurn === true;
    state.readMarkVersion += 1;
    state.thread = { ...state.thread, hasUnreadTurn: false };
    dataController.mirrorThreadMetaToLiveStore({ hasUnreadTurn: false }, { broadcast });
    syncTabState(true);
    return hadUnread;
  }

  function resetNotifiedSnapshots({ bumpQueueVersion = false, clearQueueTracking = false } = {}) {
    if (disposed) return;
    state.notifiedTokenUsage = undefined;
    state.notifiedGoal = undefined;
    state.notifiedQuestions = null;
    if (clearQueueTracking) {
      state.notifiedStatus = null;
      state.notifiedPassiveTurnId = undefined;
      state.notifiedPassiveStartedAtMs = null;
      state.notifiedQueue = null;
      state.notifiedQueueEdits = null;
      state.notifiedQueueRevision = null;
      state.queueSnapshotVersion = null;
      state.passiveReadPending = false;
      if (state.retiredQueueEpochs instanceof Set) state.retiredQueueEpochs.clear();
      else state.retiredQueueEpochs = new Set();
    }
    if (bumpQueueVersion) state.queueVersion += 1;
  }

  // 暴露给 pane-registry / media / events / session-composer / session-tools / shell 的统一面板对象
  const pane = {
    id: paneId,
    mode: paneMode,
    primaryMain: registerMain,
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
    get composer() { return composerController; },
    get composerController() { return composerController; },
    get attachments() { return composerController?.attachments || null; },
    clearAttachments: options => composerController?.attachments?.clear?.(options),
    draftKey: () => composerController?.draftKey?.() || currentThreadId() || "",
    draftSnapshot: () => composerController?.draftSnapshot?.() || null,
    rememberDraft: () => composerController?.rememberDraft?.(),
    restoreDraft: key => composerController?.restoreDraft?.(key),
    get visible() { return visible; },
    get disposed() { return disposed; },
    get backend() { return paneBackend(); },
    isVisible: () => visible && !disposed,
    isActiveThread: isPaneActiveThread,
    isReadOnly: isPaneReadOnly,
    hasInFlightRead: () => dataController.hasInFlightRead(),
    getInFlightReadState: () => dataController.getInFlightReadState(),
    getDiagnostics: () => ({
      paneId,
      mode: paneMode,
      primaryMain: registerMain,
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
    setFollowMessages,
    recheckFollowAtBottom() {
      if (disposed || !visible || !messagesEl?.isConnected || !(messagesEl.clientHeight > 0)) return false;
      const wasFollowing = state.followMessages;
      // 输入区展开（reveal -> 1）会同步恢复 6px 的 --composer-toolbar-gap，额外放宽 6px 容差避免临界距底漏吸附。
      tryReengageFollowAtBottom({ extraTolerance: 6 });
      return !wasFollowing && state.followMessages;
    },
    setHistoryScrollTop,
    setSessionPlan,
    setClaudeOrder,
    bumpMessageVersion,
    setThreadReadState,
    resetTranscriptState,
    setHistoryState,
    hydrateFromSnapshot,
    patchThread,
    applyQueueSnapshot: (messages, edits, snapshot = null, options = undefined) =>
      dataController.applyQueueSnapshot(messages, edits, snapshot, options),
    reloadQueue: () => dataController.reloadQueue(),
    removeQueuedEditFromState,
    applyGoalUpdate,
    applyRequestsSnapshot,
    applyAsyncQuestionResolved,
    applyPermissionMode,
    applyFastMode,
    applyCompaction,
    applyScheduledMessagesSummary,
    applySessionMetrics,
    markThreadReadLocally,
    resetNotifiedSnapshots,
    abortReads: reason => {
      if (typeof abortMessageImageRefreshes === "function") abortMessageImageRefreshes({ pane });
      dataController.abortReads(reason);
    },
    renderMessages: (keep = true) => doRenderMessages(keep),
    markdownOptions,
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
    fitApprovalArea: () => composerController?.fitApprovalArea?.(),
    cancelOptimization: () => composerController?.cancelOptimization?.(),
    canRetryFailedTurn: (turn, lastRealTurn, backend) =>
      composerController?.canRetryFailedTurn?.(turn, lastRealTurn, backend) === true,
    isRetryingTurn: id => composerController?.isRetryingTurn?.(id) === true,
    retryFailedTurn: turnId => composerController?.retryFailedTurn?.(turnId),
    handleEvent: (event, params, options) => dataController.handleEvent(event, params, options),
    handleBusEvent(packet) {
      if (disposed || !packet || typeof packet !== "object") return;
      switch (packet.kind) {
        case "event":
          if (packet.nativeError?.terminal) flushStreamPacer(streamKeyPrefix);
          dataController.handleEvent(packet.event, packet.params, {
            nativeError: packet.nativeError ?? null,
            ingestResult: packet.ingestResult ?? null,
            editHandoff: packet.editHandoff ?? null
          });
          break;
        case "scheduledMessages":
          dataController.handleScheduledMessagesChanged(packet.params);
          break;
        case "reload":
          if (typeof callbacks.onBusReload === "function") callbacks.onBusReload(packet, pane);
          else dataController.scheduleReload();
          break;
        case "connection":
          handleConnectionChange(packet.connected);
          break;
        case "resync":
          handleResync(packet.params);
          break;
        case "relatedThreadsChanged": {
          const curId = currentThreadId();
          const effectiveParent = parentThreadId || state.relatedView?.parentThreadId || null;
          if (Array.isArray(packet.closedIds) && packet.closedIds.includes(curId)) {
            handleClosed();
          } else if ((paneMode === "side" || state.relatedView?.kind === "side")
              && effectiveParent && effectiveParent === packet.parentThreadId) {
            if (typeof callbacks.onRelatedThreadsChanged === "function") callbacks.onRelatedThreadsChanged(packet, pane);
            else dataController.scheduleReload();
          }
          break;
        }
        case "closed":
          handleClosed();
          break;
        case "anchoredCompaction":
          handleAnchoredCompaction(packet.params, { applied: packet.applied === true });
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
          handleReverted(packet);
          break;
        case "sentDisplayFinished":
          composerController?.renderQueueArea?.();
          schedulePaneMessages();
          break;
        default:
          break;
      }
    },
    async handleReceiptResult(receiptEvent) {
      if (disposed || !receiptEvent || typeof receiptEvent !== "object") return;
      const id = currentThreadId();
      const readMeta = receiptEvent.paneQueueReadMeta instanceof Map ? receiptEvent.paneQueueReadMeta.get(pane) : null;
      const submitToken = receiptEvent.submitBindingTokens && typeof receiptEvent.submitBindingTokens === "object"
        ? (receiptEvent.submitBindingTokens[paneId] ?? (registerMain ? receiptEvent.submitSelectionToken : null))
        : (registerMain ? receiptEvent.submitSelectionToken : null);
      const sameSubmitBinding = !submitToken || submitToken === state.bindingToken;
      const sameBinding = sameSubmitBinding && (!readMeta || readMeta.token === state.bindingToken);
      const queueUnchanged = !readMeta || readMeta.version === state.queueVersion;
      switch (receiptEvent.kind) {
        case "queue_completed": {
          const res = receiptEvent.result;
          let queueOutcome = { decision: "ignore", needsReload: false };
          if (state.thread?.id === id) {
            const canApply = (sameBinding && queueUnchanged) || isVersionedQueueSnapshot(res);
            if (canApply) {
              const nextMessages = Array.isArray(res?.queuedMessages)
                ? res.queuedMessages
                : (["steerQueued", "removeQueued"].includes(receiptEvent.action) && receiptEvent.payload?.messageId
                  ? (state.thread.queuedMessages || []).filter(msg => msg?.id !== receiptEvent.payload.messageId)
                  : null);
              if (nextMessages) {
                queueOutcome = dataController.applyQueueSnapshot(nextMessages, res?.queuedEdits, res, {
                  authoritative: false,
                  threadId: id,
                  render: false,
                  broadcast: false
                });
              }
            }
          }
          callbacks.onReceiptSettled?.(receiptEvent, pane);
          composerController?.renderQueueArea?.();
          composerController?.updateComposer?.();
          schedulePaneMessages();
          if (receiptEvent.action === "steerQueued") {
            if (queueOutcome.needsReload) {
              void dataController.reloadQueue().catch(error => receiptEvent.onRefreshError?.(error));
            }
            void dataController.reloadThread().catch(error => receiptEvent.onRefreshError?.(error));
          } else {
            void dataController.reloadQueue().catch(error => receiptEvent.onRefreshError?.(error));
            if (receiptEvent.action === "resumeQueued" && !isPaneActiveThread()) {
              if (typeof callbacks.onQueueRemovedReload === "function") callbacks.onQueueRemovedReload(pane);
              else dataController.scheduleReload();
            }
          }
          break;
        }
        case "queue_failed":
          callbacks.onReceiptSettled?.(receiptEvent, pane);
          composerController?.renderQueueArea?.();
          composerController?.updateComposer?.();
          if (["pauseQueued", "resumeQueued"].includes(receiptEvent.action)) {
            void dataController.reloadQueue().catch(error => receiptEvent.onRefreshError?.(error));
          }
          break;
        case "send_settled": {
          if (receiptEvent.action === "editMessage" && receiptEvent.completed) {
            if (!receiptEvent.editHandoff || receiptEvent.editHandoff.needsFullSelect) {
              if (typeof callbacks.onForceSelectThread === "function") await callbacks.onForceSelectThread(id);
              else await dataController.reloadThread();
            } else {
              await dataController.reloadThread();
            }
            composerController?.updateComposer?.();
            break;
          }
          if (receiptEvent.action === "editMessage" && !receiptEvent.completed && receiptEvent.editFailedAfterRevert) {
            if (typeof callbacks.onForceSelectThread === "function") await callbacks.onForceSelectThread(id);
            else await dataController.reloadThread();
            composerController?.updateComposer?.();
            break;
          }
          if (receiptEvent.completed && receiptEvent.action === "send" && !receiptEvent.queued
              && typeof receiptEvent.confirmSendDisplay === "function") {
            receiptEvent.confirmSendDisplay(receiptEvent.payload, receiptEvent.result, { paneTurns: state.turns });
            schedulePaneMessages();
          }
          if (!receiptEvent.queued) {
            const canCheckSync = receiptEvent.completed && typeof sendSyncSatisfied === "function";
            const syncSubmission = canCheckSync ? {
              payload: receiptEvent.payload,
              phase: "syncing",
              threadId: id,
              turnId: receiptEvent.result?.turnId || null,
              clientUserMessageId: receiptEvent.payload?.clientUserMessageId || null,
              sendDisplay: typeof sentMessageDisplayFor === "function"
                ? sentMessageDisplayFor({ clientId: receiptEvent.payload?.clientUserMessageId }, id) : null,
              release: null
            } : null;
            const alreadySynced = !!(syncSubmission && sendSyncSatisfied(syncSubmission, {
              creating: state.creating,
              selectedId: id,
              thread: state.thread,
              turns: state.turns,
              active: isPaneActiveThread()
            }));
            if (alreadySynced) {
              composerController?.updateComposer?.();
              void dataController.reloadThread().catch(() => {});
            } else if (syncSubmission && typeof beginReceiptActivity === "function") {
              const finishSync = beginReceiptActivity(receiptEvent.payload, "send", syncSubmission);
              syncSubmission.release = finishSync;
              composerController?.updateComposer?.();
              try { await dataController.reloadThread(); }
              catch {}
              finally { finishSync(); }
            } else {
              composerController?.updateComposer?.();
              await dataController.reloadThread().catch(() => {});
            }
          } else {
            composerController?.updateComposer?.();
          }
          break;
        }
        case "steer_404_confirmed": {
          const res = receiptEvent.result;
          let needsQueueReload = false;
          if (state.thread?.id === id) {
            const canApply = (sameBinding && queueUnchanged) || isVersionedQueueSnapshot(res);
            if (!canApply) {
              needsQueueReload = true;
            } else if (Array.isArray(res?.queuedMessages)) {
              const outcome = dataController.applyQueueSnapshot(res.queuedMessages, res.queuedEdits, res, {
                authoritative: false,
                threadId: id,
                render: false,
                broadcast: false
              });
              if (outcome.needsReload) needsQueueReload = true;
            } else if (receiptEvent.payload?.messageId) {
              const filtered = (state.thread.queuedMessages || []).filter(msg => msg?.id !== receiptEvent.payload.messageId);
              const outcome = dataController.applyQueueSnapshot(filtered, res?.queuedEdits, res, {
                authoritative: false,
                threadId: id,
                render: false,
                broadcast: false
              });
              if (outcome.needsReload) needsQueueReload = true;
            }
          }
          callbacks.onReceiptSettled?.(receiptEvent, pane);
          composerController?.renderQueueArea?.();
          composerController?.updateComposer?.();
          schedulePaneMessages();
          if (needsQueueReload) void dataController.reloadQueue().catch(() => {});
          void dataController.reloadThread().catch(() => {});
          break;
        }
        case "send_404_confirmed":
          if (receiptEvent.deliveryState !== "queued" && typeof receiptEvent.confirmSendDisplay === "function") {
            receiptEvent.confirmSendDisplay(receiptEvent.payload, receiptEvent.confirmed, { paneTurns: state.turns });
            schedulePaneMessages();
          }
          composerController?.updateComposer?.();
          await dataController.reloadThread().catch(() => {});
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
      if (opened && connected && !dataController.isEnded() && capabilities.poll) {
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
      const matchesThread = !scope || scope === `thread:${id}` || scope.endsWith(`:thread:${id}`)
        || skillScopeKey(scope) === skillScopeKey(`thread:${id}`);
      if (visible && id && state.turns.size && matchesThread) {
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
        clearScrollShrinkBuffer(messagesEl);
        userScrollHoldUntil = 0;
        lastTouchX = null;
        lastTouchY = null;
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
      if (!id) return;
      if (capabilities.readReceipts) dataController.setPendingOpenRead(true);
      syncReceiptNotices();
      // 标签恢复可见：合并隐藏期间累积数据，1 帧内恢复展示，并精确还原非贴底阅读位置、在线租约与已读确认。
      const savedScrollTop = state.historyScrollTop;
      const restoreAnchor = state.savedAnchor || (!state.followMessages && scope && id ? getLiveThreadStore(scope, id)?.anchor || null : null);
      dataController.pullStateFromLiveStore();
      seedStreamPacerFromTurns(state.turns, streamKeyPrefix);
      composerController?.onVisible?.();
      doRenderMessages(state.pendingScrollKeep);
      if (!(messagesEl.clientHeight === 0 && messagesEl.scrollHeight === 0)) {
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
        if (messagesEl.clientHeight > 0) lastObservedClientHeight = messagesEl.clientHeight;
        updateScrollControl();
      }
      syncPresence();
      syncTabState(true);
      if (opened && !dataController.isEnded() && capabilities.poll) {
        void dataController.reloadThread().catch(() => {});
        dataController.schedulePoll();
        dataController.maybeCheckPendingCompaction();
      }
      if (capabilities.readReceipts && state.historyInitialized && !state.historyError
          && !state.transcriptChecking && !isPaneActiveThread() && state.thread?.hasUnreadTurn === true && id) {
        dataController.setPendingOpenRead(false);
        if (callbacks.onReachedBottomRead) callbacks.onReachedBottomRead(id, { opened: true });
        else void markVisibleThreadRead(id, { opened: true, pane }).catch(() => {});
      }
    },
    dispose({ sync = true } = {}) {
      if (disposed) return;
      // 必须在 disposed = true 之前落盘到 liveStore，否则 isScopeValid() 立即拦截导致最后滚动位置丢失；
      // 登出或切换授权销毁时传 { sync: false }，绝不把刚清空的敏感会话复活写回内存 liveStore。
      if (sync !== false && session) dataController.syncLiveStore();
      disposed = true;
      visible = false;
      lifecycleAbort.abort();
      if (typeof abortMessageImageRefreshes === "function") abortMessageImageRefreshes({ pane });
      dataController.dispose();
      clearPendingStreamItems();
      clearScrollShrinkBuffer(messagesEl);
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
      unregisterActivityMap(state.renderedActivities);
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
      if (registerMain) unregisterMainConversationPane(pane);
      else unregisterConversationPane(pane);
      releaseOwnedLease({ prune: true });
      if (!attachedToHost) root.remove();
      else if (root?.dataset) {
        root.dataset.threadId = "";
        root.dataset.bindingEpoch = "0";
      }
    }
  };

  if (registerMain) registerMainConversationPane(pane);
  else registerConversationPane(pane);
  registerActivityMap(state.renderedActivities);
  registerStreamPacerListener(paneId, dirtyKeys => {
    if (!Array.isArray(dirtyKeys)) {
      if (!disposed) schedulePaneMessages();
      return;
    }
    const mine = dirtyKeys.filter(key => key.startsWith(streamKeyPrefix));
    if (mine.length) flushStreamingTickFor(buildRenderContext(), mine);
  });

  if (capabilities.writable && capabilities.composer && typeof mountComposer === "function") {
    composerController = mountComposer(pane, capabilities, {
      deferInitialUpdate: true,
      onOpenFile: (path, line) => callbacks.onOpenFile?.(path, line)
    });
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
  if (!registerMain && composerController) composerController.updateComposer?.();
  return pane;
}
