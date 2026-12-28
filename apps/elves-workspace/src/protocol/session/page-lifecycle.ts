// 页面生命周期：前后台切换时暂停与恢复，以及连接恢复重试。
// 用户要求（第 3.1 节第 3 条 / 第 3.4 节）：本模块自 6072e9be6 原样迁移为 TypeScript，只加类型与改 import 路径，协议规则以旧模块为准。

import { isElvesClient, notice } from "../ui/host-hooks";
import { selectThread, showWelcome } from "../core/actions";
import { canMainPaneTakeFocus, getMainPaneRef, notifySidePanesVisibilityChanged, readMainSessionState } from "../core/pane-registry";
import { getPageLeaving, session, setPageLeaving } from "../core/state";
import { recoverQuestionReceipts } from "../approval-requests";
import { stopCatalogRefresh } from "../composer/skill-catalog";
import { refreshCachedCatalogs } from "../composer/skills";
import { stopGoalLiveTimer, syncGoalLiveTimer } from "../goal/state";
import { isTransportConnected, normalizeRelatedView, privateInputScope } from "./capabilities";
import { usesLoopbackTransport } from "../../../../../assets/harness/channels.js";
import {
  cancelConnectionProbe,
  cancelPendingNetworkProbeTimer,
  connecting,
  connectionOfflinePending,
  connectionReconnecting,
  connectionWasReconnectingBeforeHide,
  initialAuthenticationRequired,
  isNativeAuthorityProtected,
  isNetworkOnline,
  networkAuthority,
  recordRuntimeDiagnostic,
  setConnectionOfflinePending,
  setConnectionWasReconnectingBeforeHide,
  setNetworkAuthority,
  setPendingNetworkProbeCancel,
  setStreamRetry,
  stream,
  streamRetry,
  syncNativeHoldOverride,
  withRecoveryErrorSilence,
} from "./connection-state";
import {
  beginConnectionGrace,
  clearConnectionGrace,
  CONNECTION_FLUCTUATION_GRACE_MS,
  CONNECTION_OFFLINE_GRACE_MS,
  refreshConnectedSession,
  setConnection,
} from "./connection";
import {
  connect,
  ensureStream,
  probeConnectionRecovery,
  rememberPageInputs,
  retireForegroundReads,
  scheduleFastRecoveryProbe,
  startConnectionPoll,
  stopConnectionPoll,
  suspendPage,
} from "./lifecycle";
import { relatedExitTransition, relatedHistoryKey, relatedSessionView } from "./related-state";
import {
  cancelAllQuestionAutoAdvance,
  closeContextUsageTip,
  drainPendingNotificationOpen,
  finishQueueDrag,
  flushDeferredSidebarRender,
  flushPendingTranscriptPersists,
  focusPromptEditor,
  handleInitialConnectionError,
  promptSelection,
  rememberTranscript,
  resetClaudeUsage,
  resetComposerMetrics,
  resumePendingGoalEditReceipts,
  scheduleRelatedOperationCheck,
  scheduleRelatedSessionCheck,
  showConnectionRecovery,
  stopActivityTimer,
  syncActivityTimer,
  syncClaudeUsage,
  syncComposerMetrics,
  syncSessionActiveAnimations,
} from "./session-lifecycle-hooks";
import { rememberReadingPosition } from "./thread-cache";
import { sessionTools } from "./shell-hooks";

let pageLifecycleCleanups: Array<() => void> = [];
function bindLifecycleListener(target: any, type: string, listener: any, capture?: any): void {
  if (capture === undefined) {
    target?.addEventListener?.(type, listener);
    pageLifecycleCleanups.push(() => target?.removeEventListener?.(type, listener));
  } else {
    target?.addEventListener?.(type, listener, capture);
    pageLifecycleCleanups.push(() => target?.removeEventListener?.(type, listener, capture));
  }
}
export function uninstallPageLifecycle(): void {
  for (const cleanup of pageLifecycleCleanups.splice(0)) cleanup();
  setPendingNetworkProbeCancel(null);
}

