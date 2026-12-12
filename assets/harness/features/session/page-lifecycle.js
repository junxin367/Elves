// 页面生命周期：前后台切换时暂停与恢复，以及连接恢复重试。

import { syncSessionActiveAnimations } from "../../ui/icons.js";
import { notice } from "../../ui/notice.js";
import { selectThread, showWelcome } from "../../core/actions.js";
import {
  canMainPaneTakeFocus, getMainPaneRef, notifySidePanesVisibilityChanged, readMainSessionState
} from "../../core/pane-registry.js";
import { getConnected, getPageLeaving, session, setPageLeaving } from "../../core/state.js";
import { cancelAllQuestionAutoAdvance } from "../approval-deck.js";
import { recoverQuestionReceipts } from "../approval-requests.js";
import { resetClaudeUsage, syncClaudeUsage } from "../composer/claude-usage.js";
import { syncComposerMetrics } from "../composer/composer.js";
import { closeContextUsageTip, resetComposerMetrics } from "../composer/metrics.js";
import { focusPromptEditor, promptSelection } from "../composer/prompt-editor.js";
import { stopCatalogRefresh } from "../composer/skill-catalog.js";
import { refreshCachedCatalogs } from "../composer/skills.js";
import { flushPendingTranscriptPersists, rememberTranscript } from "../conversation/transcript.js";
import { stopGoalLiveTimer, syncGoalLiveTimer } from "../goal/state.js";
import { resumePendingGoalEditReceipts } from "../goal/status.js";
import { stopActivityTimer, syncActivityTimer } from "../messages/activity-state.js";
import { drainPendingNotificationOpen } from "../notifications.js";
import { finishQueueDrag } from "../queue/queue.js";
import { isTransportConnected, normalizeRelatedView, privateInputScope } from "./capabilities.js";
import {
  cancelConnectionProbe, cancelPendingNetworkProbeTimer, connecting, connectionOfflinePending,
  connectionReconnecting, connectionWasReconnectingBeforeHide, initialAuthenticationRequired,
  isNativeAuthorityProtected, isNetworkOnline, networkAuthority, recordRuntimeDiagnostic,
  setConnectionOfflinePending, setConnectionWasReconnectingBeforeHide, setNetworkAuthority,
  setPendingNetworkProbeCancel, setStreamRetry, stream, streamRetry, syncNativeHoldOverride,
  withRecoveryErrorSilence
} from "./connection-state.js";
import {
  beginConnectionGrace, clearConnectionGrace, CONNECTION_FLUCTUATION_GRACE_MS,
  CONNECTION_OFFLINE_GRACE_MS, refreshConnectedSession, setConnection
} from "./connection.js";
import {
  connect, ensureStream, probeConnectionRecovery, rememberPageInputs, retireForegroundReads,
  scheduleFastRecoveryProbe, startConnectionPoll, stopConnectionPoll, suspendPage
} from "./lifecycle.js";
import { handleInitialConnectionError, showConnectionRecovery } from "./login.js";
import { relatedExitTransition, relatedHistoryKey, relatedSessionView } from "./related-state.js";
import { scheduleRelatedOperationCheck, scheduleRelatedSessionCheck } from "./related.js";
import { rememberReadingPosition } from "./thread-cache.js";
import { sessionTools } from "../shell-state.js";
import {
  flushDeferredSidebarRender, startClientUnreadBadgePolling, stopClientUnreadBadgePolling, syncClientUnreadBadge
} from "../sidebar/list.js";

