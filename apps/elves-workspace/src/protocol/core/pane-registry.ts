// 同文档多会话面板注册中心（ConversationPane Registry）：
// 管理主会话面板实例与右侧标签栏中的侧边会话/只读子智能体面板实例，以及焦点追踪、live-store 保护集、
// 跨面板浮层互斥与按 threadId 的统一事件/回执订阅分发。位于 core/ 层，不依赖 features/，避免循环依赖。

import { recordDiagnostic } from "../../../../../assets/harness/diagnostics.js";

const sidePanes = new Set<any>();
let mainPane: any = null;
let focusedPane: any = null;
// OPT-011：记录最近活跃的可写会话面板（点击右侧文件/变更页导致 focusedPane 置空时不丢失默认目标编辑框）。
let lastActiveWritablePane: any = null;
const MAX_DISPATCH_ERRORS = 50;
const dispatchErrors: any = [];

export function getPaneDispatchErrors(): any {
  return [...dispatchErrors];
}

export function clearPaneDispatchErrors(): any {
  dispatchErrors.length = 0;
}

export function reportPaneHandlerError(eventName?: any, pane?: any, error?: any, extra: any = {}): any {
  const entry: any = {
    atMs: Date.now(),
    event: typeof eventName === "string" && eventName ? eventName : "pane.dispatch",
    paneId: typeof pane?.id === "string" ? pane.id : "",
    paneMode: typeof pane?.mode === "string" ? pane.mode : "",
    threadId: typeof pane?.threadId === "string" ? pane.threadId : "",
    errorType: error?.name || "Error",
    message: String(error?.message || error || "unknown").slice(0, 200),
    ...extra,
  };
  dispatchErrors.push(entry);
  if (dispatchErrors.length > MAX_DISPATCH_ERRORS) {
    dispatchErrors.splice(0, dispatchErrors.length - MAX_DISPATCH_ERRORS);
  }
  recordDiagnostic("pane.handler.error", {
    ...(entry.threadId ? { threadId: entry.threadId } : {}),
    errorType: entry.errorType,
    reason: "native-failed",
  });
  return entry;
}

function invokePaneSafely(pane?: any, eventName?: any, handler?: any): any {
  try {
    handler(pane);
    return null;
  } catch (error: any) {
    reportPaneHandlerError(eventName, pane, error);
    return error;
  }
}

export function registerMainConversationPane(pane?: any): any {
  if (!pane || typeof pane !== "object") return;
  mainPane = pane;
}

export function unregisterMainConversationPane(pane?: any): any {
  if (!pane) return;
  if (mainPane === pane) mainPane = null;
  if (focusedPane === pane) focusedPane = null;
  if (lastActiveWritablePane === pane) lastActiveWritablePane = null;
}

export function getMainConversationPane(): any {
  if (mainPane?.disposed) mainPane = null;
  return mainPane;
}

// 通知已初始化且未处于新建页的主会话面板重绘正文；
// 供 pending 清零（receipt-registry.js）与退出排队编辑（queue/state.js）复用，
// 退出排队编辑场景通过 requireTurns 与 threadId 防止切会话 resetMessages 后 turns 为空或错线程误触发。
export function scheduleInitializedMainPaneMessages({ requireTurns = false, threadId = "" }: any = {}): any {
  const pane: any = getMainConversationPane();
  if (
    pane?.threadId &&
    pane.state?.historyInitialized &&
    !pane.state?.creating &&
    (!requireTurns || pane.state?.turns?.size > 0) &&
    (!threadId || pane.threadId === threadId)
  ) {
    pane.scheduleMessages?.();
    return true;
  }
  return false;
}

export function getMainPaneRef(key?: any): any {
  return typeof key === "string" && key ? getMainConversationPane()?.refs?.[key] || null : null;
}

export function getMainPaneAttachments(): any {
  return getMainConversationPane()?.attachments || null;
}

export function getMainPaneComposer(): any {
  return getMainConversationPane()?.composer || null;
}

function createReadOnlyEmptyMap(): any {
  const map = new Map<any, any>();
  map.set = () => map;
  map.delete = () => false;
  map.clear = () => {};
  return Object.freeze(map);
}

