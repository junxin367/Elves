// 待发送状态：发送中的消息与计时器、发送请求、入参校验与发送成功确认。

import { notice } from "../ui/host-hooks";
import { updateComposer } from "../core/actions";
import { readMainSessionState } from "../core/pane-registry";
import { session } from "../core/state";
import { api } from "../api";
import { antigravityThreadId, claudeThreadId } from "../session/capabilities";
import { receiptNotice } from "./receipt-context";
import { visibleQueueMessageKey } from "./session-model";

// 跨项目切换时新建草稿中的项目级 $skill 允许灰态降级为 path === "" 并在切回原项目后自动恢复；
// 因此默认放行空串 path（仅要求合法字符串长度），在途发送回执载荷等强要求非空路径场景传 allowUnresolved: false。
export function validSkillSelection(value?: any, { allowUnresolved = true }: any = {}): any {
  return (
    value == null ||
    (Array.isArray(value) &&
      value.length <= 16 &&
      value.every(
        (skill: any) =>
          skill &&
          typeof skill.name === "string" &&
          skill.name.length > 0 &&
          skill.name.length <= 256 &&
          typeof skill.path === "string" &&
          (allowUnresolved || skill.path.length > 0) &&
          skill.path.length <= 4096,
      ))
  );
}
export function validQueuedImageSources(value?: any): any {
  // 与 attachments.js 及服务端单条 8 张上限同步，不能在取回时把第 5 张起误判为不可编辑。
  return (
    Array.isArray(value) &&
    value.length <= 8 &&
    value.every((source: any) => typeof source === "string" && source.length > 0 && source.length <= 32_767 && !/[\u0000-\u001f\u007f]/u.test(source)) &&
    new Set<any>(value).size === value.length
  );
}
export let pending: any = null;
export function setPending(value?: any): any {
  return (pending = value);
}
export let pendingSendRequest: any = null;
export function setPendingSendRequest(value?: any): any {
  return (pendingSendRequest = value);
}
export function reportMutationError(error?: any, owner: any = null): any {
  if (error?.name === "AbortError") return;
  if (error.pendingFeedback) {
    updateComposer();
    return;
  }
  if (owner) {
    receiptNotice(owner, error.message, true);
    return;
  }
  notice(error.message, true);
}
export function acceptedSendItem(items?: any, clientId?: any): any {
  return items.find(
    (item: any) =>
      (item.type === "userMessage" || (item.type === "steeringUserMessage" && item.status === "accepted")) &&
      !item.remotePendingInput &&
      !item.remoteCompactionInput &&
      (item.clientId === clientId || item.clientUserMessageId === clientId),
  );
}
export async function confirmPendingSend(current?: any, result: any = {}): Promise<any> {
  const threadId: any = current.payload?.threadId;
  const clientId: any = result?.clientUserMessageId ?? current.payload?.clientUserMessageId;
  // 两种原生实例的历史编辑都必须确认新消息已接收，原消息或排队记录不能充当成功证据。
  const historicalEdit = current.action === "editMessage";
  if (
    (current.action !== "send" && !historicalEdit) ||
    typeof threadId !== "string" ||
    typeof clientId !== "string" ||
    !/^[a-zA-Z0-9_-]{1,120}$/.test(clientId) ||
    (result?.threadId && result.threadId !== threadId) ||
    (result?.clientUserMessageId && current.payload?.clientUserMessageId && result.clientUserMessageId !== current.payload.clientUserMessageId)
  )
    return null;
  if (current.deviceId && current.deviceId !== session?.device.id) return null;
  current.confirmationClientUserMessageId = clientId;
  // 原生接受事件已到达时立即收敛回执；不再被慢速或未返回的 sendState 查询挡住。
  // 仅使用稳定轮次下的真实用户消息，排除发送占位和等待准入，保留未知结果不重发。
  const accepted: any =
    readMainSessionState().selectedId === threadId
      ? acceptedSendItem(
          [...readMainSessionState().turns.values()]
            .filter((turn: any) => (turn.id || turn.turnId) && !turn.pendingUserMessageAdmission)
            .flatMap((turn: any) => turn.items || []),
          clientId,
        )
      : null;
  if (accepted)
    return {
      ok: true,
      confirmed: true,
      deliveryState: "accepted",
      threadId,
      clientUserMessageId: clientId,
      messageId: accepted.serverUserMessageId || accepted.id,
    };
  if (pendingSendRequest?.current === current) return pendingSendRequest.promise;
  const promise: any = (async () => {
    if (session.capabilities?.queueSendRecovery === true) {
      const state = await api("/api/read/sendState", { threadId, clientUserMessageId: clientId });
      if (state?.threadId !== threadId || state.clientUserMessageId !== clientId) return null;
      // AGY 首次观察超时后原生仍可能明确拒绝；这是失败终态而非已送达，错误必须保留原文。
      if (state.deliveryState === "failed" && state.confirmed === false && antigravityThreadId(threadId) && typeof state.message === "string")
        return { ...state, ok: false };
      return state.confirmed === true && (historicalEdit ? state.deliveryState === "accepted" : ["queued", "accepted"].includes(state.deliveryState))
        ? state
        : null;
    }
    const queue = await api("/api/read/queue", { threadId });
    const queued: any = queue.threadId === threadId && (queue.queuedMessages || []).find((message: any) => visibleQueueMessageKey(message) === clientId);
    if (queued && !historicalEdit) return { ...queue, ok: true, confirmed: true, deliveryState: "queued", clientUserMessageId: clientId, messageId: queued.id };
    const history = await api("/api/read/history", { threadId, cursor: null });
    const delivered: any =
      history.threadId === threadId &&
      acceptedSendItem(
        (history.data || []).flatMap((turn: any) => turn.items || []),
        clientId,
      );
    return delivered ? { ok: true, confirmed: true, deliveryState: "accepted", threadId, clientUserMessageId: clientId, messageId: delivered.id } : null;
  })();
  const request: any = { current, promise };
  pendingSendRequest = request;
  try {
    return await promise;
  } finally {
    if (pendingSendRequest === request) pendingSendRequest = null;
  }
}
// 仅接受同一消息明确未派发的证据；旧服务仅按时间返回 notDelivered 时仍保持未知，不据此解锁重发。
export async function sendNotDelivered(current?: any): Promise<any> {
  const threadId: any = current.payload?.threadId,
    clientId: any = current.payload?.clientUserMessageId;
  if (
    (current.action !== "send" && current.action !== "editMessage") ||
    typeof threadId !== "string" ||
    typeof clientId !== "string" ||
    !claudeThreadId(threadId) ||
    session?.capabilities?.queueSendRecovery !== true ||
    (current.deviceId && current.deviceId !== session?.device.id)
  )
    return false;
  const state = await api("/api/read/sendState", { threadId, clientUserMessageId: clientId });
  return (
    state?.threadId === threadId &&
    state.clientUserMessageId === clientId &&
    state.deliveryState === "notDelivered" &&
    state.notSent === true &&
    state.confirmed !== true &&
    state.outcomeUnknown !== true
  );
}
