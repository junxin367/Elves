// Claude 控制提示：目标、计划等原生控制提示；后台任务统一进入会话菜单。

import { createButton } from "../ui/button.js";
import { element } from "../ui/dom.js";
import { notice } from "../ui/notice.js";
import { reloadThread } from "../core/actions.js";
import { readMainSessionState } from "../core/pane-registry.js";
import { session } from "../core/state.js";
import { isClaude, privateInputScope } from "./session/capabilities.js";

let expandedClaudeGoalNotice = "";
// 用户要求网页能看出原版终端打开了回退菜单（/rewind，2.1.323 实测）：菜单打开期间网页消息只进入原生队列，
// 终端完成或取消回退后才执行；终端确认回退时，这些消息接在回退点之后执行。
export function claudeRewindDialogText(dialog) {
  const message = String(dialog?.description || "").split(/\s+/).filter(Boolean).join(" ").slice(0, 200);
  return [dialog?.step === "confirm"
    ? `终端正在确认回退到这条消息之前：${message || "（未读到消息原文）"}`
    : "终端正在选择要回退到哪条消息之前。",
  "此时发送的消息会先排队，等终端完成或取消回退后再执行；如果终端确认回退，这些消息会接在回退点之后执行。"];
}
// 计划审批批准项的中文按钮；原生措辞随权限配置变化（2.1.323 实测 auto mode / manually approve edits），未知措辞保留原文。
export function claudePlanOptionLabel(label) {
  const text = String(label || "").trim();
  if (/auto mode/i.test(text)) return "批准并使用自动模式";
  if (/auto-accept edits/i.test(text)) return "批准并自动接受编辑";
  if (/bypass permissions/i.test(text)) return "批准并跳过权限确认";
  if (/manually approve edits/i.test(text)) return "批准，编辑逐项确认";
  return `批准：${text}`;
}
export function renderClaudeControlNotices(root) {
  if (!isClaude()) return;
  // 用户确认后台任务放在会话菜单的子智能体上方，输入框不再重复展示后台任务横幅。
  // 压缩运行及终态统一进入正文；等待/待确认只走 renderCompactionBanner，避免输入区双重提示。
  for (const command of readMainSessionState().thread?.nativeCommands || []) {
    if (command.name !== "goal" || !["pending", "unknown", "failed"].includes(command.state)) continue;
    const message = command.state === "pending" ? "目标命令已受理，等待执行"
      : command.state === "unknown" ? "目标命令结果待确认，不会自动重发" : "目标命令未完成";
    const banner = element("div", "pending-banner", message);
    if (command.state !== "pending")
      banner.append(createButton({ label: "重新读取", accessibleLabel: "读取原生状态", variant: "text", size: "sm", onClick: () => void reloadThread().catch(error => notice(error.message, true)) }));
    root.append(banner);
  }
  const text = readMainSessionState().thread?.goalNotice;
  if (typeof text !== "string" || !text) return;
  const label = text.startsWith("Goal paused") ? "目标已暂停"
    : text.startsWith("Goal still active") ? "目标评估暂未完成"
      : text.startsWith("Goal cleared after an unrecoverable error") ? "目标因错误已结束" : "目标状态已更新";
  const details = element("details", "pending-banner");
  const key = JSON.stringify([privateInputScope(session), readMainSessionState().selectedId, text]);
  details.open = expandedClaudeGoalNotice === key;
  details.ontoggle = () => {
    if (details.isConnected === false) return;
    expandedClaudeGoalNotice = details.open ? key : "";
  };
  details.append(element("summary", "", `${label} · 查看原因`), element("div", "approval-description", text));
  root.append(details);
}
