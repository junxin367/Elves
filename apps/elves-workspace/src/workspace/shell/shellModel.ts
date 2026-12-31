import { backgroundTaskCount, normalizeBackgroundTasks } from "../../../../../assets/harness/background-tasks.js";
import { normalizeUnixTimestampMs } from "../../../../../assets/harness/format.js";
import { copySessionId, formatSessionIdForCopy as rawFormatSessionIdForCopy } from "../../../../../assets/harness/session-id-copy.js";
import { sessionStatusPresentation, sessionWaitingDetails } from "../../../../../assets/harness/session-status.js";
import { MOBILE_SURFACE_BREAKPOINT_PX, resolveDeviceSurfaceSnapshot } from "../../../../../packages/elves-ui/src/lib/deviceSurface";
import { type FlattenedSidebarItem, flattenSidebarTree, type VirtualSidebarProjectGroup, type VirtualSidebarThread } from "../../engines/virtual/sidebarTree";
import type { SidebarThreadSummary, WorkspaceInstanceSummary } from "../../stores/sessionStore";
import { isWslExecutionInstance } from "./openInModel";

export { copySessionId };

/* ============================================================================
 * 1. 布局尺寸与跨端主导航规则（零 DOM / 零 React，供 Node 单测与组件共用）
 * ========================================================================== */

/** 桌面端左侧主导航固定宽度（36px 按钮 + 左右各 8px 内边距） */
export const MAIN_NAV_WIDTH_PX = 52;
/** 桌面端主导航图标按钮尺寸（36×36px） */
export const MAIN_NAV_BUTTON_SIZE_PX = 36;
/** 桌面端主导航左右水平内边距（左右各 8px） */
export const MAIN_NAV_PADDING_X_PX = 8;
/** 桌面端主导航按钮圆角（10px） */
export const MAIN_NAV_BUTTON_RADIUS_PX = 10;
/** 桌面端自动更新角标/入口与底部设置按钮之间的间距（8px） */
export const MAIN_NAV_UPDATE_GAP_PX = 8;
/** macOS 桌面客户端左侧主导航避让顶栏交通灯的安全顶部留白（px） */
export const MACOS_TRAFFIC_LIGHTS_TOP_INSET_PX = 38;
/** 移动端底部导航栏固定基础高度（1px 顶线 + 7px 上边距 + 44px 按钮 + 8px 下边距 = 60px，再叠加安全区） */
export const MOBILE_BOTTOM_NAV_HEIGHT_PX = 60;
/** 手机网页 / 移动端响应式切换断点（<= 760px，源自 deviceSurface.ts 单一真源） */
export const MOBILE_NAV_BREAKPOINT_PX = MOBILE_SURFACE_BREAKPOINT_PX;

/** 工作区运行端类型 */
export type ShellPlatform = "desktop" | "web" | "pwa" | "android";

/** 操作系统/容器形态（用于 macOS 顶栏交通灯安全留白等平台适配） */
export type ShellOsPlatform = "windows" | "macos" | "linux" | "android" | "ios" | "unknown";

/** 工作区主导航合法路由 ID（严格限定范围，严禁纳入代理管理器或日志页） */
export type MainNavRouteId = "sessions" | "remote-access" | "settings";

/** 主导航顶部条目路由（不含固定底部的设置） */
export type PrimaryMainNavRouteId = Exclude<MainNavRouteId, "settings">;

export type MainNavIconKey = "chat" | "globe" | "settings";

export interface MainNavItemDescriptor {
  readonly id: MainNavRouteId;
  readonly label: string;
  readonly icon: MainNavIconKey;
  readonly position: "primary" | "footer";
}

export interface MainNavigationOptions {
  /** 桌面本机端是否开放远程会话配置能力（默认 true） */
  readonly desktopRemoteAccess?: boolean;
  /** 是否处于桌面端独立会话窗口（独立会话窗口不挂载自动更新入口） */
  readonly isSessionWindow?: boolean;
  /** 视口宽度（px），用于 Web / PWA 判断是否切入移动端底部导航 */
  readonly viewportWidth?: number;
  /** 是否属于移动 OS 网页（Android/iOS/iPadOS/HarmonyOS），用于区分横屏移动网页与宽屏桌面网页 */
  readonly isMobileOs?: boolean;
  /** @deprecated UI-045：宽屏桌面 OS 网页不再因静态粗指针切换移动端底栏；保留可选字段仅兼容旧调用签名 */
  readonly isCoarseNoHover?: boolean;
}

export interface MainNavigationPlan {
  readonly platform: ShellPlatform;
  readonly primaryItems: readonly MainNavItemDescriptor[];
  readonly settingsItem: MainNavItemDescriptor;
  readonly allowedRoutes: readonly MainNavRouteId[];
  /** 桌面本机端不显示退出登录，仅 Web / PWA / Android 显示 */
  readonly showLogout: boolean;
  /** 仅桌面本机主工作区允许在设置按钮上方 8px 展示自动更新入口 */
  readonly allowDesktopUpdateEntry: boolean;
  /** 是否切换为移动端底部 60px 双按钮导航栏 */
  readonly useMobileBottomNav: boolean;
  /** 是否将左侧会话栏切换为抽屉覆盖模式（<= 760px 全平台启用，与是否隐藏主导航解耦） */
  readonly useSidebarDrawer: boolean;
}

const DESKTOP_PRIMARY_NAV_ITEMS: readonly MainNavItemDescriptor[] = Object.freeze([
  { id: "sessions", label: "会话", icon: "chat", position: "primary" },
  { id: "remote-access", label: "远程会话", icon: "globe", position: "primary" },
]);

const REMOTE_PRIMARY_NAV_ITEMS: readonly MainNavItemDescriptor[] = Object.freeze([{ id: "sessions", label: "会话", icon: "chat", position: "primary" }]);

const SETTINGS_NAV_ITEM: MainNavItemDescriptor = Object.freeze({
  id: "settings",
  label: "设置",
  icon: "settings",
  position: "footer",
});

/**
 * 判断当前环境是否应展示移动端底部双按钮栏（左「设置」、右「退出登录」）。
 * 用户要求远程会话保留在 Elves 本机 Harness 中：主导航固定为会话、远程会话；代理设置、会话管理仍由独立代理管理器承载；网页、PWA、Android 仅显示会话。切页保留当前会话、草稿、侧边标签及阅读位置。
 * 用户要求手机恢复旧版底部两个独立按钮；PC 网页保留菜单，Windows 仍直接打开设置。
 * 用户要求手机网页与 Android 无主导航：760px 沿用会话抽屉断点；移动 OS 网页与 Android 容器兼顾横屏。只移动同一个设置按钮，保留 appearance-button 的退出锁定与设置入口，不创建重复 ID。
 * 用户要求（UI-045）：统一委托 deviceSurface.ts 单一真源，桌面端与宽屏桌面 OS 网页不再因静态粗指针误切移动端底栏。
 * 用户要求（2026-12-07）：仅 PC 独立客户端主工作区（排除独立会话窗口）在左侧主导航「设置」按钮正上方提供无弹窗直触自动更新入口。按需动态加载更新模块，网页端、手机端与独立会话窗口不加载此模块。
 */
export function shouldUseMobileBottomNav(
  platform: ShellPlatform,
  options: Pick<MainNavigationOptions, "viewportWidth" | "isMobileOs" | "isCoarseNoHover"> = {},
): boolean {
  return resolveDeviceSurfaceSnapshot({
    isDesktopClient: platform === "desktop",
    isAndroidContainer: platform === "android",
    viewportWidth: options.viewportWidth,
    userAgentDataMobile: options.isMobileOs === true,
  }).useMobileBottomNav;
}

/**
 * 判断左侧会话栏是否应切换为覆盖式抽屉模式（与 `shouldUseMobileBottomNav` 严格解耦）：
 * - 用户要求窄 PC 客户端（<= 760px）保留 52px 左侧主导航，但会话栏必须同样切入抽屉模式，绝不能在 390px 窗口把正文挤成极窄竖条；
 * - Android 容器及移动 OS 网页同步沿用抽屉模式（统一委托 deviceSurface.ts 单一真源）。
 */
export function shouldUseSidebarDrawer(
  platform: ShellPlatform,
  options: Pick<MainNavigationOptions, "viewportWidth" | "isMobileOs" | "isCoarseNoHover"> = {},
): boolean {
  return resolveDeviceSurfaceSnapshot({
    isDesktopClient: platform === "desktop",
    isAndroidContainer: platform === "android",
    viewportWidth: options.viewportWidth,
    userAgentDataMobile: options.isMobileOs === true,
  }).useSidebarDrawer;
}

/** 仅 Web / PWA / Android 允许展示退出登录动作；桌面本机客户端不提供退出登录。 */
export function canShowLogoutAction(platform: ShellPlatform): boolean {
  return platform !== "desktop";
}

/**
 * 获取当前平台允许渲染的主导航条目与跨端能力边界：
 * - `desktop`：固定 2 项（会话、远程会话）+ 底部设置；
 * - `web` / `pwa` / `android`：仅会话 + 设置，严禁暴露远程会话配置或任何管理后台入口。
 */
export function getMainNavigationPlan(platform: ShellPlatform, options: MainNavigationOptions = {}): MainNavigationPlan {
  const isDesktop = platform === "desktop";
  const primaryItems: readonly MainNavItemDescriptor[] = isDesktop
    ? DESKTOP_PRIMARY_NAV_ITEMS.filter(item => item.id !== "remote-access" || options.desktopRemoteAccess !== false)
    : REMOTE_PRIMARY_NAV_ITEMS;
  const allowedRoutes: MainNavRouteId[] = [...primaryItems.map(item => item.id), SETTINGS_NAV_ITEM.id];

  return {
    platform,
    primaryItems,
    settingsItem: SETTINGS_NAV_ITEM,
    allowedRoutes,
    showLogout: canShowLogoutAction(platform),
    allowDesktopUpdateEntry: isDesktop && options.isSessionWindow !== true,
    useMobileBottomNav: shouldUseMobileBottomNav(platform, options),
    useSidebarDrawer: shouldUseSidebarDrawer(platform, options),
  };
}

/** 获取指定端的主导航完整项列表（主项 + 底部设置）。 */
export function getMainNavItems(platform: ShellPlatform, options: MainNavigationOptions = {}): readonly MainNavItemDescriptor[] {
  const plan = getMainNavigationPlan(platform, options);
  return [...plan.primaryItems, plan.settingsItem];
}

/** 校验目标路由在当前运行端是否允许访问。 */
export function canAccessNavRoute(
  platform: ShellPlatform,
  routeId: string,
  options: Pick<MainNavigationOptions, "desktopRemoteAccess"> = {},
): routeId is MainNavRouteId {
  const plan = getMainNavigationPlan(platform, options);
  return plan.allowedRoutes.includes(routeId as MainNavRouteId);
}

/** 将外部或持久化路由归一化为当前平台安全可访问路由（无权访问时一律回落至 `sessions`）。 */
export function resolveSafeNavRoute(
  platform: ShellPlatform,
  routeId: string | null | undefined,
  options: Pick<MainNavigationOptions, "desktopRemoteAccess"> = {},
): MainNavRouteId {
  if (typeof routeId === "string" && canAccessNavRoute(platform, routeId, options)) {
    return routeId;
  }
  return "sessions";
}

/* ============================================================================
 * 2. 桌面端自动更新角标模型（唯一真源收口至 ./desktopUpdateModel.ts）
 * ========================================================================== */

export {
  UPDATE_RING_CIRCUMFERENCE,
  UPDATE_RING_RADIUS,
  UPDATE_TOOLTIP_DELAY_MS,
  clampUpdateDownloadPercent,
  computeRingDashOffset,
  formatDesktopUpdateBadge,
  formatDesktopUpdateBadgeText,
  formatDesktopUpdateTooltip,
  formatDesktopUpdateTooltipText,
  formatDesktopUpdateVersionLabel,
  formatDownloadProgressDetail,
  formatSpeedCompact,
  isSameVersionPatchUpdate,
  mountDesktopUpdateControl,
  shouldShowDesktopUpdateBadge,
  shouldShowDesktopUpdateButton,
  type DesktopUpdateBridge,
  type DesktopUpdateSnapshot,
  type DesktopUpdateStatus,
  type MountDesktopUpdateControlOptions,
} from "./desktopUpdateModel";

