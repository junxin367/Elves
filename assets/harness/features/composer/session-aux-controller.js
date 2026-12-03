// 可实例化会话辅助区域控制器（SessionAuxController）：
// 统一承载任意可写会话面板的排队消息、定时消息与时间选择弹窗、目标状态条、
// 待确认回执/压缩/失败恢复横幅、审批区避让挂载与 sessionMetrics 统计轮询。

import { renderQueuedMessageAttachments } from "../../attachments.js";
import { closeComposerMenus, mutate, resolvePending } from "../../core/actions.js";
import { connected, nativeConnectionVersion, session } from "../../core/state.js";
import { recoveryStore } from "../../core/stores.js";
import { randomId } from "../../core/util.js";
import { formatDuration, formatDurationMs } from "../../format.js";
import { recoveryStorageMessage } from "../../recovery-store.js";
import { createButton } from "../../ui/button.js";
import {
  closeDateTimePicker, createDateTimePicker, setDateTimeBounds, setDateTimeInvalid,
  setDateTimeValue
} from "../../ui/datetime.js";
import { confirmAction, createModalDialog } from "../../ui/dialog.js";
import { button, element } from "../../ui/dom.js";
import { icon } from "../../ui/icons.js";
import { notice } from "../../ui/notice.js";
import { closePopup } from "../../ui/popup.js";
import { composerTooltips } from "../../ui/tooltip.js";
import { api, receiptResultState } from "../api.js";
import { renderApprovals } from "../approvals.js";
import {
  compactionLocked, compactionQueueSendReason, currentCompaction, manuallyUnlockCompaction,
  resolveCompactionReceipt
} from "../conversation/compaction.js";
import { savePending } from "../conversation/pending-store.js";
import { receiptById, receiptForPayload } from "../conversation/receipt-registry.js";
import { dismissGoalComposerRecovery } from "../goal/composer.js";
import { applyGoalComposerReceipt } from "../goal/composer-submission.js";
import {
  goalComposerReceiptMessage, goalComposerRecoveries, goalEditBaseline, goalStatusView,
  validGoalEditPayload
} from "../goal/state.js";
import {
  confirmSendDisplay, confirmedSendDisplayFor, finishSendDisplay, rememberSendDisplay
} from "../queue/sent-display.js";
import { queueMessageText } from "../queue/state.js";
import { conversationBackend, privateInputScope } from "../session/capabilities.js";
import { conversationInstanceId } from "../session/instances.js";
import {
  buildSchedulePresets, fitFloatingApprovalArea, isPersistentSideThread, maxScheduledAtMs,
  minScheduledAtMs, scheduleInputValueMs
} from "./composer-rules.js";
import {
  failedInputRecoveries, inputDraftEmpty, matchingDraft, persistInputDraft,
  persistSmallInputRecoveries, recoveryGeneration, storeDraft
} from "./drafts.js";
import {
  composerMetricNumber, composerMetricsCacheCountdown, composerMetricsCompact,
  composerMetricsDetail, composerMetricsDuration, composerMetricsNumber,
  composerMetricsTurnTimings, normalizeComposerMetrics
} from "./metrics.js";
import {
  ensureScheduledPromptSpacing, promptPlainText, promptSelection, setPromptSelection,
  writePromptContent
} from "./prompt-editor.js";
import { scheduledTimeLabel } from "./scheduled-state.js";
import { pendingFeedbackReady } from "./send-state.js";

