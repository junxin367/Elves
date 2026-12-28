import { canNestedVerticalScrollConsume, type ScrollableNodeLike } from "./scrollAnchor";

const MODIFIER_ONLY_KEYS = new Set(["Shift", "Control", "Meta", "Alt"]);

function isNodeContainedIn(container: { readonly contains: (node: Node | null) => boolean }, target: unknown): boolean {
  if (!target || typeof target !== "object") return false;
  if (typeof Node === "function" && !(target instanceof Node)) return false;
  return container.contains(target as Node);
}

function hasClosestMatch(target: unknown, selector: string): boolean {
  if (!target || typeof target !== "object") return false;
  if (typeof Element === "function" && !(target instanceof Element)) return false;
  const closest = (target as { readonly closest?: (sel: string) => unknown }).closest;
  return typeof closest === "function" && Boolean(closest.call(target, selector));
}

export function isEditableEventTarget(target: EventTarget | null): boolean {
  return hasClosestMatch(target, "input, textarea, select, [contenteditable]");
}

/**
 * 判定指针按下是否命中容器自身的垂直滚动条（左键或中键，忽略右键菜单）。
 * 按书写方向仅命中纵向滚动条一侧，避免把正文内容或横向滚动条误判为纵向滚动条。
 */
export function isVerticalScrollbarPointerDown(
  el: Pick<HTMLElement, "scrollHeight" | "clientHeight" | "clientWidth">,
  event: { readonly target?: unknown; readonly offsetX: number; readonly offsetY: number; readonly button?: number },
): boolean {
  if (event.button !== undefined && event.button !== 0 && event.button !== 1) return false;
  if (event.target !== el || !(el.scrollHeight > el.clientHeight + 1)) return false;
  if (!(event.offsetY >= 0 && event.offsetY < el.clientHeight)) return false;
  const isRtl = typeof getComputedStyle === "function" && typeof Element === "function" && el instanceof Element && getComputedStyle(el).direction === "rtl";
  return isRtl ? event.offsetX < 0 : event.offsetX >= el.clientWidth;
}

/**
 * 估算垂直滚动条滑块顶部位置并判断点击是否落在滑块上方的空白轨道：
 * 用于解决单次点击滚动条空白处时 pointerup 早于异步 scroll 事件到达的竞态，同时避免点底部滑块未滚动却误伤后续排版缩小。
 */
export function isPointAboveVerticalScrollbarThumb(el: Pick<HTMLElement, "scrollTop" | "scrollHeight" | "clientHeight">, offsetY: number): boolean {
  if (!Number.isFinite(offsetY) || offsetY < 0) return false;
  if (!(el.scrollHeight > el.clientHeight + 1) || !(el.clientHeight > 0)) return false;
  const maxTop = el.scrollHeight - el.clientHeight;
  const thumbRatio = Math.min(1, el.clientHeight / el.scrollHeight);
  // 浏览器垂直滚动条滑块最小高度通常在 24~40px 之间，保守取 40px 上界避免把滑块顶端误判为空白轨道。
  const thumbHeight = Math.max(40, Math.min(el.clientHeight, el.clientHeight * thumbRatio));
  const trackTravel = Math.max(0, el.clientHeight - thumbHeight);
  if (trackTravel <= 0) return false;
  const clampedScrollTop = Math.max(0, Math.min(maxTop, el.scrollTop));
  const thumbTop = (clampedScrollTop / maxTop) * trackTravel;
  return offsetY < thumbTop;
}

/**
 * 判定触屏松手后的向上惯性方向（momentumDir < 0）是否应当清零：
 * 滑到顶部、反向向下滚或已经恢复自动跟随时，上一次向上惯性已结束，必须清零防后续非用户排版收缩被误当用户上翻。
 */
export function shouldClearUpwardMomentum(params: {
  readonly isTouchActive: boolean;
  readonly momentumDir: -1 | 0 | 1;
  readonly clampedTop: number;
  readonly scrollingDown: boolean;
  readonly autoFollow: boolean;
}): boolean {
  return !params.isTouchActive && params.momentumDir < 0 && (params.clampedTop <= 0.5 || params.scrollingDown || params.autoFollow);
}

