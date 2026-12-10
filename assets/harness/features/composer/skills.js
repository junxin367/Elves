// Skill 与命令目录加载器：基于统一目录资源内核（catalog-resource.js）与权威上下文解析器（skill-context.js），
// 负责按会话/项目/实例读取、缓存、静默预热与定时刷新 Skill 与 ACP 命令目录，
// 并经统一能力同步通道与面板广播更新全部会话面板；斜杠菜单渲染与命令派发统一由 session-menu-controller.js 承担。

import { loadModels, scheduleMessages, updateComposer } from "../../core/actions.js";
import {
  notifyAllPanesSkillsUpdated, notifySidePanesSkillsUpdated, readMainSessionState
} from "../../core/pane-registry.js";
import { connected, pageLeaving, session } from "../../core/state.js";
import { readCache } from "../../core/stores.js";
import { randomId } from "../../core/util.js";
import { api, promoteReadPriority } from "../api.js";
import {
  awaitCatalogReplacement, createCatalogBackoff, createSingleFlightTracker, createTimestampedMemoryCache
} from "./catalog-resource.js";
import { modelContextKey } from "./model-catalog.js";
import {
  modelDefaults, modelsLoadedAt, modelsNeedsRevalidate, modelsPromise, modelsRetryAt, modelsScope, setModelDefaults
} from "./options-state.js";
import {
  appliedGlobalSkills, appliedSkillCatalog, catalogCacheMs, catalogFallbackMs, catalogFresh,
  catalogNeedsRefresh, catalogRefreshAheadMs, catalogRetryMs, catalogUsable, globalSkillChoices, globalSkillEpoch,
  globalSkillsInvalidated, globalSkillsLoadedAt, projectSkillCatalogRecord, setAppliedGlobalSkills,
  setAppliedSkillCatalog, setCatalogRefreshTimer, setGlobalSkillChoices, setGlobalSkillEpoch,
  setGlobalSkillsInvalidated, setGlobalSkillsLoadedAt, setMessageSkillLoadScope, setSkillCatalogRevision,
  setSkillChoices, setSkillIndex, setSkillLoadVersion, setSkillLoading, setSkillRenderVersion, setSkillScope,
  skillCatalogFailures, skillCatalogFresh, skillCatalogHydrating, skillCatalogNeedsRefresh, skillCatalogPending,
  skillCatalogPendingPromotions, skillCatalogRequests, skillCatalogRetryAt, skillCatalogRevision,
  skillCatalogUsable, skillCatalogs, skillCwdKey, skillLoadVersion, skillLoading, skillRenderVersion,
  skillScope, skillScopeAliases, skillScopeKey, stopCatalogRefresh, validCachedSkill
} from "./skill-catalog.js";
import { isSkillTargetWritable, resolveSkillTargetContext } from "./skill-context.js";
import {
  backendConnected, isAntigravity, isClaude, privateInputScope, syncAntigravityForkCapability,
  syncAntigravityGoalCapability, syncAntigravitySideCapability, threadReadOnly
} from "../session/capabilities.js";
import { activeInstanceId, sessionInstanceEnabled } from "../session/instances.js";
import { cacheDisplayData, optionalCachedRead, readScope } from "../session/thread-cache.js";

const skillMemoryCache = createTimestampedMemoryCache({ store: skillCatalogs, maxEntries: 64 });
const skillBackoff = createCatalogBackoff({
  retryAtMap: skillCatalogRetryAt,
  failuresMap: typeof skillCatalogFailures !== "undefined" ? skillCatalogFailures : new Map(),
  baseMs: catalogRetryMs,
  maxMs: 30 * 60 * 1000
});
const skillFlight = createSingleFlightTracker({
  requestsMap: skillCatalogRequests,
  hydratingMap: typeof skillCatalogHydrating !== "undefined" ? skillCatalogHydrating : new Map(),
  pendingPromotionsSet: typeof skillCatalogPendingPromotions !== "undefined" ? skillCatalogPendingPromotions : new Set(),
  promotePriority: (req, priority) => {
    if (typeof promoteReadPriority === "function") promoteReadPriority(req, priority);
  }
});

function mergeForceRefreshIf(prev, next) {
  if (typeof prev !== "function") return typeof next === "function" ? next : null;
  if (typeof next !== "function" || prev === next) return prev;
  return record => prev(record) === true || next(record) === true;
}

function skillPendingKeys(scope, extraKey = "") {
  const keys = [];
  const currentKey = skillScopeKey(scope);
  if (currentKey) keys.push(currentKey);
  if (extraKey && !keys.includes(extraKey)) keys.push(extraKey);
  const contextKey = scope ? `context:${scope}` : "";
  if (contextKey && !keys.includes(contextKey)) keys.push(contextKey);
  return keys;
}

// 统一目录能力同步订阅列表：默认内置 Claude/Antigravity 原生能力同步器，
// 任意入口（内存命中、磁盘恢复、网络回包或去重复用）均经此通道驱动 UI 能力同步。
const skillCatalogSubscribers = new Set();
export function subscribeSkillCatalog(listener) {
  if (typeof listener !== "function") return () => {};
  skillCatalogSubscribers.add(listener);
  return () => skillCatalogSubscribers.delete(listener);
}

