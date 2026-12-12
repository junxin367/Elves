// 目标共享状态：目标状态展示与计时，目标编辑草稿与回执状态，目标输入的恢复记录与校验辅助。

import { $ } from "../../ui/dom.js";
import { notice } from "../../ui/notice.js";
import { formatDuration, formatExactTokenCount, formatTokenCount } from "../../format.js";
import { getMainPaneComposer, isWorkspaceVisible, readMainSessionState } from "../../core/pane-registry.js";
import { getConnected, getPageLeaving, session } from "../../core/state.js";
import { SLASH_COMMAND_ALIASES, scoreSlashCandidate } from "../composer/composer-rules.js";
import { backendConnected, isAntigravity } from "../session/capabilities.js";

const antigravityGoalControlHint = "Antigravity 仅支持 /goal <目标内容> 启动原生目标，不支持查看、编辑、暂停、恢复或清除子命令。如需停止当前目标，请先点击停止中断本轮，再发消息告知 Antigravity 停止追求该目标。";
export function antigravityUnsupportedGoalControl(text, { goalMode = false, backend = "" } = {}) {
  // 用户确认方案 A（2026-12-01）：参考 T3 Code，在前端提前拦截发往 agy 的非法 /goal 控制子命令，
  // 保留原草稿并给出清晰提示，防止 agy 将 clear/pause/resume/edit 当作新目标执行。
  // 图片/文件附件不会改写发往 agy acp 的文本块前缀，带附件与 goalMode 嵌套 `/goal ...` 同样须校验，与后端精确 `/goal` 规则一致。
  // 侧边面板与独立提交路径可能与主面板后端不同：传入非空 backend 时优先按 backend === "antigravity" 判定，仅未传时回退主面板 isAntigravity()。
  const targetIsAntigravity = typeof backend === "string" && backend ? backend === "antigravity" : isAntigravity();
  if (!targetIsAntigravity) return "";
  const trimmed = String(text ?? "").trim();
  const prefixed = /^\/goal(?:\s+([\s\S]*))?$/i.exec(trimmed);
  if (goalMode) {
    const arg = prefixed ? (prefixed[1] ?? "").trim() : trimmed;
    if (prefixed && !arg) return antigravityGoalControlHint;
    return /^(?:clear|pause|resume|edit)$/i.test(arg) ? antigravityGoalControlHint : "";
  }
  if (!prefixed) return "";
  const arg = (prefixed[1] ?? "").trim();
  return !arg || /^(?:clear|pause|resume|edit)$/i.test(arg) ? antigravityGoalControlHint : "";
}

