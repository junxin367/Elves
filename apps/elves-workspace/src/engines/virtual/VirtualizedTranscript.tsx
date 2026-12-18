import { cn } from "@elves/ui";
import { defaultRangeExtractor, elementScroll, useVirtualizer } from "@tanstack/react-virtual";
import {
  type CSSProperties,
  type KeyboardEvent,
  type ReactNode,
  type RefObject,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { LAYOUT_MOTION_FREEZE_CLASS, LAYOUT_MOTION_FROZEN_ATTR, LAYOUT_MOTION_VISIBLE_CLASS, isElementOffscreenFrozen } from "../panel/offscreenFreeze";
import { useThemeStore } from "../../stores/themeStore";
import {
  BOTTOM_SNAP_THRESHOLD_PX,
  canNestedVerticalScrollConsume,
  createScrollAnchorController,
  createWheelScrollLayerTracker,
  type ScrollAnchorController,
  type ScrollAnchorState,
} from "./scrollAnchor";
import { createTranscriptAnchorExecutor, readRealContentHeight, type TranscriptAnchorExecutor } from "./transcriptAnchorExecutor";

export interface TranscriptRowItem {
  readonly id: string;
  readonly key?: string;
  readonly estimatedHeight?: number;
}

/**
 * 按会话隔离保存的正文阅读位置快照（UIP-0273、UIP-0124、UIP-0125）：
 * - 切出会话时记录离底 scrollTop、autoFollow 以及仅属于该会话自身的条目实测高度；
 * - 切回同一会话时首帧精确恢复原阅读位置与「回到底部」按钮状态，绝不跨会话串用测量缓存。
 */
export interface TranscriptScrollSnapshot {
  readonly scrollTop: number;
  readonly autoFollow: boolean;
  readonly itemSizes?: ReadonlyMap<string, number>;
}

export interface TranscriptScrollSnapshotStore {
  readonly get: (key: string) => TranscriptScrollSnapshot | null;
  readonly set: (key: string, snapshot: TranscriptScrollSnapshot) => void;
  readonly delete: (key: string) => void;
  readonly clear: () => void;
}

const MAX_INTERNAL_SAVED_SCROLL_SNAPSHOTS = 64;

/** 归一化 sessionKey（去除末尾 :bindingEpoch 并跳过 $new 新建页），用于按面板+会话持久恢复阅读位置（UIP-0273）。 */
export function normalizeTranscriptScrollSnapshotKey(sessionKey: string | null | undefined): string | null {
  if (!sessionKey) return null;
  const trimmed = sessionKey.trim();
  if (!trimmed) return null;
  const parts = trimmed.split(":");
  const withoutEpoch = parts.length >= 3 && /^\d+$/.test(parts[parts.length - 1] ?? "") ? parts.slice(0, -1).join(":") : trimmed;
  if (withoutEpoch.endsWith(":$new") || withoutEpoch === "$new") return null;
  return withoutEpoch;
}

/** 创建按会话隔离、带 LRU 容量上限的阅读位置快照存储（默认全局单实例，单测亦可按需传入独立实例）。 */
export function createTranscriptScrollSnapshotStore(maxEntries: number = MAX_INTERNAL_SAVED_SCROLL_SNAPSHOTS): TranscriptScrollSnapshotStore {
  const map = new Map<string, TranscriptScrollSnapshot>();
  return {
    get(key: string): TranscriptScrollSnapshot | null {
      return map.get(key) ?? null;
    },
    set(key: string, snapshot: TranscriptScrollSnapshot): void {
      if (map.has(key)) map.delete(key);
      map.set(key, snapshot);
      while (map.size > maxEntries) {
        const oldest = map.keys().next().value;
        if (oldest === undefined) break;
        map.delete(oldest);
      }
    },
    delete(key: string): void {
      map.delete(key);
    },
    clear(): void {
      map.clear();
    },
  };
}

const DEFAULT_TRANSCRIPT_SCROLL_SNAPSHOT_STORE = createTranscriptScrollSnapshotStore();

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
  /** 会话唯一键；变化时隔离虚拟列表缓存并按快照恢复阅读位置或贴底 */
  readonly sessionKey?: string | null;
  /** 切回同一会话时要恢复的阅读位置快照（按会话隔离） */
  readonly initialScrollSnapshot?: TranscriptScrollSnapshot | null;
  /** 可选外部阅读位置快照存储（未传时使用按 sessionKey 隔离的默认 LRU 存储） */
  readonly scrollSnapshotStore?: TranscriptScrollSnapshotStore;
  /** 当前会话滚动位置或卸载快照变化通知（用于外部按会话持久化阅读位置） */
  readonly onScrollSnapshotChange?: (sessionKey: string, snapshot: TranscriptScrollSnapshot) => void;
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

function applyShrinkBufferCssVar(el: HTMLElement | null, bufferPx: number): void {
  if (!el) return;
  if (bufferPx > 0) {
    el.style.setProperty("--messages-shrink-buffer", `${bufferPx}px`);
  } else {
    el.style.removeProperty("--messages-shrink-buffer");
  }
}

/**
 * 为会话条目生成按 sessionKey 隔离且会话内无碰撞的稳定行键（UIP-0124、UIP-0125）：
 * 防止不同会话（如多条 Antigravity 本地会话复用 agy-local-msg-N）共享 itemSizeCache 或复用 React 节点造成坐标错乱与重影叠画。
 */
function buildScopedTranscriptItemKeys<T extends TranscriptRowItem>(items: readonly T[], sessionKey: string | null): readonly string[] {
  const prefix = sessionKey ? `${sessionKey}\u0000` : "";
  const seen = new Map<string, number>();
  return items.map((item, index) => {
    const rawKey = String(item?.key ?? item?.id ?? index);
    const count = seen.get(rawKey) ?? 0;
    seen.set(rawKey, count + 1);
    return count === 0 ? `${prefix}${rawKey}` : `${prefix}${rawKey}#${count}`;
  });
}

function captureTranscriptScrollSnapshot<T extends TranscriptRowItem>(
  el: HTMLElement,
  controller: ScrollAnchorController,
  items: readonly T[],
  scopedItemKeys: readonly string[],
  virtualizer: {
    readonly itemSizeCache: Map<unknown, number>;
  },
): TranscriptScrollSnapshot {
  const state = controller.getState();
  const realContentHeight = readRealContentHeight(el, state.shrinkBufferPx, items.length);
  const distanceFromBottom = Math.max(0, realContentHeight - el.clientHeight - el.scrollTop);
  // 对齐 v0.1.3 基线 readingPosition（UIP-0273）：离底超过 24px 阈值时一律记录为非跟底并保存真实 scrollTop
  const autoFollow = state.autoFollow && distanceFromBottom <= BOTTOM_SNAP_THRESHOLD_PX;
  const itemSizes = new Map<string, number>();
  for (let i = 0; i < items.length; i += 1) {
    const item = items[i];
    const scopedKey = scopedItemKeys[i];
    if (!item || !scopedKey) continue;
    const measured = virtualizer.itemSizeCache.get(scopedKey);
    if (typeof measured === "number" && Number.isFinite(measured) && measured > 0) {
      itemSizes.set(item.id, measured);
    }
  }
  return {
    scrollTop: Math.max(0, el.scrollTop),
    autoFollow,
    ...(itemSizes.size > 0 ? { itemSizes } : {}),
  };
}

function applyDetachedScrollRestore(el: HTMLElement, controller: ScrollAnchorController, targetScrollTop: number): boolean {
  const maxScrollTop = Math.max(0, el.scrollHeight - el.clientHeight);
  const clampedTarget = Math.max(0, Math.min(maxScrollTop, targetScrollTop));
  controller.markProgrammaticScroll();
  if (controller.shouldWriteScrollTop(el.scrollTop, clampedTarget)) {
    el.scrollTop = clampedTarget;
  }
  controller.syncScrollTop(el.scrollTop);
  controller.onScroll({
    scrollTop: el.scrollTop,
    scrollHeight: el.scrollHeight,
    clientHeight: el.clientHeight,
  });
  return maxScrollTop >= targetScrollTop - 1 && Math.abs(el.scrollTop - targetScrollTop) < 1;
}

/** 绑定原生滚轮/触控/滚动条/滚动事件（从 VirtualizedTranscript 拆出，保持主组件紧凑可读） */
function useTranscriptScrollListeners({
  scrollContainerRef,
  controller,
  anchorExecutor,
  touchPointRef,
  pendingRestoreRef,
  maybeTriggerTopLoadOlder,
  onAfterScroll,
}: {
  readonly scrollContainerRef: RefObject<HTMLDivElement | null>;
  readonly controller: ScrollAnchorController;
  readonly anchorExecutor: TranscriptAnchorExecutor;
  readonly touchPointRef: RefObject<{ x: number; y: number } | null>;
  readonly pendingRestoreRef: RefObject<TranscriptScrollSnapshot | null>;
  readonly maybeTriggerTopLoadOlder: (scrollEl: HTMLElement, isProgrammatic: boolean, scrollingUp: boolean) => void;
  readonly onAfterScroll: (el: HTMLElement) => void;
}): void {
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
      pendingRestoreRef.current = null;
      anchorExecutor.onUserScrollIntent();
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
      pendingRestoreRef.current = null;
      anchorExecutor.onUserScrollIntent();
      controller.onUserScrollIntent(scrollDelta < 0 ? "up" : "down");
    };

    const clearTouch = () => {
      touchPointRef.current = null;
    };

    const handlePointerDown = (event: PointerEvent) => {
      // 点击或拖拽滚动条时仅解除程序滚动抑制，交由紧随其后的真实 scroll 方向判定上滑解除或下滑贴底，不再无条件强制按上滑解锁
      if (isVerticalScrollbarPointerDown(el, event)) {
        pendingRestoreRef.current = null;
        controller.clearProgrammaticScroll();
        anchorExecutor.onUserScrollIntent();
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
      if (!result.isProgrammatic) {
        pendingRestoreRef.current = null;
        anchorExecutor.onUserScrollSettled();
      }
      onAfterScroll(el);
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
  }, [anchorExecutor, controller, maybeTriggerTopLoadOlder, onAfterScroll, pendingRestoreRef, scrollContainerRef, touchPointRef]);
}

