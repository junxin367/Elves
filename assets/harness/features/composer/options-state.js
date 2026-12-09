// 输入区选项状态：模型目录、所选模型与思考深度、Fast 状态，以及按实例缓存的权限目录与选择。

import { permissionModeKnown } from "../../permissions.js";
import { getConversationPanesForThread, getMainPaneComposer } from "../../core/pane-registry.js";
import { session } from "../../core/state.js";
import { antigravityThreadId, claudeThreadId, privateInputScope } from "../session/capabilities.js";

// 会话权限按授权及真实会话保存；新建页单一草稿的显式权限附带所属后端，切实例时自动失效，不写入全局设置。
export const draftPermissionChoices = new Map(), draftPermissionBackends = new Map(), permissionSelections = new Map(), permissionWrites = new Map();
export const instancePermissionCatalogs = new Map(), instancePermissionReads = new Map();
export function rememberPermissionSelection(id, mode, revision = 0, pane = null) {
  const backend = claudeThreadId(id) ? "claude" : antigravityThreadId(id) ? "antigravity" : "codex";
  if (!id || !permissionModeKnown(backend, mode)) return;
  const scope = privateInputScope(session), previous = permissionSelections.get(id);
  if (previous?.scope === scope && (previous.revision > revision || (previous.revision === revision && previous.mode === mode))) return;
  permissionSelections.set(id, { scope, mode, revision });
  const targetPanes = pane
    ? [pane]
    : (typeof getConversationPanesForThread === "function" ? getConversationPanesForThread(id, { includeMain: true }) : []);
  for (let i = 0; i < targetPanes.length; i++) {
    targetPanes[i].applyPermissionMode?.(mode, revision, { threadId: id, broadcast: targetPanes.length === 1 });
  }
}
export function rememberInstancePermissionCatalog(id, value) {
  if (!["claude", "antigravity"].includes(value.backend) || value.instanceId !== id || !Array.isArray(value.supportedModes)) return;
  instancePermissionCatalogs.set(id, { scope: privateInputScope(session), modes: value.supportedModes,
    defaultMode: typeof value.settings?.permissionMode === "string" ? value.settings.permissionMode : "",
    loadedAt: Date.now() });
}

