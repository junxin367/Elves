import { Icon, PopoverContent, PopoverRoot, PopoverTrigger, Segmented, cn } from "@elves/ui";
import { type CSSProperties, useEffect, useMemo, useRef, useState } from "react";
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
import {
  type ComposerBillingRow,
  type ComposerBillingSummary,
  type ComposerMetricsSnapshot,
  type ContextWindowUsageInput,
  buildMetricsUsageFields,
  deriveMetricsSnapshot,
  formatMetricsFee,
  formatUsdCompact,
  resolveContextUsageInput,
} from "./composerFooterHelpers";
import type { InstanceQuotaSummary, QuotaGroupSummary, QuotaWindowMetric, SessionTokenUsageMetrics } from "./conversationModel";

export type { ComposerBillingRow, ComposerBillingSummary, ComposerMetricsSnapshot, ContextWindowUsageInput };

/* ---------- 1. 上下文占用圆环（C-13 + S4：仅 18px 圆环 + 6.5px 环内数字，空态隐藏） ---------- */

export interface ContextUsageRingButtonProps {
  readonly contextWindowInfo?: ContextWindowUsageInput | null;
  readonly tokenUsage?: SessionTokenUsageMetrics | null;
  readonly className?: string;
}

const CONTEXT_RING_HOVER_DELAY_MS = 300;

/**
 * 上下文占用圆环与单行气泡（C-13，对齐 6072e9be6 features/composer/metrics.js:954-967,1025-1064 与 conversation.css:231-235,275-279）：
 * - 按钮固定 28×28px（触屏 32×36px），常驻渲染 18px `.context-usage-ring`（conic-gradient 已达 2px / 未达 1px），
 *   无数据时显示「—」并保持工具栏右侧提示词优化图标坐标稳定，有数据时显示 `${usage.percent}%`；
 * - 用户要求与 Codex 一致，气泡只显示单行正文色（text-fg）用量、百分比和容量；hover 至少延迟 300ms 显示，点击可固定/收起。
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

  // 对齐 6072e9be6 metrics.js:966,1035：无数据时仍保留 28×28px 占位并渲染「—」空环，保证左侧提示词优化按钮位置与旧基线完全对齐。
  const singleLineText = usage
    ? `${formatTokenCount(usage.used)} / ${usage.percent}%，${formatTokenCount(usage.total)}`
    : hasKnownLastTokens
      ? `${formatTokenCount(rawLastTokens!)} Token，容量尚未提供`
      : "上下文信息尚未提供";
  const ariaLabel = usage
    ? `${singleLineText}。上次请求占用 ${formatExactTokenCount(usage.used)} / ${formatExactTokenCount(usage.total)} Token。`
    : hasKnownLastTokens
      ? `${singleLineText}。上次请求占用 ${formatExactTokenCount(rawLastTokens!)} Token；容量未知。`
      : "上下文信息尚未提供。暂无上下文用量数据。";

  const percent = usage ? Math.max(0, Math.min(100, Number(usage.percent))) : 0;
  const ringStyle: CSSProperties = {
    ["--context-progress" as string]: `${percent}%`,
    // 同时提供内联 conic-gradient，确保单测源码守卫与未加载外部 CSS 场景下仍精确呈环
    background: `radial-gradient(circle closest-side, var(--composer-bg, var(--side)) calc(100% - 2px), transparent calc(100% - 1.5px)), conic-gradient(var(--text-secondary) ${percent}%, transparent 0), radial-gradient(circle closest-side, var(--composer-bg, var(--side)) calc(100% - 1px), transparent calc(100% - 0.5px)), var(--line)`,
  };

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
              // 用户要求（2026-12-17）：编辑器中上下文进度圆圈悬停时不显示 hover 背景。
              "context-info context-usage-btn elves-focus-ring relative flex h-7 w-7 shrink-0 cursor-pointer items-center justify-center rounded-[6px] border-0 bg-transparent p-0 text-muted select-none",
              "aria-expanded:text-fg max-[760px]:h-9 max-[760px]:w-8",
              className,
            )}
          >
            <span aria-hidden="true" data-role="context-usage-ring-graphic" className="context-usage-ring" style={ringStyle}>
              {usage ? `${usage.percent}%` : "—"}
            </span>
          </button>
        }
      />
      <PopoverContent
        side="top"
        align="end"
        data-role="context-usage-popover"
        className="context-usage-tooltip w-auto max-w-[min(320px,calc(100vw-16px))] rounded-[10px] border border-line bg-control px-3 py-2.5"
      >
        <div className="context-usage-value whitespace-nowrap text-[length:calc(var(--font-size,14px)*0.8)] font-semibold tabular-nums text-fg select-text">
          {singleLineText}
        </div>
      </PopoverContent>
    </PopoverRoot>
  );
}

/* ---------- 2. 外置底栏左侧：会话 Token 统计（.composer-metrics）与 2 列 subgrid $ 明细 Popover ---------- */

