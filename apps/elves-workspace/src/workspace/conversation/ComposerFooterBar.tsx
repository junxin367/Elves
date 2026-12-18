import { Icon, PopoverContent, PopoverRoot, PopoverTrigger, cn } from "@elves/ui";
import { type CSSProperties, type KeyboardEvent, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  formatExactTokenCount,
  formatQuotaResetCompact,
  formatTokenCount,
  isValidNonNegativeNumber,
  maskAccountEmail,
} from "../../../../../assets/harness/format.js";
import {
  bindComposerFooterMetricsLayout,
  buildComposerMetricsPresentation,
  composerMetricsCacheCountdown,
  composerMetricsCompact,
  composerMetricsFieldAccessibleLabel,
  contextUsage,
} from "../../protocol/composer/metrics";
import { formatQuotaResetHoverTitle, formatQuotaSubscriptionBadge, formatQuotaUsd, resolveModelQuotaGroupId } from "../useWorkspaceRootAux";
import { sortAntigravityQuotaGroups } from "./composerModel";
import {
  type ComposerBillingRow,
  type ComposerBillingSummary,
  type ComposerMetricsSnapshot,
  type ContextWindowUsageInput,
  type MetricsDetailUsageField,
  buildMetricsUsageFields,
  deriveMetricsSnapshot,
  formatMetricsFee,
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
              // 按 v0.1.3 基线还原（UIP-0233 手机/触屏连带，baseline-src style.css:1354）：粗指针触屏端同步使用 32×36px 点击热区。
              "context-info context-usage-btn elves-focus-ring relative flex h-7 w-7 shrink-0 cursor-pointer items-center justify-center rounded-[6px] border-0 bg-transparent p-0 text-muted select-none",
              "aria-expanded:text-fg max-[760px]:h-9 max-[760px]:w-8 [@media(pointer:coarse)]:h-9 [@media(pointer:coarse)]:w-8",
              className,
            )}
          >
            <span aria-hidden="true" data-role="context-usage-ring-graphic" className="context-usage-ring" style={ringStyle}>
              {usage ? `${usage.percent}%` : "—"}
            </span>
          </button>
        }
      />
      {/* 按 v0.1.3 基线还原（UIP-0229/UIP-0230/UIP-0231/UIP-0232/UIP-0235，baseline-src metrics.js:852 & style.css:1312）：左对齐圆环（align="start"）、role="tooltip"、overflow: auto、宽 max-content（min 140px / max 300px）、圆角 12px、字号 11.2px（0.8×--font-size）/ 行高 17.92px（1.6），桌面与手机共用。 */}
      {/* 用户要求（UIP-0234，对齐 UIP-0190）：关闭仅保留 120ms 纯 opacity（1→0）淡出，禁止位移或缩放，打开保持基线 0ms 即时显现（桌面与手机共用）。 */}
      <PopoverContent
        role="tooltip"
        side="top"
        align="start"
        data-role="context-usage-popover"
        data-exit-motion="fade"
        className="context-usage-tooltip w-max min-w-[min(140px,calc(100vw-16px))] max-w-[min(300px,calc(100vw-16px))] gap-[5px] overflow-auto rounded-[var(--radius-popup,12px)] border border-line bg-control px-3 py-2.5 text-[length:calc(var(--font-size,14px)*0.8)] leading-[1.6] [overflow-wrap:anywhere]"
      >
        <div className="context-usage-value font-semibold tabular-nums text-fg select-text">{singleLineText}</div>
      </PopoverContent>
    </PopoverRoot>
  );
}

/* ---------- 2. 外置左下 Token 统计条与 2 列 subgrid 明细 Popover（C-15） ---------- */

// 按 v0.1.3 基线还原（UIP-0171）：以 inline-grid 同格不可见伪元素（"999.9k / $99.99" 与 "99.9M / $99.99"，字重固定 400）稳住双列宽度 293.84px（内容 267.84px），桌面与手机共用。
const METRICS_DETAIL_VALUE_CLASS =
  "composer-metrics-detail-value ml-auto inline-grid min-w-0 max-w-full justify-items-end text-right " +
  "before:[grid-area:1/1] before:invisible before:pointer-events-none before:select-none before:whitespace-pre before:max-w-full before:overflow-clip before:font-normal before:content-['999.9k_/_$99.99'] " +
  "after:[grid-area:1/1] after:invisible after:pointer-events-none after:select-none after:whitespace-pre after:max-w-full after:overflow-clip after:font-normal after:content-['99.9M_/_$99.99']";
