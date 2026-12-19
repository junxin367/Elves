// 共享设置、会话命名默认配置与模型目录适配器（adapter/sharedAdapter.ts）：
// - 对接 GET/POST /api/settings/shared、GET /api/settings/conversation-naming、POST /api/read/models；
// - 用户要求（OPT-001）：模型目录跨会话与页面重启复用，仅在 scope 切换或服务端事件明确标明影响目录（modelCatalogChanged !== false）时失效刷新，
//   普通设置操作不重复启动目录探测；事件入口必须保留服务端的布尔标记，不能在转发时丢失后退回全量探测。

import { clampAppearanceSettings } from "../model/appearanceModel";
import type { ExtensionBackend } from "../model/extensionMatrixModel";
import type { ReasoningEffortInput } from "../model/reasoningEffortModel";
import {
  type ConversationNamingSettings,
  DEFAULT_CONVERSATION_NAMING_PROMPT,
  DEFAULT_SHARED_WORKSPACE_SETTINGS,
  type SharedWorkspaceSettings,
  normalizeSendShortcut,
  normalizeSessionSendMode,
  normalizeSharedNotifications,
} from "../model/sharedSettingsModel";
import type { SettingsHttpClient } from "./httpClient";

const CACHE_TTL_MS = 60_000;

export interface SharedSettingsSnapshotResult {
  revision: number;
  epoch: string;
  instanceRevision?: number;
  settings: SharedWorkspaceSettings;
  rawSettings: Record<string, unknown>;
}

export interface SaveSharedSettingsInput {
  patch: Record<string, unknown>;
  expectedRevision: number;
  base: Record<string, unknown>;
}

export interface ConversationNamingDefaultsResult {
  defaults: ConversationNamingSettings;
  status: unknown;
}

export interface InstanceModelCatalogItem {
  model: string;
  displayName?: string;
  hiddenByInstance?: boolean;
  supportedReasoningEfforts?: readonly ReasoningEffortInput[];
  defaultReasoningEffort?: string;
  resolvedModel?: string;
  equivalentModels?: readonly string[];
}

export interface InstanceModelsReadInput {
  instanceId: string;
  backend: ExtensionBackend;
  includeAvailable?: boolean;
  forceReload?: boolean;
  background?: boolean;
}

export interface InstanceModelsReadResult {
  data: InstanceModelCatalogItem[];
  catalogComplete: boolean;
  raw: Record<string, unknown>;
}

