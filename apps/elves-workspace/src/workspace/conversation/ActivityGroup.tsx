import { Icon, type IconName, cn } from "@elves/ui";
import { Fragment, type ReactNode, useEffect, useMemo, useRef, useState } from "react";
import { formatDurationMs } from "../../../../../assets/harness/format.js";
import { type CopyImageResult, MarkdownView } from "../../engines/markdown";
import { useThemeStore } from "../../stores/themeStore";
import { type ActivityBodyEntry, type ActivityExtraBodyEntry, splitMixedActivityBlocks } from "../workspaceViewProjectors";
import { ImageViewGroupBlock } from "./ConversationPaneHelpers";
import { CommandShellBlock, GenericToolOutputBody } from "./ToolOutputViews";
import {
  ACTIVITY_EXIT_MS,
  type ActivityDisplayState,
  type ActivityStepItem,
  type TranscriptMediaAsset,
  computeActivityDisplayTransition,
  createInitialActivityDisplayState,
  flushPendingActivityTransition,
  formatBackgroundCommandLabel,
  formatFileChangeBasenames,
  formatReadableToolTitle,
  normalizeActivityStepKind,
  resolveActivityCrossfadeMs,
  resolveReasoningStepTitle,
  resolveWebSearchQuery,
  summarizeActivitySteps,
} from "./conversationModel";
import { ActivityFoldChevron, ActivityStepStateGlyph, TOOL_PRESENTATION_ICON_MAP } from "./MessageItemViews";

export interface ActivityGroupProps {
  readonly groupId: string;
  readonly steps: readonly ActivityStepItem[];
  readonly entries?: readonly ActivityBodyEntry[];
  readonly running?: boolean;
  readonly durationMs?: number | null;
  readonly startedAtMs?: number | null;
  readonly collapsible?: boolean;
  readonly showSummary?: boolean;
  readonly summaryLabel?: string | null;
  readonly workCount?: number;
  readonly defaultOpen?: boolean;
  readonly pausedForApproval?: boolean;
  readonly onToggleOpen?: (open: boolean) => void;
  readonly renderExtraEntry?: (entry: ActivityExtraBodyEntry) => ReactNode;
  readonly onOpenFileLink?: (path: string, line?: number | null) => void;
  readonly onCopyCode?: (code: string, language: string) => void;
  readonly onHydrateToolOutput?: (stepId: string) => void | Promise<void>;
  readonly onOpenMediaImage?: (asset: TranscriptMediaAsset, allMedia: readonly TranscriptMediaAsset[]) => void;
  readonly onCopyImageStatus?: (result: CopyImageResult) => void;
  readonly className?: string;
}

type ActivityStepHandlers = Pick<ActivityGroupProps, "onOpenFileLink" | "onCopyCode" | "onHydrateToolOutput" | "onOpenMediaImage">;

interface ExitingTitleGhost {
  readonly text: string;
  readonly widthPx: number | null;
  readonly fading: boolean;
}

// 用户要求（activity-state.js:116）：会话活动耗时从 1 秒开始显示，显式使用中文格式（如“已处理 3分35秒”“用时 1秒”）。
function formatActivityDuration(durationMs: number | null | undefined, running: boolean): string {
  if (typeof durationMs !== "number" || !Number.isFinite(durationMs) || durationMs < 0) return "";
  const formatted = formatDurationMs(durationMs, { precision: "seconds", minSeconds: 1, locale: "zh", fallback: "" });
  return formatted ? `${running ? "已处理" : "用时"} ${formatted}` : "";
}

const nowTimestampMs = () => (typeof performance !== "undefined" && typeof performance.now === "function" ? performance.now() : Date.now());

