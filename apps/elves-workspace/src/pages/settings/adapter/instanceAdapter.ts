// 会话实例设置、环境目录与单实例 API 设置适配器（adapter/instanceAdapter.ts）：
// - 用户要求实例设置优先展示缓存数据并后台静默更新：内存保留 60 秒热缓存；非敏感只读展示快照（general / hooks）
//   按授权与真实实例身份指纹存入 readCache / IndexedDB 持久缓存（7 天），命中持久快照时立即展示并后台静默核对
//   （核对确认前保持 blocked 只读锁写，绝不拿旧版本误写或持久保存 API Key 等凭据）；
// - 对接 /api/settings/environments、/api/settings/instance（8 操作与双版本锁）、/api/settings/instance-api（read/save 双版本锁）。

import type { ExtensionBackend } from "../model/extensionMatrixModel";
import {
  type ClaudeAuthMode,
  type InstanceApiModelChoice,
  type InstanceApiModelsFetchInput,
  type InstanceApiModelsFetchResult,
  type InstanceApiReadResult,
  type InstanceApiValidatedClaudePayload,
  type InstanceApiValidatedCodexPayload,
  type InstanceSettingsPayload,
  type InstanceSettingsSection,
  type SettingsInstanceRecord,
  normalizeClaudeMappings,
  normalizeCodexModelRows,
  validateInstanceSettingsResponse,
} from "../model/instanceSettingsModel";
import type { SettingsReadCacheBridge } from "../runtimeBridge";
import type { SharedSettingsCacheChangeEvent } from "./configAdapter";
import type { SettingsHttpClient } from "./httpClient";

const SETTINGS_FRESH_MS = 60_000;
const PERSISTED_SETTINGS_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
const HYDRATE_RACE_MS = 60;
const MAX_MEMORY_ENTRIES = 64;
const PERSISTED_SECTIONS = new Set<InstanceSettingsSection>(["general", "hooks"]);

const IDB_DB_NAME = "elves-workspace-instance-settings-v1";
const IDB_STORE_NAME = "snapshots";

export interface InstanceDisplayPreferences {
  sessionInstances?: Readonly<Record<string, boolean>> | null;
  sessionTypes?: Readonly<Record<string, boolean>> | null;
}

export interface EnvironmentsReadResult {
  environments: unknown[];
  types: unknown[];
  instances: SettingsInstanceRecord[];
}

export interface InstanceFingerprint {
  id: string;
  backend: ExtensionBackend;
  environmentId?: string;
  distribution?: string;
  user?: string;
  home?: string;
  executable?: string;
  installed?: boolean;
  error?: string;
}

export interface CachedInstanceSettingsHit {
  value: InstanceSettingsPayload;
  blocked: boolean;
  fresh: boolean;
  persisted?: boolean;
}

export interface ReadInstanceSettingsOptions {
  force?: boolean;
  bypassFresh?: boolean;
  background?: boolean;
  signal?: AbortSignal;
  instance?: InstanceFingerprint | null;
  /** 内存未命中但在 60ms 竞速内命中 IDB 持久快照时立即触发，供 UI 零闪现渲染（此时 blocked=true 禁止写入）。 */
  onHydratedSnapshot?: (hit: CachedInstanceSettingsHit) => void;
}

export interface SaveInstanceSettingsInput {
  instanceId: string;
  section: InstanceSettingsSection;
  settings: Record<string, unknown>;
  expectedRevision: string;
  expectedPreferenceRevision: string;
  instance?: InstanceFingerprint | null;
}

export interface ResetInstanceMemoriesInput {
  instanceId: string;
  expectedRevision: string;
  expectedPreferenceRevision: string;
  instance?: InstanceFingerprint | null;
}

export interface SaveInstanceApiInput {
  instanceId: string;
  expectedRevision: string;
  expectedPreferenceRevision: string;
  payload: InstanceApiValidatedCodexPayload | InstanceApiValidatedClaudePayload;
}

export interface InstanceCacheOwnerContext {
  getScope?: () => string;
  getEpoch?: () => string;
  getNativeConnectionVersion?: () => number;
  getReadOnly?: () => boolean;
  resolveInstance?: (instanceId: string) => InstanceFingerprint | null | undefined;
  readCache?: SettingsReadCacheBridge;
}

