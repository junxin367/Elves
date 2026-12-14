// Skill 目录：可选 Skill 与全局目录的状态、目录缓存与刷新判断、斜杠命令匹配。

import { element } from "../../ui/dom.js";
import { icon, promptOptimizationIcon } from "../../ui/icons.js";
import { getConversationPanesForThread, getMainPaneComposer, readMainSessionState } from "../../core/pane-registry.js";
import { getSidebar } from "../../core/state.js";
import { SLASH_COMMAND_ALIASES, resolveSessionSkillList, scoreSlashCandidate } from "./composer-rules.js";

export const catalogCacheMs = 60 * 60 * 1000;
export const catalogRefreshAheadMs = 5 * 60 * 1000,
  catalogRetryMs = 60 * 1000;
export const catalogFallbackMs = 7 * 24 * 60 * 60 * 1000;
export const skillCatalogs = new Map(),
  skillScopeAliases = new Map(),
  skillCatalogRequests = new Map();
export const skillCatalogHydrating = new Map();
export const skillCatalogPendingPromotions = new Set();
export const skillCatalogRetryAt = new Map();
// 用户要求减少无效请求：目录读取连续失败时按次数退避重试（catalogRetryMs 起逐次翻倍，30 分钟封顶），
// 成功、用户显式刷新或目录失效后归零。以前固定每分钟重试，会话已读不到时会一直请求服务端并在日志里留下失败记录
// （2026-11-25 实测同一会话 2 小时失败 138 次）。同步核对：skills.js 的失败、成功、失效三处。
export const skillCatalogFailures = new Map();
export let globalSkillChoices = [],
  globalSkillsLoadedAt = 0;
export function setGlobalSkillChoices(value) {
  return (globalSkillChoices = value);
}
export function setGlobalSkillsLoadedAt(value) {
  return (globalSkillsLoadedAt = value);
}
export let skillCatalogRevision = 0,
  globalSkillEpoch = "",
  globalSkillsInvalidated = false;
export function setSkillCatalogRevision(value) {
  return (skillCatalogRevision = value);
}
export function setGlobalSkillEpoch(value) {
  return (globalSkillEpoch = value);
}
export function setGlobalSkillsInvalidated(value) {
  return (globalSkillsInvalidated = value);
}
export let appliedSkillCatalog = null,
  appliedGlobalSkills = null;
export function setAppliedSkillCatalog(value) {
  return (appliedSkillCatalog = value);
}
export function setAppliedGlobalSkills(value) {
  return (appliedGlobalSkills = value);
}
let catalogRefreshTimer = null;
export function setCatalogRefreshTimer(value) {
  return (catalogRefreshTimer = value);
}
export function setSelectedSkills(value) {
  const next = Array.isArray(value) ? value : [];
  const st = getMainPaneComposer()?.state;
  if (st) st.selectedSkills = next;
  return next;
}
export let skillChoices = [],
  skillIndex = 0,
  skillLoadVersion = 0,
  skillScope = "";
export function setSkillIndex(value) {
  return (skillIndex = value);
}
export function setSkillChoices(value) {
  return (skillChoices = value);
}
export function setSkillLoadVersion(value) {
  return (skillLoadVersion = value);
}
export function setSkillScope(value) {
  return (skillScope = value);
}
export let skillLoading = null;
export function setSkillLoading(value) {
  return (skillLoading = value);
}
export let skillRenderVersion = 0,
  messageSkillLoadScope = "";
