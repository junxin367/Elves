// 侧栏会话操作：行菜单与长按、侧栏视图偏好、重命名、工作区文件菜单与独立窗口；删除会话在 thread-deletion.js，删除记录在 deletion-state.js。

import { desktopWindowBridge, isAndroidContainer } from "../../platform.js";
import { normalizeWorkspacePreview, openWorkspacePreviewWindow } from "../../workspace-preview.js";
import { createButton } from "../../ui/button.js";
import { copyText } from "../../ui/clipboard.js";
import { createModalDialog } from "../../ui/dialog.js";
import { $, button, element } from "../../ui/dom.js";
import { icon } from "../../ui/icons.js";
import { createTextInput } from "../../ui/input.js";
import { notice } from "../../ui/notice.js";
import { closePopup, openPopup, togglePopup } from "../../ui/popup.js";
import { closeComposerMenus, loadSidebar, mutate, reloadThread, renderSidebar, saveSharedSettings } from "../../core/actions.js";
import { getMainConversationPane, readMainSessionState } from "../../core/pane-registry.js";
import { getConnected, session, getSidebar } from "../../core/state.js";
import {
  buildFileContextMenuOptions,
  openLocalFileInBrowser,
  openPopupWithFileCapabilities,
  prefetchFileMenuCapabilities,
  resolveFileCopyPaths,
} from "../local-files.js";
import { recoveryGeneration } from "../composer/drafts.js";
import { anyBackendConnected, backendConnected, normalizeRelatedView, privateInputScope, validRelatedThreadId } from "../session/capabilities.js";
import { fileOpenInMenu } from "../session/open-in.js";
import { resolveTargetWritablePane } from "../quotes/selection.js";
import { relatedThreadViews } from "../session/related-state.js";
import { threadDeleted, threadDeletionLocked } from "./deletion-state.js";
import {
  beginSidebarReadSuppression,
  cancelSidebarReadSuppression,
  clearManualUnreadHold,
  holdManualUnread,
  invalidatePendingSidebarReads,
  markSidebarPriorityDeferredReadRefresh,
  markSidebarThreadReadLocally,
  markSidebarThreadUnreadLocally,
} from "./list-state.js";
import { sharedSettingsState, subscribeSharedSettings } from "../settings/shared-state.js";

const threadUnreadPending = new Set();
export function isThreadUnreadPending(id) {
  return typeof id === "string" && threadUnreadPending.has(id);
}

// 用户要求（OPT-017）：左侧主会话列表右键/三点/长按/键盘对称切换“标记为未读 / 标记为已读”；
// 当前正在查看的会话标未读后留在当前页并按 scope+threadId 保护未读蓝点不被被动自动已读反冲，
// 标未读沿用现有规则自动进入共享优先事项并同步任务栏角标，失败时恢复原保护态并提示原因。
export async function toggleSidebarThreadUnread(item, { markUnread = true } = {}) {
  const id = typeof item?.id === "string" ? item.id : "";
  if (!id || !session || session.readOnly || !backendConnected(item)) return;
  if (threadUnreadPending.has(id) || threadDeletionLocked(id) || threadDeleted(id)) return;
  const scope = privateInputScope(session);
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
    } catch (error) {
      if (selectedAtStart && currentScope() === scope) clearManualUnreadHold(id, scope);
      notice(error.message || "标记为未读失败，请重试。", true);
    } finally {
      threadUnreadPending.delete(id);
      if (currentScope() === scope) renderSidebar();
    }
    return;
  }
  const suppressionToken = beginSidebarReadSuppression(id, {
    isCurrentScope: () => currentScope() === scope,
    onDeferredReload: () => {
      void loadSidebar(null, { fresh: true, resourcePriority: "background" }).catch(() => {});
    },
  });
  try {
    await mutate("markRead", { threadId: id });
    if (currentScope() !== scope) return;
    // 仅在 markRead 成功后解除手动未读保护，避免请求失败或离线时提前拆除防反冲保护。
    clearManualUnreadHold(id, scope);
    getMainConversationPane()?.markThreadReadLocally?.({ threadId: id });
    const sidebarChanged = markSidebarThreadReadLocally(id);
    invalidatePendingSidebarReads();
    if (sidebarChanged) markSidebarPriorityDeferredReadRefresh(id, suppressionToken);
    renderSidebar();
  } catch (error) {
    cancelSidebarReadSuppression(id, suppressionToken);
    notice(error.message || "标记为已读失败，请重试。", true);
  } finally {
    threadUnreadPending.delete(id);
    if (currentScope() === scope) renderSidebar();
  }
}

