import { getConversationPanesForThread, getMainPaneComposer, readMainSessionState } from "../core/pane-registry";
import { getSidebar } from "../core/state";
import { SLASH_COMMAND_ALIASES, resolveSessionSkillList, scoreSlashCandidate } from "./composer-rules";

// Skill 目录：可选 Skill 与全局目录的状态、目录缓存与刷新判断、斜杠命令匹配。

export const catalogCacheMs = 60 * 60 * 1000;
export const catalogRefreshAheadMs = 5 * 60 * 1000,
  catalogRetryMs = 60 * 1000;
export const catalogFallbackMs = 7 * 24 * 60 * 60 * 1000;
export const skillCatalogs = new Map<any, any>(),
  skillScopeAliases = new Map<any, any>(),
  skillCatalogRequests = new Map<any, any>();
export const skillCatalogHydrating = new Map<any, any>();
export const skillCatalogPendingPromotions = new Set<any>();
export const skillCatalogRetryAt = new Map<any, any>();
// 用户要求减少无效请求：目录读取连续失败时按次数退避重试（catalogRetryMs 起逐次翻倍，30 分钟封顶），
// 成功、用户显式刷新或目录失效后归零。以前固定每分钟重试，会话已读不到时会一直请求服务端并在日志里留下失败记录
// （2026-11-25 实测同一会话 2 小时失败 138 次）。同步核对：skills.js 的失败、成功、失效三处。
export const skillCatalogFailures = new Map<any, any>();
export let globalSkillChoices: any = [],
  globalSkillsLoadedAt: any = 0;
export function setGlobalSkillChoices(value?: any): any {
  return (globalSkillChoices = value);
}
export function setGlobalSkillsLoadedAt(value?: any): any {
  return (globalSkillsLoadedAt = value);
}
export let skillCatalogRevision: any = 0,
  globalSkillEpoch: any = "",
  globalSkillsInvalidated: any = false;
const skillCatalogRevisionListeners = new Set<() => void>();
export function subscribeProtocolSkillCatalogRevision(listener: () => void): () => void {
  skillCatalogRevisionListeners.add(listener);
  return () => {
    skillCatalogRevisionListeners.delete(listener);
  };
}
export function getProtocolSkillCatalogRevision(): number {
  return Number(skillCatalogRevision) || 0;
}
export function setSkillCatalogRevision(value?: any): any {
  skillCatalogRevision = value;
  for (const listener of skillCatalogRevisionListeners) listener();
  return skillCatalogRevision;
}
export function setGlobalSkillEpoch(value?: any): any {
  return (globalSkillEpoch = value);
}
export function setGlobalSkillsInvalidated(value?: any): any {
  return (globalSkillsInvalidated = value);
}
export let appliedSkillCatalog: any = null,
  appliedGlobalSkills: any = null;
export function setAppliedSkillCatalog(value?: any): any {
  return (appliedSkillCatalog = value);
}
export function setAppliedGlobalSkills(value?: any): any {
  return (appliedGlobalSkills = value);
}
let catalogRefreshTimer: any = null;
export function setCatalogRefreshTimer(value?: any): any {
  return (catalogRefreshTimer = value);
}
export function setSelectedSkills(value?: any): any {
  const next: any = Array.isArray(value) ? value : [];
  const st: any = getMainPaneComposer()?.state;
  if (st) st.selectedSkills = next;
  return next;
}
export let skillChoices: any = [],
  skillIndex: any = 0,
  skillLoadVersion: any = 0,
  skillScope: any = "";
export function setSkillIndex(value?: any): any {
  return (skillIndex = value);
}
export function setSkillChoices(value?: any): any {
  return (skillChoices = value);
}
export function setSkillLoadVersion(value?: any): any {
  return (skillLoadVersion = value);
}
export function setSkillScope(value?: any): any {
  return (skillScope = value);
}
export let skillLoading: any = null;
export function setSkillLoading(value?: any): any {
  return (skillLoading = value);
}
export let skillRenderVersion: any = 0,
  messageSkillLoadScope: any = "";
