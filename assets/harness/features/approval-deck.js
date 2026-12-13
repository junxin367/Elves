// 审批与问答卡片首屏轻量状态门面（ARCH-R38 / D20=A）：
// 首屏仅保留面板状态、焦点/浮层清理、自动跳题取消与空态同步清空；
// 重型交互渲染（OPT-023 问答三段式布局、多题步进、并发切换条、拆分主按钮等）位于按需模块 approval-deck-render.js，
// 仅在会话存在待处理审批或问答请求时经 core/lazy-page.js 的 loadDeferredModule 延迟加载。

import { loadDeferredModule } from "../core/lazy-page.js";
import { pathContainsNode, registerOverlay, resolveOverlayOwnerPaneId } from "../core/overlay-coordinator.js";
import { createButton } from "../ui/button.js";
import { element } from "../ui/dom.js";
import { notice } from "../ui/notice.js";

const DECK_STATES = new WeakMap();
const ACTIVE_DECK_ROOTS = new Set();
const OPEN_DECK_OVERLAYS = new Set();
const DECK_RENDERER_MODULE_PATH = "/features/approval-deck-render.js";
const LOAD_ERROR_MESSAGE = "审批与问答卡片加载失败，请重试。";
const RETRY_EXHAUSTED_MESSAGE = "页面模块多次加载失败，请刷新页面后重试。";

let deckSeq = 0;
let deckRenderer = null;
let retryExhaustedNotified = false;

function isRetryExhaustedError(error) {
  return error?.code === "DEFERRED_MODULE_RETRY_EXHAUSTED" || error?.message === RETRY_EXHAUSTED_MESSAGE;
}

function getDeckState(root) {
  let state = DECK_STATES.get(root);
  if (!state) {
    state = {
      id: `approval-deck-menu-${++deckSeq}`,
      // 'card' -> 默认展开（下方输入框两行紧凑）
      // 'composer-focus' -> 点输入框收起（编辑区恢复 80px，点他处自动恢复 'card'）
      // 'manual-collapse' -> 手动点顶部收起（编辑区恢复 80px，点正文不误弹回）
      mode: "card",
      hadRequests: false,
      activeRequestKey: "",
      activeRequestIndex: 0,
      cachedCards: new Map(),
      questionSteps: new Map(),
      autoAdvanceTimer: null,
      autoAdvanceRaf: null,
      autoAdvanceDeadline: 0,
      autoAdvanceCleanup: null,
      autoAdvanceRequestKey: "",
      autoAdvanceStepIndex: -1,
      autoAdvanceCard: null,
      activeOverlay: null, // { node, trigger, close, isSheet }
      unregisterOverlay: null,
      expandedWrap: null,
      expandedInner: null,
      pillWrap: null,
      pillInner: null,
      renderGeneration: 0,
      pendingRender: null,
    };
    DECK_STATES.set(root, state);
  }
  return state;
}

export function registerDeckOverlay(overlayEntry) {
  if (overlayEntry) OPEN_DECK_OVERLAYS.add(overlayEntry);
}

export function unregisterDeckOverlay(overlayEntry) {
  if (overlayEntry) OPEN_DECK_OVERLAYS.delete(overlayEntry);
}

export function syncAutoAdvanceButtonVisual(card, remainingSec = 0) {
  const nextBtn = card?.querySelector?.(".approval-step-next-btn");
  if (!nextBtn) return;
  const active = remainingSec > 0;
  nextBtn.classList?.toggle?.("is-auto-advancing", active);
  const labelNode = nextBtn.querySelector?.(".approval-step-next-label");
  const nextText = active ? `下一题 (${remainingSec}s)` : "下一题";
  if (labelNode) {
    labelNode.textContent = nextText;
  } else {
    nextBtn.textContent = nextText;
  }
  const existingBar = nextBtn.querySelector?.(".approval-step-auto-bar");
  if (!active) {
    existingBar?.remove?.();
  }
}

export function restartAutoAdvanceProgressBar(card) {
  const nextBtn = card?.querySelector?.(".approval-step-next-btn");
  if (!nextBtn) return;
  nextBtn.classList?.add?.("is-auto-advancing");
  let labelNode = nextBtn.querySelector?.(".approval-step-next-label");
  if (!labelNode) {
    labelNode = element("span", "approval-step-next-label", "下一题 (3s)");
    nextBtn.replaceChildren?.(labelNode);
  } else {
    labelNode.textContent = "下一题 (3s)";
  }
  nextBtn.querySelector?.(".approval-step-auto-bar")?.remove?.();
  const bar = element("span", "approval-step-auto-bar");
  bar.setAttribute("aria-hidden", "true");
  nextBtn.append?.(bar);
}

