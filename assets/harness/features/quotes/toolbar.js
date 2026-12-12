// OPT-011 划词浮动工具条（PC 桌面/宽屏）、手机端脱离文档流悬浮吸底条（支持全屏文件/变更页留页连续收集）与右键选区引用桥接。
// 遵循 DESIGN.md 与 product-behavior.md：
// - 手机/PWA/Android 绝不屏蔽系统原生长按选字与复制气泡；
// - 手机吸底条采用 position: fixed 脱离文档流（z-index > 300 覆盖全屏文件/变更页），绝不推挤选区；
// - PC 工具条接入 core/overlay-coordinator.js（Esc 单层消费、120ms 淡出）；
// - 点击「引用」后经目标面板 composer.addQuote() 原子入框，若处于审批展开态自动收起审批恢复编辑框，移动端自动展开折叠输入区。

import { copyText } from "../../ui/clipboard.js";
import { element } from "../../ui/dom.js";
import { icon } from "../../ui/icons.js";
import { notice } from "../../ui/notice.js";
import { pathContainsNode, registerOverlay } from "../../core/overlay-coordinator.js";
import { isAndroidContainer } from "../../platform.js";
import { composerScroll, sessionTools } from "../shell-state.js";
import { extractSelectionQuote } from "./selection.js";

const EXIT_MS = 120;
const MOBILE_DEBOUNCE_MS = 220;

let toolbarNode = null;
let mobileBarNode = null;
let mobileDockNode = null;
let lastDockTargetPane = null;
let currentCandidate = null;
let toolbarHideTimer = null;
let desktopRefreshTimer = null;
let mobileDebounceTimer = null;
let scrollRaf = 0;
let installed = false;

function cancelDesktopRefresh() {
  if (desktopRefreshTimer !== null) {
    clearTimeout(desktopRefreshTimer);
    desktopRefreshTimer = null;
  }
}

function scheduleDesktopSelectionRefresh() {
  cancelDesktopRefresh();
  // 用户反馈（2026-12-08）：点击已选中文本内部时，浏览器为兼容文字拖拽不会在 mousedown/pointerup 同步阶段折叠选区，
  // 而是直到 mouseup 默认行为完成后的下一宏任务才将 Selection 折叠为空；若在 pointerup 内用 queueMicrotask 刷新，
  // 会抢跑读到即将清空的旧选区导致菜单刚隐藏又闪现并二次隐藏。改用 setTimeout(..., 0) 等默认折叠落地后再判读选区。
  desktopRefreshTimer = setTimeout(() => {
    desktopRefreshTimer = null;
    refreshSelectionUI({ forTouch: false });
  }, 0);
}

function hasVisibleMobileFullScreen() {
  const screens = document.querySelectorAll?.(".session-tools-screen:not([hidden]):not([inert]):not(.subagents-mobile-suspended)") || [];
  for (const screen of screens) {
    if (!screen.closest?.(".workspace-reader")) return true;
  }
  return false;
}

function isTouchMobileMode() {
  if (isAndroidContainer()) return true;
  if (typeof matchMedia === "function") {
    if (matchMedia("(hover: none) and (pointer: coarse)").matches) return true;
    if (matchMedia("(max-width: 760px)").matches && matchMedia("(pointer: coarse)").matches) return true;
  }
  return false;
}

function clearBrowserSelection() {
  try {
    globalThis.window?.getSelection?.()?.removeAllRanges?.();
  } catch {}
}

function isDesktopToolbarOpen() {
  return Boolean(toolbarNode && !toolbarNode.hidden && !toolbarNode.classList.contains("is-closing"));
}

function hideDesktopToolbar({ immediate = false } = {}) {
  if (!toolbarNode) return;
  const node = toolbarNode;
  if (node.hidden) {
    clearTimeout(toolbarHideTimer);
    return;
  }
  const reduced = typeof matchMedia === "function" && matchMedia("(prefers-reduced-motion: reduce)").matches;
  if (immediate || reduced) {
    clearTimeout(toolbarHideTimer);
    node.hidden = true;
    node.classList.remove("is-closing");
    return;
  }
  if (node.classList.contains("is-closing")) return;
  clearTimeout(toolbarHideTimer);
  node.classList.add("is-closing");
  toolbarHideTimer = setTimeout(() => {
    node.hidden = true;
    node.classList.remove("is-closing");
  }, EXIT_MS);
}

function hideMobileSelectionBar() {
  if (mobileBarNode) mobileBarNode.hidden = true;
}

export function hideMobileScreenDock() {
  if (mobileDockNode) mobileDockNode.hidden = true;
}

