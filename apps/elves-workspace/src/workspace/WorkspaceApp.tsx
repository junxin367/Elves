import { Button, GlobalTextContextMenu, Icon, SkeletonLine, Tooltip, cn } from "@elves/ui";
import { type CSSProperties, type ComponentType, Suspense, type TransitionEvent, lazy, useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  type CenterReadingAnchor,
  DEFAULT_LEFT_PANEL_WIDTH_PX,
  type PanelPushControllerState,
  alignCenterReadingAnchor,
  captureCenterReadingAnchor,
  createOffscreenFreezeController,
  resolveMainTranscriptElements,
} from "../engines/panel/index";
import { createPanelPushController } from "../engines/panel/panelPushController";
import type { ScrollAnchorController } from "../engines/virtual/index";
import type { RemoteAccessPageProps } from "../pages/remote-access/index";
import type { ScheduledTasksPageProps } from "../pages/scheduled-tasks/index";
import type { SettingsPageProps } from "../pages/settings/index";
import { ConversationPane, type ConversationPaneProps } from "./conversation/index";
import { READER_DEFAULT_WIDTH, WorkspaceReader, type WorkspaceReaderProps, resolveEffectiveReaderWidth, useReaderStore } from "./reader/index";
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
import { SettingsStage, useSettingsStageTransition } from "./shell/SettingsStage";

const LazyScheduledTasksPage = lazy(() => import("../pages/scheduled-tasks/index").then(mod => ({ default: mod.ScheduledTasksPage })));
const LazyRemoteAccessPage = lazy(() => import("../pages/remote-access/index").then(mod => ({ default: mod.RemoteAccessPage })));
// 用户要求（2026-12-16 动效对齐）：手机端打开侧栏抽屉时提前预加载并同步缓存 SettingsPage 组件，
// 消除 React.lazy 首次挂载必挂起一帧导致的 220ms 滑入白屏骨架闪现。
let resolvedSettingsPage: ComponentType<SettingsPageProps> | null = null;
let settingsModulePromise: Promise<typeof import("../pages/settings/index")> | null = null;
function preloadSettingsModule(): Promise<typeof import("../pages/settings/index")> {
  if (!settingsModulePromise) {
    settingsModulePromise = import("../pages/settings/index").then(mod => {
      resolvedSettingsPage = mod.SettingsPage;
      return mod;
    });
  }
  return settingsModulePromise;
}
const LazySettingsPage = lazy(() => preloadSettingsModule().then(mod => ({ default: mod.SettingsPage })));

// 用户要求遮罩在展开 100ms 后即可关闭，不再等待完整滑入动画；
// 仍只接受保护期后在遮罩开始并结束的独立手势，避免展开时的同一次触摸误关。
// 使用单调时钟 performance.now() 计算保护期，避免系统时钟回调或确定性测试冻结 Date.now() 导致遮罩无法关闭。
export const MOBILE_SIDEBAR_BACKDROP_GUARD_MS = 100;

function readMonotonicNowMs(): number {
  return typeof performance !== "undefined" && typeof performance.now === "function" ? performance.now() : Date.now();
}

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

interface WorkspaceResponsiveModes {
  readonly useMobileBottomNav: boolean;
  readonly useSidebarDrawer: boolean;
}

/**
 * 响应式壳层模式检测（严格解耦移动端底部导航与窄窗侧栏抽屉）：
 * - `useMobileBottomNav`：仅非桌面端在 <= 760px / Android / 粗指针无悬停时隐藏 52px 左主导航并在侧栏底栏渲染设置/退出；
 * - `useSidebarDrawer`：所有平台（含 desktop 窄窗 <= 760px）均切入侧栏抽屉模式，防止 390px 桌面正文被挤成窄竖条。
 */
function useWorkspaceResponsiveModes(navigation: WorkspaceAppProps["navigation"]): WorkspaceResponsiveModes {
  const autoSwitch = navigation.autoSwitchMobile !== false;
  // 桌面端同样需要观测 <= 760px 视口断点以触发侧栏抽屉模式，绝不能因 platform === "desktop" 跳过监听。
  const shouldWatch = autoSwitch && navigation.viewportWidth === undefined;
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

  if (!autoSwitch) return { useMobileBottomNav: false, useSidebarDrawer: false };
  const plan = getMainNavigationPlan(navigation.platform, {
    desktopRemoteAccess: navigation.desktopRemoteAccess,
    isSessionWindow: navigation.isSessionWindow,
    viewportWidth: navigation.viewportWidth ?? mediaState.viewportWidth,
    isCoarseNoHover: navigation.isCoarseNoHover ?? mediaState.isCoarseNoHover,
  });
  return {
    useMobileBottomNav: plan.useMobileBottomNav,
    useSidebarDrawer: plan.useSidebarDrawer,
  };
}

/**
 * OPT-025：侧栏面板开关图标（带平滑淡入/淡出的 .sidebar-toggle-pane 侧栏填充面，对齐已确认原型与 DESIGN.md）。
 */
