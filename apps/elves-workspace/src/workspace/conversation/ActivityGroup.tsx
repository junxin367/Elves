import { Icon, type IconName, Spinner, cn } from "@elves/ui";
import { useEffect, useMemo, useRef, useState } from "react";
import { formatDurationMs } from "../../../../../assets/harness/format.js";
import { MarkdownView } from "../../engines/markdown";
import { useThemeStore } from "../../stores/themeStore";
import {
  ACTIVITY_EXIT_MS,
  type ActivityDisplayState,
  type ActivityPresentation,
  type ActivityStepItem,
  type ActivityStepStatus,
  computeActivityDisplayTransition,
  createInitialActivityDisplayState,
  flushPendingActivityTransition,
  resolveActivityCrossfadeMs,
  summarizeActivitySteps,
} from "./conversationModel";

export interface ActivityGroupProps {
  readonly groupId: string;
  readonly steps: readonly ActivityStepItem[];
  readonly running?: boolean;
  readonly durationMs?: number | null;
  readonly defaultOpen?: boolean;
  readonly pausedForApproval?: boolean;
  readonly onToggleOpen?: (open: boolean) => void;
  readonly onOpenFileLink?: (path: string, line?: number | null) => void;
  readonly onCopyCode?: (code: string, language: string) => void;
  readonly onHydrateToolOutput?: (stepId: string) => void | Promise<void>;
  readonly className?: string;
}

interface ExitingTitleGhost {
  readonly text: string;
  readonly widthPx: number | null;
  readonly fading: boolean;
}

function mapPresentationIcon(icon: ActivityPresentation["icon"]): IconName {
  switch (icon) {
    case "thinking":
      return "sparkles";
    case "terminal":
      return "terminal";
    case "file":
      return "file";
    case "globe":
      return "globe";
    case "sparkles":
      return "sparkles";
    case "settings":
      return "settings";
  }
}

// 用户要求（activity-state.js:116）：会话活动耗时从 1 秒开始显示，并通过统一耗时工具 format.js::formatDurationMs
// 显式使用中文格式（如“已处理 3分35秒”“用时 1秒”）；只调整展示秒数下限与中英文单位，保留原始毫秒耗时，绝不另造格式化副本。
function formatActivityDuration(durationMs: number | null | undefined, running: boolean): string {
  if (typeof durationMs !== "number" || !Number.isFinite(durationMs) || durationMs < 0) {
    return "";
  }
  const formatted = formatDurationMs(durationMs, { precision: "seconds", minSeconds: 1, locale: "zh", fallback: "" });
  if (!formatted) return "";
  const prefix = running ? "已处理" : "用时";
  return `${prefix} ${formatted}`;
}

function StepStatusGlyph({ status }: { readonly status: ActivityStepStatus }) {
  if (status === "running" || status === "inProgress") {
    return <Spinner size={14} className="text-muted" />;
  }
  if (status === "completed") {
    return <Icon name="check" size={14} className="text-success-text" aria-label="已完成" />;
  }
  if (status === "failed") {
    return <Icon name="close" size={14} className="text-danger-text" aria-label="失败" />;
  }
  if (status === "interrupted") {
    return <Icon name="alertTriangle" size={14} className="text-warning-text" aria-label="已中断" />;
  }
  return <Icon name="info" size={14} className="text-muted" aria-label="状态未知" />;
}

function nowTimestampMs(): number {
  if (typeof performance !== "undefined" && typeof performance.now === "function") {
    return performance.now();
  }
  return Date.now();
}

