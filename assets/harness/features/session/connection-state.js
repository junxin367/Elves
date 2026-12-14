// 连接共享状态：线路延迟与连接指示、实时流与刷新计时、前台读取代次，以及登录状态。

import { isNetworkFailure, remoteChannelRoutes, setRemoteChannelMeasurements } from "../../channels.js";
import { recordDiagnostic } from "../../diagnostics.js";
import { formatDurationMs } from "../../format.js";
import { $ } from "../../ui/dom.js";
import { loadSidebar, reloadThread, selectThread } from "../../core/actions.js";
import { readMainSessionState } from "../../core/pane-registry.js";
import { getConnected, getNativeConnectionVersion, getPageLeaving, session } from "../../core/state.js";
import { privateInputScope } from "./capabilities.js";
import { isElvesClient } from "../main-navigation.js";

export let initialAuthenticationRequired = false;
// 从会话存储恢复“需要重新登录”标记。
export function restoreAuthenticationRequirement() {
  // 用户要求本机客户端不出现远程密码页；历史 401 标记不能覆盖原生已经建立的本机授权。
  if (isElvesClient()) {
    setAuthenticationRequired(false);
    return;
  }
  try {
    initialAuthenticationRequired = sessionStorage.getItem("elves-auth-required") === "1";
  } catch {}
}
export function setAuthenticationRequired(required) {
  required = required && !isElvesClient();
  initialAuthenticationRequired = required;
  try {
    if (required) sessionStorage.setItem("elves-auth-required", "1");
    else sessionStorage.removeItem("elves-auth-required");
  } catch {}
}
let loginClientId = "";
export function remoteLoginClientId() {
  // 用户要求同一 App/浏览器重复登录不累积设备；随机标识只做去重，不能替代访问密钥，也不采集硬件指纹。
  if (loginClientId) return loginClientId;
  try {
    loginClientId = localStorage.getItem("elves-login-client-id") || "";
  } catch {}
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(loginClientId)) {
    const bytes = crypto.getRandomValues(new Uint8Array(16));
    bytes[6] = (bytes[6] & 15) | 64;
    bytes[8] = (bytes[8] & 63) | 128;
    const hex = [...bytes].map(value => value.toString(16).padStart(2, "0")).join("");
    loginClientId = `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
  }
  try {
    localStorage.setItem("elves-login-client-id", loginClientId);
  } catch {}
  return loginClientId;
}
export let loginPageCleanup = null;
export function setLoginPageCleanup(value) {
  return (loginPageCleanup = value);
}
export function connectionErrorMessage(error) {
  return isNetworkFailure(error) ? "无法连接服务，请检查网络和远程访问地址后重试。" : error?.message || "连接失败，请检查网络后重试。";
}

export let sessionRequest = null,
  connectionPollVersion = 0;
export function setSessionRequest(value) {
  return (sessionRequest = value);
}
export function setConnectionPollVersion(value) {
  return (connectionPollVersion = value);
}
export const sessionRecoveryReads = new WeakMap();
export let connectionCycleVersion = 0,
  connectionRtt = null;
export function setConnectionCycleVersion(value) {
  return (connectionCycleVersion = value);
}
export function setConnectionRtt(value) {
  return (connectionRtt = value);
}
export let connectionLatencyVersion = 0,
  connectionLatencyFloor = 0,
  connectionRouteSignature = "",
  connectionLatencyRefresh = null;
export function setConnectionLatencyVersion(value) {
  return (connectionLatencyVersion = value);
}
export function setConnectionLatencyFloor(value) {
  return (connectionLatencyFloor = value);
}
export function setConnectionRouteSignature(value) {
  return (connectionRouteSignature = value);
}
export function setConnectionLatencyRefresh(value) {
  return (connectionLatencyRefresh = value);
}
export const channelRtts = new Map();
// 用户要求简化连接状态的悬停说明，只保留延迟含义和点击操作。
export const connectionRttDescription = "连接往返延迟，点击探测并刷新会话。";
export function cancelConnectionProbe({ preserveDisplay = false } = {}) {
  sessionRequest?.controller.abort();
  sessionRequest = null;
  if (preserveDisplay) return;
  connectionLatencyFloor = ++connectionLatencyVersion;
  channelRtts.clear();
  connectionRtt = null;
}
export function currentChannelMeasurements() {
  return remoteChannelRoutes().map(route => {
    const measurement = channelRtts.get(route.origin);
    const current =
      getConnected() &&
      measurement?.deviceId === session?.device.id &&
      measurement.nativeVersion === getNativeConnectionVersion() &&
      measurement.connectionVersion === connectionCycleVersion &&
      measurement.latencyVersion >= connectionLatencyFloor &&
      route.origin === measurement.origin;
    return current
      ? measurement
      : {
          ...route,
          status: "unknown",
          deviceId: session?.device.id,
          nativeVersion: getNativeConnectionVersion(),
          connectionVersion: connectionCycleVersion,
          latencyVersion: connectionLatencyVersion,
        };
  });
}
export function markMessageChannelUnavailable(origin, observed) {
  if (!getConnected() || getPageLeaving()) return;
  const previous = observed.find(measurement => measurement.origin === origin);
  if (
    !previous ||
    previous.deviceId !== session?.device.id ||
    previous.nativeVersion !== getNativeConnectionVersion() ||
    previous.connectionVersion !== connectionCycleVersion ||
    previous.latencyVersion < connectionLatencyFloor
  )
    return;
  const latest = currentChannelMeasurements().find(measurement => measurement.origin === origin);
  // 旧发送结果不能覆盖后续已完成的连接测量，也不能污染新入口。
  if (!latest || (latest.status !== "unknown" && latest !== previous)) return;
  channelRtts.set(previous.origin, { ...previous, status: "unavailable", latencyVersion: ++connectionLatencyVersion });
  renderConnectionIndicator();
}
export function renderConnectionIndicator() {
  setRemoteChannelMeasurements(currentChannelMeasurements());
  const node = $("#connection-state");
  if (!node) return;
  const measured =
    getConnected() &&
    connectionRtt?.deviceId === session?.device.id &&
    connectionRtt.nativeVersion === getNativeConnectionVersion() &&
    connectionRtt.connectionVersion === connectionCycleVersion
      ? connectionRtt
      : null;
  const activeRoutes = remoteChannelRoutes();
  const dual = activeRoutes.length > 1;
  const currentMeasurements = currentChannelMeasurements();
  const measurements = dual
    ? activeRoutes.map(route => {
        const measurement = currentMeasurements.find(measurement => measurement.origin === route.origin);
        return { name: route.name, measurement: measurement?.status === "unknown" ? null : measurement };
      })
    : [];
  const probing = connectionRecoveryRequest?.scope === privateInputScope(session) && connectionRecoveryRequest?.quiet !== true;
  const reconnecting = typeof connectionReconnecting === "boolean" && connectionReconnecting;
  node.disabled = probing;
  node.setAttribute("aria-busy", String(probing));
  renderConnectionLatency(node, { connected: getConnected(), measured, measurements, dual, reconnecting });
}
function renderConnectionLatency(node, { connected, measured, measurements, dual, reconnecting = false }) {
  const ready = measurement => measurement?.status === "ready" && Number.isFinite(measurement.milliseconds) && measurement.milliseconds >= 0;
  if (dual) {
    const rows = measurements.map(({ name, measurement }) => {
      const row = document.createElement("span");
      // 用户要求探测改为静默探测（不切换“正在探测…”，保持当前延迟/重连/断连显示），后台照常探测；
      // 软重连宽限期内双通道统一以中性 pending 展示“重连中…”，避免残留过期绿色延迟掩盖重连状态。
      const status = !connected
        ? "连接中断"
        : reconnecting
          ? "重连中…"
          : ready(measurement)
            ? formatDurationMs(measurement.milliseconds)
            : measurement?.status === "unavailable"
              ? "暂不可用"
              : "测量中…";
      const cls = !connected
        ? "unavailable"
        : reconnecting
          ? "pending"
          : ready(measurement)
            ? "online"
            : measurement?.status === "unavailable"
              ? "unavailable"
              : "pending";
      row.className = `connection-route ${cls}`;
      row.textContent = `${name} ${status}`;
      return row;
    });
    node.replaceChildren(...rows);
  } else {
    // 用户要求单通道硬断连使用短描述“连接中断”（与双通道一致），且探测全程静默不切“正在探测…”。
    node.textContent = !connected ? "连接中断" : reconnecting ? "重连中…" : measured ? formatDurationMs(measured.milliseconds) : "连接中…";
  }
  const online = !reconnecting && (dual ? connected && measurements.some(({ measurement }) => ready(measurement)) : !!measured);
  node.classList.toggle("dual-channel", dual);
  node.title = connectionRttDescription;
  node.setAttribute(
    "aria-label",
    `${dual ? measurements.map((_, index) => node.children[index].textContent).join("；") : node.textContent}。${connectionRttDescription}`,
  );
  node.classList.toggle("online", online);
  node.classList.toggle("pending", connected && (!online || reconnecting));
}

export let stream = null;
export function setStream(value) {
  return (stream = value);
}
// 短暂网络波动/Wi-Fi 切换软重连宽限态：宽限期内保持界面交互不断流，超时仍未恢复才降级为硬离线。
export let connectionReconnecting = false;
export function setConnectionReconnecting(value) {
  return (connectionReconnecting = Boolean(value));
}
export let connectionOfflineGraceTimer = null;
export function setConnectionOfflineGraceTimer(value) {
  return (connectionOfflineGraceTimer = value);
}
export let connectionGraceDeadline = 0;
export function setConnectionGraceDeadline(value) {
  return (connectionGraceDeadline = value);
}
export let connectionGraceExpireHandler = null;
export function setConnectionGraceExpireHandler(value) {
  return (connectionGraceExpireHandler = value);
}
export let connectionFastProbeTimer = null;
export function setConnectionFastProbeTimer(value) {
  return (connectionFastProbeTimer = value);
}
export let connectionFastProbeStep = 0;
export function setConnectionFastProbeStep(value) {
  return (connectionFastProbeStep = value);
}
export let connectionOfflinePending = false;
export function setConnectionOfflinePending(value) {
  return (connectionOfflinePending = Boolean(value));
}
export let foregroundReadsRetired = false;
export function setForegroundReadsRetired(value) {
  return (foregroundReadsRetired = Boolean(value));
}
export let connectionWasReconnectingBeforeHide = false;
export function setConnectionWasReconnectingBeforeHide(value) {
  return (connectionWasReconnectingBeforeHide = Boolean(value));
}
// 单一网络环境权威事实源（Single Source of Truth）：
// 将两种语义正交拆离：
// 1) 1500ms 瞬时原生保护窗（nativeHoldUntil / nativeHoldOnline）：屏蔽切网瞬间 WebView 滞后 50~500ms 到达的反向 window.offline/online，到期自动失效绝不粘滞；
// 2) 滞后覆盖（overrideOnline）：仅在原生/HTTP 判定与当前 navigator.onLine 确实矛盾时置位，一旦 navigator.onLine 追平在 isNetworkOnline() 读取时即刻自动卸载。
export const networkAuthority = {
  overrideOnline: null,
  nativeHoldOnline: null,
  nativeHoldUntil: 0,
  priority: 0,
  generation: 0,
  reason: "",
  updatedAt: 0,
};
const NATIVE_AUTHORITY_HOLD_MS = 1500;
let pendingNetworkProbeCancel = null;
export function setPendingNetworkProbeCancel(cancel) {
  pendingNetworkProbeCancel = typeof cancel === "function" ? cancel : null;
}
export function cancelPendingNetworkProbeTimer({ minPriority = Infinity } = {}) {
  pendingNetworkProbeCancel?.(minPriority);
}
export function isNativeAuthorityProtected(now = Date.now()) {
  return typeof networkAuthority.nativeHoldOnline === "boolean" && networkAuthority.nativeHoldUntil > now;
}
export function syncNativeHoldOverride(now = Date.now()) {
  // 双向精确对齐：
  // - 保护窗内若滞后反向事件导致 navigator.onLine 与原生结论矛盾，立即补写 overrideOnline = nativeHoldOnline；
  // - 一旦 navigator.onLine 追平（含保护窗内或退后台前静默追平），立即清零 overrideOnline 为 null，杜绝退后台切网脑裂。
  const navOnline = globalThis.navigator?.onLine !== false;
  if (isNativeAuthorityProtected(now)) {
    networkAuthority.overrideOnline = networkAuthority.nativeHoldOnline !== navOnline ? networkAuthority.nativeHoldOnline : null;
    return;
  }
  if (typeof networkAuthority.overrideOnline === "boolean" && networkAuthority.overrideOnline === navOnline) {
    networkAuthority.overrideOnline = null;
  }
}
export function isNetworkOnline() {
  const now = Date.now();
  const navOnline = globalThis.navigator?.onLine !== false;
  if (isNativeAuthorityProtected(now)) {
    syncNativeHoldOverride(now);
    return networkAuthority.nativeHoldOnline;
  }
  // 浏览器 navigator.onLine 一旦追平覆盖态，立刻自检卸载冗余 overrideOnline，彻底消除粘滞脑裂。
  if (typeof networkAuthority.overrideOnline === "boolean" && networkAuthority.overrideOnline === navOnline) {
    networkAuthority.overrideOnline = null;
  }
  if (typeof networkAuthority.overrideOnline === "boolean") {
    return networkAuthority.overrideOnline;
  }
  return navOnline;
}
export function setNetworkAuthority({ online = null, priority = 0, reason = "", force = false } = {}) {
  const now = Date.now();
  if (!force && priority < 3 && isNativeAuthorityProtected(now)) {
    syncNativeHoldOverride(now);
    return networkAuthority.generation;
  }
  const navOnline = globalThis.navigator?.onLine !== false;
  if (priority >= 3 && typeof online === "boolean") {
    networkAuthority.nativeHoldOnline = online;
    networkAuthority.nativeHoldUntil = now + NATIVE_AUTHORITY_HOLD_MS;
    // 仅当原生结论与浏览器当前 navigator.onLine 矛盾时才记录滞后覆盖；正常已一致时保持 null 避免退后台粘滞。
    networkAuthority.overrideOnline = online !== navOnline ? online : null;
  } else {
    if (force || !isNativeAuthorityProtected(now)) {
      networkAuthority.nativeHoldOnline = null;
      networkAuthority.nativeHoldUntil = 0;
    }
    networkAuthority.overrideOnline = typeof online === "boolean" && online !== navOnline ? online : null;
  }
  networkAuthority.priority = priority;
  networkAuthority.generation += 1;
  networkAuthority.reason = reason;
  networkAuthority.updatedAt = now;
  return networkAuthority.generation;
}
// 清除已记录的网络权威覆盖，回归浏览器实时在线态。
export function clearNetworkAuthority() {
  return setNetworkAuthority({ online: null, priority: 0, reason: "reset", force: true });
}
export function noteHttpNetworkReachable(requestGeneration = undefined, { manual = false } = {}) {
  // 若该 HTTP 请求发出后网络权威代次已切入离线（含浏览器 window.offline 与原生断网），
  // 则此迟到响应属于断网前在途请求，绝不得反杀离线态或写入滞后覆盖。
  if (requestGeneration !== undefined && requestGeneration !== networkAuthority.generation && !isNetworkOnline()) {
    return;
  }
  if (isNativeAuthorityProtected() && networkAuthority.nativeHoldOnline === false) {
    // 仅当用户在当前代次显式手动探测且真实收到 HTTP 200 OK 时，解除已过时的原生离线保护窗避免死锁；
    // 自动轮询/后台请求仍尊重 1500ms 原生离线保护窗。
    if (!manual) return;
    networkAuthority.nativeHoldOnline = null;
    networkAuthority.nativeHoldUntil = 0;
  }
  const navOnline = globalThis.navigator?.onLine !== false;
  if (!navOnline) {
    if (networkAuthority.overrideOnline !== true) {
      networkAuthority.overrideOnline = true;
      networkAuthority.priority = Math.max(networkAuthority.priority, 2);
      networkAuthority.reason = "http-ok";
      networkAuthority.updatedAt = Date.now();
    }
  } else if (networkAuthority.overrideOnline !== null) {
    networkAuthority.overrideOnline = null;
  }
}
export let sidebarTimer = null,
  refreshTimer = null;
export function setSidebarTimer(value) {
  return (sidebarTimer = value);
}
export function setRefreshTimer(value) {
  return (refreshTimer = value);
}
export let streamRetry = null,
  streamBackoff = 1000;
export function setStreamRetry(value) {
  return (streamRetry = value);
}
export function setStreamBackoff(value) {
  return (streamBackoff = value);
}
export let connectionPollPending = null;
export function setConnectionPollPending(value) {
  return (connectionPollPending = value);
}
export let connectionRecoveryRequest = null;
export function setConnectionRecoveryRequest(value) {
  return (connectionRecoveryRequest = value);
}
export let recoveryErrorSilenceDepth = 0;
export let connecting = null;
export function setConnecting(value) {
  return (connecting = value);
}
let refreshRequest = null;
export function setRefreshRequest(value) {
  return (refreshRequest = value);
}
export let foregroundReadGeneration = 0;
export function setForegroundReadGeneration(value) {
  return (foregroundReadGeneration = value);
}
export function withRecoveryErrorSilence(task) {
  recoveryErrorSilenceDepth++;
  return Promise.resolve()
    .then(task)
    .finally(() => {
      recoveryErrorSilenceDepth--;
    });
}
export async function refreshAll({ fresh = false } = {}) {
  if (!session || getPageLeaving() || document.hidden) return;
  const generation = foregroundReadGeneration;
  if (refreshRequest?.deviceId === session.device.id && refreshRequest.generation === generation) {
    if (fresh) refreshRequest.again = true;
    return refreshRequest.promise;
  }
  const deviceId = session?.device.id;
  const request = { deviceId, generation, again: false, promise: null };
  const promise = (async () => {
    do {
      if (generation !== foregroundReadGeneration) return;
      request.again = false;
      const sidebarRead = loadSidebar(null, { fresh }).catch(() => null);
      const id = readMainSessionState().selectedId || (!readMainSessionState().creating ? new URLSearchParams(location.hash.slice(1)).get("thread") : null);
      try {
        await (id ? (readMainSessionState().selectedId ? reloadThread() : selectThread(id, { closeSidebar: false })) : Promise.resolve());
      } catch (error) {
        if (generation !== foregroundReadGeneration) return;
        if (!request.again || deviceId !== session?.device.id) throw error;
      }
      await sidebarRead;
      fresh = true;
    } while (request.again && generation === foregroundReadGeneration && deviceId === session?.device.id);
  })();
  request.promise = promise;
  refreshRequest = request;
  try {
    await promise;
  } finally {
    if (refreshRequest?.promise === promise) refreshRequest = null;
  }
}
export function recordRuntimeDiagnostic(name, fields = {}) {
  recordDiagnostic(name, {
    threadId: readMainSessionState().selectedId,
    visible: !document.hidden,
    online: navigator.onLine !== false,
    pageLeaving: getPageLeaving(),
    connected: getConnected(),
    readyState: stream?.readyState ?? EventSource.CLOSED,
    generation: foregroundReadGeneration,
    ...fields,
  });
}
export function isCurrentConnectionContext({ source, deviceId, nativeVersion, connectionVersion, pollVersion }) {
  return (
    !getPageLeaving() &&
    stream === source &&
    session?.device.id === deviceId &&
    nativeVersion === getNativeConnectionVersion() &&
    connectionVersion === connectionCycleVersion &&
    pollVersion === connectionPollVersion
  );
}
