/*
 * 紧凑右键菜单（方案 B）纯函数工具模块（零 DOM / React 依赖）：
 * 覆盖平台快捷键映射（macOS ⌘ vs Windows/Linux Ctrl+）、
 * 移动端/Android/触屏退让判定（保留系统原生长按选字与复制粘贴气泡）
 * 以及视口四边防溢出自动翻转定位计算。
 */

import { readCurrentDeviceSurface, type UiSurface } from "../lib/deviceSurface";

export const CONTEXT_MENU_MIN_WIDTH = 176;
// 用户选定右键/复制菜单方案 B：紧凑上下文菜单（图片复制、纯文本复制等）按内容自适应下限 112px，消除 4 字文案右侧空白。
export const COMPACT_CONTEXT_MENU_MIN_WIDTH = 112;
export const CONTEXT_MENU_VIEWPORT_MARGIN = 8;
// 按基线 6072e9be6 assets/harness/ui/popup.js:1089-1113 对齐：水平方向在父子菜单间留出 3px 外扩间隙（不重叠），
// 垂直方向上移 4px（与菜单容器 padding: 4px 对应，使二级菜单首项与父项齐平）。
export const CONTEXT_SUBMENU_OFFSET = 3;
export const CONTEXT_SUBMENU_TOP_OFFSET = 4;
// 按 v0.1.3 基线还原（UIP-0098 / UIP-0103，ui/popup.js:628）：一级右键操作菜单默认最大高度上限 360px（并与 80% 视口高取小，桌面与手机共用）。
export const CONTEXT_MENU_MAX_HEIGHT = 360;

export interface ContextShortcuts {
  cut: string;
  copy: string;
  paste: string;
  selectAll: string;
  cutAria: string;
  copyAria: string;
  pasteAria: string;
  selectAllAria: string;
}

export interface PlatformNavigatorLike {
  platform?: string;
  userAgentData?: {
    platform?: string;
  };
}

/**
 * 按平台返回右键菜单右侧快捷键提示文案与对应 aria-keyshortcuts 值。
 * 对齐 assets/harness/ui/text-context-menu.js（macOS 使用 ⌘/Meta+，其余平台使用 Ctrl+/Control+）。
 */
export function platformContextShortcuts(platformInput?: string | PlatformNavigatorLike | null): ContextShortcuts {
  let resolved = "";
  if (typeof platformInput === "string") {
    resolved = platformInput;
  } else if (platformInput && typeof platformInput === "object") {
    resolved = platformInput.userAgentData?.platform || platformInput.platform || "";
  } else if (platformInput === undefined && typeof globalThis !== "undefined") {
    const nav = (globalThis as { navigator?: PlatformNavigatorLike }).navigator;
    resolved = nav?.userAgentData?.platform || nav?.platform || "";
  }

  const isMac = /Mac/i.test(resolved);
  return isMac
    ? {
        cut: "⌘X",
        copy: "⌘C",
        paste: "⌘V",
        selectAll: "⌘A",
        cutAria: "Meta+X",
        copyAria: "Meta+C",
        pasteAria: "Meta+V",
        selectAllAria: "Meta+A",
      }
    : {
        cut: "Ctrl+X",
        copy: "Ctrl+C",
        paste: "Ctrl+V",
        selectAll: "Ctrl+A",
        cutAria: "Control+X",
        copyAria: "Control+C",
        pasteAria: "Control+V",
        selectAllAria: "Control+A",
      };
}

export interface NativeTouchMenuCheck {
  isAndroidContainer?: boolean;
  pointerType?: string | null;
  isDesktopClient?: boolean;
  uiSurface?: UiSurface;
  /** @deprecated UI-045：保留可选签名仅作向后兼容，静态粗指针不再吞掉桌面鼠标右键。 */
  coarseNoHover?: boolean;
}

/**
 * 手机 / Android / 触屏环境退让给系统原生长按选字与复制粘贴气泡，避免干扰移动端原生文本选择。
 * 用户要求（UI-045）：仅当统一表面为 mobile 或实时事件 pointerType === "touch" 时退让；
 * desktop 表面且非 touch 指针恒不退让（不因静态 coarseNoHover 吞掉桌面鼠标右键）。
 */
export function shouldYieldToNativeTouchMenu({ isAndroidContainer, pointerType = null, isDesktopClient, uiSurface }: NativeTouchMenuCheck = {}): boolean {
  if (isAndroidContainer === true) return true;
  if (pointerType === "touch") return true;
  if (uiSurface === "mobile") return true;
  if (uiSurface === "desktop") return false;
  const resolved = readCurrentDeviceSurface({
    ...(typeof isDesktopClient === "boolean" ? { isDesktopClient } : {}),
    ...(typeof isAndroidContainer === "boolean" ? { isAndroidContainer } : {}),
  });
  if (resolved.isAndroidContainer) return true;
  if (isDesktopClient === true) return false;
  return resolved.uiSurface === "mobile";
}

