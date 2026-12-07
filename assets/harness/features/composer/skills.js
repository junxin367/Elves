// Skill 与命令目录加载器：负责按会话/项目/实例读取与定时刷新 Skill 与 ACP 命令目录，
// 并广播全部已挂载会话面板刷新斜杠菜单；斜杠菜单渲染与命令派发统一由 session-menu-controller.js 承担。

import { loadModels, scheduleMessages, updateComposer } from "../../core/actions.js";
import {
  getMainConversationPane, getMainPaneRef, notifyAllPanesSkillsUpdated, notifySidePanesSkillsUpdated, readMainSessionState
} from "../../core/pane-registry.js";
import { connected, pageLeaving, session } from "../../core/state.js";
import { readCache } from "../../core/stores.js";
import { randomId } from "../../core/util.js";
import { api, promoteReadPriority } from "../api.js";
import { modelContextKey } from "./model-catalog.js";
import {
  modelDefaults, modelsLoadedAt, modelsPromise, modelsRetryAt, modelsScope, setModelDefaults
} from "./options-state.js";
import {
  appliedGlobalSkills, appliedSkillCatalog, catalogCacheMs, catalogFallbackMs, catalogFresh,
  catalogNeedsRefresh, catalogRefreshAheadMs, catalogRetryMs, catalogUsable, globalSkillChoices, globalSkillEpoch,
  globalSkillsInvalidated, globalSkillsLoadedAt, setAppliedGlobalSkills, setAppliedSkillCatalog, setCatalogRefreshTimer,
  setGlobalSkillChoices, setGlobalSkillEpoch, setGlobalSkillsInvalidated, setGlobalSkillsLoadedAt,
  setMessageSkillLoadScope, setSkillCatalogRevision, setSkillChoices, setSkillIndex,
  setSkillLoadVersion, setSkillLoading, setSkillRenderVersion, setSkillScope, skillCatalogFailures,
  skillCatalogFresh, skillCatalogHydrating, skillCatalogNeedsRefresh, skillCatalogPending, skillCatalogRequests,
  skillCatalogRetryAt, skillCatalogRevision, skillCatalogUsable, skillCatalogs, skillCwdKey, skillLoadVersion,
  skillLoading, skillRenderVersion, skillScope, skillScopeAliases, skillScopeKey,
  stopCatalogRefresh, validCachedSkill
} from "./skill-catalog.js";
import {
  backendCapability, isAntigravity, isClaude, privateInputScope, syncAntigravityForkCapability, threadReadOnly
} from "../session/capabilities.js";
import { activeInstanceId, sessionInstanceEnabled, threadInstanceConfirmed } from "../session/instances.js";
import { cacheDisplayData, optionalCachedRead, readScope } from "../session/thread-cache.js";

function beginSkillCatalogHydrating(key) {
  if (!key || typeof skillCatalogHydrating === "undefined") return () => {};
  const token = Symbol("skill-hydrating");
  let tokens = skillCatalogHydrating.get(key);
  if (!(tokens instanceof Set)) {
    tokens = new Set();
    skillCatalogHydrating.set(key, tokens);
  }
  tokens.add(token);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    const currentTokens = skillCatalogHydrating.get(key);
    if (currentTokens instanceof Set) {
      currentTokens.delete(token);
      if (currentTokens.size === 0) skillCatalogHydrating.delete(key);
    }
  };
}

function scheduleSettledSkillsNotification(scope) {
  const notify = () => {
    if (typeof notifyAllPanesSkillsUpdated === "function") notifyAllPanesSkillsUpdated(scope);
    else if (typeof notifySidePanesSkillsUpdated === "function") notifySidePanesSkillsUpdated(scope);
  };
  // 延后两拍微任务，让调用方挂载的 .catch(...) 先展示真实错误，再兜底通知未接管异常或被中止的菜单退出“正在读取 Skill…”。
  if (typeof queueMicrotask === "function") {
    queueMicrotask(() => queueMicrotask(() => {
      if (!scope || (!skillCatalogUsable(scope) && !(typeof skillCatalogPending === "function" && skillCatalogPending(scope)))) {
        notify();
      }
    }));
  } else {
    notify();
  }
}

