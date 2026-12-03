// 输入区状态与发送：发送按钮/禁用状态更新、失败输入恢复提示、发送与停止生成、输入区滚动挂载与统计同步；发送中标记与反馈计时在 send-state.js。

import {
  chooseComposerImages, chooseComposerLocalInputs, composerAttachmentSnapshot, composerAttachmentsLoading,
  composerAttachmentsPayload, composerCanAddImages, composerCanAddLocalInputs, composerCanInlineStagedImages,
  composerConvertingStagedImages, composerHasAttachments, composerLocalInputsPayload,
  composerLocalInputsSupported, composerStagedImageConversionNote, inlineStagedComposerImages,
  setComposerAttachmentsDisabled
} from "../../attachments.js";
import { permissionModeKnown } from "../../permissions.js";
import { normalizeBackgroundTasks } from "../../background-tasks.js";
import { validateRemoteReceipt } from "../../channels.js";
import { composerInputContent } from "./input-content.js";
import { recordDiagnostic } from "../../diagnostics.js";
import { recoveryStorageMessage } from "../../recovery-store.js";
import { createButton } from "../../ui/button.js";
import { confirmAction } from "../../ui/dialog.js";
import { $, element } from "../../ui/dom.js";
import { icon } from "../../ui/icons.js";
import { notice } from "../../ui/notice.js";
import { activePopup, fitPopup, renderPopup } from "../../ui/popup.js";
import { setSelectOptions } from "../../ui/select.js";
import { composerTooltips } from "../../ui/tooltip.js";
import {
  applyQueuedSendResult, closeComposerMenus, loadModels, loadSidebar, mutate, reloadThread,
  renderGoalStatus, renderQueueArea, renderQueuedEditRecoveryControls,
  resolvePending, scheduleMessages, selectThread
} from "../../core/actions.js";
import { getMainPaneRef } from "../../core/pane-registry.js";
import {
  busy, connected, creating, nativeConnectionVersion, pageLeaving, selectedId, selectionToken,
  selectionVersion, session, sidebar, stopping, thread, turns
} from "../../core/state.js";
import { recoveryStore } from "../../core/stores.js";
import { randomId } from "../../core/util.js";
import { api } from "../api.js";
import { appearance } from "../appearance/theme.js";
import { renderClaudeControlNotices } from "../claude-notices.js";
import { clearThreadInlineError, setThreadInlineError } from "../conversation/history-state.js";
import { flushMainStreamPacer, flushStreamPacer } from "../conversation/stream-pacer.js";
import { syncClaudeUsage } from "./claude-usage.js";
import { externalHolderLabelFor } from "./composer-rules.js";
import { refitComposerMenus } from "./composer-menus.js";
import {
  codexCreationDefaultsState, creationInstanceId, creationProject, syncNewChatProjectPicker
} from "./creation-state.js";
import { clearSubmittedDraft, recoverFailedInput, restoreDraft } from "./draft-restore.js";
import {
  draftKey, failedInputRecoveries, inputDraftEmpty, newDraftKey, persistInputDraft,
  recoveryGeneration, snapshotDraft, storeDraft, submittedDrafts
} from "./drafts.js";
import {
  compactUsageDescription, composerMetricsContext, composerMetricsHasTurn,
  composerMetricsLatestTurn, composerMetricsState, contextUsage, normalizeComposerMetrics,
  renderComposerMetrics, resetComposerMetrics, setComposerMetricsState, updateContextUsage
} from "./metrics.js";
import { claudePendingSetting, syncBackendModels } from "./model-catalog.js";
import { currentEffort, currentModel, currentModelId, remoteFastKey, updateRemoteFast } from "./model-choice.js";
import {
  codexCreationDefaultsKey, loadCodexCreationDefaults, newAntigravityPermissionMode, newChatPreferenceScope,
  newClaudePermissionMode, newCodexPermissionMode, rememberedNewChatModel,
  rememberedNewChatSettings, selectCreatedThread
} from "./new-chat-settings.js";
import {
  instancePermissionCatalogs, modelChoiceVersion, modelLoadError, modelsLoadedAt, modelsPromise,
  remoteFastState, remoteFastWriting, selectedDraftFast, selectedEffort, selectedModel
} from "./options-state.js";
import { loadInstancePermissionCatalog, updateComposerPermissions } from "./permissions.js";
import { composerPrompt, effortLabels, resizeComposerInput, syncRequestedPromptEndFocus } from "./prompt-editor.js";
import { updatePromptOptimization } from "./prompt-optimization.js";
import {
  claudeGiveUpDelayMs, clearPendingFeedbackTimer, composerDiagnosticState, pendingFeedbackReady,
  prepareClaudeProjectCreation, queuedEditHasOriginalImages, sendSyncSatisfied, sending, setComposerDiagnosticState,
  setPendingFeedbackTimer, setThreadOwnershipRetry, threadOwnershipRetry
} from "./send-state.js";
import { beginSendTiming } from "./send-timing.js";
import { selectedSkills } from "./skill-catalog.js";
import { scheduledTimeLabel, selectedScheduledAt } from "./scheduled-state.js";
import {
  openScheduledMessagePicker, reloadScheduledMessages, renderScheduledMessages, scheduledMessagesSupported,
  submitScheduledMessage
} from "./scheduled-message.js";
import { compactCommandAvailable, renderSkillMenu } from "./skills.js";
import {
  compactContext, compactionInProgress, compactionLocked, compactionQueueSendReason,
  currentCompaction, renderCompactionBanner
} from "../conversation/compaction.js";
import { historyInitialized, setFollowMessages, updateScrollControl } from "../conversation/history-state.js";
import { tokenUsageVersion } from "../conversation/event-sync.js";
import { taskPlanScrollHandled } from "../conversation/task-plan-scroll.js";
import { pending } from "../conversation/pending-state.js";
import { receiptById, receiptForPayload, retryReceipt, syncReceiptSelection } from "../conversation/receipt-registry.js";
import { beginReceiptActivity, captureReceiptOwner, receiptInView, receiptNotice } from "../conversation/receipt-context.js";
import { savePending } from "../conversation/pending-store.js";
import {
  applyGoalComposerReceipt, manuallyResolveGoalComposer, renderGoalComposerRecovery
} from "../goal/composer-submission.js";
import {
  antigravityUnsupportedGoalControl, goalComposerReason, goalPrefix, selectGoalCommand
} from "../goal/composer.js";
import {
  goalComposerAction, goalComposerPlaceholder,
  goalRecordThreadId, goalVersion, selectedGoal
} from "../goal/state.js";
import {
  editingMessage, queuedEditSubmittingAction, setEditingMessage, updateMessageEditor
} from "../messages/message-edit.js";
import { reloadQueue } from "../queue/queue.js";
import { restoreUnfinishedQueuedMessageEdit, submitQueuedMessageEdit } from "../queue/queued-edit.js";
import { finishSendDisplay, rememberSendDisplay } from "../queue/sent-display.js";
import { editingQueuedMessage, queueVersion, queuedEditActions } from "../queue/state.js";
import { antigravityCommandSupported, claudeCommandSupported, claudeCompactMenuVisible } from "../session/action-capabilities.js";
import {
  activeBackend, antigravityThreadId, backendCapability, claudeNativeQueue, claudeThreadId, isActiveThread,
  isAntigravity, isClaude, privateInputScope, queueCapability, serviceSideThread, temporarySideThread,
  threadOwnedElsewhere, threadReadOnly, threadReadOnlyMessage, threadReleasableElsewhere
} from "../session/capabilities.js";
import { recordRuntimeDiagnostic, stream } from "../session/connection-state.js";
import {
  activeInstanceId, availableSessionInstances, newChatBackendOptions, sessionInstanceEnabled
} from "../session/instances.js";
import { renderRelatedOperationStatus, syncRelatedSessionLayout } from "../session/related.js";
import { syncRequestedSideInput } from "../session/side-panel.js";
import { currentThreadDisplay } from "../session/thread-cache.js";
import { rememberThreadDisplay, syncRelatedModelDisplay } from "../session/thread-display.js";
import { sessionMenu, sessionTools, workspaceOpenIn } from "../shell-state.js";
import { sidebarBusy } from "../sidebar/actions.js";
import {
  threadDeleted, threadDeletionChecks, threadDeletionKey, threadDeletionLocked, threadDeletions
} from "../sidebar/deletion-state.js";
import { checkThreadDeletion } from "../sidebar/thread-deletion.js";

function currentThreadOwnershipRetry(record = threadOwnershipRetry) {
  return !!record && !pageLeaving && record.threadId === selectedId && record.selectionToken === selectionToken
    && record.scope === privateInputScope(session) && record.connectionVersion === nativeConnectionVersion;
}
function renderThreadOwnership() {
  const retry = getMainPaneRef("ownershipRetryBtn") || $("#thread-ownership-retry");
  if (!retry) return;
  // 重试与“关闭其他占用”共用一个进行中记录：任一操作进行时两个按钮都禁用，只有发起的那个显示处理中状态。
  const working = currentThreadOwnershipRetry();
  const releasing = working && threadOwnershipRetry?.action === "release";
  retry.disabled = !connected || working;
  retry.textContent = working && !releasing ? "重试中…" : "重试";
  retry.setAttribute("aria-busy", String(working && !releasing));
  const release = getMainPaneRef("ownershipReleaseBtn") || $("#thread-ownership-release");
  if (!release) return;
  release.hidden = !threadReleasableElsewhere();
  release.disabled = !connected || working;
  release.textContent = releasing ? "关闭中…" : "关闭其他占用";
  release.setAttribute("aria-busy", String(releasing));
}
export async function retryThreadOwnership() {
  if (!threadOwnedElsewhere() || !connected || currentThreadOwnershipRetry()) return;
  const record = { threadId: selectedId, selectionToken, scope: privateInputScope(session),
    connectionVersion: nativeConnectionVersion };
  setThreadOwnershipRetry(record);
  renderThreadOwnership();
  try {
    // 用户要求这里只重新核对占用；不恢复其他客户端的会话、不创建分支，也不重发草稿或排队消息。
    await reloadThread();
    const form = getMainPaneRef("form") || $("#composer"), promptEl = getMainPaneRef("prompt") || $("#prompt");
    if (currentThreadOwnershipRetry(record) && !document.hidden && !threadOwnedElsewhere()
        && !threadReadOnly() && !form?.hidden && !promptEl?.disabled)
      promptEl?.focus({ preventScroll: true });
  } catch (error) {
    if (currentThreadOwnershipRetry(record)) notice(
      `检查会话占用失败：${error.message}`, true);
  } finally {
    if (threadOwnershipRetry === record) {
      setThreadOwnershipRetry(null);
      renderThreadOwnership();
    }
  }
}

