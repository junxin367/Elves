import { Icon, type IconName, Spinner, cn } from "@elves/ui";
import { useEffect, useMemo, useRef, useState } from "react";
import { formatDurationMs } from "../../../../../assets/harness/format.js";
import { type CopyImageResult, MarkdownView } from "../../engines/markdown";
import { useThemeStore } from "../../stores/themeStore";
import { CommandShellBlock, ImageViewGroupBlock } from "./ConversationPaneHelpers";
import {
  ACTIVITY_EXIT_MS,
  type ActivityBlockEntry,
  type ActivityDisplayState,
  type ActivityPresentation,
  type ActivityStepItem,
  type ActivityStepStatus,
  type TranscriptMediaAsset,
  computeActivityDisplayTransition,
  createInitialActivityDisplayState,
  flushPendingActivityTransition,
  formatMcpStepTitle,
  normalizeActivityStepKind,
  resolveActivityCrossfadeMs,
  resolveReasoningStepTitle,
  resolveWebSearchQuery,
  splitActivityBlocks,
  summarizeActivitySteps,
  summarizeOuterActivityLabel,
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
  readonly onOpenMediaImage?: (asset: TranscriptMediaAsset, allMedia: readonly TranscriptMediaAsset[]) => void;
  readonly onCopyImageStatus?: (result: CopyImageResult) => void;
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
      return "thinking";
    case "terminal":
      return "terminal";
    case "file":
      return "fileChange";
    case "globe":
      return "globe";
    case "image":
      return "image";
    case "sparkles":
      return "skillCard";
    case "settings":
      return "toolModules";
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

function nowTimestampMs(): number {
  if (typeof performance !== "undefined" && typeof performance.now === "function") {
    return performance.now();
  }
  return Date.now();
}

function StepStateGlyph({ kind, status }: { readonly kind: ReturnType<typeof normalizeActivityStepKind>; readonly status: ActivityStepStatus }) {
  // 对齐 6072e9be6 conversation.css:556-563：第 3 层单步工具运行中 Spinner 12px，非运行态状态图标统一 14px。
  if (status === "running" || status === "inProgress") {
    return <Spinner size={12} data-icon="sessionActive" className="tool-state is-active text-muted" />;
  }
  if (status === "failed") {
    return <Icon name="toolFailed" size={14} className="tool-state is-failed text-danger-text" aria-label="失败" />;
  }
  if (status === "interrupted") {
    return <Icon name="toolInterrupted" size={14} className="tool-state is-interrupted text-warning-text" aria-label="已中断" />;
  }
  if (status === "unknown") {
    return <Icon name="toolUnknown" size={14} className="tool-state is-unknown text-muted" aria-label="状态未知" />;
  }
  if (kind === "command") return <Icon name="terminal" size={14} className="tool-state is-done text-muted" aria-hidden="true" />;
  if (kind === "fileChange") return <Icon name="fileChange" size={14} className="tool-state is-done text-muted" aria-hidden="true" />;
  if (kind === "webSearch") return <Icon name="globe" size={14} className="tool-state is-done text-muted" aria-hidden="true" />;
  if (kind === "reasoning") return <Icon name="thinking" size={14} className="tool-state is-done text-muted" aria-hidden="true" />;
  return <Icon name="toolDone" size={14} className="tool-state is-done text-success-text" aria-label="已完成" />;
}

/** 第 3 层单步工具/思考折叠项（<details class="tool-item" data-command-group-item>）。 */
function ActivityStepItemDetails({
  step,
  onOpenFileLink,
  onCopyCode,
  onHydrateToolOutput,
}: {
  readonly step: ActivityStepItem;
  readonly onOpenFileLink?: (path: string, line?: number | null) => void;
  readonly onCopyCode?: (code: string, language: string) => void;
  readonly onHydrateToolOutput?: (stepId: string) => void | Promise<void>;
}) {
  const [open, setOpen] = useState(false);
  const kind = normalizeActivityStepKind(step.kind);
  const isRunning = step.status === "running" || step.status === "inProgress";
  const stepDuration =
    typeof step.durationMs === "number" && Number.isFinite(step.durationMs) && step.durationMs >= 0
      ? formatDurationMs(step.durationMs, { precision: "seconds", minSeconds: 1, fallback: "" })
      : "";

  const reasoningBody = useMemo(() => {
    if (kind !== "reasoning") return "";
    const rawTitle = (step.title || "").trim();
    const rawDetail = (step.detail || "").trim();
    const isDefaultReasoningLabel = !rawTitle || rawTitle === "思考过程" || rawTitle === "正在思考" || rawTitle === "已完成思考" || rawTitle === "思考";
    if (!isDefaultReasoningLabel && rawTitle && !rawDetail.includes(rawTitle)) {
      return rawDetail ? `${rawTitle}\n\n${rawDetail}` : rawTitle;
    }
    return rawDetail || (isDefaultReasoningLabel ? "" : rawTitle);
  }, [kind, step.detail, step.title]);

  const summaryPrefix =
    kind === "reasoning"
      ? resolveReasoningStepTitle(step.status)
      : kind === "command"
        ? isRunning
          ? "正在运行"
          : step.status === "completed"
            ? "已运行"
            : "执行命令"
        : kind === "webSearch"
          ? "搜索网页"
          : kind === "fileChange"
            ? "文件变更"
            : formatMcpStepTitle(step);

  const summaryMeta =
    kind === "command"
      ? (step.command || (step.title !== "执行命令" ? step.title : "")).trim()
      : kind === "webSearch"
        ? resolveWebSearchQuery(step)
        : kind === "fileChange"
          ? step.paths?.length
            ? step.paths.join(", ")
            : step.title.replace(/^文件变更\s*[·:/-]\s*/u, "").trim()
          : "";

  const statusTag =
    kind === "command" && typeof step.exitCode === "number" && step.exitCode !== 0
      ? `退出码 ${step.exitCode}`
      : step.status === "failed"
        ? "失败"
        : step.status === "interrupted"
          ? "已中断"
          : "";

  return (
    <details
      open={open}
      data-command-group-item={step.id}
      data-step-id={step.id}
      data-step-kind={kind}
      className={cn("tool-item min-w-0 rounded-[8px]", step.status === "failed" && "is-failed")}
    >
      <summary
        onClick={event => {
          event.preventDefault();
          setOpen(prev => !prev);
        }}
        className="flex cursor-pointer list-none items-center gap-1.5 rounded-[6px] px-1.5 py-1 text-[length:var(--control-font-size-sm,12px)] leading-[1.45] text-fg-secondary select-none [-webkit-user-select:none] hover:bg-hover/60 [&::-webkit-details-marker]:hidden"
      >
        <span className="inline-flex h-4 w-4 shrink-0 items-center justify-center">
          <StepStateGlyph kind={kind} status={step.status} />
        </span>
        <strong className="shrink-0 font-medium text-fg">{summaryPrefix}</strong>
        {summaryMeta ? (
          // 6072e9be6 items.js:252：运行中的工具描述带 working-label 文字流光（样式见 motion-conversation.css），完成后恢复静态弱色。
          <span
            className={cn(
              "min-w-0 flex-1 truncate text-muted",
              kind === "command" && "font-mono text-[length:var(--code-font-size,12px)]",
              isRunning && "working-label",
            )}
          >
            {summaryMeta}
          </span>
        ) : (
          <span className="min-w-0 flex-1" />
        )}
        {statusTag ? (
          <span
            className={cn(
              "shrink-0 text-[length:var(--menu-description-font-size,11px)]",
              step.status === "failed" || (typeof step.exitCode === "number" && step.exitCode !== 0) ? "text-danger-text" : "text-warning-text",
            )}
          >
            {statusTag}
          </span>
        ) : null}
        {stepDuration ? <span className="shrink-0 text-[length:var(--menu-description-font-size,11px)] tabular-nums text-muted">{stepDuration}</span> : null}
        <Icon name="chevronDown" size={12} className={cn("shrink-0 text-muted transition-transform duration-150", !open && "-rotate-90")} />
      </summary>

      {open ? (
        kind === "command" ? (
          <CommandShellBlock
            commandText={(step.command || step.title || "").trim()}
            outputText={step.output || step.detail || ""}
            outputPreview={step.outputPreview}
            outputDeferred={step.outputDeferred}
            onHydrate={onHydrateToolOutput ? () => onHydrateToolOutput(step.id) : undefined}
            className="tool-body mt-1.5"
          />
        ) : kind === "reasoning" ? (
          <div className="tool-body mt-1 pl-5 text-fg-secondary select-text">
            {reasoningBody ? (
              <div className="tool-output reasoning-output markdown">
                <MarkdownView text={reasoningBody} streaming={isRunning} onOpenFileLink={onOpenFileLink} onCopyCode={onCopyCode} />
              </div>
            ) : (
              <p className="m-0 text-muted">{isRunning ? "正在思考…" : "无详细思考内容。"}</p>
            )}
          </div>
        ) : (
          <div className="tool-body generic-tool-body mt-1 flex flex-col gap-1.5 pl-5 text-fg-secondary select-text">
            {step.argumentsText ? (
              <pre className="m-0 max-h-36 overflow-auto rounded-[6px] border border-line bg-code px-2.5 py-1.5 font-mono text-[length:var(--code-font-size,12px)] text-fg-secondary select-text">
                <code>{step.argumentsText}</code>
              </pre>
            ) : null}
            {step.detail ? <MarkdownView text={step.detail} streaming={isRunning} onOpenFileLink={onOpenFileLink} onCopyCode={onCopyCode} /> : null}
            {step.output ? (
              <div className="tool-result-section flex flex-col gap-1">
                <pre className="tool-output m-0 max-h-56 overflow-auto rounded-[6px] border border-line bg-code px-2.5 py-1.5 font-mono text-[length:var(--code-font-size,12px)] leading-[1.45] text-fg-secondary select-text">
                  <code>{step.output}</code>
                </pre>
              </div>
            ) : step.error ? (
              <p className="m-0 text-danger-text select-text">{step.error}</p>
            ) : step.outputDeferred && onHydrateToolOutput ? (
              <div className="flex items-center gap-2">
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
            ) : !step.detail && !step.argumentsText ? (
              <p className="m-0 text-muted">{isRunning ? "执行中…" : "无额外输出内容。"}</p>
            ) : null}
          </div>
        )
      ) : null}
    </details>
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

// 用户确认方案 A（折叠过程行渐缓与柔和过渡，6072e9be6 activity.js COMMAND_GROUP_ICON_CLEANUP_MS=160）：
// 摘要行图标变化时，旧图标以 command-group-icon-out（130ms 缩小淡出）退场，新图标以 command-group-icon-in（170ms 放大淡入）入场，
// 两者叠放在同一 16px 槽位；160ms 后清理旧图标。减少动态效果或页面在后台时直接替换，不播放过渡（与标题交叉淡入的降级条件一致）。
const COMMAND_GROUP_ICON_CLEANUP_MS = 160;

function CommandGroupStateIcon({ name, reducedMotion }: { readonly name: IconName; readonly reducedMotion: boolean }) {
  const [state, setState] = useState<{ readonly current: IconName; readonly ghost: IconName | null }>({ current: name, ghost: null });
  if (state.current !== name) {
    // 渲染期同步派生：新旧图标在同一帧并存，避免先出现新图标、再补播放动画造成闪一下。
    const animate = !reducedMotion && !(typeof document !== "undefined" && document.hidden);
    setState({ current: name, ghost: animate ? state.current : null });
  }
  const ghost = state.current === name ? state.ghost : null;
  useEffect(() => {
    if (!ghost) return undefined;
    const timer = setTimeout(() => setState(prev => (prev.ghost ? { current: prev.current, ghost: null } : prev)), COMMAND_GROUP_ICON_CLEANUP_MS);
    return () => clearTimeout(timer);
  }, [ghost]);
  return (
    <>
      {ghost ? <Icon key={`ghost:${ghost}`} name={ghost} size={16} className="is-exiting pointer-events-none" /> : null}
      <Icon key={`current:${name}`} name={name} size={16} className={ghost ? "is-entering" : undefined} />
    </>
  );
}

/** 第 2 层过程步级分组折叠容器（<details class="command-group">，保留 420ms/320ms/180ms 节流与 T-D6 选区边界）。 */
function CommandGroupBlock({
  steps,
  running,
  defaultOpen,
  pausedForApproval,
  reducedMotion,
  onToggle,
  onOpenFileLink,
  onCopyCode,
  onHydrateToolOutput,
}: {
  readonly steps: readonly ActivityStepItem[];
  readonly running: boolean;
  readonly defaultOpen: boolean;
  readonly pausedForApproval: boolean;
  readonly reducedMotion: boolean;
  readonly onToggle?: (open: boolean) => void;
  readonly onOpenFileLink?: (path: string, line?: number | null) => void;
  readonly onCopyCode?: (code: string, language: string) => void;
  readonly onHydrateToolOutput?: (stepId: string) => void | Promise<void>;
}) {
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
  const summaryAriaLabel = committed.description ? `${committed.text}，${committed.description}` : committed.text;

  return (
    <details
      open={open}
      data-running={committed.active ? "true" : "false"}
      data-thinking={committed.thinking ? "true" : "false"}
      data-reduced-motion={reducedMotion ? "true" : "false"}
      className="command-group min-w-0 rounded-[8px] text-fg"
    >
      <summary
        aria-label={summaryAriaLabel}
        onClick={event => {
          event.preventDefault();
          setOpen(prev => {
            const next = !prev;
            onToggle?.(next);
            return next;
          });
        }}
        className={cn(
          "command-group-summary elves-focus-ring flex w-full min-w-0 cursor-pointer list-none items-center gap-1.5 rounded-[8px] px-1.5 py-1",
          "text-left text-[length:var(--control-font-size-md,13px)] leading-[1.45] text-fg-secondary",
          "select-none [-webkit-user-select:none] hover:bg-hover/60 [&::-webkit-details-marker]:hidden",
        )}
      >
        {/* 用户确认正文过程图标运行态微动效（6072e9be6 activity.js:105-135）：摘要行始终显示当前步骤的语义图标，运行中由
            motion-conversation.css 的 .command-group[data-running="true"] 规则让灯泡、终端光标、地球、技能卡等克制呼吸，结束态回归静态线框；
            不再用 12px 星轨彗星替代语义图标（星轨彗星只属于第 3 层工具明细的 .tool-state）。新旧图标叠放同一 16px 槽位交叉淡入淡出。 */}
        <span
          className="command-group-state relative grid h-4 w-4 shrink-0 place-items-center text-muted [&>*]:col-start-1 [&>*]:row-start-1"
          aria-hidden="true"
        >
          <CommandGroupStateIcon name={mapPresentationIcon(committed.icon)} reducedMotion={reducedMotion} />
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
            style={{ transitionDuration: `${crossfadeDurationMs}ms` }}
            className={cn(
              "command-group-title block min-w-0 truncate transition-opacity ease-out motion-reduce:transition-none",
              enteringActive ? "opacity-0" : "opacity-100",
              // 运行中标题使用 working-label 文字流光（6072e9be6 activity.js:143），底色 var(--muted)，减少动态效果时由样式回退为继承色。
              committed.active ? "working-label" : "text-fg-secondary",
            )}
          >
            {committed.text}
          </span>
        </span>

        {/* 对齐 6072e9be6 conversation.css:664：命令组折叠箭头固定 12px。 */}
        <Icon
          name="chevronDown"
          size={12}
          className={cn("command-group-chevron shrink-0 text-muted transition-transform duration-150 motion-reduce:transition-none", !open && "-rotate-90")}
        />
      </summary>

      {open ? (
        <div
          data-role="activity-group-panel"
          className="command-group-panel mt-1 ml-2 flex flex-col gap-1 border-l border-line pl-2.5 text-[length:var(--control-font-size-sm,12px)] select-text"
        >
          {steps.length === 0 ? (
            <div className="py-1 text-muted">暂无详细步骤记录</div>
          ) : (
            steps.map(step => (
              <ActivityStepItemDetails
                key={step.id}
                step={step}
                onOpenFileLink={onOpenFileLink}
                onCopyCode={onCopyCode}
                onHydrateToolOutput={onHydrateToolOutput}
              />
            ))
          )}
        </div>
      ) : null}
    </details>
  );
}

/**
 * 三层独立可折叠过程活动组（对齐 6072e9be6:features/messages/activity.js & conversation.css:617-708）：
 * - 第 1 层 `details.activity-group.collapsible`：整组活动总览 + 耗时（formatDurationMs 中文格式）；
 * - 第 2 层 `details.command-group` / `details.image-view-item` / `.skill-read-item`：中层分组折叠（保留 420ms/320ms/180ms 平滑节流）；
 * - 第 3 层 `details.tool-item[data-command-group-item]`：单步思考/命令/文件变更/搜索/MCP/动态工具独立展开详情；
 * - 用户要求（T-D6）：所有折叠标题 `<summary>` 禁选（select-none），展开明细区保持 select-text 可选中复制。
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
  onOpenMediaImage,
  onCopyImageStatus,
  className,
}: ActivityGroupProps) {
  const reducedMotion = useThemeStore(state => state.reducedMotion);
  const [outerOpen, setOuterOpen] = useState(defaultOpen || running);
  const blocks = useMemo<readonly ActivityBlockEntry[]>(() => splitActivityBlocks(steps), [steps]);
  const outerLabel = useMemo(() => summarizeOuterActivityLabel(steps, running), [steps, running]);
  const durationLabel = formatActivityDuration(durationMs, running);
  const outerTitle = durationLabel ? `${outerLabel} · ${durationLabel}` : outerLabel;

  return (
    <details
      open={outerOpen}
      data-activity-group-id={groupId}
      data-running={running ? "true" : "false"}
      aria-busy={running || undefined}
      className={cn("activity-group collapsible min-w-0 text-fg", className)}
    >
      <summary
        aria-label={outerTitle}
        onClick={event => {
          event.preventDefault();
          setOuterOpen(prev => {
            const next = !prev;
            onToggleOpen?.(next);
            return next;
          });
        }}
        className="activity-summary elves-focus-ring inline-flex max-w-full cursor-pointer list-none items-center gap-1.5 rounded-[8px] px-1 py-1 text-[length:var(--control-font-size-md,13px)] leading-[1.45] text-muted select-none [-webkit-user-select:none] hover:text-fg [&::-webkit-details-marker]:hidden"
      >
        {running ? <Spinner size={12} data-icon="sessionActive" className="shrink-0" /> : null}
        <span className="truncate font-medium">{outerTitle}</span>
        {/* 对齐 6072e9be6 conversation.css:695：活动外层折叠箭头固定 12px。 */}
        <Icon
          name="chevronDown"
          size={12}
          className={cn("shrink-0 transition-transform duration-150 motion-reduce:transition-none", !outerOpen && "-rotate-90")}
        />
      </summary>

      {outerOpen ? (
        <div className="activity-body mt-1 flex flex-col gap-1.5 pl-1">
          {blocks.length === 0 ? (
            <CommandGroupBlock
              steps={[]}
              running={running}
              defaultOpen={defaultOpen}
              pausedForApproval={pausedForApproval}
              reducedMotion={reducedMotion}
              onToggle={onToggleOpen}
              onOpenFileLink={onOpenFileLink}
              onCopyCode={onCopyCode}
              onHydrateToolOutput={onHydrateToolOutput}
            />
          ) : (
            blocks.map((block, idx) => {
              if (block.kind === "image-view-group") {
                return <ImageViewGroupBlock key={block.id} steps={block.steps} onOpenMediaImage={onOpenMediaImage} onCopyImageStatus={onCopyImageStatus} />;
              }
              if (block.kind === "skill-read") {
                return (
                  <div
                    key={block.id}
                    data-step-id={block.step.id}
                    data-step-kind="skill"
                    // 技能读取行运行态由 data-running 驱动星辉柔呼吸（6072e9be6 conversation.css:650-651 的 .skill-read-item.running），终态静态。
                    data-running={block.step.status === "running" || block.step.status === "inProgress" ? "true" : "false"}
                    className="skill-read-item flex items-center gap-1.5 px-1.5 py-1 text-[length:var(--control-font-size-sm,12px)] text-fg-secondary"
                  >
                    {/* 对齐 6072e9be6 conversation.css:686-687：技能读取行双层技能卡图标固定 16px。 */}
                    <Icon name="skillCard" size={16} className="shrink-0 text-accent-text" />
                    <span className="truncate font-medium text-fg">{block.step.title || "已读取技能"}</span>
                  </div>
                );
              }
              return (
                <CommandGroupBlock
                  key={block.id}
                  steps={block.steps}
                  running={running && idx === blocks.length - 1}
                  defaultOpen={defaultOpen}
                  pausedForApproval={pausedForApproval}
                  reducedMotion={reducedMotion}
                  onToggle={onToggleOpen}
                  onOpenFileLink={onOpenFileLink}
                  onCopyCode={onCopyCode}
                  onHydrateToolOutput={onHydrateToolOutput}
                />
              );
            })
          )}
        </div>
      ) : null}
    </details>
  );
}
