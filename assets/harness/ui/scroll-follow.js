// 通用自动跟底滚动原语（ui/scroll-follow.js）：
// 1. createAutoFollowScroller：承载主/侧/子智能体会话正文（.messages）的完整手势脱附、方向感知重吸附、
//    rubber-band 越界钳制、嵌套滚动判定、外部交接写口（handleExternalUserScroll）与受控 scrollTop 写入。
// 2. WeakMap 无常驻观测器子滚动原语（initTrackedScroll / syncTrackedUserScroll / restoreTrackedScrollPosition /
//    restoreTrackedScrollersIn / withTrackedScrollUpdate / attachDelegatedScrollFollow）：
//    统一承载展开态工具/思考输出（.tool-output）与任务清单（.turn-plan）；节点本身不挂 ResizeObserver 或独立监听器，
//    仅通过面板级单一事件委托 + WeakMap 状态维护与 GC 自动回收，从架构上消灭跨视图缓存池的手工 dispose 泄漏与误杀。

import { nowMs } from "./motion.js";

export function isElementLayoutHidden(el) {
  return !el || el.isConnected === false || (el.clientHeight === 0 && el.scrollHeight === 0);
}

export function isElementLayoutVisible(el) {
  return Boolean(el && el.isConnected !== false && el.clientHeight > 0);
}

function maxScrollTopOf(el) {
  return Math.max(0, (Number.isFinite(el?.scrollHeight) ? el.scrollHeight : 0) - (Number.isFinite(el?.clientHeight) ? el.clientHeight : 0));
}

function clampTopOf(el, value) {
  return Math.max(0, Math.min(maxScrollTopOf(el), Number.isFinite(value) ? value : 0));
}

function distanceFromBottomOf(el) {
  return Math.max(0, maxScrollTopOf(el) - clampTopOf(el, el?.scrollTop));
}

// 单一真源：判断目标节点到外层容器之间是否存在能消费本次纵向滚动（或通过 overscroll-behavior 阻断链式滚动）的嵌套可滚容器。
export function nestedVerticalScrollCanConsume(target, root, deltaY) {
  if (!deltaY || !root) return false;
  const startNode = typeof Element === "function" && target instanceof Element ? target : target?.parentElement;
  for (let node = startNode; node && node !== root; node = node.parentElement) {
    if (!(node.scrollHeight > node.clientHeight + 1)) continue;
    const style = typeof getComputedStyle === "function" ? getComputedStyle(node) : null;
    if (!style || !/auto|scroll/.test(style.overflowY || "")) continue;
    const canScrollInDir = deltaY < 0 ? node.scrollTop > 0.5 : node.scrollTop + node.clientHeight < node.scrollHeight - 0.5;
    if (canScrollInDir || style.overscrollBehaviorY === "contain" || style.overscrollBehaviorY === "none") {
      return true;
    }
  }
  return false;
}

// 单一真源：按书写方向仅命中真正纵向滚动条一侧，排除 scrollbar-gutter: stable both-edges 左侧对称留白槽与横向滚动条。
export function isVerticalScrollbarPointerDown(el, event) {
  if (!el || !event || event.target !== el || !(el.scrollHeight > el.clientHeight + 1)) return false;
  if (!(event.offsetY >= 0 && event.offsetY < el.clientHeight)) return false;
  const isRtl = typeof getComputedStyle === "function" && getComputedStyle(el).direction === "rtl";
  return isRtl ? event.offsetX < 0 : event.offsetX >= el.clientWidth;
}

// ---- WeakMap 无常驻观测器子滚动原语（用于 .tool-output 与 .turn-plan） ----

const trackedScrollers = new WeakMap();

function ensureTrackedEntry(el, { initialFollow = true, reengageThresholdPx = 8 } = {}) {
  let entry = trackedScrollers.get(el);
  if (entry) return entry;
  const visible = isElementLayoutVisible(el);
  entry = {
    follow: initialFollow !== false,
    lastTop: visible ? clampTopOf(el, el.scrollTop) : 0,
    needsRestore: !visible,
    restoring: false,
    thresholdPx: reengageThresholdPx,
  };
  trackedScrollers.set(el, entry);
  return entry;
}

export function initTrackedScroll(el, { initialFollow = true, reengageThresholdPx = 8, syncCurrentTop = true } = {}) {
  if (!el) return null;
  const entry = ensureTrackedEntry(el, { initialFollow, reengageThresholdPx });
  if (syncCurrentTop && isElementLayoutVisible(el)) {
    entry.lastTop = clampTopOf(el, el.scrollTop);
    entry.needsRestore = false;
  }
  return entry;
}

export function getTrackedScrollState(el) {
  return el ? trackedScrollers.get(el) || null : null;
}