function ActivityStepDetailsPanel({
  steps,
  onOpenFileLink,
  onCopyCode,
  onHydrateToolOutput,
}: {
  readonly steps: readonly ActivityStepItem[];
  readonly onOpenFileLink?: (path: string, line?: number | null) => void;
  readonly onCopyCode?: (code: string, language: string) => void;
  readonly onHydrateToolOutput?: (itemId: string) => void | Promise<void>;
}) {
  return (
    <div
      data-role="activity-group-panel"
      className="command-group-panel mt-1 ml-2 flex flex-col gap-1.5 border-l border-line pl-3 text-[length:var(--control-font-size-sm,12px)] select-text"
    >
      {steps.length === 0 ? (
        <div className="py-1 text-muted">暂无详细步骤记录</div>
      ) : (
        steps.map(step => {
          const stepDuration =
            typeof step.durationMs === "number" && Number.isFinite(step.durationMs) && step.durationMs >= 0
              ? formatDurationMs(step.durationMs, { precision: "seconds", minSeconds: 1, fallback: "" })
              : "";
          return (
            <div key={step.id} data-step-id={step.id} data-step-kind={step.kind} className="flex flex-col gap-1 py-0.5">
              <div className="flex items-start gap-2">
                <span className="mt-0.5 inline-flex h-4 w-4 shrink-0 items-center justify-center">
                  <StepStatusGlyph status={step.status} />
                </span>
                <span className="min-w-0 flex-1 break-words text-fg select-text">{step.title}</span>
                {stepDuration ? (
                  <span className="shrink-0 text-[length:var(--menu-description-font-size,11px)] tabular-nums text-muted">{stepDuration}</span>
                ) : null}
              </div>
              {step.command ? (
                <pre className="tool-body m-0 max-h-40 overflow-auto rounded-[6px] border border-line bg-side px-2.5 py-1.5 font-mono text-[length:var(--code-font-size,12px)] leading-[1.45] text-fg select-text">
                  <code>{step.command}</code>
                </pre>
              ) : null}
              {step.detail ? (
                <div className="tool-body pl-6 text-fg-secondary select-text">
                  <MarkdownView
                    text={step.detail}
                    streaming={step.status === "running" || step.status === "inProgress"}
                    onOpenFileLink={onOpenFileLink}
                    onCopyCode={onCopyCode}
                  />
                </div>
              ) : null}
              {step.output ? (
                <pre className="tool-output m-0 ml-6 max-h-48 overflow-auto rounded-[6px] border border-line bg-side px-2.5 py-1.5 font-mono text-[length:var(--code-font-size,12px)] leading-[1.45] text-fg-secondary select-text">
                  <code>{step.output}</code>
                </pre>
              ) : step.outputDeferred && onHydrateToolOutput ? (
                <div className="ml-6 flex items-center gap-2">
                  {step.outputPreview ? (
                    <span className="truncate font-mono text-[length:var(--menu-description-font-size,11px)] text-muted select-text">{step.outputPreview}</span>
                  ) : null}
                  <button
                    type="button"
                    aria-label="加载完整输出"
                    onClick={() => void onHydrateToolOutput(step.id)}
                    className="elves-focus-ring shrink-0 cursor-pointer rounded-[6px] border border-line bg-transparent px-2 py-0.5 text-[length:var(--menu-description-font-size,11px)] text-accent-text select-none hover:bg-hover"
                  >
                    加载完整输出
                  </button>
                </div>
              ) : null}
            </div>
          );
        })
      )}
    </div>
  );
}

