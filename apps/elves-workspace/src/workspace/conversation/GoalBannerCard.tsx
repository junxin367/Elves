import { Button, Icon, cn } from "@elves/ui";
import { useEffect, useMemo, useRef, useState } from "react";
import { isWorkspaceVisible as protocolIsWorkspaceVisible } from "../../protocol/core/pane-registry";
import {
  editableGoalStatuses,
  formatGoalDuration,
  goalDurationSeconds,
  goalStatusView,
  goalSupportsLiveTimer,
  resolveGoalLiveMetrics,
} from "../../protocol/goal/state";
import { type GoalEditPendingRecord, evaluateCompactGoalState } from "../../protocol/goal/status";
import type { ActiveGoalSnapshot } from "./conversationModel";

export {
  TranscriptEventLine,
  buildTranscriptEventPresentation,
  type TranscriptEventLinePresentation,
  type TranscriptEventLineProps,
  type TranscriptEventPayload,
} from "./TranscriptEventLine";

/* ---------- 多面板共享目标动态计时调度器（对齐 protocol/goal/state.ts） ---------- */

export interface GoalBannerSnapshot {
  readonly id?: string;
  readonly title?: string;
  readonly prompt?: string;
  readonly objective?: string;
  readonly status?: string;
  readonly source?: "codex" | "claude" | "antigravity" | string;
  readonly startedAtMs?: number | null;
  readonly updatedAt?: number | null;
  readonly createdAt?: number | null;
  readonly timeUsedSeconds?: number | null;
  readonly elapsedSeconds?: number | null;
  readonly evalCount?: number | null;
  readonly iterationCount?: number | null;
  readonly iterations?: number | null;
  readonly tokensUsed?: number | null;
  readonly tokenBudget?: number | null;
  readonly reason?: string | null;
}

function normalizeGoalForProtocol(goal: GoalBannerSnapshot | ActiveGoalSnapshot | null | undefined, backend?: string) {
  if (!goal) return null;
  const record = goal as GoalBannerSnapshot;
  const rawStatus = record.status ?? "active";
  const normalizedStatus = rawStatus === "running" ? "active" : rawStatus === "completed" ? "complete" : rawStatus;
  const objective = (record.objective ?? record.prompt ?? record.title ?? "").trim();
  const source = record.source ?? backend ?? "codex";
  const timeUsedSeconds =
    typeof record.timeUsedSeconds === "number" ? record.timeUsedSeconds : typeof record.elapsedSeconds === "number" ? record.elapsedSeconds : undefined;
  return {
    ...record,
    objective,
    status: normalizedStatus,
    source,
    timeUsedSeconds,
    iterations: record.iterations ?? record.iterationCount ?? null,
    tokenBudget: record.tokenBudget ?? null,
    evalCount: record.evalCount ?? record.iterationCount ?? null,
  };
}

export interface GoalTimerBinding {
  readonly getGoal: () => GoalBannerSnapshot | ActiveGoalSnapshot | null;
  readonly getBackend?: () => string | undefined;
  readonly isOnline: () => boolean;
  readonly isVisible?: () => boolean;
  readonly isConnected?: () => boolean;
  readonly onTick: (nowMs: number, formattedDuration: string | null) => void;
}

export interface GoalLiveTimerScheduler {
  register: (key: string, binding: GoalTimerBinding) => void;
  unregister: (key: string | null | undefined) => void;
  sync: (nowMs?: number) => boolean;
  stopAll: () => void;
  getActiveIntervalCount: () => number;
  getBindingCount: () => number;
}

export interface GoalTimerVisibilityDocument {
  readonly hidden?: boolean;
  readonly addEventListener?: (type: string, listener: () => void) => void;
  readonly removeEventListener?: (type: string, listener: () => void) => void;
}

