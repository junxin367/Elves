// 跨实例统一扩展矩阵适配器（adapter/extensionAdapter.ts）：
// - 完整覆盖 /api/settings/mcp 全 8 actions（read / toggle / toggleBatch / upsert / delete / import / preview / sync）；
// - 完整覆盖 /api/settings/skills 全 7 actions（read / toggle / toggleBatch / upsert / delete / import / detail）；
// - 内建按授权 scope 隔离的 60s 内存热缓存（严禁写入 IDB/localStorage）与共享在途读取去重（preload 与 show 共享单次请求）。

import {
  type BatchToggleFailureItem,
  type ExtensionBackend,
  type ExtensionMatrixEntry,
  type ExtensionMatrixInstance,
  type McpDraftInput,
  type McpInstanceDiff,
  type McpTransport,
  type SkillDraftInput,
  parseArgsText,
} from "../model/extensionMatrixModel";
import type { SettingsHttpClient } from "./httpClient";

const HOT_CACHE_TTL_MS = 60_000;

export interface ExtensionMatrixInstanceWithRevision extends ExtensionMatrixInstance {
  revision: string;
  enabledCount?: number;
}

export interface ExtensionSyncReport {
  skippedOffline?: string[];
  failed?: Array<{ instanceId?: string; message?: string }>;
}

export interface ExtensionBatchReport {
  succeeded?: string[];
  failed?: BatchToggleFailureItem[];
}

export interface McpMatrixResponse {
  registryRevision: string;
  desktopManagement: boolean;
  remoteMasked: boolean;
  readOnly: boolean;
  instances: ExtensionMatrixInstanceWithRevision[];
  entries: ExtensionMatrixEntry[];
  discovered: unknown[];
  snapshotSeq?: number;
  batchReport?: ExtensionBatchReport;
  syncReport?: ExtensionSyncReport;
  importedCount?: number;
}

export interface SkillsMatrixResponse {
  registryRevision: string;
  canonicalDirPath?: string;
  desktopManagement: boolean;
  remoteMasked: boolean;
  readOnly: boolean;
  instances: ExtensionMatrixInstanceWithRevision[];
  entries: ExtensionMatrixEntry[];
  discovered: unknown[];
  snapshotSeq?: number;
  batchReport?: ExtensionBatchReport;
  syncReport?: ExtensionSyncReport;
  importedCount?: number;
}

export interface McpPreviewResponse {
  previews: {
    codexToml?: string;
    claudeJson?: string;
    antigravityJson?: string;
  } | null;
}

export interface SkillDetailResponse {
  id: string;
  name: string;
  description: string;
  body: string;
  skillMd: string;
  files: Array<{ path: string; bytes: number }>;
  fileCount: number;
  totalBytes: number;
  canonicalPath: string;
  isExternalLink: boolean;
  targetPaths: unknown[];
}

export interface ToggleMcpInput {
  id: string;
  instanceId: string;
  enabled: boolean;
  expectedRegistryRevision: string;
  expectedInstanceRevision: string;
}

export interface ToggleBatchTarget {
  instanceId: string;
  expectedInstanceRevision: string;
}

export interface ToggleExtensionBatchInput {
  id: string;
  enabled: boolean;
  targets: readonly ToggleBatchTarget[];
  expectedRegistryRevision: string;
}

export interface UpsertMcpInput {
  mode: "create" | "edit" | "update";
  draft: McpDraftInput;
  expectedRegistryRevision: string;
  expectedInstanceRevisions?: Record<string, string>;
}

export interface DeleteMcpInput {
  id: string;
  expectedRegistryRevision: string;
  expectedInstanceRevisions?: Record<string, string>;
}

export interface ImportExtensionItem {
  id: string;
  sourceInstanceId?: string;
}

export interface ImportMcpInput {
  items: readonly ImportExtensionItem[];
  expectedRegistryRevision: string;
  expectedInstanceRevisions?: Record<string, string>;
}

export interface SyncMcpInput {
  id: string;
  expectedRegistryRevision: string;
  expectedInstanceRevisions?: Record<string, string>;
}

export interface ToggleSkillInput {
  id: string;
  instanceId: string;
  enabled: boolean;
  expectedRegistryRevision: string;
  expectedInstanceRevision: string;
}

