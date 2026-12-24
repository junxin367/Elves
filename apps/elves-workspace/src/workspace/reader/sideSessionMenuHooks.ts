import { type MutableRefObject, type RefObject, useEffect } from "react";
import { computeLiveElapsedMs } from "./changesModels";
import { READER_MOBILE_BREAKPOINT_PX, formatDurationCompact } from "./readerModels";
import type { ReaderBackgroundTaskItem } from "./readerTypes";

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
  readonly left: number;
  readonly right: number;
  readonly width: number;
  readonly maxHeight: number;
}

export interface SideMenuViewportMetrics {
  readonly left: number;
  readonly top: number;
  readonly width: number;
  readonly height: number;
}

export interface SideMenuLayoutInput {
  readonly mainRect: { readonly left?: number; readonly right: number; readonly bottom: number };
  readonly headerRect: { readonly bottom: number };
  readonly view: SideMenuViewportMetrics;
  readonly isDesktopClient: boolean;
  readonly isNarrowViewport: boolean;
}

// 用户要求菜单在主会话区域内，与标题栏底部、会话右边缘统一各距 12px；
// 侧边标签开关只改变会话实际边界，不能改用整个窗口或按钮右边缘定位。（LP-0336 按 6072e9be6 恢复）
export function computeSideMenuBounds(
  mainRect: { readonly left?: number; readonly right: number; readonly bottom: number },
  headerRect: { readonly bottom: number },
  viewportWidth: number,
  viewportHeight: number,
  viewportOffset?: { readonly left?: number; readonly top?: number },
): SideMenuBoundsResult {
  const viewLeft = viewportOffset?.left ?? 0;
  const viewTop = viewportOffset?.top ?? 0;
  const boundsTop = Math.max(viewTop, headerRect.bottom);
  const boundsRight = Math.min(viewLeft + viewportWidth, mainRect.right);
  const boundsBottom = Math.min(viewTop + viewportHeight, mainRect.bottom);
  const top = Math.max(SIDE_MENU_EDGE_GAP_PX, Math.round(boundsTop + SIDE_MENU_EDGE_GAP_PX));
  const right = Math.max(SIDE_MENU_EDGE_GAP_PX, Math.round(viewLeft + viewportWidth - boundsRight + SIDE_MENU_EDGE_GAP_PX));
  // 按 6072e9be6 恢复（LP-0336）：旧位置 assets/harness/session-menu.js:1082，底边空间不足时安全钳位至 0px 不溢出视口。
  const maxHeight = Math.max(0, Math.round(boundsBottom - top - SIDE_MENU_EDGE_GAP_PX));
  return { top, right, maxHeight };
}

// PC 沿用 300px 宽度，不能因窗口高度低于 600px 而改用手机比例；
// 手机短边低于 600px 时仍取视口宽度的 65%，两端均受主会话内侧 12px 留白约束。（LP-0336 按 6072e9be6 恢复）
// 12px 从标题栏底边计算，右坐标从主会话右边缘减 12px；需与 menuBounds 和位置跟踪同步核对。
// 窄屏只缩小宽度，低窗口只缩小可滚动高度，不通过翻转或贴边破坏这两个间距。（LP-0336 按 6072e9be6 恢复）
export function computeSideMenuLayout(input: SideMenuLayoutInput): SideMenuLayoutBounds {
  const { mainRect, headerRect, view, isDesktopClient, isNarrowViewport } = input;
  const boundsLeft = Math.max(view.left, mainRect.left ?? view.left);
  const boundsRight = Math.min(view.left + view.width, mainRect.right);
  const boundsTop = Math.max(view.top, headerRect.bottom);
  const boundsBottom = Math.min(view.top + view.height, mainRect.bottom);
  const inset = SIDE_MENU_EDGE_GAP_PX;
  const availableWidth = Math.max(0, boundsRight - boundsLeft - inset * 2);
  const phoneViewport = !isDesktopClient && isNarrowViewport && Math.min(view.width, view.height) < 600;
  const width = phoneViewport ? Math.min(view.width * 0.65, availableWidth) : Math.min(300, availableWidth);
  const top = boundsTop + inset;
  const left = boundsRight - inset - width;
  const right = Math.max(inset, view.left + view.width - boundsRight + inset);
  const maxHeight = Math.max(0, Math.min(480, view.height * 0.8, boundsBottom - top - inset));
  return { top, left, right, width, maxHeight };
}

