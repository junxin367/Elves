// 模型目录加载：按实例/协议读取模型目录并广播全部会话面板；选项状态在 options-state.js，当前选择在 model-choice.js，目录查询与 Fast 偏好在 model-catalog.js。

import { updateComposer } from "../../core/actions.js";
import {
  getAllRegisteredConversationPanes, notifyAllPanesModelsUpdated, readMainComposerState
} from "../../core/pane-registry.js";
import { nativeConnectionVersion, session } from "../../core/state.js";
import { api } from "../api.js";
import { modelContext, modelContextKey } from "./model-catalog.js";
import {
  modelCatalogCacheVersion, modelDefaults, modelSettingsVersion, models, modelsLoadedAt, modelsPromise, modelsRetryAt,
  setModelDefaults, setModelLoadError, setModels, setModelsLoadedAt, setModelsPromise,
  setModelsRetryAt, setSelectedEffort
} from "./options-state.js";
import { catalogFallbackMs, catalogNeedsRefresh, catalogRetryMs, catalogUsable } from "./skill-catalog.js";
import { scheduleCatalogRefresh } from "./skills.js";
import { privateInputScope } from "../session/capabilities.js";
import { activeInstanceId, sessionInstanceEnabled } from "../session/instances.js";
import { applyCachedModelCatalog, cacheDisplayData, readCachedModelCatalog } from "../session/thread-cache.js";