/* ============================================================================
 * 3. 会话 9 态状态模型（严格对齐产品规范优先级 1..9 与星轨彗星执行语言）
 * ========================================================================== */

/**
 * 侧栏会话主状态 9 态定义（数字越小优先级越高，同一位置只展示一种）：
 * 1. occupied        — 被其他客户端占用（紫红闭锁）
 * 2. waitingApproval — 等待审批（琥珀文本加勾）
 * 3. waitingInput    — 等待回复（三点对话气泡）
 * 4. running         — 执行中（唯一启用 sessionActive 星轨彗星动效）
 * 5. error           — 执行异常（红警告三角）
 * 6. unread          — 正文未读（6px 蓝色实心圆点）
 * 7. background      — 后台任务（青绿终端）
 * 8. scheduled       — 待定时发送（蓝紫静态时钟）
 * 9. idle            — 空闲（列表无状态图标）
 */
export type SessionVisualState = "occupied" | "waitingApproval" | "waitingInput" | "running" | "error" | "unread" | "background" | "scheduled" | "idle";

export type SessionStatusIconKey = "sessionLock" | "textCheck" | "chatMore" | "sessionActive" | "warning" | "unreadDot" | "terminal" | "clock" | null;

export interface SessionStatusDefinition {
  readonly state: SessionVisualState;
  readonly priority: 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8 | 9;
  readonly icon: SessionStatusIconKey;
  readonly defaultAriaLabel: string;
  /** 是否启用 `sessionActive` 星轨彗星循环动效（仅 `running` 态为 true） */
  readonly usesCometAnimation: boolean;
  /** 语义颜色 CSS 变量名 */
  readonly colorToken: string | null;
  /** 在「状态优先」下是否属于待处理层 */
  readonly isPendingAttention: boolean;
}

export const SESSION_VISUAL_STATES: readonly SessionVisualState[] = Object.freeze([
  "occupied",
  "waitingApproval",
  "waitingInput",
  "running",
  "error",
  "unread",
  "background",
  "scheduled",
  "idle",
]);

export const SESSION_STATUS_DEFINITIONS: Readonly<Record<SessionVisualState, SessionStatusDefinition>> = Object.freeze({
  occupied: {
    state: "occupied",
    priority: 1,
    icon: "sessionLock",
    defaultAriaLabel: "已在另一个应用中打开，当前仅可查看",
    usesCometAnimation: false,
    colorToken: "--session-status-occupied",
    isPendingAttention: false,
  },
  waitingApproval: {
    state: "waitingApproval",
    priority: 2,
    icon: "textCheck",
    defaultAriaLabel: "等待你的审批",
    usesCometAnimation: false,
    colorToken: "--warning",
    isPendingAttention: true,
  },
  waitingInput: {
    state: "waitingInput",
    priority: 3,
    icon: "chatMore",
    defaultAriaLabel: "等待你的回复",
    usesCometAnimation: false,
    colorToken: "--session-status-reply",
    isPendingAttention: true,
  },
  running: {
    state: "running",
    priority: 4,
    icon: "sessionActive",
    defaultAriaLabel: "正在运行",
    usesCometAnimation: true,
    colorToken: "--session-status-active",
    isPendingAttention: true,
  },
  error: {
    state: "error",
    priority: 5,
    icon: "warning",
    defaultAriaLabel: "执行失败",
    usesCometAnimation: false,
    colorToken: "--danger",
    isPendingAttention: true,
  },
  unread: {
    state: "unread",
    priority: 6,
    icon: "unreadDot",
    defaultAriaLabel: "有未读消息",
    usesCometAnimation: false,
    colorToken: "--accent-indicator",
    isPendingAttention: true,
  },
  background: {
    state: "background",
    priority: 7,
    icon: "terminal",
    defaultAriaLabel: "后台任务运行中",
    usesCometAnimation: false,
    colorToken: "--session-status-background",
    isPendingAttention: false,
  },
  scheduled: {
    state: "scheduled",
    priority: 8,
    icon: "clock",
    defaultAriaLabel: "待定时发送",
    usesCometAnimation: false,
    colorToken: "--session-status-scheduled",
    isPendingAttention: false,
  },
  idle: {
    state: "idle",
    priority: 9,
    icon: null,
    defaultAriaLabel: "空闲",
    usesCometAnimation: false,
    colorToken: null,
    isPendingAttention: false,
  },
});

export interface SessionSideThreadAttention {
  readonly active?: boolean;
  readonly activeQueue?: boolean;
  readonly error?: boolean;
  readonly unread?: boolean;
  readonly background?: boolean;
  readonly approval?: boolean;
  readonly reply?: boolean;
  readonly waiting?: boolean;
  readonly waitingUnknown?: boolean;
}

export interface SessionScheduledMessageSummary {
  readonly count?: number;
  readonly nextSendAtMs?: number;
}

export interface SessionTurnOutcome {
  readonly status?: string;
  readonly kind?: string;
}

export interface SessionPriorityInfo {
  readonly attentionState?: string;
  readonly active?: boolean;
}

export interface SessionStatusInput {
  readonly externalWriter?: boolean | null;
  readonly sideThreadAttention?: SessionSideThreadAttention | null;
  readonly priority?: SessionPriorityInfo | null;
  readonly status?: unknown;
  readonly running?: boolean;
  readonly waiting?: boolean;
  readonly requests?: ReadonlyArray<{ readonly method?: string }>;
  readonly lastTurnOutcome?: SessionTurnOutcome | null;
  readonly hasUnreadTurn?: boolean | null;
  readonly unread?: boolean;
  readonly backgroundTaskItems?: ReadonlyArray<unknown>;
  readonly backgroundTasks?: string | ReadonlyArray<unknown>;
  readonly backgroundTaskCount?: number;
  readonly scheduledMessageSummary?: SessionScheduledMessageSummary | null;
  readonly scheduledMessageCount?: number;
  readonly displayStatus?: { readonly state?: unknown; readonly label?: unknown } | null;
}

export interface ResolvedSessionStatus extends SessionStatusDefinition {
  readonly ariaLabel: string;
}

/** 将已登记的 9 态状态名归一化为规范视觉状态（严格对齐基线 6072e9be6 assets/harness/session-status.js，不接受未登记别名如 queued/disconnected/completed/archived）。 */
export function normalizeSessionVisualState(raw: unknown): SessionVisualState | null {
  if (typeof raw !== "string") return null;
  const key = raw.trim();
  switch (key) {
    case "occupied":
      return "occupied";
    case "waitingApproval":
    case "approval":
      return "waitingApproval";
    case "waitingInput":
    case "reply":
    case "waiting":
      return "waitingInput";
    case "running":
    case "active":
      return "running";
    case "error":
      return "error";
    case "unread":
      return "unread";
    case "background":
      return "background";
    case "scheduled":
      return "scheduled";
    case "idle":
      return "idle";
    default:
      return null;
  }
}

// 按 6072e9be6 恢复（LP-0338 / LP-0331）：旧位置 assets/harness/session-status.js:175-178 & background-tasks.js:26-81；
// 后台任务计数统一委托 assets/harness/background-tasks.js 单一真源，消除双份推导；
// 明确空列表（[]）与显式 0 计数优先于旧摘要，明细数组过滤非 running、ambient 与重复项。
export function countBackgroundTasks(item: SessionStatusInput): number {
  if (Array.isArray(item.backgroundTaskItems)) {
    return backgroundTaskCount(normalizeBackgroundTasks(item.backgroundTaskItems, "")) ?? 0;
  }
  if (typeof item.backgroundTaskCount === "number" && Number.isSafeInteger(item.backgroundTaskCount) && item.backgroundTaskCount >= 0) {
    return item.backgroundTaskCount;
  }
  if (Array.isArray(item.backgroundTasks)) {
    return backgroundTaskCount(normalizeBackgroundTasks(item.backgroundTasks, "")) ?? 0;
  }
  if (typeof item.backgroundTasks === "string") {
    return backgroundTaskCount(normalizeBackgroundTasks(undefined, item.backgroundTasks)) ?? 0;
  }
  return 0;
}

function formatScheduledSendTime(nextSendAtMs: number, nowMs: number): string {
  const target = new Date(nextSendAtMs);
  const now = new Date(nowMs);
  const hh = String(target.getHours()).padStart(2, "0");
  const mm = String(target.getMinutes()).padStart(2, "0");
  const isSameDay = target.getFullYear() === now.getFullYear() && target.getMonth() === now.getMonth() && target.getDate() === now.getDate();
  if (isSameDay) return `今天 ${hh}:${mm}`;
  const month = String(target.getMonth() + 1).padStart(2, "0");
  const day = String(target.getDate()).padStart(2, "0");
  return `${month}-${day} ${hh}:${mm}`;
}

function adaptStatusInputForLegacy(item: SessionStatusInput): SessionStatusInput {
  const own = item.priority?.attentionState;
  if (own !== "waitingApproval" && own !== "waitingInput" && own !== "running") return item;
  const mappedOwn = own === "waitingApproval" ? "approval" : own === "waitingInput" ? "reply" : "active";
  return { ...item, priority: { ...item.priority, attentionState: mappedOwn } };
}

/**
 * 从会话条目解析 9 态状态展示信息（含优先级裁决、无障碍文案、图标键与彗星环开关）。
 * 按 6072e9be6 恢复（LP-0338）：旧位置 assets/harness/session-status.js:124-270；
 * 统一委托 assets/harness/session-status.js::sessionStatusPresentation 单一真源，
 * 严格保持：`occupied > waitingApproval > waitingInput > running > error > unread > background > scheduled > idle`。
 */
export function resolveSessionStatus(item: SessionStatusInput | null | undefined, nowMs?: number): ResolvedSessionStatus {
  if (!item) {
    const def = SESSION_STATUS_DEFINITIONS.idle;
    return { ...def, ariaLabel: def.defaultAriaLabel };
  }

  // 服务端明确下发的 displayStatus 仅采信已登记状态与纯文本标签，图标与动效由本地 9 态表决定
  if (item.displayStatus && typeof item.displayStatus === "object") {
    const normalized = normalizeSessionVisualState(item.displayStatus.state);
    const label = typeof item.displayStatus.label === "string" ? item.displayStatus.label.trim() : "";
    if (normalized && label.length > 0 && label.length <= 256) {
      const def = SESSION_STATUS_DEFINITIONS[normalized];
      return { ...def, ariaLabel: label };
    }
  }

  const presented = sessionStatusPresentation(adaptStatusInputForLegacy(item) as unknown as Parameters<typeof sessionStatusPresentation>[0]);
  const visualState = normalizeSessionVisualState(presented.state) ?? "idle";
  if (visualState === "scheduled" && typeof nowMs === "number") {
    const scheduled = item.scheduledMessageSummary;
    if (
      scheduled &&
      typeof scheduled.count === "number" &&
      Number.isSafeInteger(scheduled.count) &&
      scheduled.count > 0 &&
      typeof scheduled.nextSendAtMs === "number" &&
      Number.isSafeInteger(scheduled.nextSendAtMs) &&
      scheduled.nextSendAtMs > 0
    ) {
      const def = SESSION_STATUS_DEFINITIONS.scheduled;
      const timeText = formatScheduledSendTime(scheduled.nextSendAtMs, nowMs);
      const ariaLabel = scheduled.count > 1 ? `待定时发送 ${scheduled.count} 条，最近：${timeText}` : `待定时发送 · ${timeText}`;
      return { ...def, ariaLabel };
    }
  }

  if (visualState !== "idle") {
    const def = SESSION_STATUS_DEFINITIONS[visualState];
    return { ...def, ariaLabel: presented.label || def.defaultAriaLabel };
  }

  const def = SESSION_STATUS_DEFINITIONS.idle;
  return { ...def, ariaLabel: def.defaultAriaLabel };
}

/* ============================================================================
 * 4. 实例多选筛选、项目排序与侧栏树准备（复用 Phase 1 flattenSidebarTree）
 * ========================================================================== */

export type InstanceFilterValue = "all" | readonly string[];

export type SidebarViewMode = "projects" | "recent";
export type SharedSidebarMode = "project" | "list";
export type PrioritySortMode = "default" | "status";
export type SidebarSortOrder = "manual" | "updated_at";
export type ThreadDeletionState = "confirming" | "submitting" | "pending" | "unknown" | "deleted";

