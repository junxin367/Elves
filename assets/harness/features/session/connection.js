// 连接状态：会话探测与连接状态切换、线路配置变化观测；线路延迟测量与连接指示器在 connection-state.js。

import { observeChannelConfiguration, remoteChannelRoutes } from "../../channels.js";
import {
  reconnectChangedAuthorization, renderApprovals, scheduleMessages, syncSharedSettings, updateComposer
} from "../../core/actions.js";
import { notifySidePanesConnectionChanged, readMainSessionState } from "../../core/pane-registry.js";
import {
  getConnected, getNativeConnectionVersion, getPageLeaving, session, setConnected, setSession,
  setTransportConnected, getTransportConnected
} from "../../core/state.js";
import { recoveryStore } from "../../core/stores.js";
import { api, promoteReadPriority } from "../api.js";
import { syncAppearanceThemeControls } from "../appearance/theme.js";
import { recoveryGeneration } from "../composer/drafts.js";
import { reloadScheduledMessages, retireScheduledMessageRead } from "../composer/scheduled-message.js";
import {
  messageSkillLoadScope, setMessageSkillLoadScope, skillLoading, skillScope
} from "../composer/skill-catalog.js";
import { stopGoalLiveTimer, syncGoalLiveTimer } from "../goal/state.js";
import { resumePendingGoalEditReceipts } from "../goal/status.js";
import { backendAvailable, privateInputScope } from "./capabilities.js";
import {
  channelRtts, connectionCycleVersion, connectionFastProbeTimer, connectionGraceDeadline,
  connectionGraceExpireHandler, connectionLatencyFloor, connectionLatencyRefresh,
  connectionLatencyVersion, connectionOfflineGraceTimer, connectionOfflinePending,
  connectionPollVersion, connectionReconnecting, connectionRouteSignature, connectionRtt,
  isNetworkOnline, networkAuthority, noteHttpNetworkReachable, recordRuntimeDiagnostic, refreshAll,
  renderConnectionIndicator, sessionRecoveryReads, sessionRequest, setConnectionCycleVersion,
  setConnectionFastProbeStep, setConnectionFastProbeTimer, setConnectionGraceDeadline,
  setConnectionGraceExpireHandler, setConnectionLatencyFloor, setConnectionLatencyRefresh,
  setConnectionLatencyVersion, setConnectionOfflineGraceTimer, setConnectionOfflinePending,
  setConnectionReconnecting, setConnectionRouteSignature, setConnectionRtt, setSessionRequest, stream
} from "./connection-state.js";
import { stopRelatedSessionTimers } from "./related-state.js";
import { scheduleRelatedOperationCheck } from "./related.js";
import { checkPendingCompactionReceipt } from "../conversation/compaction.js";
import { threadDeletions } from "../sidebar/deletion-state.js";
import { checkThreadDeletion } from "../sidebar/thread-deletion.js";

