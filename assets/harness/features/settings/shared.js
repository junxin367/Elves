// 同一服务的偏好由服务端共享；事件即时刷新，既有 15 秒会话轮询补齐漏事件，外观和草稿继续留在客户端。
import { createSidebarPreferenceStore } from "../../recovery-store.js";
import { permissionModeKnown } from "../../permissions.js";
import { getAndroidNotificationSettings, isAndroidContainer, setAndroidNotificationSettings } from "../../platform.js";
import { $ } from "../../ui/dom.js";
import { notice } from "../../ui/notice.js";
import { loadModels, refreshSkillCatalog, renderSidebar, updateComposer } from "../../core/actions.js";
import { getMainPaneRef } from "../../core/pane-registry.js";
import { getConnected, session } from "../../core/state.js";
import { api } from "../api.js";
import { applyAppearance } from "../appearance/apply.js";
import { appearance, legacySharedAppearance, syncAppearanceThemeControls } from "../appearance/theme.js";
import { newChatModels } from "../composer/creation-state.js";
import { instancePermissionCatalogs, models, modelsLoadedAt } from "../composer/options-state.js";
import { privateInputScope } from "../session/capabilities.js";
import { applySessionPreferences, loadSessionInstances } from "../session/instance-catalog.js";
import { activeInstanceId, availableSessionInstances } from "../session/instances.js";
import { invalidateModelCatalog } from "../session/thread-cache.js";
import { projectVisibleThreadCounts } from "../sidebar/list-state.js";
import { defaultSharedSettings, notifySharedSettings, sharedSettingsState as state } from "./shared-state.js";

let reading = null,
  nativeNotifications = Promise.resolve(),
  notificationsReady = false,
  observedReadOnly = null;
let writeQueue = Promise.resolve(),
  writing = null;
