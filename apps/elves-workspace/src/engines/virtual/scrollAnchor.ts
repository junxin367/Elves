/**
 * 会话正文虚拟滚动锚点状态机（纯逻辑，零 DOM 强耦合）。
 *
 * 严格遵循 `docs/product-standards/core/product-behavior.md` 第 66 行及
 * `assets/harness/markdown.js`（ResponseSpacer 收缩缓冲）产品约定：
 * 1. 用户滚轮、触控划动、滚动条拖拽或方向键向上滚动时，立即解除贴底自动跟随并清零程序滚动抑制窗口，
 *    绝不阻断浏览器平滑滚轮动画；
 * 2. “回到底部”按钮显现阈值（> 100px）与 `autoFollow` 严格解耦；
 * 3. 退出跟随后仅在点击回到底部、发送/编辑消息，或非程序滚动下用户主动向下滚回真实底部 <= 24px 时恢复跟随；
 * 4. 贴底跟随且已产生纵向滚动时，通过 ResponseSpacer（`--messages-shrink-buffer`，上限 `min(floor(35% 视口高), 160px)`）
 *    吸收局部高度回缩、后续增长先单向消费缓冲、用户上滑按移出视口高度无感裁减，
 *    明确禁止吸收的场景（切会话、活动分组折叠、Mermaid 切换、调宽、空态）立即清零；
 * 5. 目标与当前 `scrollTop` 位移 < 1px 时抑制重复写入，防止同行流式吐字打断平滑滚轮动画。
 */

// 用户要求（docs/product-standards/core/product-behavior.md 第 66 行）：
// ResponseSpacer 底部收缩缓冲绝对上限为 160px，与 35% 视口高度取较小值，防止矮视口被过厚空白撑开或高视口残留大块留白。
export const MAX_SCROLL_SHRINK_BUFFER_PX = 160;

// 用户要求（docs/product-standards/core/product-behavior.md 第 66 行）：
// ResponseSpacer 底部收缩缓冲视口占比上限为 35%（与 160px 共同构成 min(floor(clientHeight * 0.35), 160)）。
export const MAX_SCROLL_SHRINK_BUFFER_VIEWPORT_RATIO = 0.35;

// 用户要求（docs/product-standards/core/product-behavior.md 第 66 行）：
// 退出贴底跟随后，用户主动向下滚动回到真实底部 <= 24px 才恢复自动跟随并清零底部收缩缓冲。
export const BOTTOM_SNAP_THRESHOLD_PX = 24;

// 用户要求（docs/product-standards/core/product-behavior.md 第 66 行）：
// “回到底部”圆形跳转按钮在距真实底部 > 100px 时显现，与 autoFollow 解除跟随状态解耦。
export const SCROLL_BUTTON_SHOW_THRESHOLD_PX = 100;

// 用户要求（docs/product-standards/core/product-behavior.md 第 66 行）：
// 位移 < 1px 时不重复写入 scrollTop，避免 60fps 同行吐字覆盖浏览器合成器线程的鼠标滚轮平滑滚动动画。
export const SCROLL_TOP_WRITE_EPSILON_PX = 1;

/** 程序写入 scrollTop 后的默认异步 scroll 事件抑制窗口时长（ms） */
export const DEFAULT_PROGRAMMATIC_SCROLL_SUPPRESS_MS = 120;

// 用户要求（task-plan-scroll.js:10）：连续滚动不因任务清单等内部可滚容器经过鼠标而换层；
// 250ms 无新滚轮事件视为下一轮，不按速度或滚动量猜意图。
export const WHEEL_CONTINUITY_WINDOW_MS = 250;

export type WheelScrollLayer = "outer" | "nested";

export interface WheelScrollLayerTracker {
  readonly resolveLayer: (nestedCanConsume: boolean, nowMs?: number) => WheelScrollLayer;
  readonly reset: () => void;
}