// 按 6072e9be6 恢复（LP-0684）：旧位置 assets/harness/app.js:112-113、features/session/side-panel.js:123-135、features/session/page-lifecycle.js:157-189。
// 页面从 pageLeaving 恢复到前台（resumePage 清零 pageLeaving 后）同步通知已订阅模块重同步事件流与 sidePresence 租约，
// 彻底消除 pageshow/visibilitychange 监听注册顺序依赖；不随 uninstallPageLifecycle 清空，由订阅方自行退订。
export interface PageLifecycleResumeDetail {
  readonly online: boolean;
  readonly hasSession: boolean;
}
const pageResumeListeners = new Set<(detail: PageLifecycleResumeDetail) => void>();
export function subscribePageLifecycleResume(listener: (detail: PageLifecycleResumeDetail) => void): () => void {
  pageResumeListeners.add(listener);
  return () => {
    pageResumeListeners.delete(listener);
  };
}
function notifyPageLifecycleResumed(detail: PageLifecycleResumeDetail): void {
  for (const listener of [...pageResumeListeners]) {
    listener(detail);
  }
}

let promptFocusSnapshot: any = null;
let suppressNextFocusOutSnapshot = false;

/**
 * 判定当前是否属于禁止“锁屏/切后台回来被动抢回编辑框焦点”的移动端环境（Android App 容器或纯触屏粗指针网页）。
 * 用户反馈（2026-12-28）：手机端焦点不在编辑框时锁屏再亮屏会弹出系统「复制 / 分享 / 全选」浮层（粘贴为空）。
 * 后台焦点快照恢复仅服务 PC 桌面端（Windows 独立客户端 Alt+Tab 续写，见 docs/product-standards/clients/windows-workspace.md）；
 * Android App 与纯触屏移动网页禁止被动回焦空编辑框，避免非手势 focus() 与 ProseMirror 选区同步在系统层诱发异常浮层。
 */
export function isTouchOrAndroidNoPassiveFocusRestoreEnv(win: any = typeof window !== "undefined" ? window : undefined): boolean {
  const targetWin = win;
  if (!targetWin) return false;
  if (typeof targetWin.__ELVES_CLIENT__?.open === "function") return false;
  if (targetWin.ElvesAndroid && typeof targetWin.ElvesAndroid.postMessage === "function") return true;
  if (typeof targetWin.matchMedia === "function") {
    try {
      if (targetWin.matchMedia("(hover: none) and (pointer: coarse)")?.matches === true) return true;
    } catch {}
  }
  return false;
}

function isEditableActiveElement(el: any): boolean {
  if (!el || typeof el !== "object") return false;
  const tag = typeof el.tagName === "string" ? el.tagName.toUpperCase() : "";
  if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return true;
  const contentEditableAttr = el.getAttribute?.("contenteditable");
  if (el.isContentEditable === true || (contentEditableAttr !== null && contentEditableAttr !== undefined && contentEditableAttr !== "false")) {
    return true;
  }
  return Boolean(el.closest?.('input, textarea, select, [contenteditable]:not([contenteditable="false"])'));
}

/**
 * 移动端息屏/切后台（document.hidden === true）且焦点不在任何可编辑控件时，
 * 清理折叠态或纯空白悬空 DOM Selection，防止 Android WebView 亮屏重获窗口焦点时误弹系统「复制 / 分享 / 全选」浮层；
 * 若用户确实长按选中了可见非空文本，保持原选区不误删。
 */
export function clearDanglingSelectionOnMobileHide(
  doc: any = typeof document !== "undefined" ? document : undefined,
  win: any = typeof window !== "undefined" ? window : undefined,
): boolean {
  if (!doc || !win || !isTouchOrAndroidNoPassiveFocusRestoreEnv(win)) return false;
  if (isEditableActiveElement(doc.activeElement)) return false;
  const sel = typeof win.getSelection === "function" ? win.getSelection() : null;
  if (!sel || !(sel.rangeCount > 0)) return false;
  const text = String(sel.toString?.() ?? "")
    .replace(/\u200b/g, "")
    .trim();
  if (!sel.isCollapsed && text.length > 0) return false;
  if (typeof sel.removeAllRanges === "function") {
    sel.removeAllRanges();
    return true;
  }
  return false;
}