export interface InstanceSettingsAdapter {
  readEnvironments: (
    force?: boolean,
    signal?: AbortSignal,
    displayPrefs?: InstanceDisplayPreferences,
    options?: { quietMaxAgeMs?: number },
  ) => Promise<EnvironmentsReadResult>;
  /** 按 6072e9be6 恢复（LP-0437）：只读读取当前 owner 缓存的实例目录，不发起新的环境扫描。 */
  peekEnvironments?: () => EnvironmentsReadResult | null;
  readInstanceSettings: (instanceId: string, section: InstanceSettingsSection, options?: ReadInstanceSettingsOptions) => Promise<InstanceSettingsPayload>;
  saveInstanceSettings: (input: SaveInstanceSettingsInput, signal?: AbortSignal) => Promise<InstanceSettingsPayload>;
  resetInstanceMemories: (input: ResetInstanceMemoriesInput, signal?: AbortSignal) => Promise<InstanceSettingsPayload>;
  checkInstanceUpdate: (instanceId: string, signal?: AbortSignal, instance?: InstanceFingerprint | null) => Promise<InstanceSettingsPayload>;
  upgradeInstance: (instanceId: string, signal?: AbortSignal, instance?: InstanceFingerprint | null) => Promise<InstanceSettingsPayload>;
  installInstance: (instanceId: string, signal?: AbortSignal, instance?: InstanceFingerprint | null) => Promise<InstanceSettingsPayload>;
  loginInstance: (instanceId: string, options?: { confirmOnboarding?: boolean }, signal?: AbortSignal) => Promise<InstanceSettingsPayload>;
  logoutInstance: (instanceId: string, signal?: AbortSignal) => Promise<InstanceSettingsPayload>;
  readInstanceApiSettings: (instanceId: string, signal?: AbortSignal) => Promise<InstanceApiReadResult>;
  fetchInstanceApiModels: (input: InstanceApiModelsFetchInput, signal?: AbortSignal) => Promise<InstanceApiModelsFetchResult>;
  saveInstanceApiSettings: (input: SaveInstanceApiInput, signal?: AbortSignal) => Promise<unknown>;
  getInstanceSettingsIdentity: (instanceId: string, section: InstanceSettingsSection, instance?: InstanceFingerprint | null) => string;
  peekInstanceSettings: (instanceId: string, section: InstanceSettingsSection, instance?: InstanceFingerprint | null) => CachedInstanceSettingsHit | null;
  storeInstanceSettings: (
    instanceId: string,
    section: InstanceSettingsSection,
    value: InstanceSettingsPayload,
    instance?: InstanceFingerprint | null,
  ) => InstanceSettingsPayload;
  invalidateInstanceSettings: (instanceId?: string) => void;
  /** 响应服务端 remote/settingsChanged(kind:"instance")，按 epoch/instanceRevision 失效过期缓存并中止在途旧读取。 */
  handleSharedSettingsChange?: (change: SharedSettingsCacheChangeEvent) => void;
  purgeInstanceSettings: (instanceId?: string, section?: InstanceSettingsSection) => void;
  abortInstanceSettingsRead: (instanceId: string, section: InstanceSettingsSection, instance?: InstanceFingerprint | null) => void;
  clearAllCaches: () => void;
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

function normalizeBackend(value: unknown): ExtensionBackend {
  return value === "claude" || value === "antigravity" ? value : "codex";
}

function normalizeBooleanMap(raw: unknown): Record<string, boolean> | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const result: Record<string, boolean> = {};
  for (const [key, val] of Object.entries(raw as Record<string, unknown>)) {
    if (key) result[key] = val === true;
  }
  return result;
}

/** 从共享设置原始快照提取实例显示开关偏好。 */
export function extractInstanceDisplayPreferences(rawSettings: unknown): InstanceDisplayPreferences {
  const obj = asRecord(rawSettings);
  const sessionInstances = obj.sessionInstances === null ? null : normalizeBooleanMap(obj.sessionInstances);
  const sessionTypes = normalizeBooleanMap(obj.sessionTypes);
  return { sessionInstances, sessionTypes };
}

/** 严格对齐 instances.js sessionInstanceEnabled 与 Rust shared_settings.rs。 */
export function computeInstanceDisplayed(
  instance: Pick<SettingsInstanceRecord, "id" | "backend" | "installed" | "legacyDefault">,
  prefs?: InstanceDisplayPreferences | null,
): boolean {
  if (!instance.installed) return false;
  if (prefs?.sessionInstances && typeof prefs.sessionInstances === "object") {
    return prefs.sessionInstances[instance.id] === true;
  }
  if (!instance.legacyDefault) return false;
  if (prefs?.sessionTypes && typeof prefs.sessionTypes === "object") {
    return prefs.sessionTypes[instance.backend] === true;
  }
  return instance.backend === "codex";
}

export function applySharedPreferencesToInstances(instances: readonly SettingsInstanceRecord[], rawSharedSettings: unknown): SettingsInstanceRecord[] {
  const prefs = extractInstanceDisplayPreferences(rawSharedSettings);
  return instances.map(inst => ({
    ...inst,
    displayed: computeInstanceDisplayed(inst, prefs),
  }));
}

export function normalizeEnvironmentInstances(
  rawList: unknown,
  rawEnvironments?: unknown,
  displayPrefs?: InstanceDisplayPreferences | null,
): SettingsInstanceRecord[] {
  if (!Array.isArray(rawList)) return [];

  const envErrorById = new Map<string, string>();
  if (Array.isArray(rawEnvironments)) {
    for (const rawEnv of rawEnvironments) {
      const envObj = asRecord(rawEnv);
      const envId = typeof envObj.id === "string" ? envObj.id.trim() : "";
      const envError = typeof envObj.error === "string" && envObj.error.trim() ? envObj.error.trim() : "";
      if (envId && envError) envErrorById.set(envId, envError);
    }
  }

  return rawList
    .map(raw => {
      const obj = asRecord(raw);
      const id = typeof obj.id === "string" ? obj.id.trim() : "";
      if (!id) return null;
      const backend = normalizeBackend(obj.backend);
      const installed = obj.installed !== false;
      const ready = Boolean(obj.ready);
      const distribution = typeof obj.distribution === "string" ? obj.distribution : "";
      const environmentId = typeof obj.environmentId === "string" && obj.environmentId.trim() ? obj.environmentId.trim() : undefined;
      const label = (typeof obj.label === "string" && obj.label.trim()) || id;
      const directError = typeof obj.error === "string" && obj.error.trim() ? obj.error.trim() : undefined;
      const linkedError = directError ?? (environmentId ? envErrorById.get(environmentId) : undefined);
      const legacyDefault = typeof obj.legacyDefault === "boolean" ? obj.legacyDefault : !distribution && backend === "codex" && installed;
      const displayed = computeInstanceDisplayed({ id, backend, installed, legacyDefault }, displayPrefs);
      const connectionMode = obj.connectionMode === "api" || obj.connectionMode === "account" ? obj.connectionMode : undefined;

      const record: SettingsInstanceRecord = {
        id,
        name: label,
        label,
        backend,
        environmentId,
        user: typeof obj.user === "string" ? obj.user : undefined,
        home: typeof obj.home === "string" ? obj.home : undefined,
        executable: typeof obj.executable === "string" ? obj.executable : undefined,
        legacyDefault,
        installed,
        ready: linkedError ? false : ready,
        displayed,
        isWsl: Boolean(distribution),
        distribution: distribution || undefined,
        connectionMode,
        connectionStatus: !installed ? "not_installed" : linkedError ? "error" : ready ? "authenticated" : "unauthenticated",
        canConfigureApi: backend !== "antigravity",
        error: linkedError,
        models: [],
        hiddenModelIds: [],
      };
      return record;
    })
    .filter((item): item is SettingsInstanceRecord => item !== null);
}

