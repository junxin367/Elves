import { Icon, Spinner, cn } from "@elves/ui";
import type { Ref } from "react";
import { LogoutNavIcon } from "./ShellIcons";
import { canShowLogoutAction, MOBILE_BOTTOM_NAV_HEIGHT_PX, type MainNavRouteId, type ShellPlatform } from "./shellModel";

export interface MobileBottomNavProps {
  /** 当前运行端（desktop 本机客户端严禁展示移动端底部退出登录栏） */
  readonly platform: ShellPlatform;
  /** 当前激活的主导航路由 */
  readonly activeRoute: MainNavRouteId;
  /** 点击左侧「设置」按钮 */
  readonly onOpenSettings: () => void;
  /** 移动端底栏设置按钮引用：用于从设置页返回后回焦设置入口（LP-0203 按 6072e9be6 恢复） */
  readonly settingsButtonRef?: Ref<HTMLButtonElement>;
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
export function MobileBottomNav({
  platform,
  activeRoute,
  onOpenSettings,
  settingsButtonRef,
  onLogout,
  loggingOut = false,
  disabled = false,
  className,
}: MobileBottomNavProps) {
  // 桌面本机客户端严禁显示退出登录与手机底部导航栏
  if (!canShowLogoutAction(platform)) {
    return null;
  }

  const isSettingsActive = activeRoute === "settings";
  const logoutDisabled = disabled || !onLogout || loggingOut;
  // 对齐 6072e9be6 layout.css:296-309：
  // 底栏 .footer-button 使用原生 <button> 保持 16×16px 图标、主文字色 text-fg、0.85714rem（12px）、padding 8px 与通用 8px 圆角；仅「设置」按钮为 font-medium。
  // 按 v0.1.3 基线还原（UIP-0014 手机连带）：移除 Tailwind transition 覆盖，沿用 motion-overlays.css @layer base button 规则（background-color/border-color/opacity 0.15s ease）。
  const footerButtonBaseClass =
    "elves-focus-ring relative inline-flex h-[44px] min-h-[44px] shrink-0 cursor-pointer items-center gap-2 rounded-[var(--radius-control,8px)] border-0 bg-transparent p-2 text-left text-[0.85714rem] font-normal leading-[1.2] whitespace-nowrap text-fg select-none touch-manipulation hover:enabled:bg-hover hover:enabled:text-fg";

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
        // 对齐 6072e9be6 layout.css:296-308：透明继承父级 .sidebar 底色与自定义背景（不叠加 bg-side），左右 0px 对齐侧栏 12px 内容列，仅保留顶分割线、pt-[7px] 与底部 8px+安全区。
        "mobile-sidebar-footer mt-auto flex w-full shrink-0 items-center justify-between gap-2 border-t border-line bg-transparent px-0 pt-[7px] select-none [-webkit-user-select:none]",
        className,
      )}
    >
      <button
        ref={settingsButtonRef}
        type="button"
        disabled={disabled}
        data-nav-route="settings"
        aria-current={isSettingsActive ? "page" : undefined}
        aria-label="设置"
        onClick={onOpenSettings}
        className={cn(footerButtonBaseClass, "font-medium disabled:cursor-not-allowed disabled:opacity-45", isSettingsActive && "bg-hover text-fg")}
      >
        <Icon name="settings" size={16} />
        <span>设置</span>
      </button>

      {/* 用户要求手机底栏退出登录按钮显示文案对齐旧基线 main-navigation.js:278 为「退出」，保留无障碍说明与 16px 图标。 */}
      <button
        type="button"
        disabled={logoutDisabled}
        aria-busy={loggingOut ? "true" : undefined}
        data-loading={loggingOut ? "true" : undefined}
        aria-label="退出登录"
        onClick={() => {
          if (logoutDisabled) return;
          onLogout?.();
        }}
        className={cn(footerButtonBaseClass, loggingOut ? "disabled:cursor-wait disabled:opacity-100" : "disabled:cursor-not-allowed disabled:opacity-45")}
      >
        <span className={cn("inline-flex items-center justify-center gap-2", loggingOut && "invisible")}>
          <LogoutNavIcon size={16} />
          <span>退出</span>
        </span>
        {loggingOut ? (
          <span className="pointer-events-none absolute inset-0 inline-flex items-center justify-center">
            <Spinner size={16} />
          </span>
        ) : null}
      </button>
    </nav>
  );
}
