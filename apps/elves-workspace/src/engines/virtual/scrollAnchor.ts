/**
 * 会话正文虚拟滚动锚点状态机（纯逻辑，零 DOM 强耦合）。
 *
 * 严格遵循 `docs/product-standards/sessions/conversation.md#流式展示与滚动跟随` 及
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

// 用户要求（docs/product-standards/sessions/conversation.md#流式展示与滚动跟随）：
// ResponseSpacer 底部收缩缓冲绝对上限为 160px，与 35% 视口高度取较小值，防止矮视口被过厚空白撑开或高视口残留大块留白。
export const MAX_SCROLL_SHRINK_BUFFER_PX = 160;

// 用户要求（docs/product-standards/sessions/conversation.md#流式展示与滚动跟随）：
// ResponseSpacer 底部收缩缓冲视口占比上限为 35%（与 160px 共同构成 min(floor(clientHeight * 0.35), 160)）。
export const MAX_SCROLL_SHRINK_BUFFER_VIEWPORT_RATIO = 0.35;

// 用户要求（docs/product-standards/sessions/conversation.md#流式展示与滚动跟随）：
// 退出贴底跟随后，用户主动向下滚动回到真实底部 <= 24px 才恢复自动跟随并清零底部收缩缓冲。
export const BOTTOM_SNAP_THRESHOLD_PX = 24;

// 用户要求（docs/product-standards/sessions/conversation.md#流式展示与滚动跟随）：
// “回到底部”圆形跳转按钮在距真实底部 > 100px 时显现，与 autoFollow 解除跟随状态解耦。
export const SCROLL_BUTTON_SHOW_THRESHOLD_PX = 100;

// 用户要求（docs/product-standards/sessions/conversation.md#流式展示与滚动跟随）：
// 位移 < 1px 时不重复写入 scrollTop，避免 60fps 同行吐字覆盖浏览器合成器线程的鼠标滚轮平滑滚动动画。
export const SCROLL_TOP_WRITE_EPSILON_PX = 1;

/** 程序写入 scrollTop 后的默认异步 scroll 事件抑制窗口时长（ms） */
export const DEFAULT_PROGRAMMATIC_SCROLL_SUPPRESS_MS = 120;
/** 程序写入 scrollTop 目标落点回声容差（px）：仅吸收目标落点回声，放行移动端/触控板真实惯性滚动 */
export const PROGRAMMATIC_SCROLL_ECHO_EPSILON_PX = 1.5;

// 按 6072e9be6 恢复（LP-0825）：旧位置 assets/harness/ui/scroll-follow.js:472-485,734-745
// 编程式导航保护窗口（smooth 1200ms / instant 160ms）及抵达目标 <=1.5px 后的 80ms 尾帧容错窗口。
export const DEFAULT_PROGRAMMATIC_NAV_SMOOTH_MS = 1200;
export const DEFAULT_PROGRAMMATIC_NAV_INSTANT_MS = 160;
export const PROGRAMMATIC_NAV_ARRIVAL_EPSILON_PX = 1.5;
export const PROGRAMMATIC_NAV_TAIL_SETTLE_MS = 80;

// 按 6072e9be6 恢复（LP-0824）：旧位置 assets/harness/ui/scroll-follow.js:447-456,766-777
// 输入区折叠态触底展开触发 180ms 高度过渡与 6px gap 增高时的 6px 额外容差与 220ms 跟底保护窗口。
export const BLOCKED_EXPAND_EXTRA_TOLERANCE_PX = 6;
export const BLOCKED_EXPAND_HOLD_MS = 220;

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
  /** 阶段 1（1-5）：本次 scroll 是否由明确的用户滚动交互触发（拖拽滚动条、触屏拖拽/惯性、划词拖边、键盘切焦点等） */
  readonly userInitiated?: boolean;
}

