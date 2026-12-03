// 斜杠命令与 Skill：命令菜单渲染与更新、Skill 目录的读取与刷新调度、选择压缩命令及输入事件处理；目录状态与缓存判断在 skill-catalog.js，选择 Skill 在 selected-skills.js。

import { $ } from "../../ui/dom.js";
import { icon } from "../../ui/icons.js";
import { createMenuEmpty, createMenuGroup, createMenuItem } from "../../ui/menu-parts.js";
import { closePopup } from "../../ui/popup.js";
import { closeComposerMenus, loadModels, scheduleMessages, updateComposer } from "../../core/actions.js";
import { notifySidePanesSkillsUpdated } from "../../core/pane-registry.js";
import {
  busy, connected, creating, pageLeaving, selectedId, selectionVersion, session, stopping, thread
} from "../../core/state.js";
import { readCache } from "../../core/stores.js";
import { randomId } from "../../core/util.js";
import { api } from "../api.js";
import { closeSkillMenu, fitComposerMenu } from "./composer-menus.js";
import { rememberDraft, rememberQueuedMessageEdit } from "./drafts.js";
import { closeContextUsageTip, compactUsageDescription, contextUsage } from "./metrics.js";
import { modelContextKey } from "./model-catalog.js";
import {
  modelDefaults, modelsLoadedAt, modelsPromise, modelsRetryAt, modelsScope, setModelDefaults
} from "./options-state.js";
import {
  forgetPromptCanonicalText, promptDomText, promptSelection, restorePromptCanonicalContent,
  setPromptSelection, skillIdentity, skillVisibleName, syncPromptTrailingBreak,
  syncSelectedSkillsFromPrompt, writePromptContent
} from "./prompt-editor.js";
import { activatePromptOptimization } from "./prompt-optimization.js";
import { selectSkill } from "./selected-skills.js";
import {
  appliedGlobalSkills, appliedSkillCatalog, catalogCacheMs, catalogFallbackMs, catalogFresh,
  catalogNeedsRefresh, catalogRefreshAheadMs, catalogRetryMs, catalogUsable, compactCommandIcon,
  compactCommandMatches, globalSkillChoices, globalSkillEpoch, globalSkillsLoadedAt,
  goalComposerIcon, normalizeSlashIndex, promptOptimizationCommandIcon, promptOptimizationCommandMatches,
  selectedSkills, setAppliedGlobalSkills,
  setAppliedSkillCatalog, setCatalogRefreshTimer, setGlobalSkillChoices, setGlobalSkillEpoch,
  setGlobalSkillsInvalidated, setGlobalSkillsLoadedAt, setMessageSkillLoadScope,
  setSkillCatalogRevision, setSkillChoices, setSkillIndex, setSkillLoadVersion, setSkillLoading,
  setSkillRenderVersion, setSkillScope, skillCatalogFresh, skillCatalogNeedsRefresh,
  skillCatalogFailures, skillCatalogRequests, skillCatalogRetryAt, skillCatalogRevision, skillCatalogUsable,
  skillCatalogs, skillChoices, skillCwdKey, skillIndex, skillLoadVersion, skillLoading,
  skillRenderVersion, skillScope, skillScopeAliases, skillScopeKey, slashQuery, stopCatalogRefresh,
  validCachedSkill
} from "./skill-catalog.js";
import { compactContext, compactionLocked } from "../conversation/compaction.js";
import { forkAvailable, forkThread } from "../conversation/fork.js";
import { pending } from "../conversation/pending-state.js";
import { goalComposerReason, selectGoalCommand } from "../goal/composer.js";
import { goalCommandMatches, selectedGoal } from "../goal/state.js";
import { editingMessage } from "../messages/message-edit.js";
import { editingQueuedMessage } from "../queue/state.js";
import { antigravityCommandSupported, claudeCommandSupported, claudeCompactMenuVisible } from "../session/action-capabilities.js";
import { backendCapability, isAntigravity, isClaude, privateInputScope, queueCapability, temporarySideThread, threadForkAllowed, threadReadOnly } from "../session/capabilities.js";
import { activeInstanceId } from "../session/instances.js";
import { cacheDisplayData, currentThreadDisplay, optionalCachedRead, readScope } from "../session/thread-cache.js";