interface InteractionDocumentLike {
  readonly body?: ScrollableNodeLike | null;
  readonly documentElement?: ScrollableNodeLike | null;
  readonly addEventListener: (type: string, listener: EventListener, options?: AddEventListenerOptions | boolean) => void;
  readonly removeEventListener: (type: string, listener: EventListener, options?: EventListenerOptions | boolean) => void;
}

interface InteractionWindowLike {
  readonly addEventListener: (type: string, listener: EventListener, options?: AddEventListenerOptions | boolean) => void;
  readonly removeEventListener: (type: string, listener: EventListener, options?: EventListenerOptions | boolean) => void;
  readonly getSelection?: () => Selection | null;
}

export interface UserScrollInteractionTracker {
  readonly onPointerDown: (event: PointerEvent) => "scrollbar" | "content" | "other";
  readonly clearDirectGesture: (options?: { readonly clearPointerDrag?: boolean }) => void;
  readonly clearOnAutoFollowResumed: () => void;
  readonly isUserInitiatedOnScroll: (touchState: {
    readonly isTouchActive: boolean;
    readonly touchMovedVertically: boolean;
    readonly momentumDir: -1 | 0 | 1;
  }) => boolean;
  readonly settleScrollEvent: (result: { readonly isProgrammatic: boolean; readonly scrollingUp: boolean }) => void;
  readonly dispose: () => void;
}

/**
 * 实例级用户滚动交互状态追踪器（阶段 1 1-5 / F5，零全局状态、零时间窗口）：
 * 追踪除 wheel/touchmove/正文内 keydown 直接入口之外的全部用户触发滚动来源：
 * 1) 拖拽垂直滚动条与点滚动条空白处（覆盖 pointerup 早于异步 scroll 到达的竞态）；
 * 2) 正文划词拖到视口边缘带动滚动（主按键按下后移动 >= 3px 或存在容器内非折叠选区）；
 * 3) 中键自动滚动（中键点正文启动，再次点击/按键/窗口失焦结束）；
 * 4) 焦点不在正文时按翻页键（PageUp / Home / ArrowUp / Shift+Space）；
 * 5) 页面查找跳转（Ctrl+F / Cmd+F / Ctrl+G / Cmd+G / F3，窗口失焦不误清）；
 * 6) 键盘 Tab / Shift+Tab 切换焦点至上方元素带动浏览器滚动。
 */
function canStartMiddleButtonAutoscroll(el: HTMLElement, event: PointerEvent): boolean {
  if (el.clientHeight <= 0 || !isNodeContainedIn(el, event.target)) return false;
  if (hasClosestMatch(event.target, "a[href]") || isVerticalScrollbarPointerDown(el, event) || isEditableEventTarget(event.target)) {
    return false;
  }
  return el.scrollHeight > el.clientHeight + 1;
}

function isPageFindKeyDown(event: globalThis.KeyboardEvent): boolean {
  const findKey = event.key.toLowerCase();
  return (
    ((event.ctrlKey || event.metaKey) && !event.altKey && ((findKey === "f" && !event.shiftKey) || findKey === "g")) ||
    (!event.altKey && !event.ctrlKey && !event.metaKey && event.key === "F3")
  );
}

function isExternalScrollUpKeyDown(el: HTMLElement, doc: InteractionDocumentLike | null | undefined, event: globalThis.KeyboardEvent): boolean {
  const target = event.target;
  const noSystemModifier = !event.altKey && !event.ctrlKey && !event.metaKey;
  const scrollsUp = noSystemModifier && (event.key === "PageUp" || event.key === "Home" || event.key === "ArrowUp" || (event.key === " " && event.shiftKey));
  if (!scrollsUp || isNodeContainedIn(el, target) || isEditableEventTarget(target)) return false;
  const inOtherScrollableContainer =
    Boolean(doc?.body) &&
    target !== doc?.body &&
    target !== doc?.documentElement &&
    canNestedVerticalScrollConsume(target as ScrollableNodeLike | EventTarget | null, doc?.body ?? null, -1);
  return !inOtherScrollableContainer && el.scrollHeight > el.clientHeight + 1 && el.scrollTop > 0.5;
}

