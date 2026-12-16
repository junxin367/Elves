// 统一设置中心后端 API 适配器薄聚合重导出与兼容入口：
// - 保持原 createDefaultSettingsApiAdapter / SettingsApiAdapter 全部签名与行为 100% 兼容；
// - 同时完整重导出 ./adapter/* 新底座模块并提供 createWorkspaceSettingsAdapters 聚合工厂。

import { type SettingsConfigAdapter, clearInstructionDraftsForScope, createSettingsConfigAdapter } from "./adapter/configAdapter";
import {
  type DeleteMcpInput,
  type ExtensionAdapter,
  type McpMatrixResponse,
  type SkillDetailResponse,
  type SkillsMatrixResponse,
  type ToggleMcpInput,
  type ToggleSkillInput,
  type UpsertMcpInput,
  createExtensionAdapter,
} from "./adapter/extensionAdapter";
import { type CreateSettingsHttpClientOptions, type SettingsHttpClient, type SettingsHttpRequestFn, createSettingsHttpClient } from "./adapter/httpClient";
import {
  type EnvironmentsReadResult,
  type InstanceCacheOwnerContext,
  type InstanceDisplayPreferences,
  type InstanceSettingsAdapter,
  createInstanceSettingsAdapter,
} from "./adapter/instanceAdapter";
import {
  type ConversationNamingDefaultsResult,
  type SaveSharedSettingsInput,
  type SharedSettingsAdapter,
  type SharedSettingsSnapshotResult,
  createSharedSettingsAdapter,
} from "./adapter/sharedAdapter";
import type { SettingsRuntimeBridge } from "./runtimeBridge";

export * from "./adapter/httpClient";
export * from "./adapter/sharedAdapter";
export * from "./adapter/instanceAdapter";
export * from "./adapter/configAdapter";
export * from "./adapter/extensionAdapter";

export interface SettingsApiAdapter {
  readSharedSettings: (signal?: AbortSignal) => Promise<SharedSettingsSnapshotResult>;
  saveSharedSettings: (input: SaveSharedSettingsInput, signal?: AbortSignal) => Promise<SharedSettingsSnapshotResult>;
  readConversationNamingDefaults: (signal?: AbortSignal) => Promise<ConversationNamingDefaultsResult>;
  readEnvironments: (force?: boolean, signal?: AbortSignal, displayPrefs?: InstanceDisplayPreferences) => Promise<EnvironmentsReadResult>;
  readMcpMatrix: (force?: boolean, signal?: AbortSignal) => Promise<McpMatrixResponse>;
  toggleMcp: (input: ToggleMcpInput, signal?: AbortSignal) => Promise<McpMatrixResponse>;
  upsertMcp: (input: UpsertMcpInput, signal?: AbortSignal) => Promise<McpMatrixResponse>;
  deleteMcp: (input: DeleteMcpInput, signal?: AbortSignal) => Promise<McpMatrixResponse>;
  readSkillsMatrix: (force?: boolean, signal?: AbortSignal) => Promise<SkillsMatrixResponse>;
  toggleSkill: (input: ToggleSkillInput, signal?: AbortSignal) => Promise<SkillsMatrixResponse>;
  readSkillDetail: (id: string, signal?: AbortSignal) => Promise<SkillDetailResponse>;
}

export interface CreateDefaultSettingsApiAdapterOptions {
  bridge?: Pick<SettingsRuntimeBridge, "request">;
  request?: SettingsHttpRequestFn;
  fetchImpl?: typeof fetch;
}

export interface CreateWorkspaceSettingsAdaptersOptions extends CreateSettingsHttpClientOptions {
  /** 供缓存与草稿按授权/服务作用域隔离的上下文（默认从 runtimeBridge 提取）。 */
  runtimeBridge?: SettingsRuntimeBridge;
  instanceCacheContext?: InstanceCacheOwnerContext;
  getScopeKey?: () => string;
}

