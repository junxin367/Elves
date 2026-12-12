// 输入区入口桥接与共享外设：
// 发送/停止/占用/按钮与横幅更新已完全统一至 session-composer.js + session-send-controller.js + session-aux-controller.js；
// 本模块仅保留主面板 updateComposer 路由、异常回执“放弃等待”定时刷新、移动端输入区滚动折叠挂载与主会话统计轮询。

import { $ } from "../../ui/dom.js";
import { activePopup } from "../../ui/popup.js";
import { nestedVerticalScrollCanConsume } from "../../ui/scroll-follow.js";
import * as actionGuards from "../../core/action-guards.js";
import {
  getMainConversationPane, getMainPaneComposer, getMainPaneRef, readMainComposerState, readMainSessionState
} from "../../core/pane-registry.js";
import { getBusy, getConnected, getPageLeaving, session, getStopping } from "../../core/state.js";
import { api } from "../api.js";
import { compactionLocked } from "../conversation/compaction.js";
import { pending } from "../conversation/pending-state.js";
import { receiptActivityForThread, receiptInView } from "../conversation/receipt-context.js";
import { taskPlanScrollHandled } from "../conversation/task-plan-scroll.js";
import { editingMessage } from "../messages/message-edit.js";
import { editingQueuedMessage } from "../queue/state.js";
import {
  activeBackend, antigravityThreadId, claudeThreadId, conversationBackend, isActiveThread, privateInputScope, threadReadOnly
} from "../session/capabilities.js";
import { activeInstanceId, conversationInstanceId, sessionInstanceEnabled } from "../session/instances.js";
import { currentThreadDisplay } from "../session/thread-cache.js";
import { rememberThreadDisplay } from "../session/thread-display.js";
import { threadDeleted, threadDeletionLocked } from "../sidebar/deletion-state.js";
import { isThreadOwnedElsewhere } from "./composer-rules.js";
import {
  composerMetricsContext, composerMetricsHasTurn, composerMetricsLatestTurn, composerMetricsState,
  normalizeComposerMetrics, renderComposerMetrics, resetComposerMetrics, setComposerMetricsState
} from "./metrics.js";
import { focusPromptEditor, resizeComposerInput } from "./prompt-editor.js";
import {
  claudeGiveUpDelayMs, clearPendingFeedbackTimer, pendingFeedbackReady, setPendingFeedbackTimer
} from "./send-state.js";

export function syncPendingFeedbackTimer() {
  clearPendingFeedbackTimer();
  const record = pending;
  if (!session || getPageLeaving() || document.hidden || !record || !receiptInView(record)
      || record.deviceId !== session.device.id || record.invalid || record.recoveryUnavailable
      || !pendingFeedbackReady(record)
      || !(["send", "editMessage"].includes(record.action)
        && (claudeThreadId(record.payload?.threadId) || antigravityThreadId(record.payload?.threadId)))) return;
  // 只更新已经出现的异常提示上的“放弃等待”按钮，不为正常在途的请求设置界面计时器。
  const remaining = record.time + claudeGiveUpDelayMs - Date.now();
  if (!Number.isFinite(remaining) || remaining <= 0) return;
  const version = readMainSessionState().selectionVersion, scope = privateInputScope(session);
  setPendingFeedbackTimer(setTimeout(() => {
    setPendingFeedbackTimer(null);
    if (getPageLeaving() || document.hidden || pending !== record
        || version !== readMainSessionState().selectionVersion
        || scope !== privateInputScope(session)) return;
    updateComposer();
  }, remaining));
}

export function updateComposer(options = {}) {
  getMainPaneComposer()?.updateComposer?.(options);
}

