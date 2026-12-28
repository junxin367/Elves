import { useSyncExternalStore } from "react";

export const DEFAULT_MAIN_FIRST_GATE_TIMEOUT_MS = 200;

export interface MainSessionRevealGateSnapshot {
  readonly pendingThreadId: string | null;
  readonly switchEpoch: number;
}

export interface MainSessionRevealGateOptions {
  readonly timeoutMs?: number;
  readonly setTimer?: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>;
  readonly clearTimer?: (handle: ReturnType<typeof setTimeout>) => void;
}

export interface MainSessionRevealGate {
  readonly getSnapshot: () => MainSessionRevealGateSnapshot;
  readonly subscribe: (listener: () => void) => () => void;
  readonly beginSwitch: (threadId: string | null | undefined, options?: { readonly alreadyWarm?: boolean }) => MainSessionRevealGateSnapshot;
  readonly markMainThreadSettled: (threadId: string | null | undefined) => void;
  readonly isDeferringSecondaryFor: (parentThreadId: string | null | undefined) => boolean;
  readonly reset: () => void;
}

/**
 * 会话切换主次揭示协调栅栏（Main-First Reveal Gate）：
 * - 热切（目标主会话在 liveStore 中已有轮次或切入新建页）：`alreadyWarm = true`，0ms 同步放行，主会话与保活侧边会话同帧原子直出；
 * - 冷切（目标主会话尚无内存轮次需拉取首屏）：临时挂起所属冷侧边首次拉取与顶栏关联会话列表刷新，优先保障主会话独享首屏网络与主线程帧预算；
 * - 内置 200ms 超时自动放行兜底，慢网或主会话报错时绝不死锁右侧独立侧边会话。
 */
export function createMainSessionRevealGate(options: MainSessionRevealGateOptions = {}): MainSessionRevealGate {
  const timeoutMs =
    typeof options.timeoutMs === "number" && Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
      ? Math.floor(options.timeoutMs)
      : DEFAULT_MAIN_FIRST_GATE_TIMEOUT_MS;
  const setTimer = options.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
  const clearTimer = options.clearTimer ?? (handle => clearTimeout(handle));

  let snapshot: MainSessionRevealGateSnapshot = {
    pendingThreadId: null,
    switchEpoch: 0,
  };
  let timerHandle: ReturnType<typeof setTimeout> | null = null;
  const listeners = new Set<() => void>();

  const cancelTimer = () => {
    if (timerHandle !== null) {
      clearTimer(timerHandle);
      timerHandle = null;
    }
  };

  const emit = () => {
    for (const listener of listeners) {
      listener();
    }
  };

  const settleCurrent = () => {
    cancelTimer();
    if (snapshot.pendingThreadId === null) return;
    snapshot = {
      pendingThreadId: null,
      switchEpoch: snapshot.switchEpoch,
    };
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
    beginSwitch: (rawThreadId, switchOptions) => {
      cancelTimer();
      const normalizedId = typeof rawThreadId === "string" ? rawThreadId.trim() : "";
      const nextEpoch = snapshot.switchEpoch + 1;
      const shouldGate = Boolean(normalizedId && switchOptions?.alreadyWarm !== true);
      const nextPending = shouldGate ? normalizedId : null;
      const changed = snapshot.pendingThreadId !== nextPending || snapshot.switchEpoch !== nextEpoch;
      snapshot = {
        pendingThreadId: nextPending,
        switchEpoch: nextEpoch,
      };
      if (shouldGate) {
        const armedEpoch = nextEpoch;
        timerHandle = setTimer(() => {
          timerHandle = null;
          if (snapshot.switchEpoch === armedEpoch && snapshot.pendingThreadId === normalizedId) {
            snapshot = {
              pendingThreadId: null,
              switchEpoch: snapshot.switchEpoch,
            };
            emit();
          }
        }, timeoutMs);
      }
      if (changed) emit();
      return snapshot;
    },
    markMainThreadSettled: rawThreadId => {
      const normalizedId = typeof rawThreadId === "string" ? rawThreadId.trim() : "";
      if (!normalizedId || snapshot.pendingThreadId !== normalizedId) return;
      settleCurrent();
    },
    isDeferringSecondaryFor: rawParentThreadId => {
      const pending = snapshot.pendingThreadId;
      if (!pending) return false;
      const parentId = typeof rawParentThreadId === "string" ? rawParentThreadId.trim() : "";
      return !parentId || parentId === pending;
    },
    reset: () => {
      cancelTimer();
      if (snapshot.pendingThreadId === null && snapshot.switchEpoch === 0) return;
      snapshot = {
        pendingThreadId: null,
        switchEpoch: snapshot.switchEpoch + 1,
      };
      emit();
    },
  };
}

export const mainSessionRevealGate = createMainSessionRevealGate();

/**
 * 订阅指定父主会话是否正处于冷切「主会话优先落位」窗口：
 * 返回 `true` 时，右侧尚未加载过的冷侧边会话与顶栏静默关联刷新暂缓发起，待主会话首屏落位（或 200ms 兜底到期）后立即自动触发。
 */
export function useMainFirstGateDeferred(parentThreadId: string | null | undefined, gate: MainSessionRevealGate = mainSessionRevealGate): boolean {
  const snap = useSyncExternalStore(gate.subscribe, gate.getSnapshot, gate.getSnapshot);
  if (!snap.pendingThreadId) return false;
  const normalizedParent = typeof parentThreadId === "string" ? parentThreadId.trim() : "";
  return !normalizedParent || normalizedParent === snap.pendingThreadId;
}

/**
 * 阶段 2-3：在非渲染期等待主会话首屏落位（或 200ms 超时兜底）后再执行附属加载任务；
 * 若当前未处于冷切首屏等待窗口则立即同步执行。返回取消函数，零根组件重渲染。
 */
export function runAfterMainFirstReveal(
  parentThreadId: string | null | undefined,
  task: () => void,
  gate: MainSessionRevealGate = mainSessionRevealGate,
): () => void {
  if (!gate.isDeferringSecondaryFor(parentThreadId)) {
    task();
    return () => {};
  }
  let cancelled = false;
  const unsubscribe = gate.subscribe(() => {
    if (cancelled || gate.isDeferringSecondaryFor(parentThreadId)) return;
    unsubscribe();
    task();
  });
  return () => {
    cancelled = true;
    unsubscribe();
  };
}