function createReadOnlyEmptySet(): any {
  const set = new Set<any>();
  set.add = () => set;
  set.delete = () => false;
  set.clear = () => {};
  return Object.freeze(set);
}

const EMPTY_READONLY_MAP: any = createReadOnlyEmptyMap();
const EMPTY_READONLY_SET: any = createReadOnlyEmptySet();
const EMPTY_READONLY_ARRAY: any = Object.freeze([]);

const mainComposerReadOnlyView: any = Object.freeze({
  get selectedSkills() {
    return getMainConversationPane()?.composer?.state?.selectedSkills || EMPTY_READONLY_ARRAY;
  },
  get selectedFileMentions() {
    return getMainConversationPane()?.composer?.state?.selectedFileMentions || EMPTY_READONLY_ARRAY;
  },
  get quotedReferences() {
    return getMainConversationPane()?.composer?.state?.quotedReferences || EMPTY_READONLY_ARRAY;
  },
  get selectedGoal() {
    return getMainConversationPane()?.composer?.state?.selectedGoal ?? null;
  },
  get selectedScheduledAt() {
    return getMainConversationPane()?.composer?.state?.selectedScheduledAt ?? null;
  },
  get selectedModel() {
    return getMainConversationPane()?.composer?.state?.selectedModel || "";
  },
  get selectedEffort() {
    return getMainConversationPane()?.composer?.state?.selectedEffort || "";
  },
  get modelChoiceVersion() {
    return getMainConversationPane()?.composer?.state?.modelChoiceVersion ?? 0;
  },
  get sending() {
    return getMainConversationPane()?.composer?.state?.sending === true;
  },
  get stopping() {
    return getMainConversationPane()?.composer?.state?.stopping === true;
  },
});

export function readMainComposerState(): any {
  return mainComposerReadOnlyView;
}

