// 侧栏列表状态：本地已读、未读角标计时、侧栏读取请求与折叠分组。

import { normalizeBackgroundTasks } from "../../background-tasks.js";
import { getSidebar } from "../../core/state.js";
import { antigravityThreadId, claudeThreadId } from "../session/capabilities.js";
import { sessionAttentionState, sessionScheduledLabel, sessionWaitingLabel } from "../../session-status.js";

export let collapsed = new Set(),
  search = "";
export function setSearch(value) {
  return (search = value);
}
export let sidebarVersion = 0;
export function setSidebarVersion(value) {
  return (sidebarVersion = value);
}
export const projectVisibleThreadCounts = new Map();
export const collapsedSidebarSections = new Set();
export let recentLimit = 40;
export function setRecentLimit(value) {
  return (recentLimit = value);
}
// Marking a thread read must not turn a selection-only refresh into a list reorder.
export const sidebarReadRefreshSuppressions = new Set();
// 用户要求（2026-12-10）：Codex / Claude / Antigravity 三端主会话已读统一保留 5 秒防重复刷新；
// 记录 5 秒窗口内被抑制刷新的优先事项会话 ID，待保护期下沉或 5 秒到期时再按需后台补拉一次侧栏解锁“移出分组”。
export const sidebarDeferredReadRefreshIds = new Set();
// 用户要求（OPT-017）：对当前打开会话手动“标记为未读”后留在当前页并保持未读蓝点，
// 按 authScope + threadId 登记视图保护，抑制 loadSidebar/reload/切回前台/回底等被动自动已读反冲；
// 仅在切离该会话、再次主动点击该侧栏行、发新消息、右键“标记为已读”或切换授权时解除。
const manualUnreadHolds = new Set();
function manualUnreadHoldKey(id, scope = null) {
  return typeof id === "string" && id ? `${scope || "default"}:${id}` : "";
}
export function holdManualUnread(id, scope = null) {
  const key = manualUnreadHoldKey(id, scope);
  if (key) manualUnreadHolds.add(key);
}
export function clearManualUnreadHold(id, scope = null) {
  if (typeof id !== "string" || !id) return;
  if (scope != null) {
    manualUnreadHolds.delete(manualUnreadHoldKey(id, scope));
    return;
  }
  const suffix = `:${id}`;
  for (const key of [...manualUnreadHolds]) {
    if (key.endsWith(suffix)) manualUnreadHolds.delete(key);
  }
}
export function isManualUnreadHeld(id, scope = null) {
  const key = manualUnreadHoldKey(id, scope);
  return Boolean(key && manualUnreadHolds.has(key));
}
export function clearAllManualUnreadHolds() {
  manualUnreadHolds.clear();
}
// 共用 5 秒已读防重复刷新窗口：供正文自动已读（user-content.js）与右键“标记为已读”（actions.js）复用。
export function beginSidebarReadSuppression(id, { isCurrentScope, onDeferredReload } = {}) {
  const tokens = sidebarReadRefreshSuppressions._tokens || (sidebarReadRefreshSuppressions._tokens = new Map());
  const timers = sidebarReadRefreshSuppressions._timers || (sidebarReadRefreshSuppressions._timers = new Map());
  const prevTimer = timers.get(id);
  if (prevTimer !== undefined) clearTimeout(prevTimer);
  const token = (tokens.get(id) || 0) + 1;
  tokens.set(id, token);
  sidebarReadRefreshSuppressions.add(id);
  const timer = setTimeout(() => {
    if (tokens.get(id) !== token) return;
    tokens.delete(id);
    timers.delete(id);
    sidebarReadRefreshSuppressions.delete(id);
    const hadDeferred = sidebarDeferredReadRefreshIds.delete(id);
    if (!hadDeferred || (typeof isCurrentScope === "function" && !isCurrentScope()) || (typeof document !== "undefined" && document.hidden)) return;
    const currentSidebar = getSidebar() ?? null;
    const inPriority = Array.isArray(currentSidebar?.recentPriorityIds) && currentSidebar.recentPriorityIds.includes(id);
    const alreadyClearable = Array.isArray(currentSidebar?.recentPriorityClearableIds) && currentSidebar.recentPriorityClearableIds.includes(id);
    if (inPriority && !alreadyClearable) onDeferredReload?.();
  }, 5_000);
  timers.set(id, timer);
  return token;
}
export function cancelSidebarReadSuppression(id, token = null) {
  const tokens = sidebarReadRefreshSuppressions._tokens;
  if (token !== null && tokens?.get(id) !== token) return;
  const timers = sidebarReadRefreshSuppressions._timers;
  const timer = timers?.get(id);
  if (timer !== undefined) {
    clearTimeout(timer);
    timers.delete(id);
  }
  tokens?.delete(id);
  sidebarReadRefreshSuppressions.delete(id);
  sidebarDeferredReadRefreshIds.delete(id);
}
export function markSidebarPriorityDeferredReadRefresh(id, token) {
  if (sidebarReadRefreshSuppressions._tokens?.get(id) !== token) return;
  const currentSidebar = getSidebar() ?? null;
  const inPriority = Array.isArray(currentSidebar?.recentPriorityIds) && currentSidebar.recentPriorityIds.includes(id);
  const alreadyClearable = Array.isArray(currentSidebar?.recentPriorityClearableIds) && currentSidebar.recentPriorityClearableIds.includes(id);
  if (inPriority && !alreadyClearable) sidebarDeferredReadRefreshIds.add(id);
}
// 5 秒已读抑制窗口到期且仍缺服务端 recentPriorityClearableIds 时，发起一次静默后台侧栏补拉。
export function createDeferredSidebarReload(loadSidebar) {
  return () => {
    void loadSidebar(null, { fresh: true, resourcePriority: "background" }).catch(() => {});
  };
}
// 共用已读抑制令牌生命周期协调器：先登记 5 秒防重复刷新令牌并挂接延迟补拉，执行 markRead；
// 异常时取消抑制（交由 onError 处理或原样重抛），成功且仍在原授权 scope 时执行 onApplied(suppressionToken)。
export async function runWithSidebarReadSuppression(id, { isCurrentScope, loadSidebar, onDeferredReload = null, run, onApplied, onError = null } = {}) {
  const suppressionToken = beginSidebarReadSuppression(id, {
    isCurrentScope,
    onDeferredReload: onDeferredReload || (loadSidebar ? createDeferredSidebarReload(loadSidebar) : null),
  });
  try {
    await run();
  } catch (error) {
    cancelSidebarReadSuppression(id, suppressionToken);
    if (typeof onError === "function") {
      onError(error);
      return false;
    }
    throw error;
  }
  if (typeof isCurrentScope === "function" && !isCurrentScope()) return false;
  await onApplied?.(suppressionToken);
  return true;
}
// 服务端并发更新 priorityRevision 导致 recentPriorityClearableComplete=false 时的有界延迟重试状态。
export const sidebarClearableRetryState = { timer: null, attempts: 0 };
export function cancelSidebarClearableRetry() {
  if (sidebarClearableRetryState.timer != null) {
    clearTimeout(sidebarClearableRetryState.timer);
    sidebarClearableRetryState.timer = null;
  }
  sidebarClearableRetryState.attempts = 0;
}
// 本端发起 clearRecentPriority 前预先按请求 ID（兼容旧服务按 priorityRevision）短时抑制自身广播回声，
// 避免 WS 推送早于 HTTP 回执到达或在回执后 1.2 秒再次触发无意义的第三次全量 /api/read/sidebar；
// 其他标签页、其他设备或更新代次仍照常刷新。
export const sidebarPriorityRefreshSuppressions = new Map();
export let sidebarFilterDeviceId = null;
export function setSidebarFilterDeviceId(value) {
  return (sidebarFilterDeviceId = value);
}
export let sidebarRequest = null;
export function setSidebarRequest(value) {
  return (sidebarRequest = value);
}
// 本地未读/已读状态变更时递增版本并中止更早发起的在途侧栏请求，防止慢响应旧快照整棵覆盖刚更新的蓝点与优先事项。
export function invalidatePendingSidebarReads() {
  ++sidebarVersion;
  if (sidebarRequest) {
    sidebarRequest.controller?.abort?.();
    sidebarRequest = null;
  }
}
export function mergeIncompleteSidebar(previous, current) {
  if (current.complete !== false || current.nativeBridge !== "harness" || previous?.nativeBridge !== "harness") return current;
  // 服务首批目录不完整时继续展示同一后端的已知会话；新数据优先，
  // 完整目录返回后整体核对，不能把部分结果当作删除证据；置顶目录独立判断完整性。
  const freshIds = new Set([...current.recent, ...current.pinnedThreads, ...current.projects.flatMap(project => project.threads)].map(item => item.id));
  const oldProjects = new Map(previous.projects.map(project => [project.id, project]));
  const projectIds = new Set(current.projects.map(project => project.id));
  // 用户要求服务模式与桌面置顶一致：原生置顶已完整时立即接受取消，不能被未完成的最近分页补回。
  const completePins = current.pinnedThreadsComplete === true;
  const pinnedIds = new Set(current.pinnedThreads.map(item => item.id));
  const mergeRows = (old, fresh) =>
    [...fresh, ...old.filter(item => !freshIds.has(item.id) && !claudeThreadId(item.id) && !antigravityThreadId(item.id))]
      .map(item => (item.projectId && !projectIds.has(item.projectId) ? { ...item, projectId: null } : item))
      .map(item => (completePins ? { ...item, pinned: pinnedIds.has(item.id) } : item));
  const oldRecent = completePins ? [...new Map([...previous.pinnedThreads, ...previous.recent].map(item => [item.id, item])).values()] : previous.recent;
  return {
    ...current,
    recent: mergeRows(oldRecent, current.recent),
    pinnedThreads: completePins ? current.pinnedThreads : mergeRows(previous.pinnedThreads, current.pinnedThreads),
    // 项目目录始终完整，只有会话分页未完成；不能把旧服务合成的工作目录补回项目列表。
    projects: current.projects.map(project => ({
      ...project,
      threads: mergeRows(oldProjects.get(project.id)?.threads || [], project.threads),
    })),
  };
}
function forEachSidebarThread(value, callback) {
  if (!value) return;
  for (const item of [...(value.recent || []), ...(value.pinnedThreads || [])]) callback(item);
  for (const project of value.projects || []) for (const item of project.threads || []) callback(item);
}
function updateSidebarThread(id, callback) {
  if (!getSidebar() || typeof id !== "string" || !id) return false;
  let changed = false;
  forEachSidebarThread(getSidebar(), item => {
    if (item.id !== id) return;
    changed = callback(item) || changed;
  });
  return changed;
}
export function applySidebarThreadOwnership(detail) {
  if (typeof detail?.externalWriter !== "boolean") return false;
  const changed = updateSidebarThread(detail.id, item => {
    if (item.externalWriter === detail.externalWriter) return false;
    item.externalWriter = detail.externalWriter;
    return true;
  });
  // 用户要求解除占用后立即恢复图标；详情已核对时同步所有重复行，并使更早发出的列表读取失效。
  if (changed) ++sidebarVersion;
  return changed;
}
const BACKEND_AUTH_REQUIRED_STATUS = 424;
const MAX_ERROR_TEXT_DEPTH = 8;

