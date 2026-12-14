// 统一前端请求优先级调度器与在途只读去重：
// - P0（核心读取 thread/history/turnIndex/turnsAround/hydrateOutput、用户主动写操作、会话鉴权/回执）：直通不排队，且在途时暂停低优 P2/P3 新派发让路；
// - P1（当前会话必要辅助：定时消息、权限、模型、队列、Fast）：核心之后派发；
// - P2（界面辅助：关联会话、open-in、skills、侧栏、统计、额度）：HTTP 辅助请求总并发 <= 2（侧边面板合计 <= 1）；
// - P3（后台低优与轮询）：空闲时派发；
// - 同参数无副作用只读请求在途去重，支持多调用方各自独立 AbortSignal（仅全员取消才中止底层请求）。

import { abortError } from "../channels.js";

export const REQUEST_PRIORITY = Object.freeze({
  P0: 0,
  P1: 1,
  P2: 2,
  P3: 3,
});

const P0_PATHS = new Set(["/api/read/thread", "/api/read/history", "/api/read/turnIndex", "/api/read/turnsAround", "/api/read/hydrateOutput", "/api/session"]);
const P1_PATHS = new Set([
  "/api/read/scheduledMessages",
  "/api/read/scheduledMessage",
  "/api/settings/permissions",
  "/api/read/models",
  "/api/read/fast",
  "/api/read/queue",
  "/api/read/queueEdit",
  "/api/read/sendState",
  "/api/read/newSessionDefaults",
]);
const P3_PATHS = new Set(["/api/read/sidePresence", "/api/read/backgroundTasks", "/api/read/backgroundTaskRecords", "/api/read/notifications"]);

export function classifyApiPriority(path, { resourcePriority = "foreground" } = {}) {
  if (P0_PATHS.has(path) || path.startsWith("/api/action/") || path.startsWith("/api/receipts/")) {
    return REQUEST_PRIORITY.P0;
  }
  if (resourcePriority === "background" || P3_PATHS.has(path)) {
    return REQUEST_PRIORITY.P3;
  }
  if (P1_PATHS.has(path)) {
    return REQUEST_PRIORITY.P1;
  }
  return REQUEST_PRIORITY.P2;
}

// 主会话、侧边会话与子智能体共用当前文档的模块实例，不向其他窗口共享计数或定时器。
const localCoordinator = {
  p0Active: 0,
  auxActive: 0,
  sideAuxActive: 0,
  yieldUntil: 0,
  queue: [],
  yieldTimer: null,
  mutationEpoch: 0,
};
const inFlightReads = new Map();
const localActiveReleases = new Set();
const localPendingEntries = new Set();
// 同一 AbortSignal 允许被多个并发请求复用：按 Set 挂载每个请求的 promoter，清理时只移除自身。
const signalPromoters = new WeakMap();

function registerSignalPromoters(signals, promoter) {
  for (const item of signals) {
    let set = signalPromoters.get(item);
    if (!set) {
      set = new Set();
      signalPromoters.set(item, set);
    }
    set.add(promoter);
  }
  return () => {
    for (const item of signals) {
      const set = signalPromoters.get(item);
      if (!set) continue;
      set.delete(promoter);
      if (set.size === 0) signalPromoters.delete(item);
    }
  };
}

export function promoteScheduledSignal(signal, nextPriority) {
  if (!signal || !Number.isInteger(nextPriority)) return;
  const set = signalPromoters.get(signal);
  if (!set) return;
  for (const promoter of [...set]) promoter.promote(nextPriority);
}

export function getReadMutationEpoch() {
  return localCoordinator.mutationEpoch;
}

export function bumpReadMutationEpoch() {
  return ++localCoordinator.mutationEpoch;
}

function clearYieldTimer(coord) {
  if (coord.yieldTimer != null) {
    clearTimeout(coord.yieldTimer);
    coord.yieldTimer = null;
  }
}

function isWindowClosed(win) {
  if (!win) return false;
  try {
    return Boolean(win.closed);
  } catch {
    return true;
  }
}

function insertQueueEntrySorted(coord, entry) {
  // 按优先级升序插入（P1 优先于 P2 优先于 P3），保持同优先级 FIFO。
  let insertAt = coord.queue.length;
  for (let i = 0; i < coord.queue.length; i++) {
    if (coord.queue[i].priority > entry.priority) {
      insertAt = i;
      break;
    }
  }
  coord.queue.splice(insertAt, 0, entry);
}

