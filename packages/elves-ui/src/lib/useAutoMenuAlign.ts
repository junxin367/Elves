import { type RefObject, useCallback, useLayoutEffect, useState } from "react";
import { type MenuHorizontalAlign, getVisualViewportHorizontalRect, menuHorizontalAlign } from "./position";

export type PositionerAlign = "start" | "center" | "end";
export type PositionerSide = "top" | "bottom" | "left" | "right" | "inline-start" | "inline-end";

export interface UseAutoMenuHorizontalAlignOptions {
  /** 菜单当前是否处于展开态；展开期间持续跟踪视口缩放/平移及布局变化 */
  readonly open: boolean;
  /** 调用方显式指定的对齐方式；有值时视为特殊定位例外，不被 65% / 35% 通用规则覆写 */
  readonly explicitAlign?: PositionerAlign;
  /** 触发入口元素引用（用于计算中心坐标） */
  readonly triggerRef: RefObject<HTMLElement | null>;
  /** 展开边：仅上下展开（top/bottom/未指定）参与水平 65%/35% 分界；左右展开时 align 表示垂直对齐，保持原值 */
  readonly side?: PositionerSide;
}

function isVerticalSide(side?: PositionerSide): boolean {
  return side === undefined || side === "top" || side === "bottom";
}

function computeAlignForNode(node: HTMLElement | null): MenuHorizontalAlign | null {
  if (!node || typeof window === "undefined" || typeof node.getBoundingClientRect !== "function") return null;
  const rect = node.getBoundingClientRect();
  if (rect.width === 0 && rect.height === 0 && rect.left === 0 && rect.right === 0) return null;
  return menuHorizontalAlign({ left: rect.left, right: rect.right }, getVisualViewportHorizontalRect());
}

/**
 * 通用菜单 65% / 35% 水平展开方向 Hook：
 * - 未传 explicitAlign 且为上下展开时，按可视区域（visualViewport）左 65% / 右 35% 决定 start / end；
 * - 提供 syncNow() 供打开瞬间同步计算，消除首帧跳变；
 * - 打开期间监听 window resize/scroll、visualViewport resize/scroll 与 ResizeObserver（侧栏/阅读器/窗口变化），动态重算最新方向。
 */
export function useAutoMenuHorizontalAlign({ open, explicitAlign, triggerRef, side }: UseAutoMenuHorizontalAlignOptions): {
  readonly align: PositionerAlign;
  readonly syncNow: (anchorOverride?: HTMLElement | null) => void;
} {
  const autoEnabled = explicitAlign === undefined && isVerticalSide(side);
  const [autoAlign, setAutoAlign] = useState<MenuHorizontalAlign>("start");

  const syncNow = useCallback(
    (anchorOverride?: HTMLElement | null) => {
      if (!autoEnabled) return;
      const next = computeAlignForNode(anchorOverride ?? triggerRef.current);
      if (next) {
        setAutoAlign(prev => (prev === next ? prev : next));
      }
    },
    [autoEnabled, triggerRef],
  );

  useLayoutEffect(() => {
    if (!open || !autoEnabled) return;
    syncNow();

    const handleRelayout = () => syncNow();
    window.addEventListener("resize", handleRelayout);
    window.addEventListener("scroll", handleRelayout, { capture: true, passive: true });
    const vv = window.visualViewport;
    vv?.addEventListener("resize", handleRelayout);
    vv?.addEventListener("scroll", handleRelayout);

    let ro: ResizeObserver | null = null;
    if (typeof ResizeObserver === "function") {
      ro = new ResizeObserver(handleRelayout);
      if (document.documentElement) ro.observe(document.documentElement);
      const triggerNode = triggerRef.current;
      if (triggerNode) {
        ro.observe(triggerNode);
        const workspace = triggerNode.closest?.(".workspace");
        if (workspace) ro.observe(workspace);
      }
    }

    return () => {
      window.removeEventListener("resize", handleRelayout);
      window.removeEventListener("scroll", handleRelayout, true);
      vv?.removeEventListener("resize", handleRelayout);
      vv?.removeEventListener("scroll", handleRelayout);
      ro?.disconnect();
    };
  }, [open, autoEnabled, syncNow, triggerRef]);

  return {
    align: explicitAlign ?? (autoEnabled ? autoAlign : "start"),
    syncNow,
  };
}
