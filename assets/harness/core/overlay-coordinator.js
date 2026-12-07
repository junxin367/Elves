// 极简文档级浮层与事件所有权协调器（core 层，不依赖 features/）：
// 1. 统一基于 event.composedPath() 与 Portal 归属判定外部点击、失焦与焦点所属面板；
// 2. 面板普通 closeMenus() 不得越权关闭由宿主管理的 activePopup / activeDateTimePicker / modal dialog，
//    面板仅在隐藏、销毁或切入只读终态时经 closeOverlaysForOwner(ownerPaneId) 按归属精准清理；
// 3. 统一 Esc 消费优先级与右侧容器常量，避免多处硬编码选择器与 stopPropagation 治标。

import { activeDateTimePicker, closeDateTimePicker, isDateTimeOwnedPopup } from "../ui/datetime.js";
import { activePopup, cancelPendingPopup, closePopup, hasPendingPopup, pendingPopup } from "../ui/popup.js";
import { conversationPaneFromNode, getAllRegisteredConversationPanes } from "./pane-registry.js";

export const WORKSPACE_READER_SELECTOR = ".workspace-reader";

const overlays = new Map();

export function eventPathNodes(event) {
  if (typeof event?.composedPath === "function") {
    const path = event.composedPath();
    if (Array.isArray(path) && path.length) return path;
  }
  return event?.target ? [event.target] : [];
}

function isDomNode(node) {
  if (!node || typeof node !== "object") return false;
  return typeof Node === "function" ? node instanceof Node : true;
}

export function pathContainsNode(path, container) {
  if (!container || !Array.isArray(path)) return false;
  for (const node of path) {
    if (node === container) return true;
    // composedPath() 末尾包含非 Node 的 window 对象，调用原生 Node.prototype.contains 前必须校验。
    if (isDomNode(node) && typeof container.contains === "function" && container.contains(node)) return true;
  }
  return false;
}

export function pathMatchesSelector(path, selector, fallbackTarget = null) {
  if (!selector) return false;
  if (Array.isArray(path)) {
    for (const node of path) {
      if (node && typeof node.matches === "function" && node.matches(selector)) return true;
      if (node && typeof node.closest === "function" && node.closest(selector)) return true;
    }
  }
  return !!fallbackTarget?.closest?.(selector);
}

export function resolveOverlayOwnerPaneId(triggerNode) {
  if (!triggerNode || typeof conversationPaneFromNode !== "function") return null;
  return conversationPaneFromNode(triggerNode)?.id || null;
}

export function resolvePaneFromEvent(event) {
  if (typeof conversationPaneFromNode !== "function") return null;
  const path = eventPathNodes(event);
  for (const node of path) {
    const found = conversationPaneFromNode(node);
    if (found) return found;
  }
  // 挂载在 document.body 的通用弹层 / 日期选择器通过 trigger 反查归属面板，点击弹层内视为面板内部交互。
  if (activePopup && pathContainsNode(path, activePopup.node)) {
    const owner = conversationPaneFromNode(activePopup.trigger);
    if (owner) return owner;
  }
  if (activeDateTimePicker && pathContainsNode(path, activeDateTimePicker.node)) {
    const owner = conversationPaneFromNode(activeDateTimePicker.trigger);
    if (owner) return owner;
  }
  // 统一反查所有挂载在 document.body 的注册浮层（如引用预览 Popover），防止点击弹窗内部时抹除双面板焦点归属。
  for (const overlay of overlays.values()) {
    if (typeof overlay.isOpen === "function" && !overlay.isOpen()) continue;
    if (typeof overlay.containsPath !== "function" || !overlay.containsPath(path, event?.target)) continue;
    const ownerId = overlayOwnerId(overlay);
    if (!ownerId) continue;
    const matched = getAllRegisteredConversationPanes?.().find(p => p && p.id === ownerId);
    if (matched) return matched;
  }
  return null;
}

export function registerOverlay(descriptor) {
  if (!descriptor || typeof descriptor.id !== "string" || !descriptor.id) return () => {};
  overlays.set(descriptor.id, descriptor);
  return () => {
    if (overlays.get(descriptor.id) === descriptor) overlays.delete(descriptor.id);
  };
}

export function unregisterOverlay(id) {
  overlays.delete(id);
}

function overlayOwnerId(overlay) {
  return typeof overlay.getOwnerPaneId === "function"
    ? overlay.getOwnerPaneId()
    : (overlay.ownerPaneId ?? null);
}

export function dismissOverlaysOutside(event, { kinds = null, exceptIds = null } = {}) {
  const path = eventPathNodes(event);
  const kindSet = Array.isArray(kinds) ? new Set(kinds) : null;
  // 先基于事件发生瞬间的完整状态快照待关闭列表，再依次执行 close，
  // 防止先关闭 activePopup 后导致 global-datetime 误判 isDateTimeOwnedPopup(activePopup) 而联动误关。
  const toClose = [];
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
  activeElement = () => (typeof document !== "undefined" ? document.activeElement : null)
} = {}) {
  const kindSet = Array.isArray(kinds) ? new Set(kinds) : null;
  const focused = hasDocumentFocus();
  const activeEl = focused ? activeElement() : null;
  for (const overlay of [...overlays.values()]) {
    if (kindSet && !kindSet.has(overlay.kind)) continue;
    if (typeof overlay.isOpen === "function" && !overlay.isOpen()) continue;
    if (typeof overlay.isFocused !== "function") continue;
    if (focused && overlay.isFocused(activeEl)) continue;
    overlay.close?.("blur");
  }
}

