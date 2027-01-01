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

import { type CenterReadingAnchor, alignCenterReadingAnchor, captureCenterReadingAnchor, consumeStagedLayoutMotionTarget } from "../panel/offscreenFreeze";
import { readDockReservePx } from "./dockReserve";
import type { ScrollAnchorController } from "./scrollAnchor";
import { syncControllerClampedScrollTop } from "./transcriptFollowVirtualizer";
import { writeTranscriptScrollTop } from "./transcriptScrollWriter";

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
  /** W1/W2 程序化写入 scrollEl.scrollTop 后的同帧同步回调（用于立即对齐虚拟器 scrollOffset，消除下一帧 scroll 前的窗口错位） */
  readonly onScrollTopWritten?: (scrollTop: number) => void;
  /**
   * 编程式跳转保护窗口内（mode === "reading" 且 isProgrammaticNavigationActive() === true）触发 ResizeObserver 时的同步回调（W1）。
   * 返回 true 表示已处理或正在收敛目标滚动位置，禁止旧 readingAnchor 将视口拉回原处。
   */
  readonly onProgrammaticNavResize?: (scrollEl: HTMLElement) => boolean;
  /** 进入推栏运动模式时通知虚拟器暂停库自带跟随并取消在途 `scrollToEnd`，避免与 OPT-025 中心锚点冲突 */
  readonly onEnterLayoutMotion?: () => void;
  /** 退出或取消推栏运动模式时恢复虚拟器跟随配置 */
  readonly onExitLayoutMotion?: () => void;
  /** 推栏兜底退出处于跟随态时，委托给 `@tanstack/virtual-core` 的 `scrollToEnd` */
  readonly onFollowReconcile?: () => void;
  /** 每次 ResizeObserver 结算后触发（供跟随时平滑上移与步骤收起过渡感知排版变化） */
  readonly onLayoutSettled?: (
    scrollEl: HTMLElement,
    listEl: HTMLElement | null,
    info: { readonly isManualNonAbsorb: boolean; readonly inLayoutMotion: boolean; readonly absorbedShrink?: boolean },
  ) => void;
  /** 隐藏归零、detach、dispose 或用户滚动介入时立即取消/重置平滑上移过渡 */
  readonly onCancelFollowGlide?: (reset?: boolean) => void;
}

export interface TranscriptAnchorExecutor extends TranscriptLayoutMotionHandle {
  /** 绑定滚动容器与列表容器并启动 ResizeObserver（卸载时调用 dispose） */
  readonly attach: () => void;
  /** 保活槽位切入后台时暂停 ResizeObserver 观测（保留阅读锚点与已登记行集合），切回前台重新 attach 时由浏览器保证派发首帧 W1 校验 */
  readonly detach: () => void;
  /** 动态观测单个已挂载消息行（挂载时调用） */
  readonly observeRow: (rowEl: HTMLElement) => void;
  /** 取消观测单个已卸载消息行（卸载时调用） */
  readonly unobserveRow: (rowEl: HTMLElement) => void;
  /** 收到用户滚动（非程序滚动）触发的 scroll 事件后刷新阅读锚点（可透传 flushSync 前已采好的干净几何快照以零重排复用） */
  readonly onUserScrollSettled: (scrollMetrics?: {
    readonly scrollTop: number;
    readonly clientHeight: number;
    readonly didFlushScrollRender?: boolean;
  }) => void;
  /** 收到用户主动滚动意图（滚轮/触控/按键/滚动条）时清除上次程序写回回声标记 */
  readonly onUserScrollIntent: () => void;
  /** 编程式跳转写入新 scrollTop 前清除陈旧阅读锚点，避免 ResizeObserver 把视口拉回跳转前位置 */
  readonly clearReadingAnchor: () => void;
  /** 外部 nonAbsorbingResizeToken 递增时标记：立即清零缓冲并让下一次排版按 A5 禁止吸收；preserveScroll=true 时同步跳过该次贴底对齐（对齐基线 6072e9be6 第 2/3 层折叠展开） */
  readonly markNonAbsorbingChange: (options?: { readonly preserveScroll?: boolean }) => void;
  /** 会话重置或显式恢复完成后同步基线高度与阅读锚点（可指定优先锚定行 ID，避免上方未测量行变高顶跑刚居中的跳转目标） */
  readonly syncBaseline: (preferredAnchorRowId?: string | null) => void;
  /** 获取当前活跃阅读锚点（供虚拟化 rangeExtractor 在前插历史时保活锚点行） */
  readonly getReadingAnchor: () => ReadingRowAnchor | null;
  /** 获取当前锚定模式 */
  readonly getMode: () => TranscriptAnchorMode;
  /** 是否正处于 OPT-025 推栏运动锚定中 */
  readonly isInLayoutMotion: () => boolean;
  /** 本轮排版是否命中第 2/3 层明细展开 `preserveScroll`，供库自带跟随在当帧跳过贴底 */
  readonly isSkipFollowAlignActive: () => boolean;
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
  return Math.max(0, el.scrollHeight - shrinkBufferPx - readDockReservePx(el));
}

function readRowAnchorKey(child: Element): string | null {
  return child.getAttribute("data-row-key") || child.getAttribute("data-row-id") || child.getAttribute("data-item-id");
}

function findMountedRowMatching(listEl: HTMLElement, predicate: (child: HTMLElement) => boolean): HTMLElement | null {
  const children = listEl.children;
  for (let i = 0; i < children.length; i += 1) {
    const child = children[i];
    if (!(child instanceof HTMLElement) || !child.hasAttribute("data-index")) continue;
    if (predicate(child)) return child;
  }
  return null;
}

function findMountedRowByRawId(listEl: HTMLElement, rowId: string): HTMLElement | null {
  return findMountedRowMatching(listEl, child => child.getAttribute("data-row-id") === rowId);
}

