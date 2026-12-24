import {
  Badge,
  Button,
  ContainerDialog,
  DateTimePicker,
  Icon,
  PopoverContent,
  PopoverMenu,
  type PopoverMenuItem,
  PopoverRoot,
  PopoverTrigger,
  Segmented,
  Spinner,
  cn,
} from "@elves/ui";
import { type ComponentProps, useMemo, useState } from "react";
import {
  buildGoalActionSpecs,
  buildScheduledMessageActionSpecs,
  formatAuxCompactDateTime,
  formatAuxResetTime,
  resolveGoalStatusText,
  resolveQuotaIndicatorView,
  resolveScheduledMessageStatusLabel,
  useScheduledSendDialogState,
} from "../useWorkspaceRootAux";
import { type ActiveGoalSnapshot, type InstanceQuotaSummary, type ScheduledMessageItem, maxScheduledAtMs, minScheduledAtMs } from "./composerModel";

/* ---------- 1. 定时发送时间选择弹窗（复用 @elves/ui DateTimePicker）与定时消息列表 ---------- */

export interface ScheduledSendDialogProps {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly initialAtMs?: number | null;
  readonly onConfirm: (scheduledAtMs: number) => void;
  readonly finalFocus?: ComponentProps<typeof ContainerDialog>["finalFocus"];
}

