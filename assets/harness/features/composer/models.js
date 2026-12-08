// 模型目录加载：按实例/协议读取模型目录并广播全部会话面板；选项状态在 options-state.js，当前选择在 model-choice.js，目录查询与 Fast 偏好在 model-catalog.js。

import { scheduleMessages, updateComposer } from "../../core/actions.js";
import {
  getAllRegisteredConversationPanes, notifyAllPanesModelsUpdated, notifySidePanesModelsUpdated,
  readMainComposerState, readMainSessionState
} from "../../core/pane-registry.js";
import { nativeConnectionVersion, session } from "../../core/state.js";
import { api } from "../api.js";
import { awaitCatalogReplacement } from "./catalog-resource.js";
import { modelContext, modelContextKey } from "./model-catalog.js";
import {
  ensureModelCatalogEntry, modelCatalogCacheVersion, modelDefaults, modelSettingsVersion, models, modelsLoadedAt,
  modelsPromise, modelsRetryAt, setModelDefaults, setModelLoadError, setModels, setModelsLoadedAt, setModelsPromise,
  setModelsRetryAt, setSelectedEffort, syncMainModelCatalogMirror
} from "./options-state.js";
import { catalogFallbackMs, catalogNeedsRefresh, catalogRetryMs, catalogUsable } from "./skill-catalog.js";
import { scheduleCatalogRefresh } from "./skills.js";
import {
  privateInputScope, syncAntigravityForkCapability, syncAntigravitySideCapability
} from "../session/capabilities.js";
import { activeInstanceId, sessionInstanceEnabled } from "../session/instances.js";
import {
  applyCachedModelCatalog, cacheDisplayData, hasPersistentModelCatalogReader,
  peekCachedModelCatalog, readCachedModelCatalog, rememberCachedModelCatalog
} from "../session/thread-cache.js";

