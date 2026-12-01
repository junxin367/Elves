// 统一开关组件（纯控件，不内置状态描述文字）：遵循根 DESIGN.md 通用状态、1px 内描边焦点与可访问性规范。
// 仅依赖 ui/ 层内部模块，不引用 core/ 或 features/；支持开启、关闭、原生默认三态（indeterminate）、禁用与加载中（aria-busy）。

import { element } from "./dom.js";

function joinSwitchClasses(existing = "", tokens = []) {
  const seen = new Set();
  const ordered = [];
  for (const raw of `${existing} ${tokens.join(" ")}`.split(/\s+/)) {
    if (!raw || seen.has(raw)) continue;
    seen.add(raw);
    ordered.push(raw);
  }
  return ordered.join(" ");
}

function createSwitchNode(tag, className = "") {
  if (typeof element === "function") return element(tag, className);
  const node = document.createElement(tag);
  if (className) node.className = className;
  return node;
}

function setSwitchAttr(node, name, value) {
  if (typeof node?.setAttribute === "function") node.setAttribute(name, value);
}

function removeSwitchAttr(node, name) {
  if (typeof node?.removeAttribute === "function") node.removeAttribute(name);
}

function syncSwitchAria(input) {
  if (!input) return;
  const isMixed = Boolean(input.indeterminate);
  setSwitchAttr(input, "role", isMixed ? "checkbox" : "switch");
  setSwitchAttr(input, "aria-checked", isMixed ? "mixed" : String(Boolean(input.checked)));
}

/**
 * 同步更新开关状态（开启 / 关闭 / 三态原生默认 / 禁用 / 加载中）。
 * 三态（indeterminate: true）采用 role="checkbox" + aria-checked="mixed"，避免屏幕阅读器误读为“关闭”。
 */
export function setSwitchState(input, {
  checked,
  indeterminate,
  disabled,
  busy,
  ariaLabel,
} = {}) {
  if (!input) return input;
  // 先写 checked 再写 indeterminate，确保同时传入 { checked: true, indeterminate: true } 时
  // 半选/原生默认三态优先并将 checked 归零，不被后续 checked 覆写反转。
  if (typeof checked === "boolean") {
    input.checked = checked;
    if (typeof indeterminate !== "boolean") input.indeterminate = false;
  }
  if (typeof indeterminate === "boolean") {
    input.indeterminate = indeterminate;
    if (indeterminate) input.checked = false;
  }
  syncSwitchAria(input);
  if (typeof disabled === "boolean") input.disabled = disabled;
  if (typeof busy === "boolean") {
    if (busy) setSwitchAttr(input, "aria-busy", "true");
    else removeSwitchAttr(input, "aria-busy");
  }
  if (typeof ariaLabel === "string" && ariaLabel) {
    setSwitchAttr(input, "aria-label", ariaLabel);
  }
  return input;
}

/**
 * 为已存在的 <input type="checkbox"> 补齐统一 .ui-switch 样式与无障碍开关语义。
 */
export function applySwitch(input, {
  checked,
  indeterminate,
  disabled,
  busy,
  ariaLabel,
  className = "",
} = {}) {
  if (!input) return null;
  input.type = "checkbox";
  input.className = joinSwitchClasses(input.className || "", ["ui-switch", className]);
  setSwitchState(input, { checked, indeterminate, disabled, busy, ariaLabel });
  if (!input._uiSwitchBound) {
    input._uiSwitchBound = true;
    // 加载中（aria-busy="true"）拦截点击切换，防止异步请求在途时误点翻转开关状态。
    const handleClick = event => {
      if (input.getAttribute?.("aria-busy") === "true") {
        event?.preventDefault?.();
      }
    };
    // 用户交互触发 change 时自动同步 role 与 aria-checked，避免仅写 DOM 属性导致读屏状态脱节。
    const handleChange = () => {
      syncSwitchAria(input);
    };
    if (typeof input.addEventListener === "function") {
      input.addEventListener("click", handleClick);
      input.addEventListener("change", handleChange);
    } else {
      const prevClick = input.onclick;
      input.onclick = event => {
        handleClick(event);
        if (!event?.defaultPrevented) return prevClick?.(event);
      };
      const prevChange = input.onchange;
      input.onchange = event => {
        handleChange(event);
        return prevChange?.(event);
      };
    }
  }
  return input;
}

/**
 * 创建符合 DESIGN.md 的统一纯开关控件（不内置描述文字）。
 */
export function createSwitch({
  id = "",
  name = "",
  checked = false,
  indeterminate = false,
  disabled = false,
  busy = false,
  ariaLabel = "",
  ariaDescribedBy = "",
  title = "",
  className = "",
  onChange = null,
} = {}) {
  const input = createSwitchNode("input", "");
  if (id) input.id = id;
  if (name) input.name = name;
  if (ariaDescribedBy) setSwitchAttr(input, "aria-describedby", ariaDescribedBy);
  if (title) input.title = title;
  applySwitch(input, { checked, indeterminate, disabled, busy, ariaLabel, className });
  if (typeof onChange === "function") {
    const handler = event => {
      setSwitchState(input, { checked: Boolean(input.checked), indeterminate: false });
      onChange(Boolean(input.checked), event);
    };
    if (typeof input.addEventListener === "function") input.addEventListener("change", handler);
    else input.onchange = handler;
  }
  return input;
}
