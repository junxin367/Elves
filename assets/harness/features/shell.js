// 主界面骨架：生成工作区布局、挂载主会话面板实例（含统一 session-composer）与侧栏/会话工具；共享引用写入 shell-state.js 供其他模块读取。

import { openVideoPreview } from "../attachments.js";
import { measurementsExcludingOrigin, prepareRemoteTunnelAccess, remoteChannelRoutes, requestRemote } from "../channels.js";
import { openAndroidBrowser, postPlatformMessage } from "../platform.js";
import { mountSessionMenu } from "../session-menu.js";
import { watchTaskList } from "../background-tasks.js";
import { copyText } from "../ui/clipboard.js";
import { confirmAction } from "../ui/dialog.js";
import { $ } from "../ui/dom.js";
import { icon, productLogoSrc } from "../ui/icons.js";
import { applySearchInput } from "../ui/input.js";
import * as motionModule from "../ui/motion.js";
import { applyConversationGpuShift, classifyPushTransition, clearConversationGpuShift } from "../ui/panel-push-motion.js";

const MOTION_ENTER_MS = Number.isFinite(Number(motionModule?.MOTION_ENTER_MS)) ? Number(motionModule.MOTION_ENTER_MS) : 220;
const MOTION_EXIT_MS = Number.isFinite(Number(motionModule?.MOTION_EXIT_MS)) ? Number(motionModule.MOTION_EXIT_MS) : 165;
const MOTION_ENTER_FALLBACK_MS = Number.isFinite(Number(motionModule?.MOTION_ENTER_FALLBACK_MS))
  ? Number(motionModule.MOTION_ENTER_FALLBACK_MS)
  : 280;
const MOTION_EXIT_FALLBACK_MS = Number.isFinite(Number(motionModule?.MOTION_EXIT_FALLBACK_MS))
  ? Number(motionModule.MOTION_EXIT_FALLBACK_MS)
  : 205;
const canAnimateMotion = (...args) => motionModule.canAnimateMotion(...args);
const waitForMotionEnd = (...args) => motionModule.waitForMotionEnd(...args);
import { notice } from "../ui/notice.js";
import { activePopup, closePopup, fitPopup, openPopup, togglePopup } from "../ui/popup.js";
import { setSelectOptions } from "../ui/select.js";
import { closeComposerMenus, loadModels, mutate, renderSidebar, requireAuthentication, updateComposer } from "../core/actions.js";
import { SETTINGS_PAGE_PRELOAD_DEPS, mountLazyPage } from "../core/lazy-page.js";
import * as objectCapabilities from "../core/object-capabilities.js";
import { handleOverlayEscape } from "../core/overlay-coordinator.js";
import { disposeAllConversationPanes, getMainConversationPane, notifyAllPanesWorkspaceVisibility } from "../core/pane-registry.js";
import { app, getConnected, getNativeConnectionVersion, session, setSession, getSidebar } from "../core/state.js";
import * as coreStateModule from "../core/state.js";
import { api } from "./api.js";
import { disposeMainNavigation, mountMainNavigation } from "./main-navigation.js";
import { appearance } from "./appearance/theme.js";
import { cancelAllQuestionAutoAdvance } from "./approval-deck.js";
import { setApprovalSignature } from "./approval-state.js";
import { fitClaudeUsageTip, resetClaudeUsage, syncClaudeUsage } from "./composer/claude-usage.js";
import { fitApprovalArea } from "./composer/composer-menus.js";
import { syncPendingFeedbackTimer } from "./composer/composer.js";
import { creationInstanceId, creationProject, syncNewChatProjectPicker } from "./composer/creation-state.js";
import { clearPrivateInputs } from "./composer/draft-restore.js";
import { closeContextUsageTip, fitComposerMetrics, fitContextUsageTip, resetComposerMetrics } from "./composer/metrics.js";
import { syncBackendModels } from "./composer/model-catalog.js";
import { updateComposerPermissions } from "./composer/permissions.js";
import { resizeEditorInput, syncRequestedPromptEndFocus } from "./composer/prompt-editor.js";
import { ensureAntigravityCommandCatalog, syncBackendSkills } from "./composer/skills.js";
import { createSessionComposer } from "./composer/session-composer.js";
import { createSessionPanel } from "./conversation/conversation-pane.js";
import { createMainSessionPanelCallbacks } from "./conversation/history.js";
import { syncMessagesEmptyState } from "./conversation/history-view.js";
import { savePending } from "./conversation/pending-store.js";
import { syncReceiptNotices } from "./conversation/receipt-context.js";
import { closeQuotePreviewPopover } from "./quotes/render.js";
import { dismissQuoteSelectionOverlays, syncMobileQuoteDock } from "./quotes/toolbar.js";
import { syncReceiptSelection } from "./conversation/receipt-registry.js";
import { welcomeNode } from "./conversation/selection-state.js";
import { startNewChat } from "./conversation/selection.js";
import { openImagePreview } from "./messages/media-state.js";
import { editingMessage, updateMessageEditor } from "./messages/message-edit.js";
import { createSubagentIcon, subagentName } from "./messages/subagents.js";
import { markVisibleThreadRead } from "./messages/user-content.js";
import { setPendingNotificationOpen } from "./notifications.js";
import {
  activeBackend,
  anyBackendConnected,
  isAntigravity,
  isClaude,
  isTransportConnected,
  privateInputScope,
  sideThreadsEnabled,
  subagentsEnabled,
  threadReadOnly,
} from "./session/capabilities.js";
import {
  connectionRttDescription,
  currentChannelMeasurements,
  loginPageCleanup,
  markMessageChannelUnavailable,
  setAuthenticationRequired,
} from "./session/connection-state.js";
import { availableSessionInstances, creationLocationText, newChatBackendOptions } from "./session/instances.js";
import { mountWorkspaceOpenIn } from "./session/open-in.js";
import { mountLazySessionTools } from "./session/lazy-session-tools.js";
import { disconnect, refreshConnectionFromIndicator } from "./session/lifecycle.js";
import { showLogin } from "./session/login.js";
import { relatedSessionView, relatedThreadOperations, stopRelatedSessionTimers, syncSideThreadUnread } from "./session/related-state.js";
import {
  adoptRelatedMenu,
  createDesktopSideThread,
  loadRelatedThreads,
  openRelatedThread,
  ownsRelatedOperation,
  rememberTransientHistory,
  restoreRelatedOperations,
  returnToParentSession,
  runRelatedOperation,
  syncRelatedSessionLayout,
} from "./session/related.js";
import { syncRequestedSideInput } from "./session/side-panel.js";
import { relatedMenuCache, scheduleReadingPosition, workspaceViewCache } from "./session/thread-cache.js";
import { syncRelatedModelDisplay } from "./session/thread-display.js";
import {
  announceAppReady,
  closeMobileSidebar,
  composerScroll,
  desktopSidebarOpen,
  messagesResizeObserver,
  messagesWidthAnchor,
  sessionMenu,
  sessionTools,
  setCloseMobileSidebar,
  setComposerScroll,
  setDesktopSidebarOpen,
  setMessagesResizeObserver,
  setMessagesWidthAnchor,
  setSessionMenu,
  setSessionTools,
  setSidebarLayoutCleanup,
  setSyncRelatedSidebarLayout,
  setTaskPlanScroll,
  setWorkspaceOpenIn,
  sidebarLayoutCleanup,
  syncRelatedSidebarLayout,
  taskPlanScroll,
  workspaceOpenIn,
} from "./shell-state.js";
import { changeSidebar, openWorkspaceFileContextMenu, renameSidebarThread, sidebarBusy, sidebarFilters } from "./sidebar/actions.js";
import { renderSessionFilter } from "./sidebar/filters.js";
import { applySidebarThreadBackgroundTasks, markSidebarThreadReadLocally, search, setSearch } from "./sidebar/list-state.js";
import { createSidebarSearchAutoClose } from "./sidebar/search-auto-close.js";

