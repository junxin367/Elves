// 关联会话：侧边会话与子代理会话的打开、返回、过期、创建回执及临时历史导航；视图、操作记录与侧边新建等共享状态在 related-state.js。

import { isAndroidContainer } from "../../platform.js";
import { createButton } from "../../ui/button.js";
import { confirmAction } from "../../ui/dialog.js";
import { $, element } from "../../ui/dom.js";
import { icon } from "../../ui/icons.js";
import { MOTION_EXIT_FALLBACK_MS } from "../../ui/motion.js";
import {
  acquireWorkspaceInertLock,
  clearMobileScreenRoutes,
  enterMobileScreen,
  exitMobileScreen,
  hasTopModalOrPopup,
  releaseWorkspaceInertLock,
  trapMobileScreenTabFocus,
} from "../../ui/mobile-screen.js";
import { notice } from "../../ui/notice.js";
import { closePopup } from "../../ui/popup.js";
import {
  closeComposerMenus,
  mutate,
  reloadThread,
  renderMessages,
  renderSidebar,
  retryConnectionRecovery,
  selectThread,
  showWelcome,
  updateComposer,
} from "../../core/actions.js";
import { conversationPaneFromNode, getMainConversationPane, getMainPaneRef, readMainSessionState } from "../../core/pane-registry.js";
import { getConnected, getPageLeaving, session, getSidebar } from "../../core/state.js";
import { readCache, transcriptCache } from "../../core/stores.js";
import { randomId } from "../../core/util.js";
import { api, operationErrorState, receiptResultState } from "../api.js";
import { currentEffort, currentModelId } from "../composer/model-choice.js";
import { permissionWrites } from "../composer/options-state.js";
import { pendingFeedbackReady } from "../composer/send-state.js";
import { removeLiveThreadStore } from "../conversation/live-store.js";
import {
  relatedSelectionVersion,
  setRelatedReturnTranscript,
  setRelatedSelectionVersion,
  setSuppressAutomaticNewChat,
  syncThreadHash,
} from "../conversation/selection-state.js";
import { markVisibleThreadRead } from "../messages/user-content.js";
import {
  antigravityThreadId,
  normalizeRelatedView,
  privateInputScope,
  sideThreadsEnabled,
  subagentsEnabled,
  threadOwnedElsewhere,
  threadReadOnly,
  validRelatedThreadId,
} from "./capabilities.js";
import {
  conversationHistoryPosition,
  persistRelatedOperations,
  relatedBackPending,
  relatedExitTransition,
  relatedHistoryKey,
  relatedNavigationOwner,
  relatedOperationKey,
  relatedOperationStorageKey,
  relatedOperationTimer,
  relatedSessionCheckTimer,
  relatedSessionView,
  relatedThreadOperations,
  relatedThreadViews,
  restoringTransientHistory,
  sessionMenuIsOpen,
  setRelatedBackPending,
  setRelatedExitTransition,
  setRelatedOperationTimer,
  setRelatedSessionCheckTimer,
  setRelatedSessionView,
  setRestoringTransientHistory,
  setSideCreationView,
  setTransientHistoryView,
  sideCreationHistoryKey,
  sideCreationView,
  stopRelatedSessionTimers,
  syncSideThreadUnread,
  threadSideCapabilities,
  threadSubagentCapabilities,
  transientHistoryView,
} from "./related-state.js";
import { syncSideThreadPresence } from "./side-panel.js";
import { discardPersistentThreadDisplay, readScope, threadDisplayKey, threadDisplays } from "./thread-cache.js";
import { syncRelatedModelDisplay } from "./thread-display.js";
import { sessionMenu, sessionTools, setSessionMenu, syncRelatedSidebarLayout } from "../shell-state.js";
import { filterSideThreadSidebar } from "../sidebar/actions.js";
import { applySidebarThreadOwnership, markSidebarThreadReadLocally, sidebarReadRefreshSuppressions } from "../sidebar/list-state.js";

let sideCreationExitHandle = null;

function finishSideCreationExit({ sync = true } = {}) {
  const exiting = sideCreationExitHandle;
  if (!exiting) return;
  sideCreationExitHandle = null;
  if (typeof exiting.flush === "function") {
    exiting.flush();
  } else {
    clearTimeout(exiting.timer);
    exiting.panel?.remove?.();
  }
  if (exiting.lockOwner) releaseWorkspaceInertLock(exiting.lockOwner);
  if (sync) syncRelatedSessionLayout();
}

