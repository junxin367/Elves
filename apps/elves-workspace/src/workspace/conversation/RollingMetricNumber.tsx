// 按 6072e9be6 恢复（LP-0496 / LP-0462）：旧位置 assets/harness/features/composer/metrics.js:226-339 与 claude-usage.js:547-550
// 复用逐位滚动数字组件：供输入区底栏统计、底栏额度百分比与额度预测弹层共用；支持纯数字、$ 金额前缀、k/M/B/T 单位及 " Token" 后缀。

import { Icon, cn } from "@elves/ui";
import { type RefObject, useLayoutEffect, useRef } from "react";
import { formatExactTokenCount, formatTokenCount, isValidNonNegativeNumber } from "../../../../../assets/harness/format.js";
import { composerMetricsCompact } from "../../protocol/composer/metrics";
import { formatQuotaUsd } from "../useWorkspaceRootAux";
import type { ComposerMetricsSnapshot } from "./composerFooterHelpers";

export interface RollingMetricRecord {
  readonly node: HTMLElement;
  readonly label: HTMLElement;
  value: number;
  text: string;
  dispose: (() => void) | null;
}

export interface RollingMetricState {
  metricNumbers?: Map<string, RollingMetricRecord>;
}

export interface RollingMetricDomEnv {
  readonly document?: Pick<Document, "createElement">;
  readonly matchMedia?: (query: string) => { readonly matches: boolean };
}

const ROLLING_NUMBER_PATTERN = /^(\$?)(\d+)(?:\.(\d+))?([kMBT]?)( Token)?$/u;

// 用户要求底栏数值增大向上滚、减小向下滚；只动画数字，不改变已有 20px 底行、字号和左右位置。（LP-0496 按 6072e9be6 恢复）
// 在外层容器上通过 Tailwind 子代选择器复现原 conversation.css:141-151 规则，内层节点保持纯净原始类名（composer-metric-track 等）。
const ROLLING_NUMBER_HOST_CLASS =
  "composer-metric-number relative inline-flex leading-[1em] tabular-nums " +
  "[&.composer-metric-animating>.composer-metric-value]:text-transparent " +
  "motion-reduce:[&.composer-metric-animating>.composer-metric-value]:text-inherit " +
  "[&_.composer-metric-rolling]:absolute [&_.composer-metric-rolling]:inset-0 [&_.composer-metric-rolling]:inline-flex [&_.composer-metric-rolling]:items-center [&_.composer-metric-rolling]:pointer-events-none " +
  "motion-reduce:[&_.composer-metric-rolling]:hidden " +
  "[&_.composer-metric-character]:inline-block [&_.composer-metric-character]:h-[1em] [&_.composer-metric-character]:leading-[1em] [&_.composer-metric-character]:whitespace-pre " +
  "[&_.composer-metric-character]:before:content-[attr(data-character)] [&_.composer-metric-character[data-character='']]:before:content-none " +
  "[&_.composer-metric-digit]:w-[1ch] [&_.composer-metric-digit]:overflow-hidden " +
  "[&_.composer-metric-track]:block [&_.composer-metric-track]:leading-[1em] [&_.composer-metric-track]:will-change-transform " +
  "[&_.composer-metric-track]:before:content-[attr(data-digits)] [&_.composer-metric-track]:before:block [&_.composer-metric-track]:before:whitespace-pre [&_.composer-metric-track]:before:leading-[1em]";

function createSpan(doc: Pick<Document, "createElement">, className: string, text?: string): HTMLElement {
  const el = doc.createElement("span");
  if (className) el.className = className;
  if (text !== undefined) el.textContent = text;
  return el;
}

