// 输入区统计：会话 Token 统计与上下文用量提示。

import { $, element } from "../../ui/dom.js";
import { HOVER_POPUP_DELAY_MS, composerTooltips, sideTooltipPoint } from "../../ui/tooltip.js";
import { closePopup } from "../../ui/popup.js";
import { closeComposerMenus } from "../../core/actions.js";
import { formatDuration, formatDurationMs, formatExactTokenCount, formatTokenCount, isValidNonNegativeNumber } from "../../format.js";
import { getMainConversationPane, getMainPaneRef, readMainSessionState } from "../../core/pane-registry.js";
import { getConnected, getNativeConnectionVersion, getPageLeaving, session } from "../../core/state.js";
import { compactionLocked } from "../conversation/compaction.js";
import { activeBackend, isActiveThread, privateInputScope } from "../session/capabilities.js";
import { activeInstanceId } from "../session/instances.js";
import { currentThreadDisplay } from "../session/thread-cache.js";

export let contextUsageTip = null;
let contextUsageHover = null;
export let composerMetricsState = null;
export function setComposerMetricsState(value) {
  return (composerMetricsState = value);
}
export function composerMetricsHasTurn(value) {
  return ["tokensPerSecond", "steps", "turnTokens"].some(key => isValidNonNegativeNumber(value?.[key]));
}
// 用户要求（2026-12-09）：「模型耗时」卡片只显示纯耗时数值，不附带括号内的计步或来源说明，避免撑宽卡片或折行。
export function composerRequestDuration(metrics) {
  if (!(metrics?.requestDurationMs > 0) || !(metrics.timedRequests > 0)) return null;
  return formatDurationMs(metrics.requestDurationMs);
}
// 计步覆盖范围与代理/客户端计时来源仅保留在无障碍说明中（与工具耗时规范一致）。
export function composerRequestDurationDetail(metrics) {
  if (!(metrics?.requestDurationMs > 0) || !(metrics.timedRequests > 0)) return null;
  const detail = [];
  if (!Number.isSafeInteger(metrics.steps)) detail.push(`已计 ${metrics.timedRequests} 笔，总步数未知，${formatTokenCount(metrics.timedOutputTokens)} 输出`);
  else if (metrics.steps > metrics.timedRequests)
    detail.push(`${metrics.timedRequests}/${metrics.steps}步，${formatTokenCount(metrics.timedOutputTokens)} 输出`);
  const source = { client: "客户端计时", proxy: "代理计时", mixed: "代理与客户端计时" }[metrics.requestTimingSource];
  if (source) detail.push(source);
  return detail.length ? `模型耗时 ${formatDurationMs(metrics.requestDurationMs)}（${detail.join("；")}）` : null;
}
function normalizeComposerBilling(value) {
  if (!value || !Array.isArray(value.rows) || value.rows.length > 6) return null;
  const kinds = ["input", "output", "cacheRead", "cacheWrite5m", "cacheWrite1h", "cacheWrite"];
  const rows = [],
    seen = new Set();
  for (const row of value.rows) {
    if (!kinds.includes(row?.kind) || seen.has(row.kind) || !Number.isSafeInteger(row.tokens) || row.tokens < 0) return null;
    seen.add(row.kind);
    rows.push({ kind: row.kind, tokens: row.tokens, costUsd: isValidNonNegativeNumber(row.costUsd) ? row.costUsd : null });
  }
  const totalTokens = Number.isSafeInteger(value.totalTokens) && value.totalTokens >= 0 ? value.totalTokens : null;
  const complete = totalTokens != null && rows.reduce((sum, row) => sum + row.tokens, 0) === totalTokens && rows.every(row => row.costUsd != null);
  return {
    models: Array.isArray(value.models)
      ? [...new Set(value.models.filter(model => typeof model === "string" && model.trim() && model.length <= 256))].slice(0, 16)
      : [],
    rows,
    totalTokens,
    totalCostUsd: complete && isValidNonNegativeNumber(value.totalCostUsd) ? value.totalCostUsd : null,
    sessionTotalCostUsd: isValidNonNegativeNumber(value.sessionTotalCostUsd) ? value.sessionTotalCostUsd : null,
  };
}
export function normalizeComposerMetrics(value, previous = null) {
  if (
    !value ||
    !["codex-rollout", "codex-side", "claude-native", "antigravity-acp"].includes(value.source) ||
    typeof value.turnId !== "string" ||
    value.turnId.length > 120
  )
    return null;
  const result = { source: value.source, turnId: value.turnId };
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
  const isCodex = result.source === "codex-rollout" || result.source === "codex-side";
  // 代理耗时一直来自上游；旧客户端缓存可能含超时后积压的钩子，只有带往返确认的 v3 才可恢复。
  const validSource = value.requestTimingSource === "proxy" || (value.requestTimingVersion === 3 && ["client", "mixed"].includes(value.requestTimingSource));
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
  // 用户要求（2026-12-10）：保留后端按会话内各有效轮次输出速度算术平均计算出的平均速度与参与轮数（单轮有效时同样显示；排除 0 速度）。
  const avgSpeedTurns = Number.isSafeInteger(value.avgSpeedTurns) && value.avgSpeedTurns > 0 ? value.avgSpeedTurns : null;
  result.avgTokensPerSecond =
    avgSpeedTurns != null && isValidNonNegativeNumber(value.avgTokensPerSecond) && value.avgTokensPerSecond > 0 ? value.avgTokensPerSecond : null;
  result.avgSpeedTurns = result.avgTokensPerSecond != null ? avgSpeedTurns : null;
  // 后端瞬态读库失败（如 WAL/SHM 切换瞬间、跨提交放弃或 WSL 探针超时）不等于“已确认无计时”：
  // 仅当后端显式标记 requestTimingUnavailable、同来源同轮次且未发生步数/用量回退时，沿用上次已确认的速度与耗时，
  // 避免速度在瞬态波动期闪隐；新轮次、回退或后端已确认空计时（无该标记）均不沿用。
  if (value.requestTimingUnavailable === true && previous?.source === result.source && result.turnId && previous.turnId === result.turnId) {
    const noTurnRewind =
      (result.steps == null || previous.steps == null || result.steps >= previous.steps) &&
      (result.turnTokens == null || previous.turnTokens == null || result.turnTokens >= previous.turnTokens) &&
      (result.totalTokens == null || previous.totalTokens == null || result.totalTokens >= previous.totalTokens);
    if (noTurnRewind) {
      if (
        result.tokensPerSecond == null &&
        isValidNonNegativeNumber(previous.tokensPerSecond) &&
        previous.requestDurationMs > 0 &&
        previous.timedRequests > 0 &&
        previous.timedOutputTokens != null
      ) {
        result.tokensPerSecond = previous.tokensPerSecond;
        result.requestDurationMs = previous.requestDurationMs;
        result.timedRequests = previous.timedRequests;
        result.timedOutputTokens = previous.timedOutputTokens;
        if (isValidNonNegativeNumber(previous.avgFirstTokenMs)) result.avgFirstTokenMs = previous.avgFirstTokenMs;
        if (isCodex && previous.requestTimingSource) {
          result.requestTimingSource = previous.requestTimingSource;
          if (previous.requestTimingVersion === 3) result.requestTimingVersion = 3;
        }
      }
      if (
        result.avgTokensPerSecond == null &&
        result.totalIncomplete !== true &&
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
export function composerMetricsCompact(value) {
  return formatTokenCount(value);
}
export function composerMetricsDuration(value) {
  return formatDurationMs(value);
}
export function composerMetricsCacheCountdown(value, now = Date.now()) {
  if (!Number.isSafeInteger(value?.cacheExpiresAtMs) || value.cacheExpiresAtMs < 0) return null;
  const remaining = value.cacheExpiresAtMs - now;
  if (remaining <= 0) return null;
  const seconds = Math.ceil(remaining / 1000),
    minutes = remaining >= 60_000;
  // 用户要求“总”之后显示缓存倒计时：60 秒起只显示分钟，不足 60 秒才显示秒，到期隐藏。
  const unit = minutes ? "分" : "秒",
    amount = minutes ? Math.floor(remaining / 60_000) : seconds;
  return {
    seconds,
    unit,
    amount,
    label: `缓存 ${amount}${unit}`,
    // 分钟展示只在下一次分钟变化时重绘，秒展示按秒更新；不能通过增加统计请求来驱动倒计时。
    nextUpdateMs: Math.max(1, minutes ? remaining - amount * 60_000 + 1 : remaining - (seconds - 1) * 1000),
  };
}
// 复用逐位滚动数字组件：供输入区底栏统计、底栏额度百分比与额度预测弹层共用；支持纯数字、$ 金额前缀、k/M/B/T 单位及 " Token" 后缀。
export function composerMetricNumber(state, key, value, format = String) {
  state.metricNumbers ||= new Map();
  let record = state.metricNumbers.get(key);
  const text = format(value);
  if (!record) {
    const node = element("span", "composer-metric-number"),
      label = element("span", "composer-metric-value", text);
    node.append(label);
    record = { node, label, value, text, dispose: null };
    state.metricNumbers.set(key, record);
    // 用户要求无数据时隐藏；首次取得数值直接展示，不从虚构的零开始计数。
    return node;
  }
  if (record.text === text) {
    record.value = value;
    return record.node;
  }
  const previous = record.value,
    previousText = record.text;
  record.dispose?.();
  record.value = value;
  record.text = text;
  record.label.textContent = text;
  if (typeof record.node.animate !== "function" || typeof matchMedia !== "function" || matchMedia("(prefers-reduced-motion: reduce)").matches)
    return record.node;
  const direction = value > previous ? 1 : -1,
    animations = [];
  let overlay = null;
  const before = /^(\$?)(\d+)(?:\.(\d+))?([kMBT]?)( Token)?$/u.exec(previousText);
  const after = /^(\$?)(\d+)(?:\.(\d+))?([kMBT]?)( Token)?$/u.exec(text);
  if (before && after && before[1] === after[1] && before[4] === after[4] && (before[5] || "") === (after[5] || "")) {
    const decimals = Math.max(before[3]?.length || 0, after[3]?.length || 0);
    const start = Math.round(Number(`${before[2]}.${before[3] || "0"}`) * 10 ** decimals);
    const end = Math.round(Number(`${after[2]}.${after[3] || "0"}`) * 10 ** decimals);
    const jobs = [];
    overlay = element("span", "composer-metric-rolling");
    overlay.setAttribute("aria-hidden", "true");
    const character = (char, old, place) => {
      const digit = /\d/u.test(char),
        cell = element("span", `composer-metric-character${digit ? " composer-metric-digit" : ""}`);
      cell.dataset.character = char;
      if (digit) {
        const from = /\d/u.test(old) ? Number(old) : 0,
          to = Number(char);
        const distance = direction > 0 ? (to - from + 10) % 10 : (from - to + 10) % 10;
        const changes = Math.abs(Math.floor(end / place) - Math.floor(start / place));
        // 用户要求逐位向上递增、向下递减；小变化逐个经过，大跳变最多滚一圈加目标差值，避免手机长时间空转。
        const steps = changes <= 19 && changes % 10 === distance ? changes : 10 + distance;
        if (changes || !/\d/u.test(old)) {
          const sequence = Array.from({ length: steps + 1 }, (_, index) => String((from + ((direction * index) % 10) + 10) % 10));
          if (direction < 0) sequence.reverse();
          const track = element("span", "composer-metric-track");
          track.dataset.digits = sequence.join("\n");
          cell.dataset.character = "";
          cell.append(track);
          jobs.push({ cell, track, steps, position: Math.round(Math.log10(place)), appearing: !/\d/u.test(old) });
        }
      }
      overlay.append(cell);
    };
    for (const prefix of after[1]) character(prefix, prefix, 1);
    for (let index = 0; index < after[2].length; ++index) {
      const position = after[2].length - index - 1;
      character(after[2][index], before[2].at(-position - 1) || "", 10 ** (position + decimals));
    }
    if (after[3]) {
      character(".", ".", 1);
      for (let index = 0; index < after[3].length; ++index) character(after[3][index], before[3]?.[index] || "0", 10 ** (decimals - index - 1));
    }
    for (const unit of after[4]) character(unit, unit, 1);
    for (const tail of after[5] || "") character(tail, tail, 1);
    if (jobs.length) {
      record.node.append(overlay);
      record.node.classList.add("composer-metric-animating");
      // 最低位先动，高位最多错开 5 × 24ms；总时长限制为 320–700ms，低于既有 2 秒统计刷新间隔。
      const duration = Math.min(700, Math.max(320, Math.max(...jobs.map(job => job.steps)) * 45));
      const lowest = Math.min(...jobs.map(job => job.position));
      for (const job of jobs) {
        const delay = Math.min(5, job.position - lowest) * 24;
        animations.push(
          job.track.animate(
            [{ transform: `translateY(${direction > 0 ? 0 : -job.steps}em)` }, { transform: `translateY(${direction > 0 ? -job.steps : 0}em)` }],
            { duration: duration - delay, delay, fill: "both", easing: "cubic-bezier(.2,.65,.3,1)" },
          ),
        );
        if (job.appearing) animations.push(job.cell.animate([{ opacity: 0 }, { opacity: 1 }], { duration: duration - delay, delay, fill: "both" }));
      }
    } else overlay = null;
  }
  if (!animations.length) {
    // k/M/B/T 单位或显示精度变化时整体过渡，不能把旧单位下的数字套在新单位上滚动。
    animations.push(
      record.node.animate(
        [
          { transform: `translateY(${direction > 0 ? ".4" : "-.4"}em)`, opacity: 0.4 },
          { transform: "translateY(0)", opacity: 1 },
        ],
        { duration: 320, easing: "ease-out" },
      ),
    );
  }
  const dispose = () => {
    if (record.dispose !== dispose) return;
    record.dispose = null;
    for (const animation of animations) animation.cancel();
    overlay?.remove();
    record.node.classList.remove("composer-metric-animating");
  };
  record.dispose = dispose;
  // 新值在动画完成前到达时取消旧动画；旧 Promise 不得清理新数字，读屏与复制仍采用真实最终值。
  void Promise.all(animations.map(animation => animation.finished)).then(dispose, dispose);
  return record.node;
}
export function composerMetricsContext() {
  const owner = privateInputScope(session),
    instanceId = activeInstanceId();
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
  const backend = activeBackend();
  // 侧边只承认对应实例的独立统计源；Antigravity 侧边沿用 `antigravity-acp`，Codex 侧边使用 `codex-side`。
  const source =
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
export function resetComposerMetrics() {
  if (composerMetricsState) {
    clearTimeout(composerMetricsState.timer);
    clearTimeout(composerMetricsState.cacheTimer);
    clearTimeout(composerMetricsState.durationTimer);
    composerMetricsState.controller?.abort();
    for (const record of composerMetricsState.metricNumbers?.values() || []) record.dispose?.();
  }
  composerMetricsState = null;
  const node = getMainPaneRef("metricsNode");
  if (node) {
    node.hidden = true;
    // 切换/重开后旧数字状态已释放，即使缓存文本相同也须重新绑定，后续实测更新才能继续滚动。
    delete node.dataset.metrics;
    delete node.dataset.overflow;
    composerTooltips?.clearContent?.(node);
  }
}
export function fitComposerMetrics() {
  const node = getMainPaneRef("metricsNode");
  if (!node || node.hidden) {
    if (node?.dataset) delete node.dataset.overflow;
    return;
  }
  const quota = getMainPaneRef("claudeUsageBtn");
  // 用户审定手机底栏方案 1：仅保留 2px 盒子缝（配左侧 0 右内边距与右侧 2px 左内边距，文字间最小 4px），
  // 相比原 8px 避让空隙多释放 8px 给左侧 Token 统计；仅在单行真实溢出时开启 10px 透明渐隐，不遮挡背景图。
  node.style.setProperty("--composer-quota-width", `${quota && !quota.hidden ? quota.getBoundingClientRect().width + 2 : 0}px`);
  const wraps = Boolean(node.closest?.(".conversation-pane--side,.related-session-view"));
  const scrollWidth = Number(node.scrollWidth),
    clientWidth = Number(node.clientWidth);
  const overflow = !wraps && Number.isFinite(scrollWidth) && Number.isFinite(clientWidth) && clientWidth > 0 && scrollWidth > clientWidth + 0.5;
  if (overflow) node.dataset.overflow = "true";
  else delete node.dataset.overflow;
  composerTooltips?.reposition?.(node);
}
export function composerMetricsLatestTurn(state) {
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
export function composerMetricsTurnTimings(turn, source) {
  const intervals = [],
    compactions = new Map();
  if (!Array.isArray(turn?.items) || turn.itemsComplete === false || turn.itemsNextCursor) return { tool: null, compaction: null };
  const milliseconds = value => Number.isSafeInteger(value) && value > 0;
  const bound = (exact, legacy, end = false) =>
    milliseconds(exact)
      ? exact
      : // Codex 旧轮次字段是秒级时间戳，结束边界包含最后一秒内的毫秒；新版毫秒边界直接使用。
        !milliseconds(legacy)
        ? null
        : legacy >= 100_000_000_000
          ? legacy
          : legacy * 1000 + (end ? 999 : 0);
  const lower = bound(turn.turnStartedAtMs, turn.startedAt);
  const upper = bound(turn.turnCompletedAtMs, turn.completedAt, true);
  const inTurn = value => milliseconds(value) && (lower == null || value >= lower) && (upper == null || value <= upper);
  const pair = (start, end, valid = inTurn) => (valid(start) && valid(end) && end >= start ? [start, end] : null);
  const claude = source === "claude-native";
  let toolObserved = false;
  for (const item of turn.items) {
    if (!item || typeof item.id !== "string" || !item.id) continue;
    const status = item.status?.type ?? item.status;
    if (["inProgress", "pending", "running", "unknown", "declined", "denied"].includes(status)) continue;
    // 原生时间和服务收帧时间分别成对；收帧可能晚于原生轮次结束，只按同一轮次/条目的身份归属。
    const observed = claude ? null : pair(item.hoverObservedStartedAtMs, item.hoverObservedCompletedAtMs, milliseconds);
    if (item.type === "contextCompaction") {
      // 用户要求只统计本轮压缩；附在正文末尾供阅读的手动压缩和未执行的压缩不计入。
      if (
        item.source === "manual" ||
        item.outcome === "noop" ||
        (item.completed !== true && status !== "completed" && !observed && !inTurn(item.completedAtMs))
      )
        continue;
      if ((milliseconds(item.startedAtMs) && !inTurn(item.startedAtMs)) || (milliseconds(item.completedAtMs) && !inTurn(item.completedAtMs))) continue;
      const duration = Number.isSafeInteger(item.durationMs) && item.durationMs >= 0 ? item.durationMs : null;
      // Claude 历史的两个展示时间可能分别来自 SDK 接收和转录，不是原生时间对；详情气泡与统计沿用同一条显式耗时。
      const native = claude ? null : pair(item.startedAtMs, item.completedAtMs),
        interval = native ?? observed;
      const elapsed = duration ?? (interval ? interval[1] - interval[0] : null);
      const key = item.nativeId || item.id,
        evidence = duration != null ? 2 : native ? 1 : 0;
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
      const native = claude ? pair(item.toolCallAtMs, item.toolResultAtMs) : pair(item.startedAtMs, item.completedAtMs);
      if (native || observed) intervals.push(native ?? observed);
      if (!native && observed) toolObserved = true;
    }
  }
  // 同轮并行工具计算墙钟区间的并集，重叠部分不重复计时；缺少起止的调用不推算。
  intervals.sort((a, b) => a[0] - b[0]);
  let tool = 0,
    through = 0;
  for (const [start, end] of intervals) {
    tool += Math.max(0, end - Math.max(start, through));
    through = Math.max(through, end);
  }
  const compaction = [...compactions.values()].reduce((sum, entry) => sum + entry.elapsed, 0);
  return {
    tool: intervals.length ? tool : null,
    toolObserved,
    compaction: compactions.size && Number.isSafeInteger(compaction) ? compaction : null,
    compactionObserved: [...compactions.values()].some(entry => entry.evidence === 0),
  };
}
// 用户要求“本轮耗时”与正文“已处理 / 用时”统一口径：
// 运行中按已知轮次起点（含 AGY 被动唤醒起点）实时计算墙钟 now - start，不再停滞在末次模型响应时刻；
// 结束后冻结为终态耗时（优先原生 turn.durationMs，其次后端 metrics.durationMs，再其次可靠起止时间），缺失起点时保留后端数据绝不隐藏。
export function composerMetricsTurnDuration(turn, metrics, { running = false, passiveActive = false, passiveStartedAtMs = null, now = Date.now() } = {}) {
  const ts = (value, ms = false) =>
    typeof value === "number" && Number.isFinite(value) && value > 0 ? (ms || value >= 100_000_000_000 ? value : value * 1000) : null;
  const hasFinalText = item =>
    (typeof item?.text === "string" && item.text.trim().length > 0) ||
    (Array.isArray(item?.content) && item.content.some(part => typeof part?.text === "string" && part.text.trim().length > 0));
  const final = Array.isArray(turn?.items)
    ? turn.items.findLast(
        item =>
          item?.type === "agentMessage" &&
          item.phase === "final_answer" &&
          item.delivery !== "async" &&
          item.requestUserInputAsync == null &&
          hasFinalText(item),
      )
    : null;
  // 仅明确命中 AGY 被动唤醒（passiveActive === true）时才按被动唤醒起点计时；
  // 防止普通会话发送新轮或触发压缩时，把上一条已完成末轮误判为被动唤醒导致耗时消失或倒退。
  const passiveRunning = Boolean(running && turn && turn.status !== "inProgress" && passiveActive);
  const completedAt = turn ? (ts(turn.turnCompletedAtMs, true) ?? ts(turn.completedAt)) : null;
  const live = Boolean(running && turn && !final && (passiveRunning || (turn.status === "inProgress" && completedAt == null)));
  if (live) {
    const started = passiveRunning ? ts(passiveStartedAtMs, true) : (ts(turn.turnStartedAtMs, true) ?? ts(turn.startedAt));
    if (started != null) return { durationMs: Math.max(now - started, 0), live: true };
    if (isValidNonNegativeNumber(metrics?.durationMs)) return { durationMs: metrics.durationMs, live: false };
    return null;
  }
  if (isValidNonNegativeNumber(turn?.durationMs)) return { durationMs: turn.durationMs, live: false };
  // 与正文 activityPresentation 一致：终态或已开始输出 final_answer 时优先取精确毫秒起止，
  // 防止 Codex 流式输出 final_answer 期间回跳到滞后的 metrics.durationMs。
  const exactStart = turn ? ts(turn.turnStartedAtMs, true) : null;
  const exactEnd = turn ? (ts(turn.turnCompletedAtMs, true) ?? ts(final?.startedAtMs ?? final?.sentAtMs ?? final?.messageMetadata?.sentAtMs, true)) : null;
  if (exactStart != null && exactEnd != null && exactEnd >= exactStart) {
    return { durationMs: exactEnd - exactStart, live: false };
  }
  if (isValidNonNegativeNumber(metrics?.durationMs)) return { durationMs: metrics.durationMs, live: false };
  if (turn) {
    const started = exactStart ?? ts(turn.startedAt);
    const completed = completedAt ?? ts(final?.startedAtMs ?? final?.sentAtMs ?? final?.messageMetadata?.sentAtMs, true);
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
function composerMetricsFee(value) {
  if (!isValidNonNegativeNumber(value)) return "—";
  return value > 0 && value < 0.005 ? "<$0.01" : composerMetricsUsd.format(value);
}
export function composerMetricsDetail(metrics, timings) {
  let billing = metrics.billing;
  if (!billing) {
    const rows = [];
    // 旧服务/缓存缺少缓存拆分时不把含缓存的总输入当成未缓存输入，也不按命中率反推 Token。
    if (
      metrics.source !== "claude-native" &&
      Number.isSafeInteger(metrics.inputTokens) &&
      Number.isSafeInteger(metrics.cachedInputTokens) &&
      metrics.cachedInputTokens <= metrics.inputTokens
    )
      rows.push({ kind: "input", tokens: metrics.inputTokens - metrics.cachedInputTokens, costUsd: null });
    if (Number.isSafeInteger(metrics.outputTokens)) rows.push({ kind: "output", tokens: metrics.outputTokens, costUsd: null });
    if (Number.isSafeInteger(metrics.cachedInputTokens))
      rows.push({ kind: "cacheRead", tokens: metrics.cachedInputTokens, costUsd: metrics.cachedInputTokens === 0 ? 0 : null });
    billing = { models: [], rows, totalTokens: metrics.turnTokens, totalCostUsd: null, sessionTotalCostUsd: null };
  }
  const byKind = new Map(billing.rows.map(row => [row.kind, row]));
  const writes = ["cacheWrite5m", "cacheWrite1h", "cacheWrite"].map(kind => byKind.get(kind)).filter(row => row?.tokens > 0);
  // 各档缓存写入汇总为一个项目，只相加未舍入费用；任何实际写入缺价都不能显示部分金额。
  const write = writes.length
    ? {
        tokens: writes.reduce((sum, row) => sum + row.tokens, 0),
        costUsd: writes.every(row => isValidNonNegativeNumber(row.costUsd)) ? writes.reduce((sum, row) => sum + row.costUsd, 0) : null,
      }
    : null;
  const read = byKind.get("cacheRead") ?? (metrics.cachedInputTokens === 0 ? { tokens: 0, costUsd: 0 } : null);
  // 用户要求无内容的项目不留空位：先过滤，再按输入、输出、读取、写入的顺序连续排列；已知零值仍保留。
  const fields = [
    ["输入", byKind.get("input"), "input"],
    ["输出", byKind.get("output"), "output"],
    ["缓存读取", read, "read"],
    ["缓存写入", write, "write"],
  ].filter(([, row]) => row);
  // 用户确认方案 A：原单行“合计”改为同排双列汇总行（左“本轮”、右“累计”），复用等宽两列 subgrid 轨道；
  // 任一侧总量缺失时省略对应项，仅剩一项时跨满整行不留空洞；费用未知时保留 Token 并将费用显示为“—”。
  const totals = [];
  if (Number.isSafeInteger(billing.totalTokens) && billing.totalTokens >= 0) {
    totals.push(["本轮", { tokens: billing.totalTokens, costUsd: billing.totalCostUsd }, "turn-total"]);
  }
  if (metrics.totalIncomplete !== true && Number.isSafeInteger(metrics.totalTokens) && metrics.totalTokens >= 0) {
    totals.push(["累计", { tokens: metrics.totalTokens, costUsd: billing.sessionTotalCostUsd ?? null }, "session-total"]);
  }
  const timingValues = new Map(timings);
  // 用户确认（2026-12-10）：下半区按 8 项等宽双列排序（常规无压缩 7 项，含压缩 8 项 4 行满排对称）：
  // 输出速度 = 本轮输出 Token ÷ 本轮模型耗时（均含首字），平均速度 = 会话各有效轮次输出速度算术均值（单轮有效时亦显示），
  // 平均首字优先展示多步均值，其余耗时依次顺延，不改输入框底栏。
  const timingFields = ["输出速度", "平均速度", "平均首字", "缓存命中", "本轮耗时", "模型耗时", "工具耗时", "压缩耗时"]
    .map(label => [label, timingValues.get(label)])
    .filter(([, value]) => (typeof value === "string" ? value.trim().length > 0 : typeof value === "number" && Number.isFinite(value)));
  if (!fields.length && !totals.length && !timingFields.length) return null;
  const accessible = (label, row) =>
    `${label} ${Number.isSafeInteger(row?.tokens) ? formatExactTokenCount(row.tokens) : "—"} Token，费用 ${composerMetricsFee(row?.costUsd)}`;
  // 用户要求（2026-12-09）：同轮调用多个模型时以 " / " 拼接展示。
  const model = billing.models.join(" / ") || "Token 统计";
  const structureKey = JSON.stringify([
    metrics.turnId,
    model,
    fields,
    totals,
    timingFields.map(([label, value]) => [label, label === "本轮耗时" ? null : value]),
  ]);
  const turnDurationText = timingValues.get("本轮耗时") ?? null;
  return {
    key: JSON.stringify([metrics.turnId, model, fields, totals, timingFields]),
    structureKey,
    patch(node, previous) {
      if (!previous || previous.structureKey !== structureKey || turnDurationText == null) return false;
      const valueNode = node?.querySelector?.('[data-metric-timing="本轮耗时"] b');
      if (!valueNode) return false;
      if (valueNode.textContent !== turnDurationText) valueNode.textContent = turnDurationText;
      return true;
    },
    label: [model, ...fields.map(([label, row]) => accessible(label, row)), ...totals.map(([label, row]) => accessible(label, row))].join("。"),
    render(node) {
      // 点击固定和悬停使用同一张无表头的详情卡；用户不需要右上关闭按钮，原触发器、外部点击和 Esc 收起。
      const header = element("div", "composer-metrics-detail-header");
      const title = element("strong", "", model);
      title.title = model;
      header.append(title);
      node.append(header);
      const body = element("div", "composer-metrics-detail-body");
      if (fields.length || totals.length) {
        const usage = element("div", "composer-metrics-detail-usage");
        usage.setAttribute("role", "list");
        usage.setAttribute("aria-label", "Token 和估算费用");
        const buildField = ([label, field, slot]) => {
          const row = element("div", "composer-metrics-detail-field");
          row.dataset.slot = slot;
          row.setAttribute("role", "listitem");
          row.setAttribute("aria-label", accessible(label, field));
          const value = element("span", "composer-metrics-detail-value");
          const text = element("span", "composer-metrics-detail-text", composerMetricsCompact(field?.tokens));
          text.append(element("span", "composer-metrics-detail-fee", ` / ${composerMetricsFee(field?.costUsd)}`));
          value.append(text);
          row.append(element("span", "composer-metrics-detail-label", label), value);
          return row;
        };
        for (const entry of fields) usage.append(buildField(entry));
        if (totals.length) {
          const totalsRow = element("div", `composer-metrics-detail-totals${totals.length === 1 ? " is-single" : ""}`);
          totalsRow.setAttribute("role", "presentation");
          for (const entry of totals) totalsRow.append(buildField(entry));
          usage.append(totalsRow);
        }
        body.append(usage);
      }
      if (timingFields.length) {
        const details = element("div", "composer-metrics-detail-timings");
        // 保持既有阅读顺序，但缺项后从左到右补位，不再保留固定左右列和成对行的空容器。
        for (const [label, value] of timingFields) {
          const item = element("span", "composer-metrics-detail-timing-item");
          item.dataset.metricTiming = label;
          item.append(element("span", "composer-metrics-detail-label", label), element("b", "", value));
          details.append(item);
        }
        body.append(details);
      }
      node.append(body);
    },
  };
}
// 主面板与侧边面板共用弹窗下半区指标与无障碍摘要拼接（用户要求 2026-12-10）：
// 8 项顺序由 composerMetricsDetail 统一排布，平均速度仅进入弹窗与无障碍说明，不改输入框底栏。
export function composerMetricsTimingSummary(value, { showSnapshot = false, turnDuration = null, timings = null } = {}) {
  const timingData = [],
    details = [];
  const detailSpeed = showSnapshot ? value?.tokensPerSecond : null;
  const avgSpeed = showSnapshot ? value?.avgTokensPerSecond : null;
  const avgSpeedText = isValidNonNegativeNumber(avgSpeed) && avgSpeed > 0 ? `${Math.round(avgSpeed)}tk/s` : null;
  // 平均首字优先采用同批已结算多步请求的均值（avgFirstTokenMs），缺失逐笔拆分时回退本轮首字耗时（firstTokenMs）。
  const avgFirstTokenMs = showSnapshot ? (isValidNonNegativeNumber(value?.avgFirstTokenMs) ? value.avgFirstTokenMs : value?.firstTokenMs) : null;
  if (isValidNonNegativeNumber(avgFirstTokenMs)) timingData.push(["平均首字", formatDurationMs(avgFirstTokenMs)]);
  if (showSnapshot && isValidNonNegativeNumber(turnDuration?.durationMs)) timingData.push(["本轮耗时", formatDuration(turnDuration.durationMs / 1000)]);
  if (showSnapshot && isValidNonNegativeNumber(value?.cacheHitRate)) timingData.push(["缓存命中", `${Number((value.cacheHitRate * 100).toFixed(1))}%`]);
  if (isValidNonNegativeNumber(detailSpeed)) timingData.push(["输出速度", `${Math.round(detailSpeed)}tk/s`]);
  if (avgSpeedText) timingData.push(["平均速度", avgSpeedText]);
  // 模型耗时为本轮已配对模型请求的完整耗时总和（含首字，直接作为输出速度分母）；卡片只显示纯耗时数值。
  const modelDuration = isValidNonNegativeNumber(detailSpeed) && composerRequestDuration(value);
  const modelDurationDetail = isValidNonNegativeNumber(detailSpeed) ? composerRequestDurationDetail(value) : null;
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
    const basis = value?.source === "claude-native" ? "（调用至结果）" : timings.toolObserved ? "（按事件计时）" : "";
    const formatted = formatDurationMs(timings.tool);
    details.push(`工具耗时 ${formatted}${basis}`);
    timingData.push(["工具耗时", formatted]);
  }
  if (timings?.compaction != null) {
    const formatted = formatDurationMs(timings.compaction);
    details.push(`上下文压缩耗时 ${formatted}${timings.compactionObserved ? "（按事件计时）" : ""}`);
    timingData.push(["压缩耗时", formatted]);
  }
  return { timingData, details, modelDurationDetail };
}
// 主面板与侧边面板共用的底栏 Token 指标渲染器（含数字滚动动画、缓存倒计时、点击详情弹窗与实时读秒定时器）。
export function renderMetricsIntoNode(
  node,
  state,
  {
    getLatestTurn,
    getTurnById,
    getMessageVersion = null,
    getThread,
    isRunning,
    isCompactionLocked,
    isStateActive,
    isOnline,
    canLiveTick,
    getContextKey,
    onAfterRender = null,
  } = {},
) {
  if (state) {
    clearTimeout(state.cacheTimer);
    state.cacheTimer = null;
    clearTimeout(state.durationTimer);
    state.durationTimer = null;
  }
  if (!node) return;
  // 用户要求（2026-12-09）：
  // 1. 底部统计在数据尚未生成前保持隐藏，只有已有数据时才显示；
  // 2. 底部绝不显示“—tk/s”占位；新轮首个有效数据尚未生成前继续完整显示上一轮已有数据（含速度），待新数据生成后一并替换。
  const latest = typeof getLatestTurn === "function" ? getLatestTurn(state) : null;
  const value = state?.value;
  node.hidden = !value;
  if (!value) {
    if (node.dataset && Object.hasOwn(node.dataset, "overflow")) delete node.dataset.overflow;
    composerTooltips?.clearContent?.(node);
    return;
  }
  const sameTurn = Boolean(latest?.id && latest.id === value.turnId);
  const labels = [],
    round = [];
  // 未提供的单项不放“—”占位；已有实测值继续完整显示，直到收到可展示的新轮次统计后一并替换。
  const speed = value.tokensPerSecond;
  if (isValidNonNegativeNumber(speed)) labels.push(`${Math.round(speed)}tk/s`);
  if (isValidNonNegativeNumber(value.steps)) round.push(`${value.steps}步`);
  if (isValidNonNegativeNumber(value.turnTokens)) round.push(composerMetricsCompact(value.turnTokens));
  if (round.length) labels.push(`本轮 ${round.join(" ")}`);
  if (isValidNonNegativeNumber(value.totalTokens)) labels.push(`总 ${composerMetricsCompact(value.totalTokens)}`);
  const cache = isValidNonNegativeNumber(value.totalTokens) ? composerMetricsCacheCountdown(value) : null;
  if (cache) labels.push(cache.label);
  node.hidden = !labels.length;
  if (node.hidden) {
    if (node.dataset && Object.hasOwn(node.dataset, "overflow")) delete node.dataset.overflow;
    composerTooltips?.clearContent?.(node);
    return;
  }
  const signature = JSON.stringify([labels, cache ? value.cacheExpirySource : null]);
  if (node.dataset.metrics !== signature) {
    node.dataset.metrics = signature;
    const groups = [],
      used = new Set();
    const number = (key, amount, format) => {
      used.add(key);
      return composerMetricNumber(state, key, amount, format);
    };
    if (isValidNonNegativeNumber(speed)) {
      const group = element("span", "composer-metric-group");
      group.append(
        number("speed", speed, amount => String(Math.round(amount))),
        element("span", "", "tk/s"),
      );
      groups.push(group);
    }
    if (round.length) {
      const group = element("span", "composer-metric-group", "本轮 ");
      if (isValidNonNegativeNumber(value.steps)) group.append(number("steps", value.steps), element("span", "", "步"));
      if (isValidNonNegativeNumber(value.turnTokens)) {
        if (isValidNonNegativeNumber(value.steps)) group.append(element("span", "", " "));
        group.append(number("turnTokens", value.turnTokens, composerMetricsCompact));
      }
      groups.push(group);
    }
    if (isValidNonNegativeNumber(value.totalTokens)) {
      const group = element("span", "composer-metric-group", "总 ");
      group.append(number("totalTokens", value.totalTokens, composerMetricsCompact));
      groups.push(group);
    }
    if (cache) {
      const group = element("span", "composer-metric-group", "缓存 ");
      // 用户要求（2026-12-09）：删除底栏缓存项悬停气泡弹窗，不再写入 DOM title，估算依据仅保留在无障碍 aria-label 中。
      const basis = { response: "响应缓存明细", request: "请求缓存配置", "model-default": "模型默认规则" }[value.cacheExpirySource] || "已有缓存证据";
      group.setAttribute("aria-label", `${cache.label}，按${basis}估算`);
      // 切换分/秒时使用独立数字记录，避免 1 分变为 59 秒被当作缓存时间增加。
      group.append(number(`cache-${cache.unit}`, cache.amount), element("span", "", cache.unit));
      groups.push(group);
    }
    for (const [key, record] of state.metricNumbers || []) {
      if (!used.has(key)) {
        record.dispose?.();
        state.metricNumbers.delete(key);
      }
    }
    node.replaceChildren(...groups);
  }
  // 用户要求工具和压缩耗时只进入对应轮次的 Token 弹窗，不改底栏及其他页面；未返回字段整项省略。
  // 用户要求（2026-12-09）：新一轮已发起但新轮 Token 数据尚未更新时，点击弹窗仍须正常打开并继续显示上一轮已有数据，
  // 待新一轮数据返回后再无缝刷新为新一轮数据（切换会话/授权/连接代次仍由 resetComposerMetrics 清理）。
  // 弹窗与纯文本摘要共用 formatDurationMs / formatDuration 紧凑英文耗时格式，避免中英混杂。
  const hasMetricsSnapshot = Boolean(state?.value);
  const showSnapshot = sameTurn || hasMetricsSnapshot;
  const thread = typeof getThread === "function" ? getThread() : null;
  const sourceTurn = value.turnId && typeof getTurnById === "function" ? (getTurnById(value.turnId) ?? null) : null;
  const matchedTurn = sameTurn && latest && (!value.turnId || latest.id === value.turnId) ? latest : hasMetricsSnapshot ? sourceTurn : null;
  const passiveActive = Boolean(sameTurn && matchedTurn?.id && thread?.passiveActiveTurnId === matchedTurn.id && !isCompactionLocked?.());
  const passiveStartedAtMs = passiveActive ? (thread.passiveStartedAtMs ?? null) : null;
  const running = Boolean(isRunning?.());
  const turnDuration = showSnapshot
    ? composerMetricsTurnDuration(matchedTurn, value, {
        // 仅当展示当前轮数据时才随运行态实时读秒；过渡期展示上一轮数据时保持上一轮冻结终态耗时。
        running: sameTurn && running,
        passiveActive,
        passiveStartedAtMs,
      })
    : null;
  let turnTimings = null;
  if (state?.value && sourceTurn) {
    if (typeof getMessageVersion === "function") {
      const messageVersion = getMessageVersion();
      if (state.timingTurn !== sourceTurn || state.timingMessageVersion !== messageVersion) {
        state.timingTurn = sourceTurn;
        state.timingMessageVersion = messageVersion;
        state.timings = composerMetricsTurnTimings(sourceTurn, value.source);
      }
      turnTimings = state.timings;
    } else {
      turnTimings = composerMetricsTurnTimings(sourceTurn, value.source);
    }
  }
  const { timingData, details, modelDurationDetail } = composerMetricsTimingSummary(value, {
    showSnapshot,
    turnDuration,
    timings: turnTimings,
  });
  const description = details.join(" · ");
  // 复用编辑区现有主题弹层组件，不再创建一套配色或监听器；
  // 用户要求 Token 统计弹窗改为点击出现、去除 hover 出现逻辑，不再写入 DOM 原生 title，由 composerTooltips.update 与 aria-label 承载摘要。
  const content = showSnapshot ? composerMetricsDetail(value, timingData) : null;
  node.setAttribute("role", "button");
  node.setAttribute("aria-haspopup", "dialog");
  node.setAttribute("aria-label", [labels.join("，"), content?.label, modelDurationDetail, description].filter(Boolean).join("。"));
  const rerender = () =>
    renderMetricsIntoNode(node, state, {
      getLatestTurn,
      getTurnById,
      getMessageVersion,
      getThread,
      isRunning,
      isCompactionLocked,
      isStateActive,
      isOnline,
      canLiveTick,
      getContextKey,
      onAfterRender,
    });
  composerTooltips?.setHooks?.(node, {
    beforeOpen() {
      if (isStateActive?.(state) && node.isConnected) rerender();
    },
    onOpen() {
      if (isStateActive?.(state) && node.isConnected) rerender();
    },
    onClose() {
      if (isStateActive?.(state)) {
        clearTimeout(state.durationTimer);
        state.durationTimer = null;
      }
    },
  });
  composerTooltips?.update?.(node, description, content);
  onAfterRender?.();
  if (isOnline?.() && canLiveTick?.() && node.isConnected && turnDuration?.live && composerTooltips?.isOpen?.(node)) {
    // 仅在弹窗展开且本轮运行中时本地每秒刷新“本轮耗时”，不发起额外统计请求。
    const nextTickMs = Math.max(50, 1000 - (turnDuration.durationMs % 1000) + 1);
    state.durationTimer = setTimeout(() => {
      if (isOnline?.() && isStateActive?.(state) && getContextKey?.() === state.key && node.isConnected && composerTooltips?.isOpen?.(node)) rerender();
    }, nextTickMs);
  }
  if (isOnline?.() && cache?.nextUpdateMs) {
    state.cacheTimer = setTimeout(() => {
      if (isOnline?.() && isStateActive?.(state) && getContextKey?.() === state.key && node.isConnected) rerender();
    }, cache.nextUpdateMs);
  }
}
export function renderComposerMetrics() {
  const node = getMainPaneRef("metricsNode"),
    state = composerMetricsState;
  const mainPane = getMainConversationPane();
  renderMetricsIntoNode(node, state, {
    getLatestTurn: current => (current ? composerMetricsLatestTurn(current) : null),
    getTurnById: turnId => readMainSessionState().turns.get(turnId) ?? null,
    getMessageVersion: () => readMainSessionState().messageVersion,
    getThread: currentThreadDisplay,
    // 优先读取主面板权威 isActiveThread（覆盖 AGY 被动唤醒 waiting 审批态），与正文及侧边面板同口径。
    isRunning: () => (typeof mainPane?.isActiveThread === "function" ? mainPane.isActiveThread() : isActiveThread()),
    isCompactionLocked: () => compactionLocked(),
    isStateActive: current => composerMetricsState === current,
    isOnline: getConnected,
    canLiveTick: () => !document.hidden && !getPageLeaving(),
    getContextKey: () => composerMetricsContext()?.key,
    onAfterRender: fitComposerMetrics,
  });
}
export function tokenCount(value) {
  return formatTokenCount(value);
}
export function contextUsage(info) {
  const modelWindow = info?.modelContextWindow,
    value = info?.last?.totalTokens;
  const hasModelWindow = typeof modelWindow === "number" && Number.isFinite(modelWindow) && modelWindow > 0;
  // 用户要求所有实例共用 Codex 显示：模型容量优先，缺失时直接采用配置压缩窗口，不按提前压缩比例额外折算。
  const total = hasModelWindow ? modelWindow : info?.compaction?.windowTokens;
  if (typeof total !== "number" || !Number.isFinite(total) || total <= 0 || typeof value !== "number" || !Number.isFinite(value) || value < 0) return null;
  const used = Math.min(value, total);
  // 用户要求沿用 Codex 原有百分比：统一按用量除以所用容量四舍五入，不另用实例特有的原生百分比。
  return { used, total, percent: Math.round((used / total) * 100) };
}
// 精简用量提示，保留上次请求的统计口径及容量未知状态。
function contextUsageText(info = currentThreadDisplay()?.tokenUsage) {
  const usage = contextUsage(info);
  if (usage) {
    return {
      value: `${tokenCount(usage.used)} / ${usage.percent}%，${tokenCount(usage.total)}`,
      description: `上次请求占用 ${formatExactTokenCount(usage.used)} / ${formatExactTokenCount(usage.total)} Token。`,
    };
  }
  // 用户允许容量未知时诚实降级：显示原生已知用量，但不估算容量或百分比；环形指示仍保持“—”。
  const value = info?.last?.totalTokens;
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? { value: `${tokenCount(value)} Token，容量尚未提供`, description: `上次请求占用 ${formatExactTokenCount(value)} Token；容量未知。` }
    : { value: "上下文信息尚未提供", description: "暂无上下文用量数据。" };
}
function clearContextUsageHover() {
  if (typeof contextUsageHover === "undefined" || !contextUsageHover) return;
  clearTimeout(contextUsageHover.timer);
  contextUsageHover = null;
}
export function closeContextUsageTip() {
  clearContextUsageHover();
  if (!contextUsageTip) return;
  const { node, trigger, closeTimer } = contextUsageTip;
  contextUsageTip = null;
  clearTimeout(closeTimer);
  trigger.setAttribute("aria-expanded", "false");
  trigger.removeAttribute("aria-describedby");
  if (node.hasAttribute("popover") && node.matches(":popover-open")) node.hidePopover();
  node.remove();
}
export function fitContextUsageTip() {
  if (!contextUsageTip) return;
  const { node, trigger, point } = contextUsageTip;
  if (!trigger.isConnected || trigger.hidden || trigger.closest?.("[hidden],[inert]")) {
    closeContextUsageTip();
    return;
  }
  const viewport = window.visualViewport,
    gap = 4,
    padding = 8;
  const top = viewport?.offsetTop || 0,
    left = viewport?.offsetLeft || 0;
  const width = viewport?.width || window.innerWidth,
    height = viewport?.height || window.innerHeight;
  const box = trigger.getBoundingClientRect();
  if (box.bottom <= top || box.top >= top + height || box.right <= left || box.left >= left + width) {
    closeContextUsageTip();
    return;
  }
  const anchorTop = point?.y ?? box.top,
    anchorBottom = point?.y ?? box.bottom;
  const above = Math.max(0, anchorTop - top - gap - padding);
  const below = Math.max(0, top + height - anchorBottom - gap - padding);
  const availableWidth = Math.max(0, width - padding * 2),
    maxWidth = Math.min(300, availableWidth);
  node.style.width = "max-content";
  node.style.minWidth = `${Math.min(140, maxWidth)}px`;
  node.style.maxWidth = `${maxWidth}px`;
  node.style.maxHeight = `${Math.min(height * 0.8, Math.max(above, below))}px`;
  const upwards = below < node.getBoundingClientRect().height && above > below;
  node.style.maxHeight = `${Math.min(height * 0.8, upwards ? above : below)}px`;
  const actual = node.getBoundingClientRect();
  // 侧边鼠标提示使用悬停点；点击固定、触屏及键盘仍使用用量环的位置。
  const preferredLeft = point ? point.x - actual.width / 2 : box.left;
  node.style.left = `${Math.max(left + padding, Math.min(preferredLeft, left + width - actual.width - padding))}px`;
  node.style.top = `${Math.max(
    top + padding,
    Math.min(upwards ? anchorTop - gap - actual.height : anchorBottom + gap, top + height - actual.height - padding),
  )}px`;
  node.dataset.direction = upwards ? "up" : "down";
}
export function updateContextUsageFor(trigger, info) {
  if (!trigger) return;
  const usage = contextUsage(info),
    text = contextUsageText(info);
  let ring = $(".context-usage-ring", trigger);
  if (!ring) {
    ring = element("span", "context-usage-ring");
    ring.setAttribute("aria-hidden", "true");
    trigger.append(ring);
  }
  ring.textContent = usage ? `${usage.percent}%` : "—";
  ring.style.setProperty("--context-progress", `${(usage?.percent || 0) * 3.6}deg`);
  trigger.setAttribute("aria-label", `${text.value}。${text.description}`);
  if (contextUsageTip?.trigger === trigger) {
    const { node } = contextUsageTip;
    if (node.firstElementChild.textContent !== text.value) node.firstElementChild.textContent = text.value;
    fitContextUsageTip();
  }
}
export function updateContextUsage() {
  const trigger = getMainPaneRef("contextInfoBtn");
  if (!trigger) return;
  const info = currentThreadDisplay()?.tokenUsage,
    usage = contextUsage(info),
    text = contextUsageText(info);
  let ring = $(".context-usage-ring", trigger);
  if (!ring) {
    ring = element("span", "context-usage-ring");
    ring.setAttribute("aria-hidden", "true");
    trigger.append(ring);
  }
  ring.textContent = usage ? `${usage.percent}%` : "—";
  ring.style.setProperty("--context-progress", `${(usage?.percent || 0) * 3.6}deg`);
  trigger.setAttribute("aria-label", `${text.value}。${text.description}`);
  if (contextUsageTip?.trigger === trigger) {
    const { node } = contextUsageTip;
    if (node.firstElementChild.textContent !== text.value) node.firstElementChild.textContent = text.value;
    fitContextUsageTip();
  }
}
function showContextUsageTip(pinned = false, point = null, triggerOverride = null, getTokenUsage = null, tooltipId = "") {
  if (typeof clearContextUsageHover === "function") clearContextUsageHover();
  const trigger = triggerOverride || getMainPaneRef("contextInfoBtn");
  if (!trigger?.isConnected) return;
  if (contextUsageTip?.trigger === trigger) {
    clearTimeout(contextUsageTip.closeTimer);
    contextUsageTip.pinned ||= pinned;
    contextUsageTip.point = contextUsageTip.pinned ? null : point;
    fitContextUsageTip();
    return;
  }
  closePopup();
  closeComposerMenus();
  const node = element("div", "ui-popup context-usage-tooltip");
  const resolvedTooltipId = tooltipId || trigger.getAttribute?.("aria-controls") || "context-usage-tooltip";
  node.id = resolvedTooltipId;
  node.setAttribute("role", "tooltip");
  // 用户要求与 Codex 一致，只显示用量、百分比和容量，不再增加 Claude 或压缩配置说明行。
  // 用户要求用量文字颜色对齐 Codex 正文，不能沿用 muted 提示色；仍只显示原有单行用量。
  node.append(element("div", "context-usage-value"));
  contextUsageTip = { node, trigger, pinned, point, closeTimer: null };
  trigger.setAttribute("aria-expanded", "true");
  trigger.setAttribute("aria-describedby", node.id);
  if (typeof node.showPopover === "function") node.setAttribute("popover", "manual");
  document.body.append(node);
  if (triggerOverride && typeof getTokenUsage === "function") updateContextUsageFor(trigger, getTokenUsage());
  else updateContextUsage();
  if (contextUsageTip?.node !== node) return;
  if (node.hasAttribute("popover")) node.showPopover();
  fitContextUsageTip();
  node.onpointerenter = () => clearTimeout(contextUsageTip?.closeTimer);
  node.onpointerleave = scheduleContextUsageTipClose;
}
function scheduleContextUsageTipClose() {
  const tip = contextUsageTip;
  if (!tip || tip.pinned || (document.activeElement === tip.trigger && document.documentElement.dataset.inputModality === "keyboard")) return;
  clearTimeout(tip.closeTimer);
  tip.closeTimer = setTimeout(() => {
    if (contextUsageTip === tip) closeContextUsageTip();
  }, 120);
}
function scheduleContextUsageTipOpen(trigger, point = null, getTokenUsage = null, tooltipId = "") {
  if (contextUsageTip?.trigger === trigger) {
    clearTimeout(contextUsageTip.closeTimer);
    contextUsageTip.point = contextUsageTip.pinned ? null : point;
    fitContextUsageTip();
    return;
  }
  clearContextUsageHover();
  // 用户要求 hover 触发气泡弹窗至少延迟 300ms 后再显示，避免鼠标经过上下文环时立即闪出。
  const pending = { trigger, point, timer: null };
  pending.timer = setTimeout(() => {
    if (contextUsageHover !== pending) return;
    contextUsageHover = null;
    if (!trigger.isConnected || trigger.hidden || trigger.closest?.("[hidden],[inert]")) return;
    showContextUsageTip(false, pending.point, getTokenUsage ? trigger : null, getTokenUsage, tooltipId);
  }, HOVER_POPUP_DELAY_MS);
  contextUsageHover = pending;
}
export function mountContextUsageFor(trigger, { getTokenUsage, prompt = null, tooltipId = "" } = {}) {
  if (!trigger) return;
  trigger.onclick = () => {
    if (contextUsageTip?.trigger === trigger && contextUsageTip.pinned) closeContextUsageTip();
    else showContextUsageTip(true, null, trigger, getTokenUsage, tooltipId);
  };
  trigger.onpointerenter = event => {
    if (event.pointerType === "mouse") scheduleContextUsageTipOpen(trigger, sideTooltipPoint(event, trigger), getTokenUsage, tooltipId);
  };
  trigger.onpointermove = event => {
    if (contextUsageHover?.trigger === trigger && event.pointerType === "mouse") {
      contextUsageHover.point = sideTooltipPoint(event, trigger) ?? contextUsageHover.point;
    }
  };
  trigger.onpointerleave = () => {
    clearContextUsageHover();
    scheduleContextUsageTipClose();
  };
  trigger.onfocus = () => {
    if (document.documentElement.dataset.inputModality === "keyboard") showContextUsageTip(false, null, trigger, getTokenUsage, tooltipId);
  };
  trigger.onblur = () => {
    clearContextUsageHover();
    if (!contextUsageTip?.pinned) scheduleContextUsageTipClose();
  };
  trigger.onpointerdown = event => {
    if (event.isPrimary && event.button === 0 && prompt && document.activeElement === prompt) event.preventDefault();
  };
}
export function mountContextUsage() {
  mountContextUsageFor(getMainPaneRef("contextInfoBtn"), {
    prompt: getMainPaneRef("prompt"),
    tooltipId: "context-usage-tooltip",
  });
}
export function compactUsageDescription(usage) {
  return usage ? `（已使用${usage.percent}%/${tokenCount(usage.total)}）` : "";
}