function rememberRelatedView(id, kind, parentThreadId, name = "", { openedFromThreadId = null, ephemeral } = {}) {
  const known = normalizeRelatedView(relatedThreadViews.get(id), id);
  const value = normalizeRelatedView({
    scope: privateInputScope(session),
    threadId: id,
    parentThreadId: parentThreadId ?? (known?.kind === kind ? known.parentThreadId : null),
    openedFromThreadId,
    kind,
    name,
    ephemeral: ephemeral === true || known?.ephemeral === true ? true : (ephemeral ?? known?.ephemeral),
  });
  if (value) relatedThreadViews.set(id, value);
  if (value?.ephemeral === true && known?.ephemeral !== true) discardPersistentThreadDisplay(id);
  return value;
}
export function relatedViewForThread(id) {
  return (
    normalizeRelatedView(relatedSessionView, id) ||
    normalizeRelatedView(history.state?.[relatedHistoryKey], id) ||
    normalizeRelatedView(relatedThreadViews.get(id), id)
  );
}
export function syncRelatedSessionLayout() {
  syncSideThreadPresence();
  let view = normalizeRelatedView(relatedSessionView, readMainSessionState().selectedId);
  if (
    !view &&
    readMainSessionState().thread?.id === readMainSessionState().selectedId &&
    readMainSessionState().thread.viewKind === "subagent" &&
    typeof readMainSessionState().thread.parentThreadId === "string" &&
    validRelatedThreadId(readMainSessionState().thread.parentThreadId) &&
    readMainSessionState().thread.parentThreadId !== readMainSessionState().selectedId
  ) {
    // 直接打开/重连子代理 URL 时，以后端确认的主会话关系恢复只读布局和返回入口，不依赖旧页面内存。
    view = rememberRelatedView(
      readMainSessionState().selectedId,
      "subagent",
      readMainSessionState().thread.parentThreadId,
      readMainSessionState().thread.agentName || readMainSessionState().thread.title || "",
      { openedFromThreadId: readMainSessionState().thread.parentThreadId, ephemeral: readMainSessionState().thread.ephemeral },
    );
    setRelatedSessionView(view);
  }
  const workspace = $(".workspace");
  workspace?.classList.toggle("related-session-view", !!view);
  workspace?.classList.toggle("related-session-readonly", view?.kind === "subagent");
  if (!view) workspace?.classList.remove("related-session-prepared");
  if (view) workspace?.classList.remove("sidebar-open");
  for (const id of ["open-sidebar", "connection-state"]) {
    const control = $(`#${id}`);
    if (control) control.hidden = !!view;
  }
  const sessionMenuTrigger = $("#open-session-tools");
  if (sessionMenuTrigger) sessionMenuTrigger.hidden = false;
  // 用户要求关联整页、手机新建侧边等待页及文件/变更/后台任务/子智能体列表整页覆盖期间冻结主会话菜单，
  // 返回时直接露出原菜单；退出快照移走前保持下层不可交互。PC 右侧标签不切换主会话视图，因此不会覆盖外层菜单。
  sessionMenu?.setCovered?.(
    !!view ||
      !!relatedExitTransition ||
      Boolean(sideCreationView && !sideCreationView.dock) ||
      Boolean(sideCreationExitHandle) ||
      (typeof sessionTools !== "undefined" && sessionTools?.hasMobileOverlay?.() === true),
  );
  const back = $("#related-session-back");
  if (back) {
    back.hidden = !view;
    back.disabled = relatedBackPending;
    const returnParentId = view?.openedFromThreadId || view?.parentThreadId || "";
    const returnsToSubagentList = Boolean(
      view?.kind === "subagent" &&
        typeof sessionTools !== "undefined" &&
        sessionTools?.hasSuspendedMobileSubagents?.(returnParentId) === true,
    );
    back.setAttribute("aria-label", returnsToSubagentList ? "返回子智能体列表" : "返回主会话");
  }
  // 手机/Android 整页关联子代理保留原顶栏与返回按钮，隐藏只读徽章（PC 右侧只读子代理徽章由同文档 ConversationPane 元信息条渲染）。
  const readonlyBadge = $("#related-session-readonly-badge");
  if (readonlyBadge) readonlyBadge.hidden = true;
  syncRelatedModelDisplay();
  const expired = sideThreadExpired();
  const composer = getMainPaneRef("form");
  const externalWriter = threadOwnedElsewhere();
  // 用户要求其他 Codex 持有时隐藏原编辑器，保留节点与草稿；解除占用后沿用原输入内容。
  if (composer) composer.hidden = view?.kind === "subagent" || expired || externalWriter;
  const ownershipBanner = getMainPaneRef("ownershipBanner");
  if (ownershipBanner) ownershipBanner.hidden = !externalWriter || expired || view?.kind === "subagent";
  const expiredBanner = getMainPaneRef("expiredBanner");
  if (expiredBanner) {
    expiredBanner.hidden = !expired;
    const label = expiredBanner.querySelector?.("strong"),
      description = expiredBanner.querySelector?.("span");
    if (label) label.textContent = readMainSessionState().thread?.sideIdleReleased ? "临时侧边已闲置退订" : "侧边会话已过期";
    if (description)
      description.textContent = readMainSessionState().thread?.sideIdleReleased
        ? "已保留当前消息供查看；临时会话无法恢复执行，请新建侧边会话继续。"
        : "该会话已结束，当前仅可查看已保留的消息。";
  }
  const pendingArea = getMainPaneRef("pendingArea");
  if (pendingArea) pendingArea.hidden = view?.kind === "subagent";
  syncSideThreadUnread();
  sessionMenu?.updateContext();
  syncRelatedSidebarLayout?.();
  if (!view && (typeof relatedExitTransition === "undefined" || !relatedExitTransition) && typeof sessionTools !== "undefined") {
    sessionTools?.onRelatedExitFinished?.();
  }
  sessionMenu?.reposition?.();
  scheduleRelatedSessionCheck();
}
export function finishRelatedSessionExit() {
  const transition = relatedExitTransition;
  if (!transition) return;
  setRelatedExitTransition(null);
  clearTimeout(transition.timer);
  transition.conversation.removeEventListener("animationend", transition.onAnimation);
  transition.conversation.removeEventListener("animationcancel", transition.onAnimation);
  transition.layer.remove();
  // 按工作区当前真实状态计算 inert，避免与新建侧边等待页或主导航切页交叉时回写过期的 wasInert 造成永久锁死。
  transition.workspace.inert = transition.workspace.hidden === true || Boolean(sideCreationView && !sideCreationView.dock);
  setRelatedBackPending(false);
  syncRelatedSessionLayout();
  sessionTools?.onRelatedExitFinished?.();
  transition.resolve();
}
// ARCH-007 样式分层兼容：style.css 已拆分为 @layer + 5 条 @import "./styles/*.css"，
// 浏览器 CSSStyleSheet.prototype.replaceSync() 会静默丢弃所有 @import 规则；
// 深度优先递归展开全部同源 CSSImportRule（保留 layer(name)/匿名 layer、supports 与 media 条件），
// 防止关联会话退场快照 Shadow DOM 丢失 7 层样式、主题变量或 @keyframes related-session-exit 导致动画卡死。
export function collectStyleSheetCssText(sheet, visited = new Set()) {
  if (!sheet || visited.has(sheet)) return "";
  visited.add(sheet);
  let rules;
  try {
    rules = sheet.cssRules;
  } catch {
    return "";
  }
  if (!rules) return "";
  const chunks = [];
  for (const rule of rules) {
    if (!rule) continue;
    const isImportRule =
      (typeof CSSImportRule === "function" && rule instanceof CSSImportRule) ||
      rule.type === 3 ||
      ("styleSheet" in rule && typeof rule.href === "string");
    if (isImportRule) {
      let importedSheet = null;
      try {
        importedSheet = rule.styleSheet || null;
      } catch {
        importedSheet = null;
      }
      if (!importedSheet) continue;
      let importedCss = collectStyleSheetCssText(importedSheet, visited);
      if (!importedCss) continue;
      const layerName =
        typeof rule.layerName === "string"
          ? rule.layerName.trim()
          : rule.layerName === undefined && typeof rule.cssText === "string"
            ? (rule.cssText.match(/\blayer\s*\(\s*([^)]*)\s*\)/i)?.[1]?.trim() ?? null)
            : null;
      if (layerName !== null) {
        importedCss = layerName ? `@layer ${layerName} {\n${importedCss}\n}` : `@layer {\n${importedCss}\n}`;
      }
      const supportsText = typeof rule.supportsText === "string" ? rule.supportsText.trim() : "";
      if (supportsText) {
        importedCss = `@supports (${supportsText}) {\n${importedCss}\n}`;
      }
      const mediaText = typeof rule.media?.mediaText === "string" ? rule.media.mediaText.trim() : "";
      if (mediaText && mediaText.toLowerCase() !== "all") {
        importedCss = `@media ${mediaText} {\n${importedCss}\n}`;
      }
      chunks.push(importedCss);
      continue;
    }
    if (typeof rule.cssText === "string" && rule.cssText) {
      chunks.push(rule.cssText);
    }
  }
  return chunks.join("\n");
}
export function prepareRelatedSessionExit() {
  finishRelatedSessionExit();
  const workspace = $(".workspace"),
    conversation = workspace?.querySelector(".conversation");
  if (!conversation || matchMedia("(prefers-reduced-motion: reduce)").matches) return null;
  if (
    typeof CSSStyleSheet !== "function" ||
    typeof CSSStyleSheet.prototype.replaceSync !== "function" ||
    typeof ShadowRoot !== "function" ||
    !("adoptedStyleSheets" in ShadowRoot.prototype)
  )
    return null;
  let style;
  try {
    const sheet = document.querySelector('link[rel="stylesheet"][href$="/style.css"]')?.sheet;
    if (!sheet) return null;
    const cssText = collectStyleSheetCssText(sheet);
    if (!cssText) return null;
    style = new CSSStyleSheet();
    style.replaceSync(cssText);
  } catch {
    return null;
  }
  const layer = element("div", "related-session-exit-layer");
  layer.inert = true;
  layer.setAttribute("aria-hidden", "true");
  const shadow = layer.attachShadow({ mode: "closed" });
  shadow.adoptedStyleSheets = [style];
  const frame = workspace.cloneNode(false);
  frame.removeAttribute("id");
  frame.classList.add("related-session-prepared");
  Object.assign(frame.dataset, document.documentElement.dataset);
  const snapshot = conversation.cloneNode(true);
  snapshot.style.background = "var(--bg)";
  const computed = getComputedStyle(conversation);
  const transform = computed.transform;
  const opacity = computed.opacity;
  snapshot.style.transform = transform === "none" ? "translate3d(0,0,0) scale(1)" : transform;
  snapshot.style.setProperty("--related-session-exit-from", snapshot.style.transform);
  snapshot.style.setProperty("--related-session-exit-opacity-from", opacity || "1");
  const originals = [conversation, ...conversation.querySelectorAll("*")];
  const copies = [snapshot, ...snapshot.querySelectorAll("*")];
  const scrollPositions = [];
  for (const [index, source] of originals.entries()) {
    if (source.scrollTop || source.scrollLeft) scrollPositions.push([copies[index], source.scrollTop, source.scrollLeft]);
    if (source instanceof HTMLInputElement) {
      copies[index].value = source.value;
      copies[index].checked = source.checked;
    } else if (source instanceof HTMLTextAreaElement || source instanceof HTMLSelectElement) copies[index].value = source.value;
  }
  frame.append(snapshot);
  shadow.append(frame);
  document.body.append(layer);
  for (const [node, top, left] of scrollPositions) {
    node.scrollTop = top;
    node.scrollLeft = left;
  }
  const transition = {
    workspace,
    conversation: snapshot,
    frame,
    layer,
    wasInert: workspace.inert,
    timer: null,
    promise: null,
    resolve: null,
    onAnimation: null,
  };
  transition.promise = new Promise(resolve => {
    transition.resolve = resolve;
  });
  transition.onAnimation = event => {
    if (event.target === snapshot && event.animationName === "related-session-exit") finishRelatedSessionExit();
  };
  setRelatedExitTransition(transition);
  setRelatedBackPending(true);
  syncRelatedSessionLayout();
  workspace.inert = true;
  snapshot.addEventListener("animationend", transition.onAnimation);
  snapshot.addEventListener("animationcancel", transition.onAnimation);
  transition.timer = setTimeout(finishRelatedSessionExit, MOTION_EXIT_FALLBACK_MS);
  return transition;
}
export function animateRelatedSessionExit(transition) {
  if (!transition || relatedExitTransition !== transition) return Promise.resolve();
  clearTimeout(transition.timer);
  transition.frame.classList.add("related-session-exiting");
  transition.timer = setTimeout(finishRelatedSessionExit, MOTION_EXIT_FALLBACK_MS);
  return transition.promise;
}
export function applyRelatedThreadMetadata(value) {
  if (!value || value.id !== readMainSessionState().selectedId) return;
  if (applySidebarThreadOwnership(value)) renderSidebar();
  const previous = normalizeRelatedView(relatedSessionView, value.id);
  const inferred =
    validRelatedThreadId(value.parentThreadId) && value.parentThreadId !== value.id && ["subagent", "side"].includes(value.viewKind)
      ? rememberRelatedView(value.id, value.viewKind, value.parentThreadId, value.agentName || value.title || "", {
          ephemeral: value.ephemeral,
        })
      : null;
  if (inferred) {
    // 原生直接父会话和本次打开来源不同：主会话菜单也会列出孙级子代理。
    const source =
      previous?.kind === inferred.kind ? previous.openedFromThreadId || (previous.returnToParent ? previous.parentThreadId : null) : null;
    // 打开来源只用于返回，不作为原生类型或父关系的证据；完成后退出运行列表也不改变来源。
    setRelatedSessionView({
      ...rememberRelatedView(value.id, inferred.kind, inferred.parentThreadId, inferred.name, {
        openedFromThreadId: source,
        ephemeral: value.ephemeral,
      }),
      ...(source && previous.returnToParent ? { returnToParent: true } : {}),
      ...(source && previous.owner ? { owner: previous.owner } : {}),
    });
  } else if (relatedSessionView?.threadId === value.id) {
    // 历史路由只是恢复提示，真实会话关系以原生返回为准。
    relatedThreadViews.delete(value.id);
    setRelatedSessionView(null);
  }
  if (!inferred && value.ephemeral === true) discardPersistentThreadDisplay(value.id);
  syncRelatedSessionLayout();
  syncThreadHash(value.id);
}
export function rememberTransientHistory() {
  setTransientHistoryView({
    scope: privateInputScope(session),
    threadId: readMainSessionState().selectedId,
    state: history.state,
    url: location.href,
  });
}
export function handleTransientHistoryPop(event) {
  if (restoringTransientHistory) {
    const scope = restoringTransientHistory.scope;
    setRestoringTransientHistory(null);
    if (scope === privateInputScope(session)) event.stopImmediatePropagation();
    return;
  }
  const preview = document.querySelector("#image-preview-dialog[open], #video-preview-dialog[open]");
  // 会话菜单在手机和 PC 均固定展开，不消费浏览器返回；此处仅为媒体预览恢复原历史位置。
  const saved = transientHistoryView;
  if (!preview || !saved || saved.scope !== privateInputScope(session) || saved.threadId !== readMainSessionState().selectedId) return;
  const from = conversationHistoryPosition(saved.state),
    to = conversationHistoryPosition(event.state);
  const depth = state => (state?.elvesTools?.route === "detail" ? 2 : state?.elvesTools ? 1 : 0);
  const direction =
    from !== to ? (from > to ? 1 : -1) : depth(saved.state) !== depth(event.state) ? (depth(saved.state) > depth(event.state) ? 1 : -1) : 0;
  if (!direction) return;
  event.stopImmediatePropagation();
  preview.close();
  // popstate 本身不可取消；恢复原历史位置，让下一次返回再离开当前页面。
  setRestoringTransientHistory({ scope: saved.scope });
  history.go(direction);
}
export function scheduleRelatedSessionCheck() {
  clearTimeout(relatedSessionCheckTimer);
  setRelatedSessionCheckTimer(null);
  const view = normalizeRelatedView(relatedSessionView, readMainSessionState().selectedId);
  if (view && (view.kind === "subagent" ? subagentsEnabled() : sideThreadsEnabled()) && getConnected() && !document.hidden) {
    const id = readMainSessionState().selectedId,
      scope = privateInputScope(session),
      version = readMainSessionState().selectionVersion;
    // 用户要求 Codex 仅保留服务模式；关联会话统一每 2 秒只读补齐，隐藏或离页时停止，不恢复执行。
    setRelatedSessionCheckTimer(
      setTimeout(async () => {
        setRelatedSessionCheckTimer(null);
        if (
          scope !== privateInputScope(session) ||
          readMainSessionState().selectedId !== id ||
          version !== readMainSessionState().selectionVersion ||
          document.hidden ||
          !getConnected() ||
          relatedSessionView?.kind !== view.kind
        )
          return;
        try {
          await reloadThread();
        } catch {}
        if (
          scope === privateInputScope(session) &&
          readMainSessionState().selectedId === id &&
          version === readMainSessionState().selectionVersion
        )
          scheduleRelatedSessionCheck();
      }, 2000),
    );
    return;
  }
}

