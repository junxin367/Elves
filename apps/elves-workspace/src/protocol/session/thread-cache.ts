// 会话展示缓存：会话元数据、阅读位置、工作区视图与关联菜单缓存，以及切换授权时清理读取视图；显示快照的记录与恢复在 thread-display.js。

import { $ } from "../ui/host-hooks";
import { notifySidePanesModelsUpdated, readMainSessionState } from "../core/pane-registry";
import { session } from "../core/state";
import { readCache } from "../core/stores";
import { createTimestampedMemoryCache, filterModelUltraReasoningEfforts } from "../composer/catalog-resource";
import {
  bumpModelSettingsVersion,
  clearModelCatalogEntries,
  invalidateModelSettings,
  markModelCatalogEntriesStale,
  minDisplayableModelCatalogVersion,
  modelCatalogCacheVersion,
  modelsPromise,
  modelsScope,
  removeModelCatalogEntry,
  resetMainModelCatalogMirror,
  setModelDefaults,
  setModelLoadError,
  setModels,
  setModelsLoadedAt,
  setModelsNeedsRevalidate,
  setModelsPromise,
  setModelsRetryAt,
  setModelsScope,
  syncMainModelCatalogMirror,
} from "../composer/options-state";
import {
  catalogFallbackMs,
  catalogWithinMaxAge,
  setAppliedGlobalSkills,
  setAppliedSkillCatalog,
  setGlobalSkillChoices,
  setGlobalSkillEpoch,
  setGlobalSkillsInvalidated,
  setGlobalSkillsLoadedAt,
  setMessageSkillLoadScope,
  setSkillCatalogRevision,
  setSkillChoices,
  setSkillLoadVersion,
  setSkillLoading,
  setSkillRenderVersion,
  setSkillScope,
  skillCatalogFailures,
  skillCatalogHydrating,
  skillCatalogPendingPromotions,
  skillCatalogRequests,
  skillCatalogRetryAt,
  skillCatalogRevision,
  skillCatalogs,
  skillLoadVersion,
  skillRenderVersion,
  skillScopeAliases,
  stopCatalogRefresh,
} from "../composer/skill-catalog";
import { recentHistoryPage, visibleMessageAnchor } from "../conversation/history-state";
import { normalizeRelatedView, privateInputScope } from "./capabilities";
import { relatedSessionView, relatedThreadViews, threadSideCapabilities, threadSubagentCapabilities } from "./related-state";

export const threadDisplays = new Map<any, any>();
export const cachedModelCatalogs = new Map<any, any>();
const modelCatalogMemoryCache: any = createTimestampedMemoryCache({ store: cachedModelCatalogs });
// 按 6072e9be6 恢复（LP-0068）：旧位置 assets/harness/core/stores.js & features/session/thread-cache.js:123-132
// 统一协议层与宿主注入的 readCache 实例，避免 app.js 与 protocol/core/stores.ts 各自持有独立未激活实例导致 thread 缓存无法落盘或双连接锁竞争。
const BIND_READ_CACHE = Symbol.for("elves.bindReadCache");
let activeReadCache: any = readCache;
export function bindReadCache(nextCache?: any): any {
  activeReadCache = nextCache || readCache;
  const bindShared = (readCache as Record<symbol, unknown> | null)?.[BIND_READ_CACHE];
  if (typeof bindShared === "function") bindShared(nextCache);
  return activeReadCache;
}
export function getActiveReadCache(): any {
  return activeReadCache;
}
// 软失效逻辑水印与写序号：追踪全量（按 scope）与单实例（按 [scope, cacheId]）软失效序号/时间戳及网络写序号，
// 防止在途 readCachedModelCatalog / restoreReadViews 吞掉软失效标记，并防止异步磁盘补标覆盖或误标脏并发新快照。
const modelCatalogSoftStaleAll = new Map<any, any>();
const modelCatalogSoftStaleByKey = new Map<any, any>();
const modelCatalogSoftStaleAllAt = new Map<any, any>();
const modelCatalogSoftStaleByKeyAt = new Map<any, any>();
const modelCatalogWriteSeq = new Map<any, any>();
export let readScope: any = null,
  readGeneration: any = 0,
  readingPositionTimer: any = null;
export function setReadScope(value?: any): any {
  return (readScope = value);
}
export function setReadGeneration(value?: any): any {
  return (readGeneration = value);
}
let readingPositionRevision: any = 0;
let restoredReadingPositionThreadId: string | null = null;
export function markRestoredReadingPositionThread(id: string | null): void {
  restoredReadingPositionThreadId = typeof id === "string" && id.trim() ? id.trim() : null;
}
export function consumeRestoredReadingPositionThread(id: string): boolean {
  const matched = restoredReadingPositionThreadId !== null && restoredReadingPositionThreadId === id;
  restoredReadingPositionThreadId = null;
  return matched;
}
export function threadEphemeralState(id?: any, value: any = null): any {
  const flags: any = [
    value?.ephemeral,
    value?.relatedView?.ephemeral,
    readMainSessionState().thread?.id === id ? readMainSessionState().thread?.ephemeral : undefined,
    relatedSessionView?.threadId === id ? relatedSessionView?.ephemeral : undefined,
    normalizeRelatedView(relatedThreadViews.get(id), id)?.ephemeral,
    readMainSessionState().selectedId === id ? recentHistoryPage?.ephemeral : undefined,
  ];
  return flags.includes(true) ? true : flags.includes(false) ? false : undefined;
}
export const RESTORABLE_THREAD_ID_RE = /^[A-Za-z0-9_-]{1,120}$/;
export const FAST_LAST_VIEW_STORAGE_KEY = "elves-last-view-v1";
export const FAST_LAST_VIEW_DEFAULT_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;

export interface FastLastViewStorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