// 用户要求提示里能看出是什么在占用：只按服务端核对出的进程类型和 PID 描述，不含命令行、目录或环境。
function externalHolderLabel(holder) {
  return externalHolderLabelFor(holder);
}
export async function releaseThreadHolders() {
  if (!threadReleasableElsewhere() || !connected || currentThreadOwnershipRetry()) return;
  const record = { threadId: selectedId, selectionToken, scope: privateInputScope(session),
    connectionVersion: nativeConnectionVersion, action: "release" };
  const holders = thread.externalHolders.map(externalHolderLabel);
  const scope = holders.length ? ` ${holders.length} 个进程：${holders.join("、")}` : "其他进程";
  // 用户要求关闭其他占用前必须确认：它会结束别的应用的进程，弹窗写明影响范围；Elves 自己的会话进程不受影响。
  if (!await confirmAction("关闭其他占用",
      `将结束正在使用这个会话的${scope}。它们正在执行的任务会被中断，未保存的内容可能丢失；`
      + "Elves 自己的会话进程不受影响。结束后可在这里继续使用该会话。",
      "关闭其他占用", true)) return;
  // 弹窗期间会话、授权或连接可能已变化；确认后重新核对，不能把旧确认用于另一个会话。
  if (!currentThreadOwnershipRetry(record) || !threadReleasableElsewhere() || currentThreadOwnershipRetry()) return;
  setThreadOwnershipRetry(record);
  renderThreadOwnership();
  try {
    const requestId = randomId();
    const receipt = validateRemoteReceipt(
      await api("/api/action/releaseExternalHolders", { threadId: record.threadId }, requestId), requestId);
    if (receipt.state === "failed")
      throw Object.assign(new Error(receipt.result?.message || "无法关闭其他占用"), { code: receipt.result?.code || 422 });
    if (receipt.state !== "completed") throw new Error("未能确认关闭结果，请点“重试”核对当前占用");
    try { await reloadThread(); }
    catch (error) {
      // 进程已经关闭，只是重新读取失败：不能报成“关闭失败”，让用户重试核对即可。
      if (currentThreadOwnershipRetry(record)) notice(`已关闭其他占用，但重新读取会话失败：${error.message}，请点“重试”核对。`, true);
      return;
    }
    if (currentThreadOwnershipRetry(record)) {
      if (threadOwnedElsewhere()) notice("已结束其他进程，但这个会话仍被占用，请点“重试”再核对。", true);
      else {
        notice("已关闭其他占用，可以继续使用这个会话。");
        const form = getMainPaneRef("form") || $("#composer"), promptEl = getMainPaneRef("prompt") || $("#prompt");
        if (!document.hidden && !threadReadOnly() && !form?.hidden && !promptEl?.disabled)
          promptEl?.focus({ preventScroll: true });
      }
    }
  } catch (error) {
    if (currentThreadOwnershipRetry(record)) notice(`关闭其他占用失败：${error.message}`, true);
    // 失败时可能已有部分进程退出，重新读取一次让提示反映实际占用；读取失败不覆盖上面的原因。
    if (currentThreadOwnershipRetry(record)) void reloadThread().catch(() => {});
  } finally {
    if (threadOwnershipRetry === record) {
      setThreadOwnershipRetry(null);
      renderThreadOwnership();
    }
  }
}

// 用户要求当前会话存在后台任务时，编辑框显示强调色发光描边，并为编辑区内的所有提示文字添加“后台任务执行中，”前缀。
function currentSessionHasBackgroundTasks() {
  if (creating || !connected || !selectedId || thread?.id !== selectedId) return false;
  if (typeof sessionMenu !== "undefined" && typeof sessionMenu?.hasBackgroundTasks === "function")
    return sessionMenu.hasBackgroundTasks() === true;
  return normalizeBackgroundTasks(thread?.backgroundTaskItems, thread?.backgroundTasks).length > 0;
}
function withBackgroundTaskPlaceholder(text, hasTasks = currentSessionHasBackgroundTasks()) {
  const prefix = "后台任务执行中，";
  const value = typeof text === "string" ? text : "";
  if (!hasTasks || !value || value.startsWith(prefix)) return value;
  return `${prefix}${value}`;
}

