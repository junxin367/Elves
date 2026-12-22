// 会话实例设置、8 区块响应标准化、账号脱敏/路径保尾截断、权限模式与排序辅助。
// 单实例 API 设置模型与校验位于 ./instanceApiModel 并在此统一重导出。

import type { ExtensionBackend, ExtensionKind } from "./extensionTypes";
import type { ReasoningEffortInput } from "./reasoningEffortModel";
import type { SettingsCapabilities } from "./sharedSettingsModel";

export * from "./instanceApiModel";
export * from "./permissionsModel";

/* ---------- 1. 实例目录与桌面能力判定 ---------- */

export interface SettingsInstanceModelOption {
  id: string;
  model?: string;
  displayName?: string;
  hiddenByInstance?: boolean;
  supportedReasoningEfforts?: readonly ReasoningEffortInput[];
  defaultReasoningEffort?: string;
}

export type InstanceConnectionStatus = "authenticated" | "api" | "unauthenticated" | "error" | "not_installed";
export type InstanceConnectionMode = "api" | "account";

export interface SettingsInstanceRecord {
  id: string;
  name: string;
  label?: string;
  backend: ExtensionBackend;
  environmentId?: string;
  user?: string;
  home?: string;
  executable?: string;
  legacyDefault?: boolean;
  installed: boolean;
  ready: boolean;
  displayed: boolean;
  isWsl?: boolean;
  distribution?: string;
  version?: string;
  connectionMode?: InstanceConnectionMode;
  connectionStatus: InstanceConnectionStatus;
  accountSummary?: string;
  plan?: string;
  apiName?: string;
  apiUrl?: string;
  canConfigureApi?: boolean;
  error?: string;
  models: readonly SettingsInstanceModelOption[];
  hiddenModelIds: readonly string[];
}

/**
 * 判断实例是否为 Claude 账号登录方式（非 API 接入模式）。
 * 用户要求：会话命名与提示词优化对 Claude 账号登录方式禁用实例且不出现在实例选择下拉中，仅放行 Codex 与 API 接入模式的 Claude 实例。
 */
export function isClaudeAccountInstance(instance?: { backend?: string; connectionMode?: string } | null): boolean {
  return instance?.backend === "claude" && instance.connectionMode !== "api";
}

export function canOpenInstanceApiSettings(
  instance: Pick<SettingsInstanceRecord, "backend" | "installed" | "canConfigureApi">,
  capabilities: SettingsCapabilities = {},
  readOnly = false,
): boolean {
  if (readOnly) return false;
  if (capabilities.desktopInstanceApiSettings !== true) return false;
  if (!instance.installed) return false;
  // 用户特定要求：Antigravity 不支持 API 模式接入与设置，仅 Codex 与 Claude 放行。
  if (instance.backend === "antigravity") return false;
  return instance.canConfigureApi !== false;
}

export function canManageExtensionOnDesktop(kind: ExtensionKind, capabilities: SettingsCapabilities = {}, readOnly = false): boolean {
  if (readOnly) return false;
  return kind === "mcp" ? capabilities.desktopMcpManagement === true : capabilities.desktopSkillsManagement === true;
}

/* ---------- 2. /api/settings/instance 8 区块完整数据结构与校验 ---------- */

export type InstanceSettingsSection = "general" | "hooks" | "skills" | "mcp";

export type InstanceSettingsOperation = "read" | "save" | "resetMemories" | "checkUpdate" | "upgrade" | "install" | "login" | "logout";

// 用户确认的「会话实例」页固定 8 区块顺序（三端统一）。
export const INSTANCE_GENERAL_BLOCK_ORDER = Object.freeze([
  "header",
  "runtime",
  "modelVisibility",
  "cacheAndCompaction",
  "connectionAndReasoning",
  "subagentsAndGeneral",
  "memory",
  "advanced",
] as const);

export interface InstanceConnectionInfo {
  mode: "account" | "api";
  authenticated?: boolean | null;
  email?: string | null;
  plan?: string | null;
  apiName?: string;
  apiUrl?: string;
  canConfigureApi: boolean;
  canLogin?: boolean;
  canLogout?: boolean;
  emailProbing?: boolean;
}

export interface InstanceWebsocketInfo {
  state: "custom" | "official";
  enabled: boolean;
  canToggle: boolean;
  message?: string;
}