function broadcastSkillsUpdated(scope) {
  if (typeof notifyAllPanesSkillsUpdated === "function") notifyAllPanesSkillsUpdated(scope);
  else if (typeof notifySidePanesSkillsUpdated === "function") notifySidePanesSkillsUpdated(scope);
}

function scheduleSettledSkillsNotification(scope) {
  // 延后两拍微任务，让调用方挂载的 .catch(...) 先展示真实错误，再兜底通知未接管异常或被中止的菜单退出“正在读取 Skill…”。
  if (typeof queueMicrotask === "function") {
    queueMicrotask(() => queueMicrotask(() => {
      if (!scope || (!skillCatalogUsable(scope) && !(typeof skillCatalogPending === "function" && skillCatalogPending(scope)))) {
        broadcastSkillsUpdated(scope);
      }
    }));
  } else {
    broadcastSkillsUpdated(scope);
  }
}

function activeSkillContextWritable() {
  return isSkillTargetWritable();
}

function activeSkillCatalogContext() {
  return resolveSkillTargetContext();
}

export function scheduleCatalogRefresh() {
  stopCatalogRefresh();
  if (!session || pageLeaving || document.hidden || navigator.onLine === false) return;
  const instanceGateDefined = typeof activeInstanceId === "function" && typeof sessionInstanceEnabled === "function";
  const currentInstanceId = instanceGateDefined ? activeInstanceId() : "";
  // 与 models.js / syncBackendSkills 保持完全一致：activeInstanceId() 为空串或实例已停用时绝不调度 0ms 刷新防死循环。
  const currentInstanceEnabled = !instanceGateDefined || sessionInstanceEnabled(currentInstanceId);
  if (!currentInstanceEnabled) return;
  const online = typeof connected === "undefined" || connected;
  const deadlines = [], time = Date.now();
  const due = loadedAt => loadedAt + catalogCacheMs - catalogRefreshAheadMs;
  if (online && modelsLoadedAt && !modelsPromise) {
    const modelsFreshNow = !(typeof modelsNeedsRevalidate === "boolean" && modelsNeedsRevalidate)
      && catalogFresh({ loadedAt: modelsLoadedAt });
    deadlines.push(Math.max(modelDefaults.fastModeAvailability?.available === null ? time
      : modelsFreshNow ? due(modelsLoadedAt) : time, modelsRetryAt));
  }
  const writable = typeof isSkillTargetWritable === "function" ? isSkillTargetWritable() : true;
  const context = online && writable ? activeSkillCatalogContext() : null;
  const instanceOk = !context?.payload?.instanceId
    || typeof sessionInstanceEnabled !== "function"
    || sessionInstanceEnabled(context.payload.instanceId);
  const key = context && instanceOk && skillScopeKey(context.scope);
  const record = key && skillCatalogs.get(key);
  const isolated = ["claude", "antigravity"].includes(context?.payload.backend);
  if (context && instanceOk && (record || !isolated && globalSkillsLoadedAt) && !skillFlight.get(key) && skillLoading?.scope !== context.scope) {
    const stale = !skillCatalogFresh(context.scope);
    deadlines.push(Math.max(stale ? time : isolated ? due(record.loadedAt)
      : Math.min(record ? due(record.loadedAt) : Infinity, due(globalSkillsLoadedAt)),
      skillBackoff.nextRetryAt(key)));
  }
  if (deadlines.length) setCatalogRefreshTimer(setTimeout(refreshCachedCatalogs, Math.max(0, Math.min(...deadlines) - time)));
}

export function refreshCachedCatalogs({ deferMs = 0 } = {}) {
  stopCatalogRefresh();
  if (!session || pageLeaving || document.hidden || navigator.onLine === false) return;
  if (Number.isFinite(deferMs) && deferMs > 0) {
    // 切回前台或重连恢复瞬间错峰延后后台目录刷新，让 /api/session、sidebar、history 先完成首屏读取；
    // 复用统一 catalogRefreshTimer，切后台或断网时由 stopCatalogRefresh 自动清理。
    setCatalogRefreshTimer(setTimeout(() => {
      refreshCachedCatalogs();
    }, deferMs));
    return;
  }
  if (modelsLoadedAt) void loadModels().catch(() => {});
  syncBackendSkills();
  scheduleCatalogRefresh();
}

