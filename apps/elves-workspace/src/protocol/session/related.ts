import { renderMessages, renderSidebar, updateComposer } from "../core/actions";
import { getMainConversationPane, readMainSessionState } from "../core/pane-registry";
import { getSidebar, session } from "../core/state";
import { readCache, transcriptCache } from "../core/stores";
import { removeLiveThreadStore } from "../conversation/live-store";
import { antigravityThreadId, normalizeRelatedView, privateInputScope, validRelatedThreadId } from "./capabilities";
import {
  conversationHistoryKey,
  conversationHistoryPosition,
  persistRelatedOperations,
  relatedBackPending,
  relatedExitTransition,
  relatedHistoryKey,
  relatedNavigationOwner,
  relatedSessionView,
  relatedThreadOperations,
  relatedThreadViews,
  setRelatedBackPending,
  setRelatedExitTransition,
  setRelatedSessionView,
  setRestoringTransientHistory,
  setSideCreationView,
  setTransientHistoryView,
  sideCreationHistoryKey,
  sideCreationView,
  stopRelatedSessionTimers,
  syncSideThreadUnread,
  threadSideCapabilities,
  threadSubagentCapabilities,
} from "./related-state";
import { discardPersistentThreadDisplay, readScope, threadDisplayKey, threadDisplays } from "./thread-cache";
import { sessionMenu, sessionTools } from "./shell-hooks";
import { applySidebarThreadOwnership, markSidebarThreadReadLocally } from "../sidebar/list-state";
import { $, notice } from "../ui/host-hooks";

let relatedHostHooks: any = {};
export function registerRelatedSessionHooks(hooks: any = {}): void {
  relatedHostHooks = { ...relatedHostHooks, ...hooks };
}
export function getRelatedSessionHooks(): Record<string, unknown> {
  return { ...relatedHostHooks };
}
export async function clearMissingThreadSelection(id?: any): Promise<any> {
  return relatedHostHooks.clearMissingThreadSelection?.(id);
}
export async function returnToParentSession(): Promise<any> {
  return relatedHostHooks.returnToParentSession?.();
}
const syncRelatedSessionLayout = () => relatedHostHooks.syncRelatedSessionLayout?.();
const syncThreadHash = (...args: any[]) => relatedHostHooks.syncThreadHash?.(...args);

export interface WorkspaceRelatedSessionHostDeps {
  readonly getSelectedThreadId?: () => string | null;
  readonly getThread?: (threadId: string) => Record<string, any> | null;
  readonly selectThread?: (threadId: string, opts?: Record<string, unknown>) => Promise<unknown>;
  readonly showWelcome?: (opts?: Record<string, unknown>) => void;
  readonly retryConnectionRecovery?: () => void;
  readonly setSuppressAutomaticNewChat?: (value: boolean) => void;
  readonly syncSideThreadPresence?: (leaving?: boolean) => void;
  readonly threadOwnedElsewhere?: () => boolean;
  readonly clearSessionMenu?: () => void;
  readonly onNotice?: (message: string, isError?: boolean) => void;
  readonly onLayoutSynced?: (view: unknown) => void;
  // 按 6072e9be6 恢复（LP-0088）：手机整页临时侧边 404/410 过期时同步写入 React threadLiveStore。
  readonly onRetireExpiredSideThread?: (
    threadId: string,
    meta: { readonly readOnly: true; readonly sideThreadExpired: true; readonly sideThreadClosed: false; readonly hasUnreadTurn: false },
  ) => void;
}

// 按 6072e9be6 恢复（LP-0141 C2-0736）：旧位置 assets/harness/features/conversation/selection.js:305-314
// 离开创建父会话时仅清理本页本记录写入的 history.state[sideCreationHistoryKey]，绝不删除其他页面、其他记录或无关字段。
export function clearOwnedSideCreationHistory(
  view: { readonly record?: { readonly id?: string } | null } | null | undefined,
  win: {
    readonly location?: { readonly href?: string };
    readonly history?: { readonly state?: unknown; readonly replaceState?: (state: unknown, unused: string, url?: string) => void };
  } | null = typeof window !== "undefined" ? window : null,
): boolean {
  const requestId = view?.record?.id;
  if (!requestId || !win?.history || typeof win.history.replaceState !== "function") return false;
  const rawState = win.history.state;
  if (!rawState || typeof rawState !== "object") return false;
  const route = (rawState as Record<string, any>)[sideCreationHistoryKey];
  if (route?.owner !== relatedNavigationOwner || route?.requestId !== requestId) return false;
  const nextState: Record<string, unknown> = { ...(rawState as Record<string, unknown>) };
  delete nextState[sideCreationHistoryKey];
  win.history.replaceState(nextState, "", win.location?.href ?? "");
  return true;
}

