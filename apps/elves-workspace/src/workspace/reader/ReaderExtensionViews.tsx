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
import { type ReactNode, useEffect, useMemo, useRef, useState } from "react";
import { formatDateTime } from "../../../../../assets/harness/format.js";
import { SubagentAvatarIcon } from "../conversation/SubagentAvatarIcon";
import { computeLiveElapsedMs, formatSubagentStatusText, resolveSideThreadStatusBadge, sortSubagentsByRecent } from "./changesModels";
import { formatDurationCompact } from "./readerModels";
import type { ReaderBackgroundTaskItem, ReaderBackgroundTaskStatus, ReaderLauncherCapabilities, ReaderSubagentItem, ReaderTab } from "./readerTypes";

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
  const cap = capabilities ?? {};
  const hasTarget = cap.hasTarget !== false;

  const actions: ReadonlyArray<{ id: LauncherActionId; label: string; icon: IconName; reason: string }> = [
    {
      id: "changes",
      label: "查看变更",
      icon: "fileChange",
      reason: hasTarget ? "" : "请先选择项目或会话",
    },
    {
      id: "files",
      label: "浏览文件",
      icon: "folder",
      reason: hasTarget ? "" : "请先选择项目或会话",
    },
    {
      id: "side",
      label: "创建侧边会话",
      icon: "chat",
      reason: cap.canCreateSide === false ? "当前会话不可创建侧边会话" : "",
    },
    // 用户要求将原“任务记录”统一改名为“后台任务”，并在新标签页补充“子智能体”入口凑齐 3×2 网格（与会话菜单、标签名、手机页头保持一致）。
    {
      id: "subagents",
      label: "子智能体",
      icon: "subagents",
      reason: !hasTarget
        ? "当前没有可查看的会话"
        : cap.subagentsPending
          ? "正在读取会话能力"
          : cap.subagentsCapabilityUnknown
            ? cap.connected === false
              ? "当前离线，子智能体能力待核对"
              : "会话读取失败，子智能体能力待核对"
            : cap.subagentsEnabled === false
              ? "当前会话不支持子智能体"
              : "",
    },
    {
      id: "records",
      label: "后台任务",
      icon: "clock",
      reason: !hasTarget || cap.taskScopeSupported === false ? "当前没有可查看的会话" : "",
    },
    {
      id: "terminal",
      label: "终端",
      icon: "terminal",
      reason: "待接入",
    },
  ];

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

/** 格式化子智能体列表页头计数摘要（如「1 执行中 · 55 已完成」或「55 已完成」），桌面页头与手机顶栏副标题共用单一真源。 */
export function formatSubagentsSummaryLabel(activeCount: number, completedCount: number): string {
  if (activeCount <= 0 && completedCount <= 0) return "";
  return [activeCount > 0 ? `${activeCount} 执行中` : "", completedCount > 0 ? `${completedCount} 已完成` : ""].filter(Boolean).join(" · ");
}

export interface SubagentsListViewProps {
  readonly tab: ReaderTab;
  /** 移动端由 MobileReaderOverlay 独立渲染 48px 整页顶栏时隐藏内层 52px 页头，避免双页头与双刷新按钮叠加（UIP-0359 手机连带） */
  readonly hideDetailHeader?: boolean;
  readonly onOpenSubagent?: (agent: ReaderSubagentItem) => void;
  readonly onRefresh?: () => void;
}

