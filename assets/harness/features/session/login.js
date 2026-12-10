// 登录与连接恢复页：访问密钥登录、授权失效处理与初始连接失败的恢复说明；登录状态与登录客户端标识在 connection-state.js。

import { closeActiveMediaPreviews } from "../../attachments.js";
import { clearRemoteChannels } from "../../channels.js";
import { isAndroidContainer, postPlatformMessage } from "../../platform.js";
import { applyButton, createButton } from "../../ui/button.js";
import { confirmAction } from "../../ui/dialog.js";
import { $, button, element } from "../../ui/dom.js";
import { icon, productLogo } from "../../ui/icons.js";
import { createActionInput } from "../../ui/input.js";
import { notice } from "../../ui/notice.js";
import { closePopup } from "../../ui/popup.js";
import { disposeAllConversationPanes, getMainConversationPane } from "../../core/pane-registry.js";
import { SETTINGS_PAGE_PRELOAD_DEPS, mountLazyPage } from "../../core/lazy-page.js";
import { app, setSession, setSidebar } from "../../core/state.js";
import { api } from "../api.js";
import { disposeMainNavigation, isElvesClient } from "../main-navigation.js";
import { setApprovalSignature } from "../approval-state.js";
import { resetNewChatBranch, setCreationProject } from "../composer/creation-state.js";
import { clearPrivateInputs } from "../composer/draft-restore.js";
import {
  attachmentDrafts, drafts, goalDrafts, queueAnchorDrafts, quoteDrafts, scheduledAtDrafts, scheduledMessageDrafts, skillDrafts
} from "../composer/drafts.js";
import { closeQuotePreviewPopover } from "../quotes/render.js";
import { dismissQuoteSelectionOverlays } from "../quotes/toolbar.js";
import { closeContextUsageTip } from "../composer/metrics.js";
import {
  setModelDefaults, setModels, setModelsLoadedAt, setModelsPromise, setSelectedEffort,
  setSelectedModel
} from "../composer/options-state.js";
import { setSelectedScheduledAt } from "../composer/scheduled-state.js";
import {
  setMessageSkillLoadScope, setSelectedSkills, setSkillChoices, setSkillLoadVersion,
  setSkillLoading, setSkillRenderVersion, setSkillScope, skillLoadVersion, skillRenderVersion
} from "../composer/skill-catalog.js";
import { clearAllThreadInlineErrors } from "../conversation/history-state.js";
import { savePending } from "../conversation/pending-store.js";
import { setSuppressAutomaticNewChat } from "../conversation/selection-state.js";
import { setSelectedGoal, stopGoalLiveTimer } from "../goal/state.js";
import { setEditingMessage } from "../messages/message-edit.js";
import { setPendingNotificationOpen } from "../notifications.js";
import { setEditingQueuedMessage } from "../queue/state.js";
import {
  cancelConnectionProbe, connecting, connectionErrorMessage, initialAuthenticationRequired, loginPageCleanup, remoteLoginClientId,
  setAuthenticationRequired, setLoginPageCleanup
} from "./connection-state.js";
import { connect, disconnect, rememberPageInputs } from "./lifecycle.js";
import { openPendingNativeProject } from "./native-projects.js";
import { resetRelatedSessions } from "./related.js";
import {
  announceAppReady, composerScroll, messagesWidthAnchor, sessionMenu, sessionTools, setCloseMobileSidebar,
  setComposerScroll, setMessagesWidthAnchor, setSessionMenu, setSessionTools, setSidebarLayoutCleanup,
  setTaskPlanScroll, setWorkspaceOpenIn, sidebarLayoutCleanup, taskPlanScroll, workspaceOpenIn
} from "../shell-state.js";
import { setSidebarBusy, setSidebarPreferenceScope } from "../sidebar/actions.js";
import {
  cancelSidebarClearableRetry, collapsedSidebarSections, projectVisibleThreadCounts,
  sidebarDeferredReadRefreshIds, sidebarPriorityRefreshSuppressions, sidebarReadRefreshSuppressions
} from "../sidebar/list-state.js";

function createPairHeading(description) {
  const heading = element("header", "pair-heading");
  const brand = element("div", "pair-brand");
  const mark = productLogo();
  // 覆盖安装或连接恢复期间沿用登录页的 40px 标识；先声明宽高，避免样式未生效时按 SVG 原始尺寸撑开页面。
  mark.width = 40;
  mark.height = 40;
  brand.append(mark, element("h1", "", "Elves"));
  heading.append(brand);
  if (description) heading.append(element("p", "pair-description muted", description));
  return heading;
}

