import { cn } from "@elves/ui";
import { elementScroll, useVirtualizer } from "@tanstack/react-virtual";
import { type CSSProperties, type KeyboardEvent, type ReactNode, type RefObject, useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { useThemeStore } from "../../stores/themeStore";
import {
  canNestedVerticalScrollConsume,
  createScrollAnchorController,
  createWheelScrollLayerTracker,
  type ScrollAnchorController,
  type ScrollAnchorState,
} from "./scrollAnchor";

export interface TranscriptRowItem {
  readonly id: string;
  readonly key?: string;
  readonly estimatedHeight?: number;
}

export interface VirtualizedTranscriptProps<T extends TranscriptRowItem = TranscriptRowItem> {
  /** 会话正文条目列表（按时间先后正序排列） */
  readonly items: readonly T[];
  /** 渲染单条会话正文项 */
  readonly renderItem: (item: T, index: number) => ReactNode;
  /** 动态条目初始高度估算函数，默认优先取 `item.estimatedHeight` 否则 120px */
  readonly estimateSize?: (index: number, item: T) => number;
  /** 视口外预渲染行数，默认 6 */
  readonly overscan?: number;
  /** 当前会话是否正在流式吐字 */
  readonly isStreaming?: boolean;
  /** 当前会话是否正在执行（驱动底部按钮切换为三个 3.5px 流体波浪圆点） */
  readonly isRunning?: boolean;
  /** 会话唯一键；变化时重置滚动锚点、清零底部收缩缓冲并重新贴底 */
  readonly sessionKey?: string | null;
  /** 滚动至顶部附近时触发加载更早历史分页，并在前置插入后自动保持阅读位置稳定 */
  readonly onAtTopLoadOlder?: () => void | Promise<void>;
  /** 是否仍有更早的历史分页可加载 */
  readonly hasOlderItems?: boolean;
  /** 是否正在加载更早历史分页 */
  readonly isLoadingOlder?: boolean;
  /** 触发顶部加载更早历史的距离阈值（px），默认 64 */
  readonly topLoadThresholdPx?: number;
  /** 无消息时的空态内容 */
  readonly emptyState?: ReactNode;
  /** 滚动内容顶部附加区域（如加载更早历史提示） */
  readonly header?: ReactNode;
  /** 滚动内容底部附加区域 */
  readonly footer?: ReactNode;
  /** 外层定位壳类名 */
  readonly className?: string;
  /** 滚动容器类名 */
  readonly scrollContainerClassName?: string;
  /** 虚拟画布内容区类名 */
  readonly contentClassName?: string;
  /** 外部透传获取底层 `ScrollAnchorController` 引用 */
  readonly scrollAnchorRef?: RefObject<ScrollAnchorController | null> | ((controller: ScrollAnchorController | null) => void);
  /** 自动贴底状态变化通知 */
  readonly onAutoFollowChange?: (autoFollow: boolean) => void;
  /**
   * 外部禁止吸收底部收缩缓冲的变更令牌：
   * 如活动分组自动折叠、手动切换 Mermaid 源码/图表时递增此令牌，立即清零 `--messages-shrink-buffer`。
   */
  readonly nonAbsorbingResizeToken?: number | string;
  /** 外部递增信号，表示用户刚发送或编辑提交了消息（立即恢复贴底跟随并清零缓冲） */
  readonly userSendSignal?: number;
  /** 回到底部按钮常规无障碍文案 */
  readonly jumpToBottomLabel?: string;
  /** 回到底部按钮执行中无障碍文案 */
  readonly runningJumpToBottomLabel?: string;
  /** 滚动容器无障碍名称 */
  readonly "aria-label"?: string;
}

const DEFAULT_OVERSCAN = 6;
const DEFAULT_ESTIMATED_ITEM_HEIGHT_PX = 120;
const DEFAULT_TOP_LOAD_THRESHOLD_PX = 64;

function isEditableEventTarget(target: EventTarget | null): boolean {
  if (typeof Element !== "function" || !(target instanceof Element)) return false;
  return Boolean(target.closest("input, textarea, select, [contenteditable]"));
}

function isVerticalScrollbarPointerDown(el: HTMLElement, event: PointerEvent): boolean {
  if (event.target !== el || !(el.scrollHeight > el.clientHeight + 1)) return false;
  if (!(event.offsetY >= 0 && event.offsetY < el.clientHeight)) return false;
  const isRtl = typeof getComputedStyle === "function" && getComputedStyle(el).direction === "rtl";
  return isRtl ? event.offsetX < 0 : event.offsetX >= el.clientWidth;
}

function readRealContentHeight(el: HTMLElement | null, fallbackHeight: number, shrinkBufferPx: number, itemCount: number): number {
  if (itemCount === 0) return 0;
  if (el && el.scrollHeight > 0) {
    return Math.max(0, el.scrollHeight - shrinkBufferPx);
  }
  return fallbackHeight;
}

function applyShrinkBufferCssVar(el: HTMLElement | null, bufferPx: number): void {
  if (!el) return;
  if (bufferPx > 0) {
    el.style.setProperty("--messages-shrink-buffer", `${bufferPx}px`);
  } else {
    el.style.removeProperty("--messages-shrink-buffer");
  }
}

/**
 * 向下跳转箭头（与 `assets/harness/ui/icons.js` 线条规格一致）。
 * 不附加 `.ui-icon` 类名，避免命中旧 `conversation.css` `.scroll-to-bottom[data-state=latest]>.ui-icon` 的 180° 翻转规则导致箭头倒置。
 */
function JumpBottomArrowIcon() {
  return (
    <svg
      viewBox="0 0 24 24"
      width={16}
      height={16}
      fill="none"
      stroke="currentColor"
      strokeWidth={1.8}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      className="shrink-0"
    >
      <path d="M12 5v14m6-6-6 6-6-6" />
    </svg>
  );
}

/**
 * 基于 `@tanstack/react-virtual` 的动态高度会话正文虚拟滚动引擎。
 *
 * 严格集成 `createScrollAnchorController()`：
 * - 用户滚轮/触控/按键/滚动条拖拽上滑瞬间解除跟底；
 * - 悬停在 `<pre>`、`.tool-body`、`.tool-output`、`.turn-plan` 等仍可内滚的子容器时不误解锁外层跟底；
 * - ResponseSpacer `--messages-shrink-buffer` 吸收局部高度回缩并在禁止吸收交互与空态立即清零；
 * - 同行流式吐字位移 `< 1px` 抑制写 `scrollTop`，绝不打断平滑滚轮动画；
 * - 顶部加载更早历史时自动按前置新增高度补偿 `scrollTop`，保持阅读位置纹丝不动；
 * - 底部提供 Elves 同款 1.5px 外边框圆形「回到底部」按钮（执行中显示三个 3.5px 流体波浪圆点，严格遵守 `prefers-reduced-motion`）。
 */
export function VirtualizedTranscript<T extends TranscriptRowItem = TranscriptRowItem>({
  items,
  renderItem,
  estimateSize,
  overscan = DEFAULT_OVERSCAN,
  isStreaming = false,
  isRunning = false,
  sessionKey = null,
  onAtTopLoadOlder,
  hasOlderItems = false,
  isLoadingOlder = false,
  topLoadThresholdPx = DEFAULT_TOP_LOAD_THRESHOLD_PX,
  emptyState,
  header,
  footer,
  className,
  scrollContainerClassName,
  contentClassName,
  scrollAnchorRef,
  onAutoFollowChange,
  nonAbsorbingResizeToken,
  userSendSignal,
  jumpToBottomLabel = "跳转到最新消息",
  runningJumpToBottomLabel = "会话正在执行，跳转到最新消息",
  "aria-label": ariaLabel = "会话消息列表",
}: VirtualizedTranscriptProps<T>) {
  const scrollContainerRef = useRef<HTMLDivElement | null>(null);
  const reducedMotion = useThemeStore(state => state.reducedMotion);

  const [controller] = useState<ScrollAnchorController>(() => createScrollAnchorController({ initialAutoFollow: true }));
  const [anchorState, setAnchorState] = useState<ScrollAnchorState>(() => controller.getState());

  const prevAutoFollowRef = useRef<boolean>(anchorState.autoFollow);
  const prevSessionKeyRef = useRef<string | null>(sessionKey);
  const prevNonAbsorbingTokenRef = useRef<number | string | undefined>(nonAbsorbingResizeToken);
  const prevUserSendSignalRef = useRef<number | undefined>(userSendSignal);
  const prevContentHeightRef = useRef<number>(0);
  const prevContainerWidthRef = useRef<number>(0);
  const prevFirstItemIdRef = useRef<string | null>(items[0]?.id ?? null);
  const prevItemCountRef = useRef<number>(items.length);
  const olderLoadInFlightRef = useRef<boolean>(false);
  const touchPointRef = useRef<{ x: number; y: number } | null>(null);

  // 将底层状态机引用暴露给调用方（兼容 callback ref 与 RefObject）
  useEffect(() => {
    if (!scrollAnchorRef) return;
    if (typeof scrollAnchorRef === "function") {
      scrollAnchorRef(controller);
      return () => {
        scrollAnchorRef(null);
      };
    }
    scrollAnchorRef.current = controller;
    return () => {
      scrollAnchorRef.current = null;
    };
  }, [controller, scrollAnchorRef]);

  // 订阅纯状态机变更，仅同步渲染相关的状态快照并按需回调 onAutoFollowChange
  useEffect(() => {
    const unsubscribe = controller.subscribe(nextState => {
      applyShrinkBufferCssVar(scrollContainerRef.current, nextState.shrinkBufferPx);
      setAnchorState(prev =>
        prev.autoFollow === nextState.autoFollow && prev.showJumpToBottom === nextState.showJumpToBottom && prev.shrinkBufferPx === nextState.shrinkBufferPx
          ? prev
          : nextState,
      );
      if (prevAutoFollowRef.current !== nextState.autoFollow) {
        prevAutoFollowRef.current = nextState.autoFollow;
        onAutoFollowChange?.(nextState.autoFollow);
      }
    });
    return unsubscribe;
  }, [controller, onAutoFollowChange]);

  const estimateItemSize = useCallback(
    (index: number) => {
      const item = items[index];
      if (!item) return DEFAULT_ESTIMATED_ITEM_HEIGHT_PX;
      if (estimateSize) {
        const estimated = estimateSize(index, item);
        if (Number.isFinite(estimated) && estimated > 0) return estimated;
      }
      if (typeof item.estimatedHeight === "number" && Number.isFinite(item.estimatedHeight) && item.estimatedHeight > 0) {
        return item.estimatedHeight;
      }
      return DEFAULT_ESTIMATED_ITEM_HEIGHT_PX;
    },
    [estimateSize, items],
  );

  const getItemKey = useCallback(
    (index: number) => {
      const item = items[index];
      return item?.key ?? item?.id ?? index;
    },
    [items],
  );

  // 动态行高测量引发的 scrollAdjustments 必须包裹程序滚动抑制窗口，防止被 onScroll 误判为用户上滑而破坏 autoFollow 滚底锁
  const handleVirtualizerScrollTo = useCallback<typeof elementScroll>(
    (offset, options, instance) => {
      const el = scrollContainerRef.current;
      controller.markProgrammaticScroll();
      elementScroll(offset, options, instance);
      if (el) {
        controller.syncScrollTop(el.scrollTop);
      }
    },
    [controller],
  );

  const virtualizer = useVirtualizer({
    count: items.length,
    getScrollElement: () => scrollContainerRef.current,
    estimateSize: estimateItemSize,
    getItemKey,
    scrollToFn: handleVirtualizerScrollTo,
    overscan,
  });

  const virtualItems = virtualizer.getVirtualItems();
  const totalSize = virtualizer.getTotalSize();

  /** 受控程序贴底：仅当目标位移 >= 1px 时武装程序抑制窗口并写入 scrollTop */
  const pinContainerToBottom = useCallback(
    (el: HTMLElement | null, { force = false }: { readonly force?: boolean } = {}) => {
      if (!el) return;
      const targetScrollTop = Math.max(0, el.scrollHeight - el.clientHeight);
      if (!force && !controller.shouldWriteScrollTop(el.scrollTop, targetScrollTop)) {
        return;
      }
      if (controller.shouldWriteScrollTop(el.scrollTop, targetScrollTop)) {
        controller.markProgrammaticScroll();
        el.scrollTop = targetScrollTop;
        controller.syncScrollTop(el.scrollTop);
      }
    },
    [controller],
  );

  // 会话切换时立即重置滚动锚点并清零收缩缓冲（docs/product-standards/core/product-behavior.md 第 66 行）
  useLayoutEffect(() => {
    if (prevSessionKeyRef.current === sessionKey) return;
    prevSessionKeyRef.current = sessionKey;
    olderLoadInFlightRef.current = false;
    const el = scrollContainerRef.current;
    controller.reset({ autoFollow: true });
    applyShrinkBufferCssVar(el, 0);
    prevContentHeightRef.current = readRealContentHeight(el, totalSize, 0, items.length);
    prevFirstItemIdRef.current = items[0]?.id ?? null;
    prevItemCountRef.current = items.length;
    if (el && items.length > 0) {
      pinContainerToBottom(el, { force: true });
    }
  }, [controller, items, pinContainerToBottom, sessionKey, totalSize]);

  // 外部通知用户发送新消息：立即恢复贴底自动跟随、清零缓冲并滚动到底部
  useLayoutEffect(() => {
    if (userSendSignal === undefined || prevUserSendSignalRef.current === userSendSignal) return;
    prevUserSendSignalRef.current = userSendSignal;
    controller.onUserSendMessage();
    const el = scrollContainerRef.current;
    applyShrinkBufferCssVar(el, 0);
    pinContainerToBottom(el, { force: true });
  }, [controller, pinContainerToBottom, userSendSignal]);

  // 前置历史分页锚点补偿 + 内容高度变化 ResponseSpacer 结算 + 流式自动贴底
  useLayoutEffect(() => {
    const el = scrollContainerRef.current;
    const prevFirstId = prevFirstItemIdRef.current;
    const currFirstId = items[0]?.id ?? null;
    const prevContentHeight = prevContentHeightRef.current;
    const prevCount = prevItemCountRef.current;
    const nonAbsorbingChanged = prevNonAbsorbingTokenRef.current !== nonAbsorbingResizeToken;
    const currentRealHeight = readRealContentHeight(el, totalSize, controller.getState().shrinkBufferPx, items.length);

    prevFirstItemIdRef.current = currFirstId;
    prevItemCountRef.current = items.length;
    prevNonAbsorbingTokenRef.current = nonAbsorbingResizeToken;
    prevContentHeightRef.current = currentRealHeight;

    if (!el) return;

    // 1. 检测是否在头部前置插入了更早历史消息：在非贴底跟随态下补偿 scrollTop 保持阅读锚点稳定
    if (prevFirstId && currFirstId && prevFirstId !== currFirstId && items.length > prevCount) {
      const shiftedIndex = items.findIndex(item => item.id === prevFirstId);
      if (shiftedIndex > 0 && !controller.getState().autoFollow) {
        let addedHeight = currentRealHeight - prevContentHeight;
        if (!(addedHeight > 0)) {
          addedHeight = 0;
          for (let i = 0; i < shiftedIndex; i++) {
            addedHeight += estimateItemSize(i);
          }
        }
        if (addedHeight >= 1) {
          const targetTop = el.scrollTop + addedHeight;
          if (controller.shouldWriteScrollTop(el.scrollTop, targetTop)) {
            controller.markProgrammaticScroll();
            el.scrollTop = targetTop;
            controller.syncScrollTop(el.scrollTop);
          }
        }
        return;
      }
    }

    // 2. ResponseSpacer 收缩缓冲结算（与 onScroll 统一使用 el.scrollHeight 坐标系，空态与禁止吸收场景立即清零）
    const allowAbsorb = items.length > 0 && !nonAbsorbingChanged;
    const resizeResult = controller.onContentResize({
      beforeContentHeight: prevContentHeight,
      afterContentHeight: currentRealHeight,
      clientHeight: el.clientHeight,
      allowAbsorb,
    });

    if (resizeResult.bufferChanged) {
      applyShrinkBufferCssVar(el, resizeResult.shrinkBufferPx);
    }

    // 3. 贴底自动跟随时按需同步到底部（位移 < 1px 不写入 scrollTop，防止打断平滑滚轮动画）
    if (resizeResult.shouldPinToBottom && (isStreaming || currentRealHeight !== prevContentHeight || resizeResult.bufferChanged)) {
      pinContainerToBottom(el);
    }
  }, [controller, estimateItemSize, isStreaming, items, nonAbsorbingResizeToken, pinContainerToBottom, totalSize]);

  // 监听滚动容器尺寸变化：宽度变化立即清零收缩缓冲（调宽/展开右侧面板不吸收），视口高度变化时同步贴底
  useEffect(() => {
    const el = scrollContainerRef.current;
    if (!el || typeof ResizeObserver !== "function") return;
    prevContainerWidthRef.current = el.clientWidth;

    const observer = new ResizeObserver(() => {
      const width = el.clientWidth;
      const clientHeight = el.clientHeight;
      const widthChanged = prevContainerWidthRef.current > 0 && Math.abs(width - prevContainerWidthRef.current) >= 1;
      const realHeight = readRealContentHeight(el, prevContentHeightRef.current, controller.getState().shrinkBufferPx, prevItemCountRef.current);
      prevContentHeightRef.current = realHeight;
      if (width > 0) {
        prevContainerWidthRef.current = width;
      }
      if (widthChanged) {
        const res = controller.onContentResize({
          beforeContentHeight: realHeight,
          afterContentHeight: realHeight,
          clientHeight,
          allowAbsorb: false,
        });
        applyShrinkBufferCssVar(el, res.shrinkBufferPx);
      } else if (clientHeight > 0 && realHeight <= clientHeight) {
        const res = controller.onContentResize({
          beforeContentHeight: realHeight,
          afterContentHeight: realHeight,
          clientHeight,
          allowAbsorb: true,
        });
        if (res.bufferChanged) {
          applyShrinkBufferCssVar(el, res.shrinkBufferPx);
        }
      }
      if (controller.getState().autoFollow) {
        pinContainerToBottom(el);
      }
    });

    observer.observe(el);
    return () => observer.disconnect();
  }, [controller, pinContainerToBottom]);

  // 触发顶部加载更早历史分页
  const maybeTriggerTopLoadOlder = useCallback(
    (scrollEl: HTMLElement, isProgrammatic: boolean, scrollingUp: boolean) => {
      if (
        isProgrammatic ||
        !onAtTopLoadOlder ||
        !hasOlderItems ||
        isLoadingOlder ||
        olderLoadInFlightRef.current ||
        items.length === 0 ||
        scrollEl.scrollHeight <= scrollEl.clientHeight + 1
      ) {
        return;
      }
      if (scrollEl.scrollTop <= topLoadThresholdPx && (scrollingUp || !controller.getState().autoFollow)) {
        olderLoadInFlightRef.current = true;
        Promise.resolve(onAtTopLoadOlder()).finally(() => {
          olderLoadInFlightRef.current = false;
        });
      }
    },
    [controller, hasOlderItems, isLoadingOlder, items.length, onAtTopLoadOlder, topLoadThresholdPx],
  );

  // 原生滚轮、触控、滚动条拖拽与滚动事件绑定（passive 零阻塞，严格识别内部可滚子容器）
  useEffect(() => {
    const el = scrollContainerRef.current;
    if (!el) return;

    const wheelLayerTracker = createWheelScrollLayerTracker();

    const handleWheel = (event: WheelEvent) => {
      if (event.defaultPrevented || event.ctrlKey || event.metaKey) return;
      if (!Number.isFinite(event.deltaY) || event.deltaY === 0 || Math.abs(event.deltaX) > Math.abs(event.deltaY)) {
        return;
      }
      if (el.scrollHeight <= el.clientHeight + 1) return;
      // 用户要求（task-plan-scroll.js:10 & conversation-pane.js:1766）：
      // 悬停在代码块 <pre>、.tool-body、任务清单等仍可内部滚动的子容器时由内层消费滚轮不误解锁外层跟底，
      // 且同一轮连续滚动（<= 250ms 间隔）不因清单经过鼠标而中途换层。
      const nestedCanConsume = canNestedVerticalScrollConsume(event.target, el, event.deltaY);
      if (wheelLayerTracker.resolveLayer(nestedCanConsume) === "nested") return;
      controller.onUserScrollIntent(event.deltaY < 0 ? "up" : "down");
    };

    const handleTouchStart = (event: TouchEvent) => {
      const touch = event.touches.length === 1 ? event.touches[0] : null;
      touchPointRef.current = touch ? { x: touch.clientX, y: touch.clientY } : null;
    };

    const handleTouchMove = (event: TouchEvent) => {
      if (event.defaultPrevented || event.touches.length !== 1 || !touchPointRef.current) return;
      const touch = event.touches[0];
      if (!touch) return;
      const dx = touch.clientX - touchPointRef.current.x;
      const dy = touch.clientY - touchPointRef.current.y;
      if (Math.abs(dx) < 2 && Math.abs(dy) < 2) return;
      touchPointRef.current = { x: touch.clientX, y: touch.clientY };
      if (Math.abs(dx) > Math.abs(dy)) return;
      const scrollDelta = -dy;
      if (el.scrollHeight <= el.clientHeight + 1) return;
      if (canNestedVerticalScrollConsume(event.target, el, scrollDelta)) return;
      controller.onUserScrollIntent(scrollDelta < 0 ? "up" : "down");
    };

    const clearTouch = () => {
      touchPointRef.current = null;
    };

    const handlePointerDown = (event: PointerEvent) => {
      // 点击或拖拽滚动条时仅解除程序滚动抑制，交由紧随其后的真实 scroll 方向判定上滑解除或下滑贴底，不再无条件强制按上滑解锁
      if (isVerticalScrollbarPointerDown(el, event)) {
        controller.clearProgrammaticScroll();
      }
    };

    const handleScroll = () => {
      const result = controller.onScroll({
        scrollTop: el.scrollTop,
        scrollHeight: el.scrollHeight,
        clientHeight: el.clientHeight,
      });
      if (result.trimmedBufferPx > 0) {
        applyShrinkBufferCssVar(el, result.state.shrinkBufferPx);
      }
      maybeTriggerTopLoadOlder(el, result.isProgrammatic, result.scrollingUp);
    };

    el.addEventListener("wheel", handleWheel, { passive: true });
    el.addEventListener("touchstart", handleTouchStart, { passive: true });
    el.addEventListener("touchmove", handleTouchMove, { passive: true });
    el.addEventListener("touchend", clearTouch, { passive: true });
    el.addEventListener("touchcancel", clearTouch, { passive: true });
    el.addEventListener("pointerdown", handlePointerDown, { passive: true });
    el.addEventListener("scroll", handleScroll, { passive: true });

    return () => {
      el.removeEventListener("wheel", handleWheel);
      el.removeEventListener("touchstart", handleTouchStart);
      el.removeEventListener("touchmove", handleTouchMove);
      el.removeEventListener("touchend", clearTouch);
      el.removeEventListener("touchcancel", clearTouch);
      el.removeEventListener("pointerdown", handlePointerDown);
      el.removeEventListener("scroll", handleScroll);
    };
  }, [controller, maybeTriggerTopLoadOlder]);

  // 键盘方向键/翻页键意图识别（尊重内部可滚动容器与表单输入框）
  const handleKeyDown = useCallback(
    (event: KeyboardEvent<HTMLDivElement>) => {
      const el = scrollContainerRef.current;
      if (!el || event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey) return;
      if (isEditableEventTarget(event.target)) return;
      if (el.scrollHeight <= el.clientHeight + 1) return;

      const isUpKey = event.key === "ArrowUp" || event.key === "PageUp" || event.key === "Home" || (event.key === " " && event.shiftKey);
      const isDownKey = event.key === "ArrowDown" || event.key === "PageDown" || event.key === "End" || (event.key === " " && !event.shiftKey);
      if (!isUpKey && !isDownKey) return;

      const deltaY = isUpKey ? -1 : 1;
      if (canNestedVerticalScrollConsume(event.target, el, deltaY)) return;
      controller.onUserScrollIntent(isUpKey ? "up" : "down");
    },
    [controller],
  );

  const handleJumpToBottomClick = useCallback(() => {
    controller.jumpToBottom();
    const el = scrollContainerRef.current;
    applyShrinkBufferCssVar(el, 0);
    pinContainerToBottom(el, { force: true });
  }, [controller, pinContainerToBottom]);

  // 直接消费容器上的 CSS 变量 --messages-shrink-buffer，与 applyShrinkBufferCssVar 同帧生效，消除 1 帧渲染脱节
  const spacerStyle: CSSProperties = {
    height: "var(--messages-shrink-buffer, 0px)",
  };

  const showButton = anchorState.showJumpToBottom && items.length > 0;
  const buttonLabel = isRunning ? runningJumpToBottomLabel : jumpToBottomLabel;
  const buttonTitle = isRunning ? "会话正在执行，回到最新消息" : "回到最新消息";

  return (
    <div
      data-engine="virtual-transcript"
      data-auto-follow={anchorState.autoFollow ? "true" : "false"}
      data-streaming={isStreaming ? "true" : "false"}
      className={cn("messages-shell relative flex min-h-0 min-w-0 flex-1 flex-col", className)}
    >
      <div
        ref={scrollContainerRef}
        role="log"
        aria-label={ariaLabel}
        aria-live="off"
        tabIndex={0}
        onKeyDown={handleKeyDown}
        className={cn(
          "relative min-h-0 flex-1 overflow-x-hidden overflow-y-auto [overflow-anchor:none] [scrollbar-width:thin] outline-none",
          scrollContainerClassName,
        )}
      >
        {header}

        {items.length === 0 ? (
          (emptyState ?? null)
        ) : (
          <div
            data-role="virtual-transcript-list"
            className={cn("messages-virtual-list relative w-full", contentClassName)}
            style={{ height: `${totalSize}px` }}
          >
            {virtualItems.map(virtualRow => {
              const item = items[virtualRow.index];
              if (!item) return null;
              return (
                <div
                  key={virtualRow.key}
                  data-index={virtualRow.index}
                  data-row-id={item.id}
                  ref={virtualizer.measureElement}
                  className="message-turn-item absolute top-0 left-0 w-full"
                  style={{ transform: `translateY(${virtualRow.start}px)` }}
                >
                  {renderItem(item, virtualRow.index)}
                </div>
              );
            })}
          </div>
        )}

        {footer}

        {/* ResponseSpacer 底部收缩缓冲占位（与容器 --messages-shrink-buffer 同步，消除局部回缩引起的整页跳动） */}
        <div data-role="response-spacer" aria-hidden="true" className="pointer-events-none w-full shrink-0" style={spacerStyle} />
      </div>

      {/* 用户要求（docs/product-standards/core/product-behavior.md 第 84-87 行 & conversation.css:478,480）：
          消息区底部圆形跳转按钮对齐消息列/输入框内容中轴、外边框统一 1.5px；执行中显示三个 3.5px 流体波浪圆点（柔和前景色），
          其余状态显示向下箭头，严格遵守 prefers-reduced-motion 降级静止，显现阈值 > 100px 且与 autoFollow 解耦。 */}
      {showButton ? (
        <button
          type="button"
          data-role="scroll-to-bottom"
          data-state={isRunning ? "working" : "latest"}
          data-reduced-motion={reducedMotion ? "true" : "false"}
          aria-label={buttonLabel}
          title={buttonTitle}
          onClick={handleJumpToBottomClick}
          className={cn(
            "scroll-to-bottom elves-focus-ring absolute bottom-3 left-1/2 z-[2] grid h-[var(--control-icon-size,32px)] w-[var(--control-icon-size,32px)] cursor-pointer select-none [-webkit-user-select:none] place-items-center rounded-full border-[1.5px] border-line bg-bg p-0 text-muted shadow-[0_2px_8px_rgba(0,0,0,0.13)] [transform:translateX(-50%)] max-sm:bottom-2.5",
          )}
        >
          {isRunning ? (
            <span
              aria-hidden="true"
              className={cn("scroll-working-dots inline-flex items-center gap-[3.5px] text-fg-secondary", reducedMotion && "[&>span]:!animate-none")}
            >
              <span className="h-[3.5px] w-[3.5px] rounded-full bg-current motion-reduce:!animate-none" />
              <span className="h-[3.5px] w-[3.5px] rounded-full bg-current motion-reduce:!animate-none" />
              <span className="h-[3.5px] w-[3.5px] rounded-full bg-current motion-reduce:!animate-none" />
            </span>
          ) : (
            <JumpBottomArrowIcon />
          )}
        </button>
      ) : null}
    </div>
  );
}
