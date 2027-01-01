import { applyChannelConfiguration, createChannelEventStream, requestReadOverWs } from "./channels.js";
import { setDiagnosticSink } from "./diagnostics.js";

const subscribers = new Map();
// 按端口追踪在途 WS 只读 RPC、已上报的有效双通道配置及是否曾提交已知测速，
// 防止新连接的端口用冷启动 null 或占位 unknown 冲掉活跃配置/测速，仍允许已测速端口主动重置。
const portRpcs = new Map();
const portConfigs = new Set();
const portMeasured = new Set();
let stream = null;
let streamNeedsWake = false;
let lastNetworkWakeStream = null;
let lastNetworkWakeReason = "";
let lastNetworkWakeAt = 0;

function broadcast(message) {
  for (const port of subscribers.keys()) {
    try {
      port.postMessage(message);
    } catch {
      unsubscribe(port);
    }
  }
}

setDiagnosticSink(event => broadcast({ type: "diagnostic", event }));

function abortPortRpcs(port) {
  const rpcs = portRpcs.get(port);
  if (!rpcs) return;
  portRpcs.delete(port);
  for (const controller of rpcs.values()) {
    try {
      controller.abort();
    } catch {}
  }
}

function update() {
  if (![...subscribers.values()].some(Boolean)) {
    // OPT-045：页面刷新 pagehide 导致全员 unsubscribe 时先原子摘除 stream 引用并在 try/catch 中关闭旧流，
    // 防止旧流 close 异常阻断清理或遗留半关闭状态，确保紧随其后的新页面 onconnect/subscribe 秒级重建流。
    const closingStream = stream;
    stream = null;
    streamNeedsWake = false;
    lastNetworkWakeStream = null;
    lastNetworkWakeReason = "";
    lastNetworkWakeAt = 0;
    try {
      closingStream?.close?.();
    } catch {}
    if (subscribers.size === 0 && portConfigs.size === 0) {
      // 全部客户端端口断开后清空旧设备配置，避免复用尚未回收的 SharedWorker 时短暂沿用旧次通道凭证。
      portMeasured.clear();
      try {
        applyChannelConfiguration(null);
      } catch {}
    }
    return;
  }
  if (stream) return;
  const currentStream = createChannelEventStream();
  stream = currentStream;
  streamNeedsWake = false;
  currentStream.onopen = () => {
    if (stream === currentStream) streamNeedsWake = false;
    broadcast({ type: "open", continuous: currentStream.hasContinuousCursor === true });
  };
  currentStream.onmessage = event => broadcast({ type: "event", data: event.data });
  currentStream.onfluctuation = event => {
    if (stream === currentStream && currentStream.readyState !== 1) streamNeedsWake = true;
    broadcast({ type: "fluctuation", reason: event?.reason });
  };
  currentStream.oncursor = info => broadcast({ type: "cursor", continuous: info?.continuous === true });
  // 延后两轮 microtask 再广播 error，确保 rejectRpcPending 与空闲半开判死产生的 rpcResult（携带次通道 origin）
  // 严格先于 { type: "error" } 抵达客户端，避免 events-client 提前清空 pendingRpcs 丢弃故障源透传。
  currentStream.onerror = event => {
    if (stream === currentStream && currentStream.readyState !== 1) streamNeedsWake = true;
    return Promise.resolve().then(() =>
      queueMicrotask(() => {
        if (stream !== currentStream || currentStream.readyState === 1) return;
        broadcast({ type: "error", reason: event?.reason });
      }),
    );
  };
}

function unsubscribe(port) {
  abortPortRpcs(port);
  portConfigs.delete(port);
  portMeasured.delete(port);
  subscribers.delete(port);
  port.onmessage = port.onmessageerror = null;
  try {
    port.close();
  } catch {}
  update();
}

