// 模型目录查询：按 ID 查找与比对模型、模型上下文键、同步后端模型目录、Claude 待生效设置，以及 Fast 偏好的记录与核对。

import { loadModels } from "../../core/actions.js";
import {
  getConversationPanesForThread, notifySidePanesModelsUpdated, readMainSessionState
} from "../../core/pane-registry.js";
import { session } from "../../core/state.js";
import { creationProject } from "./creation-state.js";
import {
  ensureModelCatalogEntry, modelCatalogByKey, modelDefaults, modelLoadError, models, modelsLoadedAt,
  modelsNeedsRevalidate, modelsPromise, modelsRetryAt, modelsScope, setModelDefaults, setModelLoadError,
  setModels, setModelsLoadedAt, setModelsNeedsRevalidate, setModelsPromise, setModelsRetryAt, setModelsScope,
  syncMainModelCatalogMirror
} from "./options-state.js";
import { activeBackend, isClaude, privateInputScope, validRelatedThreadId } from "../session/capabilities.js";
import { activeInstanceId, sessionInstanceEnabled } from "../session/instances.js";
import {
  applyCachedModelCatalog, currentThreadDisplay, peekCachedModelCatalog, threadDisplayKey, threadDisplays
} from "../session/thread-cache.js";
import { rememberThreadDisplay } from "../session/thread-display.js";
import { threadDeleted } from "../sidebar/deletion-state.js";
export { modelForId, modelIdentityMatches } from "./model-identity.js";

