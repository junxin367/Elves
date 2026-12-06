// 公共菜单内容：Popup、模型和 Slash 共享结构；会话状态、选择提交、焦点与定位仍由调用方负责。
// 用户要求排除常驻分组菜单：仅显式接入 ui-menu / menu-* 的弹出内容采用统一字号、图标与状态。
import { button, element } from "./dom.js";
import { icon } from "./icons.js";

// 用户要求聊天输入区、设置及定时任务中的全部模型菜单统一最小宽度 250px，按内容自适应且不超过 350px；
// 窄视口仍由定位逻辑按视口宽度减两侧各 8px 安全边距收窄。
export const MODEL_MENU_MIN_WIDTH = 250;
export const MODEL_MENU_MAX_WIDTH = 350;
// 用户选定右键/复制菜单方案 B：紧凑上下文菜单统一按内容自适应（width: max-content），
// 最小下限收口至 112px（替代原先零散的 172px / 200px / 240px / 180px 硬编码宽度），避免短文案右侧留白过宽。
export const COMPACT_CONTEXT_MENU_MIN_WIDTH = 112;

export function configureModelMenuWidth(trigger) {
  trigger.popupWidth = MODEL_MENU_MIN_WIDTH;
  trigger.popupMaxWidth = MODEL_MENU_MAX_WIDTH;
  trigger.popupAutoWidth = true;
  return trigger;
}

export function createMenuSurface(className = "") {
  return element("div", `ui-menu ${className}`.trim());
}

function appendMenuIcon(node, name, renderIcon) {
  const image = renderIcon ? renderIcon() : name ? icon(name) : null;
  if (!image) return;
  image.classList?.add("menu-icon");
  node.append(image);
}

export function createMenuDescription(text, className = "", tag = "small") {
  return element(tag, `menu-description muted ${className}`.trim(), text);
}

export function createMenuTitle(text, className = "") {
  return element("div", `menu-title ${className}`.trim(), text);
}

export function createMenuGroupLabel(text, className = "") {
  const node = element("div", `menu-group-label ${className}`.trim(), text);
  node.setAttribute("role", "presentation");
  return node;
}

export function createMenuEmpty(text, className = "") {
  return createMenuDescription(text, `menu-empty ${className}`.trim(), "p");
}

export function createMenuGroup(label = "", className = "") {
  const node = element("div", `menu-group ${className}`.trim());
  if (label) { node.setAttribute("role", "group"); node.setAttribute("aria-label", label); }
  return node;
}

export function createMenuSeparator(className = "") {
  const node = element("div", `menu-separator ${className}`.trim());
  node.setAttribute("role", "separator");
  return node;
}

export function shouldShowMenuSearch(mode = "off", candidateCount = 0, wasVisible = false) {
  // 用户要求搜索参数只有关闭/自动/显示三档，默认关闭；自动按搜索前候选数判断，9 项起显示。
  // 本次展开中已显示则保留到关闭，避免筛选或异步刷新减少条目后输入框消失；显式关闭仍优先。
  return mode === "on" || mode === "auto" && (wasVisible || candidateCount > 8);
}

export function createMenuItem({
  label, accessibleLabel = label, description, descriptionPlacement = "below",
  icon: iconName, renderIcon, shortcut = "", ariaKeyShortcuts = "",
  role = "menuitem", selected = null, showCheck = selected !== null,
  checkmark = "✓", disabled = false, danger = false, submenu = false, action,
  className = "", labelClassName = "", descriptionClassName = "", labelTag = "span"
}) {
  const node = button("", accessibleLabel, event => {
    if (!node.disabled) action?.(event);
  }, `menu-item${danger ? " menu-item-danger" : ""} ${className}`.trim());
  node.disabled = !!disabled;
  node.setAttribute("role", role);
  if (ariaKeyShortcuts) node.setAttribute("aria-keyshortcuts", ariaKeyShortcuts);
  if (selected !== null) node.setAttribute(role === "option" ? "aria-selected" : "aria-checked", String(selected));
  appendMenuIcon(node, iconName, renderIcon);
  const labels = element("span", `menu-item-label${descriptionPlacement === "inline" ? " menu-item-label-inline" : ""} ${labelClassName}`.trim());
  labels.append(element(labelTag, "menu-item-name", label));
  // 用户要求同一菜单组内菜单项高度保持统一：无描述项不填充假文案、直接留空，由 style.css 按组内是否含下方描述统一行高基线。
  if (description) {
    const detail = createMenuDescription(description, descriptionClassName);
    detail.title = description;
    labels.append(detail);
  }
  node.append(labels);
  if (shortcut) {
    // 方案 B 右侧快捷键提示：视觉复用 --menu-description-font-size 与 --muted，读屏侧通过 aria-keyshortcuts 暴露。
    const hint = element("span", "menu-shortcut", shortcut);
    hint.setAttribute("aria-hidden", "true");
    node.append(hint);
  }
  if (showCheck) {
    // 用户要求勾号与文字等大，并保留未选中时的占位；优先事项仍可传入既有“√”符号。
    const check = element("span", "choice-check menu-check", selected ? checkmark || "✓" : "");
    check.setAttribute("aria-hidden", "true");
    node.append(check);
  }
  if (submenu) {
    node.setAttribute("aria-haspopup", "menu"); node.setAttribute("aria-expanded", "false");
    const arrow = icon("chevron"); arrow.classList.add("menu-icon", "menu-submenu-arrow");
    node.append(arrow);
  }
  return node;
}

export function createMenuSearch({ id, label, placeholder = label, value = "", onQuery, className = "" }) {
  const input = element("input", `menu-search ${className}`.trim());
  if (id) input.id = id;
  input.type = "search"; input.autocomplete = "off"; input.value = value;
  input.placeholder = placeholder; input.setAttribute("aria-label", label);
  let applied = value;
  const update = () => {
    if (input.value === applied) return;
    applied = input.value; onQuery?.(input.value);
  };
  input.oninput = event => { if (!event.isComposing) update(); };
  input.oncompositionend = update;
  return input;
}

export function createMenuButton({ label, accessibleLabel = label, icon: iconName, action, className = "" }) {
  const node = button("", accessibleLabel, event => {
    if (!node.disabled) action?.(event);
  }, `menu-button ${className}`.trim());
  appendMenuIcon(node, iconName);
  if (label) node.append(element("span", "menu-button-label", label));
  return node;
}

export function createMenuHelp({ label, href, className = "" }) {
  const node = element("a", `menu-help menu-description ${className}`.trim());
  node.href = href; node.target = "_blank"; node.rel = "noopener noreferrer";
  node.append(element("span", "", label));
  appendMenuIcon(node, "window");
  return node;
}
