// 可实例化会话辅助区域控制器（SessionAuxController）：
// 统一承载主会话与侧边会话面板的排队消息、定时消息与时间选择弹窗、目标状态条、
// 待确认回执/压缩/删除/失败恢复横幅、审批区避让挂载与 sessionMetrics 统计轮询。

import { renderQueuedMessageAttachments } from "../../attachments.js";
import {
  closeComposerMenus, mutate, renderGoalStatus as renderFullGoalStatus,
  renderQueueArea as renderFullQueueArea, renderQueuedEditRecoveryControls,
  resolvePending, selectThread
} from "../../core/actions.js";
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
import { renderClaudeControlNotices } from "../claude-notices.js";
import {
  compactionLocked, currentCompaction, renderCompactionBanner
} from "../conversation/compaction.js";
import { savePending } from "../conversation/pending-store.js";
import { receiptActivityForThread } from "../conversation/receipt-context.js";
import { receiptById, receiptForPayload } from "../conversation/receipt-registry.js";
import { isVersionedQueueSnapshot } from "../conversation/session-model.js";
import { manuallyResolveGoalComposer, renderGoalComposerRecovery } from "../goal/composer-submission.js";
import {
  goalComposerAction, goalComposerRecoveries, goalEditBaseline,
  goalRecordThreadId, goalStatusView, validGoalEditPayload
} from "../goal/state.js";
import { editingMessage, setEditingMessage } from "../messages/message-edit.js";
import {
  confirmSendDisplay, confirmedSendDisplayFor, finishSendDisplay, rememberSendDisplay
} from "../queue/sent-display.js";
import {
  editingQueuedMessage, queueMessageDisplayPrompt, queueMessageQuotes, queueMessageText, queuedEditActions
} from "../queue/state.js";
import { antigravityThreadId, claudeThreadId, conversationBackend, privateInputScope } from "../session/capabilities.js";
import { conversationInstanceId, sessionInstanceEnabled } from "../session/instances.js";
import { renderRelatedOperationStatus } from "../session/related.js";
import {
  buildSchedulePresets, fitFloatingApprovalArea, isPersistentSideThread, maxScheduledAtMs,
  minScheduledAtMs, scheduleInputValueMs
} from "./composer-rules.js";
import { recoverFailedInput } from "./draft-restore.js";
import {
  failedInputRecoveries, inputDraftEmpty, matchingDraft, newDraftKey, persistInputDraft,
  persistSmallInputRecoveries, recoveryGeneration, storeDraft
} from "./drafts.js";
import {
  composerMetricNumber, composerMetricsCacheCountdown, composerMetricsCompact,
  composerMetricsDetail, composerMetricsDuration, composerMetricsHasTurn,
  composerMetricsNumber, composerMetricsTurnDuration, composerMetricsTurnTimings,
  normalizeComposerMetrics
} from "./metrics.js";
import {
  ensureScheduledPromptSpacing, focusPromptEditor, promptPlainText, promptSelection,
  writePromptContent
} from "./prompt-editor.js";
import {
  getScheduledMessageDialog, openScheduledMessagePicker as openFullSchedulePicker,
  renderScheduledMessages as renderFullScheduledMessages
} from "./scheduled-message.js";
import { scheduledTimeLabel } from "./scheduled-state.js";
import { claudeGiveUpDelayMs, pendingFeedbackReady } from "./send-state.js";
import { beginSendTiming, observeSendTimingQueue } from "./send-timing.js";

