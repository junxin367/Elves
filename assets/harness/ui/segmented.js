// 统一分段切换器组件：遵循根 DESIGN.md 单圈 1px 内描边焦点与可访问性规范（tablist / tab、roving tabindex、方向键/Home/End 切换）。
// 仅依赖 ui/ 层内部模块，不引用 core/ 或 features/；同时供代理管理器通过 @harness-ui/segmented.js 复用。

import { element, mergeClassList, normalizeSize, setAttr } from "./dom.js";

export const SEGMENTED_SIZES = Object.freeze(["md", "sm"]);

function stripSegmentedSizeClasses(existing = "") {
  return String(existing || "")
    .split(/\s+/)
    .filter(token => token && !token.startsWith("ui-segmented--"))
    .join(" ");
}

function getSegmentedItemValue(item) {
  return item?.dataset?.segmentedValue ?? item?.dataset?.value ?? item?.getAttribute?.("data-segmented-value") ?? item?.getAttribute?.("data-value") ?? "";
}

/**
 * 同步分段切换器当前选中项的 aria-selected、roving tabIndex（及可选 aria-pressed）状态。
 */
export function setSegmentedValue(root, value, { syncPressed = false } = {}) {
  if (!root) return root;
  const items = Array.isArray(root._segmentedItems)
    ? root._segmentedItems
    : typeof root.querySelectorAll === "function"
      ? [...root.querySelectorAll(".ui-segmented-item")]
      : [];
  const targetValue = String(value ?? "");
  let hasFocusableTab = false;
  for (const item of items) {
    const itemValue = getSegmentedItemValue(item);
    const selected = itemValue === targetValue;
    setAttr(item, "aria-selected", selected ? "true" : "false");
    if (syncPressed) setAttr(item, "aria-pressed", selected ? "true" : "false");
    // 仅对可用项授 tabIndex = 0，避免当前已选项被禁用时整组陷入键盘 Tab 死锁。
    const focusable = selected && !item.disabled;
    if (focusable) hasFocusableTab = true;
    item.tabIndex = focusable ? 0 : -1;
  }
  if (!hasFocusableTab && items.length) {
    const firstEnabled = items.find(item => !item.disabled);
    if (firstEnabled) firstEnabled.tabIndex = 0;
  }
  return root;
}

/**
 * 为已存在的分段容器补齐 .ui-segmented 轨道类、tablist 语义与左右方向键/Home/End 键盘导航。
 */
export function applySegmented(root, { size = "md", ariaLabel = "", className = "", disabled = false, syncPressed = false, onSelect = null } = {}) {
  if (!root) return null;
  const resolvedSize = normalizeSize(size, SEGMENTED_SIZES);
  const tokens = ["ui-segmented"];
  if (resolvedSize !== "md") tokens.push(`ui-segmented--${resolvedSize}`);
  if (className) tokens.push(className);
  // 重复调用 applySegmented 切换尺寸时先剥离旧 ui-segmented--* 修饰类，避免残留冲突。
  root.className = mergeClassList(stripSegmentedSizeClasses(root.className || ""), tokens);
  setAttr(root, "role", "tablist");
  if (ariaLabel) setAttr(root, "aria-label", ariaLabel);
  if (disabled) setAttr(root, "aria-disabled", "true");
  else root.removeAttribute?.("aria-disabled");

  // 动态保存最新回调与同步选项，供单一 keydown 监听器读取，避免重复绑定或闭包陈旧。
  root._segmentedConfig = {
    onSelect: typeof onSelect === "function" ? onSelect : null,
    syncPressed: Boolean(syncPressed),
  };

  if (typeof onSelect === "function" && !root._segmentedKeyboardBound) {
    root._segmentedKeyboardBound = true;
    const handleKeyDown = event => {
      if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(event?.key)) return;
      const config = root._segmentedConfig;
      if (typeof config?.onSelect !== "function") return;
      if (root.getAttribute?.("aria-disabled") === "true") return;
      const items = (
        Array.isArray(root._segmentedItems)
          ? root._segmentedItems
          : typeof root.querySelectorAll === "function"
            ? [...root.querySelectorAll(".ui-segmented-item")]
            : []
      ).filter(item => !item.disabled);
      if (!items.length) return;
      const targetItem = event.target?.closest?.(".ui-segmented-item") || event.target;
      let currentIndex = items.indexOf(targetItem);
      if (currentIndex < 0) {
        currentIndex = items.findIndex(item => item.getAttribute?.("aria-selected") === "true");
      }
      let nextIndex = currentIndex >= 0 ? currentIndex : 0;
      if (event.key === "Home") nextIndex = 0;
      else if (event.key === "End") nextIndex = items.length - 1;
      else if (event.key === "ArrowRight") nextIndex = (nextIndex + 1) % items.length;
      else if (event.key === "ArrowLeft") nextIndex = (nextIndex - 1 + items.length) % items.length;
      const next = items[nextIndex];
      if (!next) return;
      event.preventDefault?.();
      const nextValue = getSegmentedItemValue(next);
      setSegmentedValue(root, nextValue, { syncPressed: Boolean(config.syncPressed) });
      next.focus?.({ preventScroll: true });
      config.onSelect(nextValue, next, event);
    };
    if (typeof root.addEventListener === "function") root.addEventListener("keydown", handleKeyDown);
    else root.onkeydown = handleKeyDown;
  }
  return root;
}