export interface ThreadDeletionRecord {
  readonly id: string;
  readonly deviceId: string;
  readonly threadId: string;
  readonly title: string;
  readonly state: ThreadDeletionState;
  readonly time: number;
  readonly pollAttempt?: number;
  readonly message?: string;
}

export interface SidebarThreadEntry extends VirtualSidebarThread, Omit<SessionStatusInput, "externalWriter" | "hasUnreadTurn" | "status" | "unread"> {
  readonly id: string;
  readonly recencyAt?: number | null;
  readonly createdAt?: number | null;
  readonly hasActiveQueue?: boolean;
  readonly threadSource?: string;
  readonly parentThreadId?: string | null;
  readonly source?: { readonly subAgent?: unknown; readonly subagent?: unknown } | null;
  readonly statusUnverified?: boolean;
  readonly requestsKnown?: boolean;
  readonly roots?: readonly string[];
}

export interface SidebarProjectEntry extends Omit<VirtualSidebarProjectGroup, "threads"> {
  readonly id: string;
  readonly projectInstanceIds?: readonly string[];
  readonly roots?: readonly string[];
  readonly synthetic?: boolean;
  readonly threads?: readonly SidebarThreadEntry[];
}

const INSTANCE_ID_PATTERN = /^[a-z][a-z0-9:-]{0,255}$/;

/** 获取实例展示名称（兼容 Codex / Claude / Antigravity 的本机与 WSL 实例）。 */
export function resolveInstanceDisplayName(instance: WorkspaceInstanceSummary): string {
  const explicit = (instance.label || instance.name || "").trim();
  if (explicit) return explicit;
  const backend = (instance.backend || "").trim();
  const base = backend === "codex" ? "Codex" : backend === "claude" ? "Claude" : backend === "antigravity" ? "Antigravity" : instance.id;
  if (instance.wslDistribution) {
    return `${base} (WSL: ${instance.wslDistribution})`;
  }
  return base;
}

/**
 * 规范化实例多选筛选值：
 * - 用户要求“全部会话”与实例多选互斥：以 all 或实例 ID 数组保存，旧的单选字符串仍可迁移。（LP-0733 按 6072e9be6 恢复）
 * - 多选数组按输入顺序去重并过滤非法或已禁用的实例 ID；
 * - 旧类型选择优先迁到设为显示的原默认实例，其次同类型首个设为显示的实例；同类型全部关闭时保留默认实例筛选为空，不能意外扩大到其它类型；
 * - 不同 WSL 实例严格按完整 `instanceId` 区分，互不混入。
 */
export function normalizeInstanceFilter(
  raw: InstanceFilterValue | string | null | undefined,
  instances?: readonly WorkspaceInstanceSummary[],
): InstanceFilterValue {
  if (!raw || raw === "all") return "all";
  const rawList = Array.isArray(raw) ? raw : [raw];
  if (rawList.includes("all")) return "all";

  const hasInstances = Boolean(instances && instances.length > 0);
  const enabledIds = hasInstances ? new Set(instances!.filter(item => item.enabled !== false).map(item => item.id)) : null;

  const unique: string[] = [];
  const seen = new Set<string>();
  for (const item of rawList) {
    if (typeof item !== "string") continue;
    const trimmed = item.trim();
    if (!trimmed || !INSTANCE_ID_PATTERN.test(trimmed)) continue;
    if (trimmed.includes(":")) {
      if (enabledIds !== null && !enabledIds.has(trimmed)) {
        // 若该实例所属 backend 全部实例均已关闭，保留该筛选 ID 避免幂等规范化时意外回退 "all" 扩大到其他类型。（LP-0733 按 6072e9be6 恢复）
        const matched = instances!.find(instance => instance.id === trimmed);
        const backendAllDisabled = Boolean(
          matched?.backend && !instances!.some(instance => instance.backend === matched.backend && instance.enabled !== false),
        );
        if (!backendAllDisabled) continue;
      }
      if (seen.has(trimmed)) continue;
      seen.add(trimmed);
      unique.push(trimmed);
      continue;
    }
    if (!hasInstances) {
      if (seen.has(trimmed)) continue;
      seen.add(trimmed);
      unique.push(trimmed);
      continue;
    }
    // 旧类型选择优先迁到设为显示的原默认实例，其次同类型首个设为显示的实例。
    // 同类型全部关闭时保留默认实例筛选为空，不能意外扩大到其它类型。（LP-0733 按 6072e9be6 恢复）
    const matching = instances!.filter(instance => instance.backend === trimmed);
    const enabledMatching = matching.filter(instance => instance.enabled !== false);
    const picked =
      enabledMatching.find(instance => instance.legacyDefault === true) ??
      enabledMatching[0] ??
      matching.find(instance => instance.legacyDefault === true) ??
      matching[0];
    if (picked?.id && !seen.has(picked.id)) {
      seen.add(picked.id);
      unique.push(picked.id);
    }
  }
  return unique.length > 0 ? unique : "all";
}

/**
 * 切换多选实例筛选条目：
 * - 点击 `"all"` 重置为 `"all"`；
 * - 从 `"all"` 点选单个实例转为单选数组 `[targetId]`；
 * - 多选状态下再次点击已选项则移除，移空后自动回到 `"all"`；
 * - 已禁用或未知的实例不生效。
 */
export function toggleInstanceFilterSelection(
  current: InstanceFilterValue,
  targetId: string,
  instances: readonly WorkspaceInstanceSummary[],
): InstanceFilterValue {
  if (targetId === "all") return "all";
  const target = instances.find(item => item.id === targetId && item.enabled !== false);
  if (!target) return normalizeInstanceFilter(current, instances);

  const enabledIds = new Set(instances.filter(item => item.enabled !== false).map(item => item.id));
  const normalized = normalizeInstanceFilter(current, instances);
  const nextSet = new Set<string>(normalized === "all" ? [] : normalized.filter(id => enabledIds.has(id)));
  if (nextSet.has(targetId)) {
    nextSet.delete(targetId);
  } else {
    nextSet.add(targetId);
  }
  return nextSet.size > 0 ? [...nextSet] : "all";
}

export interface InstanceFilterSummary {
  readonly label: string;
  readonly ariaLabel: string;
  readonly iconBackend: "all" | "codex" | "claude" | "antigravity";
  readonly isWsl: boolean;
  readonly selectedCount: number;
  readonly isAll: boolean;
}

/** 计算侧栏实例筛选按钮的图标语义与无障碍标签。 */
export function getInstanceFilterSummary(filter: InstanceFilterValue, instances: readonly WorkspaceInstanceSummary[]): InstanceFilterSummary {
  const normalized = normalizeInstanceFilter(filter, instances);
  if (normalized === "all") {
    return {
      label: "全部会话",
      ariaLabel: "筛选会话实例：全部会话",
      iconBackend: "all",
      isWsl: false,
      selectedCount: 0,
      isAll: true,
    };
  }
  if (normalized.length === 1) {
    const singleId = normalized[0];
    const matched = instances.find(item => item.id === singleId);
    const label = matched ? resolveInstanceDisplayName(matched) : "实例暂不可用";
    const backend = matched?.backend;
    const iconBackend = backend === "codex" || backend === "claude" || backend === "antigravity" ? backend : "all";
    return {
      label,
      ariaLabel: `筛选会话实例：${label}`,
      iconBackend,
      isWsl: isWslExecutionInstance(matched?.id ?? singleId, matched?.wslDistribution),
      selectedCount: 1,
      isAll: false,
    };
  }
  const label = `已选 ${normalized.length} 个会话实例`;
  return {
    label,
    ariaLabel: `筛选会话实例：${label}`,
    iconBackend: "all",
    isWsl: false,
    selectedCount: normalized.length,
    isAll: false,
  };
}

export interface FilterSidebarTreeParams {
  readonly groups: readonly SidebarProjectEntry[];
  readonly pinnedThreads?: readonly SidebarThreadEntry[];
  readonly instances?: readonly WorkspaceInstanceSummary[];
  readonly instanceFilter?: InstanceFilterValue;
  /** 仅限标题/项目名称侧栏筛选关键词（严禁用于消息全文检索） */
  readonly query?: string;
  readonly collapsedProjectIds?: ReadonlySet<string> | readonly string[] | null;
  readonly pinnedSectionCollapsed?: boolean;
  readonly pinnedSectionLabel?: string;
  readonly pinnedSort?: SidebarSortOrder;
  /** 项目视图各项目内会话排序模式（默认 updated_at，对齐旧基线 preferences.projects） */
  readonly projectsSort?: SidebarSortOrder;
  /** 按 6072e9be6 恢复（LP-0005）：旧位置 assets/harness/features/sidebar/list.js:1469,1854-1862；项目视图底部无项目归属「最近」会话与排序/折叠状态 */
  readonly recentThreads?: readonly SidebarThreadEntry[];
  readonly chatsSort?: SidebarSortOrder;
  readonly recentSectionCollapsed?: boolean;
  readonly recentSectionLabel?: string;
  readonly deduplicatePinnedFromProjects?: boolean;
}

export interface PreparedSidebarTreeData {
  readonly groups: readonly SidebarProjectEntry[];
  readonly pinnedThreads: readonly SidebarThreadEntry[];
  /** 按 6072e9be6 恢复（LP-0005）：项目视图底部无项目归属且未置顶的「最近」分区会话列表（已按 chatsSort 排序） */
  readonly recentThreads: readonly SidebarThreadEntry[];
  readonly flattenedItems: readonly FlattenedSidebarItem[];
  readonly hasActiveFilter: boolean;
  readonly totalProjectCount: number;
  readonly totalThreadCount: number;
}

function isInstanceAllowed(
  instanceId: string | undefined,
  enabledInstanceIds: ReadonlySet<string> | null,
  selectedInstanceIds: ReadonlySet<string> | null,
): boolean {
  if (enabledInstanceIds !== null && instanceId && !enabledInstanceIds.has(instanceId)) {
    return false;
  }
  if (selectedInstanceIds !== null) {
    if (!instanceId || !selectedInstanceIds.has(instanceId)) return false;
  }
  return true;
}

// 按 6072e9be6 恢复（LP-0739）：旧位置 assets/harness/features/sidebar/list.js:1497-1504；搜索词与路径字段统一将 \ 与 / 归一化为空格。
export function normalizeSidebarSearchQuery(query: string): string {
  return query
    .trim()
    .toLowerCase()
    .replace(/[\\/]+/g, " ");
}

function matchesSidebarTitleQuery(
  queryLower: string,
  thread: Pick<SidebarThreadEntry, "id" | "nativeId" | "title" | "cwd" | "roots">,
  group: Pick<SidebarProjectEntry, "name" | "path" | "cwd" | "roots"> | null,
): boolean {
  if (!queryLower) return true;
  const haystack = `${thread.title ?? ""} ${group?.name ?? ""} ${thread.cwd ?? ""} ${(thread.roots ?? []).join(" ")} ${thread.id} ${thread.nativeId ?? ""}`
    .toLowerCase()
    .replace(/[\\/]+/g, " ");
  return haystack.includes(queryLower);
}

function matchesProjectTitleQuery(queryLower: string, group: Pick<SidebarProjectEntry, "id" | "name" | "path" | "cwd" | "roots">): boolean {
  if (!queryLower) return true;
  const haystack = `${group.name ?? ""} ${group.path ?? ""} ${group.cwd ?? ""} ${(group.roots ?? []).join(" ")} ${group.id}`
    .toLowerCase()
    .replace(/[\\/]+/g, " ");
  return haystack.includes(queryLower);
}

