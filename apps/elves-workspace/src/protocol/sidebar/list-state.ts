// 侧栏列表状态：本地已读、未读角标计时、侧栏读取请求与折叠分组。

import { normalizeBackgroundTasks } from "../../../../../assets/harness/background-tasks.js";
import { getSidebar } from "../core/state";
import { normalizeUnixTimestampMs } from "../../../../../assets/harness/format.js";
import { antigravityThreadId, claudeThreadId } from "../session/capabilities";
import { sessionAttentionState, sessionScheduledLabel, sessionWaitingLabel } from "../../../../../assets/harness/session-status.js";

export let collapsed: any = new Set<any>(),
  search: any = "";
export function setSearch(value?: any): any {
  return (search = value);
}
export let sidebarVersion: any = 0;
export function setSidebarVersion(value?: any): any {
  return (sidebarVersion = value);
}
export const projectVisibleThreadCounts = new Map<any, any>();
export const collapsedSidebarSections = new Set<any>();
export let recentLimit: any = 40;
export function setRecentLimit(value?: any): any {
  return (recentLimit = value);
}
// Marking a thread read must not turn a selection-only refresh into a list reorder.
export const sidebarReadRefreshSuppressions: any = new Set<any>();
// 用户要求（2026-12-10）：Codex / Claude / Antigravity 三端主会话已读统一保留 5 秒防重复刷新；
// 记录 5 秒窗口内被抑制刷新的优先事项会话 ID，待保护期下沉或 5 秒到期时再按需后台补拉一次侧栏解锁“移出分组”。
export const sidebarDeferredReadRefreshIds = new Set<any>();
// 用户要求（OPT-017）：对当前打开会话手动“标记为未读”后留在当前页并保持未读蓝点，
// 按 authScope + threadId 登记视图保护，抑制 loadSidebar/reload/切回前台/回底等被动自动已读反冲；
// 仅在切离该会话、再次主动点击该侧栏行、发新消息、右键“标记为已读”或切换授权时解除。
const manualUnreadHolds = new Set<any>();
// 用户要求：对齐线上效果，协议规则以旧模块为准；导出已读 5 秒防重复刷新常量与键函数供 sidebarStore 委托复用。
export const SIDEBAR_READ_SUPPRESSION_WINDOW_MS = 5_000;
export function manualUnreadHoldKey(id?: any, scope: any = null): any {
  return typeof id === "string" && id ? `${scope || "default"}:${id}` : "";
}
export function holdManualUnread(id?: any, scope: any = null): any {
  const key: any = manualUnreadHoldKey(id, scope);
  if (key) manualUnreadHolds.add(key);
}
export function clearManualUnreadHold(id?: any, scope: any = null): any {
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
export function isManualUnreadHeld(id?: any, scope: any = null): any {
  const key: any = manualUnreadHoldKey(id, scope);
  return Boolean(key && manualUnreadHolds.has(key));
}
export function clearAllManualUnreadHolds(): any {
  manualUnreadHolds.clear();
}
// 共用 5 秒已读防重复刷新窗口：供正文自动已读（user-content.js）与右键“标记为已读”（actions.js）复用。
export function beginSidebarReadSuppression(id?: any, { isCurrentScope, onDeferredReload }: any = {}): any {
  const tokens: any = sidebarReadRefreshSuppressions._tokens || (sidebarReadRefreshSuppressions._tokens = new Map<any, any>());
  const timers: any = sidebarReadRefreshSuppressions._timers || (sidebarReadRefreshSuppressions._timers = new Map<any, any>());
  const prevTimer: any = timers.get(id);
  if (prevTimer !== undefined) clearTimeout(prevTimer);
  const token = (tokens.get(id) || 0) + 1;
  tokens.set(id, token);
  sidebarReadRefreshSuppressions.add(id);
  const timer: any = setTimeout(() => {
    if (tokens.get(id) !== token) return;
    tokens.delete(id);
    timers.delete(id);
    sidebarReadRefreshSuppressions.delete(id);
    const hadDeferred: any = sidebarDeferredReadRefreshIds.delete(id);
    if (!hadDeferred || (typeof isCurrentScope === "function" && !isCurrentScope()) || (typeof document !== "undefined" && document.hidden)) return;
    const currentSidebar: any = getSidebar() ?? null;
    const inPriority: any = Array.isArray(currentSidebar?.recentPriorityIds) && currentSidebar.recentPriorityIds.includes(id);
    const alreadyClearable: any = Array.isArray(currentSidebar?.recentPriorityClearableIds) && currentSidebar.recentPriorityClearableIds.includes(id);
    if (inPriority && !alreadyClearable) onDeferredReload?.();
  }, SIDEBAR_READ_SUPPRESSION_WINDOW_MS);
  timers.set(id, timer);
  return token;
}
export function cancelSidebarReadSuppression(id?: any, token: any = null): any {
  const tokens: any = sidebarReadRefreshSuppressions._tokens;
  if (token !== null && tokens?.get(id) !== token) return;
  const timers: any = sidebarReadRefreshSuppressions._timers;
  const timer: any = timers?.get(id);
  if (timer !== undefined) {
    clearTimeout(timer);
    timers.delete(id);
  }
  tokens?.delete(id);
  sidebarReadRefreshSuppressions.delete(id);
  sidebarDeferredReadRefreshIds.delete(id);
}
export function markSidebarPriorityDeferredReadRefresh(id?: any, token?: any): any {
  if (sidebarReadRefreshSuppressions._tokens?.get(id) !== token) return;
  const currentSidebar: any = getSidebar() ?? null;
  const inPriority: any = Array.isArray(currentSidebar?.recentPriorityIds) && currentSidebar.recentPriorityIds.includes(id);
  const alreadyClearable: any = Array.isArray(currentSidebar?.recentPriorityClearableIds) && currentSidebar.recentPriorityClearableIds.includes(id);
  if (inPriority && !alreadyClearable) sidebarDeferredReadRefreshIds.add(id);
}
// 5 秒已读抑制窗口到期且仍缺服务端 recentPriorityClearableIds 时，发起一次静默后台侧栏补拉。
export function createDeferredSidebarReload(loadSidebar?: any): any {
  return () => {
    void loadSidebar(null, { fresh: true, resourcePriority: "background" }).catch(() => {});
  };
}
// 共用已读抑制令牌生命周期协调器：先登记 5 秒防重复刷新令牌并挂接延迟补拉，执行 markRead；
// 异常时取消抑制（交由 onError 处理或原样重抛），成功且仍在原授权 scope 时执行 onApplied(suppressionToken)。
export async function runWithSidebarReadSuppression(
  id?: any,
  { isCurrentScope, loadSidebar, onDeferredReload = null, run, onApplied, onError = null }: any = {},
): Promise<any> {
  const suppressionToken: any = beginSidebarReadSuppression(id, {
    isCurrentScope,
    onDeferredReload: onDeferredReload || (loadSidebar ? createDeferredSidebarReload(loadSidebar) : null),
  });
  try {
    await run();
  } catch (error: any) {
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
export const sidebarClearableRetryState: any = { timer: null, attempts: 0 };
export function cancelSidebarClearableRetry(): any {
  if (sidebarClearableRetryState.timer != null) {
    clearTimeout(sidebarClearableRetryState.timer);
    sidebarClearableRetryState.timer = null;
  }
  sidebarClearableRetryState.attempts = 0;
}
// 本端发起 clearRecentPriority 前预先按请求 ID（兼容旧服务按 priorityRevision）短时抑制自身广播回声，
// 避免 WS 推送早于 HTTP 回执到达或在回执后 1.2 秒再次触发无意义的第三次全量 /api/read/sidebar；
// 其他标签页、其他设备或更新代次仍照常刷新。
export const sidebarPriorityRefreshSuppressions = new Map<any, any>();
export let sidebarFilterDeviceId: any = null;
export function setSidebarFilterDeviceId(value?: any): any {
  return (sidebarFilterDeviceId = value);
}
export let sidebarRequest: any = null;
export function setSidebarRequest(value?: any): any {
  return (sidebarRequest = value);
}
// 本地未读/已读状态变更时递增版本并中止更早发起的在途侧栏请求，防止慢响应旧快照整棵覆盖刚更新的蓝点与优先事项。
export function invalidatePendingSidebarReads(): any {
  ++sidebarVersion;
  if (sidebarRequest) {
    sidebarRequest.controller?.abort?.();
    sidebarRequest = null;
  }
}
// OPT-026：只裁剪侧栏投影。优先按项目 ID 匹配，缺少 ID 的缓存行按原项目成员匹配，不按 cwd 扩大范围。
export function visibleProjectThreads(groups: readonly { id: string; threads?: readonly { id: string }[] }[], removedIds: readonly string[]) {
  const removed = new Set(removedIds);
  const members = new Set<string>();
  for (const group of groups) {
    if (removed.has(group.id)) for (const thread of group.threads ?? []) members.add(thread.id);
  }
  return (row: { id: string; projectId?: string | null }) => (row.projectId ? !removed.has(row.projectId) : !members.has(row.id));
}

export function mergeIncompleteSidebar(previous?: any, current?: any): any {
  if (current.complete !== false || current.nativeBridge !== "harness" || previous?.nativeBridge !== "harness") return current;
  // 服务首批目录不完整时继续展示同一后端的已知会话；新数据优先，
  // 完整目录返回后整体核对，不能把部分结果当作删除证据；置顶目录独立判断完整性。
  const freshIds = new Set<any>(
    [...current.recent, ...current.pinnedThreads, ...current.projects.flatMap((project: any) => project.threads)].map((item: any) => item.id),
  );
  const oldProjects = new Map<any, any>(previous.projects.map((project: any) => [project.id, project]));
  const projectIds = new Set<any>(current.projects.map((project: any) => project.id));
  const visible = visibleProjectThreads(previous.projects, current.removedProjectIds ?? []);
  // 用户要求服务模式与桌面置顶一致：原生置顶已完整时立即接受取消，不能被未完成的最近分页补回。
  const completePins = current.pinnedThreadsComplete === true;
  const pinnedIds = new Set<any>(current.pinnedThreads.map((item: any) => item.id));
  const mergeRows = (old?: any, fresh?: any) =>
    [...fresh, ...old.filter((item: any) => visible(item) && !freshIds.has(item.id) && !claudeThreadId(item.id) && !antigravityThreadId(item.id))]
      .map((item: any) => (item.projectId && !projectIds.has(item.projectId) ? { ...item, projectId: null } : item))
      .map((item: any) => (completePins ? { ...item, pinned: pinnedIds.has(item.id) } : item));
  const oldRecent: any = completePins
    ? [...new Map<any, any>([...previous.pinnedThreads, ...previous.recent].map((item: any) => [item.id, item])).values()]
    : previous.recent;
  return {
    ...current,
    recent: mergeRows(oldRecent, current.recent),
    pinnedThreads: completePins ? current.pinnedThreads : mergeRows(previous.pinnedThreads, current.pinnedThreads),
    // 项目目录始终完整，只有会话分页未完成；不能把旧服务合成的工作目录补回项目列表。
    projects: current.projects.map((project: any) => ({
      ...project,
      threads: mergeRows(oldProjects.get(project.id)?.threads || [], project.threads),
    })),
  };
}
function forEachSidebarThread(value?: any, callback?: any): any {
  if (!value) return;
  for (const item of [...(value.recent || []), ...(value.pinnedThreads || [])]) callback(item);
  for (const project of value.projects || []) for (const item of project.threads || []) callback(item);
}
function updateSidebarThread(id?: any, callback?: any): any {
  if (!getSidebar() || typeof id !== "string" || !id) return false;
  let changed: any = false;
  forEachSidebarThread(getSidebar(), (item: any) => {
    if (item.id !== id) return;
    changed = callback(item) || changed;
  });
  return changed;
}
export function applySidebarThreadOwnership(detail?: any): any {
  if (typeof detail?.externalWriter !== "boolean") return false;
  const changed: any = updateSidebarThread(detail.id, (item: any) => {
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
export function normalizeRateLimitText(raw?: any): any {
  return String(raw ?? "")
    .toLowerCase()
    .replace(/[-_\s]+/gu, " ")
    .trim();
}

function parseOutcomeHttpCodeValue(value?: any): any {
  const num: any = typeof value === "number" ? value : typeof value === "string" && /^\s*\d{3}\s*$/u.test(value) ? Number(value.trim()) : NaN;
  return Number.isInteger(num) && num >= 400 && num <= 599 ? num : null;
}

function parseOutcomeHttpCodeFromText(raw?: any, depth: any = 0): any {
  if (depth >= 3 || typeof raw !== "string") return null;
  const trimmed: any = raw.trim();
  if (!trimmed) return null;
  const apiPrefixMatch: any = /^api error:\s*(\d+)/i.exec(trimmed);
  if (apiPrefixMatch) {
    const code: any = parseOutcomeHttpCodeValue(apiPrefixMatch[1]);
    if (code != null) return code;
  }
  const start: any = trimmed.indexOf("{");
  if (start >= 0) {
    try {
      const parsed: any = JSON.parse(trimmed.slice(start));
      const code: any = extractOutcomeHttpCodeInner(parsed, depth + 1);
      if (code != null) return code;
    } catch {
      // 非 JSON 片段忽略，按普通文本处理。
    }
  }
  return null;
}

function extractOutcomeHttpCodeInner(error?: any, depth: any = 0): any {
  if (depth >= 3 || error == null) return null;
  if (typeof error === "string") return parseOutcomeHttpCodeFromText(error, depth);
  if (typeof error !== "object") return null;
  const localFallback = error.statusCodeSource === "localFallback";
  // 与后端 `service_history::extract_error_http_status_inner` 保持同构：
  // 本地兜底状态码不得当作真实上游 HTTP 码，仅允许读取显式 upstreamStatusCode 或继续解包内层原文。
  const candidates: any = localFallback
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
    const code: any = parseOutcomeHttpCodeValue(candidate);
    if (code == null) continue;
    // 424（BACKEND_AUTH_REQUIRED_STATUS）是 Elves 本地隔离码，不是真实上游 HTTP 状态码。
    if (field !== "upstreamStatusCode" && code === BACKEND_AUTH_REQUIRED_STATUS) continue;
    return code;
  }
  for (const text of [error.nativeMessage, error.message, error.error?.message]) {
    if (typeof text !== "string") continue;
    const code: any = parseOutcomeHttpCodeFromText(text, depth);
    if (code != null) return code;
  }
  return null;
}

function parseOutcomeHttpCode(error?: any): any {
  return extractOutcomeHttpCodeInner(error, 0);
}

// 按 JSON 字段边界逐段提取可分类文本（仅收集字符串值及 Codex 变体键，不将无关对象键名或相邻字段拼成一整串），
// 避免如 `{"account_id":"1","code":"rate_limit_exceeded","hint":"see credits page"}` 跨字段误命中账户余额排除词。
function collectErrorTextSegments(value?: any, depth?: any, out?: any, seen?: any): any {
  if (depth >= MAX_ERROR_TEXT_DEPTH || value == null) return;
  if (typeof value === "string") {
    const trimmed: any = value.trim();
    if (!trimmed) return;
    if (depth + 1 < MAX_ERROR_TEXT_DEPTH) {
      const start: any = trimmed.indexOf("{");
      if (start >= 0) {
        try {
          const parsed: any = JSON.parse(trimmed.slice(start));
          if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
            const prefix: any = trimmed.slice(0, start).trim();
            if (prefix) {
              const normalizedPrefix: any = normalizeRateLimitText(prefix);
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
    const normalized: any = normalizeRateLimitText(trimmed);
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
        const normalized: any = normalizeRateLimitText(variantKey);
        if (normalized) out.push(normalized);
      }
    }
    collectErrorTextSegments(val, depth + 1, out, seen);
  }
}

function isOutcomeRateLimitError(error?: any): any {
  if (
    error?.backendAuthRequired === true ||
    parseOutcomeHttpCodeValue(error?.statusCode) === BACKEND_AUTH_REQUIRED_STATUS ||
    parseOutcomeHttpCodeValue(error?.code) === BACKEND_AUTH_REQUIRED_STATUS
  ) {
    return false;
  }
  const httpCode: any = parseOutcomeHttpCode(error);
  if ([400, 401, 402, 403].includes(httpCode)) {
    return false;
  }
  const segments: any = [];
  collectErrorTextSegments(error, 0, segments, new WeakSet<any>());
  if (segments.some((segment: any) => BILLING_EXCLUSION_PHRASES.some((phrase: any) => segment.includes(phrase)))) {
    return false;
  }
  return httpCode === 429 || segments.some((segment: any) => RATE_LIMIT_SIGNAL_PHRASES.some((phrase: any) => segment.includes(phrase)));
}

export function normalizeTurnOutcome(turn?: any): any {
  const rawStatus: any = typeof turn?.status === "string" ? turn.status : "completed";
  const interrupted: any = ["interrupted", "cancelled", "canceled"].includes(rawStatus);
  const hasError: any =
    turn?.error != null &&
    turn.error !== false &&
    (typeof turn.error !== "string" || turn.error.trim().length > 0) &&
    (typeof turn.error !== "object" || Object.keys(turn.error).length > 0);
  const status: any = interrupted ? "interrupted" : hasError ? "failed" : rawStatus;
  // 与后端 service_history::latest_turn_outcome / is_rate_limit_error 保持 1:1 镜像：
  // 中断轮保持 interrupted，避免重启提示误挂红三角；限流识别采用统一规范词典与逐字段文本提取，
  // 排除计费/余额/鉴权错与本地兜底码，避免跨 JSON 字段误排及实时/刷新文案跳变。
  const kind: any = interrupted
    ? "interrupted"
    : status === "failed"
      ? hasError && isOutcomeRateLimitError(turn.error)
        ? "rateLimit"
        : "failed"
      : "completed";
  return {
    turnId: typeof turn?.id === "string" ? turn.id : null,
    status,
    kind,
    error: hasError ? turn.error : null,
    ...(Number.isFinite(turn?.completedAtMs) ? { completedAtMs: turn.completedAtMs } : {}),
  };
}
export function applySidebarThreadOutcome(id?: any, turn?: any, { unread = false }: any = {}): any {
  return updateSidebarThread(id, (item: any) => {
    const next: any = normalizeTurnOutcome(turn);
    const previous: any = item.lastTurnOutcome;
    const previousPriority: any = item.priority;
    const previousUnread = item.hasUnreadTurn === true;
    const previousStatus: any = item.status;
    item.lastTurnOutcome = next;
    item.status = turn?.status || item.status;
    // 用户要求完成事件先结束执行态，再按阅读位置决定未读态；展示层只能得到一个互斥状态，
    // 避免旧的 priority.active 与本次完成产生的蓝点同时落到同一个会话节点。
    const nextUnread: any = unread && ["completed", "failed", "interrupted"].includes(next.status) ? true : item.hasUnreadTurn === true;
    item.hasUnreadTurn = nextUnread;
    const failed: any = next.status === "failed" || ["failed", "rateLimit"].includes(next.kind);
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
export function applySidebarThreadStarted(id?: any, turn?: any): any {
  return updateSidebarThread(id, (item: any) => {
    const turnId: any = typeof turn?.id === "string" ? turn.id : null;
    // Codex App 的终态投影不能被迟到的同一轮 turn/started 复活；原生事件重放时保留完成结果。
    if (turnId && item.lastTurnOutcome?.turnId === turnId && ["completed", "failed", "interrupted"].includes(item.lastTurnOutcome.status)) return false;
    const previous: any = item.lastTurnOutcome;
    const status: any = turn?.status || { type: "active" };
    const changed: any =
      previous != null || item.hasUnreadTurn === true || item.priority?.active !== true || JSON.stringify(item.status) !== JSON.stringify(status);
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
export function applySidebarThreadStatus(id?: any, status?: any, { unread = false }: any = {}): any {
  const raw: any = status?.status || status;
  const statusType: any = typeof raw === "string" ? raw : raw?.type;
  if (!["active", "inProgress", "running", "idle", "completed", "failed", "interrupted", "waiting", "pending"].includes(statusType)) return false;
  const isActive: any = ["active", "inProgress", "running"].includes(statusType);
  return updateSidebarThread(id, (item: any) => {
    const previousAttention: any = sessionAttentionState(item);
    const previousStatus: any = item.status;
    const previousActive: any = item.priority?.active;
    const previousUnread = item.hasUnreadTurn === true;
    const nextUnread: any = unread ? true : previousUnread;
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
    const nextAttention: any = sessionAttentionState(item);
    return (
      previousUnread !== nextUnread ||
      previousActive !== isActive ||
      previousAttention !== nextAttention ||
      JSON.stringify(previousStatus) !== JSON.stringify(item.status)
    );
  });
}
export function applySidebarThreadReadState(id?: any, readState?: any): any {
  if (!readState || typeof readState !== "object" || !Object.hasOwn(readState, "firstUnread")) return false;
  const unread = readState.firstUnread !== null;
  return updateSidebarThread(id, (item: any) => {
    const previousPriority: any = item.priority;
    const changed: any = item.hasUnreadTurn !== unread || JSON.stringify(item.readState) !== JSON.stringify(readState);
    item.readState = readState;
    item.hasUnreadTurn = unread;
    if (item.priority && ["idle", "unread"].includes(item.priority.attentionState)) {
      item.priority = { ...item.priority, attentionState: item.priority.active === true ? "active" : unread ? "unread" : "idle" };
    }
    return changed || JSON.stringify(previousPriority) !== JSON.stringify(item.priority);
  });
}
export function applySidebarThreadTitle(id?: any, title?: any): any {
  if (typeof title !== "string") return false;
  return updateSidebarThread(id, (item: any) => {
    if (item.title === title) return false;
    item.title = title;
    return true;
  });
}
// 按 6072e9be6 恢复（LP-0338）：旧位置 assets/harness/features/sidebar/list-state.js:534-545；
// 复用 normalizeBackgroundTasks 标准化签名：既过滤 elapsedMs 跳动，又消除 undefined -> [] 的多余全侧栏重绘，
// 同时确保旧 backgroundTasks 摘要被空列表撤下或任务增减/ambient 变更时准确刷新。
export function computeBackgroundTasksSignature(list?: any, summary?: any): string {
  return JSON.stringify(normalizeBackgroundTasks(list, summary).map((task: any) => [task.id, task.count ?? null]));
}
export function applySidebarThreadBackgroundTasks(id?: any, items?: any): any {
  if (!Array.isArray(items)) return false;
  const nextSig: any = computeBackgroundTasksSignature(items, "");
  return updateSidebarThread(id, (item: any) => {
    const previousSig: any = computeBackgroundTasksSignature(item.backgroundTaskItems, item.backgroundTasks);
    item.backgroundTaskItems = items;
    return previousSig !== nextSig;
  });
}
// 跟踪各侧边会话的活跃待派发队列状态，供主会话聚合 sideThreadAttention.activeQueue（按设备切换清空）。
export const sidebarSideActiveQueues = new Map<any, any>();
// 与三端后端 has_active_queue 口径一致：存在正在派发（sending）或整队未暂停且队头为待自动派发排队消息时返回 true；
// 手动暂停、系统暂停或送达待核对均不视为活跃队列。
export function sidebarActiveQueueFromSnapshot(snapshot?: any): any {
  const messages: any = Array.isArray(snapshot?.queuedMessages) ? snapshot.queuedMessages : [];
  if (!messages.length) return false;
  if (messages.some((message: any) => message?.submission?.status === "sending")) return true;
  if (snapshot?.queuePaused === true) return false;
  const head: any = messages[0];
  return (
    !!head &&
    head.paused !== true &&
    head.manualPaused !== true &&
    head.remoteDeliveryState !== "outcome-unknown" &&
    head.submission?.status !== "outcome-unknown"
  );
}
export function applySidebarThreadQueue(id?: any, snapshot?: any): any {
  if (!getSidebar() || typeof id !== "string" || !id || !Array.isArray(snapshot?.queuedMessages)) return false;
  const nextActive: any = sidebarActiveQueueFromSnapshot(snapshot);
  const directChanged: any = updateSidebarThread(id, (item: any) => {
    const previous = item.hasActiveQueue === true;
    item.hasActiveQueue = nextActive;
    return previous !== nextActive;
  });
  const parentId: any = getSidebar().sideThreadParents?.[id];
  if (typeof parentId === "string" && parentId && parentId !== id) {
    if (nextActive) sidebarSideActiveQueues.set(id, true);
    else sidebarSideActiveQueues.delete(id);
    const parentHasActiveQueue: any = Object.entries(getSidebar().sideThreadParents || {}).some(
      ([sideId, ownerId]: any) => ownerId === parentId && sidebarSideActiveQueues.get(sideId) === true,
    );
    const parentChanged: any = updateSidebarThread(parentId, (item: any) => {
      const previous = item.sideThreadAttention?.activeQueue === true;
      if (previous === parentHasActiveQueue) return false;
      item.sideThreadAttention = { ...(item.sideThreadAttention || {}), activeQueue: parentHasActiveQueue };
      return true;
    });
    return directChanged || parentChanged;
  }
  return directChanged;
}
export let clientUnreadBadgeTimer: any = null,
  clientUnreadBadgeRequest: any = null;
export function setClientUnreadBadgeTimer(value?: any): any {
  return (clientUnreadBadgeTimer = value);
}
export function setClientUnreadBadgeRequest(value?: any): any {
  return (clientUnreadBadgeRequest = value);
}
export function sidebarThreadActive(item?: any): any {
  const status: any = item?.status?.status || item?.status;
  const type: any = typeof status === "string" ? status : status?.type;
  return (
    item?.sideThreadAttention?.active === true ||
    (typeof item?.priority?.active === "boolean" ? item.priority.active : type === "active" || type === "inProgress")
  );
}
// 用户要求：对齐线上效果，协议规则以旧模块为准；抽取已读刷新抑制行投影纯函数，供 list.ts 与 sidebarStore 共享唯一真源。
export function applySidebarReadSuppressionToItems(items?: any, suppressedIds?: any): any {
  const list: any = Array.isArray(items) ? items : [];
  if (!suppressedIds) return [...list];
  const hasId = (id: any) => (typeof suppressedIds.has === "function" ? suppressedIds.has(id) : Object.hasOwn(suppressedIds, id));
  return list.map((item: any) => {
    if (!item || !hasId(item.id)) return item;
    const priority: any =
      item.priority?.attentionState === "unread" ? { ...item.priority, attentionState: item.priority.active === true ? "active" : "idle" } : item.priority;
    return {
      ...item,
      hasUnreadTurn: false,
      ...(Object.hasOwn(item, "unread") ? { unread: false } : {}),
      ...(priority ? { priority } : {}),
    };
  });
}

// 用户要求：对齐线上效果，协议规则以旧模块为准；抽取主侧栏线程识别纯函数，供 clientUnreadThreadCount 与 sidebarStore 共享唯一真源。
export function isMainSidebarThreadItem(item?: any, sideIds: any = null): any {
  if (!item?.id) return false;
  if (item.archived === true) return false;
  if (sideIds && typeof sideIds.has === "function" && sideIds.has(item.id)) return false;
  if (item.parentThreadId && item.parentThreadId !== item.id) return false;
  if (item.threadSource === "subagent" || item.source?.subAgent || item.source?.subagent) return false;
  return true;
}

export function clientUnreadThreadCount(value?: any): any {
  const unread = new Set<any>(),
    sideIds = new Set<any>(value?.sideThreadIds || []);
  // 用户要求角标与会话栏实际未读数量一致：执行中的会话即使保留未读标记也不计入；
  // 最近、项目、置顶重复出现仍只算 1，侧边子会话/子代理不单独增加任务栏数字。
  for (const item of [...(value?.recent || []), ...(value?.pinnedThreads || []), ...(value?.projects || []).flatMap((project: any) => project.threads || [])]) {
    if (!isMainSidebarThreadItem(item, sideIds)) continue;
    const attention: any = sidebarAttentionState(item);
    // 明确的 hasUnreadTurn=false 是已读抑制，不能被尚未同步的旧 priority 未读标记重新计入。
    const hasUnread: any = typeof item.hasUnreadTurn === "boolean" ? item.hasUnreadTurn : attention === "unread";
    if (hasUnread && ["unread", "error"].includes(attention)) unread.add(item.id);
  }
  return unread.size;
}
// 用户要求最近视图按优先事项、可选置顶、今天、昨天、前天、近四个星期日历日和历史分组。
export function sidebarUpdatedAt(item?: any): any {
  // 用户要求区分桌面浏览与真实活动：打开/恢复旧会话可能更新 updatedAt，
  // 排序和日期分组须优先使用原生 recencyAt；仅旧数据缺失时回退。与服务目录的 recency_at 分页保持一致。
  return normalizeUnixTimestampMs(item.recencyAt, 0) || normalizeUnixTimestampMs(item.updatedAt, 0) || normalizeUnixTimestampMs(item.createdAt, 0);
}
export function sidebarRecentDateGroups(items?: any, now: any = Date.now()): any {
  const today = new Date(now);
  today.setHours(0, 0, 0, 0);
  const starts: any = Array.from({ length: 7 }, (_?: any, offset?: any) => {
    const date = new Date(today);
    date.setDate(date.getDate() - offset);
    return date;
  });
  const weekdays: any = ["日", "一", "二", "三", "四", "五", "六"];
  const labels: any = ["今天", "昨天", "前天", ...starts.slice(3).map((date: any) => `星期${weekdays[date.getDay()]}`)];
  const groups: any = labels.map((label?: any, index?: any) => ({
    key: index < 3 ? ["today", "yesterday", "before-yesterday"][index] : `weekday-${index}`,
    label,
    items: [],
  }));
  const history: any = { key: "history", label: "历史", items: [] };
  for (const item of Array.isArray(items) ? items : []) {
    const timestamp: any = sidebarUpdatedAt(item);
    const index: any = starts.findIndex(
      (start?: any, offset?: any) => timestamp >= start.getTime() && (offset === 0 || timestamp < starts[offset - 1].getTime()),
    );
    (index >= 0 ? groups[index] : history).items.push(item);
  }
  // 用户要求最近会话先显示优先事项和可选置顶，再显示以下日期分组；
  // 空日期分组由 appendSection 跳过，但固定返回顺序，避免跨周、跨月时改变位置。
  return [...groups, history];
}
// 用户要求（2026-12-23）：优先事项分组内会话只要已读且满足空闲/无异常/无待处理条件即可立即移出分组，
// 不再受排序保护期或 5 秒已读抑制补拉延迟限制；以下纯函数对齐 crates/elves-harness/src/recent_priority.rs::clearable。
export function appendClearablePriorityId(clearableIds: any, threadId: any): any {
  const list = Array.isArray(clearableIds) ? clearableIds : [];
  if (typeof threadId !== "string" || !threadId || list.includes(threadId)) return list;
  return [...list, threadId];
}

export function isLocalPriorityThreadClearable(
  item: any,
  sidebar: any = null,
  options: { readonly allowError?: boolean; readonly requireError?: boolean } = {},
): boolean {
  const allowError = options.allowError === true;
  const requireError = options.requireError === true;
  if (!item || typeof item.id !== "string" || !item.id) return false;
  if (sidebar?.statusAuthoritative === false) return false;
  if (item.statusUnverified === true || item.archived === true || item.ephemeral === true || item.serviceSide === true) return false;
  if (typeof item.parentThreadId === "string" && item.parentThreadId && item.parentThreadId !== item.id) return false;
  if (item.attachedToThreadId != null || item.threadSource === "subagent" || item.source?.subAgent != null || item.source?.subagent != null) return false;
  if (item.priority?.eligible === false) return false;
  const hasError =
    item.priority?.attentionState === "error" ||
    item.priority?.error === true ||
    item.lastTurnOutcome?.kind === "failed" ||
    item.lastTurnOutcome?.kind === "rateLimit" ||
    item.lastTurnOutcome?.status === "failed" ||
    item.sideThreadAttention?.error === true;
  if (requireError && !hasError) return false;
  if (hasError && !allowError) return false;
  // 用户要求：优先事项分组统一清除按钮与右键“移出分组”均允许移出异常状态的会话（allowError=true），
  // 即使异常轮伴随未读或前端实时失败状态（status="failed"）；仅运行中、等待审批/回复/未知等待、活跃队列与非异常未读阻断。
  const errorAllowed = allowError && hasError;
  const rawStatus = item.status && typeof item.status === "object" && item.status.status ? item.status.status : item.status;
  const statusType = typeof rawStatus === "string" ? rawStatus : rawStatus?.type;
  if (statusType !== "idle" && statusType !== "notLoaded" && !(errorAllowed && statusType === "failed")) return false;
  const unread = typeof item.hasUnreadTurn === "boolean" ? item.hasUnreadTurn : typeof item.unread === "boolean" ? item.unread : null;
  if (!errorAllowed && unread !== false) return false;
  if (item.requestsKnown === false) return false;
  const side = item.sideThreadAttention;
  const own = item.priority?.attentionState;
  const statusObj = rawStatus && typeof rawStatus === "object" ? rawStatus : null;
  const waiting =
    own === "waiting" ||
    own === "approval" ||
    own === "reply" ||
    side?.waiting === true ||
    side?.approval === true ||
    side?.reply === true ||
    side?.waitingUnknown === true ||
    (Array.isArray(item.requests) && item.requests.length > 0) ||
    statusObj?.waitingForApproval === true ||
    statusObj?.waitingForInput === true ||
    (Array.isArray(statusObj?.activeFlags) && statusObj.activeFlags.some((flag: any) => flag === "waitingOnApproval" || flag === "waitingOnUserInput"));
  const active = own === "active" || item.priority?.active === true || item.running === true || side?.active === true;
  const sideUnread = own === "unread" || side?.unread === true;
  if (waiting || active || (!errorAllowed && sideUnread)) return false;
  if (item.hasActiveQueue === true || side?.activeQueue === true) return false;
  const isClaudeOrAgy = item.backend === "claude" || item.backend === "antigravity" || claudeThreadId(item.id) || antigravityThreadId(item.id);
  if (!isClaudeOrAgy && sidebar?.sideThreadsComplete === false) return false;
  return true;
}

export function isLocalPriorityClearableInSidebar(
  id: any,
  value: any,
  options: { readonly allowError?: boolean; readonly requireError?: boolean } = {},
): boolean {
  if (!value || typeof id !== "string" || !id || value.statusAuthoritative === false) return false;
  const lists = [value.recent ?? value.threads, value.pinnedThreads ?? value.pinned];
  let matched = false;
  for (const list of lists) {
    if (!Array.isArray(list)) continue;
    for (const item of list) {
      if (!item || item.id !== id) continue;
      matched = true;
      if (!isLocalPriorityThreadClearable(item, value, options)) return false;
    }
  }
  if (!matched) {
    for (const project of value.projects || []) {
      for (const item of project?.threads || []) {
        if (!item || item.id !== id) continue;
        matched = true;
        if (!isLocalPriorityThreadClearable(item, value, options)) return false;
      }
    }
  }
  return matched;
}

export function markSidebarThreadReadLocally(id?: any, value: any = getSidebar()): any {
  if (!value || typeof id !== "string" || !id) return false;
  let changed: any = false;
  const parents = new Set<any>((value.unreadSideThreads || []).filter((item: any) => item.id === id).map((item: any) => item.parentThreadId));
  if (Array.isArray(value.unreadSideThreads)) {
    const before: any = value.unreadSideThreads.length;
    value.unreadSideThreads = value.unreadSideThreads.filter((item: any) => item.id !== id);
    if (value.unreadSideThreads.length !== before) changed = true;
  }
  const update = (item: any) => {
    // 用户要求读完侧边后消除所属主会话的蓝点；同一父会话还有其它未读侧边时继续保留。
    if (item && parents.has(item.id) && item.sideThreadAttention) {
      const nextUnread: any = value.unreadSideThreads.some((side: any) => side.parentThreadId === item.id);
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
  value.projects.forEach((project: any) => project.threads.forEach(update));
  if (Array.isArray(value.recentPriorityIds) && value.recentPriorityIds.includes(id) && isLocalPriorityClearableInSidebar(id, value, { allowError: true })) {
    const nextClearable = appendClearablePriorityId(value.recentPriorityClearableIds, id);
    if (nextClearable !== value.recentPriorityClearableIds) {
      value.recentPriorityClearableIds = nextClearable;
      changed = true;
    }
  }
  return changed;
}
// 用户要求（OPT-017）：主会话“标记为未读”成功后即时在本地侧栏生效：
// 置 hasUnreadTurn=true、从可清除名单移出、自动加入优先事项队头并清除残留的已读刷新抑制。
export function markSidebarThreadUnreadLocally(id?: any, value: any = getSidebar()): any {
  if (!value || typeof id !== "string" || !id) return false;
  cancelSidebarReadSuppression(id);
  let changed: any = false;
  const update = (item: any) => {
    if (!item || item.id !== id) return;
    if (item.hasUnreadTurn !== true) changed = true;
    item.hasUnreadTurn = true;
    const currentAttention: any = item.priority?.attentionState;
    if (!currentAttention || currentAttention === "idle") {
      changed = true;
      item.priority = { ...(item.priority || {}), attentionState: "unread" };
    }
  };
  value.recent?.forEach(update);
  value.pinnedThreads?.forEach(update);
  value.projects?.forEach((project: any) => project.threads?.forEach(update));
  if (Array.isArray(value.recentPriorityClearableIds)) {
    const nextClearable: any = value.recentPriorityClearableIds.filter((itemId: any) => itemId !== id);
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
export function clearThreadUnreadAfterSend(id?: any, { scope = null, pane = null, onChanged = null }: any = {}): any {
  if (typeof id !== "string" || !id) return false;
  clearManualUnreadHold(id, scope);
  const paneCleared = pane?.markThreadReadLocally?.({ threadId: id }) === true;
  const sidebarCleared = markSidebarThreadReadLocally(id) === true;
  if (sidebarCleared) invalidatePendingSidebarReads();
  if (paneCleared || sidebarCleared) onChanged?.();
  return paneCleared || sidebarCleared;
}
export function sidebarAttentionState(item?: any): any {
  return sessionAttentionState(item);
}
export function sidebarScheduledLabel(item?: any): any {
  return sessionScheduledLabel(item);
}
export function sidebarWaitingLabel(item?: any): any {
  return sessionWaitingLabel(item);
}
