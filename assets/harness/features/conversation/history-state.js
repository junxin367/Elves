// 历史与正文视图的共享状态：历史读取进度、游标与失败标记，正文滚动、跟随、已渲染条目与分页加载按钮。

import { $, button, element } from "../../ui/dom.js";
import { icon } from "../../ui/icons.js";
import { getMainConversationPane } from "../../core/pane-registry.js";
import { selectedId, selectionVersion, session, turns } from "../../core/state.js";
import { isActiveThread, privateInputScope } from "../session/capabilities.js";

function syncMainPaneField(key, value) {
  const mainPane = typeof getMainConversationPane === "function" ? getMainConversationPane() : null;
  if (mainPane?.state && mainPane.state[key] !== value) mainPane.state[key] = value;
}

export let historyLoadFrame = null, historyScrollTop = 0, historyLoadVisibleItems = false;
export function setHistoryLoadFrame(value) { return historyLoadFrame = value; }
export function setHistoryLoadVisibleItems(value) { return historyLoadVisibleItems = value; }
export function setHistoryScrollTop(value) {
  historyScrollTop = value;
  syncMainPaneField("historyScrollTop", value);
  return historyScrollTop;
}
export let recentHistoryPage = null;
export function setRecentHistoryPage(value) { return recentHistoryPage = value; }
export let messageFrame = null;
export function setMessageFrame(value) { return messageFrame = value; }
export let followMessages = true;
export function setFollowMessages(value) {
  followMessages = value;
  syncMainPaneField("followMessages", value);
  return followMessages;
}
export const renderedItems = new Map(), renderedTurns = new Map();
// 场景 04b：已有会话中因鉴权失效、未登录或 CLI 启动/退出失败导致发送直接被拒时，
// 在当前会话末尾内联显示与终态错误一致的无边框错误提示（按授权作用域隔离，切会话/删会话/登出/新轮开始时清除）。
const threadInlineErrors = new Map();
function threadInlineErrorKey(threadId) {
  const scope = typeof privateInputScope === "function" ? privateInputScope(session) || "" : "";
  return `${scope}:${threadId}`;
}
export function threadInlineError(threadId) {
  return typeof threadId === "string" && threadId ? threadInlineErrors.get(threadInlineErrorKey(threadId)) || null : null;
}
export function setThreadInlineError(threadId, error) {
  if (typeof threadId !== "string" || !threadId) return;
  const key = threadInlineErrorKey(threadId);
  if (!error) threadInlineErrors.delete(key);
  else threadInlineErrors.set(key, error);
}
export function clearThreadInlineError(threadId) {
  if (typeof threadId === "string" && threadId) threadInlineErrors.delete(threadInlineErrorKey(threadId));
}
export function clearAllThreadInlineErrors() {
  threadInlineErrors.clear();
}
// Claude 的会话清单独立于已加载的正文页；null 表示旧服务未提供，[] 表示明确没有任务。
export let sessionPlan = null;
export function setSessionPlan(value) {
  sessionPlan = value;
  syncMainPaneField("sessionPlan", value);
  return sessionPlan;
}
const turnPlanExpansion = new Map();
const turnPlanNodes = new Map();
export function updateScrollControl() {
  const messages = $("#messages"), control = $("#scroll-to-bottom");
  if (!messages || !control) return;
  const away = messages.scrollHeight - messages.scrollTop - messages.clientHeight >= 100;
  control.hidden = !selectedId || !away;
  const running = isActiveThread();
  const state = running ? "working" : "latest";
  if (control.dataset.state !== state) {
    control.dataset.state = state;
    if (running) {
      const dots = element("span", "scroll-working-dots");
      dots.setAttribute("aria-hidden", "true");
      dots.append(element("span"), element("span"), element("span"));
      control.replaceChildren(dots);
    } else control.replaceChildren(icon("arrowUp"));
  }
  control.setAttribute("aria-label", running ? "会话正在执行，跳转到最新消息" : "跳转到最新消息");
  control.title = running ? "会话正在执行，回到最新消息" : "回到最新消息";
}
export function syncHistoryButtons() {
  const loading = historyLoading && historyLoadingVersion === selectionVersion;
  for (const node of document.querySelectorAll("#messages .history-load")) {
    node.disabled = loading;
    const requested = historyLoadingTurnId ? node.dataset.turnId === historyLoadingTurnId
      : historyLoadingOlder ? node.dataset.historyPage === "older" && !node.dataset.turnId : !node.dataset.historyPage;
    node.textContent = loading && requested
      ? "加载中…" : node.dataset.label;
  }
}
export function historyLoadButton(label, action, turnId = "") {
  const node = button(label, label, action, "load-more history-load");
  // 带可见文字的历史加载按钮不重复弹出原生 title 提示，仅保留 aria-label。
  node.removeAttribute("title");
  node.dataset.label = label; node.dataset.turnId = turnId;
  return node;
}
export function visibleMessageAnchor(root) {
  const box = root.getBoundingClientRect();
  const candidates = [...root.querySelectorAll("[data-key]"), ...root.querySelectorAll("[data-activity-key]"), ...root.querySelectorAll(".turn")];
  for (const node of candidates) {
    const rect = node.getBoundingClientRect();
    if (rect.height && rect.bottom > box.top && rect.top < box.bottom)
      return { node, key: node.dataset.key, offset: rect.top - box.top };
  }
  return null;
}
// 用户要求 Claude 和 Codex 都保留 TODO 统计标题；仅统计原生计划快照，随计划更新，不从正文推测任务。
export function renderTurnPlanTitle(plan) {
  const count = status => plan.filter(step => step.status === status).length;
  return element("div", "turn-plan-title",
    `${plan.length} 个任务（${count("completed")} 个已完成，${count("inProgress")} 个进行中，${count("pending")} 个待办）`);
}
// 用户要求恢复原有的轮次尾部布局；折叠只改变当前轮次任务明细的可见性，不改变任务快照归属。
export function renderTurnPlan(plan, turnId, expansionId = turnId, { threadId = selectedId, nodesMap = turnPlanNodes } = {}) {
  if (!Array.isArray(plan) || !plan.length) return null;
  const key = `${threadId || ""}:${expansionId || turnId || ""}`;
  const existing = nodesMap.get(key);
  const planSignature = JSON.stringify(plan.map(step => [step.status || "", step.step || ""]));
  const block = existing?.block || element("details", "turn-plan-block");
  // 用户要求所有实例的任务列表默认保持收起状态；仅在用户主动展开并记录为 true 时保持展开。
  const nextOpen = turnPlanExpansion.get(key) === true;
  if (block.open !== nextOpen) block.open = nextOpen;
  // 流式输出期间高频重渲染正文时，任务列表内容未变则跳过重建标题图标与明细节点，避免悬停/滚动闪烁。
  if (existing && existing.planSignature === planSignature) return block;
  const title = existing?.title || element("summary", "turn-plan-title");
  title.textContent = renderTurnPlanTitle(plan).textContent;
  // 用户要求减少会话正文不必要的默认 hover 提示，任务清单折叠行仅保留 aria-label 语义。
  title.setAttribute?.("aria-label", `${title.textContent}，展开或收起任务清单`);
  const chevron = icon("chevron");
  chevron.classList.add("turn-plan-chevron");
  title.append(chevron);
  const list = existing?.list || element("ul", "turn-plan");
  const view = existing || { block, title, list, scrollTop: 0, followLatest: true, restorePending: false, planSignature: "" };
  view.planSignature = planSignature;
  if (!existing) {
    block.append(title, list);
    // 用户要求默认看到底部待办；切换会话会让离线节点的 scrollTop 归零，因此独立保存位置，
    // 等节点重新挂载且取得实际尺寸后再恢复。用户上滚查看旧任务时保留其位置，不强制跟随更新。
    view.rememberScroll = () => {
      if (view.restorePending || !block.open || !list.isConnected || !(list.clientHeight > 0)) return;
      view.scrollTop = list.scrollTop;
      // scrollTop 可含小数，scrollHeight/clientHeight 为整数；1px 仅用于吸收尺寸舍入误差。
      view.followLatest = list.scrollHeight - list.clientHeight - list.scrollTop <= 1;
    };
    view.restoreScroll = () => {
      if (view.restorePending || !block.open) return;
      view.restorePending = true;
      const restore = () => {
        view.restorePending = false;
        if (!block.open || !list.isConnected || !(list.clientHeight > 0)) return;
        list.scrollTop = view.followLatest ? list.scrollHeight : view.scrollTop;
        view.scrollTop = list.scrollTop;
      };
      if (typeof requestAnimationFrame === "function") requestAnimationFrame(restore);
      else if (typeof queueMicrotask === "function") queueMicrotask(restore);
      else restore();
    };
    list.addEventListener("scroll", view.rememberScroll, { passive: true });
    block.addEventListener("toggle", () => {
      turnPlanExpansion.set(key, block.open);
      if (block.open) {
        // 明确展开时重新定位最新任务；仅切回会话仍沿用此前的跟随状态或手动阅读位置。
        view.followLatest = true;
        view.restoreScroll();
      }
    });
    // 首次布局或从隐藏区域恢复可能晚于首帧；真实尺寸出现时补做定位，不在零高度时记下顶部。
    if (typeof ResizeObserver === "function") {
      view.resizeObserver = new ResizeObserver(() => view.restoreScroll());
      view.resizeObserver.observe(list);
    }
    nodesMap.set(key, view);
  }
  view.rememberScroll();
  // 更新只替换任务条目；原来贴底时继续贴底，手动上滚时保留清单自身的阅读位置。
  list.replaceChildren(...plan.map(step => element("li", step.status,
    `${step.status === "completed" ? "✓" : step.status === "inProgress" ? "◌" : "○"} ${step.step}`)));
  view.restoreScroll();
  return block;
}
export function legacySentDisplayTurn(turn) {
  // 旧版本曾把补插出的已接替提问写成只有 id/status/items 的完成轮次，用户升级后旧缓存仍会把旧消息插到执行中轮次前后。
  // 真实轮次带有原生或分页字段；仍未见原生正文的成功投影带 remotePendingInput，均不在此剔除范围内。
  return turn?.status === "completed" && Object.keys(turn).every(key => ["id", "status", "items"].includes(key))
    && Array.isArray(turn.items) && turn.items.length > 0
    && turn.items.every(item => item?.type === "userMessage" && item.remoteConfirmedInput === true && !item.remotePendingInput);
}

