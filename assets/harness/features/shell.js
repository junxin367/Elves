// 主界面骨架：生成工作区布局、绑定侧栏/输入区/会话菜单等控件并挂载会话工具；创建的共享引用写入 shell-state.js 供其他模块读取。

import {
  LONG_PASTE_TEXT_THRESHOLD, composerAttachmentsLoading, foldPastedTextToAttachment,
  handleComposerImagePaste, handleComposerLocalPaste, handleComposerLocalPasteShortcut,
  mountComposerAttachments, openVideoPreview, pasteComposerFromContextMenu, shouldFoldPastedText
} from "../attachments.js";
import { measurementsExcludingOrigin, prepareRemoteTunnelAccess, remoteChannelRoutes, requestRemote } from "../channels.js";
import { createWidthScrollAnchor } from "../markdown.js";
import { permissionOptions } from "../permissions.js";
import { isAndroidContainer, openAndroidBrowser, postPlatformMessage } from "../platform.js";
import { createWorkspaceBranch } from "../session-files.js";
import { mountSessionMenu } from "../session-menu.js";
import { watchTaskList } from "../background-tasks.js";
import { mountSessionTools } from "../session-tools.js";
import { copyText } from "../ui/clipboard.js";
import { confirmAction } from "../ui/dialog.js";
import { $, button, element } from "../ui/dom.js";
import { icon, promptOptimizationIcon } from "../ui/icons.js";
import { applySearchInput } from "../ui/input.js";
import { notice } from "../ui/notice.js";
import { activePopup, closePopup, openPopup, togglePopup } from "../ui/popup.js";
import { selectControl, setSelectValue } from "../ui/select.js";
import { composerTooltips, installComposerTooltips, setComposerTooltips } from "../ui/tooltip.js";
import {
  closeComposerMenus, loadModels, renderSidebar, requireAuthentication, updateComposer, mutate
} from "../core/actions.js";
import { app, connected, creating, nativeConnectionVersion, selectedId, selectionVersion, session, sidebar, thread } from "../core/state.js";
import { api } from "./api.js";
import { disposeMainNavigation, isElvesClient, mountMainNavigation } from "./main-navigation.js";
import { mountSettingsPage } from "./appearance/dialog.js";
import { mountRemoteAccessPage } from "./remote-access.js";
import { mountScheduledTasksPage } from "./scheduled-tasks.js";
import { setApprovalSignature } from "./approval-state.js";
import { fitClaudeUsageTip, mountClaudeUsage, resetClaudeUsage } from "./composer/claude-usage.js";
import { closeSkillMenu, fitApprovalArea, fitComposerMenu, renderModelMenu } from "./composer/composer-menus.js";
import { mountComposerScroll, releaseThreadHolders, retryThreadOwnership, sendMessage, stopGeneration } from "./composer/composer.js";
import { creationInstanceId, creationProject } from "./composer/creation-state.js";
import { clearPrivateInputs } from "./composer/draft-restore.js";
import { rememberDraft } from "./composer/drafts.js";
import {
  closeContextUsageTip, fitComposerMetrics, fitContextUsageTip, mountContextUsage, resetComposerMetrics
} from "./composer/metrics.js";
import { modelContextKey } from "./composer/model-catalog.js";
import { toggleRemoteFast } from "./composer/models.js";
import { changeCreationBackend, changeCreationProject } from "./composer/new-chat.js";
import { modelsLoadedAt, setModelQuery } from "./composer/options-state.js";
import { changeComposerPermissions, loadInstancePermissionCatalog } from "./composer/permissions.js";
import { configurePromptEditor } from "./composer/prompt-edit-history.js";
import { resizeEditorInput } from "./composer/prompt-editor.js";
import { activatePromptOptimization, openPromptOptimizationSettings } from "./composer/prompt-optimization.js";
import { removeAdjacentPromptToken, selectSkill } from "./composer/selected-skills.js";
import { moveSlashIndex, skillIndex } from "./composer/skill-catalog.js";
import { warmSessionOnInput } from "./composer/warm.js";
import { openScheduledMessagePicker } from "./composer/scheduled-message.js";
import {
  ensureAntigravityCommandCatalog, handlePromptInput, renderSkillMenu, selectCompactCommand, selectForkCommand,
  selectPromptOptimizationCommand, slashMenuEntries, updateSkillMenu
} from "./composer/skills.js";
import {
  followMessages, historyScrollTop, setFollowMessages, setHistoryScrollTop, updateScrollControl
} from "./conversation/history-state.js";
import { scheduleHistoryLoad } from "./conversation/history.js";
import { savePending } from "./conversation/pending-store.js";
import { syncReceiptNotices } from "./conversation/receipt-context.js";
import { threadReadFailed, welcomeNode } from "./conversation/selection-state.js";
import { startNewChat } from "./conversation/selection.js";
import { mountTaskPlanScroll } from "./conversation/task-plan-scroll.js";
import { selectGoalCommand } from "./goal/composer.js";
import { openImagePreview } from "./messages/media-state.js";
import { editingMessage } from "./messages/message-edit.js";
import { maybeEditLastQueuedMessageFromKeydown, undoQueuedMessageEdit } from "./queue/queued-edit.js";
import { editingQueuedMessage } from "./queue/state.js";
import { createSubagentIcon, subagentName } from "./messages/subagents.js";
import { markVisibleThreadRead } from "./messages/user-content.js";
import { setPendingNotificationOpen } from "./notifications.js";
import {
  activeBackend, isActiveThread, isAntigravity, isClaude, privateInputScope, sideThreadsEnabled, subagentsEnabled,
  threadReadOnly
} from "./session/capabilities.js";
import {
  connectionRttDescription, currentChannelMeasurements, loginPageCleanup,
  markMessageChannelUnavailable, setAuthenticationRequired
} from "./session/connection-state.js";
import { activeInstanceId, newChatBackendOptions } from "./session/instances.js";
import { mountWorkspaceOpenIn } from "./session/open-in.js";
import { disconnect, refreshConnectionFromIndicator } from "./session/lifecycle.js";
import { showLogin } from "./session/login.js";
import {
  relatedSessionView, relatedThreadOperations, stopRelatedSessionTimers, syncSideThreadUnread
} from "./session/related-state.js";
import {
  adoptRelatedMenu, createDesktopSideThread, loadRelatedThreads, openRelatedThread,
  ownsRelatedOperation, rememberTransientHistory, restoreRelatedOperations, returnToParentSession,
  runRelatedOperation, syncRelatedSessionLayout
} from "./session/related.js";
import { syncWorkspaceSidePanelState, workspaceSidePanel } from "./session/side-panel.js";
import { relatedMenuCache, scheduleReadingPosition, workspaceViewCache } from "./session/thread-cache.js";
import {
  announceAppReady, closeMobileSidebar, composerScroll, desktopSidebarOpen, messagesResizeObserver,
  messagesWidthAnchor, sessionMenu, sessionTools, setCloseMobileSidebar, setComposerScroll,
  setDesktopSidebarOpen, setMessagesResizeObserver, setMessagesWidthAnchor, setSessionMenu,
  setSessionTools, setSidebarLayoutCleanup, setSyncRelatedSidebarLayout, setTaskPlanScroll,
  setWorkspaceOpenIn, sidebarLayoutCleanup, syncRelatedSidebarLayout, taskPlanScroll, workspaceOpenIn
} from "./shell-state.js";
import { changeSidebar, openWorkspaceFileContextMenu, renameSidebarThread, sidebarFilters } from "./sidebar/actions.js";
import { renderSessionFilter } from "./sidebar/filters.js";
import { applySidebarThreadBackgroundTasks, markSidebarThreadReadLocally, setSearch } from "./sidebar/list-state.js";