export interface SideMenuPositionTrackerDocLike {
  readonly hidden?: boolean;
  addEventListener: (type: string, listener: () => void) => void;
  removeEventListener: (type: string, listener: () => void) => void;
}

export interface SideMenuPositionMetrics {
  readonly triggerRect: {
    readonly left: number;
    readonly top: number;
    readonly right: number;
    readonly bottom: number;
    readonly width: number;
    readonly height: number;
  };
  readonly mainRect: { readonly left?: number; readonly right: number; readonly bottom: number };
  readonly headerRect: { readonly bottom: number };
  readonly view: SideMenuViewportMetrics;
  readonly isDesktopClient: boolean;
  readonly isNarrowViewport: boolean;
}

export interface SideMenuPositionTrackerOptions {
  readonly doc?: SideMenuPositionTrackerDocLike | null;
  readonly requestFrame: (callback: () => void) => number;
  readonly cancelFrame: (id: number) => void;
  readonly readMetrics: () => SideMenuPositionMetrics | null;
  readonly onApply: (layout: SideMenuLayoutBounds, metrics: SideMenuPositionMetrics) => void;
}

export interface SideMenuPositionTracker {
  start: () => void;
  stop: () => void;
  syncNow: () => void;
  setSuspended: (suspended: boolean) => void;
  dispose: () => void;
}

// 按 6072e9be6 恢复（LP-0336）：旧位置 assets/harness/session-menu.js:978-1035,1649-1657。
// 用户要求主会话区域变化后仍保持 12px 间距；分栏、标题换行及动画不一定产生窗口 resize，
// 因此可见时同时跟踪按钮、主会话和标题栏边界；静止不写样式，关闭、挂起及后台时取消跟踪。（LP-0336 按 6072e9be6 恢复）
export function createSideMenuPositionTracker(options: SideMenuPositionTrackerOptions): SideMenuPositionTracker {
  let frameId: number | null = null;
  let lastSignature = "";
  let active = false;
  let suspended = false;
  let disposed = false;

  const isDocHidden = () => options.doc?.hidden === true;

  const buildSignature = (metrics: SideMenuPositionMetrics): string => {
    const { triggerRect, mainRect, headerRect, view, isDesktopClient, isNarrowViewport } = metrics;
    return [
      triggerRect.left,
      triggerRect.top,
      triggerRect.right,
      triggerRect.bottom,
      triggerRect.width,
      triggerRect.height,
      view.left,
      view.top,
      view.width,
      view.height,
      mainRect.left ?? view.left,
      headerRect.bottom,
      mainRect.right,
      mainRect.bottom,
      isDesktopClient ? 1 : 0,
      isNarrowViewport ? 1 : 0,
    ].join(",");
  };

  const stopFrames = () => {
    if (frameId !== null) {
      options.cancelFrame(frameId);
      frameId = null;
    }
    lastSignature = "";
  };

  const syncNow = () => {
    if (disposed || !active || suspended || isDocHidden()) return;
    const metrics = options.readMetrics();
    if (!metrics) return;
    const signature = buildSignature(metrics);
    if (signature === lastSignature) return;
    lastSignature = signature;
    const layout = computeSideMenuLayout(metrics);
    options.onApply(layout, metrics);
  };

  const scheduleNextFrame = () => {
    if (frameId !== null || disposed || !active || suspended || isDocHidden()) return;
    frameId = options.requestFrame(() => {
      frameId = null;
      if (disposed || !active || suspended || isDocHidden()) return;
      syncNow();
      if (!disposed && active && !suspended && !isDocHidden()) {
        scheduleNextFrame();
      }
    });
  };

  const handleVisibilityChange = () => {
    if (disposed || !active) return;
    if (isDocHidden()) {
      stopFrames();
    } else if (!suspended) {
      syncNow();
      scheduleNextFrame();
    }
  };

  options.doc?.addEventListener("visibilitychange", handleVisibilityChange);

  return {
    start() {
      if (disposed) return;
      active = true;
      if (suspended || isDocHidden()) return;
      syncNow();
      scheduleNextFrame();
    },
    stop() {
      active = false;
      stopFrames();
    },
    syncNow,
    setSuspended(nextSuspended: boolean) {
      const flag = nextSuspended === true;
      if (suspended === flag) return;
      suspended = flag;
      if (suspended) {
        stopFrames();
      } else if (active && !isDocHidden()) {
        syncNow();
        scheduleNextFrame();
      }
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      active = false;
      stopFrames();
      options.doc?.removeEventListener("visibilitychange", handleVisibilityChange);
    },
  };
}