function capturePreferredRowAnchor(
  scrollEl: HTMLElement | null,
  listEl: HTMLElement | null,
  preferredRowId?: string | null,
): { readonly anchor: ReadingRowAnchor | null; readonly matchedPreferred: boolean } {
  if (!scrollEl || !listEl) return { anchor: null, matchedPreferred: false };
  if (preferredRowId) {
    // 优先按会话内唯一的 data-row-key 精准匹配；兼容外部传入原始 item.id 时回退 data-row-id 并归一化为该行的唯一键。
    const preferredEl = findMountedRowById(listEl, preferredRowId) ?? findMountedRowByRawId(listEl, preferredRowId);
    if (preferredEl) {
      const scrollRect = scrollEl.getBoundingClientRect();
      return {
        anchor: {
          rowId: readRowAnchorKey(preferredEl) || preferredRowId,
          topOffsetPx: preferredEl.getBoundingClientRect().top - scrollRect.top,
        },
        matchedPreferred: true,
      };
    }
  }
  return { anchor: captureFirstVisibleRowAnchor(scrollEl, listEl), matchedPreferred: false };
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
    const rowId = readRowAnchorKey(child);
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
  return findMountedRowMatching(listEl, child => readRowAnchorKey(child) === rowId);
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
  const visibleHeight = Math.max(0, scrollEl.clientHeight - readDockReservePx(scrollEl));
  if (policy === "clear") {
    const res = controller.onContentResize({
      beforeContentHeight: afterHeight,
      afterContentHeight: afterHeight,
      clientHeight: visibleHeight,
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
    clientHeight: visibleHeight,
    allowAbsorb: true,
  });
  if (res.bufferChanged) {
    applyShrinkBuffer(scrollEl, res.shrinkBufferPx);
  }
}

/** 阅读模式下按文档流坐标系正交分离用户未结算滚动（S1 - S0）与上方排版位移（layoutDelta），返回更新后的锚点、锚点基准 scrollTop 与本次写入值 */
function reconcileReadingAnchor(
  scrollEl: HTMLElement,
  listEl: HTMLElement,
  controller: ScrollAnchorController,
  currentAnchor: ReadingRowAnchor | null,
  anchorScrollTop: number | null,
  hasNewlyMeasuredRows: boolean = false,
): { readonly nextAnchor: ReadingRowAnchor | null; readonly nextAnchorScrollTop: number | null; readonly writtenScrollTop: number | null } {
  const currentScrollTop = Math.max(0, scrollEl.scrollTop);
  if (!currentAnchor) {
    const captured = captureFirstVisibleRowAnchor(scrollEl, listEl);
    return { nextAnchor: captured, nextAnchorScrollTop: captured ? currentScrollTop : null, writtenScrollTop: null };
  }
  const anchorEl = findMountedRowById(listEl, currentAnchor.rowId);
  if (!anchorEl) {
    // 锚点行已卸载：改记当前第一条可见行，本次不修正 scrollTop
    const captured = captureFirstVisibleRowAnchor(scrollEl, listEl);
    return { nextAnchor: captured, nextAnchorScrollTop: captured ? currentScrollTop : null, writtenScrollTop: null };
  }
  const scrollRect = scrollEl.getBoundingClientRect();
  const anchorRect = anchorEl.getBoundingClientRect();
  const currentTopOffset = anchorRect.top - scrollRect.top;
  const userScrollDelta = anchorScrollTop !== null && Number.isFinite(anchorScrollTop) ? currentScrollTop - anchorScrollTop : 0;
  const hasUnsettledUserScroll = Math.abs(userScrollDelta) >= 1;
  if (hasUnsettledUserScroll && scrollRect.height > 0) {
    const expectedTopFromScroll = currentAnchor.topOffsetPx - userScrollDelta;
    const expectedBottomFromScroll = expectedTopFromScroll + anchorRect.height;
    const scrolledPastDownward = expectedBottomFromScroll <= 0.5;
    // 上滑跨页（如 PageUp / 快速滚轮）若同时挂载了上方未测高 overscan 行（hasNewlyMeasuredRows=true），旧锚点仍精准反映上方文档流膨胀量，必须先补偿再换锚。
    const scrolledPastUpward = expectedTopFromScroll >= scrollRect.height - 0.5 && !hasNewlyMeasuredRows;
    if (scrolledPastDownward || scrolledPastUpward) {
      const captured = captureFirstVisibleRowAnchor(scrollEl, listEl);
      return { nextAnchor: captured, nextAnchorScrollTop: captured ? currentScrollTop : null, writtenScrollTop: null };
    }
  }
  const layoutDelta = currentTopOffset - currentAnchor.topOffsetPx + userScrollDelta;
  if (Math.abs(layoutDelta) < 0.5) {
    if (hasUnsettledUserScroll) {
      const captured = captureFirstVisibleRowAnchor(scrollEl, listEl);
      return { nextAnchor: captured, nextAnchorScrollTop: captured ? currentScrollTop : null, writtenScrollTop: null };
    }
    return { nextAnchor: currentAnchor, nextAnchorScrollTop: anchorScrollTop ?? currentScrollTop, writtenScrollTop: null };
  }
  const maxScrollTop = Math.max(0, scrollEl.scrollHeight - scrollEl.clientHeight);
  const rawTarget = currentScrollTop + layoutDelta;
  const clampedTarget = Math.max(0, Math.min(maxScrollTop, rawTarget));
  const wasClamped = Math.abs(clampedTarget - rawTarget) > 0.5;
  const wrote = writeTranscriptScrollTop(scrollEl, clampedTarget, { controller, source: "reading-anchor" }).wrote;
  const settledScrollTop = Math.max(0, scrollEl.scrollTop);
  if (wasClamped || hasUnsettledUserScroll) {
    const captured = captureFirstVisibleRowAnchor(scrollEl, listEl);
    return {
      nextAnchor: captured,
      nextAnchorScrollTop: captured ? settledScrollTop : null,
      writtenScrollTop: wrote ? settledScrollTop : null,
    };
  }
  return {
    nextAnchor: currentAnchor,
    nextAnchorScrollTop: wrote ? settledScrollTop : (anchorScrollTop ?? settledScrollTop),
    writtenScrollTop: wrote ? settledScrollTop : null,
  };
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
  readonly readingAnchorScrollTop: number | null;
  readonly hasNewlyMeasuredRows: boolean;
  readonly absorbedShrink?: boolean;
  readonly onFollowReconcile?: () => void;
}): {
  readonly nextReadingAnchor: ReadingRowAnchor | null;
  readonly nextReadingAnchorScrollTop: number | null;
  readonly writtenScrollTop: number | null;
} {
  const { mode, scrollEl, listEl, controller, motionAnchor, readingAnchor, readingAnchorScrollTop, hasNewlyMeasuredRows, absorbedShrink, onFollowReconcile } =
    params;
  // W1：在 ResizeObserver 回调内同步修正 scrollTop（排版之后、绘制之前）
  if (mode === "motion") {
    if (motionAnchor) {
      alignCenterReadingAnchor(scrollEl, motionAnchor, controller);
      return { nextReadingAnchor: readingAnchor, nextReadingAnchorScrollTop: readingAnchorScrollTop, writtenScrollTop: scrollEl.scrollTop };
    }
    return { nextReadingAnchor: readingAnchor, nextReadingAnchorScrollTop: readingAnchorScrollTop, writtenScrollTop: null };
  }

  if (mode === "follow") {
    // 阶段 3 第 1 条（路线 a）：跟底写入由 @tanstack/virtual-core 3.21 的 anchorTo:"end"/followOnAppend/scrollToEnd 承担；
    // 执行器仅在浏览器被动向下钳位且实际已贴底（<= 1px）时同步坐标基准；
    // 若 scrollTop 被挤小且明显离底（如非用户 layoutClamp 归零后容器恢复高度，或 4-9 P-1 刚垫入 --messages-shrink-buffer 恢复总高），
    // 必须在 onLayoutSettled（followGlide）之前同帧写回底边，避免 followGlide 误把下一拍写底当成内容增长播放整表下滑反弹。
    const settledTop = Math.max(0, scrollEl.scrollTop);
    const maxTop = Math.max(0, scrollEl.scrollHeight - scrollEl.clientHeight);
    if (Math.abs(settledTop - maxTop) <= 1) {
      if (syncControllerClampedScrollTop(controller, settledTop)) {
        return { nextReadingAnchor: readingAnchor, nextReadingAnchorScrollTop: readingAnchorScrollTop, writtenScrollTop: settledTop };
      }
      return { nextReadingAnchor: readingAnchor, nextReadingAnchorScrollTop: readingAnchorScrollTop, writtenScrollTop: null };
    }
    const prevTop = controller.getLastScrollTop?.() ?? null;
    if ((absorbedShrink === true || (prevTop !== null && settledTop < prevTop - 0.5)) && maxTop - settledTop >= 1) {
      onFollowReconcile?.();
    }
    return { nextReadingAnchor: readingAnchor, nextReadingAnchorScrollTop: readingAnchorScrollTop, writtenScrollTop: null };
  }

  if (listEl) {
    const aligned = reconcileReadingAnchor(scrollEl, listEl, controller, readingAnchor, readingAnchorScrollTop, hasNewlyMeasuredRows);
    return {
      nextReadingAnchor: aligned.nextAnchor,
      nextReadingAnchorScrollTop: aligned.nextAnchorScrollTop,
      writtenScrollTop: aligned.writtenScrollTop,
    };
  }
  return { nextReadingAnchor: readingAnchor, nextReadingAnchorScrollTop: readingAnchorScrollTop, writtenScrollTop: null };
}

function bindObserverContainerTargets(params: {
  readonly ro: ResizeObserver | null;
  readonly scrollEl: HTMLElement | null;
  readonly listEl: HTMLElement | null;
  readonly prevScrollEl: HTMLElement | null;
  readonly prevListEl: HTMLElement | null;
  readonly prevTopSpacerEl: HTMLElement | null;
  readonly observedRows: ReadonlySet<HTMLElement>;
}): {
  readonly observedScrollEl: HTMLElement | null;
  readonly observedListEl: HTMLElement | null;
  readonly observedTopSpacerEl: HTMLElement | null;
} {
  const { ro, scrollEl, listEl, prevScrollEl, prevListEl, prevTopSpacerEl, observedRows } = params;
  const topSpacerEl = listEl?.querySelector<HTMLElement>(':scope > [data-role="transcript-spacer"][data-edge="top"]') ?? null;
  const observedScrollEl = syncObservedElement(ro, prevScrollEl, scrollEl);
  const observedListEl = syncObservedElement(ro, prevListEl, listEl);
  const observedTopSpacerEl = syncObservedElement(ro, prevTopSpacerEl, topSpacerEl);
  for (const rowEl of observedRows) {
    if (rowEl.isConnected) {
      ro?.observe(rowEl);
    }
  }
  return { observedScrollEl, observedListEl, observedTopSpacerEl };
}

