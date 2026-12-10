// 统一可实例化会话输入区工厂（SessionComposer）：
// 主会话与侧边会话面板运行完全同一份内核代码，通过 capabilities 装配可选能力
// （新建项目与实例选择、权限选择、Claude 用量、移动端滚动折叠、排队编辑、输入预热、后台任务描边），
// 并按面板实例独立持有附件控制器、输入状态、浮层归属与 AbortController 生命周期。

import {
  LONG_PASTE_TEXT_THRESHOLD, createComposerAttachmentsController
} from "../../attachments.js";
import { normalizeBackgroundTasks } from "../../background-tasks.js";
import { prepareRemoteTunnelAccess } from "../../channels.js";
import { formatReasoningEffortLabel } from "../../display-labels.js";
import { permissionOptions } from "../../permissions.js";
import { isAndroidContainer } from "../../platform.js";
import { createWorkspaceBranch } from "../../session-files.js";
import { loadModels } from "../../core/actions.js";
import { registerOverlay } from "../../core/overlay-coordinator.js";
import { canPaneTakeFocus, setFocusedConversationPane } from "../../core/pane-registry.js";
import { connected, pageLeaving, session, sidebar } from "../../core/state.js";
import { randomId } from "../../core/util.js";
import { createButton } from "../../ui/button.js";
import { copyRichContent, copyText } from "../../ui/clipboard.js";
import { button, element } from "../../ui/dom.js";
import { icon, promptOptimizationIcon } from "../../ui/icons.js";
import { notice } from "../../ui/notice.js";
import { activePopup, closePopup } from "../../ui/popup.js";
import { selectControl, setSelectValue } from "../../ui/select.js";
import { composerTooltips, installComposerTooltips, setComposerTooltips } from "../../ui/tooltip.js";
import {
  cancelQuestionAutoAdvance, closeApprovalDeckOverlays, expandComposerForApprovalEditing,
  getApprovalPanelMode, hasActiveApprovalRequests, resetApprovalPanelState, setApprovalPanelMode
} from "../approval-deck.js";
import { compactionInProgress, compactionLocked, compactionQueueSendReason, currentCompaction } from "../conversation/compaction.js";
import { receiptActivityForPayload, receiptActivityForThread } from "../conversation/receipt-context.js";
import { isSessionMissing, resolveSessionComposerMode } from "../conversation/session-model.js";
import { antigravityUnsupportedGoalControl, goalComposerPlaceholder } from "../goal/state.js";
import { isElvesClient } from "../main-navigation.js";
import { openImagePreview } from "../messages/media-state.js";
import { editingMessage, queuedEditSubmittingAction } from "../messages/message-edit.js";
import {
  maybeEditLastQueuedMessageFromKeydown, undoQueuedMessageEdit
} from "../queue/queued-edit.js";
import { editingQueuedMessage, getPaneEditingQueuedMessage, setPaneEditingQueuedMessage } from "../queue/state.js";
import { antigravityCommandSupported, claudeCommandSupported } from "../session/action-capabilities.js";
import {
  activeBackend, backendCapability, backendConnected, claudeNativeQueue, conversationBackend, privateInputScope,
  queueCapability, threadReadOnly, threadReadOnlyMessage
} from "../session/capabilities.js";
import { recordRuntimeDiagnostic, stream } from "../session/connection-state.js";
import {
  activeInstanceId, conversationInstanceId, newChatBackendOptions, sessionInstanceEnabled,
  threadInstanceConfirmed
} from "../session/instances.js";
import { relatedSessionView } from "../session/related-state.js";
import { sideThreadExpired } from "../session/related.js";
import { currentThreadDisplay } from "../session/thread-cache.js";
import { sessionMenu, sessionTools } from "../shell-state.js";
import { threadDeletionLocked } from "../sidebar/deletion-state.js";
import { mountClaudeUsage } from "./claude-usage.js";
import { mountComposerScroll, syncComposerMetrics } from "./composer.js";
import {
  formatSendShortcutLabels, isAppleTouchShortcutPlatform, isOpenableSkillPath, isSideThreadExpired,
  isThreadOwnedElsewhere, isTouchOnlyShortcutEnvironment, normalizeSendShortcut, normalizeSkillFilePath,
  parsePastedCodexSkills, parsePastedInlineMentionsFromHtml, resolveEffectiveSessionSendMode,
  resolveSendShortcutAction, resolveTypedGoalPrefix, supportsSessionGoalComposer
} from "./composer-rules.js";
import { sharedSettingsState, subscribeSharedSettings } from "../settings/shared-state.js";
import { creationInstanceId, creationProject } from "./creation-state.js";
import { newDraftKey } from "./drafts.js";
import {
  MAX_FILE_MENTIONS, normalizeFileMentionPath, parseFileMentionPath
} from "./file-mentions.js";
import { mountContextUsageFor, resetComposerMetrics, updateContextUsageFor } from "./metrics.js";
import { claudePendingSetting, modelForId, readModelCatalogForInstance } from "./model-catalog.js";
import { currentEffort, currentModelId } from "./model-choice.js";
import { changeCreationBackend, changeCreationProject } from "./new-chat.js";
import {
  defaultModelEffort, modelDefaults, modelLoadError, models, modelsLoadedAt, modelsPromise
} from "./options-state.js";
import { changeComposerPermissions, loadInstancePermissionCatalog } from "./permissions.js";
import { configurePromptEditor } from "./prompt-edit-history.js";
import {
  blurPromptForApproval, composerPrompt, focusPromptEditor, focusPromptEnd,
  getPromptPmView, insertPmFileMentionAtCaret, insertPmInlineQuoteAtCaret,
  pastePmCodexSkills, pastePmInlineMentions, promptPlainText, promptSelection, removePmInlineQuoteById,
  resizeEditorInput, resolvePromptSelectionRange, serializePromptSelectionForClipboard,
  skillIdentity, syncSelectedSkillsFromPrompt, writePromptContent
} from "./prompt-editor.js";
import { scheduledTimeLabel } from "./scheduled-state.js";
import { composerDiagnosticState, queuedEditHasOriginalImages, sendSyncSatisfied, setComposerDiagnosticState } from "./send-state.js";
import { catalogNeedsRefresh, globalSkillChoices, skillCatalogs, skillChoices } from "./skill-catalog.js";
import { warmSessionOnInput } from "./warm.js";
import {
  MAX_INLINE_QUOTES, MAX_TOTAL_QUOTE_CHARS, addQuoteToList, isGoalSlashPrompt,
  isInlineQuoteCandidate, normalizeQuoteInput, totalQuoteChars
} from "../quotes/model.js";
import { openQuotePreviewPopover, renderComposerQuotesBar } from "../quotes/render.js";
import { syncMobileQuoteDock } from "../quotes/toolbar.js";
import { createSessionAuxController } from "./session-aux-controller.js";
import { createSessionMenuController } from "./session-menu-controller.js";
import { createSessionSendController } from "./session-send-controller.js";

// 纯锁定态：发送按钮禁用且无快捷键弹窗提示需求，按发送快捷键时直接静默阻断；
// 其余前置校验提示态（如 goal / project-required / images-loading / fast-saving / permissions-saving / pending-receipt /
// compaction-* / images-unsupported / files-unsupported / claude-running 及队列编辑下的 empty）
// 放行交由 sendSessionMessage() / submitQueuedMessageEdit() 内部前置校验弹 notice(...) 并阻断。
const SILENT_KEY_BLOCKED_STATES = new Set([
  "offline",
  "read-only",
  "busy",
  "stopping",
  "delete",
  "backend-disabled",
  "message-edit",
  "queue-edit-loading",
  "thread-not-loaded",
  "claude-models"
]);

