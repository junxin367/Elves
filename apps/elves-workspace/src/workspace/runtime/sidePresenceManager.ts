// 侧边会话在线租约管理、跨端打开分发、文件回调守卫、创建等待句柄及手机退场生命周期（sidePresenceManager.ts）。
// 按 6072e9be6 恢复（LP-0023 / LP-0025 / LP-0028 / LP-0029 / LP-0682 / LP-0684）：
// 旧位置 assets/harness/features/session/side-panel.js:113-271、related.js:219-378,734-769,838-993、session-tools.js:589-605。

import { antigravityThreadId, validRelatedThreadId } from "../../protocol/session/capabilities";
import { subscribePageLifecycleResume } from "../../protocol/session/page-lifecycle";
import { relatedSessionView, relatedThreadViews } from "../../protocol/session/related-state";
import { type ReceiptStoreHook, type ThreadLiveStoreHook, type ThreadRecordLike, sideReceiptOwnerKey, workspaceStores } from "../../stores";
import type { ConversationBackend } from "../conversation/index";
import { type ReaderSideSessionData, type ReaderStoreHook, type ReaderStoreState, useReaderStore } from "../reader/readerStore";
import type { SessionMetricsSyncInput } from "../useWorkspaceRootAux";
import { clearWaveWatermarksForThread } from "../waveLifecycleModel";

/** 退场动画兜底超时（对齐 DESIGN.md / @elves/ui MOTION_EXIT_FALLBACK_MS：165ms + 40ms = 205ms）。 */
export const RELATED_EXIT_FALLBACK_MS = 205;

/** 与服务端 side_idle::VIEW_LEASE 的 90 秒同步：30 秒续租只代表页面实际可见，历史轮询不续租。（LP-0684 按 6072e9be6 恢复） */
export const SIDE_PRESENCE_INTERVAL_MS = 30_000;

export interface SidePresenceThreadLike {
  readonly id?: string | null;
  readonly backend?: string | null;
  readonly sessionType?: string | null;
  readonly viewKind?: string | null;
  readonly serviceSide?: boolean;
  readonly ephemeral?: boolean;
  readonly sideThreadClosed?: boolean;
  readonly sideThreadExpired?: boolean;
  readonly sideIdleReleased?: boolean;
}

export interface SidePresencePayload {
  readonly threadId: string;
  readonly viewId: string;
  readonly sequence: number;
  readonly visible: boolean;
}

export interface SidePresenceManagerOptions {
  readonly requestSidePresence: (payload: SidePresencePayload) => Promise<unknown>;
  readonly getScope: () => string;
  readonly isSideIdleReleaseEnabled: () => boolean;
  readonly isBackendOnline: (target: SidePresenceThreadLike | string | null | undefined) => boolean;
  readonly isMainConnected: () => boolean;
  readonly isPageLeaving?: () => boolean;
  readonly isDocumentHidden?: () => boolean;
  readonly randomId?: () => string;
  readonly now?: () => number;
  readonly setTimer?: (callback: () => void, delayMs: number) => unknown;
  readonly clearTimer?: (timerId: unknown) => void;
}

export interface SyncMainSidePresenceOptions {
  readonly threadId: string | null | undefined;
  readonly thread: SidePresenceThreadLike | null | undefined;
  readonly leaving?: boolean;
}

export interface SyncPaneSidePresenceOptions {
  readonly threadId: string | null | undefined;
  readonly thread?: SidePresenceThreadLike | null;
  readonly getThread?: (() => SidePresenceThreadLike | null | undefined) | null;
  readonly visible?: boolean;
  readonly isVisible?: (() => boolean) | null;
  readonly leaving?: boolean;
}

interface PresenceRecord {
  readonly scope: string;
  readonly id: string;
  readonly visible: boolean;
  readonly sentAt: number;
}

interface PresenceLease {
  viewId: string | null;
  sequence: number;
  record: PresenceRecord | null;
  timer: unknown;
  lastOpts: SyncPaneSidePresenceOptions | null;
}