export function clearQuestionAutoAdvance(state) {
  if (!state) return;
  const prevCard = state.autoAdvanceCard;
  if (state.autoAdvanceTimer !== null) {
    clearTimeout(state.autoAdvanceTimer);
    state.autoAdvanceTimer = null;
  }
  if (state.autoAdvanceRaf !== null && typeof cancelAnimationFrame === "function") {
    cancelAnimationFrame(state.autoAdvanceRaf);
    state.autoAdvanceRaf = null;
  }
  state.autoAdvanceDeadline = 0;
  if (typeof state.autoAdvanceCleanup === "function") {
    const cleanup = state.autoAdvanceCleanup;
    state.autoAdvanceCleanup = null;
    cleanup();
  }
  state.autoAdvanceRequestKey = "";
  state.autoAdvanceStepIndex = -1;
  state.autoAdvanceCard = null;
  if (prevCard) syncAutoAdvanceButtonVisual(prevCard, 0);
}

export function stableCardKey(card, fallbackIndex = 0) {
  return card?.remoteRequestKey || card?.remoteRequestSignature || String(fallbackIndex);
}

export function ensureOverlayRegistered(root, state) {
  if (state.unregisterOverlay) return;
  state.unregisterOverlay = registerOverlay({
    id: state.id,
    kind: "approval-menu",
    escPriority: 15,
    getOwnerPaneId: () => resolveOverlayOwnerPaneId(root),
    isOpen: () => Boolean(state.activeOverlay),
    containsPath: (path, target) => {
      const active = state.activeOverlay;
      if (!active) return false;
      return (
        pathContainsNode(path, active.node) ||
        pathContainsNode(path, active.trigger) ||
        Boolean(target && (active.node?.contains?.(target) || active.trigger?.contains?.(target)))
      );
    },
    close: (reason = "escape", event = null, options = {}) => {
      const active = state.activeOverlay;
      if (!active) return false;
      if (reason === "escape") {
        // 若上方存在外部模态框（如二次确认框）则关闭自身但放行 Esc 给模态框
        const openDialog = typeof document !== "undefined" && typeof document.querySelector === "function" ? document.querySelector("dialog[open]") : null;
        if (openDialog) {
          active.close({ restoreFocus: false });
          return false;
        }
        event?.preventDefault?.();
        if (options?.capture) event?.stopImmediatePropagation?.();
        else event?.stopPropagation?.();
        active.close({ restoreFocus: true });
        return true;
      }
      active.close({ restoreFocus: false });
      return true;
    },
  });
}

export function closeApprovalDeckOverlays(root, { restoreFocus = false } = {}) {
  if (!root) return false;
  const state = DECK_STATES.get(root);
  if (!state?.activeOverlay) return false;
  state.activeOverlay.close({ restoreFocus });
  return true;
}

// 供主导航切页（workspace.hidden = true）等宿主级可见性切换统一关闭全部面板上挂载的审批浮层
export function closeAllApprovalDeckOverlays({ restoreFocus = false } = {}) {
  if (!OPEN_DECK_OVERLAYS.size) return false;
  for (const overlay of [...OPEN_DECK_OVERLAYS]) {
    overlay.close?.({ restoreFocus });
  }
  return true;
}

// 供主导航切离会话页时统一复位所有处于 composer-focus 的审批/问答面板，与侧边标签 onHidden 保持一致
export function restoreAllComposerFocusApprovalDecks() {
  let restored = false;
  for (const root of [...ACTIVE_DECK_ROOTS]) {
    const state = DECK_STATES.get(root);
    if (!state?.hadRequests || state.mode !== "composer-focus") continue;
    setApprovalPanelMode(root, "card");
    restored = true;
  }
  return restored;
}

// 供侧边标签隐藏、页面切后台或主导航切离会话页时取消待执行的 3 秒自动跳题，防止在不可见状态下后台静默跳题。
export function cancelQuestionAutoAdvance(root) {
  if (!root) return false;
  const state = DECK_STATES.get(root);
  if (!state || state.autoAdvanceTimer === null) return false;
  clearQuestionAutoAdvance(state);
  return true;
}

export function cancelAllQuestionAutoAdvance() {
  let cancelled = false;
  for (const root of [...ACTIVE_DECK_ROOTS]) {
    if (cancelQuestionAutoAdvance(root)) cancelled = true;
  }
  return cancelled;
}

export function getApprovalPanelMode(root) {
  return root ? getDeckState(root).mode : "card";
}

export function hasActiveApprovalRequests(root) {
  return Boolean(root && getDeckState(root).hadRequests);
}

