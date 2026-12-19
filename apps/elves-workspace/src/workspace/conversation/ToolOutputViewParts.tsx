import { type RefObject, useEffect, useLayoutEffect, useRef, useState } from "react";
import { lookupActivePendingHydration } from "../runtime/conversationController";
import {
  TOOL_OUTPUT_PAGE_CHARS,
  TOOL_OUTPUT_REENGAGE_THRESHOLD_PX,
  createInitialToolHydrateState,
  reduceToolHydrateState,
  resolveNextShownChars,
} from "./toolPresentationModel";

export interface TrackedSubScrollerElement {
  readonly isConnected?: boolean;
  readonly clientHeight: number;
  readonly clientWidth: number;
  readonly scrollHeight: number;
  scrollTop: number;
  readonly addEventListener?: (type: string, listener: (event: any) => void, options?: AddEventListenerOptions) => void;
  readonly removeEventListener?: (type: string, listener: (event: any) => void, options?: EventListenerOptions) => void;
}

export interface TrackedSubScrollerState {
  readonly follow: boolean;
  readonly lastTop: number;
  readonly needsRestore: boolean;
}

export interface TrackedSubScrollerController {
  syncAfterUpdate: (options?: { readonly streaming?: boolean }) => boolean;
  restorePosition: (options?: { readonly force?: boolean }) => boolean;
  markHidden: () => void;
  setFollow: (follow: boolean, options?: { readonly syncTop?: number }) => void;
  getState: () => TrackedSubScrollerState;
  dispose: () => void;
}

const isSubScrollerVisible = (el: TrackedSubScrollerElement | null | undefined): el is TrackedSubScrollerElement =>
  Boolean(el && el.isConnected !== false && el.clientHeight > 0);
const maxSubScrollerTop = (el: TrackedSubScrollerElement | null | undefined): number =>
  Math.max(0, (Number.isFinite(el?.scrollHeight) ? (el?.scrollHeight ?? 0) : 0) - (Number.isFinite(el?.clientHeight) ? (el?.clientHeight ?? 0) : 0));
const clampSubScrollerTop = (el: TrackedSubScrollerElement | null | undefined, value: number): number =>
  Math.max(0, Math.min(maxSubScrollerTop(el), Number.isFinite(value) ? value : 0));
const subScrollerDistBottom = (el: TrackedSubScrollerElement | null | undefined): number =>
  Math.max(0, maxSubScrollerTop(el) - clampSubScrollerTop(el, el?.scrollTop ?? 0));

// 按 6072e9be6 恢复（LP-0823）：旧位置 assets/harness/ui/scroll-follow.js:48-53；
// 按书写方向仅命中真正纵向滚动条一侧，排除 scrollbar-gutter 左侧对称留白槽与横向滚动条。
export function isVerticalScrollbarPointerDown(
  el: TrackedSubScrollerElement | null | undefined,
  event: { readonly target?: unknown; readonly offsetX?: number; readonly offsetY?: number } | null | undefined,
): boolean {
  if (!el || !event || event.target !== el || !(el.scrollHeight > el.clientHeight + 1)) return false;
  const offsetX = typeof event.offsetX === "number" ? event.offsetX : Number.NaN;
  const offsetY = typeof event.offsetY === "number" ? event.offsetY : Number.NaN;
  if (!(offsetY >= 0 && offsetY < el.clientHeight)) return false;
  const isRtl = typeof getComputedStyle === "function" && typeof Element === "function" && el instanceof Element && getComputedStyle(el).direction === "rtl";
  return isRtl ? offsetX < 0 : offsetX >= el.clientWidth;
}