/**
 * 滚轮连续性分层追踪器（对齐 task-plan-scroll.js:10 & conversation-pane.js:1766）：
 * - 距上一次滚轮 <= 250ms 视为同一轮连续滚动，锁定该轮首帧决定的滚动层（outer 或 nested），
 *   防止外层连续滚轮时鼠标掠过任务清单或代码块突然被抢走滚轮；
 * - 超过 250ms 无新滚轮事件视为新一轮，重新按当前悬停位置判定滚动层。
 */
export function createWheelScrollLayerTracker(windowMs: number = WHEEL_CONTINUITY_WINDOW_MS): WheelScrollLayerTracker {
  const safeWindowMs = Number.isFinite(windowMs) && windowMs > 0 ? windowMs : WHEEL_CONTINUITY_WINDOW_MS;
  let activeLayer: WheelScrollLayer | null = null;
  let lastWheelAtMs = -Infinity;

  return {
    resolveLayer(nestedCanConsume: boolean, nowMs: number = defaultNowMs()): WheelScrollLayer {
      if (activeLayer !== null && nowMs - lastWheelAtMs <= safeWindowMs) {
        lastWheelAtMs = nowMs;
        return activeLayer;
      }
      activeLayer = nestedCanConsume ? "nested" : "outer";
      lastWheelAtMs = nowMs;
      return activeLayer;
    },
    reset() {
      activeLayer = null;
      lastWheelAtMs = -Infinity;
    },
  };
}

const SCROLL_DIRECTION_EPSILON_PX = 0.5;
const RESIZE_DELTA_EPSILON_PX = 0.5;

export type UserScrollDirection = "up" | "down";

export interface ScrollAnchorState {
  /** 是否处于贴底自动跟随态 */
  readonly autoFollow: boolean;
  /** 是否显示底部“回到底部”按钮（距真实底部 > 100px，与 autoFollow 解耦） */
  readonly showJumpToBottom: boolean;
  /** 当前底部收缩缓冲高度（px），同步至容器 CSS 变量 `--messages-shrink-buffer` */
  readonly shrinkBufferPx: number;
  /** 程序写入 scrollTop 后的抑制窗口截止时间戳（ms，0 表示未武装） */
  readonly programmaticScrollUntilMs: number;
}

export interface ScrollAnchorScrollInput {
  readonly scrollTop: number;
  readonly scrollHeight: number;
  readonly clientHeight: number;
  readonly nowMs?: number;
}

export interface ScrollAnchorScrollResult {
  readonly distanceFromBottom: number;
  readonly isProgrammatic: boolean;
  readonly scrollingUp: boolean;
  readonly scrollingDown: boolean;
  readonly trimmedBufferPx: number;
  readonly state: ScrollAnchorState;
}

export interface ScrollAnchorContentResizeInput {
  readonly beforeContentHeight: number;
  readonly afterContentHeight: number;
  readonly clientHeight: number;
  /**
   * 是否允许吸收本次高度回缩：
   * `false` 用于切会话、展开/折叠活动分组、手动切换 Mermaid 源码/图表、容器调宽与空态，会立即清零 `shrinkBufferPx`。
   */
  readonly allowAbsorb?: boolean;
}

export interface ScrollAnchorContentResizeResult {
  readonly shrinkBufferPx: number;
  readonly bufferChanged: boolean;
  readonly delta: number;
  readonly shouldPinToBottom: boolean;
  readonly state: ScrollAnchorState;
}

export interface ScrollAnchorControllerOptions {
  readonly initialAutoFollow?: boolean;
  readonly programmaticScrollSuppressMs?: number;
  readonly now?: () => number;
  readonly onChange?: (state: ScrollAnchorState) => void;
}

export type ScrollAnchorListener = (state: ScrollAnchorState) => void;

export interface ScrollAnchorLayoutMotionBridge {
  readonly beginLayoutMotion: () => { readonly anchorEl: HTMLElement | null };
  readonly alignLayoutMotion: () => void;
  readonly endLayoutMotion: () => void;
  readonly cancelLayoutMotion: () => void;
}

