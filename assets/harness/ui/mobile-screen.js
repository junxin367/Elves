// 手机端独立整页统一过渡与宿主管理底座（仅服务手机端全屏页，不影响 PC 右侧多标签页）。
// 通用动效参数、公式与等待原语已收口至 ui/motion.js；此处保留手机整页兼容导出、底层工作区 inert 持有者锁、
// 互斥路由键清理与键盘 Tab 焦点环。

import {
  MOTION_ENTER_FALLBACK_MS,
  MOTION_ENTER_MS,
  MOTION_EXIT_FALLBACK_MS,
  MOTION_EXIT_MIN_MS,
  MOTION_EXIT_MS,
  MOTION_EXIT_RATIO,
  prefersReducedMotion,
  waitForMotionEnd,
} from "./motion.js";

export const PANEL_EXIT_RATIO = MOTION_EXIT_RATIO;
export const PANEL_EXIT_MIN_DURATION_MS = MOTION_EXIT_MIN_MS;
export const MOBILE_SCREEN_ENTER_DURATION_MS = MOTION_ENTER_MS;
export const MOBILE_SCREEN_EXIT_DURATION_MS = MOTION_EXIT_MS;
export const MOBILE_SCREEN_DURATION_MS = MOTION_ENTER_MS;
export const MOBILE_SCREEN_FALLBACK_MS = MOTION_EXIT_FALLBACK_MS;
export const MOBILE_SCREEN_ENTER_FALLBACK_MS = MOTION_ENTER_FALLBACK_MS;
export const MOBILE_SCREEN_VISIBLE_CLASS = "session-tools-visible";

// 覆盖在主工作区之上的手机端互斥全屏工具路由键，集中维护防止多处硬编码漏清。
export const MOBILE_SCREEN_ROUTE_KEYS = Object.freeze(["elvesTools", "elvesFiles", "elvesTaskView", "elvesSubagentsView", "elvesSideCreation"]);

const DEFAULT_FOCUSABLE_SELECTOR = "button:not(:disabled), input:not(:disabled), textarea:not(:disabled), select:not(:disabled), [tabindex='0'], a[href]";

// 底层工作区节点 inert 引用计数锁：避免 A 页 165ms 退场结束时把 B 页刚锁定的节点还原解锁，
// 同时始终排除 .workspace-reader（PC 右侧标签栏由 syncLayout 独立管理）与 .session-tools-screen。
const lockedNodeEntries = new WeakMap();
const ownerLockedNodes = new Map();

// 每个手机整页节点当前在途的退场控制器，供重入打开取消退场或被动切页同步冲刷。
const activeScreenExits = new WeakMap();

export function clearMobileScreenRoutes(state, { except = null } = {}) {
  const next = { ...(state && typeof state === "object" ? state : {}) };
  for (const key of MOBILE_SCREEN_ROUTE_KEYS) {
    if (key !== except) delete next[key];
  }
  return next;
}

export function stripRelatedReturnToParent(state) {
  if (state?.elvesRelatedSession && typeof state.elvesRelatedSession === "object") {
    const { returnToParent: _drop, ...rest } = state.elvesRelatedSession;
    state.elvesRelatedSession = rest;
  }
  return state;
}

export function clearOwnedMobileHistoryRoute(historyKey, navigationOwner, { embedded = false } = {}) {
  if (embedded || history.state?.[historyKey]?.owner !== navigationOwner) return;
  const state = stripRelatedReturnToParent({ ...history.state });
  delete state[historyKey];
  try {
    history.replaceState(state, "", location.href);
  } catch {}
}