// 按 6072e9be6 恢复（LP-0823）：旧位置 assets/harness/ui/scroll-follow.js:57-391；
// 统一承载展开态工具/思考输出（.tool-output）与任务清单（.turn-plan）的手势即刻脱附（wheel / 纵向滚动条 pointerdown / 触屏 touch*）、
// 方向感知 scroll 回底恢复、离屏保留阅读位、流式收缩 clamp 防误判与 AbortSignal 一次性清理。
export function createTrackedSubScrollerController(
  el: TrackedSubScrollerElement,
  options: {
    readonly initialFollow?: boolean;
    readonly initialTop?: number;
    readonly reengageThresholdPx?: number;
    readonly isActive?: () => boolean;
    readonly shouldIgnoreGesture?: (event: Event) => boolean;
    readonly signal?: AbortSignal | null;
    readonly onStateChange?: (state: TrackedSubScrollerState) => void;
  } = {},
): TrackedSubScrollerController {
  const {
    initialFollow = true,
    initialTop,
    reengageThresholdPx = TOOL_OUTPUT_REENGAGE_THRESHOLD_PX,
    isActive = () => true,
    shouldIgnoreGesture,
    signal = null,
    onStateChange,
  } = options;
  const thresholdPx = Number.isFinite(reengageThresholdPx) && reengageThresholdPx >= 0 ? reengageThresholdPx : TOOL_OUTPUT_REENGAGE_THRESHOLD_PX;
  const visibleInitially = isSubScrollerVisible(el);
  let follow = initialFollow !== false;
  let lastTop = Number.isFinite(initialTop) ? Math.max(0, initialTop ?? 0) : visibleInitially ? clampSubScrollerTop(el, el.scrollTop) : 0;
  let needsRestore = !visibleInitially;
  let restoring = false;
  let prevHeight = visibleInitially ? el.scrollHeight : 0;
  let disposed = false;
  let touchState: { x: number; y: number } | null = null;
  const notify = () => onStateChange?.({ follow, lastTop, needsRestore });
  const internalAbort = typeof AbortController === "function" ? new AbortController() : null;
  const listenerSignal = internalAbort?.signal;

  function dispose(): void {
    if (disposed) return;
    disposed = true;
    touchState = null;
    internalAbort?.abort();
  }
  if (signal && internalAbort) {
    if (signal.aborted) {
      disposed = true;
      internalAbort.abort();
    } else {
      signal.addEventListener("abort", () => dispose(), { once: true });
    }
  }

  const applyRestore = (): boolean => {
    if (!isSubScrollerVisible(el)) return false;
    if (follow) {
      if (maxSubScrollerTop(el) - el.scrollTop >= 0.5) el.scrollTop = el.scrollHeight;
    } else {
      const target = clampSubScrollerTop(el, lastTop);
      if (Math.abs(el.scrollTop - target) >= 0.5) el.scrollTop = target;
    }
    lastTop = clampSubScrollerTop(el, el.scrollTop);
    prevHeight = el.scrollHeight;
    return true;
  };
  const applyGestureDirection = (scrollingUp: boolean) => {
    needsRestore = false;
    restoring = false;
    if (scrollingUp) follow = false;
    else if (subScrollerDistBottom(el) <= thresholdPx) follow = true;
    notify();
  };
  const handleWheel = (event: WheelEvent) => {
    if (disposed || !isActive() || event.defaultPrevented || event.ctrlKey || event.metaKey || shouldIgnoreGesture?.(event)) return;
    if (!Number.isFinite(event.deltaY) || !event.deltaY || Math.abs(event.deltaX) > Math.abs(event.deltaY)) return;
    if (!isSubScrollerVisible(el) || el.scrollHeight <= el.clientHeight + 1) return;
    applyGestureDirection(event.deltaY < 0);
  };
  const handlePointerDown = (event: PointerEvent) => {
    if (disposed || !isActive() || !isSubScrollerVisible(el) || !isVerticalScrollbarPointerDown(el, event)) return;
    applyGestureDirection(true);
  };
  const handleTouchStart = (event: TouchEvent) => {
    const touch = !disposed && isActive() && event.touches?.length === 1 ? event.touches[0] : null;
    touchState = touch ? { x: touch.clientX, y: touch.clientY } : null;
  };
  const handleTouchMove = (event: TouchEvent) => {
    if (disposed || !isActive() || event.defaultPrevented || !touchState || event.touches?.length !== 1 || shouldIgnoreGesture?.(event)) return;
    const touch = event.touches[0];
    if (!touch) return;
    const dx = touch.clientX - touchState.x;
    const dy = touch.clientY - touchState.y;
    if (Math.abs(dx) < 2 && Math.abs(dy) < 2) return;
    touchState.x = touch.clientX;
    touchState.y = touch.clientY;
    if (Math.abs(dx) > Math.abs(dy) || !isSubScrollerVisible(el) || el.scrollHeight <= el.clientHeight + 1) return;
    applyGestureDirection(dy > 0);
  };
  const clearTouch = () => {
    touchState = null;
  };
  const handleScroll = () => {
    if (disposed || !isActive() || !isSubScrollerVisible(el) || restoring || needsRestore) return;
    const limit = maxSubScrollerTop(el);
    const prevClamped = Math.max(0, Math.min(limit, lastTop));
    const nextClamped = Math.max(0, Math.min(limit, Number.isFinite(el.scrollTop) ? el.scrollTop : 0));
    lastTop = nextClamped;
    if (nextClamped < prevClamped - 0.5) follow = false;
    else if (nextClamped > prevClamped + 0.5 && Math.max(0, limit - nextClamped) <= thresholdPx) follow = true;
    notify();
  };

  if (!disposed && typeof el.addEventListener === "function") {
    const opts: AddEventListenerOptions = listenerSignal ? { passive: true, signal: listenerSignal } : { passive: true };
    for (const [evt, fn] of [
      ["wheel", handleWheel],
      ["pointerdown", handlePointerDown],
      ["touchstart", handleTouchStart],
      ["touchmove", handleTouchMove],
      ["touchend", clearTouch],
      ["touchcancel", clearTouch],
      ["scroll", handleScroll],
    ] as const) {
      el.addEventListener(evt, fn, opts);
    }
  }

  return {
    syncAfterUpdate({ streaming = false }: { readonly streaming?: boolean } = {}): boolean {
      if (!isSubScrollerVisible(el)) {
        needsRestore = true;
        return false;
      }
      if (needsRestore) {
        needsRestore = false;
        restoring = false;
        applyRestore();
      }
      const maxBefore = maxSubScrollerTop(el);
      const currentTop = clampSubScrollerTop(el, el.scrollTop);
      const movedUp = currentTop < Math.min(maxBefore, lastTop) - 0.5;
      if (movedUp) {
        follow = false;
        lastTop = currentTop;
      }
      const heightGrew = el.scrollHeight > prevHeight;
      prevHeight = el.scrollHeight;
      if (follow && !movedUp && (streaming || heightGrew)) {
        const before = el.scrollTop;
        if (maxSubScrollerTop(el) - before >= 0.5) el.scrollTop = el.scrollHeight;
        // 即使本次因内容高度收缩触发浏览器同步 clamp 而未重写 scrollTop，也同步刷新 lastTop，
        // 防止紧随其后的异步 scroll 事件被误判为 scrollingUp 而关闭自动跟随。
        lastTop = clampSubScrollerTop(el, el.scrollTop);
        notify();
        return Math.abs(el.scrollTop - before) >= 0.5;
      }
      lastTop = currentTop;
      notify();
      return false;
    },
    restorePosition({ force = false }: { readonly force?: boolean } = {}): boolean {
      if (!isSubScrollerVisible(el)) {
        needsRestore = true;
        return false;
      }
      if (!force && !needsRestore) return false;
      needsRestore = false;
      restoring = false;
      const restored = applyRestore();
      if (restored) notify();
      return restored;
    },
    markHidden: () => {
      needsRestore = true;
    },
    setFollow(nextFollow, opts) {
      follow = nextFollow !== false;
      if (typeof opts?.syncTop === "number" && Number.isFinite(opts.syncTop)) lastTop = Math.max(0, opts.syncTop);
      notify();
    },
    getState: () => ({ follow, lastTop, needsRestore }),
    dispose,
  };
}