export interface ScrollAnchorController {
  getState: () => ScrollAnchorState;
  subscribe: (listener: ScrollAnchorListener) => () => void;
  onUserScrollIntent: (direction: UserScrollDirection) => ScrollAnchorState;
  onScroll: (input: ScrollAnchorScrollInput) => ScrollAnchorScrollResult;
  onContentResize: (input: ScrollAnchorContentResizeInput) => ScrollAnchorContentResizeResult;
  jumpToBottom: () => ScrollAnchorState;
  onUserSendMessage: () => ScrollAnchorState;
  markProgrammaticScroll: (nowMs?: number, durationMs?: number) => ScrollAnchorState;
  clearProgrammaticScroll: () => ScrollAnchorState;
  shouldWriteScrollTop: (currentScrollTop: number, targetScrollTop: number) => boolean;
  syncScrollTop: (scrollTop: number) => void;
  reset: (options?: { readonly autoFollow?: boolean }) => ScrollAnchorState;
  /** 可选推栏运动执行器桥接（由 VirtualizedTranscript 绑定，供推栏协调器经 scrollAnchorRef 直接调用） */
  layoutMotion?: ScrollAnchorLayoutMotionBridge | null;
}

/** 计算给定视口高度下的 ResponseSpacer 最大底部收缩缓冲上限：`min(floor(clientHeight * 0.35), 160)` */
export function computeShrinkBufferCapPx(clientHeight: number): number {
  const safeClientHeight = toNonNegativeFinite(clientHeight);
  if (safeClientHeight <= 0) return 0;
  return Math.min(Math.floor(safeClientHeight * MAX_SCROLL_SHRINK_BUFFER_VIEWPORT_RATIO), MAX_SCROLL_SHRINK_BUFFER_PX);
}

/**
 * 位移 `< 1px` 时返回 `false`，避免同行流式吐字重复写入 `scrollTop` 打断浏览器平滑滚轮动画。
 */
export function shouldWriteScrollTop(currentScrollTop: number, targetScrollTop: number): boolean {
  if (!Number.isFinite(currentScrollTop) || !Number.isFinite(targetScrollTop)) {
    return false;
  }
  return Math.abs(targetScrollTop - currentScrollTop) >= SCROLL_TOP_WRITE_EPSILON_PX;
}

function toNonNegativeFinite(value: number): number {
  return Number.isFinite(value) && value > 0 ? value : 0;
}

function defaultNowMs(): number {
  if (typeof performance !== "undefined" && typeof performance.now === "function") {
    return performance.now();
  }
  return Date.now();
}