export interface InstanceRuntimeInfo {
  installed?: boolean;
  path: string;
  version?: string | null;
  latestVersion?: string | null;
  hasUpdate?: boolean;
  updating?: boolean;
  updateStrategy: string;
  lastCheckedAtMs?: number | null;
  installSource?: string;
  installDescription?: string;
  externalReason?: string;
  blockedReason?: string;
  versionError?: string;
  autoUpdateDescription?: string;
}

export interface InstanceExtraSettingChoice {
  value: string;
  label: string;
  description?: string;
}

export interface InstanceExtraSettingOption {
  id: string;
  label: string;
  group: string;
  description: string;
  kind: "boolean" | "integer" | "integerString" | "enum" | "text";
  readOnly: boolean;
  readOnlyReason?: string;
  options: InstanceExtraSettingChoice[];
  min?: number;
  max?: number;
  unit?: string;
  cliPreview?: string;
  defaultLabel?: string;
  defaultValue?: string | null;
  valueInvalid?: boolean;
  enabledKey?: string;
  modeKey?: string;
  modeValue?: string;
  modeOptions?: InstanceExtraSettingChoice[];
}

export interface InstanceInventoryRow {
  id?: string;
  name?: string;
  path?: string;
  transport?: string;
  description?: string;
  canToggle?: boolean;
  enabled?: boolean | null;
  defaultEnabled?: boolean;
  readOnlyReason?: string;
  managed?: boolean;
  installed?: boolean;
  canInstall?: boolean;
  canUninstall?: boolean;
}

export interface InstanceInventoryPayload {
  enabled?: boolean | null;
  message?: string;
  error?: string;
  data: InstanceInventoryRow[];
}

export interface InstanceRuntimeActionResult {
  ok?: boolean;
  upgraded?: boolean;
  installed?: boolean;
  message?: string;
  output?: string;
}

