// 草稿与私有输入的恢复和清除：切换会话时恢复草稿与排队编辑，恢复发送失败的输入，清除已提交草稿，授权变化时清除并恢复全部私有输入。

import { permissionModeKnown } from "../../permissions.js";
import { recoveryStorageMessage } from "../../recovery-store.js";
import {
  clearAllPaneAttachments, getConversationPanesForThread, getMainConversationPane,
  getMainPaneAttachments, getMainPaneComposer, getMainPaneRef, getSubscribedConversationPanes,
  readMainComposerState, readMainSessionState
} from "../../core/pane-registry.js";
import { session } from "../../core/state.js";
import { recoveryStore, transcriptCache } from "../../core/stores.js";
import {
  approvalDrafts, approvalReplies, blockingRequestStates, questionDrafts, questionReceiptChecks,
  questionReplyReceipts
} from "../approval-state.js";
import {
  NEW_DRAFT_KEY, attachmentDrafts, deleteDraft, draftKey, draftKeyBackend, draftWrites, drafts, failedInputRecoveries,
  fileMentionDrafts, goalDrafts, inlineQuoteDrafts,
  inputDraftEmpty, isNewDraftKey, matchingDraft, newDraftKey, normalizeQueueInsertBeforeIds, ordinaryInputRecord, persistInputDraft,
  persistSmallInputRecoveries, queueAnchorDrafts, quoteDrafts, recoveryGeneration, recoveryScope, scheduledAtDrafts, scheduledMessageDrafts, setRecoveryGeneration,
  setRecoveryScope, skillDrafts, smallInputStorageRecord, snapshotDraft, storeDraft, storedDraft,
  submittedDrafts, validFileMentionSelection, validInlineQuoteSelection
} from "./drafts.js";
import { MAX_FILE_MENTIONS, normalizeFileMentionEntry } from "./file-mentions.js";
import { shouldResetComposerModelChoice } from "./composer-rules.js";
import { MAX_INLINE_QUOTES, normalizeInlineQuoteEntry, normalizeQuoteInput, splitQuotesByPlacement } from "../quotes/model.js";
import { closeQuotePreviewPopover } from "../quotes/render.js";
import { dismissQuoteSelectionOverlays } from "../quotes/toolbar.js";
import { resetComposerMetrics } from "./metrics.js";
import {
  clearModelCatalogEntries, draftPermissionBackends, draftPermissionChoices, instancePermissionCatalogs, instancePermissionReads,
  permissionSelections, permissionWrites, remoteFastWrites,
  setRemoteFastState, setRemoteFastWriting, setSelectedDraftFast,
  setSelectedEffort, setSelectedModel
} from "./options-state.js";
import { resizeComposerInput, resizeEditorInput, writePromptContent } from "./prompt-editor.js";
import {
  cancelPromptOptimizationForScope, clearPromptOptimizations,
  getPromptOptimizationSettingsDialog, promptOptimizationScopeKey
} from "./prompt-optimization-state.js";
import { renderSelectedSkills } from "./selected-skills.js";
import { clearPendingFeedbackTimer } from "./send-state.js";
import { setSelectedSkills } from "./skill-catalog.js";
import { compactions } from "../conversation/compaction.js";
import { clearLiveThreadStores } from "../conversation/live-store.js";
import {
  pending, setPendingSendRequest, validSkillSelection
} from "../conversation/pending-state.js";
import { allReceipts, clearReceiptRegistry, installReceipt, receiptById } from "../conversation/receipt-registry.js";
import { clearReceiptActivity, clearStoredReceipts, receiptBelongsHere } from "../conversation/receipt-context.js";
import { clearAllGoalEditState, goalComposerRecoveries, setSelectedGoal } from "../goal/state.js";
import { setSelectedScheduledAt } from "./scheduled-state.js";
import { editingMessage, registerMessageEditRecovery, setEditingMessage } from "../messages/message-edit.js";
import { sentMessageDisplays } from "../queue/sent-display.js";
import {
  clearPaneEditingQueuedMessages, clearQueueReorders, editingQueuedMessage, queuedEdits,
  setEditingQueuedMessage, setPaneEditingQueuedMessage
} from "../queue/state.js";
import { isAntigravity, isClaude, privateInputScope } from "../session/capabilities.js";
import { setSessionInstanceRequest, setSessionInstances } from "../session/instances.js";
import { resetRelatedSessions } from "../session/related.js";
import { clearReadViews } from "../session/thread-cache.js";
import {
  clearAllThreadDeletionPolls, threadDeletionStorageKey, threadDeletions
} from "../sidebar/deletion-state.js";

