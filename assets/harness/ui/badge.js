// 统一状态标签 / 徽章组件：遵循根 DESIGN.md 语义色与紧凑标签规范（6 种语义变体、md 22px / sm 20px、可选 6px 状态圆点）。
// 仅依赖 ui/ 层内部模块，不引用 core/ 或 features/；同时供代理管理器通过 @harness-ui/badge.js 复用。

import { element } from "./dom.js";

export const BADGE_VARIANTS = Object.freeze(["neutral", "primary", "success", "warning", "danger", "info"]);
export const BADGE_SIZES = Object.freeze(["md", "sm"]);

function normalizeBadgeVariant(variant) {
  return BADGE_VARIANTS.includes(variant) ? variant : "neutral";
}

function normalizeBadgeSize(size) {
  return BADGE_SIZES.includes(size) ? size : "md";
}

function joinBadgeClasses(existing = "", tokens = []) {
  const seen = new Set();
  const ordered = [];
  for (const raw of `${existing} ${tokens.join(" ")}`.split(/\s+/)) {
    if (!raw || seen.has(raw)) continue;
    seen.add(raw);
    ordered.push(raw);
  }
  return ordered.join(" ");
}

function createBadgeNode(tag, className = "", text = undefined) {
  if (typeof element === "function") return element(tag, className, text);
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text != null) node.textContent = text;
  return node;
}

/**
 * 切换已有徽章的语义变体与尺寸档位，同时保留业务额外类名。
 */
export function setBadgeVariant(node, { variant = "neutral", size = "md", className = "" } = {}) {
  if (!node) return node;
  const preserved = String(node.className || "")
    .split(/\s+/)
    .filter(token => token && !token.startsWith("ui-badge"));
  const resolvedVariant = normalizeBadgeVariant(variant);
  const resolvedSize = normalizeBadgeSize(size);
  const tokens = ["ui-badge", `ui-badge--${resolvedVariant}`];
  if (resolvedSize !== "md") tokens.push(`ui-badge--${resolvedSize}`);
  if (className) tokens.push(className);
  node.className = joinBadgeClasses(preserved.join(" "), tokens);
  return node;
}

/**
 * 为已存在的行内节点应用统一 .ui-badge 样式与语义变体。
 */
export function applyBadge(node, {
  variant = "neutral",
  size = "md",
  className = "",
  title = "",
  ariaLabel = "",
} = {}) {
  if (!node) return null;
  setBadgeVariant(node, { variant, size, className });
  if (title) node.title = title;
  if (ariaLabel && typeof node.setAttribute === "function") node.setAttribute("aria-label", ariaLabel);
  return node;
}

/**
 * 创建符合 DESIGN.md 的统一状态标签 / 徽章。
 */
export function createBadge({
  label = "",
  variant = "neutral",
  size = "md",
  dot = false,
  title = "",
  ariaLabel = "",
  className = "",
} = {}) {
  const node = createBadgeNode("span", "", dot ? undefined : label);
  applyBadge(node, { variant, size, className, title, ariaLabel });
  if (dot) {
    const dotNode = createBadgeNode("span", "ui-badge-dot");
    dotNode.setAttribute?.("aria-hidden", "true");
    node.append(dotNode);
    if (label) node.append(createBadgeNode("span", "", label));
  }
  return node;
}