/**
 * 架构统一（protocol/goal/state.ts:62,102；按 6072e9be6 恢复 LP-0122：旧位置 scripts/goal-completed-event.test.mjs:393-536）：
 * - 主窗格与侧边窗格共享单一 1s 目标计时调度器，按面板键注册，独立按各自 backendConnected 判定在线态；
 * - 单面板注销或传入 null 时安全空操作，绝不误停其他仍在运行的目标计时；
 * - 任一面板节点断连自动清理，页面隐藏（含 visibilitychange 切后台/回前台自动续表）或切离会话工作区或全部面板离线/非活跃时立即停止底层 interval 省电。
 */
export function createGoalLiveTimerScheduler(
  options: {
    readonly setIntervalFn?: (cb: () => void, ms: number) => ReturnType<typeof setInterval>;
    readonly clearIntervalFn?: (id: ReturnType<typeof setInterval>) => void;
    readonly isPageHidden?: () => boolean;
    readonly isWorkspaceVisible?: () => boolean;
    readonly targetDocument?: GoalTimerVisibilityDocument | null;
    readonly nowFn?: () => number;
  } = {},
): GoalLiveTimerScheduler {
  const bindings = new Map<string, GoalTimerBinding>();
  const setIntervalFn = options.setIntervalFn ?? globalThis.setInterval.bind(globalThis);
  const clearIntervalFn = options.clearIntervalFn ?? globalThis.clearInterval.bind(globalThis);
  const targetDocument = options.targetDocument !== undefined ? options.targetDocument : typeof document !== "undefined" ? document : null;
  const isPageHidden = options.isPageHidden ?? (() => targetDocument?.hidden === true);
  const isWorkspaceVisible = options.isWorkspaceVisible ?? (() => protocolIsWorkspaceVisible() !== false);
  const nowFn = options.nowFn ?? Date.now;
  let timerId: ReturnType<typeof setInterval> | null = null;
  let visibilityBound = false;

  const stopTimer = () => {
    if (timerId !== null) {
      clearIntervalFn(timerId);
      timerId = null;
    }
  };

  const handleVisibilityChange = () => {
    sync();
  };

  const syncVisibilityListener = () => {
    if (!targetDocument) return;
    if (bindings.size > 0 && !visibilityBound) {
      targetDocument.addEventListener?.("visibilitychange", handleVisibilityChange);
      visibilityBound = true;
    } else if (bindings.size === 0 && visibilityBound) {
      targetDocument.removeEventListener?.("visibilitychange", handleVisibilityChange);
      visibilityBound = false;
    }
  };

  const sync = (explicitNowMs?: number): boolean => {
    if (isPageHidden() || !isWorkspaceVisible()) {
      stopTimer();
      return false;
    }
    const now = typeof explicitNowMs === "number" && Number.isFinite(explicitNowMs) ? explicitNowMs : nowFn();
    let anyActive = false;
    for (const [key, binding] of [...bindings.entries()]) {
      if (binding.isConnected && !binding.isConnected()) {
        bindings.delete(key);
        continue;
      }
      if (binding.isVisible && !binding.isVisible()) {
        continue;
      }
      const rawGoal = binding.getGoal();
      const goal = normalizeGoalForProtocol(rawGoal, binding.getBackend?.());
      if (!binding.isOnline() || !goalSupportsLiveTimer(goal)) {
        continue;
      }
      const seconds = goalDurationSeconds(goal, now);
      const formatted = formatGoalDuration(seconds);
      binding.onTick(now, formatted);
      anyActive = true;
    }
    syncVisibilityListener();
    if (!anyActive) {
      stopTimer();
      return false;
    }
    if (timerId === null) {
      timerId = setIntervalFn(() => {
        sync();
      }, 1000);
    }
    return true;
  };

  return {
    register(key: string, binding: GoalTimerBinding) {
      if (!key) return;
      bindings.set(key, binding);
      syncVisibilityListener();
      sync();
    },
    unregister(key: string | null | undefined) {
      if (!key) return;
      bindings.delete(key);
      syncVisibilityListener();
      sync();
    },
    sync,
    stopAll() {
      bindings.clear();
      syncVisibilityListener();
      stopTimer();
    },
    getActiveIntervalCount: () => (timerId !== null ? 1 : 0),
    getBindingCount: () => bindings.size,
  };
}