export function setTrackedScrollFollow(el, follow, { reengageThresholdPx = 8 } = {}) {
  if (!el) return null;
  const entry = ensureTrackedEntry(el, { initialFollow: follow, reengageThresholdPx });
  entry.follow = follow !== false;
  return entry;
}

export function markTrackedScrollHidden(el) {
  const entry = el ? trackedScrollers.get(el) : null;
  if (entry) entry.needsRestore = true;
}

export function setTrackedScrollRestoring(el, restoring) {
  const entry = el ? trackedScrollers.get(el) : null;
  if (entry) entry.restoring = Boolean(restoring);
}

// 供 task-plan-scroll.js 等外部手势交接器在直接推进子容器 scrollTop 时原子化同步状态，
// 避免异步 scroll 事件到达前被后续计划/流式更新误判方向。
export function syncTrackedUserScroll(el, delta, after, maxTop, { reengageThresholdPx = 4 } = {}) {
  if (!el) return null;
  const entry = ensureTrackedEntry(el, { initialFollow: true, reengageThresholdPx });
  const limit = Number.isFinite(maxTop) ? Math.max(0, maxTop) : maxScrollTopOf(el);
  const clampedAfter = Math.max(0, Math.min(limit, Number.isFinite(after) ? after : 0));
  const dist = Math.max(0, limit - clampedAfter);
  if (delta < 0) {
    entry.follow = false;
  } else if (delta > 0 && dist <= entry.thresholdPx) {
    entry.follow = true;
  }
  entry.lastTop = clampedAfter;
  entry.needsRestore = false;
  return entry;
}

export function applyScrollFollowRestore(el, { follow, lastTop }) {
  if (!isElementLayoutVisible(el)) return { restored: false, lastTop };
  const maxTop = maxScrollTopOf(el);
  if (follow) {
    if (maxTop - el.scrollTop >= 0.5) el.scrollTop = el.scrollHeight;
  } else {
    const target = clampTopOf(el, lastTop);
    if (Math.abs(el.scrollTop - target) >= 0.5) el.scrollTop = target;
  }
  return { restored: true, lastTop: clampTopOf(el, el.scrollTop) };
}

export function syncVisibleScrollRestore(el, { follow, lastTop, pendingRestore, wasHidden }, { force = false, markPendingWhenHidden = false } = {}) {
  if (!el) return { restored: false, lastTop, pendingRestore, wasHidden };
  if (!isElementLayoutVisible(el)) {
    return {
      restored: false,
      lastTop,
      pendingRestore: markPendingWhenHidden ? true : pendingRestore,
      wasHidden: true,
    };
  }
  if (!force && !pendingRestore && !wasHidden) {
    return { restored: false, lastTop, pendingRestore, wasHidden };
  }
  const result = applyScrollFollowRestore(el, { follow, lastTop });
  return {
    restored: result.restored,
    lastTop: result.restored ? result.lastTop : lastTop,
    pendingRestore: false,
    wasHidden: false,
  };
}

export function restoreTrackedScrollPosition(el, { initialFollow = true, reengageThresholdPx = 8, force = false } = {}) {
  if (!el) return false;
  const entry = ensureTrackedEntry(el, { initialFollow, reengageThresholdPx });
  if (!isElementLayoutVisible(el)) {
    entry.needsRestore = true;
    return false;
  }
  if (!force && !entry.needsRestore) return false;
  entry.needsRestore = false;
  entry.restoring = false;
  const result = applyScrollFollowRestore(el, entry);
  if (result.restored) entry.lastTop = result.lastTop;
  return result.restored;
}

export function restoreTrackedScrollersIn(root, selector = ".tool-output, .turn-plan") {
  if (!root) return 0;
  let restored = 0;
  if (trackedScrollers.has(root) && restoreTrackedScrollPosition(root, { force: true })) {
    restored += 1;
  }
  if (typeof root.querySelectorAll === "function") {
    for (const node of root.querySelectorAll(selector)) {
      if (!trackedScrollers.has(node)) continue;
      if (restoreTrackedScrollPosition(node, { force: true })) restored += 1;
    }
  }
  return restored;
}

export function markTrackedScrollersHiddenIn(root, selector = ".tool-output, .turn-plan") {
  if (!root) return;
  const selfEntry = trackedScrollers.get(root);
  if (selfEntry) selfEntry.needsRestore = true;
  if (typeof root.querySelectorAll !== "function") return;
  for (const node of root.querySelectorAll(selector)) {
    const entry = trackedScrollers.get(node);
    if (entry) entry.needsRestore = true;
  }
}

