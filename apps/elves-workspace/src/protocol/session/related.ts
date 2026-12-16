import { renderMessages, renderSidebar, updateComposer } from "../core/actions";
import { getMainConversationPane, readMainSessionState } from "../core/pane-registry";
import { getSidebar, session } from "../core/state";
import { readCache, transcriptCache } from "../core/stores";
import { removeLiveThreadStore } from "../conversation/live-store";
import { antigravityThreadId, normalizeRelatedView, privateInputScope, validRelatedThreadId } from "./capabilities";
import { relatedHistoryKey, relatedSessionView, relatedThreadViews, setRelatedSessionView, syncSideThreadUnread } from "./related-state";
import { discardPersistentThreadDisplay, readScope, threadDisplayKey, threadDisplays } from "./thread-cache";
import { sessionMenu, sessionTools } from "./shell-hooks";
import { applySidebarThreadOwnership, markSidebarThreadReadLocally } from "../sidebar/list-state";
import { notice } from "../ui/host-hooks";

let relatedHostHooks: any = {};
export function registerRelatedSessionHooks(hooks: any = {}): void {
  relatedHostHooks = { ...relatedHostHooks, ...hooks };
}
export async function clearMissingThreadSelection(id?: any): Promise<any> {
  return relatedHostHooks.clearMissingThreadSelection?.(id);
}
export async function returnToParentSession(): Promise<any> {
  return relatedHostHooks.returnToParentSession?.();
}
const syncRelatedSessionLayout = () => relatedHostHooks.syncRelatedSessionLayout?.();
const syncThreadHash = (...args: any[]) => relatedHostHooks.syncThreadHash?.(...args);

function rememberRelatedView(id?: any, kind?: any, parentThreadId?: any, name: any = "", { openedFromThreadId = null, ephemeral }: any = {}): any {
  const known: any = normalizeRelatedView(relatedThreadViews.get(id), id);
  const value: any = normalizeRelatedView({
    scope: privateInputScope(session),
    threadId: id,
    parentThreadId: parentThreadId ?? (known?.kind === kind ? known.parentThreadId : null),
    openedFromThreadId,
    kind,
    name,
    ephemeral: ephemeral === true || known?.ephemeral === true ? true : (ephemeral ?? known?.ephemeral),
  });
  if (value) relatedThreadViews.set(id, value);
  if (value?.ephemeral === true && known?.ephemeral !== true) discardPersistentThreadDisplay(id);
  return value;
}