export let historyCursor = null, historyLoading = false;
export function setHistoryCursor(value) {
  historyCursor = value;
  syncMainPaneField("historyCursor", value);
  return historyCursor;
}
export function setHistoryLoading(value) { return historyLoading = value; }
export let historyLoadingVersion = -1;
export function setHistoryLoadingVersion(value) { return historyLoadingVersion = value; }
export let historyInitialized = false;
export function setHistoryInitialized(value) { return historyInitialized = value; }
export let historyError = "", historyController = null, historyLoadingTurnId = null;
export function setHistoryError(value) { return historyError = value; }
export function setHistoryController(value) { return historyController = value; }
export function setHistoryLoadingTurnId(value) { return historyLoadingTurnId = value; }
export let latestHistoryReadFailed = false;
export function setLatestHistoryReadFailed(value) { return latestHistoryReadFailed = value; }
export let historyLoadingOlder = false;
export function setHistoryLoadingOlder(value) { return historyLoadingOlder = value; }
export let historyAutoFailed = false;
export function setHistoryAutoFailed(value) { return historyAutoFailed = value; }
export let transcriptChecking = false;
export function setTranscriptChecking(value) { return transcriptChecking = value; }
export let messageVersion = 0;
export function setMessageVersion(value) {
  messageVersion = value;
  syncMainPaneField("messageVersion", value);
  return messageVersion;
}
let claudeHistoryOrder = null;
export let threadRequest = null, historyRequest = null;
export function setThreadRequest(value) { return threadRequest = value; }
export function setHistoryRequest(value) { return historyRequest = value; }
export const itemVersions = new Map(), turnVersions = new Map();
export const turnFieldVersions = new Map();
export const partialItems = new Set();
// 统一维护后端返回的权威全量轮次顺序（Claude 与 Antigravity 共用，沿用 claudeHistoryOrder 内部名称兼容既有测试沙箱）：
// 1. 保持已加载轮次严格按权威顺序排列，未进入权威列表的本地新发起实时轮次继续保留在末尾；
// 2. pruneNonContiguous=true 时按“连续已加载后缀”不变量裁掉空洞之前的孤立历史轮次，自动阻断并自愈未加载旧轮次掉底，不依赖字段启发式猜测。
export function orderClaudeHistoryTurns(ids, readVersion = messageVersion, { pruneNonContiguous = false, state = null } = {}) {
  const targetTurns = state ? state.turns : turns;
  let order;
  if (state) {
    if (Array.isArray(ids) && (!state.claudeOrder || readVersion >= (state.claudeOrderVersion || 0))) {
      state.claudeOrder = [...ids];
      state.claudeOrderVersion = readVersion;
    } else if (!Array.isArray(state.claudeOrder)) return ids;
    order = state.claudeOrder;
  } else {
    const sameSelection = claudeHistoryOrder?.threadId === selectedId
      && claudeHistoryOrder.selectionVersion === selectionVersion;
    // 用户要求长历史与实时消息保持原生顺序；较早 HTTP 回包不能撤回新通知给出的顺序。
    if (Array.isArray(ids) && (!sameSelection || readVersion >= claudeHistoryOrder.version)) {
      claudeHistoryOrder = { threadId: selectedId, selectionVersion, version: readVersion, ids: [...ids] };
      const mainPane = typeof getMainConversationPane === "function" ? getMainConversationPane() : null;
      if (mainPane?.state) {
        mainPane.state.claudeOrder = [...ids];
        mainPane.state.claudeOrderVersion = readVersion;
      }
    } else if (!sameSelection) return ids;
    order = claudeHistoryOrder.ids;
  }
  const known = new Set(order);
  let keepFrom = 0;
  if (pruneNonContiguous && order.length) {
    let first = order.length;
    while (first > 0 && targetTurns.has(order[first - 1])) --first;
    // 只有命中最新末轮形成有效连续后缀时才按连续后缀裁剪，避免尚无末尾交集时误删。
    if (first < order.length) keepFrom = first;
  }
  const entries = order.slice(keepFrom).filter(id => targetTurns.has(id)).map(id => [id, targetTurns.get(id)]);
  // 原生列表尚未包含的实时输入或本地预览继续保留，不能把补历史等同删除。
  entries.push(...[...targetTurns].filter(([id]) => !known.has(id)));
  targetTurns.clear();
  for (const [id, turn] of entries) targetTurns.set(id, turn);
  return order;
}
export function isKnownUnloadedHistoryTurn(turnId) {
  if (!turnId || turns.has(turnId)) return false;
  if (claudeHistoryOrder?.threadId !== selectedId
      || claudeHistoryOrder.selectionVersion !== selectionVersion
      || !Array.isArray(claudeHistoryOrder.ids)) {
    return false;
  }
  return claudeHistoryOrder.ids.includes(turnId);
}
export function currentClaudeHistoryOrder() {
  return claudeHistoryOrder?.threadId === selectedId
    && claudeHistoryOrder.selectionVersion === selectionVersion
    && Array.isArray(claudeHistoryOrder.ids)
    ? [...claudeHistoryOrder.ids] : null;
}
export function restoreClaudeHistoryOrder(ids, version = messageVersion) {
  if (!Array.isArray(ids) || !selectedId) return;
  claudeHistoryOrder = { threadId: selectedId, selectionVersion, version, ids: [...ids] };
  const mainPane = typeof getMainConversationPane === "function" ? getMainConversationPane() : null;
  if (mainPane?.state) {
    mainPane.state.claudeOrder = [...ids];
    mainPane.state.claudeOrderVersion = version;
  }
}
export function claudeHistoryCursor(ids, state = null) {
  if (!Array.isArray(ids)) return undefined;
  if (!ids.length) return null;
  const targetTurns = state ? (state.turns || state) : turns;
  if (!ids.some(id => targetTurns.has(id))) return undefined;
  // 从最新轮次向前寻找连续已加载区间；零散旧缓存不能让中间未读取的轮次被跳过。
  let first = ids.length;
  while (first > 0 && targetTurns.has(ids[first - 1])) --first;
  return first === 0 ? null : String(first);
}
export function mergeLiveText(snapshot, live, partial = false, newer = true) {
  snapshot = String(snapshot || ""); live = String(live || "");
  if (!live || snapshot.startsWith(live) || (partial && snapshot.includes(live))) return snapshot;
  if (!snapshot || live.startsWith(snapshot)) return live;
  if (!newer) return snapshot;
  if (!partial) return live;
  const prefix = new Uint32Array(live.length);
  for (let index = 1, matched = 0; index < live.length; index++) {
    while (matched && live[index] !== live[matched]) matched = prefix[matched - 1];
    if (live[index] === live[matched]) matched++;
    prefix[index] = matched;
  }
  let overlap = 0;
  for (const character of snapshot.slice(-live.length).split("")) {
    while (overlap && (overlap === live.length || character !== live[overlap])) overlap = prefix[overlap - 1];
    if (character === live[overlap]) overlap++;
  }
  // 此处仅处理读取开始后收到的未知开头增量；即使零重叠，也要保留历史前缀。
  return snapshot + live.slice(overlap);
}
export function normalizeDisplayedUserMessage(item) {
  if (!item || item.type !== "steeringUserMessage"
      || item.status !== "accepted" && typeof item.serverUserMessageId !== "string") return item;
  const id = typeof item.serverUserMessageId === "string" && item.serverUserMessageId
    ? item.serverUserMessageId : item.id;
  if (typeof id !== "string" || !id) return item;
  const content = Array.isArray(item.input) ? item.input
    : Array.isArray(item.content) ? item.content : [];
  return {
    ...item,
    type: "userMessage",
    id,
    ...(typeof (item.clientUserMessageId ?? item.clientId) === "string"
      ? { clientId: item.clientUserMessageId ?? item.clientId } : {}),
    content
  };
}
const reconnectMessagePattern = /^Reconnecting(?:\.{3}|…)?\s+\d+\s*\/\s*\d+$/iu;
function reconnectTurnId(item) {
  return item?.type === "error" && typeof item.message === "string"
    && typeof item.turnId === "string" && item.turnId
    && reconnectMessagePattern.test(item.message.trim()) ? item.turnId : null;
}
export function normalizeDisplayedTurnItems(items) {
  const byId = new Map(), reconnectIds = new Map();
  for (const source of items) {
    let item = normalizeDisplayedUserMessage(source);
    const reconnectId = reconnectTurnId(item);
    if (reconnectId) {
      // 用户要求重连次数在同一条状态里更新；兼容旧缓存中按每次文案生成的多个哈希条目。
      const stableId = `native-retry-${reconnectId}`, previousId = reconnectIds.get(reconnectId);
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
export function completedItem(item) {
  // 用户要求 AGY 正文子代理卡片展示并同步子代理真实生命周期：
  // 即使父轮次已结束或旧快照带启动时间，只要 displayStatus 仍为活跃态就不能按定稿项处理，
  // 防止 turn/completed 与历史合并把进行中卡片误判定稿并遮蔽服务端已核对的终态。
  if (item?.type === "collabAgentToolCall" && item.source === "antigravity") {
    const status = typeof item.displayStatus === "string" && item.displayStatus ? item.displayStatus : item.status;
    return ["completed", "failed", "interrupted", "closed"].includes(status);
  }
  // 普通消息的 completed 可能仅为原生展示推导，不能证明这份正文已经定稿。
  return item?.remoteItemCompleted === true || Number.isFinite(item?.completedAtMs)
    || item?.type === "contextCompaction" && item.completed === true
    || ["completed", "failed", "interrupted"].includes(item?.status);
}