/* ---------- 内置轻量 IndexedDB 7 天只读持久快照降级仓库（优先复用宿主 readCache） ---------- */

function createFallbackIdbCache(): SettingsReadCacheBridge {
  const openDb = (): Promise<IDBDatabase | null> => {
    if (typeof globalThis.indexedDB === "undefined") return Promise.resolve(null);
    return new Promise(resolve => {
      try {
        const req = globalThis.indexedDB.open(IDB_DB_NAME, 1);
        req.onupgradeneeded = () => {
          if (!req.result.objectStoreNames.contains(IDB_STORE_NAME)) {
            req.result.createObjectStore(IDB_STORE_NAME);
          }
        };
        req.onsuccess = () => {
          const db = req.result;
          db.onversionchange = () => {
            try {
              db.close();
            } catch {
              // 忽略关闭异常
            }
          };
          resolve(db);
        };
        req.onerror = () => resolve(null);
        req.onblocked = () => resolve(null);
      } catch {
        resolve(null);
      }
    });
  };

  const fullKey = (scope: string, kind: string, key: string) => `${scope}\u0000${kind}\u0000${key}`;

  return {
    get: async (scope, kind, key) => {
      const db = await openDb();
      if (!db) return null;
      try {
        return await new Promise(resolve => {
          const tx = db.transaction(IDB_STORE_NAME, "readonly");
          const req = tx.objectStore(IDB_STORE_NAME).get(fullKey(scope, kind, key));
          req.onsuccess = () => {
            const stored = asRecord(req.result);
            const expiresAt = typeof stored.expiresAt === "number" ? stored.expiresAt : 0;
            if (!stored.value || (expiresAt > 0 && Date.now() > expiresAt)) {
              resolve(null);
              return;
            }
            resolve(stored.value);
          };
          req.onerror = () => resolve(null);
        });
      } catch {
        return null;
      } finally {
        db.close();
      }
    },
    put: async (scope, kind, key, value, options) => {
      const db = await openDb();
      if (!db) return false;
      const maxAge = options?.maxAge ?? PERSISTED_SETTINGS_MAX_AGE_MS;
      try {
        await new Promise<void>(resolve => {
          const tx = db.transaction(IDB_STORE_NAME, "readwrite");
          tx.objectStore(IDB_STORE_NAME).put({ value, expiresAt: Date.now() + maxAge }, fullKey(scope, kind, key));
          tx.oncomplete = () => resolve();
          tx.onerror = () => resolve();
          tx.onabort = () => resolve();
        });
        return true;
      } catch {
        return false;
      } finally {
        db.close();
      }
    },
    remove: async (scope, kind, key) => {
      const db = await openDb();
      if (!db) return;
      try {
        await new Promise<void>(resolve => {
          const tx = db.transaction(IDB_STORE_NAME, "readwrite");
          tx.objectStore(IDB_STORE_NAME).delete(fullKey(scope, kind, key));
          tx.oncomplete = () => resolve();
          tx.onerror = () => resolve();
          tx.onabort = () => resolve();
        });
      } catch {
        // 忽略清理异常
      } finally {
        db.close();
      }
    },
  };
}

interface MemorySettingsEntry {
  id: string;
  section: InstanceSettingsSection;
  value: InstanceSettingsPayload | null;
  signature: string;
  loadedAt: number;
  stale: boolean;
  blocked: boolean;
  request: { force: boolean; controller: AbortController; promise: Promise<InstanceSettingsPayload> } | null;
}

function computeSettingsSignature(value: InstanceSettingsPayload): string {
  const { updated: _u, settingsEpoch: _e, instanceRevision: _r, ...content } = value;
  return JSON.stringify(content);
}

function parseInstanceApiModelChoices(rawList: unknown): InstanceApiModelChoice[] {
  const list = Array.isArray(rawList) ? rawList : [];
  const seen = new Set<string>();
  const choices: InstanceApiModelChoice[] = [];
  for (const item of list) {
    const rec = asRecord(item);
    const model = typeof item === "string" ? item.trim() : typeof rec.model === "string" ? rec.model.trim() : "";
    if (!model) continue;
    const key = model.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    choices.push({
      model,
      context: typeof rec.context === "number" && Number.isSafeInteger(rec.context) && rec.context > 0 ? rec.context : undefined,
    });
  }
  return choices;
}