// ARCH-003 / UI-010 主会话输入区集中式操作门禁桥接：
// 统一从主面板状态、连接态、实例启用态、删除锁定、只读、在途回执活动、编辑态与排队状态构造 ActionGuardSnapshot
// 并委托给 core/action-guards.js，供 scheduled-message.js、主输入区与 + 菜单共用同一份真相源，
// 确保在「删除锁定 / 实例停用 / 额度受限 + 存在排队消息 / 队列暂停 / 正在运行」等复合场景下完全同源。
export function buildMainComposerGuardSnapshot(overrides = {}) {
  const sessionState = readMainSessionState();
  const mainComposer = getMainPaneComposer();
  const composerState = mainComposer?.state
    || (typeof readMainComposerState === "function" ? readMainComposerState() : {});
  const creating = sessionState.creating === true;
  const selectedId = creating ? "" : (sessionState.selectedId || "");
  const thread = !creating && sessionState.thread && (!selectedId || sessionState.thread.id === selectedId)
    ? sessionState.thread
    : null;
  // 回归防护（P1-2）：新建会话时 thread 与 selectedId 均为空，先调 conversationInstanceId(null) 会按默认 codex 返回 "codex:local"
  // 并短路 activeInstanceId()，导致停用 codex:local 后新建 Claude/Antigravity 会话被误判为实例停用；
  // 须优先解析 activeBackend() 与 activeInstanceId()，仅在不可用或返回空字符串时回退。
  const backend = creating
    ? ((typeof activeBackend === "function" ? activeBackend() : "")
      || (typeof conversationBackend === "function" ? conversationBackend(null) : "codex"))
    : (thread?.backend
      || (selectedId && claudeThreadId(selectedId) ? "claude"
        : selectedId && antigravityThreadId(selectedId) ? "antigravity"
        : "codex"));
  const instanceId = (typeof activeInstanceId === "function" ? activeInstanceId() : "")
    || (typeof conversationInstanceId === "function"
      ? conversationInstanceId(thread || (selectedId ? { id: selectedId } : (creating && backend ? { backend } : null)))
      : "");
  const instanceEnabled = typeof actionGuards.resolveInstanceEnabledFlag === "function"
    ? actionGuards.resolveInstanceEnabledFlag(instanceId, sessionInstanceEnabled)
    : (!instanceId || typeof sessionInstanceEnabled !== "function" || sessionInstanceEnabled(instanceId) !== false);
  const deleting = !creating && Boolean(selectedId && (
    (typeof threadDeletionLocked === "function" && threadDeletionLocked(selectedId))
    || (typeof threadDeleted === "function" && threadDeleted(selectedId))
  ));
  const activity = !creating && selectedId && typeof receiptActivityForThread === "function"
    ? receiptActivityForThread(selectedId)
    : null;
  const readOnly = Boolean(
    session?.readOnly === true
    || thread?.readOnly === true
    || (typeof threadReadOnly === "function" && threadReadOnly(selectedId))
  );
  const ownedElsewhere = Boolean(
    thread && typeof isThreadOwnedElsewhere === "function" && isThreadOwnedElsewhere(thread)
  );
  const compacting = !creating && Boolean(
    selectedId && typeof compactionLocked === "function" && compactionLocked(selectedId)
  );
  const selectedScheduledAt = !composerState.selectedGoal
    && Number.isSafeInteger(composerState.selectedScheduledAt)
    && composerState.selectedScheduledAt > 0
    ? composerState.selectedScheduledAt
    : null;
  const promptEl = getMainPaneRef("prompt");
  const permissionsBtn = getMainPaneRef("permissionsBtn");
  const draftText = typeof promptEl?.value === "string"
    ? promptEl.value
    : (typeof promptEl?.textContent === "string" ? promptEl.textContent : "");
  const hasAttachments = mainComposer?.attachments?.hasAttachments?.() === true;
  const hasQuotes = Boolean(
    (Array.isArray(composerState.quotedReferences) && composerState.quotedReferences.length > 0)
    || (Array.isArray(composerState.selectedInlineQuotes) && composerState.selectedInlineQuotes.length > 0)
  );
  const editingQueued = typeof editingQueuedMessage !== "undefined" ? editingQueuedMessage : null;
  const editingMsg = typeof editingMessage !== "undefined" ? editingMessage : null;
  const pendingReceipt = Boolean(typeof pending !== "undefined" && pending && receiptInView(pending));
  const rawSnapshot = {
    thread,
    threadId: selectedId || null,
    connected: Boolean(getConnected()),
    instanceEnabled,
    readOnly,
    ownedElsewhere,
    deleting,
    creating,
    hasThread: Boolean(selectedId && thread),
    backend,
    running: !creating && Boolean(isActiveThread()),
    compacting,
    busySending: Boolean(composerState.sending || getBusy() || activity?.busy),
    busyStopping: Boolean(composerState.stopping || getStopping() || activity?.stopping),
    pendingReceipt,
    quotaLimited: Boolean(thread?.quotaLimited),
    goalMode: Boolean(composerState.selectedGoal),
    scheduling: selectedScheduledAt !== null,
    scheduledAtMs: selectedScheduledAt,
    editingMessage: Boolean(editingMsg),
    editingQueued: Boolean(editingQueued),
    editingQueuedLoading: Boolean(editingQueued?.state === "starting" || editingQueued?.hydrating),
    draftText,
    hasAttachments,
    hasQuotes,
    attachmentsLoading: mainComposer?.attachments?.isLoading?.() === true,
    permissionsSaving: permissionsBtn?.dataset?.saving === "true",
    supportsScheduled: session?.capabilities?.scheduledMessages === true,
    supportsSendMode: session?.capabilities?.sessionSendMode === true
  };
  return typeof actionGuards.buildComposerGuardSnapshot === "function"
    ? actionGuards.buildComposerGuardSnapshot(rawSnapshot, overrides)
    : { ...rawSnapshot, ...overrides };
}

