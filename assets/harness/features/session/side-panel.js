// 独立会话窗口模式、手机关联侧边输入框聚焦以及多面板侧边在线租约管理。

import { getConnected, getPageLeaving, session } from "../../core/state.js";
import { canMainPaneTakeFocus, getMainPaneRef, syncAllSidePanePresences, readMainSessionState } from "../../core/pane-registry.js";
import { randomId } from "../../core/util.js";
import { desktopWindowBridge } from "../../platform.js";
import { api } from "../api.js";
import { backendConnected, privateInputScope, threadReadOnly } from "./capabilities.js";
import { focusPromptEditor, focusPromptEnd } from "../composer/prompt-editor.js";

// 按页面地址标记独立会话窗口模式，样式据此隐藏侧栏等区域。
export function applyWorkspaceWindowMode() {
  // 用户要求独立窗口保留完整会话/标签页，仅隐藏左侧列表。
  // 远程旧链接仍可进入原会话，但 sessionWindow 参数不再让网页进入独立窗口布局。
  if (session?.transport === "desktop" && desktopWindowBridge("open") && new URLSearchParams(location.search).get("sessionWindow") === "1")
    document.documentElement.dataset.sessionWindow = "true";
  else delete document.documentElement.dataset.sessionWindow;
}
// 用户要求独立会话窗口在任务栏显示会话标题（如会话窗口显示会话标题、文件预览窗口显示文件标题）：
// 页面标题跟随顶部会话标题，Windows 客户端监听页面标题变化后更新原生窗口标题，不向网页开放窗口命令。
// 顶部标题在多处更新，且 shell() 会重建整个 #app，因此只监听 #app 子节点替换并重新绑定标题元素；
// 默认标题“远程会话”及无标题时回退页面原标题。文件预览页由 workspace-preview.js 自行设置文件标题。
let sessionWindowTitleSyncInstalled = false;
export function installSessionWindowTitleSync() {
  if (sessionWindowTitleSyncInstalled || document.documentElement.dataset.sessionWindow !== "true") return;
  const host = document.getElementById("app");
  if (!host) return;
  sessionWindowTitleSyncInstalled = true;
  const fallback = document.title;
  let heading = null,
    applied = fallback;
  const sync = () => {
    const name = (heading?.textContent || "").trim();
    const next = name && name !== "远程会话" ? `${name} · Elves` : fallback;
    if (next !== applied) document.title = applied = next;
  };
  const headingObserver = new MutationObserver(sync);
  const bind = () => {
    const current = document.getElementById("thread-title");
    if (current !== heading) {
      headingObserver.disconnect();
      heading = current;
      if (heading) headingObserver.observe(heading, { childList: true, characterData: true, subtree: true });
    }
    sync();
  };
  new MutationObserver(bind).observe(host, { childList: true });
  bind();
}
function sideComposerEditor(id) {
  const current = readMainSessionState().thread;
  const idleReleased = current?.ephemeral !== false && current?.sideIdleReleased === true;
  if (
    !session ||
    !id ||
    id !== readMainSessionState().selectedId ||
    current?.id !== id ||
    current.viewKind !== "side" ||
    readMainSessionState().creating ||
    getPageLeaving() ||
    document.hidden ||
    threadReadOnly(id) ||
    current.sideThreadExpired ||
    current.sideThreadClosed ||
    idleReleased
  )
    return null;
  const prompt = getMainPaneRef("prompt");
  return prompt?.isConnected &&
    !prompt.disabled &&
    prompt.isContentEditable &&
    !prompt.closest?.(".composer.is-compact-for-approval") &&
    !prompt.closest("[hidden],[inert]") &&
    !document.querySelector("dialog[open]")
    ? prompt
    : null;
}
let requestedSideInput = null;
export function requestSideComposerFocus(id) {
  const scope = privateInputScope(session);
  if (scope && id === readMainSessionState().selectedId)
    requestedSideInput = { id, scope, version: readMainSessionState().selectionVersion };
}
export function syncRequestedSideInput() {
  const request = requestedSideInput;
  if (!request) return;
  const currentPrompt = getMainPaneRef("prompt");
  if (
    request.id !== readMainSessionState().selectedId ||
    request.version !== readMainSessionState().selectionVersion ||
    request.scope !== privateInputScope(session) ||
    getPageLeaving() ||
    document.hidden ||
    document.hasFocus?.() === false ||
    currentPrompt?.closest?.(".composer.is-compact-for-approval") ||
    (readMainSessionState().thread?.id === readMainSessionState().selectedId &&
      (readMainSessionState().thread.viewKind !== "side" ||
        threadReadOnly() ||
        readMainSessionState().thread.sideThreadExpired ||
        readMainSessionState().thread.sideThreadClosed ||
        (readMainSessionState().thread.ephemeral !== false && readMainSessionState().thread.sideIdleReleased === true)))
  ) {
    requestedSideInput = null;
    return;
  }
  // 手机详情与连接补读可能并行；由真正启用当前输入框的那次更新消费请求。
  const prompt = sideComposerEditor(request.id);
  if (!prompt) return;
  requestedSideInput = null;
  if (!canMainPaneTakeFocus(prompt)) return;
  if (!focusPromptEnd(prompt)) focusPromptEditor(prompt, { intent: "passive-restore", requireFocusGuard: false });
}
// 页面可见性与离开事件：结束主页面与所有同文档侧边会话面板的查看租约，并取消待消费的手机侧边聚焦请求。
export function installSidePanelMessageListener() {
  for (const type of ["pointerdown", "keydown", "visibilitychange"])
    document.addEventListener(
      type,
      () => {
        requestedSideInput = null;
      },
      true,
    );
  // 页面后台与外层标签隐藏都结束查看租约；失联或直接关页由服务端 90 秒租约兜底，不派发模型操作。
  document.addEventListener("visibilitychange", () => {
    syncSideThreadPresence();
    syncAllSidePanePresences(false);
  });
  window.addEventListener("pagehide", () => {
    syncSideThreadPresence(true);
    syncAllSidePanePresences(true);
  });
  window.addEventListener("pageshow", () => {
    syncSideThreadPresence();
    syncAllSidePanePresences(false);
  });
}

