import { createChannelEventStream, observeChannelConfiguration, setReadOverWsBridge } from "./channels.js";
import { newDiagnosticRequestId, recordDiagnostic } from "./diagnostics.js";

let sharedWorkerFailed = false;

const READY_STATE = {
  CONNECTING: 0,
  OPEN: 1,
  CLOSED: 2,
};
// 启动握手超时（10s = 2 个 WATCH_INTERVAL 周期）：SharedWorker 收到 subscribe 后应同步回发 ready，
// 若 10s 内无任何握手响应即判定 Worker 假死并自动降级直连 WebSocket，避免卡在“连接中断”。
const WORKER_START_TIMEOUT = 10000;
const WORKER_RESPONSE_TIMEOUT = 90000;
const WATCH_INTERVAL = 5000;
const TIMER_SUSPENSION = 30000;
const RESUME_GRACE = 20000;
const WORKER_OFFLINE_DEBOUNCE_MS = 1200;

// 在静态导入期抢先记录页面切回可见代次（早于 page-lifecycle / side-panel 等业务监听），
// 确保 SharedWorker 模式下回前台首个同步读请求必先通过 MessagePort FIFO 投递 { type: "resume" } 再投递 { type: "rpc" }。
let visibleResumeVersion = 0;
if (typeof globalThis.document?.addEventListener === "function") {
  globalThis.document.addEventListener("visibilitychange", () => {
    if (!globalThis.document?.hidden) visibleResumeVersion++;
  });
}

export function sharedEventsAvailable() {
  return !sharedWorkerFailed && typeof SharedWorker === "function";
}

