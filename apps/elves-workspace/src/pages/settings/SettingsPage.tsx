import { StateBlock, TooltipProvider, cn } from "@elves/ui";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useOverlayStore, useSessionStore } from "../../stores/index";
import { ConversationNamingSection } from "./agents/ConversationNamingSection";
import { InstructionsSection } from "./agents/InstructionsSection";
import { PermissionsSection } from "./agents/PermissionsSection";
import { AndroidDiagnosticsSection } from "./android/AndroidDiagnosticsSection";
import { AndroidNotificationsSection, getAndroidNotificationOpsCount, subscribeAndroidNotificationBusy } from "./android/AndroidNotificationsSection";
import { AppearanceSection } from "./appearance/AppearanceSection";
import { HooksSection } from "./extensions/HooksSection";
import { McpSection } from "./extensions/McpSection";
import { SkillsSection } from "./extensions/SkillsSection";
import { GeneralSection } from "./general/GeneralSection";
import { ShortcutsSection } from "./general/ShortcutsSection";
import type { InstanceApiSubpageHandle } from "./instances/InstanceApiSubpage";
import { readRememberedSettingsInstance } from "./instances/InstanceRuntimeCard";
import { type InstanceApiSubpageHeaderInfo, InstancesSection } from "./instances/InstancesSection";
import {
  type SettingsNavigationContext,
  type SettingsPageId,
  type SettingsPageNavItem,
  getSettingsPageAvailability,
  getSettingsPageNavItem,
  getVisibleSettingsNavGroups,
  normalizeSettingsPageId,
  resolveInitialSettingsPage,
} from "./model/navigation";
import { type SettingsRuntimeBridge, createNoopSettingsRuntimeBridge } from "./runtimeBridge";
import { type WorkspaceSettingsAdapters, createWorkspaceSettingsAdapters } from "./settingsAdapter";
import { InstanceBrandIcon } from "./shared/InstanceSelectField";
import { SettingsNavSidebar } from "./shared/SettingsNavSidebar";

const MOBILE_EXIT_FALLBACK_MS = 220;

export interface SettingsPageProps {
  /** 初始激活子页（支持 12 子页及基线路由标识如 customization / types；登录前默认 "appearance"，登录后默认 "general"） */
  initialPage?: SettingsPageId | string;
  /** 受控当前子页 */
  activePage?: SettingsPageId | string;
  onPageChange?: (page: SettingsPageId) => void;
  /** 运行时宿主桥接（未传时自动降级为安全 noop 桥） */
  runtimeBridge?: SettingsRuntimeBridge;
  /** 可选外部注入适配器套件（未传时基于 runtimeBridge 自动创建） */
  adapters?: WorkspaceSettingsAdapters;
  /** 登录前设置页模式：顶部展示「返回登录」，隐藏/禁用需连接服务端的页面，允许离线调整外观 */
  fromLogin?: boolean;
  /**
   * 手机独立覆盖层模式（对齐 6072e9be6 main-navigation.js / dialog.js 写入的 data-settings-mobile，现由宿主 SettingsStage 写在外层节点）：
   * 控制顶部关闭按钮显隐。工作区由宿主按「非桌面客户端且（<=760px 或粗指针无悬停或 Android 容器）」传入，登录页离线设置按「Android 容器或同一媒体查询」传入。
   */
  mobileOverlay?: boolean;
  /** 平台快捷键覆写（用于跨平台预览与确定性测试） */
  isMacPlatform?: boolean;
  /** 手机端滑出退场开始前回调，通知宿主提前恢复底层原页面可见（防右滑露白） */
  onBeforeBack?: () => void;
  /** 退出设置页回调 */
  onBack?: () => void;
  /** 向宿主 main-navigation.js 注册离开守卫（如单实例 API 设置子页存在未保存修改） */
  onRegisterLeaveGuard?: (guard: (() => boolean | Promise<boolean>) | null) => void;
  /** 向宿主壳层注册带二级子页分层拦截与 165ms 滑出退场的返回处理器（对齐 6072e9be6 Android elves-native-back 退场路径） */
  onRegisterBackHandler?: (handler: (() => boolean) | null) => void;
  className?: string;
}

