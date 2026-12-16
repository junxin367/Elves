import { type ReactNode, createContext, useContext, useEffect, useId, useMemo, useRef } from "react";

export type OverlayRegistrationKind = "menu" | "popover" | "dialog" | "tooltip" | "other";

export interface OverlayRegistrationMeta {
  kind?: OverlayRegistrationKind;
  containsNode?: (node: Node) => boolean;
}

export type OverlayDismissCallback = (reason?: string) => boolean | void;

export interface OverlayObserver {
  onOpen: (id: string, dismiss: OverlayDismissCallback, meta?: OverlayRegistrationMeta) => void;
  onClose: (id: string) => void;
}

export interface UseOverlayRegistrationOptions extends OverlayRegistrationMeta {
  /** 可选自定义浮层 ID；省略时基于 React useId 生成稳定 ID */
  id?: string;
}

interface ActiveOverlayRecord {
  dismiss: OverlayDismissCallback;
  meta?: OverlayRegistrationMeta;
}

const overlayObservers = new Set<OverlayObserver>();
const activeOverlays = new Map<string, ActiveOverlayRecord>();

/**
 * 注册零循环依赖的全局浮层观测器（例如工作区入口将其桥接到 Zustand overlayStore），
 * 统一同步 @elves/ui 全部弹窗、下拉菜单、日期选择与右键菜单的开闭栈，供 Esc / Android 返回键仲裁。
 */
export function registerOverlayObserver(observer: OverlayObserver): () => void {
  overlayObservers.add(observer);
  for (const [id, record] of activeOverlays.entries()) {
    try {
      observer.onOpen(id, record.dismiss, record.meta);
    } catch {
      // 单个观测器异常不得影响浮层渲染
    }
  }
  return () => {
    overlayObservers.delete(observer);
  };
}

function notifyOverlayOpen(id: string, dismiss: OverlayDismissCallback, meta?: OverlayRegistrationMeta): void {
  // 对齐 6072e9be6 ui/popup.js 全局互斥策略：
  // 打开新 menu/popover 时自动关闭已存在的其他 menu/popover，打开 dialog 时自动关闭全部浮层菜单，避免双菜单同屏悬空。
  const nextKind = meta?.kind;
  if (nextKind === "menu" || nextKind === "popover" || nextKind === "dialog") {
    for (const [otherId, record] of [...activeOverlays.entries()]) {
      if (otherId === id) continue;
      const otherKind = record.meta?.kind;
      if (otherKind === "menu" || otherKind === "popover") {
        try {
          record.dismiss("superseded");
        } catch {
          // 单个浮层关闭异常不得阻断新浮层打开
        }
      }
    }
  }
  activeOverlays.set(id, { dismiss, meta });
  for (const observer of [...overlayObservers]) {
    try {
      observer.onOpen(id, dismiss, meta);
    } catch {
      // 观测器异常不得阻断浮层交互
    }
  }
}

function notifyOverlayClose(id: string): void {
  if (!activeOverlays.delete(id)) return;
  for (const observer of [...overlayObservers]) {
    try {
      observer.onClose(id);
    } catch {
      // 观测器异常不得阻断浮层清理
    }
  }
}

/**
 * 在 @elves/ui 浮层组件打开时自动向全局观测器登记，并在关闭或卸载时注销。
 * 通过 ref 持有最新 dismiss/containsNode，避免重渲染反复注销重登导致栈顺序抖动。
 */
export function useOverlayRegistration(open: boolean, dismiss: OverlayDismissCallback, options?: UseOverlayRegistrationOptions): void {
  const generatedId = useId();
  const overlayId = options?.id || `elves-overlay-${generatedId}`;
  const kind = options?.kind;
  const dismissRef = useRef<OverlayDismissCallback>(dismiss);
  const containsNodeRef = useRef<OverlayRegistrationMeta["containsNode"]>(options?.containsNode);

  dismissRef.current = dismiss;
  containsNodeRef.current = options?.containsNode;

  useEffect(() => {
    if (!open) return;
    const stableDismiss: OverlayDismissCallback = reason => dismissRef.current(reason);
    const stableContainsNode = (node: Node) => Boolean(containsNodeRef.current?.(node));
    notifyOverlayOpen(overlayId, stableDismiss, {
      kind,
      containsNode: stableContainsNode,
    });
    return () => {
      notifyOverlayClose(overlayId);
    };
  }, [open, overlayId, kind]);
}