interface CollapsedHeightSnapshot {
  readonly scrollTop: number;
  readonly autoFollow: boolean;
  readonly readingAnchor: ReadingRowAnchor | null;
}

/**
 * 按 LP-0149 处理非切页容器高度归零与恢复：
 * 1) clientHeight <= 0 时冻结原 scrollTop / autoFollow / readingAnchor 并跳过本次排版修正；
 * 2) 恢复正常高度时若是阅读态，立即写回原 scrollTop 并保留阅读锚点，不因浏览器隐藏归零而丢位置。
 */
function handleCollapsedHeightTransition(params: {
  readonly scrollEl: HTMLElement;
  readonly listEl: HTMLElement | null;
  readonly controller: ScrollAnchorController;
  readonly readingAnchor: ReadingRowAnchor | null;
  readonly lastKnownScrollTop: number;
  readonly snapshot: CollapsedHeightSnapshot | null;
}): {
  readonly handled: boolean;
  readonly nextSnapshot: CollapsedHeightSnapshot | null;
  readonly nextReadingAnchor: ReadingRowAnchor | null;
  readonly writtenScrollTop: number | null;
} {
  const { scrollEl, listEl, controller, readingAnchor, lastKnownScrollTop, snapshot } = params;
  if (scrollEl.clientHeight <= 0) {
    if (snapshot) {
      return { handled: true, nextSnapshot: snapshot, nextReadingAnchor: readingAnchor, writtenScrollTop: null };
    }
    const savedTop = scrollEl.scrollTop > 0 ? scrollEl.scrollTop : lastKnownScrollTop;
    return {
      handled: true,
      nextSnapshot: {
        scrollTop: Math.max(0, savedTop),
        autoFollow: controller.getState().autoFollow,
        readingAnchor,
      },
      nextReadingAnchor: readingAnchor,
      writtenScrollTop: null,
    };
  }
  if (!snapshot) {
    return { handled: false, nextSnapshot: null, nextReadingAnchor: readingAnchor, writtenScrollTop: null };
  }
  if (!snapshot.autoFollow) {
    const wrote = writeTranscriptScrollTop(scrollEl, snapshot.scrollTop, { controller, source: "collapsed-restore" }).wrote;
    const nextAnchor = snapshot.readingAnchor ?? captureFirstVisibleRowAnchor(scrollEl, listEl);
    return {
      handled: true,
      nextSnapshot: null,
      nextReadingAnchor: nextAnchor,
      writtenScrollTop: wrote ? scrollEl.scrollTop : null,
    };
  }
  return { handled: false, nextSnapshot: null, nextReadingAnchor: readingAnchor, writtenScrollTop: null };
}

interface LayoutMotionCoordinatorDeps {
  readonly controller: ScrollAnchorController;
  readonly getScrollEl: () => HTMLElement | null;
  readonly getListEl: () => HTMLElement | null;
  readonly clearShrinkBufferImmediate: (scrollEl: HTMLElement) => void;
  readonly syncMeasuredBaselines: (scrollEl: HTMLElement, listEl: HTMLElement | null) => void;
  readonly onProgrammaticScrollWritten: (scrollTop: number) => void;
  readonly onEnterLayoutMotion?: () => void;
  readonly onExitLayoutMotion?: () => void;
  readonly onFollowReconcile?: () => void;
  readonly onCancelFollowGlide?: (reset?: boolean) => void;
  readonly refreshReadingAnchor: (preferredAnchorRowId?: string | null) => void;
  readonly markPostMotionNonAbsorb: (value: boolean) => void;
}

/**
 * UI-050（4.1-3）：推栏起点优先消费单槽已登记的被点击目标锚点（`{ mode: "target" }`），
 * 未登记时 100% 保持原 OPT-025 `captureCenterReadingAnchor` 不变。
 */
function captureLayoutMotionAnchor(scrollEl: HTMLElement, listEl: HTMLElement | null, isAutoFollowing: boolean): CenterReadingAnchor | null {
  const stagedTarget = consumeStagedLayoutMotionTarget(scrollEl, listEl);
  if (stagedTarget) return stagedTarget;
  return captureCenterReadingAnchor(scrollEl, listEl, { isAutoFollowing });
}

/**
 * UI-050（4.1-3）：推栏解冻终态对齐后（早于 `onExitLayoutMotion` 恢复虚拟器跟底前）执行收尾防吸底脱附：
 * 当本次推栏命中被点击目标锚点（`mode === "target"`）且终态离底 `> 4px` 时脱离 `autoFollow`，并返回目标所属消息行标识供唯一一次 `refreshReadingAnchor` 锁定。
 */
function reconcilePostTargetLayoutMotion(
  scrollEl: HTMLElement,
  snapshot: CenterReadingAnchor | null,
  wasInMotion: boolean,
  controller: ScrollAnchorController,
): string | null {
  if (!wasInMotion || snapshot?.mode !== "target") return null;
  const maxScrollTop = Math.max(0, scrollEl.scrollHeight - scrollEl.clientHeight);
  if (maxScrollTop - scrollEl.scrollTop > 4 && controller.getState().autoFollow) {
    controller.onUserScrollIntent("up");
    // UI-050(REG-1)：脱离 autoFollow 后同步刷新「回到底部」圆钮显隐（离底 > 100px 立即显现，避免无新 scroll 事件时按钮丢失）。
    controller.syncJumpToBottomVisibility({
      scrollTop: scrollEl.scrollTop,
      scrollHeight: scrollEl.scrollHeight,
      clientHeight: scrollEl.clientHeight,
    });
  }
  if (controller.getState().autoFollow) return null;
  const rowKey = snapshot.msgEl?.getAttribute("data-row-key");
  return (rowKey && rowKey.length > 0 ? rowKey : null) ?? snapshot.msgEl?.getAttribute("data-row-id") ?? snapshot.msgEl?.getAttribute("data-item-id") ?? null;
}

/** 推栏运动阶段（W2）锚点协调子控制器，从 createTranscriptAnchorExecutor 拆分以保持主执行器紧凑清晰。 */
function createLayoutMotionCoordinator(deps: LayoutMotionCoordinatorDeps) {
  let active = false;
  let anchor: CenterReadingAnchor | null = null;

  const beginLayoutMotion = (): { readonly anchorEl: HTMLElement | null } => {
    const scrollEl = deps.getScrollEl();
    const listEl = deps.getListEl();
    active = true;
    deps.onCancelFollowGlide?.(false);
    deps.onEnterLayoutMotion?.();
    deps.markPostMotionNonAbsorb(false);
    if (scrollEl) {
      deps.clearShrinkBufferImmediate(scrollEl);
      anchor = captureLayoutMotionAnchor(scrollEl, listEl, deps.controller.getState().autoFollow);
    } else {
      anchor = null;
    }
    return { anchorEl: anchor?.msgEl ?? null };
  };

  const alignLayoutMotion = () => {
    if (!active || !anchor) return;
    const scrollEl = deps.getScrollEl();
    if (!scrollEl || !scrollEl.isConnected) return;
    // W2：推栏开始冻结后同步对齐一次
    alignCenterReadingAnchor(scrollEl, anchor, deps.controller);
    deps.onProgrammaticScrollWritten(scrollEl.scrollTop);
    deps.syncMeasuredBaselines(scrollEl, deps.getListEl());
  };

  const endLayoutMotion = () => {
    const scrollEl = deps.getScrollEl();
    const listEl = deps.getListEl();
    const snapshot = anchor;
    const wasInMotion = active;
    active = false;
    anchor = null;
    deps.markPostMotionNonAbsorb(true);
    let preferredRowId: string | null = null;
    if (scrollEl && scrollEl.isConnected) {
      deps.clearShrinkBufferImmediate(scrollEl);
      if (wasInMotion && snapshot) {
        // W2：推栏结束解冻后同步对齐一次
        alignCenterReadingAnchor(scrollEl, snapshot, deps.controller);
        deps.onProgrammaticScrollWritten(scrollEl.scrollTop);
        preferredRowId = reconcilePostTargetLayoutMotion(scrollEl, snapshot, wasInMotion, deps.controller);
      } else if (deps.controller.getState().autoFollow) {
        deps.onFollowReconcile?.();
      }
      deps.syncMeasuredBaselines(scrollEl, listEl);
    }
    deps.onExitLayoutMotion?.();
    // 退出推栏模式后唯一一次重新记录阅读锚点（目标推栏离底脱附时优先锚定目标消息行）
    deps.refreshReadingAnchor(preferredRowId);
  };

  const cancelLayoutMotion = () => {
    if (!active) return;
    active = false;
    anchor = null;
    deps.onCancelFollowGlide?.(false);
    deps.markPostMotionNonAbsorb(true);
    deps.onExitLayoutMotion?.();
    deps.refreshReadingAnchor();
  };

  const reset = () => {
    active = false;
    anchor = null;
  };

  return {
    isActive: () => active,
    getAnchor: () => anchor,
    beginLayoutMotion,
    alignLayoutMotion,
    endLayoutMotion,
    cancelLayoutMotion,
    reset,
  };
}