/** 按 6072e9be6 恢复（LP-0769）：旧位置 assets/harness/background-tasks.js:3-24 与 session-menu.js:612-635。 */
export function resolveBackgroundTaskIconName(kind?: string): "terminal" | "eye" | "model" | "queue" {
  const normalized = typeof kind === "string" ? kind.trim().toLowerCase() : "";
  if (/bash|shell/.test(normalized)) return "terminal";
  if (/monitor/.test(normalized)) return "eye";
  if (/agent/.test(normalized)) return "model";
  return "queue";
}

/** 按 6072e9be6 恢复（LP-0769）：旧位置 assets/harness/session-menu.js:496-507，未知开始时间显示「—」并设置对应 title。 */
export function formatBackgroundTaskElapsedDisplay(
  task: Pick<ReaderBackgroundTaskItem, "elapsedMs" | "startedAtMs" | "completedAtMs">,
  nowMs: number,
  loadedAtMs: number,
): { readonly text: string; readonly title: string } {
  const elapsed = computeLiveElapsedMs(task, nowMs, loadedAtMs);
  if (elapsed === null) {
    return { text: "—", title: "未获取到任务开始时间" };
  }
  return { text: formatDurationCompact(elapsed), title: "执行时间" };
}

/** 按 6072e9be6 恢复（LP-0769）：旧位置 assets/harness/session-menu.js:958-966。 */
export function resolveSideMenuFooterStatus(options: {
  readonly canRead: boolean;
  readonly connected: boolean;
  readonly hasSelectedThread: boolean;
  readonly hasSnapshot: boolean;
}): string {
  // 用户要求新建会话时不显示选会话提示；已有会话仍保留授权异常说明。（LP-0769 按 6072e9be6 恢复）
  if (!options.canRead) return options.hasSelectedThread ? "当前授权不可用" : "";
  if (!options.connected && options.hasSelectedThread) {
    return options.hasSnapshot ? "当前离线，显示上次记录" : "当前离线，连接后读取相关会话";
  }
  return "";
}

export interface SideThreadLongPressPoint {
  readonly x: number;
  readonly y: number;
}

export interface SideThreadLongPressRect {
  readonly left: number;
  readonly right: number;
  readonly top: number;
  readonly bottom: number;
}

export interface SideThreadLongPressControllerOptions<T extends { readonly threadId: string }> {
  readonly now?: () => number;
  readonly setTimer?: (callback: () => void, delayMs: number) => number;
  readonly clearTimer?: (id: number) => void;
  readonly canMutate: () => boolean;
  readonly onOpenContext: (payload: { readonly item: T; readonly point: SideThreadLongPressPoint }) => void;
}