export function createScrollAnchorController(options: ScrollAnchorControllerOptions = {}): ScrollAnchorController {
  const initialAutoFollow = options.initialAutoFollow !== false;
  const defaultSuppressMs =
    typeof options.programmaticScrollSuppressMs === "number" &&
    Number.isFinite(options.programmaticScrollSuppressMs) &&
    options.programmaticScrollSuppressMs > 0
      ? options.programmaticScrollSuppressMs
      : DEFAULT_PROGRAMMATIC_SCROLL_SUPPRESS_MS;
  const nowFn = options.now ?? defaultNowMs;

  let autoFollow = initialAutoFollow;
  let showJumpToBottom = false;
  let shrinkBufferPx = 0;
  let programmaticScrollUntilMs = 0;
  let lastScrollTop: number | null = null;
  let cachedState: ScrollAnchorState = Object.freeze({
    autoFollow,
    showJumpToBottom,
    shrinkBufferPx,
    programmaticScrollUntilMs,
  });

  const listeners = new Set<ScrollAnchorListener>();
  if (options.onChange) {
    listeners.add(options.onChange);
  }

  function emitIfChanged(): ScrollAnchorState {
    if (
      cachedState.autoFollow === autoFollow &&
      cachedState.showJumpToBottom === showJumpToBottom &&
      cachedState.shrinkBufferPx === shrinkBufferPx &&
      cachedState.programmaticScrollUntilMs === programmaticScrollUntilMs
    ) {
      return cachedState;
    }
    cachedState = Object.freeze({
      autoFollow,
      showJumpToBottom,
      shrinkBufferPx,
      programmaticScrollUntilMs,
    });
    for (const listener of listeners) {
      listener(cachedState);
    }
    return cachedState;
  }

  function onUserScrollIntent(direction: UserScrollDirection): ScrollAnchorState {
    // 无论上滑还是下滑，用户主动接管滚动后立即清零程序抑制窗口，绝不吞掉用户真实的后续 scroll 事件。
    programmaticScrollUntilMs = 0;
    if (direction === "up") {
      // 用户要求：滚轮/触控/按键上滑瞬间解除贴底跟随，与 100px 按钮显现阈值完全解耦。
      autoFollow = false;
    }
    return emitIfChanged();
  }

  function onScroll(input: ScrollAnchorScrollInput): ScrollAnchorScrollResult {
    const safeClientHeight = toNonNegativeFinite(input.clientHeight);
    const safeScrollHeight = toNonNegativeFinite(input.scrollHeight);
    const maxScrollTop = Math.max(0, safeScrollHeight - safeClientHeight);
    const rawScrollTop = Number.isFinite(input.scrollTop) ? input.scrollTop : 0;
    // 钳制到合法滚动范围 [0, maxScrollTop]，防止 macOS/iOS 顶部或底部弹性越界回弹误判滚动方向。
    const clampedScrollTop = Math.max(0, Math.min(maxScrollTop, rawScrollTop));
    const now = typeof input.nowMs === "number" && Number.isFinite(input.nowMs) ? input.nowMs : nowFn();

    const bufferBeforeTrim = shrinkBufferPx;
    // 真实内容距底距离需扣除当前底部收缩缓冲，避免垫片高度扭曲距底判定与 100px 按钮阈值。
    const distanceFromBottom = Math.max(0, safeScrollHeight - bufferBeforeTrim - safeClientHeight - clampedScrollTop);

    const isProgrammatic = programmaticScrollUntilMs > 0 && now < programmaticScrollUntilMs;
    if (isProgrammatic) {
      lastScrollTop = clampedScrollTop;
      showJumpToBottom = distanceFromBottom > SCROLL_BUTTON_SHOW_THRESHOLD_PX;
      const state = emitIfChanged();
      return {
        distanceFromBottom,
        isProgrammatic: true,
        scrollingUp: false,
        scrollingDown: false,
        trimmedBufferPx: 0,
        state,
      };
    }

    // 抑制窗口已到期时主动归零，保持状态快照干净
    if (programmaticScrollUntilMs > 0) {
      programmaticScrollUntilMs = 0;
    }

    const prevClamped = lastScrollTop === null ? clampedScrollTop : Math.max(0, Math.min(maxScrollTop, lastScrollTop));
    const scrollingUp = lastScrollTop !== null && clampedScrollTop < prevClamped - SCROLL_DIRECTION_EPSILON_PX;
    const scrollingDown = lastScrollTop !== null && clampedScrollTop > prevClamped + SCROLL_DIRECTION_EPSILON_PX;
    lastScrollTop = clampedScrollTop;

    let trimmedBufferPx = 0;

    if (scrollingUp) {
      autoFollow = false;
      // 用户向上滚动时，将已移出视口底边之外的底部缓冲向下取整无感裁减（避免高 DPI 小数 scrollTop 多裁 1px 触发二次 clamp）。
      if (shrinkBufferPx > 0) {
        const realContentHeight = Math.max(0, safeScrollHeight - bufferBeforeTrim);
        if (realContentHeight <= safeClientHeight) {
          trimmedBufferPx = shrinkBufferPx;
          shrinkBufferPx = 0;
        } else {
          const belowViewport = Math.max(0, safeScrollHeight - clampedScrollTop - safeClientHeight);
          const trim = Math.floor(Math.min(shrinkBufferPx, belowViewport));
          if (trim > 0) {
            trimmedBufferPx = trim;
            shrinkBufferPx = Math.max(0, shrinkBufferPx - trim);
          }
        }
      }
    } else if (!autoFollow && scrollingDown && distanceFromBottom <= BOTTOM_SNAP_THRESHOLD_PX) {
      // 用户要求：退出跟随后仅在主动向下滚回真实底部 <= 24px 时恢复自动跟随并立即清零残留缓冲。
      autoFollow = true;
      if (shrinkBufferPx > 0) {
        trimmedBufferPx = shrinkBufferPx;
        shrinkBufferPx = 0;
      }
    }

    showJumpToBottom = distanceFromBottom > SCROLL_BUTTON_SHOW_THRESHOLD_PX;
    const state = emitIfChanged();
    return {
      distanceFromBottom,
      isProgrammatic: false,
      scrollingUp,
      scrollingDown,
      trimmedBufferPx,
      state,
    };
  }

  function onContentResize(input: ScrollAnchorContentResizeInput): ScrollAnchorContentResizeResult {
    const beforeH = toNonNegativeFinite(input.beforeContentHeight);
    const afterH = toNonNegativeFinite(input.afterContentHeight);
    const viewportH = toNonNegativeFinite(input.clientHeight);
    const allowAbsorb = input.allowAbsorb !== false;
    const delta = afterH - beforeH;
    const prevBuffer = shrinkBufferPx;

    // 明确禁止吸收的场景（切会话、活动分组自动折叠、手动切换 Mermaid 源码/图表、调宽、空态）
    // 以及内容已短于或等于视口不再溢出的场景，均立即清零底部收缩缓冲，避免残留空白或幽灵滚动条。
    if (!allowAbsorb || viewportH <= 0 || afterH <= viewportH) {
      shrinkBufferPx = 0;
    } else if (delta < -RESIZE_DELTA_EPSILON_PX) {
      if (autoFollow && beforeH > viewportH) {
        const cap = computeShrinkBufferCapPx(viewportH);
        const nextBuffer = Math.min(cap, Math.max(0, Math.round(shrinkBufferPx + -delta)));
        shrinkBufferPx = nextBuffer;
      }
    } else if (delta > RESIZE_DELTA_EPSILON_PX && shrinkBufferPx > 0) {
      // 后续内容增长先单向消费既有收缩缓冲，避免页面抖动
      const consumed = Math.min(shrinkBufferPx, delta);
      shrinkBufferPx = Math.max(0, Math.round(shrinkBufferPx - consumed));
    }

    const bufferChanged = shrinkBufferPx !== prevBuffer;
    const state = emitIfChanged();
    return {
      shrinkBufferPx,
      bufferChanged,
      delta,
      shouldPinToBottom: autoFollow,
      state,
    };
  }

  function pinToBottomNow(): ScrollAnchorState {
    autoFollow = true;
    shrinkBufferPx = 0;
    showJumpToBottom = false;
    programmaticScrollUntilMs = 0;
    return emitIfChanged();
  }

  function markProgrammaticScroll(nowMs?: number, durationMs?: number): ScrollAnchorState {
    const now = typeof nowMs === "number" && Number.isFinite(nowMs) ? nowMs : nowFn();
    const duration = typeof durationMs === "number" && Number.isFinite(durationMs) && durationMs > 0 ? durationMs : defaultSuppressMs;
    programmaticScrollUntilMs = Math.max(programmaticScrollUntilMs, now + duration);
    return emitIfChanged();
  }

  function clearProgrammaticScroll(): ScrollAnchorState {
    programmaticScrollUntilMs = 0;
    return emitIfChanged();
  }

  function syncScrollTop(scrollTop: number): void {
    if (Number.isFinite(scrollTop)) {
      lastScrollTop = Math.max(0, scrollTop);
    }
  }

  function reset(resetOptions?: { readonly autoFollow?: boolean }): ScrollAnchorState {
    autoFollow = resetOptions?.autoFollow !== false;
    showJumpToBottom = false;
    shrinkBufferPx = 0;
    programmaticScrollUntilMs = 0;
    lastScrollTop = null;
    return emitIfChanged();
  }

  function subscribe(listener: ScrollAnchorListener): () => void {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  }

  return {
    getState: () => cachedState,
    subscribe,
    onUserScrollIntent,
    onScroll,
    onContentResize,
    jumpToBottom: pinToBottomNow,
    onUserSendMessage: pinToBottomNow,
    markProgrammaticScroll,
    clearProgrammaticScroll,
    shouldWriteScrollTop,
    syncScrollTop,
    reset,
  };
}