export interface FastLastViewValue {
  readonly threadId: string | null;
  readonly scrollTop: number;
  readonly followMessages: boolean;
  readonly ephemeral?: boolean;
  readonly relatedView?: ReturnType<typeof normalizeRelatedView>;
  readonly anchor: { readonly key: string; readonly offset: number } | null;
}

export type FastLastViewReadResult = { readonly hit: true; readonly view: FastLastViewValue } | { readonly hit: false; readonly view: null };

function resolveFastLastViewStorage(custom?: FastLastViewStorageLike | null): FastLastViewStorageLike | null {
  if (custom !== undefined) return custom;
  try {
    return typeof globalThis !== "undefined" && globalThis.localStorage ? globalThis.localStorage : null;
  } catch {
    return null;
  }
}

function sanitizeFastLastView(value: any): FastLastViewValue {
  const threadId = typeof value?.threadId === "string" && RESTORABLE_THREAD_ID_RE.test(value.threadId) ? value.threadId : null;
  const scrollTop = typeof value?.scrollTop === "number" && Number.isFinite(value.scrollTop) && value.scrollTop >= 0 ? value.scrollTop : 0;
  const followMessages = typeof value?.followMessages === "boolean" ? value.followMessages : true;
  const relatedView = threadId ? normalizeRelatedView(value?.relatedView, threadId) : null;
  const rawAnchor = value?.anchor;
  const anchor =
    rawAnchor &&
    typeof rawAnchor === "object" &&
    typeof rawAnchor.key === "string" &&
    rawAnchor.key.length > 0 &&
    rawAnchor.key.length <= 256 &&
    typeof rawAnchor.offset === "number" &&
    Number.isFinite(rawAnchor.offset)
      ? { key: rawAnchor.key, offset: rawAnchor.offset }
      : null;
  return {
    threadId,
    scrollTop,
    followMessages,
    ...(typeof value?.ephemeral === "boolean" ? { ephemeral: value.ephemeral } : {}),
    ...(relatedView ? { relatedView } : {}),
    anchor,
  };
}

// ("view", "last") 的 localStorage 同步快读镜像：仅保存白名单轻量视图元数据（约 150B，不含正文或凭据），
// 与 IndexedDB 沿用相同的单 scope 归属校验与 7 天 TTL，让冷启动在拿到 cacheScope 的同一同步帧（+0ms）即可发起会话读取，
// 同时在移动端划掉后台进程瞬间借助同步写盘避免异步 IndexedDB 队列丢写。
export function readFastLastView(
  scope: string | null | undefined,
  options?: { readonly storage?: FastLastViewStorageLike | null; readonly now?: () => number },
): FastLastViewReadResult {
  const normalizedScope = typeof scope === "string" && scope.trim() && scope.length <= 1024 ? scope.trim() : null;
  if (!normalizedScope) return { hit: false, view: null };
  const storage = resolveFastLastViewStorage(options?.storage);
  if (!storage) return { hit: false, view: null };
  let raw: string | null;
  try {
    raw = storage.getItem(FAST_LAST_VIEW_STORAGE_KEY);
  } catch {
    return { hit: false, view: null };
  }
  if (!raw) return { hit: false, view: null };
  let record: any;
  try {
    record = JSON.parse(raw);
  } catch {
    try {
      storage.removeItem(FAST_LAST_VIEW_STORAGE_KEY);
    } catch {
      /* 清理损坏镜像失败不影响回退 IndexedDB。 */
    }
    return { hit: false, view: null };
  }
  if (!record || typeof record !== "object" || record.version !== 1 || record.scope !== normalizedScope) {
    return { hit: false, view: null };
  }
  const currentNow = typeof options?.now === "function" ? options.now() : Date.now();
  if (typeof record.expiresAt !== "number" || !Number.isFinite(record.expiresAt) || record.expiresAt <= currentNow) {
    try {
      storage.removeItem(FAST_LAST_VIEW_STORAGE_KEY);
    } catch {
      /* 忽略清理失败。 */
    }
    return { hit: false, view: null };
  }
  if (!record.view || typeof record.view !== "object" || Array.isArray(record.view)) {
    return { hit: false, view: null };
  }
  return { hit: true, view: sanitizeFastLastView(record.view) };
}

export function writeFastLastView(
  scope: string | null | undefined,
  value: any,
  options?: { readonly maxAge?: number; readonly storage?: FastLastViewStorageLike | null; readonly now?: () => number },
): boolean {
  const normalizedScope = typeof scope === "string" && scope.trim() && scope.length <= 1024 ? scope.trim() : null;
  if (!normalizedScope) return false;
  const storage = resolveFastLastViewStorage(options?.storage);
  if (!storage) return false;
  const maxAge =
    typeof options?.maxAge === "number" && Number.isFinite(options.maxAge) && options.maxAge > 0 ? options.maxAge : FAST_LAST_VIEW_DEFAULT_MAX_AGE_MS;
  const currentNow = typeof options?.now === "function" ? options.now() : Date.now();
  try {
    storage.setItem(
      FAST_LAST_VIEW_STORAGE_KEY,
      JSON.stringify({
        version: 1,
        scope: normalizedScope,
        expiresAt: currentNow + maxAge,
        view: sanitizeFastLastView(value),
      }),
    );
    return true;
  } catch {
    return false;
  }
}

export function clearFastLastView(scope?: string | null, options?: { readonly storage?: FastLastViewStorageLike | null }): boolean {
  const storage = resolveFastLastViewStorage(options?.storage);
  if (!storage) return false;
  const normalizedScope = typeof scope === "string" && scope.trim() ? scope.trim() : null;
  if (!normalizedScope) {
    try {
      storage.removeItem(FAST_LAST_VIEW_STORAGE_KEY);
      return true;
    } catch {
      return false;
    }
  }
  let raw: string | null;
  try {
    raw = storage.getItem(FAST_LAST_VIEW_STORAGE_KEY);
  } catch {
    return false;
  }
  if (!raw) return false;
  try {
    const record = JSON.parse(raw);
    if (record && typeof record === "object" && record.scope && record.scope !== normalizedScope) {
      return false;
    }
  } catch {
    /* JSON 损坏时一并清理。 */
  }
  try {
    storage.removeItem(FAST_LAST_VIEW_STORAGE_KEY);
    return true;
  } catch {
    return false;
  }
}