export interface SideThreadLongPressController<T extends { readonly threadId: string }> {
  handlePointerDown: (
    event: { readonly pointerId: number; readonly isPrimary?: boolean; readonly button?: number; readonly clientX: number; readonly clientY: number },
    item: T,
  ) => void;
  handleGlobalPointerDown: (event: { readonly pointerId: number; readonly isPrimary?: boolean }) => void;
  handlePointerMove: (event: { readonly pointerId: number; readonly clientX: number; readonly clientY: number }) => void;
  handlePointerEnd: (event: { readonly type: string; readonly pointerId: number }) => { readonly prevented: boolean };
  handleContextMenu: (
    event: {
      readonly clientX: number;
      readonly clientY: number;
      readonly button?: number;
      readonly pointerType?: string;
      readonly pointerId?: number;
    },
    item: T,
    rect: SideThreadLongPressRect,
  ) => boolean;
  handleKeyDown: (event: { readonly key: string; readonly shiftKey?: boolean }, item: T, rect: SideThreadLongPressRect) => boolean;
  shouldSuppressClick: (threadId: string) => boolean;
  cancelPress: (opts?: { readonly suppress?: boolean; readonly blockContext?: boolean }) => void;
  dispose: () => void;
}

const SIDE_THREAD_LONG_PRESS_DELAY_MS = 500;
const SIDE_THREAD_SUPPRESS_WINDOW_MS = 2000;
const SIDE_THREAD_MOVE_CANCEL_PX = 10;