export function useTrackedSubScroller(
  ref: RefObject<HTMLElement | null>,
  contentSignature: number | string,
  {
    streaming = false,
    initialFollow = true,
    reengageThresholdPx = TOOL_OUTPUT_REENGAGE_THRESHOLD_PX,
  }: { readonly streaming?: boolean; readonly initialFollow?: boolean; readonly reengageThresholdPx?: number } = {},
): void {
  const controllerRef = useRef<TrackedSubScrollerController | null>(null);
  const boundElRef = useRef<HTMLElement | null>(null);

  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) {
      controllerRef.current?.dispose();
      controllerRef.current = null;
      boundElRef.current = null;
      return;
    }
    if (boundElRef.current !== el || !controllerRef.current) {
      controllerRef.current?.dispose();
      boundElRef.current = el;
      controllerRef.current = createTrackedSubScrollerController(el, { initialFollow, reengageThresholdPx });
    }
    controllerRef.current.syncAfterUpdate({ streaming });
  }, [contentSignature, initialFollow, ref, reengageThresholdPx, streaming]);

  useEffect(
    () => () => {
      controllerRef.current?.dispose();
      controllerRef.current = null;
      boundElRef.current = null;
    },
    [],
  );
}

export function usePaginatedShownChars(resetKey: string): { readonly shownChars: number; readonly showMore: () => void } {
  const [pageState, setPageState] = useState<{ readonly key: string; readonly shown: number }>(() => ({
    key: resetKey,
    shown: TOOL_OUTPUT_PAGE_CHARS,
  }));
  const shownChars = resolveNextShownChars(pageState.shown, pageState.key, resetKey);
  const showMore = () => {
    setPageState(prev => ({
      key: resetKey,
      shown: resolveNextShownChars(prev.shown, prev.key, resetKey) + TOOL_OUTPUT_PAGE_CHARS,
    }));
  };
  return { shownChars, showMore };
}

