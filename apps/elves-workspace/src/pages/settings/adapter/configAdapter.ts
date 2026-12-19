// 实例权限与自定义指令适配器（adapter/configAdapter.ts）：
// - 对接 POST /api/settings/permissions 与 POST /api/settings/instructions；
// - 提供 CRLF / LF 行尾检测与无损还原函数；
// - 内建按 scope + instanceId 隔离的跨切页内存指令草稿 Map（严禁落盘）与 60s 内存只读热缓存。

import type { ExtensionBackend } from "../model/extensionMatrixModel";
import type { SettingsHttpClient } from "./httpClient";

const CACHE_TTL_MS = 60_000;

export type InstructionLineEnding = "\r\n" | "\n";

/** 识别文件原始内容行尾风格（包含 CRLF 即判定为 "\r\n"，其余为 "\n"）。 */
export function detectInstructionLineEnding(raw: string): InstructionLineEnding {
  return String(raw || "").includes("\r\n") ? "\r\n" : "\n";
}

/** 将编辑器/文件文本规范为 LF 以便跨平台比较草稿脏状态。 */
export function normalizeInstructionText(value: string): string {
  return String(value ?? "").replace(/\r\n?/g, "\n");
}

/** 按读取时识别的原文件行尾格式还原待保存文本。 */
export function restoreInstructionLineEnding(value: string, lineEnding: InstructionLineEnding): string {
  const normalized = normalizeInstructionText(value);
  return lineEnding === "\r\n" ? normalized.replace(/\n/g, "\r\n") : normalized;
}

/* ---------- 跨切页内存指令草稿存储（按 scope + instanceId 隔离） ---------- */

export interface InstructionDraftRecord {
  readonly content: string;
  readonly revision: string;
  readonly updatedAt: number;
}

const instructionDraftStore = new Map<string, InstructionDraftRecord>();

export function buildInstructionDraftKey(scope: string, instanceId: string, instanceFingerprint = ""): string {
  return JSON.stringify([String(scope || ""), String(instanceId || ""), String(instanceFingerprint || "")]);
}

export function getInstructionDraft(scope: string, instanceId: string, instanceFingerprint = ""): InstructionDraftRecord | null {
  return instructionDraftStore.get(buildInstructionDraftKey(scope, instanceId, instanceFingerprint)) ?? null;
}

export function hasInstructionDraft(scope: string, instanceId: string, instanceFingerprint = ""): boolean {
  return instructionDraftStore.has(buildInstructionDraftKey(scope, instanceId, instanceFingerprint));
}

export function setInstructionDraft(scope: string, instanceId: string, content: string, revision: string, instanceFingerprint = ""): void {
  const key = buildInstructionDraftKey(scope, instanceId, instanceFingerprint);
  instructionDraftStore.set(key, {
    content: normalizeInstructionText(content),
    revision: String(revision || ""),
    updatedAt: Date.now(),
  });
}

export function deleteInstructionDraft(scope: string, instanceId: string, instanceFingerprint = ""): void {
  instructionDraftStore.delete(buildInstructionDraftKey(scope, instanceId, instanceFingerprint));
}

export function clearInstructionDraftsForScope(scope: string): void {
  const prefix = JSON.stringify([String(scope || ""), ""]).slice(0, -3);
  for (const key of [...instructionDraftStore.keys()]) {
    if (key.startsWith(prefix)) {
      instructionDraftStore.delete(key);
    }
  }
}

export function clearAllInstructionDrafts(): void {
  instructionDraftStore.clear();
}

/* ---------- 权限与自定义指令 HTTP 载荷类型 ---------- */

export interface InstancePermissionsSettingsValues {
  approvalPolicy?: string;
  sandboxMode?: string;
  customApproval?: boolean;
  permissionMode?: string;
  permissionProfile?: boolean;
  [key: string]: unknown;
}

export interface InstancePermissionsResult {
  instanceId: string;
  backend: ExtensionBackend;
  path: string;
  revision: string;
  readOnly: boolean;
  supportedModes?: string[];
  permissionProfile?: boolean;
  settings: InstancePermissionsSettingsValues;
  raw: Record<string, unknown>;
}

export interface SavePermissionsInput {
  instanceId: string;
  expectedRevision: string;
  expectedBackend?: ExtensionBackend;
  settings: Record<string, string>;
}

export interface InstanceInstructionsResult {
  instanceId: string;
  path: string;
  revision: string;
  exists: boolean;
  rawContent: string;
  content: string;
  lineEnding: InstructionLineEnding;
  raw: Record<string, unknown>;
}

