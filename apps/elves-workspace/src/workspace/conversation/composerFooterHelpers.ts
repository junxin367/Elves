// ComposerFooterBar 纯数据派生与格式化辅助模块（保持单文件规模受控，零 React 依赖）

import { isValidNonNegativeNumber } from "../../../../../assets/harness/format.js";
import type { SessionTokenUsageMetrics } from "./conversationModel";

export interface ContextWindowUsageInput {
  readonly modelContextWindow?: number;
  readonly compaction?: { readonly windowTokens?: number };
  readonly last?: { readonly totalTokens?: number };
}

export interface ComposerBillingRow {
  readonly kind: "input" | "output" | "cacheRead" | "cacheWrite5m" | "cacheWrite1h" | "cacheWrite" | string;
  readonly tokens: number;
  readonly costUsd?: number | null;
}

export interface ComposerBillingSummary {
  readonly models?: readonly string[];
  readonly rows?: readonly ComposerBillingRow[];
  readonly totalTokens?: number | null;
  readonly totalCostUsd?: number | null;
  readonly sessionTotalCostUsd?: number | null;
}

export interface ComposerMetricsSnapshot {
  readonly source?: string;
  readonly turnId?: string;
  readonly inputTokens?: number | null;
  readonly outputTokens?: number | null;
  readonly cachedInputTokens?: number | null;
  readonly cacheWriteTokens?: number | null;
  readonly turnTokens?: number | null;
  readonly totalTokens?: number | null;
  readonly totalIncomplete?: boolean;
  readonly steps?: number | null;
  readonly tokensPerSecond?: number | null;
  readonly avgTokensPerSecond?: number | null;
  readonly avgSpeedTurns?: number | null;
  readonly avgFirstTokenMs?: number | null;
  readonly firstTokenMs?: number | null;
  readonly durationMs?: number | null;
  readonly requestDurationMs?: number | null;
  readonly timedRequests?: number | null;
  readonly timedOutputTokens?: number | null;
  readonly requestTimingSource?: string | null;
  readonly cacheHitRate?: number | null;
  readonly cacheExpiresAtMs?: number | null;
  readonly toolDurationMs?: number | null;
  readonly compactionDurationMs?: number | null;
  readonly billing?: ComposerBillingSummary | null;
}

export interface MetricsDetailUsageField {
  readonly slot: string;
  readonly label: string;
  readonly tokens: number;
  readonly costUsd?: number | null;
}

export function resolveContextUsageInput(
  contextWindowInfo: ContextWindowUsageInput | null | undefined,
  tokenUsage: SessionTokenUsageMetrics | null | undefined,
): ContextWindowUsageInput | null {
  if (contextWindowInfo) return contextWindowInfo;
  if (!tokenUsage) return null;
  const used = tokenUsage.contextUsedTokens;
  const win = tokenUsage.contextWindowTokens;
  if (typeof used !== "number" && typeof win !== "number") return null;
  return {
    ...(typeof win === "number" && Number.isFinite(win) && win > 0 ? { modelContextWindow: win } : {}),
    ...(typeof used === "number" && Number.isFinite(used) && used >= 0 ? { last: { totalTokens: used } } : {}),
  };
}

