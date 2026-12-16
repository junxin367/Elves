import { Badge, Icon, PopoverContent, PopoverRoot, PopoverTrigger, Segmented, cn } from "@elves/ui";
import { useEffect, useMemo, useRef, useState } from "react";
import {
  formatDateTime,
  formatExactTokenCount,
  formatQuotaResetCompact,
  formatQuotaResetDetailed,
  formatTokenCount,
  isValidNonNegativeNumber,
  maskAccountEmail,
} from "../../../../../assets/harness/format.js";
import {
  composerMetricsCacheCountdown,
  composerMetricsCompact,
  composerMetricsTimingSummary,
  composerMetricsTurnDuration,
  contextUsage,
} from "../../protocol/composer/metrics";
import { sortAntigravityQuotaGroups } from "./composerModel";
import type { InstanceQuotaSummary, QuotaGroupSummary, QuotaWindowMetric, SessionTokenUsageMetrics } from "./conversationModel";

/* ---------- 1. 上下文占用圆环（conic-gradient + 300ms hover / 点击单行正文色气泡） ---------- */

export interface ContextWindowUsageInput {
  readonly modelContextWindow?: number;
  readonly compaction?: { readonly windowTokens?: number };
  readonly last?: { readonly totalTokens?: number };
}

export interface ContextUsageRingButtonProps {
  readonly contextWindowInfo?: ContextWindowUsageInput | null;
  readonly tokenUsage?: SessionTokenUsageMetrics | null;
  readonly className?: string;
}

const CONTEXT_RING_HOVER_DELAY_MS = 300;

function resolveContextUsageInput(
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

/**
 * 上下文占用圆环与单行气泡（对齐 features/composer/metrics.js:1082,1114）：
 * - 用户要求与 Codex 一致，只显示用量、百分比和容量，不再增加 Claude 或压缩配置说明行；
 * - 用户要求用量文字颜色对齐 Codex 正文（text-fg），不能沿用 muted 提示色；仍只显示原有单行用量；
 * - 用户要求 hover 触发气泡弹窗至少延迟 300ms 后再显示，避免鼠标经过上下文环时立即闪出。
 */
export function ContextUsageRingButton({ contextWindowInfo, tokenUsage, className }: ContextUsageRingButtonProps) {
  const [open, setOpen] = useState(false);
  const hoverTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pinnedByClickRef = useRef(false);

  const resolvedInput = useMemo(() => resolveContextUsageInput(contextWindowInfo, tokenUsage), [contextWindowInfo, tokenUsage]);
  const usage = useMemo(() => (resolvedInput ? contextUsage(resolvedInput) : null), [resolvedInput]);

  useEffect(() => {
    return () => {
      if (hoverTimerRef.current) clearTimeout(hoverTimerRef.current);
    };
  }, []);

  const clearHoverTimer = () => {
    if (hoverTimerRef.current) {
      clearTimeout(hoverTimerRef.current);
      hoverTimerRef.current = null;
    }
  };

  const rawLastTokens = resolvedInput?.last?.totalTokens;
  const hasKnownLastTokens = typeof rawLastTokens === "number" && Number.isFinite(rawLastTokens) && rawLastTokens >= 0;
  const singleLineText = usage
    ? `${formatTokenCount(usage.used)} / ${usage.percent}%，${formatTokenCount(usage.total)}`
    : hasKnownLastTokens
      ? `${formatTokenCount(rawLastTokens)} Token，容量尚未提供`
      : "上下文信息尚未提供";
  const ariaLabel = usage
    ? `上次请求占用 ${formatExactTokenCount(usage.used)} / ${formatExactTokenCount(usage.total)} Token（${usage.percent}%）`
    : hasKnownLastTokens
      ? `上次请求占用 ${formatExactTokenCount(rawLastTokens)} Token；容量未知`
      : "暂无上下文用量数据";

  const percent = usage ? Math.max(0, Math.min(100, Number(usage.percent))) : 0;
  const ringTone = percent >= 90 ? "var(--danger)" : percent >= 75 ? "var(--warning)" : "var(--accent)";

  return (
    <PopoverRoot
      open={open}
      onOpenChange={nextOpen => {
        clearHoverTimer();
        if (!nextOpen) pinnedByClickRef.current = false;
        setOpen(nextOpen);
      }}
    >
      <PopoverTrigger
        render={
          <button
            type="button"
            data-role="context-usage-ring"
            data-usage-percent={usage ? String(usage.percent) : "unknown"}
            aria-label={ariaLabel}
            onMouseEnter={() => {
              clearHoverTimer();
              hoverTimerRef.current = setTimeout(() => {
                hoverTimerRef.current = null;
                setOpen(true);
              }, CONTEXT_RING_HOVER_DELAY_MS);
            }}
            onMouseLeave={() => {
              clearHoverTimer();
              if (!pinnedByClickRef.current) setOpen(false);
            }}
            onClick={() => {
              clearHoverTimer();
              const next = !open;
              pinnedByClickRef.current = next;
              setOpen(next);
            }}
            className={cn(
              "context-usage-btn elves-focus-ring inline-flex h-7 cursor-pointer items-center gap-1.5 rounded-[8px] border border-transparent bg-transparent px-1.5",
              "text-[length:var(--menu-description-font-size,11px)] tabular-nums text-muted select-none hover:bg-hover hover:text-fg",
              className,
            )}
          >
            <span
              aria-hidden="true"
              data-role="context-usage-ring-graphic"
              className="relative inline-grid h-4 w-4 shrink-0 place-items-center rounded-full"
              style={{
                background: usage ? `conic-gradient(${ringTone} ${percent}%, var(--line) ${percent}% 100%)` : "conic-gradient(var(--line) 0 100%)",
              }}
            >
              <span className="h-2.5 w-2.5 rounded-full bg-composer" />
            </span>
            <span className="min-w-[1.5em] text-right">{usage ? `${usage.percent}%` : "—"}</span>
          </button>
        }
      />
      <PopoverContent side="top" align="end" data-role="context-usage-popover" className="w-auto max-w-[min(320px,calc(100vw-16px))] px-2.5 py-1.5">
        <div className="whitespace-nowrap text-[length:var(--control-font-size-sm,12px)] tabular-nums text-fg select-text">{singleLineText}</div>
      </PopoverContent>
    </PopoverRoot>
  );
}

/* ---------- 2. 外置底栏左侧：会话 Token 统计（.composer-metrics）与点击详情 Popover ---------- */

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
}

