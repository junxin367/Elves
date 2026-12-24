/*
 * 全局悬停意图与滚动防误触门禁（DESIGN.md 第 43.1 / 57 / 93 条 & product-behavior.md）：
 * 1. 统一 >= 300ms 悬停生效延迟：精细指针（鼠标/触控笔）必须在同一元素或其子树内稳定停留满 300ms 后，
 *    才向该元素挂载 `data-hover-ready="true"` 激活 CSS 悬停反馈；移出元素（pointerleave / 祖先链脱离）0ms 立即撤销，不留拖尾高亮。
 * 2. 祖先链连续性：指针在父容器内部子控件间移动时（如从消息正文移向消息操作栏，或在「用时 42秒 >」文字与折叠箭头间移动），
 *    仍在祖先链上的外层容器保持既有计时或已就绪态不重置闪烁，新进入的子元素独立计时满 300ms 后生效。
 * 3. 滚动零误触门禁：滚轮、触控板双指滑动及惯性、触屏滑动、滚动条拖拽、中键自动滚动及键盘滚动期间，
 *    根节点挂载 `data-scrolling="true"` 并立即清空所有悬停就绪态与未固定悬停浮层；
 *    惯性停止后若光标静止停留在新滚入元素（如「用时 42秒 >」）上方，持续抑制浏览器 0px 合成重命中事件，
 *    直至滚动静止满 120ms 且用户主动移动指针 >= 2px（或主动点击）才解除抑制并重新按 300ms 计时。
 * 4. 流式生成自动跟随（autoFollow）等纯程序化 scrollTop 写入不触发滚动抑制，避免无用户滚动时误杀当前悬停交互。
 */

export const HOVER_INTENT_DELAY_MS = 300;
export const SCROLL_HOVER_UNLOCK_COOLDOWN_MS = 120;
export const SCROLL_HOVER_UNLOCK_MIN_MOVE_PX = 2;
const KEYBOARD_SCROLL_INTENT_WINDOW_MS = 250;
const TOUCH_COMPAT_MOUSE_GUARD_MS = 1200;
const MAX_HOVER_ANCESTOR_DEPTH = 64;

const SCROLL_NAVIGATION_KEYS = new Set(["ArrowUp", "ArrowDown", "PageUp", "PageDown", "Home", "End", " "]);

export type ScrollHoverSuppressionListener = (suppressed: boolean) => void;

export interface HoverIntentGateControllerOptions {
  readonly doc: Document;
  readonly win?: Window | EventTarget | null;
  readonly now?: () => number;
  readonly setTimer?: (callback: () => void, delayMs: number) => ReturnType<typeof setTimeout>;
  readonly clearTimer?: (timerId: ReturnType<typeof setTimeout>) => void;
  readonly hoverDelayMs?: number;
  readonly unlockCooldownMs?: number;
  readonly unlockMinMovePx?: number;
}

export interface HoverIntentGateController {
  readonly isScrollSuppressed: () => boolean;
  readonly engageScrollSuppression: (clientX?: number, clientY?: number) => void;
  readonly releaseScrollSuppression: () => void;
  readonly clearHoverState: () => void;
  readonly handlePointerOver: (event: PointerEvent | MouseEvent) => void;
  readonly handlePointerOut: (event: PointerEvent | MouseEvent) => void;
  readonly handlePointerMove: (event: PointerEvent | MouseEvent) => void;
  readonly handlePointerDown: (event: PointerEvent | MouseEvent) => void;
  readonly handlePointerUp: (event?: PointerEvent | MouseEvent) => void;
  readonly handleWheel: (event: WheelEvent) => void;
  readonly handleTouchStart: (event: TouchEvent) => void;
  readonly handleTouchMove: (event: TouchEvent) => void;
  readonly handleKeyDown: (event: KeyboardEvent) => void;
  readonly handleScroll: () => void;
  readonly dispose: () => void;
}

export interface InstallHoverIntentGateOptions {
  readonly win?: Window | EventTarget | null;
  readonly doc?: Document | null;
  readonly hoverDelayMs?: number;
  readonly unlockCooldownMs?: number;
  readonly unlockMinMovePx?: number;
}

