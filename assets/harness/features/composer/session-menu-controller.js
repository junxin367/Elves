// 可实例化会话输入区菜单与浮层控制器（SessionMenuController）：
// 统一承载主会话与侧边会话面板的模型菜单、斜杠/Skill 菜单、`+` 添加菜单、
// overlay-coordinator 浮层归属注册与 Esc/焦点收起逻辑。

import { composerLocalInputsSupported } from "../../attachments.js";
import { formatReasoningEffortLabel } from "../../display-labels.js";
import { closeComposerMenus, loadModels, loadPaneSkillChoices, loadSkillChoices } from "../../core/actions.js";
import { closeOverlaysForOwner, pathContainsNode, registerOverlay } from "../../core/overlay-coordinator.js";
import { conversationPaneFromNode } from "../../core/pane-registry.js";
import { connected, nativeConnectionVersion, session } from "../../core/state.js";
import { randomId } from "../../core/util.js";
import { activeDateTimePicker, closeDateTimePicker } from "../../ui/datetime.js";
import { element } from "../../ui/dom.js";
import {
  createMenuEmpty, createMenuGroup, createMenuItem, createMenuSearch, shouldShowMenuSearch
} from "../../ui/menu-parts.js";
import { notice } from "../../ui/notice.js";
import { activePopup, closePopup, openPopup, renderPopup, togglePopup } from "../../ui/popup.js";
import { compactionLocked } from "../conversation/compaction.js";
import { receiptActivityForThread } from "../conversation/receipt-context.js";
import { editingMessage } from "../messages/message-edit.js";
import { editingQueuedMessage, getPaneEditingQueuedMessage } from "../queue/state.js";
import { antigravityCommandSupported, claudeCommandSupported, claudeCompactMenuVisible } from "../session/action-capabilities.js";
import {
  claudeNativeQueue, privateInputScope, queueCapability, temporarySideThread
} from "../session/capabilities.js";
import { sessionInstanceEnabled } from "../session/instances.js";
import { threadDeletionLocked } from "../sidebar/deletion-state.js";
import { claudeUsageState, closeClaudeUsageTip } from "./claude-usage.js";
import {
  SLASH_COMMAND_ALIASES, buildComposerAddMenuOptions, deriveSlashMenuViewState,
  evaluateSlashSuppression, fitFloatingModelMenu, readSlashQuery, recordSlashSuppression,
  resolveSessionSkillList, scoreSlashCandidate, supportedModelEffortsFor, supportsSessionGoalComposer
} from "./composer-rules.js";
import { scheduledMessageDrafts } from "./drafts.js";
import { closeContextUsageTip, compactUsageDescription, contextUsage, contextUsageTip } from "./metrics.js";
import { modelContextKey, modelForId } from "./model-catalog.js";
import { rememberNewChatSettings } from "./new-chat-settings.js";
import {
  defaultModelEffort, modelLoadError, models, modelsLoadedAt, modelsPromise
} from "./options-state.js";
import {
  focusPromptEditor, insertPmGoalAtSlash, insertPmSkillAtSlash, promptPlainText, promptSelection,
  promptSlashSnapshot, skillIdentity, skillNodeKey, skillVisibleName,
  syncSelectedSkillsFromPrompt, writePromptContent
} from "./prompt-editor.js";
import { scheduledTimeLabel } from "./scheduled-state.js";
import {
  compactCommandIcon, globalSkillChoices, goalComposerIcon, promptOptimizationCommandIcon,
  skillCatalogPending, skillCatalogUsable, skillCatalogs, skillChoices, skillScope, skillScopeKey
} from "./skill-catalog.js";
import { isSkillTargetWritable, resolveSkillTargetContext } from "./skill-context.js";
import { ensureAntigravityCommandCatalog, syncPaneSkills } from "./skills.js";

