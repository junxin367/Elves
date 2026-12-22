import { Badge, Button, Icon, PopoverMenu, type PopoverMenuItem, Tooltip, cn } from "@elves/ui";
import { useEffect, useMemo, useState } from "react";
import { canTriggerDesktopUpdateAction } from "./desktopUpdateModel";
import { MobileBottomNav } from "./MobileBottomNav";
import { ChatNavIcon, LogoutNavIcon } from "./ShellIcons";
import {
  UPDATE_RING_CIRCUMFERENCE,
  UPDATE_RING_RADIUS,
  UPDATE_TOOLTIP_DELAY_MS,
  clampUpdateDownloadPercent,
  computeRingDashOffset,
  type DesktopUpdateSnapshot,
  formatDesktopUpdateBadgeText,
  formatDesktopUpdateTooltipText,
  getMainNavigationPlan,
  MACOS_TRAFFIC_LIGHTS_TOP_INSET_PX,
  MAIN_NAV_BUTTON_RADIUS_PX,
  MAIN_NAV_BUTTON_SIZE_PX,
  MAIN_NAV_PADDING_X_PX,
  MAIN_NAV_UPDATE_GAP_PX,
  MAIN_NAV_WIDTH_PX,
  type MainNavIconKey,
  type MainNavRouteId,
  MOBILE_NAV_BREAKPOINT_PX,
  resolveSafeNavRoute,
  type ShellOsPlatform,
  type ShellPlatform,
  shouldShowDesktopUpdateBadge,
} from "./shellModel";

// 用户要求 PC 主导航为 52px：36px 按钮加左右各 8px；手机网页与 Android 由 data-mobile-navigation 取消整列占位。
// 用户要求（2026-12-07）PC 独立客户端「设置」上方无弹窗直触自动更新入口：
// - 单一持久 20×20px SVG（外圆半径 r=10.2、周长 64.0885，与下方设置齿轮视觉体量齐平），全状态 0px 尺寸变化并平滑过渡；
// - 发现新版本/已下载待安装顶部居中展示紧凑版本号角标（top:-6.5px、height:13px、max-width:46px，不遮挡外圆且不越出 52px 导航）；
// - 下载中以圆环 + 中心 0~99 两位百分比显示进度，满 100% 校验态平滑切换为绿色满环轻脉冲与勾选，避免三位数拥挤。

export interface MainNavigationProps {
  /** 当前运行端：desktop(3 主项 + 设置) | web/pwa/android(仅会话 + 设置) */
  readonly platform: ShellPlatform;
  /** 操作系统标识：macos 时于左侧导航顶部预留交通灯安全留白 */
  readonly osPlatform?: ShellOsPlatform;
  /** 当前激活路由 */
  readonly activeRoute: MainNavRouteId;
  /** 切换导航路由回调 */
  readonly onSelectRoute: (routeId: MainNavRouteId) => void;
  /** 桌面本机端是否开放远程会话配置能力（默认 true） */
  readonly desktopRemoteAccess?: boolean;
  /** 是否为桌面端独立会话窗口（独立窗口不挂载自动更新入口） */
  readonly isSessionWindow?: boolean;
  /** 桌面端自动更新快照（仅 platform === "desktop" 且存在可用/已下载等更新态时在设置按钮上方 8px 展示） */
  readonly desktopUpdate?: DesktopUpdateSnapshot | null;
  /** 点击桌面端自动更新按钮回调 */
  readonly onTriggerDesktopUpdate?: () => void;
  /** Web / PWA / Android 退出登录回调（桌面本机端不展示退出登录） */
  readonly onLogout?: () => void;
  /** 退出登录请求中 */
  readonly loggingOut?: boolean;
  /** 可选受控视口宽度覆盖（便于 SSR / 测试或容器内嵌入） */
  readonly viewportWidth?: number;
  /** 可选受控粗指针无悬停覆盖 */
  readonly isCoarseNoHover?: boolean;
  /** 禁用自动切换移动端底栏（当外层已独立渲染 MobileBottomNav 时可设为 false） */
  readonly autoSwitchMobile?: boolean;
  /** 额外容器类名 */
  readonly className?: string;
}