export interface UpsertSkillInput {
  mode: "create" | "edit" | "update";
  draft: SkillDraftInput;
  expectedRegistryRevision: string;
  expectedInstanceRevisions?: Record<string, string>;
}

export interface DeleteSkillInput {
  id: string;
  expectedRegistryRevision: string;
  expectedInstanceRevisions?: Record<string, string>;
}

export interface ImportSkillsInput {
  items: readonly ImportExtensionItem[];
  expectedRegistryRevision: string;
}

export interface ExtensionReadOptions {
  background?: boolean;
  useHotCache?: boolean;
}

export interface ExtensionAdapter {
  // MCP 全 8 actions
  readMcpMatrix: (force?: boolean, signal?: AbortSignal, options?: ExtensionReadOptions) => Promise<McpMatrixResponse>;
  preloadMcpMatrix: () => Promise<McpMatrixResponse | null>;
  peekMcpCache: () => { snapshot: McpMatrixResponse; fresh: boolean } | null;
  clearMcpCache: () => void;
  toggleMcp: (input: ToggleMcpInput, signal?: AbortSignal) => Promise<McpMatrixResponse>;
  toggleMcpBatch: (input: ToggleExtensionBatchInput, signal?: AbortSignal) => Promise<McpMatrixResponse>;
  upsertMcp: (input: UpsertMcpInput, signal?: AbortSignal) => Promise<McpMatrixResponse>;
  deleteMcp: (input: DeleteMcpInput, signal?: AbortSignal) => Promise<McpMatrixResponse>;
  importMcp: (input: ImportMcpInput, signal?: AbortSignal) => Promise<McpMatrixResponse>;
  previewMcp: (id: string, wsl?: boolean, signal?: AbortSignal) => Promise<McpPreviewResponse>;
  syncMcp: (input: SyncMcpInput, signal?: AbortSignal) => Promise<McpMatrixResponse>;

  // Skills 全 7 actions
  readSkillsMatrix: (force?: boolean, signal?: AbortSignal, options?: ExtensionReadOptions) => Promise<SkillsMatrixResponse>;
  preloadSkillsMatrix: () => Promise<SkillsMatrixResponse | null>;
  peekSkillsCache: () => { snapshot: SkillsMatrixResponse; fresh: boolean } | null;
  clearSkillsCache: () => void;
  toggleSkill: (input: ToggleSkillInput, signal?: AbortSignal) => Promise<SkillsMatrixResponse>;
  toggleSkillBatch: (input: ToggleExtensionBatchInput, signal?: AbortSignal) => Promise<SkillsMatrixResponse>;
  upsertSkill: (input: UpsertSkillInput, signal?: AbortSignal) => Promise<SkillsMatrixResponse>;
  deleteSkill: (input: DeleteSkillInput, signal?: AbortSignal) => Promise<SkillsMatrixResponse>;
  importSkills: (input: ImportSkillsInput, signal?: AbortSignal) => Promise<SkillsMatrixResponse>;
  readSkillDetail: (id: string, signal?: AbortSignal) => Promise<SkillDetailResponse>;
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

function normalizeBackend(value: unknown): ExtensionBackend {
  return value === "claude" || value === "antigravity" ? value : "codex";
}

function normalizeTransport(value: unknown): McpTransport | undefined {
  return value === "stdio" || value === "http" || value === "sse" ? value : undefined;
}

function normalizeEnabledRecord(raw: unknown): Record<string, boolean> {
  const obj = asRecord(raw);
  const result: Record<string, boolean> = {};
  for (const [k, v] of Object.entries(obj)) {
    if (k) result[k] = Boolean(v);
  }
  return result;
}

function normalizeStringMap(raw: unknown): Record<string, string> | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const result: Record<string, string> = {};
  for (const [rawKey, rawVal] of Object.entries(raw as Record<string, unknown>)) {
    const key = rawKey.trim();
    if (!key) continue;
    result[key] = rawVal === undefined || rawVal === null ? "" : String(rawVal);
  }
  return result;
}

function rowsToStringMap(rows: readonly { key: string; value: string }[] | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  for (const row of rows ?? []) {
    const k = String(row?.key || "").trim();
    if (!k) continue;
    out[k] = String(row?.value ?? "");
  }
  return out;
}

