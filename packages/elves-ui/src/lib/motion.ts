// 全站统一动效参数与过渡等待原语（零业务依赖，作为 js-lock-ui-motion 唯一真源；
// 供手机独立整页、PC 左右推栏、搜索框、弹窗、遮罩层、高频效率菜单与顶部 Toast 共用）。
// 用户要求（2026-12-09）：
// 1. 弹入统一 220ms 先快后慢（cubic-bezier(0.22,1,0.36,1)）；
//    弹出统一按 max(150ms, round(弹入 × 75%)) = 165ms 先慢后快（cubic-bezier(0.4,0,1,1)），
//    并同步叠加微缩放（0.96↔1）与透明度（0%↔100%）。
// 2. 与 packages/elves-ui/src/styles/workspace.css 中的 --motion-* 动效变量保持唯一真源对齐。

export const MOTION_EXIT_RATIO = 0.75;
export const MOTION_EXIT_MIN_MS = 150;

export function computePanelExitDurationMs(enterDurationMs: number): number {
  return Math.max(MOTION_EXIT_MIN_MS, Math.round(Number(enterDurationMs || 0) * MOTION_EXIT_RATIO));
}

export const MOTION_ENTER_MS = 220;
export const MOTION_EXIT_MS = computePanelExitDurationMs(MOTION_ENTER_MS); // 165
// 统一兜底超时：入场 +60ms 覆盖首帧调度抖动（280ms），退场 +40ms 覆盖末帧回调延迟（205ms）。
export const MOTION_ENTER_FALLBACK_MS = MOTION_ENTER_MS + 60; // 280
export const MOTION_EXIT_FALLBACK_MS = MOTION_EXIT_MS + 40; // 205

// 用户要求（OPT-002 & DESIGN.md 99.5）：菜单属于高频效率功能，打开必须 0ms 零延迟即时显示，
// 关闭保持 120ms（Ease-In 微缩放 + 透明度淡出），与 workspace.css --duration-menu-exit 保持同步。
export const MENU_EXIT_DURATION_MS = 120;
export const MENU_EXIT_FALLBACK_MS = MENU_EXIT_DURATION_MS + 40; // 160

export const MOTION_EASE_ENTER = "cubic-bezier(0.22, 1, 0.36, 1)";
export const MOTION_EASE_EXIT = "cubic-bezier(0.4, 0, 1, 1)";

export function nowMs(): number {
  const perf = globalThis.performance;
  return perf && typeof perf.now === "function" ? (perf.now() ?? Date.now()) : Date.now();
}

export function prefersReducedMotion(): boolean {
  const matcher = typeof matchMedia === "function" ? matchMedia : globalThis.matchMedia;
  return typeof matcher === "function" && matcher("(prefers-reduced-motion: reduce)")?.matches === true;
}

export interface CanAnimateMotionOptions {
  requireComputedStyle?: boolean;
}

export function canAnimateMotion(node: EventTarget | null | undefined, { requireComputedStyle = true }: CanAnimateMotionOptions = {}): boolean {
  if (!node || prefersReducedMotion()) return false;
  if (typeof node.addEventListener !== "function" || typeof setTimeout !== "function") return false;
  if (requireComputedStyle && (typeof window === "undefined" || typeof window.getComputedStyle !== "function")) {
    return false;
  }
  return true;
}

export interface WaitForMotionEndOptions {
  type?: "transition" | "animation";
  name?: string;
  fallbackMs?: number;
  listenAnimationCancel?: boolean;
  onFinish?: (() => void) | null;
}

export interface MotionEndHandle {
  active: boolean;
  finish: () => void;
  cancel: () => void;
}

/**
 * 等待一次 CSS transition 或 animation 结束，带目标/属性过滤、setTimeout 兜底与幂等 finish/cancel 控制。
 * 不监听 transitioncancel，防止入场中途反向打断时浏览器派发的旧取消事件提前掐断新退场动画。
 */