/* ---------- 2. 外置左下 Token 统计条与 2 列 subgrid 明细 Popover（C-15） ---------- */

/**
 * 输入框外侧左下会话 Token 统计条与 2 列 subgrid `$` 明细 Popover（C-15，对齐 metrics.js:620-871 与 conversation.css:137-164,281-314）：
 * - 正文色 `text-fg`、高 20px、字号 `calc(var(--font-size) * 0.785714)`；无数据时隐藏、绝不显示 `—tk/s` 占位；
 * - 点击展开 2 列 `repeat(2, minmax(0, 1fr))` + `subgrid` 明细卡：上方分项（输入/输出/读取/写入）+ 1px 淡虚线双列汇总（左「本轮」、右「累计」）+ 下方耗时区。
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

  const { title: detailTitle, fields: usageFields, totals: totalFields, hasBillingCost } = buildMetricsUsageFields(snapshot);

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
  const roundParts: string[] = [];
  if (isValidNonNegativeNumber(snapshot.steps) && snapshot.steps > 0) roundParts.push(`${snapshot.steps}步`);
  if (isValidNonNegativeNumber(snapshot.turnTokens)) roundParts.push(composerMetricsCompact(snapshot.turnTokens));
  if (roundParts.length > 0) barParts.push(`本轮 ${roundParts.join(" ")}`);
  if (isValidNonNegativeNumber(snapshot.totalTokens)) barParts.push(`总 ${composerMetricsCompact(snapshot.totalTokens)}`);
  if (cacheCountdown?.label) barParts.push(cacheCountdown.label);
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
            className="composer-metrics elves-focus-ring pointer-events-auto inline-flex h-[20px] min-w-0 cursor-pointer items-center gap-[10px] max-[760px]:gap-[7px] overflow-hidden border-0 bg-transparent py-0 pl-0.5 pr-0 text-[length:calc(var(--font-size,14px)*0.785714)] leading-[20px] tabular-nums whitespace-nowrap text-fg select-none"
          >
            {barParts.map(part => (
              <span key={part} className="composer-metric-group shrink-0 whitespace-pre">
                {part}
              </span>
            ))}
          </button>
        }
      />
      <PopoverContent
        side="top"
        align="start"
        data-role="composer-metrics-popover"
        className="composer-metrics-detail w-max min-w-[248px] max-w-[calc(100vw-16px)] rounded-[12px] border border-line bg-control p-0 text-[length:var(--menu-description-font-size,11px)] leading-[1.6] text-fg select-text"
      >
        <div className="composer-metrics-detail-header flex items-center bg-control px-3 pt-2.5 pb-[7px]">
          <strong title={detailTitle} className="min-w-0 flex-1 truncate font-semibold text-fg">
            {detailTitle}
          </strong>
        </div>

        <div className="composer-metrics-detail-body grid grid-cols-2 gap-x-4 px-3 pb-[11px] tabular-nums">
          {usageFields.length > 0 || totalFields.length > 0 ? (
            <div role="list" aria-label="Token 和估算费用" className="composer-metrics-detail-usage col-span-full grid grid-cols-subgrid gap-y-[3px]">
              {usageFields.map(field => (
                <div key={field.slot} role="listitem" className="composer-metrics-detail-field flex min-w-0 items-baseline justify-between gap-x-2">
                  <span className="composer-metrics-detail-label shrink-0 whitespace-nowrap text-muted">{field.label}</span>
                  <span className="composer-metrics-detail-value ml-auto text-right text-fg">
                    {hasBillingCost ? (
                      <>
                        <span>{composerMetricsCompact(field.tokens)}</span>
                        <span className="composer-metrics-detail-fee text-muted"> / {formatMetricsFee(field.costUsd)}</span>
                      </>
                    ) : (
                      formatExactTokenCount(field.tokens)
                    )}
                  </span>
                </div>
              ))}

              {totalFields.length > 0 ? (
                <div
                  role="presentation"
                  className={cn(
                    "composer-metrics-detail-totals col-span-full grid grid-cols-subgrid",
                    usageFields.length > 0 && "mt-1 border-t border-dashed border-line/75 pt-[5px]",
                  )}
                >
                  {totalFields.map(field => (
                    <div
                      key={field.slot}
                      role="listitem"
                      className={cn(
                        "composer-metrics-detail-field flex min-w-0 items-baseline justify-between gap-x-2 font-semibold text-fg",
                        totalFields.length === 1 && "col-span-full",
                      )}
                    >
                      <span className="composer-metrics-detail-label shrink-0 whitespace-nowrap">{field.label}</span>
                      <span className="composer-metrics-detail-value ml-auto text-right">
                        {hasBillingCost ? (
                          <>
                            <span>{composerMetricsCompact(field.tokens)}</span>
                            <span> / {formatMetricsFee(field.costUsd)}</span>
                          </>
                        ) : (
                          formatExactTokenCount(field.tokens)
                        )}
                      </span>
                    </div>
                  ))}
                </div>
              ) : null}
            </div>
          ) : null}

          {timingData.length > 0 ? (
            <div
              className={cn(
                "composer-metrics-detail-timings col-span-full grid grid-cols-subgrid gap-y-[3px]",
                (usageFields.length > 0 || totalFields.length > 0) && "mt-2 border-t border-line pt-[7px]",
              )}
            >
              {timingData.map(([label, val]: readonly [string, string]) => (
                <span
                  key={label}
                  data-metric-timing={label}
                  className="composer-metrics-detail-timing-item flex min-w-0 items-baseline justify-between gap-x-2"
                >
                  <span className="composer-metrics-detail-label shrink-0 whitespace-nowrap text-muted">{label}</span>
                  <b
                    className="ml-auto text-right font-normal text-fg"
                    aria-label={label === "模型耗时" && modelDurationDetail ? modelDurationDetail : undefined}
                  >
                    {val}
                  </b>
                </span>
              ))}
            </div>
          ) : null}
        </div>
      </PopoverContent>
    </PopoverRoot>
  );
}

/* ---------- 3. 外置底栏右侧：Claude / AGY 5h/7d 额度条 + 固定 320px 详情弹层（3px 轨 + 蓝/紫行） ---------- */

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