export function setSkillRenderVersion(value?: any): any {
  return (skillRenderVersion = value);
}
export function setMessageSkillLoadScope(value?: any): any {
  return (messageSkillLoadScope = value);
}
export function compactCommandMatches(query?: any): any {
  return scoreSlashCandidate(query, { names: SLASH_COMMAND_ALIASES.compact }) > 0;
}
export function promptOptimizationCommandMatches(query?: any): any {
  return scoreSlashCandidate(query, { names: SLASH_COMMAND_ALIASES.promptOptimize }) > 0;
}
export function moveSlashIndex(entries?: any, offset?: any): any {
  const enabled: any = entries.map((entry?: any, index?: any) => (entry.enabled ? index : -1)).filter((index: any) => index >= 0);
  if (!enabled.length) return;
  const current: any = enabled.indexOf(skillIndex);
  skillIndex = enabled[(current < 0 ? 0 : current + offset + enabled.length) % enabled.length];
}
export function catalogWithinMaxAge(value?: any, maxAgeMs?: any): any {
  const loadedAt: any = value?.loadedAt;
  const age = Date.now() - loadedAt;
  return Number.isFinite(loadedAt) && loadedAt > 0 && age >= 0 && age < maxAgeMs;
}
export function catalogNeedsRefresh(value?: any): any {
  return !catalogWithinMaxAge(value, catalogCacheMs) || Date.now() - value.loadedAt >= catalogCacheMs - catalogRefreshAheadMs;
}
export function stopCatalogRefresh(): any {
  clearTimeout(catalogRefreshTimer);
  catalogRefreshTimer = null;
}
export function validCachedSkill(skill?: any): any {
  if (typeof skill?.name !== "string" || typeof skill?.path !== "string") return false;
  if (skill.backend === "claude" || skill.backend === "antigravity") {
    return skill.command === skill.name && /^[\p{L}\p{N}\p{M}_.:-]{1,256}$/u.test(skill.command) && skill.path === `${skill.backend}-skill:${skill.command}`;
  }
  return true;
}
function isolatedSkillBackend(scope?: any): any {
  return scope.startsWith("claude:") ? "claude" : scope.startsWith("antigravity:") ? "antigravity" : "";
}
export function parseSkillScope(scope?: any): any {
  if (typeof scope !== "string" || !scope) return { backend: "", instanceId: "", baseScope: "" };
  const backend: any = isolatedSkillBackend(scope);
  if (!backend) return { backend: "", instanceId: "", baseScope: scope };
  const rest: any = scope.slice(backend.length + 1);
  if (rest.endsWith(":projectless")) {
    const instanceId: any = rest.slice(0, -":projectless".length);
    return instanceId ? { backend, instanceId, baseScope: "projectless" } : { backend, instanceId: "", baseScope: "" };
  }
  const splitAt: any = Math.max(rest.lastIndexOf(":thread:"), rest.lastIndexOf(":project:"));
  if (splitAt <= 0) return { backend, instanceId: "", baseScope: "" };
  return { backend, instanceId: rest.slice(0, splitAt), baseScope: rest.slice(splitAt + 1) };
}
function resolveSkillScopeCwd(baseScope?: any): any {
  if (typeof baseScope !== "string" || !baseScope) return "";
  if (baseScope.startsWith("thread:")) {
    const id: any = baseScope.slice(7);
    const mainState: any = readMainSessionState();
    if (mainState.thread?.id === id && mainState.thread.cwd) return mainState.thread.cwd;
    const paneCwd: any = getConversationPanesForThread(id).find((pane: any) => pane?.state?.thread?.id === id && pane.state.thread.cwd)?.state.thread.cwd;
    if (paneCwd) return paneCwd;
    return (
      [
        ...(getSidebar()?.recent || []),
        ...(getSidebar()?.pinnedThreads || []),
        ...(getSidebar()?.projects || []).flatMap((project: any) => project.threads || []),
      ].find((item: any) => item.id === id)?.cwd || ""
    );
  }
  if (baseScope.startsWith("project:")) {
    return getSidebar()?.projects?.find((project: any) => project.id === baseScope.slice(8))?.roots?.[0] || "";
  }
  return "";
}
export function skillCwdKey(cwd?: any): any {
  if (typeof cwd !== "string" || !cwd) return null;
  const path: any = cwd.replaceAll("\\", "/").replace(/\/+$/, "") || "/";
  return `cwd:${/^[a-z]:(?:\/|$)/i.test(path) || path.startsWith("//") ? path.toLowerCase() : path}`;
}
// 用户要求 Skill 目录优先复用缓存并静默更新：三端统一按工作目录（Claude/Antigravity 附加 backend 与 instanceId）计算缓存键，
// 使同一实例同一项目的历史会话、新建会话和侧边面板共享内存与持久化目录，同时严守跨实例与跨项目隔离。
export function skillScopeKey(scope?: any): any {
  if (skillScopeAliases.has(scope)) return skillScopeAliases.get(scope);
  const isolated: any = isolatedSkillBackend(scope);
  const { instanceId, baseScope } = parseSkillScope(scope);
  const cwdKey: any = skillCwdKey(resolveSkillScopeCwd(baseScope));
  if (isolated) {
    return instanceId && cwdKey ? JSON.stringify([isolated, instanceId, cwdKey]) : `context:${scope}`;
  }
  return cwdKey || `context:${scope}`;
}
export function skillCatalogFresh(scope?: any): any {
  const record: any = skillCatalogs.get(skillScopeKey(scope)),
    isolated: any = isolatedSkillBackend(scope);
  if (isolated) return record?.backend === isolated && record.epoch === globalSkillEpoch && catalogWithinMaxAge(record, catalogCacheMs);
  return (
    !globalSkillsInvalidated &&
    (record?.epoch || "") === globalSkillEpoch &&
    catalogWithinMaxAge(record, catalogCacheMs) &&
    catalogWithinMaxAge({ loadedAt: globalSkillsLoadedAt }, catalogCacheMs)
  );
}
export function skillCatalogUsable(scope?: any): any {
  const isolated: any = isolatedSkillBackend(scope);
  if (isolated) {
    const record: any = skillCatalogs.get(skillScopeKey(scope));
    return record?.backend === isolated && catalogWithinMaxAge(record, catalogFallbackMs);
  }
  return (
    catalogWithinMaxAge(skillCatalogs.get(skillScopeKey(scope)), catalogFallbackMs) &&
    catalogWithinMaxAge({ loadedAt: globalSkillsLoadedAt }, catalogFallbackMs)
  );
}
export function skillCatalogNeedsRefresh(scope?: any): any {
  return (
    !skillCatalogFresh(scope) ||
    catalogNeedsRefresh(skillCatalogs.get(skillScopeKey(scope))) ||
    (!isolatedSkillBackend(scope) && catalogNeedsRefresh({ loadedAt: globalSkillsLoadedAt }))
  );
}
export function projectSkillCatalogRecord(record?: any, globals: any = globalSkillChoices): any {
  if (!record || !Array.isArray(record.data)) return [];
  if (["claude", "antigravity"].includes(record.backend)) return [...record.data];
  const allowedGlobals: any = Array.isArray(record.globalPaths) ? new Set<any>(record.globalPaths) : null;
  const list: any = Array.isArray(globals) ? globals : [];
  return [...(allowedGlobals ? list.filter((skill: any) => allowedGlobals.has(skill.path)) : list), ...record.data];
}
export function readSkillsForScope(scope?: any, { fallbackScope = skillScope, fallbackChoices = skillChoices }: any = {}): any {
  return resolveSessionSkillList(scope, {
    skillScope: fallbackScope,
    skillChoices: fallbackChoices,
    skillCatalogs,
    globalSkillChoices,
    skillScopeKey,
  });
}
export function skillCatalogPending(scope?: any): any {
  if (!scope) return false;
  const key: any = skillScopeKey(scope);
  const contextKey = `context:${scope}`;
  if (skillCatalogRequests.has(key) || (contextKey !== key && skillCatalogRequests.has(contextKey))) return true;
  if (typeof skillCatalogHydrating !== "undefined" && (skillCatalogHydrating.has(key) || (contextKey !== key && skillCatalogHydrating.has(contextKey))))
    return true;
  if (skillLoading?.scope) {
    return skillLoading.scope === scope || skillScopeKey(skillLoading.scope) === key;
  }
  return false;
}
