// 连接状态：会话探测与连接状态切换、线路配置变化观测；线路延迟测量与连接指示器在 connection-state.js。
// 用户要求（第 3.1 节第 3 条 / 第 3.4 节）：本模块自 6072e9be6 原样迁移为 TypeScript，只加类型与改 import 路径，协议规则以旧模块为准。

import { observeChannelConfiguration, remoteChannelRoutes } from "../../../../../assets/harness/channels.js";
import { reconnectChangedAuthorization, renderApprovals, scheduleMessages, syncSharedSettings, updateComposer } from "../core/actions";
import { notifySidePanesConnectionChanged, readMainSessionState } from "../core/pane-registry";
import {
  getConnected,
  getNativeConnectionVersion,
  getPageLeaving,
  noteCodexAvailability,
  session,
  setConnected,
  setSession,
  setTransportConnected,
  getTransportConnected,
} from "../core/state";
import { recoveryStore } from "../core/stores";
import { api, promoteReadPriority } from "../api";
import {
  checkThreadDeletion,
  recoveryGeneration,
  reloadScheduledMessages,
  recoverWorkspace,
  resumePendingGoalEditReceipts,
  retireScheduledMessageRead,
  scheduleRelatedOperationCheck,
  syncAppearanceThemeControls,
} from "./session-lifecycle-hooks";
import { messageSkillLoadScope, setMessageSkillLoadScope, skillLoading, skillScope } from "../composer/skill-catalog";
import { syncGoalLiveTimer } from "../goal/state";
import { backendAvailable, isTransportConnected, privateInputScope } from "./capabilities";
import {
  channelRtts,
  connectionCycleVersion,
  connectionFastProbeTimer,
  connectionGraceDeadline,
  connectionGraceExpireHandler,
  connectionLatencyFloor,
  connectionLatencyRefresh,
  connectionLatencyVersion,
  connectionOfflineGraceTimer,
  connectionOfflinePending,
  connectionPollVersion,
  connectionReconnecting,
  connectionRouteSignature,
  connectionRtt,
  isCurrentConnectionContext,
  isNetworkOnline,
  networkAuthority,
  noteHttpNetworkReachable,
  recordRuntimeDiagnostic,
  refreshAll,
  renderConnectionIndicator,
  sessionRecoveryReads,
  sessionRequest,
  setConnectionCycleVersion,
  setConnectionFastProbeStep,
  setConnectionFastProbeTimer,
  setConnectionGraceDeadline,
  setConnectionGraceExpireHandler,
  setConnectionLatencyFloor,
  setConnectionLatencyRefresh,
  setConnectionLatencyVersion,
  setConnectionOfflineGraceTimer,
  setConnectionOfflinePending,
  setConnectionReconnecting,
  setConnectionRouteSignature,
  setConnectionRtt,
  setSessionRequest,
  setStream,
  stream,
} from "./connection-state";
import { stopRelatedSessionTimers } from "./related-state";
import { checkPendingCompactionReceipt } from "../conversation/compaction";
import { threadDeletions } from "../sidebar/deletion-state";

