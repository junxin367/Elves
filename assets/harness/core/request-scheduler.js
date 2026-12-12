// 统一前端请求优先级调度器与在途只读去重：
// - P0（核心读取 thread/history/turnIndex/turnsAround/hydrateOutput、用户主动写操作、会话鉴权/回执）：直通不排队，且在途时暂停低优 P2/P3 新派发让路；
// - P1（当前会话必要辅助：定时消息、权限、模型、队列、Fast）：核心之后派发；
// - P2（界面辅助：关联会话、open-in、skills、侧栏、统计、额度）：HTTP 降级路径限并发 <= 2（侧边 iframe <= 1）；
// - P3（后台低优与轮询）：空闲时派发；
// - 同源多 iframe 经 window.top 共享并发计数，防止多标签叠加挤爆 HTTP/1.1 6 连接池；
// - 同参数无副作用只读请求在途去重，支持多调用方各自独立 AbortSignal（仅全员取消才中止底层请求）。

export const REQUEST_PRIORITY = Object.freeze({
  P0: 0,
  P1: 1,
  P2: 2,
  P3: 3,
});

const P0_PATHS = new Set([
  "/api/read/thread",
  "/api/read/history",
  "/api/read/turnIndex",
  "/api/read/turnsAround",
  "/api/read/hydrateOutput",
  "/api/session",
]);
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
const P3_PATHS = new Set([
  "/api/read/sidePresence",
  "/api/read/backgroundTasks",
  "/api/read/backgroundTaskRecords",
  "/api/read/notifications",
]);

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

function abortError(reason) {
  if (reason instanceof Error) return reason;
  if (typeof DOMException === "function") return new DOMException(String(reason || "请求已取消"), "AbortError");
  return Object.assign(new Error(String(reason || "请求已取消")), { name: "AbortError" });
}

function attachHostSchedulerMethods(coord) {
  coord.drain = () => drainQueue(coord);
  coord.clearYield = () => {
    if (coord.yieldTimer != null) {
      clearTimeout(coord.yieldTimer);
      coord.yieldTimer = null;
    }
  };
  coord.scheduleYield = delayMs => {
    if (coord.yieldTimer != null) return;
    coord.yieldTimer = setTimeout(() => {
      coord.yieldTimer = null;
      drainQueue(coord);
    }, delayMs);
  };
}

function createSharedCoordinator(hostWindow = null) {
  const coord = {
    hostWindow,
    p0Active: 0,
    auxActive: 0,
    sideAuxActive: 0,
    yieldUntil: 0,
    queue: [],
    yieldTimer: null,
    mutationEpoch: 0,
    drain: null,
    clearYield: null,
    scheduleYield: null,
  };
  if (!hostWindow || hostWindow === (globalThis.window || globalThis)) {
    attachHostSchedulerMethods(coord);
  }
  return coord;
}

const localCoordinator = createSharedCoordinator(globalThis.window || globalThis);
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

function getCoordinator() {
  try {
    const top = globalThis.window?.top;
    if (top && top !== globalThis.window && top.location?.origin === globalThis.location?.origin) {
      if (!top.__elvesHttpScheduler) top.__elvesHttpScheduler = createSharedCoordinator(top);
      return top.__elvesHttpScheduler;
    }
  } catch {
    // 跨域或受限沙箱环境自动退回本窗口独立调度器。
  }
  if (globalThis.window) {
    if (!globalThis.window.__elvesHttpScheduler) {
      globalThis.window.__elvesHttpScheduler = localCoordinator;
    } else if (!globalThis.window.__elvesHttpScheduler.scheduleYield) {
      // 主窗口接管由子 iframe 先行初始化的 coordinator，确保 yieldTimer 闭包常驻主窗口 realm。
      attachHostSchedulerMethods(globalThis.window.__elvesHttpScheduler);
    }
    return globalThis.window.__elvesHttpScheduler;
  }
  return localCoordinator;
}

export function getReadMutationEpoch() {
  return getCoordinator().mutationEpoch || 0;
}

