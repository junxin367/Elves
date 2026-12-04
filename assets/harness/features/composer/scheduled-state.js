// 定时发送草稿状态与时间文案：时间选择属于当前会话草稿，实际定时消息由 Harness 独立保存。
import { sessionScheduledTimeLabel } from "../../session-status.js";
import { getMainPaneComposer } from "../../core/pane-registry.js";

export function setSelectedScheduledAt(value) {
  const next = Number.isSafeInteger(value) && value > 0 ? value : null;
  const st = typeof getMainPaneComposer === "function" ? getMainPaneComposer()?.state : null;
  if (st) st.selectedScheduledAt = next;
  return next;
}
// 编辑框标记、定时消息列表、菜单说明和提示共用：当天只写“今天 HH:mm”，其余写日期；按本机时区显示。
export function scheduledTimeLabel(value) {
  return sessionScheduledTimeLabel(value);
}
