// 跨实例统一扩展矩阵（MCP 与 Skills 共用）表头分组、URL 脱敏与行归并筛选。
// 基础类型、并发调度器与草稿校验拆分为独立子模块并在此统一重导出，保持单一导入入口。

import {
  type ExtensionKind,
  type ExtensionMatrixCell,
  type ExtensionMatrixEntry,
  type ExtensionMatrixFilterOptions,
  type ExtensionMatrixInstance,
  type ExtensionMatrixRow,
  type ExtensionScope,
  type InstanceEnvironmentGroup,
  MATRIX_ICON_ONLY_THRESHOLD,
  type McpInstanceDiff,
  type McpTransport,
  entryEnabledMap,
  formatInstanceDisplayLabel,
} from "./extensionTypes";

export * from "./extensionTypes";
export * from "./extensionMutationScheduler";
export * from "./extensionDraftValidation";

/* ---------- 1. 表头、环境分组与计数辅助 ---------- */

export function isIconOnlyMatrixHeader(instances: readonly ExtensionMatrixInstance[] = [], compact = false): boolean {
  return Boolean(compact) || instances.length >= MATRIX_ICON_ONLY_THRESHOLD;
}

export function isIconOnlyHeader(instances: readonly ExtensionMatrixInstance[] = [], options: { compact?: boolean } = {}): boolean {
  return isIconOnlyMatrixHeader(instances, Boolean(options.compact));
}

export function instanceColumnWidth(instance: Pick<ExtensionMatrixInstance, "name"> | null | undefined, iconOnly: boolean): number {
  if (iconOnly) return 58;
  const name = String(instance?.name || "");
  return name.length >= 9 ? 128 : 104;
}

// 用户要求修复 WSL 环境图标：未命中 Ubuntu/Debian 名称的自定义发行版统一使用清晰的 WSL 企鹅图标，不再回退为终端框。
export function distroKey(distribution = ""): "ubuntu" | "debian" | "wsl" {
  const lowered = String(distribution || "").toLowerCase();
  if (lowered.includes("ubuntu")) return "ubuntu";
  if (lowered.includes("debian")) return "debian";
  return "wsl";
}

export function distroIconName(distribution = ""): "ubuntu" | "debian" | "wsl" {
  return distroKey(distribution);
}

export const instanceDisplayLabel = formatInstanceDisplayLabel;

export function groupInstancesByEnv(instances: readonly ExtensionMatrixInstance[] = []): InstanceEnvironmentGroup[] {
  const groups: InstanceEnvironmentGroup[] = [];
  for (const inst of instances) {
    const isWsl = Boolean(inst.isWsl);
    const distro = String(inst.distribution || "");
    const key = isWsl ? `wsl:${distro || "WSL"}` : "local";
    const last = groups[groups.length - 1];
    if (last && last.key === key) {
      last.items.push(inst);
    } else {
      groups.push({ key, isWsl, distro, items: [inst] });
    }
  }
  return groups;
}

export const groupInstancesByEnvironment = groupInstancesByEnv;

export function enabledCountForItem(
  item: Pick<ExtensionMatrixEntry, "enabled" | "instanceId"> | null | undefined,
  instances: readonly ExtensionMatrixInstance[] = [],
): number {
  const map = entryEnabledMap(item);
  return instances.reduce((acc, inst) => acc + (inst.available && map[inst.id] ? 1 : 0), 0);
}

export function enabledCountForInstance(
  instance: Pick<ExtensionMatrixInstance, "id" | "available"> | null | undefined,
  items: readonly Pick<ExtensionMatrixEntry, "enabled" | "instanceId">[] = [],
): number {
  if (!instance?.available) return 0;
  return items.reduce((acc, item) => acc + (entryEnabledMap(item)[instance.id] ? 1 : 0), 0);
}

