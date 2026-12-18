import { Button, Icon, cn } from "@elves/ui";
import { useEffect, useMemo, useRef, useState } from "react";
import { formatTokenCount } from "../../../../../assets/harness/format.js";
import { formatGoalDuration, goalDurationSeconds, goalStatusView, goalSupportsLiveTimer } from "../../protocol/goal/state";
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
  readonly tokensUsed?: number | null;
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

/**
 * 架构统一（protocol/goal/state.ts:62,102）：
 * - 主窗格与侧边窗格共享单一 1s 目标计时调度器，按面板键注册，独立按各自 backendConnected 判定在线态；
 * - 单面板注销或传入 null 时安全空操作，绝不误停其他仍在运行的目标计时；
 * - 任一面板节点断连自动清理，页面隐藏或全部面板离线/非活跃时立即停止底层 interval 省电。
 */
export function createGoalLiveTimerScheduler(
  options: {
    readonly setIntervalFn?: (cb: () => void, ms: number) => ReturnType<typeof setInterval>;
    readonly clearIntervalFn?: (id: ReturnType<typeof setInterval>) => void;
    readonly isPageHidden?: () => boolean;
    readonly nowFn?: () => number;
  } = {},
): GoalLiveTimerScheduler {
  const bindings = new Map<string, GoalTimerBinding>();
  const setIntervalFn = options.setIntervalFn ?? globalThis.setInterval.bind(globalThis);
  const clearIntervalFn = options.clearIntervalFn ?? globalThis.clearInterval.bind(globalThis);
  const isPageHidden = options.isPageHidden ?? (() => (typeof document !== "undefined" ? document.hidden === true : false));
  const nowFn = options.nowFn ?? Date.now;
  let timerId: ReturnType<typeof setInterval> | null = null;

  const stopTimer = () => {
    if (timerId !== null) {
      clearIntervalFn(timerId);
      timerId = null;
    }
  };

  const sync = (explicitNowMs?: number): boolean => {
    if (isPageHidden()) {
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
      sync();
    },
    unregister(key: string | null | undefined) {
      if (!key) return;
      bindings.delete(key);
      sync();
    },
    sync,
    stopAll() {
      bindings.clear();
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
  readonly canReload?: boolean;
  readonly canUnlock?: boolean;
}

export interface GoalBannerCardProps {
  readonly paneId: string;
  readonly goal: GoalBannerSnapshot | ActiveGoalSnapshot | null | undefined;
  readonly backend?: "codex" | "claude" | "antigravity";
  readonly online?: boolean;
  readonly readOnly?: boolean;
  readonly recovery?: GoalRecoveryNotice | null;
  readonly scheduler?: GoalLiveTimerScheduler;
  readonly onPause?: () => void;
  readonly onResume?: () => void;
  readonly onEdit?: () => void;
  readonly onCancel?: () => void;
  readonly onCheckReceipt?: () => void;
  readonly onReload?: () => void;
  readonly onManualUnlock?: () => void;
  readonly className?: string;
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
  online = true,
  readOnly = false,
  recovery = null,
  scheduler = sharedGoalLiveTimerScheduler,
  onPause,
  onResume,
  onEdit,
  onCancel,
  onCheckReceipt,
  onReload,
  onManualUnlock,
  className,
}: GoalBannerCardProps) {
  const normalizedGoal = useMemo(() => normalizeGoalForProtocol(goal, backend), [goal, backend]);
  const [liveDurationText, setLiveDurationText] = useState<string | null>(() => {
    if (!normalizedGoal) return null;
    const sec = goalDurationSeconds(normalizedGoal, Date.now());
    return formatGoalDuration(sec);
  });
  const [detailsOpen, setDetailsOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement | null>(null);
  const goalRef = useRef(normalizedGoal);
  const onlineRef = useRef(online);
  goalRef.current = normalizedGoal;
  onlineRef.current = online;

  useEffect(() => {
    if (!normalizedGoal) {
      setLiveDurationText(null);
      scheduler.unregister(paneId);
      return;
    }
    const sec = goalDurationSeconds(normalizedGoal, Date.now());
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
  }, [backend, normalizedGoal, online, paneId, scheduler]);

  if (!normalizedGoal && !recovery) return null;

  const isAgyReadOnly = backend === "antigravity" || normalizedGoal?.source === "antigravity";
  const statusInfo = normalizedGoal ? goalStatusView(normalizedGoal.status) : null;
  const showControls = Boolean(normalizedGoal && !readOnly && !isAgyReadOnly && (onPause || onResume || onEdit || onCancel));
  const isPaused = normalizedGoal?.status === "paused" || normalizedGoal?.status === "blocked";

  return (
    <div
      ref={rootRef}
      data-role="goal-banner-card"
      data-pane-id={paneId}
      data-goal-status={normalizedGoal?.status ?? "recovery"}
      className={cn("goal-area rounded-[10px] border border-line bg-side text-fg", className)}
    >
      {normalizedGoal ? (
        <div className="goal-card-shell flex items-start justify-between gap-2 px-2.5 py-1.5">
          <details className="goal-card min-w-0 flex-1" open={detailsOpen} onToggle={ev => setDetailsOpen((ev.currentTarget as HTMLDetailsElement).open)}>
            <summary className="goal-summary flex cursor-pointer list-none items-center gap-2 text-[length:var(--control-font-size-md,13px)] select-none [-webkit-user-select:none]">
              <span className="goal-heading inline-flex shrink-0 items-center gap-1.5">
                <Icon name="sparkles" size={14} className="text-accent-text" />
                <strong className="font-semibold">{statusInfo?.label || "目标"}</strong>
              </span>
              <span className="goal-preview min-w-0 flex-1 truncate text-muted">{normalizedGoal.objective}</span>
              {liveDurationText ? (
                <span data-role="goal-duration" className="goal-duration shrink-0 text-[length:var(--control-font-size-sm,12px)] tabular-nums text-muted">
                  {liveDurationText}
                </span>
              ) : null}
            </summary>

            <div className="goal-body mt-1.5 max-h-[min(30dvh,240px)] overflow-auto border-t border-line pt-2 text-[length:var(--control-font-size-sm,12px)] select-text">
              <p className="goal-objective m-0 mb-2 whitespace-pre-wrap break-words leading-[1.6] text-fg">{normalizedGoal.objective}</p>
              <dl className="goal-metrics m-0 flex flex-wrap gap-x-4 gap-y-1.5 text-[length:var(--menu-description-font-size,11px)] text-muted">
                {liveDurationText ? (
                  <div className="goal-metric flex gap-1.5">
                    <dt>已用时长</dt>
                    <dd className="m-0 text-fg tabular-nums">{liveDurationText}</dd>
                  </div>
                ) : null}
                {typeof normalizedGoal.evalCount === "number" && normalizedGoal.evalCount > 0 ? (
                  <div className="goal-metric flex gap-1.5">
                    <dt>评估次数</dt>
                    <dd className="m-0 text-fg tabular-nums">{normalizedGoal.evalCount}</dd>
                  </div>
                ) : null}
                {typeof normalizedGoal.tokensUsed === "number" && normalizedGoal.tokensUsed > 0 ? (
                  <div className="goal-metric flex gap-1.5">
                    <dt>已用 Token</dt>
                    <dd className="m-0 text-fg tabular-nums">{formatTokenCount(normalizedGoal.tokensUsed)}</dd>
                  </div>
                ) : null}
              </dl>
            </div>
          </details>

          {showControls ? (
            <div data-role="goal-controls" className="goal-controls flex shrink-0 items-center gap-1">
              {/* 用户要求（2026-12-18，对齐 6072e9be6 tokens.css:142 & conversation.css:1173-1174）：目标卡行内操作按钮悬停保持透明无灰底，常规项提亮前景、停止项切危险色。 */}
              {isPaused && onResume ? (
                <Button
                  variant="plain"
                  size="sm"
                  compact
                  disabled={!online}
                  aria-label="恢复目标"
                  onClick={onResume}
                  className="text-muted hover:enabled:text-fg"
                >
                  恢复
                </Button>
              ) : onPause ? (
                <Button
                  variant="plain"
                  size="sm"
                  compact
                  disabled={!online}
                  aria-label="暂停目标"
                  onClick={onPause}
                  className="text-muted hover:enabled:text-fg"
                >
                  暂停
                </Button>
              ) : null}
              {onEdit ? (
                <Button
                  variant="plain"
                  size="sm"
                  compact
                  disabled={!online}
                  aria-label="编辑目标"
                  onClick={onEdit}
                  className="text-muted hover:enabled:text-fg"
                >
                  编辑
                </Button>
              ) : null}
              {onCancel ? (
                <Button
                  variant="plain"
                  size="sm"
                  compact
                  disabled={!online}
                  aria-label="停止目标"
                  onClick={onCancel}
                  className="text-muted hover:enabled:text-danger"
                >
                  停止
                </Button>
              ) : null}
            </div>
          ) : null}
        </div>
      ) : null}

      {recovery ? (
        <div
          data-role="goal-recovery-row"
          className="goal-recovery-row flex flex-wrap items-center justify-between gap-2 border-t border-line px-2.5 py-1.5 text-[length:var(--control-font-size-sm,12px)] text-warning-text"
        >
          <span className="min-w-0 flex-1 break-words select-text">{recovery.text}</span>
          <div className="flex shrink-0 items-center gap-1">
            {recovery.canCheckReceipt && onCheckReceipt ? (
              <Button variant="text" size="sm" compact onClick={onCheckReceipt}>
                查回执
              </Button>
            ) : null}
            {recovery.canReload && onReload ? (
              <Button variant="text" size="sm" compact onClick={onReload}>
                重新读取
              </Button>
            ) : null}
            {recovery.canUnlock && onManualUnlock ? (
              <Button variant="text" size="sm" compact onClick={onManualUnlock}>
                已人工确认
              </Button>
            ) : null}
          </div>
        </div>
      ) : null}
    </div>
  );
}
