// 模型目录加载（单一路径架构）：
// 所有主面板与侧边面板统一按实例 contextKey 读写权威运行态槽位（modelCatalogByKey），
// 并在命中当前主面板实例（modelsScope）时单向投影到主面板全局镜像，彻底消除主/侧双分支漂移与跨面板误杀。

import { scheduleMessages, updateComposer } from "../core/actions";
import {
  getAllRegisteredConversationPanes,
  notifyAllPanesModelsUpdated,
  notifySidePanesModelsUpdated,
  readMainComposerState,
  readMainSessionState,
} from "../core/pane-registry";
import { getNativeConnectionVersion, session } from "../core/state";
import { api } from "../api";
import { awaitCatalogReplacement, filterModelUltraReasoningEfforts } from "./catalog-resource";
import { modelContext, modelContextKey } from "./model-catalog";
import {
  ensureModelCatalogEntry,
  getModelSettingsVersion,
  modelCatalogByKey,
  modelCatalogCacheVersion,
  modelDefaults,
  modelSettingsVersion,
  models,
  modelsLoadedAt,
  modelsNeedsRevalidate,
  modelsPromise,
  modelsRetryAt,
  modelsScope,
  setModelDefaults,
  setModelLoadError,
  setModels,
  setModelsLoadedAt,
  setModelsNeedsRevalidate,
  setModelsPromise,
  setModelsRetryAt,
  setModelsScope,
  setSelectedEffort,
  syncMainModelCatalogMirror,
} from "./options-state";
import { catalogFallbackMs, catalogNeedsRefresh, catalogRetryMs, catalogWithinMaxAge } from "./skill-catalog";
import { scheduleCatalogRefresh } from "./skills";
import { privateInputScope, syncAntigravityForkCapability, syncAntigravitySideCapability } from "../session/capabilities";
import { activeInstanceId, sessionInstanceEnabled } from "../session/instances";
import {
  hasPersistentModelCatalogReader,
  isValidModelCatalogEntry,
  peekCachedModelCatalog,
  readCachedModelCatalog,
  rememberCachedModelCatalog,
} from "../session/thread-cache";

function createModelCatalogSlotAdapter(entry: any, targetKey: any, ownsMainMirror: () => boolean, isCurrentSlot: () => boolean) {
  // 统一运行态槽位适配器：仅当 ownsMainMirror()（targetKey === modelsScope）时才允许在全局镜像与 entry 间同步，
  // 彻底杜绝实例切换瞬间把旧实例的全局目录反向拷入新实例。
  if (entry && ownsMainMirror()) {
    if (!entry.loadedAt && modelsLoadedAt > 0) {
      syncMainModelCatalogMirror(targetKey);
    } else {
      if (modelsLoadedAt !== entry.loadedAt) entry.loadedAt = modelsLoadedAt;
      if (modelsRetryAt !== entry.retryAt) entry.retryAt = modelsRetryAt;
    }
  }
  const syncMirrorToMain = (syncPromise: any = false) => {
    if (!entry || !ownsMainMirror() || !isCurrentSlot()) return;
    setModels(entry.models);
    setModelDefaults(entry.defaults);
    setModelsLoadedAt(entry.loadedAt);
    setModelsNeedsRevalidate(entry.needsRevalidate === true);
    setModelsRetryAt(entry.retryAt || 0);
    setModelLoadError(entry.error || "");
    if (syncPromise) setModelsPromise(entry.promise);
  };
  return {
    getModels: () => (entry ? entry.models : models),
    getDefaults: () => (entry ? entry.defaults : modelDefaults),
    getLoadedAt: () => (entry ? entry.loadedAt : modelsLoadedAt),
    getNeedsRevalidate: () => (entry ? entry.needsRevalidate === true : typeof modelsNeedsRevalidate === "boolean" && modelsNeedsRevalidate),
    getRetryAt: () => (entry ? entry.retryAt : modelsRetryAt),
    getPromise: () => (entry ? entry.promise || (ownsMainMirror() ? modelsPromise : null) : modelsPromise),
    setCatalog(nextModels: any, nextDefaults: any, loadedAt: any, retryAt: any, needsRevalidate: any = false) {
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
        setModelsNeedsRevalidate(needsRevalidate === true);
        setModelsRetryAt(retryAt);
        setModelLoadError("");
      }
    },
    setRetry(retryAt: any, errorMessage: any = null) {
      if (entry) {
        if (!isCurrentSlot()) return;
        entry.retryAt = retryAt;
        if (errorMessage !== null) entry.error = errorMessage;
        syncMirrorToMain(false);
      } else {
        setModelsRetryAt(retryAt);
        if (errorMessage !== null) setModelLoadError(errorMessage);
      }
    },
    setPromise(value: any) {
      if (entry) {
        if (!isCurrentSlot()) return;
        entry.promise = value;
        if (ownsMainMirror()) setModelsPromise(value);
      } else {
        setModelsPromise(value);
      }
    },
  };
}