export interface SaveInstructionsInput {
  instanceId: string;
  content: string;
  lineEnding: InstructionLineEnding;
  expectedRevision: string;
}

export interface ConfigReadOptions {
  force?: boolean;
  background?: boolean;
  signal?: AbortSignal;
}

export type SettingsCacheCategory = "permissions" | "instructions" | "naming-models" | "naming-info" | "prompt-opt-info";

const VALID_SETTINGS_CACHE_CATEGORIES = new Set<string>(["permissions", "instructions", "naming-models", "naming-info", "prompt-opt-info"]);

// 按 6072e9be6 恢复（LP-0700）：旧位置 features/settings/instance-settings-cache.js:297-299
export function assertValidSettingsCacheCategory(name: string): SettingsCacheCategory {
  if (!VALID_SETTINGS_CACHE_CATEGORIES.has(name)) {
    throw new Error("设置缓存分类无效");
  }
  return name as SettingsCacheCategory;
}

export interface SharedSettingsCacheChangeEvent {
  instance?: boolean;
  instanceId?: string;
  instructionsChanged?: boolean;
  epoch?: string;
  instanceRevision?: number;
}

export interface SettingsConfigAdapter {
  readPermissions: (instanceId: string, options?: ConfigReadOptions) => Promise<InstancePermissionsResult>;
  savePermissions: (input: SavePermissionsInput, signal?: AbortSignal) => Promise<InstancePermissionsResult>;
  readInstructions: (instanceId: string, options?: ConfigReadOptions) => Promise<InstanceInstructionsResult>;
  saveInstructions: (input: SaveInstructionsInput, signal?: AbortSignal) => Promise<InstanceInstructionsResult>;
  peekPermissions: (instanceId: string) => { value: InstancePermissionsResult; fresh: boolean; blocked: boolean } | null;
  peekInstructions: (instanceId: string) => { value: InstanceInstructionsResult; fresh: boolean; blocked: boolean } | null;
  invalidateInstance: (instanceId?: string) => void;
  handleSharedSettingsChange: (change: SharedSettingsCacheChangeEvent) => void;
  clearCache: () => void;
  dispose?: () => void;
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

// 按 6072e9be6 恢复（LP-0756）：旧位置 assets/harness/permissions.js:290-297,402-403；严格校验 backend，禁止静默兜底掩盖错配。
function parseStrictBackend(value: unknown): ExtensionBackend | null {
  return value === "codex" || value === "claude" || value === "antigravity" ? value : null;
}

function parsePermissionsResponse(
  raw: unknown,
  instanceId: string,
  options: { mode?: "read" | "save"; expectedBackend?: ExtensionBackend } = {},
): InstancePermissionsResult {
  const mode = options.mode ?? "read";
  const root = asRecord(raw);
  const settings = asRecord(root.settings);
  const backend = parseStrictBackend(root.backend);
  const hasValidSettings = Boolean(root.settings && typeof root.settings === "object" && !Array.isArray(root.settings));
  const invalidBackend = backend === null || (options.expectedBackend !== undefined && backend !== options.expectedBackend);

  if (mode === "save") {
    if (root.instanceId !== instanceId || typeof root.revision !== "string" || !hasValidSettings || invalidBackend) {
      throw new Error("保存结果尚未确认，请重新读取实例权限。");
    }
  } else if (root.instanceId !== instanceId || typeof root.revision !== "string" || typeof root.path !== "string" || !hasValidSettings || invalidBackend) {
    throw new Error("实例权限读取结果不匹配，请重新读取。");
  }
  if (backend === null) {
    throw new Error(mode === "save" ? "保存结果尚未确认，请重新读取实例权限。" : "实例权限读取结果不匹配，请重新读取。");
  }

  return {
    instanceId,
    backend,
    path: typeof root.path === "string" ? root.path : "",
    revision: root.revision,
    readOnly: Boolean(root.readOnly),
    supportedModes: Array.isArray(root.supportedModes) ? root.supportedModes.filter((m): m is string => typeof m === "string") : undefined,
    permissionProfile: Boolean(root.permissionProfile || settings.permissionProfile),
    settings: settings as InstancePermissionsSettingsValues,
    raw: root,
  };
}

function parseInstructionsResponse(raw: unknown, instanceId: string): InstanceInstructionsResult {
  const root = asRecord(raw);
  if (typeof root.content !== "string" || typeof root.revision !== "string" || typeof root.path !== "string") {
    throw new Error("指令文件返回格式无效。");
  }
  if (root.instanceId != null && root.instanceId !== instanceId) {
    throw new Error("指令文件归属实例不匹配，请重新读取。");
  }
  const lineEnding = detectInstructionLineEnding(root.content);
  return {
    instanceId,
    path: root.path,
    revision: root.revision,
    exists: Boolean(root.exists),
    rawContent: root.content,
    content: normalizeInstructionText(root.content),
    lineEnding,
    raw: root,
  };
}

interface ConfigCacheEntry<T> {
  value: T;
  loadedAt: number;
  blocked: boolean;
}

interface ConfigInflightEntry<T> {
  force: boolean;
  controller: AbortController;
  promise: Promise<T>;
}

function abortInflightMap<T>(map: Map<string, ConfigInflightEntry<T>>, instanceId?: string): void {
  if (!instanceId) {
    for (const req of map.values()) req.controller.abort();
    map.clear();
    return;
  }
  const req = map.get(instanceId);
  if (req) {
    req.controller.abort();
    map.delete(instanceId);
  }
}

export interface CreateSettingsConfigAdapterOptions {
  getScopeKey?: () => string;
  subscribeSharedSettings?: (listener: (change: SharedSettingsCacheChangeEvent) => void) => () => void;
}

export function createSettingsConfigAdapter(client: SettingsHttpClient, options: CreateSettingsConfigAdapterOptions = {}): SettingsConfigAdapter {
  const getScopeKey = options.getScopeKey ?? (() => "default");
  let activeScope = "";
  const permCache = new Map<string, ConfigCacheEntry<InstancePermissionsResult>>();
  const permInflight = new Map<string, ConfigInflightEntry<InstancePermissionsResult>>();
  const instCache = new Map<string, ConfigCacheEntry<InstanceInstructionsResult>>();
  const instInflight = new Map<string, ConfigInflightEntry<InstanceInstructionsResult>>();

  // 按 6072e9be6 恢复（LP-0700）：旧位置 features/settings/instance-settings-cache.js:103-109,242-276,394-416
  const ensureScope = () => {
    const scope = getScopeKey();
    if (scope !== activeScope) {
      activeScope = scope;
      abortInflightMap(permInflight);
      abortInflightMap(instInflight);
      permCache.clear();
      instCache.clear();
    }
    return scope;
  };

  const readCachedEntry = <T>(
    cacheMap: Map<string, ConfigCacheEntry<T>>,
    inflightMap: Map<string, ConfigInflightEntry<T>>,
    endpoint: string,
    instanceId: string,
    reqOpts: ConfigReadOptions,
    parse: (raw: unknown, id: string) => T,
  ): Promise<T> => {
    const scope = ensureScope();
    const force = Boolean(reqOpts.force);
    const existingInflight = inflightMap.get(instanceId);
    if (existingInflight && !existingInflight.controller.signal.aborted && (!force || existingInflight.force)) {
      return existingInflight.promise;
    }
    if (!force) {
      const cached = cacheMap.get(instanceId);
      if (cached && !cached.blocked && Date.now() - cached.loadedAt < CACHE_TTL_MS) {
        return Promise.resolve(cached.value);
      }
    }
    existingInflight?.controller.abort();
    const controller = new AbortController();
    const onCallerAbort = () => controller.abort();
    if (reqOpts.signal) {
      if (reqOpts.signal.aborted) controller.abort();
      else reqOpts.signal.addEventListener("abort", onCallerAbort, { once: true });
    }
    const req: ConfigInflightEntry<T> = { force, controller, promise: null as unknown as Promise<T> };
    inflightMap.set(instanceId, req);
    req.promise = client
      .post(endpoint, { instanceId }, { signal: controller.signal, resourcePriority: reqOpts.background ? "background" : "foreground" })
      .then(raw => {
        if (controller.signal.aborted || getScopeKey() !== scope || inflightMap.get(instanceId) !== req) {
          throw new DOMException("实例设置读取已失效", "AbortError");
        }
        const parsed = parse(raw, instanceId);
        cacheMap.set(instanceId, { value: parsed, loadedAt: Date.now(), blocked: false });
        return parsed;
      })
      .catch(error => {
        if (inflightMap.get(instanceId) === req && !controller.signal.aborted) {
          const existing = cacheMap.get(instanceId);
          if (existing) existing.blocked = true;
        }
        throw error;
      })
      .finally(() => {
        if (reqOpts.signal) reqOpts.signal.removeEventListener("abort", onCallerAbort);
        if (inflightMap.get(instanceId) === req) inflightMap.delete(instanceId);
      });
    return req.promise;
  };

  const markCacheBlocked = <T>(cacheMap: Map<string, ConfigCacheEntry<T>>, inflightMap: Map<string, ConfigInflightEntry<T>>, instanceId?: string) => {
    abortInflightMap(inflightMap, instanceId);
    if (!instanceId) {
      for (const entry of cacheMap.values()) entry.blocked = true;
      return;
    }
    const entry = cacheMap.get(instanceId);
    if (entry) entry.blocked = true;
  };

  const handleSharedSettingsChange = (change: SharedSettingsCacheChangeEvent) => {
    if (!change?.instance) return;
    ensureScope();
    markCacheBlocked(permCache, permInflight, change.instanceId);
    if (change.instructionsChanged !== false) {
      markCacheBlocked(instCache, instInflight, change.instanceId);
    }
  };

  const unsubscribeShared = options.subscribeSharedSettings?.(handleSharedSettingsChange);

  return {
    readPermissions: (instanceId, reqOpts = {}) =>
      readCachedEntry(permCache, permInflight, "/api/settings/permissions", instanceId, reqOpts, parsePermissionsResponse),

    savePermissions: async (input, signal) => {
      const scope = ensureScope();
      markCacheBlocked(permCache, permInflight, input.instanceId);
      const raw = await client.post(
        "/api/settings/permissions",
        {
          operation: "save",
          instanceId: input.instanceId,
          expectedRevision: input.expectedRevision,
          settings: input.settings,
        },
        { signal },
      );
      const parsed = parsePermissionsResponse(raw, input.instanceId, { mode: "save", expectedBackend: input.expectedBackend });
      for (const [key, value] of Object.entries(input.settings)) {
        const actual = typeof parsed.settings[key] === "string" ? parsed.settings[key] : "";
        const aliasMatch = key === "permissionMode" && (actual === "manual" || actual === "default") && (value === "manual" || value === "default");
        if (actual !== value && !aliasMatch) {
          throw new Error("权限保存回执与提交不一致，请重新读取核对。");
        }
      }
      if (getScopeKey() === scope) {
        abortInflightMap(permInflight, input.instanceId);
        permCache.set(input.instanceId, { value: parsed, loadedAt: Date.now(), blocked: false });
      }
      return parsed;
    },

    readInstructions: (instanceId, reqOpts = {}) =>
      readCachedEntry(instCache, instInflight, "/api/settings/instructions", instanceId, reqOpts, parseInstructionsResponse),

    saveInstructions: async (input, signal) => {
      const scope = ensureScope();
      markCacheBlocked(instCache, instInflight, input.instanceId);
      const normalizedTarget = normalizeInstructionText(input.content);
      const raw = await client.post(
        "/api/settings/instructions",
        {
          instanceId: input.instanceId,
          content: restoreInstructionLineEnding(normalizedTarget, input.lineEnding),
          expectedRevision: input.expectedRevision,
        },
        { signal },
      );
      const parsed = parseInstructionsResponse(raw, input.instanceId);
      if (parsed.content !== normalizedTarget) {
        throw new Error("保存结果无法确认，请重新读取。");
      }
      if (getScopeKey() === scope) {
        abortInflightMap(instInflight, input.instanceId);
        instCache.set(input.instanceId, { value: parsed, loadedAt: Date.now(), blocked: false });
      }
      return parsed;
    },

    peekPermissions: instanceId => {
      ensureScope();
      const entry = permCache.get(instanceId);
      if (!entry) return null;
      return { value: entry.value, blocked: entry.blocked, fresh: !entry.blocked && Date.now() - entry.loadedAt < CACHE_TTL_MS };
    },

    peekInstructions: instanceId => {
      ensureScope();
      const entry = instCache.get(instanceId);
      if (!entry) return null;
      return { value: entry.value, blocked: entry.blocked, fresh: !entry.blocked && Date.now() - entry.loadedAt < CACHE_TTL_MS };
    },

    invalidateInstance: instanceId => {
      ensureScope();
      markCacheBlocked(permCache, permInflight, instanceId);
      markCacheBlocked(instCache, instInflight, instanceId);
    },

    handleSharedSettingsChange,

    clearCache: () => {
      abortInflightMap(permInflight);
      abortInflightMap(instInflight);
      permCache.clear();
      instCache.clear();
    },

    dispose: () => {
      unsubscribeShared?.();
    },
  };
}