interface PendingHoverBatch {
  timerId: ReturnType<typeof setTimeout> | null;
  readonly elements: Set<Element>;
}

interface InstalledGateRecord {
  readonly controller: HoverIntentGateController;
  refCount: number;
}

const subscriberRegistry = new WeakMap<Document, Set<ScrollHoverSuppressionListener>>();
const installedGateRegistry = new WeakMap<Document, InstalledGateRecord>();

function resolveDefaultDocument(doc?: Document | null): Document | null {
  if (doc) return doc;
  return typeof document !== "undefined" ? document : null;
}

function notifyScrollSuppressionSubscribers(doc: Document, suppressed: boolean): void {
  const listeners = subscriberRegistry.get(doc);
  if (!listeners || listeners.size === 0) return;
  for (const listener of Array.from(listeners)) {
    try {
      listener(suppressed);
    } catch {}
  }
}

export function isScrollHoverSuppressed(doc?: Document | null): boolean {
  const targetDoc = resolveDefaultDocument(doc);
  if (!targetDoc?.documentElement) return false;
  return targetDoc.documentElement.dataset?.scrolling === "true" || targetDoc.documentElement.getAttribute?.("data-scrolling") === "true";
}

export function subscribeScrollHoverSuppression(listener: ScrollHoverSuppressionListener, doc?: Document | null): () => void {
  const targetDoc = resolveDefaultDocument(doc);
  if (!targetDoc) return () => {};
  let listeners = subscriberRegistry.get(targetDoc);
  if (!listeners) {
    listeners = new Set();
    subscriberRegistry.set(targetDoc, listeners);
  }
  listeners.add(listener);
  return () => {
    listeners?.delete(listener);
  };
}

function resolveElementTarget(target: EventTarget | null | undefined): Element | null {
  if (!target || typeof target !== "object") return null;
  const candidate = target as Node & { parentElement?: Element | null };
  if (candidate.nodeType === 1) return candidate as unknown as Element;
  return candidate.parentElement ?? null;
}

function collectHoverAncestorChain(target: EventTarget | null | undefined, doc: Document): Element[] {
  const chain: Element[] = [];
  let current = resolveElementTarget(target);
  const rootEl = doc.documentElement;
  let depth = 0;
  while (current && current !== rootEl && depth < MAX_HOVER_ANCESTOR_DEPTH) {
    chain.push(current);
    current = current.parentElement;
    depth += 1;
  }
  return chain;
}

const INTERACTIVE_KEY_CONSUMER_SELECTOR = [
  '[contenteditable="true"]',
  '[contenteditable=""]',
  ".prompt-editor",
  ".elves-menu-popup",
  ".composer-popover",
  '[data-hover-instant="true"]',
  '[role="menu"]',
  '[role="listbox"]',
  '[role="tablist"]',
  '[role="slider"]',
  '[role="combobox"]',
].join(",");

const SPACE_ACTIVATABLE_SELECTOR = [
  "button",
  "summary",
  "a[href]",
  '[role="button"]',
  '[role="checkbox"]',
  '[role="switch"]',
  '[role="option"]',
  '[role="tab"]',
].join(",");

function isEditableOrInteractiveKeyConsumer(target: EventTarget | null | undefined, key: string): boolean {
  const el = resolveElementTarget(target) as HTMLElement | null;
  if (!el) return false;
  const tag = (el.tagName || "").toUpperCase();
  if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return true;
  if (el.isContentEditable) return true;
  if (el.closest?.(INTERACTIVE_KEY_CONSUMER_SELECTOR)) {
    return true;
  }
  if (key === " ") {
    if (tag === "BUTTON" || tag === "SUMMARY" || tag === "A") return true;
    if (el.closest?.(SPACE_ACTIVATABLE_SELECTOR)) {
      return true;
    }
  }
  return false;
}