export let sidebarBusy = false;
export function setSidebarBusy(value) {
  return (sidebarBusy = value);
}
export let sidebarFilters = { mode: null, chats: null, projects: null, pinned: null, showPinned: false, prioritySort: "default" };
export let sidebarPreferenceScope = null;
export function setSidebarPreferenceScope(value) {
  return (sidebarPreferenceScope = value);
}
// 侧栏偏好与其他非外观设置共用服务快照，不再按设备或浏览器存储。
export function installSidebarPreferenceSync() {
  subscribeSharedSettings(() => {
    sidebarPreferenceScope = null;
    restoreSidebarPreferences();
    if ($("#sidebar-content")) renderSidebar();
  });
}
export function setLazyRowMenuOptions(node, builder) {
  // 侧栏每次重绘都会遍历全部可见会话；将 menuOptions 改为按需懒构造（读取或打开菜单时才生成并缓存至下次重绘），
  // 对外保持 menu.menuOptions 为数组以完全兼容所有既有读取方与测试，同时消除非右键场景的闭包与字符串构建开销。
  node._menuOptionsBuilder = typeof builder === "function" ? builder : null;
  node._menuOptionsCache = typeof builder === "function" ? null : builder;
  if (!node._lazyMenuOptionsInstalled) {
    node._lazyMenuOptionsInstalled = true;
    Object.defineProperty(node, "menuOptions", {
      configurable: true,
      enumerable: true,
      get() {
        if (this._menuOptionsCache === null && typeof this._menuOptionsBuilder === "function") {
          this._menuOptionsCache = this._menuOptionsBuilder();
        }
        return this._menuOptionsCache;
      },
      set(value) {
        this._menuOptionsBuilder = typeof value === "function" ? value : null;
        this._menuOptionsCache = typeof value === "function" ? null : value;
      },
    });
  }
}

