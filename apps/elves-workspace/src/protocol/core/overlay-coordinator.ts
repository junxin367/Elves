import { conversationPaneFromNode, getAllRegisteredConversationPanes } from "./pane-registry";

// 极简文档级浮层与事件所有权协调器（core 层，不依赖 features/）：
// 1. 统一基于 event.composedPath() 与 Portal 归属判定外部点击、失焦与焦点所属面板；
// 2. 面板普通 closeMenus() 不得越权关闭由宿主管理的 activePopup / activeDateTimePicker / modal dialog，
//    面板仅在隐藏、销毁或切入只读终态时经 closeOverlaysForOwner(ownerPaneId) 按归属精准清理；
// 3. 统一 Esc 消费优先级与右侧容器常量，避免多处硬编码选择器与 stopPropagation 治标。

export const WORKSPACE_READER_SELECTOR = ".workspace-reader";

const overlays = new Map<any, any>();

export function eventPathNodes(event?: any): any {
  if (typeof event?.composedPath === "function") {
    const path: any = event.composedPath();
    if (Array.isArray(path) && path.length) return path;
  }
  return event?.target ? [event.target] : [];
}

function isDomNode(node?: any): any {
  if (!node || typeof node !== "object") return false;
  return typeof Node === "function" ? node instanceof Node : true;
}

export function pathContainsNode(path?: any, container?: any): any {
  if (!container || !Array.isArray(path)) return false;
  for (const node of path) {
    if (node === container) return true;
    // composedPath() 末尾包含非 Node 的 window 对象，调用原生 Node.prototype.contains 前必须校验。
    if (isDomNode(node) && typeof container.contains === "function" && container.contains(node)) return true;
  }
  return false;
}

export function pathMatchesSelector(path?: any, selector?: any, fallbackTarget: any = null): any {
  if (!selector) return false;
  if (Array.isArray(path)) {
    for (const node of path) {
      if (node && typeof node.matches === "function" && node.matches(selector)) return true;
      if (node && typeof node.closest === "function" && node.closest(selector)) return true;
    }
  }
  return !!fallbackTarget?.closest?.(selector);
}

export function resolveOverlayOwnerPaneId(triggerNode?: any): any {
  if (!triggerNode) return null;
  return conversationPaneFromNode(triggerNode)?.id || null;
}

export function resolvePaneFromEvent(event?: any): any {
  const path: any = eventPathNodes(event);
  for (const node of path) {
    const found: any = conversationPaneFromNode(node);
    if (found) return found;
  }
  // 统一反查所有挂载在 document.body 的注册浮层（如引用预览 Popover），防止点击弹窗内部时抹除双面板焦点归属。
  for (const overlay of overlays.values()) {
    if (typeof overlay.isOpen === "function" && !overlay.isOpen()) continue;
    if (typeof overlay.containsPath !== "function" || !overlay.containsPath(path, event?.target)) continue;
    const ownerId: any = overlayOwnerId(overlay);
    if (!ownerId) continue;
    const matched: any = getAllRegisteredConversationPanes().find((p: any) => p && p.id === ownerId);
    if (matched) return matched;
  }
  return null;
}

export function registerOverlay(descriptor?: any): any {
  if (!descriptor || typeof descriptor.id !== "string" || !descriptor.id) return () => {};
  overlays.set(descriptor.id, descriptor);
  return () => {
    if (overlays.get(descriptor.id) === descriptor) overlays.delete(descriptor.id);
  };
}

export function unregisterOverlay(id?: any): any {
  overlays.delete(id);
}

function overlayOwnerId(overlay?: any): any {
  return typeof overlay.getOwnerPaneId === "function" ? overlay.getOwnerPaneId() : (overlay.ownerPaneId ?? null);
}

