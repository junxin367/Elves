// 跨实例统一扩展矩阵（MCP 与 Skills 共用）基础类型、常量与最小共用辅助（零 DOM、零 React 依赖）。

export type ExtensionBackend = "codex" | "claude" | "antigravity";
export type ExtensionKind = "mcp" | "skill";
export type ExtensionScope = "user" | "project" | "plugin";
export type ExtensionScopeFilter = "all" | "enabled" | "disabled" | ExtensionScope;
export type McpTransport = "stdio" | "http" | "sse";

// 方案 B+ 阈值：>= 4 实例或容器宽 < 680px 时表头自动切换纯图标模式。
export const MATRIX_ICON_ONLY_THRESHOLD = 4;
export const MATRIX_NARROW_CONTAINER_PX = 680;
export const MCP_ID_PATTERN = /^[a-zA-Z0-9._@-]{1,128}$/;
export const SKILL_ID_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/;
export const SKILL_BODY_MAX_BYTES = 60 * 1024;

export interface ExtensionMatrixInstance {
  id: string;
  name: string;
  label?: string;
  backend: ExtensionBackend;
  available: boolean;
  isWsl?: boolean;
  distribution?: string;
  error?: string;
  configPath?: string;
  skillsDirPath?: string;
  readsAgentsSkills?: boolean;
  hiddenInSidebar?: boolean;
  revision?: string;
  enabledCount?: number;
}

export interface McpInstanceDiff {
  instanceId: string;
  summary?: readonly string[];
  targetPreview?: string;
}

export interface ExtensionMatrixEntry {
  id: string;
  name?: string;
  kind?: ExtensionKind;
  scope?: ExtensionScope;
  transport?: McpTransport;
  command?: string;
  args?: readonly string[];
  cwd?: string;
  env?: Readonly<Record<string, string>>;
  url?: string;
  headers?: Readonly<Record<string, string>>;
  driftedInstances?: readonly string[];
  instanceDiffs?: readonly McpInstanceDiff[];
  targetPreview?: string;
  description?: string;
  path?: string;
  fileCount?: number;
  totalBytes?: number;
  content?: string;
  isExternalLink?: boolean;
  /** 支持统一映射 `{ [instanceId]: boolean }`，也兼容按实例拆分记录的 `{ instanceId, enabled: boolean }` 以便归并。 */
  enabled?: Readonly<Record<string, boolean>> | boolean;
  instanceId?: string;
}

export interface ExtensionMatrixCell {
  entryId: string;
  instanceId: string;
  backend: ExtensionBackend;
  instanceLabel: string;
  available: boolean;
  enabled: boolean;
  disabledReason?: string;
  readsAgentsSkills: boolean;
  isWsl: boolean;
  distribution: string;
}

export interface ExtensionMatrixRow {
  id: string;
  name: string;
  kind: ExtensionKind;
  scope: ExtensionScope;
  transport?: McpTransport;
  description: string;
  targetPreview: string;
  path: string;
  fileCount: number;
  totalBytes: number;
  content: string;
  isExternalLink: boolean;
  cells: ExtensionMatrixCell[];
  cellsByInstance: Record<string, ExtensionMatrixCell>;
  enabledCount: number;
  availableCount: number;
  allEnabled: boolean;
  anyEnabled: boolean;
  bulkEnableTargets: string[];
  bulkDisableTargets: string[];
  entry: ExtensionMatrixEntry;
}

export interface ExtensionMatrixFilterOptions {
  query?: string;
  scopeFilter?: ExtensionScopeFilter;
  backendFilter?: "all" | ExtensionBackend | readonly ExtensionBackend[];
  remoteMasked?: boolean;
}

export interface InstanceEnvironmentGroup {
  key: string;
  isWsl: boolean;
  distro: string;
  items: ExtensionMatrixInstance[];
}

export function entryEnabledMap(item: Pick<ExtensionMatrixEntry, "enabled" | "instanceId"> | null | undefined): Readonly<Record<string, boolean>> {
  if (!item) return {};
  if (typeof item.enabled === "boolean") {
    return item.instanceId ? { [item.instanceId]: item.enabled } : {};
  }
  return item.enabled && typeof item.enabled === "object" ? item.enabled : {};
}

export function formatInstanceDisplayLabel(instance: Pick<ExtensionMatrixInstance, "id" | "name" | "label" | "distribution"> | null | undefined): string {
  if (!instance) return "";
  if (instance.label) return String(instance.label);
  return instance.distribution ? `${instance.name} · ${instance.distribution}` : String(instance.name || instance.id || "");
}