function activeSkillContextWritable() {
  if (typeof threadReadOnly === "function" && threadReadOnly()) return false;
  const mainState = readMainSessionState();
  if (!mainState.creating && mainState.selectedId) {
    const mainPane = typeof getMainConversationPane === "function" ? getMainConversationPane() : null;
    if (mainPane?.state?.threadMissing === true || mainPane?.state?.threadMissingChecking === true) return false;
    const curThread = mainState.thread?.id === mainState.selectedId ? mainState.thread : null;
    if (curThread?.sideIdleReleased === true) return false;
  }
  return true;
}

function activeSkillCatalogContext() {
  const mainState = readMainSessionState();
  const projectId = mainState.creating ? getMainPaneRef("projectSelect")?.value : "";
  const scope = mainState.selectedId ? `thread:${mainState.selectedId}` : projectId ? `project:${projectId}`
    : mainState.creating && backendCapability("projectlessCreation") ? "projectless" : "";
  if (!scope) return null;
  const payload = mainState.selectedId ? { threadId: mainState.selectedId } : { projectId };
  if (!isClaude() && !isAntigravity()) return { scope, payload };
  const backend = isAntigravity() ? "antigravity" : "claude";
  if (!mainState.creating && mainState.selectedId
      && typeof threadInstanceConfirmed === "function"
      && !threadInstanceConfirmed(mainState.selectedId, backend, mainState.thread)) {
    return null;
  }
  const instanceId = activeInstanceId();
  // 同一项目在不同环境实例中可加载不同命令/Skill，不能复用 Codex 或其他实例的目录。
  return instanceId ? {
    scope: `${backend}:${instanceId}:${scope}`,
    payload: { ...payload, backend, instanceId }
  } : null;
}

export function scheduleCatalogRefresh() {
  stopCatalogRefresh();
  if (!session || pageLeaving || document.hidden || navigator.onLine === false) return;
  const deadlines = [], time = Date.now();
  const due = loadedAt => loadedAt + catalogCacheMs - catalogRefreshAheadMs;
  if (modelsLoadedAt && !modelsPromise)
    deadlines.push(Math.max(modelDefaults.fastModeAvailability?.available === null ? time
      : catalogFresh({ loadedAt: modelsLoadedAt }) ? due(modelsLoadedAt) : time, modelsRetryAt));
  const online = typeof connected === "undefined" || connected;
  const context = online && activeSkillContextWritable() ? activeSkillCatalogContext() : null;
  const instanceOk = !context?.payload?.instanceId
    || typeof sessionInstanceEnabled !== "function"
    || sessionInstanceEnabled(context.payload.instanceId);
  const key = context && instanceOk && skillScopeKey(context.scope);
  const record = key && skillCatalogs.get(key);
  const isolated = ["claude", "antigravity"].includes(context?.payload.backend);
  if (context && instanceOk && (record || !isolated && globalSkillsLoadedAt) && !skillCatalogRequests.has(key) && skillLoading?.scope !== context.scope) {
    const stale = !skillCatalogFresh(context.scope);
    deadlines.push(Math.max(stale ? time : isolated ? due(record.loadedAt)
      : Math.min(record ? due(record.loadedAt) : Infinity, due(globalSkillsLoadedAt)),
      skillCatalogRetryAt.get(key) || 0));
  }
  if (deadlines.length) setCatalogRefreshTimer(setTimeout(refreshCachedCatalogs, Math.max(0, Math.min(...deadlines) - time)));
}

export function refreshCachedCatalogs() {
  stopCatalogRefresh();
  if (!session || pageLeaving || document.hidden || navigator.onLine === false) return;
  if (modelsLoadedAt) void loadModels().catch(() => {});
  syncBackendSkills();
  scheduleCatalogRefresh();
}

function syncSkillRecordCapabilities(record, { syncFromComposer = false } = {}) {
  if (record?.backend === "claude" && isClaude() && modelsScope === modelContextKey() && record.nativeCapabilities) {
    // 同次原生探测也确认压缩/目标能力；历史会话没有完整模型目录时也能按真实探测结果更新菜单底部入口。
    const changed = JSON.stringify(modelDefaults.nativeCapabilities) !== JSON.stringify(record.nativeCapabilities);
    if (changed) {
      setModelDefaults({ ...modelDefaults, nativeCapabilities: record.nativeCapabilities });
      if (!syncFromComposer) updateComposer();
    }
    return changed;
  }
  if (record?.backend === "antigravity" && isAntigravity() && record.nativeCapabilities) {
    // Antigravity 原生能力按当前会话/项目工作区保留在 skillCatalogs 中，不写入同实例共享的 modelDefaults，避免跨项目串味；
    // 其中 `fork` 为实例级 ACP `initialize` 能力，同步到当前同实例主会话后随下方 scheduleMessages 刷新最后一条回复的分支入口。
    const forkChanged = typeof syncAntigravityForkCapability === "function"
      && syncAntigravityForkCapability(record.instanceId, record.nativeCapabilities.fork) === true;
    if (forkChanged) {
      if (!syncFromComposer) updateComposer();
      scheduleMessages();
    }
    return forkChanged;
  }
  return false;
}