/**
 * 按多选实例 + 标题/项目名关键词筛选侧栏项目与会话树，并经 Phase 1 `flattenSidebarTree` 确定性展平：
 * - 用户要求按会话实例筛选所有分组，并与实例开关取交集；保留原快照和未读状态。
 * - 用户要求当前主会话收到审批或问答立即提醒；正文里的新请求优先于尚未刷新的目录快照，所以选中会话只借用 thread.requests。
 *   执行与未读必须以侧栏条目为准：它随 turn/started、turn/completed、readState 事件和已读回执实时更新，而 thread.priority 只是上一次读取会话详情时的快照。
 *   用户要求进入会话后蓝点立即消失、当前会话执行完成不留蓝点；三实例详情均带服务端 priority，必须统一以侧栏条目为准。
 * - 用户要求（AGY-007）：先打开会话、之后才被 CLI 占用时，列表已显示占用，内容区输入区也要同步提示；释放同理，所有实例共用。
 * - 用户要求（AGY-008 遗留）：外部 CLI 在已打开的 AGY 会话里继续或回退后，也要静默重读详情，否则后端不会同步原生转录（判定规则见 protocol/sidebar/selected-thread-reconcile.ts）。
 * - 严格保留置顶项目在普通项目之前、且各自维持原顺序；严格保留用户的展开/折叠态；
 * - 无关键词搜索时，所属实例命中筛选的项目即使暂无会话仍可见；仅筛选标题/项目名/目录/ID，绝不检索会话消息正文。
 */
export function filterAndFlattenSidebar(params: FilterSidebarTreeParams): PreparedSidebarTreeData {
  const {
    groups,
    pinnedThreads = [],
    recentThreads = [],
    instances,
    instanceFilter = "all",
    query = "",
    collapsedProjectIds,
    pinnedSectionCollapsed = false,
    pinnedSectionLabel = "置顶",
    pinnedSort = "manual",
    projectsSort = "updated_at",
    chatsSort = "updated_at",
    recentSectionCollapsed = false,
    recentSectionLabel = "最近",
    deduplicatePinnedFromProjects = true,
  } = params;

  const queryLower = normalizeSidebarSearchQuery(query);
  const searchActive = queryLower.length > 0;
  const enabledInstanceIds = instances && instances.length > 0 ? new Set(instances.filter(item => item.enabled !== false).map(item => item.id)) : null;
  const normalizedFilter = normalizeInstanceFilter(instanceFilter, instances);
  const selectedInstanceIds = normalizedFilter === "all" ? null : new Set(normalizedFilter);
  const hasActiveFilter = searchActive || selectedInstanceIds !== null;

  const groupById = new Map<string, SidebarProjectEntry>();
  const allPinnedIds = new Set<string>();
  for (const thread of pinnedThreads) {
    if (thread?.id) allPinnedIds.add(thread.id);
  }
  for (const group of groups) {
    groupById.set(group.id, group);
    for (const thread of group.threads ?? []) {
      if (thread?.pinned === true) allPinnedIds.add(thread.id);
    }
  }

  // 1. 过滤显式置顶会话，再按 preferences.pinned（默认 manual 保持后端顺序，updated_at 按最近活动时间降序）排序
  const matchedPinnedThreads: SidebarThreadEntry[] = [];
  for (const thread of pinnedThreads) {
    const ownerGroup = thread.projectId ? (groupById.get(thread.projectId) ?? null) : null;
    const effectiveInstanceId = thread.instanceId ?? ownerGroup?.instanceId;
    if (!isInstanceAllowed(effectiveInstanceId, enabledInstanceIds, selectedInstanceIds)) continue;
    if (!matchesSidebarTitleQuery(queryLower, thread, ownerGroup)) continue;
    matchedPinnedThreads.push(thread);
  }
  const scopedPinnedThreads = sortSidebarThreads(matchedPinnedThreads, pinnedSort);

  // 2. 过滤各项目分组与子会话（严格保留置顶项目与普通项目顺序）
  const scopedGroups: SidebarProjectEntry[] = [];
  for (const group of groups) {
    // 多端记录合并为一个本机项目；只筛某一实例时也能找到它，但项目来源不能代替会话本身的归属。
    const projectInstanceVisible =
      isInstanceAllowed(group.instanceId, enabledInstanceIds, selectedInstanceIds) ||
      group.projectInstanceIds?.some(id => isInstanceAllowed(id, enabledInstanceIds, selectedInstanceIds));
    const projectTitleMatched = matchesProjectTitleQuery(queryLower, group);
    const availableThreads: SidebarThreadEntry[] = [];
    for (const thread of group.threads ?? []) {
      const effectiveInstanceId = thread.instanceId ?? group.instanceId;
      if (!isInstanceAllowed(effectiveInstanceId, enabledInstanceIds, selectedInstanceIds)) continue;
      availableThreads.push(thread);
    }
    // 按 6072e9be6 恢复（LP-0739）：旧位置 assets/harness/features/sidebar/list.js:1729；
    // 搜索命中项目名/路径/roots 时展示该项目下全部符合实例筛选的会话。
    const matchedThreads =
      searchActive && projectTitleMatched ? availableThreads : availableThreads.filter(thread => matchesSidebarTitleQuery(queryLower, thread, group));

    // 保留条件：
    // - 项目下有匹配会话；或
    // - 项目自身所属实例命中筛选，且（无搜索词 或 项目名称/路径/roots 命中搜索词）
    const shouldKeepGroup = matchedThreads.length > 0 || (projectInstanceVisible && (!searchActive || projectTitleMatched));
    if (!shouldKeepGroup) continue;

    // 按 v0.1.3 基线还原（UIP-0094）：项目视图项目内会话按 projectsSort（默认 updated_at）降序混排，不再按后端实例分组顺序直出。
    const sortedThreads = sortSidebarThreads(matchedThreads, projectsSort);

    scopedGroups.push({
      ...group,
      threads: sortedThreads,
    });
  }

  // 3. 按 6072e9be6 恢复（LP-0005 / LP-0738）：旧位置 assets/harness/features/sidebar/list.js:1854-1862；
  // 项目视图底部「最近」分区收录不属于任何项目且未置顶的会话，应用实例/搜索筛选并按 chatsSort 排序。
  const matchedUnassigned: SidebarThreadEntry[] = [];
  const seenUnassignedIds = new Set<string>();
  for (const thread of recentThreads) {
    if (!thread || thread.projectId || allPinnedIds.has(thread.id) || seenUnassignedIds.has(thread.id)) continue;
    seenUnassignedIds.add(thread.id);
    if (!isInstanceAllowed(thread.instanceId, enabledInstanceIds, selectedInstanceIds)) continue;
    if (!matchesSidebarTitleQuery(queryLower, thread, null)) continue;
    matchedUnassigned.push(thread);
  }
  const scopedRecentThreads = sortSidebarThreads(matchedUnassigned, chatsSort);

  const flattenedItems = flattenSidebarTree(scopedGroups, {
    pinnedThreads: scopedPinnedThreads,
    recentThreads: scopedRecentThreads,
    collapsedProjectIds,
    pinnedSectionCollapsed,
    pinnedSectionLabel,
    recentSectionCollapsed,
    recentSectionLabel,
    searchActive,
    deduplicatePinnedFromProjects,
    filter: {
      // 作用域与关键词已在上方精确过滤完毕，此处保持已筛选空项目可见
      keepEmptyProjects: true,
    },
  });

  const totalThreadCount =
    scopedPinnedThreads.length +
    scopedRecentThreads.length +
    scopedGroups.reduce((sum, group) => {
      const pinnedIds = new Set(scopedPinnedThreads.map(item => item.id));
      const groupThreads = (group.threads ?? []).filter(t => !deduplicatePinnedFromProjects || !pinnedIds.has(t.id));
      return sum + groupThreads.length;
    }, 0);

  return {
    groups: scopedGroups,
    pinnedThreads: scopedPinnedThreads,
    recentThreads: scopedRecentThreads,
    flattenedItems,
    hasActiveFilter,
    totalProjectCount: scopedGroups.length,
    totalThreadCount,
  };
}

/* ============================================================================
 * 5. 4 秒空搜索自动收起纯状态机（严格对齐 sidebar-search-auto-close.test.mjs）
 * ========================================================================== */

/**
 * 侧栏空搜索框延迟自动收起时长（4000ms）。
 * 用户要求：
 * 1. 搜索框有关键词（含纯空格）或处于 IME 组合输入（composing === true）时不启动倒计时、不自动关闭；
 * 2. 搜索框内 pointerdown 暂停倒计时，释放后（若不再聚焦于搜索相关区域）或外部触发 copy / contextmenu 后重置 4000ms；
/*
 * 侧栏空搜索框自动收起控制器（对齐 assets/harness/features/sidebar/search-auto-close.js）：
 * 用户要求：
 * 1. 搜索框有关键词（或处于输入法组词中）时一律保留，不自动关闭；
 * 2. 搜索框为空且用户离开搜索相关区域时，采用延迟收起（默认 4000ms），避免用户去正文等位置划词复制准备回来粘贴时被立即关掉；
 *    主指针拖选期间暂停计时、松手后重新计时，复制（原生 copy 与应用内剪贴板 elves-copy）及外部右键菜单触发时同样刷新延迟；
 * 3. 侧栏本身收起/隐藏、移动端抽屉关闭或主导航切离会话页时，空搜索框直接静默收起；退出登录流程无需单独处理；
 * 4. 自动收起时不抢焦点、不关闭用户刚打开的弹出菜单；切到外部应用/标签页（window 失焦）不触发自动收起。
 */
export const SIDEBAR_SEARCH_AUTO_CLOSE_MS = 4000;

export type SearchPointerArea = "search" | "related" | "external";

export interface SearchAutoClosePointerEvent {
  readonly area: SearchPointerArea;
  readonly button?: number;
  readonly pointerId?: number | null;
  readonly isPrimary?: boolean;
  readonly pointerType?: string;
  readonly buttons?: number;
}

export interface SidebarSearchAutoCloseOptions {
  readonly initialOpen?: boolean;
  readonly initialQuery?: string;
  readonly delayMs?: number;
  readonly onAutoClose?: () => void;
  readonly setTimer?: (callback: () => void, ms: number) => unknown;
  readonly clearTimer?: (timerId: unknown) => void;
}

export interface SidebarSearchAutoCloseSnapshot {
  readonly open: boolean;
  readonly query: string;
  readonly composing: boolean;
  readonly hasPendingTimer: boolean;
  readonly searchPointerDown: boolean;
  readonly externalPrimaryPointerDown: boolean;
  readonly focusedInRelated: boolean;
  readonly relatedPopupOpen: boolean;
  readonly disposed: boolean;
}

export interface SidebarSearchAutoCloseMachine {
  readonly cancel: () => void;
  readonly schedule: () => boolean;
  readonly closeNowIfEmpty: () => boolean;
  readonly setOpen: (open: boolean) => void;
  readonly setQuery: (query: string) => void;
  readonly setRelatedPopupOpen: (open: boolean) => void;
  readonly onCompositionStart: () => void;
  readonly onCompositionEnd: (nextQuery?: string) => void;
  readonly onPointerDown: (event: SearchAutoClosePointerEvent) => void;
  readonly onPointerUp: (event: SearchAutoClosePointerEvent) => void;
  readonly onPointerCancel: (event: SearchAutoClosePointerEvent) => void;
  readonly onPointerMove: (event: SearchAutoClosePointerEvent) => void;
  readonly onFocusIn: (area: SearchPointerArea) => void;
  readonly onCopy: (area?: SearchPointerArea) => void;
  readonly onContextMenu: (area: SearchPointerArea) => void;
  readonly onSidebarVisibilityChange: (visible: boolean) => boolean;
  readonly onWindowBlur: () => void;
  readonly onSearchKeyDown: (key: string) => void;
  readonly hasPendingTimer: () => boolean;
  readonly getSnapshot: () => SidebarSearchAutoCloseSnapshot;
  readonly dispose: () => void;
}