export function createSessionAuxController({
  pane,
  capabilities = pane.capabilities || {},
  getThreadId,
  isCreating,
  getOwnerScope,
  getDraftKey,
  dom,
  state,
  attachments,
  isDisposed,
  isScopeValid,
  isMissing,
  isReadOnly,
  activeThread,
  activePaneBackend,
  activePaneInstanceId,
  goalComposerReason,
  getPendingReceipt = null,
  canTakeFocus,
  draftSnapshot,
  rememberDraft,
  restoreDraft,
  updateComposer,
  syncMainMetrics = null,
  resetMainMetrics = null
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
  const restoringRecoveryIds = new Set();

  const currentThreadId = () => getThreadId();
  const creatingNow = () => capabilities.allowCreating === true && isCreating();
  const currentScope = () => getOwnerScope();
  const currentKey = () => getDraftKey();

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
        // 确认保存定时发送时主动展开编辑区（user-edit）并还原选区；取消关闭走 passive-restore，不抢审批紧凑框焦点
        focusPromptEditor(prompt, {
          intent: restore ? "user-edit" : "passive-restore",
          selection: restore,
          canTakeFocus
        });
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
    if (capabilities.fullScheduledControls === true) {
      openFullSchedulePicker();
      return;
    }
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
    queueMicrotask(() => { if (dialog.open) pickerInput.focus({ preventScroll: true }); });
  }

  // ---- 排队消息区渲染 ----
  async function runSessionQueueAction(action, msg, errorLabel) {
    const id = currentThreadId();
    const messageId = msg?.id;
    if (!id || !messageId || queuedBusyIds.has(messageId) || isReadOnly()) return;
    const payload = { threadId: id, messageId };
    const timing = action === "steerQueued" && msg?.action !== "compact"
      && typeof beginSendTiming === "function" ? beginSendTiming({
        action, backend: activePaneBackend(), instanceId: activePaneInstanceId() || "", threadId: id,
        isCurrent: () => !isDisposed() && isScopeValid(), viewRoot: pane.root
      }) : null;
    timing?.setContext({ messageId,
      clientUserMessageId: msg.clientUserMessageId || msg.submissionOptions?.clientUserMessageId || messageId,
      promptChars: queueMessageText(msg)?.length || 0,
      imageCount: (msg.context?.imageAttachments || msg.images || []).length,
      fileCount: (msg.context?.fileAttachments || msg.files || []).length });
    let sendDisplay = null;
    if (action === "steerQueued" && msg?.action !== "compact") {
      const clientId = msg.clientUserMessageId ?? msg.submissionOptions?.clientUserMessageId ?? null;
      const quotes = typeof queueMessageQuotes === "function"
        ? queueMessageQuotes(msg)
        : (msg.context?.quotes || msg.context?.composerDraft?.quotes || []);
      const displayPrompt = typeof queueMessageDisplayPrompt === "function"
        ? queueMessageDisplayPrompt(msg)
        : queueMessageText(msg);
      sendDisplay = rememberSendDisplay({
        threadId: id,
        clientUserMessageId: clientId || messageId,
        prompt: displayPrompt,
        images: msg.context?.imageAttachments || msg.images || [],
        files: msg.context?.fileAttachments || msg.files || [],
        skills: msg.context?.skills || msg.skills || [],
        quotes
      }, pane.state.turns);
      if (sendDisplay) sendDisplay.messageId = messageId;
    }
    queuedBusyIds.add(messageId);
    renderSessionQueueArea();
    const readVersion = pane.state.queueVersion ?? 0;
    try {
      const result = await mutate(action, payload, { reliable: true, timing });
      timing?.markAccepted();
      timing?.setContext({ outcome: "completed", turnId: result?.turnId || "" });
      if (!isScopeValid()) return;
      if (sendDisplay) {
        confirmSendDisplay(sendDisplay.payload, result, { steering: true, paneTurns: pane.state.turns });
        pane.scheduleMessages();
      }
      const nextMessages = Array.isArray(result?.queuedMessages)
        ? result.queuedMessages
        : (["steerQueued", "removeQueued"].includes(action)
          ? (pane.state.thread?.queuedMessages || []).filter(item => item?.id !== messageId)
          : null);
      let queueOutcome = { needsReload: false };
      if (nextMessages && (readVersion === pane.state.queueVersion || isVersionedQueueSnapshot(result))) {
        queueOutcome = pane.applyQueueSnapshot?.(nextMessages, result?.queuedEdits, result, {
          authoritative: false,
          readVersion,
          threadId: id
        }) || { needsReload: false };
      } else if (nextMessages) {
        queueOutcome = { needsReload: true };
      }
      if (action === "steerQueued") {
        if (queueOutcome.needsReload) void pane.reloadQueue?.().catch(() => {});
        void pane.reloadThread().catch(() => {});
      } else if (queueOutcome.needsReload || result?.queueSyncPending || !Array.isArray(result?.queuedMessages)) {
        void pane.reloadQueue?.().catch(() => {});
      }
    } catch (error) {
      timing?.setContext({ outcome: error?.pendingFeedback || error?.deliveryPending ? "pending"
        : error?.outcomeUnknown ? "unknown" : "failed" });
      if (sendDisplay) finishSendDisplay(sendDisplay, !receiptForPayload(payload));
      if (isScopeValid() && !error?.pendingFeedback) notice(error?.message || errorLabel, true);
    } finally {
      if (sendDisplay) finishSendDisplay(sendDisplay);
      queuedBusyIds.delete(messageId);
      if (!isDisposed()) renderSessionQueueArea();
      timing?.flush();
    }
  }

  function renderSessionQueueArea() {
    if (capabilities.queuedEdit === true) {
      renderFullQueueArea(queuedArea);
      return;
    }
    const id = currentThreadId();
    if (!id || isMissing()) {
      queuedArea.replaceChildren();
      queuedArea.hidden = true;
      return;
    }
    const t = activeThread();
    const timingRenderStarted = globalThis.performance?.now?.() ?? Date.now();
    const list = Array.isArray(t?.queuedMessages)
      ? t.queuedMessages.filter(item => item && !confirmedSendDisplayFor(item, id))
      : [];
    if (!list.length) {
      queuedArea.replaceChildren();
      queuedArea.hidden = true;
      if (t?.id === id && Array.isArray(t.queuedMessages) && typeof observeSendTimingQueue === "function")
        observeSendTimingQueue(id, queuedArea);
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
      const quotedList = Array.isArray(msg.context?.quotes) ? msg.context.quotes
        : (Array.isArray(msg.context?.composerDraft?.quotes) ? msg.context.composerDraft.quotes : []);
      if (quotedList.length) {
        const badge = element("span", "queued-quote-badge");
        badge.append(icon("quote"), element("span", "", `${quotedList.length} 处引用`));
        body.append(badge);
      }
      const displayPrompt = (quotedList.length && typeof msg.context?.composerDraft?.text === "string"
        ? msg.context.composerDraft.text.trim()
        : queueMessageText(msg)) || (quotedList.length ? `含 ${quotedList.length} 处引用` : "（仅附件）");
      body.append(element("span", "queued-message-text", displayPrompt));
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
          if (pane.isActiveThread() && !waitingForForm && !compactionLocked(id) && msg.action !== "compact") {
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
    if (typeof observeSendTimingQueue === "function") observeSendTimingQueue(id, queuedArea,
      (globalThis.performance?.now?.() ?? Date.now()) - timingRenderStarted);
  }

  // ---- 定时消息列表区 ----
  async function fetchScheduledMessages() {
    if (capabilities.fullScheduledControls === true) return;
    const id = currentThreadId();
    if (!id || isMissing()) {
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
          const result = await api("/api/read/scheduledMessages", { threadId: id }, undefined, controller.signal);
          if (controller.signal.aborted || !isScopeValid() || isMissing() || currentThreadId() !== id) return;
          scheduledMessages = Array.isArray(result?.messages) ? result.messages : [];
          scheduledLoaded = true;
          if (pane.state.thread?.id === id && Number.isSafeInteger(result?.revision)
              && result.revision >= (pane.state.thread.scheduledMessageRevision ?? -1)) {
            pane.applyScheduledMessagesSummary?.(result.summary, result.revision, { threadId: id });
          }
          renderSessionScheduledArea();
        } catch {
          // 静默保留上次结果
        } finally {
          if (scheduledController === controller) scheduledController = null;
        }
      } while (scheduledReloadPending && isScopeValid() && pane.visible && !isDisposed() && !isMissing() && currentThreadId() === id);
    } finally {
      scheduledLoading = false;
    }
  }

  function renderSessionScheduledArea() {
    if (capabilities.fullScheduledControls === true) {
      renderFullScheduledMessages(scheduledArea);
      return;
    }
    const id = currentThreadId();
    if (!id || isMissing()) {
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
      const quoteCount = Number.isInteger(item.quoteCount) && item.quoteCount > 0 ? item.quoteCount : 0;
      info.append(
        element("span", "scheduled-message-time", scheduledTimeLabel(item.sendAtMs || item.scheduledAtMs)),
        ...(quoteCount ? [element("span", "scheduled-quote-badge", `${quoteCount} 处引用`)] : []),
        element("span", "scheduled-message-text", item.prompt || (quoteCount ? `含 ${quoteCount} 处引用` : "（仅附件）"))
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
                const receipt = await api("/api/action/cancelScheduledMessage", { threadId: id, messageId: item.id }, randomId());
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

  // ---- 目标状态区 ----
  async function deleteSessionGoal(goal) {
    const id = currentThreadId();
    if (!id || goalActionBusy || isReadOnly() || !connected || goal?.source === "antigravity") return;
    const baseline = goalEditBaseline(goal);
    if (!baseline) { notice("当前目标状态不可更新，请重新读取会话", true); return; }
    const payload = {
      threadId: id,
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
    if (capabilities.fullGoalControls === true) {
      renderFullGoalStatus(goalArea);
      return;
    }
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

  // ---- 待确认回执、压缩、删除与失败恢复横幅 ----
  function summarizePendingNode(node) {
    return [
      node.tagName || node.tag || "", node.className || "", node.textContent || "",
      node.disabled === true, node.hidden === true, node.title || "",
      typeof node.getAttribute === "function" ? node.getAttribute("aria-label") || "" : "",
      ...(node.children ? [...node.children].map(summarizePendingNode) : [])
    ];
  }

  function renderSessionPendingArea() {
    const id = currentThreadId();
    const creating = creatingNow();
    const key = currentKey();
    const scope = currentScope();
    const backend = activePaneBackend();
    const instanceId = activePaneInstanceId();
    const stage = element("div");

    if (instanceId && !sessionInstanceEnabled(instanceId)) {
      stage.append(element("div", "pending-banner",
        "此会话实例尚未启用。可在「设置 → 会话实例」中启用对应运行环境。"));
    }

    // 用户要求（2026-12-07）：去除输入区与其他界面位置重复的状态横幅：
    // 会话删除核对由侧边栏会话行菜单承担，无项目新建与目标模式拦截说明由发送按钮/菜单提示承担，不再在 pendingArea 重复展示。
    if (capabilities.allowCreating === true) {
      renderClaudeControlNotices(stage);
    }

    const receipt = typeof getPendingReceipt === "function"
      ? getPendingReceipt()
      : (id ? receiptForPayload({ threadId: id }) : null);
    // 与主会话对齐：正常在途发送或尚未达到异常反馈门槛时不闪现回执横幅。
    if (receipt && (!state.sending || receipt.payload !== state.sendingPayload)
        && (receipt.invalid
          || (receipt.deviceId && session?.device?.id && receipt.deviceId !== session.device.id)
          || receipt.recoveryUnavailable
          || (!receipt.agySending && pendingFeedbackReady(receipt)))) {
      const unavailable = !!(receipt.invalid
        || (receipt.deviceId && session?.device?.id && receipt.deviceId !== session.device.id)
        || receipt.recoveryUnavailable);
      const pendingGoal = goalComposerAction(receipt.action, receipt.payload);
      const pendingQueueItem = ["steerQueued", "removeQueued", "pauseQueued", "resumeQueued"].includes(receipt.action);
      const pendingWithdrawal = receipt.action === "withdrawScheduledMessage";
      // 用户要求（2026-11-25、2026-12-02 扩展）：Claude 与 Antigravity 的发送/编辑由 Harness 自动结案，不显示“查回执”或“已人工确认”。
      const claudeOrAgyMessage = !unavailable && ["send", "editMessage"].includes(receipt.action)
        && (backend === "claude" || backend === "antigravity"
          || claudeThreadId(receipt.payload?.threadId) || antigravityThreadId(receipt.payload?.threadId));
      const unknown = receipt.receiptState === "unknown" || receipt.state === "unknown";
      const box = element("div", "pending-banner", unavailable
        ? "回执损坏或属于旧授权。请检查原生会话后人工解除锁定，不会自动重发。"
        : claudeOrAgyMessage ? "正在确认消息送达，确认后会自动更新，无需操作。"
        : receipt.action === "reorderQueued" ? "正在确认队列排序结果。"
        : receipt.action === "forkThread" ? "正在确认新聊天分支创建结果；不会重复创建。"
        : pendingWithdrawal ? "正在确认定时消息撤回结果；原内容与回执已保留，不会重复撤回或发送。"
        : pendingGoal ? "正在确认目标提交结果。"
        : pendingQueueItem && receipt.receiptMissing ? "未找到队列操作回执，请核对原生会话；不会自动重发。"
        : pendingQueueItem ? receipt.action === "steerQueued" ? "正在确认队列引导结果。"
          : receipt.action === "pauseQueued" ? "正在确认队列暂停结果。"
          : receipt.action === "resumeQueued" ? "正在确认队列恢复结果。"
          : "正在确认队列删除结果。"
        : queuedEditActions.has(receipt.action) ? "正在确认队列编辑结果。"
        : "正在确认消息送达结果。");
      if (!unavailable && capabilities.queuedEdit === true && queuedEditActions.has(receipt.action)) {
        renderQueuedEditRecoveryControls(box, receipt.payload.threadId, receipt.payload.editId);
      } else if (!unavailable && !claudeOrAgyMessage) {
        box.append(createButton({
          label: "查回执",
          accessibleLabel: pendingGoal ? "查询原目标提交回执，不会再次提交"
            : pendingQueueItem ? "只查询原队列操作回执，不会重复提交"
            : pendingWithdrawal ? "查询原定时消息撤回回执，不会重复取回"
            : receipt.action === "forkThread" ? "查询原分支回执，不会重复创建" : "查询此消息的送达回执",
          variant: "text",
          size: "sm",
          compact: true,
          disabled: !connected,
          onClick: () => void resolvePending(receipt)
        }));
      }
      const createdGoalThreadId = capabilities.allowCreating === true && pendingGoal && goalRecordThreadId(receipt);
      if (!unavailable && createdGoalThreadId && id !== createdGoalThreadId) {
        box.append(createButton({
          label: "打开已创建会话",
          accessibleLabel: "打开已创建的会话，只读取数据",
          variant: "text",
          size: "sm",
          onClick: () => void selectThread(createdGoalThreadId, { closeSidebar: false })
        }));
      }
      if (pendingGoal && !unavailable && capabilities.fullGoalControls === true) {
        box.append(createButton({
          label: "已人工核对",
          accessibleLabel: "在本机核对后解除目标提交锁定",
          variant: "text",
          size: "sm",
          onClick: () => void manuallyResolveGoalComposer(receipt)
        }));
      } else if (!claudeOrAgyMessage && !queuedEditActions.has(receipt.action) && !pendingWithdrawal
          && (unavailable || !pendingQueueItem || receipt.receiptMissing)) {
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
                || privateInputScope(session) !== scope || generation !== recoveryGeneration) return;
            savePending(null, receipt);
            updateComposer();
            if (pendingQueueItem && connected && currentThreadId() === receipt.payload?.threadId) {
              void pane.reloadQueue?.().catch(() => {});
            } else if (connected && id) {
              void pane.reloadThread().catch(() => {});
            }
          }
        }));
      }
      if (claudeOrAgyMessage && Number.isFinite(receipt.time) && Date.now() - receipt.time >= claudeGiveUpDelayMs) {
        box.append(createButton({
          label: "放弃等待",
          accessibleLabel: "放弃等待并把输入恢复到输入框，不会重发；若消息其实已送达，再次发送会重复",
          variant: "text",
          size: "sm",
          onClick: async () => {
            if (!await confirmAction("放弃等待送达结果", "等待较久仍无法确认这条消息是否送达。放弃后内容会恢复到输入框，不会自动重发；"
                + "如果它其实已经送达，再次发送会重复。", "放弃并恢复输入", true) || receiptById(receipt.id) !== receipt) return;
            const previousEdit = capabilities.allowEdit && receipt.action === "editMessage"
              && editingMessage?.threadId === receipt.payload?.threadId ? editingMessage : null;
            if (previousEdit) setEditingMessage(null);
            try { await recoverFailedInput(receipt); }
            catch (error) {
              if (previousEdit) setEditingMessage(previousEdit);
              notice(error?.message || "输入恢复失败，原请求回执已保留，请勿重新发送。", true);
              return;
            }
            if (previousEdit) pane.scheduleMessages();
            if (receiptById(receipt.id) === receipt) savePending(null, receipt);
            updateComposer();
          }
        }));
      }
      stage.append(box);
    }

    // 用户明确要求移除“排队消息已在其他操作中完成”提示，不再渲染任何 queue-edit-ended 恢复横幅。
    // 失败输入恢复横幅（覆盖普通发送失败、历史编辑失败、定时撤回与定时备份）。
    if (key) {
      const activity = id ? receiptActivityForThread(id) : (creating ? receiptActivityForThread(null) : null);
      const hasPending = !!receipt || (!!id && goalComposerRecoveries.get(id)?.recoveryState === "unknown");
      for (const [recId, failed] of failedInputRecoveries) {
        const failedKey = failed?.payload?.threadId
          || newDraftKey(failed?.payload?.projectId, failed?.payload?.backend, failed?.payload?.instanceId);
        if (failedKey !== key || failed.deviceId !== session?.device?.id) continue;
        if (failed.recoveryScope && failed.recoveryScope !== scope) continue;
        if (failed.recoveryReason === "queue-edit-ended") continue;
        const editing = Boolean((capabilities.queuedEdit && editingQueuedMessage) || (capabilities.allowEdit && editingMessage));
        const empty = !editing && inputDraftEmpty(draftSnapshot());
        const desc = failed.recoveryReason === "scheduled-withdrawal"
          ? "定时消息已撤回，完整内容已保留；清空当前输入后可恢复，不会自动发送。"
          : failed.recoveryReason === "scheduled-edit-backup"
          ? "取回定时消息前的草稿已保留；清空当前输入后可恢复。"
          : failed.action === "editMessage"
          ? (empty ? "上次历史编辑未完成，修改文字已保留；恢复后请核对当前历史和原附件。"
            : "上次历史编辑未完成，修改文字已保留；清空当前输入后可恢复，当前草稿不会被覆盖。")
          : (empty ? "上次发送失败，原文字、Skill 和图片已保留，可恢复到输入框。"
            : "上次发送失败，原输入已保留；清空当前输入后可恢复，当前内容不会被覆盖。");
        const box = element("div", "pending-banner", desc);
        const restoring = restoringRecoveryIds.has(recId);
        box.append(createButton({
          label: "恢复输入",
          accessibleLabel: "恢复保留的输入，不会自动发送",
          variant: "text",
          size: "sm",
          compact: true,
          disabled: isReadOnly() || attachments.isLoading() || state.sending || state.stopping
            || !!activity?.busy || !!activity?.stopping || hasPending || editing || restoring
            || (capabilities.allowCreating ? !empty : false),
          onClick: async () => {
            if (isDisposed() || isReadOnly() || attachments.isLoading() || restoringRecoveryIds.has(recId)
                || state.sending || state.stopping || currentKey() !== key) return;
            const liveActivity = id ? receiptActivityForThread(id) : (creating ? receiptActivityForThread(null) : null);
            const liveEditing = Boolean((capabilities.queuedEdit && editingQueuedMessage) || (capabilities.allowEdit && editingMessage));
            if (liveActivity?.busy || liveActivity?.stopping || liveEditing) return;
            const current = draftSnapshot();
            if (!inputDraftEmpty(current) && !matchingDraft(current, failed.payload)) {
              if (capabilities.allowCreating) return;
              if (!await confirmAction("覆盖当前草稿", "恢复上次失败的输入将替换当前输入框内容，是否继续？", "恢复输入", true)) return;
            }
            if (isDisposed() || !isScopeValid() || currentKey() !== key || restoringRecoveryIds.has(recId)) return;
            restoringRecoveryIds.add(recId);
            renderSessionPendingArea();
            try {
              storeDraft(key, failed.draft);
              restoreDraft(key);
              // sessionRecovery 为 IndexedDB 不可用时的唯一 sessionStorage 备份，恢复到输入框后须继续保留直至成功发送。
              if (!failed.sessionRecovery) {
                try {
                  await persistInputDraft(key, false);
                  await recoveryStore.remove(failed.recoveryScope || scope, "failed", recId);
                  if (isScopeValid()) failedInputRecoveries.delete(recId);
                } catch (error) {
                  if (isScopeValid()) notice(recoveryStorageMessage(error), true);
                }
              }
            } finally {
              restoringRecoveryIds.delete(recId);
              if (!isDisposed()) updateComposer();
            }
            if (!isDisposed() && isScopeValid() && currentKey() === key) {
              focusPromptEditor(prompt, { intent: "user-edit", canTakeFocus });
            }
          }
        }));
        if (!capabilities.allowCreating) {
          box.append(createButton({
            label: "忽略",
            accessibleLabel: "丢弃上次失败保留的草稿",
            variant: "text",
            size: "sm",
            compact: true,
            onClick: () => {
              failedInputRecoveries.delete(recId);
              if (failed.sessionRecovery) persistSmallInputRecoveries();
              else void recoveryStore.remove(failed.recoveryScope || scope, "failed", recId).catch(() => {});
              renderSessionPendingArea();
            }
          }));
        }
        stage.append(box);
      }
    }

    if (capabilities.fullGoalControls === true) {
      renderGoalComposerRecovery(stage);
    }

    if (capabilities.allowCreating === true) {
      renderRelatedOperationStatus(stage);
    }

    const compaction = id ? currentCompaction(id) : null;
    // 用户要求（2026-12-07）：彻底去除输入区“正在压缩上下文…”提示，主会话与侧边会话统一复用 renderCompactionBanner，
    // 仅在旧设备授权异常或回执结果未知/待确认时渲染恢复横幅，不再保留侧边独立分支。
    renderCompactionBanner(stage, id, compaction, capabilities.allowCreating === true ? undefined : {
      thread: pane.state?.thread || null,
      isClaude: backend === "claude",
      canReload: true,
      compactButtons: true,
      onReload: () => pane.reloadThread().catch(() => {}),
      onUnlocked: () => { if (!isDisposed()) updateComposer(); },
    });

    const children = [...(stage.children || [])];
    const sig = children.length
      ? JSON.stringify([
          id || "", creating, connected,
          receipt?.id || "", receipt?.receiptState || "", receipt?.action || "",
          compaction?.id || "", compaction?.state || "",
          children.map(summarizePendingNode)
        ])
      : "";
    const curSig = pendingArea.dataset?.pendingSignature ?? "";
    const curCount = pendingArea.children ? pendingArea.children.length : (pendingArea.childElementCount || 0);
    if (sig !== curSig || (sig && curCount === 0) || (!sig && curCount > 0)) {
      if (pendingArea.dataset) pendingArea.dataset.pendingSignature = sig;
      pendingArea.replaceChildren(...children);
    }
    if (!capabilities.allowCreating) {
      pendingArea.hidden = !children.length;
    }
  }

  // ---- 审批区（复用 composer-rules.js fitFloatingApprovalArea 与 approvals.js）----
  function fitSessionApprovalArea() {
    fitFloatingApprovalArea(approvalArea, {
      containerTop: pane.root?.getBoundingClientRect?.().top || 0,
      clearWhenEmpty: true
    });
  }

  function renderSessionApprovals() {
    if (!capabilities.fixedThread) {
      renderApprovals();
      return;
    }
    const t = activeThread();
    renderApprovals({
      root: approvalArea,
      thread: t,
      fileActions: pane.markdownOptions?.fileActions || null,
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
    if (capabilities.recordDiagnostics === true && typeof resetMainMetrics === "function") {
      resetMainMetrics();
      return;
    }
    if (metricsState) {
      clearTimeout(metricsState.timer);
      clearTimeout(metricsState.cacheTimer);
      clearTimeout(metricsState.durationTimer);
      metricsState.controller?.abort();
      for (const record of metricsState.metricNumbers?.values() || []) record.dispose?.();
    }
    metricsState = null;
    metricsNode.hidden = true;
    delete metricsNode.dataset.metrics;
    composerTooltips?.clearContent?.(metricsNode);
  }

  function resolveMetricsContext() {
    const id = currentThreadId();
    const t = activeThread();
    const instanceId = t ? conversationInstanceId(t) : "";
    if (!id || creatingNow() || !isScopeValid() || !pane.visible || document.hidden || isMissing() || !t || !instanceId
        || t.sideThreadClosed || session?.capabilities?.sessionMetrics !== true) return null;
    const backend = conversationBackend(t);
    const source = backend === "claude" ? "claude-native"
      : backend === "antigravity" ? "antigravity-acp"
      : (t.viewKind === "side" || t.serviceSide === true ? "codex-side" : "codex-rollout");
    return {
      key: JSON.stringify([currentScope(), instanceId, id, source, nativeConnectionVersion]),
      source,
      payload: { threadId: id, instanceId, backend }
    };
  }

  function renderMetrics() {
    if (metricsState) {
      clearTimeout(metricsState.cacheTimer); metricsState.cacheTimer = null;
      clearTimeout(metricsState.durationTimer); metricsState.durationTimer = null;
    }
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
      const num = (k, amount, fmt) => { used.add(k); return composerMetricNumber(metricsState, k, amount, fmt); };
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
    const currentThread = activeThread();
    const matchedTurn = sameTurn && latest && (!value.turnId || latest.id === value.turnId) ? latest : null;
    const passiveActive = Boolean(
      matchedTurn?.id
      && currentThread?.passiveActiveTurnId === matchedTurn.id
      && !compactionLocked(currentThreadId())
    );
    const passiveStartedAtMs = passiveActive ? currentThread.passiveStartedAtMs ?? null : null;
    const turnDuration = sameTurn
      ? composerMetricsTurnDuration(matchedTurn, value, {
        running: pane.isActiveThread(),
        passiveActive,
        passiveStartedAtMs
      }) : null;
    if (sameTurn && composerMetricsNumber(value.firstTokenMs)) timingData.push(["首 Token", formatDurationMs(value.firstTokenMs)]);
    if (sameTurn && composerMetricsNumber(turnDuration?.durationMs)) timingData.push(["本轮耗时", formatDuration(turnDuration.durationMs / 1000)]);
    if (sameTurn && composerMetricsNumber(value.cacheHitRate)) timingData.push(["缓存命中", `${Number((value.cacheHitRate * 100).toFixed(1))}%`]);
    if (sameTurn && composerMetricsNumber(value.tokensPerSecond)) timingData.push(["速度", `${Math.round(value.tokensPerSecond)}tk/s`]);
    if (sameTurn && value.turnId && composerMetricsNumber(value.generationDurationMs)) {
      timingData.push(["生成耗时", formatDurationMs(value.generationDurationMs)]);
      details.push(`生成耗时 ${composerMetricsDuration(value.generationDurationMs)}`);
    }
    if (sameTurn && composerMetricsNumber(value.firstTokenMs)) details.push(`首 Token 时间 ${composerMetricsDuration(value.firstTokenMs)}`);
    if (sameTurn && composerMetricsNumber(turnDuration?.durationMs)) details.push(`本轮耗时 ${formatDuration(turnDuration.durationMs / 1000)}`);
    if (sameTurn && composerMetricsNumber(value.cacheHitRate)) details.push(`缓存命中率 ${Number((value.cacheHitRate * 100).toFixed(1))}%`);
    if (latest && latest.id === value.turnId) {
      const timings = composerMetricsTurnTimings(latest, value.source);
      if (timings.tool != null) {
        const basis = value.source === "claude-native" ? "（调用至结果）" : timings.toolObserved ? "（按事件计时）" : "";
        const formatted = formatDurationMs(timings.tool);
        details.push(`工具耗时 ${formatted}${basis}`);
        timingData.push(["工具耗时", formatted]);
      }
      if (timings.compaction != null) {
        const formatted = formatDurationMs(timings.compaction);
        details.push(`上下文压缩耗时 ${formatted}${timings.compactionObserved ? "（按事件计时）" : ""}`);
        timingData.push(["压缩耗时", formatted]);
      }
    }
    const description = details.join(" · ");
    const content = sameTurn ? composerMetricsDetail(value, timingData) : null;
    metricsNode.setAttribute("role", "button");
    metricsNode.setAttribute("aria-haspopup", "dialog");
    metricsNode.setAttribute("aria-label", [labels.join("，"), content?.label, description].filter(Boolean).join("。"));
    const stateRef = metricsState;
    composerTooltips?.setHooks?.(metricsNode, {
      beforeOpen() {
        if (!isDisposed() && metricsState === stateRef && metricsNode.isConnected) renderMetrics();
      },
      onOpen() {
        if (!isDisposed() && metricsState === stateRef && metricsNode.isConnected) renderMetrics();
      },
      onClose() {
        if (metricsState === stateRef) {
          clearTimeout(stateRef.durationTimer); stateRef.durationTimer = null;
        }
      }
    });
    composerTooltips?.update?.(metricsNode, description, content);
    if (!isDisposed() && connected && pane.visible && !document.hidden && metricsNode.isConnected
        && turnDuration?.live && composerTooltips?.isOpen?.(metricsNode)) {
      const nextTickMs = Math.max(50, 1000 - (turnDuration.durationMs % 1000) + 1);
      metricsState.durationTimer = setTimeout(() => {
        if (!isDisposed() && connected && metricsState === stateRef
            && resolveMetricsContext()?.key === stateRef.key
            && metricsNode.isConnected && composerTooltips?.isOpen?.(metricsNode)) {
          renderMetrics();
        }
      }, nextTickMs);
    }
    if (connected && cache?.nextUpdateMs) {
      metricsState.cacheTimer = setTimeout(() => {
        if (!isDisposed() && connected && metricsState && resolveMetricsContext()?.key === metricsState.key && metricsNode.isConnected) {
          renderMetrics();
        }
      }, cache.nextUpdateMs);
    }
  }

  function syncMetricsPolling() {
    if (capabilities.recordDiagnostics === true && typeof syncMainMetrics === "function") {
      syncMainMetrics();
      return;
    }
    const ctx = resolveMetricsContext();
    if (!ctx) { resetMetrics(); return; }
    if (metricsState && metricsState.key !== ctx.key) resetMetrics();
    if (!metricsState) {
      const initial = normalizeComposerMetrics(activeThread()?.sessionMetrics);
      metricsState = {
        key: ctx.key,
        source: ctx.source,
        value: initial?.source === ctx.source ? initial : null,
        timer: null,
        cacheTimer: null,
        durationTimer: null,
        controller: null,
        inFlight: false,
        lastActive: pane.isActiveThread()
      };
    }
    // 与主面板 composer.js 对齐：每次同步都无条件刷新视图，确保轮次切换关闭旧弹窗、
    // 被动唤醒/转活跃立即启表、轮次结束立即冻结以及离线立即停表。
    renderMetrics();
    if (!connected) {
      clearTimeout(metricsState.timer); metricsState.timer = null;
      clearTimeout(metricsState.cacheTimer); metricsState.cacheTimer = null;
      clearTimeout(metricsState.durationTimer); metricsState.durationTimer = null;
      metricsState.controller?.abort(); metricsState.controller = null;
      return;
    }
    const nowActive = pane.isActiveThread();
    if (metricsState.lastActive !== nowActive) {
      metricsState.lastActive = nowActive;
      if (nowActive && metricsState.timer != null) {
        clearTimeout(metricsState.timer);
        metricsState.timer = null;
      }
    }
    if (metricsState.inFlight || metricsState.timer != null) return;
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
        // 与主面板一致：新轮次尚无本轮实测值时保留上一轮快照，不提前清空速度与本轮统计。
        if (normalized && normalized.source === ctx.source
            && (normalized.totalIncomplete || !composerMetricsHasTurn(stateRef.value) || composerMetricsHasTurn(normalized))) {
          stateRef.value = normalized;
          pane.applySessionMetrics?.(normalized, { threadId: ctx.payload.threadId });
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

  function onRebind() {
    scheduledMessages = [];
    scheduledLoaded = false;
    scheduledReloadPending = false;
    scheduledController?.abort();
    scheduledController = null;
    approvalArea._paneApprovalSignature = null;
    resetMetrics();
  }

  function dispose() {
    if (scheduleDialog) {
      closeSessionScheduleDialog();
      scheduleDialog.remove();
      scheduleDialog = null;
    }
    resetMetrics();
    scheduledReloadPending = false;
    cancellingScheduledIds.clear();
    restoringRecoveryIds.clear();
    scheduledController?.abort();
    scheduledController = null;
    approvalArea._approvalCommandResizeObserver?.disconnect?.();
    approvalArea._approvalCommandResizeObserver = null;
  }

  return {
    getScheduleDialog: () => capabilities.fullScheduledControls === true ? getScheduledMessageDialog() : scheduleDialog,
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
    onRebind,
    dispose
  };
}