export function compactCommandAvailable() {
  if (isAntigravity() && thread?.capabilities?.compact === false) return false;
  if (isClaude() && !claudeCommandSupported("compact")) return false;
  return !!session && !creating && !!selectedId && thread?.id === selectedId && !threadReadOnly() && connected
    && !busy && !stopping && !pending && !editingMessage && !editingQueuedMessage && !compactionLocked(selectedId);
}
export function forkCommandAvailable(query = slashQuery()) {
  // /fork 沿用 Codex 的空编辑框语义；已有文字/Skill/目标时不带入新分支，也不清除它们。
  const text = $("#prompt")?.value || "";
  return !!query && forkAvailable() && !editingMessage && !editingQueuedMessage && !selectedGoal
    && !selectedSkills.length && !(text.slice(0, query.start) + text.slice(query.end)).trim();
}
export function slashMenuEntries(query = slashQuery()) {
  if (!query) return [];
  const entries = [];
  // 用户要求在已有文字或文件内容后面输入 / 时同样显示 Skill：不再按“必须位于消息开头”过滤 Claude 与 Antigravity 的 Skill，
  // 三端在任意触发 / 菜单的位置均可检索并插入 Skill（同步核对 selected-skills.js 的 selectSkill）。
  entries.push(...skillChoices.filter(skill => !selectedSkills.some(item => skillIdentity(item) === skillIdentity(skill))
    && [skill.name, skill.displayName, skill.description].some(value => String(value).toLowerCase().includes(query.query)))
    .map(skill => ({ type: "skill", enabled: true, skill })));
  if (compactCommandMatches(query.query)
      && (!isAntigravity() || thread?.capabilities?.compact !== false)
      && (!isClaude() || (typeof claudeCompactMenuVisible === "function" ? claudeCompactMenuVisible() : claudeCommandSupported("compact"))))
    entries.push({ type: "compact", enabled: compactCommandAvailable() });
  // 用户要求分支紧接“压缩”并与回复菜单同名；保留旧搜索词，不支持的会话不显示禁用占位。
  if (threadForkAllowed() && ["fork", "分支到新聊天", "在新聊天中分支"].some(value => value.includes(query.query)))
    entries.push({ type: "fork", enabled: forkCommandAvailable(query) });
  if (!temporarySideThread() && goalCommandMatches(query.query)
      && (!isClaude() || claudeCommandSupported("goal"))
      && (!isAntigravity() || typeof antigravityCommandSupported === "function" && antigravityCommandSupported("goal")))
    entries.push({ type: "goal", enabled: !goalComposerReason() });
  // 用户要求在 / 菜单提供提示词优化；独立优化服务不依赖 Claude 原生压缩或目标能力。
  if (promptOptimizationCommandMatches(query.query)) {
    const control = $("#prompt-optimize");
    entries.push({ type: "promptOptimize", enabled: !!control && !control.disabled && !threadReadOnly() });
  }
  return entries;
}
export function renderSkillMenu(message) {
  const menu = $("#skill-menu"), query = slashQuery();
  if (!menu || !query || threadReadOnly()) { closeSkillMenu(); return; }
  closePopup(); closeContextUsageTip();
  menu.hidden = false; $("#model-settings").hidden = true; $("#model-button").setAttribute("aria-expanded", "false");
  $("#prompt").setAttribute("aria-expanded", "true");
  const queryChanged = menu.dataset.query !== query.query;
  const scrollTop = queryChanged ? 0 : $(".skill-options", menu)?.scrollTop || 0;
  // 大字号、软键盘压缩空间时命令分组可独立滚动；后台重绘也须保留该区域的阅读位置。
  const commandScrollTop = queryChanged ? 0 : $(".skill-menu-footer", menu)?.scrollTop || 0;
  const previousActive = $("#prompt").getAttribute("aria-activedescendant");
  menu.dataset.query = query.query;
  menu.replaceChildren();
  const list = createMenuGroup("", "skill-options");
  menu.append(list);
  const entries = slashMenuEntries(query);
  normalizeSlashIndex(entries);
  const active = entries[skillIndex]?.enabled ? skillIndex : -1;
  const commands = entries.filter(entry => entry.type !== "skill");
  const skills = entries.filter(entry => entry.type === "skill");
  const appendOption = (entry, index, root) => {
    if (entry.type !== "skill") {
      const goal = entry.type === "goal", optimize = entry.type === "promptOptimize", fork = entry.type === "fork";
      const usage = entry.type === "compact" ? contextUsage(currentThreadDisplay()?.tokenUsage) : null;
      const label = fork ? "分支到新聊天" : optimize ? "提示词优化" : goal ? "目标" : "压缩";
      const reason = goal ? goalComposerReason() : "";
      const action = fork ? selectForkCommand : optimize ? selectPromptOptimizationCommand : goal ? () => selectGoalCommand() : selectCompactCommand;
      const description = fork ? "在当前工作区继续最新会话历史"
        : optimize ? "使用已配置的模型改写当前输入"
        : goal ? reason || "设置要持续追求的目标" : compactUsageDescription(usage);
      const node = createMenuItem({
        label, accessibleLabel: reason || label, description, action, disabled: !entry.enabled,
        role: "option", selected: index === active, showCheck: false, labelTag: "strong",
        labelClassName: "slash-command-copy", descriptionClassName: "slash-command-usage",
        renderIcon: () => fork ? icon("fork") : optimize ? promptOptimizationCommandIcon() : goal ? goalComposerIcon() : compactCommandIcon(),
        className: `skill-option slash-command-option${index === active ? " active" : ""}${goal ? " slash-goal-option" : ""}`
      });
      node.id = `skill-option-${index}`;
      // 用户要求 Slash 复用菜单视觉时仍由编辑器持有焦点，不能通过菜单按钮抢走光标。
      node.onmousedown = event => event.preventDefault();
      root.append(node);
      return;
    }
    const skill = entry.skill;
    const label = skillVisibleName(skill);
    const node = createMenuItem({ label, accessibleLabel: skill.argumentHint ? `${label} ${skill.argumentHint}` : label,
      description: skill.description, action: () => selectSkill(skill), role: "option",
      selected: index === skillIndex, showCheck: false, labelTag: "strong",
      className: `skill-option${index === active ? " active" : ""}` });
    node.id = `skill-option-${index}`;
    node.onmousedown = event => event.preventDefault();
    root.append(node);
  };
  if (message || !skills.length && !commands.length) list.append(createMenuEmpty(message || "没有匹配的可用 Skill", "popover-empty"));
  for (const entry of skills) appendOption(entry, entries.indexOf(entry), list);
  if (commands.length) {
    const footer = createMenuGroup("", "skill-menu-footer");
    for (const command of commands) appendOption(command, entries.indexOf(command), footer);
    menu.append(footer);
  }
  fitComposerMenu(menu);
  list.scrollTop = scrollTop;
  const commandGroup = $(".skill-menu-footer", menu);
  if (commandGroup) commandGroup.scrollTop = commandScrollTop;
  if (active >= 0) {
    $("#prompt").setAttribute("aria-activedescendant", `skill-option-${active}`);
    if (queryChanged || previousActive !== `skill-option-${active}`)
      $(`#skill-option-${active}`)?.scrollIntoView({ block: "nearest" });
  } else $("#prompt").removeAttribute("aria-activedescendant");
}
function activeSkillCatalogContext() {
  const projectId = creating ? $("#project-select")?.value : "";
  const scope = selectedId ? `thread:${selectedId}` : projectId ? `project:${projectId}`
    : creating && backendCapability("projectlessCreation") ? "projectless" : "";
  if (!scope) return null;
  const payload = selectedId ? { threadId: selectedId } : { projectId };
  if (!isClaude() && !isAntigravity()) return { scope, payload };
  const backend = isAntigravity() ? "antigravity" : "claude";
  const instanceId = activeInstanceId();
  // 同一项目在不同环境实例中可加载不同命令/Skill，不能复用 Codex 或其他实例的目录。
  return instanceId ? { scope: `${backend}:${instanceId}:${scope}`,
    payload: { ...payload, backend, instanceId } } : null;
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
function applySkillCatalog(record, scope) {
  if (skillScope === scope && appliedSkillCatalog === record && appliedGlobalSkills === globalSkillChoices) return;
  const previous = skillScope === scope ? slashMenuEntries()[skillIndex] : null;
  const allowedGlobals = new Set(record.globalPaths);
  setSkillChoices(["claude", "antigravity"].includes(record.backend) ? [...record.data]
    : [...globalSkillChoices.filter(skill => allowedGlobals.has(skill.path)), ...record.data]);
  if (record.backend === "claude" && isClaude() && modelsScope === modelContextKey() && record.nativeCapabilities) {
    // 同次原生探测也确认压缩/目标能力；历史会话没有完整模型目录时也能按真实探测结果更新菜单底部入口。
    const changed = JSON.stringify(modelDefaults.nativeCapabilities) !== JSON.stringify(record.nativeCapabilities);
    setModelDefaults({ ...modelDefaults, nativeCapabilities: record.nativeCapabilities });
    if (changed) updateComposer();
  } else if (record.backend === "antigravity" && isAntigravity() && record.nativeCapabilities) {
    // Antigravity 原生能力按当前会话/项目工作区保留在 skillCatalogs 中，不写入同实例共享的 modelDefaults，避免跨项目串味。
    updateComposer();
  }
  setSkillScope(scope); setSkillIndex(0);
  if (previous) {
    const index = slashMenuEntries().findIndex(entry => entry.type === previous.type
      && (entry.type !== "skill" || skillIdentity(entry.skill) === skillIdentity(previous.skill)));
    if (index >= 0) setSkillIndex(index);
  }
  setAppliedSkillCatalog(record); setAppliedGlobalSkills(globalSkillChoices);
  setSkillRenderVersion(skillRenderVersion + 1); scheduleMessages();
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
    const record = { cwd: result.cwd, loadedAt, epoch: globalSkillEpoch,
      ...(isolated ? { backend: payload.backend, instanceId: result.instanceId, nativeCapabilities: result.nativeCapabilities } : {}),
      globalPaths: globals.map(skill => skill.path),
      data: isolated ? data : data.filter(skill => !["user", "system", "admin"].includes(skill.scope)) };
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
      if ($("#skill-menu") && !$("#skill-menu").hidden && document.activeElement === $("#prompt"))
        renderSkillMenu();
    }
    if (typeof notifySidePanesSkillsUpdated === "function") notifySidePanesSkillsUpdated(scope);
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
  const version = setSkillLoadVersion(skillLoadVersion + 1), selection = selectionVersion, owner = privateInputScope(session);
  const loading = setSkillLoading({ scope });
  if (skillScope !== scope) {
    setSkillChoices(["claude", "antigravity"].includes(payload.backend) ? [] : [...globalSkillChoices]); setSkillScope(""); setSkillRenderVersion(skillRenderVersion + 1);
    setAppliedSkillCatalog(setAppliedGlobalSkills(null));
  }
  loading.promise = (async () => {
    try {
      const record = await readSkillCatalog(scope, payload, force);
      if (record && version === skillLoadVersion && selection === selectionVersion
          && privateInputScope(session) === owner) {
        applySkillCatalog(skillCatalogs.get(skillScopeKey(scope)) || record, scope);
      }
    } finally {
      if (skillLoading === loading) { setSkillLoading(null); scheduleCatalogRefresh(); }
    }
  })();
  return loading.promise;
}
// 侧边面板与历史消息专用无副作用 Skill 目录加载：仅写入 skillCatalogs 并广播侧边面板，不改写主会话全局 skillChoices / skillScope / skillLoading。
export async function loadPaneSkillChoices(scope, payload, { force = false } = {}) {
  const owner = privateInputScope(session);
  const record = await readSkillCatalog(scope, payload, force, { paneScope: true });
  if (record && privateInputScope(session) === owner && typeof notifySidePanesSkillsUpdated === "function") {
    notifySidePanesSkillsUpdated(scope);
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
  if (!creating && thread?.id === selectedId && typeof thread?.nativeCapabilities?.goal === "boolean") return;
  const context = activeSkillCatalogContext();
  if (!context) return;
  const key = skillScopeKey(context.scope);
  if (skillCatalogUsable(context.scope)) {
    applySkillCatalog(skillCatalogs.get(key), context.scope);
    return;
  }
  if (skillCatalogRequests.has(key)) return;
  if (!interactive && Date.now() < (skillCatalogRetryAt.get(key) || 0)) return;
  void loadSkillChoices(context.scope, context.payload).catch(() => {});
}
export async function updateSkillMenu() {
  // 用户要求取回后复用 Skill 输入；会话操作命令仍由各自可用条件控制，不能随菜单一起放开。
  if (editingMessage || editingQueuedMessage && (editingQueuedMessage.state !== "editing"
      || !editingQueuedMessage.completeInput || !queueCapability("queuedDraftEditing"))) { closeSkillMenu(); return; }
  const query = slashQuery(), prompt = $("#prompt");
  if (!query || !session || threadReadOnly() || document.activeElement !== prompt) { closeSkillMenu(); return; }
  const context = activeSkillCatalogContext();
  if (!context) { renderSkillMenu("请先选择会话，或为新会话选择项目"); return; }
  const { scope, payload } = context;
  if (skillScope === scope && skillCatalogUsable(scope)) {
    renderSkillMenu();
    void loadSkillChoices(scope, payload).catch(() => {});
    return;
  }
  const selection = selectionVersion;
  if (skillCatalogUsable(scope)) {
    applySkillCatalog(skillCatalogs.get(skillScopeKey(scope)), scope);
    renderSkillMenu();
  } else renderSkillMenu(isClaude() ? "正在读取所选 Claude 实例的 Skill…"
    : isAntigravity() ? "正在通过 ACP 读取 Antigravity 可用命令…" : "正在读取本机可用 Skill…");
  const request = loadSkillChoices(scope, payload);
  const version = skillLoadVersion, deviceId = session.device.id;
  try {
    await request;
    if (skillScope === scope && selection === selectionVersion && $("#skill-menu") && !$("#skill-menu").hidden
        && document.activeElement === $("#prompt")) renderSkillMenu();
  } catch (error) {
    if (version === skillLoadVersion && selection === selectionVersion && session?.device.id === deviceId
        && $("#skill-menu") && !$("#skill-menu").hidden) renderSkillMenu(error.message);
  }
}
export function selectCompactCommand() {
  const query = slashQuery();
  if (!query || !compactCommandAvailable()) return;
  const prompt = $("#prompt");
  prompt.setRangeText("", query.start, query.end, "end");
  closeComposerMenus(); updateComposer(); prompt.focus();
  void compactContext();
}
export function selectForkCommand() {
  const query = slashQuery();
  if (!forkCommandAvailable(query)) return;
  const prompt = $("#prompt");
  prompt.setRangeText("", query.start, query.end, "end");
  rememberDraft(); closeComposerMenus(); updateComposer();
  void forkThread();
}
export function selectPromptOptimizationCommand() {
  const query = slashQuery(), control = $("#prompt-optimize");
  if (!query || !control || control.disabled || threadReadOnly()) return;
  const prompt = $("#prompt");
  // 用户要求只移除 / 查询文本，保留其余提示词、Skill 和附件，再复用现有独立优化流程。
  prompt.setRangeText("", query.start, query.end, "end");
  rememberDraft(); closeComposerMenus(); updateComposer(); prompt.focus({ preventScroll: true });
  void activatePromptOptimization();
}
export function handlePromptInput(event, { preserveCanonical = false } = {}) {
  // 用户要求末尾输入仍保持光标可见；撤销/重做沿用已恢复的滚动位置，不能当作新输入跟随。
  const followEnd = !["historyUndo", "historyRedo"].includes(event?.inputType);
  if (!preserveCanonical) forgetPromptCanonicalText();
  if (!preserveCanonical) {
    const prompt = $("#prompt");
    if (prompt?.querySelector("div,p")) {
      const selection = promptSelection(prompt), text = promptDomText(prompt);
      // 规整浏览器生成的 <div>/<p> 块前先以当前 DOM 同步内联标签状态，防止原生剪切或删除移除 Skill/目标/定时标签后被 writePromptContent 用旧状态复活。
      syncSelectedSkillsFromPrompt(prompt);
      writePromptContent(prompt, text);
      setPromptSelection(prompt, selection.start, selection.end, selection);
    }
  }
  if (event?.isComposing) { rememberQueuedMessageEdit(); updateComposer({ followEnd }); closeSkillMenu(); return; }
  if (preserveCanonical) restorePromptCanonicalContent();
  syncSelectedSkillsFromPrompt();
  syncPromptTrailingBreak($("#prompt"));
  rememberDraft();
  updateComposer({ followEnd });
  setSkillIndex(0); void updateSkillMenu();
  $("#prompt")?.editHistory?.commit();
}