export function createSidebarSearchAutoCloseMachine(options: SidebarSearchAutoCloseOptions = {}): SidebarSearchAutoCloseMachine {
  const delayMs = typeof options.delayMs === "number" && options.delayMs >= 0 ? options.delayMs : SIDEBAR_SEARCH_AUTO_CLOSE_MS;
  const setTimer = options.setTimer ?? ((cb: () => void, ms: number) => setTimeout(cb, ms));
  const clearTimer = options.clearTimer ?? ((id: unknown) => clearTimeout(id as ReturnType<typeof setTimeout>));

  let open = Boolean(options.initialOpen);
  let query = typeof options.initialQuery === "string" ? options.initialQuery : "";
  let composing = false;
  let searchPointerDown = false;
  let searchPointerId: number | null = null;
  let externalPrimaryPointerDown = false;
  let externalPointerId: number | null = null;
  let focusedInRelated = open;
  let relatedPopupOpen = false;
  let timerId: unknown = null;
  let disposed = false;

  const clearExternalPointer = () => {
    externalPrimaryPointerDown = false;
    externalPointerId = null;
  };

  const clearSearchPointer = () => {
    searchPointerDown = false;
    searchPointerId = null;
  };

  const canAutoClose = (): boolean => {
    // 严格遵守：空串（!query）才允许自动收起，含纯空格在内的任何非空内容或 IME 组词中一律保留
    return !disposed && open && !composing && query.length === 0;
  };

  const cancel = () => {
    if (timerId !== null) {
      clearTimer(timerId);
      timerId = null;
    }
  };

  const schedule = (): boolean => {
    cancel();
    if (!canAutoClose()) return false;
    timerId = setTimer(() => {
      timerId = null;
      if (externalPrimaryPointerDown || searchPointerDown || !canAutoClose()) return;
      if (focusedInRelated || relatedPopupOpen) return;
      open = false;
      options.onAutoClose?.();
    }, delayMs);
    return true;
  };

  const closeNowIfEmpty = (): boolean => {
    clearExternalPointer();
    clearSearchPointer();
    cancel();
    if (!canAutoClose()) return false;
    open = false;
    options.onAutoClose?.();
    return true;
  };

  const setOpen = (nextOpen: boolean) => {
    open = Boolean(nextOpen);
    clearExternalPointer();
    clearSearchPointer();
    if (!open) {
      composing = false;
      focusedInRelated = false;
    } else {
      focusedInRelated = true;
    }
    cancel();
  };

  const setQuery = (nextQuery: string) => {
    query = nextQuery;
    cancel();
  };

  const setRelatedPopupOpen = (nextOpen: boolean) => {
    relatedPopupOpen = Boolean(nextOpen);
    if (relatedPopupOpen) {
      clearExternalPointer();
      cancel();
    }
  };

  const onCompositionStart = () => {
    composing = true;
    cancel();
  };

  const onCompositionEnd = (nextQuery?: string) => {
    composing = false;
    if (typeof nextQuery === "string") {
      query = nextQuery;
    }
  };

  const onPointerDown = (event: SearchAutoClosePointerEvent) => {
    if (disposed || !open) return;

    if (event.area === "search") {
      // 用户要求：搜索框内 pointerdown 立即暂停倒计时；释放时再按焦点/区域决定是否重置 4000ms
      clearExternalPointer();
      searchPointerDown = true;
      searchPointerId = event.pointerId ?? null;
      cancel();
      return;
    }

    if (event.area === "related") {
      clearExternalPointer();
      clearSearchPointer();
      cancel();
      return;
    }

    // 外部区域：忽略多指触控次指针，避免第二根手指干扰主拖拽状态
    if (event.isPrimary === false) return;
    const isPrimaryDragCandidate = event.button === 0 || event.button == null;
    if (isPrimaryDragCandidate) {
      clearSearchPointer();
      externalPrimaryPointerDown = true;
      externalPointerId = event.pointerId ?? null;
      cancel();
    } else if (!externalPrimaryPointerDown && !searchPointerDown) {
      // 右键/辅助键可能弹系统菜单且不派发 pointerup，直接刷新延迟防止卡死
      schedule();
    }
  };

  const finishPointer = (event: SearchAutoClosePointerEvent) => {
    if (searchPointerDown) {
      if (searchPointerId !== null && event.pointerId != null && event.pointerId !== searchPointerId) return;
      clearSearchPointer();
      if (disposed || !open) return;
      if (event.area === "external") {
        focusedInRelated = false;
        schedule();
      } else if (!focusedInRelated) {
        // 搜索框按下暂停倒计时、释放时焦点不在搜索相关区域则重置完整 4000ms 倒计时
        schedule();
      }
      return;
    }

    if (!externalPrimaryPointerDown) return;
    if (externalPointerId !== null && event.pointerId != null && event.pointerId !== externalPointerId) return;
    clearExternalPointer();
    if (disposed || !open) return;

    if (event.area === "search" || event.area === "related") {
      cancel();
    } else {
      schedule();
    }
  };

  const onPointerMove = (event: SearchAutoClosePointerEvent) => {
    if (!externalPrimaryPointerDown) return;
    if (externalPointerId !== null && event.pointerId != null && event.pointerId !== externalPointerId) return;
    // 鼠标拖出窗口外松手不会触发 document.pointerup；指针移回且左键已释放时立即兜底结算
    if (event.pointerType === "mouse" && typeof event.buttons === "number" && (event.buttons & 1) === 0) {
      clearExternalPointer();
      if (disposed || !open) return;
      if (event.area === "search" || event.area === "related") {
        cancel();
      } else {
        schedule();
      }
    }
  };

  const onFocusIn = (area: SearchPointerArea) => {
    if (disposed || !open) return;
    if (area === "search" || area === "related") {
      focusedInRelated = true;
      clearExternalPointer();
      cancel();
      return;
    }
    focusedInRelated = false;
    if (externalPrimaryPointerDown || searchPointerDown) return;
    schedule();
  };

  const onCopy = (area: SearchPointerArea = "external") => {
    if (disposed || !open || !canAutoClose()) return;
    // 焦点已回搜索相关区域、事件源自搜索区或相关菜单正展开时，不得误重启倒计时
    if (area !== "external" || focusedInRelated || relatedPopupOpen) return;
    clearExternalPointer();
    clearSearchPointer();
    schedule();
  };

  const onContextMenu = (area: SearchPointerArea) => {
    if (disposed || !open) return;
    if (area === "search" || area === "related") {
      clearExternalPointer();
      cancel();
      return;
    }
    clearExternalPointer();
    clearSearchPointer();
    focusedInRelated = false;
    schedule();
  };

  const onSidebarVisibilityChange = (visible: boolean): boolean => {
    if (!visible) {
      return closeNowIfEmpty();
    }
    return false;
  };

  const onWindowBlur = () => {
    // 用户要求：切到外部窗口/标签页（window blur）绝不触发自动收起；
    // 同时复位未闭合的指针按下态，防止切回应用后拖拽态永久卡死。
    clearExternalPointer();
    clearSearchPointer();
  };

  const onSearchKeyDown = (key: string) => {
    if (key !== "Escape") {
      cancel();
    }
  };

  const dispose = () => {
    if (disposed) return;
    disposed = true;
    clearExternalPointer();
    clearSearchPointer();
    composing = false;
    cancel();
  };

  return {
    cancel,
    schedule,
    closeNowIfEmpty,
    setOpen,
    setQuery,
    setRelatedPopupOpen,
    onCompositionStart,
    onCompositionEnd,
    onPointerDown,
    onPointerUp: finishPointer,
    onPointerCancel: finishPointer,
    onPointerMove,
    onFocusIn,
    onCopy,
    onContextMenu,
    onSidebarVisibilityChange,
    onWindowBlur,
    onSearchKeyDown,
    hasPendingTimer: () => timerId !== null,
    getSnapshot: () => ({
      open,
      query,
      composing,
      hasPendingTimer: timerId !== null,
      searchPointerDown,
      externalPrimaryPointerDown,
      focusedInRelated,
      relatedPopupOpen,
      disposed,
    }),
    dispose,
  };
}

/* ============================================================================
 * 6. 右键菜单项构造与侧栏辅助格式化（跨端裁剪真源）
 * ========================================================================== */

export type ProjectContextActionId =
  "new-session" | "toggle-pin-project" | "refresh-project" | "add-folder" | "open-in-explorer" | "open-in-local" | "copy-cwd" | "remove-project";

export interface ProjectContextMenuDescriptor {
  readonly id: ProjectContextActionId;
  readonly label: string;
  readonly icon: "plus" | "pin" | "refresh" | "folder" | "folderClosed" | "externalLink" | "removeFromGroup";
  readonly danger?: boolean;
  readonly disabled?: boolean;
  readonly separatorBefore?: boolean;
}

export interface BuildProjectMenuParams {
  readonly pinned?: boolean;
  readonly platform: ShellPlatform;
  /** 本机桌面可写工作区是否显示「在资源管理器中打开」（open-in.js:649 / sidebar/list.js:206） */
  readonly canOpenInExplorer?: boolean;
  /** 项目缺少可用目录时禁用「在资源管理器中打开」但不隐藏该项（对齐 open-in.js:524） */
  readonly openInExplorerDisabled?: boolean;
  /** 项目缺少可用目录时禁用「复制工作路径」但不隐藏该项 */
  readonly copyWorkingPathDisabled?: boolean;
  /** 本机桌面工作区是否具备在资源管理器/本地应用打开目录的能力 */
  readonly canOpenInLocalApp?: boolean;
  /** 是否显示「刷新项目」操作 */
  readonly canRefreshProject?: boolean;
  /** 本机桌面工作区是否提供「添加文件夹」原生入口 */
  readonly canAddFolder?: boolean;
  readonly readOnly?: boolean;
}

/**
 * 构造侧栏项目行右键菜单项：
 * - 依次为「在此项目新建会话」「置顶项目 / 取消置顶项目」，按需提供「刷新项目」「添加文件夹」；
 * - 用户要求项目右键菜单增加“在资源管理器中打开”；仅本机桌面可写工作区显示，复用 Open in 的彩色 File Explorer 图标，远程 PC、手机、PWA 和 Android 不显示该项且不保留禁用占位。
 * - 仅 `platform === "desktop"` 且具备本机打开能力且非只读时显示「在本地应用打开」，远程端直接隐藏不留占位。
 * - 用户要求（2026-12-24）紧跟「在资源管理器中打开」下方新增「复制工作路径」，复用会话右键子菜单同款文案与 folderClosed 图标，不加额外分隔线；远程/手机隐藏「在资源管理器中打开」后仍保留该项。
 */
export function buildProjectContextMenuItems(params: BuildProjectMenuParams): readonly ProjectContextMenuDescriptor[] {
  const items: ProjectContextMenuDescriptor[] = [
    {
      id: "new-session",
      label: "在此项目新建会话",
      icon: "plus",
      disabled: params.readOnly === true,
    },
    {
      id: "toggle-pin-project",
      label: params.pinned ? "取消置顶项目" : "置顶项目",
      icon: "pin",
      disabled: params.readOnly === true,
    },
  ];

  if (params.canRefreshProject === true) {
    items.push({
      id: "refresh-project",
      label: "刷新项目",
      icon: "refresh",
      disabled: params.readOnly === true,
    });
  }

  if (params.platform === "desktop" && params.canAddFolder === true && params.readOnly !== true) {
    items.push({
      id: "add-folder",
      label: "添加文件夹",
      icon: "folder",
      separatorBefore: true,
    });
  }

  // 本机桌面项目右键第 3 项为「在资源管理器中打开」，与前两项间不插分隔线；
  // 用户要求（2026-12-24）紧跟其下方新增「复制工作路径」（与「移除项目」之间保持原有单条分隔线），无可用目录时置灰禁用，只读访问仍允许复制。
  if (params.platform === "desktop" && params.canOpenInExplorer === true && params.readOnly !== true) {
    items.push({
      id: "open-in-explorer",
      label: "在资源管理器中打开",
      icon: "folder",
      disabled: params.openInExplorerDisabled === true,
    });
  } else if (params.platform === "desktop" && params.canOpenInLocalApp === true && params.readOnly !== true) {
    items.push({
      id: "open-in-local",
      label: "在本地应用打开",
      icon: "externalLink",
    });
  }

  items.push({
    id: "copy-cwd",
    label: "复制工作路径",
    icon: "folderClosed",
    disabled: params.copyWorkingPathDisabled === true,
  });

  // OPT-026：各端仅移出项目列表，使用移出分组图标，避免与删除会话或磁盘文件混淆。
  items.push({
    id: "remove-project",
    label: "移除项目",
    icon: "removeFromGroup",
    danger: true,
    separatorBefore: true,
    disabled: params.readOnly === true,
  });
  return items;
}

export type ThreadContextActionId =
  "rename" | "toggle-pin" | "toggle-read" | "open-in-window" | "copy" | "copy-cwd" | "copy-session-id" | "open-in-local" | "remove-from-priority" | "delete";

