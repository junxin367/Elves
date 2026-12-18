import { Popover as BasePopover } from "@base-ui/react/popover";
import { Tooltip as BaseTooltip } from "@base-ui/react/tooltip";
import { type MouseEvent, type ReactElement, type ReactNode, cloneElement, isValidElement, useEffect, useId, useRef, useState } from "react";
import { cn } from "../lib/cn";
import { useOverlayRegistration, useOverlayZIndex } from "./OverlayLayerContext";

/*
 * 用户要求 hover 触发气泡、弹窗等提示至少延迟 300ms 后再显示（DESIGN.md 第 57 条）；
 * 工作区与独立代理管理器各悬停提示统一复用此常量，禁止零延迟或低于 300ms 立即弹出。
 */
export const HOVER_POPUP_DELAY_MS = 300;
export const MIN_TOOLTIP_DELAY_MS = HOVER_POPUP_DELAY_MS;

/*
 * 用户要求详细统计可移入阅读、选择和复制；给跨越 6px 间隙保留 150ms 关闭延迟，
 * 不影响普通纯文本文字提示的立即关闭。
 */
export const TOOLTIP_HOVER_BRIDGE_DELAY_MS = 150;

function normalizeTooltipDelay(delay?: number): number {
  if (typeof delay !== "number" || !Number.isFinite(delay)) {
    return HOVER_POPUP_DELAY_MS;
  }
  // 用户要求全站 hover 触发弹窗、气泡等提示至少延迟 300ms 后再显示，避免移动鼠标经过时意外闪现。
  return Math.max(HOVER_POPUP_DELAY_MS, Math.round(delay));
}

export type TooltipTriggerMode = "hover" | "click";

export interface TooltipProviderProps {
  children?: ReactNode;
  /** 鼠标悬停延迟（毫秒），强制不低于 300ms（DESIGN.md 第 57 条） */
  delay?: number;
  /** 关闭延迟（毫秒） */
  closeDelay?: number;
  /** 相邻 Tooltip 连续切换免等待窗口（毫秒） */
  timeout?: number;
}

export function TooltipProvider({ children, delay = HOVER_POPUP_DELAY_MS, closeDelay = 0, timeout = 400 }: TooltipProviderProps) {
  return (
    <BaseTooltip.Provider delay={normalizeTooltipDelay(delay)} closeDelay={closeDelay} timeout={timeout}>
      {children}
    </BaseTooltip.Provider>
  );
}

export interface TooltipProps {
  /** 提示文案或节点；为空时不渲染 Tooltip 浮层 */
  content: ReactNode;
  /** 触发元素（若为 ReactElement 将通过 render prop 无缝合成，不嵌套额外 button） */
  children: ReactNode;
  /**
   * 触发模式：
   * - "hover"（默认）：悬停 >=300ms 或键盘聚焦显示；
   * - "click"：仅点击/键盘触发（如 Token 统计弹窗），彻底去除 hover 弹出与原生 title，
   *   默认从入口左侧向右展开且不因窗口失焦或无关区域滚动自动关闭。
   */
  triggerMode?: TooltipTriggerMode;
  /** hover 模式下是否允许点击固定当前提示层（如会话事件行压缩/切换模型等，支持点击固定与再次点击/Esc 收起） */
  pinOnClick?: boolean;
  /** 是否允许移入浮层阅读、选择和复制文本（开启时默认保留 150ms 跨越 6px 间隙延迟） */
  interactive?: boolean;
  /** 悬停触发延迟（毫秒），强制 >= 300ms（DESIGN.md 第 57 条） */
  delay?: number;
  closeDelay?: number;
  side?: BaseTooltip.Positioner.Props["side"];
  align?: BaseTooltip.Positioner.Props["align"];
  sideOffset?: number;
  /** 是否允许指针移入浮层保持可见（默认 false，按 v0.1.3 基线 UIP-0288 保持 pointer-events: none，interactive/pinned 时自动允许交互） */
  hoverable?: boolean;
  /** 点击固定弹窗的无障碍名称（如 "Token 统计"） */
  ariaLabel?: string;
  disabled?: boolean;
  open?: boolean;
  defaultOpen?: boolean;
  onOpenChange?: (open: boolean) => void;
  className?: string;
}

