import { type ContextMenuPoint, Icon, cn } from "@elves/ui";
import { SessionStatusIndicator } from "./ShellIcons";
import type { ResolvedSessionStatus, ThreadSecondaryBadges } from "./shellModel";

export interface SidebarRowBadgesProps {
  /** 会话主 9 态状态（严格遵循 occupied > waitingApproval > waitingInput > running > error > unread > background > scheduled > idle） */
  readonly status: ResolvedSessionStatus;
  /** 兼容可选入参；按 6072e9be6 基线，同一位置只显示单一主状态图标，不再叠加副态胶囊 */
  readonly badges?: ThreadSecondaryBadges;
  /** 是否渲染主状态图标 */
  readonly includePrimaryStatus?: boolean;
  readonly className?: string;
}

/**
 * 侧栏会话行主状态指示器：
 * - 用户要求（UI-001）：去除会话标题区与子智能体元信息条的状态图标（原 .thread-state-header 圆圈感叹号），仅保留列表与侧边标签状态图标。
 * - 用户要求异常会话图标使用危险语义红色；错误图标同时属于通用 ui-icon 时，不能被侧栏 muted 规则覆盖。
 * - 按 6072e9be6 基线（list.js:1600-1628 & docs/product-standards/sessions/conversation.md#会话状态图标与优先级）：同一位置只显示优先级最高的单个状态，不叠加定时、后台或删除徽章胶囊；
 *   低优先级状态与删除说明仅通过标题 title 提示与右键菜单保留，删除锁定态继续由行级 opacity-60 表达。
 */
export function SidebarRowBadges({ status, includePrimaryStatus = true, className }: SidebarRowBadgesProps) {
  const showPrimaryStatus = includePrimaryStatus && status.state !== "idle";

  if (!showPrimaryStatus) {
    return null;
  }

  return (
    <span data-sidebar-row-badges="true" className={cn("inline-flex shrink-0 items-center select-none [-webkit-user-select:none]", className)}>
      {/* 按 6072e9be6 恢复（LP-0233）：同一位置只显示一种状态，外部占用锁优先于审批/回复与未读，不叠加等待文字胶囊、定时、后台或删除胶囊。 */}
      <SessionStatusIndicator status={status} />
    </span>
  );
}

export interface RowMenuOpenOptions {
  readonly restoreFocusOnClose?: boolean;
  readonly restoreFocusTarget?: HTMLElement | null;
  readonly focusEdge?: "first" | "last";
}

export interface RowMenuButtonKeyEventLike {
  readonly key: string;
  readonly currentTarget: { readonly getBoundingClientRect: () => { readonly right: number; readonly bottom: number } };
  readonly preventDefault: () => void;
  readonly stopPropagation: () => void;
}

// 按 6072e9be6 恢复（LP-0731）：旧位置 assets/harness/features/sidebar/actions.js:152 & ui/popup.js:1116-1123；
// 键盘聚焦侧栏行「…」按钮时按 ArrowDown / ArrowUp 展开菜单并聚焦首项或末项，关闭后回焦触发按钮。
export function handleRowMenuButtonKeyDown(
  event: RowMenuButtonKeyEventLike,
  params: {
    readonly disabled?: boolean;
    readonly onOpenMenu: (point: ContextMenuPoint, options?: RowMenuOpenOptions) => void;
  },
): boolean {
  if (params.disabled) return false;
  if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return false;
  event.preventDefault();
  event.stopPropagation();
  const rect = event.currentTarget.getBoundingClientRect();
  params.onOpenMenu(
    { x: Math.round(rect.right), y: Math.round(rect.bottom) },
    {
      restoreFocusOnClose: true,
      restoreFocusTarget: event.currentTarget as unknown as HTMLElement,
      focusEdge: event.key === "ArrowUp" ? "last" : "first",
    },
  );
  return true;
}

export interface SidebarThreadActionSlotProps {
  readonly titleText: string;
  readonly status: ResolvedSessionStatus;
  /** 兼容可选入参；按 6072e9be6 基线，右侧槽位仅展示单一主状态图标并与「…」互斥 */
  readonly badges?: ThreadSecondaryBadges;
  readonly disabled?: boolean;
  /** 设备级 session.readOnly === true 时不渲染行菜单按钮 DOM（LP-0182 按 6072e9be6 恢复） */
  readonly hideMenuButton?: boolean;
  /** 手机/触屏抽屉态下隐藏「…」按钮（保留 42px 布局占位与长按菜单），对齐 6072e9be6 layout.css:321-325 */
  readonly hideMenuOnTouch?: boolean;
  /** 当前会话行的上下文菜单是否处于展开态 */
  readonly menuOpen?: boolean;
  readonly onOpenMenu: (point: ContextMenuPoint, options?: RowMenuOpenOptions) => void;
}

