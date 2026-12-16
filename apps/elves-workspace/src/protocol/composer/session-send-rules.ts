// 用户要求（第 3.1 节第 3 条）：协议规则以 6072e9be6 旧模块为准，不重写、不另造规则；
// 本文件原样迁移自 6072e9be6 assets/harness/features/composer/session-send-controller.js 中实现
// AGENTS.md「远程会话发送与显示约束」的核心判定规则（原 L143-173 与 L1838-1884）。

import { canQueueMessage } from "../../../../../assets/harness/core/action-guards.js";
import { recordDiagnostic } from "../../../../../assets/harness/diagnostics.js";
import { getConnected, getNativeConnectionVersion, session } from "../core/state";
import { backendConnected } from "../session/capabilities";
import { sharedSettingsState } from "../settings/shared-state";

export function isSendPaneOnline(pane: any, { getBackend = null, isBackendConnected = backendConnected, isMainConnected = getConnected }: any = {}) {
  return typeof pane !== "undefined" && pane && !pane.primaryMain && typeof getBackend === "function" ? isBackendConnected(getBackend()) : isMainConnected();
}

export function reportSendSidebarFailure(err: any, { isAuthorized, record = recordDiagnostic }: any = {}) {
  if (typeof isAuthorized === "function" && isAuthorized()) {
    record("remote.send.sidebar", { phase: "failure", errorType: err?.name || "Error" });
  }
}

export function isSameSendOwnershipTarget({
  isScopeValid,
  currentThreadId,
  expectedThreadId,
  pane,
  expectedBindingToken,
  expectedBindingEpoch,
  currentScope,
  expectedScope,
  getConnectionVersion = getNativeConnectionVersion,
  expectedConnectionVersion,
}: any) {
  return (
    isScopeValid() &&
    currentThreadId() === expectedThreadId &&
    pane.bindingToken === expectedBindingToken &&
    pane.bindingEpoch === expectedBindingEpoch &&
    currentScope() === expectedScope &&
    getConnectionVersion() === expectedConnectionVersion
  );
}

/**
 * 原样提取自 6072e9be6 features/composer/session-send-controller.js L1838-1884：
 * 严格守住 AGENTS.md「远程会话发送与显示约束」：
 * - 普通消息只有在明确确认当前会话正在执行（wasActiveOnSend === true）或 Codex 压缩期（queueOnly）时才允许入队；
 * - 空闲、未知状态或仅有旧队列残留（wasActiveOnSend === false）走直发；
 * - 入队路径经 core/action-guards.js::canQueueMessage 终审校验。
 */
export function evaluateSendSubmissionPolicy({
  wasCreating = false,
  goalMode = false,
  scheduledAt = null,
  backend = "codex",
  compacting = false,
  wasActiveOnSend = false,
  supportsSteerNow = false,
  sessionSendModeCapability = session?.capabilities?.sessionSendMode === true,
  configuredSendMode = typeof sharedSettingsState !== "undefined" ? sharedSettingsState.settings?.sessionSendMode : "queue",
  hasScheduledMessage = false,
  guardSnapshot = null,
}: any = {}) {
  const queueOnly = !scheduledAt && !goalMode && !wasCreating && backend === "codex" && compacting;
  // 用户拍板（OPT-003，2026-12-08）：仅普通 send（非新建/目标/定时/压缩排队）且服务端宣告能力时显式透传 sendMode；
  // 定时消息到期由服务端内部发起 send 且不传 sendMode，天然保持安全入队不插队。
  const canSpecifySendMode = !wasCreating && !goalMode && !scheduledAt && !queueOnly && sessionSendModeCapability === true;
  const requestedSendMode = canSpecifySendMode ? (configuredSendMode === "steer" ? "steer" : "queue") : "";
  const activeSteerSubmission = requestedSendMode === "steer" && wasActiveOnSend && !(typeof compacting !== "undefined" && compacting);
  // ARCH-003：排队入队路径（压缩期 queueOnly、显式 sendMode="queue" 运行中入队或非 steer 运行中入队）
  // 统一经 core/action-guards.js::canQueueMessage 终审校验，消除 0 调用死抽象并保持对外行为一致。
  const willQueueSubmission =
    !wasCreating &&
    !goalMode &&
    !scheduledAt &&
    (queueOnly || (wasActiveOnSend && (requestedSendMode === "queue" || (!activeSteerSubmission && !supportsSteerNow))));
  const queueGuard = willQueueSubmission && guardSnapshot ? canQueueMessage(guardSnapshot) : null;
  // 用户要求 Codex 执行或压缩期间仅保留模型/深度选择，排队消息不携带新设置；
  // OPT-003：三端执行中直发引导（sendMode: "steer"）同样不改写正在执行轮次的模型与思考深度，清空草稿时保留用户刚预选的模型选择。
  const modelApplies =
    !activeSteerSubmission &&
    (!!hasScheduledMessage || !!scheduledAt || wasCreating || backend === "claude" || backend === "antigravity" || (!wasActiveOnSend && !queueOnly));
  return {
    queueOnly,
    canSpecifySendMode,
    requestedSendMode,
    activeSteerSubmission,
    willQueueSubmission,
    queueGuard,
    modelApplies,
  };
}