function isRectOutsideViewport(rect: DOMRect): boolean {
  if (typeof window === "undefined") return false;
  const view = window.visualViewport;
  const left = view?.offsetLeft ?? 0;
  const top = view?.offsetTop ?? 0;
  const right = left + (view?.width ?? window.innerWidth);
  const bottom = top + (view?.height ?? window.innerHeight);
  return rect.width <= 0 || rect.height <= 0 || rect.top >= bottom || rect.bottom <= top || rect.left >= right || rect.right <= left;
}

interface ClickPinnedTooltipProps {
  content: ReactNode;
  children: ReactNode;
  side: NonNullable<TooltipProps["side"]>;
  align: NonNullable<TooltipProps["align"]>;
  sideOffset: number;
  ariaLabel?: string;
  open?: boolean;
  defaultOpen?: boolean;
  onOpenChange?: (open: boolean) => void;
  className?: string;
}

/*
 * 点击触发固定提示浮层（面向 Token 统计弹窗等场景）：
 * - 用户要求 Token 统计弹窗仅点击出现、去除 hover 出现逻辑；点击立即展开，再次点击收起，手机端与侧边面板共用同一交互；
 * - 用户要求 Token 统计弹窗仅点击/键盘触发，始终从底部统计文字左侧向右展开（默认 align="start"），主会话、手机与侧边一致，
 *   不以容器中心或鼠标点定位；
 * - 用户要求 Token 统计弹窗改为点击出现、去除 hover 出现逻辑：移除 DOM 原生 title，避免悬停时触发自定义气泡或浏览器原生提示；
 * - 用户要求（2026-12-10）：Token 统计弹窗已去除悬停气泡逻辑，不因会话生成自动滚动、页面其他区域滚动、视口变化或切出窗口失焦
 *   而自动关闭；仅入口自身隐藏/不可见或移出可见区域时收起，否则跟随入口原位重定位。
 */