function syncSkillRecordCapabilities(record, { syncFromComposer = false } = {}) {
  if (record?.backend === "claude" && isClaude() && modelsScope === modelContextKey()
      && (!record.instanceId || record.instanceId === modelsScope) && record.nativeCapabilities) {
    // 同次原生探测也确认压缩/目标能力；历史会话没有完整模型目录时也能按真实探测结果更新菜单底部入口。
    const changed = JSON.stringify(modelDefaults.nativeCapabilities) !== JSON.stringify(record.nativeCapabilities);
    if (changed) {
      setModelDefaults({ ...modelDefaults, nativeCapabilities: record.nativeCapabilities });
      if (!syncFromComposer) updateComposer();
    }
    return changed;
  }
  if (record?.backend === "antigravity" && record.nativeCapabilities) {
    // Antigravity 原生能力按当前会话/项目工作区保留在 skillCatalogs 中，不写入同实例共享的 modelDefaults，避免跨项目串味；
    // 其中 `fork`/`side` 为实例级 ACP `initialize` 能力，`goal` 按当前 `(instanceId, cwd)` 同步到所有非临时 AGY 面板（含主会话与持久侧边）。
    const forkChanged = typeof syncAntigravityForkCapability === "function"
      && syncAntigravityForkCapability(
        record.instanceId,
        record.nativeCapabilities.fork,
        record.nativeCapabilities.forkHistory
      ) === true;
    const sideChanged = typeof syncAntigravitySideCapability === "function"
      && syncAntigravitySideCapability(record.instanceId, record.nativeCapabilities.side) === true;
    const goalChanged = typeof syncAntigravityGoalCapability === "function"
      && syncAntigravityGoalCapability(record.instanceId, record.nativeCapabilities.goal, {
        cwdKey: skillCwdKey(record.cwd),
        matchCwdKey: skillCwdKey,
        syncFromComposer
      }) === true;
    if (forkChanged || sideChanged || goalChanged) {
      if (!syncFromComposer && isAntigravity()) updateComposer();
      if (forkChanged) scheduleMessages();
    }
    return forkChanged || sideChanged || goalChanged;
  }
  return false;
}

function notifySkillRecordCapabilities(record, scope, { syncFromComposer = false } = {}) {
  const capChanged = syncSkillRecordCapabilities(record, { syncFromComposer });
  for (const subscriber of skillCatalogSubscribers) {
    try { subscriber({ record, scope, syncFromComposer }); } catch {}
  }
  return capChanged;
}

// 主面板兼容镜像投影：生产端斜杠菜单与消息展示已以 skillCatalogs 为单一真相源，
// 此处仅维持主面板兼容镜像（skillChoices/skillScope）与统一能力同步通道。
function applySkillCatalog(record, scope, { syncFromComposer = false } = {}) {
  if (!record) return;
  if (skillScope === scope && appliedSkillCatalog === record && appliedGlobalSkills === globalSkillChoices) {
    // 切会话 rebind 期间 `syncBackendSkills({ syncFromComposer: true })` 可能在 thread 或 modelsScope 尚未就绪时先占用去重键；
    // 详情或模型上下文就绪后再次调用须补同步 nativeCapabilities（含 AGY fork 与 Claude 能力），防止永久跳过。
    notifySkillRecordCapabilities(record, scope, { syncFromComposer });
    return;
  }
  setSkillChoices(projectSkillCatalogRecord(record, globalSkillChoices));
  const capChanged = notifySkillRecordCapabilities(record, scope, { syncFromComposer });
  if (!capChanged && record.backend === "antigravity" && isAntigravity() && record.nativeCapabilities && !syncFromComposer) {
    updateComposer();
  }
  setSkillScope(scope);
  setSkillIndex(0);
  setAppliedSkillCatalog(record);
  setAppliedGlobalSkills(globalSkillChoices);
  setSkillRenderVersion(skillRenderVersion + 1);
  scheduleMessages();
}