// 仅认定真正可见的浮层/弹层，排除设置页背后 [hidden]/[inert] 常驻工作区以及侧栏「最近会话」等裸 [role="listbox"]（与 useMobileComposerScroll.ts 口径一致）。
const ACTIVE_DOM_OVERLAY_SELECTOR = [
  "dialog[open]",
  '[role="dialog"]:not([data-ending-style])',
  '[role="alertdialog"]:not([data-ending-style])',
  '[role="menu"]:not([data-ending-style])',
  ".elves-menu-popup:not([data-ending-style])",
  '[data-base-ui-portal] [role="listbox"]:not([data-ending-style])',
  '.elves-menu-popup [role="listbox"]:not([data-ending-style])',
].join(", ");

function isVisibleActiveOverlayElement(el: Element): boolean {
  if (typeof el.closest !== "function") return true;
  return !el.closest('[hidden], [inert], [aria-hidden="true"]');
}

function hasActiveDomOverlay(): boolean {
  if (typeof document === "undefined" || typeof document.querySelectorAll !== "function") return false;
  // 排除正处于退场动效期的弹层（data-ending-style），避免刚关闭弹层后紧按 Esc / 返回键无法返回。
  const candidates = document.querySelectorAll(ACTIVE_DOM_OVERLAY_SELECTOR);
  for (const el of candidates) {
    if (isVisibleActiveOverlayElement(el)) return true;
  }
  return false;
}

function isReducedMotionPreferred(): boolean {
  try {
    return typeof window !== "undefined" && typeof window.matchMedia === "function" && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  } catch {
    return false;
  }
}

function resolveReadyNamingTarget(namingId: string, adapters: WorkspaceSettingsAdapters): { id: string; backend: "codex" | "claude" } | null {
  if (!namingId) return null;
  const cachedEnv = typeof adapters.instance.peekEnvironments === "function" ? adapters.instance.peekEnvironments() : null;
  if (cachedEnv) {
    const found = cachedEnv.instances.find(
      item =>
        item.id === namingId &&
        item.installed &&
        item.ready &&
        !item.error &&
        item.backend !== "antigravity" &&
        !(item.backend === "claude" && item.connectionMode !== "api"),
    );
    return found && (found.backend === "codex" || found.backend === "claude") ? { id: found.id, backend: found.backend } : null;
  }
  const storeInstances = useSessionStore.getState().instances;
  const found = storeInstances.find(
    item => item.id === namingId && item.connected === true && item.backend !== "antigravity" && !(item.backend === "claude" && item.connectionMode !== "api"),
  );
  return found && (found.backend === "codex" || found.backend === "claude") ? { id: found.id, backend: found.backend } : null;
}

function shouldYieldEscapeToTarget(target: EventTarget | null): boolean {
  if (!target || typeof (target as HTMLElement).getAttribute !== "function") return false;
  const el = target as HTMLInputElement;
  if (el.getAttribute("data-appearance-escape") === "restore") return true;
  const isSearchInput = el.type === "search" || el.classList?.contains?.("ui-input-search-field") || el.getAttribute("data-slot") === "search-input";
  return Boolean(isSearchInput && typeof el.value === "string" && el.value.length > 0);
}

