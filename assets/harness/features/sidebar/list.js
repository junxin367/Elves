// 侧栏列表：分页读取、最近/项目分组渲染、共享优先事项与客户端未读角标同步。

import { $, button, element } from "../../ui/dom.js";
import { copyText } from "../../ui/clipboard.js";
import { icon } from "../../ui/icons.js";
import { notice } from "../../ui/notice.js";
import { activePopup, closePopup, fitPopup, openPopup, renderPopup, togglePopup } from "../../ui/popup.js";
import { setSelectOptions } from "../../ui/select.js";
import { mutate, reloadThread, selectThread } from "../../core/actions.js";
import { getMainConversationPane, getMainPaneRef, readMainSessionState } from "../../core/pane-registry.js";
import { getPageLeaving, session, setSidebar, getSidebar } from "../../core/state.js";
import { randomId } from "../../core/util.js";
import { api, promoteReadPriority } from "../api.js";
import { appearance } from "../appearance/theme.js";
import { newChatProjectOptions } from "../composer/creation-state.js";
import { threadHasUnsentDraft } from "../composer/drafts.js";
import { changeCreationProject } from "../composer/new-chat.js";
import { selectionController } from "../conversation/selection-state.js";
import { startNewChat } from "../conversation/selection.js";
import { markVisibleThreadRead } from "../messages/user-content.js";
import { antigravityThreadId, anyBackendConnected, claudeThreadId, isActiveThread, privateInputScope } from "../session/capabilities.js";
import { foregroundReadGeneration, initialAuthenticationRequired, recordRuntimeDiagnostic } from "../session/connection-state.js";
import { enabledInstanceIds } from "../session/instances.js";
import { applicationIcon, projectOpenInExplorer, threadOpenInMenu } from "../session/open-in.js";
import { relatedSessionView, syncSideThreadUnread } from "../session/related-state.js";
import { cacheDisplayData, sidebarSnapshot } from "../session/thread-cache.js";
import {
  bindSidebarRowMenu,
  changeSidebar,
  filterSideThreadSidebar,
  hasPendingRecentPrioritySort,
  independentThreadWindowAvailable,
  isThreadUnreadPending,
  openIndependentThreadWindow,
  renameSidebarThread,
  restoreSidebarPreferences,
  rowMenu,
  setLazyRowMenuOptions,
  setRecentPrioritySort,
  sidebarBusy,
  sidebarFilters,
  toggleRecentPinnedVisible,
  toggleSidebarThreadUnread,
} from "./actions.js";
import { sharedSettingsState } from "../settings/shared-state.js";
import { filterDeletedSidebar, threadDeletionChecks, threadDeletionKey, threadDeletions } from "./deletion-state.js";
import { projectTypeVisible, renderSessionFilter, sessionTypeVisible } from "./filters.js";
import {
  cancelSidebarClearableRetry,
  clientUnreadBadgeRequest,
  clientUnreadBadgeTimer,
  clientUnreadThreadCount,
  collapsed,
  collapsedSidebarSections,
  markSidebarThreadReadLocally,
  mergeIncompleteSidebar,
  projectVisibleThreadCounts,
  recentLimit,
  search,
  setClientUnreadBadgeRequest,
  setClientUnreadBadgeTimer,
  setRecentLimit,
  setSidebarFilterDeviceId,
  setSidebarRequest,
  setSidebarVersion,
  sidebarAttentionState,
  sidebarClearableRetryState,
  sidebarDeferredReadRefreshIds,
  sidebarFilterDeviceId,
  sidebarPriorityRefreshSuppressions,
  sidebarReadRefreshSuppressions,
  sidebarRecentDateGroups,
  sidebarRequest,
  sidebarSideActiveQueues,
  sidebarTimestamp,
  sidebarUpdatedAt,
  sidebarVersion,
} from "./list-state.js";
import { createSelectedThreadReconciler } from "./selected-thread-reconcile.js";
import { checkThreadDeletion, deleteSidebarThread, threadDeletionConflict } from "./thread-deletion.js";
import { copySessionId, formatSessionIdForCopy } from "../../session-id-copy.js";
import { sessionStatusPresentation } from "../../session-status.js";

let priorityClearRequest = null;
const selectedThreadReconciler = createSelectedThreadReconciler();

// 用户要求（AGY-007）：先打开会话、之后才被 CLI 占用时，列表已显示占用，内容区输入区也要同步提示；释放同理，
// 所有实例共用。用户要求（AGY-008 遗留）：外部 CLI 在已打开的 AGY 会话里继续或回退后，也要静默重读详情，
// 否则后端不会同步原生转录。内容过期重读目前只开放给 Antigravity：只有它在读取详情时才惰性同步原生转录，
// 外部变化语义已核对；Codex、Claude 另有各自的变化通道，未验证前不扩大，避免无谓重读。
// 每次侧栏刷新后调用；判定规则（含防重复重读）见 selected-thread-reconcile.js。
function reconcileSelectedThread(row) {
  const state = readMainSessionState(),
    thread = state.thread;
  if (!row || !thread || state.creating || state.selectedId !== row.id || thread.id !== row.id) return;
  const decision = selectedThreadReconciler.evaluate({
    scope: session?.device.id,
    id: row.id,
    row: { externalWriter: row.externalWriter, updatedAt: sidebarTimestamp(row.updatedAt) || null },
    thread: { id: thread.id, externalWriter: thread.externalWriter },
    active: isActiveThread(),
    busy: !!selectionController || !!getMainConversationPane()?.hasInFlightRead?.(),
    contentReconcile: antigravityThreadId(row.id),
  });
  if (!decision.reload) return;
  recordRuntimeDiagnostic("sidebar.reconcileSelectedThread", { reason: decision.reason });
  void reloadThread().catch(() => {});
}

function clientUnreadBadgeAvailable() {
  return typeof window.__ELVES_UNREAD_BADGE__?.setCount === "function";
}

// 本机菜单固定为重命名、置顶、（标记为未读/已读）、独立窗口、复制、打开方式、删除；远程各端移除独立窗口和打开方式，不留禁用占位。
// OPT-017：已读主会话显示“标记为未读”，未读主会话切换显示“标记为已读”；执行中或待审批/回复会话隐藏该项且不留禁用占位。
// 最近会话的“优先事项”分组额外在“删除会话”上方提供“移出分组”并加分割线（与顶部清除已读同口径，仅空闲且已读可点）。
// 复制和本机打开方式使用二级菜单。
// 用户要求统一封装会话 ID 复制逻辑（见 session-id-copy.js）：
// WSL 会话为 `WSL 名称 实例名称 会话 ID`，本机会话为 `实例名称 会话 ID`，优先使用 nativeId 且不复制不完整 ID。
export function threadMenuOptions(
  item,
  {
    pinned = false,
    deletion = null,
    deleting = false,
    independentWindow = false,
    deletionCheckPending = false,
    deletionConflict = false,
    unreadToggle = null,
    openIn = null,
    removeFromPriority = null,
    openWindow,
    togglePinned,
    rename,
    deleteThread,
  } = {},
) {
  const projectPath = typeof item?.cwd === "string" && item.cwd.trim() ? item.cwd : "";
  const copiedId = formatSessionIdForCopy(item);
  const copies = [
    {
      value: "copyWorkingPath",
      label: "复制工作路径",
      icon: "folderClosed",
      disabled: !projectPath,
      action: () => void copyText(projectPath),
    },
    { value: "copySessionId", label: "复制会话 ID", icon: "copy", disabled: !copiedId, action: () => void copySessionId(item) },
  ];
  return [
    { value: "rename", label: "重命名", icon: "edit", disabled: !!deletion, action: rename },
    { value: "pin", label: pinned ? "取消置顶" : "置顶", icon: "pin", disabled: !!deletion, action: togglePinned },
    ...(unreadToggle
      ? [
          {
            value: unreadToggle.unread ? "markRead" : "markUnread",
            label: unreadToggle.unread ? "标记为已读" : "标记为未读",
            icon: unreadToggle.unread ? "markRead" : "markUnread",
            disabled: !!deletion || !!unreadToggle.disabled,
            action: unreadToggle.action,
          },
        ]
      : []),
    ...(independentWindow ? [{ value: "openWindow", label: "独立窗口打开", icon: "window", disabled: !!deletion, action: openWindow }] : []),
    {
      value: "copy",
      label: "复制",
      icon: "copy",
      separatorBefore: true,
      // 方案 B 收口：复制子菜单按内容紧凑自适应（下限 112px，与 COMPACT_CONTEXT_MENU_MIN_WIDTH 一致），不再硬设 200px。
      submenu: copies,
      submenuKey: JSON.stringify([projectPath, copiedId]),
      submenuWidth: 112,
      submenuAutoWidth: true,
    },
    ...(openIn ? [{ ...openIn, value: "openIn", label: "打开方式", icon: "folder", disabled: !!deletion || openIn.disabled }] : []),
    // 用户要求仅最近会话的“优先事项”分组会话右键菜单在“删除会话”上方增加“移出分组”且带分割线；
    // 仅空闲且已读会话允许移出，非空闲、未读、删除中或请求在途时置灰禁用并说明原因。
    ...(removeFromPriority
      ? [
          {
            value: "removeFromPriority",
            label: "移出分组",
            icon: "removeFromGroup",
            separatorBefore: true,
            disabled: !!deletion || !!removeFromPriority.disabled,
            ...(!deletion && removeFromPriority.disabled && removeFromPriority.disabledReason
              ? { accessibleLabel: `移出分组：${removeFromPriority.disabledReason}` }
              : {}),
            action: removeFromPriority.action,
          },
        ]
      : []),
    {
      value: "deleteThread",
      label: deleting ? (deletion?.state === "submitting" ? "正在删除会话…" : "核对删除结果") : "删除会话",
      icon: "trash",
      danger: true,
      separatorBefore: true,
      disabled: deleting ? deletion?.state === "submitting" || deletionCheckPending : !!deletion || deletionConflict,
      action: deleteThread,
    },
  ];
}

// 用户要求项目右键菜单增加“在资源管理器中打开”；仅本机桌面可写工作区显示，复用 Open in 的彩色 File Explorer 图标，
// 远程 PC、手机、PWA 和 Android 不显示该项且不保留禁用占位。
export function projectMenuOptions(project, { openInExplorer = null, startChat, togglePinned } = {}) {
  return [
    { value: "newChat", label: "在此项目新建会话", icon: "plus", action: startChat },
    { value: "pin", label: project?.pinned ? "取消置顶项目" : "置顶项目", icon: "pin", action: togglePinned },
    ...(openInExplorer
      ? [
          {
            value: "openInExplorer",
            label: "在资源管理器中打开",
            renderIcon: () => applicationIcon("fileManager"),
            disabled: !!openInExplorer.disabled,
            action: () => void openInExplorer.open(),
          },
        ]
      : []),
  ];
}

export function syncClientUnreadBadge(value = getSidebar()) {
  if (!clientUnreadBadgeAvailable()) return;
  // 数字来自完整的当前侧栏快照，搜索、分组折叠及会话实例快捷筛选不改变未读总数。
  window.__ELVES_UNREAD_BADGE__.setCount(session && !initialAuthenticationRequired ? clientUnreadThreadCount(value) : 0);
}
async function refreshClientUnreadBadge() {
  if (!clientUnreadBadgeAvailable() || !session || getPageLeaving() || !document.hidden || initialAuthenticationRequired || navigator.onLine === false) return;
  if (clientUnreadBadgeRequest) {
    clientUnreadBadgeRequest.again = true;
    return clientUnreadBadgeRequest.promise;
  }
  const scope = privateInputScope(session),
    instances = enabledInstanceIds();
  const request = { controller: new AbortController(), again: false, promise: null };
  const current = () =>
    clientUnreadBadgeRequest === request &&
    !request.controller.signal.aborted &&
    document.hidden &&
    !getPageLeaving() &&
    session &&
    privateInputScope(session) === scope &&
    JSON.stringify(enabledInstanceIds()) === JSON.stringify(instances);
  setClientUnreadBadgeRequest(request);
  request.promise = (async () => {
    try {
      do {
        request.again = false;
        // 托盘后台未读角标轮询只需纯内存未读计数，携带 lightweight=true 让服务端跳过全部目录发现与外部占用扫描，
        // 避免窗口隐藏过夜时持续驱动 WSL 探测或扫盘。
        const value = await api("/api/read/sidebar", { cursor: null, enabledInstanceIds: instances, lightweight: true }, undefined, request.controller.signal, {
          resourcePriority: "background",
        });
        if (!current()) return;
        filterDeletedSidebar(value);
        filterSideThreadSidebar(value);
        syncClientUnreadBadge(mergeIncompleteSidebar(getSidebar(), value));
      } while (request.again && current());
    } catch {
      /* 后台读取失败保留最后确认的数字，不伪造零值或阻塞聊天。 */
    } finally {
      if (clientUnreadBadgeRequest === request) setClientUnreadBadgeRequest(null);
    }
  })();
  return request.promise;
}
export function stopClientUnreadBadgePolling(clear = false) {
  clearInterval(clientUnreadBadgeTimer);
  setClientUnreadBadgeTimer(null);
  clientUnreadBadgeRequest?.controller.abort();
  setClientUnreadBadgeRequest(null);
  if (clear && clientUnreadBadgeAvailable()) window.__ELVES_UNREAD_BADGE__.setCount(0);
}
export function startClientUnreadBadgePolling() {
  stopClientUnreadBadgePolling();
  if (!clientUnreadBadgeAvailable() || !session || !document.hidden || getPageLeaving()) return;
  // 仅独立客户端主窗口在后台保留轻量未读刷新；实时事件沿用原 1.2 秒合并，
  // 无事件或断线后以 60 秒纯内存轻量只读查询（lightweight: true）补齐，不触发目录发现、占用扫描或前台轮询。
  void refreshClientUnreadBadge();
  setClientUnreadBadgeTimer(setInterval(() => void refreshClientUnreadBadge(), 60000));
}
/** 短路结构相等比较，替代对整棵侧栏对象做两遍大字符串 JSON.stringify 分配。 */
function sameSidebarValue(a, b) {
  if (a === b) return true;
  if (!a || !b || typeof a !== "object" || typeof b !== "object") return false;
  if (Array.isArray(a)) {
    if (!Array.isArray(b) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) if (!sameSidebarValue(a[i], b[i])) return false;
    return true;
  }
  if (Array.isArray(b)) return false;
  const keysA = Object.keys(a),
    keysB = Object.keys(b);
  if (keysA.length !== keysB.length) return false;
  for (let i = 0; i < keysA.length; i++) {
    const key = keysA[i];
    if (!Object.prototype.hasOwnProperty.call(b, key) || !sameSidebarValue(a[key], b[key])) return false;
  }
  return true;
}