function drainQueue(coord) {
  if (!coord.queue.length) {
    clearYieldTimer(coord);
    return;
  }
  const now = Date.now();
  const yieldingForP0 = coord.p0Active > 0 && now < coord.yieldUntil;
  let progressed = true;
  while (progressed && coord.queue.length) {
    progressed = false;
    for (let i = 0; i < coord.queue.length; i++) {
      const entry = coord.queue[i];
      if (entry.canceled || entry.granted) {
        coord.queue.splice(i, 1);
        progressed = true;
        break;
      }
      if (yieldingForP0 && entry.priority >= REQUEST_PRIORITY.P2) continue;
      if (coord.auxActive >= 2) break;
      if (entry.isSidePanel && coord.sideAuxActive >= 1) continue;
      coord.queue.splice(i, 1);
      entry.granted = true;
      coord.auxActive++;
      if (entry.isSidePanel) coord.sideAuxActive++;
      try {
        entry.grant();
      } catch {
        // 请求交接失败时归还计数，避免阻塞后续排队请求。
        coord.auxActive = Math.max(0, coord.auxActive - 1);
        if (entry.isSidePanel) coord.sideAuxActive = Math.max(0, coord.sideAuxActive - 1);
      }
      progressed = true;
      break;
    }
  }
  if (yieldingForP0 && coord.queue.some(item => !item.canceled && !item.granted && item.priority >= REQUEST_PRIORITY.P2)) {
    if (coord.yieldTimer == null) {
      const delayMs = Math.max(10, coord.yieldUntil - Date.now());
      coord.yieldTimer = setTimeout(() => {
        coord.yieldTimer = null;
        drainQueue(coord);
      }, delayMs);
    }
  } else {
    clearYieldTimer(coord);
  }
}

function trackRelease(release) {
  let called = false;
  // 必须将带 called 幂等守卫的包装函数本身存入 localActiveReleases，
  // 防止 pagehide 强回收与在途请求 finally { releaseSlot() } 重复扣减同一槽位。
  const guarded = () => {
    if (called) return;
    called = true;
    localActiveReleases.delete(guarded);
    release();
  };
  localActiveReleases.add(guarded);
  return guarded;
}

let localWindowUnloading = false;
let localWindowUnloaded = false;

function releaseLocalWindowResources() {
  localWindowUnloading = true;
  const coord = localCoordinator;
  for (const entry of [...localPendingEntries]) {
    localPendingEntries.delete(entry);
    entry.canceled = true;
    const index = coord.queue.indexOf(entry);
    if (index >= 0) coord.queue.splice(index, 1);
    try {
      entry.cancelSilent?.();
    } catch {}
  }
  for (const release of [...localActiveReleases]) {
    localActiveReleases.delete(release);
    try {
      release();
    } catch {}
  }
  for (const [key, shared] of [...inFlightReads]) {
    inFlightReads.delete(key);
    try {
      shared.controller?.abort(abortError("窗口已卸载"));
    } catch {}
  }
  drainQueue(coord);
}

if (typeof globalThis.window?.addEventListener === "function") {
  // 整页离开时归还本页并发槽位并取消排队请求；
  // 同步支持移动浏览器/WebView 的 pagehide → visibilitychange(hidden=false) 与 pageshow 回前台恢复路径，
  // 仅真正 unload 后的窗口保持永久拒收。
  globalThis.window.addEventListener("pagehide", releaseLocalWindowResources);
  globalThis.window.addEventListener("unload", () => {
    localWindowUnloaded = true;
    releaseLocalWindowResources();
  });
  globalThis.window.addEventListener("pageshow", () => {
    localWindowUnloading = false;
    localWindowUnloaded = false;
  });
}
if (typeof globalThis.document?.addEventListener === "function") {
  globalThis.document.addEventListener("visibilitychange", () => {
    if (!globalThis.document.hidden && !localWindowUnloaded && !isWindowClosed(globalThis.window)) {
      localWindowUnloading = false;
    }
  });
}

export function releaseAuxSlot(coord, isSidePanel) {
  coord.auxActive = Math.max(0, coord.auxActive - 1);
  if (isSidePanel) coord.sideAuxActive = Math.max(0, coord.sideAuxActive - 1);
  drainQueue(coord);
}

