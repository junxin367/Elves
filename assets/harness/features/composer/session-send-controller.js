// 可实例化会话写操作、草稿与辅助能力控制器（SessionSendController）：
// 统一承载主会话与侧边会话面板的草稿快照/恢复/清理、消息/新建/目标/定时发送、停止生成或压缩、
// Codex 末轮重试、提示词优化、Fast 模式切换、上下文压缩与外部占用重试/释放。

import { validateRemoteReceipt } from "../../channels.js";
import { isCommandSkillPath } from "../../skill-path.js";
import { recordDiagnostic } from "../../diagnostics.js";
import { permissionModeKnown } from "../../permissions.js";
import { applyQueuedSendResult, loadModels, loadSidebar, mutate, resolvePending, selectThread } from "../../core/actions.js";
import * as actionGuards from "../../core/action-guards.js";
import { loadDeferredModule } from "../../core/lazy-page.js";
import { readMainSessionState } from "../../core/pane-registry.js";
import { getConnected, getNativeConnectionVersion, getPageLeaving, session } from "../../core/state.js";
import { recoveryStore } from "../../core/stores.js";
import { randomId } from "../../core/util.js";
import { isAndroidContainer } from "../../platform.js";
import { confirmAction } from "../../ui/dialog.js";
import { notice } from "../../ui/notice.js";
import { composerTooltips } from "../../ui/tooltip.js";
import { api } from "../api.js";
import {
  compactContextForThread, compactionInProgress, compactionLocked, compactionModelChoice,
  compactionQueueSendReason, currentCompaction
} from "../conversation/compaction.js";
import { clearThreadInlineError, setThreadInlineError } from "../conversation/history-state.js";
import {
  beginReceiptActivity, captureReceiptOwner, receiptActivityForPayload, receiptActivityForThread,
  receiptInView, receiptNotice, receiptOwnerKey
} from "../conversation/receipt-context.js";
import { pending } from "../conversation/pending-state.js";
import { receiptById, receiptForPayload, retryReceipt } from "../conversation/receipt-registry.js";
import { isVersionedQueueSnapshot } from "../conversation/session-model.js";
import { flushStreamPacer } from "../conversation/stream-pacer.js";
import { isRetryableTurnError } from "../conversation/turn-error.js";
import { antigravityUnsupportedGoalControl, goalComposerReason as mainGoalComposerReason } from "../goal/composer.js";
import { applyGoalComposerReceipt } from "../goal/composer-submission.js";
import { goalComposerRecoveries } from "../goal/state.js";
import { editingMessage } from "../messages/message-edit.js";
import { messageCopyText } from "../messages/user-content.js";
import { isQueuedSendResult } from "../queue/queue.js";
import { submitQueuedMessageEdit } from "../queue/queued-edit.js";
import { confirmSendDisplay, finishSendDisplay, rememberSendDisplay } from "../queue/sent-display.js";
import { editingQueuedMessage, getPaneEditingQueuedMessage, queuedEdits } from "../queue/state.js";
import {
  MAX_INLINE_QUOTES, isGoalSlashPrompt, normalizeInlineQuoteEntry,
  normalizeQuoteInput, sameInlineQuotesList, sameQuotesList
} from "../quotes/model.js";
import { antigravityCommandSupported, claudeCommandSupported } from "../session/action-capabilities.js";
import { backendCapability, backendConnected, claudeNativeQueue, privateInputScope, threadReadOnly } from "../session/capabilities.js";
import { conversationInstanceId, sessionInstanceEnabled } from "../session/instances.js";
import { currentThreadDisplay } from "../session/thread-cache.js";
import { rememberThreadDisplay } from "../session/thread-display.js";
import { sharedSettingsState } from "../settings/shared-state.js";
import { threadDeleted, threadDeletionLocked } from "../sidebar/deletion-state.js";
import {
  classifyInlineSendFailure, evaluateFastModePolicy, externalHolderLabelFor, isFastModelSupported,
  isThreadOwnedElsewhere, isThreadReleasableElsewhere, maxScheduledAtMs, resolveTypedGoalPrefix,
  sessionHasUnfinishedGoal, shouldResetComposerModelChoice, supportsSessionGoalComposer
} from "./composer-rules.js";
import { codexCreationDefaultsState, creationProject } from "./creation-state.js";
import {
  deleteDraft, failedInputRecoveries, inputDraftEmpty, isNewDraftKey, matchingDraft, newDraftKey,
  persistQueuedEditDraft, persistQueuedEdits, persistSmallInputRecoveries,
  queueAnchorDrafts, recoveryGeneration, rememberQueuedMessageEdit, sameQueueInsertBeforeIds,
  scheduledMessageDrafts, storeDraft, storedDraft, submittedDrafts
} from "./drafts.js";
import {
  MAX_FILE_MENTIONS, normalizeFileMentionEntry, sameFileMentionsList
} from "./file-mentions.js";
import { composerInputContent } from "./input-content.js";
import { tokenCount } from "./metrics.js";
import { modelContext, modelForId, readModelCatalogForInstance, rememberRemoteFastPreference } from "./model-catalog.js";
import {
  codexCreationDefaultsKey, loadCodexCreationDefaults, newAntigravityPermissionMode, newChatPreferenceScope,
  newClaudePermissionMode, newCodexPermissionMode, rememberedNewChatModel,
  rememberedNewChatSettings, selectCreatedThread
} from "./new-chat-settings.js";
import {
  draftPermissionBackends, draftPermissionChoices, getModelSettingsVersion, instancePermissionCatalogs,
  modelDefaults, modelLoadError, modelSettingsVersion, models, modelsLoadedAt,
  remoteFastWrites, remoteFastWriting, selectedDraftFast, setRemoteFastState,
  setRemoteFastWriting, setSelectedDraftFast
} from "./options-state.js";
import { catalogUsable } from "./skill-catalog.js";
import { loadInstancePermissionCatalog } from "./permissions.js";
import {
  composerPrompt, focusPromptEditor, promptPlainText, resizeEditorInput, sameSkills,
  syncSelectedSkillsFromPrompt, writePromptContent
} from "./prompt-editor.js";
import {
  cancelPromptOptimizationForScope, clampPromptOptimizationFileMentions,
  clampPromptOptimizationInlineQuotes, clampPromptOptimizationSkills,
  normalizePromptOptimizationText, promptOptimizationHosts,
  promptOptimizationScopeKey, promptOptimizationSignature,
  promptOptimizations, prunePromptOptimizations, registerPromptOptimizationHost
} from "./prompt-optimization-state.js";
import { reloadScheduledMessages, submitScheduledMessage } from "./scheduled-message.js";
import { scheduledTimeLabel } from "./scheduled-state.js";
import { prepareClaudeProjectCreation, sendSyncSatisfied } from "./send-state.js";
import { beginSendTiming } from "./send-timing.js";

function canOpenPromptOptimizationSettingsNow() {
  return !isAndroidContainer() && !matchMedia("(max-width: 760px)").matches
    && !!session && !session.readOnly && session.capabilities?.promptOptimizationSettings === true;
}