export function syncPendingFeedbackTimer() {
  clearPendingFeedbackTimer();
  const record = pending;
  if (!session || pageLeaving || document.hidden || !record || !receiptInView(record)
      || record.deviceId !== session.device.id || record.invalid || record.recoveryUnavailable
      || !pendingFeedbackReady(record)
      || !(["send", "editMessage"].includes(record.action)
        && (claudeThreadId(record.payload?.threadId) || antigravityThreadId(record.payload?.threadId)))) return;
  // 只更新已经出现的异常提示上的“放弃等待”按钮，不为正常在途的请求设置界面计时器。
  const remaining = record.time + claudeGiveUpDelayMs - Date.now();
  if (!Number.isFinite(remaining) || remaining <= 0) return;
  const version = selectionVersion, scope = privateInputScope(session);
  setPendingFeedbackTimer(setTimeout(() => {
    setPendingFeedbackTimer(null);
    if (pageLeaving || document.hidden || pending !== record || version !== selectionVersion || scope !== privateInputScope(session)) return;
    updateComposer();
  }, remaining));
}
export function updateComposer({ followEnd = false } = {}) {
  syncReceiptSelection();
  workspaceOpenIn?.updateContext();
  sessionTools?.updateContext();
  syncRelatedSessionLayout();
  const form = getMainPaneRef("form") || $("#composer");
  if (!form) return;
  const promptEl = getMainPaneRef("prompt") || $("#prompt");
  const send = getMainPaneRef("sendBtn") || $("#send");
  const permissionBtn = getMainPaneRef("permissionsBtn") || $("#permission-button");
  const projectSelectEl = getMainPaneRef("projectSelect") || $("#project-select");
  const backendSelect = getMainPaneRef("backendSelect") || $("#new-chat-backend");
  const modelButton = getMainPaneRef("modelBtn") || $("#model-button");
  const skillMenuEl = getMainPaneRef("skillMenu") || $("#skill-menu");
  // 用户要求仅在当前对应会话存在实时后台任务时点亮编辑框发光描边；切换会话、新建会话、断线或任务归零后立即熄灭。
  form.classList?.toggle("has-background-tasks", currentSessionHasBackgroundTasks());
  renderThreadOwnership();
  if (typeof restoreUnfinishedQueuedMessageEdit === "function") restoreUnfinishedQueuedMessageEdit();
  // 先恢复当前会话的缓存及保存状态，再决定发送按钮是否等待该会话的 Fast 写入。
  updateRemoteFast();
  if (permissionBtn) updateComposerPermissions();
  const sessionTypeEnabled = sessionInstanceEnabled(activeInstanceId());
  const distribution = JSON.stringify([availableSessionInstances(), appearance.sessionInstances, creationInstanceId]);
  if (backendSelect && backendSelect.dataset.wslDistribution !== distribution) {
    backendSelect.dataset.wslDistribution = distribution;
    setSelectOptions(backendSelect, newChatBackendOptions(), creationInstanceId);
  }
  // 用户要求已选会话顶部显示对应品牌；图标独立于标题文字，标题更新不会清掉图标，新建/欢迎页不残留旧品牌。
  const backendMark = $("#thread-backend-icon");
  if (backendMark) {
    const backend = selectedId ? activeBackend() : "";
    if (backendMark.dataset.backend !== backend) {
      backendMark.dataset.backend = backend;
      backendMark.hidden = !backend;
      backendMark.replaceChildren(...(backend ? [icon(backend)] : []));
    }
  }
  syncBackendModels();
  resizeComposerInput({ followEnd });
  renderGoalStatus();
  renderQueueArea();
  renderScheduledMessages();
  updateScrollControl();
  const typedGoal = goalPrefix(promptEl.value);
  const goalMode = !!selectedGoal || !!typedGoal;
  const active = isActiveThread(), prompt = composerPrompt(typedGoal && !selectedGoal
    ? promptEl.value.slice(typedGoal.end) : promptEl.value, selectedSkills, goalMode),
    hasAttachments = composerHasAttachments();
  // 用户要求修复 AGY 已有回复/思考中仍持续显示“同步中…”：同步阶段一旦本轮回复/思考到达，或目标会话已加载且进入执行/消息可见，立即释放按钮。
  if (sending?.phase === "syncing" && typeof sendSyncSatisfied === "function"
      && sendSyncSatisfied(sending, { creating, selectedId, thread, turns: typeof turns !== "undefined" ? turns : null, active })) {
    sending.release?.();
  }
  const goalReason = goalMode ? goalComposerReason({ submitting: true }) : "";
  const deleting = threadDeletionLocked();
  const unsupportedProjectless = creating && !projectSelectEl?.value && !backendCapability("projectlessCreation");
  const compaction = currentCompaction(), compacting = compactionLocked();
  const editing = !!editingMessage || !!editingQueuedMessage;
  // 定时发送只是保存消息、到期才走普通发送：执行中或压缩中都能设置，不受下面的即时发送限制。
  const scheduling = !!selectedScheduledAt && !editing;
  const compactionSendReason = compacting && !goalMode && !editing && !scheduling ? compactionQueueSendReason() : "";
  const queueOnly = !scheduling && !isClaude() && !isAntigravity() && compacting && !goalMode && !editing && !compactionSendReason;
  const unsupportedFiles = composerLocalInputsPayload().length > 0
    && session?.capabilities?.localFileInput !== true;
  const inputImages = composerAttachmentsPayload();
  const unifiedStaged = session?.capabilities?.unifiedStagedInputs === true;
  const convertingStagedImages = !unifiedStaged && typeof composerConvertingStagedImages === "function"
    && composerConvertingStagedImages();
  const stagedConversionNote = !unifiedStaged && typeof composerStagedImageConversionNote === "function"
    ? composerStagedImageConversionNote() : "";
  const canAutoInlineStagedImages = !unifiedStaged && typeof composerCanInlineStagedImages === "function"
    && !editing && !threadReadOnly() && !deleting && !busy && !stopping && (creating || !!selectedId)
    && inputImages.some(image => image.staged)
    && (isClaude() || isAntigravity())
    && session?.capabilities?.desktopCodexImageInput === true
    && composerCanInlineStagedImages();
  const adaptingStagedImages = convertingStagedImages || canAutoInlineStagedImages;
  const unsupportedStagedImages = !unifiedStaged && !adaptingStagedImages && inputImages.some(image => image.staged)
    && (isClaude() || isAntigravity() || session?.capabilities?.desktopCodexImageInput !== true);
  const unsupportedImages = unsupportedStagedImages
    || !editing && inputImages.length > 0 && !backendCapability("imageInput")
    || !!editingQueuedMessage?.imageEditing && inputImages.length > 0
      && !queueCapability("queuedImageEditing");
  const queueImageNote = editingQueuedMessage?.state === "editing"
    && queuedEditHasOriginalImages(editingQueuedMessage) && !editingQueuedMessage.imageEditing
    ? editingQueuedMessage.imageRemoval
      ? "当前运行的服务仅支持删除原图；更新程序后可添加图片。"
      : queueCapability("queuedImageEditing")
        ? "部分原图片无法安全编辑，本次仅修改文字，原图片会保留。"
        : "当前运行的服务仅支持修改文字，原图片会保留；更新程序后可增删图片。"
    : "";
  let attachmentNote = $("#attachment-support-note");
  if (!attachmentNote && $("#composer-attachments")) {
    attachmentNote = element("small", "attachment-support-note", "当前运行的服务尚不支持图片发送，请更新程序后再发送。");
    attachmentNote.id = "attachment-support-note";
    $("#composer-attachments").after(attachmentNote);
  }
  if (attachmentNote) {
    attachmentNote.textContent = unsupportedFiles
      ? "当前远程服务尚不支持文件和文件夹发送，请更新服务；附件已保留。"
      : adaptingStagedImages
      ? "正在适配图片以供当前实例发送…"
      : unsupportedStagedImages
      ? stagedConversionNote || "原图仅支持在具备此能力的 Elves 本机 Codex 会话发送，图片已保留。"
      : unsupportedImages
      ? editingQueuedMessage
        ? "当前运行的服务尚不支持编辑队列图片，修改已保留，请更新程序后再发送。"
        : "当前运行的服务尚不支持图片发送，请更新程序后再发送。"
      : queueImageNote;
    attachmentNote.hidden = !unsupportedFiles && !adaptingStagedImages && !unsupportedImages && !queueImageNote;
  }
  // 用户要求压缩期间队列编辑与普通草稿一样可修改和发送，不能联动锁住输入框、附件或发送按钮；
  // 但实例类型在设置中停用时必须同步禁用附件增删，与输入框和发送按钮保持一致。
  setComposerAttachmentsDisabled(!sessionTypeEnabled || threadReadOnly() || deleting || busy || stopping
    || !!editingMessage || editing && !!pending || editingQueuedMessage?.state === "starting"
    || !!editingQueuedMessage?.hydrating || (!creating && !selectedId));
  const add = getMainPaneRef("addBtn") || $("#composer-add");
  const usage = contextUsage(currentThreadDisplay()?.tokenUsage);
  // 用户指定左侧“+”菜单从上到下为定时发送、压缩、目标、文件和文件夹、图片；本机文件入口仍仅在支持原生选择器的独立客户端显示。
  add.menuOptions = [
    ...(scheduledMessagesSupported() ? [{
      value: "scheduled", label: "定时发送", icon: "recent",
      // 用户要求定时发送的说明与“目标”一致，紧跟名称同行显示；未设置与已选时间都复用公共菜单排列。
      description: selectedScheduledAt ? scheduledTimeLabel(selectedScheduledAt) : "设置未来 24 小时内的发送时间",
      descriptionPlacement: "inline",
      disabled: creating || !!selectedGoal || !!editingMessage || !!editingQueuedMessage || threadReadOnly()
        || !selectedId || !connected,
      action: openScheduledMessagePicker
    }] : []),
    { value: "compact", label: "压缩", icon: "compactContext",
      // 用户要求“＋”中的压缩与目标保留同行说明，其字号和图标仍由公共菜单统一计算。
      description: compactUsageDescription(usage), descriptionPlacement: "inline",
      disabled: !compactCommandAvailable(), action: compactContext },
    { value: "goal", label: "目标", icon: "target",
      description: goalComposerReason() || "设置要持续追求的目标", descriptionPlacement: "inline",
      disabled: !!goalComposerReason(), action: () => selectGoalCommand(null) },
    ...(composerLocalInputsSupported() ? [{
      value: "files", label: "文件和文件夹", icon: "folderClosed",
      disabled: deleting || !composerCanAddLocalInputs() || session?.capabilities?.localFileInput !== true,
      // 用户要求点击一级菜单直接打开系统选择窗口，文件和文件夹无需先选类型。
      action: chooseComposerLocalInputs
    }] : []),
    { value: "images", label: "图片", icon: "image", disabled: deleting || !composerCanAddImages(), action: chooseComposerImages }
  // 用户要求临时侧边直接移除“目标”按钮，/ 菜单需同步隐藏；三端新建页均稳定展示禁用态“压缩”（除非实例明确不支持），Antigravity 目标入口按 ACP 动态能力探测开放。
  ].filter(option => (option.value !== "goal" || !temporarySideThread())
    && (!isAntigravity() || option.value !== "compact" || thread?.capabilities?.compact !== false)
    && (!isAntigravity() || option.value !== "goal"
      || typeof antigravityCommandSupported === "function" && antigravityCommandSupported("goal"))
    && (!isClaude()
      || (option.value === "compact"
        ? (typeof claudeCompactMenuVisible === "function" ? claudeCompactMenuVisible() : claudeCommandSupported("compact"))
        : option.value !== "goal" || claudeCommandSupported("goal"))));
  add.disabled = add.menuOptions.every(option => option.disabled);
  if (activePopup?.trigger === add) renderPopup({ skipUnchanged: true });
  // 用户要求从其他实例切换到 Claude/Antigravity 时仍能正常发送图片；先同步附件禁用态，再自动把暂存原图转为内联图。
  if (typeof canAutoInlineStagedImages !== "undefined" && canAutoInlineStagedImages
      && typeof inlineStagedComposerImages === "function")
    void inlineStagedComposerImages({ silentStart: true });
  const queuedEditAction = queuedEditSubmittingAction();
  // 各实例的正常发送只显示原按钮忙态。后台明确返回 pending 时按钮继续等待，不盖住已执行轮次的停止入口。
  const receiptSending = (pending?.agySending === true || pending?.receiptState === "pending"
    && ["send", "create", "editMessage", "setGoal"].includes(pending.action)) && !active && !pending.invalid && !pending.recoveryUnavailable
    && pending.deviceId === session?.device?.id && (!pending.operationScope || pending.operationScope === privateInputScope(session))
    && (pending.payload?.threadId ? pending.payload.threadId === selectedId
      : creating && pending.selectionToken === selectionToken);
  const sendingLabel = sending ? sending.phase === "syncing" ? "同步中…" : "发送中…"
    : receiptSending ? "发送中…" : queuedEditAction === "cancelQueuedEdit" ? "处理中…" : queuedEditAction === "editQueued" ? "发送中…" : "";
  const sendStatus = getMainPaneRef("sendStatus") || $("#send-status");
  if (sendStatus && sendStatus.textContent !== sendingLabel) sendStatus.textContent = sendingLabel;
  // 用户要求压缩执行中空输入显示停止；有正文或附件时仍可加入原生队列，旧 print 会话保留原停止行为。
  // 用户要求排队取回后沿用普通发送图标和文案；空草稿不能误显示停止当前任务。
  // 只有定时标记、还没有正文时仍按空输入处理，执行中保留停止按钮。
  const action = sending || receiptSending ? "sending" : editingQueuedMessage || scheduling && (prompt || hasAttachments) ? "send"
    : isClaude() && !claudeNativeQueue() && active && selectedId ? "stop"
    : !goalMode && !editing && (active || compactionInProgress(compaction))
      && ((!prompt && !hasAttachments) || pending) && selectedId ? "stop" : "send";
  send.dataset.queuedEditState = editingQueuedMessage?.state || "";
  const stopLabel = compacting ? "停止压缩" : "停止生成";
  const sendLoading = action === "sending" || !!queuedEditAction;
  if (send.dataset.action !== action || send.dataset.loading !== String(sendLoading)) {
    send.dataset.action = action;
    send.dataset.loading = String(sendLoading);
    const indicator = sendLoading ? element("span", "spinner")
      : icon(action === "stop" ? "stop" : "arrowUp");
    indicator.setAttribute("aria-hidden", "true");
    send.replaceChildren(indicator);
  }
  send.setAttribute("aria-label", sendingLabel || (goalMode ? "创建目标"
    : action === "stop" ? stopLabel : scheduling ? "设置定时发送" : queueOnly ? "发送到原生消息队列" : "发送消息"));
  send.title = sendingLabel || (editingQueuedMessage ? "发送消息" : editingMessage ? "请先完成消息编辑" : goalMode ? goalReason || "创建目标"
    : action === "stop" ? stopLabel : scheduling ? `设置定时发送：${scheduledTimeLabel(selectedScheduledAt)}`
    : queueOnly ? "加入原生消息队列，压缩完成后执行" : compactionSendReason || (active ? "发送补充消息" : "发送消息"));
  const stagedNotice = typeof composerStagedImageConversionNote === "function" ? composerStagedImageConversionNote() : "";
  if (typeof composerConvertingStagedImages === "function" && composerConvertingStagedImages())
    send.title = "正在适配图片，请稍候";
  else if (unsupportedStagedImages) send.title = stagedNotice || "原图仅支持在具备此能力的 Elves 本机 Codex 会话发送";
  else if (unsupportedImages) send.title = "当前服务版本尚不支持图片发送，请先更新程序";
  if (unsupportedFiles) send.title = "请更新远程服务后发送文件和文件夹";
  if (unsupportedProjectless) send.title = "当前服务版本尚不支持无项目会话，请先更新程序或选择已有项目";
  send.setAttribute("aria-busy", String(busy || stopping || receiptSending));
  const blockedBy = !sessionTypeEnabled && action !== "stop" ? "backend-disabled"
    : editingMessage ? "message-edit" : editingQueuedMessage?.state === "starting" || editingQueuedMessage?.hydrating ? "queue-edit-loading"
    : deleting ? "delete" : busy ? "busy" : stopping ? "stopping"
    // 保存档位仅防止新消息抢先提交，停止当前任务无需等待 Fast 请求。
    : action !== "stop" && (getMainPaneRef("permissionsBtn") || (typeof $ === "function" ? $("#permission-button") : null))?.dataset?.saving === "true" ? "permissions-saving"
    : action !== "stop" && remoteFastWriting?.key === remoteFastKey() ? "fast-saving"
    : action !== "stop" && compactionSendReason ? compaction.deviceId && compaction.deviceId !== session?.device.id ? "compaction-scope"
      : compaction.state === "unknown" ? "compaction-unknown" : compaction.state === "pending" && !compaction.acknowledged && !compaction.nativeConfirmed
        ? "compaction-pending" : "compaction-unsupported"
    : !connected ? "offline" : !scheduling && isClaude() && !claudeNativeQueue() && active && action !== "stop" ? "claude-running"
    // 历史会话已保存当前模型时可直接续发；没有完整目录也不能强制用户先打开模型选择器。
    : isClaude() && !modelsLoadedAt && !currentThreadDisplay()?.model && action !== "stop" ? "claude-models" : threadReadOnly() ? "read-only" : unsupportedImages ? "images-unsupported"
    : unsupportedFiles ? "files-unsupported" : unsupportedProjectless ? "project-required" : goalReason ? "goal" : composerAttachmentsLoading() ? "images-loading"
    : action !== "stop" && pending ? "pending-receipt" : action !== "stop" && !prompt && !hasAttachments ? "empty"
    : !creating && (!selectedId || thread?.id !== selectedId) ? "thread-not-loaded" : "ready";
  send.disabled = blockedBy !== "ready";
  const diagnosticState = JSON.stringify([privateInputScope(session), selectedId, blockedBy, pageLeaving, connected, stream?.readyState]);
  if (diagnosticState !== composerDiagnosticState) {
    setComposerDiagnosticState(diagnosticState);
    recordRuntimeDiagnostic("composer.state", { blockedBy, draftChars: prompt.length,
      attachmentCount: composerAttachmentSnapshot().length });
  }
  (getMainPaneRef("prompt") || $("#prompt")).disabled = !sessionTypeEnabled || threadReadOnly() || deleting || !!editingMessage || editing && (busy || !!pending)
    || editingQueuedMessage?.state === "starting" || !!editingQueuedMessage?.hydrating || (!creating && !selectedId);
  syncRequestedSideInput();
  syncRequestedPromptEndFocus();
  // 外部占用只限制当前会话，仍允许新建其他聊天及使用侧栏菜单。
  $("#new-chat").disabled = session?.readOnly || threadReadOnly() && !threadOwnedElsewhere()
    || !connected && !((session?.capabilities?.claudeSessions || session?.capabilities?.antigravitySessions) && stream?.readyState === EventSource.OPEN);
  // 用户要求主会话和侧边队列编辑时仍可选择后续模型；执行中选择不写进排队消息，后续新发送才应用。
  (getMainPaneRef("modelBtn") || $("#model-button")).disabled = !sessionTypeEnabled || threadReadOnly() || deleting
    || !!(editingMessage || editingQueuedMessage) && (busy || stopping || !!pending || !connected);
  $("#sidebar-view-toggle").disabled = !sidebar;
  syncNewChatProjectPicker();
  if (backendSelect) backendSelect.disabled = !creating || threadReadOnly() || busy || stopping || !!pending;
  updatePromptOptimization();
  for (const control of document.querySelectorAll(".row-menu-button")) control.disabled = session?.readOnly || threadReadOnly() && !threadOwnedElsewhere() || sidebarBusy || !connected;
  fitPopup();
  // 用户要求当前会话存在后台任务时，编辑区内所有提示文字（只读、压缩、目标及各实例运行/空闲提示）统一加上“后台任务执行中，”前缀。
  (getMainPaneRef("prompt") || $("#prompt")).placeholder = withBackgroundTaskPlaceholder(
    threadReadOnly() ? threadReadOnlyMessage() : compacting && !editing && !goalMode
      ? queueOnly ? "继续输入，发送后会排队等待压缩完成…" : "可继续编辑草稿，压缩期间暂不能发送…"
      : goalMode ? goalComposerPlaceholder
      : isClaude() ? active ? claudeNativeQueue()
        ? thread?.capabilities?.remoteQueue === true ? "继续输入，消息会排队等待发送…" : "继续输入，消息会进入 Claude 原生队列…"
        : "Claude 正在执行，可停止后发送新消息…" : "给 Claude 发送消息…"
      : isAntigravity() ? active ? "继续输入，消息会排队等待发送…" : "给 Antigravity 发送消息，输入 / 选择命令…"
      : active ? serviceSideThread() ? "继续输入，消息会排队等待当前任务完成…" : "补充要求，会使用原生消息队列…"
      : "给 Codex 发送消息，输入 / 选择命令或 Skill…"
  );
  const model = currentModel(), effort = currentEffort();
  const name = model?.displayName || currentModelId()
    || (modelsPromise || selectedId && !thread ? "正在读取模型…" : "模型信息暂不可用");
  const modelChange = claudePendingSetting("model"), effortChange = claudePendingSetting("effort");
  const nativeChange = !selectedModel && modelChange || !selectedEffort && effortChange;
  const nativeChangeState = nativeChange
    ? (nativeChange.state === "confirmation" ? "待确认"
      : nativeChange.state === "confirming" ? "确认中" : "待生效")
    : "";
  const effortText = effort ? effortLabels[effort] || effort : "";
  const modelViewSig = JSON.stringify([name, effortText, nativeChangeState]);
  // 展示内容未变时不重建 #model-button 子节点，避免流式 updateComposer 期间无谓重建 DOM 及干扰悬停提示。
  if (modelButton.dataset?.modelViewSig !== modelViewSig) {
    if (modelButton.dataset) modelButton.dataset.modelViewSig = modelViewSig;
    modelButton.replaceChildren(element("span", "model-name", name));
    if (effortText) modelButton.append(document.createTextNode(" "), element("span", "model-effort", effortText));
    if (nativeChangeState) modelButton.append(document.createTextNode(" "), element("span", "model-effort muted", nativeChangeState));
  }
  const modelTitle = (modelLoadError || `模型：${name}${effortText ? ` · 思考深度：${effortText}` : ""}`)
    + (nativeChangeState ? ` · ${nativeChangeState}，原生确认后生效` : "");
  if (modelButton.dataset?.modelTitle !== modelTitle) {
    if (modelButton.dataset) modelButton.dataset.modelTitle = modelTitle;
    modelButton.title = modelTitle;
    if (typeof composerTooltips !== "undefined") composerTooltips?.update?.(modelButton, modelTitle);
  }
  syncRelatedModelDisplay();
  updateContextUsage();
  syncClaudeUsage();
  syncComposerMetrics();
  if (skillMenuEl && !skillMenuEl.hidden) renderSkillMenu();
  if (threadReadOnly()) closeComposerMenus({ keepContextUsage: !threadOwnedElsewhere() });
  refitComposerMenus();
  const pendingArea = getMainPaneRef("pendingArea") || $("#pending-area");
  // 先在暂存节点组装待处理横幅并对比结构与业务对象签名；内容未变时不调用 pendingArea.replaceChildren()，
  // 避免打字或流式输出期间反复销毁“核对删除结果 / 查回执 / 恢复”等横幅按钮引发 hover 闪烁。
  const pendingStage = element("div");
  if (pendingArea) pendingArea._pendingStage = pendingStage;
  if (!sessionTypeEnabled) {
    const pendingTarget = getMainPaneRef("pendingArea") || $("#pending-area");
    (pendingTarget?._pendingStage || pendingTarget).append(element("div", "pending-banner",
      "此会话实例尚未启用。可在「设置 → 会话实例」中启用对应运行环境。"));
  }
  const deletion = threadDeletions.get(threadDeletionKey(selectedId));
  if (deletion && !["confirming", "deleted"].includes(deletion.state) && pendingFeedbackReady(deletion)) {
    const box = element("div", "pending-banner", "正在确认会话删除结果。");
    if (deletion.state !== "submitting") {
      const check = createButton({
        label: "核对删除结果", accessibleLabel: "只查询删除回执，不会再次删除会话", variant: "text", size: "sm",
        disabled: !connected || threadDeletionChecks.has(threadDeletionKey(selectedId)),
        onClick: () => void checkThreadDeletion(deletion),
      });
      box.append(check);
    }
    const pendingTarget = getMainPaneRef("pendingArea") || $("#pending-area");
    (pendingTarget?._pendingStage || pendingTarget).append(box);
  }
  if (unsupportedProjectless && !threadReadOnly()) {
    const pendingTarget = getMainPaneRef("pendingArea") || $("#pending-area");
    (pendingTarget?._pendingStage || pendingTarget).append(element("div", "pending-banner",
      "当前运行的服务尚不支持无项目会话；更新程序后可直接发送，或先选择已有项目。"));
  }
  if (goalMode && goalReason && !busy && !pending && !threadReadOnly()) {
    const pendingTarget = getMainPaneRef("pendingArea") || $("#pending-area");
    (pendingTarget?._pendingStage || pendingTarget).append(element("div", "pending-banner goal-composer-note", goalReason));
  }
  {
    const pendingTarget = getMainPaneRef("pendingArea") || $("#pending-area");
    renderClaudeControlNotices(pendingTarget?._pendingStage || pendingTarget);
  }
  if (pending && (!sending || pending.payload !== sending.payload) && receiptInView(pending)
      && (pending.invalid || pending.deviceId && pending.deviceId !== session.device.id
        || !pending.agySending && pendingFeedbackReady(pending))) {
    const unavailable = pending.invalid || (pending.deviceId && pending.deviceId !== session.device.id);
    const pendingGoal = goalComposerAction(pending.action, pending.payload);
    const pendingQueueItem = ["steerQueued", "removeQueued", "pauseQueued", "resumeQueued"].includes(pending.action);
    const pendingWithdrawal = pending.action === "withdrawScheduledMessage";
    // 用户要求（2026-11-25、2026-12-02 扩展）：Claude 会话的发送/历史编辑与 Antigravity 会话的普通发送/末条消息编辑
    // 由 Harness 自动判定送达结果，不再让用户“查回执”或“已人工确认”；页面自动轮询，服务端按原生记录结案。
    const claudeMessage = !unavailable && (
      ["send", "editMessage"].includes(pending.action)
        && (claudeThreadId(pending.payload?.threadId) || antigravityThreadId(pending.payload?.threadId))
    );
    const box = element("div", "pending-banner", unavailable ? "回执损坏或属于旧授权。请检查原生会话后人工解除锁定，不会自动重发。"
      : claudeMessage ? "正在确认消息送达，确认后会自动更新，无需操作。"
      : pending.action === "reorderQueued" ? "正在确认队列排序结果。"
      : pending.action === "forkThread" ? "正在确认新聊天分支创建结果；不会重复创建。"
      : pendingWithdrawal ? "正在确认定时消息撤回结果；原内容与回执已保留，不会重复撤回或发送。"
      : pendingGoal ? "正在确认目标提交结果。"
      : pendingQueueItem && pending.receiptMissing ? "未找到队列操作回执，请核对原生会话；不会自动重发。"
      : pendingQueueItem ? pending.action === "steerQueued"
        ? "正在确认队列引导结果。"
        : pending.action === "pauseQueued" ? "正在确认队列暂停结果。"
        : pending.action === "resumeQueued" ? "正在确认队列恢复结果。"
        : "正在确认队列删除结果。"
      : queuedEditActions.has(pending.action) ? "正在确认队列编辑结果。" : "正在确认消息送达结果。");
    if (!unavailable && queuedEditActions.has(pending.action))
      renderQueuedEditRecoveryControls(box, pending.payload.threadId, pending.payload.editId);
    else if (!unavailable && !claudeMessage) box.append(createButton({
      label: "查回执",
      accessibleLabel: pendingGoal ? "查询原目标提交回执，不会再次提交"
        : pendingQueueItem ? "只查询原队列操作回执，不会重复提交"
        : pendingWithdrawal ? "查询原定时消息撤回回执，不会重复取回"
        : pending.action === "forkThread" ? "查询原分支回执，不会重复创建" : "查询此消息的送达回执",
      variant: "text", size: "sm", onClick: () => void resolvePending(),
    }));
    const createdGoalThreadId = pendingGoal && goalRecordThreadId(pending);
    if (!unavailable && createdGoalThreadId && selectedId !== createdGoalThreadId)
      box.append(createButton({
        label: "打开已创建会话", accessibleLabel: "打开已创建的会话，只读取数据", variant: "text", size: "sm",
        onClick: () => void selectThread(createdGoalThreadId, { closeSidebar: false }),
      }));
    if (pendingGoal && !unavailable) box.append(createButton({
      label: "已人工核对", accessibleLabel: "在本机核对后解除目标提交锁定", variant: "text", size: "sm",
      onClick: () => void manuallyResolveGoalComposer(pending),
    }));
    // 常规未知回执核对期仅保留“查回执”避免误解锁；但当队列操作回执明确 404（receiptMissing）或损坏/属旧授权（unavailable）时，
    // 必须开放“已人工确认”入口并在解锁后刷新队列，防止会话永久死锁。
    else if (!queuedEditActions.has(pending.action)
        && (!pendingQueueItem || pending.receiptMissing || unavailable)
        && !pendingWithdrawal && !claudeMessage) box.append(createButton({
      label: "已人工确认", accessibleLabel: "确认检查会话后解除锁定", variant: "text", size: "sm",
      onClick: async () => {
        const current = pending;
        const scope = privateInputScope(session), generation = recoveryGeneration;
        const title = pendingQueueItem ? "解除队列操作锁定" : "解除发送锁定";
        const body = pendingQueueItem
          ? "请先检查本机或网页会话中的队列状态。解除锁定不会重复提交该队列操作；仅在已核对结果后继续。"
          : "请先检查本机或网页会话。解除锁定不会重发，但再次发送可能重复执行；仅在已核对结果后继续。";
        if (await confirmAction(title, body, "已核对，解除锁定", true)
            && pending === current
            && privateInputScope(session) === scope && generation === recoveryGeneration) {
          savePending(null);
          updateComposer();
          if (pendingQueueItem && connected && selectedId === current.payload?.threadId)
            void reloadQueue().catch(() => {});
        }
      },
    }));
    // Claude 的自动结案仍无结论（例如会话一直处于执行中）超过 3 分钟，才提供放弃等待；
    // 放弃时把输入恢复到输入框，不重发，也不要求用户去原生客户端核对。
    if (claudeMessage && Number.isFinite(pending.time) && Date.now() - pending.time >= claudeGiveUpDelayMs)
      box.append(createButton({
        label: "放弃等待", accessibleLabel: "放弃等待并把输入恢复到输入框，不会重发；若消息其实已送达，再次发送会重复",
        variant: "text", size: "sm",
        onClick: async () => {
          const current = pending;
          if (!await confirmAction("放弃等待送达结果", "等待较久仍无法确认这条消息是否送达。放弃后内容会恢复到输入框，不会自动重发；"
              + "如果它其实已经送达，再次发送会重复。", "放弃并恢复输入", true) || pending !== current) return;
          const previousEdit = current.action === "editMessage"
            && editingMessage?.threadId === current.payload?.threadId ? editingMessage : null;
          if (previousEdit) setEditingMessage(null);
          try { await recoverFailedInput(current); }
          catch (error) {
            if (previousEdit) setEditingMessage(previousEdit);
            notice(error.message || "输入恢复失败，原请求回执已保留，请勿重新发送。", true); return;
          }
          if (previousEdit) scheduleMessages();
          if (pending === current) savePending(null);
          updateComposer();
        },
      }));
    const pendingTarget = getMainPaneRef("pendingArea") || $("#pending-area");
    (pendingTarget?._pendingStage || pendingTarget).append(box);
  }
  renderFailedInputRecovery(pendingStage);
  renderGoalComposerRecovery(pendingStage);
  renderRelatedOperationStatus(pendingStage);
  renderCompactionBanner(pendingStage, selectedId, compaction);
  if (pendingArea) delete pendingArea._pendingStage;
  const summarizePendingTree = node => [
    node.tagName || node.tag || "", node.className || "", node.textContent || "",
    node.disabled === true, node.hidden === true, node.title || "",
    typeof node.getAttribute === "function" ? node.getAttribute("aria-label") || "" : "",
    ...(node.children ? [...node.children].map(summarizePendingTree) : [])
  ];
  const pendingStageChildren = [...(pendingStage.children || [])];
  const pendingSignature = pendingStageChildren.length
    ? JSON.stringify([
        selectedId || "", connected, deletion?.id || "", deletion?.state || "",
        pending?.id || "", pending?.receiptState || "", pending?.action || "",
        compaction?.id || "", compaction?.state || "",
        pendingStageChildren.map(summarizePendingTree)
      ])
    : "";
  if (pendingArea) {
    const currentSignature = pendingArea.dataset?.pendingSignature ?? "";
    const currentCount = pendingArea.children ? pendingArea.children.length : (pendingArea.childElementCount || 0);
    if (pendingSignature !== currentSignature || (pendingSignature && currentCount === 0) || (!pendingSignature && currentCount > 0)) {
      if (pendingArea.dataset) pendingArea.dataset.pendingSignature = pendingSignature;
      pendingArea.replaceChildren(...pendingStageChildren);
    }
  }
  if (historyInitialized && selectedId) scheduleMessages();
  updateMessageEditor();
  syncPendingFeedbackTimer();
}
function renderFailedInputRecovery(root) {
  const key = draftKey(), scope = privateInputScope(session);
  // 用户明确要求移除“排队消息已在其他操作中完成”提示，不再渲染任何 queue-edit-ended 恢复横幅。
  const record = [...failedInputRecoveries.values()].find(record => record.deviceId === session?.device.id
    && record.recoveryScope === scope && record.recoveryReason !== "queue-edit-ended"
    && (record.payload.threadId || newDraftKey(record.payload.projectId, record.payload.backend, record.payload.instanceId)) === key);
  if (!record) return;
  const empty = !editingQueuedMessage && !editingMessage && inputDraftEmpty(snapshotDraft());
  const box = element("div", "pending-banner", record.recoveryReason === "scheduled-withdrawal"
    ? "定时消息已撤回，完整内容已保留；清空当前输入后可恢复，不会自动发送。"
    : record.recoveryReason === "scheduled-edit-backup"
    ? "取回定时消息前的草稿已保留；清空当前输入后可恢复。"
    : record.action === "editMessage"
    ? empty ? "上次历史编辑未完成，修改文字已保留；恢复后请核对当前历史和原附件。"
      : "上次历史编辑未完成，修改文字已保留；清空当前输入后可恢复，当前草稿不会被覆盖。"
    : empty
    ? "上次发送失败，原文字、Skill 和图片已保留，可恢复到输入框。"
    : "上次发送失败，原输入已保留；清空当前输入后可恢复，当前内容不会被覆盖。");
  const restore = createButton({
    label: "恢复输入", accessibleLabel: "恢复保留的输入，不会自动发送", variant: "text", size: "sm",
    disabled: threadReadOnly() || !empty || busy || stopping || !!pending,
    onClick: async () => {
      if (threadReadOnly() || draftKey() !== key || privateInputScope(session) !== scope || editingQueuedMessage || editingMessage
          || !inputDraftEmpty(snapshotDraft())) return;
      storeDraft(key, record.draft); restoreDraft(key); resizeComposerInput();
      if (!record.sessionRecovery) {
        try {
          await persistInputDraft(key);
          await recoveryStore.remove(scope, "failed", record.id);
          if (privateInputScope(session) === scope) failedInputRecoveries.delete(record.id);
        } catch (error) { notice(recoveryStorageMessage(error), true); }
      }
      updateComposer();
    },
  });
  box.append(restore); root.append(box);
}
export async function sendMessage() {
  // 用户要求未启用类型不可发起新输入；打开旧深链仍可查看历史，不会因此停止原生正在执行的任务。
  if (!sessionInstanceEnabled(activeInstanceId())) return;
  if (threadDeletionLocked() || threadDeleted(selectedId)) return;
  if (editingQueuedMessage) return submitQueuedMessageEdit();
  if (editingMessage) return;
  if (busy || stopping || pending || threadReadOnly() || !connected) return;
  if (remoteFastWriting?.key === remoteFastKey()) { notice("正在保存 Fast 设置，请稍后发送"); return; }
  const permissionBtn = getMainPaneRef("permissionsBtn") || $("#permission-button");
  if (permissionBtn?.dataset?.saving === "true") { notice("正在保存权限，请稍后发送"); return; }
  if (composerAttachmentsLoading()) { notice("附件正在读取，请稍后发送"); return; }
  const timingNow = () => globalThis.performance?.now?.() ?? Date.now();
  // 用户要求按阶段统计不同实例发送耗时：从点击发送入口开始计时，仅采集结构化耗时与元数据，不记录正文。
  const timing = typeof beginSendTiming === "function" ? beginSendTiming({
    backend: activeBackend(), instanceId: activeInstanceId(), threadId: creating ? "" : selectedId || ""
  }) : null;
  const precheckStartedAt = timingNow();
  const nativeCodexDefaults = creating && !isClaude() && !isAntigravity() && session.capabilities?.codexSessionDefaults === true;
  if (nativeCodexDefaults) {
    const key = codexCreationDefaultsKey();
    try {
      // 用户要求新建沿用有效的模型和深度；目录未就绪时不能把已记住的模型误判为失效。
      const [defaults] = await Promise.all([loadCodexCreationDefaults(true), loadModels()]);
      if (!defaults) return;
    } catch (error) {
      if (codexCreationDefaultsKey() === key && !codexCreationDefaultsState?.error)
        notice(`无法确认新会话模型：${error.message}`, true);
      return;
    }
    // 默认值读取期间切换项目、授权或已有会话时，本次发送失效；不能将旧项目配置带给新目标。
    if (codexCreationDefaultsKey() !== key || busy || stopping || pending || !connected) return;
  }
  const isolatedNewChat = creating && (isClaude() || isAntigravity());
  const instancePreferences = isolatedNewChat ? rememberedNewChatSettings() : null;
  if (instancePreferences && (instancePreferences.model || instancePreferences.reasoningEffort || instancePreferences.permissionMode)) {
    const preferenceScope = newChatPreferenceScope(), project = creationProject,
      version = selectionVersion, connection = nativeConnectionVersion, instanceId = activeInstanceId(),
      targetAntigravity = isAntigravity();
    const current = () => creating && (targetAntigravity ? isAntigravity() : isClaude()) && newChatPreferenceScope() === preferenceScope
      && creationProject === project && selectionVersion === version && nativeConnectionVersion === connection;
    try {
      // 用户要求新建会话恢复三项记忆；模型目录及权限能力读取完成后再构造请求，不能把加载中误判为已失效。
      await Promise.all([
        instancePreferences.model || instancePreferences.reasoningEffort ? loadModels(false, { includeAvailable: true }) : null,
        instancePreferences.permissionMode && session.capabilities?.sessionPermissions === true ? loadInstancePermissionCatalog(instanceId) : null
      ]);
    } catch (error) {
      if (current()) notice(`无法确认 ${targetAntigravity ? "Antigravity" : "Claude"} 新会话设置：${error.message}`, true);
      return;
    }
    if (!current() || busy || stopping || pending || !connected) return;
    if (instancePreferences.permissionMode && session.capabilities?.sessionPermissions === true) {
      const catalog = instancePermissionCatalogs.get(instanceId);
      if (catalog?.scope !== privateInputScope(session) || catalog?.error) return;
    }
  }
  let draft = snapshotDraft();
  const agyGoalControlError = typeof antigravityUnsupportedGoalControl === "function"
    ? antigravityUnsupportedGoalControl(draft.text, {
      goalMode: !!draft.goalMode
    }) : "";
  if (agyGoalControlError) {
    notice(agyGoalControlError, true);
    return;
  }
  const prefix = goalPrefix(draft.text, draft.skills);
  if (prefix) {
    if (!selectGoalCommand(prefix)) return;
    draft = snapshotDraft();
  }
  const goalMode = !!draft.goalMode;
  if (goalMode) {
    const reason = goalComposerReason({ submitting: true });
    if (reason) { notice(reason, true); return; }
  }
  const scheduledAt = Number.isSafeInteger(draft.scheduledAtMs) ? draft.scheduledAtMs : null;
  if (scheduledAt && (creating || selectedGoal)) {
    notice("定时发送只支持已有会话，且不能与目标模式同时使用。", true);
    return;
  }
  if (scheduledAt && (scheduledAt <= Date.now() || scheduledAt > Date.now() + 24 * 60 * 60 * 1000)) {
    notice("定时发送时间已失效，请重新选择未来 24 小时内的时间。", true);
    return;
  }
  const { prompt, images, files, composerDraft } = composerInputContent(draft, { goalMode });
  if ((draft.attachments || []).some(entry => ["remote", "remote-file", "remote-folder"].includes(entry.kind))) {
    notice("草稿含原排队消息的附件，请重新添加或移除这些附件后发送；修改已保留。", true);
    return;
  }
  if (images.some(image => image.staged) && session.capabilities?.unifiedStagedInputs !== true
      && (isClaude() || isAntigravity() || session.capabilities?.desktopCodexImageInput !== true)) {
    notice((typeof composerStagedImageConversionNote === "function" && composerStagedImageConversionNote())
      || "草稿中的原图只能在支持原图发送的本机 Codex 会话使用，附件已保留。", true);
    return;
  }
  // 用户要求浏览器也能发送拖入/粘贴的文件；这里只检查服务能力，不再要求本机路径读取桥。
  if (files.length && session.capabilities?.localFileInput !== true) {
    notice("当前远程服务尚不支持文件和文件夹发送，请更新服务；附件已保留。", true);
    return;
  }
  if (images.length && !backendCapability("imageInput")) {
    notice("当前服务版本尚不支持图片发送，附件已保留，请先更新程序。", true);
    return;
  }
  if (isAntigravity() && goalMode && !prompt) {
    notice("Antigravity 原生目标需要填写目标描述", true);
    return;
  }
  if (!prompt && !images.length && !files.length) { notice(goalMode ? "请描述目标或添加附件" : "请输入消息或添加附件"); return; }
  if (!creating && (!selectedId || thread?.id !== selectedId)) return;
  if (!scheduledAt && !creating && isClaude() && typeof claudeNativeQueue === "function" && !claudeNativeQueue() && isActiveThread()) {
    notice("当前 Claude 会话仍在执行，请等待完成或停止后再发送。", true);
    return;
  }
  const queueOnly = !scheduledAt && !isClaude() && !isAntigravity() && !creating && !goalMode && compactionLocked();
  if (!scheduledAt && !creating && !goalMode && compactionLocked()) {
    const reason = compactionQueueSendReason();
    if (reason) { notice(reason, true); return; }
  }
  const id = selectedId;
  const version = selectionVersion;
  const scope = privateInputScope(session), generation = recoveryGeneration;
  const currentAuthorization = () => scope === privateInputScope(session) && generation === recoveryGeneration;
  const wasCreating = creating;
  const queueReadVersion = queueVersion;
  const rememberedModel = creating && !selectedModel ? rememberedNewChatModel() : null;
  const model = selectedModel || rememberedModel?.model
    || (selectedEffort || nativeCodexDefaults || creating && selectedDraftFast ? currentModelId() : ""),
    reasoningEffort = selectedEffort || (rememberedModel || nativeCodexDefaults ? currentEffort() : "");
  // 用户要求 Codex 执行或压缩期间仅保留模型/深度选择，排队消息不携带新设置；停止或完成后的新发送才应用。
  const modelChoiceApplies = !!draft.scheduledMessage || creating || isClaude() || isAntigravity() || !isActiveThread() && !queueOnly;
  const explicitDraftPermission = typeof draft.permissionMode === "string"
    && permissionModeKnown(activeBackend(), draft.permissionMode) ? draft.permissionMode : "";
  const payload = {
    prompt, instanceId: activeInstanceId(), ...(creating ? { projectId: (getMainPaneRef("projectSelect") || $("#project-select")).value, backend: activeBackend() } : {
      threadId: id,
      ...(!goalMode && session.capabilities?.queueSendRecovery === true ? { clientUserMessageId: randomId() } : {})
    }),
    ...(goalMode ? { goalMode: true } : {}),
    ...(scheduledAt ? { sendAtMs: scheduledAt, scheduledAtMs: scheduledAt } : {}),
    ...(queueOnly ? { queueOnly: true } : {}),
    ...(modelChoiceApplies && model ? { model } : {}),
    ...(!creating && draft.scheduledMessage?.permissionMode ? { permissionMode: draft.scheduledMessage.permissionMode } : {}),
    // 显式草稿优先且须属于当前后端；Claude / Antigravity 有有效记忆时恢复原选择，避免把展示值固化为覆盖或带入其他后端权限。
    ...(creating && session.capabilities?.sessionPermissions === true
      && (explicitDraftPermission || (isClaude() && newClaudePermissionMode()) || (isAntigravity() && newAntigravityPermissionMode()) || (getMainPaneRef("permissionsBtn") || $("#permission-button"))?.value)
      ? { permissionMode: explicitDraftPermission || (isClaude() ? newClaudePermissionMode() || "configured"
        : isAntigravity() ? newAntigravityPermissionMode() || "default"
        : nativeCodexDefaults ? newCodexPermissionMode() : (getMainPaneRef("permissionsBtn") || $("#permission-button"))?.value) } : {}),
    // 新建只传本次草稿的显式选择；已有会话由原生会话偏好控制，发送不增加额外设置请求。
    ...(creating && session.capabilities?.fastMode && !isClaude() && !isAntigravity() ? {
      fastMode: remoteFastState?.key === remoteFastKey() && remoteFastState.supported && selectedDraftFast
    } : {}),
    ...(modelChoiceApplies && reasoningEffort ? { reasoningEffort } : {}),
    ...(draft.skills.length ? { skills: draft.skills.map(({ name, path }) => ({ name, path })) } : {}),
    ...(!goalMode && session.capabilities?.queuedDraftEditing === true ? { composerDraft } : {}),
    ...(images.length ? { images } : {}),
    ...(files.length ? { files } : {})
  };
  if (creating && !payload.projectId && !backendCapability("projectlessCreation")) {
    notice("当前服务版本尚不支持无项目会话，草稿已保留，请先更新程序或选择已有项目。", true);
    return;
  }
  if (!wasCreating && id && typeof clearThreadInlineError === "function") clearThreadInlineError(id);
  const sendBackend = wasCreating ? payload.backend : (typeof activeBackend === "function" ? activeBackend() : "codex");
  submittedDrafts.set(payload, { ...draft, modelChoice: {
    version: modelChoiceVersion, model: selectedModel, effort: selectedEffort
  } });
  const action = wasCreating ? "create" : goalMode ? "setGoal" : scheduledAt ? "createScheduledMessage" : "send";
  const goalRecord = goalMode ? {
    id: randomId(), action, payload, draft, goalReadVersion: goalVersion,
    ...captureReceiptOwner(payload), selectionToken, time: Date.now()
  } : null;
  const sendDisplay = action === "send" ? rememberSendDisplay(payload) : null;
  const submission = {
    payload, phase: "sending",
    threadId: wasCreating ? null : id || null,
    turnId: null,
    clientUserMessageId: payload.clientUserMessageId || null,
    sendDisplay,
    release: null
  };
  const owner = captureReceiptOwner(payload);
  const finishActivity = beginReceiptActivity(payload, "send", submission);
  submission.release = finishActivity;
  updateComposer();
  timing?.setContext({
    action,
    backend: wasCreating ? payload.backend : activeBackend(),
    instanceId: payload.instanceId,
    threadId: wasCreating ? "" : id || "",
    model: payload.model || "",
    reasoningEffort: payload.reasoningEffort || "",
    permissionMode: payload.permissionMode || "",
    promptChars: typeof payload.prompt === "string" ? payload.prompt.length : 0,
    imageCount: images.length,
    fileCount: files.length,
  });
  timing?.markStage("precheckMs", timingNow() - precheckStartedAt);
  let requestStarted = false;
  try {
    if (wasCreating && payload.backend === "claude" && session.capabilities?.claudeProjectTrust === true) {
      const trustStartedAt = timingNow();
      const currentCreation = () => currentAuthorization() && creating && selectionVersion === version
        && activeInstanceId() === payload.instanceId && ((getMainPaneRef("projectSelect") || $("#project-select"))?.value || "") === payload.projectId;
      const trusted = await prepareClaudeProjectCreation(payload, currentCreation);
      timing?.markStage("projectTrustMs", timingNow() - trustStartedAt);
      if (!trusted) {
        submittedDrafts.delete(payload);
        return;
      }
    }
    requestStarted = true;
    const result = action === "createScheduledMessage"
      ? await submitScheduledMessage(payload)
      : await mutate(action, payload, { reliable: true, receiptId: goalRecord?.id, timing });
    timing?.markAccepted();
    if (!currentAuthorization()) {
      timing?.setContext({ outcome: "aborted" });
      return;
    }
    if (result?.threadId || result?.conversationId || result?.turnId) {
      timing?.setContext({
        threadId: result.threadId || result.conversationId || "",
        turnId: result.turnId || "",
      });
    }
    if (result.permissionWarning) receiptNotice(owner, result.permissionWarning, true);
    if (goalMode) {
      timing?.setContext({ outcome: "completed" });
      const postSyncStartedAt = timingNow();
      await applyGoalComposerReceipt(receiptById(goalRecord.id) || goalRecord,
        { state: "completed", result }, { allowSelection: true });
      timing?.markStage("postSyncMs", timingNow() - postSyncStartedAt);
      timing?.markVisible();
      return;
    }
    if (action === "createScheduledMessage") {
      clearSubmittedDraft(payload, selectionVersion === version);
      await reloadScheduledMessages(id);
      receiptNotice(owner, `已设置定时发送：${scheduledTimeLabel(scheduledAt)}`);
      return;
    }
    const queued = !wasCreating && applyQueuedSendResult(id, result, queueReadVersion, payload);
    clearSubmittedDraft(payload, selectionVersion === version);
    if (queued) {
      timing?.setContext({ outcome: "queued" });
      timing?.markVisible();
      return;
    }
    timing?.setContext({ outcome: "completed" });
    const targetThreadId = result.threadId || result.conversationId || id || null;
    submission.threadId = targetThreadId;
    submission.turnId = result.turnId || null;
    const needsSwitch = !!(targetThreadId && targetThreadId !== selectedId);
    const activeNow = typeof isActiveThread === "function" && isActiveThread();
    // 统一三端同步收敛：已有会话直发若已确认入正文或已进入思考/回复/执行态，立即释放发送按钮并后台补同步，
    // 避免 AGY 等实例在已开始思考回复后仍卡在“同步中…”并压住停止生成入口。
    const alreadySynced = !wasCreating && !needsSwitch && typeof sendSyncSatisfied === "function"
      && sendSyncSatisfied(submission, {
        creating, selectedId, thread, turns: typeof turns !== "undefined" ? turns : null, active: activeNow
      });
    const postSyncStartedAt = timingNow();
    if (selectionVersion === version) {
      if (alreadySynced) {
        finishActivity();
        updateComposer();
        timing?.markStage("postSyncMs", timingNow() - postSyncStartedAt);
        timing?.markVisible();
        void reloadThread().catch(error => {
          if (currentAuthorization()) recordDiagnostic("remote.send.reload", {
            phase: "failure", errorType: error?.name || "Error"
          });
        });
        void loadSidebar(null, { fresh: true }).catch(error => {
          if (currentAuthorization()) recordDiagnostic("remote.send.sidebar", {
            phase: "failure", errorType: error?.name || "Error"
          });
        });
        return;
      }
      submission.phase = "syncing";
      // 新建或切换目标会话先迁移活动归属到正式 threadId，确保切页后正确显示“同步中…”且不串回空白新建页。
      if (needsSwitch && typeof finishActivity.rebind === "function") finishActivity.rebind({ threadId: targetThreadId });
      else updateComposer();
      const syncTask = needsSwitch
        ? (wasCreating ? selectCreatedThread(targetThreadId) : selectThread(targetThreadId))
        : reloadThread();
      void loadSidebar(null, { fresh: true }).catch(error => {
        if (currentAuthorization()) recordDiagnostic("remote.send.sidebar", {
          phase: "failure", errorType: error?.name || "Error"
        });
      });
      await syncTask;
    } else {
      void loadSidebar(null, { fresh: true }).catch(error => {
        if (currentAuthorization()) recordDiagnostic("remote.send.sidebar", {
          phase: "failure", errorType: error?.name || "Error"
        });
      });
    }
    timing?.markStage("postSyncMs", timingNow() - postSyncStartedAt);
    timing?.markVisible();
  } catch (error) {
    // 已收到成功回执仅后续同步刷新失败时，不得将本次发送的统计结果覆写为 failed。
    if (submission.phase !== "syncing") {
      timing?.setContext({
        outcome: error?.pendingFeedback || error?.deliveryPending ? "pending"
          : error?.outcomeUnknown ? "unknown" : "failed",
        ...(Number.isSafeInteger(error?.code) && error.code > 0 ? { errorCode: error.code } : {}),
      });
    }
    if (!currentAuthorization()) return;
    if (!requestStarted) submittedDrafts.delete(payload);
    finishSendDisplay(sendDisplay, !receiptForPayload(payload));
    if (goalMode) {
      const record = receiptById(goalRecord.id) || goalRecord;
      const outcome = await applyGoalComposerReceipt(record, error.goalReceipt || {
        state: "unknown", result: error.result || { ok: false, outcomeUnknown: true, message: error.message }
      }, { allowSelection: true });
      if (outcome === "pending" && receiptById(goalRecord.id)) retryReceipt(record, 2000, resolvePending);
      return;
    }
    if (error.pendingFeedback) updateComposer();
    else if (submission.phase === "syncing") recordDiagnostic("remote.send.reload", {
      phase: "failure", errorType: error?.name || "Error"
    });
    // 同一请求可能已被原生事件确认；送达核对由原会话状态承载，不追加等待通知。
    else if (!error.deliveryPending) {
      const code = Number.isSafeInteger(error?.code) ? error.code : null;
      const msg = typeof error?.message === "string" ? error.message : "";
      // 排除明确的本地权限/功能拦截（如只读、远程开关关闭、暂存限制），仅把真实鉴权/订阅/地区/CLI 失败纳入 04b 内联错误。
      const isLocalPolicyReject = code === 403 && /只读|暂存|远程|未开启|已关闭|不支持|无权/u.test(msg);
      // 场景 04b：已有会话发送遇到鉴权失效、余额/订阅受限、地区限制或 CLI 启动/退出失败时，
      // 统一在会话消息流末尾渲染与终态一致的无边框错误提示（草稿保留，不伪造上游 HTTP 码前缀），不再只闪现红色 Toast。
      const isInlineSessionFailure = !wasCreating && action === "send" && !!id && !isLocalPolicyReject
        && (
          [401, 402, 403, 500, 502, 503, 504].includes(code)
          || /authentication|unauthorized|forbidden|not\s+logged\s+in|subscription_required|billing|credit\s+balance|unsupported_country_region_territory|exited\s+with\s+code|未登录|登录已过期|鉴权|余额不足|订阅受限|进程已退出|启动失败|历史读取器|尚未投递/iu.test(msg)
        );
      if (isInlineSessionFailure && typeof setThreadInlineError === "function") {
        setThreadInlineError(id, {
          source: sendBackend,
          message: msg || (code ? `HTTP ${code}` : "发送失败"),
          ...(code ? { statusCode: code } : {}),
          statusCodeSource: "localFallback",
          inlineSendFailure: true
        });
        if (typeof scheduleMessages === "function") scheduleMessages();
      } else {
        receiptNotice(owner, error.message, true);
      }
    }
  } finally {
    timing?.flush();
    finishSendDisplay(sendDisplay);
    finishActivity(); updateComposer();
    if (typeof scheduleMessages === "function" && selectedId) scheduleMessages();
  }
}
export async function stopGeneration() {
  // 压缩的实时状态可能先于线程 active 到达；与按钮共用已确认压缩判断，点击后才真正派发停止。
  if (stopping || busy || threadReadOnly() || !connected || !selectedId
      || !isActiveThread() && !compactionInProgress()) return;
  const id = selectedId, version = selectionVersion, claude = isClaude(), antigravity = isAntigravity();
  const owner = captureReceiptOwner({ threadId: id });
  if (typeof flushMainStreamPacer === "function") flushMainStreamPacer();
  else if (typeof flushStreamPacer === "function") flushStreamPacer();
  const finishActivity = beginReceiptActivity(owner.payload, "stop"); updateComposer();
  try {
    const result = await mutate("stop", { threadId: id });
    // 用户要求 AGY 停止只按真实回执提示：取消通知写入仅表示已请求，不能提前显示“已停止”。
    // Claude 沿用既有强制结束及清理回执，AGY 的轮次结束等待原生事件。
    receiptNotice(owner, result?.cleanupPending ? result.message || "会话已停止，后台终端清理尚未确认"
      : result?.forced ? `${antigravity ? "Antigravity" : "Claude"} 没有响应停止请求，已强制结束它的进程；会话已保留，可以继续发送。`
      : antigravity ? result?.stopped ? "本轮已结束" : "已请求停止"
        : claude ? "已停止" : "已请求停止并清理此会话的后台终端");
    if (version === selectionVersion && selectedId === id) await reloadThread();
  } catch (error) { receiptNotice(owner, error.message, true); }
  finally { finishActivity(); updateComposer(); }
}

