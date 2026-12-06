// 侧栏列表：分页读取、最近/项目分组渲染、共享优先事项与客户端未读角标同步。

import { $, button, element } from "../../ui/dom.js";
import { copyText } from "../../ui/clipboard.js";
import { icon } from "../../ui/icons.js";
import { notice } from "../../ui/notice.js";
import { activePopup, closePopup, fitPopup, openPopup, renderPopup, togglePopup } from "../../ui/popup.js";
import { setSelectOptions } from "../../ui/select.js";
import { mutate, reloadThread, selectThread } from "../../core/actions.js";
import { getMainConversationPane, getMainPaneRef, readMainSessionState } from "../../core/pane-registry.js";
import { connected, pageLeaving, session, setSidebar, sidebar } from "../../core/state.js";
import { api, promoteReadPriority } from "../api.js";
import { appearance } from "../appearance/theme.js";
import { newChatProjectOptions } from "../composer/creation-state.js";
import { changeCreationProject } from "../composer/new-chat.js";
import { selectionController } from "../conversation/selection-state.js";
import { startNewChat } from "../conversation/selection.js";
import { markVisibleThreadRead } from "../messages/user-content.js";
import { antigravityThreadId, claudeThreadId, isActiveThread, privateInputScope, threadOwnedElsewhere, threadReadOnly } from "../session/capabilities.js";
import { foregroundReadGeneration, initialAuthenticationRequired, recordRuntimeDiagnostic } from "../session/connection-state.js";
import { enabledInstanceIds } from "../session/instances.js";
import { applicationIcon, projectOpenInExplorer, threadOpenInMenu } from "../session/open-in.js";
import { syncSideThreadUnread } from "../session/related-state.js";
import { cacheDisplayData, sidebarSnapshot } from "../session/thread-cache.js";
import {
  bindSidebarRowMenu, changeSidebar, filterSideThreadSidebar, independentThreadWindowAvailable,
  openIndependentThreadWindow, renameSidebarThread, restoreSidebarPreferences, rowMenu,
  setRecentPinnedVisible, sidebarBusy, sidebarFilters
} from "./actions.js";
import { filterDeletedSidebar, threadDeletionChecks, threadDeletionKey, threadDeletions } from "./deletion-state.js";
import { projectTypeVisible, renderSessionFilter, sessionTypeVisible } from "./filters.js";
import {
  clientUnreadBadgeRequest, clientUnreadBadgeTimer, clientUnreadThreadCount, collapsed,
  collapsedSidebarSections, markSidebarThreadReadLocally, mergeIncompleteSidebar,
  projectVisibleThreadCounts, recentLimit, search,
  setClientUnreadBadgeRequest, setClientUnreadBadgeTimer, setRecentLimit, setSidebarFilterDeviceId, setSidebarRequest,
  setSidebarVersion, sidebarAttentionState, sidebarFilterDeviceId, sidebarReadRefreshSuppressions,
  sidebarRecentDateGroups, sidebarRequest, sidebarTimestamp, sidebarUpdatedAt, sidebarVersion
} from "./list-state.js";
import { createSelectedThreadReconciler } from "./selected-thread-reconcile.js";
import { checkThreadDeletion, deleteSidebarThread, threadDeletionConflict } from "./thread-deletion.js";
import { sessionStatusPresentation } from "../../session-status.js";

let priorityClearRequest = null;
const selectedThreadReconciler = createSelectedThreadReconciler();

// 用户要求（AGY-007）：先打开会话、之后才被 CLI 占用时，列表已显示占用，内容区输入区也要同步提示；释放同理，
// 所有实例共用。用户要求（AGY-008 遗留）：外部 CLI 在已打开的 AGY 会话里继续或回退后，也要静默重读详情，
// 否则后端不会同步原生转录。内容过期重读目前只开放给 Antigravity：只有它在读取详情时才惰性同步原生转录，
// 外部变化语义已核对；Codex、Claude 另有各自的变化通道，未验证前不扩大，避免无谓重读。
// 每次侧栏刷新后调用；判定规则（含防重复重读）见 selected-thread-reconcile.js。
function reconcileSelectedThread(row) {
  const state = readMainSessionState(), thread = state.thread;
  if (!row || !thread || state.creating || state.selectedId !== row.id || thread.id !== row.id) return;
  const decision = selectedThreadReconciler.evaluate({
    scope: session?.device.id, id: row.id,
    row: { externalWriter: row.externalWriter, updatedAt: sidebarTimestamp(row.updatedAt) || null },
    thread: { id: thread.id, externalWriter: thread.externalWriter },
    active: isActiveThread(),
    busy: !!selectionController || !!getMainConversationPane()?.hasInFlightRead?.(),
    contentReconcile: antigravityThreadId(row.id)
  });
  if (!decision.reload) return;
  recordRuntimeDiagnostic("sidebar.reconcileSelectedThread", { reason: decision.reason });
  void reloadThread().catch(() => {});
}

function clientUnreadBadgeAvailable() {
  return typeof window.__CODEX_ELVES_UNREAD_BADGE__?.setCount === "function";
}

