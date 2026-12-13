// 主列表、侧边列表与侧边标签共用的会话状态；只做展示判断，不授予发送、删除或审批权限。
import { normalizeBackgroundTasks, backgroundTaskCount } from "./background-tasks.js";
import { formatScheduledTime } from "./format.js";

/** @typedef {"occupied" | "approval" | "reply" | "waiting" | "active" | "error" | "unread" | "background" | "scheduled" | "idle"} SessionStatusState */
/** @typedef {"occupied" | "waiting" | "active" | "error" | "unread" | "background" | "scheduled" | "idle"} SessionAttentionState */
/** @typedef {{ approval: boolean, reply: boolean, unknown: boolean }} SessionWaitingDetails */
/** @typedef {{ state: SessionStatusState, label: string, icon: string | null }} SessionStatusPresentation */

/**
 * @typedef {Object} SessionScheduledMessageSummary
 * @property {number} [count]
 * @property {number} [nextSendAtMs]
 */

/**
 * @typedef {Object} SessionSideThreadAttention
 * @property {boolean} [active]
 * @property {boolean} [error]
 * @property {boolean} [unread]
 * @property {boolean} [background]
 * @property {boolean} [approval]
 * @property {boolean} [reply]
 * @property {boolean} [waiting]
 * @property {boolean} [waitingUnknown]
 */

/**
 * @typedef {Object} SessionPriorityInfo
 * @property {string} [attentionState]
 * @property {boolean} [active]
 */

/**
 * @typedef {Object} SessionTurnOutcome
 * @property {string} [status]
 * @property {string} [kind]
 */

/**
 * @typedef {Object} SessionStatusObject
 * @property {string} [type]
 * @property {string[]} [activeFlags]
 * @property {string | { type?: string, activeFlags?: string[] }} [status]
 */

/**
 * @typedef {Object} SessionStatusItem
 * @property {boolean | null} [externalWriter]
 * @property {SessionSideThreadAttention | null} [sideThreadAttention]
 * @property {SessionPriorityInfo | null} [priority]
 * @property {string | SessionStatusObject | null} [status]
 * @property {boolean} [running]
 * @property {boolean} [waiting]
 * @property {Array<{ method?: string }>} [requests]
 * @property {SessionTurnOutcome | null} [lastTurnOutcome]
 * @property {boolean | null} [hasUnreadTurn]
 * @property {boolean} [unread]
 * @property {unknown[]} [backgroundTaskItems]
 * @property {string | unknown[]} [backgroundTasks]
 * @property {SessionScheduledMessageSummary | null} [scheduledMessageSummary]
 * @property {{ state?: unknown, label?: unknown } | null} [displayStatus]
 */

// 用户确认：占用 > 审批 > 回复 > 前台执行 > 异常 > 未读 > 后台任务 > 定时 > 空闲。
// waiting 仅保留给旧快照或类型未明的待处理请求，不把未知类型猜成审批；
// active 使用用户确认的方案 B 星轨彗星图标（sessionActive），统一侧栏、侧边标签与相关会话菜单。
/** @type {{ [K in SessionStatusState]: string | null }} */
const stateIcons = {
  occupied: "sessionLock",
  approval: "textCheck",
  reply: "chatMore",
  waiting: "chatMore",
  active: "sessionActive",
  error: "warning",
  unread: null,
  background: "terminal",
  scheduled: "clock",
  idle: null,
};

/**
 * @param {unknown} state
 * @returns {state is SessionStatusState}
 */
function isSessionStatusState(state) {
  return typeof state === "string" && Object.hasOwn(stateIcons, state);
}

/**
 * @param {number | Date | null | undefined} value
 * @returns {string}
 */
export function sessionScheduledTimeLabel(value) {
  return formatScheduledTime(value);
}

/**
 * 归一化会话或轮次状态类型字符串（兼容 `{ status: { type } }`、`{ type }` 与裸字符串）。
 *
 * @param {unknown} status
 * @returns {string}
 */
export function statusTypeOf(status) {
  const raw = /** @type {{ status?: unknown, type?: unknown } | null | undefined} */ (status);
  const value = /** @type {{ type?: unknown } | string | null | undefined} */ (raw?.status || status);
  return typeof value === "string" ? value : typeof value?.type === "string" ? value.type : "";
}

/**
 * 判断状态类型是否属于会话活跃执行态（`active` / `inProgress` / `running`）。
 *
 * @param {unknown} type
 * @returns {boolean}
 */
export function isActiveStatusType(type) {
  return typeof type === "string" && ["active", "inProgress", "running"].includes(type);
}

/**
 * @param {SessionStatusItem | null | undefined} item
 * @returns {SessionAttentionState}
 */
export function sessionAttentionState(item) {
  // 用户选定外部客户端占用优先显示闭合锁；只接受后台明确证据，设备只读及 Elves 自己持有不算占用。
  if (item?.externalWriter === true) return "occupied";
  const side = item?.sideThreadAttention;
  const own = item?.priority?.attentionState;
  const type = statusTypeOf(item?.status);
  // 执行/已读保护仍共用 waiting 分组；展示时再区分审批和回复，正文已读不能撤销请求。
  const waiting = sessionWaitingDetails(item);
  if (waiting.approval || waiting.reply || waiting.unknown) return "waiting";
  const active =
    typeof item?.priority?.active === "boolean" ? item.priority.active : own === "active" || (!own && (isActiveStatusType(type) || item?.running === true));
  if (side?.active || active) return "active";
  const outcomeKind = item?.lastTurnOutcome?.kind;
  if (
    item?.lastTurnOutcome?.status === "failed" ||
    (typeof outcomeKind === "string" && ["failed", "rateLimit"].includes(outcomeKind)) ||
    own === "error" ||
    side?.error
  )
    return "error";
  if (side?.unread || item?.hasUnreadTurn === true || item?.unread === true || (item?.hasUnreadTurn == null && own === "unread")) return "unread";
  // 原生任务明细/摘要是唯一后台执行证据；空明细覆盖旧摘要，不能用普通工具、队列或耗时推断。
  if (side?.background === true || sessionBackgroundTasks(item).length) return "background";
  const scheduled = item?.scheduledMessageSummary;
  if (
    scheduled &&
    typeof scheduled.count === "number" &&
    Number.isSafeInteger(scheduled.count) &&
    scheduled.count > 0 &&
    typeof scheduled.nextSendAtMs === "number" &&
    Number.isSafeInteger(scheduled.nextSendAtMs) &&
    scheduled.nextSendAtMs > 0
  )
    return "scheduled";
  return "idle";
}

