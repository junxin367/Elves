// 用户要求实例设置优先展示缓存数据并后台静默更新：
// 内存保留 60 秒热缓存；非敏感只读展示快照（general / skills / mcp / hooks）按授权与真实实例身份指纹存入 readCache 持久缓存，
// 命中持久快照时立即展示并后台静默核对（核对确认前保持 blocked 只读锁写，绝不拿旧版本误写或持久保存 API Key 等凭据）。
import { getNativeConnectionVersion, session } from "../../core/state.js";
import { readCache } from "../../core/stores.js";
import { api } from "../api.js";
import { privateInputScope } from "../session/capabilities.js";
import { availableSessionInstances } from "../session/instances.js";
import { loadSessionInstances } from "../session/instance-catalog.js";
import { sharedSettingsState, subscribeSharedSettings } from "./shared-state.js";

// 与原生能力检查的 60 秒窗口一致；命中、失败和重新展示都不能延长原采集时间。
const settingsFreshMs = 60000;
const persistedSettingsSections = new Set(["general", "hooks"]);
const persistedSettingsMaxAgeMs = 7 * 24 * 60 * 60 * 1000;
const settingsEntries = new Map();
let settingsOwner = "";
let settingsEnvironmentSnapshot = null,
  settingsEnvironmentRequest = null;
