import { formatDuration, formatDurationMs, formatExactTokenCount, formatTokenCount, isValidNonNegativeNumber } from "../../../../../assets/harness/format.js";
import { readMainSessionState } from "../core/pane-registry";
import { getNativeConnectionVersion, getPageLeaving, session, subscribeCoreState } from "../core/state";
import { activeBackend, privateInputScope } from "../session/capabilities";
import { activeInstanceId } from "../session/instances";
import { currentThreadDisplay } from "../session/thread-cache";

export const COMPOSER_METRICS_SPEED_MISS_LIMIT = 3;

export let contextUsageTip: any = null;
let contextUsageHover: any = null;
export let composerMetricsState: any = null;
export function setComposerMetricsState(value?: any): any {
  return (composerMetricsState = value);
}
export function composerMetricsHasTurn(value?: any): any {
  return ["tokensPerSecond", "steps", "turnTokens"].some((key: any) => isValidNonNegativeNumber(value?.[key]));
}
// 用户要求（2026-12-09）：「模型耗时」卡片只显示纯耗时数值，不附带括号内的计步或来源说明，避免撑宽卡片或折行。
export function composerRequestDuration(metrics?: any): any {
  if (!(metrics?.requestDurationMs > 0) || !(metrics.timedRequests > 0)) return null;
  return formatDurationMs(metrics.requestDurationMs);
}
// 计步覆盖范围与代理/客户端计时来源仅保留在无障碍说明中（与工具耗时规范一致）。
export function composerRequestDurationDetail(metrics?: any): any {
  if (!(metrics?.requestDurationMs > 0) || !(metrics.timedRequests > 0)) return null;
  const detail: any = [];
  if (!Number.isSafeInteger(metrics.steps)) detail.push(`已计 ${metrics.timedRequests} 笔，总步数未知，${formatTokenCount(metrics.timedOutputTokens)} 输出`);
  else if (metrics.steps > metrics.timedRequests)
    detail.push(`${metrics.timedRequests}/${metrics.steps}步，${formatTokenCount(metrics.timedOutputTokens)} 输出`);
  const source: any = ({ client: "客户端计时", proxy: "代理计时", mixed: "代理与客户端计时" } as any)[metrics.requestTimingSource];
  if (source) detail.push(source);
  return detail.length ? `模型耗时 ${formatDurationMs(metrics.requestDurationMs)}（${detail.join("；")}）` : null;
}
function normalizeComposerBilling(value?: any): any {
  if (!value || !Array.isArray(value.rows) || value.rows.length > 6) return null;
  const kinds: any = ["input", "output", "cacheRead", "cacheWrite5m", "cacheWrite1h", "cacheWrite"];
  const rows: any = [],
    seen = new Set<any>();
  for (const row of value.rows) {
    if (!kinds.includes(row?.kind) || seen.has(row.kind) || !Number.isSafeInteger(row.tokens) || row.tokens < 0) return null;
    seen.add(row.kind);
    rows.push({ kind: row.kind, tokens: row.tokens, costUsd: isValidNonNegativeNumber(row.costUsd) ? row.costUsd : null });
  }
  const totalTokens: any = Number.isSafeInteger(value.totalTokens) && value.totalTokens >= 0 ? value.totalTokens : null;
  const complete: any =
    totalTokens != null && rows.reduce((sum: any, row: any) => sum + row.tokens, 0) === totalTokens && rows.every((row: any) => row.costUsd != null);
  return {
    models: Array.isArray(value.models)
      ? [...new Set<any>(value.models.filter((model: any) => typeof model === "string" && model.trim() && model.length <= 256))].slice(0, 16)
      : [],
    rows,
    totalTokens,
    totalCostUsd: complete && isValidNonNegativeNumber(value.totalCostUsd) ? value.totalCostUsd : null,
    sessionTotalCostUsd: isValidNonNegativeNumber(value.sessionTotalCostUsd) ? value.sessionTotalCostUsd : null,
  };
}
export function normalizeComposerMetrics(value?: any, previous: any = null): any {
  if (
    !value ||
    !["codex-rollout", "codex-side", "claude-native", "antigravity-acp"].includes(value.source) ||
    typeof value.turnId !== "string" ||
    value.turnId.length > 120
  )
    return null;
  const result: any = { source: value.source, turnId: value.turnId };
  if (value.totalIncomplete === true) result.totalIncomplete = true;
  for (const key of [
    "inputTokens",
    "outputTokens",
    "cachedInputTokens",
    "turnTokens",
    "steps",
    "totalTokens",
    "durationMs",
    "generationDurationMs",
    "requestDurationMs",
    "timedOutputTokens",
    "timedRequests",
    "avgFirstTokenMs",
    "firstTokenMs",
    "cacheExpiresAtMs",
    "cacheObservedAtMs",
    "cacheTtlMs",
  ])
    result[key] = isValidNonNegativeNumber(value[key]) && (key === "requestDurationMs" || Number.isSafeInteger(value[key])) ? value[key] : null;
  // 只恢复能对账的请求速度；旧缓存即使有 tokensPerSecond，也可能来自不完整的可见输出区间。
  const isCodex: any = result.source === "codex-rollout" || result.source === "codex-side";
  // 代理耗时一直来自上游；旧客户端缓存可能含超时后积压的钩子，只有带往返确认的 v3 才可恢复。
  const validSource: any =
    value.requestTimingSource === "proxy" || (value.requestTimingVersion === 3 && ["client", "mixed"].includes(value.requestTimingSource));
  const rate = (result.timedOutputTokens * 1000) / result.requestDurationMs;
  result.tokensPerSecond =
    result.turnId &&
    result.requestDurationMs > 0 &&
    result.timedRequests > 0 &&
    result.timedOutputTokens != null &&
    (!isCodex || validSource) &&
    isValidNonNegativeNumber(rate)
      ? rate
      : null;
  if (result.tokensPerSecond != null && isCodex) {
    result.requestTimingSource = value.requestTimingSource;
    if (value.requestTimingVersion === 3) result.requestTimingVersion = 3;
  }
  if (result.tokensPerSecond == null) {
    result.requestDurationMs = result.timedRequests = result.timedOutputTokens = result.avgFirstTokenMs = null;
  }
  result.speedMissCount = 0;
  // 用户要求（2026-12-10）：保留后端按会话内各有效轮次输出速度算术平均计算出的平均速度与参与轮数（单轮有效时同样显示；排除 0 速度）。
  const avgSpeedTurns: any = Number.isSafeInteger(value.avgSpeedTurns) && value.avgSpeedTurns > 0 ? value.avgSpeedTurns : null;
  result.avgTokensPerSecond =
    avgSpeedTurns != null && isValidNonNegativeNumber(value.avgTokensPerSecond) && value.avgTokensPerSecond > 0 ? value.avgTokensPerSecond : null;
  result.avgSpeedTurns = result.avgTokensPerSecond != null ? avgSpeedTurns : null;

  const sameSourceAndTurn = Boolean(previous?.source === result.source && result.turnId && previous.turnId === result.turnId);
  const noTurnRewind: any =
    sameSourceAndTurn &&
    (result.steps == null || previous.steps == null || result.steps >= previous.steps) &&
    (result.turnTokens == null || previous.turnTokens == null || result.turnTokens >= previous.turnTokens) &&
    (result.totalTokens == null || previous.totalTokens == null || result.totalTokens >= previous.totalTokens);
  const hasPreviousValidSpeed =
    isValidNonNegativeNumber(previous?.tokensPerSecond) && previous.requestDurationMs > 0 && previous.timedRequests > 0 && previous.timedOutputTokens != null;
  const hasIncomingEvidence =
    value.requestTimingUnavailable === true ||
    isValidNonNegativeNumber(result.steps) ||
    isValidNonNegativeNumber(result.turnTokens) ||
    isValidNonNegativeNumber(result.totalTokens) ||
    isValidNonNegativeNumber(result.inputTokens) ||
    isValidNonNegativeNumber(result.outputTokens);

  const carryPreviousSpeed = () => {
    result.tokensPerSecond = previous.tokensPerSecond;
    result.requestDurationMs = previous.requestDurationMs;
    result.timedRequests = previous.timedRequests;
    result.timedOutputTokens = previous.timedOutputTokens;
    if (isValidNonNegativeNumber(previous.avgFirstTokenMs)) result.avgFirstTokenMs = previous.avgFirstTokenMs;
    if (isCodex && previous.requestTimingSource) {
      result.requestTimingSource = previous.requestTimingSource;
      if (previous.requestTimingVersion === 3) result.requestTimingVersion = 3;
    }
  };

  // 用户要求（TOKEN-004）：同一轮中偶尔单步读不到配对速度时不得立即清空闪烁，
  // 须按同 source、同 turnId 且累计 Token 未回退维护连续缺失计数 speedMissCount，连续满 N=3 步才隐藏实时速度（不显 —tk/s），重获有效速度后归零；
  // 后端显式标记 requestTimingUnavailable（瞬态读库失败）继续沿用原速度且不消耗缺失次数；换轮、回退或 totalIncomplete 时立即置 null。
  if (value.requestTimingUnavailable === true && noTurnRewind && result.totalIncomplete !== true) {
    if (result.tokensPerSecond == null && hasPreviousValidSpeed) {
      carryPreviousSpeed();
      result.speedMissCount = Number.isSafeInteger(previous?.speedMissCount) && previous.speedMissCount >= 0 ? previous.speedMissCount : 0;
    }
    if (
      result.avgTokensPerSecond == null &&
      isValidNonNegativeNumber(previous.avgTokensPerSecond) &&
      previous.avgTokensPerSecond > 0 &&
      Number.isSafeInteger(previous.avgSpeedTurns) &&
      previous.avgSpeedTurns > 0 &&
      Number.isSafeInteger(result.totalTokens) &&
      Number.isSafeInteger(previous.totalTokens) &&
      result.totalTokens >= previous.totalTokens
    ) {
      result.avgTokensPerSecond = previous.avgTokensPerSecond;
      result.avgSpeedTurns = previous.avgSpeedTurns;
    }
  } else if (result.tokensPerSecond == null && hasPreviousValidSpeed && hasIncomingEvidence && noTurnRewind && result.totalIncomplete !== true) {
    const prevMissCount = Number.isSafeInteger(previous?.speedMissCount) && previous.speedMissCount >= 0 ? previous.speedMissCount : 0;
    const nextMissCount = prevMissCount + 1;
    if (nextMissCount < COMPOSER_METRICS_SPEED_MISS_LIMIT) {
      carryPreviousSpeed();
      result.speedMissCount = nextMissCount;
    } else {
      result.speedMissCount = nextMissCount;
    }
  }
  result.cacheHitRate = isValidNonNegativeNumber(value.cacheHitRate) && value.cacheHitRate <= 1 ? value.cacheHitRate : null;
  result.billing = normalizeComposerBilling(value.billing);
  // 整会话累计 Token 未知或不完整时，禁止保留孤立的整会话累计费用。
  if (result.billing && (result.totalIncomplete === true || !Number.isSafeInteger(result.totalTokens))) {
    result.billing.sessionTotalCostUsd = null;
  }
  // 用户要求（2026-12-09）：累计金额不因当前数据暂未落地而置空。后端暂时算不出整会话金额（如价格表尚未就绪或短暂缺项）时，
  // 沿用同一会话上一次已算出的累计金额，等后端重新算出后再更新；仅同来源、累计 Token 未下降（未发生回退）且总量完整时沿用。
  // 本次后端已返回金额则始终以新值为准。调用点传入的 previous 均为同一会话同一来源的当前快照，换会话时已被重置。
  if (
    result.billing &&
    result.billing.sessionTotalCostUsd == null &&
    result.totalIncomplete !== true &&
    previous?.source === result.source &&
    isValidNonNegativeNumber(previous.billing?.sessionTotalCostUsd) &&
    Number.isSafeInteger(result.totalTokens) &&
    Number.isSafeInteger(previous.totalTokens) &&
    result.totalTokens >= previous.totalTokens
  )
    result.billing.sessionTotalCostUsd = previous.billing.sessionTotalCostUsd;
  result.cacheExpirySource = ["response", "request", "model-default"].includes(value.cacheExpirySource) ? value.cacheExpirySource : null;
  if (Object.hasOwn(value, "cacheRemainingMs")) {
    // 允许最长 24h 的已知 TTL；接收时折算为本机截止时间，避免手机与服务端时钟偏差，存档仅保留截止时间。
    result.cacheExpiresAtMs =
      Number.isSafeInteger(value.cacheRemainingMs) && value.cacheRemainingMs >= 0 && value.cacheRemainingMs <= 86_400_000
        ? Date.now() + value.cacheRemainingMs
        : null;
    // 同一次缓存观察不会因统计轮询或网络延迟重新续期；只有实际的新模型请求才能延长倒计时。
    if (
      result.cacheObservedAtMs != null &&
      result.cacheObservedAtMs === previous?.cacheObservedAtMs &&
      result.cacheTtlMs === previous.cacheTtlMs &&
      result.cacheExpirySource === previous.cacheExpirySource &&
      Number.isSafeInteger(previous.cacheExpiresAtMs) &&
      result.cacheExpiresAtMs != null
    )
      result.cacheExpiresAtMs = Math.min(result.cacheExpiresAtMs, previous.cacheExpiresAtMs);
  }
  // 用户要求（2026-12-09）：尚无数据时不显示统计底栏；仅凭 turnId 不能视为已有数据，
  // 只有实际返回的可展示底栏数值（速度/步数/本轮或累计用量）或明确缺口标记才返回快照。
  return composerMetricsHasTurn(result) || isValidNonNegativeNumber(result.totalTokens) || result.totalIncomplete ? result : null;
}
// 用户要求底栏、Token 详情与上下文用量共用统一 Token 简写（k / M / B，至多 1 位小数去尾零，边界自动进位）。
export function composerMetricsCompact(value?: any): any {
  return formatTokenCount(value);
}
export function composerMetricsDuration(value?: any): any {
  return formatDurationMs(value);
}
// 用户要求（2026-12-09）：删除底栏缓存项悬停气泡弹窗，不再写入 DOM title，估算依据仅保留在无障碍 aria-label 中。（LP-0498 按 6072e9be6 恢复）
export function composerMetricsCacheBasisLabel(cacheExpirySource?: string | null): string {
  if (cacheExpirySource === "response") return "响应缓存明细";
  if (cacheExpirySource === "request") return "请求缓存配置";
  if (cacheExpirySource === "model-default") return "模型默认规则";
  return "已有缓存证据";
}
export function composerMetricsCacheAccessibleLabel(
  cacheCountdown: { readonly label?: string } | null | undefined,
  cacheExpirySource?: string | null,
): string | null {
  if (!cacheCountdown?.label) return null;
  return `${cacheCountdown.label}，按${composerMetricsCacheBasisLabel(cacheExpirySource)}估算`;
}
export function composerMetricsCacheCountdown(value?: any, now: any = Date.now()): any {
  if (!Number.isSafeInteger(value?.cacheExpiresAtMs) || value.cacheExpiresAtMs < 0) return null;
  const remaining = value.cacheExpiresAtMs - now;
  if (remaining <= 0) return null;
  const seconds: any = Math.ceil(remaining / 1000),
    minutes = remaining >= 60_000;
  // 用户要求“总”之后显示缓存倒计时：60 秒起只显示分钟，不足 60 秒才显示秒，到期隐藏。
  const unit: any = minutes ? "分" : "秒",
    amount: any = minutes ? Math.floor(remaining / 60_000) : seconds;
  return {
    seconds,
    unit,
    amount,
    label: `缓存 ${amount}${unit}`,
    // 分钟展示只在下一次分钟变化时重绘，秒展示按秒更新；不能通过增加统计请求来驱动倒计时。
    nextUpdateMs: Math.max(1, minutes ? remaining - amount * 60_000 + 1 : remaining - (seconds - 1) * 1000),
  };
}
// 按 6072e9be6 恢复（LP-0352）：旧位置 assets/harness/features/composer/metrics.js:774-776
// 仅在存在有效非负总用量（totalTokens）时展示并计时缓存倒计时；无总用量时隐藏且不创建定时器。
export function resolveComposerMetricsCacheCountdown(snapshot?: any, now: any = Date.now()): any {
  if (!snapshot || !isValidNonNegativeNumber(snapshot.totalTokens)) return null;
  return composerMetricsCacheCountdown(snapshot, now);
}