// 本机菜单固定为重命名、置顶、独立窗口、复制、打开方式、删除；远程各端移除独立窗口和打开方式，不留禁用占位。
// 最近会话的“优先事项”分组额外在“删除会话”上方提供“移出分组”并加分割线（与顶部清除已读同口径，仅空闲且已读可点）。
// 复制和本机打开方式使用二级菜单。
// WSL 会话 ID 必须带真实发行版名称，优先复制后端明确提供的 nativeId，不把 CLI 命令当作 ID。
export function threadMenuOptions(item, {
  pinned = false, deletion = null, deleting = false, independentWindow = false,
  deletionCheckPending = false, deletionConflict = false, openIn = null,
  removeFromPriority = null,
  openWindow, togglePinned, rename, deleteThread
} = {}) {
  const projectPath = typeof item?.cwd === "string" && item.cwd.trim() ? item.cwd : "";
  const nativeId = typeof item?.nativeId === "string" ? item.nativeId.trim() : "";
  const sessionId = nativeId || (typeof item?.id === "string" ? item.id.trim() : "");
  const distribution = typeof item?.wslDistribution === "string" ? item.wslDistribution.trim() : "";
  const wsl = typeof item?.instanceId === "string"
    ? item.instanceId.includes(":wsl:") : !!distribution;
  const copiedId = sessionId && (!wsl || distribution) ? `${wsl ? `${distribution} ` : ""}${sessionId}` : "";
  const copies = [
    { value: "copyWorkingPath", label: "复制工作路径", icon: "folderClosed",
      disabled: !projectPath, action: () => void copyText(projectPath) },
    { value: "copySessionId", label: "复制会话 ID", icon: "copy",
      disabled: !copiedId, action: () => void copyText(copiedId) }
  ];
  return [
    { value: "rename", label: "重命名", icon: "edit", disabled: !!deletion, action: rename },
    { value: "pin", label: pinned ? "取消置顶" : "置顶", icon: "pin", disabled: !!deletion, action: togglePinned },
    ...(independentWindow ? [{ value: "openWindow", label: "独立窗口打开", icon: "window",
      disabled: !!deletion, action: openWindow }] : []),
    { value: "copy", label: "复制", icon: "copy", separatorBefore: true,
      // 方案 B 收口：复制子菜单按内容紧凑自适应（下限 112px，与 COMPACT_CONTEXT_MENU_MIN_WIDTH 一致），不再硬设 200px。
      submenu: copies, submenuKey: JSON.stringify([projectPath, copiedId]), submenuWidth: 112, submenuAutoWidth: true },
    ...(openIn ? [{ ...openIn, value: "openIn", label: "打开方式", icon: "folder",
      disabled: !!deletion || openIn.disabled }] : []),
    // 用户要求仅最近会话的“优先事项”分组会话右键菜单在“删除会话”上方增加“移出分组”且带分割线；
    // 仅空闲且已读会话允许移出，非空闲、未读、删除中或请求在途时置灰禁用并说明原因。
    ...(removeFromPriority ? [{
      value: "removeFromPriority", label: "移出分组", icon: "removeFromGroup", separatorBefore: true,
      disabled: !!deletion || !!removeFromPriority.disabled,
      ...(!deletion && removeFromPriority.disabled && removeFromPriority.disabledReason
        ? { accessibleLabel: `移出分组：${removeFromPriority.disabledReason}` } : {}),
      action: removeFromPriority.action
    }] : []),
    { value: "deleteThread",
      label: deleting ? deletion?.state === "submitting" ? "正在删除会话…" : "核对删除结果" : "删除会话",
      icon: "trash", danger: true, separatorBefore: true,
      disabled: deleting ? deletion?.state === "submitting" || deletionCheckPending
        : !!deletion || deletionConflict,
      action: deleteThread }
  ];
}

// 用户要求项目右键菜单增加“在资源管理器中打开”；仅本机桌面可写工作区显示，复用 Open in 的彩色 File Explorer 图标，
// 远程 PC、手机、PWA 和 Android 不显示该项且不保留禁用占位。
export function projectMenuOptions(project, { openInExplorer = null, startChat, togglePinned } = {}) {
  return [
    { value: "newChat", label: "在此项目新建会话", icon: "plus", action: startChat },
    { value: "pin", label: project?.pinned ? "取消置顶项目" : "置顶项目", icon: "pin", action: togglePinned },
    ...(openInExplorer ? [{
      value: "openInExplorer",
      label: "在资源管理器中打开",
      renderIcon: () => applicationIcon("fileManager"),
      disabled: !!openInExplorer.disabled,
      action: () => void openInExplorer.open()
    }] : [])
  ];
}

