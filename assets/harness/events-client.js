import { createChannelEventStream, observeChannelConfiguration, setReadOverWsBridge } from "./channels.js";
import { newDiagnosticRequestId, recordDiagnostic } from "./diagnostics.js";

let sharedWorkerFailed = false;

const READY_STATE = {
  CONNECTING: 0,
  OPEN: 1,
  CLOSED: 2
};
const WORKER_START_TIMEOUT = 20000;
const WORKER_RESPONSE_TIMEOUT = 90000;
const WATCH_INTERVAL = 5000;
const TIMER_SUSPENSION = 30000;
const RESUME_GRACE = 20000;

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
  // 升级 SharedWorker 实例名为 v3 以彻底隔离历史 v2 worker；同时配合 ready.rpc 能力协商做双保险，
  // 防止升级过渡期多标签页并存时附着到不支持 Read-Over-WS 的旧 worker 导致读请求挂死。
  const worker = new SharedWorker("/events-worker.js", { name: "elves-events-v3", type: "module" });
  const port = worker.port;
  let readyState = READY_STATE.CONNECTING;
  let closed = false;
  let fallback = null;
  let watchTimer = null;
  let workerReady = false;
  let workerRpcSupported = false;
  let lastResumeVersion = visibleResumeVersion;
  let syncedChannelConfig = false;
  const stopConfiguration = observeChannelConfiguration((channels, meta) => {
    // 冷启动尚未完成 /api/channels 发现前不向 SharedWorker 推 null，避免拆掉主页面正在使用的次通道 WS；
    // 若本窗口曾同步过配置，或显式调用了 clearRemoteChannels()（含冷启动即遇 401/登出），则以 explicitClear 清空。
    if (!channels) {
      if (!syncedChannelConfig && !meta?.explicitClear) return;
      syncedChannelConfig = false;
      try { port.postMessage({ type: "channels", channels: null, explicitClear: true }); } catch {}
      return;
    }
    syncedChannelConfig = true;
    try { port.postMessage({ type: "channels", channels }); } catch {}
  });
  let startedAt = Date.now();
  let lastActivityAt = startedAt;
  let lastWatchAt = startedAt;
  let lastPingAt = startedAt;
  let graceUntil = 0;
  let online = navigator.onLine !== false;
  let errorReported = false;
  const pendingRpcs = new Map();
  let rpcSequence = 0;
  const makeAbortError = reason => reason instanceof Error
    ? reason
    : (typeof DOMException === "function"
      ? new DOMException(String(reason || "请求已取消"), "AbortError")
      : Object.assign(new Error(String(reason || "请求已取消")), { name: "AbortError" }));
  const rejectPendingRpcs = reason => {
    if (!pendingRpcs.size) return;
    const error = Object.assign(new Error(reason || "SharedWorker WS 读通道已断开"), { wsTransportUnavailable: true });
    const items = [...pendingRpcs.values()];
    pendingRpcs.clear();
    for (const item of items) {
      if (item.signal && item.onAbort) item.signal.removeEventListener("abort", item.onAbort);
      item.reject(error);
    }
  };
  // PC / WebView2 / 侧边 iframe 在 SharedWorker 模式下通过 MessagePort 复用单一 /api/events/ws 承载只读查询，
  // 断连、离线或回落直连时立即撤销桥接并把在途请求平滑回落 HTTP。
  const unregisterRpcBridge = typeof setReadOverWsBridge === "function"
    ? setReadOverWsBridge((action, payload, signal) => {
      if (closed || fallback || !online || !workerRpcSupported || readyState !== READY_STATE.OPEN) {
        return Promise.resolve(null);
      }
      if (signal?.aborted) return Promise.reject(makeAbortError(signal.reason));
      if (visibleResumeVersion > lastResumeVersion) {
        lastResumeVersion = visibleResumeVersion;
        const resumeNow = Date.now();
        graceUntil = Math.max(graceUntil, resumeNow + RESUME_GRACE);
        startedAt = lastWatchAt = resumeNow;
        try { port.postMessage({ type: "resume", online }); } catch {}
      }
      const id = `w${++rpcSequence}-${Date.now().toString(36)}`;
      return new Promise((resolve, reject) => {
        const record = { resolve, reject, signal, onAbort: null };
        const onAbort = () => {
          if (!pendingRpcs.delete(id)) return;
          try { port.postMessage({ type: "rpcCancel", id }); } catch {}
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
            payload: payload && typeof payload === "object" ? payload : {}
          });
        } catch (error) {
          pendingRpcs.delete(id);
          if (signal) signal.removeEventListener("abort", onAbort);
          resolve(null);
          fail(error);
        }
      });
    })
    : () => {};
  const requestId = newDiagnosticRequestId("worker");
  const diagnostic = (name, fields = {}) => recordDiagnostic(name, {
    requestId, readyState, visible: !document.hidden, online: navigator.onLine !== false, ...fields
  });
  diagnostic("worker.create", { phase: "create" });
  const stream = {
    get transport() { return fallback ? "fallback" : "shared-worker"; },
    onopen: null,
    onmessage: null,
    onerror: null,
    get readyState() { return fallback ? fallback.readyState : readyState; },
    close() {
      if (closed) return;
      closed = true;
      readyState = READY_STATE.CLOSED;
      diagnostic("worker.close", { phase: "close", reason: "cancelled" });
      detachWorker();
      fallback?.close();
    }
  };
  const detachWorker = () => {
    unregisterRpcBridge();
    rejectPendingRpcs("SharedWorker 已分离");
    stopConfiguration();
    clearTimeout(watchTimer);
    watchTimer = null;
    try { port.postMessage({ type: "unsubscribe" }); } catch {}
    worker.onerror = null;
    port.onmessage = null;
    port.onmessageerror = null;
    try { port.close(); } catch {}
    window.removeEventListener("offline", offline);
    window.removeEventListener("online", restore);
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
    fallback.onmessage = event => { if (!closed) stream.onmessage?.(event); };
    fallback.onerror = event => { if (!closed) stream.onerror?.(event); };
    reportError(event);
  };
  const post = message => {
    try { port.postMessage(message); }
    catch (error) { fail(error); }
  };
  const watch = () => {
    watchTimer = null;
    if (closed || fallback || document.hidden || !online) return;
    const now = Date.now();
    if (now - lastWatchAt > TIMER_SUSPENSION) graceUntil = now + RESUME_GRACE;
    lastWatchAt = now;
    const deadline = workerReady ? lastActivityAt + WORKER_RESPONSE_TIMEOUT : startedAt + WORKER_START_TIMEOUT;
    if (now >= deadline && now >= graceUntil) {
      diagnostic("worker.timeout", {
        phase: "failure", reason: workerReady ? "worker-response-timeout" : "worker-timeout",
        durationMs: now - (workerReady ? lastActivityAt : startedAt)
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
  const offline = () => {
    online = false;
    clearTimeout(watchTimer);
    watchTimer = null;
    readyState = READY_STATE.CONNECTING;
    rejectPendingRpcs("网络已离线");
    post({ type: "network", online: false });
    reportError({ type: "error", reason: "offline" });
  };
  const restore = () => {
    if (closed || fallback) return;
    lastResumeVersion = Math.max(lastResumeVersion, visibleResumeVersion);
    online = navigator.onLine !== false;
    const now = Date.now();
    graceUntil = now + RESUME_GRACE;
    diagnostic("worker.resume", { phase: "resume", reason: "page-resume", delayMs: RESUME_GRACE });
    startedAt = lastWatchAt = now;
    post({ type: "resume", online });
    if (!closed && !fallback && !document.hidden && online && watchTimer === null) watchTimer = setTimeout(watch, WATCH_INTERVAL);
  };
  const visibility = () => {
    if (document.hidden) {
      clearTimeout(watchTimer);
      watchTimer = null;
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
        pending.reject(Object.assign(new Error(event.data.message || "WS 读通道已断开"), {
          wsTransportUnavailable: true,
          origin: event.data.origin,
          secondaryChannel: true,
        }));
      } else pending.resolve(null);
      return;
    }
    if (event.data?.type === "open") {
      if (!online || readyState === READY_STATE.OPEN) return;
      readyState = READY_STATE.OPEN;
      errorReported = false;
      diagnostic("worker.open", { phase: "open" });
      stream.onopen?.(event);
    } else if (event.data?.type === "event") {
      if (!online) return;
      stream.onmessage?.({ data: event.data.data });
    } else if (event.data?.type === "error") {
      readyState = READY_STATE.CONNECTING;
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
  window.addEventListener("online", restore);
  window.addEventListener("pagehide", stream.close);
  document.addEventListener("visibilitychange", visibility);
  if (!document.hidden && online) watchTimer = setTimeout(watch, WATCH_INTERVAL);
  return stream;
}

export function createRemoteEventStream() {
  if (sharedEventsAvailable()) {
    try { return sharedStream(); }
    catch { sharedWorkerFailed = true; }
  }
  return createChannelEventStream();
}
