import { Icon, type IconName, cn } from "@elves/ui";
import { Fragment, type UIEvent, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { formatDurationMs } from "../../../../../assets/harness/format.js";
import { MarkdownView } from "../../engines/markdown";
import { useThemeStore } from "../../stores/themeStore";
import { activityGroupCacheApi, captureTrackedToolScrollers, readActivityGroupUiCache, splitMixedActivityBlocks } from "../workspaceViewProjectors";
import type { ActivityGroupProps, ActivityHistoryLoadMeta } from "./conversationPaneTypes";
import { ImageViewGroupBlock } from "./ConversationPaneHelpers";
import { CommandShellBlock, GenericToolOutputBody, PaginatedMarkdownOutputBody, ReasoningOutputBody, SkillReadRow } from "./ToolOutputViews";
import { TOOL_OUTPUT_PAGE_CHARS, resolveBackendTruncatedNote } from "./toolPresentationModel";
import {
  ACTIVITY_EXIT_MS,
  type ActivityDisplayState,
  type ActivityStepItem,
  computeActivityDisplayTransition,
  flushPendingActivityTransition,
  formatBackgroundCommandLabel,
  resolveActivityCrossfadeMs,
  summarizeActivitySteps,
} from "./conversationModel";
import { resolveActivityStepDisplayMeta, resolveCommandGroupBlockRunning, resolveCommandGroupHistoryPresentation } from "./activityStreamModel";
import { ActivityFoldChevron, ActivityStepStateGlyph, TOOL_PRESENTATION_ICON_MAP } from "./MessageItemViews";

export {
  clearActivityGroupUiStateForTest,
  convergeActivityGroupOnLock,
  flushActivityGroupPendingTransitions,
  readActivityGroupUiCache,
} from "../workspaceViewProjectors";
export type { ActivityGroupProps, ActivityHistoryLoadMeta };

type ActivityStepHandlers = Pick<ActivityGroupProps, "onOpenFileLink" | "onCopyCode" | "onHydrateToolOutput" | "onOpenMediaImage">;

interface ExitingTitleGhost {
  readonly text: string;
  readonly widthPx: number | null;
  readonly fading: boolean;
}

// 用户要求会话活动耗时从 1 秒开始显示，并通过统一耗时工具显式使用中文格式（如“已处理 3分35秒”“用时 1秒”）；（LP-0615 按 6072e9be6 恢复）
function formatActivityDuration(durationMs: number | null | undefined, running: boolean): string {
  if (typeof durationMs !== "number" || !Number.isFinite(durationMs) || durationMs < 0) return "";
  const formatted = formatDurationMs(durationMs, { precision: "seconds", minSeconds: 1, locale: "zh", fallback: "" });
  return formatted ? `${running ? "已处理" : "用时"} ${formatted}` : "";
}

const nowTimestampMs = () => (typeof performance !== "undefined" && typeof performance.now === "function" ? performance.now() : Date.now());

/** 第 3 层单步工具/思考折叠项（<details class="tool-item" data-command-group-item>，对齐基线 v0.1.3 items.js & tool-output.js）。 */
function ActivityStepItemDetails({
  groupId,
  step,
  handlers,
}: {
  readonly groupId: string;
  readonly step: ActivityStepItem;
  readonly handlers: ActivityStepHandlers;
}) {
  const [open, setOpen] = useState(() => readActivityGroupUiCache(groupId)?.openSteps.has(step.id) === true);
  const meta = useMemo(() => resolveActivityStepDisplayMeta(step, formatBackgroundCommandLabel(step.backgroundStatus)), [step]);

  return (
    <details
      open={open}
      data-command-group-item={step.id}
      data-step-id={step.id}
      data-step-kind={meta.kind}
      data-running={meta.isRunning ? "true" : "false"}
      aria-busy={meta.isGenericTool ? meta.isRunning : undefined}
      className={cn(
        // 对齐 6072e9be6 conversation.css:15,671,791：保留 1px 透明边框以与基线行高逐像素一致（含 2px 上下边框盒高）。
        "tool-item min-w-0 rounded-[4px] border border-transparent text-muted",
        meta.isGenericTool && "generic-tool-item",
        meta.kind === "command" && "command-item",
        meta.kind === "reasoning" && "reasoning-item",
        meta.isRunning && "running",
        meta.isFailed && "failed is-failed text-danger-text",
        meta.isInterrupted && "interrupted opacity-[0.72]",
      )}
    >
      {/* 用户要求减少会话正文非必要默认 hover，工具/思考/命令折叠行不再设置原生 title，仅保留 aria-label。（LP-0620 按 6072e9be6 恢复） */}
      <summary
        aria-label={meta.summaryAriaLabel}
        onClick={event => {
          event.preventDefault();
          setOpen(prev => {
            const next = !prev;
            const cache = readActivityGroupUiCache(groupId, true)!;
            if (next) cache.openSteps.add(step.id);
            else cache.openSteps.delete(step.id);
            return next;
          });
        }}
        className={cn(
          "flex cursor-pointer list-none items-center gap-[6px] min-h-[28px] py-[3px] px-0 text-[1rem] leading-[1.45] text-inherit select-none [-webkit-user-select:none] [&::-webkit-details-marker]:hidden",
          meta.isCompactSummary ? "w-fit max-w-full" : "w-full min-w-0",
        )}
      >
        {!meta.hideReasoningGlyph ? (
          <span className="inline-flex h-[14px] w-[14px] shrink-0 items-center justify-center">
            <ActivityStepStateGlyph step={step} kind={meta.kind} status={step.status} isGenericTool={meta.isGenericTool} />
          </span>
        ) : null}

        {meta.isGenericTool ? (
          <>
            <span className={cn("tool-description min-w-0 truncate text-[1rem]", meta.isRunning && "working-label")}>{meta.genericToolTitle}</span>
            {meta.statusTag ? <small className="tool-status-label shrink-0 text-[0.78571rem] text-muted">{meta.statusTag}</small> : null}
          </>
        ) : (
          <>
            <strong className="shrink-0 font-normal text-inherit">{meta.summaryPrefix}</strong>
            {meta.summaryMeta ? (
              // 6072e9be6 items.js:252 & conversation.css:677-678：命令参数用 0.92857rem 等宽字体，运行中工具描述带 working-label 流光。
              <span
                className={cn(
                  "tool-description min-w-0 flex-1 truncate text-inherit",
                  meta.kind === "command" && "font-mono text-[0.92857rem]",
                  meta.isRunning && "working-label",
                )}
              >
                {meta.summaryMeta}
              </span>
            ) : !meta.isCompactSummary ? (
              <span className="min-w-0 flex-1" />
            ) : null}
            {meta.statusTag ? <small className="shrink-0 text-[0.78571rem] text-muted">{meta.statusTag}</small> : null}
          </>
        )}

        {meta.showChevron ? (
          <ActivityFoldChevron open={open} className={cn(meta.kind === "command" ? "command-chevron" : "tool-chevron", "opacity-70")} />
        ) : null}
      </summary>

      {open ? (
        meta.kind === "command" ? (
          <CommandShellBlock
            commandText={(step.command || step.title || "").trim()}
            outputText={step.output || step.detail || ""}
            outputPreview={step.outputPreview}
            outputDeferred={step.outputDeferred}
            outputTruncated={Boolean(step.backgroundOutputTruncated || step.backendTruncated)}
            outputSummary={step.outputSummary}
            streaming={meta.isRunning}
            resetKey={step.id}
            backgroundSummary={step.backgroundSummary}
            onHydrate={handlers.onHydrateToolOutput ? () => handlers.onHydrateToolOutput!(step.id) : undefined}
            className="tool-body mt-1.5"
          />
        ) : meta.kind === "reasoning" ? (
          <ReasoningOutputBody
            text={meta.reasoningBody}
            streaming={meta.isRunning}
            resetKey={step.id}
            onOpenFileLink={handlers.onOpenFileLink}
            onCopyCode={handlers.onCopyCode}
          />
        ) : meta.kind === "fileChange" && !(step.outputDeferred && !step.detail) ? (
          // 用户明确要求（2026-12-18 15:38）：fileChange diff 保留新版效果（带 diff 顶栏、复制按钮与语法高亮的 MarkdownView 代码块）；
          // 同时按 6072e9be6 恢复（LP-0637 / LP-0410）超 20,000 字分页、后端截断提示与延迟输出存根补水。
          step.detail && step.detail.length > TOOL_OUTPUT_PAGE_CHARS ? (
            <PaginatedMarkdownOutputBody
              text={step.detail}
              streaming={meta.isRunning}
              resetKey={step.id}
              backendTruncated={step.backendTruncated}
              outputSummary={step.outputSummary}
              onOpenFileLink={handlers.onOpenFileLink}
              onCopyCode={handlers.onCopyCode}
            />
          ) : (
            <div
              data-output-mode={step.backendTruncated ? "truncated" : undefined}
              className="tool-body generic-tool-body mt-1.5 flex flex-col gap-1.5 text-fg-secondary select-text [&_.code-block]:my-0"
            >
              {step.detail ? (
                <MarkdownView text={step.detail} streaming={meta.isRunning} onOpenFileLink={handlers.onOpenFileLink} onCopyCode={handlers.onCopyCode} />
              ) : (
                <p className="m-0 text-muted">{meta.isRunning ? "执行中…" : "无额外输出内容。"}</p>
              )}
              {step.backendTruncated ? (
                <p className="tool-result-empty muted m-0 text-[0.85714rem] text-muted">
                  {resolveBackendTruncatedNote(step.backendTruncated, step.outputSummary)}
                </p>
              ) : null}
            </div>
          )
        ) : (
          // 用户要求（2026-12-18 15:38）：通用工具与 Claude/Antigravity 网页搜索展开态 1:1 对回基线 tool-output.js，
          // 不再渲染入参 JSON，统一左侧零缩进以「纯文本」结果卡片与图片结果呈现。
          <GenericToolOutputBody
            parts={step.resultParts}
            output={meta.isGenericTool || meta.isRichWebSearch ? step.output : step.output || step.detail}
            error={step.error}
            running={meta.isRunning}
            outputDeferred={step.outputDeferred}
            outputPreview={step.outputPreview}
            outputSummary={step.outputSummary}
            backendTruncated={step.backendTruncated}
            resetKey={step.id}
            onHydrate={handlers.onHydrateToolOutput ? () => handlers.onHydrateToolOutput!(step.id) : undefined}
            onOpenMediaImage={handlers.onOpenMediaImage}
          />
        )
      ) : null}
    </details>
  );
}

function useActivitySmoothedDisplay({
  groupId,
  blockId,
  steps,
  running,
  preferActiveTool,
  pausedForApproval,
  reducedMotion,
  titleMeasureRef,
}: {
  readonly groupId: string;
  readonly blockId: string;
  readonly steps: readonly ActivityStepItem[];
  readonly running: boolean;
  readonly preferActiveTool: boolean;
  readonly pausedForApproval: boolean;
  readonly reducedMotion: boolean;
  readonly titleMeasureRef: React.RefObject<HTMLSpanElement | null>;
}) {
  const [pageHidden, setPageHidden] = useState(() => (typeof document !== "undefined" ? document.hidden === true : false));
  const targetPresentation = useMemo(() => summarizeActivitySteps(steps, running, { preferActiveTool }), [steps, running, preferActiveTool]);
  const [displayState, setDisplayState] = useState<ActivityDisplayState>(() =>
    activityGroupCacheApi.initCommandState(groupId, blockId, targetPresentation, nowTimestampMs(), pausedForApproval),
  );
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

  const clearCrossfadeTimers = () => {
    if (crossfadeTimerRef.current !== null) {
      clearTimeout(crossfadeTimerRef.current);
      crossfadeTimerRef.current = null;
    }
    if (crossfadeRafRef.current !== null && typeof cancelAnimationFrame === "function") {
      cancelAnimationFrame(crossfadeRafRef.current);
      crossfadeRafRef.current = null;
    }
  };

  useEffect(
    () => () => {
      if (dwellTimerRef.current !== null) clearTimeout(dwellTimerRef.current);
      displayStateRef.current = activityGroupCacheApi.flushOnUnmount(groupId, blockId, displayStateRef.current, nowTimestampMs());
      clearCrossfadeTimers();
    },
    [blockId, groupId],
  );

  useEffect(() => {
    const triggerCrossfade = (prevText: string | undefined, crossfadeMs: number) => {
      clearCrossfadeTimers();
      if (crossfadeMs <= 0 || !prevText) {
        setExitingGhost(null);
        setEnteringActive(false);
        return;
      }
      const measuredWidth = titleMeasureRef.current ? Math.ceil(titleMeasureRef.current.getBoundingClientRect().width) : null;
      // 首帧以 opacity-100（fading: false）挂载离场幽灵节点，下一动画帧切至 opacity-0，确保真实触发 ACTIVITY_EXIT_MS 交叉淡出
      setExitingGhost({ text: prevText, widthPx: measuredWidth && measuredWidth > 0 ? measuredWidth : null, fading: false });
      setEnteringActive(true);
      const finishEnter = () => {
        crossfadeRafRef.current = null;
        setExitingGhost(prev => (prev ? { ...prev, fading: true } : null));
        setEnteringActive(false);
      };
      if (typeof requestAnimationFrame === "function") crossfadeRafRef.current = requestAnimationFrame(finishEnter);
      else finishEnter();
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
    activityGroupCacheApi.persistCommandState(groupId, blockId, transition.nextState);
    setDisplayState(transition.nextState);

    if (transition.action === "commit-crossfade") {
      triggerCrossfade(prevCommittedText, transition.crossfadeMs);
      return;
    }
    if (transition.action === "commit-immediate" || transition.action === "commit-inline") {
      clearCrossfadeTimers();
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
        activityGroupCacheApi.persistCommandState(groupId, blockId, flushed.nextState);
        setDisplayState(flushed.nextState);
        if (flushed.action === "commit-crossfade") {
          triggerCrossfade(beforeFlushText, flushed.crossfadeMs);
        }
      }, transition.waitMs);
    }
  }, [blockId, groupId, targetPresentation, reducedMotion, pageHidden, pausedForApproval, titleMeasureRef]);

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

interface CommandGroupBlockProps {
  readonly groupId: string;
  readonly blockId: string;
  readonly steps: readonly ActivityStepItem[];
  readonly running: boolean;
  readonly preferActiveTool?: boolean;
  readonly historyLoad?: ActivityHistoryLoadMeta | null;
  readonly onLoadTurnHistory?: (turnId: string, cursor: string) => void | Promise<void>;
  readonly defaultOpen: boolean;
  readonly pausedForApproval: boolean;
  readonly reducedMotion: boolean;
  readonly onToggle?: (open: boolean) => void;
  readonly handlers: ActivityStepHandlers;
}

/** 第 2 层过程步级分组折叠容器（<details class="command-group">，保留 420ms/320ms/180ms 节流与 T-D6 选区边界）。 */
function CommandGroupBlock({
  groupId,
  blockId,
  steps,
  running,
  preferActiveTool = false,
  historyLoad = null,
  onLoadTurnHistory,
  defaultOpen,
  pausedForApproval,
  reducedMotion,
  onToggle,
  handlers,
}: CommandGroupBlockProps) {
  const [open, setOpen] = useState(() => defaultOpen || readActivityGroupUiCache(groupId)?.openCommandGroups.has(blockId) === true);
  const titleMeasureRef = useRef<HTMLSpanElement | null>(null);
  const { committed, exitingGhost, enteringActive } = useActivitySmoothedDisplay({
    groupId,
    blockId,
    steps,
    running,
    preferActiveTool,
    pausedForApproval,
    reducedMotion,
    titleMeasureRef,
  });
  const {
    isHistoryOnly,
    presentation: displayPresentation,
    ariaLabel: summaryAriaLabel,
  } = resolveCommandGroupHistoryPresentation(committed, steps.length, Boolean(historyLoad));
  const crossfadeDurationMs = resolveActivityCrossfadeMs(reducedMotion);
  const exitDurationMs = reducedMotion ? 0 : ACTIVITY_EXIT_MS;

  return (
    <details
      open={open}
      aria-busy={displayPresentation.active ? "true" : "false"}
      data-running={displayPresentation.active ? "true" : "false"}
      data-thinking={displayPresentation.thinking ? "true" : "false"}
      data-reduced-motion={reducedMotion ? "true" : "false"}
      className={cn(
        "command-group min-w-0 mt-[2px] mb-2 text-muted [overflow-x:clip]",
        displayPresentation.active && "running",
        displayPresentation.thinking && "thinking-group",
      )}
    >
      {/* 用户要求减少会话正文鼠标悬停时弹出的冗余浏览器默认 title，过程/思考汇总行仅保留 aria-label。（LP-0616 / LP-0620 按 6072e9be6 恢复） */}
      <summary
        aria-label={summaryAriaLabel}
        onClick={event => {
          event.preventDefault();
          const next = !open;
          const cache = readActivityGroupUiCache(groupId, true)!;
          if (next) cache.openCommandGroups.add(blockId);
          else cache.openCommandGroups.delete(blockId);
          setOpen(next);
          // 按 6072e9be6 恢复（LP-0616）：旧位置 assets/harness/features/messages/activity.js:324-330；
          // 展开携带 historyLoad 的过程分组时触发补载较早过程记录，收起时卸载面板子节点；副作用放于事件处理外层防重复触发。
          if (next && historyLoad) {
            void onLoadTurnHistory?.(historyLoad.turnId, historyLoad.cursor);
          }
          onToggle?.(next);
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
          <CommandGroupStateIcon name={TOOL_PRESENTATION_ICON_MAP[displayPresentation.icon]} reducedMotion={reducedMotion} />
        </span>

        <span className="command-group-title-stage relative flex min-w-0 items-center overflow-hidden">
          {exitingGhost && !isHistoryOnly ? (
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
              enteringActive && !isHistoryOnly ? "opacity-0" : "opacity-100",
              // 运行中标题使用 working-label 文字流光（6072e9be6 activity.js:143），底色 var(--muted)，减少动态效果时由样式回退为继承色。
              displayPresentation.active ? "working-label" : "text-inherit",
            )}
          >
            {displayPresentation.text}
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
          {historyLoad ? (
            <button
              type="button"
              data-history-page="older"
              data-turn-id={historyLoad.turnId}
              onClick={() => void onLoadTurnHistory?.(historyLoad.turnId, historyLoad.cursor)}
              className="history-load elves-focus-ring mb-1 w-fit cursor-pointer rounded-[6px] border border-line bg-transparent px-2.5 py-1 text-[length:var(--control-font-size-sm,12px)] text-muted select-none hover:bg-hover hover:text-fg"
            >
              加载更早的过程记录
            </button>
          ) : null}
          {steps.length === 0 ? (
            historyLoad ? null : (
              <div className="py-1 text-muted">暂无详细步骤记录</div>
            )
          ) : (
            steps.map(step => <ActivityStepItemDetails key={step.id} groupId={groupId} step={step} handlers={handlers} />)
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
  activityKey,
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
  compacting = false,
  deferWorkingBelow = false,
  historyLoad = null,
  onLoadTurnHistory,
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
  const bodyRef = useRef<HTMLDivElement | null>(null);
  const prevOuterOpenRef = useRef(outerOpen);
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
  const locked = pausedForApproval || compacting;
  const durationLabel = formatActivityDuration(effectiveDurationMs, running);
  // 按 v0.1.3 基线还原（UIP-0126 / activity-state.js:103-119）：有耗时时直接展示「用时 X分Y秒 / 已处理 X秒」，无耗时统一展示「活动」（桌面与手机共用）。
  const outerTitle = summaryLabel || durationLabel || "活动";
  const effectiveWorkCount = workCount ?? (entries ? entries.length : steps.length);
  const summaryAriaLabel = `${outerTitle}${effectiveWorkCount > 0 ? `，${effectiveWorkCount} 条记录` : ""}${running ? "，仍在处理" : ""}`;
  const effectiveWorking = running && !locked;

  useLayoutEffect(() => {
    const wasOpen = prevOuterOpenRef.current;
    prevOuterOpenRef.current = outerOpen;
    activityGroupCacheApi.syncLifecycle(
      groupId,
      bodyRef.current,
      wasOpen,
      outerOpen,
      locked,
      reducedMotion,
      renderBlocks,
      nowTimestampMs(),
      historyLoad,
      onLoadTurnHistory,
    );
  }, [groupId, historyLoad, locked, onLoadTurnHistory, outerOpen, reducedMotion, renderBlocks]);

  const handleBodyScrollCapture = (event: UIEvent<HTMLDivElement>) => {
    const target = event.target;
    if (target instanceof HTMLElement && target.classList.contains("tool-output")) {
      captureTrackedToolScrollers(bodyRef.current, groupId, false);
    }
  };

  const stepHandlers: ActivityStepHandlers = { onOpenFileLink, onCopyCode, onHydrateToolOutput, onOpenMediaImage };
  let pendingHistoryLoad: ActivityHistoryLoadMeta | null = historyLoad;
  const renderCommandGroup = (
    blockId: string,
    blockSteps: readonly ActivityStepItem[],
    blockRunning: boolean,
    attachedHistory: ActivityHistoryLoadMeta | null,
    preferActiveTool = false,
  ) => (
    <CommandGroupBlock
      key={blockId}
      groupId={groupId}
      blockId={blockId}
      steps={blockSteps}
      running={blockRunning}
      preferActiveTool={preferActiveTool}
      historyLoad={attachedHistory}
      onLoadTurnHistory={onLoadTurnHistory}
      defaultOpen={defaultOpen}
      pausedForApproval={locked}
      reducedMotion={reducedMotion}
      onToggle={onToggleOpen}
      handlers={stepHandlers}
    />
  );

  return (
    <details
      open={outerOpen}
      data-activity-group-id={groupId}
      data-activity-key={activityKey || groupId}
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
            if (!next) {
              captureTrackedToolScrollers(bodyRef.current, groupId, true);
            }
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
      <div ref={bodyRef} onScrollCapture={handleBodyScrollCapture} className={cn("activity-body min-w-0", showSummary ? "pt-2" : "pt-0")}>
        {outerOpen ? (
          renderBlocks.length === 0 ? (
            historyLoad ? (
              renderCommandGroup("history", [], false, historyLoad)
            ) : effectiveWorking && !deferWorkingBelow ? (
              <div
                role="status"
                className="thinking-status working-label flex min-h-[26px] max-[760px]:min-h-[32px] [@media(hover:none)]:min-h-[32px] items-center text-muted"
              >
                正在思考
              </div>
            ) : deferWorkingBelow ? null : (
              renderCommandGroup("empty", [], false, null)
            )
          ) : (
            (() => {
              const renderedBlocks = renderBlocks.map((block, idx) => {
                if (block.kind === "extra") {
                  return <Fragment key={block.id}>{renderExtraEntry?.(block.entry) ?? null}</Fragment>;
                }
                if (block.kind === "image-view-group") {
                  return <ImageViewGroupBlock key={block.id} steps={block.steps} onOpenMediaImage={onOpenMediaImage} onCopyImageStatus={onCopyImageStatus} />;
                }
                if (block.kind === "skill-read") {
                  return <SkillReadRow key={block.id} id={block.step.id} title={block.step.title} status={block.step.status} />;
                }
                const blockRunning = resolveCommandGroupBlockRunning(block.steps, effectiveWorking, deferWorkingBelow, idx === renderBlocks.length - 1);
                const attachedHistory = pendingHistoryLoad;
                pendingHistoryLoad = null;
                return renderCommandGroup(block.id, block.steps, blockRunning, attachedHistory, deferWorkingBelow);
              });
              if (pendingHistoryLoad) {
                renderedBlocks.unshift(renderCommandGroup("history", [], false, pendingHistoryLoad));
              }
              return renderedBlocks;
            })()
          )
        ) : null}
      </div>
    </details>
  );
}
