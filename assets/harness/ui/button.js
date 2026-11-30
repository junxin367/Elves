// 统一普通按钮组件：遵循根 DESIGN.md 普通 Button 尺寸、布局、颜色、焦点内描边与 Loading 锁宽规范。
// 仅依赖 ui/ 层内部模块，不引用 core/ 或 features/。

import { button, element } from "./dom.js";
import { icon } from "./icons.js";

// 高度档位对应 DESIGN.md 普通 Button 规范：32px / 36px（默认）/ 40px；
// 最小宽度为当前高度的 1.5 倍（48px / 54px / 60px），保证短文案及紧凑模式下始终宽大于高；
// 左右内边距默认 10px（紧凑模式 5px），图标与文字间距 5px，均在 style.css 的 .ui-button 中与本模块保持同步。
export const BUTTON_HEIGHTS = Object.freeze({ sm: 32, md: 36, lg: 40 });
export const BUTTON_MIN_WIDTHS = Object.freeze({ sm: 48, md: 54, lg: 60 });
export const BUTTON_SIZES = Object.freeze(["sm", "md", "lg"]);
export const BUTTON_VARIANTS = Object.freeze(["secondary", "primary", "text", "danger", "danger-soft", "accent"]);

const VARIANT_CLASSES = Object.freeze({
  secondary: ["ui-button--secondary"],
  primary: ["ui-button--primary", "primary"],
  text: ["ui-button--text", "text-button"],
  danger: ["ui-button--danger", "danger-button"],
  "danger-soft": ["ui-button--danger-soft"],
  accent: ["ui-button--accent", "accent-button"],
});

const buttonStates = new WeakMap();

function normalizeVariant(variant) {
  return Object.hasOwn(VARIANT_CLASSES, variant) ? variant : "secondary";
}

function normalizeSize(size) {
  return BUTTON_SIZES.includes(size) ? size : "md";
}

function mergeClassList(existing = "", tokens = []) {
  const seen = new Set();
  const ordered = [];
  for (const raw of `${existing} ${tokens.join(" ")}`.split(/\s+/)) {
    if (!raw || seen.has(raw)) continue;
    seen.add(raw);
    ordered.push(raw);
  }
  return ordered.join(" ");
}

function buildClasses({ variant, size, compact, className }) {
  const safeVariant = normalizeVariant(variant);
  const safeSize = normalizeSize(size);
  const tokens = [
    "ui-button",
    ...VARIANT_CLASSES[safeVariant],
    `ui-button--${safeSize}`,
  ];
  if (compact) tokens.push("ui-button--compact");
  if (className) tokens.push(className);
  return mergeClassList("", tokens);
}

function createNode(tag, className = "", text = undefined) {
  if (typeof element === "function") return element(tag, className, text);
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text != null) node.textContent = text;
  return node;
}

function setAttr(node, name, value) {
  if (typeof node?.setAttribute === "function") node.setAttribute(name, value);
}

function resolveIconNode(iconInput) {
  if (!iconInput) return null;
  if (typeof iconInput === "string") return icon(iconInput);
  return iconInput;
}

/**
 * 为已存在的静态 HTML <button> 补齐统一 .ui-button 变体与尺寸类（不重建 DOM 节点）。
 */
export function applyButton(node, {
  variant = "secondary",
  size = "md",
  compact = false,
  type = "",
  className = "",
} = {}) {
  if (!node) return node;
  const safeVariant = normalizeVariant(variant);
  const safeSize = normalizeSize(size);
  const existing = String(node.className || "")
    .split(/\s+/)
    .filter(token => token && !token.startsWith("ui-button--") && token !== "ui-button");
  const next = mergeClassList(existing.join(" "), [
    "ui-button",
    ...VARIANT_CLASSES[safeVariant],
    `ui-button--${safeSize}`,
    ...(compact ? ["ui-button--compact"] : []),
    ...(className ? [className] : []),
  ]);
  node.className = next;
  if (type) node.type = type;
  return node;
}

/**
 * 创建符合 DESIGN.md 与 Elves 产品规范的统一普通按钮。
 */