function acquireHttpSlot({ priority, signal, isSidePanel, slotHandle = null }) {
  if (signal?.aborted) return Promise.reject(abortError(signal.reason));
  if (localWindowUnloading || localWindowUnloaded || isWindowClosed(globalThis.window)) {
    return Promise.reject(abortError("窗口已卸载"));
  }
  const coord = localCoordinator;
  const grantP0Release = () => {
    coord.p0Active++;
    // P0 发出后的 250ms 内让 P2/P3 HTTP 辅助请求短暂让路，避免抢占核心切会话首包连接。
    coord.yieldUntil = Date.now() + 250;
    return trackRelease(() => {
      coord.p0Active = Math.max(0, coord.p0Active - 1);
      if (coord.p0Active === 0) coord.yieldUntil = 0;
      drainQueue(coord);
    });
  };
  if (priority === REQUEST_PRIORITY.P0) {
    return Promise.resolve(grantP0Release());
  }
  const now = Date.now();
  const yieldingForP0 = coord.p0Active > 0 && now < coord.yieldUntil;
  const canStartNow = !(yieldingForP0 && priority >= REQUEST_PRIORITY.P2) && coord.auxActive < 2 && (!isSidePanel || coord.sideAuxActive < 1);
  if (canStartNow) {
    coord.auxActive++;
    if (isSidePanel) coord.sideAuxActive++;
    return Promise.resolve(trackRelease(() => releaseAuxSlot(coord, isSidePanel)));
  }
  return new Promise((resolve, reject) => {
    const entry = {
      priority,
      isSidePanel: !!isSidePanel,
      canceled: false,
      granted: false,
      grant: null,
      cancelSilent: null,
    };
    const cleanupPending = () => {
      localPendingEntries.delete(entry);
      if (slotHandle?.promote) slotHandle.promote = null;
      signal?.removeEventListener("abort", onAbort);
    };
    const onAbort = () => {
      if (entry.canceled || entry.granted) return;
      entry.canceled = true;
      cleanupPending();
      const index = coord.queue.indexOf(entry);
      if (index >= 0) coord.queue.splice(index, 1);
      reject(abortError(signal?.reason));
      drainQueue(coord);
    };
    entry.cancelSilent = () => {
      cleanupPending();
      reject(abortError("窗口已卸载"));
    };
    entry.grant = () => {
      cleanupPending();
      if (signal?.aborted) {
        releaseAuxSlot(coord, isSidePanel);
        reject(abortError(signal.reason));
        return;
      }
      resolve(trackRelease(() => releaseAuxSlot(coord, isSidePanel)));
    };
    if (slotHandle) {
      slotHandle.promote = nextPriority => {
        if (entry.canceled || entry.granted || nextPriority >= entry.priority) return;
        entry.priority = nextPriority;
        const idx = coord.queue.indexOf(entry);
        if (idx >= 0) coord.queue.splice(idx, 1);
        if (nextPriority === REQUEST_PRIORITY.P0) {
          entry.granted = true;
          cleanupPending();
          if (signal?.aborted) {
            reject(abortError(signal.reason));
            drainQueue(coord);
            return;
          }
          resolve(grantP0Release());
          return;
        }
        insertQueueEntrySorted(coord, entry);
        drainQueue(coord);
      };
    }
    localPendingEntries.add(entry);
    signal?.addEventListener("abort", onAbort, { once: true });
    insertQueueEntrySorted(coord, entry);
    drainQueue(coord);
  });
}

function cloneReadPayload(value) {
  if (value === null || typeof value !== "object") return value;
  if (typeof structuredClone === "function") {
    try {
      return structuredClone(value);
    } catch {}
  }
  try {
    return JSON.parse(JSON.stringify(value));
  } catch {
    return value;
  }
}

/**
 * 统一在途去重 + 按需 HTTP 并发槽位调度：
 * - 传入 `dedupeKey` 时，相同参数的无副作用只读请求在途共享同一次底层执行，各调用方独立 AbortSignal；
 * - 若后续更高优先级调用方命中在途去重，会立即提升排队中的槽位优先级（含 P0 直通）；
 * - 多订阅方命中同一在途结果时自动隔离深拷贝，避免一方原地改写返回对象污染其他调用方；
 * - `run(sharedSignal, acquireSlot)` 自行决定是否走 WS 快车道（不占用 HTTP 槽位），或在走 HTTP 前调用 `await acquireSlot()`。
 */
function invokeSync(fn) {
  try {
    return Promise.resolve(fn());
  } catch (error) {
    return Promise.reject(error);
  }
}