export interface ComposerMetricsCacheTimerDeps {
  readonly setTimer?: (cb: () => void, delayMs: number) => unknown;
  readonly clearTimer?: (id: unknown) => void;
  readonly now?: () => number;
  readonly onTick: () => void;
  readonly isDocumentHidden?: () => boolean;
  readonly isPageLeaving?: () => boolean;
  readonly isOnline?: () => boolean;
  readonly doc?: {
    readonly hidden?: boolean;
    readonly addEventListener?: (type: string, listener: () => void) => void;
    readonly removeEventListener?: (type: string, listener: () => void) => void;
  } | null;
  readonly win?: {
    readonly addEventListener?: (type: string, listener: () => void) => void;
    readonly removeEventListener?: (type: string, listener: () => void) => void;
  } | null;
  readonly subscribePageLeaving?: (listener: () => void) => (() => void) | void;
}

export interface ComposerMetricsCacheTimerSnapshotLike {
  readonly totalTokens?: number | null;
  readonly cacheExpiresAtMs?: number | null;
}

export interface ComposerMetricsCacheTimerSyncParams {
  readonly snapshot: ComposerMetricsCacheTimerSnapshotLike | null | undefined;
  readonly sessionKey?: string | null;
  readonly connected?: boolean;
  readonly now?: number;
}