export function isMissingThreadError(error, id) {
  const code = Number(error?.code);
  if (
    !validRelatedThreadId(id) ||
    [401, 403].includes(code) ||
    (code >= 500 && code !== 503) ||
    (typeof error?.readThreadId === "string" && error.readThreadId !== id) ||
    (typeof error?.readThreadScope === "string" && error.readThreadScope !== privateInputScope(session))
  )
    return false;
  const message = typeof error?.message === "string" ? error.message : "";
  const missing = [...message.matchAll(/(thread not loaded:|unknown thread:|no rollout found for thread id )\s*["']?([A-Za-z0-9_-]+)/gi)];
  const isAntigravityMissing =
    antigravityThreadId(id) &&
    /(?:session not found|trajectory not found|conversation\s+["']?[A-Za-z0-9_-]+["']?\s+not found|会话不存在或已删除|会话已永久删除)/i.test(
      message,
    );
  if (missing.length && !missing.some(match => match[2] === id)) return false;
  if (error?.readThreadId !== id && !missing.some(match => match[2] === id)) return false;
  const view = normalizeRelatedView(relatedSessionView, id),
    side = view?.kind === "side";
  // 用户要求持久侧边重启后可恢复；暂未加载或瞬态读取失败不能套用临时侧边的不可恢复过期态，
  // 但后端明确返回 410 或 Antigravity 中文永久删除/不存在 404 时须收敛回父会话，避免无限 2 秒轮询。
  const isAgyHardMissing404 =
    code === 404 && antigravityThreadId(id) && (message.includes("会话已永久删除") || message.includes("会话不存在或已删除"));
  if (side && (view.ephemeral === false || (readMainSessionState().thread?.id === id && readMainSessionState().thread.ephemeral === false)))
    return code === 410 || isAgyHardMissing404;
  // 原生 -32600 目前经服务层映射为 HTTP 503；仅准确侧边 ID 的缺失原因可作为过期证据。
  if (code === 503) return side && missing.some(match => match[2] === id);
  if (code === 410) return true;
  if (error?.reason === "side_thread_expired") return side;
  if (missing.some(match => !match[1].toLowerCase().startsWith("thread not loaded:"))) return true;
  return (
    side && (missing.some(match => match[2] === id) || (code === 404 && (message.includes("会话已关闭或不存在") || isAntigravityMissing)))
  );
}
export function sideThreadExpired(id = readMainSessionState().selectedId) {
  const view = normalizeRelatedView(relatedSessionView, id) || normalizeRelatedView(relatedThreadViews.get(id), id);
  const current = readMainSessionState().thread?.id === id ? readMainSessionState().thread : null;
  return (
    view?.kind === "side" &&
    view.ephemeral !== false &&
    !(current && current.ephemeral === false) &&
    (view.expired === true || current?.sideThreadExpired === true || current?.sideIdleReleased === true)
  );
}
async function retireExpiredSideThread(id) {
  const current = normalizeRelatedView(relatedSessionView, id);
  if (
    id !== readMainSessionState().selectedId ||
    current?.kind !== "side" ||
    current.ephemeral === false ||
    (readMainSessionState().thread?.id === id && readMainSessionState().thread.ephemeral === false)
  )
    return false;
  const expired = { ...current, expired: true };
  setRelatedSessionView(expired);
  relatedThreadViews.set(id, expired);
  sessionMenu?.markSideThreadRead(id);
  sessionMenu?.removeThread(id);
  if (getSidebar()) {
    markSidebarThreadReadLocally(id);
    getSidebar().unreadSideThreads = (getSidebar().unreadSideThreads || []).filter(item => item.id !== id);
  }
  const activeMainPane = getMainConversationPane();
  if (readMainSessionState().thread?.id === id) {
    activeMainPane?.setThread?.({ ...readMainSessionState().thread, readOnly: true, sideThreadExpired: true, sideThreadClosed: false });
  } else {
    activeMainPane?.setThread?.({
      id,
      title: current.name || "新建侧边会话",
      viewKind: "side",
      readOnly: true,
      sideThreadExpired: true,
      parentThreadId: current.parentThreadId || current.openedFromThreadId,
    });
  }
  activeMainPane?.setHistoryState?.({
    initialized: true,
    checking: false,
    // 读取失败且本页没有保留正文时，不能将“未读到历史”显示成“此会话暂无消息”。
    error: activeMainPane.state.turns.size ? "" : "此侧边会话的历史暂时不可读取，请刷新重试。",
  });
  renderMessages();
  syncRelatedSessionLayout();
  renderSidebar();
  return true;
}
export async function clearMissingThreadSelection(id) {
  if (id !== readMainSessionState().selectedId || !session) return false;
  const current = normalizeRelatedView(relatedSessionView, id);
  if (
    current?.kind === "side" &&
    (current.ephemeral === false || (readMainSessionState().thread?.id === id && readMainSessionState().thread.ephemeral === false))
  ) {
    removeLiveThreadStore(privateInputScope(session), id);
    await returnToParentSession();
    notice("此持久侧边已不可读取，已返回主会话", true);
    return true;
  }
  if (current?.kind === "side") return retireExpiredSideThread(id);
  if (normalizeRelatedView(relatedSessionView, id)?.kind === "subagent") {
    removeLiveThreadStore(privateInputScope(session), id);
    const parentId = current?.openedFromThreadId || current?.parentThreadId || "";
    const hasNestedToolRoute = Boolean(history?.state?.elvesFiles || history?.state?.elvesTools || history?.state?.elvesTaskView);
    const backToList =
      !hasNestedToolRoute && typeof sessionTools !== "undefined" && sessionTools?.hasSuspendedMobileSubagents?.(parentId) === true;
    // 只读子智能体已释放时按进入来源回到子智能体列表或原主会话，不能为查看历史重新运行或遗留可编辑输入框。
    await returnToParentSession();
    notice(backToList ? "子智能体已不可读取，已返回子智能体列表" : "子智能体已不可读取，已返回主会话", true);
    return true;
  }
  setSuppressAutomaticNewChat(true);
  // 缺失主会话退回欢迎页时保留已挂载的 shell 与 sessionMenu，仅定点清理该失联会话的关联状态与上下文，
  // 避免误删其他正常会话的在途回执/能力缓存，也不让变更整页滞留遮挡欢迎页；
  // sessionMenu.removeThread(id) 放在 showWelcome rebind(null) 之后，防止失联 ID 立即复活回 entries。
  resetRelatedSessions({ disposeMenu: false, threadId: id });
  sessionTools?.removeThreadContext?.(id);
  showWelcome({ startNew: false, clearHash: true });
  sessionMenu?.removeThread?.(id);
  transcriptCache.remove(session.device.id, id);
  removeLiveThreadStore(privateInputScope(session), id);
  threadDisplays.delete(threadDisplayKey(id));
  threadSubagentCapabilities.delete(threadDisplayKey(id));
  if (typeof threadSideCapabilities !== "undefined" && threadSideCapabilities) {
    threadSideCapabilities.delete(threadDisplayKey(id));
  }
  discardPersistentThreadDisplay(id);
  notice("当前会话已不存在，已返回会话列表，请重新选择会话。", true);
  retryConnectionRecovery();
  return true;
}
export function resetRelatedSessions({ persisted = false, disposeMenu = true, threadId = null } = {}) {
  dismissSideCreation({ canceled: true });
  setRelatedSelectionVersion(relatedSelectionVersion + 1);
  finishRelatedSessionExit();
  stopRelatedSessionTimers();
  if (disposeMenu) {
    sessionMenu?.dispose();
    setSessionMenu(null);
  } else {
    sessionMenu?.close?.(false, true);
  }
  setRelatedSessionView(null);
  setRelatedReturnTranscript(null);
  setRelatedBackPending(false);
  setTransientHistoryView(setRestoringTransientHistory(null));
  finishSideCreationExit({ sync: false });
  if (threadId) {
    for (const [key, view] of [...relatedThreadViews.entries()]) {
      if (key === threadId || view?.threadId === threadId || view?.parentThreadId === threadId || view?.openedFromThreadId === threadId) {
        relatedThreadViews.delete(key);
      }
    }
    let removedOperation = false;
    for (const [key, record] of [...relatedThreadOperations.entries()]) {
      if (record?.parentThreadId === threadId || record?.threadId === threadId) {
        relatedThreadOperations.delete(key);
        removedOperation = true;
      }
    }
    if (removedOperation) persistRelatedOperations();
    threadSubagentCapabilities.delete(threadDisplayKey(threadId));
    if (typeof threadSideCapabilities !== "undefined" && threadSideCapabilities) {
      threadSideCapabilities.delete(threadDisplayKey(threadId));
    }
    scheduleRelatedOperationCheck();
  } else {
    relatedThreadViews.clear();
    relatedThreadOperations.clear();
    threadSubagentCapabilities.clear();
    if (typeof threadSideCapabilities !== "undefined" && threadSideCapabilities) {
      threadSideCapabilities.clear();
    }
  }
  if (persisted)
    try {
      sessionStorage.removeItem(relatedOperationStorageKey);
    } catch {}
}
export async function loadRelatedThreads(parentThreadId, signal) {
  if (!subagentsEnabled() && !sideThreadsEnabled())
    return {
      ok: true,
      threadId: parentThreadId,
      subagents: [],
      sideThreads: [],
      completedSubagents: [],
      completedSubagentCount: 0,
      subagentsComplete: true,
      canCreateSideThread: false,
    };
  if (!session || !validRelatedThreadId(parentThreadId)) throw new Error("请先选择主会话");
  const scope = privateInputScope(session);
  const result = await api("/api/read/relatedThreads", { threadId: parentThreadId }, undefined, signal);
  if (scope !== privateInputScope(session)) throw new Error("当前授权已变化");
  if (result?.threadId !== parentThreadId || !Array.isArray(result.subagents) || !Array.isArray(result.sideThreads))
    throw new Error("关联会话返回内容无效");
  if (
    (result.sideThreadsComplete != null && typeof result.sideThreadsComplete !== "boolean") ||
    (result.sideThreadsError != null && typeof result.sideThreadsError !== "string")
  )
    throw new Error("侧边会话完整性字段无效");
  return {
    ...result,
    sideThreads: result.sideThreads.map(item => (sidebarReadRefreshSuppressions.has(item.id) ? { ...item, hasUnreadTurn: false } : item)),
  };
}
export function adoptRelatedMenu(result, loadedAtMs = Date.now(), { syncSubagents = true } = {}) {
  const parentThreadId = result.threadId;
  if (readMainSessionState().selectedId !== parentThreadId || relatedSessionView) return;
  const openSideIds = new Set(result.sideThreads.map(item => item.id));
  const closedIds = [...relatedThreadViews.values()]
    .filter(
      view =>
        view.kind === "side" &&
        (view.parentThreadId || view.openedFromThreadId) === parentThreadId &&
        // 持久侧边读取不完整时，缺失行不能作为关闭证据；临时侧边仍按本次完整的内存列表处理。
        (result.sideThreadsComplete !== false || view.ephemeral !== false) &&
        !openSideIds.has(view.threadId),
    )
    .map(view => view.threadId);
  if (closedIds.length) void retireNativeSideThreads(closedIds, { notify: false });
  for (const item of [...result.subagents, ...(result.completedSubagents || [])])
    rememberRelatedView(item.id, "subagent", item.parentThreadId ?? null, item.name, {
      openedFromThreadId: parentThreadId,
      ephemeral: item.ephemeral,
    });
  for (const item of result.sideThreads) {
    rememberRelatedView(item.id, "side", null, item.title, { openedFromThreadId: parentThreadId, ephemeral: item.ephemeral });
    // 关联列表补齐的名称也同步已打开标签，不必关闭重开侧边页面。
    sessionTools?.updateThreadTitle?.(item.id, item.title, "related");
    sessionTools?.updateThreadStatus?.(item.id, item);
  }
  // 将最新关联快照及真实采样时间戳同步给已打开的“子智能体”标签页或手机列表整页，免去多余轮询等待。
  if (syncSubagents) sessionTools?.updateSubagents?.(result, loadedAtMs);
  // 仅当侧栏快照中实际过滤掉侧边会话行时才重绘侧栏，避免会话菜单常驻展开时切会话额外重建侧栏。
  if (filterSideThreadSidebar(getSidebar()) !== false) renderSidebar();
  // 同步更新右侧 Launcher 的 canCreateSide 卡片状态（如父会话压缩中/缺 nativeId 变更）。
  sessionTools?.updateContext?.();
}
export async function retireNativeSideThreads(ids, { notify = true, reason = "closed" } = {}) {
  const closed = new Set(ids.filter(validRelatedThreadId));
  const current = normalizeRelatedView(relatedSessionView, readMainSessionState().selectedId);
  for (const id of closed) {
    // 确认关闭与持久侧边的关闭回执一样，必须释放对应标签；不能仅清理目录和正文缓存。
    sessionTools?.closeThread?.(id, "side", null);
    sessionMenu?.removeThread(id);
    relatedThreadViews.delete(id);
    transcriptCache.remove(session?.device.id, id);
    removeLiveThreadStore(privateInputScope(session), id);
    threadDisplays.delete(threadDisplayKey(id));
    discardPersistentThreadDisplay(id);
    if (readScope) void readCache.remove(readScope, "transcript", id).catch(() => {});
  }
  if (getSidebar()?.unreadSideThreads) getSidebar().unreadSideThreads = getSidebar().unreadSideThreads.filter(item => !closed.has(item.id));
  syncSideThreadUnread();
  if (current?.kind === "side" && closed.has(current.threadId)) {
    const activeMainPane = getMainConversationPane();
    if (readMainSessionState().thread?.id === current.threadId) {
      activeMainPane?.setThread?.({ ...readMainSessionState().thread, readOnly: true, sideThreadClosed: true });
    }
    activeMainPane?.setHistoryState?.({ initialized: false });
    updateComposer();
    if (notify)
      notice(
        reason === "expired"
          ? "侧边会话已过期，已返回主会话"
          : antigravityThreadId(current.threadId)
            ? "此侧边会话已关闭"
            : "此侧边会话已在 Codex 关闭",
      );
    await returnToParentSession();
  }
}
export async function openRelatedThread(
  item,
  kind,
  parentThreadId = readMainSessionState().selectedId,
  {
    owner = relatedNavigationOwner,
    initialThread = null,
    replaceHistory = false,
    preparedView = false,
    onViewReady = null,
    revealSidePanel = true,
  } = {},
) {
  if (kind === "subagent" ? !subagentsEnabled() : !sideThreadsEnabled()) return;
  if (relatedSessionView || !validRelatedThreadId(item?.id) || parentThreadId !== readMainSessionState().selectedId) return;
  // 用户要求 PC 子会话也进入侧边标签；原生只读规则和手机/Android 整页导航保留，不改变主会话选中状态。
  const openedInPanel =
    kind === "subagent"
      ? sessionTools?.openSubagent?.(item, { reveal: revealSidePanel })
      : sessionTools?.openSideThread?.(item, { reveal: revealSidePanel });
  if (openedInPanel) {
    onViewReady?.();
    return;
  }
  const view = rememberRelatedView(item.id, kind, null, item.name || item.title || "", {
    openedFromThreadId: parentThreadId,
    ephemeral: item.ephemeral,
  });
  if (!view) return;
  if (kind === "side") {
    if (sessionMenu?.isSuspended()) sessionMenu.resume({ focus: false });
  } else sessionMenu?.close();
  closePopup();
  closeComposerMenus();
  await selectThread(item.id, {
    closeSidebar: false,
    relatedView: { ...view, owner, returnToParent: true },
    initialThread,
    replaceHistory,
    preparedView,
    onViewReady,
    focusSideInput: kind === "side",
  });
  if (kind === "side" && readMainSessionState().selectedId === item.id) await markVisibleThreadRead(item.id, { opened: true });
}
export async function returnToParentSession() {
  const view = normalizeRelatedView(relatedSessionView, readMainSessionState().selectedId);
  if (!view || relatedBackPending) return;
  const parentThreadId = view.openedFromThreadId || view.parentThreadId;
  if (!validRelatedThreadId(parentThreadId)) return;
  // 若存在打开的媒体预览弹窗（如异步缺失/关闭回调触发返回），先关闭预览避免 handleTransientHistoryPop 截停并弹回 H2 造成死锁。
  const openPreview =
    typeof document !== "undefined" ? document.querySelector?.("#image-preview-dialog[open], #video-preview-dialog[open]") : null;
  if (openPreview) openPreview.close?.();
  const historyView = normalizeRelatedView(history.state?.[relatedHistoryKey], readMainSessionState().selectedId);
  // 若当前历史指针停在 H2 之上的工具覆盖条目（如 H2 打开文件 H3 后拉宽到桌面，或停在 H3 期间异步失联），
  // 一次 history.back() 只会退到 H2 而不会离开当前会话，必须改走直返父会话，防止 relatedBackPending 永久死锁。
  const hasNestedToolRoute = Boolean(history.state?.elvesFiles || history.state?.elvesTools || history.state?.elvesTaskView);
  // 重载后的 owner 已失效，旧历史上一项不一定是父会话；只有本页创建的纯 H2 路由才可直接后退。
  if (
    !hasNestedToolRoute &&
    historyView?.owner === relatedNavigationOwner &&
    view.owner === relatedNavigationOwner &&
    historyView.returnToParent &&
    view.returnToParent
  ) {
    setRelatedBackPending(true);
    syncRelatedSessionLayout();
    history.back();
    return;
  }
  sessionTools?.hideMobileOverlays?.();
  await selectThread(parentThreadId, { closeSidebar: false, relatedView: null, replaceHistory: true });
}
export function createDesktopSideThread() {
  if (
    isAndroidContainer() ||
    !matchMedia("(min-width:761px)").matches ||
    !session ||
    readMainSessionState().creating ||
    relatedSessionView ||
    !getConnected() ||
    !sideThreadsEnabled() ||
    readMainSessionState().thread?.id !== readMainSessionState().selectedId ||
    threadReadOnly() ||
    document.hidden ||
    document.querySelector("dialog[open]") ||
    sessionMenu?.canCreateSideThread?.() === false
  )
    return false;
  void runRelatedOperation("createSideThread").catch(error => notice(error.message, true));
  return true;
}
export function handleSideThreadShortcut(event) {
  // 用户要求沿用 Codex 新建侧边快捷键：Windows/Linux Ctrl+Alt+S，macOS Cmd+Option+S。
  // 用物理 KeyS 兼容 Option 产生特殊字符；输入法、AltGr 和长按重复不触发创建。
  if (
    event.defaultPrevented ||
    event.isComposing ||
    event.repeat ||
    event.shiftKey ||
    !event.altKey ||
    !!event.ctrlKey === !!event.metaKey ||
    event.getModifierState?.("AltGraph") ||
    (event.code !== "KeyS" && event.key?.toLowerCase() !== "s") ||
    document.querySelector("dialog[open]")
  )
    return false;
  // 同文档架构下，仅主会话及可见可写侧边会话面板允许触发快捷键；只读子智能体面板不得获得创建会话写入能力。
  if (conversationPaneFromNode(event.target)?.mode === "subagent") return false;
  if (!createDesktopSideThread()) return false;
  event.preventDefault();
  return true;
}
export function showSideCreation(record, { recordHistory = true } = {}) {
  if (sideCreationView?.record === record) return;
  const workspace = $(".workspace");
  if (!workspace || sideCreationView) return;
  const dock = sessionTools?.openSideCreation?.({
    requestId: record.id,
    onClose: () => {
      if (sideCreationView?.record === record) dismissSideCreation({ canceled: true });
    },
  });
  if (dock) {
    setSideCreationView({ record, dock });
    return;
  }
  const panel = element("section", "session-tools-screen side-creation-screen");
  panel.setAttribute("aria-label", "新建侧边会话");
  const header = element("header", "session-tools-heading");
  const back = createButton({
    label: "返回",
    ariaLabel: "返回主会话",
    variant: "text",
    size: "md",
    className: "session-tools-back",
    onClick: requestSideCreationBack,
  });
  header.append(element("h1", "", "新建侧边会话"), back);
  const status = element("div", "side-creation-status");
  status.setAttribute("role", "status");
  const statusSpinner = element("span", "spinner");
  statusSpinner.setAttribute("aria-hidden", "true");
  statusSpinner.append(icon("sessionActive"));
  status.append(statusSpinner, element("p", "", "正在创建侧边会话…"));
  panel.append(header, status);
  // 挂载等待页前先冲刷在途的关联退出动画与旧等待页退出句柄，防止与 relatedExitTransition 交叉锁死 workspace.inert。
  finishRelatedSessionExit();
  finishSideCreationExit({ sync: false });
  const lockOwner = Symbol("mobile-side-creation");
  acquireWorkspaceInertLock(workspace, lockOwner, { exclude: [panel] });
  const onKeyDown = event => {
    if (event.key !== "Tab" || event.defaultPrevented || hasTopModalOrPopup()) return;
    trapMobileScreenTabFocus(panel, event);
  };
  document.addEventListener?.("keydown", onKeyDown, true);
  const detachKeyHandler = () => document.removeEventListener?.("keydown", onKeyDown, true);
  setSideCreationView({ record, workspace, panel, status, lockOwner, detachKeyHandler });
  workspace.inert = true;
  document.body.append(panel);
  enterMobileScreen(panel, { animate: true });
  syncRelatedSessionLayout();
  if (recordHistory) {
    const nextState = clearMobileScreenRoutes(history.state);
    nextState[sideCreationHistoryKey] = {
      owner: relatedNavigationOwner,
      requestId: record.id,
    };
    history.pushState(nextState, "", location.href);
  }
  back.focus({ preventScroll: true });
}
function clearTerminalUnknownRelatedOperation(record) {
  if (!ownsRelatedOperation(record)) return;
  relatedThreadOperations.delete(relatedOperationKey(record));
  persistRelatedOperations();
  if (sideCreationView?.record === record) {
    if (sideCreationView.dock) dismissSideCreation({ canceled: true });
    else requestSideCreationBack();
  }
  updateComposer();
  if (sessionMenuIsOpen()) void Promise.resolve(sessionMenu.refresh()).catch(() => {});
}
export function updateSideCreationStatus(record) {
  if (sideCreationView?.record !== record) return;
  const unknown = record.state === "unknown";
  const detail = {
    message: typeof record.message === "string" ? record.message : "",
    terminalUnknown: record.terminalUnknown === true,
    onConfirmClear: () => clearTerminalUnknownRelatedOperation(record),
  };
  if (sideCreationView.dock) {
    sideCreationView.dock.update(unknown, detail);
    return;
  }
  const customMessage = detail.message.trim();
  sideCreationView.status.querySelector("p").textContent = unknown
    ? customMessage || "正在确认创建结果，可返回主会话查看。"
    : "正在创建侧边会话…";
  sideCreationView.status.querySelector(".spinner").hidden = unknown;
  let clearBtn = sideCreationView.status.querySelector(".side-creation-clear-btn");
  if (unknown && detail.terminalUnknown) {
    if (!clearBtn) {
      clearBtn = createButton({
        label: "已核对，解除锁定",
        ariaLabel: "确认已核对关联会话列表并解除新建锁定",
        variant: "secondary",
        size: "sm",
        className: "side-creation-clear-btn",
        onClick: () => clearTerminalUnknownRelatedOperation(record),
      });
      sideCreationView.status.append(clearBtn);
    }
    clearBtn.hidden = false;
  } else if (clearBtn) {
    clearBtn.hidden = true;
  }
}
export function dismissSideCreation({ canceled = false, animate = false } = {}) {
  const view = sideCreationView;
  if (!view) return;
  setSideCreationView(null);
  if (canceled) {
    view.record.autoOpen = false;
    if (ownsRelatedOperation(view.record)) persistRelatedOperations();
  }
  if (view.dock) {
    view.dock.close();
    updateComposer();
    return;
  }
  view.detachKeyHandler?.();
  // 按工作区当前真实状态计算 inert，避免与退出动画或主导航切页交叉时回写过期快照把可见工作区永久锁死；
  // 底层节点（含 .main-navigation 与 .conversation/.sidebar）在 165ms 退场结束前由引用计数锁继续保护。
  view.workspace.inert = view.workspace.hidden === true || Boolean(relatedExitTransition);
  finishSideCreationExit({ sync: false });
  if (!animate) {
    exitMobileScreen(view.panel, { animate: false, remove: true });
    if (view.lockOwner) releaseWorkspaceInertLock(view.lockOwner);
    syncRelatedSessionLayout();
    updateComposer();
    return;
  }
  let handle = null;
  let exitRecord = null;
  const finish = () => {
    if (sideCreationExitHandle === exitRecord) finishSideCreationExit({ sync: true });
  };
  handle = exitMobileScreen(view.panel, {
    animate: true,
    remove: true,
    onFinish: finish,
  });
  if (handle.active) {
    exitRecord = { ...handle, lockOwner: view.lockOwner };
    sideCreationExitHandle = exitRecord;
  } else {
    if (view.lockOwner) releaseWorkspaceInertLock(view.lockOwner);
    syncRelatedSessionLayout();
  }
  // 须在 sideCreationExitHandle 注册后再调用 updateComposer()，确保同步触发的 syncRelatedSessionLayout()
  // 在退场动画完成移除 panel 前继续维持 sessionMenu.setCovered(true) 冻结不变量。
  updateComposer();
}
export function requestSideCreationBack() {
  const view = sideCreationView;
  if (!view) return;
  const owned =
    history.state?.[sideCreationHistoryKey]?.owner === relatedNavigationOwner &&
    history.state[sideCreationHistoryKey].requestId === view.record.id;
  dismissSideCreation({ canceled: true, animate: true });
  if (owned) history.back();
}
export function ownsRelatedOperation(record) {
  return record.scope === privateInputScope(session) && relatedThreadOperations.get(relatedOperationKey(record)) === record;
}
export function restoreRelatedOperations() {
  const scope = privateInputScope(session);
  try {
    const records = JSON.parse(sessionStorage.getItem(relatedOperationStorageKey) || "[]");
    if (Array.isArray(records))
      for (const record of records) {
        if (
          record?.scope !== scope ||
          !/^[A-Za-z0-9-]{1,100}$/.test(record.id) ||
          !validRelatedThreadId(record.parentThreadId) ||
          !["createSideThread", "closeSideThread"].includes(record.action) ||
          (record.action === "closeSideThread" && (!validRelatedThreadId(record.threadId) || record.threadId === record.parentThreadId))
        )
          continue;
        relatedThreadOperations.set(relatedOperationKey(record), {
          ...record,
          state: record.state === "pending" ? "pending" : "unknown",
          selectionToken: null,
          autoOpen: false,
        });
      }
  } catch {}
  scheduleRelatedOperationCheck();
}
export function scheduleRelatedOperationCheck() {
  clearTimeout(relatedOperationTimer);
  setRelatedOperationTimer(null);
  if (!session || !getConnected() || getPageLeaving() || document.hidden) return;
  const records = [...relatedThreadOperations.values()].filter(
    record => ownsRelatedOperation(record) && record.state === "pending" && !record.request,
  );
  if (!records.length) return;
  setRelatedOperationTimer(
    setTimeout(() => {
      setRelatedOperationTimer(null);
      for (const record of records)
        if (ownsRelatedOperation(record))
          void resolveRelatedOperation(record, { allowSelection: record.autoOpen === true }).catch(() => {});
    }, 2000),
  );
}
async function finishRelatedOperation(record, result, { allowSelection = false } = {}) {
  if (!ownsRelatedOperation(record)) return;
  if (
    result?.ok !== true ||
    result.parentThreadId !== record.parentThreadId ||
    !validRelatedThreadId(result.threadId) ||
    result.threadId === record.parentThreadId ||
    (record.action === "closeSideThread" && (result.threadId !== record.threadId || result.closed !== true))
  )
    throw Object.assign(new Error("侧边会话回执内容无效，请在本机核对。不会重复执行"), {
      outcomeUnknown: true,
      invalidReceipt: true,
    });
  relatedThreadOperations.delete(relatedOperationKey(record));
  persistRelatedOperations();
  if (record.action === "createSideThread") {
    sessionMenu?.updateSideThread(record.parentThreadId, {
      id: result.threadId,
      title: result.thread?.title || "新建侧边会话",
      ephemeral: result.thread?.ephemeral,
      hasUnreadTurn: false,
    });
    rememberRelatedView(result.threadId, "side", record.parentThreadId, "", { ephemeral: result.thread?.ephemeral });
    filterSideThreadSidebar(getSidebar());
    renderSidebar();
    if (
      allowSelection &&
      record.autoOpen !== false &&
      !relatedSessionView &&
      readMainSessionState().selectedId === record.parentThreadId &&
      record.selectionToken === readMainSessionState().selectionToken
    ) {
      const prepared = sideCreationView?.record === record;
      if (prepared && history.state?.[sideCreationHistoryKey]?.requestId === record.id) {
        const state = { ...history.state };
        delete state[sideCreationHistoryKey];
        history.replaceState(state, "", location.href);
      }
      await openRelatedThread(
        { id: result.threadId, title: result.thread?.title || "新建侧边会话", ephemeral: result.thread?.ephemeral },
        "side",
        record.parentThreadId,
        {
          initialThread: record.state === "submitting" && result.synchronization?.status !== "failed" ? result.thread : null,
          replaceHistory: prepared,
          preparedView: prepared,
          // 用户隐藏等待标签后，创建成功只更新保留的标签，不自动把已隐藏面板重新展开。
          revealSidePanel: sideCreationView?.dock?.isVisible?.() ?? true,
          onViewReady: prepared ? () => dismissSideCreation() : null,
        },
      );
    } else {
      if (sideCreationView?.record === record) requestSideCreationBack();
    }
    if (record.scope === privateInputScope(session) && typeof result.warning === "string" && result.warning.trim())
      notice(`侧边会话已创建。${result.warning.trim()}`, true);
  } else if (result.ephemeral === false && result.historyRetained === true) {
    // 用户要求关闭持久侧边只卸载标签，关联列表和历史仍可重开；临时侧边继续终态释放。
    sessionTools?.closeThread?.(result.threadId, "side", record.parentThreadId);
  } else {
    sessionMenu?.updateSideThread(record.parentThreadId, { id: result.threadId }, { remove: true });
    await retireNativeSideThreads([result.threadId], { notify: false });
  }
  updateComposer();
  if (sessionMenuIsOpen()) void Promise.resolve(sessionMenu.refresh()).catch(() => {});
}
async function resolveRelatedOperation(record, { allowSelection = false } = {}) {
  if (!ownsRelatedOperation(record) || !getConnected()) return;
  if (record.request) return record.request;
  record.request = (async () => {
    try {
      const received = await api(`/api/receipts/${record.id}`);
      const receipt = { ...received, state: receiptResultState(received) };
      if (!ownsRelatedOperation(record)) return;
      if (receipt.state === "completed") await finishRelatedOperation(record, receipt.result, { allowSelection });
      else if (receipt.state === "failed" && receipt.result?.outcomeUnknown !== true) {
        relatedThreadOperations.delete(relatedOperationKey(record));
        persistRelatedOperations();
        if (sideCreationView?.record === record) requestSideCreationBack();
        notice(receipt.result?.message || "侧边会话操作未完成", true);
      } else {
        record.state = receipt.state === "pending" ? "pending" : "unknown";
        if (receipt.state === "unknown" || receipt.result?.outcomeUnknown === true) {
          record.terminalUnknown = true;
          if (typeof receipt.result?.message === "string" && receipt.result.message.trim()) {
            record.message = receipt.result.message.trim();
          }
        }
        persistRelatedOperations();
        updateSideCreationStatus(record);
      }
    } catch (error) {
      if (!ownsRelatedOperation(record)) return;
      record.state = "unknown";
      // 仅当回执明确已丢失（404）或回执载荷无效（invalidReceipt/terminalUnknown）时置终态可人工解锁；
      // 普通网络抖动/502 保持非终态，引导用户稍后继续“查回执”避免重复创建孤儿侧边。
      if (Number(error?.code) === 404) {
        record.terminalUnknown = true;
        record.message = "未找到该侧边会话回执（服务可能已重启），请核对关联会话列表后解除锁定。";
      } else if (error?.invalidReceipt === true || error?.terminalUnknown === true) {
        record.terminalUnknown = true;
        if (typeof error?.message === "string" && error.message.trim()) {
          record.message = error.message.trim();
        }
      }
      persistRelatedOperations();
      updateSideCreationStatus(record);
      // 创建标签或原会话已经显示恢复状态，不把同一未知结果再弹一次通知。
    } finally {
      record.request = null;
      if (record.scope === privateInputScope(session)) {
        scheduleRelatedOperationCheck();
        updateComposer();
      }
    }
  })();
  return record.request;
}
export async function runRelatedOperation(action, item = null) {
  if (!sideThreadsEnabled()) return;
  const parentThreadId = readMainSessionState().selectedId,
    scope = privateInputScope(session);
  if (
    !session ||
    relatedSessionView ||
    !validRelatedThreadId(parentThreadId) ||
    readMainSessionState().thread?.id !== parentThreadId ||
    threadReadOnly(parentThreadId) ||
    !getConnected()
  )
    return;
  if (action === "closeSideThread") {
    const view = normalizeRelatedView(relatedThreadViews.get(item?.id), item?.id);
    if ((view?.openedFromThreadId || view?.parentThreadId) !== parentThreadId || view.kind !== "side") return;
    const persistent = item?.ephemeral === false || view.ephemeral === false;
    if (
      !(await confirmAction(
        "关闭侧边会话",
        persistent
          ? "关闭标签后保留持久侧边历史，可从会话菜单重新打开；正在执行的任务继续运行。"
          : "关闭后，此临时侧边会话及其内容将无法恢复。确定关闭吗？",
        "关闭会话",
        !persistent,
      )) ||
      readMainSessionState().selectedId !== parentThreadId ||
      scope !== privateInputScope(session) ||
      relatedSessionView
    )
      return;
  }
  const record = {
    id: randomId(),
    action,
    scope,
    parentThreadId,
    ...(item ? { threadId: item.id } : {}),
    state: "submitting",
    selectionToken: readMainSessionState().selectionToken,
    time: Date.now(),
    autoOpen: action === "createSideThread",
  };
  const key = relatedOperationKey(record),
    existing = relatedThreadOperations.get(key);
  if (existing) {
    if (action === "createSideThread") {
      existing.autoOpen = true;
      existing.selectionToken = readMainSessionState().selectionToken;
      showSideCreation(existing);
      updateSideCreationStatus(existing);
    }
    if (existing.state === "submitting") return;
    await resolveRelatedOperation(existing, { allowSelection: true });
    return;
  }
  let creationSettings = {};
  if (action === "createSideThread") {
    // 与 App 等待主会话设置保存的行为一致；权限失败或等待期间切换会话/授权时不能继承旧值创建。
    const writing = permissionWrites.get(parentThreadId);
    if (writing?.scope === scope && !(await writing.completion)) return;
    if (
      readMainSessionState().selectedId !== parentThreadId ||
      readMainSessionState().thread?.id !== parentThreadId ||
      relatedSessionView ||
      record.selectionToken !== readMainSessionState().selectionToken ||
      scope !== privateInputScope(session) ||
      !getConnected() ||
      threadReadOnly(parentThreadId) ||
      relatedThreadOperations.has(key)
    )
      return;
    // 创建时冻结当前模型和深度，包括下拉菜单已选但尚未发送的值；不写回主会话或新建会话默认值。
    const model = currentModelId();
    if (model) creationSettings = { model, reasoningEffort: currentEffort() || null };
  }
  relatedThreadOperations.set(key, record);
  try {
    persistRelatedOperations(true);
  } catch (error) {
    relatedThreadOperations.delete(key);
    throw error;
  }
  updateComposer();
  if (action === "createSideThread") showSideCreation(record);
  try {
    const payload =
      action === "createSideThread" ? { threadId: parentThreadId, ...creationSettings } : { threadId: item.id, parentThreadId };
    const result = await mutate(action, payload, { receiptId: record.id });
    await finishRelatedOperation(record, result, { allowSelection: true });
  } catch (error) {
    if (!ownsRelatedOperation(record)) return;
    const state = operationErrorState(error);
    if (state === "failed") {
      relatedThreadOperations.delete(key);
      if (sideCreationView?.record === record) requestSideCreationBack();
    } else {
      record.state = state;
      // 仅后端明确返回终态 unknown 回执或回执校验无效时开放“已核对，解除锁定”；
      // 瞬态断网/502/超时/pending 一律只走“查回执”，严禁在未核查原请求前过早解锁引发重复创建。
      if (state === "unknown" && (error?.terminalUnknown === true || error?.invalidReceipt === true)) {
        record.terminalUnknown = true;
        if (typeof error?.message === "string" && error.message.trim()) {
          record.message = error.message.trim();
        }
      }
    }
    updateSideCreationStatus(record);
    persistRelatedOperations();
    scheduleRelatedOperationCheck();
    if (state === "failed") throw error;
  } finally {
    if (scope === privateInputScope(session)) updateComposer();
  }
}
export function renderRelatedOperationStatus(root) {
  if (relatedSessionView) return;
  for (const record of relatedThreadOperations.values()) {
    if (
      !ownsRelatedOperation(record) ||
      record.parentThreadId !== readMainSessionState().selectedId ||
      sideCreationView?.record === record ||
      !pendingFeedbackReady(record)
    )
      continue;
    const bannerText =
      typeof record.message === "string" && record.message.trim()
        ? record.message.trim()
        : record.action === "createSideThread"
          ? "正在确认侧边会话创建结果。"
          : "正在确认侧边会话关闭结果。";
    const box = element("div", "pending-banner", bannerText);
    const check = createButton({
      label: "查回执",
      ariaLabel: "查询原操作回执，不会重复创建或关闭",
      variant: "text",
      size: "sm",
      compact: true,
      disabled: !getConnected() || !!record.request || record.state === "submitting",
      onClick: () => void resolveRelatedOperation(record, { allowSelection: true }),
    });
    box.append(check);
    if (record.state === "unknown" && record.terminalUnknown === true) {
      const clear = createButton({
        label: "已核对，解除锁定",
        ariaLabel: "确认已核对关联会话列表并解除锁定",
        variant: "text",
        size: "sm",
        compact: true,
        onClick: () => clearTerminalUnknownRelatedOperation(record),
      });
      box.append(clear);
    }
    root.append(box);
  }
}
