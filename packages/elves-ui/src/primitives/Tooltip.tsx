import { Popover as BasePopover } from "@base-ui/react/popover";
import { Tooltip as BaseTooltip } from "@base-ui/react/tooltip";
import {
  type FocusEvent,
  type MouseEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactElement,
  type ReactNode,
  cloneElement,
  isValidElement,
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from "react";
import { cn } from "../lib/cn";
import { useOverlayRegistration, useOverlayZIndex } from "./OverlayLayerContext";
import { HOVER_INTENT_DELAY_MS, isScrollHoverSuppressed, subscribeScrollHoverSuppression } from "./hoverIntentGate";

/*
 * 用户要求所有 hover 视觉效果及气泡、弹窗提示统一 >= 300ms 才生效，且滑动期间绝不误触（DESIGN.md 第 43.1 / 57 / 93 条）；
 * 工作区与独立代理管理器各悬停提示统一绑定 HOVER_INTENT_DELAY_MS 单一真源，禁止零延迟或低于 300ms 立即弹出。
 */
export const HOVER_POPUP_DELAY_MS = HOVER_INTENT_DELAY_MS;
export const MIN_TOOLTIP_DELAY_MS = HOVER_POPUP_DELAY_MS;

/*
 * 用户要求详细统计可移入阅读、选择和复制；给跨越 6px 间隙保留 150ms 关闭延迟，
 * 不影响普通纯文本文字提示的立即关闭。
 */
export const TOOLTIP_HOVER_BRIDGE_DELAY_MS = 150;

export interface NativeTitleElementLike {
  hasAttribute: (name: string) => boolean;
  getAttribute: (name: string) => string | null;
  setAttribute: (name: string, value: string) => void;
  removeAttribute: (name: string) => void;
  querySelectorAll?: (selector: string) => Iterable<NativeTitleElementLike> | ArrayLike<NativeTitleElementLike>;
}

/**
 * 按 6072e9be6 恢复（LP-0833）：旧位置 assets/harness/ui/tooltip.js:181-193,155-163。
 * 悬停/聚焦期间临时移除触发元素及子节点的原生 title 属性，阻断浏览器/系统级默认提示气泡；
 * 移开、失焦、关闭或卸载后恢复最新文案，兼顾 SSR 静态输出与自动化断言读取。
 */
export function suppressNativeTitleForTooltip(el: NativeTitleElementLike | null | undefined): string {
  if (!el) return "";
  const raw = el.getAttribute("title")?.trim() ?? "";
  if (raw) {
    el.removeAttribute("title");
  }
  return raw;
}

export function restoreNativeTitleForTooltip(el: NativeTitleElementLike | null | undefined, savedTitle: string): void {
  if (!el || !savedTitle) return;
  if (!el.hasAttribute("title")) {
    el.setAttribute("title", savedTitle);
  }
}

export function suppressNativeTitlesInSubtree(root: NativeTitleElementLike | null | undefined, records: Map<NativeTitleElementLike, string>): void {
  if (!root) return;
  const visit = (node: NativeTitleElementLike) => {
    if (typeof node.getAttribute !== "function" || typeof node.removeAttribute !== "function") return;
    const raw = node.getAttribute("title");
    if (raw === null) return;
    const trimmed = raw.trim();
    if (trimmed) {
      records.set(node, trimmed);
    } else {
      records.delete(node);
    }
    node.removeAttribute("title");
  };
  visit(root);
  if (typeof root.querySelectorAll === "function") {
    for (const child of Array.from(root.querySelectorAll("[title]"))) {
      visit(child);
    }
  }
}

export function restoreSuppressedNativeTitles(records: Map<NativeTitleElementLike, string>): void {
  if (records.size === 0) return;
  for (const [el, savedTitle] of records.entries()) {
    restoreNativeTitleForTooltip(el, savedTitle);
  }
  records.clear();
}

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

// 按 6072e9be6 恢复（LP-0833）：默认 timeout = 0，避免在输入区相邻按钮间移动时跳过 300ms 悬停延迟提前闪现。
export function TooltipProvider({ children, delay = HOVER_POPUP_DELAY_MS, closeDelay = 0, timeout = 0 }: TooltipProviderProps) {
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
  /** 按 6072e9be6 恢复（LP-0834）：固定富文本说明提示在 document scroll / window resize / window blur 时无条件关闭（默认 false 保护 LP-0210 事件行固定提示）。 */
  dismissOnViewportChange?: boolean;
  /** 是否允许移入浮层阅读、选择和复制文本（开启时默认保留 150ms 跨越 6px 间隙延迟） */
  interactive?: boolean;
  /** 悬停触发延迟（毫秒），强制 >= 300ms（DESIGN.md 第 57 条） */
  delay?: number;
  closeDelay?: number;
  side?: BaseTooltip.Positioner.Props["side"];
  align?: BaseTooltip.Positioner.Props["align"];
  sideOffset?: number;
  /** 强制以触发元素自身为锚点定位（忽略侧边/关联会话的鼠标悬停点定位），避免气泡遮挡按钮本体 */
  anchorToTrigger?: boolean;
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

// 按 6072e9be6 恢复（LP-0210）：旧位置 assets/harness/ui/tooltip.js:42-69；
// 固定气泡随滚动和布局更新保留重定位，仅当原触发器隐藏/卸载或离开消息滚动区与 visualViewport 交集时才关闭。
function isPinAnchorVisible(trigger: HTMLElement | null): boolean {
  if (!trigger || !trigger.isConnected || trigger.closest("[hidden],[inert]")) return false;
  if (typeof window === "undefined") return true;
  const anchor = trigger.getBoundingClientRect();
  const view = window.visualViewport;
  const left = view?.offsetLeft ?? 0;
  const top = view?.offsetTop ?? 0;
  const right = left + (view?.width ?? window.innerWidth);
  const bottom = top + (view?.height ?? window.innerHeight);
  const messages = trigger.closest("#messages,.messages")?.getBoundingClientRect();
  return !(
    anchor.width <= 0 ||
    anchor.height <= 0 ||
    anchor.top >= Math.min(bottom, messages?.bottom ?? bottom) ||
    anchor.bottom <= Math.max(top, messages?.top ?? top) ||
    anchor.left >= Math.min(right, messages ? messages.left + messages.width : right) ||
    anchor.left + anchor.width <= Math.max(left, messages?.left ?? left)
  );
}

// 按 6072e9be6 恢复（LP-0210 / LP-0369）：旧位置 assets/harness/ui/tooltip.js:272-276；
// 已展开固定详情（pinOnClick）期间，鼠标经过页面上其他普通悬停提示不得抢占打开，关闭后恢复。
const activePinnedTooltipIds = new Set<string>();

export function registerPinnedTooltipId(pinId: string): () => void {
  if (!pinId) return () => {};
  activePinnedTooltipIds.add(pinId);
  return () => {
    activePinnedTooltipIds.delete(pinId);
  };
}

export function canOpenHoverTooltip(pinId?: string): boolean {
  if (isScrollHoverSuppressed()) return false;
  if (activePinnedTooltipIds.size === 0) return true;
  return Boolean(pinId && activePinnedTooltipIds.has(pinId));
}

// 按 6072e9be6 恢复（LP-0210）：旧位置 assets/harness/ui/tooltip.js:418-423；
// 非统计侧边悬停以鼠标悬停点为锚（上方 6px、居中），触屏或主会话仍以触发元素为锚。
export function resolveSideTooltipPoint(
  event: { readonly pointerType?: string; readonly clientX?: number; readonly clientY?: number },
  trigger: { readonly closest?: (selector: string) => unknown } | null | undefined,
): { readonly x: number; readonly y: number } | null {
  if (event.pointerType !== "mouse" || typeof event.clientX !== "number" || typeof event.clientY !== "number") return null;
  if (!Number.isFinite(event.clientX) || !Number.isFinite(event.clientY)) return null;
  if (!trigger?.closest?.(".conversation-pane--side, .workspace.related-session-view:not(.related-session-readonly)")) return null;
  return { x: event.clientX, y: event.clientY };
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
  const assignTriggerRef = useCallback((node: HTMLElement | null) => {
    triggerRef.current = node;
  }, []);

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
        <BasePopover.Trigger ref={assignTriggerRef} render={triggerElement} />
      ) : (
        <BasePopover.Trigger ref={assignTriggerRef} render={<span tabIndex={0} className="inline-flex items-center" />}>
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

/**
 * 按 6072e9be6 恢复（LP-0210）：旧位置 assets/harness/ui/tooltip.js:42-69,225-228,324-386；
 * 管理 pinOnClick 固定提示的外部点击、Esc 拦截传播、滚动/视口可见性检查与隐藏/卸载关闭，不因 window.blur 关闭。
 */
function usePinnedTooltipLifecycle(
  pinned: boolean,
  pinId: string,
  triggerRef: { readonly current: HTMLElement | null },
  onDismiss: () => void,
  dismissOnViewportChange = false,
) {
  const onDismissRef = useRef(onDismiss);
  onDismissRef.current = onDismiss;
  useEffect(() => {
    if (!pinned || typeof document === "undefined") return;
    const dismiss = () => onDismissRef.current();
    const checkPinnedVisibility = () => {
      const trigger = triggerRef.current ?? (document.querySelector(`[data-tooltip-pin-trigger="${pinId}"]`) as HTMLElement | null);
      if (!isPinAnchorVisible(trigger)) dismiss();
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !event.isComposing) {
        // 先收起已点击展开的详情，不让同一次 Esc 退出侧边会话。
        dismiss();
        event.preventDefault();
        event.stopPropagation();
      }
    };
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as HTMLElement | null;
      if (target?.closest?.(`[data-tooltip-pin-id="${pinId}"]`) || target?.closest?.(`[data-tooltip-pin-trigger="${pinId}"]`)) return;
      dismiss();
    };
    const onScroll = (event: Event) => {
      const target = event.target as HTMLElement | null;
      if (target?.closest?.(`[data-tooltip-pin-id="${pinId}"]`)) return;
      if (dismissOnViewportChange) dismiss();
      else checkPinnedVisibility();
    };
    const onResize = () => {
      if (dismissOnViewportChange) dismiss();
      else checkPinnedVisibility();
    };
    const onWindowBlur = () => {
      if (dismissOnViewportChange) dismiss();
    };
    const observer =
      typeof MutationObserver === "function"
        ? new MutationObserver(() => {
            checkPinnedVisibility();
          })
        : null;
    observer?.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ["hidden", "inert", "disabled"] });
    document.addEventListener("keydown", onKeyDown, true);
    document.addEventListener("pointerdown", onPointerDown, true);
    document.addEventListener("scroll", onScroll, true);
    window.addEventListener("resize", onResize);
    window.visualViewport?.addEventListener("resize", onResize);
    window.visualViewport?.addEventListener("scroll", onResize);
    if (dismissOnViewportChange) window.addEventListener("blur", onWindowBlur);
    return () => {
      observer?.disconnect();
      document.removeEventListener("keydown", onKeyDown, true);
      document.removeEventListener("pointerdown", onPointerDown, true);
      document.removeEventListener("scroll", onScroll, true);
      window.removeEventListener("resize", onResize);
      window.visualViewport?.removeEventListener("resize", onResize);
      window.visualViewport?.removeEventListener("scroll", onResize);
      if (dismissOnViewportChange) window.removeEventListener("blur", onWindowBlur);
    };
  }, [dismissOnViewportChange, pinId, pinned, triggerRef]);
}