/** 构造对接 Rust `mcp/model.rs parse_server_input` 的完整 `server` 载荷，绝不丢弃 `env`、`cwd`、`headers`。 */
export function buildMcpServerPayload(draft: McpDraftInput): Record<string, unknown> {
  const id = draft.id.trim();
  if (draft.transport === "stdio") {
    const args = parseArgsText(draft.argsText ?? "");
    const env = Array.isArray(draft.envRows) ? rowsToStringMap(draft.envRows) : (normalizeStringMap(draft.env) ?? {});
    const cwd = typeof draft.cwd === "string" ? draft.cwd.trim() : "";
    return {
      id,
      transport: "stdio",
      command: (draft.command ?? "").trim(),
      args,
      env,
      ...(cwd ? { cwd } : {}),
    };
  }
  const headers = Array.isArray(draft.headerRows) ? rowsToStringMap(draft.headerRows) : (normalizeStringMap(draft.headers) ?? {});
  return {
    id,
    transport: draft.transport,
    url: (draft.url ?? "").trim(),
    headers,
  };
}

function normalizeMatrixInstances(rawList: unknown): ExtensionMatrixInstanceWithRevision[] {
  if (!Array.isArray(rawList)) return [];
  return rawList
    .map(raw => {
      const obj = asRecord(raw);
      const id = typeof obj.id === "string" ? obj.id.trim() : "";
      if (!id) return null;
      const backend = normalizeBackend(obj.backend);
      const name = (typeof obj.name === "string" && obj.name.trim()) || (typeof obj.label === "string" && obj.label.trim()) || id;
      const item: ExtensionMatrixInstanceWithRevision = {
        id,
        name,
        label: typeof obj.label === "string" && obj.label.trim() ? obj.label.trim() : undefined,
        backend,
        available: Boolean(obj.available),
        isWsl: Boolean(obj.isWsl),
        distribution: typeof obj.distribution === "string" ? obj.distribution : "",
        error: typeof obj.error === "string" ? obj.error : undefined,
        configPath: typeof obj.configPath === "string" ? obj.configPath : undefined,
        skillsDirPath: typeof obj.skillsDirPath === "string" ? obj.skillsDirPath : undefined,
        readsAgentsSkills: Boolean(obj.readsAgentsSkills),
        hiddenInSidebar: Boolean(obj.hiddenInSidebar),
        revision: typeof obj.revision === "string" ? obj.revision : "",
        enabledCount: typeof obj.enabledCount === "number" ? obj.enabledCount : undefined,
      };
      return item;
    })
    .filter((item): item is ExtensionMatrixInstanceWithRevision => item !== null);
}

function normalizeInstanceDiffs(raw: unknown): McpInstanceDiff[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const diffs: McpInstanceDiff[] = [];
  for (const item of raw) {
    const rec = asRecord(item);
    const instanceId = typeof rec.instanceId === "string" ? rec.instanceId.trim() : "";
    if (!instanceId) continue;
    diffs.push({
      instanceId,
      summary: Array.isArray(rec.summary) ? rec.summary.filter((s): s is string => typeof s === "string") : undefined,
      targetPreview: typeof rec.targetPreview === "string" ? rec.targetPreview : undefined,
    });
  }
  return diffs.length > 0 ? diffs : undefined;
}

function buildExtensionMatrixBaseResponse(
  root: Record<string, unknown>,
  instances: McpMatrixResponse["instances"],
  entries: ExtensionMatrixEntry[],
): McpMatrixResponse {
  return {
    registryRevision: typeof root.registryRevision === "string" ? root.registryRevision : "",
    desktopManagement: Boolean(root.desktopManagement),
    remoteMasked: Boolean(root.remoteMasked),
    readOnly: Boolean(root.readOnly),
    instances,
    entries,
    discovered: Array.isArray(root.discovered) ? root.discovered : [],
    snapshotSeq: typeof root.snapshotSeq === "number" ? root.snapshotSeq : undefined,
    batchReport: root.batchReport && typeof root.batchReport === "object" ? (root.batchReport as ExtensionBatchReport) : undefined,
    syncReport: root.syncReport && typeof root.syncReport === "object" ? (root.syncReport as ExtensionSyncReport) : undefined,
    importedCount: typeof root.importedCount === "number" ? root.importedCount : undefined,
  };
}