export interface ScrollAnchorViewportMetricsInput {
  readonly scrollTop: number;
  readonly scrollHeight: number;
  readonly clientHeight: number;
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
  /** 按 6072e9be6 恢复（LP-0824）：是否因输入区折叠或 DETACHED 模式阻止自动重吸附 */
  readonly isBlockedFromReengage?: () => boolean;
  /** 按 6072e9be6 恢复（LP-0824）：处于 blocked 状态且用户主动触底下滑时的解锁回调 */
  readonly onBottomScrollWhileBlocked?: () => void;
  readonly onReengage?: (info: { readonly reason: string }) => void;
  readonly onDisengage?: (info: { readonly reason: string }) => void;
}

export interface ProgrammaticNavigationOptions {
  readonly smooth?: boolean;
  readonly targetTop?: number | null;
  readonly durationMs?: number;
  readonly nowMs?: number;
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
  /** 同步非 scroll 事件引起的视口距底变化（如 Mermaid 切换、离底后台流式增长、过程明细展开/折叠）对回底按钮显隐的影响，不修改 autoFollow 或 lastScrollTop */
  syncJumpToBottomVisibility: (input: ScrollAnchorViewportMetricsInput) => ScrollAnchorState;
  /** 触屏在底部松手自动补完展开输入区后，若已解除 blocked 且距真实底边在阈值内，原子恢复贴底自动跟随与 220ms 展开容差保护 */
  reengageAtBottomIfUnblocked?: (input: ScrollAnchorViewportMetricsInput & { readonly nowMs?: number }) => ScrollAnchorState;
  jumpToBottom: () => ScrollAnchorState;
  onUserSendMessage: () => ScrollAnchorState;
  markProgrammaticScroll: (nowMs?: number, durationMs?: number) => ScrollAnchorState;
  clearProgrammaticScroll: () => ScrollAnchorState;
  /** 按 6072e9be6 恢复（LP-0825）：开启编程式导航保护窗口并强制脱附，防止近底导航误触发 reengage 与已读上报 */
  beginProgrammaticNavigation: (options?: ProgrammaticNavigationOptions) => ScrollAnchorState;
  isProgrammaticNavigationActive: (nowMs?: number) => boolean;
  clearProgrammaticNavigation: () => void;
  /** 按 6072e9be6 恢复（LP-0824）：施加临时底部贴附额外容差（默认 220ms） */
  armExtraTolerance: (tolerancePx: number, durationMs?: number, nowMs?: number) => void;
  shouldWriteScrollTop: (currentScrollTop: number, targetScrollTop: number) => boolean;
  syncScrollTop: (scrollTop: number) => void;
  getLastScrollTop: () => number | null;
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

interface ScrollAnchorRuntime {
  autoFollow: boolean;
  showJumpToBottom: boolean;
  shrinkBufferPx: number;
  programmaticScrollUntilMs: number;
  programmaticScrollTargetTop: number | null;
  readonly programmaticScrollTargets: number[];
  programmaticNavUntilMs: number;
  programmaticNavTargetTop: number | null;
  extraTolerancePx: number;
  extraToleranceUntilMs: number;
  holdFollowUntilMs: number;
  lastScrollTop: number | null;
  cachedState: ScrollAnchorState;
  readonly listeners: Set<ScrollAnchorListener>;
  readonly options: ScrollAnchorControllerOptions;
  readonly resolveNow: (nowMs?: number) => number;
}

function clearRuntimeToleranceHold(rt: ScrollAnchorRuntime): void {
  rt.extraTolerancePx = 0;
  rt.extraToleranceUntilMs = 0;
  rt.holdFollowUntilMs = 0;
}

const MAX_PROGRAMMATIC_SCROLL_TARGETS = 8;

function clearRuntimeProgrammaticScroll(rt: ScrollAnchorRuntime): void {
  rt.programmaticScrollUntilMs = 0;
  rt.programmaticScrollTargetTop = null;
  rt.programmaticScrollTargets.length = 0;
}

function matchesAnyProgrammaticScrollTarget(rt: ScrollAnchorRuntime, clampedScrollTop: number, maxScrollTop: number): boolean {
  if (rt.programmaticScrollTargetTop === null && rt.programmaticScrollTargets.length === 0) {
    return true;
  }
  for (let i = rt.programmaticScrollTargets.length - 1; i >= 0; i -= 1) {
    const candidate = Math.min(maxScrollTop, rt.programmaticScrollTargets[i]!);
    if (Math.abs(clampedScrollTop - candidate) <= PROGRAMMATIC_SCROLL_ECHO_EPSILON_PX) {
      return true;
    }
  }
  if (rt.programmaticScrollTargetTop !== null) {
    const effectiveTargetTop = Math.min(maxScrollTop, rt.programmaticScrollTargetTop);
    return Math.abs(clampedScrollTop - effectiveTargetTop) <= PROGRAMMATIC_SCROLL_ECHO_EPSILON_PX;
  }
  return false;
}

function clearRuntimeProgrammaticNavigation(rt: ScrollAnchorRuntime): void {
  rt.programmaticNavUntilMs = 0;
  rt.programmaticNavTargetTop = null;
}

function isRuntimeProgrammaticNavigationActive(rt: ScrollAnchorRuntime, nowMs?: number): boolean {
  if (rt.programmaticNavUntilMs <= 0) return false;
  const now = rt.resolveNow(nowMs);
  if (now >= rt.programmaticNavUntilMs) {
    clearRuntimeProgrammaticNavigation(rt);
    return false;
  }
  return true;
}

function armRuntimeExtraTolerance(rt: ScrollAnchorRuntime, tolerancePx: number, durationMs: number = BLOCKED_EXPAND_HOLD_MS, nowMs?: number): void {
  if (!(Number.isFinite(tolerancePx) && tolerancePx > 0)) return;
  const now = rt.resolveNow(nowMs);
  const ms = Number.isFinite(durationMs) && durationMs > 0 ? durationMs : BLOCKED_EXPAND_HOLD_MS;
  rt.extraTolerancePx = Math.max(now < rt.extraToleranceUntilMs ? rt.extraTolerancePx : 0, tolerancePx);
  rt.extraToleranceUntilMs = Math.max(rt.extraToleranceUntilMs, now + ms);
}

function effectiveRuntimeBottomThreshold(rt: ScrollAnchorRuntime, now: number): number {
  const activeExtra = now < rt.extraToleranceUntilMs ? rt.extraTolerancePx : 0;
  return BOTTOM_SNAP_THRESHOLD_PX + activeExtra;
}

function emitRuntimeIfChanged(rt: ScrollAnchorRuntime): ScrollAnchorState {
  if (
    rt.cachedState.autoFollow === rt.autoFollow &&
    rt.cachedState.showJumpToBottom === rt.showJumpToBottom &&
    rt.cachedState.shrinkBufferPx === rt.shrinkBufferPx &&
    rt.cachedState.programmaticScrollUntilMs === rt.programmaticScrollUntilMs
  ) {
    return rt.cachedState;
  }
  rt.cachedState = Object.freeze({
    autoFollow: rt.autoFollow,
    showJumpToBottom: rt.showJumpToBottom,
    shrinkBufferPx: rt.shrinkBufferPx,
    programmaticScrollUntilMs: rt.programmaticScrollUntilMs,
  });
  for (const listener of rt.listeners) {
    listener(rt.cachedState);
  }
  return rt.cachedState;
}

function trimShrinkBufferOnScrollUp(
  rt: ScrollAnchorRuntime,
  safeScrollHeight: number,
  safeClientHeight: number,
  clampedScrollTop: number,
  bufferBeforeTrim: number,
): number {
  if (rt.shrinkBufferPx <= 0) return 0;
  const realContentHeight = Math.max(0, safeScrollHeight - bufferBeforeTrim);
  if (realContentHeight <= safeClientHeight) {
    const trimmed = rt.shrinkBufferPx;
    rt.shrinkBufferPx = 0;
    return trimmed;
  }
  const belowViewport = Math.max(0, safeScrollHeight - clampedScrollTop - safeClientHeight);
  const trim = Math.floor(Math.min(rt.shrinkBufferPx, belowViewport));
  if (trim <= 0) return 0;
  rt.shrinkBufferPx = Math.max(0, rt.shrinkBufferPx - trim);
  return trim;
}

function processScrollAnchorScroll(rt: ScrollAnchorRuntime, input: ScrollAnchorScrollInput): ScrollAnchorScrollResult {
  const safeClientHeight = toNonNegativeFinite(input.clientHeight);
  const safeScrollHeight = toNonNegativeFinite(input.scrollHeight);
  const maxScrollTop = Math.max(0, safeScrollHeight - safeClientHeight);
  const rawScrollTop = Number.isFinite(input.scrollTop) ? input.scrollTop : 0;
  // 钳制到合法滚动范围 [0, maxScrollTop]，防止 macOS/iOS 顶部或底部弹性越界回弹误判滚动方向。
  const clampedScrollTop = Math.max(0, Math.min(maxScrollTop, rawScrollTop));
  const now = rt.resolveNow(input.nowMs);

  const bufferBeforeTrim = rt.shrinkBufferPx;
  // 真实内容距底距离需扣除当前底部收缩缓冲，避免垫片高度扭曲距底判定与 100px 按钮阈值。
  const distanceFromBottom = Math.max(0, safeScrollHeight - bufferBeforeTrim - safeClientHeight - clampedScrollTop);

  // 按 6072e9be6 恢复（LP-0825）：旧位置 assets/harness/ui/scroll-follow.js:734-745
  if (isRuntimeProgrammaticNavigationActive(rt, now)) {
    rt.lastScrollTop = clampedScrollTop;
    if (rt.programmaticNavTargetTop !== null && Math.abs(clampedScrollTop - rt.programmaticNavTargetTop) <= PROGRAMMATIC_NAV_ARRIVAL_EPSILON_PX) {
      // 已抵达目标落点：收缩为 80ms 尾帧容错窗口吸收浏览器补发末帧 scroll，彻底杜绝近底误 reengage。
      rt.programmaticNavUntilMs = Math.min(rt.programmaticNavUntilMs, now + PROGRAMMATIC_NAV_TAIL_SETTLE_MS);
    }
    rt.showJumpToBottom = distanceFromBottom > SCROLL_BUTTON_SHOW_THRESHOLD_PX;
    const state = emitRuntimeIfChanged(rt);
    return { distanceFromBottom, isProgrammatic: true, scrollingUp: false, scrollingDown: false, trimmedBufferPx: 0, state };
  }

  const inProgrammaticWindow = rt.programmaticScrollUntilMs > 0 && now < rt.programmaticScrollUntilMs;
  if (inProgrammaticWindow) {
    if (matchesAnyProgrammaticScrollTarget(rt, clampedScrollTop, maxScrollTop)) {
      const latestTarget = rt.programmaticScrollTargetTop === null ? clampedScrollTop : Math.min(maxScrollTop, rt.programmaticScrollTargetTop);
      rt.lastScrollTop = rt.autoFollow ? Math.max(clampedScrollTop, latestTarget) : clampedScrollTop;
      rt.showJumpToBottom = distanceFromBottom > SCROLL_BUTTON_SHOW_THRESHOLD_PX;
      const state = emitRuntimeIfChanged(rt);
      return { distanceFromBottom, isProgrammatic: true, scrollingUp: false, scrollingDown: false, trimmedBufferPx: 0, state };
    }
    // 移动端/触控板惯性滚动期间（touchend 后无新 touchmove/wheel）：ResizeObserver 锚点修正仅允许吸收其目标落点回声；
    // 一旦真实 scrollTop 偏离程序写入目标超过 1.5px，说明用户合成器惯性仍在推进，立即解除抑制转入真实用户滚动结算。
    clearRuntimeProgrammaticScroll(rt);
  } else if (rt.programmaticScrollUntilMs > 0) {
    // 抑制窗口已到期时主动归零，保持状态快照干净
    clearRuntimeProgrammaticScroll(rt);
  }

  const wasFollowing = rt.autoFollow;
  const prevClamped = rt.lastScrollTop === null ? clampedScrollTop : Math.max(0, Math.min(maxScrollTop, rt.lastScrollTop));
  const rawScrollingUp = rt.lastScrollTop !== null && clampedScrollTop < prevClamped - SCROLL_DIRECTION_EPSILON_PX;
  // 阶段 1（1-5）：处于跟随态时，滚动位置变小但并非用户操作（如标签页推栏/宽度变化/换行/草稿增高导致浏览器钳低 scrollTop）须继续跟随；
  // 滚轮、触摸、方向键/翻页键与消息导航通过专用入口提前解除跟随，滚动条拖拽/触屏惯性/划词拖边/键盘切焦点通过 userInitiated=true 解除。
  const scrollingUp = rawScrollingUp && (!wasFollowing || input.userInitiated === true);
  const scrollingDown = rt.lastScrollTop !== null && clampedScrollTop > prevClamped + SCROLL_DIRECTION_EPSILON_PX;
  rt.lastScrollTop = clampedScrollTop;

  let trimmedBufferPx = 0;
  const threshold = effectiveRuntimeBottomThreshold(rt, now);
  const blocked = rt.options.isBlockedFromReengage?.() === true;

  if (scrollingUp) {
    rt.autoFollow = false;
    clearRuntimeToleranceHold(rt);
    // 用户向上滚动时，将已移出视口底边之外的底部缓冲向下取整无感裁减（避免高 DPI 小数 scrollTop 多裁 1px 触发二次 clamp）。
    trimmedBufferPx = trimShrinkBufferOnScrollUp(rt, safeScrollHeight, safeClientHeight, clampedScrollTop, bufferBeforeTrim);
    if (wasFollowing) rt.options.onDisengage?.({ reason: "scroll" });
  } else if (blocked) {
    // 按 6072e9be6 恢复（LP-0824）：旧位置 assets/harness/ui/scroll-follow.js:767-778
    // 输入区从折叠态触底展开会触发 180ms 高度过渡与 6px gap 增高；在过渡窗口内保护贴底态不被后续惯性 scroll 反推脱附。
    if (scrollingDown && distanceFromBottom <= threshold && typeof rt.options.onBottomScrollWhileBlocked === "function") {
      rt.options.onBottomScrollWhileBlocked();
      rt.autoFollow = rt.options.isBlockedFromReengage?.() !== true;
      if (rt.autoFollow) {
        armRuntimeExtraTolerance(rt, BLOCKED_EXPAND_EXTRA_TOLERANCE_PX, BLOCKED_EXPAND_HOLD_MS, now);
        rt.holdFollowUntilMs = Math.max(rt.holdFollowUntilMs, now + BLOCKED_EXPAND_HOLD_MS);
        if (rt.shrinkBufferPx > 0) {
          trimmedBufferPx = rt.shrinkBufferPx;
          rt.shrinkBufferPx = 0;
        }
      }
    } else {
      rt.autoFollow = false;
    }
  } else if (wasFollowing) {
    if (now < rt.holdFollowUntilMs) {
      rt.autoFollow = true;
    }
  } else if (scrollingDown && distanceFromBottom <= threshold) {
    // 用户要求：退出跟随后仅在主动向下滚回真实底部 <= 24px（含过渡容差）时恢复自动跟随并立即清零残留缓冲。
    rt.autoFollow = true;
    if (now < rt.extraToleranceUntilMs) {
      rt.holdFollowUntilMs = Math.max(rt.holdFollowUntilMs, rt.extraToleranceUntilMs);
    }
    if (rt.shrinkBufferPx > 0) {
      trimmedBufferPx = rt.shrinkBufferPx;
      rt.shrinkBufferPx = 0;
    }
  }

  rt.showJumpToBottom = distanceFromBottom > SCROLL_BUTTON_SHOW_THRESHOLD_PX;
  const state = emitRuntimeIfChanged(rt);
  if (!wasFollowing && rt.autoFollow) {
    rt.options.onReengage?.({ reason: "scroll" });
  }
  return { distanceFromBottom, isProgrammatic: false, scrollingUp, scrollingDown, trimmedBufferPx, state };
}

function processScrollAnchorContentResize(rt: ScrollAnchorRuntime, input: ScrollAnchorContentResizeInput): ScrollAnchorContentResizeResult {
  const beforeH = toNonNegativeFinite(input.beforeContentHeight);
  const afterH = toNonNegativeFinite(input.afterContentHeight);
  const viewportH = toNonNegativeFinite(input.clientHeight);
  const allowAbsorb = input.allowAbsorb !== false;
  const delta = afterH - beforeH;
  const prevBuffer = rt.shrinkBufferPx;

  // 明确禁止吸收的场景（切会话、活动分组自动折叠、手动切换 Mermaid 源码/图表、调宽、空态）
  // 以及内容已短于或等于视口不再溢出的场景，均立即清零底部收缩缓冲，避免残留空白或幽灵滚动条。
  if (!allowAbsorb || viewportH <= 0 || afterH <= viewportH) {
    rt.shrinkBufferPx = 0;
  } else if (delta < -RESIZE_DELTA_EPSILON_PX) {
    if (rt.autoFollow && beforeH > viewportH) {
      const cap = computeShrinkBufferCapPx(viewportH);
      const nextBuffer = Math.min(cap, Math.max(0, Math.round(rt.shrinkBufferPx + -delta)));
      rt.shrinkBufferPx = nextBuffer;
    }
  } else if (delta > RESIZE_DELTA_EPSILON_PX && rt.shrinkBufferPx > 0) {
    // 后续内容增长先单向消费既有收缩缓冲，避免页面抖动
    const consumed = Math.min(rt.shrinkBufferPx, delta);
    rt.shrinkBufferPx = Math.max(0, Math.round(rt.shrinkBufferPx - consumed));
  }

  const bufferChanged = rt.shrinkBufferPx !== prevBuffer;
  const state = emitRuntimeIfChanged(rt);
  return {
    shrinkBufferPx: rt.shrinkBufferPx,
    bufferChanged,
    delta,
    shouldPinToBottom: rt.autoFollow,
    state,
  };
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
  const listeners = new Set<ScrollAnchorListener>();
  if (options.onChange) {
    listeners.add(options.onChange);
  }

  const rt: ScrollAnchorRuntime = {
    autoFollow: initialAutoFollow,
    showJumpToBottom: false,
    shrinkBufferPx: 0,
    programmaticScrollUntilMs: 0,
    programmaticScrollTargetTop: null,
    programmaticScrollTargets: [],
    programmaticNavUntilMs: 0,
    programmaticNavTargetTop: null,
    extraTolerancePx: 0,
    extraToleranceUntilMs: 0,
    holdFollowUntilMs: 0,
    lastScrollTop: null,
    cachedState: Object.freeze({
      autoFollow: initialAutoFollow,
      showJumpToBottom: false,
      shrinkBufferPx: 0,
      programmaticScrollUntilMs: 0,
    }),
    listeners,
    options,
    resolveNow: (nowMs?: number) => (typeof nowMs === "number" && Number.isFinite(nowMs) ? nowMs : nowFn()),
  };

  // 按 6072e9be6 恢复（LP-0825）：旧位置 assets/harness/ui/scroll-follow.js:472-485
  // 导航栏（点击/拖扫/Alt+Up/Down/引用跳转/远端补载）触发瞬时或 smooth 多帧滚动时建立编程式导航保护窗口，
  // 期间消费全部派生的异步 scroll 事件并同步 lastTop，绝不因落点距底 <= 24px 误触发自动 reengage 与已读上报；
  // 仅当用户主动滚轮/触摸/拖动滚动条/按键滚动或点击回底按钮时立即解除保护并恢复跟底判定。
  function beginProgrammaticNavigation(navOptions: ProgrammaticNavigationOptions = {}): ScrollAnchorState {
    const smooth = Boolean(navOptions.smooth);
    const now = rt.resolveNow(navOptions.nowMs);
    const defaultDuration = smooth ? DEFAULT_PROGRAMMATIC_NAV_SMOOTH_MS : DEFAULT_PROGRAMMATIC_NAV_INSTANT_MS;
    const duration =
      typeof navOptions.durationMs === "number" && Number.isFinite(navOptions.durationMs) && navOptions.durationMs > 0
        ? navOptions.durationMs
        : defaultDuration;
    rt.autoFollow = false;
    clearRuntimeToleranceHold(rt);
    rt.programmaticNavTargetTop = typeof navOptions.targetTop === "number" && Number.isFinite(navOptions.targetTop) ? Math.max(0, navOptions.targetTop) : null;
    rt.programmaticNavUntilMs = now + duration;
    return emitRuntimeIfChanged(rt);
  }

  function onUserScrollIntent(direction: UserScrollDirection): ScrollAnchorState {
    // 无论上滑还是下滑，用户主动接管滚动后立即清零程序抑制与编程式导航保护窗口，绝不吞掉用户真实的后续 scroll 事件。
    clearRuntimeProgrammaticScroll(rt);
    clearRuntimeProgrammaticNavigation(rt);
    if (direction === "up") {
      // 用户要求：滚轮/触控/按键上滑瞬间解除贴底跟随，与 100px 按钮显现阈值完全解耦。
      const wasFollowing = rt.autoFollow;
      rt.autoFollow = false;
      clearRuntimeToleranceHold(rt);
      if (wasFollowing) options.onDisengage?.({ reason: "user" });
    }
    return emitRuntimeIfChanged(rt);
  }

  function pinToBottomNow(): ScrollAnchorState {
    rt.autoFollow = true;
    rt.shrinkBufferPx = 0;
    rt.showJumpToBottom = false;
    clearRuntimeProgrammaticScroll(rt);
    clearRuntimeProgrammaticNavigation(rt);
    clearRuntimeToleranceHold(rt);
    return emitRuntimeIfChanged(rt);
  }

  function markProgrammaticScroll(nowMs?: number, durationMs?: number): ScrollAnchorState {
    const now = rt.resolveNow(nowMs);
    if (rt.programmaticScrollUntilMs <= 0 || now >= rt.programmaticScrollUntilMs) {
      rt.programmaticScrollTargets.length = 0;
    }
    const duration = typeof durationMs === "number" && Number.isFinite(durationMs) && durationMs > 0 ? durationMs : defaultSuppressMs;
    rt.programmaticScrollUntilMs = Math.max(rt.programmaticScrollUntilMs, now + duration);
    rt.programmaticScrollTargetTop = null;
    return emitRuntimeIfChanged(rt);
  }

  function clearProgrammaticScroll(): ScrollAnchorState {
    clearRuntimeProgrammaticScroll(rt);
    clearRuntimeProgrammaticNavigation(rt);
    return emitRuntimeIfChanged(rt);
  }

  function syncScrollTop(scrollTop: number): void {
    if (Number.isFinite(scrollTop)) {
      const clamped = Math.max(0, scrollTop);
      rt.lastScrollTop = clamped;
      if (rt.programmaticScrollUntilMs > 0) {
        rt.programmaticScrollTargetTop = clamped;
        const lastRecorded = rt.programmaticScrollTargets[rt.programmaticScrollTargets.length - 1];
        if (lastRecorded === undefined || Math.abs(lastRecorded - clamped) > SCROLL_DIRECTION_EPSILON_PX) {
          if (rt.programmaticScrollTargets.length >= MAX_PROGRAMMATIC_SCROLL_TARGETS) {
            rt.programmaticScrollTargets.shift();
          }
          rt.programmaticScrollTargets.push(clamped);
        }
      }
    }
  }

  function syncJumpToBottomVisibility(input: ScrollAnchorViewportMetricsInput): ScrollAnchorState {
    const safeScrollHeight = toNonNegativeFinite(input.scrollHeight);
    const safeClientHeight = toNonNegativeFinite(input.clientHeight);
    if (safeClientHeight <= 0) return rt.cachedState;
    const maxScrollTop = Math.max(0, safeScrollHeight - safeClientHeight);
    const clampedScrollTop = Math.max(0, Math.min(maxScrollTop, toNonNegativeFinite(input.scrollTop)));
    const distanceFromBottom = Math.max(0, safeScrollHeight - rt.shrinkBufferPx - safeClientHeight - clampedScrollTop);
    rt.showJumpToBottom = distanceFromBottom > SCROLL_BUTTON_SHOW_THRESHOLD_PX;
    return emitRuntimeIfChanged(rt);
  }

  function reengageAtBottomIfUnblocked(input: ScrollAnchorViewportMetricsInput & { readonly nowMs?: number }): ScrollAnchorState {
    const safeScrollHeight = toNonNegativeFinite(input.scrollHeight);
    const safeClientHeight = toNonNegativeFinite(input.clientHeight);
    if (safeClientHeight <= 0) return rt.cachedState;
    const now = rt.resolveNow(input.nowMs);
    const maxScrollTop = Math.max(0, safeScrollHeight - safeClientHeight);
    const clampedScrollTop = Math.max(0, Math.min(maxScrollTop, toNonNegativeFinite(input.scrollTop)));
    const distanceFromBottom = Math.max(0, safeScrollHeight - rt.shrinkBufferPx - safeClientHeight - clampedScrollTop);
    const threshold = effectiveRuntimeBottomThreshold(rt, now);
    if (rt.options.isBlockedFromReengage?.() === true || distanceFromBottom > threshold) {
      return rt.cachedState;
    }
    const wasFollowing = rt.autoFollow;
    rt.autoFollow = true;
    rt.shrinkBufferPx = 0;
    rt.showJumpToBottom = false;
    rt.lastScrollTop = clampedScrollTop;
    armRuntimeExtraTolerance(rt, BLOCKED_EXPAND_EXTRA_TOLERANCE_PX, BLOCKED_EXPAND_HOLD_MS, now);
    rt.holdFollowUntilMs = Math.max(rt.holdFollowUntilMs, now + BLOCKED_EXPAND_HOLD_MS);
    const state = emitRuntimeIfChanged(rt);
    if (!wasFollowing) {
      rt.options.onReengage?.({ reason: "scroll" });
    }
    return state;
  }

  function reset(resetOptions?: { readonly autoFollow?: boolean }): ScrollAnchorState {
    rt.autoFollow = resetOptions?.autoFollow !== false;
    rt.showJumpToBottom = false;
    rt.shrinkBufferPx = 0;
    clearRuntimeProgrammaticScroll(rt);
    clearRuntimeProgrammaticNavigation(rt);
    clearRuntimeToleranceHold(rt);
    rt.lastScrollTop = null;
    return emitRuntimeIfChanged(rt);
  }

  function subscribe(listener: ScrollAnchorListener): () => void {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  }

  return {
    getState: () => rt.cachedState,
    subscribe,
    onUserScrollIntent,
    onScroll: input => processScrollAnchorScroll(rt, input),
    onContentResize: input => processScrollAnchorContentResize(rt, input),
    syncJumpToBottomVisibility,
    reengageAtBottomIfUnblocked,
    jumpToBottom: pinToBottomNow,
    onUserSendMessage: pinToBottomNow,
    markProgrammaticScroll,
    clearProgrammaticScroll,
    beginProgrammaticNavigation,
    isProgrammaticNavigationActive: nowMs => isRuntimeProgrammaticNavigationActive(rt, nowMs),
    clearProgrammaticNavigation: () => clearRuntimeProgrammaticNavigation(rt),
    armExtraTolerance: (tolerancePx, durationMs, nowMs) => armRuntimeExtraTolerance(rt, tolerancePx, durationMs, nowMs),
    shouldWriteScrollTop,
    syncScrollTop,
    getLastScrollTop: () => rt.lastScrollTop,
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
 * 严格遵循 `docs/product-standards/sessions/conversation.md#流式展示与滚动跟随` 与 `assets/harness/ui/scroll-follow.js`：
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
