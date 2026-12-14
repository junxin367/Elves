// 统一可实例化会话输入区薄门面（SessionComposer）：
// 主会话与侧边会话面板运行完全同一份内核代码，通过 capabilities 装配可选能力
// （新建项目与实例选择、权限选择、Claude 用量、移动端滚动折叠、排队编辑、输入预热、后台任务描边），
// 并按面板实例独立持有原地可变单例 state/refs、附件控制器、浮层归属、AbortController 与 5 个高内聚子模块。

import { createComposerAttachmentsController } from "../../attachments.js";
import { prepareRemoteTunnelAccess } from "../../channels.js";
import { canPaneTakeFocus } from "../../core/pane-registry.js";
import { getConnected, getPageLeaving, session } from "../../core/state.js";
import { notice } from "../../ui/notice.js";
import { composerTooltips, installComposerTooltips, setComposerTooltips } from "../../ui/tooltip.js";
import { isSessionMissing } from "../conversation/session-model.js";
import { openImagePreview } from "../messages/media-state.js";
import { getPaneEditingQueuedMessage, setPaneEditingQueuedMessage } from "../queue/state.js";
import { activeBackend, backendConnected, conversationBackend, privateInputScope, threadReadOnly } from "../session/capabilities.js";
import { activeInstanceId, conversationInstanceId } from "../session/instances.js";
import { currentThreadDisplay } from "../session/thread-cache.js";
import { sessionTools } from "../shell-state.js";
import { sharedSettingsState, subscribeSharedSettings } from "../settings/shared-state.js";
import { mountClaudeUsage } from "./claude-usage.js";
import { mountComposerScroll, syncComposerMetrics } from "./composer.js";
import { createComposerApprovalFocusController } from "./composer-approval-focus.js";
import { createComposerDom } from "./composer-dom.js";
import { bindComposerEditor } from "./composer-editor-bindings.js";
import { createComposerQuotesMentionsController } from "./composer-quotes-mentions.js";
import { isSideThreadExpired, isThreadOwnedElsewhere, normalizeSendShortcut } from "./composer-rules.js";
import { createComposerViewUpdater } from "./composer-view-model.js";
import { creationProject } from "./creation-state.js";
import { newDraftKey } from "./drafts.js";
import { mountContextUsageFor, resetComposerMetrics, updateContextUsageFor } from "./metrics.js";
import { modelForId, readModelCatalogForInstance } from "./model-catalog.js";
import { currentEffort, currentModelId } from "./model-choice.js";
import { defaultModelEffort } from "./options-state.js";
import { focusPromptEditor, resizeEditorInput } from "./prompt-editor.js";
import { createSessionAuxController } from "./session-aux-controller.js";
import { createSessionMenuController } from "./session-menu-controller.js";
import { createSessionSendController } from "./session-send-controller.js";

// 业务只读（不含短暂/持续断网）：用户要求手机端 Wi-Fi 切换和断线波动不能直接踢焦收起软键盘
// 或将断线误显示为“当前会话仅支持只读查看”；发送、停止、审批及联机写入仍由 isReadOnly() 与 !connected 严格保护。
// 提示词优化的只读拦截排除侧边面板尚未完成首次加载的短暂 (fixedThread && !t) 态（includeUnloadedFixedThread: false），
// 避免重开侧边会话标签时把后台仍在执行的优化误判为只读取消。
export function evaluateComposerBusinessReadOnly({
  isCreating,
  getSession = () => session,
  getThreadId,
  getActiveThread,
  isMissing,
  fixedThread = false,
  includeUnloadedFixedThread = true,
  isThreadReadOnly = threadReadOnly,
}) {
  const currentSession = getSession();
  if (isCreating()) return !currentSession || currentSession.readOnly === true || isThreadReadOnly("");
  const id = getThreadId();
  if (!id) return !currentSession || isThreadReadOnly("");
  const t = getActiveThread();
  return (
    isMissing() ||
    (includeUnloadedFixedThread && fixedThread && !t) ||
    t?.sideThreadClosed === true ||
    (t?.ephemeral !== false && isSideThreadExpired(t)) ||
    isThreadOwnedElsewhere(t) ||
    isThreadReadOnly(id)
  );
}