function normalizeInstanceApiReadResult(response: unknown): InstanceApiReadResult {
  const root = asRecord(response);
  const authMode: ClaudeAuthMode = root.authMode === "api_key" ? "api_key" : "auth_token";
  return {
    revision: typeof root.revision === "string" ? root.revision : "",
    preferenceRevision: typeof root.preferenceRevision === "string" ? root.preferenceRevision : "",
    name: typeof root.name === "string" ? root.name : "",
    url: typeof root.url === "string" ? root.url : "",
    key: typeof root.key === "string" ? root.key : "",
    authMode,
    models: normalizeCodexModelRows(root.models),
    mappings: normalizeClaudeMappings(root.mappings),
    modelChoices: parseInstanceApiModelChoices(root.modelChoices),
  };
}

function normalizeInstanceApiModelsFetchResult(response: unknown): InstanceApiModelsFetchResult {
  const root = asRecord(response);
  return {
    endpoint: typeof root.endpoint === "string" ? root.endpoint : "",
    models: parseInstanceApiModelChoices(root.models),
  };
}

interface InstanceAdapterRuntimeState {
  readonly persistentCache: SettingsReadCacheBridge;
  readonly entries: Map<string, MemorySettingsEntry>;
  readonly knownInstances: Map<string, InstanceFingerprint>;
  currentOwner: string;
  envSnapshot: { owner: string; value: EnvironmentsReadResult; loadedAt: number; forcedAt: number } | null;
  envInflight: { owner: string; force: boolean; promise: Promise<EnvironmentsReadResult> } | null;
  readonly getScope: () => string;
  readonly computeOwner: () => string;
  readonly resetOnOwnerChange: () => string;
}

function createInstanceAdapterRuntimeState(ctx: InstanceCacheOwnerContext): InstanceAdapterRuntimeState {
  const persistentCache = ctx.readCache ?? createFallbackIdbCache();
  const entries = new Map<string, MemorySettingsEntry>();
  const knownInstances = new Map<string, InstanceFingerprint>();
  const getScope = () => ctx.getScope?.() ?? "default";
  const computeOwner = () => {
    const scope = getScope();
    if (!scope) return "";
    return JSON.stringify([scope, ctx.getEpoch?.() ?? "", ctx.getNativeConnectionVersion?.() ?? 0, Boolean(ctx.getReadOnly?.())]);
  };
  const state: InstanceAdapterRuntimeState = {
    persistentCache,
    entries,
    knownInstances,
    currentOwner: "",
    envSnapshot: null,
    envInflight: null,
    getScope,
    computeOwner,
    resetOnOwnerChange: () => {
      const owner = computeOwner();
      if (owner !== state.currentOwner) {
        for (const entry of entries.values()) {
          entry.request?.controller.abort();
        }
        entries.clear();
        state.envSnapshot = null;
        state.envInflight = null;
        state.currentOwner = owner;
      }
      return owner;
    },
  };
  return state;
}

