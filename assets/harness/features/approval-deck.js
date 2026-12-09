// 审批与问答卡片精简停靠层：
// 1) 为全部问答/审核卡片提供统一的右上角收起控制、多请求/多题双级步进与稳定逻辑键追踪（不因提交回执或闪断丢步骤）；
// 2) 为命令/文件审批提供 PC 顶层 fixed 拆分主按钮与手机 body 挂载单行底栏 + 底部操作表，接入 overlay-coordinator 统一 Esc 与外部点击仲裁；
// 3) 持久维护展开卡片与 38px 极简收起胶囊两个过渡槽，实现 240ms 平滑收起/展开且不破坏草稿与 DOM 焦点。

import {
  eventPathNodes, pathContainsNode, registerOverlay, resolveOverlayOwnerPaneId
} from "../core/overlay-coordinator.js";
import { element } from "../ui/dom.js";
import { icon } from "../ui/icons.js";
import { dismissMenuNode, flushClosingMenus } from "../ui/menu-parts.js";
import { closePopup } from "../ui/popup.js";

const DECK_STATES = new WeakMap();
const ACTIVE_DECK_ROOTS = new Set();
const OPEN_DECK_OVERLAYS = new Set();
// 用户要求（2026-12-07）多题问答点击当前题目选项后，从最后一次点击起计时 3 秒自动进入下一题；
// 重复点击或切换/增删多选项会重置计时，取消至未选、进入自由输入、手动翻题/收起或到达末题时取消计时。
const QUESTION_AUTO_ADVANCE_DELAY_MS = 3000;
let deckSeq = 0;

