import { useCallback, useEffect, useRef, useState } from "react";
import { createTurnIndexCache } from "../../protocol/conversation/user-message-nav";
import { isSessionStoreSyncingError, sessionStoreSyncingMessage } from "../../protocol/core/store";
import type { TurnIndexResponse } from "../runtime/conversationController";
import type { NavRemoteEntry, NavRemoteJumpResult, ResolvedNavEntry } from "./UserMessageNavPreview";
import { scheduleNavIdleTask } from "./UserMessageNavRail";

/**
 * 按 6072e9be6 恢复（LP-0306 / LP-0585）：旧位置 assets/harness/features/conversation/user-message-nav.js:478-548
 * 将 /api/read/turnIndex 响应按 turnSeq 升序规范映射为 UserMessageNavRail 消费的 NavRemoteEntry[]。
 */
export function mapTurnIndexResponseToNavEntries(response: TurnIndexResponse | null | undefined): readonly NavRemoteEntry[] {
  const rawRec = response as
    | { readonly turns?: readonly Readonly<Record<string, unknown>>[]; readonly entries?: readonly Readonly<Record<string, unknown>>[] }
    | null
    | undefined;
  const rawList = Array.isArray(rawRec?.turns) ? rawRec.turns : Array.isArray(rawRec?.entries) ? rawRec.entries : [];
  const usable = rawList
    .filter(item => {
      if (!item || typeof item !== "object") return false;
      const role = typeof item.role === "string" ? item.role.trim() : "";
      const preview = typeof item.userPreview === "string" ? item.userPreview.trim() : "";
      if (role && role !== "user" && !preview) return false;
      const tid = typeof item.turnId === "string" ? item.turnId.trim() : typeof item.id === "string" ? item.id.trim() : "";
      const seq = typeof item.turnSeq === "number" && Number.isInteger(item.turnSeq) && item.turnSeq >= 0 ? item.turnSeq : null;
      return Boolean(tid || seq !== null);
    })
    .slice();
  usable.sort((a, b) => {
    const seqA = typeof a.turnSeq === "number" && Number.isInteger(a.turnSeq) ? a.turnSeq : null;
    const seqB = typeof b.turnSeq === "number" && Number.isInteger(b.turnSeq) ? b.turnSeq : null;
    if (seqA !== null && seqB !== null && seqA !== seqB) return seqA - seqB;
    return 0;
  });
  return usable.map((raw, idx) => {
    const turnId = (typeof raw.turnId === "string" ? raw.turnId.trim() : typeof raw.id === "string" ? raw.id.trim() : "") || null;
    const turnSeq = typeof raw.turnSeq === "number" && Number.isInteger(raw.turnSeq) && raw.turnSeq >= 0 ? raw.turnSeq : null;
    const entryKey = turnId || (turnSeq !== null ? `seq:${turnSeq}` : `remote:${idx}`);
    const userPreview = (typeof raw.userPreview === "string" ? raw.userPreview.replace(/\s+/g, " ").trim() : "") || "（历史消息）";
    const replyPreview = typeof raw.replyPreview === "string" ? raw.replyPreview.replace(/\s+/g, " ").trim() : "";
    return {
      id: entryKey,
      ordinal: idx + 1,
      turnId,
      turnSeq,
      userPreview,
      replyPreview,
      loaded: false,
      bookmarkKey: turnId || (turnSeq !== null ? `seq:${turnSeq}` : null),
    };
  });
}

/**
 * 按 6072e9be6 恢复（LP-0306 / LP-0587）：旧位置 assets/harness/features/conversation/user-message-nav.js:1469-1527
 * 将 conversation.jumpToTurn 返回值规范映射为 UserMessageNavRail 消费的 NavRemoteJumpResult。
 */
export function mapTurnJumpOutcomeToNavResult(outcome: {
  readonly ok: boolean;
  readonly found?: boolean;
  readonly turnId?: string | null;
  readonly anchorTurnId?: string | null;
  readonly messageId?: string | null;
  readonly reason?: string;
  readonly message?: string;
  readonly code?: number;
  readonly errorCode?: string;
  readonly error?: unknown;
}): NavRemoteJumpResult {
  return {
    ok: outcome.ok,
    found: outcome.found,
    turnId: outcome.anchorTurnId ?? outcome.turnId ?? null,
    messageId: outcome.messageId ?? null,
    reason: outcome.reason,
    message: outcome.message,
    code: outcome.code,
    errorCode: outcome.errorCode,
    error: outcome.error,
  };
}