function createInstanceSettingsPersistenceHelper(ctx: InstanceCacheOwnerContext, state: InstanceAdapterRuntimeState) {
  const resolveFingerprint = (instanceId: string, override?: InstanceFingerprint | null): InstanceFingerprint | null => {
    if (override) return override;
    return ctx.resolveInstance?.(instanceId) ?? state.knownInstances.get(instanceId) ?? null;
  };

  const buildPersistedKey = (instanceId: string, section: InstanceSettingsSection, override?: InstanceFingerprint | null): string => {
    if (!PERSISTED_SECTIONS.has(section)) return "";
    const inst = resolveFingerprint(instanceId, override);
    if (!inst || inst.error) return "";
    return JSON.stringify([
      instanceId,
      section,
      inst.backend,
      inst.environmentId ?? "",
      inst.distribution ?? "",
      inst.user ?? "",
      inst.home ?? "",
      inst.executable ?? "",
    ]);
  };

  const buildEntryKey = (instanceId: string, section: InstanceSettingsSection, override?: InstanceFingerprint | null): string => {
    const owner = state.resetOnOwnerChange();
    if (!owner || !instanceId) return "";
    const inst = resolveFingerprint(instanceId, override);
    if (inst?.error) return "";
    return JSON.stringify([
      owner,
      instanceId,
      section,
      inst?.backend ?? "",
      inst?.environmentId ?? "",
      inst?.distribution ?? "",
      inst?.user ?? "",
      inst?.home ?? "",
      inst?.executable ?? "",
    ]);
  };

  const getOrCreateEntry = (
    instanceId: string,
    section: InstanceSettingsSection,
    override?: InstanceFingerprint | null,
  ): { key: string; entry: MemorySettingsEntry } | null => {
    const key = buildEntryKey(instanceId, section, override);
    if (!key) return null;
    let entry = state.entries.get(key);
    if (!entry) {
      entry = { id: instanceId, section, value: null, signature: "", loadedAt: 0, stale: true, blocked: false, request: null };
      state.entries.set(key, entry);
      if (state.entries.size > MAX_MEMORY_ENTRIES) {
        for (const [candidateKey, candidateVal] of state.entries.entries()) {
          if (candidateKey !== key && !candidateVal.request) {
            state.entries.delete(candidateKey);
            break;
          }
        }
      }
    } else {
      state.entries.delete(key);
      state.entries.set(key, entry);
    }
    return { key, entry };
  };

  const persistSnapshot = (instanceId: string, section: InstanceSettingsSection, value: InstanceSettingsPayload, override?: InstanceFingerprint | null) => {
    const scope = state.getScope();
    const key = buildPersistedKey(instanceId, section, override);
    if (!scope || !key) return;
    // 瞬时 updating 中或安装态与目录不一致时绝不写入持久快照。
    if (section === "general" && value.runtime?.updating === true) return;
    const inst = resolveFingerprint(instanceId, override);
    if (section === "general" && inst && value.runtime != null && (inst.installed !== false) !== (value.runtime.installed !== false)) return;
    void state.persistentCache.put(scope, "instance-settings", key, value, { maxAge: PERSISTED_SETTINGS_MAX_AGE_MS }).catch(() => {});
  };

  const removePersisted = (instanceId: string, section?: InstanceSettingsSection, override?: InstanceFingerprint | null) => {
    const scope = state.getScope();
    if (!scope) return;
    const targets: InstanceSettingsSection[] = section ? [section] : [...PERSISTED_SECTIONS];
    for (const sec of targets) {
      const key = buildPersistedKey(instanceId, sec, override);
      if (key) {
        void state.persistentCache.remove(scope, "instance-settings", key).catch(() => {});
      }
    }
  };

  const rememberEntry = (entry: MemorySettingsEntry, value: InstanceSettingsPayload, override?: InstanceFingerprint | null): InstanceSettingsPayload => {
    const sig = computeSettingsSignature(value);
    if (entry.value && entry.signature === sig) {
      Object.assign(entry.value, value);
    } else {
      entry.value = value;
    }
    entry.signature = sig;
    entry.loadedAt = Date.now();
    entry.stale = false;
    entry.blocked = false;
    persistSnapshot(entry.id, entry.section, entry.value, override);
    return entry.value;
  };

  const hydratePersisted = async (
    instanceId: string,
    section: InstanceSettingsSection,
    entryKey: string,
    entry: MemorySettingsEntry,
    owner: string,
    signal: AbortSignal,
    override?: InstanceFingerprint | null,
  ): Promise<CachedInstanceSettingsHit | null> => {
    const scope = state.getScope();
    const pKey = buildPersistedKey(instanceId, section, override);
    if (!scope || !pKey || signal.aborted) return null;
    if (entry.value) {
      return { value: entry.value, blocked: entry.blocked, fresh: !entry.stale && Date.now() - entry.loadedAt < SETTINGS_FRESH_MS };
    }
    let snapshot: unknown = null;
    try {
      snapshot = await state.persistentCache.get(scope, "instance-settings", pKey);
    } catch {
      return null;
    }
    if (signal.aborted || !snapshot || typeof snapshot !== "object" || Array.isArray(snapshot)) return null;
    if (owner !== state.computeOwner() || buildEntryKey(instanceId, section, override) !== entryKey || state.entries.get(entryKey) !== entry) return null;
    if (entry.value) {
      return { value: entry.value, blocked: entry.blocked, fresh: !entry.stale && Date.now() - entry.loadedAt < SETTINGS_FRESH_MS };
    }
    const inst = resolveFingerprint(instanceId, override);
    try {
      const validated = validateInstanceSettingsResponse(snapshot, instanceId, inst?.backend, section);
      entry.value = validated;
      entry.signature = computeSettingsSignature(validated);
      entry.loadedAt = 0;
      // 持久快照未经本次连接核对前强制保持 stale + blocked 锁写，防止旧版本误写。
      entry.stale = true;
      entry.blocked = true;
      return { value: validated, blocked: true, fresh: false, persisted: true };
    } catch {
      void state.persistentCache.remove(scope, "instance-settings", pKey).catch(() => {});
      return null;
    }
  };

  return {
    resolveFingerprint,
    buildEntryKey,
    getOrCreateEntry,
    removePersisted,
    rememberEntry,
    hydratePersisted,
  };
}

type InstanceSettingsPersistenceHelper = ReturnType<typeof createInstanceSettingsPersistenceHelper>;