/**
 * 计算将目标元素垂直居中到滚动容器视口内的钳位 scrollTop。
 * 供虚拟滚动目标定位与单测共用，确保贴顶/贴底钳位和居中误差判定单源一致。
 */
export function computeCenteredScrollTopForElement(scrollEl: HTMLElement, targetEl: HTMLElement): number {
  const scrollRect = scrollEl.getBoundingClientRect();
  const targetRect = targetEl.getBoundingClientRect();
  const visibleHeight = Math.max(0, scrollRect.height - readDockReservePx(scrollEl));
  const centerDelta = targetRect.top + targetRect.height / 2 - (scrollRect.top + visibleHeight / 2);
  const maxScrollTop = Math.max(0, scrollEl.scrollHeight - scrollEl.clientHeight);
  return Math.max(0, Math.min(maxScrollTop, scrollEl.scrollTop + centerDelta));
}

export interface MountedRowHeightEntry {
  readonly height: number;
  readonly absorbable: boolean;
  readonly role?: "assistant" | "activity";
  readonly turnKey?: string;
  readonly index?: number;
  /** 本帧由流式 assistant 原地转为定态但仍留在 DOM 中时，零重排沿用上一帧高度供下一帧真实卸载收编进 activity 时吸收（4-9 P-1 / R2） */
  readonly consolidationCandidate?: boolean;
}

const NON_ABSORBABLE_ROW_KEY_RE = /(?::|-)(?:activity|pending-thinking|edited-files|turn-plan)(?:$|-|:)/;
const ACTIVITY_ROW_KEY_RE = /(?::|-)(?:activity|pending-thinking)(?:$|-|:)/;
const NON_ABSORBABLE_ROW_DOM_SELECTOR = '.activity-group, .command-group, .thinking-group, [data-role="edited-files-summary-card"], [data-role="turn-plan"]';

/**
 * 阶段 1（1-4 ① / 1-6）：判定已挂载行是否允许将自身高度回缩吸收进底部收缩缓冲。
 * 底部留白只计算正在输出的那条助手回复自己变矮的部分；过程步骤、思考提示、文件改动卡、任务清单、用户消息及非流式行均不计入。
 */
function isAbsorbableStreamingReplyRow(child: HTMLElement, key: string): boolean {
  const role = child.getAttribute("data-row-role");
  const streaming = child.getAttribute("data-row-streaming");
  if (role) {
    return role === "assistant" && streaming === "true";
  }
  if (streaming === "false") return false;
  if (NON_ABSORBABLE_ROW_KEY_RE.test(key)) return false;
  if (typeof child.querySelector === "function" && child.querySelector(NON_ABSORBABLE_ROW_DOM_SELECTOR)) {
    return false;
  }
  return true;
}

function isMountedActivityRow(child: HTMLElement, key: string): boolean {
  const role = child.getAttribute("data-row-role");
  if (role) return role === "activity";
  if (ACTIVITY_ROW_KEY_RE.test(key)) return true;
  return typeof child.querySelector === "function" && Boolean(child.querySelector(".activity-group"));
}

function readMountedRowTurnKey(child: HTMLElement): string {
  const turnId = child.getAttribute("data-turn-id")?.trim();
  return turnId ? `turn:${turnId}` : "__unscoped__";
}

function readMountedRowHeightPx(child: HTMLElement): number {
  if (typeof child.getBoundingClientRect === "function") {
    const rectH = child.getBoundingClientRect().height;
    if (Number.isFinite(rectH) && rectH > 0) return rectH;
  }
  if (typeof child.offsetHeight === "number" && Number.isFinite(child.offsetHeight) && child.offsetHeight > 0) {
    return child.offsetHeight;
  }
  return 0;
}

interface MountedRowsSnapshot {
  readonly rows: Map<string, MountedRowHeightEntry>;
  readonly mountedKeys: Set<string>;
}

function readMountedRowsSnapshot(
  listEl: HTMLElement | null,
  isStreamingOrRunning: boolean,
  prevRows?: ReadonlyMap<string, MountedRowHeightEntry>,
): MountedRowsSnapshot {
  const rows = new Map<string, MountedRowHeightEntry>();
  const mountedKeys = new Set<string>();
  if (!listEl || !isStreamingOrRunning) return { rows, mountedKeys };
  const children = listEl.children;
  for (let i = 0; i < children.length; i += 1) {
    const child = children[i];
    if (!(child instanceof HTMLElement)) continue;
    if (!child.hasAttribute("data-index")) continue;
    const key = readRowAnchorKey(child) ?? child.getAttribute("data-index") ?? "";
    if (!key) continue;
    // 零额外布局读取记录全部仍在 DOM 中挂载的行键，防止 isStreamingOrRunning 期间原地定态完成的 assistant 行被误判为“已卸载流式行”。
    mountedKeys.add(key);
    const rawIdx = Number(child.getAttribute("data-index"));
    const index = Number.isFinite(rawIdx) ? rawIdx : undefined;
    // 仅在流式运行期记录流式助手回复行与同轮活动组行（4-9 / OPT-049 P-1），避免冷打开与静止历史首帧对全部挂载行测高触发强制回流。
    if (isAbsorbableStreamingReplyRow(child, key)) {
      rows.set(key, {
        height: readMountedRowHeightPx(child),
        absorbable: true,
        role: "assistant",
        turnKey: readMountedRowTurnKey(child),
        index,
      });
      continue;
    }
    if (isMountedActivityRow(child, key)) {
      rows.set(key, {
        height: readMountedRowHeightPx(child),
        absorbable: false,
        role: "activity",
        turnKey: readMountedRowTurnKey(child),
        index,
      });
      continue;
    }
    // 若上一帧为同轮流式 assistant 行（或候选行）且本帧仅原地转定态（仍挂载于 DOM），零重排沿用上一帧高度，
    // 确保本帧因 curMountedKeys.has(key) 返回 0（不误垫缓冲），而下一帧若真正被卸载收编进 activity 时仍可完整吸收（R2）。
    const prevEntry = prevRows?.get(key);
    if (prevEntry && (prevEntry.absorbable || prevEntry.consolidationCandidate) && (prevEntry.role ?? "assistant") === "assistant") {
      rows.set(key, {
        height: prevEntry.height,
        absorbable: false,
        role: "assistant",
        turnKey: prevEntry.turnKey ?? readMountedRowTurnKey(child),
        index,
        consolidationCandidate: true,
      });
    }
  }
  return { rows, mountedKeys };
}

