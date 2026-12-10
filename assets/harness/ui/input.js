// 统一单行输入、带后置动作输入、搜索输入与带单位后缀数字输入组件：遵循根 DESIGN.md 普通单行 Input 尺寸档位、内边距、单圈 1px 内描边与第 12.1 / 56.1 条图标容器规范。
// 仅依赖 ui/ 层内部模块，不引用 core/ 或 features/；外层 Flex 容器承载边框、状态与内嵌后缀/后置动作图标，避免在输入框外拼接零散单位文本或用绝对定位拼边距。

import { element } from "./dom.js";
import { icon } from "./icons.js";

// 高度与宽度档位对应 DESIGN.md 普通单行 Input 规范：
// 高度 32px / 36px（默认）/ 40px；标准宽度 80 / 100（默认）/ 120 / 160 / 200 / 240px，最小宽 60px；
// 左右内边距与定宽在 360px～760px 视口区间按统一算法连续线性收缩（宽度 100%→75%、内边距 10px→5px），与 style.css 的 --ui-narrow-unit / --ui-control-pad-x 同步核对。
export const INPUT_HEIGHTS = Object.freeze({ sm: 32, md: 36, lg: 40 });
export const INPUT_WIDTHS = Object.freeze([80, 100, 120, 160, 200, 240]);
export const INPUT_SIZES = Object.freeze(["sm", "md", "lg"]);

function normalizeUnitSize(size) {
  return INPUT_SIZES.includes(size) ? size : "md";
}

function joinUnitClasses(existing = "", tokens = []) {
  const seen = new Set();
  const ordered = [];
  for (const raw of `${existing} ${tokens.join(" ")}`.split(/\s+/)) {
    if (!raw || seen.has(raw)) continue;
    seen.add(raw);
    ordered.push(raw);
  }
  return ordered.join(" ");
}

function createUnitNode(tag, className = "", text = undefined) {
  if (typeof element === "function") return element(tag, className, text);
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text != null) node.textContent = text;
  return node;
}

function setUnitAttr(node, name, value) {
  if (typeof node?.setAttribute === "function") node.setAttribute(name, value);
}

function applyUnitWidthStyle(node, width) {
  if (!node?.style || width == null || width === "") return;
  const pixelValue = typeof width === "number" && Number.isFinite(width)
    ? width
    : typeof width === "string"
      ? (() => {
        const match = width.trim().match(/^(\d+(?:\.\d+)?)px$/i);
        return match ? Number(match[1]) : null;
      })()
      : null;
  const resolved = pixelValue != null ? `${pixelValue}px` : String(width);
  if (typeof node.style.setProperty === "function") {
    node.style.setProperty("--ui-input-width", resolved);
    // 像素定宽统一接入 360px～760px 视口连续线性收缩公式（100%→75%），百分比或 auto 保持容器弹性宽度。
    if (pixelValue != null) {
      node.style.setProperty("--ui-input-responsive-width", `calc(${pixelValue} * var(--ui-narrow-unit, 1px))`);
    } else if (typeof node.style.removeProperty === "function") {
      node.style.removeProperty("--ui-input-responsive-width");
    }
  } else {
    node.style.width = resolved;
  }
}

function bindUnitFocusForward(wrap, input) {
  if (!wrap || !input || wrap.dataset?.uiUnitBound === "true") return;
  if (wrap.dataset) wrap.dataset.uiUnitBound = "true";
  const handler = event => {
    if (!input.isConnected || input.disabled || event?.target === input) return;
    if (typeof event?.preventDefault === "function") event.preventDefault();
    input.focus?.({ preventScroll: true });
  };
  if (typeof wrap.addEventListener === "function") wrap.addEventListener("pointerdown", handler);
  else wrap.onpointerdown = handler;
}

/**
 * 为已存在的静态 HTML 带单位后缀容器补齐统一 .ui-input-unit 类名、尺寸档位与点击后缀聚焦行为。
 */