/** 创建并配置会话正文虚拟列表实例（A2：关闭 TanStack 滚动补偿，并在阅读态保活锚点行连续区间） */
function useTranscriptVirtualizer<T extends TranscriptRowItem>({
  items,
  sessionKey,
  estimateSize,
  overscan,
  hasInitialDetachedRestore,
  resolvedInitialSnapshot,
  savedItemSizesRef,
  scrollContainerRef,
  runtimeItemsRef,
  controller,
  anchorExecutor,
}: {
  readonly items: readonly T[];
  readonly sessionKey: string | null;
  readonly estimateSize?: (index: number, item: T) => number;
  readonly overscan: number;
  readonly hasInitialDetachedRestore: boolean;
  readonly resolvedInitialSnapshot: TranscriptScrollSnapshot | null;
  readonly savedItemSizesRef: RefObject<ReadonlyMap<string, number> | null>;
  readonly scrollContainerRef: RefObject<HTMLDivElement | null>;
  readonly runtimeItemsRef: RefObject<readonly T[]>;
  readonly controller: ScrollAnchorController;
  readonly anchorExecutor: TranscriptAnchorExecutor;
}) {
  const scopedItemKeys = useMemo(() => buildScopedTranscriptItemKeys(items, sessionKey), [items, sessionKey]);

  const estimateItemSize = useCallback(
    (index: number) => {
      const item = items[index];
      if (!item) return DEFAULT_ESTIMATED_ITEM_HEIGHT_PX;
      const savedSize = savedItemSizesRef.current?.get(item.id);
      if (typeof savedSize === "number" && Number.isFinite(savedSize) && savedSize > 0) {
        return savedSize;
      }
      if (estimateSize) {
        const estimated = estimateSize(index, item);
        if (Number.isFinite(estimated) && estimated > 0) return estimated;
      }
      if (typeof item.estimatedHeight === "number" && Number.isFinite(item.estimatedHeight) && item.estimatedHeight > 0) {
        return item.estimatedHeight;
      }
      return DEFAULT_ESTIMATED_ITEM_HEIGHT_PX;
    },
    [estimateSize, items, savedItemSizesRef],
  );

  const getItemKey = useCallback((index: number) => scopedItemKeys[index] ?? index, [scopedItemKeys]);

  // W3：显式滚动命令经自定义 scrollToFn 包裹程序滚动抑制窗口，防止被 onScroll 误判为用户上滑
  const handleVirtualizerScrollTo = useCallback<typeof elementScroll>(
    (offset, options, instance) => {
      const el = scrollContainerRef.current;
      controller.markProgrammaticScroll();
      elementScroll(offset, options, instance);
      if (el) {
        controller.syncScrollTop(el.scrollTop);
      }
    },
    [controller, scrollContainerRef],
  );

  // 阅读态下扩展连续区间保活当前阅读锚点行，确保前插历史时浏览器排版后的同帧 ResizeObserver 能直接对齐原锚点行
  const rangeExtractor = useCallback(
    (range: Parameters<typeof defaultRangeExtractor>[0]) => {
      const base = defaultRangeExtractor(range);
      if (base.length === 0 || controller.getState().autoFollow) return base;
      const anchor = anchorExecutor.getReadingAnchor();
      if (!anchor) return base;
      const anchorIdx = runtimeItemsRef.current.findIndex(item => item.id === anchor.rowId);
      if (anchorIdx < 0) return base;
      const first = base[0]!;
      const last = base[base.length - 1]!;
      if (anchorIdx >= first && anchorIdx <= last) return base;
      const nextStart = Math.min(first, anchorIdx);
      const nextEnd = Math.max(last, anchorIdx);
      if (nextEnd - nextStart > 120) return base;
      const extended: number[] = [];
      for (let i = nextStart; i <= nextEnd; i += 1) {
        extended.push(i);
      }
      return extended;
    },
    [anchorExecutor, controller, runtimeItemsRef],
  );

  const virtualizer = useVirtualizer({
    count: items.length,
    getScrollElement: () => scrollContainerRef.current,
    estimateSize: estimateItemSize,
    getItemKey,
    rangeExtractor,
    initialOffset: hasInitialDetachedRestore ? Math.max(0, resolvedInitialSnapshot?.scrollTop ?? 0) : 0,
    scrollToFn: handleVirtualizerScrollTo,
    // 用户要求（OPT-025 / 2026-12-18 补充 Bug 3）：
    // 离屏冻结项启用 content-visibility: hidden 时沿用冻结前实测尺寸，严禁回写 0px 引发 totalSize 与 scrollTop 塌缩闪烁。
    measureElement: (element, entry, instance) => {
      const indexAttr = element.getAttribute("data-index");
      const idx = indexAttr !== null ? Number(indexAttr) : NaN;
      const cachedSize = Number.isInteger(idx) ? instance.measurementsCache[idx]?.size : undefined;
      if (isElementOffscreenFrozen(element) && typeof cachedSize === "number" && cachedSize > 0) {
        return cachedSize;
      }
      const measured =
        entry?.borderBoxSize?.[0]?.blockSize ?? (typeof element.getBoundingClientRect === "function" ? element.getBoundingClientRect().height : 0);
      if (measured <= 0 && typeof cachedSize === "number" && cachedSize > 0) {
        return cachedSize;
      }
      return measured;
    },
    overscan,
  });

  // A2：关闭 TanStack 内置的尺寸变化滚动补偿，全部排版相关 scrollTop 修正统一由锚定执行器（W1/W2）接管
  virtualizer.shouldAdjustScrollPositionOnItemSizeChange = () => false;

  const handleMeasureVirtualRow = useCallback(
    (node: HTMLDivElement | null) => {
      if (!node) return;
      const listEl = node.parentElement;
      // 过渡冻结期间若虚拟列表新挂载行进入视口，立即标记 .layout-motion-visible 避免瞬隐闪白（解冻时由 offscreenFreeze 统一清除）。
      if (listEl?.classList.contains(LAYOUT_MOTION_FREEZE_CLASS) && node.getAttribute(LAYOUT_MOTION_FROZEN_ATTR) !== "true") {
        node.classList.add(LAYOUT_MOTION_VISIBLE_CLASS);
      }
      virtualizer.measureElement(node);
      anchorExecutor.observeRow(node);
      return () => {
        anchorExecutor.unobserveRow(node);
      };
    },
    [anchorExecutor, virtualizer],
  );

  return { scopedItemKeys, virtualizer, handleMeasureVirtualRow };
}