export function bumpReadMutationEpoch() {
  const coord = getCoordinator();
  coord.mutationEpoch = (coord.mutationEpoch || 0) + 1;
  return coord.mutationEpoch;
}

function clearYieldTimer(coord) {
  if (typeof coord.clearYield === "function") {
    try {
      coord.clearYield();
      return;
    } catch {}
  }
  if (coord.yieldTimer != null) {
    const timerHost = coord.hostWindow || globalThis;
    try {
      timerHost.clearTimeout(coord.yieldTimer);
    } catch {
      clearTimeout(coord.yieldTimer);
    }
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
      if (entry.canceled || entry.granted || isWindowClosed(entry.ownerWindow)) {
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
        // 所属 iframe 上下文若已释放，立即回退占用的并发计数防止槽位永久泄漏。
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
      // 优先通过宿主窗口（window.top）安装的 scheduleYield 回调挂定时器，避免子 iframe 闭包滞留或被回收。
      if (typeof coord.scheduleYield === "function") {
        coord.scheduleYield(delayMs);
      } else {
        const timerHost = coord.hostWindow || globalThis;
        const schedule = typeof timerHost?.setTimeout === "function" ? timerHost.setTimeout.bind(timerHost) : setTimeout;
        coord.yieldTimer = schedule(() => {
          coord.yieldTimer = null;
          (coord.drain || (() => drainQueue(coord)))();
        }, delayMs);
      }
    }
  } else {
    clearYieldTimer(coord);
  }
}

function trackRelease(release) {
  let called = false;
  // 必须将带 called 幂等守卫的包装函数本身存入 localActiveReleases，
  // 防止 pagehide 强回收与在途请求 finally { releaseSlot() } 双重扣减跨 iframe 共享并发计数。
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
  const coord = getCoordinator();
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
  // 侧边 iframe 被销毁或整页离开时强制归还本窗口占用的共享并发槽位与排队项，避免拖死主窗口调度；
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

function acquireHttpSlot({ priority, signal, isSidePanel, slotHandle = null }) {
  if (signal?.aborted) return Promise.reject(abortError(signal.reason));
  if (localWindowUnloading || localWindowUnloaded || isWindowClosed(globalThis.window)) {
    return Promise.reject(abortError("窗口已卸载"));
  }
  const coord = getCoordinator();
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
  const canStartNow =
    !(yieldingForP0 && priority >= REQUEST_PRIORITY.P2) && coord.auxActive < 2 && (!isSidePanel || coord.sideAuxActive < 1);
  if (canStartNow) {
    coord.auxActive++;
    if (isSidePanel) coord.sideAuxActive++;
    return Promise.resolve(
      trackRelease(() => {
        coord.auxActive = Math.max(0, coord.auxActive - 1);
        if (isSidePanel) coord.sideAuxActive = Math.max(0, coord.sideAuxActive - 1);
        drainQueue(coord);
      }),
    );
  }
  return new Promise((resolve, reject) => {
    const entry = {
      priority,
      isSidePanel: !!isSidePanel,
      ownerWindow: globalThis.window || null,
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
        coord.auxActive = Math.max(0, coord.auxActive - 1);
        if (isSidePanel) coord.sideAuxActive = Math.max(0, coord.sideAuxActive - 1);
        drainQueue(coord);
        reject(abortError(signal.reason));
        return;
      }
      resolve(
        trackRelease(() => {
          coord.auxActive = Math.max(0, coord.auxActive - 1);
          if (isSidePanel) coord.sideAuxActive = Math.max(0, coord.sideAuxActive - 1);
          drainQueue(coord);
        }),
      );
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
  for (const coord of new Set([localCoordinator, getCoordinator()])) {
    clearYieldTimer(coord);
    coord.p0Active = 0;
    coord.auxActive = 0;
    coord.sideAuxActive = 0;
    coord.yieldUntil = 0;
    coord.mutationEpoch = 0;
    coord.queue.length = 0;
  }
}
