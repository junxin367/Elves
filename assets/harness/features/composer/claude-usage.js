// 5h/7d 额度与消耗预测提示：
// - Claude 实例经所属 WSL Claude CLI 读取 5h/7d 剩余额度、账号、订阅与重置时间，展开时统计该 WSL 本地日志消耗与预估总额度；
// - Antigravity 实例经目标环境后台官方 TUI 的 /usage 与 statusLine JSON 自动读取 Gemini 与 Claude/GPT 分组额度，
//   结合所属实例的 AGY 账号和订阅等级缓存及本地转录统计展示底部 `5h xx% 7d xx%` 及 320px 弹层。

import { createBadge } from "../../ui/badge.js";
import { element } from "../../ui/dom.js";
import { icon } from "../../ui/icons.js";
import { closePopup } from "../../ui/popup.js";
import { createSegmented } from "../../ui/segmented.js";
import { closeComposerMenus } from "../../core/actions.js";
import { getMainPaneRef, readMainComposerState, readMainSessionState } from "../../core/pane-registry.js";
import { getConnected, getPageLeaving, session, getSidebar } from "../../core/state.js";
import {
  formatDateTime,
  formatExactTokenCount,
  formatQuotaResetCompact,
  formatQuotaResetDetailed,
  formatTokenCount,
} from "../../format.js";
import { api } from "../api.js";
import { composerMetricNumber, fitComposerMetrics } from "./metrics.js";
import { modelDefaults } from "./options-state.js";
import { isAntigravity, isClaude, privateInputScope } from "../session/capabilities.js";
import { activeInstanceId, sessionInstanceEnabled } from "../session/instances.js";
import { currentThreadDisplay } from "../session/thread-cache.js";

export let claudeUsageState = null;
function claudeUsageContext() {
  const owner = privateInputScope(session);
  if (!owner || getPageLeaving() || document.hidden || (!readMainSessionState().creating && !readMainSessionState().selectedId))
    return null;
  const current =
    !readMainSessionState().creating && readMainSessionState().thread?.id === readMainSessionState().selectedId
      ? readMainSessionState().thread
      : null;
  const cached = !readMainSessionState().creating && !current ? currentThreadDisplay() : null;
  const display =
    current ||
    (cached?.id === readMainSessionState().selectedId ? cached : null) ||
    (!readMainSessionState().creating
      ? [
          ...(getSidebar()?.recent || []),
          ...(getSidebar()?.pinnedThreads || []),
          ...(getSidebar()?.projects || []).flatMap(project => project.threads || []),
        ].find(item => item.id === readMainSessionState().selectedId)
      : null);
  // 用户要求切换时先显示目标实例的缓存；详情未到时只认目标会话缓存/侧栏明确提供的实例，不借用旧会话或默认实例。
  const instanceId = readMainSessionState().creating || current ? activeInstanceId() : display?.instanceId;
  const antigravityActive = isAntigravity();
  const backend =
    readMainSessionState().creating || current
      ? isClaude()
        ? "claude"
        : antigravityActive
          ? "antigravity"
          : ""
      : ["claude", "antigravity"].includes(display?.backend)
        ? display.backend
        : "";
  const supported =
    backend === "claude"
      ? session?.capabilities?.claudeSubscriptionUsage === true
      : backend === "antigravity"
        ? session?.capabilities?.antigravityUsage === true
        : false;
  if (!backend || !supported || !instanceId || !sessionInstanceEnabled(instanceId) || display?.viewKind === "subagent") return null;
  return {
    key: JSON.stringify([owner, instanceId]),
    owner,
    backend,
    instanceId,
    canRead: getConnected() && (readMainSessionState().creating || !!current),
    payload: { backend, instanceId, ...(!readMainSessionState().creating ? { threadId: readMainSessionState().selectedId } : {}) },
  };
}
function claudeUsageCurrentModelGroup() {
  const chosen = readMainComposerState().selectedModel;
  const model = (
    (typeof chosen === "string" && chosen) ||
    currentThreadDisplay()?.model ||
    (typeof readMainSessionState().thread === "object" && readMainSessionState().thread?.model) ||
    (typeof modelDefaults === "object" && modelDefaults?.model) ||
    ""
  )
    .trim()
    .toLowerCase();
  return /^(?:claude-|gpt-|o1|o3|o4)/.test(model) ? "thirdParty" : "gemini";
}
function claudeUsageGroups(value) {
  if (value?.source !== "antigravity-native-usage" || !Array.isArray(value.groups)) return [];
  // 用户要求 AGY 额度弹窗分组按钮固定为左 Gemini、右 Claude · GPT（前端同步排序，兼容已持久化的旧顺序缓存）。
  const rank = id => (id === "gemini" ? 0 : id === "thirdParty" ? 1 : 2);
  return value.groups.filter(group => group && typeof group.id === "string" && group.id).sort((a, b) => rank(a.id) - rank(b.id));
}
function claudeUsageResolveGroup(value, preferred = "") {
  const groups = claudeUsageGroups(value);
  if (!groups.length) return null;
  const modelGroup = claudeUsageCurrentModelGroup();
  return groups.find(group => group.id === preferred) || groups.find(group => group.id === modelGroup) || null;
}
// 用户要求打开 Claude 会话时底部额度先显示缓存、数据又要及时刷新：每 60 秒读取一次，电脑端距上次读取超过 60 秒即经 CLI 重新读取；
// 完整额度记录长期保留，不推迟原生查询；72 小时用于资料有效期及陈旧标记，不清空最后一对窗口。
const claudeUsageRefreshMs = 60000,
  claudeUsageFollowUpMs = 5000,
  claudeUsageFastFollowUpMs = 1500,
  claudeUsageMaxAgeMs = 72 * 60 * 60 * 1000;
