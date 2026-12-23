import {
  formatDateTime,
  formatExactTokenCount,
  formatQuotaResetCompact,
  formatQuotaResetDetailed,
  formatTokenCount,
  isValidNonNegativeNumber,
  maskAccountEmail,
} from "../../../../../assets/harness/format.js";
import { readMainComposerState, readMainSessionState } from "../core/pane-registry";
import { getPageLeaving, getSidebar, session } from "../core/state";
import { modelDefaults } from "./options-state";
import { backendConnected, isAntigravity, isClaude, privateInputScope } from "../session/capabilities";
import { activeInstanceId, sessionInstanceEnabled } from "../session/instances";
import { currentThreadDisplay } from "../session/thread-cache";

// 5h/7d 额度与消耗预测提示：
// - Claude 实例经所属 WSL Claude CLI 读取 5h/7d 剩余额度、账号、订阅与重置时间，展开时统计该 WSL 本地日志消耗与预估总额度；
// - Antigravity 实例经目标环境后台官方 TUI 的 /usage 与 statusLine JSON 自动读取 Gemini 与 Claude/GPT 分组额度，
//   结合所属实例的 AGY 账号和订阅等级缓存及本地转录统计展示底部 `5h xx% 7d xx%` 及 320px 弹层。

export let claudeUsageState: any = null;
function claudeUsageContext(): any {
  const owner: any = privateInputScope(session);
  if (!owner || getPageLeaving() || document.hidden || (!readMainSessionState().creating && !readMainSessionState().selectedId)) return null;
  const current: any =
    !readMainSessionState().creating && readMainSessionState().thread?.id === readMainSessionState().selectedId ? readMainSessionState().thread : null;
  const cached: any = !readMainSessionState().creating && !current ? currentThreadDisplay() : null;
  const display: any =
    current ||
    (cached?.id === readMainSessionState().selectedId ? cached : null) ||
    (!readMainSessionState().creating
      ? [
          ...(getSidebar()?.recent || []),
          ...(getSidebar()?.pinnedThreads || []),
          ...(getSidebar()?.projects || []).flatMap((project: any) => project.threads || []),
        ].find((item: any) => item.id === readMainSessionState().selectedId)
      : null);
  // 用户要求切换时先显示目标实例的缓存；详情未到时只认目标会话缓存/侧栏明确提供的实例，不借用旧会话或默认实例。
  const instanceId: any = readMainSessionState().creating || current ? activeInstanceId() : display?.instanceId;
  const antigravityActive: any = isAntigravity();
  const backend: any =
    readMainSessionState().creating || current
      ? isClaude()
        ? "claude"
        : antigravityActive
          ? "antigravity"
          : ""
      : ["claude", "antigravity"].includes(display?.backend)
        ? display.backend
        : "";
  const supported: any =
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
    canRead: Boolean(backendConnected(backend)) && (readMainSessionState().creating || !!current),
    payload: { backend, instanceId, ...(!readMainSessionState().creating ? { threadId: readMainSessionState().selectedId } : {}) },
  };
}
function claudeUsageCurrentModelGroup(): any {
  const chosen: any = readMainComposerState().selectedModel;
  const model: any = (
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
function claudeUsageGroups(value?: any): any {
  if (value?.source !== "antigravity-native-usage" || !Array.isArray(value.groups)) return [];
  // 用户要求 AGY 额度弹窗分组按钮固定为左 Gemini、右 Claude · GPT（前端同步排序，兼容已持久化的旧顺序缓存）。
  const rank = (id: any) => (id === "gemini" ? 0 : id === "thirdParty" ? 1 : 2);
  return value.groups.filter((group: any) => group && typeof group.id === "string" && group.id).sort((a?: any, b?: any) => rank(a.id) - rank(b.id));
}
function claudeUsageResolveGroup(value?: any, preferred: any = ""): any {
  const groups: any = claudeUsageGroups(value);
  if (!groups.length) return null;
  const modelGroup: any = claudeUsageCurrentModelGroup();
  return groups.find((group: any) => group.id === preferred) || groups.find((group: any) => group.id === modelGroup) || null;
}
// 用户要求打开 Claude 会话时底部额度先显示缓存、数据又要及时刷新：每 60 秒读取一次，电脑端距上次读取超过 60 秒即经 CLI 重新读取；
// 完整额度记录长期保留，不推迟原生查询；72 小时用于资料有效期及陈旧标记，不清空最后一对窗口。
const claudeUsageRefreshMs = 60000,
  claudeUsageFollowUpMs = 5000,
  claudeUsageFastFollowUpMs = 1500,
  claudeUsageMaxAgeMs = 72 * 60 * 60 * 1000;
// 用户要求取消 AGY 手动查询限制：当前可见实例每 60 秒自动刷新，服务端缓存优先并在后台刷新复用同一 TUI；
// 点击仍可核对账号并按需读取本地明细；当服务端回传剩余退避时间 retryAfterMs 时严格按该时长调度，避免手动点击顺延退避。
function claudeUsageHasVisibleForecast(state?: any, now: any = Date.now()): any {
  if (!state?.tip || !state.value) return false;
  const value: any = state.backend === "antigravity" && state.profile ? { ...state.value, ...state.profile, source: "antigravity-native-usage" } : state.value;
  const groups: any = claudeUsageGroups(value);
  const activeGroup: any = groups.length ? claudeUsageResolveGroup(value, state.tip.selectedGroup) : null;
  const windows: any = activeGroup ? claudeUsageWindows(value, now, activeGroup.id) : claudeUsageWindows(value, now);
  return windows.some((window: any) => !!claudeUsageWindowStats(window, now, state));
}
function claudeUsageRefreshDelay(state?: any): any {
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
const claudeUsageCache = new Map<any, any>();
function receiveUsageStatus(state?: any, result?: any): any {
  // 用户明确要求收敛 Claude 与 Antigravity 额度查询异常提示：单次查不到时静默保留已有完整记录并等待下周期更新，
  // 不弹全局错误通知，也不在额度弹窗内渲染报错文案，避免打断正常使用；失败详情改由服务端写入诊断日志。
  const failure: any = result?.cacheStatus?.error;
  state.failure = typeof failure?.message === "string" && failure.message ? { kind: failure.kind, message: failure.message } : null;
  const retryAfterMs: any = result?.cacheStatus?.retryAfterMs;
  state.retryAfterMs =
    typeof retryAfterMs === "number" && Number.isFinite(retryAfterMs) && retryAfterMs > 0
      ? Math.max(1000, Math.min(claudeUsageRefreshMs, Math.ceil(retryAfterMs)))
      : null;
}
function rememberClaudeUsage(state: any = claudeUsageState): any {
  const owner: any = privateInputScope(session);
  // 用户明确要求账号和版本标签作为多端统一数据长期复用，仅在换号、退出或撤销授权时清空，不按 72 小时自动淘汰。
  const usable = (entry: any) =>
    !!entry.failure?.message || claudeUsageAllWindows(entry.value).length || !!entry.profile?.accountEmail || !!entry.profile?.subscriptionType;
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
function claudeUsageWindows(value?: any, now: any = Date.now(), preferredGroup: any = ""): any {
  // 用户要求真实账号额度；缺失、过期或非法字段不能显示成 0%，窗口到期后也不推测已恢复的额度。
  if (
    !["claude-native-usage", "antigravity-native-usage"].includes(value?.source) ||
    typeof value.observedAtMs !== "number" ||
    !Number.isFinite(value.observedAtMs) ||
    value.observedAtMs <= 0 ||
    value.observedAtMs > now + 30000
  )
    return [];
  const activeGroup: any = claudeUsageResolveGroup(value, preferredGroup);
  if (value.source === "antigravity-native-usage" && !activeGroup) return [];
  const bucketSource: any = activeGroup || value;
  const observedAt: any = bucketSource.observedAtMs ?? value.observedAtMs;
  if (!Number.isSafeInteger(observedAt) || observedAt <= 0 || observedAt > now + 30000) return [];
  const groupPrefix: any = activeGroup ? `${activeGroup.id}:` : "";
  const rows: any = [
    ["fiveHour", "5h", "5 小时"],
    ["sevenDay", "7d", "7 天"],
  ].flatMap(([key, short, label]: any) => {
    const data: any = bucketSource[key],
      used: any = data?.usedPercentage;
    if (typeof used !== "number" || !Number.isFinite(used) || used < 0 || used > 100) return [];
    const reset: any =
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
  const historical: any =
    bucketSource.historical === true || now - observedAt >= claudeUsageMaxAgeMs || rows.some((w: any) => w.resetAt != null && w.resetAt <= now);
  return rows.length === 2 ? rows.map((w: any) => ({ ...w, historical })) : [];
}
function claudeUsageAllWindows(value?: any, now: any = Date.now()): any {
  const groups: any = claudeUsageGroups(value);
  if (!groups.length) return claudeUsageWindows(value, now);
  return groups.flatMap((group: any) => claudeUsageWindows(value, now, group.id));
}
function claudeUsageDisplayWindows(state?: any, now: any = Date.now()): any {
  return claudeUsageWindows(state?.value, now);
}
function claudeUsageSubscription(value?: any): any {
  const raw: any = value?.subscriptionType;
  const type: any = typeof raw === "string" ? raw.trim() : "";
  if (/^[A-Za-z0-9][A-Za-z0-9 _+()./-]{0,63}$/u.test(type)) {
    // 用户要求等级只来自所属 WSL Claude CLI；仅统一首字母显示，不从额度比例推断等级或倍率。
    // 用户要求 AGY 额度标签省略 Google AI 前缀，只显示 Pro/Ultra 等等级；原始类型仍完整保留在缓存中。
    const display: any = value?.source === "antigravity-native-usage" ? type.replace(/^Google\s+AI(?:\s+|$)/iu, "") : type;
    return { type, label: display ? display[0].toUpperCase() + display.slice(1) : "" };
  }
  return { type: null, label: "" };
}
function claudeUsageAccount(value?: any): any {
  const email: any = typeof value?.accountEmail === "string" ? value.accountEmail.trim() : "";
  // 用户要求弹窗顶部显示对应 Claude 实例已登录的邮箱；缓存或旧客户端返回异常值时不直接展示。
  return email && email.length <= 320 && email.includes("@") && !/[\s\u0000-\u001f\u007f]/u.test(email) ? email : "";
}
function claudeUsageWindowFullCompact(window?: any): any {
  return window?.short || (window?.key === "sevenDay" ? "7d" : window?.key === "fiveHour" ? "5h" : "");
}
function claudeUsageWindowFullDetailed(window?: any): any {
  return window?.key === "sevenDay" ? "7天" : window?.key === "fiveHour" ? "5小时" : typeof window?.label === "string" ? window.label.replace(/\s+/g, "") : "";
}
function claudeUsageWindowStaticFull(window?: any, now: any = Date.now()): any {
  if (!window) return false;
  // 用户要求去掉“未开始”和“已到重置时间”文案，且 hover 不做多余解释、直接显示数据：
  // 满额未开始（Claude 与 AGY 统一：resetAt == null 且 usedPercentage === 0）及已到重置时间（resetAt <= now）后，
  // 行内与 hover 均直接保持完整窗口时长不变（如 5h / 7d、5小时 / 7天）。
  if (window.resetAt == null) return window.usedPercentage === 0;
  return window.resetAt <= now;
}
function claudeUsageResetText(resetAt?: any, now: any = Date.now(), fullWindow: any = ""): any {
  // 用户要求 5h/7d 重置倒计时沿用紧凑英文单位（xd xh / xh xm / xm），实现统一收敛在 format.js。
  return formatQuotaResetCompact(resetAt, now, { fullWindow });
}
function claudeUsageResetCountdownText(resetAt?: any, now: any = Date.now(), fullWindow: any = ""): any {
  return formatQuotaResetDetailed(resetAt, now, { fullWindow });
}
function claudeUsageTimeZone(value?: any): any {
  const timeZone: any = typeof value?.timeZone === "string" ? value.timeZone.trim() : "";
  if (!timeZone || timeZone.length > 128 || !/^[A-Za-z0-9._+-]+(?:\/[A-Za-z0-9._+-]+)*$/u.test(timeZone) || (timeZone !== "UTC" && !timeZone.includes("/")))
    return "";
  try {
    new Intl.DateTimeFormat("en-US", { timeZone }).format();
    return timeZone;
  } catch {
    return "";
  }
}
function claudeUsageEnvironmentTimeZone(): any {
  try {
    return claudeUsageTimeZone({ timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone });
  } catch {
    return "";
  }
}
function claudeUsageResetTitle(value?: any, resetAt?: any, now: any = Date.now()): any {
  if (resetAt == null || resetAt <= now) return "";
  const wslTimeZone: any = claudeUsageTimeZone(value);
  const environmentTimeZone: any = claudeUsageEnvironmentTimeZone();
  // 本机 Antigravity 与本机 Windows Claude 均带 hostLocal: true，直接使用当前宿主机有效时区。
  if (!wslTimeZone && !(value?.hostLocal === true && environmentTimeZone)) return "";
  try {
    // 用户要求保留 WSL 原始时区，同时补充当前环境时区；两者统一使用 24 小时制 YYYY-MM-DD HH:mm 且不显示秒。
    const format = (timeZone: any) =>
      formatDateTime(resetAt, {
        includeSeconds: false,
        timeZone,
        includeTimeZoneName: true,
      });
    if (!wslTimeZone) {
      return `${claudeUsageResetCountdownText(resetAt, now)}\n${format(environmentTimeZone)}（${environmentTimeZone}）`;
    }
    const wslLine = `${format(wslTimeZone)}（${wslTimeZone}）`;
    const environmentLine: any = environmentTimeZone ? `${format(environmentTimeZone)}（${environmentTimeZone}）` : "";
    const environment: any = environmentLine && environmentLine !== wslLine ? `\n${environmentLine}` : "";
    // 用户要求 hover 在绝对时间上方补充精确到小时和分钟的重置倒计时；WSL 与本机同区时去重，避免重复显示两行相同时间。
    return `${claudeUsageResetCountdownText(resetAt, now)}\n${wslLine}${environment}`;
  } catch {
    return "";
  }
}
function claudeUsagePositiveNumber(value?: any): any {
  return isValidNonNegativeNumber(value) && value > 0;
}
function claudeUsageSubscriptionChanged(previous?: any, next?: any): any {
  const prev: any = claudeUsageSubscription(previous).type?.toLowerCase() || "";
  const curr: any = claudeUsageSubscription(next).type?.toLowerCase() || "";
  return !!prev && !!curr && prev !== curr;
}
function claudeUsageCompact(value?: any, money: any = false): any {
  // Token 数量统一复用 formatTokenCount（k / M / B，至多 1 位小数去尾零）；金额仍保持两位小数。
  if (!money) return formatTokenCount(value);
  if (!isValidNonNegativeNumber(value)) return "—";
  const unit: any = [
    [999_995_000_000, 1e12, "T"],
    [999_995_000, 1e9, "B"],
    [999_995, 1e6, "M"],
    [999.995, 1e3, "k"],
  ].find(([limit]: any) => value >= limit);
  const text: any = unit ? `${(value / unit[1]).toFixed(2)}${unit[2]}` : value.toFixed(2);
  return `$${text}`;
}
function claudeUsageEstimatedTotal(used?: any, usedPercentage?: any): any {
  // 用户要求预估整个窗口的总额度：已消耗 ÷ 原生已用比例；0% 或未知时不推测，不按经过时间外推。
  if (!isValidNonNegativeNumber(used) || !isValidNonNegativeNumber(usedPercentage) || usedPercentage <= 0 || usedPercentage > 100) return null;
  const total = used / (usedPercentage / 100);
  return isValidNonNegativeNumber(total) ? total : null;
}
function claudeUsageMetricsMatch(metrics?: any, window?: any, now: any = Date.now()): any {
  const duration: any = window.key === "fiveHour" ? 18000000 : 604800000;
  return (
    ["claude-wsl-local-journal", "claude-local-journal", "antigravity-local-journal"].includes(metrics?.source) &&
    isValidNonNegativeNumber(metrics.observedAtMs) &&
    metrics.observedAtMs > 0 &&
    metrics.observedAtMs <= now + 30000 &&
    window.resetAt != null &&
    metrics.windowEndMs === window.resetAt &&
    metrics.windowStartMs === window.resetAt - duration
  );
}
function claudeUsageMetrics(window?: any, now: any = Date.now(), state: any = claudeUsageState): any {
  const detailKey: any = window.detailKey || window.key;
  const metrics: any = state?.details?.value?.[detailKey] ?? state?.details?.value?.[window.key];
  return claudeUsageMetricsMatch(metrics, window, now)
    ? {
        ...metrics,
        usedCostUsd: claudeUsageMetricValue(metrics, "usedCostUsd", "costObservedAtMs", now),
        usedTokens: claudeUsageMetricValue(metrics, "usedTokens", "tokensObservedAtMs", now),
      }
    : null;
}
function claudeUsageMetricValue(metrics?: any, key?: any, timeKey?: any, now: any = Date.now()): any {
  const at: any = metrics?.[timeKey] ?? metrics?.observedAtMs;
  return isValidNonNegativeNumber(metrics?.[key]) && isValidNonNegativeNumber(at) && at > 0 && at <= now + 30000 ? metrics[key] : null;
}
function claudeUsageSignature(windows?: any): any {
  return JSON.stringify(windows.map((window: any) => [window.detailKey || window.key, window.resetAt]));
}
function rememberClaudeUsageDetails(state?: any, usage?: any, windows?: any): any {
  let received: any = false;
  const groups: any = claudeUsageGroups(usage);
  const value: any = Object.fromEntries(
    windows.map((window: any) => {
      const detailKey: any = window.detailKey || window.key;
      const groupData: any = window.groupId ? groups.find((item: any) => item.id === window.groupId) : null;
      const incoming: any = (groupData || usage)?.[window.key]?.metrics;
      const previous: any = state.details?.value?.[detailKey];
      const retained: any = claudeUsageMetricsMatch(previous, window) ? previous : null;
      const usable: any = claudeUsageMetricsMatch(incoming, window);
      const source: any =
        [incoming?.source, retained?.source].find((item: any) =>
          ["antigravity-local-journal", "claude-local-journal", "claude-wsl-local-journal"].includes(item),
        ) ||
        (usage?.source === "antigravity-native-usage"
          ? "antigravity-local-journal"
          : usage?.hostLocal === true
            ? "claude-local-journal"
            : "claude-wsl-local-journal");
      const metrics: any = {
        source,
        windowEndMs: window.resetAt,
        windowStartMs: window.resetAt - (window.key === "fiveHour" ? 18000000 : 604800000),
      };
      // 用户要求使用和预测先展示缓存：金额与 Token 各自接替，单项缺失不覆盖另一项已有数字，且不延长旧值的采集时间。
      for (const [key, timeKey, basis] of [
        ["usedCostUsd", "costObservedAtMs", "costUsedPercentage"],
        ["usedTokens", "tokensObservedAtMs", "tokensUsedPercentage"],
      ] as any) {
        const old: any = claudeUsageMetricValue(retained, key, timeKey);
        const oldAt: any = retained?.[timeKey] ?? retained?.observedAtMs;
        const incomingAt: any = incoming?.[timeKey] ?? incoming?.observedAtMs;
        if (
          usable &&
          isValidNonNegativeNumber(incoming[key]) &&
          isValidNonNegativeNumber(incomingAt) &&
          incomingAt > 0 &&
          incomingAt <= Date.now() + 30000 &&
          (!isValidNonNegativeNumber(old) || incomingAt > oldAt)
        ) {
          metrics[key] = incoming[key];
          metrics[timeKey] = incomingAt;
          metrics[basis] = incoming[basis] ?? window.usedPercentage;
          received = true;
        } else {
          metrics[key] = old;
          metrics[timeKey] = isValidNonNegativeNumber(old) ? oldAt : null;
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
function rememberClaudeUsageForecasts(state?: any, usage?: any, windows?: any): any {
  const now: any = Date.now();
  const groups: any = claudeUsageGroups(usage);
  const next: any = { ...(state.lastForecasts || {}) };
  for (const window of windows) {
    const detailKey: any = window.detailKey || window.key;
    const groupData: any = window.groupId ? groups.find((item: any) => item.id === window.groupId) : null;
    const bucket: any = (groupData || usage)?.[window.key];
    const incomingForecast: any = bucket?.lastForecast;
    const incomingMetrics: any = bucket?.metrics;
    const currentMetrics: any = state.details?.value?.[detailKey];
    const previous: any = next[detailKey];
    const expectedSource: any =
      window.groupId || usage?.source === "antigravity-native-usage"
        ? "antigravity-local-journal"
        : usage?.hostLocal === true
          ? "claude-local-journal"
          : "claude-wsl-local-journal";
    const entry: any = {
      source: expectedSource,
      costUsd: claudeUsagePositiveNumber(previous?.costUsd) ? previous.costUsd : null,
      costObservedAtMs: claudeUsagePositiveNumber(previous?.costUsd) && isValidNonNegativeNumber(previous?.costObservedAtMs) ? previous.costObservedAtMs : null,
      tokens: claudeUsagePositiveNumber(previous?.tokens) ? previous.tokens : null,
      tokensObservedAtMs:
        claudeUsagePositiveNumber(previous?.tokens) && isValidNonNegativeNumber(previous?.tokensObservedAtMs) ? previous.tokensObservedAtMs : null,
      observedAtMs: 0,
    };
    const absorb = (field?: any, timeKey?: any, value?: any, at?: any) => {
      if (!claudeUsagePositiveNumber(value) || !isValidNonNegativeNumber(at) || at <= 0 || at > now + 30000) return;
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
      const costPct: any = window.usedPercentage > 0 ? (sourceMetrics.costUsedPercentage ?? window.usedPercentage) : 0;
      const tokensPct: any = window.usedPercentage > 0 ? (sourceMetrics.tokensUsedPercentage ?? window.usedPercentage) : 0;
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
function claudeUsageWindowStats(window?: any, now: any = Date.now(), state: any = claudeUsageState): any {
  const metrics: any = claudeUsageMetrics(window, now, state);
  const detailKey: any = window.detailKey || window.key;
  const fallback: any = state?.lastForecasts?.[detailKey] ?? null;
  const costPct: any = window.usedPercentage > 0 ? (metrics?.costUsedPercentage ?? window.usedPercentage) : 0;
  const tokensPct: any = window.usedPercentage > 0 ? (metrics?.tokensUsedPercentage ?? window.usedPercentage) : 0;
  const currentForecastCost: any = claudeUsagePositiveNumber(metrics?.usedCostUsd) ? claudeUsageEstimatedTotal(metrics.usedCostUsd, costPct) : null;
  const currentForecastTokens: any = claudeUsagePositiveNumber(metrics?.usedTokens) ? claudeUsageEstimatedTotal(metrics.usedTokens, tokensPct) : null;
  const hasCurrentForecast: any = claudeUsagePositiveNumber(currentForecastCost) || claudeUsagePositiveNumber(currentForecastTokens);
  const forecast: any = hasCurrentForecast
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
  const hasCurrentConsumed: any = isValidNonNegativeNumber(metrics?.usedCostUsd) || isValidNonNegativeNumber(metrics?.usedTokens);
  const consumed: any = hasCurrentConsumed
    ? {
        cost: isValidNonNegativeNumber(metrics.usedCostUsd) ? metrics.usedCostUsd : null,
        tokens: isValidNonNegativeNumber(metrics.usedTokens) ? metrics.usedTokens : null,
        pending: false,
      }
    : {
        cost: forecast.cost != null ? 0 : null,
        tokens: forecast.tokens != null ? 0 : null,
        pending: true,
      };
  return { consumed, forecast };
}