function positionDesktopToolbar(range) {
  if (!toolbarNode || !range?.getBoundingClientRect) return false;
  const rects = typeof range.getClientRects === "function" ? [...range.getClientRects()].filter(r => r.width > 0 || r.height > 0) : [];
  const box = range.getBoundingClientRect();
  const firstRect = rects[0] || box;
  const lastRect = rects.at(-1) || box;
  if (!firstRect || (firstRect.width === 0 && firstRect.height === 0 && lastRect.width === 0 && lastRect.height === 0)) {
    return false;
  }
  const vw = window.innerWidth || 1200;
  const vh = window.innerHeight || 800;
  if (lastRect.bottom < 0 || firstRect.top > vh) return false;

  toolbarNode.hidden = false;
  toolbarNode.classList.remove("is-closing");
  clearTimeout(toolbarHideTimer);
  const barRect = toolbarNode.getBoundingClientRect();
  const margin = 8;
  const centerX = firstRect.left + firstRect.width / 2;
  const left = Math.max(margin, Math.min(vw - margin - barRect.width, centerX - barRect.width / 2));
  let top = firstRect.top - barRect.height - 8;
  // 顶部触顶或压盖顶部栏（约 56px）时自动翻转至选区末行下方 8px。
  if (top < 56) {
    top = Math.min(vh - margin - barRect.height, lastRect.bottom + 8);
  }
  toolbarNode.style.left = `${Math.round(left)}px`;
  toolbarNode.style.top = `${Math.round(Math.max(margin, top))}px`;
  return true;
}

export function syncMobileQuoteDock(targetPane = lastDockTargetPane) {
  if (targetPane && !targetPane.disposed) lastDockTargetPane = targetPane;
  if (lastDockTargetPane?.disposed) lastDockTargetPane = null;
  const activePane = targetPane && !targetPane.disposed ? targetPane : lastDockTargetPane;
  const screenVisible = hasVisibleMobileFullScreen();
  const selectionBarOpen = Boolean(mobileBarNode && !mobileBarNode.hidden);
  const topCount = activePane?.composer?.state?.quotedReferences?.length || 0;
  const inlineCount = activePane?.composer?.state?.selectedInlineQuotes?.length || 0;
  const count = topCount + inlineCount;
  // 划词确认条展示期间主动隐藏计数返回条，防止手机全屏第 2 次划词时按钮互相遮挡。
  if (!screenVisible || selectionBarOpen || !count || !isTouchMobileMode()) {
    hideMobileScreenDock();
    return;
  }
  if (!mobileDockNode) {
    mobileDockNode = element("div", "quote-mobile-dock");
    mobileDockNode.hidden = true;
    const countText = element("span", "quote-mobile-dock-count");
    const backBtn = element("button", "quote-mobile-dock-back");
    backBtn.type = "button";
    backBtn.textContent = "返回会话";
    backBtn.onclick = () => {
      const paneToFocus = mobileDockNode?._targetPane || lastDockTargetPane;
      hideMobileScreenDock();
      hideMobileSelectionBar();
      // 必须调用 closeAllMobileScreens 同步关闭文件页与变更页并立即解除主会话 .conversation.inert，
      // 随后再展开折叠输入区并聚焦编辑框。
      if (typeof sessionTools?.closeAllMobileScreens === "function") {
        sessionTools.closeAllMobileScreens();
      } else {
        sessionTools?.hideMobileOverlays?.();
      }
      composerScroll?.expand?.();
      paneToFocus?.composer?.focusAfterQuote?.({ expandApproval: true });
    };
    mobileDockNode.append(countText, backBtn);
    mobileDockNode._countEl = countText;
    document.body.append(mobileDockNode);
  }
  mobileDockNode._targetPane = activePane;
  mobileDockNode._countEl.textContent = `已引用 ${count} 处`;
  mobileDockNode.hidden = false;
}

export function notifyQuoteAdded(targetPane, { inMobileFullScreen = false } = {}) {
  if (inMobileFullScreen) {
    // 用户第 7 项拍板：手机全屏文件/变更页点击「引用」后留在当前页方便连续收集，提供计数与一键返回会话。
    const total =
      (targetPane?.composer?.state?.quotedReferences?.length || 0) + (targetPane?.composer?.state?.selectedInlineQuotes?.length || 0) || 1;
    notice(`已加入引用（共 ${total} 处）`);
    syncMobileQuoteDock(targetPane);
  } else {
    composerScroll?.expand?.();
  }
}