export interface WorkspaceSettingsAdapters {
  readonly httpClient: SettingsHttpClient;
  readonly shared: SharedSettingsAdapter;
  readonly instance: InstanceSettingsAdapter;
  readonly config: SettingsConfigAdapter;
  readonly extension: ExtensionAdapter;
  /** 清除本次授权作用域下的全部热缓存与跨切页草稿（切换授权或退出登录时调用）。 */
  readonly clearAllCaches: () => void;
}

/**
 * 组装 Stage 2 全量设置与外观子页所需的模块化适配器套件：
 * 共享同一底层 SettingsHttpClient（优先走 bridge.request -> request -> fetch），
 * 并按统一 scopeKey 隔离实例/扩展热缓存、7 天只读快照与自定义指令草稿。
 */
export function createWorkspaceSettingsAdapters(options: CreateWorkspaceSettingsAdaptersOptions = {}): WorkspaceSettingsAdapters {
  const bridge = options.runtimeBridge;
  const httpClient = createSettingsHttpClient({
    bridge: options.bridge ?? bridge,
    request: options.request,
    fetchImpl: options.fetchImpl,
  });
  const getScopeKey = options.getScopeKey ?? (() => bridge?.platform.authorizationScope() || "default");
  const instanceCtx: InstanceCacheOwnerContext = {
    getScope: getScopeKey,
    getEpoch: () => bridge?.sharedSettings.getSnapshot().epoch ?? "",
    getNativeConnectionVersion: () => bridge?.platform.nativeConnectionVersion?.() ?? 0,
    getReadOnly: () => bridge?.platform.readOnly() ?? false,
    readCache: bridge?.readCache,
    ...options.instanceCacheContext,
  };

  const shared = createSharedSettingsAdapter(httpClient, { getScopeKey });
  const instance = createInstanceSettingsAdapter(httpClient, instanceCtx);
  const config = createSettingsConfigAdapter(httpClient, { getScopeKey });
  const extension = createExtensionAdapter(httpClient, { getScopeKey });

  return {
    httpClient,
    shared,
    instance,
    config,
    extension,
    clearAllCaches: () => {
      instance.clearAllCaches();
      extension.clearMcpCache();
      extension.clearSkillsCache();
      config.clearCache();
      clearInstructionDraftsForScope(getScopeKey());
    },
  };
}

/**
 * 兼容旧入口：创建标准设置中心同源 HTTP 适配器（保持既有 SettingsApiAdapter 签名与行为不变）。
 */
export function createDefaultSettingsApiAdapter(options: CreateDefaultSettingsApiAdapterOptions = {}): SettingsApiAdapter {
  const httpClient = createSettingsHttpClient({
    bridge: options.bridge,
    request: options.request,
    fetchImpl: options.fetchImpl,
  });
  const shared = createSharedSettingsAdapter(httpClient);
  const instance = createInstanceSettingsAdapter(httpClient);
  const extension = createExtensionAdapter(httpClient);

  return {
    readSharedSettings: signal => shared.readSharedSettings(signal),
    saveSharedSettings: (input, signal) => shared.saveSharedSettings(input, signal),
    readConversationNamingDefaults: signal => shared.readConversationNamingDefaults(signal),
    readEnvironments: (force = false, signal, displayPrefs) => instance.readEnvironments(force, signal, displayPrefs),
    readMcpMatrix: (force = false, signal) => extension.readMcpMatrix(force, signal),
    toggleMcp: (input, signal) => extension.toggleMcp(input, signal),
    upsertMcp: (input, signal) => extension.upsertMcp(input, signal),
    deleteMcp: (input, signal) => extension.deleteMcp(input, signal),
    readSkillsMatrix: (force = false, signal) => extension.readSkillsMatrix(force, signal),
    toggleSkill: (input, signal) => extension.toggleSkill(input, signal),
    readSkillDetail: (id, signal) => extension.readSkillDetail(id, signal),
  };
}
