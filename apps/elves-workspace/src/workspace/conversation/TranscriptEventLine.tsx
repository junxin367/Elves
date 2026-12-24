import { HOVER_POPUP_DELAY_MS, Icon, cn, isScrollHoverSuppressed, subscribeScrollHoverSuppression } from "@elves/ui";
import { useEffect, useId, useMemo, useRef, useState } from "react";
import {
  type TranscriptEventLinePresentation,
  type TranscriptEventPayload,
  buildTranscriptEventPresentation,
  isPinnedEventTooltip,
  resolveTranscriptEventReuseKey,
  setPinnedEventTooltip,
  transcriptModelName,
} from "../workspaceViewProjectors";

// 保持与 assets/harness/format.js 单一真源链接（具体时间/Token/耗时格式化在 workspaceViewProjectors 中复用 format.js）。
export { formatDateTime, formatDurationMs, formatTokenCount } from "../../../../../assets/harness/format.js";
export { type TranscriptEventLinePresentation, type TranscriptEventPayload, buildTranscriptEventPresentation, transcriptModelName };

export interface TranscriptEventLineProps {
  readonly event?: TranscriptEventPayload;
  readonly id?: string;
  readonly variantClass?: string;
  readonly iconKind?: TranscriptEventLinePresentation["iconKind"];
  readonly label?: string;
  readonly description?: string;
  readonly working?: boolean;
  readonly role?: "note" | "status";
  readonly enableTooltip?: boolean;
  readonly onTooltipClose?: () => void;
  readonly className?: string;
}

function renderEventSymbol(kind: TranscriptEventLinePresentation["iconKind"]) {
  // 对齐 6072e9be6 conversation.css:534：会话时间线事件图标固定 14px。
  if (kind === "goalComplete") return <Icon name="check" size={14} className="transcript-event-icon shrink-0 text-success-text" />;
  if (kind === "closeCircle") return <Icon name="close" size={14} className="transcript-event-icon shrink-0 text-muted" />;
  // 用户确认上下文压缩图标采用上下收敛箭头 + 中央摘要线（6072e9be6 ui/icons.js compaction）：压缩进行中（.context-compaction[role=status]）
  // 由 motion-conversation.css 让上下箭头向中央轻盈收拢呼吸，结束后回归静态 muted；不再用 sparkles 代替。
  if (kind === "compaction") return <Icon name="compaction" size={14} className="transcript-event-icon shrink-0 text-muted" />;
  if (kind === "play") return <Icon name="play" size={14} className="transcript-event-icon shrink-0 text-muted" />;
  if (kind === "terminal") return <Icon name="terminal" size={14} className="transcript-event-icon shrink-0 text-muted" />;
  if (kind === "model") return <Icon name="model" size={14} className="transcript-event-icon shrink-0 text-muted" />;
  return <Icon name="info" size={14} className="transcript-event-icon shrink-0 text-muted" />;
}

/**
 * 统一会话时间线事件行（支持目标已完成/已取消、压缩、模型变更与 Claude 系统提示）：
 * - 双侧渐变淡出横线居中排版，支持可钉住详情气泡（data-pinned="true"）；
 * - 复用更新时当 enableTooltip 从 true 切换为 false，先关闭已打开气泡再移除 aria-expanded，避免残留气泡或错误状态。
 */