/**
 * 用户要求（2026-12-17）对齐旧基线 layout.css:220-224,286-325：
 * - 最近视图与项目视图共用同一右侧操作槽：主状态图标与「…」更多按钮叠放于行尾固定 34px（手机/触屏 42px）同格中轴，
 *   垂直与下方行状态图标严格同列对齐；不再在主状态左侧额外渲染定时、后台或删除徽章胶囊；
 * - PC 悬停该行、当前行菜单展开或键盘聚焦「…」按钮时，状态图标原地隐藏（opacity-0），「…」以透明底原地显现，
 *   仅指针直接移到「…」按钮上才显示 hover 背景；
 * - 手机/触屏隐藏「…」按钮（visibility: hidden + pointer-events: none），保留占位和长按菜单，状态图标保持可见。
 */
export function SidebarThreadActionSlot({
  titleText,
  status,
  disabled = false,
  hideMenuButton = false,
  hideMenuOnTouch = false,
  menuOpen = false,
  onOpenMenu,
}: SidebarThreadActionSlotProps) {
  const canSwapWithMenu = !disabled && !hideMenuButton && !hideMenuOnTouch;
  const menuLabel = `${titleText} 的会话菜单`;

  return (
    <div
      data-thread-action-slot="true"
      className="grid h-8 w-[34px] shrink-0 place-items-center max-[760px]:w-[42px] [@media(hover:none)]:w-[42px] [@media(pointer:coarse)]:w-[42px] [&>*]:col-start-1 [&>*]:row-start-1"
    >
      <span
        data-thread-state-slot="true"
        className={cn(
          "pointer-events-none z-[1] inline-flex items-center justify-center transition-opacity duration-150",
          canSwapWithMenu &&
            (menuOpen
              ? "opacity-0"
              : "[@media(hover:hover)_and_(pointer:fine)]:group-hover/thread:opacity-0 group-has-[button[data-row-menu-button]:focus-visible]/thread:opacity-0"),
        )}
      >
        {status.state !== "idle" ? <SessionStatusIndicator status={status} /> : null}
      </span>
      {/* 按 v0.1.3 基线还原（UIP-0076 / LP-0182）：设备级只读时不渲染会话行“…”按钮 DOM；非设备只读时无障碍名称与 title 为「<标题> 的会话菜单」，并保留 aria-haspopup="menu"（桌面与手机抽屉共用）。 */}
      {!hideMenuButton ? (
        <button
          type="button"
          data-row-menu-button="true"
          disabled={disabled}
          aria-haspopup="menu"
          aria-expanded={menuOpen}
          title={menuLabel}
          aria-label={menuLabel}
          onClick={event => {
            event.preventDefault();
            event.stopPropagation();
            if (disabled) return;
            const rect = event.currentTarget.getBoundingClientRect();
            onOpenMenu({ x: Math.round(rect.right), y: Math.round(rect.bottom) }, { restoreFocusOnClose: true, restoreFocusTarget: event.currentTarget });
          }}
          onKeyDown={event => {
            handleRowMenuButtonKeyDown(event, { disabled, onOpenMenu });
          }}
          className={cn(
            // 按 v0.1.3 基线还原（UIP-0072 / UIP-0073 / UIP-0075，tokens.css:142 & layout.css:273）：会话行“…”按钮改用主前景色 text-fg（深色 rgb(212, 212, 212)、浅色 rgb(26, 28, 31)）、悬停保持透明无灰底，
            // 移除 Tailwind transition-opacity duration-150 以继承 motion-overlays.css @layer base button 规则（background-color, border-color, opacity 0.15s ease）；
            // 手机/触屏隐藏占位分支（hideMenuOnTouch / max-[760px] / hover:none / pointer:coarse）同步继承该颜色与过渡，并保持 visibility: hidden 与 pointer-events: none。
            "elves-focus-ring z-[2] inline-flex h-8 w-8 cursor-pointer items-center justify-center rounded-[var(--radius-control,8px)] border-0 bg-transparent p-0 text-fg active:enabled:opacity-65 focus-visible:opacity-100 disabled:cursor-not-allowed disabled:opacity-0",
            hideMenuOnTouch
              ? "invisible pointer-events-none"
              : cn(
                  menuOpen ? "opacity-100" : "opacity-0 [@media(hover:hover)_and_(pointer:fine)]:group-hover/thread:opacity-100",
                  "max-[760px]:invisible max-[760px]:pointer-events-none [@media(hover:none)]:invisible [@media(hover:none)]:pointer-events-none [@media(pointer:coarse)]:invisible [@media(pointer:coarse)]:pointer-events-none",
                ),
          )}
        >
          {/* 对齐 6072e9be6 shared-ui.css:352：侧栏会话行「…」操作按钮图标保持 16px。 */}
          <Icon name="moreHorizontal" size={16} />
        </button>
      ) : null}
    </div>
  );
}