function animateRollingRecord(
  record: RollingMetricRecord,
  previous: number,
  previousText: string,
  value: number,
  text: string,
  doc: Pick<Document, "createElement">,
  matchMediaFn: ((query: string) => { readonly matches: boolean }) | undefined,
): void {
  record.dispose?.();
  record.value = value;
  record.text = text;
  record.label.textContent = text;
  if (typeof record.node.animate !== "function" || typeof matchMediaFn !== "function" || matchMediaFn("(prefers-reduced-motion: reduce)").matches) {
    return;
  }
  const direction = value > previous ? 1 : -1;
  const animations: Animation[] = [];
  let overlay: HTMLElement | null = null;
  const before = ROLLING_NUMBER_PATTERN.exec(previousText);
  const after = ROLLING_NUMBER_PATTERN.exec(text);
  if (before && after && before[1] === after[1] && before[4] === after[4] && (before[5] || "") === (after[5] || "")) {
    const decimals = Math.max(before[3]?.length || 0, after[3]?.length || 0);
    const start = Math.round(Number(`${before[2]}.${before[3] || "0"}`) * 10 ** decimals);
    const end = Math.round(Number(`${after[2]}.${after[3] || "0"}`) * 10 ** decimals);
    const jobs: Array<{
      readonly cell: HTMLElement;
      readonly track: HTMLElement;
      readonly steps: number;
      readonly position: number;
      readonly appearing: boolean;
    }> = [];
    overlay = createSpan(doc, "composer-metric-rolling");
    overlay.setAttribute("aria-hidden", "true");
    const character = (char: string, old: string, place: number) => {
      const digit = /\d/u.test(char);
      const cell = createSpan(doc, `composer-metric-character${digit ? " composer-metric-digit" : ""}`);
      cell.dataset.character = char;
      if (digit) {
        const from = /\d/u.test(old) ? Number(old) : 0;
        const to = Number(char);
        const distance = direction > 0 ? (to - from + 10) % 10 : (from - to + 10) % 10;
        const changes = Math.abs(Math.floor(end / place) - Math.floor(start / place));
        // 用户要求逐位向上递增、向下递减；小变化逐个经过，大跳变最多滚一圈加目标差值，避免手机长时间空转。（LP-0496 按 6072e9be6 恢复）
        const steps = changes <= 19 && changes % 10 === distance ? changes : 10 + distance;
        if (changes || !/\d/u.test(old)) {
          const sequence = Array.from({ length: steps + 1 }, (_, index) => String((from + ((direction * index) % 10) + 10) % 10));
          if (direction < 0) sequence.reverse();
          const track = createSpan(doc, "composer-metric-track");
          track.dataset.digits = sequence.join("\n");
          cell.dataset.character = "";
          cell.append(track);
          jobs.push({ cell, track, steps, position: Math.round(Math.log10(place)), appearing: !/\d/u.test(old) });
        }
      }
      overlay?.append(cell);
    };
    const intBefore = before[2] ?? "";
    const intAfter = after[2] ?? "";
    const fracBefore = before[3] ?? "";
    const fracAfter = after[3] ?? "";
    for (const prefix of after[1] ?? "") character(prefix, prefix, 1);
    for (let index = 0; index < intAfter.length; ++index) {
      const position = intAfter.length - index - 1;
      character(intAfter[index] ?? "", intBefore.at(-position - 1) || "", 10 ** (position + decimals));
    }
    if (fracAfter) {
      character(".", ".", 1);
      for (let index = 0; index < fracAfter.length; ++index) {
        character(fracAfter[index] ?? "", fracBefore[index] || "0", 10 ** (decimals - index - 1));
      }
    }
    for (const unit of after[4] ?? "") character(unit, unit, 1);
    for (const tail of after[5] ?? "") character(tail, tail, 1);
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
        if (job.appearing) {
          animations.push(job.cell.animate([{ opacity: 0 }, { opacity: 1 }], { duration: duration - delay, delay, fill: "both" }));
        }
      }
    } else {
      overlay = null;
    }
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
}

/**
 * 原位更新或创建逐位滚动数字节点（与旧版 `composerMetricNumber` 同语义）。
 * 用户要求无数据时隐藏；首次取得数值直接展示，不从虚构的零开始计数。（LP-0496 按 6072e9be6 恢复）
 */
export function syncRollingMetricNumber(
  state: RollingMetricState,
  key: string,
  value: number,
  format: (amount: number) => string = String,
  env?: RollingMetricDomEnv,
): HTMLElement {
  const doc = env?.document ?? globalThis.document;
  const matchMediaFn = env?.matchMedia ?? (typeof globalThis.matchMedia === "function" ? globalThis.matchMedia.bind(globalThis) : undefined);
  state.metricNumbers ||= new Map();
  let record = state.metricNumbers.get(key);
  const text = format(value);
  if (!record) {
    const node = createSpan(doc, "composer-metric-number");
    const label = createSpan(doc, "composer-metric-value", text);
    node.append(label);
    record = { node, label, value, text, dispose: null };
    state.metricNumbers.set(key, record);
    // 用户要求无数据时隐藏；首次取得数值直接展示，不从虚构的零开始计数。（LP-0496 按 6072e9be6 恢复）
    return node;
  }
  if (record.text === text) {
    record.value = value;
    return record.node;
  }
  animateRollingRecord(record, record.value, record.text, value, text, doc, matchMediaFn);
  return record.node;
}

/** 释放指定容器下所有（或除 keepKeys 外）未完成的滚动数字轨道与状态。 */
export function disposeRollingMetricNumbers(state: RollingMetricState | null | undefined, keepKeys?: ReadonlySet<string>): void {
  if (!state?.metricNumbers) return;
  for (const [key, record] of state.metricNumbers) {
    if (keepKeys?.has(key)) continue;
    record.dispose?.();
    state.metricNumbers.delete(key);
  }
}