export function evaluateMainComposerGuards(overrides = {}) {
  if (typeof actionGuards.evaluateComposerGuards !== "function") return null;
  return actionGuards.evaluateComposerGuards(buildMainComposerGuardSnapshot(overrides));
}

export function canScheduleMainComposerMessage(overrides = {}) {
  const snapshot = buildMainComposerGuardSnapshot(overrides);
  if (typeof actionGuards.canScheduleMessage === "function") {
    return actionGuards.canScheduleMessage(snapshot);
  }
  // 【向后兼容过渡（计划退役：v0.3.0 或 2026-06-30 前随局部 mock 测试收口至真实 core/action-guards.js 后移除，已在架构优化方向索引退役清理台账登记）】
  return {
    // 与 core/action-guards.js:408 保持三态口径一致：仅明确为 false 时视为实例停用。
    allowed: Boolean(snapshot.supportsScheduled && snapshot.instanceEnabled !== false && snapshot.connected
      && !snapshot.deleting && !snapshot.readOnly
      && !snapshot.creating && snapshot.hasThread && !snapshot.goalMode
      && !snapshot.editingMessage && !snapshot.editingQueued && !snapshot.editingQueuedLoading
      && !snapshot.busySending && !snapshot.busyStopping),
    code: "allowed",
    reason: ""
  };
}

export function canSendMainComposerMessage(overrides = {}) {
  const snapshot = buildMainComposerGuardSnapshot(overrides);
  if (typeof actionGuards.canSendMessage === "function") {
    return actionGuards.canSendMessage(snapshot);
  }
  return {
    allowed: Boolean(snapshot.connected && !snapshot.readOnly && (snapshot.creating || snapshot.hasThread)),
    code: "allowed",
    reason: ""
  };
}

export function canStartMainComposerGoal(overrides = {}) {
  const snapshot = buildMainComposerGuardSnapshot(overrides);
  if (typeof actionGuards.canStartGoal === "function") {
    return actionGuards.canStartGoal(snapshot);
  }
  return {
    allowed: Boolean(snapshot.connected && !snapshot.readOnly && !snapshot.scheduling
      && !snapshot.editingMessage && !snapshot.editingQueued && !snapshot.editingQueuedLoading),
    code: "allowed",
    reason: ""
  };
}