function computeSameRowStreamingShrinkPx(prevRows: ReadonlyMap<string, MountedRowHeightEntry>, curRows: ReadonlyMap<string, MountedRowHeightEntry>): number {
  let shrinkPx = 0;
  for (const [key, prev] of prevRows) {
    if (!prev.absorbable) continue;
    const current = curRows.get(key);
    if (!current || !current.absorbable) continue;
    const diff = prev.height - current.height;
    if (diff > 0) shrinkPx += diff;
  }
  return shrinkPx;
}

/**
 * 阶段 4（4-9 / OPT-049 P-1）：模块级独立纯函数，计算“流式独立 assistant 行（带底栏占位约 36px）
 * 因后续工具到达卸载并收编进同轮新增或增长的 activity 行”所引起的净减高。
 * 严格防护：
 * 1) 脱附阅读态（isAutoFollow === false）或向上滚动（scrolledUp === true）绝不吸收；
 * 2) 被卸载行的 data-index 若小于当前挂载最小 data-index（滚动移出顶部 overscan），绝不当作收编；
 * 3) 同轮已有 activity 仅微增（< 被卸载长助手行高度的 40% 且非新增 activity）时，排除视口滚出长助手行的误判；
 * 4) 绝不吸收轮末自动折叠、手动折行/Mermaid、调宽或切会话减高。
 */
function computeWaveConsolidationShrinkResult(
  prevRows: ReadonlyMap<string, MountedRowHeightEntry>,
  curRows: ReadonlyMap<string, MountedRowHeightEntry>,
  options: { readonly isAutoFollow?: boolean; readonly scrolledUp?: boolean; readonly curMountedKeys?: ReadonlySet<string> } = {},
): { readonly shrinkPx: number; readonly consolidatedTurnKeys: ReadonlySet<string> } {
  const emptyTurns = new Set<string>();
  if (options.isAutoFollow === false || options.scrolledUp === true) {
    return { shrinkPx: 0, consolidatedTurnKeys: emptyTurns };
  }
  if (prevRows.size === 0 || curRows.size === 0) {
    return { shrinkPx: 0, consolidatedTurnKeys: emptyTurns };
  }
  let minCurIndex: number | null = null;
  for (const cur of curRows.values()) {
    if (typeof cur.index === "number" && Number.isFinite(cur.index)) {
      if (minCurIndex === null || cur.index < minCurIndex) minCurIndex = cur.index;
    }
  }
  const unmountedAssistantByTurn = new Map<string, { height: number; maxIndex: number | null }>();
  for (const [key, prev] of prevRows) {
    if ((!prev.absorbable && !prev.consolidationCandidate) || (prev.role ?? "assistant") !== "assistant" || prev.height <= 0) continue;
    // 若该行仍挂载于 DOM（含原地从 streaming="true" 转为定态 "false"），绝非被活动组收编卸载
    if (curRows.has(key) || options.curMountedKeys?.has(key)) continue;
    // 被虚拟窗口滚出顶部 overscan 卸载的助手行（index < minCurIndex）绝非收编
    if (typeof prev.index === "number" && Number.isFinite(prev.index) && minCurIndex !== null && prev.index < minCurIndex) {
      continue;
    }
    const turnKey = prev.turnKey ?? "__unscoped__";
    const acc = unmountedAssistantByTurn.get(turnKey) ?? { height: 0, maxIndex: null };
    acc.height += prev.height;
    if (typeof prev.index === "number" && Number.isFinite(prev.index)) {
      acc.maxIndex = acc.maxIndex === null ? prev.index : Math.max(acc.maxIndex, prev.index);
    }
    unmountedAssistantByTurn.set(turnKey, acc);
  }
  if (unmountedAssistantByTurn.size === 0) {
    return { shrinkPx: 0, consolidatedTurnKeys: emptyTurns };
  }

  let shrinkPx = 0;
  const consolidatedTurnKeys = new Set<string>();
  for (const [turnKey, unmounted] of unmountedAssistantByTurn) {
    const unmountedHeight = unmounted.height;
    let prevActivityHeight = 0;
    let maxPrevActivityIndex: number | null = null;
    for (const prev of prevRows.values()) {
      if (prev.role === "activity" && (prev.turnKey ?? "__unscoped__") === turnKey) {
        prevActivityHeight += prev.height;
        if (typeof prev.index === "number" && Number.isFinite(prev.index)) {
          maxPrevActivityIndex = maxPrevActivityIndex === null ? prev.index : Math.max(maxPrevActivityIndex, prev.index);
        }
      }
    }
    let curActivityHeight = 0;
    let curActivityCount = 0;
    let hasNewActivityKey = false;
    for (const [key, cur] of curRows) {
      if (cur.role !== "activity" || (cur.turnKey ?? "__unscoped__") !== turnKey) continue;
      curActivityCount += 1;
      curActivityHeight += cur.height;
      if (!prevRows.has(key)) hasNewActivityKey = true;
    }
    if (curActivityCount === 0) continue;
    const activityGrowth = curActivityHeight - prevActivityHeight;
    // 同轮已有折叠态活动组吸收紧随其后的次波流式独立说明：需在明确跟底态且 index 位于已有 activity 之后
    const foldedActivityConsolidation =
      options.isAutoFollow === true &&
      !hasNewActivityKey &&
      activityGrowth === 0 &&
      unmounted.maxIndex !== null &&
      maxPrevActivityIndex !== null &&
      unmounted.maxIndex > maxPrevActivityIndex;
    if (!hasNewActivityKey && activityGrowth <= 0 && !foldedActivityConsolidation) continue;
    // 已有活动组仅微增（< 被卸载长助手行高度 40%）但长助手行（>120px）整体消失，属于滚出视口而非正文转入活动组收编
    if (!hasNewActivityKey && !foldedActivityConsolidation && unmountedHeight > 120 && activityGrowth < unmountedHeight * 0.4) {
      continue;
    }
    const netTurnShrink = foldedActivityConsolidation
      ? unmountedHeight
      : Math.min(unmountedHeight, Math.max(0, prevActivityHeight + unmountedHeight - curActivityHeight));
    if (netTurnShrink > 0) {
      shrinkPx += netTurnShrink;
      consolidatedTurnKeys.add(turnKey);
    }
  }
  return { shrinkPx, consolidatedTurnKeys };
}

/**
 * 计算本次排版变矮中允许吸收进底部留白的高度差（阶段 1 1-4 ① / 1-6 + 阶段 4 4-9 / OPT-049 P-1）：
 * 统计前后均挂载在 DOM 中的流式助手回复行自身变矮，以及流式独立 assistant 行收编进同轮 activity 行的净减高，
 * 继续排除轮末过程步骤自动折叠、思考提示/文件改动卡收起、手动切换及屏幕外虚拟占位估算高度变化。
 */
export function computeAbsorbableStreamingShrinkPx(
  prevRows: ReadonlyMap<string, MountedRowHeightEntry>,
  curRows: ReadonlyMap<string, MountedRowHeightEntry>,
  options: { readonly isAutoFollow?: boolean; readonly scrolledUp?: boolean; readonly curMountedKeys?: ReadonlySet<string> } = {},
): number {
  return computeSameRowStreamingShrinkPx(prevRows, curRows) + computeWaveConsolidationShrinkResult(prevRows, curRows, options).shrinkPx;
}

interface AnchorResizeRuntimeState {
  prevContainerWidth: number;
  prevListWidth: number;
  prevRealContentHeight: number;
  prevMountedRows: Map<string, MountedRowHeightEntry>;
  pendingPostMotionNonAbsorb: boolean;
  pendingNonAbsorbingLayout: boolean;
  pendingSkipFollowAlign: boolean;
  skipFollowAlignActive: boolean;
  readingAnchor: ReadingRowAnchor | null;
  readingAnchorScrollTop: number | null;
  readingAnchorIsNavTarget: boolean;
  readingAnchorPendingRefresh: boolean;
  lastProgrammaticScrollTop: number | null;
  lastKnownScrollTop: number;
  collapsedHeightSnapshot: CollapsedHeightSnapshot | null;
}

function syncJumpButtonAfterResize(scrollEl: HTMLElement, controller: TranscriptAnchorExecutorOptions["controller"]): void {
  if (scrollEl.clientHeight <= 0) return;
  controller.syncJumpToBottomVisibility?.({
    scrollTop: scrollEl.scrollTop,
    scrollHeight: scrollEl.scrollHeight,
    clientHeight: scrollEl.clientHeight,
  });
}