export function ScheduledSendDialog({ open, onOpenChange, initialAtMs = null, onConfirm, finalFocus }: ScheduledSendDialogProps) {
  const { selectedMs, errorMsg, presets, handleConfirm, handleOpenChange, handleSelectMs } = useScheduledSendDialogState({
    open,
    initialAtMs,
    onConfirm,
    onOpenChange,
  });

  return (
    <ContainerDialog
      open={open}
      onOpenChange={handleOpenChange}
      finalFocus={finalFocus}
      title="定时发送"
      closeLabel="关闭定时发送设置"
      closeOnBackdropClick={false}
      // 用户要求（2026-12-22）：定时发送弹窗尺寸与内部结构严格对齐 6072e9be6 基线（scheduled-message.js:134-195 & conversation.css:1132-1149）：
      // 宽 min(420px, 100vw - 32px)、最大高 calc(100dvh - 32px)、header 不放 description（55px 高）、提示文案留回 body 底部、footer bg-bg 且按钮 md 36px，
      // 避免触发器相对视口中线下移导致 DateTimePicker 在 360×800 / 1280×720 等视口下由向下展开误翻为向上。
      className="w-[min(420px,calc(100vw-32px))] max-h-[calc(100dvh-32px)]"
      headerClassName="gap-4 px-4 py-3"
      titleClassName="text-[1.08rem]"
      bodyClassName="gap-0 p-4"
      footerClassName="bg-bg px-4 py-3"
      footer={
        <>
          <Button variant="text" size="md" aria-label="取消定时发送设置" onClick={() => onOpenChange(false)}>
            取消
          </Button>
          <Button variant="primary" size="md" aria-label="确认定时发送时间" onClick={handleConfirm}>
            确定
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-[7px]">
        {/* 用户要求触发器顶部的标题不触发日期时间组件（使用 span 而非 label 转发点击或聚焦） */}
        <span className="text-[0.85714rem] leading-[1.42857] text-muted">发送时间</span>
        <DateTimePicker
          mode="datetime"
          size="md"
          ariaLabel="发送时间"
          value={selectedMs}
          minMs={minScheduledAtMs()}
          maxMs={maxScheduledAtMs()}
          presets={presets}
          invalid={Boolean(errorMsg)}
          onChange={handleSelectMs}
        />
      </div>
      {errorMsg ? (
        <p role="alert" className="mt-2.5 mb-0 min-h-[1.5em] text-[0.78571rem] leading-[1.5] text-danger-text">
          {errorMsg}
        </p>
      ) : (
        <p className="mt-2.5 mb-0 min-h-[1.5em] text-[0.78571rem] leading-[1.5] text-muted">可设置当前时间起未来 24 小时内的时间</p>
      )}
    </ContainerDialog>
  );
}

export interface ScheduledMessagesListBarProps {
  readonly items: readonly ScheduledMessageItem[];
  readonly disabled?: boolean;
  /** 嵌入 `.composer-context` 统一面板时采用无套盒平铺行样式（Q-01） */
  readonly embedded?: boolean;
  readonly onEditScheduled?: (item: ScheduledMessageItem) => void;
  readonly onCancelScheduled?: (itemId: string) => void;
  readonly className?: string;
}

/** 输入框上方定时消息列表（在 `.composer-context` 内无边框无缝叠合，与排队消息统一 `⋯` 展开编辑/删除）。 */
export function ScheduledMessagesListBar({
  items,
  disabled = false,
  embedded = false,
  onEditScheduled,
  onCancelScheduled,
  className,
}: ScheduledMessagesListBarProps) {
  if (items.length === 0) return null;

  return (
    <section
      data-role="scheduled-messages-bar"
      role="list"
      aria-label="当前会话定时消息"
      className={cn(
        "scheduled-area scheduled-messages flex w-full min-w-0 flex-col text-fg",
        embedded ? "border-0 bg-transparent p-0" : "rounded-[12px] border border-line bg-control overflow-hidden",
        className,
      )}
    >
      {items.map((item, idx) => {
        const statusLabel = resolveScheduledMessageStatusLabel(item.status);
        const menuItems: PopoverMenuItem[] = buildScheduledMessageActionSpecs(item, {
          disabled,
          onEdit: onEditScheduled ? () => onEditScheduled(item) : undefined,
          onCancel: onCancelScheduled ? () => onCancelScheduled(item.id) : undefined,
        }).map(spec => ({
          id: spec.id,
          label: spec.label,
          icon: <Icon name={spec.iconName} size={14} />,
          danger: spec.danger,
          disabled: spec.disabled,
          onSelect: spec.onSelect,
        }));

        return (
          <div
            key={item.id}
            role="listitem"
            data-role="scheduled-message-row"
            data-scheduled-id={item.id}
            className={cn(
              "scheduled-message-row flex min-h-[34px] max-[760px]:min-h-[36px] min-w-0 items-center justify-between gap-2 pr-[7px] pl-[10px] py-1 text-[length:var(--font-size,14px)]",
              (idx > 0 || embedded) && "shadow-[inset_0_1px_var(--line)]",
            )}
          >
            <div className="scheduled-message-info flex min-w-0 flex-1 items-center gap-2 overflow-hidden">
              {/* 对齐 6072e9be6 conversation.css:1123：定时消息列表时钟图标固定 16px。 */}
              <Icon name="clock" size={16} className="shrink-0 text-muted" />
              <span className="scheduled-message-time shrink-0 text-[0.78571rem] font-medium tabular-nums whitespace-nowrap text-fg">
                {formatAuxCompactDateTime(item.sendAtMs ?? item.scheduledAtMs)}
              </span>
              {typeof item.quoteCount === "number" && item.quoteCount > 0 ? (
                <span className="scheduled-message-quotes shrink-0 rounded-full border border-line bg-side px-1.5 py-[1px] text-[0.71429rem] text-muted">
                  {item.quoteCount} 条引用
                </span>
              ) : null}
              {/* 按 6072e9be6 恢复（LP-0517）并支持定时压缩（2026-12-23）：定时压缩无正文展示「压缩上下文」，带后续正文展示「压缩上下文 · ...」，纯附件无正文展示「（仅附件）」。 */}
              <span className="min-w-0 flex-1 truncate text-muted">
                {item.compact === true
                  ? item.prompt && item.prompt.trim()
                    ? `压缩上下文 · ${item.prompt.trim()}`
                    : "压缩上下文"
                  : item.prompt && item.prompt.trim()
                    ? item.prompt
                    : "（仅附件）"}
              </span>
              {statusLabel ? (
                <span
                  className={cn(
                    "shrink-0 text-[0.78571rem]",
                    item.status === "error" ? "text-danger-text" : item.status === "unknown" ? "text-warning-text" : "text-muted",
                  )}
                >
                  {statusLabel}
                </span>
              ) : null}
            </div>

            {menuItems.length > 0 ? (
              <div className="scheduled-message-actions flex shrink-0 items-center gap-0.5">
                <PopoverMenu
                  items={menuItems}
                  // 对齐 6072e9be6 scheduled-message.js:669-677 与 ui/popup.js:783：定时消息更多菜单默认优先向下展开，下方放不下且上方更大时自动向上翻转。
                  side="bottom"
                  menuWidth={112}
                  popupAutoWidth
                  trigger={
                    <button
                      type="button"
                      disabled={disabled}
                      aria-label="定时消息操作"
                      className="queued-menu-button elves-focus-ring inline-grid h-7 w-7 max-[760px]:h-8 max-[760px]:w-8 cursor-pointer place-items-center rounded-[7px] border-0 bg-transparent text-muted hover:text-fg disabled:cursor-not-allowed disabled:opacity-40"
                    >
                      <Icon name="moreHorizontal" size={16} />
                    </button>
                  }
                />
              </div>
            ) : null}
          </div>
        );
      })}
    </section>
  );
}

/* ---------- 2. /goal 会话目标状态栏 ---------- */

export interface GoalStatusBarProps {
  readonly goal: ActiveGoalSnapshot | null | undefined;
  readonly disabled?: boolean;
  /** 嵌入 `.composer-context` 统一面板时采用无套盒平铺条样式（Q-01） */
  readonly embedded?: boolean;
  readonly onPause?: () => void;
  readonly onResume?: () => void;
  readonly onEdit?: () => void;
  readonly onCancel?: () => void;
  readonly className?: string;
}

export function GoalStatusBar({ goal, disabled = false, embedded = false, onPause, onResume, onEdit, onCancel, className }: GoalStatusBarProps) {
  if (!goal) return null;
  const statusText = resolveGoalStatusText(goal.status);
  const actions = buildGoalActionSpecs(goal.status, { onPause, onResume, onEdit, onCancel });

  return (
    <section
      data-role="goal-status-bar"
      data-goal-status={goal.status}
      aria-label="持续目标状态"
      className={cn(
        "goal-area goal-status flex min-h-[34px] max-[760px]:min-h-[36px] w-full flex-wrap items-center justify-between gap-2 pr-[7px] pl-[10px] py-1.5 text-[length:var(--control-font-size-sm,12px)] text-fg",
        embedded ? "shadow-[inset_0_1px_var(--line)]" : "rounded-[10px] border border-line bg-control",
        className,
      )}
    >
      <div className="flex min-w-0 flex-1 items-center gap-2">
        {goal.status === "running" ? <Spinner size={13} data-icon="sessionActive" /> : <Icon name="target" size={14} className="shrink-0 text-accent-text" />}
        <span className="shrink-0 font-semibold text-fg">{statusText}</span>
        <span className="min-w-0 flex-1 truncate text-muted">{goal.title || goal.prompt}</span>
        {typeof goal.iterationCount === "number" && goal.iterationCount > 0 ? (
          <span className="shrink-0 text-[0.78571rem] tabular-nums text-muted">第 {goal.iterationCount} 轮</span>
        ) : null}
      </div>

      <div className="flex shrink-0 items-center gap-1">
        {actions.map(act => (
          <Button key={act.key} variant="text" size="sm" compact disabled={disabled} onClick={act.onClick}>
            {act.label}
          </Button>
        ))}
      </div>
    </section>
  );
}

/* ---------- 3. Claude / Antigravity 5h/7d 独立额度复用入口 ---------- */

export interface InstanceQuotaIndicatorProps {
  readonly quota: InstanceQuotaSummary | null | undefined;
  readonly className?: string;
}

/** Claude / Antigravity 5h/7d 额度条与固定 320px 详情弹层（独立复用入口）。 */
export function InstanceQuotaIndicator({ quota, className }: InstanceQuotaIndicatorProps) {
  const [selectedGroupId, setSelectedGroupId] = useState<string>("gemini");
  const view = useMemo(() => resolveQuotaIndicatorView(quota, selectedGroupId), [quota, selectedGroupId]);
  if (!view || !quota) return null;

  return (
    <PopoverRoot>
      <PopoverTrigger
        data-role="instance-quota-trigger"
        aria-label={view.ariaLabel}
        className={cn(
          "elves-focus-ring inline-flex h-7 cursor-pointer items-center gap-1.5 rounded-[8px] border border-transparent bg-transparent px-2",
          "text-[length:var(--menu-description-font-size,11px)] tabular-nums text-fg select-none hover:bg-hover",
          className,
        )}
      >
        <span>{view.compactLabel}</span>
      </PopoverTrigger>

      <PopoverContent side="top" align="end" data-role="instance-quota-popover" className="w-[320px] max-w-[calc(100vw-16px)] p-[14px]">
        <div className="flex flex-col gap-2.5 text-[length:var(--control-font-size-sm,12px)]">
          <div className="flex items-center justify-between gap-2">
            <span className="truncate font-medium text-fg">{view.headerTitle}</span>
            {quota.subscriptionLabel ? (
              <Badge variant="accent" size="sm">
                {quota.subscriptionLabel}
              </Badge>
            ) : null}
          </div>

          {view.sortedGroups.length > 1 ? (
            <Segmented
              size="sm"
              value={view.activeGroup?.id ?? view.sortedGroups[0]!.id}
              onValueChange={val => setSelectedGroupId(val)}
              options={view.sortedGroups.map(g => ({ value: g.id, label: g.label }))}
            />
          ) : null}

          <div className="flex flex-col gap-3">
            {view.windows.map(win => (
              <div key={win.key} className="flex flex-col gap-1.5">
                <div className="flex items-center justify-between text-[length:var(--menu-description-font-size,11px)] tabular-nums">
                  <span className="font-medium text-fg">{win.label}窗口</span>
                  <span className="text-muted">
                    剩余 {win.remainingPercent}% · {formatAuxResetTime(win.resetAtMs)}
                  </span>
                </div>
                <div className="h-[3px] w-full overflow-hidden rounded-[2px] bg-[color-mix(in_srgb,var(--text)_18%,transparent)]">
                  <div
                    className="h-full bg-[color-mix(in_srgb,var(--text)_70%,transparent)] transition-[width] duration-150"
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
