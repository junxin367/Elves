// 用户要求远程会话保留在 Elves 本机 Harness 中：主导航固定为会话、定时任务、远程会话；
// 代理设置、会话管理仍由独立代理管理器承载；网页、PWA、Android 仅显示会话。
// 切页保留当前会话、草稿、侧边标签及阅读位置。
import { button, element } from "../ui/dom.js";
import { icon } from "../ui/icons.js";
import { MOTION_ENTER_FALLBACK_MS, waitForMotionEnd } from "../ui/motion.js";
import { closePopup, openPopup, togglePopup } from "../ui/popup.js";
import { recordDiagnostic } from "../diagnostics.js";
import { loadDeferredModule } from "../core/lazy-page.js";
import * as coreState from "../core/state.js";
import { isAndroidContainer } from "../platform.js";
import {
  cancelAllQuestionAutoAdvance,
  closeAllApprovalDeckOverlays,
  restoreAllComposerFocusApprovalDecks,
} from "./approval-deck.js";

export const mainNavigationItems = Object.freeze([
  { id: "conversation", label: "会话", icon: "chat" },
  { id: "scheduled", label: "定时任务", icon: "recent" },
  { id: "remoteAccess", label: "远程会话", icon: "globe" }
]);

export function isElvesClient() {
  return typeof globalThis.__ELVES_CLIENT__?.open === "function";
}

let disposeNavigation = null;
let chooseNavigation = null;
export function showConversationPage(options) { return chooseNavigation ? chooseNavigation("conversation", options) : true; }
export function disposeMainNavigation() {
  disposeNavigation?.();
  disposeNavigation = null;
  chooseNavigation = null;
}