function syncAntigravityNativeCapabilities(context: any, nativeCaps: any): boolean {
  if (context.backend !== "antigravity" || !nativeCaps) return false;
  const forkSynced = syncAntigravityForkCapability(context.instanceId, nativeCaps.fork, nativeCaps.forkHistory) === true;
  const sideSynced = syncAntigravitySideCapability(context.instanceId, nativeCaps.side) === true;
  return forkSynced || sideSynced;
}

function clearDisabledUltraSelections(context: any, ownsMainMirror: () => boolean): void {
  // 其他客户端关闭 Ultra 后仅清理归属同一实例的未提交选择；历史会话中的原生等级仍按原快照展示。
  if (context.backend === "claude") return;
  if (ownsMainMirror() && readMainComposerState().selectedEffort === "ultra") {
    setSelectedEffort("");
  }
  for (const pane of getAllRegisteredConversationPanes()) {
    const paneInstanceId: any = pane?.state?.thread?.instanceId || "";
    const sameInstance: any = !paneInstanceId || paneInstanceId === context.instanceId;
    if (sameInstance && pane?.composer?.state?.selectedEffort === "ultra" && pane.backend !== "claude") {
      pane.composer.state.selectedEffort = "";
    }
  }
}

function applyLoadedModelCatalogResult(params: {
  readonly result: any;
  readonly context: any;
  readonly targetKey: any;
  readonly scope: any;
  readonly connectionGeneration: any;
  readonly slot: any;
  readonly ownsMainMirror: () => boolean;
  readonly isMainActive: () => boolean;
}) {
  const { result, context, targetKey, scope, connectionGeneration, slot, ownsMainMirror, isMainActive } = params;
  if (!Array.isArray(result.data) || !result.data.every(isValidModelCatalogEntry)) {
    throw new Error("模型列表返回格式无效");
  }
  // 历史当前模型属于会话展示，不是可用模型目录；不能缓存它或覆盖实例的全局默认值。
  if (result.catalogComplete === false) {
    // 仅对同场景未完整回包设退避；若历史请求在途期间主面板已切入新建会话，不能阻断新建入口立即拉取完整目录。
    if (!context.threadId || !(isMainActive() && readMainSessionState().creating)) {
      slot.setRetry(Date.now() + catalogRetryMs);
    }
    return slot.getModels();
  }
  // 用户要求由独立服务按实例决定 Ultra 可见性；网页不能绕过服务返回的关闭状态。
  const nextModels: any = filterModelUltraReasoningEfforts(result.data, {
    allowUltra: result.ultraReasoningEnabled !== false,
    defaultEmptyArray: true,
  });
  if (result.ultraReasoningEnabled === false) {
    clearDisabledUltraSelections(context, ownsMainMirror);
  }
  const nextDefaults: any = {
    model: result.defaultModel || "",
    reasoningEffort: result.defaultReasoningEffort || "",
    nativeCapabilities: result.nativeCapabilities,
    // 模型能力、实例限制共用同一目录及刷新周期；身份标记防止旧授权或运行方式的展示结果串用。
    fastModeAvailability: result.fastModeAvailability,
    fastModelAliases: result.fastModelAliases,
    fastModeOwner: JSON.stringify([scope, context.instanceId, connectionGeneration]),
  };
  const loadedAt: any = Date.now();
  const retryAt: any = result.fastModeAvailability?.available === null ? loadedAt + catalogRetryMs : 0;
  slot.setCatalog(nextModels, nextDefaults, loadedAt, retryAt, false);
  if (syncAntigravityNativeCapabilities(context, result.nativeCapabilities)) {
    scheduleMessages();
  }
  const snapshot: any = { version: modelCatalogCacheVersion, models: nextModels, defaults: nextDefaults, loadedAt };
  rememberCachedModelCatalog(targetKey, snapshot, { maxAge: catalogFallbackMs, force: true });
  return nextModels;
}