export function rowMenu(id, label, options) {
  const node = button("", label, () => togglePopup(node), "row-menu-button");
  node.id = id;
  node.append(icon("more"));
  setLazyRowMenuOptions(node, options);
  node.setAttribute("aria-haspopup", "menu");
  node.setAttribute("aria-expanded", "false");
  node.disabled = sidebarBusy || !getConnected();
  node.onkeydown = event => {
    if (["ArrowDown", "ArrowUp"].includes(event.key)) {
      event.preventDefault();
      openPopup(node, { edge: event.key === "ArrowUp" ? "last" : "first" });
    }
  };
  return node;
}
function prefetchRowSubmenus(menu) {
  if (!menu || menu.disabled || !menu.isConnected) return;
  const options = menu.menuOptions;
  if (!Array.isArray(options)) return;
  for (const option of options) {
    if (!option?.disabled && typeof option.prefetchSubmenu === "function") {
      void option.prefetchSubmenu();
    }
  }
}
let sidebarLongPress = null;
export function bindSidebarRowMenu(container, menu) {
  // 刷新侧栏后仍由原手势消费释放事件，不把它误当成一次新的点击。
  if (sidebarLongPress?.rowId === menu.id) Object.assign(sidebarLongPress, { container, menu });
  container.addEventListener("pointerdown", event => {
    // 鼠标右键按下（button===2）时提前预热「打开方式」等异步子菜单，利用按下到松开弹出及移入子菜单的窗口消除加载等待。
    if (event.button === 2) {
      prefetchRowSubmenus(menu);
      return;
    }
    if (!event.isPrimary || event.button !== 0 || !["touch", "pen"].includes(event.pointerType) || event.target.closest(".row-menu-button") || menu.disabled)
      return;
    if (sidebarLongPress && !sidebarLongPress.ended && sidebarLongPress.pointerId !== event.pointerId) return;
    sidebarLongPress?.dispose();
    prefetchRowSubmenus(menu);
    const controller = new AbortController(),
      startX = event.clientX,
      startY = event.clientY;
    const press = {
      container,
      menu,
      rowId: menu.id,
      pointerId: event.pointerId,
      opened: false,
      cancelled: false,
      ended: false,
      timer: null,
    };
    press.dispose = () => {
      clearTimeout(press.timer);
      controller.abort();
      if (sidebarLongPress === press) sidebarLongPress = null;
    };
    const invalidate = () => {
      press.cancelled = true;
      clearTimeout(press.timer);
    };
    press.open = position => {
      clearTimeout(press.timer);
      if (press.opened || press.cancelled || press.menu.disabled || !press.menu.isConnected) return;
      press.opened = true;
      openPopup(press.menu, { position, restoreFocus: false });
    };
    sidebarLongPress = press;
    const finish = pointerEvent => {
      if (pointerEvent.pointerId !== press.pointerId) return;
      clearTimeout(press.timer);
      press.ended = true;
      // 浏览器可能先用 pointercancel 接管长按，再派发 contextmenu。
      // 取消本地定时器，但仍由 contextmenu 自身决定是否打开；滑动和多指保持取消。
      if (press.opened) {
        pointerEvent.preventDefault();
        pointerEvent.stopPropagation();
      }
    };
    window.addEventListener(
      "pointerdown",
      pointerEvent => {
        if (!press.ended && pointerEvent.pointerId !== press.pointerId && ["touch", "pen"].includes(pointerEvent.pointerType)) invalidate();
        else press.dispose();
      },
      { capture: true, signal: controller.signal },
    );
    window.addEventListener(
      "pointermove",
      pointerEvent => {
        if (pointerEvent.pointerId === press.pointerId && Math.hypot(pointerEvent.clientX - startX, pointerEvent.clientY - startY) > 10) invalidate();
      },
      { capture: true, signal: controller.signal },
    );
    window.addEventListener("pointerup", finish, { capture: true, signal: controller.signal });
    window.addEventListener("pointercancel", finish, { capture: true, signal: controller.signal });
    const isRowEvent = pointerEvent =>
      press.container.contains(pointerEvent.target) ||
      pointerEvent.target.closest(".thread-row,.project-header")?.querySelector(".row-menu-button")?.id === press.rowId;
    window.addEventListener(
      "mousedown",
      pointerEvent => {
        if (press.opened && isRowEvent(pointerEvent)) pointerEvent.preventDefault();
      },
      { capture: true, signal: controller.signal },
    );
    window.addEventListener(
      "click",
      pointerEvent => {
        if (!press.opened || !isRowEvent(pointerEvent)) return;
        pointerEvent.preventDefault();
        pointerEvent.stopImmediatePropagation();
      },
      { capture: true, signal: controller.signal },
    );
    window.addEventListener("keydown", press.dispose, { capture: true, signal: controller.signal });
    window.addEventListener("blur", press.dispose, { signal: controller.signal });
    window.addEventListener(
      "scroll",
      () => {
        if (!press.opened) invalidate();
      },
      { capture: true, signal: controller.signal },
    );
    press.timer = setTimeout(() => press.open({ x: startX, y: startY }), 550);
  });
  container.oncontextmenu = event => {
    event.preventDefault();
    event.stopPropagation?.();
    const hasPoint =
      Number.isFinite(event.clientX) && Number.isFinite(event.clientY) && event.clientX >= 0 && event.clientY >= 0 && (event.clientX > 0 || event.clientY > 0);
    const touchOrPen = (event.pointerType === "touch" || event.pointerType === "pen") && hasPoint;
    const keyboardTrigger = !touchOrPen && (event.button === -1 || event.pointerType === "" || event.pointerId === -1 || !hasPoint);
    const position = keyboardTrigger ? null : { x: event.clientX, y: event.clientY };
    if (sidebarLongPress?.rowId === menu.id) sidebarLongPress.open(position);
    // 用户反馈（UI-003）：鼠标右键按指针坐标展开会话/项目菜单时，用户并未点击右侧仅悬停显示的“…”按钮；
    // 关闭菜单（含按 Esc）时不得回焦“…”导致其凭空滞留并挂出焦点框；键盘 ContextMenu / Shift+F10 仍保留回焦。
    else openPopup(menu, { position, ...(position ? { restoreFocus: false } : {}) });
  };
  container.addEventListener("keydown", event => {
    if (event.key !== "ContextMenu" && !(event.shiftKey && event.key === "F10")) return;
    event.preventDefault();
    sidebarLongPress?.dispose();
    openPopup(menu);
  });
}
export function filterSideThreadSidebar(value) {
  if (!value) return false;
  const sideIds = new Set(value.sideThreadIds || []);
  for (const [id, view] of relatedThreadViews) if (normalizeRelatedView(view, id)?.kind === "side") sideIds.add(id);
  value.sideThreadIds = [...sideIds];
  let removed = false;
  const keep = item => {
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
export function restoreSidebarPreferences() {
  const scope = privateInputScope(session);
  if (scope === sidebarPreferenceScope) return;
  sidebarPreferenceScope = scope;
  sidebarFilters = { mode: null, chats: null, projects: null, pinned: null, showPinned: false, prioritySort: "default" };
  if (!scope) return;
  if (sharedSettingsState.scope === scope && sharedSettingsState.ready) {
    Object.assign(sidebarFilters, sharedSettingsState.settings.sidebar);
    sidebarFilters.prioritySort = sidebarFilters.prioritySort === "status" ? "status" : "default";
  }
}
const pendingSidebarTargets = {
  scope: null,
  epoch: "",
  prioritySort: null,
  showPinned: null,
  prioritySortToken: 0,
  showPinnedToken: 0,
};
function syncPendingSidebarTargets(scope) {
  const epoch = typeof sharedSettingsState?.epoch === "string" ? sharedSettingsState.epoch : "";
  if (pendingSidebarTargets.scope !== scope || pendingSidebarTargets.epoch !== epoch) {
    pendingSidebarTargets.scope = scope;
    pendingSidebarTargets.epoch = epoch;
    // token 永不归零，避免切 epoch 或授权 A -> B -> A 切回后旧周期迟到请求误清当前在途目标。
    pendingSidebarTargets.prioritySort = null;
    pendingSidebarTargets.showPinned = null;
  }
}
export function hasPendingRecentPrioritySort(scope = privateInputScope(session)) {
  if (!scope) return false;
  syncPendingSidebarTargets(scope);
  return pendingSidebarTargets.prioritySort !== null;
}
function saveSidebarPreferences(patch) {
  const scope = privateInputScope(session);
  if (!scope || !getSidebar()) return;
  restoreSidebarPreferences();
  return saveSharedSettings({ sidebar: patch }).catch(error => {
    if (scope === privateInputScope(session)) notice(error.message, true);
  });
}
function changeSidebarView(mode) {
  if (!["project", "list"].includes(mode)) return;
  return saveSidebarPreferences({ mode });
}
export function setRecentPinnedVisible(value) {
  if (typeof value !== "boolean") return;
  const scope = privateInputScope(session);
  if (!scope || !getSidebar()) return;
  restoreSidebarPreferences();
  syncPendingSidebarTargets(scope);
  const epoch = pendingSidebarTargets.epoch;
  const token = ++pendingSidebarTargets.showPinnedToken;
  pendingSidebarTargets.showPinned = value;
  const clearPending = () => {
    if (pendingSidebarTargets.scope === scope && pendingSidebarTargets.epoch === epoch && pendingSidebarTargets.showPinnedToken === token) {
      pendingSidebarTargets.showPinned = null;
    }
  };
  // 用户要求非外观设置跨端共享；只改分组显隐，不派发会话置顶操作。
  const request = saveSidebarPreferences({ showPinned: value });
  if (typeof request?.finally === "function") return request.finally(clearPending);
  clearPending();
  return request;
}
export function toggleRecentPinnedVisible() {
  const scope = privateInputScope(session);
  if (!scope || !getSidebar()) return;
  restoreSidebarPreferences();
  syncPendingSidebarTargets(scope);
  const effective = pendingSidebarTargets.showPinned ?? sidebarFilters.showPinned === true;
  return setRecentPinnedVisible(!effective);
}
export function setRecentPrioritySort(value) {
  if (!["default", "status"].includes(value)) return;
  const scope = privateInputScope(session);
  if (!scope || !getSidebar()) return;
  // 用户要求优先事项“更多功能”菜单中“加入顺序”与“状态优先”互斥且跨端共享；
  // 结合在途目标去重：连点同项不发重复写入，在途反向切回则保留用户最后一次操作并排入串行写队列。
  restoreSidebarPreferences();
  syncPendingSidebarTargets(scope);
  const effectiveCurrent = pendingSidebarTargets.prioritySort ?? (sidebarFilters.prioritySort === "status" ? "status" : "default");
  if (effectiveCurrent === value) return;
  const epoch = pendingSidebarTargets.epoch;
  const token = ++pendingSidebarTargets.prioritySortToken;
  pendingSidebarTargets.prioritySort = value;
  const clearPending = () => {
    if (pendingSidebarTargets.scope === scope && pendingSidebarTargets.epoch === epoch && pendingSidebarTargets.prioritySortToken === token) {
      pendingSidebarTargets.prioritySort = null;
    }
  };
  const request = saveSidebarPreferences({ prioritySort: value });
  if (typeof request?.finally === "function") return request.finally(clearPending);
  clearPending();
  return request;
}
export async function changeSidebar(payload) {
  if (payload.target === "grouping") return changeSidebarView(payload.grouping);
  const filterKey = ["chats", "projects", "pinned"].includes(payload.target) ? payload.target : null;
  if (filterKey) {
    if (["manual", "updated_at"].includes(payload.mode)) saveSidebarPreferences({ [filterKey]: payload.mode });
    return;
  }
  if (!payload.threadId && !payload.projectId) return;
  if (!session || sidebarBusy || (payload.threadId && (threadDeletionLocked(payload.threadId) || threadDeleted(payload.threadId)))) return;
  const deviceId = session.device.id;
  const focus = $("#sidebar-content").contains(document.activeElement) ? document.activeElement : null;
  const focusedThread = focus?.closest(".thread-row")?.dataset.threadId;
  if (session.readOnly || !anyBackendConnected()) return;
  sidebarBusy = true;
  renderSidebar();
  try {
    await mutate(payload.threadId ? "pinThread" : "pinProject", payload);
    await loadSidebar(null, { fresh: true });
  } catch (error) {
    notice(error.message, true);
  } finally {
    if (session?.device.id === deviceId) {
      sidebarBusy = false;
      renderSidebar();
      if (focus && document.activeElement === document.body) {
        const restored =
          document.getElementById(focus.id) ||
          [...$("#sidebar-content").querySelectorAll(".thread-row")]
            .find(item => item.dataset.threadId === focusedThread)
            ?.querySelector(focus.classList.contains("row-menu-button") ? ".row-menu-button" : ".thread-link");
        restored?.focus({ preventScroll: true });
      }
    }
  }
}
function resolveWorkspaceFileMenuMeta(preview, context) {
  const { root = "", repositoryRoot = "", status = "", size = null, open: openItem = null, ...previewTarget } = preview || {};
  const isDirectoryPreview = previewTarget?.kind === "directory";
  const normalizedTarget = normalizeWorkspacePreview({
    ...previewTarget,
    ...(isDirectoryPreview ? { kind: "file" } : {}),
    ...(context?.threadId ? { threadId: context.threadId } : context?.creating && context?.projectId ? { projectId: context.projectId } : {}),
  });
  const target = normalizedTarget ? (isDirectoryPreview ? { ...normalizedTarget, kind: "directory" } : normalizedTarget) : null;
  if (!target) return null;
  const resolveThreadItem = () => {
    if (!target.threadId) return null;
    if (typeof readMainSessionState().thread !== "undefined" && readMainSessionState().thread?.id === target.threadId) return readMainSessionState().thread;
    const list = getSidebar()
      ? [...(getSidebar().recent || []), ...(getSidebar().pinnedThreads || []), ...(getSidebar().projects || []).flatMap(project => project.threads || [])]
      : [];
    const found = list.find(item => item?.id === target.threadId);
    return found || { id: target.threadId, cwd: root || "" };
  };
  const resolveProjectItem = () => {
    if (!target.projectId) return null;
    const found = getSidebar() ? (getSidebar().projects || []).find(project => project?.id === target.projectId) : null;
    return found || (root ? { id: target.projectId, cwd: root } : null);
  };
  const ownerThread = resolveThreadItem();
  const ownerProject = resolveProjectItem();
  const baseDirs = [root, ownerThread?.cwd, ownerProject?.cwd].filter(Boolean);
  const { fullPath, relativePath } = resolveFileCopyPaths(target.path, {
    baseDirs,
    workspaceRelative: true,
    repository: target.kind === "change" ? target.repository || "" : "",
    repositoryRoot,
  });
  // 变更项在嵌套子仓库或会话位于 Git 子目录时，将拼好项目/仓库根的完整路径交给后端接口，避免相对 cwd 误定位。
  const servicePath = fullPath || relativePath || target.path;
  const probePath = target.kind === "change" ? target.path : servicePath;
  const probe =
    (target.threadId || target.projectId) && probePath
      ? {
          cacheKey: JSON.stringify([
            context?.cacheScope || "",
            context?.deviceId || "",
            target.threadId || "",
            target.projectId || "",
            target.kind,
            target.repository || "",
            target.section || "",
            status,
            Number.isFinite(size) ? size : null,
            probePath,
          ]),
          payload: {
            ...(target.threadId ? { threadId: target.threadId } : { projectId: target.projectId }),
            // 后端 /api/workspace/file-capabilities 仅接受 "file" | "change"，并在磁盘探测时自动返回真实 kind: "directory"。
            kind: target.kind === "change" ? "change" : "file",
            path: probePath,
            ...(target.kind === "change" ? { section: target.section, ...(target.repository ? { repository: target.repository } : {}) } : {}),
          },
        }
      : null;
  return {
    target,
    status,
    size,
    openItem,
    resolveThreadItem,
    resolveProjectItem,
    fullPath,
    relativePath,
    servicePath,
    probe,
  };
}

export function prefetchWorkspaceFileContextMenu(preview, context) {
  if (!session || !context || context.deviceId !== session.device.id || context.cacheScope !== privateInputScope(session)) return null;
  const meta = resolveWorkspaceFileMenuMeta(preview, context);
  if (!meta?.probe) return null;
  return prefetchFileMenuCapabilities(meta.probe);
}

export function openWorkspaceFileContextMenu(event, preview, context) {
  // 用户要求（UI-005）：文件、变更与会话正文共用同款右键菜单，按真实文件能力与场景隐藏不适用项（不置灰占位）；
  // 本机桌面端含“独立窗口打开”和本机应用项；远程 PC、手机、PWA 与 Android 移除独立窗口、Explorer 与打开方式。
  const meta = resolveWorkspaceFileMenuMeta(preview, context);
  const trigger = event?.currentTarget;
  if (!meta || !trigger?.isConnected) return;
  const { target, status, size, openItem, resolveThreadItem, resolveProjectItem, fullPath, relativePath, servicePath, probe } = meta;
  const owns = () => !!session && context.deviceId === session.device.id && context.cacheScope === privateInputScope(session);
  if (!owns()) return;
  event.preventDefault();
  event.stopPropagation();

  const isDirectory = target.kind === "directory";
  const showIndependentWindow = !isDirectory && independentWindowAvailable("openPreview");
  const opening = fileOpenInMenu(servicePath, {
    getItem: () => (owns() && target.threadId ? resolveThreadItem() : null),
    getProject: () => (owns() && !target.threadId && target.projectId ? resolveProjectItem() : null),
  });
  const canOpenBrowser = !isDirectory && (!isAndroidContainer() || !!target.threadId);

  // 按方案 B 统一右键菜单规范配置 112px（COMPACT_CONTEXT_MENU_MIN_WIDTH）紧凑自适应宽度，避免整行触发器拉宽菜单；
  // 菜单无障碍名通过 popupLabel 传递，不向 role="treeitem" 写入 aria-haspopup / aria-expanded 污染树节点语义。
  trigger.popupLabel = `${trigger.title || relativePath || target.path} 文件操作`;
  trigger.popupClassName = "workspace-file-context-popup local-file-reference-popup thread-row-popup";
  trigger.popupWidth = 112;
  trigger.popupAutoWidth = true;
  const buildOptions = capabilities =>
    buildFileContextMenuOptions({
      valid: owns(),
      path: target.path,
      kind: target.kind,
      status,
      size: Number.isFinite(size) ? size : null,
      capabilities,
      canOpenFile: !isDirectory && typeof openItem === "function",
      onOpenFile: () => {
        if (owns()) openItem?.();
      },
      showIndependentWindow,
      canOpenIndependentWindow: showIndependentWindow,
      onOpenIndependentWindow: () => {
        // 文件菜单保存原会话/项目身份；切换页面后不能借用当前会话，授权改变后不再打开旧内容。
        if (!independentWindowAvailable("openPreview") || !owns()) return;
        openWorkspacePreviewWindow(target, session, message => notice(message, true));
      },
      canOpenBrowser,
      onOpenBrowser: () => {
        if (!owns() || !canOpenBrowser) return;
        // Android 内置浏览器直接走 /api/workspace/view/<threadId>/<path>；文件树与变更列表的 relativePath 已相对工作区根，
        // 避免 WSL 下拼接 //wsl.localhost/... 产生前导 %2F%2F。
        const browserPath = isAndroidContainer() ? relativePath || target.path : servicePath;
        void openLocalFileInBrowser(browserPath, target.threadId || null, target.projectId || null);
      },
      opening,
      canQuoteFile: Boolean(
        relativePath &&
          (() => {
            const targetPane = resolveTargetWritablePane(trigger, { sourceThreadId: target.threadId || "" });
            return Boolean(targetPane?.composer?.canInsertFileMention?.() ?? targetPane?.composer?.insertFileMention);
          })(),
      ),
      onQuoteFile: (relPath, info) => {
        if (!owns()) return;
        const targetPane = resolveTargetWritablePane(trigger, { sourceThreadId: target.threadId || "" });
        if (!targetPane?.composer?.insertFileMention) return;
        const inMobileFullScreen = Boolean(trigger?.closest?.(".session-tools-screen") && !trigger?.closest?.(".workspace-reader"));
        // 变更列表 target.kind 恒为 "change"，必须优先采用菜单透传的权威 capabilities.kind 区分目录/子模块与普通文件；
        // 用户选择方案 A：文件树/变更列表右键「引用此文件/目录到输入框」改为直接插入行内 `@` 工作区提及原子节点，
        // 移动端全屏文件/变更页插入后仅弹轻提示，不误记顶部引用胶囊计数。
        const isDir = info?.isDirectory === true || capabilities?.kind === "directory" || target.kind === "directory";
        const sourceProjectId = String(target.projectId || resolveThreadItem()?.projectId || "").trim();
        const res = targetPane.composer.insertFileMention(
          {
            path: relPath,
            isDir,
            ...(sourceProjectId ? { projectId: sourceProjectId } : {}),
          },
          {
            focus: !inMobileFullScreen,
            expandApproval: !inMobileFullScreen,
          },
        );
        if (!res?.ok) {
          if (res?.error) notice(res.error, true);
          return;
        }
        if (inMobileFullScreen) {
          const baseName =
            res.baseName ||
            String(relPath || "")
              .replace(/[\\/]+$/, "")
              .split(/[\\/]/)
              .at(-1) ||
            relPath;
          notice(`已插入 @${baseName}${isDir ? "/" : ""}`);
        }
      },
      fullPath,
      relativePath,
      onCopyFullPath: value => {
        if (owns()) void copyText(value);
      },
      onCopyRelativePath: value => {
        if (owns()) void copyText(value);
      },
    });
  const hasPoint =
    Number.isFinite(event.clientX) && Number.isFinite(event.clientY) && event.clientX >= 0 && event.clientY >= 0 && (event.clientX > 0 || event.clientY > 0);
  const touchOrPen = (event.pointerType === "touch" || event.pointerType === "pen") && hasPoint;
  const keyboardTrigger = !touchOrPen && (event.button === -1 || event.pointerType === "" || event.pointerId === -1 || !hasPoint);
  const position = keyboardTrigger ? null : { x: event.clientX, y: event.clientY };
  openPopupWithFileCapabilities({ trigger, position, owns, buildOptions, probe });
}
openWorkspaceFileContextMenu.prefetch = prefetchWorkspaceFileContextMenu;
function independentWindowAvailable(method) {
  // 会话行与文件／变更菜单都只接受已获服务端确认的本机工作区，不以浏览器弹窗代替原生窗口。
  return session?.transport === "desktop" && !!desktopWindowBridge(method) && matchMedia("(min-width:761px)").matches;
}
export function independentThreadWindowAvailable() {
  return independentWindowAvailable("open");
}
export function openIndependentThreadWindow(item) {
  if (!independentThreadWindowAvailable() || !validRelatedThreadId(item?.id)) return;
  try {
    const bridge = desktopWindowBridge("open");
    if (bridge) void Promise.resolve(bridge.open(item.id)).catch(error => notice(String(error?.message || error || "无法打开独立窗口"), true));
  } catch (error) {
    notice(error.message || "无法打开独立窗口", true);
  }
}
export function renameSidebarThread(item) {
  if (
    !session ||
    session.readOnly ||
    !anyBackendConnected() ||
    sidebarBusy ||
    !item?.id ||
    threadDeletionLocked(item.id) ||
    threadDeleted(item.id) ||
    $("#rename-thread-dialog")
  )
    return;
  closePopup();
  closeComposerMenus();
  const scope = privateInputScope(session),
    generation = recoveryGeneration;
  const currentAuthorization = () => session && privateInputScope(session) === scope && recoveryGeneration === generation;
  let saving = false;
  const modal = createModalDialog({
    id: "rename-thread-dialog",
    title: "重命名会话",
    titleId: "thread-rename-title",
    className: "confirmation-dialog thread-rename-dialog",
    closeLabel: "关闭重命名会话",
    closeOnBackdrop: false,
    showFooter: false,
    closeMenusOnOpen: false,
    canClose: () => !saving,
  });
  const { dialog, body, closeButton } = modal;
  const form = element("form");
  const field = element("label", "thread-rename-field", "会话名称");
  const input = createTextInput({
    id: "thread-rename-input",
    type: "text",
    value: item.title || "",
    maxLength: 200,
    required: true,
    autocomplete: "off",
    ariaDescribedBy: "thread-rename-error",
    className: "thread-rename-input",
  });
  field.append(input);
  const error = element("p", "thread-rename-error");
  error.id = "thread-rename-error";
  error.hidden = true;
  error.setAttribute("role", "alert");
  const actions = element("div", "confirmation-actions");
  const cancel = createButton({
    label: "取消",
    ariaLabel: "取消重命名",
    variant: "secondary",
    onClick: () => modal.requestClose("cancel"),
  });
  const save = createButton({
    label: "保存",
    variant: "primary",
    type: "submit",
  });
  actions.append(cancel, save);
  form.append(field, error, actions);
  body.append(form);
  const automaticButtons = [];
  if (session.capabilities?.conversationNamingMessages === true && sharedSettingsState.settings.conversationNaming?.enabled) {
    // 用户确认可主动跳过累计门槛，并可显式解除手动保护；普通“重新生成”不自动解除手动保护。
    const automatic = element("div", "thread-rename-automatic");
    const runNaming = async mode => {
      if (saving || !currentAuthorization() || !anyBackendConnected() || session.readOnly || threadDeletionLocked(item.id) || threadDeleted(item.id)) return;
      saving = true;
      error.hidden = true;
      form.setAttribute("aria-busy", "true");
      for (const control of [input, save, cancel, closeButton, ...automaticButtons]) control.disabled = true;
      try {
        const result = await mutate("nameConversation", { threadId: item.id, mode });
        if (!currentAuthorization()) {
          modal.close("cancel");
          return;
        }
        if (result?.ok !== true) throw new Error("命名请求尚未确认，请稍后核对。");
        modal.close("automatic");
        notice(mode === "resume" ? "已恢复自动命名，正在生成标题。" : "正在重新生成标题。");
      } catch (failure) {
        if (currentAuthorization() && dialog.open) {
          error.textContent = failure.message;
          error.hidden = false;
        }
      } finally {
        saving = false;
        form.removeAttribute("aria-busy");
        for (const control of [input, save, cancel, closeButton, ...automaticButtons]) control.disabled = false;
      }
    };
    automaticButtons.push(
      createButton({
        label: "重新生成标题",
        ariaLabel: "重新生成标题",
        variant: "text",
        size: "sm",
        onClick: () => void runNaming("regenerate"),
      }),
      createButton({
        label: "恢复自动命名",
        ariaLabel: "恢复自动命名",
        variant: "text",
        size: "sm",
        onClick: () => void runNaming("resume"),
      }),
    );
    automatic.append(...automaticButtons);
    field.after(automatic);
  }
  input.oninput = () => {
    error.hidden = true;
    input.removeAttribute("aria-invalid");
  };
  // 用户要求从左侧菜单弹窗改名；沿用后端 1–200 字符限制，只有成功回执才能更新各列表和当前标题。
  form.onsubmit = async event => {
    event.preventDefault();
    if (saving) return;
    const title = input.value.trim();
    const showError = message => {
      error.textContent = message;
      error.hidden = false;
    };
    if (!title || title.length > 200) {
      input.setAttribute("aria-invalid", "true");
      showError("会话名称需为 1–200 个字符。");
      input.focus();
      return;
    }
    if (!currentAuthorization() || session.readOnly || !anyBackendConnected() || threadDeletionLocked(item.id) || threadDeleted(item.id)) {
      showError("当前无法修改此会话名称，请检查连接和授权后重试。");
      return;
    }
    if (title === item.title) {
      modal.close("unchanged");
      return;
    }
    saving = true;
    error.hidden = true;
    input.disabled = true;
    save.disabled = true;
    cancel.disabled = true;
    closeButton.disabled = true;
    for (const control of automaticButtons) control.disabled = true;
    save.textContent = "保存中…";
    form.setAttribute("aria-busy", "true");
    try {
      const result = await mutate("rename", { threadId: item.id, title });
      if (!currentAuthorization()) {
        modal.close("cancel");
        return;
      }
      if (result?.ok !== true) throw new Error("会话名称尚未确认保存，请刷新后核对。");
      // 成功回执只结束编辑；列表和顶部标题统一由 thread/name/updated 事件归并，
      // 事件迟到或断线时再用一次当前会话读取补齐，避免两个界面各自写入不同状态。
      modal.close("saved");
      void loadSidebar(null, { fresh: true }).catch(failure => {
        if (currentAuthorization()) notice(`名称已保存，列表刷新失败：${failure.message}`, true);
      });
      if (readMainSessionState().selectedId === item.id)
        void reloadThread().catch(failure => {
          if (currentAuthorization()) notice(`名称已保存，顶部标题刷新失败：${failure.message}`, true);
        });
    } catch (failure) {
      if (currentAuthorization() && dialog.open) showError(failure.message || "重命名失败，请重试。");
    } finally {
      saving = false;
      input.disabled = false;
      save.disabled = false;
      cancel.disabled = false;
      closeButton.disabled = false;
      for (const control of automaticButtons) control.disabled = false;
      save.textContent = "保存";
      form.removeAttribute("aria-busy");
      if (dialog.open) input.focus();
    }
  };
  modal.open();
  input.focus();
  input.select();
}
