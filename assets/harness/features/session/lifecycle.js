// 连接生命周期：事件流、轮询、断开/重连、页面挂起与初始连接；实时流、计时器与前台读取代次等状态在 connection-state.js，页面恢复与重试在 page-lifecycle.js。

import { closeActiveMediaPreviews } from "../../attachments.js";
import { clearRemoteChannels } from "../../channels.js";
import { createRemoteEventStream, sharedEventsAvailable } from "../../events-client.js";
import { warmMarkdownRenderer } from "../../markdown.js";
import { postPlatformMessage } from "../../platform.js";
import { recoveryStorageMessage } from "../../recovery-store.js";
import { $ } from "../../ui/dom.js";
import { notice } from "../../ui/notice.js";
import {
  loadModels, loadSidebar, receive, renderApprovals, renderSidebar, resolvePending, shell,
  showWelcome, syncSharedSettings, updateComposer
} from "../../core/actions.js";
import {
  abortAllPaneReads, disposeAllConversationPanes, getMainConversationPane, getMainPaneRef,
  notifySidePanesConnectionChanged, notifySidePanesVisibilityChanged, readMainSessionState
} from "../../core/pane-registry.js";
import {
  getConnected, getNativeConnectionVersion, getPageLeaving, session,
  setConnected, setPageLeaving, setSession, setSidebar, setTransportConnected, getSidebar
} from "../../core/state.js";
import { recoveryStore } from "../../core/stores.js";
import { cancelAllQuestionAutoAdvance } from "../approval-deck.js";
import { recoverQuestionReceipts } from "../approval-requests.js";
import { disconnectApprovalResizeObserver } from "../approval-state.js";
import { resetClaudeUsage } from "../composer/claude-usage.js";
import { clearPrivateInputs, restorePrivateInputs } from "../composer/draft-restore.js";
import { recoveryGeneration, rememberDraft, restoreSmallInputRecoveries } from "../composer/drafts.js";
import { closeContextUsageTip, resetComposerMetrics } from "../composer/metrics.js";
import { reloadScheduledMessages, retireScheduledMessageRead } from "../composer/scheduled-message.js";
import { clearPendingFeedbackTimer } from "../composer/send-state.js";
import { stopCatalogRefresh } from "../composer/skill-catalog.js";
import { refreshCachedCatalogs, refreshSkillCatalog } from "../composer/skills.js";
import {
  clearAllThreadInlineErrors, syncHistoryButtons
} from "../conversation/history-state.js";
import { markLiveThreadStale } from "../conversation/live-store.js";
import { allReceipts, stopReceiptChecks } from "../conversation/receipt-registry.js";
import {
  selectionController, setSelectionController, suppressAutomaticNewChat
} from "../conversation/selection-state.js";
import { selectedThreadReadIncomplete } from "../conversation/selection.js";
import { flushPendingTranscriptPersists, rememberTranscript, resetMessages } from "../conversation/transcript.js";
import { restoreGoalComposerDrafts } from "../goal/composer.js";
import { stopGoalLiveTimer } from "../goal/state.js";
import { stopActivityTimer } from "../messages/activity-state.js";
import { abortMessageImageRefreshes } from "../messages/media-state.js";
import { drainPendingNotificationOpen, setPendingNotificationOpen } from "../notifications.js";
import { finishQueueDrag } from "../queue/queue.js";
import { backendAvailable, privateInputScope } from "./capabilities.js";
import {
  cancelConnectionProbe, cancelPendingNetworkProbeTimer, clearNetworkAuthority, connecting,
  connectionCycleVersion, connectionErrorMessage, connectionFastProbeStep, connectionFastProbeTimer,
  connectionOfflinePending, connectionPollPending, connectionPollVersion, connectionReconnecting,
  connectionRecoveryRequest, foregroundReadGeneration, foregroundReadsRetired,
  initialAuthenticationRequired, isNetworkOnline, networkAuthority, noteHttpNetworkReachable,
  recordRuntimeDiagnostic, refreshAll, refreshTimer, renderConnectionIndicator,
  sessionRecoveryReads, sessionRequest, setAuthenticationRequired, setConnecting, setConnectionFastProbeStep,
  setConnectionFastProbeTimer, setConnectionPollPending, setConnectionPollVersion,
  setConnectionRecoveryRequest, setConnectionWasReconnectingBeforeHide, setForegroundReadGeneration,
  setForegroundReadsRetired, setRefreshRequest, setRefreshTimer, setSidebarTimer, setStream,
  setStreamBackoff, setStreamRetry, sidebarTimer, stream, streamBackoff, streamRetry,
  withRecoveryErrorSilence
} from "./connection-state.js";
import {
  beginConnectionGrace, clearConnectionGrace, CONNECTION_FLUCTUATION_GRACE_MS,
  CONNECTION_OFFLINE_GRACE_MS, readConnectionSession, setConnection, syncConnectionState
} from "./connection.js";
import { loadSessionInstances } from "./instance-catalog.js";
import { availableSessionInstances, sessionInstanceEnabled } from "./instances.js";
import { stopRelatedSessionTimers } from "./related-state.js";
import { resetRelatedSessions } from "./related.js";
import { applyWorkspaceWindowMode, installSessionWindowTitleSync, syncSideThreadPresence } from "./side-panel.js";
import { rememberReadingPosition, warmCachedModelCatalogs } from "./thread-cache.js";
import { prefetchReadViews, restoreReadViews } from "./thread-display.js";
import { sessionMenu, sessionTools, setSessionTools } from "../shell-state.js";
import { cancelPendingFileContextMenu, invalidateFileMenuCapabilities } from "../local-files.js";
import { setSidebarPreferenceScope } from "../sidebar/actions.js";
import {
  cancelSidebarClearableRetry, setSidebarRequest, setSidebarVersion,
  sidebarDeferredReadRefreshIds, sidebarReadRefreshSuppressions, sidebarRequest, sidebarVersion
} from "../sidebar/list-state.js";
import { stopClientUnreadBadgePolling } from "../sidebar/list.js";