export function createUserScrollInteractionTracker(params: {
  readonly el: HTMLElement;
  readonly getLastScrollTop: () => number | null;
  readonly onKeyboardFocusScrollUp: () => void;
  /** 左键在正文里按下后松手（含取消、窗口失焦）时调用一次，见 VirtualizedTranscript 的 holdFollowWhilePressed */
  readonly onContentPointerEnd?: () => void;
  /** 左键按住正文期间被右键/再次按下或触控手势打断时调用一次，防止定格态与回底按钮抑制永久卡死（Carbon #3） */
  readonly onContentPointerInterrupted?: () => void;
  readonly doc?: InteractionDocumentLike | null;
  readonly win?: InteractionWindowLike | null;
}): UserScrollInteractionTracker {
  const { el, getLastScrollTop, onKeyboardFocusScrollUp, onContentPointerEnd, onContentPointerInterrupted } = params;
  const doc: InteractionDocumentLike | null = params.doc !== undefined ? params.doc : typeof document !== "undefined" ? document : null;
  const win: InteractionWindowLike | null = params.win !== undefined ? params.win : typeof window !== "undefined" ? window : null;

  let scrollbarDragging = false;
  let scrollbarPointerDownScrollTop = 0;
  let scrollbarScrolledDuringDrag = false;
  let scrollbarClickedAboveThumb = false;
  let pendingScrollbarScroll = false;
  let selectionDragStart: { readonly x: number; readonly y: number } | null = null;
  let selectionDragging = false;
  let lastInputWasTabKey = false;
  let pendingKeyboardFocusScroll = false;
  let middleButtonAutoscroll = false;
  let pageFindActive = false;

  const clearMiddleAutoscroll = () => {
    middleButtonAutoscroll = false;
    win?.removeEventListener("blur", clearMiddleAutoscroll);
  };

  const handleWindowPointerMove = (rawEvent: Event) => {
    const ev = rawEvent as PointerEvent;
    if (!selectionDragStart || selectionDragging) return;
    if (Math.abs(ev.clientX - selectionDragStart.x) >= 3 || Math.abs(ev.clientY - selectionDragStart.y) >= 3) {
      selectionDragging = true;
      win?.removeEventListener("pointermove", handleWindowPointerMove);
    }
  };

  const endPointerTracking = (preservePendingTrackClick = false) => {
    if (preservePendingTrackClick && scrollbarDragging && !scrollbarScrolledDuringDrag) {
      const movedUpBeforeEvent = el.scrollTop < scrollbarPointerDownScrollTop - 0.5;
      if (movedUpBeforeEvent || scrollbarClickedAboveThumb) {
        pendingScrollbarScroll = true;
      }
    }
    scrollbarDragging = false;
    scrollbarScrolledDuringDrag = false;
    scrollbarClickedAboveThumb = false;
    selectionDragStart = null;
    selectionDragging = false;
    if (win) {
      win.removeEventListener("pointermove", handleWindowPointerMove);
      win.removeEventListener("pointerup", handleWindowPointerEnd);
      win.removeEventListener("pointercancel", handleWindowPointerEnd);
      win.removeEventListener("blur", handleWindowPointerBlur);
    }
  };

  const handleWindowPointerEnd = () => {
    const wasContentPress = selectionDragStart !== null;
    endPointerTracking(true);
    if (wasContentPress) onContentPointerEnd?.();
  };

  const handleWindowPointerBlur = () => {
    const wasContentPress = selectionDragStart !== null;
    endPointerTracking(false);
    if (wasContentPress) onContentPointerEnd?.();
  };

  const armWindowPointerCleanup = (trackMove: boolean) => {
    if (!win) return;
    win.removeEventListener("pointermove", handleWindowPointerMove);
    win.removeEventListener("pointerup", handleWindowPointerEnd);
    win.removeEventListener("pointercancel", handleWindowPointerEnd);
    win.removeEventListener("blur", handleWindowPointerBlur);
    if (trackMove) win.addEventListener("pointermove", handleWindowPointerMove, { passive: true });
    win.addEventListener("pointerup", handleWindowPointerEnd, { once: true });
    win.addEventListener("pointercancel", handleWindowPointerEnd, { once: true });
    win.addEventListener("blur", handleWindowPointerBlur, { once: true });
  };

  const clearAllHiddenSlotState = () => {
    endPointerTracking(false);
    clearMiddleAutoscroll();
    pageFindActive = false;
    pendingScrollbarScroll = false;
    lastInputWasTabKey = false;
    pendingKeyboardFocusScroll = false;
  };

  const onPointerDown = (event: PointerEvent): "scrollbar" | "content" | "other" => {
    lastInputWasTabKey = false;
    pendingKeyboardFocusScroll = false;
    pendingScrollbarScroll = false;
    if (isVerticalScrollbarPointerDown(el, event)) {
      scrollbarDragging = true;
      scrollbarPointerDownScrollTop = el.scrollTop;
      scrollbarScrolledDuringDrag = false;
      scrollbarClickedAboveThumb = isPointAboveVerticalScrollbarThumb(el, event.offsetY);
      selectionDragStart = null;
      selectionDragging = false;
      armWindowPointerCleanup(false);
      return "scrollbar";
    }
    // 触屏 pointerdown 由 touchstart/touchmove 管线处理，不走桌面鼠标左键划词拖拽，防止移动端下滑回底在 pointercancel 前误置 selectionDragging。
    if (event.button === 0 && event.pointerType !== "touch" && !isEditableEventTarget(event.target)) {
      scrollbarDragging = false;
      scrollbarScrolledDuringDrag = false;
      scrollbarClickedAboveThumb = false;
      selectionDragStart = { x: event.clientX, y: event.clientY };
      selectionDragging = false;
      armWindowPointerCleanup(true);
      return "content";
    }
    return "other";
  };

  // 中键自动滚动和页面查找都没有“结束”事件：在页面里再次按下鼠标或按键就算结束。“回到底部”按钮在滚动区外面，所以监听整个文档。
  // 同时捕获阶段先清理上一轮拖拽残态（防原生滚动条吞掉 pointerup 后遗留 scrollbarDragging），若本次点在滚动条或正文，冒泡阶段 onPointerDown 会立即重建。
  // 用户要求（冷打开 FSL 清理）：左键点击侧栏/按钮且无残态时零 DOM 几何读取直接返回，仅在中键点击时延迟读取 clientHeight / getBoundingClientRect / scrollHeight。
  const handleDocumentPointerDown = (rawEvent: Event) => {
    const event = rawEvent as PointerEvent;
    const hasResidualState =
      selectionDragStart !== null ||
      scrollbarDragging ||
      pendingScrollbarScroll ||
      pendingKeyboardFocusScroll ||
      lastInputWasTabKey ||
      pageFindActive ||
      middleButtonAutoscroll;
    if (!hasResidualState && event.button !== 1) {
      return;
    }
    const wasContentPress = selectionDragStart !== null;
    const wasMiddleAutoscroll = middleButtonAutoscroll;
    clearAllHiddenSlotState();
    if (wasContentPress) onContentPointerInterrupted?.();
    if (wasMiddleAutoscroll || event.button !== 1) {
      return;
    }
    if (canStartMiddleButtonAutoscroll(el, event)) {
      middleButtonAutoscroll = true;
      win?.addEventListener("blur", clearMiddleAutoscroll, { once: true });
    }
  };

  const handleDocumentKeyDown = (rawEvent: Event) => {
    const event = rawEvent as globalThis.KeyboardEvent;
    if (el.clientHeight <= 0) {
      clearAllHiddenSlotState();
      return;
    }
    if (MODIFIER_ONLY_KEYS.has(event.key)) {
      return;
    }
    lastInputWasTabKey = event.key === "Tab";
    pendingScrollbarScroll = false;
    clearMiddleAutoscroll();
    // 查找框在浏览器界面里，回车跳转时页面只收到滚动事件，靠打开查找框的这次按键认出来（window blur 不能清 pageFindActive）
    pageFindActive = isPageFindKeyDown(event);
    if (lastInputWasTabKey) {
      pendingKeyboardFocusScroll = false;
      return;
    }
    // 焦点不在正文里时，浏览器仍会让上次点过的滚动区响应翻页键；正文内的按键由 onKeyDown 处理
    pendingKeyboardFocusScroll = isExternalScrollUpKeyDown(el, doc, event);
  };

  const handleFocusIn = (rawEvent: Event) => {
    const event = rawEvent as FocusEvent;
    if (!lastInputWasTabKey) return;
    lastInputWasTabKey = false;
    const target = event.target;
    if (typeof HTMLElement === "function" && !(target instanceof HTMLElement)) {
      return;
    }
    if (!target || typeof target !== "object" || target === el || !isNodeContainedIn(el, target)) {
      return;
    }
    const lastTop = getLastScrollTop();
    if (lastTop !== null && el.scrollTop < lastTop - 0.5) {
      onKeyboardFocusScrollUp();
      return;
    }
    const targetRect = (target as HTMLElement).getBoundingClientRect();
    const elRect = el.getBoundingClientRect();
    if (targetRect.top < elRect.top + 0.5) {
      pendingKeyboardFocusScroll = true;
    }
  };

  const clearDirectGesture = (options?: { readonly clearPointerDrag?: boolean }) => {
    lastInputWasTabKey = false;
    pendingKeyboardFocusScroll = false;
    pendingScrollbarScroll = false;
    pageFindActive = false;
    clearMiddleAutoscroll();
    if (options?.clearPointerDrag) {
      const wasContentPress = selectionDragStart !== null;
      endPointerTracking(false);
      if (wasContentPress) onContentPointerInterrupted?.();
    }
  };

  const clearOnAutoFollowResumed = () => {
    lastInputWasTabKey = false;
    pendingKeyboardFocusScroll = false;
    pendingScrollbarScroll = false;
  };

  // 只读判定当前 scroll 是否存在明确用户上翻/交互意图；不在 controller.onScroll 前提前消费清零一次性标记，
  // 防止流式输出期间程序化贴底 scroll 抢先到达，把刚按下的失焦 PageUp 或点滚动条空白处标记提前吃掉。
  const isUserInitiatedOnScroll = (touchState: {
    readonly isTouchActive: boolean;
    readonly touchMovedVertically: boolean;
    readonly momentumDir: -1 | 0 | 1;
  }): boolean => {
    let activeSelectionInEl = false;
    if (selectionDragStart && win && typeof win.getSelection === "function") {
      const sel = win.getSelection();
      if (sel && !sel.isCollapsed) {
        activeSelectionInEl = Boolean((sel.anchorNode && isNodeContainedIn(el, sel.anchorNode)) || (sel.focusNode && isNodeContainedIn(el, sel.focusNode)));
      }
    }
    return (
      scrollbarDragging ||
      pendingScrollbarScroll ||
      middleButtonAutoscroll ||
      pageFindActive ||
      // 触屏明确向下滑（momentumDir > 0）时不视为上翻用户操作，避免滑到底部期间偶发排版微缩误解除跟随。
      (touchState.isTouchActive && touchState.touchMovedVertically && touchState.momentumDir <= 0) ||
      (!touchState.isTouchActive && touchState.momentumDir < 0) ||
      selectionDragging ||
      activeSelectionInEl ||
      pendingKeyboardFocusScroll
    );
  };

  // 仅在非程序化且确实结算到用户向上滚动时清掉一次性标记（其余由下次按键/指针/恢复跟随清理），
  // 同步避免按下滚动条空白处到松手之间被程序化贴底 scroll 误记为已发生真实拖拽滚动。
  const settleScrollEvent = (result: { readonly isProgrammatic: boolean; readonly scrollingUp: boolean }) => {
    if (result.isProgrammatic) return;
    if (result.scrollingUp) {
      pendingKeyboardFocusScroll = false;
      pendingScrollbarScroll = false;
      if (scrollbarDragging) {
        scrollbarScrolledDuringDrag = true;
      }
    }
  };

  if (doc) {
    doc.addEventListener("keydown", handleDocumentKeyDown, { capture: true, passive: true });
    doc.addEventListener("pointerdown", handleDocumentPointerDown, { capture: true, passive: true });
  }
  el.addEventListener("focusin", handleFocusIn, { passive: true });

  return {
    onPointerDown,
    clearDirectGesture,
    clearOnAutoFollowResumed,
    isUserInitiatedOnScroll,
    settleScrollEvent,
    dispose: () => {
      endPointerTracking(false);
      clearMiddleAutoscroll();
      if (doc) {
        doc.removeEventListener("keydown", handleDocumentKeyDown, true);
        doc.removeEventListener("pointerdown", handleDocumentPointerDown, true);
      }
      el.removeEventListener("focusin", handleFocusIn);
    },
  };
}