// 用户要求取消 AGY 手动查询限制：当前可见实例每 60 秒自动刷新，服务端缓存优先并在后台刷新复用同一 TUI；
// 点击仍可核对账号并按需读取本地明细；当服务端回传剩余退避时间 retryAfterMs 时严格按该时长调度，避免手动点击顺延退避。
function claudeUsageHasVisibleForecast(state, now = Date.now()) {
  if (!state?.tip || !state.value) return false;
  const value =
    state.backend === "antigravity" && state.profile
      ? { ...state.value, ...state.profile, source: "antigravity-native-usage" }
      : state.value;
  const groups = claudeUsageGroups(value);
  const activeGroup = groups.length ? claudeUsageResolveGroup(value, state.tip.selectedGroup) : null;
  const windows = activeGroup ? claudeUsageWindows(value, now, activeGroup.id) : claudeUsageWindows(value, now);
  return windows.some(window => !!claudeUsageWindowStats(window, now, state));
}
function claudeUsageRefreshDelay(state) {
  // 用户要求（2026-12-10）：弹层处于打开态、后台刷新在途且当前窗口尚无任何消耗预测时，
  // 将复查间隔由 5 秒临时缩窄为 1.5 秒以减少首扫等待空白；关闭弹层或已有预测展示后恢复 5 秒。
  if (state?.refreshing) {
    return state.tip && !claudeUsageHasVisibleForecast(state) ? claudeUsageFastFollowUpMs : claudeUsageFollowUpMs;
  }
  if (typeof state?.retryAfterMs === "number" && Number.isFinite(state.retryAfterMs) && state.retryAfterMs > 0) {
    return Math.max(1000, Math.min(claudeUsageRefreshMs, state.retryAfterMs));
  }
  return claudeUsageRefreshMs;
}
const claudeUsageCache = new Map();
function receiveUsageStatus(state, result) {
  // 用户明确要求收敛 Claude 与 Antigravity 额度查询异常提示：单次查不到时静默保留已有完整记录并等待下周期更新，
  // 不弹全局错误通知，也不在额度弹窗内渲染报错文案，避免打断正常使用；失败详情改由服务端写入诊断日志。
  const failure = result?.cacheStatus?.error;
  state.failure = typeof failure?.message === "string" && failure.message ? { kind: failure.kind, message: failure.message } : null;
  const retryAfterMs = result?.cacheStatus?.retryAfterMs;
  state.retryAfterMs =
    typeof retryAfterMs === "number" && Number.isFinite(retryAfterMs) && retryAfterMs > 0
      ? Math.max(1000, Math.min(claudeUsageRefreshMs, Math.ceil(retryAfterMs)))
      : null;
}
function rememberClaudeUsage(state = claudeUsageState) {
  const owner = privateInputScope(session);
  // 用户明确要求账号和版本标签作为多端统一数据长期复用，仅在换号、退出或撤销授权时清空，不按 72 小时自动淘汰。
  const usable = entry =>
    !!entry.failure?.message ||
    claudeUsageAllWindows(entry.value).length ||
    !!entry.profile?.accountEmail ||
    !!entry.profile?.subscriptionType;
  for (const [key, cached] of claudeUsageCache) {
    if (cached.owner !== owner || !usable(cached)) claudeUsageCache.delete(key);
  }
  if (!state) return;
  claudeUsageCache.delete(state.key);
  if (state.owner === owner && usable(state)) {
    // 用户要求打开时先显示缓存；仅在内存中按授权和实例保存最近有效数据，切会话/前后台不丢失。
    claudeUsageCache.set(state.key, {
      owner,
      value: state.value,
      checkedAt: state.checkedAt,
      accountScope: state.accountScope,
      profile: state.profile,
      profileCheckedAt: state.profileCheckedAt,
      refreshing: state.refreshing === true,
      retryAfterMs: state.retryAfterMs ?? null,
      details: state.details,
      detailsRead: state.detailsRead,
      lastForecasts: state.lastForecasts || null,
      failure: state.failure,
    });
    // 网页内存最多保留 16 个实例；淘汰网页副本不删除 Harness 的完整磁盘记录。
    while (claudeUsageCache.size > 16) claudeUsageCache.delete(claudeUsageCache.keys().next().value);
  }
}
function claudeUsageWindows(value, now = Date.now(), preferredGroup = "") {
  // 用户要求真实账号额度；缺失、过期或非法字段不能显示成 0%，窗口到期后也不推测已恢复的额度。
  if (
    !["claude-native-usage", "antigravity-native-usage"].includes(value?.source) ||
    typeof value.observedAtMs !== "number" ||
    !Number.isFinite(value.observedAtMs) ||
    value.observedAtMs <= 0 ||
    value.observedAtMs > now + 30000
  )
    return [];
  const activeGroup = claudeUsageResolveGroup(value, preferredGroup);
  if (value.source === "antigravity-native-usage" && !activeGroup) return [];
  const bucketSource = activeGroup || value;
  const observedAt = bucketSource.observedAtMs ?? value.observedAtMs;
  if (!Number.isSafeInteger(observedAt) || observedAt <= 0 || observedAt > now + 30000) return [];
  const groupPrefix = activeGroup ? `${activeGroup.id}:` : "";
  const rows = [
    ["fiveHour", "5h", "5 小时"],
    ["sevenDay", "7d", "7 天"],
  ].flatMap(([key, short, label]) => {
    const data = bucketSource[key],
      used = data?.usedPercentage;
    if (typeof used !== "number" || !Number.isFinite(used) || used < 0 || used > 100) return [];
    const reset =
      data.resetsAt == null
        ? null
        : typeof data.resetsAt === "string"
          ? Date.parse(data.resetsAt)
          : typeof data.resetsAt === "number"
            ? data.resetsAt * (data.resetsAt < 1e12 ? 1000 : 1)
            : NaN;
    if (reset != null && (!Number.isFinite(reset) || reset <= observedAt || reset > 8640000000000000)) return [];
    // 用户要求底部和账号信息统一显示剩余比例，直接按 100 - 原生已用比例取整；预测仍使用未取整的原生已用值。
    return [
      {
        key,
        detailKey: `${groupPrefix}${key}`,
        groupId: activeGroup?.id || "",
        short,
        label,
        used: Math.round(used),
        remaining: Math.round(100 - used),
        usedPercentage: used,
        resetAt: reset,
        observedAt,
      },
    ];
  });
  // 窗口必须同次成对；5h 已重置时整对作为上次记录，不把旧值冒充当前值。
  const historical =
    bucketSource.historical === true || now - observedAt >= claudeUsageMaxAgeMs || rows.some(w => w.resetAt != null && w.resetAt <= now);
  return rows.length === 2 ? rows.map(w => ({ ...w, historical })) : [];
}
function claudeUsageAllWindows(value, now = Date.now()) {
  const groups = claudeUsageGroups(value);
  if (!groups.length) return claudeUsageWindows(value, now);
  return groups.flatMap(group => claudeUsageWindows(value, now, group.id));
}
function claudeUsageDisplayWindows(state, now = Date.now()) {
  return claudeUsageWindows(state?.value, now);
}
function claudeUsageSubscription(value) {
  const raw = value?.subscriptionType;
  const type = typeof raw === "string" ? raw.trim() : "";
  if (/^[A-Za-z0-9][A-Za-z0-9 _+()./-]{0,63}$/u.test(type)) {
    // 用户要求等级只来自所属 WSL Claude CLI；仅统一首字母显示，不从额度比例推断等级或倍率。
    // 用户要求 AGY 额度标签省略 Google AI 前缀，只显示 Pro/Ultra 等等级；原始类型仍完整保留在缓存中。
    const display = value?.source === "antigravity-native-usage" ? type.replace(/^Google\s+AI(?:\s+|$)/iu, "") : type;
    return { type, label: display ? display[0].toUpperCase() + display.slice(1) : "" };
  }
  return { type: null, label: "" };
}
function claudeUsageAccount(value) {
  const email = typeof value?.accountEmail === "string" ? value.accountEmail.trim() : "";
  // 用户要求弹窗顶部显示对应 Claude 实例已登录的邮箱；缓存或旧客户端返回异常值时不直接展示。
  return email && email.length <= 320 && email.includes("@") && !/[\s\u0000-\u001f\u007f]/u.test(email) ? email : "";
}
function claudeUsageMaskAccount(account) {
  const at = account.lastIndexOf("@");
  // 用户指定默认脱敏：@ 前仅保留前 3 个字符并固定追加 3 个 *，域名保持完整。
  return at < 0 ? account : `${[...account.slice(0, at)].slice(0, 3).join("")}***${account.slice(at)}`;
}
function claudeUsageWindowFullCompact(window) {
  return window?.short || (window?.key === "sevenDay" ? "7d" : window?.key === "fiveHour" ? "5h" : "");
}
function claudeUsageWindowFullDetailed(window) {
  return window?.key === "sevenDay"
    ? "7天"
    : window?.key === "fiveHour"
      ? "5小时"
      : typeof window?.label === "string"
        ? window.label.replace(/\s+/g, "")
        : "";
}
function claudeUsageWindowStaticFull(window, now = Date.now()) {
  if (!window) return false;
  // 用户要求去掉“未开始”和“已到重置时间”文案，且 hover 不做多余解释、直接显示数据：
  // 满额未开始（Claude 与 AGY 统一：resetAt == null 且 usedPercentage === 0）及已到重置时间（resetAt <= now）后，
  // 行内与 hover 均直接保持完整窗口时长不变（如 5h / 7d、5小时 / 7天）。
  if (window.resetAt == null) return window.usedPercentage === 0;
  return window.resetAt <= now;
}
function claudeUsageResetText(resetAt, now = Date.now(), fullWindow = "") {
  // 用户要求 5h/7d 重置倒计时沿用紧凑英文单位（xd xh / xh xm / xm），实现统一收敛在 format.js。
  return formatQuotaResetCompact(resetAt, now, { fullWindow });
}
function claudeUsageResetCountdownText(resetAt, now = Date.now(), fullWindow = "") {
  return formatQuotaResetDetailed(resetAt, now, { fullWindow });
}
function claudeUsageTimeZone(value) {
  const timeZone = typeof value?.timeZone === "string" ? value.timeZone.trim() : "";
  if (
    !timeZone ||
    timeZone.length > 128 ||
    !/^[A-Za-z0-9._+-]+(?:\/[A-Za-z0-9._+-]+)*$/u.test(timeZone) ||
    (timeZone !== "UTC" && !timeZone.includes("/"))
  )
    return "";
  try {
    new Intl.DateTimeFormat("en-US", { timeZone }).format();
    return timeZone;
  } catch {
    return "";
  }
}
function claudeUsageEnvironmentTimeZone() {
  try {
    return claudeUsageTimeZone({ timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone });
  } catch {
    return "";
  }
}
function claudeUsageResetTitle(value, resetAt, now = Date.now()) {
  if (resetAt == null || resetAt <= now) return "";
  const wslTimeZone = claudeUsageTimeZone(value);
  const environmentTimeZone = claudeUsageEnvironmentTimeZone();
  // 本机 Antigravity 与本机 Windows Claude 均带 hostLocal: true，直接使用当前宿主机有效时区。
  if (!wslTimeZone && !(value?.hostLocal === true && environmentTimeZone)) return "";
  try {
    // 用户要求保留 WSL 原始时区，同时补充当前环境时区；两者统一使用 24 小时制 YYYY-MM-DD HH:mm 且不显示秒。
    const format = timeZone =>
      formatDateTime(resetAt, {
        includeSeconds: false,
        timeZone,
        includeTimeZoneName: true,
      });
    if (!wslTimeZone) {
      return `${claudeUsageResetCountdownText(resetAt, now)}\n${format(environmentTimeZone)}（${environmentTimeZone}）`;
    }
    const wslLine = `${format(wslTimeZone)}（${wslTimeZone}）`;
    const environmentLine = environmentTimeZone ? `${format(environmentTimeZone)}（${environmentTimeZone}）` : "";
    const environment = environmentLine && environmentLine !== wslLine ? `\n${environmentLine}` : "";
    // 用户要求 hover 在绝对时间上方补充精确到小时和分钟的重置倒计时；WSL 与本机同区时去重，避免重复显示两行相同时间。
    return `${claudeUsageResetCountdownText(resetAt, now)}\n${wslLine}${environment}`;
  } catch {
    return "";
  }
}
function claudeUsageNumber(value) {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= Number.MAX_SAFE_INTEGER;
}
function claudeUsagePositiveNumber(value) {
  return claudeUsageNumber(value) && value > 0;
}
function claudeUsageSubscriptionChanged(previous, next) {
  const prev = claudeUsageSubscription(previous).type?.toLowerCase() || "";
  const curr = claudeUsageSubscription(next).type?.toLowerCase() || "";
  return !!prev && !!curr && prev !== curr;
}
function claudeUsageCompact(value, money = false) {
  // Token 数量统一复用 formatTokenCount（k / M / B，至多 1 位小数去尾零）；金额仍保持两位小数。
  if (!money) return formatTokenCount(value);
  if (!claudeUsageNumber(value)) return "—";
  const unit = [
    [999_995_000_000, 1e12, "T"],
    [999_995_000, 1e9, "B"],
    [999_995, 1e6, "M"],
    [999.995, 1e3, "k"],
  ].find(([limit]) => value >= limit);
  const text = unit ? `${(value / unit[1]).toFixed(2)}${unit[2]}` : value.toFixed(2);
  return `$${text}`;
}
function claudeUsageEstimatedTotal(used, usedPercentage) {
  // 用户要求预估整个窗口的总额度：已消耗 ÷ 原生已用比例；0% 或未知时不推测，不按经过时间外推。
  if (!claudeUsageNumber(used) || !claudeUsageNumber(usedPercentage) || usedPercentage <= 0 || usedPercentage > 100) return null;
  const total = used / (usedPercentage / 100);
  return claudeUsageNumber(total) ? total : null;
}
function claudeUsageMetricsMatch(metrics, window, now = Date.now()) {
  const duration = window.key === "fiveHour" ? 18000000 : 604800000;
  return (
    ["claude-wsl-local-journal", "claude-local-journal", "antigravity-local-journal"].includes(metrics?.source) &&
    claudeUsageNumber(metrics.observedAtMs) &&
    metrics.observedAtMs > 0 &&
    metrics.observedAtMs <= now + 30000 &&
    window.resetAt != null &&
    metrics.windowEndMs === window.resetAt &&
    metrics.windowStartMs === window.resetAt - duration
  );
}
function claudeUsageMetrics(window, now = Date.now(), state = claudeUsageState) {
  const detailKey = window.detailKey || window.key;
  const metrics = state?.details?.value?.[detailKey] ?? state?.details?.value?.[window.key];
  return claudeUsageMetricsMatch(metrics, window, now)
    ? {
        ...metrics,
        usedCostUsd: claudeUsageMetricValue(metrics, "usedCostUsd", "costObservedAtMs", now),
        usedTokens: claudeUsageMetricValue(metrics, "usedTokens", "tokensObservedAtMs", now),
      }
    : null;
}
function claudeUsageMetricValue(metrics, key, timeKey, now = Date.now()) {
  const at = metrics?.[timeKey] ?? metrics?.observedAtMs;
  return claudeUsageNumber(metrics?.[key]) && claudeUsageNumber(at) && at > 0 && at <= now + 30000 ? metrics[key] : null;
}
function claudeUsageSignature(windows) {
  return JSON.stringify(windows.map(window => [window.detailKey || window.key, window.resetAt]));
}
function rememberClaudeUsageDetails(state, usage, windows) {
  let received = false;
  const groups = claudeUsageGroups(usage);
  const value = Object.fromEntries(
    windows.map(window => {
      const detailKey = window.detailKey || window.key;
      const groupData = window.groupId ? groups.find(item => item.id === window.groupId) : null;
      const incoming = (groupData || usage)?.[window.key]?.metrics;
      const previous = state.details?.value?.[detailKey];
      const retained = claudeUsageMetricsMatch(previous, window) ? previous : null;
      const usable = claudeUsageMetricsMatch(incoming, window);
      const source =
        [incoming?.source, retained?.source].find(item =>
          ["antigravity-local-journal", "claude-local-journal", "claude-wsl-local-journal"].includes(item),
        ) ||
        (usage?.source === "antigravity-native-usage"
          ? "antigravity-local-journal"
          : usage?.hostLocal === true
            ? "claude-local-journal"
            : "claude-wsl-local-journal");
      const metrics = {
        source,
        windowEndMs: window.resetAt,
        windowStartMs: window.resetAt - (window.key === "fiveHour" ? 18000000 : 604800000),
      };
      // 用户要求使用和预测先展示缓存：金额与 Token 各自接替，单项缺失不覆盖另一项已有数字，且不延长旧值的采集时间。
      for (const [key, timeKey, basis] of [
        ["usedCostUsd", "costObservedAtMs", "costUsedPercentage"],
        ["usedTokens", "tokensObservedAtMs", "tokensUsedPercentage"],
      ]) {
        const old = claudeUsageMetricValue(retained, key, timeKey);
        const oldAt = retained?.[timeKey] ?? retained?.observedAtMs;
        const incomingAt = incoming?.[timeKey] ?? incoming?.observedAtMs;
        if (
          usable &&
          claudeUsageNumber(incoming[key]) &&
          claudeUsageNumber(incomingAt) &&
          incomingAt > 0 &&
          incomingAt <= Date.now() + 30000 &&
          (!claudeUsageNumber(old) || incomingAt > oldAt)
        ) {
          metrics[key] = incoming[key];
          metrics[timeKey] = incomingAt;
          metrics[basis] = incoming[basis] ?? window.usedPercentage;
          received = true;
        } else {
          metrics[key] = old;
          metrics[timeKey] = claudeUsageNumber(old) ? oldAt : null;
          metrics[basis] = retained?.[basis];
        }
      }
      metrics.observedAtMs = Math.max(metrics.costObservedAtMs || 0, metrics.tokensObservedAtMs || 0);
      return [detailKey, metrics.observedAtMs ? metrics : null];
    }),
  );
  // 刷新失败或缺少数字时保留同窗口的有效旧值；新窗口、过期数据和迟到的较旧统计不能覆盖当前值。
  state.details = Object.values(value).some(Boolean) ? { signature: claudeUsageSignature(windows), value } : null;
  return received;
}
// 用户要求窗口重置时间刷新后沿用上一周期的预估总额度先行展示，不必清空成空白或中间态；
// 仅按实例、账号和窗口分组记录正数预估总额度，0 消耗或 0% 比例不覆盖已有预估。
function rememberClaudeUsageForecasts(state, usage, windows) {
  const now = Date.now();
  const groups = claudeUsageGroups(usage);
  const next = { ...(state.lastForecasts || {}) };
  for (const window of windows) {
    const detailKey = window.detailKey || window.key;
    const groupData = window.groupId ? groups.find(item => item.id === window.groupId) : null;
    const bucket = (groupData || usage)?.[window.key];
    const incomingForecast = bucket?.lastForecast;
    const incomingMetrics = bucket?.metrics;
    const currentMetrics = state.details?.value?.[detailKey];
    const previous = next[detailKey];
    const expectedSource =
      window.groupId || usage?.source === "antigravity-native-usage"
        ? "antigravity-local-journal"
        : usage?.hostLocal === true
          ? "claude-local-journal"
          : "claude-wsl-local-journal";
    const entry = {
      source: expectedSource,
      costUsd: claudeUsagePositiveNumber(previous?.costUsd) ? previous.costUsd : null,
      costObservedAtMs:
        claudeUsagePositiveNumber(previous?.costUsd) && claudeUsageNumber(previous?.costObservedAtMs) ? previous.costObservedAtMs : null,
      tokens: claudeUsagePositiveNumber(previous?.tokens) ? previous.tokens : null,
      tokensObservedAtMs:
        claudeUsagePositiveNumber(previous?.tokens) && claudeUsageNumber(previous?.tokensObservedAtMs) ? previous.tokensObservedAtMs : null,
      observedAtMs: 0,
    };
    const absorb = (field, timeKey, value, at) => {
      if (!claudeUsagePositiveNumber(value) || !claudeUsageNumber(at) || at <= 0 || at > now + 30000) return;
      if (!claudeUsagePositiveNumber(entry[field]) || at > (entry[timeKey] || 0)) {
        entry[field] = value;
        entry[timeKey] = at;
      }
    };
    if (incomingForecast?.source === expectedSource) {
      absorb("costUsd", "costObservedAtMs", incomingForecast.costUsd, incomingForecast.costObservedAtMs ?? incomingForecast.observedAtMs);
      absorb("tokens", "tokensObservedAtMs", incomingForecast.tokens, incomingForecast.tokensObservedAtMs ?? incomingForecast.observedAtMs);
    }
    for (const sourceMetrics of [incomingMetrics, currentMetrics]) {
      if (sourceMetrics?.source !== expectedSource || !claudeUsageMetricsMatch(sourceMetrics, window, now)) continue;
      const costPct = window.usedPercentage > 0 ? (sourceMetrics.costUsedPercentage ?? window.usedPercentage) : 0;
      const tokensPct = window.usedPercentage > 0 ? (sourceMetrics.tokensUsedPercentage ?? window.usedPercentage) : 0;
      if (claudeUsagePositiveNumber(sourceMetrics.usedCostUsd)) {
        absorb(
          "costUsd",
          "costObservedAtMs",
          claudeUsageEstimatedTotal(sourceMetrics.usedCostUsd, costPct),
          sourceMetrics.costObservedAtMs ?? sourceMetrics.observedAtMs,
        );
      }
      if (claudeUsagePositiveNumber(sourceMetrics.usedTokens)) {
        absorb(
          "tokens",
          "tokensObservedAtMs",
          claudeUsageEstimatedTotal(sourceMetrics.usedTokens, tokensPct),
          sourceMetrics.tokensObservedAtMs ?? sourceMetrics.observedAtMs,
        );
      }
    }
    entry.observedAtMs = Math.max(entry.costObservedAtMs || 0, entry.tokensObservedAtMs || 0);
    if (entry.observedAtMs) next[detailKey] = entry;
  }
  state.lastForecasts = Object.keys(next).length ? next : null;
}
// 用户要求额度预测只有“空”和“有数据”两种 UI 效果，不存在仅显示已消耗或仅显示预测的中间态；
// 窗口重置时间刷新后先沿用上一周期预估总额度，并与当前周期实耗（未拉取明细前按 0 消耗显示）成对呈现。
function claudeUsageWindowStats(window, now = Date.now(), state = claudeUsageState) {
  const metrics = claudeUsageMetrics(window, now, state);
  const detailKey = window.detailKey || window.key;
  const fallback = state?.lastForecasts?.[detailKey] ?? null;
  const costPct = window.usedPercentage > 0 ? (metrics?.costUsedPercentage ?? window.usedPercentage) : 0;
  const tokensPct = window.usedPercentage > 0 ? (metrics?.tokensUsedPercentage ?? window.usedPercentage) : 0;
  const currentForecastCost = claudeUsagePositiveNumber(metrics?.usedCostUsd)
    ? claudeUsageEstimatedTotal(metrics.usedCostUsd, costPct)
    : null;
  const currentForecastTokens = claudeUsagePositiveNumber(metrics?.usedTokens)
    ? claudeUsageEstimatedTotal(metrics.usedTokens, tokensPct)
    : null;
  const hasCurrentForecast = claudeUsagePositiveNumber(currentForecastCost) || claudeUsagePositiveNumber(currentForecastTokens);
  const forecast = hasCurrentForecast
    ? {
        cost: claudeUsagePositiveNumber(currentForecastCost) ? currentForecastCost : null,
        tokens: claudeUsagePositiveNumber(currentForecastTokens) ? currentForecastTokens : null,
        carriedOver: false,
      }
    : claudeUsagePositiveNumber(fallback?.costUsd) || claudeUsagePositiveNumber(fallback?.tokens)
      ? {
          cost: claudeUsagePositiveNumber(fallback.costUsd) ? fallback.costUsd : null,
          tokens: claudeUsagePositiveNumber(fallback.tokens) ? fallback.tokens : null,
          carriedOver: true,
        }
      : null;
  if (!forecast) return null;
  const hasCurrentConsumed = claudeUsageNumber(metrics?.usedCostUsd) || claudeUsageNumber(metrics?.usedTokens);
  const consumed = hasCurrentConsumed
    ? {
        cost: claudeUsageNumber(metrics.usedCostUsd) ? metrics.usedCostUsd : null,
        tokens: claudeUsageNumber(metrics.usedTokens) ? metrics.usedTokens : null,
        pending: false,
      }
    : {
        cost: forecast.cost != null ? 0 : null,
        tokens: forecast.tokens != null ? 0 : null,
        pending: true,
      };
  return { consumed, forecast };
}
function disposeClaudeUsageNumbers(container, keep = null) {
  if (!container?.metricNumbers) return;
  for (const [key, record] of container.metricNumbers) {
    if (keep?.has(key)) continue;
    record.dispose?.();
    container.metricNumbers.delete(key);
  }
}
function resetClaudeUsageBarNumbers(state) {
  if (state) {
    disposeClaudeUsageNumbers(state);
    state.barViews = null;
  }
  const trigger = getMainPaneRef("claudeUsageBtn");
  // 切换实例、换号、隐藏或重开后旧数字状态已释放，即使缓存签名相同也须重新绑定，确保后续实测更新能原地滚动。
  if (trigger) delete trigger.dataset.usage;
}
function claudeUsageRollingNumber(container, key, value, format) {
  // 用户要求编辑底部额度与弹层额度预测变化时复用编辑器底部数字滚动效果。
  return composerMetricNumber(container, key, value, format);
}
function syncClaudeUsageMetricItem(tip, view, slot, data, estimated, localLabel, usedKeys) {
  const prefix = `${view.detailKey}:${slot}`;
  const hasCost = claudeUsageNumber(data.cost);
  const hasTokens = claudeUsageNumber(data.tokens);
  const costText = hasCost ? claudeUsageCompact(data.cost, true) : null;
  const tokenText = hasTokens ? claudeUsageCompact(data.tokens) : null;
  const parts = [costText, tokenText].filter(x => x != null);
  let item = view[slot];
  if (!item) {
    item = element("span", `claude-usage-metric ${estimated ? "claude-usage-forecast" : "claude-usage-consumed"}`);
    view[slot] = item;
    view[`${slot}Icon`] = icon(estimated ? "usageForecast" : "usageConsumed");
    view[`${slot}Slash`] = element("span", "claude-usage-slash", "/");
  }
  const desired = [view[`${slot}Icon`]];
  if (hasCost && hasTokens) {
    const costKey = `${prefix}:cost`,
      tokensKey = `${prefix}:tokens`;
    usedKeys.add(costKey);
    usedKeys.add(tokensKey);
    desired.push(
      claudeUsageRollingNumber(tip, costKey, data.cost, value => claudeUsageCompact(value, true)),
      view[`${slot}Slash`],
      claudeUsageRollingNumber(tip, tokensKey, data.tokens, value => claudeUsageCompact(value)),
    );
  } else if (hasCost) {
    const costKey = `${prefix}:cost`;
    usedKeys.add(costKey);
    desired.push(claudeUsageRollingNumber(tip, costKey, data.cost, value => claudeUsageCompact(value, true)));
  } else if (hasTokens) {
    const tokensKey = `${prefix}:tokens`;
    usedKeys.add(tokensKey);
    desired.push(claudeUsageRollingNumber(tip, tokensKey, data.tokens, value => `${claudeUsageCompact(value)} Token`));
  }
  // 数值原地滚动时避免无谓 replaceChildren 导致动画轨道卸载闪断。
  if (item.children.length !== desired.length || desired.some((child, index) => item.children[index] !== child)) {
    item.replaceChildren(...desired);
  }
  const exactTokens = hasTokens ? `；精确 ${formatExactTokenCount(data.tokens)} Token` : "";
  const label = estimated
    ? data.carriedOver
      ? "预估总额度（沿用上一周期预估，新周期产生有效消耗后自动更新）"
      : "预估总额度（已消耗 ÷ 原生已用比例）"
    : data.pending
      ? "本窗口已消耗（本地统计同步中）"
      : "本窗口已消耗";
  item.title = `${label}；${localLabel}；金额按公开模型价格估算${exactTokens}`;
  item.setAttribute(
    "aria-label",
    `${estimated ? "预估总额度" : "已消耗"} ${parts.join(" / ")}${hasTokens ? ` Token（精确 ${formatExactTokenCount(data.tokens)} Token）` : ""}`,
  );
  return item;
}
function loadClaudeUsageDetails() {
  const state = claudeUsageState,
    context = claudeUsageContext();
  if (state?.backend === "antigravity") return; // AGY 在同一次打开请求中返回本地明细；Claude 仍按需分开读取。
  if (!state?.tip || state.key !== context?.key || !context.canRead || state.detailsPending || state.pending) return;
  const now = Date.now();
  const allWindows = claudeUsageAllWindows(state.value, now);
  // 单次查询失败或 5h 窗口过期会令整对窗口标记 historical=true；只要任一窗口尚未到重置时间，
  // 仍应允许展开弹窗按需读取该活跃窗口的本地消耗统计，仅在所有窗口均无未过期的活跃重置时间时才跳过。
  if (!allWindows.some(window => window.resetAt != null && window.resetAt > now)) return;
  const resettableWindows = allWindows.filter(window => window.resetAt != null);
  const signature = claudeUsageSignature(resettableWindows);
  if (!resettableWindows.length || (state.detailsRead?.signature === signature && now - state.detailsRead.checkedAt < claudeUsageRefreshMs))
    return;
  const tip = state.tip,
    controller = new AbortController();
  state.detailsPending = true;
  state.detailsController = controller;
  // 用户要求仅展开时扫描本地日志；关闭、切换授权/实例后丢弃迟到结果，详情失败不影响百分比。
  void api("/api/read/claudeUsage", { ...context.payload, includeLocal: true }, undefined, controller.signal, {
    resourcePriority: "background",
  })
    .then(result => {
      if (claudeUsageState !== state || state.tip !== tip || state.detailsController !== controller) return;
      if (result?.ok !== true || result.backend !== context.backend || result.instanceId !== context.instanceId)
        throw new Error("额度详情响应无效");
      if (result.accountScope !== state.accountScope || result.invalidate === true) return;
      receiveUsageStatus(state, result);
      const currentWindows = claudeUsageAllWindows(state.value);
      rememberClaudeUsageDetails(state, result.usage, currentWindows);
      rememberClaudeUsageForecasts(state, result.usage, currentWindows);
    })
    .catch(error => {
      if (claudeUsageState !== state || state.tip !== tip || state.detailsController !== controller) return;
      if ([401, 403, 424].includes(error.code) || error.backendAuthRequired === true) {
        state.value = null;
        state.details = null;
        state.lastForecasts = null;
        state.profile = null;
        state.accountScope = null;
        claudeUsageCache.delete(state.key);
      }
    })
    .finally(() => {
      if (claudeUsageState !== state || state.detailsController !== controller) return;
      state.detailsPending = false;
      state.detailsController = null;
      state.detailsRead = { signature, checkedAt: Date.now() };
      rememberClaudeUsage(state);
      if (state.tip === tip) {
        const current = claudeUsageAllWindows(state.value).filter(window => window.resetAt != null);
        renderClaudeUsage();
        if (claudeUsageSignature(current) !== signature) loadClaudeUsageDetails();
      }
      scheduleClaudeUsageUpdate();
    });
}
export function closeClaudeUsageTip() {
  const tip = claudeUsageState?.tip;
  if (!tip) return;
  claudeUsageState.tip = null;
  claudeUsageState.pendingLocalRefresh = false;
  claudeUsageState.detailsController?.abort();
  claudeUsageState.detailsController = null;
  claudeUsageState.detailsPending = false;
  disposeClaudeUsageNumbers(tip);
  tip.trigger.setAttribute("aria-expanded", "false");
  tip.trigger.removeAttribute("aria-describedby");
  if (tip.node.hasAttribute("popover") && tip.node.matches(":popover-open")) tip.node.hidePopover();
  tip.node.remove();
}
function pauseClaudeUsage(state) {
  clearTimeout(state.timer);
  state.controller?.abort();
  state.detailsController?.abort();
  state.timer = state.controller = state.detailsController = null;
  state.pending = state.pendingIncludedLocal = state.pendingLocalRefresh = state.detailsPending = false;
}
export function resetClaudeUsage({ clearCache = false, hideTrigger = true } = {}) {
  if (clearCache) claudeUsageCache.clear();
  else rememberClaudeUsage();
  closeClaudeUsageTip();
  if (claudeUsageState) pauseClaudeUsage(claudeUsageState);
  resetClaudeUsageBarNumbers(claudeUsageState);
  claudeUsageState = null;
  const trigger = getMainPaneRef("claudeUsageBtn");
  if (trigger && hideTrigger) trigger.hidden = true;
}
export function fitClaudeUsageTip() {
  const tip = claudeUsageState?.tip;
  if (!tip) return;
  if (!tip.trigger.isConnected || tip.trigger.hidden) {
    closeClaudeUsageTip();
    return;
  }
  const viewport = window.visualViewport,
    padding = 8,
    gap = 4;
  const left = viewport?.offsetLeft || 0,
    top = viewport?.offsetTop || 0;
  const width = viewport?.width || window.innerWidth,
    height = viewport?.height || window.innerHeight;
  const box = tip.trigger.getBoundingClientRect();
  if (box.bottom <= top || box.top >= top + height || box.right <= left || box.left >= left + width) {
    closeClaudeUsageTip();
    return;
  }
  // 用户要求弹层总宽固定 320px（含两侧各 14px 内边距与 1px 边框），不随内容扩展；
  // 仅在可视区域不足 336px 时由 maxWidth 收窄，保留两侧各 8px 防越界间距。
  tip.node.style.width = "320px";
  tip.node.style.maxWidth = `${Math.max(0, width - padding * 2)}px`;
  const above = Math.max(0, box.top - top - gap - padding);
  const below = Math.max(0, top + height - box.bottom - gap - padding);
  const upwards = above >= tip.node.getBoundingClientRect().height || above >= below;
  tip.node.style.maxHeight = `${Math.min(height * 0.8, upwards ? above : below)}px`;
  const actual = tip.node.getBoundingClientRect();
  tip.node.style.left = `${Math.max(left + padding, Math.min(box.right - actual.width, left + width - actual.width - padding))}px`;
  tip.node.style.top = `${Math.max(
    top + padding,
    Math.min(upwards ? box.top - gap - actual.height : box.bottom + gap, top + height - actual.height - padding),
  )}px`;
}
function renderClaudeUsageTip(defaultOrBarWindows) {
  const tip = claudeUsageState?.tip;
  if (!tip) return;
  const value =
    claudeUsageState.backend === "antigravity" && claudeUsageState.profile
      ? { ...claudeUsageState.value, ...claudeUsageState.profile, source: "antigravity-native-usage" }
      : claudeUsageState.value;
  const isAntigravityUsage = value?.source === "antigravity-native-usage";
  const groups = claudeUsageGroups(value);
  const activeGroup = groups.length ? claudeUsageResolveGroup(value, tip.selectedGroup) : null;
  const windows = activeGroup ? claudeUsageWindows(value, Date.now(), activeGroup.id) : defaultOrBarWindows;
  if (!windows.length) {
    closeClaudeUsageTip();
    return;
  }
  const subscription = claudeUsageSubscription(value);
  const account = claudeUsageAccount(value);
  const activeGroupId = activeGroup?.id || "";
  // 切换模型分组时释放上一分组的数字动画状态，防止不同分组的数值之间发生误滚动。
  if (tip.renderedGroup != null && tip.renderedGroup !== activeGroupId) {
    disposeClaudeUsageNumbers(tip);
    tip.views = null;
  }
  tip.renderedGroup = activeGroupId;
  const layoutKey = JSON.stringify([
    account,
    subscription.label,
    subscription.type || "",
    groups.map(group => [group.id, group.label || group.name || group.id, group.description || ""]),
    activeGroupId,
    windows.map(window => window.detailKey || window.key),
  ]);
  const isLocalHostUsage = value?.hostLocal === true;
  const localLabel = isAntigravityUsage
    ? "仅此实例本地原生转录日志"
    : isLocalHostUsage
      ? "仅此本机 Claude 原生日志"
      : "仅此 WSL 本地原生日志";
  const usedKeys = new Set();
  const updateSection = (view, window) => {
    const remainingText = `剩余 ${window.remaining}%`;
    if (view.remaining.textContent !== remainingText) view.remaining.textContent = remainingText;
    view.fill.style.width = `${window.remaining}%`;
    const windowStats = claudeUsageWindowStats(window);
    if (windowStats) {
      syncClaudeUsageMetricItem(tip, view, "consumed", windowStats.consumed, false, localLabel, usedKeys);
      syncClaudeUsageMetricItem(tip, view, "forecast", windowStats.forecast, true, localLabel, usedKeys);
      const desiredStats = [view.consumed, view.forecast];
      if (view.stats.children.length !== desiredStats.length || desiredStats.some((child, index) => view.stats.children[index] !== child)) {
        view.stats.replaceChildren(...desiredStats);
      }
      const desiredNumbers = [view.stats, view.reset];
      if (
        view.numbers.children.length !== desiredNumbers.length ||
        desiredNumbers.some((child, index) => view.numbers.children[index] !== child)
      ) {
        view.numbers.replaceChildren(...desiredNumbers);
      }
    } else if (view.numbers.children.length !== 1 || view.numbers.children[0] !== view.reset) {
      view.numbers.replaceChildren(view.reset);
    }
    const now = Date.now();
    // 用户要求去掉“未开始”和“已到重置时间”文案，且 hover 不做多余解释、直接显示数据：
    // 满额未开始（Claude 与 AGY 统一）或已到重置时间后，行内与 hover 均固定保持完整窗口时长（5h / 7d、5小时 / 7天），不附说明或过期时间。
    const staticFull = claudeUsageWindowStaticFull(window, now);
    const fullCompact = claudeUsageWindowFullCompact(window);
    const fullDetailed = claudeUsageWindowFullDetailed(window);
    const resetText = staticFull ? fullCompact : claudeUsageResetText(window.resetAt, now, fullCompact);
    if (view.reset.textContent !== resetText) view.reset.textContent = resetText;
    const resetTitle = staticFull ? fullDetailed : claudeUsageResetTitle(value, window.resetAt, now);
    if (resetTitle) {
      view.reset.title = resetTitle;
      view.reset.setAttribute("aria-label", `重置时间：${resetTitle}`);
    } else if (window.resetAt != null) {
      // 未能核对目标环境时区时不能退回错误来源时间，按本机/WSL 实例分别提示。
      const tzUnknown = isLocalHostUsage ? "当前环境时区未知" : "目标 WSL 时区未知";
      view.reset.title = tzUnknown;
      view.reset.setAttribute("aria-label", `重置时间：${tzUnknown}`);
    } else {
      view.reset.title = "";
      view.reset.removeAttribute("aria-label");
    }
  };
  if (tip.renderedLayout === layoutKey && tip.views && windows.every(window => tip.views.has(window.detailKey || window.key))) {
    for (const window of windows) updateSection(tip.views.get(window.detailKey || window.key), window);
    disposeClaudeUsageNumbers(tip, usedKeys);
    fitClaudeUsageTip();
    return;
  }
  const title = element("div", "claude-usage-title");
  // 用户要求邮箱默认脱敏；同次弹层刷新保留眼睛状态，账号变化或重新打开时恢复脱敏。
  if (tip.account !== account) {
    tip.account = account;
    tip.accountVisible = false;
  }
  // 没有邮箱时继续显示“账号信息”，不增加无作用的大眼睛按钮。
  const titleText = element("span", "claude-usage-title-text", account ? "" : "账号信息");
  title.append(titleText);
  let reveal = null;
  if (account) {
    titleText.id = "claude-usage-account-email";
    reveal = element("button", "claude-usage-account-toggle");
    reveal.type = "button";
    reveal.setAttribute("aria-controls", titleText.id);
    const updateAccount = () => {
      const visible = tip.accountVisible === true;
      const displayed = visible ? account : claudeUsageMaskAccount(account);
      const action = visible ? "隐藏完整邮箱" : "显示完整邮箱";
      titleText.textContent = displayed;
      titleText.title = displayed;
      titleText.setAttribute("aria-label", `登录账号：${displayed}`);
      reveal.title = action;
      reveal.setAttribute("aria-label", action);
      reveal.setAttribute("aria-pressed", visible ? "true" : "false");
      reveal.replaceChildren(icon(visible ? "eyeOff" : "eye"));
    };
    reveal.onclick = () => {
      if (claudeUsageState?.tip !== tip) return;
      tip.accountVisible = !tip.accountVisible;
      updateAccount();
    };
    updateAccount();
  }
  // 用户要求眼睛紧跟账号文本；订阅等级继续显示在账号行右侧。
  if (reveal) title.append(reveal);
  // 用户确认缺少等级时直接不显示，不添加未知标签、占位或说明，也不使用效果图里的示例等级补齐。
  if (subscription.label) {
    const badge = createBadge({
      label: subscription.label,
      size: "sm",
      variant: "neutral",
      className: "claude-usage-subscription",
      title: isAntigravityUsage
        ? `所属 Antigravity 实例官方返回的订阅等级：${subscription.label}`
        : isLocalHostUsage
          ? `本机 Claude CLI 返回的订阅类型：${subscription.type}`
          : `所属 WSL Claude CLI 返回的订阅类型：${subscription.type}`,
      ariaLabel: `订阅等级：${subscription.label}`,
    });
    title.append(badge);
  }
  const content = [title];
  // 用户要求收敛 Claude 与 Antigravity 额度异常提示：不在弹窗内插入“额度信息异常：...”报错行，也不展示“上次记录”文案行，
  // 瞬时查询失败时静默沿用已有完整数据，待下周期刷新自动更新；历史状态仅保留在内部状态与读屏标签中。
  if (groups.length > 1 && activeGroup) {
    const { root: tabs } = createSegmented({
      size: "sm",
      value: activeGroup.id,
      ariaLabel: "模型额度分组",
      className: "claude-usage-groups",
      itemClassName: "claude-usage-group-tab",
      options: groups.map(group => ({
        value: group.id,
        label: group.label || group.name || group.id,
        title: group.description || "",
      })),
      onChange: nextGroup => {
        if (claudeUsageState?.tip !== tip) return;
        tip.selectedGroup = nextGroup;
        renderClaudeUsageTip(defaultOrBarWindows);
      },
    });
    content.push(tabs);
  }
  const views = new Map();
  for (const window of windows) {
    const detailKey = window.detailKey || window.key;
    const section = element("section", "claude-usage-section");
    const row = element("div", "claude-usage-detail-row");
    const remaining = element("span", "claude-usage-remaining", `剩余 ${window.remaining}%`);
    row.append(element("span", "", `${window.label}额度`), remaining);
    const track = element("div", "claude-usage-track"),
      fill = element("div", "claude-usage-fill");
    track.setAttribute("aria-hidden", "true");
    fill.style.width = `${window.remaining}%`;
    track.append(fill);
    const numbers = element("div", "claude-usage-metrics");
    const stats = element("div", "claude-usage-stats");
    const reset = element("span", "claude-usage-reset", "");
    const view = { detailKey, section, remaining, fill, numbers, stats, reset, consumed: null, forecast: null };
    updateSection(view, window);
    section.append(row, track, numbers);
    views.set(detailKey, view);
    content.push(section);
  }
  tip.views = views;
  tip.renderedLayout = layoutKey;
  tip.node.replaceChildren(...content);
  disposeClaudeUsageNumbers(tip, usedKeys);
  fitClaudeUsageTip();
}
function renderClaudeUsage() {
  const trigger = getMainPaneRef("claudeUsageBtn");
  if (!trigger) return;
  const context = claudeUsageContext();
  const windows = claudeUsageDisplayWindows(claudeUsageState);
  trigger.hidden = !windows.length;
  fitComposerMetrics();
  if (!windows.length) {
    resetClaudeUsageBarNumbers(claudeUsageState);
    trigger.replaceChildren();
    trigger.removeAttribute("aria-label");
    closeClaudeUsageTip();
    return;
  }
  const historical = windows[0].historical;
  const activeGroup = claudeUsageResolveGroup(claudeUsageState?.value);
  const signature = JSON.stringify([
    historical,
    activeGroup?.id || "",
    claudeUsageState?.accountScope || "",
    ...windows.map(window => [window.key, window.remaining]),
  ]);
  if (trigger.dataset.usage !== signature) {
    trigger.dataset.usage = signature;
    // 用户要求底部额度只按“5h xx%  7d xx%”紧凑展示：去掉窗口之间的圆点分隔符，且 5h 前不得出现“剩余”“上次记录”或任何描述词；
    // 详情弹窗同样不显示“上次记录”内容行，历史状态仅保留在内部状态与按钮读屏标签中。
    // 用户要求（2026-12-10）：编辑底部额度百分比变化时复用 Token 统计的逐位数字滚动效果，原地复用窗口与百分比节点避免动画轨道卸载闪断；
    // 按 detailKey（含 AGY 模型分组前缀）隔离状态，切换实例、账号、隐藏或模型分组时释放旧状态防止跨来源误滚动。
    const state = claudeUsageState;
    const barViews = (state.barViews ||= new Map());
    const rows = [],
      usedKeys = new Set();
    for (const window of windows) {
      const detailKey = window.detailKey || window.key;
      usedKeys.add(detailKey);
      const numberNode = claudeUsageRollingNumber(state, detailKey, window.remaining, String);
      let view = barViews.get(detailKey);
      if (!view) {
        const row = element("span", "claude-usage-window");
        const shortNode = element("span", "", window.short);
        const percentNode = element("span", "claude-usage-percent");
        const suffixNode = element("span", "", "%");
        row.append(shortNode, percentNode);
        view = { row, shortNode, percentNode, suffixNode };
        barViews.set(detailKey, view);
      }
      if (view.shortNode.textContent !== window.short) view.shortNode.textContent = window.short;
      const desiredPercent = [numberNode, view.suffixNode];
      if (
        view.percentNode.children.length !== desiredPercent.length ||
        desiredPercent.some((child, index) => view.percentNode.children[index] !== child)
      ) {
        view.percentNode.replaceChildren(...desiredPercent);
      }
      rows.push(view.row);
    }
    disposeClaudeUsageNumbers(state, usedKeys);
    for (const key of barViews.keys()) {
      if (!usedKeys.has(key)) barViews.delete(key);
    }
    if (trigger.children.length !== rows.length || rows.some((row, index) => trigger.children[index] !== row)) {
      trigger.replaceChildren(...rows);
    }
    const account = claudeUsageAccount(claudeUsageState.value);
    const brandName = context?.backend === "antigravity" ? "Antigravity" : "Claude";
    const groupText = activeGroup ? `${activeGroup.label} 分组，` : "";
    // 用户要求默认脱敏同时覆盖底部按钮的读屏文本，不能只在弹层视觉上隐藏完整邮箱。
    trigger.setAttribute(
      "aria-label",
      `${brandName} ${account ? `登录账号 ${claudeUsageMaskAccount(account)}，` : "账号信息，"}${groupText}${historical ? "上次记录，" : ""}${windows.map(window => `${window.short} ${window.remaining}%`).join("，")}，查看重置时间`,
    );
  }
  renderClaudeUsageTip(windows);
  fitComposerMetrics();
}
function scheduleClaudeUsageUpdate() {
  const state = claudeUsageState;
  if (!state) return;
  clearTimeout(state.timer);
  const context = claudeUsageContext();
  if (context?.key !== state.key) return;
  const now = Date.now();
  const windows = claudeUsageAllWindows(state.value, now);
  const expiry = [
    state.value?.observedAtMs,
    ...(state.tip
      ? Object.values(state.details?.value || {}).flatMap(metrics => [
          metrics?.observedAtMs,
          metrics?.costObservedAtMs,
          metrics?.tokensObservedAtMs,
        ])
      : []),
  ]
    .filter(claudeUsageNumber)
    .map(at => at + claudeUsageMaxAgeMs)
    .filter(at => at > now);
  // 刷新和 72 小时数据失效分别计时；失败退避不能延长真实数据寿命，窗口到期也不能继续显示旧额度。
  const deadlines = [
    ...(context.canRead && !state.pending ? [state.checkedAt + claudeUsageRefreshDelay(state)] : []),
    ...expiry,
    ...windows.filter(window => window.resetAt > now).map(window => window.resetAt),
  ];
  if (!deadlines.length) {
    state.timer = null;
    return;
  }
  state.timer = setTimeout(
    () => {
      if (claudeUsageState !== state) return;
      state.timer = null;
      syncClaudeUsage();
    },
    Math.max(250, Math.min(...deadlines) - now + 5),
  );
}
export function syncClaudeUsage({ manual = false } = {}) {
  if (!getMainPaneRef("claudeUsageBtn")) return;
  const context = claudeUsageContext();
  if (!context) {
    resetClaudeUsage();
    return;
  }
  if (claudeUsageState?.key !== context.key) {
    // 切换实例时原子替换数据并直接渲染目标缓存，不能先 hidden=true 再等待会话详情。
    resetClaudeUsage({ hideTrigger: false });
    const cached = claudeUsageCache.get(context.key);
    claudeUsageState = {
      key: context.key,
      owner: context.owner,
      backend: context.backend,
      value: cached?.value || null,
      accountScope: cached?.accountScope,
      profile: cached?.profile,
      profileCheckedAt: cached?.profileCheckedAt,
      failure: cached?.failure,
      retryAfterMs: cached?.retryAfterMs ?? null,
      checkedAt: cached?.checkedAt || 0,
      refreshing: cached?.refreshing === true,
      pending: false,
      pendingIncludedLocal: false,
      pendingLocalRefresh: false,
      controller: null,
      timer: null,
      tip: null,
      details: cached?.details || null,
      detailsRead: cached?.detailsRead || null,
      lastForecasts: cached?.lastForecasts || null,
      detailsPending: false,
      detailsController: null,
      barViews: null,
      metricNumbers: null,
    };
  }
  const state = claudeUsageState;
  if (!context.canRead) pauseClaudeUsage(state);
  renderClaudeUsage();
  if (!context.canRead) {
    scheduleClaudeUsageUpdate();
    return;
  }
  // 即使浏览器还记得一分钟内的值，也要在点击时核对账号；后台在锁内决定是否需要运行 /usage。
  const antigravity = context.backend === "antigravity";
  const manualFailureRetry = manual && !!state.failure;
  const mayRead = (antigravity && manual) || manualFailureRetry || Date.now() - state.checkedAt >= claudeUsageRefreshDelay(state);
  if (antigravity && manual && state.pending && !state.pendingIncludedLocal) {
    // 后台普通轮询在途时用户主动点开弹窗，待该请求返回后补发一次 includeLocal 读取，避免本次展开漏刷本地明细。
    state.pendingLocalRefresh = true;
  }
  if (mayRead && !state.pending) {
    const includeLocal = antigravity && (manual || !!state.tip);
    state.pending = true;
    state.pendingIncludedLocal = includeLocal;
    if (includeLocal) state.pendingLocalRefresh = false;
    const controller = new AbortController();
    state.controller = controller;
    // 用户要求额度按账号所属实例显示；授权或实例切换后丢弃迟到响应，后台页不轮询。
    // Claude 与 AGY 在上次失败后用户主动展开时均携带 manualRefresh，让服务端在 5 秒最小防抖后触发重试，不影响正常 60 秒轮询；
    // 用户确认方案 C（2026-12-09）：AGY 仅在用户主动点击展开额度弹窗（manual=true）时携带 verifyAccount，
    // 服务端在距上次邮箱核对超 5 分钟时后台走一次 TUI 核对邮箱，60 秒自动轮询保持纯轻量 `agy usage --json`。
    const requestPayload = {
      ...context.payload,
      ...(includeLocal ? { includeLocal: true } : {}),
      ...(manualFailureRetry ? { manualRefresh: true } : {}),
      ...(antigravity && manual ? { verifyAccount: true } : {}),
    };
    void api("/api/read/claudeUsage", requestPayload, undefined, controller.signal, { resourcePriority: "background" })
      .then(result => {
        if (claudeUsageState !== state || state.controller !== controller || controller.signal.aborted) return;
        if (result?.ok !== true || result.backend !== context.backend || result.instanceId !== context.instanceId)
          throw new Error("额度响应无效");
        // 电脑端先返回保留结果并在后台经 CLI/TUI 刷新时按 5 秒复查，新结果到达后恢复正常周期或按服务端退避调度。
        state.refreshing = result.refreshing === true || result.cacheStatus?.refreshing === true;
        const value = result.usage,
          windows = claudeUsageAllWindows(value);
        const nextEmail = claudeUsageAccount(result.profile || value),
          previousEmail = claudeUsageAccount(state.profile || state.value);
        const tierChanged = claudeUsageSubscriptionChanged(state.profile || state.value, result.profile || value);
        // 规范化非空 accountScope：未要求 invalidate 时，null / "" / 纯空白或省略均视为未确认身份，绝不误判换号清空已有快照与预测。
        const incomingScope = typeof result.accountScope === "string" && result.accountScope.trim() ? result.accountScope.trim() : null;
        if (
          result.invalidate === true ||
          (incomingScope !== null && state.accountScope !== incomingScope) ||
          (previousEmail && nextEmail && nextEmail !== previousEmail)
        ) {
          resetClaudeUsageBarNumbers(state);
          state.value = null;
          state.details = null;
          state.detailsRead = null;
          state.lastForecasts = null;
          state.profile = null;
          state.detailsController?.abort();
          state.detailsController = null;
          state.detailsPending = false;
          if (state.tip) {
            state.tip.selectedGroup = "";
            state.tip.accountVisible = false;
          }
        } else if (tierChanged) {
          state.lastForecasts = null;
        }
        if (result.invalidate === true) {
          state.accountScope = incomingScope;
        } else if (incomingScope !== null) {
          state.accountScope = incomingScope;
        }
        receiveUsageStatus(state, result);
        if (antigravity) {
          const profile = result.profile || value;
          state.profile = { accountEmail: claudeUsageAccount(profile), subscriptionType: claudeUsageSubscription(profile).type };
          state.profileCheckedAt = Date.now();
        }
        // 新响应不完整只能保留同一账号上一次完整记录，绝不拼接两次响应的 5h 与 7d。
        if (!windows.length && state.value) {
          state.value = {
            ...state.value,
            historical: true,
            ...(state.value.groups ? { groups: state.value.groups.map(g => ({ ...g, historical: true })) } : {}),
          };
          return;
        }
        if (!antigravity && state.value && value?.observedAtMs < state.value.observedAtMs) return;
        const account = claudeUsageAccount(value);
        const timeZone = claudeUsageTimeZone(value);
        const rawGroups = claudeUsageGroups(value);
        const normalizedGroups = rawGroups
          .map(group => {
            const gWindows = claudeUsageWindows(value, Date.now(), group.id);
            if (!gWindows.length) return null;
            return {
              id: group.id,
              observedAtMs: gWindows[0].observedAt,
              historical: gWindows[0].historical,
              label: typeof group.label === "string" ? group.label.slice(0, 32) : group.id,
              name: typeof group.name === "string" ? group.name.slice(0, 64) : "",
              description: typeof group.description === "string" ? group.description.slice(0, 240) : "",
              ...Object.fromEntries(
                gWindows.map(window => [window.key, { usedPercentage: window.usedPercentage, resetsAt: window.resetAt }]),
              ),
            };
          })
          .filter(Boolean);
        if (antigravity) {
          for (const old of claudeUsageGroups(state.value)) {
            const i = normalizedGroups.findIndex(g => g.id === old.id);
            if (i < 0) normalizedGroups.push({ ...old, historical: true });
            else if (old.observedAtMs > normalizedGroups[i].observedAtMs) normalizedGroups[i] = old;
          }
        }
        const primaryWindows = claudeUsageWindows(value);
        state.value = windows.length
          ? {
              source: value.source,
              observedAtMs: value.observedAtMs,
              historical: value.historical === true,
              ...(value?.hostLocal === true ? { hostLocal: true } : {}),
              ...(timeZone ? { timeZone } : {}),
              ...(account ? { accountEmail: account } : {}),
              ...(Object.hasOwn(value, "subscriptionType") ? { subscriptionType: claudeUsageSubscription(value).type } : {}),
              ...(normalizedGroups.length ? { groups: normalizedGroups } : {}),
              ...Object.fromEntries(
                primaryWindows.map(window => [window.key, { usedPercentage: window.usedPercentage, resetsAt: window.resetAt }]),
              ),
            }
          : null;
        const allWindows = claudeUsageAllWindows(state.value);
        const resettableWindows = allWindows.filter(window => window.resetAt != null);
        const received = rememberClaudeUsageDetails(state, value, resettableWindows);
        rememberClaudeUsageForecasts(state, value, allWindows);
        if (
          received &&
          resettableWindows.length &&
          resettableWindows.every(window => claudeUsageMetricsMatch(state.details?.value?.[window.detailKey || window.key], window))
        ) {
          const observed = Math.min(
            Date.now(),
            ...Object.values(state.details.value)
              .filter(Boolean)
              .map(metrics => metrics.observedAtMs),
          );
          state.detailsRead = {
            signature: claudeUsageSignature(resettableWindows),
            checkedAt: Math.max(
              observed,
              state.detailsRead?.signature === claudeUsageSignature(resettableWindows) ? state.detailsRead.checkedAt : 0,
            ),
          };
        }
      })
      .catch(error => {
        if (claudeUsageState !== state || state.controller !== controller) return;
        // 请求失败或响应无效时不按刷新在途提前复查，回到 60 秒退避。
        state.refreshing = false;
        if (error.name !== "AbortError")
          receiveUsageStatus(state, {
            cacheStatus: { error: { kind: "request_failed", message: error.message || "额度请求失败" } },
          });
        if ([401, 403, 424].includes(error.code) || error.backendAuthRequired === true) {
          resetClaudeUsageBarNumbers(state);
          state.value = null;
          state.details = null;
          state.lastForecasts = null;
          state.profile = null;
          state.accountScope = null;
          claudeUsageCache.delete(state.key);
        } else if (state.value) {
          state.value = {
            ...state.value,
            historical: true,
            ...(state.value.groups ? { groups: state.value.groups.map(g => ({ ...g, historical: true })) } : {}),
          };
        }
      })
      .finally(() => {
        if (claudeUsageState !== state || state.controller !== controller) return;
        state.checkedAt = Date.now();
        state.pending = false;
        state.pendingIncludedLocal = false;
        state.controller = null;
        rememberClaudeUsage(state);
        renderClaudeUsage();
        const needLocalFollowUp = antigravity && state.pendingLocalRefresh && !!state.tip && claudeUsageDisplayWindows(state).length > 0;
        state.pendingLocalRefresh = false;
        if (needLocalFollowUp) {
          syncClaudeUsage({ manual: true });
          return;
        }
        loadClaudeUsageDetails();
        scheduleClaudeUsageUpdate();
      });
  }
  loadClaudeUsageDetails();
  scheduleClaudeUsageUpdate();
}
function showClaudeUsageTip(triggerOverride = null) {
  // 点击补充账号核对和本地消耗明细；AGY 的正常额度刷新已由可见页面自动触发。
  syncClaudeUsage({ manual: true });
  const state = claudeUsageState,
    trigger = triggerOverride || getMainPaneRef("claudeUsageBtn");
  if (!trigger?.isConnected || trigger.hidden || !state) return;
  const windows = claudeUsageDisplayWindows(state);
  if (!windows.length) return;
  if (state.tip) {
    renderClaudeUsageTip(windows);
    loadClaudeUsageDetails();
    return;
  }
  closePopup();
  closeComposerMenus();
  const node = element("div", "ui-popup claude-usage-tooltip");
  node.id = "claude-usage-tooltip";
  node.setAttribute("role", "tooltip");
  if (typeof node.showPopover === "function") node.setAttribute("popover", "manual");
  state.tip = {
    trigger,
    node,
    account: "",
    accountVisible: false,
    selectedGroup: "",
    renderedGroup: null,
    renderedLayout: "",
    views: null,
    metricNumbers: new Map(),
  };
  trigger.setAttribute("aria-expanded", "true");
  trigger.setAttribute("aria-describedby", node.id);
  document.body.append(node);
  // 用户要求缓存优先：先构造完整额度与已缓存数字，再展示弹层，刷新在后台进行。
  renderClaudeUsageTip(windows);
  if (node.hasAttribute("popover")) node.showPopover();
  fitClaudeUsageTip();
  loadClaudeUsageDetails();
}
export function mountClaudeUsage(triggerOverride = null, promptOverride = null) {
  const trigger = triggerOverride || getMainPaneRef("claudeUsageBtn");
  if (!trigger) return;
  // 用户要求仅点击展开/收起，悬停和聚焦不打开；键盘通过按钮原生 Enter/空格激活。
  trigger.onclick = () => {
    if (claudeUsageState?.tip) closeClaudeUsageTip();
    else showClaudeUsageTip(trigger);
  };
  trigger.onpointerdown = event => {
    const prompt = promptOverride || getMainPaneRef("prompt");
    if (event.isPrimary && event.button === 0 && prompt && document.activeElement === prompt) event.preventDefault();
  };
}