export function applyCandidateQuote(candidate = currentCandidate) {
  if (!candidate?.quote || !candidate?.targetPane?.composer?.addQuote) return false;
  const shouldFocus = !candidate.inMobileFullScreen;
  // 用户要求（2026-12-08）：引用完成后焦点自动返回编辑区且光标立即可见可用。
  // 必须先收起选区浮层、清空原只读区/消息区浏览器选区并展开折叠输入区，再执行 addQuote 聚焦编辑框；
  // 防止先 prompt.focus() 再 clearBrowserSelection() 把刚同步进 ProseMirror 的 DOM 光标一并抹掉，
  // 陷入“document.activeElement === prompt 但 rangeCount === 0”的无光标僵尸焦点态。
  currentCandidate = null;
  cancelDesktopRefresh();
  hideDesktopToolbar({ immediate: true });
  hideMobileSelectionBar();
  clearBrowserSelection();
  if (shouldFocus) composerScroll?.expand?.();

  const result = candidate.targetPane.composer.addQuote(candidate.quote, {
    focus: shouldFocus,
    expandApproval: shouldFocus,
  });

  if (!result?.ok) {
    if (result?.error) notice(result.error, !result.duplicate);
    if (candidate.inMobileFullScreen) syncMobileQuoteDock(candidate.targetPane);
    return false;
  }
  notifyQuoteAdded(candidate.targetPane, { inMobileFullScreen: candidate.inMobileFullScreen });
  return true;
}

function ensureDesktopToolbar() {
  if (toolbarNode?.isConnected) return toolbarNode;
  const bar = element("div", "quote-selection-toolbar");
  bar.setAttribute("role", "toolbar");
  bar.setAttribute("aria-label", "划词操作");
  bar.hidden = true;

  const quoteBtn = element("button", "quote-toolbar-btn is-primary");
  quoteBtn.type = "button";
  quoteBtn.append(icon("quote"), element("span", "", "引用"));
  quoteBtn.onpointerdown = event => {
    // 防止鼠标按下导致浏览器清空当前选区。
    event.preventDefault();
  };
  quoteBtn.onclick = event => {
    event.preventDefault();
    event.stopPropagation();
    applyCandidateQuote();
  };

  const copyBtn = element("button", "quote-toolbar-btn");
  copyBtn.type = "button";
  copyBtn.append(icon("copy"), element("span", "", "复制"));
  copyBtn.onpointerdown = event => {
    event.preventDefault();
  };
  copyBtn.onclick = event => {
    event.preventDefault();
    event.stopPropagation();
    const raw = currentCandidate?.rawText || "";
    currentCandidate = null;
    hideDesktopToolbar();
    if (raw) void copyText(raw);
  };

  bar.append(quoteBtn, copyBtn);
  document.body.append(bar);
  toolbarNode = bar;
  return bar;
}

function ensureMobileSelectionBar() {
  if (mobileBarNode?.isConnected) return mobileBarNode;
  const bar = element("div", "quote-mobile-bar");
  bar.setAttribute("role", "region");
  bar.setAttribute("aria-label", "引用所选内容");
  bar.hidden = true;

  const btn = element("button", "quote-mobile-bar-btn");
  btn.type = "button";
  btn.append(icon("quote"), element("span", "", "引用所选内容"));
  btn.onpointerdown = event => {
    event.preventDefault();
  };
  btn.onclick = event => {
    event.preventDefault();
    event.stopPropagation();
    applyCandidateQuote();
  };

  bar.append(btn);
  document.body.append(bar);
  mobileBarNode = bar;
  return bar;
}

function refreshSelectionUI({ forTouch = false } = {}) {
  const candidate = extractSelectionQuote();
  currentCandidate = candidate;
  if (!candidate) {
    hideDesktopToolbar();
    hideMobileSelectionBar();
    syncMobileQuoteDock();
    return;
  }
  if (forTouch || isTouchMobileMode()) {
    hideDesktopToolbar({ immediate: true });
    hideMobileScreenDock();
    const bar = ensureMobileSelectionBar();
    bar.classList.toggle("in-fullscreen-screen", candidate.inMobileFullScreen);
    bar.hidden = false;
    return;
  }
  hideMobileSelectionBar();
  ensureDesktopToolbar();
  if (!positionDesktopToolbar(candidate.range)) {
    hideDesktopToolbar({ immediate: true });
  }
}

function scheduleScrollReposition() {
  if (!currentCandidate || !isDesktopToolbarOpen()) return;
  if (scrollRaf) return;
  scrollRaf = requestAnimationFrame(() => {
    scrollRaf = 0;
    if (!currentCandidate || !isDesktopToolbarOpen()) {
      hideDesktopToolbar({ immediate: true });
      return;
    }
    if (!positionDesktopToolbar(currentCandidate.range)) {
      hideDesktopToolbar({ immediate: true });
    }
  });
}

