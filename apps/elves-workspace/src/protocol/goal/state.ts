import { formatDuration, formatExactTokenCount, formatTokenCount, normalizeUnixTimestampMs } from "../../../../../assets/harness/format.js";
import { getMainPaneComposer, isWorkspaceVisible, readMainSessionState } from "../core/pane-registry";
import { getPageLeaving, session } from "../core/state";
import { SLASH_COMMAND_ALIASES, scoreSlashCandidate } from "../composer/composer-rules";
import { backendConnected, isAntigravity } from "../session/capabilities";
import { $, notice } from "../ui/host-hooks";

// 目标共享状态：目标状态展示与计时，目标编辑草稿与回执状态，目标输入的恢复记录与校验辅助。

const antigravityGoalControlHint =
  "Antigravity 仅支持 /goal <目标内容> 启动原生目标，不支持查看、编辑、暂停、恢复或清除子命令。如需停止当前目标，请先点击停止中断本轮，再发消息告知 Antigravity 停止追求该目标。";
export function antigravityUnsupportedGoalControl(text?: any, { goalMode = false, backend = "" }: any = {}): any {
  // 用户确认方案 A（2026-12-01）：参考 T3 Code，在前端提前拦截发往 agy 的非法 /goal 控制子命令，
  // 保留原草稿并给出清晰提示，防止 agy 将 clear/pause/resume/edit 当作新目标执行。
  // 图片/文件附件不会改写发往 agy acp 的文本块前缀，带附件与 goalMode 嵌套 `/goal ...` 同样须校验，与后端精确 `/goal` 规则一致。
  // 侧边面板与独立提交路径可能与主面板后端不同：传入非空 backend 时优先按 backend === "antigravity" 判定，仅未传时回退主面板 isAntigravity()。
  const targetIsAntigravity: any = typeof backend === "string" && backend ? backend === "antigravity" : isAntigravity();
  if (!targetIsAntigravity) return "";
  const trimmed: any = String(text ?? "").trim();
  const prefixed: any = /^\/goal(?:\s+([\s\S]*))?$/i.exec(trimmed);
  if (goalMode) {
    const arg: any = prefixed ? (prefixed[1] ?? "").trim() : trimmed;
    if (prefixed && !arg) return antigravityGoalControlHint;
    return /^(?:clear|pause|resume|edit)$/i.test(arg) ? antigravityGoalControlHint : "";
  }
  if (!prefixed) return "";
  const arg: any = (prefixed[1] ?? "").trim();
  return !arg || /^(?:clear|pause|resume|edit)$/i.test(arg) ? antigravityGoalControlHint : "";
}