// 计费/余额/磁盘配额排除短语（规范化形式：小写、`-`/`_`/连续空白已折叠为单空格）。
// 与后端 `crates/elves-harness/src/service_history.rs::BILLING_EXCLUSION_PHRASES` 保持 1:1 严格镜像，
// 由 `scripts/harness-core-primitives.test.mjs` 跨语言防漂移契约单测校验。
export const BILLING_EXCLUSION_PHRASES = Object.freeze([
  "insufficient quota",
  "insufficientquota",
  "insufficient balance",
  "insufficientbalance",
  "insufficient credits",
  "insufficientcredits",
  "credit balance",
  "billing not active",
  "billing error",
  "disk quota",
  "account balance",
  "account credit",
  "account has zero balance",
  "account has insufficient balance",
  "account out of credits",
  "account is out of credits",
  "account credit depleted",
  "余额不足",
]);

// 限流信号短语（规范化形式：小写、`-`/`_`/连续空白已折叠为单空格）。
// 与后端 `crates/elves-harness/src/service_history.rs::RATE_LIMIT_SIGNAL_PHRASES` 保持 1:1 严格镜像，
// 由 `scripts/harness-core-primitives.test.mjs` 跨语言防漂移契约单测校验。
export const RATE_LIMIT_SIGNAL_PHRASES = Object.freeze([
  "rate limit",
  "ratelimit",
  "too many requests",
  "usage limit",
  "usagelimitexceeded",
  "quota exceeded",
  "quota exhausted",
  "resource exhausted",
  "retry after",
  "throttl",
  "限流",
  "频率限制",
  "请求过于频繁",
  "额度已满",
  "额度用尽",
]);

