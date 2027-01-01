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

const QUEUED_EDIT_RECOVERY_ACTIONS = new Set(["startQueuedEdit", "editQueued", "cancelQueuedEdit"]);
const LEGACY_FAILED_INPUTS_KEY = "elves-failed-inputs";

export interface QueuedEditRecoveryRecord {
  readonly threadId: string;
  readonly editId: string;
  readonly deviceId?: string;
  readonly completing?: boolean;
  readonly previousEdit?: QueuedEditRecoveryRecord | null;
  readonly [key: string]: unknown;
}

export interface QueuedEditPendingReceiptLike {
  readonly action?: string;
  readonly deviceId?: string;
  readonly payload?: { readonly threadId?: string; readonly editId?: string } | null;
}

export interface ReconcileQueuedEditRecoveryOptions {
  readonly threadId: string;
  readonly edits: readonly ({ readonly editId?: string } | null | undefined)[];
  readonly queuedEdits: Map<string, QueuedEditRecoveryRecord>;
  readonly pendingReceipt: QueuedEditPendingReceiptLike | null | undefined;
  readonly currentDeviceId: string;
  readonly onFinishEdit: (edit: QueuedEditRecoveryRecord) => void;
}

// 按 6072e9be6 恢复（LP-0064）：旧位置 assets/harness/features/queue/queue.js:352-370
// 连续切换编辑时可能存在多层 previousEdit 栈：自底向上核对每条，已结束的条目直接剥离，待确认回执对应条目继续保留；
// 用户明确要求移除“排队消息已在其他操作中完成”提示，不再为其写入冲突恢复记录。（LP-0064 按 6072e9be6 恢复）
export function reconcileQueuedEditRecoveryRecords(options: ReconcileQueuedEditRecoveryOptions): void {
  const { threadId, edits, queuedEdits, pendingReceipt, currentDeviceId, onFinishEdit } = options;
  if (!threadId || !Array.isArray(edits)) return;
  const head = queuedEdits.get(threadId);
  if (!head) return;
  const activeIds = new Set<string>();
  for (const item of edits) {
    if (typeof item?.editId === "string" && item.editId) activeIds.add(item.editId);
  }
  const pendingEditId =
    pendingReceipt &&
    typeof pendingReceipt.action === "string" &&
    QUEUED_EDIT_RECOVERY_ACTIONS.has(pendingReceipt.action) &&
    pendingReceipt.deviceId === currentDeviceId &&
    pendingReceipt.payload?.threadId === threadId &&
    typeof pendingReceipt.payload?.editId === "string"
      ? pendingReceipt.payload.editId
      : null;

  const chain: QueuedEditRecoveryRecord[] = [];
  const visited = new Set<QueuedEditRecoveryRecord>();
  let cursor: QueuedEditRecoveryRecord | null | undefined = head;
  let steps = 0;
  while (cursor && !visited.has(cursor) && steps++ < 32) {
    visited.add(cursor);
    chain.push(cursor);
    cursor = cursor.previousEdit;
  }
  for (let index = chain.length - 1; index >= 0; index -= 1) {
    const edit = chain[index]!;
    if (activeIds.has(edit.editId) || edit.completing || pendingEditId === edit.editId) continue;
    onFinishEdit(edit);
  }
}

export interface LegacyRecoveryEntryLike {
  readonly id: string;
  readonly value?: Record<string, unknown> | null;
}

export interface LegacyRecoveryStoreLike {
  readonly list: (scope: string, kind: string) => Promise<unknown>;
  readonly listMany?: (scope: string, kinds: readonly string[]) => Promise<unknown>;
  readonly remove: (scope: string, kind: string, id: string) => Promise<unknown>;
}

export interface LegacySessionStorageLike {
  readonly getItem: (key: string) => string | null;
  readonly setItem: (key: string, value: string) => void;
  readonly removeItem?: (key: string) => void;
}

export interface CleanupLegacyQueuedEditStorageOptions {
  readonly scope: string;
  readonly deviceId: string;
  readonly recoveryStore?: LegacyRecoveryStoreLike | null;
  readonly sessionStorage?: LegacySessionStorageLike | null;
}

export interface CleanupLegacyQueuedEditStorageResult {
  readonly removedQueueEditIds: readonly string[];
  readonly removedFailedIds: readonly string[];
  readonly validFailedRecoveries: readonly Record<string, unknown>[];
}