export interface ContextMenuPositionParams {
  anchorX: number;
  anchorY: number;
  menuWidth: number;
  menuHeight: number;
  viewportWidth: number;
  viewportHeight: number;
  /** 可视视口左偏移（如手机缩放/平移时的 visualViewport.offsetLeft，默认 0） */
  viewportLeft?: number;
  /** 可视视口顶偏移（如手机缩放/软键盘/地址栏伸缩时的 visualViewport.offsetTop，默认 0） */
  viewportTop?: number;
  margin?: number;
  /** 一级菜单最大高度上限（默认 360px，并与 80% 视口高及视口安全边距取小） */
  maxHeightLimit?: number;
}

export interface ContextMenuPositionResult {
  left: number;
  top: number;
  flippedX: boolean;
  flippedY: boolean;
  maxHeight: number;
}

function clampAxis(value: number, min: number, max: number): number {
  if (max < min) return min;
  return Math.max(min, Math.min(value, max));
}

/**
 * 计算一级右键菜单的可用最大高度上限（默认受 360px、80% 视口高与上下安全边距三重钳制）。
 */
export function resolveContextMenuMaxHeight(viewportHeight: number, margin = CONTEXT_MENU_VIEWPORT_MARGIN, maxHeightLimit = CONTEXT_MENU_MAX_HEIGHT): number {
  const safeMargin = Math.max(0, Number.isFinite(margin) ? margin : CONTEXT_MENU_VIEWPORT_MARGIN);
  const vh = Math.max(0, Number.isFinite(viewportHeight) ? viewportHeight : 0);
  const viewportMaxHeight = Math.max(0, Math.floor(vh - safeMargin * 2));
  const ceiling = Number.isFinite(maxHeightLimit) && maxHeightLimit > 0 ? maxHeightLimit : CONTEXT_MENU_MAX_HEIGHT;
  return Math.min(viewportMaxHeight, Math.floor(Math.min(ceiling, vh * 0.8)));
}

/**
 * 计算右键菜单防溢出视口四边自动翻转坐标：
 * - 计入 visualViewport 的 viewportLeft / viewportTop 偏移，兼容手机缩放、地址栏伸缩与软键盘顶起；
 * - 水平默认向右展开；触及右边缘时向左翻转，并始终受 [viewportLeft + margin, viewportLeft + viewportWidth - margin - menuWidth] 夹紧；
 * - 垂直默认向下展开；触及底边缘时向上翻转，并始终受 [viewportTop + margin, viewportTop + viewportHeight - margin - menuHeight] 夹紧；
 * - 视口不足时确保左/顶边不越出安全边距，并返回可用 maxHeight 供菜单内部滚动。
 */
export function computeContextMenuPosition({
  anchorX,
  anchorY,
  menuWidth,
  menuHeight,
  viewportWidth,
  viewportHeight,
  viewportLeft = 0,
  viewportTop = 0,
  margin = CONTEXT_MENU_VIEWPORT_MARGIN,
  maxHeightLimit = CONTEXT_MENU_MAX_HEIGHT,
}: ContextMenuPositionParams): ContextMenuPositionResult {
  const safeMargin = Math.max(0, Number.isFinite(margin) ? margin : CONTEXT_MENU_VIEWPORT_MARGIN);
  const vw = Math.max(0, Number.isFinite(viewportWidth) ? viewportWidth : 0);
  const vh = Math.max(0, Number.isFinite(viewportHeight) ? viewportHeight : 0);
  const vx = Number.isFinite(viewportLeft) ? viewportLeft : 0;
  const vy = Number.isFinite(viewportTop) ? viewportTop : 0;
  const mw = Math.max(0, Number.isFinite(menuWidth) ? menuWidth : 0);
  const mh = Math.max(0, Number.isFinite(menuHeight) ? menuHeight : 0);
  const minLeft = vx + safeMargin;
  const minTop = vy + safeMargin;
  const ax = Number.isFinite(anchorX) ? anchorX : minLeft;
  const ay = Number.isFinite(anchorY) ? anchorY : minTop;

  const maxLeft = Math.max(minLeft, vx + vw - safeMargin - mw);
  const maxTop = Math.max(minTop, vy + vh - safeMargin - mh);

  let left = ax;
  let flippedX = false;
  if (ax + mw > vx + vw - safeMargin) {
    const candidateLeft = ax - mw;
    const spaceLeft = ax - minLeft;
    const spaceRight = vx + vw - safeMargin - ax;
    if (candidateLeft >= minLeft || spaceLeft > spaceRight) {
      flippedX = true;
      left = candidateLeft;
    }
  }
  left = clampAxis(left, minLeft, maxLeft);

  let top = ay;
  let flippedY = false;
  if (ay + mh > vy + vh - safeMargin) {
    const candidateTop = ay - mh;
    const spaceAbove = ay - minTop;
    const spaceBelow = vy + vh - safeMargin - ay;
    if (candidateTop >= minTop || spaceAbove > spaceBelow) {
      flippedY = true;
      top = candidateTop;
    }
  }
  top = clampAxis(top, minTop, maxTop);

  // 按 v0.1.3 基线还原（UIP-0098 / UIP-0103，ui/popup.js:628）：一级菜单 max-height 受默认 360px 与 80% 视口高双重钳制（二级子菜单仍保持 vh - 2*margin）。
  const maxHeight = resolveContextMenuMaxHeight(vh, safeMargin, maxHeightLimit);
  return {
    left: Math.round(left),
    top: Math.round(top),
    flippedX,
    flippedY,
    maxHeight,
  };
}