function SettingsOuterHeader({
  currentPage,
  navItem,
  apiSubpageHeader,
}: {
  currentPage: SettingsPageId;
  navItem: SettingsPageNavItem | null;
  apiSubpageHeader: InstanceApiSubpageHeaderInfo | null;
}) {
  // 用户要求设置页主标题沿用线上基线 1.65rem（手机 1.4rem），标题下距按“无描述 36px/32px、有描述 4px+14px”精确对齐垂直槽位。
  const panelTitleClass = "m-0 text-[1.65rem] font-semibold leading-[1.35] text-fg max-[760px]:text-[1.4rem]";
  if (currentPage === "instances" && apiSubpageHeader) {
    // 用户要求按方案 B 与 A27（UIP-0257 / style.css:2899,3960-3963,4083,4102）：从会话实例进入 API 设置子页时原地切为「API 设置」主标题与实例标识，隐藏原说明文字；
    // 标题左侧不放重复返回按钮（唯一返回入口位于下方子页面包屑），页头桌面与手机统一 margin-bottom 12px、gap 8px；
    // 右侧实例标识桌面端保留 UIP-0258 圆角胶囊样式，手机窄屏（<=760px）按基线 style.css:4083 隐藏。
    return (
      <header className="mb-3 flex flex-wrap items-center justify-between gap-2" data-testid="settings-instances-api-header">
        <h2 className={panelTitleClass}>API 设置</h2>
        <span className="inline-flex max-w-full items-center gap-1.5 rounded-[8px] border border-line bg-side px-2.5 py-1 text-[length:var(--control-font-size-sm,12px)] font-medium text-fg-secondary max-[760px]:hidden">
          <InstanceBrandIcon backend={apiSubpageHeader.backend} instanceId={apiSubpageHeader.instanceId} size={14} />
          <span className="truncate">{apiSubpageHeader.label}</span>
        </span>
      </header>
    );
  }
  if (currentPage === "instances" || currentPage === "naming") {
    return (
      <header className={cn("flex flex-col", navItem?.description ? "mb-3.5 max-[760px]:mb-2.5" : "mb-9 max-[760px]:mb-8")}>
        <h2 className={panelTitleClass}>{currentPage === "instances" ? "会话实例" : "会话命名"}</h2>
        {navItem?.description ? <p className="mt-1 mb-0 text-[0.85714rem] leading-[1.5] text-fg-secondary">{navItem.description}</p> : null}
      </header>
    );
  }
  if (currentPage === "permissions") {
    // 对齐 6072e9be6 dialog.js:636 & features.css:1180,1529：权限页标题下方保留 36px（手机 32px）标题间距槽，再接内容区说明与卡片。
    return (
      <header className="mb-9 flex flex-col max-[760px]:mb-8">
        <h2 className={panelTitleClass}>权限</h2>
      </header>
    );
  }
  if (currentPage === "instructions") {
    return (
      <header className="mb-9 flex flex-col max-[760px]:mb-8">
        <h2 className={panelTitleClass}>自定义指令</h2>
      </header>
    );
  }
  return null;
}

