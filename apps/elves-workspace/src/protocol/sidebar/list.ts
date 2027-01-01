import { copyText as copyClipboardTextFallback } from "@elves/ui/lib/clipboard";
import { copySessionId as copyFormattedSessionId, formatSessionIdForCopy } from "../../../../../assets/harness/session-id-copy.js";
import { readMainSessionState } from "../core/pane-registry";
import { getPageLeaving, getSidebar, session, setSidebar } from "../core/state";
import { api, promoteReadPriority } from "../api";
import { antigravityThreadId, claudeThreadId, isActiveThread, privateInputScope } from "../session/capabilities";
import { foregroundReadGeneration, initialAuthenticationRequired } from "../session/connection-state";
import { enabledInstanceIds } from "../session/instances";
import { relatedSessionView } from "../session/related-state";
import { cacheDisplayData, sidebarSnapshot } from "../session/thread-cache";
import { sharedSettingsState } from "../settings/shared-state";
import { filterSideThreadSidebar, restoreSidebarPreferences, sidebarFilters } from "./actions";
import { filterDeletedSidebar } from "./deletion-state";
import {
  applySidebarReadSuppressionToItems,
  cancelSidebarClearableRetry,
  clientUnreadBadgeRequest,
  clientUnreadBadgeTimer,
  clientUnreadThreadCount,
  collapsedSidebarSections,
  markSidebarThreadReadLocally,
  mergeIncompleteSidebar,
  projectVisibleThreadCounts,
  setClientUnreadBadgeRequest,
  setClientUnreadBadgeTimer,
  setSidebarFilterDeviceId,
  setSidebarRequest,
  setSidebarVersion,
  sidebarAttentionState,
  sidebarClearableRetryState,
  sidebarDeferredReadRefreshIds,
  sidebarFilterDeviceId,
  sidebarPriorityRefreshSuppressions,
  sidebarReadRefreshSuppressions,
  sidebarRequest,
  sidebarSideActiveQueues,
  sidebarVersion,
} from "./list-state";
import { $, notice } from "../ui/host-hooks";

let activePopupGetter: any = () => null;
let renderSidebarHook: any = () => {};
let threadHasUnsentDraftHook: any = (_id?: any) => false;
let copyTextHook: any = async () => false;
let copySessionIdHook: any = async () => false;
let applicationIconHook: any = () => null;
let reconcileSelectedThreadHook: any = () => {};
let markVisibleThreadReadHook: any = async () => {};
export function registerSidebarListPriorityHooks(hooks: any = {}): void {
  if (typeof hooks.renderSidebar === "function") renderSidebarHook = hooks.renderSidebar;
  if (typeof hooks.threadHasUnsentDraft === "function") threadHasUnsentDraftHook = hooks.threadHasUnsentDraft;
  if (typeof hooks.getActivePopup === "function") activePopupGetter = hooks.getActivePopup;
  if (typeof hooks.copyText === "function") copyTextHook = hooks.copyText;
  if (typeof hooks.copySessionId === "function") copySessionIdHook = hooks.copySessionId;
  if (typeof hooks.applicationIcon === "function") applicationIconHook = hooks.applicationIcon;
  if (typeof hooks.reconcileSelectedThread === "function") reconcileSelectedThreadHook = hooks.reconcileSelectedThread;
  if (typeof hooks.markVisibleThreadRead === "function") markVisibleThreadReadHook = hooks.markVisibleThreadRead;
}

export function getSidebarListPriorityHooks() {
  return {
    getActivePopup: activePopupGetter,
    renderSidebar: renderSidebarHook,
    threadHasUnsentDraft: threadHasUnsentDraftHook,
    copyText: copyTextHook,
    copySessionId: copySessionIdHook,
    applicationIcon: applicationIconHook,
    reconcileSelectedThread: reconcileSelectedThreadHook,
    markVisibleThreadRead: markVisibleThreadReadHook,
  };
}

// 供侧栏“状态优先”排序切离缓冲判断会话是否存在未发送草稿（含非空文本、Skill、工作区文件提及、行内短引用、附件、引用与目标）。（LP-0017 按 6072e9be6 恢复）
export function hasUnsentDraftPayload(draft: any): boolean {
  if (!draft || typeof draft !== "object") return false;
  return Boolean(
    String(draft.text || "").trim() ||
      draft.skills?.length ||
      draft.fileMentions?.length ||
      draft.inlineQuotes?.length ||
      draft.attachments?.length ||
      draft.quotes?.length ||
      draft.goalMode,
  );
}

export function readStoredThreadHasUnsentDraft(id: unknown, scope: string | null | undefined): boolean {
  if (typeof id !== "string" || !id.trim()) return false;
  if (typeof localStorage === "undefined" || typeof localStorage.getItem !== "function") return false;
  const resolvedScope = (scope && scope.trim()) || "default";
  try {
    const raw = localStorage.getItem(`elves:drafts:v2:draft:${resolvedScope}:${id.trim()}`);
    if (!raw) return false;
    return hasUnsentDraftPayload(JSON.parse(raw));
  } catch {
    return false;
  }
}

export interface WorkspaceSidebarListPriorityHostDeps {
  readonly getActivePopup?: () => unknown;
  readonly renderSidebar?: () => void;
  readonly threadHasUnsentDraft?: (id?: string) => boolean;
  readonly getScope?: () => string | null | undefined;
  readonly copyText?: (text: string) => Promise<boolean> | boolean;
  readonly applicationIcon?: (target?: any) => unknown;
  readonly reconcileSelectedThread?: (row?: any) => unknown;
  readonly markVisibleThreadRead?: (id?: string) => Promise<unknown> | unknown;
}

