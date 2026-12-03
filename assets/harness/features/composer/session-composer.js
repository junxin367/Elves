// 统一可实例化会话输入区工厂（SessionComposer）：
// 组合主面板能力（新建会话/项目与实例选择、权限选择、排队编辑、Claude 用量、滚动折叠）与
// 侧边子控制器（session-menu-controller / session-send-controller / session-aux-controller），
// 以同构 DOM 骨架与 AbortController 生命周期为任意可写会话面板（main / side）提供完整输入与交互能力。

import {
  LONG_PASTE_TEXT_THRESHOLD, clearComposerAttachments, composerAttachmentsLoading,
  createComposerAttachmentsController, foldPastedTextToAttachment, handleComposerImagePaste,
  handleComposerLocalPaste, handleComposerLocalPasteShortcut, mountComposerAttachments,
  pasteComposerFromContextMenu, shouldFoldPastedText
} from "../../attachments.js";
import { prepareRemoteTunnelAccess } from "../../channels.js";
import { permissionOptions } from "../../permissions.js";
import { isAndroidContainer } from "../../platform.js";
import { createWorkspaceBranch } from "../../session-files.js";
import {
  closeComposerMenus, loadModels, renderGoalStatus, renderQueueArea, updateComposer
} from "../../core/actions.js";
import { pathContainsNode, registerOverlay } from "../../core/overlay-coordinator.js";
import { connected, nativeConnectionVersion, pageLeaving, session } from "../../core/state.js";
import { randomId } from "../../core/util.js";
import { createButton } from "../../ui/button.js";
import { button, element } from "../../ui/dom.js";
import { icon, promptOptimizationIcon } from "../../ui/icons.js";
import { notice } from "../../ui/notice.js";
import { activePopup, closePopup, openPopup, togglePopup } from "../../ui/popup.js";
import { selectControl, setSelectValue } from "../../ui/select.js";
import { composerTooltips, installComposerTooltips, setComposerTooltips } from "../../ui/tooltip.js";
import { compactionInProgress, compactionLocked, compactionQueueSendReason, currentCompaction } from "../conversation/compaction.js";
import { receiptActivityForThread } from "../conversation/receipt-context.js";
import { isSessionMissing, resolveSessionComposerMode } from "../conversation/session-model.js";
import { selectGoalCommand } from "../goal/composer.js";
import { isElvesClient } from "../main-navigation.js";
import { openImagePreview } from "../messages/media-state.js";
import { editingMessage } from "../messages/message-edit.js";
import { maybeEditLastQueuedMessageFromKeydown, undoQueuedMessageEdit } from "../queue/queued-edit.js";
import { editingQueuedMessage } from "../queue/state.js";
import {
  activeBackend, isAntigravity, isClaude, privateInputScope, threadReadOnly
} from "../session/capabilities.js";
import { activeInstanceId, newChatBackendOptions } from "../session/instances.js";
import { claudeUsageState, closeClaudeUsageTip, mountClaudeUsage } from "./claude-usage.js";
import { closeModelMenu, closeSkillMenu, fitComposerMenu, refitComposerMenus, renderModelMenu } from "./composer-menus.js";
import {
  mountComposerScroll, releaseThreadHolders, retryThreadOwnership, sendMessage, stopGeneration
} from "./composer.js";
import {
  isSideThreadExpired, isThreadOwnedElsewhere, isThreadReleasableElsewhere, parseGoalPrefix,
  supportsSessionGoalComposer
} from "./composer-rules.js";
import { creationInstanceId } from "./creation-state.js";
import { clearSubmittedDraft, recoverFailedInput, restoreDraft } from "./draft-restore.js";
import { draftKey, rememberDraft } from "./drafts.js";
import {
  closeContextUsageTip, contextUsageTip, mountContextUsage, mountContextUsageFor,
  updateContextUsage, updateContextUsageFor
} from "./metrics.js";
import { modelContextKey, modelForId } from "./model-catalog.js";
import { toggleRemoteFast } from "./models.js";
import { changeCreationBackend, changeCreationProject } from "./new-chat.js";
import {
  defaultModelEffort, modelDefaults, models, modelsLoadedAt, setModelQuery
} from "./options-state.js";
import { changeComposerPermissions, loadInstancePermissionCatalog } from "./permissions.js";
import { configurePromptEditor } from "./prompt-edit-history.js";
import {
  composerPrompt, effortLabels, focusPromptEnd, forgetPromptCanonicalText, promptDomText, promptPlainText,
  promptSelection, resizeComposerInput, resizeEditorInput, restorePromptCanonicalContent, setPromptSelection,
  syncPromptTrailingBreak, syncSelectedSkillsFromPrompt, writePromptContent
} from "./prompt-editor.js";
import { activatePromptOptimization, openPromptOptimizationSettings } from "./prompt-optimization.js";
import { openScheduledMessagePicker } from "./scheduled-message.js";
import { removeAdjacentPromptToken, selectSkill } from "./selected-skills.js";
import { moveSlashIndex, skillIndex } from "./skill-catalog.js";
import {
  ensureAntigravityCommandCatalog, handlePromptInput, renderSkillMenu, selectCompactCommand,
  selectForkCommand, selectPromptOptimizationCommand, slashMenuEntries, updateSkillMenu
} from "./skills.js";
import { warmSessionOnInput } from "./warm.js";
import { createSessionAuxController } from "./session-aux-controller.js";
import { createSessionMenuController } from "./session-menu-controller.js";
import { createSessionSendController } from "./session-send-controller.js";

