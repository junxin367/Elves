// 按 6072e9be6 恢复（LP-0581）：旧位置 assets/harness/features/conversation/task-plan-scroll.js:1-265
// 任务清单保留内部滚动；手势只在清单与所属会话之间交接，不接管正文中的代码、表格等滚动区。

import { writeTranscriptScrollTop } from "../../engines/virtual/transcriptScrollWriter";
import { applyTurnPlanInnerScrollTop } from "./turnPlanInnerScroll";

const handledTaskPlanScrollEvents = new WeakSet<Event>();

export function taskPlanScrollHandled(event: Event | null | undefined): boolean {
  return Boolean(event && handledTaskPlanScrollEvents.has(event));
}

export interface TaskPlanConversationScrollMeta {
  readonly atBottomDown?: boolean;
  readonly remaining?: number;
  readonly totalDelta: number;
  readonly after: number;
}

export interface MountTaskPlanScrollOptions {
  readonly getScope?: () => string;
  readonly onConversationScroll?: (used: number, meta: TaskPlanConversationScrollMeta) => void;
  readonly onPlanScroll?: (node: HTMLElement, delta: number, actualAfter: number, limit: number) => void;
}

export interface TaskPlanScrollHandle {
  readonly dispose: () => void;
}

interface WheelGestureState {
  owner: HTMLElement;
  readonly scope: string;
  time: number;
}

interface TouchSample {
  readonly time: number;
  readonly distance: number;
}

interface TouchGestureState {
  owner: HTMLElement;
  readonly list: HTMLElement;
  readonly scope: string;
  readonly identifier: number;
  readonly startX: number;
  readonly startY: number;
  lastY: number;
  readonly top: number;
  readonly bottom: number;
  started: boolean;
  lastMove: number;
  distance: number;
  readonly samples: TouchSample[];
}

interface ScrollPositionAccumulator {
  readonly desired: number;
  readonly actual: number;
}

interface ConsumeTaskPlanScrollContext {
  readonly messages: HTMLElement;
  readonly scrollPositions: WeakMap<HTMLElement, ScrollPositionAccumulator>;
  readonly onConversationScroll: (used: number, meta: TaskPlanConversationScrollMeta) => void;
  readonly onPlanScroll?: (node: HTMLElement, delta: number, actualAfter: number, limit: number) => void;
}

function isUsablePlanElement(messages: HTMLElement, node: HTMLElement | null | undefined): node is HTMLElement {
  return Boolean(node?.isConnected && messages.contains(node) && node.clientHeight > 0);
}

function resolvePlanListAt(messages: HTMLElement, target: EventTarget | null): HTMLElement | null {
  const node =
    typeof Element === "function" && target instanceof Element ? target : (target as { readonly parentElement?: Element | null } | null)?.parentElement;
  const list = node?.closest?.(".turn-plan-block > .turn-plan") as HTMLElement | null | undefined;
  const parentDetails = list?.parentElement as HTMLDetailsElement | null | undefined;
  return isUsablePlanElement(messages, list) && Boolean(parentDetails?.open) ? list : null;
}

function scrollLimit(node: HTMLElement): number {
  return Math.max(0, node.scrollHeight - node.clientHeight);
}

function boundedScrollTop(node: HTMLElement): number {
  return Math.max(0, Math.min(scrollLimit(node), node.scrollTop));
}

function hasNativeNestedScroll(messages: HTMLElement, target: EventTarget | null): boolean {
  let node =
    typeof Element === "function" && target instanceof Element ? target : (target as { readonly parentElement?: Element | null } | null)?.parentElement;
  while (node && node !== messages) {
    if (node.scrollHeight > node.clientHeight + 1 && typeof getComputedStyle === "function" && /auto|scroll/.test(getComputedStyle(node).overflowY)) {
      return true;
    }
    node = node.parentElement;
  }
  return false;
}

function shouldIgnoreWheelEvent(event: WheelEvent): boolean {
  // 缩放和横向滚动沿用原生行为；不能用任务清单规则影响这些操作。
  return (
    event.defaultPrevented ||
    event.ctrlKey ||
    event.metaKey ||
    event.shiftKey ||
    Math.abs(event.deltaX) > Math.abs(event.deltaY) ||
    !Number.isFinite(event.deltaY) ||
    !event.deltaY
  );
}