// 将限流/账单分类文本归一化：统一小写，并将 `-`、`_` 与任意连续空白折叠为单个空格。
// 与后端 `crates/elves-harness/src/service_history.rs::normalize_rate_limit_text` 保持 1:1 等价。
export function normalizeRateLimitText(raw) {
  return String(raw ?? "")
    .toLowerCase()
    .replace(/[-_\s]+/gu, " ")
    .trim();
}

function parseOutcomeHttpCodeValue(value) {
  const num = typeof value === "number" ? value : typeof value === "string" && /^\s*\d{3}\s*$/u.test(value) ? Number(value.trim()) : NaN;
  return Number.isInteger(num) && num >= 400 && num <= 599 ? num : null;
}

function parseOutcomeHttpCodeFromText(raw, depth = 0) {
  if (depth >= 3 || typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const apiPrefixMatch = /^api error:\s*(\d+)/i.exec(trimmed);
  if (apiPrefixMatch) {
    const code = parseOutcomeHttpCodeValue(apiPrefixMatch[1]);
    if (code != null) return code;
  }
  const start = trimmed.indexOf("{");
  if (start >= 0) {
    try {
      const parsed = JSON.parse(trimmed.slice(start));
      const code = extractOutcomeHttpCodeInner(parsed, depth + 1);
      if (code != null) return code;
    } catch {
      // 非 JSON 片段忽略，按普通文本处理。
    }
  }
  return null;
}

function extractOutcomeHttpCodeInner(error, depth = 0) {
  if (depth >= 3 || error == null) return null;
  if (typeof error === "string") return parseOutcomeHttpCodeFromText(error, depth);
  if (typeof error !== "object") return null;
  const localFallback = error.statusCodeSource === "localFallback";
  // 与后端 `service_history::extract_error_http_status_inner` 保持同构：
  // 本地兜底状态码不得当作真实上游 HTTP 码，仅允许读取显式 upstreamStatusCode 或继续解包内层原文。
  const candidates = localFallback
    ? [["upstreamStatusCode", error.upstreamStatusCode]]
    : [
        ["upstreamStatusCode", error.upstreamStatusCode],
        ["statusCode", error.statusCode],
        ["status_code", error.status_code],
        ["httpStatusCode", error.httpStatusCode],
        ["http_status_code", error.http_status_code],
        ["status", error.status],
        ["error.statusCode", error.error?.statusCode],
        ["error.status_code", error.error?.status_code],
        ["error.status", error.error?.status],
        ["error.code", error.error?.code],
        ["codexErrorInfo.httpConnectionFailed.httpStatusCode", error.codexErrorInfo?.httpConnectionFailed?.httpStatusCode],
        ["codexErrorInfo.responseStreamConnectionFailed.httpStatusCode", error.codexErrorInfo?.responseStreamConnectionFailed?.httpStatusCode],
        ["codexErrorInfo.responseStreamDisconnected.httpStatusCode", error.codexErrorInfo?.responseStreamDisconnected?.httpStatusCode],
        ["codexErrorInfo.responseTooManyFailedAttempts.httpStatusCode", error.codexErrorInfo?.responseTooManyFailedAttempts?.httpStatusCode],
        ["codex_error_info.http_connection_failed.http_status_code", error.codex_error_info?.http_connection_failed?.http_status_code],
        ["codex_error_info.response_stream_connection_failed.http_status_code", error.codex_error_info?.response_stream_connection_failed?.http_status_code],
        ["codex_error_info.response_stream_disconnected.http_status_code", error.codex_error_info?.response_stream_disconnected?.http_status_code],
        ["codex_error_info.response_too_many_failed_attempts.http_status_code", error.codex_error_info?.response_too_many_failed_attempts?.http_status_code],
        ["code", error.code],
      ];
  for (const [field, candidate] of candidates) {
    const code = parseOutcomeHttpCodeValue(candidate);
    if (code == null) continue;
    // 424（BACKEND_AUTH_REQUIRED_STATUS）是 Elves 本地隔离码，不是真实上游 HTTP 状态码。
    if (field !== "upstreamStatusCode" && code === BACKEND_AUTH_REQUIRED_STATUS) continue;
    return code;
  }
  for (const text of [error.nativeMessage, error.message, error.error?.message]) {
    if (typeof text !== "string") continue;
    const code = parseOutcomeHttpCodeFromText(text, depth);
    if (code != null) return code;
  }
  return null;
}

function parseOutcomeHttpCode(error) {
  return extractOutcomeHttpCodeInner(error, 0);
}

// 按 JSON 字段边界逐段提取可分类文本（仅收集字符串值及 Codex 变体键，不将无关对象键名或相邻字段拼成一整串），
// 避免如 `{"account_id":"1","code":"rate_limit_exceeded","hint":"see credits page"}` 跨字段误命中账户余额排除词。
function collectErrorTextSegments(value, depth, out, seen) {
  if (depth >= MAX_ERROR_TEXT_DEPTH || value == null) return;
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed) return;
    if (depth + 1 < MAX_ERROR_TEXT_DEPTH) {
      const start = trimmed.indexOf("{");
      if (start >= 0) {
        try {
          const parsed = JSON.parse(trimmed.slice(start));
          if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
            const prefix = trimmed.slice(0, start).trim();
            if (prefix) {
              const normalizedPrefix = normalizeRateLimitText(prefix);
              if (normalizedPrefix) out.push(normalizedPrefix);
            }
            collectErrorTextSegments(parsed, depth + 1, out, seen);
            return;
          }
        } catch {
          // 非 JSON 片段忽略，回退到原始字符串归一化。
        }
      }
    }
    const normalized = normalizeRateLimitText(trimmed);
    if (normalized) out.push(normalized);
    return;
  }
  if (typeof value !== "object") return;
  if (seen.has(value)) return;
  seen.add(value);
  if (Array.isArray(value)) {
    for (const item of value) collectErrorTextSegments(item, depth + 1, out, seen);
    return;
  }
  for (const [key, val] of Object.entries(value)) {
    // Codex `codexErrorInfo` / `codex_error_info` 可能以单键对象携带枚举变体名（如 `{"usageLimitExceeded": {}}`）。
    if ((key === "codexErrorInfo" || key === "codex_error_info") && val && typeof val === "object" && !Array.isArray(val)) {
      for (const variantKey of Object.keys(val)) {
        const normalized = normalizeRateLimitText(variantKey);
        if (normalized) out.push(normalized);
      }
    }
    collectErrorTextSegments(val, depth + 1, out, seen);
  }
}