/**
 * 供 ui/text-context-menu.js 注入调用：当用户右键已选中可引用正文/源码/Diff 时提供「引用到输入框」菜单项。
 */
export function resolveContextMenuQuoteAction() {
  const candidate = extractSelectionQuote();
  if (!candidate) return null;
  return {
    label: "引用到输入框",
    icon: "quote",
    action: () => {
      applyCandidateQuote(candidate);
    },
  };
}

export function dismissQuoteSelectionOverlays() {
  cancelDesktopRefresh();
  clearTimeout(mobileDebounceTimer);
  mobileDebounceTimer = null;
  currentCandidate = null;
  lastDockTargetPane = null;
  if (mobileDockNode) mobileDockNode._targetPane = null;
  hideDesktopToolbar({ immediate: true });
  hideMobileSelectionBar();
  hideMobileScreenDock();
}

export function installQuoteSelectionController() {
  if (installed || typeof document === "undefined") return;
  installed = true;

  registerOverlay({
    id: "quote-selection-toolbar",
    kind: "quote-toolbar",
    escPriority: 18,
    getOwnerPaneId: () => currentCandidate?.targetPane?.id || null,
    isOpen: () => Boolean(isDesktopToolbarOpen() || (mobileBarNode && !mobileBarNode.hidden)),
    containsPath: path =>
      Boolean(
        (isDesktopToolbarOpen() && pathContainsNode(path, toolbarNode)) ||
          (mobileBarNode && !mobileBarNode.hidden && pathContainsNode(path, mobileBarNode)),
      ),
    close: (reason, event) => {
      const open = Boolean(isDesktopToolbarOpen() || (mobileBarNode && !mobileBarNode.hidden));
      if (!open) return false;
      if (reason === "escape" && event) {
        event.preventDefault();
        event.stopPropagation();
      }
      if (reason === "escape") {
        // Esc / Android 返回键仅取消当前划词选区条并恢复全屏留页收集条（quote-mobile-dock），绝不清除已收集计数与返回入口。
        cancelDesktopRefresh();
        clearTimeout(mobileDebounceTimer);
        mobileDebounceTimer = null;
        currentCandidate = null;
        hideDesktopToolbar({ immediate: true });
        hideMobileSelectionBar();
        clearBrowserSelection();
        syncMobileQuoteDock();
        return true;
      }
      dismissQuoteSelectionOverlays();
      return true;
    },
  });

  document.addEventListener("pointerup", event => {
    if (event.button !== 0 && event.pointerType === "mouse") return;
    if (event.target?.closest?.(".quote-selection-toolbar, .quote-mobile-bar, .quote-preview-popover")) return;
    if (event.pointerType === "touch") return; // 触屏交由防抖 selectionchange 统一处理，不干扰系统长按选字气泡。
    scheduleDesktopSelectionRefresh();
  });

  document.addEventListener("keyup", event => {
    if (!event.shiftKey && !["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown", "Home", "End"].includes(event.key)) return;
    queueMicrotask(() => refreshSelectionUI({ forTouch: isTouchMobileMode() }));
  });

  document.addEventListener("selectionchange", () => {
    const sel = globalThis.window?.getSelection?.();
    if (
      !sel ||
      sel.isCollapsed ||
      !String(sel.toString() || "")
        .replace(/\u200b/g, "")
        .trim()
    ) {
      cancelDesktopRefresh();
      currentCandidate = null;
      hideDesktopToolbar();
      hideMobileSelectionBar();
      syncMobileQuoteDock();
      return;
    }
    if (isTouchMobileMode()) {
      clearTimeout(mobileDebounceTimer);
      mobileDebounceTimer = setTimeout(() => {
        refreshSelectionUI({ forTouch: true });
      }, MOBILE_DEBOUNCE_MS);
    }
  });

  document.addEventListener(
    "pointerdown",
    event => {
      if (event.target?.closest?.(".quote-selection-toolbar, .quote-mobile-bar, .quote-mobile-dock")) return;
      cancelDesktopRefresh();
      hideDesktopToolbar();
    },
    { capture: true },
  );

  document.addEventListener("scroll", scheduleScrollReposition, { capture: true, passive: true });
  window.addEventListener(
    "resize",
    () => {
      scheduleScrollReposition();
      if (!hasVisibleMobileFullScreen()) hideMobileScreenDock();
    },
    { passive: true },
  );
}
