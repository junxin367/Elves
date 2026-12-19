/**
 * 主会话正文滚动锚定执行器（UI-021 / OPT-025，纯 DOM 执行器）。
 *
 * 用户要求与不变式（2026-12-18，详见 docs/architecture/transcript-layout-and-scroll-anchor.md）：
 * 1. 已挂载消息之间的上下位置完全由浏览器按正常文档流排定，本执行器不介入行坐标计算；
 * 2. 排版变化引起的 scrollTop 修正仅在 ResizeObserver 回调（W1，排版之后、绘制之前）与推栏起止（W2）同步完成；
 * 3. 禁止使用 React 状态、requestAnimationFrame、setTimeout、毫秒时间窗口或“连追 N 帧”去追赶排版；
 * 4. 推栏期间沿用 OPT-025 视口正中心阅读锚点（贴顶锁 0、贴底吸底、中段字符/块纵比），保证展开与收起中心内容位置不变；
 * 5. 需同步核对：VirtualizedTranscript.tsx、scrollAnchor.ts、panelMotionAnchorOrchestrator.ts、offscreenFreeze.ts。
 */

import { type CenterReadingAnchor, alignCenterReadingAnchor, captureCenterReadingAnchor } from "../panel/offscreenFreeze";
import type { ScrollAnchorController } from "./scrollAnchor";

export type TranscriptAnchorMode = "follow" | "reading" | "motion";

export type ShrinkBufferPolicy = "clear" | "skip_absorb" | "absorb";

export interface ShrinkBufferPolicyInput {
  readonly hasItems: boolean;
  readonly widthChanged: boolean;
  readonly inLayoutMotion: boolean;
  readonly isPostLayoutMotionAlign: boolean;
  readonly nonAbsorbingTokenTriggered: boolean;
  readonly hasNewlyMeasuredRows: boolean;
  readonly isStreamingOrRunning: boolean;
}

/**
 * A5 收缩缓冲单帧原因判定表（纯函数，取代原 300/450/600ms 三个时间窗口）：
 * 1. 空态或无消息 → clear；
 * 2. 滚动容器或列表宽度变化 >= 1px → clear；
 * 3. 处在推栏模式中或 endLayoutMotion() 对齐 → clear；
 * 4. nonAbsorbingResizeToken 变化后的首次排版（活动分组、任务清单、已编辑文件、Mermaid 源码/图表切换） → clear；
 * 5. 本次回调存在新挂载行的首次测量差 → skip_absorb（不吸收本次变矮，也不强清既有流式缓冲）；
 * 6. 其余流式/运行态已测量行变矮 → absorb；非流式历史静止态 → clear。
 */
export function decideShrinkBufferPolicy(input: ShrinkBufferPolicyInput): ShrinkBufferPolicy {
  if (!input.hasItems) return "clear";
  if (input.widthChanged) return "clear";
  if (input.inLayoutMotion || input.isPostLayoutMotionAlign) return "clear";
  if (input.nonAbsorbingTokenTriggered) return "clear";
  if (input.hasNewlyMeasuredRows) return "skip_absorb";
  if (input.isStreamingOrRunning) return "absorb";
  return "clear";
}

export interface ReadingRowAnchor {
  readonly rowId: string;
  readonly topOffsetPx: number;
}

export interface TranscriptLayoutMotionHandle {
  /** 推栏开始：进入推栏模式、清零收缩缓冲并捕获视口中心锚点，返回需免冻结的锚点消息元素 */
  readonly beginLayoutMotion: () => { readonly anchorEl: HTMLElement | null };
  /** 推栏开始冻结后同步对齐一次（W2） */
  readonly alignLayoutMotion: () => void;
  /** 推栏结束解冻后同步对齐一次（W2）、退出推栏模式并刷新阅读锚点 */
  readonly endLayoutMotion: () => void;
  /** 推栏期间用户滚轮或指针介入时立即放弃推栏锚点，转入阅读或跟随模式 */
  readonly cancelLayoutMotion: () => void;
}

export interface TranscriptAnchorExecutorOptions {
  readonly controller: ScrollAnchorController;
  readonly getScrollEl: () => HTMLElement | null;
  readonly getListEl: () => HTMLElement | null;
  readonly getRuntimeContext: () => {
    readonly itemCount: number;
    readonly isStreamingOrRunning: boolean;
  };
  readonly onWidthChanged?: () => void;
  readonly onApplyShrinkBuffer?: (scrollEl: HTMLElement, bufferPx: number) => void;
}