/**
 * 统一管理 hover Tooltip 触发器（含内部后代节点）的原生 title 动态剥离与恢复：
 * - 悬停/聚焦/展开期间同步剥离 DOM title，并挂载局部 MutationObserver 拦截子组件独立重渲染重新写入的 title，彻底阻断系统级原生灰底气泡；
 * - 离开/失焦/收起/禁用/卸载后自动断开观察并恢复最新 title，100% 兼容 SSR 与静态 getAttribute("title") 断言。
 */
function useTooltipNativeTitleSuppression({
  triggerRef,
  active,
  tooltipOpen,
  directChildHasTitleProp,
  directChildTitle,
}: {
  readonly triggerRef: { readonly current: HTMLElement | null };
  readonly active: boolean;
  readonly tooltipOpen: boolean;
  readonly directChildHasTitleProp: boolean;
  readonly directChildTitle: string;
}) {
  const suppressedRecordsRef = useRef<Map<NativeTitleElementLike, string>>(new Map());
  const observerRef = useRef<MutationObserver | null>(null);
  const observedRootRef = useRef<HTMLElement | null>(null);
  const lastTargetRef = useRef<HTMLElement | null>(null);
  const pointerInsideRef = useRef(false);
  const focusedRef = useRef(false);

  const disconnectObserver = useCallback(() => {
    observerRef.current?.disconnect();
    observerRef.current = null;
    observedRootRef.current = null;
  }, []);

  const restoreAll = useCallback(() => {
    disconnectObserver();
    restoreSuppressedNativeTitles(suppressedRecordsRef.current);
  }, [disconnectObserver]);

  const suppressAndObserve = useCallback(
    (fallbackRoot?: HTMLElement | null) => {
      const root = triggerRef.current ?? fallbackRoot ?? lastTargetRef.current;
      if (!root) return;
      lastTargetRef.current = root;
      suppressNativeTitlesInSubtree(root, suppressedRecordsRef.current);
      observerRef.current?.takeRecords();

      if (typeof MutationObserver === "function" && observedRootRef.current !== root) {
        disconnectObserver();
        const observer = new MutationObserver(() => {
          suppressNativeTitlesInSubtree(root, suppressedRecordsRef.current);
          observer.takeRecords();
        });
        observer.observe(root, { attributes: true, subtree: true, attributeFilter: ["title"] });
        observerRef.current = observer;
        observedRootRef.current = root;
      }
    },
    [disconnectObserver, triggerRef],
  );

  useEffect(() => {
    if (!active) {
      pointerInsideRef.current = false;
      focusedRef.current = false;
      restoreAll();
      return;
    }
    const trigger = triggerRef.current ?? lastTargetRef.current;
    if (trigger && directChildHasTitleProp) {
      if (directChildTitle) {
        if (suppressedRecordsRef.current.has(trigger)) {
          suppressedRecordsRef.current.set(trigger, directChildTitle);
        }
      } else {
        suppressedRecordsRef.current.delete(trigger);
      }
    }
    if (trigger?.hasAttribute?.("disabled") && !tooltipOpen) {
      pointerInsideRef.current = false;
      focusedRef.current = false;
    }
    if (pointerInsideRef.current || focusedRef.current || tooltipOpen) {
      suppressAndObserve(trigger);
    } else {
      restoreAll();
    }
  });

  useEffect(() => {
    if (typeof window === "undefined") return () => restoreAll();
    const handleWindowBlur = () => {
      pointerInsideRef.current = false;
      if (!focusedRef.current) {
        restoreAll();
      }
    };
    window.addEventListener("blur", handleWindowBlur);
    return () => {
      window.removeEventListener("blur", handleWindowBlur);
      pointerInsideRef.current = false;
      focusedRef.current = false;
      restoreAll();
    };
  }, [restoreAll]);

  const onTriggerPointerEnter = useCallback(
    (target?: HTMLElement | null) => {
      if (!active) return;
      pointerInsideRef.current = true;
      suppressAndObserve(target);
    },
    [active, suppressAndObserve],
  );

  const onTriggerPointerMove = useCallback(
    (target?: HTMLElement | null) => {
      if (!active || pointerInsideRef.current) return;
      pointerInsideRef.current = true;
      suppressAndObserve(target);
    },
    [active, suppressAndObserve],
  );

  const onTriggerPointerLeave = useCallback(() => {
    pointerInsideRef.current = false;
    if (!focusedRef.current && !tooltipOpen) {
      restoreAll();
    }
  }, [restoreAll, tooltipOpen]);

  const onTriggerFocus = useCallback(
    (target?: HTMLElement | null) => {
      if (!active) return;
      focusedRef.current = true;
      suppressAndObserve(target);
    },
    [active, suppressAndObserve],
  );

  const onTriggerBlur = useCallback(() => {
    focusedRef.current = false;
    if (!pointerInsideRef.current && !tooltipOpen) {
      restoreAll();
    }
  }, [restoreAll, tooltipOpen]);

  return {
    onTriggerPointerEnter,
    onTriggerPointerMove,
    onTriggerPointerLeave,
    onTriggerFocus,
    onTriggerBlur,
  };
}