export interface SharedSettingsAdapter {
  readSharedSettings: (signal?: AbortSignal) => Promise<SharedSettingsSnapshotResult>;
  saveSharedSettings: (input: SaveSharedSettingsInput, signal?: AbortSignal) => Promise<SharedSettingsSnapshotResult>;
  readConversationNamingDefaults: (signal?: AbortSignal, options?: { force?: boolean; background?: boolean }) => Promise<ConversationNamingDefaultsResult>;
  readInstanceModels: (input: InstanceModelsReadInput, signal?: AbortSignal) => Promise<InstanceModelsReadResult>;
  clearCache: (instanceId?: string) => void;
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

function normalizeConversationNaming(raw: unknown): ConversationNamingSettings {
  const obj = asRecord(raw);
  const rawPrompt = typeof obj.systemPrompt === "string" && obj.systemPrompt.trim() ? obj.systemPrompt : DEFAULT_CONVERSATION_NAMING_PROMPT;
  const rawMax = typeof obj.maxTitleChars === "number" && Number.isInteger(obj.maxTitleChars) ? obj.maxTitleChars : 36;
  return {
    enabled: Boolean(obj.enabled),
    instanceId:
      typeof obj.instanceId === "string" && obj.instanceId.trim() ? obj.instanceId.trim() : DEFAULT_SHARED_WORKSPACE_SETTINGS.conversationNaming.instanceId,
    model: typeof obj.model === "string" ? obj.model : "",
    systemPrompt: rawPrompt,
    maxTitleChars: rawMax,
    refreshEnabled: obj.refreshEnabled === undefined ? true : Boolean(obj.refreshEnabled),
  };
}

export function normalizeSharedSnapshot(response: unknown): SharedSettingsSnapshotResult {
  const root = asRecord(response);
  const snapshot = asRecord(root.snapshot ?? root);
  const rawSettings = asRecord(snapshot.settings);
  const revision = typeof snapshot.revision === "number" && Number.isSafeInteger(snapshot.revision) ? snapshot.revision : 0;
  const epoch = typeof snapshot.epoch === "string" ? snapshot.epoch : "";
  const instanceRevision =
    typeof snapshot.instanceRevision === "number" && Number.isSafeInteger(snapshot.instanceRevision) ? snapshot.instanceRevision : undefined;
  const clampedAppearance = clampAppearanceSettings({
    conversationWidth: rawSettings.conversationWidth as number | undefined,
    projectThreadLimit: rawSettings.projectThreadLimit as number | undefined,
  });

  return {
    revision,
    epoch,
    instanceRevision,
    rawSettings,
    settings: {
      conversationWidth: clampedAppearance.conversationWidth,
      projectThreadLimit: clampedAppearance.projectThreadLimit,
      sendShortcut: normalizeSendShortcut(rawSettings.sendShortcut),
      sessionSendMode: normalizeSessionSendMode(rawSettings.sessionSendMode),
      conversationNaming: normalizeConversationNaming(rawSettings.conversationNaming),
      ...(rawSettings.notifications ? { notifications: normalizeSharedNotifications(rawSettings.notifications) } : {}),
    },
  };
}

/**
 * 仅提取发生变更的共享设置叶子字段 patch（对齐 shared_settings.rs 多端字段级合并与冲突校验）：
 * 当 conversationNaming 的 instanceId 或 model 任一修改时成对提交，防止旧端拆分关联目标。
 */
export function buildSharedSettingsPatch(base: SharedWorkspaceSettings, next: SharedWorkspaceSettings): Record<string, unknown> {
  const patch: Record<string, unknown> = {};
  if (next.conversationWidth !== base.conversationWidth) {
    patch.conversationWidth = next.conversationWidth;
  }
  if (next.projectThreadLimit !== base.projectThreadLimit) {
    patch.projectThreadLimit = next.projectThreadLimit;
  }
  if (next.sendShortcut !== base.sendShortcut) {
    patch.sendShortcut = next.sendShortcut;
  }
  if (next.sessionSendMode !== base.sessionSendMode) {
    patch.sessionSendMode = next.sessionSendMode;
  }

  const namingPatch: Record<string, unknown> = {};
  const bNaming = base.conversationNaming;
  const nNaming = next.conversationNaming;
  if (nNaming.enabled !== bNaming.enabled) namingPatch.enabled = nNaming.enabled;
  if (nNaming.refreshEnabled !== bNaming.refreshEnabled) namingPatch.refreshEnabled = nNaming.refreshEnabled;
  if (nNaming.maxTitleChars !== bNaming.maxTitleChars) namingPatch.maxTitleChars = nNaming.maxTitleChars;
  if (nNaming.systemPrompt !== bNaming.systemPrompt) namingPatch.systemPrompt = nNaming.systemPrompt;
  if (nNaming.instanceId !== bNaming.instanceId || nNaming.model !== bNaming.model) {
    namingPatch.instanceId = nNaming.instanceId;
    namingPatch.model = nNaming.model;
  }
  if (Object.keys(namingPatch).length > 0) {
    patch.conversationNaming = namingPatch;
  }

  return patch;
}

function normalizeModelCatalog(response: unknown): InstanceModelsReadResult {
  const root = asRecord(response);
  // 按 6072e9be6 恢复（LP-0687）：旧位置 assets/harness/features/settings/conversation-naming.js:316；
  // 命名模型目录返回非数组 data 或存在 model 非字符串的条目时必须报错，不得静默回退为空数组误报无可用模型。
  if (!Array.isArray(root.data) || root.data.some(item => !item || typeof item !== "object" || typeof (item as Record<string, unknown>).model !== "string")) {
    throw new Error("命名模型目录返回无效。");
  }
  const catalogComplete = root.catalogComplete !== false;
  const data: InstanceModelCatalogItem[] = [];
  for (const item of root.data) {
    const rec = asRecord(item);
    const model = typeof rec.model === "string" ? rec.model.trim() : "";
    if (!model) continue;
    data.push({
      model,
      displayName: typeof rec.displayName === "string" ? rec.displayName : undefined,
      hiddenByInstance: typeof rec.hiddenByInstance === "boolean" ? rec.hiddenByInstance : undefined,
      supportedReasoningEfforts: Array.isArray(rec.supportedReasoningEfforts) ? (rec.supportedReasoningEfforts as ReasoningEffortInput[]) : undefined,
      defaultReasoningEffort: typeof rec.defaultReasoningEffort === "string" ? rec.defaultReasoningEffort : undefined,
      resolvedModel: typeof rec.resolvedModel === "string" ? rec.resolvedModel : undefined,
      equivalentModels: Array.isArray(rec.equivalentModels) ? rec.equivalentModels.filter((v): v is string => typeof v === "string") : undefined,
    });
  }
  return { data, catalogComplete, raw: root };
}

export function createSharedSettingsAdapter(client: SettingsHttpClient, options: { getScopeKey?: () => string } = {}): SharedSettingsAdapter {
  const getScopeKey = options.getScopeKey ?? (() => "default");
  let cachedScope = "";
  let namingCache: { value: ConversationNamingDefaultsResult; loadedAt: number } | null = null;
  let namingInflight: Promise<ConversationNamingDefaultsResult> | null = null;
  const modelsCache = new Map<string, { value: InstanceModelsReadResult; loadedAt: number }>();
  const modelsInflight = new Map<string, Promise<InstanceModelsReadResult>>();

  const ensureScope = () => {
    const scope = getScopeKey();
    if (scope !== cachedScope) {
      cachedScope = scope;
      namingCache = null;
      namingInflight = null;
      modelsCache.clear();
      modelsInflight.clear();
    }
    return scope;
  };

  return {
    readSharedSettings: async signal => {
      const response = await client.get("/api/settings/shared", { signal });
      return normalizeSharedSnapshot(response);
    },

    saveSharedSettings: async (input, signal) => {
      const response = await client.post(
        "/api/settings/shared",
        {
          operation: "save",
          patch: input.patch,
          expectedRevision: input.expectedRevision,
          base: input.base,
        },
        { signal },
      );
      return normalizeSharedSnapshot(response);
    },

    readConversationNamingDefaults: async (signal, reqOpts = {}) => {
      const scope = ensureScope();
      const force = Boolean(reqOpts.force);
      if (!force && namingCache && Date.now() - namingCache.loadedAt < CACHE_TTL_MS) {
        return namingCache.value;
      }
      if (!force && namingInflight) {
        return namingInflight;
      }
      const task = client
        .get("/api/settings/conversation-naming", {
          signal,
          resourcePriority: reqOpts.background ? "background" : "foreground",
        })
        .then(response => {
          const root = asRecord(response);
          const result: ConversationNamingDefaultsResult = {
            defaults: normalizeConversationNaming(root.defaults),
            status: root.status ?? null,
          };
          if (getScopeKey() === scope) {
            namingCache = { value: result, loadedAt: Date.now() };
          }
          return result;
        })
        .finally(() => {
          if (namingInflight === task) namingInflight = null;
        });
      namingInflight = task;
      return task;
    },

    readInstanceModels: async (input, signal) => {
      const scope = ensureScope();
      const force = Boolean(input.forceReload);
      const cacheKey = `${input.instanceId}::${input.backend}`;
      if (!force) {
        const cached = modelsCache.get(cacheKey);
        if (cached && Date.now() - cached.loadedAt < CACHE_TTL_MS) {
          return cached.value;
        }
        const inflight = modelsInflight.get(cacheKey);
        if (inflight) return inflight;
      }
      const task = client
        .post(
          "/api/read/models",
          {
            instanceId: input.instanceId,
            backend: input.backend,
            includeAvailable: input.includeAvailable !== false,
            ...(force ? { forceReload: true } : {}),
          },
          {
            signal,
            resourcePriority: input.background ? "background" : "foreground",
          },
        )
        .then(response => {
          const parsed = normalizeModelCatalog(response);
          if (getScopeKey() === scope && parsed.catalogComplete) {
            modelsCache.set(cacheKey, { value: parsed, loadedAt: Date.now() });
          }
          return parsed;
        })
        .finally(() => {
          if (modelsInflight.get(cacheKey) === task) modelsInflight.delete(cacheKey);
        });
      modelsInflight.set(cacheKey, task);
      return task;
    },

    clearCache: instanceId => {
      if (!instanceId) {
        namingCache = null;
        namingInflight = null;
        modelsCache.clear();
        modelsInflight.clear();
        return;
      }
      for (const key of [...modelsCache.keys()]) {
        if (key.startsWith(`${instanceId}::`)) modelsCache.delete(key);
      }
      for (const key of [...modelsInflight.keys()]) {
        if (key.startsWith(`${instanceId}::`)) modelsInflight.delete(key);
      }
    },
  };
}