export interface RollingMetricNumberProps {
  readonly value: number;
  readonly format?: (amount: number) => string;
  /** 隔离键（实例/账号/模型分组/会话变化时变更，防止跨来源误滚动）。 */
  readonly resetKey?: string;
  readonly className?: string;
}

/**
 * React 19 逐位数字滚动展示组件（LP-0496 / LP-0462）：
 * - 用户要求编辑底部额度与弹层额度预测变化时复用编辑器底部数字滚动效果。（LP-0462 按 6072e9be6 恢复）
 * - 首次挂载直接输出真实数值不从 0 滚动；同 resetKey 下数值变化原地驱动滚动轨道，不卸载重建；resetKey 变更或卸载立即取消旧动画。
 */
export function RollingMetricNumber({ value, format = String, resetKey = "", className }: RollingMetricNumberProps) {
  const formattedText = format(value);
  const nodeRef = useRef<HTMLSpanElement | null>(null);
  const labelRef = useRef<HTMLSpanElement | null>(null);
  const recordRef = useRef<{ readonly resetKey: string; readonly record: RollingMetricRecord } | null>(null);

  useLayoutEffect(() => {
    const node = nodeRef.current;
    const label = labelRef.current;
    if (!node || !label) return;
    const existing = recordRef.current;
    if (!existing || existing.resetKey !== resetKey) {
      existing?.record.dispose?.();
      label.textContent = formattedText;
      recordRef.current = {
        resetKey,
        record: { node, label, value, text: formattedText, dispose: null },
      };
      return;
    }
    const { record } = existing;
    if (record.text === formattedText) {
      record.value = value;
      return;
    }
    const matchMediaFn = typeof globalThis.matchMedia === "function" ? globalThis.matchMedia.bind(globalThis) : undefined;
    animateRollingRecord(record, record.value, record.text, value, formattedText, document, matchMediaFn);
  }, [formattedText, resetKey, value]);

  useLayoutEffect(() => {
    return () => {
      recordRef.current?.record.dispose?.();
      recordRef.current = null;
    };
  }, []);

  return (
    <span ref={nodeRef} className={cn(ROLLING_NUMBER_HOST_CLASS, className)}>
      <span ref={labelRef} className="composer-metric-value">
        {formattedText}
      </span>
    </span>
  );
}

/**
 * 按 6072e9be6 恢复（LP-0463）：旧位置 assets/harness/features/composer/claude-usage.js:1293-1296。
 * 点击底部额度触发器时，若当前焦点正位于输入编辑框，主按键 pointerdown 阻止默认抢焦，避免打断输入光标。
 */
export function shouldPreventQuotaTriggerPointerDown(
  event: { readonly isPrimary?: boolean; readonly button?: number },
  activeElement: { readonly id?: string; readonly closest?: (selector: string) => unknown } | null | undefined,
): boolean {
  if (!event.isPrimary || event.button !== 0 || !activeElement) return false;
  if (activeElement.id === "prompt") return true;
  if (typeof activeElement.closest === "function") {
    return Boolean(activeElement.closest('#prompt, [data-role="prosemirror-host"], [data-role="prompt-textarea"]'));
  }
  return false;
}

/**
 * 按 v0.1.3 基线还原（UIP-0184/UIP-0186）：已消耗（#4998e3）与预估总额度（#ae86e8）共用指标项（12px 图标 + 费用 / Token）。
 * 用户要求编辑底部额度与弹层额度预测变化时复用编辑器底部数字滚动效果。（LP-0462 按 6072e9be6 恢复）
 */
export function QuotaMetricBadge({
  kind,
  cost,
  tokens,
  title,
  resetKey = "",
}: {
  readonly kind: "consumed" | "forecast";
  readonly cost: number | null | undefined;
  readonly tokens: number | null | undefined;
  readonly title?: string;
  readonly resetKey?: string;
}) {
  const hasCost = isValidNonNegativeNumber(cost);
  const hasTokens = isValidNonNegativeNumber(tokens);
  const costText = hasCost ? formatQuotaUsd(cost) : null;
  const tokenText = hasTokens ? formatTokenCount(tokens) : null;
  if (!costText && !tokenText) return null;
  const ariaParts = [costText, tokenText].filter((part): part is string => part !== null);
  const exactSuffix = hasTokens ? ` Token（精确 ${formatExactTokenCount(tokens)} Token）` : "";
  const isForecast = kind === "forecast";
  return (
    <span
      className={cn("claude-usage-metric inline-flex items-center gap-1", isForecast ? "claude-usage-forecast" : "claude-usage-consumed")}
      title={title || undefined}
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
      {hasCost && hasTokens ? (
        <>
          <RollingMetricNumber value={cost} format={formatQuotaUsd} resetKey={`${resetKey}:cost`} />
          <span className="claude-usage-slash text-muted">/</span>
          <RollingMetricNumber value={tokens} format={formatTokenCount} resetKey={`${resetKey}:tokens`} />
        </>
      ) : hasCost ? (
        <RollingMetricNumber value={cost} format={formatQuotaUsd} resetKey={`${resetKey}:cost`} />
      ) : (
        <RollingMetricNumber value={tokens!} format={value => `${formatTokenCount(value)} Token`} resetKey={`${resetKey}:tokens`} />
      )}
    </span>
  );
}