export const sharedGoalLiveTimerScheduler = createGoalLiveTimerScheduler();

/* ---------- 目标状态条卡片（GoalBannerCard） ---------- */

export interface GoalRecoveryNotice {
  readonly text: string;
  readonly canCheckReceipt?: boolean;
  readonly checkReceiptLabel?: string;
  readonly checkReceiptDisabled?: boolean;
  readonly checkReceiptAriaLabel?: string;
  readonly canReload?: boolean;
  readonly canUnlock?: boolean;
  readonly unlockLabel?: string;
  readonly unlockAriaLabel?: string;
}

export interface GoalBannerCardProps {
  readonly paneId: string;
  readonly goal: GoalBannerSnapshot | ActiveGoalSnapshot | null | undefined;
  readonly backend?: "codex" | "claude" | "antigravity";
  readonly compact?: boolean;
  readonly threadCapabilities?: Readonly<Record<string, boolean | undefined>> | null;
  readonly ready?: boolean;
  readonly editing?: boolean;
  readonly stopping?: boolean;
  readonly pendingRecord?: GoalEditPendingRecord | null;
  readonly currentDeviceId?: string | null;
  readonly hasReceiptRequest?: boolean;
  readonly online?: boolean;
  readonly readOnly?: boolean;
  readonly recovery?: GoalRecoveryNotice | null;
  readonly scheduler?: GoalLiveTimerScheduler;
  readonly onPause?: () => void;
  readonly onResume?: () => void;
  readonly onEdit?: () => void;
  readonly onCancel?: () => void;
  readonly onReload?: () => void;
  readonly className?: string;
}

export interface GoalBannerControlState {
  readonly editable: boolean;
  readonly canEdit: boolean;
  readonly canToggle: boolean;
  readonly canDelete: boolean;
  readonly showControls: boolean;
  readonly toggleAction: "pause" | "resume";
  readonly toggleLabel: "暂停目标" | "开始目标";
  readonly toggleIcon: "pause" | "play";
  readonly toggleDisabled: boolean;
  readonly toggleTitle?: string;
  readonly editLabel: string;
  readonly editTitle: string;
  readonly editDisabled: boolean;
  readonly deleteLabel: "删除目标";
  readonly deleteDisabled: boolean;
}

/**
 * 按 6072e9be6 恢复（LP-0175 C2-0450 / LP-0174 / LP-0607）：旧位置 assets/harness/features/goal/status.js:940-980。
 * 严格按能力开关（goalEdit/goalPause/goalResume/goalClear）、只读、离线、就绪态、编辑态、挂起回执、
 * 预算受限（budgetLimited）/用量受限（usageLimited）与可编辑状态计算主目标卡控制按钮显隐、可用性与精确提示。
 */
