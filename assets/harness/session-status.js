// 主列表、侧边列表与侧边标签共用的七种会话状态；只做展示判断，不授予发送、删除或审批权限。

const stateIcons = { occupied: "lock", waiting: "chatQuestion", active: null, error: "warning", unread: null, scheduled: "clock", idle: null };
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
  const requests = Array.isArray(item?.requests) && item.requests.length > 0;
  const own = item?.priority?.attentionState;
  const status = item?.status?.status || item?.status;
  const type = typeof status === "string" ? status : status?.type;
  // 用户要求七种状态在所有会话入口按同一顺序互斥展示；正文已读不能撤销待处理请求。
  if (requests || side?.waiting || own === "waiting" || item?.waiting === true
      || !own && (type === "waiting" || (status?.activeFlags || []).some(flag =>
        flag === "waitingOnApproval" || flag === "waitingOnUserInput"))) return "waiting";
  const active = typeof item?.priority?.active === "boolean" ? item.priority.active
    : own === "active" || !own && (["active", "inProgress", "running"].includes(type) || item?.running === true);
  if (side?.active || active) return "active";
  if (item?.lastTurnOutcome?.status === "failed"
      || ["failed", "rateLimit"].includes(item?.lastTurnOutcome?.kind)
      || own === "error" || side?.error) return "error";
  if (side?.unread || item?.hasUnreadTurn === true || item?.unread === true
      || item?.hasUnreadTurn == null && own === "unread") return "unread";
  const scheduled = item?.scheduledMessageSummary;
  if (Number.isSafeInteger(scheduled?.count) && scheduled.count > 0
      && Number.isSafeInteger(scheduled.nextSendAtMs) && scheduled.nextSendAtMs > 0) return "scheduled";
  return "idle";
}
export function sessionScheduledLabel(item) {
  const summary = item.scheduledMessageSummary, time = sessionScheduledTimeLabel(summary.nextSendAtMs);
  return summary.count > 1 ? `待定时发送 ${summary.count} 条，最近：${time}` : `待定时发送 · ${time}`;
}
export function sessionWaitingLabel(item) {
  const requests = Array.isArray(item.requests) ? item.requests : [];
  const status = item.status?.status || item.status;
  const flags = Array.isArray(status?.activeFlags) ? status.activeFlags : [];
  let reply = false, approval = false, unknown = item.sideThreadAttention?.waiting === true;
  for (const request of requests) {
    if (["item/tool/requestUserInput", "remote/requestUserInputAsync"].includes(request?.method)) reply = true;
    else if (["item/commandExecution/requestApproval", "item/fileChange/requestApproval",
      "item/permissions/requestApproval"].includes(request?.method)) approval = true;
    else unknown = true;
  }
  if (!requests.length) {
    reply = flags.includes("waitingOnUserInput");
    approval = flags.includes("waitingOnApproval");
  }
  return unknown || reply === approval ? "等待你的回复或审批" : approval ? "等待你的审批" : "等待你的回复";
}
export function normalizeSessionStatus(value) {
  if (!value || !Object.hasOwn(stateIcons, value.state)
      || typeof value.label !== "string" || !value.label || value.label.length > 256) return null;
  // iframe 只能提供七种展示状态和纯文字说明，图标名称由本页决定。
  return { state: value.state, label: value.label, icon: stateIcons[value.state] };
}
export function sessionStatusPresentation(item) {
  const projected = normalizeSessionStatus(item?.displayStatus);
  if (projected) return projected;
  const state = sessionAttentionState(item);
  const label = state === "occupied" ? "已在另一个应用中打开，当前仅可查看"
    : state === "waiting" ? sessionWaitingLabel(item)
    : state === "scheduled" ? sessionScheduledLabel(item)
    : state === "active" ? "正在运行"
    : state === "unread" ? "有未读消息"
    : state === "error" ? item?.lastTurnOutcome?.kind === "rateLimit" ? "触发流量限制"
      : item?.sideThreadAttention?.error && item?.lastTurnOutcome?.status !== "failed"
        ? "侧边会话执行异常" : "执行失败"
    : "空闲";
  return { state, label, icon: stateIcons[state] };
}