export interface TranscriptAnchorExecutor extends TranscriptLayoutMotionHandle {
  /** 绑定滚动容器与列表容器并启动 ResizeObserver（卸载时调用 dispose） */
  readonly attach: () => void;
  /** 动态观测单个已挂载消息行（挂载时调用） */
  readonly observeRow: (rowEl: HTMLElement) => void;
  /** 取消观测单个已卸载消息行（卸载时调用） */
  readonly unobserveRow: (rowEl: HTMLElement) => void;
  /** 收到用户滚动（非程序滚动）触发的 scroll 事件后刷新阅读锚点 */
  readonly onUserScrollSettled: () => void;
  /** 收到用户主动滚动意图（滚轮/触控/按键/滚动条）时清除上次程序写回回声标记 */
  readonly onUserScrollIntent: () => void;
  /** 外部 nonAbsorbingResizeToken 递增时标记：立即清零缓冲并让下一次排版按 A5 禁止吸收 */
  readonly markNonAbsorbingChange: () => void;
  /** 会话重置或显式恢复完成后同步基线高度与阅读锚点 */
  readonly syncBaseline: () => void;
  /** 获取当前活跃阅读锚点（供虚拟化 rangeExtractor 在前插历史时保活锚点行） */
  readonly getReadingAnchor: () => ReadingRowAnchor | null;
  /** 获取当前锚定模式 */
  readonly getMode: () => TranscriptAnchorMode;
  /** 释放 ResizeObserver 与全部内部引用 */
  readonly dispose: () => void;
}

function defaultApplyShrinkBufferCssVar(el: HTMLElement, bufferPx: number): void {
  if (bufferPx > 0) {
    el.style.setProperty("--messages-shrink-buffer", `${bufferPx}px`);
  } else {
    el.style.removeProperty("--messages-shrink-buffer");
  }
}

export function readRealContentHeight(el: HTMLElement, shrinkBufferPx: number, itemCount: number): number {
  if (itemCount === 0) return 0;
  return Math.max(0, el.scrollHeight - shrinkBufferPx);
}

/** 捕获底边位于视口顶边以下的第一条已挂载行及其顶边相对视口顶边的距离 */
export function captureFirstVisibleRowAnchor(scrollEl: HTMLElement | null, listEl: HTMLElement | null): ReadingRowAnchor | null {
  if (!scrollEl || !listEl) return null;
  const scrollRect = scrollEl.getBoundingClientRect();
  const children = listEl.children;
  for (let i = 0; i < children.length; i += 1) {
    const child = children[i];
    if (!(child instanceof HTMLElement)) continue;
    if (!child.hasAttribute("data-index")) continue;
    const rowId = child.getAttribute("data-row-id");
    if (!rowId) continue;
    const rect = child.getBoundingClientRect();
    if (rect.bottom > scrollRect.top + 0.5) {
      return {
        rowId,
        topOffsetPx: rect.top - scrollRect.top,
      };
    }
  }
  return null;
}

function findMountedRowById(listEl: HTMLElement, rowId: string): HTMLElement | null {
  const children = listEl.children;
  for (let i = 0; i < children.length; i += 1) {
    const child = children[i];
    if (!(child instanceof HTMLElement)) continue;
    if (!child.hasAttribute("data-index")) continue;
    if (child.getAttribute("data-row-id") === rowId) return child;
  }
  return null;
}

/** W1/W2 统一受控写入 scrollTop：包装程序滚动抑制窗口并同步状态机坐标 */
function writeControlledScrollTop(scrollEl: HTMLElement, controller: ScrollAnchorController, targetScrollTop: number): boolean {
  const maxScrollTop = Math.max(0, scrollEl.scrollHeight - scrollEl.clientHeight);
  const clampedTarget = Math.max(0, Math.min(maxScrollTop, targetScrollTop));
  if (!controller.shouldWriteScrollTop(scrollEl.scrollTop, clampedTarget)) {
    return false;
  }
  controller.markProgrammaticScroll();
  scrollEl.scrollTop = clampedTarget;
  controller.syncScrollTop(scrollEl.scrollTop);
  return true;
}

