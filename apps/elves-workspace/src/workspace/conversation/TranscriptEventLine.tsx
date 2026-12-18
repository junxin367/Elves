import { HOVER_POPUP_DELAY_MS, Icon, cn } from "@elves/ui";
import { useEffect, useId, useMemo, useRef, useState } from "react";
import { formatDateTime, formatDurationMs, formatTokenCount } from "../../../../../assets/harness/format.js";
import { formatReasoningEffortLabel } from "./conversationModel";

export interface TranscriptEventPayload {
  readonly id?: string;
  readonly type:
    | "goalCompleted"
    | "contextCompaction"
    | "modelChanged"
    | "modelRerouted"
    | "claudeLocalCommand"
    | "claudeNotice"
    | "taskNotification"
    | "custom";
  readonly outcome?: string;
  readonly objective?: string;
  readonly completedAtMs?: number | null;
  readonly startedAtMs?: number | null;
  readonly recordedAtMs?: number | null;
  readonly durationMs?: number | null;
  readonly durationSource?: string;
  readonly compactionDurationSource?: string;
  readonly tokensUsed?: number | null;
  readonly iterations?: number | null;
  readonly reason?: string;
  readonly status?: string | { readonly type?: string };
  readonly completed?: boolean;
  readonly phase?: string;
  readonly source?: string;
  readonly backend?: string;
  readonly compactionModel?: string;
  readonly model?: string;
  readonly compactionModelSource?: string;
  readonly summaryInputTokens?: number | null;
  readonly summaryOutputTokens?: number | null;
  readonly preTokens?: number | null;
  readonly postTokens?: number | null;
  readonly fromModel?: string;
  readonly toModel?: string;
  readonly fromEffort?: string;
  readonly toEffort?: string;
  readonly remoteInlineEvent?: boolean;
  readonly command?: string;
  readonly via?: string;
  readonly text?: string;
  readonly label?: string;
  readonly description?: string;
  readonly noticeKind?: string;
}

export interface TranscriptEventLinePresentation {
  readonly variantClass: string;
  readonly iconKind: "goalComplete" | "closeCircle" | "compaction" | "play" | "terminal" | "info" | "model";
  readonly label: string;
  readonly description: string;
  readonly working: boolean;
  readonly role: "note" | "status";
  readonly enableTooltip: boolean;
}

function isValidCount(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function isValidTimestampMs(value: unknown): value is number {
  return isValidCount(value) && value > 0 && value <= 8640000000000000;
}

function sanitizeEventModelName(value: unknown): string {
  if (typeof value !== "string") return "";
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 200 || trimmed === "<synthetic>" || trimmed === "unknown") return "";
  if (/[\u0000-\u001f\u007f-\u009f]/u.test(trimmed)) return "";
  return trimmed;
}

/**
 * 构建会话时间线事件行展示模型（对齐 item-presentation.js:17-276）：
 * - 用户要求（item-presentation.js:17,30,38）：终端本地命令与原生系统提示不显示成用户消息也不静默丢弃，
 *   终端执行写“终端执行了”、SDK 发起（via==="sdk"）写“执行了”，原文放在信息提示中；回顾消息沿用 Claude CLI 原生 “※ recap:” 前缀；
 * - 用户要求（item-presentation.js:158,217,231）：切回会话仍显示压缩状态；压缩详情气泡的记录时间、Token 与耗时统一复用 format.js
 *   （YYYY-MM-DD HH:mm:ss、k/M/B 不附带 Token 后缀、d/h/m/s/ms）；AGY 自动压缩缺省时长直接展示计算耗时不附“估算”后缀；
 * - 用户要求（item-presentation.js:251 & UI-004）：沿用 Codex 紧凑变更行，只改思考深度也显示且复用中文与 Max/Ultra 映射；
 * - 用户要求（item-presentation.js:306）：Claude 内置工具按原生动作与关键参数展示，不显示“动态工具”或英文工具名。
 */