export function clearPrivateInputs({ persisted = true } = {}) {
  if (typeof getPromptOptimizationSettingsDialog === "function") getPromptOptimizationSettingsDialog()?.close();
  // 切换授权或登出时仅本地丢弃所有待完成与已完成的提示词优化记录，不得携带新凭据取消旧设备请求。
  if (typeof clearPromptOptimizations === "function") clearPromptOptimizations({ notifyServer: false });
  resetComposerMetrics();
  clearPendingFeedbackTimer();
  let previousScope = recoveryScope || privateInputScope(session);
  if (!previousScope) try { previousScope = sessionStorage.getItem("elves-input-owner"); } catch {}
  setRecoveryGeneration(recoveryGeneration + 1); setRecoveryScope(null);
  setSelectedDraftFast(false);
  setRemoteFastState(setRemoteFastWriting(null));
  remoteFastWrites.clear();
  if (typeof getSubscribedConversationPanes === "function") {
    for (const pane of getSubscribedConversationPanes(null, { includeMain: true })) {
      pane.applyFastMode?.(undefined, { bumpVersion: true });
    }
  }
  draftPermissionChoices.clear(); draftPermissionBackends.clear(); permissionSelections.clear(); permissionWrites.clear();
  if (typeof clearModelCatalogEntries === "function") clearModelCatalogEntries();
  for (const operation of instancePermissionReads.values()) operation?.controller?.abort();
  instancePermissionCatalogs.clear(); instancePermissionReads.clear();
  setSessionInstances([]); setSessionInstanceRequest(null);
  resetRelatedSessions({ persisted: true });
  drafts.clear(); skillDrafts.clear(); fileMentionDrafts.clear(); inlineQuoteDrafts.clear(); attachmentDrafts.clear();
  if (typeof quoteDrafts !== "undefined") quoteDrafts.clear();
  goalDrafts.clear(); scheduledAtDrafts.clear();
  scheduledMessageDrafts.clear();
  if (typeof queueAnchorDrafts !== "undefined") queueAnchorDrafts.clear();
  draftWrites.clear(); failedInputRecoveries.clear(); goalComposerRecoveries.clear();
  queuedEdits.clear(); questionDrafts.clear(); questionReplyReceipts.clear(); questionReceiptChecks.clear(); compactions.clear();
  sentMessageDisplays.clear();
  blockingRequestStates.clear(); approvalReplies.clear(); approvalDrafts.clear();
  if (typeof clearAllThreadDeletionPolls === "function") clearAllThreadDeletionPolls();
  threadDeletions.clear();
  clearReceiptRegistry(); clearReceiptActivity(); setPendingSendRequest(null); setEditingQueuedMessage(null); clearPaneEditingQueuedMessages(); clearQueueReorders(); setEditingMessage(null);
  clearAllGoalEditState();
  setSelectedSkills([]); setSelectedGoal(null); setSelectedScheduledAt(null); transcriptCache.clear();
  if (typeof clearAllPaneAttachments === "function") clearAllPaneAttachments();
  if (typeof getSubscribedConversationPanes === "function") {
    for (const pane of getSubscribedConversationPanes(null, { includeMain: true })) {
      pane.composer?.setSelectedFileMentions?.([]);
      pane.composer?.setSelectedInlineQuotes?.([]);
      pane.composer?.clearQuotes?.({ remember: false });
    }
  }
  if (typeof closeQuotePreviewPopover === "function") closeQuotePreviewPopover({ immediate: true });
  if (typeof dismissQuoteSelectionOverlays === "function") dismissQuoteSelectionOverlays();
  if (typeof clearLiveThreadStores === "function") clearLiveThreadStores();
  void clearReadViews();
  clearStoredReceipts(previousScope);
  for (const key of ["elves-input-owner",
    "elves-queue-edits", "elves-question-receipts", "elves-compact-pending",
    "elves-goal-edit-pending", "elves-failed-inputs", threadDeletionStorageKey]) {
    try { sessionStorage.removeItem(key); } catch {}
  }
  return persisted ? recoveryStore.clear(previousScope) : Promise.resolve();
}
export async function restorePrivateInputs(
  value,
  { expected = null, requestGeneration = recoveryGeneration, onAuthorizedScopeReady = null } = {}
) {
  const scope = privateInputScope(value);
  if (requestGeneration !== recoveryGeneration)
    throw Object.assign(new Error("会话读取已取消，当前授权状态已改变。"), { name: "RecoveryAuthorizationError" });
  // 先在同一 IDB 事务核对读取开始时的 owner/代次，再允许清理旧授权数据。
  await recoveryStore.activate(scope, { replace: !!expected, expected });
  if (requestGeneration !== recoveryGeneration || privateInputScope(session) !== scope) return;
  let previousScope;
  try { previousScope = sessionStorage.getItem("elves-input-owner"); } catch {}
  if (recoveryScope && recoveryScope !== scope || previousScope && previousScope !== scope
      || pending?.deviceId && pending.deviceId !== value.device.id) {
    await clearPrivateInputs({ persisted: false });
  }
  const currentGeneration = recoveryGeneration;
  setRecoveryScope(scope);
  try { sessionStorage.setItem("elves-input-owner", scope); } catch {}
  // 授权校验与旧 scope 清理完成后即可与耗时草稿扫描并行启动独立读缓存恢复，避免竞态误清新建的读缓存。
  if (typeof onAuthorizedScopeReady === "function") onAuthorizedScopeReady();
  const knownBeforeRead = new Set(allReceipts().map(record => record.id));
  const kinds = ["draft", "pending", "failed", "active", "queue-edit"];
  const [savedDrafts, savedPending, savedFailures, activeReceipts, savedQueueEdits] =
    typeof recoveryStore.listMany === "function"
      ? await recoveryStore.listMany(scope, kinds)
      : await Promise.all(kinds.map(kind => recoveryStore.list(scope, kind)));
  if (currentGeneration !== recoveryGeneration || privateInputScope(session) !== scope) return;
  const hydrate = record => {
    if (!record?.recoveryRef) return record;
    const full = savedPending.find(entry => entry.id === record.recoveryRef)?.value;
    return full && full.deviceId === value.device.id && full.recoveryScope === scope
      ? { ...full, ...record, payload: { ...full.payload, ...record.payload }, draft: full.draft,
        ...(record.recoveryUnavailable ? { invalid: false, recoveryUnavailable: false } : {}) }
      : { ...record, invalid: true };
  };
  for (const record of allReceipts()) {
    // 正在本页写入的对象须保留身份，不能被重新连接前读到的磁盘快照替换。
    if (record.recoveryRef && (!record.draft || record.recoveryUnavailable)) installReceipt(hydrate(record));
  }
  for (const [id, record] of goalComposerRecoveries) goalComposerRecoveries.set(id, hydrate(record));
  // IndexedDB 本身保存完整回执，sessionStorage 被限制时仍可找回原请求标识。
  for (const { value: record } of savedPending) {
    if (receiptBelongsHere(record) && !knownBeforeRead.has(record.id) && !receiptById(record.id)
        && record.deviceId === value.device.id && record.recoveryScope === scope
        && activeReceipts.some(active => active.id === record.id)
        && ![...goalComposerRecoveries.values()].some(recovery => recovery.id === record.id))
      installReceipt({ ...record, recoveryRef: record.id });
  }
  for (const record of allReceipts()) if (record.draft) submittedDrafts.set(record.payload, record.draft);
  // 用户要求（2026-12-09）：排队消息取回直接作为普通草稿，不再恢复受限排队编辑态；清理旧版残留 queue-edit 记录。
  for (const { id } of savedQueueEdits) {
    void Promise.resolve(recoveryStore?.remove?.(scope, "queue-edit", id)).catch(() => {});
  }
  // 用户要求新建会话采用全局单一草稿 `$new`（对齐 Codex App）：
  // 优先读取新键 `$new`；若本地尚未迁移，则将首条非空旧 `$new:*` 记录同步占位到内存 `$new`，
  // 再异步落盘并清理全部历史旧 `$new:*` 孤儿键，避免异步 await 期间被并发恢复或用户输入竞态覆盖。
  const hasUnifiedNewDraft = savedDrafts.some(entry => entry.id === NEW_DRAFT_KEY);
  let migratedLegacyNewDraft = false;
  const legacyCleanupTasks = [];
  for (const { id: savedId, value: draft } of savedDrafts) {
    const legacyNew = typeof savedId === "string" && savedId.startsWith("$new:");
    const id = legacyNew ? NEW_DRAFT_KEY : savedId;
    if (typeof draft?.text !== "string" || !validSkillSelection(draft.skills)
        || !validFileMentionSelection(draft.fileMentions) || !validInlineQuoteSelection(draft.inlineQuotes)
        || !Array.isArray(draft.attachments)) {
      if (legacyNew) legacyCleanupTasks.push(() => recoveryStore.remove(scope, "draft", savedId));
      continue;
    }
    if (drafts.has(id)) {
      if (legacyNew) legacyCleanupTasks.push(() => recoveryStore.remove(scope, "draft", savedId));
      continue;
    }
    if (legacyNew) {
      if (hasUnifiedNewDraft || migratedLegacyNewDraft || inputDraftEmpty(draft)) {
        legacyCleanupTasks.push(() => recoveryStore.remove(scope, "draft", savedId));
        continue;
      }
      migratedLegacyNewDraft = true;
    }
    const legacyPermissionBackend = legacyNew ? draftKeyBackend(savedId) : "";
    const normalizedPermissionBackend = typeof draft.permissionBackend === "string"
      && ["codex", "claude", "antigravity"].includes(draft.permissionBackend)
      ? draft.permissionBackend
      : legacyPermissionBackend || (id === NEW_DRAFT_KEY ? draftKeyBackend(id) : "");
    const persistedDraft = legacyNew && normalizedPermissionBackend && draft.permissionMode && !draft.permissionBackend
      ? { ...draft, permissionBackend: normalizedPermissionBackend }
      : draft;
    drafts.set(id, persistedDraft.text);
    skillDrafts.set(id, Array.isArray(persistedDraft.skills) ? persistedDraft.skills.map(skill => ({ ...skill })) : []);
    if (Array.isArray(persistedDraft.fileMentions) && persistedDraft.fileMentions.length) {
      const validFiles = persistedDraft.fileMentions
        .map(entry => {
          const normalized = normalizeFileMentionEntry(entry, persistedDraft.text.length);
          if (normalized && Number.isFinite(entry?._order)) normalized._order = entry._order;
          return normalized;
        })
        .filter(Boolean)
        .slice(0, MAX_FILE_MENTIONS);
      if (validFiles.length) fileMentionDrafts.set(id, validFiles);
    }
    if (Array.isArray(persistedDraft.inlineQuotes) && persistedDraft.inlineQuotes.length) {
      const validInlineQuotes = persistedDraft.inlineQuotes
        .map(entry => {
          const normalized = normalizeInlineQuoteEntry(entry, persistedDraft.text.length);
          if (normalized && Number.isFinite(entry?._order)) normalized._order = entry._order;
          return normalized;
        })
        .filter(Boolean)
        .slice(0, MAX_INLINE_QUOTES);
      if (validInlineQuotes.length) inlineQuoteDrafts.set(id, validInlineQuotes);
    }
    if (id !== savedId) {
      legacyCleanupTasks.push(async () => {
        if (currentGeneration !== recoveryGeneration || privateInputScope(session) !== scope) return;
        // 仅当内存草稿尚未被用户新输入改写时写回 `$new`，避免覆盖迁移期间的新输入。
        if (drafts.get(id) === persistedDraft.text) {
          await recoveryStore.put(scope, [{ kind: "draft", id, value: persistedDraft }]);
        }
        if (currentGeneration !== recoveryGeneration || privateInputScope(session) !== scope) return;
        await recoveryStore.remove(scope, "draft", savedId);
      });
    }
    attachmentDrafts.set(id, persistedDraft.attachments);
    if (typeof quoteDrafts !== "undefined" && Array.isArray(persistedDraft.quotes) && persistedDraft.quotes.length) {
      const validQuotes = persistedDraft.quotes
        .map(entry => (typeof normalizeQuoteInput === "function" ? normalizeQuoteInput(entry) : entry))
        .filter(Boolean);
      if (validQuotes.length) quoteDrafts.set(id, validQuotes);
    }
    if (persistedDraft.goalMode) goalDrafts.set(id, persistedDraft.goalMode);
    if (Number.isSafeInteger(persistedDraft.scheduledAtMs) && persistedDraft.scheduledAtMs > 0)
      scheduledAtDrafts.set(id, persistedDraft.scheduledAtMs);
    const hasVisibleDraftContent = Boolean(
      persistedDraft.text || persistedDraft.skills.length || fileMentionDrafts.has(id) || inlineQuoteDrafts.has(id)
      || persistedDraft.attachments.length || (typeof quoteDrafts !== "undefined" && quoteDrafts.has(id))
      || persistedDraft.goalMode || scheduledAtDrafts.has(id)
    );
    if (hasVisibleDraftContent && typeof persistedDraft.scheduledMessage?.withdrawalId === "string") {
      scheduledMessageDrafts.set(id, persistedDraft.scheduledMessage);
    }
    if (hasVisibleDraftContent && typeof queueAnchorDrafts !== "undefined") {
      const normalizedAnchors = typeof normalizeQueueInsertBeforeIds === "function"
        ? normalizeQueueInsertBeforeIds(persistedDraft.queueInsertBeforeIds)
        : null;
      if (normalizedAnchors) queueAnchorDrafts.set(id, normalizedAnchors);
    }
    if (isNewDraftKey(id) && normalizedPermissionBackend && typeof persistedDraft.permissionMode === "string"
        && permissionModeKnown(normalizedPermissionBackend, persistedDraft.permissionMode)) {
      draftPermissionChoices.set(id, persistedDraft.permissionMode);
      draftPermissionBackends.set(id, normalizedPermissionBackend);
    }
  }
  if (legacyCleanupTasks.length) {
    void (async () => {
      for (const task of legacyCleanupTasks) {
        try { await task(); } catch {}
      }
    })();
  }
  for (const { id, value: record } of savedFailures) {
    if (record.deviceId !== value.device.id || record.recoveryScope !== scope) continue;
    if (record.recoveryReason === "queue-edit-ended") {
      // 用户已明确移除“排队消息已在其他操作中完成”提示，启动恢复时顺手清理历史遗留记录。
      void recoveryStore.remove(scope, "failed", id).catch(() => {});
      continue;
    }
    failedInputRecoveries.set(id, record);
  }
}
export async function recoverFailedInput(record) {
  if (!ordinaryInputRecord(record) || record.deviceId !== session?.device.id
      || record.recoveryScope && record.recoveryScope !== privateInputScope(session)) return;
  if (record.recoveryRef && !record.draft) throw new Error("本地草稿暂时无法读取，原回执已保留。请恢复存储后再核对，勿重新发送。");
  const scope = recoveryScope || privateInputScope(session), generation = recoveryGeneration;
  const key = record.payload.threadId || newDraftKey(record.payload.projectId, record.payload.backend, record.payload.instanceId);
  const fallbackText = typeof record.payload?.composerDraft?.text === "string"
    ? record.payload.composerDraft.text : (record.payload.prompt || "");
  const fallbackFileMentions = Array.isArray(record.payload?.composerDraft?.fileMentions)
    ? record.payload.composerDraft.fileMentions
      .map(entry => {
        const normalized = normalizeFileMentionEntry(entry, fallbackText.length);
        if (normalized && Number.isFinite(entry?._order)) normalized._order = entry._order;
        return normalized;
      })
      .filter(Boolean)
      .slice(0, MAX_FILE_MENTIONS)
    : [];
  const fallbackInlineQuotes = Array.isArray(record.payload?.composerDraft?.inlineQuotes)
    ? record.payload.composerDraft.inlineQuotes
      .map(entry => {
        const normalized = normalizeInlineQuoteEntry(entry, fallbackText.length);
        if (normalized && Number.isFinite(entry?._order)) normalized._order = entry._order;
        return normalized;
      })
      .filter(Boolean)
      .slice(0, MAX_INLINE_QUOTES)
    : [];
  const fallbackTopQuotes = Array.isArray(record.payload?.composerDraft?.quotes)
    ? record.payload.composerDraft.quotes.map(entry => ({ ...entry }))
    : splitQuotesByPlacement(Array.isArray(record.payload?.quotes) ? record.payload.quotes : []).topQuotes.map(entry => ({ ...entry }));
  const fallbackQueueInsertBeforeIds = typeof normalizeQueueInsertBeforeIds === "function"
    ? normalizeQueueInsertBeforeIds(record.payload?.queueInsertBeforeIds)
    : null;
  const draft = record.draft || {
    text: fallbackText,
    skills: (record.payload.skills || []).map(skill => ({ ...skill })),
    fileMentions: fallbackFileMentions,
    inlineQuotes: fallbackInlineQuotes,
    attachments: [...(record.payload.images || []).map(image => ({ ...image, kind: image.staged ? "staged-image" : "inline" })),
      ...(record.payload.files || [])],
    quotes: fallbackTopQuotes,
    goalMode: null,
    ...(fallbackQueueInsertBeforeIds ? { queueInsertBeforeIds: fallbackQueueInsertBeforeIds } : {}) };
  const recovery = { ...record, draft, recoveryScope: scope };
  try { await recoveryStore.put(scope, [{ kind: "failed", id: record.id, value: recovery }]); }
  catch (error) {
    if (!smallInputStorageRecord(recovery)) throw new Error(recoveryStorageMessage(error));
    recovery.sessionRecovery = true;
    failedInputRecoveries.set(record.id, recovery);
    try { persistSmallInputRecoveries(); }
    catch (storageError) { throw new Error(recoveryStorageMessage(storageError)); }
  }
  if (generation !== recoveryGeneration || record.deviceId !== session?.device.id) return;
  failedInputRecoveries.set(record.id, recovery);
  // 拥有该草稿的面板接收之前，绝不先写全局草稿或 IDB：先向所有绑定该 key 的面板（含主面板与侧边面板）做干跑仲裁，
  // 任一面板正在读取附件、处于编辑态或存在非空非匹配草稿时直接拒收，仅通知面板展示失败恢复横幅。
  const mainPane = typeof getMainConversationPane === "function" ? getMainConversationPane() : null;
  const sidePanes = typeof getConversationPanesForThread === "function" ? getConversationPanesForThread(key) : [];
  const mainOwnsKey = Boolean(mainPane && !mainPane.disposed && (mainPane.draftKey?.() || draftKey()) === key);
  const owningPanes = [
    ...(mainOwnsKey && !sidePanes.includes(mainPane) ? [mainPane] : []),
    ...sidePanes
  ];
  const isCurrent = draftKey() === key && !editingQueuedMessage && !editingMessage;
  if (isCurrent && (getMainPaneAttachments()?.isLoading?.() === true)) {
    for (const pane of owningPanes) pane.handleReceiptChanged?.();
    return;
  }
  const existing = isCurrent ? snapshotDraft() : storedDraft(key);
  if (!inputDraftEmpty(existing) && !matchingDraft(existing, record.payload)) {
    for (const pane of owningPanes) pane.handleReceiptChanged?.();
    return;
  }
  if (owningPanes.some(pane => pane.restoreDraftFromRecovery?.(record.payload, { dryRun: true }) === false)) {
    for (const pane of owningPanes) pane.handleReceiptChanged?.();
    return;
  }
  if (record.action === "create" && !draft.permissionMode && typeof record.payload.permissionMode === "string") {
    draft.permissionMode = record.payload.permissionMode;
    if (typeof record.payload.backend === "string") draft.permissionBackend = record.payload.backend;
  }
  storeDraft(key, draft);
  let skippedByPane = false;
  if (owningPanes.length) {
    for (const pane of owningPanes) {
      if (pane.restoreDraftFromRecovery?.(record.payload) === false) skippedByPane = true;
    }
  } else if (isCurrent) {
    restoreDraft(key); resizeComposerInput();
  }
  if (skippedByPane || recovery.sessionRecovery) {
    for (const pane of owningPanes) pane.handleReceiptChanged?.();
    return;
  }
  await persistInputDraft(key);
  await recoveryStore.remove(scope, "failed", record.id);
  if (scope === recoveryScope) failedInputRecoveries.delete(record.id);
  for (const pane of owningPanes) pane.handleReceiptChanged?.();
}
export function restoreDraft(key) {
  const composer = typeof getMainPaneComposer === "function" ? getMainPaneComposer() : null;
  if (composer && typeof composer.restoreDraft === "function") {
    composer.restoreDraft(key);
    return;
  }
  const promptEl = getMainPaneRef("prompt");
  if (promptEl) promptEl.value = drafts.get(key) || "";
  setSelectedSkills((skillDrafts.get(key) || []).map(skill => ({ ...skill })));
  if (typeof getMainPaneComposer === "function") {
    getMainPaneComposer()?.setSelectedFileMentions?.((fileMentionDrafts.get(key) || []).map(item => ({ ...item })));
    getMainPaneComposer()?.setSelectedInlineQuotes?.((inlineQuoteDrafts.get(key) || []).map(item => ({ ...item })));
  }
  setSelectedGoal(goalDrafts.get(key) || null);
  setSelectedScheduledAt(scheduledAtDrafts.get(key) || null);
  const scheduled = scheduledMessageDrafts.get(key);
  if (scheduled) {
    // 定时任务回填后沿用原模型/深度，重开草稿也不能悄悄换成当前会话的其他设置。
    setSelectedModel(scheduled.model || "");
    setSelectedEffort(scheduled.reasoningEffort || "");
  }
  getMainPaneAttachments()?.setAttachments?.(attachmentDrafts.get(key) || []);
  if (typeof getMainPaneComposer === "function" && typeof quoteDrafts !== "undefined") {
    getMainPaneComposer()?.setQuotes?.(quoteDrafts.get(key) || [], { remember: false });
  }
  renderSelectedSkills(null, { resetHistory: true });
}
export function restoreQueuedMessageEdit({ preserveModelVersion = false, pane = null } = {}) {
  const isSidePane = Boolean(pane && !pane.primaryMain);
  const threadId = isSidePane ? (pane.threadId || "") : readMainSessionState().selectedId;
  const edit = threadId ? queuedEdits.get(threadId) : null;
  const active = edit?.deviceId === session?.device.id ? edit : null;
  if (isSidePane) setPaneEditingQueuedMessage(pane, active);
  else setEditingQueuedMessage(active);
  if (!active) return;
  // 连续压栈处于 starting 时，edit.backup 为避免 O(N^2) 膨胀不再重复拷贝前项附件，直接从 previousEdit 回显。
  const display = active.state === "editing" ? active : active.previousEdit || active.backup;
  const activeEdit = active.state === "editing" ? active : active.previousEdit;
  if (isSidePane) {
    const composer = pane.composer;
    const promptEl = composer?.refs?.prompt;
    if (!composer || !promptEl) return;
    const nextSkills = (display?.skills || []).map(skill => ({ ...skill }));
    const nextFileMentions = (display?.fileMentions || []).map(item => ({ ...item }));
    const nextInlineQuotes = (display?.inlineQuotes || []).map(item => ({ ...item }));
    const nextGoal = active.state === "editing" || active.previousEdit ? null : active.backup.goalMode || null;
    const nextScheduledAt = active.state === "editing" || active.previousEdit ? null : active.backup.scheduledAtMs || null;
    composer.state.selectedSkills = nextSkills;
    composer.state.selectedFileMentions = nextFileMentions;
    composer.state.selectedInlineQuotes = nextInlineQuotes;
    composer.state.selectedGoal = nextGoal;
    composer.state.selectedScheduledAt = nextScheduledAt;
    if (!preserveModelVersion || active.modelChoiceVersion == null) {
      active.modelChoiceVersion = composer.state.modelChoiceVersion;
    }
    writePromptContent(promptEl, display?.text || "", nextSkills, !!nextGoal, nextScheduledAt, {
      fileMentions: nextFileMentions,
      inlineQuotes: nextInlineQuotes,
      resetHistory: true
    });
    composer.attachments?.setAttachments?.(display?.attachments || [], {
      readOnly: !!activeEdit && activeEdit.imageEditing !== true,
      removableRemote: !!activeEdit && activeEdit.imageRemoval === true
    });
    composer.setQuotes?.(Array.isArray(display?.quotes) ? display.quotes : [], { remember: false });
    promptEl.editHistory?.reset?.();
    resizeEditorInput(promptEl);
    return;
  }
  const promptEl = getMainPaneRef("prompt");
  if (promptEl) promptEl.value = display?.text || "";
  setSelectedSkills((display?.skills || []).map(skill => ({ ...skill })));
  if (typeof getMainPaneComposer === "function") {
    getMainPaneComposer()?.setSelectedFileMentions?.((display?.fileMentions || []).map(item => ({ ...item })));
    getMainPaneComposer()?.setSelectedInlineQuotes?.((display?.inlineQuotes || []).map(item => ({ ...item })));
  }
  setSelectedGoal(active.state === "editing" || active.previousEdit ? null : active.backup.goalMode || null);
  setSelectedScheduledAt(active.state === "editing" || active.previousEdit ? null : active.backup.scheduledAtMs || null);
  // 模型选择属于后续发送，不存入队列消息；每次恢复编辑时记录当前选择版本，结束编辑不能覆盖后来选择。
  // 从连续编辑栈弹出上一条编辑时保留其原版本标记，以便此前若在编辑中换过模型仍不被旧值覆盖。
  if (!preserveModelVersion || active.modelChoiceVersion == null) active.modelChoiceVersion = readMainComposerState().modelChoiceVersion;
  getMainPaneAttachments()?.setAttachments?.(display?.attachments || [],
    { readOnly: !!activeEdit && activeEdit.imageEditing !== true,
      removableRemote: !!activeEdit && activeEdit.imageRemoval === true });
  if (typeof getMainPaneComposer === "function") {
    getMainPaneComposer()?.setQuotes?.(Array.isArray(display?.quotes) ? display.quotes : [], { remember: false });
  }
  renderSelectedSkills(null, { resetHistory: true });
}
export function clearSubmittedDraft(payload, current = true) {
  const choice = submittedDrafts.get(payload)?.modelChoice;
  const composerState = readMainComposerState();
  // 用户要求拒绝原生模型切换后显示原模型；送达后交给原生设置状态展示，不保留已提交的本地覆盖值。
  // 菜单后来做出的新选择有独立版本，迟到回执不能清掉新草稿的模型或等级。
  // 架构收敛（OPT-003 方案 B / R3-2）：复用 composer-rules.js 单一权威判定函数，且向下游明确传递 allowModelReset: false 避免重复清理。
  if (current && shouldResetComposerModelChoice(payload, choice, {
    allowModelReset: true,
    currentVersion: composerState.modelChoiceVersion,
    backend: isClaude() ? "claude" : isAntigravity() ? "antigravity" : ""
  })) {
    if (composerState.selectedModel === choice.model) setSelectedModel("");
    if (composerState.selectedEffort === choice.effort) setSelectedEffort("");
  }
  const key = payload.threadId || newDraftKey(payload.projectId, payload.backend, payload.instanceId);
  for (const [id, record] of failedInputRecoveries) {
    const recoveryKey = record.payload.threadId || newDraftKey(record.payload.projectId, record.payload.backend, record.payload.instanceId);
    if (recoveryKey !== key || !matchingDraft(record.draft, payload)) continue;
    failedInputRecoveries.delete(id);
    if (!record.sessionRecovery && recoveryScope) void recoveryStore.remove(recoveryScope, "failed", id).catch(() => {});
  }
  try { persistSmallInputRecoveries(); } catch {}
  if (current && getMainPaneAttachments()?.isLoading?.() === true) return;
  // 新建会话清理前先固定当前编辑器快照；显式权限与撤回定时草稿均属于匹配字段，deleteDraft 会同步删除对应记录。
  const currentDraft = current ? snapshotDraft() : null;
  const sidePanes = payload?.threadId && typeof getConversationPanesForThread === "function"
    ? getConversationPanesForThread(payload.threadId) : [];
  const sideDrafts = new Map(sidePanes.map(pane => [pane, pane?.composer?.draftSnapshot?.() || null]));
  if (matchingDraft(storedDraft(key), payload)) {
    deleteDraft(key);
    if (typeof cancelPromptOptimizationForScope === "function" && typeof promptOptimizationScopeKey === "function") {
      cancelPromptOptimizationForScope(promptOptimizationScopeKey(privateInputScope(session), key, null), {
        notifyServer: true,
        clearOptimized: true
      });
    }
  }
  if (currentDraft && matchingDraft(currentDraft, payload)) {
    const composer = typeof getMainPaneComposer === "function" ? getMainPaneComposer() : null;
    if (composer && typeof composer.clearSubmittedInput === "function") {
      // 主面板模型重置已由本函数顶部统一判定完毕，传递 allowModelReset: false 避免下游重复清理或绕过守卫；
      // 同时透传 deleteDraft 前固定的 currentDraft，防止下游重采样丢失已删除的显式权限/撤回定时草稿字段。
      composer.clearSubmittedInput(payload, { persistDelete: false, allowModelReset: false, currentDraft });
    } else {
      const promptEl = getMainPaneRef("prompt");
      if (promptEl) promptEl.value = "";
      setSelectedSkills([]); setSelectedGoal(null); setSelectedScheduledAt(null);
      getMainPaneAttachments()?.clear?.();
      if (typeof getMainPaneComposer === "function") {
        getMainPaneComposer()?.setSelectedFileMentions?.([]);
        getMainPaneComposer()?.setSelectedInlineQuotes?.([]);
        getMainPaneComposer()?.clearQuotes?.({ remember: false });
      }
      renderSelectedSkills();
    }
  }
  if (payload?.threadId && typeof getConversationPanesForThread === "function") {
    for (const pane of sidePanes) {
      const sideDraft = sideDrafts.get(pane);
      if (sideDraft) pane.clearSubmittedInput?.(payload, { currentDraft: sideDraft });
      else pane.clearSubmittedInput?.(payload);
    }
  }
}
if (typeof registerMessageEditRecovery === "function") {
  registerMessageEditRecovery(recoverFailedInput);
}