let goalEditorBaseViewport = {
  width: window.innerWidth,
  height: window.visualViewport?.height || window.innerHeight
};
const goalStatusLabels = {
  active: "运行中",
  paused: "已暂停",
  blocked: "已阻塞",
  budgetLimited: "预算受限",
  usageLimited: "用量受限",
  complete: "已完成"
};
const goalStatusTitles = {
  active: "进行中的目标",
  paused: "已暂停的目标",
  blocked: "已阻塞的目标",
  budgetLimited: "预算受限的目标",
  usageLimited: "用量受限的目标",
  complete: "已完成的目标"
};
export function goalStatusView(status) {
  const tone = ["active", "paused", "blocked", "budgetLimited", "usageLimited", "complete"].includes(status) ? status : "unknown";
  return { label: goalStatusLabels[status] || status || "状态未知", title: goalStatusTitles[status] || "目标", tone };
}
function formatGoalTokens(value) {
  return formatTokenCount(value, { fallback: null });
}
export function formatGoalDuration(seconds) {
  return formatDuration(seconds);
}
function goalTimestampMs(value) {
  if (!Number.isFinite(value) || value <= 0) return null;
  // 兼容标准 Unix 秒（Codex/Claude/新版 AGY）与旧版毫秒时间戳，防止毫秒被重复乘 1000 锁死在 0s。
  return value >= 1e11 ? value : value * 1000;
}
let goalLiveTimer = null;
// 架构统一（2026-12-09）：主窗格与侧边窗格共享单一 1s 目标计时调度器，按 root 注册绑定，
// 避免每个侧边面板重复创建 setInterval 与 document visibilitychange 监听，并统一按 backendConnected 判定在线态。
const goalLiveTimerBindings = new Map();
// 用户要求（2026-12-09）：AGY 目标条与 Codex 一致具备顶部动态计时效果；
// AGY 优先按 Elves 记录的精确毫秒起点 startedAtMs 计算（与最终完成事件耗时同源且不跳秒），
// 缺失时安全回退至 updatedAt/createdAt + timeUsedSeconds（缺失 timeUsedSeconds 按 0 起点兜底）。
export function goalDurationSeconds(goal, now = Date.now()) {
  if (!goal || typeof goal !== "object") return null;
  if (goal.source === "antigravity") {
    const baseSeconds = Number.isFinite(goal.timeUsedSeconds) && goal.timeUsedSeconds >= 0 ? goal.timeUsedSeconds : 0;
    const anchorMs = goalTimestampMs(goal.startedAtMs)
      ?? goalTimestampMs(goal.updatedAt)
      ?? goalTimestampMs(goal.createdAt);
    if (goal.status !== "active" || anchorMs == null) {
      return Number.isFinite(goal.timeUsedSeconds) && goal.timeUsedSeconds >= 0 ? goal.timeUsedSeconds : null;
    }
    const milliseconds = baseSeconds * 1000 + now - anchorMs;
    return Number.isFinite(milliseconds) ? Math.max(milliseconds, 0) / 1000 : baseSeconds;
  }
  const seconds = goal?.timeUsedSeconds;
  if (!Number.isFinite(seconds) || seconds < 0) return null;
  // Claude 仅展示原生评估上报耗时，不自行补造秒表。
  if (goal.source === "claude") return seconds;
  const updatedMs = goalTimestampMs(goal.updatedAt);
  if (goal.status !== "active" || updatedMs == null) return seconds;
  const milliseconds = seconds * 1000 + now - updatedMs;
  return Number.isFinite(milliseconds) ? Math.max(milliseconds, 0) / 1000 : seconds;
}
export function goalSupportsLiveTimer(goal) {
  if (!goal || goal.source === "claude" || goal.status !== "active") return false;
  if (goal.source === "antigravity") {
    return (goalTimestampMs(goal.startedAtMs) ?? goalTimestampMs(goal.updatedAt) ?? goalTimestampMs(goal.createdAt)) != null;
  }
  return Number.isFinite(goal.timeUsedSeconds) && goal.timeUsedSeconds >= 0
    && goalTimestampMs(goal.updatedAt) != null;
}
export function stopGoalLiveTimer(root = null) {
  if (root) {
    stopGoalLiveTimerFor(root);
    return;
  }
  clearGoalLiveInterval();
}
// 架构约束（2026-12-09）：单面板停表/注销必须调用 stopGoalLiveTimerFor(root)，
// 即使主面板尚未挂载（root 为 null）也只做安全空操作，绝不误停其他正在运行的侧边窗格共享定时器。
export function stopGoalLiveTimerFor(root) {
  if (!root) return;
  goalLiveTimerBindings.delete(root);
  syncGoalLiveTimer();
}
function goalTimerOnline(target = null) {
  return typeof backendConnected === "function" ? backendConnected(target) : getConnected();
}
function clearGoalLiveInterval() {
  clearInterval(goalLiveTimer);
  goalLiveTimer = null;
}
export function registerGoalLiveTimer(root, binding, { sync = true } = {}) {
  if (!root || !binding) return;
  goalLiveTimerBindings.set(root, binding);
  if (sync) syncGoalLiveTimer();
}
export function unregisterGoalLiveTimer(root) {
  stopGoalLiveTimerFor(root);
}
export function syncGoalLiveTimer() {
  if (!session || getPageLeaving() || document.hidden
      || (typeof isWorkspaceVisible === "function" && !isWorkspaceVisible())) {
    clearGoalLiveInterval();
    return;
  }
  let anyActive = false;
  for (const [root, binding] of [...goalLiveTimerBindings.entries()]) {
    if (!root || root.isConnected === false || binding.isDisposed?.()) {
      goalLiveTimerBindings.delete(root);
      continue;
    }
    const goal = binding.getGoal?.();
    const online = typeof binding.isOnline === "function"
      ? binding.isOnline()
      : goalTimerOnline(binding.getBackend?.() || (goal?.source ? { backend: goal.source } : null));
    if (!online || root.hidden || binding.isActive?.() === false || !goalSupportsLiveTimer(goal)) {
      continue;
    }
    (binding.onTick || updateGoalDurationView)(root, goal);
    anyActive = true;
  }
  if (!anyActive) {
    clearGoalLiveInterval();
    return;
  }
  if (goalLiveTimer == null) goalLiveTimer = setInterval(syncGoalLiveTimer, 1000);
}
const goalEditStorageKey = "elves-goal-edit-pending";
export const editableGoalStatuses = ["active", "paused", "blocked", "budgetLimited", "usageLimited"];
export function validGoalEditPayload(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const operation = value.operation ?? "edit";
  const bytes = text => typeof text === "string" ? new TextEncoder().encode(text.trim()).byteLength : 0;
  return typeof value.threadId === "string" && /^[a-zA-Z0-9_-]{1,120}$/.test(value.threadId)
    && bytes(value.objective) > 0 && bytes(value.objective) <= 16 * 1024
    && Number.isSafeInteger(value.expectedCreatedAt) && value.expectedCreatedAt >= 0
    && bytes(value.expectedObjective) > 0 && bytes(value.expectedObjective) <= 16 * 1024
    && editableGoalStatuses.includes(value.expectedStatus)
    && ["edit", "pause", "resume", "delete"].includes(operation)
    && (operation === "edit" || value.objective.trim() === value.expectedObjective.trim())
    && (operation !== "pause" || value.expectedStatus === "active")
    && (operation !== "resume" || ["paused", "blocked"].includes(value.expectedStatus));
}
function normalizeStoredGoalEditRecord(value) {
  return value && typeof value.id === "string" && /^[a-zA-Z0-9-]{1,100}$/.test(value.id)
    && typeof value.deviceId === "string" && validGoalEditPayload(value.payload)
    && ["submitting", "pending", "unknown"].includes(value.state)
    ? { ...value, state: value.state === "submitting" ? "unknown" : value.state } : null;
}
// 用户拍板（方案 B，2026-12-08）：目标编辑待确认回执、编辑草稿、查回执请求与轮询定时器全部按 threadId 独立 Map 隔离，
// 彻底消除全局单槽互斥导致的跨会话目标按钮锁定或编辑弹窗冲突；同时兼容读取旧版单对象 sessionStorage 格式。
export const goalEditPendings = (() => {
  const map = new Map();
  try {
    const raw = JSON.parse(sessionStorage.getItem(goalEditStorageKey) || "null");
    const list = Array.isArray(raw) ? raw : raw ? [raw] : [];
    for (const item of list) {
      const normalized = normalizeStoredGoalEditRecord(item);
      if (normalized) map.set(normalized.payload.threadId, normalized);
    }
  } catch {}
  return map;
})();
export const goalEditDrafts = new Map();
export const goalEditReceiptRequests = new Map();
export const goalEditPollTimers = new Map();
export let goalEditPending = goalEditPendings.values().next().value || null;
export let goalEditReceiptRequest = null, goalEditPollTimer = null, goalEditDraft = null;
function syncGoalEditCompatMirrors() {
  const activeId = typeof readMainSessionState === "function" ? readMainSessionState().selectedId : null;
  goalEditPending = (activeId && goalEditPendings.get(activeId)) || goalEditPendings.values().next().value || null;
  goalEditDraft = (activeId && goalEditDrafts.get(activeId)) || goalEditDrafts.values().next().value || null;
  goalEditReceiptRequest = (activeId && goalEditReceiptRequests.get(activeId)) || goalEditReceiptRequests.values().next().value || null;
  goalEditPollTimer = (activeId && goalEditPollTimers.get(activeId)) || goalEditPollTimers.values().next().value || null;
}
export function goalEditPendingFor(threadId) {
  if (!threadId) return null;
  return goalEditPendings.get(threadId)
    || (goalEditPending?.payload?.threadId === threadId ? goalEditPending : null);
}
export function goalEditDraftFor(threadId) {
  if (!threadId) return null;
  return goalEditDrafts.get(threadId)
    || (goalEditDraft?.threadId === threadId ? goalEditDraft : null);
}
export function goalEditReceiptRequestFor(threadId) {
  if (!threadId) return null;
  return goalEditReceiptRequests.get(threadId) || null;
}
export function clearAllGoalEditState() {
  for (const timer of goalEditPollTimers.values()) clearTimeout(timer);
  goalEditPollTimers.clear();
  goalEditReceiptRequests.clear();
  goalEditPendings.clear();
  goalEditDrafts.clear();
  goalEditPending = null;
  goalEditDraft = null;
  goalEditReceiptRequest = null;
  goalEditPollTimer = null;
}
export function assignGoalEditPending(value) {
  if (!value) {
    clearAllGoalEditState();
    return null;
  }
  const threadId = value?.payload?.threadId;
  if (threadId) goalEditPendings.set(threadId, value);
  syncGoalEditCompatMirrors();
  return value;
}
export function setGoalEditDraftFor(threadId, value) {
  const targetId = threadId || value?.threadId || null;
  if (targetId) {
    if (value) goalEditDrafts.set(targetId, value);
    else goalEditDrafts.delete(targetId);
  }
  syncGoalEditCompatMirrors();
  return value || null;
}
export function setGoalEditDraft(value, threadId = null) {
  const targetId = threadId || value?.threadId
    || (typeof readMainSessionState === "function" ? readMainSessionState().selectedId : null);
  return setGoalEditDraftFor(targetId, value);
}
export function setGoalEditReceiptRequestFor(threadId, value) {
  if (threadId) {
    if (value) goalEditReceiptRequests.set(threadId, value);
    else goalEditReceiptRequests.delete(threadId);
  }
  syncGoalEditCompatMirrors();
  return value || null;
}
export function setGoalEditReceiptRequest(value, threadId = null) {
  const targetId = threadId || (typeof readMainSessionState === "function" ? readMainSessionState().selectedId : null);
  return setGoalEditReceiptRequestFor(targetId, value);
}
export function setGoalEditPollTimerFor(threadId, value) {
  if (threadId) {
    if (goalEditPollTimers.has(threadId)) clearTimeout(goalEditPollTimers.get(threadId));
    if (value != null) goalEditPollTimers.set(threadId, value);
    else goalEditPollTimers.delete(threadId);
  }
  syncGoalEditCompatMirrors();
  return value ?? null;
}
export function setGoalEditPollTimer(value, threadId = null) {
  const targetId = threadId || (typeof readMainSessionState === "function" ? readMainSessionState().selectedId : null);
  return setGoalEditPollTimerFor(targetId, value);
}
export function setGoalEditPendingFor(threadId, value, required = false) {
  const targetId = threadId || value?.payload?.threadId || null;
  if (!targetId) return null;
  if (value && !Number.isFinite(value.time)) value.time = Date.now();
  const nextEntries = new Map(goalEditPendings);
  if (value) nextEntries.set(targetId, value);
  else nextEntries.delete(targetId);
  try {
    if (nextEntries.size) sessionStorage.setItem(goalEditStorageKey, JSON.stringify([...nextEntries.values()]));
    else sessionStorage.removeItem(goalEditStorageKey);
  } catch {
    if (required) throw new Error("无法保存目标操作回执，操作未提交。请允许此网页使用浏览器会话存储。");
    notice("无法保存目标操作回执；请在本机核对目标状态。", true);
  }
  if (goalEditPollTimers.has(targetId)) {
    clearTimeout(goalEditPollTimers.get(targetId));
    goalEditPollTimers.delete(targetId);
  }
  const prevRecord = goalEditPendings.get(targetId);
  // 清空或切换为不同 record.id 时同步清除该线程已作废的在途查回执 Promise，防止解锁后新提交的轮询被旧请求劫持；
  // 同一 record.id 的状态推进（如 submitting -> pending -> unknown）保留在途查询。
  if (!value || prevRecord?.id !== value.id) {
    goalEditReceiptRequests.delete(targetId);
  }
  if (value) goalEditPendings.set(targetId, value);
  else goalEditPendings.delete(targetId);
  syncGoalEditCompatMirrors();
  return value || null;
}
export function setGoalEditPending(value, required = false, threadId = null) {
  const targetId = threadId || value?.payload?.threadId
    || (typeof readMainSessionState === "function" ? readMainSessionState().selectedId : null);
  return setGoalEditPendingFor(targetId, value, required);
}
export function goalEditBaseline(goal) {
  const objective = typeof goal?.objective === "string" ? goal.objective.trim() : "";
  const status = typeof goal?.status === "string" ? goal.status : "";
  const createdAt = Number.isFinite(goal?.createdAt) && goal.createdAt >= 0 ? Math.floor(goal.createdAt) : null;
  return objective && editableGoalStatuses.includes(status) && createdAt != null
    ? { objective, status, createdAt } : null;
}
export function sameGoalEditBaseline(goal, baseline) {
  const current = goalEditBaseline(goal);
  return !!current && !!baseline && current.objective === baseline.objective
    && current.status === baseline.status && current.createdAt === baseline.createdAt;
}
export function fitGoalEditor() {
  const viewport = window.visualViewport;
  const width = window.innerWidth, height = viewport?.height || window.innerHeight;
  // 同一宽度下保留键盘收起时的高度；转屏后重新建立基准。
  goalEditorBaseViewport = {
    width,
    height: width === goalEditorBaseViewport.width ? Math.max(goalEditorBaseViewport.height, height) : height
  };
  const dialog = $("#goal-edit-dialog");
  if (!dialog?.open) return;
  if (width <= 760) {
    if (dialog.goalEditorViewportWidth === width) return;
    dialog.goalEditorViewportWidth = width;
    // 打开时锁定尺寸，后续键盘引起的 visualViewport resize/scroll 不再改变弹窗。
    dialog.style.setProperty("--goal-edit-viewport-height", `${goalEditorBaseViewport.height}px`);
    return;
  }
  delete dialog.goalEditorViewportWidth;
  dialog.style.setProperty("--goal-edit-viewport-height", `${height}px`);
  dialog.style.setProperty("--goal-edit-viewport-top", `${viewport?.offsetTop || 0}px`);
}
export function updateGoalDurationView(root, goal) {
  const duration = formatGoalDuration(goalDurationSeconds(goal));
  const durationNode = root.querySelector(".goal-duration");
  if (durationNode) {
    if (durationNode.textContent !== (duration || "")) durationNode.textContent = duration || "";
    durationNode.hidden = duration == null;
  }
  const row = root.querySelector(".goal-metric-duration");
  if (row) {
    row.hidden = duration == null;
    const output = row.querySelector("dd");
    if (output && duration != null && output.textContent !== duration) output.textContent = duration;
  }
  return duration;
}
export function updateGoalLiveView(root, goal, { syncTimer = true } = {}) {
  const duration = updateGoalDurationView(root, goal);
  const tokensUsed = formatGoalTokens(goal?.tokensUsed);
  const tokenBudget = formatGoalTokens(goal?.tokenBudget);
  const tokensRemainingRaw = tokenBudget != null && tokensUsed != null
    ? Math.max(0, goal.tokenBudget - goal.tokensUsed) : null;
  const values = {
    "tokens-used": tokensUsed,
    "token-budget": goal?.tokenBudget == null ? ["claude", "antigravity"].includes(goal?.source) ? null : "无上限" : tokenBudget,
    "tokens-remaining": tokensRemainingRaw != null ? formatGoalTokens(tokensRemainingRaw) : null,
    // 方案 A（2026-12-01）：Antigravity 走原生 /goal，不编造宿主轮次计数，仅在 Claude 原生明确报告时显示。
    iterations: goal?.source === "claude" && Number.isSafeInteger(goal.iterations) && goal.iterations >= 0
      ? String(goal.iterations) : null,
    duration
  };
  const exactTitles = {
    "tokens-used": tokensUsed != null ? `${formatExactTokenCount(goal?.tokensUsed)} Token` : "",
    "token-budget": tokenBudget != null ? `${formatExactTokenCount(goal?.tokenBudget)} Token` : "",
    "tokens-remaining": tokensRemainingRaw != null ? `${formatExactTokenCount(tokensRemainingRaw)} Token` : ""
  };
  const metrics = root.querySelector(".goal-metrics");
  if (metrics) {
    let visible = 0;
    for (const [key, value] of Object.entries(values)) {
      const row = root.querySelector(`.goal-metric-${key}`);
      if (!row) continue;
      row.hidden = value == null;
      const output = row.querySelector("dd");
      if (output && value != null) {
        output.textContent = value;
        if (Object.hasOwn(exactTitles, key)) output.title = exactTitles[key];
      }
      if (value != null) visible++;
    }
    metrics.hidden = visible === 0;
  }
  if (syncTimer) syncGoalLiveTimer();
}