// 供排队消息「编辑消息」、定时消息「编辑」、失败草稿「恢复输入」等外部显式编辑入口调用：
// 若当前有展开态审批/问答卡（card）压紧输入框，先切至 composer-focus 恢复 80px 编辑区，再聚焦输入，避免困在 24px 紧凑框并首字踢焦；
// 已处于 manual-collapse 或无请求时不改变原状态。
export function expandComposerForApprovalEditing(root) {
  if (!root || !hasActiveApprovalRequests(root)) return false;
  if (getApprovalPanelMode(root) === "card") {
    setApprovalPanelMode(root, "composer-focus");
    return true;
  }
  return false;
}

export function setApprovalPanelMode(root, nextMode, { silent = false } = {}) {
  if (!root) return "card";
  const state = getDeckState(root);
  const normalized = ["card", "composer-focus", "manual-collapse"].includes(nextMode) ? nextMode : "card";
  const changed = state.mode !== normalized;
  state.mode = normalized;
  if (normalized !== "card") {
    clearQuestionAutoAdvance(state);
    closeApprovalDeckOverlays(root);
  }
  syncDeckRootClasses(root, state);
  if (normalized === "card" && state.expandedInner?.firstElementChild?.classList?.contains?.("question-card")) {
    const activeCard = state.expandedInner.firstElementChild;
    deckRenderer?.updateQuestionScrollShadows?.(activeCard);
    if (typeof requestAnimationFrame === "function") {
      requestAnimationFrame(() => deckRenderer?.updateQuestionScrollShadows?.(activeCard));
    }
  }
  if (!silent && (changed || normalized === "card")) {
    root._onApprovalPanelChange?.({
      hasRequests: state.hadRequests,
      isQuestion: root.classList?.contains("has-active-question") === true,
      mode: state.mode,
      changed,
    });
  }
  return state.mode;
}

export function collectExistingApprovalCards(root) {
  const found = new Map();
  if (!root) return found;
  const state = DECK_STATES.get(root);
  if (state?.cachedCards) {
    for (const card of state.cachedCards.values()) {
      if (card?.remoteRequestSignature) found.set(card.remoteRequestSignature, card);
    }
  }
  const collectFrom = list => {
    if (!list) return;
    for (const node of list) {
      if (node?.classList?.contains("approval-card") && node.remoteRequestSignature) {
        found.set(node.remoteRequestSignature, node);
      }
    }
  };
  collectFrom(root.children);
  collectFrom(root.querySelectorAll?.(".approval-card"));
  return found;
}

export function resetApprovalPanelState(root, { notify = true, dispose = false } = {}) {
  if (!root) return;
  const state = getDeckState(root);
  state.renderGeneration += 1;
  state.pendingRender = null;
  clearQuestionAutoAdvance(state);
  closeApprovalDeckOverlays(root);
  if (dispose && state.unregisterOverlay) {
    state.unregisterOverlay();
    state.unregisterOverlay = null;
  }
  state.mode = "card";
  state.hadRequests = false;
  ACTIVE_DECK_ROOTS.delete(root);
  state.activeRequestKey = "";
  state.activeRequestIndex = 0;
  state.cachedCards.clear();
  state.questionSteps.clear();
  state.expandedWrap = null;
  state.expandedInner = null;
  state.pillWrap = null;
  state.pillInner = null;
  root.classList?.remove?.("has-active-approval", "is-approval-collapsed", "has-active-question", "has-question-card", "multiple-requests");
  root.replaceChildren?.();
  if (notify) {
    root._onApprovalPanelChange?.({
      hasRequests: false,
      isQuestion: false,
      mode: "card",
      changed: true,
    });
  }
}

export function syncDeckRootClasses(root, state) {
  if (!root?.classList) return;
  const collapsed = state.hadRequests && state.mode !== "card";
  root.classList.toggle("has-active-approval", state.hadRequests);
  root.classList.toggle("is-approval-collapsed", collapsed);
  if (state.expandedWrap?.classList) state.expandedWrap.classList.toggle("is-collapsed", collapsed);
  if (state.pillWrap?.classList) state.pillWrap.classList.toggle("is-visible", collapsed);
}

export function preloadApprovalDeckRenderer() {
  if (deckRenderer) return Promise.resolve(deckRenderer);
  return loadDeferredModule(
    "approval-deck-render",
    retry => (retry > 0 ? import(`./approval-deck-render.js?retry=${retry}`) : import("./approval-deck-render.js")),
    { preloadDeps: [DECK_RENDERER_MODULE_PATH] },
  ).then(mod => {
    deckRenderer = mod;
    return mod;
  });
}