function useSettingsBackTransition({
  rootRef,
  onBeforeBack,
  onBack,
  apiSubpageControllerRef,
}: {
  rootRef: React.RefObject<HTMLDivElement | null>;
  onBeforeBack?: () => void;
  onBack?: () => void;
  apiSubpageControllerRef: React.RefObject<InstanceApiSubpageHandle | null>;
}) {
  const leavingRef = useRef<boolean>(false);
  const leaveCleanupRef = useRef<(() => void) | null>(null);

  useEffect(() => {
    return () => {
      leaveCleanupRef.current?.();
      leaveCleanupRef.current = null;
      leavingRef.current = false;
    };
  }, []);

  const guardApiSubpageLeave = useCallback(
    async (action: () => void) => {
      const controller = apiSubpageControllerRef.current;
      if (controller && !(await controller.requestClose())) return;
      action();
    },
    [apiSubpageControllerRef],
  );

  // 用户要求（2026-12-09）：手机端返回过渡（220ms 滑入 / 165ms 滑出）开始前先通知宿主恢复底层原页面可见，
  // 避免右滑期间底部露出空白区域，再置 settingsLeaving="true"。
  const executeBack = useCallback(() => {
    if (leavingRef.current) return;
    // 滑出动画作用于宿主 SettingsStage（[data-settings-overlay][data-settings-mobile="true"]，规则见 workspace-app.css）；桌面端无该节点直接返回。
    const screen = rootRef.current?.closest?.('[data-settings-overlay][data-settings-mobile="true"]') as HTMLElement | null;
    // 数值框失焦时保存有效值；主动切页时先失焦，再卸载设置，不能吞掉最后一次编辑。（LP-0203 按 6072e9be6 恢复）
    const activeContainer = screen ?? rootRef.current;
    if (typeof document !== "undefined" && activeContainer && activeContainer.contains(document.activeElement)) {
      const activeEl = document.activeElement as HTMLElement | null;
      if (activeEl && typeof activeEl.blur === "function") {
        activeEl.blur();
      }
    }
    if (!screen || isReducedMotionPreferred()) {
      if (typeof onBack === "function") onBack();
      return;
    }
    leavingRef.current = true;
    onBeforeBack?.();
    screen.dataset.settingsLeaving = "true";
    screen.inert = true;

    let finished = false;
    let timerId: ReturnType<typeof setTimeout> | null = null;
    const detachListeners = () => {
      if (timerId !== null) {
        clearTimeout(timerId);
        timerId = null;
      }
      screen.removeEventListener("animationend", handleAnimEnd);
      screen.removeEventListener("animationcancel", handleAnimEnd);
    };
    const cleanupOnUnmount = () => {
      detachListeners();
      screen.inert = false;
      delete screen.dataset.settingsLeaving;
      leavingRef.current = false;
      leaveCleanupRef.current = null;
    };
    const finish = () => {
      if (finished) return;
      finished = true;
      detachListeners();
      // 对齐 6072e9be6 dialog.js:1113-1141 与 DESIGN.md 第 99.4 条：
      // 退场结束回调 onBack() 前严禁提前 delete screen.dataset.settingsLeaving 或解除 inert，
      // 保持 forwards 屏外终态（translate3d(100%,0,0) opacity:0）直至宿主完成路由卸载，防止异步渲染空档重播入场动画导致“关闭→再打开→再关闭”。
      onBack?.();
    };
    const handleAnimEnd = (event: AnimationEvent) => {
      if (event.target && event.target !== screen) return;
      if (event.animationName && event.animationName !== "related-session-exit") return;
      finish();
    };
    screen.addEventListener("animationend", handleAnimEnd);
    screen.addEventListener("animationcancel", handleAnimEnd);
    timerId = setTimeout(finish, MOBILE_EXIT_FALLBACK_MS);
    leaveCleanupRef.current = cleanupOnUnmount;
  }, [onBack, onBeforeBack, rootRef]);

  const requestBack = useCallback(() => {
    void guardApiSubpageLeave(executeBack);
  }, [executeBack, guardApiSubpageLeave]);

  const tryConsumeBackRequest = useCallback(
    (options?: { readonly isKeyboardEscape?: boolean; readonly target?: EventTarget | null }): boolean => {
      if (useOverlayStore.getState().hasOpenOverlay() || hasActiveDomOverlay()) return false;
      if (options?.isKeyboardEscape && shouldYieldEscapeToTarget(options.target ?? null)) return false;
      if (apiSubpageControllerRef.current?.handleEscape()) {
        return true;
      }
      if (!onBack) return false;
      requestBack();
      return true;
    },
    [apiSubpageControllerRef, onBack, requestBack],
  );

  // Esc 与 Android 原生返回有序仲裁：先礼让弹窗/取色器/下拉，其次由 API 子页消费，最后返回宿主页面。
  useEffect(() => {
    if (typeof window === "undefined") return;
    const consumeIfPossible = (event: Event, isKeyboardEscape: boolean) => {
      if (event.defaultPrevented) return;
      if (!tryConsumeBackRequest({ isKeyboardEscape, target: event.target })) return;
      event.preventDefault();
      event.stopImmediatePropagation();
    };
    const handleEscape = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.isComposing) return;
      consumeIfPossible(event, true);
    };
    const handleNativeBack = (event: Event) => consumeIfPossible(event, false);
    window.addEventListener("keydown", handleEscape, true);
    window.addEventListener("elves-native-back", handleNativeBack, true);
    return () => {
      window.removeEventListener("keydown", handleEscape, true);
      window.removeEventListener("elves-native-back", handleNativeBack, true);
    };
  }, [tryConsumeBackRequest]);

  return { guardApiSubpageLeave, requestBack, tryConsumeBackRequest };
}

