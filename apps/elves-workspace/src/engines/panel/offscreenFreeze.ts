// OPT-025 O(log N) 离屏严格冻结、视口正中心字符级阅读锚定及中线/对称外边线几何引擎：
// 1. 推栏/侧栏/拖拽调宽瞬间，以 O(log N) 二分查找视口扩展区间 [top - 40, bottom + 40] 及上下 ±3 张缓冲消息项，
//    将其余离屏消息项严格冻结为 content-visibility: hidden（零 !important），单帧仅重排 8~10 张屏内项稳跑 60fps；
// 2. 视口正中心阅读锚定：贴顶（<=2px）锁 0、贴底（<=4px 或 autoFollow）保持吸底、中段按字符级 (50% X, 50% Y) 精准锁行，
//    并兜底到最小子块纵比，由锚定执行器在 ResizeObserver 回调与推栏起止同步回写 scrollTop；
// 3. 中线 + 对称外边线纯数学计算函数与 workspace-app.css 保持 1:1 公式同构，确保展开与收起 100% 严格可逆。

import { readDockReservePx } from "../virtual/dockReserve";
import type { ScrollAnchorController } from "../virtual/scrollAnchor";
import { clearStagedLayoutMotionTarget, peekStagedLayoutMotionTarget, stageNextLayoutMotionTarget } from "./layoutMotionTarget";

export { stageNextLayoutMotionTarget };
import { writeTranscriptScrollTop } from "../virtual/transcriptScrollWriter";

export const LAYOUT_MOTION_FREEZE_CLASS = "layout-motion-freeze-offscreen";
export const LAYOUT_MOTION_VISIBLE_CLASS = "layout-motion-visible";
export const LAYOUT_MOTION_FROZEN_ATTR = "data-layout-motion-frozen";
export const OFFSCREEN_VIEWPORT_BUFFER_PX = 40;
export const OFFSCREEN_VISIBLE_PAD_ITEMS = 3;

/** 判断消息项当前是否处于 OPT-025 离屏冻结状态（供 TanStack Virtual measureElement 防 0px 塌缩回写）。 */
export function isElementOffscreenFrozen(el: Element | null | undefined): boolean {
  if (!el) return false;
  if (el.getAttribute(LAYOUT_MOTION_FROZEN_ATTR) === "true") return true;
  const parent = el.parentElement;
  return Boolean(parent?.classList?.contains(LAYOUT_MOTION_FREEZE_CLASS) && !el.classList?.contains(LAYOUT_MOTION_VISIBLE_CLASS));
}

export interface CenterlineOuterEdgeInput {
  readonly viewportWidth: number;
  readonly mainNavWidth?: number;
  readonly sidebarWidth?: number;
  readonly readerWidth?: number;
  readonly contentLimit?: number;
  readonly gutter?: number;
}

export type CenterlineLayoutPhase = "pinned-rest" | "centered-shift" | "shrinking";

export interface CenterlineOuterEdgeResult {
  readonly columnWidth: number;
  readonly halfWidth: number;
  readonly restCenter: number;
  readonly outerEdgeX: number;
  readonly center: number;
  readonly paddingStart: number;
  readonly paddingEnd: number;
  readonly contentWidth: number;
  readonly scrollToBottomLeftPx: number;
  readonly phase: CenterlineLayoutPhase;
}

/**
 * 与 apps/elves-workspace/src/styles/workspace-app.css 完全同构的纯数学公式：
 * - restCenter = max(gutter + halfWidth, viewportWidth / 2 - mainNavWidth - sidebarWidth)
 * - outerEdgeX = 2 * restCenter
 * - center = min(restCenter, columnWidth / 2)
 * - paddingStart = max(gutter, center - halfWidth)
 * - paddingEnd = max(gutter, columnWidth - 2 * halfWidth - paddingStart)
 */