function collectWorkspaceLockTargets(workspace, exclude) {
  if (!workspace) return [];
  const excluded = new Set(Array.isArray(exclude) ? exclude : exclude ? [exclude] : []);
  const targets = [];
  const seen = new Set();
  const addTarget = node => {
    if (!node || excluded.has(node) || seen.has(node)) return;
    if (node.classList?.contains?.("workspace-reader")) return;
    if (node.classList?.contains?.("session-tools-screen")) return;
    seen.add(node);
    targets.push(node);
  };
  const children = workspace.children ? [...workspace.children] : [];
  if (children.length) {
    for (const child of children) addTarget(child);
  } else if (typeof workspace.querySelectorAll === "function") {
    for (const child of workspace.querySelectorAll(":scope > .conversation, :scope > .sidebar")) {
      addTarget(child);
    }
  }
  const mainNav = workspace.parentElement?.querySelector?.(":scope > .main-navigation");
  if (mainNav) addTarget(mainNav);
  return targets;
}

export function acquireWorkspaceInertLock(workspace, owner, { exclude = [] } = {}) {
  if (!workspace || owner == null) return;
  let owned = ownerLockedNodes.get(owner);
  if (!owned) {
    owned = new Set();
    ownerLockedNodes.set(owner, owned);
  }
  const targets = collectWorkspaceLockTargets(workspace, exclude);
  for (const node of targets) {
    if (owned.has(node)) continue;
    let entry = lockedNodeEntries.get(node);
    if (!entry) {
      entry = { owners: new Set(), savedInert: Boolean(node.inert) };
      lockedNodeEntries.set(node, entry);
    }
    entry.owners.add(owner);
    owned.add(node);
    node.inert = true;
  }
}

export function releaseWorkspaceInertLock(owner) {
  if (owner == null) return;
  const owned = ownerLockedNodes.get(owner);
  if (!owned) return;
  ownerLockedNodes.delete(owner);
  for (const node of owned) {
    const entry = lockedNodeEntries.get(node);
    if (!entry) continue;
    entry.owners.delete(owner);
    if (entry.owners.size === 0) {
      lockedNodeEntries.delete(node);
      node.inert = entry.savedInert;
    }
  }
}

export function cancelMobileScreenExit(screen) {
  const handle = screen && activeScreenExits.get(screen);
  if (handle) handle.cancel();
}

export function enterMobileScreen(screen, { animate = true } = {}) {
  if (!screen) return;
  cancelMobileScreenExit(screen);
  const wasVisible = typeof screen.classList?.contains === "function" && screen.classList.contains(MOBILE_SCREEN_VISIBLE_CLASS);
  screen.hidden = false;
  screen.inert = false;
  if (animate && !wasVisible && !prefersReducedMotion()) {
    // 强制回流以确保浏览器记录初始 translate3d(100%,0,0) 位置，从而稳定触发 220ms 滑入过渡。
    screen.getBoundingClientRect?.();
  }
  screen.classList?.add?.(MOBILE_SCREEN_VISIBLE_CLASS);
}

export function exitMobileScreen(screen, { animate = true, remove = false, fallbackMs = MOBILE_SCREEN_FALLBACK_MS, onFinish = null } = {}) {
  if (!screen) {
    onFinish?.();
    return { active: false, flush() {}, cancel() {} };
  }
  cancelMobileScreenExit(screen);
  const alreadyHidden = screen.hidden === true || (typeof screen.classList?.contains === "function" && !screen.classList.contains(MOBILE_SCREEN_VISIBLE_CLASS));
  screen.inert = true;
  screen.classList?.remove?.(MOBILE_SCREEN_VISIBLE_CLASS);

  let done = false;
  let motionWait = null;
  const finishCallbacks = [];
  if (typeof onFinish === "function") finishCallbacks.push(onFinish);
  const cleanupListeners = () => {
    motionWait?.cancel();
    motionWait = null;
    if (activeScreenExits.get(screen) === handle) activeScreenExits.delete(screen);
  };
  const finish = () => {
    if (done) return;
    done = true;
    cleanupListeners();
    if (remove) screen.remove?.();
    else screen.hidden = true;
    for (const cb of finishCallbacks.splice(0)) cb(handle);
  };
  const cancel = () => {
    if (done) return;
    done = true;
    finishCallbacks.length = 0;
    cleanupListeners();
  };
  const afterFinish = cb => {
    if (typeof cb !== "function") return;
    if (done) cb(handle);
    else finishCallbacks.push(cb);
  };
  const shouldAnimate =
    animate && !alreadyHidden && !prefersReducedMotion() && typeof screen.addEventListener === "function" && typeof setTimeout === "function";

  const handle = {
    active: shouldAnimate,
    panel: screen,
    flush: finish,
    cancel,
    afterFinish,
  };

  if (!shouldAnimate) {
    finish();
    return handle;
  }

  activeScreenExits.set(screen, handle);
  // 统一委托 waitForMotionEnd 监听 transitionend(transform) + fallbackMs 兜底，不监听 transitioncancel 防反向打断提前掐断退场。
  motionWait = waitForMotionEnd(screen, {
    type: "transition",
    name: "transform",
    fallbackMs,
    onFinish: finish,
  });
  return handle;
}