export function resolveGoalBannerControlState(params: {
  readonly goal: { readonly status?: string; readonly source?: string } | null | undefined;
  readonly threadCapabilities?: Readonly<Record<string, boolean | undefined>> | null;
  readonly ready?: boolean;
  readonly editing?: boolean;
  readonly readOnly?: boolean;
  readonly isAgyReadOnly?: boolean;
  readonly online?: boolean;
  readonly pendingRecord?: GoalEditPendingRecord | null;
  readonly stopping?: boolean;
  readonly goalClearAllowed?: boolean;
}): GoalBannerControlState {
  const status = typeof params.goal?.status === "string" ? params.goal.status : "";
  const isAgy = params.isAgyReadOnly === true || params.goal?.source === "antigravity";
  const caps = params.threadCapabilities ?? null;
  const canEdit = !isAgy && caps?.goalEdit !== false;
  // Claude 首期仅对接原生创建/替换/清除；Antigravity 原生 /goal 无暂停、恢复、清除与编辑，隐藏全部控制按钮。（LP-0174 / LP-0607 按 6072e9be6 恢复）
  const canToggle = !isAgy && params.goal?.source !== "claude" && (caps?.goalPause !== false || caps?.goalResume !== false);
  const canDelete = !isAgy && params.goalClearAllowed !== false && caps?.goalClear !== false;
  const ready = params.ready !== false;
  const editing = params.editing === true;
  const readOnly = Boolean(params.readOnly);
  const online = params.online !== false;
  const hasPending = Boolean(params.pendingRecord);
  const editable = editableGoalStatuses.includes(status);
  const running = status === "active";
  const toggleAction: "pause" | "resume" = running ? "pause" : "resume";
  const toggleLabel: "暂停目标" | "开始目标" = running ? "暂停目标" : "开始目标";
  const toggleIcon: "pause" | "play" = running ? "pause" : "play";
  const toggleAllowedStatus = status === "active" || status === "paused" || status === "blocked";
  const toggleCapAllowed = running ? caps?.goalPause !== false : caps?.goalResume !== false;
  // 按 threadId 完全隔离：只锁定当前会话的待确认目标操作或未提交草稿，不同会话之间互不阻塞。（LP-0607 按 6072e9be6 恢复）
  // 用户要求（UI-040）：移除目标核对回执交互，存在待确认操作时直接锁定编辑按钮。
  const locked = !ready || hasPending || editing || !online || readOnly || isAgy || params.stopping === true;
  const editDisabled = !ready || isAgy || hasPending || !editable || readOnly || !online || params.stopping === true;
  const editLabel = editing ? "继续编辑目标" : "编辑目标";
  const editTitle = hasPending
    ? "正在确认目标操作结果"
    : editing
      ? "继续编辑目标"
      : !editable
        ? "已完成目标不能编辑"
        : readOnly
          ? "当前为只读访问"
          : !online
            ? "本机连接中断"
            : "编辑目标";
  const toggleTitle = status === "budgetLimited" ? "目标预算已用尽" : status === "usageLimited" ? "当前用量受限" : undefined;
  return {
    editable,
    canEdit,
    canToggle,
    canDelete,
    showControls: !readOnly && (canEdit || canToggle || canDelete),
    toggleAction,
    toggleLabel,
    toggleIcon,
    toggleDisabled: locked || !toggleAllowedStatus || !toggleCapAllowed,
    toggleTitle,
    editLabel,
    editTitle,
    editDisabled,
    deleteLabel: "删除目标",
    deleteDisabled: locked || !editable || !canDelete,
  };
}

/** 用户要求（UI-040）：靶心图标按 5 态着色（active/complete 绿、paused/budgetLimited/usageLimited #b7791f、blocked --danger）。 */
function resolveGoalStatusIconClass(tone: string | undefined): string {
  if (tone === "active" || tone === "complete") return "text-green";
  if (tone === "paused" || tone === "budgetLimited" || tone === "usageLimited") return "text-[#b7791f] [:root[data-theme=dark]_&]:text-[#f4bb4f]";
  if (tone === "blocked") return "text-danger";
  return "text-muted";
}