function deriveMetricsSnapshot(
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

/**
 * 输入框外侧左下会话 Token 统计条与点击详情弹窗（对齐 metrics.js:237,273,592,687,831,871 与 composer.js:344）：
 * - 用户要求无数据时隐藏；首次取得数值直接展示，不从虚构的零开始计数；
 * - 用户要求（2026-12-09）：
 *   1. 底部统计在数据尚未生成前保持隐藏，只有已有数据时才显示；
 *   2. 底部绝不显示“—tk/s”占位；新轮首个有效数据尚未生成前继续完整显示上一轮已有数据（含速度），待新数据生成后一并替换；
 * - 用户要求逐位向上递增、向下递减；小变化逐个经过，大跳变最多滚一圈加目标差值，避免手机长时间空转；
 * - 用户要求按方案 A 仅优化统计拉取时机（轮次结束短补刷 300ms / 1000ms），不混用上下文占用（used/size），也不清空上一轮快照；
 * - 用户要求新一轮已发起但新轮 Token 数据尚未更新时，点击弹窗仍须正常打开并继续显示上一轮已有数据；
 * - 用户要求 Token 统计弹窗改为点击出现、去除 hover 出现逻辑，不再写入 DOM 原生 title，由 aria-label 承载摘要；
 * - 用户要求无内容的项目不留空位：先过滤，再按输入、输出、读取、写入的顺序连续排列；已知零值仍保留；
 * - 用户要求（2026-12-10）：8 项顺序由 composerMetricsTimingSummary 统一排布，平均速度、工具耗时与压缩耗时只进入弹窗与无障碍说明，不改输入框底栏。
 */
export function ComposerMetricsStrip({
  metrics,
  tokenUsage,
  activeTurnDurationMs = null,
}: {
  readonly metrics?: ComposerMetricsSnapshot | null;
  readonly tokenUsage?: SessionTokenUsageMetrics | null;
  readonly activeTurnDurationMs?: number | null;
}) {
  const snapshot = useMemo(() => deriveMetricsSnapshot(metrics, tokenUsage), [metrics, tokenUsage]);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const cacheCountdown = useMemo(() => (snapshot ? composerMetricsCacheCountdown(snapshot, nowMs) : null), [snapshot, nowMs]);

  useEffect(() => {
    if (!cacheCountdown?.nextUpdateMs) return;
    const timer = setTimeout(() => setNowMs(Date.now()), cacheCountdown.nextUpdateMs);
    return () => clearTimeout(timer);
  }, [cacheCountdown]);

  if (!snapshot) return null;

  const hasVisibleBarValue =
    isValidNonNegativeNumber(snapshot.tokensPerSecond) ||
    isValidNonNegativeNumber(snapshot.steps) ||
    isValidNonNegativeNumber(snapshot.turnTokens) ||
    isValidNonNegativeNumber(snapshot.totalTokens) ||
    snapshot.totalIncomplete === true;
  if (!hasVisibleBarValue) return null;

  const tokenRows: Array<readonly [string, number]> = [];
  for (const [label, val] of [
    ["输入", snapshot.inputTokens],
    ["输出", snapshot.outputTokens],
    ["读取", snapshot.cachedInputTokens],
    ["写入", snapshot.cacheWriteTokens],
  ] as const) {
    if (isValidNonNegativeNumber(val)) tokenRows.push([label, val]);
  }

  const turnDuration =
    typeof activeTurnDurationMs === "number" && Number.isFinite(activeTurnDurationMs) && activeTurnDurationMs >= 0
      ? { durationMs: activeTurnDurationMs, live: false }
      : composerMetricsTurnDuration(null, snapshot, {});
  const timings = {
    tool: isValidNonNegativeNumber(snapshot.toolDurationMs) ? snapshot.toolDurationMs : null,
    compaction: isValidNonNegativeNumber(snapshot.compactionDurationMs) ? snapshot.compactionDurationMs : null,
  };
  const { timingData, details, modelDurationDetail } = composerMetricsTimingSummary(snapshot, {
    showSnapshot: true,
    turnDuration,
    timings,
  });

  const barParts: string[] = [];
  if (isValidNonNegativeNumber(snapshot.tokensPerSecond) && snapshot.tokensPerSecond > 0) {
    barParts.push(`${Math.round(snapshot.tokensPerSecond)}tk/s`);
  }
  if (isValidNonNegativeNumber(snapshot.steps) && snapshot.steps > 0) {
    barParts.push(`${snapshot.steps}步`);
  }
  if (isValidNonNegativeNumber(snapshot.turnTokens)) {
    barParts.push(`本轮 ${composerMetricsCompact(snapshot.turnTokens)}`);
  }
  if (isValidNonNegativeNumber(snapshot.totalTokens)) {
    barParts.push(`总 ${composerMetricsCompact(snapshot.totalTokens)}`);
  }
  if (cacheCountdown?.label) {
    barParts.push(cacheCountdown.label);
  }
  if (barParts.length === 0) return null;

  const summaryAria = [...barParts, ...details, ...(modelDurationDetail ? [modelDurationDetail] : [])].join("；");

  return (
    <PopoverRoot>
      <PopoverTrigger
        render={
          <button
            type="button"
            data-role="composer-metrics-trigger"
            aria-label={summaryAria}
            className="composer-metrics elves-focus-ring inline-flex min-w-0 cursor-pointer items-center gap-2 rounded-[6px] border-0 bg-transparent px-1.5 py-0.5 text-[length:var(--menu-description-font-size,11px)] tabular-nums text-muted select-none hover:bg-hover hover:text-fg"
          >
            {barParts.map(part => (
              <span key={part} className="shrink-0 whitespace-nowrap">
                {part}
              </span>
            ))}
          </button>
        }
      />
      <PopoverContent side="top" align="start" data-role="composer-metrics-popover" className="w-[272px] max-w-[calc(100vw-16px)] p-3">
        <div className="flex flex-col gap-2.5 text-[length:var(--control-font-size-sm,12px)]">
          <div className="font-medium text-fg">本轮与会话用量</div>
          {tokenRows.length > 0 ? (
            <dl className="m-0 grid grid-cols-2 gap-x-3 gap-y-1 text-[length:var(--menu-description-font-size,11px)] tabular-nums select-text">
              {tokenRows.map(([label, val]) => (
                <div key={label} className="contents">
                  <dt className="text-muted">{label}</dt>
                  <dd className="m-0 text-right text-fg">{formatExactTokenCount(val)}</dd>
                </div>
              ))}
            </dl>
          ) : null}
          {timingData.length > 0 ? (
            <dl className="m-0 grid grid-cols-2 gap-x-3 gap-y-1 border-t border-line pt-2 text-[length:var(--menu-description-font-size,11px)] tabular-nums select-text">
              {timingData.map(([label, val]: readonly [string, string]) => (
                <div key={label} className="contents">
                  <dt className="text-muted">{label}</dt>
                  <dd className="m-0 text-right text-fg" aria-label={label === "模型耗时" && modelDurationDetail ? modelDurationDetail : undefined}>
                    {val}
                  </dd>
                </div>
              ))}
            </dl>
          ) : null}
        </div>
      </PopoverContent>
    </PopoverRoot>
  );
}

/* ---------- 3. 外置底栏右侧：Claude / AGY 5h/7d 额度条 + 固定 320px 详情弹层 ---------- */

export interface ExternalQuotaWindowExtra extends QuotaWindowMetric {
  readonly usedCostUsd?: number | null;
  readonly usedTokens?: number | null;
  readonly estimatedTotalCostUsd?: number | null;
  readonly estimatedTotalTokens?: number | null;
  readonly timeZone?: string | null;
  readonly hostLocal?: boolean;
}

export interface ExternalQuotaGroupExtra extends QuotaGroupSummary {
  readonly windows: readonly ExternalQuotaWindowExtra[];
}

export interface ExternalQuotaSummary extends InstanceQuotaSummary {
  readonly timeZone?: string | null;
  readonly hostLocal?: boolean;
  readonly historical?: boolean;
  readonly windows?: readonly ExternalQuotaWindowExtra[];
  readonly groups?: readonly ExternalQuotaGroupExtra[];
}

function formatSubscriptionBadge(raw: string | undefined, backend: ExternalQuotaSummary["backend"]): string {
  const trimmed = typeof raw === "string" ? raw.trim() : "";
  if (!trimmed) return "";
  const stripped = backend === "antigravity" ? trimmed.replace(/^Google\s+AI(?:\s+|$)/iu, "") : trimmed;
  return stripped ? stripped[0]!.toUpperCase() + stripped.slice(1) : "";
}

function formatResetHoverTitle(resetAtMs: number | null, timeZone: string | null | undefined, hostLocal: boolean | undefined, nowMs: number): string {
  if (!resetAtMs || !Number.isFinite(resetAtMs) || resetAtMs <= nowMs) return "";
  const detailed = formatQuotaResetDetailed(resetAtMs, nowMs);
  let envTz = "";
  try {
    envTz = Intl.DateTimeFormat().resolvedOptions().timeZone || "";
  } catch {
    envTz = "";
  }
  const wslTz = typeof timeZone === "string" ? timeZone.trim() : "";
  if (!wslTz && !(hostLocal && envTz)) return detailed;
  const fmt = (tz: string) => formatDateTime(resetAtMs, { includeSeconds: false, timeZone: tz, includeTimeZoneName: true });
  if (!wslTz) return `${detailed}\n${fmt(envTz)}（${envTz}）`;
  const wslLine = `${fmt(wslTz)}（${wslTz}）`;
  const envLine = envTz ? `${fmt(envTz)}（${envTz}）` : "";
  const extra = envLine && envLine !== wslLine ? `\n${envLine}` : "";
  return `${detailed}\n${wslLine}${extra}`;
}

function formatUsdCompact(value: number): string {
  if (value > 0 && value < 0.005) return "<$0.01";
  return `$${value.toFixed(2)}`;
}

/**
 * 输入框外侧右下 Claude / Antigravity 额度条与固定 320px 详情弹层（对齐 claude-usage.js:548,621,709,807,840,859,932,971,1076,1279,1288）：
 * - 用户要求底部额度只按“5h xx%  7d xx%”紧凑展示：去掉窗口之间的圆点分隔符，且 5h 前不得出现“剩余”“上次记录”或任何描述词；
 * - 用户要求编辑底部额度与弹层额度预测变化时复用编辑器底部数字滚动效果；
 * - 用户要求仅点击展开/收起，悬停和聚焦不打开；键盘通过按钮原生 Enter/空格激活；
 * - 用户要求缓存优先：先构造完整额度与已缓存数字，再展示弹层，刷新在后台进行；
 * - 用户要求仅展开时扫描本地日志；关闭、切换授权/实例后丢弃迟到结果，详情失败不影响百分比；
 * - 用户要求弹层总宽固定 320px（含两侧各 14px 内边距与 1px 边框），不随内容扩展；仅在可视区域不足 336px 时由 maxWidth 收窄，保留两侧各 8px 防越界间距；
 * - 用户要求邮箱默认脱敏；同次弹层刷新保留眼睛状态，账号变化或重新打开时恢复脱敏；默认脱敏同时覆盖底部按钮的读屏文本，不能只在弹层视觉上隐藏完整邮箱；
 * - 用户要求眼睛紧跟账号文本；订阅等级继续显示在账号行右侧；
 * - 用户要求收敛 Claude 与 Antigravity 额度异常提示：不在弹窗内插入“额度信息异常：...”报错行，也不展示“上次记录”文案行，瞬时查询失败时静默沿用已有完整数据；
 * - 用户要求额度按账号所属实例显示；授权或实例切换后丢弃迟到响应，后台页不轮询，AGY 仅在主动展开时携带 verifyAccount，60 秒自动轮询保持纯轻量 `agy usage --json`。
 */
export function ExternalQuotaBar({
  quota,
  onOpenRefresh,
  className,
}: {
  readonly quota: ExternalQuotaSummary | null | undefined;
  readonly onOpenRefresh?: (options: { readonly manual: boolean; readonly verifyAccount: boolean }) => void;
  readonly className?: string;
}) {
  const sortedGroups = useMemo(() => sortAntigravityQuotaGroups(quota?.groups) as readonly ExternalQuotaGroupExtra[], [quota?.groups]);
  const [selectedGroupId, setSelectedGroupId] = useState<string>(() => sortedGroups[0]?.id ?? "gemini");
  const [open, setOpen] = useState(false);
  const [emailRevealed, setEmailRevealed] = useState(false);
  const lastEmailRef = useRef<string>(quota?.accountEmail ?? "");

  // 账号变化时恢复默认脱敏态
  useEffect(() => {
    const nextEmail = quota?.accountEmail ?? "";
    if (nextEmail !== lastEmailRef.current) {
      lastEmailRef.current = nextEmail;
      setEmailRevealed(false);
    }
  }, [quota?.accountEmail]);

  if (!quota) return null;

  const activeGroup = sortedGroups.find(g => g.id === selectedGroupId) ?? sortedGroups[0] ?? null;
  const windows: readonly ExternalQuotaWindowExtra[] = activeGroup ? activeGroup.windows : (quota.windows ?? []);
  if (windows.length === 0 && !quota.accountEmail && !quota.subscriptionLabel) return null;

  const nowMs = Date.now();
  const maskedEmail = quota.accountEmail ? maskAccountEmail(quota.accountEmail) : "";
  const subscriptionBadge = formatSubscriptionBadge(quota.subscriptionLabel, quota.backend);
  const compactButtonAria = [
    quota.backend === "antigravity" ? "Antigravity 额度" : "Claude 额度",
    maskedEmail || null,
    subscriptionBadge || null,
    windows.map(w => `${w.short} ${Math.round(w.remainingPercent)}%`).join(" "),
    quota.historical ? "上次记录" : null,
  ]
    .filter(Boolean)
    .join("，");

  return (
    <PopoverRoot
      open={open}
      onOpenChange={nextOpen => {
        setOpen(nextOpen);
        if (!nextOpen) {
          setEmailRevealed(false);
        } else {
          onOpenRefresh?.({ manual: true, verifyAccount: quota.backend === "antigravity" });
        }
      }}
    >
      <PopoverTrigger
        render={
          <button
            type="button"
            data-role="claude-usage-trigger"
            aria-label={compactButtonAria}
            className={cn(
              "claude-usage-btn elves-focus-ring inline-flex cursor-pointer items-center gap-2 rounded-[6px] border-0 bg-transparent px-1.5 py-0.5",
              "text-[length:var(--menu-description-font-size,11px)] tabular-nums text-muted select-none hover:bg-hover hover:text-fg",
              className,
            )}
          >
            {windows.length > 0 ? (
              windows.map(win => (
                <span key={`${activeGroup?.id ?? ""}:${win.key}`} data-role="quota-window-pill" className="inline-flex items-baseline gap-1 whitespace-nowrap">
                  <span>{win.short}</span>
                  <span>{Math.round(win.remainingPercent)}%</span>
                </span>
              ))
            ) : (
              <span>额度</span>
            )}
          </button>
        }
      />

      {/* 固定 320px 详情弹层（对齐 claude-usage.js:709 宽度约束，可视区不足 336px 时留两侧各 8px） */}
      <PopoverContent side="top" align="end" data-role="instance-quota-popover" className="w-[320px] max-w-[calc(100vw-16px)] px-[14px] py-3">
        <div className="flex flex-col gap-2.5 text-[length:var(--control-font-size-sm,12px)]">
          <div className="flex items-center justify-between gap-2">
            <div className="flex min-w-0 items-center gap-1">
              <span data-role="quota-account-email" className="truncate font-medium text-fg">
                {quota.accountEmail ? (emailRevealed ? quota.accountEmail : maskedEmail) : quota.backend === "antigravity" ? "Antigravity 额度" : "Claude 额度"}
              </span>
              {quota.accountEmail ? (
                <button
                  type="button"
                  data-role="quota-email-toggle"
                  aria-label={emailRevealed ? "隐藏完整邮箱" : "显示完整邮箱"}
                  aria-pressed={emailRevealed}
                  onClick={() => setEmailRevealed(prev => !prev)}
                  className="elves-focus-ring inline-grid h-5 w-5 shrink-0 cursor-pointer place-items-center rounded-[4px] border-0 bg-transparent text-muted hover:bg-hover hover:text-fg"
                >
                  <Icon name={emailRevealed ? "eyeOff" : "eye"} size={12} />
                </button>
              ) : null}
            </div>
            {subscriptionBadge ? (
              <Badge variant="accent" size="sm" className="shrink-0">
                {subscriptionBadge}
              </Badge>
            ) : null}
          </div>

          {sortedGroups.length > 1 ? (
            <Segmented
              size="sm"
              value={activeGroup?.id ?? sortedGroups[0]!.id}
              onValueChange={val => setSelectedGroupId(val)}
              options={sortedGroups.map(g => ({ value: g.id, label: g.label }))}
            />
          ) : null}

          <div className="flex flex-col gap-2">
            {windows.map(win => {
              const resetStaticFull = win.resetAtMs == null ? win.remainingPercent >= 100 : win.resetAtMs <= nowMs;
              const resetCompact = resetStaticFull ? win.short : formatQuotaResetCompact(win.resetAtMs, nowMs, { fullWindow: win.short });
              const resetTitle = resetStaticFull
                ? ""
                : formatResetHoverTitle(win.resetAtMs, win.timeZone ?? quota.timeZone, win.hostLocal ?? quota.hostLocal, nowMs);
              const hasForecastPair =
                (isValidNonNegativeNumber(win.estimatedTotalCostUsd) && win.estimatedTotalCostUsd > 0) ||
                (isValidNonNegativeNumber(win.estimatedTotalTokens) && win.estimatedTotalTokens > 0);
              return (
                <div key={win.key} className="flex flex-col gap-1">
                  <div className="flex items-center justify-between gap-2 text-[length:var(--menu-description-font-size,11px)] tabular-nums">
                    <span className="font-medium text-fg">{win.label}窗口</span>
                    <span className="text-muted" title={resetTitle || undefined}>
                      {Math.round(win.remainingPercent)}% · {resetCompact}
                    </span>
                  </div>
                  <div className="h-1.5 w-full overflow-hidden rounded-full bg-hover">
                    <div
                      className={cn(
                        "h-full rounded-full transition-[width] duration-150",
                        win.remainingPercent <= 15 ? "bg-danger-solid" : win.remainingPercent <= 35 ? "bg-warning-text" : "bg-accent-solid",
                      )}
                      style={{ width: `${Math.min(100, Math.max(0, win.remainingPercent))}%` }}
                    />
                  </div>
                  {hasForecastPair ? (
                    <div className="flex items-center justify-between text-[length:var(--menu-description-font-size,11px)] tabular-nums text-muted">
                      <span>
                        已消耗 {isValidNonNegativeNumber(win.usedCostUsd) ? formatUsdCompact(win.usedCostUsd) : "—"}
                        {isValidNonNegativeNumber(win.usedTokens) ? ` · ${formatTokenCount(win.usedTokens)}` : ""}
                      </span>
                      <span>
                        预估 {isValidNonNegativeNumber(win.estimatedTotalCostUsd) ? formatUsdCompact(win.estimatedTotalCostUsd) : "—"}
                        {isValidNonNegativeNumber(win.estimatedTotalTokens) ? ` · ${formatTokenCount(win.estimatedTotalTokens)}` : ""}
                      </span>
                    </div>
                  ) : null}
                </div>
              );
            })}
          </div>
        </div>
      </PopoverContent>
    </PopoverRoot>
  );
}

/* ---------- 4. 外置底栏组合容器（位于输入区卡片外侧下方） ---------- */

export interface ComposerFooterBarProps {
  readonly metrics?: ComposerMetricsSnapshot | null;
  readonly tokenUsage?: SessionTokenUsageMetrics | null;
  readonly activeTurnDurationMs?: number | null;
  readonly quota?: ExternalQuotaSummary | null;
  readonly onQuotaRefresh?: (options: { readonly manual: boolean; readonly verifyAccount: boolean }) => void;
  readonly className?: string;
}

/**
 * 输入区外置底栏（对齐基线 6072e9be6 布局）：
 * 位于 `.composer` 输入框卡片外侧下方，左侧展示 `.composer-metrics` 会话 Token 统计，
 * 右侧展示 `.claude-usage` 外置 Claude / AGY 5h/7d 额度条及固定 320px 详情弹层。
 */
export function ComposerFooterBar({ metrics, tokenUsage, activeTurnDurationMs, quota, onQuotaRefresh, className }: ComposerFooterBarProps) {
  const hasMetrics = Boolean(deriveMetricsSnapshot(metrics, tokenUsage));
  const hasQuota = Boolean(quota && ((quota.windows?.length ?? 0) > 0 || (quota.groups?.length ?? 0) > 0 || quota.accountEmail || quota.subscriptionLabel));
  if (!hasMetrics && !hasQuota) return null;

  return (
    <div data-role="composer-footer-bar" className={cn("composer-footer-bar flex w-full min-w-0 flex-wrap items-center justify-between gap-2 px-1", className)}>
      <div className="flex min-w-0 items-center">
        <ComposerMetricsStrip metrics={metrics} tokenUsage={tokenUsage} activeTurnDurationMs={activeTurnDurationMs} />
      </div>
      <div className="ml-auto flex shrink-0 items-center">
        <ExternalQuotaBar quota={quota} onOpenRefresh={onQuotaRefresh} />
      </div>
    </div>
  );
}