// 单源主会话状态只读访问视图：全部主会话数据唯一归主面板实例（mainPane.state）持有，
// 其余模块严禁维护平行全局或调用镜像 setter，统一通过 readMainSessionState() 只读访问。
const mainSessionReadOnlyView: any = Object.freeze({
  get selectedId() {
    return getMainConversationPane()?.state?.threadId || null;
  },
  get thread() {
    return getMainConversationPane()?.state?.thread ?? null;
  },
  get turns() {
    return getMainConversationPane()?.state?.turns || EMPTY_READONLY_MAP;
  },
  get creating() {
    return getMainConversationPane()?.state?.creating === true;
  },
  get selectionVersion() {
    return getMainConversationPane()?.state?.bindingEpoch ?? 0;
  },
  get selectionToken() {
    return getMainConversationPane()?.state?.bindingToken || "";
  },
  get olderCursor() {
    return getMainConversationPane()?.windowController?.olderCursor ?? null;
  },
  get historyInitialized() {
    return getMainConversationPane()?.state?.historyInitialized === true;
  },
  get historyError() {
    return getMainConversationPane()?.state?.historyError || "";
  },
  get historyLoading() {
    return getMainConversationPane()?.state?.historyLoading === true;
  },
  get historyLoadingOlder() {
    return getMainConversationPane()?.state?.historyLoadingOlder === true;
  },
  get historyLoadingTurnId() {
    return getMainConversationPane()?.state?.historyLoadingTurnId ?? null;
  },
  get historyLoadingVersion() {
    return getMainConversationPane()?.state?.historyLoadingVersion ?? -1;
  },
  get historyAutoFailed() {
    return getMainConversationPane()?.state?.historyAutoFailed === true;
  },
  get latestHistoryReadFailed() {
    return getMainConversationPane()?.state?.latestHistoryReadFailed === true;
  },
  get transcriptChecking() {
    return getMainConversationPane()?.state?.transcriptChecking === true;
  },
  get followMessages() {
    return getMainConversationPane()?.state?.followMessages !== false;
  },
  get historyScrollTop() {
    return getMainConversationPane()?.state?.historyScrollTop ?? 0;
  },
  get sessionPlan() {
    return getMainConversationPane()?.state?.sessionPlan ?? null;
  },
  get messageVersion() {
    return getMainConversationPane()?.state?.messageVersion ?? 0;
  },
  get claudeHistoryOrder() {
    return getMainConversationPane()?.state?.claudeOrder ?? null;
  },
  get claudeOrderVersion() {
    return getMainConversationPane()?.state?.claudeOrderVersion ?? 0;
  },
  get threadReadVersion() {
    return getMainConversationPane()?.state?.threadReadVersion ?? 0;
  },
  get threadReadFailed() {
    return getMainConversationPane()?.state?.threadReadFailed === true;
  },
  get statusVersion() {
    return getMainConversationPane()?.state?.statusVersion ?? 0;
  },
  get notifiedStatus() {
    return getMainConversationPane()?.state?.notifiedStatus ?? null;
  },
  get notifiedPassiveTurnId() {
    return getMainConversationPane()?.state?.notifiedPassiveTurnId;
  },
  get notifiedPassiveStartedAtMs() {
    return getMainConversationPane()?.state?.notifiedPassiveStartedAtMs ?? null;
  },
  get tokenUsageVersion() {
    return getMainConversationPane()?.state?.tokenUsageVersion ?? 0;
  },
  get notifiedTokenUsage() {
    return getMainConversationPane()?.state?.notifiedTokenUsage ?? null;
  },
  get goalVersion() {
    return getMainConversationPane()?.state?.goalVersion ?? 0;
  },
  get notifiedGoal() {
    return getMainConversationPane()?.state?.notifiedGoal ?? null;
  },
  get queueVersion() {
    return getMainConversationPane()?.state?.queueVersion ?? 0;
  },
  get notifiedQueue() {
    return getMainConversationPane()?.state?.notifiedQueue ?? null;
  },
  get notifiedQueueEdits() {
    return getMainConversationPane()?.state?.notifiedQueueEdits ?? null;
  },
  get notifiedQueueRevision() {
    return getMainConversationPane()?.state?.notifiedQueueRevision ?? null;
  },
  get queueSnapshotVersion() {
    return getMainConversationPane()?.state?.queueSnapshotVersion ?? null;
  },
  get questionVersion() {
    return getMainConversationPane()?.state?.questionVersion ?? 0;
  },
  get notifiedQuestions() {
    return getMainConversationPane()?.state?.notifiedQuestions ?? null;
  },
  get fastModeVersion() {
    return getMainConversationPane()?.state?.fastModeVersion ?? 0;
  },
  get notifiedFastMode() {
    return getMainConversationPane()?.state?.notifiedFastMode;
  },
  get transcriptEvents() {
    return getMainConversationPane()?.state?.transcriptEvents || EMPTY_READONLY_MAP;
  },
  get renderedItems() {
    return getMainConversationPane()?.state?.renderedItems || EMPTY_READONLY_MAP;
  },
  get renderedTurns() {
    return getMainConversationPane()?.state?.renderedTurns || EMPTY_READONLY_MAP;
  },
  get renderedActivities() {
    return getMainConversationPane()?.state?.renderedActivities || EMPTY_READONLY_MAP;
  },
  get turnVersions() {
    return getMainConversationPane()?.state?.turnVersions || EMPTY_READONLY_MAP;
  },
  get itemVersions() {
    return getMainConversationPane()?.state?.itemVersions || EMPTY_READONLY_MAP;
  },
  get turnFieldVersions() {
    return getMainConversationPane()?.state?.turnFieldVersions || EMPTY_READONLY_MAP;
  },
  get partialItems() {
    return getMainConversationPane()?.state?.partialItems || EMPTY_READONLY_SET;
  },
});

export function readMainSessionState(): any {
  return mainSessionReadOnlyView;
}

function getAllConversationPanes(): any {
  const list: any = [];
  const activeMain: any = getMainConversationPane();
  if (activeMain) list.push(activeMain);
  for (const pane of sidePanes) {
    if (!pane.disposed) list.push(pane);
  }
  return list;
}

export function registerConversationPane(pane?: any): any {
  if (!pane || typeof pane !== "object") return;
  sidePanes.add(pane);
}

export function unregisterConversationPane(pane?: any): any {
  if (!pane) return;
  sidePanes.delete(pane);
  if (focusedPane === pane) focusedPane = null;
  if (lastActiveWritablePane === pane) lastActiveWritablePane = null;
}

