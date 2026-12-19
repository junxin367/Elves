// 发送状态：发送按钮、异常反馈条件、未知请求的退出等待计时，以及队列图片和 Claude 项目信任确认。

import { confirmAction } from "../ui/host-hooks";
import { api } from "../api";

export let threadOwnershipRetry: any = null;
export function setThreadOwnershipRetry(value?: any): any {
  return (threadOwnershipRetry = value);
}
export let sending: any = null;
export function setSending(value?: any): any {
  return (sending = value);
}
// 用户要求统一收敛三端“同步中…”并修复 AGY 已进入思考/回复后仍持续显示“同步中…”：
// 只要目标会话已收到本轮非用户输出（思考/回复/工具），或会话详情已加载且处于执行中/本次直发消息已确认可见，
// 即视为视图已同步到位，立即释放按钮并交给后台静默刷新，不阻塞停止生成与后续排队输入。（LP-0486 按 6072e9be6 恢复）
export function sendSyncSatisfied(submission?: any, { creating = false, selectedId = null, thread = null, turns = null, active = false }: any = {}): any {
  const targetId: any = submission?.threadId || submission?.payload?.threadId || null;
  if (!targetId || creating || selectedId !== targetId) return false;
  const clientId: any = submission?.clientUserMessageId || submission?.payload?.clientUserMessageId || null;
  const turnId: any = submission?.turnId || null;
  const turnList: any = Array.isArray(turns) ? turns : turns && typeof turns.values === "function" ? [...turns.values()] : [];
  const matchesUserItem = (item: any) =>
    item?.type === "userMessage" &&
    !item.remotePendingInput &&
    (!clientId || [item.clientId, item.clientUserMessageId, item.serverClientUserMessageId, item.id].includes(clientId));
  let targetTurn: any =
    turnId && turns
      ? typeof turns.get === "function"
        ? turns.get(turnId) || null
        : Array.isArray(turns)
          ? turns.find((candidate: any) => candidate?.id === turnId) || null
          : null
      : null;
  if (!targetTurn && turnList.length) {
    for (let i: any = turnList.length - 1; i >= 0; i--) {
      const candidate: any = turnList[i];
      if (!candidate) continue;
      if (clientId && (candidate.items || []).some(matchesUserItem)) {
        targetTurn = candidate;
        break;
      }
      // 仅当本次发送尚未返回明确 turnId 时，才允许回退匹配当前执行中的最新轮次，避免误命中尚未收敛的旧活跃轮次。
      if (!turnId && candidate.status === "inProgress") {
        targetTurn = candidate;
        break;
      }
    }
  }
  const hasReplyOutput = !!(
    targetTurn && (targetTurn.items || []).some((item: any) => item && item.type && item.type !== "userMessage" && !item.remoteCompactionInput)
  );
  // 新建会话 thread 尚未加载完成且非执行态时，不提前释放为无响应的假“发送”按钮；
  // 已有执行态（可立即展示停止按钮）或目标会话详情已到位时立即释放同步中。
  if (hasReplyOutput && (active || thread?.id === targetId)) return true;
  if (thread?.id !== targetId) return false;
  if (active) return true;
  if (submission?.sendDisplay?.confirmed === true) return true;
  return !!(targetTurn && (targetTurn.items || []).some(matchesUserItem));
}
export let composerDiagnosticState: any = "";
export function setComposerDiagnosticState(value?: any): any {
  return (composerDiagnosticState = value);
}
// 仅在 Claude / AGY 已明确送达不明时，沿用 3 分钟后的“放弃等待”；正常在途多久都不弹回执。
export const claudeGiveUpDelayMs = 180000;
let pendingFeedbackTimer: any = null;
export function setPendingFeedbackTimer(value?: any): any {
  return (pendingFeedbackTimer = value);
}
export function pendingFeedbackReady(record?: any): any {
  // 用户要求：计时不作为送达证据。普通在途、服务仍在处理或恢复时缺少时间都不显示核对入口。
  if (["failed", "completed"].includes(record?.receiptState ?? record?.state)) return false;
  return (
    !!record &&
    (record.invalid === true ||
      record.recoveryUnavailable === true ||
      record.receiptMissing === true ||
      (record.receiptState ?? record.state ?? record.recoveryState) === "unknown")
  );
}
export function clearPendingFeedbackTimer(): any {
  clearTimeout(pendingFeedbackTimer);
  pendingFeedbackTimer = null;
}
export function queuedEditHasOriginalImages(edit?: any): any {
  // 用户要求普通队列消息恢复到输入框后按普通消息编辑；只有原消息确实带图片时，
  // 才显示“原图片会保留”提示，不能因为处于队列编辑态就误报图片限制。
  return (
    edit?.imageRemoval === true ||
    edit?.imageEditing === true ||
    (Array.isArray(edit?.originalImageSources) && edit.originalImageSources.length > 0) ||
    (Array.isArray(edit?.attachments) && edit.attachments.length > 0)
  );
}
export async function prepareClaudeProjectCreation(payload?: any, stillCurrent?: any): Promise<any> {
  const result = await api("/api/read/projectTrust", {
    backend: "claude",
    instanceId: payload.instanceId,
    projectId: payload.projectId,
  });
  if (!stillCurrent()) return false;
  if (result?.instanceId !== payload.instanceId || typeof result?.trustPath !== "string" || !result.trustPath)
    throw new Error("项目目录信任检查结果不匹配，草稿已保留，请重新选择项目后重试。");
  if (result.trusted === true) return true;
  // 用户要求在远程完成一次目录信任；明确显示实例和真实信任边界，取消和切换项目均不写入或发送。
  const confirmed = await confirmAction(
    "信任 Claude 项目目录",
    `实例：${result.instanceLabel || payload.instanceId}\n目录：${result.trustPath}\n` +
      "允许 Claude 加载此项目的规则和工具配置。仅确认你信任的项目；确认后继续发送当前消息。",
    "信任并继续",
    false,
    "project-trust-confirmation",
  );
  if (!confirmed || !stillCurrent()) return false;
  payload.trustProject = true;
  payload.expectedProjectPath = result.trustPath;
  return true;
}