export async function loadModels(
  force: any = false,
  { includeAvailable = false, syncFromComposer = false, background = false, allowStaleCache = false, context: overrideContext = null }: any = {},
): Promise<any> {
  const hasOverride: any = Boolean(overrideContext && typeof overrideContext === "object");
  const targetInstanceId: any = hasOverride ? overrideContext.instanceId || activeInstanceId() : activeInstanceId();
  if (!sessionInstanceEnabled(targetInstanceId)) return [];

  const scope: any = privateInputScope(session);
  const context: any = hasOverride ? modelContext({ ...overrideContext, instanceId: targetInstanceId }) : modelContext();
  const targetKey: any = modelContextKey(targetInstanceId);
  const connectionGeneration: any = getNativeConnectionVersion();
  const settingsVersion: any = modelSettingsVersion;
  const instanceSettingsVersion: any = getModelSettingsVersion(targetKey);

  // 主面板无覆盖首次直接调用 loadModels 时，若全局镜像尚为空且 modelsScope 尚未切到当前实例，先安全对齐 modelsScope，
  // 严禁在全局镜像仍持有上一实例数据时跨实例同步拷贝。
  if (!hasOverride && targetKey === modelContextKey() && typeof modelsScope === "string" && modelsScope !== targetKey && !modelsLoadedAt && !modelsPromise) {
    setModelsScope(targetKey);
  }
  const ownsMainMirror = () => (typeof modelsScope === "string" ? targetKey === modelsScope : targetKey === modelContextKey());
  const isMainActive = () => ownsMainMirror() && targetKey === modelContextKey();
  const entry: any = ensureModelCatalogEntry(targetKey);
  // 校验闭包持有的 entry 仍是当前注册表中的有效槽位，防止硬失效后被移除的孤儿请求在 finally 中覆写新请求的全局 modelsPromise。
  const isCurrentSlot = () => typeof modelCatalogByKey !== "undefined" && modelCatalogByKey.get(targetKey) === entry;
  // 实例级有效性（不绑定主面板当前焦点）：供单飞 request 内部读盘/网络落盘使用，
  // 确保主面板切走实例后在途请求仍能正常回填 entry + L1/L2 并把结果返回给并发等待的侧边面板。
  const isInstanceValid = () =>
    !!scope &&
    privateInputScope(session) === scope &&
    getNativeConnectionVersion() === connectionGeneration &&
    modelSettingsVersion === settingsVersion &&
    getModelSettingsVersion(targetKey) === instanceSettingsVersion &&
    sessionInstanceEnabled(targetInstanceId) &&
    isCurrentSlot();
  // 调用者侧有效性：用于无覆盖主面板调用者的续发与后台刷新判断，防止主面板切走后误替旧实例触发新刷新。
  const isCurrent = () => isInstanceValid() && (hasOverride || modelContextKey() === targetKey);

  const slot: any = createModelCatalogSlotAdapter(entry, targetKey, ownsMainMirror, isCurrentSlot);

  const needsBgRefresh = () => slot.getNeedsRevalidate() || catalogNeedsRefresh({ loadedAt: slot.getLoadedAt() });
  const canReuseLoaded = () =>
    !force &&
    catalogWithinMaxAge({ loadedAt: slot.getLoadedAt() }, catalogFallbackMs) &&
    (!includeAvailable || allowStaleCache || !needsBgRefresh()) &&
    !(slot.getDefaults()?.fastModeAvailability?.available === null && Date.now() >= slot.getRetryAt());

  const syncNativeCapabilities = (nativeCaps: any) => syncAntigravityNativeCapabilities(context, nativeCaps);
  const triggerBgReload = () => {
    // Claude 历史会话已有缓存需要后台 SWR 核对时必须透传 includeAvailable:true，
    // 否则后端 session_models 会命中 (!force || !include_available) 直接原样返回旧缓存，把陈旧目录误标为新鲜。
    const bgIncludeAvailable: any = includeAvailable || (context.backend === "claude" && slot.getLoadedAt() > 0);
    const opts: any = {
      background: true,
      ...(bgIncludeAvailable ? { includeAvailable: true } : {}),
      ...(hasOverride ? { context: overrideContext } : {}),
    };
    void loadModels(true, opts).catch(() => {});
  };
  const followReplacement = (prev: any) => {
    const activePromise: any = slot.getPromise();
    const next: any = prev?.replacedBy || (activePromise && activePromise !== prev ? activePromise : null);
    return next && next.contextKey === targetKey && next.scope === scope && isCurrent() ? next : null;
  };

  // 用户要求（OPT-001）：新建会话与切换实例优先同步命中内存热缓存，更新在后台静默完成，不闪加载占位也不卡住选择和发送。
  let hydratedFromMemory: any = false,
    hydratedForkSynced: any = false;
  if (!force && !slot.getLoadedAt() && !slot.getPromise()) {
    const memoryCached: any = peekCachedModelCatalog(targetKey);
    if (memoryCached && isCurrent()) {
      slot.setCatalog(
        Array.isArray(memoryCached.models) ? memoryCached.models : [],
        memoryCached.defaults || { model: "", reasoningEffort: "" },
        Number(memoryCached.loadedAt) || 0,
        slot.getRetryAt(),
        memoryCached.needsRevalidate === true,
      );
      hydratedForkSynced = syncNativeCapabilities(memoryCached.defaults?.nativeCapabilities);
      hydratedFromMemory = true;
    }
  }
  const flushHydratedUi = () => {
    if (!hydratedFromMemory) return;
    if (isMainActive() && !syncFromComposer) {
      updateComposer();
      notifyAllPanesModelsUpdated();
    } else {
      notifySidePanesModelsUpdated();
    }
    if (hydratedForkSynced) scheduleMessages();
  };

  // 缓存只保存实例的完整目录；打开选择器复用新鲜目录，过期或待核对时后台静默强刷。
  if (canReuseLoaded()) {
    if (syncNativeCapabilities(slot.getDefaults()?.nativeCapabilities)) {
      if (isMainActive() && !syncFromComposer) updateComposer();
      scheduleMessages();
    }
    // 先启动后台刷新同步登记 promise，再广播面板重绘，避免侧边面板同步重入二次调用 loadModels。
    if (needsBgRefresh() && Date.now() >= slot.getRetryAt()) triggerBgReload();
    flushHydratedUi();
    if (isMainActive()) scheduleCatalogRefresh();
    return slot.getModels();
  }
  flushHydratedUi();

  let replacedRequest: any = null;
  const inflight: any = slot.getPromise();
  if (inflight) {
    if (inflight.contextKey === targetKey && inflight.scope === scope) {
      const upgradingForce: any = force && !inflight.force;
      const upgradingToNewChat: any = !context.threadId && !!inflight.threadId;
      if (!upgradingForce && !upgradingToNewChat) {
        if (!includeAvailable || inflight.includeAvailable) {
          return awaitCatalogReplacement(inflight, {
            isCurrent,
            getLatest: followReplacement,
            fallbackValue: [],
          });
        }
        // 自动历史读取尚未结束时补读完整目录；切换实例后不能替另一环境发起探测。
        await inflight.catch(() => {});
        return isCurrent() ? loadModels(force, { includeAvailable: true, allowStaleCache, ...(hasOverride ? { context: overrideContext } : {}) }) : [];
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
  const controller: any = typeof AbortController === "function" ? new AbortController() : null;
  let triggerBackgroundRefresh: any = false,
    effectiveForce: any = force;
  let request: any;
  request = (async () => {
    if (!force && !slot.getLoadedAt() && hasPersistentModelCatalogReader(scope)) {
      const cached: any = await readCachedModelCatalog(targetKey);
      if (controller?.signal?.aborted || !isInstanceValid() || slot.getPromise() !== request) return [];
      if (cached && !slot.getLoadedAt()) {
        slot.setCatalog(
          Array.isArray(cached.models) ? cached.models : [],
          cached.defaults || { model: "", reasoningEffort: "" },
          Number(cached.loadedAt) || 0,
          slot.getRetryAt(),
          cached.needsRevalidate === true,
        );
        if (syncNativeCapabilities(cached.defaults?.nativeCapabilities)) {
          scheduleMessages();
        }
        if (canReuseLoaded()) {
          triggerBackgroundRefresh = needsBgRefresh() && Date.now() >= slot.getRetryAt();
          return slot.getModels();
        }
        // 目录已超过新鲜度且本次显式要求刷新（例如打开菜单 includeAvailable:true）：先展示已恢复目录，再继续核对。
        if (isMainActive()) updateComposer();
        notifyAllPanesModelsUpdated();
      }
    }
    effectiveForce = force || (slot.getLoadedAt() > 0 && needsBgRefresh());
    if (request) request.force = effectiveForce;
    const result: any = await api("/api/read/models", { ...context, forceReload: effectiveForce, includeAvailable }, undefined, controller?.signal);
    if (controller?.signal?.aborted || !isInstanceValid() || slot.getPromise() !== request) return [];
    return applyLoadedModelCatalogResult({
      result,
      context,
      targetKey,
      scope,
      connectionGeneration,
      slot,
      ownsMainMirror,
      isMainActive,
    });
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

  let loaded: any = [],
    replacement: any = null;
  try {
    loaded = await request;
    // 若在 readCachedModelCatalog 或未抛 AbortError 的在途读取中被同上下文强刷/新建升级中止，记录替代请求并在 try/catch 外跟随完成。
    if (controller?.signal?.aborted) replacement = followReplacement(request);
  } catch (error: any) {
    if (controller?.signal?.aborted || error?.name === "AbortError") {
      replacement = followReplacement(request);
      if (!replacement) return [];
    } else {
      if (isInstanceValid() && slot.getPromise() === request) {
        const staleHistoryInNewChat: any = !!context.threadId && isMainActive() && readMainSessionState().creating;
        if (!staleHistoryInNewChat) {
          // 用户要求（OPT-001）：已有可用目录时后台静默核对或输入区同步失败不清空、不报错，不污染按钮提示。
          const errorMsg: any = !((background || syncFromComposer) && slot.getLoadedAt() > 0) ? error.message : null;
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
      notifyAllPanesModelsUpdated();
      if (triggerBackgroundRefresh && isCurrent()) triggerBgReload();
      if (isMainActive()) scheduleCatalogRefresh();
    }
  }

  if (replacement) {
    return awaitCatalogReplacement(replacement, {
      isCurrent,
      getLatest: followReplacement,
      fallbackValue: [],
    });
  }
  return loaded;
}