export function normalizeMcpMatrixResponse(response: unknown): McpMatrixResponse {
  const root = asRecord(response);
  // 按 6072e9be6 恢复（LP-0725）：HTTP 200 返回 { ok: false } 时必须抛错进入错误态，不得吞错渲染空实例态。
  if (root.ok === false) {
    const rawMsg = typeof root.error === "string" && root.error.trim() ? root.error.trim() : typeof root.message === "string" ? root.message.trim() : "";
    throw new Error(rawMsg ? `读取统一 MCP 配置失败：${rawMsg}` : "读取统一 MCP 配置失败");
  }
  const instances = normalizeMatrixInstances(root.instances);
  const rawServers = Array.isArray(root.servers) ? root.servers : [];
  const entries: ExtensionMatrixEntry[] = rawServers
    .map(raw => {
      const obj = asRecord(raw);
      const id = typeof obj.id === "string" ? obj.id.trim() : "";
      if (!id) return null;
      const args = Array.isArray(obj.args) ? obj.args.filter((a): a is string => typeof a === "string") : undefined;
      const cwd = typeof obj.cwd === "string" && obj.cwd.trim() ? obj.cwd : undefined;
      const env = normalizeStringMap(obj.env);
      const headers = normalizeStringMap(obj.headers);
      const driftedInstances = Array.isArray(obj.driftedInstances)
        ? obj.driftedInstances.filter((item): item is string => typeof item === "string" && item.trim().length > 0)
        : undefined;
      const entry: ExtensionMatrixEntry = {
        id,
        name: id,
        kind: "mcp",
        scope: "user",
        transport: normalizeTransport(obj.transport),
        command: typeof obj.command === "string" ? obj.command : undefined,
        args,
        cwd,
        env,
        url: typeof obj.url === "string" ? obj.url : undefined,
        headers,
        driftedInstances,
        instanceDiffs: normalizeInstanceDiffs(obj.instanceDiffs),
        targetPreview: typeof obj.targetPreview === "string" ? obj.targetPreview : undefined,
        enabled: normalizeEnabledRecord(obj.enabled),
      };
      return entry;
    })
    .filter((entry): entry is ExtensionMatrixEntry => entry !== null);

  return buildExtensionMatrixBaseResponse(root, instances, entries);
}

export function normalizeSkillsMatrixResponse(response: unknown): SkillsMatrixResponse {
  const root = asRecord(response);
  // 按 6072e9be6 恢复（LP-0725）：HTTP 200 返回 { ok: false } 时必须抛错进入错误态，展示「读取统一 Skills 配置失败」与计数「读取失败」，不得误显空实例态。
  if (root.ok === false) {
    const rawMsg = typeof root.error === "string" && root.error.trim() ? root.error.trim() : typeof root.message === "string" ? root.message.trim() : "";
    throw new Error(rawMsg ? `读取统一 Skills 配置失败：${rawMsg}` : "读取统一 Skills 配置失败");
  }
  const instances = normalizeMatrixInstances(root.instances);
  const canonicalDirPath = typeof root.canonicalDirPath === "string" ? root.canonicalDirPath : undefined;
  const rawSkills = Array.isArray(root.skills) ? root.skills : [];
  const entries: ExtensionMatrixEntry[] = rawSkills
    .map(raw => {
      const obj = asRecord(raw);
      const id = typeof obj.id === "string" ? obj.id.trim() : "";
      if (!id) return null;
      const entry: ExtensionMatrixEntry = {
        id,
        name: (typeof obj.name === "string" && obj.name.trim()) || id,
        kind: "skill",
        scope: "user",
        description: typeof obj.description === "string" ? obj.description : "",
        path: canonicalDirPath ? `${canonicalDirPath.replace(/\/+$/, "")}/${id}` : undefined,
        fileCount: typeof obj.fileCount === "number" ? obj.fileCount : 1,
        totalBytes: typeof obj.totalBytes === "number" ? obj.totalBytes : 0,
        isExternalLink: Boolean(obj.isExternalLink),
        enabled: normalizeEnabledRecord(obj.enabled),
      };
      return entry;
    })
    .filter((entry): entry is ExtensionMatrixEntry => entry !== null);

  return {
    ...buildExtensionMatrixBaseResponse(root, instances, entries),
    canonicalDirPath,
  };
}

/* ---------- 60s 内存热缓存与共享在途读取去重（禁用 IDB / localStorage） ---------- */