export function readConnectionSession(signal, recoveryObservation = undefined, { resourcePriority = "foreground", recoveryProbe = false } = {}) {
  const deviceId = session?.device.id;
  const source = stream;
  const nativeVersion = getNativeConnectionVersion();
  const connectionVersion = connectionCycleVersion;
  const pollVersion = connectionPollVersion;
  const networkGeneration = typeof networkAuthority === "object" && networkAuthority
    ? networkAuthority.generation : 0;
  // 复用在途 sessionRequest 必须匹配发起时的 networkGeneration，杜绝断网后轮询复用断网前旧请求冒领新代次。
  if (sessionRequest && sessionRequest.deviceId === deviceId && sessionRequest.nativeVersion === nativeVersion
      && sessionRequest.connectionVersion === connectionVersion && sessionRequest.source === source
      && sessionRequest.pollVersion === pollVersion && sessionRequest.networkGeneration === networkGeneration) {
    promoteReadPriority(sessionRequest, resourcePriority);
    return sessionRequest.promise;
  }
  // 放弃复用并即将覆写全局 sessionRequest 时，立即 abort 旧请求释放 channels.js connectionProbes 槽位，
  // 既防止新代次跨层复用到断网前在途 probe 冒领新代次，也防止旧请求沦为孤儿令 cancelConnectionProbe() 失效卡死新网恢复 15s。
  if (sessionRequest) {
    const staleRequest = sessionRequest;
    setSessionRequest(null);
    staleRequest.controller.abort();
  }
  const controller = new AbortController();
  const latencyVersion = setConnectionLatencyVersion(connectionLatencyVersion + 1);
  const abort = () => controller.abort();
  if (signal?.aborted) abort();
  else signal?.addEventListener("abort", abort, { once: true });
  const request = { deviceId, source, nativeVersion, connectionVersion, pollVersion, networkGeneration, controller,
    startedAt: Date.now(), recoveryGeneration, resourcePriority, apiStarted: false, releasePriority: null, promise: null };
  request.promise = (async () => {
      let expected = recoveryObservation;
      if (expected === undefined) {
        try { expected = await recoveryStore.observe(); }
        catch { expected = null; }
      }
      if (controller.signal.aborted) {
        throw Object.assign(new Error("连接已取消，请重试。"), { connectionProbeAborted: true });
      }
      const startedAt = performance.now();
      request.apiStarted = true;
      const latest = await api("/api/session", undefined, undefined, controller.signal,
        {
          resourcePriority: request.resourcePriority,
          recoveryProbe,
          onChannelLatency: measurement => {
            if (latencyVersion < connectionLatencyFloor || controller.signal.aborted || getPageLeaving()
                || session?.device.id !== deviceId || stream !== source || pollVersion !== connectionPollVersion
                || nativeVersion !== getNativeConnectionVersion() || connectionVersion !== connectionCycleVersion) return;
            if ((channelRtts.get(measurement.origin)?.latencyVersion ?? 0) > latencyVersion) return;
            channelRtts.set(measurement.origin, { ...measurement, deviceId, nativeVersion, connectionVersion, latencyVersion });
            renderConnectionIndicator();
          }
        });
      const elapsed = performance.now() - startedAt;
      const sameDevice = deviceId === undefined ? !session : session?.device.id === deviceId;
      if (sessionRequest === request && !controller.signal.aborted && sameDevice
          && stream === source && pollVersion === connectionPollVersion
          && nativeVersion === getNativeConnectionVersion() && connectionVersion === connectionCycleVersion
          && typeof latest.device?.id === "string"
          && Number.isFinite(elapsed) && elapsed >= 0) {
        setConnectionRtt({ deviceId: latest.device.id, nativeVersion, connectionVersion, milliseconds: elapsed });
      }
      const result = session && session.device.id === deviceId && nativeVersion !== getNativeConnectionVersion()
        ? { ...latest, serviceConnected: session.serviceConnected } : latest;
      sessionRecoveryReads.set(result, { expected, requestGeneration: request.recoveryGeneration, networkGeneration });
      return result;
    })()
    .catch(error => {
      if (controller.signal.aborted && error && typeof error === "object") {
        error.connectionProbeAborted = true;
      }
      throw error;
    })
    .finally(() => {
      signal?.removeEventListener("abort", abort);
      request.releasePriority?.();
      if (sessionRequest === request) setSessionRequest(null);
    });
  setSessionRequest(request);
  return request.promise;
}
export async function syncConnectionState(source = stream, { recoveryProbe = false, preserveGrace = false, reason = "route-change" } = {}) {
  const deviceId = session?.device.id;
  const nativeVersion = getNativeConnectionVersion(), connectionVersion = connectionCycleVersion;
  const pollVersion = connectionPollVersion;
  const requestNetworkGen = typeof networkAuthority === "object" && networkAuthority
    ? networkAuthority.generation : undefined;
  const isCurrent = () => !getPageLeaving() && stream === source && session?.device.id === deviceId
    && nativeVersion === getNativeConnectionVersion() && connectionVersion === connectionCycleVersion
    && pollVersion === connectionPollVersion;
  let latest;
  try {
    latest = await readConnectionSession(undefined, undefined, { recoveryProbe });
  } catch (error) {
    // 主动恢复、跨 networkGeneration 主动 abort（如新请求覆写 sessionRequest）或已切入离线时静默退役旧探测；
    // 若仅是同在线态合并复用探测（未 abort 且网络仍在线）遇到真实网络错误（如 DNS 预热），则正常抛错触发快探与 resume-open。
    const networkGenChanged = requestNetworkGen !== undefined
      && typeof networkAuthority === "object" && networkAuthority
      && requestNetworkGen !== networkAuthority.generation;
    const abortedOrOfflineAfterGenChange = networkGenChanged
      && (error?.connectionProbeAborted === true
        || error?.name === "AbortError"
        || !(typeof isNetworkOnline === "function" ? isNetworkOnline() : globalThis.navigator?.onLine !== false));
    if (!isCurrent() || abortedOrOfflineAfterGenChange) return false;
    // 在线态切网（Wi-Fi↔5G 无 offline 事件）或已在宽限期内遇到单次探测失败时，
    // 先进入/维持软重连宽限态（由快探或到期统一判定），绝不直接打入硬离线。
    if (preserveGrace && getConnected() && typeof beginConnectionGrace === "function") {
      beginConnectionGrace({ reason, graceMs: typeof CONNECTION_FLUCTUATION_GRACE_MS === "number" ? CONNECTION_FLUCTUATION_GRACE_MS : 6000 });
    } else if (!(preserveGrace && getConnected() && typeof connectionReconnecting === "boolean" && connectionReconnecting)) {
      setConnection(false);
    }
    throw error;
  }
  if (!isCurrent()) return false;
  const effectiveNetworkGen = (typeof sessionRecoveryReads !== "undefined"
    ? sessionRecoveryReads.get(latest)?.networkGeneration : undefined) ?? requestNetworkGen;
  // 若本次 HTTP 请求真实发起后网络权威代次已切入离线（浏览器 window.offline 或原生断网），
  // 则此迟到响应属于断网前在途请求，直接丢弃，绝不闪回绿灯或清空刚建立的 4.5s 断网宽限。
  if (effectiveNetworkGen !== undefined && typeof networkAuthority === "object" && networkAuthority
      && effectiveNetworkGen !== networkAuthority.generation
      && (typeof isNetworkOnline === "function" ? !isNetworkOnline() : globalThis.navigator?.onLine === false)) {
    return false;
  }
  if (privateInputScope(latest) !== privateInputScope(session)) {
    await reconnectChangedAuthorization();
    return false;
  }
  setSession(latest);
  syncSharedSettings(latest);
  const serviceOk = backendAvailable(latest);
  if (serviceOk && typeof noteHttpNetworkReachable === "function") {
    noteHttpNetworkReachable(effectiveNetworkGen, { manual: reason === "manual" });
  }
  const streamOpen = source?.readyState === EventSource.OPEN;
  // HTTP 已在新网络恢复而 WS 仍在握手时，若处于波动宽限期则保持宽限态等待 WS 握手（不反复重置 WS 退避），避免先闪红再变绿。
  const keepSoftGrace = preserveGrace && getConnected() && typeof connectionReconnecting === "boolean"
    && connectionReconnecting && serviceOk && !streamOpen;
  if (keepSoftGrace) {
    renderConnectionIndicator();
  } else {
    setConnection(serviceOk && streamOpen, { transport: streamOpen });
  }
  // 会话能力快照可能更新了非主面板后端的服务可用状态，须通知侧边面板按各自后端刷新连接态。
  if (typeof notifySidePanesConnectionChanged === "function") notifySidePanesConnectionChanged(streamOpen);
  renderApprovals();
  return true;
}
export async function refreshConnectedSession(source = stream) {
  // 事件通道可能先于网页请求线路恢复；等待测速清除旧退避后再补读。
  const applied = await syncConnectionState(source);
  if (!applied) return false;
  await refreshAll({ fresh: true });
  return true;
}
export function setConnection(value, { transport = undefined } = {}) {
  if (typeof clearConnectionGrace === "function") {
    clearConnectionGrace({ keepOfflinePending: !value && connectionOfflinePending, render: false });
  }
  const prevTransport = typeof getTransportConnected() === "boolean" ? getTransportConnected() : null;
  const nextTransport = typeof transport === "boolean" ? transport : !!value;
  if (typeof setTransportConnected === "function") setTransportConnected(nextTransport);
  const transportChanged = prevTransport !== nextTransport;
  const changed = getConnected() !== value;
  const restored = !getConnected() && value;
  if (getConnected() && !value) {
    setConnectionCycleVersion(connectionCycleVersion + 1);
    retireScheduledMessageRead();
  }
  setConnected(value);
  // 复用同一前台、会话的读取；即使返回时 WebSocket 未断开，也要补上后台错过的定时消息变化。
  if (value && readMainSessionState().selectedId) void reloadScheduledMessages(readMainSessionState().selectedId, { onlyIfNeeded: true });
  if (value && readMainSessionState().selectedId && !document.hidden) {
    // 用户要求普通等待不弹回执：服务已返回“处理中”的删除和压缩由现有探测核对，不依赖用户点击横幅。
    checkPendingCompactionReceipt(readMainSessionState().selectedId);
  }
  if ((value || nextTransport) && !document.hidden && session?.device?.id && !session.readOnly) {
    for (const record of threadDeletions.values()) {
      if (record?.state === "pending" && record.deviceId === session.device.id) {
        void checkThreadDeletion(record, { background: true, followPending: true, fromConnection: !restored });
      }
    }
    if (typeof resumePendingGoalEditReceipts === "function") resumePendingGoalEditReceipts();
  }
  if (changed) recordRuntimeDiagnostic("connection.state");
  if (!value) stopRelatedSessionTimers();
  else scheduleRelatedOperationCheck();
  if (restored && messageSkillLoadScope && skillScope !== messageSkillLoadScope && !skillLoading) {
    setMessageSkillLoadScope(""); scheduleMessages();
  }
  if (!value) { setConnectionRtt(null); channelRtts.clear(); }
  else if (connectionRtt && (connectionRtt.deviceId !== session?.device.id
      || connectionRtt.nativeVersion !== getNativeConnectionVersion()
      || connectionRtt.connectionVersion !== connectionCycleVersion)) setConnectionRtt(null);
  renderConnectionIndicator();
  updateComposer();
  if (typeof syncGoalLiveTimer === "function") syncGoalLiveTimer();
  else if (!value) stopGoalLiveTimer();
  if (changed) syncAppearanceThemeControls?.();
  if ((changed || transportChanged) && typeof notifySidePanesConnectionChanged === "function") notifySidePanesConnectionChanged(nextTransport);
  if (changed && readMainSessionState().selectedId && typeof scheduleMessages === "function") scheduleMessages();
  if (readMainSessionState().thread?.requests?.some(request => request.method === "remote/requestUserInputAsync")) renderApprovals();
}
// 用户要求优化手机端 Wi-Fi 切换与短时网络波动探测：
// 已在线时遇到短暂断流/offline/单次轮询失败，先进入 4.5s～6s 软重连宽限期（仅顶栏柔和显示“重连中…”），
// 保持编辑框焦点、浮层菜单与按钮交互不中断；宽限期满仍未恢复再正式切入硬离线。
export const CONNECTION_FLUCTUATION_GRACE_MS = 6000;
export const CONNECTION_OFFLINE_GRACE_MS = 4500;
export function clearConnectionGrace({ keepOfflinePending = false, render = true } = {}) {
  clearTimeout(connectionOfflineGraceTimer); setConnectionOfflineGraceTimer(null);
  setConnectionGraceDeadline(0);
  setConnectionGraceExpireHandler(null);
  clearTimeout(connectionFastProbeTimer); setConnectionFastProbeTimer(null);
  setConnectionFastProbeStep(0);
  if (!keepOfflinePending) setConnectionOfflinePending(false);
  const wasReconnecting = connectionReconnecting;
  setConnectionReconnecting(false);
  if (render && wasReconnecting) renderConnectionIndicator();
}
// 切换会话/新建会话/切后端实例时同步连接态：
// 后端不可用必须立即反映为离线；若后端可用且正处于软重连宽限期（无论底层 WS 是否处于半开假 OPEN），
// 保留宽限态不误清回绿色在线、不触发硬离线、也不递增 connectionCycleVersion 废掉在途探测。
export function syncConnectionForActiveBackend(latest = session) {
  const serviceOk = backendAvailable(latest);
  const streamOpen = stream?.readyState === EventSource.OPEN;
  if (serviceOk && getConnected() && typeof connectionReconnecting === "boolean" && connectionReconnecting) {
    renderConnectionIndicator();
    return;
  }
  // 统一消费单一网络事实源：处于离线或离线宽限待确认态时，即使底层流尚未完成拆链，
  // 切换/新建会话也绝不能借残留 stream.readyState===OPEN 把硬离线复活为假在线。
  const networkOk = (typeof isNetworkOnline === "function" ? isNetworkOnline() : globalThis.navigator?.onLine !== false)
    && !(typeof connectionOfflinePending === "boolean" && connectionOfflinePending);
  if (!getConnected() && !networkOk) {
    const wasTransport = getTransportConnected() === true;
    if (typeof setTransportConnected === "function") setTransportConnected(false);
    renderConnectionIndicator();
    if (wasTransport && typeof notifySidePanesConnectionChanged === "function") notifySidePanesConnectionChanged(false);
    return;
  }
  const transportOk = streamOpen && networkOk;
  setConnection(serviceOk && transportOk, { transport: transportOk });
}
export function beginConnectionGrace({
  reason = "network-error",
  graceMs = CONNECTION_FLUCTUATION_GRACE_MS,
  onExpire = null,
  clearExpireHandler = false,
  extend = false
} = {}) {
  if (!getConnected() || getPageLeaving() || !session) return false;
  const wasReconnecting = connectionReconnecting;
  setConnectionReconnecting(true);
  if (clearExpireHandler) {
    // 网络已切回在线恢复探测：立刻撤销旧离线拆流处理器，绝不允许旧倒计时反杀正在握手的新 WS。
    setConnectionGraceExpireHandler(null);
  }
  if (typeof onExpire === "function") {
    // 只保留单个幂等清理处理器，避免 window.offline 与原生离线事件重复叠加导致到期执行两次退役和断线。
    setConnectionGraceExpireHandler(onExpire);
  }
  if (!wasReconnecting) {
    recordRuntimeDiagnostic("connection.state", { reason, phase: "pending" });
    renderConnectionIndicator();
  }
  const now = Date.now();
  const nextDeadline = now + Math.max(0, Number(graceMs) || 0);
  const shouldArmTimer = connectionOfflineGraceTimer === null
    || (extend && nextDeadline > connectionGraceDeadline)
    || (!extend && connectionGraceDeadline > 0 && nextDeadline < connectionGraceDeadline);
  if (shouldArmTimer) {
    clearTimeout(connectionOfflineGraceTimer);
    setConnectionGraceDeadline(nextDeadline);
    const expectedDeviceId = session.device.id;
    const expectedNative = getNativeConnectionVersion();
    const expectedCycle = connectionCycleVersion;
    setConnectionOfflineGraceTimer(setTimeout(() => {
      const expireHandler = connectionGraceExpireHandler;
      setConnectionOfflineGraceTimer(null);
      setConnectionGraceDeadline(0);
      setConnectionGraceExpireHandler(null);
      if (getPageLeaving() || !session || session.device.id !== expectedDeviceId
          || getNativeConnectionVersion() !== expectedNative || connectionCycleVersion !== expectedCycle
          || !connectionReconnecting) return;
      // 仅当既未收到待处理离线事件、网络权威源判定在线、且底层流已 OPEN 时才发起一次最终核对，
      // 且不提前 clearConnectionGrace 闪回绿色在线：核对成功才切绿，失败立刻转硬离线。
      const networkOnline = typeof isNetworkOnline === "function"
        ? isNetworkOnline()
        : globalThis.navigator?.onLine !== false;
      if (stream?.readyState === EventSource.OPEN && networkOnline && !connectionOfflinePending) {
        void syncConnectionState(stream).catch(() => {});
        return;
      }
      clearConnectionGrace({ keepOfflinePending: connectionOfflinePending, render: false });
      // 若到期时网络权威源已恢复在线且无待处理离线（如新 WS 仍在握手中），绝不执行过期离线拆流回调，
      // 仅平滑转入硬离线提示并保留正在握手的底层连接继续完成重连。
      if (typeof expireHandler === "function" && (!networkOnline || connectionOfflinePending)) expireHandler();
      else setConnection(false);
    }, Math.max(0, nextDeadline - now)));
  }
  return true;
}
// 线路配置变化时重置延迟测量；存在多条线路时立即重新探测。
export function installChannelConfigurationObserver() {
  observeChannelConfiguration(configuration => {
    const routes = remoteChannelRoutes();
    const signature = [configuration?.serverId || "", ...routes.map(route => route.origin)].join("\n");
    if (signature === connectionRouteSignature) return;
    setConnectionRouteSignature(signature);
    setConnectionLatencyFloor(setConnectionLatencyVersion(connectionLatencyVersion + 1));
    channelRtts.clear();
    setConnectionRtt(null);
    renderConnectionIndicator();
    clearTimeout(connectionLatencyRefresh);
    if (routes.length > 1) setConnectionLatencyRefresh(setTimeout(() => {
      if (session && !getPageLeaving() && !document.hidden) void syncConnectionState().catch(() => {});
    }, 0));
  });
}