/** 内部可滚动子容器的轻量结构契约（同时兼容真实 DOM Element 与单测 mock 节点） */
export interface ScrollableNodeLike {
  readonly tagName?: string;
  readonly scrollHeight?: number;
  readonly clientHeight?: number;
  readonly scrollTop?: number;
  readonly parentElement?: ScrollableNodeLike | null;
  readonly classList?: { contains?: (token: string) => boolean } | null;
  readonly dataset?: Record<string, string | undefined> | null;
}

export interface ComputedScrollStyleLike {
  readonly overflowY?: string;
  readonly overscrollBehaviorY?: string;
}

const NESTED_SCROLL_BOUNDARY_CLASSES = ["tool-body", "tool-output", "turn-plan", "task-plan"] as const;

function isKnownNestedScrollBoundary(node: ScrollableNodeLike): boolean {
  if (typeof node.tagName === "string" && node.tagName.toUpperCase() === "PRE") {
    return true;
  }
  if (node.dataset?.scrollBoundary === "true") {
    return true;
  }
  const classList = node.classList;
  if (classList && typeof classList.contains === "function") {
    for (const cls of NESTED_SCROLL_BOUNDARY_CLASSES) {
      if (classList.contains(cls)) return true;
    }
  }
  return false;
}

/**
 * 判断滚轮/触控目标节点与外层消息容器之间，是否存在能继续消费本次纵向滚动
 * （或经 `overscroll-behavior-y: contain|none` 阻断链式滚动）的内部可滚容器
 * （例如代码块 `<pre>`、`.tool-body`、`.tool-output`、任务清单 `.turn-plan`）。
 *
 * 严格遵循 `docs/product-standards/core/product-behavior.md` 第 66 行与 `assets/harness/ui/scroll-follow.js`：
 * 悬停在仍可内部滚动的子容器时仅由内层消费滚轮，不得误触发外层跟底解锁。
 */
