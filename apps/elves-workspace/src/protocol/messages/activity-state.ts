import { stripGoalSentinelForDisplay } from "../../engines/markdown/markdown";
import { compactionAfterTurn } from "../conversation/transcript-events";
function textContent(item?: any): string {
  if (!item) return "";
  if (typeof item.text === "string") return item.text;
  if (Array.isArray(item.content)) return item.content.map((p: any) => (typeof p === "string" ? p : p?.text || "")).join("");
  return "";
}

// 活动分组状态：已渲染活动与计时器、最终消息定位，以及活动摘要更新。

export const renderedActivities = new Map<any, any>();
const extraActivityMaps = new Set<any>();
export function registerActivityMap(map?: any): any {
  if (map instanceof Map) extraActivityMaps.add(map);
}
export function unregisterActivityMap(map?: any): any {
  if (map) extraActivityMaps.delete(map);
}
function* allActivityMaps() {
  yield renderedActivities;
  for (const map of extraActivityMaps) yield map;
}
export function finalMessageIndex(turn?: any, { ignoreItem = null, running = turn.status === "inProgress" }: any = {}): any {
  const items: any = turn.items || [];
  let trailingCompletedWork: any = false;
  for (let index: any = items.length - 1; index >= 0; index--) {
    const item: any = items[index];
    if (item.type === "goalCompleted") continue;
    if (item.type === "contextCompaction") {
      // 用户要求（2026-12-24 统一压缩位置规则）：活跃执行轮次中触发轮内自动压缩（in_turn）时，
      // 压缩前刚输出的中间消息属于前半轮阶段产出，不得跨过进行中的轮内压缩先误判为独立最终回复再在续跑后缩回折叠组。
      if (running && !compactionAfterTurn(item, items, index)) {
        trailingCompletedWork = true;
      }
      continue;
    }
    // 运行中的待生效引导固定在正文底部承接区，不打断上方慢步骤流式正文的 finalMessageIndex 判定。
    if (running && item.type === "userMessage" && item.pendingSteering === true) continue;
    if (typeof ignoreItem === "function" && ignoreItem(item)) continue;
    // 用户要求报错独立成行展示；跳过尾部 error 项，使前序真实回复保持主正文样式与前置活动折叠，
    // 再由 history-view.js 将回复后的 error 项放在 afterFinalEvents 中紧随其后独占一行渲染。
    if (item.type === "error") continue;
    if (item.type === "agentMessage") {
      const rawText: any = textContent(item);
      const visibleText: any = stripGoalSentinelForDisplay(rawText, { streaming: running }).trim();
      if (!visibleText) continue;
      if (item.delivery === "async" || item.requestUserInputAsync != null) return -1;
      if (item.phase === "commentary") return -1;
      return !trailingCompletedWork || item.phase === "final_answer" ? index : -1;
    }
    if (
      !running &&
      (item.type === "reasoning" || (["commandExecution", "dynamicToolCall"].includes(item.type) && !["inProgress", "running"].includes(item.status)))
    ) {
      trailingCompletedWork = true;
      continue;
    }
    return -1;
  }
  return -1;
}
export function claudeTurnAwaitingStart(turn?: any): any {
  // 用户要求已接收后持续提供反馈；只显示原生已接收的待启动轮次，不把等待状态当成执行或入队依据。
  return (
    typeof turn?._nativeUserId === "string" &&
    !!turn._nativeUserId &&
    turn.status === "pending" &&
    turn._nativeDone !== true &&
    (turn.items || []).some((item: any) => item.type === "userMessage" && !item.remotePendingInput) &&
    !(turn.items || []).some((item: any) => {
      if (item.type !== "agentMessage") return false;
      const rawText: any = textContent(item);
      return stripGoalSentinelForDisplay(rawText, { streaming: false }).trim();
    })
  );
}