/** 根据 A5 策略结算收缩缓冲并同步容器 CSS 变量（从执行器主函数拆出，保持函数紧凑 < 300 行） */
function settleShrinkBufferByPolicy(
  scrollEl: HTMLElement,
  controller: ScrollAnchorController,
  policy: ShrinkBufferPolicy,
  beforeHeight: number,
  afterHeight: number,
  applyShrinkBuffer: (scrollEl: HTMLElement, bufferPx: number) => void,
): void {
  if (policy === "clear") {
    const res = controller.onContentResize({
      beforeContentHeight: afterHeight,
      afterContentHeight: afterHeight,
      clientHeight: scrollEl.clientHeight,
      allowAbsorb: false,
    });
    if (res.bufferChanged || res.shrinkBufferPx === 0) {
      applyShrinkBuffer(scrollEl, res.shrinkBufferPx);
    }
    return;
  }
  const effectiveBefore = policy === "skip_absorb" && afterHeight < beforeHeight ? afterHeight : beforeHeight;
  const res = controller.onContentResize({
    beforeContentHeight: effectiveBefore,
    afterContentHeight: afterHeight,
    clientHeight: scrollEl.clientHeight,
    allowAbsorb: true,
  });
  if (res.bufferChanged) {
    applyShrinkBuffer(scrollEl, res.shrinkBufferPx);
  }
}

/** 阅读模式下对齐既有阅读锚点行，返回更新后的锚点与本次写入的 scrollTop（如未写入返回 null） */
function reconcileReadingAnchor(
  scrollEl: HTMLElement,
  listEl: HTMLElement,
  controller: ScrollAnchorController,
  currentAnchor: ReadingRowAnchor | null,
): { readonly nextAnchor: ReadingRowAnchor | null; readonly writtenScrollTop: number | null } {
  if (!currentAnchor) {
    return { nextAnchor: captureFirstVisibleRowAnchor(scrollEl, listEl), writtenScrollTop: null };
  }
  const anchorEl = findMountedRowById(listEl, currentAnchor.rowId);
  if (!anchorEl) {
    // 锚点行已卸载：改记当前第一条可见行，本次不修正 scrollTop
    return { nextAnchor: captureFirstVisibleRowAnchor(scrollEl, listEl), writtenScrollTop: null };
  }
  const scrollRect = scrollEl.getBoundingClientRect();
  const currentTopOffset = anchorEl.getBoundingClientRect().top - scrollRect.top;
  const delta = currentTopOffset - currentAnchor.topOffsetPx;
  if (Math.abs(delta) < 0.5) {
    return { nextAnchor: currentAnchor, writtenScrollTop: null };
  }
  const maxScrollTop = Math.max(0, scrollEl.scrollHeight - scrollEl.clientHeight);
  const rawTarget = scrollEl.scrollTop + delta;
  const clampedTarget = Math.max(0, Math.min(maxScrollTop, rawTarget));
  const wasClamped = Math.abs(clampedTarget - rawTarget) > 0.5;
  const wrote = writeControlledScrollTop(scrollEl, controller, clampedTarget);
  if (!wrote) {
    return { nextAnchor: currentAnchor, writtenScrollTop: null };
  }
  const nextAnchor = wasClamped ? captureFirstVisibleRowAnchor(scrollEl, listEl) : currentAnchor;
  return { nextAnchor, writtenScrollTop: scrollEl.scrollTop };
}

function detectNewlyMeasuredRows(entries: readonly ResizeObserverEntry[], measuredRows: WeakSet<Element>): boolean {
  let hasNewlyMeasuredRows = false;
  for (let i = 0; i < entries.length; i += 1) {
    const target = entries[i]?.target;
    if (!target || !(target instanceof HTMLElement)) continue;
    if (typeof target.hasAttribute === "function" && target.hasAttribute("data-index") && !measuredRows.has(target)) {
      hasNewlyMeasuredRows = true;
      measuredRows.add(target);
    }
  }
  return hasNewlyMeasuredRows;
}

function syncObservedElement(ro: ResizeObserver | null, prev: HTMLElement | null, next: HTMLElement | null): HTMLElement | null {
  let current = prev;
  if (current && current !== next) {
    ro?.unobserve(current);
    current = null;
  }
  if (next && ro && current !== next) {
    ro.observe(next);
    current = next;
  }
  return current;
}

