import { Button, Icon, cn } from "@elves/ui";
import { LogoutNavIcon } from "./ShellIcons";
import { canShowLogoutAction, MOBILE_BOTTOM_NAV_HEIGHT_PX, type MainNavRouteId, type ShellPlatform } from "./shellModel";

export interface MobileBottomNavProps {
  /** 当前运行端（desktop 本机客户端严禁展示移动端底部退出登录栏） */
  readonly platform: ShellPlatform;
  /** 当前激活的主导航路由 */
  readonly activeRoute: MainNavRouteId;
  /** 点击左侧「设置」按钮 */
  readonly onOpenSettings: () => void;
  /** 点击右侧「退出登录」按钮 */
  readonly onLogout?: () => void;
  /** 退出请求进行中（锁定宽度并防重复点击） */
  readonly loggingOut?: boolean;
  /** 禁用设置或退出按钮（可选） */
  readonly disabled?: boolean;
  /** 额外容器类名 */
  readonly className?: string;
}

/**
 * 移动端底部双按钮导航栏（<= 760px 网页 / PWA / Android）：
 * - 用户要求设置、退出固定在手机会话列表底部，且从顶部分割线到侧栏最底边总高度为 60px（不含 --safe-area-bottom）：
 *   手机端（data-mobile-navigation=true）由 .mobile-sidebar-footer 独占底部留白与系统安全区，将父容器 .sidebar 的 padding-bottom 归零；
 *   高度组成：border-top 1px + padding-top 7px + .footer-button 44px + padding-bottom (8px + var(--safe-area-bottom)) = 60px + var(--safe-area-bottom)，
 *   使按钮上下分别与分割线和侧栏底边保持 8px 对称留白并维持 44px 触控热区。同步核对 .sidebar-footer 与 .sidebar 底部内边距。
 * - 用户要求手机恢复旧版底部两个独立按钮；PC 网页保留菜单，Windows 仍直接打开设置。
 * - 固定左「设置」、右「退出登录」双按钮；桌面本机客户端（platform === "desktop"）绝不渲染。
 */
export function MobileBottomNav({ platform, activeRoute, onOpenSettings, onLogout, loggingOut = false, disabled = false, className }: MobileBottomNavProps) {
  // 桌面本机客户端严禁显示退出登录与手机底部导航栏
  if (!canShowLogoutAction(platform)) {
    return null;
  }

  const isSettingsActive = activeRoute === "settings";

  return (
    <nav
      aria-label="移动端底部导航"
      data-mobile-bottom-nav="true"
      data-platform={platform}
      style={{
        minHeight: `calc(${MOBILE_BOTTOM_NAV_HEIGHT_PX}px + var(--safe-area-bottom, env(safe-area-inset-bottom, 0px)))`,
        paddingBottom: "calc(8px + var(--safe-area-bottom, env(safe-area-inset-bottom, 0px)))",
      }}
      className={cn(
        "flex w-full shrink-0 items-center justify-between gap-2 border-t border-line bg-side px-2 pt-[7px] select-none [-webkit-user-select:none]",
        className,
      )}
    >
      <Button
        variant="ghost"
        size="md"
        disabled={disabled}
        aria-current={isSettingsActive ? "page" : undefined}
        aria-label="设置"
        onClick={onOpenSettings}
        leadingIcon={<Icon name="settings" size={16} />}
        className={cn(
          "h-[44px] min-h-[44px] rounded-[10px] border-0 px-2.5 text-[13px] font-medium text-muted hover:bg-hover hover:text-fg",
          isSettingsActive && "bg-hover text-fg",
        )}
      >
        设置
      </Button>

      <Button
        variant="ghost"
        size="md"
        loading={loggingOut}
        disabled={disabled || !onLogout}
        aria-label="退出登录"
        onClick={() => onLogout?.()}
        leadingIcon={<LogoutNavIcon size={16} />}
        className="h-[44px] min-h-[44px] rounded-[10px] border-0 px-2.5 text-[13px] font-medium text-muted hover:bg-hover hover:text-fg"
      >
        退出登录
      </Button>
    </nav>
  );
}
