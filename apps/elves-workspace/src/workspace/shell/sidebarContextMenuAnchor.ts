import type { ContextMenuPoint } from "@elves/ui";
import { type RefObject, useCallback, useEffect, useLayoutEffect } from "react";

/*
 * 侧栏会话 / 项目右键菜单行内相对偏移锚点与刷新/滚动跟随控制器：
 * 对齐产品规范 docs/product-standards/core/product-behavior.md#已有特殊定位规则
 * 与 6072e9be6 旧基线（features/sidebar/list.js:499-534 captureSidebarPopup/restoreSidebarPopup & ui/popup.js:730-753）：
 * 1. 打开右键/长按/「…」菜单时保存相对于目标行的行内偏移，而非仅冻结打开瞬间的绝对屏幕坐标；
 * 2. 侧栏刷新重排或滚动期间，保留同一弹层节点并按目标新行位置实时重算锚点坐标；
 * 3. 目标行被删除、筛选隐藏、折叠移除或滚出 .sidebar-content 可视边界时自动关闭菜单，绝不错绑到其他会话或滞留旧坐标。
 */

export interface SidebarMenuAnchorDescriptor {
  readonly kind: "thread" | "project";
  readonly targetId: string;
  readonly rowKey?: string | null;
}

export interface SidebarMenuRectLike {
  readonly left: number;
  readonly top: number;
  readonly right: number;
  readonly bottom: number;
  readonly width: number;
  readonly height: number;
}

export interface SidebarMenuRowAnchorSnapshot {
  readonly kind: "thread" | "project";
  readonly targetId: string;
  readonly rowKey: string | null;
  readonly hadInitialDom: boolean;
  readonly initialPoint: ContextMenuPoint;
  readonly hasRowOffset: boolean;
  readonly offsetX: number;
  readonly offsetY: number;
  readonly offsetFromRight: number;
  readonly alignRightEdge: boolean;
}

export type SidebarMenuAnchorEvaluation =
  { readonly action: "keep" } | { readonly action: "close" } | { readonly action: "move"; readonly point: ContextMenuPoint };

function normalizeToOptionRow(node: HTMLElement): HTMLElement {
  return (node.closest('[role="option"]') as HTMLElement | null) ?? node;
}

function isElementHiddenOrInert(node: HTMLElement | null): boolean {
  if (!node || !node.isConnected) return true;
  return Boolean(node.closest("[hidden], [inert]"));
}

/**
 * 在侧栏内容根节点内定位菜单所属行元素：
 * - 优先按精确 `data-sidebar-row-key` 匹配同一分区行（遍历属性比较，免疫特殊字符选择器转义问题）；
 * - 若列表刷新后会话跨分组迁移（如优先事项下沉或日期跨天），回退按同 `kind` + `targetId` 匹配当前可见行。
 */
export function findSidebarMenuAnchorRow(root: ParentNode | null | undefined, descriptor: SidebarMenuAnchorDescriptor): HTMLElement | null {
  if (!root) return null;
  if (descriptor.rowKey) {
    const keyedNodes = root.querySelectorAll<HTMLElement>("[data-sidebar-row-key]");
    for (const node of Array.from(keyedNodes)) {
      if (node.getAttribute("data-sidebar-row-key") === descriptor.rowKey) {
        return normalizeToOptionRow(node);
      }
    }
  }
  if (descriptor.kind === "thread") {
    const threadNodes = root.querySelectorAll<HTMLElement>('[data-row-kind="thread"][data-thread-id]');
    for (const node of Array.from(threadNodes)) {
      if (node.getAttribute("data-thread-id") === descriptor.targetId) {
        return normalizeToOptionRow(node);
      }
    }
  } else {
    const projectNodes = root.querySelectorAll<HTMLElement>('[data-row-kind="project"][data-project-id]');
    for (const node of Array.from(projectNodes)) {
      if (node.getAttribute("data-project-id") === descriptor.targetId) {
        return normalizeToOptionRow(node);
      }
    }
  }
  return null;
}

/**
 * 在打开侧栏行上下文菜单时采集行内相对偏移快照。
 */
export function captureSidebarMenuRowAnchor(params: {
  readonly root: ParentNode | null | undefined;
  readonly descriptor: SidebarMenuAnchorDescriptor;
  readonly point: ContextMenuPoint;
  readonly alignRightEdge?: boolean;
}): SidebarMenuRowAnchorSnapshot {
  const { root, descriptor, point, alignRightEdge = false } = params;
  const rowEl = findSidebarMenuAnchorRow(root, descriptor);
  if (!rowEl || isElementHiddenOrInert(rowEl)) {
    return {
      kind: descriptor.kind,
      targetId: descriptor.targetId,
      rowKey: descriptor.rowKey ?? null,
      hadInitialDom: false,
      initialPoint: point,
      hasRowOffset: false,
      offsetX: 0,
      offsetY: 0,
      offsetFromRight: 0,
      alignRightEdge,
    };
  }
  const rect = rowEl.getBoundingClientRect();
  const hasLayout = rect.width > 0 || rect.height > 0;
  return {
    kind: descriptor.kind,
    targetId: descriptor.targetId,
    rowKey: descriptor.rowKey ?? null,
    hadInitialDom: true,
    initialPoint: point,
    hasRowOffset: hasLayout,
    offsetX: hasLayout ? point.x - rect.left : 0,
    offsetY: hasLayout ? point.y - rect.top : 0,
    offsetFromRight: hasLayout ? point.x - rect.right : 0,
    alignRightEdge,
  };
}

