import { Badge, Icon, Tooltip, cn } from "@elves/ui";
import { SessionStatusIndicator } from "./ShellIcons";
import type { ResolvedSessionStatus, ThreadSecondaryBadges } from "./shellModel";

export interface SidebarRowBadgesProps {
  /** 会话主 9 态状态（严格遵循 occupied > waitingApproval > waitingInput > running > error > unread > background > scheduled > idle） */
  readonly status: ResolvedSessionStatus;
  /** 会话副态聚合信息（后台任务数、定时发送数、等待类型、外部占用、删除事务态） */
  readonly badges: ThreadSecondaryBadges;
  readonly className?: string;
}

/**
 * 侧栏会话行主状态与完整副态指示簇：
 * - 用户要求（UI-001）：去除会话标题区与子智能体元信息条的状态图标（原 .thread-state-header 圆圈感叹号），仅保留列表与侧边标签状态图标。
 * - 用户要求异常会话图标使用危险语义红色；错误图标同时属于通用 ui-icon 时，不能被侧栏 muted 规则覆盖。
 * - 非空闲主状态图标（9 态，含外部占用闭锁、等待审批/回复、星轨彗星运行中、异常、未读蓝点等）在 hover 时保持可见不隐藏；
 * - 后台任务计数徽章（backgroundTaskCount）、待定时发送标签（scheduledMessageCount）在并存或计数 > 0 时紧凑展示；
 * - 删除中（submitting / pending）与结果待核对（unknown）通过语义徽章明确反馈并配合行级灰显锁定写操作。
 */
export function SidebarRowBadges({ status, badges, className }: SidebarRowBadgesProps) {
  const showBgBadge = badges.backgroundTaskCount > 0;
  const showScheduledBadge = badges.scheduledMessageCount > 0;
  const showDeletionBadge = badges.deletionState !== null && badges.deletionLabel.length > 0;
  const showPrimaryStatus = status.state !== "idle";

  if (!showPrimaryStatus && !showBgBadge && !showScheduledBadge && !showDeletionBadge) {
    return null;
  }

  return (
    <span
      data-sidebar-row-badges="true"
      data-external-writer={badges.isExternalWriter ? "true" : undefined}
      data-waiting-kind={badges.waitingKind ?? undefined}
      data-deletion-state={badges.deletionState ?? undefined}
      className={cn("inline-flex shrink-0 items-center gap-1 select-none [-webkit-user-select:none]", className)}
    >
      {showDeletionBadge ? (
        <Badge
          size="sm"
          variant={badges.deletionState === "unknown" ? "warning" : "neutral"}
          data-deletion-badge={badges.deletionState ?? undefined}
          className="h-[18px] px-1.5 text-[length:var(--menu-description-font-size,11px)] leading-none"
        >
          {badges.deletionLabel}
        </Badge>
      ) : null}

      {/* 后台任务计数徽章：主态已为 background 时紧凑补齐数量；更高优先级态并存时保留青绿终端微标与计数 */}
      {showBgBadge ? (
        <Tooltip content={`后台任务运行中 · ${badges.backgroundTaskCount} 项`} side="right">
          <span
            data-background-task-count={badges.backgroundTaskCount}
            aria-label={`后台任务运行中 ${badges.backgroundTaskCount} 项`}
            className={cn(
              "inline-flex h-[18px] shrink-0 items-center gap-0.5 rounded-[5px] px-1 tabular-nums",
              "bg-[color-mix(in_srgb,var(--session-status-background)_14%,transparent)] text-status-background",
              "text-[length:var(--menu-description-font-size,11px)] font-medium leading-none",
            )}
          >
            {status.state !== "background" ? <Icon name="terminal" size={11} /> : null}
            <span>{badges.backgroundTaskCount}</span>
          </span>
        </Tooltip>
      ) : null}

      {/* 待定时发送标签：高优先级状态并存时仍可见时钟微标，主态为 scheduled 且多条时展示数量 */}
      {showScheduledBadge && (status.state !== "scheduled" || badges.scheduledMessageCount > 1) ? (
        <Tooltip content={badges.scheduledLabel || "待定时发送"} side="right">
          <span
            data-scheduled-message-count={badges.scheduledMessageCount}
            aria-label={badges.scheduledLabel || `待定时发送 ${badges.scheduledMessageCount} 条`}
            className={cn(
              "inline-flex h-[18px] shrink-0 items-center gap-0.5 rounded-[5px] px-1 tabular-nums",
              "bg-[color-mix(in_srgb,var(--session-status-scheduled)_14%,transparent)] text-status-scheduled",
              "text-[length:var(--menu-description-font-size,11px)] font-medium leading-none",
            )}
          >
            {status.state !== "scheduled" ? <Icon name="clock" size={11} /> : null}
            <span>{badges.scheduledMessageCount}</span>
          </span>
        </Tooltip>
      ) : null}

      {/* 被外部占用叠加待审批/待回复时，补充轻量等待标记提示（不覆盖最高优先级外部占用锁） */}
      {status.state === "occupied" && badges.waitingKind ? (
        <Tooltip content={badges.waitingLabel} side="right">
          <span
            data-waiting-overlay={badges.waitingKind}
            aria-label={badges.waitingLabel}
            className={cn(
              "inline-flex h-[18px] shrink-0 items-center rounded-[5px] px-1 text-[length:var(--menu-description-font-size,11px)] font-medium leading-none",
              badges.waitingKind === "approval" ? "bg-[color-mix(in_srgb,var(--warning)_14%,transparent)] text-warning-text" : "bg-hover text-status-reply",
            )}
          >
            {badges.waitingKind === "approval" ? "待审批" : "待回复"}
          </span>
        </Tooltip>
      ) : null}

      {/* 主 9 态状态图标：hover 时始终保持可见不隐藏 */}
      {showPrimaryStatus ? <SessionStatusIndicator status={status} /> : null}
    </span>
  );
}
