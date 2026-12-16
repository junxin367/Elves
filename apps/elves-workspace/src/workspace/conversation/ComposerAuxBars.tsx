import {
  Badge,
  Button,
  ContainerDialog,
  DateTimePicker,
  Icon,
  PopoverContent,
  PopoverRoot,
  PopoverTrigger,
  Segmented,
  Select,
  Spinner,
  Switch,
  cn,
} from "@elves/ui";
import { useMemo, useState } from "react";
import {
  type ActiveGoalSnapshot,
  type InstanceQuotaSummary,
  PROMPT_OPTIMIZATION_STYLES,
  type PromptOptimizationSettings,
  type PromptOptimizationState,
  type PromptOptimizationStyle,
  type ScheduledMessageItem,
  buildSchedulePresets,
  maxScheduledAtMs,
  minScheduledAtMs,
  sortAntigravityQuotaGroups,
  validateScheduledAtMs,
} from "./composerModel";

/* ---------- 1. 定时发送时间选择弹窗（复用 @elves/ui DateTimePicker）与定时消息列表 ---------- */

export interface ScheduledSendDialogProps {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly initialAtMs?: number | null;
  readonly onConfirm: (scheduledAtMs: number) => void;
}

export function ScheduledSendDialog({ open, onOpenChange, initialAtMs = null, onConfirm }: ScheduledSendDialogProps) {
  const [selectedMs, setSelectedMs] = useState<number | null>(() => initialAtMs ?? minScheduledAtMs());
  const [errorMsg, setErrorMsg] = useState("");
  const presets = useMemo(() => buildSchedulePresets(), []);

  const handleConfirm = () => {
    const check = validateScheduledAtMs(selectedMs);
    if (!check.valid || selectedMs === null) {
      setErrorMsg(check.reason);
      return;
    }
    setErrorMsg("");
    onConfirm(selectedMs);
    onOpenChange(false);
  };

  return (
    <ContainerDialog
      open={open}
      onOpenChange={nextOpen => {
        if (!nextOpen) setErrorMsg("");
        onOpenChange(nextOpen);
      }}
      title="定时发送"
      description="可设置当前时间起未来 24 小时内的发送时间"
      closeOnBackdropClick={false}
      footer={
        <>
          <Button variant="ghost" size="sm" onClick={() => onOpenChange(false)}>
            取消
          </Button>
          <Button variant="primary" size="sm" onClick={handleConfirm}>
            确定
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-2">
        <span className="text-[length:var(--control-font-size-sm,12px)] font-medium text-fg">发送时间</span>
        <DateTimePicker
          mode="datetime"
          size="md"
          ariaLabel="发送时间"
          value={selectedMs}
          minMs={minScheduledAtMs()}
          maxMs={maxScheduledAtMs()}
          presets={presets}
          invalid={Boolean(errorMsg)}
          onChange={nextMs => {
            setSelectedMs(nextMs);
            if (errorMsg) setErrorMsg("");
          }}
        />
        {errorMsg ? (
          <p role="alert" className="m-0 text-[length:var(--menu-description-font-size,11px)] text-danger-text">
            {errorMsg}
          </p>
        ) : null}
      </div>
    </ContainerDialog>
  );
}

function formatDateTimeCompact(ms: number): string {
  const d = new Date(ms);
  const mm = String(d.getMonth() + 1).padStart(2, "0");
  const dd = String(d.getDate()).padStart(2, "0");
  const hh = String(d.getHours()).padStart(2, "0");
  const mi = String(d.getMinutes()).padStart(2, "0");
  return `${mm}-${dd} ${hh}:${mi}`;
}

export interface ScheduledMessagesListBarProps {
  readonly items: readonly ScheduledMessageItem[];
  readonly disabled?: boolean;
  readonly onEditScheduled?: (item: ScheduledMessageItem) => void;
  readonly onCancelScheduled?: (itemId: string) => void;
  readonly className?: string;
}

/** 输入框上方独立的定时消息列表栏。 */
export function ScheduledMessagesListBar({ items, disabled = false, onEditScheduled, onCancelScheduled, className }: ScheduledMessagesListBarProps) {
  if (items.length === 0) return null;

  return (
    <section
      data-role="scheduled-messages-bar"
      aria-label="当前会话定时消息"
      className={cn("flex w-full flex-col gap-1 rounded-[12px] border border-line bg-side/70 p-2 text-fg", className)}
    >
      <div className="flex items-center gap-1.5 px-1 text-[length:var(--menu-description-font-size,11px)] font-medium text-muted select-none">
        <Icon name="calendar" size={12} />
        <span>定时消息（{items.length}）</span>
      </div>
      <div className="flex max-h-[150px] flex-col gap-1 overflow-y-auto">
        {items.map(item => {
          const statusLabel = item.status === "running" ? "发送中" : item.status === "error" ? "发送失败" : item.status === "unknown" ? "结果待确认" : "";
          return (
            <div
              key={item.id}
              data-role="scheduled-message-row"
              className="flex items-center justify-between gap-2 rounded-[8px] border border-line/80 bg-composer px-2.5 py-1.5 text-[length:var(--control-font-size-sm,12px)]"
            >
              <div className="flex min-w-0 flex-1 items-center gap-2">
                <Badge variant={item.status === "error" ? "danger" : item.status === "unknown" ? "warning" : "neutral"} size="sm">
                  {formatDateTimeCompact(item.scheduledAtMs)}
                </Badge>
                <span className="truncate text-fg">{item.prompt}</span>
                {statusLabel ? <span className="shrink-0 text-[length:var(--menu-description-font-size,11px)] text-muted">{statusLabel}</span> : null}
              </div>
              <div className="flex shrink-0 items-center gap-1">
                {onEditScheduled && item.canEdit !== false ? (
                  <button
                    type="button"
                    disabled={disabled}
                    aria-label="撤回并编辑定时消息"
                    onClick={() => onEditScheduled(item)}
                    className="elves-focus-ring inline-grid h-6 w-6 cursor-pointer place-items-center rounded-[6px] border-0 bg-transparent text-muted hover:bg-hover hover:text-fg disabled:opacity-40"
                  >
                    <Icon name="edit" size={12} />
                  </button>
                ) : null}
                {onCancelScheduled ? (
                  <button
                    type="button"
                    disabled={disabled}
                    aria-label="取消定时消息"
                    onClick={() => onCancelScheduled(item.id)}
                    className="elves-focus-ring inline-grid h-6 w-6 cursor-pointer place-items-center rounded-[6px] border-0 bg-transparent text-muted hover:bg-hover hover:text-danger-text disabled:opacity-40"
                  >
                    <Icon name="trash" size={12} />
                  </button>
                ) : null}
              </div>
            </div>
          );
        })}
      </div>
    </section>
  );
}

/* ---------- 2. /goal 会话目标状态栏 ---------- */

export interface GoalStatusBarProps {
  readonly goal: ActiveGoalSnapshot | null | undefined;
  readonly disabled?: boolean;
  readonly onPause?: () => void;
  readonly onResume?: () => void;
  readonly onEdit?: () => void;
  readonly onCancel?: () => void;
  readonly className?: string;
}

export function GoalStatusBar({ goal, disabled = false, onPause, onResume, onEdit, onCancel, className }: GoalStatusBarProps) {
  if (!goal) return null;
  const statusText =
    goal.status === "running" ? "目标推进中" : goal.status === "paused" ? "目标已暂停" : goal.status === "completed" ? "目标已完成" : "目标已取消";

  return (
    <section
      data-role="goal-status-bar"
      data-goal-status={goal.status}
      aria-label="持续目标状态"
      className={cn(
        "flex w-full flex-wrap items-center justify-between gap-2 rounded-[10px] border border-accent-solid/35 bg-accent-solid/8 px-3 py-2 text-[length:var(--control-font-size-sm,12px)] text-fg",
        className,
      )}
    >
      <div className="flex min-w-0 flex-1 items-center gap-2">
        {goal.status === "running" ? <Spinner size={13} data-icon="sessionActive" /> : <Icon name="sparkles" size={14} className="shrink-0 text-accent-text" />}
        <Badge variant={goal.status === "running" ? "accent" : "neutral"} size="sm">
          {statusText}
        </Badge>
        <span className="truncate font-medium text-fg">{goal.title || goal.prompt}</span>
        {typeof goal.iterationCount === "number" && goal.iterationCount > 0 ? (
          <span className="shrink-0 text-[length:var(--menu-description-font-size,11px)] tabular-nums text-muted">第 {goal.iterationCount} 轮</span>
        ) : null}
      </div>

      <div className="flex shrink-0 items-center gap-1">
        {goal.status === "running" && onPause ? (
          <Button variant="text" size="sm" compact disabled={disabled} onClick={onPause}>
            暂停
          </Button>
        ) : null}
        {goal.status === "paused" && onResume ? (
          <Button variant="text" size="sm" compact disabled={disabled} onClick={onResume}>
            继续
          </Button>
        ) : null}
        {onEdit && (goal.status === "running" || goal.status === "paused") ? (
          <Button variant="text" size="sm" compact disabled={disabled} onClick={onEdit}>
            编辑目标
          </Button>
        ) : null}
        {onCancel && (goal.status === "running" || goal.status === "paused") ? (
          <Button variant="text" size="sm" compact disabled={disabled} onClick={onCancel}>
            结束
          </Button>
        ) : null}
      </div>
    </section>
  );
}

/* ---------- 3. 提示词优化触发按钮、撤销恢复与右键设置弹层 ---------- */

export interface PromptOptimizationControlsProps {
  readonly state: PromptOptimizationState;
  readonly disabled?: boolean;
  readonly hasPromptText?: boolean;
  readonly onTrigger?: () => void;
  readonly onCancel?: () => void;
  readonly onUndo?: () => void;
  readonly onUpdateSettings?: (patch: Partial<PromptOptimizationSettings>) => void;
}

export function PromptOptimizationControls({
  state,
  disabled = false,
  hasPromptText = false,
  onTrigger,
  onCancel,
  onUndo,
  onUpdateSettings,
}: PromptOptimizationControlsProps) {
  const [settingsOpen, setSettingsOpen] = useState(false);
  const isLoading = state.status === "loading";
  const canUndo = state.status === "applied" && state.canUndo !== false && Boolean(onUndo);

  return (
    <div data-role="prompt-optimization-controls" className="inline-flex items-center gap-1">
      <PopoverRoot open={settingsOpen} onOpenChange={setSettingsOpen}>
        <PopoverTrigger
          render={
            <button
              type="button"
              data-role="prompt-optimize-btn"
              aria-label={isLoading ? "取消提示词优化" : canUndo ? "恢复优化前原文" : "优化提示词（右键打开设置）"}
              title={isLoading ? "点击取消优化" : canUndo ? "点击恢复原文，右键调整优化设置" : "优化提示词（右键打开设置）"}
              disabled={disabled || (!isLoading && !canUndo && !hasPromptText)}
              onContextMenu={event => {
                if (!onUpdateSettings) return;
                event.preventDefault();
                setSettingsOpen(true);
              }}
              onClick={event => {
                event.preventDefault();
                if (isLoading) onCancel?.();
                else if (canUndo) onUndo?.();
                else onTrigger?.();
              }}
              className={cn(
                "elves-focus-ring inline-flex h-7 cursor-pointer items-center gap-1 rounded-[8px] border px-2 text-[length:var(--menu-description-font-size,11px)] select-none",
                canUndo
                  ? "border-accent-solid/40 bg-accent-solid/12 text-accent-text hover:bg-accent-solid/20"
                  : "border-transparent bg-transparent text-muted hover:bg-hover hover:text-fg",
                "disabled:cursor-not-allowed disabled:opacity-40",
              )}
            >
              {isLoading ? <Spinner size={12} data-icon="sessionActive" /> : <Icon name={canUndo ? "refresh" : "sparkles"} size={13} />}
              <span>{isLoading ? "取消优化" : canUndo ? "撤销优化" : "优化"}</span>
            </button>
          }
        />

        {onUpdateSettings ? (
          <PopoverContent side="top" align="start" className="w-[260px] p-3">
            <div data-role="prompt-optimization-settings-popover" className="flex flex-col gap-2.5 text-[length:var(--control-font-size-sm,12px)]">
              <div className="font-medium text-fg">提示词优化设置</div>
              <div className="flex flex-col gap-1">
                <span className="text-[length:var(--menu-description-font-size,11px)] text-muted">优化风格</span>
                <Select
                  ariaLabel="优化风格"
                  options={PROMPT_OPTIMIZATION_STYLES.map(s => ({ value: s.value, label: s.label }))}
                  value={state.settings?.style ?? "concise"}
                  onValueChange={val => onUpdateSettings({ style: val as PromptOptimizationStyle })}
                  size="sm"
                  searchMode="off"
                />
              </div>
              <label className="flex items-center justify-between gap-2 text-[length:var(--menu-description-font-size,11px)] text-fg-secondary">
                <span>结合近期对话上下文</span>
                <Switch
                  checked={Boolean(state.settings?.includeRecentContext)}
                  onCheckedChange={checked => onUpdateSettings({ includeRecentContext: checked })}
                />
              </label>
            </div>
          </PopoverContent>
        ) : null}
      </PopoverRoot>
    </div>
  );
}

/* ---------- 4. Fast 开关与 Claude / AGY 5h/7d 额度条 + 320px 详情弹层 ---------- */

export interface FastModeToggleProps {
  readonly enabled: boolean;
  readonly loading?: boolean;
  readonly disabled?: boolean;
  readonly reason?: string;
  readonly onToggle: (nextEnabled: boolean) => void;
}

export function FastModeToggle({ enabled, loading = false, disabled = false, reason, onToggle }: FastModeToggleProps) {
  return (
    <button
      type="button"
      data-role="composer-fast-toggle"
      aria-pressed={enabled}
      aria-busy={loading}
      aria-label={enabled ? "关闭本会话 Fast" : "开启本会话 Fast"}
      title={reason || (enabled ? "Fast 模式已开启" : "开启 Fast 快速模式")}
      disabled={disabled || loading}
      onClick={() => onToggle(!enabled)}
      className={cn(
        "elves-focus-ring inline-flex h-7 cursor-pointer items-center gap-1 rounded-[8px] border px-2 text-[length:var(--menu-description-font-size,11px)] font-medium select-none",
        enabled
          ? "border-accent-solid/45 bg-accent-solid/14 text-accent-text hover:bg-accent-solid/22"
          : "border-transparent bg-transparent text-muted hover:bg-hover hover:text-fg",
        "disabled:cursor-not-allowed disabled:opacity-45",
      )}
    >
      <Icon name="sparkles" size={12} />
      <span>Fast</span>
    </button>
  );
}

function formatResetTime(resetAtMs: number | null): string {
  if (!resetAtMs || !Number.isFinite(resetAtMs)) return "—";
  const diffMin = Math.max(0, Math.round((resetAtMs - Date.now()) / 60_000));
  if (diffMin < 60) return `${diffMin} 分钟后重置`;
  const hours = Math.floor(diffMin / 60);
  const mins = diffMin % 60;
  return mins > 0 ? `${hours} 小时 ${mins} 分后重置` : `${hours} 小时后重置`;
}

export interface InstanceQuotaIndicatorProps {
  readonly quota: InstanceQuotaSummary | null | undefined;
  readonly className?: string;
}

/** Claude / Antigravity 5h/7d 额度条与固定 320px 详情弹层（对齐 claude-usage.js）。 */
export function InstanceQuotaIndicator({ quota, className }: InstanceQuotaIndicatorProps) {
  const sortedGroups = useMemo(() => sortAntigravityQuotaGroups(quota?.groups), [quota?.groups]);
  const [selectedGroupId, setSelectedGroupId] = useState<string>(() => sortedGroups[0]?.id ?? "gemini");

  if (!quota) return null;

  const activeGroup = sortedGroups.find(g => g.id === selectedGroupId) ?? sortedGroups[0] ?? null;
  const windows = activeGroup ? activeGroup.windows : (quota.windows ?? []);
  if (windows.length === 0 && !quota.accountEmail && !quota.subscriptionLabel) return null;

  const compactLabel = windows.map(w => `${w.short} ${w.remainingPercent}%`).join(" ");

  return (
    <PopoverRoot>
      <PopoverTrigger
        data-role="instance-quota-trigger"
        aria-label={`查看 ${quota.backend === "antigravity" ? "Antigravity" : "Claude"} 5h/7d 额度详情`}
        className={cn(
          "elves-focus-ring inline-flex h-7 cursor-pointer items-center gap-1.5 rounded-[8px] border border-transparent bg-transparent px-2",
          "text-[length:var(--menu-description-font-size,11px)] tabular-nums text-muted select-none hover:bg-hover hover:text-fg",
          className,
        )}
      >
        <span>{compactLabel || "额度"}</span>
      </PopoverTrigger>

      {/* 固定 320px 详情弹层（对齐 claude-usage.js 320px 规范） */}
      <PopoverContent side="top" align="end" data-role="instance-quota-popover" className="w-[320px] p-3">
        <div className="flex flex-col gap-2.5 text-[length:var(--control-font-size-sm,12px)]">
          <div className="flex items-center justify-between gap-2">
            <span className="truncate font-medium text-fg">{quota.accountEmail || (quota.backend === "antigravity" ? "Antigravity 额度" : "Claude 额度")}</span>
            {quota.subscriptionLabel ? (
              <Badge variant="accent" size="sm">
                {quota.subscriptionLabel}
              </Badge>
            ) : null}
          </div>

          {sortedGroups.length > 1 ? (
            <Segmented
              size="sm"
              value={activeGroup?.id ?? sortedGroups[0]!.id}
              onValueChange={val => setSelectedGroupId(val)}
              options={sortedGroups.map(g => ({ value: g.id, label: g.label }))}
            />
          ) : null}

          <div className="flex flex-col gap-2">
            {windows.map(win => (
              <div key={win.key} className="flex flex-col gap-1">
                <div className="flex items-center justify-between text-[length:var(--menu-description-font-size,11px)] tabular-nums">
                  <span className="font-medium text-fg">{win.label}窗口</span>
                  <span className="text-muted">
                    剩余 {win.remainingPercent}% · {formatResetTime(win.resetAtMs)}
                  </span>
                </div>
                <div className="h-1.5 w-full overflow-hidden rounded-full bg-hover">
                  <div
                    className={cn(
                      "h-full rounded-full transition-[width] duration-150",
                      win.remainingPercent <= 15 ? "bg-danger-solid" : win.remainingPercent <= 35 ? "bg-warning-text" : "bg-accent-solid",
                    )}
                    style={{ width: `${Math.min(100, Math.max(0, win.remainingPercent))}%` }}
                  />
                </div>
              </div>
            ))}
          </div>
        </div>
      </PopoverContent>
    </PopoverRoot>
  );
}