export function createSessionComposer(pane, capabilities = pane.capabilities || {}) {
  const hostMode = capabilities?.hostComposerDom === true;
  const threadId = pane.threadId;
  const ownerScope = privateInputScope(session);

  const state = {
    selectedSkills: [],
    selectedGoal: null,
    selectedScheduledAt: null,
    selectedModel: "",
    selectedEffort: "",
    sending: false,
    sendingPayload: null,
    stopping: false,
    compactingSubmit: false
  };

  let disposed = false;
  const lifecycleAbort = new AbortController();
  let focusPending = false;
  let suppressHistoryBeforeInputUntil = 0;

  // 构建可写会话输入区统一同构 DOM（main 与 side 共享完全一致的容器与控件层次，按 capabilities 条件装配专属控件）
  const composerArea = element("div", "composer-area");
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
  if (capabilities?.allowCreating === true && hostMode) {
    projectSelectSlot = element("div", "new-chat-project");
    projectSelectSlot.id = "project-select-slot";
    projectSelectSlot.hidden = true;
    projectSelect = selectControl("project-select", "新会话项目", [], "", "new-chat-project-select", selected =>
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
    clearProjectBtn.id = "clear-new-chat-project";
    clearProjectBtn.hidden = true;
    clearProjectBtn.append(icon("closeCircle"));
    projectControl.append(projectSelect, clearProjectBtn);
    branchBadge = createWorkspaceBranch();
    branchBadge.id = "new-chat-branch";
    branchBadge.classList.add("new-chat-branch");
    branchBadge.setAttribute("aria-live", "polite");
    // 用户要求类型按钮去掉箭头、保留品牌图标和名称；列表中的两类会话也共用相同标识。
    backendSelect = selectControl("new-chat-backend", "会话实例",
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
  const ownershipActions = element("div", "thread-ownership-actions");
  let ownershipRetryBtn, ownershipReleaseBtn;
  if (hostMode) {
    ownershipCopy.append(
      element("strong", "", "已在另一个应用中打开"),
      element("span", "", "请先在那边关闭会话，才能在这里继续。")
    );
    ownershipRetryBtn = element("button", "ui-button ui-button--text ui-button--sm text-button", "重试");
    ownershipRetryBtn.type = "button";
    ownershipRetryBtn.setAttribute("aria-busy", "false");
    // 用户要求在重试按钮右侧提供“关闭其他占用”，让用户不必知道是哪个应用占用也能继续；Claude 会话在本机客户端、网页、手机和 Android 都显示（见 threadReleasableElsewhere）。
    ownershipReleaseBtn = element("button", "ui-button ui-button--text ui-button--sm text-button danger-text", "关闭其他占用");
    ownershipReleaseBtn.type = "button";
    ownershipReleaseBtn.setAttribute("aria-busy", "false");
    ownershipReleaseBtn.hidden = true;
    ownershipActions.append(ownershipRetryBtn, ownershipReleaseBtn);
    ownershipBanner.append(ownershipIcon, ownershipCopy, ownershipActions);
  } else {
    const ownershipText = element("div", "thread-ownership-text");
    ownershipText.append(
      element("strong", "", "已在另一个应用中打开"),
      element("span", "muted", "另一个 Codex 或终端当前正持有此会话的写入权限。")
    );
    ownershipCopy.append(ownershipIcon, ownershipText);
    ownershipRetryBtn = createButton({
      label: "重试",
      accessibleLabel: "重试检查会话占用状态",
      variant: "secondary",
      size: "sm",
      onClick: () => void sendController.retryOwnership()
    });
    ownershipReleaseBtn = createButton({
      label: "关闭其他占用",
      accessibleLabel: "关闭其他应用对该会话的占用",
      variant: "secondary",
      size: "sm",
      onClick: () => void sendController.releaseOwnership()
    });
    ownershipReleaseBtn.hidden = true;
    ownershipActions.append(ownershipRetryBtn, ownershipReleaseBtn);
    ownershipBanner.append(ownershipCopy, ownershipActions);
  }

  const skillMenuId = hostMode ? "skill-menu" : `pane-skill-menu-${pane.id || randomId()}`;
  const form = element("form", "composer");
  const composerInput = element("div", "composer-input");
  const composerInputContent = element("div", "composer-input-content");
  const prompt = element("div", "prompt-editor");
  prompt.contentEditable = "true";
  prompt.spellcheck = true;
  prompt.setAttribute("role", "textbox");
  prompt.setAttribute("aria-multiline", "true");
  prompt.setAttribute("aria-label", hostMode ? "消息输入" : "发送侧边消息");
  prompt.setAttribute("aria-autocomplete", "list");
  prompt.setAttribute("aria-controls", skillMenuId);
  prompt.setAttribute("aria-expanded", "false");
  prompt.dataset.placeholder = hostMode
    ? "给 Codex 发送消息，输入 / 选择命令或 Skill…"
    : "向侧边会话提问，Ctrl+Enter 发送，/ 使用技能或命令";
  composerInputContent.append(prompt);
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
  if (capabilities?.permissions === true && hostMode) {
    // 用户要求权限紧邻“+”；小屏只展示图标，空白由此入口后的自动外边距吸收。
    permissionsBtn = selectControl("permission-button", "选择会话权限", permissionOptions("codex"), "configured",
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
  if (hostMode) contextInfoBtn.setAttribute("aria-controls", "context-usage-tooltip");

  const fastBtn = element("button", "icon-button fast-button");
  fastBtn.type = "button";
  fastBtn.setAttribute("aria-label", "开启本会话 Fast");
  fastBtn.setAttribute("aria-pressed", "false");
  fastBtn.setAttribute("aria-busy", "false");
  fastBtn.disabled = true;
  fastBtn.hidden = true;
  fastBtn.innerHTML = '<span class="fast-bolt" aria-hidden="true"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M13 2 3 14h8l-1 8 11-12h-8V2Z"/></svg></span>';

  const modelBtn = element("button", "text-button model-button", hostMode ? "正在读取模型…" : "选择模型");
  modelBtn.type = "button";
  modelBtn.setAttribute("aria-label", "选择模型与思考深度");
  modelBtn.setAttribute("aria-haspopup", "menu");
  modelBtn.setAttribute("aria-expanded", "false");
  if (hostMode) modelBtn.setAttribute("aria-controls", "model-settings");

  controls.append(addBtn, ...(permissionsBtn ? [permissionsBtn] : []), optimizeBtn, contextInfoBtn, fastBtn, modelBtn);

  const sendWrap = element("div", "composer-send");
  const sendStatus = element("span", "composer-send-status");
  sendStatus.setAttribute("role", "status");
  sendStatus.setAttribute("aria-live", "polite");
  const sendBtn = element("button", "send-button");
  sendBtn.type = "submit";
  sendBtn.setAttribute("aria-label", "发送消息");
  if (hostMode) sendBtn.append(icon("arrowUp"));
  sendWrap.append(sendStatus, sendBtn);

  toolbar.append(controls, sendWrap);

  const modelMenu = element("div", "composer-popover ui-menu model-settings");
  modelMenu.setAttribute("role", "menu");
  modelMenu.setAttribute("aria-label", "模型与思考深度");
  if (!hostMode && typeof modelMenu.showPopover === "function") {
    // 使用原生 Top Layer（popover="manual"）脱离 .workspace-reader 的 isolation: isolate，
    // 确保窄面板向左越界展开时不被主区审批卡、侧栏或主导航遮挡，同时保留 DOM 归属以供焦点与点击判定。
    modelMenu.setAttribute("popover", "manual");
  }
  modelMenu.hidden = true;

  const skillMenu = element("div", "composer-popover ui-menu skill-menu");
  skillMenu.id = skillMenuId;
  skillMenu.setAttribute("role", "listbox");
  skillMenu.setAttribute("aria-label", "命令与 Skill");
  skillMenu.hidden = true;

  form.append(composerInput, toolbar, modelMenu, skillMenu);

  const metricsNode = element("span", "composer-metrics");
  metricsNode.tabIndex = 0;
  metricsNode.setAttribute("aria-label", "会话 Token 统计");
  metricsNode.hidden = true;

  let claudeUsageBtn = null;
  if (capabilities?.claudeUsage === true && hostMode) {
    claudeUsageBtn = element("button", "claude-usage");
    claudeUsageBtn.type = "button";
    claudeUsageBtn.setAttribute("aria-label", "查看 Claude 账号信息");
    claudeUsageBtn.setAttribute("aria-controls", "claude-usage-tooltip");
    claudeUsageBtn.setAttribute("aria-expanded", "false");
    claudeUsageBtn.hidden = true;
  }

  // 主宿主唯一实例设置标准语义 ID 以兼容现有辅助模块与独立样式；其余面板严格保持零 #id 冲突。
  if (hostMode) {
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

  composerAnchor.append(
    approvalArea, expiredBanner, ownershipBanner, form, metricsNode,
    ...(claudeUsageBtn ? [claudeUsageBtn] : [])
  );
  composerArea.append(
    composerContext, pendingArea,
    ...(projectSelectSlot ? [projectSelectSlot] : []),
    composerAnchor
  );
  pane.root.append(composerArea);

  const refs = {
    composerArea,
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
    backendSelect
  };

  if (hostMode) {
    // 阶段 B3 主会话宿主输入区：全部经由本统一工厂实例内 refs 与 AbortController 生命周期装配，
    // 同步向 overlay-coordinator 注册主面板浮层（模型菜单/斜杠菜单/上下文用量/Claude 用量），供 B4 统一收口。
    const unregisterHostOverlays = [];
    ownershipRetryBtn.onclick = () => void retryThreadOwnership();
    ownershipReleaseBtn.onclick = () => void releaseThreadHolders();
    configurePromptEditor(prompt);
    prompt.addEventListener("click", event => {
      // 禁用态编辑框不响应点击修改定时时间，与 style.css 的 not-allowed 光标及 DESIGN.md 第 46 条一致。
      if (event.target?.closest?.(".inline-scheduled") && event.currentTarget.getAttribute("aria-disabled") !== "true") {
        openScheduledMessagePicker();
      } else {
        void updateSkillMenu();
      }
    }, { signal: lifecycleAbort.signal });
    mountContextUsage();
    if (capabilities?.claudeUsage === true) mountClaudeUsage();
    (composerTooltips || setComposerTooltips(installComposerTooltips()));

    optimizeBtn.onclick = () => void activatePromptOptimization();
    fastBtn.onclick = () => void toggleRemoteFast();
    optimizeBtn.oncontextmenu = event => {
      event.preventDefault();
      // 触摸长按不触发 PC 右键设置，避免手机横屏时因视口变宽而改变原交互。
      if (event.pointerType !== "touch") void openPromptOptimizationSettings();
    };
    optimizeBtn.onpointerdown = event => {
      if (event.isPrimary && event.button === 0 && document.activeElement === prompt) event.preventDefault();
    };

    mountComposerAttachments({
      form,
      prompt,
      onChange: () => { rememberDraft(); updateComposer(); },
      notice,
      onPreview: openImagePreview,
      allowUnifiedStagedInputs: () => session?.capabilities?.unifiedStagedInputs === true,
      allowStagedVideoPreview: () => session?.capabilities?.stagedVideoPreview === true,
      allowFileInputs: () => session?.capabilities?.localFileInput === true,
      prepareAccess: prepareRemoteTunnelAccess,
      allowDesktopImages: () => session?.capabilities?.desktopCodexImageInput === true && activeBackend() === "codex",
      canReadDesktopImages: () => session?.capabilities?.desktopCodexImageInput === true
    });

    const hostComposerScroll = capabilities?.composerScroll === true
      ? mountComposerScroll({ form, prompt, messages: pane.refs?.messages, skillMenu, modelMenu })
      : null;

    if (permissionsBtn) {
      permissionsBtn.onchange = () => void changeComposerPermissions();
      // 权限菜单沿用 Select 自带的点击开关；这里只读取 Claude 模式，避免同一次点击打开后又被关闭。
      permissionsBtn.addEventListener("click", () => {
        if (isClaude() || isAntigravity()) void loadInstancePermissionCatalog(activeInstanceId());
      }, { signal: lifecycleAbort.signal });
      const permissionKeydown = permissionsBtn.onkeydown;
      permissionsBtn.onkeydown = event => {
        permissionKeydown?.(event);
        if ((isClaude() || isAntigravity()) && ["ArrowUp", "ArrowDown", "Home", "End"].includes(event.key))
          void loadInstancePermissionCatalog(activeInstanceId());
      };
    }

    addBtn.popupDirection = "up";
    addBtn.popupClassName = "composer-add-popup";
    addBtn.popupWidth = 300;
    addBtn.onclick = () => {
      ensureAntigravityCommandCatalog({ interactive: true });
      togglePopup(addBtn);
      if (activePopup?.trigger === addBtn) activePopup.list.querySelector("button:not(:disabled)")?.focus();
    };
    addBtn.onkeydown = event => {
      if (["ArrowDown", "ArrowUp"].includes(event.key)) {
        event.preventDefault();
        ensureAntigravityCommandCatalog({ interactive: true });
        openPopup(addBtn, { edge: event.key === "ArrowUp" ? "last" : "first" });
        if (document.activeElement === addBtn) activePopup?.list.querySelector("button:not(:disabled)")?.focus();
      }
    };

    if (backendSelect) backendSelect.onchange = changeCreationBackend;
    if (projectSelect) projectSelect.onchange = changeCreationProject;

    form.onsubmit = async event => {
      event.preventDefault();
      if (threadReadOnly()) return;
      if (sendBtn.dataset.action === "stop") await pane.stopGeneration();
      else await pane.sendMessage();
    };
    sendBtn.onpointerdown = event => {
      if (event.isPrimary && event.button === 0
          && event.currentTarget.dataset.action !== "stop" && document.activeElement === prompt)
        event.preventDefault();
    };

    prompt.onkeydown = event => {
      if (threadReadOnly() || prompt.disabled) { event.preventDefault(); return; }
      if (event.isComposing) return;
      handleComposerLocalPasteShortcut(event);
      if ((event.ctrlKey || event.metaKey) && !event.altKey && !prompt.editHistory?.composing
          && ["z", "y"].includes(event.key.toLowerCase())) {
        event.preventDefault();
        suppressHistoryBeforeInputUntil = Date.now() + 80;
        const redo = event.key.toLowerCase() === "y" || event.shiftKey;
        const handled = prompt.editHistory?.[redo ? "redo" : "undo"]();
        // 用户要求参考 Codex App：输入历史已回到取回基线时，再按 Ctrl+Z 自动将当前排队编辑放回原队列位置；
        // 长按 repeat 只持续撤销文字，不自动连环放回队列，避免误操作。
        if (capabilities?.queuedEdit === true && !redo && !handled && !event.repeat) void undoQueuedMessageEdit();
        return;
      }
      if (!skillMenu.hidden && ["ArrowDown", "ArrowUp", "Enter", "Tab"].includes(event.key) && !event.ctrlKey && !event.metaKey) {
        const entries = slashMenuEntries();
        if (entries.some(entry => entry.enabled)) {
          event.preventDefault();
          if (event.key === "ArrowDown") { moveSlashIndex(entries, 1); renderSkillMenu(); }
          else if (event.key === "ArrowUp") { moveSlashIndex(entries, -1); renderSkillMenu(); }
          else {
            const entry = entries[skillIndex];
            if (entry?.type === "compact") selectCompactCommand();
            else if (entry?.type === "fork") selectForkCommand();
            else if (entry?.type === "goal") selectGoalCommand();
            else if (entry?.type === "promptOptimize") selectPromptOptimizationCommand();
            else if (entry?.type === "skill") selectSkill(entry.skill);
          }
          return;
        }
      }
      // 用户要求参考 Codex App：空输入框且无弹出菜单打开时，按上方向键快捷取回最后一条可编辑的排队消息。
      if (capabilities?.queuedEdit === true && event.key === "ArrowUp" && !event.repeat
          && !event.ctrlKey && !event.metaKey && !event.altKey && !event.shiftKey
          && !activePopup && skillMenu.hidden !== false && modelMenu.hidden !== false
          && maybeEditLastQueuedMessageFromKeydown()) {
        event.preventDefault();
        return;
      }
      if (["Backspace", "Delete"].includes(event.key)
          && removeAdjacentPromptToken(prompt, event.key === "Backspace" ? -1 : 1)) {
        event.preventDefault(); return;
      }
      if (event.key === "Enter" && (event.ctrlKey || event.metaKey) && !event.isComposing) {
        event.preventDefault(); void pane.sendMessage();
        return;
      }
      if (event.key === "Enter") {
        event.preventDefault();
        prompt.setRangeText("\n", prompt.selectionStart, prompt.selectionEnd, "end");
        handlePromptInput(event, { preserveCanonical: true });
      }
    };

    prompt.onbeforeinput = event => {
      if (threadReadOnly()) { event.preventDefault(); return; }
      if (!event.isComposing && !prompt.editHistory?.composing
          && ["historyUndo", "historyRedo"].includes(event.inputType)) {
        event.preventDefault();
        if (Date.now() <= suppressHistoryBeforeInputUntil) return;
        const undo = event.inputType === "historyUndo";
        const handled = prompt.editHistory?.[undo ? "undo" : "redo"]();
        if (capabilities?.queuedEdit === true && undo && !handled) void undoQueuedMessageEdit();
        return;
      }
      prompt.editHistory?.begin(event.inputType, false);
      const multilineInput = ["insertText", "insertFromPaste", "insertFromDrop"].includes(event.inputType);
      const insertedText = typeof event.data === "string" ? event.data
        : event.dataTransfer?.getData("text/plain") || "";
      if (!event.isComposing && multilineInput && /[\r\n]/.test(insertedText)) {
        event.preventDefault();
        const text = insertedText.replace(/\r\n?/g, "\n");
        prompt.setRangeText(text, prompt.selectionStart, prompt.selectionEnd, "end");
        handlePromptInput(event, { preserveCanonical: true });
        return;
      }
      if (!event.isComposing && ["deleteContentBackward", "deleteContentForward"].includes(event.inputType)
          && removeAdjacentPromptToken(prompt, event.inputType === "deleteContentBackward" ? -1 : 1)) {
        event.preventDefault(); return;
      }
      if (!event.isComposing && ["insertParagraph", "insertLineBreak"].includes(event.inputType)) {
        event.preventDefault();
        prompt.setRangeText("\n", prompt.selectionStart, prompt.selectionEnd, "end");
        handlePromptInput(event, { preserveCanonical: true });
      }
    };

    prompt.onpaste = event => {
      if (threadReadOnly()) { event.preventDefault(); return; }
      // 用户要求图片、文件、目录可粘贴；独立客户端补读 CF_HDROP，网页只读取本次剪贴板授予的对象。
      if (handleComposerLocalPaste(event)) return;
      if (handleComposerImagePaste(event)) return;
      event.preventDefault();
      const text = (event.clipboardData?.getData("text/plain") || "").replace(/\r\n?/g, "\n");
      // 连续快速粘贴超长文本时，若前序附件仍在读取中则提示等待，避免穿透折叠把巨型文本塞入编辑框。
      if (text.length >= LONG_PASTE_TEXT_THRESHOLD && composerAttachmentsLoading()) {
        notice("附件正在读取，请稍后再粘贴长文本", true);
        return;
      }
      const start = prompt.selectionStart, end = prompt.selectionEnd;
      const beforeValue = prompt.value;
      const pasteSelectionVersion = pane.bindingEpoch;
      const pasteQueuedEdit = editingQueuedMessage;
      const pasteEditingMessage = editingMessage;
      if (shouldFoldPastedText(text)) {
        // 用户要求超长粘贴文本自动折叠为文件附件；仅未触发折叠（如被条件跳过）且会话与编辑模式均未变化时回退插入，
        // 期间若用户继续打字则按最新光标位置插入，避免过期选区覆写正文。
        void foldPastedTextToAttachment(text).then(folded => {
          if (folded || disposed || pasteSelectionVersion !== pane.bindingEpoch
              || editingQueuedMessage !== pasteQueuedEdit || editingMessage !== pasteEditingMessage
              || threadReadOnly() || prompt.disabled) return;
          const insertStart = prompt.value === beforeValue ? start : prompt.selectionStart;
          const insertEnd = prompt.value === beforeValue ? end : prompt.selectionEnd;
          prompt.setRangeText(text, Math.min(insertStart, prompt.value.length), Math.min(insertEnd, prompt.value.length), "end");
          handlePromptInput({ inputType: "insertFromPaste", _elvesCanonicalUpdated: true }, { preserveCanonical: true });
        });
        return;
      }
      prompt.setRangeText(text, start, end, "end");
      handlePromptInput(event, { preserveCanonical: true });
    };

    prompt.handleContextMenuPaste = async () => {
      if (threadReadOnly()) return { handled: true };
      return await pasteComposerFromContextMenu();
    };
    prompt.oninput = event => {
      // 仅当规范文本已由前置程序化编辑（非组合态 Enter/beforeinput 换行或右键菜单 setRangeText）同步更新时才保留 promptCanonicalText；
      // 原生 Ctrl+X 剪切（deleteByCut）、未经 onpaste 的原生粘贴及组合态原生换行均直接改写 DOM 而未更新规范文本，必须清除旧缓存，防止还原被删内容。
      handlePromptInput(event, {
        preserveCanonical: (!event.isComposing && ["insertParagraph", "insertLineBreak"].includes(event.inputType))
          || event._elvesCanonicalUpdated === true
      });
      // 用户要求缩短首条消息的等待：开始输入时提前启动 Claude CLI（见 composer/warm.js）。
      if (capabilities?.warmOnInput === true) warmSessionOnInput();
    };
    prompt.oncompositionstart = () => prompt.editHistory?.startComposition();
    prompt.oncompositionend = event => {
      prompt.editHistory?.endComposition();
      handlePromptInput(event);
    };
    prompt.onkeyup = event => {
      if (!event.isComposing && ["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) void updateSkillMenu();
    };
    prompt.onselect = () => void updateSkillMenu();
    document.addEventListener("selectionchange", () => {
      if (!disposed && document.activeElement === prompt) void updateSkillMenu();
    }, { signal: lifecycleAbort.signal });
    prompt.onblur = event => { if (!event.relatedTarget?.closest?.(".skill-menu, #skill-menu")) closeSkillMenu(); };

    // 复合模型菜单也显式使用公共搜索参数，不能由渲染器默认给其他菜单开启搜索。
    modelBtn.searchMode = "auto";
    modelBtn.onclick = async () => {
      if (threadReadOnly()) return;
      const opening = modelMenu.hidden;
      closePopup(); closeComposerMenus();
      if (!opening) return;
      setModelQuery("");
      modelMenu.hidden = false; modelBtn.setAttribute("aria-expanded", "true");
      const cached = !!modelsLoadedAt;
      const owner = privateInputScope(session), contextKey = modelContextKey();
      const connectionGeneration = nativeConnectionVersion;
      const current = () => !disposed && modelMenu.isConnected && !modelMenu.hidden && privateInputScope(session) === owner
        && modelContextKey() === contextKey && nativeConnectionVersion === connectionGeneration;
      if (cached) {
        renderModelMenu(); modelMenu.querySelector('[aria-checked="true"]:not(:disabled)')?.focus();
      } else modelMenu.replaceChildren();
      // 历史读取只提供当前模型；用户点击后才加载该实例的完整选项，并明确显示加载或失败状态。
      if (!cached || isClaude() || isAntigravity()) modelMenu.append(element("p", "popover-empty muted", "正在读取可用模型…"));
      fitComposerMenu(modelMenu);
      try {
        await loadModels(false, { includeAvailable: isClaude() || isAntigravity() });
        if (!current()) return;
        renderModelMenu();
        if (!cached) modelMenu.querySelector('[aria-checked="true"]:not(:disabled)')?.focus();
      } catch (error) {
        if (!current()) return;
        renderModelMenu();
        modelMenu.prepend(element("p", "popover-empty error-text", error.message));
        fitComposerMenu(modelMenu);
      }
    };
    modelMenu.onkeydown = event => {
      if (event.isComposing) return;
      if (event.target?.classList?.contains("model-search") && ["Home", "End"].includes(event.key)) return;
      if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) return;
      const choices = [...modelMenu.querySelectorAll("button:not(:disabled)")];
      if (!choices.length) return;
      event.preventDefault();
      const current = choices.indexOf(document.activeElement);
      const index = event.key === "Home" ? 0 : event.key === "End" ? choices.length - 1
        : (current + (event.key === "ArrowDown" ? 1 : choices.length - 1)) % choices.length;
      choices[index].focus();
    };

    // 将主会话菜单与提示浮层统一登记进 overlay-coordinator，与侧边面板共享完全一致的优先级与外部点击/失焦/Esc 仲裁模型：
    // tooltip (10) -> popup (20) -> datetime (30) -> model-menu (40) -> skill-menu (45)。
    unregisterHostOverlays.push(
      registerOverlay({
        id: `main-context-tip:${pane.id}`,
        ownerPaneId: pane.id,
        kind: "tooltip",
        escPriority: 10,
        isOpen: () => Boolean(contextUsageTip && (!contextUsageTip.trigger || contextUsageTip.trigger === contextInfoBtn)),
        containsPath: path => pathContainsNode(path, contextUsageTip?.node) || pathContainsNode(path, contextInfoBtn),
        close: (reason, event) => {
          if (!contextUsageTip || (contextUsageTip.trigger && contextUsageTip.trigger !== contextInfoBtn)) return false;
          if (reason === "escape") event?.preventDefault?.();
          closeContextUsageTip();
          return true;
        }
      }),
      registerOverlay({
        id: `main-claude-usage:${pane.id}`,
        ownerPaneId: pane.id,
        kind: "tooltip",
        escPriority: 10,
        isOpen: () => Boolean(claudeUsageState?.tip),
        containsPath: path => pathContainsNode(path, claudeUsageState?.tip) || pathContainsNode(path, claudeUsageBtn),
        close: (reason, event) => {
          if (!claudeUsageState?.tip) return false;
          if (reason === "escape") event?.preventDefault?.();
          closeClaudeUsageTip();
          return true;
        }
      }),
      registerOverlay({
        id: `main-model-menu:${pane.id}`,
        ownerPaneId: pane.id,
        kind: "model-menu",
        escPriority: 40,
        isOpen: () => !modelMenu.hidden,
        isFocused: activeEl => Boolean(activeEl && (modelMenu.contains(activeEl) || modelBtn.contains(activeEl))),
        containsPath: path => pathContainsNode(path, modelMenu) || pathContainsNode(path, modelBtn),
        close: (reason, event) => {
          if (modelMenu.hidden) return false;
          if (reason === "escape") event?.preventDefault?.();
          closeModelMenu();
          if (reason === "escape") modelBtn.focus?.({ preventScroll: true });
          return true;
        }
      }),
      registerOverlay({
        id: `main-skill-menu:${pane.id}`,
        ownerPaneId: pane.id,
        kind: "skill-menu",
        escPriority: 45,
        isOpen: () => !skillMenu.hidden,
        containsPath: path => pathContainsNode(path, skillMenu) || pathContainsNode(path, prompt),
        close: (reason, event) => {
          if (skillMenu.hidden) return false;
          if (reason === "escape") event?.preventDefault?.();
          closeSkillMenu();
          return true;
        }
      })
    );

    return {
      refs,
      composerScroll: hostComposerScroll,
      observeNodes: () => [form, composerArea],
      isComposerReady: () => !disposed && prompt.isConnected && !prompt.disabled && !threadReadOnly(),
      focusComposer: ({ allowEmpty = true } = {}) => focusPromptEnd(prompt, { allowEmpty }),
      updateComposer: options => updateComposer(options),
      renderQueueArea: () => renderQueueArea(),
      renderGoalStatus: () => renderGoalStatus(),
      clearSubmittedInput: (payload, clearPrompt) => {
        if (payload) clearSubmittedDraft(payload, clearPrompt);
      },
      restoreDraftFromRecovery: record => {
        if (record?.id && record?.action) return recoverFailedInput(record);
        restoreDraft(draftKey());
        resizeComposerInput();
      },
      updateContextUsage: () => updateContextUsage(),
      closeMenus: options => {
        if (!options?.keepModel) closeModelMenu();
        if (!options?.keepSkill) closeSkillMenu();
        if (!options?.keepContextUsage && contextUsageTip?.trigger === contextInfoBtn) closeContextUsageTip();
      },
      refitMenus: () => refitComposerMenus(),
      sendMessage: () => sendMessage(),
      stopGeneration: () => stopGeneration(),
      onRebind: () => {
        closeModelMenu();
        closeSkillMenu();
      },
      onResize: () => {
        resizeEditorInput(prompt);
        refitComposerMenus();
      },
      onHidden: () => {
        closeModelMenu();
        closeSkillMenu();
      },
      dispose: () => {
        if (disposed) return;
        disposed = true;
        for (const unregister of unregisterHostOverlays.splice(0)) unregister();
        lifecycleAbort.abort();
        hostComposerScroll?.dispose?.();
        clearComposerAttachments({ resetDisabled: true });
        composerArea.remove();
      }
    };
  }

  const dom = {
    form, prompt, addBtn, optimizeBtn, contextInfoBtn, fastBtn, modelBtn, modelMenu, skillMenu,
    skillMenuId, ownershipRetryBtn, ownershipReleaseBtn, queuedArea, scheduledArea, goalArea,
    pendingArea, approvalArea, metricsNode
  };

  const isDisposed = () => disposed;
  const isScopeValid = () => !disposed && !pageLeaving && !!ownerScope && privateInputScope(session) === ownerScope;
  const activeThread = () => pane.state.thread?.id === threadId ? pane.state.thread : null;
  const isMissing = () => isSessionMissing(pane.state.lifecycle);
  const isReadOnly = () => {
    const t = activeThread();
    return !connected || isMissing() || !t || t.sideThreadClosed === true
      || (t.ephemeral !== false && isSideThreadExpired(t))
      || isThreadOwnedElsewhere(t) || threadReadOnly(threadId);
  };
  const isComposerReady = () => {
    const t = activeThread();
    return !disposed && pane.visible && !document.hidden && !pageLeaving
      && !isMissing()
      && !!t && !t.sideThreadClosed && !(t.ephemeral !== false && isSideThreadExpired(t))
      && !isThreadOwnedElsewhere(t)
      && !threadReadOnly(threadId) && prompt.isConnected && !prompt.disabled
      && !prompt.closest("[hidden],[inert]") && !document.querySelector("dialog[open]");
  };

  function effectiveModelId() {
    const t = activeThread();
    return state.selectedModel || t?.model || modelDefaults.model || models[0]?.model || "";
  }

  function effectiveEffort() {
    const t = activeThread();
    const model = modelForId(effectiveModelId());
    return state.selectedEffort || t?.reasoningEffort || defaultModelEffort(model, modelDefaults.reasoningEffort) || "";
  }

  function cancelPendingFocus() {
    if (!focusPending) return;
    focusPending = false;
    document.removeEventListener("pointerdown", cancelPendingFocus, true);
    document.removeEventListener("keydown", cancelPendingFocus, true);
  }

  function tryTransferFocus() {
    if (!focusPending || !isComposerReady()) return;
    cancelPendingFocus();
    if (document.hasFocus?.() === false) return;
    if (!focusPromptEnd(prompt, { allowEmpty: true })) prompt.focus({ preventScroll: true });
  }

  function focusSessionComposer() {
    if (disposed || !pane.visible) return;
    focusPending = true;
    document.addEventListener("pointerdown", cancelPendingFocus, true);
    document.addEventListener("keydown", cancelPendingFocus, true);
    tryTransferFocus();
  }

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
    allowDesktopImages: () => session?.capabilities?.desktopCodexImageInput === true && pane.backend === "codex",
    canReadDesktopImages: () => session?.capabilities?.desktopCodexImageInput === true
  });

  const auxController = createSessionAuxController({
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
    draftSnapshot: () => sendController.draftSnapshot(),
    rememberDraft: () => sendController.rememberDraft(),
    restoreDraft: () => sendController.restoreDraft(),
    updateComposer: options => updateSessionComposer(options)
  });

  const sendController = createSessionSendController({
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
    updateComposer: options => updateSessionComposer(options),
    renderPendingArea: () => auxController.renderPendingArea(),
    loadScheduledMessages: () => auxController.loadScheduledMessages()
  });

  const menuController = createSessionMenuController({
    pane,
    threadId,
    dom,
    state,
    attachments,
    lifecycleAbort,
    isDisposed,
    isReadOnly,
    activeThread,
    goalComposerReason: () => sendController.goalComposerReason(),
    effectiveModelId,
    effectiveEffort,
    rememberDraft: () => sendController.rememberDraft(),
    updateComposer: options => updateSessionComposer(options),
    triggerCompaction: () => sendController.triggerCompaction(),
    activateOptimization: () => sendController.activateOptimization(),
    openSchedulePicker: () => auxController.openSchedulePicker(),
    getScheduleDialog: () => auxController.getScheduleDialog(),
    fitApprovalArea: () => auxController.fitApprovalArea()
  });

  configurePromptEditor(prompt, {
    getSelectedSkills: () => state.selectedSkills,
    setSelectedSkills: value => { state.selectedSkills = Array.isArray(value) ? value : []; },
    getSelectedGoal: () => state.selectedGoal,
    setSelectedGoal: value => { state.selectedGoal = value || null; },
    getSelectedScheduledAt: () => state.selectedScheduledAt,
    setSelectedScheduledAt: value => { state.selectedScheduledAt = Number.isSafeInteger(value) && value > 0 ? value : null; },
    getScope: () => JSON.stringify([ownerScope, threadId]),
    onInput: (event, options) => handleSessionPromptInput(event, options),
    onTokenRemoved: () => {
      sendController.rememberDraft();
      updateSessionComposer();
      menuController.closeSkillMenu();
    }
  });

  mountContextUsageFor(contextInfoBtn, {
    getTokenUsage: () => pane.state.thread?.tokenUsage || null,
    prompt
  });

  function updateSessionComposer({ followEnd = false } = {}) {
    if (disposed) return;
    const t = activeThread();
    const missing = isMissing();
    const composerMode = resolveSessionComposerMode(pane.state.lifecycle, t);
    const closed = composerMode === "closed";
    const expired = composerMode === "expired_banner" || composerMode === "idle_released_banner";
    const ownedElsewhere = composerMode === "ownership_banner";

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
    ownershipReleaseBtn.hidden = missing || !ownedElsewhere || !isThreadReleasableElsewhere(t, session);

    const active = pane.isActiveThread();
    const activity = receiptActivityForThread(threadId);
    const busySending = state.sending || !!activity?.busy;
    const busyStopping = state.stopping || !!activity?.stopping;
    const readOnly = isReadOnly();

    prompt.disabled = readOnly || closed;
    attachments.setDisabled(readOnly || busySending || busyStopping);
    resizeEditorInput(prompt, { followEnd });

    const currentModel = modelForId(effectiveModelId());
    const modelLabel = currentModel?.displayName || effectiveModelId() || "选择模型";
    const effortLabel = effortLabels[effectiveEffort()] || "";
    const btnText = effortLabel ? `${modelLabel} · ${effortLabel}` : modelLabel;
    if (modelBtn.textContent !== btnText) modelBtn.textContent = btnText;
    modelBtn.disabled = readOnly;
    addBtn.disabled = readOnly;

    const text = promptPlainText(prompt);
    const goalAllowed = supportsSessionGoalComposer(t);
    const rawTypedGoal = goalAllowed ? parseGoalPrefix(text) : null;
    const typedGoal = rawTypedGoal && !state.selectedSkills.some(skill => (skill._offset ?? 0) < rawTypedGoal.end)
      ? rawTypedGoal : null;
    const goalMode = goalAllowed && (!!state.selectedGoal || !!typedGoal);
    const effectivePrompt = composerPrompt(
      typedGoal && !state.selectedGoal ? text.slice(typedGoal.end) : text,
      state.selectedSkills,
      goalMode
    );
    const hasPayload = !!effectivePrompt || attachments.hasAttachments();
    const goalReason = goalMode ? sendController.goalComposerReason() : "";
    const scheduledMode = !goalMode && !!state.selectedScheduledAt;
    const compactionSendReason = compactionLocked(threadId) && !goalMode && !scheduledMode
      ? compactionQueueSendReason(threadId) : "";
    const hasPendingReceipt = sendController.hasPendingReceipt();
    const compactingActive = compactionInProgress(currentCompaction(threadId), threadId);
    const canStop = !goalMode && (active || compactingActive) && (!hasPayload || hasPendingReceipt)
      && !busySending && !busyStopping && !readOnly;
    const actionMode = canStop ? "stop" : "send";
    if (sendBtn.dataset.action !== actionMode) {
      sendBtn.dataset.action = actionMode;
      sendBtn.replaceChildren(icon(canStop ? "stop" : "arrowUp"));
    }
    const stopLabel = compactingActive && !active ? "停止压缩" : "停止生成";
    sendBtn.setAttribute("aria-label", canStop ? stopLabel : "发送消息");
    sendBtn.title = canStop ? stopLabel : "发送消息";
    sendBtn.disabled = readOnly || busySending || busyStopping || attachments.isLoading()
      || (!canStop && (!hasPayload || !!compactionSendReason || !!goalReason || hasPendingReceipt));
    sendStatus.textContent = busySending ? "发送中…" : busyStopping ? "正在停止…" : "";

    updateContextUsageFor(contextInfoBtn, t?.tokenUsage || null);
    sendController.updateFastButton();
    sendController.updateOptimizationButton();
    if (readOnly) menuController.closeOwnedOverlays("owner-readonly", { keepContextUsage: !ownedElsewhere && !expired && !closed });
    auxController.renderQueueArea();
    auxController.renderScheduledArea();
    auxController.renderGoalStatus();
    auxController.renderPendingArea();
    auxController.renderApprovals();
    auxController.fitApprovalArea();
    auxController.syncMetricsPolling();
    pane.syncTabState();
    tryTransferFocus();
  }

  function handleSessionPromptInput(event, { preserveCanonical = false } = {}) {
    const followEnd = !["historyUndo", "historyRedo"].includes(event?.inputType);
    if (!preserveCanonical) forgetPromptCanonicalText(prompt);
    if (!preserveCanonical && prompt.querySelector("div,p")) {
      const selection = promptSelection(prompt), text = promptDomText(prompt);
      syncSelectedSkillsFromPrompt(prompt);
      writePromptContent(prompt, text);
      setPromptSelection(prompt, selection.start, selection.end, selection);
    }
    if (event?.isComposing) {
      updateSessionComposer({ followEnd });
      menuController.closeSkillMenu();
      return;
    }
    if (preserveCanonical) restorePromptCanonicalContent(prompt);
    syncSelectedSkillsFromPrompt(prompt);
    syncPromptTrailingBreak(prompt);
    sendController.rememberDraft();
    updateSessionComposer({ followEnd });
    menuController.updateSkillMenu();
    prompt.editHistory?.commit();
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

  prompt.addEventListener("click", event => {
    if (event.target?.closest?.(".inline-scheduled") && prompt.getAttribute("aria-disabled") !== "true") {
      auxController.openSchedulePicker();
    } else {
      menuController.updateSkillMenu();
    }
  }, { signal: lifecycleAbort.signal });
  prompt.onkeyup = event => {
    if (event.isComposing) return;
    if (["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)
        || skillMenu.hidden && ["ArrowUp", "ArrowDown"].includes(event.key)) {
      menuController.updateSkillMenu();
    }
  };
  prompt.onselect = () => menuController.updateSkillMenu();
  prompt.onblur = event => {
    if (!event.relatedTarget?.closest?.(".skill-menu")) menuController.closeSkillMenu();
  };
  prompt.handleContextMenuPaste = async () => isReadOnly() ? { handled: true } : await attachments.pasteFromContextMenu();

  prompt.onkeydown = event => {
    if (isReadOnly() || prompt.disabled) { event.preventDefault(); return; }
    if (event.isComposing) return;
    attachments.handleLocalPasteShortcut(event);
    if ((event.ctrlKey || event.metaKey) && !event.altKey && !prompt.editHistory?.composing
        && ["z", "y"].includes(event.key.toLowerCase())) {
      event.preventDefault();
      suppressHistoryBeforeInputUntil = Date.now() + 80;
      const redo = event.key.toLowerCase() === "y" || event.shiftKey;
      prompt.editHistory?.[redo ? "redo" : "undo"]();
      return;
    }
    if (menuController.handleSlashKeydown(event)) return;
    if (["Backspace", "Delete"].includes(event.key)
        && removeAdjacentPromptToken(prompt, event.key === "Backspace" ? -1 : 1)) {
      event.preventDefault();
      return;
    }
    if (event.key === "Enter" && (event.ctrlKey || event.metaKey) && !event.isComposing) {
      event.preventDefault();
      void pane.sendMessage();
      return;
    }
    if (event.key === "Enter") {
      event.preventDefault();
      prompt.setRangeText("\n", prompt.selectionStart, prompt.selectionEnd, "end");
      handleSessionPromptInput(event, { preserveCanonical: true });
    }
  };

  prompt.onbeforeinput = event => {
    if (isReadOnly()) { event.preventDefault(); return; }
    if (!event.isComposing && !prompt.editHistory?.composing
        && ["historyUndo", "historyRedo"].includes(event.inputType)) {
      event.preventDefault();
      if (Date.now() <= suppressHistoryBeforeInputUntil) return;
      const undo = event.inputType === "historyUndo";
      prompt.editHistory?.[undo ? "undo" : "redo"]();
      return;
    }
    prompt.editHistory?.begin(event.inputType, false);
    const multiline = ["insertText", "insertFromPaste", "insertFromDrop"].includes(event.inputType);
    const inserted = typeof event.data === "string" ? event.data : event.dataTransfer?.getData("text/plain") || "";
    if (!event.isComposing && multiline && /[\r\n]/.test(inserted)) {
      event.preventDefault();
      prompt.setRangeText(inserted.replace(/\r\n?/g, "\n"), prompt.selectionStart, prompt.selectionEnd, "end");
      handleSessionPromptInput(event, { preserveCanonical: true });
      return;
    }
    if (!event.isComposing && ["deleteContentBackward", "deleteContentForward"].includes(event.inputType)
        && removeAdjacentPromptToken(prompt, event.inputType === "deleteContentBackward" ? -1 : 1)) {
      event.preventDefault();
      return;
    }
    if (!event.isComposing && ["insertParagraph", "insertLineBreak"].includes(event.inputType)) {
      event.preventDefault();
      prompt.setRangeText("\n", prompt.selectionStart, prompt.selectionEnd, "end");
      handleSessionPromptInput(event, { preserveCanonical: true });
    }
  };

  prompt.onpaste = event => {
    if (isReadOnly()) { event.preventDefault(); return; }
    if (attachments.handleLocalPaste(event)) return;
    if (attachments.handleImagePaste(event)) return;
    event.preventDefault();
    const text = (event.clipboardData?.getData("text/plain") || "").replace(/\r\n?/g, "\n");
    if (text.length >= LONG_PASTE_TEXT_THRESHOLD && attachments.isLoading()) {
      notice("附件正在读取，请稍后再粘贴长文本", true);
      return;
    }
    const start = prompt.selectionStart, end = prompt.selectionEnd;
    const beforeValue = prompt.value;
    if (attachments.shouldFoldPastedText(text)) {
      void attachments.foldPastedTextToAttachment(text).then(folded => {
        if (folded || disposed || isReadOnly() || prompt.disabled) return;
        const insertStart = prompt.value === beforeValue ? start : prompt.selectionStart;
        const insertEnd = prompt.value === beforeValue ? end : prompt.selectionEnd;
        prompt.setRangeText(text, Math.min(insertStart, prompt.value.length), Math.min(insertEnd, prompt.value.length), "end");
        handleSessionPromptInput({ inputType: "insertFromPaste", _elvesCanonicalUpdated: true }, { preserveCanonical: true });
      });
      return;
    }
    if (!text) return;
    prompt.setRangeText(text, start, end, "end");
    handleSessionPromptInput(event, { preserveCanonical: true });
  };

  prompt.oninput = event => handleSessionPromptInput(event, {
    preserveCanonical: (!event?.isComposing && ["insertParagraph", "insertLineBreak"].includes(event?.inputType))
      || event?._elvesCanonicalUpdated === true
  });
  prompt.addEventListener("compositionstart", () => prompt.editHistory?.startComposition(), { signal: lifecycleAbort.signal });
  prompt.addEventListener("compositionend", event => {
    prompt.editHistory?.endComposition();
    handleSessionPromptInput(event);
  }, { signal: lifecycleAbort.signal });

  // 初始载入草稿
  sendController.restoreDraft();
  updateSessionComposer();

  return {
    refs,
    observeNodes: () => [form, composerArea],
    isComposerReady,
    focusComposer: focusSessionComposer,
    updateComposer: updateSessionComposer,
    renderQueueArea: () => auxController.renderQueueArea(),
    renderGoalStatus: () => auxController.renderGoalStatus(),
    clearSubmittedInput: (payload, options) => sendController.clearSubmittedInput(payload, options),
    restoreDraftFromRecovery: (payload, options) => sendController.restoreDraftFromRecovery(payload, options),
    updateContextUsage: () => updateContextUsageFor(contextInfoBtn, activeThread()?.tokenUsage || null),
    closeMenus: options => menuController.closeMenus(options),
    refitMenus: () => menuController.refitMenus(),
    canRetryFailedTurn: (turn, lastRealTurn, backend) => sendController.canRetryFailedTurn(turn, lastRealTurn, backend),
    isRetryingTurn: id => sendController.isRetryingTurn(id),
    retryFailedTurn: turnId => sendController.retryFailedTurn(turnId),
    sendMessage: () => sendController.sendMessage(),
    stopGeneration: () => sendController.stopGeneration(),
    onThreadLoaded: () => {
      updateSessionComposer();
      if (!auxController.isScheduledLoaded() && pane.visible) void auxController.loadScheduledMessages();
    },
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
    onSkillsUpdated: () => menuController.onSkillsUpdated(),
    onReceiptChanged: () => {
      auxController.renderPendingArea();
      updateSessionComposer();
    },
    onApprovalChanged: () => {
      auxController.invalidateApprovalSignature();
      auxController.renderApprovals();
      pane.syncTabState(true);
    },
    onResize: () => {
      resizeEditorInput(prompt);
      menuController.refitMenus();
    },
    onHidden: () => {
      cancelPendingFocus();
      menuController.closeOwnedOverlays("owner-hidden");
      auxController.resetMetrics();
    },
    onVisible: () => {
      updateSessionComposer();
      if (session?.capabilities?.scheduledMessages === true) void auxController.loadScheduledMessages();
    },
    onPageHidden: () => auxController.resetMetrics(),
    onPageVisible: () => {
      if (pane.visible) {
        updateSessionComposer();
        if (session?.capabilities?.scheduledMessages === true) void auxController.loadScheduledMessages();
      }
    },
    dispose: () => {
      if (disposed) return;
      disposed = true;
      cancelPendingFocus();
      menuController.dispose();
      lifecycleAbort.abort();
      auxController.dispose();
      sendController.dispose();
      attachments.dispose();
      composerArea.remove();
    }
  };
}