function processTranscriptResizeEntries(params: {
  readonly entries: readonly ResizeObserverEntry[];
  readonly state: AnchorResizeRuntimeState;
  readonly measuredRows: WeakSet<Element>;
  readonly controller: TranscriptAnchorExecutorOptions["controller"];
  readonly getScrollEl: TranscriptAnchorExecutorOptions["getScrollEl"];
  readonly getListEl: TranscriptAnchorExecutorOptions["getListEl"];
  readonly getRuntimeContext: TranscriptAnchorExecutorOptions["getRuntimeContext"];
  readonly onWidthChanged?: () => void;
  readonly onScrollTopWritten?: (scrollTop: number) => void;
  readonly onProgrammaticNavResize?: (scrollEl: HTMLElement) => void;
  readonly onFollowReconcile?: () => void;
  readonly onLayoutSettled?: (
    scrollEl: HTMLElement,
    listEl: HTMLElement | null,
    info: { readonly isManualNonAbsorb: boolean; readonly inLayoutMotion: boolean; readonly absorbedShrink?: boolean },
  ) => void;
  readonly onCancelFollowGlide?: (reset?: boolean) => void;
  readonly applyShrinkBuffer: (scrollEl: HTMLElement, shrinkBufferPx: number) => void;
  readonly isMotionActive: () => boolean;
  readonly getMotionAnchor: () => CenterReadingAnchor | null;
  readonly getMode: () => TranscriptAnchorMode;
}): void {
  const {
    entries,
    state,
    measuredRows,
    controller,
    getScrollEl,
    getListEl,
    getRuntimeContext,
    onWidthChanged,
    onScrollTopWritten,
    onProgrammaticNavResize,
    onFollowReconcile,
    onLayoutSettled,
    onCancelFollowGlide,
    applyShrinkBuffer,
  } = params;
  const scrollEl = getScrollEl();
  const listEl = getListEl();
  if (!scrollEl || !scrollEl.isConnected) return;

  const collapseRes = handleCollapsedHeightTransition({
    scrollEl,
    listEl,
    controller,
    readingAnchor: state.readingAnchor,
    lastKnownScrollTop: state.lastKnownScrollTop,
    snapshot: state.collapsedHeightSnapshot,
  });
  state.collapsedHeightSnapshot = collapseRes.nextSnapshot;
  state.readingAnchor = collapseRes.nextReadingAnchor;
  if (collapseRes.handled && scrollEl.clientHeight > 0) {
    state.readingAnchorScrollTop = state.readingAnchor ? Math.max(0, scrollEl.scrollTop) : null;
  }
  if (collapseRes.writtenScrollTop !== null) {
    state.lastProgrammaticScrollTop = collapseRes.writtenScrollTop;
    state.lastKnownScrollTop = collapseRes.writtenScrollTop;
    onScrollTopWritten?.(collapseRes.writtenScrollTop);
  }
  if (collapseRes.handled) {
    if (scrollEl.clientHeight <= 0) {
      onCancelFollowGlide?.(true);
    }
    if (scrollEl.clientHeight > 0) {
      const { itemCount, isStreamingOrRunning } = getRuntimeContext();
      if (scrollEl.clientWidth > 0) state.prevContainerWidth = scrollEl.clientWidth;
      if (listEl && listEl.clientWidth > 0) state.prevListWidth = listEl.clientWidth;
      state.prevRealContentHeight = readRealContentHeight(scrollEl, controller.getState().shrinkBufferPx, itemCount);
      state.prevMountedRows = readMountedRowsSnapshot(listEl, isStreamingOrRunning).rows;
    }
    return;
  }

  const newlyMeasuredTargets: HTMLElement[] = [];
  for (const entry of entries) {
    const target = entry.target as HTMLElement | null | undefined;
    if (target && typeof target.hasAttribute === "function" && target.hasAttribute("data-index") && !measuredRows.has(target)) {
      newlyMeasuredTargets.push(target);
    }
  }
  const hasNewlyMeasuredRows = detectNewlyMeasuredRows(entries, measuredRows);
  const { itemCount, isStreamingOrRunning } = getRuntimeContext();
  const containerWidth = scrollEl.clientWidth;
  const listWidth = listEl ? listEl.clientWidth : 0;
  const widthChanged =
    (state.prevContainerWidth > 0 && Math.abs(containerWidth - state.prevContainerWidth) >= 1) ||
    (state.prevListWidth > 0 && listWidth > 0 && Math.abs(listWidth - state.prevListWidth) >= 1);

  if (containerWidth > 0) state.prevContainerWidth = containerWidth;
  if (listWidth > 0) state.prevListWidth = listWidth;
  if (widthChanged) onWidthChanged?.();

  const beforeHeight = state.prevRealContentHeight;
  const afterHeight = readRealContentHeight(scrollEl, controller.getState().shrinkBufferPx, itemCount);
  state.prevRealContentHeight = afterHeight;

  const isAutoFollow = controller.getState().autoFollow === true;
  // 浏览器在流式内容净减高（afterHeight < beforeHeight）时会先将 scrollTop 向下钳位 (beforeHeight - afterHeight) 再触发 ResizeObserver；
  // 仅当 scrollTop 下降量显著超出本次减高钳位差值时才视为真实向上滚动，防止把跟底态浏览器钳位误判为上滚而扼杀 4-9 P-1 收编吸收。
  const heightClampDropPx = afterHeight < beforeHeight ? beforeHeight - afterHeight : 0;
  const scrolledUp = scrollEl.scrollTop < state.lastKnownScrollTop - heightClampDropPx - 2;
  const curMountedSnapshot = readMountedRowsSnapshot(listEl, isStreamingOrRunning, state.prevMountedRows);
  const curMountedRows = curMountedSnapshot.rows;
  const waveConsolidation =
    afterHeight < beforeHeight
      ? computeWaveConsolidationShrinkResult(state.prevMountedRows, curMountedRows, {
          isAutoFollow,
          scrolledUp,
          curMountedKeys: curMountedSnapshot.mountedKeys,
        })
      : { shrinkPx: 0, consolidatedTurnKeys: new Set<string>() };
  const waveConsolidationShrink = waveConsolidation.shrinkPx;
  const absorbableShrink = afterHeight < beforeHeight ? computeSameRowStreamingShrinkPx(state.prevMountedRows, curMountedRows) + waveConsolidationShrink : 0;
  state.prevMountedRows = curMountedRows;
  const effectiveBeforeHeight = afterHeight < beforeHeight ? afterHeight + Math.min(beforeHeight - afterHeight, absorbableShrink) : beforeHeight;

  // 仅当本次新测量到的行全部属于触发收编的同轮 activity 行时放行 hasNewlyMeasuredRows，绝不压制无关新行的安全守卫。
  const newlyMeasuredAreConsolidationOnly =
    waveConsolidationShrink > 0 &&
    newlyMeasuredTargets.length > 0 &&
    newlyMeasuredTargets.every(el => {
      const k = readRowAnchorKey(el) ?? el.getAttribute("data-index") ?? "";
      return isMountedActivityRow(el, k) && waveConsolidation.consolidatedTurnKeys.has(readMountedRowTurnKey(el));
    });

  const policy = decideShrinkBufferPolicy({
    hasItems: itemCount > 0,
    widthChanged,
    inLayoutMotion: params.isMotionActive(),
    isPostLayoutMotionAlign: state.pendingPostMotionNonAbsorb,
    nonAbsorbingTokenTriggered: state.pendingNonAbsorbingLayout,
    hasNewlyMeasuredRows: hasNewlyMeasuredRows && !newlyMeasuredAreConsolidationOnly,
    isStreamingOrRunning,
  });
  const isManualNonAbsorb = state.pendingNonAbsorbingLayout;
  state.pendingPostMotionNonAbsorb = false;
  state.pendingNonAbsorbingLayout = false;
  const skipFollowAlign = state.pendingSkipFollowAlign;
  state.pendingSkipFollowAlign = false;
  // 本次回调若为第 2/3 层 preserveScroll 触发，保持 skipFollowAlignActive 供紧随其后的 TanStack RO 跳过跟底；
  // 下一次常规内容/尺寸变化回调到来时自动复位为 false，恢复库自带跟底。
  state.skipFollowAlignActive = skipFollowAlign;

  settleShrinkBufferByPolicy(scrollEl, controller, policy, effectiveBeforeHeight, afterHeight, applyShrinkBuffer);

  // 编程式跳转保护期内（如用户消息导航 / 引用跳转 / 远端 turnsAround 窗口替换后）：
  // - 若尚未锁定目标锚点（readingAnchorIsNavTarget === false），清除跳转前陈旧 readingAnchor 并交由 onProgrammaticNavResize 推进收敛；
  // - 若目标已居中到位并通过 syncBaseline(targetRowId) 锁定，保留并继续走 reconcileReadingAnchor 确保目标纹丝不动。
  const mode = params.getMode();
  if (mode === "follow" && skipFollowAlign) {
    syncJumpButtonAfterResize(scrollEl, controller);
    state.lastKnownScrollTop = Math.max(0, scrollEl.scrollTop);
    return;
  }
  if (mode === "reading" && controller.isProgrammaticNavigationActive() && !state.readingAnchorIsNavTarget) {
    state.readingAnchor = null;
    state.readingAnchorScrollTop = null;
    state.lastProgrammaticScrollTop = null;
    onProgrammaticNavResize?.(scrollEl);
    syncJumpButtonAfterResize(scrollEl, controller);
    state.lastKnownScrollTop = Math.max(0, scrollEl.scrollTop);
    return;
  }

  const absorbedShrink = policy === "absorb" && afterHeight < beforeHeight && absorbableShrink > 0;
  const aligned = applyPostResizeAnchorAlignment({
    mode,
    scrollEl,
    listEl,
    controller,
    motionAnchor: params.getMotionAnchor(),
    readingAnchor: state.readingAnchor,
    readingAnchorScrollTop: state.readingAnchorScrollTop,
    hasNewlyMeasuredRows,
    absorbedShrink,
    onFollowReconcile,
  });
  state.readingAnchor = aligned.nextReadingAnchor;
  state.readingAnchorScrollTop = aligned.nextReadingAnchorScrollTop;
  state.readingAnchorPendingRefresh = false;
  if (aligned.writtenScrollTop !== null) {
    state.lastProgrammaticScrollTop = aligned.writtenScrollTop;
    onScrollTopWritten?.(aligned.writtenScrollTop);
  }
  // 跟随模式下锚定执行器 ResizeObserver 早于 TanStack Virtual 触发，流式增高尚未经库自带 anchorTo:"end" 写底；
  // 严禁在写底前按瞬时距底 >100px 点亮「回到底部」按钮（preserveScroll 的 skipFollowAlign 已在上方提前同步并返回）。
  if (mode !== "follow") {
    syncJumpButtonAfterResize(scrollEl, controller);
  }
  state.lastKnownScrollTop = Math.max(0, scrollEl.scrollTop);
  onLayoutSettled?.(scrollEl, listEl, { isManualNonAbsorb, inLayoutMotion: params.isMotionActive(), absorbedShrink });
}

