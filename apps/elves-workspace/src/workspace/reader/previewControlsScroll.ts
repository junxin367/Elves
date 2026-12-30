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
  // 用户要求（UI-041）：touchstart 一次性缓存高度与滚动边界，touchmove 热路径只做纯数值累加，经单飞 rAF 统一写 CSS 变量防同步回流抖动。
  let touch: {
    x: number;
    y: number;
    readonly active: boolean;
    readonly distance: number;
    readonly shortBody: boolean;
    readonly maxScrollTop: number;
    estimatedScrollTop: number;
    readonly innerScrollableDown: boolean;
    readonly innerScrollableUp: boolean;
  } | null = null;
  let pendingTouchDelta = 0;
  let pendingTouchDistance = 80;
  let touchRafId: number | null = null;

  const setReveal = (value: number) => {
    const nextReveal = Math.max(0, Math.min(1, value));
    if (nextReveal === reveal) return;
    reveal = nextReveal;
    if (reveal === 1) shell.style.removeProperty("--preview-controls-rows");
    else shell.style.setProperty("--preview-controls-rows", `${reveal}fr`);
    shell.style.setProperty("--preview-controls-reveal", String(reveal));
    shell.inert = reveal === 0;
    shell.style.pointerEvents = reveal === 0 ? "none" : "";
  };

  const expand = () => setReveal(1);

  const cancelPendingTouch = () => {
    if (touchRafId !== null && typeof cancelAnimationFrame === "function") {
      cancelAnimationFrame(touchRafId);
    }
    touchRafId = null;
    pendingTouchDelta = 0;
  };

  const flushPendingTouch = () => {
    touchRafId = null;
    const delta = pendingTouchDelta;
    const distance = pendingTouchDistance;
    pendingTouchDelta = 0;
    if (!delta || !isActive() || controls.hidden) return;
    setReveal(reveal - delta / distance);
  };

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

  const onTouchStart = (event: { readonly touches?: ArrayLike<{ readonly clientX: number; readonly clientY: number }>; readonly target?: unknown }) => {
    const touches = event.touches;
    const first = touches && touches.length === 1 ? touches[0] : null;
    if (!first) {
      touch = null;
      return;
    }
    const active = isActive() && !controls.hidden;
    if (!active) {
      touch = {
        x: first.clientX,
        y: first.clientY,
        active: false,
        distance: 80,
        shortBody: true,
        maxScrollTop: 0,
        estimatedScrollTop: 0,
        innerScrollableDown: false,
        innerScrollableUp: false,
      };
      return;
    }
    const scrollHeight = body.scrollHeight;
    const clientHeight = body.clientHeight;
    const scrollTop = body.scrollTop;
    touch = {
      x: first.clientX,
      y: first.clientY,
      active: true,
      distance: Math.max(80, controls.scrollHeight),
      shortBody: scrollHeight <= clientHeight + 1,
      maxScrollTop: Math.max(0, scrollHeight - clientHeight),
      estimatedScrollTop: scrollTop,
      innerScrollableDown: hasInnerScrollable(event.target, 1),
      innerScrollableUp: hasInnerScrollable(event.target, -1),
    };
  };

  const onTouchMove = (event: {
    readonly touches?: ArrayLike<{ readonly clientX: number; readonly clientY: number }>;
    readonly defaultPrevented?: boolean;
    readonly target?: unknown;
  }) => {
    const first = event.touches && event.touches.length === 1 ? event.touches[0] : null;
    if (!first || !touch) {
      touch = null;
      return;
    }
    const dx = touch.x - first.clientX;
    const delta = touch.y - first.clientY;
    touch.x = first.clientX;
    touch.y = first.clientY;
    if (event.defaultPrevented || !touch.active || !delta || Math.abs(delta) < Math.abs(dx)) return;
    if (delta > 0 ? touch.innerScrollableDown : touch.innerScrollableUp) return;
    const atBottom = touch.shortBody || touch.estimatedScrollTop >= touch.maxScrollTop - 1;
    touch.estimatedScrollTop = Math.max(0, Math.min(touch.maxScrollTop, touch.estimatedScrollTop + delta));
    if (delta > 0 && atBottom) return;
    pendingTouchDelta += delta;
    pendingTouchDistance = touch.distance;
    if (touchRafId === null) {
      if (typeof requestAnimationFrame === "function") {
        touchRafId = requestAnimationFrame(flushPendingTouch);
      } else {
        flushPendingTouch();
      }
    }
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
      cancelPendingTouch();
      expand();
    },
    dispose() {
      touch = null;
      cancelPendingTouch();
      body.removeEventListener("wheel", onWheel);
      body.removeEventListener("touchstart", onTouchStart);
      body.removeEventListener("touchmove", onTouchMove);
      body.removeEventListener("touchend", onTouchEnd);
      body.removeEventListener("touchcancel", onTouchEnd);
      controls.removeEventListener("focusin", expand);
    },
  };
}
