// 统一状态标签 / 徽章组件：遵循根 DESIGN.md 语义色与紧凑标签规范（6 种语义变体、md 22px / sm 20px、可选 6px 状态圆点）。
// 仅依赖 ui/ 层内部模块，不引用 core/ 或 features/；同时供代理管理器通过 @harness-ui/badge.js 复用。

import { element, mergeClassList, normalizeSize } from "./dom.js";

export const BADGE_VARIANTS = Object.freeze(["neutral", "primary", "success", "warning", "danger", "info"]);
export const BADGE_SIZES = Object.freeze(["md", "sm"]);

function normalizeBadgeVariant(variant) {
  return BADGE_VARIANTS.includes(variant) ? variant : "neutral";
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
  const resolvedSize = normalizeSize(size, BADGE_SIZES);
  const tokens = ["ui-badge", `ui-badge--${resolvedVariant}`];
  if (resolvedSize !== "md") tokens.push(`ui-badge--${resolvedSize}`);
  if (className) tokens.push(className);
  node.className = mergeClassList(preserved.join(" "), tokens);
  return node;
}

/**
 * 为已存在的行内节点应用统一 .ui-badge 样式与语义变体。
 */
export function applyBadge(node, { variant = "neutral", size = "md", className = "", title = "", ariaLabel = "" } = {}) {
  if (!node) return null;
  setBadgeVariant(node, { variant, size, className });
  if (title) node.title = title;
  if (ariaLabel && typeof node.setAttribute === "function") node.setAttribute("aria-label", ariaLabel);
  return node;
}

/**
 * 创建符合 DESIGN.md 的统一状态标签 / 徽章。
 */
export function createBadge({ label = "", variant = "neutral", size = "md", dot = false, title = "", ariaLabel = "", className = "" } = {}) {
  const node = element("span", "", dot ? undefined : label);
  applyBadge(node, { variant, size, className, title, ariaLabel });
  if (dot) {
    const dotNode = element("span", "ui-badge-dot");
    dotNode.setAttribute?.("aria-hidden", "true");
    node.append(dotNode);
    if (label) node.append(element("span", "", label));
  }
  return node;
}