export interface TurnIndexRemoteState {
  readonly remoteEntries: readonly NavRemoteEntry[] | undefined;
  readonly syncErrorMessage: string | null;
  readonly syncLoading: boolean;
}

export interface TurnIndexRemoteTarget {
  readonly enabled: boolean;
  readonly scope: string;
  readonly threadId: string | null;
}

export interface TurnIndexRemoteControllerOptions {
  readonly readTurnIndex: (threadId: string, signal: AbortSignal) => Promise<TurnIndexResponse>;
  readonly onNotice?: (message: string, isError?: boolean) => void;
  readonly onStateChange?: (state: TurnIndexRemoteState) => void;
  readonly scheduleIdle?: (cb: () => void) => () => void;
  readonly now?: () => number;
  readonly ttlMs?: number;
  readonly maxThreads?: number;
}

function isTurnIndexSyncingFailure(error: unknown): boolean {
  if (isSessionStoreSyncingError(error)) return true;
  if (!error || typeof error !== "object") return false;
  const err = error as { readonly code?: unknown; readonly status?: unknown; readonly errorCode?: unknown };
  return err.status === 503 || err.code === 503 || err.errorCode === "session_store_syncing";
}

/**
 * 按 6072e9be6 恢复（LP-0584 / LP-0585）：旧位置 assets/harness/features/conversation/user-message-nav.js:554-610,1680-1755 & user-message-nav-status.js:56-104
 * 管理 /api/read/turnIndex 远端轻目录的 30s TTL / 32 会话 LRU 缓存、按 scope+threadId 隔离、
 * 空闲帧零阻塞发起、切换会话/授权立即 abort、503 sessionStoreSyncing 提示与单会话局部重试。
 */
export function createTurnIndexRemoteController(options: TurnIndexRemoteControllerOptions) {
  const { readTurnIndex, onNotice, onStateChange, scheduleIdle = cb => scheduleNavIdleTask(cb), now, ttlMs, maxThreads } = options;
  const cache = createTurnIndexCache({
    ...(now ? { now } : {}),
    ...(typeof ttlMs === "number" ? { ttlMs } : {}),
    ...(typeof maxThreads === "number" ? { maxThreads } : {}),
  });

  let disposed = false;
  let epoch = 0;
  let currentTarget: TurnIndexRemoteTarget = { enabled: false, scope: "", threadId: null };
  let activeAbort: AbortController | null = null;
  let cancelIdle: (() => void) | null = null;
  let state: TurnIndexRemoteState = {
    remoteEntries: undefined,
    syncErrorMessage: null,
    syncLoading: false,
  };

  const emit = (next: TurnIndexRemoteState) => {
    state = next;
    onStateChange?.(state);
  };

  const abortInFlight = () => {
    if (cancelIdle) {
      cancelIdle();
      cancelIdle = null;
    }
    if (activeAbort) {
      activeAbort.abort();
      activeAbort = null;
    }
  };

  const runFetch = (target: TurnIndexRemoteTarget, forceRefresh: boolean) => {
    if (disposed) return;
    abortInFlight();
    epoch += 1;
    const reqEpoch = epoch;
    const threadId = target.threadId?.trim() || "";
    const scope = target.scope || "";
    if (!target.enabled || !threadId) {
      emit({ remoteEntries: undefined, syncErrorMessage: null, syncLoading: false });
      return;
    }

    if (!forceRefresh) {
      const cached = cache.get(scope, threadId) as readonly NavRemoteEntry[] | null;
      if (cached) {
        emit({ remoteEntries: cached, syncErrorMessage: null, syncLoading: false });
        return;
      }
    }

    const controller = new AbortController();
    activeAbort = controller;
    emit({
      remoteEntries: forceRefresh ? state.remoteEntries : undefined,
      syncErrorMessage: forceRefresh ? state.syncErrorMessage : null,
      syncLoading: true,
    });

    cancelIdle = scheduleIdle(() => {
      cancelIdle = null;
      if (disposed || reqEpoch !== epoch || controller.signal.aborted) return;
      void readTurnIndex(threadId, controller.signal)
        .then(resp => {
          if (disposed || reqEpoch !== epoch || controller.signal.aborted) return;
          activeAbort = null;
          const mapped = mapTurnIndexResponseToNavEntries(resp);
          cache.set(scope, threadId, mapped);
          emit({ remoteEntries: mapped, syncErrorMessage: null, syncLoading: false });
        })
        .catch(error => {
          if (disposed || reqEpoch !== epoch || controller.signal.aborted) return;
          activeAbort = null;
          if (isTurnIndexSyncingFailure(error)) {
            const msg = sessionStoreSyncingMessage(error);
            onNotice?.(msg, true);
            emit({ remoteEntries: state.remoteEntries, syncErrorMessage: msg, syncLoading: false });
            return;
          }
          emit({ remoteEntries: state.remoteEntries, syncErrorMessage: null, syncLoading: false });
        });
    });
  };

  return {
    getState: (): TurnIndexRemoteState => state,
    sync(target: TurnIndexRemoteTarget) {
      const nextThreadId = target.threadId?.trim() || null;
      const changed = currentTarget.enabled !== target.enabled || currentTarget.scope !== target.scope || currentTarget.threadId !== nextThreadId;
      currentTarget = { enabled: target.enabled, scope: target.scope, threadId: nextThreadId };
      if (!changed) return;
      runFetch(currentTarget, false);
    },
    retry() {
      if (disposed || !currentTarget.enabled || !currentTarget.threadId) return;
      cache.invalidate(currentTarget.scope, currentTarget.threadId);
      runFetch(currentTarget, true);
    },
    invalidate(scope: string, threadId?: string | null) {
      cache.invalidate(scope, threadId ?? undefined);
    },
    dispose() {
      disposed = true;
      epoch += 1;
      abortInFlight();
      cache.clear();
    },
  };
}