function awaitWithSignal<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) return Promise.reject(new DOMException("请求已中止", "AbortError"));
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(new DOMException("请求已中止", "AbortError"));
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      val => {
        signal.removeEventListener("abort", onAbort);
        resolve(val);
      },
      err => {
        signal.removeEventListener("abort", onAbort);
        reject(err);
      },
    );
  });
}

interface HotCacheBucket<T> {
  scopeKey: string;
  loadedAt: number;
  epoch: number;
  snapshot: T | null;
  inflight: { scopeKey: string; epoch: number; promise: Promise<T> } | null;
}

interface MatrixHotCache<T> {
  readonly read: (force?: boolean, signal?: AbortSignal, readOpts?: ExtensionReadOptions) => Promise<T>;
  readonly preload: () => Promise<T | null>;
  readonly peek: () => { snapshot: T; fresh: boolean } | null;
  readonly clear: () => void;
  readonly mutate: (payload: Record<string, unknown>, signal?: AbortSignal) => Promise<T>;
}

function createMatrixHotCache<T>(client: SettingsHttpClient, endpoint: string, normalize: (raw: unknown) => T, getScopeKey: () => string): MatrixHotCache<T> {
  const bucket: HotCacheBucket<T> = { scopeKey: "", loadedAt: 0, epoch: 0, snapshot: null, inflight: null };

  const clear = () => {
    bucket.epoch += 1;
    bucket.inflight = null;
    bucket.scopeKey = "";
    bucket.loadedAt = 0;
    bucket.snapshot = null;
  };

  const peek = (): { snapshot: T; fresh: boolean } | null => {
    const key = getScopeKey();
    if (!key || bucket.scopeKey !== key || !bucket.snapshot) return null;
    return { snapshot: bucket.snapshot, fresh: Date.now() - bucket.loadedAt < HOT_CACHE_TTL_MS };
  };

  const write = (snapshot: T, expectedScope: string) => {
    if (!expectedScope || getScopeKey() !== expectedScope) return;
    bucket.scopeKey = expectedScope;
    bucket.loadedAt = Date.now();
    bucket.snapshot = snapshot;
  };

  const read = async (force = false, signal?: AbortSignal, readOpts: ExtensionReadOptions = {}): Promise<T> => {
    const scopeKey = getScopeKey();
    const useCache = readOpts.useHotCache === true;
    if (!force && useCache) {
      const cached = peek();
      if (cached?.fresh) return cached.snapshot;
    }
    const resourcePriority = readOpts.background ? "background" : "foreground";
    if (!force && scopeKey) {
      const startEpoch = bucket.epoch;
      if (bucket.inflight && bucket.inflight.scopeKey === scopeKey && bucket.inflight.epoch === startEpoch) {
        return awaitWithSignal(bucket.inflight.promise, signal);
      }
      const entry = { scopeKey, epoch: startEpoch, promise: null as unknown as Promise<T> };
      entry.promise = client
        .post(endpoint, { action: "read", force: false }, { resourcePriority })
        .then(raw => {
          const parsed = normalize(raw);
          if (bucket.epoch === startEpoch) {
            write(parsed, scopeKey);
          }
          return parsed;
        })
        .finally(() => {
          if (bucket.inflight === entry) bucket.inflight = null;
        });
      bucket.inflight = entry;
      return awaitWithSignal(entry.promise, signal);
    }

    const startEpoch = bucket.epoch;
    const raw = await client.post(endpoint, { action: "read", force: Boolean(force) }, { signal, resourcePriority });
    const parsed = normalize(raw);
    if (bucket.epoch === startEpoch && scopeKey) {
      write(parsed, scopeKey);
    }
    return parsed;
  };

  const preload = async (): Promise<T | null> => {
    const cached = peek();
    if (cached?.fresh) return cached.snapshot;
    try {
      return await read(false, undefined, { background: true, useHotCache: true });
    } catch {
      return null;
    }
  };

  const mutate = async (payload: Record<string, unknown>, signal?: AbortSignal): Promise<T> => {
    const scope = getScopeKey();
    const raw = await client.post(endpoint, payload, { signal });
    const snapshot = normalize(raw);
    bucket.epoch += 1;
    bucket.inflight = null;
    write(snapshot, scope);
    return snapshot;
  };

  return { read, preload, peek, clear, mutate };
}