function sharedStream() {
  // 升级 SharedWorker 实例名为 v4 以彻底隔离不支持 6 字节二进制 gzip 帧的旧 worker；
  // 同时配合 ready.rpc 能力协商做双保险，防止升级过渡期多标签页并存时读请求挂死。
  const worker = new SharedWorker("/events-worker.js", { name: "elves-events-v4", type: "module" });
  const port = worker.port;
  let readyState = READY_STATE.CONNECTING;
  let closed = false;
  let fallback = null;
  let watchTimer = null;
  let offlineTimer = null;
  let explicitOffline = false;
  let explicitOfflineAt = 0;
  let explicitOnlineOverride = false;
  let explicitOnlineOverrideAt = 0;
  let workerReady = false;
  let workerRpcSupported = false;
  let workerNetworkChangeSupported = false;
  let workerContinuousCursor = false;
  let lastResumeVersion = visibleResumeVersion;
  let syncedChannelConfig = false;
  const stopConfiguration = observeChannelConfiguration((channels, meta) => {
    // 冷启动尚未完成 /api/channels 发现前不向 SharedWorker 推 null，避免拆掉主页面正在使用的次通道 WS；
    // 若本窗口曾同步过配置，或显式调用了 clearRemoteChannels()（含冷启动即遇 401/登出），则以 explicitClear 清空。
    if (!channels) {
      if (!syncedChannelConfig && !meta?.explicitClear) return;
      syncedChannelConfig = false;
      try {
        port.postMessage({ type: "channels", channels: null, explicitClear: true });
      } catch {}
      return;
    }
    syncedChannelConfig = true;
    try {
      port.postMessage({ type: "channels", channels });
    } catch {}
  });
  let startedAt = Date.now();
  let lastActivityAt = startedAt;
  let lastRemoteEventAt = 0;
  let lastWatchAt = startedAt;
  let lastPingAt = startedAt;
  let graceUntil = 0;
  let online = navigator.onLine !== false;
  // 记录因后台隐藏或离线暂停看门狗的起始时刻：恢复时仅补偿实际暂停时长，
  // 禁止在前台持续在线状态下（如 15s startConnectionPoll 周期触发 resume-open）重置 startedAt 或推迟 graceUntil。
  let pausedAt = !document.hidden && online ? 0 : startedAt;
  let errorReported = false;
  const pendingRpcs = new Map();
  let rpcSequence = 0;
  const makeAbortError = reason =>
    reason instanceof Error
      ? reason
      : typeof DOMException === "function"
        ? new DOMException(String(reason || "请求已取消"), "AbortError")
        : Object.assign(new Error(String(reason || "请求已取消")), { name: "AbortError" });
  const rejectPendingRpcs = (reason, { cancelInWorker = false } = {}) => {
    if (!pendingRpcs.size) return;
    const error = Object.assign(new Error(reason || "SharedWorker WS 读通道已断开"), { wsTransportUnavailable: true });
    const items = [...pendingRpcs.entries()];
    pendingRpcs.clear();
    for (const [id, item] of items) {
      if (cancelInWorker) {
        try {
          port.postMessage({ type: "rpcCancel", id });
        } catch {}
      }
      if (item.signal && item.onAbort) item.signal.removeEventListener("abort", item.onAbort);
      item.reject(error);
    }
  };
  // PC / WebView2 / 侧边 iframe 在 SharedWorker 模式下通过 MessagePort 复用单一 /api/events/ws 承载只读查询，
  // 断连、离线（含离线防抖期）或回落直连时立即撤销桥接并把在途请求平滑回落 HTTP。
  const unregisterRpcBridge = setReadOverWsBridge((action, payload, signal) => {
    if (closed || fallback || !online || offlineTimer != null || !workerRpcSupported || readyState !== READY_STATE.OPEN) {
      return Promise.resolve(null);
    }
    if (signal?.aborted) return Promise.reject(makeAbortError(signal.reason));
    if (visibleResumeVersion > lastResumeVersion) {
      lastResumeVersion = visibleResumeVersion;
      const resumeNow = Date.now();
      pausedAt = 0;
      graceUntil = Math.max(graceUntil, resumeNow + RESUME_GRACE);
      lastWatchAt = resumeNow;
      try {
        port.postMessage({ type: "resume", online });
      } catch {}
    }
    const id = `w${++rpcSequence}-${Date.now().toString(36)}`;
    return new Promise((resolve, reject) => {
      const record = { resolve, reject, signal, onAbort: null };
      const onAbort = () => {
        if (!pendingRpcs.delete(id)) return;
        try {
          port.postMessage({ type: "rpcCancel", id });
        } catch {}
        reject(makeAbortError(signal?.reason));
      };
      record.onAbort = onAbort;
      pendingRpcs.set(id, record);
      signal?.addEventListener("abort", onAbort, { once: true });
      try {
        port.postMessage({
          type: "rpc",
          id,
          action,
          payload: payload && typeof payload === "object" ? payload : {},
        });
      } catch (error) {
        pendingRpcs.delete(id);
        if (signal) signal.removeEventListener("abort", onAbort);
        resolve(null);
        fail(error);
      }
    });
  });
  const requestId = newDiagnosticRequestId("worker");
  const diagnostic = (name, fields = {}) =>
    recordDiagnostic(name, {
      requestId,
      readyState,
      visible: !document.hidden,
      online: navigator.onLine !== false,
      ...fields,
    });
  diagnostic("worker.create", { phase: "create" });
  const pauseWatch = (now = Date.now()) => {
    clearTimeout(watchTimer);
    watchTimer = null;
    if (!pausedAt) pausedAt = now;
  };
  const resumeWatch = (now = Date.now()) => {
    // 仅在看门狗确实经历过隐藏/离线暂停时补偿时间：
    // - 未完成 ready 握手时，只把实际暂停时长顺延到 startedAt，不把前台累计等待归零；
    // - 已 ready 时，仅从暂停恢复给一次 RESUME_GRACE，防止前台在线期间被 15s 轮询反复续命导致 90s 失联降级饿死。
    if (pausedAt) {
      const pausedMs = Math.max(0, now - pausedAt);
      pausedAt = 0;
      if (!workerReady) startedAt += pausedMs;
      else graceUntil = Math.max(graceUntil, now + RESUME_GRACE);
    }
    lastWatchAt = now;
    if (!closed && !fallback && !document.hidden && online && watchTimer === null) {
      watchTimer = setTimeout(watch, WATCH_INTERVAL);
    }
  };
  const enterOffline = (reason = "offline") => {
    if (closed || fallback) return;
    if (offlineTimer != null) {
      clearTimeout(offlineTimer);
      offlineTimer = null;
    }
    online = false;
    pauseWatch();
    readyState = READY_STATE.CONNECTING;
    workerContinuousCursor = false;
    rejectPendingRpcs("网络已离线", { cancelInWorker: true });
    post({ type: "network", online: false });
    reportError({ type: "error", reason });
  };
  const scheduleOffline = (reason = "offline", { explicit = false } = {}) => {
    if (closed || fallback) return;
    if (explicit) explicitOffline = true;
    stream.onfluctuation?.({ reason });
    if (offlineTimer != null) return;
    offlineTimer = setTimeout(() => {
      offlineTimer = null;
      if (closed || fallback) return;
      if (!explicitOffline && navigator.onLine !== false) {
        stream.noteNetworkChange({ reason: "online", online: true });
        return;
      }
      enterOffline(reason);
    }, WORKER_OFFLINE_DEBOUNCE_MS);
  };
  const stream = {
    get transport() {
      return fallback ? "fallback" : "shared-worker";
    },
    onopen: null,
    onmessage: null,
    onerror: null,
    onfluctuation: null,
    get readyState() {
      return fallback ? fallback.readyState : readyState;
    },
    get lastActivityAt() {
      return fallback ? fallback.lastActivityAt || 0 : readyState === READY_STATE.OPEN ? lastRemoteEventAt : 0;
    },
    get hasContinuousCursor() {
      return fallback ? fallback.hasContinuousCursor === true : workerContinuousCursor;
    },
    noteNetworkChange(options = {}) {
      if (closed) return;
      if (fallback) {
        fallback.noteNetworkChange?.(options);
        return;
      }
      const requestedOffline = options.online === false || (options.online === undefined && navigator.onLine === false);
      if (requestedOffline) {
        explicitOnlineOverride = false;
        explicitOnlineOverrideAt = 0;
        const isExplicit = options.online === false && options.explicit !== false;
        if (isExplicit) {
          explicitOffline = true;
          explicitOfflineAt = Date.now();
        }
        if (options.immediate === true) {
          enterOffline(options.reason || "offline");
        } else {
          scheduleOffline(options.reason || "offline", { explicit: isExplicit });
        }
        return;
      }
      // 仍处于离线防抖或显式原生离线且非权威/已证实恢复（如 15s 轮询或未经 HTTP 证实的 manual）时，
      // 保留防抖落地与显式离线，绝不误清计时器或写脏 explicitOnlineOverride 引发纯离线无限重连。
      if (
        (options.reason === "poll" || options.reason === "manual") &&
        (explicitOffline || (offlineTimer != null && navigator.onLine === false))
      ) {
        return;
      }
      explicitOffline = false;
      explicitOfflineAt = 0;
      if (navigator.onLine === false && ["online", "route-change", "resume-open"].includes(options.reason || "route-change")) {
        explicitOnlineOverride = true;
        explicitOnlineOverrideAt = Date.now();
      } else if (navigator.onLine !== false) {
        explicitOnlineOverride = false;
        explicitOnlineOverrideAt = 0;
      }
      if (offlineTimer != null) {
        clearTimeout(offlineTimer);
        offlineTimer = null;
      }
      lastResumeVersion = Math.max(lastResumeVersion, visibleResumeVersion);
      online = true;
      const now = Date.now();
      // 前台在线状态下（pausedAt === 0）收到 15s 轮询/恢复探测触发的 noteNetworkChange，绝不重置 startedAt 或推迟 graceUntil，
      // 防止假死 SharedWorker 被周期性 resume-open 永久续命而无法降级到直连 WebSocket。
      resumeWatch(now);
      if (!workerReady) {
        // 尚未收到 Worker 的 ready 握手时补发幂等 subscribe（events-worker 会忽略未登记端口的 resume/network-change）。
        post({ type: "subscribe", online: true });
      } else {
        // 兼容升级过渡期仍存活的旧版 elves-events-v4 SharedWorker：旧 worker 未声明 networkChange:true 时回落发送 resume。
        post(
          workerNetworkChangeSupported
            ? { type: "network-change", online: true, reason: options.reason || "route-change", deferOpen: options.deferOpen === true }
            : { type: "resume", online: true },
        );
      }
    },
    close() {
      if (closed) return;
      closed = true;
      readyState = READY_STATE.CLOSED;
      diagnostic("worker.close", { phase: "close", reason: "cancelled" });
      detachWorker();
      fallback?.close();
    },
  };
  const detachWorker = () => {
    unregisterRpcBridge();
    rejectPendingRpcs("SharedWorker 已分离");
    stopConfiguration();
    clearTimeout(watchTimer);
    watchTimer = null;
    clearTimeout(offlineTimer);
    offlineTimer = null;
    try {
      port.postMessage({ type: "unsubscribe" });
    } catch {}
    worker.onerror = null;
    port.onmessage = null;
    port.onmessageerror = null;
    try {
      port.close();
    } catch {}
    window.removeEventListener("offline", offline);
    window.removeEventListener("online", handleOnline);
    window.removeEventListener("pagehide", stream.close);
    document.removeEventListener("visibilitychange", visibility);
  };
  const reportError = event => {
    if (closed || errorReported) return;
    errorReported = true;
    diagnostic("worker.error", { phase: "failure", reason: event?.reason, errorType: event?.name });
    stream.onerror?.(event);
  };
  const fail = event => {
    if (closed || fallback) return;
    diagnostic("worker.fallback", { phase: "failure", reason: event?.reason, errorType: event?.name });
    sharedWorkerFailed = true;
    detachWorker();
    fallback = createChannelEventStream();
    fallback.onopen = event => {
      if (closed) return;
      errorReported = false;
      stream.onopen?.(event);
    };
    fallback.onmessage = event => {
      if (!closed) stream.onmessage?.(event);
    };
    fallback.onerror = event => {
      if (!closed) stream.onerror?.(event);
    };
    fallback.onfluctuation = event => {
      if (!closed) stream.onfluctuation?.(event);
    };
    reportError(event);
  };
  const post = message => {
    try {
      port.postMessage(message);
    } catch (error) {
      fail(error);
    }
  };
  const watch = () => {
    watchTimer = null;
    if (closed || fallback || document.hidden || !online) return;
    const now = Date.now();
    if (now - lastWatchAt > TIMER_SUSPENSION) {
      if (!workerReady) startedAt += now - lastWatchAt;
      else graceUntil = Math.max(graceUntil, now + RESUME_GRACE);
    }
    lastWatchAt = now;
    const deadline = workerReady ? lastActivityAt + WORKER_RESPONSE_TIMEOUT : startedAt + WORKER_START_TIMEOUT;
    if (now >= deadline && now >= graceUntil) {
      diagnostic("worker.timeout", {
        phase: "failure",
        reason: workerReady ? "worker-response-timeout" : "worker-timeout",
        durationMs: now - (workerReady ? lastActivityAt : startedAt),
      });
      fail({ type: "error", reason: workerReady ? "worker-response-timeout" : "worker-timeout" });
      return;
    }
    if (now - lastPingAt >= 30000) {
      lastPingAt = now;
      post({ type: "ping", online });
    }
    if (!fallback && !closed) watchTimer = setTimeout(watch, WATCH_INTERVAL);
  };
  // 与直连通道一致对瞬时 offline 做 1.2s 防抖：手机切网闪断时不立即杀掉在途 RPC 或取消 Worker 订阅；
  // 若原生权威联网刚在 1500ms 保护窗内覆盖滞后的 navigator.onLine=false，不让旧网卡滞后 window.offline 破坏新连接。
  const offline = () => {
    const now = Date.now();
    if (explicitOnlineOverride && now >= explicitOnlineOverrideAt && now - explicitOnlineOverrideAt < 1500) {
      return;
    }
    explicitOnlineOverride = false;
    explicitOnlineOverrideAt = 0;
    scheduleOffline("offline");
  };
  const handleOnline = () => {
    if (closed || fallback) return;
    const now = Date.now();
    // 对称保护窗：Android 原生刚在 1500ms 内宣告断网时，忽略滞后 window.online 避免提前撤销 1.2s 防抖。
    if (explicitOffline && now >= explicitOfflineAt && now - explicitOfflineAt < 1500) return;
    stream.noteNetworkChange({ reason: "online", online: true });
  };
  const restore = () => {
    if (closed || fallback) return;
    lastResumeVersion = Math.max(lastResumeVersion, visibleResumeVersion);
    if (explicitOnlineOverride && navigator.onLine !== false) {
      explicitOnlineOverride = false;
      explicitOnlineOverrideAt = 0;
    }
    // 与 channels.js resume() 对称：经手动/HTTP 在滞后 navigator.onLine=false 下恢复在线后，
    // 切换标签页回前台不得因滞后 navigator.onLine 误踢离线。
    const nowOnline = !explicitOffline && (explicitOnlineOverride || navigator.onLine !== false);
    if (!nowOnline) {
      // 防抖期内切回前台且仍离线：保留既有 offlineTimer 自然落地，或已离线时维持离线，绝不清掉防抖留下假 OPEN 死锁。
      if (online && offlineTimer == null) enterOffline("offline");
      return;
    }
    if (offlineTimer != null) {
      clearTimeout(offlineTimer);
      offlineTimer = null;
    }
    online = true;
    const now = Date.now();
    resumeWatch(now);
    diagnostic("worker.resume", { phase: "resume", reason: "page-resume", delayMs: RESUME_GRACE });
    post(workerReady ? { type: "resume", online: true } : { type: "subscribe", online: true });
  };
  const visibility = () => {
    if (document.hidden) {
      pauseWatch();
    } else restore();
  };
  worker.onerror = fail;
  port.onmessageerror = fail;
  port.onmessage = event => {
    if (closed || fallback) return;
    if (event.data?.type === "diagnostic") {
      // 观测消息不计作 worker 心跳，不改变失联超时判定。
      recordDiagnostic(event.data.event?.name, event.data.event?.fields);
      return;
    }
    workerReady = true;
    lastActivityAt = Date.now();
    if (event.data?.type === "ready") {
      if (event.data.rpc === true) workerRpcSupported = true;
      if (event.data.networkChange === true) workerNetworkChangeSupported = true;
      return;
    }
    if (event.data?.type === "rpcResult" && typeof event.data.id === "string") {
      const pending = pendingRpcs.get(event.data.id);
      if (!pending) return;
      pendingRpcs.delete(event.data.id);
      if (pending.signal && pending.onAbort) pending.signal.removeEventListener("abort", pending.onAbort);
      if (event.data.result) pending.resolve(event.data.result);
      else if (event.data.aborted) pending.reject(makeAbortError(event.data.message));
      else if (event.data.unavailable && event.data.secondaryChannel && event.data.origin) {
        pending.reject(
          Object.assign(new Error(event.data.message || "WS 读通道已断开"), {
            wsTransportUnavailable: true,
            origin: event.data.origin,
            secondaryChannel: true,
          }),
        );
      } else pending.resolve(null);
      return;
    }
    if (event.data?.type === "open") {
      if (!online) return;
      lastRemoteEventAt = Date.now();
      workerContinuousCursor = event.data.continuous === true;
      if (readyState === READY_STATE.OPEN) return;
      readyState = READY_STATE.OPEN;
      errorReported = false;
      diagnostic("worker.open", { phase: "open" });
      stream.onopen?.(event);
    } else if (event.data?.type === "event") {
      if (!online) return;
      lastRemoteEventAt = Date.now();
      stream.onmessage?.({ data: event.data.data });
    } else if (event.data?.type === "cursor") {
      if (!online) return;
      workerContinuousCursor = event.data.continuous === true;
    } else if (event.data?.type === "fluctuation") {
      if (!online) return;
      stream.onfluctuation?.({ type: "fluctuation", reason: event.data.reason });
    } else if (event.data?.type === "error") {
      readyState = READY_STATE.CONNECTING;
      workerContinuousCursor = false;
      rejectPendingRpcs(event.data.reason || "SharedWorker 事件流断开");
      reportError({ type: "error", reason: event.data.reason, originalEvent: event });
    } else if (event.data?.type === "closed") {
      rejectPendingRpcs("SharedWorker 已关闭");
      fail(event);
    }
  };
  try {
    port.start();
    port.postMessage({ type: "subscribe", online });
  } catch (error) {
    detachWorker();
    throw error;
  }
  window.addEventListener("offline", offline);
  window.addEventListener("online", handleOnline);
  window.addEventListener("pagehide", stream.close);
  document.addEventListener("visibilitychange", visibility);
  if (!document.hidden && online) watchTimer = setTimeout(watch, WATCH_INTERVAL);
  return stream;
}

export function createRemoteEventStream() {
  if (sharedEventsAvailable()) {
    try {
      return sharedStream();
    } catch {
      sharedWorkerFailed = true;
    }
  }
  return createChannelEventStream();
}