export async function loadModels(force = false, { includeAvailable = false } = {}) {
  if (!sessionInstanceEnabled(activeInstanceId())) return [];
  const scope = privateInputScope(session);
  const context = modelContext(), contextKey = modelContextKey();
  const connectionGeneration = nativeConnectionVersion;
  const settingsVersion = modelSettingsVersion;
  const current = () => scope && privateInputScope(session) === scope
    && nativeConnectionVersion === connectionGeneration && modelContextKey() === contextKey
    && modelSettingsVersion === settingsVersion;
  // 用户要求（OPT-001）：新建会话等入口的模型选择优先读取已有数据，更新在后台静默完成，不能因加载把选择和发送卡住。
  // 本视图还没有目录（切换实例后被清空、重启后首次使用非 Codex 实例）时，先恢复该实例上次成功保存的完整目录，
  // 接着走下面原有的新鲜度判断：目录仍新鲜就不再请求；已过期则只在后台刷新，期间选择器与发送不受阻。
  // 恢复前后都必须确认仍是同一授权、实例与设置版本；已被设置变更作废的缓存在读取侧已被删除。
  // 没有缓存（首次使用该实例）仍须等待网络，这是必要的加载，不属于本次放宽范围。
  if (!force && !modelsLoadedAt && !modelsPromise) {
    const cached = await readCachedModelCatalog(contextKey);
    if (cached && current() && !modelsLoadedAt && !modelsPromise) {
      applyCachedModelCatalog(cached);
      updateComposer();
      if (typeof notifyAllPanesModelsUpdated === "function") notifyAllPanesModelsUpdated();
    }
  }
  // 缓存只保存实例的完整目录；打开选择器复用新鲜目录，过期时才显式读取可用模型。
  if (!force && catalogUsable({ loadedAt: modelsLoadedAt })
      && (!includeAvailable || !catalogNeedsRefresh({ loadedAt: modelsLoadedAt }))
      && !(modelDefaults.fastModeAvailability?.available === null && Date.now() >= modelsRetryAt)) {
    if (catalogNeedsRefresh({ loadedAt: modelsLoadedAt }) && Date.now() >= modelsRetryAt)
      void loadModels(true).catch(() => {});
    scheduleCatalogRefresh();
    return models;
  }
  if (modelsPromise) {
    if (modelsPromise.contextKey === contextKey && modelsPromise.scope === scope) {
      if (!includeAvailable || modelsPromise.includeAvailable) return modelsPromise;
      // 自动历史读取尚未结束时补读完整目录；切换实例后不能替另一环境发起探测。
      await modelsPromise.catch(() => {});
      return current() ? loadModels(force, { includeAvailable: true }) : [];
    }
    modelsPromise.controller?.abort();
    setModelsPromise(null);
  }
  const controller = typeof AbortController === "function" ? new AbortController() : null;
  const request = (async () => {
    const result = await api("/api/read/models", { ...context, forceReload: force, includeAvailable }, undefined, controller?.signal);
    if (controller?.signal?.aborted || !current()) return [];
    if (!Array.isArray(result.data) || !result.data.every(model => model && typeof model.model === "string"
        && (model.hiddenByInstance == null || typeof model.hiddenByInstance === "boolean")
        && (model.supportedReasoningEfforts == null || Array.isArray(model.supportedReasoningEfforts))))
      throw new Error("模型列表返回格式无效");
    // 历史当前模型属于会话展示，不是可用模型目录；不能缓存它或覆盖实例的全局默认值。
    if (result.catalogComplete === false) {
      setModelsRetryAt(Date.now() + catalogRetryMs);
      return models;
    }
    // 用户要求由独立服务按实例决定 Ultra 可见性；网页不能绕过服务返回的关闭状态。
    const nextModels = result.data.map(model => ({
      ...model,
      supportedReasoningEfforts: (model.supportedReasoningEfforts || [])
        .filter(effort => result.ultraReasoningEnabled !== false || effort.reasoningEffort !== "ultra")
    }));
    // 其他客户端关闭 Ultra 后也清理所有已挂载面板（主会话与侧边会话）的未提交选择；历史会话中的原生等级仍按原快照展示。
    if (context.backend !== "claude" && result.ultraReasoningEnabled === false) {
      if (readMainComposerState().selectedEffort === "ultra") setSelectedEffort("");
      if (typeof getAllRegisteredConversationPanes === "function") {
        for (const pane of getAllRegisteredConversationPanes()) {
          if (pane?.composer?.state?.selectedEffort === "ultra" && pane.backend !== "claude") {
            pane.composer.state.selectedEffort = "";
          }
        }
      }
    }
    setModels(nextModels);
    setModelDefaults({
      model: result.defaultModel || "", reasoningEffort: result.defaultReasoningEffort || "",
      nativeCapabilities: result.nativeCapabilities,
      // 模型能力、实例限制共用同一目录及刷新周期；身份标记防止旧授权或运行方式的展示结果串用。
      fastModeAvailability: result.fastModeAvailability, fastModelAliases: result.fastModelAliases,
      fastModeOwner: JSON.stringify([scope, context.instanceId, connectionGeneration])
    });
    setModelsLoadedAt(Date.now());
    setModelsRetryAt(result.fastModeAvailability?.available === null ? modelsLoadedAt + catalogRetryMs : 0);
    setModelLoadError("");
    cacheDisplayData("models", contextKey === "codex" ? "global" : contextKey,
      { version: modelCatalogCacheVersion, models, defaults: modelDefaults, loadedAt: modelsLoadedAt },
      { maxAge: catalogFallbackMs });
    return models;
  })();
  request.includeAvailable = includeAvailable;
  request.contextKey = contextKey;
  request.scope = scope;
  request.controller = controller;
  setModelsPromise(request);
  try { return await request; }
  catch (error) {
    if (controller?.signal?.aborted || error?.name === "AbortError") return [];
    if (current()) { setModelsRetryAt(Date.now() + catalogRetryMs); setModelLoadError(error.message); }
    throw error;
  }
  finally {
    if (modelsPromise === request) {
      setModelsPromise(null);
      updateComposer();
      // 展示偏好刷新后通知所有已挂载面板，即使完整目录暂未返回也不能让已打开的模型菜单残留旧条目。
      if (typeof notifyAllPanesModelsUpdated === "function") notifyAllPanesModelsUpdated();
      scheduleCatalogRefresh();
    }
  }
}
