// 同文档多会话面板注册中心（ConversationPane Registry）：
// 管理主会话面板实例与右侧标签栏中的侧边会话/只读子智能体面板实例，以及焦点追踪、live-store 保护集、
// 跨面板浮层互斥与按 threadId 的统一事件/回执订阅分发。位于 core/ 层，不依赖 features/，避免循环依赖。

import { recordDiagnostic } from "../diagnostics.js";

const sidePanes = new Set();
let mainPane = null;
let focusedPane = null;
const MAX_DISPATCH_ERRORS = 50;
const dispatchErrors = [];

export function getPaneDispatchErrors() {
  return [...dispatchErrors];
}

export function clearPaneDispatchErrors() {
  dispatchErrors.length = 0;
}

export function reportPaneHandlerError(eventName, pane, error, extra = {}) {
  const entry = {
    atMs: Date.now(),
    event: typeof eventName === "string" && eventName ? eventName : "pane.dispatch",
    paneId: typeof pane?.id === "string" ? pane.id : "",
    paneMode: typeof pane?.mode === "string" ? pane.mode : "",
    threadId: typeof pane?.threadId === "string" ? pane.threadId : "",
    errorType: error?.name || "Error",
    message: String(error?.message || error || "unknown").slice(0, 200),
    ...extra
  };
  dispatchErrors.push(entry);
  if (dispatchErrors.length > MAX_DISPATCH_ERRORS) {
    dispatchErrors.splice(0, dispatchErrors.length - MAX_DISPATCH_ERRORS);
  }
  if (typeof recordDiagnostic === "function") {
    recordDiagnostic("pane.handler.error", {
      ...(entry.threadId ? { threadId: entry.threadId } : {}),
      errorType: entry.errorType,
      reason: "native-failed"
    });
  }
  return entry;
}

function invokePaneSafely(pane, eventName, handler) {
  try {
    handler(pane);
    return null;
  } catch (error) {
    reportPaneHandlerError(eventName, pane, error);
    return error;
  }
}

export function registerMainConversationPane(pane) {
  if (!pane || typeof pane !== "object") return;
  mainPane = pane;
}

export function unregisterMainConversationPane(pane) {
  if (!pane) return;
  if (mainPane === pane) mainPane = null;
  if (focusedPane === pane) focusedPane = null;
}

export function getMainConversationPane() {
  if (mainPane?.disposed) mainPane = null;
  return mainPane;
}

export function getMainPaneRef(key) {
  return typeof key === "string" && key ? getMainConversationPane()?.refs?.[key] || null : null;
}

function getAllConversationPanes() {
  const list = [];
  const activeMain = getMainConversationPane();
  if (activeMain) list.push(activeMain);
  for (const pane of sidePanes) {
    if (!pane.disposed) list.push(pane);
  }
  return list;
}

export function registerConversationPane(pane) {
  if (!pane || typeof pane !== "object") return;
  sidePanes.add(pane);
}

export function unregisterConversationPane(pane) {
  if (!pane) return;
  sidePanes.delete(pane);
  if (focusedPane === pane) focusedPane = null;
}

export function getSideConversationPanes() {
  return [...sidePanes];
}

export function getConversationPanesForThread(threadId, { includeMain = false } = {}) {
  if (typeof threadId !== "string" || !threadId) return [];
  const matched = [];
  if (includeMain) {
    const activeMain = getMainConversationPane();
    if (activeMain && activeMain.threadId === threadId) matched.push(activeMain);
  }
  for (const pane of sidePanes) {
    if (pane.threadId === threadId && !pane.disposed) matched.push(pane);
  }
  return matched;
}

export function getSubscribedConversationPanes(threadId = null, { includeMain = true } = {}) {
  if (threadId == null) {
    return includeMain ? getAllConversationPanes() : [...sidePanes].filter(pane => !pane.disposed);
  }
  if (typeof threadId !== "string" || !threadId) return [];
  return getConversationPanesForThread(threadId, { includeMain });
}

export function dispatchToSubscribedPanes(threadId, handler, {
  includeMain = true,
  eventName = "pane.dispatch",
  dispatched = null
} = {}) {
  const deliveredPanes = [];
  const errors = [];
  let mainDelivered = false;
  if (typeof handler !== "function") return { deliveredPanes, mainDelivered, errors };
  const activeMain = includeMain ? getMainConversationPane() : null;
  const targets = getSubscribedConversationPanes(threadId, { includeMain });
  const seen = dispatched instanceof Set ? dispatched : new Set();
  for (const pane of targets) {
    if (!pane || pane.disposed || seen.has(pane)) continue;
    seen.add(pane);
    deliveredPanes.push(pane);
    if (pane === activeMain) mainDelivered = true;
    const error = invokePaneSafely(pane, eventName, handler);
    if (error) errors.push({ paneId: pane.id || "", error });
  }
  return { deliveredPanes, mainDelivered, errors };
}

