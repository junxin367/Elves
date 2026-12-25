import { readMainSessionState } from "../core/pane-registry";
import { session, setSidebar, getSidebar } from "../core/state";
import { readCache } from "../core/stores";
import { contextUsage, normalizeComposerMetrics } from "../composer/metrics";
import { modelsLoadedAt, modelsScope } from "../composer/options-state";
import {
  catalogFallbackMs,
  catalogWithinMaxAge,
  setGlobalSkillChoices,
  setGlobalSkillEpoch,
  setGlobalSkillsInvalidated,
  setGlobalSkillsLoadedAt,
  validCachedSkill,
} from "../composer/skill-catalog";
import { applyThreadSettingsUpdate, evaluateQueueSnapshot } from "../conversation/session-model";
import { reconcileSentMessageDisplays } from "../queue/sent-display";
import { conversationBackend, normalizeRelatedView, privateInputScope, validRelatedThreadId } from "./capabilities";
import { relatedHistoryKey, threadSideCapabilities, threadSubagentCapabilities } from "./related-state";
import {
  applyCachedModelCatalog,
  cacheDisplayData,
  captureModelCatalogRestoreState,
  currentThreadDisplay,
  discardPersistentThreadDisplay,
  getActiveReadCache,
  optionalCachedRead,
  persistentThreadDisplayAllowed,
  readGeneration,
  readScope,
  rememberCachedModelCatalog,
  restoreCachedModelCatalogEntry,
  setReadGeneration,
  setReadScope,
  sidebarSnapshot,
  threadDisplayKey,
  threadDisplays,
  threadEphemeralState,
  validModelCatalogSnapshot,
} from "./thread-cache";
import { threadDeleted } from "../sidebar/deletion-state";
const syncRelatedModelDisplay = (_value?: any) => {};