/**
 * @param {SessionStatusItem | null | undefined} item
 * @returns {string}
 */
export function sessionScheduledLabel(item) {
  const summary = item?.scheduledMessageSummary;
  const time = sessionScheduledTimeLabel(summary?.nextSendAtMs);
  return typeof summary?.count === "number" && summary.count > 1 ? `待定时发送 ${summary.count} 条，最近：${time}` : `待定时发送 · ${time}`;
}

/**
 * @param {SessionStatusItem | null | undefined} item
 * @returns {Array<{ id: string, kind: string, icon: string, count: number | null, name: string, elapsedMs: number | null }>}
 */
function sessionBackgroundTasks(item) {
  const summary = typeof item?.backgroundTasks === "string" ? item.backgroundTasks : "";
  return normalizeBackgroundTasks(item?.backgroundTaskItems, summary);
}

/**
 * @param {SessionStatusItem | null | undefined} item
 * @returns {SessionWaitingDetails}
 */
export function sessionWaitingDetails(item) {
  const requests = Array.isArray(item?.requests) ? item.requests : [];
  const rawStatus = item?.status;
  const status = rawStatus && typeof rawStatus === "object" && rawStatus.status ? rawStatus.status : rawStatus;
  const flags = status && typeof status === "object" && Array.isArray(status.activeFlags) ? status.activeFlags : [];
  const side = item?.sideThreadAttention,
    own = item?.priority?.attentionState;
  let reply = false,
    approval = false,
    unknown = false;
  for (const request of requests) {
    const method = request?.method;
    if (typeof method === "string" && ["item/tool/requestUserInput", "remote/requestUserInputAsync"].includes(method)) reply = true;
    else if (
      typeof method === "string" &&
      ["item/commandExecution/requestApproval", "item/fileChange/requestApproval", "item/permissions/requestApproval"].includes(method)
    )
      approval = true;
    else unknown = true;
  }
  if (!requests.length && (!own || own === "waiting")) {
    reply = flags.includes("waitingOnUserInput");
    approval = flags.includes("waitingOnApproval");
  }
  reply ||= own === "reply" || side?.reply === true;
  approval ||= own === "approval" || side?.approval === true;
  unknown ||= side?.waitingUnknown === true || (side?.waiting === true && !side?.approval && !side?.reply);
  const type = statusTypeOf(status);
  unknown ||= !reply && !approval && (own === "waiting" || item?.waiting === true || (!own && type === "waiting"));
  return { approval, reply, unknown };
}

/**
 * @param {SessionStatusItem | null | undefined} item
 * @returns {string}
 */
export function sessionWaitingLabel(item) {
  const { approval, reply, unknown } = sessionWaitingDetails(item);
  return unknown || reply === approval ? "等待你的回复或审批" : approval ? "等待你的审批" : "等待你的回复";
}

/**
 * @param {{ state?: unknown, label?: unknown } | null | undefined} value
 * @returns {SessionStatusPresentation | null}
 */
export function normalizeSessionStatus(value) {
  if (!value || !isSessionStatusState(value.state) || typeof value.label !== "string" || !value.label || value.label.length > 256) return null;
  // iframe 只能提供已登记的展示状态和纯文字说明，图标名称由本页决定。
  return { state: value.state, label: value.label, icon: stateIcons[value.state] };
}

/**
 * @param {SessionStatusItem | null | undefined} item
 * @returns {SessionStatusPresentation}
 */
export function sessionStatusPresentation(item) {
  const projected = normalizeSessionStatus(item?.displayStatus);
  if (projected) return projected;
  const attention = sessionAttentionState(item),
    waiting = sessionWaitingDetails(item);
  /** @type {SessionStatusState} */
  const state = attention === "waiting" ? (waiting.approval ? "approval" : waiting.reply ? "reply" : "waiting") : attention;
  const label =
    state === "occupied"
      ? "已在另一个应用中打开，当前仅可查看"
      : ["waiting", "approval", "reply"].includes(state)
        ? sessionWaitingLabel(item)
        : state === "background"
          ? (() => {
              const count = backgroundTaskCount(sessionBackgroundTasks(item));
              return typeof count === "number" && count > 0 ? `后台任务运行中 · ${count} 项` : "后台任务运行中";
            })()
          : state === "scheduled"
            ? sessionScheduledLabel(item)
            : state === "active"
              ? "正在运行"
              : state === "unread"
                ? "有未读消息"
                : state === "error"
                  ? item?.lastTurnOutcome?.kind === "rateLimit"
                    ? "触发流量限制"
                    : item?.sideThreadAttention?.error && item?.lastTurnOutcome?.status !== "failed"
                      ? "侧边会话执行异常"
                      : "执行失败"
                  : "空闲";
  return { state, label, icon: stateIcons[state] };
}