let promptFocusSnapshot = null;
function rememberPromptFocus(target = document.activeElement) {
  if (!session) { promptFocusSnapshot = null; return; }
  const prompt = getMainPaneRef("prompt");
  if (!prompt) return;
  // 审批/问答状态机主动踢焦（_approvalBlurring）或输入区已进入两行紧凑态时，绝不写入后台焦点快照，
  // 避免切回窗口后把光标强塞进 24px 紧凑框或在键盘模式下静默压扁正在展开的审批/问答卡。
  if (prompt._approvalBlurring || prompt.closest?.(".composer.is-compact-for-approval")) {
    promptFocusSnapshot = null;
    return;
  }
  if (target === prompt) promptFocusSnapshot = {
    prompt, selection: promptSelection(prompt), threadId: readMainSessionState().selectedId, selectionToken: readMainSessionState().selectionToken, scope: privateInputScope(session)
  };
}
function restorePromptFocus() {
  const snapshot = promptFocusSnapshot;
  if (!snapshot || document.hidden || document.hasFocus?.() === false) return;
  const prompt = getMainPaneRef("prompt");
  const active = document.activeElement;
  if (!session || snapshot.prompt !== prompt || snapshot.threadId !== readMainSessionState().selectedId
      || snapshot.selectionToken !== readMainSessionState().selectionToken
      || snapshot.scope !== privateInputScope(session) || !prompt?.isConnected || prompt.disabled
      || prompt.closest?.(".composer.is-compact-for-approval")
      || prompt.closest?.("[inert]") || document.querySelector?.("dialog[open]")
      || (typeof canMainPaneTakeFocus === "function" && !canMainPaneTakeFocus(prompt))
      || active && active !== prompt && active !== document.body && active !== document.documentElement) {
    promptFocusSnapshot = null;
    return;
  }
  // 用户要求独立客户端切回前台后继续编辑；经单一焦点门面以 passive-restore 恢复焦点与选区，
  // WebView 尚未拿到原生键盘焦点时 requireActiveAfterFocus 返回 false，保留快照等待后续真实聚焦。
  if (!focusPromptEditor(prompt, {
    intent: "passive-restore",
    selection: snapshot.selection,
    requireActiveAfterFocus: true
  })) return;
  promptFocusSnapshot = null;
}
function installPromptFocusTracking() {
  // 用户反馈 Alt+Tab、系统复制后无法续写：编辑框 focusout 可能早于 window.blur，须在目标丢失前保存选区。
  document.addEventListener("focusout", event => {
    if (event.target !== getMainPaneRef("prompt")) return;
    if (event.relatedTarget) promptFocusSnapshot = null;
    else rememberPromptFocus(event.target);
  }, true);
  document.addEventListener("focusin", event => {
    const prompt = getMainPaneRef("prompt");
    if (event.target !== prompt && event.target !== document.body && event.target !== document.documentElement)
      promptFocusSnapshot = null;
  }, true);
  // 主动点击页面其他位置属于新的焦点意图，不能让旧的后台快照在稍后重新抢回编辑框。
  document.addEventListener("pointerdown", event => {
    if (!getMainPaneRef("prompt")?.contains(event.target)) promptFocusSnapshot = null;
  }, true);
}
let resumedFromLeaveVisible = false;
function resumePage({ fromVisibility = false } = {}) {
  const wasLeaving = getPageLeaving();
  setPageLeaving(false);
  if (typeof setConnectionWasReconnectingBeforeHide === "function") setConnectionWasReconnectingBeforeHide(false);
  recordRuntimeDiagnostic("page.resume");
  if (!session) { retryConnectionRecovery(); return; }
  if (!wasLeaving) return;
  if (!fromVisibility && !document.hidden) resumedFromLeaveVisible = true;
  // 回前台瞬间错峰延后非首屏 models/skills 刷新，避免与 /api/session 及主会话补读并发抢占通道。
  refreshCachedCatalogs({ deferMs: 1200 });
  syncClaudeUsage();
  syncComposerMetrics();
  syncActivityTimer();
  syncGoalLiveTimer();
  if (typeof notifySidePanesVisibilityChanged === "function") notifySidePanesVisibilityChanged(true);
  scheduleRelatedSessionCheck();
  scheduleRelatedOperationCheck();
  startConnectionPoll(session.device.id);
  const networkOnline = typeof isNetworkOnline === "function"
    ? isNetworkOnline()
    : globalThis.navigator?.onLine !== false;
  if (!networkOnline) {
    setConnection(false);
    stream?.noteNetworkChange?.({ reason: "offline", online: false, explicit: false, immediate: true });
    return;
  }
  if (typeof resumePendingGoalEditReceipts === "function") resumePendingGoalEditReceipts();
  ensureStream({ suppressErrors: wasLeaving });
  void withRecoveryErrorSilence(() => refreshConnectedSession())
    .catch(() => {}).finally(drainPendingNotificationOpen);
}
export function retryConnectionRecovery({ suppressStreamErrors = false, recoveryProbe = false, quiet = false, preserveGrace = false, reason = "online" } = {}) {
  const networkOnline = typeof isNetworkOnline === "function"
    ? isNetworkOnline()
    : globalThis.navigator?.onLine !== false;
  if (getPageLeaving() || document.hidden || !networkOnline || initialAuthenticationRequired || connecting) return;
  if (!session) { void connect().catch(handleInitialConnectionError); return; }
  if (recoveryProbe) {
    void probeConnectionRecovery({ quiet, preserveGrace, reason }).catch(() => {
      if (preserveGrace && typeof connectionReconnecting === "boolean" && connectionReconnecting
          && typeof scheduleFastRecoveryProbe === "function") {
        scheduleFastRecoveryProbe({ reason, reset: true });
      }
    });
    return;
  }
  void recoverQuestionReceipts();
  refreshCachedCatalogs({ deferMs: 1200 });
  ensureStream({ suppressErrors: suppressStreamErrors });
  void withRecoveryErrorSilence(() => refreshConnectedSession())
    .catch(() => {});
}
// 移动端 Wi-Fi ↔ 蜂窝切换及 AP 漫游常不触发浏览器 offline/online：
// 独立于 installPageLifecycle 的基础监听安装，避免落入测试切片并统一兼容无 navigator 环境；
// 防抖后优先对存活 WS 发 2.5s 轻量 ping 验活，在宽限期内无感完成切链与快探。
function installNetworkEnvironmentListeners() {
  let networkChangeTimer = null;
  let pendingNetworkDetail = null;
  const cancelPending = (minPriority = Infinity) => {
    if (networkChangeTimer !== null && pendingNetworkDetail
        && (pendingNetworkDetail.priority || 1) > minPriority) {
      return;
    }
    if (networkChangeTimer !== null) {
      clearTimeout(networkChangeTimer);
      networkChangeTimer = null;
    }
    pendingNetworkDetail = null;
  };
  if (typeof setPendingNetworkProbeCancel === "function") setPendingNetworkProbeCancel(cancelPending);
  const readBrowserNetworkSignature = () => {
    const nav = globalThis.navigator;
    const conn = nav?.connection || nav?.mozConnection || nav?.webkitConnection;
    if (!conn) return "";
    return `${conn.type || ""}|${conn.effectiveType || ""}|${conn.downlink === 0 ? 0 : 1}`;
  };
  let lastBrowserNetworkSignature = readBrowserNetworkSignature();
  const triggerNetworkEnvironmentProbe = ({
    reason = "route-change",
    authoritative = false,
    online = null,
    changed = true,
    generation = null
  } = {}) => {
    if (getPageLeaving() || document.hidden || initialAuthenticationRequired || connecting || !session) return;
    // 若在防抖窗内已收到更新的网络权威事件（如 window.online/offline 或更新一轮原生事件），丢弃陈旧回调。
    if (generation !== null && typeof networkAuthority === "object" && networkAuthority
        && generation !== networkAuthority.generation) return;
    // 仅原生权威事件可携带固定 online 语义；浏览器 navigator.connection 路由线索必须实时读取权威在线态，
    // 杜绝 300ms 前闪断快照过期 online=false 在恢复后反杀健康连接。
    const effectiveOnline = authoritative && typeof online === "boolean"
      ? online
      : (typeof isNetworkOnline === "function" ? isNetworkOnline() : globalThis.navigator?.onLine !== false);
    if (!effectiveOnline) {
      if (getConnected() && typeof beginConnectionGrace === "function") {
        if (typeof setConnectionOfflinePending === "function") setConnectionOfflinePending(true);
        beginConnectionGrace({
          reason: "offline",
          graceMs: typeof CONNECTION_OFFLINE_GRACE_MS === "number" ? CONNECTION_OFFLINE_GRACE_MS : 4500,
          onExpire: () => {
            stopCatalogRefresh();
            retireForegroundReads("网络已离线");
            stream?.noteNetworkChange?.({ reason: "offline", online: false, explicit: authoritative, immediate: true });
            setConnection(false);
          }
        });
      } else if (typeof isTransportConnected === "function" && isTransportConnected()) {
        // 主面板已因单后端不可用处于 connected=false，但底层传输仍为在线（例如侧边 AGY/Claude 面板在线）：
        // 确认网络离线时与 window.offline 保持对称，立即退役读取并同步关闭 transportConnected，通知侧边面板。
        stopCatalogRefresh();
        retireForegroundReads("网络已离线");
        stream?.noteNetworkChange?.({ reason: "offline", online: false, explicit: authoritative, immediate: true });
        setConnection(false);
        return;
      }
      // 仅原生权威离线才标记 explicit:true 压制滞后的 WebView navigator.onLine=true；
      // 浏览器弱信号只做防抖降级，绝不把底层锁死在 explicitOffline。
      stream?.noteNetworkChange?.({ reason: "offline", online: false, explicit: authoritative });
      return;
    }
    recordRuntimeDiagnostic("network.change", { reason });
    if (connectionOfflinePending) {
      setConnectionOfflinePending(false);
      retireForegroundReads("网络已切换");
    }
    // 断网宽限期尾段恢复在线：立刻撤销旧离线拆流处理器并刷新在线恢复宽限窗口，
    // 防止旧倒计时在 100~300ms 后到期反杀正在握手的新 WS。
    if (getConnected() && typeof connectionReconnecting === "boolean" && connectionReconnecting
        && typeof beginConnectionGrace === "function") {
      beginConnectionGrace({
        reason,
        graceMs: typeof CONNECTION_FLUCTUATION_GRACE_MS === "number" ? CONNECTION_FLUCTUATION_GRACE_MS : 6000,
        clearExpireHandler: true,
        extend: true
      });
    }
    const willProbe = !getConnected() || connectionReconnecting || changed;
    if (willProbe) {
      // 交由 probeConnectionRecovery 统一执行一次 stream.noteNetworkChange(..., { deferOpen: true })，
      // 避免同次切网连发两次 noteNetworkChange，同时确保原生断网恢复必清 explicitOffline。
      const keepQuietGrace = getConnected();
      void probeConnectionRecovery({
        quiet: keepQuietGrace,
        preserveGrace: keepQuietGrace,
        reason,
        replacePending: changed
      }).catch(() => {
        if (connectionReconnecting && typeof scheduleFastRecoveryProbe === "function") {
          scheduleFastRecoveryProbe({ reason, reset: true });
        }
      });
    } else {
      stream?.noteNetworkChange?.({ reason, online: true });
    }
  };
  const scheduleNetworkEnvironmentProbe = (detail, delayMs) => {
    // Android 原生 ConnectivityManager 权威事件优先级（3）高于浏览器 navigator.connection（1），
    // 250ms 合并窗内低优先级滞后浏览器事件不得覆写高优先级原生状态。
    const nextPriority = detail.priority || 1;
    if (networkChangeTimer !== null && pendingNetworkDetail && (pendingNetworkDetail.priority || 1) > nextPriority) {
      return;
    }
    pendingNetworkDetail = detail;
    clearTimeout(networkChangeTimer);
    networkChangeTimer = setTimeout(() => {
      const payload = pendingNetworkDetail;
      networkChangeTimer = null;
      pendingNetworkDetail = null;
      if (payload) triggerNetworkEnvironmentProbe(payload);
    }, delayMs);
  };
  const nav = globalThis.navigator;
  const browserConn = nav?.connection || nav?.mozConnection || nav?.webkitConnection;
  browserConn?.addEventListener?.("change", () => {
    const nextSignature = readBrowserNetworkSignature();
    const changed = nextSignature !== lastBrowserNetworkSignature;
    lastBrowserNetworkSignature = nextSignature;
    if (!changed && getConnected() && !connectionReconnecting) return;
    scheduleNetworkEnvironmentProbe({
      reason: "route-change",
      authoritative: false,
      changed,
      priority: 1,
      generation: typeof networkAuthority === "object" && networkAuthority ? networkAuthority.generation : null
    }, 300);
  });
  globalThis.window?.addEventListener?.("elves-network-changed", event => {
    const detail = event?.detail || {};
    // 信任 Android 原生 ConnectivityManager 权威状态并立即写入单一网络事实源，
    // 使紧随其后的快探、宽限到期核对与恢复探测立即可见，避免被滞后 navigator.onLine 拦截。
    const isOnline = detail.connected !== false;
    const reason = detail.reason === "offline" || !isOnline ? "offline" : "route-change";
    const generation = typeof setNetworkAuthority === "function"
      ? setNetworkAuthority({ online: isOnline, priority: 3, reason })
      : null;
    if (isOnline && !getPageLeaving() && !document.hidden && !initialAuthenticationRequired && session) {
      // 原生恢复联网瞬间同步撤销旧离线待确认态与 onExpire 并延长恢复宽限窗口，
      // 杜绝宽限尾段 [graceEnd - 250ms, graceEnd] 内旧倒计时抢在 250ms 防抖回调前反杀打入硬离线。
      if (typeof connectionOfflinePending === "boolean" && connectionOfflinePending
          && typeof setConnectionOfflinePending === "function") {
        setConnectionOfflinePending(false);
        retireForegroundReads("网络已切换");
      }
      if (getConnected() && typeof connectionReconnecting === "boolean" && connectionReconnecting
          && typeof beginConnectionGrace === "function") {
        beginConnectionGrace({
          reason,
          graceMs: typeof CONNECTION_FLUCTUATION_GRACE_MS === "number" ? CONNECTION_FLUCTUATION_GRACE_MS : 6000,
          clearExpireHandler: true,
          extend: true
        });
      }
    }
    scheduleNetworkEnvironmentProbe({
      reason,
      authoritative: true,
      online: isOnline,
      changed: detail.changed !== false,
      priority: 3,
      generation
    }, 250);
  });
}
// 网络、可见性与页面离开/返回等页面生命周期事件。
export function installPageLifecycle() {
  installPromptFocusTracking();
  installNetworkEnvironmentListeners();
  window.addEventListener("online", () => {
    // 浏览器 online 优先级为 2：可取消优先级 <= 2 的挂起探测，不得抹除原生保护窗内的更高优先级事件。
    if (typeof cancelPendingNetworkProbeTimer === "function") cancelPendingNetworkProbeTimer({ minPriority: 2 });
    if (typeof setNetworkAuthority === "function") setNetworkAuthority({ online: null, priority: 2, reason: "online" });
    if (typeof isNetworkOnline === "function" && !isNetworkOnline()) return;
    const hadPendingOffline = typeof connectionOfflinePending === "boolean" && connectionOfflinePending;
    if (hadPendingOffline && typeof setConnectionOfflinePending === "function") {
      setConnectionOfflinePending(false);
      // 经历过短暂网卡 offline 后再切回新网络时，退役可能死挂在旧网卡上的陈旧只读请求并立即在新网络无缝续读。
      retireForegroundReads("网络已切换");
    }
    const softGrace = getConnected() && typeof connectionReconnecting === "boolean" && connectionReconnecting;
    if (softGrace && typeof beginConnectionGrace === "function") {
      // 宽限期尾段收到 online 立即撤销旧离线 onExpire 并延长恢复宽限，避免反杀正在握手的新连接。
      beginConnectionGrace({
        reason: "online",
        graceMs: typeof CONNECTION_FLUCTUATION_GRACE_MS === "number" ? CONNECTION_FLUCTUATION_GRACE_MS : 6000,
        clearExpireHandler: true,
        extend: true
      });
    }
    retryConnectionRecovery({ recoveryProbe: true, quiet: softGrace, preserveGrace: softGrace, reason: "online" });
  });
  window.addEventListener("offline", () => {
    // 若 Android 原生权威源刚在保护窗内宣告已联网（如刚切上 5G），忽略滞后的旧 Wi-Fi window.offline，
    // 同步补写 overrideOnline 防止 1500ms 保护窗到期反转脑裂，并向底层传递 route-change(deferOpen) 撤销/拦截底层防抖。
    if (typeof isNativeAuthorityProtected === "function" && isNativeAuthorityProtected()
        && typeof isNetworkOnline === "function" && isNetworkOnline()) {
      if (typeof syncNativeHoldOverride === "function") syncNativeHoldOverride();
      stream?.noteNetworkChange?.({ reason: "route-change", online: true, deferOpen: true });
      return;
    }
    if (typeof cancelPendingNetworkProbeTimer === "function") cancelPendingNetworkProbeTimer({ minPriority: 2 });
    if (typeof setNetworkAuthority === "function") setNetworkAuthority({ online: null, priority: 2, reason: "offline" });
    if (session) {
      // 用户要求手机端 Wi-Fi 切换和短暂网络波动不直接锁死交互：
      // 已在线时先进入 4.5s 软重连宽限期，不立即中断输入、弹窗或置灰按钮；持续离线超时后再真正硬离线并退役读取。
      if (getConnected() && typeof beginConnectionGrace === "function") {
        if (typeof setConnectionOfflinePending === "function") setConnectionOfflinePending(true);
        beginConnectionGrace({
          reason: "offline",
          graceMs: typeof CONNECTION_OFFLINE_GRACE_MS === "number" ? CONNECTION_OFFLINE_GRACE_MS : 4500,
          onExpire: () => {
            stopCatalogRefresh();
            retireForegroundReads("网络已离线");
            stream?.noteNetworkChange?.({ reason: "offline", online: false, explicit: false, immediate: true });
            setConnection(false);
          }
        });
        return;
      }
      stopCatalogRefresh();
      retireForegroundReads("网络已离线");
      stream?.noteNetworkChange?.({ reason: "offline", online: false, explicit: false, immediate: true });
      setConnection(false);
    } else if (!initialAuthenticationRequired) {
      stopCatalogRefresh();
      retireForegroundReads("网络已离线");
      showConnectionRecovery(new TypeError("网络已离线"));
    }
  });
  const syncPageHiddenAttribute = (forceHidden = null) => {
    const hidden = forceHidden === null ? document.hidden : forceHidden;
    const dataset = document?.documentElement?.dataset;
    if (dataset) dataset.pageHidden = hidden ? "true" : "false";
    // 解除 :root[data-page-hidden="true"] 隐藏态暂停后，在首帧绘制前按序补齐隐藏期延后的侧栏 DOM 渲染，
    // 并同步重对齐运行中星轨彗星的 startTime=0，消除暂停恢复相位漂移且避免首帧闪跳。
    if (!hidden) {
      if (typeof flushDeferredSidebarRender === "function") flushDeferredSidebarRender();
      if (typeof syncSessionActiveAnimations === "function") syncSessionActiveAnimations();
    }
  };
  syncPageHiddenAttribute();
  document.addEventListener("visibilitychange", () => {
    syncPageHiddenAttribute();
    if (document.hidden) {
      resumedFromLeaveVisible = false;
      stopCatalogRefresh();
      rememberPromptFocus();
      resetClaudeUsage();
      resetComposerMetrics();
      if (session) {
        if (typeof flushPendingTranscriptPersists === "function") flushPendingTranscriptPersists();
        rememberTranscript();
        rememberReadingPosition();
      }
      retireForegroundReads();
      stopActivityTimer();
      stopGoalLiveTimer();
      finishQueueDrag();
      closeContextUsageTip();
      stopConnectionPoll();
      // 仅取消未触发的合并定时器，并在切后台前对账清理已追平的 overrideOnline（保留仍存在滞后矛盾的权威态），
      // 避免退后台期间静默追平后网络再变化引发回前台脑裂，同时保护未变网络下滞后 navigator.onLine=false 不误拆健康 5G。
      if (typeof cancelPendingNetworkProbeTimer === "function") cancelPendingNetworkProbeTimer();
      if (typeof syncNativeHoldOverride === "function") syncNativeHoldOverride();
      if (typeof setConnectionWasReconnectingBeforeHide === "function") {
        setConnectionWasReconnectingBeforeHide(typeof connectionReconnecting === "boolean" && connectionReconnecting);
      }
      if (typeof clearConnectionGrace === "function") clearConnectionGrace({ render: false });
      cancelConnectionProbe();
      clearTimeout(streamRetry); setStreamRetry(null);
      if (typeof cancelAllQuestionAutoAdvance === "function") cancelAllQuestionAutoAdvance();
      if (typeof notifySidePanesVisibilityChanged === "function") notifySidePanesVisibilityChanged(false);
      startClientUnreadBadgePolling();
      return;
    }
    stopClientUnreadBadgePolling();
    syncClientUnreadBadge();
    recordRuntimeDiagnostic("page.visible");
    restorePromptFocus();
    if (getPageLeaving()) { resumedFromLeaveVisible = false; resumePage({ fromVisibility: true }); return; }
    if (resumedFromLeaveVisible) { resumedFromLeaveVisible = false; return; }
    const wasReconnectingBeforeHide = typeof connectionWasReconnectingBeforeHide === "boolean"
      && connectionWasReconnectingBeforeHide;
    if (typeof setConnectionWasReconnectingBeforeHide === "function") setConnectionWasReconnectingBeforeHide(false);
    syncClaudeUsage();
    syncComposerMetrics();
    syncActivityTimer();
    syncGoalLiveTimer();
    if (typeof notifySidePanesVisibilityChanged === "function") notifySidePanesVisibilityChanged(true);
    scheduleRelatedSessionCheck();
    if (session) startConnectionPoll(session.device.id);
    const networkOnline = typeof isNetworkOnline === "function"
      ? isNetworkOnline()
      : globalThis.navigator?.onLine !== false;
    if (session && !networkOnline) {
      // 切后台期间断网回前台：先确立业务离线/宽限态，再单向驱动底层流立即拆除陈旧后台连接
      //（防止 stream.readyState 停留假 OPEN 导致切会话将硬离线复活为假在线，且不触发多余宽限闪变）。
      if (wasReconnectingBeforeHide || !getConnected() || typeof beginConnectionGrace !== "function") {
        setConnection(false);
      } else {
        if (typeof setConnectionOfflinePending === "function") setConnectionOfflinePending(true);
        beginConnectionGrace({
          reason: "offline",
          graceMs: typeof CONNECTION_OFFLINE_GRACE_MS === "number" ? CONNECTION_OFFLINE_GRACE_MS : 4500,
          onExpire: () => {
            stopCatalogRefresh();
            retireForegroundReads("网络已离线");
            stream?.noteNetworkChange?.({ reason: "offline", online: false, explicit: false, immediate: true });
            setConnection(false);
          }
        });
      }
      stream?.noteNetworkChange?.({ reason: "offline", online: false, explicit: false, immediate: true });
      return;
    }
    if (typeof resumePendingGoalEditReceipts === "function") resumePendingGoalEditReceipts();
    retryConnectionRecovery({ suppressStreamErrors: true });
  });
  window.addEventListener("pagehide", () => { resumedFromLeaveVisible = false; syncPageHiddenAttribute(true); suspendPage(); });
  window.addEventListener("blur", () => { rememberPromptFocus(); finishQueueDrag(); });
  window.addEventListener("focus", restorePromptFocus);
  window.addEventListener("beforeunload", () => {
    recordRuntimeDiagnostic("page.beforeunload");
    // 导航可能被取消或交给 App 内置浏览器；只有 pagehide 才表示当前文档真正离开。
    rememberPageInputs();
  });
  window.addEventListener("pageshow", () => { syncPageHiddenAttribute(); resumePage(); });
  window.addEventListener("popstate", event => {
    if (!session) return;
    // 用户要求（UI-008）：popstate 在 window 上按注册顺序触发，先同步手机子智能体列表整页的挂起/恢复状态，
    // 再由 selectThread 切换会话与触发 sessionTools.updateContext()，避免返回 H1 或前进 H2 时误销毁列表页。
    sessionTools?.preparePopState?.(event);
    const id = new URLSearchParams(location.hash.slice(1)).get("thread");
    const view = normalizeRelatedView(event.state?.[relatedHistoryKey], id);
    if (id && (relatedExitTransition || id !== readMainSessionState().selectedId || JSON.stringify(view) !== JSON.stringify(relatedSessionView)))
      void selectThread(id, { closeSidebar: false, relatedView: view, focusSideInput: view?.kind === "side" })
        .catch(error => notice(error.message, true));
    else if (!id && readMainSessionState().selectedId) showWelcome();
  });
}