const METRICS_DETAIL_TEXT_CLASS = "composer-metrics-detail-text [grid-area:1/1] max-w-full whitespace-pre-wrap [overflow-wrap:anywhere]";

/** 会话统计悬浮卡分项与汇总行共用单格渲染（含稳宽伪元素与完整无障碍朗读标签）。 */
function MetricsDetailFieldRow({
  field,
  hasBillingCost,
  isTotal = false,
  spanFull = false,
}: {
  readonly field: MetricsDetailUsageField;
  readonly hasBillingCost: boolean;
  readonly isTotal?: boolean;
  readonly spanFull?: boolean;
}) {
  return (
    <div
      role="listitem"
      aria-label={composerMetricsFieldAccessibleLabel(field.label, field.tokens, hasBillingCost ? field.costUsd : null)}
      className={cn(
        "composer-metrics-detail-field flex min-w-0 flex-wrap content-start items-baseline justify-between gap-x-[var(--detail-gap)] gap-y-0",
        isTotal && "font-semibold text-fg",
        spanFull && "col-span-full",
      )}
    >
      <span className={cn("composer-metrics-detail-label shrink-0 whitespace-nowrap", !isTotal && "text-muted")}>{field.label}</span>
      <span className={cn(METRICS_DETAIL_VALUE_CLASS, !isTotal && "text-fg")}>
        <span className={METRICS_DETAIL_TEXT_CLASS}>
          {hasBillingCost ? (
            <>
              <span>{composerMetricsCompact(field.tokens)}</span>
              <span className={cn("composer-metrics-detail-fee", !isTotal && "text-muted")}> / {formatMetricsFee(field.costUsd)}</span>
            </>
          ) : (
            formatExactTokenCount(field.tokens)
          )}
        </span>
      </span>
    </div>
  );
}

/**
 * 输入框外侧左下会话 Token 统计条与 2 列 subgrid `$` 明细 Popover（C-15，对齐 metrics.js:620-871 与 conversation.css:137-164,281-314）：
 * - 正文色 `text-fg`、高 20px、字号 `calc(var(--font-size) * 0.785714)`；无数据时隐藏、绝不显示 `—tk/s` 占位；
 * - 点击展开 2 列 `repeat(2, minmax(0, 1fr))` + `subgrid` 明细卡：上方分项（输入/输出/读取/写入）+ 1px 淡虚线双列汇总（左「本轮」、右「累计」）+ 下方耗时区。
 */