function useTooltipScrollHoverLifecycle({
  active,
  openControlled,
  pinned,
  pinId,
  delayMs,
  hoverOpen,
  hoverOpenRef,
  pinnedRef,
  setHoverOpen,
  setSideHoverPoint,
  onOpenChangeRef,
}: {
  readonly active: boolean;
  readonly openControlled: boolean;
  readonly pinned: boolean;
  readonly pinId: string;
  readonly delayMs: number;
  readonly hoverOpen: boolean;
  readonly hoverOpenRef: { current: boolean };
  readonly pinnedRef: { current: boolean };
  readonly setHoverOpen: (open: boolean) => void;
  readonly setSideHoverPoint: (pt: { readonly x: number; readonly y: number } | null) => void;
  readonly onOpenChangeRef: { current: ((open: boolean) => void) | undefined };
}) {
  const pointerInsideRef = useRef(false);
  const recoveryTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const clearRecoveryTimer = useCallback(() => {
    if (recoveryTimerRef.current !== null) {
      clearTimeout(recoveryTimerRef.current);
      recoveryTimerRef.current = null;
    }
  }, []);

  useEffect(() => clearRecoveryTimer, [clearRecoveryTimer]);

  // 按 6072e9be6 恢复（LP-0210）并接入滚动零误触与解锁恢复：窗口失焦或开始滑动时立即收起未固定气泡；
  // 若元素在滚动期间滚入光标下方且用户随后在该元素内部主动移动鼠标 >=2px 解锁抑制（未触发新的 pointerenter），按 300ms 重新计时展示提示。
  useEffect(() => {
    if (!active || openControlled || typeof window === "undefined") return;
    const dismissHoverTooltip = () => {
      clearRecoveryTimer();
      if (pinnedRef.current || !hoverOpenRef.current) return;
      hoverOpenRef.current = false;
      setHoverOpen(false);
      setSideHoverPoint(null);
      onOpenChangeRef.current?.(false);
    };
    const onWindowBlur = () => {
      pointerInsideRef.current = false;
      dismissHoverTooltip();
    };
    window.addEventListener("blur", onWindowBlur);
    const unsubScroll = subscribeScrollHoverSuppression(suppressed => {
      if (suppressed) {
        dismissHoverTooltip();
        return;
      }
      if (pointerInsideRef.current && !pinnedRef.current && !hoverOpenRef.current) {
        clearRecoveryTimer();
        recoveryTimerRef.current = setTimeout(() => {
          recoveryTimerRef.current = null;
          if (!pointerInsideRef.current || pinnedRef.current || hoverOpenRef.current || !canOpenHoverTooltip(pinId)) return;
          hoverOpenRef.current = true;
          setHoverOpen(true);
          onOpenChangeRef.current?.(true);
        }, delayMs);
      }
    });
    return () => {
      window.removeEventListener("blur", onWindowBlur);
      unsubScroll();
      clearRecoveryTimer();
    };
  }, [
    active,
    clearRecoveryTimer,
    delayMs,
    hoverOpen,
    hoverOpenRef,
    onOpenChangeRef,
    openControlled,
    pinId,
    pinned,
    pinnedRef,
    setHoverOpen,
    setSideHoverPoint,
  ]);

  return {
    markPointerInside: (pointerType?: string) => {
      if (pointerType !== "touch") pointerInsideRef.current = true;
    },
    markPointerLeft: () => {
      pointerInsideRef.current = false;
      clearRecoveryTimer();
    },
    clearRecoveryTimer,
  };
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
  dismissOnViewportChange = false,
  interactive = false,
  delay = HOVER_POPUP_DELAY_MS,
  closeDelay,
  side = "top",
  align,
  sideOffset = 6,
  anchorToTrigger = false,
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
  const hoverOpenRef = useRef(Boolean(defaultOpen));
  const [sideHoverPoint, setSideHoverPoint] = useState<{ readonly x: number; readonly y: number } | null>(null);
  const triggerRef = useRef<HTMLElement | null>(null);
  const popupRef = useRef<HTMLDivElement | null>(null);
  const onOpenChangeRef = useRef(onOpenChange);
  onOpenChangeRef.current = onOpenChange;

  const dismissPinnedState = () => {
    pinnedRef.current = false;
    hoverOpenRef.current = false;
    setPinned(false);
    setHoverOpen(false);
    setSideHoverPoint(null);
    onOpenChangeRef.current?.(false);
  };

  // 按 6072e9be6 恢复（LP-0210）：旧位置 assets/harness/ui/tooltip.js:344-349,434；
  // 将 pinOnClick 固定提示接入全局浮层栈，确保在设置页或侧边会话中按 Escape 先收起固定提示、不穿透退出外层页面。
  useOverlayRegistration(
    pinned,
    reason => {
      if (reason === "escape" || reason === "outside") {
        dismissPinnedState();
        return true;
      }
      return false;
    },
    {
      kind: "popover",
      containsNode: node => Boolean(popupRef.current?.contains(node) || triggerRef.current?.contains(node)),
    },
  );

  useEffect(() => {
    hoverOpenRef.current = hoverOpen;
  }, [hoverOpen]);

  usePinnedTooltipLifecycle(pinned, pinId, triggerRef, dismissPinnedState, dismissOnViewportChange);

  useEffect(() => {
    if (!pinned) return;
    return registerPinnedTooltipId(pinId);
  }, [pinId, pinned]);

  const sideVirtualAnchor = useMemo(() => {
    if (anchorToTrigger || !sideHoverPoint || pinned) return undefined;
    const { x, y } = sideHoverPoint;
    return {
      getBoundingClientRect: () => ({
        x,
        y,
        left: x,
        top: y,
        right: x,
        bottom: y,
        width: 0,
        height: 0,
        toJSON: () => ({}),
      }),
    };
  }, [anchorToTrigger, pinned, sideHoverPoint]);

  const assignTooltipTriggerRef = useCallback((node: HTMLElement | null) => {
    triggerRef.current = node;
  }, []);

  const hasContent = content !== null && content !== undefined && content !== "";
  const effectiveOpen = open !== undefined ? open : pinOnClick ? hoverOpen || pinned : hoverOpen;
  const rawElement = isValidElement(children) ? (children as ReactElement<Record<string, unknown>>) : undefined;
  const directChildHasTitleProp = Boolean(rawElement && "title" in rawElement.props);
  const directChildTitle = typeof rawElement?.props?.title === "string" ? rawElement.props.title.trim() : "";

  const effectiveDelay = normalizeTooltipDelay(delay);
  const scrollHoverLifecycle = useTooltipScrollHoverLifecycle({
    active: !disabled && hasContent && triggerMode === "hover",
    openControlled: open !== undefined,
    pinned,
    pinId,
    delayMs: effectiveDelay,
    hoverOpen,
    hoverOpenRef,
    pinnedRef,
    setHoverOpen,
    setSideHoverPoint,
    onOpenChangeRef,
  });

  const nativeTitleHandlers = useTooltipNativeTitleSuppression({
    triggerRef,
    active: !disabled && hasContent && triggerMode === "hover",
    tooltipOpen: Boolean(effectiveOpen),
    directChildHasTitleProp,
    directChildTitle,
  });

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

  const allowPointerInteraction = Boolean(interactive || hoverable || pinned);
  const effectiveCloseDelay = closeDelay ?? (interactive && hoverable ? TOOLTIP_HOVER_BRIDGE_DELAY_MS : 0);
  const resolvedAlign = sideVirtualAnchor ? "center" : (align ?? "center");

  const handleOpenChange: BaseTooltip.Root.Props["onOpenChange"] = nextOpen => {
    scrollHoverLifecycle.clearRecoveryTimer();
    if (pinOnClick && pinnedRef.current && !nextOpen) return;
    if (nextOpen && !pinnedRef.current && !canOpenHoverTooltip(pinId)) return;
    hoverOpenRef.current = nextOpen;
    setHoverOpen(nextOpen);
    if (!nextOpen) setSideHoverPoint(null);
    onOpenChange?.(nextOpen);
  };

  const handleTriggerClick = (event: MouseEvent) => {
    scrollHoverLifecycle.clearRecoveryTimer();
    if (!pinOnClick) return;
    const nextPinned = !pinnedRef.current;
    pinnedRef.current = nextPinned;
    hoverOpenRef.current = nextPinned;
    setSideHoverPoint(null);
    setPinned(nextPinned);
    setHoverOpen(nextPinned);
    onOpenChange?.(nextPinned);
    if (isValidElement(children)) {
      const existingClick = (children as ReactElement<{ onClick?: (e: MouseEvent) => void }>).props.onClick;
      existingClick?.(event);
    }
  };

  const handleTriggerPointerEnter = (event: ReactPointerEvent<HTMLElement>) => {
    scrollHoverLifecycle.markPointerInside(event.pointerType);
    nativeTitleHandlers.onTriggerPointerEnter(event.currentTarget);
    if (anchorToTrigger) {
      setSideHoverPoint(null);
    } else if (!pinnedRef.current) {
      setSideHoverPoint(resolveSideTooltipPoint(event, event.currentTarget));
    }
    const existing = rawElement?.props?.onPointerEnter as ((e: ReactPointerEvent<HTMLElement>) => void) | undefined;
    existing?.(event);
  };
  const handleTriggerPointerMove = (event: ReactPointerEvent<HTMLElement>) => {
    scrollHoverLifecycle.markPointerInside(event.pointerType);
    nativeTitleHandlers.onTriggerPointerMove(event.currentTarget);
    // 300ms 等待期间采用最后悬停点；弹出后保留原位置避免小幅移动引起气泡抖动。
    if (!anchorToTrigger && !pinnedRef.current && !hoverOpenRef.current) {
      const pt = resolveSideTooltipPoint(event, event.currentTarget);
      if (pt) setSideHoverPoint(pt);
    }
    const existing = rawElement?.props?.onPointerMove as ((e: ReactPointerEvent<HTMLElement>) => void) | undefined;
    existing?.(event);
  };
  const handleTriggerPointerLeave = (event: ReactPointerEvent<HTMLElement>) => {
    scrollHoverLifecycle.markPointerLeft();
    nativeTitleHandlers.onTriggerPointerLeave();
    const existing = rawElement?.props?.onPointerLeave as ((e: ReactPointerEvent<HTMLElement>) => void) | undefined;
    existing?.(event);
  };
  const handleTriggerFocus = (event: FocusEvent<HTMLElement>) => {
    scrollHoverLifecycle.clearRecoveryTimer();
    nativeTitleHandlers.onTriggerFocus(event.currentTarget);
    setSideHoverPoint(null);
    const existing = rawElement?.props?.onFocus as ((e: FocusEvent<HTMLElement>) => void) | undefined;
    existing?.(event);
  };
  const handleTriggerBlur = (event: FocusEvent<HTMLElement>) => {
    nativeTitleHandlers.onTriggerBlur();
    const existing = rawElement?.props?.onBlur as ((e: FocusEvent<HTMLElement>) => void) | undefined;
    existing?.(event);
  };

  const triggerElement = rawElement
    ? cloneElement(rawElement, {
        onPointerEnter: handleTriggerPointerEnter,
        onPointerMove: handleTriggerPointerMove,
        onPointerLeave: handleTriggerPointerLeave,
        onFocus: handleTriggerFocus,
        onBlur: handleTriggerBlur,
        ...(pinOnClick
          ? {
              onClick: handleTriggerClick,
              "aria-expanded": pinned ? "true" : "false",
              "data-tooltip-pin-trigger": pinId,
            }
          : {}),
      })
    : undefined;

  const pinnedAsDialog = pinned && Boolean(ariaLabel);

  return (
    <BaseTooltip.Root open={effectiveOpen} defaultOpen={undefined} onOpenChange={handleOpenChange} disableHoverablePopup={!allowPointerInteraction}>
      {triggerElement ? (
        <BaseTooltip.Trigger ref={assignTooltipTriggerRef} delay={effectiveDelay} closeDelay={effectiveCloseDelay} render={triggerElement} />
      ) : (
        <BaseTooltip.Trigger
          ref={assignTooltipTriggerRef}
          delay={effectiveDelay}
          closeDelay={effectiveCloseDelay}
          render={
            <span
              tabIndex={0}
              className="inline-flex items-center"
              data-tooltip-pin-trigger={pinOnClick ? pinId : undefined}
              onPointerEnter={handleTriggerPointerEnter}
              onPointerMove={handleTriggerPointerMove}
              onPointerLeave={handleTriggerPointerLeave}
              onFocus={handleTriggerFocus}
              onBlur={handleTriggerBlur}
              onClick={pinOnClick ? handleTriggerClick : undefined}
            />
          }
        >
          {children}
        </BaseTooltip.Trigger>
      )}
      <BaseTooltip.Portal>
        <BaseTooltip.Positioner
          anchor={sideVirtualAnchor}
          side={side}
          align={resolvedAlign}
          sideOffset={sideVirtualAnchor ? 6 : sideOffset}
          collisionPadding={8}
          className={overlayZ.tooltip}
        >
          {/* 按 v0.1.3 基线还原（UIP-0282 / UIP-0288，style.css:1313,4573）：最大宽度 min(310px, calc(100vw - 16px))，普通悬停保持 pointer-events: none。 */}
          <BaseTooltip.Popup
            ref={popupRef}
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