export function createSessionAuxController({
  pane,
  threadId,
  ownerScope,
  dom,
  state,
  attachments,
  isDisposed,
  isScopeValid,
  isMissing,
  isReadOnly,
  activeThread,
  draftSnapshot,
  rememberDraft,
  restoreDraft,
  updateComposer
}) {
  const { prompt, queuedArea, scheduledArea, goalArea, pendingArea, approvalArea, metricsNode } = dom;

  let scheduleDialog = null;
  let scheduleDialogPromptSelection = null;
  let scheduleDialogRestorePrompt = false;
  let scheduledMessages = [];
  let scheduledLoaded = false;
  let scheduledLoading = false;
  let scheduledReloadPending = false;
  let scheduledController = null;
  let goalActionBusy = false;
  let metricsState = null;
  const queuedBusyIds = new Set();
  const cancellingScheduledIds = new Set();

  // ---- 定时发送时间选择弹窗 ----
  function closeSessionScheduleDialog() {
    closeDateTimePicker({ restoreFocus: false, revert: false });
    if (scheduleDialog?.open) scheduleDialog.close();
  }

  function ensureSessionScheduleDialog() {
    if (scheduleDialog?.isConnected) return scheduleDialog;
    let pickerInput = null;
    const errorEl = element("p", "scheduled-send-error");
    errorEl.setAttribute("role", "status");
    errorEl.setAttribute("aria-live", "polite");
    const modal = createModalDialog({
      title: "定时发送",
      className: "scheduled-send-dialog",
      headClassName: "scheduled-send-heading",
      bodyClassName: "scheduled-send-body",
      footClassName: "scheduled-send-actions",
      closeLabel: "关闭定时发送设置",
      closeOnBackdrop: false,
      removeOnClose: false,
      closeMenusOnOpen: false,
      onRequestClose: () => closeSessionScheduleDialog(),
      onClose: () => {
        closeDateTimePicker({ restoreFocus: false, revert: false });
        errorEl.textContent = "";
        if (pickerInput) setDateTimeInvalid(pickerInput, false);
        const restore = scheduleDialogRestorePrompt ? scheduleDialogPromptSelection : null;
        scheduleDialogPromptSelection = null;
        scheduleDialogRestorePrompt = false;
        if (!isDisposed() && pane.visible && prompt.isConnected && !prompt.disabled) {
          prompt.focus({ preventScroll: true });
          if (restore) setPromptSelection(prompt, restore.start, restore.end, restore);
        }
        return true;
      }
    });
    const { dialog, body, foot } = modal;
    const field = element("div", "scheduled-send-field");
    field.append(element("span", "scheduled-send-label", "发送时间"));
    pickerInput = createDateTimePicker({
      label: "发送时间",
      mode: "datetime",
      size: "md",
      className: "scheduled-send-input",
      presets: buildSchedulePresets(),
      onChange: () => {
        errorEl.textContent = "";
        setDateTimeInvalid(pickerInput, false);
      }
    });
    field.append(pickerInput);
    const hint = element("p", "scheduled-send-hint", "可设置当前时间起未来 24 小时内的时间");
    const cancelBtn = createButton({
      label: "取消",
      accessibleLabel: "取消定时发送设置",
      variant: "text",
      onClick: () => closeSessionScheduleDialog()
    });
    const confirmBtn = createButton({
      label: "确定",
      accessibleLabel: "确认定时发送时间",
      variant: "primary",
      onClick: () => {
        if (!isScopeValid() || isReadOnly()) {
          closeSessionScheduleDialog();
          return;
        }
        const value = scheduleInputValueMs(pickerInput.value);
        if (!value || value <= Date.now() || value > maxScheduledAtMs()) {
          errorEl.textContent = "请选择未来 24 小时内的时间";
          setDateTimeInvalid(pickerInput, true);
          return;
        }
        setDateTimeInvalid(pickerInput, false);
        closeDateTimePicker({ restoreFocus: false, revert: false });
        state.selectedGoal = null;
        state.selectedScheduledAt = value;
        writePromptContent(prompt, promptPlainText(prompt));
        const shift = ensureScheduledPromptSpacing(prompt);
        if (shift && scheduleDialogPromptSelection) {
          scheduleDialogPromptSelection = {
            ...scheduleDialogPromptSelection,
            start: scheduleDialogPromptSelection.start + shift,
            end: scheduleDialogPromptSelection.end + shift
          };
        }
        rememberDraft();
        updateComposer();
        scheduleDialogRestorePrompt = true;
        dialog.close();
      }
    });
    foot.append(cancelBtn, confirmBtn);
    body.append(field, hint, errorEl);
    dialog._sessionScheduleFields = { pickerInput, errorEl, open: modal.open };
    document.body.append(dialog);
    scheduleDialog = dialog;
    return dialog;
  }

  function openSchedulePicker() {
    if (isReadOnly() || session?.capabilities?.scheduledMessages !== true) return;
    if (state.selectedGoal) {
      notice("目标模式不支持定时发送，请先取消目标模式。", true);
      return;
    }
    const selection = prompt ? promptSelection(prompt) : null;
    closeComposerMenus();
    closePopup();
    closeDateTimePicker({ restoreFocus: false, revert: false });
    const dialog = ensureSessionScheduleDialog();
    scheduleDialogPromptSelection = selection;
    scheduleDialogRestorePrompt = false;
    const { pickerInput, errorEl, open } = dialog._sessionScheduleFields;
    errorEl.textContent = "";
    setDateTimeInvalid(pickerInput, false);
    const min = minScheduledAtMs(), max = maxScheduledAtMs();
    setDateTimeBounds(pickerInput, { min, max });
    setDateTimeValue(pickerInput, state.selectedScheduledAt && state.selectedScheduledAt >= min ? state.selectedScheduledAt : min);
    open();
    queueMicrotask(() => pickerInput.focus({ preventScroll: true }));
  }

  // ---- 排队消息区渲染（逐条引导 / 暂停 / 恢复 / 移除，严格对齐后端白名单 Action）----
  async function runSessionQueueAction(action, msg, errorLabel) {
    const messageId = msg?.id;
    if (!messageId || queuedBusyIds.has(messageId) || isReadOnly()) return;
    const payload = { threadId, messageId };
    let sendDisplay = null;
    if (action === "steerQueued" && msg?.action !== "compact") {
      const clientId = msg.clientUserMessageId ?? msg.submissionOptions?.clientUserMessageId ?? null;
      sendDisplay = rememberSendDisplay({
        threadId,
        clientUserMessageId: clientId || messageId,
        prompt: queueMessageText(msg),
        images: msg.context?.imageAttachments || msg.images || [],
        files: msg.context?.fileAttachments || msg.files || [],
        skills: msg.context?.skills || msg.skills || []
      }, pane.state.turns);
      if (sendDisplay) sendDisplay.messageId = messageId;
    }
    queuedBusyIds.add(messageId);
    renderSessionQueueArea();
    try {
      const result = await mutate(action, payload, { reliable: true });
      if (!isScopeValid()) return;
      if (sendDisplay) {
        confirmSendDisplay(sendDisplay.payload, result, { steering: true, paneTurns: pane.state.turns });
        pane.scheduleMessages();
      }
      void pane.reloadThread().catch(() => {});
    } catch (error) {
      if (sendDisplay) finishSendDisplay(sendDisplay, !receiptForPayload(payload));
      if (isScopeValid() && !error?.pendingFeedback) notice(error?.message || errorLabel, true);
    } finally {
      if (sendDisplay) finishSendDisplay(sendDisplay);
      queuedBusyIds.delete(messageId);
      if (!isDisposed()) renderSessionQueueArea();
    }
  }

  function renderSessionQueueArea() {
    if (isMissing()) {
      queuedArea.replaceChildren();
      queuedArea.hidden = true;
      return;
    }
    const t = activeThread();
    const list = Array.isArray(t?.queuedMessages)
      ? t.queuedMessages.filter(item => item && !confirmedSendDisplayFor(item, threadId))
      : [];
    if (!list.length) {
      queuedArea.replaceChildren();
      queuedArea.hidden = true;
      return;
    }
    queuedArea.hidden = false;
    const container = element("div", "queued-messages");
    const header = element("div", "queued-header");
    header.append(element("span", "queued-title muted", `${list.length} 条排队消息`));
    container.append(header);
    const waitingForForm = !!(t?.requests?.some(request => request.params?.nativeForm === true));
    for (const msg of list) {
      const row = element("div", "queued-message");
      row.dataset.messageId = msg.id || "";
      const body = element("div", "queued-message-body");
      const preview = renderQueuedMessageAttachments(msg);
      if (preview) body.append(preview);
      body.append(element("span", "queued-message-text", queueMessageText(msg) || "（仅附件）"));
      const actions = element("div", "queued-message-actions");
      const busyItem = queuedBusyIds.has(msg.id);
      const accepted = msg.remoteDeliveryState === "accepted";
      const manualPaused = msg.manualPaused === true;
      const alreadyPaused = typeof msg.paused === "boolean"
        ? msg.paused
        : (manualPaused || (typeof msg.pausedReason === "string" && !!msg.pausedReason.trim()));
      if (!isReadOnly() && !accepted) {
        if (alreadyPaused) {
          actions.append(createButton({
            label: "恢复",
            accessibleLabel: "恢复此排队消息",
            variant: "text",
            size: "sm",
            compact: true,
            disabled: busyItem || msg.canSendNow === false,
            onClick: () => void runSessionQueueAction("resumeQueued", msg, "恢复排队消息失败")
          }));
        } else {
          if (pane.isActiveThread() && !waitingForForm && !compactionLocked(threadId) && msg.action !== "compact") {
            actions.append(createButton({
              label: "立即发送",
              accessibleLabel: "立即引导发送此排队消息",
              variant: "text",
              size: "sm",
              compact: true,
              disabled: busyItem || msg.canSendNow === false,
              onClick: () => void runSessionQueueAction("steerQueued", msg, "立即发送失败")
            }));
          }
          actions.append(createButton({
            label: "暂停",
            accessibleLabel: "暂停此排队消息",
            variant: "text",
            size: "sm",
            compact: true,
            disabled: busyItem || msg.canSendNow === false,
            onClick: () => void runSessionQueueAction("pauseQueued", msg, "暂停排队消息失败")
          }));
        }
      }
      if (!isReadOnly()) {
        const del = button("", "移除排队消息", () => void runSessionQueueAction("removeQueued", msg, "移除排队消息失败"), "icon-button queued-delete");
        del.disabled = busyItem;
        del.append(icon("close"));
        actions.append(del);
      }
      row.append(body, actions);
      container.append(row);
    }
    queuedArea.replaceChildren(container);
  }

  // ---- 定时消息列表区 ----
  async function fetchScheduledMessages() {
    if (isMissing()) {
      scheduledReloadPending = false;
      scheduledController?.abort();
      scheduledController = null;
      return;
    }
    if (!isScopeValid() || !pane.visible || session?.capabilities?.scheduledMessages !== true) return;
    if (scheduledLoading) {
      scheduledReloadPending = true;
      return;
    }
    scheduledLoading = true;
    try {
      do {
        scheduledReloadPending = false;
        scheduledController?.abort();
        const controller = new AbortController();
        scheduledController = controller;
        try {
          const result = await api("/api/read/scheduledMessages", { threadId }, undefined, controller.signal);
          if (controller.signal.aborted || !isScopeValid() || isMissing()) return;
          scheduledMessages = Array.isArray(result?.messages) ? result.messages : [];
          scheduledLoaded = true;
          if (pane.state.thread?.id === threadId && Number.isSafeInteger(result?.revision)
              && result.revision >= (pane.state.thread.scheduledMessageRevision ?? -1)) {
            pane.state.thread = {
              ...pane.state.thread,
              scheduledMessageSummary: result.summary,
              scheduledMessageRevision: result.revision
            };
            pane.syncTabState(true);
          }
          renderSessionScheduledArea();
        } catch {
          // 静默保留上次结果
        } finally {
          if (scheduledController === controller) scheduledController = null;
        }
      } while (scheduledReloadPending && isScopeValid() && pane.visible && !isDisposed() && !isMissing());
    } finally {
      scheduledLoading = false;
    }
  }

  function renderSessionScheduledArea() {
    if (isMissing()) {
      scheduledMessages = [];
      scheduledLoaded = false;
      scheduledReloadPending = false;
      scheduledController?.abort();
      scheduledController = null;
      scheduledArea.replaceChildren();
      scheduledArea.hidden = true;
      return;
    }
    if (!scheduledMessages.length) {
      scheduledArea.replaceChildren();
      scheduledArea.hidden = true;
      return;
    }
    scheduledArea.hidden = false;
    const list = element("div", "scheduled-messages");
    for (const item of scheduledMessages) {
      const row = element("div", "scheduled-message-row");
      const info = element("div", "scheduled-message-info");
      info.append(
        element("span", "scheduled-message-time", scheduledTimeLabel(item.sendAtMs || item.scheduledAtMs)),
        element("span", "scheduled-message-text", item.prompt || "（仅附件）")
      );
      const actions = element("div", "scheduled-message-actions");
      if (!isReadOnly()) {
        const cancelling = cancellingScheduledIds.has(item.id);
        actions.append(
          createButton({
            label: cancelling ? "取消中…" : "取消",
            accessibleLabel: "取消此定时消息",
            variant: "text",
            size: "sm",
            compact: true,
            disabled: item.canCancel === false || cancelling,
            onClick: async () => {
              if (cancellingScheduledIds.has(item.id) || !isScopeValid()) return;
              cancellingScheduledIds.add(item.id);
              renderSessionScheduledArea();
              try {
                const receipt = await api("/api/action/cancelScheduledMessage", { threadId, messageId: item.id }, randomId());
                if (receipt?.state === "failed") notice(receipt.result?.message || "定时消息取消失败", true);
                if (isScopeValid()) void fetchScheduledMessages();
              } catch (error) {
                if (isScopeValid()) notice(error?.message || "取消定时消息失败", true);
              } finally {
                cancellingScheduledIds.delete(item.id);
                if (!isDisposed()) renderSessionScheduledArea();
              }
            }
          })
        );
      }
      row.append(info, actions);
      list.append(row);
    }
    scheduledArea.replaceChildren(list);
  }

  // ---- 目标状态区（仅持久侧边，字段与 goal/status.js 及 updateGoal 严格对齐）----
  async function deleteSessionGoal(goal) {
    if (goalActionBusy || isReadOnly() || !connected || goal?.source === "antigravity") return;
    const baseline = goalEditBaseline(goal);
    if (!baseline) { notice("当前目标状态不可更新，请重新读取会话", true); return; }
    const payload = {
      threadId,
      operation: "delete",
      objective: baseline.objective,
      expectedCreatedAt: baseline.createdAt,
      expectedObjective: baseline.objective,
      expectedStatus: baseline.status
    };
    if (!validGoalEditPayload(payload)) return;
    if (!await confirmAction("删除目标", "删除当前目标？会话消息会保留。", "删除目标", true)) return;
    if (!isScopeValid() || isReadOnly() || !connected) return;
    goalActionBusy = true;
    renderSessionGoalStatus();
    try {
      const requestId = randomId();
      let receipt = await api("/api/action/updateGoal", payload, requestId);
      let receiptState = receiptResultState(receipt);
      for (let attempt = 0; attempt < 20 && receiptState === "pending" && isScopeValid(); attempt++) {
        await new Promise(resolve => setTimeout(resolve, 1000));
        if (!isScopeValid()) return;
        receipt = await api(`/api/receipts/${requestId}`);
        receiptState = receiptResultState(receipt);
      }
      if (!isScopeValid()) return;
      if (receiptState === "failed") {
        throw new Error(receipt?.result?.message || "删除目标失败");
      }
      if (receiptState !== "completed") {
        notice("删除目标回执待确认，正在重新核对会话状态。");
      }
      void pane.reloadThread().catch(() => {});
    } catch (error) {
      if (isScopeValid()) notice(error?.message || "删除目标失败", true);
    } finally {
      goalActionBusy = false;
      if (!isDisposed()) renderSessionGoalStatus();
    }
  }

  function renderSessionGoalStatus() {
    if (isMissing()) {
      goalArea.replaceChildren();
      goalArea.hidden = true;
      return;
    }
    const t = activeThread();
    const goal = isPersistentSideThread(t) ? t?.goal : null;
    const objective = typeof goal?.objective === "string" ? goal.objective.trim() : "";
    const status = typeof goal?.status === "string" ? goal.status : "";
    const hasCurrentGoal = !!objective && !!status && status !== "complete";
    if (!hasCurrentGoal) {
      goalArea.replaceChildren();
      goalArea.hidden = true;
      return;
    }
    goalArea.hidden = false;
    const statusView = goalStatusView(status);
    const agyReadOnly = goal?.source === "antigravity";
    const card = element("div", `goal-status goal-${statusView.tone}`);
    const copy = element("div", "goal-status-copy");
    copy.append(
      element("strong", "", statusView.title),
      element("span", "muted", objective)
    );
    if (goal?.source === "claude" && typeof goal.reason === "string" && goal.reason) {
      copy.append(element("span", "muted", goal.reason));
    }
    card.append(copy);
    if (!agyReadOnly && goalEditBaseline(goal)) {
      const stop = createButton({
        label: goalActionBusy ? "停止中…" : "停止目标",
        accessibleLabel: "停止当前目标模式",
        variant: "secondary",
        size: "sm",
        disabled: isReadOnly() || goalActionBusy,
        onClick: () => void deleteSessionGoal(goal)
      });
      card.append(stop);
    }
    goalArea.replaceChildren(card);
  }

  // ---- 待确认回执、压缩与失败恢复横幅 ----
  function renderSessionPendingArea() {
    const nodes = [];
    const compaction = currentCompaction(threadId);
    if (compaction && ["running", "pending", "unknown"].includes(compaction.state)) {
      const unavailable = !!(compaction.deviceId && session?.device?.id && compaction.deviceId !== session.device.id);
      const sendReason = compactionQueueSendReason(threadId);
      const box = element("div", "pending-banner");
      box.append(
        element("span", "spinner"),
        element("span", "", unavailable
          ? `${sendReason}不会自动重发压缩请求。`
          : compaction.state === "unknown"
            ? "上下文压缩状态待确认…"
            : sendReason || "正在压缩上下文…")
      );
      if (!unavailable && compaction.receiptId && ["pending", "unknown"].includes(compaction.state)) {
        box.append(createButton({
          label: "查回执",
          accessibleLabel: "只查询压缩请求回执，不会重新提交",
          variant: "text",
          size: "sm",
          compact: true,
          disabled: !connected,
          onClick: () => void resolveCompactionReceipt(threadId)
        }));
      }
      if (unavailable || compaction.state === "unknown") {
        box.append(createButton({
          label: "重新读取",
          accessibleLabel: "重新读取此会话的压缩状态",
          variant: "text",
          size: "sm",
          compact: true,
          disabled: !connected,
          onClick: () => void pane.reloadThread().catch(() => {})
        }));
        box.append(createButton({
          label: "已人工确认",
          accessibleLabel: "确认在本机核对后解除压缩锁定",
          variant: "text",
          size: "sm",
          compact: true,
          onClick: async () => {
            if (await manuallyUnlockCompaction(threadId) && !isDisposed()) updateComposer();
          }
        }));
      }
      nodes.push(box);
    }
    const receipt = receiptForPayload({ threadId });
    // 与主会话 composer.js 对齐：正常在途发送或尚未达到异常反馈门槛时不闪现回执横幅。
    if (receipt && (!state.sending || receipt.payload !== state.sendingPayload)
        && (receipt.invalid
          || (receipt.deviceId && session?.device?.id && receipt.deviceId !== session.device.id)
          || receipt.recoveryUnavailable
          || (!receipt.agySending && pendingFeedbackReady(receipt)))) {
      const unavailable = !!(receipt.invalid
        || (receipt.deviceId && session?.device?.id && receipt.deviceId !== session.device.id)
        || receipt.recoveryUnavailable);
      const pendingQueueItem = ["steerQueued", "removeQueued", "pauseQueued", "resumeQueued"].includes(receipt.action);
      const pendingGoal = receipt.action === "setGoal" || receipt.payload?.goalMode === true;
      const claudeOrAgyMessage = !unavailable && ["send", "editMessage"].includes(receipt.action)
        && (pane.backend === "claude" || pane.backend === "antigravity");
      const unknown = receipt.receiptState === "unknown" || receipt.state === "unknown";
      const box = element("div", "pending-banner");
      box.append(element("span", "", unavailable
        ? "回执损坏或属于旧授权。请检查原生会话后人工解除锁定，不会自动重发。"
        : claudeOrAgyMessage ? "正在确认消息送达，确认后会自动更新，无需操作。"
        : pendingQueueItem && receipt.receiptMissing ? "未找到队列操作回执，请核对原生会话；不会自动重发。"
        : unknown ? "上次操作结果待确认，不会自动重发。" : "正在同步操作结果…"));
      if (!unavailable && !claudeOrAgyMessage) {
        box.append(createButton({
          label: "查回执",
          accessibleLabel: "查询上次操作回执",
          variant: "text",
          size: "sm",
          compact: true,
          disabled: !connected,
          onClick: () => void resolvePending(receipt)
        }));
      }
      if (!claudeOrAgyMessage && (unavailable || !pendingQueueItem || receipt.receiptMissing)) {
        box.append(createButton({
          label: pendingGoal && !unavailable ? "已人工核对" : "已人工确认",
          accessibleLabel: "确认检查会话后解除锁定",
          variant: "text",
          size: "sm",
          compact: true,
          onClick: async () => {
            const generation = recoveryGeneration;
            const title = pendingQueueItem ? "解除队列操作锁定" : pendingGoal ? "核对目标提交" : "解除发送锁定";
            const body = pendingQueueItem
              ? "请先检查本机或网页会话中的队列状态。解除锁定不会重复提交该队列操作；仅在已核对结果后继续。"
              : pendingGoal
                ? "请先检查本机或网页会话中的目标状态。解除锁定不会重复提交该目标；仅在已核对结果后继续。"
                : "请先检查本机或网页会话。解除锁定不会重发，但再次发送可能重复执行；仅在已核对结果后继续。";
            if (!await confirmAction(title, body, "已核对，解除锁定", true)) return;
            if (isDisposed() || receiptById(receipt.id) !== receipt
                || privateInputScope(session) !== ownerScope || generation !== recoveryGeneration) return;
            savePending(null, receipt);
            updateComposer();
            if (connected) void pane.reloadThread().catch(() => {});
          }
        }));
      }
      nodes.push(box);
    }
    const goalRecovery = goalComposerRecoveries.get(threadId);
    if (goalRecovery && goalRecovery.deviceId === session?.device?.id && receipt?.id !== goalRecovery.id
        && (goalRecovery.recoveryState !== "unknown" || pendingFeedbackReady(goalRecovery))) {
      const box = element("div", "pending-banner goal-composer-recovery");
      box.append(element("span", "", goalRecovery.recoveryState === "unknown"
        ? "正在确认目标设置结果。"
        : goalComposerReceiptMessage(goalRecovery, goalRecovery.recoveryState)));
      if (goalRecovery.recoveryState === "unknown") {
        box.append(createButton({
          label: "查原回执",
          accessibleLabel: "只查询原目标提交回执，不会重新设置目标",
          variant: "text",
          size: "sm",
          compact: true,
          disabled: !connected,
          onClick: async () => {
            const current = receiptById(goalRecovery.id);
            if (current) { void resolvePending(current); return; }
            try {
              const latestReceipt = await api(`/api/receipts/${goalRecovery.id}`);
              await applyGoalComposerReceipt(goalRecovery, latestReceipt, { allowSelection: false });
            } catch (error) {
              if (isScopeValid()) notice(`原目标回执尚未确认：${error?.message || "未知错误"}`, true);
            }
          }
        }));
      }
      if (goalRecovery.recoveryState === "failed") {
        box.append(createButton({
          label: "不再恢复",
          accessibleLabel: "仅关闭本次本地恢复提示，保留当前草稿和已保存目标",
          variant: "text",
          size: "sm",
          compact: true,
          onClick: () => { dismissGoalComposerRecovery(goalRecovery); renderSessionPendingArea(); }
        }));
      }
      nodes.push(box);
    }
    for (const [id, failed] of failedInputRecoveries) {
      if (failed?.payload?.threadId !== threadId || failed.deviceId !== session?.device?.id) continue;
      if (failed.recoveryScope && failed.recoveryScope !== ownerScope) continue;
      const box = element("div", "pending-banner");
      box.append(element("span", "", "上次发送失败，保留了原输入内容。"));
      box.append(createButton({
        label: "恢复输入",
        accessibleLabel: "将上次发送失败保留的草稿恢复到当前输入框",
        variant: "text",
        size: "sm",
        compact: true,
        disabled: isReadOnly() || attachments.isLoading(),
        onClick: async () => {
          if (isDisposed() || isReadOnly() || attachments.isLoading()) return;
          const current = draftSnapshot();
          if (!inputDraftEmpty(current) && !matchingDraft(current, failed.payload)
              && !await confirmAction("覆盖当前草稿", "恢复上次失败的输入将替换当前输入框内容，是否继续？", "恢复输入", true)) {
            return;
          }
          if (isDisposed() || !isScopeValid()) return;
          storeDraft(threadId, failed.draft);
          restoreDraft();
          try {
            await persistInputDraft(threadId, false);
            failedInputRecoveries.delete(id);
            if (failed.sessionRecovery) persistSmallInputRecoveries();
            else void recoveryStore.remove(failed.recoveryScope || ownerScope, "failed", id).catch(() => {});
          } catch (error) {
            if (isScopeValid()) notice(recoveryStorageMessage(error), true);
          } finally {
            if (!isDisposed()) updateComposer();
          }
          if (!isDisposed()) prompt.focus({ preventScroll: true });
        }
      }));
      box.append(createButton({
        label: "忽略",
        accessibleLabel: "丢弃上次失败保留的草稿",
        variant: "text",
        size: "sm",
        compact: true,
        onClick: () => {
          failedInputRecoveries.delete(id);
          if (failed.sessionRecovery) persistSmallInputRecoveries();
          else void recoveryStore.remove(failed.recoveryScope || ownerScope, "failed", id).catch(() => {});
          renderSessionPendingArea();
        }
      }));
      nodes.push(box);
    }
    pendingArea.replaceChildren(...nodes);
    pendingArea.hidden = !nodes.length;
  }

  // ---- 审批区（复用 composer-rules.js fitFloatingApprovalArea 与 approvals.js）----
  function fitSessionApprovalArea() {
    fitFloatingApprovalArea(approvalArea, {
      containerTop: pane.root?.getBoundingClientRect?.().top || 0,
      clearWhenEmpty: true
    });
  }

  function renderSessionApprovals() {
    const t = activeThread();
    renderApprovals({
      root: approvalArea,
      thread: t,
      onRefresh: () => {
        approvalArea._paneApprovalSignature = null;
        renderSessionApprovals();
        pane.syncTabState(true);
      },
      onReload: () => pane.reloadThread(),
      onFit: fitSessionApprovalArea
    });
  }

  // ---- 会话 Token 统计（复用 metrics.js 规则）----
  function resetMetrics() {
    if (metricsState) {
      clearTimeout(metricsState.timer);
      clearTimeout(metricsState.cacheTimer);
      metricsState.controller?.abort();
      for (const record of metricsState.metricNumbers?.values() || []) record.dispose?.();
    }
    metricsState = null;
    metricsNode.hidden = true;
    delete metricsNode.dataset.metrics;
    composerTooltips?.clearContent?.(metricsNode);
  }

  function resolveMetricsContext() {
    const t = activeThread();
    const instanceId = t ? conversationInstanceId(t) : "";
    if (!isScopeValid() || !pane.visible || document.hidden || isMissing() || !t || !instanceId
        || t.sideThreadClosed || session?.capabilities?.sessionMetrics !== true) return null;
    const source = t.viewKind === "side" || t.serviceSide === true ? "codex-side" : "codex-rollout";
    return {
      key: JSON.stringify([ownerScope, instanceId, threadId, source, nativeConnectionVersion]),
      source,
      payload: { threadId, instanceId, backend: conversationBackend(t) }
    };
  }

  function renderMetrics() {
    if (metricsState) { clearTimeout(metricsState.cacheTimer); metricsState.cacheTimer = null; }
    const value = metricsState?.value;
    metricsNode.hidden = !value;
    if (!value) { composerTooltips?.clearContent?.(metricsNode); return; }
    const latest = [...pane.state.turns.values()].at(-1);
    const sameTurn = !latest || !value.turnId || latest.id === value.turnId;
    const labels = [], round = [];
    if (composerMetricsNumber(value.tokensPerSecond)) labels.push(`${Math.round(value.tokensPerSecond)}tk/s`);
    if (composerMetricsNumber(value.steps)) round.push(`${value.steps}步`);
    if (composerMetricsNumber(value.turnTokens)) round.push(composerMetricsCompact(value.turnTokens));
    if (round.length) labels.push(`本轮 ${round.join(" ")}`);
    if (composerMetricsNumber(value.totalTokens)) labels.push(`总 ${composerMetricsCompact(value.totalTokens)}`);
    const cache = composerMetricsNumber(value.totalTokens) ? composerMetricsCacheCountdown(value) : null;
    if (cache) labels.push(cache.label);
    metricsNode.hidden = !labels.length;
    if (metricsNode.hidden) { composerTooltips?.clearContent?.(metricsNode); return; }
    const signature = JSON.stringify([labels, cache ? value.cacheExpirySource : null]);
    if (metricsNode.dataset.metrics !== signature) {
      metricsNode.dataset.metrics = signature;
      const groups = [], used = new Set();
      const num = (key, amount, fmt) => { used.add(key); return composerMetricNumber(metricsState, key, amount, fmt); };
      if (composerMetricsNumber(value.tokensPerSecond)) {
        const g = element("span", "composer-metric-group");
        g.append(num("speed", value.tokensPerSecond, v => String(Math.round(v))), element("span", "", "tk/s"));
        groups.push(g);
      }
      if (round.length) {
        const g = element("span", "composer-metric-group", "本轮 ");
        if (composerMetricsNumber(value.steps)) g.append(num("steps", value.steps), element("span", "", "步"));
        if (composerMetricsNumber(value.turnTokens)) {
          if (composerMetricsNumber(value.steps)) g.append(element("span", "", " "));
          g.append(num("turnTokens", value.turnTokens, composerMetricsCompact));
        }
        groups.push(g);
      }
      if (composerMetricsNumber(value.totalTokens)) {
        const g = element("span", "composer-metric-group", "总 ");
        g.append(num("totalTokens", value.totalTokens, composerMetricsCompact));
        groups.push(g);
      }
      if (cache) {
        const g = element("span", "composer-metric-group", "缓存 ");
        g.append(num(`cache-${cache.unit}`, cache.amount), element("span", "", cache.unit));
        groups.push(g);
      }
      for (const [k, rec] of metricsState.metricNumbers || []) {
        if (!used.has(k)) { rec.dispose?.(); metricsState.metricNumbers.delete(k); }
      }
      metricsNode.replaceChildren(...groups);
    }
    const details = [], timingData = [];
    if (sameTurn && composerMetricsNumber(value.firstTokenMs)) timingData.push(["首 Token", formatDurationMs(value.firstTokenMs)]);
    if (sameTurn && composerMetricsNumber(value.durationMs)) timingData.push(["本轮耗时", formatDuration(value.durationMs / 1000)]);
    if (sameTurn && composerMetricsNumber(value.cacheHitRate)) timingData.push(["缓存命中", `${Number((value.cacheHitRate * 100).toFixed(1))}%`]);
    if (sameTurn && composerMetricsNumber(value.tokensPerSecond)) timingData.push(["速度", `${Math.round(value.tokensPerSecond)}tk/s`]);
    if (sameTurn && value.turnId && composerMetricsNumber(value.generationDurationMs)) {
      timingData.push(["生成耗时", formatDurationMs(value.generationDurationMs)]);
      details.push(`生成耗时 ${composerMetricsDuration(value.generationDurationMs)}`);
    }
    if (latest && latest.id === value.turnId) {
      const timings = composerMetricsTurnTimings(latest, value.source);
      if (timings.tool != null) timingData.push(["工具耗时", formatDurationMs(timings.tool)]);
      if (timings.compaction != null) timingData.push(["压缩耗时", formatDurationMs(timings.compaction)]);
    }
    const description = details.join(" · ");
    const content = sameTurn ? composerMetricsDetail(value, timingData) : null;
    metricsNode.setAttribute("role", "button");
    metricsNode.setAttribute("aria-haspopup", "dialog");
    metricsNode.setAttribute("aria-label", [labels.join("，"), content?.label, description].filter(Boolean).join("。"));
    composerTooltips?.update?.(metricsNode, description, content);
    if (connected && cache?.nextUpdateMs) {
      metricsState.cacheTimer = setTimeout(() => {
        if (!isDisposed() && connected && metricsState && resolveMetricsContext()?.key === metricsState.key && metricsNode.isConnected) {
          renderMetrics();
        }
      }, cache.nextUpdateMs);
    }
  }

  function syncMetricsPolling() {
    const ctx = resolveMetricsContext();
    if (!ctx) { resetMetrics(); return; }
    if (metricsState && metricsState.key !== ctx.key) resetMetrics();
    if (!metricsState) {
      const initial = normalizeComposerMetrics(activeThread()?.sessionMetrics);
      metricsState = { key: ctx.key, source: ctx.source, value: initial?.source === ctx.source ? initial : null, timer: null, cacheTimer: null, controller: null, inFlight: false };
      renderMetrics();
    }
    if (!connected || metricsState.inFlight || metricsState.timer != null) return;
    const stateRef = metricsState;
    const run = async () => {
      if (isDisposed() || metricsState !== stateRef || !connected || !pane.visible || document.hidden) return;
      stateRef.inFlight = true;
      const controller = new AbortController();
      stateRef.controller = controller;
      try {
        const result = await api("/api/read/sessionMetrics", ctx.payload, undefined, controller.signal, { resourcePriority: "background" });
        if (controller.signal.aborted || metricsState !== stateRef || isDisposed()) return;
        const normalized = normalizeComposerMetrics(result?.metrics, stateRef.value);
        if (normalized && normalized.source === ctx.source) {
          stateRef.value = normalized;
          renderMetrics();
        }
      } catch {}
      finally {
        stateRef.inFlight = false;
        if (stateRef.controller === controller) stateRef.controller = null;
        if (!isDisposed() && metricsState === stateRef && pane.visible && connected && !document.hidden) {
          stateRef.timer = setTimeout(() => {
            if (metricsState === stateRef) { stateRef.timer = null; void run(); }
          }, pane.isActiveThread() ? 2000 : 10000);
        }
      }
    };
    stateRef.timer = setTimeout(() => {
      if (metricsState === stateRef) { stateRef.timer = null; void run(); }
    }, 300);
  }

  function dispose() {
    if (scheduleDialog) {
      scheduleDialog.remove();
      scheduleDialog = null;
    }
    resetMetrics();
    scheduledReloadPending = false;
    cancellingScheduledIds.clear();
    scheduledController?.abort();
    scheduledController = null;
    approvalArea._approvalCommandResizeObserver?.disconnect?.();
    approvalArea._approvalCommandResizeObserver = null;
  }

  return {
    getScheduleDialog: () => scheduleDialog,
    openSchedulePicker,
    isScheduledLoaded: () => scheduledLoaded,
    loadScheduledMessages: fetchScheduledMessages,
    renderQueueArea: renderSessionQueueArea,
    renderScheduledArea: renderSessionScheduledArea,
    renderGoalStatus: renderSessionGoalStatus,
    renderPendingArea: renderSessionPendingArea,
    renderApprovals: renderSessionApprovals,
    fitApprovalArea: fitSessionApprovalArea,
    syncMetricsPolling,
    resetMetrics,
    invalidateApprovalSignature: () => { approvalArea._paneApprovalSignature = null; },
    dispose
  };
}
