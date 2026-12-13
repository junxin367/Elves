// 审批与问答卡片精简停靠层（含 OPT-023 问答布局与交互升级）：
// 1) 问答卡采用三段式吸顶吸底结构（顶部进度条+多题微步进+收起同行、题干吸顶、选项独立滚动、底栏吸底），并发多请求挂载顶部轻量切换条；
// 2) 为命令/文件审批保留原有右上角步进/收起、PC 顶层 fixed 拆分主按钮与手机 body 挂载单行底栏 + 底部操作表；
// 3) 持久维护展开卡片与收起胶囊两个过渡槽，实现平滑收起/展开且不破坏草稿、步骤记忆与 DOM 焦点。

import { eventPathNodes, pathContainsNode, registerOverlay, resolveOverlayOwnerPaneId } from "../core/overlay-coordinator.js";
import { element } from "../ui/dom.js";
import { icon } from "../ui/icons.js";
import { dismissMenuNode, flushClosingMenus } from "../ui/menu-parts.js";
import { closePopup } from "../ui/popup.js";

const DECK_STATES = new WeakMap();
const ACTIVE_DECK_ROOTS = new Set();
const OPEN_DECK_OVERLAYS = new Set();
// 用户要求（2026-12-07 / OPT-023）多题问答点击当前题目选项后，从最后一次点击起计时 3 秒自动进入下一题；
// 重复点击或切换/增删多选项会重置计时，取消至未选、滚动选项区、进入自由输入、手动翻题/收起或到达末题时取消计时。
const QUESTION_AUTO_ADVANCE_DELAY_MS = 3000;
// OPT-023：超过 6 题时顶部分段进度条降级为单条连续进度轨道，避免分段压碎难以点击。
const QUESTION_SEGMENT_BAR_MAX = 6;
// OPT-023：手机端选项区左右轻滑切题防误触阈值（避免纵向滚长选项时误翻题）。
const QUESTION_SWIPE_MIN_X = 56;
const QUESTION_SWIPE_RATIO = 1.6;
let deckSeq = 0;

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
    };
    DECK_STATES.set(root, state);
  }
  return state;
}

