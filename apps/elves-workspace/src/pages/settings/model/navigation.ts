// 设置页导航注册表与可用性门控（零 DOM、零 React 依赖）：
// 用户要求后续可扩展设置；导航分组、名称和图标集中登记，新增页面不再复制整段侧栏模板。
// 用户要求单层设置页使用分组卡片，不再添加主题/字体/背景的内部导航；设置页不再提供“应用”及“应用信息”，Android 专属工具仅保留通知与诊断。

export type SettingsPageGroupId = "personal" | "agent" | "extensions" | "device";

export type SettingsPageId =
  | "general"
  | "appearance"
  | "shortcuts"
  | "instances"
  | "naming"
  | "permissions"
  | "instructions"
  | "skills"
  | "mcp"
  | "hooks"
  | "notifications"
  | "diagnostics";

export type SettingsPageIconKey = "settings" | "sun" | "keyboard" | "allSessions" | "edit" | "shield" | "skillCard" | "network" | "hook" | "globe" | "tools";

export interface SettingsPageNavItem {
  readonly id: SettingsPageId;
  /** 对应旧基线 dialog.js / instance-settings.js 中的路由标识，便于双向映射。 */
  readonly legacyId: string;
  readonly groupId: SettingsPageGroupId;
  readonly label: string;
  readonly description?: string;
  readonly icon: SettingsPageIconKey;
  readonly androidOnly?: boolean;
  readonly requiresConnection?: boolean;
  readonly requiresCapability?: "conversationNamingMessages" | "unifiedMcp" | "unifiedSkills";
  readonly preloadable?: boolean;
}

export interface SettingsPageNavGroup {
  readonly id: SettingsPageGroupId;
  readonly legacyId: string;
  readonly label: string;
  readonly androidOnly?: boolean;
  readonly items: readonly SettingsPageNavItem[];
}

// 用户要求单层子导航集中登记，共 4 组 12 子页：
// 个人（常规/外观/快捷键）、智能体（会话实例/会话命名/权限/自定义指令）、扩展（Skills/MCP/钩子）、设备工具（仅 Android：通知事件/诊断日志）。
export const SETTINGS_PAGE_NAV_GROUPS: readonly SettingsPageNavGroup[] = Object.freeze([
  Object.freeze({
    id: "personal" as const,
    legacyId: "personal",
    label: "个人",
    items: Object.freeze([
      Object.freeze({
        id: "general" as const,
        legacyId: "general",
        groupId: "personal" as const,
        label: "常规",
        icon: "settings" as const,
      }),
      Object.freeze({
        id: "appearance" as const,
        legacyId: "customization",
        groupId: "personal" as const,
        label: "外观",
        description: "外观设置仅保存在当前客户端。",
        icon: "sun" as const,
      }),
      Object.freeze({
        id: "shortcuts" as const,
        legacyId: "shortcuts",
        groupId: "personal" as const,
        label: "快捷键",
        icon: "keyboard" as const,
      }),
    ]),
  }),
  Object.freeze({
    id: "agent" as const,
    legacyId: "agents",
    label: "智能体",
    items: Object.freeze([
      // 用户要求模型、思考及压缩配置统一从“会话实例”进入，共用同一个实例选择和保存版本。
      Object.freeze({
        id: "instances" as const,
        legacyId: "types",
        groupId: "agent" as const,
        label: "会话实例",
        description: "按实例管理版本升级、接入方式、显示模型、缓存压缩、连接推理与高级选项。",
        icon: "allSessions" as const,
        requiresConnection: true,
        preloadable: true,
      }),
      // 用户要求该设置入口统一称“会话命名”，与页面标题、提示及产品规范保持一致。
      Object.freeze({
        id: "naming" as const,
        legacyId: "naming",
        groupId: "agent" as const,
        label: "会话命名",
        description: "同一 Harness 的所有实例（Codex、Claude、Antigravity）主会话共用下方命名实例与模型，无需按实例单独选择。",
        icon: "edit" as const,
        requiresConnection: true,
        requiresCapability: "conversationNamingMessages" as const,
        preloadable: true,
      }),
      Object.freeze({
        id: "permissions" as const,
        legacyId: "permissions",
        groupId: "agent" as const,
        label: "权限",
        description: "修改所选实例的全局权限，与原生客户端设置共用。已有会话的单独权限选择保持不变。",
        icon: "shield" as const,
        requiresConnection: true,
        preloadable: true,
      }),
      Object.freeze({
        id: "instructions" as const,
        legacyId: "instructions",
        groupId: "agent" as const,
        label: "自定义指令",
        icon: "edit" as const,
        requiresConnection: true,
        preloadable: true,
      }),
    ]),
  }),
  Object.freeze({
    id: "extensions" as const,
    legacyId: "extensions",
    label: "扩展",
    items: Object.freeze([
      Object.freeze({
        id: "skills" as const,
        legacyId: "skills",
        groupId: "extensions" as const,
        label: "Skills",
        icon: "skillCard" as const,
        requiresConnection: true,
        requiresCapability: "unifiedSkills" as const,
        preloadable: true,
      }),
      Object.freeze({
        id: "mcp" as const,
        legacyId: "mcp",
        groupId: "extensions" as const,
        label: "MCP",
        icon: "network" as const,
        requiresConnection: true,
        requiresCapability: "unifiedMcp" as const,
        preloadable: true,
      }),
      Object.freeze({
        id: "hooks" as const,
        legacyId: "hooks",
        groupId: "extensions" as const,
        label: "钩子",
        description: "查看和管理所选实例的原生钩子。",
        icon: "hook" as const,
        requiresConnection: true,
      }),
    ]),
  }),
  Object.freeze({
    id: "device" as const,
    legacyId: "tools",
    label: "设备工具",
    androidOnly: true,
    items: Object.freeze([
      Object.freeze({
        id: "notifications" as const,
        legacyId: "notifications",
        groupId: "device" as const,
        label: "通知事件",
        icon: "globe" as const,
        androidOnly: true,
        requiresConnection: true,
      }),
      Object.freeze({
        id: "diagnostics" as const,
        legacyId: "diagnostics",
        groupId: "device" as const,
        label: "诊断日志",
        icon: "tools" as const,
        androidOnly: true,
      }),
    ]),
  }),
]);