export function applyUnitInput(wrap, {
  size = "md",
  width = null,
  compact = false,
  className = "",
  inputClassName = "",
  unitClassName = "",
} = {}) {
  if (!wrap) return null;
  const safeSize = normalizeUnitSize(size);
  const existing = String(wrap.className || "")
    .split(/\s+/)
    .filter(token => token && !token.startsWith("ui-input-unit--") && token !== "ui-input-unit");
  wrap.className = joinUnitClasses(existing.join(" "), [
    "ui-input-unit",
    `ui-input-unit--${safeSize}`,
    ...(compact ? ["ui-input-unit--compact"] : []),
    ...(className ? [className] : []),
  ]);
  applyUnitWidthStyle(wrap, width);
  const input = (typeof wrap.querySelector === "function" ? wrap.querySelector("input") : null)
    || (wrap.children || []).find(child => String(child?.tagName || child?.tag || "").toLowerCase() === "input") || null;
  const suffix = typeof wrap.querySelector === "function"
    ? wrap.querySelector(".ui-input-unit-suffix") || wrap.querySelector("span")
    : (wrap.children || []).find(child => child !== input) || null;
  if (input) {
    input.className = joinUnitClasses(input.className || "", ["ui-input-unit-field", inputClassName]);
  }
  if (suffix) {
    suffix.className = joinUnitClasses(suffix.className || "", ["ui-input-unit-suffix", unitClassName]);
    setUnitAttr(suffix, "aria-hidden", "true");
  }
  bindUnitFocusForward(wrap, input);
  return { wrap, input, suffix };
}

/**
 * 创建符合 DESIGN.md 的统一带单位后缀数字输入框，也可直接包裹已创建的 <input> 节点。
 */
export function createUnitInput({
  input: existingInput = null,
  id = "",
  ariaLabel = "",
  ariaDescribedBy = "",
  min = null,
  max = null,
  step = "1",
  value = null,
  placeholder = "",
  unit = "",
  size = "md",
  width = null,
  compact = false,
  disabled = false,
  inputMode = "numeric",
  className = "",
  inputClassName = "",
  unitClassName = "",
} = {}) {
  const safeSize = normalizeUnitSize(size);
  const wrap = createUnitNode("span", joinUnitClasses("", [
    "ui-input-unit",
    `ui-input-unit--${safeSize}`,
    ...(compact ? ["ui-input-unit--compact"] : []),
    ...(className ? [className] : []),
  ]));
  applyUnitWidthStyle(wrap, width);

  const input = existingInput || createUnitNode("input", "ui-input-unit-field");
  input.className = joinUnitClasses(input.className || "", ["ui-input-unit-field", inputClassName]);
  if (!existingInput) {
    input.type = "number";
    if (inputMode) setUnitAttr(input, "inputmode", inputMode);
    if (step != null && step !== "") input.step = String(step);
    if (min != null && min !== "") input.min = String(min);
    if (max != null && max !== "") input.max = String(max);
    if (id) input.id = id;
    if (ariaLabel) setUnitAttr(input, "aria-label", ariaLabel);
    if (ariaDescribedBy) setUnitAttr(input, "aria-describedby", ariaDescribedBy);
    if (placeholder) input.placeholder = placeholder;
    if (value != null) input.value = String(value);
    if (disabled) input.disabled = true;
  } else if (inputMode && !input.getAttribute?.("inputmode")) {
    setUnitAttr(input, "inputmode", inputMode);
  }

  const suffix = createUnitNode("span", joinUnitClasses("ui-input-unit-suffix", [unitClassName]), unit);
  setUnitAttr(suffix, "aria-hidden", "true");
  wrap.append(input, suffix);
  bindUnitFocusForward(wrap, input);
  return { wrap, input, suffix };
}

/**
 * 为已存在的单行 <input> 补齐统一 .ui-input 尺寸档位、紧凑内边距与可选宽度变量。
 */
export function applyTextInput(input, {
  size = "md",
  width = null,
  compact = false,
  className = "",
} = {}) {
  if (!input) return null;
  const safeSize = normalizeUnitSize(size);
  const existing = String(input.className || "")
    .split(/\s+/)
    .filter(token => token && !token.startsWith("ui-input--") && token !== "ui-input");
  input.className = joinUnitClasses(existing.join(" "), [
    "ui-input",
    `ui-input--${safeSize}`,
    ...(compact ? ["ui-input--compact"] : []),
    ...(className ? [className] : []),
  ]);
  applyUnitWidthStyle(input, width);
  return input;
}