// 按 6072e9be6 恢复（LP-0770）：旧位置 assets/harness/session-menu.js:385-391,1140-1181,1445-1648。
// 统一提供 500ms 长按触发操作菜单、2000ms suppressedClick / blockedContext 防误开、右键及 ContextMenu / Shift+F10 键盘菜单入口。
export function createSideThreadLongPressController<T extends { readonly threadId: string }>(
  options: SideThreadLongPressControllerOptions<T>,
): SideThreadLongPressController<T> {
  const now = options.now ?? (() => Date.now());
  const setTimer = options.setTimer ?? ((cb, delay) => Number(globalThis.setTimeout(cb, delay)));
  const clearTimer = options.clearTimer ?? (id => globalThis.clearTimeout(id));

  let press: {
    readonly threadId: string;
    readonly item: T;
    readonly pointerId: number;
    readonly x: number;
    readonly y: number;
    opened: boolean;
    timer: number | null;
  } | null = null;
  let suppressedClick: { readonly threadId: string; readonly until: number } | null = null;
  let blockedContext: { readonly threadId: string; readonly until: number } | null = null;

  const cancelPress = ({ suppress = false, blockContext = false }: { readonly suppress?: boolean; readonly blockContext?: boolean } = {}) => {
    if (!press) return;
    if (press.timer !== null) clearTimer(press.timer);
    if (suppress) suppressedClick = { threadId: press.threadId, until: now() + SIDE_THREAD_SUPPRESS_WINDOW_MS };
    if (blockContext) blockedContext = { threadId: press.threadId, until: now() + SIDE_THREAD_SUPPRESS_WINDOW_MS };
    press = null;
  };

  const anchorPointFromRect = (rect: SideThreadLongPressRect): SideThreadLongPressPoint => ({
    x: Math.round(rect.right),
    y: Math.round(rect.bottom),
  });

  return {
    handlePointerDown(event, item) {
      if (event.isPrimary === false || (event.button !== undefined && event.button !== 0) || !options.canMutate()) return;
      cancelPress();
      blockedContext = null;
      const current = {
        threadId: item.threadId,
        item,
        pointerId: event.pointerId,
        x: Number(event.clientX) || 0,
        y: Number(event.clientY) || 0,
        opened: false,
        timer: null as number | null,
      };
      press = current;
      current.timer = setTimer(() => {
        if (press !== current || !options.canMutate()) return;
        current.opened = true;
        suppressedClick = { threadId: item.threadId, until: now() + SIDE_THREAD_SUPPRESS_WINDOW_MS };
        options.onOpenContext({ item, point: { x: current.x, y: current.y } });
      }, SIDE_THREAD_LONG_PRESS_DELAY_MS);
    },
    handleGlobalPointerDown(event) {
      if (!press && event.isPrimary !== false) {
        suppressedClick = null;
        blockedContext = null;
      }
      if (press && event.pointerId !== press.pointerId) {
        cancelPress({ suppress: true, blockContext: true });
      }
    },
    handlePointerMove(event) {
      if (!press || event.pointerId !== press.pointerId) return;
      if (Math.hypot((Number(event.clientX) || 0) - press.x, (Number(event.clientY) || 0) - press.y) > SIDE_THREAD_MOVE_CANCEL_PX) {
        cancelPress({ suppress: true, blockContext: true });
      }
    },
    handlePointerEnd(event) {
      if (!press || event.pointerId !== press.pointerId) return { prevented: false };
      const openedByPress = press.opened;
      cancelPress({ suppress: openedByPress || event.type === "pointercancel" });
      return { prevented: openedByPress };
    },
    handleContextMenu(event, item, rect) {
      if (!options.canMutate()) return false;
      if (blockedContext?.threadId === item.threadId && now() < blockedContext.until) return false;
      if (press && !press.opened) {
        if (press.timer !== null) clearTimer(press.timer);
        suppressedClick = { threadId: item.threadId, until: now() + SIDE_THREAD_SUPPRESS_WINDOW_MS };
      }
      cancelPress();
      const hasPoint =
        Number.isFinite(event.clientX) &&
        Number.isFinite(event.clientY) &&
        event.clientX >= 0 &&
        event.clientY >= 0 &&
        (event.clientX > 0 || event.clientY > 0);
      const touchOrPen = (event.pointerType === "touch" || event.pointerType === "pen") && hasPoint;
      const keyboardTrigger = !touchOrPen && (event.button === -1 || event.pointerType === "" || event.pointerId === -1 || !hasPoint);
      options.onOpenContext({
        item,
        point: keyboardTrigger ? anchorPointFromRect(rect) : { x: event.clientX, y: event.clientY },
      });
      return true;
    },
    handleKeyDown(event, item, rect) {
      if (event.key !== "ContextMenu" && !(event.shiftKey && event.key === "F10")) return false;
      if (!options.canMutate()) return false;
      cancelPress();
      options.onOpenContext({ item, point: anchorPointFromRect(rect) });
      return true;
    },
    shouldSuppressClick(threadId) {
      if (!suppressedClick) return false;
      if (now() > suppressedClick.until) {
        suppressedClick = null;
        return false;
      }
      if (suppressedClick.threadId === threadId) {
        suppressedClick = null;
        return true;
      }
      return false;
    },
    cancelPress,
    dispose() {
      cancelPress();
      suppressedClick = null;
      blockedContext = null;
    },
  };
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
    let lastAnchorKey = "";
    let lastMaxHeight = Number.NaN;
    const tracker = createSideMenuPositionTracker({
      doc: typeof document !== "undefined" ? document : null,
      requestFrame: cb => window.requestAnimationFrame(cb),
      cancelFrame: id => window.cancelAnimationFrame(id),
      readMetrics: () => {
        const triggerEl = triggerRef.current;
        const mainEl = triggerEl?.closest?.(".conversation, main") as HTMLElement | null;
        const headerEl = triggerEl?.closest?.("header, .chat-header") as HTMLElement | null;
        if (!triggerEl || !mainEl || !headerEl) return null;
        const vv = window.visualViewport;
        return {
          triggerRect: triggerEl.getBoundingClientRect(),
          mainRect: mainEl.getBoundingClientRect(),
          headerRect: headerEl.getBoundingClientRect(),
          view: {
            left: vv?.offsetLeft || 0,
            top: vv?.offsetTop || 0,
            width: vv?.width || window.innerWidth,
            height: vv?.height || window.innerHeight,
          },
          isDesktopClient,
          isNarrowViewport,
        };
      },
      onApply: (layout, metrics) => {
        const anchorTop = Math.round(Math.max(metrics.view.top, metrics.headerRect.bottom));
        const nextAnchorKey = `${layout.left},${anchorTop},${layout.width}`;
        if (nextAnchorKey !== lastAnchorKey) {
          lastAnchorKey = nextAnchorKey;
          virtualAnchorRef.current = {
            getBoundingClientRect: () => new DOMRect(layout.left, anchorTop, layout.width, 0),
          };
        }
        onBoundsChange(layout);
        const panel = scrollContainerRef.current?.closest?.("[data-side-session-menu-panel]") as HTMLElement | null;
        if (panel && layout.maxHeight !== lastMaxHeight) {
          lastMaxHeight = layout.maxHeight;
          panel.style.setProperty("--side-menu-max-height", `${layout.maxHeight}px`);
        }
      },
    });
    tracker.start();
    const sync = () => tracker.syncNow();
    const observer = typeof ResizeObserver === "function" ? new ResizeObserver(sync) : null;
    const mainEl = triggerRef.current?.closest?.(".conversation, main");
    const headerEl = triggerRef.current?.closest?.("header, .chat-header");
    if (observer && mainEl) observer.observe(mainEl);
    if (observer && headerEl) observer.observe(headerEl);
    window.addEventListener("resize", sync, { passive: true });
    window.visualViewport?.addEventListener("resize", sync, { passive: true });
    window.visualViewport?.addEventListener("scroll", sync, { passive: true });
    return () => {
      tracker.dispose();
      observer?.disconnect();
      window.removeEventListener("resize", sync);
      window.visualViewport?.removeEventListener("resize", sync);
      window.visualViewport?.removeEventListener("scroll", sync);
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

// 用户要求（2026-12-09）：手机端打开会话菜单后，点击、滑动或滚动主会话区域中菜单以外的位置均关闭会话菜单，
// 且不得影响从会话菜单进入子页面后返回时的原有行为，也不得因流式自动滚动、长按、双指缩放或菜单内滚动误关；
// PC（含缩窄的 Windows 独立客户端）保持原固定展开行为。（LP-0770 按 6072e9be6 恢复）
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

export interface PreviewControlsScrollController {
  reset: () => void;
  dispose: () => void;
}

// 用户要求两种文件预览的第二行随阅读手势渐隐、收起；只处理用户输入，不把缓存恢复和布局变化当成滚动意图。（LP-0774 按 6072e9be6 恢复）
// 按 6072e9be6 恢复（LP-0774）：旧位置 assets/harness/session-files.js:829-902。
export function createPreviewControlsScrollController(options: {
  readonly shell: {
    inert: boolean;
    readonly style: { pointerEvents: string; setProperty: (name: string, value: string) => void; removeProperty: (name: string) => void };
  };
  readonly body: {
    readonly scrollHeight: number;
    readonly clientHeight: number;
    readonly scrollTop: number;
    addEventListener: (type: string, listener: (event: any) => void, options?: AddEventListenerOptions) => void;
    removeEventListener: (type: string, listener: (event: any) => void) => void;
  };
  readonly controls: {
    readonly hidden?: boolean | "until-found";
    readonly scrollHeight: number;
    addEventListener: (type: string, listener: () => void) => void;
    removeEventListener: (type: string, listener: () => void) => void;
  };
  readonly isActive?: () => boolean;
}): PreviewControlsScrollController {
  const { shell, body, controls } = options;
  const isActive = options.isActive ?? (() => true);
  let reveal = 1;
  let touch: { readonly x: number; readonly y: number } | null = null;

  const setReveal = (value: number) => {
    reveal = Math.max(0, Math.min(1, value));
    if (reveal === 1) shell.style.removeProperty("--preview-controls-rows");
    else shell.style.setProperty("--preview-controls-rows", `${reveal}fr`);
    shell.style.setProperty("--preview-controls-reveal", String(reveal));
    shell.inert = reveal === 0;
    shell.style.pointerEvents = reveal === 0 ? "none" : "";
  };

  const expand = () => setReveal(1);

  const hasInnerScrollable = (target: unknown, delta: number): boolean => {
    if (typeof Element === "undefined" || typeof getComputedStyle !== "function") return false;
    let element: Element | null = target instanceof Element ? target : ((target as { parentElement?: Element | null } | null)?.parentElement ?? null);
    while (element && (element as unknown) !== body) {
      if (
        element.scrollHeight > element.clientHeight + 1 &&
        /auto|scroll/.test(getComputedStyle(element).overflowY) &&
        (delta < 0 ? element.scrollTop > 0 : element.scrollTop + element.clientHeight < element.scrollHeight - 1)
      ) {
        return true;
      }
      element = element.parentElement;
    }
    return false;
  };

  const scroll = (delta: number, target: unknown) => {
    if (!isActive() || controls.hidden || !delta) return;
    if (hasInnerScrollable(target, delta)) return;
    // 上滑令正文向上、scrollTop 增加时收起，反向回滑展开；短文件和滚动到底后的继续上滑不收起。
    if (delta > 0 && (body.scrollHeight <= body.clientHeight + 1 || body.scrollTop + body.clientHeight >= body.scrollHeight - 1)) return;
    // 用户要求预览第二行更快收展：滚动距离减半为至少 80px 或一倍工具行高度；
    // 文件与变更预览共用此处，style.css 同步缩短为 .10s，短文件、缩放及内层滚动保护保持有效。（LP-0774 按 6072e9be6 恢复）
    const distance = Math.max(80, controls.scrollHeight);
    setReveal(reveal - delta / distance);
  };

  const onWheel = (event: {
    readonly ctrlKey?: boolean;
    readonly defaultPrevented?: boolean;
    readonly deltaX?: number;
    readonly deltaY?: number;
    readonly deltaMode?: number;
    readonly target?: unknown;
  }) => {
    const dx = Number(event.deltaX) || 0;
    const dy = Number(event.deltaY) || 0;
    if (event.ctrlKey || event.defaultPrevented || Math.abs(dx) > Math.abs(dy)) return;
    const unit = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? body.clientHeight : 1;
    scroll(dy * unit, event.target);
  };

  const onTouchStart = (event: { readonly touches?: ArrayLike<{ readonly clientX: number; readonly clientY: number }> }) => {
    const touches = event.touches;
    const first = touches && touches.length === 1 ? touches[0] : null;
    touch = first ? { x: first.clientX, y: first.clientY } : null;
  };

  const onTouchMove = (event: {
    readonly touches?: ArrayLike<{ readonly clientX: number; readonly clientY: number }>;
    readonly defaultPrevented?: boolean;
    readonly target?: unknown;
  }) => {
    const previous = touch;
    onTouchStart(event);
    if (!previous || !touch || event.defaultPrevented) return;
    const delta = previous.y - touch.y;
    if (Math.abs(delta) >= Math.abs(previous.x - touch.x)) scroll(delta, event.target);
  };

  const onTouchEnd = () => {
    touch = null;
  };

  body.addEventListener("wheel", onWheel, { passive: true });
  body.addEventListener("touchstart", onTouchStart, { passive: true });
  body.addEventListener("touchmove", onTouchMove, { passive: true });
  body.addEventListener("touchend", onTouchEnd, { passive: true });
  body.addEventListener("touchcancel", onTouchEnd, { passive: true });
  controls.addEventListener("focusin", expand);

  return {
    reset() {
      touch = null;
      expand();
    },
    dispose() {
      body.removeEventListener("wheel", onWheel);
      body.removeEventListener("touchstart", onTouchStart);
      body.removeEventListener("touchmove", onTouchMove);
      body.removeEventListener("touchend", onTouchEnd);
      body.removeEventListener("touchcancel", onTouchEnd);
      controls.removeEventListener("focusin", expand);
    },
  };
}
