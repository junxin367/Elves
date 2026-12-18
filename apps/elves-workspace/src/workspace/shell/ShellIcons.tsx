import { Icon, Spinner, Tooltip, cn } from "@elves/ui";
import type { ReactNode } from "react";
import type { ResolvedSessionStatus } from "./shellModel";

/*
 * Shell / Sidebar 图标与 9 态会话状态指示器：
 * 统一委托 @elves/ui `Icon` 唯一矢量真源，避免跨模块重复维护 SVG 路径。
 */

interface SimpleIconProps {
  readonly size?: number | string;
  readonly className?: string;
}

export function ChatNavIcon({ size = 20, className }: SimpleIconProps) {
  return <Icon name="chat" size={size} className={className} />;
}

export function LogoutNavIcon({ size = 16, className }: SimpleIconProps) {
  return <Icon name="logout" size={size} className={className} />;
}

export function AllSessionsFilterIcon({ size = 14, className }: SimpleIconProps) {
  return <Icon name="allSessions" size={size} className={className} />;
}

export interface InstanceBackendIconProps {
  readonly backend?: string;
  readonly size?: number | string;
  readonly className?: string;
}

/** 渲染 Codex / Claude / Antigravity 官方实例标识或全选四格图标，保留原官方剪影与 0 边距规范。 */
export function InstanceBackendIcon({ backend, size = 14, className }: InstanceBackendIconProps) {
  const normalized = String(backend || "").toLowerCase();
  if (normalized === "codex" || normalized === "claude" || normalized === "antigravity") {
    return <Icon name={normalized} size={size} className={className} />;
  }
  return <Icon name="allSessions" size={size} className={className} />;
}

export interface SessionStatusIndicatorProps {
  readonly status: ResolvedSessionStatus;
  readonly className?: string;
}

/** 渲染侧栏会话 9 态状态图标（星轨彗星复用 @elves/ui Spinner 方案 B）。 */
export function SessionStatusIndicator({ status, className }: SessionStatusIndicatorProps) {
  if (status.state === "idle" || status.icon === null) {
    return null;
  }

  let glyph: ReactNode = null;
  let colorClass = "text-muted";
  // 按 v0.1.3 基线还原（UIP-0071）：外盒按状态匹配图形尺寸（运行/占用/等待/后台/定时 12px×12px、异常 14px×14px、未读 6px×6px），桌面与手机抽屉共用。
  let boxClass = "h-[12px] w-[12px]";

  switch (status.state) {
    case "occupied":
      colorClass = "text-status-occupied";
      glyph = <Icon name="sessionLock" size={12} />;
      break;
    case "waitingApproval":
      colorClass = "text-warning";
      glyph = <Icon name="textCheck" size={12} />;
      break;
    case "waitingInput":
      colorClass = "text-status-reply";
      glyph = <Icon name="chatMore" size={12} />;
      break;
    case "running":
      colorClass = "text-status-active";
      glyph = <Spinner size={12} data-icon="sessionActive" className="block shrink-0 p-0 m-0" />;
      break;
    case "error":
      colorClass = "text-danger";
      boxClass = "h-[14px] w-[14px]";
      glyph = <Icon name="alertTriangle" size={14} />;
      break;
    case "unread":
      // 对齐 6072e9be6 layout.css:235：侧栏未读指示固定 6px 蓝点 #3076df，不随黑白强调色变灰/变白。
      colorClass = "text-[#3076df]";
      boxClass = "h-[6px] w-[6px] rounded-[50%]";
      glyph = <span aria-hidden="true" data-icon="unreadDot" className="block h-[6px] w-[6px] shrink-0 rounded-full bg-current p-0 m-0" />;
      break;
    case "background":
      colorClass = "text-status-background";
      glyph = <Icon name="terminal" size={12} />;
      break;
    case "scheduled":
      colorClass = "text-status-scheduled";
      glyph = <Icon name="clock" size={12} />;
      break;
  }

  return (
    <Tooltip content={status.ariaLabel} side="right">
      <span
        role="img"
        aria-label={status.ariaLabel}
        data-session-status={status.state}
        data-comet-active={status.usesCometAnimation ? "true" : "false"}
        className={cn("inline-flex shrink-0 items-center justify-center", boxClass, colorClass, className)}
      >
        {glyph}
      </span>
    </Tooltip>
  );
}

export function RecentViewIcon({ size = 15, className }: SimpleIconProps) {
  return <Icon name="recent" size={size} strokeWidth={1.5} className={className} />;
}

export function FolderClosedIcon({ size = 15, className }: SimpleIconProps) {
  return <Icon name="folderClosed" size={size} className={className} />;
}

export function EraserIcon({ size = 14, className }: SimpleIconProps) {
  return <Icon name="eraser" size={size} className={className} />;
}

export function SlidersHorizontalIcon({ size = 14, className }: SimpleIconProps) {
  return <Icon name="slidersHorizontal" size={size} className={className} />;
}

export function SortOrderIcon({ size = 14, className }: SimpleIconProps) {
  return <Icon name="sortOrder" size={size} className={className} />;
}

export function SortStatusIcon({ size = 14, className }: SimpleIconProps) {
  return <Icon name="sortStatus" size={size} className={className} />;
}

export function RemoveFromGroupIcon({ size = 14, className }: SimpleIconProps) {
  return <Icon name="removeFromGroup" size={size} className={className} />;
}

/** OPT-017：对称“标记为已读”图标，与 MarkUnreadIcon 同圆心外轮廓零跳变。 */
export function MarkReadIcon({ size = 14, className }: SimpleIconProps) {
  return <Icon name="markRead" size={size} className={className} />;
}

/** OPT-017：对称“标记为未读”图标，与 MarkReadIcon 同圆心外轮廓零跳变。 */
export function MarkUnreadIcon({ size = 14, className }: SimpleIconProps) {
  return <Icon name="markUnread" size={size} className={className} />;
}