/** 键盘方向键/翻页键意图识别（尊重内部可滚动容器与表单输入框） */
function createTranscriptKeyDownHandler(
  scrollContainerRef: RefObject<HTMLDivElement | null>,
  pendingRestoreRef: RefObject<TranscriptScrollSnapshot | null>,
  controller: ScrollAnchorController,
  anchorExecutor: TranscriptAnchorExecutor,
) {
  return (event: KeyboardEvent<HTMLDivElement>) => {
    const el = scrollContainerRef.current;
    if (!el || event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey) return;
    if (isEditableEventTarget(event.target)) return;
    if (el.scrollHeight <= el.clientHeight + 1) return;

    const isUpKey = event.key === "ArrowUp" || event.key === "PageUp" || event.key === "Home" || (event.key === " " && event.shiftKey);
    const isDownKey = event.key === "ArrowDown" || event.key === "PageDown" || event.key === "End" || (event.key === " " && !event.shiftKey);
    if (!isUpKey && !isDownKey) return;

    const deltaY = isUpKey ? -1 : 1;
    if (canNestedVerticalScrollConsume(event.target, el, deltaY)) return;
    pendingRestoreRef.current = null;
    anchorExecutor.onUserScrollIntent();
    controller.onUserScrollIntent(isUpKey ? "up" : "down");
  };
}

