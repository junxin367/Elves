// 能力驱动的多实例会话面板工厂（SessionPanel / ConversationPane）：
// 生产统一用于主会话（main）、右侧标签页中的侧边会话（side）与只读子智能体（subagent）；
// 面板数据读取由 session-reader.js + session-model.js + history.js 共享历史页合并承载，
// 主会话与侧边输入区统一由 session-composer.js 按 capabilities 实例化承载；
// 只读子智能体在视图层与命令/API 层双重拒绝写操作。

import {
  clearScrollShrinkBuffer, createWidthScrollAnchor, decayScrollShrinkBufferOnUserScroll,
  getScrollShrinkBufferPx, withStableMessageLayout
} from "../../markdown.js";
import { formatReasoningEffortLabel } from "../../display-labels.js";
import { sessionStatusPresentation } from "../../session-status.js";
import { button, element } from "../../ui/dom.js";
import { icon } from "../../ui/icons.js";
import { notice } from "../../ui/notice.js";
import {
  attachDelegatedScrollFollow, createAutoFollowScroller,
  isElementLayoutVisible, markTrackedScrollersHiddenIn, restoreTrackedScrollersIn
} from "../../ui/scroll-follow.js";
import { createStateBlock } from "../../ui/state-block.js";
import { isDeferredToolOutputStub } from "../../core/object-capabilities.js";
import { getOpenOverlaySnapshot } from "../../core/overlay-coordinator.js";
import {
  getPaneDispatchErrors, isWorkspaceVisible, registerConversationPane, registerMainConversationPane,
  setFocusedConversationPane, unregisterConversationPane, unregisterMainConversationPane
} from "../../core/pane-registry.js";
import { getConnected, getPageLeaving, session, getTransportConnected } from "../../core/state.js";
import { randomId } from "../../core/util.js";
import { hydrateToolOutput } from "../api.js";
import { sendSyncSatisfied } from "../composer/send-state.js";
import { skillScopeKey } from "../composer/skill-catalog.js";
import { replaceAsyncQuestions, replaceBlockingRequests } from "../approval-state.js";
import { localFileReferenceActions } from "../local-files.js";
import { syncGoalLiveTimer } from "../goal/state.js";
import { registerActivityMap, unregisterActivityMap } from "../messages/activity-state.js";
import { transcriptModelName } from "../messages/item-presentation.js";
import { abortMessageImageRefreshes, markdownRenderVersion } from "../messages/media-state.js";
import { resolvePendingFileReferencesInRoot } from "../messages/media.js";
import { markVisibleThreadRead } from "../messages/user-content.js";
import {
  reconcileSentMessageDisplays, sentMessageDisplayFor, withSentMessageDisplays
} from "../queue/sent-display.js";
import {
  antigravityThreadId, backendConnected, claudeThreadId, conversationBackend, privateInputScope, threadReadOnly
} from "../session/capabilities.js";
import { releasePaneSidePresence, syncPaneSidePresence } from "../session/side-panel.js";
import { sidebarAttentionState } from "../sidebar/list-state.js";
import { compactionLocked } from "./compaction.js";
import { visibleMessageAnchor } from "./history-state.js";
import {
  flushPendingStreamItemsFor, flushStreamingTickFor, renderMessages, scheduleStreamItemUpdateFor
} from "./history-view.js";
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
import { mountTaskPlanScroll, taskPlanScrollHandled } from "./task-plan-scroll.js";
import {
  WINDOW_MODES, collectSelectionPinnedTurnIds, createWindowedTranscriptController
} from "./windowed-transcript.js";

function statusTypeOf(status) {
  const value = status?.status || status;
  return typeof value === "string" ? value : value?.type || "";
}

const DEFERRED_HYDRATE_TOP_FIELDS = Object.freeze([
  "deferredOutput",
  "backgroundOutput",
  "aggregatedOutput",
  "output",
  "stdout",
  "stderr",
  "diff",
  "content"
]);
const DEFERRED_HYDRATE_TOP_FIELD_SET = new Set(DEFERRED_HYDRATE_TOP_FIELDS);
const DEFERRED_HYDRATE_CHANGE_FIELDS = Object.freeze(["diff", "patch", "content"]);
const DEFERRED_HYDRATE_CHANGE_FIELD_RE = /^changes\[(\d+)\]\.(diff|patch|content)$/;

function readDeferredBlobId(value) {
  if (!isDeferredToolOutputStub(value)) return "";
  if (typeof value.blobId === "string" && value.blobId.trim()) return value.blobId.trim();
  if (typeof value.blob_id === "string" && value.blob_id.trim()) return value.blob_id.trim();
  return "";
}

function normalizeHydrateRequests(payload) {
  if (!payload || typeof payload !== "object") return [];
  const rawList = Array.isArray(payload.blobs) && payload.blobs.length > 0
    ? payload.blobs
    : [payload];
  const entries = [];
  for (const raw of rawList) {
    if (!raw || typeof raw !== "object") continue;
    const blobId = typeof raw.blobId === "string" && raw.blobId.trim()
      ? raw.blobId.trim()
      : (typeof raw.blob_id === "string" && raw.blob_id.trim() ? raw.blob_id.trim() : "");
    if (!blobId) continue;
    const fieldName = typeof raw.fieldName === "string" ? raw.fieldName.trim() : "";
    entries.push({ blobId, fieldName });
  }
  return entries;
}

function itemContainsAnyDeferredBlobId(item, blobIdSet) {
  if (!item || typeof item !== "object" || !blobIdSet?.size) return false;
  for (const field of DEFERRED_HYDRATE_TOP_FIELDS) {
    const id = readDeferredBlobId(item[field]);
    if (id && blobIdSet.has(id)) return true;
  }
  if (Array.isArray(item.changes)) {
    for (const change of item.changes) {
      if (!change || typeof change !== "object") continue;
      for (const field of DEFERRED_HYDRATE_CHANGE_FIELDS) {
        const id = readDeferredBlobId(change[field]);
        if (id && blobIdSet.has(id)) return true;
      }
    }
  }
  return false;
}

function matchItemInTurnForHydration(turn, { itemId = "", item = null, blobIds = null } = {}) {
  const items = Array.isArray(turn?.items) ? turn.items : [];
  if (!items.length) return null;
  if (itemId) {
    const idx = items.findIndex(entry => entry && entry.id != null && String(entry.id) === itemId);
    if (idx >= 0) return { turn, itemIndex: idx, currentItem: items[idx] };
  }
  if (item) {
    const idx = items.indexOf(item);
    if (idx >= 0) return { turn, itemIndex: idx, currentItem: items[idx] };
  }
  if (blobIds?.size) {
    const idx = items.findIndex(entry => itemContainsAnyDeferredBlobId(entry, blobIds));
    if (idx >= 0) return { turn, itemIndex: idx, currentItem: items[idx] };
  }
  return null;
}

function findTurnAndItemForHydration(turnsMap, { turnId = "", itemId = "", item = null, blobIds = null } = {}) {
  const matchOpts = { itemId, item, blobIds };
  // 命中透传 turnId 时 O(1) 直达单轮匹配，避免无意义的全表拷贝与遍历。
  if (turnId && turnsMap.has(turnId)) {
    const direct = matchItemInTurnForHydration(turnsMap.get(turnId), matchOpts);
    if (direct) return direct;
  }
  for (const turn of turnsMap.values()) {
    if (!turn || (turnId && turn.id === turnId)) continue;
    const matched = matchItemInTurnForHydration(turn, matchOpts);
    if (matched) return matched;
  }
  return null;
}

function assignTopLevelHydratedField(nextItem, fieldName, hydratedText) {
  if (fieldName === "deferredOutput") {
    delete nextItem.deferredOutput;
    if (nextItem.type === "commandExecution") {
      if (isDeferredToolOutputStub(nextItem.output) && typeof nextItem.aggregatedOutput === "string") {
        nextItem.output = hydratedText;
      } else {
        nextItem.aggregatedOutput = hydratedText;
      }
    } else {
      nextItem.output = hydratedText;
    }
    return;
  }
  nextItem[fieldName] = hydratedText;
  // commandExecution 的常规展示管线优先读取 backgroundOutput/aggregatedOutput/output；
  // 当仅 stdout/stderr 为延迟存根且三者为空时，同步填充 output 保证补水后可立即渲染正文。
  if (nextItem.type === "commandExecution" && (fieldName === "stdout" || fieldName === "stderr")) {
    const hasPrimaryOutput = typeof nextItem.backgroundOutput === "string"
      || (typeof nextItem.aggregatedOutput === "string" && nextItem.aggregatedOutput.length > 0)
      || (typeof nextItem.output === "string" && nextItem.output.length > 0);
    if (!hasPrimaryOutput && !isDeferredToolOutputStub(nextItem.aggregatedOutput) && !isDeferredToolOutputStub(nextItem.output)) {
      nextItem.output = hydratedText;
    }
  }
}