// 与服务端 side_idle::VIEW_LEASE 的 90 秒同步：30 秒续租只代表页面实际可见，历史轮询不续租。
let sidePresenceViewId = null,
  sidePresenceSequence = 0,
  sidePresenceRecord = null,
  sidePresenceTimer = null;
const SIDE_PRESENCE_INTERVAL = 30000;
export function syncSideThreadPresence(leaving = false) {
  clearTimeout(sidePresenceTimer);
  sidePresenceTimer = null;
  const scope = privateInputScope(session);
  const currentThread = readMainSessionState().thread;
  const eligible =
    !!scope &&
    session?.capabilities?.sideIdleRelease === true &&
    !!readMainSessionState().selectedId &&
    currentThread?.id === readMainSessionState().selectedId &&
    currentThread.serviceSide === true &&
    !currentThread.sideThreadClosed &&
    !currentThread.sideThreadExpired &&
    !(currentThread.ephemeral !== false && currentThread.sideIdleReleased === true);
  const visible = eligible && getConnected() && !leaving && !getPageLeaving() && !document.hidden;
  const id = eligible ? readMainSessionState().selectedId : null;
  const previous = sidePresenceRecord,
    now = Date.now();
  const send = (threadId, isVisible) => {
    sidePresenceViewId ||= randomId();
    void api(
      "/api/read/sidePresence",
      { threadId, viewId: sidePresenceViewId, sequence: ++sidePresenceSequence, visible: isVisible },
      undefined,
      undefined,
      { resourcePriority: "background" },
    ).catch(() => {});
  };
  if (previous?.scope === scope && previous.visible && (previous.id !== id || !visible)) send(previous.id, false);
  const changed = !previous || previous.scope !== scope || previous.id !== id || previous.visible !== visible;
  if (!id) {
    sidePresenceRecord = null;
    return;
  }
  if (visible && (changed || now - previous.sentAt >= SIDE_PRESENCE_INTERVAL)) send(id, true);
  sidePresenceRecord = {
    scope,
    id,
    visible,
    sentAt: visible && (changed || now - previous.sentAt >= SIDE_PRESENCE_INTERVAL) ? now : (previous?.sentAt ?? now),
  };
  if (visible)
    sidePresenceTimer = setTimeout(
      () => syncSideThreadPresence(),
      Math.max(1, SIDE_PRESENCE_INTERVAL - (Date.now() - sidePresenceRecord.sentAt)),
    );
}