export function showLogin() {
  if (isElvesClient()) { void recoverNativeAuthentication(); return; }
  disposeMainNavigation();
  loginPageCleanup?.();
  resetNewChatBranch();
  resetRelatedSessions();
  sessionTools?.dispose({ sync: false }); setSessionTools(null);
  workspaceOpenIn?.dispose(); setWorkspaceOpenIn(null);
  stopGoalLiveTimer();
  closePopup(); closeContextUsageTip();
  if (typeof closeQuotePreviewPopover === "function") closeQuotePreviewPopover({ immediate: true });
  if (typeof dismissQuoteSelectionOverlays === "function") dismissQuoteSelectionOverlays();
  if (typeof closeActiveMediaPreviews === "function") closeActiveMediaPreviews();
  $("#goal-edit-dialog")?.close?.("cancel");
  $("#scheduled-send-dialog")?.close?.("cancel");
  composerScroll?.dispose(); setComposerScroll(null);
  // 登出先清理主面板绑定与选择令牌，再统一遍历 pane-registry 销毁主面板与全部侧边/子智能体面板。
  getMainConversationPane()?.clearBinding?.({ keepVersion: true, resetToken: true });
  disposeAllConversationPanes({ sync: false });
  taskPlanScroll?.dispose(); setTaskPlanScroll(null);
  messagesWidthAnchor?.dispose(); setMessagesWidthAnchor(null);
  sidebarLayoutCleanup?.(); setSidebarLayoutCleanup(null); setCloseMobileSidebar(() => {});
  setEditingMessage(null); setEditingQueuedMessage(null);
  setSession(null);
  setSuppressAutomaticNewChat(false);
  setSidebar(null);
  sidebarReadRefreshSuppressions.clear();
  sidebarReadRefreshSuppressions._tokens?.clear();
  if (typeof sidebarDeferredReadRefreshIds !== "undefined") sidebarDeferredReadRefreshIds.clear();
  if (typeof cancelSidebarClearableRetry === "function") cancelSidebarClearableRetry();
  if (typeof sidebarPriorityRefreshSuppressions !== "undefined") sidebarPriorityRefreshSuppressions.clear();
  if (typeof clearAllThreadInlineErrors === "function") clearAllThreadInlineErrors();
  projectVisibleThreadCounts.clear(); collapsedSidebarSections.clear();
  setApprovalSignature(null);
  drafts.clear(); skillDrafts.clear(); attachmentDrafts.clear(); goalDrafts.clear();
  if (typeof quoteDrafts !== "undefined") quoteDrafts.clear();
  scheduledAtDrafts.clear(); scheduledMessageDrafts.clear();
  if (typeof queueAnchorDrafts !== "undefined") queueAnchorDrafts.clear();
  setSelectedSkills([]); setSelectedGoal(null); setSelectedScheduledAt(null); setSelectedModel(setSelectedEffort(""));
  setModels([]); setModelsPromise(null); setModelsLoadedAt(0); setSkillScope(""); setSkillChoices([]); setSkillLoading(null); setSkillLoadVersion(skillLoadVersion + 1);
  setMessageSkillLoadScope(""); setSkillRenderVersion(skillRenderVersion + 1);
  setModelDefaults({ model: "", reasoningEffort: "" });
  setCreationProject("");
  setSidebarBusy(false);
  setSidebarPreferenceScope(null);
  $("#confirmation-dialog")?.close("cancel");
  app.replaceChildren();
  const page = element("div", "pair-page");
  const panel = element("main", "pair-panel");
  const heading = createPairHeading("输入访问密钥，继续使用你的 Codex 会话。");
  const form = element("form", "pair-form");
  form.noValidate = true;
  const label = element("label", "pair-label", "访问密钥"); label.htmlFor = "access-key";
  const reveal = button("", "显示密钥", () => {
    const start = key.selectionStart, end = key.selectionEnd;
    setKeyVisible(key.type === "password");
    key.focus({ preventScroll: true }); key.setSelectionRange(start, end);
  }, "pair-key-toggle");
  const { wrap: field, input: key } = createActionInput({
    id: "access-key",
    type: "password",
    size: "lg",
    placeholder: "粘贴或输入访问密钥",
    required: true,
    autocomplete: "off",
    minLength: 8,
    spellcheck: false,
    ariaDescribedBy: "pair-key-hint",
    className: "pair-key-field",
    actions: [reveal],
  });
  key.setAttribute("autocapitalize", "off"); key.setAttribute("autocorrect", "off");
  key.setAttribute("enterkeyhint", "go");
  reveal.setAttribute("aria-controls", key.id);
  function setKeyVisible(visible) {
    key.type = visible ? "text" : "password";
    reveal.setAttribute("aria-label", visible ? "隐藏密钥" : "显示密钥");
    reveal.title = visible ? "隐藏密钥" : "显示密钥";
    reveal.replaceChildren(icon(visible ? "eyeOff" : "eye"));
  }
  setKeyVisible(false);
  const invalidKeyMessage = "访问密钥错误，请重试。";
  const loginLockedMessage = "访问密钥连续输错超过3次，登录已锁定。请在本机客户端的远程会话页重新生成并保存密钥后再登录。";
  const hint = element("p", "pair-hint"); hint.id = "pair-key-hint"; hint.hidden = true;
  hint.setAttribute("aria-live", "polite"); hint.setAttribute("aria-atomic", "true");
  const submit = applyButton(element("button", "pair-submit"), {
    variant: "primary",
    size: "lg",
    type: "submit"
  });
  submit.id = "pair-submit";
  const spinner = element("span", "spinner"); spinner.hidden = true; spinner.setAttribute("aria-hidden", "true");
  if (typeof icon === "function") spinner.append(icon("sessionActive"));
  const submitText = element("span", "", "连接");
  submit.append(spinner, submitText);
  const status = element("p", "pair-status muted");
  status.id = "pair-status"; status.setAttribute("role", "status");
  form.append(label, field, hint, submit, status);
  let submitting = false, authenticated = false, loginLocked = false, checkingLoginStatus = true;
  let statusRequest = null, statusTimer = null, lockVersion = 0, disposed = false, pageHidden = false, loginStatusChecked = false;
  let disposeLoginSettings = null;
  function setError(message = "", invalid = false) {
    hint.textContent = message;
    hint.hidden = !message;
    hint.classList.toggle("error-text", !!message); hint.classList.toggle("muted", !message);
    key.setAttribute("aria-invalid", String(invalid));
  }
  function updateForm() {
    form.setAttribute("aria-busy", String(submitting || checkingLoginStatus));
    key.readOnly = submitting; key.disabled = authenticated || loginLocked;
    reveal.disabled = submitting || authenticated || loginLocked || !key.value;
    submit.disabled = submitting || checkingLoginStatus || loginLocked || (!authenticated && !key.value.trim());
    spinner.hidden = !submitting && !checkingLoginStatus;
    if (!submitting) submitText.textContent = loginLocked ? "登录已锁定"
      : checkingLoginStatus ? "正在检查…" : authenticated ? "重新加载会话" : "连接";
  }
  function setLoginLocked(locked) {
    if (loginLocked !== locked) {
      ++lockVersion;
      if (!locked) {
        key.value = "";
        key.placeholder = "粘贴或输入访问密钥";
      }
    }
    loginLocked = locked;
    setError(locked ? loginLockedMessage : "");
    status.textContent = "";
    updateForm();
  }
  function stopLoginStatusRead() {
    clearTimeout(statusTimer); statusTimer = null;
    if (statusRequest) {
      clearTimeout(statusRequest.timeout);
      statusRequest.controller.abort();
      statusRequest = null;
    }
  }
  function scheduleLoginStatusRead() {
    clearTimeout(statusTimer); statusTimer = null;
    if (!disposed && panel.isConnected && loginLocked && !authenticated && !document.hidden && !pageHidden)
      statusTimer = setTimeout(() => void readLoginStatus(), 5000);
  }
  async function readLoginStatus() {
    if (disposed || !panel.isConnected || authenticated || document.hidden || pageHidden || statusRequest) return;
    clearTimeout(statusTimer); statusTimer = null;
    const request = { controller: new AbortController(), version: lockVersion, timeout: null };
    statusRequest = request;
    request.timeout = setTimeout(() => request.controller.abort(), 10000);
    try {
      const result = await api("/api/login-status", undefined, undefined, request.controller.signal);
      if (statusRequest !== request || request.controller.signal.aborted || disposed || !panel.isConnected
          || authenticated || request.version !== lockVersion) return;
      if (typeof result.loginLocked === "boolean") setLoginLocked(result.loginLocked);
    } catch {
      // 旧服务的 404 和网络错误均不改变已知锁定状态。
    } finally {
      clearTimeout(request.timeout);
      if (statusRequest === request) {
        statusRequest = null;
        loginStatusChecked = true;
        checkingLoginStatus = false;
        updateForm();
        scheduleLoginStatusRead();
      }
    }
  }
  function suspendLoginStatusRead() {
    stopLoginStatusRead();
    checkingLoginStatus = false;
    updateForm();
  }
  function handleLoginVisibility() {
    if (document.hidden) suspendLoginStatusRead();
    else if ((!loginStatusChecked || loginLocked) && !pageHidden) void readLoginStatus();
  }
  function handleLoginPageHide() {
    pageHidden = true;
    suspendLoginStatusRead();
  }
  function handleLoginPageShow() {
    pageHidden = false;
    if ((!loginStatusChecked || loginLocked) && !document.hidden) void readLoginStatus();
  }
  setLoginPageCleanup(() => {
    disposed = true;
    disposeLoginSettings?.();
    stopLoginStatusRead();
    document.removeEventListener("visibilitychange", handleLoginVisibility);
    window.removeEventListener("pagehide", handleLoginPageHide);
    window.removeEventListener("pageshow", handleLoginPageShow);
    setLoginPageCleanup(null);
  });
  document.addEventListener("visibilitychange", handleLoginVisibility);
  window.addEventListener("pagehide", handleLoginPageHide);
  window.addEventListener("pageshow", handleLoginPageShow);
  key.addEventListener("input", () => {
    setError(loginLocked ? loginLockedMessage : "");
    status.textContent = "";
    updateForm();
  });
  key.addEventListener("blur", () => { key.value = key.value.trim(); updateForm(); });
  key.addEventListener("paste", event => {
    if (!event.clipboardData || submitting || authenticated || loginLocked) return;
    const value = event.clipboardData.getData("text").trim();
    event.preventDefault();
    if (/[\r\n]/.test(value)) {
      setError(invalidKeyMessage, true); return;
    }
    key.setRangeText(value, key.selectionStart, key.selectionEnd, "end");
    key.dispatchEvent(new Event("input", { bubbles: true }));
  });
  key.addEventListener("keydown", event => {
    if (event.key === "Enter" && (event.isComposing || event.keyCode === 229)) event.preventDefault();
  });
  const hashParameters = new URLSearchParams(location.hash.slice(1));
  if (hashParameters.has("pair") || hashParameters.has("key")) history.replaceState(null, "", location.pathname);
  form.addEventListener("submit", async event => {
    event.preventDefault();
    if (submitting || checkingLoginStatus || loginLocked || disposed) return;
    const value = key.value.trim();
    if (!authenticated && !/^[\x21-\x7e]{8,256}$/.test(value)) {
      setError("访问密钥需为 8–256 个非空格 ASCII 字符。", true);
      key.focus(); return;
    }
    ++lockVersion; stopLoginStatusRead();
    submitting = true; setError(); setKeyVisible(false); updateForm();
    submitText.textContent = authenticated ? "正在打开…" : "连接中…";
    status.textContent = authenticated ? "密钥已验证，正在加载会话…" : "正在验证访问密钥…";
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 20000);
    try {
      if (!authenticated) {
        await api("/api/connect", {
          key: value, clientId: remoteLoginClientId(),
          clientKind: isAndroidContainer() ? "android-app" : "browser"
        }, undefined, controller.signal);
        if (disposed || !panel.isConnected) return;
        stopLoginStatusRead(); checkingLoginStatus = false;
        authenticated = true; key.value = ""; key.placeholder = "密钥已验证"; updateForm();
      }
      submitText.textContent = "正在打开…"; status.textContent = "密钥已验证，正在加载会话…";
      await connect(controller.signal);
    } catch (error) {
      if (!panel.isConnected) return;
      const wasAuthenticated = authenticated;
      if (error.code === 423 && !authenticated) {
        ++lockVersion;
        stopLoginStatusRead(); checkingLoginStatus = false;
        setLoginLocked(true);
        scheduleLoginStatusRead();
      }
      if (error.code === 401) {
        authenticated = false; key.placeholder = "粘贴或输入访问密钥";
      }
      const invalid = !authenticated && [400, 401].includes(error.code);
      const message = loginLocked ? loginLockedMessage
        : controller.signal.aborted ? "连接超时，请检查网络后重试。"
        : error instanceof TypeError ? "无法连接服务，请检查网络和远程访问地址后重试。"
        : wasAuthenticated && error.code === 401 ? "授权未生效，请重新输入访问密钥。"
        : invalid ? invalidKeyMessage
        : error.message || "连接失败，请稍后重试。";
      setError(message, invalid);
      status.textContent = authenticated ? "密钥已验证，可重新加载，无需再次输入。" : "";
    } finally {
      clearTimeout(timeout); submitting = false; updateForm();
      if (panel.isConnected && key.getAttribute("aria-invalid") === "true") {
        key.focus({ preventScroll: true }); key.select();
      }
    }
  });
  const help = element("details", "pair-help");
  const helpTitle = element("summary"); helpTitle.append(document.createTextNode("在哪里获取访问密钥？"), icon("chevron"));
  help.append(helpTitle, element("p", "muted", "访问密钥由Elves 的「远程会话」页面设置，请使用设置时保存的密钥。它不是 OpenAI API Key。"));
  const footer = element("footer", "pair-footer");
  const appearanceButton = createButton({
    label: "设置",
    ariaLabel: "设置",
    variant: "text",
    icon: icon("settings"),
    className: "pair-appearance-button",
    onClick: () => {
      if (disposed || disposeLoginSettings) return;
      // 登录前没有主导航；设置仍作为整页显示，手机端滑入/滑出期间保留原登录页在底层可见，返回时恢复原登录表单，不重新授权。
      const screen = element("main", "appearance-screen appearance-login-screen");
      page.inert = true;
      app.append(screen);
      let enterHideTimer = null;
      let enterHideListener = null;
      const cancelEnterHide = () => {
        if (enterHideTimer !== null) { clearTimeout(enterHideTimer); enterHideTimer = null; }
        if (enterHideListener) {
          screen.removeEventListener?.("animationend", enterHideListener);
          screen.removeEventListener?.("animationcancel", enterHideListener);
          enterHideListener = null;
        }
      };
      const closeLoginSettings = () => {
        if (screen.contains(document.activeElement)) document.activeElement.blur();
        disposeLoginSettings?.();
        page.hidden = page.inert = false;
        appearanceButton.focus({ preventScroll: true });
      };
      // 在动态加载 dialog.js 前即同步写入 settingsMobile，确保首次冷加载时手机端滑入底衬与缓存命中后一致。
      const loginMobile = isAndroidContainer()
        || (typeof globalThis.matchMedia === "function"
          && globalThis.matchMedia("(max-width: 760px), (hover: none) and (pointer: coarse)")?.matches === true);
      screen.dataset.settingsMobile = String(loginMobile);
      const unmount = mountLazyPage(
        screen,
        "settings",
        retry => (retry ? import(`../appearance/dialog.js?retry=${retry}`) : import("../appearance/dialog.js")),
        (mod, target) => mod.mountSettingsPage(target, {
          fromLogin: true,
          onBeforeBack: () => {
            cancelEnterHide();
            page.hidden = false;
            page.inert = true;
          },
          onBack: closeLoginSettings
        }),
        { loadingText: "正在加载设置…", onBack: closeLoginSettings, preloadDeps: SETTINGS_PAGE_PRELOAD_DEPS }
      );
      const reducedMotion = typeof globalThis.matchMedia === "function"
        && globalThis.matchMedia("(prefers-reduced-motion: reduce)")?.matches === true;
      if (screen.dataset.settingsMobile === "true" && !reducedMotion && typeof screen.addEventListener === "function") {
        const finishHide = () => {
          cancelEnterHide();
          if (disposeLoginSettings && screen.dataset.settingsLeaving !== "true") page.hidden = true;
        };
        enterHideListener = event => {
          if (event?.target && event.target !== screen) return;
          if (event?.animationName && event.animationName !== "related-session-enter") return;
          finishHide();
        };
        screen.addEventListener("animationend", enterHideListener);
        screen.addEventListener("animationcancel", enterHideListener);
        enterHideTimer = setTimeout(finishHide, 280);
      } else {
        page.hidden = true;
      }
      disposeLoginSettings = () => { cancelEnterHide(); unmount(); screen.remove(); disposeLoginSettings = null; };
    }
  });
  footer.append(element("small", "muted", "密钥勿外传"), appearanceButton);
  panel.append(heading, form, help, footer); page.append(panel); app.append(page); updateForm();
  if (document.hidden) checkingLoginStatus = false;
  else void readLoginStatus();
  updateForm();
  if (matchMedia("(min-width: 761px) and (hover: hover) and (pointer: fine)").matches) key.focus({ preventScroll: true });
  announceAppReady();
}
let nativeAuthenticationRecovery = null;
function showNativeConnectionRecovery(error = null, working = false) {
  disposeMainNavigation();
  loginPageCleanup?.();
  closePopup();
  if (typeof closeQuotePreviewPopover === "function") closeQuotePreviewPopover({ immediate: true });
  if (typeof dismissQuoteSelectionOverlays === "function") dismissQuoteSelectionOverlays();
  const page = element("div", "pair-page"), panel = element("main", "pair-panel");
  const heading = createPairHeading();
  const message = element("p", `pair-status ${error ? "error-text" : "muted"}`,
    error?.message || "正在恢复本机会话…");
  message.setAttribute("role", error ? "alert" : "status");
  const retry = createButton({
    label: "重试本机连接",
    ariaLabel: "重试本机连接",
    variant: "primary",
    size: "lg",
    className: "pair-submit",
    onClick: () => void recoverNativeAuthentication()
  });
  retry.hidden = working;
  panel.append(heading, message, retry, element("p", "muted", "Elves 独立客户端无需输入访问密钥。"));
  page.append(panel);
  app.replaceChildren(page);
  announceAppReady();
}
function recoverNativeAuthentication() {
  if (nativeAuthenticationRecovery) return nativeAuthenticationRecovery;
  // 本机 401 只恢复本机 Cookie；保留草稿及未知回执，不清理私有输入、不进入远程登录，也不重发操作。
  // 进入恢复页前先彻底卸载已挂载的工作区与同文档侧边面板并清空当前 session，防止脱离 DOM 的面板泄漏并继续轮询/续租。
  rememberPageInputs();
  const previousConnection = connecting;
  disconnect();
  if (typeof resetRelatedSessions === "function") resetRelatedSessions();
  if (typeof disposeAllConversationPanes === "function") disposeAllConversationPanes({ sync: false });
  if (typeof sessionTools !== "undefined") { sessionTools?.dispose({ sync: false }); if (typeof setSessionTools === "function") setSessionTools(null); }
  if (typeof sessionMenu !== "undefined") { sessionMenu?.dispose?.(); if (typeof setSessionMenu === "function") setSessionMenu(null); }
  if (typeof workspaceOpenIn !== "undefined") { workspaceOpenIn?.dispose(); if (typeof setWorkspaceOpenIn === "function") setWorkspaceOpenIn(null); }
  if (typeof stopGoalLiveTimer === "function") stopGoalLiveTimer();
  if (typeof closeContextUsageTip === "function") closeContextUsageTip();
  if (typeof closeQuotePreviewPopover === "function") closeQuotePreviewPopover({ immediate: true });
  if (typeof dismissQuoteSelectionOverlays === "function") dismissQuoteSelectionOverlays();
  if (typeof composerScroll !== "undefined") { composerScroll?.dispose(); if (typeof setComposerScroll === "function") setComposerScroll(null); }
  if (typeof taskPlanScroll !== "undefined") { taskPlanScroll?.dispose(); if (typeof setTaskPlanScroll === "function") setTaskPlanScroll(null); }
  if (typeof messagesWidthAnchor !== "undefined") { messagesWidthAnchor?.dispose(); if (typeof setMessagesWidthAnchor === "function") setMessagesWidthAnchor(null); }
  if (typeof sidebarLayoutCleanup !== "undefined") { sidebarLayoutCleanup?.(); if (typeof setSidebarLayoutCleanup === "function") setSidebarLayoutCleanup(null); }
  if (typeof setCloseMobileSidebar === "function") setCloseMobileSidebar(() => {});
  if (typeof setSession === "function") setSession(null);
  setAuthenticationRequired(false);
  showNativeConnectionRecovery(null, true);
  nativeAuthenticationRecovery = (async () => {
    const bridge = globalThis.__ELVES_CLIENT__;
    if (typeof bridge?.recoverAuthentication !== "function")
      throw new Error("当前客户端尚不支持本机授权恢复，请重新启动或更新 Elves。");
    await bridge.recoverAuthentication();
    await previousConnection?.catch(() => {});
    cancelConnectionProbe();
    await connect();
    await openPendingNativeProject();
  })().catch(error => showNativeConnectionRecovery(error))
    .finally(() => { nativeAuthenticationRecovery = null; });
  return nativeAuthenticationRecovery;
}
export function requireAuthentication() {
  if (isElvesClient()) { void recoverNativeAuthentication(); return; }
  clearRemoteChannels();
  disconnect();
  setPendingNotificationOpen(null);
  setAuthenticationRequired(true);
  if (typeof sessionTools !== "undefined") { sessionTools?.dispose?.({ sync: false }); setSessionTools(null); }
  getMainConversationPane()?.clearBinding?.({ keepVersion: true });
  if (typeof disposeAllConversationPanes === "function") disposeAllConversationPanes({ sync: false });
  setSession(null); setSidebar(null);
  void clearPrivateInputs().catch(() => {});
  postPlatformMessage("auth-required");
  showLogin();
}
export function showConnectionRecovery(error) {
  if (isElvesClient()) { showNativeConnectionRecovery(error); return; }
  showLogin();
  loginPageCleanup?.();
  const page = element("div", "pair-page");
  const panel = element("main", "pair-panel");
  const heading = createPairHeading("当前无法连接远程服务。");
  const message = element("p", "pair-status error-text", connectionErrorMessage(error));
  message.setAttribute("role", "alert");
  const retry = createButton({
    label: "重新连接",
    variant: "primary",
    size: "lg",
    className: "pair-submit"
  });
  const exit = createButton({
    label: "退出",
    variant: "secondary",
    size: "lg",
    className: "pair-exit"
  });
  const status = element("p", "pair-status muted", "设备授权仍保留，恢复连接后会继续打开会话。");
  const controller = new AbortController();
  let exiting = false;
  setLoginPageCleanup(() => {
    controller.abort();
    setLoginPageCleanup(null);
  });
  retry.onclick = async () => {
    if (exiting || !panel.isConnected) return;
    retry.disabled = true;
    retry.textContent = "正在重试…";
    status.textContent = "正在连接远程服务…";
    try {
      await connect(controller.signal);
    } catch (retryError) {
      if (exiting || !panel.isConnected) return;
      if (retryError.code === 401) {
        requireAuthentication();
        return;
      }
      message.textContent = connectionErrorMessage(retryError);
      status.textContent = "设备授权仍保留，恢复连接后会继续打开会话。";
      retry.disabled = false;
      retry.textContent = "重新连接";
    }
  };
  exit.onclick = async () => {
    if (exiting || !await confirmAction("退出", "将清理当前设备的本地草稿并返回连接页面；再次进入需要重新输入访问密钥。", "退出", true)
        || !panel.isConnected || exiting) return;
    exiting = true;
    setAuthenticationRequired(true);
    controller.abort();
    disconnect();
    savePending(null);
    setPendingNotificationOpen(null);
    if (typeof sessionTools !== "undefined") { sessionTools?.dispose?.({ sync: false }); setSessionTools(null); }
    if (typeof disposeAllConversationPanes === "function") disposeAllConversationPanes({ sync: false });
    setSession(null);
    const cleanup = clearPrivateInputs().catch(() => {});
    retry.disabled = true;
    exit.disabled = true;
    exit.textContent = "正在退出…";
    const logoutController = new AbortController();
    const timeout = setTimeout(() => logoutController.abort(), 2000);
    let revoked = false;
    try {
      await api("/api/logout", {}, undefined, logoutController.signal);
      revoked = true;
    } catch {
      // 断网时仍完成本地退出，Android 通过桥清除授权 Cookie。
    } finally { clearTimeout(timeout); }
    await cleanup;
    postPlatformMessage("logged-out");
    showLogin();
    if (!revoked && !isAndroidContainer()) notice("已退出本地会话；设备授权可在电脑端撤销。");
  };
  panel.append(heading, message, retry, exit, status);
  page.append(panel);
  app.replaceChildren(page);
  announceAppReady();
}
export function handleInitialConnectionError(error) {
  if (initialAuthenticationRequired) return;
  if (error.code === 401) {
    requireAuthentication();
    return;
  }
  showConnectionRecovery(error);
}