function SidebarToggleGlyph() {
  return (
    <svg
      viewBox="0 0 18 18"
      width={18}
      height={18}
      fill="none"
      stroke="currentColor"
      strokeWidth={1.5}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <rect className="sidebar-toggle-pane" x="2.25" y="3" width="4.5" height="12" rx="1.2" stroke="none" />
      <rect x="2.25" y="3" width="13.5" height="12" rx="2.2" />
      <line x1="6.75" y1="3" x2="6.75" y2="15" />
    </svg>
  );
}

/** 实测容器实时宽度，供桌面三列 Grid 按 `Math.max(320, Math.floor(available - 360))` 约束右侧阅读器最大宽度（T-07）。 */
function useElementClientWidth(ref: { readonly current: HTMLElement | null }): number {
  const [width, setWidth] = useState<number>(0);

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const syncWidth = () => {
      const measured = el.clientWidth;
      if (measured > 0) {
        setWidth(prev => (prev === measured ? prev : measured));
      }
    };
    syncWidth();
    if (typeof ResizeObserver === "function") {
      const ro = new ResizeObserver(syncWidth);
      ro.observe(el);
      return () => ro.disconnect();
    }
    return undefined;
  }, [ref]);

  return width;
}

/**
 * OPT-025 离屏严格冻结与视口正中心阅读锚定协调器：
 * - 任一侧推栏或拖拽调宽获取首个锚点令牌（0 -> 1）时：捕获视口正中心字符级阅读锚点 -> O(log N) 冻结屏外消息项 -> 启动 rAF 逐帧锚定；
 * - 用户在过渡期间主动滚轮或指针操作滚动区时，立即失效旧锚点，不与用户抢控；
 * - 全部活跃令牌释放（1 -> 0）时：停止 rAF、彻底解冻（0 残留冻结类），执行终态与次帧重测后锚点校准（漂移 < 1px）。
 */