const generalKeys = ["conversationWidth", "projectThreadLimit", "sessionTypes", "sessionInstances", "sessionFilter"];
const idPattern = /^[a-z][a-z0-9:_-]{0,159}$/;
const object = value => !!value && typeof value === "object" && !Array.isArray(value);
function checkedSnapshot(value) {
  const settings = value?.settings;
  if (
    !Number.isSafeInteger(value?.revision) ||
    value.revision < 0 ||
    typeof value.epoch !== "string" ||
    !value.epoch ||
    !Number.isSafeInteger(value.instanceRevision) ||
    value.instanceRevision < 0 ||
    !object(value.stored) ||
    !object(settings) ||
    !Number.isInteger(settings.conversationWidth) ||
    settings.conversationWidth < 320 ||
    settings.conversationWidth > 3840 ||
    ![5, 10, 20, 50].includes(settings.projectThreadLimit) ||
    !object(settings.sessionTypes) ||
    (settings.sessionInstances !== null && !object(settings.sessionInstances)) ||
    (settings.sessionFilter !== "all" &&
      (!Array.isArray(settings.sessionFilter) || settings.sessionFilter.some(id => typeof id !== "string" || !idPattern.test(id)))) ||
    !object(settings.sidebar) ||
    !object(settings.newChat) ||
    !object(settings.notifications) ||
    !["enabled", "approval", "question", "completed", "failed"].every(key => typeof settings.notifications[key] === "boolean") ||
    settings.notifications.failed !== false ||
    (settings.sendShortcut !== undefined && !["ctrl_enter", "enter"].includes(settings.sendShortcut)) ||
    (settings.sessionSendMode !== undefined && !["queue", "steer"].includes(settings.sessionSendMode)) ||
    (settings.promptOptimization !== undefined && (!object(settings.promptOptimization) || !object(settings.promptOptimization.prompts)))
  )
    throw new Error("共享设置返回格式无效，请重新连接后核对。");
  return value;
}
function synchronizeNativeNotifications(scope) {
  if (!notificationsReady || !isAndroidContainer()) return Promise.resolve();
  const settings = { ...state.settings.notifications };
  nativeNotifications = nativeNotifications
    .catch(() => {})
    .then(async () => {
      if (scope !== privateInputScope(session) || JSON.stringify(state.settings.notifications) !== JSON.stringify(settings)) return;
      const previous = await getAndroidNotificationSettings();
      if (
        scope !== privateInputScope(session) ||
        !previous?.supported ||
        JSON.stringify(state.settings.notifications) !== JSON.stringify(settings)
      )
        return;
      if (JSON.stringify(previous.settings) !== JSON.stringify(settings)) await setAndroidNotificationSettings(settings);
    });
  return nativeNotifications;
}
function applySnapshot(snapshot, scope, detail = {}, expectedEpoch = state.epoch) {
  checkedSnapshot(snapshot);
  if (scope !== privateInputScope(session)) return false;
  if (state.scope === scope && state.epoch !== expectedEpoch) return false;
  const initial = !state.scope || !state.epoch;
  const scopeChanged = !initial && state.scope !== scope;
  const epochRestarted = !initial && !scopeChanged && state.epoch !== snapshot.epoch;
  const reset = state.scope !== scope || state.epoch !== snapshot.epoch;
  if (!reset && snapshot.revision < state.revision) return false;
  const recovered = !state.ready;
  const changed = reset || snapshot.revision !== state.revision;
  // 用户要求（OPT-001）：模型目录跨会话与页面重启复用。冷启动首次收到共享设置快照（state.scope 尚为空）是初始同步，
  // 不得当作实例设置变更而删掉持久化模型目录或作废 restoreReadViews 刚恢复的目录；
  // 仅在运行中已建立 scope 后发生跨授权、服务 epoch 变更或 instanceRevision 递增时才触发失效清理。
  const nativeChanged = !initial && (reset || snapshot.instanceRevision > state.instanceRevision);
  const currentReadOnly = Boolean(session?.readOnly);
  const readOnlyChanged = !reset && observedReadOnly !== null && observedReadOnly !== currentReadOnly;
  observedReadOnly = currentReadOnly;
  const oldInstances = JSON.stringify(state.settings.sessionInstances);
  const oldChoice = JSON.stringify(state.settings.newChat[activeInstanceId()]);
  const changedInstance =
    !reset && detail.instanceRevision === snapshot.instanceRevision && snapshot.instanceRevision === state.instanceRevision + 1
      ? detail.instanceId
      : undefined;
  // 兼容旧后台快照缺省字段：旧服务未返回 sendShortcut / sessionSendMode 时按默认值补齐，避免业务读到 undefined。
  const normalizedSettings = {
    ...defaultSharedSettings(),
    ...snapshot.settings,
    sendShortcut: ["ctrl_enter", "enter"].includes(snapshot.settings.sendShortcut) ? snapshot.settings.sendShortcut : "ctrl_enter",
    sessionSendMode: ["queue", "steer"].includes(snapshot.settings.sessionSendMode) ? snapshot.settings.sessionSendMode : "queue",
  };
  Object.assign(state, {
    scope,
    ready: true,
    revision: snapshot.revision,
    epoch: snapshot.epoch,
    instanceRevision: Math.max(reset ? -1 : state.instanceRevision, snapshot.instanceRevision),
    settings: normalizedSettings,
    stored: snapshot.stored,
  });
  if (recovered) state.error = "";
  if (changed) {
    for (const key of generalKeys) appearance[key] = structuredClone(state.settings[key]);
    newChatModels.clear();
    projectVisibleThreadCounts.clear();
    applyAppearance(false);
    applySessionPreferences();
    if (oldInstances !== JSON.stringify(state.settings.sessionInstances)) void loadSessionInstances().catch(() => {});
    syncAppearanceThemeControls?.();
    void synchronizeNativeNotifications(scope).catch(error => {
      if (scope === privateInputScope(session)) notice(`共享通知设置未能应用到当前设备：${error.message}`, true);
    });
  }
  if (nativeChanged) {
    const id = changedInstance;
    // 用户要求普通设置操作不重复启动目录探测；只在连续事件明确声明未影响目录时跳过，漏事件仍完整刷新。
    const modelsChanged = !id || detail.modelCatalogChanged !== false;
    const skillsChanged = !id || detail.skillCatalogChanged !== false;
    const instances = id ? [id] : availableSessionInstances().map(instance => instance.id);
    for (const target of instances) {
      instancePermissionCatalogs.delete(target);
    }
    const hadLoadedCatalog = typeof modelsLoadedAt === "number" && modelsLoadedAt > 0;
    if (modelsChanged) {
      // 架构收敛：通过统一失效协调入口一次性完成 L1/L2/运行态注册表/主面板镜像与侧边面板通知：
      // - 同授权后台重启（epochRestarted）走软失效，保留现有模型列表过渡并后台重验；
      // - 显式实例配置变更或跨授权/跳号走硬驱逐，确保隐藏模型与禁用能力绝不残留。
      void invalidateModelCatalog(scope, {
        mode: epochRestarted ? "soft" : "hard",
        instanceId: epochRestarted ? null : id || null,
        fallbackTargets: instances,
        notifySidePanes: true,
      }).catch(() => {});
    }
    if (!id || id === activeInstanceId()) {
      if (modelsChanged && getMainPaneRef("form")) {
        // 先同步启动 loadModels 登记 promise，再更新输入区，避免硬失效瞬间按钮闪现“模型信息暂不可用”；
        // 已有目录的软失效或显式硬失效需透传 includeAvailable:true，避免 Claude 历史会话被后端直接返回旧缓存或 catalogComplete:false。
        const reloadOpts = epochRestarted
          ? { background: true, ...(hadLoadedCatalog ? { includeAvailable: true } : {}) }
          : { includeAvailable: true };
        void loadModels(true, reloadOpts).catch(() => {});
        updateComposer();
      }
      if (skillsChanged && getMainPaneRef("form")) void refreshSkillCatalog().catch(() => {});
    }
  }
  if (changed && getMainPaneRef("form") && oldChoice !== JSON.stringify(state.settings.newChat[activeInstanceId()])) {
    const choice = state.settings.newChat[activeInstanceId()];
    // equivalentModels：服务端合并只差 `[1m]` 后缀的同名行时保留的原生 id（见 model-identity.js）。
    const model =
      choice?.model &&
      models.find(
        model =>
          model.model === choice.model ||
          model.resolvedModel === choice.model ||
          (Array.isArray(model.equivalentModels) && model.equivalentModels.includes(choice.model)),
      );
    if (
      choice?.model &&
      (!model ||
        (choice.reasoningEffort &&
          !(model.supportedReasoningEfforts || []).some(effort => effort.reasoningEffort === choice.reasoningEffort)))
    )
      void loadModels(true, { includeAvailable: true }).catch(() => {});
  }
  if (changed || nativeChanged || recovered || readOnlyChanged) {
    notifySharedSettings({ ...detail, preferences: changed, instance: nativeChanged, instanceId: changedInstance, readOnlyChanged });
    if (changed || nativeChanged || recovered) {
      if ($("#sidebar-content")) renderSidebar();
      if (getMainPaneRef("form")) updateComposer();
    }
  }
  return true;
}
function legacyChoices(scope) {
  const result = {};
  try {
    for (let index = 0; index < Math.min(localStorage.length, 2048); index++) {
      const key = localStorage.key(index),
        prefix = `elves-new-chat-settings:${scope}`;
      if (!key?.startsWith(prefix)) continue;
      const suffix = key.slice(prefix.length),
        id = suffix ? suffix.slice(1) : "codex:local";
      if ((suffix && !suffix.startsWith(":")) || !idPattern.test(id)) continue;
      let saved;
      try {
        saved = JSON.parse(localStorage.getItem(key) || "null");
      } catch {
        continue;
      }
      if (
        saved?.version !== 1 ||
        typeof saved.model !== "string" ||
        saved.model.length > 200 ||
        /[\u0000-\u001f\u007f-\u009f]/.test(saved.model)
      )
        continue;
      const effort =
        typeof saved.reasoningEffort === "string" &&
        saved.reasoningEffort.length <= 32 &&
        !/[\u0000-\u001f\u007f-\u009f]/.test(saved.reasoningEffort)
          ? saved.reasoningEffort
          : "";
      result[id] = {
        model: saved.model,
        reasoningEffort: effort,
        permissionMode: permissionModeKnown(id.split(":")[0], saved.permissionMode) ? saved.permissionMode : "",
      };
    }
    if (!result["codex:local"]) {
      const model = localStorage.getItem(`elves-new-chat-model:${scope}`);
      if (model) result["codex:local"] = { model };
    }
  } catch {}
  return result;
}
const LEGACY_MIGRATED_PREFIX = "elves-legacy-settings-migrated:";