export interface ThreadContextMenuDescriptor {
  readonly id: ThreadContextActionId;
  readonly label: string;
  readonly accessibleLabel?: string;
  readonly icon?:
    | "edit"
    | "pin"
    | "check"
    | "markRead"
    | "markUnread"
    | "externalLink"
    | "window"
    | "folder"
    | "folderClosed"
    | "copy"
    | "trash"
    | "close"
    | "removeFromGroup";
  readonly danger?: boolean;
  readonly disabled?: boolean;
  readonly separatorBefore?: boolean;
  /** 标记该项需作为二级子菜单渲染（含异步加载型「打开方式 >」） */
  readonly hasSubmenu?: boolean;
  readonly submenu?: readonly ThreadContextMenuDescriptor[];
}

export interface BuildThreadMenuParams {
  readonly thread: SidebarThreadEntry;
  readonly status: ResolvedSessionStatus;
  readonly platform: ShellPlatform;
  /** 显式覆盖会话是否处于置顶区（防止侧栏 pinned 数组元素未自带 `pinned: true` 导致误显「置顶」） */
  readonly isPinned?: boolean;
  readonly canOpenInWindow?: boolean;
  readonly canOpenInLocalApp?: boolean;
  readonly readOnly?: boolean;
  /** W-01：该目标会话所属后端是否独立在线（false 时仅禁用该会话写操作，不连坐其他在线后端的会话）。 */
  readonly backendConnected?: boolean;
  readonly inPrioritySection?: boolean;
  readonly canRemoveFromPriority?: boolean;
  readonly removeFromPriorityDisabledReason?: string;
  /** OPT-017：标记已读/未读请求在途锁定 */
  readonly unreadPending?: boolean;
  /** 删除事务状态（submitting / pending / unknown 时拦截写操作并将删除项转为核对） */
  readonly deletion?: ThreadDeletionRecord | null;
  readonly deletionCheckPending?: boolean;
  readonly deletionConflict?: boolean;
}

/**
 * 构造侧栏会话行右键菜单项（对齐产品规范固定顺序与跨端边界）：
 * - 远程 Web / PWA / Android 严格不显示「独立窗口打开」与「在本地应用打开」，且不保留禁用占位；
 * - 用户要求（UI-005）：文件、变更与会话正文共用同款右键菜单，按真实文件能力与场景隐藏不适用项（不置灰占位）；本机桌面端含“独立窗口打开”和本机应用项；远程 PC、手机、PWA 与 Android 移除独立窗口、Explorer 与打开方式。
 * - 用户要求仅“优先事项”分组内的会话右键菜单在“删除会话”上方提供“移出分组”且带分割线；空闲且已读，或异常状态（无运行/等待/活跃队列）的会话均允许通过右键“移出分组”或分组统一清除按钮移出，否则置灰禁用或排除。
 * - 用户要求（OPT-017）：穿透 externalWriter 检查真实运行/等待态，防止被其他客户端占用叠加执行中/等待态的主会话误显菜单项并点击报 409。
 * - 用户要求所有实例均永久删除原生历史；旧服务不能把仅移出列表的成功回执冒充永久删除；
 * - 用户要求简化删除说明，同时保留目标名称、永久删除原生会话历史、不可恢复与项目文件不受影响等核心边界；
 * - 用户要求（2026-12-07）：输入区不再重复展示删除横幅，删除核对由侧栏会话行菜单承担；因此删除失败或返回 outcomeUnknown/unknown 时必须通过顶部 Toast 明确告知原因（仅正常在途 pending 保持静默并由后台退避轮询收敛），避免界面看似一直无返回。
 */
export function buildThreadContextMenuItems(params: BuildThreadMenuParams): readonly ThreadContextMenuDescriptor[] {
  const {
    thread,
    status,
    platform,
    canOpenInWindow = false,
    canOpenInLocalApp = false,
    readOnly = false,
    backendConnected = true,
    unreadPending = false,
    deletion = null,
    deletionCheckPending = false,
    deletionConflict = false,
  } = params;
  const effectiveReadOnly = readOnly || backendConnected === false;
  const isDesktop = platform === "desktop";
  const isDeleting = Boolean(deletion && deletion.state !== "confirming" && deletion.state !== "deleted");
  const isDeletionLocked = Boolean(deletion && deletion.state !== "deleted");

  // 用户要求（OPT-017）：穿透 externalWriter 检查真实运行/等待态，
  // 防止被其他客户端占用叠加执行中/等待态的主会话误显菜单项并点击报 409。
  const underlyingStatus = status.state === "occupied" ? resolveSessionStatus({ ...thread, externalWriter: false }) : status;
  const isUnread = resolveSidebarThreadUnreadState(thread, underlyingStatus);
  const hideToggleRead = underlyingStatus.state === "running" || underlyingStatus.state === "waitingApproval" || underlyingStatus.state === "waitingInput";

  const isPinned = Boolean(params.isPinned ?? thread.pinned);

  const items: ThreadContextMenuDescriptor[] = [
    {
      id: "rename",
      label: "重命名",
      icon: "edit",
      disabled: effectiveReadOnly || isDeletionLocked,
    },
    {
      id: "toggle-pin",
      label: isPinned ? "取消置顶" : "置顶",
      icon: "pin",
      disabled: effectiveReadOnly || isDeletionLocked,
    },
  ];

  if (!hideToggleRead) {
    items.push({
      id: "toggle-read",
      label: isUnread ? "标记为已读" : "标记为未读",
      icon: isUnread ? "markRead" : "markUnread",
      disabled: effectiveReadOnly || isDeletionLocked || unreadPending,
    });
  }

  if (isDesktop && canOpenInWindow) {
    items.push({
      id: "open-in-window",
      label: "独立窗口打开",
      icon: "window",
      disabled: isDeletionLocked,
    });
  }

  const hasCwd = typeof thread.cwd === "string" && thread.cwd.trim().length > 0;
  const formattedSessionId = formatSessionIdForCopy(thread);
  const hasSessionId = formattedSessionId.length > 0;

  items.push({
    id: "copy",
    label: "复制",
    icon: "copy",
    separatorBefore: true,
    hasSubmenu: true,
    submenu: [
      { id: "copy-cwd", label: "复制工作路径", icon: "folderClosed", disabled: !hasCwd },
      { id: "copy-session-id", label: "复制会话 ID", icon: "copy", disabled: !hasSessionId },
    ],
  });

  if (isDesktop && canOpenInLocalApp && !readOnly) {
    // 对齐旧基线 sidebar/list.js:179：展示「打开方式 >」二级子菜单，保留 id="open-in-local" 兼容既有契约。
    items.push({
      id: "open-in-local",
      label: "打开方式",
      icon: "folder",
      hasSubmenu: true,
      disabled: isDeletionLocked,
    });
  }

  if (params.inPrioritySection) {
    const removeDisabled = effectiveReadOnly || isDeletionLocked || params.canRemoveFromPriority === false;
    const reason = !isDeletionLocked && removeDisabled && params.removeFromPriorityDisabledReason ? params.removeFromPriorityDisabledReason : "";
    items.push({
      id: "remove-from-priority",
      label: "移出分组",
      accessibleLabel: reason ? `移出分组：${reason}` : undefined,
      icon: "removeFromGroup",
      separatorBefore: true,
      disabled: removeDisabled,
    });
  }

  items.push({
    id: "delete",
    label: isDeleting ? (deletion?.state === "submitting" ? "正在删除会话…" : "核对删除结果") : "删除会话",
    icon: "trash",
    danger: true,
    separatorBefore: true,
    disabled: isDeleting ? deletion?.state === "submitting" || deletionCheckPending : effectiveReadOnly || isDeletionLocked || deletionConflict,
  });

  return items;
}

/* ============================================================================
 * 7. 优先事项菜单、会话副态徽章、重命名校验、会话 ID 复制与时间工具
 * ========================================================================== */

export interface PriorityHeaderMenuItemDescriptor {
  readonly id: "show-pinned" | "priority-sort-default" | "priority-sort-status";
  readonly group: string;
  readonly label: string;
  readonly accessibleLabel: string;
  readonly icon: "pin" | "sortOrder" | "sortStatus";
  readonly role: "menuitemcheckbox" | "menuitemradio";
  readonly selected: boolean;
  readonly keepOpen: true;
  readonly disabled: boolean;
}

/**
 * 构造最近视图「优先事项」分组头右侧「更多功能」菜单项（对齐产品规范方案 B）：
 * - 分组显示：「置顶」独立开关（控制最近视图置顶分区显隐，不改会话真实置顶态）；
 * - 排序规则：「状态优先」（默认，排首位）与「加入顺序」互斥单选。
 */
export function buildPriorityHeaderMenuItems(params: {
  readonly showPinned: boolean;
  readonly prioritySort: PrioritySortMode;
  readonly disabled?: boolean;
  readonly disabledReason?: string;
}): readonly PriorityHeaderMenuItemDescriptor[] {
  const disabled = params.disabled === true;
  const reason = params.disabledReason?.trim() || "";
  // 用户要求默认使用“状态优先”且在“排序规则”分组排在第一位，缺失或非“default”值均回退为“status”。
  const currentSort: PrioritySortMode = params.prioritySort === "default" ? "default" : "status";
  const withReason = (label: string) => (disabled && reason ? `${label}：${reason}` : label);

  return [
    {
      id: "show-pinned",
      group: "分组显示",
      label: "置顶",
      accessibleLabel: withReason("置顶"),
      icon: "pin",
      role: "menuitemcheckbox",
      selected: params.showPinned === true,
      keepOpen: true,
      disabled,
    },
    {
      id: "priority-sort-status",
      group: "排序规则",
      label: "状态优先",
      accessibleLabel: withReason("状态优先"),
      icon: "sortStatus",
      role: "menuitemradio",
      selected: currentSort === "status",
      keepOpen: true,
      disabled,
    },
    {
      id: "priority-sort-default",
      group: "排序规则",
      label: "加入顺序",
      accessibleLabel: withReason("加入顺序"),
      icon: "sortOrder",
      role: "menuitemradio",
      selected: currentSort === "default",
      keepOpen: true,
      disabled,
    },
  ];
}

export interface ThreadSecondaryBadges {
  readonly backgroundTaskCount: number;
  readonly scheduledMessageCount: number;
  readonly scheduledLabel: string;
  readonly waitingKind: "approval" | "reply" | "both" | null;
  readonly waitingLabel: string;
  readonly isExternalWriter: boolean;
  readonly deletionState: "submitting" | "pending" | "unknown" | null;
  readonly deletionLabel: string;
  readonly isDeletionLocked: boolean;
}

/**
 * 提取侧栏会话行的完整副态展示信息：
 * - 后台任务计数（backgroundTaskCount）
 * - 定时发送数量与提示文案（scheduledMessageCount / scheduledLabel）
 * - 等待审批 / 等待回复类型与提示文案（waitingKind / waitingLabel）
 * - 外部占用锁标（isExternalWriter）
 * - 删除中 / 处理中 / 结果待核对视觉降级与锁定态（deletionState / isDeletionLocked）
 */