export function closeOverlaysForOwner(ownerPaneId, reason = "owner-hidden", { kinds = null, exceptIds = null } = {}) {
  if (!ownerPaneId) return;
  const kindSet = Array.isArray(kinds) ? new Set(kinds) : null;
  for (const overlay of [...overlays.values()]) {
    if (kindSet && !kindSet.has(overlay.kind)) continue;
    if (exceptIds?.has?.(overlay.id)) continue;
    if (typeof overlay.isOpen === "function" && !overlay.isOpen()) continue;
    if (overlayOwnerId(overlay) !== ownerPaneId) continue;
    overlay.close?.(reason);
  }
}

export function handleOverlayEscape(event, {
  ownerPaneId = undefined,
  preferredOwnerPaneId = null,
  kinds = null,
  capture = false
} = {}) {
  const kindSet = Array.isArray(kinds) ? new Set(kinds) : null;
  const open = [...overlays.values()]
    .filter(overlay => {
      if (kindSet && !kindSet.has(overlay.kind)) return false;
      if (typeof overlay.isOpen === "function" && !overlay.isOpen()) return false;
      if (ownerPaneId !== undefined && overlayOwnerId(overlay) !== ownerPaneId) return false;
      return true;
    })
    .sort((a, b) => {
      const priorityDiff = (a.escPriority ?? 100) - (b.escPriority ?? 100);
      if (priorityDiff !== 0) return priorityDiff;
      if (preferredOwnerPaneId) {
        const aOwned = overlayOwnerId(a) === preferredOwnerPaneId ? 0 : 1;
        const bOwned = overlayOwnerId(b) === preferredOwnerPaneId ? 0 : 1;
        if (aOwned !== bOwned) return aOwned - bOwned;
      }
      return 0;
    });
  for (const overlay of open) {
    if (overlay.close?.("escape", event, { capture }) === true) return true;
  }
  return false;
}

export function getOpenOverlaySnapshot() {
  const list = [];
  for (const overlay of overlays.values()) {
    if (typeof overlay.isOpen === "function" && !overlay.isOpen()) continue;
    list.push({
      id: overlay.id,
      kind: overlay.kind || "",
      ownerPaneId: overlayOwnerId(overlay),
      escPriority: overlay.escPriority ?? 100
    });
  }
  return list;
}

// 注册内建的 document.body 级全局弹层与日期选择器，归属按触发器动态推导，杜绝面板普通 closeMenus 误杀；
// 同时纳入 pendingPopup（<=180ms 能力探测等待窗），使 Esc 与外部点击由本协调器单一仲裁。
registerOverlay({
  id: "global-popup",
  kind: "popup",
  escPriority: 20,
  getOwnerPaneId: () => resolveOverlayOwnerPaneId(activePopup?.trigger || pendingPopup?.trigger),
  isOpen: () => !!activePopup || hasPendingPopup(),
  containsPath: path => (!!activePopup
    && (pathContainsNode(path, activePopup.node) || pathContainsNode(path, activePopup.trigger)))
    || (hasPendingPopup() && pathContainsNode(path, pendingPopup?.trigger)),
  close: (reason, event, options = {}) => {
    if (activePopup) {
      if (reason === "escape") {
        // 展开二级子菜单且按键落在当前弹层内时放行给 ui/popup.js 仅关闭子菜单，保留父菜单。
        if (activePopup.submenu && activePopup.node?.contains?.(event?.target)) return false;
        event?.preventDefault?.();
        if (options?.capture) event?.stopImmediatePropagation?.();
        else event?.stopPropagation?.();
        closePopup(true);
        return true;
      }
      closePopup(false);
      return true;
    }
    if (hasPendingPopup()) {
      const trigger = pendingPopup?.trigger;
      if (reason === "escape") {
        const openDialog = typeof document !== "undefined" && typeof document.querySelector === "function"
          ? document.querySelector("dialog[open]") : null;
        const occludedByExternalDialog = !!openDialog && !trigger?.closest?.("dialog[open]");
        cancelPendingPopup();
        // 等待窗内按 Esc 只取消待展开菜单并消费本次事件，避免穿透收起右侧面板或退出关联会话；
        // 若已被外部模态框遮挡则放行给模态框自身。
        if (!occludedByExternalDialog) {
          event?.preventDefault?.();
          if (options?.capture) event?.stopImmediatePropagation?.();
          else event?.stopPropagation?.();
          return true;
        }
        return false;
      }
      cancelPendingPopup();
      return true;
    }
    return false;
  }
});

registerOverlay({
  id: "global-datetime",
  kind: "datetime",
  escPriority: 30,
  getOwnerPaneId: () => resolveOverlayOwnerPaneId(activeDateTimePicker?.trigger),
  isOpen: () => !!activeDateTimePicker,
  containsPath: path => pathContainsNode(path, activeDateTimePicker?.node)
    || pathContainsNode(path, activeDateTimePicker?.trigger)
    || (isDateTimeOwnedPopup(activePopup) && pathContainsNode(path, activePopup?.node)),
  close: (reason, event) => {
    if (!activeDateTimePicker) return false;
    if (reason === "escape") {
      event?.preventDefault?.();
      event?.stopPropagation?.();
      closeDateTimePicker({ restoreFocus: true, revert: true });
      return true;
    }
    closeDateTimePicker({ restoreFocus: false, revert: reason !== "owner-hidden" });
    return true;
  }
});
