import { $, notice } from "../ui/host-hooks";
import { loadSidebar, mutate, renderSidebar, saveSharedSettings } from "../core/actions";
import { getMainConversationPane, readMainSessionState } from "../core/pane-registry";
import { getSidebar, session } from "../core/state";
import { backendConnected, normalizeRelatedView, privateInputScope } from "../session/capabilities";
import { relatedThreadViews } from "../session/related-state";
import { sharedSettingsState, subscribeSharedSettings } from "../settings/shared-state";
import { threadDeleted, threadDeletionLocked } from "./deletion-state";
import {
  clearManualUnreadHold,
  holdManualUnread,
  invalidatePendingSidebarReads,
  markSidebarPriorityDeferredReadRefresh,
  markSidebarThreadReadLocally,
  markSidebarThreadUnreadLocally,
  runWithSidebarReadSuppression,
} from "./list-state";

const threadUnreadPending = new Set<any>();
export function isThreadUnreadPending(id?: any): any {
  return typeof id === "string" && threadUnreadPending.has(id);
}

// 用户要求（OPT-017）：左侧主会话列表右键/三点/长按/键盘对称切换“标记为未读 / 标记为已读”；
// 当前正在查看的会话标未读后留在当前页并按 scope+threadId 保护未读蓝点不被被动自动已读反冲，
// 标未读沿用现有规则自动进入共享优先事项并同步任务栏角标，失败时恢复原保护态并提示原因。
export async function toggleSidebarThreadUnread(item?: any, { markUnread = true }: any = {}): Promise<any> {
  const id: any = typeof item?.id === "string" ? item.id : "";
  if (!id || !session || session.readOnly || !backendConnected(item)) return;
  if (threadUnreadPending.has(id) || threadDeletionLocked(id) || threadDeleted(id)) return;
  const scope: any = privateInputScope(session);
  const currentScope = () => privateInputScope(session);
  const selectedAtStart = readMainSessionState().selectedId === id;
  threadUnreadPending.add(id);
  renderSidebar();
  if (markUnread) {
    if (selectedAtStart) holdManualUnread(id, scope);
    try {
      await mutate("markUnread", { threadId: id });
      if (currentScope() !== scope) return;
      if (readMainSessionState().selectedId === id) {
        holdManualUnread(id, scope);
        getMainConversationPane()?.markThreadUnreadLocally?.({ threadId: id });
      }
      if (!markSidebarThreadUnreadLocally(id)) invalidatePendingSidebarReads();
      renderSidebar();
    } catch (error: any) {
      if (selectedAtStart && currentScope() === scope) clearManualUnreadHold(id, scope);
      if (error?.name !== "AbortError") notice(error.message || "标记为未读失败，请重试。", true);
    } finally {
      threadUnreadPending.delete(id);
      if (currentScope() === scope) renderSidebar();
    }
    return;
  }
  try {
    await runWithSidebarReadSuppression(id, {
      isCurrentScope: () => currentScope() === scope,
      loadSidebar,
      run: () => mutate("markRead", { threadId: id }),
      onApplied: (suppressionToken: any) => {
        // 仅在 markRead 成功后解除手动未读保护，避免请求失败或离线时提前拆除防反冲保护。
        clearManualUnreadHold(id, scope);
        getMainConversationPane()?.markThreadReadLocally?.({ threadId: id });
        const sidebarChanged: any = markSidebarThreadReadLocally(id);
        invalidatePendingSidebarReads();
        if (sidebarChanged) markSidebarPriorityDeferredReadRefresh(id, suppressionToken);
        renderSidebar();
      },
      onError: (error: any) => {
        if (error?.name !== "AbortError") notice(error.message || "标记为已读失败，请重试。", true);
      },
    });
  } finally {
    threadUnreadPending.delete(id);
    if (currentScope() === scope) renderSidebar();
  }
}