export function withTrackedScrollUpdate(
  el,
  update,
  { streaming = false, preserveWhenNotFollowing = true, atBottomThresholdPx: _atBottomThresholdPx = 24, reengageThresholdPx = 8 } = {},
) {
  if (!el) {
    update();
    return false;
  }
  const entry = ensureTrackedEntry(el, { initialFollow: true, reengageThresholdPx });
  if (!isElementLayoutVisible(el)) {
    entry.needsRestore = true;
    update();
    return false;
  }
  if (entry.needsRestore) {
    entry.needsRestore = false;
    entry.restoring = false;
    const restored = applyScrollFollowRestore(el, entry);
    if (restored.restored) entry.lastTop = restored.lastTop;
  }
  const maxBefore = maxScrollTopOf(el);
  const currentTop = clampTopOf(el, el.scrollTop);
  const movedUp = currentTop < Math.min(maxBefore, entry.lastTop) - 0.5;
  if (movedUp) {
    entry.follow = false;
    entry.lastTop = currentTop;
  }
  const atBottom = entry.follow && !movedUp;
  const prevTop = el.scrollTop;
  const prevHeight = el.scrollHeight;
  update();
  if (atBottom && (streaming || el.scrollHeight > prevHeight)) {
    const before = el.scrollTop;
    const maxTop = maxScrollTopOf(el);
    if (maxTop - before >= 0.5) el.scrollTop = el.scrollHeight;
    // 即使本次因内容高度收缩触发浏览器同步 clamp 而未重写 scrollTop，也同步刷新 lastTop，
    // 防止紧随其后的异步 scroll 事件被误判为 scrollingUp 而关闭自动跟随。
    entry.lastTop = clampTopOf(el, el.scrollTop);
    return Math.abs(el.scrollTop - before) >= 0.5;
  }
  if (preserveWhenNotFollowing && Math.abs(el.scrollTop - prevTop) >= 0.5) {
    el.scrollTop = prevTop;
    entry.lastTop = clampTopOf(el, el.scrollTop);
    return true;
  }
  return false;
}

function closestTrackedTarget(rawTarget, container, selector) {
  if (!rawTarget || !container) return null;
  const start = typeof rawTarget.closest === "function" ? rawTarget : rawTarget?.parentElement;
  if (!start || typeof start.closest !== "function") return null;
  const matched = start.closest(selector);
  if (!matched || matched === container) return null;
  if (typeof container.contains === "function" && !container.contains(matched)) return null;
  return matched;
}

