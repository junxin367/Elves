import { type MutableRefObject, type RefObject, useEffect } from "react";
import { READER_MOBILE_BREAKPOINT_PX } from "./readerModels";

/** 与主会话区域及标题栏底部统一保持的 12px 间距常量 */
export const SIDE_MENU_EDGE_GAP_PX = 12;

export interface SideMenuBoundsResult {
  readonly top: number;
  readonly right: number;
  readonly maxHeight: number;
}

export interface SideMenuVirtualAnchor {
  getBoundingClientRect: () => DOMRect;
}

export interface SideMenuLayoutBounds {
  readonly top: number;
  readonly right: number;
  readonly width: number;
  readonly maxHeight: number;
}

// 用户要求菜单在主会话区域内，与标题栏底部、会话右边缘统一各距 12px；
// 侧边标签开关只改变会话实际边界，不能改用整个窗口或按钮右边缘定位。
export function computeSideMenuBounds(
  mainRect: { readonly right: number; readonly bottom: number },
  headerRect: { readonly bottom: number },
  viewportWidth: number,
  viewportHeight: number,
): SideMenuBoundsResult {
  const top = Math.max(SIDE_MENU_EDGE_GAP_PX, Math.round(headerRect.bottom + SIDE_MENU_EDGE_GAP_PX));
  const right = Math.max(SIDE_MENU_EDGE_GAP_PX, Math.round(viewportWidth - mainRect.right + SIDE_MENU_EDGE_GAP_PX));
  const bottomLimit = Math.min(viewportHeight, mainRect.bottom);
  const maxHeight = Math.max(120, Math.round(bottomLimit - top - SIDE_MENU_EDGE_GAP_PX));
  return { top, right, maxHeight };
}

/** 判定当前运行端是否处于手机端会话菜单外点关闭模式（对齐 6072e9be6 session-menu.js:68-73）。 */
export function detectMobileMenuDismissMode(isDesktopClient: boolean, isAndroidContainer: boolean, isMobileLayout?: boolean): boolean {
  if (isDesktopClient) return false;
  if (isAndroidContainer) return true;
  if (typeof isMobileLayout === "boolean") return isMobileLayout;
  if (typeof window === "undefined") return false;
  if (window.innerWidth <= READER_MOBILE_BREAKPOINT_PX) return true;
  return typeof window.matchMedia === "function" && window.matchMedia("(hover: none) and (pointer: coarse)").matches;
}

export interface UseSideMenuBoundsOptions {
  readonly isOpen: boolean;
  readonly covered: boolean;
  readonly isDesktopClient: boolean;
  readonly isNarrowViewport: boolean;
  readonly triggerRef: RefObject<HTMLButtonElement | null>;
  readonly scrollContainerRef: RefObject<HTMLDivElement | null>;
  readonly virtualAnchorRef: MutableRefObject<SideMenuVirtualAnchor | null>;
  readonly onBoundsChange: (bounds: SideMenuLayoutBounds) => void;
}

/**
 * 用户要求主会话区域变化后仍保持 12px 间距；分栏、标题换行及动画不一定产生窗口 resize，
 * 因此可见时同时跟踪按钮、主会话和标题栏边界；静止不写样式，关闭、挂起及后台时取消跟踪。
 */