function applyPostResizeAnchorAlignment(params: {
  readonly mode: TranscriptAnchorMode;
  readonly scrollEl: HTMLElement;
  readonly listEl: HTMLElement | null;
  readonly controller: ScrollAnchorController;
  readonly motionAnchor: CenterReadingAnchor | null;
  readonly readingAnchor: ReadingRowAnchor | null;
}): { readonly nextReadingAnchor: ReadingRowAnchor | null; readonly writtenScrollTop: number | null } {
  const { mode, scrollEl, listEl, controller, motionAnchor, readingAnchor } = params;
  // W1：在 ResizeObserver 回调内同步修正 scrollTop（排版之后、绘制之前）
  if (mode === "motion") {
    if (motionAnchor) {
      alignCenterReadingAnchor(scrollEl, motionAnchor, controller);
      return { nextReadingAnchor: readingAnchor, writtenScrollTop: scrollEl.scrollTop };
    }
    return { nextReadingAnchor: readingAnchor, writtenScrollTop: null };
  }

  if (mode === "follow") {
    const targetTop = Math.max(0, scrollEl.scrollHeight - scrollEl.clientHeight);
    if (writeControlledScrollTop(scrollEl, controller, targetTop)) {
      return { nextReadingAnchor: readingAnchor, writtenScrollTop: scrollEl.scrollTop };
    }
    return { nextReadingAnchor: readingAnchor, writtenScrollTop: null };
  }

  if (listEl) {
    const aligned = reconcileReadingAnchor(scrollEl, listEl, controller, readingAnchor);
    return { nextReadingAnchor: aligned.nextAnchor, writtenScrollTop: aligned.writtenScrollTop };
  }
  return { nextReadingAnchor: readingAnchor, writtenScrollTop: null };
}

