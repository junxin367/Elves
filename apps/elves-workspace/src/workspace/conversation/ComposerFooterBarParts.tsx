import { cn } from "@elves/ui";
import { formatExactTokenCount } from "../../../../../assets/harness/format.js";
import { composerMetricsCompact, composerMetricsFieldAccessibleLabel } from "../../protocol/composer/metrics";
import type { ExternalQuotaWindowExtra } from "../useWorkspaceRootAux";
import { RollingMetricNumber } from "./RollingMetricNumber";
import { type MetricsDetailUsageField, formatMetricsFee } from "./composerFooterHelpers";

/* ---------- 1. 会话 Token 统计明细网格子组件（C-15） ---------- */

// 按 v0.1.3 基线还原（UIP-0171）：以 inline-grid 同格不可见伪元素（"999.9k / $99.99" 与 "99.9M / $99.99"，字重固定 400）稳住双列宽度 293.84px（内容 267.84px），桌面与手机共用。
const METRICS_DETAIL_VALUE_CLASS =
  "composer-metrics-detail-value ml-auto inline-grid min-w-0 max-w-full justify-items-end text-right " +
  "before:[grid-area:1/1] before:invisible before:pointer-events-none before:select-none before:whitespace-pre before:max-w-full before:overflow-clip before:font-normal before:content-['999.9k_/_$99.99'] " +
  "after:[grid-area:1/1] after:invisible after:pointer-events-none after:select-none after:whitespace-pre after:max-w-full after:overflow-clip after:font-normal after:content-['99.9M_/_$99.99']";
const METRICS_DETAIL_TEXT_CLASS = "composer-metrics-detail-text [grid-area:1/1] max-w-full whitespace-pre-wrap [overflow-wrap:anywhere]";

/** 会话统计悬浮卡分项与汇总行共用单格渲染（含稳宽伪元素与完整无障碍朗读标签）。 */
export function MetricsDetailFieldRow({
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

export interface ComposerMetricsDetailBodyProps {
  readonly usageFields: readonly MetricsDetailUsageField[];
  readonly totalFields: readonly MetricsDetailUsageField[];
  readonly hasBillingCost: boolean;
  readonly orderedTimings: ReadonlyArray<readonly [string, string]>;
  readonly modelDurationDetail: string | null;
}

/** 会话 Token 统计弹层正文：2 列 subgrid 分项 + 虚线双列汇总 + 耗时明细区。 */
export function ComposerMetricsDetailBody({ usageFields, totalFields, hasBillingCost, orderedTimings, modelDurationDetail }: ComposerMetricsDetailBodyProps) {
  return (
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
  );
}

/* ---------- 2. 底栏 5h/7d 紧凑滚动百分比胶囊（LP-0462 / LP-0264） ---------- */

export interface ExternalQuotaBarWindowPillsProps {
  readonly barWindows: readonly ExternalQuotaWindowExtra[];
  readonly barGroupId: string;
  readonly quotaIdentityKey: string;
}

/**
 * 外置底栏右侧 5h/7d 紧凑滚动百分比项：
 * - 用户要求底部额度只按“5h xx%  7d xx%”紧凑展示：去掉窗口之间的圆点分隔符，且 5h 前不得出现“剩余”“上次记录”或任何描述词；（LP-0462 按 6072e9be6 恢复）
 * - 用户要求（2026-12-10）：编辑底部额度百分比变化时复用 Token 统计的逐位数字滚动效果，原地复用窗口与百分比节点避免动画轨道卸载闪断；（LP-0462 按 6072e9be6 恢复）
 * - 按 detailKey（含 AGY 模型分组前缀）隔离状态，切换实例、账号、隐藏或模型分组时释放旧状态防止跨来源误滚动。（LP-0264 按 6072e9be6 恢复）
 */
export function ExternalQuotaBarWindowPills({ barWindows, barGroupId, quotaIdentityKey }: ExternalQuotaBarWindowPillsProps) {
  return (
    <>
      {barWindows.map(win => {
        const detailKey = `${barGroupId}:${win.key}`;
        return (
          <span key={detailKey} data-role="quota-window-pill" className="claude-usage-window inline-flex items-center gap-[5px] whitespace-nowrap">
            <span>{win.short}</span>
            <span className="claude-usage-percent inline-flex items-center font-normal">
              <RollingMetricNumber value={Math.round(win.remainingPercent)} format={String} resetKey={`${quotaIdentityKey}:${detailKey}`} />
              <span>%</span>
            </span>
          </span>
        );
      })}
    </>
  );
}
