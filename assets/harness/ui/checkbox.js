// 统一复选框组件（纯控件，不内置描述文字）：遵循根 DESIGN.md 第 40/42.2/43/53 条通用状态、1px 内描边焦点与复选语义规范。
// 仅依赖 ui/ 层内部模块，不引用 core/ 或 features/；支持勾选、未勾选、半选（indeterminate）与禁用状态。

import { element } from "./dom.js";

function joinCheckboxClasses(existing = "", tokens = []) {
  const seen = new Set();
  const ordered = [];
  for (const raw of `${existing} ${tokens.join(" ")}`.split(/\s+/)) {
    if (!raw || seen.has(raw)) continue;
    seen.add(raw);
    ordered.push(raw);
  }
  return ordered.join(" ");
}

function createCheckboxNode(tag, className = "") {
  if (typeof element === "function") return element(tag, className);
  const node = document.createElement(tag);
  if (className) node.className = className;
  return node;
}

function setCheckboxAttr(node, name, value) {
  if (typeof node?.setAttribute === "function") node.setAttribute(name, value);
}

/**
 * 同步更新复选框状态（已选 / 未选 / 半选 / 禁用）。
 */
export function setCheckboxState(input, {
  checked,
  indeterminate,
  disabled,
  ariaLabel,
} = {}) {
  if (!input) return input;
  // 先写 checked 再写 indeterminate，确保同时传入 { checked: true, indeterminate: true } 时
  // 半选态优先并将 checked 归零，不被后续 checked 覆写反转。
  if (typeof checked === "boolean") {
    input.checked = checked;
    if (typeof indeterminate !== "boolean") input.indeterminate = false;
  }
  if (typeof indeterminate === "boolean") {
    input.indeterminate = indeterminate;
    if (indeterminate) input.checked = false;
  }
  if (typeof disabled === "boolean") input.disabled = disabled;
  if (typeof ariaLabel === "string" && ariaLabel) {
    setCheckboxAttr(input, "aria-label", ariaLabel);
  }
  return input;
}

/**
 * 为已存在的 <input type="checkbox"> 补齐统一 .ui-checkbox 样式与状态。
 */
export function applyCheckbox(input, {
  checked,
  indeterminate,
  disabled,
  ariaLabel,
  className = "",
} = {}) {
  if (!input) return null;
  input.type = "checkbox";
  input.className = joinCheckboxClasses(input.className || "", ["ui-checkbox", className]);
  setCheckboxState(input, { checked, indeterminate, disabled, ariaLabel });
  return input;
}

/**
 * 创建符合 DESIGN.md 的统一纯复选框控件（不内置描述文字）。
 */
export function createCheckbox({
  id = "",
  name = "",
  checked = false,
  indeterminate = false,
  disabled = false,
  ariaLabel = "",
  ariaDescribedBy = "",
  title = "",
  className = "",
  onChange = null,
} = {}) {
  const input = createCheckboxNode("input", "");
  if (id) input.id = id;
  if (name) input.name = name;
  if (ariaDescribedBy) setCheckboxAttr(input, "aria-describedby", ariaDescribedBy);
  if (title) input.title = title;
  applyCheckbox(input, { checked, indeterminate, disabled, ariaLabel, className });
  if (typeof onChange === "function") {
    const handler = event => onChange(Boolean(input.checked), event);
    if (typeof input.addEventListener === "function") input.addEventListener("change", handler);
    else input.onchange = handler;
  }
  return input;
}