function useActivitySmoothedDisplay({
  steps,
  running,
  pausedForApproval,
  reducedMotion,
  titleMeasureRef,
}: {
  readonly steps: readonly ActivityStepItem[];
  readonly running: boolean;
  readonly pausedForApproval: boolean;
  readonly reducedMotion: boolean;
  readonly titleMeasureRef: React.RefObject<HTMLSpanElement | null>;
}) {
  const [pageHidden, setPageHidden] = useState(() => (typeof document !== "undefined" ? document.hidden === true : false));
  const targetPresentation = useMemo(() => summarizeActivitySteps(steps, running), [steps, running]);
  const [displayState, setDisplayState] = useState<ActivityDisplayState>(() => {
    const initial = createInitialActivityDisplayState();
    return computeActivityDisplayTransition({
      current: initial,
      target: targetPresentation,
      nowMs: nowTimestampMs(),
      reducedMotion: true,
    }).nextState;
  });
  const [exitingGhost, setExitingGhost] = useState<ExitingTitleGhost | null>(null);
  const [enteringActive, setEnteringActive] = useState(false);

  const displayStateRef = useRef(displayState);
  const dwellTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const crossfadeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const crossfadeRafRef = useRef<number | null>(null);

  useEffect(() => {
    displayStateRef.current = displayState;
  }, [displayState]);

  useEffect(() => {
    if (typeof document === "undefined") return;
    const handleVisibilityChange = () => setPageHidden(document.hidden === true);
    document.addEventListener("visibilitychange", handleVisibilityChange);
    return () => document.removeEventListener("visibilitychange", handleVisibilityChange);
  }, []);

  useEffect(
    () => () => {
      if (dwellTimerRef.current !== null) clearTimeout(dwellTimerRef.current);
      if (crossfadeTimerRef.current !== null) clearTimeout(crossfadeTimerRef.current);
      if (crossfadeRafRef.current !== null && typeof cancelAnimationFrame === "function") {
        cancelAnimationFrame(crossfadeRafRef.current);
      }
    },
    [],
  );

  useEffect(() => {
    const triggerCrossfade = (prevText: string | undefined, crossfadeMs: number) => {
      if (crossfadeTimerRef.current !== null) {
        clearTimeout(crossfadeTimerRef.current);
        crossfadeTimerRef.current = null;
      }
      if (crossfadeRafRef.current !== null && typeof cancelAnimationFrame === "function") {
        cancelAnimationFrame(crossfadeRafRef.current);
        crossfadeRafRef.current = null;
      }
      if (crossfadeMs <= 0 || !prevText) {
        setExitingGhost(null);
        setEnteringActive(false);
        return;
      }
      const measuredWidth = titleMeasureRef.current ? Math.ceil(titleMeasureRef.current.getBoundingClientRect().width) : null;
      // 首帧以 opacity-100（fading: false）挂载离场幽灵节点，下一动画帧切至 opacity-0，确保真实触发 ACTIVITY_EXIT_MS 交叉淡出
      setExitingGhost({ text: prevText, widthPx: measuredWidth && measuredWidth > 0 ? measuredWidth : null, fading: false });
      setEnteringActive(true);
      if (typeof requestAnimationFrame === "function") {
        crossfadeRafRef.current = requestAnimationFrame(() => {
          crossfadeRafRef.current = null;
          setExitingGhost(prev => (prev ? { ...prev, fading: true } : null));
          setEnteringActive(false);
        });
      } else {
        setExitingGhost(prev => (prev ? { ...prev, fading: true } : null));
        setEnteringActive(false);
      }
      crossfadeTimerRef.current = setTimeout(() => {
        crossfadeTimerRef.current = null;
        setExitingGhost(null);
        setEnteringActive(false);
      }, Math.max(crossfadeMs, ACTIVITY_EXIT_MS) + 20);
    };

    if (dwellTimerRef.current !== null) {
      clearTimeout(dwellTimerRef.current);
      dwellTimerRef.current = null;
    }

    const prevCommittedText = displayStateRef.current.committed?.text;
    const transition = computeActivityDisplayTransition({
      current: displayStateRef.current,
      target: targetPresentation,
      nowMs: nowTimestampMs(),
      reducedMotion,
      pageHidden,
      pausedForApproval,
      gapKey: targetPresentation.itemId,
    });

    displayStateRef.current = transition.nextState;
    setDisplayState(transition.nextState);

    if (transition.action === "commit-crossfade") {
      triggerCrossfade(prevCommittedText, transition.crossfadeMs);
      return;
    }

    if (transition.action === "commit-immediate" || transition.action === "commit-inline") {
      if (crossfadeTimerRef.current !== null) {
        clearTimeout(crossfadeTimerRef.current);
        crossfadeTimerRef.current = null;
      }
      setExitingGhost(null);
      setEnteringActive(false);
      return;
    }

    if (transition.action === "schedule-wait" && transition.waitMs > 0) {
      dwellTimerRef.current = setTimeout(() => {
        dwellTimerRef.current = null;
        const beforeFlushText = displayStateRef.current.committed?.text;
        const flushed = flushPendingActivityTransition(displayStateRef.current, nowTimestampMs(), reducedMotion);
        displayStateRef.current = flushed.nextState;
        setDisplayState(flushed.nextState);
        if (flushed.action === "commit-crossfade") {
          triggerCrossfade(beforeFlushText, flushed.crossfadeMs);
        }
      }, transition.waitMs);
    }
  }, [targetPresentation, reducedMotion, pageHidden, pausedForApproval, titleMeasureRef]);

  return { committed: displayState.committed ?? targetPresentation, exitingGhost, enteringActive };
}

/**
 * 可折叠工具调用 / 思考过程摘要组组件（对齐产品规范方案 A，activity.js:109 & activity-state.js:33,56,116 & items.js:275 & conversation.css:565 & T-D6）：
 * - 摘要行遵守 420ms 最小停留节流（停留期内合并尾帧，不排队重播旧步骤）；
 * - 非思考工具完成后的空窗兜底「正在思考」延迟 320ms 显现，吸收短间隙闪烁；
 * - 跨步骤切换使用 180ms 纯 opacity 交叉淡入淡出（旧文案 140ms 锁宽退场避免长切短瞬间截断）；
 * - 严格遵守 prefers-reduced-motion 降级为 0ms 瞬切；
 * - 用户要求（conversation.css:565）：运行态内容流光每行统一只显示单个流光，长行首尾呼应、短行保留休止间隔避免频闪；
 * - 用户要求（T-D6 & activity.js:109 & items.js:275）：折叠摘要行仅禁选标题文字（select-none）且不设冗余浏览器默认 title（仅保留 aria-label）；
 *   展开明细面板始终实时反映全部 steps，正文、命令摘要与输出保持 select-text 可选中复制；
 * - 用户要求（activity-state.js:33,56）：尾部报错独立成行展示不并入前置折叠活动；待启动轮次仅呈现已接收反馈，不作为执行或入队依据。
 */
