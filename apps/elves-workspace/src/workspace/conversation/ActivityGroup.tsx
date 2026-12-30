import { Icon, cn } from "@elves/ui";
import { Fragment, type CSSProperties, type UIEvent, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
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
import { type ActivityStepItem } from "./conversationModel";
import { type ActivityStepKind, nowTimestampMs, resolveCommandGroupBlockRunning, resolveCommandGroupHistoryPresentation } from "./activityStreamModel";
import { parseActivityTitleEmphasis } from "./activityTitleEmphasis";
import { ActivityFoldChevron, CommandGroupStateIcon, TOOL_PRESENTATION_ICON_MAP } from "./MessageItemViews";
import { useActivitySmoothedDisplay } from "./useActivitySmoothedDisplay";

export {
  clearActivityGroupUiStateForTest,
  convergeActivityGroupOnLock,
  flushActivityGroupPendingTransitions,
  readActivityGroupUiCache,
} from "../workspaceViewProjectors";
export type { ActivityGroupProps, ActivityHistoryLoadMeta };

// 用户要求会话活动耗时统一从「已处理 1秒」开始显示（去掉「活动」过渡文案），并通过统一耗时工具显式使用中文格式（如“已处理 3分35秒”“用时 1秒”）。
function formatActivityDuration(durationMs: number | null | undefined, running: boolean): string {
  const safeMs = typeof durationMs === "number" && Number.isFinite(durationMs) && durationMs >= 0 ? durationMs : 0;
  const formatted = formatDurationMs(safeMs, { precision: "seconds", minSeconds: 1, locale: "zh", fallback: "1秒" });
  return `${running ? "已处理" : "用时"} ${formatted || "1秒"}`;
}

/** 等待首条过程步骤或首个可见正文字符到达期间的同构思考行（与 CommandGroupBlock 共享 16px 图标 + 6px 间距双列网格，实现零横纵位移）。 */
export function PendingThinkingCommandRow({ reducedMotion }: { readonly reducedMotion: boolean }) {
  return (
    <div
      data-running="true"
      data-thinking="true"
      data-reduced-motion={reducedMotion ? "true" : "false"}
      className="command-group running thinking-group mt-[2px] mb-2 min-w-0 text-muted [overflow-x:clip]"
    >
      <div className="command-group-summary grid w-fit max-w-full min-w-0 min-h-[26px] max-[760px]:min-h-[32px] [@media(hover:none)]:min-h-[32px] grid-cols-[16px_minmax(0,1fr)] items-center gap-1.5 rounded-[6px] px-0 py-[3px] text-left text-[1rem] leading-[1.4] text-inherit select-none [-webkit-user-select:none]">
        <span
          className="command-group-state relative grid h-4 w-4 shrink-0 place-items-center text-muted [&>*]:col-start-1 [&>*]:row-start-1"
          aria-hidden="true"
        >
          <CommandGroupStateIcon name={TOOL_PRESENTATION_ICON_MAP.thinking} reducedMotion={reducedMotion} />
        </span>
        <span className="command-group-title-stage relative grid min-w-0 flex-1 items-center overflow-hidden">
          <span className="command-group-title-unit col-start-1 row-start-1 inline-flex w-fit max-w-full min-w-0 items-center gap-1.5">
            <span
              role="status"
              aria-live="polite"
              className="thinking-status command-group-title working-label block min-w-0 flex-[0_1_auto] truncate font-normal"
            >
              正在思考
            </span>
          </span>
        </span>
      </div>
    </div>
  );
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

/** 第 2 层过程步级分组折叠容器（<details class="command-group">，840ms 锁定跳过中间态与 N1-D 840ms 档柔边扫换）。 */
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
  const isHistoryPlaceholder = steps.length === 0 && Boolean(historyLoad);
  const { committed, exitingGhost, titleSeq, enteringActive, completeCrossfadeSeq, completeExitingGhostSeq } = useActivitySmoothedDisplay({
    groupId,
    blockId,
    steps,
    running,
    preferActiveTool,
    pausedForApproval,
    reducedMotion,
    isHistoryOnly: isHistoryPlaceholder,
    titleMeasureRef,
    groupRef,
  });
  const {
    isHistoryOnly,
    presentation: displayPresentation,
    ariaLabel: summaryAriaLabel,
  } = resolveCommandGroupHistoryPresentation(committed, steps.length, Boolean(historyLoad));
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
          // 对齐 6072e9be6 conversation.css:615-616 & 按 v0.1.3 基线还原（UIP-0150 手机连带、UIP-0164 手机连带）：桌面保持 width:fit-content 三列网格，触屏 hover:none 与 <=760px 均保证 32px 最小点击高度并启用 touch-action: manipulation。
          // 用户要求（2026-12-23）：仅手机端由 workspace-app.css 扩展为 width:100%（16px minmax(0, max-content) 12px），使同行空白区域均可点击展开/收起工具；PC 与桌面窄窗（[data-mobile-nav="false"]）保持 w-fit。
          // 用户要求（2026-12-23）：移除悬停提亮（hover:text-fg）与按压降透（active:opacity-75），避免点击过程分组时出现高亮或闪烁（与第 3 层 ActivityStepItemDetails 保持一致）；保留手型光标、展开/收起箭头状态切换与键盘焦点 1px 内描边（elves-focus-ring）。
          "command-group-summary elves-focus-ring grid w-fit max-w-full min-w-0 min-h-[26px] max-[760px]:min-h-[32px] [@media(hover:none)]:min-h-[32px] grid-cols-[16px_minmax(0,1fr)] cursor-pointer list-none items-center gap-1.5 rounded-[6px] px-0 py-[3px] touch-manipulation",
          "text-left text-[1rem] leading-[1.4] text-inherit",
          "select-none [-webkit-user-select:none] [&::-webkit-details-marker]:hidden",
        )}
      >
        {/* 用户确认正文过程图标运行态微动效（6072e9be6 activity.js:105-135）：摘要行始终显示当前步骤的语义图标，运行中由
            motion-conversation.css 的 .command-group[data-running="true"] 规则让灯泡、终端光标、地球、技能卡等克制呼吸，结束态回归静态线框；
            不再用 12px 星轨彗星替代语义图标（星轨彗星只属于第 3 层工具明细的 .tool-state）。新旧图标叠放同一 16px 槽位交叉淡入淡出。 */}
        <span
          className="command-group-state relative grid h-4 w-4 shrink-0 place-items-center text-muted [&>*]:col-start-1 [&>*]:row-start-1"
          aria-hidden="true"
        >
          <CommandGroupStateIcon key={`${groupId}:${blockId}`} name={TOOL_PRESENTATION_ICON_MAP[displayPresentation.icon]} reducedMotion={reducedMotion} />
        </span>

        <span className="command-group-title-stage relative grid min-w-0 flex-1 items-center overflow-hidden">
          {exitingGhost && !isHistoryOnly ? (
            <span
              key={`exit-${exitingGhost.id}`}
              aria-hidden="true"
              data-exiting-seq={exitingGhost.id}
              data-exiting-from={exitingGhost.startOpacity}
              style={{ "--command-group-exit-from": String(exitingGhost.startOpacity) } as CSSProperties}
              className="command-group-title-unit is-exiting pointer-events-none absolute top-0 left-0 inline-flex w-fit max-w-full min-w-0 items-center gap-1.5"
              onAnimationEnd={event => {
                if (event.target !== event.currentTarget || event.animationName !== "command-group-wipe-out") return;
                completeExitingGhostSeq(exitingGhost.id);
              }}
            >
              <span
                className={cn("command-group-title block min-w-0 flex-[0_1_auto] truncate font-normal", exitingGhost.active ? "working-label" : "text-inherit")}
              >
                {renderActivityGroupTitle(exitingGhost.text, exitingGhost.kind)}
              </span>
              <ActivityFoldChevron open={open} withOpacity className="command-group-chevron shrink-0 opacity-70" />
            </span>
          ) : null}

          <span
            key={`unit-${titleSeq}`}
            className={cn(
              "command-group-title-unit col-start-1 row-start-1 inline-flex w-fit max-w-full min-w-0 items-center gap-1.5",
              enteringActive && !isHistoryOnly && "is-entering",
            )}
            onAnimationEnd={event => {
              if (!enteringActive || event.target !== event.currentTarget || event.animationName !== "command-group-wipe-in") return;
              completeCrossfadeSeq(titleSeq);
            }}
          >
            <span
              ref={titleMeasureRef}
              role="status"
              aria-live="polite"
              className={cn(
                "command-group-title block min-w-0 flex-[0_1_auto] truncate font-normal",
                // 运行中标题使用 working-label 文字流光（6072e9be6 activity.js:143），底色 var(--muted)，减少动态效果时由样式回退为继承色。
                displayPresentation.active ? "working-label" : "text-inherit",
              )}
            >
              {renderActivityGroupTitle(displayPresentation.text, displayPresentation.kind)}
            </span>
            {/* 用户要求（2026-12-23 N1-D 840ms 档）：折叠箭头不水平滑动，绑定在所属标题单元内随内容一体柔边出现或消失。 */}
            <ActivityFoldChevron open={open} withOpacity className="command-group-chevron shrink-0 opacity-70" />
          </span>
        </span>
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
 * 阶段 3.1：单向活动组展开/收起状态机。
 * 将 disclosure（展开/收起）与 running 计时文案解耦；同一 groupId 一旦自动收起即单向锁存 autoFolded，
 * 无用户点击时绝不因上游瞬态回退自动弹开（消除 open: true -> false -> true 布局扑动）。
 */