export function deriveMetricsSnapshot(
  explicit: ComposerMetricsSnapshot | null | undefined,
  tokenUsage: SessionTokenUsageMetrics | null | undefined,
): ComposerMetricsSnapshot | null {
  if (explicit) return explicit;
  if (!tokenUsage) return null;
  const input = tokenUsage.inputTokens;
  const output = tokenUsage.outputTokens;
  const cached = tokenUsage.cachedInputTokens;
  const hasAny =
    isValidNonNegativeNumber(input) ||
    isValidNonNegativeNumber(output) ||
    isValidNonNegativeNumber(cached) ||
    isValidNonNegativeNumber(tokenUsage.tokensPerSecond);
  if (!hasAny) return null;
  const turnTotal = (isValidNonNegativeNumber(input) ? input : 0) + (isValidNonNegativeNumber(output) ? output : 0);
  return {
    inputTokens: isValidNonNegativeNumber(input) ? input : null,
    outputTokens: isValidNonNegativeNumber(output) ? output : null,
    cachedInputTokens: isValidNonNegativeNumber(cached) ? cached : null,
    turnTokens: turnTotal > 0 ? turnTotal : null,
    totalTokens: turnTotal > 0 ? turnTotal : null,
    tokensPerSecond: isValidNonNegativeNumber(tokenUsage.tokensPerSecond) ? tokenUsage.tokensPerSecond : null,
    durationMs: isValidNonNegativeNumber(tokenUsage.wallClockDurationMs) ? tokenUsage.wallClockDurationMs : null,
  };
}

export function formatUsdCompact(value: number): string {
  if (value > 0 && value < 0.005) return "<$0.01";
  return `$${value.toFixed(2)}`;
}

export function formatMetricsFee(costUsd: number | null | undefined): string {
  if (!isValidNonNegativeNumber(costUsd)) return "—";
  return formatUsdCompact(costUsd);
}

const BILLING_KIND_LABELS: Readonly<Record<string, string>> = {
  input: "输入",
  output: "输出",
  cacheRead: "读取",
  cacheWrite: "写入",
  cacheWrite5m: "写入",
  cacheWrite1h: "写入(1h)",
};

export function buildMetricsUsageFields(snapshot: ComposerMetricsSnapshot): {
  readonly title: string;
  readonly fields: readonly MetricsDetailUsageField[];
  readonly totals: readonly MetricsDetailUsageField[];
  readonly hasBillingCost: boolean;
} {
  const billing = snapshot.billing;
  const title = billing?.models?.length ? billing.models.join(" / ") : "Token 统计";
  if (billing && Array.isArray(billing.rows) && billing.rows.length > 0) {
    const fields: MetricsDetailUsageField[] = billing.rows.map(row => ({
      slot: row.kind,
      label: BILLING_KIND_LABELS[row.kind] || row.kind,
      tokens: row.tokens,
      costUsd: row.costUsd,
    }));
    const totals: MetricsDetailUsageField[] = [];
    if (isValidNonNegativeNumber(billing.totalTokens)) {
      totals.push({ slot: "turnTotal", label: "本轮", tokens: billing.totalTokens, costUsd: billing.totalCostUsd });
    } else if (isValidNonNegativeNumber(snapshot.turnTokens)) {
      totals.push({ slot: "turnTotal", label: "本轮", tokens: snapshot.turnTokens, costUsd: billing.totalCostUsd });
    }
    if (isValidNonNegativeNumber(snapshot.totalTokens)) {
      totals.push({ slot: "sessionTotal", label: "累计", tokens: snapshot.totalTokens, costUsd: billing.sessionTotalCostUsd });
    }
    return { title, fields, totals, hasBillingCost: true };
  }

  const fields: MetricsDetailUsageField[] = [];
  for (const [slot, label, val] of [
    ["input", "输入", snapshot.inputTokens],
    ["output", "输出", snapshot.outputTokens],
    ["cacheRead", "读取", snapshot.cachedInputTokens],
    ["cacheWrite", "写入", snapshot.cacheWriteTokens],
  ] as const) {
    if (isValidNonNegativeNumber(val)) fields.push({ slot, label, tokens: val });
  }
  const totals: MetricsDetailUsageField[] = [];
  if (isValidNonNegativeNumber(snapshot.turnTokens)) totals.push({ slot: "turnTotal", label: "本轮", tokens: snapshot.turnTokens });
  if (isValidNonNegativeNumber(snapshot.totalTokens)) totals.push({ slot: "sessionTotal", label: "累计", tokens: snapshot.totalTokens });
  return { title, fields, totals, hasBillingCost: false };
}