export function createSessionSendController({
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
  isReadOnly,
  isOptimizationReadOnly = null,
  activeThread,
  activePaneBackend,
  activePaneInstanceId,
  effectiveModelId,
  effectiveEffort,
  canTakeFocus,
  updateComposer,
  renderPendingArea,
  loadScheduledMessages,
  onInputReset = null,
  onSubmittedCleared = null
}) {
  const {
    prompt, optimizeBtn, fastBtn, ownershipRetryBtn, ownershipReleaseBtn,
    permissionsBtn, projectSelect
  } = dom;

  const isFastWritingNow = () => computeFastState().writing === true;
  let ownershipOp = null; // { action: "retry"|"release", id }
  // 切换会话在 rebind() 与 restoreDraft() 之间可能先触发 setConnection() -> updateComposer()；
  // 期间 DOM 仍残留旧会话草稿，用 awaitingDraftRestore 防止把旧草稿误判为新会话的用户编辑而取消优化。
  let awaitingDraftRestore = false;
  let lastBoundDraftKey = getDraftKey() || "";
  const retryingTurnKeys = new Set(); // `${threadId}:${turnId}`
  const retryKeyFor = (threadId, turnId) => (threadId && turnId ? `${threadId}:${turnId}` : "");
  const hasActiveRetryForThread = threadId => {
    if (!threadId) return false;
    const prefix = `${threadId}:`;
    for (const key of retryingTurnKeys) if (key.startsWith(prefix)) return true;
    return false;
  };

  const currentThreadId = () => getThreadId();
  const creatingNow = () => capabilities.allowCreating === true && isCreating();
  const currentKey = () => getDraftKey();
  const currentScope = () => getOwnerScope();
  const isPaneOnlineNow = () => (typeof pane !== "undefined" && !pane.primaryMain
    && typeof backendConnected === "function" && typeof activePaneBackend === "function"
    ? backendConnected(activePaneBackend())
    : getConnected());

  // ARCH-003 / UI-010 集中式门禁快照：发送、定时发送、目标模式与停止任务统一向 core/action-guards.js 输送同源状态，
  // 消除发送控制器、+ 菜单与定时时间弹窗之间各自拼装条件导致的可用性漂移。
  function buildComposerGuardSnapshot(overrides = {}) {
    const wasCreating = typeof overrides.creating === "boolean" ? overrides.creating : creatingNow();
    const id = wasCreating ? "" : currentThreadId();
    const t = wasCreating ? null : activeThread();
    const backend = activePaneBackend();
    const instanceId = activePaneInstanceId();
    const activity = id
      ? receiptActivityForThread(id)
      : (wasCreating && typeof receiptActivityForPayload === "function"
        ? receiptActivityForPayload({ backend, instanceId, projectId: creationProject })
        : null);
    const activeQueuedEdit = capabilities.queuedEdit === true
      ? (typeof getPaneEditingQueuedMessage === "function" ? getPaneEditingQueuedMessage(pane) : editingQueuedMessage)
      : null;
    const editingMsg = capabilities.allowEdit === true && Boolean(editingMessage);
    const isTemporarySideThread = Boolean(
      t && (capabilities.fixedThread === true || t.serviceSide === true || typeof t.ephemeral === "boolean") && t.ephemeral !== false
    );
    const cmdCtx = { creating: wasCreating, threadId: id, thread: t, instanceId, projectId: projectSelect?.value || "" };
    const backendGoalReady = backend === "claude" ? claudeCommandSupported("goal", cmdCtx)
      : backend === "antigravity" ? antigravityCommandSupported("goal", cmdCtx)
      : true;
    const supportsGoal = backendGoalReady
      && supportsSessionGoalComposer(t, { creating: wasCreating, fixedThread: capabilities.fixedThread === true })
      && (backend === "claude" || backend === "antigravity" || capabilities.fixedThread === true || session?.capabilities?.goalComposer !== false);
    const supportsQueue = backend === "claude"
      ? Boolean(typeof claudeNativeQueue === "function" ? claudeNativeQueue(t, backend) : true)
      : (typeof t?.capabilities?.queue === "boolean" ? t.capabilities.queue : true);
    const goalObjective = typeof t?.goal?.objective === "string" ? t.goal.objective.trim() : "";
    const goalStatus = typeof t?.goal?.status === "string" ? t.goal.status : "";
    const hasUnfinishedGoal = !wasCreating && !isTemporarySideThread
      && Boolean(goalObjective && goalStatus && goalStatus !== "complete" && goalStatus !== "completed");
    const selectedScheduledAt = !state.selectedGoal && Number.isSafeInteger(state.selectedScheduledAt) && state.selectedScheduledAt > 0
      ? state.selectedScheduledAt
      : null;
    const draftText = typeof promptPlainText === "function"
      ? promptPlainText(prompt)
      : (typeof prompt?.value === "string" ? prompt.value : "");
    const hasAttachments = Boolean(attachments?.hasAttachments?.());
    const hasQuotes = Boolean(
      (Array.isArray(state.quotedReferences) && state.quotedReferences.length > 0)
      || (Array.isArray(state.selectedInlineQuotes) && state.selectedInlineQuotes.length > 0)
    );
    const instanceEnabled = typeof actionGuards.resolveInstanceEnabledFlag === "function"
      ? actionGuards.resolveInstanceEnabledFlag(instanceId, sessionInstanceEnabled)
      : (!instanceId || typeof sessionInstanceEnabled !== "function" || sessionInstanceEnabled(instanceId) !== false);
    const rawSnapshot = {
      thread: t,
      threadId: id || null,
      connected: Boolean(isPaneOnlineNow()),
      instanceEnabled,
      readOnly: Boolean(isReadOnly()),
      ownedElsewhere: Boolean(t && isThreadOwnedElsewhere(t)),
      deleting: !wasCreating && Boolean(id && (threadDeletionLocked(id) || threadDeleted(id))),
      creating: wasCreating,
      hasThread: Boolean(id && t && pane.state?.thread?.id === id),
      backend,
      running: !wasCreating && Boolean(pane?.isActiveThread?.()),
      compacting: !wasCreating && Boolean(id && compactionLocked(id)),
      busySending: Boolean(state.sending || activity?.busy),
      busyStopping: Boolean(state.stopping || activity?.stopping),
      pendingReceipt: Boolean(hasPendingReceipt()),
      quotaLimited: Boolean(t?.quotaLimited),
      hasUnfinishedGoal,
      goalMode: Boolean(state.selectedGoal),
      scheduling: selectedScheduledAt !== null,
      scheduledAtMs: selectedScheduledAt,
      editingMessage: editingMsg,
      editingQueued: Boolean(activeQueuedEdit),
      editingQueuedLoading: Boolean(activeQueuedEdit?.state === "starting" || activeQueuedEdit?.hydrating),
      draftText,
      hasAttachments,
      hasQuotes,
      isTemporarySideThread,
      supportsSendMode: session?.capabilities?.sessionSendMode === true,
      supportsQueue,
      supportsScheduled: session?.capabilities?.scheduledMessages === true,
      supportsGoal,
      attachmentsLoading: Boolean(attachments?.isLoading?.()),
      permissionsSaving: permissionsBtn?.dataset?.saving === "true",
      fastSaving: Boolean(isFastWritingNow()),
      goalRecoveryUnknown: Boolean(id && goalComposerRecoveries.get(id)?.recoveryState === "unknown")
    };
    return typeof actionGuards.buildComposerGuardSnapshot === "function"
      ? actionGuards.buildComposerGuardSnapshot(rawSnapshot, overrides)
      : { ...rawSnapshot, ...overrides };
  }

  function evaluateActionGuards(overrides = {}) {
    if (typeof actionGuards.evaluateComposerGuards !== "function") return null;
    return actionGuards.evaluateComposerGuards(buildComposerGuardSnapshot(overrides));
  }

  function focusPromptEndIfAllowed(selectEnd = true) {
    if (!canTakeFocus()) return false;
    return focusPromptEditor(prompt, {
      intent: "passive-restore",
      selectEnd,
      canTakeFocus
    });
  }

  function draftSnapshot() {
    syncSelectedSkillsFromPrompt(prompt);
    const key = currentKey();
    const text = promptPlainText(prompt);
    const skills = state.selectedSkills.map(skill => ({ ...skill }));
    const fileMentions = (state.selectedFileMentions || []).map(item => ({ ...item }));
    const inlineQuotes = (state.selectedInlineQuotes || []).map(item => ({ ...item }));
    const att = attachments.snapshot();
    const quotes = (state.quotedReferences || []).map(entry => ({ ...entry }));
    const goalMode = state.selectedGoal;
    const scheduledAtMs = state.selectedScheduledAt;
    const hasVisibleContent = Boolean(
      text || skills.length || fileMentions.length || inlineQuotes.length
      || att.length || quotes.length || goalMode
      || (Number.isSafeInteger(scheduledAtMs) && scheduledAtMs > 0)
    );
    return {
      text,
      skills,
      fileMentions,
      inlineQuotes,
      attachments: att,
      quotes,
      goalMode,
      scheduledAtMs,
      ...(hasVisibleContent && key && scheduledMessageDrafts.has(key) ? {
        scheduledMessage: {
          ...scheduledMessageDrafts.get(key),
          model: state.selectedModel,
          reasoningEffort: state.selectedEffort
        }
      } : {}),
      ...(hasVisibleContent && key && typeof queueAnchorDrafts !== "undefined" && queueAnchorDrafts.has(key) ? {
        queueInsertBeforeIds: [...queueAnchorDrafts.get(key)]
      } : {}),
      ...(key && draftPermissionChoices.has(key) ? {
        permissionMode: draftPermissionChoices.get(key),
        ...(draftPermissionBackends.has(key) ? { permissionBackend: draftPermissionBackends.get(key) } : {})
      } : {})
    };
  }

  function rememberSessionDraft() {
    if (!isScopeValid()) return;
    const id = currentThreadId();
    // 欢迎页/只读初始页没有激活的草稿，空编辑器不能覆盖已恢复的 $new 草稿。
    if (!id && !creatingNow()) return;
    const activeQueuedEdit = capabilities.queuedEdit === true
      ? (typeof getPaneEditingQueuedMessage === "function" ? getPaneEditingQueuedMessage(pane) : editingQueuedMessage)
      : null;
    if (activeQueuedEdit?.threadId === id) {
      rememberQueuedMessageEdit(false, pane);
      return;
    }
    const key = currentKey();
    if (!key) return;
    const draft = draftSnapshot();
    const previous = storedDraft(key);
    const orderKey = item => (Number.isSafeInteger(item?._order) && item._order >= 0 ? item._order : null);
    const changed = draft.text !== previous.text || !sameSkills(draft.skills, previous.skills)
      || draft.skills.some((skill, index) => {
        const prevSkill = previous.skills[index];
        const curOrder = orderKey(skill);
        const prevOrder = orderKey(prevSkill);
        return (skill._offset ?? 0) !== (prevSkill?._offset ?? 0)
          || (curOrder !== null && prevOrder !== null && curOrder !== prevOrder);
      })
      || !sameFileMentionsList(draft.fileMentions, previous.fileMentions)
      || !sameInlineQuotesList(draft.inlineQuotes, previous.inlineQuotes)
      || draft.attachments.length !== previous.attachments.length
      || draft.attachments.some((image, index) => ["kind", "name", "mime", "size", "dataUrl", "source", "url"]
        .some(name => image[name] !== previous.attachments[index]?.[name])
        || JSON.stringify(image.staged || null) !== JSON.stringify(previous.attachments[index]?.staged || null)
        || JSON.stringify(image.files || []) !== JSON.stringify(previous.attachments[index]?.files || [])
        || JSON.stringify(image.directories || []) !== JSON.stringify(previous.attachments[index]?.directories || []))
      || !(typeof sameQuotesList === "function"
        ? sameQuotesList(draft.quotes, previous.quotes)
        : JSON.stringify(draft.quotes || []) === JSON.stringify(previous.quotes || []))
      || (draft.goalMode || null) !== (previous.goalMode || null)
      || (draft.scheduledAtMs || null) !== (previous.scheduledAtMs || null)
      || JSON.stringify(draft.scheduledMessage || null) !== JSON.stringify(previous.scheduledMessage || null)
      || !(typeof sameQueueInsertBeforeIds === "function"
        ? sameQueueInsertBeforeIds(draft.queueInsertBeforeIds, previous.queueInsertBeforeIds)
        : JSON.stringify(draft.queueInsertBeforeIds || null) === JSON.stringify(previous.queueInsertBeforeIds || null))
      || (draft.permissionMode || null) !== (previous.permissionMode || null);
    // 切换或卸载时，未编辑的本页旧稿不能覆盖其他页面已经保存的新稿。
    if (!changed) return;
    if (state.selectedGoal && previous.goalMode === state.selectedGoal) {
      // 编辑后即使又改回相同文字，也属于新草稿，不能被旧回执清空。
      state.selectedGoal = randomId();
      draft.goalMode = state.selectedGoal;
    }
    // storeDraft / deleteDraft 内部已自动调度 persistInputDraft，不再重复触发造成单次按键双倍写 IDB。
    if (inputDraftEmpty(draft)) {
      deleteDraft(key);
    } else {
      storeDraft(key, draft);
    }
  }

  function restoreSessionDraft(overrideKey = null) {
    const key = overrideKey || currentKey();
    awaitingDraftRestore = false;
    lastBoundDraftKey = key || "";
    const saved = key ? storedDraft(key) : null;
    if (!saved) {
      state.selectedSkills = [];
      state.selectedFileMentions = [];
      state.selectedInlineQuotes = [];
      state.quotedReferences = [];
      state.selectedGoal = null;
      state.selectedScheduledAt = null;
      writePromptContent(prompt, "", [], false, null, { fileMentions: [], inlineQuotes: [], resetHistory: true });
      attachments.clear();
      prompt.editHistory?.reset();
      onInputReset?.();
      return;
    }
    state.selectedSkills = Array.isArray(saved.skills) ? saved.skills.map(skill => ({ ...skill })) : [];
    const savedTextLen = String(saved.text || "").length;
    state.selectedFileMentions = Array.isArray(saved.fileMentions)
      ? saved.fileMentions.map(item => normalizeFileMentionEntry(item, savedTextLen)).filter(Boolean).slice(0, MAX_FILE_MENTIONS)
      : [];
    state.selectedInlineQuotes = Array.isArray(saved.inlineQuotes)
      ? saved.inlineQuotes.map(item => normalizeInlineQuoteEntry(item, savedTextLen)).filter(Boolean).slice(0, MAX_INLINE_QUOTES)
      : [];
    state.quotedReferences = Array.isArray(saved.quotes)
      ? saved.quotes.map(entry => (typeof normalizeQuoteInput === "function" ? normalizeQuoteInput(entry) : entry)).filter(Boolean)
      : [];
    state.selectedGoal = saved.goalMode || null;
    state.selectedScheduledAt = Number.isSafeInteger(saved.scheduledAtMs) && saved.scheduledAtMs > 0 ? saved.scheduledAtMs : null;
    if (saved.scheduledMessage) {
      // 定时任务回填后沿用原模型/深度，重开草稿也不能悄悄换成当前会话的其他设置。
      state.selectedModel = saved.scheduledMessage.model || "";
      state.selectedEffort = saved.scheduledMessage.reasoningEffort || "";
    }
    writePromptContent(prompt, saved.text || "", state.selectedSkills, !!state.selectedGoal, state.selectedScheduledAt, {
      fileMentions: state.selectedFileMentions,
      inlineQuotes: state.selectedInlineQuotes,
      resetHistory: true
    });
    attachments.setAttachments(Array.isArray(saved.attachments) ? saved.attachments : []);
    prompt.editHistory?.reset();
    onInputReset?.();
    resizeEditorInput(prompt);
  }

  function restoreSessionDraftFromRecovery(payload, { dryRun = false } = {}) {
    if (isDisposed()) return true;
    if (attachments.isLoading()) return false;
    const activeQueuedEdit = capabilities.queuedEdit === true
      ? (typeof getPaneEditingQueuedMessage === "function" ? getPaneEditingQueuedMessage(pane) : editingQueuedMessage)
      : null;
    if (activeQueuedEdit) return false;
    if (capabilities.allowEdit === true && editingMessage) return false;
    const current = draftSnapshot();
    if (!inputDraftEmpty(current) && (!payload || !matchingDraft(current, payload))) return false;
    if (dryRun) return true;
    restoreSessionDraft();
    updateComposer();
    return true;
  }

  function clearSessionSubmittedInput(payload, { persistDelete = false, allowModelReset = true, currentDraft = null } = {}) {
    if (!payload) return;
    const key = payload.threadId
      || (payload.backend ? newDraftKey(payload.projectId, payload.backend, payload.instanceId) : currentKey());
    const scope = currentScope();
    const choice = submittedDrafts.get(payload)?.modelChoice;
    const backend = activePaneBackend();
    // 用户要求拒绝原生模型切换后显示原模型；送达后交给原生设置状态展示，不保留已提交的本地覆盖值。
    // 架构收敛（OPT-003 方案 B / R3-2）：经由 composer-rules.js 单一权威函数判定，兜住主面板与侧边面板的快/慢回执清理。
    if (shouldResetComposerModelChoice(payload, choice, {
      allowModelReset,
      currentVersion: state.modelChoiceVersion,
      backend
    })) {
      if (state.selectedModel === choice.model) state.selectedModel = "";
      if (state.selectedEffort === choice.effort) state.selectedEffort = "";
    }
    // 清理存储草稿前先固定当前编辑区快照：deleteDraft(key) 会同步删除 draftPermissionChoices 与 scheduledMessageDrafts，
    // 两者均参与 matchingDraft 比对；若在 deleteDraft 之后再调用 draftSnapshot()，新建会话显式权限（如无限制）或撤回定时消息重发
    // 会因字段已删而误判失配，导致发送成功后编辑框内容无法清空。同步核对：draft-restore.js（clearSubmittedDraft）。
    const canClearEditor = !isDisposed() && !attachments.isLoading() && (!key || currentKey() === key);
    const editorDraft = canClearEditor ? (currentDraft || draftSnapshot()) : null;
    if (persistDelete && key) {
      if (matchingDraft(storedDraft(key), payload)) {
        deleteDraft(key);
        cancelPromptOptimizationForScope(promptOptimizationScopeKey(scope, key, null), {
          notifyServer: true,
          clearOptimized: true
        });
      }
      let smallChanged = false;
      for (const [id, failed] of [...failedInputRecoveries.entries()]) {
        const failedKey = failed?.payload?.threadId
          || (failed?.payload?.backend ? newDraftKey(failed.payload.projectId, failed.payload.backend, failed.payload.instanceId) : "");
        if (failedKey !== key || failed.deviceId !== session?.device?.id) continue;
        if (failed.recoveryScope && failed.recoveryScope !== scope) continue;
        if (!matchingDraft(failed.draft, payload)) continue;
        failedInputRecoveries.delete(id);
        if (failed.sessionRecovery) smallChanged = true;
        else void recoveryStore.remove(failed.recoveryScope || scope, "failed", id).catch(() => {});
      }
      if (smallChanged) {
        try { persistSmallInputRecoveries(); } catch {}
      }
    }
    if (!editorDraft) return;
    if (!matchingDraft(editorDraft, payload)) return;
    awaitingDraftRestore = false;
    lastBoundDraftKey = currentKey() || "";
    cancelPromptOptimizationForScope(promptOptimizationScopeKey(scope, key, null), {
      notifyServer: true,
      clearOptimized: true
    });
    state.selectedSkills = [];
    state.selectedFileMentions = [];
    state.selectedInlineQuotes = [];
    state.quotedReferences = [];
    state.selectedGoal = null;
    state.selectedScheduledAt = null;
    writePromptContent(prompt, "", [], false, null, { fileMentions: [], inlineQuotes: [] });
    attachments.clear();
    prompt.editHistory?.reset();
    onInputReset?.();
    onSubmittedCleared?.();
    resizeEditorInput(prompt);
    updateComposer();
  }

  function currentPendingReceipt() {
    const id = currentThreadId();
    if (creatingNow()) {
      return receiptForPayload({
        backend: activePaneBackend(),
        instanceId: activePaneInstanceId(),
        projectId: creationProject
      }) || (!capabilities.fixedThread && pending?.invalid ? pending : null);
    }
    if (!id) return !capabilities.fixedThread && pending?.invalid ? pending : null;
    return receiptForPayload({ threadId: id })
      || (!capabilities.fixedThread && pending && receiptInView(pending) ? pending : null);
  }

  function hasPendingReceipt() {
    const id = currentThreadId();
    if (currentPendingReceipt()) return true;
    return !!id && goalComposerRecoveries.get(id)?.recoveryState === "unknown";
  }

  function isReceiptSending(active) {
    const rec = currentPendingReceipt();
    if (!rec || active || rec.invalid || rec.recoveryUnavailable) return false;
    if (!(rec.agySending === true || (rec.receiptState === "pending" && ["send", "create", "editMessage", "setGoal"].includes(rec.action)))) {
      return false;
    }
    if (rec.deviceId && rec.deviceId !== session?.device?.id) return false;
    const scope = currentScope();
    if (rec.operationScope && rec.operationScope !== scope) return false;
    const id = currentThreadId();
    if (rec.payload?.threadId) return rec.payload.threadId === id;
    if (!creatingNow()) return false;
    // 新建会话切走再切回同一项目/实例后 bindingToken 会递增；改按归属键匹配，
    // 确保慢回执（pending / agySending）切回后仍恢复“发送中…”与加载图标，不再退化为无说明置灰按钮。
    if (typeof receiptOwnerKey === "function") {
      return receiptOwnerKey(rec.payload) === receiptOwnerKey({
        backend: activePaneBackend(),
        instanceId: activePaneInstanceId(),
        projectId: creationProject
      });
    }
    return rec.selectionToken === pane.state.bindingToken;
  }

  function resolveGoalComposerBlockReason({ submitting = false, ignoreScheduleConflict = false } = {}) {
    const id = currentThreadId();
    const paneBackend = activePaneBackend();
    if (capabilities.fullGoalControls === true) {
      const mainReason = mainGoalComposerReason({ submitting });
      if (mainReason) return mainReason;
      if (typeof actionGuards.canStartGoal === "function" && typeof buildComposerGuardSnapshot === "function") {
        const guard = actionGuards.canStartGoal(buildComposerGuardSnapshot({
          scheduling: ignoreScheduleConflict ? false : Boolean(state.selectedScheduledAt),
          compacting: Boolean((submitting || paneBackend === "antigravity") && id && compactionLocked(id))
        }));
        return guard.allowed ? "" : guard.reason;
      }
      return "";
    }
    if (typeof actionGuards.canStartGoal === "function" && typeof buildComposerGuardSnapshot === "function") {
      const guard = actionGuards.canStartGoal(buildComposerGuardSnapshot({
        scheduling: ignoreScheduleConflict ? false : Boolean(state.selectedScheduledAt)
      }));
      return guard.allowed ? "" : guard.reason;
    }
    // 【向后兼容过渡（计划退役：v0.3.0 或 2026-06-30 前随局部 mock 测试收口后移除）】局部 mock 或未注入 core/action-guards.js 时的侧边目标防御性降级兜底规则。
    const t = activeThread();
    if (!supportsSessionGoalComposer(t, { creating: creatingNow(), fixedThread: capabilities.fixedThread === true })) {
      return "当前会话不支持目标模式";
    }
    if (compactionLocked(id)) return "请等待上下文压缩完成后再设置目标";
    if (paneBackend === "antigravity" && pane.isActiveThread()) {
      return "请等待 Antigravity 结束当前执行后再创建目标";
    }
    if (sessionHasUnfinishedGoal(t)) {
      return paneBackend === "antigravity"
        ? "当前会话已有进行中目标，请等待本轮结束或停止后再创建新目标"
        : "当前会话已有未完成目标，请先停止或编辑现有目标";
    }
    if (hasPendingReceipt()) return "请先核对上次提交回执，勿重复设置目标";
    return "";
  }

  // ---- 提示词优化 ----
  // 用户要求触发提示词优化后，切换会话、新建会话、切换侧边标签或导航页等操作不能中断优化，
  // 且优化结果必须可靠写回原会话草稿（含前景面板、后台草稿与排队编辑草稿），同时不得覆盖其他会话草稿。
  function currentAuthScope() {
    if (typeof privateInputScope === "function") return privateInputScope(session) || "";
    return typeof currentScope === "function" ? (currentScope() || "") : "";
  }

  function isOptimizationBlockedReadOnly() {
    if (typeof isOptimizationReadOnly === "function") return isOptimizationReadOnly();
    return isReadOnly();
  }

  function optimizationTarget() {
    const key = currentKey() || "";
    const activeQueuedEdit = capabilities.queuedEdit
      ? (typeof getPaneEditingQueuedMessage === "function" ? getPaneEditingQueuedMessage(pane) : editingQueuedMessage)
      : null;
    const queuedEditId = activeQueuedEdit?.editId || null;
    const ownerScope = currentAuthScope();
    return {
      ownerScope,
      draftKey: key,
      queuedEditId,
      scopeKey: promptOptimizationScopeKey(ownerScope, key, queuedEditId)
    };
  }

  function optimizationScope() {
    return optimizationTarget().scopeKey;
  }

  function findQueuedEditRecord(threadId, editId) {
    if (!threadId || !editId || typeof queuedEdits === "undefined" || !queuedEdits) return null;
    const head = queuedEdits.get(threadId);
    for (let node = head, steps = 0; node && steps < 32; node = node.previousEdit, ++steps) {
      if (node.editId === editId) return node;
    }
    return null;
  }

  function findOptimizationHostsForScope(scopeKey, { requireVisible = false } = {}) {
    if (!scopeKey) return [];
    const matched = [];
    for (const host of promptOptimizationHosts) {
      try {
        if (host.matchesScope(scopeKey, { requireVisible })) matched.push(host);
      } catch {}
    }
    return matched;
  }

  function syncOptimizationHosts(scopeKey = "") {
    let syncedSelf = false;
    for (const host of promptOptimizationHosts) {
      try {
        if (!scopeKey || host.matchesScope(scopeKey, { requireVisible: true })) {
          host.syncButton?.();
          if (host === optimizationHost) syncedSelf = true;
        }
      } catch {}
    }
    if (!syncedSelf && !isDisposed()) updateOptimizationButton();
  }

  function cancelOptimizationRecord(record, { notifyServer = true } = {}) {
    if (!record) return;
    const wasPending = record.state === "pending";
    record.state = "cancelled";
    if (promptOptimizations.get(record.scopeKey) === record) {
      promptOptimizations.delete(record.scopeKey);
    }
    // 切换设备授权后不得携带新授权凭据取消旧设备的优化请求，仅本地丢弃。
    if (wasPending && notifyServer && (!record.deviceId || record.deviceId === session?.device?.id)) {
      void api("/api/action/cancelPromptOptimize", { requestId: record.id }, randomId()).catch(() => {});
    }
  }

  function cancelPendingOptimization({ clearOptimized = false } = {}) {
    const { scopeKey } = optimizationTarget();
    if (!scopeKey) return;
    const record = promptOptimizations.get(scopeKey);
    if (!record) return;
    if (record.state === "pending") {
      cancelOptimizationRecord(record, { notifyServer: true });
    } else if (clearOptimized) {
      promptOptimizations.delete(scopeKey);
    }
  }

  function inspectOptimizationRecord(record) {
    if (!record || promptOptimizations.get(record.scopeKey) !== record || record.state !== "pending") {
      return { valid: false, notifyServer: false };
    }
    if (getPageLeaving()
        || session?.device?.id !== record.deviceId
        || (record.ownerScope && currentAuthScope() !== record.ownerScope)) {
      return { valid: false, notifyServer: false };
    }
    if (session?.capabilities?.promptOptimization !== true || session?.readOnly === true) {
      return { valid: false, notifyServer: true };
    }
    const isNewDraft = isNewDraftKey(record.draftKey);
    if (!isNewDraft && typeof threadDeleted === "function" && threadDeleted(record.draftKey)) {
      return { valid: false, notifyServer: true };
    }
    const allMatchingHosts = findOptimizationHostsForScope(record.scopeKey, { requireVisible: false });
    const visibleTrackedHosts = [];
    const hiddenMatchingHosts = [];
    for (const host of allMatchingHosts) {
      const snap = host.readSnapshot();
      const sameContent = promptOptimizationSignature(snap.text, snap.skills, snap.fileMentions, snap.inlineQuotes) === record.signature;
      if (host.isPaneVisible()) {
        if (sameContent) {
          record.syncedHosts?.add?.(host);
          if (snap.blocked) return { valid: false, notifyServer: true };
          visibleTrackedHosts.push(host);
        } else if (record.syncedHosts?.has?.(host)) {
          // 曾经与本次优化草稿同步过的可见面板内容已变，说明用户主动编辑了待优化提示词。
          return { valid: false, notifyServer: true };
        }
        // 未曾同步过本次优化草稿的另一可见面板（如主/侧同会话共存时陈旧的另一侧）不误取消当前优化。
      } else if (sameContent) {
        if (snap.blocked) return { valid: false, notifyServer: true };
        hiddenMatchingHosts.push(host);
      }
      // 后台隐藏且 DOM 陈旧的面板绝不触发取消。
    }
    if (visibleTrackedHosts.length) {
      return { valid: true, mode: "live", hosts: [...visibleTrackedHosts, ...hiddenMatchingHosts] };
    }
    // 原会话已不在任何可见面板中：先核对后台草稿或排队编辑草稿，确认未被其他入口改写/发送/删除后再安全写回；
    // 若还存在保留原未改动 DOM 的隐藏侧边面板（如切到文件标签后未销毁的侧边会话），一并静默同步其 DOM。
    if (record.queuedEditId) {
      const edit = findQueuedEditRecord(record.draftKey, record.queuedEditId);
      if (!edit || edit.state !== "editing" || edit.deviceId !== record.deviceId) {
        return { valid: false, notifyServer: true };
      }
      if (promptOptimizationSignature(edit.text || "", edit.skills || [], edit.fileMentions || [], edit.inlineQuotes || []) !== record.signature) {
        return { valid: false, notifyServer: true };
      }
      return { valid: true, mode: "queued-background", edit };
    }
    if (!isNewDraft) {
      if (typeof threadReadOnly === "function" && threadReadOnly(record.draftKey)) {
        return { valid: false, notifyServer: true };
      }
      if (typeof receiptForPayload === "function" && receiptForPayload({ threadId: record.draftKey })) {
        return { valid: false, notifyServer: true };
      }
    }
    if (typeof storedDraft !== "function" || typeof storeDraft !== "function") {
      return { valid: false, notifyServer: false };
    }
    const saved = storedDraft(record.draftKey);
    if (promptOptimizationSignature(saved.text || "", saved.skills || [], saved.fileMentions || [], saved.inlineQuotes || []) !== record.signature) {
      return { valid: false, notifyServer: true };
    }
    if (hiddenMatchingHosts.length) {
      return { valid: true, mode: "live", hosts: hiddenMatchingHosts };
    }
    return { valid: true, mode: "draft-background", saved };
  }

  function applyOptimizationResult(record, result) {
    const check = inspectOptimizationRecord(record);
    if (!check.valid) {
      if (promptOptimizations.get(record.scopeKey) === record && record.state === "pending") {
        cancelOptimizationRecord(record, { notifyServer: false });
      }
      syncOptimizationHosts(record.scopeKey);
      return false;
    }
    const nextText = normalizePromptOptimizationText(result.text);
    const tokenSuffix = result.totalTokens > 0 ? `。当前使用 ${tokenCount(result.totalTokens)} Token` : "";
    if (check.mode === "live") {
      const anyVisible = check.hosts.some(host => host.isVisible());
      let nextSig = "";
      for (const host of check.hosts) {
        nextSig = host.writeOptimizationContent(nextText, null, null, null);
      }
      record.state = "optimized";
      record.signature = nextSig || promptOptimizationSignature(nextText, record.originalSkills, record.originalFileMentions, record.originalInlineQuotes);
      record.syncedHosts = new WeakSet(check.hosts);
      prunePromptOptimizations();
      for (const host of check.hosts) {
        host.afterOptimizationApplied({ focus: host.isVisible() });
      }
      notice(anyVisible
        ? `提示词已优化，再次点击可恢复原文${tokenSuffix}`
        : `原会话提示词已优化，切回后可查看或恢复原文${tokenSuffix}`);
      return true;
    }
    if (check.mode === "queued-background") {
      const nextSkills = clampPromptOptimizationSkills(nextText, check.edit.skills || []);
      const nextFileMentions = clampPromptOptimizationFileMentions(nextText, check.edit.fileMentions || []);
      const nextInlineQuotes = clampPromptOptimizationInlineQuotes(nextText, check.edit.inlineQuotes || []);
      check.edit.text = nextText;
      check.edit.skills = nextSkills;
      check.edit.fileMentions = nextFileMentions;
      check.edit.inlineQuotes = nextInlineQuotes;
      if (typeof persistQueuedEdits === "function") persistQueuedEdits();
      if (typeof persistQueuedEditDraft === "function") {
        void persistQueuedEditDraft(check.edit).catch(() => {});
      }
      record.state = "optimized";
      record.signature = promptOptimizationSignature(nextText, nextSkills, nextFileMentions, nextInlineQuotes);
      record.syncedHosts = new WeakSet();
      prunePromptOptimizations();
      notice(`原会话排队消息提示词已优化，切回后可查看或恢复原文${tokenSuffix}`);
      return true;
    }
    const nextSkills = clampPromptOptimizationSkills(nextText, check.saved.skills || []);
    const nextFileMentions = clampPromptOptimizationFileMentions(nextText, check.saved.fileMentions || []);
    const nextInlineQuotes = clampPromptOptimizationInlineQuotes(nextText, check.saved.inlineQuotes || []);
    const nextDraft = {
      ...check.saved,
      text: nextText,
      skills: nextSkills,
      fileMentions: nextFileMentions,
      inlineQuotes: nextInlineQuotes,
      ...(check.saved.goalMode ? { goalMode: randomId() } : {})
    };
    storeDraft(record.draftKey, nextDraft);
    record.state = "optimized";
    record.signature = promptOptimizationSignature(nextText, nextSkills, nextFileMentions, nextInlineQuotes);
    record.syncedHosts = new WeakSet();
    prunePromptOptimizations();
    notice(`原会话提示词已优化，切回后可查看或恢复原文${tokenSuffix}`);
    return true;
  }

  const optimizationHost = {
    matchesScope: (scopeKey, { requireVisible = false } = {}) => !isDisposed() && !awaitingDraftRestore
      && (!requireVisible || pane.visible !== false) && optimizationScope() === scopeKey,
    readSnapshot: () => {
      const id = currentThreadId();
      const activity = id ? receiptActivityForThread(id)
        : (creatingNow() && typeof receiptActivityForPayload === "function"
          ? receiptActivityForPayload({ backend: activePaneBackend(), instanceId: activePaneInstanceId(), projectId: creationProject })
          : null);
      return {
        text: promptPlainText(prompt),
        skills: state.selectedSkills,
        fileMentions: state.selectedFileMentions || [],
        inlineQuotes: state.selectedInlineQuotes || [],
        blocked: isOptimizationBlockedReadOnly() || state.sending || !!activity?.busy || hasPendingReceipt()
      };
    },
    writeOptimizationContent: (nextText, nextSkills, nextFileMentions = null, nextInlineQuotes = null) => {
      awaitingDraftRestore = false;
      lastBoundDraftKey = currentKey() || "";
      if (Array.isArray(nextSkills)) {
        state.selectedSkills = nextSkills.map(s => ({ ...s }));
      }
      if (Array.isArray(nextFileMentions)) {
        state.selectedFileMentions = nextFileMentions.map(item => ({ ...item }));
      }
      if (Array.isArray(nextInlineQuotes)) {
        state.selectedInlineQuotes = nextInlineQuotes.map(item => ({ ...item }));
      }
      writePromptContent(prompt, nextText);
      if (typeof onInputReset === "function") onInputReset();
      rememberSessionDraft();
      return promptOptimizationSignature(promptPlainText(prompt), state.selectedSkills, state.selectedFileMentions, state.selectedInlineQuotes);
    },
    afterOptimizationApplied: ({ focus = false } = {}) => {
      updateComposer();
      // 仅当本面板为当前活动可见面板时才聚焦与设选区，绝不抢占其他面板焦点或改写其选区。
      if (focus) focusPromptEndIfAllowed(true);
    },
    isPaneVisible: () => pane.visible !== false,
    isVisible: () => pane.visible !== false
      && (typeof document === "undefined" || !document.hidden)
      && !prompt?.closest?.("[hidden],[inert]"),
    syncButton: () => { if (!isDisposed()) updateOptimizationButton(); }
  };
  const unregisterOptimizationHost = registerPromptOptimizationHost(optimizationHost);

  function updateOptimizationButton() {
    if (!optimizeBtn) return;
    // 提示词优化独立于当前会话所属实例（含 Antigravity 会话的输入区），执行时统一派发至设置中选定的 Codex 或 Claude 实例。
    optimizeBtn.hidden = false;
    const supported = session?.capabilities?.promptOptimization === true;
    const target = optimizationTarget();
    let record = target.scopeKey ? promptOptimizations.get(target.scopeKey) || null : null;
    if (record && (record.deviceId !== session?.device?.id
        || (record.ownerScope && currentAuthScope() !== record.ownerScope))) {
      // 切换设备授权后不得携带新授权凭据取消旧设备的优化请求，仅本地丢弃。
      cancelOptimizationRecord(record, { notifyServer: false });
      record = null;
    }
    const id = currentThreadId();
    const activity = id ? receiptActivityForThread(id)
      : (creatingNow() && typeof receiptActivityForPayload === "function"
        ? receiptActivityForPayload({ backend: activePaneBackend(), instanceId: activePaneInstanceId(), projectId: creationProject })
        : null);
    if (record && pane.visible === false) {
      // 后台隐藏的侧边标签可能保留未同步的陈旧 DOM，不得触发签名比对误取消主面板的优化任务。
      record = null;
    } else if (record && !awaitingDraftRestore) {
      const sig = promptOptimizationSignature(promptPlainText(prompt), state.selectedSkills, state.selectedFileMentions, state.selectedInlineQuotes);
      if (record.signature === sig) {
        record.syncedHosts?.add?.(optimizationHost);
        if (record.state === "pending") {
          const blocked = !supported || session?.readOnly === true || isOptimizationBlockedReadOnly()
            || state.sending || !!activity?.busy || hasPendingReceipt();
          if (blocked) {
            cancelOptimizationRecord(record, { notifyServer: true });
            record = null;
          }
        }
      } else if (record.syncedHosts?.has?.(optimizationHost)) {
        if (record.state === "optimized") {
          promptOptimizations.delete(record.scopeKey);
          record = null;
        } else if (record.state === "pending") {
          cancelOptimizationRecord(record, { notifyServer: true });
          record = null;
        }
      } else {
        // 同会话共存但尚未与该记录同步过的另一面板，仅本地按 idle 展示，不误取消或清除对方面板的优化记录。
        record = null;
      }
    }
    const loading = record?.state === "pending";
    const done = record?.state === "optimized";
    optimizeBtn.dataset.state = loading ? "loading" : done ? "optimized" : "idle";
    optimizeBtn.setAttribute("aria-busy", String(loading));
    optimizeBtn.disabled = !supported || isReadOnly() || prompt.disabled || state.sending || state.stopping
      || !!activity?.busy || !!activity?.stopping || hasPendingReceipt();
    const label = loading ? "取消提示词优化" : done ? "恢复原提示词" : "优化提示词";
    optimizeBtn.setAttribute("aria-label", label);
    optimizeBtn.title = supported
      ? `${label}${session?.capabilities?.promptOptimizationSettings === true
        && !isAndroidContainer() && !matchMedia("(max-width: 760px)").matches ? "（右键设置）" : ""}`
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
    if (session?.capabilities?.promptOptimization !== true || isReadOnly() || optimizeBtn.disabled) return;
    awaitingDraftRestore = false;
    lastBoundDraftKey = currentKey() || "";
    const target = optimizationTarget();
    if (!target.scopeKey) return;
    const existing = promptOptimizations.get(target.scopeKey) || null;
    const currentSig = promptOptimizationSignature(promptPlainText(prompt), state.selectedSkills, state.selectedFileMentions, state.selectedInlineQuotes);
    if (existing?.state === "pending") {
      const isSynced = existing.signature === currentSig || existing.syncedHosts?.has?.(optimizationHost);
      cancelOptimizationRecord(existing, { notifyServer: true });
      syncOptimizationHosts(target.scopeKey);
      if (isSynced) return;
    }
    if (existing?.state === "optimized") {
      if (existing.signature === currentSig) {
        const prev = existing;
        promptOptimizations.delete(target.scopeKey);
        const matchingHosts = findOptimizationHostsForScope(target.scopeKey, { requireVisible: false })
          .filter(host => {
            const snap = host.readSnapshot();
            return promptOptimizationSignature(snap.text, snap.skills, snap.fileMentions, snap.inlineQuotes) === prev.signature;
          });
        if (matchingHosts.length) {
          for (const host of matchingHosts) {
            host.writeOptimizationContent(prev.originalText, prev.originalSkills, prev.originalFileMentions || [], prev.originalInlineQuotes || []);
          }
          for (const host of matchingHosts) {
            host.afterOptimizationApplied({ focus: host === optimizationHost });
          }
        } else {
          state.selectedSkills = prev.originalSkills.map(s => ({ ...s }));
          state.selectedFileMentions = (prev.originalFileMentions || []).map(item => ({ ...item }));
          state.selectedInlineQuotes = (prev.originalInlineQuotes || []).map(item => ({ ...item }));
          writePromptContent(prompt, prev.originalText);
          if (typeof onInputReset === "function") onInputReset();
          rememberSessionDraft();
          updateComposer();
          focusPromptEndIfAllowed(true);
        }
        return;
      }
      if (existing.syncedHosts?.has?.(optimizationHost)) {
        promptOptimizations.delete(target.scopeKey);
      }
    }
    const text = promptPlainText(prompt);
    if (!text.trim()) { notice("请先输入需要优化的提示词"); return; }
    if (Array.from(text).length > 100000) { notice("提示词过长，无法优化", true); return; }
    // 发起优化前先落盘当前草稿，保证立刻切走会话时后台草稿已包含与本次优化签名一致的原文。
    rememberSessionDraft();
    const requestId = randomId();
    const normalizedOriginal = normalizePromptOptimizationText(text);
    const origSkills = state.selectedSkills.map(s => ({ ...s }));
    const origFileMentions = (state.selectedFileMentions || []).map(item => ({ ...item }));
    const origInlineQuotes = (state.selectedInlineQuotes || []).map(item => ({ ...item }));
    const record = {
      id: requestId,
      scopeKey: target.scopeKey,
      ownerScope: target.ownerScope,
      deviceId: session?.device?.id,
      draftKey: target.draftKey,
      queuedEditId: target.queuedEditId,
      originalText: normalizedOriginal,
      originalSkills: origSkills,
      originalFileMentions: origFileMentions,
      originalInlineQuotes: origInlineQuotes,
      state: "pending",
      signature: promptOptimizationSignature(normalizedOriginal, origSkills, origFileMentions, origInlineQuotes),
      syncedHosts: new WeakSet([optimizationHost]),
      cancel: options => cancelOptimizationRecord(record, options)
    };
    promptOptimizations.set(target.scopeKey, record);
    syncOptimizationHosts(target.scopeKey);
    const isStillActive = () => {
      const check = inspectOptimizationRecord(record);
      if (!check.valid) {
        if (promptOptimizations.get(record.scopeKey) === record && record.state === "pending") {
          cancelOptimizationRecord(record, { notifyServer: check.notifyServer });
          syncOptimizationHosts(record.scopeKey);
        }
        return false;
      }
      return true;
    };
    if (!isStillActive()) return;
    try {
      const recentContext = recentOptimizationContext();
      let receipt = await api("/api/action/optimizePrompt", {
        input: text,
        ...(recentContext ? { recentContext } : {})
      }, requestId);
      while (receipt?.state === "pending" && isStillActive()) {
        await new Promise(resolve => setTimeout(resolve, 750));
        if (isStillActive()) receipt = await api(`/api/receipts/${requestId}`);
      }
      if (!isStillActive()) return;
      if (receipt?.state !== "completed") {
        // 用户要求：首次未手动选择模型时直接打开设置弹窗让用户选择实例与模型，不改动当前输入草稿。
        if (receipt?.result?.errorCode === "model_required") {
          record.state = "idle";
          if (promptOptimizations.get(record.scopeKey) === record) {
            promptOptimizations.delete(record.scopeKey);
          }
          syncOptimizationHosts(record.scopeKey);
          if (canOpenPromptOptimizationSettingsNow()) {
            void loadDeferredModule(
              "prompt-optimization",
              retry => (retry ? import(`./prompt-optimization.js?retry=${retry}`) : import("./prompt-optimization.js")),
              { preloadDeps: ["/features/composer/prompt-optimization.js"] }
            )
              .then(mod => mod.openPromptOptimizationSettings({
                initialStatus: "请先选择提示词优化的会话实例和模型，保存后即可使用。"
              }))
              .catch(error => notice(error?.message || "提示词优化设置模块加载失败，请稍后重试。", true));
          } else {
            notice(receipt?.result?.message || "请先在 PC 端打开提示词优化设置选择会话实例和模型", true);
          }
          return;
        }
        throw new Error(receipt?.result?.message || "未能确认提示词优化请求，原输入未改动");
      }
      let result = receipt.result;
      while (result?.state === "pending" && isStillActive()) {
        await new Promise(resolve => setTimeout(resolve, 750));
        if (isStillActive()) result = await api("/api/read/promptOptimization", { requestId });
      }
      if (!isStillActive()) return;
      if (result?.state === "cancelled") {
        record.state = "cancelled";
        if (promptOptimizations.get(record.scopeKey) === record) {
          promptOptimizations.delete(record.scopeKey);
        }
        syncOptimizationHosts(record.scopeKey);
        return;
      }
      const rewritten = typeof result?.text === "string" ? result.text.trim() : "";
      if (result?.state !== "completed" || !rewritten) {
        throw new Error(result?.message || "提示词优化失败，原输入未改动");
      }
      applyOptimizationResult(record, result);
    } catch (error) {
      const check = inspectOptimizationRecord(record);
      if (promptOptimizations.get(record.scopeKey) === record) {
        cancelOptimizationRecord(record, { notifyServer: check.valid || check.notifyServer });
      }
      if (check.valid) {
        const msg = error?.message || "提示词优化失败，原输入未改动";
        const isForeground = check.mode === "live" && check.hosts.some(host => host.isVisible());
        notice(isForeground ? msg : `原会话提示词优化失败：${msg}`, true);
      }
    } finally {
      if (promptOptimizations.get(record.scopeKey) === record && record.state === "pending") {
        promptOptimizations.delete(record.scopeKey);
      }
      syncOptimizationHosts(record.scopeKey);
    }
  }

  optimizeBtn.onclick = () => void activateOptimization();
  optimizeBtn.oncontextmenu = event => {
    event.preventDefault();
    // 触摸长按不触发 PC 右键设置，避免手机横屏时因视口变宽而改变原交互。
    if (event.pointerType !== "touch") {
      void loadDeferredModule(
        "prompt-optimization",
        retry => (retry ? import(`./prompt-optimization.js?retry=${retry}`) : import("./prompt-optimization.js")),
        { preloadDeps: ["/features/composer/prompt-optimization.js"] }
      )
        .then(mod => mod.openPromptOptimizationSettings())
        .catch(error => notice(error?.message || "提示词优化设置模块加载失败，请稍后重试。", true));
    }
  };
  optimizeBtn.onpointerdown = event => {
    if (event.isPrimary && event.button === 0 && document.activeElement === prompt) event.preventDefault();
  };

  // ---- Fast 模式（复用 composer-rules.js 单一权威判定，统一覆盖已有会话与新建草稿）----
  function computeFastState() {
    const creating = creatingNow();
    const id = currentThreadId();
    const t = activeThread();
    const backend = activePaneBackend();
    const modelId = effectiveModelId();
    if (session?.capabilities?.fastMode !== true
        || session?.capabilities?.serviceFastMode !== true
        || backend !== "codex" || (!creating && !id) || !modelId) {
      return { visible: false, supported: false, canDisable: false, enabled: false, busy: false, writing: false, reason: "" };
    }
    const instanceId = activePaneInstanceId();
    const fastCatalog = typeof readModelCatalogForInstance === "function"
      ? readModelCatalogForInstance(instanceId)
      : { models, defaults: modelDefaults, loadedAt: modelsLoadedAt, error: modelLoadError };
    const fastDefaults = fastCatalog.defaults || modelDefaults;
    const fastModels = Array.isArray(fastCatalog.models) ? fastCatalog.models : models;
    const fastOwner = JSON.stringify([currentScope(), instanceId, getNativeConnectionVersion()]);
    const directoryReady = fastDefaults.fastModeOwner === fastOwner && catalogUsable({ loadedAt: fastCatalog.loadedAt });
    const availability = directoryReady ? fastDefaults.fastModeAvailability : null;
    // 用户要求选择不支持 Fast 的模型时隐藏按钮；沿用实际请求模型及目录能力判断，切回支持模型后恢复原偏好。
    const modelSupported = isFastModelSupported(modelId, {
      fastModelAliases: fastDefaults.fastModelAliases,
      modelsList: fastModels,
      lookupModel: value => modelForId(value, { backend, modelsList: fastModels })
    });
    const display = !creating && id && !capabilities.fixedThread ? currentThreadDisplay() : null;
    const preference = creating
      ? selectedDraftFast
      : (t?.id === id && typeof t.fastMode === "boolean"
        ? t.fastMode
        : (display?.id === id && typeof display.fastMode === "boolean" ? display.fastMode : undefined));
    const policy = evaluateFastModePolicy({
      modelSupported,
      directoryReady,
      availability,
      preference,
      serviceFastMode: session.capabilities.serviceFastMode === true,
      modelLoadError: fastCatalog.error ?? modelLoadError
    });
    const prefKey = !creating && id ? JSON.stringify([fastOwner, id]) : "";
    // 仅按当前会话 prefKey 判定保存中，避免会话 A 的 Fast 写入阻塞切到会话 B 后的按钮与发送。
    const writingNow = Boolean(prefKey && remoteFastWrites.has(prefKey));
    const loadingNow = !writingNow && (!directoryReady || (policy.modelSupported && (availability?.available === null || (availability?.available === true && !policy.preferenceKnown))));
    return {
      visible: policy.modelSupported,
      supported: policy.supported,
      canDisable: policy.canDisable,
      enabled: policy.enabled,
      busy: writingNow || loadingNow,
      writing: writingNow,
      reason: writingNow ? "正在保存 Fast 设置…" : policy.reason,
      fastOwner,
      prefKey
    };
  }

  function updateFastButton() {
    const fastState = computeFastState();
    if (!capabilities.fixedThread) setRemoteFastState(fastState);
    fastBtn.hidden = !fastState.visible;
    const id = currentThreadId();
    const instanceId = activePaneInstanceId();
    if (!fastState.visible) {
      fastBtn.disabled = true;
      fastBtn.setAttribute("aria-pressed", "false");
      fastBtn.setAttribute("aria-busy", "false");
      fastBtn.title = fastState.reason || "";
      if (typeof composerTooltips !== "undefined") composerTooltips?.update?.(fastBtn, fastBtn.title);
      return fastState;
    }
    const pressed = fastState.enabled === true;
    fastBtn.setAttribute("aria-pressed", String(pressed));
    fastBtn.setAttribute("aria-busy", String(fastState.busy));
    const activity = id ? receiptActivityForThread(id)
      : (creatingNow() && typeof receiptActivityForPayload === "function"
        ? receiptActivityForPayload({ backend: activePaneBackend(), instanceId, projectId: creationProject })
        : null);
    const paneOnline = typeof pane !== "undefined" && !pane.primaryMain && typeof backendConnected === "function" && typeof activePaneBackend === "function"
      ? backendConnected(activePaneBackend()) : getConnected();
    // 用户要求编辑消息或队列草稿时也可选择 Fast；只锁实际保存、提交待确认及不可写状态，不以编辑标记禁用。
    fastBtn.disabled = (!fastState.supported && !fastState.canDisable) || fastState.busy
      || !paneOnline || !sessionInstanceEnabled(instanceId) || isReadOnly()
      || (id ? threadDeletionLocked(id) : false)
      || state.sending || state.stopping || !!activity?.busy || !!activity?.stopping || hasPendingReceipt();
    const label = pressed || fastState.canDisable ? "关闭本会话 Fast" : "开启本会话 Fast";
    fastBtn.setAttribute("aria-label", label);
    // 用户要求 Fast 保持现有即时切换流程，不得套用模型/思考深度等待任务结束的规则；这里只展示会话开关状态。
    fastBtn.title = fastState.writing ? "正在保存 Fast 设置…"
      : fastState.supported
        ? (pressed ? "本会话 Fast 已开启，点击关闭" : "本会话 Fast 已关闭，点击开启")
      : fastState.canDisable
        ? `${fastState.reason ? `${fastState.reason}；` : ""}点击关闭本会话 Fast`
      : (fastState.reason || label);
    if (typeof composerTooltips !== "undefined") composerTooltips?.update?.(fastBtn, fastBtn.title);
    return fastState;
  }

  async function toggleFast() {
    const fastState = computeFastState();
    const curId = currentThreadId();
    const activity = curId ? receiptActivityForThread(curId)
      : (creatingNow() && typeof receiptActivityForPayload === "function"
        ? receiptActivityForPayload({ backend: activePaneBackend(), instanceId: activePaneInstanceId(), projectId: creationProject })
        : null);
    const paneOnline = typeof pane !== "undefined" && !pane.primaryMain && typeof backendConnected === "function" && typeof activePaneBackend === "function"
      ? backendConnected(activePaneBackend()) : getConnected();
    if (!fastState.visible || fastBtn.hidden || fastBtn.disabled || fastState.writing || isReadOnly()
        || !paneOnline || state.sending || state.stopping || activity?.busy || activity?.stopping
        || hasPendingReceipt()) return;
    if (creatingNow()) {
      if (!fastState.supported && !fastState.canDisable) return;
      setSelectedDraftFast(!selectedDraftFast);
      updateComposer();
      return;
    }
    const id = currentThreadId();
    const model = effectiveModelId();
    if (!id || !model) return;
    const nextEnabled = !(fastState.enabled || fastState.canDisable);
    if (nextEnabled ? !fastState.supported : (!fastState.supported && !fastState.canDisable)) return;
    const instanceId = activePaneInstanceId();
    const startScope = currentScope();
    const startConnectionVersion = getNativeConnectionVersion();
    const prefKey = fastState.prefKey;
    if (prefKey && remoteFastWrites.has(prefKey)) return;
    const op = { key: prefKey, threadId: id };
    if (prefKey) remoteFastWrites.set(prefKey, op);
    setRemoteFastWriting(op);
    updateComposer();
    try {
      const result = await mutate("setFast", {
        ...(capabilities.allowCreating ? modelContext() : { backend: activePaneBackend(), ...(instanceId ? { instanceId } : {}) }),
        threadId: id,
        model,
        enabled: nextEnabled
      });
      const sameOwner = isScopeValid() && currentScope() === startScope
        && getNativeConnectionVersion() === startConnectionVersion && activePaneInstanceId() === instanceId;
      if (!sameOwner) return;
      if (result?.threadId !== id || result?.model !== model || result?.supported !== true || result?.enabled !== nextEnabled) {
        throw new Error("Fast 设置尚未确认，请重新读取会话");
      }
      rememberRemoteFastPreference(id, nextEnabled);
    } catch (error) {
      const sameOwner = isScopeValid() && currentScope() === startScope
        && getNativeConnectionVersion() === startConnectionVersion && activePaneInstanceId() === instanceId;
      if (sameOwner) {
        notice(error?.message || "Fast 设置保存失败", true);
        const reloadOpts = capabilities.fixedThread
          ? { context: { backend: activePaneBackend(), instanceId: activePaneInstanceId(), threadId: id || undefined } }
          : undefined;
        void loadModels(true, reloadOpts).catch(() => {});
        if (currentThreadId() === id) void pane.reloadThread().catch(() => {});
      }
    } finally {
      if (prefKey && remoteFastWrites.get(prefKey) === op) remoteFastWrites.delete(prefKey);
      if (remoteFastWriting === op) setRemoteFastWriting(null);
      if (!isDisposed()) updateComposer();
    }
  }
  fastBtn.onclick = () => void toggleFast();

  // ---- 上下文压缩与外部占用恢复 ----
  async function runSessionCompaction() {
    const id = currentThreadId();
    const t = activeThread();
    const backend = activePaneBackend();
    const activity = id ? receiptActivityForThread(id) : null;
    const paneOnline = typeof pane !== "undefined" && !pane.primaryMain && typeof backendConnected === "function"
      ? backendConnected(backend) : getConnected();
    if (!id || !t || creatingNow() || isReadOnly() || !paneOnline
        || state.sending || state.stopping || activity?.busy || activity?.stopping
        || hasPendingReceipt() || compactionLocked(id) || state.compactingSubmit) return;
    const runningCompactAllowed = backend === "claude" ? claudeNativeQueue(t, backend)
      : backend === "antigravity" ? t?.capabilities?.compact !== false
      : false;
    if (pane.isActiveThread() && !runningCompactAllowed) return;
    const choiceVersion = state.modelChoiceVersion;
    const choiceModel = state.selectedModel;
    const choiceEffort = state.selectedEffort;
    const cachedDisplay = !capabilities.fixedThread ? currentThreadDisplay() : null;
    const display = t && cachedDisplay && (!cachedDisplay.id || cachedDisplay.id === t.id)
      ? {
          ...cachedDisplay,
          ...t,
          model: t.model || cachedDisplay.model,
          reasoningEffort: t.reasoningEffort || cachedDisplay.reasoningEffort
        }
      : (t?.model || t?.reasoningEffort ? t : (cachedDisplay || t));
    const choice = compactionModelChoice({
      backend,
      display,
      selectedModel: choiceModel,
      selectedEffort: choiceEffort
    });
    const startEpoch = pane.bindingEpoch;
    state.compactingSubmit = true;
    updateComposer();
    try {
      await compactContextForThread(id, t, {
        choice,
        onAccepted: receipt => {
          if (currentThreadId() !== id || state.modelChoiceVersion !== choiceVersion) return;
          if (choice) {
            if (receipt?.result?.deliveryState !== "queued" && backend === "antigravity" && pane.state.thread?.id === id) {
              const nextModel = typeof receipt?.result?.model === "string" && receipt.result.model
                ? receipt.result.model : (choice.model || pane.state.thread.model);
              const nextEffort = typeof receipt?.result?.reasoningEffort === "string"
                ? receipt.result.reasoningEffort : (choice.reasoningEffort || pane.state.thread.reasoningEffort);
              pane.patchThread?.({
                ...(nextModel ? { model: nextModel } : {}),
                ...(nextEffort !== undefined ? { reasoningEffort: nextEffort } : {})
              }, { threadId: id, broadcast: false });
              if (!capabilities.fixedThread) rememberThreadDisplay(pane.state.thread);
            }
            if (state.selectedModel === choiceModel) state.selectedModel = "";
            if (state.selectedEffort === choiceEffort) state.selectedEffort = "";
          }
        }
      });
    } catch (error) {
      if (isScopeValid()) notice(error?.message || "上下文压缩失败", true);
    } finally {
      if (pane.bindingEpoch === startEpoch) state.compactingSubmit = false;
      if (!isDisposed()) updateComposer();
    }
  }

  function syncOwnershipButtons() {
    const t = activeThread();
    const working = !!ownershipOp;
    const releasing = working && ownershipOp.action === "release";
    const paneOnline = typeof pane !== "undefined" && !pane.primaryMain && typeof backendConnected === "function" && typeof activePaneBackend === "function"
      ? backendConnected(activePaneBackend()) : getConnected();
    if (ownershipRetryBtn) {
      ownershipRetryBtn.disabled = !paneOnline || working;
      ownershipRetryBtn.textContent = working && !releasing ? "重试中…" : "重试";
      ownershipRetryBtn.setAttribute("aria-busy", String(working && !releasing));
    }
    if (ownershipReleaseBtn) {
      ownershipReleaseBtn.hidden = !t || !isThreadReleasableElsewhere(t, session);
      ownershipReleaseBtn.disabled = !paneOnline || working;
      ownershipReleaseBtn.textContent = releasing ? "关闭中…" : "关闭其他占用";
      ownershipReleaseBtn.setAttribute("aria-busy", String(releasing));
    }
  }

  async function retryOwnership() {
    const paneOnline = typeof pane !== "undefined" && !pane.primaryMain && typeof backendConnected === "function" && typeof activePaneBackend === "function"
      ? backendConnected(activePaneBackend()) : getConnected();
    if (ownershipOp || !isScopeValid() || !paneOnline) return;
    const startId = currentThreadId();
    const startToken = pane.bindingToken;
    const startEpoch = pane.bindingEpoch;
    const startScope = currentScope();
    const startConnectionVersion = getNativeConnectionVersion();
    const sameTarget = () => isScopeValid() && currentThreadId() === startId
      && pane.bindingToken === startToken && pane.bindingEpoch === startEpoch
      && currentScope() === startScope && getNativeConnectionVersion() === startConnectionVersion;
    const op = { action: "retry", id: startId };
    ownershipOp = op;
    syncOwnershipButtons();
    try {
      // 用户要求这里只重新核对占用；不恢复其他客户端的会话、不创建分支，也不重发草稿或排队消息。
      await pane.reloadThread();
      if (sameTarget() && !isThreadOwnedElsewhere(activeThread()) && !isReadOnly()) {
        focusPromptEndIfAllowed(false);
      }
    } catch (error) {
      if (sameTarget()) notice(`检查会话占用失败：${error?.message || "未知错误"}`, true);
    } finally {
      if (ownershipOp === op) ownershipOp = null;
      if (!isDisposed()) {
        syncOwnershipButtons();
        updateComposer();
      }
    }
  }

  async function releaseOwnership() {
    const id = currentThreadId();
    const t = activeThread();
    const paneOnline = typeof pane !== "undefined" && !pane.primaryMain && typeof backendConnected === "function" && typeof activePaneBackend === "function"
      ? backendConnected(activePaneBackend()) : getConnected();
    if (!id || ownershipOp || !isScopeValid() || !paneOnline || !isThreadReleasableElsewhere(t, session)) return;
    const startToken = pane.bindingToken;
    const startEpoch = pane.bindingEpoch;
    const startScope = currentScope();
    const startConnectionVersion = getNativeConnectionVersion();
    const sameTarget = () => isScopeValid() && currentThreadId() === id
      && pane.bindingToken === startToken && pane.bindingEpoch === startEpoch
      && currentScope() === startScope && getNativeConnectionVersion() === startConnectionVersion;
    const holders = (t.externalHolders || []).map(externalHolderLabelFor);
    const scopeText = holders.length ? ` ${holders.length} 个进程：${holders.join("、")}` : "其他进程";
    // 用户要求关闭其他占用前必须确认：它会结束别的应用的进程，弹窗写明影响范围；Elves 自己的会话进程不受影响。
    if (!await confirmAction(
      "关闭其他占用",
      `将结束正在使用这个会话的${scopeText}。它们正在执行的任务会被中断，未保存的内容可能丢失；Elves 自己的会话进程不受影响。结束后可在这里继续使用该会话。`,
      "关闭其他占用",
      true
    )) return;
    // 弹窗期间会话、授权或连接可能已变化；确认后重新核对，不能把旧确认用于另一个会话。
    if (ownershipOp || !sameTarget() || !isThreadReleasableElsewhere(activeThread(), session)) return;
    const op = { action: "release", id };
    ownershipOp = op;
    syncOwnershipButtons();
    try {
      const requestId = randomId();
      const receipt = validateRemoteReceipt(
        await api("/api/action/releaseExternalHolders", { threadId: id }, requestId),
        requestId
      );
      if (receipt.state === "failed") {
        throw Object.assign(new Error(receipt.result?.message || "无法关闭其他占用"), { code: receipt.result?.code || 422 });
      }
      if (receipt.state !== "completed") {
        throw new Error("未能确认关闭结果，请点“重试”核对当前占用");
      }
      try {
        await pane.reloadThread();
      } catch (reloadError) {
        if (sameTarget()) {
          notice(`已关闭其他占用，但重新读取会话失败：${reloadError?.message || "未知错误"}，请点“重试”核对。`, true);
        }
        return;
      }
      if (sameTarget()) {
        if (isThreadOwnedElsewhere(activeThread())) {
          notice("已结束其他进程，但这个会话仍被占用，请点“重试”再核对。", true);
        } else {
          notice("已关闭其他占用，可以继续使用这个会话。");
          focusPromptEndIfAllowed(false);
        }
      }
    } catch (error) {
      if (sameTarget()) {
        notice(`关闭其他占用失败：${error?.message || "未知错误"}`, true);
        void pane.reloadThread().catch(() => {});
      }
    } finally {
      if (ownershipOp === op) ownershipOp = null;
      if (!isDisposed()) {
        syncOwnershipButtons();
        updateComposer();
      }
    }
  }

  // ---- 统一发送与停止（主会话已有/新建 + 侧边会话共用单一内核）----
  async function sendSessionMessage() {
    const wasCreating = creatingNow();
    const id = wasCreating ? "" : currentThreadId();
    const t = wasCreating ? null : activeThread();
    const backend = activePaneBackend();
    const instanceId = activePaneInstanceId();
    // 用户要求未启用类型不可发起新输入；打开旧深链仍可查看历史，不会因此停止原生正在执行的任务。
    if (!(typeof actionGuards.resolveInstanceEnabledFlag === "function"
      ? actionGuards.resolveInstanceEnabledFlag(instanceId, sessionInstanceEnabled)
      : (!instanceId || sessionInstanceEnabled(instanceId) !== false))) return;
    if (!wasCreating && (threadDeletionLocked(id) || threadDeleted(id))) return;
    if (isFastWritingNow()) { notice("正在保存 Fast 设置，请稍后再发送"); return; }
    if (permissionsBtn?.dataset?.saving === "true") { notice("正在保存权限，请稍后发送"); return; }
    const readActiveQueuedEdit = () => (capabilities.queuedEdit === true
      ? (typeof getPaneEditingQueuedMessage === "function" ? getPaneEditingQueuedMessage(pane) : editingQueuedMessage)
      : null);
    if (capabilities.allowEdit === true && editingMessage) return;
    const activity = id ? receiptActivityForThread(id)
      : (wasCreating && typeof receiptActivityForPayload === "function"
        ? receiptActivityForPayload({ backend, instanceId, projectId: creationProject })
        : null);
    const isOnlineNow = () => (typeof pane !== "undefined" && !pane.primaryMain && typeof backendConnected === "function" && typeof activePaneBackend === "function"
      ? backendConnected(activePaneBackend()) : getConnected());
    const notifyPreSendBlock = guard => {
      const codes = actionGuards.ACTION_GUARD_CODES || null;
      if (guard.code === (codes?.PENDING_RECEIPT || "pending_receipt")) {
        notice("上次操作结果尚未确认，请先核对回执后再发送。", true);
      } else if (guard.code === (codes?.ATTACHMENTS_LOADING || "attachments_loading")) {
        notice("附件正在读取，请稍候再发送");
      } else if (guard.code === (codes?.FAST_SAVING || "fast_saving")) {
        notice("正在保存 Fast 设置，请稍后再发送");
      } else if (guard.code === (codes?.PERMISSIONS_SAVING || "permissions_saving")) {
        notice("正在保存权限，请稍后发送");
      } else if (guard.code === (codes?.QUOTA_LIMITED || "quota_limited")) {
        notice(guard.reason || "当前额度受限，暂无法立即发送", true);
      }
    };
    const activeQueuedEdit = readActiveQueuedEdit();
    if (activeQueuedEdit) {
      // 队列编辑提交同样必须通过连接、只读、实例启用、删除锁定与加载/忙态门禁，严禁无条件短路跳过环境校验。
      const queuedEditGuard = typeof actionGuards.canSendMessage === "function" && typeof buildComposerGuardSnapshot === "function"
        ? actionGuards.canSendMessage(buildComposerGuardSnapshot({
            creating: wasCreating,
            hasDraft: true,
            editingQueued: false,
            goalMode: false,
            scheduling: false,
            scheduledAtMs: null,
            quotaLimited: false,
            running: false,
            compacting: false
          }))
        : null;
      if (queuedEditGuard) {
        if (!queuedEditGuard.allowed) {
          notifyPreSendBlock(queuedEditGuard);
          return;
        }
      } else {
        if ((!wasCreating && !t) || isReadOnly() || state.sending || state.stopping
            || activity?.busy || activity?.stopping || !isOnlineNow()
            || activeQueuedEdit?.state === "starting" || activeQueuedEdit?.hydrating) return;
        if (hasPendingReceipt()) {
          notice("上次操作结果尚未确认，请先核对回执后再发送。", true);
          return;
        }
        if (attachments.isLoading()) { notice("附件正在读取，请稍候再发送"); return; }
      }
      const startEpoch = pane.bindingEpoch;
      const startThreadId = id;
      const cleared = await submitQueuedMessageEdit(pane);
      // 仅当本次提交确已成功清空编辑态且仍停留在同一会话绑定周期时，才恢复审批/问答展开，杜绝在途切会话跨会话误伤
      if (cleared === true && !isDisposed()
          && pane.bindingEpoch === startEpoch && currentThreadId() === startThreadId
          && !readActiveQueuedEdit()) {
        onSubmittedCleared?.();
      }
      return;
    }
    // 保留真实 thread?.quotaLimited 与当前定时态 scheduling（仅将具体时间窗留到下方 scheduleGuard 精确提示），
    // 确保额度受限时立即发送被拦截、而定时发送继续放行至时间窗口校验。
    const preSendGuard = typeof actionGuards.canSendMessage === "function" && typeof buildComposerGuardSnapshot === "function"
      ? actionGuards.canSendMessage(buildComposerGuardSnapshot({
          creating: wasCreating,
          hasDraft: true,
          goalMode: false,
          scheduledAtMs: null,
          running: false,
          compacting: false
        }))
      : null;
    if (preSendGuard) {
      if (!preSendGuard.allowed) {
        notifyPreSendBlock(preSendGuard);
        return;
      }
    } else {
      if ((!wasCreating && !t) || isReadOnly() || state.sending || state.stopping
          || activity?.busy || activity?.stopping || !isOnlineNow()) return;
      if (hasPendingReceipt()) {
        notice("上次操作结果尚未确认，请先核对回执后再发送。", true);
        return;
      }
      if (attachments.isLoading()) { notice("附件正在读取，请稍候再发送"); return; }
    }

    const timingNow = () => globalThis.performance?.now?.() ?? Date.now();
    // 用户要求按阶段统计不同实例发送耗时：从点击发送入口开始计时，仅采集结构化耗时与元数据，不记录正文。
    const timing = typeof beginSendTiming === "function"
      ? beginSendTiming({ backend, instanceId: instanceId || "", threadId: wasCreating ? "" : id || "",
        isCurrent: () => currentAuthorization(), viewRoot: pane.root })
      : null;
    const precheckStartedAt = timingNow();

    const startEpoch = pane.bindingEpoch;
    const startScope = currentScope();
    const startGeneration = recoveryGeneration;
    const currentAuthorization = () => !isDisposed() && isScopeValid()
      && currentScope() === startScope && recoveryGeneration === startGeneration;

    // 新建页异步默认设置预读（仅 capabilities.allowCreating && creating）
    const nativeCodexDefaults = wasCreating && backend === "codex" && session?.capabilities?.codexSessionDefaults === true;
    if (nativeCodexDefaults) {
      const key = codexCreationDefaultsKey();
      try {
        // 用户要求新建沿用有效的模型和深度；目录未就绪时不能把已记住的模型误判为失效。
        const [defaults] = await Promise.all([loadCodexCreationDefaults(true), loadModels()]);
        if (!defaults) return;
      } catch (error) {
        if (codexCreationDefaultsKey() === key && !codexCreationDefaultsState?.error) {
          notice(`无法确认新会话模型：${error?.message || "未知错误"}`, true);
        }
        return;
      }
      const postDefaultsActivity = creatingNow() && typeof receiptActivityForPayload === "function"
        ? receiptActivityForPayload({ backend: activePaneBackend(), instanceId: activePaneInstanceId(), projectId: creationProject })
        : null;
      if (!currentAuthorization() || codexCreationDefaultsKey() !== key || pane.bindingEpoch !== startEpoch
          || state.sending || state.stopping || postDefaultsActivity?.busy || postDefaultsActivity?.stopping
          || hasPendingReceipt() || !isOnlineNow()) return;
    }
    const isolatedNewChat = wasCreating && (backend === "claude" || backend === "antigravity");
    const instancePreferences = isolatedNewChat ? rememberedNewChatSettings() : null;
    if (instancePreferences && (instancePreferences.model || instancePreferences.reasoningEffort || instancePreferences.permissionMode)) {
      const prefScope = newChatPreferenceScope(), project = creationProject,
        connection = getNativeConnectionVersion(), settingsVer = modelSettingsVersion,
        instanceSettingsVer = typeof getModelSettingsVersion === "function" ? getModelSettingsVersion(instanceId) : 0,
        targetAntigravity = backend === "antigravity";
      const needsModels = Boolean(instancePreferences.model || instancePreferences.reasoningEffort);
      const current = () => currentAuthorization() && creatingNow()
        && (targetAntigravity ? activePaneBackend() === "antigravity" : activePaneBackend() === "claude")
        && newChatPreferenceScope() === prefScope && creationProject === project
        && pane.bindingEpoch === startEpoch && getNativeConnectionVersion() === connection
        && modelSettingsVersion === settingsVer
        && (typeof getModelSettingsVersion !== "function" || getModelSettingsVersion(instanceId) === instanceSettingsVer);
      let loadedModels;
      try {
        // 用户要求新建会话恢复三项记忆；模型目录及权限能力读取完成后再构造请求，不能把加载中误判为已失效。
        // 用户要求（OPT-001）：已有可用模型目录（含超过 55 分钟但在 7 天回退期内的快照）时直接复用并后台静默刷新，发送不等待网络刷新。
        [loadedModels] = await Promise.all([
          needsModels
            ? loadModels(false, { includeAvailable: true, allowStaleCache: true })
            : null,
          instancePreferences.permissionMode && session?.capabilities?.sessionPermissions === true ? loadInstancePermissionCatalog(instanceId) : null
        ]);
      } catch (error) {
        if (current()) notice(`无法确认 ${targetAntigravity ? "Antigravity" : "Claude"} 新会话设置：${error?.message || "未知错误"}`, true);
        return;
      }
      const postIsolatedActivity = creatingNow() && typeof receiptActivityForPayload === "function"
        ? receiptActivityForPayload({ backend: activePaneBackend(), instanceId: activePaneInstanceId(), projectId: creationProject })
        : null;
      if (!current() || state.sending || state.stopping || postIsolatedActivity?.busy || postIsolatedActivity?.stopping
          || hasPendingReceipt() || !isOnlineNow()) return;
      if (needsModels && Array.isArray(loadedModels) && !loadedModels.length && !(typeof modelsLoadedAt === "number" && modelsLoadedAt > 0)) {
        notice(`无法确认 ${targetAntigravity ? "Antigravity" : "Claude"} 新会话设置：模型目录尚未就绪，请稍后重试`, true);
        return;
      }
      if (instancePreferences.permissionMode && session?.capabilities?.sessionPermissions === true) {
        const catalog = instancePermissionCatalogs.get(instanceId);
        if (catalog?.scope !== startScope || catalog?.error) return;
      }
    }

    syncSelectedSkillsFromPrompt(prompt);
    let draft = draftSnapshot();
    if (backend === "antigravity") {
      const serializedForGoalCheck = composerPrompt(draft.text, draft.skills, !!draft.goalMode, draft.fileMentions, draft.inlineQuotes);
      const agyGoalErr = antigravityUnsupportedGoalControl(serializedForGoalCheck, { goalMode: !!draft.goalMode, backend });
      if (agyGoalErr) { notice(agyGoalErr, true); return; }
    }
    const cmdCtx = { creating: wasCreating, threadId: id, thread: t, instanceId, projectId: projectSelect?.value || "" };
    const backendGoalReady = backend === "claude" ? claudeCommandSupported("goal", cmdCtx)
      : backend === "antigravity" ? antigravityCommandSupported("goal", cmdCtx)
      : true;
    const goalAllowed = backendGoalReady && supportsSessionGoalComposer(t, { creating: wasCreating, fixedThread: capabilities.fixedThread === true });
    const typedGoal = resolveTypedGoalPrefix(draft.text, {
      backend,
      backendGoalReady: goalAllowed,
      selectedSkills: [...state.selectedSkills, ...(state.selectedFileMentions || []), ...(state.selectedInlineQuotes || [])],
      unsupportedGoalControl: value => antigravityUnsupportedGoalControl(value, { backend })
    });
    if (typedGoal && !state.selectedGoal) {
      // 在剥离 /goal 前缀或清空定时发送设置之前先行核对目标阻断条件（含 OPT-011 引用冲突），阻断时完整保留原草稿、引用与定时配置。
      if ((Array.isArray(draft.quotes) && draft.quotes.length) || (Array.isArray(draft.inlineQuotes) && draft.inlineQuotes.length)) {
        notice("目标模式暂不支持附带引用，请先清空引用或取消目标模式。", true);
        return;
      }
      const preBlockReason = resolveGoalComposerBlockReason({ submitting: true, ignoreScheduleConflict: true });
      if (preBlockReason) { notice(preBlockReason, true); return; }
      prompt.setRangeText("", 0, typedGoal.end, "end");
      syncSelectedSkillsFromPrompt(prompt);
      state.selectedScheduledAt = null;
      state.selectedGoal = randomId();
      writePromptContent(prompt, promptPlainText(prompt));
      rememberSessionDraft();
      updateComposer();
      prompt.editHistory?.commit();
      draft = draftSnapshot();
    }
    const goalMode = !!state.selectedGoal;
    if (goalMode) {
      const goalReason = resolveGoalComposerBlockReason({ submitting: true });
      if (goalReason) { notice(goalReason, true); return; }
    }
    const scheduledAt = !goalMode && Number.isSafeInteger(draft.scheduledAtMs) ? draft.scheduledAtMs : null;
    if (scheduledAt) {
      // UI-010 单源收口：已选定时芯片提交前统一经 core/action-guards.js 的 canScheduleMessage 校验，
      // 额度受限、排队/暂停或运行中均允许提交定时消息，仅对非法时间窗口、非已有会话、目标互斥与编辑态拦截。
      const scheduleGuard = typeof actionGuards.canScheduleMessage === "function" && typeof buildComposerGuardSnapshot === "function"
        ? actionGuards.canScheduleMessage(buildComposerGuardSnapshot({
            creating: wasCreating,
            goalMode,
            scheduling: true,
            scheduledAtMs: scheduledAt,
            nowMs: Date.now(),
            requireDraftForSchedule: false
          }))
        : (wasCreating || state.selectedGoal
          ? { allowed: false, code: "thread_required", reason: "定时发送仅支持已有会话" }
          : (scheduledAt <= Date.now() || scheduledAt > maxScheduledAtMs()
            ? { allowed: false, code: "invalid_schedule_time", reason: "请选择未来 24 小时内的时间" }
            : { allowed: true, code: "allowed", reason: "" }));
      if (!scheduleGuard.allowed) {
        notice(scheduleGuard.reason || "定时发送暂不可用", true);
        return;
      }
    }
    const { prompt: finalPrompt, images, files, quotes, composerDraft } = composerInputContent(draft, { goalMode, attachments });
    // 用户要求（2026-12-08）：去除斜杠命令附带引用的提示与拦截，统一目标模式与引用互斥单源口径：
    // 仅真实 goalMode（含选中目标按钮与合法会话中手打 `/goal` / Codex·Claude `/gooal` 容错前缀触发的目标模式）
    // 或非 goalMode 场景下最终序列化文本 finalPrompt 精确命中 `/goal`（isGoalSlashPrompt）时阻断提交并保留草稿；
    // 旧版后端不支持引用时同样明示提示且保留草稿。
    // 同步核对：session-composer.js（quoteConflictReason）、queued-edit.js、message-edit.js、quotes/model.js、crates/elves-harness/src/quote_refs.rs。
    const isGoalPrompt = value => (typeof isGoalSlashPrompt === "function"
      ? isGoalSlashPrompt(value)
      : /^\/goal(?=\s|$)/i.test(String(value ?? "").trimStart()));
    if ((goalMode && ((Array.isArray(draft.quotes) && draft.quotes.length) || (Array.isArray(draft.inlineQuotes) && draft.inlineQuotes.length)))
        || (quotes.length && isGoalPrompt(finalPrompt))) {
      notice("目标模式暂不支持附带引用，请先清空引用或取消目标模式。", true);
      return;
    }
    if (quotes.length && session?.capabilities?.quotedReferences !== true) {
      notice("当前运行的服务尚不支持内容引用，请更新程序后再发送；引用已保留。", true);
      return;
    }
    if ((draft.attachments || []).some(entry => ["remote", "remote-file", "remote-folder"].includes(entry.kind))) {
      notice("草稿含原排队消息的附件，请重新添加或移除这些附件后发送；修改已保留。", true);
      return;
    }
    if (images.some(image => image.staged) && session?.capabilities?.unifiedStagedInputs !== true
        && (backend === "claude" || backend === "antigravity" || session?.capabilities?.desktopCodexImageInput !== true)) {
      notice(attachments.stagedImageConversionNote()
        || "草稿中的原图只能在支持原图发送的本机 Codex 会话使用，附件已保留。", true);
      return;
    }
    // 用户要求浏览器也能发送拖入/粘贴的文件；这里只检查服务能力，不再要求本机路径读取桥。
    if (files.length && session?.capabilities?.localFileInput !== true) {
      notice("当前远程服务尚不支持文件和文件夹发送，请更新服务；附件已保留。", true);
      return;
    }
    if (images.length && !backendCapability("imageInput", backend)) {
      notice("当前服务版本尚不支持图片发送，附件已保留，请先更新程序。", true);
      return;
    }
    if (backend === "antigravity" && goalMode && !finalPrompt) {
      notice("Antigravity 原生目标需要填写目标描述", true);
      return;
    }
    // 用户拍板 OPT-011（第 4 项方案 B）：允许空正文仅引用直接发送。
    // ARCH-003 / UI-010：最终提交门禁统一收口至 core/action-guards.js 的 canSendMessage（定时发送自动委托 checkScheduleMessage）。
    const hasDraftContent = Boolean(finalPrompt || images.length || files.length || quotes.length);
    const compacting = !wasCreating && compactionLocked(id);
    const compactionSendReason = compacting && !scheduledAt && !goalMode ? compactionQueueSendReason(id) : "";
    const supportsSteerNow = !(backend === "antigravity" && t?.capabilities?.supportsSteering === false)
      && (backend !== "claude" || claudeNativeQueue(t, backend));
    const finalSendGuard = typeof actionGuards.canSendMessage === "function" && typeof buildComposerGuardSnapshot === "function"
      ? actionGuards.canSendMessage(buildComposerGuardSnapshot({
          creating: wasCreating,
          goalMode,
          scheduling: Boolean(scheduledAt),
          scheduledAtMs: scheduledAt,
          nowMs: Date.now(),
          hasDraft: hasDraftContent,
          hasQuoteGoalConflict: false,
          supportsSteer: supportsSteerNow,
          requireDraftForSchedule: Boolean(scheduledAt),
          // 压缩期间的专属提示由下方 compactionSendReason 处理；目标模式压缩限制已在 resolveGoalComposerBlockReason 校验。
          // 不再硬编码 quotaLimited: false，真实透传 thread?.quotaLimited，使普通发送按额度门禁拦截、定时发送自动委托 checkScheduleMessage 放行。
          compacting: goalMode ? compacting : false
        }))
      : null;
    if (finalSendGuard) {
      if (!finalSendGuard.allowed) {
        const codes = actionGuards.ACTION_GUARD_CODES || null;
        const isEmptyDraft = finalSendGuard.code === (codes?.EMPTY_DRAFT || "empty_draft");
        const isThreadNotLoaded = finalSendGuard.code === (codes?.THREAD_NOT_LOADED || "thread_not_loaded");
        if (!isThreadNotLoaded && finalSendGuard.reason) {
          notice(finalSendGuard.reason, !isEmptyDraft);
        }
        return;
      }
    } else {
      if (!hasDraftContent) {
        notice(goalMode ? "请描述目标或添加附件" : "请输入消息、引用或添加附件");
        return;
      }
      if (!wasCreating && (!id || pane.state.thread?.id !== id)) return;
      if (!scheduledAt && !wasCreating && backend === "claude" && !claudeNativeQueue(t, backend) && pane.isActiveThread()) {
        notice("当前 Claude 会话仍在执行，请等待完成或停止后再发送。", true);
        return;
      }
    }
    if (compactionSendReason) {
      notice(compactionSendReason, true);
      return;
    }
    const queueOnly = !scheduledAt && !goalMode && !wasCreating && backend === "codex" && compacting;
    const rememberedModel = wasCreating && !state.selectedModel ? rememberedNewChatModel() : null;
    const wasActiveOnSend = !wasCreating && pane.isActiveThread();
    // 用户拍板（OPT-003，2026-12-08）：仅普通 send（非新建/目标/定时/压缩排队）且服务端宣告能力时显式透传 sendMode；
    // 定时消息到期由服务端内部发起 send 且不传 sendMode，天然保持安全入队不插队。
    const canSpecifySendMode = !wasCreating && !goalMode && !scheduledAt && !queueOnly
      && session?.capabilities?.sessionSendMode === true;
    const requestedSendMode = canSpecifySendMode
      ? ((typeof sharedSettingsState !== "undefined" ? sharedSettingsState.settings?.sessionSendMode : "queue") === "steer" ? "steer" : "queue")
      : "";
    const activeSteerSubmission = requestedSendMode === "steer" && wasActiveOnSend && !(typeof compacting !== "undefined" && compacting);
    // ARCH-003：排队入队路径（压缩期 queueOnly、显式 sendMode="queue" 运行中入队或非 steer 运行中入队）
    // 统一经 core/action-guards.js::canQueueMessage 终审校验，消除 0 调用死抽象并保持对外行为一致。
    const willQueueSubmission = !wasCreating && !goalMode && !scheduledAt
      && (queueOnly || (wasActiveOnSend && (requestedSendMode === "queue" || (!activeSteerSubmission && !supportsSteerNow))));
    if (willQueueSubmission && typeof actionGuards.canQueueMessage === "function" && typeof buildComposerGuardSnapshot === "function") {
      const queueGuard = actionGuards.canQueueMessage(buildComposerGuardSnapshot({
        creating: false,
        goalMode: false,
        scheduling: false,
        scheduledAtMs: null,
        hasDraft: hasDraftContent,
        supportsSteer: supportsSteerNow,
        compacting
      }));
      if (!queueGuard.allowed) {
        if (queueGuard.reason) notice(queueGuard.reason, true);
        return;
      }
    }
    const model = state.selectedModel || rememberedModel?.model
      || (state.selectedEffort || nativeCodexDefaults || (wasCreating && selectedDraftFast) ? effectiveModelId() : "");
    const effort = state.selectedEffort || (rememberedModel || nativeCodexDefaults ? effectiveEffort() : "");
    // 用户要求 Codex 执行或压缩期间仅保留模型/深度选择，排队消息不携带新设置；
    // OPT-003：三端执行中直发引导（sendMode: "steer"）同样不改写正在执行轮次的模型与思考深度，清空草稿时保留用户刚预选的模型选择。
    const modelApplies = !activeSteerSubmission && (!!draft.scheduledMessage || !!scheduledAt || wasCreating
      || backend === "claude" || backend === "antigravity" || (!wasActiveOnSend && !queueOnly));
    const explicitDraftPermission = typeof draft.permissionMode === "string"
      && permissionModeKnown(backend, draft.permissionMode) ? draft.permissionMode : "";
    const projectId = wasCreating ? (projectSelect?.value || "") : "";
    if (wasCreating && !projectId && !backendCapability("projectlessCreation", backend)) {
      notice("当前服务版本尚不支持无项目会话，草稿已保留，请先更新程序或选择已有项目。", true);
      return;
    }
    const payload = {
      prompt: finalPrompt,
      ...(instanceId ? { instanceId } : {}),
      ...(wasCreating ? { projectId, backend } : {
        threadId: id,
        ...(!goalMode && session?.capabilities?.queueSendRecovery === true ? { clientUserMessageId: randomId() } : {})
      }),
      ...(goalMode ? { goalMode: true } : {}),
      ...(scheduledAt ? { sendAtMs: scheduledAt, scheduledAtMs: scheduledAt } : {}),
      ...(queueOnly ? { queueOnly: true } : {}),
      ...(requestedSendMode ? { sendMode: requestedSendMode } : {}),
      // 用户要求（2026-12-10）：排队取回的普通草稿在普通发送重新进入队列时按锚点插回原队列位置，
      // 仅对普通 send 生效，不影响空闲直发、目标模式、定时发送或新建会话。
      ...(!wasCreating && !goalMode && !scheduledAt
        && session?.capabilities?.queueInsertAnchor === true
        && Array.isArray(draft.queueInsertBeforeIds) && draft.queueInsertBeforeIds.length
        ? { queueInsertBeforeIds: [...draft.queueInsertBeforeIds] }
        : {}),
      ...(modelApplies && model ? { model } : {}),
      // OPT-003：执行中直发引导（activeSteerSubmission）同样不附带撤回定时消息残留的 permissionMode，避免改写当前轮次权限或在降级入队后误套旧权限。
      ...(!wasCreating && !activeSteerSubmission && draft.scheduledMessage?.permissionMode ? { permissionMode: draft.scheduledMessage.permissionMode } : {}),
      // 显式草稿优先且须属于当前后端；Claude / Antigravity 有有效记忆时恢复原选择，避免把展示值固化为覆盖或带入其他后端权限。
      ...(wasCreating && session?.capabilities?.sessionPermissions === true
        && (explicitDraftPermission || (backend === "claude" && newClaudePermissionMode())
          || (backend === "antigravity" && newAntigravityPermissionMode()) || permissionsBtn?.value)
        ? {
            permissionMode: explicitDraftPermission
              || (backend === "claude" ? newClaudePermissionMode() || "configured"
                : backend === "antigravity" ? newAntigravityPermissionMode() || "default"
                : nativeCodexDefaults ? newCodexPermissionMode() : permissionsBtn?.value)
          }
        : {}),
      // 新建只传本次草稿的显式选择；已有会话由原生会话偏好控制，发送不增加额外设置请求。
      // 实时核对当前所选模型是否支持 Fast，切到非 GPT 模型后不得携带过期的 selectedDraftFast。
      ...(wasCreating && session?.capabilities?.fastMode && backend === "codex"
        ? { fastMode: Boolean(computeFastState().supported && selectedDraftFast) }
        : {}),
      ...(modelApplies && effort ? { reasoningEffort: effort } : {}),
      // 对齐 Codex App：发送载荷过滤 path 为空的失效 Skill 及 Claude/Antigravity 命令型 Skill，
      // 避免 Rust 后端校验报缺 path 或向非 Codex 实例构造 Codex `skills` 字段（命令型 Skill 已由 composerPrompt 序列化为原生 `/command`）。
      ...(() => {
        const validSkills = (draft.skills || [])
          .filter(skill => {
            const path = String(skill?.path || "").trim();
            const cmdSkill = typeof isCommandSkillPath === "function"
              ? isCommandSkillPath(path)
              : /^(?:claude-skill|antigravity-skill):[\p{L}\p{N}\p{M}_.:-]{1,256}$/u.test(path);
            return Boolean(path) && !cmdSkill && !["claude", "antigravity"].includes(skill?.backend);
          })
          .map(({ name, path }) => ({ name, path }));
        return validSkills.length ? { skills: validSkills } : {};
      })(),
      ...(!goalMode && session?.capabilities?.queuedDraftEditing === true ? { composerDraft } : {}),
      ...(typeof quotes !== "undefined" && quotes.length ? { quotes } : {}),
      ...(images.length ? { images } : {}),
      ...(files.length ? { files } : {})
    };
    if (!wasCreating && id) clearThreadInlineError(id);
    const action = wasCreating ? "create" : goalMode ? "setGoal" : scheduledAt ? "createScheduledMessage" : "send";
    submittedDrafts.set(payload, {
      ...draft,
      modelChoice: { version: state.modelChoiceVersion, model: state.selectedModel, effort: state.selectedEffort, applies: Boolean(modelApplies) }
    });
    const goalRecord = goalMode ? {
      id: randomId(),
      action,
      payload,
      draft,
      goalReadVersion: pane.state.goalVersion,
      ...captureReceiptOwner(payload),
      selectionToken: pane.bindingToken || readMainSessionState().selectionToken,
      time: Date.now()
    } : null;
    const sendDisplay = action === "send" ? rememberSendDisplay(payload, pane.state.turns) : null;
    const submission = {
      payload,
      phase: "sending",
      threadId: wasCreating ? null : id || null,
      turnId: null,
      clientUserMessageId: payload.clientUserMessageId || null,
      sendDisplay,
      release: null
    };
    const owner = captureReceiptOwner(payload);
    const originOwnerKey = typeof receiptOwnerKey === "function" ? receiptOwnerKey(payload) : null;
    // 判定是否仍处于原目标（含未离开，或切去其他会话后又主动切回同一新建页/原会话等待完成），
    // 避免停留在别的会话时误强切或重载，同时保障切回原目标后新建会话仍自动跳入新线程、已有会话仍正常同步重载。
    const isOnOriginTarget = () => {
      if (isDisposed()) return false;
      if (pane.bindingEpoch === startEpoch) return true;
      if (!originOwnerKey || typeof receiptOwnerKey !== "function") return false;
      const curPayload = creatingNow()
        ? { backend: activePaneBackend(), instanceId: activePaneInstanceId(), projectId: creationProject }
        : (currentThreadId() ? { threadId: currentThreadId() } : null);
      return receiptOwnerKey(curPayload) === originOwnerKey;
    };
    // 先写入面板局部发送态再登记全局活动、释放时先清局部发送态再注销全局活动，
    // 确保 beginReceiptActivity / finishActivity 同步回调 mainPane.handleReceiptChanged() 时状态已一致，避免跨面板提前释放看到半更新态卡在“同步中…”。
    state.sending = true;
    state.sendingPayload = payload;
    state.sendingSubmission = submission;
    const finishActivity = beginReceiptActivity(payload, "send", submission);
    const releaseSending = () => {
      if (state.sendingSubmission === submission) {
        state.sending = false;
        state.sendingPayload = null;
        state.sendingSubmission = null;
      }
      finishActivity();
    };
    submission.release = releaseSending;
    let sendDisplaySettled = false;
    let requestStarted = false;
    cancelPendingOptimization({ clearOptimized: true });
    updateComposer();
    timing?.setContext({
      action,
      backend,
      instanceId: payload.instanceId || "",
      threadId: wasCreating ? "" : id || "",
      model: payload.model || "",
      reasoningEffort: payload.reasoningEffort || "",
      permissionMode: payload.permissionMode || "",
      clientUserMessageId: payload.clientUserMessageId || "",
      promptChars: typeof payload.prompt === "string" ? payload.prompt.length : 0,
      imageCount: images.length,
      fileCount: files.length
    });
    timing?.markStage("precheckMs", timingNow() - precheckStartedAt);

    try {
      if (wasCreating && backend === "claude" && session?.capabilities?.claudeProjectTrust === true) {
        const trustStartedAt = timingNow();
        const currentCreation = () => currentAuthorization() && creatingNow()
          && pane.bindingEpoch === startEpoch && activePaneInstanceId() === payload.instanceId
          && (projectSelect?.value || "") === payload.projectId;
        const trusted = await prepareClaudeProjectCreation(payload, currentCreation);
        timing?.markStage("projectTrustMs", timingNow() - trustStartedAt);
        if (!trusted) {
          submittedDrafts.delete(payload);
          return;
        }
      }
      requestStarted = true;
      const queueReadVersion = pane.state.queueVersion ?? 0;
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
          messageId: result.messageId || ""
        });
      }
      if (result?.permissionWarning) receiptNotice(owner, result.permissionWarning, true);
      if (goalMode) {
        timing?.setContext({ outcome: "completed" });
        const postSyncStartedAt = timingNow();
        await applyGoalComposerReceipt(receiptById(goalRecord.id) || goalRecord,
          { state: "completed", result }, { allowSelection: capabilities.allowCreating === true });
        clearSessionSubmittedInput(payload, { persistDelete: true, allowModelReset: pane.bindingEpoch === startEpoch });
        if (isOnOriginTarget()) pane.scheduleMessages();
        timing?.markStage("postSyncMs", timingNow() - postSyncStartedAt);
        return;
      }
      if (action === "createScheduledMessage") {
        clearSessionSubmittedInput(payload, { persistDelete: true, allowModelReset: pane.bindingEpoch === startEpoch });
        if (capabilities.fullScheduledControls === true) await reloadScheduledMessages(id);
        else if (isOnOriginTarget()) void loadScheduledMessages();
        receiptNotice(owner, `已设置定时发送：${scheduledTimeLabel(scheduledAt)}`);
        return;
      }
      let queued = false;
      if (!wasCreating && action === "send" && capabilities.queuedEdit === true) {
        queued = applyQueuedSendResult(id, result, queueReadVersion, payload, pane);
      } else {
        queued = !wasCreating && action === "send" && isQueuedSendResult(result);
        if (!wasCreating && action === "send" && pane.state.thread?.id === id) {
          let queueNeedsReload = Boolean(result?.queueSyncPending);
          if (Array.isArray(result?.queuedMessages)) {
            if (queueReadVersion === pane.state.queueVersion || isVersionedQueueSnapshot(result)) {
              const outcome = pane.applyQueueSnapshot?.(result.queuedMessages, result.queuedEdits, result, {
                authoritative: false,
                readVersion: queueReadVersion,
                threadId: id
              });
              if (outcome?.needsReload) queueNeedsReload = true;
            } else {
              queueNeedsReload = true;
            }
          }
          if (queueNeedsReload) {
            void pane.reloadQueue?.().catch(() => {});
          }
        }
        if (action === "send" && !queued && sendDisplay) {
          // 遵守 AGENTS.md《远程会话发送与显示约束》：仅确认入队的消息绝不提前插入会话正文，
          // 仅成功直发回执才经由 confirmSendDisplay 展示并等待原生 userMessage 按稳定身份接替去重。
          confirmSendDisplay(payload, result, { steering: result?.steered === true, paneTurns: pane.state.turns });
        }
      }
      // 用户拍板（OPT-003，2026-12-08）：引导方式命中受限态由服务端自动降级为入队（result.steeringFallback === true）时，
      // 仅按普通排队静默展示队列条目，绝不在顶部弹出 notice 轻提示打扰用户。
      clearSessionSubmittedInput(payload, {
        persistDelete: true,
        allowModelReset: pane.bindingEpoch === startEpoch && !activeSteerSubmission
      });
      if (queued) {
        timing?.setContext({ outcome: "queued" });
        if (isOnOriginTarget()) void pane.reloadThread().catch(() => {});
        return;
      }
      timing?.setContext({ outcome: "completed" });
      const targetThreadId = result?.threadId || result?.conversationId || id || null;
      submission.threadId = targetThreadId;
      submission.turnId = result?.turnId || null;
      const needsSwitch = !capabilities.fixedThread && Boolean(targetThreadId && targetThreadId !== currentThreadId());
      const alreadySynced = !wasCreating && !needsSwitch && typeof sendSyncSatisfied === "function"
        && sendSyncSatisfied(submission, {
          creating: creatingNow(),
          selectedId: currentThreadId(),
          thread: pane.state.thread,
          turns: pane.state.turns,
          active: pane.isActiveThread()
        });
      const postSyncStartedAt = timingNow();
      if (isOnOriginTarget()) {
        if (alreadySynced) {
          releaseSending();
          updateComposer();
          timing?.markStage("postSyncMs", timingNow() - postSyncStartedAt);
          pane.scheduleMessages();
          void pane.reloadThread().catch(err => {
            if (currentAuthorization()) recordDiagnostic("remote.send.reload", { phase: "failure", errorType: err?.name || "Error" });
          });
          if (capabilities.allowCreating) {
            void loadSidebar(null, { fresh: true }).catch(err => {
              if (currentAuthorization()) recordDiagnostic("remote.send.sidebar", { phase: "failure", errorType: err?.name || "Error" });
            });
          }
          return;
        }
        if (capabilities.allowCreating) {
          submission.phase = "syncing";
          if (needsSwitch && typeof finishActivity.rebind === "function") finishActivity.rebind({ threadId: targetThreadId });
          else updateComposer();
          const syncTask = needsSwitch
            ? (wasCreating ? selectCreatedThread(targetThreadId) : selectThread(targetThreadId))
            : pane.reloadThread();
          void loadSidebar(null, { fresh: true }).catch(err => {
            if (currentAuthorization()) recordDiagnostic("remote.send.sidebar", { phase: "failure", errorType: err?.name || "Error" });
          });
          await syncTask;
        } else {
          pane.scheduleMessages();
          void pane.reloadThread().catch(() => {});
        }
      } else if (capabilities.allowCreating) {
        void loadSidebar(null, { fresh: true }).catch(err => {
          if (currentAuthorization()) recordDiagnostic("remote.send.sidebar", { phase: "failure", errorType: err?.name || "Error" });
        });
      }
      timing?.markStage("postSyncMs", timingNow() - postSyncStartedAt);
    } catch (error) {
      if (submission.phase !== "syncing") {
        timing?.setContext({
          outcome: error?.pendingFeedback || error?.deliveryPending ? "pending"
            : error?.outcomeUnknown ? "unknown" : "failed",
          ...(Number.isSafeInteger(error?.code) && error.code > 0 ? { errorCode: error.code } : {})
        });
      }
      if (sendDisplay) {
        sendDisplaySettled = true;
        finishSendDisplay(sendDisplay, !receiptForPayload(payload));
      }
      if (!currentAuthorization()) return;
      if (!requestStarted) submittedDrafts.delete(payload);
      if (goalMode) {
        const record = receiptById(goalRecord.id) || goalRecord;
        const outcome = await applyGoalComposerReceipt(record, error?.goalReceipt || {
          state: "unknown", result: error?.result || { ok: false, outcomeUnknown: true, message: error?.message }
        }, { allowSelection: capabilities.allowCreating === true });
        if (outcome === "pending" && receiptById(goalRecord.id)) retryReceipt(record, 2000, resolvePending);
        return;
      }
      if (error?.pendingFeedback) {
        if (!receiptForPayload(payload)) {
          receiptNotice(owner, error?.message || "操作结果待确认", true);
        }
        updateComposer();
      } else if (submission.phase === "syncing") {
        recordDiagnostic("remote.send.reload", { phase: "failure", errorType: error?.name || "Error" });
      } else if (!error?.deliveryPending) {
        const failure = classifyInlineSendFailure(action, wasCreating ? "" : id, error);
        if (failure.inline && !wasCreating && id && !failure.backendAuthRequired) {
          setThreadInlineError(id, {
            source: backend,
            message: failure.message || (failure.code ? `HTTP ${failure.code}` : "发送失败"),
            ...(failure.code ? { statusCode: failure.code } : {}),
            statusCodeSource: "localFallback",
            inlineSendFailure: true
          });
          if (isOnOriginTarget()) pane.scheduleMessages();
        } else {
          // 用户要求（2026-12-09）：账号已退出/未登录时，无论新建会话还是已有会话，发送失败均仅通过顶部 Toast 提醒“账号未登录”，不在会话正文内渲染错误条。
          receiptNotice(owner, failure.backendAuthRequired ? "账号未登录" : (error?.message || "发送失败"), true);
        }
      }
    } finally {
      timing?.flush();
      if (sendDisplay && !sendDisplaySettled) finishSendDisplay(sendDisplay, false);
      // 仅在不存在待确认慢回执时清理 submittedDrafts，保留慢回执结案时 matchingDraft 的精确比对基准。
      if (!receiptForPayload(payload)) submittedDrafts.delete(payload);
      releaseSending();
      if (!isDisposed()) {
        updateComposer();
        renderPendingArea();
        const curId = currentThreadId();
        if (curId && (pane.bindingEpoch === startEpoch || curId === (submission.threadId || id))) {
          pane.scheduleMessages();
        }
      }
    }
  }

  async function stopSessionGeneration() {
    const id = currentThreadId();
    const activity = id ? receiptActivityForThread(id) : null;
    const paneOnline = typeof pane !== "undefined" && !pane.primaryMain && typeof backendConnected === "function" && typeof activePaneBackend === "function"
      ? backendConnected(activePaneBackend()) : getConnected();
    const stopGuard = typeof actionGuards.canStopTurn === "function" && typeof buildComposerGuardSnapshot === "function"
      ? actionGuards.canStopTurn(buildComposerGuardSnapshot({
          creating: false,
          compacting: Boolean(id && compactionInProgress(currentCompaction(id), id))
        }))
      : null;
    if (stopGuard) {
      if (!stopGuard.allowed) return;
    } else {
      if (!id || !activeThread() || state.sending || state.stopping
          || activity?.busy || activity?.stopping || !paneOnline || isReadOnly() || threadDeletionLocked(id)) return;
      if (!pane.isActiveThread() && !compactionInProgress(currentCompaction(id), id)) return;
    }
    const startEpoch = pane.bindingEpoch;
    const backend = activePaneBackend();
    const owner = captureReceiptOwner({ threadId: id });
    flushStreamPacer(pane.streamKeyPrefix);
    const finishActivity = beginReceiptActivity(owner.payload, "stop");
    state.stopping = true;
    updateComposer();
    try {
      const result = await mutate("stop", { threadId: id });
      if (isScopeValid()) {
        // 用户要求 AGY 停止只按真实回执提示：取消通知写入仅表示已请求，不能提前显示“已停止”。
        // Claude 沿用既有强制结束及清理回执，AGY 的轮次结束等待原生事件。
        const claude = backend === "claude";
        const agy = backend === "antigravity";
        receiptNotice(owner, result?.cleanupPending ? result.message || "会话已停止，后台终端清理尚未确认"
          : result?.forced ? `${agy ? "Antigravity" : "Claude"} 没有响应停止请求，已强制结束它的进程；会话已保留，可以继续发送。`
          : agy ? (result?.stopped ? "本轮已结束" : "已请求停止")
            : claude ? "已停止" : "已请求停止并清理此会话的后台终端");
        if (pane.bindingEpoch === startEpoch && currentThreadId() === id) {
          await pane.reloadThread().catch(() => {});
        }
      }
    } catch (error) {
      if (isScopeValid()) receiptNotice(owner, error?.message || "停止失败", true);
    } finally {
      if (pane.bindingEpoch === startEpoch) state.stopping = false;
      finishActivity();
      if (!isDisposed()) {
        updateComposer();
        // 用户要求（AGY-003）：点击停止后的最后一条消息必须仍可编辑。
        // `await pane.reloadThread()` 期间全局 `stopping` 为 true，会经 `history-view.js` 的 `!stopping` 隐藏编辑按钮；
        // 停止收尾解除 `stopping` 门禁后补调 `scheduleMessages`（与 `sendSessionMessage`/`retryFailedTurn` 对齐），避免正文停留在无编辑按钮的旧 DOM。
        if (currentThreadId() === id) pane.scheduleMessages?.();
      }
    }
  }

  function canRetryFailedTurn(turn, lastRealTurn, backend) {
    // 用户明确要求：仅在支持原生空输入续跑的 Codex 实例显示重试按钮，且只对最新轮次的限额/过载失败开放；
    // Claude 与 Antigravity 绝不显示重试按钮。正在提交本次重试期间保留按钮于禁用加载态，避免界面闪烁跳动。
    const id = currentThreadId();
    const t = activeThread();
    const key = retryKeyFor(id, turn?.id);
    const retrying = !!key && retryingTurnKeys.has(key);
    const activity = id ? receiptActivityForThread(id) : null;
    const instanceId = t ? conversationInstanceId(t) : "";
    const instanceReady = !instanceId || sessionInstanceEnabled(instanceId);
    const paneOnline = typeof pane !== "undefined" && !pane.primaryMain && typeof backendConnected === "function"
      ? backendConnected(backend) : getConnected();
    return backend === "codex"
      && session?.capabilities?.codexTurnRetry === true
      && !!id
      && !!t
      && paneOnline
      && instanceReady
      && !isReadOnly()
      && !threadDeletionLocked(id)
      && !threadDeleted(id)
      && (!state.sending || retrying)
      && !state.stopping
      && !isFastWritingNow()
      && (!activity?.busy || retrying)
      && !activity?.stopping
      && !hasPendingReceipt()
      && (!hasActiveRetryForThread(id) || retrying)
      && !compactionLocked(id)
      && !pane.isActiveThread()
      && !(t.requests?.length)
      && turn === lastRealTurn
      && (turn?.status === "failed" || !!turn?.error)
      && isRetryableTurnError(turn?.error);
  }

  async function retryFailedTurn(turnId) {
    const id = currentThreadId();
    const t = activeThread();
    const instanceId = t ? conversationInstanceId(t) : "";
    const activity = id ? receiptActivityForThread(id) : null;
    const paneOnline = typeof pane !== "undefined" && !pane.primaryMain && typeof backendConnected === "function" && typeof activePaneBackend === "function"
      ? backendConnected(activePaneBackend()) : getConnected();
    if (!id || !turnId || !paneOnline || (instanceId && !sessionInstanceEnabled(instanceId))
        || hasActiveRetryForThread(id) || isReadOnly() || threadDeletionLocked(id) || threadDeleted(id)
        || state.sending || state.stopping || isFastWritingNow() || hasPendingReceipt()
        || compactionLocked(id) || pane.isActiveThread()
        || activity?.busy || activity?.stopping) return;
    const key = retryKeyFor(id, turnId);
    const startScope = currentScope();
    const startEpoch = pane.bindingEpoch;
    const owner = captureReceiptOwner({ threadId: id });
    retryingTurnKeys.add(key);
    const finishActivity = beginReceiptActivity(owner.payload, "retry");
    clearThreadInlineError(id);
    pane.scheduleMessages();
    updateComposer();
    try {
      await mutate("retryTurn", { threadId: id, expectedFailedTurnId: turnId });
      if (isScopeValid() && currentScope() === startScope && pane.bindingEpoch === startEpoch && currentThreadId() === id) {
        void pane.reloadThread().catch(() => {});
      }
    } catch (error) {
      if (isScopeValid() && currentScope() === startScope && !error?.pendingFeedback) {
        receiptNotice(owner, error?.message || "重试失败", true);
      }
    } finally {
      retryingTurnKeys.delete(key);
      finishActivity();
      if (!isDisposed()) {
        pane.scheduleMessages();
        updateComposer();
      }
    }
  }

  function onRebind({ expectDraftRestore = true } = {}) {
    // 切会话（rebind）或切换新建项目/实例（bumpBinding）后、restoreDraft() 执行前可能先触发
    // setConnection() -> updateComposer()，且 startNewChat / 排队编辑强制重载会在 rebind 前后更新目标草稿或编辑态；
    // 凡预期随后恢复草稿的重绑一律置 awaitingDraftRestore = true，防止旧 DOM 残留文本误取消目标草稿的优化任务。
    // 仅 disconnect() / retireMissingEphemeralTranscript() 等不切草稿的 bumpBinding({ resetToken: false }) 传入 expectDraftRestore: false。
    const nextKey = currentKey() || "";
    if (expectDraftRestore || nextKey !== lastBoundDraftKey) {
      awaitingDraftRestore = true;
    }
    // 用户要求（2026-12-08）：A 会话在发送中时，切换到其他已有会话或新建会话不得显示“发送中”或无法使用；
    // 切会话/重绑时立即清除旧会话遗留在主面板实例上的局部发送、停止与压缩提交展示态，
    // 切回仍在发送/停止中的原会话或同一新建目标时，由按归属隔离的 receipt-context 活动表（receiptActivityForThread / receiptActivityForPayload）自动恢复状态与防重保护。
    // 同步核对：session-composer.js（activeSubmission / isSendingNow）、session-aux-controller.js、receipt-context.js、new-chat.js。
    state.sending = false;
    state.sendingPayload = null;
    state.sendingSubmission = null;
    state.stopping = false;
    state.compactingSubmit = false;
    ownershipOp = null;
    syncOwnershipButtons();
  }

  function dispose() {
    // 关闭侧边面板或卸载视图时不取消后台在途优化（删除会话与换授权由各自清理入口处理），仅注销面板宿主。
    unregisterOptimizationHost();
  }

  return {
    draftSnapshot,
    rememberDraft: rememberSessionDraft,
    restoreDraft: restoreSessionDraft,
    restoreDraftFromRecovery: restoreSessionDraftFromRecovery,
    clearSubmittedInput: clearSessionSubmittedInput,
    currentPendingReceipt,
    hasPendingReceipt,
    isReceiptSending,
    goalComposerReason: resolveGoalComposerBlockReason,
    evaluateActionGuards,
    updateOptimizationButton,
    activateOptimization,
    cancelPendingOptimization,
    updateFastButton,
    toggleFast,
    isFastWriting: isFastWritingNow,
    triggerCompaction: runSessionCompaction,
    syncOwnershipButtons,
    retryOwnership,
    releaseOwnership,
    sendMessage: sendSessionMessage,
    stopGeneration: stopSessionGeneration,
    canRetryFailedTurn,
    isRetryingTurn: turnId => retryingTurnKeys.has(retryKeyFor(currentThreadId(), turnId)),
    retryFailedTurn,
    onRebind,
    dispose
  };
}
