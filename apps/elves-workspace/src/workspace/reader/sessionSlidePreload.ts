import { useSyncExternalStore } from "react";
import type { MissingThreadState } from "../conversation/ConversationPaneHelpers";

export const INITIAL_SESSION_MISSING_STATE: MissingThreadState = {
  missing: false,
  checking: false,
  reason: "",
};

export interface SessionSlidePreloadSnapshot {
  readonly threadId: string;
  readonly loading: boolean;
  readonly loadedThreadId: string;
  readonly inFlightThreadId: string;
  readonly errorMessage: string | null;
  readonly errorCode: string | null;
  readonly missingState: MissingThreadState;
}

export interface SessionSlidePreloadHandle {
  readonly getSnapshot: () => SessionSlidePreloadSnapshot;
  readonly subscribe: (listener: () => void) => () => void;
  readonly syncThreadId: (threadId: string) => void;
  readonly beginLoad: (threadId: string, options?: { readonly force?: boolean; readonly hasTurns?: boolean }) => number;
  readonly markLoaded: (
    seq: number,
    threadId: string,
    extra?: { readonly errorMessage?: string | null; readonly errorCode?: string | null; readonly missingState?: MissingThreadState },
  ) => void;
  readonly markError: (seq: number, threadId: string, errorMessage: string, errorCode: string | null) => void;
  readonly markMissing: (seq: number, threadId: string, reason: string, options?: { readonly markLoaded?: boolean }) => void;
  readonly setMissingState: (threadId: string, next: MissingThreadState) => void;
  readonly markPolledLoaded: (threadId: string) => void;
  readonly finishLoad: (seq: number) => void;
}

function buildInitialSnapshot(threadId = ""): SessionSlidePreloadSnapshot {
  return {
    threadId,
    loading: false,
    loadedThreadId: "",
    inFlightThreadId: "",
    errorMessage: null,
    errorCode: null,
    missingState: INITIAL_SESSION_MISSING_STATE,
  };
}

/**
 * 用户要求（阶段 1 返工 F10）：侧边会话与子智能体会话共用的滑开期预取状态机。
 * - PC 右侧面板点击打开后立即在控制器层发起读历史请求，滑动期间正文尚未挂载、无订阅者，状态推进零组件重算；
 * - 面板滑到位挂载正文后，经 useSyncExternalStore 同步衔接已完成/在途/报错/缺失状态，避免二次重复读历史与在途请求被取消。
 */
export function createSessionSlidePreloadHandle(): SessionSlidePreloadHandle {
  let snapshot: SessionSlidePreloadSnapshot = buildInitialSnapshot("");
  let activeSeq = 0;
  const listeners = new Set<() => void>();

  const emit = () => {
    for (const listener of listeners) {
      listener();
    }
  };

  const setSnapshot = (next: SessionSlidePreloadSnapshot) => {
    snapshot = next;
    emit();
  };

  return {
    getSnapshot: () => snapshot,
    subscribe: listener => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    syncThreadId: threadId => {
      if (snapshot.threadId === threadId) return;
      activeSeq += 1;
      setSnapshot(buildInitialSnapshot(threadId));
    },
    beginLoad: (threadId, options) => {
      if (!threadId) return 0;
      const force = options?.force === true;
      const hasTurns = options?.hasTurns === true;
      if (snapshot.threadId !== threadId) {
        activeSeq += 1;
        snapshot = buildInitialSnapshot(threadId);
      }
      if (!force) {
        if (snapshot.inFlightThreadId === threadId) return 0;
        if (snapshot.loadedThreadId === threadId && hasTurns) return 0;
      }
      activeSeq += 1;
      const seq = activeSeq;
      setSnapshot({
        ...snapshot,
        threadId,
        loading: true,
        inFlightThreadId: threadId,
        errorMessage: null,
        errorCode: null,
      });
      return seq;
    },
    markLoaded: (seq, threadId, extra) => {
      if (seq !== activeSeq || snapshot.threadId !== threadId) return;
      setSnapshot({
        ...snapshot,
        loadedThreadId: threadId,
        errorMessage: extra?.errorMessage ?? null,
        errorCode: extra?.errorCode ?? null,
        missingState: extra?.missingState ?? INITIAL_SESSION_MISSING_STATE,
      });
    },
    markError: (seq, threadId, errorMessage, errorCode) => {
      if (seq !== activeSeq || snapshot.threadId !== threadId) return;
      setSnapshot({
        ...snapshot,
        errorMessage,
        errorCode,
      });
    },
    markMissing: (seq, threadId, reason, options) => {
      if (seq !== activeSeq || snapshot.threadId !== threadId) return;
      setSnapshot({
        ...snapshot,
        loadedThreadId: options?.markLoaded ? threadId : snapshot.loadedThreadId,
        missingState: {
          missing: true,
          checking: false,
          reason,
        },
      });
    },
    setMissingState: (threadId, next) => {
      if (snapshot.threadId && snapshot.threadId !== threadId) return;
      setSnapshot({
        ...snapshot,
        threadId: threadId || snapshot.threadId,
        missingState: next,
      });
    },
    markPolledLoaded: threadId => {
      if (!threadId || (snapshot.threadId && snapshot.threadId !== threadId)) return;
      if (snapshot.loadedThreadId === threadId) return;
      setSnapshot({
        ...snapshot,
        threadId: threadId || snapshot.threadId,
        loadedThreadId: threadId,
      });
    },
    finishLoad: seq => {
      if (seq !== activeSeq) return;
      if (!snapshot.loading && !snapshot.inFlightThreadId) return;
      setSnapshot({
        ...snapshot,
        loading: false,
        inFlightThreadId: "",
      });
    },
  };
}

export function useSessionSlidePreloadSnapshot(handle: SessionSlidePreloadHandle): SessionSlidePreloadSnapshot {
  return useSyncExternalStore(handle.subscribe, handle.getSnapshot, handle.getSnapshot);
}