const searchDisposers = new WeakMap();
const actionInputFocusBound = new WeakMap();

// 显式维护复合带后置动作输入框的 data-input-focused 状态（不依赖 :has()，且不受 React 重渲染覆写 className 影响）：
// 指针态点击复制/显隐按钮不令整框滞留蓝框，键盘 Tab 聚焦后置按钮由外框承接单一 1px 内描边并由按钮自身高亮背景，消除双层套框。
function bindActionInputFocusState(wrap, input) {
  if (!wrap || !input || !wrap.dataset) return;
  const setFocused = focused => {
    if (!wrap.dataset) return;
    if (focused) wrap.dataset.inputFocused = "true";
    else delete wrap.dataset.inputFocused;
  };
  const syncNow = () => {
    if (typeof document !== "undefined") setFocused(document.activeElement === input);
  };
  if (typeof input.addEventListener !== "function") {
    syncNow();
    return;
  }
  const bound = actionInputFocusBound.get(wrap);
  if (bound?.input === input) {
    syncNow();
    return;
  }
  if (bound) {
    bound.input.removeEventListener("focus", bound.onFocus);
    bound.input.removeEventListener("blur", bound.onBlur);
    if (bound.onWrapFocusIn && typeof wrap.removeEventListener === "function") {
      wrap.removeEventListener("focusin", bound.onWrapFocusIn);
    }
  }
  const onFocus = () => setFocused(true);
  const onBlur = () => setFocused(false);
  const onWrapFocusIn = event => {
    if (event?.target && event.target !== input) setFocused(false);
  };
  input.addEventListener("focus", onFocus);
  input.addEventListener("blur", onBlur);
  if (typeof wrap.addEventListener === "function") wrap.addEventListener("focusin", onWrapFocusIn);
  actionInputFocusBound.set(wrap, { input, onFocus, onBlur, onWrapFocusIn });
  syncNow();
}

function applyCommonInputAttrs(input, {
  id = "",
  name = "",
  type = "",
  ariaLabel = "",
  ariaDescribedBy = "",
  value = undefined,
  placeholder = "",
  disabled = false,
  readOnly = false,
  required = false,
  autocomplete = "",
  spellcheck = null,
  minLength = null,
  maxLength = null,
  min = null,
  max = null,
  step = null,
  inputMode = "",
} = {}) {
  if (!input) return;
  if (type) input.type = type;
  if (id) input.id = id;
  if (name) input.name = name;
  if (ariaLabel) setUnitAttr(input, "aria-label", ariaLabel);
  if (ariaDescribedBy) setUnitAttr(input, "aria-describedby", ariaDescribedBy);
  if (placeholder) input.placeholder = placeholder;
  if (value != null) input.value = String(value);
  if (disabled) input.disabled = true;
  if (readOnly) input.readOnly = true;
  if (required) input.required = true;
  if (autocomplete) input.autocomplete = autocomplete;
  if (typeof spellcheck === "boolean") input.spellcheck = spellcheck;
  if (minLength != null && minLength !== "") input.minLength = Number(minLength);
  if (maxLength != null && maxLength !== "") input.maxLength = Number(maxLength);
  if (min != null && min !== "") input.min = String(min);
  if (max != null && max !== "") input.max = String(max);
  if (step != null && step !== "") input.step = String(step);
  if (inputMode) setUnitAttr(input, "inputmode", inputMode);
}

function findDirectChild(parent, predicate) {
  for (const child of parent?.children || []) {
    if (predicate(child)) return child;
  }
  return null;
}

/**
 * 创建符合 DESIGN.md 的统一普通单行输入框。
 */
