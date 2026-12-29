/**
 * 基于 `@tanstack/virtual-core` 3.21 内置跟随能力的正文虚拟滚动桥接（阶段 3 第 1 条，路线 a：库自带）。
 *
 * 规则：
 * 1. 内容变化前处于贴底跟随态时，启用库自带 `anchorTo: "end"`、`followOnAppend: "auto"`、`scrollEndThreshold: BOTTOM_SNAP_THRESHOLD_PX`；
 * 2. 仅用户主动操作可解除跟随，解除瞬间同步切回 `anchorTo: "start"`、`followOnAppend: false` 并取消在途 `scrollToEnd` 收敛；
 * 3. 库自带的 `scrollToFn` 统一指向唯一写入函数 `writeTranscriptScrollTop`，每次写完记录实际落点并同步状态机与虚拟器 `scrollOffset`。
 */

import type { Virtualizer, VirtualizerOptions } from "@tanstack/react-virtual";
import { syncDockReserveForScrollElement } from "./dockReserve";
import { BOTTOM_SNAP_THRESHOLD_PX, type ScrollAnchorController } from "./scrollAnchor";
import { writeTranscriptScrollTop } from "./transcriptScrollWriter";

export interface TranscriptFollowAnchorGuard {
  readonly isInLayoutMotion: () => boolean;
  readonly isSkipFollowAlignActive: () => boolean;
  readonly clearReadingAnchor: () => void;
}

export interface TranscriptFollowVirtualizerLike {
  scrollOffset: number | null;
  readonly scrollElement: HTMLElement | null;
  readonly options: {
    anchorTo: "start" | "end";
    followOnAppend: boolean | "auto" | "smooth" | "instant";
    scrollEndThreshold: number;
  };
  readonly isAtEnd: (threshold?: number) => boolean;
  readonly scrollToEnd: (options?: { readonly behavior?: "auto" | "smooth" | "instant" }) => void;
  readonly cancelScroll: () => void;
}

export interface TranscriptFollowVirtualizerOptions {
  readonly anchorTo: "start" | "end";
  readonly followOnAppend: "auto" | false;
  readonly scrollEndThreshold: number;
}

/** 将浏览器被动向下钳位后的实际 scrollTop 同步回状态机，避免后续 scroll 事件误判为用户上滑 */
export function syncControllerClampedScrollTop(controller: ScrollAnchorController, actualTop: number): boolean {
  const prevTop = controller.getLastScrollTop?.() ?? null;
  if (prevTop === null || Math.abs(actualTop - prevTop) < 0.5) return false;
  controller.markProgrammaticScroll();
  controller.syncScrollTop(actualTop);
  return true;
}

/** 构造传给 `@tanstack/virtual-core` 3.21 的内置跟随配置项（跟随态启用 `anchorTo: "end"` 与 `followOnAppend: "auto"`） */
export function buildTranscriptFollowOptions(followActive: boolean): TranscriptFollowVirtualizerOptions {
  return {
    anchorTo: followActive ? "end" : "start",
    followOnAppend: followActive ? "auto" : false,
    scrollEndThreshold: BOTTOM_SNAP_THRESHOLD_PX,
  };
}

/** 计算冷打开从底部开始渲染时的虚拟器估算滚动偏移（短会话总高不超视口时自然回退 0） */
export function resolveStartFromBottomScrollOffset(estimatedTotalSize: number, viewportHeight: number): number {
  const safeTotal = Number.isFinite(estimatedTotalSize) && estimatedTotalSize > 0 ? estimatedTotalSize : 0;
  const safeViewport = Number.isFinite(viewportHeight) && viewportHeight > 0 ? viewportHeight : 0;
  return Math.max(0, safeTotal - safeViewport);
}

/**
 * 用户要求（冷打开 startRenderingFromBottom）：
 * 在冷打开 `items: 0 -> N` 首次到达且处于跟底态时，于 `getVirtualItems()` 计算可见窗口之前将虚拟器 `scrollOffset`
 * 直接锚定至末尾估算位置，避免按 `scrollOffset = 0` 先渲染顶部旧消息再同帧销毁重画底部。
 */
export function anchorVirtualizerToEstimatedBottom(virtualizer: {
  scrollOffset: number | null;
  readonly scrollRect: { readonly height: number } | null;
  readonly options?: { readonly initialRect?: { readonly height: number } };
  readonly getTotalSize: () => number;
}): number {
  const viewportHeight = virtualizer.scrollRect?.height ?? virtualizer.options?.initialRect?.height ?? 0;
  const targetOffset = resolveStartFromBottomScrollOffset(virtualizer.getTotalSize(), viewportHeight);
  virtualizer.scrollOffset = targetOffset;
  return targetOffset;
}