export function TrackedToolOutputPre(props: { readonly text: string; readonly streaming: boolean; readonly dataRole?: string; readonly className: string }) {
  const preRef = useRef<HTMLPreElement | null>(null);
  useTrackedSubScroller(preRef, props.text.length, { streaming: props.streaming });
  return (
    <pre ref={preRef} data-role={props.dataRole} className={props.className}>
      {props.text}
    </pre>
  );
}

export type PendingHydrationLookup = (blobIds: readonly string[]) => Promise<unknown> | null | undefined;
export type ToolHydrateCallback = (() => void | Promise<unknown>) & {
  readonly getPendingHydration?: PendingHydrationLookup;
};

/** 按 6072e9be6 恢复（LP-0636）：旧位置 assets/harness/features/messages/tool-output.js:126-137。 */
export function collectDeferredBlobIds(pipeline: {
  readonly blobId?: string | null;
  readonly deferredBlobs?: readonly { readonly blobId?: string | null }[] | null;
}): readonly string[] {
  const ids: string[] = [];
  if (Array.isArray(pipeline?.deferredBlobs)) {
    for (const entry of pipeline.deferredBlobs) {
      if (typeof entry?.blobId === "string" && entry.blobId) ids.push(entry.blobId);
    }
  }
  if (ids.length === 0 && typeof pipeline?.blobId === "string" && pipeline.blobId) {
    ids.push(pipeline.blobId);
  }
  return ids;
}

/** 按 6072e9be6 恢复（LP-0636）：旧位置 assets/harness/core/object-capabilities.js:2098-2105；无补水回调时去掉“，点击加载完整内容”避免误导。 */
export function formatDeferredSummaryText(summary: string | undefined, canHydrate: boolean): string {
  const trimmed = typeof summary === "string" ? summary.trim() : "";
  if (canHydrate) return trimmed || "完整输出已按需延迟加载";
  if (!trimmed) return "完整输出已延迟存储";
  return trimmed.replace(/，点击加载完整内容$/u, "");
}