function applySkillCatalog(record, scope, { syncFromComposer = false } = {}) {
  if (skillScope === scope && appliedSkillCatalog === record && appliedGlobalSkills === globalSkillChoices) {
    // 切会话 rebind 期间 `syncBackendSkills({ syncFromComposer: true })` 可能在 thread 或 modelsScope 尚未就绪时先占用去重键；
    // 详情或模型上下文就绪后再次调用须补同步 nativeCapabilities（含 AGY fork 与 Claude 能力），防止永久跳过。
    syncSkillRecordCapabilities(record, { syncFromComposer });
    return;
  }
  const allowedGlobals = new Set(record.globalPaths);
  setSkillChoices(["claude", "antigravity"].includes(record.backend) ? [...record.data]
    : [...globalSkillChoices.filter(skill => allowedGlobals.has(skill.path)), ...record.data]);
  const capChanged = syncSkillRecordCapabilities(record, { syncFromComposer });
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
  const release = beginSkillCatalogHydrating(key);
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
      // 慢盘回包不得覆盖读盘期间内存已写入的更新鲜网络目录。
      const existing = skillCatalogs.get(resolvedKey);
      if (existing && Number.isFinite(existing.loadedAt) && existing.loadedAt >= cached.loadedAt) {
        if (resolvedKey !== key && resolvedKey !== legacyKey) skillScopeAliases.set(scope, resolvedKey);
        return existing;
      }
      if (resolvedKey !== key && resolvedKey !== legacyKey) skillScopeAliases.set(scope, resolvedKey);
      skillCatalogs.delete(resolvedKey); skillCatalogs.set(resolvedKey, cached);
      return cached;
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
  const cached = await hydrateSkillCatalogFromCache(scope, payload, { owner, revision });
  if (privateInputScope(session) !== owner || revision !== skillCatalogRevision) return null;
  if (!cached) {
    // 若读取磁盘期间连接刚恢复在线，自动续热一次后台加载，避免在线态被 hydrating 窗口吞掉。
    const online = (typeof connected === "undefined" || connected) && navigator.onLine !== false;
    if (online) {
      if (paneScope) syncPaneSkills(scope, payload);
      else if (activeSkillCatalogContext()?.scope === scope) syncBackendSkills();
    } else {
      scheduleSettledSkillsNotification(scope);
    }
    return null;
  }
  const resolvedKey = skillScopeKey(scope);
  if (!paneScope) {
    const active = activeSkillCatalogContext();
    if (active && skillScopeKey(active.scope) === resolvedKey) {
      applySkillCatalog(cached, active.scope);
    }
  }
  if (typeof notifyAllPanesSkillsUpdated === "function") notifyAllPanesSkillsUpdated(scope);
  else if (typeof notifySidePanesSkillsUpdated === "function") notifySidePanesSkillsUpdated(scope);
  scheduleCatalogRefresh();
  return cached;
}

async function readSkillCatalog(scope, payload, force, { paneScope = false, background = false, loadingRef = null } = {}) {
  const owner = privateInputScope(session), revision = skillCatalogRevision;
  const isolatedBackend = ["claude", "antigravity"].includes(payload.backend) ? payload.backend : "";
  const current = () => privateInputScope(session) === owner && revision === skillCatalogRevision;
  if (!force && !skillCatalogUsable(scope) && readScope === owner) {
    await hydrateSkillCatalogFromCache(scope, payload, { owner, revision });
  }
  if (!current()) return null;
  const key = skillScopeKey(scope);
  if (!force && skillCatalogUsable(scope)) {
    const online = (typeof connected === "undefined" || connected) && navigator.onLine !== false;
    if (online && skillCatalogNeedsRefresh(scope) && Date.now() >= (skillCatalogRetryAt.get(key) || 0))
      void refreshSkillCatalogRecord(scope, payload, true, { paneScope, background: true }).catch(() => {});
    scheduleCatalogRefresh();
    return skillCatalogs.get(key);
  }
  const effectiveBackground = background && !loadingRef?.foreground;
  return refreshSkillCatalogRecord(scope, payload, force
    || !isolatedBackend && !!globalSkillsLoadedAt && catalogNeedsRefresh({ loadedAt: globalSkillsLoadedAt }), { paneScope, background: effectiveBackground });
}