export function syncClientUnreadBadge(value = sidebar) {
  if (!clientUnreadBadgeAvailable()) return;
  // 数字来自完整的当前侧栏快照，搜索、分组折叠及会话实例快捷筛选不改变未读总数。
  window.__CODEX_ELVES_UNREAD_BADGE__.setCount(session && !initialAuthenticationRequired
    ? clientUnreadThreadCount(value) : 0);
}
async function refreshClientUnreadBadge() {
  if (!clientUnreadBadgeAvailable() || !session || pageLeaving || !document.hidden
      || initialAuthenticationRequired || navigator.onLine === false) return;
  if (clientUnreadBadgeRequest) {
    clientUnreadBadgeRequest.again = true;
    return clientUnreadBadgeRequest.promise;
  }
  const scope = privateInputScope(session), instances = enabledInstanceIds();
  const request = { controller: new AbortController(), again: false, promise: null };
  const current = () => clientUnreadBadgeRequest === request && !request.controller.signal.aborted
    && document.hidden && !pageLeaving && session && privateInputScope(session) === scope
    && JSON.stringify(enabledInstanceIds()) === JSON.stringify(instances);
  setClientUnreadBadgeRequest(request);
  request.promise = (async () => {
    try {
      do {
        request.again = false;
        const value = await api("/api/read/sidebar", { cursor: null, enabledInstanceIds: instances },
          undefined, request.controller.signal, { resourcePriority: "background" });
        if (!current()) return;
        filterDeletedSidebar(value);
        filterSideThreadSidebar(value);
        syncClientUnreadBadge(mergeIncompleteSidebar(sidebar, value));
      } while (request.again && current());
    } catch { /* 后台读取失败保留最后确认的数字，不伪造零值或阻塞聊天。 */ }
    finally { if (clientUnreadBadgeRequest === request) setClientUnreadBadgeRequest(null); }
  })();
  return request.promise;
}
export function stopClientUnreadBadgePolling(clear = false) {
  clearInterval(clientUnreadBadgeTimer); setClientUnreadBadgeTimer(null);
  clientUnreadBadgeRequest?.controller.abort();
  setClientUnreadBadgeRequest(null);
  if (clear && clientUnreadBadgeAvailable()) window.__CODEX_ELVES_UNREAD_BADGE__.setCount(0);
}
export function startClientUnreadBadgePolling() {
  stopClientUnreadBadgePolling();
  if (!clientUnreadBadgeAvailable() || !session || !document.hidden || pageLeaving) return;
  // 仅独立客户端主窗口在后台保留轻量未读刷新；实时事件沿用原 1.2 秒合并，
  // 无事件或断线后以 15 秒只读查询补齐，不恢复正文、模型、用量等前台轮询。
  void refreshClientUnreadBadge();
  setClientUnreadBadgeTimer(setInterval(() => void refreshClientUnreadBadge(), 15000));
}
export async function loadSidebar(cursor = null, { fresh = false, resourcePriority = "foreground" } = {}) {
  if (pageLeaving) return;
  if (document.hidden) return refreshClientUnreadBadge();
  const generation = foregroundReadGeneration;
  if (sidebarRequest?.deviceId === session?.device.id && sidebarRequest.generation === generation) {
    promoteReadPriority(sidebarRequest, resourcePriority);
    if (fresh || cursor !== sidebarRequest.cursor) {
      sidebarRequest.again = true;
      sidebarRequest.nextCursor = fresh ? null : cursor;
    }
    return sidebarRequest.promise;
  }
  const version = setSidebarVersion(sidebarVersion + 1), deviceId = session?.device.id;
  if (sidebarFilterDeviceId !== deviceId) {
    setSidebarFilterDeviceId(deviceId);
    restoreSidebarPreferences();
    sidebarReadRefreshSuppressions.clear();
    projectVisibleThreadCounts.clear(); collapsedSidebarSections.clear();
  }
  const request = { deviceId, generation, controller: new AbortController(), cursor, nextCursor: cursor, again: false, resourcePriority,
    apiStarted: false, releasePriority: null, promise: null };
  const promise = (async () => {
    do {
      if (generation !== foregroundReadGeneration || request.controller.signal.aborted) return;
      request.again = false; request.cursor = request.nextCursor;
      let result;
      try {
        request.apiStarted = true;
        result = await api("/api/read/sidebar", { cursor: request.cursor, enabledInstanceIds: enabledInstanceIds() }, undefined, request.controller.signal,
          { resourcePriority: request.resourcePriority });
      }
      catch (error) {
        if (generation !== foregroundReadGeneration || request.controller.signal.aborted) return;
        if (request.again && deviceId === session?.device.id) continue;
        throw error;
      }
      if (generation !== foregroundReadGeneration || version !== sidebarVersion || !session || deviceId !== session.device.id) return;
      const applyReadSuppressions = items => (items || []).map(item => {
        if (!sidebarReadRefreshSuppressions.has(item.id)) return item;
        const priority = item.priority?.attentionState === "unread"
          ? { ...item.priority, attentionState: item.priority.active === true ? "active" : "idle" }
          : item.priority;
        return { ...item, hasUnreadTurn: false, ...(priority ? { priority } : {}) };
      });
      const isMainThread = item => item.threadSource !== "subagent" && !item.source?.subAgent && !item.source?.subagent;
      result.recent = applyReadSuppressions(result.recent.filter(isMainThread));
      result.pinnedThreads = applyReadSuppressions(result.pinnedThreads.filter(isMainThread));
      for (const project of result.projects)
        project.threads = applyReadSuppressions(project.threads.filter(isMainThread));
      result.unreadSideThreads = result.unreadSideThreads || [];
      for (const id of sidebarReadRefreshSuppressions) markSidebarThreadReadLocally(id, result);
      filterDeletedSidebar(result, deviceId);
      filterSideThreadSidebar(result);
      result = mergeIncompleteSidebar(sidebar, result);
      filterDeletedSidebar(result, deviceId);
      if (result.projectPreferencesWarning && result.projectPreferencesWarning !== sidebar?.projectPreferencesWarning)
        notice(result.projectPreferencesWarning, true);
      if (result.scheduledMessagesError && result.scheduledMessagesError !== sidebar?.scheduledMessagesError)
        notice(result.scheduledMessagesError, true);
      if (JSON.stringify(sidebar) !== JSON.stringify(result)) {
        setSidebar(result);
        cacheDisplayData("sidebar", "main", sidebarSnapshot(result));
        renderSidebar();
      }
      // 侧栏没有变化时，会话也可能刚完成加载或恢复连接；同时覆盖项目分组内未出现在 recent/pinned 的会话。
      const selected = [
        ...sidebar.recent,
        ...sidebar.pinnedThreads,
        ...(sidebar.projects || []).flatMap(project => project.threads || [])
      ].find(item => item.id === readMainSessionState().selectedId);
      reconcileSelectedThread(selected);
      if (selected?.hasUnreadTurn && !isActiveThread())
        void markVisibleThreadRead().catch(error => notice(error.message, true));
    } while (request.again && deviceId === session?.device.id && version === sidebarVersion);
  })();
  request.promise = promise; setSidebarRequest(request);
  try { await promise; }
  finally {
    request.releasePriority?.();
    if (sidebarRequest?.promise === promise) setSidebarRequest(null);
  }
}
function captureSidebarPopup(root) {
  const popup = activePopup && root.contains(activePopup.trigger) ? activePopup : null;
  if (!popup) return null;
  const box = popup.trigger.getBoundingClientRect();
  return { popup, id: popup.trigger.id, position: popup.position
    ? { x: popup.position.x - box.left, y: popup.position.y - box.top } : null };
}
function restoreSidebarPopup(state) {
  if (!state || activePopup !== state.popup) return;
  const { popup } = state, trigger = document.getElementById(state.id);
  if (!trigger || trigger.disabled) { closePopup(); return; }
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
  if (!scope || scope !== privateInputScope(session) || session.readOnly || !connected
      || priorityClearRequest?.scope === scope || !ids.length) return;
  const request = { scope };
  const current = () => scope === privateInputScope(session);
  priorityClearRequest = request;
  renderSidebar();
  try {
    // 只发送点击时的候选项；不乐观删行，服务器核对后由原有侧栏事件同步到所有在线端。
    // 单次请求最多提交 4096 个会话 ID，与服务端 MAX_CLEAR_IDS 一致；不截断显示名单。
    const result = await mutate("clearRecentPriority", { threadIds: ids.slice(0, 4096),
      enabledInstanceIds: enabledInstanceIds() });
    if (current() && !result.removed) notice(single ? "该会话当前非空闲或存在未读，未移出分组。" : "没有仍可清除的已读会话。");
  } catch (error) {
    if (current()) notice(error.message, true);
  } finally {
    if (current()) {
      try { await loadSidebar(null, { fresh: true }); }
      catch (error) { if (current()) notice(error.message, true); }
    }
    if (priorityClearRequest === request) priorityClearRequest = null;
    if (current()) renderSidebar();
  }
}

