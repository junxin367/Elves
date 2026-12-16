// 实例设置修改原生全局配置；编辑区菜单只选择当前会话的权限，两者不能互相代写。
// 用户要求 Codex 菜单与 App 同名同义，只保留这四项；不新增只读、实例设置或命名配置入口。
const codexModes = [
  { value: "auto", label: "请求批准", icon: "permissionAsk", description: "编辑外部文件和使用互联网时始终询问" },
  { value: "guardian-approvals", label: "帮我批准", icon: "shield", description: "仅对检测到的风险操作请求批准" },
  {
    value: "full-access",
    label: "完全访问权限",
    shortLabel: "完全访问",
    icon: "permissionFull",
    description: "可不受限制地访问互联网和你电脑上的任何文件",
  },
  {
    value: "configured",
    label: "自定义 (config.toml)",
    shortLabel: "自定义",
    icon: "settings",
    description: "使用 config.toml 中定义的权限",
  },
];
// Claude 菜单只提供 App 的五种模式；manual/default 共用一项，配置继承和旧 dontAsk 值仅兼容既有记录。
const claudeModes = [
  { value: "default", label: "手动", icon: "claudeManual", description: "每次更改前都先询问" },
  { value: "acceptEdits", label: "接受编辑", icon: "claudeEdits", description: "自动接受所有文件编辑" },
  { value: "plan", label: "计划", icon: "claudePlan", description: "更改前先制定计划" },
  { value: "auto", label: "自动", icon: "claudeAuto", description: "由 Claude 处理权限决策" },
  { value: "bypassPermissions", label: "绕过权限", icon: "claudeBypass", description: "接受所有权限请求" },
];
// 用户要求 Antigravity 权限菜单去除计划模式、增加无限制模式并参考 Claude 绕过权限的菜单效果与警示色；
// 其中 default / accept-edits / auto 经官方 ACP session/set_mode 切换，bypassPermissions 经官方 `agy acp --dangerously-skip-permissions` 生效。
const antigravityModes = [
  { value: "default", label: "询问确认", icon: "claudeManual", description: "按权限设置，在编辑与执行命令前询问" },
  { value: "accept-edits", label: "自动编辑", icon: "claudeEdits", description: "自动接受工作区文件修改，命令仍需确认" },
  { value: "auto", label: "自动执行", icon: "claudeAuto", description: "自动批准文件编辑与安全命令，不可逆操作仍询问" },
  {
    value: "bypassPermissions",
    label: "无限制模式",
    shortLabel: "无限制",
    icon: "claudeBypass",
    description: "自动批准所有权限请求，不再询问",
  },
];

export function permissionOptions(backend, supportedModes = null) {
  const options = backend === "claude" ? claudeModes : backend === "antigravity" ? antigravityModes : codexModes;
  return options
    .filter(
      option =>
        !supportedModes ||
        (backend === "codex" && option.value === "configured") ||
        supportedModes.includes(option.value) ||
        (backend === "claude" && option.value === "default" && supportedModes.includes("manual")),
    )
    .map(option => ({
      ...option,
      value:
        backend === "claude" && option.value === "default" && supportedModes && !supportedModes.includes("default") && supportedModes.includes("manual")
          ? "manual"
          : option.value,
    }));
}

export function permissionModeKnown(backend, mode) {
  return (
    permissionOptions(backend).some(option => option.value === mode) ||
    (backend === "claude" ? ["manual", "configured", "dontAsk"].includes(mode) : backend === "antigravity" ? mode === "configured" : mode === "read-only")
  );
}

export function permissionLabel(backend, mode, creating = false) {
  // 旧会话的只读预设仍按原权限执行；与 App 一致归入“请求批准”，只改变展示，不自动迁移权限。
  const value =
    backend === "claude"
      ? mode === "manual"
        ? "default"
        : mode
      : backend === "antigravity"
        ? mode || "default"
        : mode === "read-only"
          ? "auto"
          : mode || "configured";
  const option = permissionOptions(backend).find(option => option.value === value);
  return option?.shortLabel || option?.label || (backend === "codex" && creating ? "自定义" : "权限");
}

// 用户要求“设置 → 权限”中的默认权限模式菜单参考会话区权限菜单的处理方式：
// 统一复用 340px 宽度、权限菜单样式类（含提权警示色）与高度上限；
// 设置页按用户要求不展示顶部说明（noteOverride: ""），会话区保留顶部/底部说明。
export function configurePermissionPopup(control, backend, { extraItems = 0, includeCodexHeader = true, noteOverride = null } = {}) {
  const codex = backend !== "claude" && backend !== "antigravity";
  const antigravity = backend === "antigravity";
  control.popupClassName = `composer-permissions-popup composer-${backend}-permissions-popup`;
  // 菜单均以 340px 排列图标、说明和勾选；fitPopup 按视口两侧各 8px 收窄，手机入口仍为 28×36px。
  control.popupWidth = 340;
  // Claude 五行模式连同标题、说明约需 400px（预留 440px），Antigravity 四行预留 340px；矮屏仍由 fitPopup 限高并滚动列表。
  const baseMaxHeight = codex ? 360 : antigravity ? 340 : 440;
  control.popupMaxHeight = baseMaxHeight + Math.max(0, extraItems) * 60;
  // 用户要求 Codex 标题与“了解更多”保持同一行；Claude 与 Antigravity 仍把说明放到选项上方。
  control.popupTitle = codex && includeCodexHeader ? "应如何批准 Codex 操作？" : "";
  control.popupHelp = codex && includeCodexHeader ? { label: "了解更多", href: "https://developers.openai.com/codex/agent-approvals-security" } : null;
  control.popupHelpAfterTitle = codex && includeCodexHeader;
  control.popupNotePosition = codex ? "bottom" : "top";
  const defaultNote = codex ? "" : antigravity ? "通过官方 ACP 协议切换权限；无限制模式采用官方免确认参数" : "“绕过权限”仅在该实例 CLI 支持且已允许时显示";
  control.popupNote = noteOverride ?? defaultNote;
  return control;
}
