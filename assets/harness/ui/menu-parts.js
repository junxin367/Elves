// 公共菜单内容：Popup、模型和 Slash 共享结构；会话状态、选择提交、焦点与定位仍由调用方负责。
// 用户要求排除常驻分组菜单：仅显式接入 ui-menu / menu-* 的弹出内容采用统一字号、图标与状态。
import { button, element } from "./dom.js";
import { icon } from "./icons.js";
import { createSearchInput } from "./input.js";

// 用户要求聊天输入区、设置及定时任务中的全部模型菜单统一最小宽度 250px，按内容自适应且不超过 350px；
// 窄视口仍由定位逻辑按视口宽度减两侧各 8px 安全边距收窄。
export const MODEL_MENU_MIN_WIDTH = 250;
export const MODEL_MENU_MAX_WIDTH = 350;
// 用户选定右键/复制菜单方案 B：紧凑上下文菜单统一按内容自适应（width: max-content），
// 最小下限收口至 112px（替代原先零散的 172px / 200px / 240px / 180px 硬编码宽度），避免短文案右侧留白过宽。
export const COMPACT_CONTEXT_MENU_MIN_WIDTH = 112;
// 用户要求（OPT-002 & DESIGN.md 99.5）：菜单属于高频效率功能，打开必须 0ms 零延迟即时显示，
// 关闭保持 120ms（Ease-In 微缩放 + 透明度淡出），与 style.css --duration-menu-exit 保持同步。
export const MENU_EXIT_DURATION_MS = 120;

const closingMenuEntries = new Set();

function canFadeOutMenuNode(node) {
  if (!node || !node.isConnected) return false;
  if (typeof window === "undefined" || typeof getComputedStyle !== "function") return false;
  if (typeof node.addEventListener !== "function" || typeof node.getAnimations !== "function") return false;
  if (typeof window.matchMedia === "function" && window.matchMedia("(prefers-reduced-motion: reduce)")?.matches) {
    return false;
  }
  return true;
}

export function flushClosingMenus(trigger = null) {
  for (const entry of [...closingMenuEntries]) {
    if (!trigger || entry.trigger === trigger) entry.finish();
  }
}

// 用户要求（OPT-002 & DESIGN.md 99.5）：动态卸载类菜单与日期时间浮层打开 0ms 即时显示，关闭统一播放 120ms Ease-In 微缩放淡出（MENU_EXIT_DURATION_MS）；
// 关闭瞬间立即移除 id、设置 aria-hidden/inert 与 .ui-menu-closing（pointer-events:none），确保逻辑态立刻关闭且不挡点击；
// 仅保留视觉节点（含 top-layer popover）退场 120ms 后执行 hidePopover() 与 remove()，Node 虚拟 DOM 或减少动态模式下立即卸载。
export function dismissMenuNode(node, { immediate = false, trigger = null, onFinish = null } = {}) {
  if (!node) {
    onFinish?.();
    return;
  }
  if (node.dataset?.menuClosing === "true" || node.getAttribute?.("data-menu-closing") === "true") return;
  let timer = null;
  let finished = false;
  const entry = { trigger, finish: () => finalize() };
  const onAnimationEnd = event => {
    if (event?.target && event.target !== node) return;
    if (event?.animationName && event.animationName !== "menu-fade-out") return;
    finalize();
  };
  const finalize = () => {
    if (finished) return;
    finished = true;
    closingMenuEntries.delete(entry);
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
    if (typeof node.removeEventListener === "function") {
      node.removeEventListener("animationend", onAnimationEnd);
      node.removeEventListener("animationcancel", onAnimationEnd);
    }
    try {
      if (node.hasAttribute?.("popover") && node.matches?.(":popover-open")) node.hidePopover();
    } catch {}
    node.remove?.();
    onFinish?.();
  };

  node.removeAttribute?.("id");
  node.setAttribute?.("aria-hidden", "true");
  try {
    node.inert = true;
  } catch {}
  if ("onkeydown" in node) node.onkeydown = null;
  if ("onpointerdown" in node) node.onpointerdown = null;
  if ("onmousedown" in node) node.onmousedown = null;
  if ("onpointerenter" in node) node.onpointerenter = null;
  if ("onclick" in node) node.onclick = null;

  if (immediate || !canFadeOutMenuNode(node)) {
    finalize();
    return;
  }

  node.classList?.add("ui-menu-closing");
  if (node.dataset) node.dataset.menuClosing = "true";
  else node.setAttribute?.("data-menu-closing", "true");

  const style = getComputedStyle(node);
  const durSec = parseFloat(style?.animationDuration || "0");
  if (!Number.isFinite(durSec) || durSec <= 0 || style?.animationName === "none") {
    finalize();
    return;
  }

  closingMenuEntries.add(entry);
  node.addEventListener("animationend", onAnimationEnd);
  node.addEventListener("animationcancel", onAnimationEnd);
  timer = setTimeout(finalize, Math.max(MENU_EXIT_DURATION_MS + 40, Math.round(durSec * 1000) + 40));
}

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
  if (label) {
    node.setAttribute("role", "group");
    node.setAttribute("aria-label", label);
  }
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
  return mode === "on" || (mode === "auto" && (wasVisible || candidateCount > 8));
}