export function createSessionComposer(pane, capabilities = pane.capabilities || {}, options = {}) {
  const semanticIds = capabilities?.semanticIds === true;
  const fixedThread = capabilities?.fixedThread === true;
  const initialOwnerScope = privateInputScope(session);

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
    compactingSubmit: false
  };

  let disposed = false;
  let inComposerPass = false;
  let lastApprovalHasRequests = false;
  const lifecycleAbort = new AbortController();
  const currentSendShortcutMode = () => normalizeSendShortcut(sharedSettingsState.settings?.sendShortcut);
  const currentSessionSendMode = () => sharedSettingsState.settings?.sessionSendMode || "queue";
  const unsubscribeSharedSettings = subscribeSharedSettings(change => {
    if (disposed) return;
    if (change?.preferences || change?.readOnlyChanged) {
      updateSessionComposer();
    }
  });
  let focusPending = false;
  let updatingComposer = false;
  let pendingComposerUpdate = null;

  const getThreadId = () => pane.threadId || "";
  const isCreating = () => capabilities?.allowCreating === true && pane.creating === true;
  const getOwnerScope = () => (fixedThread && initialOwnerScope ? initialOwnerScope : privateInputScope(session));
  const isDisposed = () => disposed;
  const isScopeValid = () => {
    const scope = getOwnerScope();
    return !disposed && !pageLeaving && !!scope && privateInputScope(session) === scope;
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
  const getDraftKey = () => isCreating()
    ? newDraftKey(creationProject, activePaneBackend(), activePaneInstanceId())
    : (getThreadId() || "");
  const isMissing = () => isSessionMissing(pane.state.lifecycle);
  // 业务只读（不含短暂/持续断网）：用户要求手机端 Wi-Fi 切换和断线波动不能直接踢焦收起软键盘
  // 或将断线误显示为“当前会话仅支持只读查看”；发送、停止、审批及联机写入仍由 isReadOnly() 与 !connected 严格保护。
  const isPromptReadOnly = () => {
    if (isCreating()) return !session || session.readOnly === true || threadReadOnly("");
    const id = getThreadId();
    if (!id) return !session || threadReadOnly("");
    const t = activeThread();
    return isMissing() || (fixedThread && !t) || t?.sideThreadClosed === true
      || (t?.ephemeral !== false && isSideThreadExpired(t))
      || isThreadOwnedElsewhere(t) || threadReadOnly(id);
  };
  // 提示词优化的只读拦截排除侧边面板尚未完成首次加载的短暂 (fixedThread && !t) 态，
  // 避免重开侧边会话标签时把后台仍在执行的优化误判为只读取消。
  const isOptimizationReadOnly = () => {
    if (isCreating()) return !session || session.readOnly === true || threadReadOnly("");
    const id = getThreadId();
    if (!id) return !session || threadReadOnly("");
    const t = activeThread();
    return isMissing() || t?.sideThreadClosed === true
      || (t?.ephemeral !== false && isSideThreadExpired(t))
      || isThreadOwnedElsewhere(t) || threadReadOnly(id);
  };
  const isPaneConnected = () => (pane.primaryMain
    ? connected
    : (typeof backendConnected === "function" ? backendConnected(activePaneBackend()) : connected));
  const isReadOnly = () => !isPaneConnected() || isPromptReadOnly();
  const isComposerReady = () => {
    if (disposed || !pane.visible || document.hidden || pageLeaving || isMissing() || isPromptReadOnly()) return false;
    if (!isCreating() && !getThreadId()) return false;
    return prompt.isConnected && !prompt.disabled
      && !prompt.closest("[hidden],[inert]") && !document.querySelector("dialog[open]");
  };
  const canTakeFocus = () => canPaneTakeFocus(pane, prompt);

  // 构建可写会话输入区统一同构 DOM（main 与 side 共享完全一致的容器与控件层次，按 capabilities 条件装配专属控件）
  const composerArea = element("div", "composer-area");
  // 用户要求问答与审核弹窗迁移至底部文档流避免遮挡正文，且问答（展开与收起）叠在消息队列上方、审核避让消息队列；
  // .composer-dock-stage 统一承接审批/问答区与队列附属区，便于在问答态以 CSS Grid 同格叠放、审核态纵向避让。
  const composerDockStage = element("div", "composer-dock-stage");
  const composerContext = element("div", "composer-context");
  const composerAnchor = element("div", "composer-anchor");

  const queuedArea = element("div", "queued-area");
  queuedArea.setAttribute("aria-label", "排队消息");
  queuedArea.hidden = true;

  const scheduledArea = element("div", "scheduled-area");
  scheduledArea.setAttribute("role", "list");
  scheduledArea.setAttribute("aria-label", "定时消息");
  scheduledArea.hidden = true;

  const goalArea = element("div", "goal-area");
  goalArea.setAttribute("aria-label", "会话目标");
  goalArea.hidden = true;

  composerContext.append(queuedArea, scheduledArea, goalArea);

  const pendingArea = element("div", "pending-area");
  pendingArea.setAttribute("aria-live", "polite");

  let projectSelectSlot = null;
  let projectSelect = null;
  let clearProjectBtn = null;
  let branchBadge = null;
  let backendSelect = null;
  if (capabilities?.allowCreating === true) {
    projectSelectSlot = element("div", "new-chat-project");
    if (semanticIds) projectSelectSlot.id = "project-select-slot";
    projectSelectSlot.hidden = true;
    projectSelect = selectControl(semanticIds ? "project-select" : "", "新会话项目", [], "", "new-chat-project-select", selected =>
      [...(selected?.value ? [icon("folder")] : []), element("span", "select-label", selected?.label || "不在项目中工作")]);
    projectSelect.searchMode = "auto";
    // 用户要求项目搜索按数量自动显示；PC 在打开时有搜索框才直接聚焦，少量选项与触屏继续聚焦选项。
    projectSelect.selectFocusSearch = () => !isAndroidContainer()
      && (isElvesClient() || matchMedia("(hover: hover) and (pointer: fine)").matches);
    projectSelect.popupClassName = "project-picker-popup";
    projectSelect.popupDirection = "up";
    projectSelect.popupWidth = 400;
    projectSelect.popupMaxHeight = 400;
    const projectControl = element("div", "new-chat-project-control");
    clearProjectBtn = button("", "不在项目中工作", () => {
      if (projectSelect.disabled || !projectSelect.value) return;
      closePopup();
      setSelectValue(projectSelect, "");
      projectSelect.dispatchEvent(new Event("change", { bubbles: true }));
      projectSelect.focus();
    }, "new-chat-project-clear");
    if (semanticIds) clearProjectBtn.id = "clear-new-chat-project";
    clearProjectBtn.hidden = true;
    clearProjectBtn.append(icon("closeCircle"));
    projectControl.append(projectSelect, clearProjectBtn);
    branchBadge = createWorkspaceBranch();
    if (semanticIds) branchBadge.id = "new-chat-branch";
    branchBadge.classList.add("new-chat-branch");
    branchBadge.setAttribute("aria-live", "polite");
    // 用户要求类型按钮去掉箭头、保留品牌图标和名称；列表中的两类会话也共用相同标识。
    backendSelect = selectControl(semanticIds ? "new-chat-backend" : "", "会话实例",
      newChatBackendOptions(),
      creationInstanceId, "new-chat-backend", selected => {
        if (!selected) return [element("span", "select-label", "暂无可用会话实例")];
        const mark = icon(selected.icon);
        mark.classList.add(`backend-icon-${selected.backend}`);
        return [mark, element("span", "select-label", selected.label)];
      });
    backendSelect.popupClassName = "backend-picker-popup";
    backendSelect.popupDirection = "up";
    // 类型菜单原先使用非搜索菜单的 200px 宽度；用户要求将它作为最小宽度，内容较长时自然撑开。
    backendSelect.popupWidth = 200;
    backendSelect.popupAutoWidth = true;
    // 用户指定入口位于分支右侧，仅新建时可选；已有会话不渲染后端切换入口。
    projectSelectSlot.append(projectControl, branchBadge, backendSelect);
  }

  const approvalArea = element("div", "approval-area");
  approvalArea.setAttribute("aria-live", "polite");
  approvalArea.setAttribute("aria-label", "待处理审批与问答");

  const expiredBanner = element("div", "side-thread-expired-banner");
  expiredBanner.setAttribute("role", "status");
  expiredBanner.hidden = true;
  const expiredTitle = element("strong", "", "侧边会话已过期");
  const expiredDesc = element("span", "", "该会话已结束，当前仅可查看已保留的消息。");
  expiredBanner.append(expiredTitle, expiredDesc);

  // 用户要求参考 Codex 的占用提示，只提供重试，不提供“创建聊天分叉”；Claude 会话在各端另有“关闭其他占用”。
  // 标题使用“已在另一个应用中打开”，明确会话当前已被占用，而非提示执行打开操作。
  const ownershipBanner = element("div", "thread-ownership-banner");
  ownershipBanner.setAttribute("role", "status");
  ownershipBanner.setAttribute("aria-live", "polite");
  ownershipBanner.hidden = true;
  const ownershipIcon = element("span", "thread-ownership-icon");
  ownershipIcon.setAttribute("aria-hidden", "true");
  ownershipIcon.append(icon("lock"));
  const ownershipCopy = element("div", "thread-ownership-copy");
  ownershipCopy.append(
    element("strong", "", "已在另一个应用中打开"),
    element("span", "", capabilities?.ownershipDescription || "请先在那边关闭会话，才能在这里继续。")
  );
  const ownershipActions = element("div", "thread-ownership-actions");
  const ownershipBtnVariant = capabilities?.ownershipButtonVariant === "secondary" ? "secondary" : "text";
  const ownershipRetryBtn = createButton({
    label: "重试",
    accessibleLabel: "重试检查会话占用状态",
    variant: ownershipBtnVariant,
    size: "sm",
    className: ownershipBtnVariant === "text" ? "text-button" : "",
    onClick: () => void sendController.retryOwnership()
  });
  ownershipRetryBtn.setAttribute("aria-busy", "false");
  // 用户要求在重试按钮右侧提供“关闭其他占用”，让用户不必知道是哪个应用占用也能继续；Claude 会话在本机客户端、网页、手机和 Android 都显示（见 threadReleasableElsewhere）。
  const ownershipReleaseBtn = createButton({
    label: "关闭其他占用",
    accessibleLabel: "关闭其他应用对该会话的占用",
    variant: ownershipBtnVariant,
    size: "sm",
    className: ownershipBtnVariant === "text" ? "text-button danger-text" : "",
    onClick: () => void sendController.releaseOwnership()
  });
  ownershipReleaseBtn.setAttribute("aria-busy", "false");
  ownershipReleaseBtn.hidden = true;
  ownershipActions.append(ownershipRetryBtn, ownershipReleaseBtn);
  ownershipBanner.append(ownershipIcon, ownershipCopy, ownershipActions);

  const skillMenuId = semanticIds ? "skill-menu" : `pane-skill-menu-${pane.id || randomId()}`;
  const fileMentionMenuId = semanticIds ? "file-mention-menu" : `pane-file-mention-menu-${pane.id || randomId()}`;
  const form = element("form", "composer");
  const composerInput = element("div", "composer-input");
  const composerInputContent = element("div", "composer-input-content");
  const prompt = element("div", "prompt-editor");
  prompt.contentEditable = "true";
  prompt.spellcheck = true;
  prompt.setAttribute("role", "textbox");
  prompt.setAttribute("aria-multiline", "true");
  prompt.setAttribute("aria-label", capabilities?.promptAriaLabel || "消息输入");
  prompt.setAttribute("aria-autocomplete", "list");
  prompt.setAttribute("aria-controls", skillMenuId);
  prompt.setAttribute("aria-expanded", "false");
  prompt.dataset.placeholder = capabilities?.promptPlaceholder || "给 Codex 发送消息，输入 / 选择命令或 Skill…";
  // 用户拍板 OPT-011（第 2 项）及 2026-12-08 方案 B：
  // 编辑框顶部采用「外部上传图片/文件（.composer-attachments）在上、引用胶囊栏（.composer-context-bar）在下、纯 8px 留白无内部分隔线」，
  // 两者保持物理分离、清空引用不误删上传附件。同步核对：下方 attachments.root 挂载处与 style.css。
  const quotesBar = element("div", "composer-context-bar");
  quotesBar.hidden = true;
  const draftLineBadge = element("span", "composer-draft-badge");
  draftLineBadge.setAttribute("aria-hidden", "true");
  composerInputContent.append(quotesBar, prompt, draftLineBadge);
  composerInput.append(composerInputContent);

  const toolbar = element("div", "composer-toolbar");
  const controls = element("div", "composer-controls");

  const addBtn = element("button", "icon-button composer-add-button");
  addBtn.type = "button";
  addBtn.setAttribute("aria-label", "添加附件或会话操作");
  addBtn.setAttribute("aria-haspopup", "menu");
  addBtn.setAttribute("aria-expanded", "false");
  addBtn.append(icon("plus"));

  let permissionsBtn = null;
  if (capabilities?.permissions === true) {
    // 用户要求权限紧邻“+”；小屏只展示图标，空白由此入口后的自动外边距吸收。
    permissionsBtn = selectControl(semanticIds ? "permission-button" : "", "选择会话权限", permissionOptions("codex"), "configured",
      "permission-button", selected => [icon(selected?.icon || "shield"),
        element("span", "permission-button-label", selected?.shortLabel || selected?.label || "权限"), icon("chevron")]);
    // 实际模式尚未确认时保持占位，不自动选中列表第一项，也不为占位增加特殊权限选项。
    permissionsBtn.selectAllowEmpty = true;
    permissionsBtn.popupDirection = "up";
    permissionsBtn.popupClassName = "composer-permissions-popup";
  }

  const optimizeBtn = element("button", "icon-button prompt-optimize-button");
  optimizeBtn.type = "button";
  optimizeBtn.setAttribute("aria-label", "优化提示词");
  optimizeBtn.setAttribute("aria-busy", "false");
  optimizeBtn.disabled = true;
  // 提示词优化在普通、加载及完成状态都保留与 / 菜单相同的彩色图标，再次点击仍恢复原文。
  optimizeBtn.append(promptOptimizationIcon());

  const contextInfoBtn = element("button", "context-info muted");
  contextInfoBtn.type = "button";
  contextInfoBtn.setAttribute("aria-label", "查看上下文用量");
  contextInfoBtn.setAttribute("aria-expanded", "false");
  if (semanticIds) contextInfoBtn.setAttribute("aria-controls", "context-usage-tooltip");

  const fastBtn = element("button", "icon-button fast-button");
  fastBtn.type = "button";
  fastBtn.setAttribute("aria-label", "开启本会话 Fast");
  fastBtn.setAttribute("aria-pressed", "false");
  fastBtn.setAttribute("aria-busy", "false");
  fastBtn.disabled = true;
  fastBtn.hidden = true;
  fastBtn.innerHTML = '<span class="fast-bolt" aria-hidden="true"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M13 2 3 14h8l-1 8 11-12h-8V2Z"/></svg></span>';

  const modelBtn = element("button", "text-button model-button", capabilities?.modelButtonInitialLabel || "选择模型");
  modelBtn.type = "button";
  modelBtn.setAttribute("aria-label", "选择模型与思考深度");
  modelBtn.setAttribute("aria-haspopup", "menu");
  modelBtn.setAttribute("aria-expanded", "false");
  // 复合模型菜单显式使用公共搜索参数，不能由渲染器默认给其他菜单开启搜索。
  modelBtn.searchMode = "auto";
  if (semanticIds) modelBtn.setAttribute("aria-controls", "model-settings");

  controls.append(addBtn, ...(permissionsBtn ? [permissionsBtn] : []), optimizeBtn, contextInfoBtn, fastBtn, modelBtn);

  const sendWrap = element("div", "composer-send");
  const sendStatus = element("span", "composer-send-status");
  sendStatus.setAttribute("role", "status");
  sendStatus.setAttribute("aria-live", "polite");
  const sendBtn = element("button", "send-button");
  sendBtn.type = "submit";
  sendBtn.setAttribute("aria-label", "发送消息");
  sendBtn.append(icon("arrowUp"));
  sendWrap.append(sendStatus, sendBtn);

  toolbar.append(controls, sendWrap);

  const modelMenu = element("div", "composer-popover ui-menu model-settings");
  modelMenu.setAttribute("role", "menu");
  modelMenu.setAttribute("aria-label", "模型与思考深度");
  if (capabilities?.floatingModelPopover === true && typeof modelMenu.showPopover === "function") {
    // 使用原生 Top Layer（popover="manual"）脱离 .workspace-reader 的 isolation: isolate，
    // 确保窄面板向左越界展开时不被主区审批卡、侧栏或主导航遮挡，同时保留 DOM 归属以供焦点与点击判定。
    modelMenu.setAttribute("popover", "manual");
  }
  modelMenu.hidden = true;
  modelMenu.inert = true;

  const skillMenu = element("div", "composer-popover ui-menu skill-menu");
  skillMenu.id = skillMenuId;
  skillMenu.setAttribute("role", "listbox");
  skillMenu.setAttribute("aria-label", "命令与 Skill");
  skillMenu.hidden = true;
  skillMenu.inert = true;

  const fileMentionMenu = element("div", "composer-popover ui-menu file-mention-menu");
  fileMentionMenu.id = fileMentionMenuId;
  fileMentionMenu.setAttribute("role", "listbox");
  fileMentionMenu.setAttribute("aria-label", "工作区文件与目录");
  fileMentionMenu.hidden = true;
  fileMentionMenu.inert = true;

  form.append(composerInput, toolbar, modelMenu, skillMenu, fileMentionMenu);

  const metricsNode = element("span", "composer-metrics");
  metricsNode.tabIndex = 0;
  metricsNode.setAttribute("aria-label", "会话 Token 统计");
  metricsNode.hidden = true;

  let claudeUsageBtn = null;
  if (capabilities?.claudeUsage === true) {
    claudeUsageBtn = element("button", "claude-usage");
    claudeUsageBtn.type = "button";
    claudeUsageBtn.setAttribute("aria-label", "查看 Claude 账号信息");
    claudeUsageBtn.setAttribute("aria-controls", "claude-usage-tooltip");
    claudeUsageBtn.setAttribute("aria-expanded", "false");
    claudeUsageBtn.hidden = true;
  }

  // 仅静态 HTML 属性（供独立样式表与 aria-controls 语义引用）；所有 JS 交互均走实例 refs，零全局 #id 查找。
  if (semanticIds) {
    queuedArea.id = "queued-area";
    scheduledArea.id = "scheduled-area";
    goalArea.id = "goal-area";
    pendingArea.id = "pending-area";
    approvalArea.id = "approval-area";
    expiredBanner.id = "side-thread-expired";
    ownershipBanner.id = "thread-ownership";
    ownershipIcon.id = "thread-ownership-icon";
    ownershipRetryBtn.id = "thread-ownership-retry";
    ownershipReleaseBtn.id = "thread-ownership-release";
    form.id = "composer";
    prompt.id = "prompt";
    addBtn.id = "composer-add";
    optimizeBtn.id = "prompt-optimize";
    contextInfoBtn.id = "context-info";
    fastBtn.id = "fast-button";
    modelBtn.id = "model-button";
    sendStatus.id = "send-status";
    sendBtn.id = "send";
    modelMenu.id = "model-settings";
    metricsNode.id = "session-metrics";
    if (claudeUsageBtn) claudeUsageBtn.id = "claude-usage";
  }

  composerDockStage.append(approvalArea, composerContext);
  composerAnchor.append(
    expiredBanner, ownershipBanner, form, metricsNode,
    ...(claudeUsageBtn ? [claudeUsageBtn] : [])
  );
  composerArea.append(
    composerDockStage, pendingArea,
    ...(projectSelectSlot ? [projectSelectSlot] : []),
    composerAnchor
  );
  pane.root.append(composerArea);

  const attachments = createComposerAttachmentsController({
    form,
    prompt,
    onChange: () => { sendController.rememberDraft(); updateSessionComposer(); },
    notice,
    onPreview: (trigger, img) => openImagePreview(trigger, img),
    allowUnifiedStagedInputs: () => session?.capabilities?.unifiedStagedInputs === true,
    allowStagedVideoPreview: () => session?.capabilities?.stagedVideoPreview === true,
    allowFileInputs: () => session?.capabilities?.localFileInput === true,
    prepareAccess: prepareRemoteTunnelAccess,
    allowDesktopImages: () => session?.capabilities?.desktopCodexImageInput === true && activePaneBackend() === "codex",
    canReadDesktopImages: () => session?.capabilities?.desktopCodexImageInput === true,
    canFocus: canTakeFocus,
    focusPrompt: ({ intent = "passive-restore", requireFocusGuard = true } = {}) =>
      focusPromptEditor(prompt, { intent, canTakeFocus, requireFocusGuard }),
    rootId: semanticIds ? "composer-attachments" : "",
    inputId: semanticIds ? "composer-image-input" : ""
  });

  const attachmentNote = element("small", "attachment-support-note", "");
  if (semanticIds) attachmentNote.id = "attachment-support-note";
  attachmentNote.hidden = true;
  // 用户拍板（2026-12-08，方案 B）：图片/文件附件固定排在引用胶囊上方，提示行紧贴引用栏下方与正文上方。
  if (attachments.root) quotesBar.before(attachments.root);
  quotesBar.after(attachmentNote);

  const refs = {
    composerArea,
    composerDockStage,
    composerContext,
    composerAnchor,
    composerInput,
    form,
    prompt,
    addBtn,
    permissionsBtn,
    optimizeBtn,
    contextInfoBtn,
    fastBtn,
    modelBtn,
    modelMenu,
    skillMenu,
    skillMenuId,
    fileMentionMenu,
    fileMentionMenuId,
    sendStatus,
    sendBtn,
    ownershipBanner,
    ownershipIcon,
    ownershipRetryBtn,
    ownershipReleaseBtn,
    expiredBanner,
    queuedArea,
    scheduledArea,
    goalArea,
    pendingArea,
    approvalArea,
    metricsNode,
    claudeUsageBtn,
    projectSelectSlot,
    projectSelect,
    clearProjectBtn,
    branchBadge,
    backendSelect,
    attachmentNote,
    attachmentsRoot: attachments.root,
    quotesBar
  };

  const activeEditingQueued = () => (capabilities?.queuedEdit === true
    ? (typeof getPaneEditingQueuedMessage === "function" ? getPaneEditingQueuedMessage(pane) : editingQueuedMessage)
    : null);

  function effectiveModelId() {
    if (!fixedThread) return currentModelId();
    const id = getThreadId();
    const t = activeThread();
    if (state.selectedModel) return state.selectedModel;
    if (id && !t) return "";
    const catalog = typeof readModelCatalogForInstance === "function"
      ? readModelCatalogForInstance(activePaneInstanceId())
      : { models, defaults: modelDefaults };
    return t?.model || catalog.defaults?.model || catalog.models?.[0]?.model || "";
  }

  function effectiveEffort() {
    if (!fixedThread) return currentEffort();
    const id = getThreadId();
    const t = activeThread();
    if (state.selectedEffort) return state.selectedEffort;
    if (id && !t) return "";
    const catalog = typeof readModelCatalogForInstance === "function"
      ? readModelCatalogForInstance(activePaneInstanceId())
      : { models, defaults: modelDefaults };
    const model = modelForId(effectiveModelId(), { backend: activePaneBackend(), modelsList: catalog.models });
    return t?.reasoningEffort || defaultModelEffort(model, catalog.defaults?.reasoningEffort) || "";
  }

  const PENDING_FOCUS_DOC_EVENTS = ["pointerdown", "keydown", "beforeinput", "compositionstart", "visibilitychange"];
  const PENDING_FOCUS_WIN_EVENTS = ["blur", "pagehide"];

  function cancelPendingFocus() {
    if (!focusPending) return;
    focusPending = false;
    for (const name of PENDING_FOCUS_DOC_EVENTS) document.removeEventListener(name, cancelPendingFocus, true);
    if (typeof window !== "undefined") {
      for (const name of PENDING_FOCUS_WIN_EVENTS) window.removeEventListener?.(name, cancelPendingFocus);
    }
  }

  function tryTransferFocus() {
    if (!focusPending || !isComposerReady()) return;
    cancelPendingFocus();
    // 当前面板存在展开态问答/审核弹窗时，不得因切换会话/侧边标签程序性抢焦把刚加载的卡片压扁成胶囊。
    if (form.classList.contains("is-compact-for-approval")) return;
    if (document.hasFocus?.() === false) return;
    // 用户要求通过快捷键创建、菜单打开、点击侧边标签或重新展开侧边面板时，输入框就绪后自动切入侧边编辑区；
    // PC 端主/侧会话并排可见，此处属于显式跨面板切焦，不能沿用被动防抢焦守卫 canPaneTakeFocus 拦截原主面板焦点。
    // 可见/可编辑/无弹窗/非审批紧凑态由 isComposerReady() 与上方判断校验，等待期间的新交互由 cancelPendingFocus() 取消。
    if (focusPromptEnd(prompt, { allowEmpty: true })
        || focusPromptEditor(prompt, { intent: "passive-restore", requireFocusGuard: false, requireActiveAfterFocus: true })) {
      if (typeof setFocusedConversationPane === "function") setFocusedConversationPane(pane);
    }
  }

  function focusSessionComposer({ allowEmpty = true } = {}) {
    if (disposed || !pane.visible) return false;
    if (!fixedThread) {
      return canTakeFocus() ? focusPromptEnd(prompt, { allowEmpty }) : false;
    }
    cancelPendingFocus();
    focusPending = true;
    for (const name of PENDING_FOCUS_DOC_EVENTS) document.addEventListener(name, cancelPendingFocus, true);
    if (typeof window !== "undefined") {
      for (const name of PENDING_FOCUS_WIN_EVENTS) window.addEventListener?.(name, cancelPendingFocus);
    }
    tryTransferFocus();
    return true;
  }

  const dom = {
    form, prompt, addBtn, permissionsBtn, optimizeBtn, contextInfoBtn, fastBtn, modelBtn,
    modelMenu, skillMenu, skillMenuId, fileMentionMenu, fileMentionMenuId,
    ownershipRetryBtn, ownershipReleaseBtn, queuedArea,
    scheduledArea, goalArea, pendingArea, approvalArea, metricsNode, claudeUsageBtn, projectSelect
  };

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
    goalComposerReason: options => sendController.goalComposerReason(options),
    getPendingReceipt: () => sendController.currentPendingReceipt(),
    canTakeFocus,
    draftSnapshot: () => sendController.draftSnapshot(),
    rememberDraft: () => sendController.rememberDraft(),
    restoreDraft: key => sendController.restoreDraft(key),
    updateComposer: options => updateSessionComposer(options),
    syncMainMetrics: capabilities?.recordDiagnostics === true ? () => syncComposerMetrics(metricsNode) : null,
    resetMainMetrics: capabilities?.recordDiagnostics === true ? () => resetComposerMetrics() : null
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
    isOptimizationReadOnly,
    activeThread,
    activePaneBackend,
    activePaneInstanceId,
    effectiveModelId,
    effectiveEffort,
    canTakeFocus,
    updateComposer: options => updateSessionComposer(options),
    renderPendingArea: () => auxController.renderPendingArea(),
    loadScheduledMessages: () => auxController.loadScheduledMessages(),
    onInputReset: () => {
      menuController?.resetSlashSuppression?.();
      menuController?.resetAtSuppression?.();
      syncQuotesBar();
    },
    onSubmittedCleared: () => {
      if (hasActiveApprovalRequests(approvalArea) && getApprovalPanelMode(approvalArea) === "composer-focus") {
        blurPromptForApproval(prompt);
        setApprovalPanelMode(approvalArea, "card");
      }
    }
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
    isPromptReadOnly,
    activeThread,
    activePaneBackend,
    activePaneInstanceId,
    goalComposerReason: options => sendController.goalComposerReason(options),
    hasPendingReceipt: () => sendController.hasPendingReceipt(),
    effectiveModelId,
    effectiveEffort,
    canTakeFocus,
    rememberDraft: () => sendController.rememberDraft(),
    updateComposer: options => updateSessionComposer(options),
    triggerCompaction: () => sendController.triggerCompaction(),
    activateOptimization: () => sendController.activateOptimization(),
    openSchedulePicker: () => auxController.openSchedulePicker(),
    getScheduleDialog: () => auxController.getScheduleDialog(),
    fitApprovalArea: () => auxController.fitApprovalArea(),
    getOpenFilePaths: target => sessionTools?.getOpenFilePaths?.(target) || [],
    getCachedChanges: target => sessionTools?.getCachedChanges?.(target) || [],
    // ARCH-003 / UI-010 单源门禁：将 sendController.evaluateActionGuards 注入 + 菜单，确保菜单与发送/定时弹窗共享同一份门禁真源。
    evaluateActionGuards: overrides => sendController.evaluateActionGuards(overrides)
  });

  configurePromptEditor(prompt, {
    getSelectedSkills: () => state.selectedSkills,
    setSelectedSkills: value => { state.selectedSkills = Array.isArray(value) ? value : []; },
    getSelectedFileMentions: () => state.selectedFileMentions,
    setSelectedFileMentions: value => { state.selectedFileMentions = Array.isArray(value) ? value : []; },
    getSelectedInlineQuotes: () => state.selectedInlineQuotes,
    setSelectedInlineQuotes: value => { state.selectedInlineQuotes = Array.isArray(value) ? value : []; },
    getSelectedGoal: () => state.selectedGoal,
    setSelectedGoal: value => { state.selectedGoal = value || null; },
    getSelectedScheduledAt: () => state.selectedScheduledAt,
    setSelectedScheduledAt: value => { state.selectedScheduledAt = Number.isSafeInteger(value) && value > 0 ? value : null; },
    getScope: () => JSON.stringify([
      getOwnerScope(), getDraftKey(),
      activeEditingQueued()?.editId || null
    ]),
    onInput: (event, options) => handleSessionPromptInput(event, options),
    onTokenRemoved: () => {
      sendController.rememberDraft();
      updateSessionComposer();
      menuController.closeSkillMenu();
      menuController.closeFileMentionMenu();
    },
    pmHooks: {
      isReadOnly: () => isPromptReadOnly(),
      allowSkills: () => true,
      allowedSkillBackend: () => activePaneBackend(),
      resolveProjectName: pid => (pid ? ((sidebar?.projects || []).find(p => p?.id === pid)?.name || "") : ""),
      getCurrentProjectId: () => (isCreating() ? String(projectSelect?.value || "").trim() : ""),
      onDocChanged: ({ extracted, isHistoryStep, inputType, composing, syncSource }) => {
        state.selectedSkills = extracted.skills;
        state.selectedFileMentions = Array.isArray(extracted.fileMentions) ? extracted.fileMentions : [];
        state.selectedInlineQuotes = Array.isArray(extracted.inlineQuotes) ? extracted.inlineQuotes : [];
        if (!extracted.hasGoal && state.selectedGoal) state.selectedGoal = null;
        // 撤销恢复目标标签时分配新草稿标识，不复活旧请求标识而让迟到回执清空新输入。
        else if (extracted.hasGoal && !state.selectedGoal) state.selectedGoal = randomId();
        state.selectedScheduledAt = extracted.scheduledAtMs;
        if (syncSource === "programmatic") return;
        const followEnd = !isHistoryStep && !["historyUndo", "historyRedo"].includes(inputType);
        if (composing) {
          sendController.rememberDraft();
          updateSessionComposer({ followEnd });
          // 用户要求（UI-006）：中文输入法组合字母时实时显示 / 与 @ 查询，确认键仍由 ProseMirror 的 IME 保护交给输入法。
          menuController.updateSkillMenu();
          menuController.updateFileMentionMenu();
          return;
        }
        sendController.rememberDraft();
        updateSessionComposer({ followEnd });
        menuController.updateSkillMenu();
        menuController.updateFileMentionMenu();
        if (capabilities?.warmOnInput === true) warmSessionOnInput();
      },
      onSelectionChanged: () => {
        if (!disposed) {
          menuController.updateSkillMenu();
          menuController.updateFileMentionMenu();
        }
      },
      onKeydown: (_view, event) => handlePromptKeydown(event),
      resolveEnterAction: event => resolveSendShortcutAction(event, {
        mode: currentSendShortcutMode(),
        isComposing: false,
        allowShiftEnterNewline: true,
        touchOnly: isAndroidContainer() || isTouchOnlyShortcutEnvironment(),
        isAppleTouch: isAppleTouchShortcutPlatform()
      }),
      onPaste: (_view, event) => handlePromptPaste(event),
      onDrop: (activeView, event) => handlePromptDrop(activeView, event),
      onUndoAtEmptyHistory: () => {
        // 用户要求参考 Codex App：输入历史已回到取回基线时，再按 Ctrl+Z 自动将当前排队编辑放回原队列位置。
        if (capabilities?.queuedEdit === true) void undoQueuedMessageEdit(pane);
      },
      onCompositionStart: () => {
        menuController.cancelComposedSlashSelection();
        menuController.cancelComposedAtSelection();
        menuController.updateSkillMenu();
        menuController.updateFileMentionMenu();
      },
      onCompositionEnd: () => {
        sendController.rememberDraft();
        updateSessionComposer({ followEnd: true });
        if (!menuController.finishComposedSlashSelection() && !menuController.finishComposedAtSelection()) {
          menuController.updateSkillMenu();
          menuController.updateFileMentionMenu();
        }
      }
    }
  });

  mountContextUsageFor(contextInfoBtn, {
    getTokenUsage: () => {
      const t = activeThread();
      return t?.tokenUsage || (!fixedThread ? currentThreadDisplay()?.tokenUsage || null : null);
    },
    prompt,
    tooltipId: semanticIds ? "context-usage-tooltip" : ""
  });
  if (capabilities?.claudeUsage === true && claudeUsageBtn) {
    mountClaudeUsage(claudeUsageBtn, prompt);
  }
  (composerTooltips || setComposerTooltips(installComposerTooltips()));

  const composerScroll = capabilities?.composerScroll === true
    ? mountComposerScroll({ form, prompt, messages: pane.refs?.messages, skillMenu, fileMentionMenu, modelMenu, externalGestureDriver: true })
    : null;

  // 同步多行草稿提示徽标（仅在两行紧凑态下存在多行草稿时轻量提示）
  function syncDraftLineBadge() {
    const raw = promptPlainText(prompt);
    const lines = raw ? raw.split(/\r?\n/).length : 0;
    const visible = form.classList.contains("is-compact-for-approval") && lines > 1;
    draftLineBadge.textContent = visible ? `${lines} 行草稿` : "";
    draftLineBadge.classList.toggle("visible", visible);
  }

  // 用户要求问答/审核与输入区三态联动：
  // 1) 弹窗展开（card）时，输入框收紧为两行紧凑态（单行 max(24px,1.7em) 编辑区 + 原有完整按钮栏）；
  // 2) 点击输入框聚焦或手动点右上角收起时，弹窗收为 38px 胶囊，输入框均平滑恢复原有 80px 完整编辑区；
  // 3) 问答无论展开还是收起均叠在消息队列上方（is-qa-overlap），普通审核避让在消息队列上方。
  let compactExpandTimer = null;
  let compactExpandEndHandler = null;
  const finishCompactExpandTransition = ({ resize = true } = {}) => {
    clearTimeout(compactExpandTimer);
    compactExpandTimer = null;
    if (compactExpandEndHandler) {
      prompt.removeEventListener("transitionend", compactExpandEndHandler);
      compactExpandEndHandler = null;
    }
    if (prompt._approvalTransitioning) {
      prompt._approvalTransitioning = false;
      if (resize && !disposed && !form.classList.contains("is-compact-for-approval")) {
        resizeEditorInput(prompt, { followEnd: document.activeElement === prompt });
      }
    }
  };

  function syncApprovalDockState({
    hasRequests = hasActiveApprovalRequests(approvalArea),
    isQuestion = approvalArea.classList.contains("has-active-question"),
    mode = getApprovalPanelMode(approvalArea),
  } = {}) {
    // 若编辑区已隐藏（占用/过期/子代理）或切入业务只读，解除滞留的 composer-focus 态，避免只读会话误留在 38px 胶囊；
    // 短暂或持续断网期间仍允许编辑草稿，不强行压扁正在输入中的编辑区。
    if (hasRequests && mode === "composer-focus" && (form.hidden || isPromptReadOnly())) {
      setApprovalPanelMode(approvalArea, "card", { silent: true });
      mode = "card";
    }
    const collapsed = hasRequests && mode !== "card";
    const wasCompact = form.classList.contains("is-compact-for-approval");
    const compactComposer = hasRequests && !collapsed && !form.hidden;
    const expandingFromCompact = wasCompact && !compactComposer;
    const reducedMotion = typeof matchMedia === "function" && matchMedia("(prefers-reduced-motion: reduce)")?.matches === true;
    let expandFromHeight = 24;
    let expandTargetHeight = 80;
    if (expandingFromCompact && !reducedMotion && prompt.isConnected) {
      // 在移除紧凑类前一次性读完起点高度与内容目标高度（80px~180px），再锁定起点启动单段 240ms 过渡，
      // 避免切类瞬间与 ResizeObserver 反复 height=auto 打断过渡或引发多帧重排。
      expandFromHeight = Math.max(24, Math.round(prompt.getBoundingClientRect?.().height || 24));
      const maxH = parseFloat(getComputedStyle(prompt).getPropertyValue("--prompt-editor-max-height")) || 180;
      expandTargetHeight = Math.round(Math.min(maxH, Math.max(80, prompt.scrollHeight || 80)));
      prompt.style.height = `${expandFromHeight}px`;
      prompt.style.overflowY = "hidden";
    }

    composerDockStage.classList.toggle("has-active-approval", hasRequests);
    composerDockStage.classList.toggle("is-qa-overlap", hasRequests && isQuestion);
    composerDockStage.classList.toggle("is-approval-collapsed", collapsed);
    form.classList.toggle("is-compact-for-approval", compactComposer);
    syncDraftLineBadge();
    syncQuotesBar();

    if (compactComposer) {
      finishCompactExpandTransition({ resize: false });
      menuController.closeSkillMenu();
      menuController.closeFileMentionMenu();
      composerScroll?.expand?.();
      blurPromptForApproval(prompt);
      resizeEditorInput(prompt);
    } else if (expandingFromCompact) {
      finishCompactExpandTransition({ resize: false });
      if (reducedMotion || !prompt.isConnected) {
        prompt.style.height = "";
        resizeEditorInput(prompt, { followEnd: document.activeElement === prompt });
      } else {
        prompt._approvalTransitioning = true;
        void prompt.offsetHeight;
        prompt.style.height = `${expandTargetHeight}px`;
        compactExpandEndHandler = event => {
          if (event.target === prompt && event.propertyName === "height") {
            finishCompactExpandTransition({ resize: true });
          }
        };
        prompt.addEventListener("transitionend", compactExpandEndHandler);
        compactExpandTimer = setTimeout(() => finishCompactExpandTransition({ resize: true }), 280);
      }
    }
    auxController.fitApprovalArea();
    pane.updateScrollControl?.();
  }

  approvalArea._onApprovalPanelChange = payload => {
    const nextHasRequests = Boolean(payload?.hasRequests);
    const presenceChanged = nextHasRequests !== lastApprovalHasRequests;
    lastApprovalHasRequests = nextHasRequests;
    syncApprovalDockState(payload);
    // OPT-003：主面板与侧边面板审批/问答到达或结案后同步刷新发送按钮图标（steer ↔ arrowUp）与降级占位符；
    // 通过 inComposerPass 防止 runUpdateSessionComposerPass 内部触发 renderApprovals 时产生重入。
    if (presenceChanged && !disposed && !inComposerPass) {
      updateSessionComposer();
    }
  };

  // 将点击输入框触发的收起态（composer-focus）接入统一 overlay-coordinator Esc 仲裁（escPriority: 55，
  // 严格排在 tooltip 10 / approval-menu 15 / popup 20 / datetime 30 / model 40 / skill 45 之后、主会话中断/返回之前），
  // 无论焦点在编辑框还是工具栏按钮上均能按层级单次消费 Esc 恢复弹窗展开，同时礼让模态框 dialog[open]。
  const unregisterComposerFocusOverlay = typeof registerOverlay === "function"
    ? registerOverlay({
      id: `approval-composer-focus-${pane.id || randomId()}`,
      kind: "approval-composer-focus",
      escPriority: 55,
      getOwnerPaneId: () => pane.id || null,
      isOpen: () => !disposed && pane.visible
        && !composerArea.closest?.("[hidden],[inert]")
        && !document.querySelector?.("dialog[open]")
        && hasActiveApprovalRequests(approvalArea)
        && getApprovalPanelMode(approvalArea) === "composer-focus",
      containsPath: (path, target) => Boolean(target && composerArea.contains(target))
        || (Array.isArray(path) && path.includes(composerArea)),
      close: (reason = "escape", event = null, options = {}) => {
        const ownerCleanup = reason === "owner-hidden" || reason === "owner-readonly";
        if (disposed || (!ownerCleanup && (!pane.visible || composerArea.closest?.("[hidden],[inert]")))
          || !hasActiveApprovalRequests(approvalArea)
          || getApprovalPanelMode(approvalArea) !== "composer-focus") {
          return false;
        }
        // 外部点击由本模块带正文拖选保护的监听统一处理，避免通用 dismissOverlaysOutside 打断划词复制
        if (reason === "outside") return false;
        if (reason === "escape") {
          if (document.querySelector?.("dialog[open]")) return false;
          event?.preventDefault?.();
          if (options?.capture) event?.stopImmediatePropagation?.();
          else event?.stopPropagation?.();
        }
        blurPromptForApproval(prompt);
        setApprovalPanelMode(approvalArea, "card");
        return true;
      },
    })
    : () => {};

  // 点击或用户主动键盘导航聚焦输入框时，若当前有展开的问答/审核弹窗（card），自动恢复编辑区高度并收起弹窗（composer-focus）；
  // 手动收起态（manual-collapse）保持手动锁定，不改为自动弹回态；程序性自动聚焦不误收起弹窗。
  let recentFormPointerAt = 0;
  const expandComposerFromApproval = (target, { focusPrompt = false } = {}) => {
    if (disposed || !hasActiveApprovalRequests(approvalArea)) return;
    if (target?.closest?.(".context-info, .fast-button, .send-button[data-action=stop]")) return;
    if (getApprovalPanelMode(approvalArea) === "card") {
      setApprovalPanelMode(approvalArea, "composer-focus");
    }
    if (focusPrompt && !isPromptReadOnly() && !prompt.disabled && document.activeElement !== prompt) {
      requestAnimationFrame(() => {
        if (!disposed && !isPromptReadOnly() && !prompt.disabled) {
          // 同步步骤已将 card -> composer-focus；延迟帧用 passive-restore，防止中途新到审批被二次压扁
          focusPromptEditor(prompt, { intent: "passive-restore", canTakeFocus });
        }
      });
    }
  };

  form.addEventListener("pointerdown", event => {
    if (event.isPrimary === false || event.button !== 0) return;
    recentFormPointerAt = Date.now();
    // 审批紧凑态点击摘要引用胶囊（.quote-compact-summary-pill）须立即展开编辑框并聚焦输入框，
    // 其余工具按钮与正常态引用胶囊继续维持原行为不抢焦。
    const isCompactQuoteSummary = Boolean(event.target?.closest?.(".quote-compact-summary-pill"));
    const isControlBtn = !isCompactQuoteSummary && Boolean(event.target?.closest?.(
      ".composer-add-button, .permission-button, .prompt-optimize-button, .context-info, .fast-button, .model-button, .send-button, .composer-popover, .composer-attachments, .composer-context-bar"
    ));
    expandComposerFromApproval(event.target, { focusPrompt: !isControlBtn });
    // 用户要求（2026-12-08）：点击编辑区卡片非控件空白留白处直接恢复编辑框焦点与可见光标，
    // 点击编辑框自身时若浏览器处于“activeElement 已在编辑框但 rangeCount === 0”的异常无光标态，下一帧兜底同步 ProseMirror 光标。
    if (!isPromptReadOnly() && !prompt.disabled && !isControlBtn) {
      const target = event.target;
      const clickedInsidePrompt = target === prompt || Boolean(prompt.contains?.(target));
      if (!clickedInsidePrompt && !target?.closest?.("button, a, input, select, textarea, [role='button'], [role='menuitem'], [role='option'], .composer-toolbar")) {
        event.preventDefault();
        focusPromptEditor(prompt, { intent: "user-edit", requireFocusGuard: false });
        if (typeof setFocusedConversationPane === "function") setFocusedConversationPane(pane);
      } else if (clickedInsidePrompt && document.activeElement === prompt) {
        const sel = typeof window !== "undefined" ? window.getSelection?.() : null;
        if (!sel || sel.rangeCount === 0 || !sel.anchorNode || !prompt.contains?.(sel.anchorNode)) {
          requestAnimationFrame(() => {
            if (disposed || isPromptReadOnly() || prompt.disabled || document.activeElement !== prompt) return;
            const liveSel = typeof window !== "undefined" ? window.getSelection?.() : null;
            if (!liveSel || liveSel.rangeCount === 0 || !liveSel.anchorNode || !prompt.contains?.(liveSel.anchorNode)) {
              focusPromptEditor(prompt, { intent: "user-edit", requireFocusGuard: false });
            }
          });
        }
      }
    }
  }, { signal: lifecycleAbort.signal });

  form.addEventListener("focusin", event => {
    // 仅允许用户主动指针点击、单一门面显式 user-edit 授权或键盘导航聚焦触发 card -> composer-focus，
    // 拦截右键/中键/切会话/侧边打开/后台切回等未授权聚焦；若原生焦点已落入 24px 紧凑框，立即兜底踢出防止首字踢焦。
    const now = Date.now();
    const userInitiated = (now - recentFormPointerAt <= 250)
      || (now - (prompt._authorizedEditFocusAt || 0) <= 250)
      || document.documentElement?.dataset?.inputModality === "keyboard";
    if (!userInitiated) {
      if (event.target === prompt && form.classList.contains("is-compact-for-approval")) {
        blurPromptForApproval(prompt);
      }
      return;
    }
    const focusedCompactSummary = Boolean(event.target?.closest?.(".quote-compact-summary-pill"));
    expandComposerFromApproval(event.target, { focusPrompt: false });
    // 审批紧凑态键盘聚焦摘要引用胶囊并触发展开后，原摘要按钮会被替换为常规胶囊列表，
    // 显式将焦点移交至首枚胶囊主按钮或输入框，避免焦点跌回 document.body。
    if (focusedCompactSummary) {
      requestAnimationFrame(() => {
        if (disposed) return;
        const firstPill = quotesBar.querySelector?.(".quote-pill-main:not(:disabled)");
        if (firstPill?.isConnected && typeof firstPill.focus === "function") {
          firstPill.focus({ preventScroll: true });
        } else if (!isPromptReadOnly() && !prompt.disabled) {
          focusPromptEditor(prompt, { intent: "passive-restore", canTakeFocus });
        }
      });
    }
  }, { signal: lifecycleAbort.signal });

  // 点击输入框及其附属区/弹出菜单以外的其他区域时，若处于点击输入框进入的收起态（composer-focus），自动恢复弹窗展开与两行紧凑态。
  // 正文区（.messages）延后至非拖选 click 恢复，避免鼠标按下瞬间展开卡片引起跳滚打断用户划词复制代码。
  const OUTSIDE_EXEMPT_SELECTOR = ".ui-popup, .composer-popover, .composer-tooltip, .ui-datetime-popover, .approval-split-menu, .approval-mobile-sheet, .approval-mobile-sheet-backdrop, dialog[open], .image-preview-dialog, .video-preview-dialog, .composer-context-bar, .quote-selection-toolbar, .quote-mobile-bar, .quote-mobile-dock, .quote-preview-popover";
  let pendingMessageClick = null;
  const restoreFromOutside = () => {
    if (disposed || !pane.visible || !hasActiveApprovalRequests(approvalArea)) return;
    if (getApprovalPanelMode(approvalArea) !== "composer-focus") return;
    blurPromptForApproval(prompt);
    setApprovalPanelMode(approvalArea, "card");
  };

  document.addEventListener("pointerdown", event => {
    pendingMessageClick = null;
    if (disposed || !pane.visible || !hasActiveApprovalRequests(approvalArea)) return;
    if (getApprovalPanelMode(approvalArea) !== "composer-focus") return;
    const target = event.target;
    if (!(target instanceof Element)) return;
    if (composerArea.contains(target) || target.closest(OUTSIDE_EXEMPT_SELECTOR)) return;
    if (pane.refs?.messages?.contains?.(target)) {
      pendingMessageClick = { x: event.clientX, y: event.clientY };
      return;
    }
    restoreFromOutside();
  }, { signal: lifecycleAbort.signal });

  document.addEventListener("click", event => {
    const down = pendingMessageClick;
    pendingMessageClick = null;
    if (!down || disposed || !pane.visible || !hasActiveApprovalRequests(approvalArea)) return;
    if (getApprovalPanelMode(approvalArea) !== "composer-focus") return;
    if (Math.hypot(event.clientX - down.x, event.clientY - down.y) > 6) return;
    const sel = window.getSelection?.();
    if (sel && !sel.isCollapsed) return;
    const target = event.target;
    if (!(target instanceof Element) || composerArea.contains(target) || target.closest(OUTSIDE_EXEMPT_SELECTOR)) return;
    restoreFromOutside();
  }, { signal: lifecycleAbort.signal });

  if (permissionsBtn) {
    permissionsBtn.onchange = () => void changeComposerPermissions();
    // 权限菜单沿用 Select 自带的点击开关；这里只读取 Claude/Antigravity 模式，避免同一次点击打开后又被关闭。
    permissionsBtn.addEventListener("click", () => {
      const backend = activePaneBackend();
      if (backend === "claude" || backend === "antigravity") void loadInstancePermissionCatalog(activePaneInstanceId());
    }, { signal: lifecycleAbort.signal });
    const permissionKeydown = permissionsBtn.onkeydown;
    permissionsBtn.onkeydown = event => {
      permissionKeydown?.(event);
      const backend = activePaneBackend();
      if ((backend === "claude" || backend === "antigravity") && ["ArrowUp", "ArrowDown", "Home", "End"].includes(event.key)) {
        void loadInstancePermissionCatalog(activePaneInstanceId());
      }
    };
  }
  if (backendSelect) backendSelect.onchange = changeCreationBackend;
  if (projectSelect) projectSelect.onchange = changeCreationProject;

  // 用户要求当前会话存在后台任务时，编辑框显示强调色发光描边，并为编辑区内的所有提示文字添加“后台任务执行中，”前缀。
  function hasBackgroundTasksNow() {
    if (capabilities?.backgroundTasksIndicator !== true) return false;
    const id = getThreadId();
    const t = activeThread();
    const paneOnline = typeof pane !== "undefined" && !pane.primaryMain && typeof backendConnected === "function"
      ? backendConnected(activePaneBackend()) : connected;
    if (isCreating() || !paneOnline || !id || t?.id !== id) return false;
    if (typeof sessionMenu !== "undefined" && typeof sessionMenu?.hasBackgroundTasks === "function") {
      return sessionMenu.hasBackgroundTasks() === true;
    }
    return normalizeBackgroundTasks(t?.backgroundTaskItems, t?.backgroundTasks).length > 0;
  }

  function withBackgroundTaskPlaceholder(text, hasTasks) {
    const prefix = "后台任务执行中，";
    const value = typeof text === "string" ? text : "";
    if (!hasTasks || !value || value.startsWith(prefix)) return value;
    return `${prefix}${value}`;
  }

  let lastQuotesDisabled = false;
  function syncQuotesBar(disabled = lastQuotesDisabled) {
    lastQuotesDisabled = Boolean(disabled);
    if (typeof renderComposerQuotesBar !== "function") return;
    const isCompactForApproval = form.classList?.contains?.("is-compact-for-approval") === true;
    renderComposerQuotesBar(quotesBar, state.quotedReferences, {
      disabled: lastQuotesDisabled,
      compactSummary: isCompactForApproval,
      ownerPaneId: pane.id || "main",
      pane,
      onExpandFromCompact: () => expandComposerFromApproval(quotesBar, { focusPrompt: true }),
      onRemove: quote => removeQuote(quote),
      onClearAll: () => clearQuotes()
    });
  }

  // 用户要求（2026-12-08）：引用信息（划词引用、右键选区引用、文件/目录提及引用及手机全屏返回会话）完成后，
  // 自动展开折叠输入区（与审批紧凑态）并将焦点与可见闪烁光标同步返回编辑区。
  function focusAfterQuote({ expandApproval = true } = {}) {
    if (disposed || !pane.visible || isPromptReadOnly()) return false;
    composerScroll?.expand?.();
    if (expandApproval && hasActiveApprovalRequests(approvalArea)) {
      expandComposerForApprovalEditing(approvalArea);
    }
    if (prompt.disabled) return false;
    const ok = focusPromptEditor(prompt, { intent: "user-edit", requireFocusGuard: false, syncPmSelection: true });
    if (ok && typeof setFocusedConversationPane === "function") setFocusedConversationPane(pane);
    return ok;
  }

  function canAddQuote() {
    return !disposed && !isPromptReadOnly() && !lastQuotesDisabled && (isCreating() || !!getThreadId());
  }

  function addQuote(raw, { focus = true, expandApproval = true, remember = true } = {}) {
    if (!canAddQuote()) {
      return { ok: false, quotes: state.quotedReferences, duplicate: false, error: "当前会话暂不可添加引用" };
    }
    const normalized = typeof normalizeQuoteInput === "function" ? normalizeQuoteInput(raw) : null;
    if (!normalized) {
      return { ok: false, quotes: state.quotedReferences, duplicate: false, error: "所选内容为空或不支持引用" };
    }
    // 用户要求对齐 Codex App：新建会话切项目保留工作区引用且不错指，插入时记录来源项目 ID 供跨项目预览与服务端安全解析。
    if (isCreating() && !normalized.sourceProjectId
        && ["file", "diff", "doc", "workspaceFile"].includes(normalized.kind)) {
      const currentProjectId = String(projectSelect?.value || "").trim().slice(0, 160);
      if (currentProjectId) normalized.sourceProjectId = currentProjectId;
    }
    const usedTopChars = totalQuoteChars(state.quotedReferences || []);
    const usedInlineChars = totalQuoteChars(state.selectedInlineQuotes || []);
    const incomingChars = [...String(normalized.text || "")].length;
    // 用户要求（2026-12-09）：短内容引用（无路径、单行、<=60 字符）直接内联到编辑信息正文中，
    // 长内容、多行及带工作区路径的文件/Diff/文档引用保留在顶部 .composer-context-bar。
    if (isInlineQuoteCandidate(normalized)) {
      if (usedTopChars + usedInlineChars + incomingChars > MAX_TOTAL_QUOTE_CHARS) {
        return { ok: false, quotes: state.quotedReferences, duplicate: false, error: `引用内容总长度不能超过 ${MAX_TOTAL_QUOTE_CHARS} 字符` };
      }
      if (expandApproval && hasActiveApprovalRequests(approvalArea)) {
        expandComposerForApprovalEditing(approvalArea);
      }
      composerScroll?.expand?.();
      const inserted = typeof insertPmInlineQuoteAtCaret === "function"
        ? insertPmInlineQuoteAtCaret(prompt, normalized)
        : null;
      if (inserted?.limitReached) {
        return { ok: false, quotes: state.quotedReferences, duplicate: false, error: `单条消息最多插入 ${MAX_INLINE_QUOTES} 处行内短引用` };
      }
      if (!inserted) {
        if ((state.selectedInlineQuotes || []).length >= MAX_INLINE_QUOTES) {
          return { ok: false, quotes: state.quotedReferences, duplicate: false, error: `单条消息最多插入 ${MAX_INLINE_QUOTES} 处行内短引用` };
        }
        const sel = promptSelection(prompt);
        const nextInline = [
          ...(state.selectedInlineQuotes || []),
          { ...normalized, placement: "inline", _offset: sel.start }
        ];
        state.selectedInlineQuotes = nextInline;
        writePromptContent(prompt, promptPlainText(prompt), state.selectedSkills, !!state.selectedGoal, state.selectedScheduledAt, {
          fileMentions: state.selectedFileMentions,
          inlineQuotes: nextInline
        });
      }
      if (remember) sendController.rememberDraft();
      updateSessionComposer({ followEnd: true });
      if (focus) focusAfterQuote({ expandApproval });
      return {
        ok: true,
        placement: "inline",
        quote: inserted?.quote || { ...normalized, placement: "inline" },
        quotes: state.quotedReferences,
        duplicate: false,
        error: ""
      };
    }

    const result = typeof addQuoteToList === "function"
      ? addQuoteToList(state.quotedReferences, normalized, { extraUsedChars: usedInlineChars })
      : { ok: false, quotes: state.quotedReferences, duplicate: false, error: "引用模块未就绪" };
    if (!result.ok) return result;
    state.quotedReferences = result.quotes;
    if (remember) sendController.rememberDraft();
    updateSessionComposer();
    if (focus) focusAfterQuote({ expandApproval });
    else if (expandApproval && hasActiveApprovalRequests(approvalArea)) expandComposerForApprovalEditing(approvalArea);
    return { ...result, placement: "top" };
  }

  function removeQuote(quoteOrId, { remember = true, force = false } = {}) {
    if (!force && remember !== false && lastQuotesDisabled) return false;
    const targetId = typeof quoteOrId === "string" ? quoteOrId : quoteOrId?.id;
    const next = targetId
      ? state.quotedReferences.filter(entry => entry.id !== targetId)
      : state.quotedReferences.filter(entry => entry !== quoteOrId);
    if (next.length === state.quotedReferences.length) return false;
    state.quotedReferences = next;
    if (remember) sendController.rememberDraft();
    updateSessionComposer();
    if (typeof syncMobileQuoteDock === "function") syncMobileQuoteDock(pane);
    return true;
  }

  function clearQuotes({ remember = true, force = false } = {}) {
    // 「清空引用」严格只清引用胶囊栏，绝不联动删除 .composer-attachments 外部上传附件。
    if (!force && remember !== false && lastQuotesDisabled) return false;
    if (!state.quotedReferences.length) return false;
    state.quotedReferences = [];
    if (remember) sendController.rememberDraft();
    updateSessionComposer();
    if (typeof syncMobileQuoteDock === "function") syncMobileQuoteDock(pane);
    return true;
  }

  function setQuotes(list, { remember = false } = {}) {
    state.quotedReferences = Array.isArray(list)
      ? list.map(entry => (typeof normalizeQuoteInput === "function" ? normalizeQuoteInput(entry) : entry)).filter(Boolean)
      : [];
    if (remember) sendController.rememberDraft();
    updateSessionComposer();
    if (typeof syncMobileQuoteDock === "function") syncMobileQuoteDock(pane);
  }

  function setSelectedFileMentions(value) {
    state.selectedFileMentions = Array.isArray(value) ? value.map(item => ({ ...item })) : [];
  }

  function setSelectedInlineQuotes(value) {
    state.selectedInlineQuotes = Array.isArray(value) ? value.map(item => ({ ...item })) : [];
  }

  function canInsertFileMention() {
    return !disposed && !isPromptReadOnly() && !prompt.disabled && (isCreating() || !!getThreadId());
  }

  // 用户选择方案 A：暴露统一工作区文件/目录提及插入入口（供文件树/变更列表右键及外部触发复用），
  // 经 normalizeFileMentionPath 安全校验 + insertPmFileMentionAtCaret 单事务插入，按需展开审批/折叠输入区与聚焦。
  function insertFileMention(raw, { focus = true, expandApproval = true, remember = true } = {}) {
    if (!canInsertFileMention()) {
      return { ok: false, error: "当前会话暂不可插入文件提及" };
    }
    const rawPath = typeof raw === "string" ? raw : raw?.path;
    const parsed = parseFileMentionPath(rawPath || "");
    const normalizedPath = normalizeFileMentionPath(parsed.path);
    if (!normalizedPath) {
      return { ok: false, error: "文件路径无效，无法插入" };
    }
    const isDir = typeof raw === "object" && raw !== null
      ? Boolean(raw.isDir === true || raw.isDirHint === true || raw.kind === "directory" || raw.kind === "dir" || parsed.isDirHint)
      : parsed.isDirHint;
    const explicitProjectId = typeof raw === "object" && raw !== null && typeof raw.projectId === "string"
      ? raw.projectId.trim().slice(0, 160) : "";
    const mentionProjectId = explicitProjectId || (isCreating() ? String(projectSelect?.value || "").trim().slice(0, 160) : "");
    if (expandApproval && hasActiveApprovalRequests(approvalArea)) {
      expandComposerForApprovalEditing(approvalArea);
    }
    composerScroll?.expand?.();
    const inserted = typeof insertPmFileMentionAtCaret === "function"
      ? insertPmFileMentionAtCaret(prompt, { path: normalizedPath, isDir, ...(mentionProjectId ? { projectId: mentionProjectId } : {}) })
      : null;
    if (inserted?.limitReached) {
      return { ok: false, limitReached: true, error: `单条消息最多提及 ${MAX_FILE_MENTIONS} 个工作区文件或目录` };
    }
    if (!inserted) {
      if ((state.selectedFileMentions || []).length >= MAX_FILE_MENTIONS) {
        return { ok: false, limitReached: true, error: `单条消息最多提及 ${MAX_FILE_MENTIONS} 个工作区文件或目录` };
      }
      const sel = promptSelection(prompt);
      const nextList = [
        ...(state.selectedFileMentions || []),
        {
          path: normalizedPath,
          name: normalizedPath.split("/").at(-1) || normalizedPath,
          isDir,
          unresolved: false,
          ...(mentionProjectId ? { projectId: mentionProjectId } : {}),
          _offset: sel.start
        }
      ];
      state.selectedFileMentions = nextList;
      writePromptContent(prompt, promptPlainText(prompt), state.selectedSkills, !!state.selectedGoal, state.selectedScheduledAt, {
        fileMentions: nextList
      });
    }
    menuController.closeFileMentionMenu();
    if (remember) sendController.rememberDraft();
    updateSessionComposer({ followEnd: true });
    if (focus) focusAfterQuote({ expandApproval });
    const baseName = normalizedPath.split("/").at(-1) || normalizedPath;
    return { ok: true, path: normalizedPath, isDir, baseName };
  }

  function updateSessionComposer({ followEnd = false } = {}) {
    if (disposed) return;
    if (updatingComposer) {
      pendingComposerUpdate = { followEnd: Boolean(pendingComposerUpdate?.followEnd || followEnd) };
      return;
    }
    updatingComposer = true;
    try {
      do {
        const passFollowEnd = pendingComposerUpdate ? Boolean(pendingComposerUpdate.followEnd || followEnd) : followEnd;
        pendingComposerUpdate = null;
        followEnd = false;
        runUpdateSessionComposerPass({ followEnd: passFollowEnd });
      } while (!disposed && pendingComposerUpdate);
    } finally {
      updatingComposer = false;
      pendingComposerUpdate = null;
    }
  }

  function runUpdateSessionComposerPass(options = {}) {
    inComposerPass = true;
    try {
      return runUpdateSessionComposerPassBody(options);
    } finally {
      inComposerPass = false;
    }
  }

  function runUpdateSessionComposerPassBody({ followEnd = false } = {}) {
    if (disposed) return;
    // 在 onBeforeComposerUpdate / updateFastButton / renderQueueArea 之前先判定 syncing 提前释放，
    // 保证释放当帧全局 busy、权限按钮、Fast 按钮、排队操作与发送按钮同步恢复可用，避免半数控件仍滞留禁用态。
    const preId = getThreadId();
    const preCreating = isCreating();
    const preThread = activeThread();
    const preActivity = preId
      ? receiptActivityForThread(preId)
      : (preCreating && typeof receiptActivityForPayload === "function"
        ? receiptActivityForPayload({ backend: activePaneBackend(), instanceId: activePaneInstanceId(), projectId: creationProject })
        : null);
    const preSubmission = state.sendingSubmission || preActivity?.sending || null;
    if (preSubmission?.phase === "syncing"
        && sendSyncSatisfied(preSubmission, {
          creating: preCreating,
          selectedId: preId,
          thread: preThread,
          turns: pane.state.turns,
          active: pane.isActiveThread()
        })) {
      preSubmission.release?.();
    }
    pane.callbacks?.onBeforeComposerUpdate?.({ pane, refs, state });
    // 与主面板 onBeforeComposerUpdate 前置同步对齐：在读取 activeThread() 之前先命中前端 skillCatalogs 缓存补齐持久侧边 goal 能力，
    // 防止冷后端 2 秒轮询先以 goalComposer=false 拆建已展开的 + 弹层并重置键盘焦点。
    if (fixedThread && capabilities?.writable === true && pane.visible) {
      menuController.syncPaneSkillCatalog?.({ syncFromComposer: true });
    }

    const id = getThreadId();
    const creating = isCreating();
    const t = activeThread();
    const subagentView = !fixedThread
      && (pane.state.relatedView?.kind === "subagent"
        || relatedSessionView?.kind === "subagent"
        || t?.viewKind === "subagent");
    const mainExpiredBeforeLoad = !fixedThread && !creating && !!id && sideThreadExpired(id);
    const composerMode = subagentView ? "closed"
      : mainExpiredBeforeLoad ? (t?.sideIdleReleased ? "idle_released_banner" : "expired_banner")
      : creating || (!fixedThread && !id) ? "form"
      : resolveSessionComposerMode(pane.state.lifecycle, t);
    const closed = composerMode === "closed";
    const expired = composerMode === "expired_banner" || composerMode === "idle_released_banner";
    const ownedElsewhere = composerMode === "ownership_banner";

    const bgTasks = hasBackgroundTasksNow();
    // 用户要求仅在当前对应会话存在实时后台任务时点亮编辑框发光描边；切换会话、新建会话、断线或任务归零后立即熄灭。
    form.classList?.toggle("has-background-tasks", bgTasks);

    form.hidden = composerMode !== "form";
    expiredBanner.hidden = !expired;
    if (expired) {
      const idleReleased = composerMode === "idle_released_banner";
      expiredTitle.textContent = idleReleased ? "临时侧边已闲置退订" : "侧边会话已过期";
      expiredDesc.textContent = idleReleased
        ? "已保留当前消息供查看；临时会话无法恢复执行，请新建侧边会话继续。"
        : "该会话已结束，当前仅可查看已保留的消息。";
    }
    ownershipBanner.hidden = !ownedElsewhere;
    pendingArea.hidden = subagentView;
    sendController.syncOwnershipButtons();

    // 先恢复当前会话的 Fast 缓存及保存状态，再决定发送按钮是否等待该会话的 Fast 写入。
    sendController.updateFastButton();

    resizeEditorInput(prompt, { followEnd });
    auxController.renderGoalStatus();
    auxController.renderQueueArea();
    auxController.renderScheduledArea();
    pane.updateScrollControl?.();

    const backend = activePaneBackend();
    const instanceId = activePaneInstanceId();
    const sessionTypeEnabled = sessionInstanceEnabled(instanceId);
    const active = pane.isActiveThread();
    const readCurrentActivity = () => (id
      ? receiptActivityForThread(id)
      : (creating && typeof receiptActivityForPayload === "function"
        ? receiptActivityForPayload({ backend, instanceId, projectId: creationProject })
        : null));
    let activity = readCurrentActivity();
    let activeSubmission = state.sendingSubmission || activity?.sending || null;
    // 用户要求修复 AGY 已有回复/思考中仍持续显示“同步中…”：同步阶段一旦本轮回复/思考到达，或目标会话已加载且进入执行/消息可见，
    // 必须在计算 busySending / attachments / sendBtn 禁用态之前立即释放，避免本次渲染遗留禁用态。
    if (activeSubmission?.phase === "syncing"
        && sendSyncSatisfied(activeSubmission, { creating, selectedId: id, thread: t, turns: pane.state.turns, active })) {
      activeSubmission.release?.();
      activity = readCurrentActivity();
      activeSubmission = state.sendingSubmission || activity?.sending || null;
    }
    // 切换会话/新建会话时 onRebind 会清空面板级 state.sending；切回仍在发送/同步中的原会话或同一新建目标时，
    // 由按归属隔离的 activeSubmission 驱动“发送中…”/“同步中…”与加载按钮展示，绝不跨会话串态。
    const busySending = state.sending || Boolean(activeSubmission) || !!activity?.busy;
    const busyStopping = state.stopping || !!activity?.stopping;
    const promptReadOnly = isPromptReadOnly();
    const readOnly = isReadOnly();
    // 与 sidebar/list.js 保持一致：全局只读设备不暴露侧栏删除菜单，不得用“可在侧栏菜单核对”覆盖“当前设备为只读模式”。
    const deleting = !session?.readOnly && id ? threadDeletionLocked(id) : false;
    const editingMsg = capabilities?.allowEdit === true ? editingMessage : null;
    const editingQueued = activeEditingQueued();
    const editing = !!editingMsg || !!editingQueued;

    const text = promptPlainText(prompt);
    const cmdCtx = { creating, threadId: id, thread: t, instanceId, projectId: projectSelect?.value || "" };
    const backendGoalReady = backend === "claude" ? claudeCommandSupported("goal", cmdCtx)
      : backend === "antigravity" ? antigravityCommandSupported("goal", cmdCtx)
      : true;
    const goalAllowed = backendGoalReady && supportsSessionGoalComposer(t, { creating, fixedThread });
    const typedGoal = resolveTypedGoalPrefix(text, {
      backend,
      backendGoalReady: goalAllowed,
      selectedSkills: [...state.selectedSkills, ...(state.selectedFileMentions || []), ...(state.selectedInlineQuotes || [])],
      unsupportedGoalControl: value => antigravityUnsupportedGoalControl(value, { backend })
    });
    // 队列编辑态下不得进入 goalMode；typedGoal 已以 backendGoalReady: goalAllowed 守卫，
    // 当草稿恢复了 state.selectedGoal 但 !goalAllowed 时保持 goalMode === true，与提交侧同步禁用并展示 goalReason / quoteConflictReason。
    // 在计算 effectivePrompt / hasSendableInput / sendBtn.disabled 前先同步 $skill 目录状态，
    // 确保切项目降级为灰态（path === ""）或切回恢复后，当帧发送按钮禁用态立即准确刷新。
    if (typeof menuController !== "undefined") menuController?.syncSkillMentionsFromCatalog?.();
    const goalMode = !editingQueued && (!!state.selectedGoal || !!typedGoal);
    const sliceTypedGoal = goalMode && typedGoal && !state.selectedGoal;
    const effectiveFileMentions = sliceTypedGoal
      ? (state.selectedFileMentions || []).map(item => ({
          ...item,
          _offset: Math.max(0, (item._offset ?? 0) - typedGoal.end)
        }))
      : state.selectedFileMentions;
    const effectiveInlineQuotes = sliceTypedGoal
      ? (state.selectedInlineQuotes || []).map(item => ({
          ...item,
          _offset: Math.max(0, (item._offset ?? 0) - typedGoal.end)
        }))
      : state.selectedInlineQuotes;
    const effectiveSkillsForPrompt = sliceTypedGoal
      ? state.selectedSkills.map(skill => ({
          ...skill,
          _offset: Math.max(0, (skill._offset ?? 0) - typedGoal.end)
        }))
      : state.selectedSkills;
    const effectivePrompt = composerPrompt(
      sliceTypedGoal ? text.slice(typedGoal.end) : text,
      effectiveSkillsForPrompt,
      goalMode,
      effectiveFileMentions,
      effectiveInlineQuotes
    );
    const hasAttachments = attachments.hasAttachments();
    const hasQuotes = (Array.isArray(state.quotedReferences) && state.quotedReferences.length > 0)
      || (Array.isArray(state.selectedInlineQuotes) && state.selectedInlineQuotes.length > 0);
    // 用户要求（2026-12-08）：去除“斜杠命令暂不支持附带引用”提示与拦截，统一目标模式与引用互斥单源口径：
    // 仅真实 goalMode（含选中目标按钮与允许目标模式下手打 `/goal` / Codex·Claude `/gooal` 前缀）或非 goalMode 下最终序列化文本
    // effectivePrompt 精确命中 `/goal`（isGoalSlashPrompt）时拦截，与后端 quote_refs::is_goal_slash_prompt 及队列/消息编辑 100% 一致。
    // 同步核对：session-send-controller.js、queued-edit.js、message-edit.js、quotes/model.js 与 crates/elves-harness/src/quote_refs.rs。
    const isGoalPrompt = value => (typeof isGoalSlashPrompt === "function"
      ? isGoalSlashPrompt(value)
      : /^\/goal(?=\s|$)/i.test(String(value ?? "").trimStart()));
    const hasGoalSlashConflict = goalMode || isGoalPrompt(effectivePrompt);
    const quoteConflictReason = hasQuotes && hasGoalSlashConflict
      ? "目标模式暂不支持附带引用，请先清空引用或取消目标模式。"
      : "";
    const goalReason = goalMode ? sendController.goalComposerReason({ submitting: true }) : "";
    const unsupportedProjectless = creating && !projectSelect?.value && !backendCapability("projectlessCreation", backend);
    const compaction = id ? currentCompaction(id) : null;
    const compacting = id ? compactionLocked(id) : false;
    // 定时发送只是保存消息、到期才走普通发送：执行中或压缩中都能设置，不受下面的即时发送限制。
    const scheduling = !editing && !goalMode && !!state.selectedScheduledAt;
    const compactionSendReason = compacting && !goalMode && !editing && !scheduling ? compactionQueueSendReason(id) : "";
    const queueOnly = !scheduling && backend !== "claude" && backend !== "antigravity"
      && compacting && !goalMode && !editing && !compactionSendReason;

    const unsupportedFiles = attachments.localInputsPayload().length > 0
      && session?.capabilities?.localFileInput !== true;
    const inputImages = attachments.imagesPayload();
    const unifiedStaged = session?.capabilities?.unifiedStagedInputs === true;
    const convertingStagedImages = !unifiedStaged && attachments.isConvertingStagedImages();
    const stagedConversionNote = !unifiedStaged ? attachments.stagedImageConversionNote() : "";
    const canAutoInlineStagedImages = !unifiedStaged
      && !editing && !readOnly && !deleting && !busySending && !busyStopping && (creating || !!id)
      && inputImages.some(image => image.staged)
      && (backend === "claude" || backend === "antigravity")
      && session?.capabilities?.desktopCodexImageInput === true
      && attachments.canInlineStagedImages();
    const adaptingStagedImages = convertingStagedImages || canAutoInlineStagedImages;
    const unsupportedStagedImages = !unifiedStaged && !adaptingStagedImages && inputImages.some(image => image.staged)
      && (backend === "claude" || backend === "antigravity" || session?.capabilities?.desktopCodexImageInput !== true);
    const unsupportedImages = unsupportedStagedImages
      || (!editing && inputImages.length > 0 && !backendCapability("imageInput", backend))
      || (!!editingQueued?.imageEditing && inputImages.length > 0 && !queueCapability("queuedImageEditing", id, t));
    const queueImageNote = editingQueued?.state === "editing"
      && queuedEditHasOriginalImages(editingQueued) && !editingQueued.imageEditing
      ? editingQueued.imageRemoval
        ? "当前运行的服务仅支持删除原图；更新程序后可添加图片。"
        : queueCapability("queuedImageEditing", id, t)
          ? "部分原图片无法安全编辑，本次仅修改文字，原图片会保留。"
          : "当前运行的服务仅支持修改文字，原图片会保留；更新程序后可增删图片。"
      : "";

    attachmentNote.textContent = unsupportedFiles
      ? "当前远程服务尚不支持文件和文件夹发送，请更新服务；附件已保留。"
      : adaptingStagedImages
      ? "正在适配图片以供当前实例发送…"
      : unsupportedStagedImages
      ? stagedConversionNote || "原图仅支持在具备此能力的 Elves 本机 Codex 会话发送，图片已保留。"
      : unsupportedImages
      ? editingQueued
        ? "当前运行的服务尚不支持编辑队列图片，修改已保留，请更新程序后再发送。"
        : "当前运行的服务尚不支持图片发送，请更新程序后再发送。"
      // 阻塞性引用冲突须优先于非阻塞队列原图说明展示，确保无 hover tooltip 的触屏端直接可见无法发送的原因。
      : quoteConflictReason || queueImageNote;
    attachmentNote.hidden = !unsupportedFiles && !adaptingStagedImages && !unsupportedImages && !queueImageNote && !quoteConflictReason;

    const hasPendingReceipt = sendController.hasPendingReceipt();
    // 用户要求压缩期间队列编辑与普通草稿一样可修改和发送，不能联动锁住输入框、附件或发送按钮；
    // 但实例类型在设置中停用时必须同步禁用附件增删，与输入框和发送按钮保持一致。
    const inputAttachmentsDisabled = !sessionTypeEnabled || readOnly || closed || deleting || busySending || busyStopping
      || !!editingMsg || (editing && hasPendingReceipt) || editingQueued?.state === "starting"
      || !!editingQueued?.hydrating || (!creating && !id);
    attachments.setDisabled(inputAttachmentsDisabled);
    // 引用胶囊属纯本地草稿状态：硬离线继续编辑草稿期间（promptReadOnly === false，readOnly 含 !connected）
    // 仍允许预览、移除或清空刚加入的引用，仅在业务只读、发送锁定等场景禁用。
    const quotesBarDisabled = !sessionTypeEnabled || promptReadOnly || closed || deleting || busySending || busyStopping
      || !!editingMsg || (editing && hasPendingReceipt) || editingQueued?.state === "starting"
      || !!editingQueued?.hydrating || (!creating && !id);
    syncQuotesBar(quotesBarDisabled);

    menuController.syncAddMenuOptions();

    // 用户要求从其他实例切换到 Claude/Antigravity 时仍能正常发送图片；先同步附件禁用态，再自动把暂存原图转为内联图。
    if (canAutoInlineStagedImages) {
      void attachments.inlineStagedImages({ silentStart: true });
    }

    const receiptSending = sendController.isReceiptSending(active);
    const queuedEditAction = capabilities?.queuedEdit === true
      ? queuedEditSubmittingAction(typeof pane !== "undefined" ? pane : null) : "";
    const sendingSubmissionNow = typeof activeSubmission !== "undefined" ? activeSubmission : state.sendingSubmission;
    const sendingActiveNow = Boolean(state.sending || sendingSubmissionNow);
    const sendingLabel = sendingActiveNow
      ? (sendingSubmissionNow?.phase === "syncing" ? "同步中…" : "发送中…")
      : receiptSending ? "发送中…"
      : busyStopping ? "正在停止…"
      : queuedEditAction === "cancelQueuedEdit" ? "处理中…"
      : queuedEditAction === "editQueued" ? "发送中…" : "";
    if (sendStatus.textContent !== sendingLabel) sendStatus.textContent = sendingLabel;

    const claudeNativeQ = backend === "claude" && claudeNativeQueue(t, backend);
    const compactingActive = id ? compactionInProgress(compaction, id) : false;
    // 用户要求压缩执行中空输入显示停止；有正文或附件时仍可加入原生队列，旧 print 会话保留原停止行为。
    // 用户要求排队取回后沿用普通发送图标和文案；空草稿不能误显示停止当前任务。
    // 只有定时标记、还没有正文时仍按空输入处理，执行中保留停止按钮。
    // 用户拍板 OPT-011（第 4 项方案 B）：允许空正文仅引用直接发送；运行态与现行“仅图片/文件附件”保持一致，
    // 主按钮切换为「发送/排队」，清空引用与正文/附件后恢复「停止」。
    const quotesPresent = typeof hasQuotes === "boolean"
      ? hasQuotes
      : Boolean((Array.isArray(state?.quotedReferences) && state.quotedReferences.length)
        || (Array.isArray(state?.selectedInlineQuotes) && state.selectedInlineQuotes.length));
    const activeQuoteConflict = typeof quoteConflictReason === "string" ? quoteConflictReason : "";
    const hasSendableInput = Boolean(effectivePrompt || hasAttachments || quotesPresent);
    const action = (sendingActiveNow || receiptSending) ? "sending"
      : (editingQueued || scheduling && hasSendableInput) ? "send"
      : (backend === "claude" && !claudeNativeQ && active && id) ? "stop"
      : (!goalMode && !editing && (active || compactingActive)
        && (!hasSendableInput || hasPendingReceipt) && id) ? "stop" : "send";
    // OPT-003：审批/问答受限态直接以当前会话权威数据（t.requests 与 t.status.activeFlags）为准，
    // 避免同帧先于 auxController.renderApprovals() 读到旧会话审批残留态；仅当 t.requests 缺失时回退读 DOM 态。
    const activeFlags = Array.isArray(t?.status?.activeFlags) ? t.status.activeFlags : [];
    const hasActiveApprovalFlag = activeFlags.includes("waitingOnApproval")
      || activeFlags.includes("waitingOnUserInput");
    const hasPendingRequests = Array.isArray(t?.requests)
      ? (t.requests.some(req => req && !req.resolved) || t?.status?.type === "waiting" || hasActiveApprovalFlag)
      : (t?.status?.type === "waiting" || hasActiveApprovalFlag || hasActiveApprovalRequests(approvalArea));
    // 用户拍板（OPT-003 + OPT-010，2026-12-08）：执行中可引导态将发送按钮图标切换为 steer 以便一眼区分「引导 vs 排队」，
    // 桌面可发送态的 Tooltip 同步拼接当前发送快捷键，手机/触屏与停止态保持无快捷键精简文案；受限态静默自动降级为排队。
    const effectiveSendMode = !creating && !goalMode && !editing && !scheduling && !queueOnly
      ? resolveEffectiveSessionSendMode({
          preference: currentSessionSendMode(),
          backend,
          thread: t,
          active,
          compacting: compacting || compactingActive,
          claudeNativeQueue: claudeNativeQ,
          hasPendingRequests,
          serviceSupported: session?.capabilities?.sessionSendMode === true
        })
      : { preferred: "queue", effective: "idle", restricted: false, restrictedReason: "" };
    const shortcutLabels = formatSendShortcutLabels(currentSendShortcutMode());
    const touchOnly = isAndroidContainer() || isTouchOnlyShortcutEnvironment();
    const withShortcutHint = label => (!touchOnly && label ? `${label}（${shortcutLabels.sendKey}）` : label);

    sendBtn.dataset.queuedEditState = editingQueued?.state || "";
    const stopLabel = compacting ? "停止压缩" : "停止生成";
    const sendLoading = action === "sending" || !!queuedEditAction;
    const sendIconKind = sendLoading ? "loading"
      : action === "stop" ? "stop"
      : (action === "send" && effectiveSendMode.effective === "steer") ? "steer"
      : "arrowUp";
    if (sendBtn.dataset.action !== action || sendBtn.dataset.loading !== String(sendLoading)
        || sendBtn.dataset.sendIcon !== sendIconKind) {
      sendBtn.dataset.action = action;
      sendBtn.dataset.loading = String(sendLoading);
      sendBtn.dataset.sendIcon = sendIconKind;
      // 用户要求编辑区发送中状态同步采用方案 B 星轨彗星（sessionActive），替代旧 CSS 边框转圈；
      // 可引导态采用与队列行一致的 steer 图标，其余发送态采用 arrowUp。
      const indicator = sendLoading ? icon("sessionActive") : icon(sendIconKind);
      if (sendLoading) indicator.classList.add("send-sending-icon");
      indicator.setAttribute("aria-hidden", "true");
      sendBtn.replaceChildren(indicator);
    }
    const activeSendAriaLabel = effectiveSendMode.effective === "steer"
      ? "引导当前任务"
      : (active ? "加入待发送队列" : "发送消息");
    const activeSendTitle = effectiveSendMode.effective === "steer"
      ? withShortcutHint("直接引导当前任务")
      : effectiveSendMode.restricted
        ? withShortcutHint(effectiveSendMode.restrictedReason)
        : active
          ? withShortcutHint("加入待发送队列，当前任务结束后自动发送")
          : withShortcutHint("发送消息");
    sendBtn.setAttribute("aria-label", sendingLabel || (editingQueued ? "发送消息" : goalMode ? "创建目标"
      : action === "stop" ? stopLabel : scheduling ? "设置定时发送" : queueOnly ? "发送到原生消息队列" : activeSendAriaLabel));
    sendBtn.title = sendingLabel || (editingQueued ? withShortcutHint("发送消息") : editingMsg ? "请先完成消息编辑"
      : goalMode ? (goalReason || withShortcutHint("创建目标"))
      : action === "stop" ? stopLabel : scheduling ? `设置定时发送：${scheduledTimeLabel(state.selectedScheduledAt)}`
      : queueOnly ? "加入原生消息队列，压缩完成后执行" : compactionSendReason || activeSendTitle);
    if (convertingStagedImages) sendBtn.title = "正在适配图片，请稍候";
    else if (unsupportedStagedImages) sendBtn.title = stagedConversionNote || "原图仅支持在具备此能力的 Elves 本机 Codex 会话发送";
    else if (unsupportedImages) sendBtn.title = "当前服务版本尚不支持图片发送，请先更新程序";
    if (unsupportedFiles) sendBtn.title = "请更新远程服务后发送文件和文件夹";
    if (unsupportedProjectless) sendBtn.title = "当前服务版本尚不支持无项目会话，请先更新程序或选择已有项目";
    sendBtn.setAttribute("aria-busy", String(busySending || busyStopping || receiptSending));

    const paneOnline = typeof pane !== "undefined" && !pane.primaryMain && typeof backendConnected === "function"
      ? backendConnected(backend) : connected;
    const paneCatalog = fixedThread && typeof readModelCatalogForInstance === "function"
      ? readModelCatalogForInstance(instanceId)
      : { models, defaults: modelDefaults, loadedAt: modelsLoadedAt, retryAt: 0, error: modelLoadError, promise: modelsPromise };
    // 跨后端/跨实例侧边面板打开且已确认实例归属后，按本实例上下文静默拉取或后台 SWR 刷新模型目录（不覆盖主面板目录）：
    // - 历史 Claude 侧边面板无缓存时保持只读（避免每 60s 反复发送必返 catalogComplete:false 的无效请求，留待点开菜单时传 includeAvailable:true）；
    // - 已有缓存且需后台核对/过期时（含 Claude），带 includeAvailable:true 与 background:true 后台刷新，绝不污染错误提示。
    const sideInstanceConfirmed = !id || typeof threadInstanceConfirmed !== "function"
      || threadInstanceConfirmed(id, backend, t);
    const sideStaleCatalog = paneCatalog.loadedAt > 0
      && (paneCatalog.needsRevalidate === true
        || (typeof catalogNeedsRefresh === "function" && catalogNeedsRefresh({ loadedAt: paneCatalog.loadedAt })));
    const sideNeedsCatalog = sideStaleCatalog || (!paneCatalog.loadedAt && backend !== "claude");
    if (fixedThread && paneOnline && sessionTypeEnabled && sideInstanceConfirmed && sideNeedsCatalog
        && !paneCatalog.promise && Date.now() >= (paneCatalog.retryAt || 0)
        && typeof loadModels === "function" && instanceId) {
      void loadModels(false, {
        syncFromComposer: true,
        background: sideStaleCatalog,
        ...(sideStaleCatalog && backend === "claude" ? { includeAvailable: true, allowStaleCache: true } : {}),
        context: { backend, instanceId, threadId: id || undefined }
      }).catch(() => {});
    }
    const blockedBy = !sessionTypeEnabled && action !== "stop" ? "backend-disabled"
      : editingMsg ? "message-edit"
      : editingQueued?.state === "starting" || editingQueued?.hydrating ? "queue-edit-loading"
      : deleting ? "delete"
      : busySending ? "busy"
      : busyStopping ? "stopping"
      // 保存档位仅防止新消息抢先提交，停止当前任务无需等待 Fast/权限请求。
      : action !== "stop" && permissionsBtn?.dataset?.saving === "true" ? "permissions-saving"
      : action !== "stop" && sendController.isFastWriting() ? "fast-saving"
      : action !== "stop" && compactionSendReason
        ? (compaction?.deviceId && compaction.deviceId !== session?.device?.id ? "compaction-scope"
          : compaction?.state === "unknown" ? "compaction-unknown"
          : compaction?.state === "pending" && !compaction.acknowledged && !compaction.nativeConfirmed
            ? "compaction-pending" : "compaction-unsupported")
      : !(typeof paneOnline === "boolean" ? paneOnline : connected) ? "offline"
      : !scheduling && backend === "claude" && !claudeNativeQ && active && action !== "stop" ? "claude-running"
      // 历史会话已保存当前模型时可直接续发；没有完整目录也不能强制用户先打开模型选择器。
      : backend === "claude" && !(typeof paneCatalog === "object" && paneCatalog ? paneCatalog.loadedAt : modelsLoadedAt) && !(t?.model || (!fixedThread && currentThreadDisplay()?.model)) && action !== "stop" ? "claude-models"
      : readOnly || closed ? "read-only"
      : unsupportedImages ? "images-unsupported"
      : unsupportedFiles ? "files-unsupported"
      : unsupportedProjectless ? "project-required"
      : goalReason ? "goal"
      : action !== "stop" && typeof activeQuoteConflict === "string" && activeQuoteConflict ? "quotes-conflict"
      : attachments.isLoading() ? "images-loading"
      : action !== "stop" && hasPendingReceipt ? "pending-receipt"
      : action !== "stop" && (typeof hasSendableInput === "boolean" ? !hasSendableInput : (!effectivePrompt && !hasAttachments)) ? "empty"
      : !creating && (!id || t?.id !== id) ? "thread-not-loaded"
      : "ready";
    // 同步保存当前禁用态与引用冲突文案，供 handlePromptKeydown 区分静默锁定态、引用冲突阻断态与前置校验提示态。
    if (typeof state === "object" && state) {
      state.blockedBy = blockedBy;
      state.quoteConflictReason = typeof activeQuoteConflict === "string" ? activeQuoteConflict : "";
    }
    sendBtn.disabled = blockedBy !== "ready";
    if (blockedBy === "quotes-conflict") sendBtn.title = typeof activeQuoteConflict === "string" ? activeQuoteConflict : "";
    else if (blockedBy === "offline") sendBtn.title = "连接中断，恢复连接后可发送";
    else if (blockedBy === "delete") sendBtn.title = "此会话正在删除或待核对删除结果，可在侧栏菜单核对";
    // 悬停/聚焦 sendBtn 期间由 tooltip.js 接管 title：状态变化须同步调用 update，
    // 既实时刷新浮层文案，也防止 DOM 重新挂回原生 title 导致双重气泡重叠。
    if (typeof composerTooltips !== "undefined") composerTooltips?.update?.(sendBtn, sendBtn.title);

    if (capabilities?.recordDiagnostics === true) {
      const diagnosticState = JSON.stringify([getOwnerScope(), id || null, blockedBy, pageLeaving, typeof paneOnline === "boolean" ? paneOnline : connected, stream?.readyState]);
      if (diagnosticState !== composerDiagnosticState) {
        setComposerDiagnosticState(diagnosticState);
        recordRuntimeDiagnostic("composer.state", {
          blockedBy,
          draftChars: effectivePrompt.length,
          attachmentCount: attachments.snapshot().length
        });
      }
    }

    prompt.disabled = !sessionTypeEnabled || (typeof promptReadOnly === "boolean" ? promptReadOnly : readOnly) || closed || deleting || !!editingMsg
      || (editing && (busySending || hasPendingReceipt))
      || editingQueued?.state === "starting" || !!editingQueued?.hydrating || (!creating && !id);
    if (typeof getPromptPmView === "function") getPromptPmView(prompt)?.syncEditable?.();

    // 用户要求主会话和侧边队列编辑时仍可选择后续模型；执行中选择不写进排队消息，后续新发送才应用。
    modelBtn.disabled = !sessionTypeEnabled || readOnly || closed || deleting
      || (editing && (busySending || busyStopping || hasPendingReceipt || !(typeof paneOnline === "boolean" ? paneOnline : connected)));
    if (backendSelect) {
      backendSelect.disabled = !creating || readOnly || busySending || busyStopping || hasPendingReceipt;
    }

    // 用户要求当前会话存在后台任务时，编辑区内所有提示文字（只读、压缩、目标及各实例运行/空闲提示）统一加上“后台任务执行中，”前缀。
    // 删除锁定（含待核对删除结果）时在禁用态输入框直接说明原因与侧栏核对入口，避免无横幅时看似莫名锁死。
    // OPT-010 + OPT-003：仅侧边面板（capabilities.fixedThread === true）使用侧边空闲占位并随当前发送快捷键动态生成
    // （触屏端不拼桌面快捷键）；主面板保留各实例独立空闲文案，防止覆盖 Claude 主会话占位；执行中按有效发送方式区分引导/受限降级/排队。
    prompt.placeholder = withBackgroundTaskPlaceholder((() => {
      const sideIdlePlaceholder = capabilities?.fixedThread === true
        ? (capabilities?.dynamicSidePlaceholder === true && typeof shortcutLabels !== "undefined"
          ? (touchOnly ? shortcutLabels.touchSidePlaceholder : shortcutLabels.sidePlaceholder)
          : (capabilities?.promptPlaceholder || ""))
        : "";
      const modeState = typeof effectiveSendMode !== "undefined" ? effectiveSendMode : null;
      const runningPlaceholder = modeState?.effective === "steer"
        ? "继续输入，发送后将直接引导当前任务…"
        : modeState?.restricted
          ? `${modeState.restrictedReason}…`
          : "";
      return typeof deleting === "boolean" && deleting ? "此会话正在删除或待核对删除结果，可在侧栏菜单核对…"
        : (typeof promptReadOnly === "boolean" ? promptReadOnly : readOnly) ? threadReadOnlyMessage(t)
        : !(typeof paneOnline === "boolean" ? paneOnline : connected) ? "连接已中断，可继续编辑草稿，恢复连接后发送…"
        : compacting && !editing && !goalMode
          ? (queueOnly ? "继续输入，发送后会排队等待压缩完成…" : "可继续编辑草稿，压缩期间暂不能发送…")
        : goalMode && goalAllowed ? goalComposerPlaceholder
        : backend === "claude" ? (active ? (claudeNativeQ
            ? (runningPlaceholder || (t?.capabilities?.remoteQueue === true ? "继续输入，消息会排队等待发送…" : "继续输入，消息会进入 Claude 原生队列…"))
            : "Claude 正在执行，可停止后发送新消息…") : (sideIdlePlaceholder || "给 Claude 发送消息…"))
        : backend === "antigravity" ? (active ? (runningPlaceholder || "继续输入，消息会排队等待发送…")
            : (capabilities?.fixedThread === true && sideIdlePlaceholder ? sideIdlePlaceholder
              : "给 Antigravity 发送消息，输入 / 选择命令…"))
        : active ? (runningPlaceholder || (t?.serviceSide === true ? "继续输入，消息会排队等待当前任务完成…" : "补充要求，会使用原生消息队列…"))
        : (sideIdlePlaceholder || capabilities?.promptPlaceholder || "给 Codex 发送消息，输入 / 选择命令或 Skill…");
    })(), bgTasks);

    const modelId = effectiveModelId();
    const matchedModel = modelForId(modelId, { backend, modelsList: paneCatalog.models });
    const effort = effectiveEffort();
    const modelName = matchedModel?.displayName || modelId
      || (paneCatalog.promise || (id && !t) ? "正在读取模型…" : "模型信息暂不可用");
    const modelChange = !fixedThread ? claudePendingSetting("model") : null;
    const effortChange = !fixedThread ? claudePendingSetting("effort") : null;
    const nativeChange = (!state.selectedModel && modelChange) || (!state.selectedEffort && effortChange);
    const nativeChangeState = nativeChange
      ? (nativeChange.state === "confirmation" ? "待确认"
        : nativeChange.state === "confirming" ? "确认中" : "待生效")
      : "";
    const effortText = formatReasoningEffortLabel(effort);
    const modelViewSig = JSON.stringify([modelName, effortText, nativeChangeState]);
    // 展示内容未变时不重建 modelBtn 子节点，避免流式 updateComposer 期间无谓重建 DOM 及干扰悬停提示。
    if (modelBtn.dataset?.modelViewSig !== modelViewSig) {
      if (modelBtn.dataset) modelBtn.dataset.modelViewSig = modelViewSig;
      modelBtn.replaceChildren(element("span", "model-name", modelName));
      if (effortText) modelBtn.append(document.createTextNode(" "), element("span", "model-effort", effortText));
      if (nativeChangeState) modelBtn.append(document.createTextNode(" "), element("span", "model-effort muted", nativeChangeState));
    }
    const modelTitle = (paneCatalog.error || `模型：${modelName}${effortText ? ` · 思考深度：${effortText}` : ""}`)
      + (nativeChangeState ? ` · ${nativeChangeState}，原生确认后生效` : "");
    if (modelBtn.dataset?.modelTitle !== modelTitle) {
      if (modelBtn.dataset) modelBtn.dataset.modelTitle = modelTitle;
      modelBtn.title = modelTitle;
      if (typeof composerTooltips !== "undefined") composerTooltips?.update?.(modelBtn, modelTitle);
    }

    sendController.updateOptimizationButton();
    updateContextUsageFor(contextInfoBtn, t?.tokenUsage || (!fixedThread ? currentThreadDisplay()?.tokenUsage || null : null));
    if (!skillMenu.hidden) menuController.renderSkillMenu("", { reason: "passive" });
    // 宽限期内 connected === true 保持所有浮层与弹窗不中断；
    // 一旦超过宽限期进入真正硬离线（!connected）或业务只读（promptReadOnly），统一收起联机浮层避免残留无法点击的僵尸菜单；
    // 仅硬离线（!promptReadOnly）时保留 approval-composer-focus，防止审批卡片存在时每敲一字被踢焦收键盘。
    if (readOnly) {
      const keepReadOnlyTips = !ownedElsewhere && !expired && !closed;
      const keepDraftFocus = !(typeof promptReadOnly === "boolean" ? promptReadOnly : readOnly);
      menuController.closeOwnedOverlays("owner-readonly", {
        keepContextUsage: keepReadOnlyTips,
        keepClaudeUsage: keepReadOnlyTips,
        keepApprovalComposerFocus: keepDraftFocus,
        // 硬离线继续编辑草稿期间（!promptReadOnly && !quotesBarDisabled）保留引用预览与划词工具条，
        // 避免后台 15s 连接探测或 WS 退避重连反复强杀用户正在阅读的离线引用预览。
        keepQuoteOverlays: keepDraftFocus && !quotesBarDisabled,
        // 硬离线继续编辑草稿期间保留离线 @ 文件提及菜单，避免后台重连探测误关。
        keepFileMention: keepDraftFocus && !prompt.disabled && !editingMsg
      });
    }
    menuController.refitMenus();
    auxController.renderPendingArea();
    auxController.renderApprovals();
    syncApprovalDockState();
    auxController.syncMetricsPolling();

    pane.callbacks?.onAfterComposerUpdate?.({ pane, refs, state });
    pane.syncTabState();
    tryTransferFocus();
  }

  function handleSessionPromptInput(event) {
    // 用户要求末尾输入仍保持光标可见；撤销/重做沿用已恢复的滚动位置，不能当作新输入跟随。
    const followEnd = !["historyUndo", "historyRedo"].includes(event?.inputType);
    if (event?.isComposing) {
      sendController.rememberDraft();
      updateSessionComposer({ followEnd });
      menuController.updateSkillMenu();
      menuController.updateFileMentionMenu();
      return;
    }
    syncSelectedSkillsFromPrompt(prompt);
    sendController.rememberDraft();
    updateSessionComposer({ followEnd });
    menuController.updateSkillMenu();
    menuController.updateFileMentionMenu();
  }

  form.onsubmit = async event => {
    event.preventDefault();
    if (isReadOnly()) return;
    if (sendBtn.dataset.action === "stop") await pane.stopGeneration();
    else await pane.sendMessage();
  };

  sendBtn.onpointerdown = event => {
    if (event.isPrimary && event.button === 0 && sendBtn.dataset.action !== "stop" && document.activeElement === prompt) {
      event.preventDefault();
    }
  };

  let chipClickDown = null;
  prompt.addEventListener("pointerdown", event => {
    if (event.isPrimary === false || event.button !== 0) {
      chipClickDown = null;
      return;
    }
    const chip = event.target?.closest?.(".inline-skill[data-skill-openable=true], .inline-file:not([data-file-mention-unresolved=true]), .inline-quote");
    chipClickDown = chip ? { chip, x: event.clientX, y: event.clientY } : null;
  }, { signal: lifecycleAbort.signal });

  prompt.addEventListener("click", event => {
    const down = chipClickDown;
    chipClickDown = null;
    // 禁用态编辑框不响应点击修改定时时间、打开 Skill 或打开工作区文件，与 style.css 的 not-allowed 光标及 DESIGN.md 第 46 条一致。
    if (event.target?.closest?.(".inline-scheduled") && prompt.getAttribute("aria-disabled") !== "true") {
      if (!isPaneConnected()) {
        notice("连接已中断，恢复连接后可修改定时发送", true);
        return;
      }
      auxController.openSchedulePicker();
      return;
    }
    const skillChip = event.target?.closest?.(".inline-skill[data-skill-openable=true]");
    if (skillChip && prompt.getAttribute("aria-disabled") !== "true") {
      const moved = down && down.chip === skillChip
        && Math.hypot(event.clientX - down.x, event.clientY - down.y) > 6;
      const sel = window.getSelection?.();
      if (!moved && (!sel || sel.isCollapsed)) {
        const targetPath = normalizeSkillFilePath(skillChip.dataset?.skillPath || "");
        if (isOpenableSkillPath(targetPath)) {
          const hasWorkspace = Boolean(getThreadId() || (isCreating() && projectSelect?.value));
          const openFile = typeof options?.onOpenFile === "function"
            ? options.onOpenFile
            : ((path, line) => sessionTools?.openFile?.(path, line));
          menuController.closeSkillMenu();
          menuController.closeFileMentionMenu();
          if (!hasWorkspace) {
            notice("请先选择项目后再查看 Skill 文件");
          } else {
            void openFile(targetPath);
          }
          return;
        }
      }
    }
    const fileChip = event.target?.closest?.(".inline-file:not([data-file-mention-unresolved=true])");
    if (fileChip && prompt.getAttribute("aria-disabled") !== "true") {
      const moved = down && down.chip === fileChip
        && Math.hypot(event.clientX - down.x, event.clientY - down.y) > 6;
      const sel = window.getSelection?.();
      if (!moved && (!sel || sel.isCollapsed)) {
        const targetPath = normalizeFileMentionPath(fileChip.dataset?.fileMentionPath || "");
        if (targetPath) {
          const isDir = fileChip.dataset?.fileMentionDir === "true";
          const mentionProjectId = String(fileChip.dataset?.fileMentionProjectId || "").trim().slice(0, 160);
          const hasWorkspace = Boolean(getThreadId() || mentionProjectId || (isCreating() && projectSelect?.value));
          const openFile = typeof options?.onOpenFile === "function"
            ? options.onOpenFile
            : ((path, line, openOpts) => sessionTools?.openFile?.(path, line, openOpts));
          menuController.closeSkillMenu();
          menuController.closeFileMentionMenu();
          if (!hasWorkspace) {
            notice("请先选择项目后再查看工作区文件");
          } else if (isDir) {
            sessionTools?.open?.("files", mentionProjectId ? { projectId: mentionProjectId } : undefined);
            const projName = mentionProjectId
              ? ((sidebar?.projects || []).find(p => p?.id === mentionProjectId)?.name || "")
              : "";
            notice(`已打开工作区文件树：${projName ? `${projName} · ` : ""}${targetPath}/`);
          } else {
            void openFile(targetPath, undefined, mentionProjectId ? { projectId: mentionProjectId } : undefined);
          }
          return;
        }
      }
    }
    const quoteChip = event.target?.closest?.(".inline-quote");
    if (quoteChip && prompt.getAttribute("aria-disabled") !== "true") {
      const moved = down && down.chip === quoteChip
        && Math.hypot(event.clientX - down.x, event.clientY - down.y) > 6;
      const sel = window.getSelection?.();
      if (!moved && (!sel || sel.isCollapsed)) {
        const quoteId = quoteChip.dataset?.quoteId || "";
        const matched = (state.selectedInlineQuotes || []).find(item => item.id === quoteId) || normalizeQuoteInput({
          id: quoteId || undefined,
          kind: quoteChip.dataset?.kind === "code" ? "code" : "message",
          role: quoteChip.dataset?.role || undefined,
          sourceMessageId: quoteChip.dataset?.inlineQuoteSourceMessageId || undefined,
          sourceThreadId: quoteChip.dataset?.inlineQuoteSourceThreadId || undefined,
          language: quoteChip.dataset?.inlineQuoteLanguage || undefined,
          placement: "inline",
          text: quoteChip.dataset?.inlineQuoteText || ""
        });
        if (matched && typeof openQuotePreviewPopover === "function") {
          event.stopPropagation();
          menuController.closeSkillMenu();
          menuController.closeFileMentionMenu();
          openQuotePreviewPopover(matched, quoteChip, {
            ownerPaneId: pane?.id || "main",
            container: prompt,
            pane,
            onRemove: lastQuotesDisabled ? null : target => {
              if (removePmInlineQuoteById(prompt, target?.id || quoteId)) {
                sendController.rememberDraft();
                updateSessionComposer();
                if (typeof syncMobileQuoteDock === "function") syncMobileQuoteDock(pane);
              }
            }
          });
          return;
        }
      }
    }
    menuController.updateSkillMenu();
    menuController.updateFileMentionMenu();
  }, { signal: lifecycleAbort.signal });

  function knownSkillsByIdentity(backend = activePaneBackend()) {
    const map = new Map();
    const isIsolated = backend === "claude" || backend === "antigravity";
    const add = list => {
      if (!Array.isArray(list)) return;
      for (const item of list) {
        if (!item?.name || !item?.path) continue;
        if (isIsolated ? item.backend !== backend : (item.backend === "claude" || item.backend === "antigravity")) continue;
        const id = skillIdentity(item);
        if (!map.has(id)) map.set(id, item);
      }
    };
    add(skillChoices);
    for (const record of skillCatalogs.values()) {
      if (!record) continue;
      if (isIsolated ? record.backend === backend : !["claude", "antigravity"].includes(record.backend)) {
        add(record.data);
      }
    }
    if (!isIsolated) add(globalSkillChoices);
    return map;
  }

  function applyPastedCodexSkills(parsedSkills, rangeOverride = null) {
    if (!parsedSkills?.skills?.length) return false;
    const res = pastePmCodexSkills(prompt, parsedSkills, knownSkillsByIdentity(activePaneBackend()), { rangeOverride });
    if (!res?.handled) return false;
    if (res.skippedOnly) {
      if (res.overflowed) notice("最多选择 16 项 Skill", true);
      else if (res.duplicateCount > 0) notice("已选择该 Skill");
      return true;
    }
    if (res.overflowed) notice("最多选择 16 项 Skill", true);
    return true;
  }

  function applyPastedInlineMentions(parsedInline, rangeOverride = null) {
    if (!parsedInline?.skills?.length && !parsedInline?.fileMentions?.length && !parsedInline?.inlineQuotes?.length) return false;
    const backend = activePaneBackend();
    const res = pastePmInlineMentions(prompt, parsedInline, knownSkillsByIdentity(backend), {
      rangeOverride,
      backend
    });
    if (!res?.handled) return false;
    if (res.skippedOnly) {
      if (res.skillOverflowed || res.overflowed) notice("最多选择 16 项 Skill", true);
      else if (res.duplicateCount > 0) notice("已选择该 Skill");
      return true;
    }
    if (res.skillOverflowed) notice("最多选择 16 项 Skill", true);
    if (res.fileOverflowed) notice(`单条消息最多提及 ${MAX_FILE_MENTIONS} 个工作区文件或目录`, true);
    if (res.quoteOverflowed) notice(`单条消息最多插入 ${MAX_INLINE_QUOTES} 处行内短引用`, true);
    return true;
  }

  prompt.onselect = () => {
    if (prompt.editHistory?.composing) return;
    menuController.updateSkillMenu();
    menuController.updateFileMentionMenu();
  };
  prompt.oninput = event => {
    // 真实浏览器输入统一由 ProseMirror dispatchTransaction -> onDocChanged 在 domObserver 冲刷后单源驱动，
    // 此处仅接管外部合成 input 事件（如脚本设 prompt.value 后派发 input），防止打断 ProseMirror 输入观察器。
    if (event?.isTrusted) return;
    handleSessionPromptInput(event);
    // 用户要求缩短首条消息的等待：开始输入时提前启动 Claude CLI（见 composer/warm.js）。
    if (capabilities?.warmOnInput === true) warmSessionOnInput();
  };
  prompt.onblur = event => {
    if (!event.relatedTarget?.closest?.(".skill-menu")) menuController.closeSkillMenu();
    if (!event.relatedTarget?.closest?.(".file-mention-menu")) menuController.closeFileMentionMenu();
  };
  prompt.handleContextMenuCopy = async ({ snapshot } = {}) => {
    const copyRange = resolvePromptSelectionRange(prompt, snapshot?.pmRange || snapshot?.range, { requireNonCollapsed: true });
    const serialized = copyRange ? serializePromptSelectionForClipboard(prompt, copyRange, { includePlainOnly: true }) : null;
    if (!serialized) return { handled: false };
    if (serialized.plainOnly) {
      // 仅选中前置 Goal/Scheduled 徽章而无正文时不覆写用户剪贴板为空串。
      if (!serialized.plain) return { handled: true };
      // 多行纯文本直接按 ProseMirror Slice 单换行复制，避免 Chromium selection.toString() 双换行 \n\n。
      await copyText(serialized.plain);
    } else {
      await copyRichContent(serialized);
    }
    return { handled: true };
  };
  prompt.handleContextMenuCut = async ({ snapshot } = {}) => {
    if (disposed || !prompt.isConnected || isPromptReadOnly() || prompt.disabled) return { handled: true };
    // 单一权威 ProseMirror 文档区间：不再依赖 DOM Selection 存活，彻底免疫 HTTP 降级 textarea 破坏选区。
    const cutRange = resolvePromptSelectionRange(prompt, snapshot?.pmRange || snapshot?.range, { requireNonCollapsed: true });
    const serialized = cutRange ? serializePromptSelectionForClipboard(prompt, cutRange, { includePlainOnly: true }) : null;
    if (!serialized) return { handled: false };
    const beforeSel = promptSelection(prompt, cutRange);
    const beforeValue = promptPlainText(prompt);
    const beforeSkillSig = JSON.stringify(state.selectedSkills.map(s => [skillIdentity(s), s._offset ?? 0]));
    const beforeFileSig = JSON.stringify((state.selectedFileMentions || []).map(m => [m.path, m.isDir === true, m._offset ?? 0]));
    const beforeQuoteSig = JSON.stringify((state.selectedInlineQuotes || []).map(q => [q.id || "", q.text || "", q._offset ?? 0]));
    const cutEpoch = pane.bindingEpoch;
    const cutOwner = getOwnerScope();
    const cutQueued = activeEditingQueued();
    const cutEditing = capabilities?.allowEdit === true ? editingMessage : null;
    const copied = serialized.plainOnly
      ? (serialized.plain ? await copyText(serialized.plain, { silent: true }) : true)
      : await copyRichContent(serialized, { silent: true });
    if (!copied) return { handled: true };
    if (disposed || !prompt.isConnected || isPromptReadOnly() || prompt.disabled
        || pane.bindingEpoch !== cutEpoch || getOwnerScope() !== cutOwner
        || (capabilities?.queuedEdit === true && activeEditingQueued() !== cutQueued)
        || (capabilities?.allowEdit === true && editingMessage !== cutEditing)) {
      return { handled: true };
    }
    syncSelectedSkillsFromPrompt(prompt);
    const afterSkillSig = JSON.stringify(state.selectedSkills.map(s => [skillIdentity(s), s._offset ?? 0]));
    const afterFileSig = JSON.stringify((state.selectedFileMentions || []).map(m => [m.path, m.isDir === true, m._offset ?? 0]));
    const afterQuoteSig = JSON.stringify((state.selectedInlineQuotes || []).map(q => [q.id || "", q.text || "", q._offset ?? 0]));
    if (promptPlainText(prompt) !== beforeValue || afterSkillSig !== beforeSkillSig || afterFileSig !== beforeFileSig || afterQuoteSig !== beforeQuoteSig) {
      return { handled: true };
    }
    focusPromptEditor(prompt, { intent: "user-edit", requireFocusGuard: false });
    prompt.setRangeText("", beforeSel.start, beforeSel.end, "start", {
      pmRange: { from: cutRange.pmFrom, to: cutRange.pmTo },
      separateHistory: true,
      syncSource: "user",
      inputType: "deleteByCut"
    });
    return { handled: true };
  };
  // 为 ui/text-context-menu.js 提供受控聚焦钩子，避免右键全选/复制/粘贴/剪切绕过单一焦点门面直接塞焦进 24px 紧凑框
  prompt.focusForContextMenu = ({ intent = "user-edit" } = {}) =>
    focusPromptEditor(prompt, { intent, requireFocusGuard: false });

  prompt.handleContextMenuPaste = async ({ snapshot } = {}) => {
    if (disposed || !prompt.isConnected || isPromptReadOnly() || prompt.disabled) return { handled: true };
    // 硬离线时附件上传已禁用，右键粘贴直接交由 text-context-menu.js 原生纯文本剪贴板路径完成本地草稿粘贴，避免被 attachments.pasteFromContextMenu() 静默吞掉。
    if (!isPaneConnected()) return { handled: false };
    const pasteEpoch = pane.bindingEpoch;
    const pasteOwner = getOwnerScope();
    const pasteBackend = activePaneBackend();
    const pasteQueued = activeEditingQueued();
    const pasteEditing = capabilities?.allowEdit === true ? editingMessage : null;
    const beforeValue = promptPlainText(prompt);
    const pasteRange = resolvePromptSelectionRange(prompt, snapshot?.pmRange || snapshot?.range);
    const beforeSel = promptSelection(prompt, pasteRange);
    const result = await attachments.pasteFromContextMenu();
    if (!result?.handled) return result;
    // 跨 await 守卫：会话/实例/状态失效时直接终止，绝不将 result.text 透传给外层右键菜单绕过禁用态或覆写新草稿。
    if (disposed || !prompt.isConnected || isPromptReadOnly() || prompt.disabled
        || pane.bindingEpoch !== pasteEpoch || getOwnerScope() !== pasteOwner
        || activePaneBackend() !== pasteBackend
        || (capabilities?.queuedEdit === true && activeEditingQueued() !== pasteQueued)
        || (capabilities?.allowEdit === true && editingMessage !== pasteEditing)) {
      return { handled: true };
    }
    if (result.attached === true) {
      focusPromptEditor(prompt, { intent: "user-edit", requireFocusGuard: false });
      return { handled: true };
    }
    const rawText = typeof result.text === "string" ? result.text.replace(/\r\n?/g, "\n") : "";
    const rawHtml = typeof result.html === "string" ? result.html : "";
    if (!rawText && !rawHtml) return { handled: true };
    const sameContent = promptPlainText(prompt) === beforeValue;
    const targetPmRange = sameContent && pasteRange ? { from: pasteRange.pmFrom, to: pasteRange.pmTo } : null;
    const targetSel = sameContent ? beforeSel : promptSelection(prompt);
    focusPromptEditor(prompt, { intent: "user-edit", requireFocusGuard: false });
    const ctxRange = targetPmRange ? { pmFrom: targetPmRange.from, pmTo: targetPmRange.to } : null;
    const parsedCtxInline = parsePastedInlineMentionsFromHtml(rawHtml, pasteBackend);
    if (parsedCtxInline && applyPastedInlineMentions(parsedCtxInline, ctxRange)) {
      return { handled: true };
    }
    const parsedCtxSkills = parsePastedCodexSkills({ html: rawHtml, plain: rawText, backend: pasteBackend });
    if (parsedCtxSkills?.skills?.length) {
      applyPastedCodexSkills(parsedCtxSkills, ctxRange);
      return { handled: true };
    }
    if (!rawText) return { handled: true };
    prompt.setRangeText(rawText, targetSel.start, targetSel.end, "end", {
      pmRange: targetPmRange,
      separateHistory: true,
      syncSource: "user",
      inputType: "insertFromPaste"
    });
    return { handled: true };
  };

  let plainTextPasteUntil = 0;

  function handlePromptKeydown(event) {
    if ((event.ctrlKey || event.metaKey) && event.shiftKey && !event.altKey
        && String(event.key || "").toLowerCase() === "v") {
      // 对齐 Codex App Shift+Paste 纯文本粘贴模式：短窗期内跳过 Skill Markdown/HTML 还原，按字面纯文本粘贴。
      plainTextPasteUntil = Date.now() + 250;
    }
    attachments.handleLocalPasteShortcut(event);
    if (menuController.handleSlashKeydown(event)) return true;
    if (menuController.handleAtKeydown?.(event)) return true;
    // 用户要求参考 Codex App：空输入框且无弹出菜单打开时，按上方向键快捷取回最后一条可编辑的排队消息。
    if (capabilities?.queuedEdit === true && event.key === "ArrowUp" && !event.repeat
        && !event.ctrlKey && !event.metaKey && !event.altKey && !event.shiftKey
        && !activePopup && skillMenu.hidden !== false
        && (typeof fileMentionMenu === "undefined" || fileMentionMenu?.hidden !== false)
        && modelMenu.hidden !== false
        && maybeEditLastQueuedMessageFromKeydown(pane)) {
      event.preventDefault();
      return true;
    }
    // 用户拍板（OPT-010，2026-12-08）：按当前发送快捷键模式统一判定发送与防重；
    // 命中发送键时阻止默认插入空行，仅在当前非停止态且有可发送内容（含正文、内联 Skill/文件提及芯片、附件或 OPT-011 引用）或正在队列编辑时执行发送。
    const enterAction = resolveSendShortcutAction(event, {
      mode: currentSendShortcutMode(),
      isComposing: Boolean(prompt.editHistory?.composing),
      allowShiftEnterNewline: true,
      touchOnly: isAndroidContainer() || isTouchOnlyShortcutEnvironment(),
      isAppleTouch: isAppleTouchShortcutPlatform()
    });
    if (enterAction === "send") {
      event.preventDefault();
      menuController.closeSkillMenu();
      menuController.closeFileMentionMenu?.();
      const effectivePromptText = composerPrompt(
        promptPlainText(prompt),
        state.selectedSkills,
        Boolean(state.selectedGoal),
        state.selectedFileMentions || [],
        state.selectedInlineQuotes || []
      );
      const editingQueuedNow = Boolean(activeEditingQueued());
      const hasInput = Boolean(
        effectivePromptText
        || attachments.hasAttachments()
        || (Array.isArray(state.quotedReferences) && state.quotedReferences.length > 0)
        || (Array.isArray(state.selectedInlineQuotes) && state.selectedInlineQuotes.length > 0)
        || editingQueuedNow
      );
      if (hasInput && sendBtn.dataset.action !== "stop") {
        // 用户要求（2026-12-08）：发送按钮处于禁用态时按 state.blockedBy 与 state.quoteConflictReason 分工处理快捷键：
        // 1) 引用冲突（quotes-conflict，或 goal 态同时存在 quoteConflictReason）直接弹出提示并阻断，绝不穿透提交；
        // 2) 纯锁定态（SILENT_KEY_BLOCKED_STATES，及非队列编辑下的 empty）静默阻断；
        // 3) 其余前置校验提示态（goal / project-required / images-loading / fast-saving / permissions-saving /
        //    pending-receipt / compaction-* / images-unsupported / files-unsupported / claude-running 及队列编辑下的 empty）
        //    放行执行 pane.sendMessage()，由 sendSessionMessage() / submitQueuedMessageEdit() 前置校验弹 notice(...) 且不穿透后端。
        if (sendBtn.disabled) {
          const blocked = state.blockedBy || "";
          if (blocked === "quotes-conflict" || (blocked === "goal" && state.quoteConflictReason)) {
            if (state.quoteConflictReason) notice(state.quoteConflictReason, true);
            return true;
          }
          if (SILENT_KEY_BLOCKED_STATES.has(blocked) || (blocked === "empty" && !editingQueuedNow)) {
            return true;
          }
        }
        void pane.sendMessage();
      }
      return true;
    }
    if (enterAction === "ignore" && event.key === "Enter" && !event.isComposing && event.keyCode !== 229) {
      // 长按防重（event.repeat）：拦截连发且阻止插入空行；真正 IME 组合态保持返回 false 交由输入法。
      event.preventDefault();
      return true;
    }
    return false;
  }

  function handlePromptDrop(activeView, event) {
    const dt = event?.dataTransfer;
    if (!dt) return false;
    const html = dt.getData("text/html") || "";
    const text = (dt.getData("text/plain") || "").replace(/\r\n?/g, "\n");
    if (!html && !text) return false;
    // 用户向紧凑态输入框拖入任何文本/Skill 内容时，先将 card 切至 composer-focus 恢复 80px 编辑区，
    // 防止写入后触发 onDocChanged -> syncApprovalDockState 把焦点踢出。
    if (!isPromptReadOnly() && !prompt.disabled) expandComposerForApprovalEditing(approvalArea);
    // 按当前会话后端路由到统一混合解析与去重/16 上限/32 上限/目录补全管线，严禁跨后端混入；
    // 跨后端 HTML 交由 ProseMirror transformPasted + invariantsPlugin 降级为纯文本。
    const backend = activePaneBackend();
    const parsedInline = parsePastedInlineMentionsFromHtml(html, backend);
    const parsedSkills = !parsedInline ? parsePastedCodexSkills({ html, plain: text, backend }) : null;
    if (!parsedInline && !parsedSkills?.skills?.length) return false;
    event.preventDefault();
    const coords = activeView.posAtCoords({ left: event.clientX, top: event.clientY });
    const dropRange = coords && Number.isInteger(coords.pos)
      ? { pmFrom: coords.pos, pmTo: coords.pos }
      : resolvePromptSelectionRange(prompt);
    if (parsedInline) applyPastedInlineMentions(parsedInline, dropRange);
    else if (parsedSkills?.skills?.length) applyPastedCodexSkills(parsedSkills, dropRange);
    // 拖放本身即显式用户编辑手势，跨面板或从外部搜索框拖入时不受旧 focusedPane 门卫拦截
    focusPromptEditor(prompt, { intent: "user-edit", requireFocusGuard: false });
    return true;
  }

  function handlePromptPaste(event) {
    // 用户要求图片、文件、目录可粘贴；独立客户端补读 CF_HDROP，网页只读取本次剪贴板授予的对象。
    if (attachments.handleLocalPaste(event)) return true;
    if (attachments.handleImagePaste(event)) return true;
    event.preventDefault();
    const text = (event.clipboardData?.getData("text/plain") || "").replace(/\r\n?/g, "\n");
    const html = event.clipboardData?.getData("text/html") || "";
    // 连续快速粘贴超长文本时，若前序附件仍在读取中则提示等待，避免穿透折叠把巨型文本塞入编辑框。
    if (text.length >= LONG_PASTE_TEXT_THRESHOLD && attachments.isLoading()) {
      notice("附件正在读取，请稍后再粘贴长文本", true);
      return true;
    }
    const selectionBeforePaste = promptSelection(prompt);
    const pastePmRange = resolvePromptSelectionRange(prompt);
    const start = selectionBeforePaste.start, end = selectionBeforePaste.end;
    const beforeValue = prompt.value;
    const pasteBindingEpoch = pane.bindingEpoch;
    const pasteQueuedEdit = activeEditingQueued();
    const pasteEditingMessage = capabilities?.allowEdit === true ? editingMessage : null;
    if (attachments.shouldFoldPastedText(text)) {
      // 用户要求超长粘贴文本自动折叠为文件附件；仅未触发折叠（如被条件跳过）且会话与编辑模式均未变化时回退插入，
      // 期间若用户继续打字则按最新光标位置插入，避免过期选区覆写正文。
      void attachments.foldPastedTextToAttachment(text).then(folded => {
        if (folded || disposed || pasteBindingEpoch !== pane.bindingEpoch
            || (capabilities?.queuedEdit === true && activeEditingQueued() !== pasteQueuedEdit)
            || (capabilities?.allowEdit === true && editingMessage !== pasteEditingMessage)
            || isPromptReadOnly() || prompt.disabled) return;
        const sameText = prompt.value === beforeValue;
        const insertStart = sameText ? start : prompt.selectionStart;
        const insertEnd = sameText ? end : prompt.selectionEnd;
        prompt.setRangeText(text, Math.min(insertStart, prompt.value.length), Math.min(insertEnd, prompt.value.length), "end", {
          pmRange: sameText && pastePmRange ? { from: pastePmRange.pmFrom, to: pastePmRange.pmTo } : null,
          separateHistory: true,
          syncSource: "user",
          inputType: "insertFromPaste"
        });
      });
      return true;
    }
    // 全部实例（非 Ctrl/Cmd+Shift+V 纯文本粘贴）支持同后端剪贴板 HTML（编辑区/气泡）无损还原内联 Skill 标签，
    // Codex 额外支持纯文本 [$name](...SKILL.md) 链接；跨后端粘贴严格降级为纯文本防串味。
    const forcePlainPaste = Date.now() <= plainTextPasteUntil;
    plainTextPasteUntil = 0;
    const pasteBackend = activePaneBackend();
    const parsedInline = !forcePlainPaste
      ? parsePastedInlineMentionsFromHtml(html, pasteBackend)
      : null;
    if (parsedInline && applyPastedInlineMentions(parsedInline, pastePmRange)) {
      return true;
    }
    const parsedSkills = !forcePlainPaste
      ? parsePastedCodexSkills({ html, plain: text, backend: pasteBackend })
      : null;
    if (parsedSkills?.skills?.length) {
      applyPastedCodexSkills(parsedSkills, pastePmRange);
      return true;
    }
    if (!text) return true;
    prompt.setRangeText(text, start, end, "end", {
      pmRange: pastePmRange ? { from: pastePmRange.pmFrom, to: pastePmRange.pmTo } : null,
      separateHistory: true,
      syncSource: "user",
      inputType: "insertFromPaste"
    });
    return true;
  }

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
    focusComposer: focusSessionComposer,
    updateComposer: updateSessionComposer,
    draftKey: getDraftKey,
    draftSnapshot: () => sendController.draftSnapshot(),
    rememberDraft: () => sendController.rememberDraft(),
    restoreDraft: key => sendController.restoreDraft(key),
    canAddQuote,
    addQuote,
    removeQuote,
    clearQuotes,
    setQuotes,
    canInsertFileMention,
    insertFileMention,
    setSelectedFileMentions,
    setSelectedInlineQuotes,
    focusAfterQuote,
    renderQueueArea: () => auxController.renderQueueArea(),
    renderGoalStatus: () => auxController.renderGoalStatus(),
    clearSubmittedInput: (payload, options) => sendController.clearSubmittedInput(payload, options),
    restoreDraftFromRecovery: (payload, options) => sendController.restoreDraftFromRecovery(payload, options),
    updateContextUsage: () => updateContextUsageFor(contextInfoBtn, activeThread()?.tokenUsage || (!fixedThread ? currentThreadDisplay()?.tokenUsage || null : null)),
    closeMenus: options => {
      closeApprovalDeckOverlays(approvalArea);
      menuController.closeMenus(options);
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
    onRebind: options => {
      menuController.resetSlashSuppression();
      menuController.resetAtSuppression();
      menuController.closeMenus();
      resetApprovalPanelState(approvalArea, { notify: true });
      sendController.onRebind(options);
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
      cancelPendingFocus();
      cancelQuestionAutoAdvance(approvalArea);
      closeApprovalDeckOverlays(approvalArea);
      // pane.setVisible(false) 在调用 onHidden 前已将 visible 置 false，此处须显式复位 composer-focus，
      // 避免切回侧边会话标签后卡片滞留在 38px 胶囊态。
      if (hasActiveApprovalRequests(approvalArea) && getApprovalPanelMode(approvalArea) === "composer-focus") {
        setApprovalPanelMode(approvalArea, "card");
      }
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
      cancelQuestionAutoAdvance(approvalArea);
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
      finishCompactExpandTransition({ resize: false });
      cancelPendingFocus();
      unregisterComposerFocusOverlay();
      resetApprovalPanelState(approvalArea, { notify: false, dispose: true });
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
    }
  };
}