function isClassicScrollbarGutterHit(event: MouseEvent, doc: Document): boolean {
  const el = resolveElementTarget(event.target) as HTMLElement | null;
  if (!el || typeof el.getBoundingClientRect !== "function") return false;
  const clientX = event.clientX;
  const clientY = event.clientY;
  if (!Number.isFinite(clientX) || !Number.isFinite(clientY)) return false;

  const rootEl = doc.documentElement;
  const win = doc.defaultView;
  if ((el === rootEl || el === doc.body) && win) {
    const rootVerticalGutter = win.innerWidth - rootEl.clientWidth;
    const rootHorizontalGutter = win.innerHeight - rootEl.clientHeight;
    if (rootVerticalGutter > 2 && (clientX >= rootEl.clientWidth || clientX < 0)) return true;
    if (rootHorizontalGutter > 2 && (clientY >= rootEl.clientHeight || clientY < 0)) return true;
  }

  const rect = el.getBoundingClientRect();
  const clientLeft = el.clientLeft || 0;
  const clientTop = el.clientTop || 0;
  const clientWidth = el.clientWidth || 0;
  const clientHeight = el.clientHeight || 0;
  if (el.scrollHeight > clientHeight && clientWidth > 0 && rect.width - clientWidth > 2) {
    const contentLeft = rect.left + clientLeft;
    const contentRight = contentLeft + clientWidth;
    if (clientX >= contentRight && clientX <= rect.right) return true;
    if (clientX >= rect.left && clientX < contentLeft && clientLeft < rect.width - clientWidth) return true;
  }
  if (el.scrollWidth > clientWidth && clientHeight > 0 && rect.height - clientHeight > 2) {
    const contentTop = rect.top + clientTop;
    const contentBottom = contentTop + clientHeight;
    if (clientY >= contentBottom && clientY <= rect.bottom) return true;
  }
  return false;
}

function setRootScrollingAttribute(doc: Document, active: boolean): void {
  const root = doc.documentElement;
  if (!root) return;
  if (active) {
    if (root.dataset) root.dataset.scrolling = "true";
    else root.setAttribute?.("data-scrolling", "true");
  } else if (root.dataset && "scrolling" in root.dataset) {
    delete root.dataset.scrolling;
  } else {
    root.removeAttribute?.("data-scrolling");
  }
}

interface HoverChainTrackerOptions {
  readonly doc: Document;
  readonly delayMs: number;
  readonly setTimer: (callback: () => void, delayMs: number) => ReturnType<typeof setTimeout>;
  readonly clearTimer: (timerId: ReturnType<typeof setTimeout>) => void;
  readonly canActivate: () => boolean;
}

function createHoverChainTracker({ doc, delayMs, setTimer, clearTimer, canActivate }: HoverChainTrackerOptions) {
  const readyElements = new Set<Element>();
  const pendingElements = new Map<Element, PendingHoverBatch>();
  const pendingBatches = new Set<PendingHoverBatch>();
  let lastHoveredTarget: Element | null = null;

  const clear = (): void => {
    lastHoveredTarget = null;
    for (const batch of pendingBatches) {
      if (batch.timerId !== null) clearTimer(batch.timerId);
    }
    pendingBatches.clear();
    pendingElements.clear();
    for (const el of readyElements) {
      el.removeAttribute?.("data-hover-ready");
    }
    readyElements.clear();
  };

  const sync = (target: EventTarget | null | undefined): void => {
    if (!canActivate()) return;
    const leaf = resolveElementTarget(target);
    lastHoveredTarget = leaf;
    const chain = leaf ? collectHoverAncestorChain(leaf, doc) : [];
    const chainSet = new Set(chain);

    for (const el of Array.from(readyElements)) {
      if (!chainSet.has(el)) {
        readyElements.delete(el);
        el.removeAttribute?.("data-hover-ready");
      }
    }

    for (const [el, batch] of Array.from(pendingElements.entries())) {
      if (!chainSet.has(el)) {
        pendingElements.delete(el);
        batch.elements.delete(el);
        if (batch.elements.size === 0) {
          if (batch.timerId !== null) clearTimer(batch.timerId);
          pendingBatches.delete(batch);
        }
      }
    }

    const newlyEntered = chain.filter(el => !readyElements.has(el) && !pendingElements.has(el));
    if (newlyEntered.length === 0) return;

    const batch: PendingHoverBatch = { timerId: null, elements: new Set(newlyEntered) };
    pendingBatches.add(batch);
    for (const el of newlyEntered) {
      pendingElements.set(el, batch);
    }
    batch.timerId = setTimer(() => {
      pendingBatches.delete(batch);
      for (const el of batch.elements) {
        pendingElements.delete(el);
        if (canActivate() && el.isConnected !== false) {
          readyElements.add(el);
          el.setAttribute?.("data-hover-ready", "true");
        }
      }
    }, delayMs);
  };

  return {
    clear,
    sync,
    getLastTarget: () => lastHoveredTarget,
  };
}

