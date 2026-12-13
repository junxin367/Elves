// 全站统一动效参数与过渡等待原语（零业务依赖，供手机独立整页、PC 左右推栏、搜索框、弹窗、遮罩层与顶部 Toast 共用）。
// 用户要求（2026-12-09）：
// 1. 弹入统一 220ms 先快后慢（cubic-bezier(0.22,1,0.36,1)）；
//    弹出统一按 max(150ms, round(弹入 × 75%)) = 165ms 先慢后快（cubic-bezier(0.4,0,1,1)），并同步叠加微缩放（0.96↔1）与透明度（0%↔100%）。
// 2. 与 style.css @harness-shared-ui:start motion-tokens 中的 --motion-* 变量保持唯一真源对齐。

export const MOTION_EXIT_RATIO = 0.75;
export const MOTION_EXIT_MIN_MS = 150;

export function computePanelExitDurationMs(enterDurationMs) {
  return Math.max(MOTION_EXIT_MIN_MS, Math.round(Number(enterDurationMs || 0) * MOTION_EXIT_RATIO));
}

export const MOTION_ENTER_MS = 220;
export const MOTION_EXIT_MS = computePanelExitDurationMs(MOTION_ENTER_MS); // 165
// 统一兜底超时：入场 +60ms 覆盖首帧调度抖动（280ms），退场 +40ms 覆盖末帧回调延迟（205ms）。
export const MOTION_ENTER_FALLBACK_MS = MOTION_ENTER_MS + 60; // 280
export const MOTION_EXIT_FALLBACK_MS = MOTION_EXIT_MS + 40; // 205

export function nowMs() {
  const perf = globalThis.performance;
  return perf && typeof perf.now === "function" ? (perf.now() ?? Date.now()) : Date.now();
}

export function prefersReducedMotion() {
  const matcher = typeof matchMedia === "function" ? matchMedia : globalThis.matchMedia;
  return typeof matcher === "function" && matcher("(prefers-reduced-motion: reduce)")?.matches === true;
}

export function canAnimateMotion(node, { requireComputedStyle = true } = {}) {
  if (!node || prefersReducedMotion()) return false;
  if (typeof node.addEventListener !== "function" || typeof setTimeout !== "function") return false;
  if (requireComputedStyle && (typeof window === "undefined" || typeof window.getComputedStyle !== "function")) {
    return false;
  }
  return true;
}

/**
 * 等待一次 CSS transition 或 animation 结束，带目标/属性过滤、setTimeout 兜底与幂等 finish/cancel 控制。
 * 不监听 transitioncancel，防止入场中途反向打断时浏览器派发的旧取消事件提前掐断新退场动画。
 */
export function waitForMotionEnd(
  node,
  { type = "transition", name = "", fallbackMs = MOTION_EXIT_FALLBACK_MS, listenAnimationCancel = false, onFinish = null } = {},
) {
  let done = false;
  let timer = null;
  let onEnd = null;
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

  onEnd = event => {
    if (event?.target && event.target !== node) return;
    if (name) {
      const actual = type === "animation" ? event?.animationName : event?.propertyName;
      if (actual && actual !== name) return;
    }
    finish();
  };
  node.addEventListener(eventName, onEnd);
  if (cancelEventName) node.addEventListener(cancelEventName, onEnd);
  timer = setTimeout(finish, fallbackMs);
  return { active: true, finish, cancel };
}