export function discardPersistentThreadDisplay(id?: any): any {
  const scope = readScope,
    generation = readGeneration,
    positionRevision = readingPositionRevision;
  if (!scope || scope !== privateInputScope(session)) return;
  // 同步阶段先校验并清空指向被删会话的 localStorage 镜像（明确写入 threadId: null 而非删除键），
  // 防止删会话后立即强杀进程时冷启动回退到尚未落盘的 IndexedDB 复活已删会话。
  const fastMirror = readFastLastView(scope);
  if (fastMirror.hit && fastMirror.view.threadId === id) {
    writeFastLastView(scope, { threadId: null });
  }
  void (async () => {
    // 并行同步发起 transcript 与 thread 移除，确保同一微任务周期内双键即进入清理队列。
    await Promise.all([Promise.resolve(activeReadCache.remove(scope, "transcript", id)), Promise.resolve(activeReadCache.remove(scope, "thread", id))]);
    if (typeof activeReadCache.get !== "function") return;
    const position = await activeReadCache.get(scope, "view", "last");
    if (
      generation === readGeneration &&
      scope === readScope &&
      scope === privateInputScope(session) &&
      positionRevision === readingPositionRevision &&
      position?.threadId === id
    ) {
      writeFastLastView(scope, { threadId: null });
      await activeReadCache.remove(scope, "view", "last");
    }
  })().catch(() => {});
}
export function persistentThreadDisplayAllowed(id?: any, value?: any): any {
  const ephemeral: any = threadEphemeralState(id, value);
  if (ephemeral === true) return false;
  const view: any =
    normalizeRelatedView(value?.relatedView, id) || normalizeRelatedView(relatedSessionView, id) || normalizeRelatedView(relatedThreadViews.get(id), id);
  const subagent: any =
    view?.kind === "subagent" ||
    value?.viewKind === "subagent" ||
    (readMainSessionState().thread?.id === id && readMainSessionState().thread.viewKind === "subagent");
  // 旧子代理快照没有原生生命周期标识，重新读取原生数据后再决定能否缓存。
  return view?.kind !== "side" && (!subagent || ephemeral === false);
}
export function cacheDisplayData(kind?: any, id?: any, value?: any, options?: any): any {
  if (!readScope || readScope !== privateInputScope(session)) return;
  if (["thread", "transcript", "view"].includes(kind)) {
    const threadId: any = kind === "view" ? value?.threadId : id;
    if (!persistentThreadDisplayAllowed(threadId, value) || value?.viewKind === "side" || relatedThreadViews.get(threadId)?.kind === "side") return;
  }
  if (kind === "sidebar") value = { ...value, sideThreadIds: [], unreadSideThreads: [] };
  if (kind === "view") {
    readingPositionRevision++;
    if (id === "last") writeFastLastView(readScope, value, { maxAge: options?.maxAge });
  }
  void activeReadCache.put(readScope, kind, id, value, options).catch(() => {});
}
export function threadDisplayKey(id?: any): any {
  return JSON.stringify([privateInputScope(session), id]);
}
export function currentThreadDisplay(): any {
  if (!readMainSessionState().selectedId) return null;
  const cached: any = threadDisplays.get(threadDisplayKey(readMainSessionState().selectedId));
  return readMainSessionState().thread?.id === readMainSessionState().selectedId ? { ...cached, ...readMainSessionState().thread } : cached || null;
}
function ownsWorkspaceCache(scope?: any, kind?: any): any {
  return !!scope && scope === readScope && scope === privateInputScope(session) && ["workspace-list", "workspace-detail"].includes(kind);
}
export const workspaceViewCache: any = {
  async get(scope?: any, kind?: any, id?: any): Promise<any> {
    if (!ownsWorkspaceCache(scope, kind)) return null;
    const generation = readGeneration;
    const value = await activeReadCache.get(scope, kind, id);
    return generation === readGeneration && ownsWorkspaceCache(scope, kind) ? value : null;
  },
  put(scope?: any, kind?: any, id?: any, value?: any): any {
    return ownsWorkspaceCache(scope, kind) ? activeReadCache.put(scope, kind, id, value) : Promise.resolve(false);
  },
  remove(scope?: any, kind?: any, id?: any): any {
    return ownsWorkspaceCache(scope, kind) ? activeReadCache.remove(scope, kind, id) : Promise.resolve();
  },
};
export const relatedMenuCache: any = {
  async get(scope?: any, id?: any): Promise<any> {
    if (!scope || scope !== readScope || scope !== privateInputScope(session)) return null;
    const generation = readGeneration;
    const value = await activeReadCache.get(scope, "session-menu", id);
    return generation === readGeneration && scope === readScope && scope === privateInputScope(session) ? value : null;
  },
  put(scope?: any, id?: any, value?: any): any {
    return scope && scope === readScope && scope === privateInputScope(session)
      ? activeReadCache.put(scope, "session-menu", id, value)
      : Promise.resolve(false);
  },
  remove(scope?: any, id?: any): any {
    return scope && scope === readScope && scope === privateInputScope(session) ? activeReadCache.remove(scope, "session-menu", id) : Promise.resolve();
  },
};
// 用户要求模型能力共用目录；缺失 Fast 元数据或未过滤 Ultra 的早期旧缓存（< minDisplayableModelCatalogVersion）必须拒收重读。
// 架构升级（SWR 兼容降级）：v7 及以上结构兼容的旧版本快照允许先安全降级展示（保守归零未核对的 Ultra / Fast / nativeCapabilities）
// 并标记 needsRevalidate=true 促使后台静默刷新，避免客户端升级后新会话重新回退到“正在读取模型…”。
// 启动恢复（thread-display.js）与切换实例时先读已有目录（OPT-001）共用这一份校验，避免两处标准分叉。
export function validModelCatalogSnapshot(saved?: any): any {
  return Boolean(normalizeCachedModelCatalog(saved));
}
export function isValidModelCatalogEntry(model?: any): any {
  return Boolean(
    model &&
      typeof model.model === "string" &&
      (model.hiddenByInstance == null || typeof model.hiddenByInstance === "boolean") &&
      (model.supportedReasoningEfforts == null || Array.isArray(model.supportedReasoningEfforts)),
  );
}
export function normalizeCachedModelCatalog(saved?: any): any {
  if (
    !saved ||
    typeof saved !== "object" ||
    !Array.isArray(saved.models) ||
    !saved.models.every(isValidModelCatalogEntry) ||
    !catalogWithinMaxAge(saved, catalogFallbackMs)
  ) {
    return null;
  }
  if (saved.version === modelCatalogCacheVersion) {
    return saved.needsRevalidate === true ? saved : { ...saved, needsRevalidate: false };
  }
  const minDisplayVersion: any = typeof minDisplayableModelCatalogVersion === "number" ? minDisplayableModelCatalogVersion : 7;
  if (
    modelCatalogCacheVersion >= minDisplayVersion &&
    Number.isInteger(saved.version) &&
    saved.version >= minDisplayVersion &&
    saved.version < modelCatalogCacheVersion
  ) {
    // 兼容降级期间保守收紧需核对的能力标志：过滤 Ultra、隐藏未确认 Fast 与 AGY 动态命令能力，待后台强刷回包后恢复精确值。
    const safeModels: any = filterModelUltraReasoningEfforts(saved.models);
    const prevCaps: any = saved.defaults?.nativeCapabilities;
    const safeDefaults: any = {
      model: saved.defaults?.model || "",
      reasoningEffort: saved.defaults?.reasoningEffort === "ultra" ? "" : saved.defaults?.reasoningEffort || "",
      nativeCapabilities: prevCaps && typeof prevCaps === "object" ? { compact: prevCaps.compact === true, goal: false } : undefined,
      fastModeAvailability: undefined,
      fastModeOwner: saved.defaults?.fastModeOwner,
      fastModelAliases: saved.defaults?.fastModelAliases,
    };
    return {
      version: saved.version,
      loadedAt: saved.loadedAt,
      models: safeModels,
      defaults: safeDefaults,
      needsRevalidate: true,
    };
  }
  return null;
}
export function modelCatalogCacheKey(contextKey?: any): any {
  return contextKey === "codex" || contextKey === "codex:local" ? "global" : contextKey;
}
export function hasPersistentModelCatalogReader(scope: any = privateInputScope(session)): any {
  return !!scope && scope === readScope && scope === privateInputScope(session);
}
function modelCatalogMemoryKey(owner?: any, cacheId?: any): any {
  return JSON.stringify([owner, cacheId]);
}
function softStaleWatermark(owner?: any, cacheId?: any): any {
  const scopeSeq: any = typeof modelCatalogSoftStaleAll !== "undefined" ? modelCatalogSoftStaleAll.get(owner) || 0 : 0;
  const keySeq: any = typeof modelCatalogSoftStaleByKey !== "undefined" ? modelCatalogSoftStaleByKey.get(modelCatalogMemoryKey(owner, cacheId)) || 0 : 0;
  return `${scopeSeq}:${keySeq}`;
}
function latestSoftStaleAt(owner?: any, cacheId?: any): any {
  const allAt: any = typeof modelCatalogSoftStaleAllAt !== "undefined" ? modelCatalogSoftStaleAllAt.get(owner) || 0 : 0;
  const keyAt: any = typeof modelCatalogSoftStaleByKeyAt !== "undefined" ? modelCatalogSoftStaleByKeyAt.get(modelCatalogMemoryKey(owner, cacheId)) || 0 : 0;
  return Math.max(allAt, keyAt);
}
export function captureModelCatalogRestoreState(scope?: any): any {
  const evictVersions: any =
    typeof modelCatalogMemoryCache.snapshotEvictVersions === "function" ? modelCatalogMemoryCache.snapshotEvictVersions() : new Map<any, any>();
  const writeSeqs = new Map<any, any>();
  if (typeof cachedModelCatalogs !== "undefined" && evictVersions.size === 0) {
    for (const memKey of cachedModelCatalogs.keys()) {
      evictVersions.set(memKey, modelCatalogMemoryCache.getEvictVersion(memKey));
    }
  }
  if (typeof modelCatalogWriteSeq !== "undefined") {
    for (const [memKey, seq] of modelCatalogWriteSeq.entries()) writeSeqs.set(memKey, seq);
  }
  return {
    scope,
    globalEvictVersion: modelCatalogMemoryCache.getGlobalEvictVersion(),
    softStaleAllSeq: typeof modelCatalogSoftStaleAll !== "undefined" ? modelCatalogSoftStaleAll.get(scope) || 0 : 0,
    evictVersions,
    writeSeqs,
  };
}
export function restoreCachedModelCatalogEntry(scope?: any, contextKey?: any, value?: any, captured: any = null): any {
  if (!scope || scope !== readScope || scope !== privateInputScope(session) || typeof contextKey !== "string" || !contextKey) {
    return null;
  }
  const normalized: any = normalizeCachedModelCatalog(value);
  if (!normalized) return null;
  const cacheId: any = modelCatalogCacheKey(contextKey);
  const memKey: any = modelCatalogMemoryKey(scope, cacheId);
  if (captured) {
    if (modelCatalogMemoryCache.getGlobalEvictVersion() !== captured.globalEvictVersion) return null;
    const prevEvict: any = captured.evictVersions?.get(memKey) || 0;
    if (modelCatalogMemoryCache.getEvictVersion(memKey) !== prevEvict) return null;
    const prevWrite: any = captured.writeSeqs?.get(memKey) || 0;
    const curWrite: any = typeof modelCatalogWriteSeq !== "undefined" ? modelCatalogWriteSeq.get(memKey) || 0 : 0;
    if (curWrite !== prevWrite) return null;
  }
  const staleAt: any = latestSoftStaleAt(scope, cacheId);
  const scopeSoftStaleChanged: any =
    Boolean(captured) && typeof modelCatalogSoftStaleAll !== "undefined" && (modelCatalogSoftStaleAll.get(scope) || 0) !== captured.softStaleAllSeq;
  const effective: any =
    scopeSoftStaleChanged || (staleAt > 0 && Number(normalized.loadedAt) <= staleAt) ? { ...normalized, needsRevalidate: true } : normalized;
  modelCatalogMemoryCache.put(memKey, effective, { force: false });
  return effective;
}
export function applyCachedModelCatalog(saved?: any): any {
  const normalized: any = normalizeCachedModelCatalog(saved) || saved;
  setModels(normalized.models);
  setModelDefaults({
    model: normalized.defaults?.model || "",
    reasoningEffort: normalized.defaults?.reasoningEffort || "",
    nativeCapabilities: normalized.defaults?.nativeCapabilities,
    fastModeAvailability: normalized.defaults?.fastModeAvailability,
    fastModeOwner: normalized.defaults?.fastModeOwner,
    fastModelAliases: normalized.defaults?.fastModelAliases,
  });
  setModelsLoadedAt(normalized.loadedAt);
  setModelsNeedsRevalidate(normalized.needsRevalidate === true);
  setModelLoadError("");
  syncMainModelCatalogMirror();
}
// 用户要求（OPT-001）：新建会话与切换实例优先同步命中已恢复的实例模型目录，避免同步渲染首帧闪出“模型信息暂不可用”或“正在读取模型…”。
// 内存热缓存严格按授权 scope 隔离并在每次读取时复核 normalizeCachedModelCatalog；设置保存/失效统一经 removeCachedModelCatalog 同步驱逐。
export function peekCachedModelCatalog(contextKey?: any): any {
  const owner: any = privateInputScope(session);
  if (!owner || owner !== readScope || typeof contextKey !== "string" || !contextKey) return null;
  const cacheId: any = modelCatalogCacheKey(contextKey);
  const saved: any = modelCatalogMemoryCache.peek(modelCatalogMemoryKey(owner, cacheId), validModelCatalogSnapshot);
  return saved ? normalizeCachedModelCatalog(saved) : null;
}
export function rememberCachedModelCatalog(contextKey?: any, snapshot?: any, { persist = true, maxAge = catalogFallbackMs, force = false }: any = {}): any {
  if (typeof contextKey !== "string" || !contextKey) return;
  const cacheId: any = modelCatalogCacheKey(contextKey);
  const owner: any = privateInputScope(session);
  const normalized: any = normalizeCachedModelCatalog(snapshot);
  if (owner && owner === readScope && normalized) {
    const memKey: any = modelCatalogMemoryKey(owner, cacheId);
    if (typeof modelCatalogWriteSeq !== "undefined") {
      modelCatalogWriteSeq.set(memKey, (modelCatalogWriteSeq.get(memKey) || 0) + 1);
    }
    modelCatalogMemoryCache.put(memKey, normalized, { force });
  }
  if (persist && snapshot && snapshot.version === modelCatalogCacheVersion) {
    cacheDisplayData("models", cacheId, snapshot, { maxAge });
  }
}
export function removeCachedModelCatalog(scope?: any, targetId?: any): any {
  if (!scope || typeof targetId !== "string" || !targetId) return Promise.resolve();
  const cacheId: any = modelCatalogCacheKey(targetId);
  modelCatalogMemoryCache.evict(modelCatalogMemoryKey(scope, cacheId));
  return activeReadCache.remove(scope, "models", cacheId);
}
export function clearCachedModelCatalogs(scope?: any, fallbackTargets: any = []): any {
  if (!scope) return Promise.resolve();
  modelCatalogMemoryCache.evictByPredicate((key: any) => {
    try {
      return JSON.parse(key)[0] === scope;
    } catch {
      return false;
    }
  });
  if (typeof activeReadCache?.invalidate === "function") {
    return activeReadCache.invalidate(scope, "models");
  }
  return Promise.all(
    (Array.isArray(fallbackTargets) ? fallbackTargets : []).map((target: any) =>
      activeReadCache.remove(scope, "models", modelCatalogCacheKey(target)).catch(() => {}),
    ),
  );
}
export async function backfillStaleDiskModelCache({ readEntries, isCurrent, updatedIds = null, canBackfill, persistStale }: any): Promise<any> {
  const entries = await readEntries();
  if (!isCurrent()) return;
  for (const entry of Array.isArray(entries) ? entries : []) {
    if (!entry || typeof entry.id !== "string" || updatedIds?.has?.(entry.id)) continue;
    if (!canBackfill(entry.id, entry.value)) continue;
    await persistStale(entry.id, { ...entry.value, needsRevalidate: true });
  }
}
// 软失效：保留当前可展示的模型目录并打上 needsRevalidate 标记，同时仅在剩余有效期内回写持久化快照（绝不延长 7 天回退上限），
// 并同步推进软失效水印、补标尚未加载进 L1 内存的磁盘记录，使服务重启（epoch 变更）或 CLI 升级后无需清空界面且不漏标任何实例。
export function markCachedModelCatalogStale(scope?: any, targetId: any = null): any {
  if (!scope) return Promise.resolve();
  const staleStartedAt: any = Date.now();
  const targetCacheId: any = typeof targetId === "string" && targetId ? modelCatalogCacheKey(targetId) : null;
  if (targetCacheId) {
    const mk: any = modelCatalogMemoryKey(scope, targetCacheId);
    if (typeof modelCatalogSoftStaleByKey !== "undefined") {
      modelCatalogSoftStaleByKey.set(mk, (modelCatalogSoftStaleByKey.get(mk) || 0) + 1);
    }
    if (typeof modelCatalogSoftStaleByKeyAt !== "undefined") {
      modelCatalogSoftStaleByKeyAt.set(mk, Math.max(modelCatalogSoftStaleByKeyAt.get(mk) || 0, staleStartedAt));
    }
  } else {
    if (typeof modelCatalogSoftStaleAll !== "undefined") {
      modelCatalogSoftStaleAll.set(scope, (modelCatalogSoftStaleAll.get(scope) || 0) + 1);
    }
    if (typeof modelCatalogSoftStaleAllAt !== "undefined") {
      modelCatalogSoftStaleAllAt.set(scope, Math.max(modelCatalogSoftStaleAllAt.get(scope) || 0, staleStartedAt));
    }
  }
  const writeSeqSnapshot = new Map<any, any>(typeof modelCatalogWriteSeq !== "undefined" ? modelCatalogWriteSeq.entries() : []);
  const globalEvictSnapshot: any = modelCatalogMemoryCache.getGlobalEvictVersion();
  const evictSnapshot: any =
    typeof modelCatalogMemoryCache.snapshotEvictVersions === "function" ? modelCatalogMemoryCache.snapshotEvictVersions() : new Map<any, any>();
  const persistStale = (cacheId?: any, record?: any) => {
    if (!record || record.version !== modelCatalogCacheVersion) return null;
    if (scope !== readScope || scope !== privateInputScope(session) || typeof activeReadCache?.put !== "function") return null;
    const remainingMs: any = Math.max(0, (Number(record.loadedAt) || 0) + catalogFallbackMs - Date.now());
    if (remainingMs <= 0) return null;
    return activeReadCache.put(scope, "models", cacheId, record, { maxAge: remainingMs }).catch(() => {});
  };
  const updatedIds = new Set<any>();
  const persistTasks: any = [];
  for (const [memKey, record] of [...cachedModelCatalogs.entries()]) {
    let parsed: any;
    try {
      parsed = JSON.parse(memKey);
    } catch {
      continue;
    }
    if (!Array.isArray(parsed) || parsed[0] !== scope) continue;
    const cacheId: any = parsed[1];
    if (targetCacheId && cacheId !== targetCacheId) continue;
    if (!record || !validModelCatalogSnapshot(record)) continue;
    updatedIds.add(cacheId);
    const staleRecord: any = record.needsRevalidate === true ? record : { ...record, needsRevalidate: true };
    modelCatalogMemoryCache.put(memKey, staleRecord, { force: true });
    const task: any = persistStale(cacheId, staleRecord);
    if (task) persistTasks.push(task);
  }
  const canBackfillDiskRecord = (cacheId?: any, disk?: any) => {
    if (!disk || disk.needsRevalidate === true || !validModelCatalogSnapshot(disk)) return false;
    // 防并发硬失效复活或新快照回滚：若异步读盘窗口内发生全量/单实例硬驱逐、
    // 或磁盘记录采集时间不早于本次软失效开始时刻、或期间已有更晚的网络写入，立即跳过补标。
    if (modelCatalogMemoryCache.getGlobalEvictVersion() !== globalEvictSnapshot) return false;
    if (Number(disk.loadedAt) >= staleStartedAt) return false;
    const memKey: any = modelCatalogMemoryKey(scope, cacheId);
    const prevEvict: any = evictSnapshot.get(memKey) || 0;
    if (modelCatalogMemoryCache.getEvictVersion(memKey) !== prevEvict) return false;
    const prevSeq: any = writeSeqSnapshot.get(memKey) || 0;
    const curSeq: any = typeof modelCatalogWriteSeq !== "undefined" ? modelCatalogWriteSeq.get(memKey) || 0 : 0;
    if (curSeq !== prevSeq) return false;
    const mem: any = cachedModelCatalogs.get(memKey);
    if (mem && Number(mem.loadedAt) >= staleStartedAt) return false;
    return true;
  };
  // 补标尚在 IndexedDB 中但未预热进 L1 的记录，避免后续切入该实例时读到未标脏的 55 分钟新鲜快照。
  if (scope === readScope && scope === privateInputScope(session)) {
    const generation = readGeneration;
    const isCurrentBackfill = () => generation === readGeneration && scope === readScope && scope === privateInputScope(session);
    if (targetCacheId && !updatedIds.has(targetCacheId) && typeof activeReadCache?.get === "function") {
      persistTasks.push(
        backfillStaleDiskModelCache({
          readEntries: async () => [{ id: targetCacheId, value: await activeReadCache.get(scope, "models", targetCacheId).catch(() => null) }],
          isCurrent: isCurrentBackfill,
          canBackfill: canBackfillDiskRecord,
          persistStale,
        }),
      );
    } else if (!targetCacheId && typeof activeReadCache?.list === "function") {
      persistTasks.push(
        backfillStaleDiskModelCache({
          readEntries: () => activeReadCache.list(scope, "models").catch(() => []),
          isCurrent: isCurrentBackfill,
          updatedIds,
          canBackfill: canBackfillDiskRecord,
          persistStale,
        }),
      );
    }
  }
  return Promise.all(persistTasks);
}
// 统一软/硬模型目录失效协调入口：
// 一次性收口 L1 热缓存、L2 IndexedDB、运行态 modelCatalogByKey、主面板镜像与跨实例侧边面板通知，
// 避免设置保存、CLI 升级与跨端事件同步各自拼装零散清理调用而遗漏任意一层状态。
export function invalidateModelCatalog(scope?: any, { mode = "hard", instanceId = null, fallbackTargets = [], notifySidePanes = true }: any = {}): any {
  const targetKey: any = typeof instanceId === "string" && instanceId ? (instanceId === "codex:local" ? "codex" : instanceId) : null;
  let diskTask: any = Promise.resolve();
  if (mode === "soft") {
    if (scope) diskTask = markCachedModelCatalogStale(scope, instanceId).catch(() => {});
    markModelCatalogEntriesStale(targetKey);
  } else if (targetKey) {
    if (scope) diskTask = removeCachedModelCatalog(scope, instanceId).catch(() => {});
    bumpModelSettingsVersion(targetKey);
    removeModelCatalogEntry(targetKey);
    // 单实例硬失效命中当前主面板实例时，只清空主面板全局镜像，绝不调用 invalidateModelSettings() 误杀其他无关实例的缓存与在途请求。
    if (typeof modelsScope === "string" && targetKey === modelsScope) {
      resetMainModelCatalogMirror();
    }
  } else {
    if (scope) diskTask = clearCachedModelCatalogs(scope, fallbackTargets).catch(() => {});
    invalidateModelSettings();
  }
  if (notifySidePanes) {
    notifySidePanesModelsUpdated();
  }
  return diskTask;
}
// 读取某个实例上次成功保存的模型目录（codex 本机用 global 键）。只返回通过校验、仍在可用期内的快照；
// 缓存损坏、读缓存被旧标签页锁住或超过 150ms 都当作没有，调用方继续走网络，不能因此阻塞选择或发送。
export async function readCachedModelCatalog(contextKey?: any): Promise<any> {
  const owner: any = privateInputScope(session),
    generation = readGeneration;
  if (!owner || owner !== readScope || typeof contextKey !== "string" || !contextKey) return null;
  const cacheId: any = modelCatalogCacheKey(contextKey);
  const startWatermark: any = softStaleWatermark(owner, cacheId);
  const raw = await modelCatalogMemoryCache.readThroughDisk(
    modelCatalogMemoryKey(owner, cacheId),
    async () => {
      const disk = await optionalCachedRead(activeReadCache.get(owner, "models", cacheId), 150);
      const normalized: any = disk ? normalizeCachedModelCatalog(disk) : null;
      if (!normalized) return null;
      // 无论软失效发生在读盘途中（watermark 变化），还是读盘抢在异步磁盘补标落盘前（loadedAt <= staleAt），
      // 均强制补标 needsRevalidate 彻底堵死 TOCTOU 窗口。
      const staleAt: any = latestSoftStaleAt(owner, cacheId);
      return softStaleWatermark(owner, cacheId) !== startWatermark || (staleAt > 0 && Number(normalized.loadedAt) <= staleAt)
        ? { ...normalized, needsRevalidate: true }
        : normalized;
    },
    {
      validator: validModelCatalogSnapshot,
      isCurrent: () => generation === readGeneration && owner === readScope && owner === privateInputScope(session),
    },
  );
  return raw ? normalizeCachedModelCatalog(raw) : null;
}
// 启动首读与实例列表就绪后静默把各已启用实例的持久模型目录预热进内存热缓存（仅本地只读，不发网络、不阻塞首屏），
// 使新建会话切到 Claude / Antigravity 时同步帧即可直接展示历史缓存。
export function warmCachedModelCatalogs(instanceIds: any = []): any {
  const owner: any = privateInputScope(session);
  if (!owner || owner !== readScope || !Array.isArray(instanceIds)) return;
  for (const id of instanceIds) {
    if (typeof id !== "string" || !id) continue;
    const contextKey: any = id === "codex:local" ? "codex" : id;
    if (peekCachedModelCatalog(contextKey)) continue;
    void readCachedModelCatalog(contextKey).catch(() => {});
  }
}
// 表单类入口（如提示词优化设置）按实例 ID 取同一份目录；本机 Codex 的缓存键与输入区一致（codex → global）。
export function readCachedInstanceModels(instanceId?: any): any {
  return readCachedModelCatalog(instanceId === "codex:local" ? "codex" : instanceId);
}
export async function optionalCachedRead(task?: any, timeout: any = 250): Promise<any> {
  let timer: any;
  try {
    return await Promise.race([
      task.catch(() => null),
      new Promise((resolve: any) => {
        timer = setTimeout(() => resolve(null), timeout);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}
export function readingPosition(): any {
  const root: any = $("#messages"),
    scrollRoot: any = root?.querySelector?.('[role="log"]') || root,
    anchor: any = root && visibleMessageAnchor(root);
  const ephemeral: any = threadEphemeralState(readMainSessionState().selectedId);
  return {
    threadId: readMainSessionState().selectedId,
    scrollTop: scrollRoot?.scrollTop || 0,
    followMessages: readMainSessionState().followMessages,
    ...(typeof ephemeral === "boolean" ? { ephemeral } : {}),
    ...(relatedSessionView ? { relatedView: normalizeRelatedView(relatedSessionView, readMainSessionState().selectedId) } : {}),
    anchor: anchor?.key ? { key: anchor.key, offset: anchor.offset } : null,
  };
}
function isIndependentSessionWindow(): boolean {
  if (typeof document !== "undefined" && document.documentElement?.dataset?.sessionWindow === "true") return true;
  if (typeof location !== "undefined" && typeof location.search === "string") {
    return new URLSearchParams(location.search).get("sessionWindow") === "1";
  }
  return false;
}
export function rememberReadingPosition(position: any = null, options?: { readonly allowClear?: boolean }): any {
  clearTimeout(readingPositionTimer);
  readingPositionTimer = null;
  // 桌面独立会话窗口（?sessionWindow=1）不写入主窗口共享的 ("view", "last")，防止独立窗口劫持主窗口下次冷启动恢复目标。
  if (isIndependentSessionWindow()) return;
  const nextPosition = position && position.threadId === readMainSessionState().selectedId ? position : readingPosition();
  // 仅显式切入新建会话（allowClear: true）才允许写入 { threadId: null }；
  // 冷启动恢复未落地或超时被动停留在新建页时，visibilitychange / pagehide 等被动保存不得把原会话覆写清空。
  if (!nextPosition?.threadId && options?.allowClear !== true) return;
  restoredReadingPositionThreadId = null;
  cacheDisplayData("view", "last", nextPosition);
}
export function scheduleReadingPosition(): any {
  if (isIndependentSessionWindow()) return;
  clearTimeout(readingPositionTimer);
  readingPositionTimer = setTimeout(rememberReadingPosition, 500);
}
export function cachedReadingPosition(snapshot?: any, position?: any): any {
  const anchor: any = position?.anchor;
  const containsAnchor: any =
    anchor && snapshot.turns.some((turn: any) => Array.isArray(turn?.items) && turn.items.some((item: any) => `${turn.id}:${item?.id}` === anchor.key));
  if (!position || position.followMessages || (anchor && !containsAnchor) || (snapshot.cacheWindowOnly && !containsAnchor))
    return { followMessages: true, scrollTop: 0, anchor: null };
  return { followMessages: false, scrollTop: position.scrollTop || 0, anchor: containsAnchor ? anchor : null };
}
export function sidebarSnapshot(value?: any): any {
  // 保留最后确认的优先事项显示；本地冷启动缓存不携带允许清除的状态证据与进程内代次（防服务重启后代次归零误判过期）。
  const { unreadSideThreads, recentPriorityClearableIds, recentPriorityClearableComplete, priorityRevision, priorityEpoch, ...snapshot } = value;
  // 用户要求项目对齐桌面已保存项目；升级后的离线缓存也只保留已保存项目，旧合成项目的会话回到最近列表。
  const projects: any = value.projects.filter((project: any) => !project.synthetic);
  const projectIds = new Set<any>(projects.map((project: any) => project.id));
  const displayThread = (item: any) => {
    // 用户要求占用和后台执行均由本次原生读取确认；冷启动缓存不能恢复旧锁、旧后台任务或旧面板状态。
    // 同时标记 statusUnverified，防止冷启动缓存或 mergeIncompleteSidebar 合并的旧条目在状态优先排序中被误判为空闲已读。
    const {
      status,
      priority,
      hasUnreadTurn,
      sideThreadAttention,
      requests,
      queuedMessages,
      queuedEdits,
      hasActiveQueue,
      externalWriter,
      displayStatus,
      backgroundTasks,
      backgroundTaskItems,
      ...display
    } = item;
    if (value.nativeBridge === "harness" && display.projectId && !projectIds.has(display.projectId)) display.projectId = null;
    display.statusUnverified = true;
    return display;
  };
  return {
    ...snapshot,
    statusAuthoritative: false,
    recent: value.recent.map(displayThread),
    pinnedThreads: value.pinnedThreads.map(displayThread),
    projects: projects.map((project: any) => ({ ...project, threads: project.threads.map(displayThread) })),
  };
}
export function clearReadViews(): any {
  const previousScope = readScope;
  readScope = null;
  readGeneration++;
  threadDisplays.clear();
  modelCatalogMemoryCache.clear();
  modelCatalogSoftStaleAll.clear();
  modelCatalogSoftStaleByKey.clear();
  modelCatalogSoftStaleAllAt.clear();
  modelCatalogSoftStaleByKeyAt.clear();
  modelCatalogWriteSeq.clear();
  clearModelCatalogEntries();
  threadSubagentCapabilities.clear();
  if (typeof threadSideCapabilities !== "undefined" && threadSideCapabilities) {
    threadSideCapabilities.clear();
  }
  clearTimeout(readingPositionTimer);
  readingPositionTimer = null;
  restoredReadingPositionThreadId = null;
  skillCatalogs.clear();
  skillScopeAliases.clear();
  for (const request of skillCatalogRequests.values()) request?.controller?.abort();
  skillCatalogRequests.clear();
  setSkillCatalogRevision(skillCatalogRevision + 1);
  if (typeof skillCatalogHydrating !== "undefined") skillCatalogHydrating.clear();
  if (typeof skillCatalogPendingPromotions !== "undefined") skillCatalogPendingPromotions.clear();
  if (typeof skillCatalogFailures !== "undefined") skillCatalogFailures.clear();
  skillCatalogRetryAt.clear();
  stopCatalogRefresh();
  setGlobalSkillChoices([]);
  setGlobalSkillsLoadedAt(0);
  setGlobalSkillEpoch("");
  setGlobalSkillsInvalidated(false);
  setAppliedSkillCatalog(setAppliedGlobalSkills(null));
  // 换授权后同步重置主面板 Skill 镜像、加载态与历史消息加载标记，防止授权 B 复用授权 A 已作废的 skillLoading 或回退读到残留 skillChoices。
  setSkillChoices([]);
  setSkillScope("");
  setSkillLoading(null);
  setSkillLoadVersion(skillLoadVersion + 1);
  setSkillRenderVersion(skillRenderVersion + 1);
  setMessageSkillLoadScope("");
  setModelsRetryAt(0);
  modelsPromise?.controller?.abort();
  setModels([]);
  setModelsPromise(null);
  setModelsLoadedAt(0);
  setModelsNeedsRevalidate(false);
  setModelDefaults({ model: "", reasoningEffort: "" });
  setModelLoadError("");
  setModelsScope("");
  clearFastLastView(previousScope);
  return activeReadCache.clear(previousScope).catch(() => {});
}