export let sidebarBusy: any = false;
export function setSidebarBusy(value?: any): any {
  return (sidebarBusy = value);
}
// 用户要求最近会话“优先事项”默认使用状态优先（status），缺失或非法值均回退为 status。
export let sidebarFilters: any = { mode: null, chats: null, projects: null, pinned: null, showPinned: false, prioritySort: "status" };
export let sidebarPreferenceScope: any = null;
export function setSidebarPreferenceScope(value?: any): any {
  return (sidebarPreferenceScope = value);
}
// 侧栏偏好与其他非外观设置共用服务快照，不再按设备或浏览器存储。
export function installSidebarPreferenceSync(): any {
  subscribeSharedSettings(() => {
    sidebarPreferenceScope = null;
    restoreSidebarPreferences();
    if ($("#sidebar-content")) renderSidebar();
  });
}
export function filterSideThreadSidebar(value?: any): any {
  if (!value) return false;
  const sideIds = new Set<any>(value.sideThreadIds || []);
  for (const [id, view] of relatedThreadViews) if (normalizeRelatedView(view, id)?.kind === "side") sideIds.add(id);
  value.sideThreadIds = [...sideIds];
  let removed: any = false;
  const keep = (item: any) => {
    if (sideIds.has(item.id)) {
      removed = true;
      return false;
    }
    return true;
  };
  value.recent = value.recent.filter(keep);
  value.pinnedThreads = value.pinnedThreads.filter(keep);
  for (const project of value.projects) project.threads = project.threads.filter(keep);
  return removed;
}
export function restoreSidebarPreferences(): any {
  const scope: any = privateInputScope(session);
  if (scope === sidebarPreferenceScope) return;
  sidebarPreferenceScope = scope;
  sidebarFilters = { mode: null, chats: null, projects: null, pinned: null, showPinned: false, prioritySort: "status" };
  if (!scope) return;
  if (sharedSettingsState.scope === scope && sharedSettingsState.ready) {
    Object.assign(sidebarFilters, sharedSettingsState.settings.sidebar);
    sidebarFilters.prioritySort = sidebarFilters.prioritySort === "default" ? "default" : "status";
  }
}
const pendingSidebarTargets: any = {
  scope: null,
  epoch: "",
  prioritySort: null,
  showPinned: null,
  prioritySortToken: 0,
  showPinnedToken: 0,
};
function syncPendingSidebarTargets(scope?: any): any {
  const epoch: any = typeof sharedSettingsState?.epoch === "string" ? sharedSettingsState.epoch : "";
  if (pendingSidebarTargets.scope !== scope || pendingSidebarTargets.epoch !== epoch) {
    pendingSidebarTargets.scope = scope;
    pendingSidebarTargets.epoch = epoch;
    // token 永不归零，避免切 epoch 或授权 A -> B -> A 切回后旧周期迟到请求误清当前在途目标。
    pendingSidebarTargets.prioritySort = null;
    pendingSidebarTargets.showPinned = null;
  }
}
export function hasPendingRecentPrioritySort(scope: any = privateInputScope(session)): any {
  if (!scope) return false;
  syncPendingSidebarTargets(scope);
  return pendingSidebarTargets.prioritySort !== null;
}
function saveSidebarPreferences(patch?: any): any {
  const scope: any = privateInputScope(session);
  if (!scope || !getSidebar()) return;
  restoreSidebarPreferences();
  return saveSharedSettings({ sidebar: patch }).catch((error: any) => {
    if (scope === privateInputScope(session) && error?.name !== "AbortError") notice(error.message, true);
  });
}
function changeSidebarView(mode?: any): any {
  if (!["project", "list"].includes(mode)) return;
  return saveSidebarPreferences({ mode });
}
export function setRecentPinnedVisible(value?: any): any {
  if (typeof value !== "boolean") return;
  const scope: any = privateInputScope(session);
  if (!scope || !getSidebar()) return;
  restoreSidebarPreferences();
  syncPendingSidebarTargets(scope);
  const epoch: any = pendingSidebarTargets.epoch;
  const token: any = ++pendingSidebarTargets.showPinnedToken;
  pendingSidebarTargets.showPinned = value;
  const clearPending = () => {
    if (pendingSidebarTargets.scope === scope && pendingSidebarTargets.epoch === epoch && pendingSidebarTargets.showPinnedToken === token) {
      pendingSidebarTargets.showPinned = null;
    }
  };
  // 用户要求非外观设置跨端共享；只改分组显隐，不派发会话置顶操作。
  const request: any = saveSidebarPreferences({ showPinned: value });
  if (typeof request?.finally === "function") return request.finally(clearPending);
  clearPending();
  return request;
}
export function toggleRecentPinnedVisible(): any {
  const scope: any = privateInputScope(session);
  if (!scope || !getSidebar()) return;
  restoreSidebarPreferences();
  syncPendingSidebarTargets(scope);
  const effective: any = pendingSidebarTargets.showPinned ?? sidebarFilters.showPinned === true;
  return setRecentPinnedVisible(!effective);
}
export function setRecentPrioritySort(value?: any): any {
  if (!["default", "status"].includes(value)) return;
  const scope: any = privateInputScope(session);
  if (!scope || !getSidebar()) return;
  // 用户要求优先事项“更多功能”菜单中“状态优先”（默认）与“加入顺序”互斥且跨端共享；
  // 结合在途目标去重：连点同项不发重复写入，在途反向切回则保留用户最后一次操作并排入串行写队列。
  restoreSidebarPreferences();
  syncPendingSidebarTargets(scope);
  const effectiveCurrent: any = pendingSidebarTargets.prioritySort ?? (sidebarFilters.prioritySort === "default" ? "default" : "status");
  if (effectiveCurrent === value) return;
  const epoch: any = pendingSidebarTargets.epoch;
  const token: any = ++pendingSidebarTargets.prioritySortToken;
  pendingSidebarTargets.prioritySort = value;
  const clearPending = () => {
    if (pendingSidebarTargets.scope === scope && pendingSidebarTargets.epoch === epoch && pendingSidebarTargets.prioritySortToken === token) {
      pendingSidebarTargets.prioritySort = null;
    }
  };
  const request: any = saveSidebarPreferences({ prioritySort: value });
  if (typeof request?.finally === "function") return request.finally(clearPending);
  clearPending();
  return request;
}