function settingsCacheOwner() {
  const scope = privateInputScope(session);
  return scope ? JSON.stringify([scope, sharedSettingsState.epoch, getNativeConnectionVersion(), !!session.readOnly]) : "";
}
function persistedSettingsKey(id, section) {
  if (!persistedSettingsSections.has(section)) return "";
  const instance = availableSessionInstances().find(instance => instance.id === id);
  if (!instance || instance.error) return "";
  return JSON.stringify([
    id,
    section,
    instance.backend,
    instance.environmentId,
    instance.distribution,
    instance.user,
    instance.home,
    instance.executable,
  ]);
}
function persistSettingsSnapshot(id, section, value) {
  const scope = privateInputScope(session);
  const key = persistedSettingsKey(id, section);
  if (!scope || !key || typeof readCache?.put !== "function") return;
  // 若安装状态已变化但本地实例目录尚未同步（仍挂着旧 executable 键），或当前处于瞬时 updating 中，绝不写入持久缓存。
  if (section === "general" && value?.runtime?.updating === true) return;
  const instance = availableSessionInstances().find(item => item.id === id);
  if (section === "general" && instance && value?.runtime != null && (instance.installed !== false) !== (value.runtime.installed !== false))
    return;
  try {
    void readCache.put(scope, "instance-settings", key, value, { maxAge: persistedSettingsMaxAgeMs }).catch(() => {});
  } catch {}
}
function removePersistedInstanceSettings(id, section) {
  const scope = privateInputScope(session);
  const key = persistedSettingsKey(id, section);
  if (!scope || !key || typeof readCache?.remove !== "function") return;
  try {
    void readCache.remove(scope, "instance-settings", key)?.catch?.(() => {});
  } catch {}
}
export async function hydratePersistedInstanceSettings(id, section, { signal = null, validate = null } = {}) {
  const scope = privateInputScope(session);
  const key = persistedSettingsKey(id, section);
  const entry = settingsEntry(id, section);
  if (!scope || !key || !entry || signal?.aborted || typeof readCache?.get !== "function") return null;
  if (entry.value)
    return { value: entry.value, blocked: entry.blocked, fresh: !entry.stale && Date.now() - entry.loadedAt < settingsFreshMs };
  const owner = settingsOwner,
    entryKey = settingsEntryKey(id, section);
  let snapshot = null;
  try {
    snapshot = await readCache.get(scope, "instance-settings", key);
  } catch {
    return null;
  }
  if (signal?.aborted || !snapshot || typeof snapshot !== "object" || Array.isArray(snapshot)) return null;
  if (owner !== settingsCacheOwner() || settingsEntryKey(id, section) !== entryKey || settingsEntries.get(entryKey) !== entry) return null;
  // 若并发的实时接口已经先返回，绝不用持久化旧快照倒退覆盖。
  if (entry.value)
    return { value: entry.value, blocked: entry.blocked, fresh: !entry.stale && Date.now() - entry.loadedAt < settingsFreshMs };
  const instance = availableSessionInstances().find(item => item.id === id);
  const removeCorrupt = () => {
    try {
      void readCache.remove?.(scope, "instance-settings", key)?.catch?.(() => {});
    } catch {}
  };
  if (
    !instance ||
    snapshot.instanceId !== id ||
    snapshot.backend !== instance.backend ||
    typeof snapshot.revision !== "string" ||
    typeof snapshot.preferenceRevision !== "string" ||
    !snapshot.settings ||
    typeof snapshot.settings !== "object" ||
    Array.isArray(snapshot.settings)
  ) {
    removeCorrupt();
    return null;
  }
  if (typeof validate === "function") {
    try {
      snapshot = validate(snapshot);
    } catch {
      removeCorrupt();
      return null;
    }
  }
  entry.value = snapshot;
  entry.signature = settingsSignature(snapshot);
  entry.loadedAt = 0;
  // 持久快照仅用于首屏无闪现展示；未经本次连接核对前必须保持 stale/blocked，防止旧 revision 误写。
  entry.stale = true;
  entry.blocked = true;
  return { value: entry.value, blocked: true, fresh: false, persisted: true };
}
function settingsEntryKey(id, section) {
  const owner = settingsCacheOwner();
  if (owner !== settingsOwner) {
    for (const entry of settingsEntries.values()) entry.request?.controller.abort();
    settingsEntries.clear();
    settingsOwner = owner;
  }
  const instance = availableSessionInstances().find(instance => instance.id === id);
  if (owner && (section === "page:naming-info" || section === "page:prompt-opt-info")) return JSON.stringify([owner, section]);
  if (!owner || !instance || instance.error) return "";
  // 相同 ID 的 CLI 路径、WSL 用户或发行版变化后不能恢复旧配置，更不能把它当成可写的新目标。
  return JSON.stringify([
    owner,
    id,
    section,
    instance.backend,
    instance.environmentId,
    instance.distribution,
    instance.user,
    instance.home,
    instance.executable,
  ]);
}
function settingsEntry(id, section) {
  const key = settingsEntryKey(id, section);
  if (!key) return null;
  let entry = settingsEntries.get(key);
  if (!entry) {
    entry = { id, section, value: null, loadedAt: 0, stale: true, blocked: false, request: null };
    settingsEntries.set(key, entry);
    // 仅保留最近使用的 64 份实例分类，避免长时间切换实例无限积累配置内容。
    if (settingsEntries.size > 64) {
      const oldest = [...settingsEntries].find(([candidate, value]) => candidate !== key && !value.request);
      if (oldest) settingsEntries.delete(oldest[0]);
    }
  } else {
    settingsEntries.delete(key);
    settingsEntries.set(key, entry);
  }
  return entry;
}
function settingsSignature(value) {
  const { updated, settingsEpoch, instanceRevision, ...content } = value;
  return JSON.stringify(content);
}
function rememberSettingsEntry(entry, value, confirmedRead = false) {
  const signature = settingsSignature(value);
  // 配置未变化时保留控件绑定的记录对象，静默核对不能重建正在编辑的控件、丢失焦点或草稿。
  if (entry.value && entry.signature === signature) Object.assign(entry.value, value);
  else entry.value = value;
  const change = entry.requiredChange;
  const outdated =
    !confirmedRead &&
    !!change &&
    !(
      change.epoch &&
      Number.isSafeInteger(change.revision) &&
      change.revision >= 0 &&
      value.settingsEpoch === change.epoch &&
      value.instanceRevision >= change.revision
    );
  // 保存回包之前若已收到更晚变更，不能用较早回执把缓存重新标新；随后读取仍须核对该实例。
  Object.assign(entry, { signature, loadedAt: Date.now(), stale: outdated, blocked: outdated });
  if (!outdated) {
    entry.requiredChange = null;
    persistSettingsSnapshot(entry.id, entry.section, entry.value);
  }
  return entry.value;
}
export function instanceSettingsIdentity(id, section) {
  return settingsEntryKey(id, section);
}
export function cachedInstanceSettings(id, section) {
  const entry = settingsEntry(id, section);
  return entry?.value
    ? { value: entry.value, blocked: entry.blocked, fresh: !entry.stale && Date.now() - entry.loadedAt < settingsFreshMs }
    : null;
}
export function invalidateInstanceSettings(id) {
  settingsEntryKey(id, "general");
  for (const entry of settingsEntries.values()) {
    if (entry.section === "page:naming-info" || entry.section === "page:prompt-opt-info") continue;
    if (id && entry.id !== id) continue;
    entry.stale = true;
    entry.blocked = true;
    entry.request?.controller.abort();
    entry.request = null;
  }
}
export function purgeInstanceSettings(id, section = "") {
  if (id) {
    if (section) removePersistedInstanceSettings(id, section);
    else {
      for (const sec of persistedSettingsSections) removePersistedInstanceSettings(id, sec);
    }
  }
  settingsEntryKey(id, section || "general");
  for (const [key, entry] of [...settingsEntries.entries()]) {
    if (entry.section === "page:naming-info" || entry.section === "page:prompt-opt-info") continue;
    if (id && entry.id !== id) continue;
    if (section && entry.section !== section) continue;
    entry.request?.controller.abort();
    entry.request = null;
    entry.value = null;
    entry.signature = "";
    entry.loadedAt = 0;
    entry.stale = true;
    entry.blocked = true;
    settingsEntries.delete(key);
  }
}
export function abortInstanceSettingsRead(id, section) {
  const entry = settingsEntry(id, section);
  if (!entry?.request) return;
  // 仅中止在途后台读取，不标记 blocked，避免运行时写操作（检查更新/升级/安装）失败时被旧读失败反向锁死重试按钮。
  entry.request.controller.abort();
  entry.request = null;
}
export function storeInstanceSettings(id, section, value) {
  const entry = settingsEntry(id, section);
  // 保存期间重开窗口也可能启动读取；成功回执再次撤销它，迟到旧快照不能覆盖已确认的新值。
  entry?.request?.controller.abort();
  if (entry) entry.request = null;
  return entry ? rememberSettingsEntry(entry, value) : value;
}
// 统一事务：处理实例安装态翻转（本机一键安装或外部安装/卸载），收敛 refresh() 与 runLocalInstall() 的重复目录同步逻辑。
// 先移除旧 executable 键持久化快照并失效旧缓存，再强制同步目录，仅在目标实例无 error 且 installed 对齐后才按新键入库。
export async function syncInstanceCatalogAndStore(id, section, value, { expectedInstalled }) {
  removePersistedInstanceSettings(id, section);
  invalidateInstanceSettings(id);
  let synced = false;
  try {
    await settingsEnvironments(true);
    const instance = availableSessionInstances().find(item => item.id === id);
    synced = Boolean(instance && !instance.error && (instance.installed !== false) === expectedInstalled);
  } catch {}
  return {
    synced,
    record: synced ? storeInstanceSettings(id, section, value) : value,
  };
}
async function readSettingsEntry(id, section, { force = false, bypassFresh = false, background = false } = {}, read, validate) {
  const entry = settingsEntry(id, section),
    owner = settingsOwner,
    key = settingsEntryKey(id, section);
  if (!entry) throw new Error("所选实例暂不可用，请重新检测或明确选择其他实例。");
  if (entry.request && (!force || entry.request.force)) return entry.request.promise;
  if (!force && !bypassFresh && entry.value && !entry.stale && Date.now() - entry.loadedAt < settingsFreshMs) return entry.value;
  entry.request?.controller.abort();
  const request = { force, controller: new AbortController(), promise: null };
  entry.request = request;
  request.promise = read(request.controller.signal, { resourcePriority: background ? "background" : "foreground" }, force)
    .then(result => {
      if (
        request.controller.signal.aborted ||
        owner !== settingsCacheOwner() ||
        settingsEntryKey(id, section) !== key ||
        settingsEntries.get(key) !== entry ||
        entry.request !== request
      )
        throw new DOMException("实例设置读取已失效", "AbortError");
      const backend = availableSessionInstances().find(instance => instance.id === id)?.backend;
      if (!result || result.ok === false || !validate(result, backend)) throw new Error("实例设置返回结果无法确认，请重新读取。");
      return rememberSettingsEntry(entry, result, true);
    })
    .catch(error => {
      if (entry.request === request && !request.controller.signal.aborted) {
        entry.stale = true;
        entry.blocked = true;
      }
      throw error;
    })
    .finally(() => {
      if (entry.request === request) entry.request = null;
    });
  return request.promise;
}
export function readInstanceSettings(id, section, options = {}) {
  return readSettingsEntry(
    id,
    section,
    options,
    (signal, priority, force) =>
      api("/api/settings/instance", { instanceId: id, section, ...(force ? { forceReload: true } : {}) }, undefined, signal, priority),
    (result, backend) =>
      result.instanceId === id &&
      result.backend === backend &&
      typeof result.revision === "string" &&
      typeof result.preferenceRevision === "string" &&
      typeof result.readOnly === "boolean" &&
      result.settings &&
      typeof result.settings === "object" &&
      !Array.isArray(result.settings),
  );
}
// 其他设置页复用相同的授权、实例、版本及在途隔离；权限组件通过注入使用，根目录组件不反向依赖业务模块。
export function settingsPageCache(name) {
  if (!["permissions", "instructions", "naming-models", "naming-info", "prompt-opt-info"].includes(name))
    throw new Error("设置缓存分类无效");
  const section = `page:${name}`;
  return {
    identity: id => instanceSettingsIdentity(id, section),
    // 草稿随真实实例和授权隔离，服务重连不删除未保存文本；读取版本仍负责检测文件冲突。
    draftIdentity(id) {
      const instance = availableSessionInstances().find(instance => instance.id === id);
      return JSON.stringify([
        privateInputScope(session),
        id,
        instance?.environmentId,
        instance?.distribution,
        instance?.user,
        instance?.executable,
      ]);
    },
    peek: id => cachedInstanceSettings(id, section),
    invalidate: id => invalidateInstanceSettings(id),
    store: (id, value) => storeInstanceSettings(id, section, value),
    read(id, options = {}) {
      const backend = availableSessionInstances().find(instance => instance.id === id)?.backend;
      const models = name === "naming-models",
        info = name === "naming-info",
        optInfo = name === "prompt-opt-info";
      const path = models
        ? "/api/read/models"
        : info
          ? "/api/settings/conversation-naming"
          : optInfo
            ? "/api/settings/prompt-optimization"
            : `/api/settings/${name}`;
      return readSettingsEntry(
        id,
        section,
        options,
        (signal, priority, force) =>
          api(
            path,
            info || optInfo
              ? undefined
              : models
                ? { instanceId: id, backend, includeAvailable: true, ...(force ? { forceReload: true } : {}) }
                : { instanceId: id },
            undefined,
            signal,
            priority,
          ),
        result =>
          models
            ? result.catalogComplete !== false &&
              Array.isArray(result.data) &&
              result.data.every(model => model && typeof model.model === "string")
            : info
              ? !!result.defaults && typeof result.defaults.systemPrompt === "string"
              : optInfo
                ? !!result.defaults && !!result.defaults.prompts && typeof result.defaults.prompts.concise === "string"
                : typeof result.revision === "string" &&
                  typeof result.path === "string" &&
                  (name === "instructions"
                    ? typeof result.content === "string" &&
                      typeof result.exists === "boolean" &&
                      (result.instanceId == null || result.instanceId === id)
                    : result.instanceId === id &&
                      result.backend === backend &&
                      result.settings &&
                      typeof result.settings === "object" &&
                      !Array.isArray(result.settings)),
      );
    },
  };
}
export async function settingsEnvironments(force = false, { quietMaxAgeMs = 0 } = {}) {
  const owner = settingsCacheOwner();
  // 所有设置页共用 60 秒检测结果及在途扫描；命中不续期，重新检测仍等待新的强制扫描完成。
  // 进入「会话实例」页触发后台静默强扫时，经 quietMaxAgeMs（默认 15s）防抖避免连续切页重复拉起 wsl.exe。
  if (
    force &&
    quietMaxAgeMs > 0 &&
    settingsEnvironmentSnapshot?.owner === owner &&
    settingsEnvironmentSnapshot.forcedAt > 0 &&
    Date.now() - settingsEnvironmentSnapshot.forcedAt < quietMaxAgeMs
  ) {
    return settingsEnvironmentSnapshot.value;
  }
  if (settingsEnvironmentRequest?.owner === owner) {
    if (!force || settingsEnvironmentRequest.force) return settingsEnvironmentRequest.promise;
    await settingsEnvironmentRequest.promise.catch(() => {});
    if (owner !== settingsCacheOwner()) throw new DOMException("实例检测已失效", "AbortError");
    return settingsEnvironments(true, { quietMaxAgeMs });
  }
  if (!force && settingsEnvironmentSnapshot?.owner === owner && Date.now() - settingsEnvironmentSnapshot.loadedAt < settingsFreshMs)
    return settingsEnvironmentSnapshot.value;
  const request = { owner, force, promise: null };
  settingsEnvironmentRequest = request;
  request.promise = loadSessionInstances(force)
    .then(value => {
      if (owner !== settingsCacheOwner()) throw new DOMException("实例检测结果已失效", "AbortError");
      const now = Date.now();
      const prevForcedAt = settingsEnvironmentSnapshot?.owner === owner ? settingsEnvironmentSnapshot.forcedAt || 0 : 0;
      settingsEnvironmentSnapshot = { owner, value, loadedAt: now, forcedAt: force ? now : prevForcedAt };
      return value;
    })
    .finally(() => {
      if (settingsEnvironmentRequest === request) settingsEnvironmentRequest = null;
    });
  return request.promise;
}
subscribeSharedSettings(change => {
  if (!change.instance) return;
  settingsEntryKey(change.instanceId, "general");
  const epoch = change.epoch || sharedSettingsState.epoch;
  const revision = change.instanceRevision ?? sharedSettingsState.instanceRevision;
  for (const entry of settingsEntries.values()) {
    if (entry.section === "page:naming-info" || entry.section === "page:prompt-opt-info") continue;
    if (change.instanceId && entry.id !== change.instanceId) continue;
    if (
      change.instanceId &&
      ((entry.section === "page:naming-models" && change.modelCatalogChanged === false) ||
        (entry.section === "page:instructions" && change.instructionsChanged === false))
    )
      continue;
    // 保存回执已含本次服务版本时，随后到达的同版本事件无需再读；更晚的其他客户端变更仍须核对。
    if (
      epoch &&
      Number.isSafeInteger(revision) &&
      revision >= 0 &&
      entry.value?.settingsEpoch === epoch &&
      entry.value.instanceRevision >= revision
    )
      continue;
    entry.requiredChange = { epoch, revision };
    entry.stale = true;
    entry.blocked = true;
    entry.request?.controller.abort();
    entry.request = null;
  }
});
