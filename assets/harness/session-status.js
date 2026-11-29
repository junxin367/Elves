// 主列表、侧边列表与侧边标签共用的会话状态；只做展示判断，不授予发送、删除或审批权限。
import { normalizeBackgroundTasks, backgroundTaskCount } from "./background-tasks.js";

// 用户确认：占用 > 审批 > 回复 > 前台执行 > 异常 > 未读 > 后台任务 > 定时 > 空闲。
// waiting 仅保留给旧快照或类型未明的待处理请求，不把未知类型猜成审批。
const stateIcons = { occupied: "sessionLock", approval: "textCheck", reply: "chatMore", waiting: "chatMore",
  active: null, error: "warning", unread: null, background: "terminal", scheduled: "clock", idle: null };
export function sessionScheduledTimeLabel(value) {
  if (!Number.isFinite(value)) return "未设置时间";
  const date = new Date(value), now = new Date();
  const time = new Intl.DateTimeFormat("zh-CN", { hour: "2-digit", minute: "2-digit" }).format(date);
  return date.toDateString() === now.toDateString()
    ? `今天 ${time}` : `${date.getMonth() + 1}月${date.getDate()}日 ${time}`;
}
export function sessionAttentionState(item) {
  // 用户选定外部客户端占用优先显示闭合锁；只接受后台明确证据，设备只读及 Elves 自己持有不算占用。
  if (item?.externalWriter === true) return "occupied";
  const side = item?.sideThreadAttention;
  const own = item?.priority?.attentionState;
  const status = item?.status?.status || item?.status;
  const type = typeof status === "string" ? status : status?.type;
  // 执行/已读保护仍共用 waiting 分组；展示时再区分审批和回复，正文已读不能撤销请求。
  const waiting = sessionWaitingDetails(item);
  if (waiting.approval || waiting.reply || waiting.unknown) return "waiting";
  const active = typeof item?.priority?.active === "boolean" ? item.priority.active
    : own === "active" || !own && (["active", "inProgress", "running"].includes(type) || item?.running === true);
  if (side?.active || active) return "active";
  if (item?.lastTurnOutcome?.status === "failed"
      || ["failed", "rateLimit"].includes(item?.lastTurnOutcome?.kind)
      || own === "error" || side?.error) return "error";
  if (side?.unread || item?.hasUnreadTurn === true || item?.unread === true
      || item?.hasUnreadTurn == null && own === "unread") return "unread";
  // 原生任务明细/摘要是唯一后台执行证据；空明细覆盖旧摘要，不能用普通工具、队列或耗时推断。
  if (side?.background === true || sessionBackgroundTasks(item).length) return "background";
  const scheduled = item?.scheduledMessageSummary;
  if (Number.isSafeInteger(scheduled?.count) && scheduled.count > 0
      && Number.isSafeInteger(scheduled.nextSendAtMs) && scheduled.nextSendAtMs > 0) return "scheduled";
  return "idle";
}
export function sessionScheduledLabel(item) {
  const summary = item.scheduledMessageSummary, time = sessionScheduledTimeLabel(summary.nextSendAtMs);
  return summary.count > 1 ? `待定时发送 ${summary.count} 条，最近：${time}` : `待定时发送 · ${time}`;
}
function sessionBackgroundTasks(item) {
  return normalizeBackgroundTasks(item?.backgroundTaskItems, item?.backgroundTasks);
}
export function sessionWaitingDetails(item) {
  const requests = Array.isArray(item?.requests) ? item.requests : [];
  const status = item?.status?.status || item?.status;
  const flags = Array.isArray(status?.activeFlags) ? status.activeFlags : [];
  const side = item?.sideThreadAttention, own = item?.priority?.attentionState;
  let reply = false, approval = false, unknown = false;
  for (const request of requests) {
    if (["item/tool/requestUserInput", "remote/requestUserInputAsync"].includes(request?.method)) reply = true;
    else if (["item/commandExecution/requestApproval", "item/fileChange/requestApproval",
      "item/permissions/requestApproval"].includes(request?.method)) approval = true;
    else unknown = true;
  }
  if (!requests.length && (!own || own === "waiting")) {
    reply = flags.includes("waitingOnUserInput");
    approval = flags.includes("waitingOnApproval");
  }
  reply ||= own === "reply" || side?.reply === true;
  approval ||= own === "approval" || side?.approval === true;
  unknown ||= side?.waitingUnknown === true || side?.waiting === true && !side?.approval && !side?.reply;
  const type = typeof status === "string" ? status : status?.type;
  unknown ||= !reply && !approval && (own === "waiting" || item?.waiting === true || !own && type === "waiting");
  return { approval, reply, unknown };
}
export function sessionWaitingLabel(item) {
  const { approval, reply, unknown } = sessionWaitingDetails(item);
  return unknown || reply === approval ? "等待你的回复或审批" : approval ? "等待你的审批" : "等待你的回复";
}
export function normalizeSessionStatus(value) {
  if (!value || !Object.hasOwn(stateIcons, value.state)
      || typeof value.label !== "string" || !value.label || value.label.length > 256) return null;
  // iframe 只能提供已登记的展示状态和纯文字说明，图标名称由本页决定。
  return { state: value.state, label: value.label, icon: stateIcons[value.state] };
}
export function sessionStatusPresentation(item) {
  const projected = normalizeSessionStatus(item?.displayStatus);
  if (projected) return projected;
  const attention = sessionAttentionState(item), waiting = sessionWaitingDetails(item);
  const state = attention === "waiting" ? waiting.approval ? "approval" : waiting.reply ? "reply" : "waiting" : attention;
  const label = state === "occupied" ? "已在另一个应用中打开，当前仅可查看"
    : ["waiting", "approval", "reply"].includes(state) ? sessionWaitingLabel(item)
    : state === "background" ? (() => {
      const count = backgroundTaskCount(sessionBackgroundTasks(item));
      return count > 0 ? `后台任务运行中 · ${count} 项` : "后台任务运行中";
    })()
    : state === "scheduled" ? sessionScheduledLabel(item)
    : state === "active" ? "正在运行"
    : state === "unread" ? "有未读消息"
    : state === "error" ? item?.lastTurnOutcome?.kind === "rateLimit" ? "触发流量限制"
      : item?.sideThreadAttention?.error && item?.lastTurnOutcome?.status !== "failed"
        ? "侧边会话执行异常" : "执行失败"
    : "空闲";
  return { state, label, icon: stateIcons[state] };
}