function GoalBannerMetrics({
  liveMetrics,
  effectiveDuration,
}: {
  readonly liveMetrics: ReturnType<typeof resolveGoalLiveMetrics>;
  readonly effectiveDuration: string | null;
}) {
  return (
    <dl className="goal-metrics m-0 flex flex-wrap gap-x-4 gap-y-[7px] text-[10.5px] text-muted max-[760px]:grid max-[760px]:grid-cols-2 max-[760px]:gap-x-2.5">
      {liveMetrics.tokensUsed !== null ? (
        <div className="goal-metric goal-metric-tokens-used flex gap-1.5">
          <dt>已用 Token</dt>
          <dd className="m-0 text-fg tabular-nums" title={liveMetrics.exactTitles.tokensUsed || undefined}>
            {liveMetrics.tokensUsed}
          </dd>
        </div>
      ) : null}
      {liveMetrics.tokenBudget !== null ? (
        <div className="goal-metric goal-metric-token-budget flex gap-1.5">
          <dt>Token 预算</dt>
          <dd className="m-0 text-fg tabular-nums" title={liveMetrics.exactTitles.tokenBudget || undefined}>
            {liveMetrics.tokenBudget}
          </dd>
        </div>
      ) : null}
      {liveMetrics.tokensRemaining !== null ? (
        <div className="goal-metric goal-metric-tokens-remaining flex gap-1.5">
          <dt>剩余 Token</dt>
          <dd className="m-0 text-fg tabular-nums" title={liveMetrics.exactTitles.tokensRemaining || undefined}>
            {liveMetrics.tokensRemaining}
          </dd>
        </div>
      ) : null}
      {effectiveDuration !== null ? (
        <div className="goal-metric goal-metric-duration flex gap-1.5">
          <dt>运行时间</dt>
          <dd className="m-0 text-fg tabular-nums">{effectiveDuration}</dd>
        </div>
      ) : null}
      {liveMetrics.iterations !== null ? (
        <div className="goal-metric goal-metric-iterations flex gap-1.5">
          <dt>执行轮次</dt>
          <dd className="m-0 text-fg tabular-nums">{liveMetrics.iterations}</dd>
        </div>
      ) : null}
    </dl>
  );
}

/**
 * 顶部/停靠目标状态卡片（GoalBannerCard）：
 * - 用户要求（protocol/goal/state.ts:65）：AGY 目标条与 Codex 一致具备顶部动态计时效果，优先使用 startedAtMs 精确起点；
 *   Claude 仅展示原生评估上报耗时不自造秒表；
 * - AGY 目标只读态隐藏 .goal-controls 操作按钮；Codex 在线时开放暂停/恢复/编辑/取消，仅离线禁用按钮不误停其他面板计时；
 * - 刷新时保持 <details> 原文展开状态；无目标但存在待核对回执时保留 .goal-recovery-row 恢复行。
 */