export let modelsRetryAt = 0;
export function setModelsRetryAt(value) { return modelsRetryAt = value; }
export function setSelectedModel(value) {
  const st = typeof getMainPaneComposer === "function" ? getMainPaneComposer()?.state : null;
  if (st) st.selectedModel = value;
  return value;
}
export function setSelectedEffort(value) {
  const st = typeof getMainPaneComposer === "function" ? getMainPaneComposer()?.state : null;
  if (st) st.selectedEffort = value;
  return value;
}
export function setModelChoiceVersion(value) {
  const st = typeof getMainPaneComposer === "function" ? getMainPaneComposer()?.state : null;
  if (st) st.modelChoiceVersion = value;
  return value;
}
export let selectedDraftFast = false, remoteFastState = null, remoteFastWriting = null;
export function setSelectedDraftFast(value) { return selectedDraftFast = value; }
export function setRemoteFastState(value) { return remoteFastState = value; }
export function setRemoteFastWriting(value) { return remoteFastWriting = value; }
// 用户要求 Fast 复用模型目录和会话详情；这里只协调尚未完成的保存，不另建模型能力或会话开关缓存。
export const remoteFastWrites = new Map();
// 按实例 contextKey 隔离的模型目录运行态注册表，消除主/侧跨后端或跨实例双开时全局单槽 models/modelDefaults 串用；
// 原有全局 models/modelDefaults/modelsLoadedAt/modelsPromise/modelLoadError 保留为主面板当前实例的实时镜像，
// 并保持 setter 单行声明以兼容 scripts/harness-source.mjs 自动装配扫描。
export const modelCatalogByKey = new Map();
export function ensureModelCatalogEntry(key) {
  const targetKey = key || "codex";
  let entry = modelCatalogByKey.get(targetKey);
  if (!entry) {
    entry = {
      models: [],
      defaults: { model: "", reasoningEffort: "" },
      loadedAt: 0,
      needsRevalidate: false,
      retryAt: 0,
      error: "",
      promise: null
    };
    modelCatalogByKey.set(targetKey, entry);
  }
  return entry;
}
export function syncMainModelCatalogMirror(key = modelsScope) {
  if (!key) return;
  const entry = ensureModelCatalogEntry(key);
  // 仅同步模型目录数据镜像，不把主面板 modelsPromise 写入 entry.promise；
  // entry.promise 专由跨实例 sideRequest 独占管理，避免主面板已完成的旧 Promise 驻留导致侧边面板无限递归等待。
  entry.models = models;
  entry.defaults = modelDefaults;
  entry.loadedAt = modelsLoadedAt;
  entry.needsRevalidate = modelsNeedsRevalidate;
  entry.retryAt = modelsRetryAt;
  entry.error = modelLoadError;
}
export function clearModelCatalogEntries() {
  for (const entry of modelCatalogByKey.values()) {
    entry.promise?.controller?.abort?.();
    entry.promise = null;
  }
  modelCatalogByKey.clear();
}
// 单实例硬驱逐：修改非主面板或当前活跃实例的 API 设置、隐藏模型或 Ultra 开关时，
// 同步中止并清零其在途 promise 后从运行态注册表移除，防止切回主面板或侧边面板继续命中旧目录，
// 同时防止旧孤儿请求在 finally 中覆写新请求的全局 modelsPromise。
export function removeModelCatalogEntry(targetKey) {
  if (typeof targetKey !== "string" || !targetKey) return;
  const entry = modelCatalogByKey.get(targetKey);
  if (entry) {
    entry.promise?.controller?.abort?.();
    entry.promise = null;
    modelCatalogByKey.delete(targetKey);
  }
}
// 仅清空主面板当前全局镜像，不触碰 modelCatalogByKey 中其他无关实例的目录与在途请求，也不递增全局 modelSettingsVersion。
export function resetMainModelCatalogMirror() {
  setModels([]); setModelsLoadedAt(0); setModelsNeedsRevalidate(false); setModelsPromise(null); setModelsRetryAt(0);
  setModelDefaults({ model: "", reasoningEffort: "" }); setModelLoadError("");
}
// 软失效：用于后台重启（epoch 变更）或 CLI 升级等需后台核对但无需清空当前模型列表的场景；
// 保留现有 models/defaults 供界面立即渲染与选择，仅标记 needsRevalidate=true 促使下一次读取或后台静默强刷。
export function markModelCatalogEntriesStale(targetKey = null) {
  if (typeof targetKey === "string" && targetKey) {
    const entry = modelCatalogByKey.get(targetKey);
    if (entry && entry.loadedAt > 0) entry.needsRevalidate = true;
    if (modelsScope === targetKey && modelsLoadedAt > 0) setModelsNeedsRevalidate(true);
    return;
  }
  for (const entry of modelCatalogByKey.values()) {
    if (entry.loadedAt > 0) entry.needsRevalidate = true;
  }
  if (modelsLoadedAt > 0) setModelsNeedsRevalidate(true);
}
export let models = [], modelsPromise = null, modelsLoadedAt = 0, modelsNeedsRevalidate = false;
export function setModels(value) { return models = value; }
export function setModelsPromise(value) { return modelsPromise = value; }
export function setModelsLoadedAt(value) { return modelsLoadedAt = value; }
export function setModelsNeedsRevalidate(value) { return modelsNeedsRevalidate = Boolean(value); }
// 服务模式改按实际 GPT 模型开放 Fast；旧缓存中的能力否定和缺失档位需重新读取。
// 用户要求默认隐藏 Ultra；旧目录缓存不能在设置页尚未读取时继续开放该等级。
// Claude 隐藏模型标记随完整目录缓存；旧目录重新读取，避免恢复缓存时短暂显示已隐藏的模型。
// Claude 的实例默认思考深度随目录返回；旧缓存必须重读，不能继续把默认等级当作空值。
// Antigravity 原生 /goal 改为按 ACP available_commands_update 动态探测；旧缓存可能保留硬编码 goal: true，必须重读。
// 架构约定（SWR 兼容降级）：自 v7 起模型目录基础结构保持向后兼容；后续若仅新增或收紧附属能力字段，
// 递增 modelCatalogCacheVersion 而不提高 minDisplayableModelCatalogVersion，即可让旧缓存先安全降级展示
// （保守归零未核对的 Ultra / Fast / nativeCapabilities）并立即后台静默刷新，避免发版升级后全员回退“正在读取模型…”。
export const modelCatalogCacheVersion = 8;
export const minDisplayableModelCatalogVersion = 7;
export let modelSettingsVersion = 0;
// 按实例 contextKey 隔离的设置代次表：单实例硬失效时递增目标实例代次，
// 既能让 Codex 新建默认值缓存与隔离实例新建发送守卫及时感知变更，又不误杀其他无关实例的在途加载。
export const modelSettingsVersionByKey = new Map();
export function getModelSettingsVersion(key = "") {
  const normalized = typeof key === "string" && key ? (key === "codex:local" ? "codex" : key) : "";
  return normalized ? (modelSettingsVersionByKey.get(normalized) || 0) : 0;
}
export function bumpModelSettingsVersion(key) {
  const normalized = typeof key === "string" && key ? (key === "codex:local" ? "codex" : key) : "";
  if (!normalized) return 0;
  const next = (modelSettingsVersionByKey.get(normalized) || 0) + 1;
  modelSettingsVersionByKey.set(normalized, next);
  return next;
}
export function invalidateModelSettings() {
  modelSettingsVersion++;
  clearModelCatalogEntries();
  resetMainModelCatalogMirror();
}
export let modelDefaults = { model: "", reasoningEffort: "" };
export function setModelDefaults(value) { return modelDefaults = value; }
export let modelsScope = "codex", modelLoadError = "";
export function setModelsScope(value) { return modelsScope = value; }
export function setModelLoadError(value) { return modelLoadError = value; }
export function defaultModelEffort(model, preferred = "") {
  const efforts = (model?.supportedReasoningEfforts || []).filter(effort => effort.reasoningEffort !== "minimal");
  return efforts.find(value => value.reasoningEffort === preferred)?.reasoningEffort
    || efforts.find(value => value.reasoningEffort === model?.defaultReasoningEffort)?.reasoningEffort
    || efforts.find(value => value.reasoningEffort === "medium")?.reasoningEffort || efforts[0]?.reasoningEffort || "";
}
