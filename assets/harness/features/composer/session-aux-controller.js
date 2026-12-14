// 可实例化会话辅助区域控制器（SessionAuxController）：
// 统一承载主会话与侧边会话面板的排队消息、定时消息与时间选择弹窗、目标状态条、
// 待确认回执/压缩/删除/失败恢复横幅、审批区避让挂载与 sessionMetrics 统计轮询。

import {
  closeComposerMenus,
  renderQueueArea as renderFullQueueArea,
  renderQueuedEditRecoveryControls,
  resolvePending,
  selectThread,
} from "../../core/actions.js";
import { ACTION_GUARD_CODES, canScheduleMessage } from "../../core/action-guards.js";
import { getConnected, getNativeConnectionVersion, session } from "../../core/state.js";
import { recoveryStore } from "../../core/stores.js";
import { randomId } from "../../core/util.js";
import { recoveryStorageMessage } from "../../recovery-store.js";
import { createButton } from "../../ui/button.js";
import { closeDateTimePicker } from "../../ui/datetime.js";
import { confirmAction } from "../../ui/dialog.js";
import { element } from "../../ui/dom.js";
import { notice } from "../../ui/notice.js";
import { closePopup } from "../../ui/popup.js";
import { composerTooltips } from "../../ui/tooltip.js";
import { api } from "../api.js";
import { renderApprovals } from "../approvals.js";
import { renderClaudeControlNotices } from "../claude-notices.js";
import { compactionLocked, currentCompaction, renderCompactionBanner } from "../conversation/compaction.js";
import { savePending } from "../conversation/pending-store.js";
import { receiptActivityForPayload, receiptActivityForThread } from "../conversation/receipt-context.js";
import { receiptById, receiptForPayload } from "../conversation/receipt-registry.js";
import { manuallyResolveGoalComposer, renderGoalComposerRecovery } from "../goal/composer-submission.js";
import { goalComposerAction, goalComposerRecoveries, goalRecordThreadId } from "../goal/state.js";
import { createGoalStatusController } from "../goal/status.js";
import { editingMessage, setEditingMessage } from "../messages/message-edit.js";
import { finishQueueDrag, reconcileQueuedEditRecovery } from "../queue/queue.js";
import { getPaneEditingQueuedMessage, queueDrag, queuedEditActions } from "../queue/state.js";
import { antigravityThreadId, backendConnected, claudeThreadId, conversationBackend, privateInputScope } from "../session/capabilities.js";
import { conversationInstanceId, sessionInstanceEnabled } from "../session/instances.js";
import { renderRelatedOperationStatus } from "../session/related.js";
import { threadDeleted, threadDeletionLocked } from "../sidebar/deletion-state.js";
import { fitFloatingApprovalArea, isPersistentSideThread, maxScheduledAtMs, minScheduledAtMs } from "./composer-rules.js";
import { creationProject } from "./creation-state.js";
import { recoverFailedInput } from "./draft-restore.js";
import {
  failedInputRecoveries,
  inputDraftEmpty,
  matchingDraft,
  newDraftKey,
  persistInputDraft,
  persistSmallInputRecoveries,
  recoveryGeneration,
  storeDraft,
} from "./drafts.js";
import { composerMetricsHasTurn, normalizeComposerMetrics, renderMetricsIntoNode } from "./metrics.js";
import { ensureScheduledPromptSpacing, focusPromptEditor, promptPlainText, promptSelection, writePromptContent } from "./prompt-editor.js";
import {
  createScheduledMessageDialog,
  getScheduledMessageDialog,
  openScheduledMessagePicker as openFullSchedulePicker,
  reloadScheduledMessages,
  renderScheduledMessages as renderFullScheduledMessages,
} from "./scheduled-message.js";
import { scheduledTimeLabel } from "./scheduled-state.js";
import { claudeGiveUpDelayMs, pendingFeedbackReady } from "./send-state.js";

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
  getPendingReceipt = null,
  canTakeFocus,
  draftSnapshot,
  rememberDraft,
  restoreDraft,
  updateComposer,
  syncMainMetrics = null,
  resetMainMetrics = null,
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
  let metricsState = null;
  const cancellingScheduledIds = new Set();
  const restoringRecoveryIds = new Set();

  const currentThreadId = () => getThreadId();
  const creatingNow = () => capabilities.allowCreating === true && isCreating();
  const currentScope = () => getOwnerScope();
  const currentKey = () => getDraftKey();
  const isPaneOnlineNow = () => (pane.primaryMain ? getConnected() : backendConnected(activePaneBackend()));

  // ARCH-003 / UI-010 单源门禁：侧边与主会话定时弹窗均统一经 core/action-guards.js 的 canScheduleMessage 判定，
  // 额度受限、排队/暂停或运行中均不误拦截定时发送，仅在能力关闭、离线、只读、删除锁定、目标模式冲突或活跃编辑态时统一禁用。
  function buildScheduleGuardSnapshot(overrides = {}) {
    const creating = creatingNow();
    const id = creating ? "" : currentThreadId();
    const t = creating ? null : activeThread();
    const backend = activePaneBackend();
    const instanceId = activePaneInstanceId();
    const activity = id ? receiptActivityForThread(id) : creating ? receiptActivityForPayload({ backend, instanceId, projectId: creationProject }) : null;
    const activeQueuedEdit = capabilities.queuedEdit === true ? getPaneEditingQueuedMessage(pane) : null;
    const editingMsg = capabilities.allowEdit === true && Boolean(editingMessage);
    const pendingReceiptRecord = typeof getPendingReceipt === "function" ? getPendingReceipt() : id ? receiptForPayload({ threadId: id }) : null;
    const deleting = !creating && Boolean(id && (threadDeletionLocked(id) || threadDeleted(id)));
    return {
      thread: t,
      threadId: id || null,
      supportsScheduled: session?.capabilities?.scheduledMessages === true,
      connected: Boolean(isPaneOnlineNow()),
      instanceEnabled: !instanceId || sessionInstanceEnabled(instanceId) !== false,
      deleting,
      readOnly: Boolean(isReadOnly()),
      creating,
      hasThread: Boolean(id && t),
      backend,
      running: Boolean(!creating && pane?.isActiveThread?.()),
      compacting: Boolean(id && compactionLocked(id)),
      quotaLimited: Boolean(t?.quotaLimited),
      goalMode: Boolean(state.selectedGoal),
      editingMessage: editingMsg,
      editingQueued: Boolean(activeQueuedEdit),
      editingQueuedLoading: Boolean(activeQueuedEdit?.state === "starting" || activeQueuedEdit?.hydrating),
      busySending: Boolean(state.sending || activity?.busy),
      busyStopping: Boolean(state.stopping || activity?.stopping),
      pendingReceipt: Boolean(pendingReceiptRecord),
      attachmentsLoading: Boolean(attachments?.isLoading?.()),
      ...overrides,
    };
  }

  function evaluateScheduleGuard(overrides = {}) {
    return canScheduleMessage(buildScheduleGuardSnapshot(overrides));
  }

  // ---- 定时发送时间选择弹窗 ----
  function closeSessionScheduleDialog() {
    closeDateTimePicker({ restoreFocus: false, revert: false });
    if (scheduleDialog?.open) scheduleDialog.close();
  }

  let sessionDateTimeModulePromise = null;
  function loadSessionDateTimeModule() {
    if (!sessionDateTimeModulePromise) sessionDateTimeModulePromise = import("../../ui/datetime.js");
    return sessionDateTimeModulePromise;
  }

  async function openSchedulePicker() {
    if (capabilities.fullScheduledControls === true) {
      await openFullSchedulePicker();
      return;
    }
    const guard = evaluateScheduleGuard({ scheduledAtMs: null });
    if (!guard.allowed) {
      const unsupportedCode = typeof ACTION_GUARD_CODES !== "undefined" ? ACTION_GUARD_CODES.SCHEDULED_UNSUPPORTED : "scheduled_unsupported";
      if (guard.code !== unsupportedCode && guard.reason) {
        notice(guard.reason, true);
      }
      return;
    }
    const selection = prompt ? promptSelection(prompt) : null;
    closeComposerMenus();
    closePopup();
    closeDateTimePicker({ restoreFocus: false, revert: false });
    const dt = await loadSessionDateTimeModule();
    if (!isScopeValid() || !evaluateScheduleGuard({ scheduledAtMs: null }).allowed) return;
    const { setDateTimeBounds, setDateTimeInvalid, setDateTimeValue } = dt;
    const dialog = scheduleDialog?.isConnected
      ? scheduleDialog
      : (scheduleDialog = createScheduledMessageDialog({
          closePickerOptions: { restoreFocus: false, revert: false },
          dateTime: { ...dt, closeDateTimePicker },
          isScopeValid,
          evaluateGuard: evaluateScheduleGuard,
          onConfirm: value => {
            state.selectedGoal = null;
            state.selectedScheduledAt = value;
            writePromptContent(prompt, promptPlainText(prompt));
            const shift = ensureScheduledPromptSpacing(prompt);
            if (shift && scheduleDialogPromptSelection) {
              scheduleDialogPromptSelection = {
                ...scheduleDialogPromptSelection,
                start: scheduleDialogPromptSelection.start + shift,
                end: scheduleDialogPromptSelection.end + shift,
              };
            }
            rememberDraft();
            updateComposer();
            scheduleDialogRestorePrompt = true;
          },
          onAfterClose: () => {
            const restore = scheduleDialogRestorePrompt ? scheduleDialogPromptSelection : null;
            scheduleDialogPromptSelection = null;
            scheduleDialogRestorePrompt = false;
            // 确认保存定时发送时主动展开编辑区（user-edit）并还原选区；取消关闭走 passive-restore，不抢审批紧凑框焦点
            focusPromptEditor(prompt, {
              intent: restore ? "user-edit" : "passive-restore",
              selection: restore,
              canTakeFocus,
            });
          },
        }));
    scheduleDialogPromptSelection = selection;
    scheduleDialogRestorePrompt = false;
    const { input: pickerInput, error: errorEl, open } = dialog.scheduleFields;
    errorEl.textContent = "";
    setDateTimeInvalid(pickerInput, false);
    const min = minScheduledAtMs(),
      max = maxScheduledAtMs();
    setDateTimeBounds(pickerInput, { min, max });
    setDateTimeValue(pickerInput, state.selectedScheduledAt && state.selectedScheduledAt >= min ? state.selectedScheduledAt : min);
    open();
    queueMicrotask(() => {
      if (dialog.open) pickerInput.focus({ preventScroll: true });
    });
  }

  // ---- 排队消息区渲染 ----
  // 用户要求（2026-12-08）：侧边会话与主会话完全共用同一套排队消息渲染、拖拽/键盘排序、按钮（引导/重试/恢复）与 ⋯ 更多菜单，
  // 不显示多余的排队数量头，且按 pane 隔离操作与排队编辑状态。同步核对：features/queue/queue.js、conversation-pane.js。
  function renderSessionQueueArea() {
    if (isMissing()) {
      queuedArea.replaceChildren();
      queuedArea.hidden = true;
      return;
    }
    renderFullQueueArea(queuedArea, pane);
  }

  function onQueueSnapshotApplied({ threadId, edits } = {}) {
    if (pane.primaryMain || capabilities.queuedEdit !== true) return null;
    reconcileQueuedEditRecovery(threadId, edits);
    return null;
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
          if (pane.state.thread?.id === id && Number.isSafeInteger(result?.revision) && result.revision >= (pane.state.thread.scheduledMessageRevision ?? -1)) {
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
        element("span", "scheduled-message-text", item.prompt || (quoteCount ? `含 ${quoteCount} 处引用` : "（仅附件）")),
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
            },
          }),
        );
      }
      row.append(info, actions);
      list.append(row);
    }
    scheduledArea.replaceChildren(list);
  }

  // ---- 目标状态区（统一委托给 goal/status.js 的 createGoalStatusController） ----
  const goalStatusController = createGoalStatusController({
    root: goalArea,
    pane,
    capabilities,
    getThreadId: currentThreadId,
    isDisposed,
    isScopeValid,
    isMissing,
    isReadOnly,
    activeThread,
    activeBackend: activePaneBackend,
    isGoalSupported: isPersistentSideThread,
    reloadThread: () => pane.reloadThread(),
  });
  const renderSessionGoalStatus = () => goalStatusController.render();
  const stopSessionGoalLiveTimer = () => goalStatusController.stopTimer();

  // ---- 待确认回执、压缩、删除与失败恢复横幅 ----
  function summarizePendingNode(node) {
    return [
      node.tagName || node.tag || "",
      node.className || "",
      node.textContent || "",
      node.disabled === true,
      node.hidden === true,
      node.title || "",
      typeof node.getAttribute === "function" ? node.getAttribute("aria-label") || "" : "",
      ...(node.children ? [...node.children].map(summarizePendingNode) : []),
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
      stage.append(element("div", "pending-banner", "此会话实例尚未启用。可在「设置 → 会话实例」中启用对应运行环境。"));
    }

    // 用户要求（2026-12-07）：去除输入区与其他界面位置重复的状态横幅：
    // 会话删除核对由侧边栏会话行菜单承担，无项目新建与目标模式拦截说明由发送按钮/菜单提示承担，不再在 pendingArea 重复展示。
    if (capabilities.allowCreating === true) {
      renderClaudeControlNotices(stage);
    }

    const receipt = typeof getPendingReceipt === "function" ? getPendingReceipt() : id ? receiptForPayload({ threadId: id }) : null;
    const receiptActivity = id
      ? receiptActivityForThread(id)
      : typeof creating === "boolean" && creating
        ? receiptActivityForPayload({ backend, instanceId, projectId: creationProject })
        : null;
    const sendingPayloadNow = state.sendingPayload || receiptActivity?.sending?.payload || null;
    // 与主会话对齐：正常在途发送或尚未达到异常反馈门槛时不闪现回执横幅。
    if (
      receipt &&
      (!sendingPayloadNow || receipt.payload !== sendingPayloadNow) &&
      (receipt.invalid ||
        (receipt.deviceId && session?.device?.id && receipt.deviceId !== session.device.id) ||
        receipt.recoveryUnavailable ||
        (!receipt.agySending && pendingFeedbackReady(receipt)))
    ) {
      const unavailable = !!(
        receipt.invalid ||
        (receipt.deviceId && session?.device?.id && receipt.deviceId !== session.device.id) ||
        receipt.recoveryUnavailable
      );
      const pendingGoal = goalComposerAction(receipt.action, receipt.payload);
      const pendingQueueItem = ["steerQueued", "removeQueued", "pauseQueued", "resumeQueued"].includes(receipt.action);
      const pendingWithdrawal = receipt.action === "withdrawScheduledMessage";
      // 用户要求（2026-11-25、2026-12-02 扩展）：Claude 与 Antigravity 的发送/编辑由 Harness 自动结案，不显示“查回执”或“已人工确认”。
      const claudeOrAgyMessage =
        !unavailable &&
        ["send", "editMessage"].includes(receipt.action) &&
        (backend === "claude" || backend === "antigravity" || claudeThreadId(receipt.payload?.threadId) || antigravityThreadId(receipt.payload?.threadId));
      const box = element(
        "div",
        "pending-banner",
        unavailable
          ? "回执损坏或属于旧授权。请检查原生会话后人工解除锁定，不会自动重发。"
          : claudeOrAgyMessage
            ? "正在确认消息送达，确认后会自动更新，无需操作。"
            : receipt.action === "reorderQueued"
              ? "正在确认队列排序结果。"
              : receipt.action === "forkThread"
                ? "正在确认新聊天分支创建结果；不会重复创建。"
                : pendingWithdrawal && receipt.receiptMissing
                  ? "未找到定时消息撤回回执，请检查定时消息列表与草稿；不会重复撤回或发送。"
                  : pendingWithdrawal
                    ? "正在确认定时消息撤回结果；原内容与回执已保留，不会重复撤回或发送。"
                    : pendingGoal
                      ? "正在确认目标提交结果。"
                      : pendingQueueItem && receipt.receiptMissing
                        ? "未找到队列操作回执，请核对原生会话；不会自动重发。"
                        : pendingQueueItem
                          ? receipt.action === "steerQueued"
                            ? "正在确认队列引导结果。"
                            : receipt.action === "pauseQueued"
                              ? "正在确认队列暂停结果。"
                              : receipt.action === "resumeQueued"
                                ? "正在确认队列恢复结果。"
                                : "正在确认队列删除结果。"
                          : queuedEditActions.has(receipt.action)
                            ? "正在确认队列编辑结果。"
                            : "正在确认消息送达结果。",
      );
      if (!unavailable && capabilities.queuedEdit === true && queuedEditActions.has(receipt.action)) {
        renderQueuedEditRecoveryControls(box, receipt.payload.threadId, receipt.payload.editId, pane);
      } else if (!unavailable && !claudeOrAgyMessage) {
        box.append(
          createButton({
            label: "查回执",
            accessibleLabel: pendingGoal
              ? "查询原目标提交回执，不会再次提交"
              : pendingQueueItem
                ? "只查询原队列操作回执，不会重复提交"
                : pendingWithdrawal
                  ? "查询原定时消息撤回回执，不会重复取回"
                  : receipt.action === "forkThread"
                    ? "查询原分支回执，不会重复创建"
                    : "查询此消息的送达回执",
            variant: "text",
            size: "sm",
            compact: true,
            disabled: !(typeof pane !== "undefined" && pane?.primaryMain === false
              ? backendConnected(typeof activePaneBackend === "function" ? activePaneBackend() : backend)
              : getConnected()),
            onClick: () => void resolvePending(receipt),
          }),
        );
      }
      const createdGoalThreadId = capabilities.allowCreating === true && pendingGoal && goalRecordThreadId(receipt);
      if (!unavailable && createdGoalThreadId && id !== createdGoalThreadId) {
        box.append(
          createButton({
            label: "打开已创建会话",
            accessibleLabel: "打开已创建的会话，只读取数据",
            variant: "text",
            size: "sm",
            onClick: () => void selectThread(createdGoalThreadId, { closeSidebar: false }),
          }),
        );
      }
      if (pendingGoal && !unavailable && capabilities.fullGoalControls === true) {
        box.append(
          createButton({
            label: "已人工核对",
            accessibleLabel: "在本机核对后解除目标提交锁定",
            variant: "text",
            size: "sm",
            onClick: () => void manuallyResolveGoalComposer(receipt),
          }),
        );
      } else if (
        !claudeOrAgyMessage &&
        !queuedEditActions.has(receipt.action) &&
        (unavailable || (!pendingQueueItem && !pendingWithdrawal) || receipt.receiptMissing)
      ) {
        box.append(
          createButton({
            label: pendingGoal && !unavailable ? "已人工核对" : "已人工确认",
            accessibleLabel: "确认检查会话后解除锁定",
            variant: "text",
            size: "sm",
            compact: true,
            onClick: async () => {
              const generation = recoveryGeneration;
              const title = pendingWithdrawal ? "解除定时撤回锁定" : pendingQueueItem ? "解除队列操作锁定" : pendingGoal ? "核对目标提交" : "解除发送锁定";
              const body = pendingWithdrawal
                ? "请先检查定时消息列表与输入框草稿。解除锁定不会重复撤回或发送；仅在已核对结果后继续。"
                : pendingQueueItem
                  ? "请先检查本机或网页会话中的队列状态。解除锁定不会重复提交该队列操作；仅在已核对结果后继续。"
                  : pendingGoal
                    ? "请先检查本机或网页会话中的目标状态。解除锁定不会重复提交该目标；仅在已核对结果后继续。"
                    : "请先检查本机或网页会话。解除锁定不会重发，但再次发送可能重复执行；仅在已核对结果后继续。";
              if (!(await confirmAction(title, body, "已核对，解除锁定", true))) return;
              if (isDisposed() || receiptById(receipt.id) !== receipt || privateInputScope(session) !== scope || generation !== recoveryGeneration) return;
              savePending(null, receipt);
              updateComposer();
              const paneOnlineNow = pane.primaryMain ? getConnected() : backendConnected(activePaneBackend());
              if (pendingWithdrawal && paneOnlineNow && currentThreadId() === receipt.payload?.threadId) {
                if (capabilities.fullScheduledControls === true) {
                  void reloadScheduledMessages(receipt.payload?.threadId).catch(() => {});
                } else {
                  void fetchScheduledMessages();
                }
              } else if (pendingQueueItem && paneOnlineNow && currentThreadId() === receipt.payload?.threadId) {
                void pane.reloadQueue?.().catch(() => {});
              } else if (paneOnlineNow && id) {
                void pane.reloadThread().catch(() => {});
              }
            },
          }),
        );
      }
      if (claudeOrAgyMessage && Number.isFinite(receipt.time) && Date.now() - receipt.time >= claudeGiveUpDelayMs) {
        box.append(
          createButton({
            label: "放弃等待",
            accessibleLabel: "放弃等待并把输入恢复到输入框，不会重发；若消息其实已送达，再次发送会重复",
            variant: "text",
            size: "sm",
            onClick: async () => {
              if (
                !(await confirmAction(
                  "放弃等待送达结果",
                  "等待较久仍无法确认这条消息是否送达。放弃后内容会恢复到输入框，不会自动重发；" + "如果它其实已经送达，再次发送会重复。",
                  "放弃并恢复输入",
                  true,
                )) ||
                receiptById(receipt.id) !== receipt
              )
                return;
              const previousEdit =
                capabilities.allowEdit && receipt.action === "editMessage" && editingMessage?.threadId === receipt.payload?.threadId ? editingMessage : null;
              if (previousEdit) setEditingMessage(null);
              try {
                await recoverFailedInput(receipt);
              } catch (error) {
                if (previousEdit) setEditingMessage(previousEdit);
                notice(error?.message || "输入恢复失败，原请求回执已保留，请勿重新发送。", true);
                return;
              }
              if (previousEdit) pane.scheduleMessages();
              if (receiptById(receipt.id) === receipt) savePending(null, receipt);
              updateComposer();
            },
          }),
        );
      }
      stage.append(box);
    }

    // 用户明确要求移除“排队消息已在其他操作中完成”提示，不再渲染任何 queue-edit-ended 恢复横幅。
    // 失败输入恢复横幅（覆盖普通发送失败、历史编辑失败、定时撤回与定时备份）。
    if (key) {
      const activity = id ? receiptActivityForThread(id) : creating ? receiptActivityForPayload({ backend, instanceId, projectId: creationProject }) : null;
      const hasPending = !!receipt || (!!id && goalComposerRecoveries.get(id)?.recoveryState === "unknown");
      for (const [recId, failed] of failedInputRecoveries) {
        const failedKey = failed?.payload?.threadId || newDraftKey(failed?.payload?.projectId, failed?.payload?.backend, failed?.payload?.instanceId);
        if (failedKey !== key || failed.deviceId !== session?.device?.id) continue;
        if (failed.recoveryScope && failed.recoveryScope !== scope) continue;
        if (failed.recoveryReason === "queue-edit-ended") continue;
        const activeQueuedEdit = getPaneEditingQueuedMessage(typeof pane !== "undefined" ? pane : null);
        const editing = Boolean((capabilities.queuedEdit && activeQueuedEdit) || (capabilities.allowEdit && editingMessage));
        const empty = !editing && inputDraftEmpty(draftSnapshot());
        const desc =
          failed.recoveryReason === "scheduled-withdrawal"
            ? "定时消息已撤回，完整内容已保留；清空当前输入后可恢复，不会自动发送。"
            : failed.recoveryReason === "scheduled-edit-backup"
              ? "取回定时消息前的草稿已保留；清空当前输入后可恢复。"
              : failed.action === "editMessage"
                ? empty
                  ? "上次历史编辑未完成，修改文字已保留；恢复后请核对当前历史和原附件。"
                  : "上次历史编辑未完成，修改文字已保留；清空当前输入后可恢复，当前草稿不会被覆盖。"
                : empty
                  ? "上次发送失败，原文字、Skill 和图片已保留，可恢复到输入框。"
                  : "上次发送失败，原输入已保留；清空当前输入后可恢复，当前内容不会被覆盖。";
        const box = element("div", "pending-banner", desc);
        const restoring = restoringRecoveryIds.has(recId);
        box.append(
          createButton({
            label: "恢复输入",
            accessibleLabel: "恢复保留的输入，不会自动发送",
            variant: "text",
            size: "sm",
            compact: true,
            disabled:
              isReadOnly() ||
              attachments.isLoading() ||
              state.sending ||
              state.stopping ||
              !!activity?.busy ||
              !!activity?.stopping ||
              hasPending ||
              editing ||
              restoring ||
              (capabilities.allowCreating ? !empty : false),
            onClick: async () => {
              if (
                isDisposed() ||
                isReadOnly() ||
                attachments.isLoading() ||
                restoringRecoveryIds.has(recId) ||
                state.sending ||
                state.stopping ||
                currentKey() !== key
              )
                return;
              const liveActivity = id
                ? receiptActivityForThread(id)
                : creating
                  ? receiptActivityForPayload({ backend, instanceId, projectId: creationProject })
                  : null;
              const liveQueuedEdit = getPaneEditingQueuedMessage(typeof pane !== "undefined" ? pane : null);
              const liveEditing = Boolean((capabilities.queuedEdit && liveQueuedEdit) || (capabilities.allowEdit && editingMessage));
              if (liveActivity?.busy || liveActivity?.stopping || liveEditing) return;
              const current = draftSnapshot();
              if (!inputDraftEmpty(current) && !matchingDraft(current, failed.payload)) {
                if (capabilities.allowCreating) return;
                if (!(await confirmAction("覆盖当前草稿", "恢复上次失败的输入将替换当前输入框内容，是否继续？", "恢复输入", true))) return;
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
            },
          }),
        );
        // 主会话与侧边面板统一开放“忽略”入口，允许用户在不清空当前草稿的前提下丢弃不再需要的恢复记录。
        box.append(
          createButton({
            label: "忽略",
            accessibleLabel: "丢弃保留的恢复草稿",
            variant: "text",
            size: "sm",
            compact: true,
            onClick: () => {
              failedInputRecoveries.delete(recId);
              if (failed.sessionRecovery) persistSmallInputRecoveries();
              else void recoveryStore.remove(failed.recoveryScope || scope, "failed", recId).catch(() => {});
              renderSessionPendingArea();
            },
          }),
        );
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
    renderCompactionBanner(
      stage,
      id,
      compaction,
      capabilities.allowCreating === true
        ? undefined
        : {
            thread: pane.state?.thread || null,
            isClaude: backend === "claude",
            canReload: true,
            compactButtons: true,
            onReload: () => pane.reloadThread().catch(() => {}),
            onUnlocked: () => {
              if (!isDisposed()) updateComposer();
            },
          },
    );

    const children = [...(stage.children || [])];
    const sig = children.length
      ? JSON.stringify([
          id || "",
          creating,
          pane.primaryMain ? getConnected() : backendConnected(activePaneBackend()),
          receipt?.id || "",
          receipt?.receiptState || "",
          receipt?.action || "",
          compaction?.id || "",
          compaction?.state || "",
          children.map(summarizePendingNode),
        ])
      : "";
    const curSig = pendingArea.dataset?.pendingSignature ?? "";
    const curCount = pendingArea.children ? pendingArea.children.length : pendingArea.childElementCount || 0;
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
      clearWhenEmpty: true,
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
      onFit: fitSessionApprovalArea,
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
    if (
      !id ||
      creatingNow() ||
      !isScopeValid() ||
      !pane.visible ||
      document.hidden ||
      isMissing() ||
      !t ||
      !instanceId ||
      t.sideThreadClosed ||
      session?.capabilities?.sessionMetrics !== true
    )
      return null;
    const backend = conversationBackend(t);
    const source =
      backend === "claude"
        ? "claude-native"
        : backend === "antigravity"
          ? "antigravity-acp"
          : t.viewKind === "side" || t.serviceSide === true
            ? "codex-side"
            : "codex-rollout";
    return {
      key: JSON.stringify([currentScope(), instanceId, id, source, getNativeConnectionVersion()]),
      source,
      payload: { threadId: id, instanceId, backend },
    };
  }

  function syncMetricsPolling() {
    if (capabilities.recordDiagnostics === true && typeof syncMainMetrics === "function") {
      syncMainMetrics();
      return;
    }
    const ctx = resolveMetricsContext();
    if (!ctx) {
      resetMetrics();
      return;
    }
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
        lastActive: pane.isActiveThread(),
      };
    }
    // 与主面板 composer.js 对齐：每次同步都无条件刷新视图，确保轮次切换保留上一轮详情并在新轮到达后无缝更新、
    // 被动唤醒/转活跃立即启表、轮次结束立即冻结以及离线立即停表。
    const paneOnline = () => (pane.primaryMain ? getConnected() : backendConnected(activePaneBackend()));
    const stateRef = metricsState;
    const metricsRenderOptions = {
      getLatestTurn: () => [...pane.state.turns.values()].at(-1),
      getTurnById: turnId => pane.state.turns.get(turnId) ?? null,
      getThread: activeThread,
      isRunning: () => pane.isActiveThread(),
      isCompactionLocked: () => compactionLocked(currentThreadId()),
      isStateActive: current => !isDisposed() && metricsState === current,
      isOnline: paneOnline,
      canLiveTick: () => !isDisposed() && pane.visible && !document.hidden,
      getContextKey: () => resolveMetricsContext()?.key,
    };
    renderMetricsIntoNode(metricsNode, stateRef, metricsRenderOptions);
    if (!paneOnline()) {
      clearTimeout(metricsState.timer);
      metricsState.timer = null;
      clearTimeout(metricsState.cacheTimer);
      metricsState.cacheTimer = null;
      clearTimeout(metricsState.durationTimer);
      metricsState.durationTimer = null;
      metricsState.controller?.abort();
      metricsState.controller = null;
      return;
    }
    const nowActive = pane.isActiveThread();
    if (metricsState.lastActive !== nowActive) {
      metricsState.lastActive = nowActive;
      metricsState.timingRetryKey = null;
      if (metricsState.timer != null) {
        clearTimeout(metricsState.timer);
        metricsState.timer = null;
      }
    }
    if (metricsState.inFlight || metricsState.timer != null) return;
    const run = async () => {
      if (isDisposed() || metricsState !== stateRef || !paneOnline() || !pane.visible || document.hidden) return;
      stateRef.inFlight = true;
      const controller = new AbortController();
      stateRef.controller = controller;
      try {
        const result = await api("/api/read/sessionMetrics", ctx.payload, undefined, controller.signal, { resourcePriority: "background" });
        if (controller.signal.aborted || metricsState !== stateRef || isDisposed()) return;
        if (result?.ok !== true || result.threadId !== ctx.payload.threadId || result.backend !== ctx.payload.backend) return;
        const normalized = normalizeComposerMetrics(result.metrics, stateRef.value);
        const latestId = [...pane.state.turns.values()].at(-1)?.id;
        if (latestId && stateRef.value?.turnId === latestId && normalized?.turnId && normalized.turnId !== latestId) return;
        // 新轮次尚无实测统计时保留上一轮完整快照（含速度），待新轮实测数据到达后一并替换；
        // 仅同轮自身出现缺口时撤掉先前总量。
        const sameTurnAsPrevious = !stateRef.value?.turnId || !normalized?.turnId || stateRef.value.turnId === normalized.turnId;
        if (
          normalized &&
          normalized.source === ctx.source &&
          ((sameTurnAsPrevious && normalized.totalIncomplete) || !composerMetricsHasTurn(stateRef.value) || composerMetricsHasTurn(normalized))
        ) {
          stateRef.value = normalized;
          const timingUnavailable = result.metrics?.requestTimingUnavailable === true;
          const timingKey = `${normalized.turnId}:${normalized.steps}:${timingUnavailable ? "u" : "ok"}`;
          if (
            ctx.source !== "claude-native" &&
            normalized.turnId === latestId &&
            (normalized.steps > (normalized.timedRequests || 0) || timingUnavailable) &&
            stateRef.timingRetryKey !== timingKey
          ) {
            stateRef.timingRetryKey = timingKey;
            stateRef.timingRetry = true;
          }
          pane.applySessionMetrics?.(normalized, { threadId: ctx.payload.threadId });
          renderMetricsIntoNode(metricsNode, stateRef, metricsRenderOptions);
        }
      } catch {
      } finally {
        stateRef.inFlight = false;
        if (stateRef.controller === controller) stateRef.controller = null;
        if (!isDisposed() && metricsState === stateRef && pane.visible && paneOnline() && !document.hidden) {
          stateRef.timer = setTimeout(
            () => {
              if (metricsState === stateRef) {
                stateRef.timer = null;
                void run();
              }
            },
            stateRef.timingRetry ? 300 : pane.isActiveThread() ? 2000 : 15000,
          );
          stateRef.timingRetry = false;
        }
      }
    };
    stateRef.timer = setTimeout(() => {
      if (metricsState === stateRef) {
        stateRef.timer = null;
        void run();
      }
    }, 300);
  }

  function cancelOwnedQueueDrag() {
    if (!queueDrag) return;
    const owned = pane?.primaryMain ? !queueDrag.pane || queueDrag.pane === pane || queueDrag.pane.primaryMain : queueDrag.pane === pane;
    if (owned) finishQueueDrag({ commit: false, render: false });
  }

  function onRebind() {
    goalStatusController.onRebind();
    cancelOwnedQueueDrag();
    scheduledMessages = [];
    scheduledLoaded = false;
    scheduledReloadPending = false;
    scheduledController?.abort();
    scheduledController = null;
    approvalArea._paneApprovalSignature = null;
    resetMetrics();
  }

  function dispose() {
    goalStatusController.dispose();
    cancelOwnedQueueDrag();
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
    getScheduleDialog: () => (capabilities.fullScheduledControls === true ? getScheduledMessageDialog() : scheduleDialog),
    openSchedulePicker,
    evaluateScheduleGuard,
    isScheduledLoaded: () => scheduledLoaded,
    loadScheduledMessages: fetchScheduledMessages,
    renderQueueArea: renderSessionQueueArea,
    onQueueSnapshotApplied,
    renderScheduledArea: renderSessionScheduledArea,
    renderGoalStatus: renderSessionGoalStatus,
    stopGoalLiveTimer: stopSessionGoalLiveTimer,
    renderPendingArea: renderSessionPendingArea,
    renderApprovals: renderSessionApprovals,
    fitApprovalArea: fitSessionApprovalArea,
    syncMetricsPolling,
    resetMetrics,
    cancelOwnedQueueDrag,
    invalidateApprovalSignature: () => {
      approvalArea._paneApprovalSignature = null;
    },
    onRebind,
    dispose,
  };
}