export function computeCenterlineOuterEdgeLayout(input: CenterlineOuterEdgeInput): CenterlineOuterEdgeResult {
  const viewportWidth = Math.max(0, input.viewportWidth);
  const mainNavWidth = Math.max(0, input.mainNavWidth ?? 52);
  const sidebarWidth = Math.max(0, input.sidebarWidth ?? 280);
  const readerWidth = Math.max(0, input.readerWidth ?? 0);
  const contentLimit = Math.max(0, input.contentLimit ?? 950);
  const gutter = Math.max(0, input.gutter ?? 24);

  const columnWidth = Math.max(0, viewportWidth - mainNavWidth - sidebarWidth - readerWidth);
  const halfWidth = Math.min(contentLimit / 2, Math.max(0, (columnWidth - 2 * gutter) / 2));
  const restCenter = Math.max(gutter + halfWidth, viewportWidth / 2 - mainNavWidth - sidebarWidth);
  const outerEdgeX = restCenter * 2;
  const colHalf = columnWidth / 2;
  const center = Math.min(restCenter, colHalf);
  const paddingStart = Math.max(gutter, center - halfWidth);
  const paddingEnd = Math.max(gutter, columnWidth - 2 * halfWidth - paddingStart);
  const contentWidth = Math.max(0, columnWidth - paddingStart - paddingEnd);
  const scrollToBottomLeftPx = colHalf + (paddingStart - paddingEnd) / 2;

  let phase: CenterlineLayoutPhase;
  if (columnWidth < contentLimit + 2 * gutter - 0.01) {
    phase = "shrinking";
  } else if (colHalf < restCenter - 0.01) {
    phase = "centered-shift";
  } else {
    phase = "pinned-rest";
  }

  return {
    columnWidth,
    halfWidth,
    restCenter,
    outerEdgeX,
    center,
    paddingStart,
    paddingEnd,
    contentWidth,
    scrollToBottomLeftPx,
    phase,
  };
}

export interface VerticalBounds {
  readonly top: number;
  readonly bottom: number;
}

export interface VisibleRangeResult {
  readonly first: number;
  readonly last: number;
  readonly binarySteps: number;
}

/**
 * O(log N) 二分定位与视口扩展区间 [viewportTop - bufferPx, viewportBottom + bufferPx] 相交的首尾消息项，
 * 并向两侧额外保留 pad 项缓冲（默认 ±3 项）。
 */
export function findVisibleItemRange<T>(
  items: readonly T[],
  getBounds: (item: T, index: number) => VerticalBounds,
  viewportTop: number,
  viewportBottom: number,
  options: { readonly bufferPx?: number; readonly pad?: number } = {},
): VisibleRangeResult {
  const n = items.length;
  if (n === 0) {
    return { first: 0, last: -1, binarySteps: 0 };
  }
  const bufferPx = options.bufferPx ?? OFFSCREEN_VIEWPORT_BUFFER_PX;
  const pad = Math.max(0, options.pad ?? OFFSCREEN_VISIBLE_PAD_ITEMS);
  const topThreshold = viewportTop - bufferPx;
  const bottomThreshold = viewportBottom + bufferPx;

  let lo = 0;
  let hi = n - 1;
  let binarySteps = 0;
  while (lo < hi) {
    binarySteps += 1;
    const mid = (lo + hi) >> 1;
    if (getBounds(items[mid]!, mid).bottom < topThreshold) {
      lo = mid + 1;
    } else {
      hi = mid;
    }
  }

  let lastVis = lo;
  while (lastVis < n - 1 && getBounds(items[lastVis]!, lastVis).top <= bottomThreshold) {
    lastVis += 1;
  }

  return {
    first: Math.max(0, lo - pad),
    last: Math.min(n - 1, lastVis + pad),
    binarySteps,
  };
}

export interface OffscreenFreezeStats {
  readonly totalCount: number;
  readonly visibleCount: number;
  readonly frozenCount: number;
  readonly binarySteps: number;
}

export interface OffscreenFreezeController {
  readonly freeze: (
    listEl: HTMLElement | null,
    scrollEl: HTMLElement | null,
    options?: { readonly anchorEl?: Element | null; readonly pad?: number },
  ) => OffscreenFreezeStats;
  readonly unfreeze: () => void;
  readonly isFrozen: () => boolean;
}

