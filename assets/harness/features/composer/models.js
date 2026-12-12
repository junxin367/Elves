// 模型目录加载（单一路径架构）：
// 所有主面板与侧边面板统一按实例 contextKey 读写权威运行态槽位（modelCatalogByKey），
// 并在命中当前主面板实例（modelsScope）时单向投影到主面板全局镜像，彻底消除主/侧双分支漂移与跨面板误杀。

import { scheduleMessages, updateComposer } from "../../core/actions.js";
import {
  getAllRegisteredConversationPanes, notifyAllPanesModelsUpdated, notifySidePanesModelsUpdated,
  readMainComposerState, readMainSessionState
} from "../../core/pane-registry.js";
import { getNativeConnectionVersion, session } from "../../core/state.js";
import { api } from "../api.js";
import { awaitCatalogReplacement } from "./catalog-resource.js";
import { modelContext, modelContextKey } from "./model-catalog.js";
import {
  ensureModelCatalogEntry, getModelSettingsVersion, modelCatalogByKey, modelCatalogCacheVersion, modelDefaults,
  modelLoadError, modelSettingsVersion, models, modelsLoadedAt, modelsNeedsRevalidate, modelsPromise, modelsRetryAt,
  modelsScope, setModelDefaults, setModelLoadError, setModels, setModelsLoadedAt, setModelsNeedsRevalidate,
  setModelsPromise, setModelsRetryAt, setModelsScope, setSelectedEffort, syncMainModelCatalogMirror
} from "./options-state.js";
import { catalogFallbackMs, catalogNeedsRefresh, catalogRetryMs, catalogUsable } from "./skill-catalog.js";
import { scheduleCatalogRefresh } from "./skills.js";
import {
  privateInputScope, syncAntigravityForkCapability, syncAntigravitySideCapability
} from "../session/capabilities.js";
import { activeInstanceId, sessionInstanceEnabled } from "../session/instances.js";
import {
  cacheDisplayData, hasPersistentModelCatalogReader, peekCachedModelCatalog, readCachedModelCatalog,
  rememberCachedModelCatalog
} from "../session/thread-cache.js";

