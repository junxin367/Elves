import { Button, GlobalTextContextMenu, Icon, MOTION_ENTER_MS, SkeletonLine, Tooltip, cn } from "@elves/ui";
import { Suspense, lazy, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createPanelPushController } from "../engines/panel/panelPushController";
import type { RemoteAccessPageProps } from "../pages/remote-access/index";
import type { ScheduledTasksPageProps } from "../pages/scheduled-tasks/index";
import type { SettingsPageProps } from "../pages/settings/index";
import { ConversationPane, type ConversationPaneProps } from "./conversation/index";
import { WorkspaceReader, type WorkspaceReaderProps, useReaderStore } from "./reader/index";
import {
  ConnectionStateButton,
  InstanceBackendIcon,
  MOBILE_NAV_BREAKPOINT_PX,
  MainNavigation,
  RelatedSessionHeaderExtras,
  WorkspaceOpenInControl,
  WorkspaceSessionToolsTrigger,
  WorkspaceSidebar,
  getMainNavigationPlan,
  resolveSafeNavRoute,
  useShellGlobalInput,
  type MainNavRouteId,
  type MainNavigationProps,
  type RelatedSessionHeaderState,
  type ShellGlobalInputOptions,
  type WorkspaceConnectionIndicatorState,
  type WorkspaceOpenInState,
  type WorkspaceSessionToolsState,
  type WorkspaceSidebarProps,
} from "./shell/index";

const LazyScheduledTasksPage = lazy(() => import("../pages/scheduled-tasks/index").then(mod => ({ default: mod.ScheduledTasksPage })));
const LazyRemoteAccessPage = lazy(() => import("../pages/remote-access/index").then(mod => ({ default: mod.RemoteAccessPage })));
const LazySettingsPage = lazy(() => import("../pages/settings/index").then(mod => ({ default: mod.SettingsPage })));

// 用户要求遮罩在展开 100ms 后即可关闭，不再等待完整滑入动画；
// 仍只接受保护期后在遮罩开始并结束的独立手势，避免展开时的同一次触摸误关。
export const MOBILE_SIDEBAR_BACKDROP_GUARD_MS = 100;

function WorkspaceRouteSkeleton() {
  return (
    <div aria-busy="true" className="mx-auto flex w-full max-w-[1000px] flex-col gap-3 px-6 py-8" data-slot="workspace-route-skeleton">
      <SkeletonLine className="w-[30%]" variant="h2" />
      <SkeletonLine className="w-[85%]" />
      <SkeletonLine className="w-[62%]" variant="sub" />
    </div>
  );
}

export interface WorkspaceAppProps {
  /** 主导航配置（不含受控路由时由 WorkspaceApp 自动维护安全路由） */
  readonly navigation: Omit<MainNavigationProps, "activeRoute" | "onSelectRoute">;
  /** 受控激活路由（未传时使用内部状态，默认 sessions） */
  readonly activeRoute?: MainNavRouteId;
  readonly onSelectRoute?: (routeId: MainNavRouteId) => void;
  /** 侧栏属性 */
  readonly sidebar: Omit<WorkspaceSidebarProps, "platform" | "activeRoute" | "panelPushController">;
  /** 主对话面板属性 */
  readonly conversation: ConversationPaneProps;
  /** 右侧多标签工作区阅读器属性（可选） */
  readonly reader?: Omit<WorkspaceReaderProps, "panelPushController">;
  /** 三个独立功能页的外部数据适配 Props */
  readonly scheduledTasksProps?: ScheduledTasksPageProps;
  readonly remoteAccessProps?: RemoteAccessPageProps;
  readonly settingsProps?: SettingsPageProps;
  /** 侧栏折叠开关 */
  readonly sidebarCollapsed?: boolean;
  /** 当前会话标题（显示在顶部会话栏与独立会话窗口标题同步） */
  readonly conversationTitle?: string;
  /** 当前会话副标题路径或新建会话环境说明（#thread-path） */
  readonly conversationSubtitle?: string;
  /** 已选会话所属实例后端（用于 #thread-backend-icon；新建/欢迎页传空不渲染旧品牌） */
  readonly conversationBackend?: string | null;
  /** 是否处于新建会话态（新建态不渲染旧会话品牌图标，仅展示环境说明） */
  readonly creatingConversation?: boolean;
  /** 顶栏网络延迟探测指示器状态（#connection-state） */
  readonly connectionIndicator?: WorkspaceConnectionIndicatorState;
  /** 顶栏 Open in 拆分按钮组状态（位于会话菜单左侧，仅本机桌面非只读且外部占用不隐藏） */
  readonly openIn?: WorkspaceOpenInState;
  /** 顶栏会话菜单状态（#open-session-tools） */
  readonly sessionTools?: WorkspaceSessionToolsState;
  /** 关联会话整页顶栏附加项（思考深度 UI-004 / 只读子智能体徽章 / 返回） */
  readonly relatedHeader?: RelatedSessionHeaderState | null;
  /** 全局键盘/返回键仲裁扩展钩子（G-1～G-6 / computer-use / 引用浮层 / UI-008 popstate / 前台聚焦） */
  readonly globalInputHooks?: Partial<
    Omit<ShellGlobalInputOptions, "isSessionsRoute" | "mobileSidebarOpen" | "closeMobileSidebar" | "isSessionWindow" | "sessionTitle">
  >;
  readonly className?: string;
}