export function canNestedVerticalScrollConsume(
  target: ScrollableNodeLike | EventTarget | null | undefined,
  root: ScrollableNodeLike | Element | null | undefined,
  deltaY: number,
  resolveStyle?: (node: ScrollableNodeLike) => ComputedScrollStyleLike | null,
): boolean {
  if (!Number.isFinite(deltaY) || deltaY === 0 || !root || !target || typeof target !== "object") {
    return false;
  }

  const startCandidate = target as ScrollableNodeLike;
  // 文本节点无 scrollHeight/tagName，退回其 parentElement
  let node: ScrollableNodeLike | null | undefined =
    typeof startCandidate.scrollHeight === "number" || typeof startCandidate.tagName === "string" ? startCandidate : startCandidate.parentElement;

  const getStyle =
    resolveStyle ??
    (current => {
      if (typeof getComputedStyle === "function" && typeof Element === "function" && current instanceof Element) {
        return getComputedStyle(current);
      }
      return null;
    });

  while (node && node !== root) {
    const scrollHeight = typeof node.scrollHeight === "number" && Number.isFinite(node.scrollHeight) ? node.scrollHeight : 0;
    const clientHeight = typeof node.clientHeight === "number" && Number.isFinite(node.clientHeight) ? node.clientHeight : 0;
    if (scrollHeight > clientHeight + 1) {
      const style = getStyle(node);
      const overflowY = style?.overflowY ?? "";
      const isScrollableStyle = /auto|scroll|overlay/.test(overflowY);
      const isKnownBoundary = isKnownNestedScrollBoundary(node);

      if (isScrollableStyle || (style === null && isKnownBoundary)) {
        const scrollTop = typeof node.scrollTop === "number" && Number.isFinite(node.scrollTop) ? node.scrollTop : 0;
        const canScrollInDir = deltaY < 0 ? scrollTop > 0.5 : scrollTop + clientHeight < scrollHeight - 0.5;
        const overscroll = style?.overscrollBehaviorY;
        if (canScrollInDir || overscroll === "contain" || overscroll === "none") {
          return true;
        }
      }
    }
    node = node.parentElement;
  }

  return false;
}