function renderNavIcon(iconKey: MainNavIconKey) {
  switch (iconKey) {
    case "chat":
      return <ChatNavIcon size={20} />;
    case "globe":
      return <Icon name="globe" size={20} />;
    case "settings":
      return <Icon name="settings" size={20} />;
  }
}

function useResponsiveMobileMedia(enabled: boolean): { viewportWidth: number | undefined; isCoarseNoHover: boolean } {
  const [state, setState] = useState<{ viewportWidth: number | undefined; isCoarseNoHover: boolean }>(() => {
    if (!enabled || typeof window === "undefined") {
      return { viewportWidth: undefined, isCoarseNoHover: false };
    }
    const coarse = window.matchMedia?.("(hover: none) and (pointer: coarse)")?.matches === true;
    return { viewportWidth: window.innerWidth, isCoarseNoHover: coarse };
  });

  useEffect(() => {
    if (!enabled || typeof window === "undefined") return;
    const media = window.matchMedia?.(`(max-width: ${MOBILE_NAV_BREAKPOINT_PX}px), (hover: none) and (pointer: coarse)`);
    const coarseMedia = window.matchMedia?.("(hover: none) and (pointer: coarse)");

    const sync = () => {
      setState({
        viewportWidth: window.innerWidth,
        isCoarseNoHover: coarseMedia?.matches === true,
      });
    };

    sync();
    media?.addEventListener?.("change", sync);
    window.addEventListener("resize", sync, { passive: true });
    return () => {
      media?.removeEventListener?.("change", sync);
      window.removeEventListener("resize", sync);
    };
  }, [enabled]);

  return state;
}

interface DesktopUpdateNavButtonProps {
  readonly snapshot: DesktopUpdateSnapshot;
  readonly visible: boolean;
  readonly onTrigger?: () => void;
}

/**
 * 桌面本机客户端自动更新入口（紧位于底部设置按钮上方 8px）：
 * - 用户要求：全程无弹窗直触更新，仅通过 36×36px 按钮内 20×20px 单一持久 SVG 圆环、顶部版本号微胶囊与 300ms Tooltip 反馈；
 * - 下载中在圆环中心展示 0~99 两位百分比，校验/已下载待安装展示绿色勾选，失败展示错误圆点。
 * - 按 v0.1.3 基线还原（UIP-0016，desktop-update.js:162-167,295-303）：桌面主工作区常驻挂载 #desktop-update-button，常态 idle 以 hidden + display:none 隐藏且不占底栏间距。
 */
