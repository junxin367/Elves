// 会话展示缓存：会话元数据、阅读位置、工作区视图与关联菜单缓存，以及切换授权时清理读取视图；显示快照的记录与恢复在 thread-display.js。

import { $ } from "../../ui/dom.js";
import { readMainSessionState } from "../../core/pane-registry.js";
import { session } from "../../core/state.js";
import { readCache } from "../../core/stores.js";
import {
  modelCatalogCacheVersion, modelsPromise, setModelDefaults, setModelLoadError, setModels,
  setModelsLoadedAt, setModelsPromise, setModelsRetryAt, setModelsScope
} from "../composer/options-state.js";
import {
  catalogFallbackMs, catalogUsable, setAppliedGlobalSkills, setAppliedSkillCatalog, setGlobalSkillChoices, setGlobalSkillEpoch,
  setGlobalSkillsInvalidated, setGlobalSkillsLoadedAt, setSkillCatalogRevision,
  skillCatalogFailures, skillCatalogHydrating, skillCatalogRequests, skillCatalogRetryAt,
  skillCatalogRevision, skillCatalogs, skillScopeAliases, stopCatalogRefresh
} from "../composer/skill-catalog.js";
import { recentHistoryPage, visibleMessageAnchor } from "../conversation/history-state.js";
import { normalizeRelatedView, privateInputScope } from "./capabilities.js";
import { relatedSessionView, relatedThreadViews, threadSubagentCapabilities } from "./related-state.js";