export function mountComposerScroll(refs = null) {
  const form = refs?.form || getMainPaneRef("form");
  const input = form ? $(".composer-input", form) : null;
  const messages = refs?.messages || getMainPaneRef("messages");
  const promptEl = () => refs?.prompt || getMainPaneRef("prompt");
  const skillMenuEl = () => refs?.skillMenu || getMainPaneRef("skillMenu");
  const fileMentionMenuEl = () => refs?.fileMentionMenu || getMainPaneRef("fileMentionMenu");
  const modelMenuEl = () => refs?.modelMenu || getMainPaneRef("modelMenu");
  if (!form || !input || !messages) {
    return { expand() {}, scrollConversation() {}, get collapsed() { return false; }, dispose() {} };
  }
  const externalGestureDriver = refs?.externalGestureDriver === true;
  const mobile = matchMedia("(max-width: 760px)");
  let reveal = 1, touch = null;
  const setReveal = (value, { recheckFollow = true } = {}) => {
    // reveal 仅在移动端（<= 760px）才会折叠为 < 1；跨越 760px 切回桌面端触发 onMediaChange 时
    // mobile.matches 已为 false，因此必须按 reveal < 1 判定原折叠态，确保底部会话同步恢复贴底跟随。
    const wasCollapsed = reveal < 1;
    reveal = Math.max(0, Math.min(1, value));
    if (reveal === 1) input.style.removeProperty("--composer-rows");
    else input.style.setProperty("--composer-rows", `${reveal}fr`);
    input.style.setProperty("--composer-reveal", String(reveal));
    form.style.setProperty("--composer-toolbar-gap", `${Math.round(6 * reveal)}px`);
    input.style.pointerEvents = reveal === 0 ? "none" : "";
    const expandedNow = wasCollapsed && reveal === 1;
    // 输入区从折叠态恢复完全展开（reveal: <1 -> 1）时通知主会话面板复核是否已处于底部并恢复贴底跟随；
    // 由统一手势管线驱动或切会话/显式回底时传 recheckFollow: false，由调用方按单一顺序处理。
    if (recheckFollow && expandedNow) {
      getMainConversationPane()?.recheckFollowAtBottom?.();
    }
    return expandedNow;
  };
  const expand = options => setReveal(1, options);
  const scroll = (delta, target, { recheckFollow = true } = {}) => {
    const prompt = promptEl(), skillMenu = skillMenuEl(), fileMentionMenu = fileMentionMenuEl(), modelMenu = modelMenuEl();
    if (!mobile.matches || !delta || !readMainSessionState().selectedId || readMainSessionState().creating
        || editingMessage || editingQueuedMessage
        || form.classList?.contains("is-compact-for-approval")
        || document.activeElement === prompt || (skillMenu && !skillMenu.hidden)
        || (fileMentionMenu && !fileMentionMenu.hidden) || (modelMenu && !modelMenu.hidden)
        || activePopup || document.querySelector("dialog[open]") || $(".workspace")?.classList.contains("sidebar-open")) {
      return { expandedNow: false };
    }
    if (nestedVerticalScrollCanConsume(target, messages, delta)) return { expandedNow: false };
    if (delta < 0) {
      if (messages.scrollTop <= 0 || messages.scrollHeight <= messages.clientHeight + 1) return { expandedNow: false };
      if (!externalGestureDriver) getMainConversationPane()?.setFollowMessages?.(false);
    }
    const distance = Math.max(160, input.firstElementChild.scrollHeight * 2);
    const expandedNow = setReveal(reveal + delta / distance, { recheckFollow });
    return { expandedNow };
  };
  const onWheel = event => {
    if (event.ctrlKey || event.defaultPrevented || taskPlanScrollHandled(event) || Math.abs(event.deltaX) > Math.abs(event.deltaY)) return;
    const unit = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? messages.clientHeight : 1;
    scroll(event.deltaY * unit, event.target);
  };
  const onTouchStart = event => {
    touch = event.touches.length === 1 ? { x: event.touches[0].clientX, y: event.touches[0].clientY } : null;
  };
  const onTouchMove = event => {
    const previous = touch;
    onTouchStart(event);
    if (!previous || !touch || event.defaultPrevented || taskPlanScrollHandled(event)) return;
    const delta = previous.y - touch.y;
    if (Math.abs(delta) >= Math.abs(previous.x - touch.x)) scroll(delta, event.target);
  };
  const onTouchEnd = () => { touch = null; };
  const onFormClick = event => {
    if (reveal < 1 && event.target === form) {
      expand();
      focusPromptEditor(promptEl(), { intent: "user-edit", requireFocusGuard: false });
    }
  };
  const onMediaChange = () => { touch = null; expand(); resizeComposerInput(); };
  // 生产路径由 conversation-pane 的单一 createAutoFollowScroller 手势管线统一驱动，避免同元素重复注册监听引发顺序竞争。
  if (!externalGestureDriver) {
    messages.addEventListener("wheel", onWheel, { passive: true });
    messages.addEventListener("touchstart", onTouchStart, { passive: true });
    messages.addEventListener("touchmove", onTouchMove, { passive: true });
    messages.addEventListener("touchend", onTouchEnd, { passive: true });
    messages.addEventListener("touchcancel", onTouchEnd, { passive: true });
  }
  form.addEventListener("focusin", expand);
  form.addEventListener("click", onFormClick);
  mobile.addEventListener("change", onMediaChange);
  return {
    expand,
    // 统一手势管线与任务清单交接只按实际进入会话的位移联动输入区，返回本次是否刚从折叠态展开。
    scrollConversation: (delta, options = { recheckFollow: false }) => scroll(delta, messages, options),
    get collapsed() { return mobile.matches && reveal < 1; },
    dispose() {
      if (!externalGestureDriver) {
        messages.removeEventListener("wheel", onWheel);
        messages.removeEventListener("touchstart", onTouchStart);
        messages.removeEventListener("touchmove", onTouchMove);
        messages.removeEventListener("touchend", onTouchEnd);
        messages.removeEventListener("touchcancel", onTouchEnd);
      }
      form.removeEventListener("focusin", expand);
      form.removeEventListener("click", onFormClick);
      mobile.removeEventListener("change", onMediaChange);
    }
  };
}