export function shell() {
  disposeMainNavigation();
  loginPageCleanup?.();
  closePopup();
  sessionMenu?.dispose(); setSessionMenu(null);
  stopRelatedSessionTimers();
  sessionTools?.dispose(); setSessionTools(null);
  workspaceOpenIn?.dispose(); setWorkspaceOpenIn(null);
  closeContextUsageTip();
  resetClaudeUsage();
  resetComposerMetrics();
  setApprovalSignature(null);
  setSearch("");
  composerScroll?.dispose(); setComposerScroll(null);
  taskPlanScroll?.dispose(); setTaskPlanScroll(null);
  messagesWidthAnchor?.dispose(); setMessagesWidthAnchor(null);
  sidebarLayoutCleanup?.(); setSidebarLayoutCleanup(null); setCloseMobileSidebar(() => {});
  app.innerHTML = `<div class="workspace">
    <div class="sidebar-backdrop"></div>
    <aside id="session-sidebar" class="sidebar" aria-label="会话侧边栏">
      <div class="sidebar-header"><strong class="sidebar-brand"><img src="/icons/elves-logo.svg" alt="" aria-hidden="true"><span>Elves</span></strong><div class="sidebar-header-actions"><button id="sidebar-type-filter" class="icon-button sidebar-type-filter" type="button" title="筛选会话实例" aria-label="筛选会话实例" aria-haspopup="menu"></button><button id="sidebar-view-toggle" class="icon-button sidebar-view-toggle" type="button" aria-label="切换会话视图" disabled></button><button id="sidebar-search-toggle" class="icon-button sidebar-search-toggle" type="button" title="搜索会话与项目" aria-label="搜索会话与项目" aria-controls="sidebar-search" aria-expanded="false" aria-pressed="false"></button></div></div>
      <div class="sidebar-action"><button id="new-chat" class="new-chat" type="button">＋ 新建会话</button><div id="sidebar-search-control" class="sidebar-search-control" hidden><input id="sidebar-search" class="search" type="search" placeholder="搜索会话与项目" aria-label="搜索会话与项目" autocomplete="off"><button id="sidebar-search-clear" class="sidebar-search-clear" type="button" aria-label="清除搜索" title="清除搜索" hidden></button></div></div>
      <div id="sidebar-content" class="sidebar-content"></div>
    </aside>
    <main class="conversation">
      <header class="conversation-header"><button id="open-sidebar" class="icon-button" type="button" aria-label="打开侧边栏" aria-controls="session-sidebar"></button><div class="thread-heading"><div class="thread-title-line"><span id="thread-backend-icon" class="thread-backend-icon" aria-hidden="true" hidden></span><strong id="thread-title">会话</strong><span id="thread-state" class="thread-state-header" role="img" hidden></span></div><span id="thread-path" class="muted"></span></div><button id="connection-state" class="connection-state pending" type="button" aria-live="polite" title="${connectionRttDescription}" aria-label="连接中…。${connectionRttDescription}">连接中…</button><button id="open-session-tools" class="icon-button session-tools-trigger" type="button" title="会话菜单" aria-label="会话菜单" aria-haspopup="menu" aria-expanded="false"></button><span id="related-session-model" class="related-session-model muted" hidden></span><span id="related-session-readonly-badge" class="related-session-readonly-badge muted" hidden>只读子智能体</span><button id="related-session-back" class="ui-button ui-button--text ui-button--sm text-button" type="button" aria-label="返回主会话" hidden>返回</button></header>
      <div class="messages-shell"><div id="messages" class="messages" role="log" aria-label="会话消息"></div><button id="scroll-to-bottom" class="scroll-to-bottom" type="button" aria-label="跳转到最新消息" hidden></button></div>
      <div class="composer-area"><div class="composer-context"><div id="queued-area" hidden></div><div id="scheduled-area" hidden role="list" aria-label="定时消息"></div><div id="goal-area" hidden></div></div><div id="pending-area"></div><div id="project-select-slot" hidden></div><div class="composer-anchor"><div id="approval-area" class="approval-area" aria-live="polite"></div><div id="side-thread-expired" class="side-thread-expired-banner" role="status" hidden><strong>侧边会话已过期</strong><span>该会话已结束，当前仅可查看已保留的消息。</span></div><div id="thread-ownership" class="thread-ownership-banner" role="status" aria-live="polite" hidden><span id="thread-ownership-icon" aria-hidden="true"></span><div class="thread-ownership-copy"><strong>已在另一个应用中打开</strong><span>请先在那边关闭会话，才能在这里继续。</span></div><div class="thread-ownership-actions"><button id="thread-ownership-retry" class="ui-button ui-button--text ui-button--sm text-button" type="button" aria-busy="false">重试</button><button id="thread-ownership-release" class="ui-button ui-button--text ui-button--sm text-button danger-text" type="button" aria-busy="false" hidden>关闭其他占用</button></div></div><form id="composer" class="composer">
        <div class="composer-input"><div class="composer-input-content">
        <div id="prompt" class="prompt-editor" contenteditable="true" role="textbox" aria-multiline="true" data-placeholder="给 Codex 发送消息，输入 / 选择命令或 Skill…" aria-label="消息输入" aria-autocomplete="list" aria-controls="skill-menu" aria-expanded="false" spellcheck="true"></div>
        </div></div>
        <div class="composer-toolbar"><div class="composer-controls"><button id="composer-add" class="icon-button composer-add-button" type="button" aria-label="添加图片、压缩上下文或设置目标" aria-haspopup="menu" aria-expanded="false"></button><button id="prompt-optimize" class="icon-button prompt-optimize-button" type="button" aria-label="优化提示词" aria-busy="false" disabled>✨</button><button id="context-info" class="context-info muted" type="button" aria-label="查看上下文用量" aria-controls="context-usage-tooltip" aria-expanded="false"></button><button id="fast-button" class="icon-button fast-button" type="button" aria-label="开启本会话 Fast" aria-pressed="false" aria-busy="false" disabled hidden><span class="fast-bolt" aria-hidden="true"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M13 2 3 14h8l-1 8 11-12h-8V2Z"/></svg></span></button><button id="model-button" class="text-button model-button" type="button" aria-label="选择模型与思考深度" aria-haspopup="menu" aria-controls="model-settings" aria-expanded="false">正在读取模型…</button></div><div class="composer-send"><span id="send-status" class="composer-send-status" role="status" aria-live="polite"></span><button id="send" class="send-button" type="submit" aria-label="发送消息"></button></div></div>
        <div id="model-settings" class="composer-popover ui-menu" role="menu" aria-label="模型与思考深度" hidden></div>
        <div id="skill-menu" class="composer-popover ui-menu skill-menu" role="listbox" aria-label="命令与 Skill" hidden></div>
      </form><span id="session-metrics" class="composer-metrics" tabindex="0" aria-label="会话 Token 统计" hidden></span><button id="claude-usage" class="claude-usage" type="button" aria-label="查看 Claude 账号信息" aria-controls="claude-usage-tooltip" aria-expanded="false" hidden></button></div></div>
    </main>
  </div>`;
  // 用户要求参考 Codex 的占用提示，只提供重试，不提供“创建聊天分叉”；Claude 会话在各端另有“关闭其他占用”。
  // 标题使用“已在另一个应用中打开”，明确会话当前已被占用，而非提示执行打开操作。
  $("#thread-ownership-icon").append(icon("lock"));
  $("#thread-ownership-retry").onclick = () => void retryThreadOwnership();
  // 用户要求在重试按钮右侧提供“关闭其他占用”，让用户不必知道是哪个应用占用也能继续；Claude 会话在本机客户端、网页、手机和 Android 都显示（见 threadReleasableElsewhere）。
  $("#thread-ownership-release").onclick = () => void releaseThreadHolders();
  configurePromptEditor($("#prompt"));
  $("#prompt").addEventListener("click", event => {
    // 禁用态编辑框不响应点击修改定时时间，与 style.css 的 not-allowed 光标及 DESIGN.md 第 46 条一致。
    if (event.target?.closest?.(".inline-scheduled") && event.currentTarget.getAttribute("aria-disabled") !== "true")
      openScheduledMessagePicker();
  });
  mountContextUsage();
  mountClaudeUsage();
  (composerTooltips || setComposerTooltips(installComposerTooltips()));
  // 用户要求移除顶部 CLI 连接按钮，不再创建或按会话类型恢复该入口。
  $("#open-sidebar").append(icon("menu"));
  // 用户要求 Open in 位于会话菜单左侧；独立客户端内创建，右侧标签页开关保持原有位置。
  setWorkspaceOpenIn(mountWorkspaceOpenIn({ anchor: $("#open-session-tools"),
    beforeOpen: () => { sessionMenu?.close(); closeComposerMenus(); } }));
  $("#related-session-back").onclick = () => void returnToParentSession().catch(error => notice(error.message, true));
  // 提示词优化在普通、加载及完成状态都保留与 / 菜单相同的彩色图标，再次点击仍恢复原文。
  $("#prompt-optimize").replaceChildren(promptOptimizationIcon());
  $("#prompt-optimize").onclick = () => void activatePromptOptimization();
  $("#fast-button").onclick = () => void toggleRemoteFast();
  $("#prompt-optimize").oncontextmenu = event => {
    event.preventDefault();
    // 触摸长按不触发 PC 右键设置，避免手机横屏时因视口变宽而改变原交互。
    if (event.pointerType !== "touch") void openPromptOptimizationSettings();
  };
  $("#prompt-optimize").onpointerdown = event => {
    if (event.isPrimary && event.button === 0 && document.activeElement === $("#prompt")) event.preventDefault();
  };
  mountComposerAttachments({
    form: $("#composer"),
    prompt: $("#prompt"),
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
  setComposerScroll(mountComposerScroll());
  setTaskPlanScroll(mountTaskPlanScroll($("#messages"), {
    getScope: () => JSON.stringify([privateInputScope(session), selectedId, selectionVersion]),
    onConversationScroll: delta => {
      if (delta < 0) setFollowMessages(false);
      composerScroll?.scrollConversation(delta);
    }
  }));
  announceAppReady();
  const add = $("#composer-add");
  add.append(icon("plus"));
  add.setAttribute("aria-label", "添加附件或会话操作");
  // 用户要求权限紧邻“+”；小屏只展示图标，空白由此入口后的自动外边距吸收。
  const permissions = selectControl("permission-button", "选择会话权限", permissionOptions("codex"), "configured",
    "permission-button", selected => [icon(selected?.icon || "shield"),
      element("span", "permission-button-label", selected?.shortLabel || selected?.label || "权限"), icon("chevron")]);
  // 实际模式尚未确认时保持占位，不自动选中列表第一项，也不为占位增加特殊权限选项。
  permissions.selectAllowEmpty = true;
  permissions.popupDirection = "up";
  permissions.popupClassName = "composer-permissions-popup";
  permissions.onchange = () => void changeComposerPermissions();
  // 权限菜单沿用 Select 自带的点击开关；这里只读取 Claude 模式，避免同一次点击打开后又被关闭。
  permissions.addEventListener("click", () => {
    if (isClaude() || isAntigravity()) void loadInstancePermissionCatalog(activeInstanceId());
  });
  const permissionKeydown = permissions.onkeydown;
  permissions.onkeydown = event => {
    permissionKeydown(event);
    if ((isClaude() || isAntigravity()) && ["ArrowUp", "ArrowDown", "Home", "End"].includes(event.key))
      void loadInstancePermissionCatalog(activeInstanceId());
  };
  add.after(permissions);
  add.popupDirection = "up";
  add.popupClassName = "composer-add-popup";
  add.popupWidth = 300;
  add.onclick = () => {
    ensureAntigravityCommandCatalog({ interactive: true });
    togglePopup(add);
    if (activePopup?.trigger === add) activePopup.list.querySelector("button:not(:disabled)")?.focus();
  };
  add.onkeydown = event => {
    if (["ArrowDown", "ArrowUp"].includes(event.key)) {
      event.preventDefault();
      ensureAntigravityCommandCatalog({ interactive: true });
      openPopup(add, { edge: event.key === "ArrowUp" ? "last" : "first" });
      if (document.activeElement === add) activePopup?.list.querySelector("button:not(:disabled)")?.focus();
    }
  };
  $("#messages").append(welcomeNode());
  const widthAnchor = createWidthScrollAnchor({
    getRoot: () => $("#messages"),
    isFollowing: () => followMessages && !composerScroll?.collapsed,
    onAdjust: root => {
      setHistoryScrollTop(root.scrollTop);
      updateScrollControl();
    }
  });
  setMessagesWidthAnchor(widthAnchor);
  $("#messages").onscroll = () => {
    const messages = $("#messages");
    // 宽度变化触发的锚点回补会引发一次程序滚动事件；跳过本次判底与加载更早历史，避免误改 followMessages 或误触发已读。
    if (widthAnchor.consumeProgrammaticScroll(messages)) {
      setHistoryScrollTop(messages.scrollTop);
      updateScrollControl();
      return;
    }
    const wasFollowing = followMessages;
    const scrollingUp = messages.scrollTop < historyScrollTop;
    setHistoryScrollTop(messages.scrollTop);
    setFollowMessages(!composerScroll?.collapsed && messages.scrollHeight - messages.scrollTop - messages.clientHeight < 100);
    widthAnchor.onUserScroll();
    updateScrollControl();
    scheduleHistoryLoad(scrollingUp);
    scheduleReadingPosition();
    if (!wasFollowing && followMessages && !isActiveThread())
      void markVisibleThreadRead().catch(error => notice(error.message, true));
  };
  $("#scroll-to-bottom").onclick = () => {
    const messages = $("#messages");
    composerScroll?.expand();
    $(".composer-input").getAnimations().forEach(animation => animation.finish());
    setFollowMessages(true);
    widthAnchor.invalidate();
    const beforeTop = messages.scrollTop;
    messages.scrollTop = messages.scrollHeight;
    widthAnchor.noteProgrammaticScroll(messages, beforeTop);
    updateScrollControl();
    if (!isActiveThread())
      void markVisibleThreadRead().catch(error => notice(error.message, true));
  };
  messagesResizeObserver?.disconnect();
  setMessagesResizeObserver(new ResizeObserver(() => {
    resizeEditorInput(editingMessage?.input);
    const messages = $("#messages");
    // 窗口拉伸等被动宽度变化由 widthAnchor 保持原阅读正文；仅高度变化（如编辑框增高）时维持原贴底行为。
    const widthAdjusted = widthAnchor.handleResize();
    if (!widthAdjusted && messages && followMessages) {
      const beforeTop = messages.scrollTop;
      messages.scrollTop = messages.scrollHeight;
      // 二次贴底修正会产生异步 scroll 事件，传入变更前 scrollTop 仅在发生位移时武装抑制窗口，避免无位移误压 80ms 滚动。
      widthAnchor.noteProgrammaticScroll(messages, beforeTop);
    }
    fitApprovalArea();
    fitContextUsageTip();
    fitClaudeUsageTip();
    fitComposerMetrics();
    updateScrollControl();
    scheduleHistoryLoad();
  }));
  messagesResizeObserver.observe($("#messages"));
  messagesResizeObserver.observe($("#composer"));
  messagesResizeObserver.observe($(".composer-area"));
  $("#sidebar-view-toggle").append(icon("folderClosed"));
  $("#sidebar-search-toggle").append(icon("search"));
  const projectSelect = selectControl("project-select", "新会话项目", [], "", "new-chat-project-select", selected =>
    [...(selected?.value ? [icon("folder")] : []), element("span", "select-label", selected?.label || "不在项目中工作")]);
  projectSelect.searchMode = "auto";
  // 用户要求项目搜索按数量自动显示；PC 在打开时有搜索框才直接聚焦，少量选项与触屏继续聚焦选项。
  projectSelect.selectFocusSearch = () => !isAndroidContainer()
    && (isElvesClient() || matchMedia("(hover: hover) and (pointer: fine)").matches);
  projectSelect.popupClassName = "project-picker-popup";
  projectSelect.popupDirection = "up";
  projectSelect.popupWidth = 400;
  projectSelect.popupMaxHeight = 400;
  const projectPicker = $("#project-select-slot");
  projectPicker.classList.add("new-chat-project");
  const projectControl = element("div", "new-chat-project-control");
  const clearProject = button("", "不在项目中工作", () => {
    if (projectSelect.disabled || !projectSelect.value) return;
    closePopup();
    setSelectValue(projectSelect, "");
    projectSelect.dispatchEvent(new Event("change", { bubbles: true }));
    projectSelect.focus();
  }, "new-chat-project-clear");
  clearProject.id = "clear-new-chat-project";
  clearProject.hidden = true;
  clearProject.append(icon("closeCircle"));
  projectControl.append(projectSelect, clearProject);
  const branchBadge = createWorkspaceBranch();
  branchBadge.id = "new-chat-branch";
  branchBadge.classList.add("new-chat-branch");
  branchBadge.setAttribute("aria-live", "polite");
  // 用户要求类型按钮去掉箭头、保留品牌图标和名称；列表中的两类会话也共用相同标识。
  const backendSelect = selectControl("new-chat-backend", "会话实例",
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
  backendSelect.onchange = changeCreationBackend;
  // 用户指定入口位于分支右侧，仅新建时可选；已有会话不渲染后端切换入口。
  projectPicker.append(projectControl, branchBadge, backendSelect);
  $("#send").append(icon("arrowUp"));
  const workspace = $(".workspace"), sidebarPanel = $("#session-sidebar");
  const compactSidebarMedia = matchMedia("(max-width: 760px)");
  const sidebarBackdrop = $(".sidebar-backdrop");
  // 用户要求遮罩在展开 100ms 后即可关闭，不再等待完整滑入动画；
  // 仍只接受保护期后在遮罩开始并结束的独立手势，避免展开时的同一次触摸误关。
  const sidebarBackdropGuardMs = 100;
  let sidebarBackdropReadyAt = 0, sidebarBackdropPress = null;
  const sidebarIsOpen = () => compactSidebarMedia.matches
    ? workspace.classList.contains("sidebar-open") : desktopSidebarOpen;
  const syncSidebarLayout = () => {
    const compact = compactSidebarMedia.matches;
    const mobileOverlay = typeof sessionTools !== "undefined" && sessionTools?.hasMobileOverlay?.() === true;
    const open = !relatedSessionView && sidebarIsOpen();
    if (!compact || !open) {
      sidebarBackdropReadyAt = 0; sidebarBackdropPress = null;
    }
    const toggle = $("#open-sidebar");
    workspace.classList.toggle("sidebar-collapsed", !compact && !open);
    if (!compact) workspace.classList.remove("sidebar-open");
    // 移动端全屏子智能体列表页覆盖期间保持底层侧栏与主会话 inert，防止后台事件刷新或打开回调覆写隔离。
    sidebarPanel.inert = mobileOverlay || !open;
    sidebarPanel.setAttribute("aria-hidden", String(mobileOverlay || !open));
    $(".conversation").inert = mobileOverlay || (compact && open);
    const label = open ? "收起侧边栏" : "打开侧边栏";
    toggle.setAttribute("aria-expanded", String(open));
    toggle.setAttribute("aria-label", label);
    toggle.title = label;
  };
  const focusSidebarControl = () => (compactSidebarMedia.matches && sidebarIsOpen()
    ? sidebarPanel.querySelector("button:not(:disabled)") : $("#open-sidebar"))?.focus({ preventScroll: true });
  const setSidebarOpen = (open, { focus = true } = {}) => {
    if (relatedSessionView || (typeof sessionTools !== "undefined" && sessionTools?.hasMobileOverlay?.() === true)) return;
    closePopup(); closeComposerMenus();
    const opening = open && !sidebarIsOpen();
    if (opening) {
      renderSidebar();
    }
    if (compactSidebarMedia.matches) {
      workspace.classList.toggle("sidebar-open", open);
      syncSidebarLayout();
    } else {
      // 桌面端展开/收起侧边栏同样会改变主会话宽度，与右侧标签面板共用阅读位置锚定。
      widthAnchor.preserve(() => {
        setDesktopSidebarOpen(open);
        syncSidebarLayout();
      });
    }
    sidebarBackdropPress = null;
    if (opening && compactSidebarMedia.matches) sidebarBackdropReadyAt = performance.now() + sidebarBackdropGuardMs;
    if (focus) focusSidebarControl();
  };
  const closeSidebar = ({ focus = true } = {}) => setSidebarOpen(false, { focus });
  setCloseMobileSidebar(({ focus = true } = {}) => {
    if (!compactSidebarMedia.matches) return;
    setSidebarOpen(false, { focus });
  });
  const onSidebarMediaChange = () => {
    workspace.classList.remove("sidebar-open");
    syncSidebarLayout();
  };
  compactSidebarMedia.addEventListener("change", onSidebarMediaChange);
  setSyncRelatedSidebarLayout(syncSidebarLayout);
  setSidebarLayoutCleanup(() => {
    compactSidebarMedia.removeEventListener("change", onSidebarMediaChange);
    if (syncRelatedSidebarLayout === syncSidebarLayout) setSyncRelatedSidebarLayout(null);
  });
  syncSidebarLayout();
  $("#open-sidebar").onclick = () => setSidebarOpen(!sidebarIsOpen());
  sidebarBackdrop.onpointerdown = event => {
    // 用事件发生时间判定，慢设备排队后才派发的早期触摸也不能越过保护期。
    sidebarBackdropPress = compactSidebarMedia.matches && sidebarIsOpen()
      && event.target === sidebarBackdrop && event.isPrimary !== false && event.button === 0
      && event.timeStamp >= sidebarBackdropReadyAt
      ? { pointerId: event.pointerId, released: false } : null;
  };
  sidebarBackdrop.onpointerup = event => {
    if (!sidebarBackdropPress || sidebarBackdropPress.pointerId !== event.pointerId) return;
    sidebarBackdropPress.released = event.target === sidebarBackdrop;
  };
  sidebarBackdrop.onpointercancel = () => { sidebarBackdropPress = null; };
  sidebarBackdrop.onclick = event => {
    const press = sidebarBackdropPress;
    sidebarBackdropPress = null;
    event.preventDefault(); event.stopPropagation();
    if (!compactSidebarMedia.matches || !sidebarIsOpen() || event.target !== sidebarBackdrop
        || !press?.released || (event.pointerId != null && event.pointerId !== press.pointerId)) return;
    closeSidebar();
  };
  const searchInput = $("#sidebar-search"), searchControl = $("#sidebar-search-control");
  const searchToggle = $("#sidebar-search-toggle");
  // 用户要求会话搜索有内容时始终显示右侧清除按钮，统一复用 ui/input.js applySearchInput；Esc 保留关闭侧栏搜索栏的既有交互。
  const sidebarSearch = applySearchInput(searchControl, {
    clearOnEscape: false,
    onInput: value => { setSearch(value.trim().toLowerCase()); renderSidebar(); },
    onClear: () => { setSearch(""); renderSidebar(); },
  });
  const typeFilter = $("#sidebar-type-filter");
  typeFilter.popupClassName = "sidebar-type-popup";
  typeFilter.onclick = () => {
    renderSessionFilter(); togglePopup(typeFilter);
  };
  typeFilter.onkeydown = event => {
    if (!["ArrowDown", "ArrowUp"].includes(event.key)) return;
    event.preventDefault(); renderSessionFilter();
    openPopup(typeFilter, { edge: event.key === "ArrowUp" ? "last" : "first" });
  };
  const setSidebarSearchOpen = open => {
    closePopup();
    searchControl.hidden = !open;
    $("#new-chat").hidden = open;
    searchToggle.setAttribute("aria-expanded", String(open));
    searchToggle.setAttribute("aria-pressed", String(open));
    if (open) { sidebarSearch.sync(); searchInput.focus({ preventScroll: true }); }
    else {
      searchInput.value = ""; sidebarSearch.sync(); setSearch(""); renderSidebar();
      searchToggle.focus({ preventScroll: true });
    }
  };
  searchToggle.onclick = () => setSidebarSearchOpen(searchControl.hidden);
  searchInput.onkeydown = event => {
    if (event.key !== "Escape" || event.isComposing) return;
    event.preventDefault(); event.stopPropagation(); setSidebarSearchOpen(false);
  };
  $("#new-chat").onclick = () => startNewChat();
  const logout = async () => {
    const deviceId = session.device.id;
    if (!await confirmAction("退出", "将撤销当前浏览器的访问授权；再次进入需要重新输入访问密钥。", "退出", true) || session?.device.id !== deviceId) return;
    const settingsButton = $("#appearance-button");
    settingsButton.disabled = true;
    try {
      await api("/api/logout", {});
      disconnect(); savePending(null);
      setPendingNotificationOpen(null);
      await clearPrivateInputs().catch(() => {});
      setAuthenticationRequired(true);
      postPlatformMessage("logged-out");
      showLogin();
    }
    catch (error) { notice(error.message, true); if (settingsButton.isConnected) settingsButton.disabled = false; }
  };
  mountMainNavigation({
    workspace,
    onConversationVisibility: syncReceiptNotices,
    openSettings: mountSettingsPage,
    openScheduledTasks: mountScheduledTasksPage,
    openRemoteAccess: mountRemoteAccessPage,
    logout
  });
  $("#connection-state").onclick = refreshConnectionFromIndicator;
  const toolsTrigger = $("#open-session-tools");
  toolsTrigger.append(icon("tools"));
  const taskContext=()=>({id:selectedId,connected,poll:!creating && thread?.id===selectedId && !!selectedId && activeBackend()==="codex"
    && !thread?.ephemeral && thread?.viewKind!=="subagent",
    scope:JSON.stringify([privateInputScope(session),selectedId,nativeConnectionVersion])});
  const taskList=watchTaskList(taskContext,(id,signal)=>api("/api/read/backgroundTasks",{threadId:id},null,signal,
    {resourcePriority:"background"}),()=>{
      const had=sessionMenu?.hasBackgroundTasks?.()===true;
      const probed=taskList.value();
      let sidebarChanged=false;
      if(taskContext().poll && Array.isArray(probed?.items) && selectedId){
        if(thread?.id===selectedId) thread.backgroundTaskItems=probed.items;
        sidebarChanged=applySidebarThreadBackgroundTasks(selectedId, probed.items);
      } else if(!connected && selectedId){
        // 断线时同步清理当前会话过期后台任务态，避免编辑框/菜单已熄灭但侧栏或侧边标签仍保留旧终端图标；
        // 在线时的单次瞬时轮询失败（probed.items === null）则保留最后确认态，防止网络抖动引起闪烁。
        if(thread?.id===selectedId) thread.backgroundTaskItems=[];
        sidebarChanged=applySidebarThreadBackgroundTasks(selectedId, []);
      }
      sessionMenu?.updateContext();
      // 用户要求当前会话存在后台任务时同步更新编辑框强调色发光描边、提示文字前缀与侧栏/侧边标签后台终端图标。
      if(sidebarChanged) renderSidebar();
      else if((workspaceSidePanel || relatedSessionView?.kind==="side") && selectedId
          && (!connected || taskContext().poll && Array.isArray(probed?.items)))
        syncWorkspaceSidePanelState();
      if(had!==(sessionMenu?.hasBackgroundTasks?.()===true)) updateComposer();
    });
  setSessionTools(mountSessionTools({
    workspace: $(".workspace"), trigger: $("#open-session-tools"),
    sidePanel: workspaceSidePanel,
    preserveHostWidth: change => widthAnchor.preserve(change),
    beginHostWidthDrag: () => widthAnchor.beginDrag(),
    endHostWidthDrag: () => widthAnchor.endDrag(),
    onFileContextMenu: openWorkspaceFileContextMenu,
    createSideThread: createDesktopSideThread,
    readTasks:(action,payload,signal)=>api(`/api/read/${action}`,payload,null,signal),
    stopTask:payload=>mutate("stopBackgroundTask",payload),
    readSubagents: async (threadId, signal) => {
      const result = await loadRelatedThreads(threadId, signal);
      // 仅登记关联元数据，避免自我回调 updateSubagents 触发重复渲染与中止本次刷新。
      adoptRelatedMenu(result, Date.now(), { syncSubagents: false });
      return result;
    },
    getCachedSubagents: threadId => sessionMenu?.getSubagentsSnapshot?.(threadId) || null,
    renderSubagentIcon: item => createSubagentIcon(subagentName({ displayName: item.name })),
    openSubagent: (item, parentThreadId) => openRelatedThread(item, "subagent", parentThreadId)
      .catch(error => { notice(error.message, true); throw error; }),
    onMobileOverlayChange: () => syncRelatedSessionLayout(),
    getContext: () => {
      const subagentsAwaitingThread = Boolean(
        !creating && selectedId && !relatedSessionView && (isClaude() || isAntigravity()) && thread?.id !== selectedId
      );
      return { deviceId: session?.device.id, threadId: selectedId, creating,
        workspaceFilePreview: session?.capabilities?.workspaceFilePreview === true,
        workspaceChangesLive: session?.capabilities?.workspaceChangesLive === true,
        connected,connectionVersion:nativeConnectionVersion,taskScopeSupported:thread?.viewKind!=="subagent" && thread?.ephemeral!==true,
        subagentsEnabled: subagentsEnabled(),
        // Claude/Antigravity 切会话或从子智能体返回主会话瞬间 thread 暂为 null：
        // 在线且未读取失败时标为 pending 等待读回；离线或读取失败时标为 capabilityUnknown，防止永久卡死或误清旧列表。
        subagentsPending: subagentsAwaitingThread && connected && !threadReadFailed,
        subagentsCapabilityUnknown: subagentsAwaitingThread && (!connected || threadReadFailed),
        relatedViewKind: relatedSessionView?.kind || "",
        relatedParentThreadId: relatedSessionView?.openedFromThreadId || relatedSessionView?.parentThreadId || "",
        canCreateSide:!creating && thread?.id===selectedId && !relatedSessionView && connected && sideThreadsEnabled() && !threadReadOnly(),
        projectId: creationProject, readOnly: threadReadOnly(), cacheScope: privateInputScope(session) };
    },
    cache: workspaceViewCache,
    // 标记 readOverWs: true 让 session-files.js / session-tools.js 在生产环境启用 Read-Over-WS，
    // 同时透传第 4 参 measurementsOverride，仅对本次显式失败的 excludedOrigins 标脏并排脏，
    // 防止克隆自 channels.js 的陈旧 unavailable 项误把恢复中的 primary 重标脏并顶掉在途探活。
    request: Object.assign((path, options, consume, measurementsOverride = null) => {
      const excludedOrigins = Array.isArray(measurementsOverride?.excludedOrigins)
        ? measurementsOverride.excludedOrigins.filter(origin => typeof origin === "string" && origin)
        : Array.isArray(measurementsOverride)
          ? measurementsOverride
              .filter(item => item?.status === "unavailable" && typeof item.origin === "string")
              .map(item => item.origin)
          : [];
      const base = currentChannelMeasurements();
      for (const origin of excludedOrigins) {
        markMessageChannelUnavailable(origin, base);
      }
      const latest = currentChannelMeasurements();
      const measurements = excludedOrigins.reduce(
        (acc, origin) => measurementsExcludingOrigin(origin, acc),
        latest
      );
      return requestRemote(path, options, consume, measurements, origin => markMessageChannelUnavailable(origin, measurements));
    }, { readOverWs: true }),
    beforeOpen: ({keepMenu=false}={}) => { if(!keepMenu)sessionMenu?.close(); closePopup(); closeComposerMenus(); closeMobileSidebar({ focus: false }); },
    onUnauthorized: requireAuthentication,
    onSideThreadRead: threadId => {
      // 外层标签收到侧边正文的成功已读回执后，立即同步父会话菜单和侧栏投影。
      markSidebarThreadReadLocally(threadId);
      syncSideThreadUnread();
      renderSidebar();
    },
    onSideThreadState: (threadId, snapshot) => {
      // 仅接收已核对来源 iframe 的展示摘要；同步侧边菜单，不触发写操作或重建标签。
      sessionMenu?.updateSideThreadState(threadId, snapshot);
    },
    openImagePreview,
    openVideoPreview: (trigger, source, poster, name, fileAccess = null) => openVideoPreview(trigger, source, poster, name, prepareRemoteTunnelAccess, fileAccess),
    copyText
  }));
  setSessionMenu(mountSessionMenu({
    trigger: toolsTrigger,
    // 用户要求只展示所属会话的实时后台任务；侧边菜单虽可读取父关联列表，也不能借用父会话任务。
    getBackgroundTasks: () => {
      const probed=taskList.value();
      return ({
      scope: !creating && thread?.id === selectedId
        ? JSON.stringify([privateInputScope(session), selectedId, nativeConnectionVersion]) : "",
      connected, snapshot: thread?.id === selectedId ? thread : null,
      // 已确认的能力限制由任务记录页说明，不把它显示为会话菜单的临时连接错误。
      reason: taskContext().poll && probed.supported!==false ? probed.reason : "",
      items: taskContext().poll ? probed.items : thread?.id === selectedId ? thread.backgroundTaskItems : null,
      summary: thread?.id === selectedId ? thread.backgroundTasks : ""
    });},
    openTask:task=>sessionTools?.openTask(task),openTaskRecords:()=>sessionTools?.openTaskRecords(),disposeTasks:()=>taskList.dispose(),
    getContext: () => {
      const parentThreadId = relatedSessionView?.kind === "side"
        ? relatedSessionView.openedFromThreadId || relatedSessionView.parentThreadId : null;
      return { deviceId: session?.device.id, cacheScope: privateInputScope(session),
        taskRecordsAvailable:thread?.viewKind!=="subagent" && thread?.ephemeral!==true,
        threadId: !creating ? parentThreadId || selectedId : null, readOnly: threadReadOnly(), connected,
        subagentsEnabled: subagentsEnabled(),
        sideThreadsEnabled: sideThreadsEnabled(),
        sideThreadView: relatedSessionView?.kind === "side",
        // Claude 和 Codex 的关联列表均由服务读取，菜单打开时沿用每秒只读核对。
        relatedScope: JSON.stringify([session?.device.id, nativeConnectionVersion]),
        createPending: [...relatedThreadOperations.values()].some(record => ownsRelatedOperation(record)
          && record.parentThreadId === (parentThreadId || selectedId) && record.action === "createSideThread") };
    },
    cache: relatedMenuCache,
    onData: adoptRelatedMenu,
    load: loadRelatedThreads,
    renderSubagentIcon: item => createSubagentIcon(subagentName({ displayName: item.name })),
    openChanges: () => sessionTools?.open("changes"),
    openBrowser: () => {
      if (!remoteChannelRoutes().some(route => route.name === "FRP")) {
        notice("浏览器网络要求较高，需要在管理端开启FRP", true);
        return Promise.resolve();
      }
      return openAndroidBrowser();
    },
    openFiles: () => sessionTools?.open("files"),
    openSubagent: item => openRelatedThread(item, "subagent"),
    openSubagents: () => sessionTools?.openSubagents(),
    createSideThread: () => runRelatedOperation("createSideThread"),
    openSideThread: item => openRelatedThread(item, "side"),
    renameSideThread: item => renameSidebarThread(item),
    closeSideThread: item => runRelatedOperation("closeSideThread", item),
    beforeOpen: () => {
      closePopup(); closeComposerMenus(); closeMobileSidebar({ focus: false }); rememberTransientHistory();
    },
    onError: error => notice(error.message || "无法读取会话菜单", true)
  }));
  restoreRelatedOperations();
  syncRelatedSessionLayout();
  $("#sidebar-view-toggle").onclick = () => void changeSidebar({
    target: "grouping", mode: "updated_at",
    grouping: (sidebarFilters.mode ?? sidebar.preferences.mode) === "project" ? "list" : "project"
  });
  $("#composer").onsubmit = async event => {
    event.preventDefault();
    if (threadReadOnly()) return;
    if ($("#send").dataset.action === "stop") await stopGeneration();
    else await sendMessage();
  };
  $("#send").onpointerdown = event => {
    if (event.isPrimary && event.button === 0
        && event.currentTarget.dataset.action !== "stop" && document.activeElement === $("#prompt"))
      event.preventDefault();
  };
  // 同一次按键的 keydown 已处理撤销/重做时，短窗口内屏蔽紧随的 beforeinput(historyUndo/historyRedo) 防止双触发。
  let suppressHistoryBeforeInputUntil = 0;
  $("#prompt").onkeydown = event => {
    if (threadReadOnly() || $("#prompt").disabled) { event.preventDefault(); return; }
    if (event.isComposing) return;
    handleComposerLocalPasteShortcut(event);
    if ((event.ctrlKey || event.metaKey) && !event.altKey && !$("#prompt").editHistory?.composing
        && ["z", "y"].includes(event.key.toLowerCase())) {
      event.preventDefault();
      suppressHistoryBeforeInputUntil = Date.now() + 80;
      const redo = event.key.toLowerCase() === "y" || event.shiftKey;
      const handled = $("#prompt").editHistory?.[redo ? "redo" : "undo"]();
      // 用户要求参考 Codex App：输入历史已回到取回基线时，再按 Ctrl+Z 自动将当前排队编辑放回原队列位置；
      // 长按 repeat 只持续撤销文字，不自动连环放回队列，避免误操作。
      if (!redo && !handled && !event.repeat) void undoQueuedMessageEdit();
      return;
    }
    if (!$("#skill-menu").hidden && ["ArrowDown", "ArrowUp", "Enter", "Tab"].includes(event.key) && !event.ctrlKey && !event.metaKey) {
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
    if (event.key === "ArrowUp" && !event.repeat && !event.ctrlKey && !event.metaKey && !event.altKey && !event.shiftKey
        && !activePopup && $("#skill-menu")?.hidden !== false && $("#model-settings")?.hidden !== false
        && maybeEditLastQueuedMessageFromKeydown()) {
      event.preventDefault();
      return;
    }
    if (["Backspace", "Delete"].includes(event.key)
        && removeAdjacentPromptToken($("#prompt"), event.key === "Backspace" ? -1 : 1)) {
      event.preventDefault(); return;
    }
    if (event.key === "Enter" && (event.ctrlKey || event.metaKey) && !event.isComposing) {
      event.preventDefault(); void sendMessage();
      return;
    }
    if (event.key === "Enter") {
      event.preventDefault();
      $("#prompt").setRangeText("\n", $("#prompt").selectionStart, $("#prompt").selectionEnd, "end");
      handlePromptInput(event, { preserveCanonical: true });
    }
  };
  $("#prompt").onbeforeinput = event => {
    if (threadReadOnly()) { event.preventDefault(); return; }
    if (!event.isComposing && !$("#prompt").editHistory?.composing
        && ["historyUndo", "historyRedo"].includes(event.inputType)) {
      event.preventDefault();
      if (Date.now() <= suppressHistoryBeforeInputUntil) return;
      const undo = event.inputType === "historyUndo";
      const handled = $("#prompt").editHistory?.[undo ? "undo" : "redo"]();
      if (undo && !handled) void undoQueuedMessageEdit();
      return;
    }
    $("#prompt").editHistory?.begin(event.inputType, false);
    const multilineInput = ["insertText", "insertFromPaste", "insertFromDrop"].includes(event.inputType);
    const insertedText = typeof event.data === "string" ? event.data
      : event.dataTransfer?.getData("text/plain") || "";
    if (!event.isComposing && multilineInput && /[\r\n]/.test(insertedText)) {
      event.preventDefault();
      const text = insertedText.replace(/\r\n?/g, "\n");
      $("#prompt").setRangeText(text, $("#prompt").selectionStart, $("#prompt").selectionEnd, "end");
      handlePromptInput(event, { preserveCanonical: true });
      return;
    }
    if (!event.isComposing && ["deleteContentBackward", "deleteContentForward"].includes(event.inputType)
        && removeAdjacentPromptToken($("#prompt"), event.inputType === "deleteContentBackward" ? -1 : 1)) {
      event.preventDefault(); return;
    }
    if (!event.isComposing && ["insertParagraph", "insertLineBreak"].includes(event.inputType)) {
      event.preventDefault();
      $("#prompt").setRangeText("\n", $("#prompt").selectionStart, $("#prompt").selectionEnd, "end");
      handlePromptInput(event, { preserveCanonical: true });
    }
  };
  $("#prompt").onpaste = event => {
    if (threadReadOnly()) { event.preventDefault(); return; }
    // 用户要求图片、文件、目录可粘贴；独立客户端补读 CF_HDROP，网页只读取本次剪贴板授予的对象。
    if (handleComposerLocalPaste(event)) return;
    if (handleComposerImagePaste(event)) return;
    event.preventDefault();
    const text = (event.clipboardData?.getData("text/plain") || "").replace(/\r\n?/g, "\n");
    const promptNode = $("#prompt");
    // 连续快速粘贴超长文本时，若前序附件仍在读取中则提示等待，避免穿透折叠把巨型文本塞入编辑框。
    if (text.length >= LONG_PASTE_TEXT_THRESHOLD && composerAttachmentsLoading()) {
      notice("附件正在读取，请稍后再粘贴长文本", true);
      return;
    }
    const start = promptNode.selectionStart, end = promptNode.selectionEnd;
    const beforeValue = promptNode.value;
    const pasteSelectionVersion = selectionVersion;
    const pasteQueuedEdit = editingQueuedMessage;
    const pasteEditingMessage = editingMessage;
    if (shouldFoldPastedText(text)) {
      // 用户要求超长粘贴文本自动折叠为文件附件；仅未触发折叠（如被条件跳过）且会话与编辑模式均未变化时回退插入，
      // 期间若用户继续打字则按最新光标位置插入，避免过期选区覆写正文。
      void foldPastedTextToAttachment(text).then(folded => {
        if (folded || pasteSelectionVersion !== selectionVersion
            || editingQueuedMessage !== pasteQueuedEdit || editingMessage !== pasteEditingMessage
            || threadReadOnly() || promptNode.disabled) return;
        const insertStart = promptNode.value === beforeValue ? start : promptNode.selectionStart;
        const insertEnd = promptNode.value === beforeValue ? end : promptNode.selectionEnd;
        promptNode.setRangeText(text, Math.min(insertStart, promptNode.value.length), Math.min(insertEnd, promptNode.value.length), "end");
        handlePromptInput({ inputType: "insertFromPaste", _elvesCanonicalUpdated: true }, { preserveCanonical: true });
      });
      return;
    }
    promptNode.setRangeText(text, start, end, "end");
    handlePromptInput(event, { preserveCanonical: true });
  };
  $("#prompt").handleContextMenuPaste = async () => {
    if (threadReadOnly()) return { handled: true };
    return await pasteComposerFromContextMenu();
  };
  $("#prompt").oninput = event => {
    // 仅当规范文本已由前置程序化编辑（非组合态 Enter/beforeinput 换行或右键菜单 setRangeText）同步更新时才保留 promptCanonicalText；
    // 原生 Ctrl+X 剪切（deleteByCut）、未经 onpaste 的原生粘贴及组合态原生换行均直接改写 DOM 而未更新规范文本，必须清除旧缓存，防止还原被删内容。
    handlePromptInput(event, {
      preserveCanonical: (!event.isComposing && ["insertParagraph", "insertLineBreak"].includes(event.inputType))
        || event._elvesCanonicalUpdated === true
    });
    // 用户要求缩短首条消息的等待：开始输入时提前启动 Claude CLI（见 composer/warm.js）。
    warmSessionOnInput();
  };
  $("#prompt").oncompositionstart = () => $("#prompt").editHistory?.startComposition();
  $("#prompt").oncompositionend = event => {
    $("#prompt").editHistory?.endComposition();
    handlePromptInput(event);
  };
  $("#prompt").onkeyup = event => {
    if (!event.isComposing && ["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) void updateSkillMenu();
  };
  $("#prompt").onselect = () => void updateSkillMenu();
  document.onselectionchange = () => {
    if (document.activeElement === $("#prompt")) void updateSkillMenu();
  };
  $("#prompt").onblur = event => { if (!event.relatedTarget?.closest("#skill-menu")) closeSkillMenu(); };
  $("#prompt").onclick = () => void updateSkillMenu();
  $("#project-select").onchange = changeCreationProject;
  // 复合模型菜单也显式使用公共搜索参数，不能由渲染器默认给其他菜单开启搜索。
  $("#model-button").searchMode = "auto";
  $("#model-button").onclick = async () => {
    if (threadReadOnly()) return;
    const opening = $("#model-settings").hidden;
    closePopup(); closeComposerMenus();
    if (!opening) return;
    setModelQuery("");
    $("#model-settings").hidden = false; $("#model-button").setAttribute("aria-expanded", "true");
    const cached = !!modelsLoadedAt;
    const menu = $("#model-settings"), owner = privateInputScope(session), contextKey = modelContextKey();
    const connectionGeneration = nativeConnectionVersion;
    const current = () => $("#model-settings") === menu && !menu.hidden && privateInputScope(session) === owner
      && modelContextKey() === contextKey && (nativeConnectionVersion) === connectionGeneration;
    if (cached) {
      renderModelMenu(); $('#model-settings [aria-checked="true"]:not(:disabled)')?.focus();
    } else menu.replaceChildren();
    // 历史读取只提供当前模型；用户点击后才加载该实例的完整选项，并明确显示加载或失败状态。
    if (!cached || isClaude() || isAntigravity()) menu.append(element("p", "popover-empty muted", "正在读取可用模型…"));
    fitComposerMenu(menu);
    try {
      await loadModels(false, { includeAvailable: isClaude() || isAntigravity() });
      if (!current()) return;
      renderModelMenu();
      if (!cached) $('#model-settings [aria-checked="true"]:not(:disabled)')?.focus();
    } catch (error) {
      if (!current()) return;
      renderModelMenu();
      menu.prepend(element("p", "popover-empty error-text", error.message));
      fitComposerMenu(menu);
    }
  };
  $("#model-settings").onkeydown = event => {
    if (event.isComposing) return;
    if (event.target === $("#model-search") && ["Home", "End"].includes(event.key)) return;
    if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) return;
    const choices = [...$("#model-settings").querySelectorAll("button:not(:disabled)")];
    if (!choices.length) return;
    event.preventDefault();
    const current = choices.indexOf(document.activeElement);
    const index = event.key === "Home" ? 0 : event.key === "End" ? choices.length - 1
      : (current + (event.key === "ArrowDown" ? 1 : choices.length - 1)) % choices.length;
    choices[index].focus();
  };
  void loadModels().catch(() => {});
}