/**
 * 输入区底栏 Token 统计滚动数字分组渲染（LP-0496，对齐 metrics.js:792-820）：
 * 用户要求逐位向上递增、向下递减；小变化逐个经过，大跳变最多滚一圈加目标差值，避免手机长时间空转。（LP-0496 按 6072e9be6 恢复）
 */
export function ComposerMetricsBarGroups({
  snapshot,
  cacheCountdown,
  isSidePane,
  firstGroupRef,
}: {
  readonly snapshot: ComposerMetricsSnapshot;
  readonly cacheCountdown: { readonly label: string; readonly amount: number; readonly unit: string } | null;
  readonly isSidePane: boolean;
  readonly firstGroupRef: RefObject<HTMLSpanElement | null>;
}) {
  const metricsResetKey = `${snapshot.source ?? ""}:${isSidePane ? "side" : "main"}`;
  const hasSpeed = isValidNonNegativeNumber(snapshot.tokensPerSecond) && snapshot.tokensPerSecond > 0;
  const hasSteps = isValidNonNegativeNumber(snapshot.steps) && snapshot.steps > 0;
  const hasTurnTokens = isValidNonNegativeNumber(snapshot.turnTokens);
  const hasRound = hasSteps || hasTurnTokens;
  const hasTotalTokens = isValidNonNegativeNumber(snapshot.totalTokens);
  const hasCacheCountdown = Boolean(cacheCountdown?.label && isValidNonNegativeNumber(cacheCountdown.amount));
  const firstGroupSlot = hasSpeed ? "speed" : hasRound ? "round" : hasTotalTokens ? "total" : hasCacheCountdown ? "cache" : "";

  return (
    <>
      {hasSpeed ? (
        <span
          key="speed"
          ref={firstGroupSlot === "speed" ? firstGroupRef : undefined}
          className="composer-metric-group inline-flex shrink-0 items-center whitespace-pre"
        >
          <RollingMetricNumber value={snapshot.tokensPerSecond!} format={amount => String(Math.round(amount))} resetKey={`${metricsResetKey}:speed`} />
          <span>tk/s</span>
        </span>
      ) : null}
      {hasRound ? (
        <span
          key="round"
          ref={firstGroupSlot === "round" ? firstGroupRef : undefined}
          className="composer-metric-group inline-flex shrink-0 items-center whitespace-pre"
        >
          <span>{"本轮 "}</span>
          {hasSteps ? (
            <>
              <RollingMetricNumber value={snapshot.steps!} format={String} resetKey={`${metricsResetKey}:steps`} />
              <span>步</span>
            </>
          ) : null}
          {hasTurnTokens ? (
            <>
              {hasSteps ? <span> </span> : null}
              <RollingMetricNumber value={snapshot.turnTokens!} format={composerMetricsCompact} resetKey={`${metricsResetKey}:turnTokens`} />
            </>
          ) : null}
        </span>
      ) : null}
      {hasTotalTokens ? (
        <span
          key="total"
          ref={firstGroupSlot === "total" ? firstGroupRef : undefined}
          className="composer-metric-group inline-flex shrink-0 items-center whitespace-pre"
        >
          <span>{"总 "}</span>
          <RollingMetricNumber value={snapshot.totalTokens!} format={composerMetricsCompact} resetKey={`${metricsResetKey}:totalTokens`} />
        </span>
      ) : null}
      {hasCacheCountdown && cacheCountdown ? (
        <span
          key="cache"
          ref={firstGroupSlot === "cache" ? firstGroupRef : undefined}
          className="composer-metric-group inline-flex shrink-0 items-center whitespace-pre"
        >
          <span>{"缓存 "}</span>
          <RollingMetricNumber value={cacheCountdown.amount} format={String} resetKey={`${metricsResetKey}:cache:${cacheCountdown.unit}`} />
          <span>{cacheCountdown.unit}</span>
        </span>
      ) : null}
    </>
  );
}