function isPromptDomNode(candidate: any): boolean {
  return Boolean(
    candidate &&
      typeof candidate === "object" &&
      (typeof candidate.contains === "function" || typeof candidate.focus === "function" || "isConnected" in candidate),
  );
}
// 按 6072e9be6 恢复（LP-0127 / LP-0143）：旧位置 assets/harness/features/session/page-lifecycle.js:72-155
// pane-registry 中 prompt ref 在 React 架构下可能是 PromptEditorHandle 对象（真实节点位于 .element / .dom / .view.dom）或尚未注册返回 null，
// 统一解析嵌套节点与可聚焦编辑框节点，并在缺失时回退查询 #prompt/.prompt-editor，避免前台切回焦点恢复失效或 pointerdown 抛 TypeError。
function resolveMainPromptElement(promptRef: any = getMainPaneRef("prompt")): any {
  if (promptRef && typeof promptRef === "object") {
    const nested: any = promptRef.element ?? promptRef.dom ?? promptRef.view?.dom ?? null;
    if (isPromptDomNode(nested)) return nested;
    if (typeof promptRef.contains === "function" || "isConnected" in promptRef) return promptRef;
  }
  if (typeof document !== "undefined" && typeof document.querySelector === "function") {
    const domFallback: any = document.querySelector("#prompt, .prompt-editor");
    if (isPromptDomNode(domFallback)) return domFallback;
  }
  return isPromptDomNode(promptRef) ? promptRef : null;
}
function isTargetInsidePrompt(promptNode: any, target: any): boolean {
  if (!promptNode || !target) return false;
  if (target === promptNode) return true;
  if (typeof promptNode.contains !== "function") return false;
  if (typeof Node === "function" && promptNode instanceof Node && !(target instanceof Node)) return false;
  return Boolean(promptNode.contains(target));
}
function rememberPromptFocus(target: any = document.activeElement): any {
  if (!session || isTouchOrAndroidNoPassiveFocusRestoreEnv()) {
    promptFocusSnapshot = null;
    return;
  }
  const prompt: any = resolveMainPromptElement();
  if (!prompt) return;
  // 审批/问答状态机主动踢焦（_approvalBlurring）或输入区已进入两行紧凑态时，绝不写入后台焦点快照，
  // 避免切回窗口后把光标强塞进 24px 紧凑框或在键盘模式下静默压扁正在展开的审批/问答卡。
  if (prompt._approvalBlurring || prompt.closest?.(".composer.is-compact-for-approval")) {
    promptFocusSnapshot = null;
    return;
  }
  if (isTargetInsidePrompt(prompt, target))
    promptFocusSnapshot = {
      prompt,
      selection: promptSelection(prompt),
      threadId: readMainSessionState().selectedId,
      selectionToken: readMainSessionState().selectionToken,
      scope: privateInputScope(session),
    };
}
function restorePromptFocus(): any {
  if (isTouchOrAndroidNoPassiveFocusRestoreEnv()) {
    promptFocusSnapshot = null;
    return;
  }
  const snapshot: any = promptFocusSnapshot;
  if (!snapshot || document.hidden || document.hasFocus?.() === false) return;
  const prompt: any = resolveMainPromptElement();
  const active: any = document.activeElement;
  if (
    !session ||
    snapshot.prompt !== prompt ||
    snapshot.threadId !== readMainSessionState().selectedId ||
    snapshot.selectionToken !== readMainSessionState().selectionToken ||
    snapshot.scope !== privateInputScope(session) ||
    !prompt?.isConnected ||
    prompt.disabled ||
    prompt.closest?.(".composer.is-compact-for-approval") ||
    prompt.closest?.("[inert]") ||
    document.querySelector?.("dialog[open]") ||
    !canMainPaneTakeFocus(prompt) ||
    (active && !isTargetInsidePrompt(prompt, active) && active !== document.body && active !== document.documentElement)
  ) {
    promptFocusSnapshot = null;
    return;
  }
  // 用户要求独立客户端切回前台后继续编辑；经单一焦点门面以 passive-restore 恢复焦点与选区，
  // WebView 尚未拿到原生键盘焦点时 requireActiveAfterFocus 返回 false，保留快照等待后续真实聚焦。
  if (
    !focusPromptEditor(prompt, {
      intent: "passive-restore",
      selection: snapshot.selection,
      requireActiveAfterFocus: true,
    })
  )
    return;
  promptFocusSnapshot = null;
}
function installPromptFocusTracking(): any {
  suppressNextFocusOutSnapshot = false;
  // 用户反馈 Alt+Tab、系统复制后无法续写：编辑框 focusout 可能早于 window.blur，须在目标丢失前保存选区；
  // 但若紧邻前一步用户刚在编辑框外空白区触发 pointerdown 主动失焦（relatedTarget 为 null），不得把已失焦编辑框重新写回快照。
  bindLifecycleListener(
    document,
    "focusout",
    (event: any) => {
      if (!isTargetInsidePrompt(resolveMainPromptElement(), event.target)) return;
      if (suppressNextFocusOutSnapshot) {
        suppressNextFocusOutSnapshot = false;
        promptFocusSnapshot = null;
        return;
      }
      if (event.relatedTarget) promptFocusSnapshot = null;
      else rememberPromptFocus(event.target);
    },
    true,
  );
  bindLifecycleListener(
    document,
    "focusin",
    (event: any) => {
      suppressNextFocusOutSnapshot = false;
      const prompt: any = resolveMainPromptElement();
      if (!isTargetInsidePrompt(prompt, event.target) && event.target !== document.body && event.target !== document.documentElement) {
        promptFocusSnapshot = null;
      }
    },
    true,
  );
  // 主动点击页面其他位置属于新的焦点意图，不能让旧的后台快照在稍后重新抢回编辑框。
  bindLifecycleListener(
    document,
    "pointerdown",
    (event: any) => {
      const prompt: any = resolveMainPromptElement();
      if (!isTargetInsidePrompt(prompt, event?.target)) {
        promptFocusSnapshot = null;
        suppressNextFocusOutSnapshot = isTargetInsidePrompt(prompt, document.activeElement);
      } else {
        suppressNextFocusOutSnapshot = false;
      }
    },
    true,
  );
  // 若外部 pointerdown 未引发失焦（如发送按钮 preventDefault 保焦），在指针结束或按键时复位抑制标记，不影响后续桌面 Alt+Tab。
  const resetSuppress = () => {
    suppressNextFocusOutSnapshot = false;
  };
  bindLifecycleListener(document, "pointerup", resetSuppress, true);
  bindLifecycleListener(document, "pointercancel", resetSuppress, true);
  bindLifecycleListener(document, "keydown", resetSuppress, true);
}
let resumedFromLeaveVisible: any = false;
function resumePage({ fromVisibility = false }: any = {}): any {
  const wasLeaving: any = getPageLeaving();
  setPageLeaving(false);
  setConnectionWasReconnectingBeforeHide(false);
  recordRuntimeDiagnostic("page.resume");
  if (!session) {
    if (wasLeaving) notifyPageLifecycleResumed({ online: isNetworkOnline(), hasSession: false });
    retryConnectionRecovery();
    return;
  }
  if (!wasLeaving) return;
  if (!fromVisibility && !document.hidden) resumedFromLeaveVisible = true;
  // 回前台瞬间错峰延后非首屏 models/skills 刷新，避免与 /api/session 及主会话补读并发抢占通道。
  refreshCachedCatalogs({ deferMs: 1200 });
  syncClaudeUsage();
  syncComposerMetrics();
  syncActivityTimer();
  syncGoalLiveTimer();
  notifySidePanesVisibilityChanged(true);
  scheduleRelatedSessionCheck();
  scheduleRelatedOperationCheck();
  startConnectionPoll(session.device.id);
  const networkOnline: any = isNetworkOnline();
  if (!networkOnline) {
    setConnection(false);
    notifyPageLifecycleResumed({ online: false, hasSession: true });
    stream?.noteNetworkChange?.({ reason: "offline", online: false, explicit: false, immediate: true });
    return;
  }
  notifyPageLifecycleResumed({ online: true, hasSession: true });
  resumePendingGoalEditReceipts();
  ensureStream({ suppressErrors: wasLeaving });
  void withRecoveryErrorSilence(() => refreshConnectedSession())
    .catch(() => {})
    .finally(drainPendingNotificationOpen);
}
export function retryConnectionRecovery({
  suppressStreamErrors = false,
  recoveryProbe = false,
  quiet = false,
  preserveGrace = false,
  reason = "online",
}: any = {}): any {
  const networkOnline: any = isNetworkOnline();
  if (getPageLeaving() || document.hidden || !networkOnline || initialAuthenticationRequired || connecting) return;
  if (!session) {
    void connect().catch(handleInitialConnectionError);
    return;
  }
  if (recoveryProbe) {
    void probeConnectionRecovery({ quiet, preserveGrace, reason }).catch(() => {
      if (preserveGrace && typeof connectionReconnecting === "boolean" && connectionReconnecting) {
        scheduleFastRecoveryProbe({ reason, reset: true });
      }
    });
    return;
  }
  void recoverQuestionReceipts();
  refreshCachedCatalogs({ deferMs: 1200 });
  ensureStream({ suppressErrors: suppressStreamErrors });
  void withRecoveryErrorSilence(() => refreshConnectedSession()).catch(() => {});
}
// 用户要求手机端 Wi-Fi 切换和短暂网络波动不直接锁死交互：
// 已在线时先进入 4.5s 软重连宽限期，不立即中断输入、弹窗或置灰按钮；持续离线超时后再真正硬离线并退役读取。
export function beginOfflineConnectionGrace({ explicit = false }: any = {}): any {
  setConnectionOfflinePending(true);
  return beginConnectionGrace({
    reason: "offline",
    graceMs: typeof CONNECTION_OFFLINE_GRACE_MS === "number" ? CONNECTION_OFFLINE_GRACE_MS : 4500,
    onExpire: () => {
      stopCatalogRefresh();
      retireForegroundReads("网络已离线");
      stream?.noteNetworkChange?.({ reason: "offline", online: false, explicit, immediate: true });
      setConnection(false);
    },
  });
}
// 移动端 Wi-Fi ↔ 蜂窝切换及 AP 漫游常不触发浏览器 offline/online：
// 独立于 installPageLifecycle 的基础监听安装，避免落入测试切片并统一兼容无 navigator 环境；
// 防抖后优先对存活 WS 发 2.5s 轻量 ping 验活，在宽限期内无感完成切链与快探。
function installNetworkEnvironmentListeners(): any {
  let networkChangeTimer: any = null;
  let pendingNetworkDetail: any = null;
  const cancelPending = (minPriority: any = Infinity) => {
    if (networkChangeTimer !== null && pendingNetworkDetail && (pendingNetworkDetail.priority || 1) > minPriority) {
      return;
    }
    if (networkChangeTimer !== null) {
      clearTimeout(networkChangeTimer);
      networkChangeTimer = null;
    }
    pendingNetworkDetail = null;
  };
  setPendingNetworkProbeCancel(cancelPending);
  const readBrowserNetworkSignature = () => {
    const nav: any = globalThis.navigator;
    const conn: any = nav?.connection || nav?.mozConnection || nav?.webkitConnection;
    if (!conn) return "";
    return `${conn.type || ""}|${conn.effectiveType || ""}|${conn.downlink === 0 ? 0 : 1}`;
  };
  let lastBrowserNetworkSignature: any = readBrowserNetworkSignature();
  const triggerNetworkEnvironmentProbe = ({ reason = "route-change", authoritative = false, online = null, changed = true, generation = null }: any = {}) => {
    if (getPageLeaving() || document.hidden || initialAuthenticationRequired || connecting || !session) return;
    // 若在防抖窗内已收到更新的网络权威事件（如 window.online/offline 或更新一轮原生事件），丢弃陈旧回调。
    if (generation !== null && typeof networkAuthority === "object" && networkAuthority && generation !== networkAuthority.generation) return;
    // 仅原生权威事件可携带固定 online 语义；浏览器 navigator.connection 路由线索必须实时读取权威在线态，
    // 杜绝 300ms 前闪断快照过期 online=false 在恢复后反杀健康连接。
    const effectiveOnline: any = authoritative && typeof online === "boolean" ? online : isNetworkOnline();
    if (!effectiveOnline) {
      if (isTransportConnected()) {
        beginOfflineConnectionGrace({ explicit: authoritative });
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
    if (isTransportConnected() && connectionReconnecting) {
      beginConnectionGrace({
        reason,
        graceMs: typeof CONNECTION_FLUCTUATION_GRACE_MS === "number" ? CONNECTION_FLUCTUATION_GRACE_MS : 6000,
        clearExpireHandler: true,
        extend: true,
      });
    }
    const willProbe: any = !isTransportConnected() || connectionReconnecting || changed;
    if (willProbe) {
      // 交由 probeConnectionRecovery 统一执行一次 stream.noteNetworkChange(..., { deferOpen: true })，
      // 避免同次切网连发两次 noteNetworkChange，同时确保原生断网恢复必清 explicitOffline。
      const keepQuietGrace: any = isTransportConnected();
      void probeConnectionRecovery({
        quiet: keepQuietGrace,
        preserveGrace: keepQuietGrace,
        reason,
        replacePending: changed,
      }).catch(() => {
        if (connectionReconnecting) {
          scheduleFastRecoveryProbe({ reason, reset: true });
        }
      });
    } else {
      stream?.noteNetworkChange?.({ reason, online: true });
    }
  };
  const scheduleNetworkEnvironmentProbe = (detail: any, delayMs: any) => {
    // Android 原生 ConnectivityManager 权威事件优先级（3）高于浏览器 navigator.connection（1），
    // 250ms 合并窗内低优先级滞后浏览器事件不得覆写高优先级原生状态。
    const nextPriority: any = detail.priority || 1;
    if (networkChangeTimer !== null && pendingNetworkDetail && (pendingNetworkDetail.priority || 1) > nextPriority) {
      return;
    }
    pendingNetworkDetail = detail;
    clearTimeout(networkChangeTimer);
    networkChangeTimer = setTimeout(() => {
      const payload: any = pendingNetworkDetail;
      networkChangeTimer = null;
      pendingNetworkDetail = null;
      if (payload) triggerNetworkEnvironmentProbe(payload);
    }, delayMs);
  };
  const nav: any = globalThis.navigator;
  const browserConn: any = nav?.connection || nav?.mozConnection || nav?.webkitConnection;
  if (browserConn) {
    bindLifecycleListener(browserConn, "change", () => {
      const nextSignature: any = readBrowserNetworkSignature();
      const changed: any = nextSignature !== lastBrowserNetworkSignature;
      lastBrowserNetworkSignature = nextSignature;
      if (!changed && isTransportConnected() && !connectionReconnecting) return;
      scheduleNetworkEnvironmentProbe(
        {
          reason: "route-change",
          authoritative: false,
          changed,
          priority: 1,
          generation: typeof networkAuthority === "object" && networkAuthority ? networkAuthority.generation : null,
        },
        300,
      );
    });
  }
  bindLifecycleListener(globalThis.window, "elves-network-changed", (event: any) => {
    const detail: any = event?.detail || {};
    // 信任 Android 原生 ConnectivityManager 权威状态并立即写入单一网络事实源，
    // 使紧随其后的快探、宽限到期核对与恢复探测立即可见，避免被滞后 navigator.onLine 拦截。
    const isOnline: any = detail.connected !== false;
    const reason: any = detail.reason === "offline" || !isOnline ? "offline" : "route-change";
    const generation: any = setNetworkAuthority({ online: isOnline, priority: 3, reason });
    if (isOnline && !getPageLeaving() && !document.hidden && !initialAuthenticationRequired && session) {
      // 原生恢复联网瞬间同步撤销旧离线待确认态与 onExpire 并延长恢复宽限窗口，
      // 杜绝宽限尾段 [graceEnd - 250ms, graceEnd] 内旧倒计时抢在 250ms 防抖回调前反杀打入硬离线。
      if (typeof connectionOfflinePending === "boolean" && connectionOfflinePending) {
        setConnectionOfflinePending(false);
        retireForegroundReads("网络已切换");
      }
      if (isTransportConnected() && connectionReconnecting) {
        beginConnectionGrace({
          reason,
          graceMs: typeof CONNECTION_FLUCTUATION_GRACE_MS === "number" ? CONNECTION_FLUCTUATION_GRACE_MS : 6000,
          clearExpireHandler: true,
          extend: true,
        });
      }
    }
    scheduleNetworkEnvironmentProbe(
      {
        reason,
        authoritative: true,
        online: isOnline,
        changed: detail.changed !== false,
        priority: 3,
        generation,
      },
      250,
    );
  });
}
// 网络、可见性与页面离开/返回等页面生命周期事件。
export function installPageLifecycle(): () => void {
  uninstallPageLifecycle();
  installPromptFocusTracking();
  installNetworkEnvironmentListeners();
  // Windows 自动恢复和用户唤醒可连续到达。与已有 1 秒在途探测复用窗口一致，不拆活连接或重载工作区。
  let lastResume = -Infinity;
  let lastVisible = -Infinity;
  bindLifecycleListener(window, "elves:system-resume", () => {
    if (!isElvesClient() || !usesLoopbackTransport() || !session || document.hidden || getPageLeaving()) return;
    const now = Date.now();
    if (now - Math.max(lastResume, lastVisible) < 1000) return;
    lastResume = now;
    recordRuntimeDiagnostic("page.resume", { phase: "start" });
    void probeConnectionRecovery({ quiet: true, preserveGrace: true, replacePending: true, reason: "route-change" })
      .then(ok => recordRuntimeDiagnostic("page.resume", { phase: ok ? "complete" : "failure", durationMs: Date.now() - now }))
      .catch(() => recordRuntimeDiagnostic("page.resume", { phase: "failure", durationMs: Date.now() - now }));
  });
  bindLifecycleListener(window, "online", () => {
    // 浏览器 online 优先级为 2：可取消优先级 <= 2 的挂起探测，不得抹除原生保护窗内的更高优先级事件。
    cancelPendingNetworkProbeTimer({ minPriority: 2 });
    setNetworkAuthority({ online: null, priority: 2, reason: "online" });
    if (!isNetworkOnline()) return;
    const hadPendingOffline: any = typeof connectionOfflinePending === "boolean" && connectionOfflinePending;
    if (hadPendingOffline) {
      setConnectionOfflinePending(false);
      // 经历过短暂网卡 offline 后再切回新网络时，退役可能死挂在旧网卡上的陈旧只读请求并立即在新网络无缝续读。
      retireForegroundReads("网络已切换");
    }
    const softGrace: any = isTransportConnected() && connectionReconnecting;
    if (softGrace) {
      // 宽限期尾段收到 online 立即撤销旧离线 onExpire 并延长恢复宽限，避免反杀正在握手的新连接。
      beginConnectionGrace({
        reason: "online",
        graceMs: typeof CONNECTION_FLUCTUATION_GRACE_MS === "number" ? CONNECTION_FLUCTUATION_GRACE_MS : 6000,
        clearExpireHandler: true,
        extend: true,
      });
    }
    retryConnectionRecovery({ recoveryProbe: true, quiet: softGrace, preserveGrace: softGrace, reason: "online" });
  });
  bindLifecycleListener(window, "offline", () => {
    if (usesLoopbackTransport()) return;
    // 若 Android 原生权威源刚在保护窗内宣告已联网（如刚切上 5G），忽略滞后的旧 Wi-Fi window.offline，
    // 同步补写 overrideOnline 防止 1500ms 保护窗到期反转脑裂，并向底层传递 route-change(deferOpen) 撤销/拦截底层防抖。
    if (isNativeAuthorityProtected() && isNetworkOnline()) {
      syncNativeHoldOverride();
      stream?.noteNetworkChange?.({ reason: "route-change", online: true, deferOpen: true });
      return;
    }
    cancelPendingNetworkProbeTimer({ minPriority: 2 });
    setNetworkAuthority({ online: null, priority: 2, reason: "offline" });
    if (session) {
      if (isTransportConnected()) {
        beginOfflineConnectionGrace({ explicit: false });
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
  const syncPageHiddenAttribute = (forceHidden: any = null) => {
    const hidden: any = forceHidden === null ? document.hidden : forceHidden;
    const dataset: any = document?.documentElement?.dataset;
    if (dataset) dataset.pageHidden = hidden ? "true" : "false";
    // 解除 :root[data-page-hidden="true"] 隐藏态暂停后，在首帧绘制前按序补齐隐藏期延后的侧栏 DOM 渲染，
    // 并同步重对齐运行中星轨彗星的 startTime=0，消除暂停恢复相位漂移且避免首帧闪跳。
    if (!hidden) {
      flushDeferredSidebarRender();
      syncSessionActiveAnimations();
    }
  };
  syncPageHiddenAttribute();
  bindLifecycleListener(document, "visibilitychange", () => {
    syncPageHiddenAttribute();
    if (document.hidden) {
      resumedFromLeaveVisible = false;
      suppressNextFocusOutSnapshot = false;
      stopCatalogRefresh();
      rememberPromptFocus();
      clearDanglingSelectionOnMobileHide(document, window);
      resetClaudeUsage();
      resetComposerMetrics();
      if (session) {
        // 先排队写入轻量 ("view", "last") 再序列化大体积 transcript，避免移动端划掉进程时被大快照堵住。
        rememberReadingPosition();
        flushPendingTranscriptPersists();
        rememberTranscript();
      }
      retireForegroundReads();
      stopActivityTimer();
      stopGoalLiveTimer();
      finishQueueDrag();
      closeContextUsageTip();
      stopConnectionPoll();
      // 仅取消未触发的合并定时器，并在切后台前对账清理已追平的 overrideOnline（保留仍存在滞后矛盾的权威态），
      // 避免退后台期间静默追平后网络再变化引发回前台脑裂，同时保护未变网络下滞后 navigator.onLine=false 不误拆健康 5G。
      cancelPendingNetworkProbeTimer();
      syncNativeHoldOverride();
      setConnectionWasReconnectingBeforeHide(typeof connectionReconnecting === "boolean" && connectionReconnecting);
      clearConnectionGrace({ render: false });
      cancelConnectionProbe();
      clearTimeout(streamRetry);
      setStreamRetry(null);
      cancelAllQuestionAutoAdvance();
      notifySidePanesVisibilityChanged(false);
      // 托盘后台未读角标轮询已由 useWorkspaceRuntime.ts -> sidebarController.startUnreadBadgePolling 唯一负责，
      // 协议层不再重复触发，避免切后台时并发发出双份 /api/read/sidebar (lightweight:true)。（fix4 G1-E：LP-0037）
      return;
    }
    recordRuntimeDiagnostic("page.visible");
    restorePromptFocus();
    if (getPageLeaving()) {
      resumedFromLeaveVisible = false;
      resumePage({ fromVisibility: true });
      return;
    }
    if (resumedFromLeaveVisible) {
      resumedFromLeaveVisible = false;
      return;
    }
    const wasReconnectingBeforeHide: any = typeof connectionWasReconnectingBeforeHide === "boolean" && connectionWasReconnectingBeforeHide;
    setConnectionWasReconnectingBeforeHide(false);
    syncClaudeUsage();
    syncComposerMetrics();
    syncActivityTimer();
    syncGoalLiveTimer();
    notifySidePanesVisibilityChanged(true);
    scheduleRelatedSessionCheck();
    if (session) startConnectionPoll(session.device.id);
    const networkOnline: any = isNetworkOnline();
    if (session && !networkOnline) {
      // 切后台期间断网回前台：先确立业务离线/宽限态，再单向驱动底层流立即拆除陈旧后台连接
      //（防止 stream.readyState 停留假 OPEN 导致切会话将硬离线复活为假在线，且不触发多余宽限闪变）。
      if (wasReconnectingBeforeHide || !isTransportConnected()) {
        setConnection(false);
      } else {
        beginOfflineConnectionGrace({ explicit: false });
      }
      stream?.noteNetworkChange?.({ reason: "offline", online: false, explicit: false, immediate: true });
      return;
    }
    resumePendingGoalEditReceipts();
    if (Date.now() - lastResume < 1000) return;
    lastVisible = Date.now();
    retryConnectionRecovery({ suppressStreamErrors: true });
  });
  bindLifecycleListener(window, "pagehide", () => {
    resumedFromLeaveVisible = false;
    syncPageHiddenAttribute(true);
    suspendPage();
  });
  bindLifecycleListener(window, "blur", () => {
    suppressNextFocusOutSnapshot = false;
    rememberPromptFocus();
    finishQueueDrag();
  });
  bindLifecycleListener(window, "focus", restorePromptFocus);
  bindLifecycleListener(window, "beforeunload", () => {
    recordRuntimeDiagnostic("page.beforeunload");
    // 导航可能被取消或交给 App 内置浏览器；只有 pagehide 才表示当前文档真正离开。
    rememberPageInputs();
  });
  bindLifecycleListener(window, "pageshow", () => {
    syncPageHiddenAttribute();
    resumePage();
  });
  bindLifecycleListener(window, "popstate", (event: any) => {
    if (!session) return;
    // 用户要求（UI-008）：popstate 在 window 上按注册顺序触发，先同步手机子智能体列表整页的挂起/恢复状态，
    // 再由 selectThread 切换会话与触发 sessionTools.updateContext()，避免返回 H1 或前进 H2 时误销毁列表页。
    sessionTools?.preparePopState?.(event);
    const id: any = new URLSearchParams(location.hash.slice(1)).get("thread");
    const view: any = normalizeRelatedView(event.state?.[relatedHistoryKey], id);
    if (id && (relatedExitTransition || id !== readMainSessionState().selectedId || JSON.stringify(view) !== JSON.stringify(relatedSessionView)))
      void selectThread(id, { closeSidebar: false, relatedView: view, focusSideInput: view?.kind === "side" }).catch((error: any) =>
        notice(error.message, true),
      );
    else if (!id && readMainSessionState().selectedId) showWelcome();
  });
  return uninstallPageLifecycle;
}