export function createTextInput({
  id = "",
  name = "",
  type = "text",
  ariaLabel = "",
  ariaDescribedBy = "",
  value = "",
  placeholder = "",
  size = "md",
  width = null,
  compact = false,
  disabled = false,
  readOnly = false,
  required = false,
  autocomplete = "",
  spellcheck = null,
  minLength = null,
  maxLength = null,
  min = null,
  max = null,
  step = null,
  inputMode = "",
  className = "",
} = {}) {
  const input = createUnitNode("input", "");
  applyCommonInputAttrs(input, {
    id,
    name,
    type: type || "text",
    ariaLabel,
    ariaDescribedBy,
    value,
    placeholder,
    disabled,
    readOnly,
    required,
    autocomplete,
    spellcheck,
    minLength,
    maxLength,
    min,
    max,
    step,
    inputMode,
  });
  return applyTextInput(input, { size, width, compact, className });
}

/**
 * 为带后置操作图标（如密码显隐、复制、清除）的外层 Flex 边框容器补齐统一 .ui-input-action-wrap 类名与尺寸档位。
 * 遵循 DESIGN.md 第 12.1 / 56.1 条：外层容器承载统一边框、悬停与单圈 1px 内描边，内部输入无边框弹性排版，操作按钮撑满全高。
 */
export function applyActionInput(wrap, {
  size = "md",
  width = null,
  compact = false,
  className = "",
  inputClassName = "",
} = {}) {
  if (!wrap) return null;
  const safeSize = normalizeUnitSize(size);
  const existing = String(wrap.className || "")
    .split(/\s+/)
    .filter(token => token && !token.startsWith("ui-input-action-wrap--") && token !== "ui-input-action-wrap");
  wrap.className = joinUnitClasses(existing.join(" "), [
    "ui-input-action-wrap",
    `ui-input-action-wrap--${safeSize}`,
    ...(compact ? ["ui-input-action-wrap--compact"] : []),
    ...(className ? [className] : []),
  ]);
  applyUnitWidthStyle(wrap, width);
  const input = (typeof wrap.querySelector === "function" ? wrap.querySelector("input") : null)
    || findDirectChild(wrap, child => String(child?.tagName || child?.tag || "").toLowerCase() === "input");
  if (input) {
    input.className = joinUnitClasses(input.className || "", ["ui-input-action-field", inputClassName]);
    bindActionInputFocusState(wrap, input);
  }
  return { wrap, input };
}

/**
 * 创建带后置图标动作按钮的统一单行输入框（如密钥显隐、公网地址复制等），复用 .ui-input-action-wrap。
 */
export function createActionInput({
  input: existingInput = null,
  id = "",
  name = "",
  type = "text",
  ariaLabel = "",
  ariaDescribedBy = "",
  value = "",
  placeholder = "",
  size = "md",
  width = null,
  compact = false,
  disabled = false,
  readOnly = false,
  required = false,
  autocomplete = "",
  spellcheck = null,
  minLength = null,
  maxLength = null,
  inputMode = "",
  actions = [],
  className = "",
  inputClassName = "",
  actionsClassName = "",
} = {}) {
  const wrap = createUnitNode("div", "");
  const input = existingInput || createUnitNode("input", "");
  if (!existingInput) {
    applyCommonInputAttrs(input, {
      id,
      name,
      type: type || "text",
      ariaLabel,
      ariaDescribedBy,
      value,
      placeholder,
      disabled,
      readOnly,
      required,
      autocomplete,
      spellcheck,
      minLength,
      maxLength,
      inputMode,
    });
  }
  wrap.append(input);
  const actionList = (Array.isArray(actions) ? actions : [actions]).filter(Boolean);
  let actionsWrap = null;
  if (actionList.length) {
    actionsWrap = createUnitNode("div", joinUnitClasses("ui-input-action-buttons", [actionsClassName]));
    for (const actionNode of actionList) {
      actionNode.className = joinUnitClasses(actionNode.className || "", ["ui-input-action-btn"]);
      actionsWrap.append(actionNode);
    }
    wrap.append(actionsWrap);
  }
  applyActionInput(wrap, { size, width, compact, className, inputClassName });
  return { wrap, input, actionsWrap };
}