// 按 6072e9be6 恢复（LP-0017）并收口至统一剪贴板真源（UI-038）：旧位置 assets/harness/features/sidebar/list.js:92,666,728,826 & session-id-copy.js:127 & features/composer/drafts.js:286
export function createWorkspaceSidebarListPriorityHostHooks(deps: WorkspaceSidebarListPriorityHostDeps = {}) {
  const copySidebarText = async (text: string): Promise<boolean> => {
    if (!text) return false;
    if (typeof deps.copyText === "function") return Boolean(await deps.copyText(text));
    return copyClipboardTextFallback(text, { silent: true });
  };
  return {
    getActivePopup: () => {
      if (typeof deps.getActivePopup === "function") return deps.getActivePopup();
      if (typeof document !== "undefined" && typeof document.querySelector === "function") {
        return document.querySelector('[role="menu"], .context-menu, .popover-menu, dialog[open]') ?? null;
      }
      return null;
    },
    renderSidebar: () => deps.renderSidebar?.(),
    threadHasUnsentDraft: (id?: any) => {
      if (typeof deps.threadHasUnsentDraft === "function") return Boolean(deps.threadHasUnsentDraft(id));
      return readStoredThreadHasUnsentDraft(id, deps.getScope?.() ?? privateInputScope(session));
    },
    copyText: copySidebarText,
    copySessionId: async (item?: any) => copyFormattedSessionId(item, { writeText: text => copySidebarText(text) }),
    applicationIcon: (target?: any) => (typeof deps.applicationIcon === "function" ? deps.applicationIcon(target) : null),
    reconcileSelectedThread: (row?: any) => deps.reconcileSelectedThread?.(row),
    markVisibleThreadRead: (id?: any) => Promise.resolve(deps.markVisibleThreadRead?.(id)),
  };
}
const renderSidebar = () => renderSidebarHook();
const threadHasUnsentDraft = (id?: any) => threadHasUnsentDraftHook(id);
const copyText = (text?: any) => copyTextHook(text);
const copySessionId = (item?: any) => copySessionIdHook(item);
const applicationIcon = (name?: any) => applicationIconHook(name);
const reconcileSelectedThread = (row?: any) => reconcileSelectedThreadHook(row);
const markVisibleThreadRead = () => markVisibleThreadReadHook();

function clientUnreadBadgeAvailable(): any {
  return typeof window.__ELVES_UNREAD_BADGE__?.setCount === "function";
}