async function hydrateSkillCatalogFromCache(scope, payload, { owner, revision }) {
  const key = skillScopeKey(scope);
  const isolatedBackend = ["claude", "antigravity"].includes(payload.backend) ? payload.backend : "";
  const current = () => privateInputScope(session) === owner && revision === skillCatalogRevision;
  const release = skillFlight.beginHydrating(key);
  try {
    if (!isolatedBackend && !catalogUsable({ loadedAt: globalSkillsLoadedAt })) {
      const global = await optionalCachedRead(readCache.get(owner, "skills", "global"), 50);
      if (current() && global) {
        if (catalogUsable(global) && Array.isArray(global.data) && global.data.every(validCachedSkill)
            && (!globalSkillsLoadedAt || global.loadedAt > globalSkillsLoadedAt)) {
          setGlobalSkillChoices(global.data); setGlobalSkillsLoadedAt(global.loadedAt);
          setGlobalSkillEpoch(typeof global.epoch === "string" ? global.epoch : "");
          setGlobalSkillsInvalidated(global.invalidated === true);
        } else if (!globalSkillEpoch && typeof global.epoch === "string" && global.epoch) {
          setGlobalSkillEpoch(global.epoch);
          setGlobalSkillsInvalidated(global.invalidated === true);
        }
      }
    }
    let cached = await optionalCachedRead(readCache.get(owner, "skills", key), 50);
    // 升级平滑兼容：按 cwd 归一化键未命中时，兜底查一次旧版 context:${scope} 持久化记录，并核验 cwd 不跨项目串味。
    const legacyKey = `context:${scope}`;
    if (!cached && key !== legacyKey && current()) {
      const legacy = await optionalCachedRead(readCache.get(owner, "skills", legacyKey), 50);
      if (legacy) {
        const legacyCwdKey = skillCwdKey(legacy.cwd);
        const legacyResolved = isolatedBackend && legacyCwdKey
          ? JSON.stringify([isolatedBackend, payload.instanceId, legacyCwdKey])
          : legacyCwdKey;
        if (!legacyResolved || legacyResolved === key) cached = legacy;
      }
    }
    if (current() && catalogUsable(cached) && Array.isArray(cached.data) && Array.isArray(cached.globalPaths)
        && cached.data.every(validCachedSkill) && cached.globalPaths.every(path => typeof path === "string")
        && (isolatedBackend ? cached.backend === isolatedBackend && cached.instanceId === payload.instanceId
            && cached.data.every(skill => skill.backend === isolatedBackend)
          : !["claude", "antigravity"].includes(cached.backend) && catalogUsable({ loadedAt: globalSkillsLoadedAt }))) {
      // 纯 Claude/Antigravity 冷启动若尚未恢复全局失效代次，在命中持久化缓存时补读一次 epoch，防旧目录误判新鲜。
      if (isolatedBackend && !globalSkillEpoch && current()) {
        const globalMeta = await optionalCachedRead(readCache.get(owner, "skills", "global"), 50);
        if (current() && !globalSkillEpoch && typeof globalMeta?.epoch === "string" && globalMeta.epoch) {
          setGlobalSkillEpoch(globalMeta.epoch);
          setGlobalSkillsInvalidated(globalMeta.invalidated === true);
        }
      }
      if (!current()) return null;
      const cachedCwdKey = skillCwdKey(cached.cwd);
      const resolvedKey = isolatedBackend && cachedCwdKey
        ? JSON.stringify([isolatedBackend, payload.instanceId, cachedCwdKey])
        : isolatedBackend ? key
        : cachedCwdKey || key;
      if (resolvedKey !== key && resolvedKey !== legacyKey) skillScopeAliases.set(scope, resolvedKey);
      // 委托时间戳单调缓存写入：慢盘旧回包绝不会覆盖读盘期间内存已拉回的更新鲜网络目录。
      return skillMemoryCache.put(resolvedKey, cached, {
        force: false,
        onEvict: oldest => skillBackoff.clear(oldest)
      });
    }
    return null;
  } finally {
    release();
  }
}

async function hydrateSkillCatalogOnly(scope, payload, { paneScope = false } = {}) {
  const owner = privateInputScope(session), revision = skillCatalogRevision;
  if (!owner || readScope !== owner || skillCatalogUsable(scope)) {
    return skillCatalogs.get(skillScopeKey(scope)) || null;
  }
  const key = skillScopeKey(scope);
  const cached = await hydrateSkillCatalogFromCache(scope, payload, { owner, revision });
  skillFlight.clearPendingPromotion(skillPendingKeys(scope, key));
  if (privateInputScope(session) !== owner || revision !== skillCatalogRevision) return null;
  if (!cached) {
    // 若读取磁盘期间连接刚恢复在线，自动续热一次后台加载，避免在线态被 hydrating 窗口吞掉。
    const targetOnline = paneScope && typeof backendConnected === "function"
      ? backendConnected(payload?.backend || payload?.threadId || null)
      : (typeof connected === "undefined" || connected);
    const online = targetOnline && navigator.onLine !== false;
    if (online) {
      if (paneScope) syncPaneSkills(scope, payload);
      else if (activeSkillCatalogContext()?.scope === scope) syncBackendSkills();
    } else {
      scheduleSettledSkillsNotification(scope);
    }
    return null;
  }
  const resolvedKey = skillScopeKey(scope);
  let appliedToMain = false;
  if (!paneScope) {
    const active = activeSkillCatalogContext();
    if (active && skillScopeKey(active.scope) === resolvedKey) {
      applySkillCatalog(cached, active.scope);
      appliedToMain = true;
    }
  }
  if (!appliedToMain) {
    setSkillRenderVersion(skillRenderVersion + 1);
    if (cached?.backend === "antigravity" && cached.nativeCapabilities) {
      notifySkillRecordCapabilities(cached, scope, { syncFromComposer: false });
    }
  }
  broadcastSkillsUpdated(scope);
  scheduleCatalogRefresh();
  return cached;
}

