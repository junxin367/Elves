// 阶段 3.7（空载热点 #2）：@pierre/diffs Virtualizer 隐藏态防销毁与防强排守卫。
// 当 Diff 标签切入后台保活（display:none）或面板收起（<aside hidden>）时，scroller.clientHeight 会瞬变为 0 且不再相交；
// 若放任 Virtualizer 的 ResizeObserver / IntersectionObserver / rAF 渲染回调执行，会触发 setVisibility(false) 销毁 Shadow DOM，
// 待面板展开或切回标签时于 220ms 推栏中间帧重建全量 Shadow DOM 并强排 3,000+ 节点（fn=Je 20.7ms）。
// 本守卫在 Virtualizer.setup() 之前包装实例回调，隐藏态直接短路，恢复可见后无缝复用原 Shadow DOM 与尺寸缓存。

export interface HiddenGuardedScrollerLike {
  readonly isConnected?: boolean;
  readonly clientHeight: number;
  readonly closest?: (selector: string) => Element | null;
}

export interface GuardablePierreVirtualizer {
  handleContainerResize?: (...args: unknown[]) => unknown;
  handleIntersectionChange?: (...args: unknown[]) => unknown;
  computeRenderRangeAndEmit?: (...args: unknown[]) => unknown;
}

export function isPierreScrollerHidden(scroller: HiddenGuardedScrollerLike | null | undefined): boolean {
  if (!scroller) return true;
  if (scroller.isConnected === false) return true;
  if (scroller.clientHeight <= 0) return true;
  return Boolean(scroller.closest?.("[hidden]"));
}

export function guardPierreVirtualizerWhileHidden<T extends object>(virtualizer: T, getScroller: () => HiddenGuardedScrollerLike | null | undefined): T {
  const target = virtualizer as unknown as GuardablePierreVirtualizer;
  const wrapIfFunction = (key: keyof GuardablePierreVirtualizer) => {
    const orig = target[key];
    if (typeof orig !== "function") return;
    target[key] = (...args: unknown[]) => {
      if (isPierreScrollerHidden(getScroller())) return undefined;
      return orig.apply(virtualizer, args);
    };
  };
  wrapIfFunction("handleContainerResize");
  wrapIfFunction("handleIntersectionChange");
  wrapIfFunction("computeRenderRangeAndEmit");
  return virtualizer;
}