export function useSideMenuBoundsPosition({
  isOpen,
  covered,
  isDesktopClient,
  isNarrowViewport,
  triggerRef,
  scrollContainerRef,
  virtualAnchorRef,
  onBoundsChange,
}: UseSideMenuBoundsOptions): void {
  useEffect(() => {
    if (!isOpen || covered || typeof window === "undefined") return;
    let rafId: number | null = null;
    let lastKey = "";
    const syncPosition = () => {
      rafId = null;
      const mainEl = triggerRef.current?.closest?.(".conversation, main") as HTMLElement | null;
      const headerEl = triggerRef.current?.closest?.("header, .chat-header") as HTMLElement | null;
      if (!mainEl || !headerEl) return;
      const mainRect = mainEl.getBoundingClientRect();
      const headerRect = headerEl.getBoundingClientRect();
      const viewWidth = window.visualViewport?.width || window.innerWidth;
      const viewHeight = window.visualViewport?.height || window.innerHeight;
      const bounds = computeSideMenuBounds(mainRect, headerRect, viewWidth, viewHeight);
      const availableWidth = Math.max(0, mainRect.right - mainRect.left - SIDE_MENU_EDGE_GAP_PX * 2);
      // 对齐 6072e9be6 session-menu.js:1071-1074：PC 固定 300px，手机短边低于 600px 时取视口宽 65%，两端均受主会话内侧 12px 留白约束。
      const phoneViewport = !isDesktopClient && isNarrowViewport && Math.min(viewWidth, viewHeight) < 600;
      const width = Math.max(160, Math.round(phoneViewport ? Math.min(viewWidth * 0.65, availableWidth) : Math.min(300, availableWidth)));
      const anchorRight = Math.round(mainRect.right - SIDE_MENU_EDGE_GAP_PX);
      const anchorTop = Math.round(headerRect.bottom);
      const maxHeight = Math.max(120, Math.min(480, Math.round(viewHeight * 0.8), bounds.maxHeight));
      virtualAnchorRef.current = {
        getBoundingClientRect: () => new DOMRect(anchorRight - width, anchorTop, width, 0),
      };
      const nextKey = `${anchorTop}:${anchorRight}:${width}:${maxHeight}`;
      if (nextKey === lastKey) return;
      lastKey = nextKey;
      onBoundsChange({ top: bounds.top, right: bounds.right, width, maxHeight });
      const panel = scrollContainerRef.current?.closest?.("[data-side-session-menu-panel]") as HTMLElement | null;
      if (panel) {
        panel.style.setProperty("--side-menu-max-height", `${maxHeight}px`);
      }
    };
    const schedule = () => {
      if (rafId !== null) return;
      rafId = window.requestAnimationFrame(syncPosition);
    };
    syncPosition();
    const observer = typeof ResizeObserver === "function" ? new ResizeObserver(schedule) : null;
    const mainEl = triggerRef.current?.closest?.(".conversation, main");
    const headerEl = triggerRef.current?.closest?.("header, .chat-header");
    if (observer && mainEl) observer.observe(mainEl);
    if (observer && headerEl) observer.observe(headerEl);
    window.addEventListener("resize", schedule, { passive: true });
    window.visualViewport?.addEventListener("resize", schedule, { passive: true });
    return () => {
      if (rafId !== null) window.cancelAnimationFrame(rafId);
      observer?.disconnect();
      window.removeEventListener("resize", schedule);
      window.visualViewport?.removeEventListener("resize", schedule);
    };
  }, [covered, isDesktopClient, isNarrowViewport, isOpen, onBoundsChange, scrollContainerRef, triggerRef, virtualAnchorRef]);
}

export interface UseMobileSideMenuDismissOptions {
  readonly isOpen: boolean;
  readonly mobileDismissMode: boolean;
  readonly covered: boolean;
  readonly hasVisibleFullscreenTool: boolean;
  readonly triggerRef: RefObject<HTMLButtonElement | null>;
  readonly scrollContainerRef: RefObject<HTMLDivElement | null>;
  readonly restoreFocusOnCloseRef: MutableRefObject<boolean>;
  readonly onDismiss: () => void;
}

/**
 * 手机端：点击、滑动或用户主动滚动主会话区域中菜单与触发按钮以外的位置关闭会话菜单；
 * 严格对齐 6072e9be6 session-menu.js:1410-1630 与 product-behavior.md#会话菜单的展开状态：
 * - 不拦截原操作、不抢回焦点；
 * - 排除长按（>=500ms）、右键、双指缩放、菜单内滚动、流式输出自动滚动；
 * - 全屏子页/侧栏抽屉/设置覆盖层/模态弹窗覆盖期间及点击「返回」均不关闭下层菜单。
 */
