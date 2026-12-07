// 模型目录加载：按实例/协议读取模型目录并广播全部会话面板；选项状态在 options-state.js，当前选择在 model-choice.js，目录查询与 Fast 偏好在 model-catalog.js。

import { scheduleMessages, updateComposer } from "../../core/actions.js";
import {
  getAllRegisteredConversationPanes, notifyAllPanesModelsUpdated, notifySidePanesModelsUpdated,
  readMainComposerState, readMainSessionState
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
import { privateInputScope, syncAntigravityForkCapability } from "../session/capabilities.js";
import { activeInstanceId, sessionInstanceEnabled } from "../session/instances.js";
import {
  applyCachedModelCatalog, cacheDisplayData, hasPersistentModelCatalogReader,
  peekCachedModelCatalog, readCachedModelCatalog, rememberCachedModelCatalog
} from "../session/thread-cache.js";

export async function loadModels(force = false, { includeAvailable = false, syncFromComposer = false, background = false, allowStaleCache = false } = {}) {
  if (!sessionInstanceEnabled(activeInstanceId())) return [];
  const scope = privateInputScope(session);
  const context = modelContext(), contextKey = modelContextKey();
  const connectionGeneration = nativeConnectionVersion;
  const settingsVersion = modelSettingsVersion;
  const current = () => scope && privateInputScope(session) === scope
    && nativeConnectionVersion === connectionGeneration && modelContextKey() === contextKey
    && modelSettingsVersion === settingsVersion;
  const canReuseLoaded = () => !force && catalogUsable({ loadedAt: modelsLoadedAt })
    && (!includeAvailable || allowStaleCache || !catalogNeedsRefresh({ loadedAt: modelsLoadedAt }))
    && !(modelDefaults.fastModeAvailability?.available === null && Date.now() >= modelsRetryAt);
  // 用户要求（OPT-001）：新建会话等入口的模型选择优先同步命中已有内存目录，更新在后台静默完成，不闪加载占位也不卡住选择和发送。
  if (!force && !modelsLoadedAt && !modelsPromise && typeof peekCachedModelCatalog === "function") {
    const memoryCached = peekCachedModelCatalog(contextKey);
    if (memoryCached && current()) {
      applyCachedModelCatalog(memoryCached);
      const forkSynced = context.backend === "antigravity" && typeof syncAntigravityForkCapability === "function"
        && syncAntigravityForkCapability(context.instanceId, memoryCached.defaults?.nativeCapabilities?.fork);
      if (!syncFromComposer) {
        updateComposer();
        if (typeof notifyAllPanesModelsUpdated === "function") notifyAllPanesModelsUpdated();
        if (forkSynced && typeof scheduleMessages === "function") scheduleMessages();
      } else {
        if (typeof notifySidePanesModelsUpdated === "function") notifySidePanesModelsUpdated();
        if (forkSynced && typeof scheduleMessages === "function") scheduleMessages();
      }
    }
  }
  // 缓存只保存实例的完整目录；打开选择器复用新鲜目录，过期时才显式读取可用模型。
  if (canReuseLoaded()) {
    // 切会话 rebind 期间内存目录可能先于 thread 就绪加载，复用早退时补做一次 AGY 原生分支能力同步。
    const forkSynced = context.backend === "antigravity" && typeof syncAntigravityForkCapability === "function"
      && syncAntigravityForkCapability(context.instanceId, modelDefaults?.nativeCapabilities?.fork);
    if (forkSynced) {
      if (!syncFromComposer) updateComposer();
      if (typeof scheduleMessages === "function") scheduleMessages();
    }
    if (catalogNeedsRefresh({ loadedAt: modelsLoadedAt }) && Date.now() >= modelsRetryAt)
      void loadModels(true, { background: true }).catch(() => {});
    scheduleCatalogRefresh();
    return models;
  }
  let replacedRequest = null;
  if (modelsPromise) {
    if (modelsPromise.contextKey === contextKey && modelsPromise.scope === scope) {
      const upgradingForce = force && !modelsPromise.force;
      const upgradingToNewChat = !context.threadId && !!modelsPromise.threadId;
      if (!upgradingForce && !upgradingToNewChat) {
        if (!includeAvailable || modelsPromise.includeAvailable) return modelsPromise;
        // 自动历史读取尚未结束时补读完整目录；切换实例后不能替另一环境发起探测。
        await modelsPromise.catch(() => {});
        return current() ? loadModels(force, { includeAvailable: true, allowStaleCache }) : [];
      }
      // 强制刷新（保存设置/手动刷新）或从历史会话切入新建会话时，不能被在途的非强刷/历史请求吞掉；
      // 立即中止旧请求、记录显式替代链（replacedBy）并保留 includeAvailable 并集后重发。
      replacedRequest = modelsPromise;
      includeAvailable = includeAvailable || modelsPromise.includeAvailable === true;
      modelsPromise.controller?.abort();
      setModelsPromise(null);
    } else {
      modelsPromise.controller?.abort();
      setModelsPromise(null);
    }
  }
  // 同步登记 modelsPromise 后再异步查持久化缓存与请求网络：
  // 避免在 await readCachedModelCatalog 期间 modelsPromise 为空导致按钮先渲染“模型信息暂不可用”，
  // 以及缓存未命中转入网络请求时因未重绘而长时间停在“模型信息暂不可用”。
  const controller = typeof AbortController === "function" ? new AbortController() : null;
  let triggerBackgroundRefresh = false;
  const request = (async () => {
    if (!force && !modelsLoadedAt && typeof readCachedModelCatalog === "function"
        && (typeof hasPersistentModelCatalogReader !== "function" || hasPersistentModelCatalogReader(scope))) {
      const cached = await readCachedModelCatalog(contextKey);
      if (controller?.signal?.aborted || !current()) return [];
      if (cached && !modelsLoadedAt) {
        applyCachedModelCatalog(cached);
        if (context.backend === "antigravity" && typeof syncAntigravityForkCapability === "function"
            && syncAntigravityForkCapability(context.instanceId, cached.defaults?.nativeCapabilities?.fork)
            && typeof scheduleMessages === "function") {
          scheduleMessages();
        }
        if (canReuseLoaded()) {
          triggerBackgroundRefresh = catalogNeedsRefresh({ loadedAt: modelsLoadedAt }) && Date.now() >= modelsRetryAt;
          return models;
        }
        // 目录已超过新鲜度且本次显式要求刷新（例如打开菜单 includeAvailable:true）：先展示已恢复目录，再继续后台核对。
        updateComposer();
        if (typeof notifyAllPanesModelsUpdated === "function") notifyAllPanesModelsUpdated();
      }
    }
    const result = await api("/api/read/models", { ...context, forceReload: force, includeAvailable }, undefined, controller?.signal);
    if (controller?.signal?.aborted || !current()) return [];
    if (!Array.isArray(result.data) || !result.data.every(model => model && typeof model.model === "string"
        && (model.hiddenByInstance == null || typeof model.hiddenByInstance === "boolean")
        && (model.supportedReasoningEfforts == null || Array.isArray(model.supportedReasoningEfforts))))
      throw new Error("模型列表返回格式无效");
    // 历史当前模型属于会话展示，不是可用模型目录；不能缓存它或覆盖实例的全局默认值。
    if (result.catalogComplete === false) {
      // 仅对同场景未完整回包设退避；若历史请求在途期间已切入新建会话，不能阻断新建入口立即拉取完整目录。
      if (!context.threadId || !(typeof readMainSessionState === "function" && readMainSessionState().creating)) {
        setModelsRetryAt(Date.now() + catalogRetryMs);
      }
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
    if (context.backend === "antigravity" && typeof syncAntigravityForkCapability === "function"
        && syncAntigravityForkCapability(context.instanceId, result.nativeCapabilities?.fork)
        && typeof scheduleMessages === "function") {
      scheduleMessages();
    }
    setModelsLoadedAt(Date.now());
    setModelsRetryAt(result.fastModeAvailability?.available === null ? modelsLoadedAt + catalogRetryMs : 0);
    setModelLoadError("");
    const snapshot = { version: modelCatalogCacheVersion, models, defaults: modelDefaults, loadedAt: modelsLoadedAt };
    if (typeof rememberCachedModelCatalog === "function") {
      rememberCachedModelCatalog(contextKey, snapshot, { maxAge: catalogFallbackMs });
    } else {
      cacheDisplayData("models", contextKey === "codex" ? "global" : contextKey, snapshot, { maxAge: catalogFallbackMs });
    }
    return models;
  })();
  request.force = force;
  request.includeAvailable = includeAvailable;
  request.threadId = context.threadId || "";
  request.background = background;
  request.contextKey = contextKey;
  request.scope = scope;
  request.controller = controller;
  if (replacedRequest) replacedRequest.replacedBy = request;
  setModelsPromise(request);
  if (!syncFromComposer && !modelsLoadedAt) updateComposer();
  const followReplacement = prev => {
    const next = prev?.replacedBy || (modelsPromise && modelsPromise !== prev ? modelsPromise : null);
    return next && next.contextKey === contextKey && next.scope === scope && current() ? next : null;
  };
  let loaded = [], replacement = null;
  try {
    loaded = await request;
    // 若在 readCachedModelCatalog 或未抛 AbortError 的在途读取中被同上下文强刷/新建升级中止，记录替代请求并在 try/catch 外跟随完成。
    if (controller?.signal?.aborted) replacement = followReplacement(request);
  }
  catch (error) {
    if (controller?.signal?.aborted || error?.name === "AbortError") {
      // 同上下文被强刷或历史切新建升级中止时，记录替代请求并在 try/catch 外跟随完成，避免替代请求的真实异常被当前 catch 误按旧 abort 吞掉。
      replacement = followReplacement(request);
      if (!replacement) return [];
    } else {
      if (current()) {
        const staleHistoryInNewChat = !!context.threadId
          && typeof readMainSessionState === "function" && readMainSessionState().creating;
        if (!staleHistoryInNewChat) {
          setModelsRetryAt(Date.now() + catalogRetryMs);
          // 用户要求（OPT-001）：已有可用目录时后台静默核对失败不清空、不报错，不污染按钮提示。
          if (!(background && modelsLoadedAt > 0)) setModelLoadError(error.message);
        }
      }
      throw error;
    }
  }
  finally {
    if (modelsPromise === request) {
      setModelsPromise(null);
      updateComposer();
      // 展示偏好刷新后通知所有已挂载面板，即使完整目录暂未返回也不能让已打开的模型菜单残留旧条目。
      if (typeof notifyAllPanesModelsUpdated === "function") notifyAllPanesModelsUpdated();
      if (triggerBackgroundRefresh && current()) void loadModels(true, { background: true }).catch(() => {});
      scheduleCatalogRefresh();
    }
  }
  while (replacement) {
    const target = replacement;
    replacement = null;
    try {
      loaded = await target;
      if (target.controller?.signal?.aborted) replacement = followReplacement(target);
    } catch (error) {
      if (target.controller?.signal?.aborted || error?.name === "AbortError") {
        replacement = followReplacement(target);
        if (!replacement) return [];
        continue;
      }
      throw error;
    }
  }
  return loaded;
}