export function createHoverIntentGateController({
  doc,
  now = () => Date.now(),
  setTimer = (cb, ms) => setTimeout(cb, ms),
  clearTimer = id => clearTimeout(id),
  hoverDelayMs = HOVER_INTENT_DELAY_MS,
  unlockCooldownMs = SCROLL_HOVER_UNLOCK_COOLDOWN_MS,
  unlockMinMovePx = SCROLL_HOVER_UNLOCK_MIN_MOVE_PX,
}: HoverIntentGateControllerOptions): HoverIntentGateController {
  let scrollSuppressed = false;
  let lastScrollActivityAt = -Infinity;
  let lastScrollKeydownAt = -Infinity;
  let lastTouchAt = -Infinity;
  let pointerButtonHeld = false;
  let touchStartX = Number.NaN;
  let touchStartY = Number.NaN;
  let lastClientX = Number.NaN;
  let lastClientY = Number.NaN;
  let lockX = Number.NaN;
  let lockY = Number.NaN;
  let pendingUnlockTimer: ReturnType<typeof setTimeout> | null = null;
  let pendingUnlockTarget: EventTarget | null = null;
  let disposed = false;

  const cancelPendingUnlock = (): void => {
    if (pendingUnlockTimer !== null) {
      clearTimer(pendingUnlockTimer);
      pendingUnlockTimer = null;
    }
    pendingUnlockTarget = null;
  };

  const hoverChain = createHoverChainTracker({
    doc,
    delayMs: Math.max(HOVER_INTENT_DELAY_MS, hoverDelayMs),
    setTimer,
    clearTimer,
    canActivate: () => !disposed && !scrollSuppressed,
  });

  const engageScrollSuppression = (clientX?: number, clientY?: number): void => {
    if (disposed) return;
    cancelPendingUnlock();
    hoverChain.clear();
    lastScrollActivityAt = now();
    if (typeof clientX === "number" && Number.isFinite(clientX)) {
      lastClientX = clientX;
      lockX = clientX;
    } else if (Number.isFinite(lastClientX)) {
      lockX = lastClientX;
    }
    if (typeof clientY === "number" && Number.isFinite(clientY)) {
      lastClientY = clientY;
      lockY = clientY;
    } else if (Number.isFinite(lastClientY)) {
      lockY = lastClientY;
    }
    if (!scrollSuppressed) {
      scrollSuppressed = true;
      setRootScrollingAttribute(doc, true);
      notifyScrollSuppressionSubscribers(doc, true);
    }
  };

  const releaseScrollSuppression = (): void => {
    cancelPendingUnlock();
    if (!scrollSuppressed) return;
    scrollSuppressed = false;
    lockX = Number.NaN;
    lockY = Number.NaN;
    setRootScrollingAttribute(doc, false);
    notifyScrollSuppressionSubscribers(doc, false);
  };

  const isIgnoredTouchOrCompatEvent = (event: PointerEvent | MouseEvent): boolean => {
    const pointerType = (event as PointerEvent).pointerType;
    if (pointerType === "touch") {
      lastTouchAt = now();
      return true;
    }
    return !pointerType && now() - lastTouchAt < TOUCH_COMPAT_MOUSE_GUARD_MS;
  };

  const handlePointerOver = (event: PointerEvent | MouseEvent): void => {
    if (disposed) return;
    if (isIgnoredTouchOrCompatEvent(event)) {
      hoverChain.clear();
      return;
    }
    if (Number.isFinite(event.clientX) && Number.isFinite(event.clientY)) {
      lastClientX = event.clientX;
      lastClientY = event.clientY;
    }
    if (!scrollSuppressed) hoverChain.sync(event.target);
  };

  const handlePointerOut = (event: PointerEvent | MouseEvent): void => {
    if (!disposed && !event.relatedTarget) {
      cancelPendingUnlock();
      hoverChain.clear();
    }
  };

  const handlePointerMove = (event: PointerEvent | MouseEvent): void => {
    if (disposed || isIgnoredTouchOrCompatEvent(event)) return;
    const { clientX, clientY } = event;
    const hasCoords = Number.isFinite(clientX) && Number.isFinite(clientY);
    if (hasCoords) {
      lastClientX = clientX;
      lastClientY = clientY;
    }

    if (scrollSuppressed) {
      // Windows 原生滚动条拖拽松手时部分 Chromium 内核不向文档派发 pointerup，若后续移动事件已无按键按下则即时复位，避免永久锁死抑制态。
      if (pointerButtonHeld && typeof (event as MouseEvent).buttons === "number" && (event as MouseEvent).buttons === 0) {
        pointerButtonHeld = false;
      }
      if (pointerButtonHeld) {
        cancelPendingUnlock();
        if (hasCoords) {
          lockX = clientX;
          lockY = clientY;
        }
        return;
      }
      if (!hasCoords) return;
      if (!Number.isFinite(lockX) || !Number.isFinite(lockY)) {
        lockX = clientX;
        lockY = clientY;
        return;
      }
      if (Math.hypot(clientX - lockX, clientY - lockY) < unlockMinMovePx) return;
      const elapsed = now() - lastScrollActivityAt;
      if (elapsed < unlockCooldownMs) {
        // 刚滚完 120ms 静默期内用户若已主动移鼠 >=2px 并停手，延后至静默期满再自动解锁（期间若继续发生滚动帧则取消并重置锚点）。
        pendingUnlockTarget = event.target;
        if (pendingUnlockTimer !== null) clearTimer(pendingUnlockTimer);
        pendingUnlockTimer = setTimer(() => {
          pendingUnlockTimer = null;
          if (disposed || !scrollSuppressed || pointerButtonHeld || now() - lastScrollActivityAt < unlockCooldownMs) {
            return;
          }
          const target = pendingUnlockTarget;
          releaseScrollSuppression();
          hoverChain.sync(target);
        }, unlockCooldownMs - elapsed);
        return;
      }
      releaseScrollSuppression();
      hoverChain.sync(event.target);
      return;
    }

    const leaf = resolveElementTarget(event.target);
    if (leaf !== hoverChain.getLastTarget()) hoverChain.sync(leaf);
  };

  const handlePointerDown = (event: PointerEvent | MouseEvent): void => {
    if (disposed) return;
    if ((event as PointerEvent).pointerType === "touch") {
      lastTouchAt = now();
      cancelPendingUnlock();
      hoverChain.clear();
      return;
    }
    if (Number.isFinite(event.clientX) && Number.isFinite(event.clientY)) {
      lastClientX = event.clientX;
      lastClientY = event.clientY;
    }
    if (event.button === 1) {
      pointerButtonHeld = true;
      engageScrollSuppression(event.clientX, event.clientY);
      return;
    }
    if (event.button === 0) {
      pointerButtonHeld = true;
      if (isClassicScrollbarGutterHit(event, doc)) {
        engageScrollSuppression(event.clientX, event.clientY);
        return;
      }
    }
    if (scrollSuppressed) releaseScrollSuppression();
  };

  const handleWheel = (event: WheelEvent): void => {
    if (disposed || event.ctrlKey || event.metaKey) return;
    if (event.deltaX === 0 && event.deltaY === 0) return;
    engageScrollSuppression(event.clientX, event.clientY);
  };

  const handleTouchStart = (event: TouchEvent): void => {
    if (disposed) return;
    lastTouchAt = now();
    cancelPendingUnlock();
    hoverChain.clear();
    const touch = event.touches?.[0];
    touchStartX = touch ? touch.clientX : Number.NaN;
    touchStartY = touch ? touch.clientY : Number.NaN;
  };

  const handleTouchMove = (event: TouchEvent): void => {
    if (disposed) return;
    lastTouchAt = now();
    const touch = event.touches?.[0];
    if (!touch) {
      engageScrollSuppression();
      return;
    }
    if (!Number.isFinite(touchStartX) || !Number.isFinite(touchStartY) || Math.hypot(touch.clientX - touchStartX, touch.clientY - touchStartY) >= 2) {
      engageScrollSuppression(touch.clientX, touch.clientY);
    }
  };

  const handleKeyDown = (event: KeyboardEvent): void => {
    if (disposed || event.defaultPrevented || event.isComposing || event.altKey) return;
    if (event.key === "Tab" && scrollSuppressed && now() - lastScrollActivityAt >= unlockCooldownMs) {
      releaseScrollSuppression();
      return;
    }
    const isCtrlHomeEnd = (event.ctrlKey || event.metaKey) && (event.key === "Home" || event.key === "End");
    if (!isCtrlHomeEnd && (event.ctrlKey || event.metaKey)) return;
    if (!SCROLL_NAVIGATION_KEYS.has(event.key)) return;
    if (!isEditableOrInteractiveKeyConsumer(event.target, event.key)) lastScrollKeydownAt = now();
  };

  const handleScroll = (): void => {
    if (disposed) return;
    const currentNow = now();
    if (scrollSuppressed) {
      cancelPendingUnlock();
      lastScrollActivityAt = currentNow;
      if (Number.isFinite(lastClientX)) lockX = lastClientX;
      if (Number.isFinite(lastClientY)) lockY = lastClientY;
      return;
    }
    if (pointerButtonHeld || currentNow - lastScrollKeydownAt <= KEYBOARD_SCROLL_INTENT_WINDOW_MS) {
      engageScrollSuppression();
    }
  };

  const dispose = (): void => {
    if (disposed) return;
    disposed = true;
    pointerButtonHeld = false;
    cancelPendingUnlock();
    hoverChain.clear();
    releaseScrollSuppression();
  };

  return {
    isScrollSuppressed: () => scrollSuppressed,
    engageScrollSuppression,
    releaseScrollSuppression,
    clearHoverState: () => {
      cancelPendingUnlock();
      hoverChain.clear();
    },
    handlePointerOver,
    handlePointerOut,
    handlePointerMove,
    handlePointerDown,
    handlePointerUp: () => {
      pointerButtonHeld = false;
    },
    handleWheel,
    handleTouchStart,
    handleTouchMove,
    handleKeyDown,
    handleScroll,
    dispose,
  };
}