// 面板级单一事件委托：用一套监听覆盖容器内全部 .tool-output 与 .turn-plan 子滚动区，
// 零节点常驻 ResizeObserver、零每节点监听器，随容器 dispose 一次性撤销。
export function attachDelegatedScrollFollow(
  container,
  { selector = ".tool-output, .turn-plan", defaultThresholdPx = 8, isActive = () => true, shouldIgnoreGesture = null, signal = null } = {},
) {
  let disposed = false;
  let touchState = null;
  const internalAbort = typeof AbortController === "function" ? new AbortController() : null;
  const listenerSignal = internalAbort?.signal;
  if (signal && internalAbort) {
    if (signal.aborted) {
      disposed = true;
      internalAbort.abort();
    } else {
      signal.addEventListener("abort", () => dispose(), { once: true });
    }
  }

  const resolveEntry = target =>
    trackedScrollers.get(target) ||
    ensureTrackedEntry(target, {
      initialFollow: distanceFromBottomOf(target) <= defaultThresholdPx,
      reengageThresholdPx: defaultThresholdPx,
    });

  const handleWheel = event => {
    if (disposed || !isActive() || event.defaultPrevented || event.ctrlKey || event.metaKey) return;
    if (shouldIgnoreGesture?.(event)) return;
    if (!Number.isFinite(event.deltaY) || !event.deltaY || Math.abs(event.deltaX) > Math.abs(event.deltaY)) return;
    const target = closestTrackedTarget(event.target, container, selector);
    if (!target || !isElementLayoutVisible(target) || target.scrollHeight <= target.clientHeight + 1) return;
    const entry = resolveEntry(target);
    entry.needsRestore = false;
    entry.restoring = false;
    if (event.deltaY < 0) {
      entry.follow = false;
    } else if (distanceFromBottomOf(target) <= entry.thresholdPx) {
      entry.follow = true;
    }
  };

  const handlePointerDown = event => {
    if (disposed || !isActive()) return;
    const target = event?.target;
    if (!target || target === container || typeof target.matches !== "function" || !target.matches(selector)) return;
    if (!isElementLayoutVisible(target) || !isVerticalScrollbarPointerDown(target, event)) return;
    const entry = resolveEntry(target);
    entry.needsRestore = false;
    entry.restoring = false;
    entry.follow = false;
  };

  const handleTouchStart = event => {
    if (disposed || !isActive() || event.touches?.length !== 1) {
      touchState = null;
      return;
    }
    const target = closestTrackedTarget(event.target, container, selector);
    if (!target) {
      touchState = null;
      return;
    }
    touchState = { target, x: event.touches[0].clientX, y: event.touches[0].clientY };
  };

  const handleTouchMove = event => {
    if (disposed || !isActive() || event.defaultPrevented || !touchState || event.touches?.length !== 1) return;
    if (shouldIgnoreGesture?.(event)) return;
    const nextX = event.touches[0].clientX;
    const nextY = event.touches[0].clientY;
    const dx = nextX - touchState.x;
    const dy = nextY - touchState.y;
    if (Math.abs(dx) < 2 && Math.abs(dy) < 2) return;
    touchState.x = nextX;
    touchState.y = nextY;
    if (Math.abs(dx) > Math.abs(dy)) return;
    const { target } = touchState;
    if (!isElementLayoutVisible(target) || target.scrollHeight <= target.clientHeight + 1) return;
    const entry = resolveEntry(target);
    entry.needsRestore = false;
    entry.restoring = false;
    if (dy > 0) {
      entry.follow = false;
    } else if (distanceFromBottomOf(target) <= entry.thresholdPx) {
      entry.follow = true;
    }
  };

  const clearTouch = () => {
    touchState = null;
  };

  const handleCapturedScroll = event => {
    if (disposed || !isActive()) return;
    const target = event?.target;
    if (!target || target === container || typeof target.matches !== "function" || !target.matches(selector)) return;
    if (!isElementLayoutVisible(target)) return;
    const entry = trackedScrollers.get(target);
    if (!entry || entry.restoring || entry.needsRestore) return;
    const limit = maxScrollTopOf(target);
    const prevClamped = Math.max(0, Math.min(limit, entry.lastTop));
    const nextClamped = Math.max(0, Math.min(limit, Number.isFinite(target.scrollTop) ? target.scrollTop : 0));
    const scrollingUp = nextClamped < prevClamped - 0.5;
    const scrollingDown = nextClamped > prevClamped + 0.5;
    entry.lastTop = nextClamped;
    const dist = Math.max(0, limit - nextClamped);
    if (scrollingUp) entry.follow = false;
    else if (scrollingDown && dist <= entry.thresholdPx) entry.follow = true;
  };

  if (!disposed && container && typeof container.addEventListener === "function") {
    const bubbleOpts = listenerSignal ? { passive: true, signal: listenerSignal } : { passive: true };
    const captureOpts = listenerSignal ? { passive: true, capture: true, signal: listenerSignal } : { passive: true, capture: true };
    container.addEventListener("wheel", handleWheel, bubbleOpts);
    container.addEventListener("pointerdown", handlePointerDown, bubbleOpts);
    container.addEventListener("touchstart", handleTouchStart, bubbleOpts);
    container.addEventListener("touchmove", handleTouchMove, bubbleOpts);
    container.addEventListener("touchend", clearTouch, bubbleOpts);
    container.addEventListener("touchcancel", clearTouch, bubbleOpts);
    container.addEventListener("scroll", handleCapturedScroll, captureOpts);
  }

  function dispose() {
    if (disposed) return;
    disposed = true;
    touchState = null;
    internalAbort?.abort();
  }

  return {
    clearTouch,
    dispose,
  };
}

// ---- 主容器自动跟底滚动原语（用于主/侧/子智能体 .messages） ----