export function ActivityGroup({
  groupId,
  steps,
  running = false,
  durationMs = null,
  defaultOpen = false,
  pausedForApproval = false,
  onToggleOpen,
  onOpenFileLink,
  onCopyCode,
  onHydrateToolOutput,
  className,
}: ActivityGroupProps) {
  const reducedMotion = useThemeStore(state => state.reducedMotion);
  const [open, setOpen] = useState(defaultOpen);
  const titleMeasureRef = useRef<HTMLSpanElement | null>(null);
  const { committed, exitingGhost, enteringActive } = useActivitySmoothedDisplay({
    steps,
    running,
    pausedForApproval,
    reducedMotion,
    titleMeasureRef,
  });
  const crossfadeDurationMs = resolveActivityCrossfadeMs(reducedMotion);
  const exitDurationMs = reducedMotion ? 0 : ACTIVITY_EXIT_MS;
  const durationLabel = formatActivityDuration(durationMs, running);
  const summaryAriaLabel = committed.description ? `${committed.text}，${committed.description}` : committed.text;

  const handleToggle = () => {
    setOpen(prev => {
      const next = !prev;
      onToggleOpen?.(next);
      return next;
    });
  };

  return (
    <div
      data-activity-group-id={groupId}
      data-running={committed.active ? "true" : "false"}
      data-thinking={committed.thinking ? "true" : "false"}
      data-reduced-motion={reducedMotion ? "true" : "false"}
      aria-busy={committed.active || undefined}
      className={cn("command-group rounded-[10px] text-fg", className)}
    >
      {/* 折叠摘要行：按产品规范仅禁选操作标题文字，展开明细正文保留选中复制 */}
      <button
        type="button"
        aria-expanded={open}
        aria-label={summaryAriaLabel}
        onClick={handleToggle}
        className={cn(
          "command-group-summary elves-focus-ring group flex w-full min-w-0 items-center gap-1.5 rounded-[8px] border-0 bg-transparent px-1.5 py-1",
          "text-left text-[length:var(--control-font-size-md,13px)] leading-[1.45] text-fg-secondary",
          "cursor-pointer select-none [-webkit-user-select:none] hover:bg-hover/60",
        )}
      >
        <span className="command-group-state inline-flex h-4 w-4 shrink-0 items-center justify-center text-muted" aria-hidden="true">
          {committed.active && !reducedMotion ? (
            <Icon name={mapPresentationIcon(committed.icon)} size={15} className="animate-pulse motion-reduce:animate-none" />
          ) : (
            <Icon name={mapPresentationIcon(committed.icon)} size={15} />
          )}
        </span>

        <span className="command-group-title-stage relative flex min-w-0 flex-1 items-center overflow-hidden">
          {exitingGhost ? (
            <span
              aria-hidden="true"
              data-exiting-fading={exitingGhost.fading ? "true" : "false"}
              style={{
                width: exitingGhost.widthPx ? `${exitingGhost.widthPx}px` : undefined,
                transitionDuration: `${exitDurationMs}ms`,
              }}
              className={cn(
                "command-group-title is-exiting pointer-events-none absolute top-0 left-0 truncate transition-opacity ease-in motion-reduce:transition-none",
                exitingGhost.fading ? "opacity-0" : "opacity-100",
              )}
            >
              {exitingGhost.text}
            </span>
          ) : null}

          <span
            ref={titleMeasureRef}
            role="status"
            aria-live="polite"
            style={{
              transitionDuration: `${crossfadeDurationMs}ms`,
            }}
            className={cn(
              "command-group-title block min-w-0 truncate transition-opacity ease-out motion-reduce:transition-none",
              enteringActive ? "opacity-0" : "opacity-100",
              committed.active ? "text-fg" : "text-fg-secondary",
            )}
          >
            {committed.text}
          </span>
        </span>

        {durationLabel ? <span className="shrink-0 text-[length:var(--menu-description-font-size,11px)] tabular-nums text-muted">{durationLabel}</span> : null}

        <Icon
          name="chevronRight"
          size={13}
          className={cn("command-group-chevron text-muted transition-transform duration-150 motion-reduce:transition-none", open && "rotate-90")}
        />
      </button>

      {/* 展开明细面板：始终实时反映全部 steps，不受摘要行 420ms/320ms 节流影响，且允许选字复制 */}
      {open ? (
        <ActivityStepDetailsPanel steps={steps} onOpenFileLink={onOpenFileLink} onCopyCode={onCopyCode} onHydrateToolOutput={onHydrateToolOutput} />
      ) : null}
    </div>
  );
}