export function installHoverIntentGate({
  win = typeof window !== "undefined" ? window : null,
  doc = typeof document !== "undefined" ? document : null,
  hoverDelayMs = HOVER_INTENT_DELAY_MS,
  unlockCooldownMs = SCROLL_HOVER_UNLOCK_COOLDOWN_MS,
  unlockMinMovePx = SCROLL_HOVER_UNLOCK_MIN_MOVE_PX,
}: InstallHoverIntentGateOptions = {}): () => void {
  if (!doc || typeof doc.addEventListener !== "function" || !doc.documentElement) {
    return () => {};
  }

  const existing = installedGateRegistry.get(doc);
  if (existing) {
    existing.refCount += 1;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      existing.refCount -= 1;
      if (existing.refCount <= 0) {
        installedGateRegistry.delete(doc);
        existing.controller.dispose();
      }
    };
  }

  const controller = createHoverIntentGateController({
    doc,
    win,
    hoverDelayMs,
    unlockCooldownMs,
    unlockMinMovePx,
  });

  const onPointerOver = (event: Event) => controller.handlePointerOver(event as PointerEvent);
  const onMouseOver = (event: Event) => controller.handlePointerOver(event as MouseEvent);
  const onPointerOut = (event: Event) => controller.handlePointerOut(event as PointerEvent);
  const onMouseOut = (event: Event) => controller.handlePointerOut(event as MouseEvent);
  const onPointerMove = (event: Event) => controller.handlePointerMove(event as PointerEvent);
  const onMouseMove = (event: Event) => controller.handlePointerMove(event as MouseEvent);
  const onPointerDown = (event: Event) => controller.handlePointerDown(event as PointerEvent);
  const onPointerUp = (event: Event) => controller.handlePointerUp(event as PointerEvent);
  const onWheel = (event: Event) => controller.handleWheel(event as WheelEvent);
  const onTouchStart = (event: Event) => controller.handleTouchStart(event as TouchEvent);
  const onTouchMove = (event: Event) => controller.handleTouchMove(event as TouchEvent);
  const onKeyDown = (event: Event) => controller.handleKeyDown(event as KeyboardEvent);
  const onScroll = () => controller.handleScroll();
  const onRootPointerLeave = () => controller.clearHoverState();
  const onWindowBlur = () => {
    controller.handlePointerUp();
    controller.clearHoverState();
  };
  const onVisibilityChange = () => {
    if (doc.visibilityState === "hidden") {
      controller.handlePointerUp();
      controller.clearHoverState();
    }
  };

  const capturePassive: AddEventListenerOptions = { capture: true, passive: true };
  doc.addEventListener("pointerover", onPointerOver, capturePassive);
  doc.addEventListener("mouseover", onMouseOver, capturePassive);
  doc.addEventListener("pointerout", onPointerOut, capturePassive);
  doc.addEventListener("mouseout", onMouseOut, capturePassive);
  doc.addEventListener("pointermove", onPointerMove, capturePassive);
  doc.addEventListener("mousemove", onMouseMove, capturePassive);
  doc.addEventListener("pointerdown", onPointerDown, capturePassive);
  doc.addEventListener("pointerup", onPointerUp, capturePassive);
  doc.addEventListener("pointercancel", onPointerUp, capturePassive);
  doc.addEventListener("wheel", onWheel, capturePassive);
  doc.addEventListener("touchstart", onTouchStart, capturePassive);
  doc.addEventListener("touchmove", onTouchMove, capturePassive);
  doc.addEventListener("keydown", onKeyDown, { capture: true });
  doc.addEventListener("scroll", onScroll, capturePassive);
  doc.documentElement.addEventListener?.("pointerleave", onRootPointerLeave);
  doc.documentElement.addEventListener?.("mouseleave", onRootPointerLeave);
  doc.addEventListener("visibilitychange", onVisibilityChange);
  win?.addEventListener?.("blur", onWindowBlur);

  const teardownListeners = () => {
    doc.removeEventListener("pointerover", onPointerOver, { capture: true });
    doc.removeEventListener("mouseover", onMouseOver, { capture: true });
    doc.removeEventListener("pointerout", onPointerOut, { capture: true });
    doc.removeEventListener("mouseout", onMouseOut, { capture: true });
    doc.removeEventListener("pointermove", onPointerMove, { capture: true });
    doc.removeEventListener("mousemove", onMouseMove, { capture: true });
    doc.removeEventListener("pointerdown", onPointerDown, { capture: true });
    doc.removeEventListener("pointerup", onPointerUp, { capture: true });
    doc.removeEventListener("pointercancel", onPointerUp, { capture: true });
    doc.removeEventListener("wheel", onWheel, { capture: true });
    doc.removeEventListener("touchstart", onTouchStart, { capture: true });
    doc.removeEventListener("touchmove", onTouchMove, { capture: true });
    doc.removeEventListener("keydown", onKeyDown, { capture: true });
    doc.removeEventListener("scroll", onScroll, { capture: true });
    doc.documentElement.removeEventListener?.("pointerleave", onRootPointerLeave);
    doc.documentElement.removeEventListener?.("mouseleave", onRootPointerLeave);
    doc.removeEventListener("visibilitychange", onVisibilityChange);
    win?.removeEventListener?.("blur", onWindowBlur);
    controller.dispose();
  };

  const record: InstalledGateRecord = {
    controller: {
      ...controller,
      dispose: teardownListeners,
    },
    refCount: 1,
  };
  installedGateRegistry.set(doc, record);

  let released = false;
  return () => {
    if (released) return;
    released = true;
    record.refCount -= 1;
    if (record.refCount <= 0) {
      installedGateRegistry.delete(doc);
      teardownListeners();
    }
  };
}

// 浏览器运行时首帧即默认挂载（与后续显式 installHoverIntentGate 按 Document 引用计数共享同一实例），
// 确保首屏未完成 React useEffect 前以及任意独立组件测试挂载场景均受 300ms 悬停意图与滑动抑制保护；Node SSR 环境安全跳过。
if (typeof window !== "undefined" && typeof document !== "undefined" && typeof document.addEventListener === "function" && document.documentElement) {
  installHoverIntentGate({ win: window, doc: document });
}