async function readSkillCatalog(scope, payload, force, {
  paneScope = false,
  background = false,
  loadingRef = null,
  forceRefreshIf = null
} = {}) {
  const owner = privateInputScope(session), revision = skillCatalogRevision;
  const isolatedBackend = ["claude", "antigravity"].includes(payload.backend) ? payload.backend : "";
  const current = () => privateInputScope(session) === owner && revision === skillCatalogRevision;
  const initialKey = skillScopeKey(scope);
  if (!force && !skillCatalogUsable(scope) && readScope === owner) {
    await hydrateSkillCatalogFromCache(scope, payload, { owner, revision });
  }
  if (!current()) return null;
  const key = skillScopeKey(scope);
  const pendingKeys = skillPendingKeys(scope, initialKey);
  const promotedDuringHydrate = skillFlight.consumePromotedForeground(pendingKeys);
  const effectiveBackground = background && !loadingRef?.foreground && !promotedDuringHydrate;
  if (!force && skillCatalogUsable(scope)) {
    const cached = skillCatalogs.get(key);
    const effectiveForceRefreshIf = mergeForceRefreshIf(forceRefreshIf, loadingRef?.forceRefreshIf);
    const extraRefreshNeeded = typeof effectiveForceRefreshIf === "function" && effectiveForceRefreshIf(cached) === true;
    const targetOnline = paneScope && typeof backendConnected === "function"
      ? backendConnected(payload?.backend || payload?.threadId || null)
      : (typeof connected === "undefined" || connected);
    const online = targetOnline && navigator.onLine !== false;
    const refreshBackground = extraRefreshNeeded ? effectiveBackground : true;
    const allowRefresh = extraRefreshNeeded
      ? (!effectiveBackground || skillBackoff.canAutoRetry(key))
      : skillBackoff.canAutoRetry(key);
    if (online && (skillCatalogNeedsRefresh(scope) || extraRefreshNeeded) && allowRefresh) {
      void refreshSkillCatalogRecord(scope, payload, true, { paneScope, background: refreshBackground }).catch(() => {});
    }
    scheduleCatalogRefresh();
    return cached;
  }
  return refreshSkillCatalogRecord(scope, payload, force
    || !isolatedBackend && !!globalSkillsLoadedAt && catalogNeedsRefresh({ loadedAt: globalSkillsLoadedAt }), { paneScope, background: effectiveBackground });
}