export function resolveThreadSecondaryBadges(
  thread: SidebarThreadEntry,
  options: {
    readonly deletion?: ThreadDeletionRecord | null;
    readonly nowMs?: number;
  } = {},
): ThreadSecondaryBadges {
  const nowMs = options.nowMs ?? Date.now();
  const backgroundTaskCount = countBackgroundTasks(thread);
  const scheduledSummary = thread.scheduledMessageSummary;
  const scheduledSummaryCount =
    scheduledSummary &&
    typeof scheduledSummary.count === "number" &&
    Number.isSafeInteger(scheduledSummary.count) &&
    scheduledSummary.count > 0 &&
    typeof scheduledSummary.nextSendAtMs === "number" &&
    Number.isSafeInteger(scheduledSummary.nextSendAtMs) &&
    scheduledSummary.nextSendAtMs > 0
      ? scheduledSummary.count
      : 0;
  const fallbackScheduledCount =
    typeof thread.scheduledMessageCount === "number" && Number.isSafeInteger(thread.scheduledMessageCount) && thread.scheduledMessageCount > 0
      ? thread.scheduledMessageCount
      : 0;
  const scheduledMessageCount = scheduledSummaryCount > 0 ? scheduledSummaryCount : fallbackScheduledCount;
  let scheduledLabel = "";
  if (scheduledSummaryCount > 0 && scheduledSummary?.nextSendAtMs) {
    const timeText = formatScheduledSendTime(scheduledSummary.nextSendAtMs, nowMs);
    scheduledLabel = scheduledSummaryCount > 1 ? `待定时发送 ${scheduledSummaryCount} 条，最近：${timeText}` : `待定时发送 · ${timeText}`;
  } else if (fallbackScheduledCount > 0) {
    scheduledLabel = fallbackScheduledCount > 1 ? `待定时发送 ${fallbackScheduledCount} 条` : "待定时发送";
  }

  const waiting = sessionWaitingDetails(adaptStatusInputForLegacy(thread) as unknown as Parameters<typeof sessionWaitingDetails>[0]);
  let waitingKind: ThreadSecondaryBadges["waitingKind"] = null;
  let waitingLabel = "";
  if (waiting.approval || waiting.reply || waiting.unknown) {
    if (waiting.unknown || (waiting.approval && waiting.reply)) {
      waitingKind = "both";
      waitingLabel = "等待你的回复或审批";
    } else if (waiting.approval) {
      waitingKind = "approval";
      waitingLabel = "等待你的审批";
    } else {
      waitingKind = "reply";
      waitingLabel = "等待你的回复";
    }
  }

  const isExternalWriter = thread.externalWriter === true;
  const rawDelState = options.deletion?.state;
  const deletionState: ThreadSecondaryBadges["deletionState"] =
    rawDelState === "submitting" || rawDelState === "pending" || rawDelState === "unknown" ? rawDelState : null;
  const deletionLabel = deletionState === "submitting" ? "正在删除…" : deletionState === "pending" ? "删除处理中" : deletionState === "unknown" ? "待核对" : "";
  const isDeletionLocked = Boolean(options.deletion && options.deletion.state !== "deleted");

  return {
    backgroundTaskCount,
    scheduledMessageCount,
    scheduledLabel,
    waitingKind,
    waitingLabel,
    isExternalWriter,
    deletionState,
    deletionLabel,
    isDeletionLocked,
  };
}

export const THREAD_RENAME_MAX_LENGTH = 200;

export interface ThreadRenameValidation {
  readonly valid: boolean;
  readonly trimmed: string;
  readonly unchanged: boolean;
  readonly error: string | null;
}

/** 校验重命名弹窗输入（严格沿用后端 1–200 字符限制与无变化短路）。 */
export function validateThreadRenameTitle(rawTitle: string, currentTitle: string = ""): ThreadRenameValidation {
  const trimmed = rawTitle.trim();
  if (!trimmed || trimmed.length > THREAD_RENAME_MAX_LENGTH) {
    return {
      valid: false,
      trimmed,
      unchanged: false,
      error: "会话名称需为 1–200 个字符。",
    };
  }
  const unchanged = trimmed === currentTitle;
  return {
    valid: true,
    trimmed,
    unchanged,
    error: null,
  };
}

/**
 * 统一封装会话 ID 复制格式（直接复用真源 assets/harness/session-id-copy.js，零重复实现）：
 * - WSL 会话：`WSL 名称 实例名称 会话 ID`；
 * - 本机会话：`实例名称 会话 ID`；
 * - 优先使用 nativeId，字段缺失、矛盾或含非法空白控制字符时返回空串。
 */
export function formatSessionIdForCopy(
  item: Pick<SidebarThreadEntry, "id" | "nativeId" | "backend" | "instanceId" | "wslDistribution"> | null | undefined,
): string {
  return rawFormatSessionIdForCopy(item);
}

/**
 * 提取侧栏排序与日期分组基准时间戳：
 * 用户要求区分桌面浏览与真实活动，优先使用原生 recencyAt，仅旧数据缺失时回退 updatedAtMs / updatedAt / createdAt。
 */
export function sidebarRecencyTimestamp(item: Pick<SidebarThreadEntry, "recencyAt" | "updatedAtMs" | "updatedAt" | "createdAt">): number {
  return (
    normalizeUnixTimestampMs(item.recencyAt, 0) ||
    normalizeUnixTimestampMs(item.updatedAtMs, 0) ||
    normalizeUnixTimestampMs(item.updatedAt, 0) ||
    normalizeUnixTimestampMs(item.createdAt, 0)
  );
}

/**
 * 对齐旧基线 list.js:1506-1513（`sortThreads(items, mode)`）：
 * - `"updated_at"`：按最近活动时间降序（`sidebarRecencyTimestamp` → `createdAt` → `id`）；
 * - `"manual"`（默认）：严格保持服务端 `pinnedThreads` 原顺序（Codex 原生置顶顺序 → Claude → Antigravity）。
 */
export function sortSidebarThreads<T extends SidebarThreadEntry>(items: readonly T[], mode: SidebarSortOrder = "manual"): T[] {
  if (mode !== "updated_at") return [...items];
  return [...items].sort(
    (left, right) =>
      sidebarRecencyTimestamp(right) - sidebarRecencyTimestamp(left) ||
      normalizeUnixTimestampMs(right.createdAt, 0) - normalizeUnixTimestampMs(left.createdAt, 0) ||
      left.id.localeCompare(right.id),
  );
}

/** 解析会话所属项目展示名（用于最近视图两行卡片第二行与置顶行）。 */
export function resolveThreadProjectName(
  item: Pick<SidebarThreadEntry, "projectId" | "cwd">,
  projectNameById?: ReadonlyMap<string, string> | Readonly<Record<string, string>>,
): string {
  if (item.projectId && projectNameById) {
    const mapped =
      typeof (projectNameById as ReadonlyMap<string, string>).get === "function"
        ? (projectNameById as ReadonlyMap<string, string>).get(item.projectId)
        : (projectNameById as Readonly<Record<string, string>>)[item.projectId];
    if (mapped && mapped.trim()) return mapped.trim();
  }
  const cwd = typeof item.cwd === "string" ? item.cwd.replace(/[\\/]+$/, "") : "";
  if (cwd) {
    const base = cwd.split(/[\\/]/).pop();
    if (base && base.trim()) return base.trim();
  }
  return "未分配项目";
}

export const PROJECT_EXPAND_MORE_PREFIX = "__elves_project_more__:";

export interface ProjectExpandMoreSentinelMeta {
  readonly projectId: string;
  readonly hiddenCount: number;
  readonly totalCount: number;
}

/** 构造项目视图内单组「显示更多会话」虚拟列表哨兵行，使虚拟滚动原生支持项目内增量展开。 */
export function buildProjectExpandMoreSentinel(projectId: string, hiddenCount: number, totalCount: number): SidebarThreadEntry {
  return {
    id: `${PROJECT_EXPAND_MORE_PREFIX}${projectId}`,
    projectId,
    title: `显示更多会话（还有 ${hiddenCount} 条）`,
    subtitle: `${hiddenCount}:${totalCount}`,
  };
}

/** 识别并解析项目内「显示更多会话」虚拟行哨兵。 */
export function parseProjectExpandMoreSentinel(
  thread: Pick<SidebarThreadEntry, "id" | "projectId" | "subtitle"> | null | undefined,
): ProjectExpandMoreSentinelMeta | null {
  if (!thread || typeof thread.id !== "string" || !thread.id.startsWith(PROJECT_EXPAND_MORE_PREFIX)) return null;
  const projectId = thread.id.slice(PROJECT_EXPAND_MORE_PREFIX.length);
  const [hiddenRaw, totalRaw] = String(thread.subtitle || "").split(":");
  const hiddenCount = Math.max(1, Number(hiddenRaw) || 1);
  const totalCount = Math.max(hiddenCount, Number(totalRaw) || hiddenCount);
  return { projectId, hiddenCount, totalCount };
}