export function getSideConversationPanes(): any {
  return [...sidePanes];
}

export function getConversationPanesForThread(threadId?: any, { includeMain = false }: any = {}): any {
  if (typeof threadId !== "string" || !threadId) return [];
  const matched: any = [];
  if (includeMain) {
    const activeMain: any = getMainConversationPane();
    if (activeMain && activeMain.threadId === threadId) matched.push(activeMain);
  }
  for (const pane of sidePanes) {
    if (pane.threadId === threadId && !pane.disposed) matched.push(pane);
  }
  return matched;
}

export function getSubscribedConversationPanes(threadId: any = null, { includeMain = true }: any = {}): any {
  if (threadId == null) {
    return includeMain ? getAllConversationPanes() : [...sidePanes].filter((pane: any) => !pane.disposed);
  }
  if (typeof threadId !== "string" || !threadId) return [];
  return getConversationPanesForThread(threadId, { includeMain });
}

export function dispatchToSubscribedPanes(
  threadId?: any,
  handler?: any,
  { includeMain = true, eventName = "pane.dispatch", dispatched = null }: any = {},
): any {
  const deliveredPanes: any = [];
  const errors: any = [];
  let mainDelivered: any = false;
  if (typeof handler !== "function") return { deliveredPanes, mainDelivered, errors };
  const activeMain: any = includeMain ? getMainConversationPane() : null;
  const targets: any = getSubscribedConversationPanes(threadId, { includeMain });
  const seen: any = dispatched instanceof Set ? dispatched : new Set<any>();
  for (const pane of targets) {
    if (!pane || pane.disposed || seen.has(pane)) continue;
    seen.add(pane);
    deliveredPanes.push(pane);
    if (pane === activeMain) mainDelivered = true;
    const error: any = invokePaneSafely(pane, eventName, handler);
    if (error) errors.push({ paneId: pane.id || "", error });
  }
  return { deliveredPanes, mainDelivered, errors };
}

export function isProtectedLiveThread(threadId?: any): any {
  if (typeof threadId !== "string" || !threadId) return false;
  const activeMain: any = getMainConversationPane();
  if (activeMain && activeMain.threadId === threadId) return true;
  for (const pane of sidePanes) {
    if (!pane.disposed && pane.threadId === threadId) return true;
  }
  return false;
}

export function getProtectedLiveThreadIds(mainThreadId: any = null): any {
  const ids = new Set<any>();
  if (typeof mainThreadId === "string" && mainThreadId) ids.add(mainThreadId);
  const activeMain: any = getMainConversationPane();
  if (activeMain && typeof activeMain.threadId === "string" && activeMain.threadId) ids.add(activeMain.threadId);
  for (const pane of sidePanes) {
    if (!pane.disposed && typeof pane.threadId === "string" && pane.threadId) ids.add(pane.threadId);
  }
  return ids;
}

export function setFocusedConversationPane(pane?: any): any {
  focusedPane = pane && !pane.disposed ? pane : null;
  if (focusedPane && focusedPane.composer && focusedPane.mode !== "subagent") {
    lastActiveWritablePane = focusedPane;
  }
}

export function getFocusedConversationPane(): any {
  if (focusedPane?.disposed) focusedPane = null;
  return focusedPane;
}

export function getLastActiveWritablePane(): any {
  if (lastActiveWritablePane?.disposed) lastActiveWritablePane = null;
  if (lastActiveWritablePane && lastActiveWritablePane.visible && lastActiveWritablePane.composer) {
    return lastActiveWritablePane;
  }
  const activeMain: any = getMainConversationPane();
  return activeMain && !activeMain.disposed && activeMain.composer ? activeMain : null;
}

