// 可实例化会话输入区菜单与浮层控制器（SessionMenuController）：
// 统一承载任意可写会话面板的模型菜单（Top Layer popover）、斜杠/Skill 菜单、`+` 添加菜单、
// overlay-coordinator 浮层归属注册与 Esc/焦点收起逻辑。

import { composerLocalInputsSupported } from "../../attachments.js";
import { closeComposerMenus, loadModels, loadPaneSkillChoices } from "../../core/actions.js";
import { closeOverlaysForOwner, pathContainsNode, registerOverlay } from "../../core/overlay-coordinator.js";
import { session } from "../../core/state.js";
import { randomId } from "../../core/util.js";
import { activeDateTimePicker, closeDateTimePicker } from "../../ui/datetime.js";
import {
  createMenuEmpty, createMenuGroup, createMenuItem, createMenuSearch, shouldShowMenuSearch
} from "../../ui/menu-parts.js";
import { notice } from "../../ui/notice.js";
import { activePopup, closePopup, togglePopup } from "../../ui/popup.js";
import { compactionLocked } from "../conversation/compaction.js";
import { conversationInstanceId } from "../session/instances.js";
import {
  buildComposerAddMenuOptions, fitFloatingModelMenu, readSlashQuery, resolveSessionSkillContext,
  resolveSessionSkillList, supportedModelEffortsFor, supportsSessionGoalComposer
} from "./composer-rules.js";
import { closeContextUsageTip, compactUsageDescription, contextUsage, contextUsageTip } from "./metrics.js";
import { modelForId } from "./model-catalog.js";
import {
  defaultModelEffort, modelDefaults, modelLoadError, models, modelsLoadedAt, modelsPromise
} from "./options-state.js";
import {
  effortLabels, promptPlainText, promptSelection, promptSkillPlacements, setPromptSelection,
  skillNodeKey, skillVisibleName, syncSelectedSkillsFromPrompt, writePromptContent
} from "./prompt-editor.js";
import { scheduledTimeLabel } from "./scheduled-state.js";
import {
  globalSkillChoices, goalComposerIcon, skillCatalogUsable, skillCatalogs, skillChoices,
  skillScope, skillScopeKey
} from "./skill-catalog.js";