async function refreshSkillCatalogRecord(scope, payload, force, { paneScope = false, background = false } = {}) {
  const key = skillScopeKey(scope), owner = privateInputScope(session), revision = skillCatalogRevision;
  const current = () => privateInputScope(session) === owner && revision === skillCatalogRevision;
  let replacedRequest = null;
  const existing = skillFlight.get(key);
  if (existing) {
    if (!force || existing.force) {
      // 多面板消费者共享保护与强刷替换链跟随统一由 catalog-resource 内核托管。
      skillFlight.attachConsumer(existing, { paneScope, foreground: !background });
      return awaitCatalogReplacement(existing, { isCurrent: current, fallbackValue: null });
    }
    replacedRequest = existing;
    existing.controller?.abort();
    skillFlight.settle(key, existing);
  }
  // 切换至新项目/实例目录时仅中止主会话不再活跃的旧读取；被侧边面板共享的请求受 paneScope 保护绝不误杀。
  if (!paneScope) {
    const activeContext = activeSkillCatalogContext();
    const activeKey = activeContext ? skillScopeKey(activeContext.scope) : null;
    skillFlight.abortStaleMainRequests([key, activeKey]);
  }
  const effectiveBackground = skillFlight.resolveEffectiveBackground(skillPendingKeys(scope, key), { background, replacedRequest });
  const controller = typeof AbortController === "function" ? new AbortController() : null;
  const request = (async () => {
    const result = effectiveBackground
      ? await api("/api/read/skills", { ...payload, forceReload: force }, undefined, controller?.signal, { resourcePriority: "background" })
      : await api("/api/read/skills", { ...payload, forceReload: force }, undefined, controller?.signal);
    if (controller?.signal?.aborted || !current()) return null;
    if (!Array.isArray(result.data) || !result.data.every(validCachedSkill))
      throw new Error("Skill 列表返回格式无效");
    const claude = payload.backend === "claude";
    const antigravity = payload.backend === "antigravity";
    const isolated = claude || antigravity;
    if (claude && (result.backend !== "claude" || result.instanceId !== payload.instanceId
        || result.data.some(skill => skill.backend !== "claude" || skill.command !== skill.name
          || skill.path !== `claude-skill:${skill.command}`)))
      throw new Error("Claude Skill 目录与当前实例不匹配");
    if (antigravity && (result.backend !== "antigravity" || result.instanceId !== payload.instanceId
        || result.data.some(skill => skill.backend !== "antigravity" || skill.command !== skill.name
          || skill.path !== `antigravity-skill:${skill.command}`)))
      throw new Error("Antigravity ACP 命令目录与当前实例不匹配");
    const data = result.data;
    const globals = isolated ? [] : data.filter(skill => ["user", "system", "admin"].includes(skill.scope));
    // 强刷或失效后以服务端最新返回的全局 Skill 为权威全集，不把已删除/停用的旧全局项合并回 globalSkillChoices。
    const keepExistingGlobals = !force && !globalSkillsInvalidated && catalogUsable({ loadedAt: globalSkillsLoadedAt });
    const mergedGlobals = new Map((keepExistingGlobals ? globalSkillChoices : []).map(skill => [skill.path, skill]));
    for (const skill of globals) mergedGlobals.set(skill.path, skill);
    const nextGlobals = [...mergedGlobals.values()].sort((left, right) => left.name.localeCompare(right.name));
    const loadedAt = Date.now();
    const record = {
      cwd: result.cwd, loadedAt, epoch: globalSkillEpoch,
      ...(isolated ? {
        backend: payload.backend, instanceId: result.instanceId, nativeCapabilities: result.nativeCapabilities,
        ...(antigravity ? { forkProbed: true, forkHistoryProbed: true } : {})
      } : {}),
      globalPaths: globals.map(skill => skill.path),
      data: isolated ? data : data.filter(skill => !["user", "system", "admin"].includes(skill.scope))
    };
    const resolvedKey = isolated && skillCwdKey(result.cwd) ? JSON.stringify([payload.backend, result.instanceId, skillCwdKey(result.cwd)])
      : isolated ? key
      : skillCwdKey(result.cwd) || key;
    // 完整新目录生成后再替换；刷新过程中保留原列表和已选项。
    if (!isolated) {
      setGlobalSkillChoices(nextGlobals); setGlobalSkillsLoadedAt(loadedAt); setGlobalSkillsInvalidated(false);
    }
    if (resolvedKey !== key && resolvedKey !== `context:${scope}`) {
      skillScopeAliases.set(scope, resolvedKey);
    }
    const latestKey = skillScopeKey(scope);
    skillMemoryCache.put(resolvedKey, record, {
      force: true,
      onEvict: oldest => skillBackoff.clear(oldest)
    });
    skillBackoff.clear([key, resolvedKey, latestKey]);
    if (!isolated) cacheDisplayData("skills", "global", { data: globalSkillChoices, loadedAt, epoch: globalSkillEpoch },
      { maxAge: catalogFallbackMs });
    cacheDisplayData("skills", resolvedKey, record, { maxAge: catalogFallbackMs });
    // 无项目新建会话（projectless）重启前尚无后端默认 cwd，按原 context 键补写一份别名；
    // 有项目/已有会话已由 skillScopeKey 按 cwd 归一化共享，不再按每个 threadId 冗余双写挤占 64 条缓存槽位。
    const isProjectlessScope = scope === "projectless" || scope.endsWith(":projectless");
    if (key !== resolvedKey && isProjectlessScope)
      cacheDisplayData("skills", key, record, { maxAge: catalogFallbackMs });
    const active = activeSkillCatalogContext();
    if (active && skillScopeKey(active.scope) === resolvedKey) {
      applySkillCatalog(record, active.scope);
    } else {
      // 跨项目侧边面板或后台目录更新未走主面板 applySkillCatalog 时，同样递增渲染代次以触发侧边历史消息重绘 Skill 样式与链接。
      setSkillRenderVersion(skillRenderVersion + 1);
      if (isolated && record.nativeCapabilities) {
        // 侧边面板或其他非主活跃作用域拉回实例能力时，同样经统一能力通道同步（如 AGY 实例级 fork 能力）。
        notifySkillRecordCapabilities(record, scope, { syncFromComposer: false });
      }
    }
    broadcastSkillsUpdated(scope);
    return record;
  })();
  skillFlight.register(key, request, {
    controller,
    force,
    paneScope,
    background: effectiveBackground,
    replacedRequest
  });
  let resultRecord = null, replacement = null, settledWithoutRecord = false;
  try {
    resultRecord = await request;
    if (controller?.signal?.aborted && request.replacedBy && current()) replacement = request.replacedBy;
    else if (!resultRecord) settledWithoutRecord = true;
  }
  catch (error) {
    if (controller?.signal?.aborted || error?.name === "AbortError") {
      if (request.replacedBy && current()) replacement = request.replacedBy;
      else { settledWithoutRecord = true; return null; }
    } else {
      settledWithoutRecord = true;
      if (current()) {
        // 连续失败指数退避并同步写入请求发起键与最新解析键，防止在途 cwd 补齐后退避漂移失效。
        skillBackoff.recordFailure([key, skillScopeKey(scope)]);
      }
      throw error;
    }
  }
  finally {
    if (skillFlight.settle(key, request)) scheduleCatalogRefresh();
    if (settledWithoutRecord && !replacement) scheduleSettledSkillsNotification(scope);
  }
  if (replacement) return awaitCatalogReplacement(replacement, { isCurrent: current, fallbackValue: null });
  return resultRecord;
}