export function recentPriorityMenuOptions(showPinned, togglePinnedSection) {
  // 用户要求勾选后显示“√”，表示显示置顶分组，不是把优先事项中的全部会话设为置顶。
  return [{ value: "pinned", label: "置顶", icon: "pin", checkable: true,
    selected: showPinned === true, checkmark: "√", keepOpen: true, action: togglePinnedSection }];
}
export function renderSidebar() {
  renderSessionFilter();
  syncSideThreadUnread();
  const root = $("#sidebar-content");
  if (!root || !sidebar) return;
  // 点击会话行或分组头期间（pointerdown 至 pointerup/click）若后台 SSE、轮询或切回窗口触发 renderSidebar()
  // 引起上方行增删位移或节点搬运，浏览器会把 click 派发给公共祖先而吞掉切换点击；
  // 在 #sidebar-content 上安装一次性按压守卫，按压期延后后台重绘，并在释放后下一宏任务补绘（click 命中后立即解锁）。
  let pressGuard = root._sidebarPressGuard;
  if (!pressGuard && typeof root.addEventListener === "function"
      && typeof window !== "undefined" && typeof window.addEventListener === "function"
      && typeof setTimeout === "function" && typeof clearTimeout === "function") {
    const controller = typeof AbortController === "function" ? new AbortController() : null;
    const listenerOpts = (capture = false) => controller
      ? (capture ? { capture: true, signal: controller.signal } : { signal: controller.signal })
      : capture;
    pressGuard = {
      active: false,
      pointerId: null,
      pressedAnchor: null,
      deferred: false,
      safetyTimer: null,
      flushTimer: null,
      dispose() {
        clearTimeout(pressGuard.safetyTimer); pressGuard.safetyTimer = null;
        clearTimeout(pressGuard.flushTimer); pressGuard.flushTimer = null;
        pressGuard.active = false; pressGuard.pointerId = null; pressGuard.pressedAnchor = null; pressGuard.deferred = false;
        controller?.abort();
      }
    };
    const clearTimers = () => {
      clearTimeout(pressGuard.safetyTimer); pressGuard.safetyTimer = null;
      clearTimeout(pressGuard.flushTimer); pressGuard.flushTimer = null;
    };
    const flushDeferred = () => {
      clearTimers();
      pressGuard.active = false;
      pressGuard.pointerId = null;
      pressGuard.pressedAnchor = null;
      if (!root.isConnected) { pressGuard.dispose(); return; }
      if (!pressGuard.deferred) return;
      pressGuard.deferred = false;
      renderSidebar();
    };
    const scheduleFlush = (delay = 0) => {
      if (!pressGuard.active) return;
      clearTimeout(pressGuard.safetyTimer); pressGuard.safetyTimer = null;
      clearTimeout(pressGuard.flushTimer);
      // 行内 pointerup 即将触发 click：延后 60ms 兜底补绘，防止高负载/触控路径下宏任务抢跑于 click 搬运 DOM 吞点击；
      // 拖出释放/pointercancel/blur 不会产生 click，维持 0ms 下一宏任务立即补绘。正常点击由下方 click 捕获监听即时解锁。
      pressGuard.flushTimer = setTimeout(flushDeferred, delay);
    };
    root.addEventListener("pointerdown", event => {
      if (!root.isConnected) { pressGuard.dispose(); return; }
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
    }, listenerOpts(true));
    root.addEventListener("click", () => {
      if (!root.isConnected) { pressGuard.dispose(); return; }
      // click 已落入侧栏：立即释放按压锁，让本次点击触发的 selectThread/折叠等同步 renderSidebar 立即生效；
      // 若本次点击未同步重绘但期间有被延后的侧栏更新，在 click 冒泡结束后的下一宏任务补绘。
      if (pressGuard.active) {
        clearTimers();
        pressGuard.active = false;
        pressGuard.pointerId = null;
        pressGuard.pressedAnchor = null;
        if (pressGuard.deferred) pressGuard.flushTimer = setTimeout(flushDeferred, 0);
      }
    }, listenerOpts(true));
    const onPointerRelease = event => {
      if (!root.isConnected) { pressGuard.dispose(); return; }
      if (!pressGuard.active) return;
      if (pressGuard.pointerId != null && event.pointerId != null && event.pointerId !== pressGuard.pointerId) return;
      const target = event.target?.nodeType === 1 ? event.target : event.target?.parentElement;
      const sameRowUp = event.type === "pointerup" && pressGuard.pressedAnchor && target
        && (pressGuard.pressedAnchor === target || pressGuard.pressedAnchor.contains?.(target));
      scheduleFlush(sameRowUp ? 60 : 0);
    };
    window.addEventListener("pointerup", onPointerRelease, listenerOpts(true));
    window.addEventListener("pointercancel", onPointerRelease, listenerOpts(true));
    window.addEventListener("blur", () => {
      if (!root.isConnected) { pressGuard.dispose(); return; }
      if (pressGuard.active) scheduleFlush();
    }, listenerOpts(false));
    root._sidebarPressGuard = pressGuard;
  }
  if (pressGuard?.active) {
    if (!root.isConnected) {
      pressGuard.dispose();
    } else {
      pressGuard.deferred = true;
      return;
    }
  }
  if (pressGuard) {
    pressGuard.deferred = false;
    clearTimeout(pressGuard.flushTimer); pressGuard.flushTimer = null;
  }
  // 用户要求当前主会话收到审批或问答立即提醒；正文里的新请求优先于尚未刷新的目录快照，所以选中会话只借用 thread.requests。
  // 执行与未读必须以侧栏条目为准：它随 turn/started、turn/completed、readState 事件和已读回执实时更新，
  // 而 thread.priority 只是上一次读取会话详情时的快照，不会跟着更新。用户要求进入会话后蓝点立即消失、
  // 当前会话执行完成不留蓝点；以前这里用 thread.priority 覆盖，已读回执成功后选中会话的蓝点（或执行圈）
  // 会一直停在旧快照上，直到切换到别的会话才消失。三实例详情均带服务端 priority，必须统一以侧栏条目为准。
  const attentionItemFor = item => item.id === readMainSessionState().thread?.id && Array.isArray(readMainSessionState().thread.requests)
    ? { ...item, requests: readMainSessionState().thread.requests } : item;
  const attentionFor = item => sidebarAttentionState(attentionItemFor(item));
  restoreSidebarPreferences();
  filterDeletedSidebar(sidebar);
  filterSideThreadSidebar(sidebar);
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
  const domCache = root._sidebarDomCache || (root._sidebarDomCache = {
    sections: new Map(),
    projects: new Map(),
    rows: new Map(),
    priorityControls: null,
    loadMores: new Map(),
    empties: new Map(),
  });
  const usedSections = new Set(), usedProjects = new Set(), usedRows = new Set();
  const usedLoadMores = new Set(), usedEmpties = new Set();
  const rootChildren = [];
  // 与 composer.js 中 .row-menu-button 的禁用条件保持完全一致，防止只读会话下侧栏刷新与 updateComposer 交替翻转 disabled 触发 150ms 闪烁。
  const menuDisabled = !!session?.readOnly
    || (typeof threadReadOnly === "function" && threadReadOnly()
      && !(typeof threadOwnedElsewhere === "function" && threadOwnedElsewhere()))
    || (typeof sidebarBusy === "boolean" && sidebarBusy) || !connected;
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
    if (!node || node.tagName?.toLowerCase() !== tag && node.tag !== tag) {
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
    mode: sidebarFilters.mode ?? sidebar.preferences.mode,
    chats: sidebarFilters.chats ?? sidebar.preferences.chats,
    projects: sidebarFilters.projects ?? sidebar.preferences.projects,
    pinned: sidebarFilters.pinned ?? sidebar.preferences.pinned,
    showPinned: sidebarFilters.showPinned === true
  };
  const viewToggle = $("#sidebar-view-toggle");
  const viewLabel = preferences.mode === "project" ? "切换到最近会话" : "切换到项目视图";
  viewToggle.title = viewLabel; viewToggle.setAttribute("aria-label", viewLabel);
  viewToggle.removeAttribute("aria-busy"); viewToggle.disabled = false;
  if (viewToggle.dataset.mode !== preferences.mode) {
    viewToggle.dataset.mode = preferences.mode;
    viewToggle.replaceChildren(icon(preferences.mode === "project" ? "recent" : "folderClosed"));
  }
  const pinnedIds = new Set(sidebar.pinnedThreads.map(item => item.id));
  const projectNames = new Map(sidebar.projects.map(project => [project.id, project.name]));
  const domId = (type, id) => `${type}-${encodeURIComponent(id)}`;
  const normalizedSearch = search.replace(/[\\/]+/g, " ");
  const searchMatches = item => !search || `${item.title || ""} ${item.name || ""} ${projectNames.get(item.projectId) || ""}
    ${item.cwd || ""} ${(item.roots || []).join(" ")}`
    .toLowerCase().replace(/[\\/]+/g, " ").includes(normalizedSearch);
  const matches = item => typeMatches(item) && searchMatches(item);
  const sortThreads = (items, mode) => mode === "updated_at"
    ? [...items].sort((left, right) => sidebarUpdatedAt(right) - sidebarUpdatedAt(left)
      || sidebarTimestamp(right.createdAt) - sidebarTimestamp(left.createdAt) || left.id.localeCompare(right.id))
    : [...items];
  const allowedProjectThreadLimits = new Set([5, 10, 20, 50]);
  const projectThreadLimit = allowedProjectThreadLimits.has(appearance.projectThreadLimit)
    ? appearance.projectThreadLimit : 5;

  const openThread = async item => {
    await selectThread(item.id);
  };
  const threadProjectName = item => projectNames.get(item.projectId)
    || String(item.cwd || "").replace(/[\\/]+$/, "").split(/[\\/]/).pop()
    || "未分配项目";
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
    const backend = item.backend === "claude" || claudeThreadId(item.id) ? "claude"
      : item.backend === "antigravity" || antigravityThreadId(item.id) ? "antigravity" : "codex";
    const projectName = recentView ? threadProjectName(item) : "";
    const openRow = () => void openThread(item).catch(error => notice(error.message, true));
    if (!entry) {
      const container = element("div", nextRowClass);
      container.dataset.threadId = item.id;
      // 复用行统一由 title.onclick 持有最新点击动作，避免与 ui/dom.js 的 addEventListener("click") 叠加触发两次 selectThread。
      const title = button(item.title, item.title, () => {}, "thread-link");
      title.id = domId("thread", rowKey);
      entry = {
        container, title, readOnly, recentView: null, backend: null,
        labelSpan: null, projectSpan: null, state: null, stateSig: "idle", menu: null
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
        const state = presentation.icon ? icon(presentation.icon)
          : element("span", `thread-state${active ? " active" : " unread"}`);
        state.classList.add("thread-state", attention, presentation.state);
        state.title = presentation.label;
        state.removeAttribute("aria-hidden");
        state.setAttribute("role", "img"); state.setAttribute("aria-label", state.title);
        entry.state = state;
        entry.stateSig = nextStateSig;
      }
      // 状态位悬停会让出给“…”按钮；占用、等待、异常、后台与定时提示同步到标题提示，鼠标仍可查看。
      if (["occupied", "waiting", "error", "background", "scheduled"].includes(attention))
        nextTitleTooltip = `${item.title} · ${presentation.label}`;
    } else {
      entry.state = null;
      entry.stateSig = "idle";
    }
    if (title.title !== nextTitleTooltip) title.title = nextTitleTooltip;
    if (!readOnly) {
      const pinned = pinnedIds.has(item.id) || item.pinned;
      const deletion = threadDeletions.get(threadDeletionKey(item.id));
      const deleting = deletion && deletion.state !== "confirming";
      const menuLabel = `${item.title} 的会话菜单`;
      const options = threadMenuOptions(item, {
        pinned, deletion, deleting, independentWindow: independentThreadWindowAvailable(),
        openIn: threadOpenInMenu(item, {
          isAvailable: () => !threadDeletions.has(threadDeletionKey(item.id))
        }),
        removeFromPriority,
        deletionCheckPending: threadDeletionChecks.has(threadDeletionKey(item.id)),
        deletionConflict: threadDeletionConflict(item.id),
        openWindow: () => openIndependentThreadWindow(item),
        togglePinned: () => changeSidebar({ threadId: item.id, pinned: !pinned }),
        rename: () => renameSidebarThread(item),
        deleteThread: () => deleting ? checkThreadDeletion(deletion) : deleteSidebarThread(item)
      });
      if (!entry.menu) {
        const menu = rowMenu(domId("thread-menu", rowKey), menuLabel, options);
        menu.popupClassName = "thread-row-popup";
        // 与 Codex 参考菜单一致保留图标列和子菜单箭头；宽度与 style.css 中的紧凑会话菜单同步核对。
        menu.popupWidth = 224;
        menu.disabled = menuDisabled;
        entry.menu = menu;
        bindSidebarRowMenu(container, menu);
      } else {
        entry.menu.menuOptions = options;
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
    if (entry.toggle.getAttribute("aria-expanded") !== String(expanded))
      entry.toggle.setAttribute("aria-expanded", String(expanded));
    reconcileDomChildren(entry.heading, action ? [entry.toggle, action] : [entry.toggle]);
    entry.body.hidden = !expanded;
    reconcileDomChildren(entry.body, children);
    rootChildren.push(entry.heading, entry.body);
  }
  function projectGroup(project) {
    if (!projectTypeVisible(project)) return null;
    const available = sortThreads(project.threads.filter(item => !pinnedIds.has(item.id) && typeMatches(item)), preferences.projects);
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
      if (entry.projectTitle.getAttribute("aria-label") !== project.name)
        entry.projectTitle.setAttribute("aria-label", project.name);
      if (entry.projectTitle.title !== nextProjectTitle) entry.projectTitle.title = nextProjectTitle;
      if (entry.expanded !== projectExpanded) {
        entry.folderIcon = icon(projectExpanded ? "folder" : "folderClosed");
        entry.projectTitle.replaceChildren(entry.folderIcon, entry.labelSpan);
        entry.expanded = projectExpanded;
      }
    }
    entry.projectTitle.onclick = toggleProject;
    if (entry.projectTitle.getAttribute("aria-expanded") !== String(projectExpanded))
      entry.projectTitle.setAttribute("aria-expanded", String(projectExpanded));
    if (!readOnly) {
      const openInExplorer = typeof projectOpenInExplorer === "function" ? projectOpenInExplorer(project) : null;
      const menuLabel = `${project.name} 的项目菜单`;
      const options = typeof projectMenuOptions === "function"
        ? projectMenuOptions(project, {
            openInExplorer,
            startChat: () => startNewChat(project.id),
            togglePinned: () => changeSidebar({ projectId: project.id, pinned: !project.pinned })
          })
        : [
            { value: "newChat", label: "在此项目新建会话", icon: "plus", action: () => startNewChat(project.id) },
            { value: "pin", label: project.pinned ? "取消置顶项目" : "置顶项目", icon: "pin",
              action: () => changeSidebar({ projectId: project.id, pinned: !project.pinned }) }
          ];
      const { header } = entry;
      if (!entry.menu) {
        const projectMenu = rowMenu(domId("project-menu", project.id), menuLabel, options);
        projectMenu.popupClassName = "thread-row-popup";
        // 按方案 B 统一紧凑右键下限 112px（COMPACT_CONTEXT_MENU_MIN_WIDTH）并随内容自适应。
        projectMenu.popupWidth = 112;
        projectMenu.popupAutoWidth = true;
        projectMenu.disabled = menuDisabled;
        entry.menu = projectMenu;
        // 项目行右键、触屏长按、ContextMenu/Shift+F10 与“…”按钮共用同一项目菜单。
        bindSidebarRowMenu(header, projectMenu);
      } else {
        entry.menu.menuOptions = options;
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
      if (visible.length < items.length) groupChildren.push(reuseLoadMore(`project:${projectKey}`, "查看更多", "load-more project-load-more", () => {
        projectVisibleThreadCounts.set(project.id, Math.min(items.length, visible.length + projectThreadLimit));
        renderSidebar();
      }));
      if (!items.length) groupChildren.push(reuseEmpty(`project:${projectKey}`, "small", "empty-project",
        project.threads.some(typeMatches) ? "会话已移至置顶区" : project.threads.length ? "没有符合实例筛选的会话" : "暂无会话"));
    }
    reconcileDomChildren(entry.group, groupChildren);
    return entry.group;
  }
  if (preferences.mode === "project") {
    const pinnedChildren = sortThreads(sidebar.pinnedThreads.filter(matches), preferences.pinned)
      .map(item => row(item, "pinned"));
    pinnedChildren.push(...sidebar.projects.filter(project => project.pinned).map(projectGroup).filter(Boolean));
    appendSection("project:pinned", "置顶", pinnedChildren);
    appendSection("project:projects", "项目",
      sidebar.projects.filter(project => !project.pinned).map(projectGroup).filter(Boolean));
    const unassigned = sortThreads(sidebar.recent.filter(item => !item.projectId && !pinnedIds.has(item.id) && matches(item)), preferences.chats);
    appendSection("project:recent", "最近", unassigned.map(item => row(item)));
  } else {
    const mergedRecent = [];
    const mergedIds = new Set();
    for (const item of [...sidebar.recent, ...sidebar.pinnedThreads]) {
      if (mergedIds.has(item.id)) continue;
      mergedIds.add(item.id); mergedRecent.push(item);
    }
    // 用户要求独立客户端、网页和 Android 共用优先事项。冷启动/恢复只投影服务名单；
    // 旧服务没有名单时只显示当前待处理会话，不伪造可写的共享状态。
    const priorityIds = new Set(Array.isArray(sidebar.recentPriorityIds) ? sidebar.recentPriorityIds
      : mergedRecent.filter(item => item.priority?.eligible !== false
        && !["idle", "scheduled", "background"].includes(sidebarAttentionState({ ...attentionItemFor(item), externalWriter: false }))).map(item => item.id));
    // 日期分组始终按原生最近活动展示；仅打开旧会话不重排，也不继承桌面的手动会话顺序。
    const recent = sortThreads(mergedRecent.filter(matches), "updated_at");
    const recentById = new Map(recent.map(item => [item.id, item]));
    const priority = [...priorityIds].flatMap(id => recentById.has(id) ? [recentById.get(id)] : []);
    const knownClearable = new Set(sidebar.recentPriorityClearableIds || []);
    const clearIds = new Set(mergedRecent.filter(item => priorityIds.has(item.id)
      // 定时尚未派发仍是空闲：只增加状态图标，不改变已有“清除已读会话”的服务端判定。
      // 后台图标只改变显示，不替代服务端的优先事项清除资格，也不因图标自动改变名单。
      && knownClearable.has(item.id) && ["idle", "scheduled", "background"].includes(sidebarAttentionState({
        ...attentionItemFor(item), externalWriter: false }))).map(item => item.id));
    const scope = privateInputScope(session);
    const clearing = !!scope && priorityClearRequest?.scope === scope;
    if (!domCache.priorityControls) {
      const actions = element("span", "priority-section-actions");
      const clear = button("", "清除已读会话", () => {}, "priority-clear-button");
      clear.id = "clear-recent-priority";
      clear.append(icon("eraser"));
      const options = button("", "优先事项设置", () => togglePopup(options), "icon-button priority-options-button");
      options.id = "recent-priority-options";
      options.setAttribute("aria-haspopup", "menu"); options.setAttribute("aria-expanded", "false");
      options.append(icon("slidersHorizontal"));
      options.popupWidth = 160;
      options.onkeydown = event => {
        if (["ArrowDown", "ArrowUp"].includes(event.key)) {
          event.preventDefault(); openPopup(options, { edge: event.key === "ArrowUp" ? "last" : "first" });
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
      clear.disabled = clearing || !scope || !connected || session.readOnly;
    }
    options.menuOptions = recentPriorityMenuOptions(preferences.showPinned, () => {
      if (!scope || scope !== privateInputScope(session)) return;
      setRecentPinnedVisible(!preferences.showPinned);
    });
    // 用户要求设置图标固定在最右侧，清除已读在其左侧；空优先事项也保留标题和入口。
    // 内部分组键沿用 list:priority，改名不清除已有折叠及优先事项状态。
    reconcileDomChildren(actions, showClear ? [clear, options] : [options]);
    // 用户要求仅“优先事项”分组内的会话右键菜单在“删除会话”上方提供“移出分组”且带分割线，
    // 口径与顶部“清除已读会话”一致：仅空闲且已读时允许移出，否则置灰禁用。
    const priorityRemoveFor = item => {
      const clearable = clearIds.has(item.id);
      const disabled = clearing || !scope || !connected || session.readOnly || !clearable;
      const disabledReason = clearing ? "正在移出优先事项"
        : !scope || !connected ? "当前离线，暂不可移出分组"
        : !clearable ? "仅空闲且已读的会话可移出分组" : "";
      return {
        disabled,
        disabledReason,
        action: () => clearRecentPriority([item.id], scope, { single: true })
      };
    };
    appendSection("list:priority", "优先事项",
      priority.map(item => row(item, "recent", true, priorityRemoveFor(item))),
      actions, { keepEmpty: true });
    if (preferences.showPinned) {
      appendSection("list:pinned", "置顶",
        sortThreads(sidebar.pinnedThreads.filter(matches), preferences.pinned).map(item => row(item, "pinned", true)),
        null, { keepEmpty: true });
    }
    // 置顶分组开启时不在日期分组重复显示；有未读/执行状态的置顶会话仍保留原有优先事项提升。
    const dated = recent.filter(item => !priorityIds.has(item.id)
      && (!preferences.showPinned || !pinnedIds.has(item.id)));
    const visible = search ? dated : dated.slice(0, recentLimit);
    for (const group of sidebarRecentDateGroups(visible)) {
      const children = group.items.map(item => row(item, "recent", true));
      if (group.key === "history") {
        if (visible.length < dated.length)
          children.push(reuseLoadMore("recent:show-more", "显示更多会话", "load-more", () => { setRecentLimit(recentLimit + (40)); renderSidebar(); }));
        else if (sidebar.nextCursor)
          children.push(reuseLoadMore("recent:load-more", "加载更多会话", "load-more", () => {
            void loadSidebar(sidebar.nextCursor).catch(error => notice(error.message, true));
          }));
      }
      appendSection(`list:${group.key}`, group.label, children);
    }
  }
  if (preferences.mode === "project" && sidebar.nextCursor) rootChildren.push(reuseLoadMore("project:load-more", "加载更多会话", "load-more", () => {
    void loadSidebar(sidebar.nextCursor).catch(error => notice(error.message, true));
  }));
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
  setSelectOptions(getMainPaneRef("projectSelect"), newChatProjectOptions(sidebar.projects));
  changeCreationProject();
  if (root.scrollTop !== scrollTop) root.scrollTop = scrollTop;
  if (popupState) restoreSidebarPopup(popupState);
  else if (focusId && !root.contains(document.activeElement)) {
    const restored = document.getElementById(focusId) || [...root.querySelectorAll(".thread-row")]
      .find(item => item.dataset.threadId === focusedThread)?.querySelector(focusedMenu ? ".row-menu-button" : ".thread-link");
    restored?.focus({ preventScroll: true });
  }
  fitPopup();
}