export function SubagentsListView({ tab, hideDetailHeader = false, onOpenSubagent, onRefresh }: SubagentsListViewProps) {
  const snapshot = tab.subagentsData;
  // 用户要求（2026-12-17）：执行中与已完成分组各自按最近执行时间倒序排列。
  const activeItems = useMemo(() => sortSubagentsByRecent(snapshot?.subagents ?? []), [snapshot?.subagents]);
  const completedItems = useMemo(() => sortSubagentsByRecent(snapshot?.completedSubagents ?? []), [snapshot?.completedSubagents]);
  const completedCount = Math.max(completedItems.length, snapshot?.completedSubagentCount ?? 0);
  const [nowMs, setNowMs] = useState(() => Date.now());

  const shouldTick = activeItems.length > 0 && snapshot?.connected !== false;
  useEffect(() => {
    if (!shouldTick) return;
    setNowMs(Date.now());
    const timer = setInterval(() => setNowMs(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [shouldTick]);

  const hasCachedSubagents = activeItems.length > 0 || completedItems.length > 0;
  const statusNotes = useMemo(() => {
    const notes: string[] = [];
    if (snapshot?.readReason) notes.push(snapshot.readReason);
    if (snapshot?.subagentsError) {
      notes.push(`子智能体读取失败${snapshot.subagentsStale && hasCachedSubagents ? "，当前显示上次结果" : ""}：${snapshot.subagentsError}`);
    } else if (snapshot?.subagentsStale && hasCachedSubagents) {
      notes.push("当前显示上次子智能体记录，等待同步…");
    } else if (snapshot?.subagentsComplete === false || completedCount > completedItems.length) {
      notes.push("子智能体列表尚未完整，正在同步…");
    }
    return notes;
  }, [completedCount, completedItems.length, hasCachedSubagents, snapshot]);

  const loadedAtMs = snapshot?.loadedAtMs ?? nowMs;
  const isInitialSubagentLoading = (tab.loadState === "loading" || snapshot?.subagentsLoading) && !hasCachedSubagents && !snapshot?.subagentsError;
  const summaryLabel = formatSubagentsSummaryLabel(activeItems.length, completedCount);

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
        ) : tab.loadState === "error" && !snapshot ? (
          <StateStage className="px-4">
            <StateBlock
              kind="error"
              title="无法读取子智能体列表"
              description={tab.errorMessage || "请检查当前会话连接后重试。"}
              actions={
                onRefresh ? (
                  <Button variant="secondary" size="sm" onClick={onRefresh}>
                    重试
                  </Button>
                ) : undefined
              }
            />
          </StateStage>
        ) : activeItems.length === 0 && completedItems.length === 0 && statusNotes.length === 0 ? (
          <StateStage className="px-4">
            <StateBlock kind="empty" title="暂无子智能体" description="当前会话尚未派发子智能体；主会话调用子代理后会实时显示在这里。" />
          </StateStage>
        ) : (
          <div className="subagents-view-body flex min-w-0 flex-col gap-[14px]">
            {activeItems.length > 0 ? (
              <section aria-label="执行中" className="subagents-section flex flex-col gap-0.5 min-w-0">
                <div className="subagents-section-head flex items-center justify-between gap-2 px-1 pb-1.5 text-[length:var(--menu-description-font-size,11px)] font-medium text-muted tabular-nums">
                  <span>执行中</span>
                  <span>{activeItems.length}</span>
                </div>
                <div className="subagents-list flex flex-col min-w-0 border-t border-line">
                  {activeItems.map(agent => {
                    const displayName = agent.name?.trim() || agent.title?.trim() || "子智能体";
                    const st = formatSubagentStatusText(agent, false, nowMs, loadedAtMs);
                    const isWaiting = st.tone === "warning";
                    const isUnknown = st.tone === "neutral";
                    // 按 v0.1.3 基线还原（UIP-0361）：条目行补回 data-subagent-id、title 与含中文逗号的 aria-label（如「Dirac，执行中 · 3s」），图标槽设 aria-hidden。
                    return (
                      <button
                        key={agent.id}
                        type="button"
                        data-subagent-id={agent.id}
                        title={displayName}
                        aria-label={`${displayName}，${st.label}`}
                        onClick={() => onOpenSubagent?.(agent)}
                        className={SUBAGENT_LIST_ROW_CLASS}
                      >
                        {/* 用户要求（6072e9be6 features.css:658-669）：左侧复用同源 12 色子智能体几何图标，右侧展示状态与 1.6s 脉冲圆点。 */}
                        <span className="subagent-list-row-icon inline-flex h-4 w-4 shrink-0 items-center justify-center" aria-hidden="true">
                          <SubagentAvatarIcon
                            name={agent.name || agent.title || agent.id}
                            running={st.pulsing}
                            colorOverride={agent.colorToken}
                            className="h-4 w-4"
                          />
                        </span>
                        <span className="subagent-list-row-name min-w-0 flex-1 truncate font-medium">{displayName}</span>
                        <span
                          className={cn(
                            "subagent-list-row-status inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap text-[length:var(--control-font-size-sm,12px)] tabular-nums",
                            isUnknown ? "is-unknown text-muted" : isWaiting ? "is-waiting text-warning-text" : "is-active text-success-text",
                          )}
                        >
                          {st.pulsing ? (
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
            ) : null}

            {completedItems.length > 0 ? (
              <section aria-label="已完成" className="subagents-section flex flex-col gap-0.5 min-w-0">
                <div className="subagents-section-head flex items-center justify-between gap-2 px-1 pb-1.5 text-[length:var(--menu-description-font-size,11px)] font-medium text-muted tabular-nums">
                  <span>已完成</span>
                  <span>{completedItems.length}</span>
                </div>
                <div className="subagents-list flex flex-col min-w-0 border-t border-line">
                  {completedItems.map(agent => {
                    const displayName = agent.name?.trim() || agent.title?.trim() || "子智能体";
                    const st = formatSubagentStatusText(agent, true, nowMs, loadedAtMs);
                    // 按 v0.1.3 基线还原（UIP-0361）：条目行补回 data-subagent-id、title 与含中文逗号的 aria-label（如「Dirac，已完成」），图标槽设 aria-hidden。
                    return (
                      <button
                        key={agent.id}
                        type="button"
                        data-subagent-id={agent.id}
                        title={displayName}
                        aria-label={`${displayName}，${st.label}`}
                        onClick={() => onOpenSubagent?.(agent)}
                        className={SUBAGENT_LIST_ROW_CLASS}
                      >
                        <span className="subagent-list-row-icon inline-flex h-4 w-4 shrink-0 items-center justify-center" aria-hidden="true">
                          <SubagentAvatarIcon
                            name={agent.name || agent.title || agent.id}
                            running={false}
                            colorOverride={agent.colorToken}
                            className="h-4 w-4"
                          />
                        </span>
                        <span className="subagent-list-row-name min-w-0 flex-1 truncate font-medium">{displayName}</span>
                        <span
                          className={cn(
                            "subagent-list-row-status inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap text-[length:var(--control-font-size-sm,12px)] tabular-nums",
                            st.tone === "danger" ? "is-failed text-danger-text" : st.tone === "neutral" ? "is-stopped text-muted" : "is-completed text-muted",
                          )}
                        >
                          <span>{st.label}</span>
                        </span>
                      </button>
                    );
                  })}
                </div>
              </section>
            ) : null}
          </div>
        )}
      </div>
    </div>
  );
}

/* ---------- 后台任务记录列表页（records）与详情页（task） ---------- */

const TASK_STATUS_META: Record<ReaderBackgroundTaskStatus, { label: string; variant: "info" | "success" | "danger" | "neutral" | "warning" }> = {
  running: { label: "执行中", variant: "info" },
  completed: { label: "已完成", variant: "success" },
  failed: { label: "失败", variant: "danger" },
  stopped: { label: "已停止", variant: "neutral" },
  cancelled: { label: "已取消", variant: "neutral" },
  unknown: { label: "状态待核对", variant: "warning" },
};

function isTaskEnded(status: ReaderBackgroundTaskStatus): boolean {
  return status === "completed" || status === "failed" || status === "stopped" || status === "cancelled";
}

export interface TaskRecordsListViewProps {
  readonly tab: ReaderTab;
  /** 移动端由 MobileReaderOverlay 独立渲染 48px 整页顶栏时隐藏内层 52px 页头，避免双页头与双刷新按钮叠加（UIP-0363 手机连带） */
  readonly hideDetailHeader?: boolean;
  readonly onOpenTask?: (task: ReaderBackgroundTaskItem) => void;
  readonly onRefresh?: () => void;
}

export function TaskRecordsListView({ tab, hideDetailHeader = false, onOpenTask, onRefresh }: TaskRecordsListViewProps) {
  const snapshot = tab.taskRecordsData;
  const records = snapshot?.records ?? [];
  const [nowMs, setNowMs] = useState(() => Date.now());
  const hasRunning = records.some(r => r.status === "running");

  useEffect(() => {
    if (!hasRunning) return;
    setNowMs(Date.now());
    const timer = setInterval(() => setNowMs(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [hasRunning]);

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

      {snapshot?.reason ? (
        <div role="status" className="shrink-0 border-b border-line bg-side/40 px-3 py-1.5 text-[length:var(--control-font-size-sm,12px)] text-muted">
          {snapshot.reason}
        </div>
      ) : null}

      {/* 按 v0.1.3 基线还原（UIP-0360）：桌面列表区采用 padding 18px 20px 与默认滚动条宽度（scrollbar-width:auto，15px），使条目行 left=1272px、宽 613px；手机 <=760px 还原为 padding 12px 14px 20px（style.css:3100,3141）。 */}
      <div className="subagents-view min-h-0 min-w-0 flex-1 overflow-y-auto overscroll-contain px-5 py-[18px] [scrollbar-width:auto] max-[760px]:px-[14px] max-[760px]:pt-3 max-[760px]:pb-5">
        {tab.loadState === "loading" && !snapshot ? (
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
          <StateStage className="px-4">
            <StateBlock kind="empty" title="暂无后台任务记录" description="暂无已确认的运行中或结束任务记录。" />
          </StateStage>
        ) : (
          <div className="flex flex-col gap-2">
            {records.map(row => {
              const statusMeta = TASK_STATUS_META[row.status] ?? TASK_STATUS_META.unknown;
              // 用户要求任务列表与详情耗时均走同一格式化工具（紧凑英文 d/h/m/s），不添加“耗时”前缀。
              const elapsed = computeLiveElapsedMs(row, nowMs, snapshot?.loadedAtMs ?? nowMs);
              const displayTitle = row.name || row.command || "后台任务";
              // 用户要求任务记录列表固定等高、标题超出省略不全部展开：.task-record-name 负责单行截断，完整命令仍保留在 title / aria-label 与任务详情页。
              return (
                <button
                  key={row.id}
                  type="button"
                  data-workspace-surface="card"
                  title={displayTitle}
                  aria-label={displayTitle}
                  onClick={() => onOpenTask?.(row)}
                  className="task-record elves-focus-ring flex h-[64px] w-full flex-col justify-center gap-1.5 rounded-[8px] border border-line bg-bg px-3 py-2.5 text-left cursor-pointer hover:bg-hover"
                >
                  <div className="flex min-w-0 items-center gap-2">
                    <Icon name="terminal" size={14} className="shrink-0 text-muted" />
                    <span className="task-record-name min-w-0 flex-1 overflow-hidden text-ellipsis whitespace-nowrap text-[length:var(--control-font-size-md,13px)] font-medium text-fg">
                      {displayTitle}
                    </span>
                  </div>
                  <div className="flex min-w-0 items-center gap-2 overflow-hidden text-ellipsis whitespace-nowrap text-[length:var(--menu-description-font-size,11px)] text-muted">
                    <Badge variant={statusMeta.variant} size="sm" dot={row.status === "running"}>
                      {statusMeta.label}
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
  readonly connected?: boolean;
  readonly readOnly?: boolean;
  readonly onStopTask?: (task: ReaderBackgroundTaskItem) => void;
  readonly onCopyText?: (value: string) => void;
  readonly onRefresh?: () => void;
}

export function TaskDetailView({ tab, connected = true, readOnly = false, onStopTask, onCopyText, onRefresh }: TaskDetailViewProps) {
  const task = tab.taskDetailData;
  const [subTab, setSubTab] = useState<TaskDetailSubTab>("output");
  const [wrap, setWrap] = useState(true);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const outputRef = useRef<HTMLPreElement | null>(null);

  useEffect(() => {
    if (!task || isTaskEnded(task.status) || !connected) return;
    setNowMs(Date.now());
    const timer = setInterval(() => setNowMs(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [connected, task]);

  if (tab.loadState === "loading" && !task) {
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
  if (!task) {
    return (
      <StateStage className="px-4" data-reader-view="task">
        <StateBlock
          kind={tab.loadState === "error" ? "error" : "empty"}
          title={tab.loadState === "error" ? "任务详情读取失败" : "暂无任务详情"}
          description={tab.errorMessage || "未取得该后台任务的原生状态。"}
          actions={
            onRefresh ? (
              <Button variant="secondary" size="sm" onClick={onRefresh}>
                重试
              </Button>
            ) : undefined
          }
        />
      </StateStage>
    );
  }

  const statusMeta = TASK_STATUS_META[task.status] ?? TASK_STATUS_META.unknown;
  const ended = isTaskEnded(task.status);
  const elapsed = computeLiveElapsedMs(task, nowMs, nowMs);
  const startTimeLabel = typeof task.startedAtMs === "number" && Number.isFinite(task.startedAtMs) ? formatDateTime(task.startedAtMs) : "";
  const titleText = task.name || task.command || tab.title || "后台任务";
  const outputCaption =
    task.outputKind === "recent" || (!connected && task.output) || (task.outputError && task.output)
      ? "最近输出"
      : task.status === "running" && task.outputKind === "live" && connected
        ? "实时输出"
        : "输出";
  const tabOptions: Array<{ value: TaskDetailSubTab; label: string }> = [{ value: "output", label: outputCaption }];
  if (task.command) tabOptions.push({ value: "command", label: "命令" });
  if (task.summary && task.summary !== task.output) tabOptions.push({ value: "summary", label: "结果摘要" });
  const effectiveSubTab = tabOptions.some(opt => opt.value === subTab) ? subTab : "output";
  const activeText = effectiveSubTab === "command" ? (task.command ?? "") : effectiveSubTab === "summary" ? (task.summary ?? "") : (task.output ?? "");

  const canShowStop = Boolean(!ended && !readOnly && connected && task.canStop && task.status !== "unknown" && onStopTask);
  const stopDisabled = !canShowStop || task.stopRequested || task.stopState === "requesting" || task.stopState === "requested" || task.stopState === "unknown";
  const stopLabel =
    task.stopState === "requesting"
      ? "正在请求停止"
      : task.stopState === "requested" || task.stopRequested
        ? "已请求停止"
        : task.stopState === "unknown"
          ? "结果待确认"
          : "停止任务";

  const handleCopy = () => {
    if (!activeText) return;
    if (onCopyText) onCopyText(activeText);
    else void copyClipboardText(activeText);
  };

  return (
    <div className="flex min-h-0 flex-1 flex-col" data-reader-view="task" data-task-id={task.id}>
      <div className="flex shrink-0 flex-col gap-2 border-b border-line bg-side/50 px-3 py-2.5">
        <div className="flex items-start justify-between gap-2">
          <h2 className="m-0 min-w-0 flex-1 line-clamp-2 text-[1rem] font-semibold leading-[1.4] text-fg" title={titleText}>
            {titleText}
          </h2>
          {tab.loadState === "loading" ? <Spinner size={12} className="mt-1 shrink-0" /> : null}
        </div>
        <div className="flex items-center justify-between gap-2">
          <div
            tabIndex={0}
            aria-label="任务元信息"
            className="flex min-w-0 flex-1 items-center gap-2 overflow-x-auto whitespace-nowrap text-[length:var(--control-font-size-sm,12px)] text-muted"
          >
            <Badge variant={statusMeta.variant} size="sm" dot={task.status === "running"}>
              {statusMeta.label}
            </Badge>
            {elapsed !== null ? <span className="font-mono tabular-nums">{formatDurationCompact(elapsed)}</span> : null}
            {startTimeLabel ? <span className="font-mono tabular-nums">{startTimeLabel}</span> : null}
            {ended && typeof task.exitCode === "number" ? <span className="font-mono tabular-nums">退出码{task.exitCode}</span> : null}
          </div>

          <div className="flex shrink-0 items-center gap-1.5">
            {canShowStop ? (
              <Button
                variant="danger"
                size="sm"
                aria-busy={task.stopState === "requesting" ? "true" : undefined}
                loading={task.stopState === "requesting"}
                disabled={stopDisabled}
                onClick={() => onStopTask?.(task)}
              >
                {stopLabel}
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
            {[!connected ? "当前已断线，展示最近记录。" : null, task.reason, task.outputError, task.stopError].filter(Boolean).join(" · ")}
          </p>
        ) : null}
      </div>

      <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-line px-3 py-1.5">
        <div className="flex items-center gap-2">
          <Segmented<TaskDetailSubTab> size="sm" ariaLabel="切换任务详情内容" value={effectiveSubTab} onValueChange={setSubTab} options={tabOptions} />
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
            aria-pressed={wrap}
            onClick={() => setWrap(v => !v)}
            className="h-7 min-h-7 min-w-0 px-2"
          >
            换行
          </Button>
          <Button
            variant="secondary"
            size="sm"
            compact
            disabled={!activeText || Boolean(task.outputPending)}
            leadingIcon={<Icon name="copy" size="1em" />}
            onClick={handleCopy}
            className="h-7 min-h-7 min-w-0 px-2"
          >
            复制
          </Button>
        </div>
      </div>

      <pre
        ref={outputRef}
        className={cn(
          "m-0 min-h-0 flex-1 overflow-auto bg-bg p-3 font-mono text-[length:var(--control-font-size-sm,12px)] leading-[1.6] text-fg",
          wrap ? "whitespace-pre-wrap break-all" : "whitespace-pre",
        )}
      >
        {activeText || (task.outputPending ? "正在读取输出…" : "暂无输出")}
      </pre>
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
              <Button variant="secondary" size="sm" onClick={() => onConfirmClear(data.requestId)}>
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
  readonly onOpenFile?: (path: string, line?: number | null, sourceProjectId?: string) => void;
}

export interface SessionSlotViewProps {
  readonly tab: ReaderTab;
  readonly scopeKey: string;
  readonly visible?: boolean;
  readonly onOpenFile?: (path: string, line?: number | null, sourceProjectId?: string) => void;
  readonly renderSideSession?: (ctx: ReaderSessionSlotContext) => ReactNode;
  readonly renderSubagent?: (ctx: ReaderSessionSlotContext) => ReactNode;
}

export function SessionSlotView({ tab, scopeKey, visible = true, onOpenFile, renderSideSession, renderSubagent }: SessionSlotViewProps) {
  // 每个标签保留自己的阅读 DOM、滚动和请求；详情不重复写变更列表的持久缓存。
  // 用户要求统一同文档多实例架构：PC 右侧子智能体与可写侧边会话统一挂载同文档 ConversationPane（零 iframe 冷启动、共享 WS 与 live-store）。
  const threadId = tab.threadId ?? tab.sideSessionData?.threadId ?? tab.subagentData?.threadId ?? "";

  if (tab.kind === "side" && renderSideSession) {
    return (
      <div
        className="conversation-pane conversation-pane--side flex min-h-0 flex-1 flex-col"
        data-reader-view="side"
        data-thread-id={threadId}
        data-pane-visible={visible ? "true" : "false"}
      >
        {renderSideSession({ tab, scopeKey, threadId, visible, onOpenFile })}
      </div>
    );
  }

  if (tab.kind === "subagent" && renderSubagent) {
    return (
      <div
        className="conversation-pane conversation-pane--subagent flex min-h-0 flex-1 flex-col"
        data-reader-view="subagent"
        data-thread-id={threadId}
        data-pane-visible={visible ? "true" : "false"}
      >
        {renderSubagent({ tab, scopeKey, threadId, visible, onOpenFile })}
      </div>
    );
  }

  if (tab.kind === "side") {
    const sideData = tab.sideSessionData ?? { threadId };
    const statusBadge = resolveSideThreadStatusBadge(sideData);
    return (
      <div className="conversation-pane conversation-pane--side flex min-h-0 flex-1 flex-col" data-reader-view="side" data-thread-id={threadId}>
        <div className="flex shrink-0 items-center justify-between gap-2 border-b border-line bg-side/50 px-3 py-2">
          <div className="flex min-w-0 items-center gap-2">
            <Icon name="sidebar" size={14} className="text-muted" />
            <span className="truncate text-[length:var(--control-font-size-md,13px)] font-semibold text-fg">{tab.title}</span>
            <Badge variant={statusBadge.tone} size="sm" dot={statusBadge.state === "active" || statusBadge.state === "unread"}>
              {statusBadge.label}
            </Badge>
          </div>
          {sideData.presence?.leaseId ? (
            <Badge variant="neutral" size="sm" title={`Presence 租约：${sideData.presence.leaseId}`}>
              已连接
            </Badge>
          ) : null}
        </div>
        <StateStage className="px-4">
          <StateBlock kind="loading" title={`正在加载侧边会话：${tab.title}`} description="等待关联会话内容就绪。" />
        </StateStage>
      </div>
    );
  }

  return (
    <div className="conversation-pane conversation-pane--subagent flex min-h-0 flex-1 flex-col" data-reader-view="subagent" data-thread-id={threadId}>
      <div className="flex shrink-0 items-center justify-between gap-2 border-b border-line bg-side/50 px-3 py-2">
        <div className="flex min-w-0 items-center gap-2">
          <Icon name="subagents" size={14} className="text-accent-solid" />
          <span className="truncate text-[length:var(--control-font-size-md,13px)] font-semibold text-fg">{tab.title}</span>
          <Badge variant="neutral" size="sm">
            只读
          </Badge>
        </div>
      </div>
      <StateStage className="px-4">
        <StateBlock kind="loading" title={`正在读取子智能体：${tab.title}`} description="等待只读会话记录就绪。" />
      </StateStage>
    </div>
  );
}