async function initializeLegacy(scope) {
  let alreadyMigrated = false;
  try {
    alreadyMigrated = localStorage.getItem(`${LEGACY_MIGRATED_PREFIX}${scope}`) === "1";
  } catch {}
  if (alreadyMigrated) {
    if (scope === privateInputScope(session)) {
      notificationsReady = true;
      state.notificationsReady = true;
      notifySharedSettings();
      void synchronizeNativeNotifications(scope).catch(error => notice(`共享通知设置未能应用：${error.message}`, true));
    }
    return;
  }
  const patch = legacySharedAppearance();
  try {
    const sidebar = createSidebarPreferenceStore().read(scope);
    if (Object.keys(sidebar).length) patch.sidebar = sidebar;
  } catch {}
  const newChat = legacyChoices(scope);
  if (Object.keys(newChat).length) patch.newChat = newChat;
  let migrationOk = true;
  if (isAndroidContainer()) {
    try {
      const legacy = await getAndroidNotificationSettings();
      if (legacy?.supported) patch.notifications = legacy.settings;
    } catch (error) {
      migrationOk = false;
      if (scope === privateInputScope(session)) notice(`无法迁移当前设备的通知设置：${error.message}`, true);
    }
  }
  if (scope !== privateInputScope(session)) return;
  if (Object.keys(patch).length && !session?.readOnly) {
    try {
      await saveSharedSettings(patch, { initialize: true });
    } catch (error) {
      migrationOk = false;
      if (scope === privateInputScope(session)) notice(`旧设置迁移未完成：${error.message}`, true);
    }
  }
  // await saveSharedSettings 期间可能发生登出或切号，必须重检当前会话作用域后再写迁移完成标记。
  if (scope !== privateInputScope(session)) return;
  // 迁移成功或确认无旧设置后记入本机完成标记，避免每次冷启动重复扫描 localStorage 与发送冗余 POST /api/settings/shared。
  if (migrationOk && !session?.readOnly) {
    try {
      localStorage.setItem(`${LEGACY_MIGRATED_PREFIX}${scope}`, "1");
    } catch {}
  }
  if (scope === privateInputScope(session)) {
    notificationsReady = true;
    state.notificationsReady = true;
    notifySharedSettings();
    void synchronizeNativeNotifications(scope).catch(error => notice(`共享通知设置未能应用：${error.message}`, true));
  }
}
export function syncSharedSettings(value = session) {
  const scope = privateInputScope(value);
  if (!scope || value?.capabilities?.sharedSettings !== true) {
    Object.assign(state, {
      scope,
      ready: false,
      saving: false,
      notificationsReady: false,
      revision: -1,
      epoch: "",
      instanceRevision: -1,
      settings: defaultSharedSettings(),
      stored: {},
      error: scope ? "当前服务不支持共享设置，请更新服务后修改。" : "",
    });
    notificationsReady = false;
    observedReadOnly = null;
    return;
  }
  const first = scope !== state.scope;
  try {
    if (first || state.epoch !== value.sharedSettings?.epoch) {
      reading = null;
      writing = null;
      writeQueue = Promise.resolve();
      state.saving = false;
    }
    if (first) {
      notificationsReady = false;
      state.notificationsReady = false;
      state.error = "";
    }
    applySnapshot(value.sharedSettings, scope);
    if (first) void initializeLegacy(scope);
  } catch (error) {
    state.ready = false;
    state.error = error.message;
    notifySharedSettings();
  }
}
export async function refreshSharedSettings(detail = {}) {
  const scope = privateInputScope(session);
  if (!scope || session?.capabilities?.sharedSettings !== true) return;
  // 一个页面只合并自己的读取；跨授权不复用，迟到快照按服务 epoch 与版本丢弃。
  if (reading?.scope === scope) {
    await reading.promise;
    if (detail.instanceRevision > state.instanceRevision || detail.preferenceRevision > state.revision)
      return refreshSharedSettings(detail);
    return;
  }
  const request = { scope, epoch: state.epoch, promise: null };
  request.promise = api("/api/settings/shared", undefined, undefined, undefined, { resourcePriority: "background" })
    .then(result => {
      if (result?.ok !== true) throw new Error("共享设置读取失败。");
      applySnapshot(result.snapshot, scope, detail, request.epoch);
    })
    .finally(() => {
      if (reading === request) reading = null;
    });
  reading = request;
  return request.promise;
}
export function receiveSharedSettings(params = {}) {
  const scope = privateInputScope(session);
  if (params.kind === "mcp") {
    // 跨实例统一 MCP 写入定向通知，不触发无关的模型/Skills 目录重探或整份共享设置拉取。
    if (scope && (!params.epoch || !state.epoch || params.epoch === state.epoch)) {
      notifySharedSettings({ mcpChanged: true, epoch: params.epoch, mcpRevision: params.mcpRevision });
    }
    return;
  }
  if (params.kind === "skills") {
    // 跨实例统一 Skills 写入定向通知：刷新统一 Skills 页热缓存与输入区 `/` Skill 目录，不触发无关模型重探。
    if (scope && (!params.epoch || !state.epoch || params.epoch === state.epoch)) {
      notifySharedSettings({ skillsChanged: true, epoch: params.epoch, skillsRevision: params.skillsRevision });
      try {
        void Promise.resolve(refreshSkillCatalog({ reload: Boolean(getMainPaneRef("form")) })).catch(() => {});
      } catch {}
    }
    return;
  }
  void refreshSharedSettings(
    params.kind === "instance"
      ? {
          instanceId: params.instanceId,
          instanceRevision: params.instanceRevision,
          epoch: params.epoch,
          // 用户要求按实际影响刷新；事件入口必须保留服务端的布尔标记，不能在转发时丢失后退回全量探测。
          ...Object.fromEntries(
            ["modelCatalogChanged", "skillCatalogChanged", "instructionsChanged"]
              .filter(key => typeof params[key] === "boolean")
              .map(key => [key, params[key]]),
          ),
        }
      : { preferenceRevision: params.revision },
  ).catch(error => {
    if (scope === privateInputScope(session)) {
      state.error = error.message;
      notifySharedSettings();
    }
  });
}
export function saveSharedSettings(patch, options = {}) {
  const scope = privateInputScope(session),
    epoch = state.epoch,
    value = structuredClone(patch);
  // 快速选择模型、深度或不同开关时按用户顺序保存，不丢弃保存期间的后续明确修改。
  const request = writeQueue.catch(() => {}).then(() => saveSharedSettingsNow(value, options, scope, epoch));
  writeQueue = request;
  return request;
}
async function saveSharedSettingsNow(patch, { initialize = false, base: suppliedBase, expectedRevision }, requestedScope, requestedEpoch) {
  const scope = privateInputScope(session);
  if (
    !scope ||
    scope !== requestedScope ||
    state.epoch !== requestedEpoch ||
    state.scope !== scope ||
    !state.ready ||
    session?.readOnly ||
    (!initialize && !getConnected())
  )
    throw new Error(state.error || "共享设置尚未就绪，或当前访问为只读、未连接。");
  // 含草稿的设置页保留开始编辑时的基线，避免其他端更新后用新版本号静默覆盖旧草稿。
  const base = structuredClone(suppliedBase ?? state.settings),
    revision = expectedRevision ?? state.revision,
    epoch = state.epoch;
  const operation = { scope, epoch };
  writing = operation;
  let confirmed = false;
  state.saving = true;
  state.error = "";
  notifySharedSettings();
  try {
    const result = await api("/api/settings/shared", {
      operation: initialize ? "initialize" : "save",
      patch,
      expectedRevision: revision,
      base,
    });
    if (scope !== privateInputScope(session) || writing !== operation) return;
    if (result?.ok !== true) throw new Error("共享设置保存结果未确认，请重新读取核对。");
    applySnapshot(result.snapshot, scope, {}, epoch);
    confirmed = true;
    if (patch.notifications && notificationsReady) await nativeNotifications;
    return result.snapshot;
  } catch (error) {
    if (confirmed) error.sharedSaved = true;
    if (scope === privateInputScope(session) && writing === operation) {
      state.error = `${error.message} 未重复提交，正在核对服务端设置。`;
      try {
        await refreshSharedSettings();
      } catch {}
    }
    throw error;
  } finally {
    if (scope === privateInputScope(session) && writing === operation) {
      writing = null;
      state.saving = false;
      notifySharedSettings();
      syncAppearanceThemeControls?.();
    }
  }
}