export function waitForMotionEnd(
  node: EventTarget | null | undefined,
  { type = "transition", name = "", fallbackMs = MOTION_EXIT_FALLBACK_MS, listenAnimationCancel = false, onFinish = null }: WaitForMotionEndOptions = {},
): MotionEndHandle {
  let done = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let onEnd: ((event: Event) => void) | null = null;
  const eventName = type === "animation" ? "animationend" : "transitionend";
  const cancelEventName = type === "animation" && listenAnimationCancel ? "animationcancel" : "";

  const cleanup = () => {
    if (timer != null) {
      clearTimeout(timer);
      timer = null;
    }
    if (onEnd) {
      node?.removeEventListener?.(eventName, onEnd);
      if (cancelEventName) node?.removeEventListener?.(cancelEventName, onEnd);
      onEnd = null;
    }
  };
  const finish = () => {
    if (done) return;
    done = true;
    cleanup();
    onFinish?.();
  };
  const cancel = () => {
    if (done) return;
    done = true;
    cleanup();
  };

  if (!node || typeof node.addEventListener !== "function" || typeof setTimeout !== "function") {
    finish();
    return { active: false, finish, cancel };
  }

  onEnd = (event: Event) => {
    if (event?.target && event.target !== node) return;
    if (name) {
      const actual = type === "animation" ? (event as AnimationEvent)?.animationName : (event as TransitionEvent)?.propertyName;
      if (actual && actual !== name) return;
    }
    finish();
  };
  node.addEventListener(eventName, onEnd);
  if (cancelEventName) node.addEventListener(cancelEventName, onEnd);
  timer = setTimeout(finish, fallbackMs);
  return { active: true, finish, cancel };
}

function finalizeDismissedMenuNode(node: HTMLElement): void {
  try {
    if (typeof node.hidePopover === "function" && node.matches?.(":popover-open")) {
      node.hidePopover();
    }
  } catch {}
  node.remove();
}

/*
 * 用户要求（OPT-002 & DESIGN.md 99.5）：动态卸载类菜单与日期时间浮层打开 0ms 即时显示，
 * 关闭统一播放 120ms Ease-In 微缩放淡出（MENU_EXIT_DURATION_MS）；关闭瞬间立即移除 id、
 * 设置 aria-hidden / inert 与 .ui-menu-closing（pointer-events: none），确保逻辑态立刻关闭且不挡点击；
 * 仅保留视觉节点（含 top-layer popover）退场 120ms 后执行 hidePopover() 与 remove()，
 * Node 虚拟 DOM 或减少动态模式下立即卸载。
 */
export function dismissMenuNode(node: HTMLElement | null | undefined, { immediate = false }: { immediate?: boolean } = {}): void {
  if (!node) return;
  if (node.dataset?.menuClosing === "true") {
    if (immediate) finalizeDismissedMenuNode(node);
    return;
  }
  if (node.id) node.removeAttribute("id");
  node.setAttribute("aria-hidden", "true");
  try {
    node.inert = true;
  } catch {}
  if (immediate || !node.isConnected || !canAnimateMotion(node)) {
    finalizeDismissedMenuNode(node);
    return;
  }
  if (node.dataset) node.dataset.menuClosing = "true";
  node.classList.add("ui-menu-closing");
  waitForMotionEnd(node, {
    type: "transition",
    fallbackMs: MENU_EXIT_FALLBACK_MS,
    onFinish: () => finalizeDismissedMenuNode(node),
  });
}

const pendingEnteringPulses = new WeakMap<HTMLElement, MotionEndHandle>();

/*
 * 用户要求（2026-12-16，补齐整个 UI 的动画）：一次性“入场脉冲”原语，对齐 6072e9be6 reader-layout.js 的 pulseTransientClass。
 * 短暂给元素写入 data-entering="true"，由对应样式（motion-reader.css、motion-shell.css）按该属性播放入场关键帧；
 * 动画结束或兜底超时（fallbackMs）后移除标记。用属性而不是类名：React 不管理该属性，组件重新渲染改 className 时不会冲掉进行中的入场动画。
 * 同一元素再次触发时先结算上一次并强制回流，保证每次都从头播放；减少动态效果或不支持动画时直接返回，不播入场（DESIGN.md 99.7）。
 * 动画时长与曲线只在样式里引用 --motion-* 变量，这里不写任何数值。
 */
export function pulseEnteringAttribute(element: HTMLElement | null | undefined, fallbackMs: number): void {
  if (!element || !canAnimateMotion(element)) return;
  const wasEntering = element.hasAttribute("data-entering");
  pendingEnteringPulses.get(element)?.cancel();
  if (wasEntering) {
    element.removeAttribute("data-entering");
    // 强制回流：仅同名动画在同一元素上尚未结束、连续重播时才需要回流重启关键帧；
    // 首次入场或上次动画已结束时直接写入 data-entering 即可播放，避免在重型标签挂载/切签提交帧触发 13~18ms 同步全树重排。
    void element.getBoundingClientRect();
  }
  element.setAttribute("data-entering", "true");
  const handle = waitForMotionEnd(element, {
    type: "animation",
    fallbackMs,
    onFinish: () => {
      if (pendingEnteringPulses.get(element) === handle) pendingEnteringPulses.delete(element);
      element.removeAttribute("data-entering");
    },
  });
  pendingEnteringPulses.set(element, handle);
}