export function hasTopModalOrPopup() {
  if (typeof document === "undefined" || typeof document.querySelector !== "function") return false;
  try {
    return Boolean(
      document.querySelector(
        "dialog[open], .ui-popup[popover]:popover-open:not(.ui-menu-closing), .ui-datetime-popover[popover]:popover-open:not(.ui-menu-closing)",
      ),
    );
  } catch {
    return Boolean(document.querySelector("dialog[open]"));
  }
}

const DEFAULT_MOBILE_FULLSCREEN_SELECTOR = ".session-tools-screen:not([hidden]):not([inert]):not(.subagents-mobile-suspended)";

export function hasVisibleMobileFullScreen({ selector = DEFAULT_MOBILE_FULLSCREEN_SELECTOR, excludeNode = null, excludeClosest = ".workspace-reader" } = {}) {
  if (typeof document === "undefined") return false;
  const screens = document.querySelectorAll?.(selector) || [];
  for (const screen of screens) {
    if (excludeNode && screen === excludeNode) continue;
    if (excludeClosest && screen.closest?.(excludeClosest)) continue;
    return true;
  }
  return false;
}

export function restoreMobileScreenFocus(trigger, workspace) {
  const triggerVisible = Boolean(
    trigger?.isConnected &&
      !trigger.hidden &&
      !trigger.disabled &&
      !trigger.closest?.("[hidden],[inert]") &&
      (!trigger.getClientRects || trigger.getClientRects().length > 0),
  );
  if (triggerVisible) {
    trigger.focus?.({ preventScroll: true });
    return;
  }
  // 关联会话整页（.workspace.related-session-view）隐藏主会话菜单按钮 #open-session-tools，
  // 此时从文件/变更页返回须将焦点归还给可见的 #related-session-back，避免焦点掉回 document.body。
  const relatedBack =
    workspace?.querySelector?.("#related-session-back") || (typeof document !== "undefined" ? document.querySelector?.("#related-session-back") : null);
  if (relatedBack && !relatedBack.hidden && !relatedBack.disabled && (!relatedBack.getClientRects || relatedBack.getClientRects().length > 0)) {
    relatedBack.focus?.({ preventScroll: true });
  }
}

export function trapMobileScreenTabFocus(screen, event, { selector = DEFAULT_FOCUSABLE_SELECTOR } = {}) {
  if (!screen || event?.key !== "Tab") return false;
  const focusable = [...(screen.querySelectorAll?.(selector) || [])].filter(
    node => (node.tabIndex ?? 0) >= 0 && !node.closest?.("[hidden],[inert]") && (!node.getClientRects || node.getClientRects().length > 0),
  );
  if (!focusable.length) return false;
  const first = focusable[0];
  const last = focusable.at(-1);
  const active = document.activeElement;
  if (event.shiftKey && (active === first || !screen.contains?.(active))) {
    event.preventDefault();
    last?.focus?.({ preventScroll: true });
    return true;
  }
  if (!event.shiftKey && (active === last || !screen.contains?.(active))) {
    event.preventDefault();
    first?.focus?.({ preventScroll: true });
    return true;
  }
  return false;
}
