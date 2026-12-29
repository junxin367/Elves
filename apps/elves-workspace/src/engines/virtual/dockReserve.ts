/**
 * 会话正文滚动容器叠层留白（`--composer-dock-reserve`）单源读写与写入前同步注册表（OPT-042 / 阶段 3.5）。
 *
 * 用户要求（2026-12-25 选定第 3 种变量写法）：
 * - `--composer-dock-reserve` 注册为 `@property { syntax: "<length>"; inherits: false; initial-value: 0px; }`，
 *   仅写在滚动容器 `[role="log"]` 自身上，避免向下继承触发消息列表大面积样式重算；
 * - 留白取整数，与上次相差不到 1px 不写 DOM；归零时移除内联变量回落初始值 0px；
 * - 写入正文滚动位置（贴底、恢复阅读位置等）之前同步刷新留白，解决 React 子组件 layout effect 早于面板导致停错位置。
 */

export const COMPOSER_DOCK_RESERVE_CSS_VAR = "--composer-dock-reserve";

export interface DockReserveStyleTarget {
  readonly style?: {
    readonly setProperty?: (name: string, value: string) => void;
    readonly removeProperty?: (name: string) => void;
    readonly getPropertyValue?: (name: string) => string;
  } | null;
}

const reserveByScrollElement = new WeakMap<object, number>();
const syncCallbackByScrollElement = new WeakMap<object, () => void>();
const reconcilerByScrollElement = new WeakMap<object, (info: { readonly cutChanged: boolean; readonly reserveChanged: boolean }) => void>();
const syncingScrollElements = new WeakSet<object>();

function sanitizeReservePx(value: number): number {
  if (!Number.isFinite(value) || value <= 0) return 0;
  return Math.round(value);
}

/** 读取指定滚动容器当前的叠层停靠区留白高度（px，非负整数；优先读取 WeakMap 避免同步强制回流）。 */
export function readDockReservePx(scrollEl: object | null | undefined): number {
  if (!scrollEl || typeof scrollEl !== "object") return 0;
  const cached = reserveByScrollElement.get(scrollEl);
  if (cached !== undefined) return cached;
  const target = scrollEl as DockReserveStyleTarget;
  const inlineRaw = target.style?.getPropertyValue?.(COMPOSER_DOCK_RESERVE_CSS_VAR);
  if (inlineRaw) {
    const parsed = Number.parseFloat(inlineRaw);
    if (Number.isFinite(parsed) && parsed > 0) return Math.round(parsed);
  }
  if (typeof getComputedStyle === "function" && typeof Element !== "undefined" && scrollEl instanceof Element) {
    const computed = Number.parseFloat(getComputedStyle(scrollEl).getPropertyValue(COMPOSER_DOCK_RESERVE_CSS_VAR));
    if (Number.isFinite(computed) && computed > 0) return Math.round(computed);
  }
  return 0;
}

/**
 * 写入指定滚动容器的叠层停靠区留白（`--composer-dock-reserve`）。
 * 仅在整数值变化且与上次相差 >= 1px 时写 DOM；返回是否实际更新了留白。
 */
export function writeDockReservePx(scrollEl: DockReserveStyleTarget | null | undefined, reservePx: number): boolean {
  if (!scrollEl || typeof scrollEl !== "object") return false;
  const rawNonNegative = Number.isFinite(reservePx) && reservePx > 0 ? reservePx : 0;
  const prev = reserveByScrollElement.get(scrollEl);
  if (prev !== undefined && Math.abs(rawNonNegative - prev) < 1) {
    return false;
  }
  const next = sanitizeReservePx(rawNonNegative);
  if (prev === next) return false;
  reserveByScrollElement.set(scrollEl, next);
  if (next > 0) {
    scrollEl.style?.setProperty?.(COMPOSER_DOCK_RESERVE_CSS_VAR, `${next}px`);
  } else {
    scrollEl.style?.removeProperty?.(COMPOSER_DOCK_RESERVE_CSS_VAR);
  }
  return true;
}

/** 为指定滚动容器注册留白同步回调（供唯一滚动写入函数在写 `scrollTop` 之前先更新留白）。 */
export function registerDockReserveSync(scrollEl: object | null | undefined, syncFn: (() => void) | null): () => void {
  if (!scrollEl || typeof scrollEl !== "object") return () => {};
  if (!syncFn) {
    syncCallbackByScrollElement.delete(scrollEl);
    return () => {};
  }
  syncCallbackByScrollElement.set(scrollEl, syncFn);
  return () => {
    if (syncCallbackByScrollElement.get(scrollEl) === syncFn) {
      syncCallbackByScrollElement.delete(scrollEl);
    }
  };
}

/** 在写入滚动位置之前同步调用已注册的留白更新回调（防重入递归）。 */
export function syncDockReserveForScrollElement(scrollEl: object | null | undefined): void {
  if (!scrollEl || typeof scrollEl !== "object") return;
  if (syncingScrollElements.has(scrollEl)) return;
  const syncFn = syncCallbackByScrollElement.get(scrollEl);
  if (!syncFn) return;
  syncingScrollElements.add(scrollEl);
  try {
    syncFn();
  } finally {
    syncingScrollElements.delete(scrollEl);
  }
}

/** 注册滚动容器在留白或裁切线变化后的同帧对齐回调（同步虚拟器 scrollOffset、取消平滑上移并刷新高度基线）。 */
export function registerTranscriptDockReconciler(
  scrollEl: object | null | undefined,
  reconciler: ((info: { readonly cutChanged: boolean; readonly reserveChanged: boolean }) => void) | null,
): () => void {
  if (!scrollEl || typeof scrollEl !== "object") return () => {};
  if (!reconciler) {
    reconcilerByScrollElement.delete(scrollEl);
    return () => {};
  }
  reconcilerByScrollElement.set(scrollEl, reconciler);
  return () => {
    if (reconcilerByScrollElement.get(scrollEl) === reconciler) {
      reconcilerByScrollElement.delete(scrollEl);
    }
  };
}

/** 触发已注册的同帧对齐回调；若容器未注册返回 false（由调用方回退至 writeTranscriptScrollTop）。 */
export function reconcileTranscriptDockChange(
  scrollEl: object | null | undefined,
  info: { readonly cutChanged: boolean; readonly reserveChanged: boolean },
): boolean {
  if (!scrollEl || typeof scrollEl !== "object") return false;
  const fn = reconcilerByScrollElement.get(scrollEl);
  if (!fn) return false;
  fn(info);
  return true;
}
