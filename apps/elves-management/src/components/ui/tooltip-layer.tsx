import { isScrollHoverSuppressed, subscribeScrollHoverSuppression } from "@elves/ui";
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type CSSProperties } from "react";
import { createPortal } from "react-dom";

type TooltipState = {
  anchor: HTMLElement;
  text: string;
};

type TooltipPosition = {
  left: number;
  top: number;
  arrowLeft: number;
  placement: "top" | "bottom";
  maxWidth: number;
};

const VIEWPORT_MARGIN = 12;
const TOOLTIP_GAP = 9;
const ARROW_MIN_OFFSET = 14;
const HOVER_SHOW_DELAY_MS = 1000;

function tooltipText(element: HTMLElement | null) {
  const text = element?.getAttribute("data-tooltip")?.trim();
  return text || null;
}

function anchorAvailable(anchor: HTMLElement | null): boolean {
  if (!anchor || !anchor.isConnected) return false;
  if (!tooltipText(anchor)) return false;
  if ("disabled" in anchor && Boolean((anchor as HTMLButtonElement).disabled)) return false;
  if (anchor.getAttribute("aria-disabled") === "true") return false;
  if (anchor.closest("[hidden],[inert]")) return false;
  const rect = anchor.getBoundingClientRect();
  return rect.width > 0 && rect.height > 0;
}

function tooltipAnchor(target: EventTarget | null) {
  if (!(target instanceof Element)) return null;
  const element = target.closest("[data-tooltip]");
  return element instanceof HTMLElement ? element : null;
}

function clamp(value: number, min: number, max: number) {
  return Math.min(Math.max(value, min), max);
}

function positionTooltip(anchor: HTMLElement, tooltip: HTMLElement): TooltipPosition | null {
  if (!anchor.isConnected) return null;
  const rect = anchor.getBoundingClientRect();
  if (rect.width <= 0 || rect.height <= 0) return null;

  const viewportWidth = window.innerWidth;
  const viewportHeight = window.innerHeight;
  const maxWidth = Math.max(160, Math.min(360, viewportWidth - VIEWPORT_MARGIN * 2));
  tooltip.style.maxWidth = `${maxWidth}px`;
  const tooltipRect = tooltip.getBoundingClientRect();
  const width = Math.min(tooltipRect.width, maxWidth);
  const height = tooltipRect.height;
  const anchorCenter = rect.left + rect.width / 2;
  const left = clamp(
    anchorCenter - width / 2,
    VIEWPORT_MARGIN,
    Math.max(VIEWPORT_MARGIN, viewportWidth - VIEWPORT_MARGIN - width),
  );

  const bottomTop = rect.bottom + TOOLTIP_GAP;
  const topTop = rect.top - TOOLTIP_GAP - height;
  const hasBottomRoom = bottomTop + height <= viewportHeight - VIEWPORT_MARGIN;
  const hasTopRoom = topTop >= VIEWPORT_MARGIN;
  const placement = hasBottomRoom || !hasTopRoom ? "bottom" : "top";
  const rawTop = placement === "bottom" ? bottomTop : topTop;
  const top = clamp(rawTop, VIEWPORT_MARGIN, Math.max(VIEWPORT_MARGIN, viewportHeight - VIEWPORT_MARGIN - height));
  const arrowLeft = clamp(anchorCenter - left, ARROW_MIN_OFFSET, Math.max(ARROW_MIN_OFFSET, width - ARROW_MIN_OFFSET));

  return { left, top, arrowLeft, placement, maxWidth };
}