export async function loadSidebar(cursor = null, { fresh = false, resourcePriority = "foreground", _clearableBackoff = false } = {}) {
  if (getPageLeaving()) return;
  if (document.hidden) {
    cancelSidebarClearableRetry();
    return refreshClientUnreadBadge();
  }
  const clearableRetry =
    typeof sidebarClearableRetryState !== "undefined"
      ? sidebarClearableRetryState
      : loadSidebar._clearableRetry || (loadSidebar._clearableRetry = { timer: null, attempts: 0 });
  // 外部新发起的侧栏读取重置退避计数并取消旧挂起退避定时器，避免上一轮 3 次耗尽或瞬断后新读取永久失去延迟自愈。
  if (!_clearableBackoff) {
    if (clearableRetry.timer != null) {
      clearTimeout(clearableRetry.timer);
      clearableRetry.timer = null;
    }
    clearableRetry.attempts = 0;
  }
  const generation = foregroundReadGeneration;
  if (sidebarRequest?.deviceId === session?.device.id && sidebarRequest.generation === generation) {
    if (sidebarRequest.version === sidebarVersion) {
      promoteReadPriority(sidebarRequest, resourcePriority);
      if (fresh || cursor !== sidebarRequest.cursor) {
        sidebarRequest.again = true;
        sidebarRequest.nextCursor = fresh ? null : cursor;
      }
      return sidebarRequest.promise;
    }
    // 已有在途请求已被外部递增 sidebarVersion 作废时，不得把新刷新合并进必将提前 return 的旧请求。
    sidebarRequest.controller?.abort?.();
    setSidebarRequest(null);
  }
  const version = setSidebarVersion(sidebarVersion + 1),
    deviceId = session?.device.id;
  if (sidebarFilterDeviceId !== deviceId) {
    setSidebarFilterDeviceId(deviceId);
    restoreSidebarPreferences();
    sidebarReadRefreshSuppressions.clear();
    sidebarReadRefreshSuppressions._tokens?.clear();
    if (typeof sidebarDeferredReadRefreshIds !== "undefined") sidebarDeferredReadRefreshIds.clear();
    cancelSidebarClearableRetry();
    if (typeof sidebarPriorityRefreshSuppressions !== "undefined") sidebarPriorityRefreshSuppressions.clear();
    sidebarSideActiveQueues.clear();
    projectVisibleThreadCounts.clear();
    collapsedSidebarSections.clear();
  }
  const request = {
    deviceId,
    generation,
    version,
    controller: new AbortController(),
    cursor,
    nextCursor: cursor,
    again: false,
    clearableRetried: false,
    resourcePriority,
    apiStarted: false,
    releasePriority: null,
    promise: null,
  };
  const promise = (async () => {
    do {
      if (generation !== foregroundReadGeneration || request.controller.signal.aborted) return;
      request.again = false;
      request.cursor = request.nextCursor;
      let result;
      try {
        request.apiStarted = true;
        result = await api("/api/read/sidebar", { cursor: request.cursor, enabledInstanceIds: enabledInstanceIds() }, undefined, request.controller.signal, {
          resourcePriority: request.resourcePriority,
        });
      } catch (error) {
        if (generation !== foregroundReadGeneration || request.controller.signal.aborted) return;
        if (request.again && deviceId === session?.device.id) continue;
        throw error;
      }
      if (generation !== foregroundReadGeneration || version !== sidebarVersion || !session || deviceId !== session.device.id) return;
      const applyReadSuppressions = items =>
        (items || []).map(item => {
          if (!sidebarReadRefreshSuppressions.has(item.id)) return item;
          const priority =
            item.priority?.attentionState === "unread"
              ? { ...item.priority, attentionState: item.priority.active === true ? "active" : "idle" }
              : item.priority;
          return { ...item, hasUnreadTurn: false, ...(priority ? { priority } : {}) };
        });
      const isMainThread = item => item.threadSource !== "subagent" && !item.source?.subAgent && !item.source?.subagent;
      result.recent = applyReadSuppressions(result.recent.filter(isMainThread));
      result.pinnedThreads = applyReadSuppressions(result.pinnedThreads.filter(isMainThread));
      for (const project of result.projects) project.threads = applyReadSuppressions(project.threads.filter(isMainThread));
      result.unreadSideThreads = result.unreadSideThreads || [];
      for (const id of sidebarReadRefreshSuppressions) markSidebarThreadReadLocally(id, result);
      filterDeletedSidebar(result, deviceId);
      filterSideThreadSidebar(result);
      const freshReturnedIds =
        result.complete === false ? new Set([...(result.recent || []), ...(result.pinnedThreads || [])].map(item => item?.id).filter(Boolean)) : null;
      result = mergeIncompleteSidebar(getSidebar(), result);
      filterDeletedSidebar(result, deviceId);
      if (result.projectPreferencesWarning && result.projectPreferencesWarning !== getSidebar()?.projectPreferencesWarning)
        notice(result.projectPreferencesWarning, true);
      if (result.scheduledMessagesError && result.scheduledMessagesError !== getSidebar()?.scheduledMessagesError) notice(result.scheduledMessagesError, true);
      // 用户要求（2026-12-10）：并发执行会话推进 priorityRevision 导致 recentPriorityClearableComplete=false 时，
      // 同 priorityEpoch 下保留旧快照中仍留在优先事项且已核验非待处理的清除资格，避免已下沉会话“移出分组”瞬时闪灰；
      // 同步对齐服务端 recent_priority::clearable 边界，排除未核验条目、requestsKnown=false 及 Codex 侧边不完整场景。
      if (
        result.recentPriorityClearableComplete === false &&
        getSidebar() &&
        Array.isArray(getSidebar().recentPriorityClearableIds) &&
        getSidebar().recentPriorityClearableIds.length &&
        Array.isArray(result.recentPriorityIds)
      ) {
        const prevEpoch = typeof getSidebar().priorityEpoch === "string" && getSidebar().priorityEpoch ? getSidebar().priorityEpoch : null;
        const nextEpoch = typeof result.priorityEpoch === "string" && result.priorityEpoch ? result.priorityEpoch : null;
        if (prevEpoch === nextEpoch) {
          const nextPrioritySet = new Set(result.recentPriorityIds);
          const nextThreadsById = new Map();
          for (const item of [...(result.recent || []), ...(result.pinnedThreads || [])]) {
            if (item && typeof item.id === "string" && !nextThreadsById.has(item.id)) nextThreadsById.set(item.id, item);
          }
          const preserved = getSidebar().recentPriorityClearableIds.filter(id => {
            if (!nextPrioritySet.has(id)) return false;
            if (freshReturnedIds && !freshReturnedIds.has(id)) return false;
            const item = nextThreadsById.get(id);
            if (!item || item.statusUnverified === true || item.requestsKnown === false) return false;
            const isClaudeOrAgy = item.backend === "claude" || item.backend === "antigravity" || claudeThreadId(id) || antigravityThreadId(id);
            if (!isClaudeOrAgy && result.sideThreadsComplete === false) return false;
            return typeof isRecentPriorityPendingState === "function"
              ? !isRecentPriorityPendingState(item)
              : item.hasUnreadTurn !== true && item.priority?.attentionState === "idle";
          });
          if (preserved.length) {
            result.recentPriorityClearableIds = [...new Set([...(result.recentPriorityClearableIds || []), ...preserved])];
          }
        }
      }
      if (result.recentPriorityClearableComplete !== false) {
        if (clearableRetry.timer != null) {
          clearTimeout(clearableRetry.timer);
          clearableRetry.timer = null;
        }
        clearableRetry.attempts = 0;
        if (typeof sidebarDeferredReadRefreshIds !== "undefined" && sidebarDeferredReadRefreshIds.size) {
          const clearableSet = new Set(result.recentPriorityClearableIds || []);
          const prioritySet = new Set(result.recentPriorityIds || []);
          for (const id of [...sidebarDeferredReadRefreshIds]) {
            if (clearableSet.has(id) || !prioritySet.has(id) || !sidebarReadRefreshSuppressions.has(id)) {
              sidebarDeferredReadRefreshIds.delete(id);
            }
          }
        }
      }
      if (!sameSidebarValue(getSidebar(), result)) {
        setSidebar(result);
        cacheDisplayData("sidebar", "main", sidebarSnapshot(result));
        renderSidebar();
      }
      // 侧栏没有变化时，会话也可能刚完成加载或恢复连接；同时覆盖项目分组内未出现在 recent/pinned 的会话。
      const selected = [...getSidebar().recent, ...getSidebar().pinnedThreads, ...(getSidebar().projects || []).flatMap(project => project.threads || [])].find(
        item => item.id === readMainSessionState().selectedId,
      );
      reconcileSelectedThread(selected);
      if (selected?.hasUnreadTurn && !isActiveThread()) void markVisibleThreadRead().catch(error => notice(error.message, true));
      // 若本次侧栏读取期间服务端优先事项代次并发变化导致 recentPriorityClearableIds 被保守置空，
      // 先立即补拉一次；若高频并发执行会话导致立即重试仍不完整，按 [600, 1500, 3000]ms 有界退避重试，
      // 避免清除按钮消失或其余空闲会话的“移出分组”永久置灰。
      if (result.recentPriorityClearableComplete === false && !request.again) {
        if (!request.clearableRetried) {
          request.clearableRetried = true;
          request.again = true;
          request.nextCursor = null;
        } else {
          const backoffDelays = [600, 1_500, 3_000];
          if (clearableRetry.attempts < backoffDelays.length && clearableRetry.timer == null && !document.hidden && !getPageLeaving()) {
            const delay = backoffDelays[clearableRetry.attempts++];
            clearableRetry.timer = setTimeout(() => {
              clearableRetry.timer = null;
              if (getPageLeaving() || document.hidden || !session || session.device.id !== deviceId) return;
              void loadSidebar(null, { fresh: true, resourcePriority: "background", _clearableBackoff: true }).catch(() => {});
            }, delay);
          }
        }
      }
    } while (request.again && deviceId === session?.device.id && version === sidebarVersion);
  })();
  request.promise = promise;
  setSidebarRequest(request);
  try {
    await promise;
  } finally {
    request.releasePriority?.();
    if (sidebarRequest?.promise === promise) setSidebarRequest(null);
  }
}
function captureSidebarPopup(root) {
  const popup = activePopup && root.contains(activePopup.trigger) ? activePopup : null;
  if (!popup) return null;
  const box = popup.trigger.getBoundingClientRect();
  return {
    popup,
    id: popup.trigger.id,
    position: popup.position ? { x: popup.position.x - box.left, y: popup.position.y - box.top } : null,
  };
}
function restoreSidebarPopup(state) {
  if (!state || activePopup !== state.popup) return;
  const { popup } = state,
    trigger = document.getElementById(state.id);
  if (!trigger || trigger.disabled) {
    closePopup();
    return;
  }
  // 用户要求右键菜单不能因侧栏刷新再次弹出，也不能沿用刷新前的屏幕坐标；
  // 侧栏原位复用同一触发按钮时直接保留原绑定并跳过无变化菜单重建，换绑新行时按行内偏移重算锚点。
  const sameTrigger = popup.trigger === trigger;
  if (!sameTrigger) {
    popup.trigger.setAttribute("aria-expanded", "false");
    popup.trigger.removeAttribute("aria-controls");
    popup.trigger = trigger;
  }
  if (state.position) {
    const box = trigger.getBoundingClientRect();
    popup.position = { x: box.left + state.position.x, y: box.top + state.position.y };
  }
  if (!sameTrigger) {
    trigger.setAttribute("aria-expanded", "true");
    trigger.setAttribute("aria-controls", popup.node.id);
  }
  renderPopup(sameTrigger ? { skipUnchanged: true } : undefined);
}