// 按 6072e9be6 恢复（LP-0013 / LP-0015）：旧位置 assets/harness/features/session/related.js:598-635
export function resetRelatedSessionsState({ persisted = false, disposeMenu = true, threadId = null, clearSessionMenu }: any = {}): void {
  setSideCreationView(null);
  setRelatedExitTransition(null);
  stopRelatedSessionTimers();
  if (disposeMenu) {
    sessionMenu?.dispose?.();
    clearSessionMenu?.();
  } else {
    sessionMenu?.close?.(false, true);
  }
  setRelatedSessionView(null);
  setRelatedBackPending(false);
  setTransientHistoryView(setRestoringTransientHistory(null));
  if (threadId) {
    for (const [key, view] of [...relatedThreadViews.entries()]) {
      if (key === threadId || view?.threadId === threadId || view?.parentThreadId === threadId || view?.openedFromThreadId === threadId) {
        relatedThreadViews.delete(key);
      }
    }
    let removedOperation = false;
    for (const [key, record] of [...relatedThreadOperations.entries()]) {
      if (record?.parentThreadId === threadId || record?.threadId === threadId) {
        relatedThreadOperations.delete(key);
        removedOperation = true;
      }
    }
    if (removedOperation) persistRelatedOperations(false);
  } else {
    relatedThreadViews.clear();
    if (!persisted && relatedThreadOperations.size) {
      relatedThreadOperations.clear();
      persistRelatedOperations(false);
    }
  }
}

function clearMobileRouteFields(rawState: unknown): Record<string, unknown> {
  const next = rawState && typeof rawState === "object" ? { ...(rawState as Record<string, unknown>) } : {};
  delete next.elvesReaderMobileDepth;
  delete next.elvesFiles;
  delete next.elvesTools;
  delete next.elvesTaskView;
  return next;
}