export function rememberThreadDisplay(value: any = readMainSessionState().thread, { persist = true }: any = {}): any {
  if (
    !session ||
    !validRelatedThreadId(value?.id) ||
    threadDeleted(value.id) ||
    value.sideThreadClosed ||
    (value.model != null && typeof value.model !== "string") ||
    (value.reasoningEffort != null && typeof value.reasoningEffort !== "string")
  )
    return null;
  const key: any = threadDisplayKey(value.id);
  value = { ...threadDisplays.get(key), ...value };
  const usage: any = contextUsage(value.tokenUsage),
    ephemeral: any = threadEphemeralState(value.id, value);
  // 缓存目标和队列的展示数据；审批、权限及写操作仍使用重新读取的会话。
  const display: any = {
    id: value.id,
    backend: conversationBackend(value),
    ...(value.instanceId
      ? { instanceId: value.instanceId, instanceLabel: value.instanceLabel, wslDistribution: value.wslDistribution, wslUser: value.wslUser }
      : {}),
    model: value.model || "",
    reasoningEffort: value.reasoningEffort || "",
    ...(typeof value.fastMode === "boolean" ? { fastMode: value.fastMode } : {}),
    ...(typeof value.permissionMode === "string" ? { permissionMode: value.permissionMode } : {}),
    ...(Number.isSafeInteger(value.permissionRevision) ? { permissionRevision: value.permissionRevision } : {}),
    ...(value.nativeSettings && typeof value.nativeSettings === "object" ? { nativeSettings: value.nativeSettings } : {}),
    ...(normalizeComposerMetrics(value.sessionMetrics) ? { sessionMetrics: normalizeComposerMetrics(value.sessionMetrics) } : {}),
    // 用户要求缺容量时仍保留真实最后请求用量；缓存不能把已知 Token 一并丢掉，也不能伪造百分比。
    tokenUsage:
      usage ||
      (typeof value.tokenUsage?.last?.totalTokens === "number" && Number.isFinite(value.tokenUsage.last.totalTokens) && value.tokenUsage.last.totalTokens >= 0)
        ? {
            modelContextWindow: usage?.total ?? null,
            // 用户要求模型容量缺失时使用配置压缩窗口；缓存所用分母和用量，百分比统一按 Codex 原有规则重算。
            ...(typeof value.tokenUsage.model === "string" ? { model: value.tokenUsage.model } : {}),
            ...(value.tokenUsage.modelContextWindowSource ? { modelContextWindowSource: value.tokenUsage.modelContextWindowSource } : {}),
            ...(value.tokenUsage.compaction && typeof value.tokenUsage.compaction === "object"
              ? {
                  compaction: {
                    windowTokens: value.tokenUsage.compaction.windowTokens,
                    triggerPercent: value.tokenUsage.compaction.triggerPercent,
                  },
                }
              : {}),
            last: { totalTokens: value.tokenUsage.last.totalTokens },
          }
        : null,
    ...(Object.hasOwn(value, "goal") ? { goal: value.goal } : {}),
    ...(Object.hasOwn(value, "lastTurnOutcome") ? { lastTurnOutcome: value.lastTurnOutcome } : {}),
    ...(Array.isArray(value.queuedMessages) ? { queuedMessages: value.queuedMessages } : {}),
    ...(Object.hasOwn(value, "queueSnapshotVersion") ? { queueSnapshotVersion: value.queueSnapshotVersion } : {}),
    ...(typeof ephemeral === "boolean" ? { ephemeral } : {}),
    ...(typeof value.capabilities?.subagents === "boolean" || typeof value.capabilities?.sideThreads === "boolean"
      ? {
          capabilities: {
            ...(typeof value.capabilities?.subagents === "boolean" ? { subagents: value.capabilities.subagents } : {}),
            ...(typeof value.capabilities?.sideThreads === "boolean" ? { sideThreads: value.capabilities.sideThreads } : {}),
          },
        }
      : {}),
    ...(["side", "subagent"].includes(value.viewKind) ? { viewKind: value.viewKind } : {}),
  };
  threadDisplays.delete(key);
  threadDisplays.set(key, display);
  while (threadDisplays.size > 32) threadDisplays.delete(threadDisplays.keys().next().value);
  if (typeof display.capabilities?.subagents === "boolean") {
    threadSubagentCapabilities.delete(key);
    threadSubagentCapabilities.set(key, display.capabilities.subagents);
    while (threadSubagentCapabilities.size > 64) {
      threadSubagentCapabilities.delete(threadSubagentCapabilities.keys().next().value);
    }
  } else if (value.capabilities && typeof value.capabilities === "object") {
    // 若后端最新返回的 capabilities 对象不再声明布尔 subagents，显式清掉旧缓存防止残留 true。
    threadSubagentCapabilities.delete(key);
  }
  if (typeof threadSideCapabilities !== "undefined" && threadSideCapabilities) {
    if (typeof display.capabilities?.sideThreads === "boolean") {
      threadSideCapabilities.delete(key);
      threadSideCapabilities.set(key, display.capabilities.sideThreads);
      while (threadSideCapabilities.size > 64) {
        threadSideCapabilities.delete(threadSideCapabilities.keys().next().value);
      }
    } else if (value.capabilities && typeof value.capabilities === "object") {
      threadSideCapabilities.delete(key);
    }
  }
  if (value.id === readMainSessionState().selectedId) syncRelatedModelDisplay(display);
  if (persist) cacheDisplayData("thread", value.id, display);
  return display;
}
const settingsReadCacheSyncQueue = new Map<string, Promise<void>>();

function mergeSettingsFieldsIntoCachedDisplay(cached: Record<string, unknown>, updated: Record<string, unknown>): Record<string, unknown> {
  const prevCaps = cached.capabilities && typeof cached.capabilities === "object" ? (cached.capabilities as Record<string, unknown>) : null;
  const nextCaps = updated.capabilities && typeof updated.capabilities === "object" ? (updated.capabilities as Record<string, unknown>) : null;
  const mergedCaps =
    nextCaps && (typeof nextCaps.subagents === "boolean" || typeof nextCaps.sideThreads === "boolean")
      ? {
          ...(prevCaps || {}),
          ...(typeof nextCaps.subagents === "boolean" ? { subagents: nextCaps.subagents } : {}),
          ...(typeof nextCaps.sideThreads === "boolean" ? { sideThreads: nextCaps.sideThreads } : {}),
        }
      : prevCaps;
  return {
    ...cached,
    ...(typeof updated.fastMode === "boolean" ? { fastMode: updated.fastMode } : {}),
    ...(typeof updated.permissionMode === "string" ? { permissionMode: updated.permissionMode } : {}),
    ...(Number.isSafeInteger(updated.permissionRevision) ? { permissionRevision: updated.permissionRevision } : {}),
    ...(updated.nativeSettings && typeof updated.nativeSettings === "object" ? { nativeSettings: updated.nativeSettings } : {}),
    ...(typeof updated.model === "string" && updated.model ? { model: updated.model } : {}),
    ...(typeof updated.reasoningEffort === "string" ? { reasoningEffort: updated.reasoningEffort } : {}),
    ...(mergedCaps ? { capabilities: mergedCaps } : {}),
  };
}