// 统一焦点守卫：异步操作完成后的 focus()/setPromptSelection() 仅允许当前活动且可见的归属面板执行，
// 防止后台面板或非聚焦面板在双面板同屏时抢走焦点或改写另一面板选区；
// 面板外的非编辑触发按钮（如侧栏会话行 .thread-row）不阻断目标会话面板自动接管焦点。
// 按 6072e9be6 恢复（LP-0143）：旧位置 scripts/harness-ui-state/10-workspace-metrics-prosemirror.case.mjs:3695,3725 & features/session/page-lifecycle.js:94-160；
// React 主面板适配器（primaryMain=true）未显式传递 visible/root 时按 isWorkspaceVisible() 与 target 包含关系判定，避免切回前台恢复焦点恒被拦截。
export function canPaneTakeFocus(pane?: any, prompt: any = null): any {
  if (!pane || pane.disposed) return false;
  const paneVisible: boolean = pane.visible === undefined && pane.primaryMain === true ? isWorkspaceVisible() : Boolean(pane.visible);
  if (!paneVisible) return false;
  const target: any = prompt || pane.refs?.prompt || null;
  if (!target?.isConnected || target.disabled) return false;
  if (typeof document !== "undefined") {
    if (document.hidden) return false;
    if (target.closest?.("[hidden],[inert]") || document.querySelector?.("dialog[open]")) return false;
    const activeEl: any = document.activeElement;
    if (activeEl && activeEl !== document.body && activeEl !== document.documentElement) {
      if (activeEl === target || target.contains?.(activeEl) || pane.root?.contains?.(activeEl)) return true;
      const activeOwner: any = conversationPaneFromNode(activeEl);
      if (activeOwner && activeOwner !== pane) return false;
      const isEditableOutside: any =
        ["INPUT", "TEXTAREA", "SELECT"].includes(activeEl.tagName) ||
        activeEl.isContentEditable === true ||
        activeEl.getAttribute?.("contenteditable") === "true";
      if (isEditableOutside) return false;
    }
  }
  const focused: any = getFocusedConversationPane();
  return !focused || focused === pane || focused.disposed || !focused.visible;
}

export function canMainPaneTakeFocus(prompt: any = null): any {
  const activeMain: any = getMainConversationPane();
  if (!activeMain) return false;
  return canPaneTakeFocus(activeMain, prompt);
}

export function conversationPaneFromNode(node?: any): any {
  if (!node) return null;
  const target: any = node.nodeType === 1 ? node : node.parentElement;
  if (!target) return null;
  for (const pane of sidePanes) {
    if (!pane.disposed && pane.root?.contains?.(target)) return pane;
  }
  const activeMain: any = getMainConversationPane();
  if (activeMain && activeMain.root?.contains?.(target)) return activeMain;
  return null;
}

export function closeAllPaneMenus(options: any = {}): any {
  const exceptPane: any = options?.exceptPane || null;
  for (const pane of getAllConversationPanes()) {
    if (pane !== exceptPane) invokePaneSafely(pane, "menus.close", (p: any) => p.closeMenus?.(options));
  }
}

export function closeAllSidePaneMenus(options: any = {}): any {
  const exceptPane: any = options?.exceptPane || null;
  for (const pane of sidePanes) {
    if (!pane.disposed && pane !== exceptPane) invokePaneSafely(pane, "menus.close", (p: any) => p.closeMenus?.(options));
  }
}

export function refitAllPaneMenus(): any {
  for (const pane of getAllConversationPanes()) {
    invokePaneSafely(pane, "menus.refit", (p: any) => p.refitMenus?.());
  }
}

export function refitAllSidePaneMenus(): any {
  for (const pane of sidePanes) {
    if (!pane.disposed) invokePaneSafely(pane, "menus.refit", (p: any) => p.refitMenus?.());
  }
}

export function notifySidePanesMarkdownRefresh(refreshContainer?: any): any {
  for (const pane of sidePanes) {
    if (!pane.disposed) invokePaneSafely(pane, "markdown.refresh", (p: any) => p.handleMarkdownRefresh?.(refreshContainer));
  }
}

let workspaceVisibleState: any = true;

export function isWorkspaceVisible(): any {
  return workspaceVisibleState;
}

export function notifyAllPanesWorkspaceVisibility(visible?: any): any {
  const nextVisible = visible === true;
  workspaceVisibleState = nextVisible;
  for (const pane of getAllConversationPanes()) {
    invokePaneSafely(pane, "workspace.visibility", (p: any) => p.setWorkspaceVisible?.(nextVisible));
  }
}

export function notifyAllPanesModelsUpdated(): any {
  for (const pane of getAllConversationPanes()) {
    invokePaneSafely(pane, "models.updated", (p: any) => p.handleModelsUpdated?.());
  }
}