// 按 6072e9be6 恢复（LP-0013）：旧位置 assets/harness/features/session/related.js:135-215,555-597,770-797 与 features/conversation/selection-state.js:34-54
export function createWorkspaceRelatedSessionHostHooks(deps: WorkspaceRelatedSessionHostDeps = {}) {
  const reportNotice = (message: string, isError?: boolean) => {
    if (typeof deps.onNotice === "function") deps.onNotice(message, isError);
    else notice(message, isError);
  };
  const runSelectThread = (id: string, opts?: Record<string, unknown>) =>
    typeof deps.selectThread === "function" ? deps.selectThread(id, opts) : Promise.resolve();
  const runShowWelcome = (opts?: Record<string, unknown>) => {
    deps.showWelcome?.(opts);
  };
  const runRetryRecovery = () => {
    deps.retryConnectionRecovery?.();
  };
  const readPaneRef = (key: string) => getMainConversationPane()?.refs?.[key] ?? null;

  const syncThreadHashHook = (id?: any, { replace = false }: any = {}) => {
    const trimmed = typeof id === "string" ? id.trim() : "";
    if (!trimmed) return;
    if (relatedExitTransition && trimmed === readMainSessionState().selectedId) return;
    if (
      typeof window === "undefined" ||
      !window.location ||
      !window.history ||
      typeof window.history.replaceState !== "function" ||
      window.location.origin === "null"
    ) {
      return;
    }
    const hash = new URLSearchParams(window.location.hash.slice(1));
    const previousId = hash.get("thread");
    hash.set("thread", trimmed);
    const state =
      previousId !== trimmed
        ? clearMobileRouteFields(window.history.state)
        : window.history.state && typeof window.history.state === "object"
          ? { ...(window.history.state as Record<string, unknown>) }
          : {};
    state[conversationHistoryKey] = conversationHistoryPosition(state) + (previousId !== trimmed && !replace ? 1 : 0);
    if (relatedSessionView?.threadId === trimmed) {
      const nextView = normalizeRelatedView(relatedSessionView, trimmed);
      // 同历史条目 replaceState 写回时，若该条目此前因 H3 嵌套工具路由被跨断点/被动清理而显式失效 returnToParent，
      // 不得由 2s 轮询 reloadThread 重新复活 returnToParent: true，避免后续点击返回退回 H2 造成 relatedBackPending 永久死锁。（LP-0013 按 6072e9be6 恢复）
      const existingHistoryView = previousId === trimmed ? (window.history.state as Record<string, any> | null)?.[relatedHistoryKey] : null;
      if (nextView && existingHistoryView?.threadId === trimmed && existingHistoryView.returnToParent !== true) {
        delete nextView.returnToParent;
      }
      state[relatedHistoryKey] = nextView;
    } else {
      delete state[relatedHistoryKey];
    }
    const url = `${window.location.pathname}${window.location.search}#${hash}`;
    if (!replace && previousId !== trimmed && typeof window.history.pushState === "function") {
      window.history.pushState(state, "", url);
    } else {
      window.history.replaceState(state, "", url);
    }
  };

  const syncRelatedSessionLayoutHook = () => {
    deps.syncSideThreadPresence?.();
    let view = normalizeRelatedView(relatedSessionView, readMainSessionState().selectedId);
    const mainThread = readMainSessionState().thread;
    if (
      !view &&
      mainThread?.id === readMainSessionState().selectedId &&
      mainThread.viewKind === "subagent" &&
      typeof mainThread.parentThreadId === "string" &&
      validRelatedThreadId(mainThread.parentThreadId) &&
      mainThread.parentThreadId !== readMainSessionState().selectedId
    ) {
      // 直接打开/重连子代理 URL 时，以后端确认的主会话关系恢复只读布局和返回入口，不依赖旧页面内存。（LP-0013 按 6072e9be6 恢复）
      view = rememberRelatedView(readMainSessionState().selectedId, "subagent", mainThread.parentThreadId, mainThread.agentName || mainThread.title || "", {
        openedFromThreadId: mainThread.parentThreadId,
        ephemeral: mainThread.ephemeral,
      });
      setRelatedSessionView(view);
    }
    const workspace = $(".workspace");
    workspace?.classList?.toggle?.("related-session-view", Boolean(view));
    workspace?.classList?.toggle?.("related-session-readonly", view?.kind === "subagent");
    if (!view) workspace?.classList?.remove?.("related-session-prepared");
    if (view) workspace?.classList?.remove?.("sidebar-open");
    for (const controlId of ["open-sidebar", "connection-state"]) {
      const control = $(`#${controlId}`);
      if (control) control.hidden = Boolean(view);
    }
    const sessionMenuTrigger = $("#open-session-tools");
    if (sessionMenuTrigger) sessionMenuTrigger.hidden = false;
    // 用户要求关联整页、手机新建侧边等待页及文件/变更/后台任务/子智能体列表整页覆盖期间冻结主会话菜单，
    // 返回时直接露出原菜单；退出快照移走前保持下层不可交互。PC 右侧标签不切换主会话视图，因此不会覆盖外层菜单。（LP-0013 按 6072e9be6 恢复）
    sessionMenu?.setCovered?.(
      Boolean(view) ||
        Boolean(relatedExitTransition) ||
        Boolean(sideCreationView && !sideCreationView.dock) ||
        (typeof sessionTools !== "undefined" && sessionTools?.hasMobileOverlay?.() === true),
    );
    const back = $("#related-session-back");
    if (back) {
      back.hidden = !view;
      back.disabled = Boolean(relatedBackPending);
      const returnParentId = view?.openedFromThreadId || view?.parentThreadId || "";
      const returnsToSubagentList = Boolean(
        view?.kind === "subagent" && typeof sessionTools !== "undefined" && sessionTools?.hasSuspendedMobileSubagents?.(returnParentId) === true,
      );
      back.setAttribute?.("aria-label", returnsToSubagentList ? "返回子智能体列表" : "返回主会话");
    }
    const readonlyBadge = $("#related-session-readonly-badge");
    if (readonlyBadge) readonlyBadge.hidden = true;
    const expired = sideThreadExpired();
    const composer = readPaneRef("form");
    const externalWriter =
      typeof deps.threadOwnedElsewhere === "function" ? deps.threadOwnedElsewhere() : Boolean(readMainSessionState().thread?.externalWriter);
    // 用户要求其他 Codex 持有时隐藏原编辑器，保留节点与草稿；解除占用后沿用原输入内容。（LP-0013 按 6072e9be6 恢复）
    if (composer) composer.hidden = view?.kind === "subagent" || expired || externalWriter;
    const ownershipBanner = readPaneRef("ownershipBanner");
    if (ownershipBanner) ownershipBanner.hidden = !externalWriter || expired || view?.kind === "subagent";
    const expiredBanner = readPaneRef("expiredBanner");
    if (expiredBanner) {
      expiredBanner.hidden = !expired;
      const label = expiredBanner.querySelector?.("strong");
      const description = expiredBanner.querySelector?.("span");
      if (label) label.textContent = readMainSessionState().thread?.sideIdleReleased ? "临时侧边已闲置退订" : "侧边会话已过期";
      if (description) {
        description.textContent = readMainSessionState().thread?.sideIdleReleased
          ? "已保留当前消息供查看；临时会话无法恢复执行，请新建侧边会话继续。"
          : "该会话已结束，当前仅可查看已保留的消息。";
      }
    }
    const pendingArea = readPaneRef("pendingArea");
    if (pendingArea) pendingArea.hidden = view?.kind === "subagent";
    syncSideThreadUnread();
    sessionMenu?.updateContext?.();
    if (!view && !relatedExitTransition && typeof sessionTools !== "undefined") {
      sessionTools?.onRelatedExitFinished?.();
    }
    deps.onLayoutSynced?.(view);
  };

  const resolveSelectedId = (): string | null => deps.getSelectedThreadId?.() ?? readMainSessionState().selectedId ?? null;
  const resolveThread = (id?: string | null): Record<string, any> | null => {
    if (!id) return null;
    if (typeof deps.getThread === "function") {
      const found = deps.getThread(id);
      if (found) return found;
    }
    const mainThread = readMainSessionState().thread;
    return mainThread?.id === id ? mainThread : null;
  };
  const resolveRelatedViewFor = (id?: string | null): any => {
    if (!validRelatedThreadId(id)) return null;
    const historyState = typeof window !== "undefined" ? (window.history?.state as Record<string, any> | null) : null;
    const direct =
      normalizeRelatedView(relatedSessionView, id) ||
      normalizeRelatedView(historyState?.[relatedHistoryKey], id) ||
      normalizeRelatedView(relatedThreadViews.get(id), id);
    if (direct) return direct;
    const thread = resolveThread(id);
    if (thread && validRelatedThreadId(thread.parentThreadId) && thread.parentThreadId !== id && ["subagent", "side"].includes(thread.viewKind)) {
      return normalizeRelatedView(
        {
          scope: privateInputScope(session),
          threadId: id,
          parentThreadId: thread.parentThreadId,
          openedFromThreadId: validRelatedThreadId(thread.openedFromThreadId) ? thread.openedFromThreadId : thread.parentThreadId,
          kind: thread.viewKind,
          name: thread.agentName || thread.title || "",
          ephemeral: thread.ephemeral,
        },
        id,
      );
    }
    return null;
  };

  const returnToParentSessionHook = async () => {
    const selectedId = resolveSelectedId();
    const view = resolveRelatedViewFor(selectedId);
    if (!view || relatedBackPending) return;
    const parentThreadId = view.openedFromThreadId || view.parentThreadId;
    if (!validRelatedThreadId(parentThreadId)) return;
    // 若存在打开的媒体预览弹窗（如异步缺失/关闭回调触发返回），先关闭预览避免 handleTransientHistoryPop 截停并弹回 H2 造成死锁。（LP-0013 按 6072e9be6 恢复）
    const openPreview = typeof document !== "undefined" ? document.querySelector?.("#image-preview-dialog[open], #video-preview-dialog[open]") : null;
    if (openPreview) (openPreview as HTMLDialogElement).close?.();
    const historyState = typeof window !== "undefined" ? (window.history?.state as Record<string, any> | null) : null;
    const historyView = normalizeRelatedView(historyState?.[relatedHistoryKey], selectedId);
    // 若当前历史指针停在 H2 之上的工具覆盖条目（如 H2 打开文件 H3 后拉宽到桌面，或停在 H3 期间异步失联），
    // 一次 history.back() 只会退到 H2 而不会离开当前会话，必须改走直返父会话，防止 relatedBackPending 永久死锁。（LP-0013 按 6072e9be6 恢复）
    const hasNestedToolRoute = Boolean(historyState?.elvesFiles || historyState?.elvesTools || historyState?.elvesTaskView);
    const hasBackHistoryEntry =
      typeof window !== "undefined" &&
      (typeof window.history?.length !== "number" || window.history.length > 1) &&
      conversationHistoryPosition(historyState) > 0;
    if (
      !hasNestedToolRoute &&
      hasBackHistoryEntry &&
      historyView?.owner === relatedNavigationOwner &&
      view.owner === relatedNavigationOwner &&
      historyView.returnToParent &&
      view.returnToParent &&
      typeof window !== "undefined" &&
      typeof window.history?.back === "function"
    ) {
      setRelatedBackPending(true);
      syncRelatedSessionLayoutHook();
      window.history.back();
      return;
    }
    setRelatedBackPending(false);
    setRelatedSessionView(null);
    sessionTools?.hideMobileOverlays?.();
    await runSelectThread(parentThreadId, { closeSidebar: false, relatedView: null, replaceHistory: true });
  };

  const clearMissingThreadSelectionHook = async (id?: any) => {
    if (id !== resolveSelectedId() || !session) return false;
    const current = resolveRelatedViewFor(id);
    const thread = resolveThread(id);
    if (current?.kind === "side" && (current.ephemeral === false || thread?.ephemeral === false)) {
      removeLiveThreadStore(privateInputScope(session), id);
      await returnToParentSessionHook();
      reportNotice("此持久侧边已不可读取，已返回主会话", true);
      return true;
    }
    if (current?.kind === "side") return retireExpiredSideThread(id);
    if (current?.kind === "subagent") {
      removeLiveThreadStore(privateInputScope(session), id);
      const parentId = current?.openedFromThreadId || current?.parentThreadId || "";
      const historyState = typeof window !== "undefined" ? (window.history?.state as Record<string, any> | null) : null;
      const hasNestedToolRoute = Boolean(historyState?.elvesFiles || historyState?.elvesTools || historyState?.elvesTaskView);
      const backToList = !hasNestedToolRoute && typeof sessionTools !== "undefined" && sessionTools?.hasSuspendedMobileSubagents?.(parentId) === true;
      // 只读子智能体已释放时按进入来源回到子智能体列表或原主会话，不能为查看历史重新运行或遗留可编辑输入框。（LP-0013 按 6072e9be6 恢复）
      await returnToParentSessionHook();
      reportNotice(backToList ? "子智能体已不可读取，已返回子智能体列表" : "子智能体已不可读取，已返回主会话", true);
      return true;
    }
    deps.setSuppressAutomaticNewChat?.(true);
    // 缺失主会话退回欢迎页时保留已挂载的 shell 与 sessionMenu，仅定点清理该失联会话的关联状态与上下文。（LP-0013 按 6072e9be6 恢复）
    resetRelatedSessionsState({ disposeMenu: false, threadId: id, clearSessionMenu: deps.clearSessionMenu });
    sessionTools?.removeThreadContext?.(id);
    runShowWelcome({ startNew: false, clearHash: true });
    sessionMenu?.removeThread?.(id);
    transcriptCache.remove(session.device?.id, id);
    removeLiveThreadStore(privateInputScope(session), id);
    threadDisplays.delete(threadDisplayKey(id));
    threadSubagentCapabilities.delete(threadDisplayKey(id));
    threadSideCapabilities.delete(threadDisplayKey(id));
    discardPersistentThreadDisplay(id);
    reportNotice("当前会话已不存在，已返回会话列表，请重新选择会话。", true);
    runRetryRecovery();
    return true;
  };

  return {
    clearMissingThreadSelection: clearMissingThreadSelectionHook,
    returnToParentSession: returnToParentSessionHook,
    syncRelatedSessionLayout: syncRelatedSessionLayoutHook,
    syncThreadHash: syncThreadHashHook,
    getThread: deps.getThread,
    onRetireExpiredSideThread: deps.onRetireExpiredSideThread,
  };
}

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
  const historyView = typeof history !== "undefined" ? history.state?.[relatedHistoryKey] : null;
  return normalizeRelatedView(relatedSessionView, id) || normalizeRelatedView(historyView, id) || normalizeRelatedView(relatedThreadViews.get(id), id);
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
  const view: any = normalizeRelatedView(relatedSessionView, id) || normalizeRelatedView(relatedThreadViews.get(id), id);
  const resolvedThread: any =
    (typeof relatedHostHooks.getThread === "function" ? relatedHostHooks.getThread(id) : null) ??
    (readMainSessionState().thread?.id === id ? readMainSessionState().thread : null);
  const side = view?.kind === "side" || resolvedThread?.viewKind === "side";
  // 用户要求持久侧边重启后可恢复；暂未加载或瞬态读取失败不能套用临时侧边的不可恢复过期态，
  // 但后端明确返回 410 或 Antigravity 中文永久删除/不存在 404 时须收敛回父会话，避免无限 2 秒轮询。（LP-0088 按 6072e9be6 恢复）
  const isAgyHardMissing404: any = code === 404 && antigravityThreadId(id) && (message.includes("会话已永久删除") || message.includes("会话不存在或已删除"));
  if (side && (view?.ephemeral === false || resolvedThread?.ephemeral === false)) return code === 410 || isAgyHardMissing404;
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
  // 按 6072e9be6 恢复（LP-0088）：同步写入 React threadLiveStore 过期态且保留已有 turns 正文。
  relatedHostHooks.onRetireExpiredSideThread?.(id, {
    readOnly: true,
    sideThreadExpired: true,
    sideThreadClosed: false,
    hasUnreadTurn: false,
  });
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