function useWorkspaceMobileNavMode(navigation: WorkspaceAppProps["navigation"]): boolean {
  const autoSwitch = navigation.autoSwitchMobile !== false;
  const shouldWatch = autoSwitch && navigation.platform !== "desktop" && navigation.platform !== "android" && navigation.viewportWidth === undefined;
  const [mediaState, setMediaState] = useState<{ viewportWidth: number | undefined; isCoarseNoHover: boolean }>(() => {
    if (!shouldWatch || typeof window === "undefined") {
      return { viewportWidth: undefined, isCoarseNoHover: false };
    }
    const coarse = window.matchMedia?.("(hover: none) and (pointer: coarse)")?.matches === true;
    return { viewportWidth: window.innerWidth, isCoarseNoHover: coarse };
  });

  useEffect(() => {
    if (!shouldWatch || typeof window === "undefined") return;
    const media = window.matchMedia?.(`(max-width: ${MOBILE_NAV_BREAKPOINT_PX}px), (hover: none) and (pointer: coarse)`);
    const coarseMedia = window.matchMedia?.("(hover: none) and (pointer: coarse)");
    const sync = () => {
      setMediaState({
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
  }, [shouldWatch]);

  if (!autoSwitch) return false;
  const plan = getMainNavigationPlan(navigation.platform, {
    desktopRemoteAccess: navigation.desktopRemoteAccess,
    isSessionWindow: navigation.isSessionWindow,
    viewportWidth: navigation.viewportWidth ?? mediaState.viewportWidth,
    isCoarseNoHover: navigation.isCoarseNoHover ?? mediaState.isCoarseNoHover,
  });
  return plan.useMobileBottomNav;
}

/**
 * Elves 完整现代声明式工作区顶层壳组件：
 * - 用户要求会话、定时任务、远程会话和设置页共享主导航右侧内容列；固定到第 1 行第 2 列，手机隐藏主导航后改回第 1 列；
 * - 用户要求手机不出现主导航：会话区用满宽度，抽屉和遮罩从屏幕左缘开始；窄 PC 客户端仍保留原生主导航；
 * - 用户要求手机端设置与退出双按钮栏固定在侧栏抽屉底部（60px + --safe-area-bottom），不在主视口底部重复渲染；
 * - 隐藏而不销毁会话 DOM（hidden + inert），实时消息和会话操作继续使用原来的实例与授权；
 *   用户要求（2026-12-09）：手机端进入设置页 220ms 滑入期间保留底层原工作区可见（置 inert 禁交互），避免左侧露出空白区域；入场动画结束后再隐藏底层工作区；
 * - 用户要求（2026-12-09）：手机端全部独立整页（含关联会话、设置页、文件、变更、后台任务、子智能体列表、侧边创建页）统一引用 --motion-* 动效 Token（220ms 弹入 / 165ms 弹出）；
 * - 用户要求手机子页与主会话菜单按层级叠放：菜单保留在 18 层，关联正文 201 层、退出快照 299 层覆盖它；子页不提供主会话菜单入口；
 * - 用户要求 PC 网页与独立 EXE 的文件/变更在右侧多标签阅读，聊天仍可操作（OPT-025 共享单一 PanelPushController 离屏冻结真宽过渡）；
 *   用户要求标签内容与主会话共用全窗口底色/底图：面板及嵌入页不再额外铺不透明底色或重复混合图片透明度；
 *   用户要求标签按可用空间收缩，100px 为最小宽度、220px 沿用原上限；全部缩到下限后才横向溢出滚动；
 *   用户要求去除标签页 hover 高亮效果，仅保留选中态边框底色与悬停显示关闭按钮；通用按钮 hover 规则也已排除标签按钮；
 *   用户要求侧边执行时替换标签图标并保持原 14px 占位；保留 .spinner 类名兼容既有状态契约；
 *   用户要求侧边未读以 6px 蓝点替换原图标；保留 14px 占位避免标题跳动，颜色与会话栏未读蓝点一致；
 *   用户要求关闭按钮仅在对应标签悬停时显示；保留原 24px 占位，避免悬停时标题宽度跳动；键盘仍可用 Delete 关闭；
 *   用户要求工作区阅读器空标签缺省态置于面板高度 4/6 线，窄矮面板下两端留白自动归零并允许安全滚动；
 * - 用户要求独立窗口只去除左侧列表；完整标题、编辑区、会话菜单和右侧多标签保持普通页面行为；
 * - 用户要求先按右侧实际可用宽度保留正文上限，空间不足才收窄；有足够留白才以整个窗口居中；
 * - 统一挂载 G-1～G-6 全局键盘与返回键仲裁、W-15 星轨彗星相位同步、W-24 GlobalTextContextMenu 文本右键菜单。
 */
export function WorkspaceApp({
  navigation,
  activeRoute: controlledRoute,
  onSelectRoute,
  sidebar,
  conversation,
  reader,
  scheduledTasksProps,
  remoteAccessProps,
  settingsProps,
  sidebarCollapsed = false,
  conversationTitle,
  conversationSubtitle,
  conversationBackend,
  creatingConversation = false,
  connectionIndicator,
  openIn,
  sessionTools,
  relatedHeader,
  globalInputHooks,
  className,
}: WorkspaceAppProps) {
  const [internalRoute, setInternalRoute] = useState<MainNavRouteId>("sessions");
  const [desktopSidebarOpen, setDesktopSidebarOpen] = useState(!sidebarCollapsed);
  const [mobileDrawerOpen, setMobileDrawerOpen] = useState(false);
  const [mobileSettingsEntering, setMobileSettingsEntering] = useState(false);
  const mobileDrawerOpenedAtRef = useRef<number>(0);
  const backdropPointerDownRef = useRef<boolean>(false);
  const mobileSettingsTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const openSidebarBtnRef = useRef<HTMLButtonElement | null>(null);

  const panelPushController = useMemo(
    () =>
      createPanelPushController({
        initialLeftOpen: !sidebarCollapsed,
      }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [],
  );

  useEffect(() => {
    setDesktopSidebarOpen(!sidebarCollapsed);
  }, [sidebarCollapsed]);

  useEffect(() => {
    return () => {
      panelPushController.dispose();
      if (mobileSettingsTimerRef.current != null) {
        clearTimeout(mobileSettingsTimerRef.current);
      }
    };
  }, [panelPushController]);

  const useMobileBottomNav = useWorkspaceMobileNavMode(navigation);
  const readerStoreHook = reader?.store ?? useReaderStore;
  const activeScopeKey = reader?.sessionScopeKey ?? null;
  const readerOpen = readerStoreHook(s => (activeScopeKey ? s.sessions[activeScopeKey]?.open === true : false));

  useEffect(() => {
    if (!useMobileBottomNav) {
      setMobileDrawerOpen(false);
      setMobileSettingsEntering(false);
    }
  }, [useMobileBottomNav]);

  const rawRoute = controlledRoute ?? internalRoute;
  const safeRoute = resolveSafeNavRoute(navigation.platform, rawRoute, {
    desktopRemoteAccess: navigation.desktopRemoteAccess,
  });
  const isSessionsActive = safeRoute === "sessions";
  const effectiveSidebarVisible = isSessionsActive && !navigation.isSessionWindow && (useMobileBottomNav ? mobileDrawerOpen : desktopSidebarOpen);

  const openMobileDrawer = useCallback(() => {
    mobileDrawerOpenedAtRef.current = Date.now();
    backdropPointerDownRef.current = false;
    setMobileDrawerOpen(true);
  }, []);

  const closeMobileDrawer = useCallback((opts?: { focus?: boolean }) => {
    backdropPointerDownRef.current = false;
    setMobileDrawerOpen(false);
    if (opts?.focus) {
      openSidebarBtnRef.current?.focus?.();
    }
  }, []);

  const handleSelectRoute = useCallback(
    (nextRoute: MainNavRouteId) => {
      const resolved = resolveSafeNavRoute(navigation.platform, nextRoute, {
        desktopRemoteAccess: navigation.desktopRemoteAccess,
      });
      // 用户要求（2026-12-09）：手机端进入设置页 220ms 滑入期间保留底层原工作区可见（置 inert 禁交互），避免左侧露出空白区域；入场动画结束后再隐藏底层工作区。
      if (mobileSettingsTimerRef.current != null) {
        clearTimeout(mobileSettingsTimerRef.current);
        mobileSettingsTimerRef.current = null;
      }
      if (useMobileBottomNav && resolved === "settings" && isSessionsActive) {
        setMobileSettingsEntering(true);
        mobileSettingsTimerRef.current = setTimeout(() => {
          mobileSettingsTimerRef.current = null;
          setMobileSettingsEntering(false);
        }, MOTION_ENTER_MS);
      } else {
        setMobileSettingsEntering(false);
      }

      if (controlledRoute === undefined) {
        setInternalRoute(resolved);
      }
      setMobileDrawerOpen(false);
      onSelectRoute?.(resolved);
    },
    [controlledRoute, isSessionsActive, navigation.desktopRemoteAccess, navigation.platform, onSelectRoute, useMobileBottomNav],
  );

  const handleToggleSidebar = useCallback(() => {
    if (useMobileBottomNav) {
      if (mobileDrawerOpen) closeMobileDrawer({ focus: false });
      else openMobileDrawer();
    } else {
      setDesktopSidebarOpen(prev => !prev);
    }
  }, [closeMobileDrawer, mobileDrawerOpen, openMobileDrawer, useMobileBottomNav]);

  const handleOpenReaderKind = useCallback(
    (kind: "files" | "changes") => {
      if (!activeScopeKey) return;
      readerStoreHook.getState().openTab({ kind }, activeScopeKey);
    },
    [activeScopeKey, readerStoreHook],
  );

  const handleToggleReader = useCallback(() => {
    if (!activeScopeKey) return;
    const state = readerStoreHook.getState();
    const session = state.sessions[activeScopeKey];
    if (session?.open) {
      state.setPanelOpen(false, activeScopeKey);
    } else if (session && session.tabs.length > 0) {
      state.setPanelOpen(true, activeScopeKey);
    } else {
      state.openTab({ kind: "files" }, activeScopeKey);
    }
  }, [activeScopeKey, readerStoreHook]);

  // 挂载壳层全局输入仲裁（G-1～G-6 / W-15 / W-19 / UI-008 / 独立窗口标题同步 / F5 拦截 / Ctrl+Alt+S 新建侧边）
  useShellGlobalInput({
    ...globalInputHooks,
    isSessionsRoute: isSessionsActive,
    mobileSidebarOpen: useMobileBottomNav && mobileDrawerOpen,
    closeMobileSidebar: closeMobileDrawer,
    canReturnToSessions: globalInputHooks?.canReturnToSessions ?? !isSessionsActive,
    returnToSessions:
      globalInputHooks?.returnToSessions ??
      (() => {
        handleSelectRoute("sessions");
      }),
    isSessionWindow: navigation.isSessionWindow === true,
    sessionTitle: conversationTitle,
    syncMobileHistoryOnBack: useMobileBottomNav || navigation.platform === "android",
  });

  const wrappedSidebarProps = useMemo(
    () => ({
      ...sidebar,
      // 用户要求手机端设置与退出双按钮固定在侧栏抽屉底部（60px + --safe-area-bottom），不在主视口重复渲染。
      showMobileBottomNav: sidebar.showMobileBottomNav ?? useMobileBottomNav,
      onOpenSettings: sidebar.onOpenSettings ?? (() => handleSelectRoute("settings")),
      onLogout: sidebar.onLogout ?? navigation.onLogout,
      loggingOut: sidebar.loggingOut ?? navigation.loggingOut,
      onSelectThread: (thread: Parameters<NonNullable<WorkspaceSidebarProps["onSelectThread"]>>[0]) => {
        setMobileDrawerOpen(false);
        sidebar.onSelectThread?.(thread);
      },
      onNewSession: sidebar.onNewSession
        ? () => {
            setMobileDrawerOpen(false);
            sidebar.onNewSession?.();
          }
        : undefined,
      onNewSessionInProject: sidebar.onNewSessionInProject
        ? (project: Parameters<NonNullable<WorkspaceSidebarProps["onNewSessionInProject"]>>[0]) => {
            setMobileDrawerOpen(false);
            sidebar.onNewSessionInProject?.(project);
          }
        : undefined,
    }),
    [handleSelectRoute, navigation.loggingOut, navigation.onLogout, sidebar, useMobileBottomNav],
  );

  // 用户要求当前会话存在后台任务时同步更新编辑框强调色发光描边、提示文字前缀与侧栏后台终端图标（shell.js:782）。
  const hasActiveBackgroundTasks = Boolean(sessionTools?.hasActiveBackgroundTasks || (sessionTools?.backgroundTasks?.length ?? 0) > 0);
  const showSessionsStageVisually = isSessionsActive || mobileSettingsEntering;
  const showConversationHeader = Boolean(
    reader || conversationTitle || connectionIndicator || openIn || sessionTools || relatedHeader || !navigation.isSessionWindow,
  );

  // 合并会话菜单回调：当宿主未显式覆写 onOpenFiles / onOpenChanges 且存在阅读器时自动衔接右侧阅读器
  const effectiveSessionTools: WorkspaceSessionToolsState | undefined = useMemo(() => {
    if (!sessionTools && !(reader && activeScopeKey)) return undefined;
    return {
      ...sessionTools,
      onOpenFiles: sessionTools?.onOpenFiles ?? (reader && activeScopeKey ? () => handleOpenReaderKind("files") : undefined),
      onOpenChanges: sessionTools?.onOpenChanges ?? (reader && activeScopeKey ? () => handleOpenReaderKind("changes") : undefined),
      onBeforeOpen: () => {
        if (useMobileBottomNav && mobileDrawerOpen) closeMobileDrawer({ focus: false });
        sessionTools?.onBeforeOpen?.();
      },
    };
  }, [activeScopeKey, closeMobileDrawer, handleOpenReaderKind, mobileDrawerOpen, reader, sessionTools, useMobileBottomNav]);

  return (
    <div
      className={cn("flex h-full min-h-0 w-full flex-row overflow-hidden bg-[var(--bg)] text-[var(--text)]", className)}
      data-platform={navigation.osPlatform}
      data-mobile-nav={useMobileBottomNav ? "true" : "false"}
      data-mobile-navigation={useMobileBottomNav ? "true" : "false"}
      data-has-background-tasks={hasActiveBackgroundTasks ? "true" : "false"}
      data-slot="elves-workspace-app"
    >
      {/* W-24：全工作区挂载自定义文本右键菜单（方案 B），替代浏览器原生菜单 */}
      <GlobalTextContextMenu />

      {/* 非移动端保留固定 52px 左侧主导航；手机网页与 Android 取消整列占位，设置与退出统一归入侧栏抽屉底部 */}
      {!useMobileBottomNav ? (
        <MainNavigation {...navigation} autoSwitchMobile={false} activeRoute={safeRoute} onSelectRoute={handleSelectRoute} className={navigation.className} />
      ) : null}

      {/* 会话工作区层常驻挂载：切往定时任务/远程会话/设置时仅 hidden + inert 隐藏，严禁卸载草稿与保活 HTML iframe */}
      <div
        hidden={!showSessionsStageVisually}
        inert={!isSessionsActive ? true : undefined}
        aria-hidden={!isSessionsActive ? "true" : undefined}
        className={cn(
          "workspace relative min-h-0 min-w-0 flex-1 overflow-hidden",
          useMobileBottomNav && mobileDrawerOpen && "sidebar-open",
          showSessionsStageVisually ? "flex" : "hidden",
        )}
        data-slot="workspace-sessions-stage"
        data-sidebar-open={useMobileBottomNav && mobileDrawerOpen ? "true" : "false"}
      >
        {useMobileBottomNav && mobileDrawerOpen ? (
          <div
            role="presentation"
            aria-hidden="true"
            data-slot="mobile-sidebar-backdrop"
            onPointerDown={event => {
              if (event.target !== event.currentTarget) return;
              if (Date.now() - mobileDrawerOpenedAtRef.current < MOBILE_SIDEBAR_BACKDROP_GUARD_MS) {
                backdropPointerDownRef.current = false;
                return;
              }
              backdropPointerDownRef.current = true;
            }}
            onPointerUp={event => {
              if (event.target !== event.currentTarget) return;
              if (!backdropPointerDownRef.current) return;
              backdropPointerDownRef.current = false;
              closeMobileDrawer({ focus: false });
            }}
            onClick={() => {
              if (Date.now() - mobileDrawerOpenedAtRef.current < MOBILE_SIDEBAR_BACKDROP_GUARD_MS) return;
              closeMobileDrawer({ focus: false });
            }}
            className="fixed inset-0 z-[19] bg-black/40"
          />
        ) : null}

        {!navigation.isSessionWindow ? (
          <div
            className={cn(
              useMobileBottomNav
                ? cn(
                    "fixed inset-y-0 left-0 z-[20] flex w-[280px] max-w-[85vw] shadow-xl transition-transform duration-200",
                    mobileDrawerOpen ? "translate-x-0" : "pointer-events-none -translate-x-full",
                  )
                : "flex min-h-0 shrink-0",
            )}
          >
            <WorkspaceSidebar
              {...wrappedSidebarProps}
              activeRoute={safeRoute}
              platform={navigation.platform}
              sidebarVisible={effectiveSidebarVisible}
              panelPushController={useMobileBottomNav ? undefined : panelPushController}
            />
          </div>
        ) : null}

        <div className="flex min-h-0 min-w-0 flex-1 overflow-hidden">
          <div className="conversation flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
            {showConversationHeader ? (
              <header
                data-slot="workspace-conversation-header"
                className="conversation-header flex min-h-[52px] shrink-0 items-center justify-between gap-2 border-b border-line/70 bg-bg/90 px-3"
              >
                <div className="flex min-w-0 flex-1 items-center gap-2">
                  {!navigation.isSessionWindow ? (
                    <Tooltip content={effectiveSidebarVisible ? "收起侧栏" : "展开侧栏"}>
                      <Button
                        ref={openSidebarBtnRef}
                        id="open-sidebar"
                        variant="ghost"
                        size="sm"
                        iconOnly
                        aria-label={effectiveSidebarVisible ? "收起侧栏" : "展开侧栏"}
                        aria-controls="session-sidebar"
                        aria-expanded={effectiveSidebarVisible}
                        data-action="toggle-sidebar"
                        onClick={handleToggleSidebar}
                        className="h-8 w-8 min-h-8 min-w-8 border-0 text-muted hover:bg-hover hover:text-fg"
                      >
                        <Icon name="sidebar" size={16} />
                      </Button>
                    </Tooltip>
                  ) : null}

                  {/* 用户要求（UI-001）：去除会话标题区状态图标（原 #thread-state 圆圈感叹号）与顶部 CLI 连接按钮；
                      用户要求已选会话顶部显示对应品牌；图标独立于标题文字，新建/欢迎页不残留旧品牌；
                      用户要求新建会话顶部说明按所选实例的本机/WSL 环境动态切换。 */}
                  <div className="thread-heading flex min-w-0 flex-1 flex-col justify-center">
                    <div className="flex min-w-0 items-center gap-1.5">
                      {!creatingConversation && conversationBackend ? (
                        <span id="thread-backend-icon" data-backend={conversationBackend} className="inline-flex shrink-0 items-center">
                          <InstanceBackendIcon backend={conversationBackend} size={14} />
                        </span>
                      ) : null}
                      <h2 id="thread-title" className="m-0 min-w-0 truncate text-[length:var(--control-font-size-md,13px)] font-medium leading-[1.3] text-fg">
                        {conversationTitle || "Elves"}
                      </h2>
                    </div>
                    {conversationSubtitle ? (
                      <span
                        id="thread-path"
                        title={conversationSubtitle}
                        className="truncate text-[length:var(--menu-description-font-size,11px)] leading-[1.25] text-muted"
                      >
                        {conversationSubtitle}
                      </span>
                    ) : null}
                  </div>
                </div>

                {/* 顶栏右侧完整基线排列：关联会话附加项 -> 网络延迟探测指示 -> Open in 拆分按钮组 -> 会话菜单 -> 右上角固定阅读器开关 */}
                <div className="flex shrink-0 items-center gap-1.5" data-slot="workspace-header-right">
                  {relatedHeader ? <RelatedSessionHeaderExtras state={relatedHeader} /> : null}
                  {connectionIndicator ? <ConnectionStateButton state={connectionIndicator} /> : null}
                  {openIn ? <WorkspaceOpenInControl state={openIn} /> : null}
                  <WorkspaceSessionToolsTrigger
                    state={effectiveSessionTools}
                    onOpenReaderFiles={reader && activeScopeKey ? () => handleOpenReaderKind("files") : undefined}
                    onOpenReaderChanges={reader && activeScopeKey ? () => handleOpenReaderKind("changes") : undefined}
                    readerOpen={readerOpen}
                    showReaderToggle={Boolean(reader && activeScopeKey)}
                    onToggleReader={handleToggleReader}
                  />
                </div>
              </header>
            ) : null}

            <ConversationPane {...conversation} className={cn("min-h-0 min-w-0 flex-1", conversation.className)} />
          </div>
          {reader ? (
            <div className="workspace-reader flex min-h-0 shrink-0" data-slot="workspace-reader-host">
              <WorkspaceReader
                {...reader}
                isAndroidContainer={reader.isAndroidContainer ?? navigation.platform === "android"}
                isDesktopClient={reader.isDesktopClient ?? navigation.platform === "desktop"}
                panelPushController={panelPushController}
              />
            </div>
          ) : null}
        </div>
      </div>

      {!isSessionsActive ? (
        <main className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden bg-[var(--bg)]" data-slot="workspace-feature-stage">
          <Suspense fallback={<WorkspaceRouteSkeleton />}>
            {safeRoute === "scheduled-tasks" ? <LazyScheduledTasksPage {...scheduledTasksProps} /> : null}
            {safeRoute === "remote-access" ? <LazyRemoteAccessPage {...remoteAccessProps} /> : null}
            {safeRoute === "settings" ? (
              <LazySettingsPage
                {...settingsProps}
                onBack={() => {
                  settingsProps?.onBack?.();
                  handleSelectRoute("sessions");
                }}
              />
            ) : null}
          </Suspense>
        </main>
      ) : null}
    </div>
  );
}