export interface SubmenuPositionParams {
  parentRect: { left: number; right: number; top: number; bottom: number };
  submenuWidth: number;
  submenuHeight: number;
  viewportWidth: number;
  viewportHeight: number;
  viewportLeft?: number;
  viewportTop?: number;
  margin?: number;
  /** 父子菜单水平外扩间隙（默认 3px，对齐基线 6072e9be6 ui/popup.js:1090） */
  offset?: number;
  /** 二级菜单垂直首项对齐偏移（默认 4px，对齐基线 6072e9be6 ui/popup.js:1113 的 source.top - 4） */
  topOffset?: number;
}

export interface SubmenuPositionResult {
  left: number;
  top: number;
  direction: "right" | "left" | "overlap";
  maxHeight: number;
}

/**
 * 用户要求会话右键使用两级菜单并对齐基线 6072e9be6（assets/harness/ui/popup.js:1089-1113）：
 * 子菜单贴父菜单优先向右外扩 3px 间隙，空间不足向左外扩 3px 间隙，窄屏两侧都放不下时重叠展示且不额外显示返回按钮。
 * 用户要求（2026-12-24）：手机/窄屏叠盖（overlap）时改为右外缘齐平父菜单右外框（0px 偏移，向下取整防止亚像素溢出），
 * 非手机宽屏右侧并排（right）与向左翻转（left）保持不变。
 * 垂直方向按 row.top - 4px 对齐父项（与菜单容器 4px 内边距联动）；四边沿用通用弹层的 8px 留白，
 * 开启紧凑自适应宽度时按内容紧凑撑开（默认下限 112px，与 COMPACT_CONTEXT_MENU_MIN_WIDTH 一致）。
 */
export function computeSubmenuPosition({
  parentRect,
  submenuWidth,
  submenuHeight,
  viewportWidth,
  viewportHeight,
  viewportLeft = 0,
  viewportTop = 0,
  margin = CONTEXT_MENU_VIEWPORT_MARGIN,
  offset = CONTEXT_SUBMENU_OFFSET,
  topOffset = CONTEXT_SUBMENU_TOP_OFFSET,
}: SubmenuPositionParams): SubmenuPositionResult {
  const safeMargin = Math.max(0, Number.isFinite(margin) ? margin : CONTEXT_MENU_VIEWPORT_MARGIN);
  const safeGap = Number.isFinite(offset) ? offset : CONTEXT_SUBMENU_OFFSET;
  const safeTopOffset = Number.isFinite(topOffset) ? topOffset : CONTEXT_SUBMENU_TOP_OFFSET;
  const vw = Math.max(0, Number.isFinite(viewportWidth) ? viewportWidth : 0);
  const vh = Math.max(0, Number.isFinite(viewportHeight) ? viewportHeight : 0);
  const vx = Number.isFinite(viewportLeft) ? viewportLeft : 0;
  const vy = Number.isFinite(viewportTop) ? viewportTop : 0;
  const sw = Math.max(0, Number.isFinite(submenuWidth) ? submenuWidth : 0);
  const sh = Math.max(0, Number.isFinite(submenuHeight) ? submenuHeight : 0);
  const minLeft = vx + safeMargin;
  const minTop = vy + safeMargin;

  const rightCandidate = parentRect.right + safeGap;
  const leftCandidate = parentRect.left - safeGap - sw;
  const rightSpace = vx + vw - safeMargin - parentRect.right - safeGap;
  const leftSpace = parentRect.left - safeGap - minLeft;
  const fitsRight = rightSpace >= sw;
  const fitsLeft = leftSpace >= sw;

  let direction: "right" | "left" | "overlap" = "right";
  let rawLeft = rightCandidate;
  if (!fitsRight && !fitsLeft && Math.max(rightSpace, leftSpace) < sw) {
    direction = "overlap";
    rawLeft = parentRect.right - sw;
  } else if (!fitsRight && (fitsLeft || leftSpace > rightSpace)) {
    direction = "left";
    rawLeft = leftCandidate;
  }

  const maxLeft = Math.max(minLeft, vx + vw - safeMargin - sw);
  const maxTop = Math.max(minTop, vy + vh - safeMargin - sh);
  const clampedLeft = clampAxis(rawLeft, minLeft, maxLeft);
  const left = direction === "overlap" ? Math.floor(clampedLeft) : Math.round(clampedLeft);
  const top = clampAxis(parentRect.top - safeTopOffset, minTop, maxTop);

  return {
    left,
    top: Math.round(top),
    direction,
    maxHeight: Math.max(0, Math.floor(vh - safeMargin * 2)),
  };
}
