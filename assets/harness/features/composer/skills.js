// Skill 与命令目录加载器：负责按会话/项目/实例读取与定时刷新 Skill 与 ACP 命令目录，
// 并广播全部已挂载会话面板刷新斜杠菜单；斜杠菜单渲染与命令派发统一由 session-menu-controller.js 承担。

import { loadModels, scheduleMessages, updateComposer } from "../../core/actions.js";
import {
  getMainPaneRef, notifyAllPanesSkillsUpdated, notifySidePanesSkillsUpdated, readMainSessionState
} from "../../core/pane-registry.js";
import { connected, pageLeaving, session } from "../../core/state.js";
import { readCache } from "../../core/stores.js";
import { randomId } from "../../core/util.js";
import { api } from "../api.js";
import { modelContextKey } from "./model-catalog.js";
import {
  modelDefaults, modelsLoadedAt, modelsPromise, modelsRetryAt, modelsScope, setModelDefaults
} from "./options-state.js";
import {
  appliedGlobalSkills, appliedSkillCatalog, catalogCacheMs, catalogFallbackMs, catalogFresh,
  catalogNeedsRefresh, catalogRefreshAheadMs, catalogRetryMs, catalogUsable, globalSkillChoices, globalSkillEpoch,
  globalSkillsLoadedAt, setAppliedGlobalSkills, setAppliedSkillCatalog, setCatalogRefreshTimer,
  setGlobalSkillChoices, setGlobalSkillEpoch, setGlobalSkillsInvalidated, setGlobalSkillsLoadedAt,
  setMessageSkillLoadScope, setSkillCatalogRevision, setSkillChoices, setSkillIndex,
  setSkillLoadVersion, setSkillLoading, setSkillRenderVersion, setSkillScope, skillCatalogFailures,
  skillCatalogFresh, skillCatalogNeedsRefresh, skillCatalogRequests, skillCatalogRetryAt,
  skillCatalogRevision, skillCatalogUsable, skillCatalogs, skillCwdKey, skillLoadVersion,
  skillLoading, skillRenderVersion, skillScope, skillScopeAliases, skillScopeKey,
  stopCatalogRefresh, validCachedSkill
} from "./skill-catalog.js";
import {
  backendCapability, isAntigravity, isClaude, privateInputScope, syncAntigravityForkCapability, threadReadOnly
} from "../session/capabilities.js";
import { activeInstanceId } from "../session/instances.js";
import { cacheDisplayData, optionalCachedRead, readScope } from "../session/thread-cache.js";

