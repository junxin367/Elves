import { getMainConversationPane, readMainSessionState } from "../core/pane-registry";
import { session } from "../core/state";
import { privateInputScope } from "../session/capabilities";
import { computeContiguousTailOlderCursor } from "./windowed-transcript";

// 历史与正文视图的共享状态：历史读取进度、游标与失败标记，正文滚动、跟随、已渲染条目与分页加载按钮。

export let historyLoadFrame: any = null;
export function setHistoryLoadFrame(value?: any): any {
  return (historyLoadFrame = value);
}
export let recentHistoryPage: any = null;
export function setRecentHistoryPage(value?: any): any {
  return (recentHistoryPage = value);
}
export let messageFrame: any = null;
export function setMessageFrame(value?: any): any {
  return (messageFrame = value);
}
// 单一真源：正文事件行白名单（transcript-events 与 live-store 共用，避免多处手写漂移且零循环依赖）。
export const transcriptEventTypes = new Set<any>([
  "modelChanged",
  "modelRerouted",
  "contextCompaction",
  "goalCompleted",
  "backgroundTaskContinuation",
  "claudeTaskNotification",
  "claudeLocalCommand",
  "claudeNotice",
]);
export const storedTranscriptEventTypes = new Set<any>(
  [...transcriptEventTypes].filter((type: any) => type !== "claudeTaskNotification" && type !== "backgroundTaskContinuation"),
);
// 场景 04b：已有会话中因鉴权失效、未登录或 CLI 启动/退出失败导致发送直接被拒时，
// 在当前会话末尾内联显示与终态错误一致的无边框错误提示（按授权作用域隔离，切会话/删会话/登出/新轮开始时清除）。
const threadInlineErrors = new Map<any, any>();
function threadInlineErrorKey(threadId?: any): any {
  const scope: any = privateInputScope(session) || "";
  return `${scope}:${threadId}`;
}
export function threadInlineError(threadId?: any): any {
  return typeof threadId === "string" && threadId ? threadInlineErrors.get(threadInlineErrorKey(threadId)) || null : null;
}
export function setThreadInlineError(threadId?: any, error?: any): any {
  if (typeof threadId !== "string" || !threadId) return;
  const key: any = threadInlineErrorKey(threadId);
  if (!error) threadInlineErrors.delete(key);
  else threadInlineErrors.set(key, error);
}
export function clearThreadInlineError(threadId?: any): any {
  if (typeof threadId === "string" && threadId) threadInlineErrors.delete(threadInlineErrorKey(threadId));
}
export function clearAllThreadInlineErrors(): any {
  threadInlineErrors.clear();
}
export function visibleMessageAnchor(root?: any): any {
  const box: any = root.getBoundingClientRect();
  const candidates: any = [...root.querySelectorAll("[data-key]"), ...root.querySelectorAll("[data-activity-key]"), ...root.querySelectorAll(".turn")];
  for (const node of candidates) {
    const rect: any = node.getBoundingClientRect();
    if (rect.height && rect.bottom > box.top && rect.top < box.bottom) return { node, key: node.dataset.key, offset: rect.top - box.top };
  }
  return null;
}
export function legacySentDisplayTurn(turn?: any): any {
  // 旧版本曾把补插出的已接替提问写成只有 id/status/items 的完成轮次，用户升级后旧缓存仍会把旧消息插到执行中轮次前后。
  // 真实轮次带有原生或分页字段；仍未见原生正文的成功投影带 remotePendingInput，均不在此剔除范围内。
  return (
    turn?.status === "completed" &&
    Object.keys(turn).every((key: any) => ["id", "status", "items"].includes(key)) &&
    Array.isArray(turn.items) &&
    turn.items.length > 0 &&
    turn.items.every((item: any) => item?.type === "userMessage" && item.remoteConfirmedInput === true && !item.remotePendingInput)
  );
}