export function createSessionMenuController({
  pane,
  threadId,
  dom,
  state,
  attachments,
  lifecycleAbort,
  isDisposed,
  isReadOnly,
  activeThread,
  goalComposerReason,
  effectiveModelId,
  effectiveEffort,
  rememberDraft,
  updateComposer,
  triggerCompaction,
  activateOptimization,
  openSchedulePicker,
  getScheduleDialog,
  fitApprovalArea
}) {
  const { form, prompt, addBtn, modelBtn, modelMenu, skillMenu, contextInfoBtn, skillMenuId } = dom;
  let modelQuery = "";
  let skillIndex = 0;
  const unregisterOverlays = [];

  function closeSessionModelMenu() {
    if (modelMenu.hidden) return;
    if (modelMenu.hasAttribute("popover") && modelMenu.matches?.(":popover-open")) modelMenu.hidePopover();
    modelMenu.hidden = true;
    modelMenu.menuSearchVisible = false;
    modelQuery = "";
    modelBtn.setAttribute("aria-expanded", "false");
  }

  function closeSessionSkillMenu() {
    if (skillMenu.hidden) return;
    skillMenu.hidden = true;
    prompt.setAttribute("aria-expanded", "false");
    prompt.removeAttribute("aria-activedescendant");
  }

  // 普通 closeMenus 仅收起本面板自建菜单（模型/斜杠/用量气泡），严禁越权销毁 activePopup 或 modal dialog（根治 R19 P0）；
  // 面板隐藏、销毁或进入只读终态时，经 closeOwnedOverlays 按 ownerPaneId 精准清理含全局弹层在内的所有归属浮层。
  function closeOwnedOverlays(reason = "owner-hidden", { keepContextUsage = false } = {}) {
    const scheduleDialog = getScheduleDialog?.();
    if (scheduleDialog?.open) {
      closeDateTimePicker({ restoreFocus: false, revert: false });
      scheduleDialog.close();
    } else if (activeDateTimePicker && scheduleDialog?.contains?.(activeDateTimePicker.trigger)) {
      closeDateTimePicker({ restoreFocus: false, revert: false });
    }
    const exceptIds = keepContextUsage ? new Set([`pane-context-tip:${pane.id}`]) : null;
    closeOverlaysForOwner(pane.id, reason, { exceptIds });
    closeSessionModelMenu();
    closeSessionSkillMenu();
    if (!keepContextUsage && contextUsageTip?.trigger === contextInfoBtn) {
      closeContextUsageTip();
    }
  }

  function closeMenus({ keepContextUsage = false, keepModel = false, keepSkill = false } = {}) {
    if (!keepModel) closeSessionModelMenu();
    if (!keepSkill) closeSessionSkillMenu();
    if (!keepContextUsage && contextUsageTip?.trigger === contextInfoBtn) {
      closeContextUsageTip();
    }
  }

  unregisterOverlays.push(
    registerOverlay({
      id: `pane-context-tip:${pane.id}`,
      ownerPaneId: pane.id,
      kind: "tooltip",
      escPriority: 10,
      isOpen: () => contextUsageTip?.trigger === contextInfoBtn,
      containsPath: path => pathContainsNode(path, contextUsageTip?.node) || pathContainsNode(path, contextInfoBtn),
      close: (reason, event) => {
        if (contextUsageTip?.trigger !== contextInfoBtn) return false;
        if (reason === "escape") event?.preventDefault?.();
        closeContextUsageTip();
        if (reason === "escape") contextInfoBtn.focus?.({ preventScroll: true });
        return true;
      }
    }),
    registerOverlay({
      id: `pane-model:${pane.id}`,
      ownerPaneId: pane.id,
      kind: "model-menu",
      escPriority: 40,
      isOpen: () => !modelMenu.hidden,
      isFocused: activeEl => Boolean(activeEl && (modelMenu.contains(activeEl) || modelBtn.contains(activeEl))),
      containsPath: path => pathContainsNode(path, modelMenu) || pathContainsNode(path, modelBtn),
      close: (reason, event) => {
        if (modelMenu.hidden) return false;
        if (reason === "escape") event?.preventDefault?.();
        closeSessionModelMenu();
        if (reason === "escape") modelBtn.focus?.({ preventScroll: true });
        return true;
      }
    }),
    registerOverlay({
      id: `pane-skill:${pane.id}`,
      ownerPaneId: pane.id,
      kind: "skill-menu",
      escPriority: 45,
      isOpen: () => !skillMenu.hidden,
      containsPath: path => pathContainsNode(path, skillMenu) || pathContainsNode(path, prompt),
      close: (reason, event) => {
        if (skillMenu.hidden) return false;
        if (reason === "escape") event?.preventDefault?.();
        closeSessionSkillMenu();
        if (reason === "escape") prompt.focus?.({ preventScroll: true });
        return true;
      }
    })
  );

  function fitSessionModelMenu() {
    fitFloatingModelMenu(modelMenu, modelBtn);
  }

  function fitSessionSkillMenu() {
    if (skillMenu.hidden) return;
    const formTop = form.getBoundingClientRect().top || 300;
    const paneTop = pane.root?.getBoundingClientRect?.().top || 0;
    const viewport = window.visualViewport, height = viewport?.height || window.innerHeight;
    const viewportAvail = formTop - (viewport?.offsetTop || 0) - 16;
    const paneAvail = formTop - paneTop - 16;
    // 同时受视口高度与 .conversation-pane 自身上边界约束，避免被外层 overflow:hidden 与顶部标签栏裁切。
    skillMenu.style.maxHeight = `${Math.max(0, Math.min(480, height * .8, viewportAvail, paneAvail))}px`;
  }

  function refitMenus() {
    if (!modelMenu.hidden) fitSessionModelMenu();
    if (!skillMenu.hidden) fitSessionSkillMenu();
    fitApprovalArea?.();
  }

  function renderSessionModelMenu() {
    if (modelMenu.hidden) return;
    const prevSearch = modelMenu.querySelector(".model-search");
    const searchFocused = !!prevSearch && document.activeElement === prevSearch;
    const searchSelection = searchFocused ? [prevSearch.selectionStart, prevSearch.selectionEnd] : null;
    const modelScroll = modelMenu.querySelector(".model-options")?.scrollTop || 0;
    const effortScroll = modelMenu.querySelector(".effort-options")?.scrollTop || 0;
    const currentId = effectiveModelId();
    const currentModel = modelForId(currentId);
    const currentEff = effectiveEffort();
    const visibleModels = models.filter(item => item && !item.hiddenByInstance && typeof item.model === "string");
    modelMenu.menuSearchVisible = shouldShowMenuSearch("auto", visibleModels.length, modelMenu.menuSearchVisible);
    if (!modelMenu.menuSearchVisible && modelQuery) modelQuery = "";
    const query = modelQuery.trim().toLowerCase();
    const filtered = query
      ? visibleModels.filter(item => `${item.displayName || ""} ${item.model}`.toLowerCase().includes(query))
      : visibleModels;
    const nodes = [];
    let searchInput = null;
    if (modelMenu.menuSearchVisible) {
      searchInput = createMenuSearch({
        className: "model-search",
        label: "搜索模型",
        placeholder: "搜索模型…",
        value: modelQuery,
        onQuery: value => {
          if (modelMenu.querySelector(".model-search") !== searchInput) return;
          modelQuery = value;
          renderSessionModelMenu();
        }
      });
      nodes.push(searchInput);
    }
    const group = createMenuGroup("模型", "model-options");
    if (!visibleModels.length) {
      group.append(createMenuEmpty(modelsPromise ? "正在读取模型…" : modelLoadError || "暂无可选模型", "popover-empty"));
    } else if (!filtered.length) {
      group.append(createMenuEmpty("没有匹配的模型", "popover-empty"));
    } else {
      for (const item of filtered) {
        const active = item.model === currentId;
        const label = item.displayName || item.model;
        const option = createMenuItem({
          label,
          description: item.displayName && item.displayName !== item.model ? item.model : "",
          role: "menuitemradio",
          className: "model-option",
          labelClassName: "model-option-label",
          selected: active,
          action: () => {
            const prevEffort = effectiveEffort();
            state.selectedModel = item.model;
            state.selectedEffort = defaultModelEffort(item, prevEffort);
            closeSessionModelMenu();
            updateComposer();
            prompt.focus({ preventScroll: true });
          }
        });
        option.title = label;
        group.append(option);
      }
    }
    nodes.push(group);
    const efforts = supportedModelEffortsFor(currentModel);
    if (efforts.length) {
      const effortGroup = createMenuGroup("思考深度", "effort-options");
      for (const entry of efforts) {
        const val = entry.reasoningEffort;
        const label = effortLabels[val] || val;
        const option = createMenuItem({
          label,
          role: "menuitemradio",
          className: "model-option",
          labelClassName: "model-option-label",
          selected: val === currentEff,
          action: () => {
            state.selectedEffort = val;
            closeSessionModelMenu();
            updateComposer();
            prompt.focus({ preventScroll: true });
          }
        });
        option.title = label;
        effortGroup.append(option);
      }
      nodes.push(effortGroup);
    }
    modelMenu.replaceChildren(...nodes);
    fitSessionModelMenu();
    const nextModelGroup = modelMenu.querySelector(".model-options");
    const nextEffortGroup = modelMenu.querySelector(".effort-options");
    if (nextModelGroup) nextModelGroup.scrollTop = modelScroll;
    if (nextEffortGroup) nextEffortGroup.scrollTop = effortScroll;
    if (searchFocused && searchInput) {
      searchInput.focus({ preventScroll: true });
      if (searchSelection) searchInput.setSelectionRange(...searchSelection);
    }
  }

  function focusSessionModelMenuOption() {
    if (isDisposed() || modelMenu.hidden) return;
    if (document.activeElement && modelMenu.contains(document.activeElement)) return;
    modelMenu.querySelector('[aria-checked="true"]:not(:disabled), button:not(:disabled)')?.focus({ preventScroll: true });
  }

  modelBtn.onclick = () => {
    const opening = modelMenu.hidden;
    closePopup();
    closeComposerMenus({ exceptPane: pane });
    closeSessionSkillMenu();
    if (!opening) { closeSessionModelMenu(); return; }
    const hadModels = models.length > 0;
    modelMenu.hidden = false;
    if (modelMenu.hasAttribute("popover") && !modelMenu.matches?.(":popover-open")) modelMenu.showPopover();
    modelBtn.setAttribute("aria-expanded", "true");
    renderSessionModelMenu();
    focusSessionModelMenuOption();
    if (!models.length && !modelsPromise || Date.now() - modelsLoadedAt > 60_000) {
      void loadModels().then(() => {
        if (!isDisposed() && !modelMenu.hidden) {
          renderSessionModelMenu();
          if (!hadModels) focusSessionModelMenuOption();
        }
      }).catch(() => {});
    }
  };

  modelMenu.onkeydown = event => {
    if (event.isComposing) return;
    if (event.target?.classList?.contains?.("model-search") && ["Home", "End"].includes(event.key)) return;
    if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) return;
    const choices = [...modelMenu.querySelectorAll("button:not(:disabled)")];
    if (!choices.length) return;
    event.preventDefault();
    const current = choices.indexOf(document.activeElement);
    const index = event.key === "Home" ? 0 : event.key === "End" ? choices.length - 1
      : (current + (event.key === "ArrowDown" ? 1 : choices.length - 1)) % choices.length;
    choices[index].focus();
  };

  function collectSlashEntries() {
    const query = readSlashQuery(prompt);
    if (!query) return [];
    const q = query.query;
    const t = activeThread();
    const entries = [];
    const pushCmd = (type, name, description, enabled = true) => {
      if (!q || name.toLowerCase().includes(q) || description.toLowerCase().includes(q)) {
        entries.push({ type, name, description, enabled });
      }
    };
    if (session?.capabilities?.compact !== false && t?.capabilities?.compact !== false) {
      pushCmd("compact", "compact", "压缩当前侧边会话上下文", !isReadOnly() && !pane.isActiveThread() && !compactionLocked(threadId));
    }
    if (supportsSessionGoalComposer(t)) {
      pushCmd("goal", "goal", "以目标模式提交任务", !isReadOnly() && !state.selectedScheduledAt && !goalComposerReason());
    }
    if (session?.capabilities?.promptOptimization === true) {
      pushCmd("promptOptimize", "optimize", "优化当前提示词", !isReadOnly() && !!promptPlainText(prompt).trim());
    }
    const instanceId = t ? conversationInstanceId(t) : "";
    const skillCtx = resolveSessionSkillContext(threadId, pane.backend, instanceId);
    const skills = resolveSessionSkillList(skillCtx?.scope, {
      skillScope, skillChoices, skillCatalogs, globalSkillChoices, skillScopeKey
    });
    const chosenSkillKeys = pane.backend === "codex" ? new Set(state.selectedSkills.map(skillNodeKey)) : null;
    for (const skill of skills) {
      if (!skill?.name) continue;
      if (chosenSkillKeys?.has(skillNodeKey(skill))) continue;
      const label = skillVisibleName(skill);
      const haystack = `${skill.name} ${label} ${skill.description || ""}`.toLowerCase();
      if (!q || haystack.includes(q)) {
        entries.push({ type: "skill", skill, name: label, description: skill.description || "", enabled: true });
      }
    }
    return entries;
  }

  function clampSlashIndex(entries) {
    if (entries[skillIndex]?.enabled) return;
    const first = entries.findIndex(entry => entry.enabled);
    skillIndex = first < 0 ? 0 : first;
  }

  function moveSlashIndex(entries, offset) {
    const enabled = entries.map((entry, idx) => entry.enabled ? idx : -1).filter(idx => idx >= 0);
    if (!enabled.length) return false;
    const current = enabled.indexOf(skillIndex);
    skillIndex = enabled[(current < 0 ? 0 : current + offset + enabled.length) % enabled.length];
    return true;
  }

  function applySessionSlashEntry(entry) {
    const query = readSlashQuery(prompt);
    if (!entry || !entry.enabled || !query) return;
    if (entry.type === "compact") {
      prompt.setRangeText("", query.start, query.end, "end");
      closeSessionSkillMenu();
      rememberDraft();
      prompt.editHistory?.commit();
      void triggerCompaction();
      return;
    }
    if (entry.type === "goal") {
      const reason = goalComposerReason();
      if (reason) { notice(reason, true); closeSessionSkillMenu(); return; }
      prompt.setRangeText("", query.start, query.end, "end");
      syncSelectedSkillsFromPrompt(prompt);
      state.selectedScheduledAt = null;
      state.selectedGoal = randomId();
      writePromptContent(prompt, promptPlainText(prompt));
      closeSessionSkillMenu();
      rememberDraft();
      updateComposer();
      prompt.focus({ preventScroll: true });
      setPromptSelection(prompt, query.start, query.start, true);
      prompt.editHistory?.commit();
      return;
    }
    if (entry.type === "promptOptimize") {
      prompt.setRangeText("", query.start, query.end, "end");
      closeSessionSkillMenu();
      rememberDraft();
      prompt.editHistory?.commit();
      void activateOptimization();
      return;
    }
    if (entry.type === "skill") {
      if (pane.backend === "claude" || pane.backend === "antigravity") {
        const command = entry.skill?.command;
        // 用户要求 Claude 与 Antigravity 在光标处原位插入原生 /command 文本，不构造 Codex 的 $标记与 skills 字段。
        if (entry.skill?.backend !== pane.backend || typeof command !== "string"
            || !/^[\p{L}\p{N}_.:-]{1,256}$/u.test(command)) return;
        prompt.setRangeText(`/${command} `, query.start, query.end, "end");
        closeSessionSkillMenu();
        rememberDraft();
        updateComposer();
        prompt.focus({ preventScroll: true });
        prompt.editHistory?.commit();
        return;
      }
      if (state.selectedSkills.length >= 16) { notice("最多选择 16 项 Skill", true); return; }
      prompt.setRangeText("", query.start, query.end, "end");
      state.selectedSkills.push({ ...entry.skill, _offset: query.start });
      const offsets = new Map(promptSkillPlacements(prompt).map(item => [item.key, item.offset]));
      for (const skill of state.selectedSkills) if (offsets.has(skillNodeKey(skill))) skill._offset = offsets.get(skillNodeKey(skill));
      writePromptContent(prompt, promptPlainText(prompt));
      closeSessionSkillMenu();
      rememberDraft();
      updateComposer();
      prompt.focus({ preventScroll: true });
      setPromptSelection(prompt, query.start, query.start, true);
      prompt.editHistory?.commit();
    }
  }

  function renderSessionSkillMenu() {
    const entries = collectSlashEntries();
    if (!entries.length || isReadOnly()) { closeSessionSkillMenu(); return; }
    clampSlashIndex(entries);
    const active = entries[skillIndex]?.enabled ? skillIndex : -1;
    const list = createMenuGroup("", "skill-options");
    let activeNode = null;
    for (const [idx, entry] of entries.entries()) {
      const node = createMenuItem({
        label: entry.type === "skill" ? entry.name : `/${entry.name}`,
        description: entry.description,
        disabled: !entry.enabled,
        role: "option",
        showCheck: false,
        selected: idx === active,
        className: `skill-option${idx === active ? " active" : ""}`,
        action: () => applySessionSlashEntry(entry)
      });
      node.id = `${skillMenuId}-opt-${idx}`;
      if (idx === active) activeNode = node;
      // 用户要求 Slash 菜单保持编辑器焦点，不能点击菜单按钮时抢走光标。
      node.onmousedown = event => event.preventDefault();
      list.append(node);
    }
    skillMenu.replaceChildren(list);
    skillMenu.hidden = false;
    prompt.setAttribute("aria-expanded", "true");
    if (activeNode) prompt.setAttribute("aria-activedescendant", activeNode.id);
    else prompt.removeAttribute("aria-activedescendant");
    fitSessionSkillMenu();
    activeNode?.scrollIntoView?.({ block: "nearest" });
  }

  function updateSessionSkillMenu() {
    const query = readSlashQuery(prompt);
    if (!query || isReadOnly()) { closeSessionSkillMenu(); return; }
    const t = activeThread();
    const instanceId = t ? conversationInstanceId(t) : "";
    const skillCtx = resolveSessionSkillContext(threadId, pane.backend, instanceId);
    if (skillCtx && !skillCatalogUsable(skillCtx.scope)) {
      void loadPaneSkillChoices(skillCtx.scope, skillCtx.payload).catch(() => {});
    }
    renderSessionSkillMenu();
  }

  function handleSlashKeydown(event) {
    if (skillMenu.hidden || !["ArrowDown", "ArrowUp", "Enter", "Tab"].includes(event.key) || event.ctrlKey || event.metaKey) {
      return false;
    }
    const entries = collectSlashEntries();
    if (!entries.some(entry => entry.enabled)) return false;
    clampSlashIndex(entries);
    if (event.key === "ArrowDown") {
      event.preventDefault();
      moveSlashIndex(entries, 1);
      renderSessionSkillMenu();
      return true;
    }
    if (event.key === "ArrowUp") {
      event.preventDefault();
      moveSlashIndex(entries, -1);
      renderSessionSkillMenu();
      return true;
    }
    if (entries[skillIndex]?.enabled) {
      event.preventDefault();
      applySessionSlashEntry(entries[skillIndex]);
      return true;
    }
    return false;
  }

  const handleDocumentSelectionChange = () => {
    if (!isDisposed() && pane.visible && document.activeElement === prompt) updateSessionSkillMenu();
  };
  document.addEventListener("selectionchange", handleDocumentSelectionChange, { signal: lifecycleAbort.signal });

  addBtn.popupDirection = "up";
  addBtn.popupClassName = "composer-add-popup";
  addBtn.popupWidth = 300;
  addBtn.onclick = () => {
    const t = activeThread();
    const usage = contextUsage(t?.tokenUsage);
    const goalReason = state.selectedGoal ? "" : goalComposerReason();
    addBtn.menuOptions = buildComposerAddMenuOptions({
      readOnly: isReadOnly(),
      scheduledSupported: session?.capabilities?.scheduledMessages === true,
      selectedScheduledAt: state.selectedScheduledAt,
      scheduledLabel: state.selectedScheduledAt ? scheduledTimeLabel(state.selectedScheduledAt) : "",
      onOpenSchedule: () => openSchedulePicker(),
      compactSupported: session?.capabilities?.compact !== false && t?.capabilities?.compact !== false,
      compactUsageText: compactUsageDescription(usage),
      compactDisabled: pane.isActiveThread() || compactionLocked(threadId) || state.compactingSubmit,
      onTriggerCompaction: () => void triggerCompaction(),
      goalSupported: supportsSessionGoalComposer(t),
      selectedGoal: state.selectedGoal,
      goalDisabled: !!state.selectedScheduledAt || !!goalReason,
      renderGoalIcon: () => goalComposerIcon(),
      onToggleGoal: () => {
        const selection = promptSelection(prompt);
        state.selectedGoal = state.selectedGoal ? null : randomId();
        writePromptContent(prompt, promptPlainText(prompt));
        rememberDraft();
        updateComposer();
        prompt.focus({ preventScroll: true });
        setPromptSelection(prompt, selection.start, selection.end, selection);
      },
      localFilesSupported: composerLocalInputsSupported() && session?.capabilities?.localFileInput === true,
      localFilesDisabled: !attachments.canAddLocalInputs(),
      onChooseLocalFiles: () => void attachments.chooseLocalInputs(),
      imagesDisabled: !attachments.canAddImages(),
      onChooseImages: () => attachments.chooseImages()
    });
    closeComposerMenus({ exceptPane: pane });
    closeMenus();
    togglePopup(addBtn);
    if (activePopup?.trigger === addBtn) activePopup.list.querySelector("button:not(:disabled)")?.focus();
  };

  function dispose() {
    closeOwnedOverlays("owner-disposed");
    for (const unregister of unregisterOverlays) unregister();
    unregisterOverlays.length = 0;
  }

  return {
    closeMenus,
    closeOwnedOverlays,
    closeModelMenu: closeSessionModelMenu,
    closeSkillMenu: closeSessionSkillMenu,
    refitMenus,
    renderModelMenu: renderSessionModelMenu,
    renderSkillMenu: renderSessionSkillMenu,
    updateSkillMenu: updateSessionSkillMenu,
    handleSlashKeydown,
    onModelsUpdated: () => {
      if (!modelMenu.hidden) renderSessionModelMenu();
    },
    onSkillsUpdated: () => {
      if (!isDisposed() && pane.visible && (!skillMenu.hidden || (document.activeElement === prompt && readSlashQuery(prompt)))) {
        renderSessionSkillMenu();
      }
    },
    dispose
  };
}