export function createButton({
  label = "",
  ariaLabel,
  accessibleLabel,
  title,
  variant = "secondary",
  size = "md",
  compact = false,
  type = "button",
  icon: iconInput = "",
  iconPosition = "start",
  loading = false,
  supportLoading = false,
  busyLabel = "",
  disabled = false,
  id = "",
  className = "",
  labelClassName = "",
  onClick = null,
} = {}) {
  const classes = buildClasses({ variant, size, compact, className });
  const structured = Boolean(iconInput || supportLoading || loading || labelClassName);
  const baseAccessible = ariaLabel ?? accessibleLabel ?? (typeof title === "string" ? title : "") ?? label;
  const effectiveTitle = title === false ? "" : (title ?? baseAccessible ?? label);
  const resolvedAria = baseAccessible || label;

  let node = null;
  const guardedClick = typeof onClick === "function"
    ? event => {
      if (node?.disabled || node?.getAttribute?.("aria-busy") === "true") return;
      onClick(event);
    }
    : null;

  if (typeof button === "function" && guardedClick) {
    node = button(structured ? "" : label, resolvedAria, guardedClick, classes);
    if (type && type !== "button") node.type = type;
    if (title === false) node.title = "";
    else if (effectiveTitle) node.title = effectiveTitle;
  } else {
    node = createNode("button", classes, structured ? "" : label);
    node.type = type || "button";
    if (effectiveTitle) node.title = effectiveTitle;
    if (resolvedAria) setAttr(node, "aria-label", resolvedAria);
    if (guardedClick) {
      if (typeof node.addEventListener === "function") node.addEventListener("click", guardedClick);
      else node.onclick = guardedClick;
    }
  }
  if (id) node.id = id;

  let labelNode = null;
  let contentNode = null;
  let spinnerNode = null;
  const iconNode = resolveIconNode(iconInput);

  if (structured) {
    const hasLabel = label !== "" || Boolean(labelClassName) || Boolean(supportLoading || loading);
    if (hasLabel) {
      labelNode = createNode("span", mergeClassList("ui-button-label", labelClassName ? [labelClassName] : []), label);
    }
    const items = iconPosition === "end"
      ? [labelNode, iconNode].filter(Boolean)
      : [iconNode, labelNode].filter(Boolean);
    if (supportLoading || loading) {
      contentNode = createNode("span", "ui-button-content");
      contentNode.append(...items);
      spinnerNode = createNode("span", "ui-button-spinner");
      setAttr(spinnerNode, "aria-hidden", "true");
      node.append(contentNode, spinnerNode);
    } else if (items.length) {
      node.append(...items);
    }
  }

  const state = {
    labelNode,
    contentNode,
    spinnerNode,
    baseAccessible: resolvedAria || "",
    baseTitle: effectiveTitle || "",
    loading: false,
    disabled: Boolean(disabled),
  };
  buttonStates.set(node, state);

  node.disabled = Boolean(disabled || loading);
  if (loading) {
    setButtonLoading(node, true, { busyLabel });
  } else if (supportLoading) {
    setAttr(node, "aria-busy", "false");
  }

  return node;
}

/**
 * 更新按钮展示文字，保留图标与 Loading 占位结构。
 */
export function setButtonLabel(node, label) {
  if (!node) return;
  const text = String(label ?? "");
  const state = buttonStates.get(node);
  if (state?.labelNode) state.labelNode.textContent = text;
  else node.textContent = text;
}

/**
 * 切换按钮 Loading 状态：通过隐藏内部内容占位 + 居中加载圈保持原始宽度，同时禁用点击防重复提交。
 */
export function setButtonLoading(node, loading, { busyLabel = "", disabled = null } = {}) {
  if (!node) return;
  const active = Boolean(loading);
  const state = buttonStates.get(node);
  if (state) {
    // 尚未构建占位结构时按需包装当前内容，确保进入 Loading 不改变宽度。
    if (active && !state.spinnerNode) {
      const content = createNode("span", "ui-button-content");
      if (node.children?.length) {
        content.append(...node.children);
      } else {
        state.labelNode = createNode("span", "ui-button-label", node.textContent || "");
        content.append(state.labelNode);
      }
      const spinner = createNode("span", "ui-button-spinner");
      setAttr(spinner, "aria-hidden", "true");
      state.contentNode = content;
      state.spinnerNode = spinner;
      if (typeof node.replaceChildren === "function") node.replaceChildren(content, spinner);
      else { node.textContent = ""; node.append(content, spinner); }
    }
    state.loading = active;
    if (typeof disabled === "boolean") state.disabled = disabled;
    node.disabled = active || state.disabled;
    const nextAria = active ? (busyLabel || state.baseAccessible) : state.baseAccessible;
    if (nextAria) setAttr(node, "aria-label", nextAria);
  } else {
    node.disabled = typeof disabled === "boolean" ? (active || disabled) : active;
    if (active && busyLabel) setAttr(node, "aria-label", busyLabel);
  }
  setAttr(node, "aria-busy", active ? "true" : "false");
}