function isOutcomeRateLimitError(error) {
  if (
    error?.backendAuthRequired === true ||
    parseOutcomeHttpCodeValue(error?.statusCode) === BACKEND_AUTH_REQUIRED_STATUS ||
    parseOutcomeHttpCodeValue(error?.code) === BACKEND_AUTH_REQUIRED_STATUS
  ) {
    return false;
  }
  const httpCode = parseOutcomeHttpCode(error);
  if ([400, 401, 402, 403].includes(httpCode)) {
    return false;
  }
  const segments = [];
  collectErrorTextSegments(error, 0, segments, new WeakSet());
  if (segments.some(segment => BILLING_EXCLUSION_PHRASES.some(phrase => segment.includes(phrase)))) {
    return false;
  }
  return httpCode === 429 || segments.some(segment => RATE_LIMIT_SIGNAL_PHRASES.some(phrase => segment.includes(phrase)));
}

export function normalizeTurnOutcome(turn) {
  const rawStatus = typeof turn?.status === "string" ? turn.status : "completed";
  const interrupted = ["interrupted", "cancelled", "canceled"].includes(rawStatus);
  const hasError =
    turn?.error != null &&
    turn.error !== false &&
    (typeof turn.error !== "string" || turn.error.trim().length > 0) &&
    (typeof turn.error !== "object" || Object.keys(turn.error).length > 0);
  const status = interrupted ? "interrupted" : hasError ? "failed" : rawStatus;
  // 与后端 service_history::latest_turn_outcome / is_rate_limit_error 保持 1:1 镜像：
  // 中断轮保持 interrupted，避免重启提示误挂红三角；限流识别采用统一规范词典与逐字段文本提取，
  // 排除计费/余额/鉴权错与本地兜底码，避免跨 JSON 字段误排及实时/刷新文案跳变。
  const kind = interrupted ? "interrupted" : status === "failed" ? (hasError && isOutcomeRateLimitError(turn.error) ? "rateLimit" : "failed") : "completed";
  return {
    turnId: typeof turn?.id === "string" ? turn.id : null,
    status,
    kind,
    error: hasError ? turn.error : null,
    ...(Number.isFinite(turn?.completedAtMs) ? { completedAtMs: turn.completedAtMs } : {}),
  };
}
export function applySidebarThreadOutcome(id, turn, { unread = false } = {}) {
  return updateSidebarThread(id, item => {
    const next = normalizeTurnOutcome(turn);
    const previous = item.lastTurnOutcome;
    const previousPriority = item.priority;
    const previousUnread = item.hasUnreadTurn === true;
    const previousStatus = item.status;
    item.lastTurnOutcome = next;
    item.status = turn?.status || item.status;
    // 用户要求完成事件先结束执行态，再按阅读位置决定未读态；展示层只能得到一个互斥状态，
    // 避免旧的 priority.active 与本次完成产生的蓝点同时落到同一个会话节点。
    const nextUnread = unread && ["completed", "failed", "interrupted"].includes(next.status) ? true : item.hasUnreadTurn === true;
    item.hasUnreadTurn = nextUnread;
    const failed = next.status === "failed" || ["failed", "rateLimit"].includes(next.kind);
    item.priority = {
      ...(item.priority || {}),
      status: item.status,
      active: false,
      attentionState: failed ? "error" : nextUnread ? "unread" : "idle",
    };
    return (
      previousUnread !== nextUnread ||
      JSON.stringify(previousStatus) !== JSON.stringify(item.status) ||
      previousPriority?.active !== item.priority.active ||
      previousPriority?.attentionState !== item.priority.attentionState ||
      JSON.stringify(previous) !== JSON.stringify(next)
    );
  });
}
export function applySidebarThreadStarted(id, turn) {
  return updateSidebarThread(id, item => {
    const turnId = typeof turn?.id === "string" ? turn.id : null;
    // Codex App 的终态投影不能被迟到的同一轮 turn/started 复活；原生事件重放时保留完成结果。
    if (turnId && item.lastTurnOutcome?.turnId === turnId && ["completed", "failed", "interrupted"].includes(item.lastTurnOutcome.status)) return false;
    const previous = item.lastTurnOutcome;
    const status = turn?.status || { type: "active" };
    const changed = previous != null || item.hasUnreadTurn === true || item.priority?.active !== true || JSON.stringify(item.status) !== JSON.stringify(status);
    item.lastTurnOutcome = null;
    item.hasUnreadTurn = false;
    item.status = status;
    item.priority = {
      ...(item.priority || {}),
      status: item.status,
      active: true,
      attentionState: "active",
    };
    return changed;
  });
}
export function applySidebarThreadStatus(id, status, { unread = false } = {}) {
  const raw = status?.status || status;
  const statusType = typeof raw === "string" ? raw : raw?.type;
  if (!["active", "inProgress", "running", "idle", "completed", "failed", "interrupted", "waiting", "pending"].includes(statusType)) return false;
  const isActive = ["active", "inProgress", "running"].includes(statusType);
  return updateSidebarThread(id, item => {
    const previousAttention = sessionAttentionState(item);
    const previousStatus = item.status;
    const previousActive = item.priority?.active;
    const previousUnread = item.hasUnreadTurn === true;
    const nextUnread = unread ? true : previousUnread;
    item.status = status;
    item.hasUnreadTurn = nextUnread;
    // 与前台 events.js / 后台 live-ingest.js 保持同一投影口径：
    // 去掉旧 attentionState，交由 sessionAttentionState 结合 status.activeFlags、requests、active、lastTurnOutcome 与未读重新投影，
    // 避免 Codex 的 { type: "active", activeFlags: ["waitingOnApproval"|"waitingOnUserInput"] } 等待态被硬写成 active。
    const { attentionState: _staleAttention, ...priority } = item.priority || {};
    item.priority = {
      ...priority,
      status,
      active: isActive,
    };
    const nextAttention = sessionAttentionState(item);
    return (
      previousUnread !== nextUnread ||
      previousActive !== isActive ||
      previousAttention !== nextAttention ||
      JSON.stringify(previousStatus) !== JSON.stringify(item.status)
    );
  });
}
export function applySidebarThreadReadState(id, readState) {
  if (!readState || typeof readState !== "object" || !Object.hasOwn(readState, "firstUnread")) return false;
  const unread = readState.firstUnread !== null;
  return updateSidebarThread(id, item => {
    const previousPriority = item.priority;
    const changed = item.hasUnreadTurn !== unread || JSON.stringify(item.readState) !== JSON.stringify(readState);
    item.readState = readState;
    item.hasUnreadTurn = unread;
    if (item.priority && ["idle", "unread"].includes(item.priority.attentionState)) {
      item.priority = { ...item.priority, attentionState: item.priority.active === true ? "active" : unread ? "unread" : "idle" };
    }
    return changed || JSON.stringify(previousPriority) !== JSON.stringify(item.priority);
  });
}
export function applySidebarThreadTitle(id, title) {
  if (typeof title !== "string") return false;
  return updateSidebarThread(id, item => {
    if (item.title === title) return false;
    item.title = title;
    return true;
  });
}
export function applySidebarThreadBackgroundTasks(id, items) {
  if (!Array.isArray(items)) return false;
  const sigFor = (list, summary) => JSON.stringify(normalizeBackgroundTasks(list, summary).map(task => [task.id, task.count ?? null]));
  const nextSig = sigFor(items, "");
  return updateSidebarThread(id, item => {
    const previousSig = sigFor(item.backgroundTaskItems, item.backgroundTasks);
    item.backgroundTaskItems = items;
    // 复用 normalizeBackgroundTasks 标准化签名：既过滤 elapsedMs 跳动，又消除 undefined -> [] 的多余全侧栏重绘，
    // 同时确保旧 backgroundTasks 摘要被空列表撤下或任务增减/ambient 变更时准确刷新。
    return previousSig !== nextSig;
  });
}
// 跟踪各侧边会话的活跃待派发队列状态，供主会话聚合 sideThreadAttention.activeQueue（按设备切换清空）。
export const sidebarSideActiveQueues = new Map();
// 与三端后端 has_active_queue 口径一致：存在正在派发（sending）或整队未暂停且队头为待自动派发排队消息时返回 true；
// 手动暂停、系统暂停或送达待核对均不视为活跃队列。
export function sidebarActiveQueueFromSnapshot(snapshot) {
  const messages = Array.isArray(snapshot?.queuedMessages) ? snapshot.queuedMessages : [];
  if (!messages.length) return false;
  if (messages.some(message => message?.submission?.status === "sending")) return true;
  if (snapshot?.queuePaused === true) return false;
  const head = messages[0];
  return (
    !!head &&
    head.paused !== true &&
    head.manualPaused !== true &&
    head.remoteDeliveryState !== "outcome-unknown" &&
    head.submission?.status !== "outcome-unknown"
  );
}
export function applySidebarThreadQueue(id, snapshot) {
  if (!getSidebar() || typeof id !== "string" || !id || !Array.isArray(snapshot?.queuedMessages)) return false;
  const nextActive = sidebarActiveQueueFromSnapshot(snapshot);
  const directChanged = updateSidebarThread(id, item => {
    const previous = item.hasActiveQueue === true;
    item.hasActiveQueue = nextActive;
    return previous !== nextActive;
  });
  const parentId = getSidebar().sideThreadParents?.[id];
  if (typeof parentId === "string" && parentId && parentId !== id) {
    if (nextActive) sidebarSideActiveQueues.set(id, true);
    else sidebarSideActiveQueues.delete(id);
    const parentHasActiveQueue = Object.entries(getSidebar().sideThreadParents || {}).some(
      ([sideId, ownerId]) => ownerId === parentId && sidebarSideActiveQueues.get(sideId) === true,
    );
    const parentChanged = updateSidebarThread(parentId, item => {
      const previous = item.sideThreadAttention?.activeQueue === true;
      if (previous === parentHasActiveQueue) return false;
      item.sideThreadAttention = { ...(item.sideThreadAttention || {}), activeQueue: parentHasActiveQueue };
      return true;
    });
    return directChanged || parentChanged;
  }
  return directChanged;
}
export let clientUnreadBadgeTimer = null,
  clientUnreadBadgeRequest = null;