export async function loadSkillChoices(scope, payload, { force = false, background = false, forceRefreshIf = null } = {}) {
  if (!force && skillLoading?.scope === scope) {
    if (typeof forceRefreshIf === "function") {
      skillLoading.forceRefreshIf = mergeForceRefreshIf(skillLoading.forceRefreshIf, forceRefreshIf);
    }
    if (!background) {
      skillLoading.foreground = true;
      if (typeof skillFlight !== "undefined") skillFlight.promote(skillPendingKeys(scope), "foreground");
    }
    return skillLoading.promise;
  }
  const version = setSkillLoadVersion(skillLoadVersion + 1), selection = readMainSessionState().selectionVersion, owner = privateInputScope(session);
  const loading = setSkillLoading({ scope, foreground: !background, forceRefreshIf });
  // 用户要求 Skill 优先展示缓存并静默更新：目标作用域在内存已有可用缓存时立即应用，不先清空为 [] 造成闪空。
  if (typeof skillCatalogUsable === "function" && skillCatalogUsable(scope)) {
    applySkillCatalog(skillCatalogs.get(skillScopeKey(scope)), scope);
  } else if (skillScope !== scope) {
    setSkillChoices(["claude", "antigravity"].includes(payload.backend) ? [] : [...globalSkillChoices]); setSkillScope(""); setSkillRenderVersion(skillRenderVersion + 1);
    setAppliedSkillCatalog(setAppliedGlobalSkills(null));
  }
  loading.promise = (async () => {
    let record = null;
    try {
      record = await readSkillCatalog(scope, payload, force, { background, loadingRef: loading, forceRefreshIf });
      if (record && version === skillLoadVersion && selection === readMainSessionState().selectionVersion
          && privateInputScope(session) === owner) {
        applySkillCatalog(skillCatalogs.get(skillScopeKey(scope)) || record, scope);
        // 冷启动命中新鲜 IndexedDB 缓存时不会再触发远端响应广播，此处统一通知已挂载面板及时展开斜杠菜单。
        if (typeof notifyAllPanesSkillsUpdated === "function") notifyAllPanesSkillsUpdated(scope);
        else if (typeof notifySidePanesSkillsUpdated === "function") notifySidePanesSkillsUpdated(scope);
      }
    } finally {
      if (skillLoading === loading) {
        setSkillLoading(null);
        scheduleCatalogRefresh();
        if (!record && typeof scheduleSettledSkillsNotification === "function") {
          scheduleSettledSkillsNotification(scope);
        }
      }
    }
  })();
  return loading.promise;
}

// 多实例面板与历史消息专用无副作用 Skill 目录加载：仅写入 skillCatalogs 并广播所有面板，不改写主会话全局 skillChoices / skillScope / skillLoading。
export async function loadPaneSkillChoices(scope, payload, { force = false, background = false } = {}) {
  const owner = privateInputScope(session);
  const record = await readSkillCatalog(scope, payload, force, { paneScope: true, background });
  if (record && privateInputScope(session) === owner) {
    setSkillRenderVersion(skillRenderVersion + 1);
    if (record.backend === "antigravity" && record.nativeCapabilities) {
      notifySkillRecordCapabilities(record, scope, { syncFromComposer: false });
    }
    broadcastSkillsUpdated(scope);
  }
  return record;
}

function invalidateSkillCatalogs() {
  setSkillCatalogRevision(skillCatalogRevision + 1);
  skillFlight.abortAll();
  skillScopeAliases.clear();
  skillBackoff.clearAll();
  setGlobalSkillEpoch(randomId()); setGlobalSkillsInvalidated(true);
  setSkillLoading(null); setSkillLoadVersion(skillLoadVersion + 1); setMessageSkillLoadScope("");
  // 无条件持久化失效代次（纯 Claude/Antigravity 用户 globalSkillsLoadedAt 为 0 时也落盘 epoch），
  // 保证重启后不会将失效前保存的其他项目旧磁盘目录误判为新鲜数据。
  cacheDisplayData("skills", "global", {
    data: globalSkillsLoadedAt ? globalSkillChoices : [],
    loadedAt: globalSkillsLoadedAt || 0,
    epoch: globalSkillEpoch,
    invalidated: true
  }, { maxAge: catalogFallbackMs });
  scheduleCatalogRefresh();
}

export async function refreshSkillCatalog({ reload = true } = {}) {
  invalidateSkillCatalogs();
  if (!reload) {
    scheduleSettledSkillsNotification("");
    return;
  }
  const context = activeSkillCatalogContext();
  if (context) {
    scheduleSettledSkillsNotification("");
    await loadSkillChoices(context.scope, context.payload, { force: true });
  } else {
    scheduleSettledSkillsNotification("");
  }
}

// 统一 Skill 目录预热与补探管线：主面板（syncBackendSkills）、侧边面板（syncPaneSkills）
// 与 Antigravity 能力探测（ensureAntigravityCommandCatalog）统一经此入口执行，
// 消除三处重复的缓存命中、退避门禁、在途提权与离线查盘分支。
function syncSkillCatalogTarget(scope, payload, {
  paneScope = false,
  interactive = false,
  syncFromComposer = false,
  allowOfflineHydrate = true,
  forceRefreshIf = null
} = {}) {
  if (!scope || !payload || !session || pageLeaving || document.hidden) return;
  if (payload.instanceId && typeof sessionInstanceEnabled === "function" && !sessionInstanceEnabled(payload.instanceId)) return;
  const key = skillScopeKey(scope);
  const targetOnline = paneScope && typeof backendConnected === "function"
    ? backendConnected(payload?.backend || payload?.threadId || null)
    : (typeof connected === "undefined" || connected);
  const online = targetOnline && navigator.onLine !== false;
  if (skillCatalogUsable(scope)) {
    const cached = skillCatalogs.get(key);
    if (!paneScope) applySkillCatalog(cached, scope, { syncFromComposer });
    else if (cached?.backend === "antigravity" && cached.nativeCapabilities) {
      notifySkillRecordCapabilities(cached, scope, { syncFromComposer });
    }
    const extraRefreshNeeded = typeof forceRefreshIf === "function" && forceRefreshIf(cached) === true;
    if (online && (skillCatalogNeedsRefresh(scope) || extraRefreshNeeded) && !skillFlight.get(key)
        && (interactive || skillBackoff.canAutoRetry(key))) {
      void refreshSkillCatalogRecord(scope, payload, true, { paneScope, background: !interactive }).catch(() => {});
    }
    if (!paneScope) scheduleCatalogRefresh();
    return;
  }
  if (skillFlight.isPending(skillPendingKeys(scope, key)) || (!paneScope && skillLoading?.scope === scope)) {
    if (!paneScope && skillLoading?.scope === scope) {
      if (typeof forceRefreshIf === "function") {
        skillLoading.forceRefreshIf = mergeForceRefreshIf(skillLoading.forceRefreshIf, forceRefreshIf);
      }
      if (interactive) skillLoading.foreground = true;
    }
    if (interactive) skillFlight.promote(skillPendingKeys(scope, key), "foreground");
    return;
  }
  if (!online) {
    if (allowOfflineHydrate) void hydrateSkillCatalogOnly(scope, payload, { paneScope }).catch(() => {});
    return;
  }
  if (!interactive && !skillBackoff.canAutoRetry(key)) return;
  if (paneScope) {
    void loadPaneSkillChoices(scope, payload, { background: !interactive }).catch(() => {});
  } else {
    void loadSkillChoices(scope, payload, { background: !interactive, forceRefreshIf }).catch(() => {});
  }
}

