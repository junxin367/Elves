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

function normalizeLoadingIcon(loadingIcon) {
  return typeof loadingIcon === "string" ? loadingIcon.trim() : "";
}

function createSpinnerNode(makeNode, loadingIcon = "") {
  const iconName = normalizeLoadingIcon(loadingIcon);
  const glyph = iconName && typeof icon === "function" ? icon(iconName) : null;
  const spinner = makeNode("span", glyph ? "ui-button-spinner ui-button-spinner--icon" : "ui-button-spinner");
  setAttr(spinner, "aria-hidden", "true");
  if (glyph) {
    setAttr(glyph, "aria-hidden", "true");
    spinner.append(glyph);
  }
  return spinner;
}

function syncSpinnerIcon(spinner, loadingIcon = "") {
  if (!spinner) return;
  const iconName = normalizeLoadingIcon(loadingIcon);
  if (!iconName || typeof icon !== "function") return;
  if (spinner.dataset?.loadingIcon === iconName) return;
  const glyph = icon(iconName);
  if (!glyph) return;
  setAttr(glyph, "aria-hidden", "true");
  if (spinner.classList?.add) spinner.classList.add("ui-button-spinner--icon");
  else if (!String(spinner.className || "").split(/\s+/).includes("ui-button-spinner--icon")) {
    spinner.className = `${spinner.className || "ui-button-spinner"} ui-button-spinner--icon`.trim();
  }
  if (spinner.dataset) spinner.dataset.loadingIcon = iconName;
  if (typeof spinner.replaceChildren === "function") spinner.replaceChildren(glyph);
  else {
    if (Array.isArray(spinner.children)) spinner.children.length = 0;
    spinner.append?.(glyph);
  }
}

/**
 * 为已存在的静态 HTML <button> 补齐统一 .ui-button 变体与尺寸类（不重建 DOM 节点）。
 */
export function applyButton(node, {
  variant = "secondary",
  size = "md",
  compact = false,
  type = "",
  ariaLabel = "",
  className = "",
  createElement = null,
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
  if (ariaLabel) setAttr(node, "aria-label", ariaLabel);
  if (!buttonStates.has(node)) {
    const baseAccessible = ariaLabel || node.getAttribute?.("aria-label") || node.title || node.textContent || "";
    buttonStates.set(node, {
      labelNode: null,
      contentNode: null,
      spinnerNode: null,
      loadingIcon: "",
      baseAccessible,
      preLoadingAria: "",
      baseTitle: node.title || "",
      loading: false,
      disabled: Boolean(node.disabled),
      createNode: typeof createElement === "function" ? createElement : null,
    });
  } else {
    const state = buttonStates.get(node);
    if (ariaLabel) state.baseAccessible = ariaLabel;
    if (typeof createElement === "function") state.createNode = createElement;
  }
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
  loadingIcon = "",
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
    if (title === false) {
      if (typeof node.removeAttribute === "function") node.removeAttribute("title");
      else node.title = "";
    }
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
      spinnerNode = createSpinnerNode(createNode, loadingIcon);
      if (spinnerNode && normalizeLoadingIcon(loadingIcon) && spinnerNode.dataset) {
        spinnerNode.dataset.loadingIcon = normalizeLoadingIcon(loadingIcon);
      }
      node.append(contentNode, spinnerNode);
    } else if (items.length) {
      node.append(...items);
    }
  }

  const state = {
    labelNode,
    contentNode,
    spinnerNode,
    loadingIcon: normalizeLoadingIcon(loadingIcon),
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
  if (state?.labelNode) {
    state.labelNode.textContent = text;
  } else if (state?.contentNode) {
    // 已包装静态内容但缺少独立 labelNode 时，优先更新内容区文本而不破坏 contentNode / spinnerNode 结构。
    const makeNode = state.createNode || (typeof document !== "undefined" ? createNode : null);
    if (makeNode) {
      const labelEl = makeNode("span", "ui-button-label", text);
      state.labelNode = labelEl;
      if (typeof state.contentNode.replaceChildren === "function") state.contentNode.replaceChildren(labelEl);
      else {
        if (Array.isArray(state.contentNode.children)) state.contentNode.children.length = 0;
        state.contentNode.append(labelEl);
      }
    } else {
      state.contentNode.textContent = text;
    }
  } else {
    node.textContent = text;
  }
}