export const ALL_SETTINGS_PAGE_ITEMS: readonly SettingsPageNavItem[] = Object.freeze(SETTINGS_PAGE_NAV_GROUPS.flatMap(group => [...group.items]));

const PAGE_BY_ID = new Map<string, SettingsPageNavItem>();
const LEGACY_TO_PAGE_ID = new Map<string, SettingsPageId>();
for (const item of ALL_SETTINGS_PAGE_ITEMS) {
  PAGE_BY_ID.set(item.id, item);
  LEGACY_TO_PAGE_ID.set(item.id, item.id);
  LEGACY_TO_PAGE_ID.set(item.legacyId, item.id);
}

export function normalizeSettingsPageId(rawId: unknown, fallback: SettingsPageId = "general"): SettingsPageId {
  if (typeof rawId !== "string") return fallback;
  const trimmed = rawId.trim();
  return LEGACY_TO_PAGE_ID.get(trimmed) ?? fallback;
}

export function getSettingsPageNavItem(pageId: SettingsPageId): SettingsPageNavItem | null {
  return PAGE_BY_ID.get(pageId) ?? null;
}

export interface SettingsNavigationContext {
  isAndroidContainer?: boolean;
  fromLogin?: boolean;
  connected?: boolean;
  readOnly?: boolean;
  capabilities?: Readonly<Record<string, boolean | undefined>>;
}

export interface SettingsPageAvailability {
  readonly visible: boolean;
  readonly available: boolean;
  readonly disabledReason: string;
}

/**
 * 判定单个设置子页的可见性与可用性：
 * - device 分组（通知事件 / 诊断日志）仅 Android App 可见；
 * - fromLogin（登录前设置页）保留全部非 Android 限制菜单或仅开放无需连接的本地页，对依赖连接的远端页返回明确提示原因；
 * - 若服务端显式宣告缺失对应 capability（=== false），标为不可用并说明需更新服务。
 */
export function getSettingsPageAvailability(pageId: SettingsPageId, context: SettingsNavigationContext = {}): SettingsPageAvailability {
  const item = PAGE_BY_ID.get(pageId);
  if (!item) {
    return { visible: false, available: false, disabledReason: "未知设置页面。" };
  }
  const android = Boolean(context.isAndroidContainer);
  if (item.androidOnly && !android) {
    return { visible: false, available: false, disabledReason: "仅在 Android App 中可用。" };
  }
  const fromLogin = Boolean(context.fromLogin);
  const connected = context.connected !== false && !fromLogin;

  if (fromLogin && item.requiresConnection) {
    return {
      visible: false,
      available: false,
      disabledReason: "登录并连接到 Harness 服务后可配置此项。",
    };
  }
  if (!connected && item.requiresConnection) {
    return {
      visible: true,
      available: false,
      disabledReason: "连接远程服务后可读取此设置。",
    };
  }
  if (item.requiresCapability && context.capabilities && context.capabilities[item.requiresCapability] === false) {
    return {
      visible: true,
      available: false,
      disabledReason: "当前 Harness 服务版本暂不支持此功能，请更新服务后重试。",
    };
  }
  return { visible: true, available: true, disabledReason: "" };
}

/** 按运行环境与登录状态过滤可见导航分组（过滤后空分组自动隐藏）。 */
export function getVisibleSettingsNavGroups(context: SettingsNavigationContext = {}): SettingsPageNavGroup[] {
  const groups: SettingsPageNavGroup[] = [];
  for (const group of SETTINGS_PAGE_NAV_GROUPS) {
    if (group.androidOnly && !context.isAndroidContainer) continue;
    const visibleItems = group.items.filter(item => getSettingsPageAvailability(item.id, context).visible);
    if (visibleItems.length > 0) {
      groups.push({ ...group, items: visibleItems });
    }
  }
  return groups;
}

/** 根据请求页与上下文解析安全初始子页（登录前默认进入 appearance 或 general，不可见页自动回退至首个可见页）。 */
export function resolveInitialSettingsPage(requestedPageId: unknown, context: SettingsNavigationContext = {}): SettingsPageId {
  const fallback: SettingsPageId = context.fromLogin ? "appearance" : "general";
  const normalized = normalizeSettingsPageId(requestedPageId, fallback);
  if (getSettingsPageAvailability(normalized, context).visible) {
    return normalized;
  }
  const groups = getVisibleSettingsNavGroups(context);
  return groups[0]?.items[0]?.id ?? "appearance";
}