// 用户要求 Skill 与模型一致支持优先展示缓存并静默更新，避免按下 / 时没有 Skill 内容显示：
// 进入新建会话、切换会话/项目/实例及连接恢复时前置预热当前工作目录的 Skill 缓存（离线仅读持久化缓存，
// 在线且新鲜不发网络，超 55 分钟/已失效或无缓存时以 background 优先级静默刷新并遵守失败退避）。
export function syncBackendSkills({ interactive = false, syncFromComposer = false } = {}) {
  if (!session || pageLeaving || document.hidden || !activeSkillContextWritable()) return;
  const context = resolveSkillTargetContext({ requireEnabledInstance: true });
  if (!context) return;
  syncSkillCatalogTarget(context.scope, context.payload, { paneScope: false, interactive, syncFromComposer });
}

// 侧边可写会话面板静默预热 Skill 目录：仅填充共享 skillCatalogs 并通知面板，不改写主面板选中态。
export function syncPaneSkills(scope, payload, { interactive = false, syncFromComposer = false } = {}) {
  syncSkillCatalogTarget(scope, payload, { paneScope: true, interactive, syncFromComposer });
}

// Antigravity 原生能力探测入口：复用统一目录同步管线 syncSkillCatalogTarget（不再维护独立旁路加载器），
// 仅追加 Antigravity 原生 goal/fork 就绪短路与旧持久化快照缺少布尔型 fork 时的单次补探谓词。
export function ensureAntigravityCommandCatalog({ interactive = false } = {}) {
  if (!isAntigravity() || !session || !connected || threadReadOnly()) return;
  if (typeof pageLeaving === "boolean" && pageLeaving) return;
  if (typeof document === "object" && document?.hidden) return;
  if (typeof activeSkillContextWritable === "function" && !activeSkillContextWritable()) return;
  const mainState = readMainSessionState();
  if (!mainState.creating && mainState.thread?.id === mainState.selectedId
      && typeof mainState.thread?.nativeCapabilities?.goal === "boolean"
      && typeof mainState.thread?.nativeCapabilities?.fork === "boolean"
      && typeof mainState.thread?.nativeCapabilities?.forkHistory === "boolean"
      && typeof mainState.thread?.nativeCapabilities?.side === "boolean") return;
  const context = activeSkillCatalogContext();
  if (!context) return;
  if (typeof syncSkillCatalogTarget === "function") {
    syncSkillCatalogTarget(context.scope, context.payload, {
      paneScope: false,
      interactive,
      allowOfflineHydrate: false,
      // 升级前落盘的旧缓存缺少布尔型 fork / forkHistory / side 能力时，先沿用旧目录，再在后台受退避保护强刷补齐一次；
      // 若旧版服务端成功返回仍不携带对应字段，记录 forkProbed / forkHistoryProbed 避免每次点击 + 或切会话反复拉起探测。
      forceRefreshIf: cached => ((typeof cached?.nativeCapabilities?.fork !== "boolean"
        || typeof cached?.nativeCapabilities?.side !== "boolean") && cached?.forkProbed !== true)
        || (typeof cached?.nativeCapabilities?.forkHistory !== "boolean" && cached?.forkHistoryProbed !== true)
    });
    return;
  }
  // 极简单函数切片测试（仅加载 ensureAntigravityCommandCatalog）兜底路径。
  const key = skillScopeKey(context.scope);
  if (skillCatalogUsable(context.scope)) {
    applySkillCatalog(skillCatalogs.get(key), context.scope);
    return;
  }
  if (skillCatalogRequests.has(key)) return;
  if (!interactive && Date.now() < (skillCatalogRetryAt.get(key) || 0)) return;
  void loadSkillChoices(context.scope, context.payload).catch(() => {});
}