function useMonotonicActivityDisclosure(
  groupId: string,
  collapsible: boolean,
  showSummary: boolean,
  defaultOpen: boolean,
): {
  readonly canUserToggle: boolean;
  readonly outerOpen: boolean;
  readonly setUserOverride: (next: boolean) => void;
} {
  const effectiveCollapsible = collapsible && showSummary;
  const [disclosureState, setDisclosureState] = useState<{
    readonly groupId: string;
    readonly autoFolded: boolean;
    readonly userOverride: boolean | null;
  }>(() => ({
    groupId,
    autoFolded: effectiveCollapsible && !defaultOpen,
    userOverride: null,
  }));
  if (disclosureState.groupId !== groupId) {
    setDisclosureState({
      groupId,
      autoFolded: effectiveCollapsible && !defaultOpen,
      userOverride: null,
    });
  } else if (effectiveCollapsible && !defaultOpen && !disclosureState.autoFolded) {
    setDisclosureState({
      ...disclosureState,
      autoFolded: true,
    });
  }
  const activeAutoFolded =
    disclosureState.groupId === groupId ? disclosureState.autoFolded || (effectiveCollapsible && !defaultOpen) : effectiveCollapsible && !defaultOpen;
  const activeUserOverride = disclosureState.groupId === groupId ? disclosureState.userOverride : null;
  const canUserToggle = showSummary && (collapsible || activeAutoFolded);
  const outerOpen = activeUserOverride !== null ? activeUserOverride : !activeAutoFolded;
  const setUserOverride = (next: boolean) => {
    setDisclosureState(prev => ({
      groupId,
      autoFolded: prev.groupId === groupId ? prev.autoFolded : activeAutoFolded,
      userOverride: next,
    }));
  };
  return { canUserToggle, outerOpen, setUserOverride };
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
  ownsLiveTail = true,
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
  summaryOnly = false,
  paneActive = true,
  wrapScopePrefix,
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
  const { canUserToggle, outerOpen, setUserOverride } = useMonotonicActivityDisclosure(groupId, collapsible, showSummary, defaultOpen);
  const bodyRef = useRef<HTMLDivElement | null>(null);
  const prevOuterOpenRef = useRef(outerOpen);
  const validStartedAtMs = typeof startedAtMs === "number" && Number.isFinite(startedAtMs) && startedAtMs > 0 ? startedAtMs : null;
  const shouldTick = showSummary && running;
  const [tickState, setTickState] = useState<{ readonly fallbackStartedAtMs: number | null; readonly nowMs: number }>(() => {
    const now = Date.now();
    return {
      fallbackStartedAtMs: shouldTick ? (validStartedAtMs ?? now) : null,
      nowMs: now,
    };
  });
  useEffect(() => {
    if (!shouldTick) {
      setTickState(prev => (prev.fallbackStartedAtMs === null ? prev : { ...prev, fallbackStartedAtMs: null }));
      return undefined;
    }
    const now = Date.now();
    setTickState(prev => ({
      fallbackStartedAtMs: validStartedAtMs ?? prev.fallbackStartedAtMs ?? now,
      nowMs: now,
    }));
    const timer = setInterval(() => {
      if (typeof document === "undefined" || document.hidden !== true) {
        setTickState(prev => ({ ...prev, nowMs: Date.now() }));
      }
    }, 1000);
    return () => clearInterval(timer);
  }, [shouldTick, validStartedAtMs]);

  const resolvedStartedAtMs = validStartedAtMs ?? (shouldTick ? tickState.fallbackStartedAtMs : null);
  const effectiveDurationMs = shouldTick && resolvedStartedAtMs !== null ? Math.max(tickState.nowMs - resolvedStartedAtMs, 0) : durationMs;
  const renderBlocks = useMemo(() => splitMixedActivityBlocks(entries, steps), [entries, steps]);
  const locked = pausedForApproval || compacting;
  const durationLabel = formatActivityDuration(effectiveDurationMs, running);
  // 用户要求正式去掉「活动」过渡字样，全链路统一从「已处理 1秒 / 用时 1秒」起步（仅保留显式 summaryLabel 如 Claude 等待弹窗覆盖）。
  const outerTitle = summaryLabel || durationLabel;
  const effectiveWorkCount = workCount ?? (entries ? entries.length : steps.length);
  const summaryAriaLabel = `${outerTitle}${effectiveWorkCount > 0 ? `，${effectiveWorkCount} 条记录` : ""}${running ? "，仍在处理" : ""}`;
  const effectiveWorking = running && !locked;
  // 会话正文的上下间距只由相邻两块内容的种类决定，和在活动组里还是外面、是否在执行都无关（用户 12-27 要求）：
  //   摘要行→正文 30px，摘要行→步骤行 18px，步骤行→正文 14px，正文→步骤行 14px，步骤行→步骤行 8px。
  // 做法是留白只写在内容块自己身上（步骤行下 8px，正文上 6px、下 12px），展开着的活动组不再另加；收起或只有摘要行时，由摘要行负责下面的 16px。
  const firstBlock = renderBlocks[0];
  const startsWithText = firstBlock?.kind === "extra" && firstBlock.entry.kind === "commentary";
  const endsWithSummary = summaryOnly || !outerOpen;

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
  const stepHandlers: ActivityStepHandlers = {
    onOpenFileLink,
    onCopyCode,
    onHydrateToolOutput,
    onOpenMediaImage,
    paneActive,
    wrapScopePrefix,
    onToggleStep: detailToggleHandler,
  };
  const firstCommandGroupIdx = renderBlocks.findIndex(block => block.kind === "command-group");
  const renderCommandGroup = (
    blockId: string,
    blockSteps: readonly ActivityStepItem[],
    blockRunning: boolean,
    attachedHistory: ActivityHistoryLoadMeta | null,
    preferActiveTool = false,
  ) => (
    <CommandGroupBlock
      key={`${groupId}:${blockId}`}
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
        "activity-group min-w-0 text-[1rem] text-muted",
        !showSummary && startsWithText ? "mt-0" : "mt-2",
        endsWithSummary ? "mb-4" : "mb-0",
        canUserToggle && "collapsible",
        !showSummary && "activity-continuation",
        className,
      )}
    >
      <summary
        hidden={!showSummary}
        aria-hidden={!showSummary || undefined}
        aria-label={showSummary ? summaryAriaLabel : undefined}
        onClick={event => {
          event.preventDefault();
          if (!canUserToggle) return;
          const next = !outerOpen;
          if (!next) {
            captureTrackedToolScrollers(bodyRef.current, groupId, true);
          }
          setUserOverride(next);
          onToggleOpen?.(next);
        }}
        className={cn(
          // 用户要求（2026-12-25）：仅去除活动摘要行（如「用时 54秒 >」）下方的底边框横线，保持其余位置分隔线、宽度与留白不变。
          "activity-summary elves-focus-ring w-full max-w-full list-none items-center gap-2 text-[1rem] text-muted select-none [-webkit-user-select:none] [&::-webkit-details-marker]:hidden",
          "min-h-[28px] pt-1 pb-2 leading-[1.5]",
          // 用户要求滑动期间绝不误触「用时 42秒 >」等整行摘要的悬停高亮，且鼠标稳定悬停满 >= 300ms 才平滑提亮文字（移出 0ms 即时复位）。
          "transition-[color] duration-[150ms] ease-[ease] motion-reduce:transition-none",
          !showSummary ? "hidden" : "flex",
          canUserToggle
            ? "cursor-pointer [@media(hover:hover)_and_(pointer:fine)]:hover:text-fg touch-manipulation"
            : "uncollapsible is-placeholder cursor-default",
        )}
      >
        {showSummary ? (
          <>
            <span className="truncate font-normal tabular-nums">{outerTitle}</span>
            <ActivityFoldChevron
              open={outerOpen}
              withOpacity
              className={cn("activity-chevron duration-200", !canUserToggle && "pointer-events-none opacity-0")}
            />
          </>
        ) : null}
      </summary>

      {/* 按 v0.1.3 基线还原（UIP-0164、UIP-0127 / activity.js:375,428 & style.css:2193-2195）：
          始终保留块级 .activity-body 节点（收起态内容置空零渲染开销），续接组顶部零内边距（pt-0），常规组 pt-2（桌面与手机共用）。 */}
      <div
        ref={bodyRef}
        onScrollCapture={handleBodyScrollCapture}
        className={cn("activity-body min-w-0", !showSummary || summaryOnly ? "pt-0" : startsWithText ? "pt-4" : "pt-2")}
      >
        {outerOpen ? (
          renderBlocks.length === 0 ? (
            summaryOnly ? null : historyLoad ? (
              renderCommandGroup("history", [], false, historyLoad)
            ) : effectiveWorking && ownsLiveTail && !deferWorkingBelow ? (
              <PendingThinkingCommandRow reducedMotion={reducedMotion} />
            ) : deferWorkingBelow || !ownsLiveTail ? null : (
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
                // 对齐基线 6072e9be6 activity.js:484 与 Codex App ownsLiveHeader：
                // 只有位于整轮时间线最末尾段的最后一块（ownsLiveTail && idx === renderBlocks.length - 1）才允许在全部步骤完成后进入空窗「正在思考」。
                const blockRunning = resolveCommandGroupBlockRunning(
                  block.steps,
                  effectiveWorking,
                  deferWorkingBelow,
                  ownsLiveTail && idx === renderBlocks.length - 1,
                );
                const attachedHistory = idx === firstCommandGroupIdx ? historyLoad : null;
                return renderCommandGroup(block.id, block.steps, blockRunning, attachedHistory, deferWorkingBelow);
              });
              if (historyLoad && firstCommandGroupIdx < 0) {
                renderedBlocks.unshift(renderCommandGroup("history", [], false, historyLoad));
              }
              const lastBlock = renderBlocks.at(-1);
              if (effectiveWorking && ownsLiveTail && !deferWorkingBelow && reserveTrailingWorkSlot && lastBlock && lastBlock.kind !== "command-group") {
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