function applyHydratedOutputsToItem(sourceItem, entries, contentByBlobId) {
  const nextItem = { ...sourceItem };
  let nextChanges = null;
  const ensureNextChanges = () => {
    if (!nextChanges && Array.isArray(sourceItem?.changes)) {
      nextChanges = sourceItem.changes.slice();
    }
    return nextChanges;
  };
  for (const entry of entries) {
    if (!contentByBlobId.has(entry.blobId)) continue;
    const hydratedText = contentByBlobId.get(entry.blobId);
    const changeMatch = entry.fieldName ? entry.fieldName.match(DEFERRED_HYDRATE_CHANGE_FIELD_RE) : null;
    if (changeMatch) {
      const changeIdx = Number(changeMatch[1]);
      const changeField = changeMatch[2];
      const list = ensureNextChanges();
      if (list && changeIdx >= 0 && changeIdx < list.length && list[changeIdx] && typeof list[changeIdx] === "object") {
        list[changeIdx] = { ...list[changeIdx], [changeField]: hydratedText };
        continue;
      }
    }
    if (entry.fieldName && DEFERRED_HYDRATE_TOP_FIELD_SET.has(entry.fieldName)) {
      assignTopLevelHydratedField(nextItem, entry.fieldName, hydratedText);
      continue;
    }
    // 未指定 fieldName 或字段路径不匹配时，按 blobId 精确扫描并替换对应的延迟存根。
    let matched = false;
    for (const field of DEFERRED_HYDRATE_TOP_FIELDS) {
      if (readDeferredBlobId(nextItem[field]) === entry.blobId) {
        assignTopLevelHydratedField(nextItem, field, hydratedText);
        matched = true;
      }
    }
    if (Array.isArray(sourceItem?.changes)) {
      const list = ensureNextChanges();
      for (let idx = 0; idx < list.length; idx++) {
        const change = list[idx];
        if (!change || typeof change !== "object") continue;
        let updatedChange = null;
        for (const field of DEFERRED_HYDRATE_CHANGE_FIELDS) {
          if (readDeferredBlobId(change[field]) === entry.blobId) {
            if (!updatedChange) updatedChange = { ...change };
            updatedChange[field] = hydratedText;
            matched = true;
          }
        }
        if (updatedChange) list[idx] = updatedChange;
      }
    }
    if (!matched) {
      assignTopLevelHydratedField(
        nextItem,
        nextItem.type === "commandExecution" ? "aggregatedOutput" : "output",
        hydratedText
      );
    }
  }
  // 清理同 item 上仍引用本次已补水 blobId 的其他重复存根字段，避免重绘后再次命中 deferred 分支。
  for (const field of DEFERRED_HYDRATE_TOP_FIELDS) {
    const id = readDeferredBlobId(nextItem[field]);
    if (id && contentByBlobId.has(id)) {
      assignTopLevelHydratedField(nextItem, field, contentByBlobId.get(id));
    }
  }
  const activeChanges = nextChanges || (Array.isArray(sourceItem?.changes) ? sourceItem.changes : null);
  if (activeChanges) {
    for (let idx = 0; idx < activeChanges.length; idx++) {
      const change = activeChanges[idx];
      if (!change || typeof change !== "object") continue;
      let updatedChange = null;
      for (const field of DEFERRED_HYDRATE_CHANGE_FIELDS) {
        const id = readDeferredBlobId(change[field]);
        if (id && contentByBlobId.has(id)) {
          if (!updatedChange) updatedChange = { ...change };
          updatedChange[field] = contentByBlobId.get(id);
        }
      }
      if (updatedChange) {
        const list = ensureNextChanges();
        if (list) list[idx] = updatedChange;
      }
    }
  }
  if (nextChanges) nextItem.changes = nextChanges;
  return nextItem;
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
    // 用户要求（2026-12-08）：侧边会话排队消息效果、拖拽/键盘排序、按钮/更多菜单及排队编辑全部对齐主会话逻辑，
    // 按面板隔离排队编辑状态，不再维护独立的侧边简化排队区。同步核对：session-aux-controller.js、features/queue/*。
    queuedEdit: true,
    warmOnInput: false,
    escComputerUseStop: false,
    backgroundTasksIndicator: false,
    fullGoalControls: false,
    fullScheduledControls: false,
    floatingModelPopover: true,
    semanticIds: false,
    promptAriaLabel: "发送侧边消息",
    // OPT-010：侧边会话空闲占位提示由 session-composer.js 按当前 sendShortcut 动态生成，不再写死 Ctrl+Enter。
    dynamicSidePlaceholder: true,
    promptPlaceholder: "向侧边会话提问，Ctrl + Enter 发送，/ 使用技能或命令",
    modelButtonInitialLabel: "选择模型",
    ownershipDescription: "另一个应用或终端当前正持有此会话的写入权限。",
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

  let initialFollowMessages = true;
  let initialHistoryScrollTop = 0;
  let scrollFollow = null;
  const windowController = createWindowedTranscriptController();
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
    get followMessages() { return scrollFollow ? scrollFollow.follow : initialFollowMessages; },
    set followMessages(value) {
      initialFollowMessages = value !== false;
      scrollFollow?.setFollow(initialFollowMessages);
      if (initialFollowMessages) releaseLiveTailAnchorPin({ scheduleSync: true });
    },
    get historyScrollTop() { return scrollFollow ? scrollFollow.lastTop : initialHistoryScrollTop; },
    set historyScrollTop(value) {
      const next = Number.isFinite(value) ? value : 0;
      initialHistoryScrollTop = next;
      scrollFollow?.syncTop(next);
    },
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

  const windowSpacers = new Map();
  const MAX_SHRINK_BACKFILL_FRAMES = 6;
  let windowSyncFrame = null;
  let windowSyncReason = "";
  let shrinkBackfillCount = 0;
  let inShrinkBackfillFrame = false;
  // 按 (threadId, blobId) 追踪在途工具输出补水任务与底层 blob 请求，防止虚拟滚动卸载重挂载重复并发拉取并支持状态回填。
  const inFlightHydrateTasks = new Map();
  const inFlightBlobPromises = new Map();
  let lastWindowPlan = null;
  let lastRenderedTurnList = [];
  let pendingJumpTargetTurnId = null;
  let pendingJumpTargetScroll = true;
  let lastProgrammaticJumpTop = null;
  let hadSelectionPins = false;
  const transcriptRenderListeners = new Set();

  let visible = false;
  let workspaceVisible = isWorkspaceVisible();
  let disposed = false;
  const isPaneLayoutActive = () => !disposed && visible && workspaceVisible;
  let constructed = false;
  const lifecycleAbort = new AbortController();
  let opened = false;
  const isPaneConnectionAvailable = () => (registerMain
    ? getConnected() === true
    : (typeof backendConnected === "function"
      ? backendConnected(state.thread || (state.threadId ? { id: state.threadId } : null))
      : getConnected() === true));
  let lastConnectionAvailable = isPaneConnectionAvailable();
  let messageFrame = null;
  let pendingStreamFrame = null;
  const pendingStreamItems = new Map();
  let historyLoadFrame = null;
  let historyLoadVisibleItems = false;
  let resizeObserver = null;
  let taskPlanScroll = null;
  let delegatedSubScrollers = null;
  let widthAnchor = null;
  let composerController = null;
  let userMessageNav = null, navLoading = false, navRetry = 0, navRetryAt = 0;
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
    if (disposed || getPageLeaving()) return false;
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
    if (!state.thread || state.thread.sideThreadClosed
        || (state.thread.ephemeral !== false && (state.thread.sideThreadExpired || state.thread.sideIdleReleased))) return false;
    const type = statusTypeOf(state.thread.status);
    if (["active", "inProgress", "running"].includes(type)) return true;
    if (paneMode !== "subagent" && state.thread.viewKind !== "subagent" && state.thread.passiveActiveTurnId) return true;
    return false;
  };

  const isPaneReadOnly = () => {
    if (!capabilities.writable) return true;
    if (isSessionReadOnlyByLifecycle(state.lifecycle, paneMode)) return true;
    if (state.thread?.sideThreadClosed
        || (state.thread?.ephemeral !== false && (state.thread?.sideThreadExpired || state.thread?.sideIdleReleased))) return true;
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
    flushPendingStreamItemsFor(buildRenderContext(), entries);
  }

  function schedulePendingStreamItem(key, item) {
    if (disposed || !visible || messageFrame != null) return;
    if (typeof requestAnimationFrame !== "function") {
      doRenderMessages(true);
      return;
    }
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

  function cancelWindowSyncFrame() {
    if (windowSyncFrame != null && typeof cancelAnimationFrame === "function") {
      cancelAnimationFrame(windowSyncFrame);
    }
    windowSyncFrame = null;
    windowSyncReason = "";
  }

  function releaseLiveTailAnchorPin({ scheduleSync = false } = {}) {
    // ARCH-004 Phase 4（P2-2）：live-tail 本地 jumpToTurn 写入的 "anchor" Pin 仅做瞬时落位保护；
    // 用户滚回贴底或主动滚动离开后自动清理，避免永久常驻 DOM；detached-window 锚点保持不动。
    if (windowController.mode !== WINDOW_MODES.LIVE_TAIL) return false;
    if (windowController.pinnedTurnIds.size === 0) return false;
    const beforeSize = windowController.pinnedTurnIds.size;
    windowController.setPinnedTurnIds("anchor", []);
    const released = windowController.pinnedTurnIds.size < beforeSize;
    if (released && scheduleSync) scheduleWindowSyncOnScroll();
    return released;
  }

  function resetWindowedTranscriptState() {
    cancelWindowSyncFrame();
    windowController.reset();
    windowSpacers.clear();
    shrinkBackfillCount = 0;
    inShrinkBackfillFrame = false;
    lastWindowPlan = null;
    lastRenderedTurnList = [];
    pendingJumpTargetTurnId = null;
    pendingJumpTargetScroll = true;
    lastProgrammaticJumpTop = null;
    hadSelectionPins = false;
  }

  function getRenderedTurnNode(turnId) {
    if (disposed || typeof turnId !== "string" || !turnId) return null;
    const cached = state.renderedTurns.get(turnId);
    if (cached && cached.isConnected !== false) return cached;
    if (messagesEl?.children) {
      for (const child of messagesEl.children) {
        const id = child?.dataset?.turnId || child?.getAttribute?.("data-turn-id") || "";
        if (id === turnId) return child;
      }
    }
    return null;
  }

  function scrollToRenderedTurn(turnId) {
    if (disposed || !messagesEl || !turnId) return false;
    const node = getRenderedTurnNode(turnId);
    if (!node) return false;
    clearScrollShrinkBuffer(messagesEl);
    widthAnchor?.invalidate?.();
    const beforeTop = messagesEl.scrollTop;
    let resolvedTargetTop = null;
    if (typeof node.getBoundingClientRect === "function" && typeof messagesEl.getBoundingClientRect === "function") {
      const nodeRect = node.getBoundingClientRect();
      const boxRect = messagesEl.getBoundingClientRect();
      const maxTop = Math.max(0, (messagesEl.scrollHeight || 0) - (messagesEl.clientHeight || 0));
      if (nodeRect && boxRect && Number.isFinite(nodeRect.top) && Number.isFinite(boxRect.top)) {
        const rawTop = messagesEl.scrollTop + (nodeRect.top - boxRect.top)
          - Math.max(0, ((messagesEl.clientHeight || 0) - (nodeRect.height || 0)) / 2);
        resolvedTargetTop = Math.max(0, Math.min(maxTop, rawTop));
      }
    }
    scrollFollow?.beginProgrammaticNavigation?.({ smooth: false, targetTop: resolvedTargetTop, durationMs: 160 });
    if (typeof node.scrollIntoView === "function") {
      try {
        node.scrollIntoView({ block: "center", behavior: "auto" });
      } catch {
        node.scrollIntoView();
      }
    } else if (resolvedTargetTop != null) {
      messagesEl.scrollTop = resolvedTargetTop;
    }
    widthAnchor?.noteProgrammaticScroll?.(messagesEl, beforeTop, { force: true });
    scrollFollow?.syncTop?.(messagesEl.scrollTop);
    lastProgrammaticJumpTop = messagesEl.scrollTop;
    state.historyScrollTop = messagesEl.scrollTop;
    updateScrollControl();
    return true;
  }

  // ARCH-004 Phase 4（OPT-012 导航滚动收口）：统一承接导航栏全部滚动（点击、拖扫 scrub、Alt+Up/Down、远端补载定位），
  // 在写入 scrollTop / smooth scrollTo 前后原子登记编程式导航保护窗口与 widthAnchor，杜绝近底导航误触发 reengage 与已读上报。
  function performNavigationScroll({
    top = null,
    node = null,
    behavior = "auto",
    smooth = false,
    reason: _reason = "nav"
  } = {}) {
    if (disposed || !messagesEl) return false;
    const isSmooth = Boolean(smooth || behavior === "smooth");
    const effectiveBehavior = isSmooth ? "smooth" : "auto";
    scrollFollow?.setFollow?.(false);
    setFollowMessages(false);
    clearScrollShrinkBuffer(messagesEl);
    widthAnchor?.invalidate?.();
    const beforeTop = Number.isFinite(messagesEl.scrollTop) ? messagesEl.scrollTop : 0;
    const maxTop = Math.max(0, (Number(messagesEl.scrollHeight) || 0) - (Number(messagesEl.clientHeight) || 0));
    const hasFiniteTop = typeof top === "number" && Number.isFinite(top);
    const clampedTop = hasFiniteTop ? Math.max(0, Math.min(maxTop, top)) : null;
    const distance = clampedTop != null ? Math.abs(clampedTop - beforeTop) : (Number(messagesEl.clientHeight) || 600);
    const durationMs = isSmooth ? Math.min(1500, Math.max(450, Math.round(distance * 0.8))) : 160;
    scrollFollow?.beginProgrammaticNavigation?.({ smooth: isSmooth, targetTop: clampedTop, durationMs });

    if (clampedTop != null) {
      if (typeof messagesEl.scrollTo === "function") {
        messagesEl.scrollTo({ top: clampedTop, behavior: effectiveBehavior });
      } else {
        messagesEl.scrollTop = clampedTop;
      }
    } else if (node && typeof node.scrollIntoView === "function") {
      try {
        node.scrollIntoView({ block: "start", behavior: effectiveBehavior });
      } catch {
        node.scrollIntoView();
      }
    } else {
      return false;
    }

    widthAnchor?.noteProgrammaticScroll?.(messagesEl, beforeTop, { force: true });
    scrollFollow?.syncTop?.(messagesEl.scrollTop);
    lastProgrammaticJumpTop = clampedTop != null ? clampedTop : messagesEl.scrollTop;
    state.historyScrollTop = messagesEl.scrollTop;
    updateScrollControl();
    scheduleWindowSyncOnScroll();
    return true;
  }

  // 供 OPT-012 拖扫（Scrub）命中本地已加载但 DOM 已被虚拟卸载的轮次时同步估算偏移并节流同步窗口，严禁触发远程补载。
  function scrollToVirtualTurn({ turnId = "" } = {}) {
    if (disposed || !messagesEl || typeof turnId !== "string" || !turnId) return false;
    if (!state.turns.has(turnId)) return false;
    const renderedNode = getRenderedTurnNode(turnId);
    if (renderedNode) {
      return performNavigationScroll({ node: renderedNode, behavior: "auto", smooth: false, reason: "scrub" });
    }
    const turnList = lastRenderedTurnList.length ? lastRenderedTurnList : buildRenderContext().getSortedTurns();
    if (!turnList.length || typeof windowController.estimateTurnOffset !== "function") return false;
    const estimatedOffset = windowController.estimateTurnOffset(turnList, turnId);
    if (estimatedOffset < 0) return false;
    const targetTop = Math.max(0, estimatedOffset - 24);
    return performNavigationScroll({ top: targetTop, behavior: "auto", smooth: false, reason: "scrub" });
  }

  function scrollToBottomForLiveTail({ smooth = false } = {}) {
    if (disposed || !messagesEl) return;
    callbacks.onBeforeScrollToBottom?.();
    releaseLiveTailAnchorPin({ scheduleSync: false });
    scrollFollow?.setFollow(true);
    clearScrollShrinkBuffer(messagesEl);
    widthAnchor?.invalidate?.();
    const beforeTop = messagesEl.scrollTop;
    if (smooth && typeof messagesEl.scrollTo === "function") {
      try {
        messagesEl.scrollTo({ top: messagesEl.scrollHeight, behavior: "smooth" });
      } catch {
        scrollFollow?.scrollToBottom({ force: true });
      }
    } else if (scrollFollow?.scrollToBottom) {
      scrollFollow.scrollToBottom({ force: true });
    } else {
      messagesEl.scrollTop = messagesEl.scrollHeight;
    }
    widthAnchor?.noteProgrammaticScroll?.(messagesEl, beforeTop, { force: true });
    state.historyScrollTop = messagesEl.scrollTop;
    updateScrollControl();
    triggerReachedBottomRead();
  }

  function onTranscriptRender(listener) {
    if (typeof listener !== "function") return () => {};
    transcriptRenderListeners.add(listener);
    return () => {
      transcriptRenderListeners.delete(listener);
    };
  }

  function notifyTranscriptRender(summary) {
    if (!summary || disposed) return;
    lastRenderedTurnList = Array.isArray(summary.renderableTurns) ? summary.renderableTurns : [];
    lastWindowPlan = summary.windowPlan || null;
    if (!transcriptRenderListeners.size) return;
    const payload = {
      paneId,
      threadId: currentThreadId(),
      bindingEpoch: state.bindingEpoch,
      mode: windowController.mode,
      totalTurns: summary.totalTurns ?? lastRenderedTurnList.length,
      renderedTurnIds: Array.isArray(summary.visibleTurnIds) ? [...summary.visibleTurnIds] : [],
      windowPlan: lastWindowPlan,
      followMessages: state.followMessages,
      hasOlder: windowController.hasOlder,
      hasNewer: windowController.hasNewer
    };
    for (const listener of [...transcriptRenderListeners]) {
      try {
        listener(payload);
      } catch {
        // 隔离外部只读监听异常，避免阻断主正文渲染管线。
      }
    }
  }

  function checkAndSyncWindowForViewport() {
    const syncReason = windowSyncReason;
    windowSyncFrame = null;
    windowSyncReason = "";
    if (disposed || !visible || !messagesEl || messageFrame != null) return;
    const viewportHeight = typeof messagesEl.clientHeight === "number" && Number.isFinite(messagesEl.clientHeight)
      ? messagesEl.clientHeight
      : 0;
    if (!(viewportHeight > 0 && lastRenderedTurnList.length > windowController.minWindowTurns)) return;
    const viewportTop = state.followMessages && !(callbacks.isComposerCollapsed?.() === true)
      && windowController.mode === WINDOW_MODES.LIVE_TAIL
      ? Number.MAX_SAFE_INTEGER
      : Math.max(0, Number.isFinite(messagesEl.scrollTop) ? messagesEl.scrollTop : 0);
    const nextPlan = windowController.computeVisibleWindow({
      turns: lastRenderedTurnList,
      viewportTop,
      viewportHeight
    });
    const prevPlan = lastWindowPlan;
    const changed = !prevPlan
      || prevPlan.virtualized !== nextPlan.virtualized
      || prevPlan.startIdx !== nextPlan.startIdx
      || prevPlan.endIdx !== nextPlan.endIdx
      || prevPlan.visibleTurnIds.length !== nextPlan.visibleTurnIds.length
      || prevPlan.visibleTurnIds.some((id, idx) => id !== nextPlan.visibleTurnIds[idx]);
    if (changed) {
      if (syncReason === "height-shrink-backfill") {
        // 防环硬守卫：仅当补帧确实扩张了可见窗口区段（或覆盖了新的未挂载轮次）时才执行，杜绝震荡循环。
        const prevSpan = prevPlan?.virtualized ? (prevPlan.endIdx - prevPlan.startIdx + 1) : 0;
        const nextSpan = nextPlan.virtualized ? (nextPlan.endIdx - nextPlan.startIdx + 1) : nextPlan.totalTurns;
        const expanded = !prevPlan
          || !prevPlan.virtualized
          || !nextPlan.virtualized
          || nextSpan > prevSpan
          || nextPlan.startIdx < prevPlan.startIdx
          || nextPlan.endIdx > prevPlan.endIdx;
        if (!expanded) return;
        inShrinkBackfillFrame = true;
        try {
          doRenderMessages(true);
        } finally {
          inShrinkBackfillFrame = false;
        }
      } else {
        doRenderMessages(true);
      }
    }
  }

  function scheduleWindowSyncOnScroll(options = null) {
    if (disposed || !visible || !messagesEl) return;
    if (state.turns.size <= windowController.minWindowTurns && lastRenderedTurnList.length <= windowController.minWindowTurns) {
      return;
    }
    const reason = typeof options?.reason === "string" ? options.reason : "";
    if (reason === "height-shrink-backfill") {
      // ARCH-004 Phase 4（P2）：估算高度同步修正 + 单调扩张 + 有限次数熔断（最多 6 帧）防死循环。
      if (windowSyncFrame != null && windowSyncReason === "height-shrink-backfill") return;
      if (lastWindowPlan?.virtualized && lastWindowPlan.omittedBefore === 0 && lastWindowPlan.omittedAfter === 0) return;
      if (shrinkBackfillCount >= MAX_SHRINK_BACKFILL_FRAMES) return;
      shrinkBackfillCount += 1;
      if (windowSyncFrame != null) {
        windowSyncReason = "height-shrink-backfill";
        return;
      }
    } else if (windowSyncFrame != null) {
      return;
    }
    windowSyncReason = reason;
    if (typeof requestAnimationFrame === "function") {
      windowSyncFrame = requestAnimationFrame(checkAndSyncWindowForViewport);
    } else {
      checkAndSyncWindowForViewport();
    }
  }

  function handleSelectionChange() {
    if (disposed || !messagesEl) return;
    const selection = typeof document !== "undefined" && typeof document.getSelection === "function"
      ? document.getSelection()
      : (typeof globalThis.getSelection === "function" ? globalThis.getSelection() : null);
    const ids = collectSelectionPinnedTurnIds(selection, messagesEl);
    windowController.setPinnedTurnIds("selection", ids);
    const hadPinsBefore = hadSelectionPins;
    hadSelectionPins = ids.size > 0;
    // 选区释放后若此前存在跨窗口离屏保留轮次，调度一次轻量重绘回收离屏节点。
    if (hadPinsBefore && !hadSelectionPins && lastWindowPlan?.virtualized && lastWindowPlan.pinnedRetainedIds.length > 0) {
      schedulePaneMessages(true);
    }
  }

  function handleViewportScroll() {
    const navLockActive = scrollFollow?.isProgrammaticNavigationActive?.() === true;
    const movedAwayFromJump = lastProgrammaticJumpTop == null
      || Math.abs((messagesEl?.scrollTop || 0) - lastProgrammaticJumpTop) > 1.5;
    if (state.followMessages || (!navLockActive && movedAwayFromJump)) {
      lastProgrammaticJumpTop = null;
      releaseLiveTailAnchorPin({ scheduleSync: false });
    }
    scheduleWindowSyncOnScroll();
    userMessageNav?.syncCurrentReading?.();
  }

  function updateScrollControl() {
    if (disposed || !messagesEl || !scrollToBottomBtn) return;
    // ARCH-004 Phase 4（Round 2 P1-2）：只要处于 DETACHED 分离历史窗口（无论 hasNewer 布尔值如何），
    // 悬浮回底按钮始终保持可达，从结构上杜绝无出口 DETACHED 死锁。
    const detachedWindow = windowController.mode === WINDOW_MODES.DETACHED;
    const away = detachedWindow || (messagesEl.scrollHeight - messagesEl.scrollTop - messagesEl.clientHeight >= 100);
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
        : state.historyLoadingOlder ? node.dataset.historyPage === "older" && !node.dataset.turnId
        : node.dataset.historyPage === "newer" ? false : !node.dataset.historyPage;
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
    const paneOnline = registerMain
      ? getConnected()
      : (typeof backendConnected === "function" ? backendConnected(state.thread || { id }) : getConnected());
    const running = paneOnline && !getPageLeaving() && !closed && !missing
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
    cancelWindowSyncFrame();
    if (!inShrinkBackfillFrame) shrinkBackfillCount = 0;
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
    },
    onRenderQueueArea: () => composerController?.renderQueueArea?.(),
    onQueueSnapshotApplied: detail => {
      const callbackResult = callbacks.onQueueSnapshotApplied?.(detail, pane) || null;
      if (callbackResult) return callbackResult;
      return composerController?.onQueueSnapshotApplied?.(detail) || null;
    },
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
      if (!id || windowController.mode === WINDOW_MODES.DETACHED) return;
      void markVisibleThreadRead(id, capabilities.fixedThread ? { opened: explicitOpen, pane } : { opened: explicitOpen }).catch(() => {});
    },
    windowController,
    onPrepareJumpTarget: (turnId, opts = {}) => {
      pendingJumpTargetTurnId = typeof turnId === "string" && turnId ? turnId : null;
      pendingJumpTargetScroll = opts?.scroll !== false;
    },
    onScrollToBottom: scrollToBottomForLiveTail,
    onSyncWindowControls: updateScrollControl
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
              if (!isPaneConnectionAvailable()) {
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

  function getPendingHydration(blobIds) {
    const targetThreadId = currentThreadId();
    const expectedScope = activeScope();
    if (disposed || !targetThreadId || !expectedScope || !isScopeValid()) return null;
    const list = Array.isArray(blobIds)
      ? blobIds
      : (typeof blobIds === "string" && blobIds ? [blobIds] : []);
    for (const rawId of list) {
      const blobId = typeof rawId === "string" ? rawId.trim() : "";
      if (!blobId) continue;
      const entry = inFlightHydrateTasks.get(`${targetThreadId}\0${blobId}`);
      if (entry && entry.epoch === state.bindingEpoch && entry.scope === expectedScope) {
        return entry.promise;
      }
    }
    return null;
  }

  function handleHydrateToolOutput(payload) {
    const targetThreadId = currentThreadId();
    const expectedEpoch = state.bindingEpoch;
    const expectedScope = activeScope();
    if (disposed || !targetThreadId || !expectedScope || !isScopeValid()) {
      return Promise.resolve({ hydrated: false, stale: true });
    }
    const entries = normalizeHydrateRequests(payload);
    if (!entries.length) {
      return Promise.reject(new Error("缺少可加载的输出标识"));
    }
    const uniqueBlobIds = [...new Set(entries.map(entry => entry.blobId))];
    const taskKeys = uniqueBlobIds.map(blobId => `${targetThreadId}\0${blobId}`);
    // 虚拟滚动卸载重挂载或并发重复点击同一 (threadId, blobId) 时直接复用在途补水任务，杜绝重复 /api/hydrateToolOutput 请求。
    const firstExisting = inFlightHydrateTasks.get(taskKeys[0]);
    if (firstExisting
        && firstExisting.epoch === expectedEpoch
        && firstExisting.scope === expectedScope
        && taskKeys.every(key => inFlightHydrateTasks.get(key) === firstExisting)) {
      return firstExisting.promise;
    }

    const isStillCurrent = () => !disposed
      && isScopeValid()
      && currentThreadId() === targetThreadId
      && state.bindingEpoch === expectedEpoch
      && activeScope() === expectedScope;

    const runHydrate = async () => {
      const contentByBlobId = new Map();
      try {
        await Promise.all(uniqueBlobIds.map(async blobId => {
          const blobKey = `${targetThreadId}\0${blobId}`;
          let reqPromise = inFlightBlobPromises.get(blobKey);
          if (!reqPromise) {
            reqPromise = (async () => {
              const response = await hydrateToolOutput(targetThreadId, blobId, {
                isSidePanel: paneMode !== "main"
              });
              if (typeof response?.content !== "string") {
                throw new Error("服务端未返回有效的完整输出内容");
              }
              return response.content;
            })();
            inFlightBlobPromises.set(blobKey, reqPromise);
            reqPromise.finally(() => {
              if (inFlightBlobPromises.get(blobKey) === reqPromise) {
                inFlightBlobPromises.delete(blobKey);
              }
            }).catch(() => {});
          }
          const content = await reqPromise;
          contentByBlobId.set(blobId, content);
        }));
      } catch (error) {
        if (!isStillCurrent()) return { hydrated: false, stale: true };
        throw error;
      }
      if (!isStillCurrent()) {
        return { hydrated: false, stale: true };
      }
      const blobIdSet = new Set(uniqueBlobIds);
      const matched = findTurnAndItemForHydration(state.turns, {
        turnId: typeof payload?.turnId === "string" ? payload.turnId : "",
        itemId: typeof payload?.itemId === "string"
          ? payload.itemId
          : (payload?.item?.id != null ? String(payload.item.id) : ""),
        item: payload?.item || null,
        blobIds: blobIdSet
      });
      if (!matched) {
        return { hydrated: false, stale: true };
      }
      const { turn: targetTurn, itemIndex, currentItem } = matched;
      const nextItem = applyHydratedOutputsToItem(currentItem, entries, contentByBlobId);
      const nextItems = (targetTurn.items || []).slice();
      nextItems[itemIndex] = nextItem;
      const nextTurn = { ...targetTurn, items: nextItems };
      state.turns.set(targetTurn.id, nextTurn);
      const detached = windowController?.mode === WINDOW_MODES.DETACHED;
      // ARCH-004 Phase 4：DETACHED 期间仅就地补水当前分离窗口视图，保持版本面冻结且不写回共享 liveStore，
      // 防止并发 returnToLiveTail 命中 history.js:186 误过滤蒸发正常轮次。
      if (!detached) {
        const nextVer = ++state.messageVersion;
        state.turnVersions.set(targetTurn.id, nextVer);
        const itemKey = `${targetTurn.id}:${nextItem.id ?? itemIndex}`;
        state.itemVersions.set(itemKey, nextVer);
        dataController.syncLiveStore({
          broadcast: true,
          touchTurns: [targetTurn.id],
          touchItems: [itemKey]
        });
      }
      schedulePaneMessages(true);
      return {
        hydrated: true,
        threadId: targetThreadId,
        turnId: targetTurn.id,
        itemId: nextItem.id ?? null,
        item: nextItem,
        hydratedBlobIds: uniqueBlobIds
      };
    };

    const taskPromise = runHydrate();
    const taskRecord = {
      promise: taskPromise,
      epoch: expectedEpoch,
      scope: expectedScope,
      blobIds: uniqueBlobIds
    };
    for (const key of taskKeys) {
      inFlightHydrateTasks.set(key, taskRecord);
    }
    taskPromise.finally(() => {
      for (const key of taskKeys) {
        if (inFlightHydrateTasks.get(key) === taskRecord) {
          inFlightHydrateTasks.delete(key);
        }
      }
    }).catch(() => {});
    return taskPromise;
  }
  handleHydrateToolOutput.getPendingHydration = getPendingHydration;

  function buildRenderContext() {
    const id = currentThreadId();
    return {
      mode: paneMode,
      paneRef: pane,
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
      olderCursor: windowController.olderCursor,
      historyError: state.historyError,
      historyInitialized: state.historyInitialized,
      sessionPlan: state.sessionPlan,
      backend: paneBackend(),
      widthAnchor,
      windowController,
      windowSpacers,
      streamKeyPrefix,
      markdownOptions,
      onHydrate: handleHydrateToolOutput,
      getPendingHydration,
      nativeDialog: state.thread?.nativeDialog ?? null,
      isActiveThread: isPaneActiveThread,
      isReadOnly: isPaneReadOnly,
      compactionLocked: isPaneCompactionLocked,
      hasPendingRenderFrame: () => messageFrame != null,
      consumePendingJumpTarget: () => {
        const target = pendingJumpTargetTurnId;
        const shouldScroll = pendingJumpTargetScroll;
        pendingJumpTargetTurnId = null;
        pendingJumpTargetScroll = true;
        return target ? { turnId: target, scroll: shouldScroll } : null;
      },
      scrollToRenderedTurn,
      scheduleWindowSyncOnScroll,
      returnToLiveTail: options => (typeof dataController.returnToLiveTail === "function"
        ? dataController.returnToLiveTail(options)
        : Promise.resolve({ ok: false, reason: "unsupported" })),
      onRenderComplete: notifyTranscriptRender,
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
          || state.transcriptChecking || state.historyLoading || state.historyAutoFailed || getPageLeaving()) return;
      const box = messagesEl.getBoundingClientRect();
      for (const node of messagesEl.querySelectorAll(".history-load[data-history-page='older']")) {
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
    // 侧边面板按自身线程所属后端与传输在线态独立判定可用性，避免主面板切去离线后端时锁死或误解锁跨后端侧边面板；
    // 未驱动 transportConnected 的独立测试直接传 available 布尔值时仍沿用入参。
    const id = currentThreadId();
    const next = !registerMain && typeof getTransportConnected() === "boolean" && typeof backendConnected === "function"
      ? backendConnected(state.thread || (id ? { id } : null))
      : available === true;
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
    resetWindowedTranscriptState();
    state.turns.clear();
    state.transcriptEvents.clear();
    state.partialItems.clear();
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
      // 与主面板 refreshMarkdown 保持一致：冷启动纯文本占位升级正式 Markdown 属于一次性初始化切换，
      // 禁用底部收缩缓冲吸收（allowShrinkAbsorb: false），防止侧边/子代理面板底部残留空白。
      withStableMessageLayout(messagesEl, runRefresh, {
        follow: state.followMessages && !(callbacks.isComposerCollapsed?.() === true),
        allowShrinkAbsorb: false,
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

  const triggerReachedBottomRead = () => {
    const id = currentThreadId();
    if (windowController.mode === WINDOW_MODES.DETACHED) return;
    if (capabilities.readReceipts && isPaneLayoutActive() && id && !isPaneActiveThread()) {
      if (callbacks.onReachedBottomRead) callbacks.onReachedBottomRead(id);
      else void markVisibleThreadRead(id, { pane }).catch(() => {});
    }
  };

  // 用户要求流式输出期间手动滚动（尤其鼠标滚轮上滚）立即接管阅读位置，不再被自动拉回最新内容：
  // 统一交由 ui/scroll-follow.js 的 createAutoFollowScroller 承载手势脱附、24px（约 1 行正文高度）方向感知重吸附
  // （与 100px“回到底部”按钮阈值解耦）、250ms 上滚保护期、越界钳制与内层嵌套滚动判定；
  // 并在同一手势管线内先联动移动端输入区折叠/展开，再做贴底复核，消除同元素多监听器的顺序竞争。
  scrollFollow = createAutoFollowScroller(messagesEl, {
    reengageThresholdPx: 24,
    upwardHoldMs: 250,
    initialFollow: initialFollowMessages,
    checkNested: true,
    listenKeys: true,
    signal: lifecycleAbort.signal,
    isActive: isPaneLayoutActive,
    isBlockedFromReengage: () => callbacks.isComposerCollapsed?.() === true
      || windowController.mode === WINDOW_MODES.DETACHED,
    shouldIgnoreGesture: taskPlanScrollHandled,
    consumeProgrammaticScroll: node => widthAnchor.consumeProgrammaticScroll(node),
    onProgrammaticScrollConsumed: () => {
      updateScrollControl();
      scheduleWindowSyncOnScroll();
    },
    onGesture: ({ deltaY }) => {
      const res = callbacks.onScrollConversation?.(deltaY);
      return { extraTolerance: res?.expandedNow ? 6 : 0 };
    },
    onDisengage: () => {
      widthAnchor.onUserScroll();
      decayScrollShrinkBufferOnUserScroll(messagesEl);
      updateScrollControl();
    },
    onReengage: () => {
      releaseLiveTailAnchorPin({ scheduleSync: true });
      updateScrollControl();
      triggerReachedBottomRead();
    },
    onBottomScrollWhileBlocked: () => {
      // 移动端松手惯性滑到底部时已确认到达底边阈值；展开输入区同步增加 --composer-toolbar-gap(6px) 时
      // 不应因额外 6px 视口缩窄反推回非跟随，直接恢复贴底跟随并由本次 onReengage 统一上报一次已读。
      if (windowController.mode === WINDOW_MODES.DETACHED) return;
      callbacks.onExpandComposerAtBottom?.();
    },
    onScroll: ({ scrollingUp }) => {
      if (scrollingUp) decayScrollShrinkBufferOnUserScroll(messagesEl);
      releaseLiveTailAnchorPin({ scheduleSync: false });
      widthAnchor.onUserScroll();
      updateScrollControl();
      scheduleWindowSyncOnScroll();
      schedulePaneHistoryLoad(scrollingUp);
      callbacks.onUserScroll?.();
    }
  });
  scrollFollow.syncTop(initialHistoryScrollTop);

  // 监听跨轮划词选区与直接滚动事件：选区变化同步 Pin 防虚拟卸载，滚动 rAF 节流联动视口窗口重绘。
  if (typeof document !== "undefined" && typeof document.addEventListener === "function") {
    document.addEventListener("selectionchange", handleSelectionChange, { signal: lifecycleAbort.signal });
  }
  messagesEl?.addEventListener?.("scroll", handleViewportScroll, { passive: true, signal: lifecycleAbort.signal });

  if (scrollToBottomBtn) {
    scrollToBottomBtn.onclick = () => {
      if (disposed) return;
      if (windowController.mode === WINDOW_MODES.DETACHED && typeof dataController.returnToLiveTail === "function") {
        void dataController.returnToLiveTail({ smooth: false });
        return;
      }
      callbacks.onBeforeScrollToBottom?.();
      releaseLiveTailAnchorPin({ scheduleSync: true });
      scrollFollow.setFollow(true);
      clearScrollShrinkBuffer(messagesEl);
      widthAnchor.invalidate();
      const beforeTop = messagesEl.scrollTop;
      scrollFollow.scrollToBottom({ force: true });
      widthAnchor.noteProgrammaticScroll(messagesEl, beforeTop);
      updateScrollControl();
      triggerReachedBottomRead();
    };
  }

  taskPlanScroll = mountTaskPlanScroll(messagesEl, {
    getScope: () => JSON.stringify([activeScope(), currentThreadId(), capabilities.fixedThread ? paneId : state.bindingEpoch]),
    onConversationScroll: (delta, meta) => {
      // 统一经 scrollFollow.handleExternalUserScroll 原子化处理方向脱附、输入区联动与贴底重吸附；
      // messagesEl.scrollTop 写入统一归口 task-plan-scroll.js，避免双写或时序竞争。
      const forwardDelta = Number.isFinite(meta?.totalDelta)
        ? meta.totalDelta
        : (delta || (meta?.atBottomDown ? (meta.remaining || 0) : 0));
      scrollFollow.handleExternalUserScroll({
        delta: forwardDelta,
        used: delta,
        after: meta?.after ?? null,
        atBottomDown: meta?.atBottomDown === true
      });
    }
  });

  // 面板级单一事件委托：用一套监听覆盖 .tool-output 与 .turn-plan 全部子滚动区，零节点常驻 ResizeObserver。
  delegatedSubScrollers = attachDelegatedScrollFollow(messagesEl, {
    selector: ".tool-output, .turn-plan",
    defaultThresholdPx: 8,
    isActive: isPaneLayoutActive,
    shouldIgnoreGesture: taskPlanScrollHandled,
    signal: lifecycleAbort.signal
  });

  // 统一视口生命周期状态机（PaneViewportController）：
  // 将 open / setVisible / setWorkspaceVisible / ResizeObserver / restoreTranscript 五条入口的
  // 隐藏保位、清缓冲、复显恢复与子滚动区恢复全部收口到 captureViewportHidden 与 restoreViewportScroll 两个幂等方法。
  let lastObservedClientHeight = 0;
  let layoutWasHidden = !isElementLayoutVisible(messagesEl);

  function captureViewportHidden({ syncLiveStore = false } = {}) {
    if (isElementLayoutVisible(messagesEl) && !layoutWasHidden) {
      const anchor = !state.followMessages ? visibleMessageAnchor(messagesEl) : null;
      state.historyScrollTop = messagesEl.scrollTop;
      state.savedAnchor = anchor?.key ? { key: anchor.key, offset: anchor.offset } : null;
    }
    if (syncLiveStore) dataController.syncLiveStore();
    clearScrollShrinkBuffer(messagesEl);
    lastObservedClientHeight = 0;
    layoutWasHidden = true;
    scrollFollow?.markHidden();
    delegatedSubScrollers?.clearTouch();
    markTrackedScrollersHiddenIn(messagesEl, ".tool-output, .turn-plan");
  }

  function restoreViewportScroll({ anchor = null, scrollTop = null, force = false } = {}) {
    const targetAnchor = anchor ?? state.savedAnchor;
    const targetScrollTop = Number.isFinite(scrollTop) ? scrollTop : state.historyScrollTop;
    if (!isPaneLayoutActive() || !isElementLayoutVisible(messagesEl)) {
      if (Number.isFinite(scrollTop)) state.historyScrollTop = scrollTop;
      if (anchor !== null) state.savedAnchor = anchor?.key ? { key: anchor.key, offset: anchor.offset } : null;
      layoutWasHidden = true;
      return false;
    }
    clearScrollShrinkBuffer(messagesEl);
    const beforeTop = messagesEl.scrollTop;
    if (state.followMessages) {
      scrollFollow?.scrollToBottom({ force: false });
    } else {
      const anchorNode = targetAnchor?.key ? state.renderedItems.get(targetAnchor.key)?.node : null;
      if (anchorNode?.isConnected && anchorNode.getBoundingClientRect().height) {
        const delta = anchorNode.getBoundingClientRect().top - messagesEl.getBoundingClientRect().top - targetAnchor.offset;
        if (Math.abs(delta) >= 0.5) messagesEl.scrollTop += delta;
      } else if (Number.isFinite(targetScrollTop)) {
        const maxTop = Math.max(0, messagesEl.scrollHeight - messagesEl.clientHeight);
        const clamped = Math.max(0, Math.min(maxTop, targetScrollTop));
        if (Math.abs(messagesEl.scrollTop - clamped) >= 0.5) messagesEl.scrollTop = clamped;
      }
    }
    state.savedAnchor = null;
    layoutWasHidden = false;
    widthAnchor.noteProgrammaticScroll(messagesEl, beforeTop, {
      force: force || Math.abs(messagesEl.scrollTop - beforeTop) >= 0.5
    });
    state.historyScrollTop = messagesEl.scrollTop;
    lastObservedClientHeight = messagesEl.clientHeight;
    restoreTrackedScrollersIn(messagesEl, ".tool-output, .turn-plan");
    if (!state.followMessages) widthAnchor?.scheduleRefresh?.();
    updateScrollControl();
    return true;
  }

  if (typeof ResizeObserver === "function") {
    resizeObserver = new ResizeObserver(() => {
      // 主导航切页或响应式 CSS 隐藏导致 0x0 时统一经 captureViewportHidden 清理缓冲与基线，
      // 复显时再统一经 restoreViewportScroll 恢复 .messages 与全部子滚动区。
      if (disposed || !isElementLayoutVisible(messagesEl)) {
        if (!disposed) captureViewportHidden();
        return;
      }
      if (!isPaneLayoutActive()) return;
      callbacks.onResize?.();
      if (layoutWasHidden) {
        restoreViewportScroll({ force: true });
        composerController?.onResize?.();
        schedulePaneHistoryLoad();
        return;
      }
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
        const afterMaxScrollTop = Math.max(0, messagesEl.scrollHeight - nextClientHeight);
        const clampedToBottomBeforeCallback = Number.isFinite(prevHistoryTop)
          && messagesEl.scrollTop < prevHistoryTop - 0.5
          && Math.abs(messagesEl.scrollTop - afterMaxScrollTop) <= 1;
        if (state.followMessages && !(callbacks.isComposerCollapsed?.() === true)) {
          const beforeTop = messagesEl.scrollTop;
          if (afterMaxScrollTop - beforeTop >= 0.5 || bufferChanged || clampedToBottomBeforeCallback) {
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
      scheduleWindowSyncOnScroll();
      schedulePaneHistoryLoad();
      ensureUserMessageNav(); userMessageNav?.refresh?.();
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

  function clearRenderedDomState({ clearTurnPlans = false } = {}) {
    for (const activity of state.renderedActivities.values()) {
      for (const group of activity?.commandGroups?.values?.() || []) {
        group?.commandGroupState?.cancelTransition?.();
      }
    }
    for (const entry of state.renderedItems.values()) {
      entry.node?.messageActionBinding?.dispose?.();
    }
    state.renderedItems.clear();
    state.renderedTurns.clear();
    state.renderedActivities.clear();
    if (clearTurnPlans) {
      for (const view of state.turnPlanNodes.values()) view?.resizeObserver?.disconnect?.();
      state.turnPlanNodes.clear();
    }
  }

  function resetPaneTransientFields({ clearVersions = true } = {}) {
    clearPendingStreamItems();
    inFlightHydrateTasks.clear();
    inFlightBlobPromises.clear();
    clearScrollShrinkBuffer(messagesEl);
    scrollFollow?.reset({ follow: true, top: 0 });
    delegatedSubScrollers?.clearTouch();
    initialFollowMessages = true;
    initialHistoryScrollTop = 0;
    const currentlyVisible = isElementLayoutVisible(messagesEl);
    lastObservedClientHeight = currentlyVisible ? messagesEl.clientHeight : 0;
    layoutWasHidden = !currentlyVisible;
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
      windowController.setOlderCursor(null);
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
      resetWindowedTranscriptState();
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
    composerController?.onRebind?.({ expectDraftRestore: true });
    navRetryAt = 0; userMessageNav?.onSessionChanged?.();
    return {
      bindingEpoch: state.bindingEpoch,
      bindingToken: state.bindingToken,
      threadId: nextThreadId
    };
  }

  function bumpBinding({ resetToken = true, expectDraftRestore = resetToken !== false } = {}) {
    if (disposed || capabilities.fixedThread) return null;
    dataController.abortReads("会话绑定代次变更");
    state.bindingEpoch += 1;
    if (resetToken) state.bindingToken = randomId();
    root.dataset.bindingEpoch = String(state.bindingEpoch);
    composerController?.onRebind?.({ expectDraftRestore });
    return { bindingEpoch: state.bindingEpoch, bindingToken: state.bindingToken };
  }

  function clearBinding({ keepVersion = false, resetToken = false } = {}) {
    if (disposed || capabilities.fixedThread) return null;
    const released = releaseOwnedLease();
    dataController.rebindThread("");
    resetWindowedTranscriptState();
    clearStreamPacer(streamKeyPrefix);
    clearRenderedDomState({ clearTurnPlans: true });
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
    composerController?.onRebind?.({ expectDraftRestore: true });
    navRetryAt = 0; userMessageNav?.onSessionChanged?.();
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
    resetWindowedTranscriptState();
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
    if (cursor !== undefined) windowController.setOlderCursor(cursor ?? null);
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
    olderCursor = null,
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
    windowController.setOlderCursor(olderCursor ?? null);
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
    windowController,
    getWindowController: () => windowController,
    getRenderedTurnNode,
    onTranscriptRender,
    jumpToTurn: options => (typeof dataController.jumpToTurn === "function"
      ? dataController.jumpToTurn(options)
      : Promise.resolve({ ok: false, reason: "unsupported" })),
    returnToLiveTail: options => (typeof dataController.returnToLiveTail === "function"
      ? dataController.returnToLiveTail(options)
      : Promise.resolve({ ok: false, reason: "unsupported" })),
    get composerScroll() { return composerController?.composerScroll || null; },
    get composer() { return composerController; },
    get composerController() { return composerController; },
    get userMessageNav() { return userMessageNav; },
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
      if (!isPaneLayoutActive() || !isElementLayoutVisible(messagesEl)) return false;
      // 输入区展开（reveal -> 1）会同步恢复 6px 的 --composer-toolbar-gap，额外放宽 6px 容差避免临界距底漏吸附。
      return scrollFollow.recheckAtBottom({ extraTolerance: 6, reason: "recheck" });
    },
    setHistoryScrollTop,
    restoreViewportScroll,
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
    onHydrate: handleHydrateToolOutput,
    getPendingHydration,
    performNavigationScroll,
    scrollToVirtualTurn,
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
            try {
              if (!receiptEvent.editHandoff || receiptEvent.editHandoff.needsFullSelect) {
                if (typeof callbacks.onForceSelectThread === "function") await callbacks.onForceSelectThread(id);
                else await dataController.reloadThread();
              } else {
                await dataController.reloadThread();
              }
            } catch {}
            finally {
              if (!disposed) {
                composerController?.updateComposer?.();
                if (currentThreadId() === id) schedulePaneMessages();
              }
            }
            break;
          }
          if (receiptEvent.action === "editMessage" && !receiptEvent.completed && receiptEvent.editFailedAfterRevert) {
            try {
              if (typeof callbacks.onForceSelectThread === "function") await callbacks.onForceSelectThread(id);
              else await dataController.reloadThread();
            } catch {}
            finally {
              if (!disposed) {
                composerController?.updateComposer?.();
                if (currentThreadId() === id) schedulePaneMessages();
              }
            }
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
              finally {
                finishSync();
                if (!disposed) {
                  composerController?.updateComposer?.();
                  if (currentThreadId() === id) schedulePaneMessages();
                }
              }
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
      const id = currentThreadId();
      const paneOnline = registerMain
        ? getConnected()
        : (typeof backendConnected === "function" ? backendConnected(state.thread || (id ? { id } : null)) : getConnected());
      if (opened && paneOnline && !dataController.isEnded() && capabilities.poll) {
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
        ensureUserMessageNav(true);
        userMessageNav?.refresh?.();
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
          const savedScrollTop = state.historyScrollTop;
          const liveAnchor = !state.followMessages ? getLiveThreadStore(scope, id)?.anchor || null : null;
          doRenderMessages(true);
          restoreViewportScroll({ anchor: liveAnchor, scrollTop: savedScrollTop, force: true });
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
        captureViewportHidden({ syncLiveStore: true });
        visible = false;
        dataController.stopPolling();
        clearPendingStreamItems();
        cancelWindowSyncFrame();
        // 隐藏面板时清空该面板的 StreamTextPacer 陈旧游标，避免切回标签后大段重播打字机或终态闪回退字。
        clearStreamPacer(streamKeyPrefix);
        if (messageFrame != null && typeof cancelAnimationFrame === "function") {
          cancelAnimationFrame(messageFrame);
          messageFrame = null;
        }
        if (historyLoadFrame != null && typeof cancelAnimationFrame === "function") {
          cancelAnimationFrame(historyLoadFrame);
          historyLoadFrame = null;
        }
        composerController?.onHidden?.();
        userMessageNav?.onSessionChanged?.();
        paneCloseOwnedMediaPreview();
        syncPresence();
        return;
      }
      visible = true;
      if (!id) {
        if (layoutWasHidden && isPaneLayoutActive() && isElementLayoutVisible(messagesEl)) {
          restoreViewportScroll({ force: true });
        }
        return;
      }
      if (capabilities.readReceipts) dataController.setPendingOpenRead(true);
      syncReceiptNotices();
      // 标签恢复可见：合并隐藏期间累积数据，1 帧内恢复展示，并统一经 restoreViewportScroll 还原阅读位置与子滚动区。
      const savedScrollTop = state.historyScrollTop;
      const restoreAnchor = state.savedAnchor || (!state.followMessages && scope && id ? getLiveThreadStore(scope, id)?.anchor || null : null);
      dataController.pullStateFromLiveStore();
      seedStreamPacerFromTurns(state.turns, streamKeyPrefix, state.renderedItems);
      composerController?.onVisible?.();
      doRenderMessages(state.pendingScrollKeep);
      ensureUserMessageNav(); userMessageNav?.refresh?.();
      restoreViewportScroll({ anchor: restoreAnchor, scrollTop: savedScrollTop, force: true });
      syncPresence();
      syncTabState(true);
      if (opened && !dataController.isEnded() && capabilities.poll) {
        void dataController.reloadThread().catch(() => {});
        dataController.schedulePoll();
        dataController.maybeCheckPendingCompaction();
      }
      if (capabilities.readReceipts && windowController.mode !== WINDOW_MODES.DETACHED
          && state.historyInitialized && !state.historyError
          && !state.transcriptChecking && !isPaneActiveThread() && state.thread?.hasUnreadTurn === true && id) {
        dataController.setPendingOpenRead(false);
        if (callbacks.onReachedBottomRead) callbacks.onReachedBottomRead(id, { opened: true });
        else void markVisibleThreadRead(id, { opened: true, pane }).catch(() => {});
      }
    },
    setWorkspaceVisible(nextVisible) {
      const target = nextVisible === true;
      if (disposed || workspaceVisible === target) return;
      if (!target) {
        captureViewportHidden();
        workspaceVisible = false;
        syncGoalLiveTimer();
        return;
      }
      workspaceVisible = true;
      if (visible) restoreViewportScroll({ force: true });
      syncGoalLiveTimer();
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
      cancelWindowSyncFrame();
      if (typeof document !== "undefined" && typeof document.removeEventListener === "function") {
        document.removeEventListener("selectionchange", handleSelectionChange);
      }
      messagesEl?.removeEventListener?.("scroll", handleViewportScroll);
      windowController.reset();
      windowSpacers.clear();
      transcriptRenderListeners.clear();
      lastWindowPlan = null;
      lastRenderedTurnList = [];
      pendingJumpTargetTurnId = null;
      pendingJumpTargetScroll = true;
      lastProgrammaticJumpTop = null;
      shrinkBackfillCount = 0;
      inShrinkBackfillFrame = false;
      inFlightHydrateTasks.clear();
      inFlightBlobPromises.clear();
      releasePaneSidePresence(paneId);
      if (streamKeyPrefix) unregisterStreamPacerListener(paneId);
      clearStreamPacer(streamKeyPrefix);
      unregisterActivityMap(state.renderedActivities);
      for (const activity of state.renderedActivities.values()) {
        for (const group of activity?.commandGroups?.values?.() || []) {
          group?.commandGroupState?.cancelTransition?.();
        }
      }
      for (const cached of state.renderedItems.values()) {
        cached.node?.messageActionBinding?.dispose?.();
      }
      for (const view of state.turnPlanNodes.values()) {
        view?.resizeObserver?.disconnect?.();
      }
      state.renderedItems.clear();
      state.renderedTurns.clear();
      state.renderedActivities.clear();
      state.turnPlanNodes.clear();
      composerController?.dispose?.();
      composerController = null;
      userMessageNav?.dispose?.();
      userMessageNav = null; navLoading = false; navRetry = 0; navRetryAt = 0;
      taskPlanScroll?.dispose?.();
      taskPlanScroll = null;
      delegatedSubScrollers?.dispose?.();
      delegatedSubScrollers = null;
      if (scrollFollow) {
        initialFollowMessages = scrollFollow.follow;
        initialHistoryScrollTop = scrollFollow.lastTop;
        scrollFollow.dispose();
        scrollFollow = null;
      }
      resizeObserver?.disconnect?.();
      resizeObserver = null;
      widthAnchor?.dispose?.();
      widthAnchor = null;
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
      onOpenFile: (path, line, targetOptions) => callbacks.onOpenFile?.(path, line, targetOptions)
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
  const isDesktopMainForNav = () => !disposed && visible && paneMode === "main"
    && !state.creating && (typeof matchMedia !== "function" || matchMedia("(min-width:761px)").matches);
  // ARCH-R10：桌面主会话按需加载消息导航；失败清状态、规范中文提示并支持 ?retry= 重试。
  function ensureUserMessageNav(force = false) {
    if (userMessageNav || navLoading || !root || !messagesEl || !state.turns.size || !isDesktopMainForNav()) return;
    if (!force && Date.now() < navRetryAt) return;
    navLoading = true;
    const n = navRetry;
    void (n > 0 ? import(`./user-message-nav.js?retry=${n}`) : import("./user-message-nav.js")).then(mod => {
      if (disposed || userMessageNav || typeof mod?.createUserMessageNav !== "function") return;
      navRetry = 0; navRetryAt = 0;
      userMessageNav = mod.createUserMessageNav({
        hostEl: root, messagesEl, getThreadId: () => currentThreadId(), getOwnerScope: () => activeScope(),
        getTurns: () => state.turns, getTurnNode: turnId => getRenderedTurnNode(turnId),
        jumpToTurn: jumpOptions => pane.jumpToTurn(jumpOptions),
        onBeforeScrollNavigate: () => { scrollFollow?.setFollow?.(false); setFollowMessages(false); },
        performNavigationScroll, scrollToVirtualTurn, isDesktopMain: isDesktopMainForNav
      });
      userMessageNav.mount(); userMessageNav.refresh?.();
    }).catch(() => {
      navRetry += 1; navRetryAt = Date.now() + 5000;
      if (!disposed && isDesktopMainForNav()) notice("消息导航加载失败，请稍后重试。", true);
    }).finally(() => { navLoading = false; });
  }
  if (paneMode === "main" && root && messagesEl) onTranscriptRender(() => { ensureUserMessageNav(); userMessageNav?.refresh?.(); });
  syncSubagentMetaBar(); constructed = true;
  if (!registerMain && composerController) composerController.updateComposer?.();
  return pane;
}