export function TooltipLayer({ theme }: { theme: "dark" | "light" }) {
  const [tooltip, setTooltip] = useState<TooltipState | null>(null);
  const [position, setPosition] = useState<TooltipPosition | null>(null);
  const tooltipRef = useRef<HTMLDivElement | null>(null);
  const tooltipStateRef = useRef<TooltipState | null>(null);
  const hoverTimerRef = useRef<number | null>(null);
  const pendingAnchorRef = useRef<HTMLElement | null>(null);
  const hoveredAnchorRef = useRef<HTMLElement | null>(null);

  const clearHoverTimer = useCallback(() => {
    if (hoverTimerRef.current !== null) {
      window.clearTimeout(hoverTimerRef.current);
      hoverTimerRef.current = null;
    }
    pendingAnchorRef.current = null;
  }, []);

  const hide = useCallback(() => {
    clearHoverTimer();
    hoveredAnchorRef.current = null;
    tooltipStateRef.current = null;
    setTooltip(null);
    setPosition(null);
  }, [clearHoverTimer]);

  const show = useCallback((anchor: HTMLElement | null) => {
    const text = tooltipText(anchor);
    if (!anchor || !text || !anchorAvailable(anchor)) {
      hide();
      return;
    }
    clearHoverTimer();
    const next: TooltipState = { anchor, text };
    tooltipStateRef.current = next;
    setTooltip(next);
    setPosition(null);
  }, [clearHoverTimer, hide]);

  const scheduleShow = useCallback((anchor: HTMLElement | null) => {
    if (isScrollHoverSuppressed()) {
      clearHoverTimer();
      return;
    }
    const text = tooltipText(anchor);
    if (!anchor || !text || !anchorAvailable(anchor)) {
      hide();
      return;
    }
    clearHoverTimer();
    pendingAnchorRef.current = anchor;
    hoverTimerRef.current = window.setTimeout(() => {
      hoverTimerRef.current = null;
      const currentText = tooltipText(anchor);
      if (
        isScrollHoverSuppressed() ||
        pendingAnchorRef.current !== anchor ||
        hoveredAnchorRef.current !== anchor ||
        !anchorAvailable(anchor) ||
        !currentText
      ) {
        pendingAnchorRef.current = null;
        return;
      }
      pendingAnchorRef.current = null;
      const next: TooltipState = { anchor, text: currentText };
      tooltipStateRef.current = next;
      setTooltip(next);
      setPosition(null);
    }, HOVER_SHOW_DELAY_MS);
  }, [clearHoverTimer, hide]);

  const updatePosition = useCallback(() => {
    const active = tooltipStateRef.current;
    if (!active || !tooltipRef.current) return;
    const next = positionTooltip(active.anchor, tooltipRef.current);
    if (!next) {
      hide();
      return;
    }
    setPosition(next);
  }, [hide]);

  useLayoutEffect(() => {
    if (tooltip) {
      updatePosition();
    }
  }, [tooltip, updatePosition]);

  // 全局事件监听脱钩为稳定 ref 挂载一次，不在每次 tooltip 显隐时重跑 cleanup 误杀紧邻控件的悬停计时器。
  useEffect(() => {
    const handleMouseOver = (event: MouseEvent) => {
      const anchor = tooltipAnchor(event.target);
      if (!anchor) return;
      const related = event.relatedTarget;
      if (related instanceof Node && anchor.contains(related)) return;
      hoveredAnchorRef.current = anchor;
      scheduleShow(anchor);
    };

    const handleMouseOut = (event: MouseEvent) => {
      const anchor = tooltipAnchor(event.target);
      const related = event.relatedTarget;
      if (anchor && related instanceof Node && anchor.contains(related)) return;
      if (anchor && hoveredAnchorRef.current === anchor) {
        hoveredAnchorRef.current = null;
      }
      if (anchor && pendingAnchorRef.current === anchor) {
        clearHoverTimer();
      }
      const active = tooltipStateRef.current;
      if (!active) return;
      const target = event.target;
      // 仅当离开当前提示所属锚点自身时收起（与 handleFocusOut 及 Harness ui/tooltip.js 对齐），
      // 避免光标在无关区域微动或页面滚动引起无关节点 mouseout 误杀键盘聚焦弹出的 Tooltip。
      if (!(target instanceof Node) || !active.anchor.contains(target)) return;
      if (related instanceof Node && active.anchor.contains(related)) return;
      hide();
    };

    const handleFocusIn = (event: FocusEvent) => {
      // 仅在键盘导航模态下响应聚焦立即展示 Tooltip（与 Harness ui/tooltip.js 对齐），
      // 避免指针点击、弹窗回焦或 Select 选值回焦触发无延迟且无法靠 mouseout 消失的滞留提示。
      if (document.documentElement.dataset.inputModality !== "keyboard") return;
      show(tooltipAnchor(event.target));
    };

    const handleFocusOut = (event: FocusEvent) => {
      const active = tooltipStateRef.current;
      if (!active) return;
      const target = event.target;
      if (target instanceof Node && !active.anchor.contains(target)) return;
      const related = event.relatedTarget;
      if (related instanceof Node && active.anchor.contains(related)) return;
      hide();
    };

    const handlePointerDown = () => {
      hide();
    };

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing) return;
      if (event.key === "Escape" && tooltipStateRef.current) {
        // 先于外层模态窗（window 冒泡监听）消费本次 Esc，避免单次 Esc 同时关闭 Tooltip 与编辑弹窗（DESIGN.md 第 86 条）。
        event.preventDefault();
        event.stopPropagation();
        hide();
      }
    };

    document.addEventListener("mouseover", handleMouseOver);
    document.addEventListener("mouseout", handleMouseOut);
    document.addEventListener("focusin", handleFocusIn);
    document.addEventListener("focusout", handleFocusOut);
    document.addEventListener("pointerdown", handlePointerDown, true);
    // 捕获期监听 Escape，确保先于 Base UI Dialog 消费本次 Esc，避免单次 Esc 同时关闭 Tooltip 与模态弹窗（DESIGN.md 第 86 条）。
    document.addEventListener("keydown", handleKeyDown, true);
    window.addEventListener("blur", hide);
    window.addEventListener("resize", updatePosition);
    window.addEventListener("scroll", updatePosition, true);
    const unsubScrollSuppression = subscribeScrollHoverSuppression(suppressed => {
      if (suppressed && document.documentElement.dataset.inputModality !== "keyboard") {
        hide();
      }
    });

    return () => {
      unsubScrollSuppression();
      document.removeEventListener("mouseover", handleMouseOver);
      document.removeEventListener("mouseout", handleMouseOut);
      document.removeEventListener("focusin", handleFocusIn);
      document.removeEventListener("focusout", handleFocusOut);
      document.removeEventListener("pointerdown", handlePointerDown, true);
      document.removeEventListener("keydown", handleKeyDown, true);
      window.removeEventListener("blur", hide);
      window.removeEventListener("resize", updatePosition);
      window.removeEventListener("scroll", updatePosition, true);
      clearHoverTimer();
    };
  }, [clearHoverTimer, hide, scheduleShow, show, updatePosition]);

  // 锚点被 React 卸载、禁用、隐藏或 data-tooltip 置空时，Chromium 不会派发 focusout/mouseout；
  // 仅在 Tooltip 可见期间挂载轻量 MutationObserver 同步收起，且清理不触碰悬停计时器。
  useEffect(() => {
    if (!tooltip) return;
    const anchor = tooltip.anchor;
    const syncAnchor = (records?: MutationRecord[]) => {
      if (records?.length && tooltipRef.current && records.every((r) => tooltipRef.current?.contains(r.target))) {
        return;
      }
      if (tooltipStateRef.current?.anchor !== anchor) return;
      const nextText = tooltipText(anchor);
      if (!anchorAvailable(anchor) || !nextText) {
        hide();
      } else if (nextText !== tooltipStateRef.current.text) {
        const updated: TooltipState = { anchor, text: nextText };
        tooltipStateRef.current = updated;
        setTooltip(updated);
      }
    };
    syncAnchor();
    if (typeof MutationObserver === "undefined") return;
    const observer = new MutationObserver(syncAnchor);
    observer.observe(document.body, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ["disabled", "aria-disabled", "hidden", "inert", "data-tooltip", "style", "class"],
    });
    return () => {
      observer.disconnect();
    };
  }, [hide, tooltip]);

  if (!tooltip) return null;

  const style: CSSProperties = {
    left: position?.left ?? VIEWPORT_MARGIN,
    top: position?.top ?? VIEWPORT_MARGIN,
    maxWidth: position?.maxWidth,
    visibility: position ? "visible" : "hidden",
  };
  const arrowStyle: CSSProperties = {
    left: position?.arrowLeft ?? ARROW_MIN_OFFSET,
  };

  return createPortal(
    <div
      className={`app-tooltip ${theme}`}
      data-placement={position?.placement ?? "bottom"}
      ref={tooltipRef}
      role="tooltip"
      style={style}
    >
      <span className="app-tooltip-arrow" style={arrowStyle} />
      {tooltip.text}
    </div>,
    document.body,
  );
}