self.onconnect = event => {
  const port = event.ports[0];
  port.onmessage = message => {
    const data = message.data;
    if (data?.type === "channels") {
      if (data.channels) {
        portConfigs.add(port);
        const measurements = Array.isArray(data.channels.measurements) ? data.channels.measurements : [];
        const nextHasKnown = measurements.some(item => item?.status === "ready" || item?.status === "unavailable");
        // 仅当仍有存活已测速端口背书当前 ready 测速时才保护它；若全部曾测速端口已关闭，允许存活端口发 unknown 重置过期测速。
        const preserveReadyMeasurements = portMeasured.size > 0 && !portMeasured.has(port) && !nextHasKnown;
        if (nextHasKnown) portMeasured.add(port);
        else portMeasured.delete(port);
        applyChannelConfiguration(data.channels, { preserveReadyMeasurements });
      } else {
        portConfigs.delete(port);
        portMeasured.delete(port);
        // 仅在显式登出/切换授权清空，或最后一个持有配置的端口撤销时，才清空 Worker 内双通道配置。
        if (data.explicitClear === true) {
          portConfigs.clear();
          portMeasured.clear();
          applyChannelConfiguration(null);
        } else if (portConfigs.size === 0) {
          applyChannelConfiguration(null);
        }
      }
    } else if (data?.type === "hello" || (data?.type === "ping" && !subscribers.has(port))) {
      // OPT-045：支持客户端在未完成 subscribe 前发送轻量存活探测并即时应答，快速识别 WebView2 刷新边界是否挂在冻结旧实例上。
      try {
        port.postMessage({ type: "pong", ready: true, rpc: true, networkChange: true });
      } catch {
        unsubscribe(port);
      }
    } else if (data?.type === "subscribe") {
      const portOnline = data.online !== false;
      const hadStreamBeforeSubscribe = Boolean(stream);
      const wasOpenBeforeSubscribe = stream?.readyState === 1;
      subscribers.set(port, portOnline);
      try {
        port.postMessage({ type: "ready", rpc: true, networkChange: true });
      } catch {
        unsubscribe(port);
        return;
      }
      update();
      if (portOnline) {
        if (stream?.readyState === 1) {
          try {
            port.postMessage({ type: "open", continuous: stream.hasContinuousCursor === true });
          } catch {
            unsubscribe(port);
            return;
          }
        } else if (hadStreamBeforeSubscribe && !wasOpenBeforeSubscribe && streamNeedsWake) {
          // OPT-045：仅当既有 stream 曾断线/抖动处于退避等待时，新页面在线 subscribe 立即唤醒建连；正在首次握手中不重复干扰。
          streamNeedsWake = false;
          stream?.noteNetworkChange?.({ reason: "subscribe-wake", online: true });
        }
      }
    } else if (data?.type === "unsubscribe") unsubscribe(port);
    else if (data?.type === "rpc" && typeof data.id === "string" && typeof data.action === "string") {
      if (!subscribers.has(port)) {
        try {
          port.postMessage({ type: "rpcResult", id: data.id, unavailable: true });
        } catch {}
        return;
      }
      let rpcs = portRpcs.get(port);
      if (!rpcs) {
        rpcs = new Map();
        portRpcs.set(port, rpcs);
      }
      const existing = rpcs.get(data.id);
      if (existing) existing.abort();
      const controller = new AbortController();
      rpcs.set(data.id, controller);
      void requestReadOverWs(data.action, data.payload, controller.signal).then(
        result => {
          if (rpcs.get(data.id) === controller) rpcs.delete(data.id);
          if (!subscribers.has(port) || controller.signal.aborted) return;
          try {
            port.postMessage(result ? { type: "rpcResult", id: data.id, result } : { type: "rpcResult", id: data.id, unavailable: true });
          } catch {
            unsubscribe(port);
          }
        },
        error => {
          if (rpcs.get(data.id) === controller) rpcs.delete(data.id);
          if (!subscribers.has(port) || controller.signal.aborted) return;
          try {
            const aborted = error?.name === "AbortError" && !error?.wsTransportUnavailable;
            port.postMessage({
              type: "rpcResult",
              id: data.id,
              aborted,
              unavailable: !aborted,
              origin: error?.origin || null,
              secondaryChannel: Boolean(error?.secondaryChannel),
              message: error?.message || "WS 读通道异常",
            });
          } catch {
            unsubscribe(port);
          }
        },
      );
    } else if (data?.type === "rpcCancel" && typeof data.id === "string") {
      const rpcs = portRpcs.get(port);
      const controller = rpcs?.get(data.id);
      if (controller) {
        rpcs.delete(data.id);
        controller.abort();
      }
    } else if (["network", "network-change", "resume", "ping"].includes(data?.type) && subscribers.has(port)) {
      const portOnline = data.online !== false;
      subscribers.set(port, portOnline);
      port.postMessage({ type: "pong" });
      const anyOnline = [...subscribers.values()].some(Boolean);
      // 先调用 update()：全标签离线时销毁共享流；从全标签离线恢复上线时先建好新 stream，
      // 再将本次 network-change 投递给新流，避免对 null 落空丢失 explicitOnlineOverride。
      const hadStreamBeforeUpdate = Boolean(stream);
      update();
      if (data.type === "network-change") {
        // 多标签共享单条 WS：单标签报告离线时只要仍有其他在线标签，不得拆毁共享流；仅在线恢复或全标签离线才驱动底层流。
        if (portOnline) {
          const reason = data.reason || "route-change";
          const now = Date.now();
          // 同一次 window.online 会被同标签 page-lifecycle + events-client 及多个并行标签在数毫秒内连发 2N 次；
          // 300ms 内对同一活跃 stream 的重复真实切网/在线唤醒合并为一次，防止递推 networkEpoch 掐死刚发起的 WS 握手。
          const isDuplicateWake =
            reason !== "resume-open" &&
            hadStreamBeforeUpdate &&
            lastNetworkWakeStream === stream &&
            lastNetworkWakeReason === reason &&
            now >= lastNetworkWakeAt &&
            now - lastNetworkWakeAt < 300;
          if (!isDuplicateWake) {
            if (reason !== "resume-open") {
              lastNetworkWakeStream = stream;
              lastNetworkWakeReason = reason;
              lastNetworkWakeAt = now;
            }
            // SharedWorker 与主线程分属独立模块实例，收不到主线程 connectionProbe 的 recoveryVersion，
            // 因此不能透传 deferOpen:true 跳过 update()，直接由 Worker 侧按真实切网/恢复语义立即验活或重连。
            stream?.noteNetworkChange?.({
              reason,
              online: true,
            });
          }
        }
      } else if (data.type === "resume" && portOnline && hadStreamBeforeUpdate) {
        stream?.noteResume?.();
      }
      if (portOnline && anyOnline && stream?.readyState === 1) {
        port.postMessage({ type: "open", continuous: stream.hasContinuousCursor === true });
      }
    }
  };
  port.onmessageerror = () => unsubscribe(port);
  port.start();
};