export const threadDisplays = new Map();
export const cachedModelCatalogs = new Map();
const modelCatalogEvictVersions = new Map();
let modelCatalogGlobalEvictVersion = 0;
export let readScope = null, readGeneration = 0, readingPositionTimer = null;
export function setReadScope(value) { return readScope = value; }
export function setReadGeneration(value) { return readGeneration = value; }
let readingPositionRevision = 0;
export function threadEphemeralState(id, value = null) {
  const flags = [value?.ephemeral, value?.relatedView?.ephemeral,
    readMainSessionState().thread?.id === id ? readMainSessionState().thread?.ephemeral : undefined,
    relatedSessionView?.threadId === id ? relatedSessionView?.ephemeral : undefined,
    normalizeRelatedView(relatedThreadViews.get(id), id)?.ephemeral,
    readMainSessionState().selectedId === id ? recentHistoryPage?.ephemeral : undefined];
  return flags.includes(true) ? true : flags.includes(false) ? false : undefined;
}
export function discardPersistentThreadDisplay(id) {
  const scope = readScope, generation = readGeneration, positionRevision = readingPositionRevision;
  if (!scope || scope !== privateInputScope(session)) return;
  void (async () => {
    await readCache.remove(scope, "transcript", id);
    await readCache.remove(scope, "thread", id);
    const position = await readCache.get(scope, "view", "last");
    if (generation === readGeneration && scope === readScope && scope === privateInputScope(session)
        && positionRevision === readingPositionRevision
        && position?.threadId === id) await readCache.remove(scope, "view", "last");
  })().catch(() => {});
}
export function persistentThreadDisplayAllowed(id, value) {
  const ephemeral = threadEphemeralState(id, value);
  if (ephemeral === true) return false;
  const view = normalizeRelatedView(value?.relatedView, id)
    || normalizeRelatedView(relatedSessionView, id)
    || normalizeRelatedView(relatedThreadViews.get(id), id);
  const subagent = view?.kind === "subagent" || value?.viewKind === "subagent"
    || readMainSessionState().thread?.id === id && readMainSessionState().thread.viewKind === "subagent";
  // 旧子代理快照没有原生生命周期标识，重新读取原生数据后再决定能否缓存。
  return view?.kind !== "side" && (!subagent || ephemeral === false);
}
export function cacheDisplayData(kind, id, value, options) {
  if (!readScope || readScope !== privateInputScope(session)) return;
  if (["thread", "transcript", "view"].includes(kind)) {
    const threadId = kind === "view" ? value?.threadId : id;
    if (!persistentThreadDisplayAllowed(threadId, value) || value?.viewKind === "side"
        || relatedThreadViews.get(threadId)?.kind === "side") return;
  }
  if (kind === "sidebar") value = { ...value, sideThreadIds: [], unreadSideThreads: [] };
  if (kind === "view") readingPositionRevision++;
  void readCache.put(readScope, kind, id, value, options).catch(() => {});
}
export function threadDisplayKey(id) {
  return JSON.stringify([privateInputScope(session), id]);
}
export function currentThreadDisplay() {
  if (!readMainSessionState().selectedId) return null;
  const cached = threadDisplays.get(threadDisplayKey(readMainSessionState().selectedId));
  return readMainSessionState().thread?.id === readMainSessionState().selectedId ? { ...cached, ...readMainSessionState().thread } : cached || null;
}
function ownsWorkspaceCache(scope, kind) {
  return !!scope && scope === readScope && scope === privateInputScope(session)
    && ["workspace-list", "workspace-detail"].includes(kind);
}
export const workspaceViewCache = {
  async get(scope, kind, id) {
    if (!ownsWorkspaceCache(scope, kind)) return null;
    const generation = readGeneration;
    const value = await readCache.get(scope, kind, id);
    return generation === readGeneration && ownsWorkspaceCache(scope, kind) ? value : null;
  },
  put(scope, kind, id, value) {
    return ownsWorkspaceCache(scope, kind)
      ? readCache.put(scope, kind, id, value) : Promise.resolve(false);
  },
  remove(scope, kind, id) {
    return ownsWorkspaceCache(scope, kind)
      ? readCache.remove(scope, kind, id) : Promise.resolve();
  }
};
export const relatedMenuCache = {
  async get(scope, id) {
    if (!scope || scope !== readScope || scope !== privateInputScope(session)) return null;
    const generation = readGeneration;
    const value = await readCache.get(scope, "session-menu", id);
    return generation === readGeneration && scope === readScope && scope === privateInputScope(session) ? value : null;
  },
  put(scope, id, value) {
    return scope && scope === readScope && scope === privateInputScope(session)
      ? readCache.put(scope, "session-menu", id, value) : Promise.resolve(false);
  },
  remove(scope, id) {
    return scope && scope === readScope && scope === privateInputScope(session)
      ? readCache.remove(scope, "session-menu", id) : Promise.resolve();
  }
};
// 用户要求模型能力共用目录；缺失 Fast 元数据或未过滤 Ultra 的旧缓存必须重新读取。
// 启动恢复（thread-display.js）与切换实例时先读已有目录（OPT-001）共用这一份校验，避免两处标准分叉。
export function validModelCatalogSnapshot(saved) {
  return saved?.version === modelCatalogCacheVersion && Array.isArray(saved.models)
    && saved.models.every(model => model && typeof model.model === "string"
      && (model.hiddenByInstance == null || typeof model.hiddenByInstance === "boolean")
      && (model.supportedReasoningEfforts == null || Array.isArray(model.supportedReasoningEfforts)))
    && catalogUsable(saved);
}
export function modelCatalogCacheKey(contextKey) {
  return contextKey === "codex" || contextKey === "codex:local" ? "global" : contextKey;
}
export function hasPersistentModelCatalogReader(scope = privateInputScope(session)) {
  return !!scope && scope === readScope && scope === privateInputScope(session);
}
function modelCatalogMemoryKey(owner, cacheId) {
  return JSON.stringify([owner, cacheId]);
}
export function applyCachedModelCatalog(saved) {
  setModels(saved.models);
  setModelDefaults({ model: saved.defaults?.model || "",
    reasoningEffort: saved.defaults?.reasoningEffort || "",
    nativeCapabilities: saved.defaults?.nativeCapabilities,
    fastModeAvailability: saved.defaults?.fastModeAvailability,
    fastModeOwner: saved.defaults?.fastModeOwner,
    fastModelAliases: saved.defaults?.fastModelAliases });
  setModelsLoadedAt(saved.loadedAt);
}
// 用户要求（OPT-001）：新建会话与切换实例优先同步命中已恢复的实例模型目录，避免同步渲染首帧闪出“模型信息暂不可用”或“正在读取模型…”。
// 内存热缓存严格按授权 scope 隔离并在每次读取时复核 validModelCatalogSnapshot；设置保存/失效统一经 removeCachedModelCatalog 同步驱逐。
export function peekCachedModelCatalog(contextKey) {
  const owner = privateInputScope(session);
  if (!owner || owner !== readScope || typeof contextKey !== "string" || !contextKey) return null;
  const cacheId = modelCatalogCacheKey(contextKey);
  const memKey = modelCatalogMemoryKey(owner, cacheId);
  const saved = cachedModelCatalogs.get(memKey);
  if (!saved) return null;
  if (!validModelCatalogSnapshot(saved)) {
    cachedModelCatalogs.delete(memKey);
    return null;
  }
  return saved;
}
export function rememberCachedModelCatalog(contextKey, snapshot, { persist = true, maxAge = catalogFallbackMs } = {}) {
  if (typeof contextKey !== "string" || !contextKey) return;
  const cacheId = modelCatalogCacheKey(contextKey);
  const owner = privateInputScope(session);
  if (owner && owner === readScope && validModelCatalogSnapshot(snapshot)) {
    cachedModelCatalogs.set(modelCatalogMemoryKey(owner, cacheId), snapshot);
  }
  if (persist) cacheDisplayData("models", cacheId, snapshot, { maxAge });
}
export function removeCachedModelCatalog(scope, targetId) {
  if (!scope || typeof targetId !== "string" || !targetId) return Promise.resolve();
  const cacheId = modelCatalogCacheKey(targetId);
  const memKey = modelCatalogMemoryKey(scope, cacheId);
  modelCatalogEvictVersions.set(memKey, (modelCatalogEvictVersions.get(memKey) || 0) + 1);
  cachedModelCatalogs.delete(memKey);
  return readCache.remove(scope, "models", cacheId);
}
export function clearCachedModelCatalogs(scope, fallbackTargets = []) {
  if (!scope) return Promise.resolve();
  modelCatalogGlobalEvictVersion++;
  for (const key of [...cachedModelCatalogs.keys()]) {
    try {
      if (JSON.parse(key)[0] === scope) cachedModelCatalogs.delete(key);
    } catch {}
  }
  if (typeof readCache?.invalidate === "function") {
    return readCache.invalidate(scope, "models");
  }
  return Promise.all((Array.isArray(fallbackTargets) ? fallbackTargets : []).map(target =>
    readCache.remove(scope, "models", modelCatalogCacheKey(target)).catch(() => {})));
}
// 读取某个实例上次成功保存的模型目录（codex 本机用 global 键）。只返回通过校验、仍在可用期内的快照；
// 缓存损坏、读缓存被旧标签页锁住或超过 50ms 都当作没有，调用方继续走网络，不能因此阻塞选择或发送。
export async function readCachedModelCatalog(contextKey) {
  const owner = privateInputScope(session), generation = readGeneration;
  if (!owner || owner !== readScope || typeof contextKey !== "string" || !contextKey) return null;
  const memoryCached = peekCachedModelCatalog(contextKey);
  if (memoryCached) return memoryCached;
  const cacheId = modelCatalogCacheKey(contextKey);
  const memKey = modelCatalogMemoryKey(owner, cacheId);
  const evictVersion = modelCatalogEvictVersions.get(memKey) || 0;
  const globalEvictVersion = modelCatalogGlobalEvictVersion;
  const saved = await optionalCachedRead(readCache.get(owner, "models", cacheId), 50);
  if (generation !== readGeneration || owner !== readScope || owner !== privateInputScope(session)
      || (modelCatalogEvictVersions.get(memKey) || 0) !== evictVersion
      || modelCatalogGlobalEvictVersion !== globalEvictVersion
      || !validModelCatalogSnapshot(saved)) return null;
  // 避免慢速后台预热读盘回包覆盖期间已由网络写入内存热缓存的更新鲜目录。
  const existing = peekCachedModelCatalog(contextKey);
  if (existing && existing.loadedAt >= saved.loadedAt) return existing;
  cachedModelCatalogs.set(memKey, saved);
  return saved;
}
// 启动首读与实例列表就绪后静默把各已启用实例的持久模型目录预热进内存热缓存（仅本地只读，不发网络、不阻塞首屏），
// 使新建会话切到 Claude / Antigravity 时同步帧即可直接展示历史缓存。
export function warmCachedModelCatalogs(instanceIds = []) {
  const owner = privateInputScope(session);
  if (!owner || owner !== readScope || !Array.isArray(instanceIds)) return;
  for (const id of instanceIds) {
    if (typeof id !== "string" || !id) continue;
    const contextKey = id === "codex:local" ? "codex" : id;
    if (peekCachedModelCatalog(contextKey)) continue;
    void readCachedModelCatalog(contextKey).catch(() => {});
  }
}
// 表单类入口（定时任务、提示词优化设置）按实例 ID 取同一份目录；本机 Codex 的缓存键与输入区一致（codex → global）。
export function readCachedInstanceModels(instanceId) {
  return readCachedModelCatalog(instanceId === "codex:local" ? "codex" : instanceId);
}
export async function optionalCachedRead(task, timeout = 250) {
  let timer;
  try {
    return await Promise.race([task.catch(() => null),
      new Promise(resolve => { timer = setTimeout(() => resolve(null), timeout); })]);
  } finally { clearTimeout(timer); }
}
export function readingPosition() {
  const root = $("#messages"), anchor = root && visibleMessageAnchor(root);
  const ephemeral = threadEphemeralState(readMainSessionState().selectedId);
  return { threadId: readMainSessionState().selectedId, scrollTop: root?.scrollTop || 0, followMessages: readMainSessionState().followMessages,
    ...(typeof ephemeral === "boolean" ? { ephemeral } : {}),
    ...(relatedSessionView ? { relatedView: normalizeRelatedView(relatedSessionView, readMainSessionState().selectedId) } : {}),
    anchor: anchor?.key ? { key: anchor.key, offset: anchor.offset } : null };
}
export function rememberReadingPosition(position = null) {
  clearTimeout(readingPositionTimer); readingPositionTimer = null;
  cacheDisplayData("view", "last", position && position.threadId === readMainSessionState().selectedId ? position : readingPosition());
}
export function scheduleReadingPosition() {
  clearTimeout(readingPositionTimer);
  readingPositionTimer = setTimeout(rememberReadingPosition, 500);
}
export function cachedReadingPosition(snapshot, position) {
  const anchor = position?.anchor;
  const containsAnchor = anchor && snapshot.turns.some(turn =>
    Array.isArray(turn?.items) && turn.items.some(item => `${turn.id}:${item?.id}` === anchor.key));
  if (!position || position.followMessages || anchor && !containsAnchor
      || snapshot.cacheWindowOnly && !containsAnchor)
    return { followMessages: true, scrollTop: 0, anchor: null };
  return { followMessages: false, scrollTop: position.scrollTop || 0, anchor: containsAnchor ? anchor : null };
}
export function sidebarSnapshot(value) {
  // 保留最后确认的优先事项显示；本地冷启动缓存不携带允许清除的状态证据。
  const { unreadSideThreads, recentPriorityClearableIds, ...snapshot } = value;
  // 用户要求项目对齐桌面已保存项目；升级后的离线缓存也只保留已保存项目，旧合成项目的会话回到最近列表。
  const projects = value.projects.filter(project => !project.synthetic);
  const projectIds = new Set(projects.map(project => project.id));
  const displayThread = item => {
    // 用户要求占用和后台执行均由本次原生读取确认；冷启动缓存不能恢复旧锁、旧后台任务或 iframe 状态投影。
    // 同时标记 statusUnverified，防止冷启动缓存或 mergeIncompleteSidebar 合并的旧条目在状态优先排序中被误判为空闲已读。
    const { status, priority, hasUnreadTurn, sideThreadAttention, requests, queuedMessages, queuedEdits,
      hasActiveQueue, externalWriter, displayStatus, backgroundTasks, backgroundTaskItems, ...display } = item;
    if (value.nativeBridge === "harness" && display.projectId && !projectIds.has(display.projectId))
      display.projectId = null;
    display.statusUnverified = true;
    return display;
  };
  return { ...snapshot,
    statusAuthoritative: false,
    recent: value.recent.map(displayThread),
    pinnedThreads: value.pinnedThreads.map(displayThread),
    projects: projects.map(project => ({ ...project, threads: project.threads.map(displayThread) })) };
}
export function clearReadViews() {
  const previousScope = readScope;
  readScope = null; readGeneration++;
  threadDisplays.clear();
  cachedModelCatalogs.clear();
  modelCatalogEvictVersions.clear();
  modelCatalogGlobalEvictVersion++;
  threadSubagentCapabilities.clear();
  clearTimeout(readingPositionTimer); readingPositionTimer = null;
  skillCatalogs.clear(); skillScopeAliases.clear();
  for (const request of skillCatalogRequests.values()) request?.controller?.abort();
  skillCatalogRequests.clear(); setSkillCatalogRevision(skillCatalogRevision + 1);
  if (typeof skillCatalogHydrating !== "undefined") skillCatalogHydrating.clear();
  if (typeof skillCatalogFailures !== "undefined") skillCatalogFailures.clear();
  skillCatalogRetryAt.clear(); stopCatalogRefresh();
  setGlobalSkillChoices([]); setGlobalSkillsLoadedAt(0);
  setGlobalSkillEpoch(""); setGlobalSkillsInvalidated(false);
  setAppliedSkillCatalog(setAppliedGlobalSkills(null));
  setModelsRetryAt(0);
  modelsPromise?.controller?.abort();
  setModels([]); setModelsPromise(null); setModelsLoadedAt(0);
  setModelDefaults({ model: "", reasoningEffort: "" });
  setModelLoadError(""); setModelsScope("");
  return readCache.clear(previousScope).catch(() => {});
}