function getDeckState(root) {
  let state = DECK_STATES.get(root);
  if (!state) {
    state = {
      id: `approval-deck-menu-${++deckSeq}`,
      // 'card' -> 默认展开（下方输入框两行紧凑）
      // 'composer-focus' -> 点输入框收起（编辑区恢复 80px，点他处自动恢复 'card'）
      // 'manual-collapse' -> 手动点右上角收起（编辑区恢复 80px，点正文不误弹回）
      mode: "card",
      hadRequests: false,
      activeRequestKey: "",
      activeRequestIndex: 0,
      cachedCards: new Map(),
      questionSteps: new Map(),
      autoAdvanceTimer: null,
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

function clearQuestionAutoAdvance(state) {
  if (!state) return;
  if (state.autoAdvanceTimer !== null) {
    clearTimeout(state.autoAdvanceTimer);
    state.autoAdvanceTimer = null;
  }
  if (typeof state.autoAdvanceCleanup === "function") {
    const cleanup = state.autoAdvanceCleanup;
    state.autoAdvanceCleanup = null;
    cleanup();
  }
  state.autoAdvanceRequestKey = "";
  state.autoAdvanceStepIndex = -1;
  state.autoAdvanceCard = null;
}

function stableCardKey(card, fallbackIndex = 0) {
  return card?.remoteRequestKey || card?.remoteRequestSignature || String(fallbackIndex);
}

function ensureOverlayRegistered(root, state) {
  if (state.unregisterOverlay || typeof registerOverlay !== "function") return;
  state.unregisterOverlay = registerOverlay({
    id: state.id,
    kind: "approval-menu",
    escPriority: 15,
    getOwnerPaneId: () => resolveOverlayOwnerPaneId(root),
    isOpen: () => Boolean(state.activeOverlay),
    containsPath: (path, target) => {
      const active = state.activeOverlay;
      if (!active) return false;
      return pathContainsNode(path, active.node)
        || pathContainsNode(path, active.trigger)
        || Boolean(target && (active.node?.contains?.(target) || active.trigger?.contains?.(target)));
    },
    close: (reason = "escape", event = null, options = {}) => {
      const active = state.activeOverlay;
      if (!active) return false;
      if (reason === "escape") {
        // 若上方存在外部模态框（如二次确认框）则关闭自身但放行 Esc 给模态框
        const openDialog = typeof document !== "undefined" && typeof document.querySelector === "function"
          ? document.querySelector("dialog[open]") : null;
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
  if (state.expandedWrap && state.expandedWrap.parentNode === root
      && state.pillWrap && state.pillWrap.parentNode === root) {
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

function summarizeCardForPill(card, { isQuestion, stepIndex, stepTotal, requestIndex, requestTotal }) {
  if (isQuestion) {
    const fields = [...card.querySelectorAll(".question-field")];
    const activeField = fields[stepIndex] || fields[0];
    const title = activeField?.querySelector?.(".question-field-title, legend")?.textContent?.trim()
      || card.querySelector?.(".question-card-title")?.textContent?.trim()
      || "请回答当前问题";
    let badge = "";
    if (requestTotal > 1 && stepTotal > 1) badge = `项 ${requestIndex + 1}/${requestTotal} · 题 ${stepIndex + 1}/${stepTotal}`;
    else if (stepTotal > 1) badge = `${stepIndex + 1}/${stepTotal}`;
    else if (requestTotal > 1) badge = `${requestIndex + 1}/${requestTotal}`;
    return {
      prefix: "待回答：",
      text: title,
      badge,
      warn: false,
    };
  }
  const identity = card.querySelector?.(".approval-identity")?.textContent?.trim() || "";
  const title = card.querySelector?.(".approval-title")?.textContent?.trim()
    || card.querySelector?.("strong")?.textContent?.trim()
    || "等待你的审核确认";
  return {
    prefix: identity ? `待审核 · ${identity}：` : "待审核：",
    text: title,
    badge: requestTotal > 1 ? `${requestIndex + 1}/${requestTotal}` : "",
    warn: true,
  };
}

function renderCollapsedPill(root, state, card, meta) {
  const summary = summarizeCardForPill(card, meta);
  const bar = element("div", "approval-collapsed-pill");
  bar.setAttribute("role", "button");
  bar.tabIndex = 0;
  bar.setAttribute("aria-label", `展开${summary.prefix}${summary.text}`);

  const dot = element("span", `approval-collapsed-dot${summary.warn ? " is-warn" : ""}`);
  dot.setAttribute("aria-hidden", "true");
  const text = element("span", "approval-collapsed-text", `${summary.prefix}${summary.text}`);
  bar.append(dot, text);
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

function attachDeckHeaderControls(root, _state, card, {
  isQuestion,
  stepIndex,
  stepTotal,
  onStep,
  requestIndex,
  requestTotal,
  onRequestNav,
}) {
  card.querySelectorAll?.(".approval-deck-controls").forEach(node => node.remove());

  const controls = element("div", "approval-deck-controls");
  const hasQuestionNav = isQuestion && stepTotal > 1;
  const hasRequestNav = requestTotal > 1;

  // 并发多条待处理请求同时包含多题问答时，双级导航必须并存，绝不能因题号步进遮蔽请求切换造成死胡同。
  if (hasRequestNav) {
    if (hasQuestionNav) {
      controls.append(element("span", "approval-deck-nav-label", "项"));
    }
    controls.append(
      makeControlIconButton("chevronLeft", "上一项待处理", () => onRequestNav(-1), { disabled: requestIndex <= 0 }),
      element("span", "approval-deck-counter", `${requestIndex + 1}/${requestTotal}`),
      makeControlIconButton("chevronRight", "下一项待处理", () => onRequestNav(1), { disabled: requestIndex >= requestTotal - 1 }),
      element("span", "approval-deck-sep")
    );
  }
  if (hasQuestionNav) {
    if (hasRequestNav) {
      controls.append(element("span", "approval-deck-nav-label", "题"));
    }
    controls.append(
      makeControlIconButton("chevronLeft", "上一题", () => onStep(-1), { disabled: stepIndex <= 0 }),
      element("span", "approval-deck-counter", `${stepIndex + 1}/${stepTotal}`),
      makeControlIconButton("chevronRight", "下一题", () => onStep(1), { disabled: stepIndex >= stepTotal - 1 }),
      element("span", "approval-deck-sep")
    );
  }

  // 用户要求点击右上角收起按钮时同步收起卡片为 38px 胶囊并恢复下方 80px 编辑区，点击正文不再误弹回。
  controls.append(
    makeControlIconButton("chevron", isQuestion ? "收起问答" : "收起审核", () => {
      setApprovalPanelMode(root, "manual-collapse");
    }, { className: "approval-deck-collapse-btn" })
  );

  // 将控制栏内联合入卡片第一行右侧（零额外垂直高度开销）
  if (isQuestion) {
    // 用户要求（2026-12-07）对齐紧凑设计稿：问答卡片存在具体问题字段时隐藏冗余的「XXX 需要你回答」独立标题行，
    // 直接以当前问题行作为第一行并将步进/收起控件内联至第一行右侧；仅无问题字段（如只读无权限提示卡）保留原标题行兜底。
    const header = card.querySelector?.(".question-card-header");
    const fields = card.querySelectorAll ? [...card.querySelectorAll(".question-field")] : [];
    const activeField = fields[stepIndex] || fields[0] || null;
    if (activeField) {
      if (header) header.hidden = true;
      card.classList?.add?.("has-inline-question-row");
      const lead = card.querySelector?.(".question-card-lead");
      if (lead && lead.textContent?.trim()) {
        let row = lead.parentElement?.classList?.contains("approval-deck-lead-row") ? lead.parentElement : null;
        if (!row) {
          row = element("div", "approval-deck-top-row approval-deck-lead-row");
          lead.before(row);
          row.append(lead);
        }
        row.append(controls);
        return;
      }
      const titleAnchor = activeField.querySelector?.(".question-field-head")
        || activeField.querySelector?.(".question-field-title, legend");
      if (titleAnchor) {
        let row = titleAnchor.parentElement?.classList?.contains("approval-deck-question-row")
          ? titleAnchor.parentElement : null;
        if (!row) {
          row = element("div", "approval-deck-top-row approval-deck-question-row");
          titleAnchor.before(row);
          row.append(titleAnchor);
        }
        row.append(controls);
        return;
      }
    }
    card.classList?.remove?.("has-inline-question-row");
    if (header) {
      header.hidden = false;
      const countPill = header.querySelector?.(".question-count-pill");
      if (countPill) countPill.hidden = stepTotal > 1;
      header.classList.add("approval-deck-top-row");
      header.append(controls);
      return;
    }
  }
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
    const field = fields[i];
    const hasCheckedRadio = Boolean(field.querySelector?.("input[type=radio]:checked, .question-option.is-checked, .question-option[aria-pressed=true]"));
    const textControls = field.querySelectorAll ? [...field.querySelectorAll("textarea, input:not([type=radio]):not([type=checkbox])")] : [];
    const hasText = textControls.some(node => String(node.value ?? "").trim().length > 0);
    if (!hasCheckedRadio && !hasText) return i;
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

function findRadioInput(container) {
  if (!container) return null;
  if (container.tagName === "INPUT" && container.type === "radio") return container;
  const inputs = container.querySelectorAll ? [...container.querySelectorAll("input")] : [];
  return inputs.find(node => node.type === "radio") || null;
}

function isOptionNode(node) {
  return Boolean(node?.classList?.contains("question-option") || node?.classList?.contains("async-question-option"));
}

function isOptionDisabled(optionEl) {
  if (!optionEl) return true;
  if (optionEl.disabled || optionEl.classList?.contains("is-disabled")) return true;
  if (optionEl.getAttribute?.("aria-disabled") === "true") return true;
  const radio = findRadioInput(optionEl);
  if (radio?.disabled) return true;
  return false;
}

function isFieldOptionSelected(field) {
  if (!field) return false;
  const options = field.querySelectorAll ? [...field.querySelectorAll(".question-option, .async-question-option")] : [];
  if (options.some(opt =>
    opt.classList?.contains("is-checked")
    || opt.getAttribute?.("aria-pressed") === "true"
    || findRadioInput(opt)?.checked === true
  )) return true;
  const inputs = field.querySelectorAll ? [...field.querySelectorAll("input")] : [];
  return inputs.some(node => node.type === "radio" && node.checked === true);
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
  return [...actions.children].find(node => node !== existingNext
    && (node.type === "submit" || node.classList?.contains("ui-button--primary"))) || null;
}

function hasActiveModalOverlay() {
  if (typeof document === "undefined") return false;
  return Boolean(document.querySelector?.("dialog[open]") || document.body?.classList?.contains?.("modal-open"));
}

function scheduleQuestionAutoAdvance(card, ctx, stepIndex) {
  const { state, requestKey } = ctx;
  clearQuestionAutoAdvance(state);
  state.autoAdvanceRequestKey = requestKey;
  state.autoAdvanceStepIndex = stepIndex;
  state.autoAdvanceCard = card;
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

// 用户要求（2026-12-07）多题问答点击当前题目选项后，3 秒后自动进入下一题且从最后一次点击起重新计时；
// 通过卡片级事件委托同时覆盖三实例按钮选项与 Codex 异步单选标签，聚焦/输入自由文本框、取消至未选或手动操作立即取消计时。
function bindQuestionAutoAdvance(card) {
  if (!card || card._autoAdvanceBound || typeof card.addEventListener !== "function") return;
  card._autoAdvanceBound = true;

  const cancelIfActive = () => {
    const ctx = card._autoAdvanceContext;
    if (ctx?.state && ctx.state.activeRequestKey === ctx.requestKey) {
      clearQuestionAutoAdvance(ctx.state);
    }
  };

  const handleOptionSelection = (event, { fromChange = false } = {}) => {
    const ctx = card._autoAdvanceContext;
    if (!ctx?.state) return;
    const { state, requestKey } = ctx;
    if (state.activeRequestKey !== requestKey) return;
    const target = event?.target;
    if (!target) return;
    if (findAncestorMatching(target, card, node =>
      node.classList?.contains("approval-deck-controls")
      || node.classList?.contains("question-actions")
    )) {
      clearQuestionAutoAdvance(state);
      return;
    }
    if (findAncestorMatching(target, card, node =>
      isTextInputControl(node) || node.classList?.contains("question-secret-wrap")
    )) {
      clearQuestionAutoAdvance(state);
      return;
    }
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
    if (!optionEl) return;
    if (fromChange) {
      const radio = findRadioInput(optionEl);
      if (!radio || !radio.checked || radio.disabled) return;
    }
    if (isOptionDisabled(optionEl)) return;
    // Codex 异步 <label><input type="radio"> 在 label 点击阶段 radio.checked 可能尚未翻转，
    // 但单选按钮点击后必然处于选中状态；普通按钮选项（单选/多选/布尔）则按点击后的实际选中状态判断，避免取消唯一选项后仍误跳下一题。
    const hasEnabledRadio = Boolean(findRadioInput(optionEl));
    if (!hasEnabledRadio && !isFieldOptionSelected(activeField)) {
      clearQuestionAutoAdvance(state);
      return;
    }
    scheduleQuestionAutoAdvance(card, ctx, curStep);
  };

  card.addEventListener("click", event => handleOptionSelection(event, { fromChange: false }));
  card.addEventListener("change", event => {
    const target = event?.target;
    if (target?.tagName === "INPUT" && target.type === "radio") {
      handleOptionSelection(event, { fromChange: true });
    }
  });
  card.addEventListener("focusin", event => {
    if (findAncestorMatching(event?.target, card, node =>
      isTextInputControl(node) || node.classList?.contains("question-secret-wrap")
    )) {
      cancelIfActive();
    }
  });
  card.addEventListener("input", event => {
    if (findAncestorMatching(event?.target, card, isTextInputControl)) {
      cancelIfActive();
    }
  });
}

// 多题问答单步步进：
// - 以稳定逻辑键（remoteRequestKey）记忆步骤，提交确认/断线重连不跳回第 1 题；
// - 提交中/确认态保留原「提交中…」按钮绝不替换为「下一题」；
// - 拦截非末题的表单隐式回车提交，转为步进到下一题；
// - 非末题点击选项后从最后一次点击起 3 秒自动进入下一题；
// - 暴露 card._jumpToQuestionIndex(idx) 供三实例表单校验失败时自动定位并切回出错题。
function applyQuestionStepper(root, state, card, requestKey, request, refreshDeck) {
  const fields = [...card.querySelectorAll(".question-field")];
  const stepTotal = fields.length;
  card.classList.toggle("is-single-question", stepTotal <= 1);
  card.classList.toggle("is-multi-question", stepTotal > 1);
  if (stepTotal <= 1) {
    if (state.autoAdvanceCard === card || state.autoAdvanceRequestKey === requestKey) {
      clearQuestionAutoAdvance(state);
    }
    card._autoAdvanceContext = null;
    if (fields[0]) {
      fields[0].hidden = false;
      fields[0].classList.remove("is-step-hidden");
    }
    card.querySelector(".approval-step-next-btn")?.remove();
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

  // 暴露最新重绘钩子与自动步进上下文，避免复用表单监听闭包持有过期 requestCards / onFit
  card._refreshApprovalDeck = refreshDeck;
  card._autoAdvanceContext = { root, state, requestKey };
  bindQuestionAutoAdvance(card);

  // 允许表单校验失败时直接跳回对应出错题并聚焦输入区
  card._jumpToQuestionIndex = targetIdx => {
    clearQuestionAutoAdvance(state);
    const clamped = Math.max(0, Math.min(stepTotal - 1, Number(targetIdx) || 0));
    state.questionSteps.set(requestKey, clamped);
    card._refreshApprovalDeck?.();
    const targetField = fields[clamped];
    const focusable = targetField?.querySelector?.("textarea:not(:disabled), input:not([type=radio]):not(:disabled), button.question-option:not(:disabled)");
    focusable?.focus?.({ preventScroll: true });
  };

  // 防止 Codex 异步多题在非末题按 Enter 触发隐藏 submitBtn 的隐式提交，拦截转为推进下一题
  const asyncForm = card.querySelector?.("form.async-question-form");
  if (asyncForm && !asyncForm._stepGuardBound && typeof asyncForm.addEventListener === "function") {
    asyncForm._stepGuardBound = true;
    asyncForm.addEventListener("submit", event => {
      const cur = state.questionSteps.get(requestKey) ?? 0;
      const total = card.querySelectorAll?.(".question-field")?.length || 0;
      const submitBtn = card.querySelector?.(".question-actions button[type=submit], .question-actions .ui-button--primary:not(.approval-step-next-btn)");
      if (total > 1 && cur < total - 1 && !isQuestionCardSubmitting(card, null, submitBtn)) {
        event.preventDefault();
        event.stopImmediatePropagation();
        clearQuestionAutoAdvance(state);
        state.questionSteps.set(requestKey, cur + 1);
        card._refreshApprovalDeck?.();
      }
    }, true);
  }

  const actions = card.querySelector(".question-actions");
  if (actions) {
    const existingNext = actions.querySelector(".approval-step-next-btn");
    const submitBtn = [...actions.children].find(node => node !== existingNext
      && (node.type === "submit" || node.classList?.contains("ui-button--primary")));
    const submitting = isQuestionCardSubmitting(card, request, submitBtn);
    const isLast = stepIndex >= stepTotal - 1;
    if (isLast || submitting) {
      if (state.autoAdvanceCard === card || state.autoAdvanceRequestKey === requestKey) {
        clearQuestionAutoAdvance(state);
      }
      existingNext?.remove();
      if (submitBtn) submitBtn.hidden = false;
      // 异步多题到达末题但存在前置题为空导致提交禁用时，给出明确定位提示
      if (isLast && !submitting && asyncForm && submitBtn?.disabled) {
        const missingIdx = findFirstUnansweredFieldIndex(fields);
        const statusNode = card.querySelector?.(".async-question-status");
        if (missingIdx >= 0 && missingIdx < stepIndex && statusNode && !statusNode.textContent?.trim()) {
          statusNode.textContent = `第 ${missingIdx + 1} 题尚未回答，请点击右上角返回填写。`;
          statusNode.dataset.stepHint = "1";
        }
      } else {
        const statusNode = card.querySelector?.(".async-question-status");
        if (statusNode?.dataset?.stepHint === "1") {
          statusNode.textContent = "";
          delete statusNode.dataset.stepHint;
        }
      }
    } else {
      const statusNode = card.querySelector?.(".async-question-status");
      if (statusNode?.dataset?.stepHint === "1") {
        statusNode.textContent = "";
        delete statusNode.dataset.stepHint;
      }
      // 补齐 primary 类名（与 ui/button.js 保持一致，避免禁用悬停被 style.css:1210 置透明）；
      // 翻题为本地只读浏览，不因断线而禁用，与右上角 > 按钮行为一致。
      const nextBtn = existingNext || element("button", "ui-button ui-button--primary primary ui-button--sm approval-step-next-btn");
      nextBtn.type = "button";
      nextBtn.textContent = "下一题";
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
  const vw = typeof window !== "undefined" ? (window.innerWidth || 1280) : 1280;
  const vh = typeof window !== "undefined" ? (window.innerHeight || 800) : 800;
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
  const vw = typeof window !== "undefined" ? (window.innerWidth || 1280) : 1280;
  const vh = typeof window !== "undefined" ? (window.innerHeight || 800) : 800;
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
    if (typeof closePopup === "function") closePopup(false);

    let closed = false;
    const onOutsidePointer = event => {
      const path = typeof eventPathNodes === "function" ? eventPathNodes(event) : (event?.target ? [event.target] : []);
      const inNode = typeof pathContainsNode === "function"
        ? pathContainsNode(path, node)
        : Boolean(event?.target && node.contains?.(event.target));
      const inTrigger = typeof pathContainsNode === "function"
        ? pathContainsNode(path, trigger)
        : Boolean(event?.target && trigger.contains?.(event.target));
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
      if (!isSheet && typeof dismissMenuNode === "function") {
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

    if (!isSheet && typeof flushClosingMenus === "function") flushClosingMenus(trigger);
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
    backdrop.onclick = e => { if (e.target === backdrop) closeFn({ restoreFocus: false }); };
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
    const stillValid = isQuestion
      && state.mode === "card"
      && state.autoAdvanceCard === activeCard
      && state.autoAdvanceRequestKey === state.activeRequestKey
      && state.autoAdvanceStepIndex === stepMeta.stepIndex
      && stepMeta.stepTotal > 1
      && stepMeta.stepIndex < stepMeta.stepTotal - 1
      && !isQuestionCardSubmitting(activeCard, activeRequest, getCardSubmitButton(activeCard));
    if (!stillValid) clearQuestionAutoAdvance(state);
  }

  // 命令/文件审批 PC 拆分主按钮 & 手机单行底栏
  enhanceApprovalSplitActions(root, state, activeCard, activeRequest);
  activeCard.querySelector?.(".approval-actions")?._syncSplitDisabled?.();
  if (state.activeOverlay && (!state.activeOverlay.trigger?.isConnected || state.activeOverlay.trigger.disabled)) {
    closeApprovalDeckOverlays(root);
  }

  // 注入右上角双级步进 + 收起按钮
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
    requestIndex: activeIndex,
    requestTotal: requestCards.length,
    onRequestNav: delta => {
      clearQuestionAutoAdvance(state);
      const next = Math.max(0, Math.min(requestCards.length - 1, activeIndex + delta));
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