function syncAutoAdvanceButtonVisual(card, remainingSec = 0) {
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

function restartAutoAdvanceProgressBar(card) {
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

function clearQuestionAutoAdvance(state) {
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

function stableCardKey(card, fallbackIndex = 0) {
  return card?.remoteRequestKey || card?.remoteRequestSignature || String(fallbackIndex);
}

function ensureOverlayRegistered(root, state) {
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
    updateQuestionScrollShadows(activeCard);
    if (typeof requestAnimationFrame === "function") {
      requestAnimationFrame(() => updateQuestionScrollShadows(activeCard));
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
      if (node?.remoteRequestSignature) found.set(node.remoteRequestSignature, node);
    }
  };
  collectFrom(root.children);
  if (typeof root.querySelectorAll === "function") {
    collectFrom(root.querySelectorAll(".approval-card"));
  }
  return found;
}

export function resetApprovalPanelState(root, { notify = true, dispose = false } = {}) {
  if (!root) return;
  const state = getDeckState(root);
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

function syncDeckRootClasses(root, state) {
  if (!root?.classList) return;
  const collapsed = state.hadRequests && state.mode !== "card";
  root.classList.toggle("has-active-approval", state.hadRequests);
  root.classList.toggle("is-approval-collapsed", collapsed);
  if (state.expandedWrap?.classList) state.expandedWrap.classList.toggle("is-collapsed", collapsed);
  if (state.pillWrap?.classList) state.pillWrap.classList.toggle("is-visible", collapsed);
}

function ensureDeckShell(root, state) {
  if (state.expandedWrap && state.expandedWrap.parentNode === root && state.pillWrap && state.pillWrap.parentNode === root) {
    return;
  }
  const expandedWrap = element("div", "approval-expanded-wrap");
  const expandedInner = element("div", "approval-expanded-inner");
  expandedWrap.append(expandedInner);

  const pillWrap = element("div", "approval-pill-wrap");
  const pillInner = element("div", "approval-pill-inner");
  pillWrap.append(pillInner);

  state.expandedWrap = expandedWrap;
  state.expandedInner = expandedInner;
  state.pillWrap = pillWrap;
  state.pillInner = pillInner;
  root.replaceChildren(expandedWrap, pillWrap);
}

function makeControlIconButton(iconName, ariaLabel, onClick, { className = "approval-deck-icon-btn", disabled = false } = {}) {
  const btn = element("button", className);
  btn.type = "button";
  btn.disabled = Boolean(disabled);
  btn.title = ariaLabel;
  btn.setAttribute("aria-label", ariaLabel);
  btn.append(icon(iconName));
  btn.onclick = event => {
    event.preventDefault();
    event.stopPropagation();
    if (!btn.disabled) onClick(event);
  };
  return btn;
}

function isFieldAnswered(field) {
  if (!field) return false;
  const hasCheckedOption = Boolean(field.querySelector?.(".question-option.is-checked, .question-option[aria-pressed=true]"));
  const controls = field.querySelectorAll ? [...field.querySelectorAll("textarea, input")] : [];
  const hasText = controls.some(node => isTextInputControl(node) && String(node.value ?? "").trim().length > 0);
  return hasCheckedOption || hasText;
}

function summarizeRequestShortLabel(card, fallbackIndex = 0) {
  if (card?.classList?.contains("question-card")) {
    const raw = card.querySelector?.(".question-card-title")?.textContent?.trim() || "";
    const brand = raw.replace(/\s*需要你回答.*$/, "").trim();
    const fields = card.querySelectorAll ? [...card.querySelectorAll(".question-field")] : [];
    const suffix = fields.length > 1 ? ` · ${fields.length}题` : "";
    return `${brand || "问答"}${suffix}`;
  }
  const identity = card?.querySelector?.(".approval-identity")?.textContent?.trim() || "";
  return identity || `请求 ${fallbackIndex + 1}`;
}

function isRequestCardCompleted(card) {
  if (!card?.classList?.contains("question-card")) return false;
  const fields = card.querySelectorAll ? [...card.querySelectorAll(".question-field")] : [];
  return fields.length > 0 && fields.every(isFieldAnswered);
}

function summarizeCardForPill(card, { isQuestion, stepIndex, stepTotal, requestIndex, requestTotal }) {
  if (isQuestion) {
    const fields = [...card.querySelectorAll(".question-field")];
    const activeField = fields[stepIndex] || fields[0];
    const title =
      activeField?.querySelector?.(".question-field-title, legend")?.textContent?.trim() ||
      card.querySelector?.(".question-card-title")?.textContent?.trim() ||
      "请回答当前问题";
    // OPT-023：问答收起胶囊去掉冗余“待回答：”前缀，多题显示“已答 N/M”胶囊计数，为手机 390px 留出更多题干可见字数。
    const answeredCount = fields.filter(isFieldAnswered).length;
    let countBadge = "";
    if (stepTotal > 1) countBadge = `已答 ${answeredCount}/${stepTotal}`;
    else if (requestTotal > 1) countBadge = `项 ${requestIndex + 1}/${requestTotal}`;
    return {
      prefix: "",
      text: title,
      countBadge,
      badge: "",
      ariaPrefix: "待回答：",
      warn: false,
    };
  }
  const identity = card.querySelector?.(".approval-identity")?.textContent?.trim() || "";
  const title = card.querySelector?.(".approval-title")?.textContent?.trim() || card.querySelector?.("strong")?.textContent?.trim() || "等待你的审核确认";
  return {
    prefix: identity ? `待审核 · ${identity}：` : "待审核：",
    text: title,
    countBadge: "",
    badge: requestTotal > 1 ? `${requestIndex + 1}/${requestTotal}` : "",
    ariaPrefix: identity ? `待审核 · ${identity}：` : "待审核：",
    warn: true,
  };
}

function renderCollapsedPill(root, state, card, meta) {
  const summary = summarizeCardForPill(card, meta);
  const bar = element("div", "approval-collapsed-pill");
  bar.setAttribute("role", "button");
  bar.tabIndex = 0;
  bar.setAttribute("aria-label", `展开${summary.ariaPrefix}${summary.text}`);

  const dot = element("span", `approval-collapsed-dot${summary.warn ? " is-warn" : ""}`);
  dot.setAttribute("aria-hidden", "true");
  bar.append(dot);
  if (summary.countBadge) {
    bar.append(element("span", "approval-collapsed-count", summary.countBadge));
  }
  const text = element("span", "approval-collapsed-text", `${summary.prefix}${summary.text}`);
  bar.append(text);
  if (summary.badge) {
    bar.append(element("span", "approval-collapsed-badge", summary.badge));
  }
  const expandBtn = element("button", "approval-collapsed-expand");
  expandBtn.type = "button";
  expandBtn.setAttribute("aria-label", "展开卡片");
  expandBtn.append(icon("chevronUp"), element("span", "", "展开"));

  const expand = event => {
    event?.preventDefault?.();
    event?.stopPropagation?.();
    setApprovalPanelMode(root, "card");
  };
  bar.onclick = expand;
  bar.onkeydown = event => {
    if (event.key === "Enter" || event.key === " ") expand(event);
  };
  expandBtn.onclick = expand;
  bar.append(expandBtn);
  state.pillInner.replaceChildren(bar);
}

// OPT-023：问答卡三段式布局支持（仅选项与自由回答区域独立滚动，题干吸顶、底栏吸底，且不改变 .question-field 原父子层级）。
function ensureQuestionFieldScrollLayout(card, activeField) {
  const fields = card.querySelectorAll ? [...card.querySelectorAll(".question-field")] : [];
  for (const field of fields) {
    const head = field.querySelector?.(".question-field-head") || field.querySelector?.(".question-field-title, legend");
    let scrollWrap = [...(field.children || [])].find(node => node?.classList?.contains("question-field-scroll")) || null;
    if (!scrollWrap) {
      const movable = [...(field.children || [])].filter(node => node !== head);
      if (movable.length) {
        scrollWrap = element("div", "question-field-scroll");
        for (const child of movable) scrollWrap.append(child);
        field.append(scrollWrap);
      }
    }
    if (scrollWrap && !scrollWrap._opt023Bound && typeof scrollWrap.addEventListener === "function") {
      scrollWrap._opt023Bound = true;
      scrollWrap.addEventListener(
        "scroll",
        () => {
          updateQuestionScrollShadows(card, field);
          const ctx = card._autoAdvanceContext;
          if (ctx?.state && ctx.state.autoAdvanceTimer !== null && ctx.state.activeRequestKey === ctx.requestKey) {
            clearQuestionAutoAdvance(ctx.state);
          }
        },
        { passive: true },
      );
      // OPT-023：手机端触屏选项区左右轻滑切题（仅非鼠标主指针、按 pointerId 单指追踪、横向 >=56px 且大于纵向 1.6 倍才触发，
      // 切题后短时抑制紧随其后的合成 click，避免 Android WebView 横滑抬手误选选项）。
      let startX = 0;
      let startY = 0;
      let activePointerId = null;
      let tracking = false;
      let suppressClickUntil = 0;
      scrollWrap.addEventListener(
        "click",
        event => {
          if (suppressClickUntil && Date.now() <= suppressClickUntil) {
            event?.preventDefault?.();
            event?.stopImmediatePropagation?.();
            event?.stopPropagation?.();
          }
        },
        true,
      );
      scrollWrap.addEventListener("pointerdown", event => {
        if (event?.pointerType === "mouse") return;
        if (typeof event?.button === "number" && event.button !== 0) return;
        if (findAncestorMatching(event?.target, scrollWrap, isTextInputControl)) return;
        startX = Number(event?.clientX) || 0;
        startY = Number(event?.clientY) || 0;
        activePointerId = event?.pointerId ?? null;
        tracking = true;
      });
      scrollWrap.addEventListener("pointerup", event => {
        if (!tracking) return;
        if (activePointerId !== null && (event?.pointerId ?? null) !== activePointerId) return;
        tracking = false;
        activePointerId = null;
        const dx = (Number(event?.clientX) || 0) - startX;
        const dy = (Number(event?.clientY) || 0) - startY;
        if (Math.abs(dx) < QUESTION_SWIPE_MIN_X || Math.abs(dx) < Math.abs(dy) * QUESTION_SWIPE_RATIO) return;
        const ctx = card._autoAdvanceContext;
        if (!ctx?.state) return;
        const allFields = card.querySelectorAll ? [...card.querySelectorAll(".question-field")] : [];
        if (allFields.length <= 1) return;
        const cur = ctx.state.questionSteps.get(ctx.requestKey) ?? 0;
        const nextStep = dx < 0 ? Math.min(allFields.length - 1, cur + 1) : Math.max(0, cur - 1);
        if (nextStep === cur) return;
        suppressClickUntil = Date.now() + 260;
        clearQuestionAutoAdvance(ctx.state);
        ctx.state.questionSteps.set(ctx.requestKey, nextStep);
        card._refreshApprovalDeck?.();
      });
      scrollWrap.addEventListener("pointercancel", event => {
        if (activePointerId !== null && (event?.pointerId ?? null) !== activePointerId) return;
        tracking = false;
        activePointerId = null;
      });
      if (typeof ResizeObserver === "function" && typeof scrollWrap.getBoundingClientRect === "function") {
        const observer = new ResizeObserver(() => {
          if (!field.hidden) updateQuestionScrollShadows(card, field);
        });
        observer.observe(scrollWrap);
        scrollWrap._opt023ResizeObserver = observer;
      }
    }
  }
  updateQuestionScrollShadows(card, activeField);
  if (typeof requestAnimationFrame === "function") {
    requestAnimationFrame(() => updateQuestionScrollShadows(card, activeField));
  }
}

function updateQuestionScrollShadows(card, activeField) {
  if (!card) return;
  const field = activeField || [...(card.querySelectorAll?.(".question-field") || [])].find(node => !node.hidden) || null;
  const scrollWrap = field ? [...(field.children || [])].find(node => node?.classList?.contains("question-field-scroll")) : null;
  const head = field?.querySelector?.(".question-field-head") || field?.querySelector?.(".question-field-title, legend") || null;
  const footer = card.querySelector?.(".question-footer") || null;
  const hasTop = Boolean(scrollWrap && (scrollWrap.scrollTop || 0) > 3);
  const hasBottom = Boolean(scrollWrap && (scrollWrap.scrollHeight || 0) - (scrollWrap.clientHeight || 0) - (scrollWrap.scrollTop || 0) > 3);
  head?.classList?.toggle?.("has-scroll-top", hasTop);
  footer?.classList?.toggle?.("has-scroll-bottom", hasBottom);
}

// OPT-023：仅并发多请求时在问答卡顶部挂载横向胶囊切换条，单请求 0px 开销，消除首行双级导航挤占。
function renderQuestionRequestStrip(card, requestCards, requestIndex, onRequestJump) {
  card.querySelectorAll?.(".approval-deck-req-strip").forEach(node => node.remove());
  if (!Array.isArray(requestCards) || requestCards.length <= 1) return null;
  const strip = element("div", "approval-deck-req-strip");
  strip.append(element("span", "approval-deck-req-label", `待处理 ${requestIndex + 1}/${requestCards.length}`));
  const pills = element("div", "approval-deck-req-pills");
  pills.setAttribute("role", "tablist");
  pills.setAttribute("aria-label", "待处理请求列表");
  for (let i = 0; i < requestCards.length; i++) {
    const itemCard = requestCards[i];
    const active = i === requestIndex;
    const done = isRequestCardCompleted(itemCard);
    const pill = element("button", `approval-deck-req-pill${active ? " is-active" : ""}${done ? " is-done" : ""}`);
    pill.type = "button";
    pill.setAttribute("role", "tab");
    pill.setAttribute("aria-selected", String(active));
    pill.dataset.reqIndex = String(i);
    const dot = element("span", "approval-deck-req-dot");
    dot.setAttribute("aria-hidden", "true");
    pill.append(dot, element("span", "", `${i + 1}. ${summarizeRequestShortLabel(itemCard, i)}`));
    pill.onclick = event => {
      event.preventDefault();
      event.stopPropagation();
      if (i !== requestIndex) onRequestJump(i);
    };
    pills.append(pill);
  }
  strip.append(pills);
  return strip;
}

// OPT-023：问答卡顶部单行（分段进度条 + 右侧极简多题切题 + 收起按钮），单题也保留 1 段进度条，>6 题降级为连续轨道。
function renderQuestionTopBar(root, card, { fields, stepIndex, stepTotal, onStep, onStepJump }) {
  card.querySelectorAll?.(".approval-deck-top-bar").forEach(node => node.remove());
  const topBar = element("div", "approval-deck-top-bar");
  const segCount = Math.max(1, stepTotal);
  if (segCount > QUESTION_SEGMENT_BAR_MAX) {
    const track = element("div", "approval-deck-progress-continuous");
    track.title = `当前第 ${stepIndex + 1} / ${segCount} 题`;
    const fill = element("span", "approval-deck-progress-fill");
    if (fill.style) fill.style.width = `${Math.round(((stepIndex + 1) / segCount) * 100)}%`;
    track.append(fill);
    topBar.append(track);
  } else {
    const track = element("div", `approval-deck-progress${segCount === 1 ? " is-single-seg" : ""}`);
    track.style?.setProperty?.("--seg-count", String(segCount));
    for (let idx = 0; idx < segCount; idx++) {
      const field = fields[idx] || null;
      const answered = field ? isFieldAnswered(field) : false;
      const active = idx === stepIndex;
      const isSingle = stepTotal <= 1;
      const seg = element("button", `approval-deck-progress-seg${active ? " is-active" : ""}${answered ? " is-answered" : ""}`);
      seg.type = "button";
      seg.disabled = isSingle;
      seg.dataset.stepIndex = String(idx);
      seg.title = isSingle ? "共 1 题" : `第 ${idx + 1} 题（${answered ? "已作答" : "未作答"}）`;
      seg.setAttribute("aria-label", `第 ${idx + 1} 题`);
      if (!isSingle) {
        seg.onclick = event => {
          event.preventDefault();
          event.stopPropagation();
          if (idx !== stepIndex) onStepJump(idx);
        };
      }
      track.append(seg);
    }
    topBar.append(track);
  }

  const controls = element("div", "approval-deck-controls");
  if (stepTotal > 1) {
    controls.append(
      makeControlIconButton("chevronLeft", "上一题", () => onStep(-1), { disabled: stepIndex <= 0 }),
      element("span", "approval-deck-counter", `${stepIndex + 1}/${stepTotal}`),
      makeControlIconButton("chevronRight", "下一题", () => onStep(1), { disabled: stepIndex >= stepTotal - 1 }),
    );
  }
  controls.append(
    makeControlIconButton(
      "chevron",
      "收起问答",
      () => {
        setApprovalPanelMode(root, "manual-collapse");
      },
      { className: "approval-deck-collapse-btn" },
    ),
  );
  topBar.append(controls);
  return topBar;
}

function attachDeckHeaderControls(
  root,
  _state,
  card,
  { isQuestion, stepIndex, stepTotal, onStep, onStepJump, requestIndex, requestTotal, requestCards, onRequestNav, onRequestJump },
) {
  card.querySelectorAll?.(".approval-deck-controls").forEach(node => node.remove());

  if (isQuestion) {
    const header = card.querySelector?.(".question-card-header");
    const fields = card.querySelectorAll ? [...card.querySelectorAll(".question-field")] : [];
    const activeField = fields[stepIndex] || fields[0] || null;
    if (activeField) {
      if (header) header.hidden = true;
      card.classList?.add?.("has-inline-question-row");
      ensureQuestionFieldScrollLayout(card, activeField);
    } else {
      card.classList?.remove?.("has-inline-question-row");
      if (header) {
        header.hidden = false;
        const countPill = header.querySelector?.(".question-count-pill");
        if (countPill) countPill.hidden = stepTotal > 1;
      }
    }
    // OPT-023：统一将并发多请求顶条与「分段进度条 + 多题切题 + 收起」单行挂载在问答卡最顶部，下方题干 100% 满宽。
    const topBar = renderQuestionTopBar(root, card, { fields, stepIndex, stepTotal, onStep, onStepJump });
    const reqStrip = renderQuestionRequestStrip(card, requestCards, requestIndex, onRequestJump);
    if (reqStrip) card.prepend(reqStrip, topBar);
    else card.prepend(topBar);
    return;
  }

  // 非问答卡（命令/文件/计划等审批）：完整保留既有右上角双级步进与收起控制。
  const controls = element("div", "approval-deck-controls");
  const hasRequestNav = requestTotal > 1;
  if (hasRequestNav) {
    controls.append(
      makeControlIconButton("chevronLeft", "上一项待处理", () => onRequestNav(-1), { disabled: requestIndex <= 0 }),
      element("span", "approval-deck-counter", `${requestIndex + 1}/${requestTotal}`),
      makeControlIconButton("chevronRight", "下一项待处理", () => onRequestNav(1), { disabled: requestIndex >= requestTotal - 1 }),
      element("span", "approval-deck-sep"),
    );
  }
  controls.append(
    makeControlIconButton(
      "chevron",
      "收起审核",
      () => {
        setApprovalPanelMode(root, "manual-collapse");
      },
      { className: "approval-deck-collapse-btn" },
    ),
  );
  const identity = card.querySelector?.(".approval-identity");
  if (identity) {
    let row = identity.parentElement?.classList?.contains("approval-deck-top-row") ? identity.parentElement : null;
    if (!row) {
      row = element("div", "approval-deck-top-row approval-deck-identity-row");
      identity.before(row);
      row.append(identity);
    }
    row.append(controls);
    return;
  }
  const firstTitle = card.querySelector?.(".approval-title, strong");
  if (firstTitle) {
    let row = firstTitle.parentElement?.classList?.contains("approval-deck-top-row") ? firstTitle.parentElement : null;
    if (!row) {
      row = element("div", "approval-deck-top-row approval-deck-title-row");
      firstTitle.before(row);
      row.append(firstTitle);
    }
    row.append(controls);
    return;
  }
  let fallbackRow = card.querySelector?.(".approval-deck-fallback-row");
  if (!fallbackRow) {
    fallbackRow = element("div", "approval-deck-top-row approval-deck-fallback-row");
    card.prepend(fallbackRow);
  }
  fallbackRow.append(controls);
}

function isQuestionCardSubmitting(card, request, submitBtn) {
  if (request?.params?.submissionState || request?.params?.nativeQuestion?.state === "submitted") return true;
  if (card?.remoteReplyStatus || card?.remoteLockedControls) return true;
  const actions = card?.querySelector?.(".question-actions");
  if (actions?.children) {
    for (const btn of actions.children) {
      const text = btn?.textContent?.trim() || "";
      if (text.includes("提交中") || text.includes("跳过中")) return true;
    }
  }
  const label = submitBtn?.textContent?.trim() || "";
  return label.includes("提交中") || label.includes("跳过中");
}

function findFirstUnansweredFieldIndex(fields) {
  for (let i = 0; i < fields.length; i++) {
    if (!isFieldAnswered(fields[i])) return i;
  }
  return -1;
}

function findAncestorMatching(node, boundary, predicate) {
  let cur = node?.nodeType === 3 ? node.parentElement : node;
  while (cur) {
    if (predicate(cur)) return cur;
    if (cur === boundary) break;
    cur = cur.parentElement || cur.parentNode || null;
  }
  return null;
}

function isOptionNode(node) {
  return Boolean(node?.classList?.contains("question-option"));
}

function isOptionDisabled(optionEl) {
  if (!optionEl) return true;
  if (optionEl.disabled || optionEl.classList?.contains("is-disabled")) return true;
  if (optionEl.getAttribute?.("aria-disabled") === "true") return true;
  return false;
}

function isFieldOptionSelected(field) {
  if (!field) return false;
  const options = field.querySelectorAll ? [...field.querySelectorAll(".question-option")] : [];
  return options.some(opt => opt.classList?.contains("is-checked") || opt.getAttribute?.("aria-pressed") === "true");
}

function isTextInputControl(node) {
  if (!node) return false;
  const tag = node.tagName;
  if (tag === "TEXTAREA") return true;
  if (tag === "INPUT") {
    const type = String(node.type || "text").toLowerCase();
    return !["radio", "checkbox", "button", "submit", "reset", "hidden"].includes(type);
  }
  return false;
}

function isElementHiddenOrInert(node) {
  if (!node) return false;
  if (node.hidden === true || node.inert === true) return true;
  if (typeof node.hasAttribute === "function") {
    if (node.hasAttribute("hidden") || node.hasAttribute("inert")) return true;
  } else if (typeof node.getAttribute === "function") {
    if (node.getAttribute("hidden") !== null || node.getAttribute("inert") !== null) return true;
  }
  return false;
}

function getCardSubmitButton(card) {
  const actions = card?.querySelector?.(".question-actions");
  if (!actions?.children) return null;
  const existingNext = actions.querySelector?.(".approval-step-next-btn");
  return [...actions.children].find(node => node !== existingNext && (node.type === "submit" || node.classList?.contains("ui-button--primary"))) || null;
}

function hasActiveModalOverlay() {
  if (typeof document === "undefined") return false;
  return Boolean(document.querySelector?.("dialog[open]") || document.body?.classList?.contains?.("modal-open"));
}

function syncQuestionFooterUnansweredHint(card, fields, stepIndex, { isLast, submitting }) {
  const statusNode = card?.querySelector?.(".question-status");
  if (!statusNode) return;
  if (isLast && !submitting && fields.length > 1) {
    const missingIdx = findFirstUnansweredFieldIndex(fields);
    if (missingIdx >= 0 && missingIdx < stepIndex) {
      const currentText = statusNode.textContent?.trim() || "";
      const ownHint = statusNode.dataset?.stepHint === "1" && (!statusNode.dataset.stepHintText || currentText === statusNode.dataset.stepHintText);
      if (!currentText || ownHint) {
        // OPT-023：末题前置未作答提示精简为纯文本“第 X 题未作答”并合并在底部按钮区域最左侧，不渲染独立“去第 X 题”按钮。
        const hintText = `第 ${missingIdx + 1} 题未作答`;
        statusNode.textContent = hintText;
        statusNode.classList?.add?.("is-warn");
        if (statusNode.dataset) {
          statusNode.dataset.stepHint = "1";
          statusNode.dataset.stepHintText = hintText;
        }
      }
      return;
    }
  }
  if (statusNode.dataset?.stepHint === "1") {
    const ownText = statusNode.dataset.stepHintText || "";
    if (!ownText || statusNode.textContent === ownText) {
      statusNode.textContent = "";
    }
    statusNode.classList?.remove?.("is-warn");
    delete statusNode.dataset.stepHint;
    delete statusNode.dataset.stepHintText;
  }
}

function syncQuestionProgressAndStatus(card, state, requestKey, request) {
  if (!card) return;
  const fields = card.querySelectorAll ? [...card.querySelectorAll(".question-field")] : [];
  const stepTotal = fields.length;
  const stepIndex = stepTotal > 1 ? Math.max(0, Math.min(stepTotal - 1, state.questionSteps.get(requestKey) ?? 0)) : 0;
  const segs = card.querySelectorAll ? [...card.querySelectorAll(".approval-deck-progress-seg")] : [];
  for (let i = 0; i < segs.length; i++) {
    const answered = fields[i] ? isFieldAnswered(fields[i]) : false;
    segs[i].classList?.toggle?.("is-answered", answered);
    if (stepTotal > 1) segs[i].title = `第 ${i + 1} 题（${answered ? "已作答" : "未作答"}）`;
  }
  const activeReqPill = card.querySelector?.(".approval-deck-req-pill.is-active");
  if (activeReqPill) {
    activeReqPill.classList?.toggle?.("is-done", isRequestCardCompleted(card));
  }
  const submitBtn = getCardSubmitButton(card);
  const submitting = isQuestionCardSubmitting(card, request, submitBtn);
  syncQuestionFooterUnansweredHint(card, fields, stepIndex, {
    isLast: stepTotal > 1 && stepIndex >= stepTotal - 1,
    submitting,
  });
  const pillCount = state.pillInner?.querySelector?.(".approval-collapsed-count");
  if (pillCount && stepTotal > 1) {
    pillCount.textContent = `已答 ${fields.filter(isFieldAnswered).length}/${stepTotal}`;
  }
}

function scheduleQuestionAutoAdvance(card, ctx, stepIndex) {
  const { state, requestKey } = ctx;
  clearQuestionAutoAdvance(state);
  state.autoAdvanceRequestKey = requestKey;
  state.autoAdvanceStepIndex = stepIndex;
  state.autoAdvanceCard = card;
  state.autoAdvanceDeadline = Date.now() + QUESTION_AUTO_ADVANCE_DELAY_MS;
  restartAutoAdvanceProgressBar(card);
  // 浏览器环境下仅通过 requestAnimationFrame 刷新“下一题 (3s→2s→1s)”文案，不额外创建 setTimeout/setInterval，
  // 严格保持唯一 3000ms 计时器且零漂移。
  if (typeof requestAnimationFrame === "function") {
    const tickCountdown = () => {
      if (state.autoAdvanceTimer === null || state.autoAdvanceCard !== card) {
        state.autoAdvanceRaf = null;
        return;
      }
      const leftMs = Math.max(0, state.autoAdvanceDeadline - Date.now());
      const leftSec = Math.max(1, Math.min(3, Math.ceil(leftMs / 1000)));
      syncAutoAdvanceButtonVisual(card, leftSec);
      state.autoAdvanceRaf = requestAnimationFrame(tickCountdown);
    };
    state.autoAdvanceRaf = requestAnimationFrame(tickCountdown);
  }
  // 计时窗口内若打开任意原生模态框（dialog.showModal() 同步触发 focusin）或宿主被置为 hidden/inert，
  // 立即取消计时而非等到 3 秒到期，避免 3 秒内开关模态框回到问答卡后残余跳题；到期或取消时立即解绑。
  if (typeof document !== "undefined" && typeof document.addEventListener === "function") {
    const onGlobalFocusIn = () => {
      if (hasActiveModalOverlay() || document.hidden === true || findAncestorMatching(card, null, isElementHiddenOrInert)) {
        clearQuestionAutoAdvance(state);
      }
    };
    document.addEventListener("focusin", onGlobalFocusIn, true);
    state.autoAdvanceCleanup = () => {
      document.removeEventListener?.("focusin", onGlobalFocusIn, true);
    };
  }
  state.autoAdvanceTimer = setTimeout(() => {
    const expectedKey = state.autoAdvanceRequestKey;
    const expectedStep = state.autoAdvanceStepIndex;
    const expectedCard = state.autoAdvanceCard;
    state.autoAdvanceTimer = null;
    clearQuestionAutoAdvance(state);
    if (!state.hadRequests || state.mode !== "card") return;
    if (typeof document !== "undefined" && (document.hidden === true || hasActiveModalOverlay())) return;
    if (expectedCard !== card || card.isConnected === false) return;
    if (findAncestorMatching(card, null, isElementHiddenOrInert)) return;
    if (state.expandedInner && state.expandedInner.firstElementChild !== card) return;
    if (state.activeRequestKey !== expectedKey) return;
    const fields = card.querySelectorAll ? [...card.querySelectorAll(".question-field")] : [];
    const curStep = state.questionSteps.get(expectedKey) ?? 0;
    if (curStep !== expectedStep || curStep >= fields.length - 1) return;
    if (isQuestionCardSubmitting(card, null, getCardSubmitButton(card))) return;
    const activeField = fields[curStep];
    const activeEl = typeof document !== "undefined" ? document.activeElement : null;
    if (activeEl && isTextInputControl(activeEl) && activeField?.contains?.(activeEl)) return;
    if (!isFieldOptionSelected(activeField)) return;
    state.questionSteps.set(expectedKey, curStep + 1);
    card._refreshApprovalDeck?.();
  }, QUESTION_AUTO_ADVANCE_DELAY_MS);
}

// 用户要求（2026-12-07 / OPT-023）多题问答点击当前题目选项后，3 秒后自动进入下一题且从最后一次点击起重新计时；
// 同时通过卡片级事件委托实时刷新顶部进度条已答态与末题左侧未作答提示；聚焦/展开/输入自由文本框、滚动选项区、取消至未选或手动操作立即取消计时。
function bindQuestionAutoAdvance(card) {
  if (!card || card._autoAdvanceBound || typeof card.addEventListener !== "function") return;
  card._autoAdvanceBound = true;

  const syncProgress = () => {
    const ctx = card._autoAdvanceContext;
    if (ctx?.state) syncQuestionProgressAndStatus(card, ctx.state, ctx.requestKey, ctx.request);
  };

  const cancelIfActive = () => {
    const ctx = card._autoAdvanceContext;
    if (ctx?.state && ctx.state.activeRequestKey === ctx.requestKey) {
      clearQuestionAutoAdvance(ctx.state);
    }
  };

  const handleOptionSelection = event => {
    const ctx = card._autoAdvanceContext;
    if (!ctx?.state) return;
    const { state, requestKey } = ctx;
    if (state.activeRequestKey !== requestKey) return;
    const target = event?.target;
    if (!target) return;
    if (
      findAncestorMatching(
        target,
        card,
        node =>
          node.classList?.contains("approval-deck-controls") ||
          node.classList?.contains("approval-deck-progress") ||
          node.classList?.contains("approval-deck-req-strip") ||
          node.classList?.contains("question-actions"),
      )
    ) {
      clearQuestionAutoAdvance(state);
      return;
    }
    if (
      findAncestorMatching(
        target,
        card,
        node =>
          isTextInputControl(node) ||
          node.classList?.contains("question-secret-wrap") ||
          node.classList?.contains("question-other-trigger") ||
          node.classList?.contains("question-other-clear"),
      )
    ) {
      clearQuestionAutoAdvance(state);
      syncProgress();
      return;
    }
    syncProgress();
    if (!state.hadRequests || state.mode !== "card" || state.activeRequestKey !== requestKey) return;
    const fields = card.querySelectorAll ? [...card.querySelectorAll(".question-field")] : [];
    if (fields.length <= 1) return;
    const curStep = state.questionSteps.get(requestKey) ?? 0;
    if (curStep < 0 || curStep >= fields.length - 1) return;
    if (isQuestionCardSubmitting(card, null, getCardSubmitButton(card))) {
      clearQuestionAutoAdvance(state);
      return;
    }
    const activeField = fields[curStep];
    if (!activeField?.contains?.(target)) return;
    const optionEl = findAncestorMatching(target, activeField, isOptionNode);
    if (!optionEl || isOptionDisabled(optionEl)) return;
    if (!isFieldOptionSelected(activeField)) {
      clearQuestionAutoAdvance(state);
      return;
    }
    scheduleQuestionAutoAdvance(card, ctx, curStep);
  };

  card.addEventListener("click", handleOptionSelection);
  card.addEventListener("focusin", event => {
    if (findAncestorMatching(event?.target, card, node => isTextInputControl(node) || node.classList?.contains("question-secret-wrap"))) {
      cancelIfActive();
    }
  });
  card.addEventListener("input", event => {
    if (findAncestorMatching(event?.target, card, isTextInputControl)) {
      cancelIfActive();
      syncProgress();
    }
  });
}

// 多题问答单步步进：
// - 以稳定逻辑键（remoteRequestKey）记忆步骤，提交确认/断线重连不跳回第 1 题；
// - 提交中/确认态保留原「提交中…」按钮绝不替换为「下一题」；
// - 非末题点击选项后从最后一次点击起 3 秒自动进入下一题（底部无独立暂停按钮，主按钮自带 3s 倒计时条）；
// - 暴露 card._jumpToQuestionIndex(idx) 供三实例表单校验失败时自动定位并切回出错题。
function applyQuestionStepper(root, state, card, requestKey, request, refreshDeck) {
  const fields = [...card.querySelectorAll(".question-field")];
  const stepTotal = fields.length;
  card.classList.toggle("is-single-question", stepTotal <= 1);
  card.classList.toggle("is-multi-question", stepTotal > 1);
  // 单题与多题统一挂载进度同步上下文，确保单题勾选也能即时点亮顶部 1 段进度条与多请求胶囊已答圆点。
  card._refreshApprovalDeck = refreshDeck;
  card._autoAdvanceContext = { root, state, requestKey, request };
  bindQuestionAutoAdvance(card);

  if (stepTotal <= 1) {
    if (state.autoAdvanceCard === card || state.autoAdvanceRequestKey === requestKey) {
      clearQuestionAutoAdvance(state);
    }
    if (fields[0]) {
      fields[0].hidden = false;
      fields[0].classList.remove("is-step-hidden");
    }
    card.querySelector(".approval-step-next-btn")?.remove();
    syncQuestionFooterUnansweredHint(card, fields, 0, { isLast: true, submitting: false });
    card._jumpToQuestionIndex = null;
    return { stepIndex: 0, stepTotal };
  }

  let stepIndex = state.questionSteps.get(requestKey) ?? 0;
  stepIndex = Math.max(0, Math.min(stepTotal - 1, stepIndex));
  state.questionSteps.set(requestKey, stepIndex);

  for (const [idx, field] of fields.entries()) {
    const hidden = idx !== stepIndex;
    field.hidden = hidden;
    field.classList.toggle("is-step-hidden", hidden);
  }

  // 允许表单校验失败时直接跳回对应出错题并聚焦输入区（跳过折叠隐藏的自由输入框）
  card._jumpToQuestionIndex = targetIdx => {
    clearQuestionAutoAdvance(state);
    const clamped = Math.max(0, Math.min(stepTotal - 1, Number(targetIdx) || 0));
    state.questionSteps.set(requestKey, clamped);
    card._refreshApprovalDeck?.();
    const targetField = fields[clamped];
    const candidates = targetField?.querySelectorAll
      ? [...targetField.querySelectorAll("button.question-option:not(:disabled), textarea:not(:disabled), input:not(:disabled)")]
      : [];
    const focusable =
      candidates.find(node => !findAncestorMatching(node, targetField, anc => anc.classList?.contains("is-collapsed"))) || candidates[0] || null;
    focusable?.focus?.({ preventScroll: true });
  };

  const actions = card.querySelector(".question-actions");
  if (actions) {
    const existingNext = actions.querySelector(".approval-step-next-btn");
    const submitBtn = [...actions.children].find(node => node !== existingNext && (node.type === "submit" || node.classList?.contains("ui-button--primary")));
    const submitting = isQuestionCardSubmitting(card, request, submitBtn);
    const isLast = stepIndex >= stepTotal - 1;
    if (isLast || submitting) {
      if (state.autoAdvanceCard === card || state.autoAdvanceRequestKey === requestKey) {
        clearQuestionAutoAdvance(state);
      }
      existingNext?.remove();
      if (submitBtn) submitBtn.hidden = false;
      syncQuestionFooterUnansweredHint(card, fields, stepIndex, { isLast, submitting });
    } else {
      syncQuestionFooterUnansweredHint(card, fields, stepIndex, { isLast: false, submitting: false });
      const countingThisStep =
        state.autoAdvanceTimer !== null &&
        state.autoAdvanceCard === card &&
        state.autoAdvanceRequestKey === requestKey &&
        state.autoAdvanceStepIndex === stepIndex;
      // 补齐 primary 类名（与 ui/button.js 保持一致，避免禁用悬停被 style.css:1210 置透明）；
      // 翻题为本地只读浏览，不因断线而禁用，与顶部 > 按钮行为一致。
      const nextBtn = existingNext || element("button", "ui-button ui-button--primary primary ui-button--sm approval-step-next-btn");
      nextBtn.type = "button";
      if (!countingThisStep) {
        nextBtn.classList?.remove?.("is-auto-advancing");
        nextBtn.querySelector?.(".approval-step-auto-bar")?.remove?.();
        const labelNode = nextBtn.querySelector?.(".approval-step-next-label");
        if (labelNode) labelNode.textContent = "下一题";
        else nextBtn.textContent = "下一题";
      }
      nextBtn.setAttribute("aria-label", `进入下一题（第 ${stepIndex + 2} / ${stepTotal} 题）`);
      nextBtn.disabled = false;
      nextBtn.onclick = event => {
        event.preventDefault();
        clearQuestionAutoAdvance(state);
        state.questionSteps.set(requestKey, Math.min(stepTotal - 1, stepIndex + 1));
        refreshDeck();
      };
      if (!existingNext) actions.append(nextBtn);
      if (submitBtn) submitBtn.hidden = true;
    }
  }
  return { stepIndex, stepTotal };
}

function isTriggerVisible(trigger) {
  if (!trigger?.isConnected || trigger.disabled) return false;
  if (typeof trigger.getBoundingClientRect !== "function") return true;
  const rect = trigger.getBoundingClientRect();
  if ((rect.width || 0) <= 0 || (rect.height || 0) <= 0) return false;
  const vw = typeof window !== "undefined" ? window.innerWidth || 1280 : 1280;
  const vh = typeof window !== "undefined" ? window.innerHeight || 800 : 800;
  if (rect.bottom <= 0 || rect.top >= vh || rect.right <= 0 || rect.left >= vw) return false;
  // 长命令/变更审批卡内部纵向滚动时，一旦触发器滚出 .approval-card 裁切区即视作不可见并自动关闭浮层
  const card = trigger.closest?.(".approval-card");
  if (card && typeof card.getBoundingClientRect === "function") {
    const cRect = card.getBoundingClientRect();
    if ((cRect.width || 0) <= 0 || (cRect.height || 0) <= 0) return false;
    if (rect.bottom <= cRect.top || rect.top >= cRect.bottom || rect.right <= cRect.left || rect.left >= cRect.right) {
      return false;
    }
  }
  return true;
}

function positionSplitMenu(menu, anchorEl) {
  if (!menu || !anchorEl || typeof anchorEl.getBoundingClientRect !== "function") return false;
  const rect = anchorEl.getBoundingClientRect();
  if ((rect.width || 0) <= 0 && (rect.height || 0) <= 0) return false;
  const vw = typeof window !== "undefined" ? window.innerWidth || 1280 : 1280;
  const vh = typeof window !== "undefined" ? window.innerHeight || 800 : 800;
  const pad = 8;
  const maxW = Math.max(180, Math.min(320, vw - pad * 2));
  menu.style.maxWidth = `${maxW}px`;
  const mRect = menu.getBoundingClientRect();
  const width = mRect.width || 232;
  const height = mRect.height || 100;
  const left = Math.max(pad, Math.min(vw - pad - width, rect.right - width));
  const preferTop = rect.top - 6 - height;
  const rawTop = preferTop >= pad ? preferTop : rect.bottom + 6;
  const maxTop = Math.max(pad, vh - pad - height);
  const top = Math.max(pad, Math.min(maxTop, rawTop));
  menu.style.left = `${Math.round(left)}px`;
  menu.style.top = `${Math.round(top)}px`;
  return true;
}

// 命令/文件审批操作区差异化收口：
// PC 端为「拒绝」+「允许一次 ▾」顶层 fixed 拆分主按钮（不修改卡片 overflow 杜绝滚顶/裁切/压盖输入框）；
// 手机端为单行等高 34px「⋯」「拒绝」「允许一次」+ body 挂载底部操作表（突破 isolation:isolate 与导航层压盖）；
// 所有弹层统一注册到 overlay-coordinator 并兼容 Android 原生返回键，次级动作 100% 转发原按钮（完整保留二次确认）。
function enhanceApprovalSplitActions(root, state, card, request) {
  if (!request || !["item/commandExecution/requestApproval", "item/fileChange/requestApproval"].includes(request.method)) return;
  const actions = card.querySelector?.(".approval-actions");
  if (!actions || actions.dataset?.splitEnhanced === "1") return;

  const buttons = [...actions.children].filter(node => node.tagName === "BUTTON");
  const acceptBtn = buttons.find(btn => btn.textContent?.trim() === "允许一次");
  const declineBtn = buttons.find(btn => btn.textContent?.trim() === "拒绝");
  const secondaryBtns = buttons.filter(btn => btn !== acceptBtn && btn !== declineBtn);
  if (!acceptBtn || !secondaryBtns.length) return;

  ensureOverlayRegistered(root, state);
  actions.dataset.splitEnhanced = "1";
  actions.classList.add("approval-actions--split");

  // 隐藏原次级按钮但保留在 DOM 中，以便 updateBlockingApprovalControls 同步锁定/解锁状态
  for (const btn of secondaryBtns) {
    btn.hidden = true;
    btn.classList.add("approval-split-source-btn");
  }

  const splitWrap = element("div", "approval-split-wrap");
  acceptBtn.classList.add("approval-split-main");
  // 附带 primary 类名，防止禁用态悬停被 style.css:1210 透明规则误伤
  const caretBtn = element("button", "ui-button ui-button--primary primary ui-button--sm approval-split-caret");
  caretBtn.type = "button";
  caretBtn.setAttribute("aria-label", "更多审批选项");
  caretBtn.setAttribute("aria-haspopup", "menu");
  caretBtn.setAttribute("aria-expanded", "false");
  caretBtn.append(icon("chevron"));

  const mobileMoreBtn = element("button", "ui-button ui-button--secondary ui-button--sm approval-mobile-more-btn");
  mobileMoreBtn.type = "button";
  mobileMoreBtn.setAttribute("aria-label", "更多审批选项");
  mobileMoreBtn.append(icon("more"));

  const describeOption = label => {
    if (label.includes("本会话")) return { desc: "允许此会话后续同类操作（提交前需二次确认）", danger: false };
    if (label.includes("取消")) return { desc: "拒绝并中止当前执行轮次", danger: true };
    return { desc: "", danger: false };
  };

  const syncControlDisabled = () => {
    const allDisabled = Boolean(acceptBtn.disabled && secondaryBtns.every(btn => btn.disabled));
    caretBtn.disabled = allDisabled;
    mobileMoreBtn.disabled = allDisabled;
  };

  const buildMenuItems = (targetContainer, itemClass, onPickDone) => {
    targetContainer.replaceChildren();
    for (const srcBtn of secondaryBtns) {
      const label = srcBtn.textContent?.trim() || "";
      const { desc, danger } = describeOption(label);
      const item = element("button", `${itemClass}${danger ? " is-danger" : ""}`);
      item.type = "button";
      item.setAttribute("role", "menuitem");
      item.disabled = Boolean(srcBtn.disabled);
      item.append(element("span", "approval-split-item-title", label));
      if (desc) item.append(element("span", "approval-split-item-desc", desc));
      item.onclick = event => {
        event.preventDefault();
        event.stopPropagation();
        onPickDone();
        if (card.isConnected !== false && srcBtn.isConnected !== false && !srcBtn.disabled) srcBtn.click();
      };
      targetContainer.append(item);
    }
  };

  const openOverlayNode = ({ node, trigger, isSheet }) => {
    closeApprovalDeckOverlays(root);
    closePopup(false);

    let closed = false;
    const onOutsidePointer = event => {
      const path = eventPathNodes(event);
      const inNode = pathContainsNode(path, node);
      const inTrigger = pathContainsNode(path, trigger);
      if (inNode || inTrigger) return;
      close({ restoreFocus: false });
    };
    const onViewportShift = () => {
      // 跨 760px 断点缩放（PC ▾ 与手机 ⋯ 互换隐藏）或宿主页面隐藏（宽高归零）时，统一关闭脱节浮层
      if (!isTriggerVisible(trigger)) {
        close({ restoreFocus: false });
        return;
      }
      if (!isSheet && (!splitWrap.isConnected || !positionSplitMenu(node, splitWrap))) {
        close({ restoreFocus: false });
      }
    };
    const onNativeBack = event => {
      if (event.defaultPrevented) return;
      if (typeof document !== "undefined" && document.querySelector?.("dialog[open]")) return;
      event.preventDefault();
      event.stopImmediatePropagation?.();
      close({ restoreFocus: true });
    };

    const close = ({ restoreFocus = false, immediate = false } = {}) => {
      if (closed) return;
      closed = true;
      if (!isSheet) {
        dismissMenuNode(node, { immediate, trigger });
      } else {
        node.remove();
      }
      if (!isSheet) caretBtn.setAttribute("aria-expanded", "false");
      if (typeof document !== "undefined" && typeof document.removeEventListener === "function") {
        document.removeEventListener("pointerdown", onOutsidePointer, true);
      }
      if (typeof window !== "undefined" && typeof window.removeEventListener === "function") {
        window.removeEventListener("resize", onViewportShift);
        window.removeEventListener("scroll", onViewportShift, true);
        window.removeEventListener("elves-native-back", onNativeBack, true);
      }
      if (state.activeOverlay?.node === node) state.activeOverlay = null;
      OPEN_DECK_OVERLAYS.delete(overlayEntry);
      if (restoreFocus && trigger?.isConnected && !trigger.disabled) {
        trigger.focus?.({ preventScroll: true });
      }
    };

    if (!isSheet) flushClosingMenus(trigger);
    (document.body || root).append(node);
    if (!isSheet) {
      caretBtn.setAttribute("aria-expanded", "true");
      positionSplitMenu(node, splitWrap);
    }
    const overlayEntry = { node, trigger, close, isSheet };
    state.activeOverlay = overlayEntry;
    OPEN_DECK_OVERLAYS.add(overlayEntry);
    if (typeof document !== "undefined" && typeof document.addEventListener === "function") {
      document.addEventListener("pointerdown", onOutsidePointer, true);
    }
    if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
      window.addEventListener("resize", onViewportShift);
      window.addEventListener("scroll", onViewportShift, true);
      window.addEventListener("elves-native-back", onNativeBack, true);
    }
    return close;
  };

  caretBtn.onclick = event => {
    event.preventDefault();
    event.stopPropagation();
    syncControlDisabled();
    if (caretBtn.disabled) return;
    if (state.activeOverlay?.trigger === caretBtn) {
      closeApprovalDeckOverlays(root);
      return;
    }
    const menu = element("div", "approval-split-menu");
    menu.setAttribute("role", "menu");
    let closeFn = () => closeApprovalDeckOverlays(root);
    buildMenuItems(menu, "approval-split-item", () => closeFn({ restoreFocus: false }));
    closeFn = openOverlayNode({ node: menu, trigger: caretBtn, isSheet: false });
  };

  mobileMoreBtn.onclick = event => {
    event.preventDefault();
    event.stopPropagation();
    syncControlDisabled();
    if (mobileMoreBtn.disabled) return;
    const backdrop = element("div", "approval-mobile-sheet-backdrop");
    const sheet = element("div", "approval-mobile-sheet");
    sheet.setAttribute("role", "dialog");
    sheet.setAttribute("aria-label", "更多审批选项");
    const title = element("div", "approval-mobile-sheet-title", "更多审批选项");
    const list = element("div", "approval-mobile-sheet-list");
    let closeFn = () => closeApprovalDeckOverlays(root);
    buildMenuItems(list, "approval-mobile-sheet-opt", () => closeFn({ restoreFocus: false }));
    const cancelBtn = element("button", "ui-button ui-button--secondary ui-button--md approval-mobile-sheet-cancel", "取消");
    cancelBtn.type = "button";
    cancelBtn.onclick = () => closeFn({ restoreFocus: true });
    sheet.append(title, list, cancelBtn);
    backdrop.append(sheet);
    backdrop.onclick = e => {
      if (e.target === backdrop) closeFn({ restoreFocus: false });
    };
    closeFn = openOverlayNode({ node: backdrop, trigger: mobileMoreBtn, isSheet: true });
  };

  splitWrap.append(acceptBtn, caretBtn);
  actions.prepend(mobileMoreBtn);
  if (declineBtn) {
    declineBtn.classList.add("approval-split-decline");
    actions.append(declineBtn);
  }
  actions.append(splitWrap);
  syncControlDisabled();
  actions._syncSplitDisabled = syncControlDisabled;
}

export function applyCompactApprovalDeck(root, cards, requests, { onFit = null, onCardActivated = null } = {}) {
  if (!root) return;
  const state = getDeckState(root);
  const requestCards = (cards || []).filter(node => node?.classList?.contains("approval-card"));
  const list = Array.isArray(requests) ? requests : [];

  if (!requestCards.length) {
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

  ensureOverlayRegistered(root, state);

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

  const newlyAppeared = !state.hadRequests;
  state.hadRequests = true;
  ACTIVE_DECK_ROOTS.add(root);
  if (newlyAppeared) state.mode = "card";

  const prevActiveKey = state.activeRequestKey;
  let activeIndex = state.activeRequestIndex;
  if (state.activeRequestKey) {
    const matched = requestCards.findIndex((card, i) => stableCardKey(card, i) === state.activeRequestKey);
    if (matched >= 0) activeIndex = matched;
  }
  activeIndex = Math.max(0, Math.min(requestCards.length - 1, activeIndex));
  state.activeRequestIndex = activeIndex;
  const activeCard = requestCards[activeIndex];
  const activeRequest = list[activeIndex] || list[0] || null;
  const nextActiveKey = stableCardKey(activeCard, activeIndex);
  const prevActiveCard = state.expandedInner?.firstElementChild || null;
  if ((prevActiveKey && prevActiveKey !== nextActiveKey) || (prevActiveCard && prevActiveCard !== activeCard)) {
    closeApprovalDeckOverlays(root);
  }
  state.activeRequestKey = nextActiveKey;

  const isQuestion = activeCard.classList.contains("question-card");
  root.classList.toggle("has-active-question", isQuestion);

  ensureDeckShell(root, state);

  const rerenderActive = () => {
    closeApprovalDeckOverlays(root);
    applyCompactApprovalDeck(root, requestCards, list, { onFit, onCardActivated });
    onCardActivated?.(root);
    onFit?.();
  };

  // 多题问答单步步进
  const stepMeta = isQuestion
    ? applyQuestionStepper(root, state, activeCard, state.activeRequestKey, activeRequest, rerenderActive)
    : { stepIndex: 0, stepTotal: 0 };

  // 若待执行的自动跳题计时不再匹配当前活跃卡片/题号/展开状态，立即取消，防止误跳过新题目
  if (state.autoAdvanceTimer !== null) {
    const stillValid =
      isQuestion &&
      state.mode === "card" &&
      state.autoAdvanceCard === activeCard &&
      state.autoAdvanceRequestKey === state.activeRequestKey &&
      state.autoAdvanceStepIndex === stepMeta.stepIndex &&
      stepMeta.stepTotal > 1 &&
      stepMeta.stepIndex < stepMeta.stepTotal - 1 &&
      !isQuestionCardSubmitting(activeCard, activeRequest, getCardSubmitButton(activeCard));
    if (!stillValid) clearQuestionAutoAdvance(state);
  }

  // 命令/文件审批 PC 拆分主按钮 & 手机单行底栏
  enhanceApprovalSplitActions(root, state, activeCard, activeRequest);
  activeCard.querySelector?.(".approval-actions")?._syncSplitDisabled?.();
  if (state.activeOverlay && (!state.activeOverlay.trigger?.isConnected || state.activeOverlay.trigger.disabled)) {
    closeApprovalDeckOverlays(root);
  }

  // 注入顶部进度/多请求控制栏（问答卡）或右上角双级步进与收起按钮（审核卡）
  attachDeckHeaderControls(root, state, activeCard, {
    isQuestion,
    stepIndex: stepMeta.stepIndex,
    stepTotal: stepMeta.stepTotal,
    onStep: delta => {
      clearQuestionAutoAdvance(state);
      const next = Math.max(0, Math.min(stepMeta.stepTotal - 1, stepMeta.stepIndex + delta));
      state.questionSteps.set(state.activeRequestKey, next);
      rerenderActive();
    },
    onStepJump: targetStep => {
      clearQuestionAutoAdvance(state);
      const next = Math.max(0, Math.min(stepMeta.stepTotal - 1, Number(targetStep) || 0));
      state.questionSteps.set(state.activeRequestKey, next);
      rerenderActive();
    },
    requestIndex: activeIndex,
    requestTotal: requestCards.length,
    requestCards,
    onRequestNav: delta => {
      clearQuestionAutoAdvance(state);
      const next = Math.max(0, Math.min(requestCards.length - 1, activeIndex + delta));
      state.activeRequestIndex = next;
      state.activeRequestKey = stableCardKey(requestCards[next], next);
      rerenderActive();
    },
    onRequestJump: targetReq => {
      clearQuestionAutoAdvance(state);
      const next = Math.max(0, Math.min(requestCards.length - 1, Number(targetReq) || 0));
      state.activeRequestIndex = next;
      state.activeRequestKey = stableCardKey(requestCards[next], next);
      rerenderActive();
    },
  });

  if (state.expandedInner.firstElementChild !== activeCard || state.expandedInner.childElementCount !== 1) {
    state.expandedInner.replaceChildren(activeCard);
  }

  renderCollapsedPill(root, state, activeCard, {
    isQuestion,
    stepIndex: stepMeta.stepIndex,
    stepTotal: stepMeta.stepTotal,
    requestIndex: activeIndex,
    requestTotal: requestCards.length,
  });

  syncDeckRootClasses(root, state);
  root._onApprovalPanelChange?.({
    hasRequests: true,
    isQuestion,
    mode: state.mode,
    changed: newlyAppeared,
  });
}