function ClickPinnedTooltip({
  content,
  children,
  side,
  align,
  sideOffset,
  ariaLabel,
  open,
  defaultOpen = false,
  onOpenChange,
  className,
}: ClickPinnedTooltipProps) {
  const overlayZ = useOverlayZIndex();
  const isControlled = open !== undefined;
  const [uncontrolledOpen, setUncontrolledOpen] = useState(defaultOpen);
  const currentOpen = isControlled ? Boolean(open) : uncontrolledOpen;
  const triggerRef = useRef<HTMLElement | null>(null);
  const popupRef = useRef<HTMLDivElement | null>(null);

  const setOpenState = (nextOpen: boolean) => {
    if (!isControlled) setUncontrolledOpen(nextOpen);
    onOpenChange?.(nextOpen);
  };

  useOverlayRegistration(
    currentOpen,
    reason => {
      if (reason === "escape" || reason === "outside") {
        setOpenState(false);
        return true;
      }
      return false;
    },
    {
      kind: "popover",
      containsNode: node => Boolean(popupRef.current?.contains(node) || triggerRef.current?.contains(node)),
    },
  );

  // 用户要求（2026-12-10）：不监听 window.blur 自动关闭，也不因其他区域滚动自动关闭；
  // 仅当触发入口被隐藏/不可见或随其祖先滚动移出可见区域时收起。
  useEffect(() => {
    if (!currentOpen || typeof document === "undefined") return;
    const checkAnchorVisibility = (target?: EventTarget | null) => {
      const trigger = triggerRef.current;
      if (!trigger || !trigger.isConnected || trigger.closest("[hidden],[inert]")) {
        setOpenState(false);
        return;
      }
      if (
        target &&
        target !== window &&
        target !== document &&
        target !== document.documentElement &&
        target !== document.body &&
        target instanceof Node &&
        !target.contains(trigger)
      ) {
        // 页面其他区域（如会话正文自动滚动、工具输出、侧栏）滚动不关闭弹窗。
        return;
      }
      if (isRectOutsideViewport(trigger.getBoundingClientRect())) {
        setOpenState(false);
      }
    };

    const onScroll = (event: Event) => checkAnchorVisibility(event.target);
    const onResize = () => checkAnchorVisibility(window);
    document.addEventListener("scroll", onScroll, true);
    window.addEventListener("resize", onResize);
    window.visualViewport?.addEventListener("resize", onResize);
    window.visualViewport?.addEventListener("scroll", onResize);
    return () => {
      document.removeEventListener("scroll", onScroll, true);
      window.removeEventListener("resize", onResize);
      window.visualViewport?.removeEventListener("resize", onResize);
      window.visualViewport?.removeEventListener("scroll", onResize);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [currentOpen]);

  // 去除触发元素上的原生 title，防止悬停时弹出浏览器原生提示。
  const rawElement = isValidElement(children) ? (children as ReactElement<Record<string, unknown>>) : undefined;
  const triggerElement = rawElement ? cloneElement(rawElement, { title: undefined }) : undefined;

  return (
    <BasePopover.Root
      open={currentOpen}
      onOpenChange={nextOpen => {
        setOpenState(nextOpen);
      }}
      modal={false}
    >
      {triggerElement ? (
        <BasePopover.Trigger
          ref={(node: HTMLElement | null) => {
            triggerRef.current = node;
          }}
          render={triggerElement}
        />
      ) : (
        <BasePopover.Trigger
          ref={(node: HTMLElement | null) => {
            triggerRef.current = node;
          }}
          render={<span tabIndex={0} className="inline-flex items-center" />}
        >
          {children}
        </BasePopover.Trigger>
      )}
      <BasePopover.Portal>
        <BasePopover.Positioner side={side} align={align} sideOffset={sideOffset} collisionPadding={8} className={overlayZ.tooltip}>
          <BasePopover.Popup
            ref={popupRef}
            data-tooltip-interactive="true"
            role="dialog"
            aria-modal="false"
            aria-label={ariaLabel}
            className={cn("elves-tooltip-popup max-w-[min(360px,calc(100vw-16px))] break-words select-text", className)}
          >
            {content}
          </BasePopover.Popup>
        </BasePopover.Positioner>
      </BasePopover.Portal>
    </BasePopover.Root>
  );
}

/*
 * 用户要求 hover 信息跟随主题配色；浏览器原生 title 无法应用网页主题，编辑区及关联菜单改用可访问的普通提示层。
 * 全部会话事件行（压缩、目标已完成、切换模型等）统一复用同一提示层并支持点击固定（pinOnClick）；
 * 其他提示和已有独立上下文提示的触屏交互不变。
 */
export function Tooltip({
  content,
  children,
  triggerMode = "hover",
  pinOnClick = false,
  interactive = false,
  delay = HOVER_POPUP_DELAY_MS,
  closeDelay,
  side = "top",
  align,
  sideOffset = 6,
  hoverable = false,
  ariaLabel,
  disabled = false,
  open,
  defaultOpen,
  onOpenChange,
  className,
}: TooltipProps) {
  const overlayZ = useOverlayZIndex();
  const pinId = useId();
  const [pinned, setPinned] = useState(false);
  const pinnedRef = useRef(false);
  const [hoverOpen, setHoverOpen] = useState(Boolean(defaultOpen));

  useEffect(() => {
    if (!pinned || typeof document === "undefined") return;
    const dismissPinned = () => {
      pinnedRef.current = false;
      setPinned(false);
      setHoverOpen(false);
      onOpenChange?.(false);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !event.isComposing) {
        dismissPinned();
      }
    };
    // 按 v0.1.3 基线还原（UIP-0282 手机连带 / ui/tooltip.js:464-495）：点按固定后点击触发器自身由 click 切换，点击气泡外部、滚动页面或窗口失焦立即收起。
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as HTMLElement | null;
      if (target?.closest?.(`[data-tooltip-pin-id="${pinId}"]`) || target?.closest?.(`[data-tooltip-pin-trigger="${pinId}"]`)) return;
      dismissPinned();
    };
    const onScroll = (event: Event) => {
      const target = event.target as HTMLElement | null;
      if (target?.closest?.(`[data-tooltip-pin-id="${pinId}"]`)) return;
      dismissPinned();
    };
    document.addEventListener("keydown", onKeyDown, true);
    document.addEventListener("pointerdown", onPointerDown, true);
    document.addEventListener("scroll", onScroll, true);
    window.addEventListener("resize", dismissPinned);
    window.addEventListener("blur", dismissPinned);
    return () => {
      document.removeEventListener("keydown", onKeyDown, true);
      document.removeEventListener("pointerdown", onPointerDown, true);
      document.removeEventListener("scroll", onScroll, true);
      window.removeEventListener("resize", dismissPinned);
      window.removeEventListener("blur", dismissPinned);
    };
  }, [onOpenChange, pinId, pinned]);

  const hasContent = content !== null && content !== undefined && content !== "";
  if (disabled || !hasContent) {
    return <>{children}</>;
  }

  if (triggerMode === "click") {
    return (
      <ClickPinnedTooltip
        content={content}
        side={side}
        align={align ?? "start"}
        sideOffset={sideOffset}
        ariaLabel={ariaLabel}
        open={open}
        defaultOpen={defaultOpen}
        onOpenChange={onOpenChange}
        className={className}
      >
        {children}
      </ClickPinnedTooltip>
    );
  }

  const effectiveDelay = normalizeTooltipDelay(delay);
  const allowPointerInteraction = Boolean(interactive || hoverable || pinned);
  const effectiveCloseDelay = closeDelay ?? (interactive && hoverable ? TOOLTIP_HOVER_BRIDGE_DELAY_MS : 0);
  const resolvedAlign = align ?? "center";
  const effectiveOpen = open !== undefined ? open : pinOnClick ? hoverOpen || pinned : undefined;

  const handleOpenChange: BaseTooltip.Root.Props["onOpenChange"] = nextOpen => {
    if (pinOnClick && pinnedRef.current && !nextOpen) return;
    if (pinOnClick) setHoverOpen(nextOpen);
    onOpenChange?.(nextOpen);
  };

  const handleTriggerClick = (event: MouseEvent) => {
    if (!pinOnClick) return;
    const nextPinned = !pinnedRef.current;
    pinnedRef.current = nextPinned;
    setPinned(nextPinned);
    setHoverOpen(nextPinned);
    onOpenChange?.(nextPinned);
    if (isValidElement(children)) {
      const existingClick = (children as ReactElement<{ onClick?: (e: MouseEvent) => void }>).props.onClick;
      existingClick?.(event);
    }
  };

  const rawElement = isValidElement(children) ? (children as ReactElement<Record<string, unknown>>) : undefined;
  const triggerElement = rawElement
    ? pinOnClick
      ? cloneElement(rawElement, {
          onClick: handleTriggerClick,
          "aria-expanded": pinned ? "true" : "false",
          "data-tooltip-pin-trigger": pinId,
        })
      : rawElement
    : undefined;

  const pinnedAsDialog = pinned && Boolean(ariaLabel);

  return (
    <BaseTooltip.Root
      open={effectiveOpen}
      defaultOpen={pinOnClick ? undefined : defaultOpen}
      onOpenChange={handleOpenChange}
      disableHoverablePopup={!allowPointerInteraction}
    >
      {triggerElement ? (
        <BaseTooltip.Trigger delay={effectiveDelay} closeDelay={effectiveCloseDelay} render={triggerElement} />
      ) : (
        <BaseTooltip.Trigger
          delay={effectiveDelay}
          closeDelay={effectiveCloseDelay}
          render={
            <span
              tabIndex={0}
              className="inline-flex items-center"
              data-tooltip-pin-trigger={pinOnClick ? pinId : undefined}
              onClick={pinOnClick ? handleTriggerClick : undefined}
            />
          }
        >
          {children}
        </BaseTooltip.Trigger>
      )}
      <BaseTooltip.Portal>
        <BaseTooltip.Positioner side={side} align={resolvedAlign} sideOffset={sideOffset} collisionPadding={8} className={overlayZ.tooltip}>
          {/* 按 v0.1.3 基线还原（UIP-0282 / UIP-0288，style.css:1313,4573）：最大宽度 min(310px, calc(100vw - 16px))，普通悬停保持 pointer-events: none。 */}
          <BaseTooltip.Popup
            data-tooltip-pinned={pinned ? "true" : undefined}
            data-tooltip-pin-id={pinned ? pinId : undefined}
            data-tooltip-interactive={interactive || hoverable ? "true" : undefined}
            role={pinnedAsDialog ? "dialog" : "tooltip"}
            aria-modal={pinnedAsDialog ? "false" : undefined}
            aria-label={pinnedAsDialog ? ariaLabel : undefined}
            className={cn("elves-tooltip-popup max-w-[min(310px,calc(100vw-16px))]", interactive || pinned ? "select-text" : "select-none", className)}
          >
            {content}
          </BaseTooltip.Popup>
        </BaseTooltip.Positioner>
      </BaseTooltip.Portal>
    </BaseTooltip.Root>
  );
}