function collectFreezableMessageItems(listEl: HTMLElement): HTMLElement[] {
  const result: HTMLElement[] = [];
  const children = listEl.children;
  for (let i = 0; i < children.length; i += 1) {
    const child = children[i];
    if (!(child instanceof HTMLElement)) continue;
    // 仅冻结消息/回合项节点，严禁冻结顶部哨兵、response-spacer 或加载占位
    if (child.hasAttribute("data-index") || child.classList.contains("message-turn-item")) {
      result.push(child);
    }
  }
  return result;
}

function resolveDirectMessageItem(listEl: HTMLElement, node: Node | null | undefined): HTMLElement | null {
  if (!node) return null;
  let cur: Node | null = node.nodeType === 1 ? node : node.parentElement;
  while (cur && cur.parentElement && cur.parentElement !== listEl) {
    cur = cur.parentElement;
  }
  if (cur instanceof HTMLElement && cur.parentElement === listEl) {
    return cur;
  }
  return null;
}

function collectSelectionProtectedItems(listEl: HTMLElement): HTMLElement[] {
  if (typeof window === "undefined" || typeof window.getSelection !== "function") return [];
  const selection = window.getSelection();
  if (!selection || selection.rangeCount === 0 || selection.isCollapsed) return [];
  const items: HTMLElement[] = [];
  const range = selection.getRangeAt(0);
  const startItem = resolveDirectMessageItem(listEl, range.startContainer);
  const endItem = resolveDirectMessageItem(listEl, range.endContainer);
  if (startItem) items.push(startItem);
  if (endItem && endItem !== startItem) items.push(endItem);
  return items;
}

/**
 * 创建 O(log N) 离屏严格冻结控制器：
 * - 冻结期仅保留视口内及上下 ±3 张卡片 + 锚点项 + 文本选区起止项为 visible；
 * - 解冻或快速打断时幂等清空全部类，保证 0 残留。
 */