/**
 * 纯几何评估：根据最新目标行矩形与 `.sidebar-content` 滚动视口边界决定保持、跟随平移或自动关闭菜单。
 */
export function evaluateSidebarMenuRowAnchor(params: {
  readonly snapshot: SidebarMenuRowAnchorSnapshot;
  readonly rowRect: SidebarMenuRectLike | null;
  readonly rowHidden?: boolean;
  readonly scrollerRect?: SidebarMenuRectLike | null;
  readonly currentPoint: ContextMenuPoint;
}): SidebarMenuAnchorEvaluation {
  const { snapshot, rowRect, rowHidden = false, scrollerRect = null, currentPoint } = params;
  if (!rowRect) {
    return snapshot.hadInitialDom ? { action: "close" } : { action: "keep" };
  }
  if (rowHidden) {
    return { action: "close" };
  }
  if (!snapshot.hasRowOffset || (rowRect.width <= 0 && rowRect.height <= 0)) {
    return { action: "keep" };
  }
  if (scrollerRect && (scrollerRect.width > 0 || scrollerRect.height > 0)) {
    if (rowRect.bottom <= scrollerRect.top || rowRect.top >= scrollerRect.bottom || rowRect.right <= scrollerRect.left || rowRect.left >= scrollerRect.right) {
      return { action: "close" };
    }
  }
  const rawX = snapshot.alignRightEdge ? rowRect.right + snapshot.offsetFromRight : rowRect.left + snapshot.offsetX;
  const nextPoint: ContextMenuPoint = {
    x: Math.round(rawX),
    y: Math.round(rowRect.top + snapshot.offsetY),
  };
  if (Math.abs(nextPoint.x - currentPoint.x) < 1 && Math.abs(nextPoint.y - currentPoint.y) < 1) {
    return { action: "keep" };
  }
  return { action: "move", point: nextPoint };
}

export function useSidebarContextMenuAnchorSync(params: {
  readonly open: boolean;
  readonly sidebarVisible: boolean;
  readonly sidebarOpen: boolean;
  readonly drawerMode: boolean;
  readonly contentRef: RefObject<HTMLElement | null>;
  readonly snapshotRef: RefObject<SidebarMenuRowAnchorSnapshot | null>;
  readonly currentPoint: ContextMenuPoint | null;
  readonly syncKey: unknown;
  readonly onMovePoint: (nextPoint: ContextMenuPoint) => void;
  readonly onClose: () => void;
}): void {
  const { open, sidebarVisible, sidebarOpen, drawerMode, contentRef, snapshotRef, currentPoint, syncKey, onMovePoint, onClose } = params;

  const syncAnchor = useCallback(() => {
    if (!open || !currentPoint) return;
    if (!sidebarVisible || (drawerMode && !sidebarOpen)) {
      onClose();
      return;
    }
    const snapshot = snapshotRef.current;
    const content = contentRef.current;
    if (!snapshot || !content) return;
    const rowEl = findSidebarMenuAnchorRow(content, snapshot);
    const evaluation = evaluateSidebarMenuRowAnchor({
      snapshot,
      rowRect: rowEl ? rowEl.getBoundingClientRect() : null,
      rowHidden: rowEl ? isElementHiddenOrInert(rowEl) : false,
      scrollerRect: content.getBoundingClientRect(),
      currentPoint,
    });
    if (evaluation.action === "close") {
      onClose();
    } else if (evaluation.action === "move") {
      onMovePoint(evaluation.point);
    }
  }, [contentRef, currentPoint, drawerMode, onClose, onMovePoint, open, sidebarOpen, sidebarVisible, snapshotRef]);

  useLayoutEffect(() => {
    if (!open) return;
    void syncKey;
    syncAnchor();
  }, [open, syncAnchor, syncKey]);

  useEffect(() => {
    if (!open || typeof window === "undefined") return undefined;
    const content = contentRef.current;
    const vv = window.visualViewport;
    const handleSync = () => syncAnchor();
    content?.addEventListener("scroll", handleSync, { capture: true, passive: true });
    window.addEventListener("resize", handleSync);
    vv?.addEventListener("resize", handleSync);
    vv?.addEventListener("scroll", handleSync);
    const ro = typeof ResizeObserver === "function" && content ? new ResizeObserver(handleSync) : null;
    if (ro && content) ro.observe(content);
    return () => {
      content?.removeEventListener("scroll", handleSync, { capture: true });
      window.removeEventListener("resize", handleSync);
      vv?.removeEventListener("resize", handleSync);
      vv?.removeEventListener("scroll", handleSync);
      ro?.disconnect();
    };
  }, [contentRef, open, syncAnchor]);
}