export function GoalBannerCard({
  paneId,
  goal,
  backend = "codex",
  compact = false,
  threadCapabilities = null,
  ready = true,
  editing = false,
  stopping = false,
  pendingRecord = null,
  currentDeviceId = null,
  hasReceiptRequest = false,
  online = true,
  readOnly = false,
  recovery = null,
  scheduler = sharedGoalLiveTimerScheduler,
  onPause,
  onResume,
  onEdit,
  onCancel,
  onReload,
  className,
}: GoalBannerCardProps) {
  const normalizedGoal = useMemo(() => normalizeGoalForProtocol(goal, backend), [goal, backend]);
  // 按 6072e9be6 恢复（LP-0605）：旧位置 assets/harness/features/goal/status.js:648-684,711-809
  // 侧边紧凑目标条统一经 evaluateCompactGoalState 计算 goalClear 能力门禁、完成态收起、停止忙态与待确认回执按钮。
  const compactState = useMemo(
    () =>
      compact
        ? evaluateCompactGoalState({
            goal: normalizedGoal,
            backend,
            threadCapabilities,
            online,
            readOnly,
            actionBusy: stopping,
            pendingRecord,
            currentDeviceId,
            hasReceiptRequest,
          })
        : null,
    [backend, compact, currentDeviceId, hasReceiptRequest, normalizedGoal, online, pendingRecord, readOnly, stopping, threadCapabilities],
  );
  const displayGoal = compact ? (compactState?.hasCurrentGoal ? normalizedGoal : null) : normalizedGoal;
  const [liveDurationText, setLiveDurationText] = useState<string | null>(() => {
    if (!displayGoal) return null;
    const sec = goalDurationSeconds(displayGoal, Date.now());
    return formatGoalDuration(sec);
  });
  const [detailsOpen, setDetailsOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement | null>(null);
  const goalRef = useRef(displayGoal);
  const onlineRef = useRef(online);
  goalRef.current = displayGoal;
  onlineRef.current = online;

  useEffect(() => {
    if (!displayGoal) {
      setLiveDurationText(null);
      scheduler.unregister(paneId);
      return;
    }
    const sec = goalDurationSeconds(displayGoal, Date.now());
    setLiveDurationText(formatGoalDuration(sec));
    scheduler.register(paneId, {
      getGoal: () => goalRef.current ?? null,
      getBackend: () => backend,
      isOnline: () => onlineRef.current,
      isConnected: () => (rootRef.current ? rootRef.current.isConnected : true),
      isVisible: () => (rootRef.current ? !rootRef.current.hidden : true),
      onTick: (_now, formatted) => setLiveDurationText(formatted),
    });
    return () => {
      scheduler.unregister(paneId);
    };
  }, [backend, displayGoal, online, paneId, scheduler]);

  const effectiveRecovery: GoalRecoveryNotice | null = useMemo(() => {
    if (compact && compactState?.showRecoveryRow) {
      return {
        text: compactState.recoveryText,
      };
    }
    if (recovery) return recovery;
    // 用户要求（UI-040）：主会话无当前未完成目标但存在待确认目标操作回执时，保留状态提示与重新读取，不再展示核对回执/解锁按钮。
    if (!compact && !displayGoal && pendingRecord) {
      return {
        text: "正在确认目标操作结果。",
        canReload: online,
      };
    }
    return null;
  }, [compact, compactState, displayGoal, online, pendingRecord, recovery]);

  if (!displayGoal && !effectiveRecovery) return null;

  const isAgyReadOnly = backend === "antigravity" || displayGoal?.source === "antigravity";
  const statusInfo = displayGoal ? goalStatusView(displayGoal.status) : null;
  const goalClearAllowed = threadCapabilities?.goalClear !== false;
  const controlState = resolveGoalBannerControlState({
    goal: displayGoal,
    threadCapabilities,
    ready,
    editing,
    readOnly,
    isAgyReadOnly,
    online,
    pendingRecord,
    stopping,
    goalClearAllowed,
  });
  const showCompactControls = Boolean(compact && compactState && displayGoal && compactState.canStop && onCancel);
  const showFullControls = Boolean(
    displayGoal &&
      controlState.showControls &&
      ((controlState.canEdit && onEdit) || (controlState.canToggle && (onPause || onResume)) || (controlState.canDelete && onCancel)),
  );
  const showControls = compact ? showCompactControls : showFullControls;
  // 按 6072e9be6 恢复（LP-0125 / LP-0601）：旧位置 assets/harness/features/goal/state.js:362-397 & status.js:926-938
  const liveMetrics = displayGoal ? resolveGoalLiveMetrics(displayGoal) : null;
  const effectiveDuration = liveDurationText ?? liveMetrics?.duration ?? null;
  const hasVisibleMetrics = Boolean(
    liveMetrics &&
      (liveMetrics.tokensUsed !== null ||
        liveMetrics.tokenBudget !== null ||
        liveMetrics.tokensRemaining !== null ||
        liveMetrics.iterations !== null ||
        effectiveDuration !== null),
  );

  const claudeGoalReason = compact
    ? compactState?.claudeReason || ""
    : displayGoal?.source === "claude" && typeof displayGoal.reason === "string"
      ? displayGoal.reason.trim()
      : "";

  return (
    <div
      ref={rootRef}
      data-role="goal-banner-card"
      data-pane-id={paneId}
      data-goal-status={displayGoal?.status ?? "recovery"}
      data-goal-compact={compact ? "true" : undefined}
      // 用户要求（UI-040）：主会话目标卡融合进单层 .composer-context（零外框套盒），侧边保持独立紧凑条。
      className={cn("goal-area text-fg", compact ? "rounded-[10px] border border-line bg-control" : "bg-transparent", className)}
    >
      {displayGoal ? (
        <div
          className={cn(
            "goal-card-shell min-w-0",
            compact
              ? "flex items-start justify-between gap-2 px-2.5 py-1.5"
              : cn("grid items-start", showControls ? "grid-cols-[minmax(0,1fr)_34px]" : "grid-cols-1"),
          )}
        >
          <details
            className={cn("goal-card min-w-0 border-0 bg-transparent", compact && "flex-1", statusInfo?.tone && `goal-${statusInfo.tone}`)}
            open={detailsOpen}
            onToggle={ev => setDetailsOpen((ev.currentTarget as HTMLDetailsElement).open)}
          >
            {/* 用户要求（UI-040）：使用 target 靶心图标按 5 态着色，标题使用 statusInfo.title，摘要行高度对齐 --composer-context-row-height */}
            <summary
              title="查看目标详情"
              className={cn(
                "goal-summary flex cursor-pointer list-none items-center gap-2 select-none [-webkit-user-select:none] [&::-webkit-details-marker]:hidden",
                compact
                  ? "text-[length:var(--control-font-size-md,13px)]"
                  : "min-h-[var(--composer-context-row-height,34px)] max-[760px]:min-h-[36px] px-2.5 py-1 text-[length:var(--font-size,14px)]",
              )}
            >
              <span className="goal-heading inline-flex shrink-0 items-center gap-1.5">
                <Icon name="target" size={14} className={resolveGoalStatusIconClass(statusInfo?.tone)} />
                <strong className="font-semibold whitespace-nowrap text-fg">{statusInfo?.title || "目标"}</strong>
              </span>
              <span className="goal-preview block min-w-0 flex-1 truncate leading-[1.4] text-muted">{displayGoal.objective}</span>
              {liveDurationText ? (
                <span data-role="goal-duration" className="goal-duration shrink-0 text-[12px] tabular-nums whitespace-nowrap text-muted">
                  {liveDurationText}
                </span>
              ) : null}
            </summary>

            <div
              className={cn(
                "goal-body min-w-0 max-h-[min(30dvh,240px)] overflow-auto border-t border-line text-[12px] select-text",
                compact ? "mt-1.5 pt-2" : "px-3 pb-2.5",
              )}
            >
              <p className="goal-objective my-2.5 whitespace-pre-wrap [overflow-wrap:anywhere] leading-[1.6] text-fg">{displayGoal.objective}</p>
              {/* 按 6072e9be6 恢复（LP-0606）：旧位置 assets/harness/features/goal/status.js:923-924 */}
              {claudeGoalReason ? (
                <p className="goal-reason m-0 mb-2.5 whitespace-pre-wrap [overflow-wrap:anywhere] leading-[1.5] text-muted">{claudeGoalReason}</p>
              ) : null}
              {isAgyReadOnly ? (
                <p className="goal-agy-note m-0 mb-2.5 whitespace-pre-wrap [overflow-wrap:anywhere] leading-[1.5] text-muted">
                  当前轮次由 Antigravity 原生 /goal 执行。如需停止，请先点击停止中断本轮，再发消息告知停止追求该目标。
                </p>
              ) : null}
              {hasVisibleMetrics && liveMetrics ? <GoalBannerMetrics liveMetrics={liveMetrics} effectiveDuration={effectiveDuration} /> : null}
            </div>
          </details>

          {showControls ? (
            <GoalBannerControls
              compact={compact}
              compactState={compactState}
              controlState={controlState}
              detailsOpen={detailsOpen}
              onPause={onPause}
              onResume={onResume}
              onEdit={onEdit}
              onCancel={onCancel}
            />
          ) : null}
        </div>
      ) : null}

      {effectiveRecovery ? <GoalBannerRecoveryRow effectiveRecovery={effectiveRecovery} onReload={onReload} /> : null}
    </div>
  );
}

type GoalBannerControlsProps = Pick<GoalBannerCardProps, "onPause" | "onResume" | "onEdit" | "onCancel"> & {
  readonly compact: boolean;
  readonly compactState: ReturnType<typeof evaluateCompactGoalState> | null;
  readonly controlState: GoalBannerControlState;
  readonly detailsOpen: boolean;
};

function GoalBannerControls(props: GoalBannerControlsProps) {
  const { compact, compactState, controlState, detailsOpen, onPause, onResume, onEdit, onCancel } = props;
  return (
    <div
      data-role="goal-controls"
      className={cn(
        "goal-controls flex shrink-0 items-center gap-1",
        !compact && "flex-col pt-[calc((var(--composer-context-row-height,34px)-var(--control-inline-size,28px))/2)] pb-1",
      )}
    >
      {compact && compactState ? (
        <>
          {/* 用户要求（UI-040）：侧边紧凑条仅保留停止目标按钮，移除核对回执与解除锁定按钮 */}
          {compactState.canStop && onCancel ? (
            <Button variant="secondary" size="sm" compact disabled={compactState.stopDisabled} aria-label={compactState.stopAriaLabel} onClick={onCancel}>
              {compactState.stopLabel}
            </Button>
          ) : null}
        </>
      ) : (
        <>
          {/* 用户要求（2026-12-18，对齐 6072e9be6 tokens.css:142 & conversation.css:1169-1174）：目标卡行内操作按钮悬停保持透明无灰底，常规项提亮前景、删除项切危险色；展开后编辑图标下方纵向显示暂停/开始与删除纯图标按钮。（LP-0607 / LP-0174 按 6072e9be6 恢复） */}
          {controlState.canEdit && onEdit ? (
            <Button
              variant="plain"
              size="sm"
              compact
              iconOnly
              disabled={controlState.editDisabled}
              title={controlState.editTitle}
              aria-label={controlState.editLabel}
              onClick={onEdit}
              className="goal-edit-button text-muted hover:enabled:text-fg"
            >
              <Icon name="edit" size={16} />
            </Button>
          ) : null}
          {controlState.canToggle && (onPause || onResume) ? (
            <Button
              variant="plain"
              size="sm"
              compact
              iconOnly
              disabled={controlState.toggleDisabled || (controlState.toggleAction === "pause" ? !onPause : !onResume)}
              title={controlState.toggleTitle}
              aria-label={controlState.toggleLabel}
              onClick={controlState.toggleAction === "pause" ? onPause : onResume}
              className={cn("goal-action-button text-muted hover:enabled:text-fg", !detailsOpen && "hidden")}
            >
              <Icon name={controlState.toggleIcon} size={16} />
            </Button>
          ) : null}
          {controlState.canDelete && onCancel ? (
            <Button
              variant="plain"
              size="sm"
              compact
              iconOnly
              disabled={controlState.deleteDisabled}
              title={controlState.deleteLabel}
              aria-label={controlState.deleteLabel}
              onClick={onCancel}
              className={cn("goal-action-button goal-delete-button text-muted hover:enabled:text-danger", !detailsOpen && "hidden")}
            >
              <Icon name="trash" size={16} />
            </Button>
          ) : null}
        </>
      )}
    </div>
  );
}

type GoalBannerRecoveryRowProps = Pick<GoalBannerCardProps, "onReload"> & {
  readonly effectiveRecovery: GoalRecoveryNotice;
};

function GoalBannerRecoveryRow({ effectiveRecovery, onReload }: GoalBannerRecoveryRowProps) {
  return (
    <div
      data-role="goal-recovery-row"
      className="goal-recovery-row flex flex-wrap items-center justify-between gap-2 border-t border-line px-2.5 py-1.5 text-[length:var(--control-font-size-sm,12px)] text-warning-text"
    >
      <span className="min-w-0 flex-1 break-words select-text">{effectiveRecovery.text}</span>
      <div className="flex shrink-0 items-center gap-1">
        {effectiveRecovery.canReload && onReload ? (
          <Button variant="text" size="sm" compact onClick={onReload}>
            重新读取
          </Button>
        ) : null}
      </div>
    </div>
  );
}
