// 连接共享状态：线路延迟与连接指示、实时流与刷新计时、前台读取代次，以及登录状态。

import { browserNetworkAvailable, isNetworkFailure, remoteChannelRoutes, setRemoteChannelMeasurements } from "../../../../../assets/harness/channels.js";
import { recordDiagnostic } from "../../../../../assets/harness/diagnostics.js";
import { formatDurationMs } from "../../../../../assets/harness/format.js";
import { $ } from "../ui/host-hooks";
import { loadSidebar, reloadThread, selectThread } from "../core/actions";
import { readMainSessionState } from "../core/pane-registry";
import { getConnected, getNativeConnectionVersion, getPageLeaving, getTransportConnected, session } from "../core/state";
import { isTransportConnected, privateInputScope } from "./capabilities";
import { isElvesClient } from "../ui/host-hooks";

export let initialAuthenticationRequired: any = false;
// 从会话存储恢复“需要重新登录”标记。
export function restoreAuthenticationRequirement(): any {
  // 用户要求本机客户端不出现远程密码页；历史 401 标记不能覆盖原生已经建立的本机授权。
  if (isElvesClient()) {
    setAuthenticationRequired(false);
    return;
  }
  try {
    initialAuthenticationRequired = sessionStorage.getItem("elves-auth-required") === "1";
  } catch {}
}
export function setAuthenticationRequired(required?: any): any {
  required = required && !isElvesClient();
  initialAuthenticationRequired = required;
  try {
    if (required) sessionStorage.setItem("elves-auth-required", "1");
    else sessionStorage.removeItem("elves-auth-required");
  } catch {}
}
export const REMOTE_LOGIN_CLIENT_ID_KEY = "elves-login-client-id";
const LEGACY_REMOTE_LOGIN_CLIENT_ID_KEY = "elves-remote-login-client-id";
export const REMOTE_LOGIN_CLIENT_ID_UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface ClientIdStorageLike {
  readonly getItem: (key: string) => string | null;
  readonly setItem: (key: string, value: string) => void;
  readonly removeItem?: (key: string) => void;
}

let fallbackLoginClientId = "";

export function isValidRemoteLoginClientId(value: unknown): value is string {
  return typeof value === "string" && REMOTE_LOGIN_CLIENT_ID_UUID_PATTERN.test(value.trim());
}

function generateRemoteLoginUuidV4(): string {
  let cryptoObj: Crypto | undefined;
  try {
    cryptoObj = globalThis.crypto;
  } catch {
    return "";
  }
  if (typeof cryptoObj?.randomUUID === "function") {
    try {
      const candidate = cryptoObj.randomUUID().trim();
      if (REMOTE_LOGIN_CLIENT_ID_UUID_PATTERN.test(candidate)) return candidate;
    } catch {}
  }
  if (typeof cryptoObj?.getRandomValues === "function") {
    try {
      const bytes = cryptoObj.getRandomValues(new Uint8Array(16));
      bytes[6] = ((bytes[6] ?? 0) & 0x0f) | 0x40;
      bytes[8] = ((bytes[8] ?? 0) & 0x3f) | 0x80;
      const hex = [...bytes].map(value => value.toString(16).padStart(2, "0")).join("");
      return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
    } catch {}
  }
  // 极端受限环境无 Web Crypto API 或随机数接口异常时返回空串：后端 /api/connect 将空串视为无去重标识，绝不生成非 UUID 触发 400。
  return "";
}

function resolveDefaultClientIdStorage(): ClientIdStorageLike | null {
  try {
    return globalThis.localStorage ?? null;
  } catch {
    return null;
  }
}