let goalEditorBaseViewport: any = {
  width: typeof window !== "undefined" ? window.innerWidth : 0,
  height: typeof window !== "undefined" ? window.visualViewport?.height || window.innerHeight : 0,
};
const goalStatusLabels: any = {
  active: "运行中",
  paused: "已暂停",
  blocked: "已阻塞",
  budgetLimited: "预算受限",
  usageLimited: "用量受限",
  complete: "已完成",
};
const goalStatusTitles: any = {
  active: "进行中的目标",
  paused: "已暂停的目标",
  blocked: "已阻塞的目标",
  budgetLimited: "预算受限的目标",
  usageLimited: "用量受限的目标",
  complete: "已完成的目标",
};
export function goalStatusView(status?: any): any {
  const tone: any = ["active", "paused", "blocked", "budgetLimited", "usageLimited", "complete"].includes(status) ? status : "unknown";
  return { label: goalStatusLabels[status] || status || "状态未知", title: goalStatusTitles[status] || "目标", tone };
}
function formatGoalTokens(value?: any): any {
  return formatTokenCount(value, { fallback: null } as any);
}
export function formatGoalDuration(seconds?: any): any {
  return formatDuration(seconds);
}
let goalLiveTimer: any = null;
// 架构统一（2026-12-09）：主窗格与侧边窗格共享单一 1s 目标计时调度器，按 root 注册绑定，
// 避免每个侧边面板重复创建 setInterval 与 document visibilitychange 监听，并统一按 backendConnected 判定在线态。
const goalLiveTimerBindings = new Map<any, any>();
// 用户要求（2026-12-09）：AGY 目标条与 Codex 一致具备顶部动态计时效果；
// AGY 优先按 Elves 记录的精确毫秒起点 startedAtMs 计算（与最终完成事件耗时同源且不跳秒），
// 缺失时安全回退至 updatedAt/createdAt + timeUsedSeconds（缺失 timeUsedSeconds 按 0 起点兜底）。
export function goalDurationSeconds(goal?: any, now: any = Date.now()): any {
  if (!goal || typeof goal !== "object") return null;
  if (goal.source === "antigravity") {
    const baseSeconds: any = Number.isFinite(goal.timeUsedSeconds) && goal.timeUsedSeconds >= 0 ? goal.timeUsedSeconds : 0;
    const anchorMs: any = normalizeUnixTimestampMs(goal.startedAtMs) ?? normalizeUnixTimestampMs(goal.updatedAt) ?? normalizeUnixTimestampMs(goal.createdAt);
    if (goal.status !== "active" || anchorMs == null) {
      return Number.isFinite(goal.timeUsedSeconds) && goal.timeUsedSeconds >= 0 ? goal.timeUsedSeconds : null;
    }
    const milliseconds = baseSeconds * 1000 + now - anchorMs;
    return Number.isFinite(milliseconds) ? Math.max(milliseconds, 0) / 1000 : baseSeconds;
  }
  const seconds: any = goal?.timeUsedSeconds;
  if (!Number.isFinite(seconds) || seconds < 0) return null;
  // Claude 仅展示原生评估上报耗时，不自行补造秒表。
  if (goal.source === "claude") return seconds;
  const updatedMs: any = normalizeUnixTimestampMs(goal.updatedAt);
  if (goal.status !== "active" || updatedMs == null) return seconds;
  const milliseconds = seconds * 1000 + now - updatedMs;
  return Number.isFinite(milliseconds) ? Math.max(milliseconds, 0) / 1000 : seconds;
}
export function goalSupportsLiveTimer(goal?: any): any {
  if (!goal || goal.source === "claude" || goal.status !== "active") return false;
  if (goal.source === "antigravity") {
    return (normalizeUnixTimestampMs(goal.startedAtMs) ?? normalizeUnixTimestampMs(goal.updatedAt) ?? normalizeUnixTimestampMs(goal.createdAt)) != null;
  }
  return Number.isFinite(goal.timeUsedSeconds) && goal.timeUsedSeconds >= 0 && normalizeUnixTimestampMs(goal.updatedAt) != null;
}
export function stopGoalLiveTimer(root: any = null): any {
  if (root) {
    stopGoalLiveTimerFor(root);
    return;
  }
  clearGoalLiveInterval();
}
// 架构约束（2026-12-09）：单面板停表/注销必须调用 stopGoalLiveTimerFor(root)，
// 即使主面板尚未挂载（root 为 null）也只做安全空操作，绝不误停其他正在运行的侧边窗格共享定时器。
export function stopGoalLiveTimerFor(root?: any): any {
  if (!root) return;
  goalLiveTimerBindings.delete(root);
  syncGoalLiveTimer();
}
function goalTimerOnline(target: any = null): any {
  return backendConnected(target);
}
function clearGoalLiveInterval(): any {
  clearInterval(goalLiveTimer);
  goalLiveTimer = null;
}
export function registerGoalLiveTimer(root?: any, binding?: any, { sync = true }: any = {}): any {
  if (!root || !binding) return;
  goalLiveTimerBindings.set(root, binding);
  if (sync) syncGoalLiveTimer();
}
export function unregisterGoalLiveTimer(root?: any): any {
  stopGoalLiveTimerFor(root);
}
export function syncGoalLiveTimer(): any {
  if (!session || getPageLeaving() || document.hidden || !isWorkspaceVisible()) {
    clearGoalLiveInterval();
    return;
  }
  let anyActive: any = false;
  for (const [root, binding] of [...goalLiveTimerBindings.entries()]) {
    if (!root || root.isConnected === false || binding.isDisposed?.()) {
      goalLiveTimerBindings.delete(root);
      continue;
    }
    const goal: any = binding.getGoal?.();
    const online: any =
      typeof binding.isOnline === "function" ? binding.isOnline() : goalTimerOnline(binding.getBackend?.() || (goal?.source ? { backend: goal.source } : null));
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
export const editableGoalStatuses: any = ["active", "paused", "blocked", "budgetLimited", "usageLimited"];
export function validGoalEditPayload(value?: any): any {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const operation: any = value.operation ?? "edit";
  const bytes = (text: any) => (typeof text === "string" ? new TextEncoder().encode(text.trim()).byteLength : 0);
  return (
    typeof value.threadId === "string" &&
    /^[a-zA-Z0-9_-]{1,120}$/.test(value.threadId) &&
    bytes(value.objective) > 0 &&
    bytes(value.objective) <= 16 * 1024 &&
    Number.isSafeInteger(value.expectedCreatedAt) &&
    value.expectedCreatedAt >= 0 &&
    bytes(value.expectedObjective) > 0 &&
    bytes(value.expectedObjective) <= 16 * 1024 &&
    editableGoalStatuses.includes(value.expectedStatus) &&
    ["edit", "pause", "resume", "delete"].includes(operation) &&
    (operation === "edit" || value.objective.trim() === value.expectedObjective.trim()) &&
    (operation !== "pause" || value.expectedStatus === "active") &&
    (operation !== "resume" || ["paused", "blocked"].includes(value.expectedStatus))
  );
}
function normalizeStoredGoalEditRecord(value?: any): any {
  return value &&
    typeof value.id === "string" &&
    /^[a-zA-Z0-9-]{1,100}$/.test(value.id) &&
    typeof value.deviceId === "string" &&
    validGoalEditPayload(value.payload) &&
    ["submitting", "pending", "unknown"].includes(value.state)
    ? { ...value, state: value.state === "submitting" ? "unknown" : value.state }
    : null;
}
// 用户拍板（方案 B，2026-12-08）：目标编辑待确认回执、编辑草稿、查回执请求与轮询定时器全部按 threadId 独立 Map 隔离，
// 彻底消除全局单槽互斥导致的跨会话目标按钮锁定或编辑弹窗冲突；同时兼容读取旧版单对象 sessionStorage 格式。
export const goalEditPendings = (() => {
  const map = new Map<any, any>();
  try {
    const raw: any = JSON.parse(sessionStorage.getItem(goalEditStorageKey) || "null");
    const list: any = Array.isArray(raw) ? raw : raw ? [raw] : [];
    for (const item of list) {
      const normalized: any = normalizeStoredGoalEditRecord(item);
      if (normalized) map.set(normalized.payload.threadId, normalized);
    }
  } catch {}
  return map;
})();
export const goalEditDrafts = new Map<any, any>();
export const goalEditReceiptRequests = new Map<any, any>();
export const goalEditPollTimers = new Map<any, any>();
export let goalEditPending: any = goalEditPendings.values().next().value || null;
export let goalEditReceiptRequest: any = null,
  goalEditPollTimer: any = null,
  goalEditDraft: any = null;
function syncGoalEditCompatMirrors(): any {
  const activeId: any = readMainSessionState().selectedId;
  goalEditPending = (activeId && goalEditPendings.get(activeId)) || goalEditPendings.values().next().value || null;
  goalEditDraft = (activeId && goalEditDrafts.get(activeId)) || goalEditDrafts.values().next().value || null;
  goalEditReceiptRequest = (activeId && goalEditReceiptRequests.get(activeId)) || goalEditReceiptRequests.values().next().value || null;
  goalEditPollTimer = (activeId && goalEditPollTimers.get(activeId)) || goalEditPollTimers.values().next().value || null;
}
export function goalEditPendingFor(threadId?: any): any {
  if (!threadId) return null;
  return goalEditPendings.get(threadId) || (goalEditPending?.payload?.threadId === threadId ? goalEditPending : null);
}
export function goalEditDraftFor(threadId?: any): any {
  if (!threadId) return null;
  return goalEditDrafts.get(threadId) || (goalEditDraft?.threadId === threadId ? goalEditDraft : null);
}
export function goalEditReceiptRequestFor(threadId?: any): any {
  if (!threadId) return null;
  return goalEditReceiptRequests.get(threadId) || null;
}
export function clearAllGoalEditState(): any {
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
export function assignGoalEditPending(value?: any): any {
  if (!value) {
    clearAllGoalEditState();
    return null;
  }
  const threadId: any = value?.payload?.threadId;
  if (threadId) goalEditPendings.set(threadId, value);
  syncGoalEditCompatMirrors();
  return value;
}
export function setGoalEditDraftFor(threadId?: any, value?: any): any {
  const targetId: any = threadId || value?.threadId || null;
  if (targetId) {
    if (value) goalEditDrafts.set(targetId, value);
    else goalEditDrafts.delete(targetId);
  }
  syncGoalEditCompatMirrors();
  return value || null;
}
export function setGoalEditDraft(value?: any, threadId: any = null): any {
  const targetId: any = threadId || value?.threadId || readMainSessionState().selectedId;
  return setGoalEditDraftFor(targetId, value);
}
export function setGoalEditReceiptRequestFor(threadId?: any, value?: any): any {
  if (threadId) {
    if (value) goalEditReceiptRequests.set(threadId, value);
    else goalEditReceiptRequests.delete(threadId);
  }
  syncGoalEditCompatMirrors();
  return value || null;
}
export function setGoalEditReceiptRequest(value?: any, threadId: any = null): any {
  const targetId: any = threadId || readMainSessionState().selectedId;
  return setGoalEditReceiptRequestFor(targetId, value);
}
export function setGoalEditPollTimerFor(threadId?: any, value?: any): any {
  if (threadId) {
    if (goalEditPollTimers.has(threadId)) clearTimeout(goalEditPollTimers.get(threadId));
    if (value != null) goalEditPollTimers.set(threadId, value);
    else goalEditPollTimers.delete(threadId);
  }
  syncGoalEditCompatMirrors();
  return value ?? null;
}
export function setGoalEditPollTimer(value?: any, threadId: any = null): any {
  const targetId: any = threadId || readMainSessionState().selectedId;
  return setGoalEditPollTimerFor(targetId, value);
}
export function setGoalEditPendingFor(threadId?: any, value?: any, required: any = false): any {
  const targetId: any = threadId || value?.payload?.threadId || null;
  if (!targetId) return null;
  if (value && !Number.isFinite(value.time)) value.time = Date.now();
  const nextEntries = new Map<any, any>(goalEditPendings);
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
  const prevRecord: any = goalEditPendings.get(targetId);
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
export function setGoalEditPending(value?: any, required: any = false, threadId: any = null): any {
  const targetId: any = threadId || value?.payload?.threadId || readMainSessionState().selectedId;
  return setGoalEditPendingFor(targetId, value, required);
}
export function goalEditBaseline(goal?: any): any {
  const objective: any = typeof goal?.objective === "string" ? goal.objective.trim() : "";
  const status: any = typeof goal?.status === "string" ? goal.status : "";
  const createdAt: any = Number.isFinite(goal?.createdAt) && goal.createdAt >= 0 ? Math.floor(goal.createdAt) : null;
  return objective && editableGoalStatuses.includes(status) && createdAt != null ? { objective, status, createdAt } : null;
}
export function sameGoalEditBaseline(goal?: any, baseline?: any): any {
  const current: any = goalEditBaseline(goal);
  return !!current && !!baseline && current.objective === baseline.objective && current.status === baseline.status && current.createdAt === baseline.createdAt;
}

export interface GoalLiveMetricsView {
  readonly duration: string | null;
  readonly tokensUsed: string | null;
  readonly tokenBudget: string | null;
  readonly tokensRemaining: string | null;
  readonly iterations: string | null;
  readonly exactTitles: {
    readonly tokensUsed: string;
    readonly tokenBudget: string;
    readonly tokensRemaining: string;
  };
  readonly hasAny: boolean;
}

// 按 6072e9be6 恢复（LP-0604）：旧位置 assets/harness/features/goal/state.js:325-346
export function fitGoalEditor(
  options: {
    readonly dialog?: any;
    readonly viewport?: { readonly width: number; readonly height: number; readonly offsetTop?: number };
    readonly resetBase?: boolean;
  } = {},
): any {
  const viewport: any = options.viewport ?? (typeof window !== "undefined" ? window.visualViewport : null);
  const width: any = options.viewport ? options.viewport.width : typeof window !== "undefined" ? window.innerWidth : 0;
  const height: any = options.viewport ? options.viewport.height : viewport?.height || (typeof window !== "undefined" ? window.innerHeight : 0);
  if (options.resetBase) {
    goalEditorBaseViewport = { width, height };
  } else {
    // 同一宽度下保留键盘收起时的高度；转屏后重新建立基准。
    goalEditorBaseViewport = {
      width,
      height: width === goalEditorBaseViewport.width ? Math.max(goalEditorBaseViewport.height, height) : height,
    };
  }
  const dialog: any = options.dialog ?? $("#goal-edit-dialog");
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

// 按 6072e9be6 恢复（LP-0125 / LP-0601）：旧位置 assets/harness/features/goal/state.js:347-397
export function resolveGoalLiveMetrics(goal?: any, now: any = Date.now()): GoalLiveMetricsView {
  const duration: any = formatGoalDuration(goalDurationSeconds(goal, now));
  const tokensUsed: any = formatGoalTokens(goal?.tokensUsed);
  const tokenBudgetFormatted: any = formatGoalTokens(goal?.tokenBudget);
  const tokensRemainingRaw: any = tokenBudgetFormatted != null && tokensUsed != null ? Math.max(0, goal.tokenBudget - goal.tokensUsed) : null;
  const tokenBudget: any = goal?.tokenBudget == null ? (["claude", "antigravity"].includes(goal?.source) ? null : "无上限") : tokenBudgetFormatted;
  const tokensRemaining: any = tokensRemainingRaw != null ? formatGoalTokens(tokensRemainingRaw) : null;
  // 方案 A（2026-12-01）：Antigravity 走原生 /goal，不编造宿主轮次计数，仅在 Claude 原生明确报告时显示。（LP-0125 / LP-0601 按 6072e9be6 恢复）
  const iterations: any = goal?.source === "claude" && Number.isSafeInteger(goal.iterations) && goal.iterations >= 0 ? String(goal.iterations) : null;
  const exactTitles = {
    tokensUsed: tokensUsed != null ? `${formatExactTokenCount(goal?.tokensUsed)} Token` : "",
    tokenBudget: tokenBudgetFormatted != null ? `${formatExactTokenCount(goal?.tokenBudget)} Token` : "",
    tokensRemaining: tokensRemainingRaw != null ? `${formatExactTokenCount(tokensRemainingRaw)} Token` : "",
  };
  const hasAny = tokensUsed != null || tokenBudget != null || tokensRemaining != null || iterations != null || duration != null;
  return { duration, tokensUsed, tokenBudget, tokensRemaining, iterations, exactTitles, hasAny };
}

export function updateGoalDurationView(root?: any, goal?: any): any {
  const duration: any = formatGoalDuration(goalDurationSeconds(goal));
  const durationNode: any = root.querySelector(".goal-duration");
  if (durationNode) {
    if (durationNode.textContent !== (duration || "")) durationNode.textContent = duration || "";
    durationNode.hidden = duration == null;
  }
  const row: any = root.querySelector(".goal-metric-duration");
  if (row) {
    row.hidden = duration == null;
    const output: any = row.querySelector("dd");
    if (output && duration != null && output.textContent !== duration) output.textContent = duration;
  }
  return duration;
}

// 按 6072e9be6 恢复（LP-0125 / LP-0601）：旧位置 assets/harness/features/goal/state.js:362-397
export function updateGoalLiveView(root?: any, goal?: any, { syncTimer = true }: any = {}): any {
  const duration: any = updateGoalDurationView(root, goal);
  const resolved = resolveGoalLiveMetrics(goal);
  const values: Record<string, string | null> = {
    "tokens-used": resolved.tokensUsed,
    "token-budget": resolved.tokenBudget,
    "tokens-remaining": resolved.tokensRemaining,
    iterations: resolved.iterations,
    duration,
  };
  const exactTitles: Record<string, string> = {
    "tokens-used": resolved.exactTitles.tokensUsed,
    "token-budget": resolved.exactTitles.tokenBudget,
    "tokens-remaining": resolved.exactTitles.tokensRemaining,
  };
  const metrics: any = root.querySelector(".goal-metrics");
  if (metrics) {
    let visible = 0;
    for (const [key, value] of Object.entries(values)) {
      const row: any = root.querySelector(`.goal-metric-${key}`);
      if (!row) continue;
      row.hidden = value == null;
      const output: any = row.querySelector("dd");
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
export function setSelectedGoal(value?: any): any {
  const st: any = getMainPaneComposer()?.state;
  if (st) st.selectedGoal = value;
  return value;
}
export function goalComposerAction(action?: any, payload?: any): any {
  return payload?.goalMode === true && ["create", "setGoal"].includes(action);
}
export function goalSubmissionState(value?: any, action?: any): any {
  return value &&
    ["create", "setGoal"].includes(value.action) &&
    (!action || value.action === action) &&
    ["preparing", "firstTurn", "goalSet", "complete"].includes(value.phase) &&
    (value.threadId === null || (typeof value.threadId === "string" && /^[a-zA-Z0-9_-]{1,120}$/.test(value.threadId))) &&
    typeof value.firstTurnAccepted === "boolean" &&
    ["not-attempted", "succeeded", "failed", "unknown"].includes(value.goalSet)
    ? value
    : null;
}
export function hydrateGoalComposerRecord(record?: any): any {
  if (!goalComposerAction(record?.action, record?.payload) || !record.draft) return record;
  return {
    ...record,
    draft: {
      ...record.draft,
      attachments: (record.draft.attachments || []).map((entry: any) => {
        if (entry.kind !== "inline" || !Object.hasOwn(entry, "goalImageIndex")) return entry;
        const image: any = Number.isInteger(entry.goalImageIndex) && record.payload.images?.[entry.goalImageIndex];
        if (!image || typeof image.dataUrl !== "string") {
          record.invalid = true;
          return entry;
        }
        const { goalImageIndex, ...metadata } = entry;
        return { ...metadata, dataUrl: image.dataUrl };
      }),
    },
    ...(record.invalid ? { invalid: true } : {}),
  };
}
export const goalComposerRecoveries = new Map<any, any>();
export const goalComposerPlaceholder = "描述你的目标，定义可衡量的成果，以获得最佳效果";
export function unfinishedGoal(goal: any = readMainSessionState().thread?.goal): any {
  return !!goal && goal.status !== "complete" && goal.status !== "completed";
}
export function goalCommandMatches(query?: any): any {
  return scoreSlashCandidate(query, { names: SLASH_COMMAND_ALIASES.goal }) > 0;
}
export function goalRecordThreadId(record?: any): any {
  return (
    goalSubmissionState(record?.goalSubmission, record?.action)?.threadId ||
    (typeof record?.result?.threadId === "string" ? record.result.threadId : null) ||
    record?.payload?.threadId ||
    null
  );
}
export function goalReceiptOutcome(receipt?: any, action?: any): any {
  const result: any = receipt?.result || {},
    state: any = goalSubmissionState(result.goalSubmission, action);
  if (receipt?.state === "completed" && result.ok === true && state?.phase === "complete" && state.goalSet === "succeeded") return "succeeded";
  if (receipt?.state === "pending") return "pending";
  if (receipt?.state === "unknown" || state?.goalSet === "unknown" || (result.outcomeUnknown === true && state?.goalSet !== "failed")) return "unknown";
  if (receipt?.state === "failed" || (receipt?.state === "completed" && result.ok === false)) return "failed";
  return "unknown";
}
export function goalComposerReceiptMessage(record?: any, outcome?: any): any {
  const state: any = goalSubmissionState(record.goalSubmission, record.action);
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