export function createMenuItem({
  label,
  accessibleLabel = label,
  title = "",
  description,
  descriptionPlacement = "below",
  suppressTooltip = false,
  icon: iconName,
  renderIcon,
  shortcut = "",
  ariaKeyShortcuts = "",
  role = "menuitem",
  selected = null,
  showCheck = selected !== null,
  checkmark = "✓",
  disabled = false,
  danger = false,
  submenu = false,
  action,
  className = "",
  labelClassName = "",
  descriptionClassName = "",
  labelTag = "span",
}) {
  const node = button(
    "",
    accessibleLabel,
    event => {
      if (!node.disabled) action?.(event);
    },
    `menu-item${danger ? " menu-item-danger" : ""} ${className}`.trim(),
  );
  if (suppressTooltip) {
    // 禁用鼠标悬停提示（含浏览器原生 title 与 tooltip.js 主题提示），同时保留 aria-label 无障碍朗读。
    node.title = "";
    node.removeAttribute?.("title");
  }
  node.disabled = !!disabled;
  node.setAttribute("role", role);
  if (ariaKeyShortcuts) node.setAttribute("aria-keyshortcuts", ariaKeyShortcuts);
  if (selected !== null) node.setAttribute(role === "option" ? "aria-selected" : "aria-checked", String(selected));
  appendMenuIcon(node, iconName, renderIcon);
  const labels = element(
    "span",
    `menu-item-label${descriptionPlacement === "inline" ? " menu-item-label-inline" : ""} ${labelClassName}`.trim(),
  );
  const nameNode = element(labelTag, "menu-item-name", label);
  if (!suppressTooltip && title) nameNode.title = title;
  labels.append(nameNode);
  // 用户要求同一菜单组内菜单项高度保持统一：无描述项不填充假文案、直接留空，由 style.css 按组内是否含下方描述统一行高基线。
  if (description) {
    const detail = createMenuDescription(description, descriptionClassName);
    if (!suppressTooltip) detail.title = description;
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
    // 用户要求全项目菜单选中勾号统一使用“✓”并与文字等大，未选中时保留等宽占位。
    const check = element("span", "choice-check menu-check", selected ? checkmark || "✓" : "");
    check.setAttribute("aria-hidden", "true");
    node.append(check);
  }
  if (submenu) {
    node.setAttribute("aria-haspopup", "menu");
    node.setAttribute("aria-expanded", "false");
    const arrow = icon("chevron");
    arrow.classList.add("menu-icon", "menu-submenu-arrow");
    node.append(arrow);
  }
  return node;
}

// 用户要求下拉菜单搜索框统一改为公共搜索组件 ui/input.js createSearchInput，不再渲染裸原生 <input type="search">；
// 右侧自带方案 C 纯净透明无底框清除按钮，Esc 仍保留关闭菜单的既有交互（clearOnEscape: false），并维持中文输入法 compositionend 去重。
export function createMenuSearch({ id, label, placeholder = label, value = "", onQuery, className = "", clearLabel = "清除搜索" }) {
  let applied = value;
  let input = null;
  const update = () => {
    if (!input || input.value === applied) return;
    applied = input.value;
    onQuery?.(input.value);
  };
  const control = createSearchInput({
    id,
    value,
    placeholder,
    ariaLabel: label,
    clearLabel,
    size: "sm",
    clearOnEscape: false,
    className: "menu-search-wrap",
    inputClassName: `menu-search ${className}`.trim(),
    onClear: () => update(),
  });
  input = control.input;
  if (input) {
    input.oninput = event => {
      control.sync();
      if (!event?.isComposing) update();
    };
    // HTMLInputElement 不存在标准 oncompositionend 属性，真实浏览器/WebView2 必须通过 addEventListener 监听；
    // 同时补一次去重微任务，兼容部分中文输入法（如微信输入法、搜狗）在 compositionend 后稍晚刷入最终值且不再补发 input 的时序。
    const onCompositionEnd = () => {
      control.sync();
      update();
      Promise.resolve().then(() => {
        if (input.isConnected !== false) {
          control.sync();
          update();
        }
      });
    };
    input.addEventListener?.("compositionend", onCompositionEnd);
    const baseDispose = control.dispose;
    control.dispose = () => {
      input.removeEventListener?.("compositionend", onCompositionEnd);
      baseDispose?.();
    };
  }
  return control;
}

export function createMenuButton({ label, accessibleLabel = label, icon: iconName, action, className = "" }) {
  const node = button(
    "",
    accessibleLabel,
    event => {
      if (!node.disabled) action?.(event);
    },
    `menu-button ${className}`.trim(),
  );
  appendMenuIcon(node, iconName);
  if (label) node.append(element("span", "menu-button-label", label));
  return node;
}

export function createMenuHelp({ label, href, className = "" }) {
  const node = element("a", `menu-help menu-description ${className}`.trim());
  node.href = href;
  node.target = "_blank";
  node.rel = "noopener noreferrer";
  node.append(element("span", "", label));
  appendMenuIcon(node, "window");
  return node;
}