export function createAutoFollowScroller(
  el,
  {
    reengageThresholdPx = 24,
    upwardHoldMs = 250,
    initialFollow = true,
    checkNested = false,
    listenKeys = false,
    observeVisibility = false,
    isActive = () => true,
    isBlockedFromReengage = () => false,
    shouldIgnoreGesture = null,
    consumeProgrammaticScroll = null,
    onProgrammaticScrollConsumed = null,
    onGesture = null,
    onDisengage = null,
    onReengage = null,
    onBottomScrollWhileBlocked = null,
    onScroll = null,
    signal = null,
  } = {},
) {
  const maxScrollTop = () => maxScrollTopOf(el);
  const clampTop = value => clampTopOf(el, value);
  const distanceFromBottom = () => distanceFromBottomOf(el);

  let follow = initialFollow !== false;
  let lastTop = el ? clampTop(el.scrollTop) : 0;
  let holdUntil = 0;
  let extraTolerance = 0;
  let extraToleranceUntil = 0;
  let holdFollowUntil = 0;
  let programmaticNavUntil = 0;
  let programmaticNavTargetTop = null;
  let touchX = null;
  let touchY = null;
  let pendingRestore = observeVisibility ? !isElementLayoutVisible(el) : false;
  let wasHidden = observeVisibility ? !isElementLayoutVisible(el) : false;
  let disposed = false;
  let observer = null;

  const internalAbort = typeof AbortController === "function" ? new AbortController() : null;
  const listenerSignal = internalAbort?.signal;
  if (signal && internalAbort) {
    if (signal.aborted) {
      disposed = true;
      internalAbort.abort();
    } else {
      signal.addEventListener("abort", () => dispose(), { once: true });
    }
  }

  const armExtraTolerance = (tol, ms = 220) => {
    if (!(Number.isFinite(tol) && tol > 0)) return;
    extraTolerance = Math.max(nowMs() < extraToleranceUntil ? extraTolerance : 0, tol);
    extraToleranceUntil = Math.max(extraToleranceUntil, nowMs() + ms);
  };

  const effectiveThreshold = (extra = 0) => {
    const activeExtra = nowMs() < extraToleranceUntil ? extraTolerance : 0;
    return reengageThresholdPx + Math.max(activeExtra, Number.isFinite(extra) ? extra : 0);
  };

  const clearProgrammaticNavigation = () => {
    programmaticNavUntil = 0;
    programmaticNavTargetTop = null;
  };

  const isProgrammaticNavigationActive = () => {
    if (programmaticNavUntil <= 0) return false;
    if (nowMs() >= programmaticNavUntil) {
      clearProgrammaticNavigation();
      return false;
    }
    return true;
  };

  // ARCH-004 Phase 4（OPT-012 导航滚动收口）：
  // 导航栏（点击/拖扫/Alt+Up/Down/远端补载）触发瞬时或 smooth 多帧滚动时建立编程式导航保护窗口，
  // 期间消费全部派生的异步 scroll 事件并同步 lastTop，绝不因落点距底 <= 24px 误触发自动 reengage 与已读上报；
  // 仅当用户主动滚轮/触摸/拖动滚动条/按键滚动或点击回底按钮时立即解除保护并恢复跟底判定。
  function beginProgrammaticNavigation({ smooth = false, targetTop = null, durationMs = smooth ? 1200 : 160 } = {}) {
    if (disposed) return;
    follow = false;
    extraTolerance = 0;
    extraToleranceUntil = 0;
    holdFollowUntil = 0;
    const safeDuration = Number.isFinite(durationMs) && durationMs > 0 ? durationMs : smooth ? 1200 : 160;
    programmaticNavTargetTop = Number.isFinite(targetTop) ? clampTop(targetTop) : null;
    programmaticNavUntil = nowMs() + safeDuration;
  }

  function disengage({ holdUpward = true, reason = "user" } = {}) {
    if (disposed) return;
    follow = false;
    extraTolerance = 0;
    extraToleranceUntil = 0;
    holdFollowUntil = 0;
    holdUntil = holdUpward && upwardHoldMs > 0 ? nowMs() + upwardHoldMs : 0;
    onDisengage?.({ reason, holdUpward });
  }

  function reengage({ extraTolerance: extra = 0, reason = "bottom" } = {}) {
    if (disposed || !isActive() || follow || isBlockedFromReengage() || !isElementLayoutVisible(el)) {
      return false;
    }
    const tol = Number.isFinite(extra) && extra > 0 ? extra : 0;
    if (distanceFromBottom() > effectiveThreshold(tol)) return false;
    follow = true;
    if (tol > 0) armExtraTolerance(tol);
    if (nowMs() < extraToleranceUntil) holdFollowUntil = Math.max(holdFollowUntil, extraToleranceUntil);
    onReengage?.({ reason });
    return true;
  }

  function scrollToBottom({ force = false } = {}) {
    if (disposed || !el) return false;
    const before = el.scrollTop;
    const maxTop = maxScrollTop();
    if (force || maxTop - before >= 0.5) {
      el.scrollTop = el.scrollHeight;
    }
    lastTop = clampTop(el.scrollTop);
    return Math.abs(el.scrollTop - before) >= 0.5;
  }

  function adjustBy(delta) {
    if (disposed || !el || !Number.isFinite(delta) || Math.abs(delta) < 0.5) return false;
    const before = el.scrollTop;
    el.scrollTop += delta;
    lastTop = clampTop(el.scrollTop);
    return Math.abs(el.scrollTop - before) >= 0.5;
  }

  function restorePosition({ force = false } = {}) {
    if (disposed || !el) return false;
    const next = syncVisibleScrollRestore(el, { follow, lastTop, pendingRestore, wasHidden }, { force, markPendingWhenHidden: true });
    pendingRestore = next.pendingRestore;
    wasHidden = next.wasHidden;
    lastTop = next.lastTop;
    return next.restored;
  }

  function withUpdate(update, { streaming = false, preserveWhenNotFollowing = true, atBottomThresholdPx = 24 } = {}) {
    if (disposed || !el) {
      update();
      return false;
    }
    if (!isElementLayoutVisible(el)) {
      pendingRestore = true;
      wasHidden = true;
      update();
      return false;
    }
    if (pendingRestore || wasHidden) {
      const result = applyScrollFollowRestore(el, { follow, lastTop });
      if (result.restored) {
        lastTop = result.lastTop;
        pendingRestore = false;
        wasHidden = false;
      }
    }
    const atBottom = follow && distanceFromBottom() <= atBottomThresholdPx;
    const prevTop = el.scrollTop;
    const prevHeight = el.scrollHeight;
    update();
    if (atBottom && (streaming || el.scrollHeight > prevHeight)) {
      const moved = scrollToBottom({ force: false });
      return moved;
    }
    if (preserveWhenNotFollowing && Math.abs(el.scrollTop - prevTop) >= 0.5) {
      el.scrollTop = prevTop;
      lastTop = clampTop(el.scrollTop);
      return true;
    }
    return false;
  }

  // 供 task-plan-scroll.js 等外部手势交接器调用的原子化通道：
  // 向上交接先联动输入区并立即 disengage（保留原 lastTop 以便异步 scroll 仍识别 scrollingUp 触发历史加载）；
  // 向下交接在 scrollTop 落位后同步 lastTop、联动输入区展开，并按额外容差即时复核贴底重吸附。
  function handleExternalUserScroll({ delta = 0, used = 0, after = null, atBottomDown = false } = {}) {
    if (disposed || !isActive() || !el) return false;
    const effectiveDelta = Number.isFinite(delta) && delta !== 0 ? delta : used;
    if (effectiveDelta !== 0 || atBottomDown) clearProgrammaticNavigation();
    if (effectiveDelta < 0) {
      onGesture?.({
        type: "external",
        direction: "up",
        deltaY: effectiveDelta,
        target: el,
        event: null,
      });
      disengage({ holdUpward: true, reason: "external" });
      return false;
    }
    if (effectiveDelta > 0 || atBottomDown) {
      if (Number.isFinite(after)) lastTop = clampTop(after);
      else if (isElementLayoutVisible(el)) lastTop = clampTop(el.scrollTop);
      const gestureResult = effectiveDelta
        ? onGesture?.({
            type: "external",
            direction: "down",
            deltaY: effectiveDelta,
            target: el,
            event: null,
          })
        : null;
      holdUntil = 0;
      const extra = Number.isFinite(gestureResult?.extraTolerance) ? gestureResult.extraTolerance : 0;
      if (extra > 0) armExtraTolerance(extra);
      if (
        isBlockedFromReengage() &&
        (used > 0 || atBottomDown) &&
        isElementLayoutVisible(el) &&
        distanceFromBottom() <= effectiveThreshold() &&
        typeof onBottomScrollWhileBlocked === "function"
      ) {
        onBottomScrollWhileBlocked();
        if (!isBlockedFromReengage()) {
          armExtraTolerance(6, 220);
          holdFollowUntil = nowMs() + 220;
          if (!follow) {
            follow = true;
            onReengage?.({ reason: "external" });
            return true;
          }
          return false;
        }
      }
      return reengage({ extraTolerance: extra, reason: "external" });
    }
    return false;
  }

  const handleWheel = event => {
    if (disposed || !isActive() || event.defaultPrevented || event.ctrlKey || event.metaKey) return;
    if (shouldIgnoreGesture?.(event)) return;
    if (!Number.isFinite(event.deltaY) || !event.deltaY || Math.abs(event.deltaX) > Math.abs(event.deltaY)) return;
    const scrollable = el.scrollHeight > el.clientHeight + 1;
    if (!scrollable && !(event.deltaY > 0 && isBlockedFromReengage())) return;
    if (checkNested && nestedVerticalScrollCanConsume(event.target, el, event.deltaY)) return;
    const unit = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? el.clientHeight : 1;
    const pixelDelta = event.deltaY * unit;
    clearProgrammaticNavigation();
    const gestureResult = onGesture?.({
      type: "wheel",
      direction: event.deltaY < 0 ? "up" : "down",
      deltaY: pixelDelta,
      target: event.target,
      event,
    });
    if (event.deltaY < 0) {
      disengage({ holdUpward: true, reason: "wheel" });
    } else {
      holdUntil = 0;
      const extra = Number.isFinite(gestureResult?.extraTolerance) ? gestureResult.extraTolerance : 0;
      if (extra > 0) armExtraTolerance(extra);
      reengage({ extraTolerance: extra, reason: "wheel" });
    }
  };

  const handlePointerDown = event => {
    if (disposed || !isActive()) return;
    if (isVerticalScrollbarPointerDown(el, event)) {
      clearProgrammaticNavigation();
      disengage({ holdUpward: false, reason: "scrollbar" });
    }
  };

  const handleTouchStart = event => {
    if (disposed) return;
    if (event.touches?.length === 1) {
      touchX = event.touches[0].clientX;
      touchY = event.touches[0].clientY;
    } else {
      touchX = null;
      touchY = null;
    }
  };

  const handleTouchMove = event => {
    if (disposed || !isActive() || event.defaultPrevented || event.touches?.length !== 1 || touchX == null || touchY == null) return;
    if (shouldIgnoreGesture?.(event)) return;
    const nextX = event.touches[0].clientX;
    const nextY = event.touches[0].clientY;
    const dx = nextX - touchX;
    const dy = nextY - touchY;
    if (Math.abs(dx) < 2 && Math.abs(dy) < 2) return;
    touchX = nextX;
    touchY = nextY;
    // 过滤横向主手势，防止移动端横滑代码块/表格伴随轻微纵向抖动时误退贴底跟随。
    if (Math.abs(dx) > Math.abs(dy)) return;
    // 手指向下划（dy > 0）对应向上翻阅（scrollDelta < 0）；手指向上划（dy < 0）对应向下翻阅（scrollDelta > 0）。
    const scrollDelta = -dy;
    const scrollable = el.scrollHeight > el.clientHeight + 1;
    if (!scrollable && !(scrollDelta > 0 && isBlockedFromReengage())) return;
    if (checkNested && nestedVerticalScrollCanConsume(event.target, el, scrollDelta)) return;
    clearProgrammaticNavigation();
    const gestureResult = onGesture?.({
      type: "touch",
      direction: scrollDelta < 0 ? "up" : "down",
      deltaY: scrollDelta,
      target: event.target,
      event,
    });
    if (scrollDelta < 0) {
      disengage({ holdUpward: true, reason: "touch" });
    } else {
      holdUntil = 0;
      const extra = Number.isFinite(gestureResult?.extraTolerance) ? gestureResult.extraTolerance : 0;
      if (extra > 0) armExtraTolerance(extra);
      reengage({ extraTolerance: extra, reason: "touch" });
    }
  };

  const clearTouchTracking = () => {
    touchX = null;
    touchY = null;
  };

  const handleKeyDown = event => {
    if (disposed || !isActive() || event.defaultPrevented) return;
    // 放行 Alt/Ctrl/Meta 组合快捷键（如 OPT-012 导航栏 Alt+ArrowUp/Down），避免被误判为普通方向键触发 reengage。
    if (event.altKey || event.ctrlKey || event.metaKey) return;
    if (typeof Element === "function" && event.target instanceof Element && event.target.closest("input, textarea, select, [contenteditable]")) return;
    if (el.scrollHeight <= el.clientHeight + 1) return;
    if (event.key === "ArrowUp" || event.key === "PageUp" || event.key === "Home" || (event.key === " " && event.shiftKey)) {
      clearProgrammaticNavigation();
      disengage({ holdUpward: true, reason: "key" });
    } else if (event.key === "ArrowDown" || event.key === "PageDown" || event.key === "End" || (event.key === " " && !event.shiftKey)) {
      clearProgrammaticNavigation();
      holdUntil = 0;
      reengage({ extraTolerance: 0, reason: "key" });
    }
  };

  const handleScroll = () => {
    if (disposed || !isActive() || !isElementLayoutVisible(el)) return;
    if (isProgrammaticNavigationActive()) {
      // 同步消费掉 widthAnchor 的一次性程序化标记，避免滞留到下一次用户手动滚动时被误消费。
      consumeProgrammaticScroll?.(el);
      const nextClamped = clampTop(el.scrollTop);
      lastTop = nextClamped;
      if (programmaticNavTargetTop != null && Math.abs(nextClamped - programmaticNavTargetTop) <= 1.5) {
        // 已抵达目标落点：收缩为 80ms 尾帧容错窗口吸收浏览器补发末帧 scroll，彻底杜绝近底误 reengage。
        programmaticNavUntil = Math.min(programmaticNavUntil, nowMs() + 80);
      }
      onProgrammaticScrollConsumed?.({ scrollTop: nextClamped, reason: "navigation" });
      return;
    }
    if (consumeProgrammaticScroll?.(el)) {
      lastTop = clampTop(el.scrollTop);
      onProgrammaticScrollConsumed?.({ scrollTop: lastTop });
      return;
    }
    const wasFollowing = follow;
    const maxTop = maxScrollTop();
    // 钳制到合法滚动区间 [0, maxTop]，防止 macOS/iOS 底部弹性越界回弹被误判为 scrollingUp 退出跟随。
    const prevClamped = Math.max(0, Math.min(maxTop, lastTop));
    const nextClamped = Math.max(0, Math.min(maxTop, Number.isFinite(el.scrollTop) ? el.scrollTop : 0));
    const scrollingUp = nextClamped < prevClamped - 0.5;
    const scrollingDown = nextClamped > prevClamped + 0.5;
    lastTop = nextClamped;
    const dist = Math.max(0, maxTop - nextClamped);
    const threshold = effectiveThreshold();
    const blocked = isBlockedFromReengage();
    if (scrollingUp) {
      follow = false;
      extraTolerance = 0;
      extraToleranceUntil = 0;
      holdFollowUntil = 0;
    } else if (blocked) {
      if (scrollingDown && nowMs() >= holdUntil && dist <= threshold && typeof onBottomScrollWhileBlocked === "function") {
        onBottomScrollWhileBlocked();
        follow = !isBlockedFromReengage();
        if (follow) {
          // 输入区从折叠态触底展开会触发 180ms 高度过渡与 6px gap 增高；在过渡窗口内保护贴底态不被后续惯性 scroll 反推脱附。
          armExtraTolerance(6, 220);
          holdFollowUntil = nowMs() + 220;
        }
      } else {
        follow = false;
      }
    } else if (wasFollowing) {
      follow = nowMs() < holdFollowUntil || dist <= threshold;
    } else if (scrollingDown && nowMs() >= holdUntil && dist <= threshold) {
      follow = true;
      if (nowMs() < extraToleranceUntil) holdFollowUntil = Math.max(holdFollowUntil, extraToleranceUntil);
    }
    onScroll?.({
      scrollingUp,
      scrollingDown,
      wasFollowing,
      isFollowing: follow,
      distanceFromBottom: dist,
      scrollTop: nextClamped,
    });
    if (!wasFollowing && follow) {
      onReengage?.({ reason: "scroll" });
    }
  };

  if (!disposed && el && typeof el.addEventListener === "function") {
    const opts = listenerSignal ? { passive: true, signal: listenerSignal } : { passive: true };
    el.addEventListener("wheel", handleWheel, opts);
    el.addEventListener("pointerdown", handlePointerDown, opts);
    el.addEventListener("touchstart", handleTouchStart, opts);
    el.addEventListener("touchmove", handleTouchMove, opts);
    el.addEventListener("touchend", clearTouchTracking, opts);
    el.addEventListener("touchcancel", clearTouchTracking, opts);
    if (listenKeys) el.addEventListener("keydown", handleKeyDown, opts);
    el.addEventListener("scroll", handleScroll, opts);
  }

  if (!disposed && observeVisibility && el && typeof ResizeObserver === "function") {
    observer = new ResizeObserver(() => {
      if (disposed || !isActive()) return;
      const next = syncVisibleScrollRestore(el, { follow, lastTop, pendingRestore, wasHidden });
      pendingRestore = next.pendingRestore;
      wasHidden = next.wasHidden;
      lastTop = next.lastTop;
    });
    observer.observe(el);
  }

  function dispose() {
    if (disposed) return;
    disposed = true;
    clearProgrammaticNavigation();
    clearTouchTracking();
    if (observer) {
      observer.disconnect();
      observer = null;
    }
    internalAbort?.abort();
  }

  return {
    get follow() {
      return follow;
    },
    setFollow(value, { clearHold = true } = {}) {
      if (disposed) return follow;
      follow = value !== false;
      if (follow) {
        clearProgrammaticNavigation();
        if (clearHold) holdUntil = 0;
      }
      return follow;
    },
    get lastTop() {
      return lastTop;
    },
    syncTop(value = el?.scrollTop) {
      if (disposed) return lastTop;
      lastTop = Number.isFinite(value) ? value : 0;
      return lastTop;
    },
    beginProgrammaticNavigation,
    clearProgrammaticNavigation,
    isProgrammaticNavigationActive,
    clearHold() {
      holdUntil = 0;
    },
    clearTouch: clearTouchTracking,
    markHidden() {
      clearProgrammaticNavigation();
      clearTouchTracking();
      holdUntil = 0;
      extraTolerance = 0;
      extraToleranceUntil = 0;
      holdFollowUntil = 0;
      if (observeVisibility) {
        wasHidden = true;
        pendingRestore = true;
      }
    },
    disengage,
    recheckAtBottom: ({ extraTolerance: extra = 0, reason = "recheck" } = {}) => reengage({ extraTolerance: extra, reason }),
    handleExternalUserScroll,
    scrollToBottom,
    adjustBy,
    restorePosition,
    withUpdate,
    reset({ follow: nextFollow = true, top = 0 } = {}) {
      follow = nextFollow !== false;
      lastTop = Number.isFinite(top) ? top : 0;
      holdUntil = 0;
      extraTolerance = 0;
      extraToleranceUntil = 0;
      holdFollowUntil = 0;
      clearProgrammaticNavigation();
      clearTouchTracking();
      pendingRestore = false;
      wasHidden = false;
    },
    dispose,
  };
}