// 用户要求（2026-12-09）：排队消息取回直接作为普通草稿，不再恢复受限排队编辑态；清理旧版残留 queue-edit 记录。（LP-0064 按 6072e9be6 恢复）
// 用户已明确移除“排队消息已在其他操作中完成”提示，启动恢复时顺手清理历史遗留记录，
// 恢复会话存储时只剔除该类历史记录，保留其他作用域的有效记录。（LP-0064 按 6072e9be6 恢复）
// 旧位置：assets/harness/features/composer/draft-restore.js:216,254-257,375-383 & drafts.js:339-370
export async function cleanupLegacyQueuedEditStorage(options: CleanupLegacyQueuedEditStorageOptions): Promise<CleanupLegacyQueuedEditStorageResult> {
  const { scope, deviceId, recoveryStore, sessionStorage } = options;
  const removedQueueEditIds: string[] = [];
  const removedFailedIds: string[] = [];
  const validById = new Map<string, Record<string, unknown>>();

  if (sessionStorage) {
    const raw = sessionStorage.getItem(LEGACY_FAILED_INPUTS_KEY);
    if (raw) {
      let parsed: unknown = null;
      try {
        parsed = JSON.parse(raw);
      } catch {
        parsed = null;
      }
      if (Array.isArray(parsed)) {
        let droppedLegacy = false;
        const retained: unknown[] = [];
        for (const record of parsed) {
          const rec = record && typeof record === "object" ? (record as Record<string, unknown>) : null;
          if (rec?.recoveryReason === "queue-edit-ended") {
            droppedLegacy = true;
            continue;
          }
          retained.push(record);
          if (
            rec &&
            typeof rec.id === "string" &&
            rec.deviceId === deviceId &&
            rec.recoveryScope === scope &&
            typeof (rec.draft as Record<string, unknown> | undefined)?.text === "string"
          ) {
            validById.set(rec.id, rec);
          }
        }
        if (droppedLegacy) {
          if (retained.length > 0) sessionStorage.setItem(LEGACY_FAILED_INPUTS_KEY, JSON.stringify(retained));
          else sessionStorage.removeItem?.(LEGACY_FAILED_INPUTS_KEY);
        }
      }
    }
  }

  if (recoveryStore && scope) {
    const rawLists =
      typeof recoveryStore.listMany === "function"
        ? await recoveryStore.listMany(scope, ["queue-edit", "failed"])
        : await Promise.all([recoveryStore.list(scope, "queue-edit"), recoveryStore.list(scope, "failed")]);
    const lists = Array.isArray(rawLists) ? rawLists : [];
    const savedQueueEdits: readonly LegacyRecoveryEntryLike[] = Array.isArray(lists[0]) ? lists[0] : [];
    const savedFailures: readonly LegacyRecoveryEntryLike[] = Array.isArray(lists[1]) ? lists[1] : [];

    for (const entry of savedQueueEdits) {
      if (!entry || typeof entry.id !== "string" || !entry.id) continue;
      removedQueueEditIds.push(entry.id);
      await recoveryStore.remove(scope, "queue-edit", entry.id);
    }

    for (const entry of savedFailures) {
      const rec = entry?.value && typeof entry.value === "object" ? entry.value : null;
      if (!rec || rec.deviceId !== deviceId || rec.recoveryScope !== scope) continue;
      if (rec.recoveryReason === "queue-edit-ended") {
        removedFailedIds.push(entry.id);
        await recoveryStore.remove(scope, "failed", entry.id);
        continue;
      }
      validById.set(entry.id, rec);
    }
  }

  return {
    removedQueueEditIds,
    removedFailedIds,
    validFailedRecoveries: Array.from(validById.values()),
  };
}

export interface PersistableTranscriptTurnLike {
  readonly id: string;
  readonly status?: unknown;
  readonly [key: string]: unknown;
}

export interface PersistableTranscriptSnapshotLike {
  readonly turns?: readonly PersistableTranscriptTurnLike[];
  readonly transcriptEvents?: readonly { readonly turnId?: string }[] | unknown;
  readonly [key: string]: unknown;
}

/**
 * OPT-032（阶段 4 · 4-4）：提取可持久化终态轮次（completed/failed/interrupted）展示快照载荷。
 * 保持纯对象引用过滤（O(turns.length)），不执行 JSON.stringify，供 stagePending 叠加层与空闲写盘共用。
 */
export function buildPersistableTranscriptPayload(snapshot: PersistableTranscriptSnapshotLike | null | undefined): Record<string, unknown> | null {
  if (!snapshot || !Array.isArray(snapshot.turns)) return null;
  const allTurns = snapshot.turns;
  const completed = allTurns.filter(turn => turn.status === "completed" || turn.status === "failed" || turn.status === "interrupted");
  if (completed.length === 0) return null;
  if (completed.length === allTurns.length) {
    return snapshot as unknown as Record<string, unknown>;
  }
  const completedIds = new Set(completed.map(turn => turn.id));
  const rawEvents = Array.isArray(snapshot.transcriptEvents) ? (snapshot.transcriptEvents as readonly { readonly turnId?: string }[]) : [];
  return {
    ...(snapshot as unknown as Record<string, unknown>),
    turns: completed,
    transcriptEvents: rawEvents.filter(event => typeof event?.turnId === "string" && completedIds.has(event.turnId)),
    followMessages: true,
    scrollTop: 0,
    anchor: null,
  };
}