export function notifySidePanesModelsUpdated(): any {
  for (const pane of sidePanes) {
    if (!pane.disposed) invokePaneSafely(pane, "models.updated", (p: any) => p.handleModelsUpdated?.());
  }
}

export function notifyAllPanesSkillsUpdated(scope: any = ""): any {
  for (const pane of getAllConversationPanes()) {
    invokePaneSafely(pane, "skills.updated", (p: any) => p.handleSkillsUpdated?.(scope));
  }
}

export function notifySidePanesSkillsUpdated(scope: any = ""): any {
  for (const pane of sidePanes) {
    if (!pane.disposed) invokePaneSafely(pane, "skills.updated", (p: any) => p.handleSkillsUpdated?.(scope));
  }
}

export function cancelPaneOptimizationsForThread(threadId?: any): any {
  if (!threadId) return;
  for (const pane of getAllConversationPanes()) {
    if (pane.threadId === threadId) {
      invokePaneSafely(pane, "optimization.cancel", (p: any) => p.cancelOptimization?.());
    }
  }
}

export function notifySidePanesReceiptChanged(threadId: any = null): any {
  for (const pane of sidePanes) {
    if (pane.disposed) continue;
    if (!threadId || pane.threadId === threadId) invokePaneSafely(pane, "receipt.changed", (p: any) => p.handleReceiptChanged?.());
  }
}

export function notifySidePanesApprovalChanged(threadId: any = null): any {
  for (const pane of sidePanes) {
    if (pane.disposed) continue;
    if (!threadId || pane.threadId === threadId) invokePaneSafely(pane, "approval.changed", (p: any) => p.handleApprovalChanged?.());
  }
}

export function notifySidePanesCompactionChanged(threadId: any = null): any {
  for (const pane of sidePanes) {
    if (pane.disposed) continue;
    if (!threadId || pane.threadId === threadId) invokePaneSafely(pane, "compaction.changed", (p: any) => p.handleCompactionChanged?.());
  }
}

export function notifySidePanesThemeOrLayoutChanged(): any {
  for (const pane of sidePanes) {
    if (!pane.disposed) invokePaneSafely(pane, "layout.changed", (p: any) => p.handleLayoutChanged?.());
  }
}

export function syncAllSidePanePresences(leaving: any = false): any {
  for (const pane of sidePanes) {
    if (!pane.disposed) invokePaneSafely(pane, "presence.sync", (p: any) => p.syncPresence?.(leaving));
  }
}

export function notifySidePanesConnectionChanged(available?: any): any {
  for (const pane of sidePanes) {
    if (!pane.disposed) invokePaneSafely(pane, "connection.changed", (p: any) => p.handleConnectionChange?.(available));
  }
}

export function notifySidePanesVisibilityChanged(pageVisible?: any): any {
  for (const pane of sidePanes) {
    if (!pane.disposed) invokePaneSafely(pane, "visibility.changed", (p: any) => p.handlePageVisibilityChange?.(pageVisible));
  }
}

export function getAllRegisteredConversationPanes(): any {
  return getAllConversationPanes();
}

// 按 6072e9be6 恢复（LP-0113）：旧位置 assets/harness/core/pane-registry.js:596-600
// 登出或授权失效时统一清理主/侧面板附件（优先调用面板 clearAttachments，同时兼容挂载 attachments 控制器的面板）。
export function clearAllPaneAttachments(options: any = {}): any {
  for (const pane of getAllConversationPanes()) {
    invokePaneSafely(pane, "attachments.clear", (p: any) => {
      if (typeof p.clearAttachments === "function") {
        p.clearAttachments(options);
      } else {
        p.attachments?.clear?.(options);
      }
    });
  }
}

export function abortAllPaneReads(reason: any = ""): any {
  for (const pane of getAllConversationPanes()) {
    invokePaneSafely(pane, "reads.abort", (p: any) => p.abortReads?.(reason));
  }
}

export function disposeAllConversationPanes(options: any = { sync: false }): any {
  workspaceVisibleState = true;
  for (const pane of getAllConversationPanes()) {
    invokePaneSafely(pane, "pane.dispose", (p: any) => p.dispose?.(options));
  }
}