export function createOffscreenFreezeController(): OffscreenFreezeController {
  let activeListEl: HTMLElement | null = null;
  const visibleItems = new Set<HTMLElement>();
  const frozenItems = new Set<HTMLElement>();

  const unfreeze = () => {
    const prevListEl = activeListEl;
    if (prevListEl) {
      prevListEl.classList.remove(LAYOUT_MOTION_FREEZE_CLASS);
      // 同步清理过渡期间新挂载进视口并自动补标 .layout-motion-visible 的虚拟项，确保解冻后 0 残留。
      const children = prevListEl.children;
      for (let i = 0; i < children.length; i += 1) {
        const child = children[i];
        if (!(child instanceof HTMLElement)) continue;
        child.classList.remove(LAYOUT_MOTION_VISIBLE_CLASS);
        if (child.hasAttribute(LAYOUT_MOTION_FROZEN_ATTR)) {
          child.removeAttribute(LAYOUT_MOTION_FROZEN_ATTR);
          if (child.style) child.style.containIntrinsicBlockSize = "";
        }
      }
      activeListEl = null;
    }
    for (const item of visibleItems) {
      item.classList.remove(LAYOUT_MOTION_VISIBLE_CLASS);
    }
    visibleItems.clear();
    for (const item of frozenItems) {
      item.removeAttribute?.(LAYOUT_MOTION_FROZEN_ATTR);
      if (item.style) item.style.containIntrinsicBlockSize = "";
    }
    frozenItems.clear();
  };

  const freeze = (
    listEl: HTMLElement | null,
    scrollEl: HTMLElement | null,
    options: { readonly anchorEl?: Element | null; readonly pad?: number } = {},
  ): OffscreenFreezeStats => {
    unfreeze();
    if (!listEl || !scrollEl) {
      return { totalCount: 0, visibleCount: 0, frozenCount: 0, binarySteps: 0 };
    }
    const items = collectFreezableMessageItems(listEl);
    const totalCount = items.length;
    if (totalCount === 0) {
      return { totalCount: 0, visibleCount: 0, frozenCount: 0, binarySteps: 0 };
    }

    // 虚拟化场景按视觉垂直位置升序排列（保障二分单调性）
    const orderedItems = items.length > 1 ? [...items].sort((a, b) => a.getBoundingClientRect().top - b.getBoundingClientRect().top) : items;
    const viewportRect = scrollEl.getBoundingClientRect();
    const range = findVisibleItemRange(
      orderedItems,
      el => {
        const rect = el.getBoundingClientRect();
        return { top: rect.top, bottom: rect.bottom };
      },
      viewportRect.top,
      viewportRect.bottom,
      { pad: options.pad ?? OFFSCREEN_VISIBLE_PAD_ITEMS },
    );

    const markVisible = (el: HTMLElement | null) => {
      if (!el || visibleItems.has(el)) return;
      el.classList.add(LAYOUT_MOTION_VISIBLE_CLASS);
      visibleItems.add(el);
    };

    for (let i = range.first; i <= range.last; i += 1) {
      markVisible(orderedItems[i] ?? null);
    }

    if (options.anchorEl) {
      markVisible(resolveDirectMessageItem(listEl, options.anchorEl));
    }
    for (const selItem of collectSelectionProtectedItems(listEl)) {
      markVisible(selItem);
    }

    // 用户要求（OPT-025 / 2026-12-18 补充 Bug 3）：
    // 挂 content-visibility: hidden 前按当前实测高度锁定 contain-intrinsic-block-size 并打标 data-layout-motion-frozen，
    // 保留 60fps 离屏跳过布局/绘制收益，同时杜绝冻结项塌缩为 0px 引发 TanStack Virtual ResizeObserver 重算与整页跳动闪烁。
    for (const item of orderedItems) {
      if (visibleItems.has(item)) continue;
      const height = item.getBoundingClientRect().height;
      if (height > 0 && item.style) {
        // 用户要求（UI-021 / A4）：冻结时按实测浮点高度直接锁高，不再取整，避免解冻前后累计亚像素误差。
        item.style.containIntrinsicBlockSize = `${height}px`;
      }
      item.setAttribute?.(LAYOUT_MOTION_FROZEN_ATTR, "true");
      frozenItems.add(item);
    }

    listEl.classList.add(LAYOUT_MOTION_FREEZE_CLASS);
    activeListEl = listEl;

    const visibleCount = visibleItems.size;
    return {
      totalCount,
      visibleCount,
      frozenCount: Math.max(0, totalCount - visibleCount),
      binarySteps: range.binarySteps,
    };
  };

  return {
    freeze,
    unfreeze,
    isFrozen: () => activeListEl !== null,
  };
}

export type CenterReadingAnchor =
  | { readonly mode: "top"; readonly msgEl: null }
  | { readonly mode: "bottom"; readonly msgEl: null }
  | {
      readonly mode: "target";
      readonly el: HTMLElement;
      readonly viewportOffsetY: number;
      readonly msgEl: HTMLElement | null;
    }
  | {
      readonly mode: "char";
      readonly node: Text;
      readonly offset: number;
      readonly centerOffset: number;
      readonly msgEl: HTMLElement | null;
    }
  | {
      readonly mode: "block";
      readonly el: HTMLElement;
      readonly ratio: number;
      readonly msgEl: HTMLElement | null;
    };

/**
 * UI-050（4.1-3 / F5）：先核对列表归属再消费清空单槽推栏目标（严禁先删后查误吞侧边会话同帧登记目标）；
 * 仅当目标仍挂载于当前 listEl 且点击瞬间位于有效可视区内（扣减停靠留白）时清槽并返回 `{ mode: "target" }` 锚点。
 */
