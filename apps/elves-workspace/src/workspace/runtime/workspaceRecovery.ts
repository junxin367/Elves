import type { RuntimeEventListener, RuntimeServerEvent } from "./runtimeTransport";

interface RecoveryDependencies {
  readonly visible: () => boolean;
  readonly targets: () => readonly string[];
  readonly stale: (threadId: string | null) => void;
  readonly read: (threadId: string, signal: AbortSignal) => Promise<boolean>;
  readonly refreshWorkspace: () => Promise<unknown>;
  readonly diagnostic: (name: string, fields: Record<string, unknown>) => void;
}

// Worker 的 after 游标仅代表传输进度。每个窗口独立跟踪消费和补读，不能要求其他窗口重放。
export function createWorkspaceRecovery(deps: RecoveryDependencies) {
  let epoch = "";
  let received = 0;
  let applied = 0;
  let generation = new AbortController();
  let scheduled = false;
  const retired = new Set<string>();
  const dirty = new Set<string>();
  const active = new Map<string, Promise<void>>();
  const workspace = "";

  const resetReads = () => {
    generation.abort();
    generation = new AbortController();
    active.clear();
    dirty.clear();
    received = applied = 0;
  };

  const reset = () => {
    resetReads();
    retired.clear();
    epoch = "";
  };

  async function reconcile(id: string, signal: AbortSignal) {
    const start = Date.now();
    // 同一会话只有一份在途。读取期间再次标脏最多立即追读一轮，失败留给下次真实恢复信号。
    for (let round = 0; round < 2 && dirty.has(id); round++) {
      if (signal.aborted || !deps.visible() || (id && !deps.targets().includes(id))) return;
      dirty.delete(id);
      let ok = false;
      try {
        ok = id ? await deps.read(id, signal) : (await deps.refreshWorkspace()) !== false;
      } catch {
        // 保留最后一次成功应用的快照，不用空数据代替读取失败。
      }
      if (signal.aborted) return;
      deps.diagnostic("stream.reconcile", { phase: ok ? "complete" : "failure", durationMs: Date.now() - start });
      if (!ok) {
        dirty.add(id);
        if (id) deps.stale(id);
        return;
      }
    }
  }

  function flush() {
    if (!deps.visible()) return;
    const visible = new Set(deps.targets());
    for (const id of dirty) {
      if (id && !visible.has(id)) {
        // 非当前会话由切回时的 selectAndLoadThread 读取，不让后台标签占用同步队列。
        dirty.delete(id);
        continue;
      }
      if (active.has(id)) continue;
      const signal = generation.signal;
      const task = reconcile(id, signal).finally(() => {
        if (signal.aborted) return;
        active.delete(id);
        if (!active.size && !dirty.size) applied = received;
      });
      active.set(id, task);
    }
  }

  function invalidate(threadId: string | null = null) {
    if (!threadId) dirty.add(workspace);
    const targets = deps.targets();
    for (const id of targets) if (!threadId || threadId === id) dirty.add(id);
    deps.stale(threadId);
    if (scheduled) return;
    scheduled = true;
    queueMicrotask(() => {
      scheduled = false;
      flush();
    });
  }

  function deliver(event: RuntimeServerEvent, apply: RuntimeEventListener) {
    const seq = event.channelSequence;
    const sequenced = Boolean(event.channelEpoch) && typeof seq === "number" && Number.isSafeInteger(seq) && seq > 0;
    // 共享流回落、服务重启时旧端口可能仍有排队帧，不能倒退代次或再次应用旧数据。
    const incoming = event.channelEpoch;
    if (incoming && retired.has(incoming)) return;
    if (incoming && (sequenced || event.method === "remote/resync")) {
      if (epoch && epoch !== incoming) {
        retired.add(epoch);
        resetReads();
        if (event.method !== "remote/resync") invalidate();
      }
      epoch = incoming;
    }
    if (sequenced) {
      if (seq <= received) return;
      if (received && seq !== received + 1) invalidate();
      received = seq;
    }
    try {
      apply(event);
      if (sequenced && !active.size && !dirty.size) applied = received;
    } catch {
      deps.diagnostic("stream.receiveError", { phase: "failure" });
      const id = event.params?.threadId;
      invalidate(typeof id === "string" && id ? id : null);
    }
  }

  return { deliver, invalidate, flush, reset, progress: () => ({ epoch, received, applied, pending: dirty.size, inFlight: active.size }) };
}