export function dismissOverlaysOutside(event?: any, { kinds = null, exceptIds = null }: any = {}): any {
  const path: any = eventPathNodes(event);
  const kindSet: any = Array.isArray(kinds) ? new Set<any>(kinds) : null;
  // 先基于事件发生瞬间的完整状态快照待关闭列表，再依次执行 close，
  // 防止先关闭 activePopup 后导致 global-datetime 误判 isDateTimeOwnedPopup(activePopup) 而联动误关。
  const toClose: any = [];
  for (const overlay of [...overlays.values()]) {
    if (kindSet && !kindSet.has(overlay.kind)) continue;
    if (exceptIds?.has?.(overlay.id)) continue;
    if (typeof overlay.isOpen === "function" && !overlay.isOpen()) continue;
    if (typeof overlay.containsPath === "function" && overlay.containsPath(path, event?.target)) continue;
    toClose.push(overlay);
  }
  for (const overlay of toClose) {
    overlay.close?.("outside", event);
  }
}

export function dismissUnfocusedOverlays({
  kinds = null,
  hasDocumentFocus = () => typeof document === "undefined" || typeof document.hasFocus !== "function" || document.hasFocus(),
  activeElement = () => (typeof document !== "undefined" ? document.activeElement : null),
}: any = {}): any {
  const kindSet: any = Array.isArray(kinds) ? new Set<any>(kinds) : null;
  const focused: any = hasDocumentFocus();
  const activeEl: any = focused ? activeElement() : null;
  for (const overlay of [...overlays.values()]) {
    if (kindSet && !kindSet.has(overlay.kind)) continue;
    if (typeof overlay.isOpen === "function" && !overlay.isOpen()) continue;
    if (typeof overlay.isFocused !== "function") continue;
    if (focused && overlay.isFocused(activeEl)) continue;
    overlay.close?.("blur");
  }
}

export function closeOverlaysForOwner(ownerPaneId?: any, reason: any = "owner-hidden", { kinds = null, exceptIds = null }: any = {}): any {
  if (!ownerPaneId) return;
  const kindSet: any = Array.isArray(kinds) ? new Set<any>(kinds) : null;
  for (const overlay of [...overlays.values()]) {
    if (kindSet && !kindSet.has(overlay.kind)) continue;
    if (exceptIds?.has?.(overlay.id)) continue;
    if (typeof overlay.isOpen === "function" && !overlay.isOpen()) continue;
    if (overlayOwnerId(overlay) !== ownerPaneId) continue;
    overlay.close?.(reason);
  }
}

export function handleOverlayEscape(event?: any, { ownerPaneId = undefined, preferredOwnerPaneId = null, kinds = null, capture = false }: any = {}): any {
  const kindSet: any = Array.isArray(kinds) ? new Set<any>(kinds) : null;
  const open: any = [...overlays.values()]
    .filter((overlay: any) => {
      if (kindSet && !kindSet.has(overlay.kind)) return false;
      if (typeof overlay.isOpen === "function" && !overlay.isOpen()) return false;
      if (ownerPaneId !== undefined && overlayOwnerId(overlay) !== ownerPaneId) return false;
      return true;
    })
    .sort((a?: any, b?: any) => {
      const priorityDiff = (a.escPriority ?? 100) - (b.escPriority ?? 100);
      if (priorityDiff !== 0) return priorityDiff;
      if (preferredOwnerPaneId) {
        const aOwned: any = overlayOwnerId(a) === preferredOwnerPaneId ? 0 : 1;
        const bOwned: any = overlayOwnerId(b) === preferredOwnerPaneId ? 0 : 1;
        if (aOwned !== bOwned) return aOwned - bOwned;
      }
      return 0;
    });
  for (const overlay of open) {
    if (overlay.close?.("escape", event, { capture }) === true) return true;
  }
  return false;
}

export function getOpenOverlaySnapshot(): any {
  const list: any = [];
  for (const overlay of overlays.values()) {
    if (typeof overlay.isOpen === "function" && !overlay.isOpen()) continue;
    list.push({
      id: overlay.id,
      kind: overlay.kind || "",
      ownerPaneId: overlayOwnerId(overlay),
      escPriority: overlay.escPriority ?? 100,
    });
  }
  return list;
}