export function createTranscriptAnchorExecutor(options: TranscriptAnchorExecutorOptions): TranscriptAnchorExecutor {
  const { controller, getScrollEl, getListEl, getRuntimeContext, onWidthChanged } = options;
  const applyShrinkBuffer = options.onApplyShrinkBuffer ?? defaultApplyShrinkBufferCssVar;

  let observer: ResizeObserver | null = null;
  let observedScrollEl: HTMLElement | null = null;
  let observedListEl: HTMLElement | null = null;
  let observedTopSpacerEl: HTMLElement | null = null;
  const observedRows = new Set<HTMLElement>();
  const measuredRows = new WeakSet<Element>();

  let prevContainerWidth = 0;
  let prevListWidth = 0;
  let prevRealContentHeight = 0;

  let inLayoutMotion = false;
  let motionAnchor: CenterReadingAnchor | null = null;
  let pendingPostMotionNonAbsorb = false;
  let pendingNonAbsorbingLayout = false;
  let readingAnchor: ReadingRowAnchor | null = null;
  let lastProgrammaticScrollTop: number | null = null;

  const getMode = (): TranscriptAnchorMode => {
    if (inLayoutMotion) return "motion";
    return controller.getState().autoFollow ? "follow" : "reading";
  };

  const refreshReadingAnchor = () => {
    const scrollEl = getScrollEl();
    const listEl = getListEl();
    if (!controller.getState().autoFollow && !inLayoutMotion) {
      readingAnchor = captureFirstVisibleRowAnchor(scrollEl, listEl);
    } else {
      readingAnchor = null;
    }
  };

  const clearShrinkBufferImmediate = (scrollEl: HTMLElement) => {
    const { itemCount } = getRuntimeContext();
    const realHeight = readRealContentHeight(scrollEl, controller.getState().shrinkBufferPx, itemCount);
    prevRealContentHeight = realHeight;
    const res = controller.onContentResize({
      beforeContentHeight: realHeight,
      afterContentHeight: realHeight,
      clientHeight: scrollEl.clientHeight,
      allowAbsorb: false,
    });
    applyShrinkBuffer(scrollEl, res.shrinkBufferPx);
  };

  const handleResizeEntries = (entries: readonly ResizeObserverEntry[]) => {
    const scrollEl = getScrollEl();
    const listEl = getListEl();
    if (!scrollEl || !scrollEl.isConnected) return;

    const hasNewlyMeasuredRows = detectNewlyMeasuredRows(entries, measuredRows);

    const { itemCount, isStreamingOrRunning } = getRuntimeContext();
    const containerWidth = scrollEl.clientWidth;
    const listWidth = listEl ? listEl.clientWidth : 0;
    const widthChanged =
      (prevContainerWidth > 0 && Math.abs(containerWidth - prevContainerWidth) >= 1) ||
      (prevListWidth > 0 && listWidth > 0 && Math.abs(listWidth - prevListWidth) >= 1);

    if (containerWidth > 0) prevContainerWidth = containerWidth;
    if (listWidth > 0) prevListWidth = listWidth;
    if (widthChanged) onWidthChanged?.();

    const beforeHeight = prevRealContentHeight;
    const afterHeight = readRealContentHeight(scrollEl, controller.getState().shrinkBufferPx, itemCount);
    prevRealContentHeight = afterHeight;

    const policy = decideShrinkBufferPolicy({
      hasItems: itemCount > 0,
      widthChanged,
      inLayoutMotion,
      isPostLayoutMotionAlign: pendingPostMotionNonAbsorb,
      nonAbsorbingTokenTriggered: pendingNonAbsorbingLayout,
      hasNewlyMeasuredRows,
      isStreamingOrRunning,
    });
    pendingPostMotionNonAbsorb = false;
    pendingNonAbsorbingLayout = false;

    settleShrinkBufferByPolicy(scrollEl, controller, policy, beforeHeight, afterHeight, applyShrinkBuffer);

    const aligned = applyPostResizeAnchorAlignment({
      mode: getMode(),
      scrollEl,
      listEl,
      controller,
      motionAnchor,
      readingAnchor,
    });
    readingAnchor = aligned.nextReadingAnchor;
    if (aligned.writtenScrollTop !== null) {
      lastProgrammaticScrollTop = aligned.writtenScrollTop;
    }
  };

  const ensureObserver = (): ResizeObserver | null => {
    if (observer) return observer;
    if (typeof ResizeObserver !== "function") return null;
    observer = new ResizeObserver(entries => {
      handleResizeEntries(entries);
    });
    return observer;
  };

  const attach = () => {
    const ro = ensureObserver();
    const scrollEl = getScrollEl();
    const listEl = getListEl();

    const topSpacerEl = listEl?.querySelector<HTMLElement>(':scope > [data-role="transcript-spacer"][data-edge="top"]') ?? null;

    if (scrollEl) {
      if (scrollEl.clientWidth > 0) prevContainerWidth = scrollEl.clientWidth;
      const { itemCount } = getRuntimeContext();
      prevRealContentHeight = readRealContentHeight(scrollEl, controller.getState().shrinkBufferPx, itemCount);
    }
    if (listEl && listEl.clientWidth > 0) {
      prevListWidth = listEl.clientWidth;
    }

    observedScrollEl = syncObservedElement(ro, observedScrollEl, scrollEl);
    observedListEl = syncObservedElement(ro, observedListEl, listEl);
    observedTopSpacerEl = syncObservedElement(ro, observedTopSpacerEl, topSpacerEl);

    for (const rowEl of observedRows) {
      if (rowEl.isConnected) {
        ro?.observe(rowEl);
      }
    }
  };

  const observeRow = (rowEl: HTMLElement) => {
    if (observedRows.has(rowEl)) return;
    observedRows.add(rowEl);
    const ro = ensureObserver();
    ro?.observe(rowEl);
  };

  const unobserveRow = (rowEl: HTMLElement) => {
    if (!observedRows.delete(rowEl)) return;
    observer?.unobserve(rowEl);
  };

  const onUserScrollIntent = () => {
    lastProgrammaticScrollTop = null;
  };

  const onUserScrollSettled = () => {
    const scrollEl = getScrollEl();
    if (scrollEl && lastProgrammaticScrollTop !== null && Math.abs(scrollEl.scrollTop - lastProgrammaticScrollTop) < 0.5) {
      // 慢帧下浏览器迟到的程序写回 scroll 回声事件（scrollTop 与本执行器刚写入的值一致），不覆写既有阅读锚点
      lastProgrammaticScrollTop = null;
      return;
    }
    lastProgrammaticScrollTop = null;
    refreshReadingAnchor();
  };

  const markNonAbsorbingChange = () => {
    pendingNonAbsorbingLayout = true;
    const scrollEl = getScrollEl();
    if (scrollEl) {
      clearShrinkBufferImmediate(scrollEl);
    }
  };

  const syncBaseline = () => {
    const scrollEl = getScrollEl();
    const listEl = getListEl();
    if (scrollEl) {
      if (scrollEl.clientWidth > 0) prevContainerWidth = scrollEl.clientWidth;
      const { itemCount } = getRuntimeContext();
      prevRealContentHeight = readRealContentHeight(scrollEl, controller.getState().shrinkBufferPx, itemCount);
    }
    if (listEl && listEl.clientWidth > 0) {
      prevListWidth = listEl.clientWidth;
    }
    refreshReadingAnchor();
  };

  const beginLayoutMotion = (): { readonly anchorEl: HTMLElement | null } => {
    const scrollEl = getScrollEl();
    const listEl = getListEl();
    inLayoutMotion = true;
    pendingPostMotionNonAbsorb = false;
    if (scrollEl) {
      clearShrinkBufferImmediate(scrollEl);
      motionAnchor = captureCenterReadingAnchor(scrollEl, listEl, {
        isAutoFollowing: controller.getState().autoFollow,
      });
    } else {
      motionAnchor = null;
    }
    return { anchorEl: motionAnchor?.msgEl ?? null };
  };

  const alignLayoutMotion = () => {
    if (!inLayoutMotion || !motionAnchor) return;
    const scrollEl = getScrollEl();
    if (!scrollEl || !scrollEl.isConnected) return;
    // W2：推栏开始冻结后同步对齐一次
    alignCenterReadingAnchor(scrollEl, motionAnchor, controller);
    lastProgrammaticScrollTop = scrollEl.scrollTop;
    const { itemCount } = getRuntimeContext();
    prevRealContentHeight = readRealContentHeight(scrollEl, controller.getState().shrinkBufferPx, itemCount);
  };

  const endLayoutMotion = () => {
    const scrollEl = getScrollEl();
    const listEl = getListEl();
    const snapshot = motionAnchor;
    const wasInMotion = inLayoutMotion;
    inLayoutMotion = false;
    motionAnchor = null;
    pendingPostMotionNonAbsorb = true;
    if (scrollEl && scrollEl.isConnected) {
      clearShrinkBufferImmediate(scrollEl);
      if (wasInMotion && snapshot) {
        // W2：推栏结束解冻后同步对齐一次
        alignCenterReadingAnchor(scrollEl, snapshot, controller);
        lastProgrammaticScrollTop = scrollEl.scrollTop;
      } else if (controller.getState().autoFollow) {
        if (writeControlledScrollTop(scrollEl, controller, Math.max(0, scrollEl.scrollHeight - scrollEl.clientHeight))) {
          lastProgrammaticScrollTop = scrollEl.scrollTop;
        }
      }
      const { itemCount } = getRuntimeContext();
      prevRealContentHeight = readRealContentHeight(scrollEl, controller.getState().shrinkBufferPx, itemCount);
      if (scrollEl.clientWidth > 0) prevContainerWidth = scrollEl.clientWidth;
      if (listEl && listEl.clientWidth > 0) prevListWidth = listEl.clientWidth;
    }
    // 退出推栏模式后重新记录阅读锚点
    refreshReadingAnchor();
  };

  const cancelLayoutMotion = () => {
    if (!inLayoutMotion) return;
    inLayoutMotion = false;
    motionAnchor = null;
    pendingPostMotionNonAbsorb = true;
    refreshReadingAnchor();
  };

  const dispose = () => {
    if (observer) {
      observer.disconnect();
      observer = null;
    }
    observedScrollEl = null;
    observedListEl = null;
    observedTopSpacerEl = null;
    observedRows.clear();
    inLayoutMotion = false;
    motionAnchor = null;
    readingAnchor = null;
  };

  return {
    attach,
    observeRow,
    unobserveRow,
    onUserScrollSettled,
    onUserScrollIntent,
    markNonAbsorbingChange,
    syncBaseline,
    getReadingAnchor: () => readingAnchor,
    getMode,
    beginLayoutMotion,
    alignLayoutMotion,
    endLayoutMotion,
    cancelLayoutMotion,
    dispose,
  };
}