/**
 * 为已存在的页面搜索框容器增强统一的 .ui-input-action-wrap.ui-input-search 样式、右侧清除按钮显隐与 Esc 清空行为。
 * 复用 .ui-input-action-wrap 与 .ui-input-action-btn，避免各页面重复手写外框、隐藏原生 search × 与清除热区。
 */
export function applySearchInput(wrap, {
  size = "md",
  width = null,
  compact = false,
  clearLabel = "清除搜索",
  clearOnEscape = true,
  className = "",
  inputClassName = "",
  clearClassName = "",
  onInput = null,
  onClear = null,
} = {}) {
  if (!wrap) return null;
  searchDisposers.get(wrap)?.();
  const applied = applyActionInput(wrap, {
    size,
    width,
    compact,
    className: joinUnitClasses("ui-input-search", [className]),
    inputClassName: joinUnitClasses("ui-input-search-field", [inputClassName]),
  });
  const input = applied?.input || null;
  if (input) {
    if (!input.type || input.type === "text") input.type = "search";
    if (!input.autocomplete) input.autocomplete = "off";
  }
  let clearButton = (typeof wrap.querySelector === "function"
    ? wrap.querySelector(".ui-input-search-clear") || wrap.querySelector("button")
    : null)
    || findDirectChild(wrap, child => String(child?.tagName || child?.tag || "").toLowerCase() === "button");
  if (!clearButton) {
    clearButton = createUnitNode("button", "");
    clearButton.type = "button";
    wrap.append(clearButton);
  }
  clearButton.type = "button";
  clearButton.className = joinUnitClasses(clearButton.className || "", [
    "ui-input-action-btn",
    "ui-input-search-clear",
    clearClassName,
  ]);
  const existingLabel = clearButton.getAttribute?.("aria-label") || "";
  const resolvedClearLabel = existingLabel || clearLabel;
  if (resolvedClearLabel) {
    setUnitAttr(clearButton, "aria-label", resolvedClearLabel);
    if (!clearButton.title) clearButton.title = resolvedClearLabel;
  }
  const hasChildren = (clearButton.children?.length || 0) > 0 || (clearButton.childNodes?.length || 0) > 0;
  if (!hasChildren && typeof icon === "function") clearButton.append(icon("close"));

  let clearing = false;
  const sync = () => {
    const empty = !String(input?.value || "").length;
    clearButton.hidden = Boolean(input?.disabled) || empty;
  };
  const clear = ({ focus = true } = {}) => {
    if (!input || input.disabled) return;
    input.value = "";
    // 先把焦点切回输入框再隐藏清除按钮并触发 onClear，避免隐藏当前聚焦按钮时焦点瞬时跌落至 document.body
    // 导致下拉菜单误判失焦关闭，同时让重绘菜单（如模型菜单）能识别原焦点仍在搜索框内并正确回焦。
    if (focus) input.focus?.({ preventScroll: true });
    sync();
    if (typeof onClear === "function") {
      onClear(input);
    } else if (typeof input.dispatchEvent === "function" && typeof Event === "function") {
      clearing = true;
      try {
        input.dispatchEvent(new Event("input", { bubbles: true }));
      } finally {
        clearing = false;
      }
    }
    if (focus && input.isConnected !== false) input.focus?.({ preventScroll: true });
  };
  const handleInput = event => {
    sync();
    if (!clearing && typeof onInput === "function") onInput(input?.value ?? "", event);
  };
  const handleClearClick = () => clear({ focus: true });
  const handleKeyDown = event => {
    if (!clearOnEscape || event?.key !== "Escape" || event?.isComposing) return;
    if (!String(input?.value || "").length) return;
    event.preventDefault?.();
    event.stopPropagation?.();
    clear({ focus: true });
  };

  if (input && typeof input.addEventListener === "function") {
    input.addEventListener("input", handleInput);
    input.addEventListener("keydown", handleKeyDown);
  }
  if (typeof clearButton.addEventListener === "function") {
    clearButton.addEventListener("click", handleClearClick);
  } else {
    clearButton.onclick = handleClearClick;
  }

  const dispose = () => {
    if (input && typeof input.removeEventListener === "function") {
      input.removeEventListener("input", handleInput);
      input.removeEventListener("keydown", handleKeyDown);
    }
    if (typeof clearButton.removeEventListener === "function") {
      clearButton.removeEventListener("click", handleClearClick);
    }
    if (searchDisposers.get(wrap) === dispose) searchDisposers.delete(wrap);
  };
  searchDisposers.set(wrap, dispose);
  sync();
  return { wrap, input, clearButton, sync, clear, dispose };
}