async function clearRecentPriority(ids, scope, { single = false } = {}) {
  const globalOnline = anyBackendConnected();
  if (!scope || scope !== privateInputScope(session) || session.readOnly || !globalOnline || priorityClearRequest?.scope === scope || !ids.length) return;
  const request = { scope };
  const current = () => scope === privateInputScope(session);
  priorityClearRequest = request;
  renderSidebar();
  let needsBlockingRefresh = true;
  let needsBackgroundRefresh = false;
  const submittedIds = ids.slice(0, 4096);
  const receiptId = randomId();
  const suppressionKey = receiptId ? `req:${receiptId}` : null;
  const versionBefore = typeof sidebarVersion === "number" ? sidebarVersion : null;
  if (suppressionKey && typeof sidebarPriorityRefreshSuppressions !== "undefined") {
    const now = Date.now();
    for (const [key, expiresAt] of sidebarPriorityRefreshSuppressions) {
      if (expiresAt < now) sidebarPriorityRefreshSuppressions.delete(key);
    }
    // 必须在发起请求前预先登记本次请求 ID，防止 WS/SSE 广播早于 HTTP 回执刷盘到达导致回声抑制失效。
    sidebarPriorityRefreshSuppressions.set(suppressionKey, now + 30_000);
  }
  try {
    // 只发送点击时的候选项；不乐观删行，必须等服务端核对落盘后的权威结果。
    // 单次请求最多提交 4096 个会话 ID，与服务端 MAX_CLEAR_IDS 一致；不截断显示名单。
    const payload = { threadIds: submittedIds, enabledInstanceIds: enabledInstanceIds() };
    const result = receiptId ? await mutate("clearRecentPriority", payload, { receiptId }) : await mutate("clearRecentPriority", payload);
    if (!current()) {
      if (suppressionKey && typeof sidebarPriorityRefreshSuppressions !== "undefined") {
        sidebarPriorityRefreshSuppressions.delete(suppressionKey);
      }
      return;
    }
    if (!result.removed) {
      if (suppressionKey && typeof sidebarPriorityRefreshSuppressions !== "undefined") {
        sidebarPriorityRefreshSuppressions.delete(suppressionKey);
      }
      notice(single ? "该会话当前非空闲或存在未读，未移出分组。" : "没有仍可清除的已读会话。");
    } else if (Array.isArray(result.recentPriorityIds) && getSidebar()) {
      // 用户要求移出分组与清除已读会话响应快捷：服务端已核对并返回最新权威名单时直接应用到本地侧栏，
      // 跳过关键路径上的二次串行全量 loadSidebar；若仅部分移出、跨服务重启代次或打断了旧在途侧栏则在后台非阻塞补齐最新行状态。
      const serverRev = Number.isInteger(result.priorityRevision) ? result.priorityRevision : null;
      const localRev = Number.isInteger(getSidebar().priorityRevision) ? getSidebar().priorityRevision : null;
      const serverEpoch = typeof result.priorityEpoch === "string" && result.priorityEpoch ? result.priorityEpoch : null;
      const localEpoch = typeof getSidebar().priorityEpoch === "string" && getSidebar().priorityEpoch ? getSidebar().priorityEpoch : null;
      const epochChanged = serverEpoch !== null && localEpoch !== null && serverEpoch !== localEpoch;
      const sameEpoch = !epochChanged && ((serverEpoch !== null && localEpoch !== null) || (serverEpoch === null && localEpoch === null));
      const staleByRev = sameEpoch && serverRev !== null && localRev !== null && serverRev <= localRev;
      const concurrentLegacySidebar = localRev === null && versionBefore !== null && typeof sidebarVersion === "number" && sidebarVersion !== versionBefore;
      if (!staleByRev) {
        if (concurrentLegacySidebar) {
          // 旧版侧栏快照不含 priorityRevision 且请求期间已被其他读取更新：避免用旧回执倒写，改后台补拉。
          needsBackgroundRefresh = true;
        } else {
          const remainingIds = new Set(result.recentPriorityIds);
          const removedIds = new Set(Array.isArray(result.removedIds) ? result.removedIds : []);
          getSidebar().recentPriorityIds = result.recentPriorityIds;
          if (serverRev !== null) getSidebar().priorityRevision = serverRev;
          if (serverEpoch !== null) getSidebar().priorityEpoch = serverEpoch;
          if (Array.isArray(getSidebar().recentPriorityClearableIds)) {
            getSidebar().recentPriorityClearableIds = getSidebar().recentPriorityClearableIds.filter(id => remainingIds.has(id) && !removedIds.has(id));
          }
          if (typeof sidebarVersion === "number") {
            setSidebarVersion(sidebarVersion + 1);
          }
          if (typeof sidebarRequest !== "undefined" && sidebarRequest && sidebarRequest.deviceId === session?.device.id) {
            // 主动中止被作废的在途侧栏请求并转后台重拉，避免后续刷新合并进旧请求被静默丢弃或漏同步其他变化。
            sidebarRequest.controller?.abort?.();
            setSidebarRequest(null);
            needsBackgroundRefresh = true;
          }
          cacheDisplayData("sidebar", "main", sidebarSnapshot(getSidebar()));
          if (epochChanged) needsBackgroundRefresh = true;
        }
      } else if (getSidebar().recentPriorityClearableComplete === false) {
        // 并发在途侧栏可能早于回执落入相同 priorityRevision 但 recentPriorityClearableIds 为保守空表，须后台补拉完整可清除名单。
        needsBackgroundRefresh = true;
      }
      if (!suppressionKey && serverRev !== null && typeof sidebarPriorityRefreshSuppressions !== "undefined") {
        const now = Date.now();
        for (const [key, expiresAt] of sidebarPriorityRefreshSuppressions) {
          if (expiresAt < now) sidebarPriorityRefreshSuppressions.delete(key);
        }
        sidebarPriorityRefreshSuppressions.set(`rev:${serverRev}`, now + 10_000);
      }
      needsBlockingRefresh = false;
      if (!staleByRev && result.removed < submittedIds.length) needsBackgroundRefresh = true;
    } else if (suppressionKey && typeof sidebarPriorityRefreshSuppressions !== "undefined") {
      sidebarPriorityRefreshSuppressions.delete(suppressionKey);
    }
  } catch (error) {
    if (suppressionKey && typeof sidebarPriorityRefreshSuppressions !== "undefined") {
      sidebarPriorityRefreshSuppressions.delete(suppressionKey);
    }
    if (current()) notice(error.message, true);
  } finally {
    if (current() && needsBlockingRefresh) {
      try {
        await loadSidebar(null, { fresh: true });
      } catch (error) {
        if (current()) notice(error.message, true);
      }
    }
    if (priorityClearRequest === request) priorityClearRequest = null;
    if (current()) renderSidebar();
    if (current() && needsBackgroundRefresh) {
      void loadSidebar(null, { fresh: true }).catch(() => {});
    }
  }
}

const PRIORITY_STATUS_SORT_STORAGE_PREFIX = "elves-priority-status-order-v1:";
const PRIORITY_STATUS_SORT_MAX_IDS = 4096;
// 用户要求“状态优先”排序避免当前查看会话未读变已读或处理排队消息时立即下沉跳位：
// 1. 当前正在查看的主会话变为已读空闲后持续原地保位，不启动下沉倒计时，直到切离会话或离开会话页；
// 2. 切离无草稿会话后保留 4000ms 短缓冲（3～5 秒区间），存在未发送草稿时延长至 10000ms；
// 3. 非当前会话从待处理变为已消除统一保留 3000ms 防抖宽限（吸收三端 750ms 队列出队到 turn/started 空窗与审批恢复间隙）；
// 4. 倒计时到期时若指针悬停在优先事项区、正在按压或侧栏弹层展开，延后到交互结束后结算，避免在指针下跳行。
const PRIORITY_DEMOTION_LEAVE_DELAY_MS = 4_000;
const PRIORITY_DEMOTION_DRAFT_LEAVE_DELAY_MS = 10_000;
const PRIORITY_DEMOTION_IDLE_GRACE_MS = 3_000;
const PRIORITY_DEMOTION_POPUP_RECHECK_MS = 250;
let priorityStatusOrderCache = { scope: null, mode: null, state: null, observedRaw: null };
let priorityStatusStorageProjectionOnly = false;
let priorityDemotionState = { scope: null, entries: new Map(), popupRecheckTimer: null };

function clearPriorityDemotionState(nextScope = null) {
  for (const entry of priorityDemotionState.entries.values()) {
    if (entry.timer != null) clearTimeout(entry.timer);
  }
  priorityDemotionState.entries.clear();
  if (priorityDemotionState.popupRecheckTimer != null) {
    clearTimeout(priorityDemotionState.popupRecheckTimer);
    priorityDemotionState.popupRecheckTimer = null;
  }
  priorityDemotionState.scope = nextScope;
}

function focusedRecentPriorityThreadId() {
  const workspace =
    typeof document?.querySelector === "function"
      ? document.querySelector(".workspace")
      : typeof document?.body?.querySelector === "function"
        ? document.body.querySelector(".workspace")
        : null;
  if (workspace?.hidden === true) return null;
  const mainState = readMainSessionState();
  if (mainState?.creating === true) return null;
  // 手机/整页进入当前主会话的侧边会话或子智能体时，仍视为正在处理所属主会话，避免误触发主会话切离下沉。
  const related = typeof relatedSessionView !== "undefined" ? relatedSessionView : null;
  const relatedOwner = related?.parentThreadId || related?.openedFromThreadId;
  if (typeof relatedOwner === "string" && relatedOwner) return relatedOwner;
  return typeof mainState?.selectedId === "string" && mainState.selectedId ? mainState.selectedId : null;
}

function isPriorityDemotionBlocked() {
  const root = $("#sidebar-content");
  if (!root) return false;
  if (root._sidebarPressGuard?.active === true) return true;
  if (root._priorityHoverGuard?.hovering === true) return true;
  if (typeof activePopup !== "undefined" && activePopup && root.contains?.(activePopup.trigger)) return true;
  return false;
}

function hasExpiredPriorityDemotion(now = Date.now()) {
  for (const entry of priorityDemotionState.entries.values()) {
    if (entry.mode === "grace" && Number.isFinite(entry.dueAt) && now >= entry.dueAt) return true;
  }
  return false;
}

function schedulePriorityDemotionPopupRecheck() {
  if (priorityDemotionState.popupRecheckTimer != null || typeof setTimeout !== "function") return;
  priorityDemotionState.popupRecheckTimer = setTimeout(() => {
    priorityDemotionState.popupRecheckTimer = null;
    triggerPriorityDemotionCheck();
  }, PRIORITY_DEMOTION_POPUP_RECHECK_MS);
}

function triggerPriorityDemotionCheck() {
  if (sidebarFilters.prioritySort !== "status" || !getSidebar()) return;
  const root = $("#sidebar-content");
  if (!root || !root.isConnected) return;
  if (!hasExpiredPriorityDemotion()) return;
  if (isPriorityDemotionBlocked()) {
    // 悬停与按压结束会主动唤醒；若仅因侧栏弹层菜单开启而延后，使用轻量短轮询在菜单关闭后自动补绘。
    if (root._sidebarPressGuard?.active !== true && root._priorityHoverGuard?.hovering !== true) {
      schedulePriorityDemotionPopupRecheck();
    }
    return;
  }
  if (priorityDemotionState.popupRecheckTimer != null) {
    clearTimeout(priorityDemotionState.popupRecheckTimer);
    priorityDemotionState.popupRecheckTimer = null;
  }
  renderSidebar();
}

function schedulePriorityDemotionTimer(entry, now) {
  if (typeof setTimeout !== "function") return;
  if (entry.timer != null) clearTimeout(entry.timer);
  const delay = Math.max(0, (entry.dueAt ?? now) - now);
  entry.timer = setTimeout(() => {
    entry.timer = null;
    triggerPriorityDemotionCheck();
  }, delay);
}