export function useMobileSideMenuDismiss({
  isOpen,
  mobileDismissMode,
  covered,
  hasVisibleFullscreenTool,
  triggerRef,
  scrollContainerRef,
  restoreFocusOnCloseRef,
  onDismiss,
}: UseMobileSideMenuDismissOptions): void {
  useEffect(() => {
    if (!isOpen || !mobileDismissMode || covered || hasVisibleFullscreenTool || typeof window === "undefined" || typeof document === "undefined") return;
    let outsideDismiss: {
      pointerId: number;
      startTarget: EventTarget | null;
      x: number;
      y: number;
      startedAt: number;
      completedAt: number;
      eligible: boolean;
    } | null = null;
    let touchDismiss: {
      startTarget: EventTarget | null;
      x: number;
      y: number;
      eligible: boolean;
    } | null = null;
    let outsideScrollDismissUntil = 0;

    const resetOutsideDismiss = () => {
      outsideDismiss = null;
      touchDismiss = null;
      outsideScrollDismissUntil = 0;
    };

    const dismissOutsideNow = () => {
      resetOutsideDismiss();
      restoreFocusOnCloseRef.current = false;
      onDismiss();
    };

    const canDismissOutside = (rawTarget: EventTarget | null): boolean => {
      if (covered || hasVisibleFullscreenTool) return false;
      const node = rawTarget instanceof Node ? rawTarget : null;
      const target = node instanceof Element ? node : node?.parentElement || null;
      if (!target) return false;
      const panel = scrollContainerRef.current?.closest?.("[data-side-session-menu-panel]");
      if (panel?.contains(target) || triggerRef.current?.contains(target) || target === triggerRef.current) return false;
      if (
        target.closest?.(
          "#related-session-back, .session-tools-screen, [data-settings-overlay], [data-slot='mobile-sidebar-drawer'], [data-slot='mobile-sidebar-backdrop']",
        )
      ) {
        return false;
      }
      const conversation = triggerRef.current?.closest?.(".conversation") as HTMLElement | null;
      if (!conversation || conversation.inert || conversation.closest?.("[inert], .related-session-view")) return false;
      // 变更、文件、后台任务、新建侧边等待页、设置覆盖层或模态弹窗覆盖期间，不关闭下层会话菜单。
      const screens = document.querySelectorAll(".session-tools-screen:not([hidden]):not([inert]):not(.subagents-mobile-suspended)");
      for (const screen of screens) {
        if (!screen.closest(".workspace-reader-view")) return false;
      }
      if (document.querySelector('[data-settings-overlay][data-settings-mobile="true"]:not([hidden])')) return false;
      if (document.querySelector('dialog[open], [role="dialog"][aria-modal="true"]:not(.session-tools-screen)')) return false;
      return conversation.contains(target);
    };

    const handlePointerDown = (event: PointerEvent) => {
      const primary = event.isPrimary !== false && (event.button == null || event.button === 0);
      if (outsideDismiss && !outsideDismiss.completedAt && outsideDismiss.pointerId !== event.pointerId) {
        outsideDismiss.eligible = false;
        outsideScrollDismissUntil = 0;
        return;
      }
      outsideScrollDismissUntil = 0;
      outsideDismiss = {
        pointerId: event.pointerId,
        startTarget: event.target,
        x: Number(event.clientX) || 0,
        y: Number(event.clientY) || 0,
        startedAt: Date.now(),
        completedAt: 0,
        eligible: primary && canDismissOutside(event.target),
      };
    };

    const handlePointerMove = (event: PointerEvent) => {
      if (
        outsideDismiss &&
        outsideDismiss.pointerId === event.pointerId &&
        outsideDismiss.eligible &&
        Math.hypot((Number(event.clientX) || 0) - outsideDismiss.x, (Number(event.clientY) || 0) - outsideDismiss.y) > 10
      ) {
        if (canDismissOutside(outsideDismiss.startTarget)) dismissOutsideNow();
        else outsideDismiss.eligible = false;
      }
    };

    const handlePointerFinish = (event: PointerEvent) => {
      if (!outsideDismiss || outsideDismiss.pointerId !== event.pointerId) return;
      const current = outsideDismiss;
      const moved = Math.hypot((Number(event.clientX) || 0) - current.x, (Number(event.clientY) || 0) - current.y) > 10;
      if (event.type === "pointercancel") {
        // Android WebView / iOS Safari 启动原生触控滚动时会派发 pointercancel；保留 600ms 滚动归属窗口区分用户滚动与流式自动滚动。
        outsideScrollDismissUntil = current.eligible ? Date.now() + 600 : 0;
        outsideDismiss = null;
        return;
      }
      if (moved || Date.now() - current.startedAt >= 500) {
        current.eligible = false;
      }
      if (event.type === "pointerup" && current.eligible && canDismissOutside(event.target)) {
        dismissOutsideNow();
      } else {
        current.completedAt = Date.now();
      }
    };

    const handleTouchStart = (event: TouchEvent) => {
      if (!event.touches || event.touches.length !== 1) {
        touchDismiss = null;
        outsideScrollDismissUntil = 0;
        if (outsideDismiss) outsideDismiss.eligible = false;
        return;
      }
      const touch = event.touches[0];
      touchDismiss = {
        startTarget: event.target,
        x: Number(touch?.clientX) || 0,
        y: Number(touch?.clientY) || 0,
        eligible: canDismissOutside(event.target),
      };
    };

    const handleTouchMove = (event: TouchEvent) => {
      if (!touchDismiss || !event.touches || event.touches.length !== 1) {
        touchDismiss = null;
        return;
      }
      const touch = event.touches[0];
      if (touchDismiss.eligible && Math.hypot((Number(touch?.clientX) || 0) - touchDismiss.x, (Number(touch?.clientY) || 0) - touchDismiss.y) > 10) {
        if (canDismissOutside(touchDismiss.startTarget)) dismissOutsideNow();
        else touchDismiss.eligible = false;
      }
    };

    const clearTouchDismiss = () => {
      touchDismiss = null;
    };

    const handleContextMenu = () => {
      if (outsideDismiss) outsideDismiss.eligible = false;
      if (touchDismiss) touchDismiss.eligible = false;
      outsideScrollDismissUntil = 0;
    };

    const handleClick = (event: globalThis.MouseEvent) => {
      const pointer = outsideDismiss;
      outsideDismiss = null;
      if (pointer && !pointer.eligible && (!pointer.completedAt || Date.now() - pointer.completedAt < 1000)) return;
      if (canDismissOutside(event.target)) dismissOutsideNow();
    };

    const handleWheel = (event: WheelEvent) => {
      if (event.ctrlKey) return;
      if (canDismissOutside(event.target)) dismissOutsideNow();
    };

    const handleScroll = (event: Event) => {
      const userScrollingConversation = Boolean(
        outsideDismiss?.eligible || touchDismiss?.eligible || (outsideScrollDismissUntil && Date.now() <= outsideScrollDismissUntil),
      );
      if (userScrollingConversation && canDismissOutside(event.target)) {
        dismissOutsideNow();
      }
    };

    window.addEventListener("pointerdown", handlePointerDown, true);
    window.addEventListener("pointermove", handlePointerMove, true);
    window.addEventListener("pointerup", handlePointerFinish, true);
    window.addEventListener("pointercancel", handlePointerFinish, true);
    window.addEventListener("touchstart", handleTouchStart, { capture: true, passive: true });
    window.addEventListener("touchmove", handleTouchMove, { capture: true, passive: true });
    window.addEventListener("touchend", clearTouchDismiss, { capture: true, passive: true });
    window.addEventListener("touchcancel", clearTouchDismiss, { capture: true, passive: true });
    window.addEventListener("contextmenu", handleContextMenu, true);
    window.addEventListener("click", handleClick, true);
    window.addEventListener("wheel", handleWheel, { capture: true, passive: true });
    window.addEventListener("scroll", handleScroll, { capture: true, passive: true });
    return () => {
      window.removeEventListener("pointerdown", handlePointerDown, true);
      window.removeEventListener("pointermove", handlePointerMove, true);
      window.removeEventListener("pointerup", handlePointerFinish, true);
      window.removeEventListener("pointercancel", handlePointerFinish, true);
      window.removeEventListener("touchstart", handleTouchStart, true);
      window.removeEventListener("touchmove", handleTouchMove, true);
      window.removeEventListener("touchend", clearTouchDismiss, true);
      window.removeEventListener("touchcancel", clearTouchDismiss, true);
      window.removeEventListener("contextmenu", handleContextMenu, true);
      window.removeEventListener("click", handleClick, true);
      window.removeEventListener("wheel", handleWheel, true);
      window.removeEventListener("scroll", handleScroll, true);
    };
  }, [covered, hasVisibleFullscreenTool, isOpen, mobileDismissMode, onDismiss, restoreFocusOnCloseRef, scrollContainerRef, triggerRef]);
}