/**
 * 切换按钮 Loading 状态：通过隐藏内部内容占位 + 居中加载圈保持原始宽度，同时禁用点击防重复提交。
 */
export function setButtonLoading(node, loading, { busyLabel = "", disabled = null, loadingIcon = "" } = {}) {
  if (!node) return;
  const active = Boolean(loading);
  const requestedIcon = normalizeLoadingIcon(loadingIcon);
  let state = buttonStates.get(node);
  if (!state && (active || typeof disabled === "boolean")) {
    state = {
      labelNode: null,
      contentNode: null,
      spinnerNode: null,
      loadingIcon: requestedIcon,
      baseAccessible: node.getAttribute?.("aria-label") || node.title || node.textContent || "",
      preLoadingAria: "",
      baseTitle: node.title || "",
      loading: false,
      disabled: Boolean(node.disabled),
      createNode: null,
    };
    buttonStates.set(node, state);
  }
  if (state) {
    if (requestedIcon) state.loadingIcon = requestedIcon;
    const wasLoading = Boolean(state.loading);
    // 尚未构建占位结构时按需包装当前内容（优先遍历 childNodes 以保留静态图文按钮中的纯文本节点），确保进入 Loading 不改变宽度。
    const makeNode = state.createNode || (typeof document !== "undefined" ? createNode : null);
    if (active && !state.spinnerNode && makeNode) {
      const content = makeNode("span", "ui-button-content");
      const rawNodes = node.childNodes?.length ? [...node.childNodes]
        : (node.children?.length ? [...node.children] : []);
      if (rawNodes.length) {
        for (const child of rawNodes) {
          if (child?.nodeType === 3) {
            const text = child.textContent ?? "";
            if (!text.trim()) continue;
            if (!state.labelNode) {
              state.labelNode = makeNode("span", "ui-button-label", text);
              content.append(state.labelNode);
            } else {
              content.append(child);
            }
          } else if (child) {
            if (!state.labelNode && child.classList?.contains?.("ui-button-label")) state.labelNode = child;
            content.append(child);
          }
        }
        if (!content.children?.length && !content.childNodes?.length) {
          state.labelNode = makeNode("span", "ui-button-label", node.textContent || "");
          content.append(state.labelNode);
        }
      } else {
        state.labelNode = makeNode("span", "ui-button-label", node.textContent || "");
        content.append(state.labelNode);
      }
      const spinner = createSpinnerNode(makeNode, state.loadingIcon);
      if (spinner && state.loadingIcon && spinner.dataset) spinner.dataset.loadingIcon = state.loadingIcon;
      state.contentNode = content;
      state.spinnerNode = spinner;
      if (typeof node.replaceChildren === "function") node.replaceChildren(content, spinner);
      else {
        if (typeof Node !== "undefined" && node instanceof Node) node.textContent = "";
        else if (Array.isArray(node.children)) node.children.length = 0;
        node.append(content, spinner);
      }
    } else if (active && state.spinnerNode && state.loadingIcon) {
      syncSpinnerIcon(state.spinnerNode, state.loadingIcon);
    }
    if (active && !wasLoading) {
      // 仅在 false -> true 切入 Loading 时快照当前 aria-label 与 disabled，避免常规同步覆写挂载后更新的 aria-label。
      state.preLoadingAria = node.getAttribute?.("aria-label") || state.baseAccessible || "";
      if (typeof disabled !== "boolean") state.disabled = Boolean(node.disabled);
    }
    state.loading = active;
    if (typeof disabled === "boolean") state.disabled = disabled;
    node.disabled = active || state.disabled;
    if (active) {
      const nextAria = busyLabel || state.preLoadingAria || state.baseAccessible;
      if (nextAria) setAttr(node, "aria-label", nextAria);
    } else if (wasLoading) {
      const restoredAria = state.preLoadingAria || state.baseAccessible;
      if (restoredAria) setAttr(node, "aria-label", restoredAria);
      state.preLoadingAria = "";
    }
  } else {
    node.disabled = typeof disabled === "boolean" ? (active || disabled) : active;
    if (active && busyLabel) setAttr(node, "aria-label", busyLabel);
  }
  setAttr(node, "aria-busy", active ? "true" : "false");
}