function resolveEffectivePriorityPending(scope, previous, baseIds, pendingById) {
  if (priorityDemotionState.scope !== scope) {
    clearPriorityDemotionState(scope);
  }
  // 首次切入“状态优先”尚无上一帧演进态时，按当前真实状态一次性分层，不人为把已读旧会话滞留在待处理层。
  if (!previous || !Array.isArray(previous.order) || !previous.order.length) {
    clearPriorityDemotionState(scope);
    return { effectivePending: pendingById, demotedIds: new Set() };
  }
  const baseSet = new Set(baseIds || []);
  for (const [id, entry] of [...priorityDemotionState.entries.entries()]) {
    if (!baseSet.has(id)) {
      if (entry.timer != null) clearTimeout(entry.timer);
      priorityDemotionState.entries.delete(id);
    }
  }
  const now = Date.now();
  const focusedId = focusedRecentPriorityThreadId();
  const blocked = isPriorityDemotionBlocked();
  const effectivePending = new Map();
  const demotedIds = new Set();
  let needsPopupRecheck = false;
  for (const id of baseIds || []) {
    if (!pendingById.has(id)) continue;
    const rawPending = pendingById.get(id) === true;
    const wasPending = previous.pending?.get(id) === true;
    const existing = priorityDemotionState.entries.get(id) || null;
    if (rawPending) {
      if (existing) {
        if (existing.timer != null) clearTimeout(existing.timer);
        priorityDemotionState.entries.delete(id);
      }
      effectivePending.set(id, true);
      continue;
    }
    if (!wasPending) {
      if (existing) {
        if (existing.timer != null) clearTimeout(existing.timer);
        priorityDemotionState.entries.delete(id);
      }
      effectivePending.set(id, false);
      continue;
    }
    // 以下为 wasPending === true && rawPending === false 的状态消除过渡期：
    if (focusedId === id) {
      if (existing?.timer != null) clearTimeout(existing.timer);
      priorityDemotionState.entries.set(id, { mode: "focus-hold", dueAt: null, timer: null });
      effectivePending.set(id, true);
      continue;
    }
    if (!existing) {
      const entry = { mode: "grace", dueAt: now + PRIORITY_DEMOTION_IDLE_GRACE_MS, timer: null };
      priorityDemotionState.entries.set(id, entry);
      schedulePriorityDemotionTimer(entry, now);
      effectivePending.set(id, true);
      continue;
    }
    if (existing.mode === "focus-hold") {
      const hasDraft = threadHasUnsentDraft(id);
      const delay = hasDraft ? PRIORITY_DEMOTION_DRAFT_LEAVE_DELAY_MS : PRIORITY_DEMOTION_LEAVE_DELAY_MS;
      existing.mode = "grace";
      existing.dueAt = now + delay;
      schedulePriorityDemotionTimer(existing, now);
      effectivePending.set(id, true);
      continue;
    }
    if (Number.isFinite(existing.dueAt) && now < existing.dueAt) {
      if (existing.timer == null) schedulePriorityDemotionTimer(existing, now);
      effectivePending.set(id, true);
      continue;
    }
    if (blocked) {
      const root = $("#sidebar-content");
      if (root?._sidebarPressGuard?.active !== true && root?._priorityHoverGuard?.hovering !== true) {
        needsPopupRecheck = true;
      }
      effectivePending.set(id, true);
      continue;
    }
    if (existing.timer != null) clearTimeout(existing.timer);
    priorityDemotionState.entries.delete(id);
    effectivePending.set(id, false);
    demotedIds.add(id);
  }
  if (needsPopupRecheck) {
    schedulePriorityDemotionPopupRecheck();
  } else if (!hasExpiredPriorityDemotion(now) && priorityDemotionState.popupRecheckTimer != null) {
    clearTimeout(priorityDemotionState.popupRecheckTimer);
    priorityDemotionState.popupRecheckTimer = null;
  }
  return { effectivePending, demotedIds };
}

function recentPriorityOrderStorageKey(scope) {
  return typeof scope === "string" && scope && scope.length <= 1024 ? `${PRIORITY_STATUS_SORT_STORAGE_PREFIX}${encodeURIComponent(scope)}` : null;
}

// 严格隐私模式或受限 WebView 访问 globalThis.localStorage getter 本身即可能抛 SecurityError，
// 必须在函数体 try/catch 内惰性获取，禁止放到参数默认值表达式中绕过捕获。
function resolvePriorityOrderStorage(storage) {
  if (storage !== undefined) return storage;
  try {
    return globalThis.localStorage;
  } catch {
    return null;
  }
}

function parsePersistedPriorityStatusOrder(raw) {
  if (!raw || typeof raw !== "string") return null;
  try {
    const record = JSON.parse(raw);
    if (record?.version !== 1 || !Array.isArray(record.order) || !Array.isArray(record.pending)) return null;
    const order = [];
    const seen = new Set();
    for (const id of record.order) {
      if (typeof id !== "string" || !id || seen.has(id)) continue;
      seen.add(id);
      order.push(id);
      if (order.length >= PRIORITY_STATUS_SORT_MAX_IDS) break;
    }
    const pendingSet = new Set(record.pending.filter(id => typeof id === "string" && seen.has(id)));
    const pending = new Map(order.map(id => [id, pendingSet.has(id)]));
    return { order, pending, observedRaw: raw };
  } catch {
    return null;
  }
}

function readRawPersistedPriorityStatusOrder(scope, storage = undefined) {
  const target = resolvePriorityOrderStorage(storage);
  const key = recentPriorityOrderStorageKey(scope);
  if (!key || typeof target?.getItem !== "function") return { available: false, raw: null };
  try {
    return { available: true, raw: target.getItem(key) };
  } catch {
    return { available: false, raw: null };
  }
}

function writePersistedPriorityStatusOrder(scope, state, observedRaw = null, storage = undefined) {
  const target = resolvePriorityOrderStorage(storage);
  const key = recentPriorityOrderStorageKey(scope);
  if (!key || typeof target?.setItem !== "function") return { serialized: "", persisted: false };
  const order = state.order.slice(0, PRIORITY_STATUS_SORT_MAX_IDS);
  const pending = order.filter(id => state.pending.get(id) === true);
  const serialized = JSON.stringify({ version: 1, order, pending });
  if (serialized === observedRaw) return { serialized, persisted: true };
  try {
    target.setItem(key, serialized);
    return { serialized, persisted: true };
  } catch {
    return { serialized, persisted: false };
  }
}

function clearPersistedPriorityStatusOrder(scope, storage = undefined) {
  const target = resolvePriorityOrderStorage(storage);
  const key = recentPriorityOrderStorageKey(scope);
  if (!key || typeof target?.removeItem !== "function") return;
  try {
    target.removeItem(key);
  } catch {}
}

// 浏览器多标签页/多窗口共享同一授权 scope 时，监听其他页对状态优先序的写入或清空：
// 严格只做只读投影重绘，绝不在 storage 回调中回写或删写 localStorage，杜绝跨页乒乓循环与陈旧快照覆写新序。
export function installSidebarPrioritySortSync() {
  if (typeof window?.addEventListener !== "function") return;
  window.addEventListener("storage", event => {
    const scope = privateInputScope(session);
    const key = recentPriorityOrderStorageKey(scope);
    if (!key || (event.key !== null && event.key !== key)) return;
    priorityStatusOrderCache = { scope: null, mode: null, state: null, observedRaw: null };
    if (event.newValue === null) clearPriorityDemotionState(null);
    if (document.hidden || sidebarFilters.prioritySort !== "status" || event.newValue === null) return;
    if (!$("#sidebar-content")) return;
    priorityStatusStorageProjectionOnly = true;
    try {
      renderSidebar();
    } finally {
      priorityStatusStorageProjectionOnly = false;
    }
  });
}

// 用户要求优先事项“状态优先”按会话状态优先排序，未读会话与正在处理排队消息的会话同样属于待处理状态会话；
// 等待审批/回复、执行中、执行异常、未读以及存在未暂停待自动派发队列（含侧边聚合）为待处理层，
// 已读空闲（含仅后台任务、仅待定时发送）为已消除层，外部占用（externalWriter）穿透看底层真实状态。
export function isRecentPriorityPendingState(item) {
  if (item?.hasActiveQueue === true || item?.sideThreadAttention?.activeQueue === true) return true;
  return !["idle", "scheduled", "background"].includes(sidebarAttentionState({ ...item, externalWriter: false }));
}

// 用户要求“状态优先”排序规则：
// 1. 待处理状态会话始终排在状态已消除（已读空闲）会话之前；
// 2. 新会话首次加入优先事项且待处理，以及已消除会话重新激活为待处理时，排入待处理层最前面；
// 3. 同在待处理层的会话之间发生状态互转（如第 3 个未读变为执行中、等待审批或执行异常）时严格保留原位，不互相挤压；
// 4. 只有前置会话正式状态消除沉入已消除层顶部（或被移出/删除）后，后方待处理会话才顺次前移；
// 5. 首次加入但当前已消除的会话（如分支出的空闲会话）排入已消除层最前面，仍位于全部待处理会话之后。
export function reconcileRecentPriorityStatusState(previous, baseIds, pendingById) {
  const uniqueBaseIds = [];
  const baseSet = new Set();
  for (const id of baseIds || []) {
    if (typeof id !== "string" || !id || baseSet.has(id)) continue;
    // 尚未加载进目录且历史从未追踪过的 ID 暂不纳入追踪，避免把未加载分页或禁用实例的未读会话伪造为已消除落盘。
    if (!pendingById.has(id) && !previous?.pending?.has(id)) continue;
    baseSet.add(id);
    uniqueBaseIds.push(id);
  }
  const nextPending = new Map();
  for (const id of uniqueBaseIds) {
    nextPending.set(id, pendingById.has(id) ? pendingById.get(id) === true : previous?.pending?.get(id) === true);
  }
  if (!previous || !Array.isArray(previous.order) || !previous.order.length) {
    const pending = uniqueBaseIds.filter(id => nextPending.get(id));
    const cleared = uniqueBaseIds.filter(id => !nextPending.get(id));
    return { order: [...pending, ...cleared], pending: nextPending };
  }
  const prevKnown = new Set();
  const stayPending = [];
  const reactivated = [];
  const justCleared = [];
  const stayCleared = [];
  for (const id of previous.order) {
    if (!baseSet.has(id) || prevKnown.has(id)) continue;
    prevKnown.add(id);
    const wasPending = previous.pending?.get(id) === true;
    const nowPending = nextPending.get(id) === true;
    if (wasPending && nowPending) stayPending.push(id);
    else if (!wasPending && nowPending) reactivated.push(id);
    else if (wasPending && !nowPending) justCleared.push(id);
    else stayCleared.push(id);
  }
  const addedPending = [];
  const addedCleared = [];
  for (const id of uniqueBaseIds) {
    if (prevKnown.has(id)) continue;
    if (nextPending.get(id)) addedPending.push(id);
    else addedCleared.push(id);
  }
  return {
    order: [...addedPending, ...reactivated, ...stayPending, ...addedCleared, ...justCleared, ...stayCleared],
    pending: nextPending,
  };
}

function resetPriorityStatusOrderForDefault(scope, authoritative) {
  // 仅在权威确认当前偏好为“加入顺序”时清空持久化缓存；共享设置瞬时未就绪/失联不得擦除已有防挤压序。
  if (authoritative) {
    clearPriorityDemotionState(null);
    clearPersistedPriorityStatusOrder(scope);
    priorityStatusOrderCache = { scope, mode: "default", state: null, observedRaw: null };
  } else if (priorityStatusOrderCache.scope !== scope) {
    clearPriorityDemotionState(null);
    priorityStatusOrderCache = { scope, mode: null, state: null, observedRaw: null };
  }
}

// 冷启动展示缓存（sidebarSnapshot）已剥离全部实时状态字段：纯只读投影已保存的状态优先序，
// 绝不覆写内存状态机或 localStorage，防止首读返回前被单条 SSE/请求挤压前置未消除会话。
function projectRecentPriorityReadOnly(scope, baseIds) {
  const uniqueBaseIds = [];
  const baseSet = new Set();
  for (const id of baseIds || []) {
    if (typeof id !== "string" || !id || baseSet.has(id)) continue;
    baseSet.add(id);
    uniqueBaseIds.push(id);
  }
  const { available, raw } = readRawPersistedPriorityStatusOrder(scope);
  let knownOrder = null;
  if (
    priorityStatusOrderCache.scope === scope &&
    priorityStatusOrderCache.mode === "status" &&
    priorityStatusOrderCache.state &&
    (!available || raw === priorityStatusOrderCache.observedRaw)
  ) {
    knownOrder = priorityStatusOrderCache.state.order;
  } else if (available) {
    knownOrder = parsePersistedPriorityStatusOrder(raw)?.order || null;
  }
  if (!knownOrder?.length) return uniqueBaseIds;
  const placed = new Set();
  const projected = [];
  for (const id of knownOrder) {
    if (baseSet.has(id) && !placed.has(id)) {
      placed.add(id);
      projected.push(id);
    }
  }
  for (const id of uniqueBaseIds) {
    if (!placed.has(id)) projected.push(id);
  }
  return projected;
}

