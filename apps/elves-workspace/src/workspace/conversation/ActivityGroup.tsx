import { Icon, cn } from "@elves/ui";
import { Fragment, type UIEvent, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { formatDurationMs } from "../../../../../assets/harness/format.js";
import { resolveHistoryLoadButtonState } from "../../engines/virtual/VirtualizedTranscript";
import { useThemeStore } from "../../stores/themeStore";
import {
  activityGroupCacheApi,
  captureTrackedToolScrollers,
  readActivityGroupUiCache,
  restoreTrackedToolScrollers,
  splitMixedActivityBlocks,
} from "../workspaceViewProjectors";
import { type ActivityStepHandlers, ActivityStepItemDetails } from "./ActivityStepItemDetails";
import type { ActivityGroupProps, ActivityHistoryLoadMeta } from "./conversationPaneTypes";
import { ImageViewGroupBlock } from "./ConversationPaneHelpers";
import { SkillReadRow } from "./ToolOutputViews";
import {
  ACTIVITY_EXIT_MS,
  type ActivityDisplayState,
  type ActivityStepItem,
  computeActivityDisplayTransition,
  flushPendingActivityTransition,
  resolveActivityCrossfadeMs,
  summarizeActivitySteps,
} from "./conversationModel";
import {
  type ActivitySmoothedDisplayOptions,
  type ActivityStepKind,
  type ExitingTitleGhost,
  nowTimestampMs,
  resolveActivityExitingTitleWidthPx,
  resolveCommandGroupBlockRunning,
  resolveCommandGroupHistoryPresentation,
  shouldResetActivityDwellTimer,
} from "./activityStreamModel";
import { parseActivityTitleEmphasis } from "./activityTitleEmphasis";
import { ActivityFoldChevron, CommandGroupStateIcon, TOOL_PRESENTATION_ICON_MAP } from "./MessageItemViews";

export {
  clearActivityGroupUiStateForTest,
  convergeActivityGroupOnLock,
  flushActivityGroupPendingTransitions,
  readActivityGroupUiCache,
} from "../workspaceViewProjectors";
export type { ActivityGroupProps, ActivityHistoryLoadMeta };

// 用户要求会话活动耗时从 1 秒开始显示，并通过统一耗时工具显式使用中文格式（如“已处理 3分35秒”“用时 1秒”）；（LP-0615 按 6072e9be6 恢复）
function formatActivityDuration(durationMs: number | null | undefined, running: boolean): string {
  if (typeof durationMs !== "number" || !Number.isFinite(durationMs) || durationMs < 0) return "";
  const formatted = formatDurationMs(durationMs, { precision: "seconds", minSeconds: 1, locale: "zh", fallback: "" });
  return formatted ? `${running ? "已处理" : "用时"} ${formatted}` : "";
}

// 用户要求（2026-12-22）：思考摘要行避免引入完整 Markdown 引擎，仅在 reasoning 摘要上轻量渲染成对 `*` / `**` / `***` 强调。
function renderActivityGroupTitle(text: string, kind: ActivityStepKind | undefined) {
  if (kind !== "reasoning" || !text.includes("*")) return text;
  return parseActivityTitleEmphasis(text).map((run, index) => {
    if (run.kind === "strong-em") {
      return (
        <strong key={index} className="font-semibold">
          <em className="italic">{run.text}</em>
        </strong>
      );
    }
    if (run.kind === "strong") {
      return (
        <strong key={index} className="font-semibold">
          {run.text}
        </strong>
      );
    }
    if (run.kind === "em") {
      return (
        <em key={index} className="italic">
          {run.text}
        </em>
      );
    }
    return run.text;
  });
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
  groupRef,
}: ActivitySmoothedDisplayOptions) {
  const [pageHidden, setPageHidden] = useState(() => (typeof document !== "undefined" ? document.hidden === true : false));
  const targetPresentation = useMemo(() => summarizeActivitySteps(steps, running, { preferActiveTool }), [steps, running, preferActiveTool]);
  const [displayState, setDisplayState] = useState<ActivityDisplayState>(() =>
    activityGroupCacheApi.initCommandState(groupId, blockId, targetPresentation, nowTimestampMs(), pausedForApproval),
  );
  const [exitingGhost, setExitingGhost] = useState<ExitingTitleGhost | null>(null);
  const [enteringActive, setEnteringActive] = useState(false);

  const displayStateRef = useRef(displayState);
  const dwellTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pendingDueAtRef = useRef(0);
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

  const clearDwellTimer = () => {
    if (dwellTimerRef.current !== null) {
      clearTimeout(dwellTimerRef.current);
      dwellTimerRef.current = null;
    }
    pendingDueAtRef.current = 0;
  };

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
      clearDwellTimer();
      displayStateRef.current = activityGroupCacheApi.flushOnUnmount(groupId, blockId, displayStateRef.current, nowTimestampMs());
      clearCrossfadeTimers();
    },
    [blockId, groupId],
  );

  useEffect(() => {
    const triggerCrossfade = (prevText: string | undefined, prevKind: ActivityStepKind | undefined, crossfadeMs: number) => {
      clearCrossfadeTimers();
      if (crossfadeMs <= 0 || !prevText) {
        setExitingGhost(null);
        setEnteringActive(false);
        return;
      }
      const rawWidth = titleMeasureRef.current ? titleMeasureRef.current.getBoundingClientRect().width : 0;
      const groupWidth = groupRef?.current ? groupRef.current.getBoundingClientRect().width : 0;
      const widthPx = resolveActivityExitingTitleWidthPx(rawWidth, groupWidth);
      // 首帧以 opacity-100（fading: false）挂载离场幽灵节点，下一动画帧切至 opacity-0，确保真实触发 ACTIVITY_EXIT_MS 交叉淡出
      setExitingGhost({ text: prevText, kind: prevKind, widthPx, fading: false });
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

    const prevCommitted = displayStateRef.current.committed;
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

    if (transition.action === "schedule-wait" && transition.waitMs > 0) {
      // 对齐 6072e9be6 activity.js:249：到期差值 <=10ms 时复用原定时器做尾帧合并，避免高频重渲染重建定时器。
      const desiredDueAt = transition.nextState.pendingDueAtMs;
      if (shouldResetActivityDwellTimer(dwellTimerRef.current !== null, pendingDueAtRef.current, desiredDueAt)) {
        clearDwellTimer();
        pendingDueAtRef.current = desiredDueAt;
        dwellTimerRef.current = setTimeout(() => {
          dwellTimerRef.current = null;
          pendingDueAtRef.current = 0;
          const beforeFlush = displayStateRef.current.committed;
          const flushed = flushPendingActivityTransition(displayStateRef.current, nowTimestampMs(), reducedMotion);
          displayStateRef.current = flushed.nextState;
          activityGroupCacheApi.persistCommandState(groupId, blockId, flushed.nextState);
          setDisplayState(flushed.nextState);
          if (flushed.action === "commit-crossfade") {
            triggerCrossfade(beforeFlush?.text, beforeFlush?.kind, flushed.crossfadeMs);
          }
        }, transition.waitMs);
      }
      return;
    }

    clearDwellTimer();
    setDisplayState(transition.nextState);

    if (transition.action === "commit-crossfade") {
      triggerCrossfade(prevCommitted?.text, prevCommitted?.kind, transition.crossfadeMs);
      return;
    }
    if (transition.action === "commit-immediate" || transition.action === "commit-inline") {
      clearCrossfadeTimers();
      setExitingGhost(null);
      setEnteringActive(false);
    }
  }, [blockId, groupId, targetPresentation, reducedMotion, pageHidden, pausedForApproval, titleMeasureRef, groupRef]);

  return { committed: displayState.committed ?? targetPresentation, exitingGhost, enteringActive };
}