function createMcpExtensionMethods(client: SettingsHttpClient, mcpCache: MatrixHotCache<McpMatrixResponse>) {
  return {
    readMcpMatrix: (force = false, signal?: AbortSignal, readOpts?: ExtensionReadOptions) => mcpCache.read(force, signal, readOpts),
    preloadMcpMatrix: () => mcpCache.preload(),
    peekMcpCache: () => mcpCache.peek(),
    clearMcpCache: () => mcpCache.clear(),
    toggleMcp: (input: Parameters<ExtensionAdapter["toggleMcp"]>[0], signal?: AbortSignal) =>
      mcpCache.mutate(
        {
          action: "toggle",
          id: input.id,
          instanceId: input.instanceId,
          enabled: input.enabled,
          expectedRegistryRevision: input.expectedRegistryRevision,
          expectedInstanceRevision: input.expectedInstanceRevision,
        },
        signal,
      ),
    toggleMcpBatch: (input: Parameters<ExtensionAdapter["toggleMcpBatch"]>[0], signal?: AbortSignal) =>
      mcpCache.mutate(
        {
          action: "toggleBatch",
          id: input.id,
          enabled: input.enabled,
          targets: input.targets.map(t => ({ instanceId: t.instanceId, expectedInstanceRevision: t.expectedInstanceRevision })),
          expectedRegistryRevision: input.expectedRegistryRevision,
        },
        signal,
      ),
    upsertMcp: (input: Parameters<ExtensionAdapter["upsertMcp"]>[0], signal?: AbortSignal) => {
      const mode = input.mode === "edit" ? "update" : input.mode;
      return mcpCache.mutate(
        {
          action: "upsert",
          mode,
          server: buildMcpServerPayload(input.draft),
          ...(mode === "create" ? { enabledInstances: [...(input.draft.enabledInstances ?? [])] } : {}),
          expectedRegistryRevision: input.expectedRegistryRevision,
          expectedInstanceRevisions: input.expectedInstanceRevisions ?? {},
        },
        signal,
      );
    },
    deleteMcp: (input: Parameters<ExtensionAdapter["deleteMcp"]>[0], signal?: AbortSignal) =>
      mcpCache.mutate(
        {
          action: "delete",
          id: input.id,
          expectedRegistryRevision: input.expectedRegistryRevision,
          expectedInstanceRevisions: input.expectedInstanceRevisions ?? {},
        },
        signal,
      ),
    importMcp: (input: Parameters<ExtensionAdapter["importMcp"]>[0], signal?: AbortSignal) =>
      mcpCache.mutate(
        {
          action: "import",
          items: input.items.map(item => ({ id: item.id, sourceInstanceId: item.sourceInstanceId })),
          expectedRegistryRevision: input.expectedRegistryRevision,
          expectedInstanceRevisions: input.expectedInstanceRevisions ?? {},
        },
        signal,
      ),
    previewMcp: async (id: string, wsl = false, signal?: AbortSignal) => {
      const raw = await client.post("/api/settings/mcp", { action: "preview", id, wsl: Boolean(wsl) }, { signal });
      const root = asRecord(raw);
      const previews = root.previews && typeof root.previews === "object" ? (root.previews as McpPreviewResponse["previews"]) : null;
      return { previews };
    },
    syncMcp: (input: Parameters<ExtensionAdapter["syncMcp"]>[0], signal?: AbortSignal) =>
      mcpCache.mutate(
        {
          action: "sync",
          id: input.id,
          expectedRegistryRevision: input.expectedRegistryRevision,
          expectedInstanceRevisions: input.expectedInstanceRevisions ?? {},
        },
        signal,
      ),
  };
}