export function consumeStagedLayoutMotionTarget(scrollEl: HTMLElement | null, listEl: HTMLElement | null): CenterReadingAnchor | null {
  const staged = peekStagedLayoutMotionTarget();
  if (!staged) return null;
  const { el, capturedTop, gen } = staged;
  if (!el.isConnected) {
    clearStagedLayoutMotionTarget(gen);
    return null;
  }
  if (!scrollEl || !listEl || typeof listEl.contains !== "function" || !listEl.contains(el)) {
    return null;
  }
  clearStagedLayoutMotionTarget(gen);
  const viewportRect = scrollEl.getBoundingClientRect();
  const visibleHeight = Math.max(0, viewportRect.height - readDockReservePx(scrollEl));
  if (!(visibleHeight > 0)) return null;
  if (capturedTop < viewportRect.top || capturedTop > viewportRect.top + visibleHeight) {
    return null;
  }
  return {
    mode: "target",
    el,
    viewportOffsetY: capturedTop - viewportRect.top,
    msgEl: resolveDirectMessageItem(listEl, el),
  };
}

function clampNum(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function getCharRect(node: Text, offset: number): DOMRect | null {
  if (!node.isConnected || !node.length || typeof document === "undefined" || typeof document.createRange !== "function") {
    return null;
  }
  const range = document.createRange();
  const start = clampNum(offset, 0, node.length - 1);
  range.setStart(node, start);
  range.setEnd(node, Math.min(start + 1, node.length));
  const rect = range.getBoundingClientRect();
  return rect && rect.height > 0 ? rect : null;
}

function probeCaretAtPoint(x: number, y: number): { node: Node; offset: number } | null {
  if (typeof document === "undefined") return null;
  const doc = document as Document & {
    caretPositionFromPoint?: (px: number, py: number) => { offsetNode: Node | null; offset: number } | null;
    caretRangeFromPoint?: (px: number, py: number) => Range | null;
  };
  if (typeof doc.caretPositionFromPoint === "function") {
    const pos = doc.caretPositionFromPoint(x, y);
    if (pos?.offsetNode) return { node: pos.offsetNode, offset: pos.offset };
  }
  if (typeof doc.caretRangeFromPoint === "function") {
    const rng = doc.caretRangeFromPoint(x, y);
    if (rng?.startContainer) return { node: rng.startContainer, offset: rng.startOffset };
  }
  return null;
}

/**
 * 捕获主会话视口正中心阅读锚点：
 * - 贴顶（scrollTop <= 2px）锁 0；
 * - 贴底（autoFollow 或距底 <= 4px）保持吸底；
 * - 中段优先按字符级 (50% X, 50% Y) 精准定位文本节点偏移，无文本命中时按 O(log N) 二分回退到最小子块纵比。
 */
export function captureCenterReadingAnchor(
  scrollEl: HTMLElement | null,
  listEl: HTMLElement | null,
  options: { readonly isAutoFollowing?: boolean } = {},
): CenterReadingAnchor | null {
  if (!scrollEl) return null;
  const maxScroll = Math.max(0, scrollEl.scrollHeight - scrollEl.clientHeight);
  if (scrollEl.scrollTop <= 2) {
    return { mode: "top", msgEl: null };
  }
  if (options.isAutoFollowing === true || (maxScroll > 20 && maxScroll - scrollEl.scrollTop <= 4)) {
    return { mode: "bottom", msgEl: null };
  }
  if (!listEl) {
    return { mode: "top", msgEl: null };
  }

  const viewportRect = scrollEl.getBoundingClientRect();
  const listRect = listEl.getBoundingClientRect();
  const visibleHeight = Math.max(0, viewportRect.height - readDockReservePx(scrollEl));
  if (!(visibleHeight > 0 && listRect.width > 0)) {
    return { mode: "top", msgEl: null };
  }
  const visibleBottom = viewportRect.top + visibleHeight;
  const centerY = viewportRect.top + visibleHeight / 2;

  // 1. 字符级精准命中视口正中心 (50% X, 50% Y) 及其周围细密探针网格（扣减叠层留白，避免锚定到停靠区后方）
  const yProbes = [0, -10, 10, -24, 24, -44, 44];
  const xProbes = [0.5, 0.35, 0.65, 0.2, 0.8, 0.1];
  for (const dy of yProbes) {
    const y = clampNum(centerY + dy, viewportRect.top + 4, Math.max(viewportRect.top + 4, visibleBottom - 4));
    for (const xr of xProbes) {
      const x = listRect.left + listRect.width * xr;
      const hit = probeCaretAtPoint(x, y);
      if (hit && hit.node.nodeType === 3 && listEl.contains(hit.node) && hit.node.textContent?.trim()) {
        const textNode = hit.node as Text;
        const rect = getCharRect(textNode, hit.offset);
        if (rect && rect.bottom > viewportRect.top && rect.top < visibleBottom) {
          const charMidY = (rect.top + rect.bottom) / 2;
          return {
            mode: "char",
            node: textNode,
            offset: clampNum(hit.offset, 0, Math.max(0, textNode.length - 1)),
            centerOffset: charMidY - centerY,
            msgEl: resolveDirectMessageItem(listEl, textNode),
          };
        }
      }
    }
  }

  // 2. 块级兜底：O(log N) 二分命中穿过视口中心的消息项，并下钻到最贴近中心线的细粒度子块按纵比锚定
  const items = collectFreezableMessageItems(listEl);
  if (items.length === 0) return { mode: "top", msgEl: null };
  const ordered = items.length > 1 ? [...items].sort((a, b) => a.getBoundingClientRect().top - b.getBoundingClientRect().top) : items;
  let lo = 0;
  let hi = ordered.length - 1;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (ordered[mid]!.getBoundingClientRect().bottom < centerY) lo = mid + 1;
    else hi = mid;
  }
  const msgEl = ordered[lo] ?? null;
  if (!msgEl) return { mode: "top", msgEl: null };

  const subNodes = msgEl.querySelectorAll<HTMLElement>("tr, p, li, pre, blockquote, article");
  let bestEl: HTMLElement = msgEl;
  let bestDist = Number.POSITIVE_INFINITY;
  for (const sub of subNodes) {
    const rect = sub.getBoundingClientRect();
    if (!(rect.height > 0)) continue;
    const dist = centerY < rect.top ? rect.top - centerY : centerY > rect.bottom ? centerY - rect.bottom : 0;
    if (dist < bestDist) {
      bestDist = dist;
      bestEl = sub;
      if (dist === 0) break;
    }
  }

  const bestRect = bestEl.getBoundingClientRect();
  const ratio = clampNum((centerY - bestRect.top) / Math.max(1, bestRect.height), 0, 1);
  return { mode: "block", el: bestEl, ratio, msgEl };
}