export function createSessionComposer(pane, capabilities = pane.capabilities || {}, options = {}) {
  const semanticIds = capabilities?.semanticIds === true;
  const fixedThread = capabilities?.fixedThread === true;
  const initialOwnerScope = privateInputScope(session);

  // 原地可变单例 state（16 字段）：全部子模块共享同一对象引用，严禁整体替换。
  const state = {
    selectedSkills: [],
    selectedFileMentions: [],
    selectedInlineQuotes: [],
    quotedReferences: [],
    selectedGoal: null,
    selectedScheduledAt: null,
    blockedBy: "empty",
    quoteConflictReason: "",
    selectedModel: "",
    selectedEffort: "",
    modelChoiceVersion: 0,
    sending: false,
    sendingPayload: null,
    sendingSubmission: null,
    stopping: false,
    compactingSubmit: false,
  };

  let disposed = false;
  const lifecycleAbort = new AbortController();
  const currentSendShortcutMode = () => normalizeSendShortcut(sharedSettingsState.settings?.sendShortcut);
  const currentSessionSendMode = () => sharedSettingsState.settings?.sessionSendMode || "queue";

  const getThreadId = () => pane.threadId || "";
  const isCreating = () => capabilities?.allowCreating === true && pane.creating === true;
  const getOwnerScope = () => (fixedThread && initialOwnerScope ? initialOwnerScope : privateInputScope(session));
  const isDisposed = () => disposed;
  const isScopeValid = () => {
    const scope = getOwnerScope();
    return !disposed && !getPageLeaving() && !!scope && privateInputScope(session) === scope;
  };
  const activeThread = () => {
    const id = getThreadId();
    return id && pane.state.thread?.id === id ? pane.state.thread : null;
  };
  const activePaneBackend = () => {
    if (isCreating()) return activeBackend();
    const id = getThreadId();
    const t = activeThread();
    if (t) return conversationBackend(t, id);
    if (id) return conversationBackend(null, id);
    return pane.backend || activeBackend();
  };
  const activePaneInstanceId = () => {
    if (!fixedThread || isCreating()) return activeInstanceId();
    const id = getThreadId();
    const t = activeThread();
    return conversationInstanceId(t || (id ? { id } : null)) || activeInstanceId();
  };
  const getDraftKey = () => (isCreating() ? newDraftKey(creationProject, activePaneBackend(), activePaneInstanceId()) : getThreadId() || "");
  const isMissing = () => isSessionMissing(pane.state.lifecycle);
  const readOnlyDeps = {
    isCreating,
    getSession: () => session,
    getThreadId,
    getActiveThread: activeThread,
    isMissing,
    fixedThread,
  };
  const isPaneConnected = () => (pane.primaryMain ? getConnected() : backendConnected(activePaneBackend()));
  const isReadOnly = () => !isPaneConnected() || evaluateComposerBusinessReadOnly({ ...readOnlyDeps, includeUnloadedFixedThread: true });

  const { refs, dom, elements, attachAttachments } = createComposerDom({
    pane,
    capabilities,
    semanticIds,
    onRetryOwnership: () => sendController.retryOwnership(),
    onReleaseOwnership: () => sendController.releaseOwnership(),
  });
  const { composerArea, composerDockStage, form, prompt, contextInfoBtn, modelMenu, skillMenu, fileMentionMenu, metricsNode, claudeUsageBtn } = refs;

  const isComposerReady = () => {
    if (
      disposed ||
      !pane.visible ||
      document.hidden ||
      getPageLeaving() ||
      isMissing() ||
      evaluateComposerBusinessReadOnly({ ...readOnlyDeps, includeUnloadedFixedThread: true })
    )
      return false;
    if (!isCreating() && !getThreadId()) return false;
    return prompt.isConnected && !prompt.disabled && !prompt.closest("[hidden],[inert]") && !document.querySelector("dialog[open]");
  };
  const canTakeFocus = () => canPaneTakeFocus(pane, prompt);

  const attachments = createComposerAttachmentsController({
    form,
    prompt,
    onChange: () => {
      sendController.rememberDraft();
      updateSessionComposer();
    },
    notice,
    onPreview: (trigger, img) => openImagePreview(trigger, img),
    allowUnifiedStagedInputs: () => session?.capabilities?.unifiedStagedInputs === true,
    allowStagedVideoPreview: () => session?.capabilities?.stagedVideoPreview === true,
    allowFileInputs: () => session?.capabilities?.localFileInput === true,
    prepareAccess: prepareRemoteTunnelAccess,
    allowDesktopImages: () => session?.capabilities?.desktopCodexImageInput === true && activePaneBackend() === "codex",
    canReadDesktopImages: () => session?.capabilities?.desktopCodexImageInput === true,
    canFocus: canTakeFocus,
    focusPrompt: ({ intent = "passive-restore", requireFocusGuard = true } = {}) => focusPromptEditor(prompt, { intent, canTakeFocus, requireFocusGuard }),
    rootId: semanticIds ? "composer-attachments" : "",
    inputId: semanticIds ? "composer-image-input" : "",
  });
  attachAttachments(attachments);

  const activeEditingQueued = () => (capabilities?.queuedEdit === true ? getPaneEditingQueuedMessage(pane) : null);

  function effectiveModelId() {
    if (!fixedThread) return currentModelId();
    const id = getThreadId();
    const t = activeThread();
    if (state.selectedModel) return state.selectedModel;
    if (id && !t) return "";
    const catalog = readModelCatalogForInstance(activePaneInstanceId());
    return t?.model || catalog.defaults?.model || catalog.models?.[0]?.model || "";
  }

  function effectiveEffort() {
    if (!fixedThread) return currentEffort();
    const id = getThreadId();
    const t = activeThread();
    if (state.selectedEffort) return state.selectedEffort;
    if (id && !t) return "";
    const catalog = readModelCatalogForInstance(activePaneInstanceId());
    const model = modelForId(effectiveModelId(), { backend: activePaneBackend(), modelsList: catalog.models });
    return t?.reasoningEffort || defaultModelEffort(model, catalog.defaults?.reasoningEffort) || "";
  }

  const auxController = createSessionAuxController({
    pane,
    capabilities,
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
    goalComposerReason: opts => sendController.goalComposerReason(opts),
    getPendingReceipt: () => sendController.currentPendingReceipt(),
    canTakeFocus,
    draftSnapshot: () => sendController.draftSnapshot(),
    rememberDraft: () => sendController.rememberDraft(),
    restoreDraft: key => sendController.restoreDraft(key),
    updateComposer: opts => updateSessionComposer(opts),
    syncMainMetrics: capabilities?.recordDiagnostics === true ? () => syncComposerMetrics(metricsNode) : null,
    resetMainMetrics: capabilities?.recordDiagnostics === true ? () => resetComposerMetrics() : null,
  });

  const sendController = createSessionSendController({
    pane,
    capabilities,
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
    isOptimizationReadOnly: () => evaluateComposerBusinessReadOnly({ ...readOnlyDeps, includeUnloadedFixedThread: false }),
    activeThread,
    activePaneBackend,
    activePaneInstanceId,
    effectiveModelId,
    effectiveEffort,
    canTakeFocus,
    updateComposer: opts => updateSessionComposer(opts),
    renderPendingArea: () => auxController.renderPendingArea(),
    loadScheduledMessages: () => auxController.loadScheduledMessages(),
    onInputReset: () => {
      menuController?.resetSlashSuppression?.();
      menuController?.resetAtSuppression?.();
      quotesMentions.syncQuotesBar();
    },
    onSubmittedCleared: () => {
      approvalFocus.onSubmittedCleared();
    },
  });

  const menuController = createSessionMenuController({
    pane,
    capabilities,
    getThreadId,
    isCreating,
    getDraftKey,
    dom,
    state,
    attachments,
    lifecycleAbort,
    isDisposed,
    isReadOnly,
    isPromptReadOnly: () => evaluateComposerBusinessReadOnly({ ...readOnlyDeps, includeUnloadedFixedThread: true }),
    activeThread,
    activePaneBackend,
    activePaneInstanceId,
    goalComposerReason: opts => sendController.goalComposerReason(opts),
    hasPendingReceipt: () => sendController.hasPendingReceipt(),
    effectiveModelId,
    effectiveEffort,
    canTakeFocus,
    rememberDraft: () => sendController.rememberDraft(),
    updateComposer: opts => updateSessionComposer(opts),
    triggerCompaction: () => sendController.triggerCompaction(),
    activateOptimization: () => sendController.activateOptimization(),
    openSchedulePicker: () => auxController.openSchedulePicker(),
    getScheduleDialog: () => auxController.getScheduleDialog(),
    fitApprovalArea: () => auxController.fitApprovalArea(),
    getOpenFilePaths: target => sessionTools?.getOpenFilePaths?.(target) || [],
    getCachedChanges: target => sessionTools?.getCachedChanges?.(target) || [],
    // ARCH-003 / UI-010 单源门禁：将 sendController.evaluateActionGuards 注入 + 菜单，确保菜单与发送/定时弹窗共享同一份门禁真源。
    evaluateActionGuards: overrides => sendController.evaluateActionGuards(overrides),
  });

  mountContextUsageFor(contextInfoBtn, {
    getTokenUsage: () => {
      const t = activeThread();
      return t?.tokenUsage || (!fixedThread ? currentThreadDisplay()?.tokenUsage || null : null);
    },
    prompt,
    tooltipId: semanticIds ? "context-usage-tooltip" : "",
  });
  if (capabilities?.claudeUsage === true && claudeUsageBtn) {
    mountClaudeUsage(claudeUsageBtn, prompt);
  }
  composerTooltips || setComposerTooltips(installComposerTooltips());

  const composerScroll =
    capabilities?.composerScroll === true
      ? mountComposerScroll({
          form,
          prompt,
          messages: pane.refs?.messages,
          skillMenu,
          fileMentionMenu,
          modelMenu,
          externalGestureDriver: true,
        })
      : null;

  const approvalFocus = createComposerApprovalFocusController({
    pane,
    fixedThread,
    refs,
    draftLineBadge: elements.draftLineBadge,
    lifecycleAbort,
    composerScroll,
    isDisposed,
    isPromptReadOnly: () => evaluateComposerBusinessReadOnly({ ...readOnlyDeps, includeUnloadedFixedThread: true }),
    isComposerReady,
    canTakeFocus,
    isInComposerPass: () => viewUpdater.isInComposerPass(),
    updateSessionComposer: opts => updateSessionComposer(opts),
    syncQuotesBar: () => quotesMentions.syncQuotesBar(),
    closeSkillMenu: () => menuController.closeSkillMenu(),
    closeFileMentionMenu: () => menuController.closeFileMentionMenu(),
    fitApprovalArea: () => auxController.fitApprovalArea(),
  });

  const quotesMentions = createComposerQuotesMentionsController({
    pane,
    refs,
    state,
    composerScroll,
    isDisposed,
    isCreating,
    getThreadId,
    isPromptReadOnly: () => evaluateComposerBusinessReadOnly({ ...readOnlyDeps, includeUnloadedFixedThread: true }),
    expandComposerFromApproval: (target, opts) => approvalFocus.expandComposerFromApproval(target, opts),
    closeFileMentionMenu: () => menuController.closeFileMentionMenu(),
    rememberDraft: () => sendController.rememberDraft(),
    updateSessionComposer: opts => updateSessionComposer(opts),
  });

  const viewUpdater = createComposerViewUpdater({
    pane,
    capabilities,
    fixedThread,
    refs,
    elements,
    state,
    attachments,
    isDisposed,
    getThreadId,
    isCreating,
    getOwnerScope,
    activeThread,
    activePaneBackend,
    activePaneInstanceId,
    isPromptReadOnly: () => evaluateComposerBusinessReadOnly({ ...readOnlyDeps, includeUnloadedFixedThread: true }),
    isReadOnly,
    activeEditingQueued,
    effectiveModelId,
    effectiveEffort,
    currentSendShortcutMode,
    currentSessionSendMode,
    syncQuotesBar: disabled => quotesMentions.syncQuotesBar(disabled),
    syncApprovalDockState: payload => approvalFocus.syncApprovalDockState(payload),
    tryTransferFocus: () => approvalFocus.tryTransferFocus(),
    sendController,
    auxController,
    menuController,
  });

  function updateSessionComposer(updateOptions) {
    viewUpdater.updateSessionComposer(updateOptions);
  }

  bindComposerEditor({
    pane,
    capabilities,
    options,
    refs,
    state,
    attachments,
    lifecycleAbort,
    isDisposed,
    getThreadId,
    isCreating,
    getOwnerScope,
    getDraftKey,
    activePaneBackend,
    activePaneInstanceId,
    isPromptReadOnly: () => evaluateComposerBusinessReadOnly({ ...readOnlyDeps, includeUnloadedFixedThread: true }),
    isPaneConnected,
    isReadOnly,
    activeEditingQueued,
    currentSendShortcutMode,
    isQuotesDisabled: () => quotesMentions.isQuotesDisabled(),
    auxController,
    sendController,
    menuController,
    updateSessionComposer,
  });

  const unsubscribeSharedSettings = subscribeSharedSettings(change => {
    if (disposed) return;
    if (change?.preferences || change?.readOnlyChanged) {
      updateSessionComposer();
    }
  });

  // 初始载入草稿（有绑定键时才恢复，主面板初始处于空欢迎页不覆盖空输入）；
  // 若由 conversation-pane.js 延迟触发首次更新（等待 Object.assign(refs, ...) 完成），此处不提前执行。
  if (getDraftKey()) sendController.restoreDraft();
  if (options?.deferInitialUpdate !== true) updateSessionComposer();

  return {
    state,
    attachments,
    refs,
    composerScroll,
    observeNodes: () => [form, composerDockStage, composerArea],
    isComposerReady,
    focusComposer: approvalFocus.focusSessionComposer,
    updateComposer: updateSessionComposer,
    draftKey: getDraftKey,
    draftSnapshot: () => sendController.draftSnapshot(),
    rememberDraft: () => sendController.rememberDraft(),
    restoreDraft: key => sendController.restoreDraft(key),
    canAddQuote: quotesMentions.canAddQuote,
    addQuote: quotesMentions.addQuote,
    removeQuote: quotesMentions.removeQuote,
    clearQuotes: quotesMentions.clearQuotes,
    setQuotes: quotesMentions.setQuotes,
    canInsertFileMention: quotesMentions.canInsertFileMention,
    insertFileMention: quotesMentions.insertFileMention,
    setSelectedFileMentions: quotesMentions.setSelectedFileMentions,
    setSelectedInlineQuotes: quotesMentions.setSelectedInlineQuotes,
    focusAfterQuote: quotesMentions.focusAfterQuote,
    renderQueueArea: () => auxController.renderQueueArea(),
    renderGoalStatus: () => auxController.renderGoalStatus(),
    clearSubmittedInput: (payload, opts) => sendController.clearSubmittedInput(payload, opts),
    restoreDraftFromRecovery: (payload, opts) => sendController.restoreDraftFromRecovery(payload, opts),
    updateContextUsage: () =>
      updateContextUsageFor(contextInfoBtn, activeThread()?.tokenUsage || (!fixedThread ? currentThreadDisplay()?.tokenUsage || null : null)),
    closeMenus: opts => {
      approvalFocus.closeOverlays();
      menuController.closeMenus(opts);
    },
    closeModelMenu: () => menuController.closeModelMenu(),
    closeSkillMenu: () => menuController.closeSkillMenu(),
    closeFileMentionMenu: () => menuController.closeFileMentionMenu(),
    refitMenus: () => menuController.refitMenus(),
    fitApprovalArea: () => auxController.fitApprovalArea(),
    cancelOptimization: () => sendController.cancelPendingOptimization(),
    activateOptimization: () => sendController.activateOptimization(),
    canRetryFailedTurn: (turn, lastRealTurn, backend) => sendController.canRetryFailedTurn(turn, lastRealTurn, backend),
    isRetryingTurn: id => sendController.isRetryingTurn(id),
    retryFailedTurn: turnId => sendController.retryFailedTurn(turnId),
    sendMessage: () => sendController.sendMessage(),
    stopGeneration: () => sendController.stopGeneration(),
    syncMetrics: () => auxController.syncMetricsPolling(),
    resetMetrics: () => auxController.resetMetrics(),
    onRebind: opts => {
      menuController.resetSlashSuppression();
      menuController.resetAtSuppression();
      menuController.closeMenus();
      approvalFocus.onRebind();
      sendController.onRebind(opts);
      auxController.onRebind();
    },
    onThreadLoaded: () => {
      updateSessionComposer();
      if (!auxController.isScheduledLoaded() && pane.visible) void auxController.loadScheduledMessages();
    },
    onQueueSnapshotApplied: detail => auxController.onQueueSnapshotApplied?.(detail) || null,
    onRequestsChanged: () => {
      auxController.invalidateApprovalSignature();
      auxController.renderApprovals();
      updateSessionComposer();
    },
    onAsyncQuestionsChanged: () => {
      auxController.invalidateApprovalSignature();
      auxController.renderApprovals();
      updateSessionComposer();
    },
    onScheduledMessagesChanged: () => {
      void auxController.loadScheduledMessages();
    },
    onModelsUpdated: () => {
      updateSessionComposer();
      menuController.onModelsUpdated();
    },
    onSkillsUpdated: scope => menuController.onSkillsUpdated(scope),
    onReceiptChanged: () => {
      auxController.renderPendingArea();
      updateSessionComposer();
    },
    onApprovalChanged: () => {
      auxController.invalidateApprovalSignature();
      auxController.renderApprovals();
      if (pane.visible) updateSessionComposer();
      pane.syncTabState(true);
    },
    onResize: () => {
      resizeEditorInput(prompt);
      menuController.refitMenus();
      composerTooltips?.reposition?.(metricsNode);
    },
    onHidden: () => {
      approvalFocus.onHidden();
      // 通过 overlay-coordinator 按 ownerPaneId 精准关闭当前面板归属浮层（含引用预览），绝不跨面板误关主面板预览。
      menuController.closeOwnedOverlays("owner-hidden");
      auxController.cancelOwnedQueueDrag?.();
      auxController.stopGoalLiveTimer?.();
      auxController.resetMetrics();
    },
    onVisible: () => {
      updateSessionComposer();
      if (session?.capabilities?.scheduledMessages === true) void auxController.loadScheduledMessages();
    },
    onPageHidden: () => {
      approvalFocus.onPageHidden();
      auxController.stopGoalLiveTimer?.();
      auxController.resetMetrics();
    },
    onPageVisible: () => {
      if (pane.visible) {
        updateSessionComposer();
        if (session?.capabilities?.scheduledMessages === true) void auxController.loadScheduledMessages();
      }
    },
    dispose: () => {
      if (disposed) return;
      disposed = true;
      if (!pane.primaryMain) setPaneEditingQueuedMessage(pane, null);
      unsubscribeSharedSettings();
      approvalFocus.dispose();
      // menuController.dispose() 内部经 closeOwnedOverlays("owner-disposed") 按 ownerPaneId 精准关闭归属浮层。
      menuController.dispose();
      lifecycleAbort.abort();
      composerScroll?.dispose?.();
      auxController.dispose();
      sendController.dispose();
      attachments.clear({ resetDisabled: true });
      attachments.dispose();
      prompt.destroyEditor?.();
      composerArea.remove();
    },
  };
}