export async function loadModels(force = false, { includeAvailable = false, syncFromComposer = false, background = false, allowStaleCache = false, context: overrideContext = null } = {}) {
  // 跨实例侧边面板独立加载模型目录：当显式传入 overrideContext 且目标实例与主面板当前实例不同时，
  // 写入按 contextKey 隔离的注册表条目而不覆写主面板全局 models/modelDefaults，消除主侧双开模型与 Fast 状态串用。
  if (overrideContext && typeof overrideContext === "object" && typeof ensureModelCatalogEntry === "function") {
    const targetInstanceId = overrideContext.instanceId || activeInstanceId();
    const targetKey = modelContextKey(targetInstanceId);
    if (targetKey !== modelContextKey()) {
      if (!sessionInstanceEnabled(targetInstanceId)) return [];
      const scope = privateInputScope(session);
      const ctx = modelContext({ ...overrideContext, instanceId: targetInstanceId });
      const connectionGeneration = nativeConnectionVersion;
      const settingsVersion = modelSettingsVersion;
      const entry = ensureModelCatalogEntry(targetKey);
      const entryStillValid = () => !!scope && privateInputScope(session) === scope
        && nativeConnectionVersion === connectionGeneration && modelSettingsVersion === settingsVersion;
      const syncEntryForkCap = nativeCaps => {
        if (ctx.backend !== "antigravity" || !nativeCaps) return false;
        const forkSynced = typeof syncAntigravityForkCapability === "function"
          && syncAntigravityForkCapability(ctx.instanceId, nativeCaps.fork) === true;
        const sideSynced = typeof syncAntigravitySideCapability === "function"
          && syncAntigravitySideCapability(ctx.instanceId, nativeCaps.side) === true;
        return forkSynced || sideSynced;
      };
      const entryCanReuse = () => !force && catalogUsable({ loadedAt: entry.loadedAt })
        && (!includeAvailable || allowStaleCache || !catalogNeedsRefresh({ loadedAt: entry.loadedAt }))
        && !(entry.defaults?.fastModeAvailability?.available === null && Date.now() >= entry.retryAt);
      if (!force && !entry.loadedAt && !entry.promise && typeof peekCachedModelCatalog === "function") {
        const memoryCached = peekCachedModelCatalog(targetKey);
        if (memoryCached && entryStillValid()) {
          entry.models = Array.isArray(memoryCached.models) ? memoryCached.models : [];
          entry.defaults = memoryCached.defaults || { model: "", reasoningEffort: "" };
          entry.loadedAt = Number(memoryCached.loadedAt) || 0;
          entry.error = "";
          syncEntryForkCap(entry.defaults?.nativeCapabilities);
          if (typeof notifySidePanesModelsUpdated === "function") notifySidePanesModelsUpdated();
        }
      }
      if (entryCanReuse()) {
        if (catalogNeedsRefresh({ loadedAt: entry.loadedAt }) && Date.now() >= entry.retryAt) {
          void loadModels(true, { background: true, context: overrideContext }).catch(() => {});
        }
        return entry.models;
      }
      const followSideReplacement = prev => {
        const next = prev?.replacedBy || (entry.promise && entry.promise !== prev ? entry.promise : null);
        return next && next.scope === scope && entryStillValid() ? next : null;
      };
      let sideReplacedRequest = null;
      if (entry.promise) {
        if (entry.promise.scope === scope) {
          if (!force || entry.promise.force) {
            if (!includeAvailable || entry.promise.includeAvailable) {
              return awaitCatalogReplacement(entry.promise, {
                isCurrent: entryStillValid,
                getLatest: followSideReplacement,
                fallbackValue: []
              });
            }
            await entry.promise.catch(() => {});
            return entryStillValid() ? loadModels(force, { includeAvailable: true, allowStaleCache, context: overrideContext }) : [];
          }
          sideReplacedRequest = entry.promise;
          includeAvailable = includeAvailable || entry.promise.includeAvailable === true;
          entry.promise.controller?.abort?.();
          entry.promise = null;
        } else {
          entry.promise.controller?.abort?.();
          entry.promise = null;
        }
      }
      const controller = typeof AbortController === "function" ? new AbortController() : null;
      let triggerBg = false;
      const sideRequest = (async () => {
        if (!force && !entry.loadedAt && typeof readCachedModelCatalog === "function"
            && (typeof hasPersistentModelCatalogReader !== "function" || hasPersistentModelCatalogReader(scope))) {
          const cached = await readCachedModelCatalog(targetKey);
          if (controller?.signal?.aborted || !entryStillValid() || entry.promise !== sideRequest) return [];
          if (cached && !entry.loadedAt) {
            entry.models = Array.isArray(cached.models) ? cached.models : [];
            entry.defaults = cached.defaults || { model: "", reasoningEffort: "" };
            entry.loadedAt = Number(cached.loadedAt) || 0;
            entry.error = "";
            syncEntryForkCap(entry.defaults?.nativeCapabilities);
            if (entryCanReuse()) {
              triggerBg = catalogNeedsRefresh({ loadedAt: entry.loadedAt }) && Date.now() >= entry.retryAt;
              return entry.models;
            }
            if (typeof notifySidePanesModelsUpdated === "function") notifySidePanesModelsUpdated();
          }
        }
        const result = await api("/api/read/models", { ...ctx, forceReload: force, includeAvailable }, undefined, controller?.signal);
        if (controller?.signal?.aborted || !entryStillValid() || entry.promise !== sideRequest) return [];
        if (!Array.isArray(result.data) || !result.data.every(model => model && typeof model.model === "string"
            && (model.hiddenByInstance == null || typeof model.hiddenByInstance === "boolean")
            && (model.supportedReasoningEfforts == null || Array.isArray(model.supportedReasoningEfforts)))) {
          throw new Error("模型列表返回格式无效");
        }
        if (result.catalogComplete === false) {
          entry.retryAt = Date.now() + catalogRetryMs;
          return entry.models;
        }
        const nextModels = result.data.map(model => ({
          ...model,
          supportedReasoningEfforts: (model.supportedReasoningEfforts || [])
            .filter(effort => result.ultraReasoningEnabled !== false || effort.reasoningEffort !== "ultra")
        }));
        if (ctx.backend !== "claude" && result.ultraReasoningEnabled === false && typeof getAllRegisteredConversationPanes === "function") {
          for (const pane of getAllRegisteredConversationPanes()) {
            if (pane?.composer?.state?.selectedEffort === "ultra" && pane.backend !== "claude") {
              pane.composer.state.selectedEffort = "";
            }
          }
        }
        const nextDefaults = {
          model: result.defaultModel || "",
          reasoningEffort: result.defaultReasoningEffort || "",
          nativeCapabilities: result.nativeCapabilities,
          fastModeAvailability: result.fastModeAvailability,
          fastModelAliases: result.fastModelAliases,
          fastModeOwner: JSON.stringify([scope, ctx.instanceId, connectionGeneration])
        };
        const loadedAt = Date.now();
        entry.models = nextModels;
        entry.defaults = nextDefaults;
        entry.loadedAt = loadedAt;
        entry.retryAt = result.fastModeAvailability?.available === null ? loadedAt + catalogRetryMs : 0;
        entry.error = "";
        syncEntryForkCap(result.nativeCapabilities);
        // 若加载期间主面板已切至同一实例且没有更晚的在途强刷/更新结果，顺带同步主面板镜像以保持一致。
        if (modelContextKey() === targetKey && !modelsPromise && loadedAt >= modelsLoadedAt) {
          setModels(nextModels);
          setModelDefaults(nextDefaults);
          setModelsLoadedAt(loadedAt);
          setModelsRetryAt(entry.retryAt);
          setModelLoadError("");
        }
        const snapshot = { version: modelCatalogCacheVersion, models: nextModels, defaults: nextDefaults, loadedAt };
        if (typeof rememberCachedModelCatalog === "function") {
          rememberCachedModelCatalog(targetKey, snapshot, { maxAge: catalogFallbackMs });
        } else {
          cacheDisplayData("models", targetKey === "codex" ? "global" : targetKey, snapshot, { maxAge: catalogFallbackMs });
        }
        return entry.models;
      })();
      sideRequest.force = force;
      sideRequest.includeAvailable = includeAvailable;
      sideRequest.scope = scope;
      sideRequest.controller = controller;
      if (sideReplacedRequest) sideReplacedRequest.replacedBy = sideRequest;
      entry.promise = sideRequest;
      let sideLoaded = [], sideReplacement = null;
      try {
        sideLoaded = await sideRequest;
        if (controller?.signal?.aborted) sideReplacement = followSideReplacement(sideRequest);
      } catch (error) {
        if (controller?.signal?.aborted || error?.name === "AbortError") {
          sideReplacement = followSideReplacement(sideRequest);
          if (!sideReplacement) return [];
        } else {
          if (entryStillValid() && entry.promise === sideRequest) {
            entry.retryAt = Date.now() + catalogRetryMs;
            if (!(background && entry.loadedAt > 0)) entry.error = error.message;
          }
          throw error;
        }
      } finally {
        if (entry.promise === sideRequest) {
          entry.promise = null;
          if (typeof notifySidePanesModelsUpdated === "function") notifySidePanesModelsUpdated();
          if (modelContextKey() === targetKey) updateComposer();
          if (triggerBg && entryStillValid()) void loadModels(true, { background: true, context: overrideContext }).catch(() => {});
        }
      }
      if (sideReplacement) {
        return awaitCatalogReplacement(sideReplacement, {
          isCurrent: entryStillValid,
          getLatest: followSideReplacement,
          fallbackValue: []
        });
      }
      return sideLoaded;
    }
  }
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
  const syncModelsForkCapability = nativeCaps => {
    if (context.backend !== "antigravity" || !nativeCaps) return false;
    const forkSynced = typeof syncAntigravityForkCapability === "function"
      && syncAntigravityForkCapability(context.instanceId, nativeCaps.fork) === true;
    const sideSynced = typeof syncAntigravitySideCapability === "function"
      && syncAntigravitySideCapability(context.instanceId, nativeCaps.side) === true;
    return forkSynced || sideSynced;
  };
  const followReplacement = prev => {
    const next = prev?.replacedBy || (modelsPromise && modelsPromise !== prev ? modelsPromise : null);
    return next && next.contextKey === contextKey && next.scope === scope && current() ? next : null;
  };
  // 用户要求（OPT-001）：新建会话等入口的模型选择优先同步命中已有内存目录，更新在后台静默完成，不闪加载占位也不卡住选择和发送。
  if (!force && !modelsLoadedAt && !modelsPromise && typeof peekCachedModelCatalog === "function") {
    const memoryCached = peekCachedModelCatalog(contextKey);
    if (memoryCached && current()) {
      applyCachedModelCatalog(memoryCached);
      const forkSynced = syncModelsForkCapability(memoryCached.defaults?.nativeCapabilities);
      if (!syncFromComposer) {
        updateComposer();
        if (typeof notifyAllPanesModelsUpdated === "function") notifyAllPanesModelsUpdated();
      } else if (typeof notifySidePanesModelsUpdated === "function") {
        notifySidePanesModelsUpdated();
      }
      if (forkSynced && typeof scheduleMessages === "function") scheduleMessages();
    }
  }
  // 缓存只保存实例的完整目录；打开选择器复用新鲜目录，过期时才显式读取可用模型。
  if (canReuseLoaded()) {
    // 切会话 rebind 期间内存目录可能先于 thread 就绪加载，复用早退时补做一次 AGY 原生分支能力同步。
    if (syncModelsForkCapability(modelDefaults?.nativeCapabilities)) {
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
        if (!includeAvailable || modelsPromise.includeAvailable) {
          return awaitCatalogReplacement(modelsPromise, {
            isCurrent: current,
            getLatest: followReplacement,
            fallbackValue: []
          });
        }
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
        if (syncModelsForkCapability(cached.defaults?.nativeCapabilities)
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
    if (syncModelsForkCapability(result.nativeCapabilities)
        && typeof scheduleMessages === "function") {
      scheduleMessages();
    }
    setModelsLoadedAt(Date.now());
    setModelsRetryAt(result.fastModeAvailability?.available === null ? modelsLoadedAt + catalogRetryMs : 0);
    setModelLoadError("");
    if (typeof syncMainModelCatalogMirror === "function") syncMainModelCatalogMirror(contextKey);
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
  if (replacement) {
    return awaitCatalogReplacement(replacement, {
      isCurrent: current,
      getLatest: followReplacement,
      fallbackValue: []
    });
  }
  return loaded;
}