function defaultRandomId(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") return crypto.randomUUID();
  return `side-view-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

export function isSidePresenceEligible(
  thread: SidePresenceThreadLike | null | undefined,
  threadId: string | null | undefined,
  sideIdleReleaseEnabled: boolean,
  scope: string,
): boolean {
  return Boolean(
    scope &&
      sideIdleReleaseEnabled &&
      threadId &&
      thread?.id === threadId &&
      thread.serviceSide === true &&
      !thread.sideThreadClosed &&
      !thread.sideThreadExpired &&
      !(thread.ephemeral !== false && thread.sideIdleReleased === true),
  );
}

/**
 * 多面板与主页面共用的侧边在线租约管理器（按 ownerId 独立维护 viewId、sequence 与 30s 续租定时器）：
 * - 每个同文档右侧侧边会话面板使用各自的 paneId，互不抢占，与主页面（手机整页侧边）租约并行运作；
 * - 侧边面板按自身所属后端独立判活（主面板 Codex 离线但传输与 AGY 在线时，AGY 侧边正常续租；传输层真正断线后立即释放）。
 * （LP-0028 / LP-0684 按 6072e9be6 恢复：旧位置 assets/harness/features/session/side-panel.js:137-271）
 */
export function createSidePresenceManager(options: SidePresenceManagerOptions) {
  const now = options.now ?? (() => Date.now());
  const randomId = options.randomId ?? defaultRandomId;
  const setTimer = options.setTimer ?? ((cb: () => void, ms: number) => globalThis.setTimeout(cb, ms));
  const clearTimer = options.clearTimer ?? ((id: unknown) => globalThis.clearTimeout(id as ReturnType<typeof setTimeout>));
  const isPageLeaving = options.isPageLeaving ?? (() => false);
  const isDocumentHidden = options.isDocumentHidden ?? (() => typeof document !== "undefined" && document.hidden === true);

  const mainLease: PresenceLease = { viewId: null, sequence: 0, record: null, timer: null, lastOpts: null };
  let lastMainTarget: { threadId: string | null; thread: SidePresenceThreadLike | null } = { threadId: null, thread: null };
  const paneLeases = new Map<string, PresenceLease>();
  const lifecycleCleanups = new Set<() => void>();
  let disposed = false;

  const ensurePaneLease = (ownerId: string): PresenceLease => {
    let lease = paneLeases.get(ownerId);
    if (!lease) {
      lease = { viewId: null, sequence: 0, record: null, timer: null, lastOpts: null };
      paneLeases.set(ownerId, lease);
    }
    return lease;
  };

  const clearLeaseTimer = (lease: PresenceLease) => {
    if (lease.timer !== null && lease.timer !== undefined) {
      clearTimer(lease.timer);
      lease.timer = null;
    }
  };

  const sendPresence = (lease: PresenceLease, threadId: string, isVisible: boolean) => {
    if (!lease.viewId) lease.viewId = randomId();
    lease.sequence += 1;
    void Promise.resolve(
      options.requestSidePresence({
        threadId,
        viewId: lease.viewId,
        sequence: lease.sequence,
        visible: isVisible,
      }),
    ).catch(() => {});
  };

  const syncLease = (
    lease: PresenceLease,
    params: {
      readonly threadId: string | null;
      readonly thread: SidePresenceThreadLike | null | undefined;
      readonly online: boolean;
      readonly paneVisible: boolean;
      readonly leaving: boolean;
      readonly reschedule: () => void;
    },
  ) => {
    clearLeaseTimer(lease);
    const scope = options.getScope();
    const eligible = isSidePresenceEligible(params.thread, params.threadId, options.isSideIdleReleaseEnabled(), scope);
    const visible = eligible && params.online && !params.leaving && !isPageLeaving() && !isDocumentHidden() && params.paneVisible;
    const id = eligible && params.threadId ? params.threadId : null;
    const previous = lease.record;
    const currentNow = now();

    if (previous && previous.scope === scope && previous.visible && (previous.id !== id || !visible)) {
      sendPresence(lease, previous.id, false);
    }
    const changed = !previous || previous.scope !== scope || previous.id !== id || previous.visible !== visible;
    if (!id) {
      lease.record = null;
      return;
    }
    const shouldSendVisible = visible && (changed || (previous !== null && currentNow - previous.sentAt >= SIDE_PRESENCE_INTERVAL_MS));
    if (shouldSendVisible) {
      sendPresence(lease, id, true);
    }
    lease.record = {
      scope,
      id,
      visible,
      sentAt: shouldSendVisible ? currentNow : (previous?.sentAt ?? currentNow),
    };
    if (visible && !disposed) {
      const delay = Math.max(1, SIDE_PRESENCE_INTERVAL_MS - (now() - lease.record.sentAt));
      lease.timer = setTimer(() => {
        if (!disposed) params.reschedule();
      }, delay);
    }
  };

  const syncMainSidePresence = (opts: SyncMainSidePresenceOptions) => {
    if (disposed) return;
    const threadId = typeof opts.threadId === "string" && opts.threadId.trim() ? opts.threadId.trim() : null;
    const thread = opts.thread ?? null;
    lastMainTarget = { threadId, thread };
    // 按 6072e9be6 恢复（LP-0028）：旧位置 assets/harness/features/session/side-panel.js:216；
    // 存在目标侧边会话时严格按该会话自身所属后端独立判活，避免主连接在线掩盖目标后端离线或主连接离线连坐在线侧边。
    const online = threadId ? options.isBackendOnline(thread || threadId) : options.isMainConnected();
    syncLease(mainLease, {
      threadId,
      thread,
      online,
      paneVisible: true,
      leaving: opts.leaving === true,
      reschedule: () => syncMainSidePresence({ threadId: lastMainTarget.threadId, thread: lastMainTarget.thread, leaving: false }),
    });
  };

  const syncPaneSidePresence = (ownerId: string, opts: SyncPaneSidePresenceOptions) => {
    if (disposed || !ownerId) return;
    const lease = ensurePaneLease(ownerId);
    lease.lastOpts = { ...opts, leaving: false };
    const threadId = typeof opts.threadId === "string" && opts.threadId.trim() ? opts.threadId.trim() : null;
    const currentThread = typeof opts.getThread === "function" ? opts.getThread() : opts.thread;
    const currentVisible = typeof opts.isVisible === "function" ? opts.isVisible() === true : opts.visible !== false;
    const paneOnline = Boolean(threadId) && options.isBackendOnline(currentThread || threadId);
    syncLease(lease, {
      threadId,
      thread: currentThread,
      online: paneOnline,
      paneVisible: currentVisible,
      leaving: opts.leaving === true,
      reschedule: () => {
        if (paneLeases.get(ownerId) !== lease) return;
        syncPaneSidePresence(ownerId, {
          ...opts,
          thread: typeof opts.getThread === "function" ? opts.getThread() : opts.thread,
          visible: typeof opts.isVisible === "function" ? opts.isVisible() === true : opts.visible,
          leaving: false,
        });
      },
    });
  };

  const releasePaneSidePresence = (ownerId: string) => {
    if (!ownerId) return;
    const lease = paneLeases.get(ownerId);
    if (!lease) return;
    clearLeaseTimer(lease);
    const scope = options.getScope();
    if (lease.record && lease.record.scope === scope && lease.record.visible && lease.record.id) {
      sendPresence(lease, lease.record.id, false);
    }
    paneLeases.delete(ownerId);
  };

  const releaseThreadSidePresences = (threadId: string) => {
    const safeId = threadId.trim();
    if (!safeId) return;
    const scope = options.getScope();
    if (mainLease.record?.id === safeId) {
      clearLeaseTimer(mainLease);
      if (mainLease.record.scope === scope && mainLease.record.visible) {
        sendPresence(mainLease, safeId, false);
      }
      mainLease.record = null;
      if (lastMainTarget.threadId === safeId) lastMainTarget = { threadId: null, thread: null };
    }
    for (const [ownerId, lease] of [...paneLeases.entries()]) {
      if (lease.record?.id !== safeId && lease.lastOpts?.threadId !== safeId) continue;
      releasePaneSidePresence(ownerId);
    }
  };

  const syncAllSidePresences = (leaving = false) => {
    if (disposed) return;
    syncMainSidePresence({ threadId: lastMainTarget.threadId, thread: lastMainTarget.thread, leaving });
    for (const [ownerId, lease] of [...paneLeases.entries()]) {
      if (!lease.lastOpts) continue;
      syncPaneSidePresence(ownerId, { ...lease.lastOpts, leaving });
    }
  };

  const installLifecycleListeners = (): (() => void) => {
    if (typeof window === "undefined" || typeof document === "undefined") return () => {};
    // 页面后台与外层标签隐藏都结束查看租约；失联或直接关页由服务端 90 秒租约兜底，不派发模型操作。（LP-0684 按 6072e9be6 恢复）
    // 同时订阅 page-lifecycle.ts 的 resumePage 恢复回调，保证无论 pageshow/visibilitychange 监听注册先后顺序如何，
    // 在 pageLeaving 清零后都能立即同步发出 visible=true 续租请求（LP-0684 按 6072e9be6 恢复：旧位置 assets/harness/features/session/side-panel.js:123-135）。
    const onVisibilityChange = () => syncAllSidePresences(false);
    const onPageHide = () => syncAllSidePresences(true);
    const onPageShow = () => syncAllSidePresences(false);
    document.addEventListener("visibilitychange", onVisibilityChange);
    window.addEventListener("pagehide", onPageHide);
    window.addEventListener("pageshow", onPageShow);
    const unsubscribePageResume = subscribePageLifecycleResume(() => syncAllSidePresences(false));
    const cleanup = () => {
      document.removeEventListener("visibilitychange", onVisibilityChange);
      window.removeEventListener("pagehide", onPageHide);
      window.removeEventListener("pageshow", onPageShow);
      unsubscribePageResume();
      lifecycleCleanups.delete(cleanup);
    };
    lifecycleCleanups.add(cleanup);
    return cleanup;
  };

  const resetForAuthChange = () => {
    if (disposed) return;
    clearLeaseTimer(mainLease);
    mainLease.record = null;
    mainLease.viewId = null;
    mainLease.sequence = 0;
    lastMainTarget = { threadId: null, thread: null };
    for (const lease of paneLeases.values()) {
      clearLeaseTimer(lease);
    }
    paneLeases.clear();
  };

  const dispose = () => {
    if (disposed) return;
    for (const cleanup of [...lifecycleCleanups]) {
      cleanup();
    }
    lifecycleCleanups.clear();
    clearLeaseTimer(mainLease);
    const scope = options.getScope();
    if (mainLease.record && mainLease.record.scope === scope && mainLease.record.visible && mainLease.record.id) {
      sendPresence(mainLease, mainLease.record.id, false);
    }
    mainLease.record = null;
    for (const ownerId of [...paneLeases.keys()]) {
      releasePaneSidePresence(ownerId);
    }
    paneLeases.clear();
    disposed = true;
  };

  return {
    syncMainSidePresence,
    syncPaneSidePresence,
    releasePaneSidePresence,
    releaseThreadSidePresences,
    syncAllSidePresences,
    installLifecycleListeners,
    resetForAuthChange,
    dispose,
  };
}

export type SidePresenceManager = ReturnType<typeof createSidePresenceManager>;

/* ---------- LP-0023：跨端打开侧边会话分发（PC 右侧同文档标签 / 手机与 Android 整页关联视图） ---------- */

export interface OpenSideSessionDispatchDeps {
  readonly isMobileLayout: boolean;
  readonly parentThreadId: string | null;
  readonly openPanelTab: (side: ReaderSideSessionData) => boolean;
  readonly openMobilePage: (side: ReaderSideSessionData) => Promise<void>;
  readonly markRead?: (threadId: string) => Promise<unknown>;
  readonly onViewReady?: () => void;
}

/**
 * 按 6072e9be6 恢复（LP-0023）：旧位置 assets/harness/features/session/related.js:734-769
 * 用户要求 PC 子会话/侧边会话进入右侧同文档标签，不切换主会话、不改主草稿和历史；手机和 Android 继续走整页关联视图并标已读。
 */
export async function dispatchOpenSideSession(side: ReaderSideSessionData, deps: OpenSideSessionDispatchDeps): Promise<"panel" | "mobile-page" | "ignored"> {
  const threadId = typeof side?.threadId === "string" ? side.threadId.trim() : "";
  if (!threadId || threadId === deps.parentThreadId) return "ignored";
  if (!deps.isMobileLayout && deps.openPanelTab(side)) {
    deps.onViewReady?.();
    return "panel";
  }
  await deps.openMobilePage(side);
  deps.onViewReady?.();
  if (deps.markRead) {
    await deps.markRead(threadId);
  }
  return "mobile-page";
}

/* ---------- LP-0025：侧边会话独立 Token 统计输入构造 ---------- */

export interface BuildSideMetricsInputParams {
  readonly authenticated: boolean;
  readonly connected: boolean;
  readonly visible: boolean;
  readonly capabilities: Readonly<Record<string, unknown>>;
  readonly authScope?: string;
  readonly backend: ConversationBackend;
  readonly instanceId: string;
  readonly threadId: string;
  readonly threadMeta: Readonly<Record<string, unknown>> | null | undefined;
  readonly turns: readonly Readonly<Record<string, unknown>>[] | null | undefined;
  readonly isRunning: boolean;
  readonly tokenUsageVersion: number;
}

/** 按 6072e9be6 恢复（LP-0025）：旧位置 assets/harness/features/composer/composer.js:310-476。 */
export function buildSideSessionMetricsInput(params: BuildSideMetricsInputParams): SessionMetricsSyncInput {
  const mergedMeta: Record<string, unknown> | null = params.threadId
    ? {
        ...(params.threadMeta ?? {}),
        id: params.threadId,
        viewKind: "side",
        serviceSide: params.threadMeta?.serviceSide ?? true,
        backend: (params.threadMeta?.backend as string | undefined) ?? params.backend,
        instanceId: (params.threadMeta?.instanceId as string | undefined) ?? params.instanceId,
      }
    : null;
  return {
    authenticated: params.authenticated,
    connected: params.connected,
    metricsActive: params.visible,
    capabilities: params.capabilities,
    creating: false,
    authScope: params.authScope,
    activeBackend: params.backend,
    activeInstanceId: params.instanceId,
    selectedThreadId: params.threadId || null,
    threadMeta: mergedMeta,
    threadTurns: params.turns,
    isRunning: params.isRunning,
    tokenUsageVersion: params.tokenUsageVersion,
  };
}

/* ---------- LP-0029：侧边/子智能体文件回调激活/作用域/授权守卫 ---------- */

export interface SessionSlotOpenFileGuardInput {
  readonly ownerScopeKey: string;
  readonly tabId: string;
  readonly expectedAuthEpoch: number;
  readonly externalAuthEpoch?: number;
}

/**
 * 按 6072e9be6 恢复（LP-0029）：旧位置 assets/harness/session-tools.js & scripts/workspace-tabs.test.mjs:3390。
 * 拒绝未选中的侧边/子智能体标签、后台主会话以及授权变更后的旧打开文件回调。
 */
export function canSessionSlotOpenFile(state: ReaderStoreState, guard: SessionSlotOpenFileGuardInput): boolean {
  if (!guard.ownerScopeKey || !guard.tabId) return false;
  if (state.authEpoch !== guard.expectedAuthEpoch) return false;
  if (guard.externalAuthEpoch !== undefined && state.authEpoch !== guard.externalAuthEpoch) return false;
  if (state.activeScopeKey !== guard.ownerScopeKey) return false;
  const ownerSession = state.sessions[guard.ownerScopeKey];
  if (!ownerSession || !ownerSession.open || ownerSession.activeTabId !== guard.tabId) return false;
  return ownerSession.tabs.some(tab => tab.id === guard.tabId && (tab.kind === "side" || tab.kind === "subagent"));
}

/* ---------- LP-0029：PC side-creation 等待标签跨会话隔离句柄与隐藏接替 ---------- */

export interface SideCreationHandleOptions {
  readonly store: ReaderStoreHook;
  readonly scopeKey: string;
  readonly requestId: string;
  readonly onClose?: () => void;
}

export interface SideCreationHandle {
  readonly scopeKey: string;
  readonly requestId: string;
  readonly tabId: string;
  readonly authEpoch: number;
  readonly isVisible: () => boolean;
  readonly update: (unknown: boolean, detail?: { readonly message?: string; readonly terminalUnknown?: boolean }) => boolean;
  readonly close: () => void;
  readonly notifyTabClosed: () => void;
  readonly replaceWithSide: (side: ReaderSideSessionData) => boolean;
}

/**
 * 按 6072e9be6 恢复（LP-0029）：旧位置 assets/harness/session-tools.js:589-605 & scripts/workspace-tabs.test.mjs:3309-3359。
 * 后台创建等待句柄绑定发起时的 scopeKey、tabId 与 authEpoch，只更新或关闭所属会话，不操作当前会话同名等待标签，且关闭回调只触发一次。
 */
export function createSideCreationHandle(options: SideCreationHandleOptions): SideCreationHandle | null {
  const scopeKey = options.scopeKey.trim();
  const requestId = options.requestId.trim();
  if (!scopeKey || !requestId) return null;
  const state = options.store.getState();
  const authEpoch = state.authEpoch;
  const opened = state.openTab(
    {
      kind: "side-creation",
      requestId,
      title: "新建侧边会话",
      sideCreationData: {
        requestId,
        unknown: false,
        terminalUnknown: false,
        message: "正在创建侧边会话…",
      },
    },
    scopeKey,
  );
  if (!opened) return null;
  state.setPanelOpen(true, scopeKey);

  const tabId = opened.tab.id;
  let closed = false;

  const fireCloseOnce = () => {
    if (closed) return;
    closed = true;
    options.onClose?.();
  };

  const findOwnedTab = () => {
    const curr = options.store.getState();
    if (curr.authEpoch !== authEpoch) return null;
    const session = curr.sessions[scopeKey];
    if (!session) return null;
    const tab = session.tabs.find(t => t.id === tabId && t.kind === "side-creation" && t.requestId === requestId) ?? null;
    return tab ? { curr, session, tab } : null;
  };

  return {
    scopeKey,
    requestId,
    tabId,
    authEpoch,
    isVisible: () => {
      const hit = findOwnedTab();
      return Boolean(hit && hit.curr.activeScopeKey === scopeKey && hit.session.open && hit.session.activeTabId === tabId);
    },
    update: (unknown, detail = {}) => {
      const hit = findOwnedTab();
      if (!hit) return false;
      const customMessage = typeof detail.message === "string" ? detail.message.trim() : "";
      options.store.getState().updateTab(
        tabId,
        {
          sideCreationData: {
            requestId,
            unknown: Boolean(unknown),
            terminalUnknown: Boolean(unknown && detail.terminalUnknown === true),
            message: unknown ? customMessage || "正在确认创建结果，可继续使用主会话。" : "正在创建侧边会话…",
          },
        },
        scopeKey,
      );
      return true;
    },
    close: () => {
      const hit = findOwnedTab();
      if (hit) {
        options.store.getState().closeTab(tabId, scopeKey);
      }
      fireCloseOnce();
    },
    notifyTabClosed: () => {
      fireCloseOnce();
    },
    replaceWithSide: side => {
      const hit = findOwnedTab();
      if (!hit || !side.threadId) return false;
      const replaced = options.store.getState().openTab(
        {
          kind: "side",
          threadId: side.threadId,
          title: side.title || "侧边会话",
          sideSessionData: side,
          replaceTabId: tabId,
        },
        scopeKey,
      );
      return Boolean(replaced);
    },
  };
}

/* ---------- LP-0682 分支 1：手机关联会话退场 animationend / animationcancel 生命周期 ---------- */

export interface RelatedExitAnimationEventLike {
  readonly target?: unknown;
  readonly animationName?: string;
}

export interface RelatedExitSnapshotLike {
  readonly addEventListener: (type: "animationend" | "animationcancel", listener: (event: RelatedExitAnimationEventLike) => void) => void;
  readonly removeEventListener: (type: "animationend" | "animationcancel", listener: (event: RelatedExitAnimationEventLike) => void) => void;
}

export interface RelatedExitLifecycleOptions {
  readonly workspace: { hidden?: boolean | "until-found"; inert?: boolean };
  readonly snapshot: RelatedExitSnapshotLike;
  readonly layer: { readonly remove: () => void };
  readonly animationName?: string;
  readonly fallbackMs?: number;
  readonly hasSideCreationOverlay?: () => boolean;
  readonly onFinished?: () => void;
}

/**
 * 按 6072e9be6 恢复（LP-0682）：旧位置 assets/harness/features/session/related.js:219-233,346-378。
 * 退场 165ms 动画完成/取消或兜底超时后清理退场层，并按工作区当前真实状态重算 inert，避免与新建侧边等待页或主导航切页交叉造成永久锁死。
 */
export function runRelatedExitAnimationLifecycle(options: RelatedExitLifecycleOptions): {
  readonly finish: () => void;
  readonly promise: Promise<void>;
} {
  const targetAnimationName = options.animationName ?? "related-session-exit";
  const fallbackMs = options.fallbackMs ?? RELATED_EXIT_FALLBACK_MS;
  let finished = false;
  let resolvePromise!: () => void;
  const promise = new Promise<void>(resolve => {
    resolvePromise = resolve;
  });

  const finish = () => {
    if (finished) return;
    finished = true;
    clearTimeout(timer);
    options.snapshot.removeEventListener("animationend", onAnimation);
    options.snapshot.removeEventListener("animationcancel", onAnimation);
    options.layer.remove();
    // 按工作区当前真实状态计算 inert，避免与新建侧边等待页或主导航切页交叉时回写过期的 wasInert 造成永久锁死。（LP-0682 按 6072e9be6 恢复）
    options.workspace.inert = options.workspace.hidden === true || options.hasSideCreationOverlay?.() === true;
    options.onFinished?.();
    resolvePromise();
  };

  const onAnimation = (event: RelatedExitAnimationEventLike) => {
    if (event.target === options.snapshot && event.animationName === targetAnimationName) {
      finish();
    }
  };

  options.workspace.inert = true;
  options.snapshot.addEventListener("animationend", onAnimation);
  options.snapshot.addEventListener("animationcancel", onAnimation);
  const timer = setTimeout(finish, fallbackMs);

  return { finish, promise };
}

export const RELATED_ENTER_FALLBACK_MS = 280;

export interface RelatedEnterLifecycleOptions {
  readonly conversation: RelatedExitSnapshotLike;
  readonly backdropLayer: { readonly remove: () => void };
  readonly animationName?: string;
  readonly fallbackMs?: number;
  readonly onFinished?: () => void;
}

/**
 * 手机端点击进入侧边会话整页时的 220ms 右侧滑入生命周期：
 * 滑入期间保留底层原主会话静态垫片（z-index: 1）与冻结会话菜单（z-index: 18），杜绝左半屏闪空，结束后自动卸载垫片。
 */
export function runRelatedEnterAnimationLifecycle(options: RelatedEnterLifecycleOptions): {
  readonly finish: () => void;
  readonly promise: Promise<void>;
} {
  const targetAnimationName = options.animationName ?? "related-session-enter";
  const fallbackMs = options.fallbackMs ?? RELATED_ENTER_FALLBACK_MS;
  let finished = false;
  let resolvePromise!: () => void;
  const promise = new Promise<void>(resolve => {
    resolvePromise = resolve;
  });

  const finish = () => {
    if (finished) return;
    finished = true;
    clearTimeout(timer);
    options.conversation.removeEventListener("animationend", onAnimation);
    options.conversation.removeEventListener("animationcancel", onAnimation);
    options.backdropLayer.remove();
    options.onFinished?.();
    resolvePromise();
  };

  const onAnimation = (event: RelatedExitAnimationEventLike) => {
    if (event.target === options.conversation && event.animationName === targetAnimationName) {
      finish();
    }
  };

  options.conversation.addEventListener("animationend", onAnimation);
  options.conversation.addEventListener("animationcancel", onAnimation);
  const timer = setTimeout(finish, fallbackMs);

  return { finish, promise };
}

/* ---------- LP-0682 分支 4：手机新建侧边等待页视图模型 ---------- */

export interface MobileSideCreationState {
  readonly requestId: string;
  readonly unknown: boolean;
  readonly terminalUnknown: boolean;
  readonly message?: string;
}

export interface MobileSideCreationViewModel {
  readonly title: string;
  readonly backLabel: string;
  readonly backAriaLabel: string;
  readonly showSpinner: boolean;
  readonly statusText: string;
  readonly showUnlockButton: boolean;
  readonly unlockLabel: string;
  readonly unlockAriaLabel: string;
}

/** 按 6072e9be6 恢复（LP-0682）：旧位置 assets/harness/features/session/related.js:852-940。 */
export function resolveMobileSideCreationViewModel(state: MobileSideCreationState): MobileSideCreationViewModel {
  const customMessage = typeof state.message === "string" ? state.message.trim() : "";
  const isUnknown = state.unknown === true;
  return {
    title: "新建侧边会话",
    backLabel: "返回",
    backAriaLabel: "返回主会话",
    showSpinner: !isUnknown,
    statusText: isUnknown ? customMessage || "正在确认创建结果，可返回主会话查看。" : "正在创建侧边会话…",
    showUnlockButton: isUnknown && state.terminalUnknown === true,
    unlockLabel: "已核对，解除锁定",
    unlockAriaLabel: "确认已核对关联会话列表并解除新建锁定",
  };
}

/* ---------- LP-0023 / LP-0029 C2-1460：原生侧边关闭跨会话卸载与手机整页退回父会话 ---------- */

export interface RetireNativeSideThreadsOptions {
  readonly readerStore?: ReaderStoreHook;
  readonly liveStore?: ThreadLiveStoreHook;
  readonly receiptStore?: ReceiptStoreHook;
  readonly authEpoch?: number;
  readonly notify?: boolean;
  readonly reason?: string;
  readonly getSelectedThreadId: () => string | null;
  readonly getRelatedView?: () => { readonly kind?: string; readonly threadId?: string; readonly parentThreadId?: string } | null;
  readonly releasePresence?: (threadId: string) => void;
  readonly onMarkCurrentSideClosed?: (snapshot: Record<string, unknown>) => void;
  readonly returnToParent?: () => Promise<unknown>;
  readonly onNotice?: (message: string, isError?: boolean) => void;
}

/**
 * 按 6072e9be6 恢复（LP-0023 / LP-0029 C2-1460）：旧位置 assets/harness/features/session/related.js:706-733。
 * 收到原生侧边关闭事件或确认关闭回执时：
 * - 跨所有会话作用域卸载同文档侧边标签，清理 liveStore、receiptStore、streamPacer 与 presence 租约，不改变当前选中的主会话与其他标签；
 * - 若手机/Android 正在整页查看该已关闭侧边，先置 readOnly + sideThreadClosed，弹关闭提示再自动返回父会话。
 */
export async function retireNativeSideThreadsInRuntime(ids: readonly string[], options: RetireNativeSideThreadsOptions): Promise<readonly string[]> {
  const closed = [...new Set(ids.filter(id => typeof id === "string" && validRelatedThreadId(id)))];
  if (closed.length === 0) return [];
  const readerStore = options.readerStore ?? useReaderStore;
  const liveStore = options.liveStore ?? workspaceStores.threadLive;
  const receiptStore = options.receiptStore ?? workspaceStores.receipt;

  const selectedId = options.getSelectedThreadId();
  const currentView = options.getRelatedView ? options.getRelatedView() : relatedSessionView;
  const currentSnapshot = selectedId ? (liveStore.getState().byThreadId[selectedId]?.thread ?? null) : null;
  const viewingClosedSide = Boolean(
    selectedId &&
      closed.includes(selectedId) &&
      ((currentView?.kind === "side" && (!currentView.threadId || currentView.threadId === selectedId)) || currentSnapshot?.viewKind === "side"),
  );

  for (const id of closed) {
    // 确认关闭与持久侧边的关闭回执一样，必须跨会话释放对应同文档标签，不能仅清理当前作用域。
    readerStore.getState().closeThreadTab(id, undefined, "side", options.authEpoch);
    options.releasePresence?.(id);
    relatedThreadViews.delete(id);
    receiptStore.getState().removeOwner(sideReceiptOwnerKey(id));
    workspaceStores.streamPacer.clearThreadPacerEntries(id);
    clearWaveWatermarksForThread(id);
    if (!viewingClosedSide || id !== selectedId) {
      liveStore.getState().removeThread(id);
    }
  }

  if (viewingClosedSide && selectedId) {
    const closedSnapshot: Record<string, unknown> = {
      ...(currentSnapshot ?? {}),
      id: selectedId,
      viewKind: "side",
      readOnly: true,
      sideThreadClosed: true,
    };
    liveStore.getState().ingestThreadMeta(selectedId, closedSnapshot as Partial<ThreadRecordLike>);
    options.onMarkCurrentSideClosed?.(closedSnapshot);
    if (options.notify !== false) {
      const msg =
        options.reason === "expired" ? "侧边会话已过期，已返回主会话" : antigravityThreadId(selectedId) ? "此侧边会话已关闭" : "此侧边会话已在 Codex 关闭";
      options.onNotice?.(msg, false);
    }
    await options.returnToParent?.();
  }
  return closed;
}