export function remoteLoginClientId(customStorage?: ClientIdStorageLike | null): string {
  // 用户要求同一 App/浏览器重复登录不累积设备；随机标识只做去重，不能替代访问密钥，也不采集硬件指纹。
  // 明文 HTTP 等非安全上下文无 crypto.randomUUID，须使用 crypto.getRandomValues 构造标准 UUID v4 并校验缓存，
  // 同时清理旧重构错键 elves-remote-login-client-id 中被非 UUID 污染的残留值。
  const useDefaultStorage = customStorage === undefined;
  const storage = useDefaultStorage ? resolveDefaultClientIdStorage() : customStorage;
  const readTrimmed = (key: string): string => {
    if (!storage) return "";
    try {
      const raw = storage.getItem(key);
      return typeof raw === "string" ? raw.trim() : "";
    } catch {
      return "";
    }
  };
  const removeKey = (key: string): void => {
    if (!storage || typeof storage.removeItem !== "function") return;
    try {
      storage.removeItem(key);
    } catch {}
  };

  const current = readTrimmed(REMOTE_LOGIN_CLIENT_ID_KEY);
  if (REMOTE_LOGIN_CLIENT_ID_UUID_PATTERN.test(current)) {
    removeKey(LEGACY_REMOTE_LOGIN_CLIENT_ID_KEY);
    try {
      if (storage && storage.getItem(REMOTE_LOGIN_CLIENT_ID_KEY) !== current) {
        storage.setItem(REMOTE_LOGIN_CLIENT_ID_KEY, current);
      }
    } catch {}
    return current;
  }

  const legacy = readTrimmed(LEGACY_REMOTE_LOGIN_CLIENT_ID_KEY);
  const legacyValid = REMOTE_LOGIN_CLIENT_ID_UUID_PATTERN.test(legacy);
  if (legacy && !legacyValid) {
    removeKey(LEGACY_REMOTE_LOGIN_CLIENT_ID_KEY);
  }

  let resolved = legacyValid ? legacy : "";
  if (!resolved) {
    if (useDefaultStorage && REMOTE_LOGIN_CLIENT_ID_UUID_PATTERN.test(fallbackLoginClientId)) {
      resolved = fallbackLoginClientId;
    } else {
      resolved = generateRemoteLoginUuidV4();
    }
  }
  if (!resolved) return "";

  let persisted = false;
  if (storage) {
    try {
      storage.setItem(REMOTE_LOGIN_CLIENT_ID_KEY, resolved);
      persisted = readTrimmed(REMOTE_LOGIN_CLIENT_ID_KEY) === resolved;
    } catch {
      persisted = false;
    }
  }
  if (legacyValid && persisted) {
    removeKey(LEGACY_REMOTE_LOGIN_CLIENT_ID_KEY);
  }
  if (useDefaultStorage && !persisted) {
    fallbackLoginClientId = resolved;
  }
  return resolved;
}
export let loginPageCleanup: any = null;
export function setLoginPageCleanup(value?: any): any {
  return (loginPageCleanup = value);
}
export function connectionErrorMessage(error?: any): any {
  return isNetworkFailure(error) ? "无法连接服务，请检查网络和远程访问地址后重试。" : error?.message || "连接失败，请检查网络后重试。";
}

export let sessionRequest: any = null,
  connectionPollVersion: any = 0;
export function setSessionRequest(value?: any): any {
  return (sessionRequest = value);
}
export function setConnectionPollVersion(value?: any): any {
  return (connectionPollVersion = value);
}
export const sessionRecoveryReads = new WeakMap<any, any>();
export let connectionCycleVersion: any = 0,
  connectionRtt: any = null;
export function setConnectionCycleVersion(value?: any): any {
  return (connectionCycleVersion = value);
}
export function setConnectionRtt(value?: any): any {
  return (connectionRtt = value);
}
export let connectionLatencyVersion: any = 0,
  connectionLatencyFloor: any = 0,
  connectionRouteSignature: any = "",
  connectionLatencyRefresh: any = null;