// 按 6072e9be6 恢复（LP-0635 / LP-0636）：旧位置 assets/harness/features/messages/tool-output.js:148-191,205-212,335-341；
// 统一补水 loading（.tool-hydrate-loading + 按钮禁用 + “正在加载完整输出...”）、失败语义（区分 isSessionStoreSyncingError 与普通错误），
// 以及虚拟滚动卸载再重挂载时经 pendingHydrationLookup 自动复用在途补水请求并回填禁用态。
export function useToolHydrateState(options: {
  readonly onHydrate?: ToolHydrateCallback;
  readonly defaultLabel?: string;
  readonly deferredBlobIds?: readonly string[];
  readonly fallbackKey?: string;
  readonly getPendingHydration?: PendingHydrationLookup;
  readonly active?: boolean;
}) {
  const { onHydrate, defaultLabel = "加载完整输出", deferredBlobIds, fallbackKey, getPendingHydration, active = true } = options;
  const blobKeySig = (deferredBlobIds ?? []).filter(Boolean).join("|");
  const explicitLookup =
    typeof getPendingHydration === "function"
      ? getPendingHydration
      : typeof onHydrate?.getPendingHydration === "function"
        ? onHydrate.getPendingHydration
        : null;

  const resolvePendingPromise = (): Promise<unknown> | null => {
    if (!active) return null;
    const blobs = blobKeySig ? blobKeySig.split("|") : [];
    const lookupKeys = blobs.length > 0 ? blobs : fallbackKey ? [fallbackKey] : [];
    if (explicitLookup && lookupKeys.length > 0) {
      const hit = explicitLookup(lookupKeys);
      if (hit && typeof (hit as PromiseLike<unknown>).then === "function") return hit as Promise<unknown>;
    }
    const registryKeys = fallbackKey ? [...blobs, fallbackKey] : blobs;
    if (registryKeys.length > 0) {
      const hit = lookupActivePendingHydration(registryKeys);
      if (hit && typeof hit.then === "function") return hit;
    }
    return null;
  };

  const [state, setState] = useState(() => {
    const base = createInitialToolHydrateState(defaultLabel);
    return resolvePendingPromise() ? reduceToolHydrateState(base, { type: "start" }) : base;
  });
  const mountedRef = useRef(true);
  const epochRef = useRef(0);
  const inFlightRef = useRef(false);
  const attachedPromiseRef = useRef<Promise<unknown> | null>(null);

  const attachPendingPromise = (promise: Promise<unknown>) => {
    if (attachedPromiseRef.current === promise && inFlightRef.current) return;
    inFlightRef.current = true;
    attachedPromiseRef.current = promise;
    const token = epochRef.current;
    setState(prev => (prev.hydrating ? prev : reduceToolHydrateState(prev, { type: "start" })));
    void Promise.resolve(promise).then(
      () => {
        if (epochRef.current !== token) return;
        inFlightRef.current = false;
        attachedPromiseRef.current = null;
        if (mountedRef.current) {
          setState(prev => reduceToolHydrateState(prev, { type: "succeed" }));
        }
      },
      error => {
        if (epochRef.current !== token) return;
        inFlightRef.current = false;
        attachedPromiseRef.current = null;
        if (mountedRef.current) {
          setState(prev => reduceToolHydrateState(prev, { type: "fail", error }));
        }
      },
    );
  };

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      epochRef.current += 1;
      inFlightRef.current = false;
      attachedPromiseRef.current = null;
    };
  }, []);

  const targetKey = `${blobKeySig}::${fallbackKey ?? ""}`;
  const prevTargetKeyRef = useRef(targetKey);

  // 按 6072e9be6 恢复（LP-0553）：旧位置 assets/harness/features/conversation/conversation-pane.js:1386-1400；
  // 虚拟重挂载命中在途补水时同步附着 Promise 回填 loading，若在首帧与 effect 之间已 settle 或切换目标卡片则及时复位防卡死。
  useEffect(() => {
    const targetChanged = prevTargetKeyRef.current !== targetKey;
    prevTargetKeyRef.current = targetKey;
    if (!active) {
      epochRef.current += 1;
      inFlightRef.current = false;
      attachedPromiseRef.current = null;
      setState(createInitialToolHydrateState(defaultLabel));
      return;
    }
    if (targetChanged) {
      epochRef.current += 1;
      inFlightRef.current = false;
      attachedPromiseRef.current = null;
    }
    const pending = resolvePendingPromise();
    if (pending) {
      attachPendingPromise(pending);
      return;
    }
    if (targetChanged) {
      setState(createInitialToolHydrateState(defaultLabel));
    } else if (!inFlightRef.current) {
      setState(prev => (prev.hydrating ? reduceToolHydrateState(prev, { type: "succeed" }) : prev));
    }
  }, [active, defaultLabel, explicitLookup, targetKey]);

  const triggerHydrate = () => {
    if (!active || !onHydrate || inFlightRef.current || state.hydrating) return;
    const existing = resolvePendingPromise();
    if (existing) {
      attachPendingPromise(existing);
      return;
    }
    let resultPromise: Promise<unknown>;
    try {
      resultPromise = Promise.resolve(onHydrate());
    } catch (syncError) {
      resultPromise = Promise.reject(syncError);
    }
    attachPendingPromise(resultPromise);
  };

  return { ...state, triggerHydrate };
}