/**
 * 将主会话滚动位置校准回已捕获的视口正中心阅读锚点（2-pass 收敛至 <= 0.5px）。
 * 写入 scrollTop 时自动包裹 ScrollAnchorController 程序滚动抑制窗口，绝不误解锁贴底跟随。
 */
export function alignCenterReadingAnchor(
  scrollEl: HTMLElement | null,
  anchor: CenterReadingAnchor | null,
  scrollAnchorController?: ScrollAnchorController | null,
): number {
  if (!scrollEl || !scrollEl.isConnected || !anchor) return 0;

  const writeScrollTop = (nextTop: number) => {
    writeTranscriptScrollTop(scrollEl, nextTop, {
      controller: scrollAnchorController,
      epsilonPx: 0.5,
      source: "layout-motion",
    });
  };

  if (anchor.mode === "top") {
    if (scrollEl.scrollTop !== 0) writeScrollTop(0);
    return 0;
  }

  if (anchor.mode === "bottom") {
    writeScrollTop(Math.max(0, scrollEl.scrollHeight - scrollEl.clientHeight));
    return 0;
  }

  const viewportRect = scrollEl.getBoundingClientRect();
  const visibleHeight = Math.max(0, viewportRect.height - readDockReservePx(scrollEl));
  if (!(visibleHeight > 0)) return 0;
  const centerY = viewportRect.top + visibleHeight / 2;
  let lastDelta = 0;

  for (let pass = 0; pass < 2; pass += 1) {
    let delta = 0;
    if (anchor.mode === "char" && anchor.node.isConnected) {
      const rect = getCharRect(anchor.node, anchor.offset);
      if (!rect) break;
      const charMidY = (rect.top + rect.bottom) / 2;
      delta = charMidY - (centerY + anchor.centerOffset);
    } else if (anchor.mode === "target" && anchor.el.isConnected) {
      const rect = anchor.el.getClientRects?.()[0] ?? anchor.el.getBoundingClientRect();
      delta = rect.top - (viewportRect.top + anchor.viewportOffsetY);
    } else if (anchor.mode === "block" && anchor.el.isConnected) {
      const rect = anchor.el.getBoundingClientRect();
      const currentPointY = rect.top + rect.height * anchor.ratio;
      delta = currentPointY - centerY;
    } else {
      break;
    }
    lastDelta = delta;
    if (Math.abs(delta) <= 0.5) break;
    const maxScrollTop = Math.max(0, scrollEl.scrollHeight - scrollEl.clientHeight);
    writeScrollTop(clampNum(scrollEl.scrollTop + delta, 0, maxScrollTop));
  }

  return lastDelta;
}