export function modelContext(override = null) {
  if (override && typeof override === "object") {
    return {
      backend: override.backend || activeBackend(),
      instanceId: override.instanceId || activeInstanceId(),
      ...(override.threadId ? { threadId: override.threadId } : { projectId: override.projectId ?? creationProject })
    };
  }
  const { selectedId } = readMainSessionState();
  return { backend: activeBackend(), instanceId: activeInstanceId(),
    ...(selectedId ? { threadId: selectedId } : { projectId: creationProject }) };
}
export function modelContextKey(instanceId = null) {
  // 用户要求同一会话实例共用模型目录；项目、历史会话和新建入口不能各建一份模型缓存。
  const target = typeof instanceId === "string" && instanceId ? instanceId : activeInstanceId();
  return target === "codex:local" ? "codex" : target;
}
export function syncBackendModels() {
  if (!sessionInstanceEnabled(activeInstanceId())) return;
  const key = modelContextKey();
  const scopeChanged = key !== modelsScope;
  // 历史 Claude 会话在未打开菜单时仅返回 catalogComplete:false（modelsLoadedAt 仍为 0），
  // 随后切入同一实例的新建会话时不能因 modelsScope 未变而跳过加载，否则按钮会长期停在“模型信息暂不可用”。
  const needsNewChatCatalog = !scopeChanged && readMainSessionState().creating
    && !modelsLoadedAt && !modelsPromise && !modelLoadError
    && Date.now() >= modelsRetryAt && !!privateInputScope(session);
  if (!scopeChanged && !needsNewChatCatalog) return;
  if (scopeChanged) {
    if (modelsLoadedAt > 0 && typeof syncMainModelCatalogMirror === "function") {
      syncMainModelCatalogMirror(modelsScope);
    }
    // 架构收敛：在途请求归属于各自实例槽位（entry.promise），主面板切走时仅切换主面板投影指针，
    // 不再中止旧实例请求，避免误杀侧边面板正在等待的同实例加载。
    setModelsScope(key);
    const savedEntry = typeof modelCatalogByKey !== "undefined" ? modelCatalogByKey.get(key) : null;
    if (savedEntry) {
      setModels(savedEntry.models);
      setModelDefaults(savedEntry.defaults);
      setModelsLoadedAt(savedEntry.loadedAt);
      if (typeof setModelsNeedsRevalidate === "function") setModelsNeedsRevalidate(savedEntry.needsRevalidate === true);
      setModelsRetryAt(savedEntry.retryAt || 0);
      setModelLoadError(savedEntry.error || "");
      setModelsPromise(savedEntry.promise || null);
    } else {
      setModels([]); setModelsLoadedAt(0); setModelsRetryAt(0); setModelsPromise(null);
      if (typeof setModelsNeedsRevalidate === "function") setModelsNeedsRevalidate(false);
      setModelDefaults({ model: "", reasoningEffort: "" }); setModelLoadError("");
    }
  }
  // 用户要求（OPT-001）：切换实例或进入新建会话时先同步命中内存热缓存，避免首帧闪现“模型信息暂不可用”或“正在读取模型…”。
  if (!modelsLoadedAt && typeof peekCachedModelCatalog === "function") {
    const memoryCached = peekCachedModelCatalog(key);
    if (memoryCached) {
      applyCachedModelCatalog(memoryCached);
      if (typeof notifySidePanesModelsUpdated === "function") notifySidePanesModelsUpdated();
    }
  }
  void loadModels(false, { syncFromComposer: true }).catch(() => {});
}
// 按目标实例独立读取模型目录状态：主面板实例直读全局镜像，跨实例侧边面板读按 contextKey 隔离的注册表并优先命中内存热缓存。
export function readModelCatalogForInstance(instanceId = null) {
  const key = modelContextKey(instanceId);
  if (key === modelsScope) {
    return {
      key,
      models,
      defaults: modelDefaults,
      loadedAt: modelsLoadedAt,
      needsRevalidate: typeof modelsNeedsRevalidate === "boolean" && modelsNeedsRevalidate,
      retryAt: modelsRetryAt,
      error: modelLoadError,
      promise: modelsPromise
    };
  }
  const entry = ensureModelCatalogEntry(key);
  if (!entry.loadedAt && typeof peekCachedModelCatalog === "function") {
    const memoryCached = peekCachedModelCatalog(key);
    if (memoryCached) {
      entry.models = Array.isArray(memoryCached.models) ? memoryCached.models : [];
      entry.defaults = memoryCached.defaults || { model: "", reasoningEffort: "" };
      entry.loadedAt = Number(memoryCached.loadedAt) || 0;
      entry.needsRevalidate = memoryCached.needsRevalidate === true;
      entry.error = "";
    }
  }
  return {
    key,
    models: entry.models,
    defaults: entry.defaults,
    loadedAt: entry.loadedAt,
    needsRevalidate: entry.needsRevalidate === true,
    retryAt: entry.retryAt,
    error: entry.error,
    promise: entry.promise
  };
}
export function claudePendingSetting(name) {
  if (!readMainSessionState().selectedId || !isClaude()) return null;
  const change = currentThreadDisplay()?.nativeSettings?.changes?.[name];
  return change && ["pending", "confirmation", "confirming"].includes(change.state) ? change : null;
}
export function rememberRemoteFastPreference(id, enabled, { bumpVersion = true, pane = null } = {}) {
  if (typeof enabled !== "boolean" || !validRelatedThreadId(id) || threadDeleted(id)) return;
  // 读取只会回填当前选中会话；后台其他会话的变更不能阻止它接收自己的新快照。
  // SSE thread/settings/updated 已由 session-reader 单源递增 fastModeVersion，调用方传 bumpVersion:false 防双重递增。
  const targetPanes = pane
    ? [pane]
    : (typeof getConversationPanesForThread === "function" ? getConversationPanesForThread(id, { includeMain: true }) : []);
  for (const targetPane of targetPanes) {
    targetPane.applyFastMode?.(enabled, {
      threadId: id,
      bumpVersion: bumpVersion !== false,
      broadcast: targetPanes.length === 1
    });
  }
  rememberThreadDisplay({ id, fastMode: enabled });
}
export function reconcileRemoteFastPreference(value, readVersion, pane = null) {
  const currentVer = pane?.state ? pane.state.fastModeVersion : readMainSessionState().fastModeVersion;
  if (readVersion === currentVer) return value;
  // 保存或实时事件比读取更新时，沿用同一会话已确认的开关，不能被迟到的会话快照覆盖。
  const display = threadDisplays.get(threadDisplayKey(value?.id));
  return typeof display?.fastMode === "boolean" ? { ...value, fastMode: display.fastMode } : value;
}