export interface OverlayLayerContextValue {
  /** 当前子树是否处于模态弹窗（Dialog）或手机独立整页（MobileScreen）内部 */
  inModal: boolean;
}

export interface OverlayZIndexClasses {
  inModal: boolean;
  /** 下拉菜单 / Select / Popover / ContextMenu / DateTimePicker 主浮层层级类名 */
  menu: string;
  /** 右键菜单二级子菜单层级类名 */
  submenu: string;
  /** DateTimePicker 等浮层内嵌二级 Select 层级类名 */
  nestedSelect: string;
  /** Tooltip 浮层层级类名 */
  tooltip: string;
}

const DEFAULT_LAYER_VALUE: OverlayLayerContextValue = Object.freeze({ inModal: false });

const OverlayLayerContext = createContext<OverlayLayerContextValue>(DEFAULT_LAYER_VALUE);

const PAGE_OVERLAY_Z_CLASSES: Readonly<OverlayZIndexClasses> = Object.freeze({
  inModal: false,
  menu: "z-[var(--z-menu,200)]",
  submenu: "z-[calc(var(--z-menu,200)+5)]",
  nestedSelect: "z-[calc(var(--z-menu,200)+10)]",
  tooltip: "z-[var(--z-tooltip,300)]",
});

// 位于 --z-modal 与 --z-toast 之间，fallback 基于 --z-modal 自动派生（+20/+25/+30/+40），
// 兼顾主工作区(500)与代理管理器(20000)等不同模态基线，防止弹窗 / 手机独立整页内部 Portal 浮层被父容器遮挡。
const MODAL_OVERLAY_Z_CLASSES: Readonly<OverlayZIndexClasses> = Object.freeze({
  inModal: true,
  menu: "z-[var(--z-modal-menu,calc(var(--z-modal,500)+20))]",
  submenu: "z-[calc(var(--z-modal-menu,calc(var(--z-modal,500)+20))+5)]",
  nestedSelect: "z-[calc(var(--z-modal-menu,calc(var(--z-modal,500)+20))+10)]",
  tooltip: "z-[var(--z-modal-tooltip,calc(var(--z-modal,500)+40))]",
});

export interface OverlayLayerProviderProps {
  /** 标记当前容器处于模态层内（默认 true）；若外层已处于模态层，传入 true 或省略均保持模态层 */
  inModal?: boolean;
  children?: ReactNode;
}

export function OverlayLayerProvider({ inModal = true, children }: OverlayLayerProviderProps) {
  const parent = useContext(OverlayLayerContext);
  const resolvedInModal = inModal ? true : parent.inModal && inModal;
  const value = useMemo<OverlayLayerContextValue>(() => ({ inModal: resolvedInModal }), [resolvedInModal]);
  return <OverlayLayerContext.Provider value={value}>{children}</OverlayLayerContext.Provider>;
}

export function useOverlayLayer(): OverlayLayerContextValue {
  return useContext(OverlayLayerContext);
}

/**
 * 按当前是否处于 Dialog / MobileScreen 内部返回对应 Portal z-index 类名，
 * 保证模态内嵌 Select / Popover / Tooltip / DateTimePicker / ContextMenu 始终浮于模态层之上且低于 Toast(600)。
 */
export function useOverlayZIndex(): OverlayZIndexClasses {
  const { inModal } = useContext(OverlayLayerContext);
  return inModal ? MODAL_OVERLAY_Z_CLASSES : PAGE_OVERLAY_Z_CLASSES;
}