// 按 6072e9be6 恢复（LP-0352）：旧位置 assets/harness/features/composer/metrics.js:351-352,375,748-749,775,914-918
// 缓存倒计时在无总用量、切换会话、页面隐藏（document.hidden）、页面离开（pageLeaving / pagehide）及离线（connected=false）时均立即清理旧计时器并置 null。
export function createComposerMetricsCacheTimerController(deps: ComposerMetricsCacheTimerDeps) {
  const setTimer = deps.setTimer ?? ((cb: () => void, ms: number) => globalThis.setTimeout(cb, ms));
  const clearTimer = deps.clearTimer ?? ((id: unknown) => globalThis.clearTimeout(id as ReturnType<typeof setTimeout>));
  const now = deps.now ?? (() => Date.now());
  const doc = deps.doc !== undefined ? deps.doc : typeof document !== "undefined" ? document : null;
  const win = deps.win !== undefined ? deps.win : typeof window !== "undefined" ? window : null;

  let timerId: unknown = null;
  let disposed = false;
  let pageHiddenByEvent = false;
  let lastParams: ComposerMetricsCacheTimerSyncParams | null = null;
  let cleanupListeners: (() => void) | null = null;

  const isHidden = () => (deps.isDocumentHidden ? deps.isDocumentHidden() : Boolean(doc?.hidden === true));
  const isLeaving = () => (deps.isPageLeaving ? deps.isPageLeaving() : Boolean(getPageLeaving())) || pageHiddenByEvent;
  const isOnline = (params: ComposerMetricsCacheTimerSyncParams | null) => params?.connected !== false && (deps.isOnline ? deps.isOnline() : true);

  const stop = () => {
    if (timerId !== null && timerId !== undefined) {
      clearTimer(timerId);
      timerId = null;
    }
  };

  const sync = (params: ComposerMetricsCacheTimerSyncParams) => {
    stop();
    lastParams = params;
    if (disposed) return { cacheCountdown: null, timerId: null };
    const cacheCountdown = resolveComposerMetricsCacheCountdown(params.snapshot, params.now ?? now());
    if (isHidden() || isLeaving() || !isOnline(params) || !cacheCountdown?.nextUpdateMs) {
      return { cacheCountdown, timerId: null };
    }
    const expectedKey = params.sessionKey ?? null;
    timerId = setTimer(() => {
      timerId = null;
      if (disposed || isHidden() || isLeaving() || !lastParams || !isOnline(lastParams)) return;
      if ((lastParams.sessionKey ?? null) !== expectedKey) return;
      deps.onTick();
    }, cacheCountdown.nextUpdateMs);
    return { cacheCountdown, timerId };
  };

  const handleEnvironmentChange = () => {
    if (disposed) return;
    if (isHidden() || isLeaving()) {
      stop();
      return;
    }
    if (lastParams && isOnline(lastParams)) {
      sync({ ...lastParams, now: now() });
      deps.onTick();
    }
  };

  const attach = () => {
    disposed = false;
    cleanupListeners?.();
    const onVisibilityChange = () => handleEnvironmentChange();
    const onPageHide = () => {
      pageHiddenByEvent = true;
      stop();
    };
    const onPageShow = () => {
      pageHiddenByEvent = false;
      handleEnvironmentChange();
    };
    doc?.addEventListener?.("visibilitychange", onVisibilityChange);
    win?.addEventListener?.("pagehide", onPageHide);
    win?.addEventListener?.("pageshow", onPageShow);

    let lastObservedLeaving = Boolean(deps.isPageLeaving ? deps.isPageLeaving() : getPageLeaving());
    const unsubLeaving = deps.subscribePageLeaving
      ? deps.subscribePageLeaving(() => handleEnvironmentChange())
      : subscribeCoreState((next: { readonly pageLeaving?: boolean }) => {
          const nextLeaving = Boolean(next?.pageLeaving);
          if (nextLeaving === lastObservedLeaving) return;
          lastObservedLeaving = nextLeaving;
          handleEnvironmentChange();
        });

    const detach = () => {
      doc?.removeEventListener?.("visibilitychange", onVisibilityChange);
      win?.removeEventListener?.("pagehide", onPageHide);
      win?.removeEventListener?.("pageshow", onPageShow);
      if (typeof unsubLeaving === "function") unsubLeaving();
      if (cleanupListeners === detach) cleanupListeners = null;
      stop();
    };
    cleanupListeners = detach;
    return detach;
  };

  return {
    sync,
    stop,
    attach,
    getTimerId: () => timerId,
    isRunning: () => timerId !== null && timerId !== undefined,
    dispose: () => {
      disposed = true;
      cleanupListeners?.();
      stop();
      lastParams = null;
    },
  };
}
// 复用逐位滚动数字组件：供输入区底栏统计、底栏额度百分比与额度预测弹层共用；支持纯数字、$ 金额前缀、k/M/B/T 单位及 " Token" 后缀。
export function composerMetricsContext(): any {
  const owner: any = privateInputScope(session),
    instanceId: any = activeInstanceId();
  if (
    !owner ||
    !instanceId ||
    readMainSessionState().creating ||
    !readMainSessionState().selectedId ||
    readMainSessionState().thread?.id !== readMainSessionState().selectedId ||
    readMainSessionState().thread.viewKind === "subagent" ||
    readMainSessionState().thread.sideThreadClosed ||
    getPageLeaving() ||
    document.hidden ||
    session?.capabilities?.sessionMetrics !== true
  )
    return null;
  const backend: any = activeBackend();
  // 侧边只承认对应实例的独立统计源；Antigravity 侧边沿用 `antigravity-acp`，Codex 侧边使用 `codex-side`。
  const source: any =
    backend === "claude"
      ? "claude-native"
      : backend === "antigravity"
        ? "antigravity-acp"
        : readMainSessionState().thread.viewKind === "side" || readMainSessionState().thread.serviceSide === true
          ? "codex-side"
          : "codex-rollout";
  return {
    key: JSON.stringify([owner, instanceId, readMainSessionState().selectedId, source, readMainSessionState().selectionVersion, getNativeConnectionVersion()]),
    source,
    payload: { threadId: readMainSessionState().selectedId, instanceId, backend },
  };
}
export function composerMetricsLatestTurn(state?: any): any {
  if (
    state.turnsReference !== readMainSessionState().turns ||
    state.turnsSize !== readMainSessionState().turns.size ||
    state.messageVersion !== readMainSessionState().messageVersion
  ) {
    state.turnsReference = readMainSessionState().turns;
    state.turnsSize = readMainSessionState().turns.size;
    state.messageVersion = readMainSessionState().messageVersion;
    state.latestTurn = [...readMainSessionState().turns.values()].at(-1);
  }
  return state.latestTurn;
}
export function composerMetricsTurnTimings(turn?: any, source?: any): any {
  const intervals: any = [],
    compactions = new Map<any, any>();
  if (!Array.isArray(turn?.items) || turn.itemsComplete === false || turn.itemsNextCursor) return { tool: null, compaction: null };
  const milliseconds = (value: any) => Number.isSafeInteger(value) && value > 0;
  const bound = (exact: any, legacy: any, end: any = false) =>
    milliseconds(exact)
      ? exact
      : // Codex 旧轮次字段是秒级时间戳，结束边界包含最后一秒内的毫秒；新版毫秒边界直接使用。
        !milliseconds(legacy)
        ? null
        : legacy >= 100_000_000_000
          ? legacy
          : legacy * 1000 + (end ? 999 : 0);
  const lower: any = bound(turn.turnStartedAtMs, turn.startedAt);
  const upper: any = bound(turn.turnCompletedAtMs, turn.completedAt, true);
  const inTurn = (value: any) => milliseconds(value) && (lower == null || value >= lower) && (upper == null || value <= upper);
  const pair = (start: any, end: any, valid: any = inTurn) => (valid(start) && valid(end) && end >= start ? [start, end] : null);
  const claude = source === "claude-native";
  let toolObserved: any = false;
  for (const item of turn.items) {
    if (!item || typeof item.id !== "string" || !item.id) continue;
    const status: any = item.status?.type ?? item.status;
    if (["inProgress", "pending", "running", "unknown", "declined", "denied"].includes(status)) continue;
    // 原生时间和服务收帧时间分别成对；收帧可能晚于原生轮次结束，只按同一轮次/条目的身份归属。
    const observed: any = claude ? null : pair(item.hoverObservedStartedAtMs, item.hoverObservedCompletedAtMs, milliseconds);
    if (item.type === "contextCompaction") {
      // 用户要求只统计本轮压缩；附在正文末尾供阅读的手动压缩和未执行的压缩不计入。
      if (
        item.source === "manual" ||
        item.outcome === "noop" ||
        (item.completed !== true && status !== "completed" && !observed && !inTurn(item.completedAtMs))
      )
        continue;
      if ((milliseconds(item.startedAtMs) && !inTurn(item.startedAtMs)) || (milliseconds(item.completedAtMs) && !inTurn(item.completedAtMs))) continue;
      const duration: any = Number.isSafeInteger(item.durationMs) && item.durationMs >= 0 ? item.durationMs : null;
      // Claude 历史的两个展示时间可能分别来自 SDK 接收和转录，不是原生时间对；详情气泡与统计沿用同一条显式耗时。
      const native: any = claude ? null : pair(item.startedAtMs, item.completedAtMs),
        interval: any = native ?? observed;
      const elapsed: any = duration ?? (interval ? interval[1] - interval[0] : null);
      const key: any = item.nativeId || item.id,
        evidence: any = duration != null ? 2 : native ? 1 : 0;
      if (
        elapsed != null &&
        (!milliseconds(item.completedAtMs) || lower == null || item.completedAtMs - elapsed >= lower) &&
        evidence > (compactions.get(key)?.evidence ?? -1)
      )
        compactions.set(key, { elapsed, evidence });
      continue;
    }
    if (
      [
        "commandExecution",
        "fileChange",
        "mcpToolCall",
        "dynamicToolCall",
        "webSearch",
        "imageView",
        "imageGeneration",
        "collabAgentToolCall",
        "collabToolCall",
        "sleep",
      ].includes(item.type) &&
      !["AskUserQuestion", "ExitPlanMode", "request_user_input", "request_user_input_async", "request_permissions"].includes(item.tool)
    ) {
      const native: any = claude ? pair(item.toolCallAtMs, item.toolResultAtMs) : pair(item.startedAtMs, item.completedAtMs);
      if (native || observed) intervals.push(native ?? observed);
      if (!native && observed) toolObserved = true;
    }
  }
  // 同轮并行工具计算墙钟区间的并集，重叠部分不重复计时；缺少起止的调用不推算。
  intervals.sort((a: any, b: any) => a[0] - b[0]);
  let tool: any = 0,
    through: any = 0;
  for (const [start, end] of intervals) {
    tool += Math.max(0, end - Math.max(start, through));
    through = Math.max(through, end);
  }
  const compaction: any = [...compactions.values()].reduce((sum: any, entry: any) => sum + entry.elapsed, 0);
  return {
    tool: intervals.length ? tool : null,
    toolObserved,
    compaction: compactions.size && Number.isSafeInteger(compaction) ? compaction : null,
    compactionObserved: [...compactions.values()].some((entry: any) => entry.evidence === 0),
  };
}
// 用户要求“本轮耗时”与正文“已处理 / 用时”统一口径：
// 运行中按已知轮次起点（含 AGY 被动唤醒起点）实时计算墙钟 now - start，不再停滞在末次模型响应时刻；
// 结束后冻结为终态耗时（优先原生 turn.durationMs，其次后端 metrics.durationMs，再其次可靠起止时间），缺失起点时保留后端数据绝不隐藏。
export function composerMetricsTurnDuration(
  turn?: any,
  metrics?: any,
  { running = false, passiveActive = false, passiveStartedAtMs = null, now = Date.now() }: any = {},
): any {
  const ts = (value: any, ms: any = false) =>
    typeof value === "number" && Number.isFinite(value) && value > 0 ? (ms || value >= 100_000_000_000 ? value : value * 1000) : null;
  const hasFinalText = (item: any) =>
    (typeof item?.text === "string" && item.text.trim().length > 0) ||
    (Array.isArray(item?.content) && item.content.some((part: any) => typeof part?.text === "string" && part.text.trim().length > 0));
  const final: any = Array.isArray(turn?.items)
    ? turn.items.findLast(
        (item: any) =>
          item?.type === "agentMessage" &&
          item.phase === "final_answer" &&
          item.delivery !== "async" &&
          item.requestUserInputAsync == null &&
          hasFinalText(item),
      )
    : null;
  // 仅明确命中 AGY 被动唤醒（passiveActive === true）时才按被动唤醒起点计时；
  // 防止普通会话发送新轮或触发压缩时，把上一条已完成末轮误判为被动唤醒导致耗时消失或倒退。
  const passiveRunning: any = Boolean(running && turn && turn.status !== "inProgress" && passiveActive);
  const completedAt: any = turn ? (ts(turn.turnCompletedAtMs, true) ?? ts(turn.completedAt)) : null;
  const live: any = Boolean(running && turn && !final && (passiveRunning || (turn.status === "inProgress" && completedAt == null)));
  if (live) {
    const started: any = passiveRunning ? ts(passiveStartedAtMs, true) : (ts(turn.turnStartedAtMs, true) ?? ts(turn.startedAt));
    if (started != null) return { durationMs: Math.max(now - started, 0), live: true };
    if (isValidNonNegativeNumber(metrics?.durationMs)) return { durationMs: metrics.durationMs, live: false };
    return null;
  }
  if (isValidNonNegativeNumber(turn?.durationMs)) return { durationMs: turn.durationMs, live: false };
  // 与正文 activityPresentation 一致：终态或已开始输出 final_answer 时优先取精确毫秒起止，
  // 防止 Codex 流式输出 final_answer 期间回跳到滞后的 metrics.durationMs。
  const exactStart: any = turn ? ts(turn.turnStartedAtMs, true) : null;
  const exactEnd: any = turn ? (ts(turn.turnCompletedAtMs, true) ?? ts(final?.startedAtMs ?? final?.sentAtMs ?? final?.messageMetadata?.sentAtMs, true)) : null;
  if (exactStart != null && exactEnd != null && exactEnd >= exactStart) {
    return { durationMs: exactEnd - exactStart, live: false };
  }
  if (isValidNonNegativeNumber(metrics?.durationMs)) return { durationMs: metrics.durationMs, live: false };
  if (turn) {
    const started: any = exactStart ?? ts(turn.startedAt);
    const completed: any = completedAt ?? ts(final?.startedAtMs ?? final?.sentAtMs ?? final?.messageMetadata?.sentAtMs, true);
    if (started != null && completed != null && completed >= started) {
      return { durationMs: completed - started, live: false };
    }
  }
  return null;
}
const composerMetricsUsd = new Intl.NumberFormat("en-US", {
  style: "currency",
  currency: "USD",
  minimumFractionDigits: 2,
  maximumFractionDigits: 2,
});
function composerMetricsFee(value?: any): any {
  if (!isValidNonNegativeNumber(value)) return "—";
  return value > 0 && value < 0.005 ? "<$0.01" : composerMetricsUsd.format(value);
}
// 按 v0.1.3 基线还原（UIP-0168）：会话统计悬浮卡下半区 8 项性能与耗时展示顺序（对齐 baseline-src metrics.js:472）。
export const COMPOSER_METRICS_TIMING_DISPLAY_ORDER = ["输出速度", "平均速度", "平均首字", "缓存命中", "本轮耗时", "模型耗时", "工具耗时", "压缩耗时"] as const;
export function composerMetricsOrderTimings(timings?: ReadonlyArray<readonly [string, string | number]> | null): Array<[string, string]> {
  const timingValues = new Map<string, string | number>(timings ?? []);
  const ordered: Array<[string, string]> = [];
  for (const label of COMPOSER_METRICS_TIMING_DISPLAY_ORDER) {
    const value = timingValues.get(label);
    if (typeof value === "string" ? value.trim().length > 0 : typeof value === "number" && Number.isFinite(value)) {
      ordered.push([label, String(value)]);
    }
  }
  return ordered;
}
// 按 v0.1.3 基线还原（UIP-0178）：单项与整卡无障碍朗读摘要（含模型名、精确 Token 数及费用，对齐 baseline-src metrics.js:435-496）。
export function composerMetricsFieldAccessibleLabel(label: string, tokens: unknown, costUsd: unknown): string {
  const tokenText = Number.isSafeInteger(tokens) ? formatExactTokenCount(tokens as number) : "—";
  return `${label} ${tokenText} Token，费用 ${composerMetricsFee(costUsd)}`;
}
export function composerMetricsDetailAccessibleLabel(metrics?: any, hasTimings = false): string | null {
  if (!metrics) return null;
  let billing = metrics.billing;
  if (!billing) {
    const rows: Array<{ kind: string; tokens: number; costUsd: number | null }> = [];
    if (
      metrics.source !== "claude-native" &&
      Number.isSafeInteger(metrics.inputTokens) &&
      Number.isSafeInteger(metrics.cachedInputTokens) &&
      metrics.cachedInputTokens <= metrics.inputTokens
    ) {
      rows.push({ kind: "input", tokens: metrics.inputTokens - metrics.cachedInputTokens, costUsd: null });
    } else if (!metrics.source && Number.isSafeInteger(metrics.inputTokens) && !Number.isSafeInteger(metrics.cachedInputTokens)) {
      rows.push({ kind: "input", tokens: metrics.inputTokens, costUsd: null });
    }
    if (Number.isSafeInteger(metrics.outputTokens)) {
      rows.push({ kind: "output", tokens: metrics.outputTokens, costUsd: null });
    }
    if (Number.isSafeInteger(metrics.cachedInputTokens)) {
      rows.push({ kind: "cacheRead", tokens: metrics.cachedInputTokens, costUsd: metrics.cachedInputTokens === 0 ? 0 : null });
    }
    billing = { models: [], rows, totalTokens: metrics.turnTokens, totalCostUsd: null, sessionTotalCostUsd: null };
  }
  const byKind = new Map<string, any>((Array.isArray(billing.rows) ? billing.rows : []).map((row: any) => [row.kind, row]));
  const writes = ["cacheWrite5m", "cacheWrite1h", "cacheWrite"].map(kind => byKind.get(kind)).filter(row => row?.tokens > 0);
  const write = writes.length
    ? {
        tokens: writes.reduce((sum: number, row: any) => sum + row.tokens, 0),
        costUsd: writes.every((row: any) => isValidNonNegativeNumber(row.costUsd)) ? writes.reduce((sum: number, row: any) => sum + row.costUsd, 0) : null,
      }
    : null;
  const read = byKind.get("cacheRead") ?? (metrics.cachedInputTokens === 0 ? { tokens: 0, costUsd: 0 } : null);
  const fields: Array<[string, any]> = (
    [
      ["输入", byKind.get("input")],
      ["输出", byKind.get("output")],
      ["缓存读取", read],
      ["缓存写入", write],
    ] as Array<[string, any]>
  ).filter(([, row]) => Boolean(row));
  const totals: Array<[string, any]> = [];
  if (Number.isSafeInteger(billing.totalTokens) && billing.totalTokens >= 0) {
    totals.push(["本轮", { tokens: billing.totalTokens, costUsd: billing.totalCostUsd }]);
  }
  if (metrics.totalIncomplete !== true && Number.isSafeInteger(metrics.totalTokens) && metrics.totalTokens >= 0) {
    totals.push(["累计", { tokens: metrics.totalTokens, costUsd: billing.sessionTotalCostUsd ?? null }]);
  }
  if (!fields.length && !totals.length && !hasTimings) return null;
  const model = (Array.isArray(billing.models) ? billing.models.join(" / ") : "") || "Token 统计";
  return [
    model,
    ...fields.map(([label, row]) => composerMetricsFieldAccessibleLabel(label, row?.tokens, row?.costUsd)),
    ...totals.map(([label, row]) => composerMetricsFieldAccessibleLabel(label, row?.tokens, row?.costUsd)),
  ].join("。");
}
export interface ComposerMetricsTurnDurationContext {
  readonly sameTurn: boolean;
  readonly matchedTurn: Readonly<Record<string, unknown>> | null;
  readonly running: boolean;
  readonly passiveActive: boolean;
  readonly passiveStartedAtMs: number | null;
}