const transcriptScrollAnchorByElement = new WeakMap<HTMLElement, ScrollAnchorController>();

/** 将虚拟列表滚动容器与其 ScrollAnchorController 绑定于 WeakMap，供推栏/拖拽调宽协调器按当前可见容器零属性钻取定位。 */
export function registerTranscriptScrollAnchorController(scrollEl: HTMLElement | null, controller: ScrollAnchorController | null): () => void {
  if (!scrollEl || !controller) return () => {};
  transcriptScrollAnchorByElement.set(scrollEl, controller);
  return () => {
    if (transcriptScrollAnchorByElement.get(scrollEl) === controller) {
      transcriptScrollAnchorByElement.delete(scrollEl);
    }
  };
}

export function getTranscriptScrollAnchorController(scrollEl: HTMLElement | null): ScrollAnchorController | null {
  return scrollEl ? (transcriptScrollAnchorByElement.get(scrollEl) ?? null) : null;
}

/**
 * 在主工作区容器内精确定位主会话真实滚动容器与虚拟消息列表容器：
 * 优先命中 `#messages [role="log"]` / `.conversation-messages-scroller--main`，避免误命中外层非滚动外壳 `#messages`。
 */
export function resolveMainTranscriptElements(root: HTMLElement | null): {
  readonly scrollEl: HTMLElement | null;
  readonly listEl: HTMLElement | null;
} {
  if (!root) return { scrollEl: null, listEl: null };
  const scrollEl =
    root.querySelector<HTMLElement>('#messages [role="log"]') ??
    root.querySelector<HTMLElement>(".conversation-messages-scroller--main") ??
    root.querySelector<HTMLElement>("#messages");
  const listEl =
    scrollEl?.querySelector<HTMLElement>('[data-role="virtual-transcript-list"]') ??
    root.querySelector<HTMLElement>('[data-role="virtual-transcript-list"]') ??
    scrollEl?.querySelector<HTMLElement>(".messages-inner") ??
    null;
  return { scrollEl, listEl };
}

/** 在主工作区容器内定位右侧多标签阅读器当前可见的侧边会话或子智能体会话滚动容器与虚拟列表。 */
export function resolveActiveReaderTranscriptElements(root: HTMLElement | null): {
  readonly scrollEl: HTMLElement | null;
  readonly listEl: HTMLElement | null;
} {
  if (!root || typeof root.querySelector !== "function") return { scrollEl: null, listEl: null };
  const slotEl = root.querySelector<HTMLElement>('[data-session-keepalive-tab][data-keepalive-visible="true"]');
  if (!slotEl || typeof slotEl.querySelector !== "function") return { scrollEl: null, listEl: null };
  const scrollEl = slotEl.querySelector<HTMLElement>('[role="log"]');
  const listEl = scrollEl?.querySelector<HTMLElement>('[data-role="virtual-transcript-list"]') ?? null;
  return { scrollEl, listEl };
}