export async function loadModels(force = false, { includeAvailable = false, syncFromComposer = false, background = false, allowStaleCache = false, context: overrideContext = null } = {}) {
  const hasOverride = Boolean(overrideContext && typeof overrideContext === "object");
  const targetInstanceId = hasOverride
    ? (overrideContext.instanceId || activeInstanceId())
    : activeInstanceId();
  if (!sessionInstanceEnabled(targetInstanceId)) return [];

  const scope = privateInputScope(session);
  const context = hasOverride
    ? modelContext({ ...overrideContext, instanceId: targetInstanceId })
    : modelContext();
  const targetKey = modelContextKey(targetInstanceId);
  const connectionGeneration = getNativeConnectionVersion();
  const settingsVersion = modelSettingsVersion;
  const instanceSettingsVersion = typeof getModelSettingsVersion === "function" ? getModelSettingsVersion(targetKey) : 0;

  const useRegistry = typeof ensureModelCatalogEntry === "function";
  // 主面板无覆盖首次直接调用 loadModels 时，若全局镜像尚为空且 modelsScope 尚未切到当前实例，先安全对齐 modelsScope，
  // 严禁在全局镜像仍持有上一实例数据时跨实例同步拷贝。
  if (!hasOverride && targetKey === modelContextKey() && typeof modelsScope === "string"
      && modelsScope !== targetKey && !modelsLoadedAt && !modelsPromise && typeof setModelsScope === "function") {
    setModelsScope(targetKey);
  }
  const ownsMainMirror = () => (typeof modelsScope === "string" ? targetKey === modelsScope : targetKey === modelContextKey());
  const isMainActive = () => ownsMainMirror() && targetKey === modelContextKey();
  const entry = useRegistry ? ensureModelCatalogEntry(targetKey) : null;
  // 校验闭包持有的 entry 仍是当前注册表中的有效槽位，防止硬失效后被移除的孤儿请求在 finally 中覆写新请求的全局 modelsPromise。
  const isCurrentSlot = () => !useRegistry || (typeof modelCatalogByKey !== "undefined" && modelCatalogByKey.get(targetKey) === entry);
  // 实例级有效性（不绑定主面板当前焦点）：供单飞 request 内部读盘/网络落盘使用，
  // 确保主面板切走实例后在途请求仍能正常回填 entry + L1/L2 并把结果返回给并发等待的侧边面板。
  const isInstanceValid = () => !!scope
    && privateInputScope(session) === scope
    && getNativeConnectionVersion() === connectionGeneration
    && modelSettingsVersion === settingsVersion
    && (typeof getModelSettingsVersion !== "function" || getModelSettingsVersion(targetKey) === instanceSettingsVersion)
    && sessionInstanceEnabled(targetInstanceId)
    && isCurrentSlot();
  // 调用者侧有效性：用于无覆盖主面板调用者的续发与后台刷新判断，防止主面板切走后误替旧实例触发新刷新。
  const isCurrent = () => isInstanceValid() && (hasOverride || modelContextKey() === targetKey);

  // 统一运行态槽位适配器：仅当 ownsMainMirror()（targetKey === modelsScope）时才允许在全局镜像与 entry 间同步，
  // 彻底杜绝实例切换瞬间把旧实例的全局目录反向拷入新实例。
  if (entry && ownsMainMirror()) {
    if (!entry.loadedAt && modelsLoadedAt > 0) {
      if (typeof syncMainModelCatalogMirror === "function") syncMainModelCatalogMirror(targetKey);
      else {
        entry.models = models;
        entry.defaults = modelDefaults;
        entry.loadedAt = modelsLoadedAt;
        entry.needsRevalidate = typeof modelsNeedsRevalidate === "boolean" && modelsNeedsRevalidate;
        entry.retryAt = modelsRetryAt;
        entry.error = typeof modelLoadError === "string" ? modelLoadError : "";
      }
    } else {
      if (modelsLoadedAt !== entry.loadedAt) entry.loadedAt = modelsLoadedAt;
      if (modelsRetryAt !== entry.retryAt) entry.retryAt = modelsRetryAt;
    }
  }
  const syncMirrorToMain = (syncPromise = false) => {
    if (!entry || !ownsMainMirror() || !isCurrentSlot()) return;
    setModels(entry.models);
    setModelDefaults(entry.defaults);
    setModelsLoadedAt(entry.loadedAt);
    if (typeof setModelsNeedsRevalidate === "function") setModelsNeedsRevalidate(entry.needsRevalidate === true);
    setModelsRetryAt(entry.retryAt || 0);
    if (typeof setModelLoadError === "function") setModelLoadError(entry.error || "");
    if (syncPromise) setModelsPromise(entry.promise);
  };
  const slot = {
    getModels: () => (entry ? entry.models : models),
    getDefaults: () => (entry ? entry.defaults : modelDefaults),
    getLoadedAt: () => (entry ? entry.loadedAt : modelsLoadedAt),
    getNeedsRevalidate: () => (entry ? entry.needsRevalidate === true : (typeof modelsNeedsRevalidate === "boolean" && modelsNeedsRevalidate)),
    getRetryAt: () => (entry ? entry.retryAt : modelsRetryAt),
    getPromise: () => (entry ? (entry.promise || (ownsMainMirror() ? modelsPromise : null)) : modelsPromise),
    setCatalog(nextModels, nextDefaults, loadedAt, retryAt, needsRevalidate = false) {
      if (entry) {
        if (!isCurrentSlot()) return;
        entry.models = nextModels;
        entry.defaults = nextDefaults;
        entry.loadedAt = loadedAt;
        entry.needsRevalidate = needsRevalidate === true;
        entry.retryAt = retryAt;
        entry.error = "";
        syncMirrorToMain(false);
      } else {
        setModels(nextModels);
        setModelDefaults(nextDefaults);
        setModelsLoadedAt(loadedAt);
        if (typeof setModelsNeedsRevalidate === "function") setModelsNeedsRevalidate(needsRevalidate === true);
        setModelsRetryAt(retryAt);
        if (typeof setModelLoadError === "function") setModelLoadError("");
      }
    },
    setRetry(retryAt, errorMessage = null) {
      if (entry) {
        if (!isCurrentSlot()) return;
        entry.retryAt = retryAt;
        if (errorMessage !== null) entry.error = errorMessage;
        syncMirrorToMain(false);
      } else {
        setModelsRetryAt(retryAt);
        if (errorMessage !== null && typeof setModelLoadError === "function") setModelLoadError(errorMessage);
      }
    },
    setPromise(value) {
      if (entry) {
        if (!isCurrentSlot()) return;
        entry.promise = value;
        if (ownsMainMirror()) setModelsPromise(value);
      } else {
        setModelsPromise(value);
      }
    }
  };

  const needsBgRefresh = () => slot.getNeedsRevalidate() || catalogNeedsRefresh({ loadedAt: slot.getLoadedAt() });
  const canReuseLoaded = () => !force
    && catalogUsable({ loadedAt: slot.getLoadedAt() })
    && (!includeAvailable || allowStaleCache || !needsBgRefresh())
    && !(slot.getDefaults()?.fastModeAvailability?.available === null && Date.now() >= slot.getRetryAt());

  const syncNativeCapabilities = nativeCaps => {
    if (context.backend !== "antigravity" || !nativeCaps) return false;
    const forkSynced = typeof syncAntigravityForkCapability === "function"
      && syncAntigravityForkCapability(context.instanceId, nativeCaps.fork, nativeCaps.forkHistory) === true;
    const sideSynced = typeof syncAntigravitySideCapability === "function"
      && syncAntigravitySideCapability(context.instanceId, nativeCaps.side) === true;
    return forkSynced || sideSynced;
  };
  const triggerBgReload = () => {
    // Claude 历史会话已有缓存需要后台 SWR 核对时必须透传 includeAvailable:true，
    // 否则后端 session_models 会命中 (!force || !include_available) 直接原样返回旧缓存，把陈旧目录误标为新鲜。
    const bgIncludeAvailable = includeAvailable || (context.backend === "claude" && slot.getLoadedAt() > 0);
    const opts = {
      background: true,
      ...(bgIncludeAvailable ? { includeAvailable: true } : {}),
      ...(hasOverride ? { context: overrideContext } : {})
    };
    void loadModels(true, opts).catch(() => {});
  };
  const followReplacement = prev => {
    const activePromise = slot.getPromise();
    const next = prev?.replacedBy || (activePromise && activePromise !== prev ? activePromise : null);
    return next && next.contextKey === targetKey && next.scope === scope && isCurrent() ? next : null;
  };

  // 用户要求（OPT-001）：新建会话与切换实例优先同步命中内存热缓存，更新在后台静默完成，不闪加载占位也不卡住选择和发送。
  let hydratedFromMemory = false, hydratedForkSynced = false;
  if (!force && !slot.getLoadedAt() && !slot.getPromise() && typeof peekCachedModelCatalog === "function") {
    const memoryCached = peekCachedModelCatalog(targetKey);
    if (memoryCached && isCurrent()) {
      slot.setCatalog(
        Array.isArray(memoryCached.models) ? memoryCached.models : [],
        memoryCached.defaults || { model: "", reasoningEffort: "" },
        Number(memoryCached.loadedAt) || 0,
        slot.getRetryAt(),
        memoryCached.needsRevalidate === true
      );
      hydratedForkSynced = syncNativeCapabilities(memoryCached.defaults?.nativeCapabilities);
      hydratedFromMemory = true;
    }
  }
  const flushHydratedUi = () => {
    if (!hydratedFromMemory) return;
    if (isMainActive() && !syncFromComposer) {
      updateComposer();
      if (typeof notifyAllPanesModelsUpdated === "function") notifyAllPanesModelsUpdated();
    } else if (typeof notifySidePanesModelsUpdated === "function") {
      notifySidePanesModelsUpdated();
    }
    if (hydratedForkSynced && typeof scheduleMessages === "function") scheduleMessages();
  };

  // 缓存只保存实例的完整目录；打开选择器复用新鲜目录，过期或待核对时后台静默强刷。
  if (canReuseLoaded()) {
    if (syncNativeCapabilities(slot.getDefaults()?.nativeCapabilities)) {
      if (isMainActive() && !syncFromComposer) updateComposer();
      if (typeof scheduleMessages === "function") scheduleMessages();
    }
    // 先启动后台刷新同步登记 promise，再广播面板重绘，避免侧边面板同步重入二次调用 loadModels。
    if (needsBgRefresh() && Date.now() >= slot.getRetryAt()) triggerBgReload();
    flushHydratedUi();
    if (isMainActive()) scheduleCatalogRefresh();
    return slot.getModels();
  }
  flushHydratedUi();

  let replacedRequest = null;
  const inflight = slot.getPromise();
  if (inflight) {
    if (inflight.contextKey === targetKey && inflight.scope === scope) {
      const upgradingForce = force && !inflight.force;
      const upgradingToNewChat = !context.threadId && !!inflight.threadId;
      if (!upgradingForce && !upgradingToNewChat) {
        if (!includeAvailable || inflight.includeAvailable) {
          return awaitCatalogReplacement(inflight, {
            isCurrent,
            getLatest: followReplacement,
            fallbackValue: []
          });
        }
        // 自动历史读取尚未结束时补读完整目录；切换实例后不能替另一环境发起探测。
        await inflight.catch(() => {});
        return isCurrent()
          ? loadModels(force, { includeAvailable: true, allowStaleCache, ...(hasOverride ? { context: overrideContext } : {}) })
          : [];
      }
      // 强制刷新（保存设置/手动刷新）或从历史会话切入新建会话时，不能被在途的非强刷/历史请求吞掉；
      // 立即中止旧请求、记录显式替代链（replacedBy）并保留 includeAvailable 并集后重发。
      replacedRequest = inflight;
      includeAvailable = includeAvailable || inflight.includeAvailable === true;
      inflight.controller?.abort?.();
      slot.setPromise(null);
    } else {
      inflight.controller?.abort?.();
      slot.setPromise(null);
    }
  }

  // 同步登记 promise 后再异步查持久化缓存与请求网络：
  // 避免在 await readCachedModelCatalog 期间 promise 为空导致按钮先渲染“模型信息暂不可用”。
  const controller = typeof AbortController === "function" ? new AbortController() : null;
  let triggerBackgroundRefresh = false, effectiveForce = force;
  let request;
  request = (async () => {
    if (!force && !slot.getLoadedAt() && typeof readCachedModelCatalog === "function"
        && (typeof hasPersistentModelCatalogReader !== "function" || hasPersistentModelCatalogReader(scope))) {
      const cached = await readCachedModelCatalog(targetKey);
      if (controller?.signal?.aborted || !isInstanceValid() || slot.getPromise() !== request) return [];
      if (cached && !slot.getLoadedAt()) {
        slot.setCatalog(
          Array.isArray(cached.models) ? cached.models : [],
          cached.defaults || { model: "", reasoningEffort: "" },
          Number(cached.loadedAt) || 0,
          slot.getRetryAt(),
          cached.needsRevalidate === true
        );
        if (syncNativeCapabilities(cached.defaults?.nativeCapabilities) && typeof scheduleMessages === "function") {
          scheduleMessages();
        }
        if (canReuseLoaded()) {
          triggerBackgroundRefresh = needsBgRefresh() && Date.now() >= slot.getRetryAt();
          return slot.getModels();
        }
        // 目录已超过新鲜度且本次显式要求刷新（例如打开菜单 includeAvailable:true）：先展示已恢复目录，再继续核对。
        if (isMainActive()) updateComposer();
        if (typeof notifyAllPanesModelsUpdated === "function") notifyAllPanesModelsUpdated();
        else if (typeof notifySidePanesModelsUpdated === "function") notifySidePanesModelsUpdated();
      }
    }
    effectiveForce = force || (slot.getLoadedAt() > 0 && needsBgRefresh());
    if (request) request.force = effectiveForce;
    const result = await api("/api/read/models", { ...context, forceReload: effectiveForce, includeAvailable }, undefined, controller?.signal);
    if (controller?.signal?.aborted || !isInstanceValid() || slot.getPromise() !== request) return [];
    if (!Array.isArray(result.data) || !result.data.every(model => model && typeof model.model === "string"
        && (model.hiddenByInstance == null || typeof model.hiddenByInstance === "boolean")
        && (model.supportedReasoningEfforts == null || Array.isArray(model.supportedReasoningEfforts)))) {
      throw new Error("模型列表返回格式无效");
    }
    // 历史当前模型属于会话展示，不是可用模型目录；不能缓存它或覆盖实例的全局默认值。
    if (result.catalogComplete === false) {
      // 仅对同场景未完整回包设退避；若历史请求在途期间主面板已切入新建会话，不能阻断新建入口立即拉取完整目录。
      if (!context.threadId || !(isMainActive() && typeof readMainSessionState === "function" && readMainSessionState().creating)) {
        slot.setRetry(Date.now() + catalogRetryMs);
      }
      return slot.getModels();
    }
    // 用户要求由独立服务按实例决定 Ultra 可见性；网页不能绕过服务返回的关闭状态。
    const nextModels = result.data.map(model => ({
      ...model,
      supportedReasoningEfforts: (model.supportedReasoningEfforts || [])
        .filter(effort => result.ultraReasoningEnabled !== false || effort.reasoningEffort !== "ultra")
    }));
    // 其他客户端关闭 Ultra 后仅清理归属同一实例的未提交选择；历史会话中的原生等级仍按原快照展示。
    if (context.backend !== "claude" && result.ultraReasoningEnabled === false) {
      if (ownsMainMirror() && typeof readMainComposerState === "function" && readMainComposerState().selectedEffort === "ultra") {
        setSelectedEffort("");
      }
      if (typeof getAllRegisteredConversationPanes === "function") {
        for (const pane of getAllRegisteredConversationPanes()) {
          const paneInstanceId = pane?.state?.thread?.instanceId || "";
          const sameInstance = !paneInstanceId || paneInstanceId === context.instanceId;
          if (sameInstance && pane?.composer?.state?.selectedEffort === "ultra" && pane.backend !== "claude") {
            pane.composer.state.selectedEffort = "";
          }
        }
      }
    }
    const nextDefaults = {
      model: result.defaultModel || "",
      reasoningEffort: result.defaultReasoningEffort || "",
      nativeCapabilities: result.nativeCapabilities,
      // 模型能力、实例限制共用同一目录及刷新周期；身份标记防止旧授权或运行方式的展示结果串用。
      fastModeAvailability: result.fastModeAvailability,
      fastModelAliases: result.fastModelAliases,
      fastModeOwner: JSON.stringify([scope, context.instanceId, connectionGeneration])
    };
    const loadedAt = Date.now();
    const retryAt = result.fastModeAvailability?.available === null ? loadedAt + catalogRetryMs : 0;
    slot.setCatalog(nextModels, nextDefaults, loadedAt, retryAt, false);
    if (syncNativeCapabilities(result.nativeCapabilities) && typeof scheduleMessages === "function") {
      scheduleMessages();
    }
    const snapshot = { version: modelCatalogCacheVersion, models: nextModels, defaults: nextDefaults, loadedAt };
    if (typeof rememberCachedModelCatalog === "function") {
      rememberCachedModelCatalog(targetKey, snapshot, { maxAge: catalogFallbackMs, force: true });
    } else {
      cacheDisplayData("models", targetKey === "codex" ? "global" : targetKey, snapshot, { maxAge: catalogFallbackMs });
    }
    return nextModels;
  })();

  request.force = effectiveForce;
  request.includeAvailable = includeAvailable;
  request.threadId = context.threadId || "";
  request.background = background;
  request.contextKey = targetKey;
  request.scope = scope;
  request.controller = controller;
  if (replacedRequest) replacedRequest.replacedBy = request;
  slot.setPromise(request);
  if (isMainActive() && !syncFromComposer && !slot.getLoadedAt()) updateComposer();

  let loaded = [], replacement = null;
  try {
    loaded = await request;
    // 若在 readCachedModelCatalog 或未抛 AbortError 的在途读取中被同上下文强刷/新建升级中止，记录替代请求并在 try/catch 外跟随完成。
    if (controller?.signal?.aborted) replacement = followReplacement(request);
  } catch (error) {
    if (controller?.signal?.aborted || error?.name === "AbortError") {
      replacement = followReplacement(request);
      if (!replacement) return [];
    } else {
      if (isInstanceValid() && slot.getPromise() === request) {
        const staleHistoryInNewChat = !!context.threadId
          && isMainActive() && typeof readMainSessionState === "function" && readMainSessionState().creating;
        if (!staleHistoryInNewChat) {
          // 用户要求（OPT-001）：已有可用目录时后台静默核对或输入区同步失败不清空、不报错，不污染按钮提示。
          const errorMsg = !((background || syncFromComposer) && slot.getLoadedAt() > 0) ? error.message : null;
          slot.setRetry(Date.now() + catalogRetryMs, errorMsg);
        }
      }
      throw error;
    }
  } finally {
    if (isCurrentSlot() && slot.getPromise() === request) {
      slot.setPromise(null);
      if (isMainActive()) updateComposer();
      // 展示偏好刷新后通知所有已挂载面板，即使完整目录暂未返回也不能让已打开的模型菜单残留旧条目。
      if (typeof notifyAllPanesModelsUpdated === "function") notifyAllPanesModelsUpdated();
      else if (typeof notifySidePanesModelsUpdated === "function") notifySidePanesModelsUpdated();
      if (triggerBackgroundRefresh && isCurrent()) triggerBgReload();
      if (isMainActive()) scheduleCatalogRefresh();
    }
  }

  if (replacement) {
    return awaitCatalogReplacement(replacement, {
      isCurrent,
      getLatest: followReplacement,
      fallbackValue: []
    });
  }
  return loaded;
}