// 记录本次冷启动首连已拿到的 /api/session 快照，用于消除几毫秒后首次 ws.onopen 触发的重复 /api/session 与双重 refreshAll 风暴。
let initialBootstrapSession = null;

export function disconnect() {
  initialBootstrapSession = null;
  retireScheduledMessageRead();
  stopClientUnreadBadgePolling(true);
  cancelPendingFileContextMenu();
  invalidateFileMenuCapabilities();
  resetClaudeUsage({ clearCache: true });
  resetComposerMetrics();
  clearPendingFeedbackTimer();
  if (typeof closeActiveMediaPreviews === "function") closeActiveMediaPreviews();
  else $("#video-preview-dialog")?.close();
  $("#goal-edit-dialog")?.close?.("cancel");
  $("#scheduled-send-dialog")?.close?.("cancel");
  clearRemoteChannels();
  resetRelatedSessions();
  setSidebarPreferenceScope(null);
  stopCatalogRefresh();
  stopGoalLiveTimer();
  closeContextUsageTip();
  if (typeof syncSideThreadPresence === "function") syncSideThreadPresence(true);
  if (typeof abortAllPaneReads === "function") abortAllPaneReads("连接已断开");
  disconnectApprovalResizeObserver();
  stream?.close(); setStream(null); stopConnectionPoll();
  if (typeof clearConnectionGrace === "function") clearConnectionGrace({ render: false });
  if (typeof cancelPendingNetworkProbeTimer === "function") cancelPendingNetworkProbeTimer();
  if (typeof clearNetworkAuthority === "function") clearNetworkAuthority();
  if (typeof setConnectionWasReconnectingBeforeHide === "function") setConnectionWasReconnectingBeforeHide(false);
  if (typeof setForegroundReadsRetired === "function") setForegroundReadsRetired(false);
  cancelConnectionProbe();
  clearTimeout(refreshTimer); clearTimeout(sidebarTimer); stopReceiptChecks();
  setRefreshTimer(null);
  clearTimeout(streamRetry); setStreamRetry(null);
  getMainConversationPane()?.bumpBinding?.({ resetToken: false }); setSidebarVersion(sidebarVersion + 1); setConnected(false); if (typeof setTransportConnected === "function") setTransportConnected(false);
  sidebarReadRefreshSuppressions.clear();
  sidebarReadRefreshSuppressions._tokens?.clear();
  if (typeof sidebarDeferredReadRefreshIds !== "undefined") sidebarDeferredReadRefreshIds.clear();
  if (typeof cancelSidebarClearableRetry === "function") cancelSidebarClearableRetry();
  if (typeof clearAllThreadInlineErrors === "function") clearAllThreadInlineErrors();
  resetMessages();
}
export async function reconnectChangedAuthorization() {
  disconnect();
  setPendingNotificationOpen(null);
  if (typeof sessionTools !== "undefined") {
    sessionTools?.dispose?.({ sync: false });
    if (typeof setSessionTools === "function") setSessionTools(null);
  }
  retireForegroundReads("授权已变更");
  // 授权变更先清理主面板绑定与租约，再统一遍历 pane-registry 销毁所有面板，释放全部附件、租约与在途读取。
  getMainConversationPane()?.clearBinding?.({ keepVersion: true });
  disposeAllConversationPanes({ sync: false });
  setSession(null); setSidebar(null);
  void clearPrivateInputs({ persisted: false }).catch(() => {});
  syncSharedSettings(null);
  await connect();
}
function openStream({ suppressErrors = false } = {}) {
  if (getPageLeaving() || !session || (document.hidden && !sharedEventsAvailable())) return;
  stream?.close();
  const current = createRemoteEventStream();
  if (getPageLeaving() || (document.hidden && current.transport === "fallback")) {
    current.close();
    return;
  }
  setStream(current);
  recordRuntimeDiagnostic("stream.create", { phase: "create" });
  const deviceId = session.device.id;
  const isCurrent = () => stream === current && session?.device.id === deviceId;
  current.onopen = async () => {
    if (!isCurrent()) return;
    // 内层线路已经恢复时，撤销外层旧重试，避免刚连上的 socket 又被计时器关闭。
    clearTimeout(streamRetry); setStreamRetry(null);
    recordRuntimeDiagnostic("stream.open", { phase: "open" });
    setStreamBackoff(1000);
    const wasSoftReconnecting = getConnected() && typeof connectionReconnecting === "boolean" && connectionReconnecting;
    const currentScope = privateInputScope(session);
    // 冷启动首连的首次 WS OPEN：仅当后端本来已可用、未经历流错误、且 connectPage 首轮 refreshAll() 仍在并发执行中
    // （WS 早于 HTTP refreshAll 完成，确保后续实时事件无缝衔接不漏空窗），才复用刚取得的 /api/session 跳过重复双发。
    const canReuseInitialBootstrap = !wasSoftReconnecting
      && !getConnected()
      && !(typeof foregroundReadsRetired === "boolean" && foregroundReadsRetired)
      && backendAvailable(session)
      && initialBootstrapSession
      && !initialBootstrapSession.consumed
      && !initialBootstrapSession.hadStreamError
      && initialBootstrapSession.refreshPending
      && !initialBootstrapSession.refreshFailed
      && initialBootstrapSession.deviceId === deviceId
      && initialBootstrapSession.scope === currentScope
      && (Date.now() - initialBootstrapSession.settledAt) < 5000;
    if (canReuseInitialBootstrap) {
      initialBootstrapSession.consumed = true;
      setConnection(backendAvailable(session), { transport: true });
      renderApprovals();
      for (const record of allReceipts()) void resolvePending(record);
      return;
    }
    // 软重连宽限期内若保留了 ChannelEventMerger 连续游标，优先由增量 journal 无缝补齐，
    // 仅在真正硬离线/冷启动、无连续游标或当前会话不完整时才触发全量标脏与重读，避免短波动引发整页闪烁。
    if (!wasSoftReconnecting && typeof markLiveThreadStale === "function") markLiveThreadStale(currentScope);
    try {
      const refresh = async () => {
        if (!await syncConnectionState(current, { preserveGrace: wasSoftReconnecting, reason: "stream-open" })) return;
        for (const record of allReceipts()) void resolvePending(record);
        const retiredReads = typeof foregroundReadsRetired === "boolean" && foregroundReadsRetired;
        const needsFullRefresh = !wasSoftReconnecting
          || retiredReads
          || current.hasContinuousCursor !== true
          || (typeof selectedThreadReadIncomplete === "function" && selectedThreadReadIncomplete());
        if (needsFullRefresh) {
          if (typeof setForegroundReadsRetired === "function") setForegroundReadsRetired(false);
          if (retiredReads) {
            if (typeof notifySidePanesVisibilityChanged === "function") notifySidePanesVisibilityChanged(true);
            const selectedId = readMainSessionState().selectedId;
            if (selectedId && typeof reloadScheduledMessages === "function") {
              void reloadScheduledMessages(selectedId, { onlyIfNeeded: false });
            }
          }
          await refreshAll({ fresh: true });
        }
      };
      await (suppressErrors || wasSoftReconnecting ? withRecoveryErrorSilence(refresh) : refresh());
    } catch (error) { if (isCurrent() && !suppressErrors && !wasSoftReconnecting) notice(error.message, true); }
  };
  current.onfluctuation = event => {
    if (!isCurrent()) return;
    const reason = event?.reason || "offline";
    const graceMs = reason === "offline"
      ? (typeof CONNECTION_OFFLINE_GRACE_MS === "number" ? CONNECTION_OFFLINE_GRACE_MS : 4500)
      : (typeof CONNECTION_FLUCTUATION_GRACE_MS === "number" ? CONNECTION_FLUCTUATION_GRACE_MS : 6000);
    if (typeof beginConnectionGrace === "function" && beginConnectionGrace({ reason, graceMs })) {
      const networkOnline = typeof isNetworkOnline === "function"
        ? isNetworkOnline()
        : globalThis.navigator?.onLine !== false;
      if (networkOnline && typeof scheduleFastRecoveryProbe === "function") {
        scheduleFastRecoveryProbe({ reason });
      }
    }
  };
  current.onmessage = event => {
    if (!isCurrent()) return;
    let payload;
    try { payload = JSON.parse(event.data); } catch { return; }
    try { receive(payload); }
    catch (error) {
      // 避免事件处理异常被完全吞掉导致界面局部停更；只记录非敏感事件方法与错误类型。
      recordRuntimeDiagnostic("stream.receiveError", {
        method: typeof payload?.method === "string" ? payload.method : "",
        errorType: error?.name || "Error"
      });
    }
  };
  current.onerror = event => {
    if (!isCurrent()) return;
    if (initialBootstrapSession && initialBootstrapSession.deviceId === deviceId) {
      initialBootstrapSession.hadStreamError = true;
    }
    recordRuntimeDiagnostic("stream.error", { phase: "failure", reason: event?.reason, errorType: event?.name });
    const reason = event?.reason || "stream-error";
    const graceMs = reason === "offline"
      ? (typeof CONNECTION_OFFLINE_GRACE_MS === "number" ? CONNECTION_OFFLINE_GRACE_MS : 4500)
      : (typeof CONNECTION_FLUCTUATION_GRACE_MS === "number" ? CONNECTION_FLUCTUATION_GRACE_MS : 6000);
    const enteredGrace = getConnected() && current.readyState !== EventSource.CLOSED
      && typeof beginConnectionGrace === "function"
      && beginConnectionGrace({ reason, graceMs });
    if (!enteredGrace) {
      setConnection(false);
      if (typeof markLiveThreadStale === "function") markLiveThreadStale(privateInputScope(session));
    } else {
      const networkOnline = typeof isNetworkOnline === "function"
        ? isNetworkOnline()
        : globalThis.navigator?.onLine !== false;
      if (networkOnline && typeof scheduleFastRecoveryProbe === "function") {
        scheduleFastRecoveryProbe({ reason });
      }
    }
    // 内层 channels.js（readyState !== CLOSED）自带 500ms 起步指数退避并维护 ChannelEventMerger 增量游标，
    // 外层仅在流彻底关闭时才重建，避免外层 openStream() 与内层重连互相拆流并丢失增量游标。
    if (current.readyState !== EventSource.CLOSED || streamRetry !== null) return;
    const delay = streamBackoff;
    setStreamBackoff(Math.min(streamBackoff * 2, 30000));
    reconnectStream(delay);
  };
}
function reconnectStream(delay = streamBackoff, options = {}) {
  if (getPageLeaving() || (document.hidden && !sharedEventsAvailable())) return;
  clearTimeout(streamRetry);
  recordRuntimeDiagnostic("stream.retry", { phase: "retry", delayMs: delay });
  setStreamRetry(setTimeout(() => {
    setStreamRetry(null);
    if (!session || getPageLeaving() || (document.hidden && !sharedEventsAvailable())) return;
    recordRuntimeDiagnostic("stream.retry", { phase: "start" });
    try { openStream(options); }
    catch {
      if (session && !getPageLeaving())
        reconnectStream(setStreamBackoff(Math.min(streamBackoff * 2, 30000)), options);
    }
  }, delay));
}
export function ensureStream(options = {}) {
  if (getPageLeaving() || (document.hidden && !sharedEventsAvailable())) return;
  if (session && !streamRetry && (!stream || stream.readyState === EventSource.CLOSED))
    reconnectStream(0, options);
}
export function stopConnectionPoll() {
  setConnectionPollVersion(connectionPollVersion + 1);
  clearInterval(connect.poll);
  connect.poll = null;
  setConnectionPollPending(null);
}
const ACTIVE_WS_SESSION_POLL_INTERVAL_MS = 45000;
const ACTIVE_WS_ACTIVITY_FRESH_MS = 30000;