export function createSessionMenuController({
  pane,
  capabilities = pane.capabilities || {},
  getThreadId,
  isCreating,
  getDraftKey,
  dom,
  state,
  attachments,
  lifecycleAbort,
  isDisposed,
  isReadOnly,
  activeThread,
  activePaneBackend,
  activePaneInstanceId,
  goalComposerReason,
  hasPendingReceipt = () => false,
  effectiveModelId,
  effectiveEffort,
  canTakeFocus,
  rememberDraft,
  updateComposer,
  triggerCompaction,
  activateOptimization,
  openSchedulePicker,
  getScheduleDialog,
  fitApprovalArea
}) {
  const {
    form, prompt, addBtn, optimizeBtn, modelBtn, modelMenu, skillMenu,
    contextInfoBtn, claudeUsageBtn, projectSelect, skillMenuId
  } = dom;
  let modelQuery = "";
  let skillIndex = 0;
  // 用户要求对齐 Codex App 的 Slash 抑制机制并防 Claude/Antigravity 原位插入 `/command ` 后复弹：
  // 按面板隔离维护复合抑制容器 { scope, escaped, committed: [...] }；同步核对 composer-rules.js 的 evaluateSlashSuppression / recordSlashSuppression。
  let suppressedSlash = null;
  let pendingComposedSlash = null;
  const unregisterOverlays = [];

  const currentThreadId = () => getThreadId();
  const creatingNow = () => capabilities.allowCreating === true && isCreating();
  const currentSlashSuppressionScope = () => JSON.stringify([
    privateInputScope(session) || "",
    pane?.bindingEpoch ?? 0,
    getDraftKey?.() ?? "",
    currentThreadId() ?? "",
    creatingNow() ? "creating" : "thread",
    capabilities.queuedEdit === true
      ? ((typeof getPaneEditingQueuedMessage === "function" ? getPaneEditingQueuedMessage(pane) : editingQueuedMessage)?.editId || "")
      : ""
  ]);

  const isPromptComposing = () => Boolean(prompt?.editHistory?.composing);

  function isQueuedSkillBlocked() {
    const editingQueued = capabilities.queuedEdit === true
      ? (typeof getPaneEditingQueuedMessage === "function" ? getPaneEditingQueuedMessage(typeof pane !== "undefined" ? pane : null) : editingQueuedMessage)
      : null;
    // 用户要求取回后复用 Skill 输入；会话操作命令仍由各自可用条件控制，不能随菜单一起放开。
    return !!editingQueued
      && !(editingQueued.completeInput && queueCapability("queuedDraftEditing", currentThreadId(), activeThread()));
  }

  function isSlashContextBlocked() {
    const editingMsg = capabilities.allowEdit === true && !!editingMessage;
    return isDisposed() || !pane.visible || isReadOnly() || editingMsg || isQueuedSkillBlocked();
  }

  function readLiveSlashContext() {
    const snapshot = promptSlashSnapshot(prompt);
    if (!snapshot) return { rawQuery: null, promptText: "", boundaryOffsets: null, selection: null };
    return {
      rawQuery: snapshot.collapsed === false ? null : readSlashQuery(snapshot, { minStart: snapshot.minStart }),
      promptText: snapshot.value,
      boundaryOffsets: snapshot.tokenOffsets || null,
      selection: snapshot.selection || null
    };
  }

  function resolveUnsuppressedSlashQuery(rawQuery, promptText = promptPlainText(prompt), boundaryOffsets = null) {
    const result = evaluateSlashSuppression(suppressedSlash, rawQuery, {
      promptText,
      boundaryOffsets,
      scope: currentSlashSuppressionScope()
    });
    // 用户要求（UI-006）：输入法中的 /fai 等字母也要实时显示候选；临时组合预览不能改写 Esc/已插入命令的抑制，取消输入后仍按原状态判断。
    if (!isPromptComposing()) suppressedSlash = result.nextSuppressed;
    return result.blocked ? null : rawQuery;
  }

  function readActiveSlashQuery() {
    return readActiveSlashState().query;
  }

  function readActiveSlashState() {
    const { rawQuery, promptText, boundaryOffsets } = readLiveSlashContext();
    return {
      query: resolveUnsuppressedSlashQuery(rawQuery, promptText, boundaryOffsets),
      promptText
    };
  }

  function recordCommittedSlash(start, prefix) {
    suppressedSlash = recordSlashSuppression(suppressedSlash, {
      reason: "committed",
      start,
      prefix,
      scope: currentSlashSuppressionScope()
    });
  }

  function recordEscapedSlash(activeQuery, promptText = promptPlainText(prompt)) {
    if (!activeQuery) return;
    // 保留原始大小写及原串码元长度（rawLen），避免查询词内部含变长小写化字符（如 `/İopen`）时 tailLen 错位。
    const queryRaw = String(activeQuery.raw ?? activeQuery.query ?? "");
    const rawLen = 1 + queryRaw.length;
    const textLen = String(promptText ?? "").length;
    suppressedSlash = recordSlashSuppression(suppressedSlash, {
      reason: "escaped",
      start: activeQuery.start,
      queryRaw,
      rawLen,
      tailLen: Math.max(0, textLen - (activeQuery.start + rawLen)),
      scope: currentSlashSuppressionScope()
    });
  }

  function resetSlashSuppression() {
    suppressedSlash = null;
    pendingComposedSlash = null;
  }

  // `/` 菜单显式视图状态机（idle | loading | ready | error）：由 deriveSlashMenuViewState 驱动，
  // DOM dataset.state 仅作单向只读镜像输出，不再从 DOM 反读业务状态或传递 preserveError 补丁。
  let skillMenuViewState = { phase: "idle", queryKey: "", errorMessage: "" };

  function closeSessionModelMenu() {
    if (modelMenu.hidden) return;
    if (modelMenu.hasAttribute("popover") && modelMenu.matches?.(":popover-open")) modelMenu.hidePopover();
    // 关闭进入 120ms allow-discrete 淡出期间立即置 inert，防止键盘 Tab 或读屏焦点落入隐藏菜单。
    modelMenu.inert = true;
    modelMenu.hidden = true;
    modelMenu.menuSearchVisible = false;
    modelQuery = "";
    modelBtn.setAttribute("aria-expanded", "false");
  }

  function closeSessionSkillMenu() {
    skillIndex = 0;
    skillMenuViewState = { phase: "idle", queryKey: "", errorMessage: "" };
    if (skillMenu.dataset) {
      delete skillMenu.dataset.query;
      delete skillMenu.dataset.state;
    }
    if (skillMenu.hidden) return;
    skillMenu.inert = true;
    skillMenu.hidden = true;
    prompt.setAttribute("aria-expanded", "false");
    prompt.removeAttribute("aria-activedescendant");
  }

  // 普通 closeMenus 仅收起本面板自建菜单（模型/斜杠/用量气泡），严禁越权销毁 activePopup 或 modal dialog（根治 R19 P0）；
  // 面板隐藏、销毁或进入只读终态时，经 closeOwnedOverlays 按 ownerPaneId 精准清理含全局弹层在内的所有归属浮层。
  // 切标签隐藏（owner-hidden）或瞬时断线（owner-readonly）不清空 suppressedSlash，避免切回后斜杠菜单复弹。
  function closeOwnedOverlays(reason = "owner-hidden", {
    keepContextUsage = false,
    keepClaudeUsage = false,
    keepApprovalComposerFocus = false,
    keepQuoteOverlays = false
  } = {}) {
    pendingComposedSlash = null;
    const scheduleDialog = getScheduleDialog?.();
    if (scheduleDialog?.open) {
      closeDateTimePicker({ restoreFocus: false, revert: false });
      scheduleDialog.close();
    } else if (activeDateTimePicker && scheduleDialog?.contains?.(activeDateTimePicker.trigger)) {
      closeDateTimePicker({ restoreFocus: false, revert: false });
    }
    const exceptIds = new Set();
    if (keepContextUsage) exceptIds.add(`pane-context-tip:${pane.id}`);
    if (keepClaudeUsage) exceptIds.add(`pane-claude-usage:${pane.id}`);
    if (keepApprovalComposerFocus) exceptIds.add(`approval-composer-focus-${pane.id}`);
    if (keepQuoteOverlays) {
      exceptIds.add("quote-preview-popover");
      exceptIds.add("quote-selection-toolbar");
    }
    closeOverlaysForOwner(pane.id, reason, { exceptIds: exceptIds.size ? exceptIds : null });
    if (reason === "owner-disposed") suppressedSlash = null;
    closeSessionModelMenu();
    closeSessionSkillMenu();
    if (!keepContextUsage && contextUsageTip?.trigger === contextInfoBtn) {
      closeContextUsageTip();
    }
    if (!keepClaudeUsage && capabilities.claudeUsage === true && claudeUsageState?.tip) {
      closeClaudeUsageTip();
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
        if (reason === "escape" && isPromptComposing()) return false;
        if (reason === "escape") {
          event?.preventDefault?.();
          // Esc 关闭时记录当前起点抑制与尾部锚定长度（不覆写已有 committed 列表），退格删改原文或切换作用域后自动恢复。
          const live = readLiveSlashContext();
          recordEscapedSlash(live.rawQuery, live.promptText);
        }
        closeSessionSkillMenu();
        if (reason === "escape") focusPromptEditor(prompt, { intent: "passive-restore", canTakeFocus });
        return true;
      }
    })
  );
  if (capabilities.claudeUsage === true && claudeUsageBtn) {
    unregisterOverlays.push(registerOverlay({
      id: `pane-claude-usage:${pane.id}`,
      ownerPaneId: pane.id,
      kind: "tooltip",
      escPriority: 10,
      isOpen: () => Boolean(claudeUsageState?.tip?.node),
      containsPath: path => pathContainsNode(path, claudeUsageState?.tip?.node) || pathContainsNode(path, claudeUsageBtn),
      close: (reason, event) => {
        if (!claudeUsageState?.tip) return false;
        if (reason === "escape") event?.preventDefault?.();
        closeClaudeUsageTip();
        if (reason === "escape") claudeUsageBtn.focus?.({ preventScroll: true });
        return true;
      }
    }));
  }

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

  // 用户要求共用菜单项，但模型与思考深度的选择、独立滚动和焦点恢复仍归本模块管理。
  function renderSessionModelMenu() {
    if (modelMenu.hidden) return;
    const prevSearch = modelMenu.querySelector(".model-search");
    const searchFocused = !!prevSearch && document.activeElement === prevSearch;
    const searchSelection = searchFocused ? [prevSearch.selectionStart, prevSearch.selectionEnd] : null;
    const focusIndex = [...modelMenu.querySelectorAll("button")].indexOf(document.activeElement);
    const focusKey = modelMenu.contains(document.activeElement) ? document.activeElement?.dataset?.choiceKey : null;
    const modelScroll = modelMenu.querySelector(".model-options")?.scrollTop || 0;
    const effortScroll = modelMenu.querySelector(".effort-options")?.scrollTop || 0;
    const currentId = effectiveModelId();
    const currentModel = modelForId(currentId);
    const currentEff = effectiveEffort();
    // 用户要求所有会话实例统一支持按实例隐藏模型；完整目录保留用于当前模型和能力判断，仅过滤可重新选择的条目。
    const visibleModels = models.filter(item => item && item.hiddenByInstance !== true && typeof item.model === "string");
    modelMenu.menuSearchVisible = shouldShowMenuSearch(modelBtn.searchMode || "auto", visibleModels.length, modelMenu.menuSearchVisible);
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
    const applyModelChoice = () => {
      state.modelChoiceVersion = (state.modelChoiceVersion || 0) + 1;
      const key = getDraftKey();
      if (key && scheduledMessageDrafts.has(key)) rememberDraft();
      closeSessionModelMenu();
      updateComposer();
      focusPromptEditor(prompt, { intent: "user-edit", canTakeFocus });
    };
    const group = createMenuGroup("模型", "model-options");
    for (const item of filtered) {
      const active = currentModel === item || item.model === currentId;
      const label = item.displayName || item.model;
      const option = createMenuItem({
        label,
        description: item.displayName && item.displayName !== item.model ? item.model : "",
        role: "menuitemradio",
        className: "model-option",
        labelClassName: "model-option-label",
        selected: active,
        action: () => {
          // 用户要求切换模型不丢弃思考深度，Claude 和 Codex 的已有及新建会话共用此规则。
          // 必须先读取当前深度再更新模型；仅在目标模型未报告支持原深度时才回退到其可用默认值。
          if (currentModel !== item) {
            const prevEffort = effectiveEffort();
            state.selectedModel = item.model;
            state.selectedEffort = defaultModelEffort(item, prevEffort);
          }
          if (creatingNow()) rememberNewChatSettings({ model: item.model, reasoningEffort: effectiveEffort() });
          applyModelChoice();
        }
      });
      option.dataset.choiceKey = `model:${item.model}`;
      option.title = label;
      group.append(option);
    }
    if (currentId && (!currentModel || currentModel.hiddenByInstance === true)
        && `${currentModel?.displayName || ""} ${currentId}`.toLowerCase().includes(query)) {
      const hiddenCurrent = createMenuItem({
        label: currentModel?.displayName || currentId,
        description: currentModel?.hiddenByInstance === true ? "当前所选模型，已在实例设置中隐藏" : "当前会话模型，原生模型列表暂未提供",
        role: "menuitemradio",
        className: "model-option",
        labelClassName: "model-option-label",
        selected: true,
        action: () => {}
      });
      hiddenCurrent.dataset.choiceKey = `model:${currentId}`;
      hiddenCurrent.disabled = true;
      group.prepend(hiddenCurrent);
    }
    if (!group.children.length) {
      group.append(createMenuEmpty(
        modelsPromise ? "正在读取模型…"
          : models.length && models.every(m => m.hiddenByInstance === true)
            ? "当前实例的模型均已隐藏，可在会话实例设置中恢复显示"
            : models.length ? "没有匹配的模型，请修改搜索条件" : modelLoadError || "暂无可选模型，请稍后重试",
        "popover-empty"
      ));
    }
    nodes.push(group);
    const efforts = supportedModelEffortsFor(currentModel);
    if (efforts.length) {
      const effortGroup = createMenuGroup("思考深度", "effort-options");
      for (const entry of efforts) {
        const val = entry.reasoningEffort;
        const label = formatReasoningEffortLabel(val);
        const option = createMenuItem({
          label,
          role: "menuitemradio",
          className: "model-option",
          labelClassName: "model-option-label",
          selected: val === currentEff,
          action: () => {
            state.selectedEffort = val;
            if (creatingNow()) rememberNewChatSettings({ model: effectiveModelId(), reasoningEffort: val });
            applyModelChoice();
          }
        });
        option.dataset.choiceKey = `effort:${val}`;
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
    } else if (focusIndex >= 0 || searchFocused) {
      const buttons = [...modelMenu.querySelectorAll("button")];
      (buttons.find(node => node.dataset.choiceKey === focusKey && !node.disabled)
        || (buttons[focusIndex]?.disabled ? null : buttons[focusIndex])
        || buttons.find(node => !node.disabled))?.focus({ preventScroll: true });
    }
  }

  function focusSessionModelMenuOption() {
    if (isDisposed() || !pane.visible || document.hidden || modelMenu.hidden
        || document.querySelector?.("dialog[open]")) return;
    const active = document.activeElement;
    if (active && modelMenu.contains(active)) return;
    if (active && active !== document.body && active !== document.documentElement) {
      const owner = typeof conversationPaneFromNode === "function" ? conversationPaneFromNode(active) : null;
      if (owner && owner !== pane) return;
    }
    modelMenu.querySelector('[aria-checked="true"]:not(:disabled), button:not(:disabled)')?.focus({ preventScroll: true });
  }

  modelBtn.searchMode = "auto";
  modelBtn.onclick = async () => {
    if (isReadOnly()) return;
    const opening = modelMenu.hidden;
    closePopup();
    closeComposerMenus({ exceptPane: pane });
    closeSessionSkillMenu();
    if (!opening) { closeSessionModelMenu(); return; }
    modelQuery = "";
    const cached = !!modelsLoadedAt;
    const owner = privateInputScope(session);
    const contextKey = modelContextKey();
    const connectionGeneration = nativeConnectionVersion;
    const backend = activePaneBackend();
    const isIsolated = backend === "claude" || backend === "antigravity";
    const current = () => !isDisposed() && modelMenu.isConnected && !modelMenu.hidden
      && privateInputScope(session) === owner && modelContextKey() === contextKey
      && nativeConnectionVersion === connectionGeneration;
    modelMenu.inert = false;
    modelMenu.hidden = false;
    if (modelMenu.hasAttribute("popover") && !modelMenu.matches?.(":popover-open")) modelMenu.showPopover();
    modelBtn.setAttribute("aria-expanded", "true");
    if (cached) {
      renderSessionModelMenu();
      focusSessionModelMenuOption();
    } else {
      modelMenu.replaceChildren();
    }
    // 历史读取只提供当前模型；用户点击后才加载该实例的完整选项，仅无缓存时显示加载占位，避免在已渲染选项底部追加重复提示。
    if (!cached) {
      modelMenu.append(element("p", "popover-empty muted", "正在读取可用模型…"));
      fitSessionModelMenu();
    }
    if (!cached || isIsolated || Date.now() - modelsLoadedAt > 60_000) {
      try {
        await loadModels(false, { includeAvailable: isIsolated });
        if (!current()) return;
        renderSessionModelMenu();
        if (!cached) focusSessionModelMenuOption();
      } catch (error) {
        if (!current()) return;
        renderSessionModelMenu();
        modelMenu.prepend(element("p", "popover-empty error-text", error?.message || "读取模型失败"));
        fitSessionModelMenu();
      }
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

  // ---- 斜杠与 Skill 菜单 ----
  function resolveSkillCatalogTarget() {
    return resolveSkillTargetContext({
      creating: creatingNow(),
      threadId: currentThreadId(),
      thread: activeThread(),
      backend: activePaneBackend(),
      instanceId: activePaneInstanceId(),
      projectId: projectSelect?.value || ""
    });
  }

  function commandCapabilityContext() {
    return {
      creating: creatingNow(),
      threadId: currentThreadId(),
      thread: activeThread(),
      instanceId: activePaneInstanceId(),
      projectId: projectSelect?.value || ""
    };
  }

  function compactEntryAvailable() {
    const id = currentThreadId();
    const t = activeThread();
    const backend = activePaneBackend();
    const cmdCtx = commandCapabilityContext();
    if (backend === "antigravity" && t?.capabilities?.compact === false) return false;
    if (backend === "claude" && !claudeCommandSupported("compact", cmdCtx)) return false;
    const activity = id ? receiptActivityForThread(id) : null;
    const runningCompactAllowed = backend === "claude" ? claudeNativeQueue(t, backend)
      : backend === "antigravity" ? t?.capabilities?.compact !== false
      : false;
    return !!session && !creatingNow() && !!id && t?.id === id && !isReadOnly() && connected
      && !state.sending && !state.stopping && !state.compactingSubmit
      && !activity?.busy && !activity?.stopping && !hasPendingReceipt()
      && (!pane.isActiveThread() || runningCompactAllowed)
      && !(capabilities.allowEdit && editingMessage)
      && !(capabilities.queuedEdit && (typeof getPaneEditingQueuedMessage === "function" ? getPaneEditingQueuedMessage(typeof pane !== "undefined" ? pane : null) : editingQueuedMessage))
      && !compactionLocked(id);
  }

  function compactEntryVisible() {
    const t = activeThread();
    const backend = activePaneBackend();
    const cmdCtx = commandCapabilityContext();
    if (session?.capabilities?.compact === false) return false;
    if (backend === "antigravity" && t?.capabilities?.compact === false) return false;
    if (backend === "claude") {
      return typeof claudeCompactMenuVisible === "function"
        ? claudeCompactMenuVisible(cmdCtx) : claudeCommandSupported("compact", cmdCtx);
    }
    return t?.capabilities?.compact !== false;
  }

  // 用户要求临时侧边直接移除“目标”按钮，/ 菜单需同步隐藏；三端新建页均稳定展示禁用态“压缩”（除非实例明确不支持），Antigravity 目标入口按 ACP 动态能力探测开放。
  function goalEntryVisible() {
    const t = activeThread();
    const backend = activePaneBackend();
    const cmdCtx = commandCapabilityContext();
    if (creatingNow()) {
      if (backend === "claude") return claudeCommandSupported("goal", cmdCtx);
      if (backend === "antigravity") return typeof antigravityCommandSupported === "function" && antigravityCommandSupported("goal", cmdCtx);
      return true;
    }
    if (capabilities.fullGoalControls === true) {
      if (temporarySideThread()) return false;
      if (backend === "claude") return claudeCommandSupported("goal", cmdCtx);
      if (backend === "antigravity") return typeof antigravityCommandSupported === "function" && antigravityCommandSupported("goal", cmdCtx);
      return true;
    }
    if (backend === "claude" && !claudeCommandSupported("goal", cmdCtx)) return false;
    if (backend === "antigravity" && !(typeof antigravityCommandSupported === "function" && antigravityCommandSupported("goal", cmdCtx))) return false;
    return supportsSessionGoalComposer(t, { creating: creatingNow(), fixedThread: capabilities.fixedThread === true });
  }

  function collectSlashEntries() {
    const active = readActiveSlashState();
    return collectSlashEntriesForQuery(active.query, active.promptText);
  }

  function collectSlashEntriesForQuery(query, promptText = null) {
    if (!query) return [];
    const qRaw = String(query.raw ?? query.query ?? "").trim();
    const backend = activePaneBackend();
    const entries = [];
    const skillCtx = resolveSkillCatalogTarget();
    const skills = resolveSessionSkillList(skillCtx?.scope, {
      skillScope, skillChoices, skillCatalogs, globalSkillChoices, skillScopeKey
    });
    const chosenSkillKeys = new Set(state.selectedSkills.map(skillNodeKey));
    // 用户要求在已有文字或文件内容后面输入 / 时同样显示 Skill，并对齐 Codex App 支持多词空格、连写与 CamelHumps 匹配及组内按匹配分排序。
    const skillMatches = [];
    for (const skill of skills) {
      if (!skill?.name) continue;
      if (chosenSkillKeys.has(skillNodeKey(skill))) continue;
      if (state.selectedSkills.some(item => skillIdentity(item) === skillIdentity(skill))) continue;
      const label = skillVisibleName(skill);
      const score = qRaw
        ? scoreSlashCandidate(qRaw, {
            names: [label, skill.name, skill.command],
            description: skill.description || ""
          })
        : 1;
      if (score > 0) {
        skillMatches.push({
          score,
          order: skillMatches.length,
          entry: { type: "skill", skill, name: label, description: skill.description || "", enabled: true }
        });
      }
    }
    if (qRaw && skillMatches.length > 1) {
      skillMatches.sort((left, right) => right.score - left.score || left.order - right.order);
    }
    for (const item of skillMatches) entries.push(item.entry);

    const commandMatches = [];
    // 内置命令单次打分并按需构建展示对象，避免先调 xxxCommandMatches 再重复调用 scoreSlashCandidate。
    const pushCommand = (buildEntry, aliases) => {
      const score = qRaw ? scoreSlashCandidate(qRaw, { names: aliases }) : 1;
      if (!qRaw || score > 0) {
        commandMatches.push({ score, order: commandMatches.length, entry: buildEntry() });
      }
    };
    if (compactEntryVisible()) {
      pushCommand(
        () => ({ type: "compact", name: "压缩", description: compactUsageDescription(contextUsage(activeThread()?.tokenUsage)), enabled: compactEntryAvailable() }),
        SLASH_COMMAND_ALIASES.compact
      );
    }
    // 用户要求（2026-12-07）：统一去除输入区 `/fork` 分支到新聊天入口，不再在 `/` 菜单展示分支项（仅保留回复下方 `⋯ → 分支到新聊天`）。
    if (goalEntryVisible()) {
      pushCommand(
        () => {
          const reason = goalComposerReason();
          return {
            type: "goal",
            name: "目标",
            description: reason || "设置要持续追求的目标",
            enabled: !isReadOnly() && !state.selectedScheduledAt && !reason
          };
        },
        SLASH_COMMAND_ALIASES.goal
      );
    }
    // 用户要求在 / 菜单提供提示词优化；独立优化服务不依赖 Claude 原生压缩或目标能力，服务未开启时以禁用态展示。
    pushCommand(
      () => ({
        type: "promptOptimize",
        name: "提示词优化",
        description: "使用已配置的模型改写当前输入",
        enabled: !!optimizeBtn && !optimizeBtn.disabled && !isReadOnly()
      }),
      SLASH_COMMAND_ALIASES.promptOptimize
    );
    if (qRaw && commandMatches.length > 1) {
      commandMatches.sort((left, right) => right.score - left.score || left.order - right.order);
    }
    for (const item of commandMatches) entries.push(item.entry);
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
    if (isSlashContextBlocked() || prompt.disabled) return;
    const live = readLiveSlashContext();
    const query = live.rawQuery;
    if (!entry || !entry.enabled || !query) return;
    if (isPromptComposing()) {
      // UI-006 的组合字母候选已可见时，点选须先由浏览器结束输入法，再按原会话和原查询核对，不能直接改写组合文本。
      pendingComposedSlash = {
        entry, scope: currentSlashSuppressionScope(), text: live.promptText,
        start: query.start, end: query.end
      };
      prompt.blur();
      return;
    }
    const liveSel = live.selection || promptSelection(prompt);
    const pmTo = Number.isInteger(liveSel?.pmFrom) ? liveSel.pmFrom : null;
    const pmFrom = Number.isInteger(pmTo) ? pmTo - (query.end - query.start) : null;
    const pmRange = Number.isInteger(pmFrom) ? { from: pmFrom, to: pmTo } : null;
    if (entry.type === "compact") {
      prompt.setRangeText("", query.start, query.end, "end", { pmRange, separateHistory: true });
      closeSessionSkillMenu();
      rememberDraft();
      updateComposer();
      void triggerCompaction();
      return;
    }
    if (entry.type === "goal") {
      const reason = goalComposerReason();
      if (reason) { notice(reason, true); closeSessionSkillMenu(); return; }
      state.selectedScheduledAt = null;
      state.selectedGoal = randomId();
      const appliedSingleTx = insertPmGoalAtSlash(prompt, {
        pmFrom, pmTo, queryStart: query.start, queryEnd: query.end
      });
      if (!appliedSingleTx) {
        prompt.setRangeText("", query.start, query.end, "end", { pmRange, separateHistory: true });
        syncSelectedSkillsFromPrompt(prompt);
        writePromptContent(prompt, promptPlainText(prompt), state.selectedSkills, true, null);
        focusPromptEditor(prompt, {
          intent: "user-edit",
          selection: { start: query.start, end: query.start, afterSkills: true },
          canTakeFocus
        });
        prompt.editHistory?.commit();
      } else {
        focusPromptEditor(prompt, { intent: "user-edit", canTakeFocus });
      }
      closeSessionSkillMenu();
      rememberDraft();
      updateComposer();
      return;
    }
    if (entry.type === "promptOptimize") {
      // 用户要求只移除 / 查询文本，保留其余提示词、Skill 和附件，再复用现有独立优化流程。
      prompt.setRangeText("", query.start, query.end, "end", { pmRange, separateHistory: true });
      closeSessionSkillMenu();
      rememberDraft();
      updateComposer();
      void activateOptimization();
      return;
    }
    if (entry.type === "skill") {
      const backend = activePaneBackend();
      // 用户要求（2026-12-08）将 Codex App 风格无底框行内 Skill 标签统一到 Codex / Claude / Antigravity 全部实例：
      // - Claude 与 Antigravity 先校验命令与所属后端匹配，再与 Codex 统一插入 ProseMirror 原子 skillMention 标签；
      // - 发送时由 composerPrompt 自动序列化为原生 `/command` 且不附带 Codex `skills` 字段。
      if (backend === "claude" || backend === "antigravity") {
        const command = entry.skill?.command;
        if (entry.skill?.backend !== backend || typeof command !== "string"
            || !/^[\p{L}\p{N}\p{M}_.:-]{1,256}$/u.test(command)) return;
      }
      if (state.selectedSkills.length >= 16) { notice("最多选择 16 项 Skill", true); return; }
      // 参考 Codex App（insertMentionNodeInRange）：单条 ProseMirror 事务完成
      // 删除 /query + 插入原子 skillMention + 右侧非水平空白自动补 1 个真实空格，Ctrl+Z 一步完整撤回。
      const inserted = typeof insertPmSkillAtSlash === "function"
        ? insertPmSkillAtSlash(prompt, {
            pmFrom, pmTo, queryStart: query.start, queryEnd: query.end
          }, entry.skill)
        : null;
      closeSessionSkillMenu();
      if (inserted) {
        focusPromptEditor(prompt, { intent: "user-edit", canTakeFocus });
      }
      if (!inserted) {
        // 无 ProseMirror 视图的极简单测回退。
        if (backend === "claude" || backend === "antigravity") {
          const insertedText = `/${entry.skill.command} `;
          recordCommittedSlash(query.start, insertedText);
          prompt.setRangeText(insertedText, query.start, query.end, "end", { pmRange, separateHistory: true });
        } else {
          const nextSkill = { ...entry.skill, _offset: query.start };
          state.selectedSkills.push(nextSkill);
        }
        rememberDraft();
        updateComposer();
        focusPromptEditor(prompt, { intent: "user-edit", canTakeFocus });
      }
    }
  }

  function finishComposedSlashSelection() {
    const pending = pendingComposedSlash;
    pendingComposedSlash = null;
    if (!pending || isPromptComposing() || isSlashContextBlocked() || prompt.disabled
        || pending.scope !== currentSlashSuppressionScope() || !canTakeFocus()) return false;
    const focused = document.activeElement;
    if (focused && focused !== document.body && focused !== prompt && !skillMenu.contains(focused)) return false;
    const { query, promptText } = readActiveSlashState();
    if (!query || promptText !== pending.text || query.start !== pending.start || query.end !== pending.end) return false;
    // 组合提交可能伴随目录刷新；重新查找当前可用条目，不执行旧菜单捕获的对象。
    const entry = collectSlashEntriesForQuery(query, promptText).find(candidate =>
      candidate.type === pending.entry.type && candidate.enabled
        && (candidate.type !== "skill" || skillIdentity(candidate.skill) === skillIdentity(pending.entry.skill)));
    if (!entry) return false;
    if (!focusPromptEditor(prompt, { intent: "user-edit", requireFocusGuard: false, requireActiveAfterFocus: true })) return false;
    applySessionSlashEntry(entry);
    return true;
  }

  // 用户要求 Slash 复用菜单视觉时仍由编辑器持有焦点，不能通过菜单按钮抢走光标。
  function renderSessionSkillMenu(errorMessage = "", {
    query: providedQuery,
    promptText: providedPromptText,
    ensureActiveVisible = false,
    reason = "interactive",
    preserveError = false
  } = {}) {
    if (isSlashContextBlocked()) { closeSessionSkillMenu(); return; }
    const activeState = providedQuery !== undefined
      ? { query: providedQuery, promptText: providedPromptText }
      : readActiveSlashState();
    const { query, promptText } = activeState;
    const entries = query ? collectSlashEntriesForQuery(query, promptText) : [];
    const skills = entries.filter(e => e.type === "skill");
    const commands = entries.filter(e => e.type !== "skill");
    const skillCtx = query ? resolveSkillCatalogTarget() : null;
    // 将查询起点纳入 queryKey，避免光标在正文两处相同 `/open` 之间切换时沿用旧高亮与滚动位置。
    const queryKey = query ? `${query.start}:${String(query.raw ?? query.query ?? "").trim()}` : "";
    const catalogUsable = Boolean(skillCtx && skillCatalogUsable(skillCtx.scope));
    const catalogPending = Boolean(
      skillCtx && typeof skillCatalogPending === "function" && skillCatalogPending(skillCtx.scope)
    );
    const prevState = skillMenu.hidden === false
      ? skillMenuViewState
      : { phase: "idle", queryKey: "", errorMessage: "" };
    // 用户要求 Skill 缓存优先且静默更新：有可用缓存（含后台静默刷新）时绝不进入 loading 阶段；
    // 仅在首次完全无可用缓存且冷加载真正在途时展示轻量读取提示，避免输入 /关键词 时菜单被提前关闭。
    const nextViewState = deriveSlashMenuViewState(prevState, {
      queryKey,
      hasEntries: entries.length > 0,
      hasSkills: skills.length > 0,
      catalogUsable,
      catalogPending,
      explicitError: errorMessage,
      reason: preserveError ? "passive" : reason
    });
    if (nextViewState.phase === "idle") { closeSessionSkillMenu(); return; }
    closePopup();
    if (contextUsageTip?.trigger === contextInfoBtn) closeContextUsageTip();
    if (capabilities.claudeUsage === true && claudeUsageState?.tip) closeClaudeUsageTip();
    closeSessionModelMenu();
    const wasHidden = skillMenu.hidden !== false;
    const queryChanged = wasHidden || prevState.queryKey !== queryKey;
    skillMenuViewState = nextViewState;
    const prevList = skillMenu.querySelector?.(".skill-options") || null;
    const prevFooter = skillMenu.querySelector?.(".skill-menu-footer") || null;
    const scrollTop = queryChanged ? 0 : (prevList?.scrollTop || 0);
    // 大字号、软键盘压缩空间时命令分组可独立滚动；后台重绘也须保留该区域的阅读位置。
    const commandScrollTop = queryChanged ? 0 : (prevFooter?.scrollTop || 0);
    if (skillMenu.dataset) skillMenu.dataset.query = queryKey;
    if (queryChanged) skillIndex = 0;
    clampSlashIndex(entries);
    const active = entries[skillIndex]?.enabled ? skillIndex : -1;
    const list = createMenuGroup("", "skill-options");
    let activeNode = null;
    const appendOption = (entry, idx, container) => {
      const isCmd = entry.type !== "skill";
      const node = createMenuItem({
        label: entry.name,
        accessibleLabel: entry.type === "skill" && entry.skill?.argumentHint
          ? `${entry.name} ${entry.skill.argumentHint}` : (entry.description || entry.name),
        description: entry.description,
        disabled: !entry.enabled,
        role: "option",
        showCheck: false,
        selected: idx === active,
        labelTag: "strong",
        ...(isCmd ? {
          labelClassName: "slash-command-copy",
          descriptionClassName: "slash-command-usage",
          renderIcon: () => entry.type === "promptOptimize" ? promptOptimizationCommandIcon()
            : entry.type === "goal" ? goalComposerIcon()
            : compactCommandIcon()
        } : {}),
        className: `skill-option${isCmd ? " slash-command-option" : ""}${entry.type === "goal" ? " slash-goal-option" : ""}${idx === active ? " active" : ""}`,
        action: () => applySessionSlashEntry(entry)
      });
      node.id = `${skillMenuId}-opt-${idx}`;
      if (idx === active) activeNode = node;
      // 用户要求 Slash 菜单保持编辑器焦点，不能点击菜单按钮时抢走光标。
      node.onmousedown = event => event.preventDefault();
      container.append(node);
    };
    if (nextViewState.phase === "error") {
      list.append(createMenuEmpty(nextViewState.errorMessage, "popover-empty"));
      if (skillMenu.dataset) skillMenu.dataset.state = "error";
    } else if (nextViewState.phase === "loading") {
      list.append(createMenuEmpty("正在读取 Skill…", "popover-empty"));
      if (skillMenu.dataset) skillMenu.dataset.state = "loading";
    } else {
      if (!skills.length && !commands.length) {
        list.append(createMenuEmpty("没有匹配的可用 Skill", "popover-empty"));
      }
      if (skillMenu.dataset) delete skillMenu.dataset.state;
    }
    for (const entry of skills) appendOption(entry, entries.indexOf(entry), list);
    const parts = [list];
    let footer = null;
    if (commands.length) {
      footer = createMenuGroup("", "skill-menu-footer");
      for (const cmd of commands) appendOption(cmd, entries.indexOf(cmd), footer);
      parts.push(footer);
    }
    skillMenu.replaceChildren(...parts);
    list.scrollTop = scrollTop;
    if (footer) footer.scrollTop = commandScrollTop;
    skillMenu.inert = false;
    skillMenu.hidden = false;
    prompt.setAttribute("aria-expanded", "true");
    if (activeNode) prompt.setAttribute("aria-activedescendant", activeNode.id);
    else prompt.removeAttribute("aria-activedescendant");
    fitSessionSkillMenu();
    if (queryChanged || ensureActiveVisible) activeNode?.scrollIntoView?.({ block: "nearest" });
  }

  function updateSessionSkillMenu() {
    // 失焦或禁止态先拦截；组合输入允许预览，但 resolveUnsuppressedSlashQuery 不会提交临时抑制状态。
    if (isSlashContextBlocked() || document.activeElement !== prompt) {
      closeSessionSkillMenu();
      return;
    }
    const active = readActiveSlashState();
    if (!active.query) {
      closeSessionSkillMenu();
      return;
    }
    const skillCtx = resolveSkillCatalogTarget();
    if (skillCtx && !skillCatalogUsable(skillCtx.scope)) {
      const loader = capabilities.allowCreating ? loadSkillChoices : loadPaneSkillChoices;
      const scopeAtLoad = skillCtx.scope;
      const ownerAtLoad = privateInputScope(session);
      const epochAtLoad = pane?.bindingEpoch ?? 0;
      void loader(skillCtx.scope, skillCtx.payload).catch(error => {
        if (error?.name === "AbortError") return;
        if (isSlashContextBlocked() || document.activeElement !== prompt
            || privateInputScope(session) !== ownerAtLoad
            || (pane?.bindingEpoch ?? 0) !== epochAtLoad
            || resolveSkillCatalogTarget()?.scope !== scopeAtLoad
            || skillCatalogUsable(scopeAtLoad)) return;
        const latest = readActiveSlashState();
        if (latest.query) {
          renderSessionSkillMenu(error?.message || "读取 Skill 列表失败", latest);
        }
      });
    }
    renderSessionSkillMenu("", active);
  }

  function handleSlashKeydown(event) {
    if (isPromptComposing() || event.isComposing || event.keyCode === 229
        || skillMenu.hidden || !["ArrowDown", "ArrowUp", "Enter", "Tab"].includes(event.key)
        || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) {
      return false;
    }
    const active = readActiveSlashState();
    const entries = collectSlashEntriesForQuery(active.query, active.promptText);
    if (!entries.some(entry => entry.enabled)) {
      // 用户拍板（OPT-010，2026-12-08）：斜杠菜单展开期间即使处于冷加载或全禁用态，
      // 纯 Enter 也必须被菜单消费而不得穿透触发发送，防止 Enter 发送模式下把半截 /... 误发给模型。
      if (event.key === "Enter") {
        event.preventDefault();
        return true;
      }
      return false;
    }
    clampSlashIndex(entries);
    if (event.key === "ArrowDown") {
      event.preventDefault();
      moveSlashIndex(entries, 1);
      renderSessionSkillMenu("", { ...active, ensureActiveVisible: true, reason: "passive" });
      return true;
    }
    if (event.key === "ArrowUp") {
      event.preventDefault();
      moveSlashIndex(entries, -1);
      renderSessionSkillMenu("", { ...active, ensureActiveVisible: true, reason: "passive" });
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
    if (!isDisposed() && pane.visible && document.activeElement === prompt) {
      updateSessionSkillMenu();
    }
  };
  document.addEventListener("selectionchange", handleDocumentSelectionChange, { signal: lifecycleAbort.signal });
  const handlePromptFocus = () => {
    // 用户要求（UI-006）：恢复焦点后 /query 无需补空格就能显示；focus 不保证伴随 selectionchange。
    // 等同步的焦点/选区恢复结束后读取当前查询，复用只读与 Esc/已插入命令抑制；组合期间只预览。
    queueMicrotask(() => {
      if (lifecycleAbort.signal.aborted || isDisposed()) return;
      updateSessionSkillMenu();
    });
  };
  prompt.addEventListener("focus", handlePromptFocus, { signal: lifecycleAbort.signal });

  // ---- `+` 添加菜单 ----
  // 用户要求左侧“+”菜单从上到下固定为定时发送、压缩、目标、文件和文件夹、图片，并按当前会话/面板能力同步禁用与同行说明。
  function syncAddMenuOptions() {
    const id = currentThreadId();
    const t = activeThread();
    const creating = creatingNow();
    const deleting = !creating && !session?.readOnly && !!id && threadDeletionLocked(id);
    const editing = Boolean(
      (capabilities.allowEdit && editingMessage)
      || (capabilities.queuedEdit && (typeof getPaneEditingQueuedMessage === "function" ? getPaneEditingQueuedMessage(typeof pane !== "undefined" ? pane : null) : editingQueuedMessage))
    );
    const readOnly = isReadOnly();
    const instanceId = activePaneInstanceId();
    const enabled = !instanceId || sessionInstanceEnabled(instanceId);
    const usage = contextUsage(t?.tokenUsage);
    const goalReason = state.selectedGoal ? "" : goalComposerReason();
    const scheduledSupported = session?.capabilities?.scheduledMessages === true;
    const scheduledDisabled = creating || !!state.selectedGoal || editing || readOnly || !id || !connected || !enabled;
    addBtn.menuOptions = buildComposerAddMenuOptions({
      readOnly: readOnly || !enabled,
      inlineDescriptions: capabilities.allowCreating === true,
      scheduledSupported,
      scheduledDisabled,
      selectedScheduledAt: state.selectedScheduledAt,
      scheduledLabel: state.selectedScheduledAt ? scheduledTimeLabel(state.selectedScheduledAt) : "",
      onOpenSchedule: () => openSchedulePicker(),
      compactSupported: compactEntryVisible(),
      compactUsageText: compactUsageDescription(usage),
      compactDisabled: !compactEntryAvailable(),
      onTriggerCompaction: () => void triggerCompaction(),
      goalSupported: goalEntryVisible(),
      selectedGoal: state.selectedGoal,
      goalDisabled: !!state.selectedScheduledAt || !!goalReason || editing,
      goalDescription: state.selectedGoal ? "点击取消目标模式" : goalReason,
      renderGoalIcon: () => goalComposerIcon(),
      onToggleGoal: () => {
        if (state.selectedGoal) {
          state.selectedGoal = null;
        } else {
          const reason = goalComposerReason();
          if (reason) { notice(reason, true); return; }
          state.selectedScheduledAt = null;
          state.selectedGoal = randomId();
        }
        const selection = promptSelection(prompt);
        writePromptContent(prompt, promptPlainText(prompt));
        rememberDraft();
        updateComposer();
        focusPromptEditor(prompt, { intent: "user-edit", selection, canTakeFocus });
      },
      localFilesSupported: composerLocalInputsSupported() && (capabilities.allowCreating ? true : session?.capabilities?.localFileInput === true),
      localFilesDisabled: deleting || !attachments.canAddLocalInputs() || session?.capabilities?.localFileInput !== true,
      onChooseLocalFiles: () => void attachments.chooseLocalInputs(),
      imagesDisabled: deleting || !attachments.canAddImages(),
      onChooseImages: () => attachments.chooseImages()
    });
    addBtn.disabled = readOnly || !enabled || addBtn.menuOptions.every(option => option.disabled);
    if (activePopup?.trigger === addBtn) renderPopup({ skipUnchanged: true });
  }

  function refreshAntigravityCatalogForMenu() {
    if (activePaneBackend() !== "antigravity" || !session || !connected || isReadOnly()) return;
    if (!capabilities.fixedThread) {
      ensureAntigravityCommandCatalog({ interactive: true });
      return;
    }
    const skillCtx = resolveSkillCatalogTarget();
    if (skillCtx && typeof syncPaneSkills === "function") {
      syncPaneSkills(skillCtx.scope, skillCtx.payload, { interactive: true });
    }
  }

  addBtn.popupDirection = "up";
  addBtn.popupClassName = "composer-add-popup";
  addBtn.popupWidth = 300;
  addBtn.onclick = () => {
    refreshAntigravityCatalogForMenu();
    syncAddMenuOptions();
    closeComposerMenus({ exceptPane: pane });
    closeMenus();
    togglePopup(addBtn);
    if (activePopup?.trigger === addBtn) activePopup.list.querySelector("button:not(:disabled)")?.focus();
  };
  addBtn.onkeydown = event => {
    if (["ArrowDown", "ArrowUp"].includes(event.key)) {
      event.preventDefault();
      refreshAntigravityCatalogForMenu();
      syncAddMenuOptions();
      closeComposerMenus({ exceptPane: pane });
      closeMenus();
      openPopup(addBtn, { edge: event.key === "ArrowUp" ? "last" : "first" });
      if (document.activeElement === addBtn) activePopup?.list.querySelector("button:not(:disabled)")?.focus();
    }
  };

  function syncPaneSkillCatalog({ syncFromComposer = false } = {}) {
    if (!capabilities.fixedThread || !capabilities.writable || isDisposed() || !pane.visible) return;
    const id = currentThreadId();
    if (!id) return;
    if (!isSkillTargetWritable({ creating: false, threadId: id, thread: activeThread(), pane, readOnly: isReadOnly() })) return;
    const skillCtx = resolveSkillCatalogTarget();
    if (skillCtx && typeof syncPaneSkills === "function") {
      syncPaneSkills(skillCtx.scope, skillCtx.payload, { syncFromComposer });
    }
  }

  function dispose() {
    suppressedSlash = null;
    pendingComposedSlash = null;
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
    syncAddMenuOptions,
    syncPaneSkillCatalog,
    renderModelMenu: renderSessionModelMenu,
    renderSkillMenu: renderSessionSkillMenu,
    updateSkillMenu: updateSessionSkillMenu,
    resetSlashSuppression,
    cancelComposedSlashSelection: () => { pendingComposedSlash = null; },
    finishComposedSlashSelection,
    handleSlashKeydown,
    onModelsUpdated: () => {
      if (!modelMenu.hidden) renderSessionModelMenu();
    },
    onSkillsUpdated: (scope = "") => {
      if (isDisposed() || !pane.visible) return;
      const targetScope = resolveSkillCatalogTarget()?.scope || "";
      if (scope && (!targetScope || skillScopeKey(targetScope) !== skillScopeKey(scope))) return;
      // 侧边 Antigravity 面板点击 `+` 触发动态探测后焦点不在编辑器，须在焦点门禁前先同步 `+` 菜单能力项。
      syncAddMenuOptions();
      // 后台目录刷新须先校验编辑阻断与焦点归属，失焦时不得触发抑制状态机清除 suppressedSlash。
      if (isSlashContextBlocked() || document.activeElement !== prompt) {
        if (!skillMenu.hidden) closeSessionSkillMenu();
        return;
      }
      const active = readActiveSlashState();
      if (!scope && active.query && targetScope && !skillCatalogUsable(targetScope)
          && !(typeof skillCatalogPending === "function" && skillCatalogPending(targetScope))) {
        // 全局失效（如 skills/changed 或 reload:false 变更）中止旧读取后，若当前面板仍在活跃 `/query` 中，自动续拉并刷新菜单，防卡死在读取态。
        updateSessionSkillMenu();
        return;
      }
      if (!skillMenu.hidden || active.query) {
        renderSessionSkillMenu("", { ...active, reason: "passive" });
      }
    },
    dispose
  };
}