export function TranscriptEventLine({
  event,
  id,
  variantClass,
  iconKind,
  label,
  description,
  working,
  role,
  enableTooltip,
  onTooltipClose,
  className,
}: TranscriptEventLineProps) {
  const derived = useMemo(() => (event ? buildTranscriptEventPresentation(event) : null), [event]);
  const resolvedVariant = variantClass ?? derived?.variantClass ?? "";
  const resolvedIcon = iconKind ?? derived?.iconKind ?? "info";
  const resolvedLabel = label ?? derived?.label ?? "";
  const resolvedDescription = description ?? derived?.description ?? "";
  const resolvedWorking = working ?? derived?.working ?? false;
  const resolvedRole = role ?? derived?.role ?? "note";
  const resolvedEnableTooltip = enableTooltip ?? derived?.enableTooltip ?? true;
  const pinnableTooltip = Boolean(resolvedEnableTooltip && resolvedDescription);
  // 按 6072e9be6 恢复（LP-0138）：旧位置 assets/harness/features/messages/item-presentation.js:59,82-97；
  // 同一次事件刷新或虚拟列表重挂保持已固定展开态，切换为不同事件时更换按钮身份并重置展开态。
  const reuseKey = resolveTranscriptEventReuseKey(event, id);

  const [tooltipPinned, setTooltipPinned] = useState(() => Boolean(pinnableTooltip && isPinnedEventTooltip(reuseKey)));
  const [tooltipOpen, setTooltipOpen] = useState(() => Boolean(pinnableTooltip && isPinnedEventTooltip(reuseKey)));
  const wasTooltipOpenRef = useRef(false);
  const prevReuseKeyRef = useRef(reuseKey);
  const hoverTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const tooltipId = useId();
  const rootRef = useRef<HTMLDivElement | null>(null);

  const clearHoverTimer = () => {
    if (hoverTimerRef.current !== null) {
      clearTimeout(hoverTimerRef.current);
      hoverTimerRef.current = null;
    }
  };

  useEffect(() => clearHoverTimer, []);

  // 用户滑动期间禁止触发或残留未固定的事件详情气泡，点击固定态（tooltipPinned）不受影响。
  useEffect(() => {
    return subscribeScrollHoverSuppression(suppressed => {
      if (!suppressed) return;
      clearHoverTimer();
      if (!tooltipPinned) setTooltipOpen(false);
    });
  }, [tooltipPinned]);

  useEffect(() => {
    wasTooltipOpenRef.current = tooltipOpen;
  }, [tooltipOpen]);

  useEffect(() => {
    if (prevReuseKeyRef.current === reuseKey) return;
    prevReuseKeyRef.current = reuseKey;
    clearHoverTimer();
    const restoredPinned = Boolean(pinnableTooltip && isPinnedEventTooltip(reuseKey));
    setTooltipPinned(restoredPinned);
    setTooltipOpen(restoredPinned);
  }, [pinnableTooltip, reuseKey]);

  // 复用切换 pinnableTooltip（true -> false）或 description 清空时，必须先关闭已打开气泡并回调关闭钩子，同时自然移除 aria-expanded
  useEffect(() => {
    if (!pinnableTooltip && (tooltipOpen || tooltipPinned || wasTooltipOpenRef.current)) {
      clearHoverTimer();
      setPinnedEventTooltip(reuseKey, false);
      setTooltipOpen(false);
      setTooltipPinned(false);
      onTooltipClose?.();
    }
  }, [onTooltipClose, pinnableTooltip, reuseKey, tooltipOpen, tooltipPinned]);

  useEffect(() => {
    if (!tooltipOpen || !tooltipPinned || typeof document === "undefined") return;
    const handlePointerDown = (ev: MouseEvent) => {
      if (rootRef.current && ev.target instanceof Node && !rootRef.current.contains(ev.target)) {
        setPinnedEventTooltip(reuseKey, false);
        setTooltipOpen(false);
        setTooltipPinned(false);
        onTooltipClose?.();
      }
    };
    const handleKeyDown = (ev: KeyboardEvent) => {
      if (ev.key === "Escape") {
        setPinnedEventTooltip(reuseKey, false);
        setTooltipOpen(false);
        setTooltipPinned(false);
        onTooltipClose?.();
      }
    };
    document.addEventListener("mousedown", handlePointerDown);
    document.addEventListener("keydown", handleKeyDown);
    return () => {
      document.removeEventListener("mousedown", handlePointerDown);
      document.removeEventListener("keydown", handleKeyDown);
    };
  }, [onTooltipClose, reuseKey, tooltipOpen, tooltipPinned]);

  const isGoalCompleted = resolvedVariant.includes("goal-event--completed");

  return (
    <div
      ref={rootRef}
      data-role="transcript-event"
      data-event-id={id || event?.id || undefined}
      role={resolvedRole}
      aria-label={resolvedDescription ? `${resolvedLabel}。${resolvedDescription}` : resolvedLabel}
      className={cn(
        // 对齐旧基线 style.css:2024：事件行字号 0.78571rem（11px @ 14px，随 --font-size 缩放）、行高 1.5、间距 7px、上下外边距 20px。
        "transcript-event muted relative my-5 flex w-full items-center justify-center gap-[7px] text-[0.78571rem] leading-[1.5] text-muted select-none",
        resolvedVariant,
        isGoalCompleted && "text-success-text",
        className,
      )}
    >
      <span aria-hidden="true" className={cn("h-px flex-1 bg-gradient-to-r from-transparent", isGoalCompleted ? "to-success-text/40" : "to-line")} />
      <span className="relative inline-flex max-w-[80%] items-center gap-[7px]">
        {renderEventSymbol(resolvedIcon)}
        {/* 6072e9be6 item-presentation.js:63：进行中事件标签使用 working-label 文字流光（motion-conversation.css），不再用整行 opacity 脉冲替代。 */}
        <span className={cn("transcript-event-label truncate", resolvedWorking && "working-label")}>{resolvedLabel}</span>
        {resolvedDescription ? (
          <button
            key={reuseKey || undefined}
            type="button"
            data-event-tooltip-enabled={pinnableTooltip ? "true" : "false"}
            aria-label={resolvedDescription}
            aria-expanded={pinnableTooltip ? tooltipOpen : undefined}
            aria-controls={pinnableTooltip && tooltipOpen ? tooltipId : undefined}
            // 用户要求 hover 气泡复用网页主题并至少延迟 300ms（DESIGN.md 第 57 条）；支持自定义详情气泡时不挂原生 title，避免双弹窗重叠。
            title={pinnableTooltip ? undefined : resolvedDescription}
            onMouseEnter={() => {
              if (!pinnableTooltip || tooltipPinned || isScrollHoverSuppressed()) return;
              clearHoverTimer();
              hoverTimerRef.current = setTimeout(() => {
                hoverTimerRef.current = null;
                if (isScrollHoverSuppressed()) return;
                setTooltipOpen(true);
              }, HOVER_POPUP_DELAY_MS);
            }}
            onMouseLeave={() => {
              clearHoverTimer();
              if (pinnableTooltip && !tooltipPinned) setTooltipOpen(false);
            }}
            onClick={ev => {
              ev.stopPropagation();
              if (!pinnableTooltip) return;
              clearHoverTimer();
              setTooltipPinned(prev => {
                const next = !prev;
                setPinnedEventTooltip(reuseKey, next);
                setTooltipOpen(next);
                if (!next) onTooltipClose?.();
                return next;
              });
            }}
            // 按 v0.1.3 基线还原（style.css:2036-2038）：28px 圆形信息图标按钮，hover 仅提亮文字色、不渲染圆角灰方块底。
            className="transcript-event-info elves-focus-ring inline-grid h-[var(--control-inline-size,28px)] w-[var(--control-inline-size,28px)] shrink-0 cursor-pointer place-items-center rounded-full border-0 bg-transparent p-0 text-muted hover:text-fg"
          >
            {/* 对齐 6072e9be6 conversation.css:544：事件行右侧详情信息图标固定 16px。 */}
            <Icon name="info" size={16} />
          </button>
        ) : null}

        {pinnableTooltip && tooltipOpen ? (
          <div
            id={tooltipId}
            role="tooltip"
            data-role="transcript-event-tooltip"
            data-pinned={tooltipPinned ? "true" : "false"}
            // 用户要求（2026-12-18 15:55，按 v0.1.3 基线 style.css:1313,1349,1351 还原）：
            // 上下文压缩与事件详情气泡统一采用 --control-font-size-sm（12px @ 14px，不再误用 11px）、行高 1.65、10px 12px 内边距、
            // 12px 圆角、--tooltip-bg / --tooltip-text 反色配色、18% 前景混色边框与 tabular-nums 等宽数字。
            className={cn(
              "composer-tooltip transcript-event-tooltip absolute bottom-full left-1/2 z-30 mb-1.5 w-max max-w-[min(420px,calc(100vw-16px))] -translate-x-1/2",
              "rounded-[12px] border border-[color-mix(in_srgb,var(--tooltip-text)_18%,var(--tooltip-bg))] bg-[var(--tooltip-bg)] px-3 py-2.5 text-left",
              "text-[length:var(--control-font-size-sm,12px)] leading-[1.65] font-normal whitespace-pre-line text-[color:var(--tooltip-text)] tabular-nums shadow-[0_4px_16px_#0002]",
              tooltipPinned
                ? "pointer-events-auto max-h-[min(60dvh,360px)] overflow-auto overscroll-contain select-text [scrollbar-width:thin]"
                : "pointer-events-none select-none",
            )}
          >
            {resolvedDescription}
          </div>
        ) : null}
      </span>
      <span aria-hidden="true" className={cn("h-px flex-1 bg-gradient-to-l from-transparent", isGoalCompleted ? "to-success-text/40" : "to-line")} />
    </div>
  );
}