export function relatedViewForThread(id?: any): any {
  return (
    normalizeRelatedView(relatedSessionView, id) ||
    normalizeRelatedView(history.state?.[relatedHistoryKey], id) ||
    normalizeRelatedView(relatedThreadViews.get(id), id)
  );
}
export function applyRelatedThreadMetadata(value?: any): any {
  if (!value || value.id !== readMainSessionState().selectedId) return;
  if (applySidebarThreadOwnership(value)) renderSidebar();
  const previous: any = normalizeRelatedView(relatedSessionView, value.id);
  const inferred: any =
    validRelatedThreadId(value.parentThreadId) && value.parentThreadId !== value.id && ["subagent", "side"].includes(value.viewKind)
      ? rememberRelatedView(value.id, value.viewKind, value.parentThreadId, value.agentName || value.title || "", {
          ephemeral: value.ephemeral,
        })
      : null;
  if (inferred) {
    // 原生直接父会话和本次打开来源不同：主会话菜单也会列出孙级子代理。
    const source: any = previous?.kind === inferred.kind ? previous.openedFromThreadId || (previous.returnToParent ? previous.parentThreadId : null) : null;
    // 打开来源只用于返回，不作为原生类型或父关系的证据；完成后退出运行列表也不改变来源。
    setRelatedSessionView({
      ...rememberRelatedView(value.id, inferred.kind, inferred.parentThreadId, inferred.name, {
        openedFromThreadId: source,
        ephemeral: value.ephemeral,
      }),
      ...(source && previous.returnToParent ? { returnToParent: true } : {}),
      ...(source && previous.owner ? { owner: previous.owner } : {}),
    });
  } else if (relatedSessionView?.threadId === value.id) {
    // 历史路由只是恢复提示，真实会话关系以原生返回为准。
    relatedThreadViews.delete(value.id);
    setRelatedSessionView(null);
  }
  if (!inferred && value.ephemeral === true) discardPersistentThreadDisplay(value.id);
  syncRelatedSessionLayout();
  syncThreadHash(value.id);
}
export function isMissingThreadError(error?: any, id?: any): any {
  const code: any = Number(error?.code);
  if (
    !validRelatedThreadId(id) ||
    [401, 403].includes(code) ||
    (code >= 500 && code !== 503) ||
    (typeof error?.readThreadId === "string" && error.readThreadId !== id) ||
    (typeof error?.readThreadScope === "string" && error.readThreadScope !== privateInputScope(session))
  )
    return false;
  const message: any = typeof error?.message === "string" ? error.message : "";
  const missing: any = [...message.matchAll(/(thread not loaded:|unknown thread:|no rollout found for thread id )\s*["']?([A-Za-z0-9_-]+)/gi)];
  const isAntigravityMissing: any =
    antigravityThreadId(id) &&
    /(?:session not found|trajectory not found|conversation\s+["']?[A-Za-z0-9_-]+["']?\s+not found|会话不存在或已删除|会话已永久删除)/i.test(message);
  if (missing.length && !missing.some((match: any) => match[2] === id)) return false;
  if (error?.readThreadId !== id && !missing.some((match: any) => match[2] === id)) return false;
  const view: any = normalizeRelatedView(relatedSessionView, id),
    side = view?.kind === "side";
  // 用户要求持久侧边重启后可恢复；暂未加载或瞬态读取失败不能套用临时侧边的不可恢复过期态，
  // 但后端明确返回 410 或 Antigravity 中文永久删除/不存在 404 时须收敛回父会话，避免无限 2 秒轮询。
  const isAgyHardMissing404: any = code === 404 && antigravityThreadId(id) && (message.includes("会话已永久删除") || message.includes("会话不存在或已删除"));
  if (side && (view.ephemeral === false || (readMainSessionState().thread?.id === id && readMainSessionState().thread.ephemeral === false)))
    return code === 410 || isAgyHardMissing404;
  // 原生 -32600 目前经服务层映射为 HTTP 503；仅准确侧边 ID 的缺失原因可作为过期证据。
  if (code === 503) return side && missing.some((match: any) => match[2] === id);
  if (code === 410) return true;
  if (error?.reason === "side_thread_expired") return side;
  if (missing.some((match: any) => !match[1].toLowerCase().startsWith("thread not loaded:"))) return true;
  return side && (missing.some((match: any) => match[2] === id) || (code === 404 && (message.includes("会话已关闭或不存在") || isAntigravityMissing)));
}
export function sideThreadExpired(id: any = readMainSessionState().selectedId): any {
  const view: any = normalizeRelatedView(relatedSessionView, id) || normalizeRelatedView(relatedThreadViews.get(id), id);
  const current: any = readMainSessionState().thread?.id === id ? readMainSessionState().thread : null;
  return (
    view?.kind === "side" &&
    view.ephemeral !== false &&
    !(current && current.ephemeral === false) &&
    (view.expired === true || current?.sideThreadExpired === true || current?.sideIdleReleased === true)
  );
}
async function retireExpiredSideThread(id?: any): Promise<any> {
  const current: any = normalizeRelatedView(relatedSessionView, id);
  if (
    id !== readMainSessionState().selectedId ||
    current?.kind !== "side" ||
    current.ephemeral === false ||
    (readMainSessionState().thread?.id === id && readMainSessionState().thread.ephemeral === false)
  )
    return false;
  const expired: any = { ...current, expired: true };
  setRelatedSessionView(expired);
  relatedThreadViews.set(id, expired);
  sessionMenu?.markSideThreadRead(id);
  sessionMenu?.removeThread(id);
  if (getSidebar()) {
    markSidebarThreadReadLocally(id);
    getSidebar().unreadSideThreads = (getSidebar().unreadSideThreads || []).filter((item: any) => item.id !== id);
  }
  const activeMainPane: any = getMainConversationPane();
  if (readMainSessionState().thread?.id === id) {
    activeMainPane?.setThread?.({ ...readMainSessionState().thread, readOnly: true, sideThreadExpired: true, sideThreadClosed: false });
  } else {
    activeMainPane?.setThread?.({
      id,
      title: current.name || "新建侧边会话",
      viewKind: "side",
      readOnly: true,
      sideThreadExpired: true,
      parentThreadId: current.parentThreadId || current.openedFromThreadId,
    });
  }
  activeMainPane?.setHistoryState?.({
    initialized: true,
    checking: false,
    // 读取失败且本页没有保留正文时，不能将“未读到历史”显示成“此会话暂无消息”。
    error: activeMainPane.state.turns.size ? "" : "此侧边会话的历史暂时不可读取，请刷新重试。",
  });
  renderMessages();
  syncRelatedSessionLayout();
  renderSidebar();
  return true;
}
export async function retireNativeSideThreads(ids?: any, { notify = true, reason = "closed" }: any = {}): Promise<any> {
  const closed = new Set<any>(ids.filter(validRelatedThreadId));
  const current: any = normalizeRelatedView(relatedSessionView, readMainSessionState().selectedId);
  for (const id of closed) {
    // 确认关闭与持久侧边的关闭回执一样，必须释放对应标签；不能仅清理目录和正文缓存。
    sessionTools?.closeThread?.(id, "side", null);
    sessionMenu?.removeThread(id);
    relatedThreadViews.delete(id);
    transcriptCache.remove(session?.device.id, id);
    removeLiveThreadStore(privateInputScope(session), id);
    threadDisplays.delete(threadDisplayKey(id));
    discardPersistentThreadDisplay(id);
    if (readScope) void readCache.remove(readScope, "transcript", id).catch(() => {});
  }
  if (getSidebar()?.unreadSideThreads) getSidebar().unreadSideThreads = getSidebar().unreadSideThreads.filter((item: any) => !closed.has(item.id));
  syncSideThreadUnread();
  if (current?.kind === "side" && closed.has(current.threadId)) {
    const activeMainPane: any = getMainConversationPane();
    if (readMainSessionState().thread?.id === current.threadId) {
      activeMainPane?.setThread?.({ ...readMainSessionState().thread, readOnly: true, sideThreadClosed: true });
    }
    activeMainPane?.setHistoryState?.({ initialized: false });
    updateComposer();
    if (notify)
      notice(reason === "expired" ? "侧边会话已过期，已返回主会话" : antigravityThreadId(current.threadId) ? "此侧边会话已关闭" : "此侧边会话已在 Codex 关闭");
    await returnToParentSession();
  }
}