export function buildTranscriptEventPresentation(item: TranscriptEventPayload): TranscriptEventLinePresentation {
  if (item.type === "goalCompleted") {
    const cancelled = item.outcome === "cancelled" || item.outcome === "canceled";
    const label = cancelled ? "目标已取消" : "目标已完成";
    const details = [cancelled ? "该目标已按指令取消。" : "目标已达成。"];
    const objective = typeof item.objective === "string" ? item.objective.trim() : "";
    if (objective) details.push(`目标：${objective}`);
    if (isValidTimestampMs(item.completedAtMs)) {
      details.push(`完成时间：${formatDateTime(item.completedAtMs)}`);
    }
    const durationMs = isValidCount(item.durationMs) && (item.durationMs > 0 || item.durationSource === "native") ? item.durationMs : null;
    if (durationMs != null) {
      details.push(`累计耗时：${formatDurationMs(durationMs)}`);
    }
    if (isValidCount(item.tokensUsed) && item.tokensUsed > 0) {
      details.push(`已用 Token：${formatTokenCount(item.tokensUsed)}`);
    }
    if (isValidCount(item.iterations) && item.iterations > 0) {
      details.push(`执行轮次：${item.iterations}`);
    }
    const reason = typeof item.reason === "string" ? item.reason.trim() : "";
    if (reason) details.push(`说明：${reason}`);
    return {
      variantClass: `goal-event ${cancelled ? "goal-event--cancelled" : "goal-event--completed"}`,
      iconKind: cancelled ? "closeCircle" : "goalComplete",
      label,
      description: details.join("\n"),
      working: false,
      role: "note",
      enableTooltip: true,
    };
  }

  if (item.type === "contextCompaction") {
    const status = typeof item.status === "string" ? item.status : (item.status?.type ?? "");
    const ended =
      item.completed === true || Number.isFinite(item.completedAtMs) || ["completed", "failed", "interrupted", "cancelled", "canceled"].includes(status);
    const compacting =
      !ended && status !== "unknown" && (item.completed === false || Number.isFinite(item.startedAtMs) || ["inProgress", "running"].includes(status));
    const failed = status === "failed";
    const interrupted = ["interrupted", "cancelled", "canceled"].includes(status);
    const label = failed
      ? "上下文压缩失败"
      : interrupted
        ? "上下文压缩已中断"
        : item.outcome === "noop"
          ? "当前历史无需压缩"
          : status === "unknown"
            ? "压缩结果待确认"
            : compacting && item.phase === "stopping"
              ? "正在停止压缩"
              : compacting
                ? "正在压缩上下文 · 可能需要几分钟"
                : ended && item.source === "automatic"
                  ? "上下文已自动压缩"
                  : ended
                    ? "上下文已压缩"
                    : "上下文压缩状态已更新";
    const lead = failed
      ? "上下文压缩未完成，请查看原生会话中的错误。"
      : interrupted
        ? "上下文压缩已中断，未确认成功完成。"
        : item.outcome === "noop"
          ? "原生会话确认当前历史无需压缩。"
          : status === "unknown"
            ? "尚未确认压缩结果，请重新读取原生状态；不会自动重发压缩请求。"
            : compacting && item.phase === "stopping"
              ? "已请求停止压缩，等待原生执行结束。"
              : compacting
                ? "正在缩短较早的会话上下文。可继续编辑并发送普通消息，消息会加入原生队列，在压缩完成后执行。"
                : ended
                  ? "已缩短较早的会话上下文，以便继续处理后续消息。"
                  : "尚未收到明确的压缩完成状态，请以原生会话为准。";
    const model = sanitizeEventModelName(item.compactionModel) || sanitizeEventModelName(item.model);
    const modelSource = item.compactionModelSource || (item.backend === "antigravity" && item.source === "manual" ? "inferred" : "");
    const suffix = modelSource === "specified" ? "（指定）" : modelSource === "inferred" ? "（推定）" : "";
    const details = [lead, `压缩模型：${item.outcome === "noop" ? "未执行压缩" : model ? `${model}${suffix}` : "未记录"}`];
    const at = [item.recordedAtMs, item.completedAtMs, item.startedAtMs].find(isValidTimestampMs);
    if (at) details.push(`记录时间：${formatDateTime(at)}`);
    if (item.backend === "antigravity") {
      if (isValidCount(item.summaryInputTokens)) details.push(`摘要输入：${formatTokenCount(item.summaryInputTokens)}`);
      if (isValidCount(item.summaryOutputTokens)) details.push(`摘要输出：${formatTokenCount(item.summaryOutputTokens)}`);
    } else {
      if (isValidCount(item.preTokens)) details.push(`压缩前：${formatTokenCount(item.preTokens)}`);
      if (isValidCount(item.postTokens) && ended && !failed && !interrupted && status !== "unknown" && item.outcome !== "noop") {
        details.push(`压缩后：${formatTokenCount(item.postTokens)}`);
        if (isValidCount(item.preTokens) && item.preTokens > 0 && item.postTokens <= item.preTokens) {
          const pct = (((item.preTokens - item.postTokens) / item.preTokens) * 100).toLocaleString("zh-CN", { maximumFractionDigits: 1 });
          details.push(`缩减：${pct}%`);
        }
      }
    }
    if (
      isValidCount(item.durationMs) &&
      item.outcome !== "noop" &&
      (item.durationMs > 0 || !["observed", "calculated"].includes(item.compactionDurationSource ?? "")) &&
      (item.backend !== "antigravity" || Boolean(item.compactionDurationSource))
    ) {
      details.push(`压缩耗时：${formatDurationMs(item.durationMs)}${item.compactionDurationSource === "observed" ? "（实测）" : ""}`);
    }
    return {
      variantClass: "context-compaction",
      iconKind: "compaction",
      label,
      description: details.join("\n"),
      working: compacting && !failed,
      role: compacting && !failed ? "status" : "note",
      enableTooltip: true,
    };
  }

  if (item.type === "claudeLocalCommand") {
    const cmd = (item.command || item.text || "").trim();
    const prefix = item.via === "sdk" ? "执行了" : "终端执行了";
    return {
      variantClass: "claude-event",
      iconKind: "terminal",
      label: cmd ? `${prefix} ${cmd}` : `${prefix}本地命令`,
      description: item.description || item.text || cmd,
      working: false,
      role: "note",
      enableTooltip: false,
    };
  }

  if (item.type === "claudeNotice") {
    const rawText = (item.text || item.label || "").trim();
    const isRecap = item.noticeKind === "recap" || /^※\s*recap:/i.test(rawText);
    const label = isRecap ? (rawText.startsWith("※") ? rawText : `※ recap: ${rawText}`) : item.label || rawText || "系统提示";
    return {
      variantClass: "claude-event",
      iconKind: "info",
      label,
      description: item.description || rawText,
      working: false,
      role: "note",
      enableTooltip: false,
    };
  }

  if (item.type === "modelChanged" || item.type === "modelRerouted") {
    const from = (item.fromModel || "").trim() || "默认模型";
    const to = (item.toModel || "").trim() || "默认模型";
    const effortChanged = typeof item.fromEffort === "string" && typeof item.toEffort === "string" && item.fromEffort !== item.toEffort;
    const modelChanged = typeof item.fromModel === "string" && typeof item.toModel === "string" && item.fromModel !== item.toModel;
    const label =
      effortChanged && !modelChanged
        ? `思考深度已从 ${formatReasoningEffortLabel(item.fromEffort)} 更改为 ${formatReasoningEffortLabel(item.toEffort)}`
        : `${item.type === "modelRerouted" ? `模型已从 ${from} 重新路由到 ${to}` : `模型已从 ${from} 更改为 ${to}`}${
            effortChanged ? `，思考深度从 ${formatReasoningEffortLabel(item.fromEffort)} 更改为 ${formatReasoningEffortLabel(item.toEffort)}` : ""
          }`;
    const description =
      item.description ||
      (item.source === "claude"
        ? `已根据 Claude 原生实际请求确认${item.remoteInlineEvent ? "，从此处开始使用此配置" : "，此配置用于下方消息"}。`
        : `模型切换可能触发上下文压缩。${item.reason ? ` 原因：${item.reason}` : ""}`);
    return {
      variantClass: "model-change",
      iconKind: "model",
      label,
      description,
      working: false,
      role: "note",
      enableTooltip: false,
    };
  }

  return {
    variantClass: item.type === "taskNotification" ? "task-notification" : "",
    iconKind: item.type === "taskNotification" ? "play" : "info",
    label: item.label || item.text || "",
    description: item.description || "",
    working: false,
    role: "note",
    enableTooltip: Boolean(item.description),
  };
}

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

  const [tooltipOpen, setTooltipOpen] = useState(false);
  const [tooltipPinned, setTooltipPinned] = useState(false);
  const wasTooltipOpenRef = useRef(false);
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

  useEffect(() => {
    wasTooltipOpenRef.current = tooltipOpen;
  }, [tooltipOpen]);

  // 复用切换 pinnableTooltip（true -> false）或 description 清空时，必须先关闭已打开气泡并回调关闭钩子，同时自然移除 aria-expanded
  useEffect(() => {
    if (!pinnableTooltip && (tooltipOpen || tooltipPinned || wasTooltipOpenRef.current)) {
      clearHoverTimer();
      setTooltipOpen(false);
      setTooltipPinned(false);
      onTooltipClose?.();
    }
  }, [onTooltipClose, pinnableTooltip, tooltipOpen, tooltipPinned]);

  useEffect(() => {
    if (!tooltipOpen || !tooltipPinned || typeof document === "undefined") return;
    const handlePointerDown = (ev: MouseEvent) => {
      if (rootRef.current && ev.target instanceof Node && !rootRef.current.contains(ev.target)) {
        setTooltipOpen(false);
        setTooltipPinned(false);
        onTooltipClose?.();
      }
    };
    const handleKeyDown = (ev: KeyboardEvent) => {
      if (ev.key === "Escape") {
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
  }, [onTooltipClose, tooltipOpen, tooltipPinned]);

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
            type="button"
            data-event-tooltip-enabled={pinnableTooltip ? "true" : "false"}
            aria-label={resolvedDescription}
            aria-expanded={pinnableTooltip ? tooltipOpen : undefined}
            aria-controls={pinnableTooltip && tooltipOpen ? tooltipId : undefined}
            // 用户要求 hover 气泡复用网页主题并至少延迟 300ms（DESIGN.md 第 57 条）；支持自定义详情气泡时不挂原生 title，避免双弹窗重叠。
            title={pinnableTooltip ? undefined : resolvedDescription}
            onMouseEnter={() => {
              if (!pinnableTooltip || tooltipPinned) return;
              clearHoverTimer();
              hoverTimerRef.current = setTimeout(() => {
                hoverTimerRef.current = null;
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