/**
 * 统一设置与外观主页面（React 19 + @elves/ui）：
 * - 完整承载 4 组 12 子页（个人：常规/外观/快捷键；智能体：会话实例/会话命名/权限/自定义指令；扩展：Skills/MCP/钩子；设备工具仅 Android：通知事件/诊断日志）；
 * - 用户要求普通设置改动即保存；输入校验和原有共享设置回执不依赖页面返回或“完成”按钮；
 * - 悬停/聚焦按需预读目标页数据，挂载时不并发全量扫描全部扩展；
 * - 根节点声明 data-workspace-surface="page"，在自定义背景图下画布透明、内容卡片半透明透出。
 */
export function SettingsPage({
  initialPage,
  activePage: controlledActivePage,
  onPageChange,
  runtimeBridge: providedBridge,
  adapters: providedAdapters,
  fromLogin = false,
  mobileOverlay = false,
  isMacPlatform,
  onBeforeBack,
  onBack,
  onRegisterLeaveGuard,
  onRegisterBackHandler,
  className,
}: SettingsPageProps) {
  const bridge = useMemo(() => providedBridge ?? createNoopSettingsRuntimeBridge(), [providedBridge]);
  const adapters = useMemo(() => providedAdapters ?? createWorkspaceSettingsAdapters({ runtimeBridge: bridge }), [providedAdapters, bridge]);

  const effectiveOnBeforeBack = onBeforeBack ?? bridge.hostActions.onBeforeBack;
  const effectiveOnBack = onBack ?? bridge.hostActions.onBack;

  const [connected, setConnected] = useState<boolean>(() => !fromLogin && bridge.platform.isConnected());
  const [readOnly, setReadOnly] = useState<boolean>(() => bridge.platform.readOnly());
  const [selectedInstanceId, setSelectedInstanceId] = useState<string>(() => readRememberedSettingsInstance(bridge.platform.authorizationScope()));
  const [apiSubpageHeader, setApiSubpageHeader] = useState<InstanceApiSubpageHeaderInfo | null>(null);
  const [focusSendShortcutToken, setFocusSendShortcutToken] = useState<number>(0);
  // 按 6072e9be6 恢复（LP-0434）：Android 通知页存在在途操作时禁用左侧通知入口并拦截重入。
  const [notificationsBusy, setNotificationsBusy] = useState<boolean>(() => getAndroidNotificationOpsCount() > 0);
  useEffect(() => {
    setNotificationsBusy(getAndroidNotificationOpsCount() > 0);
    return subscribeAndroidNotificationBusy(() => setNotificationsBusy(getAndroidNotificationOpsCount() > 0));
  }, []);

  const rootRef = useRef<HTMLDivElement | null>(null);
  const contentScrollRef = useRef<HTMLDivElement | null>(null);
  const apiSubpageControllerRef = useRef<InstanceApiSubpageHandle | null>(null);
  const preloadedInstanceScopeRef = useRef<string | null>(null);

  const navContext = useMemo<SettingsNavigationContext>(
    () => ({
      isAndroidContainer: bridge.platform.isAndroidContainer,
      fromLogin,
      connected,
      readOnly,
      capabilities: { ...bridge.platform.capabilities },
    }),
    [bridge.platform.isAndroidContainer, bridge.platform.capabilities, fromLogin, connected, readOnly],
  );

  const visibleGroups = useMemo(() => getVisibleSettingsNavGroups(navContext), [navContext]);

  const [uncontrolledPage, setUncontrolledPage] = useState<SettingsPageId>(() => resolveInitialSettingsPage(initialPage, navContext));
  const controlledRaw = controlledActivePage;
  const currentPage: SettingsPageId = useMemo(() => {
    if (controlledRaw !== undefined) return resolveInitialSettingsPage(controlledRaw, navContext);
    return getSettingsPageAvailability(uncontrolledPage, navContext).visible ? uncontrolledPage : resolveInitialSettingsPage(undefined, navContext);
  }, [controlledRaw, navContext, uncontrolledPage]);

  const currentAvailability = useMemo(() => getSettingsPageAvailability(currentPage, navContext), [currentPage, navContext]);
  const currentNavItem = useMemo(() => getSettingsPageNavItem(currentPage), [currentPage]);

  useEffect(() => {
    const syncPlatformState = () => {
      setConnected(!fromLogin && bridge.platform.isConnected());
      setReadOnly(bridge.platform.readOnly());
    };
    syncPlatformState();
    return bridge.sharedSettings.subscribe(change => {
      syncPlatformState();
      // 按 6072e9be6 恢复（LP-0700）：未挂载实例/权限/指令子页时外部实例变更同样须将缓存标脏并中止在途请求。
      adapters.instance.handleSharedSettingsChange?.(change);
      adapters.config.handleSharedSettingsChange?.(change);
    });
  }, [adapters.config, adapters.instance, bridge, fromLogin]);

  // 用户要求可行时提前准备实例设置；只预读本次当前实例，点击实例页时复用缓存或同一请求，不扫描其他 CLI。（LP-0438 按 6072e9be6 恢复）
  useEffect(() => {
    if (fromLogin || !connected) return;
    const scope = bridge.platform.authorizationScope();
    if (preloadedInstanceScopeRef.current === scope) return;
    const targetInstance = selectedInstanceId || readRememberedSettingsInstance(scope);
    if (!targetInstance) return;
    preloadedInstanceScopeRef.current = scope;
    void adapters.instance.readInstanceSettings(targetInstance, "general", { background: true }).catch(() => {});
  }, [adapters.instance, bridge.platform, connected, fromLogin, selectedInstanceId]);

  useEffect(() => {
    if (!onRegisterLeaveGuard) return;
    onRegisterLeaveGuard(() => (apiSubpageControllerRef.current ? apiSubpageControllerRef.current.requestClose() : true));
    return () => {
      onRegisterLeaveGuard(null);
    };
  }, [onRegisterLeaveGuard]);

  const { guardApiSubpageLeave, requestBack, tryConsumeBackRequest } = useSettingsBackTransition({
    rootRef,
    onBeforeBack: effectiveOnBeforeBack,
    onBack: effectiveOnBack,
    apiSubpageControllerRef,
  });

  useEffect(() => {
    if (!onRegisterBackHandler) return;
    onRegisterBackHandler(() => tryConsumeBackRequest({ isKeyboardEscape: false }));
    return () => {
      onRegisterBackHandler(null);
    };
  }, [onRegisterBackHandler, tryConsumeBackRequest]);

  const commitPageChange = useCallback(
    (nextPage: SettingsPageId) => {
      if (controlledRaw === undefined) setUncontrolledPage(nextPage);
      if (nextPage !== "instances") setApiSubpageHeader(null);
      onPageChange?.(nextPage);
      if (contentScrollRef.current) contentScrollRef.current.scrollTop = 0;
    },
    [controlledRaw, onPageChange],
  );

  const handleSelectPage = useCallback(
    (pageId: SettingsPageId) => {
      const normalized = normalizeSettingsPageId(pageId, currentPage);
      if (normalized === "notifications" && getAndroidNotificationOpsCount() > 0) return;
      if (normalized === currentPage && !apiSubpageHeader) return;
      void guardApiSubpageLeave(() => commitPageChange(normalized));
    },
    [apiSubpageHeader, commitPageChange, currentPage, guardApiSubpageLeave],
  );

  // 用户要求可提前准备的设置按操作意图预读：只在导航悬停或聚焦时准备目标，不因打开设置扫描全部 CLI。（LP-0437 按 6072e9be6 恢复）
  // 预读会话实例时只预读本次当前记住的单个实例，点击实例页时复用缓存或同一请求，不扫描其他 CLI。
  const preloadPageOnIntent = useCallback(
    (pageId: SettingsPageId) => {
      if (fromLogin || !bridge.platform.isConnected()) return;
      const authScope = bridge.platform.authorizationScope();
      const sharedSnap = bridge.sharedSettings.getSnapshot();
      // 按 6072e9be6 恢复（LP-0437）：旧位置 assets/harness/features/appearance/dialog.js:1597-1630；
      // 预读前校验共享设置 scope 与当前授权 scope 一致，且 naming 分支并行预读命名默认值与已配置命名实例模型目录。
      if (!authScope || sharedSnap.scope !== authScope) return;
      if (pageId === "mcp") {
        if (bridge.platform.capabilities.unifiedMcp !== false) void adapters.extension.preloadMcpMatrix().catch(() => {});
        return;
      }
      if (pageId === "skills") {
        if (bridge.platform.capabilities.unifiedSkills !== false) void adapters.extension.preloadSkillsMatrix().catch(() => {});
        return;
      }
      const targetInstance = selectedInstanceId || readRememberedSettingsInstance(authScope);
      if (pageId === "instances" && targetInstance) {
        void adapters.instance.readInstanceSettings(targetInstance, "general", { background: true }).catch(() => {});
      } else if (pageId === "permissions" && targetInstance) {
        void adapters.config.readPermissions(targetInstance, { background: true }).catch(() => {});
      } else if (pageId === "instructions" && targetInstance) {
        void adapters.config.readInstructions(targetInstance, { background: true }).catch(() => {});
      } else if (pageId === "naming" && bridge.platform.capabilities.conversationNamingMessages !== false) {
        const namingConfig = sharedSnap.settings.conversationNaming;
        const namingId =
          namingConfig &&
          typeof namingConfig === "object" &&
          !Array.isArray(namingConfig) &&
          typeof (namingConfig as Record<string, unknown>).instanceId === "string"
            ? String((namingConfig as Record<string, unknown>).instanceId).trim()
            : "";
        const namingTarget = namingId ? resolveReadyNamingTarget(namingId, adapters) : null;
        void Promise.all([
          adapters.shared.readConversationNamingDefaults(undefined, { background: true }),
          namingTarget
            ? adapters.shared.readInstanceModels({
                instanceId: namingTarget.id,
                backend: namingTarget.backend,
                includeAvailable: true,
                background: true,
              })
            : Promise.resolve(null),
        ]).catch(() => {});
      }
    },
    [adapters, bridge, fromLogin, selectedInstanceId],
  );

  const handleJumpToSendShortcut = useCallback(() => {
    void guardApiSubpageLeave(() => {
      commitPageChange("general");
      setFocusSendShortcutToken(prev => prev + 1);
    });
  }, [commitPageChange, guardApiSubpageLeave]);

  const handleSubpageTitleChange = useCallback((info: InstanceApiSubpageHeaderInfo | null) => {
    setApiSubpageHeader(info);
    if (info && contentScrollRef.current) contentScrollRef.current.scrollTop = 0;
  }, []);

  const renderActiveSection = () => {
    if (fromLogin && currentNavItem?.requiresConnection) {
      return <StateBlock kind="empty" title="登录后可配置此项" description={currentAvailability.disabledReason || "登录并连接到 Harness 服务后可配置此项。"} />;
    }
    switch (currentPage) {
      case "general":
        return <GeneralSection bridge={bridge} fromLogin={fromLogin} focusSendShortcutToken={focusSendShortcutToken} isMacPlatform={isMacPlatform} />;
      case "appearance":
        return <AppearanceSection bridge={bridge} />;
      case "shortcuts":
        return <ShortcutsSection bridge={bridge} onJumpToSendShortcut={handleJumpToSendShortcut} isMacPlatform={isMacPlatform} />;
      case "instances":
        return (
          <InstancesSection
            runtimeBridge={bridge}
            adapters={adapters}
            active
            selectedInstanceId={selectedInstanceId}
            onSelectedInstanceChange={setSelectedInstanceId}
            onSubpageTitleChange={handleSubpageTitleChange}
            apiSubpageControllerRef={apiSubpageControllerRef}
          />
        );
      case "naming":
        return <ConversationNamingSection runtimeBridge={bridge} adapters={adapters} active />;
      case "permissions":
        return <PermissionsSection runtimeBridge={bridge} adapters={adapters} active preferredInstanceId={selectedInstanceId} />;
      case "instructions":
        return <InstructionsSection runtimeBridge={bridge} adapters={adapters} active preferredInstanceId={selectedInstanceId} />;
      case "skills":
        return <SkillsSection bridge={bridge} adapter={adapters.extension} active />;
      case "mcp":
        return <McpSection bridge={bridge} adapter={adapters.extension} active />;
      case "hooks":
        return (
          <HooksSection
            bridge={bridge}
            adapter={adapters.instance}
            selectedInstanceId={selectedInstanceId}
            onSelectedInstanceChange={setSelectedInstanceId}
            active
          />
        );
      case "notifications":
        return <AndroidNotificationsSection bridge={bridge} fromLogin={fromLogin} />;
      case "diagnostics":
        return <AndroidDiagnosticsSection bridge={bridge} fromLogin={fromLogin} />;
      default:
        return <GeneralSection bridge={bridge} fromLogin={fromLogin} focusSendShortcutToken={focusSendShortcutToken} isMacPlatform={isMacPlatform} />;
    }
  };

  return (
    <TooltipProvider delay={300}>
      {/* 用户要求：桌面端与手机端统一采用左侧竖排导航 + 右侧内容双栏布局，手机端不改为顶部横滑 Tab。 */}
      <div
        ref={rootRef}
        data-testid="settings-page"
        data-workspace-surface="page"
        data-from-login={fromLogin ? "true" : undefined}
        className={cn("flex h-full min-h-0 w-full overflow-hidden bg-bg text-fg", className)}
      >
        <SettingsNavSidebar
          groups={visibleGroups}
          currentPage={currentPage}
          navContext={navContext}
          fromLogin={fromLogin}
          showBackAction={fromLogin || Boolean(effectiveOnBack)}
          mobileOverlay={mobileOverlay}
          notificationsBusy={notificationsBusy}
          onSelectPage={handleSelectPage}
          onPreloadPage={preloadPageOnIntent}
          onRequestBack={requestBack}
        />

        <div
          ref={contentScrollRef}
          data-testid="settings-content-scroll"
          // 对齐基线 6072e9be6（features.css:508）：安全区落在滚动容器外边界而非内部 padding，防止页面上滑时文字穿透 Android 沉浸式状态栏，同时保持外层 bg-bg 通顶通底。
          className={cn(
            "flex min-h-0 min-w-0 flex-1 flex-col overflow-y-auto",
            "mt-[var(--safe-area-top,0px)] mr-[var(--safe-area-right,0px)] mb-[var(--safe-area-bottom,0px)] pt-8 pb-10 max-[760px]:py-5",
          )}
        >
          {/* 用户要求（UIP-0240 / A27）：右侧设置页内容保留 1000px 上限并相对整个软件可视区域精确居中（继承顶层 --main-nav-width: 52px，1920px 视口左右各 460px，登录前无主导航回退 0px）；手机端（<=760px）切为左右 16px 紧凑对称边距，自定义指令页撑满可视剩余高度。须与 workspace-app.css [data-slot="elves-workspace-app"] 同步核对。 */}
          <div
            className={cn(
              "flex w-[calc(100%-56px)] max-w-[1000px] flex-col min-[761px]:ms-[max(28px,calc(50vw-var(--main-nav-width,0px)-222px-min(500px,max(0px,(100%-56px)/2))))]",
              "max-[760px]:mx-4 max-[760px]:w-auto max-[760px]:max-w-none",
              currentPage === "instructions" && "min-h-full flex-1",
            )}
          >
            <SettingsOuterHeader currentPage={currentPage} navItem={currentNavItem} apiSubpageHeader={apiSubpageHeader} />
            {/* 对齐 6072e9be6 dialog.js:585-625：左侧一级分类切换直接切换不加滑入动画；仅二级钻取子页（如实例 API 子页/Android 通知子页）使用 .appearance-subpage */}
            {renderActiveSection()}
          </div>
        </div>
      </div>
    </TooltipProvider>
  );
}