/**
 * 输入框外侧右下 Claude / Antigravity 额度条与固定 320px 详情弹层（C-15，对齐 claude-usage.js 与 conversation.css:131-200）：
 * - 底部按钮正文色 `text-fg`、高 20px，仅展示 `5h xx%  7d xx%`（无圆点、无“剩余”前缀）；
 * - 弹层固定 320px 宽、`14px` 内边距、邮箱默认脱敏（眼睛紧跟账号文本、订阅紫标靠右）；
 * - 窗口采用 3px 进度条轨道 + 底部单行指标（蓝 `#4998e3` `usageConsumed` 已消耗、紫 `#ae86e8` `usageForecast` 预测、右侧重置时间）。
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
              "claude-usage claude-usage-btn elves-focus-ring pointer-events-auto inline-flex h-[20px] cursor-pointer items-center justify-end gap-2 border-0 bg-transparent px-0.5 py-0",
              "text-[length:calc(var(--font-size,14px)*0.785714)] leading-[20px] tabular-nums whitespace-nowrap text-fg select-none",
              className,
            )}
          >
            {windows.length > 0 ? (
              windows.map(win => (
                <span
                  key={`${activeGroup?.id ?? ""}:${win.key}`}
                  data-role="quota-window-pill"
                  className="claude-usage-window inline-flex items-center gap-[5px] whitespace-nowrap"
                >
                  <span>{win.short}</span>
                  <span className="claude-usage-percent">{Math.round(win.remainingPercent)}%</span>
                </span>
              ))
            ) : (
              <span>额度</span>
            )}
          </button>
        }
      />

      {/* 固定 320px 详情弹层（对齐 claude-usage.js:709 宽度约束，可视区不足 336px 时留两侧各 8px） */}
      <PopoverContent
        side="top"
        align="end"
        data-role="instance-quota-popover"
        className="claude-usage-tooltip w-[320px] max-w-[calc(100vw-16px)] rounded-[10px] border border-menu-divider bg-control p-[14px] text-[length:var(--control-font-size-sm,12px)] leading-[1.5] text-fg"
      >
        <div className="flex flex-col">
          <div className="claude-usage-title mb-3 flex items-center gap-2 text-[length:var(--control-font-size-md,13px)] font-semibold whitespace-nowrap">
            <span data-role="quota-account-email" className="claude-usage-title-text min-w-0 flex-[0_1_auto] truncate text-fg">
              {quota.accountEmail ? (emailRevealed ? quota.accountEmail : maskedEmail) : quota.backend === "antigravity" ? "Antigravity 额度" : "Claude 额度"}
            </span>
            {quota.accountEmail ? (
              <button
                type="button"
                data-role="quota-email-toggle"
                aria-label={emailRevealed ? "隐藏完整邮箱" : "显示完整邮箱"}
                aria-pressed={emailRevealed}
                onClick={() => setEmailRevealed(prev => !prev)}
                className="claude-usage-account-toggle elves-focus-ring inline-grid h-5 w-6 shrink-0 cursor-pointer place-items-center rounded-[4px] border-0 bg-transparent p-0 text-muted hover:bg-hover hover:text-fg"
              >
                <Icon name={emailRevealed ? "eyeOff" : "eye"} size={14} />
              </button>
            ) : null}
            {subscriptionBadge ? (
              <span className="claude-usage-subscription ml-auto inline-block h-5 max-w-[128px] min-w-0 flex-[0_1_auto] truncate rounded-[6px] border border-[color-mix(in_srgb,#ad83e7_45%,transparent)] bg-[color-mix(in_srgb,#ad83e7_15%,transparent)] px-1.5 text-[length:var(--menu-description-font-size,11px)] font-semibold leading-[18px] text-[color-mix(in_srgb,#ad83e7_65%,var(--text))]">
                {subscriptionBadge}
              </span>
            ) : null}
          </div>

          {sortedGroups.length > 1 ? (
            <div className="mb-3">
              <Segmented
                size="sm"
                value={activeGroup?.id ?? sortedGroups[0]!.id}
                onValueChange={val => setSelectedGroupId(val)}
                options={sortedGroups.map(g => ({ value: g.id, label: g.label }))}
              />
            </div>
          ) : null}

          <div className="flex flex-col gap-4">
            {windows.map(win => {
              const resetStaticFull = win.resetAtMs == null ? win.remainingPercent >= 100 : win.resetAtMs <= nowMs;
              const resetCompact = resetStaticFull ? win.short : formatQuotaResetCompact(win.resetAtMs, nowMs, { fullWindow: win.short });
              const resetTitle = resetStaticFull
                ? ""
                : formatResetHoverTitle(win.resetAtMs, win.timeZone ?? quota.timeZone, win.hostLocal ?? quota.hostLocal, nowMs);
              const hasConsumed = isValidNonNegativeNumber(win.usedCostUsd) || isValidNonNegativeNumber(win.usedTokens);
              const hasForecast =
                (isValidNonNegativeNumber(win.estimatedTotalCostUsd) && win.estimatedTotalCostUsd > 0) ||
                (isValidNonNegativeNumber(win.estimatedTotalTokens) && win.estimatedTotalTokens > 0);
              const remainingPct = Math.min(100, Math.max(0, win.remainingPercent));

              return (
                <div key={win.key} className="claude-usage-section flex flex-col">
                  <div className="claude-usage-detail-row flex items-center justify-between gap-3 tabular-nums whitespace-nowrap">
                    <span className="font-medium text-fg">{win.label}</span>
                    <span className="claude-usage-remaining text-[length:var(--menu-description-font-size,11px)] text-fg">
                      剩余 {Math.round(remainingPct)}%
                    </span>
                  </div>

                  {/* 3px 进度条轨道（对齐 conversation.css:186-187） */}
                  <div className="claude-usage-track mt-1.5 h-[3px] w-full overflow-hidden rounded-[2px] bg-[color-mix(in_srgb,var(--text)_18%,transparent)]">
                    <div
                      className="claude-usage-fill h-full bg-[color-mix(in_srgb,var(--text)_70%,transparent)] transition-[width] duration-150"
                      style={{ width: `${remainingPct}%` }}
                    />
                  </div>

                  <div className="claude-usage-metrics mt-2 flex items-center justify-between gap-x-3 text-[length:var(--menu-description-font-size,11px)] tabular-nums whitespace-nowrap text-[color-mix(in_srgb,var(--text)_75%,var(--muted))]">
                    <div className="claude-usage-stats flex min-w-0 items-center gap-2.5">
                      {hasConsumed ? (
                        <span className="claude-usage-metric claude-usage-consumed inline-flex items-center gap-1" title="已消耗估算">
                          <span className="inline-flex h-3 w-3 shrink-0 items-center justify-center rounded-[4px] bg-[color-mix(in_srgb,#4998e3_16%,transparent)] text-[#4998e3]">
                            <Icon name="usageConsumed" size={12} />
                          </span>
                          <span>
                            {isValidNonNegativeNumber(win.usedCostUsd)
                              ? formatUsdCompact(win.usedCostUsd)
                              : isValidNonNegativeNumber(win.usedTokens)
                                ? formatTokenCount(win.usedTokens)
                                : "—"}
                          </span>
                        </span>
                      ) : null}
                      {hasForecast ? (
                        <span className="claude-usage-metric claude-usage-forecast inline-flex items-center gap-1" title="总额度预测">
                          <span className="inline-flex h-3 w-3 shrink-0 items-center justify-center rounded-[4px] bg-[color-mix(in_srgb,#ae86e8_16%,transparent)] text-[#ae86e8]">
                            <Icon name="usageForecast" size={12} />
                          </span>
                          <span>
                            {isValidNonNegativeNumber(win.estimatedTotalCostUsd)
                              ? formatUsdCompact(win.estimatedTotalCostUsd)
                              : isValidNonNegativeNumber(win.estimatedTotalTokens)
                                ? formatTokenCount(win.estimatedTotalTokens)
                                : "—"}
                          </span>
                        </span>
                      ) : null}
                    </div>
                    <span
                      className="claude-usage-reset ml-auto shrink-0 text-right text-[length:var(--menu-description-font-size,11px)] text-muted"
                      title={resetTitle || undefined}
                    >
                      {resetCompact}
                    </span>
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      </PopoverContent>
    </PopoverRoot>
  );
}

/* ---------- 4. 外置底栏组合容器（C-15：绝对定位在 .composer-anchor 底部外侧 top-full h-[20px]） ---------- */

export interface ComposerFooterBarProps {
  readonly metrics?: ComposerMetricsSnapshot | null;
  readonly tokenUsage?: SessionTokenUsageMetrics | null;
  readonly activeTurnDurationMs?: number | null;
  readonly quota?: ExternalQuotaSummary | null;
  readonly onQuotaRefresh?: (options: { readonly manual: boolean; readonly verifyAccount: boolean }) => void;
  readonly isSidePane?: boolean;
  readonly className?: string;
}

/**
 * 输入区外置底栏（C-15，对齐基线 6072e9be6 conversation.css:131-164）：
 * - 主面板绝对定位在 `.composer-anchor` 底部外侧 `top-full h-[20px] px-[12px]`，占用 `.composer-area` 既有 20px 底边距，绝不撑高输入框；
 * - 侧边窄面板按组折行保持完整统计可见；
 * - 左侧展示 `.composer-metrics` 会话 Token 统计（点击 2 列 subgrid `$` 明细），右侧展示 `.claude-usage` 5h/7d 额度条（点击 320px 弹层）。
 */
export function ComposerFooterBar({ metrics, tokenUsage, activeTurnDurationMs, quota, onQuotaRefresh, isSidePane = false, className }: ComposerFooterBarProps) {
  const hasMetrics = Boolean(deriveMetricsSnapshot(metrics, tokenUsage));
  const hasQuota = Boolean(quota && ((quota.windows?.length ?? 0) > 0 || (quota.groups?.length ?? 0) > 0 || quota.accountEmail || quota.subscriptionLabel));
  if (!hasMetrics && !hasQuota) return null;

  return (
    <div
      data-role="composer-footer-bar"
      className={cn(
        "composer-footer-bar flex w-full min-w-0 items-center justify-between gap-2 px-[12px] text-fg",
        isSidePane ? "static min-h-[20px] flex-wrap pt-0.5" : "pointer-events-none absolute inset-x-0 top-full h-[20px]",
        className,
      )}
    >
      <div className="flex min-w-0 items-center">
        <ComposerMetricsStrip metrics={metrics} tokenUsage={tokenUsage} activeTurnDurationMs={activeTurnDurationMs} />
      </div>
      <div className="ml-auto flex shrink-0 items-center">
        <ExternalQuotaBar quota={quota} onOpenRefresh={onQuotaRefresh} />
      </div>
    </div>
  );
}