export interface ComposerMetricsDurationTimerDeps {
  readonly setTimer?: (cb: () => void, delayMs: number) => unknown;
  readonly clearTimer?: (id: unknown) => void;
  readonly onTick: () => void;
}

// 按 6072e9be6 恢复（LP-0320）：旧位置 assets/harness/features/composer/metrics.js:907-913
export function composerMetricsDurationNextTickDelayMs(durationMs: number): number {
  const normalized = Number.isFinite(durationMs) && durationMs >= 0 ? durationMs : 0;
  return Math.max(50, 1000 - (normalized % 1000) + 1);
}

// 按 6072e9be6 恢复（LP-0320）：旧位置 assets/harness/features/composer/metrics.js:898-913
// 仅在弹窗展开且本轮运行中时本地每秒刷新“本轮耗时”，不发起额外统计请求；关闭或终态立即停表。
export function createComposerMetricsDurationTimerController(deps: ComposerMetricsDurationTimerDeps) {
  const setTimer = deps.setTimer ?? ((cb: () => void, ms: number) => globalThis.setTimeout(cb, ms));
  const clearTimer = deps.clearTimer ?? ((id: unknown) => globalThis.clearTimeout(id as ReturnType<typeof setTimeout>));
  let timerId: unknown = null;

  const stop = () => {
    if (timerId !== null && timerId !== undefined) {
      clearTimer(timerId);
      timerId = null;
    }
  };

  return {
    sync(params: {
      readonly open: boolean;
      readonly turnDuration: { readonly durationMs: number; readonly live?: boolean } | null | undefined;
      readonly isOnline?: boolean;
      readonly canLiveTick?: boolean;
    }) {
      stop();
      if (!params.open || params.isOnline === false || params.canLiveTick === false || !params.turnDuration?.live) return false;
      const delayMs = composerMetricsDurationNextTickDelayMs(params.turnDuration.durationMs);
      timerId = setTimer(() => {
        timerId = null;
        deps.onTick();
      }, delayMs);
      return true;
    },
    isRunning: () => timerId !== null && timerId !== undefined,
    stop,
  };
}

