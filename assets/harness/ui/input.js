// 统一单行输入与带单位后缀数字输入组件：遵循根 DESIGN.md 普通单行 Input 尺寸档位、内边距、单圈 1px 内描边与第 12.1 / 56.1 条图标容器规范。
// 仅依赖 ui/ 层内部模块，不引用 core/ 或 features/；外层 Flex 容器承载边框、状态与内嵌后缀/后置动作图标，避免在输入框外拼接零散单位文本或用绝对定位拼边距。

import { element } from "./dom.js";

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
  const input = typeof wrap.querySelector === "function"
    ? wrap.querySelector("input")
    : (wrap.children || []).find(child => String(child?.tagName || "").toLowerCase() === "input") || null;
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

/**
 * 创建符合 DESIGN.md 的统一普通单行输入框。
 */
export function createTextInput({
  id = "",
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
  className = "",
} = {}) {
  const input = createUnitNode("input", "");
  input.type = type || "text";
  if (id) input.id = id;
  if (ariaLabel) setUnitAttr(input, "aria-label", ariaLabel);
  if (ariaDescribedBy) setUnitAttr(input, "aria-describedby", ariaDescribedBy);
  if (placeholder) input.placeholder = placeholder;
  if (value != null && value !== "") input.value = String(value);
  if (disabled) input.disabled = true;
  if (readOnly) input.readOnly = true;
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
  const input = typeof wrap.querySelector === "function"
    ? wrap.querySelector("input")
    : (wrap.children || []).find(child => String(child?.tagName || "").toLowerCase() === "input") || null;
  if (input) {
    input.className = joinUnitClasses(input.className || "", ["ui-input-action-field", inputClassName]);
  }
  return { wrap, input };
}