function createInstanceSettingsCacheLifecycle(ctx: InstanceCacheOwnerContext, state: InstanceAdapterRuntimeState, helpers: InstanceSettingsPersistenceHelper) {
  const invalidateInstanceSettings = (instanceId?: string) => {
    state.resetOnOwnerChange();
    if (!instanceId || instanceId.startsWith("claude:")) {
      state.envSnapshot = null;
    }
    for (const entry of state.entries.values()) {
      if (instanceId && entry.id !== instanceId) continue;
      entry.stale = true;
      entry.blocked = true;
      entry.request?.controller.abort();
      entry.request = null;
    }
  };

  // 按 6072e9be6 恢复（assets/harness/features/settings/instance-settings-cache.js 末尾）：
  // 服务端推送 remote/settingsChanged(kind:"instance") 时（如 Antigravity 登录后补齐订阅等级），
  // 立即将匹配实例的热缓存标脏并中止在途旧请求，避免被 60s SETTINGS_FRESH_MS 吞掉；
  // 仅当缓存已含同 epoch 且不低于事件 instanceRevision 的快照时跳过，避免自身保存回显引发冗余重读。
  const handleSharedSettingsChange = (change: SharedSettingsCacheChangeEvent) => {
    if (!change?.instance) return;
    state.resetOnOwnerChange();
    const epoch = change.epoch || ctx.getEpoch?.() || "";
    const revision = change.instanceRevision;
    const hasValidRevision = typeof revision === "number" && Number.isSafeInteger(revision) && revision >= 0;
    for (const entry of state.entries.values()) {
      if (change.instanceId && entry.id !== change.instanceId) continue;
      if (
        epoch &&
        hasValidRevision &&
        entry.value?.settingsEpoch === epoch &&
        typeof entry.value.instanceRevision === "number" &&
        entry.value.instanceRevision >= revision
      ) {
        continue;
      }
      entry.stale = true;
      entry.blocked = true;
      entry.request?.controller.abort();
      entry.request = null;
    }
  };

  const purgeInstanceSettings = (instanceId?: string, section?: InstanceSettingsSection) => {
    if (instanceId) {
      helpers.removePersisted(instanceId, section);
    }
    state.resetOnOwnerChange();
    for (const [key, entry] of [...state.entries.entries()]) {
      if (instanceId && entry.id !== instanceId) continue;
      if (section && entry.section !== section) continue;
      entry.request?.controller.abort();
      entry.request = null;
      entry.value = null;
      entry.signature = "";
      entry.loadedAt = 0;
      entry.stale = true;
      entry.blocked = true;
      state.entries.delete(key);
    }
  };

  const abortInstanceSettingsRead = (instanceId: string, section: InstanceSettingsSection, override?: InstanceFingerprint | null) => {
    const key = helpers.buildEntryKey(instanceId, section, override);
    const entry = key ? state.entries.get(key) : null;
    if (!entry?.request) return;
    entry.request.controller.abort();
    entry.request = null;
  };

  const storeInstanceSettings = (
    instanceId: string,
    section: InstanceSettingsSection,
    value: InstanceSettingsPayload,
    override?: InstanceFingerprint | null,
  ): InstanceSettingsPayload => {
    const pair = helpers.getOrCreateEntry(instanceId, section, override);
    if (!pair) return value;
    pair.entry.request?.controller.abort();
    pair.entry.request = null;
    return helpers.rememberEntry(pair.entry, value, override);
  };

  const peekInstanceSettings = (
    instanceId: string,
    section: InstanceSettingsSection,
    instance?: InstanceFingerprint | null,
  ): CachedInstanceSettingsHit | null => {
    const key = helpers.buildEntryKey(instanceId, section, instance);
    const entry = key ? state.entries.get(key) : null;
    if (!entry?.value) return null;
    return {
      value: entry.value,
      blocked: entry.blocked,
      fresh: !entry.stale && Date.now() - entry.loadedAt < SETTINGS_FRESH_MS,
    };
  };

  const clearAllCaches = () => {
    for (const entry of state.entries.values()) {
      entry.request?.controller.abort();
    }
    state.entries.clear();
    state.envSnapshot = null;
    state.envInflight = null;
  };

  return {
    getInstanceSettingsIdentity: (instanceId: string, section: InstanceSettingsSection, instance?: InstanceFingerprint | null) =>
      helpers.buildEntryKey(instanceId, section, instance),
    peekInstanceSettings,
    storeInstanceSettings,
    invalidateInstanceSettings,
    handleSharedSettingsChange,
    purgeInstanceSettings,
    abortInstanceSettingsRead,
    clearAllCaches,
  };
}

type InstanceSettingsCacheLifecycle = ReturnType<typeof createInstanceSettingsCacheLifecycle>;

function applyDisplayPrefsToEnvironments(result: EnvironmentsReadResult, displayPrefs?: InstanceDisplayPreferences): EnvironmentsReadResult {
  if (!displayPrefs) return result;
  return {
    ...result,
    instances: result.instances.map(inst => ({
      ...inst,
      displayed: computeInstanceDisplayed(inst, displayPrefs),
    })),
  };
}