export function ComposerMetricsStrip({
  metrics,
  tokenUsage,
  activeTurnDurationMs = null,
  isSidePane = false,
}: {
  readonly metrics?: ComposerMetricsSnapshot | null;
  readonly tokenUsage?: SessionTokenUsageMetrics | null;
  readonly activeTurnDurationMs?: number | null;
  readonly isSidePane?: boolean;
}) {
  const snapshot = useMemo(() => deriveMetricsSnapshot(metrics, tokenUsage), [metrics, tokenUsage]);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const cacheCountdown = useMemo(() => (snapshot ? composerMetricsCacheCountdown(snapshot, nowMs) : null), [snapshot, nowMs]);
  // 按 v0.1.3 基线还原（UIP-0173，baseline-src ui/tooltip.js:55-59,68）：锚定首组文字 .composer-metric-group（桌面 x=499px、手机与侧边一致）并保留 6px 上下间距（y=778.84px）。
  const firstGroupRef = useRef<HTMLSpanElement | null>(null);

  useEffect(() => {
    if (!cacheCountdown?.nextUpdateMs) return;
    const timer = setTimeout(() => setNowMs(Date.now()), cacheCountdown.nextUpdateMs);
    return () => clearTimeout(timer);
  }, [cacheCountdown]);

  // 按 v0.1.3 基线还原（UIP-0167）：透传由轮次记录补齐的工具/压缩耗时并按 8 项基线顺序展示（桌面与手机共用）。
  const presentation = buildComposerMetricsPresentation(snapshot, { activeTurnDurationMs, cacheCountdown });
  if (!snapshot || !presentation) return null;

  const { title: detailTitle, fields: usageFields, totals: totalFields, hasBillingCost } = buildMetricsUsageFields(snapshot);
  const { barParts, orderedTimings, modelDurationDetail, summaryAria } = presentation;

  return (
    <PopoverRoot>
      <PopoverTrigger
        render={
          <button
            type="button"
            data-role="composer-metrics-trigger"
            aria-label={summaryAria}
            className={cn(
              // 按 v0.1.3 基线还原（UIP-0180）：主面板（桌面与手机共用）绝对定位在左侧 12px，按 --composer-quota-width 预留右侧额度区宽度并支持溢出 10px 渐隐遮罩；手机 <=760px 组间距收紧为 7px。
              "composer-metrics elves-focus-ring pointer-events-auto inline-flex min-w-0 cursor-pointer items-center border-0 bg-transparent py-0 pr-0 text-[length:calc(var(--font-size,14px)*0.785714)] leading-[20px] tabular-nums whitespace-nowrap text-fg select-none",
              isSidePane
                ? "static h-auto min-h-[20px] max-w-none flex-wrap gap-x-[7px] gap-y-0 overflow-visible pl-0"
                : "absolute top-0 left-[12px] h-[20px] max-w-[calc(100%_-_24px_-_var(--composer-quota-width,0px))] gap-[10px] overflow-hidden pl-0.5 max-[760px]:gap-[7px] data-[overflow=true]:[mask-image:linear-gradient(to_right,#000_calc(100%-10px),transparent)]",
            )}
          >
            {barParts.map((part, idx) => (
              <span key={part} ref={idx === 0 ? firstGroupRef : undefined} className="composer-metric-group shrink-0 whitespace-pre">
                {part}
              </span>
            ))}
          </button>
        }
      />
      {/* 按 v0.1.3 基线还原（UIP-0171/UIP-0172/UIP-0173/UIP-0175/UIP-0177，baseline-src style.css:1313,1317）：显式设置 aria-label="Token 统计"，display: block、overflow: auto、max-height: calc(100dvh - 16px)（996px 视口下 980px），min-w-0 配合伪元素稳宽至 293.84px，
          单层阴影 [box-shadow:0_4px_16px_#0002]（rgba(0,0,0,0.133) 0px 4px 16px 0px，深浅色及手机一致，不改全局 .elves-menu-popup），
          通过 positionerAnchor 对齐首组文字左缘（x=499px）并保留 sideOffset={6}（y=778.84px），<=340px 极窄手机同步收紧外边距与列间距。 */}
      {/* 用户要求（UIP-0176，对齐 UIP-0190）：关闭仅保留 120ms 纯 opacity（1→0）淡出，禁止位移或缩放，打开保持基线 0ms 即时显现（桌面与手机共用）。 */}
      <PopoverContent
        positionerAnchor={firstGroupRef}
        side="top"
        align="start"
        sideOffset={6}
        aria-label="Token 统计"
        data-role="composer-metrics-popover"
        data-exit-motion="fade"
        className="composer-metrics-detail block max-h-[calc(100dvh-16px)] w-max min-w-0 max-w-[calc(100vw-16px)] overflow-auto overscroll-contain rounded-[12px] border border-line bg-control p-0 text-[length:var(--menu-description-font-size,11px)] leading-[1.6] text-fg select-text [box-shadow:0_4px_16px_#0002] [scrollbar-width:thin] [--detail-pad:12px] [--detail-gutter:16px] [--detail-gap:8px] max-[340px]:[--detail-pad:7px] max-[340px]:[--detail-gutter:8px] max-[340px]:[--detail-gap:5px]"
      >
        {/* 按 v0.1.3 基线还原（UIP-0174，baseline-src style.css:1318）：标题行保持 position: sticky; top: 0; z-index: 1 随悬浮卡内部滚动吸顶（桌面与手机共用）。 */}
        <div className="composer-metrics-detail-header sticky top-0 z-[1] flex items-center bg-control px-[var(--detail-pad)] pt-2.5 pb-[7px] [contain:inline-size]">
          <strong title={detailTitle} className="min-w-0 flex-1 truncate font-semibold text-fg">
            {detailTitle}
          </strong>
        </div>

        <div className="composer-metrics-detail-body grid grid-cols-2 gap-x-[var(--detail-gutter)] px-[var(--detail-pad)] pb-[11px] tabular-nums">
          {usageFields.length > 0 || totalFields.length > 0 ? (
            <div role="list" aria-label="Token 和估算费用" className="composer-metrics-detail-usage col-span-full grid grid-cols-subgrid gap-y-[3px]">
              {usageFields.map(field => (
                <MetricsDetailFieldRow key={field.slot} field={field} hasBillingCost={hasBillingCost} />
              ))}

              {totalFields.length > 0 ? (
                <div
                  role="presentation"
                  className={cn(
                    // 按 v0.1.3 基线还原（UIP-0166 / baseline-src style.css:1330）：汇总行仅顶边 1px dashed color-mix(var(--line) 72%)，
                    // 右/下/左边 0px none，汇总行高 23.59px / 卡片高 191.16px；跳过 Preflight 时禁用四边 border-dashed 防止 3px 粗虚线围框（桌面与手机共用）。
                    "composer-metrics-detail-totals col-span-full grid grid-cols-subgrid",
                    usageFields.length > 0 && "mt-1 pt-[5px] [border-top:1px_dashed_color-mix(in_srgb,var(--line)_72%,transparent)]",
                  )}
                >
                  {totalFields.map(field => (
                    <MetricsDetailFieldRow key={field.slot} field={field} hasBillingCost={hasBillingCost} isTotal spanFull={totalFields.length === 1} />
                  ))}
                </div>
              ) : null}
            </div>
          ) : null}

          {orderedTimings.length > 0 ? (
            <div
              className={cn(
                "composer-metrics-detail-timings col-span-full grid grid-cols-subgrid gap-y-[3px]",
                (usageFields.length > 0 || totalFields.length > 0) && "mt-2 border-t border-line pt-[7px]",
              )}
            >
              {orderedTimings.map(([label, val]: readonly [string, string]) => (
                <span
                  key={label}
                  data-metric-timing={label}
                  className="composer-metrics-detail-timing-item flex min-w-0 flex-wrap content-start items-baseline justify-between gap-x-[var(--detail-gap)] gap-y-0"
                >
                  <span className="composer-metrics-detail-label shrink-0 whitespace-nowrap text-muted">{label}</span>
                  <b
                    className="ml-auto max-w-full text-right font-normal text-fg whitespace-normal [overflow-wrap:anywhere]"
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
  readonly consumedPending?: boolean;
  readonly estimatedTotalCostUsd?: number | null;
  readonly estimatedTotalTokens?: number | null;
  readonly forecastCarriedOver?: boolean;
  readonly timeZone?: string | null;
  readonly hostLocal?: boolean;
}

export interface ExternalQuotaGroupExtra extends QuotaGroupSummary {
  readonly description?: string;
  readonly windows: readonly ExternalQuotaWindowExtra[];
}

export interface ExternalQuotaSummary extends InstanceQuotaSummary {
  readonly subscriptionType?: string | null;
  readonly timeZone?: string | null;
  readonly hostLocal?: boolean;
  readonly historical?: boolean;
  readonly windows?: readonly ExternalQuotaWindowExtra[];
  readonly groups?: readonly ExternalQuotaGroupExtra[];
}

/** 按 v0.1.3 基线还原（UIP-0184/UIP-0186）：已消耗（#4998e3）与预估总额度（#ae86e8）共用指标项（12px 图标 + 费用 / Token）。 */
function QuotaMetricBadge({
  kind,
  cost,
  tokens,
  title,
}: {
  readonly kind: "consumed" | "forecast";
  readonly cost: number | null | undefined;
  readonly tokens: number | null | undefined;
  readonly title: string;
}) {
  const costText = isValidNonNegativeNumber(cost) ? formatQuotaUsd(cost) : null;
  const tokenText = isValidNonNegativeNumber(tokens) ? formatTokenCount(tokens) : null;
  if (!costText && !tokenText) return null;
  const ariaParts = [costText, tokenText].filter((part): part is string => part !== null);
  const exactSuffix = isValidNonNegativeNumber(tokens) ? ` Token（精确 ${formatExactTokenCount(tokens)} Token）` : "";
  const isForecast = kind === "forecast";
  return (
    <span
      className={cn("claude-usage-metric inline-flex items-center gap-1", isForecast ? "claude-usage-forecast" : "claude-usage-consumed")}
      title={title}
      aria-label={`${isForecast ? "预估总额度" : "已消耗"} ${ariaParts.join(" / ")}${exactSuffix}`}
    >
      <span
        className={cn(
          "ui-icon inline-flex h-3 w-3 shrink-0 items-center justify-center rounded-[4px]",
          isForecast ? "bg-[color-mix(in_srgb,#ae86e8_16%,transparent)] text-[#ae86e8]" : "bg-[color-mix(in_srgb,#4998e3_16%,transparent)] text-[#4998e3]",
        )}
      >
        <Icon name={isForecast ? "usageForecast" : "usageConsumed"} size={12} strokeWidth={1.8} />
      </span>
      {costText && tokenText ? (
        <>
          <span>{costText}</span>
          <span className="claude-usage-slash text-muted">/</span>
          <span>{tokenText}</span>
        </>
      ) : (
        <span>{costText ?? `${tokenText} Token`}</span>
      )}
    </span>
  );
}

/** 按 v0.1.3 基线还原（UIP-0186）：Antigravity 模型分组分段条（290×30px、2 列等分 140×24px、150ms ease 背景/字色过渡）。 */
function QuotaGroupTabList({
  groups,
  activeGroupId,
  onSelect,
}: {
  readonly groups: readonly ExternalQuotaGroupExtra[];
  readonly activeGroupId: string;
  readonly onSelect: (groupId: string) => void;
}) {
  const tabRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const onKeyDown = (event: KeyboardEvent<HTMLButtonElement>, index: number) => {
    const count = groups.length;
    if (count < 2) return;
    const nextIdx =
      event.key === "ArrowRight"
        ? (index + 1) % count
        : event.key === "ArrowLeft"
          ? (index - 1 + count) % count
          : event.key === "Home"
            ? 0
            : event.key === "End"
              ? count - 1
              : -1;
    const next = nextIdx >= 0 ? groups[nextIdx] : null;
    if (!next) return;
    event.preventDefault();
    if (typeof document !== "undefined" && document.documentElement?.dataset) document.documentElement.dataset.inputModality = "keyboard";
    tabRefs.current[nextIdx]?.focus();
    onSelect(next.id);
  };
  return (
    <div
      role="tablist"
      aria-label="模型额度分组"
      data-workspace-surface="subtle"
      className="ui-segmented ui-segmented--sm claude-usage-groups mb-3 grid w-full grid-cols-2 gap-1 rounded-[7px] border border-line bg-[color-mix(in_srgb,var(--text)_7%,transparent)] p-[2px] select-none"
    >
      {groups.map((group, idx) => {
        const selected = group.id === activeGroupId;
        return (
          <button
            key={group.id}
            ref={node => {
              tabRefs.current[idx] = node;
            }}
            type="button"
            role="tab"
            aria-selected={selected}
            tabIndex={selected ? 0 : -1}
            title={group.description || undefined}
            onClick={() => onSelect(group.id)}
            onKeyDown={event => onKeyDown(event, idx)}
            className={cn(
              "ui-segmented-item claude-usage-group-tab elves-focus-ring h-6 min-w-0 cursor-pointer truncate whitespace-nowrap rounded-[5px] border-0 px-2 py-0 text-center text-[length:var(--menu-description-font-size,11px)] leading-[24px] select-none touch-manipulation",
              "transition-[background-color,color,box-shadow] duration-[var(--duration-control-color,var(--duration-control,150ms))] [transition-timing-function:ease] motion-reduce:transition-none",
              selected
                ? "bg-control font-semibold text-fg shadow-[0_1px_2px_rgba(0,0,0,0.133)]"
                : "bg-transparent font-medium text-muted hover:bg-[color-mix(in_srgb,var(--text)_4%,transparent)] hover:text-fg",
            )}
          >
            {group.label}
          </button>
        );
      })}
    </div>
  );
}

/**
 * 输入框外侧右下 Claude / Antigravity 额度条与固定 320px 详情弹层（C-15，对齐 claude-usage.js 与 conversation.css:131-200）：
 * - 底部按钮正文色 `text-fg`、高 20px，仅展示 `5h xx%  7d xx%`（无圆点、无“剩余”前缀）；
 * - 弹层固定 320px 宽、`14px` 内边距、邮箱默认脱敏（眼睛紧跟账号文本、订阅紫标靠右）；
 * - 窗口采用 3px 进度条轨道 + 底部单行指标（蓝 `#4998e3` `usageConsumed` 已消耗、紫 `#ae86e8` `usageForecast` 预测、右侧重置时间）。
 */
export function ExternalQuotaBar({
  quota,
  selectedModelId,
  onOpenRefresh,
  className,
}: {
  readonly quota: ExternalQuotaSummary | null | undefined;
  readonly selectedModelId?: string;
  readonly onOpenRefresh?: (options: { readonly manual: boolean; readonly verifyAccount: boolean }) => void;
  readonly className?: string;
}) {
  const sortedGroups = useMemo(() => sortAntigravityQuotaGroups(quota?.groups) as readonly ExternalQuotaGroupExtra[], [quota?.groups]);
  const [selectedGroupId, setSelectedGroupId] = useState<string>("");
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

  const modelGroupId = resolveModelQuotaGroupId(selectedModelId);
  const barGroup = sortedGroups.find(g => g.id === modelGroupId) ?? sortedGroups[0] ?? null;
  const barWindows: readonly ExternalQuotaWindowExtra[] = barGroup ? barGroup.windows : (quota.windows ?? []);
  // 按 v0.1.3 基线还原（UIP-0181/UIP-0186）：无有效成对 5h/7d 窗口时隐藏触发器，不降级为兜底文案“额度”。
  if (barWindows.length === 0) return null;

  const tipGroup = (selectedGroupId ? sortedGroups.find(g => g.id === selectedGroupId) : null) ?? barGroup;
  const tipWindows: readonly ExternalQuotaWindowExtra[] = tipGroup ? tipGroup.windows : (quota.windows ?? []);

  const nowMs = Date.now();
  const maskedEmail = quota.accountEmail ? maskAccountEmail(quota.accountEmail) : "";
  const displayedEmail = quota.accountEmail ? (emailRevealed ? quota.accountEmail : maskedEmail) : "账号信息";
  const rawSubscriptionType = (quota.subscriptionType ?? quota.subscriptionLabel ?? "").trim();
  const subscriptionBadge = formatQuotaSubscriptionBadge(rawSubscriptionType, quota.backend);
  const subscriptionTitle =
    quota.backend === "antigravity"
      ? `所属 Antigravity 实例官方返回的订阅等级：${subscriptionBadge}`
      : quota.hostLocal === true
        ? `本机 Claude CLI 返回的订阅类型：${rawSubscriptionType}`
        : `所属 WSL Claude CLI 返回的订阅类型：${rawSubscriptionType}`;
  const brandName = quota.backend === "antigravity" ? "Antigravity" : "Claude";
  const localLabel =
    quota.backend === "antigravity" ? "仅此实例本地原生转录日志" : quota.hostLocal === true ? "仅此本机 Claude 原生日志" : "仅此 WSL 本地原生日志";
  const historical = quota.historical === true || barWindows[0]?.historical === true;
  const compactButtonAria = `${brandName} ${maskedEmail ? `登录账号 ${maskedEmail}，` : "账号信息，"}${barGroup ? `${barGroup.label} 分组，` : ""}${historical ? "上次记录，" : ""}${barWindows.map(w => `${w.short} ${Math.round(w.remainingPercent)}%`).join("，")}，查看重置时间`;

  return (
    <PopoverRoot
      open={open}
      onOpenChange={nextOpen => {
        setOpen(nextOpen);
        if (!nextOpen) {
          setEmailRevealed(false);
          setSelectedGroupId("");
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
              // 按 v0.1.3 基线还原（UIP-0181/UIP-0186/UIP-0187）：5h/7d 触发器组间距 5px（桌面与手机一致）、高 20px、总宽 85.28px（右对齐 x=1337.72）。
              "claude-usage claude-usage-btn elves-focus-ring pointer-events-auto inline-flex h-[20px] cursor-pointer items-center justify-end gap-[5px] border-0 bg-transparent px-0.5 py-0",
              "text-[length:calc(var(--font-size,14px)*0.785714)] font-normal leading-[20px] tabular-nums whitespace-nowrap text-fg select-none",
              className,
            )}
          >
            {barWindows.map(win => (
              <span
                key={`${barGroup?.id ?? ""}:${win.key}`}
                data-role="quota-window-pill"
                className="claude-usage-window inline-flex items-center gap-[5px] whitespace-nowrap"
              >
                <span>{win.short}</span>
                <span className="claude-usage-percent inline-flex items-center font-normal">
                  <span>{Math.round(win.remainingPercent)}</span>
                  <span>%</span>
                </span>
              </span>
            ))}
          </button>
        }
      />

      {/* 按 v0.1.3 基线还原（UIP-0182/UIP-0183/UIP-0184/UIP-0185/UIP-0186/UIP-0189，baseline-src claude-usage.js:1032 & style.css:1204）：role="tooltip"、overflow: auto、320px 固定宽、block 直排子块（Claude 3 块高 181px / AGY 4 块高 223px），手机端保持字号与布局一致 */}
      {/* 用户要求（UIP-0190：“保留120ms 的退场，但是不要下移，直接淡化就好了”）：关闭仅保留 120ms 纯 opacity（1→0）淡出，禁止位移或缩放，打开保持基线 0ms 即时显现（桌面与手机共用）。 */}
      <PopoverContent
        role="tooltip"
        side="top"
        align="end"
        data-role="instance-quota-popover"
        data-exit-motion="fade"
        className="claude-usage-tooltip block w-[320px] max-w-[calc(100vw-16px)] overflow-auto rounded-[10px] border border-menu-divider bg-control p-[14px] text-[length:var(--control-font-size-sm,12px)] leading-[1.5] text-fg"
      >
        <div className="claude-usage-title mb-3 flex items-center gap-2 text-[length:var(--control-font-size-md,13px)] leading-[1.5] font-semibold whitespace-nowrap">
          <span
            data-role="quota-account-email"
            title={quota.accountEmail ? displayedEmail : undefined}
            aria-label={quota.accountEmail ? `登录账号：${displayedEmail}` : undefined}
            className="claude-usage-title-text min-w-0 flex-[0_1_auto] truncate text-fg"
          >
            {displayedEmail}
          </span>
          {quota.accountEmail ? (
            <button
              type="button"
              data-role="quota-email-toggle"
              title={emailRevealed ? "隐藏完整邮箱" : "显示完整邮箱"}
              aria-label={emailRevealed ? "隐藏完整邮箱" : "显示完整邮箱"}
              aria-pressed={emailRevealed}
              onClick={() => setEmailRevealed(prev => !prev)}
              className="claude-usage-account-toggle elves-focus-ring inline-grid h-5 w-6 shrink-0 cursor-pointer place-items-center rounded-[4px] border-0 bg-transparent p-0 text-muted hover:bg-hover hover:text-fg"
            >
              <Icon name={emailRevealed ? "eyeOff" : "eye"} size={14} />
            </button>
          ) : null}
          {subscriptionBadge ? (
            <span
              title={subscriptionTitle}
              aria-label={`订阅等级：${subscriptionBadge}`}
              className="ui-badge ui-badge--neutral ui-badge--sm claude-usage-subscription ml-auto inline-block h-5 max-w-[128px] min-w-0 flex-[0_1_auto] truncate rounded-[6px] border border-[color-mix(in_srgb,#ad83e7_45%,transparent)] bg-[color-mix(in_srgb,#ad83e7_15%,transparent)] px-1.5 text-[length:var(--menu-description-font-size,11px)] font-semibold leading-[18px] text-[color-mix(in_srgb,#ad83e7_65%,var(--text))]"
            >
              {subscriptionBadge}
            </span>
          ) : null}
        </div>

        {sortedGroups.length > 1 && tipGroup ? <QuotaGroupTabList groups={sortedGroups} activeGroupId={tipGroup.id} onSelect={setSelectedGroupId} /> : null}

        {tipWindows.map((win, index) => {
          const resetStaticFull = win.resetAtMs == null ? win.usedPercent === 0 : win.resetAtMs <= nowMs;
          const resetCompact = resetStaticFull ? win.short : formatQuotaResetCompact(win.resetAtMs, nowMs, { fullWindow: win.short });
          const rawResetTitle = resetStaticFull
            ? win.key === "sevenDay"
              ? "7天"
              : "5小时"
            : formatQuotaResetHoverTitle(win.resetAtMs, win.timeZone ?? quota.timeZone, win.hostLocal ?? quota.hostLocal, nowMs);
          const resetTitle = rawResetTitle || (win.resetAtMs != null ? ((win.hostLocal ?? quota.hostLocal) ? "当前环境时区未知" : "目标 WSL 时区未知") : "");
          const hasForecast =
            (isValidNonNegativeNumber(win.estimatedTotalCostUsd) && win.estimatedTotalCostUsd > 0) ||
            (isValidNonNegativeNumber(win.estimatedTotalTokens) && win.estimatedTotalTokens > 0);
          const hasConsumed = isValidNonNegativeNumber(win.usedCostUsd) || isValidNonNegativeNumber(win.usedTokens);
          const consumedTitle = `${win.consumedPending ? "本窗口已消耗（本地统计同步中）" : "本窗口已消耗"}；${localLabel}；金额按公开模型价格估算${isValidNonNegativeNumber(win.usedTokens) ? `；精确 ${formatExactTokenCount(win.usedTokens)} Token` : ""}`;
          const forecastTitle = `${win.forecastCarriedOver ? "预估总额度（沿用上一周期预估，新周期产生有效消耗后自动更新）" : "预估总额度（已消耗 ÷ 原生已用比例）"}；${localLabel}；金额按公开模型价格估算${isValidNonNegativeNumber(win.estimatedTotalTokens) ? `；精确 ${formatExactTokenCount(win.estimatedTotalTokens)} Token` : ""}`;
          const remainingPct = Math.min(100, Math.max(0, win.remainingPercent));

          return (
            <section key={win.key} className={cn("claude-usage-section block", index > 0 && "mt-4")}>
              <div className="claude-usage-detail-row flex items-center justify-between gap-3 tabular-nums whitespace-nowrap">
                <span className="text-fg">{`${win.label}额度`}</span>
                <span className="claude-usage-remaining text-[length:var(--menu-description-font-size,11px)] text-fg">剩余 {Math.round(remainingPct)}%</span>
              </div>

              {/* 3px 进度条轨道（对齐 conversation.css:186-187） */}
              <div
                aria-hidden="true"
                className="claude-usage-track mt-1.5 h-[3px] w-full overflow-hidden rounded-[2px] bg-[color-mix(in_srgb,var(--text)_18%,transparent)]"
              >
                <div
                  className="claude-usage-fill h-full bg-[color-mix(in_srgb,var(--text)_70%,transparent)] transition-[width] duration-150"
                  style={{ width: `${remainingPct}%` }}
                />
              </div>

              <div className="claude-usage-metrics mt-2 flex items-center justify-between gap-x-3 text-[length:var(--menu-description-font-size,11px)] leading-[1.5] tabular-nums whitespace-nowrap text-[color-mix(in_srgb,var(--text)_75%,var(--muted))]">
                {hasForecast && hasConsumed ? (
                  <div className="claude-usage-stats flex min-w-0 items-center gap-2.5">
                    <QuotaMetricBadge kind="consumed" cost={win.usedCostUsd} tokens={win.usedTokens} title={consumedTitle} />
                    <QuotaMetricBadge kind="forecast" cost={win.estimatedTotalCostUsd} tokens={win.estimatedTotalTokens} title={forecastTitle} />
                  </div>
                ) : null}
                <span
                  className="claude-usage-reset ml-auto shrink-0 text-right text-[length:var(--menu-description-font-size,11px)] text-muted"
                  title={resetTitle || undefined}
                  aria-label={resetTitle ? `重置时间：${resetTitle}` : undefined}
                >
                  {resetCompact}
                </span>
              </div>
            </section>
          );
        })}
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
  readonly selectedModelId?: string;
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
export function ComposerFooterBar({
  metrics,
  tokenUsage,
  activeTurnDurationMs,
  quota,
  selectedModelId,
  onQuotaRefresh,
  isSidePane = false,
  className,
}: ComposerFooterBarProps) {
  const footerRef = useRef<HTMLDivElement | null>(null);
  const hasMetrics = Boolean(deriveMetricsSnapshot(metrics, tokenUsage));
  const hasQuota = Boolean(quota && ((quota.windows?.length ?? 0) > 0 || (quota.groups?.some(group => group.windows.length > 0) ?? false)));

  // 按 v0.1.3 基线还原（UIP-0180）：主面板（桌面与手机共用）按右侧额度触发器实测宽度 + 2px 写入 --composer-quota-width，
  // 驱动左侧统计触发器 max-width: calc(100% - 24px - var(--composer-quota-width, 0px))，溢出时同步开启 10px 柔和渐隐。
  useLayoutEffect(() => {
    if (!hasMetrics) return;
    return bindComposerFooterMetricsLayout(footerRef.current, isSidePane);
  }, [hasMetrics, hasQuota, isSidePane, metrics, tokenUsage, quota, selectedModelId]);

  if (!hasMetrics && !hasQuota) return null;

  return (
    <div
      ref={footerRef}
      data-role="composer-footer-bar"
      className={cn(
        "composer-footer-bar text-fg",
        isSidePane
          ? "static flex min-h-[20px] w-full min-w-0 flex-wrap items-center justify-between gap-x-[7px] gap-y-0 px-[14px] pt-0.5"
          : "pointer-events-none absolute inset-x-0 top-full h-[20px]",
        className,
      )}
    >
      <ComposerMetricsStrip metrics={metrics} tokenUsage={tokenUsage} activeTurnDurationMs={activeTurnDurationMs} isSidePane={isSidePane} />
      <ExternalQuotaBar
        quota={quota}
        selectedModelId={selectedModelId}
        onOpenRefresh={onQuotaRefresh}
        className={isSidePane ? "ml-auto shrink-0" : "absolute top-0 right-[12px] max-w-[calc(100%_-_24px)]"}
      />
    </div>
  );
}
