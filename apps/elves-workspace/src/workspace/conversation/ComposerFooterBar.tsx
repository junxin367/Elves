import { Icon, PopoverContent, PopoverRoot, PopoverTrigger, cn } from "@elves/ui";
import { type CSSProperties, type KeyboardEvent, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { isValidNonNegativeNumber, maskAccountEmail } from "../../../../../assets/harness/format.js";
import {
  bindComposerFooterMetricsLayout,
  buildComposerMetricsPresentation,
  buildContextUsageRingPresentation,
  composerMetricsCacheAccessibleLabel,
  createComposerMetricsCacheTimerController,
  createComposerMetricsDurationTimerController,
  resolveComposerMetricsCacheCountdown,
} from "../../protocol/composer/metrics";
import { getPageLeaving } from "../../protocol/core/state";
import {
  type ContextUsageInteractionDeps,
  type ExternalQuotaGroupExtra,
  type ExternalQuotaSummary,
  type ExternalQuotaWindowExtra,
  type QuotaRefreshRequestOptions,
  buildExternalQuotaHeaderMeta,
  buildExternalQuotaWindowMeta,
  createContextUsageInteractionController,
  resolveModelQuotaGroupId,
  resolveQuotaTabKeyIndex,
} from "../useWorkspaceRootAux";
import { ComposerMetricsDetailBody, ExternalQuotaBarWindowPills, MetricsDetailFieldRow } from "./ComposerFooterBarParts";
import { ComposerHoverTooltip } from "./ComposerToolbarMenus";
import { ComposerMetricsBarGroups, QuotaMetricBadge, RollingMetricNumber, shouldPreventQuotaTriggerPointerDown } from "./RollingMetricNumber";
import {
  type ComposerBillingRow,
  type ComposerBillingSummary,
  type ComposerMetricsSnapshot,
  type ContextWindowUsageInput,
  buildMetricsUsageFields,
  deriveMetricsSnapshot,
  resolveContextUsageInput,
} from "./composerFooterHelpers";
import { sortAntigravityQuotaGroups } from "./composerModel";
import type { SessionTokenUsageMetrics } from "./conversationModel";

export {
  ComposerMetricsDetailBody,
  ExternalQuotaBarWindowPills,
  MetricsDetailFieldRow,
  QuotaMetricBadge,
  createContextUsageInteractionController,
  shouldPreventQuotaTriggerPointerDown,
};
export type { ComposerMetricsDetailBodyProps, ExternalQuotaBarWindowPillsProps } from "./ComposerFooterBarParts";
export type {
  ComposerBillingRow,
  ComposerBillingSummary,
  ComposerMetricsSnapshot,
  ContextUsageInteractionDeps,
  ContextWindowUsageInput,
  ExternalQuotaGroupExtra,
  ExternalQuotaSummary,
  ExternalQuotaWindowExtra,
  QuotaRefreshRequestOptions,
};

/* ---------- 1. 上下文占用圆环（C-13 + S4：仅 18px 圆环 + 6.5px 环内数字，空态隐藏） ---------- */

export interface ContextUsageRingButtonProps {
  readonly contextWindowInfo?: ContextWindowUsageInput | null;
  readonly tokenUsage?: SessionTokenUsageMetrics | null;
  readonly className?: string;
}

export const CONTEXT_RING_HOVER_DELAY_MS = 300;
export const CONTEXT_RING_LEAVE_DELAY_MS = 120;
// 按 6072e9be6 恢复（LP-0469）：旧位置 assets/harness/features/composer/composer-dom.js:224,290,297
export const CONTEXT_INFO_INITIAL_ARIA_LABEL = "查看上下文用量";
export const COMPOSER_METRICS_INITIAL_ARIA_LABEL = "会话 Token 统计";
export const CLAUDE_USAGE_INITIAL_ARIA_LABEL = "查看 Claude 账号信息";

// 按 6072e9be6 恢复（LP-0100）：旧位置 assets/harness/features/composer/metrics.js:615-645；
// 仅当存在至少一项真实可展示底栏数值（速度/步数/本轮或总用量）时返回 true，AGY 全部未知时隐藏底栏并关闭旧明细。
export function isComposerMetricsDisplayable(snapshot: ComposerMetricsSnapshot | null | undefined, activeTurnDurationMs: number | null = null): boolean {
  return Boolean(snapshot && buildComposerMetricsPresentation(snapshot, { activeTurnDurationMs }));
}

// 按 6072e9be6 恢复（LP-0270）：旧位置 assets/harness/features/composer/metrics.js:372-383,629,754-765,898-918
// 用户要求（2026-12-09）：新一轮已发起但新轮 Token 数据尚未更新时，点击弹窗仍须正常打开并继续显示上一轮已有数据，
// 待新一轮数据返回后再无缝刷新为新一轮数据；切换会话立即关闭并清空旧弹窗与读秒计时器。（LP-0270 按 6072e9be6 恢复）
export function resolveComposerMetricsPopoverState(params: {
  readonly desiredOpen: boolean;
  readonly openSessionKey: string;
  readonly sessionKey: string;
  readonly snapshot: ComposerMetricsSnapshot | null | undefined;
  readonly activeTurnDurationMs?: number | null;
  readonly cacheCountdown?: { readonly label: string } | null;
  readonly now?: number;
  readonly connected?: boolean;
  readonly canLiveTick?: boolean;
}) {
  const presentation = buildComposerMetricsPresentation(params.snapshot, {
    activeTurnDurationMs: params.activeTurnDurationMs ?? null,
    cacheCountdown: params.cacheCountdown ?? null,
    now: params.now,
  });
  const visible = Boolean(params.snapshot && presentation);
  const open = Boolean(params.desiredOpen && visible && params.openSessionKey === params.sessionKey);
  const usage = visible && params.snapshot ? buildMetricsUsageFields(params.snapshot) : null;
  const detailKey =
    usage && presentation && params.snapshot
      ? JSON.stringify([params.snapshot.turnId ?? null, usage.title, usage.fields, usage.totals, presentation.orderedTimings])
      : null;
  const shouldRunDurationTimer = Boolean(open && presentation?.turnDuration?.live && params.connected !== false && params.canLiveTick !== false);
  return { open, sessionKey: params.sessionKey, detailKey, shouldRunDurationTimer, presentation, usage };
}

/**
 * 上下文占用圆环与单行气泡（C-13，对齐 6072e9be6 features/composer/metrics.js:954-967,1025-1064,1098-1152 与 conversation.css:231-235,275-279）：
 * - 按钮固定 28×28px（触屏 32×36px），常驻渲染 18px `.context-usage-ring`（conic-gradient 已达 2px / 未达 1px），
 *   无数据时显示「—」并保持工具栏右侧提示词优化图标坐标稳定，有数据时显示 `${usage.percent}%`；
 * - 用户要求与 Codex 一致，气泡只显示单行正文色（text-fg）用量、百分比和容量；hover 至少延迟 300ms 显示，移出 120ms 宽限，键盘聚焦即时展开，点击可固定/收起。
 */
export function ContextUsageRingButton({ contextWindowInfo, tokenUsage, className }: ContextUsageRingButtonProps) {
  const [open, setOpen] = useState(false);
  const openRef = useRef(open);
  openRef.current = open;
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const interactionRef = useRef<ReturnType<typeof createContextUsageInteractionController> | null>(null);
  if (!interactionRef.current) {
    interactionRef.current = createContextUsageInteractionController({
      getOpen: () => openRef.current,
      setOpen,
      getInputModality: () => (typeof document !== "undefined" ? (document.documentElement?.dataset?.inputModality ?? "") : ""),
      isTriggerFocused: () => typeof document !== "undefined" && triggerRef.current != null && document.activeElement === triggerRef.current,
      isPromptFocused: () => {
        if (typeof document === "undefined") return false;
        const active = document.activeElement as HTMLElement | null;
        return Boolean(active && (active.classList?.contains("prompt-editor") || active.closest?.(".prompt-editor")));
      },
    });
  }

  const resolvedInput = useMemo(() => resolveContextUsageInput(contextWindowInfo, tokenUsage), [contextWindowInfo, tokenUsage]);
  // 按 6072e9be6 恢复（LP-0469 / UI-011）：显式传入 null 视为已明确无用量数据，仅未传参（undefined）保留初始「查看上下文用量」。
  const hasExplicitInput = contextWindowInfo !== undefined || tokenUsage !== undefined;
  const { usage, singleLineText, ariaLabel, percent } = useMemo(
    () => buildContextUsageRingPresentation(resolvedInput, hasExplicitInput, CONTEXT_INFO_INITIAL_ARIA_LABEL),
    [resolvedInput, hasExplicitInput],
  );

  useEffect(() => {
    const ctrl = interactionRef.current;
    return () => {
      ctrl?.dispose();
    };
  }, []);

  const ringStyle: CSSProperties = {
    ["--context-progress" as string]: `${percent}%`,
    // 同时提供内联 conic-gradient，确保单测源码守卫与未加载外部 CSS 场景下仍精确呈环
    background: `radial-gradient(circle closest-side, var(--composer-bg, var(--side)) calc(100% - 2px), transparent calc(100% - 1.5px)), conic-gradient(var(--text-secondary) ${percent}%, transparent 0), radial-gradient(circle closest-side, var(--composer-bg, var(--side)) calc(100% - 1px), transparent calc(100% - 0.5px)), var(--line)`,
  };

  const interaction = interactionRef.current;

  return (
    <PopoverRoot open={open} onOpenChange={nextOpen => interaction.onExternalOpenChange(nextOpen)}>
      <PopoverTrigger
        render={
          <button
            ref={triggerRef}
            type="button"
            data-role="context-usage-ring"
            data-usage-percent={usage ? String(usage.percent) : "unknown"}
            aria-label={ariaLabel}
            onPointerEnter={event => interaction.onPointerEnter(event)}
            onPointerMove={event => interaction.onPointerMove(event)}
            onPointerLeave={() => interaction.onPointerLeave()}
            onFocus={() => interaction.onFocus()}
            onBlur={() => interaction.onBlur()}
            onPointerDown={event => interaction.onPointerDown(event)}
            onClick={() => interaction.onClick()}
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
      {/* 用户要求与 Codex 一致，只显示用量、百分比和容量，不再增加 Claude 或压缩配置说明行。（LP-0498 按 6072e9be6 恢复） */}
      {/* 用户要求用量文字颜色对齐 Codex 正文，不能沿用 muted 提示色；仍只显示原有单行用量。（LP-0498 按 6072e9be6 恢复） */}
      {/* 用户要求 hover 触发气泡弹窗至少延迟 300ms 后再显示，避免鼠标经过上下文环时立即闪出。（LP-0498 按 6072e9be6 恢复） */}
      {/* 按 v0.1.3 基线还原（UIP-0229/UIP-0230/UIP-0231/UIP-0232/UIP-0235，baseline-src metrics.js:852 & style.css:1312）：左对齐圆环（align="start"）、role="tooltip"、overflow: auto、宽 max-content（min 140px / max 300px）、圆角 12px、字号 11.2px（0.8×--font-size）/ 行高 17.92px（1.6），桌面与手机共用。 */}
      {/* 用户要求（UIP-0234，对齐 UIP-0190）：关闭仅保留 120ms 纯 opacity（1→0）淡出，禁止位移或缩放，打开保持基线 0ms 即时显现（桌面与手机共用）。 */}
      <PopoverContent
        role="tooltip"
        side="top"
        align="start"
        data-role="context-usage-popover"
        data-exit-motion="fade"
        onPointerEnter={() => interaction.onTooltipPointerEnter()}
        onPointerLeave={() => interaction.onTooltipPointerLeave()}
        className="context-usage-tooltip w-max min-w-[min(140px,calc(100vw-16px))] max-w-[min(300px,calc(100vw-16px))] gap-[5px] overflow-auto rounded-[var(--radius-popup,12px)] border border-line bg-control px-3 py-2.5 text-[length:calc(var(--font-size,14px)*0.8)] leading-[1.6] [overflow-wrap:anywhere]"
      >
        <div className="context-usage-value font-semibold tabular-nums text-fg select-text">{singleLineText}</div>
      </PopoverContent>
    </PopoverRoot>
  );
}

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
  isSidePane = false,
  connected = true,
  sessionKey = "",
}: {
  readonly metrics?: ComposerMetricsSnapshot | null;
  readonly tokenUsage?: SessionTokenUsageMetrics | null;
  readonly activeTurnDurationMs?: number | null;
  readonly isSidePane?: boolean;
  readonly connected?: boolean;
  readonly sessionKey?: string;
}) {
  const snapshot = useMemo(() => deriveMetricsSnapshot(metrics, tokenUsage), [metrics, tokenUsage]);
  // 按 6072e9be6 恢复（LP-0270）：旧位置 assets/harness/features/composer/metrics.js:372-383；
  // 弹窗打开态绑定当前 sessionKey，切换会话时同步收起旧弹窗并停止读秒，防止跨会话残留。
  const [detailPopover, setDetailPopover] = useState<{ readonly open: boolean; readonly sessionKey: string }>(() => ({ open: false, sessionKey }));
  const [nowMs, setNowMs] = useState(() => Date.now());
  // 按 6072e9be6 恢复（LP-0352）：旧位置 assets/harness/features/composer/metrics.js:774-776；无总用量时隐藏缓存倒计时且不创建计时器。
  const cacheCountdown = useMemo(() => resolveComposerMetricsCacheCountdown(snapshot, nowMs), [snapshot, nowMs]);
  // 按 v0.1.3 基线还原（UIP-0173，baseline-src ui/tooltip.js:55-59,68）：锚定首组文字 .composer-metric-group（桌面 x=499px、手机与侧边一致）并保留 6px 上下间距（y=778.84px）。
  const firstGroupRef = useRef<HTMLSpanElement | null>(null);
  const cacheTimerCtrlRef = useRef<ReturnType<typeof createComposerMetricsCacheTimerController> | null>(null);
  if (!cacheTimerCtrlRef.current) {
    cacheTimerCtrlRef.current = createComposerMetricsCacheTimerController({
      onTick: () => setNowMs(Date.now()),
    });
  }
  const durationTimerCtrlRef = useRef<ReturnType<typeof createComposerMetricsDurationTimerController> | null>(null);
  if (!durationTimerCtrlRef.current) {
    durationTimerCtrlRef.current = createComposerMetricsDurationTimerController({
      onTick: () => setNowMs(Date.now()),
    });
  }

  // 按 6072e9be6 恢复（LP-0352）：旧位置 assets/harness/features/composer/metrics.js:351-352,375,748-749,914-918
  // 切换会话、页面隐藏（document.hidden）、离线（connected=false）或页面离开（pageLeaving / pagehide）时立即清理旧缓存倒计时定时器。
  useEffect(() => {
    const ctrl = cacheTimerCtrlRef.current;
    if (!ctrl) return;
    return ctrl.attach();
  }, []);

  useEffect(() => {
    cacheTimerCtrlRef.current?.sync({ snapshot, sessionKey, connected, now: nowMs });
  }, [snapshot, sessionKey, connected, nowMs]);

  // 按 v0.1.3 基线还原（UIP-0167）：透传由轮次记录补齐的工具/压缩耗时并按 8 项基线顺序展示（桌面与手机共用）。
  // 用户要求工具和压缩耗时只进入对应轮次的 Token 弹窗，不改底栏及其他页面；未返回字段整项省略。（LP-0498 按 6072e9be6 恢复）
  // 用户要求（2026-12-09）：新一轮已发起但新轮 Token 数据尚未更新时，点击弹窗仍须正常打开并继续显示上一轮已有数据，待新一轮数据返回后再无缝刷新为新一轮数据。（LP-0498 按 6072e9be6 恢复）
  // 用户要求无数据时隐藏；首次取得数值直接展示，不从虚构的零开始计数。（LP-0496 按 6072e9be6 恢复）
  const canLiveTick = (typeof document === "undefined" || !document.hidden) && !getPageLeaving();
  const popoverState = resolveComposerMetricsPopoverState({
    desiredOpen: detailPopover.open,
    openSessionKey: detailPopover.sessionKey,
    sessionKey,
    snapshot,
    activeTurnDurationMs,
    cacheCountdown,
    now: nowMs,
    connected,
    canLiveTick,
  });
  const { open: detailOpen, presentation, detailKey, usage } = popoverState;
  const visible = Boolean(snapshot && presentation && usage);
  const turnDuration = presentation?.turnDuration ?? null;

  // 按 6072e9be6 恢复（LP-0320 / LP-0270）：旧位置 assets/harness/features/composer/metrics.js:372-383,898-913
  // 仅在弹窗展开且本轮运行中时本地每秒刷新“本轮耗时”，不发起额外统计请求；切换会话、关闭或终态立即停表。
  useEffect(() => {
    const ctrl = durationTimerCtrlRef.current;
    if (!ctrl) return;
    ctrl.sync({ open: detailOpen && visible, turnDuration, isOnline: connected !== false, canLiveTick });
    return () => ctrl.stop();
  }, [detailOpen, visible, connected, sessionKey, canLiveTick, turnDuration?.live, turnDuration?.durationMs]);

  // 按 6072e9be6 恢复（LP-0100 / LP-0270）：切换会话或统计全部未知隐藏底栏时立即关闭旧明细弹层并停表，避免残留旧弹窗。
  useEffect(() => {
    if (detailPopover.open && (!visible || detailPopover.sessionKey !== sessionKey)) {
      durationTimerCtrlRef.current?.stop();
      setDetailPopover({ open: false, sessionKey });
    }
  }, [detailPopover.open, detailPopover.sessionKey, sessionKey, visible]);

  if (!visible || !snapshot || !presentation || !usage) return null;

  const { title: detailTitle, fields: usageFields, totals: totalFields, hasBillingCost } = usage;
  const { orderedTimings, modelDurationDetail, summaryAria } = presentation;
  // 用户要求（2026-12-09）：删除底栏缓存项悬停气泡弹窗，不再写入 DOM title，估算依据仅保留在无障碍 aria-label 中。（LP-0498 按 6072e9be6 恢复）
  const cacheExpirySource = (snapshot as { readonly cacheExpirySource?: string | null }).cacheExpirySource ?? null;
  const cacheAriaLabel = composerMetricsCacheAccessibleLabel(cacheCountdown, cacheExpirySource);
  const hasCacheCountdown = Boolean(cacheCountdown?.label && isValidNonNegativeNumber(cacheCountdown.amount));
  const hasPrimaryGroups =
    (isValidNonNegativeNumber(snapshot.tokensPerSecond) && snapshot.tokensPerSecond > 0) ||
    (isValidNonNegativeNumber(snapshot.steps) && snapshot.steps > 0) ||
    isValidNonNegativeNumber(snapshot.turnTokens) ||
    isValidNonNegativeNumber(snapshot.totalTokens);
  const metricsResetKey = `${snapshot.source ?? ""}:${isSidePane ? "side" : "main"}`;

  return (
    <PopoverRoot
      open={detailOpen}
      onOpenChange={nextOpen => {
        if (nextOpen) setNowMs(Date.now());
        setDetailPopover({ open: nextOpen, sessionKey });
      }}
    >
      <PopoverTrigger
        render={
          <button
            type="button"
            data-role="composer-metrics-trigger"
            aria-label={summaryAria || COMPOSER_METRICS_INITIAL_ARIA_LABEL}
            className={cn(
              // 按 v0.1.3 基线还原（UIP-0180）：主面板（桌面与手机共用）绝对定位在左侧 12px，按 --composer-quota-width 预留右侧额度区宽度并支持溢出 10px 渐隐遮罩；手机 <=760px 组间距收紧为 7px。
              "composer-metrics elves-focus-ring pointer-events-auto inline-flex min-w-0 cursor-pointer items-center border-0 bg-transparent py-0 pr-0 text-[length:calc(var(--font-size,14px)*0.785714)] leading-[20px] tabular-nums whitespace-nowrap text-fg select-none",
              isSidePane
                ? "static h-auto min-h-[20px] max-w-none flex-wrap gap-x-[7px] gap-y-0 overflow-visible pl-0"
                : "absolute top-0 left-[12px] h-[20px] max-w-[calc(100%_-_24px_-_var(--composer-quota-width,0px))] gap-[10px] overflow-hidden pl-0.5 max-[760px]:gap-[7px] data-[overflow=true]:[mask-image:linear-gradient(to_right,#000_calc(100%-10px),transparent)]",
            )}
          >
            <ComposerMetricsBarGroups snapshot={snapshot} cacheCountdown={null} isSidePane={isSidePane} firstGroupRef={firstGroupRef} />
            {hasCacheCountdown && cacheCountdown ? (
              <span
                key="cache"
                ref={!hasPrimaryGroups ? firstGroupRef : undefined}
                aria-label={cacheAriaLabel ?? undefined}
                className="composer-metric-group inline-flex shrink-0 items-center whitespace-pre"
              >
                <span>{"缓存 "}</span>
                <RollingMetricNumber value={cacheCountdown.amount} format={String} resetKey={`${metricsResetKey}:cache:${cacheCountdown.unit}`} />
                <span>{cacheCountdown.unit}</span>
              </span>
            ) : null}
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
        data-metrics-key={detailKey ?? undefined}
        data-exit-motion="fade"
        className="composer-metrics-detail block max-h-[calc(100dvh-16px)] w-max min-w-0 max-w-[calc(100vw-16px)] overflow-auto overscroll-contain rounded-[12px] border border-line bg-control p-0 text-[length:var(--menu-description-font-size,11px)] leading-[1.6] text-fg select-text [box-shadow:0_4px_16px_#0002] [scrollbar-width:thin] [--detail-pad:12px] [--detail-gutter:16px] [--detail-gap:8px] max-[340px]:[--detail-pad:7px] max-[340px]:[--detail-gutter:8px] max-[340px]:[--detail-gap:5px]"
      >
        {/* 按 v0.1.3 基线还原（UIP-0174，baseline-src style.css:1318）：标题行保持 position: sticky; top: 0; z-index: 1 随悬浮卡内部滚动吸顶（桌面与手机共用）。 */}
        <div className="composer-metrics-detail-header sticky top-0 z-[1] flex items-center bg-control px-[var(--detail-pad)] pt-2.5 pb-[7px] [contain:inline-size]">
          {/* 按 6072e9be6 恢复（LP-0835）：旧位置 assets/harness/ui/tooltip.js:5-160；底栏统计与额度弹层悬停项统一改用主题化 300ms 提示层。 */}
          <ComposerHoverTooltip content={detailTitle} className="min-w-0 flex-1">
            <strong title={detailTitle} className="w-full min-w-0 truncate font-semibold text-fg">
              {detailTitle}
            </strong>
          </ComposerHoverTooltip>
        </div>

        <ComposerMetricsDetailBody
          usageFields={usageFields}
          totalFields={totalFields}
          hasBillingCost={hasBillingCost}
          orderedTimings={orderedTimings}
          modelDurationDetail={modelDurationDetail}
        />
      </PopoverContent>
    </PopoverRoot>
  );
}

/* ---------- 3. 外置底栏右侧：Claude / AGY 5h/7d 额度条 + 固定 320px 详情弹层（3px 轨 + 蓝/紫行） ---------- */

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
    const nextIdx = resolveQuotaTabKeyIndex(event.key, index, groups.length);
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
          <ComposerHoverTooltip key={group.id} content={group.description || undefined} className="min-w-0 w-full">
            <button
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
                "ui-segmented-item claude-usage-group-tab elves-focus-ring h-6 w-full min-w-0 cursor-pointer truncate whitespace-nowrap rounded-[5px] border-0 px-2 py-0 text-center text-[length:var(--menu-description-font-size,11px)] leading-[24px] select-none touch-manipulation",
                "transition-[background-color,color,box-shadow] duration-[var(--duration-control-color,var(--duration-control,150ms))] [transition-timing-function:ease] motion-reduce:transition-none",
                selected
                  ? "bg-control font-semibold text-fg shadow-[0_1px_2px_rgba(0,0,0,0.133)]"
                  : "bg-transparent font-medium text-muted hover:bg-[color-mix(in_srgb,var(--text)_4%,transparent)] hover:text-fg",
              )}
            >
              {group.label}
            </button>
          </ComposerHoverTooltip>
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
  readonly onOpenRefresh?: (options: QuotaRefreshRequestOptions) => void;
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
  const { displayedEmail, subscriptionBadge, subscriptionTitle, localLabel, compactButtonAria, quotaIdentityKey } = buildExternalQuotaHeaderMeta(
    quota,
    barGroup,
    barWindows,
    maskedEmail,
    emailRevealed,
  );

  return (
    <PopoverRoot
      open={open}
      onOpenChange={nextOpen => {
        setOpen(nextOpen);
        if (!nextOpen) {
          setEmailRevealed(false);
          setSelectedGroupId("");
          // 用户要求仅展开时扫描本地日志；关闭、切换授权/实例后丢弃迟到结果，详情失败不影响百分比。（LP-0464 按 6072e9be6 恢复）
          onOpenRefresh?.({ manual: false, verifyAccount: false, tipOpen: false });
        } else {
          // 用户要求缓存优先：先构造完整额度与已缓存数字，再展示弹层，刷新在后台进行。（LP-0463 按 6072e9be6 恢复）
          onOpenRefresh?.({ manual: true, verifyAccount: quota.backend === "antigravity", tipOpen: true });
        }
      }}
    >
      <PopoverTrigger
        render={
          <button
            type="button"
            data-role="claude-usage-trigger"
            aria-label={compactButtonAria || CLAUDE_USAGE_INITIAL_ARIA_LABEL}
            // 用户要求仅点击展开/收起，悬停和聚焦不打开；键盘通过按钮原生 Enter/空格激活。（LP-0463 按 6072e9be6 恢复）
            onPointerDown={event => {
              if (shouldPreventQuotaTriggerPointerDown(event, typeof document !== "undefined" ? document.activeElement : null)) {
                event.preventDefault();
              }
            }}
            className={cn(
              // 按 v0.1.3 基线还原（UIP-0181/UIP-0186/UIP-0187）：5h/7d 触发器组间距 5px（桌面与手机一致）、高 20px、总宽 85.28px（右对齐 x=1337.72）。
              "claude-usage claude-usage-btn elves-focus-ring pointer-events-auto inline-flex h-[20px] cursor-pointer items-center justify-end gap-[5px] border-0 bg-transparent px-0.5 py-0",
              "text-[length:calc(var(--font-size,14px)*0.785714)] font-normal leading-[20px] tabular-nums whitespace-nowrap text-fg select-none",
              className,
            )}
          >
            <ExternalQuotaBarWindowPills barWindows={barWindows} barGroupId={barGroup?.id ?? ""} quotaIdentityKey={quotaIdentityKey} />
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
          <ComposerHoverTooltip content={quota.accountEmail ? displayedEmail : undefined} className="min-w-0 flex-[0_1_auto]">
            <span
              data-role="quota-account-email"
              title={quota.accountEmail ? displayedEmail : undefined}
              aria-label={quota.accountEmail ? `登录账号：${displayedEmail}` : undefined}
              className="claude-usage-title-text max-w-full min-w-0 truncate text-fg"
            >
              {displayedEmail}
            </span>
          </ComposerHoverTooltip>
          {quota.accountEmail ? (
            <ComposerHoverTooltip content={emailRevealed ? "隐藏完整邮箱" : "显示完整邮箱"} className="shrink-0">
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
            </ComposerHoverTooltip>
          ) : null}
          {subscriptionBadge ? (
            <ComposerHoverTooltip content={subscriptionTitle} className="ml-auto max-w-[128px] min-w-0 flex-[0_1_auto]">
              <span
                title={subscriptionTitle}
                aria-label={`订阅等级：${subscriptionBadge}`}
                className="ui-badge ui-badge--neutral ui-badge--sm claude-usage-subscription inline-block h-5 max-w-full min-w-0 truncate rounded-[6px] border border-[color-mix(in_srgb,#ad83e7_45%,transparent)] bg-[color-mix(in_srgb,#ad83e7_15%,transparent)] px-1.5 text-[length:var(--menu-description-font-size,11px)] font-semibold leading-[18px] text-[color-mix(in_srgb,#ad83e7_65%,var(--text))]"
              >
                {subscriptionBadge}
              </span>
            </ComposerHoverTooltip>
          ) : null}
        </div>

        {sortedGroups.length > 1 && tipGroup ? <QuotaGroupTabList groups={sortedGroups} activeGroupId={tipGroup.id} onSelect={setSelectedGroupId} /> : null}

        {tipWindows.map((win, index) => {
          const { resetCompact, resetTitle, hasForecast, hasConsumed, consumedTitle, forecastTitle, remainingPct } = buildExternalQuotaWindowMeta(
            quota,
            win,
            localLabel,
            nowMs,
          );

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
                    <ComposerHoverTooltip content={consumedTitle}>
                      <QuotaMetricBadge
                        kind="consumed"
                        cost={win.usedCostUsd}
                        tokens={win.usedTokens}
                        title={consumedTitle}
                        resetKey={`${quotaIdentityKey}:${tipGroup?.id ?? ""}:${win.key}:consumed`}
                      />
                    </ComposerHoverTooltip>
                    <ComposerHoverTooltip content={forecastTitle}>
                      <QuotaMetricBadge
                        kind="forecast"
                        cost={win.estimatedTotalCostUsd}
                        tokens={win.estimatedTotalTokens}
                        title={forecastTitle}
                        resetKey={`${quotaIdentityKey}:${tipGroup?.id ?? ""}:${win.key}:forecast`}
                      />
                    </ComposerHoverTooltip>
                  </div>
                ) : null}
                {/* 按 6072e9be6 基线多行重置时间展示恢复：保留 \n 分行（首行倒计时、下方每条时区独占一行不折断），对齐 420px 视口上限与等宽数字。 */}
                <ComposerHoverTooltip
                  content={resetTitle || undefined}
                  className="ml-auto shrink-0"
                  popupClassName="w-max max-w-[min(420px,calc(100vw-16px))] whitespace-pre-line tabular-nums"
                >
                  <span
                    className="claude-usage-reset shrink-0 text-right text-[length:var(--menu-description-font-size,11px)] text-muted"
                    title={resetTitle || undefined}
                    aria-label={resetTitle ? `重置时间：${resetTitle}` : undefined}
                  >
                    {resetCompact}
                  </span>
                </ComposerHoverTooltip>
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
  readonly onQuotaRefresh?: (options: QuotaRefreshRequestOptions) => void;
  readonly isSidePane?: boolean;
  readonly connected?: boolean;
  readonly sessionKey?: string;
  readonly className?: string;
}

/**
 * 统一判断输入区外置底栏是否实际渲染可见内容（供 ComposerFooterBar 与 ConversationDockStage 共用单一真源，
 * 避免侧边会话在无统计、过期或外部占用态误撤 `.composer-area` 的 20px 底部预留空间）。
 */
export function resolveComposerFooterVisibility(params: {
  readonly metrics?: ComposerMetricsSnapshot | null;
  readonly tokenUsage?: SessionTokenUsageMetrics | null;
  readonly activeTurnDurationMs?: number | null;
  readonly quota?: ExternalQuotaSummary | null;
  readonly isSidePane?: boolean;
}): { readonly hasMetrics: boolean; readonly hasQuota: boolean; readonly visible: boolean } {
  const derivedSnapshot = deriveMetricsSnapshot(params.metrics, params.tokenUsage);
  const hasMetrics = isComposerMetricsDisplayable(derivedSnapshot, params.activeTurnDurationMs ?? null);
  // 用户要求：侧边会话底部不显示额度信息（桌面与手机/Android 整页侧边统一口径），仅保留统计底栏。
  const hasQuota =
    !params.isSidePane &&
    Boolean(params.quota && ((params.quota.windows?.length ?? 0) > 0 || (params.quota.groups?.some(group => group.windows.length > 0) ?? false)));
  return { hasMetrics, hasQuota, visible: hasMetrics || hasQuota };
}

/**
 * 输入区外置底栏（C-15，对齐基线 6072e9be6 conversation.css:131-164）：
 * - 主面板绝对定位在 `.composer-anchor` 底部外侧 `top-full h-[20px] px-[12px]`，占用 `.composer-area` 既有 20px 底边距，绝不撑高输入框；
 * - 侧边窄面板按组折行保持完整统计可见（单行 20px，无额外 pt，配合 ConversationDockStage 收敛外层 20px 底边距对齐主面板），且不展示额度信息；
 * - 左侧展示 `.composer-metrics` 会话 Token 统计（点击 2 列 subgrid `$` 明细），主面板右侧展示 `.claude-usage` 5h/7d 额度条（点击 320px 弹层）。
 */
export function ComposerFooterBar({
  metrics,
  tokenUsage,
  activeTurnDurationMs,
  quota,
  selectedModelId,
  onQuotaRefresh,
  isSidePane = false,
  connected = true,
  sessionKey = "",
  className,
}: ComposerFooterBarProps) {
  const footerRef = useRef<HTMLDivElement | null>(null);
  const { hasMetrics, hasQuota, visible } = resolveComposerFooterVisibility({
    metrics,
    tokenUsage,
    activeTurnDurationMs,
    quota,
    isSidePane,
  });

  // 按 v0.1.3 基线还原（UIP-0180）：主面板（桌面与手机共用）按右侧额度触发器实测宽度 + 2px 写入 --composer-quota-width，
  // 驱动左侧统计触发器 max-width: calc(100% - 24px - var(--composer-quota-width, 0px))，溢出时同步开启 10px 柔和渐隐；重置时清除残留 data-overflow。
  useLayoutEffect(() => {
    if (!hasMetrics) {
      const btn = footerRef.current?.querySelector<HTMLElement>('[data-role="composer-metrics-trigger"]');
      if (btn) delete btn.dataset.overflow;
      return;
    }
    return bindComposerFooterMetricsLayout(footerRef.current, isSidePane);
  }, [hasMetrics, hasQuota, isSidePane, metrics, tokenUsage, quota, selectedModelId]);

  if (!visible) return null;

  return (
    <div
      ref={footerRef}
      data-role="composer-footer-bar"
      className={cn(
        "composer-footer-bar text-fg",
        // 用户要求（2026-12-21）并对齐 v0.1.3 / 6072e9be6 基线：侧边底栏去掉多余 pt-0.5（2px），单行保持严格 20px 与主会话齐平。
        isSidePane
          ? "static flex min-h-[20px] w-full min-w-0 flex-wrap items-center justify-between gap-x-[7px] gap-y-0 px-[14px]"
          : "pointer-events-none absolute inset-x-0 top-full h-[20px]",
        className,
      )}
    >
      <ComposerMetricsStrip
        metrics={metrics}
        tokenUsage={tokenUsage}
        activeTurnDurationMs={activeTurnDurationMs}
        isSidePane={isSidePane}
        connected={connected}
        sessionKey={sessionKey}
      />
      {!isSidePane ? (
        <ExternalQuotaBar
          quota={quota}
          selectedModelId={selectedModelId}
          onOpenRefresh={onQuotaRefresh}
          className="absolute top-0 right-[12px] max-w-[calc(100%_-_24px)]"
        />
      ) : null}
    </div>
  );
}