function createInstanceSettingsReadActions(client: SettingsHttpClient, state: InstanceAdapterRuntimeState, helpers: InstanceSettingsPersistenceHelper) {
  // 按 6072e9be6 恢复（LP-0700 / LP-0665）：旧位置 features/settings/instance-settings-cache.js:358-393、features/session/instance-catalog.js:78-107；
  // 携带 displayPrefs 时同样参与同 owner 在途复用与 force=true 排队等待，等待结束后 owner 变更抛 AbortError('实例检测已失效')。
  const readEnvironments: InstanceSettingsAdapter["readEnvironments"] = async (force = false, signal, displayPrefs, options = {}) => {
    const owner = state.resetOnOwnerChange();
    const quietMaxAgeMs = options.quietMaxAgeMs ?? 0;
    if (
      force &&
      quietMaxAgeMs > 0 &&
      state.envSnapshot?.owner === owner &&
      state.envSnapshot.forcedAt > 0 &&
      Date.now() - state.envSnapshot.forcedAt < quietMaxAgeMs
    ) {
      return applyDisplayPrefsToEnvironments(state.envSnapshot.value, displayPrefs);
    }
    if (state.envInflight?.owner === owner) {
      if (!force || state.envInflight.force) {
        return state.envInflight.promise.then(res => applyDisplayPrefsToEnvironments(res, displayPrefs));
      }
      await state.envInflight.promise.catch(() => {});
      if (owner !== state.computeOwner()) {
        throw new DOMException("实例检测已失效", "AbortError");
      }
      return readEnvironments(true, signal, displayPrefs, options);
    }
    if (!force && state.envSnapshot?.owner === owner && Date.now() - state.envSnapshot.loadedAt < SETTINGS_FRESH_MS) {
      return applyDisplayPrefsToEnvironments(state.envSnapshot.value, displayPrefs);
    }
    const req = { owner, force, promise: null as unknown as Promise<EnvironmentsReadResult> };
    req.promise = client
      .post("/api/settings/environments", { force: Boolean(force) }, { signal })
      .then(response => {
        if (owner !== state.computeOwner()) {
          throw new DOMException("实例检测结果已失效", "AbortError");
        }
        const root = asRecord(response);
        const environments = Array.isArray(root.environments) ? root.environments : [];
        const effectivePrefs = displayPrefs ?? (root.shared ? extractInstanceDisplayPreferences(root.shared) : undefined);
        const instances = normalizeEnvironmentInstances(root.instances, environments, effectivePrefs);
        for (const inst of instances) {
          state.knownInstances.set(inst.id, {
            id: inst.id,
            backend: inst.backend,
            environmentId: inst.environmentId,
            distribution: inst.distribution,
            user: inst.user,
            home: inst.home,
            executable: inst.executable,
            installed: inst.installed,
            error: inst.error,
          });
        }
        const result: EnvironmentsReadResult = {
          environments,
          types: Array.isArray(root.types) ? root.types : [],
          instances,
        };
        const now = Date.now();
        const prevForcedAt = state.envSnapshot?.owner === owner ? state.envSnapshot.forcedAt : 0;
        state.envSnapshot = { owner, value: result, loadedAt: now, forcedAt: force ? now : prevForcedAt };
        return result;
      })
      .finally(() => {
        if (state.envInflight === req) state.envInflight = null;
      });
    state.envInflight = req;
    return req.promise;
  };

  const peekEnvironments = () => {
    const owner = state.resetOnOwnerChange();
    return state.envSnapshot && state.envSnapshot.owner === owner ? state.envSnapshot.value : null;
  };

  const readInstanceSettings: InstanceSettingsAdapter["readInstanceSettings"] = async (instanceId, section, options = {}) => {
    const { force = false, bypassFresh = false, background = false, signal, instance, onHydratedSnapshot } = options;
    const pair = helpers.getOrCreateEntry(instanceId, section, instance);
    if (!pair) throw new Error("所选实例暂不可用，请重新检测或明确选择其他实例。");
    const { key, entry } = pair;
    const owner = state.currentOwner;

    if (!force && !bypassFresh && entry.value && !entry.stale && Date.now() - entry.loadedAt < SETTINGS_FRESH_MS) {
      return entry.value;
    }
    // 绝不复用已被上一次调用中止的在途请求，避免二次重入（如 HooksSection 初始化选默认实例）复用到 AbortError 死锁在骨架屏。
    if (entry.request && !entry.request.controller.signal.aborted && (!force || entry.request.force)) {
      return entry.request.promise;
    }

    entry.request?.controller.abort();
    const controller = new AbortController();
    const onCallerAbort = () => controller.abort();
    if (signal) {
      if (signal.aborted) controller.abort();
      else signal.addEventListener("abort", onCallerAbort, { once: true });
    }

    const inst = helpers.resolveFingerprint(instanceId, instance);
    const reqObj = { force, controller, promise: null as unknown as Promise<InstanceSettingsPayload> };
    entry.request = reqObj;

    reqObj.promise = client
      .post(
        "/api/settings/instance",
        { instanceId, section, ...(force ? { forceReload: true } : {}) },
        { signal: controller.signal, resourcePriority: background ? "background" : "foreground" },
      )
      .then(raw => {
        if (
          controller.signal.aborted ||
          owner !== state.computeOwner() ||
          helpers.buildEntryKey(instanceId, section, instance) !== key ||
          entry.request !== reqObj
        ) {
          throw new DOMException("实例设置读取已失效", "AbortError");
        }
        const validated = validateInstanceSettingsResponse(raw, instanceId, inst?.backend, section);
        return helpers.rememberEntry(entry, validated, instance);
      })
      .catch(error => {
        if (entry.request === reqObj && !controller.signal.aborted) {
          entry.stale = true;
          entry.blocked = true;
        }
        throw error;
      })
      .finally(() => {
        if (signal) signal.removeEventListener("abort", onCallerAbort);
        if (entry.request === reqObj) entry.request = null;
      });

    // 内存未命中且非强制刷新时，并行启动 60ms IDB 持久快照竞速防闪骨架。
    if (!force && !entry.value && onHydratedSnapshot && PERSISTED_SECTIONS.has(section)) {
      reqObj.promise.catch(() => {});
      const hydrateAbort = new AbortController();
      let timer: ReturnType<typeof setTimeout> | null = null;
      try {
        const raced = await Promise.race([
          helpers.hydratePersisted(instanceId, section, key, entry, owner, hydrateAbort.signal, instance),
          reqObj.promise.then(
            () => ({ liveSettled: true as const }),
            () => ({ liveSettled: true as const }),
          ),
          new Promise<null>(resolve => {
            timer = setTimeout(() => resolve(null), HYDRATE_RACE_MS);
          }),
        ]);
        if (raced && !("liveSettled" in raced) && !controller.signal.aborted) {
          onHydratedSnapshot(raced);
        }
      } finally {
        if (timer !== null) clearTimeout(timer);
        hydrateAbort.abort();
      }
    }

    return reqObj.promise;
  };

  return {
    readEnvironments,
    peekEnvironments,
    readInstanceSettings,
  };
}

