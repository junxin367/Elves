// 可实例化会话输入区菜单与浮层控制器（SessionMenuController）：
// 统一承载主会话与侧边会话面板的模型菜单、斜杠/Skill 菜单、`+` 添加菜单、
// overlay-coordinator 浮层归属注册与 Esc/焦点收起逻辑。

import { composerLocalInputsSupported } from "../../attachments.js";
import { formatReasoningEffortLabel } from "../../display-labels.js";
import { closeComposerMenus, loadModels, loadPaneSkillChoices, loadSkillChoices } from "../../core/actions.js";
import * as actionGuards from "../../core/action-guards.js";
import { closeOverlaysForOwner, pathContainsNode, registerOverlay } from "../../core/overlay-coordinator.js";
import { conversationPaneFromNode } from "../../core/pane-registry.js";
import { getConnected, getNativeConnectionVersion, session } from "../../core/state.js";
import { randomId } from "../../core/util.js";
import { activeDateTimePicker, closeDateTimePicker } from "../../ui/datetime.js";
import { element } from "../../ui/dom.js";
import { applyWorkspaceFileIcon } from "../../ui/file-icons.js";
import { icon } from "../../ui/icons.js";
import {
  createMenuEmpty, createMenuGroup, createMenuItem, createMenuSearch, shouldShowMenuSearch
} from "../../ui/menu-parts.js";
import { notice } from "../../ui/notice.js";
import { activePopup, closePopup, openPopup, renderPopup, togglePopup } from "../../ui/popup.js";
import { api } from "../api.js";
import { compactionLocked } from "../conversation/compaction.js";
import { receiptActivityForThread } from "../conversation/receipt-context.js";
import { editingMessage } from "../messages/message-edit.js";
import { editingQueuedMessage, getPaneEditingQueuedMessage } from "../queue/state.js";
import { antigravityCommandSupported, claudeCommandSupported, claudeCompactMenuVisible } from "../session/action-capabilities.js";
import {
  backendConnected, claudeNativeQueue, privateInputScope, queueCapability, temporarySideThread
} from "../session/capabilities.js";
import { sessionInstanceEnabled } from "../session/instances.js";
import { sessionTools } from "../shell-state.js";
import { threadDeleted, threadDeletionLocked } from "../sidebar/deletion-state.js";
import { claudeUsageState, closeClaudeUsageTip } from "./claude-usage.js";
import {
  SLASH_COMMAND_ALIASES, buildComposerAddMenuOptions, deriveSlashMenuViewState,
  evaluateAtSuppression, evaluateSlashSuppression, fitFloatingModelMenu, isThreadOwnedElsewhere,
  readAtQuery, readSlashQuery, recordAtSuppression, recordSlashSuppression,
  resolveSessionSkillList, scoreSlashCandidate, supportedModelEffortsFor, supportsSessionGoalComposer
} from "./composer-rules.js";
import { scheduledMessageDrafts } from "./drafts.js";
import {
  MAX_FILE_MENTIONS, normalizeFileMentionPath, parseFileMentionPath
} from "./file-mentions.js";
import { closeContextUsageTip, compactUsageDescription, contextUsage, contextUsageTip } from "./metrics.js";
import { modelContextKey, modelForId, readModelCatalogForInstance } from "./model-catalog.js";
import { rememberNewChatSettings } from "./new-chat-settings.js";
import {
  defaultModelEffort, modelLoadError, models as mainModels, modelsLoadedAt, modelsPromise
} from "./options-state.js";
import {
  focusPromptEditor, insertPmFileMentionAtRange, insertPmGoalAtSlash, insertPmSkillAtSlash,
  promptPlainText, promptSelection,
  promptSlashSnapshot, skillIdentity, skillNodeKey, skillVisibleName,
  syncPmSkillMentions, syncSelectedSkillsFromPrompt, writePromptContent
} from "./prompt-editor.js";
import { scheduledTimeLabel } from "./scheduled-state.js";
import {
  catalogUsable, compactCommandIcon, globalSkillChoices, globalSkillsInvalidated, globalSkillsLoadedAt,
  goalComposerIcon, promptOptimizationCommandIcon,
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
  isPromptReadOnly = isReadOnly,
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
  fitApprovalArea,
  getOpenFilePaths = null,
  getCachedChanges = null,
  evaluateActionGuards = null,
  sendController = null
}) {
  const {
    form, prompt, addBtn, optimizeBtn, modelBtn, modelMenu, skillMenu,
    fileMentionMenu = null, fileMentionMenuId = "",
    contextInfoBtn, claudeUsageBtn, projectSelect, skillMenuId
  } = dom;
  let modelQuery = "";
  let skillIndex = 0;
  // 用户要求对齐 Codex App 的 Slash 抑制机制并防 Claude/Antigravity 原位插入 `/command ` 后复弹：
  // 按面板隔离维护复合抑制容器 { scope, escaped, committed: [...] }；同步核对 composer-rules.js 的 evaluateSlashSuppression / recordSlashSuppression。
  let suppressedSlash = null;
  let pendingComposedSlash = null;
  // 行内 `@` 工作区文件/目录补全状态：按面板独立维护 Esc 抑制、IME 组合点选保护、防抖与短 TTL 缓存。
  let fileMentionIndex = 0;
  let suppressedAt = null;
  let pendingComposedAt = null;
  let fileMentionItems = [];
  let fileMentionPhase = "idle";
  let fileMentionError = "";
  let fileMentionQueryKey = "";
  let lastFailedFileMentionKey = "";
  let fileMentionRequestSeq = 0;
  let fileMentionDebounceTimer = null;
  let fileMentionAbort = null;
  const FILE_MENTION_CACHE_TTL_MS = 12_000;
  const FILE_MENTION_CACHE_MAX = 32;
  const fileMentionCache = new Map();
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

  function isAtContextBlocked() {
    const editingMsg = capabilities.allowEdit === true && !!editingMessage;
    // 断网离线期间仅拦截业务只读与消息编辑态，允许进入 updateSessionFileMentionMenu 的 !connected 分支展示本地文件/离线提示。
    return !fileMentionMenu || isDisposed() || !pane.visible || isPromptReadOnly() || editingMsg;
  }

  function readLiveAtContext() {
    const snapshot = promptSlashSnapshot(prompt);
    if (!snapshot) return { rawQuery: null, promptText: "", boundaryOffsets: null, selection: null };
    return {
      rawQuery: snapshot.collapsed === false ? null : readAtQuery(snapshot, { minStart: snapshot.minStart }),
      promptText: snapshot.value,
      boundaryOffsets: snapshot.tokenOffsets || null,
      selection: snapshot.selection || null
    };
  }

  function resolveUnsuppressedAtQuery(rawQuery, promptText = promptPlainText(prompt), boundaryOffsets = null) {
    const result = evaluateAtSuppression(suppressedAt, rawQuery, {
      promptText,
      boundaryOffsets,
      scope: currentSlashSuppressionScope()
    });
    if (!isPromptComposing()) suppressedAt = result.nextSuppressed;
    return result.blocked ? null : rawQuery;
  }

  function readActiveAtState() {
    const { rawQuery, promptText, boundaryOffsets, selection } = readLiveAtContext();
    return {
      query: resolveUnsuppressedAtQuery(rawQuery, promptText, boundaryOffsets),
      promptText,
      selection
    };
  }

  function recordEscapedAt(activeQuery, promptText = promptPlainText(prompt)) {
    if (!activeQuery) return;
    const queryRaw = String(activeQuery.raw ?? activeQuery.query ?? "");
    const rawLen = 1 + queryRaw.length;
    const textLen = String(promptText ?? "").length;
    suppressedAt = recordAtSuppression(suppressedAt, {
      reason: "escaped",
      start: activeQuery.start,
      queryRaw,
      rawLen,
      tailLen: Math.max(0, textLen - (activeQuery.start + rawLen)),
      scope: currentSlashSuppressionScope()
    });
  }

  function cancelPendingFileMentionRequest() {
    if (fileMentionDebounceTimer != null) {
      clearTimeout(fileMentionDebounceTimer);
      fileMentionDebounceTimer = null;
    }
    if (fileMentionAbort) {
      fileMentionAbort.abort();
      fileMentionAbort = null;
    }
    ++fileMentionRequestSeq;
  }

  function resetAtSuppression() {
    suppressedAt = null;
    pendingComposedAt = null;
    lastFailedFileMentionKey = "";
    cancelPendingFileMentionRequest();
    fileMentionCache.clear();
  }

  // `/` 菜单显式视图状态机（idle | loading | ready | error）：由 deriveSlashMenuViewState 驱动，
  // DOM dataset.state 仅作单向只读镜像输出，不再从 DOM 反读业务状态或传递 preserveError 补丁。
  let skillMenuViewState = { phase: "idle", queryKey: "", errorMessage: "" };

  function closeSessionModelMenu() {
    if (modelMenu.hidden) return;
    if (modelMenu.hasAttribute("popover") && modelMenu.matches?.(":popover-open")) modelMenu.hidePopover();
    // 关闭进入 120ms allow-discrete 微缩放淡出期间立即置 inert，防止键盘 Tab 或读屏焦点落入隐藏菜单。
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
    if (!fileMentionMenu || fileMentionMenu.hidden) {
      prompt.setAttribute("aria-expanded", "false");
      prompt.removeAttribute("aria-activedescendant");
    }
  }

  function closeSessionFileMentionMenu({ abortPending = true } = {}) {
    fileMentionIndex = 0;
    fileMentionItems = [];
    fileMentionPhase = "idle";
    fileMentionError = "";
    fileMentionQueryKey = "";
    lastFailedFileMentionKey = "";
    if (abortPending) cancelPendingFileMentionRequest();
    if (!fileMentionMenu) return;
    if (fileMentionMenu.dataset) {
      delete fileMentionMenu.dataset.query;
      delete fileMentionMenu.dataset.state;
    }
    if (fileMentionMenu.hidden) return;
    fileMentionMenu.inert = true;
    fileMentionMenu.hidden = true;
    if (skillMenu.hidden) {
      prompt.setAttribute("aria-controls", skillMenuId);
      prompt.setAttribute("aria-expanded", "false");
      prompt.removeAttribute("aria-activedescendant");
    }
  }

  // 普通 closeMenus 仅收起本面板自建菜单（模型/斜杠/@ 文件提及/用量气泡），严禁越权销毁 activePopup 或 modal dialog（根治 R19 P0）；
  // 面板隐藏、销毁或进入只读终态时，经 closeOwnedOverlays 按 ownerPaneId 精准清理含全局弹层在内的所有归属浮层。
  // 切标签隐藏（owner-hidden）或瞬时断线（owner-readonly）不清空 suppressedSlash / suppressedAt，避免切回后菜单复弹。
  function closeOwnedOverlays(reason = "owner-hidden", {
    keepContextUsage = false,
    keepClaudeUsage = false,
    keepApprovalComposerFocus = false,
    keepQuoteOverlays = false,
    keepFileMention = false
  } = {}) {
    pendingComposedSlash = null;
    pendingComposedAt = null;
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
    if (keepFileMention) exceptIds.add(`pane-file-mention:${pane.id}`);
    closeOverlaysForOwner(pane.id, reason, { exceptIds: exceptIds.size ? exceptIds : null });
    if (reason === "owner-disposed") {
      suppressedSlash = null;
      suppressedAt = null;
      fileMentionCache.clear();
    }
    closeSessionModelMenu();
    closeSessionSkillMenu();
    const paneOnline = pane.primaryMain ? getConnected() : (typeof backendConnected === "function" ? backendConnected(activePaneBackend()) : getConnected());
    if (!keepFileMention) {
      closeSessionFileMentionMenu();
    } else if (fileMentionMenu && !fileMentionMenu.hidden && !paneOnline && fileMentionPhase === "loading") {
      updateSessionFileMentionMenu();
    }
    if (!keepContextUsage && contextUsageTip?.trigger === contextInfoBtn) {
      closeContextUsageTip();
    }
    if (!keepClaudeUsage && capabilities.claudeUsage === true && claudeUsageState?.tip) {
      closeClaudeUsageTip();
    }
  }

  function closeMenus({ keepContextUsage = false, keepModel = false, keepSkill = false, keepFileMention = false } = {}) {
    if (!keepModel) closeSessionModelMenu();
    if (!keepSkill) closeSessionSkillMenu();
    if (!keepFileMention) closeSessionFileMentionMenu();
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
  if (fileMentionMenu) {
    unregisterOverlays.push(registerOverlay({
      id: `pane-file-mention:${pane.id}`,
      ownerPaneId: pane.id,
      kind: "file-mention-menu",
      escPriority: 45,
      isOpen: () => !fileMentionMenu.hidden,
      containsPath: path => pathContainsNode(path, fileMentionMenu) || pathContainsNode(path, prompt),
      close: (reason, event) => {
        if (fileMentionMenu.hidden) return false;
        if (reason === "escape" && isPromptComposing()) return false;
        if (reason === "escape") {
          event?.preventDefault?.();
          const live = readLiveAtContext();
          recordEscapedAt(live.rawQuery, live.promptText);
        }
        closeSessionFileMentionMenu();
        if (reason === "escape") focusPromptEditor(prompt, { intent: "passive-restore", canTakeFocus });
        return true;
      }
    }));
  }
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

  function fitSessionFileMentionMenu() {
    if (!fileMentionMenu || fileMentionMenu.hidden) return;
    const formTop = form.getBoundingClientRect().top || 300;
    const paneTop = pane.root?.getBoundingClientRect?.().top || 0;
    const viewport = window.visualViewport, height = viewport?.height || window.innerHeight;
    const viewportAvail = formTop - (viewport?.offsetTop || 0) - 16;
    const paneAvail = formTop - paneTop - 16;
    fileMentionMenu.style.maxHeight = `${Math.max(0, Math.min(480, height * .8, viewportAvail, paneAvail))}px`;
  }

  function refitMenus() {
    if (!modelMenu.hidden) fitSessionModelMenu();
    if (!skillMenu.hidden) fitSessionSkillMenu();
    if (fileMentionMenu && !fileMentionMenu.hidden) fitSessionFileMentionMenu();
    fitApprovalArea?.();
  }

  // 用户要求共用菜单项，但模型与思考深度的选择、独立滚动和焦点恢复仍归本模块管理。
  function renderSessionModelMenu() {
    if (modelMenu.hidden) return;
    const prevSearch = modelMenu.querySelector(".model-search");
    const prevSearchWrap = modelMenu.querySelector(".menu-search-wrap");
    const searchFocused = !!prevSearch && (document.activeElement === prevSearch || !!prevSearchWrap?.contains?.(document.activeElement));
    const searchSelection = searchFocused && document.activeElement === prevSearch ? [prevSearch.selectionStart, prevSearch.selectionEnd] : null;
    const focusIndex = [...modelMenu.querySelectorAll("button.menu-item")].indexOf(document.activeElement);
    const focusKey = modelMenu.contains(document.activeElement) ? document.activeElement?.dataset?.choiceKey : null;
    const modelScroll = modelMenu.querySelector(".model-options")?.scrollTop || 0;
    const effortScroll = modelMenu.querySelector(".effort-options")?.scrollTop || 0;
    const paneBackend = activePaneBackend();
    const paneInstanceId = activePaneInstanceId();
    const paneCatalog = typeof readModelCatalogForInstance === "function"
      ? readModelCatalogForInstance(paneInstanceId)
      : { models: mainModels, promise: modelsPromise, error: modelLoadError, loadedAt: modelsLoadedAt };
    const models = Array.isArray(paneCatalog.models) ? paneCatalog.models : mainModels;
    const currentId = effectiveModelId();
    const currentModel = modelForId(currentId, { backend: paneBackend, modelsList: models });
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
      const searchControl = createMenuSearch({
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
      searchInput = searchControl?.input || searchControl;
      nodes.push(searchControl?.wrap || searchControl);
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
        paneCatalog.promise ? "正在读取模型…"
          : models.length && models.every(m => m.hiddenByInstance === true)
            ? "当前实例的模型均已隐藏，可在会话实例设置中恢复显示"
            : models.length ? "没有匹配的模型，请修改搜索条件" : paneCatalog.error || "暂无可选模型，请稍后重试",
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
      const buttons = [...modelMenu.querySelectorAll("button.menu-item")];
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
    modelMenu.querySelector('[aria-checked="true"]:not(:disabled), button.menu-item:not(:disabled)')?.focus({ preventScroll: true });
  }

  modelBtn.searchMode = "auto";
  modelBtn.onclick = async () => {
    if (isReadOnly()) return;
    const opening = modelMenu.hidden;
    closePopup();
    closeComposerMenus({ exceptPane: pane });
    closeSessionSkillMenu();
    closeSessionFileMentionMenu();
    if (!opening) { closeSessionModelMenu(); return; }
    modelQuery = "";
    const backend = activePaneBackend();
    const instanceId = activePaneInstanceId();
    const paneCatalog = typeof readModelCatalogForInstance === "function"
      ? readModelCatalogForInstance(instanceId)
      : { loadedAt: modelsLoadedAt };
    const cached = !!paneCatalog.loadedAt;
    const owner = privateInputScope(session);
    const contextKey = modelContextKey(instanceId);
    const connectionGeneration = getNativeConnectionVersion();
    const isIsolated = backend === "claude" || backend === "antigravity";
    const current = () => !isDisposed() && modelMenu.isConnected && !modelMenu.hidden
      && privateInputScope(session) === owner && modelContextKey(activePaneInstanceId()) === contextKey
      && getNativeConnectionVersion() === connectionGeneration;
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
    if (!cached || paneCatalog.needsRevalidate === true || isIsolated || Date.now() - paneCatalog.loadedAt > 60_000) {
      try {
        const loadOpts = capabilities.fixedThread
          ? { includeAvailable: isIsolated, context: { backend, instanceId, threadId: currentThreadId() || undefined } }
          : { includeAvailable: isIsolated };
        await loadModels(false, loadOpts);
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
    const choices = [...modelMenu.querySelectorAll("button.menu-item:not(:disabled)")];
    if (!choices.length) return;
    event.preventDefault();
    const current = choices.indexOf(document.activeElement);
    const index = event.key === "Home" ? 0 : event.key === "End" ? choices.length - 1
      : current < 0 ? (event.key === "ArrowDown" ? 0 : choices.length - 1)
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
    const paneOnline = pane.primaryMain ? getConnected() : (typeof backendConnected === "function" ? backendConnected(backend) : getConnected());
    return !!session && !creatingNow() && !!id && t?.id === id && !isReadOnly() && paneOnline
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

  function collectSlashEntriesForQuery(query, _promptText = null) {
    if (!query) return [];
    const qRaw = String(query.raw ?? query.query ?? "").trim();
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
    closeSessionFileMentionMenu();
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
    prompt.setAttribute("aria-controls", skillMenuId);
    prompt.setAttribute("aria-expanded", "true");
    if (activeNode) prompt.setAttribute("aria-activedescendant", activeNode.id);
    else prompt.removeAttribute("aria-activedescendant");
    fitSessionSkillMenu();
    if (queryChanged || ensureActiveVisible) activeNode?.scrollIntoView?.({ block: "nearest" });
  }

  // ---- `@` 工作区文件/目录补全菜单 ----
  function resolveFileMentionWorkspaceTarget() {
    if (creatingNow()) {
      const projectId = projectSelect?.value || "";
      return projectId ? { projectId } : null;
    }
    const threadId = currentThreadId();
    return threadId ? { threadId } : null;
  }

  function readLocalOpenFilePaths(target) {
    if (!target) return [];
    const raw = typeof getOpenFilePaths === "function"
      ? getOpenFilePaths(target)
      : sessionTools?.getOpenFilePaths?.(target);
    return Array.isArray(raw) ? raw : [];
  }

  function readLocalCachedChanges(target) {
    if (!target) return [];
    const raw = typeof getCachedChanges === "function"
      ? getCachedChanges(target)
      : sessionTools?.getCachedChanges?.(target);
    return Array.isArray(raw) ? raw : [];
  }

  function normalizeMentionCandidate(raw) {
    if (!raw) return null;
    const rawPath = typeof raw === "string" ? raw : raw.path;
    const parsed = parseFileMentionPath(rawPath || "");
    if (!parsed.path) return null;
    const isDir = typeof raw === "object"
      ? Boolean(raw.isDir === true || raw.kind === "directory" || raw.kind === "dir" || parsed.isDirHint)
      : parsed.isDirHint;
    const name = (typeof raw === "object" && typeof raw.name === "string" && raw.name.trim())
      ? raw.name.trim()
      : (parsed.path.split("/").at(-1) || parsed.path);
    const changeStatus = typeof raw === "object"
      ? String(raw.changeStatus || raw.change_status || raw.status || "").trim()
      : "";
    const changed = Boolean(typeof raw === "object" && (raw.changed === true || changeStatus));
    return {
      path: parsed.path,
      name,
      isDir,
      changed,
      changeStatus: changeStatus || (changed ? "M" : "")
    };
  }

  function buildLocalEmptyQueryItems(target) {
    const openPaths = readLocalOpenFilePaths(target);
    const cachedChanges = readLocalCachedChanges(target);
    const changeStatusByPath = new Map();
    for (const entry of cachedChanges) {
      const normalized = normalizeFileMentionPath(entry?.path || "");
      if (!normalized || changeStatusByPath.has(normalized)) continue;
      changeStatusByPath.set(normalized, String(entry?.status || "M").trim() || "M");
    }
    const seen = new Set();
    const list = [];
    for (const rawPath of openPaths) {
      const parsed = parseFileMentionPath(rawPath);
      if (!parsed.path || seen.has(parsed.path)) continue;
      seen.add(parsed.path);
      const status = changeStatusByPath.get(parsed.path) || "";
      list.push({
        path: parsed.path,
        name: parsed.path.split("/").at(-1) || parsed.path,
        isDir: parsed.isDirHint,
        changed: Boolean(status),
        changeStatus: status
      });
    }
    for (const [path, status] of changeStatusByPath) {
      if (seen.has(path)) continue;
      seen.add(path);
      list.push({
        path,
        name: path.split("/").at(-1) || path,
        isDir: false,
        changed: true,
        changeStatus: status
      });
    }
    return list.slice(0, 60);
  }

  function mergeEmptyQueryItems(target, remoteItems) {
    const openPaths = readLocalOpenFilePaths(target);
    const remoteByPath = new Map();
    const normalizedRemote = [];
    for (const raw of Array.isArray(remoteItems) ? remoteItems : []) {
      const item = normalizeMentionCandidate(raw);
      if (!item || remoteByPath.has(item.path)) continue;
      remoteByPath.set(item.path, item);
      normalizedRemote.push(item);
    }
    const cachedChanges = readLocalCachedChanges(target);
    const cachedStatusByPath = new Map();
    for (const entry of cachedChanges) {
      const normalized = normalizeFileMentionPath(entry?.path || "");
      if (normalized && !cachedStatusByPath.has(normalized)) {
        cachedStatusByPath.set(normalized, String(entry?.status || "M").trim() || "M");
      }
    }
    const seen = new Set();
    const merged = [];
    // 空查询优先将当前会话已打开标签文件置顶，再拼接后端「Git 变更 + 工作区顶层文件/目录」并去重。
    for (const rawPath of openPaths) {
      const parsed = parseFileMentionPath(rawPath);
      if (!parsed.path || seen.has(parsed.path)) continue;
      seen.add(parsed.path);
      const remoteHit = remoteByPath.get(parsed.path);
      if (remoteHit) {
        merged.push(remoteHit);
      } else {
        const status = cachedStatusByPath.get(parsed.path) || "";
        merged.push({
          path: parsed.path,
          name: parsed.path.split("/").at(-1) || parsed.path,
          isDir: parsed.isDirHint,
          changed: Boolean(status),
          changeStatus: status
        });
      }
    }
    for (const item of normalizedRemote) {
      if (seen.has(item.path)) continue;
      seen.add(item.path);
      merged.push(item);
    }
    return merged.slice(0, 60);
  }

  function fileMentionCacheKey(target, query) {
    return JSON.stringify([
      privateInputScope(session) || "",
      target?.threadId || "",
      target?.projectId || "",
      String(query || "").trim().toLowerCase()
    ]);
  }

  function readFileMentionCache(cacheKey) {
    const hit = fileMentionCache.get(cacheKey);
    if (!hit) return null;
    if (Date.now() - hit.ts > FILE_MENTION_CACHE_TTL_MS) {
      fileMentionCache.delete(cacheKey);
      return null;
    }
    return hit.items;
  }

  function writeFileMentionCache(cacheKey, items) {
    if (fileMentionCache.has(cacheKey)) fileMentionCache.delete(cacheKey);
    fileMentionCache.set(cacheKey, { ts: Date.now(), items });
    if (fileMentionCache.size > FILE_MENTION_CACHE_MAX) {
      const oldest = fileMentionCache.keys().next().value;
      if (oldest !== undefined) fileMentionCache.delete(oldest);
    }
  }

  function createFileMentionMenuIcon(item) {
    const holder = element("span", "menu-icon file-mention-option-icon");
    if (typeof applyWorkspaceFileIcon === "function") {
      applyWorkspaceFileIcon(holder, item.path, { folder: item.isDir === true, tab: true });
      return holder;
    }
    const glyph = icon(item.isDir ? "folderClosed" : "document");
    glyph.classList?.add("menu-icon");
    return glyph;
  }

  function renderSessionFileMentionMenu({
    phase = fileMentionPhase,
    items = fileMentionItems,
    errorMessage = fileMentionError,
    queryKey = fileMentionQueryKey,
    ensureActiveVisible = false,
    resetScroll = false
  } = {}) {
    if (isAtContextBlocked()) { closeSessionFileMentionMenu(); return; }
    if (!phase || phase === "idle") { closeSessionFileMentionMenu(); return; }
    closePopup();
    if (contextUsageTip?.trigger === contextInfoBtn) closeContextUsageTip();
    if (capabilities.claudeUsage === true && claudeUsageState?.tip) closeClaudeUsageTip();
    closeSessionModelMenu();
    closeSessionSkillMenu();

    const wasHidden = fileMentionMenu.hidden !== false;
    const queryChanged = wasHidden || resetScroll || fileMentionQueryKey !== queryKey;
    fileMentionPhase = phase;
    fileMentionItems = Array.isArray(items) ? items : [];
    fileMentionError = errorMessage || "";
    fileMentionQueryKey = queryKey;

    const prevList = fileMentionMenu.querySelector?.(".file-mention-options") || null;
    const scrollTop = queryChanged ? 0 : (prevList?.scrollTop || 0);
    if (queryChanged) fileMentionIndex = 0;
    if (fileMentionItems.length) {
      if (fileMentionIndex < 0 || fileMentionIndex >= fileMentionItems.length) fileMentionIndex = 0;
    } else {
      fileMentionIndex = 0;
    }
    const active = fileMentionItems.length ? fileMentionIndex : -1;
    const list = createMenuGroup("", "file-mention-options");
    let activeNode = null;

    if (fileMentionMenu.dataset) {
      fileMentionMenu.dataset.query = queryKey;
      if (phase === "ready") delete fileMentionMenu.dataset.state;
      else fileMentionMenu.dataset.state = phase;
    }

    if (phase === "no-project") {
      list.append(createMenuEmpty("请先选择项目文件夹，再使用 @ 引用工作区文件", "popover-empty"));
    } else if (phase === "error") {
      list.append(createMenuEmpty(fileMentionError || "读取工作区文件失败", "popover-empty"));
    } else if (phase === "loading" && !fileMentionItems.length) {
      list.append(createMenuEmpty("正在搜索工作区文件…", "popover-empty"));
    } else if (!fileMentionItems.length) {
      list.append(createMenuEmpty("没有匹配的工作区文件或目录", "popover-empty"));
    } else {
      for (let idx = 0; idx < fileMentionItems.length; idx++) {
        const item = fileMentionItems[idx];
        const shortLabel = item.isDir ? `${item.name}/` : item.name;
        const relPath = item.isDir ? `${item.path}/` : item.path;
        // 用户要求（2026-12-09）：@ 文件候选弹窗鼠标指向文件项时不显示 hover 提示（保留 aria-label 供无障碍读屏）。
        const node = createMenuItem({
          label: shortLabel,
          accessibleLabel: `${item.isDir ? "目录" : "文件"} ${relPath}${item.changed && item.changeStatus ? `（变更 ${item.changeStatus}）` : ""}`,
          description: relPath,
          suppressTooltip: true,
          role: "option",
          showCheck: false,
          selected: idx === active,
          labelTag: "strong",
          renderIcon: () => createFileMentionMenuIcon(item),
          className: `file-mention-option${idx === active ? " active" : ""}`,
          action: () => applySessionFileMentionEntry(item)
        });
        node.id = `${fileMentionMenuId || `pane-file-mention-menu-${pane.id}`}-opt-${idx}`;
        if (item.changed && item.changeStatus) {
          const badge = element("span", "file-mention-git-badge", item.changeStatus);
          badge.dataset.status = item.changeStatus.slice(0, 1).toUpperCase();
          badge.setAttribute("aria-hidden", "true");
          node.append(badge);
        }
        if (idx === active) activeNode = node;
        // 保持编辑器焦点，鼠标点击候选不抢走光标。
        node.onmousedown = event => event.preventDefault();
        list.append(node);
      }
    }

    fileMentionMenu.replaceChildren(list);
    list.scrollTop = scrollTop;
    fileMentionMenu.inert = false;
    fileMentionMenu.hidden = false;
    if (fileMentionMenuId) prompt.setAttribute("aria-controls", fileMentionMenuId);
    prompt.setAttribute("aria-expanded", "true");
    if (activeNode) prompt.setAttribute("aria-activedescendant", activeNode.id);
    else prompt.removeAttribute("aria-activedescendant");
    fitSessionFileMentionMenu();
    if (queryChanged || ensureActiveVisible) activeNode?.scrollIntoView?.({ block: "nearest" });
  }

  async function fetchRemoteMentionItems(target, query, signal) {
    if (session?.capabilities?.workspaceMentionSearch === true) {
      const res = await api("/api/workspace/mention-search", {
        ...target,
        query,
        limit: 60
      }, undefined, signal);
      const rawItems = Array.isArray(res?.items) ? res.items : [];
      return rawItems.map(normalizeMentionCandidate).filter(Boolean);
    }
    // 旧版后端尚未声明 workspaceMentionSearch 时，安全降级调用 /api/workspace/files 做顶层单层子串兜底。
    const fallbackRes = await api("/api/workspace/files", { ...target }, undefined, signal);
    const entries = Array.isArray(fallbackRes?.files) ? fallbackRes.files : [];
    const qLower = String(query || "").trim().toLowerCase();
    const mapped = entries
      .map(entry => normalizeMentionCandidate({
        path: entry?.path,
        name: entry?.name,
        kind: entry?.kind
      }))
      .filter(Boolean);
    if (!qLower) return mapped.slice(0, 60);
    return mapped
      .filter(item => item.name.toLowerCase().includes(qLower) || item.path.toLowerCase().includes(qLower))
      .slice(0, 60);
  }

  function applySessionFileMentionEntry(entry) {
    if (isAtContextBlocked() || prompt.disabled || !entry?.path) return;
    const live = readLiveAtContext();
    const query = live.rawQuery;
    if (!query) return;
    const mentionProjectId = creatingNow() ? String(projectSelect?.value || "").trim().slice(0, 160) : "";
    if (isPromptComposing()) {
      // IME 组合期间点击候选，复用 pendingComposedSlash 同款延迟提交保护。
      pendingComposedAt = {
        entry: { path: entry.path, isDir: entry.isDir === true, ...(mentionProjectId ? { projectId: mentionProjectId } : {}) },
        scope: currentSlashSuppressionScope(),
        text: live.promptText,
        start: query.start,
        end: query.end
      };
      prompt.blur();
      return;
    }
    const effectiveProjectId = typeof entry?.projectId === "string" && entry.projectId.trim()
      ? entry.projectId.trim().slice(0, 160)
      : mentionProjectId;
    const liveSel = live.selection || promptSelection(prompt);
    const pmTo = Number.isInteger(liveSel?.pmFrom) ? liveSel.pmFrom : null;
    const pmFrom = Number.isInteger(pmTo) ? pmTo - (query.end - query.start) : null;
    const inserted = typeof insertPmFileMentionAtRange === "function"
      ? insertPmFileMentionAtRange(prompt, {
          pmFrom, pmTo, queryStart: query.start, queryEnd: query.end
        }, { path: entry.path, isDir: entry.isDir === true, ...(effectiveProjectId ? { projectId: effectiveProjectId } : {}) })
      : null;
    closeSessionFileMentionMenu();
    if (inserted?.limitReached) {
      notice(`单条消息最多提及 ${MAX_FILE_MENTIONS} 个工作区文件或目录`, true);
      focusPromptEditor(prompt, { intent: "user-edit", canTakeFocus });
      return;
    }
    if (inserted) {
      focusPromptEditor(prompt, { intent: "user-edit", canTakeFocus });
      return;
    }
    // 无 ProseMirror 视图的极简单测回退。
    if ((state.selectedFileMentions || []).length >= MAX_FILE_MENTIONS) {
      notice(`单条消息最多提及 ${MAX_FILE_MENTIONS} 个工作区文件或目录`, true);
      return;
    }
    const nextList = [
      ...(state.selectedFileMentions || []),
      {
        path: entry.path,
        name: entry.path.split("/").at(-1) || entry.path,
        isDir: entry.isDir === true,
        unresolved: false,
        ...(effectiveProjectId ? { projectId: effectiveProjectId } : {}),
        _offset: query.start
      }
    ];
    state.selectedFileMentions = nextList;
    const before = promptPlainText(prompt);
    const nextText = `${before.slice(0, query.start)} ${before.slice(query.end)}`;
    writePromptContent(prompt, nextText, state.selectedSkills, !!state.selectedGoal, state.selectedScheduledAt, {
      fileMentions: nextList
    });
    rememberDraft();
    updateComposer();
    focusPromptEditor(prompt, { intent: "user-edit", canTakeFocus });
  }

  function finishComposedAtSelection() {
    const pending = pendingComposedAt;
    pendingComposedAt = null;
    if (!pending || isPromptComposing() || isAtContextBlocked() || prompt.disabled
        || pending.scope !== currentSlashSuppressionScope() || !canTakeFocus()) return false;
    const focused = document.activeElement;
    if (focused && focused !== document.body && focused !== prompt && !fileMentionMenu?.contains(focused)) return false;
    const { query, promptText } = readActiveAtState();
    if (!query || promptText !== pending.text || query.start !== pending.start || query.end !== pending.end) return false;
    if (!focusPromptEditor(prompt, { intent: "user-edit", requireFocusGuard: false, requireActiveAfterFocus: true })) return false;
    applySessionFileMentionEntry(pending.entry);
    return true;
  }

  function updateSessionFileMentionMenu() {
    if (isAtContextBlocked() || document.activeElement !== prompt) {
      closeSessionFileMentionMenu();
      return;
    }
    const active = readActiveAtState();
    const query = active.query;
    if (!query) {
      closeSessionFileMentionMenu();
      return;
    }
    // 若同时存在更靠右的 `/` 查询且斜杠菜单有效，优先让位于 `/` 菜单。
    const slashActive = readActiveSlashState();
    if (slashActive.query && slashActive.query.start > query.start && !skillMenu.hidden) {
      closeSessionFileMentionMenu();
      return;
    }
    const target = resolveFileMentionWorkspaceTarget();
    const qStr = String(query.query ?? "").trim();
    const nextQueryKey = `${query.start}:${target?.threadId || target?.projectId || "none"}:${qStr}`;

    if (!target) {
      cancelPendingFileMentionRequest();
      renderSessionFileMentionMenu({
        phase: "no-project",
        items: [],
        errorMessage: "",
        queryKey: nextQueryKey
      });
      return;
    }

    const cacheKey = fileMentionCacheKey(target, qStr);
    const cached = readFileMentionCache(cacheKey);
    if (cached) {
      cancelPendingFileMentionRequest();
      const items = qStr ? cached : mergeEmptyQueryItems(target, cached);
      renderSessionFileMentionMenu({
        phase: "ready",
        items,
        errorMessage: "",
        queryKey: nextQueryKey
      });
      return;
    }

    // 同一查询键已在加载中或刚失败时，不因 selectionchange 重复重发请求。
    if (fileMentionMenu.hidden === false && fileMentionQueryKey === nextQueryKey
        && (fileMentionDebounceTimer != null || fileMentionAbort != null
          || lastFailedFileMentionKey === nextQueryKey)) {
      return;
    }

    const paneOnline = pane.primaryMain ? getConnected() : (typeof backendConnected === "function" ? backendConnected(activePaneBackend()) : getConnected());
    const localItems = qStr ? [] : buildLocalEmptyQueryItems(target);
    if (!paneOnline) {
      cancelPendingFileMentionRequest();
      if (localItems.length) {
        renderSessionFileMentionMenu({
          phase: "ready",
          items: localItems,
          errorMessage: "",
          queryKey: nextQueryKey
        });
      } else {
        renderSessionFileMentionMenu({
          phase: "error",
          items: [],
          errorMessage: "连接已中断，暂时无法搜索工作区文件",
          queryKey: nextQueryKey
        });
      }
      return;
    }

    // 空查询有本地打开文件/缓存变更时立即零延迟渲染，再经 80ms 防抖静默补全后端「Git 变更 + 顶层文件/目录」；
    // 非空查询或本地无数据时进入 loading 态并经 100ms 防抖请求后端。
    if (localItems.length) {
      renderSessionFileMentionMenu({
        phase: "ready",
        items: localItems,
        errorMessage: "",
        queryKey: nextQueryKey
      });
    } else {
      renderSessionFileMentionMenu({
        phase: "loading",
        items: [],
        errorMessage: "",
        queryKey: nextQueryKey
      });
    }

    cancelPendingFileMentionRequest();
    const reqSeq = ++fileMentionRequestSeq;
    const ownerAtLoad = privateInputScope(session);
    const epochAtLoad = pane?.bindingEpoch ?? 0;
    const scopeAtLoad = currentSlashSuppressionScope();
    const delayMs = qStr ? 100 : 80;
    fileMentionDebounceTimer = setTimeout(() => {
      fileMentionDebounceTimer = null;
      if (reqSeq !== fileMentionRequestSeq || isAtContextBlocked() || document.activeElement !== prompt
          || privateInputScope(session) !== ownerAtLoad
          || (pane?.bindingEpoch ?? 0) !== epochAtLoad
          || currentSlashSuppressionScope() !== scopeAtLoad) return;
      const controller = new AbortController();
      fileMentionAbort = controller;
      void fetchRemoteMentionItems(target, qStr, controller.signal)
        .then(remoteItems => {
          if (fileMentionAbort === controller) fileMentionAbort = null;
          if (controller.signal.aborted || reqSeq !== fileMentionRequestSeq
              || isAtContextBlocked() || document.activeElement !== prompt
              || privateInputScope(session) !== ownerAtLoad
              || (pane?.bindingEpoch ?? 0) !== epochAtLoad
              || currentSlashSuppressionScope() !== scopeAtLoad) return;
          writeFileMentionCache(cacheKey, remoteItems);
          const finalItems = qStr ? remoteItems : mergeEmptyQueryItems(target, remoteItems);
          renderSessionFileMentionMenu({
            phase: "ready",
            items: finalItems,
            errorMessage: "",
            queryKey: nextQueryKey
          });
        })
        .catch(error => {
          if (fileMentionAbort === controller) fileMentionAbort = null;
          if (controller.signal.aborted || error?.name === "AbortError" || reqSeq !== fileMentionRequestSeq
              || isAtContextBlocked() || document.activeElement !== prompt
              || privateInputScope(session) !== ownerAtLoad
              || (pane?.bindingEpoch ?? 0) !== epochAtLoad
              || currentSlashSuppressionScope() !== scopeAtLoad) return;
          lastFailedFileMentionKey = nextQueryKey;
          // 空查询本地已渲染打开文件/缓存变更时静默保留本地列表，不因后台补全失败覆盖为报错空态。
          if (!qStr && localItems.length) return;
          const fallbackMsg = session?.capabilities?.workspaceMentionSearch === true
            ? (error?.message || "读取工作区文件失败")
            : (error?.message || "当前服务暂不支持工作区 @ 文件检索，请更新服务");
          renderSessionFileMentionMenu({
            phase: "error",
            items: [],
            errorMessage: fallbackMsg,
            queryKey: nextQueryKey
          });
        });
    }, delayMs);
  }

  function handleAtKeydown(event) {
    if (isPromptComposing() || event.isComposing || event.keyCode === 229
        || !fileMentionMenu || fileMentionMenu.hidden
        || !["ArrowDown", "ArrowUp", "Enter", "Tab"].includes(event.key)
        || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) {
      return false;
    }
    if (!fileMentionItems.length) {
      // 加载中、无项目或无匹配结果期间，纯 Enter 仍由菜单消费，防止误发半截 `@...`。
      if (event.key === "Enter") {
        event.preventDefault();
        return true;
      }
      return false;
    }
    if (event.key === "ArrowDown") {
      event.preventDefault();
      fileMentionIndex = (fileMentionIndex + 1) % fileMentionItems.length;
      renderSessionFileMentionMenu({ ensureActiveVisible: true });
      return true;
    }
    if (event.key === "ArrowUp") {
      event.preventDefault();
      fileMentionIndex = (fileMentionIndex - 1 + fileMentionItems.length) % fileMentionItems.length;
      renderSessionFileMentionMenu({ ensureActiveVisible: true });
      return true;
    }
    const chosen = fileMentionItems[fileMentionIndex];
    if (chosen) {
      event.preventDefault();
      applySessionFileMentionEntry(chosen);
      return true;
    }
    return false;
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
      updateSessionFileMentionMenu();
    }
  };
  document.addEventListener("selectionchange", handleDocumentSelectionChange, { signal: lifecycleAbort.signal });
  const handlePromptFocus = () => {
    // 用户要求（UI-006）：恢复焦点后 /query 与 @query 无需补空格就能显示；focus 不保证伴随 selectionchange。
    // 等同步的焦点/选区恢复结束后读取当前查询，复用只读与 Esc/已插入命令抑制；组合期间只预览。
    queueMicrotask(() => {
      if (lifecycleAbort.signal.aborted || isDisposed()) return;
      updateSessionSkillMenu();
      updateSessionFileMentionMenu();
    });
  };
  prompt.addEventListener("focus", handlePromptFocus, { signal: lifecycleAbort.signal });

  // ---- `+` 添加菜单 ----
  // 用户要求左侧“+”菜单从上到下固定为定时发送、压缩、目标、文件和文件夹、图片，并按当前会话/面板能力同步禁用与同行说明。
  function syncAddMenuOptions() {
    const id = currentThreadId();
    const t = activeThread();
    const creating = creatingNow();
    const deleting = !creating && !!id && (
      (typeof threadDeletionLocked === "function" && threadDeletionLocked(id))
      || (typeof threadDeleted === "function" && threadDeleted(id))
    );
    const activeQueuedEdit = capabilities.queuedEdit === true
      ? (typeof getPaneEditingQueuedMessage === "function"
        ? getPaneEditingQueuedMessage(typeof pane !== "undefined" ? pane : null)
        : editingQueuedMessage)
      : null;
    const editingMsg = Boolean(capabilities.allowEdit && editingMessage);
    const editing = Boolean(editingMsg || activeQueuedEdit);
    const readOnly = Boolean(isReadOnly());
    const instanceId = activePaneInstanceId();
    // 统一经 core/action-guards.js::resolveInstanceEnabledFlag 判定三态启用，仅明确返回 false 时停用。
    const enabled = typeof actionGuards.resolveInstanceEnabledFlag === "function"
      ? actionGuards.resolveInstanceEnabledFlag(instanceId, sessionInstanceEnabled)
      : (!instanceId || typeof sessionInstanceEnabled !== "function" || sessionInstanceEnabled(instanceId) !== false);
    const backend = activePaneBackend();
    const usage = contextUsage(t?.tokenUsage);
    const goalReason = state.selectedGoal ? "" : goalComposerReason();
    const scheduledSupported = session?.capabilities?.scheduledMessages === true;
    const paneOnline = pane.primaryMain
      ? getConnected()
      : (typeof backendConnected === "function" ? backendConnected(backend) : getConnected());
    const activity = !creating && id && typeof receiptActivityForThread === "function"
      ? receiptActivityForThread(id)
      : null;
    const busySending = Boolean(state.sending || activity?.busy);
    const busyStopping = Boolean(state.stopping || activity?.stopping);
    const selectedScheduledAt = !state.selectedGoal
      && Number.isSafeInteger(state.selectedScheduledAt)
      && state.selectedScheduledAt > 0
      ? state.selectedScheduledAt
      : null;
    const ownedElsewhere = Boolean(t && typeof isThreadOwnedElsewhere === "function" && isThreadOwnedElsewhere(t));
    const compacting = !creating && Boolean(id && typeof compactionLocked === "function" && compactionLocked(id));
    const hasQueuedMessages = Array.isArray(t?.queuedMessages) && t.queuedMessages.length > 0;
    const queuePaused = Boolean(hasQueuedMessages && t.queuedMessages.some(item => item?.paused === true || item?.manualPaused === true));
    const goalVisible = goalEntryVisible();
    // ARCH-003 / UI-010 单源门禁：+ 菜单直接由 sendController.evaluateActionGuards 或 core/action-guards.js 驱动，
    // 不再绕过 action-guards.js 手动硬覆盖 scheduledDisabled；打开时间选择器时将 scheduledAtMs 置空避免过期时间锁死修改入口。
    const guardEvaluator = typeof evaluateActionGuards === "function"
      ? evaluateActionGuards
      : (typeof sendController !== "undefined" && typeof sendController?.evaluateActionGuards === "function"
        ? overrides => sendController.evaluateActionGuards(overrides)
        : null);
    const isTemporarySideThread = Boolean(
      t && (capabilities.fixedThread === true || t.serviceSide === true || typeof t.ephemeral === "boolean") && t.ephemeral !== false
    );
    const supportsQueue = backend === "claude"
      ? Boolean(typeof claudeNativeQueue === "function" ? claudeNativeQueue(t, backend) : true)
      : (typeof t?.capabilities?.queue === "boolean" ? t.capabilities.queue : true);
    const rawGuardSnapshot = {
      thread: t,
      threadId: id || null,
      connected: Boolean(paneOnline),
      instanceEnabled: enabled !== false,
      readOnly,
      ownedElsewhere,
      deleting,
      creating,
      hasThread: Boolean(id && t),
      backend,
      running: !creating && Boolean(pane?.isActiveThread?.()),
      compacting,
      busySending,
      busyStopping,
      pendingReceipt: Boolean(hasPendingReceipt()),
      quotaLimited: Boolean(t?.quotaLimited),
      hasQueuedMessages,
      queuePaused,
      queuedCount: Array.isArray(t?.queuedMessages) ? t.queuedMessages.length : 0,
      goalMode: Boolean(state.selectedGoal),
      scheduling: selectedScheduledAt !== null,
      scheduledAtMs: null,
      editingMessage: editingMsg,
      editingQueued: Boolean(activeQueuedEdit),
      editingQueuedLoading: Boolean(activeQueuedEdit?.state === "starting" || activeQueuedEdit?.hydrating),
      isTemporarySideThread,
      supportsSendMode: session?.capabilities?.sessionSendMode === true,
      supportsQueue,
      supportsScheduled: scheduledSupported,
      supportsGoal: goalVisible,
      attachmentsLoading: Boolean(attachments?.isLoading?.())
    };
    const guardSnapshot = typeof actionGuards.buildComposerGuardSnapshot === "function"
      ? actionGuards.buildComposerGuardSnapshot(rawGuardSnapshot)
      : rawGuardSnapshot;
    const resolvedGuards = guardEvaluator
      ? guardEvaluator({ scheduledAtMs: null, supportsScheduled: scheduledSupported, supportsGoal: goalVisible })
      : (typeof actionGuards.evaluateComposerGuards === "function" ? actionGuards.evaluateComposerGuards(guardSnapshot) : null);
    // 【向后兼容过渡（计划退役：v0.3.0 或 2026-06-30 前随局部 mock 测试收口后移除）】局部 mock 剥离 core/action-guards.js 导出时退回等价离散判定。
    const fallbackScheduledDisabled = resolvedGuards
      ? null
      : (creating || deleting || !!state.selectedGoal || editing || readOnly || !id || !paneOnline || enabled === false || busySending || busyStopping);
    addBtn.menuOptions = buildComposerAddMenuOptions({
      readOnly: readOnly || enabled === false,
      inlineDescriptions: capabilities.allowCreating === true,
      guards: resolvedGuards,
      scheduledSupported,
      scheduledDisabled: fallbackScheduledDisabled,
      selectedScheduledAt: state.selectedScheduledAt,
      scheduledLabel: state.selectedScheduledAt ? scheduledTimeLabel(state.selectedScheduledAt) : "",
      onOpenSchedule: () => openSchedulePicker(),
      compactSupported: compactEntryVisible(),
      compactUsageText: compactUsageDescription(usage),
      compactDisabled: !compactEntryAvailable(),
      onTriggerCompaction: () => void triggerCompaction(),
      goalSupported: goalVisible,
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
    addBtn.disabled = readOnly || enabled === false || addBtn.menuOptions.every(option => option.disabled);
    if (activePopup?.trigger === addBtn) renderPopup({ skipUnchanged: true });
  }

  function refreshAntigravityCatalogForMenu() {
    const paneOnline = pane.primaryMain ? getConnected() : (typeof backendConnected === "function" ? backendConnected(activePaneBackend()) : getConnected());
    if (activePaneBackend() !== "antigravity" || !session || !paneOnline || isReadOnly()) return;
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

  // 对齐 Codex App `UNy4` + `syncMentionMetadata`：仅当当前项目/实例的 Skill 目录已就绪（非加载中且非失败）时，
  // 同步编辑区已有 `skillMention` 节点（命中则更新元数据/从灰态恢复，未命中则降级为 `path: ""` 灰态胶囊），避免加载期间误降级。
  // 当 Codex 新建会话切回“不在项目中工作”导致 skillCtx 为空且全局 Codex 目录已就绪时，仅保留全局 Codex Skill，项目级 Skill 立即灰态降级；
  // 发送在途或只读期间禁止静默改写草稿，避免破坏发送后 matchingDraft 比对清理。
  function syncSkillMentionsFromCatalog() {
    if (isDisposed() || !prompt || typeof syncPmSkillMentions !== "function") return false;
    if (state.sending || hasPendingReceipt?.() || isReadOnly()) return false;
    if (!(state.selectedSkills || []).length) return false;
    const backend = activePaneBackend();
    const skillCtx = resolveSkillCatalogTarget();
    let skills = null;
    if (!skillCtx?.scope) {
      const noProjectCreating = creatingNow() && !(projectSelect?.value || "");
      // 仅 Codex 维护 globalSkillChoices；Claude/Antigravity 无独立全局目录且实例未就绪时不可误降级。
      if (!noProjectCreating || backend !== "codex") return false;
      if (globalSkillsInvalidated || !catalogUsable({ loadedAt: globalSkillsLoadedAt })) return false;
      const globals = Array.isArray(globalSkillChoices) ? globalSkillChoices : [];
      skills = globals.filter(item => !String(item?.path || "").startsWith("claude-skill:") && !String(item?.path || "").startsWith("antigravity-skill:"));
    } else {
      if (!skillCatalogUsable(skillCtx.scope)) return false;
      if (typeof skillCatalogPending === "function" && skillCatalogPending(skillCtx.scope)) return false;
      const record = skillCatalogs.get(skillScopeKey(skillCtx.scope));
      if (!record || record.error) return false;
      skills = resolveSessionSkillList(skillCtx.scope, {
        skillScope, skillChoices, skillCatalogs, globalSkillChoices, skillScopeKey
      });
    }
    const changed = syncPmSkillMentions(prompt, skills, { backend });
    if (changed) {
      syncSelectedSkillsFromPrompt(prompt);
      rememberDraft();
    }
    return changed;
  }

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
    suppressedAt = null;
    pendingComposedAt = null;
    cancelPendingFileMentionRequest();
    fileMentionCache.clear();
    closeOwnedOverlays("owner-disposed");
    for (const unregister of unregisterOverlays) unregister();
    unregisterOverlays.length = 0;
  }

  return {
    closeMenus,
    closeOwnedOverlays,
    closeModelMenu: closeSessionModelMenu,
    closeSkillMenu: closeSessionSkillMenu,
    closeFileMentionMenu: closeSessionFileMentionMenu,
    refitMenus,
    syncAddMenuOptions,
    syncPaneSkillCatalog,
    syncSkillMentionsFromCatalog,
    renderModelMenu: renderSessionModelMenu,
    renderSkillMenu: renderSessionSkillMenu,
    updateSkillMenu: updateSessionSkillMenu,
    updateFileMentionMenu: updateSessionFileMentionMenu,
    resetSlashSuppression,
    resetAtSuppression,
    cancelComposedSlashSelection: () => { pendingComposedSlash = null; },
    cancelComposedAtSelection: () => { pendingComposedAt = null; },
    finishComposedSlashSelection,
    finishComposedAtSelection,
    handleSlashKeydown,
    handleAtKeydown,
    onModelsUpdated: () => {
      if (!modelMenu.hidden) renderSessionModelMenu();
    },
    onSkillsUpdated: (scope = "") => {
      if (isDisposed() || !pane.visible) return;
      const targetScope = resolveSkillCatalogTarget()?.scope || "";
      if (scope && (!targetScope || skillScopeKey(targetScope) !== skillScopeKey(scope))) return;
      // 侧边 Antigravity 面板点击 `+` 触发动态探测后焦点不在编辑器，须在焦点门禁前先同步 `+` 菜单能力项与已有 Skill 胶囊有效/灰态。
      syncAddMenuOptions();
      syncSkillMentionsFromCatalog();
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