// 用户要求（AC-R2-11）：已被 LRU 驱逐出内存的后台非活跃会话收到 thread/settings/updated 时，
// 仅在 readCache("thread", id) 中原本已存在快照时按 permissionRevision 单调保护增量合并写回，绝不为未加载会话凭空写入残缺空壳。
function syncCachedThreadSettingsInReadCache(id: string, params: Record<string, unknown>): Promise<void> {
  const scope: any = readScope;
  if (!scope || scope !== privateInputScope(session) || !validRelatedThreadId(id) || threadDeleted(id)) {
    return Promise.resolve();
  }
  const cache: any = getActiveReadCache();
  if (!cache || typeof cache.get !== "function") return Promise.resolve();
  const genAtStart = readGeneration;
  const queueKey = JSON.stringify([scope, id]);
  const prev = settingsReadCacheSyncQueue.get(queueKey) ?? Promise.resolve();
  const task = prev
    .catch(() => {})
    .then(async () => {
      if (readGeneration !== genAtStart || readScope !== scope || scope !== privateInputScope(session) || threadDeleted(id)) return;
      const displayKey = threadDisplayKey(id);
      const liveDisplay = threadDisplays.get(displayKey);
      if (liveDisplay) {
        const mergedLive = applyThreadSettingsUpdate(liveDisplay, params);
        rememberThreadDisplay(mergedLive);
        return;
      }
      const cached: any = await cache.get(scope, "thread", id);
      if (readGeneration !== genAtStart || readScope !== scope || scope !== privateInputScope(session) || threadDeleted(id)) return;
      if (!cached || typeof cached !== "object" || cached.id !== id) return;
      if (!persistentThreadDisplayAllowed(id, cached)) return;
      const updated = applyThreadSettingsUpdate(cached, params) as Record<string, unknown>;
      const nextCached = mergeSettingsFieldsIntoCachedDisplay(cached as Record<string, unknown>, updated);
      cacheDisplayData("thread", id, nextCached);
    })
    .catch(() => {});
  settingsReadCacheSyncQueue.set(queueKey, task);
  void task.finally(() => {
    if (settingsReadCacheSyncQueue.get(queueKey) === task) {
      settingsReadCacheSyncQueue.delete(queueKey);
    }
  });
  return task;
}

/** 同步前后台会话的 thread/settings/updated 到内存 threadDisplays 与持久化 readCache("thread", id)（单调保护且不写空壳）。 */
export function syncThreadSettingsDisplayCache(
  id: string,
  params: Record<string, unknown>,
  opts: { readonly isSelected?: boolean; readonly liveThread?: Record<string, unknown> | null } = {},
): Promise<void> {
  if (!validRelatedThreadId(id) || threadDeleted(id) || !params || typeof params !== "object") {
    return Promise.resolve();
  }
  const key: any = threadDisplayKey(id);
  const existingDisplay = threadDisplays.get(key);
  if (existingDisplay) {
    const merged = applyThreadSettingsUpdate(existingDisplay, params);
    rememberThreadDisplay(merged);
    return Promise.resolve();
  }
  if (opts.isSelected && opts.liveThread && typeof opts.liveThread === "object") {
    rememberThreadDisplay(opts.liveThread);
    return Promise.resolve();
  }
  return syncCachedThreadSettingsInReadCache(id, params);
}