export function readConnectionSession(
  signal?: any,
  recoveryObservation: any = undefined,
  { resourcePriority = "foreground", recoveryProbe = false }: any = {},
): Promise<any> {
  const deviceId: any = session?.device.id;
  const source: any = stream;
  const nativeVersion: any = getNativeConnectionVersion();
  const connectionVersion: any = connectionCycleVersion;
  const pollVersion: any = connectionPollVersion;
  const networkGeneration: any = typeof networkAuthority === "object" && networkAuthority ? networkAuthority.generation : 0;
  // 复用在途 sessionRequest 必须匹配发起时的 networkGeneration，杜绝断网后轮询复用断网前旧请求冒领新代次。
  if (
    sessionRequest &&
    sessionRequest.deviceId === deviceId &&
    sessionRequest.nativeVersion === nativeVersion &&
    sessionRequest.connectionVersion === connectionVersion &&
    sessionRequest.source === source &&
    sessionRequest.pollVersion === pollVersion &&
    sessionRequest.networkGeneration === networkGeneration
  ) {
    promoteReadPriority(sessionRequest, resourcePriority);
    return sessionRequest.promise;
  }
  // 放弃复用并即将覆写全局 sessionRequest 时，立即 abort 旧请求释放 channels.js connectionProbes 槽位，
  // 既防止新代次跨层复用到断网前在途 probe 冒领新代次，也防止旧请求沦为孤儿令 cancelConnectionProbe() 失效卡死新网恢复 15s。
  if (sessionRequest) {
    const staleRequest: any = sessionRequest;
    setSessionRequest(null);
    staleRequest.controller.abort();
  }
  const controller: any = new AbortController();
  const latencyVersion: any = setConnectionLatencyVersion(connectionLatencyVersion + 1);
  const abort = () => controller.abort();
  if (signal?.aborted) abort();
  else signal?.addEventListener("abort", abort, { once: true });
  const request: any = {
    deviceId,
    source,
    nativeVersion,
    connectionVersion,
    pollVersion,
    networkGeneration,
    controller,
    startedAt: Date.now(),
    recoveryGeneration,
    resourcePriority,
    apiStarted: false,
    releasePriority: null,
    promise: null,
  };
  request.promise = (async () => {
    let expected: any = recoveryObservation;
    if (expected === undefined) {
      try {
        expected = await recoveryStore.observe();
      } catch {
        expected = null;
      }
    }
    if (controller.signal.aborted) {
      throw Object.assign(new Error("连接已取消，请重试。"), { connectionProbeAborted: true });
    }
    const startedAt: any = performance.now();
    request.apiStarted = true;
    const latest: any = await api("/api/session", undefined, undefined, controller.signal, {
      resourcePriority: request.resourcePriority,
      recoveryProbe,
      onChannelLatency: (measurement: any) => {
        if (
          latencyVersion < connectionLatencyFloor ||
          controller.signal.aborted ||
          getPageLeaving() ||
          session?.device.id !== deviceId ||
          stream !== source ||
          pollVersion !== connectionPollVersion ||
          nativeVersion !== getNativeConnectionVersion() ||
          connectionVersion !== connectionCycleVersion
        )
          return;
        const prevEntry: any = channelRtts.get(measurement.origin);
        // 第二轮回归（LP-0095 / LP-0519）：同代次新鲜 ready 测速结果必须允许覆盖离线期间遗留的 unavailable 标记，
        // 避免 latencyVersion 被失败递增压制导致 channels.js:220 orderedRoutes 永久锁死在不可用态。
        if ((prevEntry?.latencyVersion ?? 0) > latencyVersion && !(measurement.status === "ready" && prevEntry?.status === "unavailable")) return;
        channelRtts.set(measurement.origin, { ...measurement, deviceId, nativeVersion, connectionVersion, latencyVersion });
        renderConnectionIndicator();
      },
    });
    const elapsed: any = performance.now() - startedAt;
    const sameDevice: any = deviceId === undefined ? !session : session?.device.id === deviceId;
    if (
      sessionRequest === request &&
      !controller.signal.aborted &&
      sameDevice &&
      stream === source &&
      pollVersion === connectionPollVersion &&
      nativeVersion === getNativeConnectionVersion() &&
      connectionVersion === connectionCycleVersion &&
      typeof latest.device?.id === "string" &&
      Number.isFinite(elapsed) &&
      elapsed >= 0
    ) {
      setConnectionRtt({ deviceId: latest.device.id, nativeVersion, connectionVersion, milliseconds: elapsed });
    }
    const result: any =
      session && session.device.id === deviceId && nativeVersion !== getNativeConnectionVersion()
        ? { ...latest, serviceConnected: session.serviceConnected }
        : latest;
    sessionRecoveryReads.set(result, { expected, requestGeneration: request.recoveryGeneration, networkGeneration });
    return result;
  })()
    .catch((error: any) => {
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
// 与后台轮询共用同一条存活标准：30 秒覆盖两次服务端 15 秒心跳，不能只信半开连接残留的 OPEN。
export function hasRecentStreamActivity(source: any, now = Date.now()): boolean {
  const at = source?.lastActivityAt;
  return source?.readyState === EventSource.OPEN && typeof at === "number" && at > 0 && now >= at && now - at < 30000;
}

// 物理连接的重试归 channels.js；本窗口仅依据当前授权、事件流和网络事实投影状态。
// 后端健康事件永远不能让一条尚未通过 streamReady 的连接变为在线。
export function bindConnectionStream(source: any) {
  setStream(source);
  setTransportConnected(null);
  renderConnectionIndicator();
}

export function observeStreamActivity() {
  if (connectionReconnecting && stream?.readyState === EventSource.OPEN && isNetworkOnline() && !connectionOfflinePending) clearConnectionGrace();
}

export function observeStreamOpen() {
  if (!session || getPageLeaving() || stream?.readyState !== EventSource.OPEN || !isNetworkOnline() || connectionOfflinePending) return false;
  setConnection(backendAvailable(), { transport: true });
  return true;
}

export function observeBackendAvailability(available: boolean) {
  noteCodexAvailability(available);
  // 实例探活与传输的生命周期独立，宽限期内不要取消真实断流的到期判定。
  if (isTransportConnected() && !connectionReconnecting) {
    syncConnectionForActiveBackend();
    void syncConnectionState(stream, { reason: "backend-change" }).catch(() => {});
  }
}

export function observeStreamLoss(reason: string, disconnected: boolean) {
  const graceMs = reason === "offline" ? CONNECTION_OFFLINE_GRACE_MS : CONNECTION_FLUCTUATION_GRACE_MS;
  if (stream?.readyState !== EventSource.CLOSED && beginConnectionGrace({ reason, graceMs })) return true;
  if (disconnected) setConnection(false);
  return false;
}

// 测速、前台恢复和轮询失败都不能推翻活跃的实时流。无活动证据时先验活，宽限到期不循环续期。
export function handleSessionProbeFailure(source: any, error: any, reason: string): boolean {
  if (error?.code === 401 && !error.backendAuthRequired && !error.secondaryChannel) {
    setConnection(false);
    return false;
  }
  if (!isTransportConnected()) return false;
  if (isNetworkOnline() && !connectionOfflinePending && source?.readyState === EventSource.OPEN) {
    if (reason !== "grace-expired") source.noteNetworkChange?.({ reason: "poll", online: true });
    // 回环地址下真实 HTTP 探活失败且浏览器已处于 navigator.onLine===false（断网仿真或底层网络全断）时，
    // 不得用旧流活跃时间掩盖真实探活失败，宽限到期后必须切入离线禁用态。（fix4 G1-E：LP-0049 / LP-0176）
    const browserExplicitlyOffline = globalThis.navigator?.onLine === false;
    if (!(reason === "grace-expired" && browserExplicitlyOffline) && !(reason === "offline" && browserExplicitlyOffline) && hasRecentStreamActivity(source)) {
      if (connectionReconnecting && reason === "grace-expired") clearConnectionGrace();
      return false;
    }
  }
  if (reason === "grace-expired") {
    setConnection(false);
    return false;
  }
  const graceMs =
    reason === "offline" || (reason === "backend-change" && globalThis.navigator?.onLine === false)
      ? CONNECTION_OFFLINE_GRACE_MS
      : CONNECTION_FLUCTUATION_GRACE_MS;
  return beginConnectionGrace({ reason, graceMs });
}

// HTTP 成功只更新会话；WS 仍在握手时，既不能提前结束宽限，也不能把已断开的通道恢复成在线。
export function applyConnectionSnapshot(source: any, latest: any): boolean {
  const open = source?.readyState === EventSource.OPEN;
  if (!open && isTransportConnected()) {
    if (!connectionReconnecting) beginConnectionGrace({ reason: "stream-error" });
  } else if (open || getTransportConnected() !== null) {
    setConnection(open && backendAvailable(latest), { transport: open });
  }
  notifySidePanesConnectionChanged(isTransportConnected());
  return open;
}

export async function syncConnectionState(source: any = stream, { recoveryProbe = false, reason = "route-change" }: any = {}): Promise<any> {
  const connectionContext: any = {
    source,
    deviceId: session?.device.id,
    nativeVersion: getNativeConnectionVersion(),
    connectionVersion: connectionCycleVersion,
    pollVersion: connectionPollVersion,
  };
  const requestNetworkGen: any = typeof networkAuthority === "object" && networkAuthority ? networkAuthority.generation : undefined;
  let latest: any;
  try {
    latest = await readConnectionSession(undefined, undefined, { recoveryProbe });
  } catch (error: any) {
    // 主动恢复、跨 networkGeneration 主动 abort（如新请求覆写 sessionRequest）或已切入离线时静默退役旧探测；
    // 若仅是同在线态合并复用探测（未 abort 且网络仍在线）遇到真实网络错误（如 DNS 预热），则正常抛错触发快探与 resume-open。
    const networkGenChanged: any =
      requestNetworkGen !== undefined && typeof networkAuthority === "object" && networkAuthority && requestNetworkGen !== networkAuthority.generation;
    const abortedOrOfflineAfterGenChange: any =
      networkGenChanged && (error?.connectionProbeAborted === true || error?.name === "AbortError" || !isNetworkOnline());
    if (!isCurrentConnectionContext(connectionContext) || abortedOrOfflineAfterGenChange) return false;
    handleSessionProbeFailure(source, error, reason);
    throw error;
  }
  if (!isCurrentConnectionContext(connectionContext)) return false;
  const effectiveNetworkGen: any =
    (typeof sessionRecoveryReads !== "undefined" ? sessionRecoveryReads.get(latest)?.networkGeneration : undefined) ?? requestNetworkGen;
  // 若本次 HTTP 请求真实发起后网络权威代次已切入离线（浏览器 window.offline 或原生断网），
  // 则此迟到响应属于断网前在途请求，直接丢弃，绝不闪回绿灯或清空刚建立的 4.5s 断网宽限。
  if (
    effectiveNetworkGen !== undefined &&
    typeof networkAuthority === "object" &&
    networkAuthority &&
    effectiveNetworkGen !== networkAuthority.generation &&
    !isNetworkOnline()
  ) {
    return false;
  }
  if (privateInputScope(latest) !== privateInputScope(session)) {
    await reconnectChangedAuthorization();
    return false;
  }
  setSession(latest);
  syncSharedSettings(latest);
  noteHttpNetworkReachable(effectiveNetworkGen, { manual: reason === "manual" });
  applyConnectionSnapshot(source, latest);
  renderApprovals();
  return true;
}
export async function refreshConnectedSession(source: any = stream): Promise<any> {
  // 事件通道可能先于网页请求线路恢复；等待测速清除旧退避后再补读。
  const applied: any = await syncConnectionState(source);
  if (!applied) return false;
  if (!recoverWorkspace(true)) await refreshAll({ fresh: true });
  return true;
}
export function setConnection(value?: any, { transport = undefined }: any = {}): any {
  if (typeof clearConnectionGrace === "function") {
    clearConnectionGrace({ keepOfflinePending: !value && connectionOfflinePending, render: false });
  }
  const prevTransport: any = typeof getTransportConnected() === "boolean" ? getTransportConnected() : null;
  const nextTransport: any = typeof transport === "boolean" ? transport : !!value;
  setTransportConnected(nextTransport);
  const transportChanged: any = prevTransport !== nextTransport;
  const changed: any = getConnected() !== value;
  const restored: any = !getConnected() && value;
  if (prevTransport && !nextTransport) setConnectionCycleVersion(connectionCycleVersion + 1);
  if (getConnected() && !value) retireScheduledMessageRead();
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
    resumePendingGoalEditReceipts();
  }
  if (changed) recordRuntimeDiagnostic("connection.state");
  if (!value) stopRelatedSessionTimers();
  else scheduleRelatedOperationCheck();
  if (restored && messageSkillLoadScope && skillScope !== messageSkillLoadScope && !skillLoading) {
    setMessageSkillLoadScope("");
    scheduleMessages();
  }
  if (!nextTransport) {
    setConnectionRtt(null);
    channelRtts.clear();
  } else {
    // 第二轮回归（LP-0095 / LP-0519 / LP-0652）：传输层恢复在线后清理残留的 unavailable 通道测量，
    // 防止 channels.js:220 orderedRoutes 持续拦截恢复后的写操作与回执查询（新故障仍会重新写入 unavailable）。
    if (restored || transportChanged) {
      for (const [origin, entry] of channelRtts) {
        if (entry?.status === "unavailable") channelRtts.delete(origin);
      }
    }
    if (
      connectionRtt &&
      (connectionRtt.deviceId !== session?.device.id ||
        connectionRtt.nativeVersion !== getNativeConnectionVersion() ||
        connectionRtt.connectionVersion !== connectionCycleVersion)
    )
      setConnectionRtt(null);
  }
  renderConnectionIndicator();
  updateComposer();
  syncGoalLiveTimer();
  if (changed || transportChanged) syncAppearanceThemeControls?.();
  if (changed || transportChanged) notifySidePanesConnectionChanged(nextTransport);
  if (changed && readMainSessionState().selectedId) scheduleMessages();
  if (readMainSessionState().thread?.requests?.some((request: any) => request.method === "remote/requestUserInputAsync")) renderApprovals();
}
// 用户要求优化手机端 Wi-Fi 切换与短时网络波动探测：
// 已在线时遇到短暂断流/offline/单次轮询失败，先进入 4.5s～6s 软重连宽限期（仅顶栏柔和显示“重连中…”），
// 保持编辑框焦点、浮层菜单与按钮交互不中断；宽限期满仍未恢复再正式切入硬离线。
export const CONNECTION_FLUCTUATION_GRACE_MS = 6000;
export const CONNECTION_OFFLINE_GRACE_MS = 4500;
export function clearConnectionGrace({ keepOfflinePending = false, render = true }: any = {}): any {
  clearTimeout(connectionOfflineGraceTimer);
  setConnectionOfflineGraceTimer(null);
  setConnectionGraceDeadline(0);
  setConnectionGraceExpireHandler(null);
  clearTimeout(connectionFastProbeTimer);
  setConnectionFastProbeTimer(null);
  setConnectionFastProbeStep(0);
  if (!keepOfflinePending) setConnectionOfflinePending(false);
  const wasReconnecting: any = connectionReconnecting;
  setConnectionReconnecting(false);
  if (render && wasReconnecting) renderConnectionIndicator();
}
// 切换会话/新建会话/切后端实例时同步连接态：
// 后端不可用必须立即反映为离线；若后端可用且正处于软重连宽限期（无论底层 WS 是否处于半开假 OPEN），
// 保留宽限态不误清回绿色在线、不触发硬离线、也不递增 connectionCycleVersion 废掉在途探测。
export function syncConnectionForActiveBackend(latest: any = session): any {
  const serviceOk: any = backendAvailable(latest);
  const streamOpen: any = stream?.readyState === EventSource.OPEN;
  if (serviceOk && getConnected() && typeof connectionReconnecting === "boolean" && connectionReconnecting) {
    renderConnectionIndicator();
    return;
  }
  // 统一消费单一网络事实源：处于离线或离线宽限待确认态时，即使底层流尚未完成拆链，
  // 切换/新建会话也绝不能借残留 stream.readyState===OPEN 把硬离线复活为假在线。
  const networkOk: any = isNetworkOnline() && !(typeof connectionOfflinePending === "boolean" && connectionOfflinePending);
  if (!getConnected() && !networkOk) {
    const wasTransport: any = getTransportConnected() === true;
    setTransportConnected(false);
    renderConnectionIndicator();
    if (wasTransport) notifySidePanesConnectionChanged(false);
    return;
  }
  const transportOk: any = streamOpen && networkOk;
  setConnection(serviceOk && transportOk, { transport: transportOk });
}
export function beginConnectionGrace({
  reason = "network-error",
  graceMs = CONNECTION_FLUCTUATION_GRACE_MS,
  onExpire = null,
  clearExpireHandler = false,
  extend = false,
}: any = {}): any {
  if (!isTransportConnected() || getPageLeaving() || !session) return false;
  const wasReconnecting: any = connectionReconnecting;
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
  const now: any = Date.now();
  const nextDeadline: any = now + Math.max(0, Number(graceMs) || 0);
  const shouldArmTimer: any =
    connectionOfflineGraceTimer === null ||
    (extend && nextDeadline > connectionGraceDeadline) ||
    (!extend && connectionGraceDeadline > 0 && nextDeadline < connectionGraceDeadline);
  if (shouldArmTimer) {
    clearTimeout(connectionOfflineGraceTimer);
    setConnectionGraceDeadline(nextDeadline);
    // 断流宽限属于设备授权和传输周期。Codex 健康事件只淘汰旧 HTTP 结果，不能使到期判断失效。
    const expectedScope = privateInputScope(session);
    const expectedCycle: any = connectionCycleVersion;
    setConnectionOfflineGraceTimer(
      setTimeout(
        () => {
          const expireHandler: any = connectionGraceExpireHandler;
          setConnectionOfflineGraceTimer(null);
          setConnectionGraceDeadline(0);
          setConnectionGraceExpireHandler(null);
          if (
            getPageLeaving() ||
            !session ||
            privateInputScope(session) !== expectedScope ||
            connectionCycleVersion !== expectedCycle ||
            !connectionReconnecting
          )
            return;
          // 仅当既未收到待处理离线事件、网络权威源判定在线、且底层流已 OPEN 时才发起一次最终核对，
          // 最终 HTTP 复核失败时仍需看真实 WS 活动；没有新帧才按半开死链处理。
          const networkOnline: any = isNetworkOnline();
          if (stream?.readyState === EventSource.OPEN && networkOnline && !connectionOfflinePending) {
            void syncConnectionState(stream, { reason: "grace-expired" }).catch(() => {});
            return;
          }
          clearConnectionGrace({ keepOfflinePending: connectionOfflinePending, render: false });
          // 若到期时网络权威源已恢复在线且无待处理离线（如新 WS 仍在握手中），绝不执行过期离线拆流回调，
          // 仅平滑转入硬离线提示并保留正在握手的底层连接继续完成重连。
          if (typeof expireHandler === "function" && (!networkOnline || connectionOfflinePending)) expireHandler();
          else setConnection(false);
        },
        Math.max(0, nextDeadline - now),
      ),
    );
  }
  return true;
}
// 线路配置变化时重置延迟测量；单通道或双通道已在线时均立即重新探测，避免顶栏长期停留在“连接中…”。
export function installChannelConfigurationObserver(): any {
  return observeChannelConfiguration((configuration: any) => {
    const routes: any = remoteChannelRoutes();
    const nextServerId: string = configuration?.serverId || "";
    const nextRoutesKey: string = routes.map((route: any) => route.origin).join("\n");
    const signature: any = [nextServerId, nextRoutesKey].filter((_, idx) => idx === 0 || nextRoutesKey.length > 0).join("\n");
    if (signature === connectionRouteSignature) return;
    const prevParts: string[] = typeof connectionRouteSignature === "string" && connectionRouteSignature ? connectionRouteSignature.split("\n") : [];
    const prevServerId: string = prevParts[0] || "";
    const prevRoutesKey: string = prevParts.slice(1).join("\n");
    setConnectionRouteSignature(signature);
    // 冷启动首次发现 /api/channels 返回 serverId 但实际线路列表未变（如单通道未启用次通道）时，保留刚由 stream-open 测得的 RTT，不误清回“连接中…”。
    if (prevRoutesKey && prevRoutesKey === nextRoutesKey && (!prevServerId || !nextServerId || prevServerId === nextServerId)) {
      return;
    }
    setConnectionLatencyFloor(setConnectionLatencyVersion(connectionLatencyVersion + 1));
    channelRtts.clear();
    setConnectionRtt(null);
    renderConnectionIndicator();
    clearTimeout(connectionLatencyRefresh);
    if (routes.length > 1 || isTransportConnected())
      setConnectionLatencyRefresh(
        setTimeout(() => {
          if (session && !getPageLeaving() && !document.hidden) void syncConnectionState().catch(() => {});
        }, 0),
      );
  });
}
