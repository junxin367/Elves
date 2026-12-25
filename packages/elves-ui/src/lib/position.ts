// 通用浮层定位规则：普通按钮菜单、Select 弹层与模型菜单共用同一水平对齐方式。

/** 通用菜单水平展开方向分界（可视区域左侧 65% 向右展开，右侧 35% 向左展开，恰好 65% 归入右侧）。 */
export const MENU_HORIZONTAL_BOUNDARY_RATIO = 0.65;

/** 通用菜单与可视区域边缘的最小留白（px）。 */
export const MENU_VIEWPORT_PADDING_PX = 8;

export interface HorizontalAnchorRect {
  left: number;
  right: number;
}

export interface HorizontalViewportRect {
  left: number;
  width: number;
}

export interface ViewportRect extends HorizontalViewportRect {
  top: number;
  height: number;
}

export type MenuHorizontalAlign = "start" | "end";

/**
 * 读取当前实际可视区域的完整四边几何（包含手机缩放、软键盘或地址栏伸缩产生的 offsetLeft / offsetTop 与实际 width / height）；
 * 水平与垂直维度独立校验并在缺失 visualViewport 时各自回退到 window.innerWidth / window.innerHeight。
 */
export function getVisualViewportRect(fallbackWidth = 1366, fallbackHeight = 768): ViewportRect {
  if (typeof window === "undefined") {
    return { left: 0, top: 0, width: fallbackWidth, height: fallbackHeight };
  }
  const vv = window.visualViewport;
  const hasVvWidth = Boolean(vv && Number.isFinite(vv.width) && vv.width > 0);
  const hasVvHeight = Boolean(vv && Number.isFinite(vv.height) && vv.height > 0);
  const left = hasVvWidth && vv && Number.isFinite(vv.offsetLeft) ? vv.offsetLeft : 0;
  const top = hasVvHeight && vv && Number.isFinite(vv.offsetTop) ? vv.offsetTop : 0;
  const width = hasVvWidth && vv ? vv.width : Number.isFinite(window.innerWidth) && window.innerWidth > 0 ? window.innerWidth : fallbackWidth;
  const height = hasVvHeight && vv ? vv.height : Number.isFinite(window.innerHeight) && window.innerHeight > 0 ? window.innerHeight : fallbackHeight;
  return { left, top, width, height };
}

/**
 * 读取当前实际可视区域的水平边界（包含缩放和平移产生的 offsetLeft 与实际 width）；
 * 无 visualViewport 环境时回退到 window.innerWidth。
 */
export function getVisualViewportHorizontalRect(fallbackWidth = 1366): HorizontalViewportRect {
  const { left, width } = getVisualViewportRect(fallbackWidth);
  return { left, width };
}

/**
 * 用户要求通用菜单按可视区域左 65% / 右 35% 展开：
 * - 入口中心 < 可视区域左边界 + 可视区域宽度 × 0.65 -> "start"（左边缘对齐入口左边缘，向右展开）；
 * - 入口中心 >= 分界（含恰好位于 65% 分界）-> "end"（右边缘对齐入口右边缘，向左展开）。
 * 例外（会话主菜单主区域内 12px 定位、Open in 固定向左等）见 docs/product-standards/core/components.md#已有特殊定位规则。
 */
export function menuHorizontalAlign(anchor: HorizontalAnchorRect, viewport: HorizontalViewportRect): MenuHorizontalAlign {
  const boundary = viewport.left + viewport.width * MENU_HORIZONTAL_BOUNDARY_RATIO;
  return (anchor.left + anchor.right) / 2 < boundary ? "start" : "end";
}

export function menuHorizontalLeft(
  anchor: HorizontalAnchorRect,
  menuWidth: number,
  viewport: HorizontalViewportRect,
  padding = MENU_VIEWPORT_PADDING_PX,
): number {
  const align = menuHorizontalAlign(anchor, viewport);
  const preferred = align === "start" ? anchor.left : anchor.right - menuWidth;
  return Math.max(viewport.left + padding, Math.min(preferred, viewport.left + viewport.width - menuWidth - padding));
}