function orderRecentPriorityByStatus(scope, baseIds, pendingById) {
  const { available, raw } = readRawPersistedPriorityStatusOrder(scope);
  let previous = null;
  if (
    priorityStatusOrderCache.scope === scope &&
    priorityStatusOrderCache.mode === "status" &&
    priorityStatusOrderCache.state &&
    (!available || raw === priorityStatusOrderCache.observedRaw)
  ) {
    previous = priorityStatusOrderCache.state;
  } else if (available) {
    const persisted = parsePersistedPriorityStatusOrder(raw);
    if (persisted) {
      previous = { order: persisted.order, pending: persisted.pending };
      priorityStatusOrderCache = { scope, mode: "status", state: previous, observedRaw: persisted.observedRaw };
    } else {
      priorityStatusOrderCache = { scope, mode: "status", state: null, observedRaw: raw };
    }
  } else {
    priorityStatusOrderCache = { scope, mode: "status", state: null, observedRaw: null };
  }
  const { effectivePending, demotedIds } = resolveEffectivePriorityPending(scope, previous, baseIds, pendingById);
  const next = reconcileRecentPriorityStatusState(previous, baseIds, effectivePending);
  const { serialized, persisted } = writePersistedPriorityStatusOrder(scope, next, available ? raw : null);
  // 配额满导致 setItem 失败时保留本次观察到的磁盘 raw，避免下一帧误判为跨页修改而将内存最新序回滚到旧快照。
  priorityStatusOrderCache = {
    scope,
    mode: "status",
    state: next,
    observedRaw: available ? (persisted ? serialized : raw) : null,
  };
  return { order: next.order, effectivePending: next.pending, demotedIds };
}

export function createPriorityHoverDeactivateHandler(root, hoverGuard, setHovering) {
  return () => {
    if (!root.isConnected) {
      hoverGuard.dispose();
      return;
    }
    setHovering(false);
  };
}

export function loadNextSidebarPage(deps = null) {
  const loadPage = typeof deps?.loadPage === "function" ? deps.loadPage : loadSidebar;
  const readSidebar = typeof deps?.readSidebar === "function" ? deps.readSidebar : getSidebar;
  const notifyError = typeof deps?.notifyError === "function" ? deps.notifyError : notice;
  void loadPage(readSidebar().nextCursor).catch(error => notifyError(error.message, true));
}

export function createPrioritySortSwitchAction(targetSort, currentSort, allowPendingSortSwitch, changePrioritySort) {
  return () => {
    const allowPending = typeof allowPendingSortSwitch === "function" ? allowPendingSortSwitch() : allowPendingSortSwitch === true;
    if (currentSort !== targetSort || allowPending) changePrioritySort?.(targetSort);
  };
}

