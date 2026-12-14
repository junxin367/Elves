// 会话输入区同构 DOM 构建器：
// 主会话与侧边会话面板共享完全一致的容器与控件层次，按 capabilities 条件装配新建项目/实例、权限、Claude 用量与 Top Layer 模型弹层，
// 静态 HTML 语义 ID 严格受 if (semanticIds) 守卫，侧边面板零主会话全局 #id 注入。

import { permissionOptions } from "../../permissions.js";
import { isAndroidContainer } from "../../platform.js";
import { createWorkspaceBranch } from "../../ui/workspace-branch.js";
import { randomId } from "../../core/util.js";
import { createButton } from "../../ui/button.js";
import { button, element } from "../../ui/dom.js";
import { icon, promptOptimizationIcon } from "../../ui/icons.js";
import { closePopup } from "../../ui/popup.js";
import { selectControl, setSelectValue } from "../../ui/select.js";
import { isElvesClient } from "../main-navigation.js";
import { listSessionInstanceOptions } from "../session/instances.js";
import { creationInstanceId } from "./creation-state.js";

export function createComposerDom({ pane, capabilities = {}, semanticIds = false, onRetryOwnership, onReleaseOwnership } = {}) {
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
    projectSelect = selectControl(semanticIds ? "project-select" : "", "新会话项目", [], "", "new-chat-project-select", selected => [
      ...(selected?.value ? [icon("folder")] : []),
      element("span", "select-label", selected?.label || "不在项目中工作"),
    ]);
    projectSelect.searchMode = "auto";
    // 用户要求项目搜索按数量自动显示；PC 在打开时有搜索框才直接聚焦，少量选项与触屏继续聚焦选项。
    projectSelect.selectFocusSearch = () => !isAndroidContainer() && (isElvesClient() || matchMedia("(hover: hover) and (pointer: fine)").matches);
    projectSelect.popupClassName = "project-picker-popup";
    projectSelect.popupDirection = "up";
    projectSelect.popupWidth = 400;
    projectSelect.popupMaxHeight = 400;
    const projectControl = element("div", "new-chat-project-control");
    clearProjectBtn = button(
      "",
      "不在项目中工作",
      () => {
        if (projectSelect.disabled || !projectSelect.value) return;
        closePopup();
        setSelectValue(projectSelect, "");
        projectSelect.dispatchEvent(new Event("change", { bubbles: true }));
        projectSelect.focus();
      },
      "new-chat-project-clear",
    );
    if (semanticIds) clearProjectBtn.id = "clear-new-chat-project";
    clearProjectBtn.hidden = true;
    clearProjectBtn.append(icon("closeCircle"));
    projectControl.append(projectSelect, clearProjectBtn);
    branchBadge = createWorkspaceBranch();
    if (semanticIds) branchBadge.id = "new-chat-branch";
    branchBadge.classList.add("new-chat-branch");
    branchBadge.setAttribute("aria-live", "polite");
    // 用户要求类型按钮去掉箭头、保留品牌图标和名称；列表中的两类会话也共用相同标识。
    backendSelect = selectControl(
      semanticIds ? "new-chat-backend" : "",
      "会话实例",
      listSessionInstanceOptions({ requireReady: true, includeBackend: true }),
      creationInstanceId,
      "new-chat-backend",
      selected => {
        if (!selected) return [element("span", "select-label", "暂无可用会话实例")];
        const mark = icon(selected.icon);
        mark.classList.add(`backend-icon-${selected.backend}`);
        return [mark, element("span", "select-label", selected.label)];
      },
    );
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
    element("span", "", capabilities?.ownershipDescription || "请先在那边关闭会话，才能在这里继续。"),
  );
  const ownershipActions = element("div", "thread-ownership-actions");
  const ownershipBtnVariant = capabilities?.ownershipButtonVariant === "secondary" ? "secondary" : "text";
  const ownershipRetryBtn = createButton({
    label: "重试",
    accessibleLabel: "重试检查会话占用状态",
    variant: ownershipBtnVariant,
    size: "sm",
    className: ownershipBtnVariant === "text" ? "text-button" : "",
    onClick: () => void onRetryOwnership?.(),
  });
  ownershipRetryBtn.setAttribute("aria-busy", "false");
  // 用户要求在重试按钮右侧提供“关闭其他占用”，让用户不必知道是哪个应用占用也能继续；Claude 会话在本机客户端、网页、手机和 Android 都显示（见 threadReleasableElsewhere）。
  const ownershipReleaseBtn = createButton({
    label: "关闭其他占用",
    accessibleLabel: "关闭其他应用对该会话的占用",
    variant: ownershipBtnVariant,
    size: "sm",
    className: ownershipBtnVariant === "text" ? "text-button danger-text" : "",
    onClick: () => void onReleaseOwnership?.(),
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
  // 两者保持物理分离、清空引用不误删上传附件。同步核对：下方 attachAttachments 挂载处与 style.css。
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
    permissionsBtn = selectControl(
      semanticIds ? "permission-button" : "",
      "选择会话权限",
      permissionOptions("codex"),
      "configured",
      "permission-button",
      selected => [
        icon(selected?.icon || "shield"),
        element("span", "permission-button-label", selected?.shortLabel || selected?.label || "权限"),
        icon("chevron"),
      ],
    );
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
  fastBtn.innerHTML =
    '<span class="fast-bolt" aria-hidden="true"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M13 2 3 14h8l-1 8 11-12h-8V2Z"/></svg></span>';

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

  form.append(composerInput, toolbar, skillMenu, fileMentionMenu);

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
  composerAnchor.append(expiredBanner, ownershipBanner, form, metricsNode, ...(claudeUsageBtn ? [claudeUsageBtn] : []));
  // 将 position:fixed 的 modelMenu 挂载为 .composer-area 直接子元素（与 .composer-anchor 同级），
  // 配合 layout.css 的 .composer-area > :not(.model-settings) 彻底隔绝 PC 推栏过渡期的 transform / will-change 包含块污染，
  // 同时保持归属于 pane.root / .composer-area，维持焦点、点击外部豁免及 popover="manual" 逻辑不变。
  composerArea.append(composerDockStage, pendingArea, ...(projectSelectSlot ? [projectSelectSlot] : []), composerAnchor, modelMenu);
  pane.root.append(composerArea);

  // 原地可变单例 refs（40 项成员），attachAttachments 仅原地写入 attachmentNote / attachmentsRoot，绝不替换对象引用。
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
    attachmentNote: null,
    attachmentsRoot: null,
    quotesBar,
  };

  const dom = {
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
    ownershipRetryBtn,
    ownershipReleaseBtn,
    queuedArea,
    scheduledArea,
    goalArea,
    pendingArea,
    approvalArea,
    metricsNode,
    claudeUsageBtn,
    projectSelect,
  };

  const elements = { expiredTitle, expiredDesc, draftLineBadge };

  function attachAttachments(attachments) {
    const attachmentNote = element("small", "attachment-support-note", "");
    if (semanticIds) attachmentNote.id = "attachment-support-note";
    attachmentNote.hidden = true;
    // 用户拍板（2026-12-08，方案 B）：图片/文件附件固定排在引用胶囊上方，提示行紧贴引用栏下方与正文上方。
    if (attachments.root) quotesBar.before(attachments.root);
    quotesBar.after(attachmentNote);
    refs.attachmentNote = attachmentNote;
    refs.attachmentsRoot = attachments.root;
    return attachmentNote;
  }

  return { refs, dom, elements, attachAttachments };
}