function createInstanceAccountMutationActions(
  client: SettingsHttpClient,
  state: InstanceAdapterRuntimeState,
  helpers: InstanceSettingsPersistenceHelper,
  lifecycle: InstanceSettingsCacheLifecycle,
) {
  const runRuntimeAction = async (
    instanceId: string,
    operation: "checkUpdate" | "upgrade" | "install",
    signal?: AbortSignal,
    override?: InstanceFingerprint | null,
  ): Promise<InstanceSettingsPayload> => {
    lifecycle.abortInstanceSettingsRead(instanceId, "general", override);
    const raw = await client.post("/api/settings/instance", { instanceId, section: "general", operation }, { signal });
    const inst = helpers.resolveFingerprint(instanceId, override);
    const validated = validateInstanceSettingsResponse(raw, instanceId, inst?.backend, "general");
    if (operation === "install" && (validated.installResult?.installed === true || validated.runtime?.installed === true)) {
      helpers.removePersisted(instanceId, "general", override);
      lifecycle.invalidateInstanceSettings(instanceId);
      state.envSnapshot = null;
    }
    return lifecycle.storeInstanceSettings(instanceId, "general", validated, override);
  };

  const saveInstanceSettings: InstanceSettingsAdapter["saveInstanceSettings"] = async (input, signal) => {
    lifecycle.invalidateInstanceSettings(input.instanceId);
    const raw = await client.post(
      "/api/settings/instance",
      {
        instanceId: input.instanceId,
        section: input.section,
        operation: "save",
        settings: input.settings,
        expectedRevision: input.expectedRevision,
        expectedPreferenceRevision: input.expectedPreferenceRevision,
      },
      { signal },
    );
    const inst = helpers.resolveFingerprint(input.instanceId, input.instance);
    const validated = validateInstanceSettingsResponse(raw, input.instanceId, inst?.backend, input.section);
    return lifecycle.storeInstanceSettings(input.instanceId, input.section, validated, input.instance);
  };

  const resetInstanceMemories: InstanceSettingsAdapter["resetInstanceMemories"] = async (input, signal) => {
    lifecycle.invalidateInstanceSettings(input.instanceId);
    const raw = await client.post(
      "/api/settings/instance",
      {
        instanceId: input.instanceId,
        section: "general",
        operation: "resetMemories",
        expectedRevision: input.expectedRevision,
        expectedPreferenceRevision: input.expectedPreferenceRevision,
      },
      { signal },
    );
    const inst = helpers.resolveFingerprint(input.instanceId, input.instance);
    const validated = validateInstanceSettingsResponse(raw, input.instanceId, inst?.backend, "general");
    return lifecycle.storeInstanceSettings(input.instanceId, "general", validated, input.instance);
  };

  const loginInstance: InstanceSettingsAdapter["loginInstance"] = async (instanceId, options = {}, signal) => {
    const payload: Record<string, unknown> = {
      instanceId,
      section: "general",
      operation: "login",
      ...(options.confirmOnboarding ? { confirmOnboarding: true } : {}),
    };
    const raw = await client.post("/api/settings/instance", payload, { signal });
    return asRecord(raw) as unknown as InstanceSettingsPayload;
  };

  const logoutInstance: InstanceSettingsAdapter["logoutInstance"] = async (instanceId, signal) => {
    const raw = await client.post("/api/settings/instance", { instanceId, section: "general", operation: "logout" }, { signal });
    // 无论后续刷新是否失败，立即彻底清除内存与 IDB 持久快照，防止闪现已退出账号的邮箱。
    lifecycle.purgeInstanceSettings(instanceId, "general");
    lifecycle.invalidateInstanceSettings(instanceId);
    return asRecord(raw) as unknown as InstanceSettingsPayload;
  };

  return {
    saveInstanceSettings,
    resetInstanceMemories,
    checkInstanceUpdate: (instanceId: string, signal?: AbortSignal, instance?: InstanceFingerprint | null) =>
      runRuntimeAction(instanceId, "checkUpdate", signal, instance),
    upgradeInstance: (instanceId: string, signal?: AbortSignal, instance?: InstanceFingerprint | null) =>
      runRuntimeAction(instanceId, "upgrade", signal, instance),
    installInstance: (instanceId: string, signal?: AbortSignal, instance?: InstanceFingerprint | null) =>
      runRuntimeAction(instanceId, "install", signal, instance),
    loginInstance,
    logoutInstance,
  };
}

function createInstanceApiModelActions(client: SettingsHttpClient, lifecycle: InstanceSettingsCacheLifecycle) {
  const readInstanceApiSettings: InstanceSettingsAdapter["readInstanceApiSettings"] = async (instanceId, signal) => {
    const raw = await client.post("/api/settings/instance-api", { instanceId, operation: "read" }, { signal });
    return normalizeInstanceApiReadResult(raw);
  };

  const fetchInstanceApiModels: InstanceSettingsAdapter["fetchInstanceApiModels"] = async (input, signal) => {
    const raw = await client.post(
      "/api/settings/instance-api",
      {
        instanceId: input.instanceId,
        operation: "fetchModels",
        url: input.url,
        key: input.key,
        ...(input.authMode ? { authMode: input.authMode } : {}),
      },
      { signal },
    );
    return normalizeInstanceApiModelsFetchResult(raw);
  };

  const saveInstanceApiSettings: InstanceSettingsAdapter["saveInstanceApiSettings"] = async (input, signal) => {
    const raw = await client.post(
      "/api/settings/instance-api",
      {
        instanceId: input.instanceId,
        operation: "save",
        expectedRevision: input.expectedRevision,
        expectedPreferenceRevision: input.expectedPreferenceRevision,
        ...input.payload,
      },
      { signal },
    );
    lifecycle.invalidateInstanceSettings(input.instanceId);
    return raw;
  };

  return {
    readInstanceApiSettings,
    fetchInstanceApiModels,
    saveInstanceApiSettings,
  };
}

export function createInstanceSettingsAdapter(client: SettingsHttpClient, ctx: InstanceCacheOwnerContext = {}): InstanceSettingsAdapter {
  const state = createInstanceAdapterRuntimeState(ctx);
  const helpers = createInstanceSettingsPersistenceHelper(ctx, state);
  const lifecycle = createInstanceSettingsCacheLifecycle(ctx, state, helpers);
  const readActions = createInstanceSettingsReadActions(client, state, helpers);
  const mutationActions = createInstanceAccountMutationActions(client, state, helpers, lifecycle);
  const apiActions = createInstanceApiModelActions(client, lifecycle);

  return {
    ...readActions,
    ...mutationActions,
    ...apiActions,
    ...lifecycle,
  };
}