export function shell() {
  disposeMainNavigation();
  loginPageCleanup?.();
  closePopup();
  sessionMenu?.dispose();
  setSessionMenu(null);
  stopRelatedSessionTimers();
  sessionTools?.dispose({ sync: false });
  setSessionTools(null);
  workspaceOpenIn?.dispose();
  setWorkspaceOpenIn(null);
  closeContextUsageTip();
  resetClaudeUsage();
  resetComposerMetrics();
  setApprovalSignature(null);
  setSearch("");
  composerScroll?.dispose();
  setComposerScroll(null);
  disposeAllConversationPanes({ sync: false });
  messagesResizeObserver?.disconnect();
  setMessagesResizeObserver(null);
  taskPlanScroll?.dispose();
  setTaskPlanScroll(null);
  messagesWidthAnchor?.dispose();
  setMessagesWidthAnchor(null);
  sidebarLayoutCleanup?.();
  setSidebarLayoutCleanup(null);
  setCloseMobileSidebar(() => {});
  app.innerHTML = `<div class="workspace">
    <div class="sidebar-backdrop"></div>
    <aside id="session-sidebar" class="sidebar" aria-label="会话侧边栏">
      <div class="sidebar-header"><strong class="sidebar-brand"><img src="${productLogoSrc(appearance.theme)}" data-brand-logo="elves" alt="" aria-hidden="true"><span>Elves</span></strong><div class="sidebar-header-actions"><button id="sidebar-type-filter" class="icon-button sidebar-type-filter" type="button" title="筛选会话实例" aria-label="筛选会话实例" aria-haspopup="menu"></button><button id="sidebar-view-toggle" class="icon-button sidebar-view-toggle" type="button" aria-label="切换会话视图" disabled></button><button id="sidebar-search-toggle" class="icon-button sidebar-search-toggle" type="button" title="搜索会话与项目" aria-label="搜索会话与项目" aria-controls="sidebar-search" aria-expanded="false" aria-pressed="false"></button></div></div>
      <div class="sidebar-action"><button id="new-chat" class="new-chat" type="button">＋ 新建会话</button><div id="sidebar-search-control" class="sidebar-search-control" hidden><input id="sidebar-search" class="search" type="search" placeholder="搜索会话与项目" aria-label="搜索会话与项目" autocomplete="off"><button id="sidebar-search-clear" class="sidebar-search-clear" type="button" aria-label="清除搜索" title="清除搜索" hidden></button></div></div>
      <div id="sidebar-content" class="sidebar-content"></div>
    </aside>
    <main class="conversation">
      <header class="conversation-header"><button id="open-sidebar" class="icon-button" type="button" aria-label="打开侧边栏" aria-controls="session-sidebar"></button><div class="thread-heading"><div class="thread-title-line"><span id="thread-backend-icon" class="thread-backend-icon" aria-hidden="true" hidden></span><strong id="thread-title">会话</strong></div><span id="thread-path" class="muted"></span></div><button id="connection-state" class="connection-state pending" type="button" aria-live="polite" title="${connectionRttDescription}" aria-label="连接中…。${connectionRttDescription}">连接中…</button><button id="open-session-tools" class="icon-button session-tools-trigger" type="button" title="会话菜单" aria-label="会话菜单" aria-haspopup="menu" aria-expanded="false"></button><span id="related-session-model" class="related-session-model muted" hidden></span><span id="related-session-readonly-badge" class="related-session-readonly-badge muted" hidden>只读子智能体</span><button id="related-session-back" class="ui-button ui-button--text ui-button--sm text-button" type="button" aria-label="返回主会话" hidden>返回</button></header>
      <div class="messages-shell"><div id="messages" class="messages" role="log" aria-label="会话消息"></div><button id="scroll-to-bottom" class="scroll-to-bottom" type="button" aria-label="跳转到最新消息" hidden></button></div>
    </main>
  </div>`;
  // 用户要求（UI-001）：去除会话标题区状态图标（原 #thread-state 圆圈感叹号），会话状态统一由侧栏列表、侧边列表与侧边标签承载。
  // 用户要求移除顶部 CLI 连接按钮，不再创建或按会话类型恢复该入口。
  $("#open-sidebar").append(icon("menu"));
  // 用户要求视图切换按钮只显示一个图标；须在面板初始化前放入默认图标，
  // 避免首次审批同步提前渲染侧栏后再次追加，实际视图图标后续统一由 renderSidebar 替换。
  $("#sidebar-view-toggle").append(icon("folderClosed"));
  // 用户要求 Open in 位于会话菜单左侧；独立客户端内创建，右侧标签页开关保持原有位置。
  setWorkspaceOpenIn(
    mountWorkspaceOpenIn({
      anchor: $("#open-session-tools"),
      beforeOpen: () => {
        sessionMenu?.close();
        closeComposerMenus();
      },
    }),
  );
  $("#related-session-back").onclick = () => void returnToParentSession().catch(error => notice(error.message, true));
  // 阶段 B1–B3：主会话正文容器、阅读锚点、滚动控制、状态持有、读取链路与输入区统一挂载为
  // createSessionPanel({ mode: "main", mountComposer: createSessionComposer }) 实例。
  let mainPane = null;
  mainPane = createSessionPanel({
    container: $(".conversation"),
    mode: "main",
    threadId: "",
    registerAsMain: true,
    mountComposer: createSessionComposer,
    attachElements: {
      root: $(".conversation"),
      messagesShell: $(".messages-shell"),
      messages: $("#messages"),
      scrollToBottom: $("#scroll-to-bottom"),
    },
    callbacks: {
      ...createMainSessionPanelCallbacks({ ensureAntigravityCommandCatalog }),
      isComposerCollapsed: () => composerScroll?.collapsed === true,
      onExpandComposerAtBottom: () => composerScroll?.expand?.({ recheckFollow: false }),
      onBeforeScrollToBottom: () => {
        composerScroll?.expand({ recheckFollow: false });
        mainPane?.refs?.composerInput?.getAnimations?.().forEach(animation => animation.finish());
      },
      onUserScroll: () => scheduleReadingPosition(),
      onScrollConversation: delta => composerScroll?.scrollConversation(delta),
      onReachedBottomRead: (_id, opts) => {
        void markVisibleThreadRead(undefined, opts).catch(error => notice(error.message, true));
      },
      onResize: () => {
        resizeEditorInput(editingMessage?.input);
        fitApprovalArea();
        fitContextUsageTip();
        fitClaudeUsageTip();
        fitComposerMetrics();
      },
      onOpenFile: (path, line, targetOptions) => sessionTools?.openFile?.(path, line, targetOptions),
      onBeforeComposerUpdate: ({ refs: composerRefs }) => {
        syncReceiptSelection();
        workspaceOpenIn?.updateContext();
        sessionTools?.updateContext();
        syncRelatedSessionLayout();
        if (composerRefs?.permissionsBtn) updateComposerPermissions();
        const backendSelect = composerRefs?.backendSelect;
        const distribution = JSON.stringify([availableSessionInstances(), appearance.sessionInstances, creationInstanceId]);
        if (backendSelect && backendSelect.dataset.wslDistribution !== distribution) {
          backendSelect.dataset.wslDistribution = distribution;
          setSelectOptions(backendSelect, newChatBackendOptions(), creationInstanceId);
        }
        // 用户要求新建会话顶部说明按所选实例的本机/WSL 环境动态切换；实例目录异步补齐发行版名称后由此同步刷新。
        if (mainPane?.creating) {
          const pathNode = $("#thread-path");
          const nextLocation = creationLocationText(creationInstanceId);
          if (pathNode && pathNode.textContent !== nextLocation) pathNode.textContent = nextLocation;
        }
        // 用户要求已选会话顶部显示对应品牌；图标独立于标题文字，标题更新不会清掉图标，新建/欢迎页不残留旧品牌。
        const backendMark = $("#thread-backend-icon");
        if (backendMark) {
          const backend = mainPane?.threadId ? activeBackend() : "";
          if (backendMark.dataset.backend !== backend) {
            backendMark.dataset.backend = backend;
            backendMark.hidden = !backend;
            backendMark.replaceChildren(...(backend ? [icon(backend)] : []));
          }
        }
        syncBackendModels();
        syncBackendSkills({ syncFromComposer: true });
        syncNewChatProjectPicker();
      },
      onAfterComposerUpdate: () => {
        syncRequestedSideInput();
        syncRequestedPromptEndFocus();
        // 用户拍板（方案 B 架构清零，2026-12-08）：明确区分设备级只读（session.readOnly）与当前单会话局部只读（threadReadOnly），
        // 全局“＋ 新建会话”与全侧栏行菜单仅受设备级只读、侧栏忙态及全局在线态控制，
        // 绝不因主面板停留在只读子智能体、缺失会话、外部占用或已过期临时侧边而连坐禁用新建与其他正常会话菜单。
        // 同步核对：sidebar/list.js（menuDisabled）、harness-ui-state.test.mjs。
        const newChatBtn = $("#new-chat");
        const globalOnline = anyBackendConnected();
        // 统一以 anyBackendConnected() 为新建会话在线事实源（内部已受 isTransportConnected() 约束），
        // 避免 transportConnected=false（硬离线/宽限待确认）期间仍被残留 stream.readyState===OPEN 绕过放行。
        const newChatOnline = globalOnline;
        if (newChatBtn) {
          newChatBtn.disabled = !!session?.readOnly || !newChatOnline;
        }
        const viewToggle = $("#sidebar-view-toggle");
        if (viewToggle) viewToggle.disabled = !getSidebar();
        for (const control of document.querySelectorAll(".row-menu-button")) {
          control.disabled = !!session?.readOnly || sidebarBusy || !globalOnline;
        }
        fitPopup();
        syncRelatedModelDisplay();
        syncClaudeUsage();
        updateMessageEditor();
        syncPendingFeedbackTimer();
      },
    },
  });
  mainPane.setVisible(true);
  setComposerScroll(mainPane.composerScroll || null);
  const widthAnchor = mainPane.widthAnchor;
  setMessagesWidthAnchor(widthAnchor);
  setTaskPlanScroll(mainPane.taskPlanScroll);
  mainPane.updateComposer();
  const mainThreadId = () => mainPane.threadId || null;
  const mainThread = () => mainPane.state.thread;
  const mainCreating = () => mainPane.creating;
  announceAppReady();
  mainPane.refs.messages.append(welcomeNode());
  syncMessagesEmptyState(mainPane.refs.messages);
  $("#sidebar-search-toggle").append(icon("search"));
  const workspace = $(".workspace"),
    sidebarPanel = $("#session-sidebar");
  const compactSidebarMedia = matchMedia("(max-width: 760px)");
  const sidebarBackdrop = $(".sidebar-backdrop");
  // 用户要求遮罩在展开 100ms 后即可关闭，不再等待完整滑入动画；
  // 仍只接受保护期后在遮罩开始并结束的独立手势，避免展开时的同一次触摸误关。
  const sidebarBackdropGuardMs = 100;
  let sidebarBackdropReadyAt = 0,
    sidebarBackdropPress = null;
  let onSidebarHidden = null,
    onSidebarLayoutDispose = null;
  // 桌面端左侧会话列表 220ms 展开 / 165ms 收起（75%+150ms 下限）零逐帧重排纯 GPU 推栏状态机（OPT-013 方案 A）。
  const sidebarEnterFallbackMs = typeof MOTION_ENTER_FALLBACK_MS === "number" ? MOTION_ENTER_FALLBACK_MS : 280;
  const sidebarExitFallbackMs = typeof MOTION_EXIT_FALLBACK_MS === "number" ? MOTION_EXIT_FALLBACK_MS : 205;
  let desktopSidebarMotion = null;
  let desktopSidebarGpuShiftToken = null;
  const readWorkspaceCssPx = (prop, fallback) => {
    const inlineRaw = workspace.style?.getPropertyValue?.(prop) ?? workspace.style?.values?.get?.(prop);
    const inlineNum = Number.parseFloat(inlineRaw);
    if (Number.isFinite(inlineNum) && inlineNum > 0) return inlineNum;
    const computedRaw = typeof window !== "undefined" ? window.getComputedStyle?.(workspace)?.getPropertyValue?.(prop) : "";
    const computedNum = Number.parseFloat(computedRaw);
    return Number.isFinite(computedNum) && computedNum > 0 ? computedNum : fallback;
  };
  const planDesktopSidebarPush = (
    prevOpen,
    nextOpen,
    {
      readerOpenBefore = workspace.classList?.contains?.("workspace-reader-open") === true,
      readerOpenAfter = readerOpenBefore,
      readerWidthBefore = readerOpenBefore ? readWorkspaceCssPx("--workspace-reader-width", 480) : 480,
      readerWidthAfter = readerWidthBefore,
    } = {},
  ) => {
    const hostWidth = workspace.clientWidth || workspace.getBoundingClientRect?.().width || 0;
    const viewportWidth = typeof window !== "undefined" && window.innerWidth > 0 ? window.innerWidth : hostWidth;
    const maxContentWidth = readWorkspaceCssPx("--conversation-max-width", 950);
    const minEdgePadding = readWorkspaceCssPx("--layout-content-gutter", 24);
    return classifyPushTransition({
      hostWidth,
      viewportWidth,
      sidebarOpenBefore: prevOpen,
      sidebarOpenAfter: nextOpen,
      readerOpenBefore,
      readerOpenAfter,
      sidebarWidth: 280,
      readerWidth: readerWidthAfter,
      readerWidthBefore,
      readerWidthAfter,
      maxContentWidth,
      minEdgePadding,
    });
  };
  const finishDesktopSidebarMotion = ({ clearMotionClasses = true, clearGpuShift = true, forceClearGpuShift = false } = {}) => {
    const active = desktopSidebarMotion;
    desktopSidebarMotion = null;
    if (active) active.wait?.cancel();
    if (clearMotionClasses) workspace.classList?.remove?.("sidebar-entering", "sidebar-closing");
    if (clearGpuShift) {
      if (forceClearGpuShift) {
        clearConversationGpuShift($(".conversation"), { force: true });
        desktopSidebarGpuShiftToken = null;
      } else if (desktopSidebarGpuShiftToken != null) {
        clearConversationGpuShift($(".conversation"), { token: desktopSidebarGpuShiftToken });
        desktopSidebarGpuShiftToken = null;
      }
    }
    if (active && clearMotionClasses) syncSidebarScrollbarWidth();
  };
  const canAnimateDesktopSidebar = () =>
    Boolean(
      !compactSidebarMedia.matches &&
        !relatedSessionView &&
        typeof canAnimateMotion === "function" &&
        typeof waitForMotionEnd === "function" &&
        canAnimateMotion(sidebarPanel),
    );
  const sidebarIsOpen = () => (compactSidebarMedia.matches ? workspace.classList.contains("sidebar-open") : desktopSidebarOpen);
  const sidebarContent = $("#sidebar-content");
  // 用户要求会话栏滚动条位于右侧边距内、不占用内容区域：
  // 实测 #sidebar-content 的真实滚动条占位宽度（配合 CSS scrollbar-gutter:stable 与负右边距），
  // 写入 --sidebar-scrollbar-width 以精确抵消右侧内边距；
  // 隐藏或桌面折叠态（sidebarPanel.offsetWidth <= 0，注意折叠态下负右边距仍可能令子元素 offsetWidth=12）保留上次有效值避免误写。
  const syncSidebarScrollbarWidth = () => {
    if (!sidebarContent || !(sidebarPanel?.offsetWidth > 0) || !(sidebarContent.offsetWidth > 0)) return;
    const next = `${Math.max(0, Math.round(sidebarContent.offsetWidth - sidebarContent.clientWidth))}px`;
    if (sidebarContent.style.getPropertyValue("--sidebar-scrollbar-width") !== next) {
      sidebarContent.style.setProperty("--sidebar-scrollbar-width", next);
    }
  };
  let sidebarScrollbarFrame = null;
  const scheduleSidebarScrollbarWidth = () => {
    if (typeof requestAnimationFrame !== "function") {
      syncSidebarScrollbarWidth();
      return;
    }
    if (sidebarScrollbarFrame !== null) return;
    sidebarScrollbarFrame = requestAnimationFrame(() => {
      sidebarScrollbarFrame = null;
      syncSidebarScrollbarWidth();
    });
  };
  const syncSidebarLayout = ({ syncReader = true } = {}) => {
    const compact = compactSidebarMedia.matches;
    const mobileOverlay = typeof sessionTools !== "undefined" && sessionTools?.hasMobileOverlay?.() === true;
    const open = !relatedSessionView && sidebarIsOpen();
    if ((compact || relatedSessionView) && desktopSidebarMotion) {
      finishDesktopSidebarMotion({ forceClearGpuShift: true });
    }
    if (!compact || !open) {
      sidebarBackdropReadyAt = 0;
      sidebarBackdropPress = null;
    }
    const toggle = $("#open-sidebar");
    workspace.classList.toggle("sidebar-collapsed", !compact && !open);
    if (!compact) workspace.classList.remove("sidebar-open");
    // 移动端全屏子智能体列表页覆盖期间保持底层侧栏与主会话 inert，防止后台事件刷新或打开回调覆写隔离。
    sidebarPanel.inert = mobileOverlay || !open;
    sidebarPanel.setAttribute("aria-hidden", String(mobileOverlay || !open));
    if (mobileOverlay || !open) onSidebarHidden?.();
    const conversationInert = mobileOverlay || (compact && open);
    $(".conversation").inert = conversationInert;
    if (conversationInert) {
      cancelAllQuestionAutoAdvance();
    }
    const label = open ? "收起侧边栏" : "打开侧边栏";
    toggle.setAttribute("aria-expanded", String(open));
    toggle.setAttribute("aria-label", label);
    toggle.title = label;
    if (!compact && syncReader !== false && typeof sessionTools !== "undefined") {
      sessionTools?.syncReaderBounds?.({ preserveHost: false });
    }
    // 延后到下一动画帧测量滚动条宽度，避免写完 sidebar-collapsed 立刻读 offsetWidth 触发同步强制回流。
    scheduleSidebarScrollbarWidth();
  };
  const focusSidebarControl = () =>
    (compactSidebarMedia.matches && sidebarIsOpen() ? sidebarPanel.querySelector("button:not(:disabled)") : $("#open-sidebar"))?.focus({
      preventScroll: true,
    });
  const setSidebarOpen = (open, { focus = true } = {}) => {
    if (relatedSessionView || (typeof sessionTools !== "undefined" && sessionTools?.hasMobileOverlay?.() === true)) return;
    closePopup();
    closeComposerMenus();
    const opening = open && !sidebarIsOpen();
    if (opening) {
      renderSidebar();
    }
    if (compactSidebarMedia.matches) {
      finishDesktopSidebarMotion({ forceClearGpuShift: true });
      workspace.classList.toggle("sidebar-open", open);
      syncSidebarLayout();
    } else if (open !== desktopSidebarOpen && canAnimateDesktopSidebar()) {
      // 用户拍板（OPT-013 方案 A）：首帧一次性切至终态列宽并执行单次阅读锚点校准（彻底取消逐帧网格与 padding 过渡）；
      // 侧栏自身脱离网格占位在独立合成层播放 220ms / 165ms 纯 GPU 滑入/滑出，主会话未缩窄路径 A1 仅对内容子块走纯 GPU FLIP 平移；
      // 同帧在 widthAnchor.preserve 回调内重算右栏宽度边界（守住主会话 360px 最小宽或恢复用户偏好宽），并把前后真实右栏宽传入 classifyPushTransition。
      const hadMotion = Boolean(desktopSidebarMotion);
      const prevSidebarOpen = desktopSidebarOpen;
      const readerOpenBefore = workspace.classList?.contains?.("workspace-reader-open") === true;
      const readerWidthBefore = readerOpenBefore ? readWorkspaceCssPx("--workspace-reader-width", 480) : 480;
      let pushPlan = null;
      if (hadMotion) finishDesktopSidebarMotion({ clearMotionClasses: false, clearGpuShift: false });
      const conversation = $(".conversation");
      // 推栏类切换与首帧测量全部留在 widthAnchor.preserve 回调内部执行（与 reader-layout.js 保持一致），
      // 避免 preserve 入口读 clientWidth 时提前把反向打断的中间态强行结算回 0% / 100% 引发侧栏闪跳。
      widthAnchor.preserve(() => {
        workspace.classList.remove(open ? "sidebar-closing" : "sidebar-entering");
        workspace.classList.add(open ? "sidebar-entering" : "sidebar-closing");
        if (!hadMotion) sidebarPanel.getBoundingClientRect?.();
        setDesktopSidebarOpen(open);
        syncSidebarLayout({ syncReader: false });
        const syncedReaderWidth = typeof sessionTools !== "undefined" ? sessionTools?.syncReaderBounds?.({ preserveHost: false }) : null;
        const readerOpenAfter = workspace.classList?.contains?.("workspace-reader-open") === true;
        const readerWidthAfter = readerOpenAfter
          ? Number.isFinite(syncedReaderWidth) && syncedReaderWidth > 0
            ? syncedReaderWidth
            : readWorkspaceCssPx("--workspace-reader-width", readerWidthBefore)
          : readerWidthBefore;
        pushPlan = planDesktopSidebarPush(prevSidebarOpen, open, {
          readerOpenBefore,
          readerOpenAfter,
          readerWidthBefore,
          readerWidthAfter,
        });
        if (pushPlan.mode === "gpu-shift" && conversation) {
          desktopSidebarGpuShiftToken = applyConversationGpuShift(conversation, pushPlan.shiftX, {
            durationMs: open ? MOTION_ENTER_MS : MOTION_EXIT_MS,
            easing: open ? "var(--motion-ease-enter)" : "var(--motion-ease-exit)",
            previousToken: desktopSidebarGpuShiftToken,
          });
        } else {
          // 进入 single-reflow-slide（A2）主列重排后，必须强制清除对侧可能在途的旧 A1 GPU 平移，
          // 防止已重排正文按过期参考系继续偏移跳变。
          clearConversationGpuShift(conversation, { force: true });
          desktopSidebarGpuShiftToken = null;
        }
      });
      const wait = waitForMotionEnd(sidebarPanel, {
        type: "transition",
        name: "transform",
        fallbackMs: open ? sidebarEnterFallbackMs : sidebarExitFallbackMs,
        onFinish: () => finishDesktopSidebarMotion(),
      });
      desktopSidebarMotion = { kind: open ? "enter" : "exit", mode: pushPlan?.mode || "single-reflow-slide", wait };
    } else {
      finishDesktopSidebarMotion();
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
    finishDesktopSidebarMotion({ forceClearGpuShift: true });
    workspace.classList.remove("sidebar-open");
    syncSidebarLayout();
  };
  compactSidebarMedia.addEventListener("change", onSidebarMediaChange);
  const sidebarScrollbarObserver =
    sidebarContent && typeof ResizeObserver === "function" ? new ResizeObserver(syncSidebarScrollbarWidth) : null;
  sidebarScrollbarObserver?.observe(sidebarContent);
  globalThis.addEventListener?.("resize", syncSidebarScrollbarWidth);
  // ARCH-003：由宿主外壳负责同步页面可见性至 coreStateStore（不在 core/state.js 顶层挂全局 DOM 监听），卸载时成对清理。
  const onShellVisibilityChange = () => {
    coreStateModule.setPageVisible(typeof document !== "undefined" ? !document.hidden : true, "visibilitychange");
  };
  onShellVisibilityChange();
  if (typeof document !== "undefined" && typeof document.addEventListener === "function") {
    document.addEventListener("visibilitychange", onShellVisibilityChange);
  }
  setSyncRelatedSidebarLayout(syncSidebarLayout);
  setSidebarLayoutCleanup(() => {
    finishDesktopSidebarMotion({ forceClearGpuShift: true });
    onSidebarLayoutDispose?.();
    compactSidebarMedia.removeEventListener("change", onSidebarMediaChange);
    sidebarScrollbarObserver?.disconnect();
    globalThis.removeEventListener?.("resize", syncSidebarScrollbarWidth);
    if (typeof document !== "undefined" && typeof document.removeEventListener === "function") {
      document.removeEventListener("visibilitychange", onShellVisibilityChange);
    }
    if (syncRelatedSidebarLayout === syncSidebarLayout) setSyncRelatedSidebarLayout(null);
  });
  syncSidebarLayout();
  $("#open-sidebar").onclick = () => setSidebarOpen(!sidebarIsOpen());
  sidebarBackdrop.onpointerdown = event => {
    // 用事件发生时间判定，慢设备排队后才派发的早期触摸也不能越过保护期。
    sidebarBackdropPress =
      compactSidebarMedia.matches &&
      sidebarIsOpen() &&
      event.target === sidebarBackdrop &&
      event.isPrimary !== false &&
      event.button === 0 &&
      event.timeStamp >= sidebarBackdropReadyAt
        ? { pointerId: event.pointerId, released: false }
        : null;
  };
  sidebarBackdrop.onpointerup = event => {
    if (!sidebarBackdropPress || sidebarBackdropPress.pointerId !== event.pointerId) return;
    sidebarBackdropPress.released = event.target === sidebarBackdrop;
  };
  sidebarBackdrop.onpointercancel = () => {
    sidebarBackdropPress = null;
  };
  sidebarBackdrop.onclick = event => {
    const press = sidebarBackdropPress;
    sidebarBackdropPress = null;
    event.preventDefault();
    event.stopPropagation();
    if (
      !compactSidebarMedia.matches ||
      !sidebarIsOpen() ||
      event.target !== sidebarBackdrop ||
      !press?.released ||
      (event.pointerId != null && event.pointerId !== press.pointerId)
    )
      return;
    closeSidebar();
  };
  const searchInput = $("#sidebar-search"),
    searchControl = $("#sidebar-search-control");
  const searchToggle = $("#sidebar-search-toggle");
  // 用户要求会话搜索有内容时始终显示右侧清除按钮，统一复用 ui/input.js applySearchInput；Esc 保留关闭侧栏搜索栏的既有交互。
  const sidebarSearch = applySearchInput(searchControl, {
    clearOnEscape: false,
    onInput: value => {
      setSearch(value.trim().toLowerCase());
      renderSidebar();
    },
    onClear: () => {
      setSearch("");
      renderSidebar();
    },
  });
  const typeFilter = $("#sidebar-type-filter");
  typeFilter.popupClassName = "sidebar-type-popup";
  typeFilter.onclick = () => {
    renderSessionFilter();
    togglePopup(typeFilter);
  };
  typeFilter.onkeydown = event => {
    if (!["ArrowDown", "ArrowUp"].includes(event.key)) return;
    event.preventDefault();
    renderSessionFilter();
    openPopup(typeFilter, { edge: event.key === "ArrowUp" ? "last" : "first" });
  };
  const newChatBtn = $("#new-chat");
  let sidebarSearchOpen = !searchControl.hidden;
  let sidebarSearchMotion = null;
  let sidebarNewChatMotion = null;
  const clearSidebarSearchMotions = () => {
    sidebarSearchMotion?.cancel();
    sidebarSearchMotion = null;
    sidebarNewChatMotion?.cancel();
    sidebarNewChatMotion = null;
    searchControl.classList?.remove?.("sidebar-search-entering", "sidebar-search-closing");
    searchControl.inert = false;
    newChatBtn.classList?.remove?.("sidebar-new-chat-entering");
  };
  const setSidebarSearchOpen = (open, { restoreFocus = true, closePopups = true, immediate = false } = {}) => {
    const wasOpen = sidebarSearchOpen;
    sidebarSearchOpen = Boolean(open);
    sidebarSearchAutoClose.onOpenStateChange(sidebarSearchOpen);
    if (closePopups) closePopup();
    clearSidebarSearchMotions();
    searchToggle.setAttribute("aria-expanded", String(sidebarSearchOpen));
    searchToggle.setAttribute("aria-pressed", String(sidebarSearchOpen));
    const animate = !immediate && typeof canAnimateMotion === "function" && canAnimateMotion(searchControl);
    if (sidebarSearchOpen) {
      searchControl.hidden = false;
      newChatBtn.hidden = true;
      if (animate && !wasOpen) {
        searchControl.getBoundingClientRect?.();
        searchControl.classList?.add?.("sidebar-search-entering");
        sidebarSearchMotion = waitForMotionEnd(searchControl, {
          type: "animation",
          name: "sidebar-search-in",
          fallbackMs: sidebarEnterFallbackMs,
          onFinish: () => {
            sidebarSearchMotion = null;
            searchControl.classList?.remove?.("sidebar-search-entering");
          },
        });
      }
      sidebarSearch.sync();
      searchInput.focus({ preventScroll: true });
    } else {
      const hadSearch = Boolean(searchInput.value || search);
      searchInput.value = "";
      sidebarSearch.sync();
      setSearch("");
      if (hadSearch) renderSidebar();
      newChatBtn.hidden = false;
      if (animate && wasOpen) {
        searchControl.hidden = false;
        searchControl.inert = true;
        searchControl.classList?.add?.("sidebar-search-closing");
        newChatBtn.classList?.add?.("sidebar-new-chat-entering");
        sidebarNewChatMotion = waitForMotionEnd(newChatBtn, {
          type: "animation",
          name: "sidebar-new-chat-in",
          fallbackMs: sidebarEnterFallbackMs,
          onFinish: () => {
            sidebarNewChatMotion = null;
            newChatBtn.classList?.remove?.("sidebar-new-chat-entering");
          },
        });
        sidebarSearchMotion = waitForMotionEnd(searchControl, {
          type: "animation",
          name: "sidebar-search-out",
          fallbackMs: sidebarExitFallbackMs,
          onFinish: () => {
            sidebarSearchMotion = null;
            searchControl.classList?.remove?.("sidebar-search-closing");
            searchControl.inert = false;
            if (!sidebarSearchOpen) searchControl.hidden = true;
          },
        });
      } else {
        searchControl.hidden = true;
      }
      if (restoreFocus) searchToggle.focus({ preventScroll: true });
    }
  };
  // 用户要求：侧栏搜索有关键词时一律保留；仅搜索框为空且用户离开搜索相关区域时自动收起并还原“＋ 新建会话”。
  // 应用内点击/移焦延迟 4 秒收起（拖选暂停、复制续期），避免去正文等位置复制关键词准备粘贴时误关；
  // 侧栏隐藏或切离会话页时立即静默收起，自动收起不抢焦点、不关闭用户刚打开的菜单，退出流程不做额外处理。
  const isSearchRelatedPopup = () =>
    Boolean(
      activePopup &&
        (activePopup.trigger === typeFilter ||
          activePopup.trigger === searchInput ||
          activePopup.trigger?.closest?.("#sidebar-search-control") === searchControl),
    );
  const sidebarSearchAutoClose = createSidebarSearchAutoClose({
    searchControl,
    searchInput,
    searchToggle,
    relatedContainers: [typeFilter, $("#sidebar-view-toggle")],
    isRelatedPopupTarget: target => {
      const el = target?.nodeType === 1 ? target : target?.parentElement;
      return Boolean(
        el?.closest?.(".sidebar-type-popup") ||
          (isSearchRelatedPopup() && (activePopup.node?.contains?.(target) || activePopup.submenu?.node?.contains?.(target))),
      );
    },
    hasRelatedPopupOpen: isSearchRelatedPopup,
    isOpen: () => sidebarSearchOpen,
    isEmpty: () => !searchInput.value,
    onAutoClose: () => setSidebarSearchOpen(false, { restoreFocus: false, closePopups: false }),
  });
  onSidebarHidden = () => {
    sidebarSearchAutoClose.closeNowIfEmpty();
    if (!sidebarSearchOpen) {
      clearSidebarSearchMotions();
      searchControl.hidden = true;
      newChatBtn.hidden = false;
    }
  };
  onSidebarLayoutDispose = () => {
    clearSidebarSearchMotions();
    sidebarSearchAutoClose.dispose();
  };
  searchToggle.onclick = () => setSidebarSearchOpen(!sidebarSearchOpen);
  // Esc 监听挂在 searchControl 容器上，同时覆盖输入框与右侧清除按钮焦点。
  searchControl.onkeydown = event => {
    if (event.key !== "Escape" || event.isComposing) return;
    event.preventDefault();
    event.stopPropagation();
    setSidebarSearchOpen(false);
  };
  $("#new-chat").onclick = () => startNewChat();
  const logout = async () => {
    const deviceId = session.device.id;
    if (
      !(await confirmAction("退出", "将撤销当前浏览器的访问授权；再次进入需要重新输入访问密钥。", "退出", true)) ||
      session?.device.id !== deviceId
    )
      return;
    const settingsButton = $("#appearance-button");
    settingsButton.disabled = true;
    try {
      await api("/api/logout", {});
      disconnect();
      savePending(null);
      setPendingNotificationOpen(null);
      // 登出前先销毁所有面板与工具并清空 session，阻断异步清理期间任何在途读回写复活 liveStore。
      sessionTools?.dispose({ sync: false });
      setSessionTools(null);
      disposeAllConversationPanes({ sync: false });
      setSession(null);
      await clearPrivateInputs().catch(() => {});
      setAuthenticationRequired(true);
      postPlatformMessage("logged-out");
      showLogin();
    } catch (error) {
      notice(error.message, true);
      if (settingsButton.isConnected) settingsButton.disabled = false;
    }
  };
  mountMainNavigation({
    workspace,
    onConversationVisibility: visible => {
      if (visible === false) {
        sidebarSearchAutoClose.closeNowIfEmpty();
        closeQuotePreviewPopover({ immediate: true });
        dismissQuoteSelectionOverlays();
      }
      notifyAllPanesWorkspaceVisibility(visible !== false);
      syncReceiptNotices();
      // 切离或切回主会话页时同步刷新侧栏状态优先焦点保位与切离缓冲计时。
      if (getSidebar()) renderSidebar();
    },
    openSettings: (screen, options) =>
      mountLazyPage(
        screen,
        "settings",
        retry => (retry ? import(`./appearance/dialog.js?retry=${retry}`) : import("./appearance/dialog.js")),
        (mod, target) => mod.mountSettingsPage(target, options),
        { loadingText: "正在加载设置…", onBack: options?.onBack, preloadDeps: SETTINGS_PAGE_PRELOAD_DEPS },
      ),
    openScheduledTasks: (screen, options) =>
      mountLazyPage(
        screen,
        "scheduled-tasks",
        retry => (retry ? import(`./scheduled-tasks.js?retry=${retry}`) : import("./scheduled-tasks.js")),
        (mod, target) => mod.mountScheduledTasksPage(target, options),
        { loadingText: "正在加载定时任务…", onBack: options?.onBack, preloadDeps: ["/features/scheduled-tasks.js"] },
      ),
    openRemoteAccess: (screen, options) =>
      mountLazyPage(
        screen,
        "remote-access",
        retry => (retry ? import(`./remote-access.js?retry=${retry}`) : import("./remote-access.js")),
        (mod, target) => mod.mountRemoteAccessPage(target, options),
        { loadingText: "正在加载远程会话…", onBack: options?.onBack, preloadDeps: ["/features/remote-access.js"] },
      ),
    logout,
  });
  $("#connection-state").onclick = refreshConnectionFromIndicator;
  const toolsTrigger = $("#open-session-tools");
  toolsTrigger.append(icon("tools"));
  const taskContext = () => {
    const id = mainThreadId(),
      cur = mainThread();
    return {
      id,
      connected: getConnected(),
      poll: !mainCreating() && cur?.id === id && !!id && activeBackend() === "codex" && !cur?.ephemeral && cur?.viewKind !== "subagent",
      scope: JSON.stringify([privateInputScope(session), id, getNativeConnectionVersion()]),
    };
  };
  const taskList = watchTaskList(
    taskContext,
    (id, signal) => api("/api/read/backgroundTasks", { threadId: id }, null, signal, { resourcePriority: "background" }),
    () => {
      const had = sessionMenu?.hasBackgroundTasks?.() === true;
      const probed = taskList.value();
      const id = mainThreadId(),
        cur = mainThread();
      let sidebarChanged = false;
      if (taskContext().poll && Array.isArray(probed?.items) && id) {
        if (cur?.id === id)
          getMainConversationPane()?.patchThread?.({ backgroundTaskItems: probed.items }, { threadId: id, broadcast: false });
        sidebarChanged = applySidebarThreadBackgroundTasks(id, probed.items);
      } else if (!getConnected() && id) {
        // 断线时同步清理当前会话过期后台任务态，避免编辑框/菜单已熄灭但侧栏或侧边标签仍保留旧终端图标；
        // 在线时的单次瞬时轮询失败（probed.items === null）则保留最后确认态，防止网络抖动引起闪烁。
        if (cur?.id === id) getMainConversationPane()?.patchThread?.({ backgroundTaskItems: [] }, { threadId: id, broadcast: false });
        sidebarChanged = applySidebarThreadBackgroundTasks(id, []);
      }
      sessionMenu?.updateContext();
      // 用户要求当前会话存在后台任务时同步更新编辑框强调色发光描边、提示文字前缀与侧栏后台终端图标。
      if (sidebarChanged) renderSidebar();
      if (had !== (sessionMenu?.hasBackgroundTasks?.() === true)) updateComposer();
    },
  );
  setSessionTools(
    mountLazySessionTools({
      workspace: $(".workspace"),
      trigger: $("#open-session-tools"),
      preserveHostWidth: change => widthAnchor.preserve(change),
      beginHostWidthDrag: () => widthAnchor.beginDrag(),
      endHostWidthDrag: token => widthAnchor.endDrag(token),
      onFileContextMenu: openWorkspaceFileContextMenu,
      createSideThread: createDesktopSideThread,
      readTasks: (action, payload, signal) => api(`/api/read/${action}`, payload, null, signal),
      stopTask: payload => mutate("stopBackgroundTask", payload),
      // ARCH-005：严守 root -> !core 分层，由 features/shell.js 将 core/object-capabilities.js 任务描述器注入 session-tools → task-views。
      describeTask: objectCapabilities.describeTaskObject,
      buildTaskActions: objectCapabilities.buildTaskActionDescriptors,
      readSubagents: async (threadId, signal) => {
        const result = await loadRelatedThreads(threadId, signal);
        // 仅登记关联元数据，避免自我回调 updateSubagents 触发重复渲染与中止本次刷新。
        adoptRelatedMenu(result, Date.now(), { syncSubagents: false });
        return result;
      },
      getCachedSubagents: threadId => sessionMenu?.getSubagentsSnapshot?.(threadId) || null,
      renderSubagentIcon: item => createSubagentIcon(subagentName({ displayName: item.name })),
      openSubagent: (item, parentThreadId) =>
        openRelatedThread(item, "subagent", parentThreadId).catch(error => {
          notice(error.message, true);
          throw error;
        }),
      onMobileOverlayChange: () => {
        syncRelatedSessionLayout();
        syncMobileQuoteDock();
      },
      getContext: () => {
        const id = mainThreadId(),
          cur = mainThread(),
          isCreating = mainCreating();
        const subagentsAwaitingThread = Boolean(
          !isCreating && id && !relatedSessionView && (isClaude() || isAntigravity()) && cur?.id !== id,
        );
        return {
          deviceId: session?.device.id,
          threadId: id,
          creating: isCreating,
          workspaceFilePreview: session?.capabilities?.workspaceFilePreview === true,
          workspaceChangesLive: session?.capabilities?.workspaceChangesLive === true,
          connected: isTransportConnected(),
          connectionVersion: getNativeConnectionVersion(),
          taskScopeSupported: cur?.viewKind !== "subagent" && cur?.ephemeral !== true,
          subagentsEnabled: subagentsEnabled(),
          // Claude/Antigravity 切会话或从子智能体返回主会话瞬间 thread 暂为 null：
          // 在线且未读取失败时标为 pending 等待读回；离线或读取失败时标为 capabilityUnknown，防止永久卡死或误清旧列表。
          subagentsPending: subagentsAwaitingThread && getConnected() && !mainPane.state.threadReadFailed,
          subagentsCapabilityUnknown: subagentsAwaitingThread && (!getConnected() || mainPane.state.threadReadFailed),
          relatedViewKind: relatedSessionView?.kind || "",
          relatedParentThreadId: relatedSessionView?.openedFromThreadId || relatedSessionView?.parentThreadId || "",
          canCreateSide:
            !isCreating &&
            cur?.id === id &&
            !relatedSessionView &&
            getConnected() &&
            sideThreadsEnabled() &&
            !threadReadOnly() &&
            sessionMenu?.canCreateSideThread?.() !== false,
          projectId: creationProject,
          readOnly: threadReadOnly(),
          cacheScope: privateInputScope(session),
        };
      },
      cache: workspaceViewCache,
      // 标记 readOverWs: true 让 session-files.js / session-tools.js 在生产环境启用 Read-Over-WS，
      // 同时透传第 4 参 measurementsOverride，仅对本次显式失败的 excludedOrigins 标脏并排脏，
      // 防止克隆自 channels.js 的陈旧 unavailable 项误把恢复中的 primary 重标脏并顶掉在途探活。
      request: Object.assign(
        (path, options, consume, measurementsOverride = null) => {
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
          const measurements = excludedOrigins.reduce((acc, origin) => measurementsExcludingOrigin(origin, acc), latest);
          return requestRemote(path, options, consume, measurements, origin => markMessageChannelUnavailable(origin, measurements));
        },
        { readOverWs: true },
      ),
      beforeOpen: ({ keepMenu = false } = {}) => {
        if (!keepMenu) sessionMenu?.close();
        closePopup();
        closeComposerMenus();
        closeMobileSidebar({ focus: false });
      },
      onUnauthorized: requireAuthentication,
      onSideThreadRead: threadId => {
        // 外层标签收到侧边正文的成功已读回执后，立即同步父会话菜单和侧栏投影。
        markSidebarThreadReadLocally(threadId);
        syncSideThreadUnread();
        renderSidebar();
      },
      onSideThreadState: (threadId, snapshot) => {
        // 接收同文档侧边会话面板的展示摘要；同步侧边菜单，不触发写操作或重建标签。
        sessionMenu?.updateSideThreadState(threadId, snapshot);
      },
      openImagePreview,
      openVideoPreview: (trigger, source, poster, name, fileAccess = null) =>
        openVideoPreview(trigger, source, poster, name, prepareRemoteTunnelAccess, fileAccess),
      mountConversationPane: paneOptions =>
        createSessionPanel({
          ...paneOptions,
          mountComposer: paneOptions.mode === "side" ? createSessionComposer : null,
        }),
      handleOverlayEscape,
      copyText,
    }),
  );
  setSessionMenu(
    mountSessionMenu({
      trigger: toolsTrigger,
      // 用户要求只展示所属会话的实时后台任务；侧边菜单虽可读取父关联列表，也不能借用父会话任务。
      getBackgroundTasks: () => {
        const probed = taskList.value();
        const id = mainThreadId(),
          cur = mainThread();
        return {
          scope: !mainCreating() && cur?.id === id ? JSON.stringify([privateInputScope(session), id, getNativeConnectionVersion()]) : "",
          connected: getConnected(),
          snapshot: cur?.id === id ? cur : null,
          // 已确认的能力限制由任务记录页说明，不把它显示为会话菜单的临时连接错误。
          reason: taskContext().poll && probed.supported !== false ? probed.reason : "",
          items: taskContext().poll ? probed.items : cur?.id === id ? cur.backgroundTaskItems : null,
          summary: cur?.id === id ? cur.backgroundTasks : "",
        };
      },
      openTask: task => sessionTools?.openTask(task),
      openTaskRecords: () => sessionTools?.openTaskRecords(),
      disposeTasks: () => taskList.dispose(),
      observeTaskEvent: taskList.observe,
      getContext: () => {
        const id = mainThreadId(),
          cur = mainThread(),
          isCreating = mainCreating();
        // 关联会话（含侧边与只读子智能体）整页覆盖期间，底层主会话菜单始终绑定原父会话身份，
        // 不因切入子会话而改用子会话 ID 重建或清空原菜单列表（UI-007）。
        const parentThreadId = relatedSessionView ? relatedSessionView.openedFromThreadId || relatedSessionView.parentThreadId : null;
        const effectiveThreadId = !isCreating ? parentThreadId || id : null;
        const subagentsAwaitingThread = Boolean(
          !isCreating && effectiveThreadId && !relatedSessionView && (isClaude() || isAntigravity()) && cur?.id !== effectiveThreadId,
        );
        return {
          deviceId: session?.device.id,
          cacheScope: privateInputScope(session),
          taskRecordsAvailable: cur?.viewKind !== "subagent" && cur?.ephemeral !== true,
          threadId: effectiveThreadId,
          readOnly: threadReadOnly(),
          connected: getConnected(),
          subagentsEnabled: subagentsEnabled(effectiveThreadId),
          subagentsPending: subagentsAwaitingThread && getConnected() && !mainPane.state.threadReadFailed,
          sideThreadsEnabled: sideThreadsEnabled(effectiveThreadId),
          sideThreadView: relatedSessionView?.kind === "side",
          // Claude 和 Codex 的关联列表均由服务读取，菜单打开时沿用每秒只读核对。
          relatedScope: JSON.stringify([session?.device.id, getNativeConnectionVersion()]),
          createPending: [...relatedThreadOperations.values()].some(
            record => ownsRelatedOperation(record) && record.parentThreadId === effectiveThreadId && record.action === "createSideThread",
          ),
        };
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
        // 传入当前主/父会话 ID，使 Android 内置浏览器地址栏可直接打开 temp/permission-menu-preview.html 等工作区相对路径。
        const parentThreadId = relatedSessionView ? relatedSessionView.openedFromThreadId || relatedSessionView.parentThreadId : null;
        const threadId = !mainCreating() ? parentThreadId || mainThreadId() || "" : "";
        return openAndroidBrowser("", { threadId });
      },
      openFiles: () => sessionTools?.open("files"),
      openSubagent: item => openRelatedThread(item, "subagent"),
      openSubagents: () => sessionTools?.openSubagents(),
      createSideThread: () => runRelatedOperation("createSideThread"),
      openSideThread: item => openRelatedThread(item, "side"),
      renameSideThread: item => renameSidebarThread(item),
      closeSideThread: item => runRelatedOperation("closeSideThread", item),
      beforeOpen: () => {
        closePopup();
        closeComposerMenus();
        closeMobileSidebar({ focus: false });
        rememberTransientHistory();
      },
      onError: error => notice(error.message || "无法读取会话菜单", true),
    }),
  );
  restoreRelatedOperations();
  syncRelatedSessionLayout();
  $("#sidebar-view-toggle").onclick = () =>
    void changeSidebar({
      target: "grouping",
      mode: "updated_at",
      grouping: (sidebarFilters.mode ?? getSidebar().preferences.mode) === "project" ? "list" : "project",
    });
  void loadModels().catch(() => {});
}