// 本机菜单固定为重命名、置顶、（标记为未读/已读）、独立窗口、复制、打开方式、删除；远程各端移除独立窗口和打开方式，不留禁用占位。
// OPT-017：已读主会话显示“标记为未读”，未读主会话切换显示“标记为已读”；执行中或待审批/回复会话隐藏该项且不留禁用占位。
// 最近会话的“优先事项”分组额外在“删除会话”上方提供“移出分组”并加分割线（空闲且已读，或异常状态无运行/等待/活跃队列时可点）。
// 复制和本机打开方式使用二级菜单。
// 用户要求统一封装会话 ID 复制逻辑（见 session-id-copy.js）：
// WSL 会话为 `WSL 名称 实例名称 会话 ID`，本机会话为 `实例名称 会话 ID`，优先使用 nativeId 且不复制不完整 ID。
export function threadMenuOptions(
  item?: any,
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
  }: any = {},
): any {
  const projectPath: any = typeof item?.cwd === "string" && item.cwd.trim() ? item.cwd : "";
  const copiedId: any = formatSessionIdForCopy(item);
  const copies: any = [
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
    // 空闲且已读，或异常状态（无运行/等待/活跃队列）的会话允许移出；其他非空闲、未读、删除中或请求在途时置灰禁用并说明原因。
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
// 用户要求（2026-12-24）紧跟其下方新增“复制工作路径”，复用会话右键子菜单同款文案与 folderClosed 图标。
export function projectMenuOptions(project?: any, { openInExplorer = null, startChat, togglePinned }: any = {}): any {
  const rawProjectPath = project?.cwd ?? project?.path;
  const projectPath = typeof rawProjectPath === "string" ? rawProjectPath.trim() : "";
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
    {
      value: "copyWorkingPath",
      label: "复制工作路径",
      icon: "folderClosed",
      disabled: !projectPath,
      action: () => void copyText(projectPath),
    },
  ];
}

export function syncClientUnreadBadge(value: any = getSidebar()): any {
  if (!clientUnreadBadgeAvailable()) return;
  // 数字来自完整的当前侧栏快照，搜索、分组折叠及会话实例快捷筛选不改变未读总数。
  window.__ELVES_UNREAD_BADGE__.setCount(session && !initialAuthenticationRequired ? clientUnreadThreadCount(value) : 0);
}
async function refreshClientUnreadBadge(): Promise<any> {
  if (!clientUnreadBadgeAvailable() || !session || getPageLeaving() || !document.hidden || initialAuthenticationRequired || navigator.onLine === false) return;
  if (clientUnreadBadgeRequest) {
    clientUnreadBadgeRequest.again = true;
    return clientUnreadBadgeRequest.promise;
  }
  const scope: any = privateInputScope(session),
    instances: any = enabledInstanceIds();
  const request: any = { controller: new AbortController(), again: false, promise: null };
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
        const value: any = await api(
          "/api/read/sidebar",
          { cursor: null, enabledInstanceIds: instances, lightweight: true },
          undefined,
          request.controller.signal,
          {
            resourcePriority: "background",
          },
        );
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
export function stopClientUnreadBadgePolling(clear: any = false): any {
  clearInterval(clientUnreadBadgeTimer);
  setClientUnreadBadgeTimer(null);
  clientUnreadBadgeRequest?.controller.abort();
  setClientUnreadBadgeRequest(null);
  if (clear && clientUnreadBadgeAvailable()) window.__ELVES_UNREAD_BADGE__.setCount(0);
}
export function startClientUnreadBadgePolling(): any {
  stopClientUnreadBadgePolling();
  if (!clientUnreadBadgeAvailable() || !session || !document.hidden || getPageLeaving()) return;
  // 仅独立客户端主窗口在后台保留轻量未读刷新；实时事件沿用原 1.2 秒合并，
  // 无事件或断线后以 60 秒纯内存轻量只读查询（lightweight: true）补齐，不触发目录发现、占用扫描或前台轮询。
  void refreshClientUnreadBadge();
  setClientUnreadBadgeTimer(setInterval(() => void refreshClientUnreadBadge(), 60000));
}
/** 短路结构相等比较，替代对整棵侧栏对象做两遍大字符串 JSON.stringify 分配。 */
function sameSidebarValue(a?: any, b?: any): any {
  if (a === b) return true;
  if (!a || !b || typeof a !== "object" || typeof b !== "object") return false;
  if (Array.isArray(a)) {
    if (!Array.isArray(b) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) if (!sameSidebarValue(a[i], b[i])) return false;
    return true;
  }
  if (Array.isArray(b)) return false;
  const keysA: any = Object.keys(a),
    keysB: any = Object.keys(b);
  if (keysA.length !== keysB.length) return false;
  for (let i = 0; i < keysA.length; i++) {
    const key: any = keysA[i];
    if (!Object.prototype.hasOwnProperty.call(b, key) || !sameSidebarValue(a[key], b[key])) return false;
  }
  return true;
}

export async function loadSidebar(cursor: any = null, { fresh = false, resourcePriority = "foreground", _clearableBackoff = false }: any = {}): Promise<any> {
  if (getPageLeaving()) return;
  if (typeof document !== "undefined" && document.hidden) {
    cancelSidebarClearableRetry();
    return refreshClientUnreadBadge();
  }
  const clearableRetry: any =
    typeof sidebarClearableRetryState !== "undefined"
      ? sidebarClearableRetryState
      : (loadSidebar as any)._clearableRetry || ((loadSidebar as any)._clearableRetry = { timer: null, attempts: 0 });
  // 外部新发起的侧栏读取重置退避计数并取消旧挂起退避定时器，避免上一轮 3 次耗尽或瞬断后新读取永久失去延迟自愈。
  if (!_clearableBackoff) {
    if (clearableRetry.timer != null) {
      clearTimeout(clearableRetry.timer);
      clearableRetry.timer = null;
    }
    clearableRetry.attempts = 0;
  }
  const generation: any = foregroundReadGeneration;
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
  const version: any = setSidebarVersion(sidebarVersion + 1),
    deviceId: any = session?.device.id;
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
  const request: any = {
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
  const promise: any = (async () => {
    do {
      if (generation !== foregroundReadGeneration || request.controller.signal.aborted) return;
      request.again = false;
      request.cursor = request.nextCursor;
      let result: any;
      try {
        request.apiStarted = true;
        result = await api("/api/read/sidebar", { cursor: request.cursor, enabledInstanceIds: enabledInstanceIds() }, undefined, request.controller.signal, {
          resourcePriority: request.resourcePriority,
        });
      } catch (error: any) {
        if (generation !== foregroundReadGeneration || request.controller.signal.aborted || error?.name === "AbortError") return;
        if (request.again && deviceId === session?.device.id) continue;
        throw error;
      }
      if (generation !== foregroundReadGeneration || version !== sidebarVersion || !session || deviceId !== session.device.id) return;
      const applyReadSuppressions = (items: any) => applySidebarReadSuppressionToItems(items, sidebarReadRefreshSuppressions);
      const isMainThread = (item: any) => item.threadSource !== "subagent" && !item.source?.subAgent && !item.source?.subagent;
      result.recent = applyReadSuppressions(result.recent.filter(isMainThread));
      result.pinnedThreads = applyReadSuppressions(result.pinnedThreads.filter(isMainThread));
      for (const project of result.projects) project.threads = applyReadSuppressions(project.threads.filter(isMainThread));
      result.unreadSideThreads = result.unreadSideThreads || [];
      for (const id of sidebarReadRefreshSuppressions) markSidebarThreadReadLocally(id, result);
      filterDeletedSidebar(result, deviceId);
      filterSideThreadSidebar(result);
      const freshReturnedIds: any =
        result.complete === false
          ? new Set<any>([...(result.recent || []), ...(result.pinnedThreads || [])].map((item: any) => item?.id).filter(Boolean))
          : null;
      result = mergeIncompleteSidebar(getSidebar(), result);
      filterDeletedSidebar(result, deviceId);
      // 用户要求：侧栏响应附带的 projectPreferencesWarning / scheduledMessagesError 后台告警静默保留在快照字段中，不弹强提示。
      result.recentPriorityClearableIds = preserveClearablePriorityIds(getSidebar(), result, freshReturnedIds);
      if (result.recentPriorityClearableComplete !== false) {
        if (clearableRetry.timer != null) {
          clearTimeout(clearableRetry.timer);
          clearableRetry.timer = null;
        }
        clearableRetry.attempts = 0;
        if (typeof sidebarDeferredReadRefreshIds !== "undefined" && sidebarDeferredReadRefreshIds.size) {
          const clearableSet = new Set<any>(result.recentPriorityClearableIds || []);
          const prioritySet = new Set<any>(result.recentPriorityIds || []);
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
      const selected: any = [
        ...getSidebar().recent,
        ...getSidebar().pinnedThreads,
        ...(getSidebar().projects || []).flatMap((project: any) => project.threads || []),
      ].find((item: any) => item.id === readMainSessionState().selectedId);
      reconcileSelectedThread(selected);
      if (selected?.hasUnreadTurn && !isActiveThread())
        void markVisibleThreadRead().catch((error: any) => {
          if (error?.name !== "AbortError") notice(error.message, true);
        });
      // 若本次侧栏读取期间服务端优先事项代次并发变化导致 recentPriorityClearableIds 被保守置空，
      // 先立即补拉一次；若高频并发执行会话导致立即重试仍不完整，按 [600, 1500, 3000]ms 有界退避重试，
      // 避免清除按钮消失或其余空闲会话的“移出分组”永久置灰。
      if (result.recentPriorityClearableComplete === false && !request.again) {
        if (!request.clearableRetried) {
          request.clearableRetried = true;
          request.again = true;
          request.nextCursor = null;
        } else {
          const backoffDelays: any = [600, 1_500, 3_000];
          if (
            clearableRetry.attempts < backoffDelays.length &&
            clearableRetry.timer == null &&
            !(typeof document !== "undefined" && document.hidden) &&
            !getPageLeaving()
          ) {
            const delay: any = backoffDelays[clearableRetry.attempts++];
            clearableRetry.timer = setTimeout(() => {
              clearableRetry.timer = null;
              if (getPageLeaving() || (typeof document !== "undefined" && document.hidden) || !session || session.device.id !== deviceId) return;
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
// 用户要求：对齐线上效果，协议规则以旧模块为准；抽取优先事项常量、防闪灰锁、清理回执防倒写及状态优先下沉纯规则供 sidebarStore 委托复用。
export const PRIORITY_STATUS_SORT_STORAGE_PREFIX = "elves-priority-status-order-v1:";
export const PRIORITY_STATUS_SORT_MAX_IDS = 4096;
export const PRIORITY_MAX_CLEAR_IDS = 4096;
export const PRIORITY_CLEARABLE_BACKOFF_DELAYS_MS = Object.freeze([600, 1_500, 3_000] as const);
// 用户要求“状态优先”排序避免当前查看会话未读变已读或处理排队消息时立即下沉跳位：
// 1. 当前正在查看的主会话变为已读空闲后持续原地保位，不启动下沉倒计时，直到切离会话或离开会话页；
// 2. 切离无草稿会话后保留 4000ms 短缓冲（3～5 秒区间），存在未发送草稿时延长至 10000ms；
// 3. 非当前会话从待处理变为已消除统一保留 3000ms 防抖宽限（吸收三端 750ms 队列出队到 turn/started 空窗与审批恢复间隙）；
// 4. 倒计时到期时若指针悬停在优先事项区、正在按压或侧栏弹层展开，延后到交互结束后结算，避免在指针下跳行。
export const PRIORITY_DEMOTION_LEAVE_DELAY_MS = 4_000;
export const PRIORITY_DEMOTION_DRAFT_LEAVE_DELAY_MS = 10_000;
export const PRIORITY_DEMOTION_IDLE_GRACE_MS = 3_000;
export const PRIORITY_DEMOTION_POPUP_RECHECK_MS = 250;

// 用户要求（2026-12-10）：并发执行会话推进 priorityRevision 导致 recentPriorityClearableComplete=false 时，
// 同 priorityEpoch 下保留旧快照中仍留在优先事项且已核验非待处理的清除资格，避免已下沉会话“移出分组”瞬时闪灰；
// 同步对齐服务端 recent_priority::clearable 边界，排除未核验条目、requestsKnown=false 及 Codex 侧边不完整场景。
export function preserveClearablePriorityIds(previousSidebar?: any, nextSidebar?: any, freshReturnedIds: any = null): any {
  const baseClearable: any = Array.isArray(nextSidebar?.recentPriorityClearableIds) ? [...nextSidebar.recentPriorityClearableIds] : [];
  if (
    nextSidebar?.recentPriorityClearableComplete !== false ||
    !previousSidebar ||
    !Array.isArray(previousSidebar.recentPriorityClearableIds) ||
    !previousSidebar.recentPriorityClearableIds.length ||
    !Array.isArray(nextSidebar?.recentPriorityIds)
  ) {
    return baseClearable;
  }
  const prevEpoch: any = typeof previousSidebar.priorityEpoch === "string" && previousSidebar.priorityEpoch ? previousSidebar.priorityEpoch : null;
  const nextEpoch: any = typeof nextSidebar.priorityEpoch === "string" && nextSidebar.priorityEpoch ? nextSidebar.priorityEpoch : null;
  if (prevEpoch !== nextEpoch) return baseClearable;
  const nextPrioritySet = new Set<any>(nextSidebar.recentPriorityIds);
  const nextThreadsById = new Map<any, any>();
  for (const item of [...(nextSidebar.recent || []), ...(nextSidebar.pinnedThreads || [])]) {
    if (item && typeof item.id === "string" && !nextThreadsById.has(item.id)) nextThreadsById.set(item.id, item);
  }
  const preserved: any = previousSidebar.recentPriorityClearableIds.filter((id: any) => {
    if (!nextPrioritySet.has(id)) return false;
    if (freshReturnedIds && !freshReturnedIds.has(id)) return false;
    const item: any = nextThreadsById.get(id);
    if (!item || item.statusUnverified === true || item.requestsKnown === false) return false;
    const isClaudeOrAgy: any = item.backend === "claude" || item.backend === "antigravity" || claudeThreadId(id) || antigravityThreadId(id);
    if (!isClaudeOrAgy && nextSidebar.sideThreadsComplete === false) return false;
    return !isRecentPriorityPendingState(item);
  });
  if (!preserved.length) return baseClearable;
  return [...new Set<any>([...baseClearable, ...preserved])];
}

// 用户要求：对齐线上效果，协议规则以旧模块为准；从 6072e9be6 features/sidebar/list.js（L574-615）原样补迁 clearRecentPriority 回执版本防倒写与后台刷新裁决。
export function evaluatePriorityClearResult(localState?: any, result?: any, submittedCount: any = 0): any {
  if (!result?.removed || !Array.isArray(result.recentPriorityIds)) {
    return { applied: false, needsBackgroundRefresh: false };
  }
  const serverRev: any = Number.isInteger(result.priorityRevision) ? result.priorityRevision : null;
  const localRev: any = Number.isInteger(localState?.priorityRevision) ? localState.priorityRevision : null;
  const serverEpoch: any = typeof result.priorityEpoch === "string" && result.priorityEpoch ? result.priorityEpoch : null;
  const localEpoch: any = typeof localState?.priorityEpoch === "string" && localState.priorityEpoch ? localState.priorityEpoch : null;
  const epochChanged: any = serverEpoch !== null && localEpoch !== null && serverEpoch !== localEpoch;
  const sameEpoch: any = !epochChanged && ((serverEpoch !== null && localEpoch !== null) || (serverEpoch === null && localEpoch === null));
  const staleByRev: any = sameEpoch && serverRev !== null && localRev !== null && serverRev <= localRev;
  if (staleByRev) {
    return {
      applied: false,
      needsBackgroundRefresh: localState?.recentPriorityClearableComplete === false,
    };
  }
  const remainingIds = new Set<any>(result.recentPriorityIds);
  const removedIds = new Set<any>(Array.isArray(result.removedIds) ? result.removedIds : []);
  const nextClearableIds: any = Array.isArray(localState?.recentPriorityClearableIds)
    ? localState.recentPriorityClearableIds.filter((id: any) => remainingIds.has(id) && !removedIds.has(id))
    : [];
  const partialRemoval: any = submittedCount > 0 && result.removed < submittedCount;
  return {
    applied: true,
    needsBackgroundRefresh: epochChanged || partialRemoval,
    nextPriorityIds: [...new Set<any>(result.recentPriorityIds)],
    nextClearableIds,
    nextPriorityRevision: serverRev !== null ? serverRev : localRev,
    nextPriorityEpoch: serverEpoch !== null ? serverEpoch : localEpoch,
  };
}
let priorityStatusOrderCache: any = { scope: null, mode: null, state: null, observedRaw: null };
let priorityStatusStorageProjectionOnly: any = false;
let priorityDemotionState: any = { scope: null, entries: new Map<any, any>(), popupRecheckTimer: null };

function clearPriorityDemotionState(nextScope: any = null): any {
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

function focusedRecentPriorityThreadId(): any {
  const workspace: any =
    typeof document?.querySelector === "function"
      ? document.querySelector(".workspace")
      : typeof document?.body?.querySelector === "function"
        ? document.body.querySelector(".workspace")
        : null;
  if (workspace?.hidden === true) return null;
  const mainState: any = readMainSessionState();
  if (mainState?.creating === true) return null;
  // 手机/整页进入当前主会话的侧边会话或子智能体时，仍视为正在处理所属主会话，避免误触发主会话切离下沉。
  const related: any = typeof relatedSessionView !== "undefined" ? relatedSessionView : null;
  const relatedOwner: any = related?.parentThreadId || related?.openedFromThreadId;
  if (typeof relatedOwner === "string" && relatedOwner) return relatedOwner;
  return typeof mainState?.selectedId === "string" && mainState.selectedId ? mainState.selectedId : null;
}

function isPriorityDemotionBlocked(): any {
  const root: any = $("#sidebar-content");
  if (!root) return false;
  if (root._sidebarPressGuard?.active === true) return true;
  if (root._priorityHoverGuard?.hovering === true) return true;
  const activePopup: any = activePopupGetter();
  if (typeof activePopup !== "undefined" && activePopup && root.contains?.(activePopup.trigger)) return true;
  return false;
}

function hasExpiredPriorityDemotion(now: any = Date.now()): any {
  for (const entry of priorityDemotionState.entries.values()) {
    if (entry.mode === "grace" && Number.isFinite(entry.dueAt) && now >= entry.dueAt) return true;
  }
  return false;
}

function schedulePriorityDemotionPopupRecheck(): any {
  if (priorityDemotionState.popupRecheckTimer != null || typeof setTimeout !== "function") return;
  priorityDemotionState.popupRecheckTimer = setTimeout(() => {
    priorityDemotionState.popupRecheckTimer = null;
    triggerPriorityDemotionCheck();
  }, PRIORITY_DEMOTION_POPUP_RECHECK_MS);
}

function triggerPriorityDemotionCheck(): any {
  if (sidebarFilters.prioritySort !== "status" || !getSidebar()) return;
  const root: any = $("#sidebar-content");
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

function schedulePriorityDemotionTimer(entry?: any, now?: any): any {
  if (typeof setTimeout !== "function") return;
  if (entry.timer != null) clearTimeout(entry.timer);
  const delay: any = Math.max(0, (entry.dueAt ?? now) - now);
  entry.timer = setTimeout(() => {
    entry.timer = null;
    triggerPriorityDemotionCheck();
  }, delay);
}

// 用户要求：对齐线上效果，协议规则以旧模块为准；抽取状态优先下沉过渡纯状态机供 resolveEffectivePriorityPending 与 sidebarStore 共享唯一真源。
export function stepPriorityDemotionState({
  previousPending,
  baseIds,
  pendingById,
  existingEntries,
  nowMs,
  focusedId,
  blocked,
  popupOnlyBlock = false,
  hasUnsentDraft,
}: any = {}): any {
  const baseSet = new Set<any>(baseIds || []);
  const nextEntries = new Map<any, any>();
  const removedIds = new Set<any>();
  const scheduledDueAt = new Map<any, any>();
  const effectivePending = new Map<any, any>();
  const demotedIds = new Set<any>();
  const protectedIds = new Set<any>();
  let needsPopupRecheck = false;

  const getPrevPending = (id: any) =>
    previousPending instanceof Map ? previousPending.get(id) === true : Boolean(previousPending && previousPending[id] === true);
  const getExisting = (id: any) => (existingEntries instanceof Map ? existingEntries.get(id) || null : existingEntries?.[id] || null);

  if (existingEntries instanceof Map) {
    for (const id of existingEntries.keys()) {
      if (!baseSet.has(id)) removedIds.add(id);
    }
  } else if (existingEntries && typeof existingEntries === "object") {
    for (const id of Object.keys(existingEntries)) {
      if (!baseSet.has(id)) removedIds.add(id);
    }
  }

  for (const id of baseIds || []) {
    if (!pendingById.has(id)) continue;
    const rawPending = pendingById.get(id) === true;
    const wasPending = getPrevPending(id);
    const existing: any = getExisting(id);
    if (rawPending) {
      if (existing) removedIds.add(id);
      effectivePending.set(id, true);
      continue;
    }
    if (!wasPending) {
      if (existing) removedIds.add(id);
      effectivePending.set(id, false);
      continue;
    }
    // 以下为 wasPending === true && rawPending === false 的状态消除过渡期：
    if (focusedId === id) {
      if (existing) removedIds.add(id);
      nextEntries.set(id, { mode: "focus-hold", dueAt: null });
      effectivePending.set(id, true);
      protectedIds.add(id);
      continue;
    }
    if (!existing) {
      const dueAt = nowMs + PRIORITY_DEMOTION_IDLE_GRACE_MS;
      nextEntries.set(id, { mode: "grace", dueAt });
      scheduledDueAt.set(id, dueAt);
      effectivePending.set(id, true);
      protectedIds.add(id);
      continue;
    }
    if (existing.mode === "focus-hold") {
      const hasDraft: any = typeof hasUnsentDraft === "function" ? Boolean(hasUnsentDraft(id)) : false;
      const delay: any = hasDraft ? PRIORITY_DEMOTION_DRAFT_LEAVE_DELAY_MS : PRIORITY_DEMOTION_LEAVE_DELAY_MS;
      const dueAt = nowMs + delay;
      nextEntries.set(id, { mode: "grace", dueAt });
      scheduledDueAt.set(id, dueAt);
      effectivePending.set(id, true);
      protectedIds.add(id);
      continue;
    }
    if (existing.dueAt !== null && Number.isFinite(existing.dueAt) && nowMs < existing.dueAt) {
      nextEntries.set(id, { mode: existing.mode, dueAt: existing.dueAt });
      scheduledDueAt.set(id, existing.dueAt);
      effectivePending.set(id, true);
      protectedIds.add(id);
      continue;
    }
    if (blocked) {
      if (popupOnlyBlock) needsPopupRecheck = true;
      nextEntries.set(id, { mode: existing.mode, dueAt: existing.dueAt ?? null });
      effectivePending.set(id, true);
      protectedIds.add(id);
      continue;
    }
    removedIds.add(id);
    effectivePending.set(id, false);
    demotedIds.add(id);
  }

  return {
    effectivePending,
    demotedIds,
    protectedIds,
    nextEntries,
    removedIds,
    scheduledDueAt,
    needsPopupRecheck,
  };
}

function resolveEffectivePriorityPending(scope?: any, previous?: any, baseIds?: any, pendingById?: any): any {
  if (priorityDemotionState.scope !== scope) {
    clearPriorityDemotionState(scope);
  }
  // 首次切入“状态优先”尚无上一帧演进态时，按当前真实状态一次性分层，不人为把已读旧会话滞留在待处理层。
  if (!previous || !Array.isArray(previous.order) || !previous.order.length) {
    clearPriorityDemotionState(scope);
    return { effectivePending: pendingById, demotedIds: new Set<any>() };
  }
  const now: any = Date.now();
  const focusedId: any = focusedRecentPriorityThreadId();
  const blocked: any = isPriorityDemotionBlocked();
  const root: any = $("#sidebar-content");
  const popupOnlyBlock: any = root?._sidebarPressGuard?.active !== true && root?._priorityHoverGuard?.hovering !== true;
  const stepped: any = stepPriorityDemotionState({
    previousPending: previous.pending,
    baseIds,
    pendingById,
    existingEntries: priorityDemotionState.entries,
    nowMs: now,
    focusedId,
    blocked,
    popupOnlyBlock,
    hasUnsentDraft: threadHasUnsentDraft,
  });
  for (const id of stepped.removedIds) {
    const existing: any = priorityDemotionState.entries.get(id);
    if (existing?.timer != null) clearTimeout(existing.timer);
    priorityDemotionState.entries.delete(id);
  }
  for (const [id, nextEntry] of stepped.nextEntries) {
    const prev: any = priorityDemotionState.entries.get(id);
    const entry: any = { mode: nextEntry.mode, dueAt: nextEntry.dueAt, timer: prev?.timer ?? null };
    priorityDemotionState.entries.set(id, entry);
    if (stepped.scheduledDueAt.has(id) && (prev?.mode !== entry.mode || prev?.dueAt !== entry.dueAt || entry.timer == null)) {
      schedulePriorityDemotionTimer(entry, now);
    }
  }
  if (stepped.needsPopupRecheck) {
    schedulePriorityDemotionPopupRecheck();
  } else if (!hasExpiredPriorityDemotion(now) && priorityDemotionState.popupRecheckTimer != null) {
    clearTimeout(priorityDemotionState.popupRecheckTimer);
    priorityDemotionState.popupRecheckTimer = null;
  }
  return { effectivePending: stepped.effectivePending, demotedIds: stepped.demotedIds };
}

export function recentPriorityOrderStorageKey(scope?: any): any {
  return typeof scope === "string" && scope && scope.length <= 1024 ? `${PRIORITY_STATUS_SORT_STORAGE_PREFIX}${encodeURIComponent(scope)}` : null;
}

// 严格隐私模式或受限 WebView 访问 globalThis.localStorage getter 本身即可能抛 SecurityError，
// 必须在函数体 try/catch 内惰性获取，禁止放到参数默认值表达式中绕过捕获。
function resolvePriorityOrderStorage(storage?: any): any {
  if (storage !== undefined) return storage;
  try {
    return globalThis.localStorage;
  } catch {
    return null;
  }
}

export function parsePersistedPriorityStatusOrder(raw?: any): any {
  if (!raw || typeof raw !== "string") return null;
  try {
    const record: any = JSON.parse(raw);
    if (record?.version !== 1 || !Array.isArray(record.order) || !Array.isArray(record.pending)) return null;
    const order: any = [];
    const seen = new Set<any>();
    for (const id of record.order) {
      if (typeof id !== "string" || !id || seen.has(id)) continue;
      seen.add(id);
      order.push(id);
      if (order.length >= PRIORITY_STATUS_SORT_MAX_IDS) break;
    }
    const pendingSet = new Set<any>(record.pending.filter((id: any) => typeof id === "string" && seen.has(id)));
    const pending = new Map<any, any>(order.map((id: any) => [id, pendingSet.has(id)]));
    return { order, pending, observedRaw: raw };
  } catch {
    return null;
  }
}

function readRawPersistedPriorityStatusOrder(scope?: any, storage: any = undefined): any {
  const target: any = resolvePriorityOrderStorage(storage);
  const key: any = recentPriorityOrderStorageKey(scope);
  if (!key || typeof target?.getItem !== "function") return { available: false, raw: null };
  try {
    return { available: true, raw: target.getItem(key) };
  } catch {
    return { available: false, raw: null };
  }
}

function writePersistedPriorityStatusOrder(scope?: any, state?: any, observedRaw: any = null, storage: any = undefined): any {
  const target: any = resolvePriorityOrderStorage(storage);
  const key: any = recentPriorityOrderStorageKey(scope);
  if (!key || typeof target?.setItem !== "function") return { serialized: "", persisted: false };
  const order: any = state.order.slice(0, PRIORITY_STATUS_SORT_MAX_IDS);
  const pending: any = order.filter((id: any) => state.pending.get(id) === true);
  const serialized: any = JSON.stringify({ version: 1, order, pending });
  if (serialized === observedRaw) return { serialized, persisted: true };
  try {
    target.setItem(key, serialized);
    return { serialized, persisted: true };
  } catch {
    return { serialized, persisted: false };
  }
}

function clearPersistedPriorityStatusOrder(scope?: any, storage: any = undefined): any {
  const target: any = resolvePriorityOrderStorage(storage);
  const key: any = recentPriorityOrderStorageKey(scope);
  if (!key || typeof target?.removeItem !== "function") return;
  try {
    target.removeItem(key);
  } catch {}
}

// 侧栏协议镜像引用守卫（OPT-052 / 阶段 3.9-6）：初始化非空时同步镜像一次，后续仅当 sidebar 引用真实变化才执行浅克隆并写回协议层，
// 避免切会话、连接态等无关 sessionStore 变更触发全量侧栏列表克隆；置空为 null 时释放旧引用且不覆写协议镜像。
export function attachSidebarProtocolMirror<TSidebar>(
  sessionStore: {
    readonly getState: () => { readonly sidebar: TSidebar | null };
    readonly subscribe: (listener: (state: { readonly sidebar: TSidebar | null }) => void) => () => void;
  },
  setMirror: (mirrored: Record<string, unknown>) => void,
  mirrorFn: (sidebar: TSidebar) => Record<string, unknown>,
): () => void {
  let lastMirroredSidebar = sessionStore.getState().sidebar;
  if (lastMirroredSidebar) setMirror(mirrorFn(lastMirroredSidebar));
  return sessionStore.subscribe(state => {
    if (!state.sidebar) {
      lastMirroredSidebar = null;
      return;
    }
    if (state.sidebar !== lastMirroredSidebar) {
      lastMirroredSidebar = state.sidebar;
      setMirror(mirrorFn(state.sidebar));
    }
  });
}

// 浏览器多标签页/多窗口共享同一授权 scope 时，监听其他页对状态优先序的写入或清空：
// 严格只做只读投影重绘，绝不在 storage 回调中回写或删写 localStorage。（LP-0017 / LP-0224，OPT-052 单一监听入口）
export function installSidebarPrioritySortSync(options: { readonly sidebarStore?: any; readonly win?: any; readonly doc?: any } = {}): () => void {
  const targetWin: any = options.win !== undefined ? options.win : typeof window !== "undefined" ? window : null;
  if (!targetWin || typeof targetWin.addEventListener !== "function") return () => {};
  const onStorage = (event: any) => {
    const storeState = options.sidebarStore?.getState?.();
    const scope: any = storeState?.scope || privateInputScope(session) || null;
    const key: any = recentPriorityOrderStorageKey(scope);
    const eventKey = event?.key ?? null;
    if (!key || (eventKey !== null && eventKey !== key)) return;
    const doc: any = options.doc !== undefined ? options.doc : typeof document !== "undefined" ? document : null;
    const docRoot = doc?.documentElement;
    const pageHiddenAttr = typeof docRoot?.getAttribute === "function" ? docRoot.getAttribute("data-page-hidden") : docRoot?.dataset?.pageHidden;
    const documentHidden = doc?.hidden === true || pageHiddenAttr === "true";
    const isClearEvent = typeof event?.newValue !== "string";
    let storeAction: string | undefined;
    if (typeof storeState?.handlePriorityOrderStorageEvent === "function") {
      storeAction = storeState.handlePriorityOrderStorageEvent(event, { documentHidden });
    } else if (isClearEvent) {
      storeState?.resetPriorityStatusOrder?.(false);
    }
    if (storeAction === "deferred") return;
    priorityStatusOrderCache = { scope: null, mode: null, state: null, observedRaw: null };
    if (isClearEvent) clearPriorityDemotionState(null);
    // sidebarStore 已完成只读投影或清空并递增 revision（或明确忽略同 scope 事件）时直接收口，
    // 禁止再调 renderSidebar() 触发 useWorkspaceRuntime.ts:3097 的二次 sidebarStore.setState。（OPT-052 / Neon #1）
    if (storeAction === "projected" || storeAction === "cleared" || (storeAction === "ignored" && Boolean(storeState?.scope))) {
      return;
    }
    const isStatusSort = sidebarFilters.prioritySort === "status" || storeState?.prioritySort === "status";
    if (documentHidden || !isStatusSort || isClearEvent || !$("#sidebar-content")) return;
    priorityStatusStorageProjectionOnly = true;
    try {
      renderSidebar();
    } finally {
      priorityStatusStorageProjectionOnly = false;
    }
  };
  targetWin.addEventListener("storage", onStorage);
  return () => targetWin.removeEventListener("storage", onStorage);
}

// 用户要求优先事项“状态优先”按会话状态优先排序，未读会话与正在处理排队消息的会话同样属于待处理状态会话；
// 等待审批/回复、执行中、执行异常、未读以及存在未暂停待自动派发队列（含侧边聚合）为待处理层，
// 已读空闲（含仅后台任务、仅待定时发送）为已消除层，外部占用（externalWriter）穿透看底层真实状态。
export function isRecentPriorityPendingState(item?: any): any {
  if (item?.hasActiveQueue === true || item?.sideThreadAttention?.activeQueue === true) return true;
  return !["idle", "scheduled", "background"].includes(sidebarAttentionState({ ...item, externalWriter: false }));
}

// 用户要求“状态优先”排序规则：
// 1. 待处理状态会话始终排在状态已消除（已读空闲）会话之前；
// 2. 新会话首次加入优先事项且待处理，以及已消除会话重新激活为待处理时，排入待处理层最前面；
// 3. 同在待处理层的会话之间发生状态互转（如第 3 个未读变为执行中、等待审批或执行异常）时严格保留原位，不互相挤压；
// 4. 只有前置会话正式状态消除沉入已消除层顶部（或被移出/删除）后，后方待处理会话才顺次前移；
// 5. 首次加入但当前已消除的会话（如分支出的空闲会话）排入已消除层最前面，仍位于全部待处理会话之后。
export function reconcileRecentPriorityStatusState(previous?: any, baseIds?: any, pendingById?: any): any {
  const uniqueBaseIds: any = [];
  const baseSet = new Set<any>();
  for (const id of baseIds || []) {
    if (typeof id !== "string" || !id || baseSet.has(id)) continue;
    // 尚未加载进目录且历史从未追踪过的 ID 暂不纳入追踪，避免把未加载分页或禁用实例的未读会话伪造为已消除落盘。
    if (!pendingById.has(id) && !previous?.pending?.has(id)) continue;
    baseSet.add(id);
    uniqueBaseIds.push(id);
  }
  const nextPending = new Map<any, any>();
  for (const id of uniqueBaseIds) {
    nextPending.set(id, pendingById.has(id) ? pendingById.get(id) === true : previous?.pending?.get(id) === true);
  }
  if (!previous || !Array.isArray(previous.order) || !previous.order.length) {
    const pending: any = uniqueBaseIds.filter((id: any) => nextPending.get(id));
    const cleared: any = uniqueBaseIds.filter((id: any) => !nextPending.get(id));
    return { order: [...pending, ...cleared], pending: nextPending };
  }
  const prevKnown = new Set<any>();
  const stayPending: any = [];
  const reactivated: any = [];
  const justCleared: any = [];
  const stayCleared: any = [];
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
  const addedPending: any = [];
  const addedCleared: any = [];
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

function resetPriorityStatusOrderForDefault(scope?: any, authoritative?: any): any {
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

// 用户要求：对齐线上效果，协议规则以旧模块为准；抽取按已知状态优先序只读投影纯函数供 projectRecentPriorityReadOnly 与 sidebarStore 共享唯一真源。
export function projectPriorityIdsByKnownOrder(knownOrder?: any, baseIds?: any): any {
  const uniqueBaseIds: any = [];
  const baseSet = new Set<any>();
  for (const id of baseIds || []) {
    if (typeof id !== "string" || !id || baseSet.has(id)) continue;
    baseSet.add(id);
    uniqueBaseIds.push(id);
  }
  if (!knownOrder?.length) return uniqueBaseIds;
  const placed = new Set<any>();
  const projected: any = [];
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

// 冷启动展示缓存（sidebarSnapshot）已剥离全部实时状态字段：纯只读投影已保存的状态优先序，
// 绝不覆写内存状态机或 localStorage，防止首读返回前被单条 SSE/请求挤压前置未消除会话。
function projectRecentPriorityReadOnly(scope?: any, baseIds?: any): any {
  const { available, raw } = readRawPersistedPriorityStatusOrder(scope);
  let knownOrder: any = null;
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
  return projectPriorityIdsByKnownOrder(knownOrder, baseIds);
}

export function orderRecentPriorityByStatus(scope?: any, baseIds?: any, pendingById?: any): any {
  const { available, raw } = readRawPersistedPriorityStatusOrder(scope);
  let previous: any = null;
  if (
    priorityStatusOrderCache.scope === scope &&
    priorityStatusOrderCache.mode === "status" &&
    priorityStatusOrderCache.state &&
    (!available || raw === priorityStatusOrderCache.observedRaw)
  ) {
    previous = priorityStatusOrderCache.state;
  } else if (available) {
    const persisted: any = parsePersistedPriorityStatusOrder(raw);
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
  const next: any = reconcileRecentPriorityStatusState(previous, baseIds, effectivePending);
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

export function createPriorityHoverDeactivateHandler(root?: any, hoverGuard?: any, setHovering?: any): any {
  return () => {
    if (!root.isConnected) {
      hoverGuard.dispose();
      return;
    }
    setHovering(false);
  };
}

export function loadNextSidebarPage(deps: any = null): any {
  const loadPage: any = typeof deps?.loadPage === "function" ? deps.loadPage : loadSidebar;
  const readSidebar: any = typeof deps?.readSidebar === "function" ? deps.readSidebar : getSidebar;
  const notifyError: any = typeof deps?.notifyError === "function" ? deps.notifyError : notice;
  void loadPage(readSidebar().nextCursor).catch((error: any) => notifyError(error.message, true));
}

export function createPrioritySortSwitchAction(targetSort?: any, currentSort?: any, allowPendingSortSwitch?: any, changePrioritySort?: any): any {
  return () => {
    const allowPending: any = typeof allowPendingSortSwitch === "function" ? allowPendingSortSwitch() : allowPendingSortSwitch === true;
    if (currentSort !== targetSort || allowPending) changePrioritySort?.(targetSort);
  };
}

export function recentPriorityMenuOptions(
  showPinned?: any,
  togglePinnedSection?: any,
  prioritySort: any = "status",
  changePrioritySort: any = null,
  { disabled = false, disabledReason = "", allowPendingSortSwitch = false }: any = {},
): any {
  const currentSort: any = prioritySort === "default" ? "default" : "status";
  const accessible = (label: any) => (disabled && disabledReason ? `${label}：${disabledReason}` : label);
  // 用户要求“优先事项”更多功能菜单采用方案 B（紧凑单行，176px 起自适应）：
  // 1) 上方“分组显示”保留独立开关“置顶”（表示显示置顶分组，不修改会话真实置顶状态）；
  // 2) 分隔线下方“排序规则”把“状态优先”（默认）排在首位、“加入顺序”排在第二位，互斥单选，同一时间仅可选中一项；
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
      value: "prioritySort:status",
      separatorBefore: true,
      groupLabel: "排序规则",
      label: "状态优先",
      accessibleLabel: accessible("状态优先"),
      icon: "sortStatus",
      role: "menuitemradio",
      selected: currentSort === "status",
      keepOpen: true,
      disabled,
      action: createPrioritySortSwitchAction("status", currentSort, allowPendingSortSwitch, changePrioritySort),
    },
    {
      value: "prioritySort:default",
      label: "加入顺序",
      accessibleLabel: accessible("加入顺序"),
      icon: "sortOrder",
      role: "menuitemradio",
      selected: currentSort === "default",
      keepOpen: true,
      disabled,
      action: createPrioritySortSwitchAction("default", currentSort, allowPendingSortSwitch, changePrioritySort),
    },
  ];
}
