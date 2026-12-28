import { useCallback, useEffect, useRef, useState } from "react";
import { runAfterMainFirstReveal } from "../sessionSwitchCoordinator";
import { createTurnIndexCache } from "../../protocol/conversation/user-message-nav";
import type { TurnIndexResponse } from "../runtime/conversationController";
import type { NavRemoteEntry, NavRemoteJumpResult, ResolvedNavEntry } from "./UserMessageNavPreview";
import { type NavTurnIndexResponseLike, normalizeTurnIndexResponseEntries, scheduleNavIdleTask } from "./userMessageNavRailModel";

/**
 * 将 /api/read/turnIndex 响应按 turnSeq 升序规范映射为 UserMessageNavRail 消费的 NavRemoteEntry[]（复用单源规范化函数）。
 */
export function mapTurnIndexResponseToNavEntries(response: TurnIndexResponse | null | undefined): readonly NavRemoteEntry[] {
  return normalizeTurnIndexResponseEntries(response as NavTurnIndexResponseLike | null | undefined);
}

/**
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
  readonly syncLoading: boolean;
}

export interface TurnIndexRemoteTarget {
  readonly enabled: boolean;
  readonly scope: string;
  readonly threadId: string | null;
  readonly revisionKey?: string | number | null;
  readonly turnCount?: number | null;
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

/**
 * 用户要求（OPT-035，对齐 Codex App 26.1215.5372.0）：
 * 管理 /api/read/turnIndex 远端轻目录的 30s TTL / 32 会话 LRU 缓存、按 scope+threadId 隔离、
 * 空闲帧零阻塞发起与切换会话/授权立即 abort；同步失败（含 503 sessionStoreSyncing）一律静默降级，
 * 不弹报错 Toast、不挂载轨道下方警告卡，后续就绪或切回重进时自动补齐。
 */
export function createTurnIndexRemoteController(options: TurnIndexRemoteControllerOptions) {
  const { readTurnIndex, onStateChange, scheduleIdle = cb => scheduleNavIdleTask(cb), now, ttlMs, maxThreads } = options;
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

  const runFetch = (target: TurnIndexRemoteTarget, forceRefresh: boolean, preserveStale = forceRefresh) => {
    if (disposed) return;
    abortInFlight();
    epoch += 1;
    const reqEpoch = epoch;
    const threadId = target.threadId?.trim() || "";
    const scope = target.scope || "";
    if (!target.enabled || !threadId) {
      emit({ remoteEntries: undefined, syncLoading: false });
      return;
    }

    if (!forceRefresh) {
      const cached = cache.get(scope, threadId) as readonly NavRemoteEntry[] | null;
      if (cached) {
        emit({ remoteEntries: cached, syncLoading: false });
        return;
      }
    }

    const controller = new AbortController();
    activeAbort = controller;
    emit({
      remoteEntries: preserveStale ? state.remoteEntries : undefined,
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
          emit({ remoteEntries: mapped, syncLoading: false });
        })
        .catch(() => {
          if (disposed || reqEpoch !== epoch || controller.signal.aborted) return;
          activeAbort = null;
          emit({ remoteEntries: state.remoteEntries, syncLoading: false });
        });
    });
  };

  return {
    getState: (): TurnIndexRemoteState => state,
    sync(target: TurnIndexRemoteTarget) {
      const nextThreadId = target.threadId?.trim() || null;
      const identityChanged = currentTarget.enabled !== target.enabled || currentTarget.scope !== target.scope || currentTarget.threadId !== nextThreadId;
      const revisionChanged =
        !identityChanged &&
        target.enabled &&
        Boolean(nextThreadId) &&
        target.revisionKey !== undefined &&
        currentTarget.revisionKey !== undefined &&
        target.revisionKey !== currentTarget.revisionKey;
      const shrank =
        revisionChanged && typeof target.turnCount === "number" && typeof currentTarget.turnCount === "number" && target.turnCount < currentTarget.turnCount;
      currentTarget = {
        enabled: target.enabled,
        scope: target.scope,
        threadId: nextThreadId,
        revisionKey: target.revisionKey,
        turnCount: target.turnCount,
      };
      if (identityChanged) {
        runFetch(currentTarget, false, false);
        return;
      }
      if (revisionChanged && nextThreadId) {
        cache.invalidate(target.scope, nextThreadId);
        runFetch(currentTarget, true, !shrank);
      }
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
  readonly revisionKey?: string | number | null;
  readonly turnCount?: number | null;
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
}

/**
 * 桌面主会话用户消息导航远端目录与跳转 Hook（封装 /api/read/turnIndex 缓存与 /api/read/turnsAround 跳转，失败静默降级）。
 */
export function useUserMessageNavRemote({ enabled, scope, threadId, revisionKey, turnCount, readTurnIndex, jumpToTurn }: UseUserMessageNavRemoteOptions) {
  const [navState, setNavState] = useState<TurnIndexRemoteState>({
    remoteEntries: undefined,
    syncLoading: false,
  });

  const depsRef = useRef({ readTurnIndex });
  depsRef.current = { readTurnIndex };

  const controllerRef = useRef<ReturnType<typeof createTurnIndexRemoteController> | null>(null);
  if (!controllerRef.current) {
    controllerRef.current = createTurnIndexRemoteController({
      readTurnIndex: (tid, signal) => depsRef.current.readTurnIndex(tid, signal),
      // 阶段 2-3：仅当 remoteEntries 真正变化时触发宿主重算，忽略内部 syncLoading 状态抖动。
      onStateChange: next => setNavState(prev => (prev.remoteEntries === next.remoteEntries ? prev : next)),
    });
  }

  useEffect(() => {
    if (!enabled || !threadId) {
      controllerRef.current?.sync({ enabled, scope, threadId, revisionKey, turnCount });
      return;
    }
    return runAfterMainFirstReveal(threadId, () => {
      controllerRef.current?.sync({ enabled, scope, threadId, revisionKey, turnCount });
    });
  }, [enabled, revisionKey, scope, threadId, turnCount]);

  useEffect(
    () => () => {
      controllerRef.current?.dispose();
      controllerRef.current = null;
    },
    [],
  );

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
    handleJumpToRemoteTurn,
  };
}