export function setSelectedGoal(value) {
  const st = typeof getMainPaneComposer === "function" ? getMainPaneComposer()?.state : null;
  if (st) st.selectedGoal = value;
  return value;
}
export function goalComposerAction(action, payload) {
  return payload?.goalMode === true && ["create", "setGoal"].includes(action);
}
export function goalSubmissionState(value, action) {
  return value && ["create", "setGoal"].includes(value.action) && (!action || value.action === action)
    && ["preparing", "firstTurn", "goalSet", "complete"].includes(value.phase)
    && (value.threadId === null || typeof value.threadId === "string" && /^[a-zA-Z0-9_-]{1,120}$/.test(value.threadId))
    && typeof value.firstTurnAccepted === "boolean"
    && ["not-attempted", "succeeded", "failed", "unknown"].includes(value.goalSet) ? value : null;
}
export function hydrateGoalComposerRecord(record) {
  if (!goalComposerAction(record?.action, record?.payload) || !record.draft) return record;
  return { ...record, draft: { ...record.draft, attachments: (record.draft.attachments || []).map(entry => {
    if (entry.kind !== "inline" || !Object.hasOwn(entry, "goalImageIndex")) return entry;
    const image = Number.isInteger(entry.goalImageIndex) && record.payload.images?.[entry.goalImageIndex];
    if (!image || typeof image.dataUrl !== "string") { record.invalid = true; return entry; }
    const { goalImageIndex, ...metadata } = entry;
    return { ...metadata, dataUrl: image.dataUrl };
  }) }, ...(record.invalid ? { invalid: true } : {}) };
}
export const goalComposerRecoveries = new Map();
export const goalComposerPlaceholder = "描述你的目标，定义可衡量的成果，以获得最佳效果";
export function unfinishedGoal(goal = readMainSessionState().thread?.goal) {
  return !!goal && goal.status !== "complete" && goal.status !== "completed";
}
export function goalCommandMatches(query) {
  return scoreSlashCandidate(query, { names: SLASH_COMMAND_ALIASES.goal }) > 0;
}
export function goalRecordThreadId(record) {
  return goalSubmissionState(record?.goalSubmission, record?.action)?.threadId
    || (typeof record?.result?.threadId === "string" ? record.result.threadId : null)
    || record?.payload?.threadId || null;
}
export function goalReceiptOutcome(receipt, action) {
  const result = receipt?.result || {}, state = goalSubmissionState(result.goalSubmission, action);
  if (receipt?.state === "completed" && result.ok === true
      && state?.phase === "complete" && state.goalSet === "succeeded") return "succeeded";
  if (receipt?.state === "pending") return "pending";
  if (receipt?.state === "unknown" || state?.goalSet === "unknown"
      || result.outcomeUnknown === true && state?.goalSet !== "failed") return "unknown";
  if (receipt?.state === "failed" || receipt?.state === "completed" && result.ok === false) return "failed";
  return "unknown";
}
export function goalComposerReceiptMessage(record, outcome) {
  const state = goalSubmissionState(record.goalSubmission, record.action);
  if (record.action === "create" && state?.firstTurnAccepted) {
    if (outcome === "succeeded") return "会话和目标已创建";
    if (outcome === "failed") return "会话及首条输入已创建，但目标未设置成功。草稿已保存在该会话，只能重试设置目标。";
    return "会话及首条输入已创建，目标设置结果待确认。请查原回执或在本机核对，不会重建会话或重发首条。";
  }
  if (record.action === "create" && (record.confirmedCreated || record.result?.status === "created")) {
    return outcome === "failed"
      ? "会话已创建，首条输入未确认接受，目标尚未设置。草稿已保存在该会话，后续只会设置目标。"
      : "会话已创建，首条输入或目标结果待确认。原回执已保留，不会重建会话或重发首条。";
  }
  if (outcome === "succeeded") return "目标已创建";
  if (outcome === "failed") return record.result?.message || "目标未创建，草稿与目标模式已保留";
  return record.action === "create"
    ? "新建目标的首条输入结果待确认。草稿与原回执已保留，不会自动重建会话或重发。"
    : "目标设置结果待确认。草稿与原回执已保留，不会自动重复设置。";
}
