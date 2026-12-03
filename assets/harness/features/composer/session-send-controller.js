// 可实例化会话写操作、草稿与辅助能力控制器（SessionSendController）：
// 统一承载任意可写会话面板的草稿快照/恢复/清理、消息/目标/定时发送、停止生成或压缩、
// Codex 末轮重试、提示词优化、Fast 模式切换、上下文压缩与外部占用重试/释放。

import { validateRemoteReceipt } from "../../channels.js";
import { mutate, resolvePending } from "../../core/actions.js";
import { connected, nativeConnectionVersion, selectionToken, session } from "../../core/state.js";
import { recoveryStore } from "../../core/stores.js";
import { randomId } from "../../core/util.js";
import { isAndroidContainer } from "../../platform.js";
import { confirmAction } from "../../ui/dialog.js";
import { notice } from "../../ui/notice.js";
import { api } from "../api.js";
import {
  compactContextForThread, compactionInProgress, compactionLocked, compactionQueueSendReason,
  currentCompaction
} from "../conversation/compaction.js";
import { clearThreadInlineError, setThreadInlineError } from "../conversation/history-state.js";
import {
  beginReceiptActivity, captureReceiptOwner, receiptActivityForThread, receiptNotice
} from "../conversation/receipt-context.js";
import { receiptById, receiptForPayload, retryReceipt } from "../conversation/receipt-registry.js";
import { flushStreamPacer } from "../conversation/stream-pacer.js";
import { isRetryableTurnError } from "../conversation/turn-error.js";
import { applyGoalComposerReceipt } from "../goal/composer-submission.js";
import { goalComposerRecoveries } from "../goal/state.js";
import { messageCopyText } from "../messages/user-content.js";
import { isQueuedSendResult } from "../queue/queue.js";
import { confirmSendDisplay, finishSendDisplay, rememberSendDisplay } from "../queue/sent-display.js";
import { conversationInstanceId, sessionInstanceEnabled } from "../session/instances.js";
import {
  classifyInlineSendFailure, evaluateFastModePolicy, externalHolderLabelFor, isFastModelSupported,
  isThreadOwnedElsewhere, isThreadReleasableElsewhere, maxScheduledAtMs, parseGoalPrefix,
  sessionHasUnfinishedGoal, supportsSessionGoalComposer
} from "./composer-rules.js";
import {
  deleteDraft, failedInputRecoveries, inputDraftEmpty, matchingDraft,
  persistSmallInputRecoveries, storeDraft, storedDraft, submittedDrafts
} from "./drafts.js";
import { tokenCount } from "./metrics.js";
import { modelForId, rememberRemoteFastPreference } from "./model-catalog.js";
import { modelDefaults, modelLoadError, models, modelsLoadedAt } from "./options-state.js";
import {
  composerPrompt, promptPlainText, resizeEditorInput, setPromptSelection,
  syncSelectedSkillsFromPrompt, writePromptContent
} from "./prompt-editor.js";
import { openPromptOptimizationSettings } from "./prompt-optimization.js";
import { submitScheduledMessage } from "./scheduled-message.js";
import { scheduledTimeLabel } from "./scheduled-state.js";

function canOpenPromptOptimizationSettingsNow() {
  return !isAndroidContainer() && !matchMedia("(max-width: 760px)").matches
    && !!session && !session.readOnly && session.capabilities?.promptOptimizationSettings === true;
}