export function recentPriorityMenuOptions(
  showPinned,
  togglePinnedSection,
  prioritySort = "default",
  changePrioritySort = null,
  { disabled = false, disabledReason = "", allowPendingSortSwitch = false } = {},
) {
  const currentSort = prioritySort === "status" ? "status" : "default";
  const accessible = label => (disabled && disabledReason ? `${label}：${disabledReason}` : label);
  // 用户要求“优先事项”更多功能菜单采用方案 B（紧凑单行，176px 起自适应）：
  // 1) 上方“分组显示”保留独立开关“置顶”（表示显示置顶分组，不修改会话真实置顶状态）；
  // 2) 分隔线下方“排序规则”提供互斥单选项“加入顺序”（默认）与“状态优先”，同一时间仅可选中一项；
  // 3) 全部菜单项的选中勾号统一复用公共菜单默认“✓”，避免“置顶”与其他选项勾号效果不统一。
  return [
    {
      value: "pinned",
      groupLabel: "分组显示",
      label: "置顶",
      accessibleLabel: accessible("置顶"),
      icon: "pin",
      checkable: true,
      selected: showPinned === true,
      keepOpen: true,
      disabled,
      action: togglePinnedSection,
    },
    {
      value: "prioritySort:default",
      separatorBefore: true,
      groupLabel: "排序规则",
      label: "加入顺序",
      accessibleLabel: accessible("加入顺序"),
      icon: "sortOrder",
      role: "menuitemradio",
      selected: currentSort === "default",
      keepOpen: true,
      disabled,
      action: createPrioritySortSwitchAction("default", currentSort, allowPendingSortSwitch, changePrioritySort),
    },
    {
      value: "prioritySort:status",
      label: "状态优先",
      accessibleLabel: accessible("状态优先"),
      icon: "sortStatus",
      role: "menuitemradio",
      selected: currentSort === "status",
      keepOpen: true,
      disabled,
      action: createPrioritySortSwitchAction("status", currentSort, allowPendingSortSwitch, changePrioritySort),
    },
  ];
}
export function renderSidebar() {
  // 页面隐藏（最小化/收进托盘/窗口遮挡/切后台）期间收到实时状态事件时，仅同步内存过滤与桌面托盘未读角标，
  // 跳过侧栏 DOM 重排与隐藏态星轨图标挂载；切回前台时由 features/session/page-lifecycle.js 经 flushDeferredSidebarRender() 立即补绘。
  if (typeof document !== "undefined" && document.hidden === true) {
    if (getSidebar()) {
      filterDeletedSidebar(getSidebar());
      filterSideThreadSidebar(getSidebar());
      syncClientUnreadBadge();
    }
    const hiddenRoot = $("#sidebar-content");
    if (hiddenRoot) {
      const projectionOnly = typeof priorityStatusStorageProjectionOnly === "boolean" && priorityStatusStorageProjectionOnly;
      hiddenRoot._sidebarHiddenDeferredProjectionOnly = hiddenRoot._sidebarHiddenDeferred
        ? hiddenRoot._sidebarHiddenDeferredProjectionOnly && projectionOnly
        : projectionOnly;
      hiddenRoot._sidebarHiddenDeferred = true;
    }
    return;
  }
  renderSessionFilter();
  syncSideThreadUnread();
  const root = $("#sidebar-content");
  if (!root || !getSidebar()) return;
  root._sidebarHiddenDeferred = false;
  root._sidebarHiddenDeferredProjectionOnly = false;
  // 点击会话行或分组头期间（pointerdown 至 pointerup/click）若后台 SSE、轮询或切回窗口触发 renderSidebar()
  // 引起上方行增删位移或节点搬运，浏览器会把 click 派发给公共祖先而吞掉切换点击；
  // 在 #sidebar-content 上安装一次性按压守卫，按压期延后后台重绘，并在释放后下一宏任务补绘（click 命中后立即解锁）。
  let pressGuard = root._sidebarPressGuard;
  if (
    !pressGuard &&
    typeof root.addEventListener === "function" &&
    typeof window !== "undefined" &&
    typeof window.addEventListener === "function" &&
    typeof setTimeout === "function" &&
    typeof clearTimeout === "function"
  ) {
    const controller = typeof AbortController === "function" ? new AbortController() : null;
    const listenerOpts = (capture = false) => (controller ? (capture ? { capture: true, signal: controller.signal } : { signal: controller.signal }) : capture);
    pressGuard = {
      active: false,
      pointerId: null,
      pressedAnchor: null,
      deferred: false,
      deferredProjectionOnly: false,
      safetyTimer: null,
      flushTimer: null,
      dispose() {
        clearTimeout(pressGuard.safetyTimer);
        pressGuard.safetyTimer = null;
        clearTimeout(pressGuard.flushTimer);
        pressGuard.flushTimer = null;
        pressGuard.active = false;
        pressGuard.pointerId = null;
        pressGuard.pressedAnchor = null;
        pressGuard.deferred = false;
        pressGuard.deferredProjectionOnly = false;
        controller?.abort();
      },
    };
    const clearTimers = () => {
      clearTimeout(pressGuard.safetyTimer);
      pressGuard.safetyTimer = null;
      clearTimeout(pressGuard.flushTimer);
      pressGuard.flushTimer = null;
    };
    const flushDeferred = () => {
      clearTimers();
      pressGuard.active = false;
      pressGuard.pointerId = null;
      pressGuard.pressedAnchor = null;
      if (!root.isConnected) {
        pressGuard.dispose();
        return;
      }
      if (!pressGuard.deferred) {
        if (hasExpiredPriorityDemotion()) triggerPriorityDemotionCheck();
        return;
      }
      const projectionOnly = pressGuard.deferredProjectionOnly;
      pressGuard.deferred = false;
      pressGuard.deferredProjectionOnly = false;
      if (projectionOnly) {
        priorityStatusStorageProjectionOnly = true;
        try {
          renderSidebar();
        } finally {
          priorityStatusStorageProjectionOnly = false;
        }
      } else {
        renderSidebar();
      }
    };
    const scheduleFlush = (delay = 0) => {
      if (!pressGuard.active) return;
      clearTimeout(pressGuard.safetyTimer);
      pressGuard.safetyTimer = null;
      clearTimeout(pressGuard.flushTimer);
      // 行内 pointerup 即将触发 click：延后 60ms 兜底补绘，防止高负载/触控路径下宏任务抢跑于 click 搬运 DOM 吞点击；
      // 拖出释放/pointercancel/blur 不会产生 click，维持 0ms 下一宏任务立即补绘。正常点击由下方 click 捕获监听即时解锁。
      pressGuard.flushTimer = setTimeout(flushDeferred, delay);
    };
    root.addEventListener(
      "pointerdown",
      event => {
        if (!root.isConnected) {
          pressGuard.dispose();
          return;
        }
        if (event.isPrimary === false || (event.button != null && event.button !== 0)) return;
        const target = event.target?.nodeType === 1 ? event.target : event.target?.parentElement;
        const anchor = target?.closest?.(".thread-row, .project-header, .section-label, .load-more");
        if (!anchor) return;
        clearTimers();
        pressGuard.active = true;
        pressGuard.pointerId = event.pointerId ?? null;
        pressGuard.pressedAnchor = anchor;
        // 兜底 1500ms 自动释放，防止极端情况丢失 pointerup/cancel/blur 导致侧栏长期停更。
        pressGuard.safetyTimer = setTimeout(flushDeferred, 1500);
      },
      listenerOpts(true),
    );
    root.addEventListener(
      "click",
      () => {
        if (!root.isConnected) {
          pressGuard.dispose();
          return;
        }
        // click 已落入侧栏：立即释放按压锁，让本次点击触发的 selectThread/折叠等同步 renderSidebar 立即生效；
        // 若本次点击未同步重绘但期间有被延后的侧栏更新，在 click 冒泡结束后的下一宏任务补绘。
        if (pressGuard.active) {
          clearTimers();
          pressGuard.active = false;
          pressGuard.pointerId = null;
          pressGuard.pressedAnchor = null;
          if (pressGuard.deferred) pressGuard.flushTimer = setTimeout(flushDeferred, 0);
          else if (hasExpiredPriorityDemotion()) pressGuard.flushTimer = setTimeout(triggerPriorityDemotionCheck, 0);
        }
      },
      listenerOpts(true),
    );
    const onPointerRelease = event => {
      if (!root.isConnected) {
        pressGuard.dispose();
        return;
      }
      if (!pressGuard.active) return;
      if (pressGuard.pointerId != null && event.pointerId != null && event.pointerId !== pressGuard.pointerId) return;
      const target = event.target?.nodeType === 1 ? event.target : event.target?.parentElement;
      const sameRowUp =
        event.type === "pointerup" &&
        pressGuard.pressedAnchor &&
        target &&
        (pressGuard.pressedAnchor === target || pressGuard.pressedAnchor.contains?.(target));
      scheduleFlush(sameRowUp ? 60 : 0);
    };
    window.addEventListener("pointerup", onPointerRelease, listenerOpts(true));
    window.addEventListener("pointercancel", onPointerRelease, listenerOpts(true));
    window.addEventListener(
      "blur",
      () => {
        if (!root.isConnected) {
          pressGuard.dispose();
          return;
        }
        if (pressGuard.active) scheduleFlush();
      },
      listenerOpts(false),
    );
    root._sidebarPressGuard = pressGuard;
  }
  // 指针悬停在“优先事项”分组标题或列表体期间挂起到期沉降，离开后立即结算，防止用户准备点击时在指针底下跳行；
  // 仅跟踪 mouse/pen 指针，排除 touch 防止触屏点击后缺少 pointerleave 导致长期卡死不沉降。
  let hoverGuard = root._priorityHoverGuard;
  if (!hoverGuard && typeof root.addEventListener === "function") {
    const hoverController = typeof AbortController === "function" ? new AbortController() : null;
    const hoverOpts = hoverController ? { signal: hoverController.signal } : false;
    hoverGuard = {
      hovering: false,
      dispose() {
        hoverGuard.hovering = false;
        hoverController?.abort();
      },
    };
    const inPriorityArea = target => {
      const node = target?.nodeType === 1 ? target : target?.parentElement;
      if (!node) return false;
      const sec = root._sidebarDomCache?.sections?.get("list:priority");
      if (sec) return sec.heading.contains?.(node) === true || sec.body.contains?.(node) === true;
      return node.id === "sidebar-section-list%3Apriority" || !!node.closest?.(".priority-section-label");
    };
    const setHovering = next => {
      if (hoverGuard.hovering === next) return;
      hoverGuard.hovering = next;
      if (!next && hasExpiredPriorityDemotion()) triggerPriorityDemotionCheck();
    };
    const onPointerTrack = event => {
      if (!root.isConnected) {
        hoverGuard.dispose();
        return;
      }
      if (event.pointerType === "touch") return;
      setHovering(inPriorityArea(event.target));
    };
    const onHoverDeactivate = createPriorityHoverDeactivateHandler(root, hoverGuard, setHovering);
    root.addEventListener("pointermove", onPointerTrack, hoverOpts);
    root.addEventListener("pointerover", onPointerTrack, hoverOpts);
    root.addEventListener("pointerleave", onHoverDeactivate, hoverOpts);
    if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
      window.addEventListener("blur", onHoverDeactivate, hoverOpts);
    }
    if (typeof document !== "undefined" && typeof document.addEventListener === "function") {
      document.addEventListener(
        "visibilitychange",
        () => {
          if (!root.isConnected) {
            hoverGuard.dispose();
            return;
          }
          if (document.hidden) setHovering(false);
        },
        hoverOpts,
      );
    }
    root._priorityHoverGuard = hoverGuard;
  }
  if (pressGuard?.active) {
    if (!root.isConnected) {
      pressGuard.dispose();
    } else {
      // 若按压期间仅收到跨页 storage 触发的只读投影重绘，松手补绘须保持只读投影防止回写；
      // 一旦夹杂本页权威刷新则降为 false，松手后执行正常状态演进。
      pressGuard.deferredProjectionOnly = pressGuard.deferred
        ? pressGuard.deferredProjectionOnly && priorityStatusStorageProjectionOnly
        : priorityStatusStorageProjectionOnly;
      pressGuard.deferred = true;
      return;
    }
  }
  if (pressGuard) {
    pressGuard.deferred = false;
    pressGuard.deferredProjectionOnly = false;
    clearTimeout(pressGuard.flushTimer);
    pressGuard.flushTimer = null;
  }
  // 用户要求当前主会话收到审批或问答立即提醒；正文里的新请求优先于尚未刷新的目录快照，所以选中会话只借用 thread.requests。
  // 执行与未读必须以侧栏条目为准：它随 turn/started、turn/completed、readState 事件和已读回执实时更新，
  // 而 thread.priority 只是上一次读取会话详情时的快照，不会跟着更新。用户要求进入会话后蓝点立即消失、
  // 当前会话执行完成不留蓝点；以前这里用 thread.priority 覆盖，已读回执成功后选中会话的蓝点（或执行圈）
  // 会一直停在旧快照上，直到切换到别的会话才消失。三实例详情均带服务端 priority，必须统一以侧栏条目为准。
  const attentionItemFor = item =>
    item.id === readMainSessionState().thread?.id && Array.isArray(readMainSessionState().thread.requests)
      ? { ...item, requests: readMainSessionState().thread.requests }
      : item;
  const attentionFor = item => sidebarAttentionState(attentionItemFor(item));
  restoreSidebarPreferences();
  filterDeletedSidebar(getSidebar());
  filterSideThreadSidebar(getSidebar());
  syncClientUnreadBadge();
  const scrollTop = root.scrollTop;
  const popupState = captureSidebarPopup(root);
  const focusId = root.contains(document.activeElement) ? document.activeElement.id : null;
  const focusedThread = document.activeElement.closest(".thread-row")?.dataset.threadId;
  const focusedMenu = document.activeElement.classList.contains("row-menu-button");
  // 用户反馈切换会话或悬停侧栏时会话行与“…”更多按钮反复闪烁：
  // 侧栏按稳定键原位复用分组、项目头、会话行及 .row-menu-button 节点，仅同步有变化的属性与位置，
  // 禁止无差别 root.replaceChildren() 销毁重建触发全局 button 的 150ms 透明度/背景过渡。
  const reconcileDomChildren = (parent, desired) => {
    if (typeof parent.insertBefore !== "function" || typeof parent.removeChild !== "function") {
      parent.replaceChildren(...desired);
      return;
    }
    const keep = new Set(desired);
    for (const child of [...parent.children]) {
      if (!keep.has(child)) parent.removeChild(child);
    }
    for (let index = 0; index < desired.length; index++) {
      const next = desired[index];
      const current = parent.children[index] || null;
      if (current !== next) parent.insertBefore(next, current);
    }
  };
  const domCache =
    root._sidebarDomCache ||
    (root._sidebarDomCache = {
      sections: new Map(),
      projects: new Map(),
      rows: new Map(),
      priorityControls: null,
      loadMores: new Map(),
      empties: new Map(),
    });
  const usedSections = new Set(),
    usedProjects = new Set(),
    usedRows = new Set();
  const usedLoadMores = new Set(),
    usedEmpties = new Set();
  const rootChildren = [];
  // 与 shell.js 中 .row-menu-button 的禁用条件保持完全一致：仅受设备级只读、侧栏忙态及全局连接态控制，
  // 绝不因主面板停留在只读子智能体、缺失会话、外部占用或已过期临时侧边而连坐禁用侧栏所有健康会话的行菜单。
  const globalOnline = anyBackendConnected();
  const menuDisabled = !!session?.readOnly || (typeof sidebarBusy === "boolean" && sidebarBusy) || !globalOnline;
  const reuseLoadMore = (key, label, className, action) => {
    usedLoadMores.add(key);
    let node = domCache.loadMores.get(key);
    if (!node) {
      // 复用按钮创建时传空回调、统一由 onclick 持有可变动作，避免与 ui/dom.js 的 addEventListener("click") 叠加双触发。
      node = button(label, label, () => {}, className);
      domCache.loadMores.set(key, node);
    } else {
      if (node.textContent !== label) node.textContent = label;
      if (node.title !== label) node.title = label;
      if (node.getAttribute("aria-label") !== label) node.setAttribute("aria-label", label);
      if (node.className !== className) node.className = className;
    }
    node.onclick = action;
    return node;
  };
  const reuseEmpty = (key, tag, className, text) => {
    usedEmpties.add(key);
    let node = domCache.empties.get(key);
    if (!node || (node.tagName?.toLowerCase() !== tag && node.tag !== tag)) {
      node = element(tag, className, text);
      domCache.empties.set(key, node);
    } else {
      if (node.className !== className) node.className = className;
      if (node.textContent !== text) node.textContent = text;
    }
    return node;
  };
  // 用户要求按会话实例筛选所有分组，并与实例开关取交集；保留原快照和未读状态。
  const typeMatches = item => sessionTypeVisible(item);
  const preferences = {
    mode: sidebarFilters.mode ?? getSidebar().preferences.mode,
    chats: sidebarFilters.chats ?? getSidebar().preferences.chats,
    projects: sidebarFilters.projects ?? getSidebar().preferences.projects,
    pinned: sidebarFilters.pinned ?? getSidebar().preferences.pinned,
    showPinned: sidebarFilters.showPinned === true,
    prioritySort: sidebarFilters.prioritySort === "status" ? "status" : "default",
  };
  const scope = privateInputScope(session);
  const sharedSettingsKnown = typeof sharedSettingsState === "object" && sharedSettingsState !== null;
  const sharedPreferencesReady = sharedSettingsKnown && sharedSettingsState.ready === true && sharedSettingsState.scope === scope;
  const authoritativeDefault = sharedSettingsKnown
    ? sharedPreferencesReady
    : priorityStatusOrderCache.scope === scope && priorityStatusOrderCache.mode === "status";
  if (preferences.prioritySort !== "status") {
    resetPriorityStatusOrderForDefault(scope, authoritativeDefault);
  }
  const viewToggle = $("#sidebar-view-toggle");
  const viewLabel = preferences.mode === "project" ? "切换到最近会话" : "切换到项目视图";
  viewToggle.title = viewLabel;
  viewToggle.setAttribute("aria-label", viewLabel);
  viewToggle.removeAttribute("aria-busy");
  viewToggle.disabled = false;
  if (viewToggle.dataset.mode !== preferences.mode) {
    viewToggle.dataset.mode = preferences.mode;
    viewToggle.replaceChildren(icon(preferences.mode === "project" ? "recent" : "folderClosed"));
  }
  const pinnedIds = new Set(getSidebar().pinnedThreads.map(item => item.id));
  const projectNames = new Map(getSidebar().projects.map(project => [project.id, project.name]));
  const domId = (type, id) => `${type}-${encodeURIComponent(id)}`;
  const normalizedSearch = search.replace(/[\\/]+/g, " ");
  const searchMatches = item =>
    !search ||
    `${item.title || ""} ${item.name || ""} ${projectNames.get(item.projectId) || ""}
    ${item.cwd || ""} ${(item.roots || []).join(" ")}`
      .toLowerCase()
      .replace(/[\\/]+/g, " ")
      .includes(normalizedSearch);
  const matches = item => typeMatches(item) && searchMatches(item);
  const sortThreads = (items, mode) =>
    mode === "updated_at"
      ? [...items].sort(
          (left, right) =>
            sidebarUpdatedAt(right) - sidebarUpdatedAt(left) ||
            sidebarTimestamp(right.createdAt) - sidebarTimestamp(left.createdAt) ||
            left.id.localeCompare(right.id),
        )
      : [...items];
  const allowedProjectThreadLimits = new Set([5, 10, 20, 50]);
  const projectThreadLimit = allowedProjectThreadLimits.has(appearance.projectThreadLimit) ? appearance.projectThreadLimit : 5;

  const openThread = async item => {
    await selectThread(item.id);
  };
  const threadProjectName = item =>
    projectNames.get(item.projectId) ||
    String(item.cwd || "")
      .replace(/[\\/]+$/, "")
      .split(/[\\/]/)
      .pop() ||
    "未分配项目";
  function row(item, scope = "recent", recentView = false, removeFromPriority = null) {
    const rowKey = `${scope}:${item.id}`;
    const canReuse = !usedRows.has(rowKey);
    if (canReuse) usedRows.add(rowKey);
    const readOnly = !!session.readOnly;
    let entry = canReuse ? domCache.rows.get(rowKey) : null;
    if (entry && entry.readOnly !== readOnly) entry = null;
    const nextRowClass = `thread-row${recentView ? " thread-row-recent" : ""}${readMainSessionState().selectedId === item.id ? " selected" : ""}`;
    // 用户要求 Codex、Claude 与 Antigravity 列表均显示对应品牌，置顶不再用通用聊天图标；
    // 最近列表仅在标题行放图标，与项目/置顶列表共用 1em 尺寸、3px 间距和文字居中对齐规则。
    const backend =
      item.backend === "claude" || claudeThreadId(item.id)
        ? "claude"
        : item.backend === "antigravity" || antigravityThreadId(item.id)
          ? "antigravity"
          : "codex";
    const projectName = recentView ? threadProjectName(item) : "";
    const openRow = () => void openThread(item).catch(error => notice(error.message, true));
    if (!entry) {
      const container = element("div", nextRowClass);
      container.dataset.threadId = item.id;
      // 复用行统一由 title.onclick 持有最新点击动作，避免与 ui/dom.js 的 addEventListener("click") 叠加触发两次 selectThread。
      const title = button(item.title, item.title, () => {}, "thread-link");
      title.id = domId("thread", rowKey);
      entry = {
        container,
        title,
        readOnly,
        recentView: null,
        backend: null,
        labelSpan: null,
        projectSpan: null,
        state: null,
        stateSig: "idle",
        menu: null,
      };
      if (canReuse) domCache.rows.set(rowKey, entry);
    } else {
      if (entry.container.className !== nextRowClass) entry.container.className = nextRowClass;
      entry.container.dataset.threadId = item.id;
      if (entry.title.getAttribute("aria-label") !== item.title) entry.title.setAttribute("aria-label", item.title);
    }
    entry.title.onclick = openRow;
    const { container, title } = entry;
    if (entry.recentView !== recentView || entry.backend !== backend) {
      const labelSpan = element("span", "thread-label", item.title);
      const mark = icon(backend);
      mark.classList.add("session-type-icon", `${backend}-session-icon`);
      mark.title = backend === "claude" ? "Claude" : backend === "antigravity" ? "Antigravity" : "Codex";
      if (recentView) {
        // 用户要求最近会话图标只占标题行；项目名与标题行同起点，不因图标预留额外一列。
        const titleLine = element("span", "thread-label-line");
        titleLine.append(mark, labelSpan);
        const projectSpan = element("span", "thread-project", projectName);
        const copy = element("span", "thread-copy");
        copy.append(titleLine, projectSpan);
        title.replaceChildren(copy);
        entry.projectSpan = projectSpan;
      } else {
        title.replaceChildren(mark, labelSpan);
        entry.projectSpan = null;
      }
      entry.labelSpan = labelSpan;
      entry.recentView = recentView;
      entry.backend = backend;
    } else {
      if (entry.labelSpan && entry.labelSpan.textContent !== item.title) entry.labelSpan.textContent = item.title;
      if (entry.projectSpan && entry.projectSpan.textContent !== projectName) entry.projectSpan.textContent = projectName;
    }
    if (readMainSessionState().selectedId === item.id) {
      if (title.getAttribute("aria-current") !== "page") title.setAttribute("aria-current", "page");
    } else if (title.getAttribute("aria-current") != null) {
      title.removeAttribute("aria-current");
    }
    const attention = attentionFor(item);
    let nextTitleTooltip = item.title;
    if (attention !== "idle") {
      const active = attention === "active";
      // 用户确认审批用文本加勾、回复用三点气泡；等待分组继续保护请求，具体图形和颜色按统一展示状态区分。
      const presentation = sessionStatusPresentation(attentionItemFor(item));
      const nextStateSig = JSON.stringify([attention, presentation.icon || "", presentation.state || "", presentation.label || ""]);
      if (entry.stateSig !== nextStateSig || !entry.state) {
        const state = presentation.icon ? icon(presentation.icon) : element("span", `thread-state${active ? " active" : " unread"}`);
        state.classList.add("thread-state", attention, presentation.state);
        state.title = presentation.label;
        state.removeAttribute("aria-hidden");
        state.setAttribute("role", "img");
        state.setAttribute("aria-label", state.title);
        entry.state = state;
        entry.stateSig = nextStateSig;
      }
      // 状态位悬停会让出给“…”按钮；占用、等待、异常、后台与定时提示同步到标题提示，鼠标仍可查看。
      if (["occupied", "waiting", "error", "background", "scheduled"].includes(attention)) nextTitleTooltip = `${item.title} · ${presentation.label}`;
    } else {
      entry.state = null;
      entry.stateSig = "idle";
    }
    const deletion = !readOnly ? threadDeletions.get(threadDeletionKey(item.id)) : null;
    const deleting = !!deletion && deletion.state !== "confirming";
    if (deleting) {
      nextTitleTooltip = `${item.title} · ${deletion.state === "submitting" ? "正在删除会话…" : "待核对删除结果"}`;
    }
    if (title.title !== nextTitleTooltip) title.title = nextTitleTooltip;
    if (!readOnly) {
      const pinned = pinnedIds.has(item.id) || item.pinned;
      const menuLabel = `${item.title} 的会话菜单`;
      // 用户要求（OPT-017）：穿透 externalWriter 检查真实运行/等待态，
      // 防止被其他客户端占用叠加执行中/等待态的主会话误显菜单项并点击报 409。
      const effectiveAttention = sidebarAttentionState({ ...item, externalWriter: false });
      const hideUnreadToggle = effectiveAttention === "active" || effectiveAttention === "waiting";
      const buildOptions = () =>
        threadMenuOptions(item, {
          pinned,
          deletion,
          deleting,
          independentWindow: independentThreadWindowAvailable(),
          unreadToggle: hideUnreadToggle
            ? null
            : {
                unread: item.hasUnreadTurn === true,
                disabled: isThreadUnreadPending(item.id),
                action: () => void toggleSidebarThreadUnread(item, { markUnread: item.hasUnreadTurn !== true }),
              },
          openIn: threadOpenInMenu(item, {
            isAvailable: () => !threadDeletions.has(threadDeletionKey(item.id)),
          }),
          removeFromPriority,
          deletionCheckPending: threadDeletionChecks.has(threadDeletionKey(item.id)),
          deletionConflict: threadDeletionConflict(item.id),
          openWindow: () => openIndependentThreadWindow(item),
          togglePinned: () => changeSidebar({ threadId: item.id, pinned: !pinned }),
          rename: () => renameSidebarThread(item),
          deleteThread: () => (deleting ? checkThreadDeletion(deletion) : deleteSidebarThread(item)),
        });
      if (!entry.menu) {
        const menu = rowMenu(domId("thread-menu", rowKey), menuLabel, buildOptions);
        menu.popupClassName = "thread-row-popup";
        // 与 Codex 参考菜单一致保留图标列和子菜单箭头；宽度与 style.css 中的紧凑会话菜单同步核对。
        menu.popupWidth = 224;
        menu.disabled = menuDisabled;
        entry.menu = menu;
        bindSidebarRowMenu(container, menu);
      } else {
        setLazyRowMenuOptions(entry.menu, buildOptions);
        if (entry.menu.title !== menuLabel) entry.menu.title = menuLabel;
        if (entry.menu.getAttribute("aria-label") !== menuLabel) entry.menu.setAttribute("aria-label", menuLabel);
        entry.menu.disabled = menuDisabled;
      }
    } else {
      entry.menu = null;
    }
    const rowChildren = [title];
    if (entry.state) rowChildren.push(entry.state);
    if (entry.menu) rowChildren.push(entry.menu);
    reconcileDomChildren(container, rowChildren);
    return container;
  }
  function appendSection(key, label, children, action = null, { keepEmpty = false } = {}) {
    if (!children.length && !keepEmpty) return;
    usedSections.add(key);
    const bodyId = domId("sidebar-section", key);
    const expanded = !!search || !collapsedSidebarSections.has(key);
    const headingClass = `section-label${key === "list:priority" ? " priority-section-label" : ""}`;
    let entry = domCache.sections.get(key);
    const toggleAction = () => {
      if (search) return;
      collapsedSidebarSections.has(key) ? collapsedSidebarSections.delete(key) : collapsedSidebarSections.add(key);
      renderSidebar();
    };
    if (!entry) {
      const heading = element("div", headingClass);
      // 复用分组折叠按钮统一由 toggle.onclick 维护，避免复用后单次点击触发两次反转导致折叠失效。
      const toggle = button("", `${label}分组`, () => {}, "section-toggle");
      toggle.id = `${bodyId}-toggle`;
      toggle.setAttribute("aria-controls", bodyId);
      const labelSpan = element("span", "section-label-text", label);
      toggle.append(labelSpan, icon("chevron"));
      const body = element("div", "sidebar-section-body");
      body.id = bodyId;
      entry = { heading, toggle, labelSpan, body };
      domCache.sections.set(key, entry);
    } else {
      if (entry.heading.className !== headingClass) entry.heading.className = headingClass;
      if (entry.labelSpan.textContent !== label) entry.labelSpan.textContent = label;
      const toggleLabel = `${label}分组`;
      if (entry.toggle.title !== toggleLabel) entry.toggle.title = toggleLabel;
      if (entry.toggle.getAttribute("aria-label") !== toggleLabel) entry.toggle.setAttribute("aria-label", toggleLabel);
    }
    entry.toggle.onclick = toggleAction;
    if (entry.toggle.getAttribute("aria-expanded") !== String(expanded)) entry.toggle.setAttribute("aria-expanded", String(expanded));
    reconcileDomChildren(entry.heading, action ? [entry.toggle, action] : [entry.toggle]);
    entry.body.hidden = !expanded;
    reconcileDomChildren(entry.body, children);
    rootChildren.push(entry.heading, entry.body);
  }
  function projectGroup(project) {
    if (!projectTypeVisible(project)) return null;
    const available = sortThreads(
      project.threads.filter(item => !pinnedIds.has(item.id) && typeMatches(item)),
      preferences.projects,
    );
    const items = searchMatches(project) && search ? available : available.filter(matches);
    if (search && !searchMatches(project) && !items.length) return null;
    const projectKey = String(project.id);
    const canReuse = !usedProjects.has(projectKey);
    if (canReuse) usedProjects.add(projectKey);
    const readOnly = !!session.readOnly;
    let entry = canReuse ? domCache.projects.get(projectKey) : null;
    if (entry && entry.readOnly !== readOnly) entry = null;
    const projectExpanded = !!search || !collapsed.has(project.id);
    const toggleProject = () => {
      if (search) return;
      if (collapsed.has(project.id)) collapsed.delete(project.id);
      else {
        collapsed.add(project.id);
        projectVisibleThreadCounts.delete(project.id);
      }
      renderSidebar();
    };
    const nextProjectTitle = project.cwd || project.name;
    if (!entry) {
      const group = element("div", "project-group");
      const header = element("div", "project-header");
      // 复用项目折叠按钮统一由 projectTitle.onclick 维护，避免复用后单次点击触发两次反转导致折叠失效。
      const projectTitle = button("", project.name, () => {}, "project-title");
      projectTitle.id = domId("project", project.id);
      const folderIcon = icon(projectExpanded ? "folder" : "folderClosed");
      const labelSpan = element("span", "project-label", project.name);
      projectTitle.append(folderIcon, labelSpan);
      projectTitle.title = nextProjectTitle;
      entry = { group, header, projectTitle, folderIcon, labelSpan, expanded: projectExpanded, readOnly, menu: null };
      if (canReuse) domCache.projects.set(projectKey, entry);
    } else {
      if (entry.labelSpan.textContent !== project.name) entry.labelSpan.textContent = project.name;
      if (entry.projectTitle.getAttribute("aria-label") !== project.name) entry.projectTitle.setAttribute("aria-label", project.name);
      if (entry.projectTitle.title !== nextProjectTitle) entry.projectTitle.title = nextProjectTitle;
      if (entry.expanded !== projectExpanded) {
        entry.folderIcon = icon(projectExpanded ? "folder" : "folderClosed");
        entry.projectTitle.replaceChildren(entry.folderIcon, entry.labelSpan);
        entry.expanded = projectExpanded;
      }
    }
    entry.projectTitle.onclick = toggleProject;
    if (entry.projectTitle.getAttribute("aria-expanded") !== String(projectExpanded)) entry.projectTitle.setAttribute("aria-expanded", String(projectExpanded));
    if (!readOnly) {
      const menuLabel = `${project.name} 的项目菜单`;
      const buildOptions = () => {
        const openInExplorer = projectOpenInExplorer(project);
        return typeof projectMenuOptions === "function"
          ? projectMenuOptions(project, {
              openInExplorer,
              startChat: () => startNewChat(project.id),
              togglePinned: () => changeSidebar({ projectId: project.id, pinned: !project.pinned }),
            })
          : [
              { value: "newChat", label: "在此项目新建会话", icon: "plus", action: () => startNewChat(project.id) },
              {
                value: "pin",
                label: project.pinned ? "取消置顶项目" : "置顶项目",
                icon: "pin",
                action: () => changeSidebar({ projectId: project.id, pinned: !project.pinned }),
              },
            ];
      };
      const { header } = entry;
      if (!entry.menu) {
        const projectMenu = rowMenu(domId("project-menu", project.id), menuLabel, buildOptions);
        projectMenu.popupClassName = "thread-row-popup";
        // 按方案 B 统一紧凑右键下限 112px（COMPACT_CONTEXT_MENU_MIN_WIDTH）并随内容自适应。
        projectMenu.popupWidth = 112;
        projectMenu.popupAutoWidth = true;
        projectMenu.disabled = menuDisabled;
        entry.menu = projectMenu;
        // 项目行右键、触屏长按、ContextMenu/Shift+F10 与“…”按钮共用同一项目菜单。
        bindSidebarRowMenu(header, projectMenu);
      } else {
        setLazyRowMenuOptions(entry.menu, buildOptions);
        if (entry.menu.title !== menuLabel) entry.menu.title = menuLabel;
        if (entry.menu.getAttribute("aria-label") !== menuLabel) entry.menu.setAttribute("aria-label", menuLabel);
        entry.menu.disabled = menuDisabled;
      }
    } else {
      entry.menu = null;
    }
    reconcileDomChildren(entry.header, entry.menu ? [entry.projectTitle, entry.menu] : [entry.projectTitle]);
    const groupChildren = [entry.header];
    if (projectExpanded) {
      const visible = search ? items : items.slice(0, projectVisibleThreadCounts.get(project.id) ?? projectThreadLimit);
      visible.forEach(item => groupChildren.push(row(item, project.id)));
      if (visible.length < items.length)
        groupChildren.push(
          reuseLoadMore(`project:${projectKey}`, "查看更多", "load-more project-load-more", () => {
            projectVisibleThreadCounts.set(project.id, Math.min(items.length, visible.length + projectThreadLimit));
            renderSidebar();
          }),
        );
      if (!items.length)
        groupChildren.push(
          reuseEmpty(
            `project:${projectKey}`,
            "small",
            "empty-project",
            project.threads.some(typeMatches) ? "会话已移至置顶区" : project.threads.length ? "没有符合实例筛选的会话" : "暂无会话",
          ),
        );
    }
    reconcileDomChildren(entry.group, groupChildren);
    return entry.group;
  }
  if (preferences.mode === "project") {
    const pinnedChildren = sortThreads(getSidebar().pinnedThreads.filter(matches), preferences.pinned).map(item => row(item, "pinned"));
    pinnedChildren.push(
      ...getSidebar()
        .projects.filter(project => project.pinned)
        .map(projectGroup)
        .filter(Boolean),
    );
    appendSection("project:pinned", "置顶", pinnedChildren);
    appendSection(
      "project:projects",
      "项目",
      getSidebar()
        .projects.filter(project => !project.pinned)
        .map(projectGroup)
        .filter(Boolean),
    );
    const unassigned = sortThreads(
      getSidebar().recent.filter(item => !item.projectId && !pinnedIds.has(item.id) && matches(item)),
      preferences.chats,
    );
    appendSection(
      "project:recent",
      "最近",
      unassigned.map(item => row(item)),
    );
  } else {
    const mergedRecent = [];
    const mergedIds = new Set();
    for (const item of [...getSidebar().recent, ...getSidebar().pinnedThreads]) {
      if (mergedIds.has(item.id)) continue;
      mergedIds.add(item.id);
      mergedRecent.push(item);
    }
    // 用户要求独立客户端、网页和 Android 共用优先事项。冷启动/恢复只投影服务名单；
    // 旧服务没有名单时只显示当前待处理会话，不伪造可写的共享状态。
    const basePriorityIds = Array.isArray(getSidebar().recentPriorityIds)
      ? [...new Set(getSidebar().recentPriorityIds)]
      : mergedRecent.filter(item => item.priority?.eligible !== false && isRecentPriorityPendingState(attentionItemFor(item))).map(item => item.id);
    const priorityIds = new Set(basePriorityIds);
    const mergedById = new Map(mergedRecent.map(item => [item.id, item]));
    const pendingById = new Map();
    let hasUnverifiedPriority = false;
    for (const id of basePriorityIds) {
      const item = mergedById.get(id);
      // 冷启动缓存、mergeIncompleteSidebar 保留的未核验条目，以及 complete:false 目录尚未补齐的缺项，
      // 均保持只读投影，防止把未加载或剥离状态的待处理会话误落盘为已消除。
      if (item?.statusUnverified === true || (!item && getSidebar().complete === false)) {
        hasUnverifiedPriority = true;
      } else if (item) {
        pendingById.set(id, isRecentPriorityPendingState(attentionItemFor(item)));
      }
    }
    const useReadOnlyStatusProjection = getSidebar().statusAuthoritative === false || priorityStatusStorageProjectionOnly || hasUnverifiedPriority;
    let orderedPriorityIds = basePriorityIds;
    let statusEffectivePending = null;
    let demotedPriorityIds = null;
    if (preferences.prioritySort === "status") {
      if (useReadOnlyStatusProjection) {
        orderedPriorityIds = projectRecentPriorityReadOnly(scope, basePriorityIds);
      } else {
        const statusResult = orderRecentPriorityByStatus(scope, basePriorityIds, pendingById);
        orderedPriorityIds = statusResult.order;
        statusEffectivePending = statusResult.effectivePending;
        demotedPriorityIds = statusResult.demotedIds;
      }
    }
    // 日期分组始终按原生最近活动展示；仅打开旧会话不重排，也不继承桌面的手动会话顺序。
    const recent = sortThreads(mergedRecent.filter(matches), "updated_at");
    const recentById = new Map(recent.map(item => [item.id, item]));
    const priority = orderedPriorityIds.flatMap(id => (recentById.has(id) ? [recentById.get(id)] : []));
    // 用户要求（2026-12-10）：在“状态优先”保护期（当前聚焦保位或切离/防抖宽限期，尚未沉至执行中/待处理会话之后）内，
    // “移出分组”与“清除已读会话”同步保持不可用；正式下沉至已消除层时立即解锁，若此前因 5 秒防重复刷新尚缺服务端
    // recentPriorityClearableIds，则在正式下沉帧主动后台补拉一次侧栏同步解锁并消重 5 秒定时器。
    const isProtectedFromClear = item =>
      preferences.prioritySort === "status" &&
      !isRecentPriorityPendingState(attentionItemFor(item)) &&
      (statusEffectivePending
        ? statusEffectivePending.get(item.id) === true
        : priorityDemotionState.scope === scope && priorityDemotionState.entries.has(item.id));
    const knownClearable = new Set(getSidebar().recentPriorityClearableIds || []);
    const priorityOnline = anyBackendConnected();
    if (demotedPriorityIds?.size && scope && priorityOnline && !getPageLeaving() && !document.hidden) {
      let needsClearableRefresh = false;
      for (const id of demotedPriorityIds) {
        if (typeof sidebarDeferredReadRefreshIds !== "undefined") sidebarDeferredReadRefreshIds.delete(id);
        if (priorityIds.has(id) && !knownClearable.has(id)) needsClearableRefresh = true;
      }
      if (needsClearableRefresh && typeof loadSidebar === "function") {
        void loadSidebar(null, { fresh: true, resourcePriority: "background" }).catch(() => {});
      }
    }
    const clearIds = new Set(
      mergedRecent
        .filter(
          item =>
            priorityIds.has(item.id) &&
            // 定时尚未派发仍是空闲：只增加状态图标，不改变已有“清除已读会话”的服务端判定。
            // 后台图标只改变显示，不替代服务端的优先事项清除资格，也不因图标自动改变名单。
            knownClearable.has(item.id) &&
            !isRecentPriorityPendingState(attentionItemFor(item)) &&
            !isProtectedFromClear(item),
        )
        .map(item => item.id),
    );
    const clearing = !!scope && priorityClearRequest?.scope === scope;
    if (!domCache.priorityControls) {
      const actions = element("span", "priority-section-actions");
      const clear = button("", "清除已读会话", () => {}, "priority-clear-button");
      clear.id = "clear-recent-priority";
      clear.append(icon("eraser"));
      const options = button("", "优先事项更多功能", () => togglePopup(options), "icon-button priority-options-button");
      options.id = "recent-priority-options";
      options.setAttribute("aria-haspopup", "menu");
      options.setAttribute("aria-expanded", "false");
      options.append(icon("slidersHorizontal"));
      // 方案 B（紧凑单行）：176px 最小宽度并随大字号内容自适应，避免主文字截断。
      options.popupWidth = 176;
      options.popupAutoWidth = true;
      options.popupClassName = "priority-options-popup";
      options.onkeydown = event => {
        if (["ArrowDown", "ArrowUp"].includes(event.key)) {
          event.preventDefault();
          openPopup(options, { edge: event.key === "ArrowUp" ? "last" : "first" });
        }
      };
      domCache.priorityControls = { actions, clear, options };
    }
    const { actions, clear, options } = domCache.priorityControls;
    const showClear = priority.some(item => clearIds.has(item.id));
    if (showClear) {
      const clearLabel = clearing ? "正在清除已读会话" : "清除已读会话";
      if (clear.title !== clearLabel) clear.title = clearLabel;
      if (clear.getAttribute("aria-label") !== clearLabel) clear.setAttribute("aria-label", clearLabel);
      clear.onclick = () => clearRecentPriority([...clearIds], scope);
      clear.disabled = clearing || !scope || !priorityOnline || session.readOnly;
    }
    const priorityMenuDisabled = !scope || !priorityOnline || !!session.readOnly || (sharedSettingsKnown && !sharedPreferencesReady);
    const priorityMenuDisabledReason = session.readOnly
      ? "只读模式下不可修改"
      : !scope || !priorityOnline
        ? "当前离线，暂不可修改"
        : sharedSettingsKnown && !sharedPreferencesReady
          ? sharedSettingsState.error || "共享设置尚未就绪，暂不可修改"
          : "";
    const allowPendingSortSwitch = () => hasPendingRecentPrioritySort(scope);
    options.menuOptions = recentPriorityMenuOptions(
      preferences.showPinned,
      () => {
        const liveOnline = anyBackendConnected();
        if (!scope || scope !== privateInputScope(session) || !liveOnline || session.readOnly || (sharedSettingsKnown && !sharedPreferencesReady)) return;
        toggleRecentPinnedVisible();
      },
      preferences.prioritySort,
      nextSort => {
        const liveOnline = anyBackendConnected();
        if (!scope || scope !== privateInputScope(session) || !liveOnline || session.readOnly || (sharedSettingsKnown && !sharedPreferencesReady)) return;
        setRecentPrioritySort(nextSort);
      },
      { disabled: priorityMenuDisabled, disabledReason: priorityMenuDisabledReason, allowPendingSortSwitch },
    );
    // 用户要求设置图标固定在最右侧，清除已读在其左侧；空优先事项也保留标题和入口。
    // 内部分组键沿用 list:priority，改名不清除已有折叠及优先事项状态。
    reconcileDomChildren(actions, showClear ? [clear, options] : [options]);
    // 用户要求仅“优先事项”分组内的会话右键菜单在“删除会话”上方提供“移出分组”且带分割线，
    // 口径与顶部“清除已读会话”一致：仅空闲、已读且已结束“状态优先”保护期下沉后允许移出，否则置灰禁用。
    const priorityRemoveFor = item => {
      const protectedPending = isProtectedFromClear(item);
      const clearable = clearIds.has(item.id);
      const disabled = clearing || !scope || !priorityOnline || session.readOnly || !clearable;
      const disabledReason = clearing
        ? "正在移出优先事项"
        : !scope || !priorityOnline
          ? "当前离线，暂不可移出分组"
          : protectedPending
            ? "保护期内暂不可移出分组，下沉后可移出"
            : !clearable
              ? "仅空闲且已读的会话可移出分组"
              : "";
      return {
        disabled,
        disabledReason,
        action: () => clearRecentPriority([item.id], scope, { single: true }),
      };
    };
    appendSection(
      "list:priority",
      "优先事项",
      priority.map(item => row(item, "recent", true, priorityRemoveFor(item))),
      actions,
      { keepEmpty: true },
    );
    if (preferences.showPinned) {
      appendSection(
        "list:pinned",
        "置顶",
        sortThreads(getSidebar().pinnedThreads.filter(matches), preferences.pinned).map(item => row(item, "pinned", true)),
        null,
        { keepEmpty: true },
      );
    }
    // 置顶分组开启时不在日期分组重复显示；有未读/执行状态的置顶会话仍保留原有优先事项提升。
    const dated = recent.filter(item => !priorityIds.has(item.id) && (!preferences.showPinned || !pinnedIds.has(item.id)));
    const visible = search ? dated : dated.slice(0, recentLimit);
    for (const group of sidebarRecentDateGroups(visible)) {
      const children = group.items.map(item => row(item, "recent", true));
      if (group.key === "history") {
        if (visible.length < dated.length)
          children.push(
            reuseLoadMore("recent:show-more", "显示更多会话", "load-more", () => {
              setRecentLimit(recentLimit + 40);
              renderSidebar();
            }),
          );
        else if (getSidebar().nextCursor) children.push(reuseLoadMore("recent:load-more", "加载更多会话", "load-more", loadNextSidebarPage));
      }
      appendSection(`list:${group.key}`, group.label, children);
    }
  }
  if (preferences.mode === "project" && getSidebar().nextCursor)
    rootChildren.push(reuseLoadMore("project:load-more", "加载更多会话", "load-more", loadNextSidebarPage));
  reconcileDomChildren(root, rootChildren);
  if (!root.querySelector(".thread-row, .project-group")) {
    const empty = reuseEmpty("root:empty", "p", "empty-project", search ? "没有匹配的会话或项目" : "暂无最近会话");
    reconcileDomChildren(root, [...rootChildren, empty]);
  }
  for (const key of domCache.sections.keys()) if (!usedSections.has(key)) domCache.sections.delete(key);
  for (const key of domCache.projects.keys()) if (!usedProjects.has(key)) domCache.projects.delete(key);
  for (const key of domCache.rows.keys()) if (!usedRows.has(key)) domCache.rows.delete(key);
  for (const key of domCache.loadMores.keys()) if (!usedLoadMores.has(key)) domCache.loadMores.delete(key);
  for (const key of domCache.empties.keys()) if (!usedEmpties.has(key)) domCache.empties.delete(key);
  setSelectOptions(getMainPaneRef("projectSelect"), newChatProjectOptions(getSidebar().projects));
  changeCreationProject();
  if (root.scrollTop !== scrollTop) root.scrollTop = scrollTop;
  if (popupState) restoreSidebarPopup(popupState);
  else if (focusId && !root.contains(document.activeElement)) {
    const restored =
      document.getElementById(focusId) ||
      [...root.querySelectorAll(".thread-row")]
        .find(item => item.dataset.threadId === focusedThread)
        ?.querySelector(focusedMenu ? ".row-menu-button" : ".thread-link");
    restored?.focus({ preventScroll: true });
  }
  fitPopup();
}

// 配合 renderSidebar() 的隐藏态延后重绘：页面切回前台后仅在存在挂起更新时立即同步补绘一次。
export function flushDeferredSidebarRender() {
  if (typeof document !== "undefined" && document.hidden === true) return false;
  const root = $("#sidebar-content");
  if (!root?._sidebarHiddenDeferred) return false;
  const projectionOnly = root._sidebarHiddenDeferredProjectionOnly === true;
  root._sidebarHiddenDeferred = false;
  root._sidebarHiddenDeferredProjectionOnly = false;
  if (projectionOnly) {
    priorityStatusStorageProjectionOnly = true;
    try {
      renderSidebar();
    } finally {
      priorityStatusStorageProjectionOnly = false;
    }
  } else {
    renderSidebar();
  }
  return true;
}