function resolveWheelDeltaUnit(event: WheelEvent, target: HTMLElement): number {
  const style = typeof getComputedStyle === "function" ? getComputedStyle(target) : null;
  const lineHeight = Number.parseFloat(style?.lineHeight ?? "") || Number.parseFloat(style?.fontSize ?? "") * 1.5 || 16;
  return event.deltaMode === 1 ? lineHeight : event.deltaMode === 2 ? target.clientHeight : 1;
}

function consumeTaskPlanScrollDelta(ctx: ConsumeTaskPlanScrollContext, node: HTMLElement, delta: number): number {
  const { messages, scrollPositions, onConversationScroll, onPlanScroll } = ctx;
  const actual = boundedScrollTop(node);
  const previous = scrollPositions.get(node);
  // 触控板与惯性会产生小数像素；累计尚未显示的小数，避免每次设置 scrollTop 的像素舍入吞掉慢速滚动。
  // 键盘、原生滚动或任务更新已改动实际位置时，以新的实际位置重新开始累计。
  const before = previous?.actual === actual ? Math.max(0, Math.min(scrollLimit(node), previous.desired)) : actual;
  const after = Math.max(0, Math.min(scrollLimit(node), before + delta));
  const used = after - before;
  if (used) {
    if (node === messages && delta < 0) {
      // 向上滚动先通知会话即时退出跟随并联动输入区，再经唯一写入函数改写 scrollTop（标明 userInitiated=true）。
      onConversationScroll(used, { totalDelta: delta, after });
      writeTranscriptScrollTop(messages, after, { force: true, userInitiated: true, source: "task-plan-handoff" });
      scrollPositions.set(node, { desired: after, actual: boundedScrollTop(node) });
    } else {
      if (node === messages) {
        writeTranscriptScrollTop(messages, after, { force: true, userInitiated: true, source: "task-plan-handoff" });
      } else {
        applyTurnPlanInnerScrollTop(node, after);
      }
      const actualAfter = boundedScrollTop(node);
      scrollPositions.set(node, { desired: after, actual: actualAfter });
      if (node === messages) {
        // 向下滚动先落位 scrollTop 再透传实际落位 actualAfter（避免 1x DPR 浮点舍入误判 scrollingUp），
        // 并在部分触底时透传完整向下位移与 atBottomDown 标志。
        const atBottomDown = delta > 0 && actualAfter >= scrollLimit(node) - 0.5;
        onConversationScroll(used, {
          atBottomDown,
          remaining: Math.max(0, delta - used),
          totalDelta: delta,
          after: actualAfter,
        });
      } else {
        onPlanScroll?.(node, delta, actualAfter, scrollLimit(node));
      }
    }
  } else if (node === messages && delta > 0) {
    // 任务清单与外层会话均已到达底部时，将剩余向下位移交由外层同步展开折叠输入区并尝试恢复贴底跟随。
    onConversationScroll(0, { atBottomDown: true, remaining: delta, totalDelta: delta, after: actual });
  } else if (node !== messages && delta > 0) {
    onPlanScroll?.(node, delta, actual, scrollLimit(node));
  }
  return used;
}

