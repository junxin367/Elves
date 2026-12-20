/**
 * 大文件虚拟源码高度上限与比例滚动映射辅助模块（LP-0744 按 6072e9be6 恢复，旧位置 assets/harness/file-preview.js:72-86）：
 * Chromium 布局高度存在上限；超过 8,000,000px 的海量短行按比例映射容器总高与滚动位置，保证末尾仍可达且总高度严格 <= 8,000,000px。
 */
export const VIRTUAL_SOURCE_MAX_HEIGHT_PX = 8_000_000;

export function computeVirtualSourceHeightPx(rawContentHeight: number, paddingPx = 16): number {
  const safeContent = Number.isFinite(rawContentHeight) && rawContentHeight > 0 ? rawContentHeight : 0;
  const safePad = Number.isFinite(paddingPx) && paddingPx > 0 ? paddingPx : 0;
  return Math.min(safeContent + safePad, VIRTUAL_SOURCE_MAX_HEIGHT_PX);
}

export function isVirtualSourceHeightCapped(rawContentHeight: number, paddingPx = 16): boolean {
  return rawContentHeight + paddingPx > VIRTUAL_SOURCE_MAX_HEIGHT_PX;
}

/**
 * 当虚拟总高超过 8,000,000px 触发比例映射时，把 DOM 滚动容器 scrollTop 换算为虚拟器逻辑 scrollTop。
 */
export function mapDomScrollTopToVirtual(domScrollTop: number, rawContentHeight: number, viewportHeight: number, paddingPx = 16): number {
  if (!isVirtualSourceHeightCapped(rawContentHeight, paddingPx)) return domScrollTop;
  const capped = VIRTUAL_SOURCE_MAX_HEIGHT_PX;
  const viewH = Math.max(1, viewportHeight || 600);
  const maxDomScroll = Math.max(1, capped - viewH);
  const maxVirtualScroll = Math.max(0, rawContentHeight + paddingPx - viewH);
  const clampedDom = Math.max(0, Math.min(maxDomScroll, domScrollTop));
  return (clampedDom / maxDomScroll) * maxVirtualScroll;
}

/**
 * 当虚拟总高超过 8,000,000px 触发比例映射时，把虚拟行在虚拟坐标系中的 start 映射到当前视口附近的 DOM Y 坐标，
 * 确保行间距不重叠且始终落在 [0, VIRTUAL_SOURCE_MAX_HEIGHT_PX] 内。
 */
export function computeVirtualSourceRowTranslateY(params: {
  readonly rowStart: number;
  readonly rawContentHeight: number;
  readonly domScrollTop: number;
  readonly viewportHeight: number;
  readonly paddingPx?: number;
}): number {
  const { rowStart, rawContentHeight, domScrollTop, viewportHeight, paddingPx = 16 } = params;
  if (!isVirtualSourceHeightCapped(rawContentHeight, paddingPx)) return rowStart;
  const virtualScrollTop = mapDomScrollTopToVirtual(domScrollTop, rawContentHeight, viewportHeight, paddingPx);
  const mapped = domScrollTop + (rowStart - virtualScrollTop);
  return Math.max(0, Math.min(VIRTUAL_SOURCE_MAX_HEIGHT_PX - paddingPx, mapped));
}