// 多面板侧边在线租约管理器（按 ownerId 独立维护 viewId、sequence 与 30s 续租定时器）：
// 每个同文档右侧侧边会话面板使用各自的 paneId，互不抢占，与主页面租约并行运作。
const sidePresenceLeases = new Map();

function ensurePresenceLease(ownerId) {
  let lease = sidePresenceLeases.get(ownerId);
  if (!lease) {
    lease = { viewId: null, sequence: 0, record: null, timer: null };
    sidePresenceLeases.set(ownerId, lease);
  }
  return lease;
}

export function syncPaneSidePresence(
  ownerId,
  { threadId, thread: targetThread, getThread = null, visible: paneVisible = true, isVisible = null, leaving = false } = {},
) {
  if (!ownerId) return;
  const lease = ensurePresenceLease(ownerId);
  clearTimeout(lease.timer);
  lease.timer = null;
  const currentThread = typeof getThread === "function" ? getThread() : targetThread;
  const currentVisible = typeof isVisible === "function" ? isVisible() === true : paneVisible === true;
  const scope = privateInputScope(session);
  const eligible =
    !!scope &&
    session?.capabilities?.sideIdleRelease === true &&
    !!threadId &&
    currentThread?.id === threadId &&
    currentThread.serviceSide === true &&
    !currentThread.sideThreadClosed &&
    !currentThread.sideThreadExpired &&
    !(currentThread.ephemeral !== false && currentThread.sideIdleReleased === true);
  const paneOnline = backendConnected(currentThread || threadId);
  const visible = eligible && paneOnline && !leaving && !getPageLeaving() && !document.hidden && currentVisible;
  const id = eligible ? threadId : null;
  const previous = lease.record,
    now = Date.now();
  const send = (targetId, isVisibleNow) => {
    lease.viewId ||= randomId();
    void api(
      "/api/read/sidePresence",
      { threadId: targetId, viewId: lease.viewId, sequence: ++lease.sequence, visible: isVisibleNow },
      undefined,
      undefined,
      { resourcePriority: "background" },
    ).catch(() => {});
  };
  if (previous?.scope === scope && previous.visible && (previous.id !== id || !visible)) send(previous.id, false);
  const changed = !previous || previous.scope !== scope || previous.id !== id || previous.visible !== visible;
  if (!id) {
    lease.record = null;
    return;
  }
  if (visible && (changed || now - previous.sentAt >= SIDE_PRESENCE_INTERVAL)) send(id, true);
  lease.record = {
    scope,
    id,
    visible,
    sentAt: visible && (changed || now - previous.sentAt >= SIDE_PRESENCE_INTERVAL) ? now : (previous?.sentAt ?? now),
  };
  if (visible)
    lease.timer = setTimeout(
      () => {
        if (sidePresenceLeases.get(ownerId) !== lease) return;
        syncPaneSidePresence(ownerId, {
          threadId,
          thread: typeof getThread === "function" ? getThread() : targetThread,
          getThread,
          visible: typeof isVisible === "function" ? isVisible() === true : paneVisible,
          isVisible,
          leaving: false,
        });
      },
      Math.max(1, SIDE_PRESENCE_INTERVAL - (Date.now() - lease.record.sentAt)),
    );
}

export function releasePaneSidePresence(ownerId) {
  if (!ownerId) return;
  const lease = sidePresenceLeases.get(ownerId);
  if (!lease) return;
  clearTimeout(lease.timer);
  lease.timer = null;
  const scope = privateInputScope(session);
  if (lease.record?.scope === scope && lease.record.visible && lease.record.id) {
    lease.viewId ||= randomId();
    void api(
      "/api/read/sidePresence",
      { threadId: lease.record.id, viewId: lease.viewId, sequence: ++lease.sequence, visible: false },
      undefined,
      undefined,
      { resourcePriority: "background" },
    ).catch(() => {});
  }
  sidePresenceLeases.delete(ownerId);
}