export function setConnectionLatencyVersion(value?: any): any {
  return (connectionLatencyVersion = value);
}
export function setConnectionLatencyFloor(value?: any): any {
  return (connectionLatencyFloor = value);
}
export function setConnectionRouteSignature(value?: any): any {
  return (connectionRouteSignature = value);
}
export function setConnectionLatencyRefresh(value?: any): any {
  return (connectionLatencyRefresh = value);
}
export const channelRtts = new Map<any, any>();
// 用户要求简化连接状态的悬停说明，只保留延迟含义和点击操作。
export const connectionRttDescription = "连接往返延迟，点击探测并刷新会话。";
export function cancelConnectionProbe({ preserveDisplay = false }: any = {}): any {
  sessionRequest?.controller.abort();
  sessionRequest = null;
  if (preserveDisplay) return;
  connectionLatencyFloor = ++connectionLatencyVersion;
  channelRtts.clear();
  connectionRtt = null;
}
export function currentChannelMeasurements(): any {
  return remoteChannelRoutes().map((route: any) => {
    const measurement: any = channelRtts.get(route.origin);
    const current: any =
      isTransportConnected() &&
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
export function markMessageChannelUnavailable(origin?: any, observed?: any): any {
  if (!isTransportConnected() || getPageLeaving()) return;
  const previous: any = observed.find((measurement: any) => measurement.origin === origin);
  if (
    !previous ||
    previous.deviceId !== session?.device.id ||
    previous.nativeVersion !== getNativeConnectionVersion() ||
    previous.connectionVersion !== connectionCycleVersion ||
    previous.latencyVersion < connectionLatencyFloor
  )
    return;
  const latest: any = currentChannelMeasurements().find((measurement: any) => measurement.origin === origin);
  // 旧发送结果不能覆盖后续已完成的连接测量，也不能污染新入口。
  if (!latest || (latest.status !== "unknown" && latest !== previous)) return;
  channelRtts.set(previous.origin, { ...previous, status: "unavailable", latencyVersion: ++connectionLatencyVersion });
  renderConnectionIndicator();
}
export interface ConnectionIndicatorChannelSnapshot {
  readonly name: string;
  readonly origin?: string;
  readonly status: "online" | "pending" | "unavailable" | "unknown";
  readonly rttMs?: number | null;
}

export interface ConnectionIndicatorSnapshot {
  readonly connected: boolean;
  readonly connecting: boolean;
  readonly reconnecting: boolean;
  readonly rttMs: number | null;
  readonly probing: boolean;
  readonly dual: boolean;
  readonly channels?: readonly ConnectionIndicatorChannelSnapshot[];
}

const connectionIndicatorListeners = new Set<(snapshot: ConnectionIndicatorSnapshot) => void>();

export function subscribeConnectionIndicator(listener: (snapshot: ConnectionIndicatorSnapshot) => void): () => void {
  connectionIndicatorListeners.add(listener);
  return () => {
    connectionIndicatorListeners.delete(listener);
  };
}

function buildConnectionIndicatorView(): any {
  // 顶栏描述 Harness 通道，不把当前会话实例（尤其是默认 Codex）的健康状态当作整站连接。
  const connected = isTransportConnected();
  // 鉴权完成、首个 WS 握手未结束时只展示连接中，不能放开需要真实在线的操作。
  const connecting = !connected && getTransportConnected() === null && stream?.readyState === EventSource.CONNECTING;
  const measured: any =
    connected &&
    connectionRtt?.deviceId === session?.device.id &&
    connectionRtt.nativeVersion === getNativeConnectionVersion() &&
    connectionRtt.connectionVersion === connectionCycleVersion
      ? connectionRtt
      : null;
  const activeRoutes: any = remoteChannelRoutes();
  const dual = activeRoutes.length > 1;
  const currentMeasurements: any = currentChannelMeasurements();
  const measurements: any = dual
    ? activeRoutes.map((route: any) => {
        const measurement: any = currentMeasurements.find((measurement: any) => measurement.origin === route.origin);
        return { name: route.name, origin: route.origin, measurement: measurement?.status === "unknown" ? null : measurement };
      })
    : [];
  const probing: any = Boolean(connectionRecoveryRequest?.scope === privateInputScope(session) && connectionRecoveryRequest?.quiet !== true);
  const reconnecting: any = typeof connectionReconnecting === "boolean" && connectionReconnecting;
  const ready = (measurement: any) => measurement?.status === "ready" && Number.isFinite(measurement.milliseconds) && measurement.milliseconds >= 0;
  const channels: ConnectionIndicatorChannelSnapshot[] | undefined = dual
    ? measurements.map(({ name, origin, measurement }: any) => {
        const status: ConnectionIndicatorChannelSnapshot["status"] =
          !connected && !connecting
            ? "unavailable"
            : reconnecting
              ? "pending"
              : ready(measurement)
                ? "online"
                : measurement?.status === "unavailable"
                  ? "unavailable"
                  : "pending";
        return {
          name,
          origin,
          status,
          rttMs: status === "online" ? measurement.milliseconds : null,
        };
      })
    : undefined;
  const rttMs = measured && Number.isFinite(measured.milliseconds) && measured.milliseconds >= 0 ? measured.milliseconds : null;
  return {
    connected,
    connecting,
    measured,
    measurements,
    dual,
    probing,
    reconnecting,
    snapshot: { connected, connecting, reconnecting, rttMs, probing, dual, ...(channels ? { channels } : {}) } satisfies ConnectionIndicatorSnapshot,
  };
}

export function readConnectionIndicatorSnapshot(): ConnectionIndicatorSnapshot {
  return buildConnectionIndicatorView().snapshot;
}

export function renderConnectionIndicator(): any {
  setRemoteChannelMeasurements(currentChannelMeasurements());
  const view: any = buildConnectionIndicatorView();
  for (const listener of [...connectionIndicatorListeners]) {
    try {
      listener(view.snapshot);
    } catch {}
  }
  const node: any = $("#connection-state");
  // 若顶栏按钮已由 React ConnectionStateButton（data-slot="connection-state"）接管，仅走订阅快照驱动，
  // 绝不命令式覆写其 DOM 子树以免破坏 React 虚拟 DOM。
  if (!node || node.getAttribute?.("data-slot") === "connection-state") return;
  node.disabled = view.probing;
  node.setAttribute("aria-busy", String(view.probing));
  renderConnectionLatency(node, {
    connected: view.connected || view.connecting,
    measured: view.measured,
    measurements: view.measurements,
    dual: view.dual,
    reconnecting: view.reconnecting,
  });
}
function renderConnectionLatency(node: any, { connected, measured, measurements, dual, reconnecting = false }: any): any {
  const ready = (measurement: any) => measurement?.status === "ready" && Number.isFinite(measurement.milliseconds) && measurement.milliseconds >= 0;
  if (dual) {
    const rows: any = measurements.map(({ name, measurement }: any) => {
      const row: any = document.createElement("span");
      // 用户要求探测改为静默探测（不切换“正在探测…”，保持当前延迟/重连/断连显示），后台照常探测；
      // 软重连宽限期内双通道统一以中性 pending 展示“重连中…”，避免残留过期绿色延迟掩盖重连状态。
      const status: any = !connected
        ? "连接中断"
        : reconnecting
          ? "重连中…"
          : ready(measurement)
            ? formatDurationMs(measurement.milliseconds)
            : measurement?.status === "unavailable"
              ? "暂不可用"
              : "测量中…";
      const cls: any = !connected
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
  const online: any = !reconnecting && (dual ? connected && measurements.some(({ measurement }: any) => ready(measurement)) : !!measured);
  node.classList.toggle("dual-channel", dual);
  node.title = connectionRttDescription;
  node.setAttribute(
    "aria-label",
    `${dual ? measurements.map((_?: any, index?: any) => node.children[index].textContent).join("；") : node.textContent}。${connectionRttDescription}`,
  );
  node.classList.toggle("online", online);
  node.classList.toggle("pending", connected && (!online || reconnecting));
}

export let stream: any = null;
export function setStream(value?: any): any {
  return (stream = value);
}
// 短暂网络波动/Wi-Fi 切换软重连宽限态：宽限期内保持界面交互不断流，超时仍未恢复才降级为硬离线。
export let connectionReconnecting: any = false;
export function setConnectionReconnecting(value?: any): any {
  return (connectionReconnecting = Boolean(value));
}
export let connectionOfflineGraceTimer: any = null;
export function setConnectionOfflineGraceTimer(value?: any): any {
  return (connectionOfflineGraceTimer = value);
}
export let connectionGraceDeadline: any = 0;
export function setConnectionGraceDeadline(value?: any): any {
  return (connectionGraceDeadline = value);
}
export let connectionGraceExpireHandler: any = null;
export function setConnectionGraceExpireHandler(value?: any): any {
  return (connectionGraceExpireHandler = value);
}
export let connectionFastProbeTimer: any = null;
export function setConnectionFastProbeTimer(value?: any): any {
  return (connectionFastProbeTimer = value);
}
export let connectionFastProbeStep: any = 0;
export function setConnectionFastProbeStep(value?: any): any {
  return (connectionFastProbeStep = value);
}
export let connectionOfflinePending: any = false;
export function setConnectionOfflinePending(value?: any): any {
  return (connectionOfflinePending = Boolean(value));
}
export let foregroundReadsRetired: any = false;
export function setForegroundReadsRetired(value?: any): any {
  return (foregroundReadsRetired = Boolean(value));
}
export let connectionWasReconnectingBeforeHide: any = false;
export function setConnectionWasReconnectingBeforeHide(value?: any): any {
  return (connectionWasReconnectingBeforeHide = Boolean(value));
}
// 单一网络环境权威事实源（Single Source of Truth）：
// 将两种语义正交拆离：
// 1) 1500ms 瞬时原生保护窗（nativeHoldUntil / nativeHoldOnline）：屏蔽切网瞬间 WebView 滞后 50~500ms 到达的反向 window.offline/online，到期自动失效绝不粘滞；
// 2) 滞后覆盖（overrideOnline）：仅在原生/HTTP 判定与当前 navigator.onLine 确实矛盾时置位，一旦 navigator.onLine 追平在 isNetworkOnline() 读取时即刻自动卸载。
export const networkAuthority: any = {
  overrideOnline: null,
  nativeHoldOnline: null,
  nativeHoldUntil: 0,
  priority: 0,
  generation: 0,
  reason: "",
  updatedAt: 0,
};
const NATIVE_AUTHORITY_HOLD_MS = 1500;
let pendingNetworkProbeCancel: any = null;
export function setPendingNetworkProbeCancel(cancel?: any): any {
  pendingNetworkProbeCancel = typeof cancel === "function" ? cancel : null;
}
export function cancelPendingNetworkProbeTimer({ minPriority = Infinity }: any = {}): any {
  pendingNetworkProbeCancel?.(minPriority);
}
export function isNativeAuthorityProtected(now: any = Date.now()): any {
  return typeof networkAuthority.nativeHoldOnline === "boolean" && networkAuthority.nativeHoldUntil > now;
}
export function syncNativeHoldOverride(now: any = Date.now()): any {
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
export function isNetworkOnline(): any {
  const now: any = Date.now();
  const navOnline = browserNetworkAvailable();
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
export function setNetworkAuthority({ online = null, priority = 0, reason = "", force = false }: any = {}): any {
  const now: any = Date.now();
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
export function clearNetworkAuthority(): any {
  return setNetworkAuthority({ online: null, priority: 0, reason: "reset", force: true });
}
export function noteHttpNetworkReachable(requestGeneration: any = undefined, { manual = false }: any = {}): any {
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
export let sidebarTimer: any = null,
  refreshTimer: any = null;
export function setSidebarTimer(value?: any): any {
  return (sidebarTimer = value);
}
export function setRefreshTimer(value?: any): any {
  return (refreshTimer = value);
}
export let streamRetry: any = null,
  streamBackoff: any = 1000;
export function setStreamRetry(value?: any): any {
  return (streamRetry = value);
}
export function setStreamBackoff(value?: any): any {
  return (streamBackoff = value);
}
export let connectionPollPending: any = null;
export function setConnectionPollPending(value?: any): any {
  return (connectionPollPending = value);
}
export let connectionRecoveryRequest: any = null;
export function setConnectionRecoveryRequest(value?: any): any {
  return (connectionRecoveryRequest = value);
}
export let recoveryErrorSilenceDepth: any = 0;
export let connecting: any = null;
export function setConnecting(value?: any): any {
  return (connecting = value);
}
let refreshRequest: any = null;
export function setRefreshRequest(value?: any): any {
  return (refreshRequest = value);
}
export let foregroundReadGeneration: any = 0;
export function setForegroundReadGeneration(value?: any): any {
  return (foregroundReadGeneration = value);
}
export function withRecoveryErrorSilence(task?: any): any {
  recoveryErrorSilenceDepth++;
  return Promise.resolve()
    .then(task)
    .finally(() => {
      recoveryErrorSilenceDepth--;
    });
}
export async function refreshAll({ fresh = false }: any = {}): Promise<any> {
  if (!session || getPageLeaving() || document.hidden) return;
  const generation = foregroundReadGeneration;
  if (refreshRequest?.deviceId === session.device.id && refreshRequest.generation === generation) {
    if (fresh) refreshRequest.again = true;
    return refreshRequest.promise;
  }
  const deviceId: any = session?.device.id;
  const request: any = { deviceId, generation, again: false, promise: null };
  const promise: any = (async () => {
    do {
      if (generation !== foregroundReadGeneration) return;
      request.again = false;
      const sidebarRead: any = loadSidebar(null, { fresh }).catch(() => null);
      const id: any =
        readMainSessionState().selectedId || (!readMainSessionState().creating ? new URLSearchParams(location.hash.slice(1)).get("thread") : null);
      try {
        await (id ? (readMainSessionState().selectedId ? reloadThread() : selectThread(id, { closeSidebar: false })) : Promise.resolve());
      } catch (error: any) {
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
export function recordRuntimeDiagnostic(name?: any, fields: any = {}): any {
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
export function isCurrentConnectionContext({ source, deviceId, nativeVersion, connectionVersion, pollVersion }: any): any {
  return (
    !getPageLeaving() &&
    stream === source &&
    session?.device.id === deviceId &&
    nativeVersion === getNativeConnectionVersion() &&
    connectionVersion === connectionCycleVersion &&
    pollVersion === connectionPollVersion
  );
}