/**
 * 创建符合 DESIGN.md 的统一页面搜索框（复用 .ui-input-action-wrap 与右侧全高清除按钮）。
 */
export function createSearchInput({
  input: existingInput = null,
  id = "",
  name = "",
  value = "",
  placeholder = "",
  ariaLabel = "",
  ariaDescribedBy = "",
  clearLabel = "清除搜索",
  size = "md",
  width = null,
  compact = false,
  disabled = false,
  clearOnEscape = true,
  leadingIcon = false,
  className = "",
  inputClassName = "",
  clearClassName = "",
  onInput = null,
  onClear = null,
} = {}) {
  const wrap = createUnitNode("div", "");
  if (leadingIcon) {
    const lead = createUnitNode("span", "ui-input-lead-icon");
    setUnitAttr(lead, "aria-hidden", "true");
    lead.append(icon("search"));
    wrap.append(lead);
  }
  const input = existingInput || createUnitNode("input", "");
  if (!existingInput) {
    applyCommonInputAttrs(input, {
      id,
      name,
      type: "search",
      ariaLabel: ariaLabel || placeholder,
      ariaDescribedBy,
      value,
      placeholder,
      disabled,
      autocomplete: "off",
    });
  }
  const clearButton = createUnitNode("button", "");
  clearButton.type = "button";
  if (clearLabel) {
    setUnitAttr(clearButton, "aria-label", clearLabel);
    clearButton.title = clearLabel;
  }
  if (typeof icon === "function") clearButton.append(icon("close"));
  wrap.append(input, clearButton);
  return applySearchInput(wrap, {
    size,
    width,
    compact,
    clearLabel,
    clearOnEscape,
    className,
    inputClassName,
    clearClassName,
    onInput,
    onClear,
  });
}

/**
 * 为已存在的 <textarea> 补齐统一 .ui-textarea 样式（可选等宽 .ui-textarea--mono）与通用属性。
 */
export function applyTextarea(textarea, {
  mono = false,
  className = "",
  ariaInvalid = null,
} = {}) {
  if (!textarea) return null;
  const tokens = ["ui-textarea"];
  if (mono) tokens.push("ui-textarea--mono");
  if (className) tokens.push(className);
  textarea.className = joinUnitClasses(textarea.className || "", tokens);
  if (ariaInvalid != null) setUnitAttr(textarea, "aria-invalid", String(Boolean(ariaInvalid)));
  return textarea;
}

/**
 * 创建符合 DESIGN.md 的统一多行文本框（支持默认/等宽变体、单圈 1px 内描边焦点与错误态）。
 */
export function createTextarea({
  id = "",
  name = "",
  value = "",
  placeholder = "",
  ariaLabel = "",
  ariaDescribedBy = "",
  ariaInvalid = null,
  rows = null,
  maxLength = null,
  disabled = false,
  readOnly = false,
  required = false,
  spellcheck = null,
  mono = false,
  className = "",
} = {}) {
  const textarea = createUnitNode("textarea", "");
  if (id) textarea.id = id;
  if (name) textarea.name = name;
  if (ariaLabel) setUnitAttr(textarea, "aria-label", ariaLabel);
  if (ariaDescribedBy) setUnitAttr(textarea, "aria-describedby", ariaDescribedBy);
  if (value != null) textarea.value = String(value);
  if (placeholder) textarea.placeholder = placeholder;
  if (rows != null) textarea.rows = rows;
  if (maxLength != null) textarea.maxLength = maxLength;
  if (disabled) textarea.disabled = true;
  if (readOnly) textarea.readOnly = true;
  if (required) textarea.required = true;
  if (spellcheck != null) textarea.spellcheck = spellcheck;
  return applyTextarea(textarea, { mono, className, ariaInvalid });
}