export function createSessionSendController({
  pane,
  threadId,
  ownerScope,
  dom,
  state,
  attachments,
  isDisposed,
  isScopeValid,
  isReadOnly,
  activeThread,
  effectiveModelId,
  updateComposer,
  renderPendingArea,
  loadScheduledMessages
}) {
  const { prompt, optimizeBtn, fastBtn, ownershipRetryBtn, ownershipReleaseBtn } = dom;

  let fastWriting = false;
  let ownershipBusy = false;
  let optimizing = null; // { id, originalText, originalSkills, state: "pending"|"optimized", signature }
  const retryingTurnIds = new Set();

  function draftSnapshot() {
    return {
      text: promptPlainText(prompt),
      skills: state.selectedSkills.map(skill => ({ ...skill })),
      attachments: attachments.snapshot(),
      goalMode: state.selectedGoal,
      scheduledAtMs: state.selectedScheduledAt
    };
  }

  function rememberSessionDraft() {
    if (!isScopeValid()) return;
    const draft = draftSnapshot();
    // storeDraft / deleteDraft 内部已自动调度 persistInputDraft，不再重复触发造成单次按键双倍写 IDB。
    if (inputDraftEmpty(draft)) {
      deleteDraft(threadId);
    } else {
      storeDraft(threadId, draft);
    }
  }

  function restoreSessionDraft() {
    const saved = storedDraft(threadId);
    if (!saved) {
      state.selectedSkills = [];
      state.selectedGoal = null;
      state.selectedScheduledAt = null;
      writePromptContent(prompt, "", [], false, null);
      attachments.clear();
      prompt.editHistory?.reset();
      return;
    }
    state.selectedSkills = Array.isArray(saved.skills) ? saved.skills.map(skill => ({ ...skill })) : [];
    state.selectedGoal = saved.goalMode || null;
    state.selectedScheduledAt = Number.isSafeInteger(saved.scheduledAtMs) && saved.scheduledAtMs > 0 ? saved.scheduledAtMs : null;
    writePromptContent(prompt, saved.text || "", state.selectedSkills, !!state.selectedGoal, state.selectedScheduledAt);
    attachments.setAttachments(Array.isArray(saved.attachments) ? saved.attachments : []);
    prompt.editHistory?.reset();
    resizeEditorInput(prompt);
  }

  function restoreSessionDraftFromRecovery(payload, { dryRun = false } = {}) {
    if (isDisposed()) return true;
    if (attachments.isLoading()) return false;
    const current = draftSnapshot();
    if (!inputDraftEmpty(current) && (!payload || !matchingDraft(current, payload))) return false;
    if (dryRun) return true;
    restoreSessionDraft();
    updateComposer();
    return true;
  }

  function clearSessionSubmittedInput(payload, { persistDelete = false } = {}) {
    if (!payload) return;
    if (persistDelete) {
      if (matchingDraft(storedDraft(threadId), payload)) {
        deleteDraft(threadId);
      }
      let smallChanged = false;
      for (const [id, failed] of [...failedInputRecoveries.entries()]) {
        if (failed?.payload?.threadId !== threadId || failed.deviceId !== session?.device?.id) continue;
        if (failed.recoveryScope && failed.recoveryScope !== ownerScope) continue;
        if (!matchingDraft(failed.draft, payload)) continue;
        failedInputRecoveries.delete(id);
        if (failed.sessionRecovery) smallChanged = true;
        else void recoveryStore.remove(failed.recoveryScope || ownerScope, "failed", id).catch(() => {});
      }
      if (smallChanged) {
        try { persistSmallInputRecoveries(); } catch {}
      }
    }
    if (isDisposed() || attachments.isLoading()) return;
    if (!matchingDraft(draftSnapshot(), payload)) return;
    state.selectedSkills = [];
    state.selectedGoal = null;
    state.selectedScheduledAt = null;
    writePromptContent(prompt, "", [], false, null);
    attachments.clear();
    prompt.editHistory?.reset();
    resizeEditorInput(prompt);
    updateComposer();
  }

  function hasPendingReceipt() {
    return !!receiptForPayload({ threadId })
      || goalComposerRecoveries.get(threadId)?.recoveryState === "unknown";
  }

  function resolveGoalComposerBlockReason() {
    const t = activeThread();
    if (!supportsSessionGoalComposer(t)) return "当前会话不支持目标模式";
    if (compactionLocked(threadId)) return "请等待上下文压缩完成后再设置目标";
    if (sessionHasUnfinishedGoal(t)) return "当前会话已有未完成目标，请先停止或编辑现有目标";
    if (hasPendingReceipt()) return "请先核对上次提交回执，勿重复设置目标";
    return "";
  }

  // ---- 提示词优化 ----
  function cancelPendingOptimization() {
    if (optimizing?.state !== "pending") return;
    const staleId = optimizing.id;
    optimizing.state = "cancelled";
    optimizing = null;
    void api("/api/action/cancelPromptOptimize", { requestId: staleId }, randomId()).catch(() => {});
  }

  function updateOptimizationButton() {
    const supported = session?.capabilities?.promptOptimization === true;
    const sig = JSON.stringify([promptPlainText(prompt), state.selectedSkills]);
    if (optimizing?.state === "optimized" && optimizing.signature !== sig) optimizing = null;
    if (optimizing?.state === "pending"
        && (optimizing.signature !== sig || !supported || isReadOnly() || state.sending || state.stopping)) {
      cancelPendingOptimization();
    }
    const loading = optimizing?.state === "pending";
    const done = optimizing?.state === "optimized";
    optimizeBtn.dataset.state = loading ? "loading" : done ? "optimized" : "idle";
    optimizeBtn.setAttribute("aria-busy", String(loading));
    optimizeBtn.disabled = !supported || isReadOnly() || state.sending || state.stopping || (!loading && !done && !promptPlainText(prompt).trim());
    const label = loading ? "取消提示词优化" : done ? "恢复原提示词" : "优化提示词";
    optimizeBtn.setAttribute("aria-label", label);
    optimizeBtn.title = supported
      ? `${label}${session?.capabilities?.promptOptimizationSettings === true && !isAndroidContainer() ? "（右键设置）" : ""}`
      : "当前远程服务尚不支持提示词优化";
  }

  function recentOptimizationContext() {
    for (const turn of [...pane.state.turns.values()].reverse()) {
      const user = turn.items?.find(item => item.type === "userMessage");
      const assistant = [...new Set((turn.items || []).filter(item => item.type === "agentMessage")
        .map(item => messageCopyText(item).trim()).filter(Boolean))].join("\n\n");
      const text = user && messageCopyText(user).trim();
      if (text && assistant) return { user: text, assistant };
    }
    return null;
  }

  async function activateOptimization() {
    if (session?.capabilities?.promptOptimization !== true || isReadOnly()) return;
    if (optimizing?.state === "pending") {
      cancelPendingOptimization();
      updateOptimizationButton();
      return;
    }
    if (optimizing?.state === "optimized") {
      const prev = optimizing;
      optimizing = null;
      state.selectedSkills = prev.originalSkills.map(s => ({ ...s }));
      writePromptContent(prompt, prev.originalText);
      rememberSessionDraft();
      updateComposer();
      prompt.focus({ preventScroll: true });
      setPromptSelection(prompt, prompt.value.length);
      return;
    }
    const text = promptPlainText(prompt);
    if (!text.trim()) { notice("请先输入需要优化的提示词"); return; }
    if (Array.from(text).length > 100000) { notice("提示词过长，无法优化", true); return; }
    const requestId = randomId();
    const origSkills = state.selectedSkills.map(s => ({ ...s }));
    const record = { id: requestId, originalText: text, originalSkills: origSkills, state: "pending", signature: JSON.stringify([text, state.selectedSkills]) };
    optimizing = record;
    updateOptimizationButton();
    const isCurrent = () => isScopeValid() && optimizing === record && record.state === "pending"
      && record.signature === JSON.stringify([promptPlainText(prompt), state.selectedSkills]);
    try {
      const recentContext = recentOptimizationContext();
      let receipt = await api("/api/action/optimizePrompt", {
        input: text,
        ...(recentContext ? { recentContext } : {})
      }, requestId);
      while (receipt?.state === "pending" && isCurrent()) {
        await new Promise(resolve => setTimeout(resolve, 750));
        if (isCurrent()) receipt = await api(`/api/receipts/${requestId}`);
      }
      if (!isCurrent()) return;
      if (receipt?.state !== "completed") {
        // 用户要求：首次未手动选择模型时直接打开设置弹窗让用户选择实例与模型，不改动当前输入草稿。
        if (receipt?.result?.errorCode === "model_required") {
          record.state = "idle";
          if (optimizing === record) optimizing = null;
          updateOptimizationButton();
          if (canOpenPromptOptimizationSettingsNow()) {
            void openPromptOptimizationSettings({
              initialStatus: "请先选择提示词优化的会话实例和模型，保存后即可使用。"
            });
          } else {
            notice(receipt?.result?.message || "请先在 PC 端打开提示词优化设置选择会话实例和模型", true);
          }
          return;
        }
        throw new Error(receipt?.result?.message || "未能确认提示词优化请求，原输入未改动");
      }
      let result = receipt.result;
      while (result?.state === "pending" && isCurrent()) {
        await new Promise(resolve => setTimeout(resolve, 750));
        if (isCurrent()) result = await api("/api/read/promptOptimization", { requestId });
      }
      if (!isCurrent()) return;
      if (result?.state === "cancelled") {
        record.state = "cancelled";
        if (optimizing === record) optimizing = null;
        updateOptimizationButton();
        return;
      }
      const rewritten = typeof result?.text === "string" ? result.text.trim() : "";
      if (result?.state !== "completed" || !rewritten) {
        throw new Error(result?.message || "提示词优化失败，原输入未改动");
      }
      writePromptContent(prompt, result.text);
      record.state = "optimized";
      record.signature = JSON.stringify([promptPlainText(prompt), state.selectedSkills]);
      rememberSessionDraft();
      updateComposer();
      const activeEl = document.activeElement;
      const canFocus = pane.visible && prompt.isConnected && !prompt.disabled
        && !prompt.closest?.("[hidden],[inert]") && !document.querySelector?.("dialog[open]")
        && (!activeEl || activeEl === document.body || activeEl === document.documentElement || pane.root?.contains?.(activeEl));
      if (canFocus) {
        prompt.focus({ preventScroll: true });
        setPromptSelection(prompt, prompt.value.length);
      }
      notice(`提示词已优化，再次点击可恢复原文${result.totalTokens > 0 ? `。当前使用 ${tokenCount(result.totalTokens)} Token` : ""}`);
    } catch (error) {
      const stillCurrent = isCurrent();
      if (optimizing === record) {
        record.state = "cancelled";
        optimizing = null;
        void api("/api/action/cancelPromptOptimize", { requestId }, randomId()).catch(() => {});
      }
      if (stillCurrent) notice(error?.message || "提示词优化失败，原输入未改动", true);
    } finally {
      if (optimizing === record && record.state === "pending") optimizing = null;
      if (!isDisposed()) updateOptimizationButton();
    }
  }

  optimizeBtn.onclick = () => void activateOptimization();
  optimizeBtn.oncontextmenu = event => {
    event.preventDefault();
    if (event.pointerType !== "touch") void openPromptOptimizationSettings();
  };
  optimizeBtn.onpointerdown = event => {
    if (event.isPrimary && event.button === 0 && document.activeElement === prompt) event.preventDefault();
  };

  // ---- Fast 模式（复用 composer-rules.js 单一权威判定）----
  function computeFastState() {
    const t = activeThread();
    const modelId = effectiveModelId();
    if (session?.capabilities?.fastMode !== true
        || session?.capabilities?.serviceFastMode !== true
        || pane.backend !== "codex" || !t || !modelId) {
      return { visible: false, supported: false, canDisable: false, enabled: false, busy: false, reason: "" };
    }
    const instanceId = conversationInstanceId(t);
    const fastOwner = JSON.stringify([ownerScope, instanceId, nativeConnectionVersion]);
    const directoryReady = modelDefaults.fastModeOwner === fastOwner && modelsLoadedAt > 0;
    const availability = directoryReady ? modelDefaults.fastModeAvailability : null;
    const modelSupported = isFastModelSupported(modelId, {
      fastModelAliases: modelDefaults.fastModelAliases,
      modelsList: models,
      lookupModel: modelForId
    });
    const policy = evaluateFastModePolicy({
      modelSupported,
      directoryReady,
      availability,
      preference: t.fastMode,
      serviceFastMode: session.capabilities.serviceFastMode === true,
      modelLoadError
    });
    return {
      visible: policy.modelSupported || policy.canDisable,
      supported: policy.supported,
      canDisable: policy.canDisable,
      enabled: policy.enabled,
      busy: fastWriting || !directoryReady || (policy.modelSupported && (availability?.available === null || availability?.available === true && !policy.preferenceKnown)),
      reason: policy.reason
    };
  }

  function updateFastButton() {
    const fastState = computeFastState();
    fastBtn.hidden = !fastState.visible;
    if (!fastState.visible) return;
    fastBtn.setAttribute("aria-pressed", String(fastState.enabled));
    fastBtn.setAttribute("aria-busy", String(fastState.busy));
    fastBtn.disabled = (!fastState.supported && !fastState.canDisable) || fastWriting || isReadOnly()
      || state.sending || state.stopping || hasPendingReceipt();
    const label = fastState.enabled ? "关闭本会话 Fast" : "开启本会话 Fast";
    fastBtn.setAttribute("aria-label", label);
    fastBtn.title = fastState.reason || label;
  }

  fastBtn.onclick = async () => {
    const t = activeThread();
    const model = effectiveModelId();
    const fastState = computeFastState();
    if (!t || !model || fastWriting || isReadOnly() || state.sending || state.stopping || hasPendingReceipt()) return;
    const nextEnabled = !(t.fastMode === true);
    if (nextEnabled ? !fastState.supported : (!fastState.supported && !fastState.canDisable)) return;
    const instanceId = conversationInstanceId(t);
    fastWriting = true;
    updateFastButton();
    try {
      const result = await mutate("setFast", {
        backend: pane.backend,
        ...(instanceId ? { instanceId } : {}),
        threadId,
        model,
        enabled: nextEnabled
      });
      if (!isScopeValid()) return;
      if (result?.threadId !== threadId || result?.model !== model || result?.supported !== true || result?.enabled !== nextEnabled) {
        throw new Error("Fast 设置尚未确认，请重新读取会话");
      }
      pane.state.fastModeVersion++;
      pane.state.notifiedFastMode = nextEnabled;
      if (pane.state.thread?.id === threadId) pane.state.thread = { ...pane.state.thread, fastMode: nextEnabled };
      rememberRemoteFastPreference(threadId, nextEnabled);
      pane.syncLiveStore?.({ broadcast: true });
    } catch (error) {
      if (isScopeValid()) notice(error?.message || "Fast 设置保存失败", true);
    } finally {
      fastWriting = false;
      if (!isDisposed()) updateFastButton();
    }
  };

  // ---- 上下文压缩与外部占用恢复 ----
  async function runSessionCompaction() {
    if (isReadOnly() || pane.isActiveThread() || compactionLocked(threadId) || state.compactingSubmit) return;
    const t = activeThread();
    if (!t) return;
    state.compactingSubmit = true;
    updateComposer();
    try {
      const choice = state.selectedModel || state.selectedEffort
        ? { model: state.selectedModel || "", reasoningEffort: state.selectedEffort || "" }
        : null;
      await compactContextForThread(threadId, t, {
        choice,
        onReload: () => pane.reloadThread()
      });
    } catch (error) {
      if (isScopeValid()) notice(error?.message || "上下文压缩失败", true);
    } finally {
      state.compactingSubmit = false;
      if (!isDisposed()) updateComposer();
    }
  }

  async function retryOwnership() {
    if (ownershipBusy || !isScopeValid()) return;
    ownershipBusy = true;
    ownershipRetryBtn.disabled = true;
    try {
      await pane.reloadThread();
    } catch (error) {
      if (isScopeValid()) notice(error?.message || "检查占用状态失败", true);
    } finally {
      ownershipBusy = false;
      ownershipRetryBtn.disabled = false;
      if (!isDisposed()) updateComposer();
    }
  }

  async function releaseOwnership() {
    const t = activeThread();
    if (ownershipBusy || !isScopeValid() || !isThreadReleasableElsewhere(t, session)) return;
    const holders = (t.externalHolders || []).map(externalHolderLabelFor);
    const scopeText = holders.length ? ` ${holders.length} 个进程：${holders.join("、")}` : "其他进程";
    if (!await confirmAction(
      "关闭其他占用",
      `将结束正在使用这个会话的${scopeText}。它们正在执行的任务会被中断，未保存的内容可能丢失；Elves 自己的会话进程不受影响。结束后可在这里继续使用该会话。`,
      "关闭其他占用",
      true
    )) return;
    if (!isScopeValid() || !isThreadReleasableElsewhere(activeThread(), session)) return;
    ownershipBusy = true;
    ownershipReleaseBtn.disabled = true;
    try {
      const requestId = randomId();
      const receipt = validateRemoteReceipt(
        await api("/api/action/releaseExternalHolders", { threadId }, requestId),
        requestId
      );
      if (receipt.state === "failed") {
        throw Object.assign(new Error(receipt.result?.message || "无法关闭其他占用"), { code: receipt.result?.code || 422 });
      }
      if (receipt.state !== "completed") {
        throw new Error("未能确认关闭结果，请点“重试”核对当前占用");
      }
      if (isScopeValid()) {
        await pane.reloadThread();
        if (isThreadOwnedElsewhere(activeThread())) {
          notice("已结束其他进程，但这个会话仍被占用，请点“重试”再核对。", true);
        } else {
          notice("已关闭其他占用，可以继续使用这个会话。");
        }
      }
    } catch (error) {
      if (isScopeValid()) {
        notice(`关闭其他占用失败：${error?.message || "未知错误"}`, true);
        void pane.reloadThread().catch(() => {});
      }
    } finally {
      ownershipBusy = false;
      ownershipReleaseBtn.disabled = false;
      if (!isDisposed()) updateComposer();
    }
  }

  // ---- 发送与停止 ----
  async function sendSessionMessage() {
    const t = activeThread();
    const activity = receiptActivityForThread(threadId);
    if (!t || isReadOnly() || state.sending || state.stopping || fastWriting || activity?.busy || activity?.stopping) return;
    if (hasPendingReceipt()) {
      notice("上次操作结果尚未确认，请先核对回执后再发送。", true);
      return;
    }
    if (attachments.isLoading()) { notice("附件正在读取，请稍候再发送"); return; }
    syncSelectedSkillsFromPrompt(prompt);
    const rawText = promptPlainText(prompt);
    const goalAllowed = supportsSessionGoalComposer(t);
    const rawTypedGoal = goalAllowed ? parseGoalPrefix(rawText) : null;
    const typedGoal = rawTypedGoal && !state.selectedSkills.some(skill => (skill._offset ?? 0) < rawTypedGoal.end)
      ? rawTypedGoal : null;
    if (typedGoal && !state.selectedGoal) {
      // 在剥离 /goal 前缀或清空定时发送设置之前先行核对目标阻断条件，阻断时完整保留原草稿与定时配置。
      const preBlockReason = resolveGoalComposerBlockReason();
      if (preBlockReason) { notice(preBlockReason, true); return; }
      // 对齐主会话 goal/composer.js：通过 setRangeText 原位删去 /goal 前缀再同步 Skill 偏移，
      // 保留所有 Skill 胶囊精确位置并使 submittedDrafts/草稿/DOM 与 payload 严格一致。
      prompt.setRangeText("", 0, typedGoal.end, "end");
      syncSelectedSkillsFromPrompt(prompt);
      state.selectedScheduledAt = null;
      state.selectedGoal = randomId();
      writePromptContent(prompt, promptPlainText(prompt));
      rememberSessionDraft();
      updateComposer();
      prompt.editHistory?.commit();
    }
    const draft = draftSnapshot();
    const goalMode = goalAllowed && !!state.selectedGoal;
    if (goalMode) {
      const goalReason = resolveGoalComposerBlockReason();
      if (goalReason) { notice(goalReason, true); return; }
    }
    const scheduledAt = !goalMode ? state.selectedScheduledAt : null;
    if (scheduledAt && (scheduledAt <= Date.now() || scheduledAt > maxScheduledAtMs())) {
      notice("定时发送时间已失效，请重新选择未来 24 小时内的时间。", true);
      return;
    }
    const finalPrompt = composerPrompt(draft.text, state.selectedSkills, goalMode);
    const images = attachments.imagesPayload();
    const files = attachments.localInputsPayload();
    if (!finalPrompt && !images.length && !files.length) {
      notice(goalMode ? "请描述目标或添加附件" : "请输入消息或添加附件");
      return;
    }
    if (files.length && session?.capabilities?.localFileInput !== true) {
      notice("当前远程服务尚不支持文件和文件夹发送，附件已保留。", true);
      return;
    }
    const compacting = compactionLocked(threadId);
    const compactionSendReason = compacting && !scheduledAt && !goalMode ? compactionQueueSendReason(threadId) : "";
    if (compactionSendReason) {
      notice(compactionSendReason, true);
      return;
    }
    const queueOnly = !scheduledAt && !goalMode && pane.backend === "codex" && compacting;
    const modelApplies = !!scheduledAt || !pane.isActiveThread() && !queueOnly;
    const model = state.selectedModel || (state.selectedEffort ? effectiveModelId() : "");
    const effort = state.selectedEffort || "";
    const instanceId = conversationInstanceId(t);
    const payload = {
      prompt: finalPrompt,
      ...(instanceId ? { instanceId } : {}),
      threadId,
      ...(!goalMode && session?.capabilities?.queueSendRecovery === true ? { clientUserMessageId: randomId() } : {}),
      ...(goalMode ? { goalMode: true } : {}),
      ...(scheduledAt ? { sendAtMs: scheduledAt, scheduledAtMs: scheduledAt } : {}),
      ...(queueOnly ? { queueOnly: true } : {}),
      ...(modelApplies && model ? { model } : {}),
      ...(modelApplies && effort ? { reasoningEffort: effort } : {}),
      ...(state.selectedSkills.length ? { skills: state.selectedSkills.map(({ name, path }) => ({ name, path })) } : {}),
      ...(images.length ? { images } : {}),
      ...(files.length ? { files } : {})
    };
    clearThreadInlineError(threadId);
    const action = goalMode ? "setGoal" : scheduledAt ? "createScheduledMessage" : "send";
    submittedDrafts.set(payload, draft);
    const goalRecord = goalMode ? {
      id: randomId(),
      action,
      payload,
      draft,
      goalReadVersion: pane.state.goalVersion,
      ...captureReceiptOwner(payload),
      selectionToken,
      time: Date.now()
    } : null;
    const sendDisplay = action === "send" ? rememberSendDisplay(payload, pane.state.turns) : null;
    const owner = captureReceiptOwner(payload);
    const finishActivity = beginReceiptActivity(payload, "send", { payload, threadId, clientUserMessageId: payload.clientUserMessageId || null, sendDisplay });
    state.sending = true;
    state.sendingPayload = payload;
    let sendDisplaySettled = false;
    if (optimizing?.state === "pending") cancelPendingOptimization();
    else optimizing = null;
    updateComposer();
    try {
      const result = action === "createScheduledMessage"
        ? await submitScheduledMessage(payload)
        : await mutate(action, payload, { reliable: true, receiptId: goalRecord?.id });
      if (!isScopeValid()) return;
      if (goalMode) {
        await applyGoalComposerReceipt(receiptById(goalRecord.id) || goalRecord,
          { state: "completed", result }, { allowSelection: false });
        clearSessionSubmittedInput(payload, { persistDelete: true });
        pane.scheduleMessages();
        void pane.reloadThread().catch(() => {});
        return;
      }
      const queued = action === "send" && isQueuedSendResult(result);
      if (queued && Array.isArray(result?.queuedMessages) && pane.state.thread?.id === threadId) {
        const currentEpoch = pane.state.thread.queueEpoch || null;
        const currentRev = pane.state.thread.queueRevision;
        const nextEpoch = typeof result.queueEpoch === "string" && result.queueEpoch ? result.queueEpoch : null;
        const nextRev = Number.isSafeInteger(result.queueRevision) ? result.queueRevision : null;
        const staleQueue = Boolean(
          nextRev != null && Number.isSafeInteger(currentRev)
          && (!nextEpoch || !currentEpoch || nextEpoch === currentEpoch)
          && nextRev < currentRev
        );
        if (!staleQueue) {
          pane.state.queueVersion++;
          pane.state.notifiedQueue = result.queuedMessages;
          if (Array.isArray(result.queuedEdits)) pane.state.notifiedQueueEdits = result.queuedEdits;
          if (nextRev != null) pane.state.notifiedQueueRevision = nextRev;
          pane.state.thread = {
            ...pane.state.thread,
            queuedMessages: result.queuedMessages,
            ...(Array.isArray(result.queuedEdits) ? { queuedEdits: result.queuedEdits } : {}),
            ...(nextEpoch ? { queueEpoch: nextEpoch } : {}),
            ...(nextRev != null ? { queueRevision: nextRev } : {})
          };
          pane.syncLiveStore?.({ broadcast: true });
          pane.renderQueueArea?.();
        }
      } else if (action === "send" && !queued && sendDisplay) {
        // 遵守 AGENTS.md《远程会话发送与显示约束》：仅确认入队的消息绝不提前插入会话正文，
        // 仅成功直发回执才经由 confirmSendDisplay 展示并等待原生 userMessage 按稳定身份接替去重。
        confirmSendDisplay(payload, result, { paneTurns: pane.state.turns });
      }
      // 仅在回执明确完成且当前草稿/编辑区仍与本次提交一致时清空，避免冲掉在途期间新编辑的下一条草稿。
      clearSessionSubmittedInput(payload, { persistDelete: true });
      if (action === "createScheduledMessage") {
        notice(`已设置定时发送：${scheduledTimeLabel(scheduledAt)}`);
        void loadScheduledMessages();
      } else if (!queued) {
        pane.scheduleMessages();
        void pane.reloadThread().catch(() => {});
      } else {
        void pane.reloadThread().catch(() => {});
      }
    } catch (error) {
      if (sendDisplay) {
        sendDisplaySettled = true;
        finishSendDisplay(sendDisplay, !receiptForPayload(payload));
      }
      if (!isScopeValid()) return;
      if (goalMode) {
        const record = receiptById(goalRecord.id) || goalRecord;
        const outcome = await applyGoalComposerReceipt(record, error.goalReceipt || {
          state: "unknown", result: error.result || { ok: false, outcomeUnknown: true, message: error.message }
        }, { allowSelection: false });
        if (outcome === "pending" && receiptById(goalRecord.id)) retryReceipt(record, 2000, resolvePending);
        return;
      }
      if (!error?.pendingFeedback && !error?.deliveryPending) {
        const failure = classifyInlineSendFailure(action, threadId, error);
        if (failure.inline) {
          setThreadInlineError(threadId, {
            source: pane.backend,
            message: failure.message || (failure.code ? `HTTP ${failure.code}` : "发送失败"),
            ...(failure.code ? { statusCode: failure.code } : {}),
            statusCodeSource: "localFallback",
            inlineSendFailure: true
          });
          pane.scheduleMessages();
        } else {
          receiptNotice(owner, error?.message || "发送失败", true);
        }
      }
    } finally {
      if (sendDisplay && !sendDisplaySettled) finishSendDisplay(sendDisplay, false);
      // 仅在不存在待确认慢回执时清理 submittedDrafts，保留慢回执结案时 matchingDraft 的精确比对基准。
      if (!receiptForPayload(payload)) submittedDrafts.delete(payload);
      state.sending = false;
      state.sendingPayload = null;
      finishActivity();
      if (!isDisposed()) {
        updateComposer();
        renderPendingArea();
      }
    }
  }

  async function stopSessionGeneration() {
    const activity = receiptActivityForThread(threadId);
    if (!activeThread() || state.sending || state.stopping || activity?.busy || activity?.stopping || !connected || isReadOnly()) return;
    if (!pane.isActiveThread() && !compactionInProgress(currentCompaction(threadId), threadId)) return;
    const owner = captureReceiptOwner({ threadId });
    flushStreamPacer(pane.streamKeyPrefix);
    const finishActivity = beginReceiptActivity(owner.payload, "stop");
    state.stopping = true;
    updateComposer();
    try {
      const result = await mutate("stop", { threadId });
      if (isScopeValid()) {
        const claude = pane.backend === "claude";
        const agy = pane.backend === "antigravity";
        receiptNotice(owner, result?.cleanupPending ? result.message || "会话已停止，后台终端清理尚未确认"
          : result?.forced ? `${agy ? "Antigravity" : "Claude"} 没有响应停止请求，已强制结束它的进程；会话已保留，可以继续发送。`
          : agy ? (result?.stopped ? "本轮已结束" : "已请求停止")
            : claude ? "已停止" : "已请求停止并清理此会话的后台终端");
        void pane.reloadThread().catch(() => {});
      }
    } catch (error) {
      if (isScopeValid()) receiptNotice(owner, error?.message || "停止失败", true);
    } finally {
      state.stopping = false;
      finishActivity();
      if (!isDisposed()) updateComposer();
    }
  }

  function canRetryFailedTurn(turn, lastRealTurn, backend) {
    const t = activeThread();
    const retrying = retryingTurnIds.has(turn?.id);
    const activity = receiptActivityForThread(threadId);
    const instanceId = t ? conversationInstanceId(t) : "";
    const instanceReady = !instanceId || sessionInstanceEnabled(instanceId);
    return backend === "codex"
      && session?.capabilities?.codexTurnRetry === true
      && !!t
      && connected
      && instanceReady
      && !isReadOnly()
      && (!state.sending || retrying)
      && !state.stopping
      && (!activity?.busy || retrying)
      && !activity?.stopping
      && !hasPendingReceipt()
      && (retryingTurnIds.size === 0 || retrying)
      && !compactionLocked(threadId)
      && !pane.isActiveThread()
      && !(t.requests?.length)
      && turn === lastRealTurn
      && (turn?.status === "failed" || !!turn?.error)
      && isRetryableTurnError(turn?.error);
  }

  async function retryFailedTurn(turnId) {
    const activity = receiptActivityForThread(threadId);
    if (!turnId || retryingTurnIds.size > 0 || isReadOnly() || state.sending || state.stopping
        || fastWriting || hasPendingReceipt() || compactionLocked(threadId) || pane.isActiveThread()
        || activity?.busy || activity?.stopping) return;
    retryingTurnIds.add(turnId);
    const finishActivity = beginReceiptActivity({ threadId }, "retry");
    clearThreadInlineError(threadId);
    pane.scheduleMessages();
    updateComposer();
    try {
      await mutate("retryTurn", { threadId, expectedFailedTurnId: turnId });
      if (isScopeValid()) void pane.reloadThread().catch(() => {});
    } catch (error) {
      if (isScopeValid() && !error?.pendingFeedback) notice(error?.message || "重试失败", true);
    } finally {
      retryingTurnIds.delete(turnId);
      finishActivity();
      if (!isDisposed()) {
        pane.scheduleMessages();
        updateComposer();
      }
    }
  }

  function dispose() {
    if (optimizing?.state === "pending") {
      void api("/api/action/cancelPromptOptimize", { requestId: optimizing.id }, randomId()).catch(() => {});
      optimizing = null;
    }
  }

  return {
    draftSnapshot,
    rememberDraft: rememberSessionDraft,
    restoreDraft: restoreSessionDraft,
    restoreDraftFromRecovery: restoreSessionDraftFromRecovery,
    clearSubmittedInput: clearSessionSubmittedInput,
    hasPendingReceipt,
    goalComposerReason: resolveGoalComposerBlockReason,
    updateOptimizationButton,
    activateOptimization,
    updateFastButton,
    triggerCompaction: runSessionCompaction,
    retryOwnership,
    releaseOwnership,
    sendMessage: sendSessionMessage,
    stopGeneration: stopSessionGeneration,
    canRetryFailedTurn,
    isRetryingTurn: id => retryingTurnIds.has(id),
    retryFailedTurn,
    dispose
  };
}