function DesktopUpdateNavButton({ snapshot, visible, onTrigger }: DesktopUpdateNavButtonProps) {
  const status = String(snapshot.status || "idle");
  const percent = clampUpdateDownloadPercent(snapshot.progressPercent);
  const badgeText = formatDesktopUpdateBadgeText(snapshot);
  const tooltipText = formatDesktopUpdateTooltipText(snapshot);
  const isChecking = status === "checking";
  const isDownloading = status === "downloading";
  const isVerifying = status === "verifying";
  const isReady = status === "ready";
  const isLaunching = status === "launching";
  const isError = status === "error";
  const isAvailable = status === "available";
  const isBusy = isChecking || isDownloading || isVerifying || isLaunching;

  const dashOffset = isVerifying ? 0 : isLaunching ? 42 : computeRingDashOffset(snapshot.progressPercent);

  return (
    <Tooltip content={tooltipText} side="right" delay={UPDATE_TOOLTIP_DELAY_MS} disabled={!visible}>
      <div hidden={!visible} className={cn("relative inline-flex items-center justify-center", !visible && "hidden")}>
        <Button
          id="desktop-update-button"
          variant="ghost"
          size="md"
          iconOnly
          hidden={!visible}
          aria-label={tooltipText}
          aria-busy={isBusy || undefined}
          data-desktop-update="true"
          data-state={status}
          onClick={() => {
            // 按 6072e9be6 恢复（LP-0593）：旧位置 assets/harness/features/desktop-update.js:354-361；
            // checking / downloading / verifying / launching 均拦截点击防误触发，不弹出正常进度提示。
            if (!visible || !canTriggerDesktopUpdateAction(snapshot)) return;
            onTrigger?.();
          }}
          style={{
            width: `${MAIN_NAV_BUTTON_SIZE_PX}px`,
            height: `${MAIN_NAV_BUTTON_SIZE_PX}px`,
            borderRadius: `${MAIN_NAV_BUTTON_RADIUS_PX}px`,
          }}
          className={cn(
            "relative overflow-visible border-0 p-0 text-muted hover:bg-hover hover:text-fg",
            !visible && "hidden",
            (isAvailable || isDownloading) && "text-fg",
            isVerifying && "text-success",
            isReady && "bg-[color-mix(in_srgb,var(--green)_15%,transparent)] text-success hover:bg-[color-mix(in_srgb,var(--green)_24%,transparent)]",
            isError && "bg-[color-mix(in_srgb,var(--danger)_15%,transparent)] text-danger hover:bg-[color-mix(in_srgb,var(--danger)_24%,transparent)]",
            isLaunching && "cursor-progress",
          )}
        >
          <span aria-hidden="true" className="relative grid h-5 w-5 place-items-center pointer-events-none">
            <svg viewBox="0 0 24 24" width={20} height={20} fill="none" className="block shrink-0 overflow-visible p-0 m-0">
              <circle
                cx={12}
                cy={12}
                r={UPDATE_RING_RADIUS}
                stroke={isDownloading || isVerifying || isLaunching ? "color-mix(in srgb, var(--text) 18%, transparent)" : "currentColor"}
                strokeWidth={1.75}
              />
              {status === "checking" || isDownloading || isVerifying || isLaunching ? (
                <g className="upd-ring-spinner">
                  <g transform="rotate(-90 12 12)">
                    <circle
                      className="upd-ring-arc"
                      cx={12}
                      cy={12}
                      r={UPDATE_RING_RADIUS}
                      stroke={status === "checking" ? "var(--muted)" : isDownloading ? "var(--accent-solid)" : "var(--green)"}
                      strokeWidth={1.85}
                      strokeLinecap="round"
                      strokeDasharray={UPDATE_RING_CIRCUMFERENCE.toFixed(4)}
                      strokeDashoffset={(status === "checking" ? 46 : dashOffset).toFixed(2)}
                    />
                  </g>
                </g>
              ) : null}
              {isAvailable ? (
                <path d="M12 7.6v8.8m-3.6-3.6L12 16.4l3.6-3.6" stroke="currentColor" strokeWidth={1.75} strokeLinecap="round" strokeLinejoin="round" />
              ) : null}
              {isReady || isVerifying || isLaunching ? (
                <path d="m8.4 12.3 2.5 2.5 4.8-5.3" stroke="currentColor" strokeWidth={1.75} strokeLinecap="round" strokeLinejoin="round" />
              ) : null}
              {isError ? (
                <>
                  <path d="M12 7.8v5.2" stroke="currentColor" strokeWidth={1.75} strokeLinecap="round" />
                  <circle cx={12} cy={16.1} r={0.9} fill="currentColor" />
                </>
              ) : null}
            </svg>
            {isDownloading ? (
              <span className="pointer-events-none absolute inset-0 grid place-items-center text-[8px] font-bold leading-none tabular-nums tracking-[-0.04em] text-fg">
                {percent}
              </span>
            ) : null}
          </span>
        </Button>

        {/* 发现新版本或已下载待安装时，在按钮顶部居中叠放紧凑版本号微胶囊，避免越出 52px 主导航 */}
        {(isAvailable || isReady) && badgeText ? (
          <Badge
            size="sm"
            variant={isReady ? "success" : "accent"}
            aria-hidden="true"
            className={cn(
              "pointer-events-none absolute -top-[6.5px] left-1/2 h-[13px] max-w-[46px] -translate-x-1/2 rounded-full border-0 px-[4.5px] text-[8.5px] font-semibold leading-[13px] tracking-[-0.02em] shadow-[0_0_0_1.5px_var(--side)]",
              isReady ? "bg-[#15803d] text-white" : "bg-accent-solid text-on-accent",
            )}
          >
            <span className="truncate">{badgeText}</span>
          </Badge>
        ) : null}

        {isError ? (
          <span aria-hidden="true" className="pointer-events-none absolute top-1 right-1 h-1.5 w-1.5 rounded-full bg-danger shadow-[0_0_0_1.5px_var(--side)]" />
        ) : null}
      </div>
    </Tooltip>
  );
}

