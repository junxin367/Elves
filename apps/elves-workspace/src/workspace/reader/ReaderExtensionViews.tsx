import {
  Badge,
  Button,
  Icon,
  type IconName,
  Segmented,
  SkeletonBox,
  SkeletonLine,
  Spinner,
  StateBlock,
  StateStage,
  cn,
  copyText as copyClipboardText,
} from "@elves/ui";
import { type ReactNode, type RefObject, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { formatResponsiveDateTimeParts } from "../../../../../assets/harness/format.js";
import { SubagentAvatarIcon } from "../conversation/SubagentAvatarIcon";
import {
  applyTaskDetailScrollSync,
  buildReaderLauncherActions,
  buildTaskDetailTabOptions,
  createTaskDetailScrollMemory,
  formatSubagentsSummaryLabel,
  isOwnedVisibleRowEvent,
  resolveSubagentsViewState,
  resolveTaskDetailOutputCaption,
  resolveTaskDetailPollDelayMs,
  resolveTaskDetailViewState,
  resolveTaskRecordsViewState,
  resolveTaskStatusBadgeVariant,
  scheduleTaskDetailPoll,
} from "../runtime/readerController";
import { type ReaderTaskCapabilityOverrides, type ReaderTaskDescriptorInput, resolveReaderTaskViewActions } from "../workspaceViewProjectors";
import {
  computeLiveElapsedMs,
  formatSubagentStatusText,
  resolveInitialTaskDetailSubTab,
  resolveSideThreadStatusBadge,
  sortSubagentsByRecent,
} from "./changesModels";
import { formatDurationCompact } from "./readerModels";
import type { ReaderBackgroundTaskItem, ReaderLauncherCapabilities, ReaderSubagentItem, ReaderTab } from "./readerTypes";
import { MatchTickRail, TabSearchD1Layer, useReaderTabSearchHotkeys } from "./TabSearchMorphBar";
import { compileTabSearchRegex, useDomContainerSearch } from "./tabSearchEngine";
import { type TabSearchStoreHook, useScopedTabSearchEntry, useTabSearchStore } from "./tabSearchStore";

export { formatSubagentsSummaryLabel, resolveInitialTaskDetailSubTab };

/*
 * 工作区右侧面板新增 5 类扩展标签的内置声明式视图与宿主插槽桥接：
 * - launcher：新标签页 3×2 入口卡片（查看变更 / 浏览文件 / 创建侧边会话 / 子智能体 / 后台任务 / 终端[待接入]）；
 * - subagents：子智能体列表页（执行中/已完成分组 + 实时耗时 + 降级提示）；
 * - records：后台任务记录列表页；
 * - task：后台任务详情页（状态、耗时、锁宽停止任务按钮、退出码、输出/命令/结果摘要切换与自动换行复制）；
 * - side-creation：新建侧边会话状态页（创建中 / 结果未知解锁按钮）；
 * - side / subagent：声明式插槽渲染器（支持传入 renderSideSession / renderSubagent 嵌入 React ConversationPane 或过渡期容器）。
 */

export type LauncherActionId = "changes" | "files" | "side" | "subagents" | "records" | "terminal";

export interface LauncherTabViewProps {
  readonly capabilities?: ReaderLauncherCapabilities | null;
  readonly onChooseAction: (action: LauncherActionId) => void;
}

export function LauncherTabView({ capabilities, onChooseAction }: LauncherTabViewProps) {
  // 用户要求将原“任务记录”统一改名为“后台任务”，并在新标签页补充“子智能体”入口凑齐 3×2 网格（与会话菜单、标签名、手机页头保持一致）。
  const actions = buildReaderLauncherActions(capabilities);

  // 用户要求新标签页入口卡片使用容器查询（@container）随面板自身宽度而非视口切列（<=251px 1列 / 252~383px 2列 max-w:348px / >=384px 3列 max-w:528px）；
  // 整体水平居中、卡片内容左对齐，上下按 4/6 线居中展示（T-10 / features.css:608-621）。
  return (
    <div className="task-launcher @container flex min-h-0 flex-1 flex-col overflow-y-auto px-5" data-reader-view="launcher">
      <div className="grow-[4] shrink-0 basis-4" aria-hidden="true" />
      <div className="task-launcher-content mx-auto w-full max-w-[168px] shrink-0 @[252px]:max-w-[348px] @[384px]:max-w-[528px]">
        <h2 className="m-0 mb-3 text-[length:var(--menu-font-size,13px)] font-medium text-fg-secondary">打开</h2>
        <div className="task-launcher-grid grid grid-cols-1 gap-3 @[252px]:grid-cols-2 @[384px]:grid-cols-3">
          {actions.map(action => {
            const disabled = Boolean(action.reason);
            return (
              <button
                key={action.id}
                type="button"
                disabled={disabled}
                title={action.reason ? `${action.label}：${action.reason}` : action.label}
                onClick={() => {
                  if (!disabled) onChooseAction(action.id);
                }}
                className={cn(
                  "elves-focus-ring flex min-h-[68px] max-h-[108px] min-w-[120px] max-w-[168px] flex-col items-start justify-between gap-2 rounded-[8px] border border-line p-3 text-left",
                  "transition-colors duration-150",
                  disabled ? "cursor-not-allowed bg-transparent opacity-75" : "cursor-pointer bg-code hover:border-line-heavy hover:bg-hover",
                )}
              >
                <span className="flex w-full items-center justify-between gap-1">
                  <Icon name={action.icon} size={16} className={disabled ? "text-muted" : "text-fg"} />
                  {action.id === "terminal" ? <small className="text-[0.78571rem] font-normal text-muted">待接入</small> : null}
                </span>
                <span className="text-[length:var(--control-font-size-md,13px)] font-medium text-fg">{action.label}</span>
              </button>
            );
          })}
        </div>
      </div>
      <div className="grow-[6] shrink-0 basis-6" aria-hidden="true" />
    </div>
  );
}

/* ---------- 子智能体列表页（subagents） ---------- */

// 按 v0.1.3 基线还原（UIP-0360）：.subagent-list-row 保持 44px 行高、padding 9px 6px、仅底边框、background-color 150ms ease 过渡与精细指针悬停圆角，
// 手机 <=760px 同步还原为 min-height 46px 与 padding 10px 6px（style.css:3151-3153,3171）。
const SUBAGENT_LIST_ROW_CLASS =
  "subagent-list-row elves-focus-ring flex min-h-[44px] w-full min-w-0 items-center gap-2.5 border-0 [border-top-style:none] [border-right-style:none] [border-left-style:none] border-b border-b-line rounded-none bg-transparent px-1.5 py-[9px] text-left text-[length:var(--menu-font-size,13px)] leading-[1.4] text-fg cursor-pointer transition-[background-color] duration-[var(--duration-control-color,var(--duration-control,150ms))] ease-[ease] delay-0 motion-reduce:transition-none [@media(hover:hover)_and_(pointer:fine)]:hover:rounded-[6px] [@media(hover:hover)_and_(pointer:fine)]:hover:bg-hover focus-visible:rounded-[6px] max-[760px]:min-h-[46px] max-[760px]:py-[10px]";

// 定制要求（UIP-0359 / UIP-0363）：子智能体与后台任务列表保留页头名称、计数与刷新入口，页头底色（72% --bg，开启底图时 10px 模糊）、
// 1px 底边框与 52px 最小高度与还原后的文件/变更页头（UIP-0324 / UIP-0346，ReaderListViews.tsx:206）一致；
// 刷新按钮去掉外框，采用 32×32 无框透明图标按钮（border-width 0px、background transparent），对齐 UIP-0350。
const READER_EXTENSION_LIST_HEADER_CLASS =
  "session-tools-heading flex min-h-[52px] shrink-0 items-center justify-between gap-2 border-b border-line bg-[color-mix(in_srgb,var(--bg)_72%,transparent)] px-3 py-1.5 [[data-has-background=true]_&]:backdrop-blur-[10px]";
const READER_EXTENSION_REFRESH_BUTTON_CLASS = "session-tools-refresh h-8 w-8 min-h-8 min-w-8 shrink-0 border-0 bg-transparent text-fg";

export interface SubagentsListViewProps {
  readonly tab: ReaderTab;
  /** 移动端由 MobileReaderOverlay 独立渲染 48px 整页顶栏时隐藏内层 52px 页头，避免双页头与双刷新按钮叠加（UIP-0359 手机连带） */
  readonly hideDetailHeader?: boolean;
  /** 按 6072e9be6 恢复（LP-0794）：透传连接、子智能体能力与可见状态，驱动离线冻结与 owned 点击守卫。 */
  readonly connected?: boolean;
  readonly subagentsEnabled?: boolean;
  readonly subagentsPending?: boolean;
  readonly subagentsCapabilityUnknown?: boolean;
  readonly visible?: boolean;
  readonly threadId?: string | null;
  readonly now?: () => number;
  readonly onOpenSubagent?: (agent: ReaderSubagentItem) => void;
  readonly onRefresh?: () => void;
}

function resolveTaskDetailClockTiming(
  task: Pick<ReaderBackgroundTaskItem, "id" | "token" | "status" | "elapsedMs" | "startedAtMs" | "loadedAtMs"> | null | undefined,
  sampledAtRef: { current: { readonly key: string; readonly at: number } },
  fallbackNowMs: number,
): { readonly sampledAtMs: number; readonly clockAnchorMs: number | null } {
  if (!task) {
    return { sampledAtMs: fallbackNowMs, clockAnchorMs: null };
  }
  const hasLoadedAt = typeof task.loadedAtMs === "number" && Number.isFinite(task.loadedAtMs);
  const sampleKey = `${task.id}|${task.token ?? ""}|${task.status}|${task.elapsedMs ?? ""}|${hasLoadedAt ? task.loadedAtMs : ""}`;
  if (sampledAtRef.current.key !== sampleKey) {
    sampledAtRef.current = { key: sampleKey, at: hasLoadedAt ? task.loadedAtMs! : fallbackNowMs };
  }
  const sampledAtMs = sampledAtRef.current.at;
  const clockAnchorMs =
    typeof task.elapsedMs === "number" && Number.isFinite(task.elapsedMs)
      ? sampledAtMs - task.elapsedMs
      : typeof task.startedAtMs === "number" && Number.isFinite(task.startedAtMs)
        ? task.startedAtMs
        : null;
  return { sampledAtMs, clockAnchorMs };
}

function useLiveSecondsClock(active: boolean, anchorMs?: number | null): number {
  const [nowMs, setNowMs] = useState(() => Date.now());
  const anchorRef = useRef(anchorMs);
  anchorRef.current = anchorMs;
  useEffect(() => {
    if (!active) return;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let cancelled = false;
    const scheduleNext = () => {
      const now = Date.now();
      const base = typeof anchorRef.current === "number" && Number.isFinite(anchorRef.current) ? anchorRef.current : 0;
      const offset = (((now - base) % 1000) + 1000) % 1000;
      timer = setTimeout(() => {
        if (cancelled) return;
        setNowMs(Date.now());
        scheduleNext();
      }, 1000 - offset);
    };
    setNowMs(Date.now());
    scheduleNext();
    return () => {
      cancelled = true;
      if (timer !== null) clearTimeout(timer);
    };
  }, [active]);
  return nowMs;
}

export function SubagentsListView(props: SubagentsListViewProps) {
  const { tab, hideDetailHeader = false, visible = true, onOpenSubagent, onRefresh } = props;
  // 按 6072e9be6 恢复（LP-0794）：旧位置 assets/harness/subagent-views.js:248-251,400-490；
  // 完整处理 pending 保留、离线与能力未知冻结耗时（frozenNowMs）、不支持清空、无会话与失败提示及行点击 owned 守卫。
  const snapshot = tab.subagentsData;
  // 用户要求（2026-12-17）：执行中与已完成分组各自按最近执行时间倒序排列。
  const sortedActiveItems = sortSubagentsByRecent(snapshot?.subagents ?? []);
  const sortedCompletedItems = sortSubagentsByRecent(snapshot?.completedSubagents ?? []);
  const frozenNowRef = useRef<number | null>(null);
  const hadSnapshotRef = useRef(false);
  const preTickActive =
    visible &&
    sortedActiveItems.length > 0 &&
    (props.connected ?? snapshot?.connected ?? true) &&
    !(props.subagentsCapabilityUnknown ?? snapshot?.subagentsCapabilityUnknown ?? false) &&
    !(props.subagentsPending ?? snapshot?.subagentsPending ?? false) &&
    (props.subagentsEnabled ?? snapshot?.subagentsEnabled ?? true);
  const liveNowMs = useLiveSecondsClock(preTickActive);
  const viewState = resolveSubagentsViewState({ ...props, visible, sortedActiveItems, sortedCompletedItems, liveNowMs, frozenNowRef, hadSnapshotRef });
  const {
    effectiveConnected,
    effectiveCapabilityUnknown,
    effectiveThreadId,
    isUnsupported,
    isMissingThread,
    activeItems,
    completedItems,
    completedCount,
    hasCachedSubagents,
    nowMs,
    loadedAtMs,
    statusNotes,
    isInitialSubagentLoading,
  } = viewState;
  const summaryLabel = formatSubagentsSummaryLabel(activeItems.length, completedCount);

  const handleOpenSubagentRow = (
    agent: ReaderSubagentItem,
    event: { readonly currentTarget?: { readonly closest?: (selector: string) => unknown } | null },
  ) => {
    if (!onOpenSubagent || !isOwnedVisibleRowEvent(event, visible)) return;
    if (!effectiveThreadId || (snapshot?.threadId && snapshot.threadId !== effectiveThreadId)) return;
    onOpenSubagent(agent);
  };

  // 用户要求点击“xxx 完成”或新标签页“子智能体”入口后，在标签页/手机整页展示全部执行中与已完成的子智能体；
  // 条目采用紧凑单行布局，左侧为同源彩色子智能体图标与名称，右侧展示“执行中/等待/已完成/执行失败/已停止”状态。
  return (
    <div className="flex min-h-0 flex-1 flex-col" data-reader-view="subagents">
      {/* 定制要求（UIP-0359）：保留页头名称、计数和刷新入口，底色与底边框对齐 UIP-0324/0346 页头，刷新按钮去掉外框（border-width 0px）；手机端由 MobileReaderOverlay 承载单顶栏并透传 hideDetailHeader。 */}
      {!hideDetailHeader ? (
        <header className={READER_EXTENSION_LIST_HEADER_CLASS}>
          <div className="flex min-w-0 items-center gap-2">
            <h2 className="m-0 min-w-0 truncate text-[1rem] leading-[normal] font-semibold text-fg">子智能体</h2>
            {hasCachedSubagents && (tab.loadState === "loading" || snapshot?.subagentsLoading) ? <Spinner size={12} /> : null}
            {summaryLabel ? <span className="shrink-0 text-[length:var(--control-font-size-sm,12px)] text-muted tabular-nums">{summaryLabel}</span> : null}
          </div>
          {onRefresh ? (
            <Button
              variant="plain"
              size="sm"
              iconOnly
              aria-label="刷新子智能体列表"
              title="刷新"
              onClick={onRefresh}
              className={READER_EXTENSION_REFRESH_BUTTON_CLASS}
            >
              <Icon name="refresh" size={16} />
            </Button>
          ) : null}
        </header>
      ) : null}

      {statusNotes.length > 0 ? (
        <div role="status" className="shrink-0 border-b border-line bg-side/40 px-3 py-1.5 text-[length:var(--control-font-size-sm,12px)] text-warning-text">
          {statusNotes.join(" ")}
        </div>
      ) : null}

      {/* 按 v0.1.3 基线还原（UIP-0360）：桌面列表区采用 padding 18px 20px 与默认滚动条宽度（scrollbar-width:auto，15px），使条目行 left=1272px、宽 613px；手机 <=760px 还原为 padding 12px 14px 20px（style.css:3100,3141）。 */}
      <div className="subagents-view min-h-0 min-w-0 flex-1 overflow-y-auto overscroll-contain px-5 py-[18px] [scrollbar-width:auto] max-[760px]:px-[14px] max-[760px]:pt-3 max-[760px]:pb-5">
        {isInitialSubagentLoading ? (
          <div className="flex flex-col gap-2" aria-hidden="true" data-subagents-skeleton="true">
            {[0, 1, 2, 3].map(idx => (
              <div key={idx} className="subagent-skeleton-row flex h-10 items-center justify-between gap-3 rounded-[8px] border border-line bg-bg px-3">
                <div className="flex min-w-0 flex-1 items-center gap-2">
                  <SkeletonBox width={16} height={16} rounded="sm" />
                  <SkeletonLine variant="title" width={idx % 2 === 0 ? "55%" : "42%"} />
                </div>
                <SkeletonBox width={64} height={18} rounded="pill" />
              </div>
            ))}
          </div>
        ) : tab.loadState === "error" && !hasCachedSubagents && !isUnsupported && !isMissingThread && effectiveConnected && !effectiveCapabilityUnknown ? (
          <StateStage className="px-4">
            <StateBlock
              kind="error"
              title="无法读取子智能体列表"
              description={tab.errorMessage || "子智能体列表读取失败"}
              actions={
                onRefresh ? (
                  <Button variant="secondary" size="sm" onClick={onRefresh}>
                    重试
                  </Button>
                ) : undefined
              }
            />
          </StateStage>
        ) : activeItems.length === 0 && completedItems.length === 0 && statusNotes.length === 0 && completedCount === 0 ? (
          <StateStage className="px-4">
            <StateBlock kind="empty" title="暂无子智能体" description="当前会话尚未派发子智能体；主会话调用子代理后会实时显示在这里。" />
          </StateStage>
        ) : (
          <div className="subagents-view-body flex min-w-0 flex-col gap-[14px]">
            {(
              [
                { title: "执行中", isCompleted: false, items: activeItems },
                { title: "已完成", isCompleted: true, items: completedItems },
              ] as const
            ).map(group =>
              group.items.length > 0 ? (
                <section key={group.title} aria-label={group.title} className="subagents-section flex flex-col gap-0.5 min-w-0">
                  <div className="subagents-section-head flex items-center justify-between gap-2 px-1 pb-1.5 text-[length:var(--menu-description-font-size,11px)] font-medium text-muted tabular-nums">
                    <span>{group.title}</span>
                    <span>{group.items.length}</span>
                  </div>
                  <div className="subagents-list flex flex-col min-w-0 border-t border-line">
                    {group.items.map(agent => {
                      const displayName = agent.name?.trim() || agent.title?.trim() || "子智能体";
                      const st = formatSubagentStatusText(agent, group.isCompleted, nowMs, loadedAtMs);
                      const isWaiting = !group.isCompleted && st.tone === "warning";
                      const statusToneClass = group.isCompleted
                        ? st.tone === "danger"
                          ? "is-failed text-danger-text"
                          : st.tone === "neutral"
                            ? "is-stopped text-muted"
                            : "is-completed text-muted"
                        : st.tone === "neutral"
                          ? "is-unknown text-muted"
                          : isWaiting
                            ? "is-waiting text-warning-text"
                            : "is-active text-success-text";
                      // 按 v0.1.3 基线还原（UIP-0361）：条目行补回 data-subagent-id、title 与含中文逗号的 aria-label（如「Dirac，执行中 · 3s」/「Dirac，已完成」），图标槽设 aria-hidden。
                      return (
                        <button
                          key={agent.id}
                          type="button"
                          data-subagent-id={agent.id}
                          title={displayName}
                          aria-label={`${displayName}，${st.label}`}
                          onClick={event => handleOpenSubagentRow(agent, event)}
                          className={SUBAGENT_LIST_ROW_CLASS}
                        >
                          {/* 用户要求（6072e9be6 features.css:658-669）：左侧复用同源 12 色子智能体几何图标，右侧展示状态与 1.6s 脉冲圆点。 */}
                          <span className="subagent-list-row-icon inline-flex h-4 w-4 shrink-0 items-center justify-center" aria-hidden="true">
                            <SubagentAvatarIcon
                              name={agent.name || agent.title || agent.id}
                              running={!group.isCompleted && st.pulsing}
                              colorOverride={agent.colorToken}
                              className="h-4 w-4"
                            />
                          </span>
                          <span className="subagent-list-row-name min-w-0 flex-1 truncate font-medium">{displayName}</span>
                          <span
                            className={cn(
                              "subagent-list-row-status inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap text-[length:var(--control-font-size-sm,12px)] tabular-nums",
                              statusToneClass,
                            )}
                          >
                            {!group.isCompleted && st.pulsing ? (
                              <span
                                className={cn("subagent-status-dot h-1.5 w-1.5 shrink-0 rounded-full bg-current", !isWaiting && "subagent-pulse-dot")}
                                aria-hidden="true"
                              />
                            ) : null}
                            <span>{st.label}</span>
                          </span>
                        </button>
                      );
                    })}
                  </div>
                </section>
              ) : null,
            )}
          </div>
        )}
      </div>
    </div>
  );
}

/* ---------- 后台任务记录列表页（records）与详情页（task） ---------- */

export interface TaskRecordsListViewProps {
  readonly tab: ReaderTab;
  /** 移动端由 MobileReaderOverlay 独立渲染 48px 整页顶栏时隐藏内层 52px 页头，避免双页头与双刷新按钮叠加（UIP-0363 手机连带） */
  readonly hideDetailHeader?: boolean;
  /** 按 6072e9be6 恢复（LP-0798）：透传连接与可见状态，驱动断线提示、无会话提示与行点击 owned 守卫。 */
  readonly connected?: boolean;
  readonly visible?: boolean;
  readonly threadId?: string | null;
  readonly onOpenTask?: (task: ReaderBackgroundTaskItem) => void;
  readonly onRefresh?: () => void;
  readonly describeTask?: ReaderTaskCapabilityOverrides["describeTask"];
  readonly buildTaskActions?: ReaderTaskCapabilityOverrides["buildTaskActions"];
}

export function TaskRecordsListView({
  tab,
  hideDetailHeader = false,
  connected = true,
  visible = true,
  threadId,
  onOpenTask,
  onRefresh,
  describeTask,
  buildTaskActions,
}: TaskRecordsListViewProps) {
  // 按 6072e9be6 恢复（LP-0798）：旧位置 assets/harness/task-views.js:594-642,663-670,750；
  // 区分断线、无会话、失败与空态文案（「暂无已确认的结束记录」），存在异常 reason 时不伪装为空列表。
  const { snapshot, records, effectiveThreadId, statusNote } = resolveTaskRecordsViewState({ tab, connected, threadId });
  const nowMs = useLiveSecondsClock(connected && records.some(r => r.status === "running"));

  // 用户要求：首次无数据读取使用等高纯骨架（不再在顶部插入“正在读取…”顶推列表）；已有列表静默同步仅展示标题栏右侧微旋转环。
  return (
    <div className="flex min-h-0 flex-1 flex-col" data-reader-view="records">
      {/* 定制要求（UIP-0363）：保留页头名称与刷新入口，底色与底边框对齐 UIP-0324/0346 页头，刷新按钮去掉外框（border-width 0px）；手机端由 MobileReaderOverlay 承载单顶栏并透传 hideDetailHeader。 */}
      {!hideDetailHeader ? (
        <header className={READER_EXTENSION_LIST_HEADER_CLASS}>
          <div className="flex min-w-0 items-center gap-2">
            <h2 className="m-0 min-w-0 truncate text-[1rem] leading-[normal] font-semibold text-fg">后台任务</h2>
            {records.length > 0 && tab.loadState === "loading" ? <Spinner size={12} /> : null}
          </div>
          {onRefresh ? (
            <Button
              variant="plain"
              size="sm"
              iconOnly
              aria-label="刷新后台任务记录"
              title="刷新"
              onClick={onRefresh}
              className={READER_EXTENSION_REFRESH_BUTTON_CLASS}
            >
              <Icon name="refresh" size={16} />
            </Button>
          ) : null}
        </header>
      ) : null}

      {statusNote ? (
        <div role="status" className="shrink-0 border-b border-line bg-side/40 px-3 py-1.5 text-[length:var(--control-font-size-sm,12px)] text-muted">
          {statusNote}
        </div>
      ) : null}

      {/* 按 v0.1.3 基线还原（UIP-0360）：桌面列表区采用 padding 18px 20px 与默认滚动条宽度（scrollbar-width:auto，15px），使条目行 left=1272px、宽 613px；手机 <=760px 还原为 padding 12px 14px 20px（style.css:3100,3141）。 */}
      <div className="subagents-view min-h-0 min-w-0 flex-1 overflow-y-auto overscroll-contain px-5 py-[18px] [scrollbar-width:auto] max-[760px]:px-[14px] max-[760px]:pt-3 max-[760px]:pb-5">
        {tab.loadState === "loading" && !snapshot && connected && effectiveThreadId ? (
          // 遵循 DESIGN.md 第 28/101/102 条与用户要求：首次读取渲染 4 张与 .task-record 严格等高的纯骨架卡，不在顶部插“正在读取…”顶推列表。
          <div className="flex flex-col gap-2" aria-hidden="true" data-task-records-skeleton="true">
            {[0, 1, 2, 3].map(idx => (
              <div
                key={idx}
                data-workspace-surface="card"
                className="task-record-skeleton flex h-[64px] flex-col justify-center gap-2 rounded-[8px] border border-line bg-bg px-3 py-2.5"
              >
                <SkeletonLine variant="title" width={idx % 2 === 0 ? "68%" : "52%"} />
                <div className="flex items-center gap-2">
                  <SkeletonBox width={52} height={16} rounded="pill" />
                  <SkeletonLine variant="sm" width={44} />
                </div>
              </div>
            ))}
          </div>
        ) : snapshot?.supported === false ? (
          <StateStage className="px-4">
            <StateBlock kind="empty" title="当前实例不支持后台任务" description={snapshot.reason || "该实例暂未提供后台任务记录能力。"} />
          </StateStage>
        ) : records.length === 0 ? (
          statusNote ? null : (
            <StateStage className="px-4">
              {/* 用户要求（2026-12-21）：去除与标题完全重复的描述信息，保持极简无框空态。 */}
              <StateBlock kind="empty" title="暂无已确认的结束记录" />
            </StateStage>
          )
        ) : (
          <div className="flex flex-col gap-2">
            {records.map(row => {
              // 按 6072e9be6 恢复（LP-0413、LP-0157）：旧位置 assets/harness/task-views.js:53-60；
              // 任务列表状态文案、运行态与打开详情能力统一委托 describeTaskObject / buildTaskActionDescriptors 单一真源。
              const { descriptor, openDetailAction } = resolveReaderTaskViewActions(
                row as ReaderTaskDescriptorInput,
                { supportsOpenDetail: Boolean(onOpenTask), supportsStop: false, supportsRetry: false, supportsCopyOutput: false },
                { onOpenDetail: onOpenTask ? () => onOpenTask(row) : undefined },
                { describeTask, buildTaskActions },
              );
              // 用户要求任务列表与详情耗时均走同一格式化工具（紧凑英文 d/h/m/s），不添加“耗时”前缀。
              const elapsed = computeLiveElapsedMs(row, nowMs, snapshot?.loadedAtMs ?? nowMs);
              const displayTitle = row.name || row.command || descriptor.title || "后台任务";
              // 用户要求任务记录列表固定等高、标题超出省略不全部展开：.task-record-name 负责单行截断，完整命令仍保留在 title / aria-label 与任务详情页。
              return (
                <button
                  key={row.id}
                  type="button"
                  data-workspace-surface="card"
                  disabled={Boolean(onOpenTask && (!openDetailAction || openDetailAction.disabled))}
                  title={displayTitle}
                  aria-label={displayTitle}
                  onClick={event => {
                    if (!isOwnedVisibleRowEvent(event, visible)) return;
                    openDetailAction?.action?.();
                  }}
                  className="task-record elves-focus-ring flex h-[64px] w-full flex-col justify-center gap-1.5 rounded-[8px] border border-line bg-bg px-3 py-2.5 text-left cursor-pointer hover:bg-hover disabled:cursor-default disabled:opacity-65"
                >
                  <div className="flex min-w-0 items-center gap-2">
                    <Icon name="terminal" size={14} className="shrink-0 text-muted" />
                    <span className="task-record-name min-w-0 flex-1 overflow-hidden text-ellipsis whitespace-nowrap text-[length:var(--control-font-size-md,13px)] font-medium text-fg">
                      {displayTitle}
                    </span>
                  </div>
                  <div className="flex min-w-0 items-center gap-2 overflow-hidden text-ellipsis whitespace-nowrap text-[length:var(--menu-description-font-size,11px)] text-muted">
                    <Badge variant={resolveTaskStatusBadgeVariant(row.status)} size="sm" dot={descriptor.isRunning}>
                      {descriptor.statusLabel}
                    </Badge>
                    {elapsed !== null ? <span className="font-mono tabular-nums">{formatDurationCompact(elapsed)}</span> : null}
                    {typeof row.exitCode === "number" ? <span className="font-mono tabular-nums">退出码{row.exitCode}</span> : null}
                  </div>
                </button>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
}

type TaskDetailSubTab = "output" | "command" | "summary";

export interface TaskDetailViewProps {
  readonly tab: ReaderTab;
  readonly visible?: boolean;
  readonly searchStore?: TabSearchStoreHook;
  readonly connected?: boolean;
  readonly readOnly?: boolean;
  readonly onStopTask?: (task: ReaderBackgroundTaskItem) => void;
  readonly onRetryTask?: (task: ReaderBackgroundTaskItem) => void;
  readonly onCopyText?: (value: string) => void;
  readonly onRefresh?: () => void;
  readonly describeTask?: ReaderTaskCapabilityOverrides["describeTask"];
  readonly buildTaskActions?: ReaderTaskCapabilityOverrides["buildTaskActions"];
}

function TaskDetailSkeletonView() {
  // 遵循 DESIGN.md 第 28/101/102 条与用户要求：首次读取任务详情使用整行整块纯骨架，不显示重复的“正在读取…”文字；
  // 骨架节点全部使用独立 task-detail-skeleton-* 类名，不复用正式详情语义类名以免影响查询与状态判定。
  return (
    <div className="flex min-h-0 flex-1 flex-col" data-reader-view="task" data-task-detail-skeleton="true" aria-hidden="true">
      <div className="task-detail-skeleton-header flex shrink-0 flex-col gap-2.5 border-b border-line bg-side/50 px-3 py-3">
        <SkeletonLine variant="h2" className="task-detail-skeleton-title" width="72%" />
        <div className="task-detail-skeleton-meta flex items-center gap-2">
          <SkeletonBox width={56} height={18} rounded="pill" />
          <SkeletonLine variant="sm" width={48} />
          <SkeletonLine variant="sm" width={110} />
        </div>
      </div>
      <div className="task-detail-skeleton-toolbar flex shrink-0 items-center justify-between gap-2 border-b border-line px-3 py-2">
        <SkeletonBox width={140} height={26} rounded="md" />
        <div className="flex items-center gap-1.5">
          <SkeletonBox width={46} height={26} rounded="md" />
          <SkeletonBox width={46} height={26} rounded="md" />
        </div>
      </div>
      <div className="task-detail-skeleton-body flex min-h-0 flex-1 flex-col gap-2.5 p-3">
        <SkeletonLine variant="sub" width="88%" />
        <SkeletonLine variant="sub" width="64%" />
        <SkeletonLine variant="sub" width="92%" />
        <SkeletonLine variant="sub" width="46%" />
      </div>
    </div>
  );
}

function useTaskDetailTabSearch(params: {
  readonly tab: ReaderTab;
  readonly visible: boolean;
  readonly canSearch: boolean;
  readonly contentVersion: string;
  readonly rootRef: RefObject<HTMLDivElement | null>;
  readonly outputRef: RefObject<HTMLPreElement | null>;
  readonly searchStore: TabSearchStoreHook;
}) {
  const { tab, visible, canSearch, contentVersion, rootRef, outputRef, searchStore } = params;
  const entry = useScopedTabSearchEntry(tab.scopeKey, tab.id, searchStore);
  const isSearching = entry.open && canSearch;
  const compiled = useMemo(
    () =>
      compileTabSearchRegex({
        query: isSearching ? entry.query : "",
        caseSensitive: entry.caseSensitive,
        wholeWord: entry.wholeWord,
        regex: entry.regex,
      }),
    [entry.caseSensitive, entry.query, entry.regex, entry.wholeWord, isSearching],
  );
  const snapshot = useDomContainerSearch({
    containerRef: outputRef,
    scrollerRef: outputRef,
    active: visible && canSearch,
    open: isSearching,
    compiled,
    activeIndex: entry.activeIndex,
    revealSeq: entry.revealSeq,
    contentVersion,
  });
  const handleOpen = useCallback((sel?: string) => searchStore.getState().openSearch(tab.scopeKey, tab.id, sel), [searchStore, tab.id, tab.scopeKey]);
  const handleClose = useCallback(() => {
    searchStore.getState().closeSearch(tab.scopeKey, tab.id);
    (outputRef.current ?? rootRef.current)?.focus?.({ preventScroll: true });
  }, [outputRef, rootRef, searchStore, tab.id, tab.scopeKey]);

  useReaderTabSearchHotkeys({
    hostRef: rootRef,
    returnFocusRef: outputRef,
    enabled: visible && canSearch,
    open: entry.open,
    onOpen: handleOpen,
    onStep: delta => searchStore.getState().stepMatch(tab.scopeKey, tab.id, delta, snapshot.total),
    onToggleOption: opt => searchStore.getState().toggleOption(tab.scopeKey, tab.id, opt),
    onClose: handleClose,
  });

  return { entry, isSearching, error: compiled.error, total: snapshot.total, ticks: snapshot.ticks, handleClose };
}

function TaskDetailFallbackView({
  tab,
  isTaskUnsupported,
  rawReason,
  missingDescription,
  onRefresh,
}: {
  readonly tab: ReaderTab;
  readonly isTaskUnsupported: boolean;
  readonly rawReason?: string | null;
  readonly missingDescription: string;
  readonly onRefresh?: () => void;
}) {
  return (
    <StateStage className="px-4" data-reader-view="task">
      <StateBlock
        kind={isTaskUnsupported ? "empty" : tab.loadState === "error" ? "error" : "empty"}
        title={isTaskUnsupported ? "当前实例不支持后台任务" : tab.loadState === "error" ? "任务读取失败" : "暂无任务详情"}
        description={isTaskUnsupported ? rawReason || undefined : missingDescription}
        actions={
          !isTaskUnsupported && onRefresh ? (
            <Button variant="secondary" size="sm" onClick={onRefresh}>
              重试
            </Button>
          ) : undefined
        }
      />
    </StateStage>
  );
}

export function TaskDetailView({
  tab,
  visible = true,
  searchStore = useTabSearchStore,
  connected = true,
  readOnly = false,
  onStopTask,
  onRetryTask,
  onCopyText,
  onRefresh,
  describeTask,
  buildTaskActions,
}: TaskDetailViewProps) {
  const rawTask = tab.taskDetailData as (ReaderTaskDescriptorInput & { readonly supported?: boolean }) | null | undefined;
  // 按 6072e9be6 恢复（LP-0340 / LP-0798）：旧位置 assets/harness/task-views.js:574-576,663-665,697-708，
  // 能力失效（supported===false）时清空旧任务名称/详情内容、隐藏停止按钮并停止轮询；断线时将运行中详情降级为 unknown/canStop=false。
  const isTaskUnsupported = rawTask?.supported === false;
  const { task, missingDescription } = resolveTaskDetailViewState({ tab, connected, rawTask: isTaskUnsupported ? null : rawTask });
  const [userSubTab, setUserSubTab] = useState<{ readonly token: string | undefined; readonly value: TaskDetailSubTab } | null>(null);
  // 用户要求（2026-12-23）：后台任务详情默认关闭自动换行，只影响显示；切换时保留阅读位置。
  const [wrap, setWrap] = useState(false);
  const rootRef = useRef<HTMLDivElement | null>(null);
  const outputRef = useRef<HTMLPreElement | null>(null);
  const scrollMemRef = useRef(createTaskDetailScrollMemory());
  const prevTokenRef = useRef<string | undefined>(task?.token);

  const resolvedTask = task
    ? resolveReaderTaskViewActions(
        task,
        {
          connected,
          readOnly,
          sessionAvailable: true,
          readFailed: Boolean(task.reason || tab.loadState === "error" || !connected),
          readReason: !connected ? "连接已断开，任务状态待核对" : (task.reason ?? tab.errorMessage ?? ""),
          supportsStop: Boolean(onStopTask),
          supportsRetry: Boolean(onRetryTask),
          supportsOpenDetail: false,
          supportsCopyOutput: true,
        },
        {
          onStop: onStopTask ? () => onStopTask(task) : undefined,
          onRetry: onRetryTask ? () => onRetryTask(task) : undefined,
          onCopyOutput: text => {
            if (!text) return;
            if (onCopyText) onCopyText(text);
            else void copyClipboardText(text);
          },
        },
        { describeTask, buildTaskActions },
      )
    : null;
  const isTerminalTask = resolvedTask?.descriptor.isTerminal ?? false;
  // 用户要求（2026-12-23）：后台任务运行耗时按正常每秒 1s 推进，不再错误传 loadedAtMs=nowMs 导致等 2s 轮询才跳秒。
  const sampledAtRef = useRef<{ readonly key: string; readonly at: number }>({ key: "", at: 0 });
  const { sampledAtMs, clockAnchorMs } = resolveTaskDetailClockTiming(task, sampledAtRef, Date.now());
  const nowMs = useLiveSecondsClock(Boolean(task) && !isTerminalTask && connected, clockAnchorMs);
  const pollDelayMs = isTaskUnsupported || tab.loadState === "loading" ? null : resolveTaskDetailPollDelayMs(task, { connected, loadState: tab.loadState });
  useEffect(() => scheduleTaskDetailPoll(pollDelayMs, onRefresh), [onRefresh, pollDelayMs]);
  // 按 6072e9be6 恢复（LP-0194 / LP-0798 / LP-0797）：断线/错误/不可靠态下最近输出不冒充实时输出，并按 output -> summary -> command 选初始子标签。
  const outputCaption = task ? resolveTaskDetailOutputCaption(task, { connected, ended: isTerminalTask }) : "输出";
  const tabOptions = task ? buildTaskDetailTabOptions(task, outputCaption) : [];
  const preferredSubTab =
    userSubTab && userSubTab.token === task?.token && tabOptions.some(opt => opt.value === userSubTab.value)
      ? userSubTab.value
      : resolveInitialTaskDetailSubTab(task);
  const effectiveSubTab: TaskDetailSubTab = tabOptions.some(opt => opt.value === preferredSubTab) ? preferredSubTab : "output";
  useEffect(() => {
    applyTaskDetailScrollSync(scrollMemRef.current, outputRef.current, effectiveSubTab, task?.token, prevTokenRef);
    if (outputRef.current) scrollMemRef.current.remember(effectiveSubTab, outputRef.current);
  }, [effectiveSubTab, task?.command, task?.output, task?.summary, task?.token, wrap]);

  const rawActiveText = effectiveSubTab === "command" ? (task?.command ?? "") : effectiveSubTab === "summary" ? (task?.summary ?? "") : (task?.output ?? "");
  const taskSearch = useTaskDetailTabSearch({
    tab,
    visible,
    canSearch: Boolean(task && !(tab.loadState === "loading" && !task && !isTaskUnsupported)),
    contentVersion: `${tab.id}:${effectiveSubTab}:${rawActiveText.length}`,
    rootRef,
    outputRef,
    searchStore,
  });

  if (tab.loadState === "loading" && !task && !isTaskUnsupported) {
    return <TaskDetailSkeletonView />;
  }
  if (!task) {
    return (
      <TaskDetailFallbackView
        tab={tab}
        isTaskUnsupported={isTaskUnsupported}
        rawReason={rawTask?.reason}
        missingDescription={missingDescription}
        onRefresh={onRefresh}
      />
    );
  }

  // 按 6072e9be6 恢复（LP-0413、LP-0157、LP-0797）：旧位置 assets/harness/task-views.js:102-267,287-357,479-504 & core/object-capabilities.js:1496-1698；
  // 任务详情页状态标签、终态判断、停止任务（含 token 校验、stop 图标与回执锁宽 loading）及重试任务统一委托 describeTaskObject / buildTaskActionDescriptors。
  const { descriptor, stopAction, retryAction } = resolvedTask!;
  const ended = descriptor.isTerminal;
  const elapsed = computeLiveElapsedMs(task, isTerminalTask ? sampledAtMs : nowMs, sampledAtMs);
  const durationText = elapsed !== null ? formatDurationCompact(elapsed) : "";
  const startParts = typeof task.startedAtMs === "number" && Number.isFinite(task.startedAtMs) ? formatResponsiveDateTimeParts(task.startedAtMs) : null;
  const factsTitle = [descriptor.statusLabel, durationText, startParts ? `${startParts.full} 开始` : ""].filter(Boolean).join(" | ");
  const stopAccessibleLabel = descriptor.stopOutcomeUnknown ? "停止结果待核对" : stopAction?.loading ? "正在请求停止" : (stopAction?.label ?? "停止任务");
  const titleText = task.name || task.command || tab.title || descriptor.title || "后台任务";
  const activeTabLabel = tabOptions.find(opt => opt.value === effectiveSubTab)?.label ?? "输出";
  const activeText = effectiveSubTab === "command" ? (task.command ?? "") : effectiveSubTab === "summary" ? (task.summary ?? "") : (task.output ?? "");

  const handleCopy = () => {
    if (!activeText) return;
    if (onCopyText) onCopyText(activeText);
    else void copyClipboardText(activeText);
  };

  // 用户确认：原生名称最多两行，PC 不重复显示“任务详情”页头；状态、耗时、开始时间同排，
  // 停止按钮与退出码共用右侧固定槽位，不能被长名称挤压。（LP-0797 按 6072e9be6 恢复）
  return (
    <div
      ref={rootRef}
      tabIndex={-1}
      className="task-detail @container flex min-h-0 flex-1 flex-col outline-none"
      data-reader-view="task"
      data-task-id={task.id}
    >
      <div className="flex shrink-0 flex-col gap-2 border-b border-line bg-side/50 px-3 py-2.5">
        {/* 用户要求（2026-12-23）：后台任务详情刷新采用静默更新，不在标题右侧展示加载中旋转圆环（首次无数据仍显示纯骨架屏）。 */}
        <h2 className="m-0 min-w-0 line-clamp-2 text-[1rem] font-semibold leading-[1.4] text-fg" title={titleText}>
          {titleText}
        </h2>
        <div className="task-detail-meta flex items-center justify-between gap-2" aria-label="任务元信息">
          <div
            tabIndex={0}
            aria-label="执行信息"
            title={factsTitle || undefined}
            className="task-detail-facts flex min-w-0 flex-1 items-center gap-2 overflow-x-auto whitespace-nowrap text-[length:var(--control-font-size-sm,12px)] text-muted"
          >
            <Badge variant={resolveTaskStatusBadgeVariant(task.status)} size="sm" dot={descriptor.isRunning}>
              {descriptor.statusLabel}
            </Badge>
            {durationText ? (
              <span className="task-detail-duration shrink-0 font-mono tabular-nums" aria-label="耗时" title={`耗时 ${durationText}`}>
                {durationText}
              </span>
            ) : null}
            {startParts ? (
              <span className="task-detail-started inline-flex shrink-0 items-center gap-1">
                <time dateTime={startParts.iso} title={startParts.full} aria-label={startParts.full} className="font-mono tabular-nums">
                  <span className="task-detail-date hidden @[500px]:inline">{startParts.fullDate}</span>
                  <span className="task-detail-short-date hidden @[384px]:inline @[500px]:hidden">{startParts.shortDate}</span>
                  <span>{startParts.time}</span>
                </time>
                <span className="task-detail-start-label shrink-0 text-muted">开始</span>
              </span>
            ) : null}
          </div>

          <div className="task-detail-action flex shrink-0 items-center gap-1.5">
            {stopAction && connected ? (
              <Button
                variant="danger"
                size="sm"
                leadingIcon={<Icon name="stop" size={14} />}
                title={stopAction.disabled && stopAction.disabledReason ? stopAction.disabledReason : stopAccessibleLabel}
                aria-label={stopAccessibleLabel}
                aria-busy={stopAction.loading ? "true" : undefined}
                loading={Boolean(stopAction.loading)}
                disabled={Boolean(stopAction.disabled)}
                onClick={() => !stopAction.disabled && stopAction.action?.()}
              >
                {/* 按 6072e9be6 恢复（LP-0282）：停止请求在途保持「停止任务」锁宽文案，避免按钮随「正在请求停止」变宽推挤布局；无障碍名仍由 stopAccessibleLabel 表达。 */}
                {stopAction.loading ? "停止任务" : stopAction.label}
              </Button>
            ) : null}
            {ended && Number.isInteger(task.exitCode) ? (
              <span
                className="task-detail-exit inline-flex shrink-0 items-center gap-1.5 font-mono text-[length:var(--control-font-size-sm,12px)] tabular-nums text-muted"
                title={`退出码 ${task.exitCode}`}
                aria-label={`退出码 ${task.exitCode}`}
              >
                {String(task.exitCode).length <= 6 ? <span className="task-detail-exit-label">退出码</span> : null}
                <span>{task.exitCode}</span>
              </span>
            ) : null}
            {retryAction ? (
              <Button
                variant="secondary"
                size="sm"
                title={retryAction.disabled && retryAction.disabledReason ? retryAction.disabledReason : retryAction.label}
                aria-label={retryAction.label}
                disabled={Boolean(retryAction.disabled)}
                onClick={() => retryAction.action?.()}
              >
                {retryAction.label}
              </Button>
            ) : null}
            {onRefresh ? (
              <Button variant="secondary" size="sm" iconOnly aria-label="刷新任务详情" title="刷新" onClick={onRefresh}>
                <Icon name="refresh" size={16} />
              </Button>
            ) : null}
          </div>
        </div>
        {task.reason || task.outputError || task.stopError || !connected ? (
          <p role="status" className="m-0 text-[length:var(--control-font-size-sm,12px)] text-warning-text">
            {[!connected ? "连接已断开，任务状态待核对" : null, task.reason, task.outputError, task.stopError].filter(Boolean).join(" · ")}
          </p>
        ) : null}
      </div>

      <div
        data-searching={taskSearch.isSearching ? "true" : "false"}
        className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-line px-3 py-1.5 elves-tab-search-morph-host"
      >
        <div aria-hidden={taskSearch.isSearching ? "true" : undefined} inert={taskSearch.isSearching} className="elves-tab-search-normal-layer">
          <div className="flex items-center gap-2">
            <Segmented<TaskDetailSubTab>
              size="sm"
              ariaLabel="切换任务详情内容"
              value={effectiveSubTab}
              onValueChange={next => {
                scrollMemRef.current.remember(effectiveSubTab, outputRef.current);
                setUserSubTab({ token: task.token, value: next });
              }}
              options={tabOptions}
            />
            {effectiveSubTab === "output" && task.outputTruncated && activeText ? (
              <Badge variant="warning" size="sm">
                已截取
              </Badge>
            ) : null}
          </div>
          <div className="flex items-center gap-1.5">
            <Button
              variant={wrap ? "accent" : "secondary"}
              size="sm"
              compact
              aria-label="自动换行"
              title="自动换行"
              aria-pressed={wrap}
              leadingIcon={<Icon name="wrapText" size="1em" />}
              onClick={() => {
                scrollMemRef.current.remember(effectiveSubTab, outputRef.current);
                setWrap(v => !v);
              }}
              className="task-detail-wrap h-7 min-h-7 min-w-0 px-2"
            >
              换行
            </Button>
            <Button
              variant="secondary"
              size="sm"
              compact
              disabled={!activeText}
              title={`复制${activeTabLabel}`}
              aria-label={`复制${activeTabLabel}`}
              leadingIcon={<Icon name="copy" size="1em" />}
              onClick={handleCopy}
              className="h-7 min-h-7 min-w-0 px-2"
            >
              复制
            </Button>
          </div>
        </div>

        <TabSearchD1Layer
          entry={taskSearch.entry}
          total={taskSearch.total}
          error={taskSearch.error}
          placeholder={`搜索${activeTabLabel}…`}
          onQueryChange={q => searchStore.getState().setQuery(tab.scopeKey, tab.id, q)}
          onToggleOption={opt => searchStore.getState().toggleOption(tab.scopeKey, tab.id, opt)}
          onStep={delta => searchStore.getState().stepMatch(tab.scopeKey, tab.id, delta, taskSearch.total)}
          onClose={taskSearch.handleClose}
        />
      </div>

      <div className="relative flex min-h-0 flex-1 flex-col">
        <pre
          ref={outputRef}
          tabIndex={0}
          onScroll={() => scrollMemRef.current.remember(effectiveSubTab, outputRef.current)}
          className={cn(
            "m-0 min-h-0 flex-1 overflow-auto bg-bg p-3 font-mono text-[length:var(--control-font-size-sm,12px)] leading-[1.6] text-fg",
            wrap ? "whitespace-pre-wrap break-all" : "whitespace-pre",
          )}
        >
          {activeText || (task.outputPending ? "正在读取输出…" : "暂无输出")}
        </pre>
        <MatchTickRail visible={visible && taskSearch.isSearching} ticks={taskSearch.ticks} activeIndex={taskSearch.entry.activeIndex} />
      </div>
    </div>
  );
}

/* ---------- 新建侧边会话状态页（side-creation）与会话插槽（side / subagent） ---------- */

export interface SideCreationStatusViewProps {
  readonly tab: ReaderTab;
  readonly onConfirmClear?: (requestId: string) => void;
}

export function SideCreationStatusView({ tab, onConfirmClear }: SideCreationStatusViewProps) {
  // 用户要求 PC 新建也直接进入右侧标签：这里只展示原操作的等待状态，不另发创建请求、不禁用主聊天。
  const data = tab.sideCreationData;
  const isUnknown = Boolean(data?.unknown);
  const message = isUnknown ? data?.message?.trim() || "正在确认创建结果，可继续使用主会话。" : data?.message?.trim() || "正在创建侧边会话…";

  return (
    <StateStage className="px-4" data-reader-view="side-creation">
      <div role="status" className="w-full">
        <StateBlock
          kind={isUnknown ? "empty" : "loading"}
          icon={isUnknown ? <Icon name="info" size={17} /> : <Spinner size={16} />}
          title={isUnknown ? "侧边会话创建状态待核对" : "正在创建侧边会话…"}
          description={message}
          actions={
            isUnknown && data?.terminalUnknown && onConfirmClear ? (
              // 按 6072e9be6 恢复（LP-0682）：旧位置 assets/harness/features/session/related.js:927-928、assets/harness/session-tools/reader-tabs.js:44-45
              <Button variant="secondary" size="sm" aria-label="确认已核对关联会话列表并解除新建锁定" onClick={() => onConfirmClear(data.requestId)}>
                已核对，解除锁定
              </Button>
            ) : undefined
          }
        />
      </div>
    </StateStage>
  );
}

export interface ReaderSessionSlotContext {
  readonly tab: ReaderTab;
  readonly scopeKey: string;
  readonly threadId: string;
  readonly visible: boolean;
  /** 正文此刻看得见：面板收起的滑出过程里仍为 true，切到别的标签或收完后才是 false。正文据此停掉逐字和渐显；不要用 visible，它在开始收起时就变 false。 */
  readonly contentVisible?: boolean;
  /**
   * 用户要求（阶段 1 返工 F10）：PC 右侧面板滑开动画期间为 true，
   * 侧边会话与子智能体会话须立即发起读历史请求，但延迟到滑动到位后再挂载正文，保持 E10 滑到位前新增元素 <= 60。
   */
  readonly deferContentMount?: boolean;
  readonly onOpenFile?: (path: string, line?: number | null, sourceProjectId?: string) => void;
}

export interface SessionSlotViewProps {
  readonly tab: ReaderTab;
  readonly scopeKey: string;
  readonly visible?: boolean;
  readonly contentVisible?: boolean;
  readonly deferContentMount?: boolean;
  readonly onOpenFile?: (path: string, line?: number | null, sourceProjectId?: string) => void;
  readonly renderSideSession?: (ctx: ReaderSessionSlotContext) => ReactNode;
  readonly renderSubagent?: (ctx: ReaderSessionSlotContext) => ReactNode;
}

export function SessionSlotView({
  tab,
  scopeKey,
  visible = true,
  contentVisible = true,
  deferContentMount = false,
  onOpenFile,
  renderSideSession,
  renderSubagent,
}: SessionSlotViewProps) {
  // 每个标签保留自己的阅读 DOM、滚动和请求；详情不重复写变更列表的持久缓存。
  // 用户要求统一同文档多实例架构：PC 右侧子智能体与可写侧边会话统一挂载同文档 ConversationPane（零 iframe 冷启动、共享 WS 与 live-store）。
  const threadId = tab.threadId ?? tab.sideSessionData?.threadId ?? tab.subagentData?.threadId ?? "";
  const isSide = tab.kind === "side";
  const slotRenderer = isSide ? renderSideSession : tab.kind === "subagent" ? renderSubagent : undefined;
  const slotKind = isSide ? "side" : "subagent";

  if (slotRenderer) {
    return (
      <div
        className={`conversation-pane conversation-pane--${slotKind} flex min-h-0 flex-1 flex-col`}
        data-reader-view={slotKind}
        data-thread-id={threadId}
        data-pane-visible={visible ? "true" : "false"}
      >
        {slotRenderer({ tab, scopeKey, threadId, visible, contentVisible, deferContentMount, onOpenFile })}
      </div>
    );
  }

  const sideData = isSide ? (tab.sideSessionData ?? { threadId }) : null;
  const statusBadge = sideData ? resolveSideThreadStatusBadge(sideData) : null;
  return (
    <div className={`conversation-pane conversation-pane--${slotKind} flex min-h-0 flex-1 flex-col`} data-reader-view={slotKind} data-thread-id={threadId}>
      <div className="flex shrink-0 items-center justify-between gap-2 border-b border-line bg-side/50 px-3 py-2">
        <div className="flex min-w-0 items-center gap-2">
          <Icon name={isSide ? "sidebar" : "subagents"} size={14} className={isSide ? "text-muted" : "text-accent-solid"} />
          <span className="truncate text-[length:var(--control-font-size-md,13px)] font-semibold text-fg">{tab.title}</span>
          {statusBadge ? (
            <Badge variant={statusBadge.tone} size="sm" dot={statusBadge.state === "active" || statusBadge.state === "unread"}>
              {statusBadge.label}
            </Badge>
          ) : (
            <Badge variant="neutral" size="sm">
              只读
            </Badge>
          )}
        </div>
        {sideData?.presence?.leaseId ? (
          <Badge variant="neutral" size="sm" title={`Presence 租约：${sideData.presence.leaseId}`}>
            已连接
          </Badge>
        ) : null}
      </div>
      <StateStage className="px-4">
        <StateBlock
          kind="loading"
          title={isSide ? `正在加载侧边会话：${tab.title}` : `正在读取子智能体：${tab.title}`}
          description={isSide ? "等待关联会话内容就绪。" : "等待只读会话记录就绪。"}
        />
      </StateStage>
    </div>
  );
}