export function mountComposerScroll(refs = null) {
  const form = refs?.form || getMainPaneRef("form") || $("#composer");
  const input = form ? $(".composer-input", form) : null;
  const messages = refs?.messages || getMainPaneRef("messages") || $("#messages");
  const promptEl = () => refs?.prompt || getMainPaneRef("prompt") || $("#prompt");
  const skillMenuEl = () => refs?.skillMenu || getMainPaneRef("skillMenu") || $("#skill-menu");
  const modelMenuEl = () => refs?.modelMenu || getMainPaneRef("modelMenu") || $("#model-settings");
  if (!form || !input || !messages) {
    return { expand() {}, scrollConversation() {}, get collapsed() { return false; }, dispose() {} };
  }
  const mobile = matchMedia("(max-width: 760px)");
  let reveal = 1, touch = null;
  const setReveal = value => {
    reveal = Math.max(0, Math.min(1, value));
    if (reveal === 1) input.style.removeProperty("--composer-rows");
    else input.style.setProperty("--composer-rows", `${reveal}fr`);
    input.style.setProperty("--composer-reveal", String(reveal));
    form.style.setProperty("--composer-toolbar-gap", `${Math.round(6 * reveal)}px`);
    input.style.pointerEvents = reveal === 0 ? "none" : "";
  };
  const expand = () => setReveal(1);
  const scroll = (delta, target) => {
    const prompt = promptEl(), skillMenu = skillMenuEl(), modelMenu = modelMenuEl();
    if (!mobile.matches || !delta || !selectedId || creating || editingMessage || editingQueuedMessage
        || document.activeElement === prompt || (skillMenu && !skillMenu.hidden) || (modelMenu && !modelMenu.hidden)
        || activePopup || document.querySelector("dialog[open]") || $(".workspace")?.classList.contains("sidebar-open")) return;
    for (let node = target instanceof Element ? target : target.parentElement; node && node !== messages; node = node.parentElement) {
      if (node.scrollHeight > node.clientHeight + 1 && /auto|scroll/.test(getComputedStyle(node).overflowY)
          && (delta < 0 ? node.scrollTop > 0 : node.scrollTop + node.clientHeight < node.scrollHeight - 1)) return;
    }
    if (delta < 0) {
      if (messages.scrollTop <= 0 || messages.scrollHeight <= messages.clientHeight + 1) return;
      setFollowMessages(false);
    }
    const distance = Math.max(160, input.firstElementChild.scrollHeight * 2);
    setReveal(reveal + delta / distance);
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
      expand(); promptEl()?.focus({ preventScroll: true });
    }
  };
  const onMediaChange = () => { touch = null; expand(); resizeComposerInput(); };
  messages.addEventListener("wheel", onWheel, { passive: true });
  messages.addEventListener("touchstart", onTouchStart, { passive: true });
  messages.addEventListener("touchmove", onTouchMove, { passive: true });
  messages.addEventListener("touchend", onTouchEnd, { passive: true });
  messages.addEventListener("touchcancel", onTouchEnd, { passive: true });
  form.addEventListener("focusin", expand);
  form.addEventListener("click", onFormClick);
  mobile.addEventListener("change", onMediaChange);
  return {
    expand,
    // 任务清单交接只按实际进入会话的位移联动输入区，不能重复消费清单内的手势。
    scrollConversation: delta => scroll(delta, messages),
    get collapsed() { return mobile.matches && reveal < 1; },
    dispose() {
      messages.removeEventListener("wheel", onWheel);
      messages.removeEventListener("touchstart", onTouchStart);
      messages.removeEventListener("touchmove", onTouchMove);
      messages.removeEventListener("touchend", onTouchEnd);
      messages.removeEventListener("touchcancel", onTouchEnd);
      form.removeEventListener("focusin", expand);
      form.removeEventListener("click", onFormClick);
      mobile.removeEventListener("change", onMediaChange);
    }
  };
}