// 用户要求长历史与实时消息保持原生顺序；较早 HTTP 回包不能撤回新通知给出的顺序。
// 统一维护后端返回的权威全量轮次顺序（Claude 与 Antigravity 共用）：
// 仅按权威顺序排列已加载轮次并保留未进入权威列表的本地实时新轮次；
// 实时尾部的连续窗口收敛与分页游标校准统一交由 WindowedTranscript 的 LIVE_TAIL 模式执行（ARCH-R11）。
export function orderClaudeHistoryTurns(ids?: any, readVersion: any = readMainSessionState().messageVersion, { state = null }: any = {}): any {
  const targetState: any = state || getMainConversationPane()?.state;
  const targetTurns: any = targetState?.turns;
  if (!targetState || !targetTurns || Object.isFrozen(targetTurns)) return ids;
  if (Array.isArray(ids) && (!targetState.claudeOrder || readVersion >= (targetState.claudeOrderVersion || 0))) {
    targetState.claudeOrder = [...ids];
    targetState.claudeOrderVersion = readVersion;
  } else if (!Array.isArray(targetState.claudeOrder)) return ids;
  const order: any = targetState.claudeOrder;
  const known = new Set<any>(order);
  const entries: any = order.filter((id: any) => targetTurns.has(id)).map((id: any) => [id, targetTurns.get(id)]);
  // 原生列表尚未包含的实时输入或本地预览继续保留，不能把补历史等同删除。
  entries.push(...[...targetTurns].filter(([id]: any) => !known.has(id)));
  targetTurns.clear();
  for (const [id, turn] of entries) targetTurns.set(id, turn);
  return order;
}
export function isKnownUnloadedHistoryTurn(turnId?: any): any {
  const st: any = readMainSessionState();
  if (!turnId || st.turns.has(turnId)) return false;
  return Array.isArray(st.claudeHistoryOrder) && st.claudeHistoryOrder.includes(turnId);
}
export function currentClaudeHistoryOrder(): any {
  const order: any = readMainSessionState().claudeHistoryOrder;
  return Array.isArray(order) ? [...order] : null;
}
export function claudeHistoryCursor(ids?: any, state: any = null): any {
  const targetTurns: any = state ? state.turns || state : readMainSessionState().turns;
  return computeContiguousTailOlderCursor(ids, targetTurns);
}
export function mergeLiveText(snapshot?: any, live?: any, partial: any = false, newer: any = true): any {
  snapshot = String(snapshot || "");
  live = String(live || "");
  if (!live || snapshot.startsWith(live) || (partial && snapshot.includes(live))) return snapshot;
  if (!snapshot || live.startsWith(snapshot)) return live;
  if (!newer) return snapshot;
  if (!partial) return live;
  const prefix = new Uint32Array(live.length);
  for (let index: any = 1, matched: any = 0; index < live.length; index++) {
    while (matched && live[index] !== live[matched]) matched = prefix[matched - 1];
    if (live[index] === live[matched]) matched++;
    prefix[index] = matched;
  }
  let overlap: any = 0;
  for (const character of snapshot.slice(-live.length).split("")) {
    while (overlap && (overlap === live.length || character !== live[overlap])) overlap = prefix[overlap - 1];
    if (character === live[overlap]) overlap++;
  }
  // 此处仅处理读取开始后收到的未知开头增量；即使零重叠，也要保留历史前缀。
  return snapshot + live.slice(overlap);
}
export function normalizeDisplayedUserMessage(item?: any): any {
  if (!item || item.type !== "steeringUserMessage" || (item.status !== "accepted" && typeof item.serverUserMessageId !== "string")) return item;
  const id: any = typeof item.serverUserMessageId === "string" && item.serverUserMessageId ? item.serverUserMessageId : item.id;
  if (typeof id !== "string" || !id) return item;
  const content: any = Array.isArray(item.input) ? item.input : Array.isArray(item.content) ? item.content : [];
  return {
    ...item,
    type: "userMessage",
    id,
    ...(typeof (item.clientUserMessageId ?? item.clientId) === "string" ? { clientId: item.clientUserMessageId ?? item.clientId } : {}),
    content,
  };
}
const reconnectMessagePattern = /^Reconnecting(?:\.{3}|…)?\s+\d+\s*\/\s*\d+$/iu;
function reconnectTurnId(item?: any): any {
  return item?.type === "error" &&
    typeof item.message === "string" &&
    typeof item.turnId === "string" &&
    item.turnId &&
    reconnectMessagePattern.test(item.message.trim())
    ? item.turnId
    : null;
}
export function normalizeDisplayedTurnItems(items?: any): any {
  const byId = new Map<any, any>(),
    reconnectIds = new Map<any, any>();
  for (const source of items) {
    let item: any = normalizeDisplayedUserMessage(source);
    const reconnectId: any = reconnectTurnId(item);
    if (reconnectId) {
      // 用户要求重连次数在同一条状态里更新；兼容旧缓存中按每次文案生成的多个哈希条目。
      const stableId = `native-retry-${reconnectId}`,
        previousId: any = reconnectIds.get(reconnectId);
      if (previousId && previousId !== stableId) byId.delete(previousId);
      reconnectIds.set(reconnectId, stableId);
      if (item.id !== stableId) item = { ...item, id: stableId };
    }
    // 原生正文和 steered 确认共用消息 ID；分页、实时轮次与重进缓存必须一致保留一份正文。
    if (byId.get(item.id)?.type === "userMessage" && item.type === "steered") continue;
    byId.set(item.id, item);
  }
  return [...byId.values()];
}
export function completedItem(item?: any): any {
  // 用户要求 AGY 正文子代理卡片展示并同步子代理真实生命周期：
  // 即使父轮次已结束或旧快照带启动时间，只要 displayStatus 仍为活跃态就不能按定稿项处理，
  // 防止 turn/completed 与历史合并把进行中卡片误判定稿并遮蔽服务端已核对的终态。
  if (item?.type === "collabAgentToolCall" && item.source === "antigravity") {
    const status: any = typeof item.displayStatus === "string" && item.displayStatus ? item.displayStatus : item.status;
    return ["completed", "failed", "interrupted", "closed"].includes(status);
  }
  // 普通消息的 completed 可能仅为原生展示推导，不能证明这份正文已经定稿。
  return (
    item?.remoteItemCompleted === true ||
    Number.isFinite(item?.completedAtMs) ||
    (item?.type === "contextCompaction" && item.completed === true) ||
    ["completed", "failed", "interrupted"].includes(item?.status)
  );
}
export function clearPendingSteeringFlag(entry?: any): any {
  if (entry?.pendingSteering !== true) return entry;
  const settled: any = { ...entry };
  delete settled.pendingSteering;
  return settled;
}

export type OffsetTextDeltaOutcome = { readonly kind: "append"; readonly text: string } | { readonly kind: "noop" } | { readonly kind: "gap" };

// T16：流式文本增量按后端给出的 UTF-16 码元偏移 textOffset 与本地已有正文对齐，
// 精确消除刷新/切回时的重复拼接与缺字跳号；未带 textOffset 的旧后端/录制沿用直接追加。
export function applyOffsetTextDelta(curText: string, delta: string, textOffset: unknown): OffsetTextDeltaOutcome {
  if (typeof textOffset !== "number" || !Number.isSafeInteger(textOffset) || textOffset < 0) {
    return { kind: "append", text: `${curText}${delta}` };
  }
  const curLen = curText.length;
  if (textOffset === curLen) {
    return { kind: "append", text: `${curText}${delta}` };
  }
  if (textOffset < curLen) {
    if (textOffset + delta.length <= curLen) {
      return { kind: "noop" };
    }
    const overlapLen = curLen - textOffset;
    if (curText.slice(textOffset) !== delta.slice(0, overlapLen)) {
      return { kind: "gap" };
    }
    return { kind: "append", text: `${curText}${delta.slice(overlapLen)}` };
  }
  return { kind: "gap" };
}