/**
 * 构造传给 `@tanstack/virtual-core` 的 `scrollToFn`，将全部库内跟随与导航写入统一收口至 `writeTranscriptScrollTop`：
 * - 跟随态写入真实底边 `maxScrollTop`，保留 ResponseSpacer `--messages-shrink-buffer` 缓冲并消除亚像素漂移；
 * - 处理 `applyScrollAdjustment(delta)` 调用后库内自动追加 `this.scrollOffset += delta` 的约定，使 `scrollOffset` 严格等于浏览器实际落点。
 */
export function createTranscriptVirtualizerScrollToFn(params: {
  readonly controller: ScrollAnchorController;
  readonly anchorExecutor: TranscriptFollowAnchorGuard;
  readonly getScrollElement: () => HTMLElement | null;
  readonly isPendingUserScroll?: () => boolean;
  readonly onFollowScrollWritten?: (scrollEl: HTMLElement) => void;
  readonly onNonFollowScrollWritten?: () => void;
}): VirtualizerOptions<HTMLDivElement, HTMLDivElement>["scrollToFn"] {
  const { controller, anchorExecutor, getScrollElement, isPendingUserScroll, onFollowScrollWritten, onNonFollowScrollWritten } = params;
  return (offset, options, instance: Virtualizer<HTMLDivElement, HTMLDivElement>) => {
    const el = instance.scrollElement ?? getScrollElement();
    if (!el) return;
    // OPT-025 推栏动画期由 alignCenterReadingAnchor 独占 scrollTop 写入，严禁库内调整覆写推栏对齐结果。
    if (anchorExecutor.isInLayoutMotion()) return;
    const isFollowPin = controller.getState().autoFollow;
    if (isFollowPin && (anchorExecutor.isSkipFollowAlignActive() || isPendingUserScroll?.() === true)) {
      return;
    }
    if (!isFollowPin) {
      // 非跟随态（阅读态 / 划词按住态）下阅读锚点完全由 anchorExecutor 维护；
      // @tanstack/virtual-core 3.21 的 cancelScroll() 不会清理残留的 _clampedAdjustment / pendingScrollAnchor，
      // 它们会带着 behavior===undefined 或 adjustments 在后续 _willUpdate() 延迟重放并强写 scrollTop，
      // 导致已上翻阅读位被拽回或划词拖选被作废，因此非跟随态仅放行带明确 behavior 的显式导航调用。
      if (options?.behavior === undefined || typeof options?.adjustments === "number") {
        return;
      }
      anchorExecutor.clearReadingAnchor();
    }
    syncDockReserveForScrollElement(el);
    const maxTop = Math.max(0, el.scrollHeight - el.clientHeight);
    const adjustments = options?.adjustments;
    const targetOffset = isFollowPin ? maxTop : offset + (adjustments ?? 0);
    const isSmooth = !isFollowPin && options?.behavior === "smooth";
    if (isSmooth) {
      controller.beginProgrammaticNavigation({ smooth: true, targetTop: targetOffset });
    }
    const writeRes = writeTranscriptScrollTop(el, targetOffset, {
      controller,
      force: !isFollowPin,
      recordLandingWhenUnchanged: true,
      source: isFollowPin ? "follow" : "virtualizer",
    });
    if (isSmooth) {
      // Carbon #7 验收修复：writeTranscriptScrollTop 为同步赋值 scrollTop，写完（含已在目标位）即解除 smooth 导航锁，防止 programmaticNavActive 残留。
      controller.clearProgrammaticNavigation();
    }
    const actualTop = writeRes.actualTop;
    if (typeof adjustments === "number") {
      // @tanstack/virtual-core 的 applyScrollAdjustment 在 scrollToFn 返回后会继续执行 `this.scrollOffset += delta`，
      // 先按 actualTop - adjustments 对齐，确保返回后 scrollOffset 与浏览器实际落点完全一致（含收缩缓冲吸收场景）。
      instance.scrollOffset = actualTop - adjustments;
      // 若本次跟底对齐因钳制/收缩缓冲导致 actualTop 与 offset+adjustments 偏差 >=1px，取消旧 scrollState 防止 _awaitingCommandReadBack 卡住下一帧 resizeItem。
      if (isFollowPin && Math.abs(actualTop - (offset + adjustments)) >= 1) {
        instance.cancelScroll();
      }
    } else if (writeRes.wrote) {
      instance.scrollOffset = actualTop;
    } else if (isFollowPin) {
      instance.scrollOffset = actualTop;
      syncControllerClampedScrollTop(controller, actualTop);
    }
    if (isFollowPin) {
      onFollowScrollWritten?.(el);
    } else {
      onNonFollowScrollWritten?.();
    }
  };
}

export interface TranscriptFollowController {
  readonly syncFollowOptions: (nextFollow: boolean) => void;
  readonly pauseForLayoutMotion: () => void;
  readonly resumeAfterLayoutMotion: () => void;
  readonly shouldFollowEndNow: () => boolean;
  readonly reconcileFollowToEndIfNeeded: () => void;
  readonly scrollToEndNow: () => void;
  readonly isAtEndWithBuffer: (thresholdPx?: number) => boolean;
}