export function syncComposerMetrics() {
  if (!(getMainPaneRef("metricsNode") || $("#session-metrics"))) return;
  const context = composerMetricsContext();
  if (!context) { resetComposerMetrics(); return; }
  const usageVersion = typeof tokenUsageVersion === "number" ? tokenUsageVersion : 0;
  if (composerMetricsState?.key !== context.key) {
    resetComposerMetrics();
    const saved = currentThreadDisplay()?.sessionMetrics;
    setComposerMetricsState({ key: context.key, value: saved?.source === context.source ? normalizeComposerMetrics(saved) : null,
      checkedAt: 0, pending: false, controller: null, timer: null, fingerprint: "", retryAt: 0,
      usageVersion, usageSignalAt: 0, refreshAt: 0, wasActive: false, settleTurnId: "", settleDelays: [] });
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
  if (!connected) { state.controller?.abort(); return; }
  if (state.pending) return;
  // 统计只在可见的当前会话后台读取；执行中每 2 秒、空闲每 15 秒，发送与停止均不等待统计。
  const interval = active ? 2000 : 15000;
  const regularDue = state.checkedAt > 0 ? state.checkedAt + interval : now;
  const nextDue = state.refreshAt > 0 ? Math.min(regularDue, state.refreshAt) : regularDue;
  const remaining = Math.max(state.retryAt - now, nextDue - now);
  if (remaining > 0) {
    state.timer = setTimeout(() => { if (composerMetricsState === state) syncComposerMetrics(); }, remaining);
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
      // 新轮次可能先只返回累计或空统计；这时保留上一轮快照，等本轮速度、步数或 Token 实测值到达再替换。
      if (value && (value.totalIncomplete || !composerMetricsHasTurn(previous) || composerMetricsHasTurn(value))) {
        state.value = value;
        if (thread?.id === result.threadId) thread.sessionMetrics = value;
        rememberThreadDisplay({ id: result.threadId, sessionMetrics: value }, { persist: !isActiveThread() });
      }
      state.retryAt = 0;
      const advanced = !!value && (!previous || previous.turnId !== value.turnId
        || value.steps !== previous.steps || value.turnTokens !== previous.turnTokens
        || value.totalTokens !== previous.totalTokens);
      if (advanced) state.usageSignalAt = 0;
      if (state.fingerprint === fingerprint && !active && state.settleTurnId === latestTurnId && state.settleDelays.length) {
        const waitingUsageFlush = state.usageSignalAt > 0 && Date.now() - state.usageSignalAt < 150 && !advanced;
        const settled = !!value && value.turnId === latestTurnId
          && typeof value.steps === "number" && composerMetricsHasTurn(value) && !waitingUsageFlush;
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
      syncComposerMetrics();
    });
}