/**
 * 工作区统一主导航组件：
 * - 桌面端（52px 宽、左右各 8px 内边距、36×36px 按钮、10px 圆角、无框 hover、`aria-current="page"`）；
 * - 桌面本机端主导航固定 2 项（会话、远程会话）+ 底部设置，并在设置按钮正上方 8px 按需渲染自动更新角标；
 * - Web / PWA 仅保留会话 + 底部设置菜单（设置 / 退出登录），绝不暴露远程会话配置或管理后台；
 * - macOS 桌面端（`data-platform="macos"`）顶部自动预留 38px 交通灯安全留白；
 * - 移动端（<= 760px / Android / 粗指针）自动切换为底部 60px 双按钮栏 `MobileBottomNav`。
 */
export function MainNavigation({
  platform,
  osPlatform = "unknown",
  activeRoute,
  onSelectRoute,
  desktopRemoteAccess = true,
  isSessionWindow = false,
  desktopUpdate = null,
  onTriggerDesktopUpdate,
  onLogout,
  loggingOut = false,
  viewportWidth,
  isCoarseNoHover,
  autoSwitchMobile = true,
  className,
}: MainNavigationProps) {
  const shouldWatchMedia = autoSwitchMobile && platform !== "desktop" && platform !== "android" && viewportWidth === undefined;
  const mediaState = useResponsiveMobileMedia(shouldWatchMedia);
  const resolvedViewportWidth = viewportWidth ?? mediaState.viewportWidth;
  const resolvedCoarse = isCoarseNoHover ?? mediaState.isCoarseNoHover;

  const plan = useMemo(
    () =>
      getMainNavigationPlan(platform, {
        desktopRemoteAccess,
        isSessionWindow,
        viewportWidth: resolvedViewportWidth,
        isCoarseNoHover: resolvedCoarse,
      }),
    [desktopRemoteAccess, isSessionWindow, platform, resolvedCoarse, resolvedViewportWidth],
  );

  const safeActiveRoute = resolveSafeNavRoute(platform, activeRoute, { desktopRemoteAccess });

  // 移动端自动切换为底部 60px 双按钮栏（桌面本机端永不触发）
  if (autoSwitchMobile && plan.useMobileBottomNav) {
    return (
      <MobileBottomNav
        platform={platform}
        activeRoute={safeActiveRoute}
        onOpenSettings={() => onSelectRoute("settings")}
        onLogout={onLogout}
        loggingOut={loggingOut}
        className={className}
      />
    );
  }

  const showUpdateBadge = shouldShowDesktopUpdateBadge(platform, desktopUpdate, { isSessionWindow });
  const effectiveDesktopUpdate: DesktopUpdateSnapshot = desktopUpdate ?? { status: "idle", visibleOnError: false };
  const isMacDesktop = platform === "desktop" && osPlatform === "macos";
  const isSettingsActive = safeActiveRoute === "settings";

  const webSettingsMenuItems: PopoverMenuItem[] = useMemo(() => {
    const items: PopoverMenuItem[] = [
      {
        id: "settings",
        label: "设置",
        icon: <Icon name="settings" size={14} />,
        selected: isSettingsActive,
        onSelect: () => onSelectRoute("settings"),
      },
    ];
    if (plan.showLogout && onLogout) {
      items.push({
        id: "logout",
        // 用户要求 PC 网页设置菜单退出项文案与旧基线 main-navigation.js:268 一致为「退出」。
        label: "退出",
        icon: <LogoutNavIcon size={14} />,
        disabled: loggingOut,
        onSelect: () => onLogout(),
      });
    }
    return items;
  }, [isSettingsActive, loggingOut, onLogout, onSelectRoute, plan.showLogout]);

  const settingsTriggerButton = (
    <Button
      variant="ghost"
      size="md"
      iconOnly
      aria-label="设置"
      aria-current={isSettingsActive ? "page" : undefined}
      data-nav-route="settings"
      onClick={platform === "desktop" ? () => onSelectRoute("settings") : undefined}
      style={{
        width: `${MAIN_NAV_BUTTON_SIZE_PX}px`,
        height: `${MAIN_NAV_BUTTON_SIZE_PX}px`,
        borderRadius: `${MAIN_NAV_BUTTON_RADIUS_PX}px`,
      }}
      className={cn("border-0 p-0 text-muted hover:bg-hover hover:text-fg", isSettingsActive && "bg-hover text-fg")}
    >
      {renderNavIcon("settings")}
    </Button>
  );

  return (
    <nav
      aria-label="主导航"
      data-slot="main-navigation"
      data-main-navigation="true"
      data-shell-platform={platform}
      data-platform={osPlatform !== "unknown" ? osPlatform : undefined}
      data-tauri-drag-region={isMacDesktop ? "" : undefined}
      style={{
        width: `${MAIN_NAV_WIDTH_PX}px`,
        paddingLeft: `${MAIN_NAV_PADDING_X_PX}px`,
        paddingRight: `${MAIN_NAV_PADDING_X_PX}px`,
        // 用户要求：macOS 桌面端（data-platform="macos"）主导航顶部预留交通灯安全留白，常规桌面端使用 12px 顶部留白
        paddingTop: isMacDesktop ? `calc(${MACOS_TRAFFIC_LIGHTS_TOP_INSET_PX}px + var(--safe-area-top, 0px))` : "max(12px, var(--safe-area-top, 0px))",
        paddingBottom: "max(12px, var(--safe-area-bottom, 0px))",
      }}
      className={cn(
        // 按 v0.1.3 基线还原（UIP-0012，style.css:115）与 LP-0340 / LP-0800 恢复：保留 .main-navigation 类名供手机全屏 inert 锁匹配，z-index 为 21。
        "main-navigation z-[21] flex h-full shrink-0 flex-col items-center justify-between bg-side shadow-[inset_-1px_0_var(--line)] select-none [-webkit-user-select:none]",
        className,
      )}
    >
      {/* 顶部主导航入口区：桌面端固定 2 项（会话、远程会话），远程端仅保留会话 */}
      <div className="flex flex-col items-center gap-2">
        {plan.primaryItems.map(item => {
          const isSelected = safeActiveRoute === item.id;
          return (
            <Tooltip key={item.id} content={item.label} side="right">
              <Button
                variant="ghost"
                size="md"
                iconOnly
                aria-label={item.label}
                aria-current={isSelected ? "page" : undefined}
                data-nav-route={item.id}
                onClick={() => onSelectRoute(item.id)}
                style={{
                  width: `${MAIN_NAV_BUTTON_SIZE_PX}px`,
                  height: `${MAIN_NAV_BUTTON_SIZE_PX}px`,
                  borderRadius: `${MAIN_NAV_BUTTON_RADIUS_PX}px`,
                }}
                className={cn("border-0 p-0 text-muted hover:bg-hover hover:text-fg", isSelected && "bg-hover text-fg")}
              >
                {renderNavIcon(item.icon)}
              </Button>
            </Tooltip>
          );
        })}
      </div>

      {/* 底部固定区：桌面本机端在设置按钮正上方 8px（gap-2）常驻挂载自动更新入口（常态 hidden / display:none，UIP-0016），底部固定设置按钮 */}
      <div className="flex flex-col items-center" style={{ gap: `${MAIN_NAV_UPDATE_GAP_PX}px` }}>
        {plan.allowDesktopUpdateEntry ? (
          <DesktopUpdateNavButton snapshot={effectiveDesktopUpdate} visible={showUpdateBadge} onTrigger={onTriggerDesktopUpdate} />
        ) : null}

        {platform === "desktop" ? (
          <Tooltip content="设置" side="right">
            {settingsTriggerButton}
          </Tooltip>
        ) : (
          <PopoverMenu
            trigger={settingsTriggerButton}
            items={webSettingsMenuItems}
            side="right"
            align="end"
            sideOffset={8}
            widthClassName="min-w-[160px]"
            menuLabel="账户与设置菜单"
          />
        )}
      </div>
    </nav>
  );
}