function createSkillExtensionMethods(client: SettingsHttpClient, skillsCache: MatrixHotCache<SkillsMatrixResponse>) {
  return {
    readSkillsMatrix: (force = false, signal?: AbortSignal, readOpts?: ExtensionReadOptions) => skillsCache.read(force, signal, readOpts),
    preloadSkillsMatrix: () => skillsCache.preload(),
    peekSkillsCache: () => skillsCache.peek(),
    clearSkillsCache: () => skillsCache.clear(),
    toggleSkill: (input: Parameters<ExtensionAdapter["toggleSkill"]>[0], signal?: AbortSignal) =>
      skillsCache.mutate(
        {
          action: "toggle",
          id: input.id,
          instanceId: input.instanceId,
          enabled: input.enabled,
          expectedRegistryRevision: input.expectedRegistryRevision,
          expectedInstanceRevision: input.expectedInstanceRevision,
        },
        signal,
      ),
    toggleSkillBatch: (input: Parameters<ExtensionAdapter["toggleSkillBatch"]>[0], signal?: AbortSignal) =>
      skillsCache.mutate(
        {
          action: "toggleBatch",
          id: input.id,
          enabled: input.enabled,
          targets: input.targets.map(t => ({ instanceId: t.instanceId, expectedInstanceRevision: t.expectedInstanceRevision })),
          expectedRegistryRevision: input.expectedRegistryRevision,
        },
        signal,
      ),
    upsertSkill: (input: Parameters<ExtensionAdapter["upsertSkill"]>[0], signal?: AbortSignal) => {
      const mode = input.mode === "edit" ? "update" : input.mode;
      const trimmedId = input.draft.id.trim();
      return skillsCache.mutate(
        {
          action: "upsert",
          mode,
          skill: {
            id: trimmedId,
            name: (input.draft.name ?? "").trim() || trimmedId,
            description: (input.draft.description ?? "").trim(),
            body: input.draft.body,
          },
          ...(mode === "create" ? { enabledInstances: [...(input.draft.enabledInstances ?? [])] } : {}),
          expectedRegistryRevision: input.expectedRegistryRevision,
          expectedInstanceRevisions: input.expectedInstanceRevisions ?? {},
        },
        signal,
      );
    },
    deleteSkill: (input: Parameters<ExtensionAdapter["deleteSkill"]>[0], signal?: AbortSignal) =>
      skillsCache.mutate(
        {
          action: "delete",
          id: input.id,
          expectedRegistryRevision: input.expectedRegistryRevision,
          expectedInstanceRevisions: input.expectedInstanceRevisions ?? {},
        },
        signal,
      ),
    importSkills: (input: Parameters<ExtensionAdapter["importSkills"]>[0], signal?: AbortSignal) =>
      skillsCache.mutate(
        {
          action: "import",
          items: input.items.map(item => ({ id: item.id, sourceInstanceId: item.sourceInstanceId })),
          expectedRegistryRevision: input.expectedRegistryRevision,
        },
        signal,
      ),
    readSkillDetail: async (id: string, signal?: AbortSignal) => {
      const raw = await client.post("/api/settings/skills", { action: "detail", id }, { signal });
      const root = asRecord(raw);
      const files = Array.isArray(root.files)
        ? root.files
            .map(item => {
              const rec = asRecord(item);
              return typeof rec.path === "string" ? { path: rec.path, bytes: typeof rec.bytes === "number" ? rec.bytes : 0 } : null;
            })
            .filter((item): item is { path: string; bytes: number } => item !== null)
        : [];
      return {
        id: typeof root.id === "string" ? root.id : id,
        name: typeof root.name === "string" ? root.name : id,
        description: typeof root.description === "string" ? root.description : "",
        body: typeof root.body === "string" ? root.body : "",
        skillMd: typeof root.skillMd === "string" ? root.skillMd : "",
        files,
        fileCount: typeof root.fileCount === "number" ? root.fileCount : files.length,
        totalBytes: typeof root.totalBytes === "number" ? root.totalBytes : 0,
        canonicalPath: typeof root.canonicalPath === "string" ? root.canonicalPath : "",
        isExternalLink: Boolean(root.isExternalLink),
        targetPaths: Array.isArray(root.targetPaths) ? root.targetPaths : [],
      };
    },
  };
}

export function createExtensionAdapter(client: SettingsHttpClient, options: { getScopeKey?: () => string } = {}): ExtensionAdapter {
  const getScopeKey = options.getScopeKey ?? (() => "default");
  const mcpCache = createMatrixHotCache(client, "/api/settings/mcp", normalizeMcpMatrixResponse, getScopeKey);
  const skillsCache = createMatrixHotCache(client, "/api/settings/skills", normalizeSkillsMatrixResponse, getScopeKey);

  return {
    ...createMcpExtensionMethods(client, mcpCache),
    ...createSkillExtensionMethods(client, skillsCache),
  };
}