export function mountMainNavigation({ workspace, openSettings, openScheduledTasks, openRemoteAccess, logout, onConversationVisibility }) {
  disposeMainNavigation();
  const shell = element("div", "remote-shell");
  const navigation = element("nav", "main-navigation");
  navigation.setAttribute("aria-label", "主导航");
  const pages = element("div", "main-navigation-pages");
  const settingsArea = element("div", "main-navigation-settings");
  const sidebar = workspace.querySelector("#session-sidebar");
  const footer = element("div", "sidebar-footer mobile-sidebar-footer");
  const footerActions = element("div", "footer-actions");
  let mobileNavigation = false;
  const scheduledPage = element("main", "scheduled-workspace");
  scheduledPage.id = "scheduled-workspace";
  scheduledPage.hidden = true;
  const remoteAccessPage = element("main", "remote-access-workspace");
  remoteAccessPage.id = "remote-access-workspace";
  remoteAccessPage.hidden = true;
  const settingsPage = element("main", "appearance-screen");
  settingsPage.id = "settings-workspace";
  settingsPage.hidden = true;
  let current = "conversation", savedPosition = null;
  const wasWorkspaceHidden = workspace.hidden === true;
  if (wasWorkspaceHidden) {
    workspace.hidden = false;
    workspace.inert = false;
  }
  let settingsFrom = "conversation", disposeSettings = null, disposeScheduled = null, disposeRemoteAccess = null;
  // ARCH-003：主导航挂载时将当前激活视图路由真实同步至 coreStateStore。
  coreState.setActiveRoute?.(current, "main-navigation-init");
  const desktopHost = isElvesClient() && coreState.session?.transport === "desktop";
  const items = mainNavigationItems.filter(item => {
    if (item.id === "conversation") return true;
    if (!desktopHost) return false;
    if (item.id === "remoteAccess") return coreState.session?.capabilities?.desktopRemoteAccess !== false;
    return true;
  });
  const controls = new Map();
  const canChoose = id => id === "conversation" || id === "settings" || items.some(item => item.id === id);
  let leaveGuardEpoch = 0;
  let pendingLeave = null;
  let workspaceHideWait = null;
  let conversationVisibilityNotified = !wasWorkspaceHidden;
  const cancelPendingWorkspaceHide = () => {
    workspaceHideWait?.cancel();
    workspaceHideWait = null;
  };
  const scheduleMobileSettingsWorkspaceHide = () => {
    cancelPendingWorkspaceHide();
    const finish = () => {
      cancelPendingWorkspaceHide();
      if (current === "settings" && settingsPage.dataset.settingsLeaving !== "true") {
        workspace.hidden = true;
      }
    };
    // 与 style.css 中 .appearance-screen[data-settings-mobile=true] 220ms 入场滑入对齐，统一经 ui/motion.js 等待动画结束。
    workspaceHideWait = waitForMotionEnd(settingsPage, {
      type: "animation",
      name: "related-session-enter",
      fallbackMs: typeof MOTION_ENTER_FALLBACK_MS === "number" ? MOTION_ENTER_FALLBACK_MS : 280,
      listenAnimationCancel: true,
      onFinish: finish,
    });
  };
  const performChoose = id => {
    if (current === id || !canChoose(id)) return;
    cancelPendingWorkspaceHide();
    closePopup();
    if (typeof closeAllApprovalDeckOverlays === "function") closeAllApprovalDeckOverlays();
    if (current === "settings") {
      // 数值框失焦时保存有效值；主动切页时先失焦，再卸载设置，不能吞掉最后一次编辑。
      if (settingsPage.contains(document.activeElement)) document.activeElement.blur();
      disposeSettings?.();
      disposeSettings = null;
    }
    if (current === "scheduled") {
      disposeScheduled?.();
      disposeScheduled = null;
    }
    if (current === "remoteAccess") {
      disposeRemoteAccess?.();
      disposeRemoteAccess = null;
    }
    const prevWasConversation = current === "conversation";
    const nextIsConversation = id === "conversation";
    if (prevWasConversation) {
      if (typeof cancelAllQuestionAutoAdvance === "function") cancelAllQuestionAutoAdvance();
      if (typeof restoreAllComposerFocusApprovalDecks === "function") restoreAllComposerFocusApprovalDecks();
      if (typeof onConversationVisibility === "function") {
        // 先趁会话工作区仍可见、scrollTop 尚未被 display:none 清零前广播隐藏事件，
        // 由各主/侧面板统一保存阅读锚点并清零收缩缓冲，避免旧版裸写 #messages.scrollTop 冲掉流式新增或新切会话。
        conversationVisibilityNotified = false;
        onConversationVisibility(false);
        savedPosition = null;
      } else {
        const messages = workspace.querySelector("#messages");
        savedPosition = messages ? { node: messages, top: messages.scrollTop } : null;
      }
    }
    if (id === "settings") settingsFrom = current;
    current = id;
    coreState.setActiveRoute?.(current, "main-navigation");
    for (const [page, control] of controls) {
      control.classList.toggle("selected", page === current);
      if (page === current) control.setAttribute("aria-current", "page");
      else control.removeAttribute("aria-current");
    }
    // 隐藏而不销毁会话 DOM，实时消息和会话操作继续使用原来的实例与授权；显式通知工作区可见性变更。
    // 用户要求（2026-12-09）：手机端进入设置页 220ms 滑入期间保留底层原工作区可见（置 inert 禁交互），避免左侧露出空白区域；
    // 入场动画结束后再隐藏底层工作区。
    const reducedMotion = typeof globalThis.matchMedia === "function"
      && globalThis.matchMedia("(prefers-reduced-motion: reduce)")?.matches === true;
    const keepWorkspaceDuringEnter = mobileNavigation && prevWasConversation && id === "settings"
      && !reducedMotion && typeof settingsPage.addEventListener === "function";
    workspace.hidden = !nextIsConversation;
    if (keepWorkspaceDuringEnter) workspace.hidden = false;
    workspace.inert = !nextIsConversation;
    // 设置、定时任务与远程会话占同一内容列并共享选中状态；只隐藏页面，不用弹窗锁住主导航。
    settingsPage.hidden = current !== "settings";
    scheduledPage.hidden = current !== "scheduled";
    remoteAccessPage.hidden = current !== "remoteAccess";
    const revealWorkspaceForConversation = () => {
      if (typeof onConversationVisibility === "function") {
        if (!conversationVisibilityNotified) {
          conversationVisibilityNotified = true;
          onConversationVisibility(true);
        }
      } else {
        if (savedPosition?.node.isConnected) savedPosition.node.scrollTop = savedPosition.top;
        requestAnimationFrame(() => {
          if (current === "conversation" && savedPosition?.node.isConnected)
            savedPosition.node.scrollTop = savedPosition.top;
        });
      }
    };
    if (nextIsConversation) {
      revealWorkspaceForConversation();
    } else if (current === "settings") {
      disposeSettings = openSettings(settingsPage, {
        onBeforeBack: () => {
          // 手机端退出设置页 165ms 滑出开始时立刻恢复底层原工作区可见（保持 inert 防误触）并复原阅读位置，避免底层空白。
          cancelPendingWorkspaceHide();
          const destination = canChoose(settingsFrom) ? settingsFrom : "conversation";
          if (destination === "conversation" && workspace.hidden) {
            workspace.hidden = false;
            workspace.inert = true;
            revealWorkspaceForConversation();
          }
        },
        onBack: () => {
          const destination = canChoose(settingsFrom) ? settingsFrom : "conversation";
          choose(destination);
          (mobileNavigation ? controls.get("settings") : controls.get(destination))?.focus({ preventScroll: true });
        }
      });
      if (keepWorkspaceDuringEnter) scheduleMobileSettingsWorkspaceHide();
    } else if (current === "scheduled") {
      scheduledPage.setAttribute("aria-label", "定时任务");
      disposeScheduled = openScheduledTasks?.(scheduledPage) || null;
    } else if (current === "remoteAccess") {
      remoteAccessPage.setAttribute("aria-label", "远程会话");
      disposeRemoteAccess = openRemoteAccess?.(remoteAccessPage) || null;
    }
  };
  // 定时任务二级表单页存在未保存改动时，切换左侧主导航先确认再离开；无守卫或同步放行时保持同步切页。
  // 确认框打开期间若收到重复/并发切页请求，复用同一挂起确认并更新待切目标，避免第二次 confirmAction 冲掉当前弹窗。
  const choose = (id, { skipConfirm = false } = {}) => {
    if (current === id) return true;
    if (!canChoose(id)) return false;
    if (!skipConfirm && current === "scheduled" && typeof disposeScheduled?.confirmLeave === "function") {
      if (pendingLeave) {
        pendingLeave.targetId = id;
        return pendingLeave.promise;
      }
      const guard = disposeScheduled.confirmLeave();
      if (guard === false) return false;
      if (guard && typeof guard.then === "function") {
        const epoch = ++leaveGuardEpoch;
        const entry = { targetId: id, promise: null };
        entry.promise = Promise.resolve(guard).then(confirmed => {
          if (pendingLeave === entry) pendingLeave = null;
          if (confirmed && epoch === leaveGuardEpoch && current === "scheduled") {
            performChoose(entry.targetId);
            return true;
          }
          return false;
        });
        pendingLeave = entry;
        return entry.promise;
      }
    }
    pendingLeave = null;
    ++leaveGuardEpoch;
    performChoose(id);
    return true;
  };
  for (const item of items) {
    const control = button("", item.label, () => choose(item.id), "main-navigation-button");
    control.dataset.page = item.id;
    control.setAttribute("aria-controls", item.id === "conversation" ? "session-sidebar"
      : item.id === "scheduled" ? scheduledPage.id : remoteAccessPage.id);
    control.append(icon(item.icon));
    if (item.id === current) {
      control.classList.add("selected");
      control.setAttribute("aria-current", "page");
    }
    controls.set(item.id, control);
    pages.append(control);
  }
  const settings = button("", "设置", () => {
    // 用户要求手机恢复旧版底部两个独立按钮；PC 网页保留菜单，Windows 仍直接打开设置。
    if (isElvesClient() || mobileNavigation) choose("settings");
    else togglePopup(settings);
  }, "main-navigation-button");
  settings.id = "appearance-button";
  settings.dataset.page = "settings";
  controls.set("settings", settings);
  settings.append(icon("settings"));
  if (!isElvesClient()) {
    settings.setAttribute("aria-haspopup", "menu");
    settings.setAttribute("aria-expanded", "false");
    settings.popupDirection = "up";
    settings.popupWidth = 160;
    settings.menuOptions = [
      { label: "设置", icon: "settings", action: () => choose("settings") },
      { label: "退出", icon: "logout", action: logout }
    ];
    settings.onkeydown = event => {
      if (mobileNavigation || !["ArrowDown", "ArrowUp"].includes(event.key)) return;
      event.preventDefault();
      openPopup(settings, { edge: event.key === "ArrowUp" ? "last" : "first" });
    };
  }
  const logoutButton = button("", "退出", logout, "footer-button");
  logoutButton.id = "logout";
  logoutButton.append(icon("logout"), element("span", "", "退出"));
  footerActions.append(logoutButton);
  footer.append(footerActions);
  footer.hidden = true;
  if (!isElvesClient()) sidebar?.append(footer);
  // 用户要求手机网页与 Android 无主导航：760px 沿用会话抽屉断点；粗指针无悬停及 Android 容器兼顾横屏。
  // 只移动同一个设置按钮，保留 appearance-button 的退出锁定与设置入口，不创建重复 ID。
  const mobileMedia = matchMedia("(max-width: 760px), (hover: none) and (pointer: coarse)");
  const syncMobileNavigation = () => {
    const mobile = !isElvesClient() && !!sidebar && (mobileMedia.matches || isAndroidContainer());
    if (mobile !== mobileNavigation) closePopup();
    mobileNavigation = mobile;
    shell.dataset.mobileNavigation = String(mobile);
    settingsPage.dataset.settingsMobile = String(mobile);
    footer.hidden = !mobile;
    settings.className = mobile ? "footer-button" : "main-navigation-button";
    settings.classList.toggle("selected", current === "settings");
    settings.replaceChildren(icon("settings"), ...(mobile ? [element("span", "", "设置")] : []));
    if (mobile || isElvesClient()) {
      settings.removeAttribute("aria-haspopup");
      settings.removeAttribute("aria-expanded");
      settings.setAttribute("aria-controls", settingsPage.id);
    } else {
      settings.removeAttribute("aria-controls");
      settings.setAttribute("aria-haspopup", "menu");
      settings.setAttribute("aria-expanded", "false");
    }
    if (mobile) footerActions.prepend(settings);
    else settingsArea.append(settings);
  };
  mobileMedia.addEventListener("change", syncMobileNavigation);
  syncMobileNavigation();
  // 用户要求（2026-12-07）：仅 PC 独立客户端主工作区（排除独立会话窗口）在左侧主导航「设置」按钮正上方提供无弹窗直触自动更新入口。
  // 按需动态加载 desktop-update.js，网页端、手机端与独立会话窗口不加载此模块。
  const isSessionWindow = typeof document !== "undefined" && document.documentElement?.dataset?.sessionWindow === "true";
  let desktopUpdateDisposed = false;
  let desktopUpdateUnmount = null;
  let desktopUpdateRetryTimer = null;
  let desktopUpdateRetryIndex = 0;
  const desktopUpdateRetryDelays = [3000, 8000];
  let onDesktopUpdateFallback = null;
  const loadDesktopUpdateControl = () => {
    if (desktopUpdateDisposed || desktopUpdateUnmount) return;
    void loadDeferredModule(
      "desktop-update",
      retry => (retry ? import(`./desktop-update.js?retry=${retry}`) : import("./desktop-update.js")),
      { preloadDeps: ["/features/desktop-update.js"] }
    ).then(mod => {
      if (desktopUpdateDisposed || desktopUpdateUnmount) return;
      if (desktopUpdateRetryTimer !== null) {
        clearTimeout(desktopUpdateRetryTimer);
        desktopUpdateRetryTimer = null;
      }
      if (onDesktopUpdateFallback && typeof window !== "undefined") {
        window.removeEventListener("elves:desktop-update", onDesktopUpdateFallback);
        onDesktopUpdateFallback = null;
      }
      desktopUpdateUnmount = mod.mountDesktopUpdateControl({ container: settingsArea, beforeNode: settings });
    }).catch(error => {
      if (desktopUpdateDisposed || desktopUpdateUnmount) return;
      recordDiagnostic("desktop-update.load-failed", { error: error?.message || "load_failed" });
      if (desktopUpdateRetryIndex < desktopUpdateRetryDelays.length && desktopUpdateRetryTimer === null) {
        const delay = desktopUpdateRetryDelays[desktopUpdateRetryIndex++];
        desktopUpdateRetryTimer = setTimeout(() => {
          desktopUpdateRetryTimer = null;
          loadDesktopUpdateControl();
        }, delay);
      }
    });
  };
  if (desktopHost && !isSessionWindow) {
    if (typeof window !== "undefined") {
      onDesktopUpdateFallback = () => loadDesktopUpdateControl();
      window.addEventListener("elves:desktop-update", onDesktopUpdateFallback);
    }
    loadDesktopUpdateControl();
  }
  const disposeDesktopUpdate = () => {
    desktopUpdateDisposed = true;
    if (desktopUpdateRetryTimer !== null) {
      clearTimeout(desktopUpdateRetryTimer);
      desktopUpdateRetryTimer = null;
    }
    if (onDesktopUpdateFallback && typeof window !== "undefined") {
      window.removeEventListener("elves:desktop-update", onDesktopUpdateFallback);
      onDesktopUpdateFallback = null;
    }
    desktopUpdateUnmount?.();
    desktopUpdateUnmount = null;
  };
  chooseNavigation = choose;
  navigation.append(pages, settingsArea);
  workspace.before(shell);
  shell.append(navigation, workspace, scheduledPage, remoteAccessPage, settingsPage);
  // 须在 workspace 搬移进 shell 落位后再通知工作区复显，避免搬移 DOM 导致刚恢复的 scrollTop 再次归零。
  if (wasWorkspaceHidden) onConversationVisibility?.(true);
  disposeNavigation = () => {
    cancelPendingWorkspaceHide();
    pendingLeave = null;
    ++leaveGuardEpoch;
    mobileMedia.removeEventListener("change", syncMobileNavigation);
    disposeDesktopUpdate();
    footer.remove();
    disposeSettings?.();
    disposeScheduled?.();
    disposeRemoteAccess?.();
  };
  return { choose, shell, settingsPage, scheduledPage, remoteAccessPage };
}