// 按 v0.1.3 基线还原（UIP-0167 / baseline-src metrics.js:653-690）与 6072e9be6 恢复（LP-0320，metrics.js:835-850）：
// 按 metrics.turnId 匹配当前会话轮次记录，复用 composerMetricsTurnTimings 推导工具耗时与压缩耗时，
// 并附着本轮墙钟耗时上下文（含 AGY 被动唤醒与 Codex 流式 final_answer 冻结），供底栏与 Token 弹窗共用。
export function enrichComposerMetricsWithTurnTimings<T extends Record<string, unknown>>(
  snapshot: T | null | undefined,
  turns?: ReadonlyArray<Record<string, unknown>> | null,
  options?: {
    readonly isRunning?: boolean;
    readonly thread?: Readonly<Record<string, unknown>> | null;
    readonly compactionLocked?: boolean;
  },
):
  | (T & {
      readonly toolDurationMs?: number | null;
      readonly toolObserved?: boolean;
      readonly compactionDurationMs?: number | null;
      readonly compactionObserved?: boolean;
      readonly turnDurationContext?: ComposerMetricsTurnDurationContext | null;
    })
  | null {
  if (!snapshot) return null;
  const turnList = Array.isArray(turns) ? turns : [];
  const turnId = typeof snapshot.turnId === "string" && snapshot.turnId ? snapshot.turnId : "";
  const sourceTurn = turnId ? (turnList.find(turn => turn && (turn.id === turnId || turn.turnId === turnId)) ?? null) : null;
  const latestTurn = turnList.length > 0 ? (turnList[turnList.length - 1] ?? null) : null;
  const latestTurnId = typeof latestTurn?.id === "string" ? latestTurn.id : typeof latestTurn?.turnId === "string" ? latestTurn.turnId : "";
  const sameTurn = Boolean(!turnId || (latestTurnId && latestTurnId === turnId));
  const matchedTurn = sameTurn && latestTurn && (!turnId || latestTurnId === turnId) ? latestTurn : sourceTurn;
  const matchedTurnId = typeof matchedTurn?.id === "string" ? matchedTurn.id : typeof matchedTurn?.turnId === "string" ? matchedTurn.turnId : "";
  const thread = options?.thread ?? null;
  const passiveActive = Boolean(
    sameTurn &&
      matchedTurnId &&
      typeof thread?.passiveActiveTurnId === "string" &&
      thread.passiveActiveTurnId === matchedTurnId &&
      options?.compactionLocked !== true,
  );
  const passiveStartedAtMs =
    passiveActive && typeof thread?.passiveStartedAtMs === "number" && Number.isFinite(thread.passiveStartedAtMs) ? thread.passiveStartedAtMs : null;
  const turnDurationContext: ComposerMetricsTurnDurationContext | null =
    options !== undefined && matchedTurn
      ? {
          sameTurn,
          matchedTurn,
          running: Boolean(options.isRunning),
          passiveActive,
          passiveStartedAtMs,
        }
      : null;

  const derived = sourceTurn ? composerMetricsTurnTimings(sourceTurn, snapshot.source) : null;
  const hasDerivedTool = isValidNonNegativeNumber(derived?.tool);
  const hasDerivedCompaction = isValidNonNegativeNumber(derived?.compaction);
  if (!hasDerivedTool && !hasDerivedCompaction && !turnDurationContext) return snapshot;
  return {
    ...snapshot,
    ...(hasDerivedTool
      ? {
          toolDurationMs: derived.tool,
          toolObserved: Boolean(derived.toolObserved),
        }
      : {}),
    ...(hasDerivedCompaction
      ? {
          compactionDurationMs: derived.compaction,
          compactionObserved: Boolean(derived.compactionObserved),
        }
      : {}),
    ...(turnDurationContext ? { turnDurationContext } : {}),
  };
}
// 按 v0.1.3 基线还原（UIP-0168/UIP-0178）与 6072e9be6 恢复（LP-0320）：统一派生底栏统计分组、有序 8 项耗时列表、本轮墙钟状态与完整触发器无障碍摘要。
export function buildComposerMetricsPresentation(
  snapshot: any,
  {
    activeTurnDurationMs = null,
    cacheCountdown = null,
    now = Date.now(),
  }: { readonly activeTurnDurationMs?: number | null; readonly cacheCountdown?: { readonly label: string } | null; readonly now?: number } = {},
): {
  readonly barParts: string[];
  readonly orderedTimings: Array<[string, string]>;
  readonly modelDurationDetail: string | null;
  readonly summaryAria: string;
  readonly turnDuration: { readonly durationMs: number; readonly live: boolean } | null;
} | null {
  if (!snapshot) return null;
  const hasVisibleBarValue =
    isValidNonNegativeNumber(snapshot.tokensPerSecond) ||
    isValidNonNegativeNumber(snapshot.steps) ||
    isValidNonNegativeNumber(snapshot.turnTokens) ||
    isValidNonNegativeNumber(snapshot.totalTokens) ||
    snapshot.totalIncomplete === true;
  if (!hasVisibleBarValue) return null;

  const durationCtx = snapshot.turnDurationContext as ComposerMetricsTurnDurationContext | null | undefined;
  const turnDuration: { readonly durationMs: number; readonly live: boolean } | null = durationCtx
    ? composerMetricsTurnDuration(durationCtx.matchedTurn, snapshot, {
        // 仅当展示当前轮数据时才随运行态实时读秒；过渡期展示上一轮数据时保持上一轮冻结终态耗时。
        running: durationCtx.sameTurn && durationCtx.running,
        passiveActive: durationCtx.passiveActive,
        passiveStartedAtMs: durationCtx.passiveStartedAtMs,
        now,
      })
    : typeof activeTurnDurationMs === "number" && Number.isFinite(activeTurnDurationMs) && activeTurnDurationMs >= 0
      ? { durationMs: activeTurnDurationMs, live: false }
      : composerMetricsTurnDuration(null, snapshot, { now });
  // 按 v0.1.3 基线还原（UIP-0167）：向 composerMetricsTimingSummary 透传由轮次记录推导的工具/压缩耗时及计时来源标记。
  const timings = {
    tool: isValidNonNegativeNumber(snapshot.toolDurationMs) ? snapshot.toolDurationMs : null,
    toolObserved: snapshot.toolObserved === true,
    compaction: isValidNonNegativeNumber(snapshot.compactionDurationMs) ? snapshot.compactionDurationMs : null,
    compactionObserved: snapshot.compactionObserved === true,
  };
  const { timingData, details, modelDurationDetail } = composerMetricsTimingSummary(snapshot, {
    showSnapshot: true,
    turnDuration,
    timings,
  });
  const orderedTimings = composerMetricsOrderTimings(timingData);

  const barParts: string[] = [];
  if (isValidNonNegativeNumber(snapshot.tokensPerSecond) && snapshot.tokensPerSecond > 0) {
    barParts.push(`${Math.round(snapshot.tokensPerSecond)}tk/s`);
  }
  const roundParts: string[] = [];
  if (isValidNonNegativeNumber(snapshot.steps) && snapshot.steps > 0) roundParts.push(`${snapshot.steps}步`);
  if (isValidNonNegativeNumber(snapshot.turnTokens)) roundParts.push(composerMetricsCompact(snapshot.turnTokens));
  if (roundParts.length > 0) barParts.push(`本轮 ${roundParts.join(" ")}`);
  const hasTotalTokens = isValidNonNegativeNumber(snapshot.totalTokens);
  if (hasTotalTokens) barParts.push(`总 ${composerMetricsCompact(snapshot.totalTokens)}`);
  // 按 6072e9be6 恢复（LP-0352）：旧位置 assets/harness/features/composer/metrics.js:774-776；无总用量时隐藏缓存倒计时。
  if (hasTotalTokens && cacheCountdown?.label) barParts.push(cacheCountdown.label);
  if (barParts.length === 0) return null;

  const detailAccessibleLabel = composerMetricsDetailAccessibleLabel(snapshot, orderedTimings.length > 0);
  const description = details.join(" · ");
  const summaryAria = [barParts.join("，"), detailAccessibleLabel, modelDurationDetail, description].filter(Boolean).join("。");
  return { barParts, orderedTimings, modelDurationDetail, summaryAria, turnDuration };
}
// 按 v0.1.3 基线还原（UIP-0180）：按右侧额度触发器实测宽度 + 2px 写入 --composer-quota-width，
// 并在单行真实溢出时切换 data-overflow="true"（对齐 baseline-src metrics.js:300-317，桌面与手机共用）。
export function bindComposerFooterMetricsLayout(footerEl: HTMLElement | null, isSidePane: boolean): (() => void) | undefined {
  if (!footerEl) return undefined;
  const metricsBtn = footerEl.querySelector<HTMLElement>('[data-role="composer-metrics-trigger"]');
  if (!metricsBtn) return undefined;
  if (isSidePane) {
    metricsBtn.style.removeProperty("--composer-quota-width");
    delete metricsBtn.dataset.overflow;
    return undefined;
  }
  const syncLayout = () => {
    const quotaBtn = footerEl.querySelector<HTMLElement>('[data-role="claude-usage-trigger"]');
    const quotaWidth = quotaBtn && !quotaBtn.hidden ? quotaBtn.getBoundingClientRect().width : 0;
    metricsBtn.style.setProperty("--composer-quota-width", `${quotaWidth > 0 ? quotaWidth + 2 : 0}px`);
    const overflow = metricsBtn.clientWidth > 0 && metricsBtn.scrollWidth > metricsBtn.clientWidth + 0.5;
    if (overflow) metricsBtn.dataset.overflow = "true";
    else delete metricsBtn.dataset.overflow;
  };
  syncLayout();
  if (typeof ResizeObserver !== "function") return undefined;
  const observer = new ResizeObserver(syncLayout);
  observer.observe(footerEl);
  observer.observe(metricsBtn);
  const quotaBtn = footerEl.querySelector<HTMLElement>('[data-role="claude-usage-trigger"]');
  if (quotaBtn) observer.observe(quotaBtn);
  return () => observer.disconnect();
}
export function composerMetricsTimingSummary(value?: any, { showSnapshot = false, turnDuration = null, timings = null }: any = {}): any {
  const timingData: any = [],
    details: any = [];
  const detailSpeed: any = showSnapshot ? value?.tokensPerSecond : null;
  const avgSpeed: any = showSnapshot ? value?.avgTokensPerSecond : null;
  const avgSpeedText: any = isValidNonNegativeNumber(avgSpeed) && avgSpeed > 0 ? `${Math.round(avgSpeed)}tk/s` : null;
  // 平均首字优先采用同批已结算多步请求的均值（avgFirstTokenMs），缺失逐笔拆分时回退本轮首字耗时（firstTokenMs）。
  const avgFirstTokenMs: any = showSnapshot ? (isValidNonNegativeNumber(value?.avgFirstTokenMs) ? value.avgFirstTokenMs : value?.firstTokenMs) : null;
  if (isValidNonNegativeNumber(avgFirstTokenMs)) timingData.push(["平均首字", formatDurationMs(avgFirstTokenMs)]);
  if (showSnapshot && isValidNonNegativeNumber(turnDuration?.durationMs)) timingData.push(["本轮耗时", formatDuration(turnDuration.durationMs / 1000)]);
  if (showSnapshot && isValidNonNegativeNumber(value?.cacheHitRate)) timingData.push(["缓存命中", `${Number((value.cacheHitRate * 100).toFixed(1))}%`]);
  if (isValidNonNegativeNumber(detailSpeed)) timingData.push(["输出速度", `${Math.round(detailSpeed)}tk/s`]);
  if (avgSpeedText) timingData.push(["平均速度", avgSpeedText]);
  // 模型耗时为本轮已配对模型请求的完整耗时总和（含首字，直接作为输出速度分母）；卡片只显示纯耗时数值。
  const modelDuration: any = isValidNonNegativeNumber(detailSpeed) && composerRequestDuration(value);
  const modelDurationDetail: any = isValidNonNegativeNumber(detailSpeed) ? composerRequestDurationDetail(value) : null;
  if (modelDuration) timingData.push(["模型耗时", modelDuration]);
  if (avgSpeedText) {
    details.push(
      Number.isSafeInteger(value?.avgSpeedTurns) && value.avgSpeedTurns > 0
        ? `平均速度 ${avgSpeedText}（${value.avgSpeedTurns}轮均值）`
        : `平均速度 ${avgSpeedText}`,
    );
  }
  if (isValidNonNegativeNumber(avgFirstTokenMs)) details.push(`平均首字 ${composerMetricsDuration(avgFirstTokenMs)}`);
  if (showSnapshot && isValidNonNegativeNumber(turnDuration?.durationMs)) details.push(`本轮耗时 ${formatDuration(turnDuration.durationMs / 1000)}`);
  if (showSnapshot && isValidNonNegativeNumber(value?.cacheHitRate)) details.push(`缓存命中率 ${Number((value.cacheHitRate * 100).toFixed(1))}%`);
  if (timings?.tool != null) {
    const basis: any = value?.source === "claude-native" ? "（调用至结果）" : timings.toolObserved ? "（按事件计时）" : "";
    const formatted: any = formatDurationMs(timings.tool);
    details.push(`工具耗时 ${formatted}${basis}`);
    timingData.push(["工具耗时", formatted]);
  }
  if (timings?.compaction != null) {
    const formatted: any = formatDurationMs(timings.compaction);
    details.push(`上下文压缩耗时 ${formatted}${timings.compactionObserved ? "（按事件计时）" : ""}`);
    timingData.push(["压缩耗时", formatted]);
  }
  return { timingData, details, modelDurationDetail };
}
// 主面板与侧边面板共用的底栏 Token 指标渲染器（含数字滚动动画、缓存倒计时、点击详情弹窗与实时读秒定时器）。
export function tokenCount(value?: any): any {
  return formatTokenCount(value);
}
export function contextUsage(info?: any): any {
  const modelWindow: any = info?.modelContextWindow,
    value: any = info?.last?.totalTokens;
  const hasModelWindow: any = typeof modelWindow === "number" && Number.isFinite(modelWindow) && modelWindow > 0;
  // 用户要求所有实例共用 Codex 显示：模型容量优先，缺失时直接采用配置压缩窗口，不按提前压缩比例额外折算。
  const total: any = hasModelWindow ? modelWindow : info?.compaction?.windowTokens;
  if (typeof total !== "number" || !Number.isFinite(total) || total <= 0 || typeof value !== "number" || !Number.isFinite(value) || value < 0) return null;
  const used: any = Math.min(value, total);
  // 用户要求沿用 Codex 原有百分比：统一按用量除以所用容量四舍五入，不另用实例特有的原生百分比。
  return { used, total, percent: Math.round((used / total) * 100) };
}
// 精简用量提示，保留上次请求的统计口径及容量未知状态。
function contextUsageText(info: any = currentThreadDisplay()?.tokenUsage): any {
  const usage: any = contextUsage(info);
  if (usage) {
    return {
      value: `${tokenCount(usage.used)} / ${usage.percent}%，${tokenCount(usage.total)}`,
      description: `上次请求占用 ${formatExactTokenCount(usage.used)} / ${formatExactTokenCount(usage.total)} Token。`,
    };
  }
  // 用户允许容量未知时诚实降级：显示原生已知用量，但不估算容量或百分比；环形指示仍保持“—”。
  const value: any = info?.last?.totalTokens;
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? { value: `${tokenCount(value)} Token，容量尚未提供`, description: `上次请求占用 ${formatExactTokenCount(value)} Token；容量未知。` }
    : { value: "上下文信息尚未提供", description: "暂无上下文用量数据。" };
}
function clearContextUsageHover(): any {
  if (typeof contextUsageHover === "undefined" || !contextUsageHover) return;
  clearTimeout(contextUsageHover.timer);
  contextUsageHover = null;
}
export function compactUsageDescription(usage?: any): any {
  return usage ? `（已使用${usage.percent}%/${tokenCount(usage.total)}）` : "";
}