function JumpToBottomButton({
  isRunning,
  reducedMotion,
  label,
  title,
  onClick,
}: {
  readonly isRunning: boolean;
  readonly reducedMotion: boolean;
  readonly label: string;
  readonly title: string;
  readonly onClick: () => void;
}) {
  return (
    <button
      type="button"
      data-role="scroll-to-bottom"
      data-state={isRunning ? "working" : "latest"}
      data-reduced-motion={reducedMotion ? "true" : "false"}
      aria-label={label}
      title={title}
      onClick={onClick}
      className={cn(
        // 按 v0.1.3 基线还原（UIP-0273 手机连带）：<=760px 统一收紧底距 10px（原 max-sm 为 640px 断点）
        // 按 v0.1.3 基线还原（UIP-0161）：按下态恢复 opacity: 0.65，配合 button 150ms ease 过渡提供点击反馈（桌面与手机共用）
        "scroll-to-bottom elves-focus-ring absolute bottom-3 left-1/2 z-[2] grid h-[var(--control-icon-size,32px)] w-[var(--control-icon-size,32px)] cursor-pointer select-none [-webkit-user-select:none] place-items-center rounded-full border-[1.5px] border-line bg-bg p-0 text-muted shadow-[0_2px_8px_rgba(0,0,0,0.13)] [transform:translateX(-50%)] active:enabled:opacity-65 max-[760px]:bottom-[10px]",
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
  );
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

/** W3 受控程序贴底：仅用于显式命令（初开、切会话、发送、回到底部）且位移 >= 1px 时写入 scrollTop */
function pinScrollContainerToBottom(el: HTMLElement | null, controller: ScrollAnchorController, { force = false }: { readonly force?: boolean } = {}): void {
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
}

/** 顶部加载更早历史分页触发辅助（保持 VirtualizedTranscriptCore 紧凑 < 300 行） */
function triggerTopLoadOlderIfEligible(
  scrollEl: HTMLElement,
  isProgrammatic: boolean,
  scrollingUp: boolean,
  opts: {
    readonly onAtTopLoadOlder?: () => void | Promise<void>;
    readonly hasOlderItems: boolean;
    readonly isLoadingOlder: boolean;
    readonly olderLoadInFlightRef: { current: boolean };
    readonly itemCount: number;
    readonly topLoadThresholdPx: number;
    readonly controller: ScrollAnchorController;
  },
): void {
  if (
    isProgrammatic ||
    !opts.onAtTopLoadOlder ||
    !opts.hasOlderItems ||
    opts.isLoadingOlder ||
    opts.olderLoadInFlightRef.current ||
    opts.itemCount === 0 ||
    scrollEl.scrollHeight <= scrollEl.clientHeight + 1
  ) {
    return;
  }
  if (scrollEl.scrollTop <= opts.topLoadThresholdPx && (scrollingUp || !opts.controller.getState().autoFollow)) {
    opts.olderLoadInFlightRef.current = true;
    Promise.resolve(opts.onAtTopLoadOlder()).finally(() => {
      opts.olderLoadInFlightRef.current = false;
    });
  }
}

/**
 * 基于 `@tanstack/react-virtual` 的动态高度会话正文虚拟滚动引擎。
 *
 * 严格集成 `createScrollAnchorController()`：
 * - 用户滚轮/触控/按键/滚动条拖拽上滑瞬间解除跟底；
 * - 悬停在 `<pre>`、`.tool-body`、`.tool-output`、`.turn-plan` 等仍可内滚的子容器时不误解锁外层跟底；
 * - ResponseSpacer `--messages-shrink-buffer` 吸收局部高度回缩并在禁止吸收交互与空态立即清零；
 * - 同行流式吐字位移 `< 1px` 抑制写 `scrollTop`，绝不打断平滑滚轮动画；
 * - 顶部加载更早历史时由锚定执行器通过阅读锚点在 ResizeObserver 回调中保持视口位置纹丝不动；
 * - 底部提供 Elves 同款 1.5px 外边框圆形「回到底部」按钮（执行中显示三个 3.5px 流体波浪圆点，严格遵守 `prefers-reduced-motion`）。
 */
function VirtualizedTranscriptCore<T extends TranscriptRowItem = TranscriptRowItem>({
  items,
  renderItem,
  estimateSize,
  overscan = DEFAULT_OVERSCAN,
  isStreaming = false,
  isRunning = false,
  sessionKey = null,
  initialScrollSnapshot = null,
  scrollSnapshotStore = DEFAULT_TRANSCRIPT_SCROLL_SNAPSHOT_STORE,
  onScrollSnapshotChange,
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
  // 按 v0.1.3 基线还原（UIP-0138）：正文滚动容器默认无障碍名称恢复为「会话消息」（桌面与手机共用）
  "aria-label": ariaLabel = "会话消息",
}: VirtualizedTranscriptProps<T>) {
  const scrollContainerRef = useRef<HTMLDivElement | null>(null);
  const listContainerRef = useRef<HTMLDivElement | null>(null);
  const reducedMotion = useThemeStore(state => state.reducedMotion);

  const snapshotStorageKey = normalizeTranscriptScrollSnapshotKey(sessionKey);
  const resolvedInitialSnapshot = initialScrollSnapshot ?? (snapshotStorageKey ? scrollSnapshotStore.get(snapshotStorageKey) : null);
  const hasInitialDetachedRestore = Boolean(resolvedInitialSnapshot && !resolvedInitialSnapshot.autoFollow);
  const [controller] = useState<ScrollAnchorController>(() => createScrollAnchorController({ initialAutoFollow: !hasInitialDetachedRestore }));
  const [anchorState, setAnchorState] = useState<ScrollAnchorState>(() => controller.getState());

  const prevAutoFollowRef = useRef<boolean>(anchorState.autoFollow);
  const prevSessionKeyRef = useRef<string | null>(sessionKey);
  const prevNonAbsorbingTokenRef = useRef<number | string | undefined>(nonAbsorbingResizeToken);
  const prevUserSendSignalRef = useRef<number | undefined>(userSendSignal);
  const olderLoadInFlightRef = useRef<boolean>(false);
  const touchPointRef = useRef<{ x: number; y: number } | null>(null);
  const pendingRestoreRef = useRef<TranscriptScrollSnapshot | null>(hasInitialDetachedRestore ? resolvedInitialSnapshot : null);
  const savedItemSizesRef = useRef<ReadonlyMap<string, number> | null>(resolvedInitialSnapshot?.itemSizes ?? null);
  const didInitialPositionRef = useRef<boolean>(false);
  const onScrollSnapshotChangeRef = useRef(onScrollSnapshotChange);
  onScrollSnapshotChangeRef.current = onScrollSnapshotChange;
  const runtimeItemsRef = useRef<readonly T[]>(items);
  runtimeItemsRef.current = items;
  const runtimeContextRef = useRef({ itemCount: items.length, isStreamingOrRunning: isStreaming || isRunning });
  runtimeContextRef.current = { itemCount: items.length, isStreamingOrRunning: isStreaming || isRunning };

  const [anchorExecutor] = useState<TranscriptAnchorExecutor>(() =>
    createTranscriptAnchorExecutor({
      controller,
      getScrollEl: () => scrollContainerRef.current,
      getListEl: () => listContainerRef.current,
      getRuntimeContext: () => ({
        itemCount: runtimeContextRef.current.itemCount,
        isStreamingOrRunning: runtimeContextRef.current.isStreamingOrRunning,
      }),
      onWidthChanged: () => {
        savedItemSizesRef.current = null;
      },
      onApplyShrinkBuffer: (el, bufferPx) => applyShrinkBufferCssVar(el, bufferPx),
    }),
  );

  // 将推栏运动执行器桥接挂到 controller 上，供推栏协调器通过既有 scrollAnchorRef 同步调用（无自定义事件、无 rAF 循环）
  controller.layoutMotion = anchorExecutor;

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

  // 挂载/更新列表容器时将滚动容器与列表容器接入锚定执行器 ResizeObserver
  useEffect(() => {
    anchorExecutor.attach();
  }, [anchorExecutor, items.length]);

  useEffect(() => {
    return () => {
      anchorExecutor.dispose();
    };
  }, [anchorExecutor]);

  // 订阅纯状态机变更（使用 useLayoutEffect 确保早于下方会话切回恢复钩子注册，防止首帧 restore 触发的 showJumpToBottom 更新被订阅前丢失）
  useLayoutEffect(() => {
    const syncState = (nextState: ScrollAnchorState) => {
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
    };
    const unsubscribe = controller.subscribe(syncState);
    syncState(controller.getState());
    return unsubscribe;
  }, [controller, onAutoFollowChange]);

  const { scopedItemKeys, virtualizer, handleMeasureVirtualRow } = useTranscriptVirtualizer({
    items,
    sessionKey,
    estimateSize,
    overscan,
    hasInitialDetachedRestore,
    resolvedInitialSnapshot,
    savedItemSizesRef,
    scrollContainerRef,
    runtimeItemsRef,
    controller,
    anchorExecutor,
  });

  const virtualItems = virtualizer.getVirtualItems();
  const totalSize = virtualizer.getTotalSize();
  const topSpacerPx = virtualItems[0]?.start ?? 0;
  const bottomSpacerPx = Math.max(0, totalSize - (virtualItems[virtualItems.length - 1]?.end ?? 0));

  const latestSnapshotCtxRef = useRef({ sessionKey, items, scopedItemKeys, virtualizer, scrollSnapshotStore });
  latestSnapshotCtxRef.current = { sessionKey, items, scopedItemKeys, virtualizer, scrollSnapshotStore };

  const persistCurrentSnapshot = useCallback(
    (targetSessionKey: string | null, el: HTMLElement | null) => {
      const storageKey = normalizeTranscriptScrollSnapshotKey(targetSessionKey);
      if (!targetSessionKey || !storageKey || !el || !el.isConnected || el.clientHeight <= 0 || pendingRestoreRef.current) return;
      const ctx = latestSnapshotCtxRef.current;
      if (ctx.items.length === 0) return;
      const snapshot = captureTranscriptScrollSnapshot(el, controller, ctx.items, ctx.scopedItemKeys, ctx.virtualizer);
      ctx.scrollSnapshotStore.set(storageKey, snapshot);
      onScrollSnapshotChangeRef.current?.(targetSessionKey, snapshot);
    },
    [controller],
  );

  const pinContainerToBottom = useCallback(
    (el: HTMLElement | null, opts?: { readonly force?: boolean }) => pinScrollContainerToBottom(el, controller, opts),
    [controller],
  );

  useTranscriptSessionEffects({
    scrollContainerRef,
    sessionKey,
    initialScrollSnapshot,
    scrollSnapshotStore,
    itemsCount: items.length,
    totalSize,
    userSendSignal,
    nonAbsorbingResizeToken,
    controller,
    anchorExecutor,
    virtualizer,
    prevSessionKeyRef,
    prevUserSendSignalRef,
    prevNonAbsorbingTokenRef,
    olderLoadInFlightRef,
    didInitialPositionRef,
    pendingRestoreRef,
    savedItemSizesRef,
    latestSnapshotCtxRef,
    persistCurrentSnapshot,
    pinContainerToBottom,
  });

  const maybeTriggerTopLoadOlder = useCallback(
    (scrollEl: HTMLElement, isProgrammatic: boolean, scrollingUp: boolean) =>
      triggerTopLoadOlderIfEligible(scrollEl, isProgrammatic, scrollingUp, {
        onAtTopLoadOlder,
        hasOlderItems,
        isLoadingOlder,
        olderLoadInFlightRef,
        itemCount: items.length,
        topLoadThresholdPx,
        controller,
      }),
    [controller, hasOlderItems, isLoadingOlder, items.length, onAtTopLoadOlder, topLoadThresholdPx],
  );

  const handleAfterScroll = useCallback(
    (el: HTMLElement) => {
      persistCurrentSnapshot(latestSnapshotCtxRef.current.sessionKey, el);
    },
    [persistCurrentSnapshot],
  );

  useTranscriptScrollListeners({
    scrollContainerRef,
    controller,
    anchorExecutor,
    touchPointRef,
    pendingRestoreRef,
    maybeTriggerTopLoadOlder,
    onAfterScroll: handleAfterScroll,
  });

  const handleKeyDown = useMemo(
    () => createTranscriptKeyDownHandler(scrollContainerRef, pendingRestoreRef, controller, anchorExecutor),
    [anchorExecutor, controller],
  );

  const handleJumpToBottomClick = useCallback(() => {
    pendingRestoreRef.current = null;
    controller.jumpToBottom();
    const el = scrollContainerRef.current;
    applyShrinkBufferCssVar(el, 0);
    pinContainerToBottom(el, { force: true });
    anchorExecutor.syncBaseline();
    persistCurrentSnapshot(sessionKey, el);
  }, [anchorExecutor, controller, persistCurrentSnapshot, pinContainerToBottom, sessionKey]);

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
      // 按 v0.1.3 基线还原（UIP-0136）：.messages-shell 恢复默认 flex-direction: row（桌面与手机共用）
      className={cn("messages-shell relative flex min-h-0 min-w-0 flex-1", className)}
    >
      <div
        ref={scrollContainerRef}
        role="log"
        aria-label={ariaLabel}
        aria-live="off"
        tabIndex={0}
        onKeyDown={handleKeyDown}
        className={cn(
          // 按 v0.1.3 基线还原（UIP-0137）：[role="log"] 恢复 overflow: auto（overflow-x: auto）与默认 position: static（桌面与手机共用）
          "min-h-0 flex-1 overflow-auto [overflow-anchor:none] [scrollbar-width:thin] outline-none",
          scrollContainerClassName,
        )}
      >
        {header}

        {items.length === 0 ? (
          (emptyState ?? null)
        ) : (
          <TranscriptRowsList
            listContainerRef={listContainerRef}
            contentClassName={contentClassName}
            topSpacerPx={topSpacerPx}
            bottomSpacerPx={bottomSpacerPx}
            virtualItems={virtualItems}
            items={items}
            handleMeasureVirtualRow={handleMeasureVirtualRow}
            renderItem={renderItem}
          />
        )}

        {footer}

        {/* ResponseSpacer 底部收缩缓冲占位（与容器 --messages-shrink-buffer 同步，消除局部回缩引起的整页跳动） */}
        <div data-role="response-spacer" aria-hidden="true" className="pointer-events-none w-full shrink-0" style={spacerStyle} />
      </div>

      {/* 用户要求（docs/product-standards/core/product-behavior.md 第 84-87 行 & conversation.css:478,480）：
          消息区底部圆形跳转按钮对齐消息列/输入框内容中轴、外边框统一 1.5px；执行中显示三个 3.5px 流体波浪圆点（柔和前景色），
          其余状态显示向下箭头，严格遵守 prefers-reduced-motion 降级静止，显现阈值 > 100px 且与 autoFollow 解耦。 */}
      {showButton ? (
        <JumpToBottomButton isRunning={isRunning} reducedMotion={reducedMotion} label={buttonLabel} title={buttonTitle} onClick={handleJumpToBottomClick} />
      ) : null}
    </div>
  );
}

/**
 * A1 正常文档流消息行列表：上下两个占位块夹持连续已挂载消息行。
 *
 * 用户要求（UI-021 / OPT-025，详见 docs/architecture/transcript-layout-and-scroll-anchor.md）：
 * 已挂载消息在上下两个占位块之间按正常文档流排列，由浏览器当帧决定上下位置；
 * 列表容器不设固定 height，行上禁止 position:absolute / transform / 纵向外边距，禁止以时间窗口或 rAF 追帧弥补定位。
 * 需同步核对：transcriptAnchorExecutor.ts、panelMotionAnchorOrchestrator.ts、offscreenFreeze.ts、workspace-app.css。
 */
function TranscriptRowsList<T extends TranscriptRowItem>({
  listContainerRef,
  contentClassName,
  topSpacerPx,
  bottomSpacerPx,
  virtualItems,
  items,
  handleMeasureVirtualRow,
  renderItem,
}: {
  readonly listContainerRef: RefObject<HTMLDivElement | null>;
  readonly contentClassName?: string;
  readonly topSpacerPx: number;
  readonly bottomSpacerPx: number;
  readonly virtualItems: ReadonlyArray<{ readonly key: string | number | bigint; readonly index: number }>;
  readonly items: readonly T[];
  readonly handleMeasureVirtualRow: (node: HTMLDivElement | null) => (() => void) | undefined;
  readonly renderItem: (item: T, index: number) => ReactNode;
}) {
  return (
    <div ref={listContainerRef} data-role="virtual-transcript-list" className={cn("messages-virtual-list flex w-full flex-col", contentClassName)}>
      <div
        data-role="transcript-spacer"
        data-edge="top"
        aria-hidden="true"
        className="pointer-events-none w-full shrink-0"
        style={{ height: `${topSpacerPx}px` }}
      />
      {virtualItems.map(virtualRow => {
        const item = items[virtualRow.index];
        if (!item) return null;
        return (
          <div
            key={String(virtualRow.key)}
            data-index={virtualRow.index}
            data-row-id={item.id}
            ref={handleMeasureVirtualRow}
            className="message-turn-item w-full shrink-0"
          >
            {renderItem(item, virtualRow.index)}
          </div>
        );
      })}
      <div
        data-role="transcript-spacer"
        data-edge="bottom"
        aria-hidden="true"
        className="pointer-events-none w-full shrink-0"
        style={{ height: `${bottomSpacerPx}px` }}
      />
    </div>
  );
}

/**
 * 管理会话切换恢复、卸载快照保存、用户发送贴底与非吸收令牌通知（位于 VirtualizedTranscriptCore 之后保持订阅先后顺序，UIP-0124/UIP-0125/UIP-0273）。
 */
function useTranscriptSessionEffects({
  scrollContainerRef,
  sessionKey,
  initialScrollSnapshot,
  scrollSnapshotStore,
  itemsCount,
  totalSize,
  userSendSignal,
  nonAbsorbingResizeToken,
  controller,
  anchorExecutor,
  virtualizer,
  prevSessionKeyRef,
  prevUserSendSignalRef,
  prevNonAbsorbingTokenRef,
  olderLoadInFlightRef,
  didInitialPositionRef,
  pendingRestoreRef,
  savedItemSizesRef,
  latestSnapshotCtxRef,
  persistCurrentSnapshot,
  pinContainerToBottom,
}: {
  readonly scrollContainerRef: RefObject<HTMLDivElement | null>;
  readonly sessionKey: string | null;
  readonly initialScrollSnapshot: TranscriptScrollSnapshot | null;
  readonly scrollSnapshotStore: TranscriptScrollSnapshotStore;
  readonly itemsCount: number;
  readonly totalSize: number;
  readonly userSendSignal: number | undefined;
  readonly nonAbsorbingResizeToken: number | string | undefined;
  readonly controller: ScrollAnchorController;
  readonly anchorExecutor: TranscriptAnchorExecutor;
  readonly virtualizer: { readonly measure: () => void };
  readonly prevSessionKeyRef: { current: string | null };
  readonly prevUserSendSignalRef: { current: number | undefined };
  readonly prevNonAbsorbingTokenRef: { current: number | string | undefined };
  readonly olderLoadInFlightRef: { current: boolean };
  readonly didInitialPositionRef: { current: boolean };
  readonly pendingRestoreRef: { current: TranscriptScrollSnapshot | null };
  readonly savedItemSizesRef: { current: ReadonlyMap<string, number> | null };
  readonly latestSnapshotCtxRef: { readonly current: { readonly sessionKey: string | null } };
  readonly persistCurrentSnapshot: (targetSessionKey: string | null, el: HTMLElement | null) => void;
  readonly pinContainerToBottom: (el: HTMLElement | null, opts?: { readonly force?: boolean }) => void;
}): void {
  // 组件卸载（如 ConversationPane 切 sessionKey 销毁旧虚拟列表）前保存最终阅读位置快照（UIP-0273）
  useLayoutEffect(() => {
    return () => {
      persistCurrentSnapshot(latestSnapshotCtxRef.current.sessionKey, scrollContainerRef.current);
    };
  }, [latestSnapshotCtxRef, persistCurrentSnapshot, scrollContainerRef]);

  // 会话切换（UIP-0124、UIP-0125、UIP-0273）：
  // 1) 未销毁重建时先保存旧会话阅读位置并调用 virtualizer.measure() 清除旧测量缓存，防止 scrollHeight 滞留前序会话；
  // 2) 切回曾离底阅读的会话时恢复保存的 scrollTop 与「回到底部」按钮，其余新会话重置贴底跟随。
  useLayoutEffect(() => {
    const el = scrollContainerRef.current;
    const sessionChanged = prevSessionKeyRef.current !== sessionKey;
    if (sessionChanged) {
      persistCurrentSnapshot(prevSessionKeyRef.current, el);
      prevSessionKeyRef.current = sessionKey;
      olderLoadInFlightRef.current = false;
      didInitialPositionRef.current = false;
      const nextStorageKey = normalizeTranscriptScrollSnapshotKey(sessionKey);
      const incoming = initialScrollSnapshot ?? (nextStorageKey ? scrollSnapshotStore.get(nextStorageKey) : null);
      savedItemSizesRef.current = incoming?.itemSizes ?? null;
      pendingRestoreRef.current = incoming && !incoming.autoFollow ? incoming : null;
      virtualizer.measure();
      controller.reset({ autoFollow: !pendingRestoreRef.current });
      applyShrinkBufferCssVar(el, 0);
    }

    if (!el || itemsCount === 0) return;

    if (pendingRestoreRef.current) {
      didInitialPositionRef.current = true;
      const settled = applyDetachedScrollRestore(el, controller, pendingRestoreRef.current.scrollTop);
      if (settled) {
        pendingRestoreRef.current = null;
        anchorExecutor.syncBaseline();
      }
      return;
    }

    if (!didInitialPositionRef.current || sessionChanged) {
      didInitialPositionRef.current = true;
      pinContainerToBottom(el, { force: true });
      anchorExecutor.syncBaseline();
    }
  }, [
    anchorExecutor,
    controller,
    didInitialPositionRef,
    initialScrollSnapshot,
    itemsCount,
    olderLoadInFlightRef,
    pendingRestoreRef,
    persistCurrentSnapshot,
    pinContainerToBottom,
    prevSessionKeyRef,
    savedItemSizesRef,
    scrollContainerRef,
    scrollSnapshotStore,
    sessionKey,
    totalSize,
    virtualizer,
  ]);

  // 外部通知用户发送新消息：立即恢复贴底自动跟随、清零缓冲并滚动到底部（W3）
  useLayoutEffect(() => {
    if (userSendSignal === undefined || prevUserSendSignalRef.current === userSendSignal) return;
    prevUserSendSignalRef.current = userSendSignal;
    pendingRestoreRef.current = null;
    controller.onUserSendMessage();
    const el = scrollContainerRef.current;
    applyShrinkBufferCssVar(el, 0);
    pinContainerToBottom(el, { force: true });
    anchorExecutor.syncBaseline();
    persistCurrentSnapshot(sessionKey, el);
  }, [
    anchorExecutor,
    controller,
    pendingRestoreRef,
    persistCurrentSnapshot,
    pinContainerToBottom,
    prevUserSendSignalRef,
    scrollContainerRef,
    sessionKey,
    userSendSignal,
  ]);

  // 通知锚定执行器处理非吸收交互令牌（活动分组、任务清单、已编辑文件、Mermaid 源码/图表切换）
  useLayoutEffect(() => {
    if (prevNonAbsorbingTokenRef.current === nonAbsorbingResizeToken) return;
    prevNonAbsorbingTokenRef.current = nonAbsorbingResizeToken;
    anchorExecutor.markNonAbsorbingChange();
  }, [anchorExecutor, nonAbsorbingResizeToken, prevNonAbsorbingTokenRef]);
}

/**
 * 基于 `@tanstack/react-virtual` 的动态高度会话正文虚拟滚动引擎。
 *
 * 用户要求（UIP-0124、UIP-0125：先修切会话正文重影与 scrollHeight 滞留 bug）+ 按 v0.1.3 基线还原（UIP-0273）：
 * - 按 sessionKey 以 React key 隔离挂载内部 VirtualizedTranscriptCore，切会话彻底销毁前序会话 DOM、ResizeObserver 与 itemSizeCache；
 * - 切出会话时按面板与线程隔离保存离底 scrollTop 与该会话自身的实测高度，切回时首帧恢复阅读位置并显示「回到底部」按钮（桌面与手机共用）。
 */
export function VirtualizedTranscript<T extends TranscriptRowItem = TranscriptRowItem>(props: VirtualizedTranscriptProps<T>) {
  return <VirtualizedTranscriptCore key={props.sessionKey ?? "__default__"} {...props} />;
}