function createPanelMotionAnchorOrchestrator(refs: {
  readonly workspaceStageRef: { readonly current: HTMLDivElement | null };
  readonly conversationScrollAnchorRef: { readonly current: ScrollAnchorController | null };
  readonly readerLockAnchorRef: { readonly current: ((token: number) => void) | undefined };
  readonly readerUnlockAnchorRef: { readonly current: ((lastToken: number) => void) | undefined };
}) {
  const offscreenFreeze = createOffscreenFreezeController();
  let activeAnchor: CenterReadingAnchor | null = null;
  let activeScrollEl: HTMLElement | null = null;
  let syncRafId: number | null = null;
  let postUnlockRafId: number | null = null;
  let removeUserScrollListeners: (() => void) | null = null;

  const stopRafLoops = () => {
    if (syncRafId !== null && typeof cancelAnimationFrame === "function") {
      cancelAnimationFrame(syncRafId);
      syncRafId = null;
    }
    if (postUnlockRafId !== null && typeof cancelAnimationFrame === "function") {
      cancelAnimationFrame(postUnlockRafId);
      postUnlockRafId = null;
    }
  };

  const detachUserScrollListeners = () => {
    if (removeUserScrollListeners) {
      removeUserScrollListeners();
      removeUserScrollListeners = null;
    }
  };

  return {
    onLockAnchor: (token: number) => {
      stopRafLoops();
      detachUserScrollListeners();
      const anchorController = refs.conversationScrollAnchorRef.current;
      const { scrollEl, listEl } = resolveMainTranscriptElements(refs.workspaceStageRef.current);
      activeScrollEl = scrollEl;
      if (scrollEl) {
        const isAutoFollowing = anchorController ? anchorController.getState().autoFollow : false;
        activeAnchor = captureCenterReadingAnchor(scrollEl, listEl, { isAutoFollowing });
        offscreenFreeze.freeze(listEl, scrollEl, { anchorEl: activeAnchor?.msgEl ?? null, pad: 3 });
        alignCenterReadingAnchor(scrollEl, activeAnchor, anchorController);

        const invalidateByUser = () => {
          activeAnchor = null;
        };
        scrollEl.addEventListener("wheel", invalidateByUser, { passive: true });
        scrollEl.addEventListener("pointerdown", invalidateByUser, { passive: true });
        removeUserScrollListeners = () => {
          scrollEl.removeEventListener("wheel", invalidateByUser);
          scrollEl.removeEventListener("pointerdown", invalidateByUser);
        };

        if (typeof requestAnimationFrame === "function") {
          const tick = () => {
            if (!activeScrollEl || !activeAnchor) {
              syncRafId = null;
              return;
            }
            alignCenterReadingAnchor(activeScrollEl, activeAnchor, refs.conversationScrollAnchorRef.current);
            syncRafId = requestAnimationFrame(tick);
          };
          syncRafId = requestAnimationFrame(tick);
        }
      } else {
        activeAnchor = null;
        offscreenFreeze.unfreeze();
      }
      anchorController?.markProgrammaticScroll();
      refs.readerLockAnchorRef.current?.(token);
    },
    onUnlockAnchor: (lastToken: number) => {
      stopRafLoops();
      detachUserScrollListeners();
      offscreenFreeze.unfreeze();
      const scrollEl = activeScrollEl;
      const anchorSnapshot = activeAnchor;
      const anchorController = refs.conversationScrollAnchorRef.current;
      if (scrollEl && scrollEl.isConnected && anchorSnapshot) {
        alignCenterReadingAnchor(scrollEl, anchorSnapshot, anchorController);
        // 解冻后为虚拟列表留出 1 帧重测缓冲并再执行一次终态对齐，杜绝次帧微偏
        if (typeof requestAnimationFrame === "function") {
          postUnlockRafId = requestAnimationFrame(() => {
            postUnlockRafId = null;
            if (scrollEl.isConnected) {
              alignCenterReadingAnchor(scrollEl, anchorSnapshot, refs.conversationScrollAnchorRef.current);
            }
          });
        }
      }
      activeAnchor = null;
      activeScrollEl = null;
      refs.readerUnlockAnchorRef.current?.(lastToken);
    },
    dispose: () => {
      stopRafLoops();
      detachUserScrollListeners();
      offscreenFreeze.unfreeze();
      activeAnchor = null;
      activeScrollEl = null;
    },
  };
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
  const [readerResizing, setReaderResizing] = useState(false);
  const settingsStage = useSettingsStageTransition();
  const mobileDrawerOpenedAtRef = useRef<number>(0);
  const backdropPointerDownRef = useRef<boolean>(false);
  const openSidebarBtnRef = useRef<HTMLButtonElement | null>(null);
  const workspaceStageRef = useRef<HTMLDivElement | null>(null);
  const conversationScrollAnchorRef = useRef<ScrollAnchorController | null>(null);
  const readerLockAnchorRef = useRef(reader?.onLockScrollAnchor);
  const readerUnlockAnchorRef = useRef(reader?.onUnlockScrollAnchor);

  useEffect(() => {
    readerLockAnchorRef.current = reader?.onLockScrollAnchor;
    readerUnlockAnchorRef.current = reader?.onUnlockScrollAnchor;
  }, [reader?.onLockScrollAnchor, reader?.onUnlockScrollAnchor]);

  const workspaceStageWidth = useElementClientWidth(workspaceStageRef);

  // OPT-025：将 O(log N) 离屏冻结与视口正中心阅读锚定协调器接入共享 panelPushController。
  const panelMotionBundle = useMemo(() => {
    const orchestrator = createPanelMotionAnchorOrchestrator({
      workspaceStageRef,
      conversationScrollAnchorRef,
      readerLockAnchorRef,
      readerUnlockAnchorRef,
    });
    const controller = createPanelPushController({
      initialLeftOpen: !sidebarCollapsed,
      onLockAnchor: orchestrator.onLockAnchor,
      onUnlockAnchor: orchestrator.onUnlockAnchor,
    });
    return { controller, orchestrator };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  const panelPushController = panelMotionBundle.controller;
  const [pushState, setPushState] = useState<PanelPushControllerState>(() => panelPushController.getState());

  useEffect(() => panelPushController.subscribe(setPushState), [panelPushController]);

  const externalConversationAnchorRef = conversation.scrollAnchorRef;
  const handleConversationScrollAnchorRef = useCallback(
    (controller: ScrollAnchorController | null) => {
      conversationScrollAnchorRef.current = controller;
      if (typeof externalConversationAnchorRef === "function") {
        externalConversationAnchorRef(controller);
      } else if (externalConversationAnchorRef && "current" in externalConversationAnchorRef) {
        (externalConversationAnchorRef as { current: ScrollAnchorController | null }).current = controller;
      }
    },
    [externalConversationAnchorRef],
  );

  useEffect(() => {
    setDesktopSidebarOpen(!sidebarCollapsed);
  }, [sidebarCollapsed]);

  useEffect(() => {
    return () => {
      panelMotionBundle.orchestrator.dispose();
      panelPushController.dispose();
    };
  }, [panelMotionBundle, panelPushController]);

  const { useMobileBottomNav, useSidebarDrawer } = useWorkspaceResponsiveModes(navigation);
  const isDesktopGrid = !useSidebarDrawer && !useMobileBottomNav;
  const sidebarExpandedWidthPx = sidebar.sidebarWidthPx ?? DEFAULT_LEFT_PANEL_WIDTH_PX;
  const readerStoreHook = reader?.store ?? useReaderStore;
  const activeScopeKey = reader?.sessionScopeKey ?? null;
  const readerOpen = readerStoreHook(s => (activeScopeKey ? s.sessions[activeScopeKey]?.open === true : false));
  const rawReaderWidth = readerStoreHook(s => (activeScopeKey ? (s.sessions[activeScopeKey]?.width ?? s.preferredWidth) : s.preferredWidth));
  const isDesktopReaderMode = !useSidebarDrawer && !useMobileBottomNav && navigation.platform !== "android" && reader?.isMobile !== true;
  const availableMainAndReaderWidth =
    workspaceStageWidth > 0
      ? Math.max(0, workspaceStageWidth - (isDesktopGrid && !navigation.isSessionWindow && desktopSidebarOpen ? sidebarExpandedWidthPx : 0))
      : 0;
  const computedReaderMaxWidth = availableMainAndReaderWidth > 0 ? Math.max(320, Math.floor(availableMainAndReaderWidth - 360)) : undefined;
  const effectiveReaderWidth = resolveEffectiveReaderWidth(rawReaderWidth ?? READER_DEFAULT_WIDTH, reader?.maxAvailableWidth ?? computedReaderMaxWidth);

  useEffect(() => {
    if (!useSidebarDrawer) {
      setMobileDrawerOpen(false);
      settingsStage.settle();
    }
  }, [settingsStage.settle, useSidebarDrawer]);

  const rawRoute = controlledRoute ?? internalRoute;
  const safeRoute = resolveSafeNavRoute(navigation.platform, rawRoute, {
    desktopRemoteAccess: navigation.desktopRemoteAccess,
  });
  const isSessionsActive = safeRoute === "sessions";
  const effectiveSidebarVisible = isSessionsActive && !navigation.isSessionWindow && (useSidebarDrawer ? mobileDrawerOpen : desktopSidebarOpen);

  const openMobileDrawer = useCallback(() => {
    mobileDrawerOpenedAtRef.current = readMonotonicNowMs();
    backdropPointerDownRef.current = false;
    void preloadSettingsModule();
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
      // 用户要求（2026-12-09）：手机端进入设置页 220ms 滑入期间保留底层原工作区可见（置 inert 禁交互），避免左侧露出空白区域；
      // 入场动画结束（SettingsStage animationend 或 280ms 兜底）后再隐藏底层工作区。
      if (useMobileBottomNav && resolved === "settings" && isSessionsActive) {
        settingsStage.beginEnter();
      } else {
        settingsStage.settle();
      }

      if (controlledRoute === undefined) {
        setInternalRoute(resolved);
      }
      // 用户要求：切进设置页时不要清空移动端抽屉状态，避免 220ms 滑入期间及返回会话页时露出正文；切往其他非会话页时再收起抽屉。
      if (resolved !== "settings" && resolved !== "sessions") {
        setMobileDrawerOpen(false);
      }
      onSelectRoute?.(resolved);
    },
    [
      controlledRoute,
      isSessionsActive,
      navigation.desktopRemoteAccess,
      navigation.platform,
      onSelectRoute,
      settingsStage.beginEnter,
      settingsStage.settle,
      useMobileBottomNav,
    ],
  );

  const handleToggleSidebar = useCallback(() => {
    if (useSidebarDrawer) {
      if (mobileDrawerOpen) closeMobileDrawer({ focus: false });
      else openMobileDrawer();
    } else {
      setDesktopSidebarOpen(prev => !prev);
    }
  }, [closeMobileDrawer, mobileDrawerOpen, openMobileDrawer, useSidebarDrawer]);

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
      // 用户要求（T-08 / session-tools.js:76）：打开空标签面板时默认展示「新建标签」功能入口（launcher），不再打开文件列表。
      state.openTab({ kind: "launcher", launcherData: reader?.launcherCapabilities ?? null }, activeScopeKey);
    }
  }, [activeScopeKey, reader?.launcherCapabilities, readerStoreHook]);

  // 挂载壳层全局输入仲裁（G-1～G-6 / W-15 / W-19 / UI-008 / 独立窗口标题同步 / F5 拦截 / Ctrl+Alt+S 新建侧边）
  useShellGlobalInput({
    ...globalInputHooks,
    isSessionsRoute: isSessionsActive,
    mobileSidebarOpen: useSidebarDrawer && mobileDrawerOpen,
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

  // 侧栏右键「打开方式 >」二级子菜单桥接：若宿主未显式注入按会话加载器，仅在目标会话匹配当前 openIn 绑定会话时安全复用（严禁借用他会话身份）。
  const bridgedLoadThreadOpenInTargets = useMemo(() => {
    if (sidebar.onLoadThreadOpenInTargets) return sidebar.onLoadThreadOpenInTargets;
    const fetchTargets = openIn?.onFetchTargets;
    const boundThreadId = openIn?.thread?.id ?? openIn?.fallbackThreadMeta?.id ?? null;
    if (!fetchTargets || !boundThreadId) return undefined;
    return async (targetThread: { readonly id: string }, signal?: AbortSignal) => {
      if (targetThread.id !== boundThreadId) return [];
      const res = await fetchTargets(signal);
      if (res && typeof res === "object" && "targets" in res) return res.targets;
      return Array.isArray(res) ? res : [];
    };
  }, [openIn?.fallbackThreadMeta?.id, openIn?.onFetchTargets, openIn?.thread?.id, sidebar.onLoadThreadOpenInTargets]);

  const bridgedOpenThreadInTarget = useMemo(() => {
    if (sidebar.onOpenThreadInTarget) return sidebar.onOpenThreadInTarget;
    const openTarget = openIn?.onOpenTarget;
    const boundThreadId = openIn?.thread?.id ?? openIn?.fallbackThreadMeta?.id ?? null;
    if (!openTarget || !boundThreadId) return undefined;
    return async (targetThread: { readonly id: string }, target: Parameters<NonNullable<WorkspaceOpenInState["onOpenTarget"]>>[0]) => {
      if (targetThread.id !== boundThreadId) return;
      await openTarget(target);
    };
  }, [openIn?.fallbackThreadMeta?.id, openIn?.onOpenTarget, openIn?.thread?.id, sidebar.onOpenThreadInTarget]);

  const wrappedSidebarProps = useMemo(
    () => ({
      ...sidebar,
      // 用户要求手机端设置与退出双按钮固定在侧栏抽屉底部（60px + --safe-area-bottom），不在主视口重复渲染。
      showMobileBottomNav: sidebar.showMobileBottomNav ?? useMobileBottomNav,
      drawerMode: useSidebarDrawer,
      isWideViewport: !useSidebarDrawer,
      threadOpenInTargets: sidebar.threadOpenInTargets ?? openIn?.targets,
      onLoadThreadOpenInTargets: bridgedLoadThreadOpenInTargets,
      onOpenThreadInTarget: bridgedOpenThreadInTarget,
      onOpenSettings: () => {
        if (useMobileBottomNav && isSessionsActive) {
          settingsStage.beginEnter();
        }
        if (sidebar.onOpenSettings) {
          sidebar.onOpenSettings();
        } else {
          handleSelectRoute("settings");
        }
      },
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
    [
      bridgedLoadThreadOpenInTargets,
      bridgedOpenThreadInTarget,
      handleSelectRoute,
      isSessionsActive,
      navigation.loggingOut,
      navigation.onLogout,
      openIn?.targets,
      settingsStage.beginEnter,
      sidebar,
      useMobileBottomNav,
      useSidebarDrawer,
    ],
  );

  // 用户要求当前会话存在后台任务时同步更新编辑框强调色发光描边、提示文字前缀与侧栏后台终端图标（shell.js:782）。
  const hasActiveBackgroundTasks = Boolean(sessionTools?.hasActiveBackgroundTasks || (sessionTools?.backgroundTasks?.length ?? 0) > 0);
  // 手机设置覆盖层滑入 / 滑出期间底层会话工作区保持可见（inert），静止后再隐藏。
  const showSessionsStageVisually = isSessionsActive || settingsStage.transition !== null;
  const mobileSettingsOverlay = useMobileBottomNav && safeRoute === "settings";
  // 同一次打开固定组件身份，首次启用实例触发工作区刷新时不能从 lazy 切到已加载组件而重置设置子页。
  const SettingsComponent = useMemo(() => (safeRoute === "settings" ? (resolvedSettingsPage ?? LazySettingsPage) : null), [safeRoute]);
  const showConversationHeader = Boolean(
    reader || conversationTitle || connectionIndicator || openIn || sessionTools || relatedHeader || !navigation.isSessionWindow,
  );
  // OPT-025：桌面三列 Grid 模式下侧栏开关收敛为工作区层全局唯一悬浮按钮 sidebar-toggle-floater（在侧栏顶栏最右与主会话顶栏最左间双向滑行）；
  // 手机与窄窗抽屉模式仍保留主会话顶栏左侧的 #open-sidebar 汉堡按钮；独立会话窗口隐藏全部侧栏入口。
  const showDesktopSidebarFloater = isDesktopGrid && !navigation.isSessionWindow;
  const showHeaderSidebarButton = useSidebarDrawer && !navigation.isSessionWindow;

  const leftPushSnap = pushState.left;
  const rightPushSnap = pushState.right;
  const isLeftVisuallyCollapsed =
    navigation.isSessionWindow === true ? true : isDesktopGrid ? (leftPushSnap.isPreparing ? leftPushSnap.open : !leftPushSnap.open) : false;
  const isLeftEntering = isDesktopGrid && !navigation.isSessionWindow && leftPushSnap.phase === "entering";
  const isLeftClosing = isDesktopGrid && !navigation.isSessionWindow && leftPushSnap.phase === "closing";

  const isRightEntering = isDesktopReaderMode && rightPushSnap.phase === "entering";
  const isRightClosingActive = isDesktopReaderMode && rightPushSnap.phase === "closing" && !rightPushSnap.isPreparing;
  const isRightVisuallyOpen = isDesktopReaderMode && (rightPushSnap.isPreparing ? !rightPushSnap.open : rightPushSnap.open);
  const isDesktopReaderTransitioning = isDesktopReaderMode && rightPushSnap.isTransitioning;

  // T-08 + OPT-025：界面上永远只留唯一一个阅读器显隐开关：
  // 静态打开归属右侧阅读器工具栏、静态关闭归属主会话顶栏、推栏过渡期间由工作区右上角固定钉住（workspace-reader-toggle-pinned）零漂移。
  const showPinnedReaderToggle = Boolean(reader && activeScopeKey) && isDesktopReaderTransitioning;
  const showHeaderReaderToggle = Boolean(reader && activeScopeKey) && isDesktopReaderMode && !readerOpen && !showPinnedReaderToggle;

  const handleWorkspaceGridTransitionEnd = useCallback(
    (event: TransitionEvent<HTMLDivElement>) => {
      if (!isDesktopGrid || event.target !== event.currentTarget) return;
      if (event.propertyName === "--workspace-reader-track") {
        const right = panelPushController.getSideState("right");
        if (right.isTransitioning && !right.isPreparing) {
          panelPushController.completeTransition("right", right.anchorToken);
        }
      } else if (event.propertyName === "--sidebar-layout-width") {
        const left = panelPushController.getSideState("left");
        if (left.isTransitioning && !left.isPreparing) {
          panelPushController.completeTransition("left", left.anchorToken);
        }
      }
    },
    [isDesktopGrid, panelPushController],
  );

  const desktopWorkspaceStyle = useMemo<CSSProperties | undefined>(() => {
    if (!isDesktopGrid) return undefined;
    return {
      "--workspace-reader-width": `${effectiveReaderWidth}px`,
      "--sidebar-expanded-width": `${sidebarExpandedWidthPx}px`,
      "--main-nav-width": useMobileBottomNav ? "0px" : "52px",
    } as CSSProperties;
  }, [effectiveReaderWidth, isDesktopGrid, sidebarExpandedWidthPx, useMobileBottomNav]);

  // 合并会话菜单回调：欢迎页按旧基线 shell.js:164 保持 #open-session-tools 可见，仅在关联会话整页（relatedHeader）隐藏。
  const effectiveSessionTools: WorkspaceSessionToolsState | undefined = useMemo(() => {
    if (relatedHeader) return { ...sessionTools, hidden: true };
    if (!sessionTools && !(reader && activeScopeKey)) return { hidden: false };
    return {
      ...sessionTools,
      hidden: false,
      onOpenFiles: sessionTools?.onOpenFiles ?? (reader && activeScopeKey ? () => handleOpenReaderKind("files") : undefined),
      onOpenChanges: sessionTools?.onOpenChanges ?? (reader && activeScopeKey ? () => handleOpenReaderKind("changes") : undefined),
      onBeforeOpen: () => {
        if (useSidebarDrawer && mobileDrawerOpen) closeMobileDrawer({ focus: false });
        sessionTools?.onBeforeOpen?.();
      },
    };
  }, [activeScopeKey, closeMobileDrawer, handleOpenReaderKind, mobileDrawerOpen, reader, relatedHeader, sessionTools, useSidebarDrawer]);

  return (
    <div
      className={cn("relative flex h-full min-h-0 w-full flex-row overflow-hidden bg-[var(--bg)] text-[var(--text)]", className)}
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
        ref={workspaceStageRef}
        hidden={!showSessionsStageVisually}
        inert={!isSessionsActive ? true : undefined}
        aria-hidden={!isSessionsActive ? "true" : undefined}
        style={desktopWorkspaceStyle}
        onTransitionEnd={handleWorkspaceGridTransitionEnd}
        className={cn(
          "workspace relative min-h-0 min-w-0 flex-1 overflow-hidden",
          isDesktopGrid && "workspace-desktop-grid",
          isDesktopGrid && isLeftVisuallyCollapsed && "sidebar-collapsed",
          isLeftEntering && "sidebar-entering",
          isLeftClosing && "sidebar-closing",
          useSidebarDrawer && mobileDrawerOpen && "sidebar-open",
          isRightVisuallyOpen && "workspace-reader-open",
          isRightEntering && "workspace-reader-entering",
          isRightClosingActive && "workspace-reader-closing",
          showSessionsStageVisually ? "flex" : "hidden",
        )}
        data-slot="workspace-sessions-stage"
        data-session-window={navigation.isSessionWindow ? "true" : undefined}
        data-sidebar-open={useSidebarDrawer ? (mobileDrawerOpen ? "true" : "false") : desktopSidebarOpen ? "true" : "false"}
        data-reader-open={isDesktopReaderMode && readerOpen ? "true" : "false"}
        data-reader-resizing={readerResizing ? "true" : "false"}
      >
        {useSidebarDrawer ? (
          <div
            role="presentation"
            aria-hidden="true"
            data-slot="mobile-sidebar-backdrop"
            data-open={mobileDrawerOpen ? "true" : "false"}
            onPointerDown={event => {
              if (!mobileDrawerOpen || event.target !== event.currentTarget) return;
              if (readMonotonicNowMs() - mobileDrawerOpenedAtRef.current < MOBILE_SIDEBAR_BACKDROP_GUARD_MS) {
                backdropPointerDownRef.current = false;
                return;
              }
              backdropPointerDownRef.current = true;
            }}
            onPointerUp={event => {
              if (!mobileDrawerOpen || event.target !== event.currentTarget) return;
              if (!backdropPointerDownRef.current) return;
              backdropPointerDownRef.current = false;
              closeMobileDrawer({ focus: false });
            }}
            onClick={() => {
              if (!mobileDrawerOpen) return;
              if (readMonotonicNowMs() - mobileDrawerOpenedAtRef.current < MOBILE_SIDEBAR_BACKDROP_GUARD_MS) return;
              closeMobileDrawer({ focus: false });
            }}
            // 对齐 6072e9be6 layout.css:161：移动端侧栏遮罩统一使用 #0007 半透明黑底。
            className={cn("mobile-sidebar-backdrop fixed inset-y-0 right-0 z-[19] bg-[#0007]", useMobileBottomNav ? "left-0" : "left-[52px]")}
          />
        ) : null}

        {!navigation.isSessionWindow ? (
          <div
            data-slot={useSidebarDrawer ? "mobile-sidebar-drawer" : "desktop-sidebar-column"}
            data-open={useSidebarDrawer && mobileDrawerOpen ? "true" : "false"}
            className={cn(
              // 用户要求 <= 760px 全平台（含窄窗桌面端）切入抽屉模式，宽 w-[min(80vw,320px)] 并接入 motion-shell.css 220ms/165ms 非对称动效；
              // 桌面宽屏使用三列 Grid 第 1 列（--sidebar-layout-width）真实列宽过渡，全程留在文档流内。
              useSidebarDrawer
                ? cn(
                    "mobile-sidebar-drawer fixed inset-y-0 z-[20] flex w-[min(80vw,320px)] shadow-xl",
                    useMobileBottomNav ? "left-0" : "left-[52px] max-w-[calc(100vw-52px)]",
                  )
                : "flex h-full min-h-0 min-w-0 overflow-hidden",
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

        <div className="conversation flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
          {showConversationHeader ? (
            <header
              data-slot="workspace-conversation-header"
              className={cn(
                // 对齐旧基线 layout.css:90,161,334-336,480-489：桌面 52px 最小高度、左右留白与 12px 间距；
                // OPT-025 桌面三列 Grid 模式下左内边距由 workspace-app.css 随侧栏开合在 20px ↔ 52px 间平滑过渡，配合唯一共享按钮避让标题。
                "conversation-header flex min-h-[calc(52px+var(--safe-area-top,0px))] shrink-0 items-center justify-between gap-3 border-b border-line bg-bg/90 pt-[calc(6px+var(--safe-area-top,0px))] pr-[calc(24px+var(--safe-area-right,0px))] pb-[6px]",
                showHeaderSidebarButton ? "pl-[calc(8px+var(--safe-area-left,0px))]" : "pl-[calc(24px+var(--safe-area-left,0px))]",
                "max-[760px]:min-h-[calc(48px+var(--safe-area-top,0px))] max-[760px]:gap-2 max-[760px]:pt-[calc(3px+var(--safe-area-top,0px))] max-[760px]:pr-[calc(12px+var(--safe-area-right,0px))] max-[760px]:pb-[3px] max-[760px]:pl-[calc(4px+var(--safe-area-left,0px))]",
              )}
            >
              <div className="flex min-w-0 flex-1 items-center gap-3 max-[760px]:gap-2">
                {showHeaderSidebarButton ? (
                  <Tooltip content={effectiveSidebarVisible ? "收起侧栏" : "打开侧边栏"}>
                    <Button
                      ref={openSidebarBtnRef}
                      id="open-sidebar"
                      variant="ghost"
                      size="sm"
                      iconOnly
                      aria-label={effectiveSidebarVisible ? "收起侧栏" : "打开侧边栏"}
                      aria-controls="session-sidebar"
                      aria-expanded={effectiveSidebarVisible}
                      data-action="toggle-sidebar"
                      onClick={handleToggleSidebar}
                      className="size-8 min-h-8 min-w-8 shrink-0 border-0 text-muted hover:bg-hover hover:text-fg max-[760px]:size-9 max-[760px]:min-h-9 max-[760px]:min-w-9"
                    >
                      {/* 对齐旧基线 shell.js:170：移动端与窄窗抽屉使用 18px menu 汉堡图标。 */}
                      <Icon name="menu" size={18} />
                    </Button>
                  </Tooltip>
                ) : null}

                {/* 用户要求（UI-001）：去除会话标题区状态图标（原 #thread-state 圆圈感叹号）与顶部 CLI 连接按钮；
                    用户要求已选会话顶部显示对应品牌；图标独立于标题文字，新建/欢迎页不残留旧品牌；
                    用户要求新建会话顶部说明按所选实例的本机/WSL 环境动态切换。 */}
                <div className="thread-heading flex min-w-0 flex-1 flex-col justify-center gap-[5px]">
                  <div className="flex min-w-0 items-center gap-[3px]">
                    {!creatingConversation && conversationBackend ? (
                      // 对齐 6072e9be6 conversation.css:421-422：标题栏品牌图标按 1em 与标题字号联动（PC 14px / Mobile 12px，随 --font-size 缩放）。
                      <span
                        id="thread-backend-icon"
                        data-backend={conversationBackend}
                        className="inline-flex shrink-0 items-center justify-center text-[1rem] leading-none max-[760px]:text-[0.85714rem]"
                      >
                        <InstanceBackendIcon backend={conversationBackend} size="1em" />
                      </span>
                    ) : null}
                    <h2 id="thread-title" className="m-0 min-w-0 truncate text-[1rem] font-semibold [line-height:normal] text-fg max-[760px]:text-[0.85714rem]">
                      {conversationTitle || "Elves"}
                    </h2>
                  </div>
                  {conversationSubtitle ? (
                    <span
                      id="thread-path"
                      title={conversationSubtitle}
                      className="truncate text-[0.71429rem] [line-height:normal] text-muted max-[760px]:text-[0.64286rem]"
                    >
                      {conversationSubtitle}
                    </span>
                  ) : null}
                </div>
              </div>

              {/* 顶栏右侧完整基线排列：关联会话附加项 -> 网络延迟探测指示 -> Open in 拆分按钮组 -> 会话菜单 -> 右上角唯一阅读器开关 */}
              <div className="flex shrink-0 items-center gap-3 max-[760px]:gap-2" data-slot="workspace-header-right">
                {relatedHeader ? <RelatedSessionHeaderExtras state={relatedHeader} /> : null}
                {connectionIndicator ? <ConnectionStateButton state={connectionIndicator} /> : null}
                {openIn ? <WorkspaceOpenInControl state={openIn} /> : null}
                <WorkspaceSessionToolsTrigger
                  state={effectiveSessionTools}
                  onOpenReaderFiles={reader && activeScopeKey ? () => handleOpenReaderKind("files") : undefined}
                  onOpenReaderChanges={reader && activeScopeKey ? () => handleOpenReaderKind("changes") : undefined}
                  readerOpen={readerOpen}
                  showReaderToggle={showHeaderReaderToggle}
                  showEmptyTrigger={!relatedHeader}
                  onToggleReader={handleToggleReader}
                />
              </div>
            </header>
          ) : null}

          <ConversationPane
            {...conversation}
            scrollAnchorRef={handleConversationScrollAnchorRef}
            className={cn("min-h-0 min-w-0 flex-1", conversation.className)}
          />
        </div>

        {/* T-07 + OPT-025：桌面三列 Grid 第 3 列直接挂载单一 WorkspaceReader，全程留在文档流内与原生垂直滚动条 0px 紧贴 */}
        {reader ? (
          <WorkspaceReader
            {...reader}
            isMobile={reader.isMobile ?? !isDesktopReaderMode}
            desktopGridManaged={isDesktopGrid && isDesktopReaderMode}
            toggleDetached={showPinnedReaderToggle}
            onResizingChange={setReaderResizing}
            maxAvailableWidth={reader.maxAvailableWidth ?? computedReaderMaxWidth}
            isAndroidContainer={reader.isAndroidContainer ?? navigation.platform === "android"}
            isDesktopClient={reader.isDesktopClient ?? navigation.platform === "desktop"}
            panelPushController={panelPushController}
          />
        ) : null}

        {/* OPT-025：桌面三列网格全局唯一左侧栏切换悬浮按钮（sidebar-toggle-floater），在侧栏右上槽位与主会话左上槽位间双向平滑滑行 */}
        {showDesktopSidebarFloater ? (
          <Tooltip content={effectiveSidebarVisible ? "收起侧栏" : "打开侧边栏"} side="bottom">
            <Button
              ref={openSidebarBtnRef}
              id="open-sidebar"
              variant="ghost"
              size="sm"
              iconOnly
              aria-label={effectiveSidebarVisible ? "收起侧栏" : "打开侧边栏"}
              aria-controls="session-sidebar"
              aria-expanded={effectiveSidebarVisible}
              data-action="toggle-sidebar"
              data-slot="sidebar-toggle-floater"
              onClick={handleToggleSidebar}
              className={cn(
                "sidebar-toggle-floater size-8 min-h-8 min-w-8 shrink-0 border-0 text-muted hover:bg-hover hover:text-fg",
                !isLeftVisuallyCollapsed && "sidebar-toggle-expanded",
              )}
            >
              <SidebarToggleGlyph />
            </Button>
          </Tooltip>
        ) : null}

        {/* OPT-025：右侧标签页推栏过渡期将唯一显隐开关固定钉在窗口右上角（right:24px, top:10px），避免随轨道漂移或出现双按钮 */}
        {showPinnedReaderToggle ? (
          <Tooltip content={readerOpen ? "隐藏标签页" : "打开标签页"} delay={300}>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              iconOnly
              data-action="toggle-reader"
              data-slot="workspace-reader-toggle-pinned"
              aria-label={readerOpen ? "隐藏标签页" : "打开标签页"}
              aria-expanded={readerOpen}
              onClick={handleToggleReader}
              className="workspace-reader-toggle workspace-reader-toggle-pinned size-8 shrink-0 border-0 text-muted hover:text-fg"
            >
              <Icon name={readerOpen ? "readerToggleExpanded" : "readerToggle"} size={18} />
            </Button>
          </Tooltip>
        ) : null}
      </div>

      {!isSessionsActive ? (
        <SettingsStage
          className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden bg-[var(--bg)]"
          data-slot="workspace-feature-stage"
          mobile={mobileSettingsOverlay}
          entering={settingsStage.transition === "entering"}
          onEnterSettled={settingsStage.settle}
        >
          <Suspense fallback={<WorkspaceRouteSkeleton />}>
            {safeRoute === "scheduled-tasks" ? <LazyScheduledTasksPage {...scheduledTasksProps} /> : null}
            {safeRoute === "remote-access" ? <LazyRemoteAccessPage {...remoteAccessProps} /> : null}
            {SettingsComponent ? (
              <SettingsComponent
                {...settingsProps}
                // 用户要求手机网页 / Android 设置页顶部保留关闭按钮：与基线 main-navigation.js:288 同口径，复用 useMobileBottomNav 判定。
                mobileOverlay={settingsProps?.mobileOverlay ?? useMobileBottomNav}
                onBeforeBack={() => {
                  settingsProps?.onBeforeBack?.();
                  if (mobileSettingsOverlay) settingsStage.beginLeave();
                }}
                onBack={() => {
                  settingsProps?.onBack?.();
                  handleSelectRoute("sessions");
                }}
              />
            ) : null}
          </Suspense>
        </SettingsStage>
      ) : null}
    </div>
  );
}