export function startConnectionPoll(deviceId) {
  stopConnectionPoll();
  if (getPageLeaving()) return;
  const version = connectionPollVersion;
  let lastHealthyPollAt = Date.now();
  connect.poll = setInterval(async () => {
    if (getPageLeaving() || document.hidden
        || session?.device.id !== deviceId || connectionPollPending) return;
    const now = Date.now();
    // WS 处于 OPEN 且 30s 内刚收到服务端真实下行帧/心跳、且无重连宽限或未完成补读时，
    // 将背景 /api/session 轮询从 15s 降频至 45s，显著减少移动公网后台请求与弱网抖动。
    const wsActivityAt = typeof stream?.lastActivityAt === "number" ? stream.lastActivityAt : 0;
    const wsRecentlyActive = stream?.readyState === EventSource.OPEN
      && wsActivityAt > 0
      && now >= wsActivityAt
      && (now - wsActivityAt) < ACTIVE_WS_ACTIVITY_FRESH_MS;
    if (getConnected()
        && !(typeof connectionReconnecting === "boolean" && connectionReconnecting)
        && wsRecentlyActive
        && !(typeof selectedThreadReadIncomplete === "function" && selectedThreadReadIncomplete())
        && (now - lastHealthyPollAt) < ACTIVE_WS_SESSION_POLL_INTERVAL_MS) {
      return;
    }
    const source = stream, nativeVersion = getNativeConnectionVersion(), connectionVersion = connectionCycleVersion;
    const isCurrent = () => !getPageLeaving() && version === connectionPollVersion && stream === source
      && session?.device.id === deviceId && nativeVersion === getNativeConnectionVersion()
      && connectionVersion === connectionCycleVersion;
    const request = { version };
    setConnectionPollPending(request);
    ensureStream();
    try {
      let current;
      const requestNetworkGen = typeof networkAuthority === "object" && networkAuthority
        ? networkAuthority.generation : undefined;
      try {
        current = await readConnectionSession(undefined, undefined, { resourcePriority: "background" });
      } catch (error) {
        // 若轮询在途期间被跨代次主动 abort 或已切入离线，静默退役旧轮询，
        // 绝不把跨代次主动取消误判为后台轮询失败并无故触发 poll 宽限或快探。
        const networkGenChanged = requestNetworkGen !== undefined
          && typeof networkAuthority === "object" && networkAuthority
          && requestNetworkGen !== networkAuthority.generation;
        const abortedOrOfflineAfterGenChange = networkGenChanged
          && (error?.connectionProbeAborted === true
            || error?.name === "AbortError"
            || !(typeof isNetworkOnline === "function" ? isNetworkOnline() : globalThis.navigator?.onLine !== false));
        if (isCurrent() && !abortedOrOfflineAfterGenChange) {
          // 后台 15s 轮询单次失败时不立刻将在线界面打成硬离线：先入波动宽限态并主动校验 WS 与快速复探。
          const graced = getConnected() && typeof beginConnectionGrace === "function"
            && beginConnectionGrace({ reason: "poll", graceMs: typeof CONNECTION_FLUCTUATION_GRACE_MS === "number" ? CONNECTION_FLUCTUATION_GRACE_MS : 6000 });
          if (graced) {
            if (stream?.readyState === EventSource.OPEN) stream.noteNetworkChange?.({ reason: "poll", online: true });
            if (typeof scheduleFastRecoveryProbe === "function") scheduleFastRecoveryProbe({ reason: "poll" });
          } else {
            setConnection(false);
          }
        }
        return;
      }
      if (!isCurrent()) return;
      const effectiveNetworkGen = (typeof sessionRecoveryReads !== "undefined"
        ? sessionRecoveryReads.get(current)?.networkGeneration : undefined) ?? requestNetworkGen;
      // 轮询请求真实发起后若网络代次已切入离线，此迟到响应属于断网前在途请求，直接丢弃，绝不闪回在线或强建 WS。
      if (effectiveNetworkGen !== undefined && typeof networkAuthority === "object" && networkAuthority
          && effectiveNetworkGen !== networkAuthority.generation
          && (typeof isNetworkOnline === "function" ? !isNetworkOnline() : globalThis.navigator?.onLine === false)) {
        return;
      }
      if (privateInputScope(current) !== privateInputScope(session)) { await reconnectChangedAuthorization(); return; }
      const wasConnected = getConnected();
      setSession(current);
      syncSharedSettings(current);
      const serviceOk = backendAvailable(current);
      if (serviceOk && typeof noteHttpNetworkReachable === "function") noteHttpNetworkReachable(effectiveNetworkGen);
      const streamOpen = stream?.readyState === EventSource.OPEN;
      if (serviceOk && streamOpen) lastHealthyPollAt = Date.now();
      if (serviceOk && !streamOpen) {
        stream?.noteNetworkChange?.({ reason: "resume-open", online: true });
      }
      if (serviceOk && !streamOpen && getConnected() && typeof connectionReconnecting === "boolean" && connectionReconnecting) {
        renderConnectionIndicator();
      } else {
        setConnection(serviceOk && streamOpen, { transport: streamOpen });
      }
      // 轮询回写新 session 后非主面板后端的可用态可能变化，需与 syncConnectionState 对称通知侧边面板刷新连接态。
      if (typeof notifySidePanesConnectionChanged === "function") notifySidePanesConnectionChanged(streamOpen);
      // 连接在线不等于当前会话已读完；只补失败或未完成的读取，成功后停止补读。
      if (getConnected() && (!wasConnected || selectedThreadReadIncomplete()
          && !selectionController
          && !(typeof getMainConversationPane === "function" && getMainConversationPane()?.hasInFlightRead?.())))
        void withRecoveryErrorSilence(() => refreshAll({ fresh: true })).catch(() => {});
      void recoverQuestionReceipts();
      renderApprovals();
      void loadSidebar(null, { resourcePriority: "background" }).catch(() => {});
    }
    finally { if (connectionPollPending === request) setConnectionPollPending(null); }
  }, 15000);
}
export function retireForegroundReads(reason = "页面进入后台") {
  retireScheduledMessageRead();
  clearPendingFeedbackTimer();
  setForegroundReadGeneration(foregroundReadGeneration + 1);
  if (session && (reason === "网络已切换" || reason === "网络已离线")
      && typeof setForegroundReadsRetired === "function") {
    // 标记网络切换/离线已中止在途读取（含主面板、所有侧边面板、侧栏及定时消息），恢复后必补读防止侧边空白卡死。
    setForegroundReadsRetired(true);
  }
  const mainPane = typeof getMainConversationPane === "function" ? getMainConversationPane() : null;
  mainPane?.setThreadReadState?.({ bumpVersion: true });
  mainPane?.setHistoryState?.({ loading: false, loadingTurnId: null, loadingOlder: false });
  const controllers = [selectionController, sidebarRequest?.controller];
  setSelectionController(null); setRefreshRequest(null); setSidebarRequest(null);
  if (typeof abortAllPaneReads === "function") abortAllPaneReads(reason);
  else mainPane?.abortReads?.(reason);
  if (typeof abortMessageImageRefreshes === "function") abortMessageImageRefreshes();
  for (const controller of controllers) controller?.abort(new DOMException(reason, "AbortError"));
  // 仅退役显示读取；保留草稿、当前内容、写请求及未知回执，不把取消当作读取失败。
  clearTimeout(refreshTimer); setRefreshTimer(null);
  clearTimeout(sidebarTimer); setSidebarTimer(null);
  syncHistoryButtons();
}
export function suspendPage() {
  if (getPageLeaving()) return;
  cancelPendingFileContextMenu();
  stopActivityTimer();
  stopGoalLiveTimer();
  finishQueueDrag();
  sessionMenu?.close(); stopRelatedSessionTimers();
  rememberPageInputs();
  closeContextUsageTip();
  resetClaudeUsage();
  resetComposerMetrics();
  setPageLeaving(true);
  if (typeof cancelAllQuestionAutoAdvance === "function") cancelAllQuestionAutoAdvance();
  if (typeof notifySidePanesVisibilityChanged === "function") notifySidePanesVisibilityChanged(false);
  stopClientUnreadBadgePolling(true);
  retireForegroundReads();
  stopCatalogRefresh();
  stream?.close(); setStream(null);
  if (typeof clearConnectionGrace === "function") clearConnectionGrace({ render: false });
  if (typeof cancelPendingNetworkProbeTimer === "function") cancelPendingNetworkProbeTimer();
  if (typeof clearNetworkAuthority === "function") clearNetworkAuthority();
  if (typeof setConnectionWasReconnectingBeforeHide === "function") setConnectionWasReconnectingBeforeHide(false);
  if (typeof setForegroundReadsRetired === "function") setForegroundReadsRetired(false);
  if (typeof markLiveThreadStale === "function") markLiveThreadStale(privateInputScope(session));
  stopConnectionPoll();
  cancelConnectionProbe();
  clearTimeout(streamRetry); setStreamRetry(null);
}
export function rememberPageInputs() {
  if (typeof flushPendingTranscriptPersists === "function") flushPendingTranscriptPersists();
  if (session && getMainPaneRef("prompt")) { rememberDraft(); rememberTranscript(); rememberReadingPosition(); }
}
export async function connect(signal) {
  if (connecting) return connecting;
  const promise = connectPage(signal);
  setConnecting(promise);
  try { return await promise; }
  finally { if (connecting === promise) setConnecting(null); }
}
async function connectPage(signal) {
  const previousSession = session;
  let latest, storageError = null;
  let readViewsPromise = null;
  for (let attempt = 0; attempt < 2; attempt++) {
    const requestGeneration = recoveryGeneration;
    let expected = null;
    try { expected = await recoveryStore.observe(); } catch {}
    if (requestGeneration !== recoveryGeneration) throw new Error("会话读取已取消，当前授权状态已改变。");
    latest = await readConnectionSession(signal, expected);
    const observation = sessionRecoveryReads.get(latest) || { expected, requestGeneration };
    if (observation.requestGeneration !== recoveryGeneration)
      throw new Error("会话读取已取消，当前授权状态已改变。");
    setSession(latest);
    readViewsPromise = null;
    if (typeof warmMarkdownRenderer === "function") void warmMarkdownRenderer();
    try {
      // 仅在 recoveryStore.activate() 授权核对与旧 scope 清理完成后才并行启动只读预取 prefetchReadViews(latest)：
      // 预取阶段不修改任何 sidebar / location.hash / 模型 / 技能状态，确保 listMany 遇 RecoveryAuthorizationError 重试或取消时绝无跨授权串台。
      await restorePrivateInputs(latest, {
        ...observation,
        onAuthorizedScopeReady: () => {
          if (session === latest && !signal?.aborted && typeof prefetchReadViews === "function") {
            readViewsPromise = prefetchReadViews(latest).catch(() => null);
          }
        }
      });
      break;
    } catch (error) {
      if (error.name === "RecoveryAuthorizationError") {
        if (session === latest) setSession(previousSession);
        if (attempt === 0 && !signal?.aborted) {
          cancelConnectionProbe();
          continue;
        }
        throw new Error("设备授权仍在其他页面变更，请稍后重新连接；已保存的新授权草稿未被清理。");
      }
      storageError = error;
      for (const record of allReceipts()) if (record.recoveryRef && !record.draft)
        Object.assign(record, { invalid: true, recoveryUnavailable: true });
      break;
    }
  }
  if (session !== latest) return;
  if (signal?.aborted) throw new Error("连接已取消，请重试。");
  const prefetchedReadViews = readViewsPromise ? await readViewsPromise : null;
  if (session !== latest) return;
  if (signal?.aborted) throw new Error("连接已取消，请重试。");
  await (prefetchedReadViews
    ? restoreReadViews(session, { prefetched: prefetchedReadViews })
    : restoreReadViews(session));
  if (session !== latest) return;
  if (signal?.aborted) throw new Error("连接已取消，请重试。");
  initialBootstrapSession = {
    deviceId: session.device.id,
    scope: privateInputScope(session),
    settledAt: Date.now(),
    consumed: false,
    hadStreamError: false,
    refreshPending: true,
    refreshFailed: false
  };
  setAuthenticationRequired(false);
  restoreSmallInputRecoveries();
  postPlatformMessage("authenticated");
  syncSharedSettings(session);
  // 用户要求（OPT-001）：重启后首次使用非本机 Codex 实例（如 Claude / Antigravity）也应直接命中历史缓存；
  // 共享设置拿到已启用实例开关后，静默把各启用实例的持久化模型目录预热进内存热缓存（不发网络、不阻塞首屏）。
  if (typeof warmCachedModelCatalogs === "function") {
    warmCachedModelCatalogs(availableSessionInstances().filter(instance => sessionInstanceEnabled(instance.id)).map(instance => instance.id));
  }
  setPageLeaving(false);
  applyWorkspaceWindowMode();
  installSessionWindowTitleSync();
  setConnected(false); if (typeof setTransportConnected === "function") setTransportConnected(false); shell(); restoreGoalComposerDrafts();
  // 鉴权完成进入工作区后确保 Markdown 渲染器已处于预热状态（上方已在鉴权确认后并行启动，此处幂等兜底）。
  if (typeof warmMarkdownRenderer === "function") void warmMarkdownRenderer();
  // 记录首轮 refreshAll 使用的启用实例集合：仅当 /api/settings/environments 返回了不同的启用实例列表时才补刷侧栏，
  // 消除冷启动固定连发两次 /api/read/sidebar。
  const currentEnabledInstanceKey = () => JSON.stringify(
    availableSessionInstances().filter(instance => sessionInstanceEnabled(instance.id)).map(instance => instance.id)
  );
  const initialInstanceKey = currentEnabledInstanceKey();
  const bootstrapRef = initialBootstrapSession;
  void loadSessionInstances().then(() => {
    // 必须校验 session 与 bootstrapRef 均有效且未切换，防止 disconnect() 置空后 `undefined !== undefined` 误放行未授权侧栏请求。
    if (!session || !bootstrapRef || initialBootstrapSession !== bootstrapRef || session.device.id !== bootstrapRef.deviceId) return;
    if (currentEnabledInstanceKey() !== initialInstanceKey) {
      void loadSidebar(null, { fresh: true }).catch(() => {});
    }
  }).catch(() => {});
  if (getSidebar()) renderSidebar();
  if (storageError) notice(recoveryStorageMessage(storageError), true);
  setConnection(false);
  openStream();
  const deviceId = session.device.id;
  startConnectionPoll(deviceId);
  void recoverQuestionReceipts();
  // 用户要求首次进入及上次停在新建时立即可编辑；侧栏读取不能阻塞新建页，
  // 已有会话仍先恢复缓存和原会话身份，不在后台刷新结束后覆盖用户的新选择。
  if (session?.device.id === deviceId && !readMainSessionState().selectedId && !readMainSessionState().creating
      && !new URLSearchParams(location.hash.slice(1)).get("thread")) {
    const startNew = !suppressAutomaticNewChat;
    showWelcome({ startNew });
  }
  try { await refreshAll(); }
  catch (error) {
    if (bootstrapRef) bootstrapRef.refreshFailed = true;
    if (session?.device.id === deviceId) notice(error.message, true);
  } finally {
    if (bootstrapRef) bootstrapRef.refreshPending = false;
  }
  updateComposer();
  for (const record of allReceipts()) void resolvePending(record);
  drainPendingNotificationOpen();
}
// 宽限期内快速自动复探步进：切网瞬间首次探测可能撞上新网卡 DNS/路由尚未就绪，
// 800ms -> 1600ms -> 2600ms 最多补探 3 次（仍严格遵守服务端 429/Retry-After），避免被迫干等 15s 定期轮询。
const FAST_RECOVERY_PROBE_DELAYS = [800, 1600, 2600];
export function scheduleFastRecoveryProbe({ reason = "route-change", reset = false } = {}) {
  const networkOnline = typeof isNetworkOnline === "function"
    ? isNetworkOnline()
    : globalThis.navigator?.onLine !== false;
  if (getPageLeaving() || document.hidden || !session || initialAuthenticationRequired || !networkOnline) return;
  if (!(typeof connectionReconnecting === "boolean" && connectionReconnecting)) return;
  if (reset) {
    clearTimeout(connectionFastProbeTimer);
    setConnectionFastProbeTimer(null);
    setConnectionFastProbeStep(0);
  }
  if (connectionFastProbeTimer !== null) return;
  if (connectionFastProbeStep >= FAST_RECOVERY_PROBE_DELAYS.length) return;
  const delay = FAST_RECOVERY_PROBE_DELAYS[connectionFastProbeStep];
  setConnectionFastProbeStep(connectionFastProbeStep + 1);
  const expectedScope = privateInputScope(session);
  setConnectionFastProbeTimer(setTimeout(() => {
    setConnectionFastProbeTimer(null);
    const stillOnline = typeof isNetworkOnline === "function"
      ? isNetworkOnline()
      : globalThis.navigator?.onLine !== false;
    if (getPageLeaving() || document.hidden || !session || initialAuthenticationRequired
        || !stillOnline
        || expectedScope !== privateInputScope(session)
        || !(typeof connectionReconnecting === "boolean" && connectionReconnecting)) return;
    void probeConnectionRecovery({ quiet: true, preserveGrace: true, reason }).catch(() => {
      if (typeof connectionReconnecting === "boolean" && connectionReconnecting) {
        scheduleFastRecoveryProbe({ reason });
      }
    });
  }, delay));
}
export function probeConnectionRecovery({ quiet = false, preserveGrace = false, reason = "online", replacePending = false } = {}) {
  if (!session || getPageLeaving() || document.hidden || initialAuthenticationRequired)
    return Promise.resolve(false);
  const scope = privateInputScope(session);
  const now = Date.now();
  // 真实切网（如黑洞 Wi-Fi → 5G）或显式替换且旧探测已挂起超过 400ms 时，主动退役旧网卡上可能死等 15s 的探测；
  // 400ms 内的并发触发（如手动点击与 online 事件连发）仍合并为同一请求。
  const shouldReplaceStale = connectionRecoveryRequest?.scope === scope
    && (replacePending || reason === "route-change")
    && (now - (connectionRecoveryRequest.startedAt || 0)) >= 400;
  if (connectionRecoveryRequest?.scope === scope && !shouldReplaceStale) {
    // 后台静默快探进行中用户手动点击顶部指示器时，立即切为可见探测态并标记强制刷新会话。
    if (!quiet) {
      connectionRecoveryRequest.forceRefresh = true;
      if (connectionRecoveryRequest.quiet) {
        connectionRecoveryRequest.quiet = false;
        renderConnectionIndicator();
      }
    }
    return connectionRecoveryRequest.promise;
  }
  const inheritedForceRefresh = shouldReplaceStale && connectionRecoveryRequest?.forceRefresh === true;
  const request = {
    scope,
    quiet: Boolean(quiet && !inheritedForceRefresh),
    forceRefresh: !quiet || inheritedForceRefresh,
    startedAt: now,
    promise: null
  };
  setConnectionRecoveryRequest(request);
  // 用户要求点击“连接中断”和网络恢复都主动探测；复用同一请求，保留草稿和未知写回执。
  // 更换轮询代次后仅取消旧连接探测，防止旧网络的迟到结果覆盖新连接状态。
  request.promise = withRecoveryErrorSilence(async () => {
    if (getPageLeaving() || document.hidden || scope !== privateInputScope(session)) return false;
    const wasHardDisconnected = !getConnected();
    const currentNetworkGen = typeof networkAuthority === "object" && networkAuthority
      ? networkAuthority.generation : 0;
    // 同网络代次下刚发出（<1000ms）的新鲜在途 /api/session 直接复用，避免 page.visible / ws.onopen / 手点重连
    // 短窗口重叠时反复 abort 健康的在途探测并重发，同时确保跨网络代次或已滞留 >=1000ms 的旧探测仍立即替换。
    const reusableSessionRequest = typeof sessionRequest !== "undefined"
      && sessionRequest
      && sessionRequest.deviceId === session.device.id
      && sessionRequest.nativeVersion === getNativeConnectionVersion()
      && sessionRequest.connectionVersion === connectionCycleVersion
      && sessionRequest.source === stream
      && sessionRequest.networkGeneration === currentNetworkGen
      && !sessionRequest.controller?.signal?.aborted
      && Number.isFinite(sessionRequest.startedAt)
      && (Date.now() - sessionRequest.startedAt) < 1000
      ? sessionRequest
      : null;
    startConnectionPoll(session.device.id);
    if (reusableSessionRequest && sessionRequest === reusableSessionRequest) {
      reusableSessionRequest.pollVersion = connectionPollVersion;
    } else {
      // 用户要求静默探测不切换当前状态展示：已在线且非宽限态时保留现有延迟显示（如 11ms），仅取消旧在途探测。
      cancelConnectionProbe({
        preserveDisplay: Boolean(getConnected() && !(typeof connectionReconnecting === "boolean" && connectionReconnecting))
      });
    }
    ensureStream({ suppressErrors: true });
    // 对真实网络恢复/切网，通知内层流清旧离线态并验活；
    // 对手动点击（reason==="manual"）：仅当当前权威在线、无待处理离线（不在 1.2s 离线防抖期内）且流已 OPEN 时才触发探测前 ping 验活；
    // 否则绝不在 HTTP 证实可达前碰底层流，避免离线防抖期或飞行模式手点重连按钮写脏 explicitOnlineOverride / 撤销防抖引发无限 WS 重连。
    const onlineAndNotPendingOffline = (typeof isNetworkOnline === "function" ? isNetworkOnline() : globalThis.navigator?.onLine !== false)
      && !(typeof connectionOfflinePending === "boolean" && connectionOfflinePending);
    const shouldPreProbeNotify = reason !== "manual"
      || (stream?.readyState === EventSource.OPEN && onlineAndNotPendingOffline);
    if (shouldPreProbeNotify) {
      stream?.noteNetworkChange?.({ reason, online: true, deferOpen: true });
    }
    let applied;
    try {
      applied = await syncConnectionState(stream, { recoveryProbe: true, preserveGrace, reason });
    } catch (error) {
      // 硬离线或切网首次 HTTP 探测撞 DNS 预热失败时，不能因上方 deferOpen:true 让底层流永久停在无重试态：
      // 仅对真实网络恢复/切网（非手动探测失败）且权威网络在线、底层流未 OPEN 时，幂等补调 resume-open 启动内层 500ms 退避重连。
      const stillOnline = typeof isNetworkOnline === "function"
        ? isNetworkOnline()
        : globalThis.navigator?.onLine !== false;
      if (reason !== "manual" && stillOnline && !getPageLeaving() && !document.hidden && scope === privateInputScope(session)
          && stream?.readyState !== EventSource.OPEN) {
        stream?.noteNetworkChange?.({ reason: "resume-open", online: true });
      }
      throw error;
    }
    if (applied && !getPageLeaving() && !document.hidden && scope === privateInputScope(session)) {
      if (stream?.readyState !== EventSource.OPEN) {
        // HTTP 探测已证实新网络可达：若上游走非 connectionProbe 路径尚未触发 WS 重建，则幂等补拉连接（不拆刚建的新握手）。
        stream?.noteNetworkChange?.({ reason: "resume-open", online: true });
      } else if (!shouldPreProbeNotify) {
        // 离线 1.2s 防抖期内手点重连（探测前跳过了底层通知）且 HTTP 已实测返回 200 OK：
        // 同步向仍处于 OPEN 的底层流发送 route-change 撤销挂起的 offlineTimer / explicitOffline 并立即发 2.5s ping 验活，
        // 防止防抖到期反杀已变绿连接或遗漏半开死链验活。
        stream?.noteNetworkChange?.({ reason: "route-change", online: true, deferOpen: true });
      }
      // 恢复连接后延后 1200ms 再刷新非首屏 models/skills 目录，避免与紧随其后的 sidebar/history 抢占连接槽与带宽。
      refreshCachedCatalogs({ deferMs: 1200 });
      void recoverQuestionReceipts();
      // 若并发探测退役了 current.onopen 的读取，接管后仍须核对挂起写回执并按游标/退役态补读全量与侧边面板。
      if (typeof allReceipts === "function" && typeof resolvePending === "function") {
        for (const record of allReceipts()) void resolvePending(record);
      }
      const retiredReads = typeof foregroundReadsRetired === "boolean" && foregroundReadsRetired;
      const needsRefresh = wasHardDisconnected
        || request.forceRefresh
        || !preserveGrace
        || retiredReads
        || stream?.hasContinuousCursor !== true
        || (typeof selectedThreadReadIncomplete === "function" && selectedThreadReadIncomplete());
      if (needsRefresh) {
        if (typeof setForegroundReadsRetired === "function") setForegroundReadsRetired(false);
        if (retiredReads) {
          if (typeof notifySidePanesVisibilityChanged === "function") notifySidePanesVisibilityChanged(true);
          const selectedId = readMainSessionState().selectedId;
          if (selectedId && typeof reloadScheduledMessages === "function") {
            void reloadScheduledMessages(selectedId, { onlyIfNeeded: false });
          }
        }
        void withRecoveryErrorSilence(() => refreshAll({ fresh: true })).catch(() => {});
      }
    }
    return applied;
  }).finally(() => {
    if (connectionRecoveryRequest !== request) return;
    setConnectionRecoveryRequest(null);
    renderConnectionIndicator();
  });
  renderConnectionIndicator();
  return request.promise;
}
export async function refreshConnectionFromIndicator() {
  const scope = privateInputScope(session);
  try {
    const applied = await probeConnectionRecovery({ reason: "manual", replacePending: true });
    if (applied && !getPageLeaving() && !document.hidden && scope === privateInputScope(session))
      await Promise.all([loadModels(true), refreshSkillCatalog()]);
  } catch (error) {
    if (!getPageLeaving() && !document.hidden && scope === privateInputScope(session))
      notice(connectionErrorMessage(error), true);
  }
}