/** 第 3 层单步工具/思考折叠项（<details class="tool-item" data-command-group-item>，对齐基线 v0.1.3 items.js & tool-output.js）。 */
function ActivityStepItemDetails({
  step,
  onOpenFileLink,
  onCopyCode,
  onHydrateToolOutput,
  onOpenMediaImage,
}: { readonly step: ActivityStepItem } & ActivityStepHandlers) {
  const [open, setOpen] = useState(false);
  const kind = normalizeActivityStepKind(step.kind);
  const isGenericTool = kind === "tool" || kind === "dynamicToolCall";
  const isRichWebSearch = kind === "webSearch" && (step.source === "claude" || step.source === "antigravity");
  const isRunning = step.status === "running" || step.status === "inProgress";
  const isFailed = step.status === "failed";
  const isInterrupted = step.status === "interrupted";
  const isCompactSummary = isGenericTool || kind === "reasoning";
  const showChevron = isGenericTool || kind === "command" || kind === "reasoning";
  const hideReasoningGlyph = kind === "reasoning" && !isRunning;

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

  const genericToolTitle = isGenericTool ? formatReadableToolTitle(step) : "";
  const backgroundLabel = kind === "command" ? formatBackgroundCommandLabel(step.backgroundStatus) : "";

  const summaryPrefix =
    kind === "reasoning"
      ? resolveReasoningStepTitle(step.status)
      : kind === "command"
        ? isRunning && !step.backgroundStatus
          ? "正在运行"
          : backgroundLabel || (step.status === "completed" ? "已运行" : "执行命令")
        : kind === "webSearch"
          ? "搜索网页"
          : kind === "fileChange"
            ? "修改文件"
            : genericToolTitle;

  const summaryMeta =
    kind === "command"
      ? (step.command || (step.title !== "执行命令" ? step.title : "")).trim()
      : kind === "webSearch"
        ? resolveWebSearchQuery(step)
        : kind === "fileChange"
          ? formatFileChangeBasenames(step)
          : "";

  // 对齐基线 v0.1.3 items.js:234,297-298：通用工具运行态靠流光提示不叠“进行中”；非通用工具运行态（未转后台）展示“进行中”。
  const statusTag =
    !isGenericTool && isRunning && !step.backgroundStatus
      ? "进行中"
      : kind === "command" && typeof step.exitCode === "number" && step.exitCode !== 0
        ? `退出码 ${step.exitCode}`
        : isFailed
          ? "失败"
          : isInterrupted
            ? "已中断"
            : step.status === "unknown"
              ? "状态未知"
              : "";

  const summaryAriaLabel = isGenericTool
    ? isRunning
      ? `${genericToolTitle}，执行中`
      : statusTag
        ? `${genericToolTitle}，${statusTag}`
        : genericToolTitle
    : undefined;

  return (
    <details
      open={open}
      data-command-group-item={step.id}
      data-step-id={step.id}
      data-step-kind={kind}
      data-running={isRunning ? "true" : "false"}
      aria-busy={isGenericTool ? isRunning : undefined}
      className={cn(
        // 对齐 6072e9be6 conversation.css:15,671,791：保留 1px 透明边框以与基线行高逐像素一致（含 2px 上下边框盒高）。
        "tool-item min-w-0 rounded-[4px] border border-transparent text-muted",
        isGenericTool && "generic-tool-item",
        kind === "command" && "command-item",
        kind === "reasoning" && "reasoning-item",
        isRunning && "running",
        isFailed && "failed is-failed text-danger-text",
        isInterrupted && "interrupted opacity-[0.72]",
      )}
    >
      <summary
        aria-label={summaryAriaLabel}
        onClick={event => {
          event.preventDefault();
          setOpen(prev => !prev);
        }}
        className={cn(
          "flex cursor-pointer list-none items-center gap-[6px] min-h-[28px] py-[3px] px-0 text-[1rem] leading-[1.45] text-inherit select-none [-webkit-user-select:none] [&::-webkit-details-marker]:hidden",
          isCompactSummary ? "w-fit max-w-full" : "w-full min-w-0",
        )}
      >
        {!hideReasoningGlyph ? (
          <span className="inline-flex h-[14px] w-[14px] shrink-0 items-center justify-center">
            <ActivityStepStateGlyph step={step} kind={kind} status={step.status} isGenericTool={isGenericTool} />
          </span>
        ) : null}

        {isGenericTool ? (
          <>
            <span className={cn("tool-description min-w-0 truncate text-[1rem]", isRunning && "working-label")}>{genericToolTitle}</span>
            {statusTag ? <small className="tool-status-label shrink-0 text-[0.78571rem] text-muted">{statusTag}</small> : null}
          </>
        ) : (
          <>
            <strong className="shrink-0 font-normal text-inherit">{summaryPrefix}</strong>
            {summaryMeta ? (
              // 6072e9be6 items.js:252 & conversation.css:677-678：命令参数用 0.92857rem 等宽字体，运行中工具描述带 working-label 流光。
              <span
                className={cn(
                  "tool-description min-w-0 flex-1 truncate text-inherit",
                  kind === "command" && "font-mono text-[0.92857rem]",
                  isRunning && "working-label",
                )}
              >
                {summaryMeta}
              </span>
            ) : !isCompactSummary ? (
              <span className="min-w-0 flex-1" />
            ) : null}
            {statusTag ? <small className="shrink-0 text-[0.78571rem] text-muted">{statusTag}</small> : null}
          </>
        )}

        {showChevron ? <ActivityFoldChevron open={open} className={cn(kind === "command" ? "command-chevron" : "tool-chevron", "opacity-70")} /> : null}
      </summary>

      {open ? (
        kind === "command" ? (
          <CommandShellBlock
            commandText={(step.command || step.title || "").trim()}
            outputText={step.output || step.detail || ""}
            outputPreview={step.outputPreview}
            outputDeferred={step.outputDeferred}
            outputTruncated={step.backgroundOutputTruncated}
            backgroundSummary={step.backgroundSummary}
            onHydrate={onHydrateToolOutput ? () => onHydrateToolOutput(step.id) : undefined}
            className="tool-body mt-1.5"
          />
        ) : kind === "reasoning" ? (
          <div className="tool-body mt-1 text-fg-secondary select-text">
            {reasoningBody ? (
              <div className="tool-output reasoning-output markdown">
                <MarkdownView text={reasoningBody} streaming={isRunning} onOpenFileLink={onOpenFileLink} onCopyCode={onCopyCode} />
              </div>
            ) : (
              <p className="m-0 text-muted">{isRunning ? "正在思考…" : "无详细思考内容。"}</p>
            )}
          </div>
        ) : isGenericTool || isRichWebSearch ? (
          // 用户要求（2026-12-18 15:38）：通用工具与 Claude/Antigravity 网页搜索展开态 1:1 对回基线 tool-output.js，
          // 不再渲染入参 JSON，统一左侧零缩进以「纯文本」结果卡片与图片结果呈现。
          <GenericToolOutputBody
            parts={step.resultParts}
            output={step.output}
            error={step.error}
            running={isRunning}
            outputDeferred={step.outputDeferred}
            outputPreview={step.outputPreview}
            onHydrate={onHydrateToolOutput ? () => onHydrateToolOutput(step.id) : undefined}
            onOpenMediaImage={onOpenMediaImage}
          />
        ) : kind === "fileChange" ? (
          // 用户明确要求（2026-12-18 15:38）：fileChange diff 保留新版效果（带 diff 顶栏、复制按钮与语法高亮的 MarkdownView 代码块），
          // 左侧零缩进、顶部 6px 间距，消除 diff 代码块自带垂直外边距。
          <div className="tool-body generic-tool-body mt-1.5 flex flex-col gap-1.5 text-fg-secondary select-text [&_.code-block]:my-0">
            {step.detail ? (
              <MarkdownView text={step.detail} streaming={isRunning} onOpenFileLink={onOpenFileLink} onCopyCode={onCopyCode} />
            ) : (
              <p className="m-0 text-muted">{isRunning ? "执行中…" : "无额外输出内容。"}</p>
            )}
          </div>
        ) : (
          <GenericToolOutputBody
            parts={step.resultParts}
            output={step.output || step.detail}
            error={step.error}
            running={isRunning}
            outputDeferred={step.outputDeferred}
            outputPreview={step.outputPreview}
            onHydrate={onHydrateToolOutput ? () => onHydrateToolOutput(step.id) : undefined}
            onOpenMediaImage={onOpenMediaImage}
          />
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
  onOpenMediaImage,
}: {
  readonly steps: readonly ActivityStepItem[];
  readonly running: boolean;
  readonly defaultOpen: boolean;
  readonly pausedForApproval: boolean;
  readonly reducedMotion: boolean;
  readonly onToggle?: (open: boolean) => void;
} & ActivityStepHandlers) {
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
      className={cn("command-group min-w-0 mt-[2px] mb-2 text-muted [overflow-x:clip]", committed.active && "running", committed.thinking && "thinking-group")}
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
          // 对齐 6072e9be6 conversation.css:615-616 & 按 v0.1.3 基线还原（UIP-0150 手机连带、UIP-0164 手机连带）：width:fit-content 三列网格，触屏 hover:none 与 <=760px 均保证 32px 最小点击高度并启用 touch-action: manipulation，悬停文字提亮无灰底。
          "command-group-summary elves-focus-ring grid w-fit max-w-full min-w-0 min-h-[26px] max-[760px]:min-h-[32px] [@media(hover:none)]:min-h-[32px] grid-cols-[16px_minmax(0,1fr)_12px] cursor-pointer list-none items-center gap-1.5 rounded-[6px] px-0 py-[3px] touch-manipulation",
          "text-left text-[1rem] leading-[1.4] text-inherit",
          "select-none [-webkit-user-select:none] hover:text-fg [&::-webkit-details-marker]:hidden",
        )}
      >
        {/* 用户确认正文过程图标运行态微动效（6072e9be6 activity.js:105-135）：摘要行始终显示当前步骤的语义图标，运行中由
            motion-conversation.css 的 .command-group[data-running="true"] 规则让灯泡、终端光标、地球、技能卡等克制呼吸，结束态回归静态线框；
            不再用 12px 星轨彗星替代语义图标（星轨彗星只属于第 3 层工具明细的 .tool-state）。新旧图标叠放同一 16px 槽位交叉淡入淡出。 */}
        <span
          className="command-group-state relative grid h-4 w-4 shrink-0 place-items-center text-muted [&>*]:col-start-1 [&>*]:row-start-1"
          aria-hidden="true"
        >
          <CommandGroupStateIcon name={TOOL_PRESENTATION_ICON_MAP[committed.icon]} reducedMotion={reducedMotion} />
        </span>

        <span className="command-group-title-stage relative flex min-w-0 items-center overflow-hidden">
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
              "command-group-title block min-w-0 truncate font-normal transition-opacity ease-out motion-reduce:transition-none",
              enteringActive ? "opacity-0" : "opacity-100",
              // 运行中标题使用 working-label 文字流光（6072e9be6 activity.js:143），底色 var(--muted)，减少动态效果时由样式回退为继承色。
              committed.active ? "working-label" : "text-inherit",
            )}
          >
            {committed.text}
          </span>
        </span>

        {/* 对齐 6072e9be6 conversation.css:664：命令组折叠箭头固定 12px，紧随标题右侧 6px。 */}
        <ActivityFoldChevron open={open} withOpacity className="command-group-chevron opacity-70" />
      </summary>

      {open ? (
        <div
          data-role="activity-group-panel"
          // 用户确认（2026-12-18）：工具展开子项列表左缩进 22px（对齐第 2 层 16px 图标 + 6px 间距的标题文字左缘），无层级参考竖线；
          // 第 3 层展开卡片 .tool-body 二级缩进统一保持 0px（桌面与手机共用）。
          className="command-group-panel mt-[2px] mb-[6px] flex min-w-0 flex-col py-0 pr-0 pl-[22px] text-[1rem] select-text"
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
                onOpenMediaImage={onOpenMediaImage}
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
 * - 第 1 层 `details.activity-group`（`.collapsible` 或 `.activity-continuation`）：整组活动总览 + 耗时（formatDurationMs 中文格式）；
 * - 第 2 层 `details.command-group` / `details.image-view-item` / `.skill-read-item` / `.commentary` / `.subagent-item`：中层分组与活动内穿插条目；
 * - 第 3 层 `details.tool-item[data-command-group-item]`：单步思考/命令/文件变更/搜索/MCP/动态工具独立展开详情；
 * - 用户要求（T-D6）：所有折叠标题 `<summary>` 禁选（select-none），展开明细区保持 select-text 可选中复制。
 */
export function ActivityGroup({
  groupId,
  steps,
  entries,
  running = false,
  durationMs = null,
  startedAtMs = null,
  collapsible = true,
  showSummary = true,
  summaryLabel = null,
  workCount,
  defaultOpen = false,
  pausedForApproval = false,
  onToggleOpen,
  renderExtraEntry,
  onOpenFileLink,
  onCopyCode,
  onHydrateToolOutput,
  onOpenMediaImage,
  onCopyImageStatus,
  className,
}: ActivityGroupProps) {
  const reducedMotion = useThemeStore(state => state.reducedMotion);
  const effectiveCollapsible = collapsible && showSummary;
  const [manualOpen, setManualOpen] = useState(defaultOpen);
  const outerOpen = effectiveCollapsible ? manualOpen : true;
  const shouldTick = showSummary && running && typeof startedAtMs === "number" && Number.isFinite(startedAtMs) && startedAtMs > 0;
  const [liveNowMs, setLiveNowMs] = useState<number>(() => Date.now());
  useEffect(() => {
    if (!shouldTick) return undefined;
    setLiveNowMs(Date.now());
    const timer = setInterval(() => {
      if (typeof document === "undefined" || document.hidden !== true) {
        setLiveNowMs(Date.now());
      }
    }, 1000);
    return () => clearInterval(timer);
  }, [shouldTick, startedAtMs]);

  const effectiveDurationMs = shouldTick ? Math.max(liveNowMs - startedAtMs, 0) : durationMs;
  const renderBlocks = useMemo(() => splitMixedActivityBlocks(entries, steps), [entries, steps]);
  const durationLabel = formatActivityDuration(effectiveDurationMs, running);
  // 按 v0.1.3 基线还原（UIP-0126 / activity-state.js:103-119）：有耗时时直接展示「用时 X分Y秒 / 已处理 X秒」，无耗时统一展示「活动」（桌面与手机共用）。
  const outerTitle = summaryLabel || durationLabel || "活动";
  const effectiveWorkCount = workCount ?? (entries ? entries.length : steps.length);
  const summaryAriaLabel = `${outerTitle}${effectiveWorkCount > 0 ? `，${effectiveWorkCount} 条记录` : ""}${running ? "，仍在处理" : ""}`;

  return (
    <details
      open={outerOpen}
      data-activity-group-id={groupId}
      data-running={running ? "true" : "false"}
      aria-busy={running || undefined}
      // 按 v0.1.3 基线还原（UIP-0126、UIP-0127 / activity.js:405-420 & style.css:2186-2195）：
      // 区分可折叠活动组（.collapsible）与无摘要续接组（.activity-continuation），外层 margin 8px 0 16px，1rem muted（桌面与手机共用）。
      className={cn(
        "activity-group min-w-0 my-2 mb-4 text-[1rem] text-muted",
        effectiveCollapsible && "collapsible",
        !showSummary && "activity-continuation",
        className,
      )}
    >
      <summary
        hidden={!showSummary}
        aria-label={summaryAriaLabel}
        onClick={event => {
          event.preventDefault();
          if (!effectiveCollapsible) return;
          setManualOpen(prev => {
            const next = !prev;
            onToggleOpen?.(next);
            return next;
          });
        }}
        className={cn(
          "activity-summary elves-focus-ring max-w-full min-h-[28px] list-none items-center gap-2 text-[1rem] leading-[1.5] text-muted select-none [-webkit-user-select:none] [&::-webkit-details-marker]:hidden",
          !showSummary ? "hidden" : "flex",
          effectiveCollapsible
            ? "w-full cursor-pointer border-b border-line pt-1 pb-2 [@media(hover:hover)_and_(pointer:fine)]:hover:text-fg touch-manipulation"
            : "uncollapsible w-fit cursor-default py-1",
        )}
      >
        <span className="truncate font-normal">{outerTitle}</span>
        {/* 对齐 6072e9be6 conversation.css:695,705：可折叠活动组显示 12px 箭头，不可折叠态隐藏箭头。 */}
        {effectiveCollapsible ? <ActivityFoldChevron open={outerOpen} /> : null}
      </summary>

      {/* 按 v0.1.3 基线还原（UIP-0164、UIP-0127 / activity.js:375,428 & style.css:2193-2195）：
          始终保留块级 .activity-body 节点（收起态内容置空零渲染开销），续接组顶部零内边距（pt-0），常规组 pt-2（桌面与手机共用）。 */}
      <div className={cn("activity-body min-w-0", showSummary ? "pt-2" : "pt-0")}>
        {outerOpen ? (
          renderBlocks.length === 0 ? (
            running ? (
              <div
                role="status"
                className="thinking-status working-label flex min-h-[26px] max-[760px]:min-h-[32px] [@media(hover:none)]:min-h-[32px] items-center text-muted"
              >
                正在思考
              </div>
            ) : (
              <CommandGroupBlock
                steps={[]}
                running={false}
                defaultOpen={defaultOpen}
                pausedForApproval={pausedForApproval}
                reducedMotion={reducedMotion}
                onToggle={onToggleOpen}
                onOpenFileLink={onOpenFileLink}
                onCopyCode={onCopyCode}
                onHydrateToolOutput={onHydrateToolOutput}
              />
            )
          ) : (
            renderBlocks.map((block, idx) => {
              if (block.kind === "extra") {
                return <Fragment key={block.id}>{renderExtraEntry?.(block.entry) ?? null}</Fragment>;
              }
              if (block.kind === "image-view-group") {
                return <ImageViewGroupBlock key={block.id} steps={block.steps} onOpenMediaImage={onOpenMediaImage} onCopyImageStatus={onCopyImageStatus} />;
              }
              if (block.kind === "skill-read") {
                const skillRunning = block.step.status === "running" || block.step.status === "inProgress";
                const skillFailed = block.step.status === "failed";
                const skillInterrupted = block.step.status === "interrupted";
                return (
                  <div
                    key={block.id}
                    data-step-id={block.step.id}
                    data-step-kind="skill"
                    // 对齐基线 v0.1.3 style.css:2178-2185：1rem muted 单行展示，失败用 danger、中断 opacity 0.72，运行中图标提亮至次主色。
                    data-running={skillRunning ? "true" : "false"}
                    className={cn(
                      "skill-read-item mb-1 flex min-h-[28px] min-w-0 items-center gap-[7px] text-[1rem] leading-[1.5] text-muted",
                      skillRunning && "running",
                      skillFailed && "failed text-danger-text",
                      skillInterrupted && "interrupted opacity-[0.72]",
                    )}
                  >
                    {/* 对齐基线 v0.1.3 style.css:2181-2184：技能读取行双层技能卡图标固定 16px，运行中提亮至次主色。 */}
                    <Icon name="skillCard" size={16} className={cn("skill-read-icon shrink-0", skillRunning && "text-fg-secondary")} />
                    <span className="skill-read-label min-w-0 truncate">{block.step.title || "已读取技能"}</span>
                  </div>
                );
              }
              const blockHasActiveStep = block.steps.some(step => step.status === "running" || step.status === "inProgress");
              return (
                <CommandGroupBlock
                  key={block.id}
                  steps={block.steps}
                  running={running && (blockHasActiveStep || idx === renderBlocks.length - 1)}
                  defaultOpen={defaultOpen}
                  pausedForApproval={pausedForApproval}
                  reducedMotion={reducedMotion}
                  onToggle={onToggleOpen}
                  onOpenFileLink={onOpenFileLink}
                  onCopyCode={onCopyCode}
                  onHydrateToolOutput={onHydrateToolOutput}
                  onOpenMediaImage={onOpenMediaImage}
                />
              );
            })
          )
        ) : null}
      </div>
    </details>
  );
}
