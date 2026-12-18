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

// 按 v0.1.3 基线还原（UIP-0169/UIP-0170，baseline-src metrics.js:448-458）：
// 缓存读取标签统一为“缓存读取”，cacheWrite5m/cacheWrite1h/cacheWrite 各档汇总为单一“缓存写入”项
// （仅汇总 tokens>0；任一档缺价时不展示部分金额），按“输入/输出/缓存读取/缓存写入”固定顺序排列并省略无内容项，桌面与手机共用。
const CACHE_WRITE_BILLING_KINDS = ["cacheWrite5m", "cacheWrite1h", "cacheWrite"] as const;

export function buildMetricsUsageFields(snapshot: ComposerMetricsSnapshot): {
  readonly title: string;
  readonly fields: readonly MetricsDetailUsageField[];
  readonly totals: readonly MetricsDetailUsageField[];
  readonly hasBillingCost: boolean;
} {
  const billing = snapshot.billing;
  const title = billing?.models?.length ? billing.models.join(" / ") : "Token 统计";
  if (billing && Array.isArray(billing.rows) && billing.rows.length > 0) {
    const byKind = new Map<string, ComposerBillingRow>(billing.rows.map(row => [row.kind, row]));
    const inputRow = byKind.get("input");
    const outputRow = byKind.get("output");
    const readRow = byKind.get("cacheRead") ?? (snapshot.cachedInputTokens === 0 ? { kind: "cacheRead", tokens: 0, costUsd: 0 } : undefined);
    const writeRows = CACHE_WRITE_BILLING_KINDS.map(kind => byKind.get(kind)).filter((row): row is ComposerBillingRow =>
      Boolean(row && isValidNonNegativeNumber(row.tokens) && row.tokens > 0),
    );
    const writeRow = writeRows.length
      ? {
          tokens: writeRows.reduce((sum, row) => sum + row.tokens, 0),
          costUsd: writeRows.every(row => isValidNonNegativeNumber(row.costUsd)) ? writeRows.reduce((sum, row) => sum + (row.costUsd as number), 0) : null,
        }
      : null;

    const fields: MetricsDetailUsageField[] = [];
    if (inputRow) fields.push({ slot: "input", label: "输入", tokens: inputRow.tokens, costUsd: inputRow.costUsd });
    if (outputRow) fields.push({ slot: "output", label: "输出", tokens: outputRow.tokens, costUsd: outputRow.costUsd });
    if (readRow) fields.push({ slot: "cacheRead", label: "缓存读取", tokens: readRow.tokens, costUsd: readRow.costUsd });
    if (writeRow) fields.push({ slot: "cacheWrite", label: "缓存写入", tokens: writeRow.tokens, costUsd: writeRow.costUsd });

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
    ["cacheRead", "缓存读取", snapshot.cachedInputTokens],
    ["cacheWrite", "缓存写入", snapshot.cacheWriteTokens],
  ] as const) {
    if (slot === "cacheWrite") {
      if (isValidNonNegativeNumber(val) && val > 0) fields.push({ slot, label, tokens: val });
    } else if (isValidNonNegativeNumber(val)) {
      fields.push({ slot, label, tokens: val });
    }
  }
  const totals: MetricsDetailUsageField[] = [];
  if (isValidNonNegativeNumber(snapshot.turnTokens)) totals.push({ slot: "turnTotal", label: "本轮", tokens: snapshot.turnTokens });
  if (isValidNonNegativeNumber(snapshot.totalTokens)) totals.push({ slot: "sessionTotal", label: "累计", tokens: snapshot.totalTokens });
  return { title, fields, totals, hasBillingCost: false };
}