export function isProtectedLiveThread(threadId) {
  if (typeof threadId !== "string" || !threadId) return false;
  const activeMain = getMainConversationPane();
  if (activeMain && activeMain.threadId === threadId) return true;
  for (const pane of sidePanes) {
    if (!pane.disposed && pane.threadId === threadId) return true;
  }
  return false;
}

export function getProtectedLiveThreadIds(mainThreadId = null) {
  const ids = new Set();
  if (typeof mainThreadId === "string" && mainThreadId) ids.add(mainThreadId);
  const activeMain = getMainConversationPane();
  if (activeMain && typeof activeMain.threadId === "string" && activeMain.threadId) ids.add(activeMain.threadId);
  for (const pane of sidePanes) {
    if (!pane.disposed && typeof pane.threadId === "string" && pane.threadId) ids.add(pane.threadId);
  }
  return ids;
}

export function setFocusedConversationPane(pane) {
  focusedPane = pane && !pane.disposed ? pane : null;
}

export function getFocusedConversationPane() {
  if (focusedPane?.disposed) focusedPane = null;
  return focusedPane;
}

export function conversationPaneFromNode(node) {
  if (!node || !sidePanes.size) return null;
  const target = node.nodeType === 1 ? node : node.parentElement;
  if (!target) return null;
  for (const pane of sidePanes) {
    if (!pane.disposed && pane.root?.contains?.(target)) return pane;
  }
  return null;
}

export function closeAllSidePaneMenus(options = {}) {
  const exceptPane = options?.exceptPane || null;
  for (const pane of sidePanes) {
    if (!pane.disposed && pane !== exceptPane) invokePaneSafely(pane, "menus.close", p => p.closeMenus?.(options));
  }
}

export function refitAllSidePaneMenus() {
  for (const pane of sidePanes) {
    if (!pane.disposed) invokePaneSafely(pane, "menus.refit", p => p.refitMenus?.());
  }
}

export function notifySidePanesMarkdownRefresh() {
  for (const pane of sidePanes) {
    if (!pane.disposed) invokePaneSafely(pane, "markdown.refresh", p => p.handleMarkdownRefresh?.());
  }
}

export function notifySidePanesModelsUpdated() {
  for (const pane of sidePanes) {
    if (!pane.disposed) invokePaneSafely(pane, "models.updated", p => p.handleModelsUpdated?.());
  }
}

export function notifySidePanesSkillsUpdated(scope = "") {
  for (const pane of sidePanes) {
    if (!pane.disposed) invokePaneSafely(pane, "skills.updated", p => p.handleSkillsUpdated?.(scope));
  }
}

export function notifySidePanesReceiptChanged(threadId = null) {
  for (const pane of sidePanes) {
    if (pane.disposed) continue;
    if (!threadId || pane.threadId === threadId) invokePaneSafely(pane, "receipt.changed", p => p.handleReceiptChanged?.());
  }
}

export function notifySidePanesApprovalChanged(threadId = null) {
  for (const pane of sidePanes) {
    if (pane.disposed) continue;
    if (!threadId || pane.threadId === threadId) invokePaneSafely(pane, "approval.changed", p => p.handleApprovalChanged?.());
  }
}

export function notifySidePanesCompactionChanged(threadId = null) {
  for (const pane of sidePanes) {
    if (pane.disposed) continue;
    if (!threadId || pane.threadId === threadId) invokePaneSafely(pane, "compaction.changed", p => p.handleCompactionChanged?.());
  }
}

export function notifySidePanesThemeOrLayoutChanged() {
  for (const pane of sidePanes) {
    if (!pane.disposed) invokePaneSafely(pane, "layout.changed", p => p.handleLayoutChanged?.());
  }
}

export function syncAllSidePanePresences(leaving = false) {
  for (const pane of sidePanes) {
    if (!pane.disposed) invokePaneSafely(pane, "presence.sync", p => p.syncPresence?.(leaving));
  }
}

export function notifySidePanesConnectionChanged(available) {
  for (const pane of sidePanes) {
    if (!pane.disposed) invokePaneSafely(pane, "connection.changed", p => p.handleConnectionChange?.(available));
  }
}

export function notifySidePanesVisibilityChanged(pageVisible) {
  for (const pane of sidePanes) {
    if (!pane.disposed) invokePaneSafely(pane, "visibility.changed", p => p.handlePageVisibilityChange?.(pageVisible));
  }
}
