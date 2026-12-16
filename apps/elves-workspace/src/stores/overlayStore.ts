import { create } from "zustand";
import {
  pathContainsNode,
  registerOverlay as registerProtocolOverlay,
  unregisterOverlay as unregisterProtocolOverlay,
} from "../protocol/core/overlay-coordinator";

export type ReactOverlayKind = "menu" | "popover" | "dialog" | "tooltip" | "other";

export interface ReactOverlayEntry {
  id: string;
  kind: ReactOverlayKind;
  close: (reason?: string) => void;
  ownerPaneId?: string | null;
  escPriority?: number;
  containsNode?: (node: Node) => boolean;
}

export type ExternalDismissHandler = (reason: string, sourceOverlayId?: string) => void;

export interface OverlayStoreState {
  /** 当前打开的 React / Base UI 浮层栈（末尾为栈顶，Esc 优先关闭栈顶） */
  stack: ReadonlyArray<ReactOverlayEntry>;
  /** 仅含 ID 的只读列表，便于诊断展示与选择器订阅 */
  openIds: ReadonlyArray<string>;
  openOverlay: (entry: ReactOverlayEntry) => void;
  closeOverlay: (id: string) => void;
  registerExternalDismiss: (handler: ExternalDismissHandler) => () => void;
  closeTopReactOverlay: (reason?: string) => boolean;
  closeAllReactOverlays: (reason?: string) => number;
  hasOpenOverlay: () => boolean;
  getTopOverlay: () => ReactOverlayEntry | null;
  containsEventPath: (path: ReadonlyArray<EventTarget> | null | undefined, target?: EventTarget | null) => boolean;
}

const externalDismissHandlers = new Set<ExternalDismissHandler>();

function notifyExternalDismiss(reason: string, sourceOverlayId?: string) {
  for (const handler of [...externalDismissHandlers]) {
    try {
      handler(reason, sourceOverlayId);
    } catch {
      // 外部回调失败不得阻断浮层栈状态收敛
    }
  }
}

function isDomNode(value: unknown): value is Node {
  if (!value || typeof value !== "object") return false;
  return typeof Node === "function" ? value instanceof Node : true;
}

/**
 * React Base UI 浮层与 Vanilla core/overlay-coordinator.js 的双向协同 Store：
 * 1. React 浮层打开时登记入栈并通知 Vanilla 侧关闭冲突旧弹层（registerExternalDismiss）；
 * 2. Vanilla 侧收到 Esc 或全局外部点击时调用 closeTopReactOverlay() 精准收起栈顶 React 浮层；
 * 3. containsEventPath() 供宿主判定点击是否命中 React Portal 内部，避免误关。
 */
export const useOverlayStore = create<OverlayStoreState>()((set, get) => ({
  stack: [],
  openIds: [],
  openOverlay: entry => {
    if (!entry.id) return;
    if (entry.kind !== "tooltip") {
      notifyExternalDismiss("react-overlay-open", entry.id);
    }
    registerProtocolOverlay({
      id: `react-overlay:${entry.id}`,
      kind: entry.kind,
      ownerPaneId: entry.ownerPaneId ?? null,
      escPriority: entry.escPriority ?? 100,
      isOpen: () => get().stack.some(item => item.id === entry.id),
      containsPath: (path: ReadonlyArray<EventTarget>, target?: EventTarget | null) => {
        if (typeof entry.containsNode !== "function") return false;
        if (Array.isArray(path) && path.some(item => isDomNode(item) && entry.containsNode!(item))) return true;
        return Boolean(target && isDomNode(target) && entry.containsNode(target));
      },
      close: (reason?: string) => {
        get().closeOverlay(entry.id);
        entry.close(reason);
      },
    });
    set(state => {
      const nextStack = [...state.stack.filter(item => item.id !== entry.id), entry];
      return {
        stack: nextStack,
        openIds: nextStack.map(item => item.id),
      };
    });
  },
  closeOverlay: id => {
    unregisterProtocolOverlay(`react-overlay:${id}`);
    set(state => {
      if (!state.stack.some(item => item.id === id)) return state;
      const nextStack = state.stack.filter(item => item.id !== id);
      return {
        stack: nextStack,
        openIds: nextStack.map(item => item.id),
      };
    });
  },
  registerExternalDismiss: handler => {
    if (typeof handler !== "function") return () => {};
    externalDismissHandlers.add(handler);
    return () => {
      externalDismissHandlers.delete(handler);
    };
  },
  closeTopReactOverlay: (reason = "escape") => {
    const currentStack = get().stack;
    const top = currentStack[currentStack.length - 1];
    if (!top) return false;
    unregisterProtocolOverlay(`react-overlay:${top.id}`);
    set(state => {
      const nextStack = state.stack.filter(item => item.id !== top.id);
      return {
        stack: nextStack,
        openIds: nextStack.map(item => item.id),
      };
    });
    top.close(reason);
    return true;
  },
  closeAllReactOverlays: (reason = "external") => {
    const entries = [...get().stack].reverse();
    if (entries.length === 0) return 0;
    for (const entry of entries) unregisterProtocolOverlay(`react-overlay:${entry.id}`);
    set({ stack: [], openIds: [] });
    for (const entry of entries) {
      try {
        entry.close(reason);
      } catch {
        // 单个浮层清理异常不影响其余浮层释放
      }
    }
    return entries.length;
  },
  hasOpenOverlay: () => get().stack.length > 0,
  getTopOverlay: () => {
    const currentStack = get().stack;
    return currentStack[currentStack.length - 1] ?? null;
  },
  containsEventPath: (path, target = null) => {
    const currentStack = get().stack;
    if (currentStack.length === 0) return false;
    const hasPath = Array.isArray(path) && path.length > 0;
    for (const entry of currentStack) {
      if (typeof entry.containsNode !== "function") continue;
      if (hasPath) {
        for (const item of path) {
          if (isDomNode(item) && entry.containsNode(item)) {
            return true;
          }
        }
      }
      if (target && isDomNode(target) && (entry.containsNode(target) || pathContainsNode(path, target))) {
        return true;
      }
    }
    return false;
  },
}));
