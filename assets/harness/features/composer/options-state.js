// 输入区选项状态：模型目录、所选模型与思考深度、Fast 状态，以及按实例缓存的权限目录与选择。

import { permissionModeKnown } from "../../permissions.js";
import { getConversationPanesForThread, getMainPaneComposer } from "../../core/pane-registry.js";
import { session } from "../../core/state.js";
import { antigravityThreadId, claudeThreadId, privateInputScope } from "../session/capabilities.js";

// 会话权限按授权及真实会话保存；新建页的选择按实例/项目草稿隔离，不写入全局设置。
export const draftPermissionChoices = new Map(), permissionSelections = new Map(), permissionWrites = new Map();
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
  entry.retryAt = modelsRetryAt;
  entry.error = modelLoadError;
}
export function clearModelCatalogEntries() {
  for (const entry of modelCatalogByKey.values()) {
    entry.promise?.controller?.abort?.();
  }
  modelCatalogByKey.clear();
}
export let models = [], modelsPromise = null, modelsLoadedAt = 0;
export function setModels(value) { return models = value; }
export function setModelsPromise(value) { return modelsPromise = value; }
export function setModelsLoadedAt(value) { return modelsLoadedAt = value; }
// 服务模式改按实际 GPT 模型开放 Fast；旧缓存中的能力否定和缺失档位需重新读取。
// 用户要求默认隐藏 Ultra；旧目录缓存不能在设置页尚未读取时继续开放该等级。
// Claude 隐藏模型标记随完整目录缓存；旧目录重新读取，避免恢复缓存时短暂显示已隐藏的模型。
// Claude 的实例默认思考深度随目录返回；旧缓存必须重读，不能继续把默认等级当作空值。
// Antigravity 原生 /goal 改为按 ACP available_commands_update 动态探测；旧缓存可能保留硬编码 goal: true，必须重读。
export const modelCatalogCacheVersion = 8;
export let modelSettingsVersion = 0;
export function invalidateModelSettings() {
  modelSettingsVersion++;
  clearModelCatalogEntries();
  setModels([]); setModelsLoadedAt(0); setModelsPromise(null); setModelsRetryAt(0);
  setModelDefaults({ model: "", reasoningEffort: "" }); setModelLoadError("");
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