export interface UseUserMessageNavRemoteOptions {
  readonly enabled: boolean;
  readonly scope: string;
  readonly threadId: string | null;
  readonly readTurnIndex: (threadId: string, signal: AbortSignal) => Promise<TurnIndexResponse>;
  readonly jumpToTurn: (
    threadId: string,
    params: { readonly turnId?: string; readonly turnSeq?: number; readonly signal?: AbortSignal },
  ) => Promise<{
    readonly ok: boolean;
    readonly found?: boolean;
    readonly turnId?: string | null;
    readonly anchorTurnId?: string | null;
    readonly messageId?: string | null;
    readonly reason?: string;
    readonly message?: string;
    readonly code?: number;
    readonly errorCode?: string;
    readonly error?: unknown;
  }>;
  readonly onNotice?: (message: string, isError?: boolean) => void;
}

/**
 * 桌面主会话用户消息导航远端目录与跳转 Hook（封装 /api/read/turnIndex 缓存、同步错误重试与 /api/read/turnsAround 跳转）。
 */
export function useUserMessageNavRemote({ enabled, scope, threadId, readTurnIndex, jumpToTurn, onNotice }: UseUserMessageNavRemoteOptions) {
  const [navState, setNavState] = useState<TurnIndexRemoteState>({
    remoteEntries: undefined,
    syncErrorMessage: null,
    syncLoading: false,
  });

  const depsRef = useRef({ readTurnIndex, onNotice });
  depsRef.current = { readTurnIndex, onNotice };

  const controllerRef = useRef<ReturnType<typeof createTurnIndexRemoteController> | null>(null);
  if (!controllerRef.current) {
    controllerRef.current = createTurnIndexRemoteController({
      readTurnIndex: (tid, signal) => depsRef.current.readTurnIndex(tid, signal),
      onNotice: (msg, isError) => depsRef.current.onNotice?.(msg, isError),
      onStateChange: next => setNavState(next),
    });
  }

  useEffect(() => {
    controllerRef.current?.sync({ enabled, scope, threadId });
  }, [enabled, scope, threadId]);

  useEffect(
    () => () => {
      controllerRef.current?.dispose();
      controllerRef.current = null;
    },
    [],
  );

  const handleRetrySync = useCallback(() => {
    controllerRef.current?.retry();
  }, []);

  const handleJumpToRemoteTurn = useCallback(
    async (entry: ResolvedNavEntry, options: { readonly signal: AbortSignal }): Promise<NavRemoteJumpResult> => {
      if (!threadId) return { ok: false, reason: "no_thread" };
      const outcome = await jumpToTurn(threadId, {
        turnId: entry.turnId || undefined,
        turnSeq: entry.turnSeq ?? undefined,
        signal: options.signal,
      });
      return mapTurnJumpOutcomeToNavResult(outcome);
    },
    [jumpToTurn, threadId],
  );

  return {
    navRemoteEntries: navState.remoteEntries,
    navSyncErrorMessage: navState.syncErrorMessage,
    navSyncLoading: navState.syncLoading,
    handleNavRetrySync: handleRetrySync,
    handleJumpToRemoteTurn,
  };
}