const FOLLOW_END_EPSILON_PX = 0.99;

/**
 * 协调 `ScrollAnchorController` 与 `@tanstack/virtual-core` 3.21 内置跟随状态：
 * - `syncFollowOptions` 在 `autoFollow` 变化瞬间同步更新库选项并取消在途滚动；
 * - `reconcileFollowToEndIfNeeded` 在视口高度变更（如输入框换行、保活槽复显）或末尾条目原位替换后，经库自带 `isAtEnd()` 与 `scrollToEnd()` 补齐贴底；
 * - `isAtEndWithBuffer` 将库自带 `isAtEnd()` 纳入 ResponseSpacer 底部收缩缓冲坐标系。
 */
export function createTranscriptFollowController(params: {
  readonly virtualizer: TranscriptFollowVirtualizerLike & { readonly isScrolling?: boolean };
  readonly controller: ScrollAnchorController;
  readonly anchorExecutor: TranscriptFollowAnchorGuard;
  readonly getScrollElement: () => HTMLElement | null;
  readonly isActive: () => boolean;
  readonly isPendingUserScroll?: () => boolean;
}): TranscriptFollowController {
  const { virtualizer, controller, anchorExecutor, getScrollElement, isActive, isPendingUserScroll } = params;
  let reconciling = false;

  const applyFollowOptions = (effectiveFollow: boolean) => {
    const opts = buildTranscriptFollowOptions(effectiveFollow);
    virtualizer.options.anchorTo = opts.anchorTo;
    virtualizer.options.followOnAppend = opts.followOnAppend;
    virtualizer.options.scrollEndThreshold = opts.scrollEndThreshold;
    if (!effectiveFollow) {
      virtualizer.cancelScroll();
    }
  };

  const syncFollowOptions = (nextFollow: boolean) => {
    applyFollowOptions(nextFollow && !anchorExecutor.isInLayoutMotion());
  };

  const pauseForLayoutMotion = () => {
    applyFollowOptions(false);
  };

  const resumeAfterLayoutMotion = () => {
    syncFollowOptions(controller.getState().autoFollow);
  };

  const shouldFollowEndNow = (): boolean =>
    isActive() &&
    controller.getState().autoFollow &&
    !anchorExecutor.isInLayoutMotion() &&
    !anchorExecutor.isSkipFollowAlignActive() &&
    isPendingUserScroll?.() !== true;

  const syncBrowserClampedFollowOffset = (el: HTMLElement) => {
    const actualTop = Math.max(0, el.scrollTop);
    const maxTop = Math.max(0, el.scrollHeight - el.clientHeight);
    if (virtualizer.scrollOffset !== null && actualTop < virtualizer.scrollOffset - 0.5 && Math.abs(actualTop - maxTop) <= 1) {
      virtualizer.scrollOffset = actualTop;
      syncControllerClampedScrollTop(controller, actualTop);
    }
  };

  const reconcileFollowToEndIfNeeded = () => {
    if (reconciling || !shouldFollowEndNow()) return;
    const el = getScrollElement();
    if (!el || !el.isConnected || el.clientHeight <= 0) return;
    reconciling = true;
    try {
      syncBrowserClampedFollowOffset(el);
      if (!virtualizer.isAtEnd(FOLLOW_END_EPSILON_PX)) {
        virtualizer.scrollToEnd({ behavior: "auto" });
      }
    } finally {
      reconciling = false;
    }
  };

  const scrollToEndNow = () => {
    syncFollowOptions(true);
    const el = getScrollElement();
    if (!el || !el.isConnected || el.clientHeight <= 0) return;
    syncDockReserveForScrollElement(el);
    const maxTop = Math.max(0, el.scrollHeight - el.clientHeight);
    const curTop = Math.max(0, el.scrollTop);
    if (Math.abs(maxTop - curTop) < 1) {
      virtualizer.scrollOffset = curTop;
      writeTranscriptScrollTop(el, curTop, {
        controller,
        recordLandingWhenUnchanged: true,
        source: "follow",
      });
      controller.syncScrollTop(curTop);
      return;
    }
    virtualizer.scrollToEnd({ behavior: "auto" });
  };

  const isAtEndWithBuffer = (thresholdPx: number = BOTTOM_SNAP_THRESHOLD_PX): boolean => {
    const shrinkBufferPx = controller.getState().shrinkBufferPx;
    return virtualizer.isAtEnd(thresholdPx + shrinkBufferPx);
  };

  return {
    syncFollowOptions,
    pauseForLayoutMotion,
    resumeAfterLayoutMotion,
    shouldFollowEndNow,
    reconcileFollowToEndIfNeeded,
    scrollToEndNow,
    isAtEndWithBuffer,
  };
}