export interface ScheduleIdleTranscriptPersistOptions {
  readonly run: () => void;
  readonly isForegroundBusy: () => boolean;
  readonly useCustomTimer: boolean;
  readonly setTimer: (callback: () => void, delayMs: number) => unknown;
  readonly clearTimer: (timerId: unknown) => void;
}

export interface ScheduledTranscriptPersistHandle {
  timer: unknown;
  readonly cancel: () => void;
}

/**
 * OPT-032（阶段 4 · 4-4）：将切出会话后的非紧急展示缓存序列化与 IndexedDB 写盘推迟到新会话首屏落稳后的空闲窗口。
 * - 自定义定时器单测（useCustomTimer=true）保持 60ms 探针并等待在途首读结束后执行，100% 兼容既有单测句柄断言；
 * - 真实浏览器环境先等待新会话在途读取完成 + 连续 2 帧 requestAnimationFrame 首屏绘制落地，再经 requestIdleCallback（回退 180ms 宏任务）执行，绝不抢占新会话首屏主线程。
 */
export function scheduleIdleTranscriptPersist(options: ScheduleIdleTranscriptPersistOptions): ScheduledTranscriptPersistHandle {
  const { run, isForegroundBusy, useCustomTimer, setTimer, clearTimer } = options;
  let cancelled = false;
  let rafId1: number | null = null;
  let rafId2: number | null = null;
  let idleId: number | null = null;
  let probes = 0;
  const maxBusyProbes = 30;

  const win =
    typeof globalThis !== "undefined"
      ? (globalThis as {
          readonly requestAnimationFrame?: (cb: () => void) => number;
          readonly cancelAnimationFrame?: (id: number) => void;
          readonly requestIdleCallback?: (cb: () => void, opts?: { readonly timeout?: number }) => number;
          readonly cancelIdleCallback?: (id: number) => void;
        })
      : {};

  const handle: ScheduledTranscriptPersistHandle = {
    timer: null,
    cancel: () => {
      if (cancelled) return;
      cancelled = true;
      if (handle.timer !== null && handle.timer !== undefined) {
        clearTimer(handle.timer);
        handle.timer = null;
      }
      if (rafId1 !== null && typeof win.cancelAnimationFrame === "function") {
        win.cancelAnimationFrame(rafId1);
        rafId1 = null;
      }
      if (rafId2 !== null && typeof win.cancelAnimationFrame === "function") {
        win.cancelAnimationFrame(rafId2);
        rafId2 = null;
      }
      if (idleId !== null && typeof win.cancelIdleCallback === "function") {
        win.cancelIdleCallback(idleId);
        idleId = null;
      }
    },
  };

  if (useCustomTimer) {
    const onCustomTimer = () => {
      handle.timer = null;
      if (cancelled) return;
      if (isForegroundBusy() && probes < maxBusyProbes) {
        probes += 1;
        handle.timer = setTimer(onCustomTimer, 60);
        return;
      }
      run();
    };
    handle.timer = setTimer(onCustomTimer, 60);
    return handle;
  }

  const dispatchIdleCommit = () => {
    if (cancelled) return;
    if (typeof win.requestIdleCallback === "function") {
      idleId = win.requestIdleCallback(
        () => {
          idleId = null;
          if (!cancelled) run();
        },
        { timeout: 1500 },
      );
      return;
    }
    handle.timer = setTimer(() => {
      handle.timer = null;
      if (!cancelled) run();
    }, 180);
  };

  const waitPostFirstPaint = () => {
    if (cancelled) return;
    const reqRaf = win.requestAnimationFrame;
    if (typeof reqRaf === "function") {
      rafId1 = reqRaf(() => {
        rafId1 = null;
        if (cancelled) return;
        rafId2 = reqRaf(() => {
          rafId2 = null;
          if (cancelled) return;
          handle.timer = setTimer(() => {
            handle.timer = null;
            dispatchIdleCommit();
          }, 120);
        });
      });
      return;
    }
    dispatchIdleCommit();
  };

  const pollUntilForegroundSettled = () => {
    handle.timer = null;
    if (cancelled) return;
    if (isForegroundBusy() && probes < maxBusyProbes) {
      probes += 1;
      handle.timer = setTimer(pollUntilForegroundSettled, 80);
      return;
    }
    waitPostFirstPaint();
  };

  handle.timer = setTimer(pollUntilForegroundSettled, 80);
  return handle;
}