function renderDeferredDeckErrorCard(root, pending, exhausted) {
  const card = element("section", "approval-card approval-deck-load-error");
  card.setAttribute("role", "status");
  card.append(element("p", "muted", exhausted ? RETRY_EXHAUSTED_MESSAGE : LOAD_ERROR_MESSAGE));
  const actions = element("div", "approval-actions");
  if (exhausted) {
    actions.append(
      createButton({
        label: "刷新页面",
        accessibleLabel: "刷新页面重试加载审批与问答卡片",
        variant: "secondary",
        onClick: () => {
          if (typeof location !== "undefined" && typeof location.reload === "function") location.reload();
        },
      }),
    );
  } else {
    actions.append(
      createButton({
        label: "重试",
        accessibleLabel: "重试加载审批与问答卡片",
        variant: "secondary",
        onClick: () => {
          applyCompactApprovalDeck(root, pending.cards, pending.requests, {
            onFit: pending.onFit,
            onCardActivated: pending.onCardActivated,
          });
        },
      }),
    );
  }
  card.append(actions);
  root.replaceChildren?.(card);
}

export function applyCompactApprovalDeck(root, cards, requests, { onFit = null, onCardActivated = null } = {}) {
  if (!root) return;
  const state = getDeckState(root);
  const requestCards = (cards || []).filter(node => node?.classList?.contains("approval-card"));
  const list = Array.isArray(requests) ? requests : [];
  const generation = ++state.renderGeneration;

  if (!requestCards.length) {
    state.pendingRender = null;
    clearQuestionAutoAdvance(state);
    closeApprovalDeckOverlays(root);
    const hadBefore = state.hadRequests;
    state.hadRequests = false;
    ACTIVE_DECK_ROOTS.delete(root);
    state.mode = "card";
    state.activeRequestKey = "";
    state.activeRequestIndex = 0;
    state.cachedCards.clear();
    state.questionSteps.clear();
    root.classList.remove("has-active-approval", "is-approval-collapsed", "has-active-question");
    root.replaceChildren();
    state.expandedWrap = null;
    state.expandedInner = null;
    state.pillWrap = null;
    state.pillInner = null;
    if (hadBefore || root._onApprovalPanelChange) {
      root._onApprovalPanelChange?.({
        hasRequests: false,
        isQuestion: false,
        mode: "card",
        changed: hadBefore,
      });
    }
    return;
  }

  // 以稳定逻辑键缓存卡片与题号步骤，避免提交确认（submissionState/nativeQuestion.state）或网络闪断重置当前步骤
  state.cachedCards.clear();
  const validKeys = new Set();
  for (let i = 0; i < requestCards.length; i++) {
    const key = stableCardKey(requestCards[i], i);
    state.cachedCards.set(key, requestCards[i]);
    validKeys.add(key);
  }
  for (const stepKey of [...state.questionSteps.keys()]) {
    if (!validKeys.has(stepKey)) state.questionSteps.delete(stepKey);
  }

  if (deckRenderer) {
    const newlyAppeared = !state.hadRequests;
    state.hadRequests = true;
    ACTIVE_DECK_ROOTS.add(root);
    if (newlyAppeared) state.mode = "card";
    state.pendingRender = null;
    deckRenderer.renderCompactApprovalDeck(root, state, requestCards, list, { onFit, onCardActivated, newlyAppeared });
    return;
  }

  // 渲染器尚未就绪前不提前置位 hadRequests，避免加载中或失败/耗尽态误将输入框压紧并踢焦，
  // 且失败时不清空 _paneApprovalSignature，避免每次输入触发循环重试与重复弹错。
  const pending = {
    generation,
    cards: requestCards,
    requests: list,
    onFit,
    onCardActivated,
    scrollTop: root.scrollTop,
  };
  state.pendingRender = pending;

  void preloadApprovalDeckRenderer()
    .then(renderer => {
      if (state.pendingRender?.generation !== generation) return;
      state.pendingRender = null;
      const newlyAppeared = !state.hadRequests;
      state.hadRequests = true;
      ACTIVE_DECK_ROOTS.add(root);
      if (newlyAppeared) state.mode = "card";
      renderer.renderCompactApprovalDeck(root, state, pending.cards, pending.requests, {
        onFit: pending.onFit,
        onCardActivated: pending.onCardActivated,
        newlyAppeared,
      });
      if (typeof pending.scrollTop === "number") root.scrollTop = pending.scrollTop;
      pending.onCardActivated?.(root);
      pending.onFit?.();
    })
    .catch(error => {
      if (state.pendingRender?.generation !== generation) return;
      state.pendingRender = null;
      state.hadRequests = false;
      ACTIVE_DECK_ROOTS.delete(root);
      root.classList?.remove?.("has-active-approval", "is-approval-collapsed", "has-active-question");
      const exhausted = isRetryExhaustedError(error);
      if (exhausted) {
        if (!retryExhaustedNotified) {
          retryExhaustedNotified = true;
          notice(RETRY_EXHAUSTED_MESSAGE, true);
        }
      } else {
        notice(LOAD_ERROR_MESSAGE, true);
      }
      renderDeferredDeckErrorCard(root, pending, exhausted);
      pending.onFit?.();
    });
}