async function followSkillCatalogRequest(req, current) {
  let active = req;
  while (active) {
    try {
      const result = await active;
      if (active.controller?.signal?.aborted && active.replacedBy && current()) {
        active = active.replacedBy;
        continue;
      }
      return result;
    } catch (error) {
      if (active.controller?.signal?.aborted || error?.name === "AbortError") {
        if (active.replacedBy && current()) {
          active = active.replacedBy;
          continue;
        }
        return null;
      }
      throw error;
    }
  }
  return null;
}

async function refreshSkillCatalogRecord(scope, payload, force, { paneScope = false, background = false } = {}) {
  const key = skillScopeKey(scope), owner = privateInputScope(session), revision = skillCatalogRevision;
  const current = () => privateInputScope(session) === owner && revision === skillCatalogRevision;
  let replacedRequest = null;
  const existing = skillCatalogRequests.get(key);
  if (existing) {
    if (!force || existing.force) {
      // 侧边面板复用主面板在途请求时标记 paneScope，避免主面板切往其他项目误 abort 正在服务的侧边请求；
      // 且走统一的 followSkillCatalogRequest 包装，防 AbortError 泄漏并跟随强刷替换链 replacedBy。
      if (paneScope) existing.paneScope = true;
      if (!background && existing.resourcePriority === "background" && typeof promoteReadPriority === "function") {
        promoteReadPriority(existing, "foreground");
      }
      return followSkillCatalogRequest(existing, current);
    }
    replacedRequest = existing;
    existing.controller?.abort();
    skillCatalogRequests.delete(key);
  }
  // 切换至新项目/实例目录时仅中止主会话不再活跃的旧读取；同文档多面板与主会话的在途 Skill 读取互不打断。
  if (!paneScope) {
    const activeContext = activeSkillCatalogContext();
    const activeKey = activeContext ? skillScopeKey(activeContext.scope) : null;
    for (const [otherKey, otherReq] of [...skillCatalogRequests.entries()]) {
      if (otherKey !== key && otherKey !== activeKey && !otherReq.paneScope) {
        otherReq.controller?.abort();
        skillCatalogRequests.delete(otherKey);
      }
    }
  }
  const effectiveBackground = background && replacedRequest?.resourcePriority !== "foreground";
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
        ...(antigravity ? { forkProbed: true } : {})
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
    skillCatalogs.delete(resolvedKey); skillCatalogs.set(resolvedKey, record);
    skillCatalogRetryAt.delete(key); skillCatalogRetryAt.delete(resolvedKey); skillCatalogRetryAt.delete(latestKey);
    skillCatalogFailures.delete(key); skillCatalogFailures.delete(resolvedKey); skillCatalogFailures.delete(latestKey);
    while (skillCatalogs.size > 64) {
      const oldest = skillCatalogs.keys().next().value;
      skillCatalogs.delete(oldest); skillCatalogRetryAt.delete(oldest); skillCatalogFailures.delete(oldest);
    }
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
    }
    if (typeof notifyAllPanesSkillsUpdated === "function") notifyAllPanesSkillsUpdated(scope);
    else if (typeof notifySidePanesSkillsUpdated === "function") notifySidePanesSkillsUpdated(scope);
    return record;
  })();
  request.controller = controller;
  // 继承被替换请求的侧边共享标记与前景优先级，避免强刷替换后主面板切走误杀侧边共享请求或优先级回退。
  request.paneScope = Boolean(paneScope || replacedRequest?.paneScope);
  request.force = force;
  request.resourcePriority = effectiveBackground ? "background" : "foreground";
  if (replacedRequest) replacedRequest.replacedBy = request;
  skillCatalogRequests.set(key, request);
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
        // 连续失败退避：第 n 次失败后等 catalogRetryMs × 2^(n-1)，30 分钟封顶；只影响后台自动刷新，
        // 用户打开菜单、显式刷新仍立即读取（readSkillCatalog 对显式读取不看 skillCatalogRetryAt）。
        // 请求在途期间若 cwd 刚补齐导致 latestKey 变化，同步写入两键防止退避漂移失效。
        const latestKey = skillScopeKey(scope);
        const prevFailures = Math.max(skillCatalogFailures.get(key) || 0, skillCatalogFailures.get(latestKey) || 0);
        const failures = Math.min(prevFailures + 1, 16);
        const retryAt = Date.now() + Math.min(catalogRetryMs * 2 ** (failures - 1), 30 * 60 * 1000);
        skillCatalogFailures.set(key, failures);
        skillCatalogRetryAt.set(key, retryAt);
        if (latestKey !== key) {
          skillCatalogFailures.set(latestKey, failures);
          skillCatalogRetryAt.set(latestKey, retryAt);
        }
      }
      throw error;
    }
  }
  finally {
    if (skillCatalogRequests.get(key) === request) {
      skillCatalogRequests.delete(key);
      scheduleCatalogRefresh();
    }
    if (settledWithoutRecord && !replacement) scheduleSettledSkillsNotification(scope);
  }
  if (replacement) return await followSkillCatalogRequest(replacement, current);
  return resultRecord;
}