export function setClientUnreadBadgeTimer(value) {
  return (clientUnreadBadgeTimer = value);
}
export function setClientUnreadBadgeRequest(value) {
  return (clientUnreadBadgeRequest = value);
}
export function sidebarThreadActive(item) {
  const status = item?.status?.status || item?.status;
  const type = typeof status === "string" ? status : status?.type;
  return (
    item?.sideThreadAttention?.active === true ||
    (typeof item?.priority?.active === "boolean" ? item.priority.active : type === "active" || type === "inProgress")
  );
}
export function clientUnreadThreadCount(value) {
  const unread = new Set(),
    sideIds = new Set(value?.sideThreadIds || []);
  // 用户要求角标与会话栏实际未读数量一致：执行中的会话即使保留未读标记也不计入；
  // 最近、项目、置顶重复出现仍只算 1，侧边子会话/子代理不单独增加任务栏数字。
  for (const item of [...(value?.recent || []), ...(value?.pinnedThreads || []), ...(value?.projects || []).flatMap(project => project.threads || [])]) {
    if (
      !item?.id ||
      item.archived === true ||
      sideIds.has(item.id) ||
      (item.parentThreadId && item.parentThreadId !== item.id) ||
      item.threadSource === "subagent" ||
      item.source?.subAgent ||
      item.source?.subagent
    )
      continue;
    const attention = sidebarAttentionState(item);
    // 明确的 hasUnreadTurn=false 是已读抑制，不能被尚未同步的旧 priority 未读标记重新计入。
    const hasUnread = typeof item.hasUnreadTurn === "boolean" ? item.hasUnreadTurn : attention === "unread";
    if (hasUnread && ["unread", "error"].includes(attention)) unread.add(item.id);
  }
  return unread.size;
}
// 用户要求最近视图按优先事项、可选置顶、今天、昨天、前天、近四个星期日历日和历史分组；
// 服务端已统一输出毫秒，
// 这里兼容旧缓存中的 Unix 秒。阈值 1e11 与服务时间戳转换及
// codex_service.rs UNIX_SECONDS_LIMIT 同步。
export function sidebarTimestamp(value) {
  if (!Number.isFinite(value) || value <= 0) return 0;
  return value < 100_000_000_000 ? value * 1000 : value;
}
export function sidebarUpdatedAt(item) {
  // 用户要求区分桌面浏览与真实活动：打开/恢复旧会话可能更新 updatedAt，
  // 排序和日期分组须优先使用原生 recencyAt；仅旧数据缺失时回退。与服务目录的 recency_at 分页保持一致。
  return sidebarTimestamp(item.recencyAt) || sidebarTimestamp(item.updatedAt) || sidebarTimestamp(item.createdAt);
}
export function sidebarRecentDateGroups(items, now = Date.now()) {
  const today = new Date(now);
  today.setHours(0, 0, 0, 0);
  const starts = Array.from({ length: 7 }, (_, offset) => {
    const date = new Date(today);
    date.setDate(date.getDate() - offset);
    return date;
  });
  const weekdays = ["日", "一", "二", "三", "四", "五", "六"];
  const labels = ["今天", "昨天", "前天", ...starts.slice(3).map(date => `星期${weekdays[date.getDay()]}`)];
  const groups = labels.map((label, index) => ({
    key: index < 3 ? ["today", "yesterday", "before-yesterday"][index] : `weekday-${index}`,
    label,
    items: [],
  }));
  const history = { key: "history", label: "历史", items: [] };
  for (const item of Array.isArray(items) ? items : []) {
    const timestamp = sidebarUpdatedAt(item);
    const index = starts.findIndex((start, offset) => timestamp >= start.getTime() && (offset === 0 || timestamp < starts[offset - 1].getTime()));
    (index >= 0 ? groups[index] : history).items.push(item);
  }
  // 用户要求最近会话先显示优先事项和可选置顶，再显示以下日期分组；
  // 空日期分组由 appendSection 跳过，但固定返回顺序，避免跨周、跨月时改变位置。
  return [...groups, history];
}
export function markSidebarThreadReadLocally(id, value = getSidebar()) {
  if (!value || typeof id !== "string" || !id) return false;
  let changed = false;
  const parents = new Set((value.unreadSideThreads || []).filter(item => item.id === id).map(item => item.parentThreadId));
  if (Array.isArray(value.unreadSideThreads)) {
    const before = value.unreadSideThreads.length;
    value.unreadSideThreads = value.unreadSideThreads.filter(item => item.id !== id);
    if (value.unreadSideThreads.length !== before) changed = true;
  }
  const update = item => {
    // 用户要求读完侧边后消除所属主会话的蓝点；同一父会话还有其它未读侧边时继续保留。
    if (item && parents.has(item.id) && item.sideThreadAttention) {
      const nextUnread = value.unreadSideThreads.some(side => side.parentThreadId === item.id);
      if (item.sideThreadAttention.unread !== nextUnread) changed = true;
      item.sideThreadAttention = { ...item.sideThreadAttention, unread: nextUnread };
    }
    if (!item || item.id !== id) return;
    if (item.hasUnreadTurn === true) changed = true;
    item.hasUnreadTurn = false;
    if (item.priority?.attentionState === "unread") {
      changed = true;
      item.priority = { ...item.priority, attentionState: item.priority.active === true ? "active" : "idle" };
    }
  };
  value.recent.forEach(update);
  value.pinnedThreads.forEach(update);
  value.projects.forEach(project => project.threads.forEach(update));
  return changed;
}
// 用户要求（OPT-017）：主会话“标记为未读”成功后即时在本地侧栏生效：
// 置 hasUnreadTurn=true、从可清除名单移出、自动加入优先事项队头并清除残留的已读刷新抑制。
export function markSidebarThreadUnreadLocally(id, value = getSidebar()) {
  if (!value || typeof id !== "string" || !id) return false;
  cancelSidebarReadSuppression(id);
  let changed = false;
  const update = item => {
    if (!item || item.id !== id) return;
    if (item.hasUnreadTurn !== true) changed = true;
    item.hasUnreadTurn = true;
    const currentAttention = item.priority?.attentionState;
    if (!currentAttention || currentAttention === "idle") {
      changed = true;
      item.priority = { ...(item.priority || {}), attentionState: "unread" };
    }
  };
  value.recent?.forEach(update);
  value.pinnedThreads?.forEach(update);
  value.projects?.forEach(project => project.threads?.forEach(update));
  if (Array.isArray(value.recentPriorityClearableIds)) {
    const nextClearable = value.recentPriorityClearableIds.filter(itemId => itemId !== id);
    if (nextClearable.length !== value.recentPriorityClearableIds.length) {
      value.recentPriorityClearableIds = nextClearable;
      changed = true;
    }
  }
  if (Array.isArray(value.recentPriorityIds) && !value.recentPriorityIds.includes(id)) {
    value.recentPriorityIds = [id, ...value.recentPriorityIds];
    changed = true;
  }
  if (changed && value === getSidebar()) invalidatePendingSidebarReads();
  return changed;
}
// 用户要求（OPT-017）：发送、编辑重发、目标发送、失败轮重试、队列引导/恢复及慢回执结案时，
// 统一解除手动未读保护并清除本地面板/侧栏未读蓝点。
export function clearThreadUnreadAfterSend(id, { scope = null, pane = null, onChanged = null } = {}) {
  if (typeof id !== "string" || !id) return false;
  clearManualUnreadHold(id, scope);
  const paneCleared = pane?.markThreadReadLocally?.({ threadId: id }) === true;
  const sidebarCleared = markSidebarThreadReadLocally(id) === true;
  if (sidebarCleared) invalidatePendingSidebarReads();
  if (paneCleared || sidebarCleared) onChanged?.();
  return paneCleared || sidebarCleared;
}
export function sidebarAttentionState(item) {
  return sessionAttentionState(item);
}
export function sidebarScheduledLabel(item) {
  return sessionScheduledLabel(item);
}
export function sidebarWaitingLabel(item) {
  return sessionWaitingLabel(item);
}