export function rememberBackgroundThreadDisplay(event?: any, params?: any): any {
  const queueChanged = event.method === "thread/queue/changed";
  const goalChanged: any = ["thread/goal/updated", "thread/goal/cleared"].includes(event.method);
  const usageChanged = event.method === "thread/tokenUsage/updated";
  const settingsChanged = event.method === "thread/settings/updated";
  const id: any = params.threadId;
  if (settingsChanged) {
    if (id === readMainSessionState().selectedId || !validRelatedThreadId(id)) return;
    return syncThreadSettingsDisplayCache(id, params);
  }
  if (
    (!queueChanged && !goalChanged && !usageChanged) ||
    id === readMainSessionState().selectedId ||
    !validRelatedThreadId(id) ||
    !threadDisplays.has(threadDisplayKey(id))
  )
    return;
  if (queueChanged && Array.isArray(params.queuedMessages)) {
    const previous: any = threadDisplays.get(threadDisplayKey(id)).queueSnapshotVersion || null;
    const evaluation: any = evaluateQueueSnapshot({
      currentVersion: previous,
      snapshot: params,
      authoritative: false,
    });
    if (evaluation.decision !== "apply") return;
    rememberThreadDisplay({ id, queuedMessages: params.queuedMessages, queueSnapshotVersion: evaluation.nextVersion });
    reconcileSentMessageDisplays(id, params.queuedMessages);
  }
  if (goalChanged) rememberThreadDisplay({ id, goal: event.method === "thread/goal/cleared" ? null : params.goal });
  // 后台会话收到实时上下文用量时同步刷新展示缓存，切回该会话立即显示最新上下文环。
  if (usageChanged && Object.hasOwn(params, "tokenUsage") && (params.tokenUsage === null || typeof params.tokenUsage === "object"))
    rememberThreadDisplay({ id, tokenUsage: params.tokenUsage });
}
// 只读预取阶段：仅从独立 readCache IDB 拉取原始快照，不修改 sidebar / history / 模型 / 技能等全局内存状态，
// 供 connectPage 在草稿 listMany 重试循环内安全并行预热，避免中途 RecoveryAuthorizationError 或取消引发跨授权串台。
export async function prefetchReadViews(value?: any): Promise<any> {
  const scope: any = privateInputScope(value);
  if (!scope) return null;
  // 读盘前采样 L1 驱逐代次与软失效水印，防止异步读盘窗口内发生硬驱逐/软失效后旧磁盘记录复活或吞掉待核对标记。
  const modelRestoreState: any = captureModelCatalogRestoreState(scope);
  const load: any = (async () => {
    await readCache.activate(scope);
    const [savedSidebar, view, modelCatalogEntries, globalSkills] = await Promise.all([
      readCache.get(scope, "sidebar", "main"),
      readCache.get(scope, "view", "last"),
      // 架构优化：单次只读事务批量恢复当前授权下全部实例的模型目录（Codex + Claude + Antigravity），
      // 消除重启后首帧切入非 Codex 实例因异步预热尚未完成或 50ms 读盘竞态导致的“正在读取模型…”。
      typeof readCache.list === "function"
        ? readCache.list(scope, "models")
        : readCache.get(scope, "models", "global").then((entry: any) => (entry ? [{ id: "global", value: entry }] : [])),
      readCache.get(scope, "skills", "global"),
    ]);
    const requested: any = new URLSearchParams(location.hash.slice(1)).get("thread");
    const id: any = requested || view?.threadId;
    // 用户明确要求：重启或刷新后的在线首读直接从「加载中」过渡到服务端最新内容，
    // 此处仅恢复会话选择与展示元数据（thread），不再将旧 IndexedDB transcript 预灌进内存缓存。
    const display: any = typeof id === "string" && /^[A-Za-z0-9_-]{1,120}$/.test(id) ? await readCache.get(scope, "thread", id) : null;
    return { savedSidebar, view, modelCatalogEntries, globalSkills, id, display, requested };
  })().catch(() => null);
  // 缓存损坏、空间不足或旧标签页锁住数据库时，首屏直接走网络，不等待缓存修复。
  const saved: any = await optionalCachedRead(load);
  return saved ? { scope, modelRestoreState, saved } : null;
}
export async function restoreReadViews(value?: any, { prefetched = null }: any = {}): Promise<any> {
  const scope: any = privateInputScope(value);
  if (readScope === scope && getSidebar()) return;
  setReadScope(scope);
  const revision: any = setReadGeneration(readGeneration + 1);
  const fetched: any = prefetched && prefetched.scope === scope ? prefetched : await prefetchReadViews(value);
  const saved: any = fetched?.saved || null;
  const modelRestoreState: any = fetched?.modelRestoreState || null;
  if (!saved || revision !== readGeneration || scope !== readScope || scope !== privateInputScope(session)) return;
  const validSummary = (item: any) => item && typeof item.id === "string";
  if (
    saved.savedSidebar?.preferences &&
    Array.isArray(saved.savedSidebar.recent) &&
    Array.isArray(saved.savedSidebar.pinnedThreads) &&
    Array.isArray(saved.savedSidebar.projects) &&
    Array.isArray(saved.savedSidebar.sideThreadIds) &&
    saved.savedSidebar.recent.every(validSummary) &&
    saved.savedSidebar.pinnedThreads.every(validSummary) &&
    saved.savedSidebar.projects.every((project: any) => validSummary(project) && Array.isArray(project.threads) && project.threads.every(validSummary))
  )
    setSidebar(sidebarSnapshot(saved.savedSidebar));
  // 模型目录校验与恢复和切换实例时共用（thread-cache.js 的 validModelCatalogSnapshot / applyCachedModelCatalog）。
  for (const entry of Array.isArray(saved.modelCatalogEntries) ? saved.modelCatalogEntries : []) {
    if (!entry || typeof entry.id !== "string" || !validModelCatalogSnapshot(entry.value)) continue;
    const contextKey: any = entry.id === "global" ? "codex" : entry.id;
    let restored: any = entry.value;
    if (modelRestoreState) {
      restored = restoreCachedModelCatalogEntry(scope, contextKey, entry.value, modelRestoreState);
      if (!restored) continue;
    } else {
      rememberCachedModelCatalog(contextKey, entry.value, { persist: false });
    }
    const currentScope: any = typeof modelsScope === "string" && modelsScope ? modelsScope : "codex";
    const currentLoadedAt: any = typeof modelsLoadedAt === "number" ? modelsLoadedAt : 0;
    if (contextKey === "codex" && currentScope === "codex" && (!currentLoadedAt || Number(restored.loadedAt) > currentLoadedAt)) {
      applyCachedModelCatalog(restored);
    }
  }
  if (
    saved.globalSkills &&
    Array.isArray(saved.globalSkills.data) &&
    saved.globalSkills.data.every(validCachedSkill) &&
    catalogWithinMaxAge(saved.globalSkills, catalogFallbackMs)
  ) {
    setGlobalSkillChoices(saved.globalSkills.data);
    setGlobalSkillsLoadedAt(saved.globalSkills.loadedAt);
    setGlobalSkillEpoch(typeof saved.globalSkills.epoch === "string" ? saved.globalSkills.epoch : "");
    setGlobalSkillsInvalidated(saved.globalSkills.invalidated === true);
  } else if (typeof saved.globalSkills?.epoch === "string" && saved.globalSkills.epoch) {
    // 纯 Claude / Antigravity 用户无 Codex 全局目录时，也要恢复失效代次，避免重启后已作废的项目缓存重新被判为新鲜。
    setGlobalSkillEpoch(saved.globalSkills.epoch);
    setGlobalSkillsInvalidated(saved.globalSkills.invalidated === true);
  }
  if (typeof saved.id === "string" && /^[A-Za-z0-9_-]{1,120}$/.test(saved.id) && !threadDeleted(saved.id)) {
    if (
      !persistentThreadDisplayAllowed(saved.id, saved.display) ||
      !persistentThreadDisplayAllowed(saved.id, saved.view?.threadId === saved.id ? saved.view : null)
    ) {
      discardPersistentThreadDisplay(saved.id);
      return;
    }
    if (saved.display?.id === saved.id) rememberThreadDisplay(saved.display, { persist: false });
    // 提交前重读实时 hash：避免并行预取窗口内 URL 已切到新 #thread=... 时仍被旧缓存 view.last 覆盖。
    const currentRequested: any = new URLSearchParams(location.hash.slice(1)).get("thread");
    if (!saved.requested && !currentRequested) {
      const state: any = { ...(history.state || {}) };
      const view: any = normalizeRelatedView(saved.view?.relatedView, saved.id);
      if (view) state[relatedHistoryKey] = view;
      else delete state[relatedHistoryKey];
      history.replaceState(state, "", `${location.pathname}${location.search}#thread=${encodeURIComponent(saved.id)}`);
    }
  }
}