interface CommandGroupBlockProps {
  readonly groupId: string;
  readonly blockId: string;
  readonly steps: readonly ActivityStepItem[];
  readonly running: boolean;
  readonly preferActiveTool?: boolean;
  readonly historyLoad?: ActivityHistoryLoadMeta | null;
  readonly anyHistoryLoading?: boolean;
  readonly isLoadingOlder?: boolean;
  readonly loadingTurnId?: string;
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
  anyHistoryLoading = false,
  isLoadingOlder = false,
  loadingTurnId = "",
  onLoadTurnHistory,
  defaultOpen,
  pausedForApproval,
  reducedMotion,
  onToggle,
  handlers,
}: CommandGroupBlockProps) {
  const [open, setOpen] = useState(() => defaultOpen || readActivityGroupUiCache(groupId)?.openCommandGroups.has(blockId) === true);
  const groupRef = useRef<HTMLDetailsElement | null>(null);
  const panelRef = useRef<HTMLDivElement | null>(null);
  const prevOpenRef = useRef(open);
  const titleMeasureRef = useRef<HTMLSpanElement | null>(null);
  useLayoutEffect(() => {
    const wasOpen = prevOpenRef.current;
    prevOpenRef.current = open;
    // 按 6072e9be6 恢复（LP-0617）：第 2 层命令组重新展开时恢复面板内已记录的 .tool-output 滚动位。
    if (open && !wasOpen) {
      restoreTrackedToolScrollers(panelRef.current, groupId);
    }
  }, [groupId, open]);
  const { committed, exitingGhost, enteringActive } = useActivitySmoothedDisplay({
    groupId,
    blockId,
    steps,
    running,
    preferActiveTool,
    pausedForApproval,
    reducedMotion,
    titleMeasureRef,
    groupRef,
  });
  const {
    isHistoryOnly,
    presentation: displayPresentation,
    ariaLabel: summaryAriaLabel,
  } = resolveCommandGroupHistoryPresentation(committed, steps.length, Boolean(historyLoad));
  const crossfadeDurationMs = resolveActivityCrossfadeMs(reducedMotion);
  const exitDurationMs = reducedMotion ? 0 : ACTIVITY_EXIT_MS;
  const historyLoadBtnState = historyLoad
    ? resolveHistoryLoadButtonState(
        { label: "加载更早的过程记录", historyPage: "older", turnId: historyLoad.turnId },
        { loading: anyHistoryLoading, loadingOlder: isLoadingOlder, loadingTurnId },
      )
    : null;

  return (
    <details
      ref={groupRef}
      open={open}
      aria-busy={displayPresentation.active ? "true" : "false"}
      data-running={displayPresentation.active ? "true" : "false"}
      data-thinking={displayPresentation.thinking ? "true" : "false"}
      data-reduced-motion={reducedMotion ? "true" : "false"}
      data-activity-item-ids={
        steps
          .map(step => step.id)
          .filter(Boolean)
          .join(" ") || undefined
      }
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
          if (!next) {
            // 按 6072e9be6 恢复（LP-0617）：命令组收起卸载面板前立即读取并保存内部 .tool-output 当前 scrollTop，
            // 防止未触发异步 scroll 事件或面板卸载导致展开后滚动位归零。
            captureTrackedToolScrollers(panelRef.current, groupId, true);
          }
          const cache = readActivityGroupUiCache(groupId, true)!;
          if (next) cache.openCommandGroups.add(blockId);
          else cache.openCommandGroups.delete(blockId);
          setOpen(next);
          // 按 6072e9be6 恢复（LP-0616 / LP-0559）：仅在空步骤占位行（steps.length === 0）展开时自动补载较早过程记录；
          // 含实际步骤的活动组内部已提供手动「加载更早的过程记录」按钮，展开时不得抢先自动请求锁死顶部「加载更早的消息」按钮。
          if (next && historyLoad && steps.length === 0) {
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
              {renderActivityGroupTitle(exitingGhost.text, exitingGhost.kind)}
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
            {renderActivityGroupTitle(displayPresentation.text, displayPresentation.kind)}
          </span>
        </span>

        {/* 对齐 6072e9be6 conversation.css:664：命令组折叠箭头固定 12px，紧随标题右侧 6px。 */}
        <ActivityFoldChevron open={open} withOpacity className="command-group-chevron opacity-70" />
      </summary>

      {open ? (
        <div
          ref={panelRef}
          data-role="activity-group-panel"
          // 用户确认（2026-12-18）：工具展开子项列表左缩进 22px（对齐第 2 层 16px 图标 + 6px 间距的标题文字左缘），无层级参考竖线；
          // 第 3 层展开卡片 .tool-body 二级缩进统一保持 0px（桌面与手机共用）。
          className="command-group-panel mt-[2px] mb-[6px] flex min-w-0 flex-col py-0 pr-0 pl-[22px] text-[1rem] select-text"
        >
          {historyLoad && historyLoadBtnState ? (
            /* 按 6072e9be6 恢复（LP-0559）：轮次断层加载按钮仅留 aria-label 无冗余 title，加载期间同步禁用并按目标 turnId 切换「加载中…」。 */
            <button
              type="button"
              data-history-page="older"
              data-turn-id={historyLoad.turnId}
              aria-label={historyLoadBtnState.ariaLabel}
              disabled={historyLoadBtnState.disabled}
              onClick={() => void onLoadTurnHistory?.(historyLoad.turnId, historyLoad.cursor)}
              // 用户要求（2026-12-21）：去除「加载更早」按钮 hover 视觉变化，仅保留光标与焦点/禁用态。
              className="history-load elves-focus-ring mb-1 w-fit cursor-pointer rounded-[6px] border border-line bg-transparent px-2.5 py-1 text-[length:var(--control-font-size-sm,12px)] text-muted select-none disabled:cursor-not-allowed disabled:opacity-55"
            >
              {historyLoadBtnState.text}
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
  reserveTrailingWorkSlot = false,
  historyLoad = null,
  anyHistoryLoading = false,
  isLoadingOlder = false,
  loadingTurnId = "",
  onLoadTurnHistory,
  onToggleOpen,
  onToggleDetailOpen,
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

  const detailToggleHandler = onToggleDetailOpen ?? onToggleOpen;
  const stepHandlers: ActivityStepHandlers = { onOpenFileLink, onCopyCode, onHydrateToolOutput, onOpenMediaImage, onToggleStep: detailToggleHandler };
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
      running={blockRunning && !locked}
      preferActiveTool={preferActiveTool}
      historyLoad={attachedHistory}
      anyHistoryLoading={anyHistoryLoading}
      isLoadingOlder={isLoadingOlder}
      loadingTurnId={loadingTurnId}
      onLoadTurnHistory={onLoadTurnHistory}
      defaultOpen={defaultOpen}
      pausedForApproval={locked}
      reducedMotion={reducedMotion}
      onToggle={detailToggleHandler}
      handlers={stepHandlers}
    />
  );

  const allActivityItemIds = useMemo(() => {
    const ids: string[] = [];
    for (const s of steps) {
      if (s?.id) ids.push(s.id);
    }
    if (entries) {
      for (const entry of entries) {
        const entryId = entry.kind === "step" ? entry.step?.id : entry.id;
        if (entryId) ids.push(entryId);
      }
    }
    return ids.join(" ");
  }, [entries, steps]);

  return (
    <details
      open={outerOpen}
      data-activity-group-id={groupId}
      data-activity-key={activityKey || groupId}
      data-activity-item-ids={allActivityItemIds || undefined}
      /* 按 6072e9be6 恢复（LP-0240）：压缩锁或审批锁生效时收敛外层活动组为静止态，不保留运行中/转圈标识。 */
      data-running={effectiveWorking ? "true" : "false"}
      aria-busy={effectiveWorking || undefined}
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
              const lastBlock = renderBlocks.at(-1);
              if (effectiveWorking && !deferWorkingBelow && reserveTrailingWorkSlot && lastBlock && lastBlock.kind !== "command-group") {
                // UI-018：运行中活动组以过程说明等非工具块收尾时，按 1:1 高度预留尾部工作行槽位，
                // 避免下一段“正在思考”/工具汇总到达瞬间触发高度突增把上方正文向上顶跳。
                renderedBlocks.push(
                  <div
                    key="trailing-work-slot"
                    aria-hidden="true"
                    data-trailing-work-slot="true"
                    className="pointer-events-none select-none mt-[2px] mb-2 min-h-[26px] max-[760px]:min-h-[32px] [@media(hover:none)]:min-h-[32px] py-[3px] text-[1rem] leading-[1.4]"
                  >
                    {"\u00A0"}
                  </div>,
                );
              }
              return renderedBlocks;
            })()
          )
        ) : null}
      </div>
    </details>
  );
}