/** 格式化侧栏会话紧凑相对时间（用于右侧辅助时间戳展示）。 */
export function formatSidebarRelativeTime(timestampMs: number | null | undefined, nowMs: number = Date.now()): string {
  const normalizedMs = normalizeUnixTimestampMs(timestampMs, 0);
  if (normalizedMs <= 0) {
    return "";
  }
  const diffMs = nowMs - normalizedMs;
  if (diffMs < 60_000) return "刚刚";
  const minutes = Math.floor(diffMs / 60_000);
  if (minutes < 60) return `${minutes} 分钟前`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours} 小时前`;
  const days = Math.floor(hours / 24);
  if (days === 1) return "昨天";
  if (days < 7) return `${days} 天前`;
  const date = new Date(normalizedMs);
  const now = new Date(nowMs);
  const mm = String(date.getMonth() + 1).padStart(2, "0");
  const dd = String(date.getDate()).padStart(2, "0");
  if (date.getFullYear() === now.getFullYear()) {
    return `${mm}/${dd}`;
  }
  return `${date.getFullYear()}/${mm}/${dd}`;
}

/* ============================================================================
 * 8. 侧栏品牌归属、行悬停提示、选中行实时请求聚合、优先事项控制门控与按压/悬停守卫
 * ========================================================================== */

/**
 * 用户要求 Codex、Claude 与 Antigravity 列表均显示对应品牌，置顶不再用通用聊天图标；
 * 最近列表仅在标题行放图标，与项目/置顶列表共用 1em 尺寸、3px 间距和文字居中对齐规则。（LP-0738 按 6072e9be6 恢复）
 */
export function resolveThreadBackend(thread: Pick<SidebarThreadEntry, "id" | "backend">): "codex" | "claude" | "antigravity" {
  if (thread.backend === "claude" || /^claude-/i.test(thread.id)) return "claude";
  if (thread.backend === "antigravity" || /^antigravity-/i.test(thread.id)) return "antigravity";
  return "codex";
}

/**
 * 用户要求当前主会话收到审批或问答立即提醒；正文里的新请求优先于尚未刷新的目录快照，所以选中会话只借用 thread.requests。
 * 执行与未读必须以侧栏条目为准：它随 turn/started、turn/completed、readState 事件和已读回执实时更新。（LP-0738 按 6072e9be6 恢复）
 */
export function mergeSelectedThreadRequests<T extends SidebarThreadEntry>(
  thread: T,
  selectedThreadId: string | null | undefined,
  liveRequests: ReadonlyArray<{ readonly method?: string }> | null | undefined,
): T {
  if (!selectedThreadId || thread.id !== selectedThreadId || !Array.isArray(liveRequests)) return thread;
  return { ...thread, requests: liveRequests };
}

/**
 * 状态位悬停会让出给“…”按钮；占用、等待、异常、后台与定时提示同步到标题提示，鼠标仍可查看。（LP-0738 按 6072e9be6 恢复）
 * 删除提交中/待核对态同步拼接对应删除状态说明。
 */
export function buildThreadRowTitleTooltip(
  thread: Pick<SidebarThreadEntry, "id" | "title">,
  status: ResolvedSessionStatus,
  deletion?: ThreadDeletionRecord | null,
): string {
  const baseTitle = thread.title?.trim() || thread.id;
  const deleting = Boolean(deletion && deletion.state !== "confirming" && deletion.state !== "deleted");
  if (deleting) {
    return `${baseTitle} · ${deletion?.state === "submitting" ? "正在删除会话…" : "待核对删除结果"}`;
  }
  if (
    status.state === "occupied" ||
    status.state === "waitingApproval" ||
    status.state === "waitingInput" ||
    status.state === "error" ||
    status.state === "background" ||
    status.state === "scheduled"
  ) {
    return status.ariaLabel ? `${baseTitle} · ${status.ariaLabel}` : baseTitle;
  }
  return baseTitle;
}

/** 统一侧栏会话右键菜单显示与点击切换的未读态口径（LP-0738 按 6072e9be6 恢复：旧位置 assets/harness/features/sidebar/list.js:1647-1649）。 */
export function resolveSidebarThreadUnreadState(
  thread: Pick<SidebarThreadEntry, "unread" | "hasUnreadTurn">,
  underlyingStatus?: ResolvedSessionStatus,
): boolean {
  return Boolean(thread.unread || thread.hasUnreadTurn === true || underlyingStatus?.state === "unread");
}

/**
 * 按 6072e9be6 恢复（LP-0736）：旧位置 assets/harness/features/sidebar/list.js:1090-1095（createPrioritySortSwitchAction）。
 * 重复点击当前已选排序项且无在途切换时短路，存在在途切换时允许反向切回。
 */
export function shouldTriggerPrioritySortSwitch(
  targetSort: PrioritySortMode,
  currentSort: PrioritySortMode,
  allowPendingSortSwitch: boolean | (() => boolean) = false,
): boolean {
  const allowPending = typeof allowPendingSortSwitch === "function" ? allowPendingSortSwitch() : allowPendingSortSwitch === true;
  return currentSort !== targetSort || allowPending;
}

export interface PriorityControlsStateInput {
  readonly scope: string;
  readonly online: boolean;
  readonly readOnly: boolean;
  readonly clearing: boolean;
  readonly sharedPreferencesReady: boolean;
  readonly sharedPreferencesError?: string | null;
}

export interface PriorityControlsState {
  readonly clearDisabled: boolean;
  readonly menuDisabled: boolean;
  readonly menuDisabledReason: string;
}

/**
 * 按 6072e9be6 恢复（LP-0005 / LP-0740 / LP-0741）：旧位置 assets/harness/features/sidebar/list.js:1966-1976。
 * 统一计算优先事项顶部「清除已读会话」按钮与「优先事项更多功能」菜单的禁用态与说明文案。
 */
export function resolvePriorityControlsState(input: PriorityControlsStateInput): PriorityControlsState {
  const hasScope = Boolean(input.scope && input.scope.trim());
  const clearDisabled = input.clearing || !hasScope || !input.online || input.readOnly;
  const menuDisabled = !hasScope || !input.online || input.readOnly || !input.sharedPreferencesReady;
  const menuDisabledReason = input.readOnly
    ? "只读模式下不可修改"
    : !hasScope || !input.online
      ? "当前离线，暂不可修改"
      : !input.sharedPreferencesReady
        ? input.sharedPreferencesError?.trim() || "共享设置尚未就绪，暂不可修改"
        : "";
  return { clearDisabled, menuDisabled, menuDisabledReason };
}

export interface PriorityFocusedThreadInput {
  readonly activeRoute?: MainNavRouteId | string | null;
  readonly creating?: boolean;
  readonly selectedThreadId?: string | null;
  readonly relatedSessionView?: { readonly parentThreadId?: string | null; readonly openedFromThreadId?: string | null } | null;
  readonly threadMeta?: { readonly parentThreadId?: string | null; readonly openedFromThreadId?: string | null } | null;
}

/**
 * 按 6072e9be6 恢复（LP-0049）：旧位置 assets/harness/features/sidebar/list.js:673-688（focusedRecentPriorityThreadId）。
 * 离开主会话页或新建态返回 null；手机/整页进入当前主会话的侧边会话或子智能体时，仍视为正在处理所属主会话，避免误触发主会话切离下沉。
 */
export function resolvePriorityFocusedThreadId(input: PriorityFocusedThreadInput): string | null {
  if (input.activeRoute && input.activeRoute !== "sessions") return null;
  if (input.creating === true) return null;
  const relatedOwner =
    input.relatedSessionView?.parentThreadId ||
    input.relatedSessionView?.openedFromThreadId ||
    input.threadMeta?.parentThreadId ||
    input.threadMeta?.openedFromThreadId;
  if (typeof relatedOwner === "string" && relatedOwner.trim()) return relatedOwner.trim();
  return typeof input.selectedThreadId === "string" && input.selectedThreadId.trim() ? input.selectedThreadId.trim() : null;
}

export interface ThreadAutoNamingGateInput {
  readonly capabilities?: Readonly<Record<string, boolean | undefined>> | null;
  readonly sharedSettings?: {
    readonly ready?: boolean;
    readonly scope?: string | null;
    readonly settings?: { readonly conversationNaming?: { readonly enabled?: boolean } | null } | null;
  } | null;
  readonly currentScope?: string | null;
}

/**
 * 按 6072e9be6 恢复（LP-0732）：旧位置 assets/harness/features/sidebar/actions.js:671。
 * 仅当后端声明 conversationNamingMessages === true 且共享设置已开启 conversationNaming.enabled 时，重命名弹窗才展示自动命名入口。
 */
export function canShowThreadAutoNamingActions(input: ThreadAutoNamingGateInput): boolean {
  if (input.capabilities?.conversationNamingMessages !== true) return false;
  const shared = input.sharedSettings;
  if (!shared) return false;
  if (input.currentScope && shared.scope && shared.scope !== input.currentScope) return false;
  return shared.settings?.conversationNaming?.enabled === true;
}

export interface PriorityRemoveStateInput {
  readonly scope: string;
  readonly online: boolean;
  readonly readOnly: boolean;
  readonly clearing: boolean;
  readonly clearable: boolean;
}

export interface PriorityRemoveState {
  readonly disabled: boolean;
  readonly disabledReason: string;
}

/**
 * 统一计算优先事项分组内会话右键「移出分组」的禁用态与原因文案；
 * 用户要求：已读且空闲无待处理，或异常状态（无运行/等待/活跃队列）的会话均允许立即移出分组，不再受排序保护期限制。
 */
export function resolvePriorityRemoveState(input: PriorityRemoveStateInput): PriorityRemoveState {
  const hasScope = Boolean(input.scope && input.scope.trim());
  const disabled = input.clearing || !hasScope || !input.online || input.readOnly || !input.clearable;
  const disabledReason = input.clearing
    ? "正在移出优先事项"
    : !hasScope || !input.online
      ? "当前离线，暂不可移出分组"
      : !input.clearable
        ? "仅空闲且已读或异常状态的会话可移出分组"
        : "";
  return { disabled, disabledReason };
}

interface SidebarPressEventTargetLike {
  readonly isConnected?: boolean;
  addEventListener: (type: string, listener: (event: unknown) => void, options?: boolean | AddEventListenerOptions) => void;
  removeEventListener: (type: string, listener: (event: unknown) => void, options?: boolean | EventListenerOptions) => void;
}

interface SidebarPressElementLike {
  readonly nodeType?: number;
  readonly parentElement?: SidebarPressElementLike | null;
  closest?: (selector: string) => SidebarPressElementLike | null;
  contains?: (other: unknown) => boolean;
}

export interface SidebarPressGuardOptions {
  readonly root: SidebarPressEventTargetLike;
  readonly win: SidebarPressEventTargetLike;
  readonly onPressingChange: (pressing: boolean) => void;
  readonly setTimer?: (callback: () => void, ms: number) => unknown;
  readonly clearTimer?: (timerId: unknown) => void;
}

export const SIDEBAR_PRESS_GUARD_SAFETY_MS = 1500;
export const SIDEBAR_PRESS_GUARD_SAME_ROW_FLUSH_MS = 60;
const SIDEBAR_PRESS_ANCHOR_SELECTOR =
  '.thread-row, .project-header, .section-label, .load-more, [data-row-kind="thread"], [data-row-kind="project"], [data-row-kind="section"], [data-row-kind="project-load-more"], [data-section-header], [data-sidebar-load-more="true"], [data-sidebar-show-more-recent="true"]';

/**
 * 点击会话行或分组头期间（pointerdown 至 pointerup/click）若后台 SSE、轮询或切回窗口触发重排，
 * 在 #sidebar-content 上安装按压守卫，覆盖会话行、项目头、分组头与加载更多按钮；
 * 行内 pointerup 延后 60ms 兜底释放，拖出释放/pointercancel/blur 0ms 释放，click 捕获立即解锁，1500ms 兜底自动释放。（LP-0736 按 6072e9be6 恢复）
 */
export function installSidebarPressGuard(options: SidebarPressGuardOptions): () => void {
  const { root, win, onPressingChange } = options;
  const setTimer = options.setTimer ?? ((cb: () => void, ms: number) => setTimeout(cb, ms));
  const clearTimer = options.clearTimer ?? ((id: unknown) => clearTimeout(id as ReturnType<typeof setTimeout>));

  let active = false;
  let pointerId: number | null = null;
  let pressedAnchor: SidebarPressElementLike | null = null;
  let safetyTimer: unknown = null;
  let flushTimer: unknown = null;
  let disposed = false;

  const clearTimers = () => {
    if (safetyTimer !== null) {
      clearTimer(safetyTimer);
      safetyTimer = null;
    }
    if (flushTimer !== null) {
      clearTimer(flushTimer);
      flushTimer = null;
    }
  };

  const releaseNow = () => {
    clearTimers();
    const wasActive = active;
    active = false;
    pointerId = null;
    pressedAnchor = null;
    if (wasActive) onPressingChange(false);
  };

  const scheduleRelease = (delayMs = 0) => {
    if (!active) return;
    clearTimers();
    flushTimer = setTimer(() => {
      flushTimer = null;
      releaseNow();
    }, delayMs);
  };

  const resolveElement = (rawTarget: unknown): SidebarPressElementLike | null => {
    const candidate = rawTarget as SidebarPressElementLike | null | undefined;
    if (!candidate) return null;
    return candidate.nodeType === 1 ? candidate : (candidate.parentElement ?? null);
  };

  const onPointerDown = (rawEvent: unknown) => {
    if (disposed || root.isConnected === false) {
      dispose();
      return;
    }
    const event = rawEvent as { isPrimary?: boolean; button?: number; pointerId?: number; target?: unknown };
    if (event.isPrimary === false || (event.button != null && event.button !== 0)) return;
    const target = resolveElement(event.target);
    const anchor = target?.closest?.(SIDEBAR_PRESS_ANCHOR_SELECTOR) ?? null;
    if (!anchor) return;
    clearTimers();
    active = true;
    pointerId = typeof event.pointerId === "number" ? event.pointerId : null;
    pressedAnchor = anchor;
    onPressingChange(true);
    safetyTimer = setTimer(() => {
      safetyTimer = null;
      releaseNow();
    }, SIDEBAR_PRESS_GUARD_SAFETY_MS);
  };

  const onClick = () => {
    if (disposed || root.isConnected === false) {
      dispose();
      return;
    }
    if (active) releaseNow();
  };

  const onPointerRelease = (rawEvent: unknown) => {
    if (disposed || root.isConnected === false) {
      dispose();
      return;
    }
    if (!active) return;
    const event = rawEvent as { type?: string; pointerId?: number; target?: unknown };
    if (pointerId !== null && typeof event.pointerId === "number" && event.pointerId !== pointerId) return;
    const target = resolveElement(event.target);
    const sameRowUp = event.type === "pointerup" && Boolean(pressedAnchor && target && (pressedAnchor === target || pressedAnchor.contains?.(target) === true));
    scheduleRelease(sameRowUp ? SIDEBAR_PRESS_GUARD_SAME_ROW_FLUSH_MS : 0);
  };

  const onWindowBlur = () => {
    if (disposed || root.isConnected === false) {
      dispose();
      return;
    }
    if (active) scheduleRelease(0);
  };

  root.addEventListener("pointerdown", onPointerDown, true);
  root.addEventListener("click", onClick, true);
  win.addEventListener("pointerup", onPointerRelease, true);
  win.addEventListener("pointercancel", onPointerRelease, true);
  win.addEventListener("blur", onWindowBlur, false);

  function dispose() {
    if (disposed) return;
    disposed = true;
    root.removeEventListener("pointerdown", onPointerDown, true);
    root.removeEventListener("click", onClick, true);
    win.removeEventListener("pointerup", onPointerRelease, true);
    win.removeEventListener("pointercancel", onPointerRelease, true);
    win.removeEventListener("blur", onWindowBlur, false);
    releaseNow();
  }

  return dispose;
}

export interface PriorityHoverResetOptions {
  readonly win?: SidebarPressEventTargetLike | null;
  readonly doc?: (SidebarPressEventTargetLike & { readonly hidden?: boolean }) | null;
  readonly onReset: () => void;
}

/**
 * 指针悬停在“优先事项”分组标题或列表体期间挂起到期沉降，窗口失焦或页面切后台（document.hidden）时立即复位。（LP-0737 按 6072e9be6 恢复）
 */
export function installPriorityHoverResetListeners(options: PriorityHoverResetOptions): () => void {
  const { win, doc, onReset } = options;
  const onBlur = () => onReset();
  const onVisibilityChange = () => {
    if (doc?.hidden === true) onReset();
  };
  win?.addEventListener("blur", onBlur, false);
  doc?.addEventListener("visibilitychange", onVisibilityChange, false);
  return () => {
    win?.removeEventListener("blur", onBlur, false);
    doc?.removeEventListener("visibilitychange", onVisibilityChange, false);
  };
}