export function mountTaskPlanScroll(
  messages: HTMLElement,
  { getScope = () => "", onConversationScroll = () => {}, onPlanScroll }: MountTaskPlanScrollOptions = {},
): TaskPlanScrollHandle {
  // 用户要求连续滚动不因清单经过鼠标而换层；250ms 无新滚轮事件视为下一轮，不按速度或滚动量猜意图。（LP-0581 按 6072e9be6 恢复）
  const wheelPauseMs = 250;
  // 8px 用于滤除触摸点击抖动；惯性仅取末 80ms 的实际位移，180ms 为速度衰减时间常数。
  const touchSlop = 8;
  const velocityWindowMs = 80;
  const inertiaDecayMs = 180;

  let wheel: WheelGestureState | null = null;
  let touch: TouchGestureState | null = null;
  let inertiaFrame: number | null = null;
  let disposed = false;
  let scrollPositions = new WeakMap<HTMLElement, ScrollPositionAccumulator>();

  const usable = (node: HTMLElement | null | undefined): node is HTMLElement => isUsablePlanElement(messages, node);
  const current = (gesture: { readonly scope: string }): boolean =>
    !disposed && !(typeof document !== "undefined" && document.hidden) && messages.isConnected && gesture.scope === getScope();

  const consume = (node: HTMLElement, delta: number): number =>
    consumeTaskPlanScrollDelta({ messages, scrollPositions, onConversationScroll, onPlanScroll }, node, delta);

  const distribute = (gesture: { owner: HTMLElement }, delta: number, innerAllowance = Math.abs(delta)): number => {
    let remaining = delta;
    if (gesture.owner !== messages) {
      if (!usable(gesture.owner)) {
        gesture.owner = messages;
      } else {
        const inner = Math.sign(delta) * Math.min(Math.abs(delta), innerAllowance);
        remaining -= consume(gesture.owner, inner);
        // 到达清单边界或手指越出起始区域后，余量只交给会话一次；同一手势不再反复换层。
        if (Math.abs(remaining) > 0.001) gesture.owner = messages;
      }
    }
    if (gesture.owner === messages) remaining -= consume(messages, remaining);
    return delta - remaining;
  };

  const stopInertia = () => {
    if (inertiaFrame !== null && typeof cancelAnimationFrame === "function") {
      cancelAnimationFrame(inertiaFrame);
    }
    inertiaFrame = null;
  };

  const reset = () => {
    wheel = null;
    touch = null;
    scrollPositions = new WeakMap();
    stopInertia();
  };

  const onWheel = (event: WheelEvent) => {
    stopInertia();
    if (shouldIgnoreWheelEvent(event)) {
      wheel = null;
      return;
    }
    const list = resolvePlanListAt(messages, event.target);
    const now = performance.now();
    if (!list && hasNativeNestedScroll(messages, event.target)) {
      wheel = null;
      return;
    }
    if (!wheel || !current(wheel) || now - wheel.time > wheelPauseMs) {
      wheel = { owner: list || messages, scope: getScope(), time: now };
      scrollPositions = new WeakMap();
    }
    wheel.time = now;
    if (!list) {
      // 从普通正文开始的滚动由浏览器执行，只记录归属；后续清单移到指针下时仍滚动会话。
      wheel.owner = messages;
      return;
    }
    if (!current(wheel) || !event.cancelable) return;
    if (wheel.owner !== list) wheel.owner = messages;
    const unit = resolveWheelDeltaUnit(event, wheel.owner);
    event.preventDefault();
    handledTaskPlanScrollEvents.add(event);
    distribute(wheel, event.deltaY * unit);
  };

  const onTouchStart = (event: TouchEvent) => {
    reset();
    if (event.touches.length !== 1) return;
    const list = resolvePlanListAt(messages, event.target);
    if (!list) return;
    const point = event.touches[0];
    if (!point) return;
    const rect = list.getBoundingClientRect();
    const messagesRect = messages.getBoundingClientRect();
    const now = performance.now();
    touch = {
      owner: list,
      list,
      scope: getScope(),
      identifier: point.identifier,
      startX: point.clientX,
      startY: point.clientY,
      lastY: point.clientY,
      top: Math.max(rect.top, messagesRect.top),
      bottom: Math.min(rect.bottom, messagesRect.bottom),
      started: false,
      lastMove: now,
      distance: 0,
      samples: [{ time: now, distance: 0 }],
    };
  };

  const onTouchMove = (event: TouchEvent) => {
    if (!touch) return;
    if (!current(touch) || !usable(touch.list) || event.touches.length !== 1 || event.defaultPrevented) {
      touch = null;
      return;
    }
    const point = event.touches[0];
    if (!point || point.identifier !== touch.identifier) {
      touch = null;
      return;
    }
    const dx = point.clientX - touch.startX;
    const dy = touch.startY - point.clientY;
    if (!touch.started) {
      handledTaskPlanScrollEvents.add(event);
      if (Math.max(Math.abs(dx), Math.abs(dy)) < touchSlop) return;
      // 横向手势、双指缩放和长按选字交给浏览器；不以 preventDefault 抢占这些原生操作。
      const sel = typeof window !== "undefined" && typeof window.getSelection === "function" ? window.getSelection() : null;
      if (Math.abs(dx) > Math.abs(dy) || sel?.isCollapsed === false) {
        touch = null;
        return;
      }
      touch.started = true;
    }
    handledTaskPlanScrollEvents.add(event);
    const delta = touch.lastY - point.clientY;
    // 以按下时的可见边界判断“穿过清单”，不使用会话滚动后移动的矩形，也不重复应用前段位移。
    const untilEdge = delta > 0 ? Math.max(0, touch.lastY - touch.top) : Math.max(0, touch.bottom - touch.lastY);
    const moved = distribute(touch, delta, untilEdge);
    const now = performance.now();
    touch.lastY = point.clientY;
    touch.lastMove = now;
    touch.distance += moved;
    touch.samples.push({ time: now, distance: touch.distance });
    while (touch.samples.length > 1 && touch.samples[0]!.time < now - velocityWindowMs) {
      touch.samples.shift();
    }
  };

  const onTouchEnd = (event: TouchEvent) => {
    if (!touch) return;
    const gesture = touch;
    touch = null;
    if (event.touches.length || !gesture.started || !current(gesture)) return;
    const now = performance.now();
    const first = gesture.samples[0];
    const last = gesture.samples[gesture.samples.length - 1];
    if (!first || !last || now - gesture.lastMove > velocityWindowMs || last.time <= first.time) return;
    let velocity = (last.distance - first.distance) / (last.time - first.time);
    let previous = now;
    if (typeof requestAnimationFrame !== "function") return;
    // 手动纵向交接仍保留松手惯性；每帧至多按 40ms 推进，避免卡帧后跳位。
    // 速度低于 0.02px/ms 或达到 800ms 即结束，避免长期后台动画。
    const step = (time: number) => {
      inertiaFrame = null;
      if (!current(gesture) || !usable(gesture.list) || time - now >= 800 || Math.abs(velocity) < 0.02) return;
      // rAF 传入的 vsync 时间戳可能略早于 touchend 内的 performance.now()；跳过非正向帧避免反向跳滚或首帧终止惯性。
      if (time <= previous) {
        inertiaFrame = requestAnimationFrame(step);
        return;
      }
      const elapsed = Math.min(40, time - previous);
      previous = time;
      const decay = Math.exp(-elapsed / inertiaDecayMs);
      const delta = velocity * inertiaDecayMs * (1 - decay);
      velocity *= decay;
      const used = distribute(gesture, delta);
      if (Math.abs(used) < 0.01) return;
      inertiaFrame = requestAnimationFrame(step);
    };
    inertiaFrame = requestAnimationFrame(step);
  };

  const cancelTouch = () => {
    touch = null;
    stopInertia();
  };

  const onPointerDown = () => {
    wheel = null;
    stopInertia();
  };

  messages.classList.add("task-plan-scroll-enabled");
  messages.addEventListener("wheel", onWheel, { passive: false, capture: true });
  messages.addEventListener("touchstart", onTouchStart, { passive: true, capture: true });
  messages.addEventListener("touchmove", onTouchMove, { passive: true, capture: true });
  messages.addEventListener("touchend", onTouchEnd, { passive: true, capture: true });
  messages.addEventListener("touchcancel", cancelTouch, { passive: true, capture: true });
  if (typeof window !== "undefined") {
    window.addEventListener("pointerdown", onPointerDown, { passive: true });
    window.addEventListener("blur", reset);
  }
  if (typeof document !== "undefined") {
    document.addEventListener("visibilitychange", reset);
  }

  return {
    dispose() {
      disposed = true;
      reset();
      messages.classList.remove("task-plan-scroll-enabled");
      messages.removeEventListener("wheel", onWheel, true);
      messages.removeEventListener("touchstart", onTouchStart, true);
      messages.removeEventListener("touchmove", onTouchMove, true);
      messages.removeEventListener("touchend", onTouchEnd, true);
      messages.removeEventListener("touchcancel", cancelTouch, true);
      if (typeof window !== "undefined") {
        window.removeEventListener("pointerdown", onPointerDown);
        window.removeEventListener("blur", reset);
      }
      if (typeof document !== "undefined") {
        document.removeEventListener("visibilitychange", reset);
      }
    },
  };
}