// 统一派生上下文占用圆环文案、无障碍朗读标签与进度百分比（供 ComposerFooterBar.tsx 共用）
export function buildContextUsageRingPresentation(
  resolvedInput: {
    readonly modelContextWindow?: number;
    readonly compaction?: { readonly windowTokens?: number };
    readonly last?: { readonly totalTokens?: number };
  } | null,
  hasExplicitInput: boolean,
  initialAriaLabel = "查看上下文用量",
): {
  readonly usage: { readonly used: number; readonly total: number; readonly percent: number } | null;
  readonly singleLineText: string;
  readonly ariaLabel: string;
  readonly percent: number;
} {
  const usage = resolvedInput ? contextUsage(resolvedInput) : null;
  const rawLastTokens = resolvedInput?.last?.totalTokens;
  const hasKnownLastTokens = typeof rawLastTokens === "number" && Number.isFinite(rawLastTokens) && rawLastTokens >= 0;
  const singleLineText = usage
    ? `${formatTokenCount(usage.used)} / ${usage.percent}%，${formatTokenCount(usage.total)}`
    : hasKnownLastTokens
      ? `${formatTokenCount(rawLastTokens!)} Token，容量尚未提供`
      : "上下文信息尚未提供";
  // 按 6072e9be6 恢复（LP-0469）：未传入用量对象时保留初始 aria-label="查看上下文用量"，收到用量后再更新详细朗读串。
  const ariaLabel = usage
    ? `${singleLineText}。上次请求占用 ${formatExactTokenCount(usage.used)} / ${formatExactTokenCount(usage.total)} Token。`
    : hasKnownLastTokens
      ? `${singleLineText}。上次请求占用 ${formatExactTokenCount(rawLastTokens!)} Token；容量未知。`
      : hasExplicitInput
        ? "上下文信息尚未提供。暂无上下文用量数据。"
        : initialAriaLabel;
  const percent = usage ? Math.max(0, Math.min(100, Number(usage.percent))) : 0;
  return { usage, singleLineText, ariaLabel, percent };
}