export function createTranscriptAnchorExecutor(options: TranscriptAnchorExecutorOptions): TranscriptAnchorExecutor {
  const {
    controller,
    getScrollEl,
    getListEl,
    getRuntimeContext,
    onWidthChanged,
    onScrollTopWritten,
    onProgrammaticNavResize,
    onEnterLayoutMotion,
    onExitLayoutMotion,
    onFollowReconcile,
    onLayoutSettled,
    onCancelFollowGlide,
  } = options;
  const applyShrinkBuffer = options.onApplyShrinkBuffer ?? defaultApplyShrinkBufferCssVar;

  let observer: ResizeObserver | null = null;
  let detached = false;
  let observedScrollEl: HTMLElement | null = null;
  let observedListEl: HTMLElement | null = null;
  let observedTopSpacerEl: HTMLElement | null = null;
  const observedRows = new Set<HTMLElement>();
  const measuredRows = new WeakSet<Element>();
  const state: AnchorResizeRuntimeState = {
    prevContainerWidth: 0,
    prevListWidth: 0,
    prevRealContentHeight: 0,
    prevMountedRows: new Map(),
    pendingPostMotionNonAbsorb: false,
    pendingNonAbsorbingLayout: false,
    pendingSkipFollowAlign: false,
    skipFollowAlignActive: false,
    readingAnchor: null,
    readingAnchorScrollTop: null,
    readingAnchorIsNavTarget: false,
    readingAnchorPendingRefresh: false,
    lastProgrammaticScrollTop: null,
    lastKnownScrollTop: 0,
    collapsedHeightSnapshot: null,
  };

  const syncMeasuredBaselines = (scrollEl: HTMLElement, listEl: HTMLElement | null) => {
    const { itemCount, isStreamingOrRunning } = getRuntimeContext();
    state.prevRealContentHeight = readRealContentHeight(scrollEl, controller.getState().shrinkBufferPx, itemCount);
    state.prevMountedRows = readMountedRowsSnapshot(listEl, isStreamingOrRunning).rows;
    if (scrollEl.clientWidth > 0) state.prevContainerWidth = scrollEl.clientWidth;
    if (scrollEl.clientHeight > 0) state.lastKnownScrollTop = Math.max(0, scrollEl.scrollTop);
    if (listEl && listEl.clientWidth > 0) state.prevListWidth = listEl.clientWidth;
  };

  const clearShrinkBufferImmediate = (scrollEl: HTMLElement) => {
    const { itemCount } = getRuntimeContext();
    const realHeight = readRealContentHeight(scrollEl, controller.getState().shrinkBufferPx, itemCount);
    state.prevRealContentHeight = realHeight;
    const res = controller.onContentResize({
      beforeContentHeight: realHeight,
      afterContentHeight: realHeight,
      clientHeight: Math.max(0, scrollEl.clientHeight - readDockReservePx(scrollEl)),
      allowAbsorb: false,
    });
    applyShrinkBuffer(scrollEl, res.shrinkBufferPx);
  };

  const refreshReadingAnchor = (preferredAnchorRowId?: string | null) => {
    state.readingAnchorPendingRefresh = false;
    const scrollEl = getScrollEl();
    const listEl = getListEl();
    if (!controller.getState().autoFollow && !motion.isActive()) {
      const captured = capturePreferredRowAnchor(scrollEl, listEl, preferredAnchorRowId);
      state.readingAnchor = captured.anchor;
      state.readingAnchorScrollTop = state.readingAnchor && scrollEl ? Math.max(0, scrollEl.scrollTop) : null;
      state.readingAnchorIsNavTarget = captured.matchedPreferred;
    } else {
      state.readingAnchor = null;
      state.readingAnchorScrollTop = null;
      state.readingAnchorIsNavTarget = false;
    }
  };

  const motion = createLayoutMotionCoordinator({
    controller,
    getScrollEl,
    getListEl,
    clearShrinkBufferImmediate,
    syncMeasuredBaselines,
    onProgrammaticScrollWritten: top => {
      state.lastProgrammaticScrollTop = top;
      state.lastKnownScrollTop = Math.max(0, top);
      onScrollTopWritten?.(top);
    },
    onEnterLayoutMotion,
    onExitLayoutMotion,
    onFollowReconcile,
    onCancelFollowGlide,
    refreshReadingAnchor,
    markPostMotionNonAbsorb: value => {
      state.pendingPostMotionNonAbsorb = value;
    },
  });

  const getMode = (): TranscriptAnchorMode => {
    if (motion.isActive()) return "motion";
    return controller.getState().autoFollow ? "follow" : "reading";
  };

  const ensureObserver = (): ResizeObserver | null => {
    if (observer) return observer;
    if (typeof ResizeObserver !== "function") return null;
    observer = new ResizeObserver(entries => {
      processTranscriptResizeEntries({
        entries,
        state,
        measuredRows,
        controller,
        getScrollEl,
        getListEl,
        getRuntimeContext,
        onWidthChanged,
        onScrollTopWritten,
        onProgrammaticNavResize,
        onFollowReconcile,
        onLayoutSettled,
        onCancelFollowGlide,
        applyShrinkBuffer,
        isMotionActive: () => motion.isActive(),
        getMotionAnchor: () => motion.getAnchor(),
        getMode,
      });
    });
    return observer;
  };

  // 提前创建锚定执行器 ResizeObserver，保证按 W3C 实例注册顺序早于 TanStack Virtual 内部元素 observer 触发 W1 滚动补偿。
  ensureObserver();

  const attach = () => {
    const wasDetached = detached;
    detached = false;
    const ro = ensureObserver();
    const scrollEl = getScrollEl();
    const listEl = getListEl();
    const containerChanged = observedScrollEl !== scrollEl || observedListEl !== listEl;
    // 仅在首次绑定、后台槽重激活（wasDetached）或滚动/列表容器变更时重置测量基线；
    // 流式收编等场景引起 itemsLength 变化但容器未换时，仅补挂 topSpacerEl 观察，
    // 严禁在 ResizeObserver 回调前提前覆盖 prevRealContentHeight / prevMountedRows 扼杀 4-9 P-1 收缩缓冲吸收。
    if (wasDetached || containerChanged) {
      if (scrollEl) syncMeasuredBaselines(scrollEl, listEl);
      else if (listEl && listEl.clientWidth > 0) state.prevListWidth = listEl.clientWidth;
    }
    const bound = bindObserverContainerTargets({
      ro,
      scrollEl,
      listEl,
      prevScrollEl: observedScrollEl,
      prevListEl: observedListEl,
      prevTopSpacerEl: observedTopSpacerEl,
      observedRows,
    });
    observedScrollEl = bound.observedScrollEl;
    observedListEl = bound.observedListEl;
    observedTopSpacerEl = bound.observedTopSpacerEl;
  };

  const detach = () => {
    if (detached) return;
    detached = true;
    onCancelFollowGlide?.(true);
    observer?.disconnect();
    observedScrollEl = null;
    observedListEl = null;
    observedTopSpacerEl = null;
  };

  const observeRow = (rowEl: HTMLElement) => {
    if (observedRows.has(rowEl)) return;
    observedRows.add(rowEl);
    if (detached) return;
    const ro = ensureObserver();
    ro?.observe(rowEl);
  };

  const unobserveRow = (rowEl: HTMLElement) => {
    if (!observedRows.delete(rowEl)) return;
    observer?.unobserve(rowEl);
  };

  const onUserScrollIntent = () => {
    state.lastProgrammaticScrollTop = null;
    state.readingAnchorIsNavTarget = false;
    state.pendingSkipFollowAlign = false;
    state.skipFollowAlignActive = false;
    onCancelFollowGlide?.(false);
  };

  const clearReadingAnchor = () => {
    state.readingAnchor = null;
    state.readingAnchorScrollTop = null;
    state.readingAnchorIsNavTarget = false;
    state.readingAnchorPendingRefresh = false;
    state.lastProgrammaticScrollTop = null;
  };

  const hasUnmeasuredConnectedRows = (): boolean => {
    for (const rowEl of observedRows) {
      if (rowEl.isConnected && !measuredRows.has(rowEl)) {
        return true;
      }
    }
    return false;
  };

  const onUserScrollSettled = (scrollMetrics?: { readonly scrollTop: number; readonly clientHeight: number; readonly didFlushScrollRender?: boolean }) => {
    const scrollEl = getScrollEl();
    const effectiveClientHeight = typeof scrollMetrics?.clientHeight === "number" ? scrollMetrics.clientHeight : (scrollEl?.clientHeight ?? 0);
    if (scrollEl && effectiveClientHeight <= 0) return;
    const effectiveScrollTop = typeof scrollMetrics?.scrollTop === "number" ? scrollMetrics.scrollTop : (scrollEl?.scrollTop ?? 0);
    if (scrollEl) state.lastKnownScrollTop = Math.max(0, effectiveScrollTop);
    if (
      state.readingAnchor !== null &&
      scrollEl &&
      state.lastProgrammaticScrollTop !== null &&
      Math.abs(effectiveScrollTop - state.lastProgrammaticScrollTop) < 0.5
    ) {
      state.lastProgrammaticScrollTop = null;
      return;
    }
    state.lastProgrammaticScrollTop = null;
    // TanStack Virtual 在 scroll 监听内以 flushSync 挂载新 overscan 行但跳过同步测高时，DOM 正处于 W1 ResizeObserver 补偿前的瞬态偏移；
    // 若旧 readingAnchor 仍在 DOM 中，交由同帧紧随其后的 W1 reconcileReadingAnchor 先补偿高度差再刷新锚点，防止误把上方刚撑开的长消息记为新锚点；
    // 若旧 readingAnchor 已滚出 DOM 且本帧刚由 flushSync 挂载未测新行（W3C 保证同帧绘制前必触发 ResizeObserver），
    // 则交由同帧原生排版后的 ResizeObserver 免费捕获新锚点（避免在 scroll 事件内调 getBoundingClientRect 触发强制同步重排），同步读 getReadingAnchor 时按需补捕。
    const listEl = getListEl();
    if (listEl && hasUnmeasuredConnectedRows()) {
      if (state.readingAnchor !== null && findMountedRowById(listEl, state.readingAnchor.rowId) !== null) {
        return;
      }
      if (scrollMetrics?.didFlushScrollRender === true && !controller.getState().autoFollow && !motion.isActive()) {
        state.readingAnchor = null;
        state.readingAnchorScrollTop = null;
        state.readingAnchorIsNavTarget = false;
        state.readingAnchorPendingRefresh = true;
        return;
      }
    }
    refreshReadingAnchor();
  };

  const markNonAbsorbingChange = (options?: { readonly preserveScroll?: boolean }) => {
    state.pendingNonAbsorbingLayout = true;
    const preserve = options?.preserveScroll === true;
    state.pendingSkipFollowAlign = preserve;
    state.skipFollowAlignActive = preserve;
    const scrollEl = getScrollEl();
    if (scrollEl) {
      clearShrinkBufferImmediate(scrollEl);
    }
  };

  const syncBaseline = (preferredAnchorRowId?: string | null) => {
    state.collapsedHeightSnapshot = null;
    state.pendingSkipFollowAlign = false;
    state.skipFollowAlignActive = false;
    const scrollEl = getScrollEl();
    const listEl = getListEl();
    if (scrollEl) syncMeasuredBaselines(scrollEl, listEl);
    else if (listEl && listEl.clientWidth > 0) state.prevListWidth = listEl.clientWidth;
    refreshReadingAnchor(preferredAnchorRowId);
  };

  const dispose = () => {
    onCancelFollowGlide?.(true);
    if (observer) {
      observer.disconnect();
      observer = null;
    }
    observedScrollEl = null;
    observedListEl = null;
    observedTopSpacerEl = null;
    observedRows.clear();
    motion.reset();
    state.readingAnchor = null;
    state.readingAnchorScrollTop = null;
    state.readingAnchorIsNavTarget = false;
    state.readingAnchorPendingRefresh = false;
    state.pendingSkipFollowAlign = false;
    state.skipFollowAlignActive = false;
    state.collapsedHeightSnapshot = null;
    state.prevMountedRows.clear();
  };

  return {
    attach,
    detach,
    observeRow,
    unobserveRow,
    onUserScrollSettled,
    onUserScrollIntent,
    clearReadingAnchor,
    markNonAbsorbingChange,
    syncBaseline,
    getReadingAnchor: () => {
      if (state.readingAnchorPendingRefresh) {
        refreshReadingAnchor();
      }
      return state.readingAnchor;
    },
    getMode,
    isInLayoutMotion: () => motion.isActive(),
    isSkipFollowAlignActive: () => state.skipFollowAlignActive || state.pendingSkipFollowAlign,
    beginLayoutMotion: motion.beginLayoutMotion,
    alignLayoutMotion: motion.alignLayoutMotion,
    endLayoutMotion: motion.endLayoutMotion,
    cancelLayoutMotion: motion.cancelLayoutMotion,
    dispose,
  };
}
