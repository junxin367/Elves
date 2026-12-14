// 通用 DOM 辅助：查询、创建元素、按钮、类名合并、属性写入与尺寸归一化。不依赖任何会话业务状态。

const DEFAULT_CONTROL_SIZES = Object.freeze(["sm", "md", "lg"]);

export const $ = (selector, root = document) => root.querySelector(selector);
export const element = (tag, className, text, doc = document) => {
  const node = doc.createElement(tag);
  if (className) node.className = className;
  if (text != null) node.textContent = text;
  return node;
};
export function mergeClassList(existing = "", tokens = []) {
  const seen = new Set();
  const ordered = [];
  for (const raw of `${existing} ${tokens.join(" ")}`.split(/\s+/)) {
    if (!raw || seen.has(raw)) continue;
    seen.add(raw);
    ordered.push(raw);
  }
  return ordered.join(" ");
}
export function setAttr(node, name, value) {
  if (typeof node?.setAttribute === "function") node.setAttribute(name, value);
}
export function normalizeSize(size, allowed = DEFAULT_CONTROL_SIZES, fallback = "md") {
  return allowed.includes(size) ? size : fallback;
}
export function button(text, label, action, className = "") {
  const node = element("button", className, text);
  node.type = "button";
  node.title = label;
  node.setAttribute("aria-label", label);
  node.addEventListener("click", action);
  return node;
}
export function readCssPx(node, prop, fallback) {
  const inlineRaw = node?.style?.getPropertyValue?.(prop) ?? node?.style?.values?.get?.(prop);
  const inlineNum = Number.parseFloat(inlineRaw);
  if (Number.isFinite(inlineNum) && inlineNum > 0) return inlineNum;
  const computedRaw = typeof window !== "undefined" ? window.getComputedStyle?.(node)?.getPropertyValue?.(prop) : "";
  const computedNum = Number.parseFloat(computedRaw);
  return Number.isFinite(computedNum) && computedNum > 0 ? computedNum : fallback;
}
export function createSkeletonBox(width = "", height = "", extraClass = "", { display = "" } = {}) {
  const node = element("span", extraClass ? `ui-skel ${extraClass}` : "ui-skel");
  if (node.style) {
    if (width) node.style.width = width;
    if (height) node.style.height = height;
    if (display) node.style.display = display;
  }
  node.setAttribute("aria-hidden", "true");
  return node;
}