/**
 * 创建符合 DESIGN.md 的统一分段切换器（支持 md 28px / sm 22px 两档及完整键盘导航）。
 */
export function createSegmented({
  options = [],
  value = "",
  size = "md",
  ariaLabel = "",
  className = "",
  itemClassName = "",
  disabled = false,
  syncPressed = false,
  onChange = null,
} = {}) {
  const root = element("div", "");
  const items = [];
  let currentValue = String(value ?? "");

  const commit = (nextValue, item, event) => {
    if (disabled || item?.disabled) return;
    currentValue = String(nextValue ?? "");
    setSegmentedValue(root, currentValue, { syncPressed });
    onChange?.(currentValue, event);
  };

  for (const opt of options) {
    const optValue = String(opt?.value ?? "");
    const item = element("button", mergeClassList("ui-segmented-item", [itemClassName, opt?.className || ""]), opt?.label ?? optValue);
    item.type = "button";
    setAttr(item, "role", "tab");
    if (opt?.id) item.id = opt.id;
    if (opt?.title) item.title = opt.title;
    if (opt?.ariaLabel) setAttr(item, "aria-label", opt.ariaLabel);
    if (opt?.ariaControls) setAttr(item, "aria-controls", opt.ariaControls);
    // 真实浏览器中 HTMLElement.prototype.dataset 为只读 getter，严格模式下不得对已有 dataset 赋值。
    setAttr(item, "data-segmented-value", optValue);
    if (!item.dataset) item.dataset = {};
    item.dataset.segmentedValue = optValue;
    if (opt?.dataset && typeof opt.dataset === "object") {
      Object.assign(item.dataset, opt.dataset);
    }
    item.disabled = Boolean(disabled || opt?.disabled);
    item.onclick = event => commit(optValue, item, event);
    items.push(item);
    root.append(item);
  }

  root._segmentedItems = items;
  applySegmented(root, {
    size,
    ariaLabel,
    className,
    disabled,
    syncPressed,
    onSelect: (nextValue, item, event) => commit(nextValue, item, event),
  });
  setSegmentedValue(root, currentValue, { syncPressed });

  return {
    root,
    items,
    setValue(nextValue) {
      currentValue = String(nextValue ?? "");
      setSegmentedValue(root, currentValue, { syncPressed });
    },
    setDisabled(nextDisabled) {
      disabled = Boolean(nextDisabled);
      if (disabled) setAttr(root, "aria-disabled", "true");
      else root.removeAttribute?.("aria-disabled");
      for (let i = 0; i < items.length; i++) {
        items[i].disabled = Boolean(disabled || options[i]?.disabled);
      }
      setSegmentedValue(root, currentValue, { syncPressed });
    },
  };
}