function activeSkillCatalogContext() {
  const projectId = readMainSessionState().creating ? getMainPaneRef("projectSelect")?.value : "";
  const scope = readMainSessionState().selectedId ? `thread:${readMainSessionState().selectedId}` : projectId ? `project:${projectId}`
    : readMainSessionState().creating && backendCapability("projectlessCreation") ? "projectless" : "";
  if (!scope) return null;
  const payload = readMainSessionState().selectedId ? { threadId: readMainSessionState().selectedId } : { projectId };
  if (!isClaude() && !isAntigravity()) return { scope, payload };
  const backend = isAntigravity() ? "antigravity" : "claude";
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
  const context = activeSkillCatalogContext(), key = context && skillScopeKey(context.scope);
  const record = key && skillCatalogs.get(key);
  const isolated = ["claude", "antigravity"].includes(context?.payload.backend);
  if (context && (record || !isolated && globalSkillsLoadedAt) && !skillCatalogRequests.has(key) && skillLoading?.scope !== context.scope) {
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
  const context = activeSkillCatalogContext();
  if (context && (!["claude", "antigravity"].includes(context.payload.backend) && globalSkillsLoadedAt
      || skillCatalogs.has(skillScopeKey(context.scope))))
    void loadSkillChoices(context.scope, context.payload).catch(() => {});
  scheduleCatalogRefresh();
}

function syncSkillRecordCapabilities(record) {
  if (record?.backend === "claude" && isClaude() && modelsScope === modelContextKey() && record.nativeCapabilities) {
    // 同次原生探测也确认压缩/目标能力；历史会话没有完整模型目录时也能按真实探测结果更新菜单底部入口。
    const changed = JSON.stringify(modelDefaults.nativeCapabilities) !== JSON.stringify(record.nativeCapabilities);
    if (changed) {
      setModelDefaults({ ...modelDefaults, nativeCapabilities: record.nativeCapabilities });
      updateComposer();
    }
    return changed;
  }
  if (record?.backend === "antigravity" && isAntigravity() && record.nativeCapabilities) {
    // Antigravity 原生能力按当前会话/项目工作区保留在 skillCatalogs 中，不写入同实例共享的 modelDefaults，避免跨项目串味；
    // 其中 `fork` 为实例级 ACP `initialize` 能力，同步到当前同实例主会话后随 scheduleMessages 刷新最后一条回复的分支入口。
    const forkChanged = typeof syncAntigravityForkCapability === "function"
      && syncAntigravityForkCapability(record.instanceId, record.nativeCapabilities.fork) === true;
    if (forkChanged) {
      updateComposer();
      scheduleMessages();
    }
    return forkChanged;
  }
  return false;
}

function applySkillCatalog(record, scope) {
  if (skillScope === scope && appliedSkillCatalog === record && appliedGlobalSkills === globalSkillChoices) {
    // 切会话期间可能先占用去重键，详情或模型上下文就绪后再次调用须补同步 nativeCapabilities（含 AGY fork 与 Claude 能力）。
    syncSkillRecordCapabilities(record);
    return;
  }
  const allowedGlobals = new Set(record.globalPaths);
  setSkillChoices(["claude", "antigravity"].includes(record.backend) ? [...record.data]
    : [...globalSkillChoices.filter(skill => allowedGlobals.has(skill.path)), ...record.data]);
  const capChanged = syncSkillRecordCapabilities(record);
  if (!capChanged && record.backend === "antigravity" && isAntigravity() && record.nativeCapabilities) {
    updateComposer();
  }
  setSkillScope(scope);
  setSkillIndex(0);
  setAppliedSkillCatalog(record);
  setAppliedGlobalSkills(globalSkillChoices);
  setSkillRenderVersion(skillRenderVersion + 1);
  scheduleMessages();
}

async function readSkillCatalog(scope, payload, force, { paneScope = false } = {}) {
  const key = skillScopeKey(scope), owner = privateInputScope(session), revision = skillCatalogRevision;
  const isolatedBackend = ["claude", "antigravity"].includes(payload.backend) ? payload.backend : "";
  const current = () => privateInputScope(session) === owner && revision === skillCatalogRevision;
  if (!force && !skillCatalogUsable(scope) && readScope === owner) {
    if (!isolatedBackend && !catalogUsable({ loadedAt: globalSkillsLoadedAt })) {
      const global = await optionalCachedRead(readCache.get(owner, "skills", "global"), 50);
      if (current() && catalogUsable(global) && Array.isArray(global.data) && global.data.every(validCachedSkill)) {
        setGlobalSkillChoices(global.data); setGlobalSkillsLoadedAt(global.loadedAt);
        setGlobalSkillEpoch(typeof global.epoch === "string" ? global.epoch : "");
        setGlobalSkillsInvalidated(global.invalidated === true);
      }
    }
    const cached = await optionalCachedRead(readCache.get(owner, "skills", key), 50);
    if (current() && catalogUsable(cached) && Array.isArray(cached.data) && Array.isArray(cached.globalPaths)
        && cached.data.every(validCachedSkill) && cached.globalPaths.every(path => typeof path === "string")
        && (isolatedBackend ? cached.backend === isolatedBackend && cached.instanceId === payload.instanceId
            && cached.data.every(skill => skill.backend === isolatedBackend)
          : !["claude", "antigravity"].includes(cached.backend) && catalogUsable({ loadedAt: globalSkillsLoadedAt }))) {
      skillCatalogs.set(key, cached);
    }
  }
  if (!current()) return null;
  if (!force && skillCatalogUsable(scope)) {
    if (skillCatalogNeedsRefresh(scope) && Date.now() >= (skillCatalogRetryAt.get(key) || 0))
      void refreshSkillCatalogRecord(scope, payload, true, { paneScope }).catch(() => {});
    scheduleCatalogRefresh();
    return skillCatalogs.get(key);
  }
  return refreshSkillCatalogRecord(scope, payload, force
    || !isolatedBackend && !!globalSkillsLoadedAt && catalogNeedsRefresh({ loadedAt: globalSkillsLoadedAt }), { paneScope });
}

async function refreshSkillCatalogRecord(scope, payload, force, { paneScope = false } = {}) {
  const key = skillScopeKey(scope), owner = privateInputScope(session), revision = skillCatalogRevision;
  if (skillCatalogRequests.has(key)) return skillCatalogRequests.get(key);
  const current = () => privateInputScope(session) === owner && revision === skillCatalogRevision;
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
  const controller = typeof AbortController === "function" ? new AbortController() : null;
  const request = (async () => {
    const result = await api("/api/read/skills", { ...payload, forceReload: force }, undefined, controller?.signal);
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
    const mergedGlobals = new Map((catalogUsable({ loadedAt: globalSkillsLoadedAt })
      ? globalSkillChoices : []).map(skill => [skill.path, skill]));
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
    skillScopeAliases.set(scope, resolvedKey);
    skillCatalogs.delete(resolvedKey); skillCatalogs.set(resolvedKey, record);
    skillCatalogRetryAt.delete(key); skillCatalogRetryAt.delete(resolvedKey);
    skillCatalogFailures.delete(key); skillCatalogFailures.delete(resolvedKey);
    while (skillCatalogs.size > 64) {
      const oldest = skillCatalogs.keys().next().value;
      skillCatalogs.delete(oldest); skillCatalogRetryAt.delete(oldest); skillCatalogFailures.delete(oldest);
    }
    if (!isolated) cacheDisplayData("skills", "global", { data: globalSkillChoices, loadedAt, epoch: globalSkillEpoch },
      { maxAge: catalogFallbackMs });
    cacheDisplayData("skills", resolvedKey, record, { maxAge: catalogFallbackMs });
    if (isolated && key !== resolvedKey)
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
  request.paneScope = paneScope;
  skillCatalogRequests.set(key, request);
  try { return await request; }
  catch (error) {
    if (controller?.signal?.aborted || error?.name === "AbortError") return null;
    if (current()) {
      // 连续失败退避：第 n 次失败后等 catalogRetryMs × 2^(n-1)，30 分钟封顶；只影响后台自动刷新，
      // 用户打开菜单、显式刷新仍立即读取（readSkillCatalog 对显式读取不看 skillCatalogRetryAt）。
      const failures = Math.min((skillCatalogFailures.get(key) || 0) + 1, 16);
      skillCatalogFailures.set(key, failures);
      skillCatalogRetryAt.set(key, Date.now() + Math.min(catalogRetryMs * 2 ** (failures - 1), 30 * 60 * 1000));
    }
    throw error;
  }
  finally {
    if (skillCatalogRequests.get(key) === request) {
      skillCatalogRequests.delete(key);
      scheduleCatalogRefresh();
    }
  }
}

export async function loadSkillChoices(scope, payload, { force = false } = {}) {
  if (!force && skillLoading?.scope === scope) return skillLoading.promise;
  const version = setSkillLoadVersion(skillLoadVersion + 1), selection = readMainSessionState().selectionVersion, owner = privateInputScope(session);
  const loading = setSkillLoading({ scope });
  if (skillScope !== scope) {
    setSkillChoices(["claude", "antigravity"].includes(payload.backend) ? [] : [...globalSkillChoices]); setSkillScope(""); setSkillRenderVersion(skillRenderVersion + 1);
    setAppliedSkillCatalog(setAppliedGlobalSkills(null));
  }
  loading.promise = (async () => {
    try {
      const record = await readSkillCatalog(scope, payload, force);
      if (record && version === skillLoadVersion && selection === readMainSessionState().selectionVersion
          && privateInputScope(session) === owner) {
        applySkillCatalog(skillCatalogs.get(skillScopeKey(scope)) || record, scope);
        // 冷启动命中新鲜 IndexedDB 缓存时不会再触发远端响应广播，此处统一通知已挂载面板及时展开斜杠菜单。
        if (typeof notifyAllPanesSkillsUpdated === "function") notifyAllPanesSkillsUpdated(scope);
        else if (typeof notifySidePanesSkillsUpdated === "function") notifySidePanesSkillsUpdated(scope);
      }
    } finally {
      if (skillLoading === loading) { setSkillLoading(null); scheduleCatalogRefresh(); }
    }
  })();
  return loading.promise;
}

// 多实例面板与历史消息专用无副作用 Skill 目录加载：仅写入 skillCatalogs 并广播所有面板，不改写主会话全局 skillChoices / skillScope / skillLoading。
export async function loadPaneSkillChoices(scope, payload, { force = false } = {}) {
  const owner = privateInputScope(session);
  const record = await readSkillCatalog(scope, payload, force, { paneScope: true });
  if (record && privateInputScope(session) === owner) {
    if (typeof notifyAllPanesSkillsUpdated === "function") notifyAllPanesSkillsUpdated(scope);
    else if (typeof notifySidePanesSkillsUpdated === "function") notifySidePanesSkillsUpdated(scope);
  }
  return record;
}

function invalidateSkillCatalogs() {
  setSkillCatalogRevision(skillCatalogRevision + 1); skillCatalogRequests.clear();
  skillCatalogRetryAt.clear(); skillCatalogFailures.clear();
  setGlobalSkillEpoch(randomId()); setGlobalSkillsInvalidated(true);
  setSkillLoading(null); setSkillLoadVersion(skillLoadVersion + 1); setMessageSkillLoadScope("");
  if (globalSkillsLoadedAt) cacheDisplayData("skills", "global", {
    data: globalSkillChoices, loadedAt: globalSkillsLoadedAt, epoch: globalSkillEpoch, invalidated: true
  }, { maxAge: catalogFallbackMs });
  scheduleCatalogRefresh();
}

export async function refreshSkillCatalog({ reload = true } = {}) {
  invalidateSkillCatalogs();
  if (!reload) return;
  const context = activeSkillCatalogContext();
  if (context) await loadSkillChoices(context.scope, context.payload, { force: true });
}

// Antigravity 原生 /goal 能力须按当前会话/项目工作区经 ACP available_commands_update 动态探测；
// 进入新建会话、打开未探测历史会话或打开“+”菜单时静默触发，避免必须先输入 / 才在“+”菜单出现“目标”。
export function ensureAntigravityCommandCatalog({ interactive = false } = {}) {
  if (!isAntigravity() || !session || !connected || threadReadOnly()) return;
  if (!readMainSessionState().creating && readMainSessionState().thread?.id === readMainSessionState().selectedId
      && typeof readMainSessionState().thread?.nativeCapabilities?.goal === "boolean"
      && typeof readMainSessionState().thread?.nativeCapabilities?.fork === "boolean") return;
  const context = activeSkillCatalogContext();
  if (!context) return;
  const key = skillScopeKey(context.scope);
  const cached = skillCatalogs.get(key);
  if (skillCatalogUsable(context.scope)) {
    applySkillCatalog(cached, context.scope);
    if (typeof cached?.nativeCapabilities?.fork === "boolean" || cached?.forkProbed === true) return;
    // 升级前落盘的旧缓存缺少布尔型 fork 能力时，先沿用旧目录，再在后台受退避保护补刷一次。
    if (skillCatalogRequests.has(key)) return;
    if (!interactive && Date.now() < (skillCatalogRetryAt.get(key) || 0)) return;
    void loadSkillChoices(context.scope, context.payload, { force: true }).catch(() => {});
    return;
  }
  if (skillCatalogRequests.has(key)) return;
  if (!interactive && Date.now() < (skillCatalogRetryAt.get(key) || 0)) return;
  void loadSkillChoices(context.scope, context.payload).catch(() => {});
}