export interface InstanceSettingsPayload {
  ok?: boolean;
  instanceId: string;
  backend: ExtensionBackend;
  readOnly: boolean;
  readOnlyReason?: string;
  revision: string;
  preferenceRevision: string;
  settingsEpoch?: string;
  instanceRevision?: number;
  updated?: boolean;
  settings: Record<string, unknown>;
  connection?: InstanceConnectionInfo | null;
  websocket?: InstanceWebsocketInfo | null;
  runtime?: InstanceRuntimeInfo | null;
  models?: Array<{
    model: string;
    displayName?: string;
    hiddenByInstance?: boolean;
    supportedReasoningEfforts?: Array<{ reasoningEffort: string; description?: string }>;
  }>;
  extraSettings?: InstanceExtraSettingOption[];
  inventory?: InstanceInventoryPayload;
  capabilities?: Record<string, boolean | undefined>;
  capabilityError?: string;
  upgradeResult?: InstanceRuntimeActionResult;
  installResult?: InstanceRuntimeActionResult;
  onboardingRequired?: boolean;
  onboarding?: boolean;
  launched?: boolean;
  command?: string;
  instanceLabel?: string;
  message?: string;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function validateExtraSettingOption(option: unknown, values: Record<string, unknown>): boolean {
  if (!isPlainRecord(option)) return false;
  const id = option.id;
  if (
    typeof id !== "string" ||
    typeof option.label !== "string" ||
    typeof option.group !== "string" ||
    typeof option.description !== "string" ||
    typeof option.readOnly !== "boolean" ||
    !Object.prototype.hasOwnProperty.call(values, id)
  ) {
    return false;
  }
  if (option.valueInvalid != null && typeof option.valueInvalid !== "boolean") return false;
  if (option.unit != null && typeof option.unit !== "string") return false;
  if (option.cliPreview != null && typeof option.cliPreview !== "string") return false;
  if (option.defaultLabel != null && typeof option.defaultLabel !== "string") return false;
  if (
    option.enabledKey != null &&
    (typeof option.enabledKey !== "string" ||
      !option.enabledKey ||
      !Object.prototype.hasOwnProperty.call(values, option.enabledKey) ||
      typeof values[option.enabledKey] !== "boolean")
  ) {
    return false;
  }
  if (option.modeKey != null) {
    if (
      typeof option.modeKey !== "string" ||
      !option.modeKey ||
      !Object.prototype.hasOwnProperty.call(values, option.modeKey) ||
      !Array.isArray(option.modeOptions) ||
      !option.modeOptions.length
    ) {
      return false;
    }
    const modeValid = option.modeOptions.every(choice => isPlainRecord(choice) && typeof choice.value === "string" && typeof choice.label === "string");
    if (!modeValid || !option.modeOptions.some(choice => isPlainRecord(choice) && choice.value === values[option.modeKey as string])) return false;
  }
  const kind = option.kind;
  if (kind !== "boolean" && kind !== "integer" && kind !== "integerString" && kind !== "enum" && kind !== "text") return false;
  if (!Array.isArray(option.options) || option.options.some(c => !isPlainRecord(c) || typeof c.value !== "string" || typeof c.label !== "string")) {
    return false;
  }
  if (option.readOnly) return typeof option.readOnlyReason === "string";
  const val = values[id];
  if (kind === "boolean") return val === null || typeof val === "boolean";
  if (kind === "integer") {
    const min = option.min;
    const max = option.max;
    if (typeof min !== "number" || typeof max !== "number" || !Number.isSafeInteger(min) || !Number.isSafeInteger(max) || min < 1 || max < min) return false;
    return val === null || (typeof val === "number" && Number.isSafeInteger(val) && val >= min && val <= max);
  }
  if (kind === "enum") {
    return val === null || option.options.some(c => isPlainRecord(c) && c.value === val);
  }
  if (kind === "text") {
    const max = option.max;
    if (typeof max !== "number" || !Number.isSafeInteger(max) || max < 1 || max > 20000) return false;
    return (val === null || typeof val === "string") && (option.defaultValue == null || typeof option.defaultValue === "string");
  }
  return false;
}

function validateInstanceBlocks(raw: Record<string, unknown>, values: Record<string, unknown>): void {
  if (raw.connection != null) {
    const conn = raw.connection;
    if (
      !isPlainRecord(conn) ||
      (conn.mode !== "account" && conn.mode !== "api") ||
      typeof conn.canConfigureApi !== "boolean" ||
      (conn.authenticated != null && typeof conn.authenticated !== "boolean") ||
      (conn.canLogin != null && typeof conn.canLogin !== "boolean")
    ) {
      throw new Error("实例接入方式返回格式无效，请重新读取。");
    }
  }
  if (raw.websocket != null) {
    const ws = raw.websocket;
    if (!isPlainRecord(ws) || (ws.state !== "custom" && ws.state !== "official") || typeof ws.enabled !== "boolean" || typeof ws.canToggle !== "boolean") {
      throw new Error("实例 WebSocket 状态返回格式无效，请重新读取。");
    }
  }
  if (raw.runtime != null) {
    const rt = raw.runtime;
    if (
      !isPlainRecord(rt) ||
      typeof rt.path !== "string" ||
      typeof rt.updateStrategy !== "string" ||
      (rt.version != null && typeof rt.version !== "string") ||
      (rt.latestVersion != null && typeof rt.latestVersion !== "string")
    ) {
      throw new Error("实例版本信息返回格式无效，请重新读取。");
    }
  }
  if (values.hiddenModelIds != null) {
    const hidden = values.hiddenModelIds;
    if (
      !Array.isArray(hidden) ||
      hidden.length > 512 ||
      new Set(hidden).size !== hidden.length ||
      hidden.some(id => typeof id !== "string" || !id.length || id.length > 200 || /[\u0000-\u001f\u007f]/u.test(id))
    ) {
      throw new Error("实例模型显示设置返回格式无效，请重新读取。");
    }
  }
  if (raw.extraSettings != null) {
    if (!Array.isArray(raw.extraSettings) || raw.extraSettings.length > 100 || raw.extraSettings.some(opt => !validateExtraSettingOption(opt, values))) {
      throw new Error("实例额外设置字段无法确认，请重新读取。");
    }
  }
}

/** 严格核对并标准化 `/api/settings/instance` 响应载荷（对齐 instance-settings.js checkedResult）。 */
export function validateInstanceSettingsResponse(
  raw: unknown,
  expectedInstanceId: string,
  expectedBackend: ExtensionBackend | undefined,
  section: InstanceSettingsSection,
): InstanceSettingsPayload {
  if (!isPlainRecord(raw) || raw.ok === false) {
    throw new Error("实例设置返回结果无法确认，请重新读取。");
  }
  if (
    raw.instanceId !== expectedInstanceId ||
    (expectedBackend && raw.backend !== expectedBackend) ||
    typeof raw.readOnly !== "boolean" ||
    typeof raw.revision !== "string" ||
    typeof raw.preferenceRevision !== "string" ||
    !isPlainRecord(raw.settings)
  ) {
    throw new Error("实例设置返回结果无法确认，请重新读取。");
  }
  const values = raw.settings;
  validateInstanceBlocks(raw, values);

  const runtimeInstalled = isPlainRecord(raw.runtime) ? raw.runtime.installed !== false : true;
  if (section === "general" && runtimeInstalled) {
    const requiredKeys =
      raw.backend === "codex" ? ["todo", "memories", "multiAgent", "goals"] : raw.backend === "claude" ? ["awaySummaryEnabled", "promptSuggestionEnabled"] : [];
    if (requiredKeys.some(key => !Object.prototype.hasOwnProperty.call(values, key) || (values[key] !== null && typeof values[key] !== "boolean"))) {
      throw new Error("实例常规设置字段不完整，请重新读取。");
    }
    if (
      raw.backend === "codex" &&
      Object.prototype.hasOwnProperty.call(values, "memoriesAllowTools") &&
      values.memoriesAllowTools !== null &&
      typeof values.memoriesAllowTools !== "boolean"
    ) {
      throw new Error("记忆工具开关字段无效，请重新读取。");
    }
    if (
      (raw.backend === "codex" || raw.backend === "antigravity") &&
      Object.prototype.hasOwnProperty.call(values, "persistentSideThreads") &&
      typeof values.persistentSideThreads !== "boolean"
    ) {
      throw new Error("持久侧边开关字段无效，请重新读取。");
    }
    if (Object.prototype.hasOwnProperty.call(values, "disableAutoUpdate") && typeof values.disableAutoUpdate !== "boolean") {
      throw new Error("禁用自动升级开关字段无效，请重新读取。");
    }
  }
  // 按 6072e9be6 恢复（LP-0710）：旧位置 assets/harness/features/settings/instance-settings.js:2416-2449
  if (section === "general" && raw.models != null) {
    if (
      !Array.isArray(raw.models) ||
      raw.models.some(
        model =>
          !isPlainRecord(model) ||
          typeof model.model !== "string" ||
          (model.hiddenByInstance != null && typeof model.hiddenByInstance !== "boolean") ||
          (model.displayName != null && typeof model.displayName !== "string") ||
          (model.supportedReasoningEfforts != null &&
            (!Array.isArray(model.supportedReasoningEfforts) ||
              model.supportedReasoningEfforts.some(effort => !isPlainRecord(effort) || typeof effort.reasoningEffort !== "string"))),
      ) ||
      (raw.backend === "codex" && typeof values.ultraReasoningEnabled !== "boolean")
    ) {
      throw new Error("实例模型设置字段不完整，请重新读取。");
    }
  } else if (section !== "general") {
    const inv = raw.inventory;
    if (
      !isPlainRecord(inv) ||
      (inv.error != null && typeof inv.error !== "string") ||
      !Array.isArray(inv.data) ||
      inv.data.some(
        row =>
          !isPlainRecord(row) ||
          typeof (row.name || row.id || row.path) !== "string" ||
          (row.canToggle === true && typeof row.id !== "string") ||
          (row.enabled != null && typeof row.enabled !== "boolean") ||
          (row.defaultEnabled != null && typeof row.defaultEnabled !== "boolean") ||
          (row.managed != null && typeof row.managed !== "boolean") ||
          (row.installed != null && typeof row.installed !== "boolean") ||
          (row.canInstall != null && typeof row.canInstall !== "boolean") ||
          (row.canUninstall != null && typeof row.canUninstall !== "boolean"),
      ) ||
      (section === "hooks" && (!Object.prototype.hasOwnProperty.call(inv, "enabled") || (inv.enabled !== null && typeof inv.enabled !== "boolean")))
    ) {
      throw new Error("实例扩展列表字段不完整，请重新读取。");
    }
  }
  return raw as unknown as InstanceSettingsPayload;
}

/* ---------- 3. 路径保尾截断与版本格式化（账号邮箱脱敏请直接从 assets/harness/format.js 导入 maskAccountEmail） ---------- */

// 用户要求（2026-12-06）：程序路径在桌面端采用保尾截断，前置目录过长省略、尾部文件名始终可见，划词复制保留完整原始路径。
export function splitExecutablePath(raw: unknown): { prefix: string; tail: string } {
  const value = typeof raw === "string" ? raw : "";
  const sepIndex = Math.max(value.lastIndexOf("\\"), value.lastIndexOf("/"));
  if (sepIndex <= 0 || sepIndex >= value.length - 1) return { prefix: "", tail: value };
  return { prefix: value.slice(0, sepIndex), tail: value.slice(sepIndex) };
}

/** 文本级路径保尾截断预览：当完整路径超长时省略前置目录并始终保留尾部文件名。 */
export function formatPathTailPreview(raw: unknown, maxLength = 48): string {
  const value = typeof raw === "string" ? raw.trim() : "";
  if (!value || maxLength <= 4 || value.length <= maxLength) return value;
  const { prefix, tail } = splitExecutablePath(value);
  if (!prefix || tail.length + 1 >= maxLength) {
    return `…${value.slice(-(maxLength - 1))}`;
  }
  const availablePrefix = Math.max(0, maxLength - tail.length - 1);
  return availablePrefix > 0 ? `${prefix.slice(0, availablePrefix)}…${tail}` : `…${tail}`;
}

export function formatVersionText(version: unknown): string {
  const text = typeof version === "string" ? version.trim() : "";
  if (!text) return "未检测到";
  return /^[vV]/.test(text) ? text : `v${text}`;
}

export function formatRelativeCheckTime(checkedAtMs: unknown, nowMs = Date.now()): string {
  if (typeof checkedAtMs !== "number" || !Number.isFinite(checkedAtMs) || checkedAtMs <= 0) return "";
  const deltaSec = Math.max(0, Math.floor((nowMs - checkedAtMs) / 1000));
  if (deltaSec < 60) return "刚刚已检查";
  const deltaMin = Math.floor(deltaSec / 60);
  if (deltaMin < 60) return `${deltaMin} 分钟前已检查`;
  const deltaHour = Math.floor(deltaMin / 60);
  if (deltaHour < 24) return `${deltaHour} 小时前已检查`;
  return `${Math.floor(deltaHour / 24)} 天前已检查`;
}

/* ---------- 4. 排序辅助 ---------- */

const BACKEND_SORT_RANK: Readonly<Record<ExtensionBackend, number>> = Object.freeze({
  codex: 0,
  claude: 1,
  antigravity: 2,
});

/** 将列表项从 fromIndex 移至 toIndex（不可变返回新数组，供 Codex 模型表拖拽/Alt+↑↓ 排序）。 */
export function moveListItem<T>(list: readonly T[], fromIndex: number, toIndex: number): T[] {
  if (fromIndex < 0 || toIndex < 0 || fromIndex >= list.length || toIndex >= list.length || fromIndex === toIndex) {
    return [...list];
  }
  const next = [...list];
  const [moved] = next.splice(fromIndex, 1);
  if (moved !== undefined) {
    next.splice(toIndex, 0, moved);
  }
  return next;
}

/** 按环境（本机优先 → WSL 发行版字母序）与后端（Codex → Claude → Antigravity）稳定排序实例列表。 */
export function sortInstancesForSettings<T extends Pick<SettingsInstanceRecord, "id" | "backend" | "isWsl" | "distribution" | "name" | "label">>(
  instances: readonly T[],
): T[] {
  return [...instances].sort((left, right) => {
    const leftWsl = Boolean(left.isWsl || left.distribution);
    const rightWsl = Boolean(right.isWsl || right.distribution);
    if (leftWsl !== rightWsl) return leftWsl ? 1 : -1;
    if (leftWsl && rightWsl) {
      const distroCmp = String(left.distribution || "").localeCompare(String(right.distribution || ""));
      if (distroCmp !== 0) return distroCmp;
    }
    const rankCmp = (BACKEND_SORT_RANK[left.backend] ?? 9) - (BACKEND_SORT_RANK[right.backend] ?? 9);
    if (rankCmp !== 0) return rankCmp;
    return String(left.label || left.name || left.id).localeCompare(String(right.label || right.name || right.id));
  });
}