export async function loadSkillChoices(scope, payload, { force = false, background = false } = {}) {
  if (!force && skillLoading?.scope === scope) {
    if (!background) {
      skillLoading.foreground = true;
      const inFlight = typeof skillCatalogRequests !== "undefined" ? skillCatalogRequests.get(skillScopeKey(scope)) : null;
      if (inFlight && inFlight.resourcePriority === "background" && typeof promoteReadPriority === "function") {
        promoteReadPriority(inFlight, "foreground");
      }
    }
    return skillLoading.promise;
  }
  const version = setSkillLoadVersion(skillLoadVersion + 1), selection = readMainSessionState().selectionVersion, owner = privateInputScope(session);
  const loading = setSkillLoading({ scope, foreground: !background });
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
      record = await readSkillCatalog(scope, payload, force, { background, loadingRef: loading });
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
    if (typeof notifyAllPanesSkillsUpdated === "function") notifyAllPanesSkillsUpdated(scope);
    else if (typeof notifySidePanesSkillsUpdated === "function") notifySidePanesSkillsUpdated(scope);
  }
  return record;
}

function invalidateSkillCatalogs() {
  setSkillCatalogRevision(skillCatalogRevision + 1);
  for (const request of skillCatalogRequests.values()) request?.controller?.abort();
  skillCatalogRequests.clear();
  skillScopeAliases.clear();
  skillCatalogRetryAt.clear(); skillCatalogFailures.clear();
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

// 用户要求 Skill 与模型一致支持优先展示缓存并静默更新，避免按下 / 时没有 Skill 内容显示：
// 进入新建会话、切换会话/项目/实例及连接恢复时前置预热当前工作目录的 Skill 缓存（离线仅读持久化缓存，
// 在线且新鲜不发网络，超 55 分钟/已失效或无缓存时以 background 优先级静默刷新并遵守失败退避）。
export function syncBackendSkills({ interactive = false, syncFromComposer = false } = {}) {
  if (!session || pageLeaving || document.hidden || !activeSkillContextWritable()) return;
  const instanceId = typeof activeInstanceId === "function" ? activeInstanceId() : "";
  if (instanceId && typeof sessionInstanceEnabled === "function" && !sessionInstanceEnabled(instanceId)) return;
  const context = activeSkillCatalogContext();
  if (!context) return;
  const key = skillScopeKey(context.scope);
  const online = (typeof connected === "undefined" || connected) && navigator.onLine !== false;
  if (skillCatalogUsable(context.scope)) {
    applySkillCatalog(skillCatalogs.get(key), context.scope, { syncFromComposer });
    if (online && skillCatalogNeedsRefresh(context.scope) && !skillCatalogRequests.has(key)
        && (interactive || Date.now() >= (skillCatalogRetryAt.get(key) || 0))) {
      void refreshSkillCatalogRecord(context.scope, context.payload, true, { background: !interactive }).catch(() => {});
    }
    scheduleCatalogRefresh();
    return;
  }
  if (skillCatalogRequests.has(key)
      || (typeof skillCatalogHydrating !== "undefined" && skillCatalogHydrating.has(key))
      || skillLoading?.scope === context.scope) {
    if (interactive && skillCatalogRequests.has(key) && typeof promoteReadPriority === "function") {
      promoteReadPriority(skillCatalogRequests.get(key), "foreground");
    }
    return;
  }
  if (!online) {
    void hydrateSkillCatalogOnly(context.scope, context.payload).catch(() => {});
    return;
  }
  if (!interactive && Date.now() < (skillCatalogRetryAt.get(key) || 0)) return;
  void loadSkillChoices(context.scope, context.payload, { background: !interactive }).catch(() => {});
}

// 侧边可写会话面板静默预热 Skill 目录：仅填充共享 skillCatalogs 并通知面板，不改写主面板选中态。
export function syncPaneSkills(scope, payload, { interactive = false } = {}) {
  if (!scope || !payload || !session || pageLeaving || document.hidden) return;
  if (payload.instanceId && typeof sessionInstanceEnabled === "function" && !sessionInstanceEnabled(payload.instanceId)) return;
  const key = skillScopeKey(scope);
  const online = (typeof connected === "undefined" || connected) && navigator.onLine !== false;
  if (skillCatalogUsable(scope)) {
    if (online && skillCatalogNeedsRefresh(scope) && !skillCatalogRequests.has(key)
        && (interactive || Date.now() >= (skillCatalogRetryAt.get(key) || 0))) {
      void refreshSkillCatalogRecord(scope, payload, true, { paneScope: true, background: !interactive }).catch(() => {});
    }
    return;
  }
  if (skillCatalogRequests.has(key)
      || (typeof skillCatalogHydrating !== "undefined" && skillCatalogHydrating.has(key))) {
    if (interactive && skillCatalogRequests.has(key) && typeof promoteReadPriority === "function") {
      promoteReadPriority(skillCatalogRequests.get(key), "foreground");
    }
    return;
  }
  if (!online) {
    void hydrateSkillCatalogOnly(scope, payload, { paneScope: true }).catch(() => {});
    return;
  }
  if (!interactive && Date.now() < (skillCatalogRetryAt.get(key) || 0)) return;
  void loadPaneSkillChoices(scope, payload, { background: !interactive }).catch(() => {});
}

// Antigravity 原生 /goal 能力须按当前会话/项目工作区经 ACP available_commands_update 动态探测；
// 进入新建会话、打开未探测历史会话或打开“+”菜单时静默触发，避免必须先输入 / 才在“+”菜单出现“目标”。
export function ensureAntigravityCommandCatalog({ interactive = false } = {}) {
  if (!isAntigravity() || !session || !connected || threadReadOnly()) return;
  if (typeof pageLeaving === "boolean" && pageLeaving) return;
  if (typeof document === "object" && document?.hidden) return;
  if (typeof activeSkillContextWritable === "function" && !activeSkillContextWritable()) return;
  if (!readMainSessionState().creating && readMainSessionState().thread?.id === readMainSessionState().selectedId
      && typeof readMainSessionState().thread?.nativeCapabilities?.goal === "boolean"
      && typeof readMainSessionState().thread?.nativeCapabilities?.fork === "boolean") return;
  const context = activeSkillCatalogContext();
  if (!context) return;
  if (context.payload?.instanceId && typeof sessionInstanceEnabled === "function"
      && !sessionInstanceEnabled(context.payload.instanceId)) return;
  const key = skillScopeKey(context.scope);
  const cached = skillCatalogs.get(key);
  if (skillCatalogUsable(context.scope)) {
    applySkillCatalog(cached, context.scope);
    if (typeof cached?.nativeCapabilities?.fork === "boolean" || cached?.forkProbed === true) return;
    // 升级前落盘的旧缓存缺少布尔型 fork 能力时，先沿用旧目录，再在后台受退避保护强刷补齐一次；
    // 若旧版服务端成功返回仍不携带 fork，记录 forkProbed:true 避免每次点击 + 或切会话反复拉起探测。
    if (typeof refreshSkillCatalogRecord === "function" && !skillCatalogRequests.has(key)
        && (interactive || Date.now() >= (skillCatalogRetryAt.get(key) || 0))) {
      void refreshSkillCatalogRecord(context.scope, context.payload, true, { background: !interactive }).catch(() => {});
    }
    return;
  }
  if (skillCatalogRequests.has(key)) {
    if (interactive && typeof promoteReadPriority === "function") {
      promoteReadPriority(skillCatalogRequests.get(key), "foreground");
    }
    return;
  }
  if (!interactive && Date.now() < (skillCatalogRetryAt.get(key) || 0)) return;
  void loadSkillChoices(context.scope, context.payload, interactive ? undefined : { background: true }).catch(() => {});
}