export function bulkToggleTargetInstances(
  item: Pick<ExtensionMatrixEntry, "enabled" | "instanceId"> | null | undefined,
  instances: readonly ExtensionMatrixInstance[] = [],
  enabled = true,
): ExtensionMatrixInstance[] {
  const targetState = Boolean(enabled);
  const map = entryEnabledMap(item);
  return instances.filter(inst => Boolean(inst.available) && Boolean(map[inst.id]) !== targetState);
}

/* ---------- 2. URL 脱敏与目标预览 ---------- */

export function maskUrlQuery(rawUrl = ""): string {
  const text = String(rawUrl || "").trim();
  if (!text) return "";
  try {
    const parsed = new URL(text);
    const hostPath = `${parsed.host}${parsed.pathname}`;
    if (!parsed.search) return hostPath;
    const keys = [...parsed.searchParams.keys()].map(k => `${k}=•••`).join("&");
    return keys ? `${hostPath}?${keys}` : hostPath;
  } catch {
    const stripped = text.replace(/^https?:\/\//i, "");
    const idx = stripped.indexOf("?");
    if (idx < 0) return stripped;
    const base = stripped.slice(0, idx);
    const keys = stripped
      .slice(idx + 1)
      .split("&")
      .map(part => part.split("=")[0]?.trim() ?? "")
      .filter(Boolean)
      .map(k => `${k}=•••`);
    return keys.length ? `${base}?${keys.join("&")}` : base;
  }
}

export function formatMcpTargetPreview(
  entry: Pick<ExtensionMatrixEntry, "transport" | "targetPreview" | "url" | "command" | "args"> | null | undefined,
  remoteMasked = false,
): string {
  // 远程访问严格脱敏：禁止暴露命令、URL 参数、环境变量或本机路径。
  if (remoteMasked || !entry) return "";
  if (typeof entry.targetPreview === "string" && entry.targetPreview.trim()) return entry.targetPreview.trim();
  if (entry.transport === "http" || entry.transport === "sse") {
    return maskUrlQuery(entry.url || "");
  }
  const args = Array.isArray(entry.args) ? entry.args.join(" ") : "";
  return [entry.command || "", args].filter(Boolean).join(" ").trim();
}

export const formatServerTargetPreview = formatMcpTargetPreview;

/* ---------- 3. 矩阵条目归并与多维过滤 ---------- */

interface MergedEntryRecord {
  id: string;
  name: string;
  kind: ExtensionKind;
  scope: ExtensionScope;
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
  description: string;
  path: string;
  fileCount: number;
  totalBytes: number;
  content: string;
  isExternalLink: boolean;
  enabled: Record<string, boolean>;
  sourceEntry: ExtensionMatrixEntry;
}

function mergeExtensionEntries(entries: readonly ExtensionMatrixEntry[]): MergedEntryRecord[] {
  const byId = new Map<string, MergedEntryRecord>();
  const ordered: MergedEntryRecord[] = [];
  for (const raw of entries) {
    const id = String(raw?.id || "").trim();
    if (!id) continue;
    const enabledPatch = entryEnabledMap(raw);
    const existing = byId.get(id);
    if (!existing) {
      const record: MergedEntryRecord = {
        id,
        name: String(raw.name || id).trim() || id,
        kind: raw.kind ?? (raw.transport ? "mcp" : "skill"),
        scope: raw.scope === "project" || raw.scope === "plugin" ? raw.scope : "user",
        transport: raw.transport,
        command: raw.command,
        args: raw.args,
        cwd: raw.cwd,
        env: raw.env ? { ...raw.env } : undefined,
        url: raw.url,
        headers: raw.headers ? { ...raw.headers } : undefined,
        driftedInstances: raw.driftedInstances ? [...raw.driftedInstances] : undefined,
        instanceDiffs: raw.instanceDiffs ? [...raw.instanceDiffs] : undefined,
        targetPreview: raw.targetPreview,
        description: String(raw.description || "").trim(),
        path: String(raw.path || "").trim(),
        fileCount: Number.isFinite(raw.fileCount) ? Math.max(1, Number(raw.fileCount)) : 1,
        totalBytes: Number.isFinite(raw.totalBytes) ? Math.max(0, Number(raw.totalBytes)) : 0,
        content: String(raw.content || ""),
        isExternalLink: Boolean(raw.isExternalLink),
        enabled: { ...enabledPatch },
        sourceEntry: raw,
      };
      byId.set(id, record);
      ordered.push(record);
      continue;
    }
    for (const [instId, active] of Object.entries(enabledPatch)) {
      existing.enabled[instId] = Boolean(existing.enabled[instId] || active);
    }
    if (existing.name === existing.id && raw.name && raw.name.trim()) existing.name = raw.name.trim();
    if (!existing.description && raw.description) existing.description = raw.description.trim();
    if (!existing.transport && raw.transport) existing.transport = raw.transport;
    if (!existing.command && raw.command) existing.command = raw.command;
    if (!existing.args?.length && raw.args?.length) existing.args = raw.args;
    if (!existing.cwd && raw.cwd) existing.cwd = raw.cwd;
    if (!existing.env && raw.env) existing.env = { ...raw.env };
    if (!existing.url && raw.url) existing.url = raw.url;
    if (!existing.headers && raw.headers) existing.headers = { ...raw.headers };
    if (raw.driftedInstances?.length) {
      existing.driftedInstances = [...new Set([...(existing.driftedInstances ?? []), ...raw.driftedInstances])];
    }
    if (!existing.instanceDiffs?.length && raw.instanceDiffs?.length) existing.instanceDiffs = [...raw.instanceDiffs];
    if (!existing.targetPreview && raw.targetPreview) existing.targetPreview = raw.targetPreview;
    if (!existing.path && raw.path) existing.path = raw.path.trim();
    if (existing.fileCount <= 1 && Number.isFinite(raw.fileCount) && Number(raw.fileCount) > 1) existing.fileCount = Number(raw.fileCount);
    if (existing.totalBytes === 0 && Number.isFinite(raw.totalBytes) && Number(raw.totalBytes) > 0) existing.totalBytes = Number(raw.totalBytes);
    if (!existing.content && raw.content) existing.content = raw.content;
    if (raw.isExternalLink) existing.isExternalLink = true;
  }
  return ordered;
}

function filterMatrixInstances(
  instances: readonly ExtensionMatrixInstance[],
  backendFilter: ExtensionMatrixFilterOptions["backendFilter"],
): ExtensionMatrixInstance[] {
  if (!backendFilter || backendFilter === "all") return [...instances];
  if (typeof backendFilter === "string") return instances.filter(inst => inst.backend === backendFilter);
  const allowed = new Set<string>(backendFilter);
  if (allowed.size === 0 || allowed.has("all")) return [...instances];
  return instances.filter(inst => allowed.has(inst.backend));
}

export function buildExtensionMatrixRows(
  instances: readonly ExtensionMatrixInstance[] = [],
  entries: readonly ExtensionMatrixEntry[] = [],
  options: ExtensionMatrixFilterOptions = {},
): ExtensionMatrixRow[] {
  const { query = "", scopeFilter = "all", backendFilter = "all", remoteMasked = false } = options;
  const visibleInstances = filterMatrixInstances(instances, backendFilter);
  const merged = mergeExtensionEntries(entries);
  const normalizedQuery = String(query || "")
    .trim()
    .toLowerCase();
  const rows: ExtensionMatrixRow[] = [];

  for (const item of merged) {
    const cells: ExtensionMatrixCell[] = [];
    const cellsByInstance: Record<string, ExtensionMatrixCell> = {};
    let enabledCount = 0;
    let availableCount = 0;
    const bulkEnableTargets: string[] = [];
    const bulkDisableTargets: string[] = [];

    for (const inst of visibleInstances) {
      const available = Boolean(inst.available);
      const enabled = available && Boolean(item.enabled[inst.id]);
      if (available) {
        availableCount += 1;
        if (enabled) {
          enabledCount += 1;
          bulkDisableTargets.push(inst.id);
        } else {
          bulkEnableTargets.push(inst.id);
        }
      }
      const cell: ExtensionMatrixCell = {
        entryId: item.id,
        instanceId: inst.id,
        backend: inst.backend,
        instanceLabel: formatInstanceDisplayLabel(inst),
        available,
        enabled,
        disabledReason: available ? undefined : inst.error || "实例不可用",
        readsAgentsSkills: Boolean(inst.readsAgentsSkills),
        isWsl: Boolean(inst.isWsl),
        distribution: String(inst.distribution || ""),
      };
      cells.push(cell);
      cellsByInstance[inst.id] = cell;
    }

    if (scopeFilter === "enabled" && enabledCount === 0) continue;
    if (scopeFilter === "disabled" && enabledCount > 0) continue;
    if ((scopeFilter === "user" || scopeFilter === "project" || scopeFilter === "plugin") && item.scope !== scopeFilter) continue;

    const targetPreview = item.kind === "mcp" ? formatMcpTargetPreview(item, remoteMasked) : "";
    const exposedPath = remoteMasked ? "" : item.path;
    if (normalizedQuery) {
      const haystack = [item.id, item.name, item.description, item.transport ?? "", item.scope, targetPreview, exposedPath].join(" ").toLowerCase();
      if (!haystack.includes(normalizedQuery)) continue;
    }

    rows.push({
      id: item.id,
      name: item.name,
      kind: item.kind,
      scope: item.scope,
      transport: item.transport,
      description: item.description,
      targetPreview,
      path: exposedPath,
      fileCount: item.fileCount,
      totalBytes: item.totalBytes,
      content: remoteMasked ? "" : item.content,
      isExternalLink: item.isExternalLink,
      cells,
      cellsByInstance,
      enabledCount,
      availableCount,
      allEnabled: availableCount > 0 && enabledCount === availableCount,
      anyEnabled: enabledCount > 0,
      bulkEnableTargets,
      bulkDisableTargets,
      entry: {
        ...item.sourceEntry,
        id: item.id,
        name: item.name,
        kind: item.kind,
        scope: item.scope,
        transport: item.transport,
        command: remoteMasked ? undefined : item.command,
        args: remoteMasked ? undefined : item.args,
        cwd: remoteMasked ? undefined : item.cwd,
        env: remoteMasked ? undefined : item.env,
        url: remoteMasked ? undefined : item.url,
        headers: remoteMasked ? undefined : item.headers,
        driftedInstances: item.driftedInstances,
        instanceDiffs: remoteMasked ? undefined : item.instanceDiffs,
        enabled: { ...item.enabled },
      },
    });
  }
  return rows;
}

export function filterMcpServers<T extends ExtensionMatrixEntry>(
  servers: readonly T[] = [],
  instances: readonly ExtensionMatrixInstance[] = [],
  options: { query?: string; filter?: "all" | "enabled" | "disabled"; remoteMasked?: boolean } = {},
): T[] {
  const q = String(options.query || "")
    .trim()
    .toLowerCase();
  const filter = options.filter ?? "all";
  return servers.filter(server => {
    const active = enabledCountForItem(server, instances) > 0;
    if (filter === "enabled" && !active) return false;
    if (filter === "disabled" && active) return false;
    if (!q) return true;
    const preview = options.remoteMasked ? "" : formatMcpTargetPreview(server, false);
    return `${server.id || ""} ${server.transport || ""} ${preview}`.toLowerCase().includes(q);
  });
}

export function filterSkills<T extends ExtensionMatrixEntry>(
  skills: readonly T[] = [],
  instances: readonly ExtensionMatrixInstance[] = [],
  options: { query?: string; filter?: "all" | "enabled" | "disabled" } = {},
): T[] {
  const q = String(options.query || "")
    .trim()
    .toLowerCase();
  const filter = options.filter ?? "all";
  return skills.filter(skill => {
    const active = enabledCountForItem(skill, instances) > 0;
    if (filter === "enabled" && !active) return false;
    if (filter === "disabled" && active) return false;
    if (!q) return true;
    return `${skill.name || ""} ${skill.id || ""} ${skill.description || ""}`.toLowerCase().includes(q);
  });
}