export function syncComposerMetrics(metricsNode = null) {
  const targetNode = metricsNode || getMainPaneRef("metricsNode");
  if (!targetNode) return;
  const context = composerMetricsContext();
  if (!context) { resetComposerMetrics(); return; }
  const usageVersion = readMainSessionState().tokenUsageVersion;
  if (composerMetricsState?.key !== context.key) {
    resetComposerMetrics();
    const saved = currentThreadDisplay()?.sessionMetrics;
    setComposerMetricsState({
      key: context.key, value: saved?.source === context.source ? normalizeComposerMetrics(saved) : null,
      checkedAt: 0, pending: false, controller: null, timer: null, fingerprint: "", retryAt: 0,
      usageVersion, usageSignalAt: 0, refreshAt: 0, wasActive: false, settleTurnId: "", settleDelays: []
    });
  }
  const state = composerMetricsState, active = isActiveThread(), latestTurnId = composerMetricsLatestTurn(state)?.id || "";
  const fingerprint = JSON.stringify([latestTurnId || undefined, active]);
  const now = Date.now();
  // 用户要求按方案 A 仅优化统计拉取时机，不混用上下文占用（used/size），也不清空上一轮快照。
  // 1) 轮次从执行中转为结束时，若首次拉取早于原生转录落盘（缺少本轮步数或未反映刚到的用量事件），
  // 在进入 15 秒空闲轮询前最多短补刷 2 次（300ms、1000ms），避免落盘竞态造成 15 秒滞后。
  if (active) {
    state.settleTurnId = ""; state.settleDelays = [];
  } else if (state.wasActive && latestTurnId) {
    state.settleTurnId = latestTurnId; state.settleDelays = [300, 1000];
  } else if (state.settleTurnId && state.settleTurnId !== latestTurnId) {
    state.settleTurnId = ""; state.settleDelays = [];
  }
  state.wasActive = active;
  if (state.fingerprint !== fingerprint) {
    state.fingerprint = fingerprint; state.checkedAt = 0; state.refreshAt = 0;
  }
  // 2) 收到 thread/tokenUsage/updated（单步模型调用完成信号）时，仅防抖 120ms 提前触发 /api/read/sessionMetrics，
  // 跨过原生用量通知与本地转录落盘的毫秒级间隙，避免多步执行中空等剩余 2 秒轮询。
  if (state.usageVersion !== usageVersion) {
    state.usageVersion = usageVersion;
    state.usageSignalAt = now;
    if (state.checkedAt > 0 || state.pending) state.refreshAt = now + 120;
  }
  renderComposerMetrics();
  clearTimeout(state.timer); state.timer = null;
  if (!getConnected()) { state.controller?.abort(); return; }
  if (state.pending) return;
  // 统计只在可见的当前会话后台读取；执行中每 2 秒、空闲每 15 秒，发送与停止均不等待统计。
  const interval = active ? 2000 : 15000;
  const regularDue = state.checkedAt > 0 ? state.checkedAt + interval : now;
  const nextDue = state.refreshAt > 0 ? Math.min(regularDue, state.refreshAt) : regularDue;
  const remaining = Math.max(state.retryAt - now, nextDue - now);
  if (remaining > 0) {
    state.timer = setTimeout(() => { if (composerMetricsState === state) syncComposerMetrics(targetNode); }, remaining);
    return;
  }
  state.pending = true;
  state.refreshAt = 0;
  const controller = new AbortController();
  state.controller = controller;
  void api("/api/read/sessionMetrics", context.payload, undefined, controller.signal, { resourcePriority: "background" })
    .then(result => {
      if (composerMetricsState !== state || state.controller !== controller || controller.signal.aborted
          || composerMetricsContext()?.key !== state.key
          || result?.ok !== true || result.threadId !== context.payload.threadId || result.backend !== context.payload.backend) return;
      const previous = state.value;
      const value = result.metrics?.source === context.source
        ? normalizeComposerMetrics(result.metrics, previous) : null;
      // 新轮次可能先只返回累计、空统计或回退水位过渡期的 totalIncomplete；这时保留上一轮快照，等本轮速度、步数或 Token 实测值到达再替换。
      // 仅当同一轮次自身出现缺口（previous.turnId === value.turnId）时才用 totalIncomplete 撤掉先前总量，避免跨轮过渡冲空底栏。
      const sameTurnAsPrevious = !previous?.turnId || !value?.turnId || previous.turnId === value.turnId;
      const currentTurnId = composerMetricsLatestTurn(state)?.id;
      if (currentTurnId && previous?.turnId === currentTurnId && value?.turnId && value.turnId !== currentTurnId) return;
      // 空轮次占位不是撤销证据：同轮读空不能把上次已确认的速度、步数和累计一起写成空值。
      if (value && ((sameTurnAsPrevious && value.totalIncomplete)
          || !composerMetricsHasTurn(previous) || composerMetricsHasTurn(value))) {
        state.value = value;
        getMainConversationPane()?.applySessionMetrics?.(value, { threadId: result.threadId });
        rememberThreadDisplay({ id: result.threadId, sessionMetrics: value }, { persist: !isActiveThread() });
      }
      state.retryAt = 0;
      const advanced = !!value && (!previous || previous.turnId !== value.turnId
        || value.steps !== previous.steps || value.turnTokens !== previous.turnTokens
        || value.totalTokens !== previous.totalTokens);
      // 原生用量可以先于请求计时入库，或单次读库因 WAL 切换瞬态不可用；每个用量信号最多再补读一次，不按输出字符或轮询时钟更新速度。
      const timingUnavailable = result.metrics?.requestTimingUnavailable === true;
      if (active && context.source !== "claude-native" && state.usageSignalAt > 0
          && state.requestTimingRetry !== state.usageSignalAt && value?.turnId === latestTurnId
          && (value.steps > (value.timedRequests || 0) || timingUnavailable)) {
        state.requestTimingRetry = state.usageSignalAt;
        state.refreshAt = Date.now() + 300;
      }
      if (advanced) state.usageSignalAt = 0;
      if (state.fingerprint === fingerprint && !active && state.settleTurnId === latestTurnId && state.settleDelays.length) {
        const waitingUsageFlush = state.usageSignalAt > 0 && Date.now() - state.usageSignalAt < 150 && !advanced;
        const settled = !!value && value.turnId === latestTurnId
          && typeof value.steps === "number" && composerMetricsHasTurn(value) && !waitingUsageFlush
          && !timingUnavailable
          && (context.source === "claude-native" || value.steps <= (value.timedRequests || 0));
        if (settled) {
          state.settleTurnId = ""; state.settleDelays = [];
        } else {
          const delay = state.settleDelays.shift();
          const retryAt = Date.now() + delay;
          state.refreshAt = state.refreshAt > 0 ? Math.min(state.refreshAt, retryAt) : retryAt;
          if (!state.settleDelays.length) state.settleTurnId = "";
        }
      }
    })
    .catch(() => {
      if (composerMetricsState === state && state.controller === controller && !controller.signal.aborted) {
        state.retryAt = Date.now() + 15000;
        state.refreshAt = 0;
        state.settleTurnId = ""; state.settleDelays = [];
      }
    })
    .finally(() => {
      if (composerMetricsState !== state || state.controller !== controller) return;
      state.checkedAt = !controller.signal.aborted && state.fingerprint === fingerprint ? Date.now() : 0;
      state.pending = false; state.controller = null;
      syncComposerMetrics(targetNode);
    });
}
