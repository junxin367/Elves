import { requestRemote } from "../channels.js";
import { createWorkspaceLocation, mountPreviewControlsScroll, mountSessionFiles } from "../session-files.js";
import { createButton } from "../ui/button.js";
import { icon } from "../ui/icons.js";
import { createSearchInput } from "../ui/input.js";
import { activePopup, cancelPendingPopup, closePopup, pendingPopup } from "../ui/popup.js";
import {
  acquireWorkspaceInertLock,
  cancelMobileScreenExit,
  clearMobileScreenRoutes,
  enterMobileScreen,
  exitMobileScreen,
  hasTopModalOrPopup,
  releaseWorkspaceInertLock,
  restoreMobileScreenFocus,
  stripRelatedReturnToParent,
  trapMobileScreenTabFocus,
} from "../ui/mobile-screen.js";
import { control, detailKey, fileParts, listResponse, missingChangeMessage, node, status } from "./changes-protocol.js";
import { createChangesStore } from "./changes-store.js";
import { createChangesViews } from "./changes-views.js";

// 变更/文件工具页外壳与显式 UI-006 移动端双层页 165ms 退场状态机：
// pageState / detailState: "closed" | "open" | "exiting"
export function mountSessionToolPages({
  workspace,
  trigger,
  getContext,
  beforeOpen,
  beforeOverlayOpen = null,
  onUnauthorized,
  openImagePreview,
  openVideoPreview,
  copyText,
  cache,
  onFileContextMenu,
  onOverlayExitStart = null,
  onOverlayReenter = null,
  onOverlayChange = null,
  embedded = null,
  isAvailable = () => true,
  request: transport = requestRemote,
}) {
  let projectFiles = null;
  let disposed = false,
    activePage = "changes";
  // 显式 UI-006 移动端双层页 165ms 退场状态机：列表页与详情页各自经历 closed -> open -> exiting -> closed。
  let pageState = "closed",
    detailState = "closed";
  const isOpened = () => pageState === "open";
  const isDetailVisible = () => detailState === "open";

  let changesOverlayActive = false,
    filesOverlayActive = false,
    lastOverlayActive = false;
  const emitOverlay = () => {
    if (embedded) return;
    const next = changesOverlayActive || filesOverlayActive;
    if (next === lastOverlayActive) return;
    lastOverlayActive = next;
    onOverlayChange?.(next);
  };

  let returnView = null,
    pageExitHandle = null,
    detailExitHandle = null,
    restoreFocusOnPageExit = true;
  let inertLocked = false,
    backPending = false,
    directDetail = false;
  const lockOwner = Symbol("mobile-changes-view");
  const navigationOwner = Math.random().toString(36).slice(2);
  const historyKey = "elvesTools";
  const pageTitles = { changes: "变更" };

  let store = null;
  let views = null;

  const panel = node("section", "session-tools-screen");
  panel.id = embedded ? `${embedded.id}-changes` : "session-tools-screen";
  panel.hidden = true;
  panel.setAttribute("aria-labelledby", embedded ? `${panel.id}-title` : "session-tools-title");
  panel.setAttribute("tabindex", "-1");
  const heading = node("header", "session-tools-heading");
  const headingCopy = node("div", "session-tools-heading-copy");
  const pageTitle = node("h1", "", "变更");
  pageTitle.id = embedded ? `${panel.id}-title` : "session-tools-title";
  const rootLocation = createWorkspaceLocation("当前会话工作目录");
  const backToConversation = createButton({
    label: "返回",
    ariaLabel: "返回会话",
    variant: "text",
    size: "md",
    className: "session-tools-back",
    onClick: requestBack,
  });
  // 用户要求第一阶段补充手动刷新；两页只增加同一个刷新动作，不增加审阅或 Git 写操作。
  const refreshListButton = control("", "刷新变更", () => store.scheduleLive(0, true, true), "icon-button session-tools-refresh");
  refreshListButton.append(icon("retry"));
  headingCopy.append(pageTitle, rootLocation.element);
  heading.append(headingCopy, refreshListButton, backToConversation);
  const pageBodies = new Map();
  for (const [name, label] of [["changes", "变更"]]) {
    const body = node("section", `session-tools-page session-tools-${name}`);
    body.id = embedded ? `${embedded.id}-${name}-body` : `session-tools-${name}`;
    body.setAttribute("aria-label", label);
    body.hidden = name !== activePage;
    pageBodies.set(name, body);
  }
  panel.append(heading, ...pageBodies.values());

  const detailPanel = node("section", "session-tools-screen session-tools-file-screen");
  detailPanel.id = embedded ? `${embedded.id}-detail` : "session-tools-file-screen";
  detailPanel.hidden = true;
  detailPanel.inert = true;
  detailPanel.setAttribute("aria-labelledby", embedded ? `${detailPanel.id}-title` : "session-tools-file-title");
  const detailHeading = node("header", "session-tools-heading");
  const detailHeadingCopy = node("div", "session-tools-heading-copy");
  const detailTitle = node("h1");
  detailTitle.id = embedded ? `${detailPanel.id}-title` : "session-tools-file-title";
  const detailLocation = createWorkspaceLocation();
  detailHeadingCopy.append(detailTitle, detailLocation.element);
  const backToFiles = createButton({
    label: "返回",
    ariaLabel: "返回变更列表",
    variant: "text",
    size: "md",
    className: "session-tools-back",
    onClick: requestBack,
  });
  const refreshDetailButton = control("", "刷新当前差异", () => store.scheduleLive(0, true, true), "icon-button session-tools-refresh");
  refreshDetailButton.append(icon("retry"));
  detailHeading.append(detailHeadingCopy, refreshDetailButton, backToFiles);
  const detail = node("div", "session-tools-detail");
  detail.setAttribute("aria-label", "文件差异");
  const detailControls = node("div", "session-tools-detail-controls");
  detailControls.hidden = true;
  const diffStats = node("span", "session-tools-diff-stats");
  const wrapButton = control("自动换行", "切换差异自动换行", () => views.toggleWrapDiff(), "text-button");
  wrapButton.setAttribute("aria-pressed", "false");
  const wrapButtonSkel = node("span", "ui-skel");
  if (wrapButtonSkel.style) {
    wrapButtonSkel.style.width = "52px";
    wrapButtonSkel.style.height = "13px";
  }
  wrapButtonSkel.setAttribute("aria-hidden", "true");
  wrapButtonSkel.hidden = true;
  detailControls.append(diffStats, wrapButton, wrapButtonSkel);
  const detailNotice = node("p", "session-tools-status session-tools-cache-note");
  detailNotice.setAttribute("role", "status");
  detailNotice.hidden = true;
  detailPanel.append(detailHeading, detailControls, detailNotice, detail);
  const detailControlsScroll = mountPreviewControlsScroll({
    body: detail,
    controls: detailControls,
    isActive: () => !disposed && isDetailVisible() && !detailPanel.inert,
  });
  workspace.append(panel, detailPanel);

  const changesPage = pageBodies.get("changes");
  const changesStatus = node("p", "session-tools-status");
  changesStatus.setAttribute("role", "status");
  const fileSearchControl = createSearchInput({
    size: "md",
    placeholder: "搜索当前变更文件",
    ariaLabel: "搜索当前变更文件",
    clearLabel: "清除变更文件搜索",
    className: "session-tools-file-search-control",
    inputClassName: "session-tools-file-search",
  });
  const fileSearch = fileSearchControl.input;
  const fileList = node("div", "session-tools-file-list");
  changesPage.append(fileSearchControl.wrap, changesStatus, fileList);

  const resetBackPending = () => {
    backPending = false;
    backToConversation.disabled = false;
    backToFiles.disabled = false;
  };

  store = createChangesStore({
    workspace,
    getContext,
    onUnauthorized,
    cache,
    embedded,
    isAvailable,
    transport,
    dom: {
      changesStatus,
      fileList,
      detail,
      fileSearch,
      refreshListButton,
      refreshDetailButton,
      rootLocation,
    },
    hooks: {
      isDisposed: () => disposed,
      isOpened,
      isDetailVisible,
      getWrapDiff: () => views.getWrapDiff(),
      closeImagePreview: () => views.closeImagePreview(),
      clearDetailControls: () => views.clearDetailControls(),
      setDetailNotice: (message, failed = false) => views.setDetailNotice(message, failed),
      saveDetailScroll: () => views.saveDetailScroll(),
      renderFiles: (p, restoreScroll = false) => views.renderFiles(p, restoreScroll),
      attachList: p => views.attachList(p),
      paintDetail: (record, file) => views.paintDetail(record, file),
      loadDetail: (file, options) => views.loadDetail(file, options),
      clearFileTriggers: () => views.clearFileTriggers(),
    },
  });

  views = createChangesViews({
    getContext,
    openImagePreview,
    onFileContextMenu,
    embedded,
    navigationOwner,
    store,
    dom: {
      changesStatus,
      fileSearch,
      fileSearchControl,
      fileList,
      rootLocation,
      detail,
      detailTitle,
      detailLocation,
      detailControls,
      diffStats,
      wrapButton,
      wrapButtonSkel,
      detailNotice,
      detailControlsScroll,
    },
    hooks: {
      isDisposed: () => disposed,
      isOpened,
      isDetailVisible,
      showDetail: options => showDetail(options),
    },
  });

  const onSearchInput = () => views.searchFiles();
  const onFileListScroll = () => views.saveListScroll();
  fileSearch.addEventListener("input", onSearchInput);
  fileList.addEventListener("scroll", onFileListScroll, { passive: true });

  function updateContext({ preserveExit = false } = {}) {
    if (disposed) return;
    const nextOnline = getContext()?.connected !== false;
    store.setConnection(nextOnline);
    projectFiles?.updateContext();
    const value = store.currentContext(),
      identity = store.targetIdentity(value);
    const key = JSON.stringify([value.deviceId, value.cacheScope, identity]);
    const prevContextKey = store.state.contextKey;
    if (key === prevContextKey) return;
    store.stopLive();
    views.closeImagePreview();
    views.clearActiveLongPresses();
    store.resetWatchState();
    store.saveCurrentView(true);
    if (
      !preserveExit &&
      !embedded &&
      prevContextKey &&
      (pageState !== "closed" || pageExitHandle?.active || !panel.hidden || !detailPanel.hidden)
    ) {
      // 移动端切会话或退回欢迎页时同步收起变更页，防止旧变更页滞留遮挡并维持 inert/covered。
      hideChangesImmediate({ restoreFocus: false });
    } else if (isDetailVisible()) {
      hideDetail({ focus: false });
    }
    const nextProject = store.switchContext(value, identity, key);
    detail.replaceChildren();
    views.clearDetailControls();
    views.setDetailNotice("");
    if (nextProject) views.attachList(nextProject);
    else {
      fileSearch.value = "";
      fileSearchControl.sync();
      fileList.replaceChildren();
      store.state.displayedProject = null;
      store.state.changesLoaded = false;
      rootLocation.set("当前会话工作目录");
      status(changesStatus, store.unavailableChanges());
    }
    store.trimMemory();
    if (isOpened() && store.state.project) store.scheduleLive(0, true);
  }

  function restoreInert() {
    if (!inertLocked) return;
    inertLocked = false;
    releaseWorkspaceInertLock(lockOwner);
  }

  function suspendConversation() {
    if (embedded) return;
    inertLocked = true;
    acquireWorkspaceInertLock(workspace, lockOwner, { exclude: [panel, detailPanel] });
  }

  function clearCurrentToolRoute() {
    if (embedded || history.state?.[historyKey]?.owner !== navigationOwner) return;
    const state = stripRelatedReturnToParent({ ...history.state });
    delete state[historyKey];
    try {
      history.replaceState(state, "", location.href);
    } catch {}
  }

  function hideChangesImmediate({ restoreFocus = false } = {}) {
    if (
      pageState === "closed" &&
      detailState === "closed" &&
      !pageExitHandle?.active &&
      !detailExitHandle?.active &&
      !returnView &&
      panel.hidden &&
      detailPanel.hidden &&
      !inertLocked &&
      !changesOverlayActive
    )
      return;
    restoreFocusOnPageExit = restoreFocus;
    if (pageState === "open") {
      hidePage({ animate: false });
      finishPageExit();
    } else if (pageState === "exiting" || detailState === "exiting" || pageExitHandle?.active || detailExitHandle?.active) {
      detailExitHandle?.flush?.();
      pageExitHandle?.flush?.();
      finishPageExit();
    } else {
      finishPageExit();
    }
  }

  function recordRoute(route, file = null) {
    if (embedded) return;
    // 剔除其他互斥全屏工具路由键，防止单条历史记录同时携带多个工具键在 popstate 中互相触发。
    const state = clearMobileScreenRoutes(history.state);
    state[historyKey] = {
      owner: navigationOwner,
      route,
      page: activePage,
      context: store.state.contextKey,
      ...(file ? { path: file.path, section: file.section, repository: file.repository || "" } : {}),
    };
    history.pushState(state, "", location.href);
  }

  function openPage(name, options = {}) {
    if (disposed || !pageTitles[name]) return;
    updateContext();
    beforeOpen?.();
    showPage(name, options);
  }

  function showPage(name, { recordHistory = true, refresh = true } = {}) {
    if (disposed || !pageTitles[name]) return;
    // 打开移动端变更页前先静默冲刷后台任务、子智能体与文件页及其在途退场动画，防止残留层遮挡与延迟抢焦。
    if (!embedded) {
      beforeOverlayOpen?.();
      projectFiles?.close?.({ restoreFocus: false });
    }
    restoreFocusOnPageExit = true;
    const wasOpened = pageState === "open";
    const enteringChanges = name === "changes" && (!wasOpened || activePage !== "changes");
    if (!wasOpened) {
      if (!returnView) {
        const messages = workspace.querySelector("#messages");
        returnView = { messages, scrollTop: messages?.scrollTop || 0, context: store.state.contextKey };
      } else {
        // 165ms 退场期内取消退场并从过期跨项目覆写切回主会话重进时，对齐 returnView.context 以保留主会话滚动恢复。
        returnView.context = store.state.contextKey;
      }
    }
    pageExitHandle?.cancel?.();
    pageExitHandle = null;
    if (detailState !== "open" && (detailState === "exiting" || detailExitHandle)) {
      // 165ms 退场期内取消重进列表页时同步终止残留详情页退场并隐藏，避免旧详情残影或滞后 finishDetailExit 回调。
      detailExitHandle?.cancel?.();
      detailExitHandle = null;
      detailState = "closed";
      detailPanel.hidden = true;
    }
    resetBackPending();
    directDetail = false;
    pageState = "open";
    activePage = name;
    if (detailState === "open") hideDetail({ focus: false });
    pageTitle.textContent = pageTitles[name];
    rootLocation.element.hidden = name !== "changes";
    for (const [key, body] of pageBodies) body.hidden = key !== name;
    suspendConversation();
    changesOverlayActive = true;
    emitOverlay();
    enterMobileScreen(panel, { animate: !embedded && !wasOpened });
    if (recordHistory) recordRoute(name);
    updateContext();
    if (refresh && name === "changes" && store.changeTarget() && (embedded || enteringChanges || !store.state.changesLoaded))
      store.scheduleLive(0, true);
    if (!embedded) backToConversation.focus({ preventScroll: true });
  }

  function finishPageExit() {
    if (disposed || pageState === "open") return;
    if (
      pageState === "closed" &&
      detailState === "closed" &&
      !pageExitHandle &&
      !detailExitHandle &&
      !returnView &&
      panel.hidden &&
      detailPanel.hidden &&
      !inertLocked &&
      !changesOverlayActive
    )
      return;
    const returning = !!returnView;
    pageExitHandle?.cancel?.();
    pageExitHandle = null;
    detailExitHandle?.cancel?.();
    detailExitHandle = null;
    pageState = "closed";
    detailState = "closed";
    panel.hidden = true;
    detailPanel.hidden = true;
    restoreInert();
    changesOverlayActive = false;
    emitOverlay();
    if (returnView?.context === store.state.contextKey && returnView.messages?.isConnected)
      returnView.messages.scrollTop = returnView.scrollTop;
    returnView = null;
    const shouldFocus = restoreFocusOnPageExit;
    restoreFocusOnPageExit = true;
    directDetail = false;
    resetBackPending();
    if (!embedded && returning && shouldFocus && isAvailable()) restoreMobileScreenFocus(trigger, workspace);
  }

  function closeOwnedChangePopup() {
    const isOwned = trigger => !!trigger && (panel?.contains?.(trigger) === true || detailPanel?.contains?.(trigger) === true);
    const pendingTrigger = typeof pendingPopup !== "undefined" ? pendingPopup?.trigger : null;
    const pendingOwned = isOwned(pendingTrigger);
    if (pendingOwned) cancelPendingPopup();
    if (typeof activePopup !== "undefined" && isOwned(activePopup?.trigger)) {
      closePopup(false, pendingOwned || !pendingTrigger ? undefined : { exceptTrigger: pendingTrigger });
    }
  }

  function hidePage({ animate = !embedded } = {}) {
    if (disposed || pageState !== "open") return;
    closeOwnedChangePopup();
    store.saveCurrentView(true);
    pageState = "exiting";
    // 回归防护（StructFix-3）：逻辑关闭事件须在 abort() 与 exitMobileScreen() 之前同步触发，
    // 保证外层先于 AbortError 微任务递增打开代次，不与 165ms 视觉退场结束回调耦合。
    if (!embedded) onOverlayExitStart?.();
    store.stopLive();
    views.clearActiveLongPresses();
    if (detailState === "open") hideDetail({ focus: false, animate });
    store.abortChangesAndDetail();
    pageExitHandle?.cancel?.();
    pageExitHandle = exitMobileScreen(panel, {
      animate: !embedded && animate,
      remove: false,
      onFinish: () => {
        pageExitHandle = null;
        finishPageExit();
      },
    });
  }

  function showDetail({ recordHistory = true } = {}) {
    const wasVisible = detailState === "open";
    closeOwnedChangePopup();
    views.clearActiveLongPresses();
    resetBackPending();
    detailExitHandle?.cancel?.();
    detailExitHandle = null;
    detailState = "open";
    panel.inert = true;
    if (embedded) panel.hidden = true;
    if (!wasVisible) detail.scrollTop = store.state.detailRecord?.scrollTop || 0;
    enterMobileScreen(detailPanel, { animate: !embedded && !wasVisible });
    if (recordHistory && !wasVisible) recordRoute("detail", store.state.selectedFile);
    if (!embedded) backToFiles.focus({ preventScroll: true });
  }

  function finishDetailExit(focus) {
    if (disposed || detailState === "open") return;
    detailExitHandle?.cancel?.();
    detailExitHandle = null;
    detailState = "closed";
    detailPanel.hidden = true;
    panel.inert = pageState !== "open";
    if (embedded) panel.hidden = pageState !== "open";
    if (focus && pageState === "open" && !embedded && !panel.contains?.(document.activeElement)) {
      const selected = store.state.selectedFile && views.getFileTrigger(detailKey(store.state.selectedFile));
      (selected || backToConversation).focus({ preventScroll: true });
    }
  }

  function hideDetail({ focus = true, animate = !embedded } = {}) {
    if (disposed || detailState !== "open") return;
    store.saveCurrentView();
    detailState = "exiting";
    store.abortDetailRequest();
    views.closeImagePreview();
    // 变更详情 165ms 退场期间同步解除下层列表 panel.inert 并迁回焦点，防止期间按 Tab 逃逸出全屏页。
    if (pageState === "open") {
      panel.inert = false;
      if (embedded) panel.hidden = false;
      if (focus && !embedded) {
        const selected = store.state.selectedFile && views.getFileTrigger(detailKey(store.state.selectedFile));
        (selected || backToConversation).focus({ preventScroll: true });
      }
    }
    detailExitHandle?.cancel?.();
    detailExitHandle = exitMobileScreen(detailPanel, {
      animate: !embedded && animate,
      remove: false,
      onFinish: () => {
        detailExitHandle = null;
        finishDetailExit(focus);
      },
    });
  }

  function requestBack() {
    if (disposed || pageState !== "open" || backPending) return;
    if (embedded) {
      embedded.onClose();
      return;
    }
    const ownsEntry = history.state?.[historyKey]?.owner === navigationOwner;
    if (ownsEntry) {
      // 同步防重入锁：异步 popstate 未到达前阻止快速连点返回/连按 Esc 多次 history.back() 穿透主会话。
      backPending = true;
      backToFiles.disabled = true;
      backToConversation.disabled = true;
    }
    if (detailState === "open" && !directDetail) hideDetail();
    else hidePage();
    if (ownsEntry) {
      try {
        history.back();
      } catch {
        resetBackPending();
      }
    }
  }

  function handlePopState(event) {
    if (disposed || embedded || !isAvailable()) return;
    resetBackPending();
    const route = event.state?.[historyKey];
    if (route?.owner !== navigationOwner) {
      if (pageState === "open") hidePage();
      return;
    }
    const validRoute = route.route === "detail" || Boolean(pageTitles[route.route]);
    if (pageState !== "open" && validRoute && typeof onOverlayReenter === "function") {
      const reenterState = onOverlayReenter(base => route.context === store.contextKeyFor(base));
      if (reenterState === "rejected") return;
      if (reenterState === "cleared") {
        // 165ms 退场尚未完成时经 popstate 重进主会话路由：静默把内部上下文与文件页切回主会话，
        // 保留在途 pageExitHandle 交由下方 showPage 执行 cancel()，避免 updateContext 内 hideChangesImmediate 强刷 flush() 与假退场抖动。
        updateContext({ preserveExit: true });
      }
    }
    if (route.context !== store.state.contextKey) {
      if (pageState === "open") hidePage();
      return;
    }
    beforeOpen?.();
    if (route.route === "detail") {
      if (pageState !== "open") showPage(route.page, { recordHistory: false });
      const file = store.state.files.find(entry => detailKey(entry) === detailKey(route));
      directDetail = Boolean(file && route.direct === true);
      if (file && (detailState !== "open" || store.state.selectedFile !== file)) void views.loadDetail(file, { recordHistory: false });
    } else if (pageTitles[route.route]) {
      directDetail = false;
      if (detailState === "open") hideDetail();
      if (pageState !== "open" || activePage !== route.route) showPage(route.route, { recordHistory: false });
    }
  }

  function handleNativeBack(event) {
    if (disposed || embedded || !isAvailable() || pageState !== "open" || backPending || event.defaultPrevented) return;
    const imageDialog = document.querySelector("#image-preview-dialog[open]");
    if (imageDialog) {
      event.preventDefault();
      imageDialog.close();
      return;
    }
    if (hasTopModalOrPopup()) return;
    event.preventDefault();
    requestBack();
  }

  function handleKey(event) {
    if (pageState !== "open" || disposed || embedded || !isAvailable() || backPending || document.querySelector("dialog[open]")) return;
    if (event.key === "Escape") {
      if (typeof activePopup !== "undefined" && activePopup) return;
      // OPT-011：划词浮动条、移动端选区条或活跃引用预览浮层打开时，礼让全局 Esc 仲裁先关闭浮层，不直接退出变更全屏页（均排除 120ms .is-closing 淡出态防吞键）。
      if (
        document.querySelector(
          ".quote-preview-popover:not(.is-closing), .quote-selection-toolbar:not([hidden]):not(.is-closing), .quote-mobile-bar:not([hidden])",
        )
      )
        return;
      if (cancelPendingPopup()) {
        event.preventDefault();
        event.stopImmediatePropagation();
        return;
      }
      event.preventDefault();
      event.stopImmediatePropagation();
      requestBack();
    } else if (event.key === "Tab") {
      if ((typeof activePopup !== "undefined" && activePopup) || hasTopModalOrPopup()) return;
      trapMobileScreenTabFocus(detailState === "open" ? detailPanel : panel, event);
    }
  }

  document.addEventListener("keydown", handleKey, true);
  window.addEventListener("popstate", handlePopState, true);
  window.addEventListener("elves-native-back", handleNativeBack);
  document.addEventListener("visibilitychange", store.visibilityChanged);
  document.addEventListener("selectionchange", store.selectionChanged);
  window.addEventListener("focus", store.resumeLive);
  window.addEventListener("pageshow", store.resumeLive);
  window.addEventListener("pagehide", store.pageHidden);
  window.addEventListener("offline", store.networkOffline);
  window.addEventListener("online", store.resumeLive);

  // 主导航隐藏整个工作区时也暂停；返回仍复用原标签，只补读当前可见页。
  let ancestorVisible = !workspace.closest?.("[hidden],[inert]");
  const visibilityObserver =
    typeof MutationObserver === "function"
      ? new MutationObserver(() => {
          const next = !workspace.closest?.("[hidden],[inert]");
          if (next === ancestorVisible) return;
          ancestorVisible = next;
          if (next) store.scheduleLive(0, true);
          else store.stopLive();
        })
      : null;
  for (let parent = workspace; parent; parent = parent.parentElement)
    visibilityObserver?.observe(parent, { attributes: true, attributeFilter: ["hidden", "inert"] });

  if (!embedded)
    projectFiles = mountSessionFiles({
      workspace,
      trigger,
      getContext,
      beforeOpen,
      beforeShow: () => {
        beforeOverlayOpen?.();
        hideChangesImmediate({ restoreFocus: false });
      },
      onUnauthorized,
      openImagePreview,
      openVideoPreview,
      copyText,
      request: transport,
      isAvailable,
      onFileContextMenu,
      onOverlayChange: active => {
        filesOverlayActive = active === true;
        emitOverlay();
      },
    });
  updateContext();

  return {
    updateContext: () => updateContext(),
    getCachedChanges: (target = null) => store.getCachedChanges(target),
    setVisible(value) {
      if (!store.setVisible(value)) return;
      if (!value) {
        closeOwnedChangePopup();
        views.closeImagePreview();
        views.clearActiveLongPresses();
      }
    },
    setConnection: value => store.setConnection(value),
    workspaceChanged: id => store.workspaceChanged(id),
    open: name => {
      if (name === "files") {
        // 打开移动端文件页前先静默冲刷变更页及其退场定时器，防止备份脏 inert=true 或延迟回调解锁主会话与抢焦。
        if (!embedded) hideChangesImmediate({ restoreFocus: false });
        return projectFiles?.open();
      }
      return openPage(name);
    },
    openFile: (path, line) => {
      if (!embedded) hideChangesImmediate({ restoreFocus: false });
      return projectFiles?.openFile(path, line);
    },
    async openChange(file, snapshot) {
      showPage("changes", { recordHistory: false, refresh: false });
      if (!embedded) directDetail = true;
      store.state.selectedFile = file;
      const targetKey = detailKey(file);
      const targetEpoch = store.state.detailEpoch;
      const openToken = {
        project: store.state.project,
        key: targetKey,
        path: file.path,
        repository: file.repository || "",
        epoch: targetEpoch,
      };
      detailTitle.textContent = fileParts(file).name;
      showDetail({ recordHistory: false });
      if (!store.state.detailRecord) {
        if (store.state.project) views.showDetailSkeleton();
        else views.setDetailNotice(store.unavailableChanges(), true);
      }
      try {
        // 将 openingChange 赋值放在 try 首行，确保任何异常路径均由 finally 清理，杜绝脏引用残留。
        store.state.openingChange = openToken;
        const list = listResponse(snapshot);
        if (list && store.state.project) store.acceptList(store.state.project, list);
        else await store.refreshChanges({ fresh: true });
      } finally {
        if (store.state.openingChange === openToken) store.state.openingChange = null;
      }
      // 回归防护（W5-4 / P1-6）：acceptList 刷新后会用 listResponse 新构造的对象引用替换 selectedFile，
      // 必须按 detailKey 语义主键比对而非严格引用相等（selectedFile !== file），否则只要文件在列表中就会误判切换并恒返回 false。
      // 异步拉取期间若用户已点返回退出、关闭详情、切到其他差异目标或触发新的详情代次，立即中止且不得写历史；
      // 特别地，当 targetEpoch !== detailEpoch 时表示新请求已接管详情视图，严禁过期请求清空新请求正在展示的加载骨架。
      const sameTarget = Boolean(store.state.selectedFile && detailKey(store.state.selectedFile) === targetKey);
      if (!store.liveActive() || detailState !== "open" || targetEpoch !== store.state.detailEpoch || !sameTarget) {
        if (
          !store.state.detailRecord &&
          (detailState !== "open" || (targetEpoch === store.state.detailEpoch && (sameTarget || !store.state.selectedFile)))
        ) {
          detail.replaceChildren();
          views.clearDetailControls();
        }
        return false;
      }
      const matched =
        store.state.files.find(entry => detailKey(entry) === targetKey) ||
        store.state.files.find(entry => entry.path === file.path && (entry.repository || "") === (file.repository || ""));
      if (matched) {
        if (!embedded) {
          directDetail = true;
          const state = clearMobileScreenRoutes(history.state);
          state[historyKey] = {
            owner: navigationOwner,
            route: "detail",
            page: activePage,
            context: store.state.contextKey,
            direct: true,
            path: matched.path,
            section: matched.section,
            repository: matched.repository || "",
          };
          history.pushState(state, "", location.href);
        }
        await views.loadDetail(matched, { fresh: true, targetLine: file.line || null });
        store.scheduleLive(store.state.liveInterval);
        return true;
      }
      // 变更列表刷新失败或该文件在所有分区均已无差异时，递增代次并彻底清理骨架与工具栏占位，返回 false 供上层降级打开文件。
      ++store.state.detailEpoch;
      store.state.detailRecord = null;
      detail.replaceChildren();
      views.clearDetailControls();
      const message = missingChangeMessage(store.state.project?.list, file);
      views.setDetailNotice(message || "当前范围已无差异。", !!message);
      store.scheduleLive(store.state.liveInterval);
      return false;
    },
    hide() {
      projectFiles?.close();
      clearCurrentToolRoute();
      hideChangesImmediate({ restoreFocus: false });
    },
    close: requestBack,
    dispose() {
      if (disposed) return;
      closeOwnedChangePopup();
      store.stopLive();
      views.dispose();
      visibilityObserver?.disconnect();
      detailControlsScroll.dispose();
      projectFiles?.dispose();
      store.saveCurrentView(true);
      disposed = true;
      pageState = "closed";
      detailState = "closed";
      store.dispose();
      pageExitHandle?.cancel?.();
      pageExitHandle = null;
      detailExitHandle?.cancel?.();
      detailExitHandle = null;
      cancelMobileScreenExit(panel);
      cancelMobileScreenExit(detailPanel);
      restoreInert();
      changesOverlayActive = false;
      filesOverlayActive = false;
      emitOverlay();
      document.removeEventListener("keydown", handleKey, true);
      window.removeEventListener("popstate", handlePopState, true);
      window.removeEventListener("elves-native-back", handleNativeBack);
      document.removeEventListener("visibilitychange", store.visibilityChanged);
      document.removeEventListener("selectionchange", store.selectionChanged);
      window.removeEventListener("focus", store.resumeLive);
      window.removeEventListener("pageshow", store.resumeLive);
      window.removeEventListener("pagehide", store.pageHidden);
      window.removeEventListener("offline", store.networkOffline);
      window.removeEventListener("online", store.resumeLive);
      if (history.state?.[historyKey]?.owner === navigationOwner) {
        const state = { ...history.state };
        delete state[historyKey];
        history.replaceState(state, "", location.href);
      }
      panel.remove();
      detailPanel.remove();
      fileList.replaceChildren();
      detail.replaceChildren();
      diffStats.replaceChildren();
      fileSearch.removeEventListener("input", onSearchInput);
      fileSearchControl.dispose();
      fileList.removeEventListener("scroll", onFileListScroll);
    },
  };
}