export function runScheduledRequest({ priority, dedupeKey = null, signal = null, callerSignal = null, isSidePanel = false, run }) {
  if (signal?.aborted) return Promise.reject(abortError(signal.reason));
  const trackedSignals = [signal, callerSignal].filter((item, index, arr) => item && arr.indexOf(item) === index);
  if (!dedupeKey) {
    const slotHandle = { priority, promote: null };
    const promoter = {
      promote(nextPriority) {
        if (nextPriority < slotHandle.priority) {
          slotHandle.priority = nextPriority;
          slotHandle.promote?.(nextPriority);
        }
      },
    };
    const clearSignalPromoters = registerSignalPromoters(trackedSignals, promoter);
    return invokeSync(() =>
      run(signal, () =>
        acquireHttpSlot({
          priority: slotHandle.priority,
          signal,
          isSidePanel,
          slotHandle,
        }),
      ),
    ).finally(clearSignalPromoters);
  }
  let shared = inFlightReads.get(dedupeKey);
  const created = !shared;
  if (created) {
    const controller = typeof AbortController === "function" ? new AbortController() : null;
    shared = {
      controller,
      subscribers: new Set(),
      priority,
      slotHandle: { promote: null },
      settled: false,
      promise: null,
    };
    inFlightReads.set(dedupeKey, shared);
  } else if (priority < shared.priority) {
    shared.priority = priority;
    shared.slotHandle?.promote?.(priority);
  }
  const sharedPromoter = {
    promote(nextPriority) {
      if (nextPriority < shared.priority) {
        shared.priority = nextPriority;
        shared.slotHandle?.promote?.(nextPriority);
      }
    },
  };
  const clearSignalPromoters = registerSignalPromoters(trackedSignals, sharedPromoter);
  let subscriber;
  const callerPromise = new Promise((resolve, reject) => {
    subscriber = { resolve, reject, signal, onAbort: null, clearPromoters: clearSignalPromoters, settled: false };
    const onAbort = () => {
      if (subscriber.settled) return;
      subscriber.settled = true;
      clearSignalPromoters();
      shared.subscribers.delete(subscriber);
      if (shared.subscribers.size === 0 && inFlightReads.get(dedupeKey) === shared) {
        inFlightReads.delete(dedupeKey);
        shared.controller?.abort(signal?.reason);
      }
      reject(abortError(signal?.reason));
    };
    subscriber.onAbort = onAbort;
    shared.subscribers.add(subscriber);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
  if (created) {
    // 必须先完成首位订阅方与 abort 监听挂载，再同步启动 run()，确保同步取消/异常能正确回收。
    const target = shared;
    target.promise = invokeSync(() =>
      run(target.controller?.signal || null, () =>
        acquireHttpSlot({
          priority: target.priority,
          signal: target.controller?.signal || null,
          isSidePanel,
          slotHandle: target.slotHandle,
        }),
      ),
    );
    target.promise.then(
      value => {
        target.settled = true;
        if (inFlightReads.get(dedupeKey) === target) inFlightReads.delete(dedupeKey);
        const activeSubs = [...target.subscribers].filter(item => !item.settled);
        target.subscribers.clear();
        const needsIsolation = activeSubs.length > 1;
        for (let i = 0; i < activeSubs.length; i++) {
          const item = activeSubs[i];
          item.settled = true;
          item.clearPromoters?.();
          if (item.signal && item.onAbort) item.signal.removeEventListener("abort", item.onAbort);
          // 同步循环内在任一订阅方 microtask 执行前完成深拷贝，彻底阻断原地修改污染。
          item.resolve(needsIsolation && i > 0 ? cloneReadPayload(value) : value);
        }
      },
      error => {
        target.settled = true;
        if (inFlightReads.get(dedupeKey) === target) inFlightReads.delete(dedupeKey);
        const activeSubs = [...target.subscribers].filter(item => !item.settled);
        target.subscribers.clear();
        for (const item of activeSubs) {
          item.settled = true;
          item.clearPromoters?.();
          if (item.signal && item.onAbort) item.signal.removeEventListener("abort", item.onAbort);
          item.reject(error);
        }
      },
    );
  }
  return callerPromise;
}

export function resetRequestSchedulerForTests() {
  localWindowUnloading = false;
  localWindowUnloaded = false;
  inFlightReads.clear();
  localActiveReleases.clear();
  localPendingEntries.clear();
  clearYieldTimer(localCoordinator);
  localCoordinator.p0Active = 0;
  localCoordinator.auxActive = 0;
  localCoordinator.sideAuxActive = 0;
  localCoordinator.yieldUntil = 0;
  localCoordinator.mutationEpoch = 0;
  localCoordinator.queue.length = 0;
}