export function setSkillRenderVersion(value) {
  return (skillRenderVersion = value);
}
export function setMessageSkillLoadScope(value) {
  return (messageSkillLoadScope = value);
}
export function compactCommandMatches(query) {
  return scoreSlashCandidate(query, { names: SLASH_COMMAND_ALIASES.compact }) > 0;
}
export function promptOptimizationCommandMatches(query) {
  return scoreSlashCandidate(query, { names: SLASH_COMMAND_ALIASES.promptOptimize }) > 0;
}
export function compactCommandIcon() {
  const node = icon("compactContext");
  node.classList.add("slash-command-icon");
  return node;
}
export function promptOptimizationCommandIcon() {
  const node = promptOptimizationIcon();
  node.classList.add("slash-command-icon");
  return node;
}
export function goalComposerIcon() {
  const node = element("span", "ui-icon slash-command-icon");
  node.setAttribute("aria-hidden", "true");
  node.innerHTML =
    '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.15"><circle cx="8" cy="8" r="6.25"/><circle cx="8" cy="8" r="3.25"/><circle cx="8" cy="8" r=".7" fill="currentColor" stroke="none"/></svg>';
  return node;
}
export function moveSlashIndex(entries, offset) {
  const enabled = entries.map((entry, index) => (entry.enabled ? index : -1)).filter(index => index >= 0);
  if (!enabled.length) return;
  const current = enabled.indexOf(skillIndex);
  skillIndex = enabled[(current < 0 ? 0 : current + offset + enabled.length) % enabled.length];
}
export function catalogWithinMaxAge(value, maxAgeMs) {
  const loadedAt = value?.loadedAt;
  const age = Date.now() - loadedAt;
  return Number.isFinite(loadedAt) && loadedAt > 0 && age >= 0 && age < maxAgeMs;
}
export function catalogNeedsRefresh(value) {
  return !catalogWithinMaxAge(value, catalogCacheMs) || Date.now() - value.loadedAt >= catalogCacheMs - catalogRefreshAheadMs;
}
export function stopCatalogRefresh() {
  clearTimeout(catalogRefreshTimer);
  catalogRefreshTimer = null;
}
export function validCachedSkill(skill) {
  if (typeof skill?.name !== "string" || typeof skill?.path !== "string") return false;
  if (skill.backend === "claude" || skill.backend === "antigravity") {
    return skill.command === skill.name && /^[\p{L}\p{N}\p{M}_.:-]{1,256}$/u.test(skill.command) && skill.path === `${skill.backend}-skill:${skill.command}`;
  }
  return true;
}
function isolatedSkillBackend(scope) {
  return scope.startsWith("claude:") ? "claude" : scope.startsWith("antigravity:") ? "antigravity" : "";
}
export function parseSkillScope(scope) {
  if (typeof scope !== "string" || !scope) return { backend: "", instanceId: "", baseScope: "" };
  const backend = isolatedSkillBackend(scope);
  if (!backend) return { backend: "", instanceId: "", baseScope: scope };
  const rest = scope.slice(backend.length + 1);
  if (rest.endsWith(":projectless")) {
    const instanceId = rest.slice(0, -":projectless".length);
    return instanceId ? { backend, instanceId, baseScope: "projectless" } : { backend, instanceId: "", baseScope: "" };
  }
  const splitAt = Math.max(rest.lastIndexOf(":thread:"), rest.lastIndexOf(":project:"));
  if (splitAt <= 0) return { backend, instanceId: "", baseScope: "" };
  return { backend, instanceId: rest.slice(0, splitAt), baseScope: rest.slice(splitAt + 1) };
}
function resolveSkillScopeCwd(baseScope) {
  if (typeof baseScope !== "string" || !baseScope) return "";
  if (baseScope.startsWith("thread:")) {
    const id = baseScope.slice(7);
    const mainState = readMainSessionState();
    if (mainState.thread?.id === id && mainState.thread.cwd) return mainState.thread.cwd;
    const paneCwd = getConversationPanesForThread(id).find(pane => pane?.state?.thread?.id === id && pane.state.thread.cwd)?.state.thread.cwd;
    if (paneCwd) return paneCwd;
    return (
      [
        ...(getSidebar()?.recent || []),
        ...(getSidebar()?.pinnedThreads || []),
        ...(getSidebar()?.projects || []).flatMap(project => project.threads || []),
      ].find(item => item.id === id)?.cwd || ""
    );
  }
  if (baseScope.startsWith("project:")) {
    return getSidebar()?.projects?.find(project => project.id === baseScope.slice(8))?.roots?.[0] || "";
  }
  return "";
}
export function skillCwdKey(cwd) {
  if (typeof cwd !== "string" || !cwd) return null;
  const path = cwd.replaceAll("\\", "/").replace(/\/+$/, "") || "/";
  return `cwd:${/^[a-z]:(?:\/|$)/i.test(path) || path.startsWith("//") ? path.toLowerCase() : path}`;
}
// 用户要求 Skill 目录优先复用缓存并静默更新：三端统一按工作目录（Claude/Antigravity 附加 backend 与 instanceId）计算缓存键，
// 使同一实例同一项目的历史会话、新建会话和侧边面板共享内存与持久化目录，同时严守跨实例与跨项目隔离。
export function skillScopeKey(scope) {
  if (skillScopeAliases.has(scope)) return skillScopeAliases.get(scope);
  const isolated = isolatedSkillBackend(scope);
  const { instanceId, baseScope } = parseSkillScope(scope);
  const cwdKey = skillCwdKey(resolveSkillScopeCwd(baseScope));
  if (isolated) {
    return instanceId && cwdKey ? JSON.stringify([isolated, instanceId, cwdKey]) : `context:${scope}`;
  }
  return cwdKey || `context:${scope}`;
}
export function skillCatalogFresh(scope) {
  const record = skillCatalogs.get(skillScopeKey(scope)),
    isolated = isolatedSkillBackend(scope);
  if (isolated) return record?.backend === isolated && record.epoch === globalSkillEpoch && catalogWithinMaxAge(record, catalogCacheMs);
  return (
    !globalSkillsInvalidated &&
    (record?.epoch || "") === globalSkillEpoch &&
    catalogWithinMaxAge(record, catalogCacheMs) &&
    catalogWithinMaxAge({ loadedAt: globalSkillsLoadedAt }, catalogCacheMs)
  );
}
export function skillCatalogUsable(scope) {
  const isolated = isolatedSkillBackend(scope);
  if (isolated) {
    const record = skillCatalogs.get(skillScopeKey(scope));
    return record?.backend === isolated && catalogWithinMaxAge(record, catalogFallbackMs);
  }
  return (
    catalogWithinMaxAge(skillCatalogs.get(skillScopeKey(scope)), catalogFallbackMs) &&
    catalogWithinMaxAge({ loadedAt: globalSkillsLoadedAt }, catalogFallbackMs)
  );
}
export function skillCatalogNeedsRefresh(scope) {
  return (
    !skillCatalogFresh(scope) ||
    catalogNeedsRefresh(skillCatalogs.get(skillScopeKey(scope))) ||
    (!isolatedSkillBackend(scope) && catalogNeedsRefresh({ loadedAt: globalSkillsLoadedAt }))
  );
}
export function projectSkillCatalogRecord(record, globals = globalSkillChoices) {
  if (!record || !Array.isArray(record.data)) return [];
  if (["claude", "antigravity"].includes(record.backend)) return [...record.data];
  const allowedGlobals = Array.isArray(record.globalPaths) ? new Set(record.globalPaths) : null;
  const list = Array.isArray(globals) ? globals : [];
  return [...(allowedGlobals ? list.filter(skill => allowedGlobals.has(skill.path)) : list), ...record.data];
}
export function readSkillsForScope(scope, { fallbackScope = skillScope, fallbackChoices = skillChoices } = {}) {
  return resolveSessionSkillList(scope, {
    skillScope: fallbackScope,
    skillChoices: fallbackChoices,
    skillCatalogs,
    globalSkillChoices,
    skillScopeKey,
  });
}
export function skillCatalogPending(scope) {
  if (!scope) return false;
  const key = skillScopeKey(scope);
  const contextKey = `context:${scope}`;
  if (skillCatalogRequests.has(key) || (contextKey !== key && skillCatalogRequests.has(contextKey))) return true;
  if (typeof skillCatalogHydrating !== "undefined" && (skillCatalogHydrating.has(key) || (contextKey !== key && skillCatalogHydrating.has(contextKey))))
    return true;
  if (skillLoading?.scope) {
    return skillLoading.scope === scope || skillScopeKey(skillLoading.scope) === key;
  }
  return false;
}
