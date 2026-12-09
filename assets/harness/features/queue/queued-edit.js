// 排队消息编辑：开始与结束编辑、恢复未完成的编辑并提交；编辑状态在 queue/state.js，未完成编辑的核对与恢复控件在 queued-edit-recovery.js。

import { attachmentsFromQueuedMessage } from "../../attachments.js";
import { notice } from "../../ui/notice.js";
import { closePopup } from "../../ui/popup.js";
import { applyQueuedSendResult, closeComposerMenus, mutate, updateComposer } from "../../core/actions.js";
import {
  getConversationPanesForThread, getMainConversationPane, getMainPaneAttachments, getMainPaneComposer,
  getMainPaneRef, readMainComposerState, readMainSessionState
} from "../../core/pane-registry.js";
import { busy, connected, session, stopping } from "../../core/state.js";
import { beginReceiptActivity, captureReceiptOwner, receiptActivityForThread, receiptNotice } from "../conversation/receipt-context.js";
import { receiptForPayload } from "../conversation/receipt-registry.js";
import { randomId } from "../../core/util.js";
import { restoreDraft, restoreQueuedMessageEdit } from "../composer/draft-restore.js";
import { sameFileMentionsList } from "../composer/file-mentions.js";
import { composerInputContent, queuedMessageInputDraft } from "../composer/input-content.js";
import {
  inputDraftEmpty, persistQueuedEditDraft, persistQueuedEdits, recoveryGeneration, rememberDraft,
  rememberQueuedMessageEdit, snapshotDraft
} from "../composer/drafts.js";
import { setSelectedEffort, setSelectedModel } from "../composer/options-state.js";
import { cancelPromptOptimizationForScope, promptOptimizationScopeKey } from "../composer/prompt-optimization-state.js";
import {
  focusPromptEditor, requestPromptEndFocus, resizeComposerInput, resizeEditorInput, writePromptContent
} from "../composer/prompt-editor.js";
import { renderSelectedSkills } from "../composer/selected-skills.js";
import { setSelectedSkills } from "../composer/skill-catalog.js";
import { setSelectedScheduledAt } from "../composer/scheduled-state.js";
import { pending, reportMutationError, validQueuedImageSources } from "../conversation/pending-state.js";
import { antigravityUnsupportedGoalControl } from "../goal/composer.js";
import { setSelectedGoal } from "../goal/state.js";
import { editingMessage } from "../messages/message-edit.js";
import { isGoalSlashPrompt, sameInlineQuotesList, sameQuotesList } from "../quotes/model.js";
import { confirmedSendDisplayFor } from "./sent-display.js";
import {
  editingQueuedMessage, editingQueuedPanesForEdit, getPaneEditingQueuedMessage, hasQueuedActionBusyForThread, queueMessageQuotes,
  queueMessageText, queuedActionBusy, queuedEditAttachmentKeys, queuedEditById, queuedEditChain,
  queuedEditContainsMessage, queuedEdits, setEditingQueuedMessage, setPaneEditingQueuedMessage,
  validQueuedMessageEdit
} from "./state.js";
import { backendConnected, isAntigravity, isClaude, privateInputScope, queueCapability, threadReadOnly } from "../session/capabilities.js";
import { activeInstanceId, conversationInstanceId, sessionInstanceEnabled } from "../session/instances.js";
import { threadDeletionLocked } from "../sidebar/deletion-state.js";

const hydratedQueuedEdits = new WeakSet();
export function restoreUnfinishedQueuedMessageEdit(pane = null) {
  const isSide = Boolean(pane && !pane.primaryMain);
  const threadId = isSide ? (pane.threadId || "") : readMainSessionState().selectedId;
  const thread = isSide ? (pane.state?.thread?.id === threadId ? pane.state.thread : null) : readMainSessionState().thread;
  const activeReceipt = isSide
    ? (threadId && typeof receiptForPayload === "function" ? receiptForPayload({ threadId }) : null)
    : pending;
  const activity = isSide && threadId && typeof receiptActivityForThread === "function" ? receiptActivityForThread(threadId) : null;
  const isBusy = isSide ? Boolean(pane.composer?.state?.sending || activity?.busy) : busy;
  const isStopping = isSide ? Boolean(pane.composer?.state?.stopping || activity?.stopping) : stopping;
  const activeEditingMsg = isSide ? null : editingMessage;
  const currentEdit = isSide && typeof getPaneEditingQueuedMessage === "function"
    ? getPaneEditingQueuedMessage(pane) : editingQueuedMessage;
  const paneOnline = isSide && typeof backendConnected === "function" ? backendConnected(thread || threadId) : connected;
  // 用户要求压缩不锁定排队编辑：取回、草稿恢复与再次提交均保持可用，仍保留未知回执及授权保护。
  if (isBusy || activeReceipt || activeEditingMsg || !paneOnline || threadReadOnly(threadId)
      || isStopping || !threadId || thread?.id !== threadId) return false;
  const local = queuedEdits.get(threadId);
  const summary = thread.queuedEdits?.find(edit => edit.state === "editing" && (!local || edit.editId === local.editId)
    && typeof edit.editId === "string" && typeof edit.messageId === "string" && typeof edit.originalText === "string");
  if (!summary) return false;
  if (local && (local.deviceId !== session?.device.id || local.editId !== summary.editId)) return false;
  if (currentEdit && local !== currentEdit) return false;
  if (currentEdit?.state === "editing") {
    if (summary.message && queuedEditNeedsAttachmentHydration(local, summary.message))
      void hydrateQueuedMessageEdit(local, summary.message, pane);
    // 多窗口同设备并发取回时，若服务端出现不在本地编辑栈中的新增 editing 项，不打断当前输入框，安全挂入链底以防隐身丢失。
    const chain = typeof queuedEditChain === "function" ? queuedEditChain(local) : [local];
    const known = new Set(chain.map(item => item.editId));
    const extras = (thread.queuedEdits || [])
      .filter(item => item.state === "editing" && typeof item.editId === "string" && !known.has(item.editId)
        && typeof item.messageId === "string" && typeof item.originalText === "string")
      .sort((left, right) => (Number(left.createdAt) || 0) - (Number(right.createdAt) || 0)
        || String(left.editId).localeCompare(String(right.editId)));
    if (extras.length && chain.length < 32) {
      let tail = chain[chain.length - 1], count = chain.length;
      const baseBackup = tail.backup || { text: "", skills: [], attachments: [], goalMode: null };
      for (const item of extras) {
        if (count >= 32) break;
        const initialText = item.originalText || "";
        const node = {
          threadId, editId: item.editId, deviceId: session.device.id, state: "editing",
          message: { id: item.messageId }, originalText: initialText, text: initialText,
          initialText, initialSkills: [], initialFileMentions: [], initialInlineQuotes: [], initialAttachmentKeys: [], initialQuotes: [],
          attachments: [], quotes: [], originalImageSources: [], imageRemoval: false,
          backup: baseBackup, previousEdit: null,
          model: tail.model || "", effort: tail.effort || "", modelChoiceVersion: tail.modelChoiceVersion,
          skills: [], fileMentions: [], inlineQuotes: [], completeInput: false
        };
        tail.previousEdit = node;
        tail = node;
        ++count;
      }
      persistQueuedEdits(false, threadId);
    }
    return false;
  }
  const prompt = isSide ? pane.composer?.refs?.prompt : getMainPaneRef("prompt");
  const promptFocused = !!prompt && typeof document !== "undefined" && document.activeElement === prompt;
  const refocusRestoredPrompt = () => {
    // PC 端切到无本地草稿的会话时会先自动聚焦编辑区，若随后异步恢复服务端未完成排队编辑，
    // replaceChildren 会清除原选区；原焦点仍在编辑区时重新请求末尾定位（附件补全期间挂起待解锁），不抢其他控件焦点。
    if (!promptFocused) return;
    if (isSide) focusPromptEditor(prompt, { intent: "passive-restore", selectEnd: true });
    else if (typeof requestPromptEndFocus === "function") requestPromptEndFocus();
  };
  if (local?.state === "starting" && currentEdit === local) {
    // 本地停在取回中、服务端已确认同一编辑时只补齐状态；存在任何待确认回执时仍不能走到这里。
    local.state = "editing"; persistQueuedEdits(false, threadId); restoreQueuedMessageEdit({ pane });
    if (summary.message && queuedEditNeedsAttachmentHydration(local, summary.message))
      void hydrateQueuedMessageEdit(local, summary.message, pane);
    refocusRestoredPrompt();
    return true;
  }
  const currentDraft = isSide ? pane.composer?.draftSnapshot?.() : snapshotDraft();
  const isBackupDraft = local && JSON.stringify({
    text: currentDraft.text, skills: currentDraft.skills, fileMentions: currentDraft.fileMentions || [],
    inlineQuotes: currentDraft.inlineQuotes || [],
    attachments: currentDraft.attachments,
    quotes: currentDraft.quotes || [], goalMode: currentDraft.goalMode
  }) === JSON.stringify({
    text: local.backup?.text || "", skills: local.backup?.skills || [],
    fileMentions: local.backup?.fileMentions || [],
    inlineQuotes: local.backup?.inlineQuotes || [],
    attachments: local.backup?.attachments || [], quotes: local.backup?.quotes || [],
    goalMode: local.backup?.goalMode || null
  });
  if (!inputDraftEmpty(currentDraft) && !isBackupDraft) return false;
  if (local) {
    restoreQueuedMessageEdit({ pane });
    if (summary.message && queuedEditNeedsAttachmentHydration(local, summary.message))
      void hydrateQueuedMessageEdit(local, summary.message, pane);
    refocusRestoredPrompt();
    return true;
  }
  // 用户要求未完成的编辑直接回到输入框，不再显示“继续编辑”引导。
  // 只恢复已确认 editing 的本地视图，不重新取出、取消或发送；已有普通草稿和待确认回执优先保留。
  // 多条并发取回恢复时按原创建时间顺序建栈，最近取回的一条回到输入框，其余留在 previousEdit 链中。
  const summaries = (thread.queuedEdits || [])
    .filter(edit => edit.state === "editing" && typeof edit.editId === "string"
      && typeof edit.messageId === "string" && typeof edit.originalText === "string")
    .sort((left, right) => (Number(left.createdAt) || 0) - (Number(right.createdAt) || 0)
      || String(left.editId).localeCompare(String(right.editId)));
  if (isSide) pane.composer?.rememberDraft?.();
  else rememberDraft();
  const baseBackup = isSide ? pane.composer?.draftSnapshot?.() : snapshotDraft();
  let head = null;
  const composerState = isSide ? pane.composer?.state : readMainComposerState();
  for (const item of summaries.slice(-32)) {
    const initialText = item.originalText || "";
    const node = {
      threadId, editId: item.editId, deviceId: session.device.id, state: "editing",
      message: { id: item.messageId }, originalText: initialText, text: initialText,
      initialText, initialSkills: [], initialFileMentions: [], initialInlineQuotes: [], initialAttachmentKeys: [], initialQuotes: [],
      attachments: [], quotes: [], originalImageSources: [], imageRemoval: false,
      backup: head ? { text: head.text, skills: [], fileMentions: [], inlineQuotes: [], attachments: [], quotes: [], goalMode: null } : baseBackup,
      previousEdit: head,
      model: composerState?.selectedModel || "", effort: composerState?.selectedEffort || "",
      modelChoiceVersion: composerState?.modelChoiceVersion ?? 0,
      skills: [], fileMentions: [], inlineQuotes: [], completeInput: false
    };
    head = node;
  }
  const edit = head;
  const topSummary = summaries[summaries.length - 1];
  queuedEdits.set(threadId, edit);
  persistQueuedEdits(false, threadId);
  restoreQueuedMessageEdit({ pane });
  if (topSummary?.message) void hydrateQueuedMessageEdit(edit, topSummary.message, pane);
  refocusRestoredPrompt();
  return true;
}
function messageHasRecoverableImages(message) {
  if (Array.isArray(message?.remoteImages) && message.remoteImages.length > 0) return true;
  return Array.isArray(message?.context?.imageAttachments)
    && message.context.imageAttachments.some(image => typeof image?.src === "string" && image.src.startsWith("data:image/"));
}
function queuedEditNeedsAttachmentHydration(edit, message) {
  if (!edit || !message) return false;
  const completeSupported = message.context?.completeInput === true && queueCapability("queuedDraftEditing", edit.threadId);
  if (completeSupported && !edit.completeInput) return true;
  const expectedImages = Array.isArray(message.context?.imageAttachments) ? message.context.imageAttachments.length
    : Array.isArray(message.remoteImages) ? message.remoteImages.length : 0;
  const expectedFiles = Array.isArray(message.context?.fileAttachments) ? message.context.fileAttachments.length : 0;
  const actualImages = (edit.originalImageSources || []).length;
  const actualFiles = (edit.attachments || []).filter(entry => ["remote-file", "remote-folder"].includes(entry?.kind)).length;
  const missingImages = expectedImages > 0 && actualImages < expectedImages;
  const missingFiles = expectedFiles > 0 && actualFiles < expectedFiles;
  if (missingImages && messageHasRecoverableImages(message)
      && (completeSupported || queueCapability("queuedImageRemoval", edit.threadId) || queueCapability("queuedImageEditing", edit.threadId))) {
    return true;
  }
  const expectedQuotes = typeof queueMessageQuotes === "function"
    ? queueMessageQuotes(message).length
    : (Array.isArray(message.context?.quotes) ? message.context.quotes.length
      : Array.isArray(message.context?.composerDraft?.quotes) ? message.context.composerDraft.quotes.length : 0);
  if (expectedQuotes > 0 && !edit.quotesHydrated && !(edit.initialQuotes || []).length) {
    return true;
  }
  // 已完整取回（completeInput && quotesHydrated）后的本地附件缺失代表用户主动移除文件，不再误触发二次 hydrate 覆写草稿。
  if (edit.completeInput === true && edit.quotesHydrated === true) return false;
  return completeSupported && missingFiles
    && (message.context.fileAttachments || []).some(file => file?.source || file?.staged);
}
async function hydrateQueuedMessageEdit(edit, message, pane = null) {
  const isSide = Boolean(pane && !pane.primaryMain);
  const refreshTarget = () => {
    if (isSide) { if (!pane.disposed) pane.composer?.updateComposer?.(); }
    else updateComposer();
  };
  const completeMode = message?.context?.completeInput === true && queueCapability("queuedDraftEditing", edit.threadId, isSide ? pane.state?.thread : undefined);
  if (!completeMode && !queuedEditNeedsAttachmentHydration(edit, message)) return;
  if (hydratedQueuedEdits.has(edit)) return;
  hydratedQueuedEdits.add(edit);
  edit.hydrating = true; refreshTarget();
  try {
    const attachments = await attachmentsFromQueuedMessage(message);
    const matchesCurrent = typeof queuedEditById === "function"
      ? queuedEditById(edit.threadId, edit.editId) === edit
      : queuedEdits.get(edit.threadId) === edit;
    if (!matchesCurrent || edit.deviceId !== session?.device.id) return;
    const sources = attachments.filter(entry => entry.kind === "remote").map(entry => entry.source);
    const expectedImages = Array.isArray(message.context?.imageAttachments) ? message.context.imageAttachments.length
      : Array.isArray(message.remoteImages) ? message.remoteImages.length : 0;
    const expectedFiles = Array.isArray(message.context?.fileAttachments) ? message.context.fileAttachments.length : 0;
    const actualFiles = attachments.filter(entry => ["remote-file", "remote-folder"].includes(entry.kind)).length;
    if (sources.length !== expectedImages || (completeMode && actualFiles !== expectedFiles))
      throw new Error("原排队附件未完整恢复，请重新核对后编辑");
    // 本地已有修改时只补附件能力，不能以服务端原文覆盖用户刚写的内容；
    // 严格剥离 quotes，避免 Object.assign 绕过下方 !edit.quotesHydrated 守卫复活用户已删或改动的引用。
    const originalDraft = queuedMessageInputDraft(message);
    if (completeMode && !(edit.skills || []).length && !(edit.fileMentions || []).length && !(edit.inlineQuotes || []).length) {
      const recovered = edit.text === edit.originalText
        ? originalDraft
        : queuedMessageInputDraft({ ...message, text: edit.text, context: { ...message.context, composerDraft: null } });
      const { quotes: _ignoreQuotes, ...recoveredWithoutQuotes } = recovered;
      Object.assign(edit, recoveredWithoutQuotes);
    }
    // 旧版已允许图片增删时，本地附件列表已经表达用户修改，不能被服务器原附件重新补满。
    if (!(edit.imageEditing || edit.imageRemoval)) edit.attachments = attachments;
    // 无论用户是否已在本地改动，服务端原始基线都须按原消息与附件补齐，避免撤销回原文后仍无法 Ctrl+Z 放回队列。
    edit.initialText = originalDraft.text;
    edit.initialSkills = (originalDraft.skills || []).map(skill => ({
      ...skill,
      _offset: Math.min(originalDraft.text.length, Math.max(0, Number.isFinite(skill._offset) ? skill._offset : 0))
    })).sort((left, right) => (left._offset ?? 0) - (right._offset ?? 0));
    edit.initialFileMentions = (originalDraft.fileMentions || []).map(item => ({
      ...item,
      _offset: Math.min(originalDraft.text.length, Math.max(0, Number.isFinite(item._offset) ? item._offset : 0))
    })).sort((left, right) => (left._offset ?? 0) - (right._offset ?? 0));
    edit.initialInlineQuotes = (originalDraft.inlineQuotes || []).map(item => ({
      ...item,
      _offset: Math.min(originalDraft.text.length, Math.max(0, Number.isFinite(item._offset) ? item._offset : 0))
    })).sort((left, right) => (left._offset ?? 0) - (right._offset ?? 0));
    edit.initialAttachmentKeys = typeof queuedEditAttachmentKeys === "function" ? queuedEditAttachmentKeys(attachments) : [];
    edit.initialQuotes = Array.isArray(originalDraft.quotes) ? originalDraft.quotes.map(entry => ({ ...entry })) : [];
    // 仅在尚未完成过引用补全时才按服务端原引用补齐 edit.quotes，防止用户显式删光引用后被二次 hydrate 复活。
    if (!edit.quotesHydrated && !(edit.quotes || []).length && edit.initialQuotes.length) {
      edit.quotes = edit.initialQuotes.map(entry => ({ ...entry }));
    }
    edit.quotesHydrated = true;
    edit.originalImageSources = sources;
    const threadObj = isSide ? pane.state?.thread : undefined;
    const canRemove = (queueCapability("queuedImageRemoval", edit.threadId, threadObj) || queueCapability("queuedImageEditing", edit.threadId, threadObj))
      && (typeof validQueuedImageSources !== "function" || validQueuedImageSources(sources));
    const canEdit = canRemove && queueCapability("queuedImageEditing", edit.threadId, threadObj);
    edit.imageRemoval = completeMode ? true : canRemove;
    edit.imageEditing = completeMode ? true : canEdit;
    if (completeMode) edit.completeInput = true;
    edit.hydrating = false;
    persistQueuedEdits(false, edit.threadId);
    if (editingQueuedMessage === edit && readMainSessionState().selectedId === edit.threadId) restoreQueuedMessageEdit();
    if (typeof editingQueuedPanesForEdit === "function") {
      for (const sidePane of editingQueuedPanesForEdit(edit)) {
        if (sidePane.threadId === edit.threadId) restoreQueuedMessageEdit({ pane: sidePane });
      }
    }
  } catch (error) {
    // 附件补全瞬时失败时允许后续恢复或弹栈重试，不永久拉黑。
    hydratedQueuedEdits.delete(edit);
    notice(error.message, true);
  }
  finally {
    edit.hydrating = false;
    refreshTarget();
    if (typeof editingQueuedPanesForEdit === "function") {
      for (const sidePane of editingQueuedPanesForEdit(edit)) {
        if (sidePane !== pane && !sidePane.disposed) sidePane.composer?.updateComposer?.();
      }
    }
  }
}
export async function beginQueuedMessageEdit(threadId, message, pane = null) {
  const isSide = Boolean(pane && !pane.primaryMain);
  const messageId = message?.id;
  const activeThreadId = () => (isSide ? (pane.threadId || "") : readMainSessionState().selectedId);
  const activeThread = () => (isSide ? (pane.state?.thread?.id === threadId ? pane.state.thread : null) : readMainSessionState().thread);
  const activeEdit = () => (isSide && typeof getPaneEditingQueuedMessage === "function" ? getPaneEditingQueuedMessage(pane) : editingQueuedMessage);
  const activeReceipt = () => (isSide
    ? (threadId && typeof receiptForPayload === "function" ? receiptForPayload({ threadId }) : null)
    : pending);
  const isPaneBusy = () => (isSide
    ? Boolean(pane.composer?.state?.sending || (threadId && typeof receiptActivityForThread === "function" && receiptActivityForThread(threadId)?.busy))
    : busy);
  const isPaneStopping = () => (isSide
    ? Boolean(pane.composer?.state?.stopping || (threadId && typeof receiptActivityForThread === "function" && receiptActivityForThread(threadId)?.stopping))
    : stopping);
  const activeEditingMsg = () => (isSide ? null : editingMessage);
  const promptEl = () => (isSide ? pane.composer?.refs?.prompt : getMainPaneRef("prompt"));
  const refreshPane = () => {
    if (isSide) { if (!pane.disposed) pane.composer?.updateComposer?.(); }
    else updateComposer();
  };
  const threadQueuedBusy = () => (typeof hasQueuedActionBusyForThread === "function"
    ? hasQueuedActionBusyForThread(threadId)
    : queuedActionBusy.size > 0);
  const paneOnline = () => (isSide && typeof backendConnected === "function" ? backendConnected(activeThread() || threadId) : connected);
  if (!threadId || !messageId || activeThreadId() !== threadId || activeThread()?.id !== threadId
      || typeof message.clientUserMessageId !== "string" || !Number.isFinite(message.createdAt)
      || threadReadOnly(threadId) || !paneOnline() || isPaneBusy() || isPaneStopping() || activeReceipt()
      || threadQueuedBusy()) return;
  // 用户要求参考 Codex App：编辑某条排队消息时仍允许直接编辑其他排队消息，
  // 仅在历史消息编辑中、取回进行中、附件补全中或目标消息已在编辑栈中时拦截。
  const currentEdit = activeEdit();
  if (activeEditingMsg() || currentEdit?.state === "starting" || currentEdit?.hydrating
      || (typeof queuedEditContainsMessage === "function" && queuedEditContainsMessage(currentEdit, messageId))) {
    focusPromptEditor(promptEl(), { intent: "user-edit" });
    return;
  }
  const priorEdit = currentEdit?.threadId === threadId && currentEdit.state === "editing"
    ? currentEdit : null;
  if (priorEdit && typeof queuedEditChain === "function" && queuedEditChain(priorEdit).length >= 32) {
    notice("同时编辑的排队消息数量已达上限，请先发送或撤销当前编辑", true);
    focusPromptEditor(promptEl(), { intent: "user-edit" });
    return;
  }
  if (priorEdit) rememberQueuedMessageEdit(false, pane);
  const version = isSide ? pane.bindingEpoch : readMainSessionState().selectionVersion;
  const deviceId = session?.device?.id;
  const generation = typeof recoveryGeneration !== "undefined" ? recoveryGeneration : null;
  let attachments;
  const owner = captureReceiptOwner({ threadId }), finishActivity = beginReceiptActivity(owner.payload); refreshPane();
  try { attachments = await attachmentsFromQueuedMessage(message); }
  catch (error) { receiptNotice(owner, error.message || "无法读取排队消息的图片，请刷新后重试", true); return; }
  finally { finishActivity(); refreshPane(); }
  const currentVersion = isSide ? pane.bindingEpoch : readMainSessionState().selectionVersion;
  if ((isSide && pane.disposed) || currentVersion !== version || activeThreadId() !== threadId || activeThread()?.id !== threadId
      || session?.device?.id !== deviceId
      || (generation !== null && typeof recoveryGeneration !== "undefined" && recoveryGeneration !== generation)
      || activeEditingMsg() || activeEdit() !== priorEdit || isPaneBusy() || isPaneStopping() || activeReceipt() || threadQueuedBusy()
      || !paneOnline() || threadReadOnly(threadId)) return;
  if (priorEdit) rememberQueuedMessageEdit(false, pane);
  else if (isSide) pane.composer?.rememberDraft?.();
  else rememberDraft();
  const threadObj = activeThread();
  const originalImageSources = attachments.filter(attachment => attachment.kind === "remote").map(attachment => attachment.source);
  const imageCount = Array.isArray(message.context?.imageAttachments) ? message.context.imageAttachments.length
    : Array.isArray(message.remoteImages) ? message.remoteImages.length : 0;
  const imageRemoval = (queueCapability("queuedImageRemoval", threadId, threadObj) || queueCapability("queuedImageEditing", threadId, threadObj))
    && originalImageSources.length === imageCount
    && validQueuedImageSources(originalImageSources);
  const imageEditing = imageRemoval && queueCapability("queuedImageEditing", threadId, threadObj);
  if (message.context?.completeInput === true && queueCapability("queuedDraftEditing", threadId, threadObj)
      && attachments.filter(entry => ["remote-file", "remote-folder"].includes(entry.kind)).length
        !== (message.context.fileAttachments || []).length) {
    notice("原排队文件未完整恢复，尚未取回；请重新核对后编辑。", true); return;
  }
  const initialDraft = queuedMessageInputDraft(message);
  // 压栈时不再把 priorEdit 的完整附件/Skill 重复复制到 backup，避免嵌套链导致 sessionStorage O(N^2) 膨胀；
  // starting 态回显由 restoreQueuedMessageEdit 直接读取 previousEdit。
  const backup = priorEdit
    ? { text: priorEdit.text, skills: [], fileMentions: [], inlineQuotes: [], attachments: [], quotes: [], goalMode: null }
    : (isSide ? pane.composer?.draftSnapshot?.() : snapshotDraft());
  const composerState = isSide ? pane.composer?.state : readMainComposerState();
  const edit = {
    threadId, editId: randomId(), deviceId: session.device.id, state: "starting",
    message: { id: message.id, clientUserMessageId: message.clientUserMessageId, createdAt: message.createdAt },
    originalText: queueMessageText(message), ...initialDraft,
    initialText: initialDraft.text,
    initialSkills: (initialDraft.skills || []).map(skill => ({
      ...skill,
      _offset: Math.min(initialDraft.text.length, Math.max(0, Number.isFinite(skill._offset) ? skill._offset : 0))
    })).sort((left, right) => (left._offset ?? 0) - (right._offset ?? 0)),
    initialFileMentions: (initialDraft.fileMentions || []).map(item => ({
      ...item,
      _offset: Math.min(initialDraft.text.length, Math.max(0, Number.isFinite(item._offset) ? item._offset : 0))
    })).sort((left, right) => (left._offset ?? 0) - (right._offset ?? 0)),
    initialInlineQuotes: (initialDraft.inlineQuotes || []).map(item => ({
      ...item,
      _offset: Math.min(initialDraft.text.length, Math.max(0, Number.isFinite(item._offset) ? item._offset : 0))
    })).sort((left, right) => (left._offset ?? 0) - (right._offset ?? 0)),
    initialAttachmentKeys: typeof queuedEditAttachmentKeys === "function" ? queuedEditAttachmentKeys(attachments) : [],
    initialQuotes: (initialDraft.quotes || []).map(entry => ({ ...entry })),
    quotesHydrated: true,
    completeInput: message.context?.completeInput === true && queueCapability("queuedDraftEditing", threadId, threadObj),
    attachments, originalImageSources, imageRemoval, imageEditing,
    backup, previousEdit: priorEdit,
    model: priorEdit ? (priorEdit.model || "") : (composerState?.selectedModel || ""),
    effort: priorEdit ? (priorEdit.effort || "") : (composerState?.selectedEffort || ""),
    // 连续编辑继承首次离开普通草稿时的模型版本，确保编辑 A 期间用户新选的模型不被切到 B 时清空或覆盖。
    modelChoiceVersion: priorEdit ? priorEdit.modelChoiceVersion : (composerState?.modelChoiceVersion ?? 0)
  };
  queuedEdits.set(threadId, edit);
  try { persistQueuedEdits(true, threadId); }
  catch (error) {
    if (priorEdit) queuedEdits.set(threadId, priorEdit);
    else queuedEdits.delete(threadId);
    notice(error.message, true); return;
  }
  // 新栈顶已包含 previousEdit 全量状态，清理旧栈顶在 IndexedDB 中的独立冗余副本。
  if (priorEdit && typeof persistQueuedEditDraft === "function")
    void persistQueuedEditDraft(priorEdit, true).catch(() => {});
  if (isSide) setPaneEditingQueuedMessage(pane, edit);
  else setEditingQueuedMessage(edit);
  closePopup();
  if (isSide) pane.composer?.closeMenus?.();
  else closeComposerMenus();
  await requestQueuedMessageEdit(edit, pane);
}
async function requestQueuedMessageEdit(edit, pane = null) {
  if (!edit || edit.state !== "starting" || edit.deviceId !== session?.device.id) return;
  const isSide = Boolean(pane && !pane.primaryMain);
  const payload = {
    threadId: edit.threadId, messageId: edit.message.id, editId: edit.editId, originalText: edit.originalText,
    clientUserMessageId: edit.message.clientUserMessageId, createdAt: edit.message.createdAt,
    ...(edit.imageRemoval ? { expectedImageSources: edit.originalImageSources } : {})
  };
  const activeReceipt = isSide
    ? (edit.threadId && typeof receiptForPayload === "function" ? receiptForPayload({ threadId: edit.threadId }) : null)
    : pending;
  const activity = isSide && edit.threadId && typeof receiptActivityForThread === "function" ? receiptActivityForThread(edit.threadId) : null;
  const isBusy = isSide ? Boolean(pane.composer?.state?.sending || activity?.busy) : busy;
  const isStopping = isSide ? Boolean(pane.composer?.state?.stopping || activity?.stopping) : stopping;
  const refreshPane = () => {
    if (isSide) { if (!pane.disposed) pane.composer?.updateComposer?.(); }
    else updateComposer();
  };
  const paneOnline = isSide && typeof backendConnected === "function" ? backendConnected(edit.threadId) : connected;
  if (isBusy || isStopping || activeReceipt || !paneOnline || threadReadOnly(edit.threadId)) {
    if (!receiptForPayload(payload)) finishQueuedMessageEdit(edit);
    refreshPane();
    return;
  }
  const readVersion = isSide ? (pane.state?.queueVersion ?? 0) : readMainSessionState().queueVersion;
  const owner = captureReceiptOwner(payload), finishActivity = beginReceiptActivity(payload); refreshPane();
  try {
    const result = await mutate("beginQueuedEdit", payload, { reliable: true });
    completeQueuedEditAction("beginQueuedEdit", payload, result, readVersion, pane);
  } catch (error) {
    if (!receiptForPayload(payload)) finishQueuedMessageEdit(edit);
    reportMutationError(error, owner);
  } finally { finishActivity(); refreshPane(); }
  const currentEdit = isSide && typeof getPaneEditingQueuedMessage === "function" ? getPaneEditingQueuedMessage(pane) : editingQueuedMessage;
  if (currentEdit === edit && edit.state === "editing") {
    const promptEl = isSide ? pane.composer?.refs?.prompt : getMainPaneRef("prompt");
    focusPromptEditor(promptEl, { intent: "user-edit", selectEnd: true });
    if (isSide) resizeEditorInput(promptEl, { followEnd: true });
    else if (typeof resizeComposerInput === "function") resizeComposerInput({ followEnd: true });
  }
}
export function finishQueuedMessageEdit(edit) {
  if (!edit) return;
  const head = queuedEdits.get(edit.threadId);
  const isHead = head === edit;
  let parent = null;
  if (!isHead) {
    for (let node = head, steps = 0; node && steps < 32; node = node.previousEdit, ++steps) {
      if (node.previousEdit === edit) { parent = node; break; }
    }
    if (!parent) return;
  }
  const previous = edit.previousEdit
    && (typeof validQueuedMessageEdit !== "function" || validQueuedMessageEdit(edit.previousEdit))
    ? edit.previousEdit : null;
  const sidePanes = typeof editingQueuedPanesForEdit === "function" ? editingQueuedPanesForEdit(edit) : [];
  if (isHead) {
    if (previous) {
      if (editingQueuedMessage === edit && edit.modelChoiceVersion != null && edit.modelChoiceVersion !== readMainComposerState().modelChoiceVersion)
        previous.modelChoiceVersion = -1;
      for (const sidePane of sidePanes) {
        if (edit.modelChoiceVersion != null && edit.modelChoiceVersion !== sidePane.composer?.state?.modelChoiceVersion)
          previous.modelChoiceVersion = -1;
      }
      queuedEdits.set(edit.threadId, previous);
    } else queuedEdits.delete(edit.threadId);
  } else {
    parent.previousEdit = previous;
  }
  if (typeof session !== "undefined" && edit.deviceId === session?.device?.id
      && typeof cancelPromptOptimizationForScope === "function"
      && typeof promptOptimizationScopeKey === "function") {
    cancelPromptOptimizationForScope(promptOptimizationScopeKey(privateInputScope(session), edit.threadId, edit.editId), {
      notifyServer: true,
      clearOptimized: true
    });
  }
  // 用户明确要求移除“排队消息已在其他操作中完成”冲突恢复提示，结束编辑后直接移除对应编辑恢复记录。
  void persistQueuedEditDraft(edit, true).catch(error => notice(error.message, true));
  if (readMainSessionState().selectedId === edit.threadId && readMainSessionState().thread?.id === edit.threadId) {
    getMainConversationPane()?.removeQueuedEditFromState?.(edit.editId, { threadId: edit.threadId });
  }
  if (typeof getConversationPanesForThread === "function") {
    for (const targetPane of getConversationPanesForThread(edit.threadId)) {
      if (!targetPane?.primaryMain) targetPane.removeQueuedEditFromState?.(edit.editId, { threadId: edit.threadId });
    }
  }
  // 取回前的普通草稿已经单独保存；结束编辑不能把旧 backup 回写覆盖其他窗口的新稿。
  persistQueuedEdits(false, edit.threadId);
  if (edit.threadId !== readMainSessionState().selectedId) {
    const remaining = queuedEdits.get(edit.threadId);
    if (remaining && typeof persistQueuedEditDraft === "function")
      void persistQueuedEditDraft(remaining).catch(() => {});
  }
  if (editingQueuedMessage === edit) {
    if (previous) {
      // 参考 Codex App：当前排队消息提交或撤销后，自动弹出并恢复上一条未完成的排队编辑。
      setEditingQueuedMessage(previous);
      if (readMainSessionState().selectedId === edit.threadId && getMainPaneRef("prompt")) {
        if (typeof restoreQueuedMessageEdit === "function") restoreQueuedMessageEdit({ preserveModelVersion: true });
        if (readMainSessionState().thread?.id === edit.threadId && typeof hydrateQueuedMessageEdit === "function") {
          const summary = readMainSessionState().thread.queuedEdits?.find(item => item.editId === previous.editId && item.message);
          const needsHydrate = summary?.message && (typeof queuedEditNeedsAttachmentHydration === "function"
            ? queuedEditNeedsAttachmentHydration(previous, summary.message) : !previous.completeInput);
          if (needsHydrate) void hydrateQueuedMessageEdit(previous, summary.message);
        }
      }
    } else {
      setEditingQueuedMessage(null);
      if (readMainSessionState().selectedId === edit.threadId && getMainPaneRef("prompt")) {
        restoreDraft(edit.threadId);
        // 用户要求模型/深度只供后续新发送使用；队列编辑结束不能把期间的新选择恢复为旧值。
        if (edit.modelChoiceVersion == null || edit.modelChoiceVersion === readMainComposerState().modelChoiceVersion) {
          setSelectedModel(edit.model || ""); setSelectedEffort(edit.effort || "");
        }
        // 跨窗口/SSE 结束排队编辑还原普通草稿后须同步刷新输入区（胶囊栏与发送/停止按钮），防止残留僵尸引用胶囊。
        updateComposer();
      }
    }
  }
  for (const sidePane of sidePanes) {
    if (previous) {
      setPaneEditingQueuedMessage(sidePane, previous);
      if (sidePane.threadId === edit.threadId && sidePane.composer?.refs?.prompt) {
        if (typeof restoreQueuedMessageEdit === "function") restoreQueuedMessageEdit({ preserveModelVersion: true, pane: sidePane });
        if (sidePane.state?.thread?.id === edit.threadId && typeof hydrateQueuedMessageEdit === "function") {
          const summary = sidePane.state.thread.queuedEdits?.find(item => item.editId === previous.editId && item.message);
          const needsHydrate = summary?.message && (typeof queuedEditNeedsAttachmentHydration === "function"
            ? queuedEditNeedsAttachmentHydration(previous, summary.message) : !previous.completeInput);
          if (needsHydrate) void hydrateQueuedMessageEdit(previous, summary.message, sidePane);
        }
      }
    } else {
      setPaneEditingQueuedMessage(sidePane, null);
      if (sidePane.threadId === edit.threadId && sidePane.composer?.refs?.prompt) {
        sidePane.composer.restoreDraft?.(edit.threadId);
        if (edit.modelChoiceVersion == null || edit.modelChoiceVersion === sidePane.composer.state.modelChoiceVersion) {
          sidePane.composer.state.selectedModel = edit.model || "";
          sidePane.composer.state.selectedEffort = edit.effort || "";
        }
        sidePane.composer.updateComposer?.();
      }
    }
  }
}
export function completeQueuedEditAction(action, payload, result, readVersion, pane = null) {
  const isSide = Boolean(pane && !pane.primaryMain);
  const edit = typeof queuedEditById === "function"
    ? queuedEditById(payload.threadId, payload.editId) : queuedEdits.get(payload.threadId);
  if (edit) edit.completing = true;
  try { applyQueuedSendResult(payload.threadId, result, readVersion, null, isSide ? pane : null); }
  finally { if (edit) edit.completing = false; }
  const refreshAll = () => {
    if (isSide) { if (!pane.disposed) pane.composer?.updateComposer?.(); }
    else updateComposer();
    if (typeof getConversationPanesForThread === "function") {
      for (const targetPane of getConversationPanesForThread(payload.threadId)) {
        if (targetPane !== pane && !targetPane?.primaryMain && !targetPane?.disposed) {
          targetPane.composer?.updateComposer?.();
        }
      }
    }
  };
  if (!edit || edit.editId !== payload.editId || edit.deviceId !== session?.device.id) { refreshAll(); return; }
  if (action === "beginQueuedEdit" && !["committed", "canceled"].includes(result?.editState)) {
    // 用户要求与 Codex 一致：取回后作为未发送输入，不显示编辑提示或取消按钮；
    // 未再次点击发送就不恢复队列，原位置仅在 editQueued 提交时使用；可按 Ctrl+Z 撤销取回原位放回队列。
    edit.state = "editing";
    const sidePanes = typeof editingQueuedPanesForEdit === "function" ? editingQueuedPanesForEdit(edit) : [];
    const matchedSide = sidePanes.find(p => p.threadId === edit.threadId && p.composer?.refs?.prompt) || null;
    if (editingQueuedMessage === edit && readMainSessionState().selectedId === edit.threadId) {
      const promptEl = getMainPaneRef("prompt");
      if (promptEl) promptEl.value = edit.text;
      setSelectedSkills((edit.skills || []).map(skill => ({ ...skill }))); setSelectedGoal(null);
      setSelectedScheduledAt(null);
      if (typeof getMainPaneComposer === "function") {
        getMainPaneComposer()?.setSelectedFileMentions?.((edit.fileMentions || []).map(item => ({ ...item })));
        getMainPaneComposer()?.setSelectedInlineQuotes?.((edit.inlineQuotes || []).map(item => ({ ...item })));
      }
      // 仅首次从普通草稿进入队列编辑且期间未更改模型时清空局部模型选择；连续切换编辑 B 不得清空用户在 A 期间新选的模型。
      if (!edit.previousEdit && (edit.modelChoiceVersion == null || edit.modelChoiceVersion === readMainComposerState().modelChoiceVersion))
        setSelectedModel(setSelectedEffort(""));
      getMainPaneAttachments()?.setAttachments?.(edit.attachments || [],
        { readOnly: edit.imageEditing !== true, removableRemote: edit.imageRemoval === true });
      if (typeof getMainPaneComposer === "function") {
        getMainPaneComposer()?.setQuotes?.(edit.quotes || [], { remember: false });
      }
      renderSelectedSkills(null, { resetHistory: true });
      // 先完成 DOM 与附件组件规范化再采集基线，确保逆序多 Skill / 文件提及 / 行内引用或组件过滤后的附件与 snapshotDraft 完全一致。
      const baseline = typeof snapshotDraft === "function" ? snapshotDraft() : null;
      if (baseline) {
        edit.initialText = baseline.text;
        edit.initialSkills = (baseline.skills || []).map(skill => ({ ...skill }));
        edit.initialFileMentions = (baseline.fileMentions || []).map(item => ({ ...item }));
        edit.initialInlineQuotes = (baseline.inlineQuotes || []).map(item => ({ ...item }));
        edit.initialAttachmentKeys = typeof queuedEditAttachmentKeys === "function"
          ? queuedEditAttachmentKeys(baseline.attachments) : [];
        edit.initialQuotes = (baseline.quotes || []).map(entry => ({ ...entry }));
      } else {
        edit.initialText = edit.text;
        edit.initialSkills = (edit.skills || []).map(skill => ({
          ...skill,
          _offset: Math.min(edit.text.length, Math.max(0, Number.isFinite(skill._offset) ? skill._offset : 0))
        })).sort((left, right) => (left._offset ?? 0) - (right._offset ?? 0));
        edit.initialFileMentions = (edit.fileMentions || []).map(item => ({
          ...item,
          _offset: Math.min(edit.text.length, Math.max(0, Number.isFinite(item._offset) ? item._offset : 0))
        })).sort((left, right) => (left._offset ?? 0) - (right._offset ?? 0));
        edit.initialInlineQuotes = (edit.inlineQuotes || []).map(item => ({
          ...item,
          _offset: Math.min(edit.text.length, Math.max(0, Number.isFinite(item._offset) ? item._offset : 0))
        })).sort((left, right) => (left._offset ?? 0) - (right._offset ?? 0));
        edit.initialAttachmentKeys = typeof queuedEditAttachmentKeys === "function" ? queuedEditAttachmentKeys(edit.attachments) : [];
        edit.initialQuotes = (edit.quotes || []).map(entry => ({ ...entry }));
      }
    } else if (matchedSide) {
      const composer = matchedSide.composer;
      const promptEl = composer.refs.prompt;
      const nextSkills = (edit.skills || []).map(skill => ({ ...skill }));
      const nextFileMentions = (edit.fileMentions || []).map(item => ({ ...item }));
      const nextInlineQuotes = (edit.inlineQuotes || []).map(item => ({ ...item }));
      composer.state.selectedSkills = nextSkills;
      composer.state.selectedFileMentions = nextFileMentions;
      composer.state.selectedInlineQuotes = nextInlineQuotes;
      composer.state.selectedGoal = null;
      composer.state.selectedScheduledAt = null;
      if (!edit.previousEdit && (edit.modelChoiceVersion == null || edit.modelChoiceVersion === composer.state.modelChoiceVersion)) {
        composer.state.selectedModel = "";
        composer.state.selectedEffort = "";
      }
      writePromptContent(promptEl, edit.text || "", nextSkills, false, null, {
        fileMentions: nextFileMentions,
        inlineQuotes: nextInlineQuotes,
        resetHistory: true
      });
      composer.attachments?.setAttachments?.(edit.attachments || [],
        { readOnly: edit.imageEditing !== true, removableRemote: edit.imageRemoval === true });
      composer.setQuotes?.(edit.quotes || [], { remember: false });
      promptEl.editHistory?.reset?.();
      resizeEditorInput(promptEl);
      const baseline = composer.draftSnapshot?.() || null;
      if (baseline) {
        edit.initialText = baseline.text;
        edit.initialSkills = (baseline.skills || []).map(skill => ({ ...skill }));
        edit.initialFileMentions = (baseline.fileMentions || []).map(item => ({ ...item }));
        edit.initialInlineQuotes = (baseline.inlineQuotes || []).map(item => ({ ...item }));
        edit.initialAttachmentKeys = typeof queuedEditAttachmentKeys === "function"
          ? queuedEditAttachmentKeys(baseline.attachments) : [];
        edit.initialQuotes = (baseline.quotes || []).map(entry => ({ ...entry }));
      }
    } else {
      edit.initialText = edit.text;
      edit.initialSkills = (edit.skills || []).map(skill => ({
        ...skill,
        _offset: Math.min(edit.text.length, Math.max(0, Number.isFinite(skill._offset) ? skill._offset : 0))
      })).sort((left, right) => (left._offset ?? 0) - (right._offset ?? 0));
      edit.initialFileMentions = (edit.fileMentions || []).map(item => ({
        ...item,
        _offset: Math.min(edit.text.length, Math.max(0, Number.isFinite(item._offset) ? item._offset : 0))
      })).sort((left, right) => (left._offset ?? 0) - (right._offset ?? 0));
      edit.initialInlineQuotes = (edit.inlineQuotes || []).map(item => ({
        ...item,
        _offset: Math.min(edit.text.length, Math.max(0, Number.isFinite(item._offset) ? item._offset : 0))
      })).sort((left, right) => (left._offset ?? 0) - (right._offset ?? 0));
      edit.initialAttachmentKeys = typeof queuedEditAttachmentKeys === "function" ? queuedEditAttachmentKeys(edit.attachments) : [];
      edit.initialQuotes = (edit.quotes || []).map(entry => ({ ...entry }));
    }
    persistQueuedEdits(false, edit.threadId);
    // 用户要求（2026-12-04）：取回编辑回执的权威 result.message 携带服务端完整登记的 remoteImages 与 fileAttachments；
    // 若本地取回前快照缺失图片/文件元信息，立即以权威回执补全编辑框附件并解锁增删，避免回显缺失或退化为只读。
    const authoritativeMessage = result?.message
      || (Array.isArray(result?.queuedEdits)
        ? result.queuedEdits.find(item => item?.editId === edit.editId && item?.message)?.message : null);
    if (authoritativeMessage && typeof hydrateQueuedMessageEdit === "function"
        && (typeof queuedEditNeedsAttachmentHydration === "function"
          ? queuedEditNeedsAttachmentHydration(edit, authoritativeMessage)
          : !edit.completeInput)) {
      void hydrateQueuedMessageEdit(edit, authoritativeMessage, matchedSide || pane);
    }
  } else finishQueuedMessageEdit(edit);
  refreshAll();
}
export async function submitQueuedMessageEdit(pane = null) {
  const isSide = Boolean(pane && !pane.primaryMain);
  const edit = isSide && typeof getPaneEditingQueuedMessage === "function"
    ? getPaneEditingQueuedMessage(pane) : editingQueuedMessage;
  const activeThreadId = () => (isSide ? (pane.threadId || "") : readMainSessionState().selectedId);
  const activeThread = () => (isSide ? (pane.state?.thread?.id === activeThreadId() ? pane.state.thread : null) : readMainSessionState().thread);
  const activeReceipt = isSide
    ? (edit?.threadId && typeof receiptForPayload === "function" ? receiptForPayload({ threadId: edit.threadId }) : null)
    : pending;
  const activity = isSide && edit?.threadId && typeof receiptActivityForThread === "function" ? receiptActivityForThread(edit.threadId) : null;
  const isBusy = isSide ? Boolean(pane.composer?.state?.sending || activity?.busy) : busy;
  const isStopping = isSide ? Boolean(pane.composer?.state?.stopping || activity?.stopping) : stopping;
  const paneOnline = isSide && typeof backendConnected === "function" ? backendConnected(activeThread() || edit?.threadId) : connected;
  if (!edit || edit.state !== "editing" || isBusy || isStopping || activeReceipt || threadReadOnly(edit.threadId) || !paneOnline
      || edit.hydrating || edit.threadId !== activeThreadId() || activeThread()?.id !== activeThreadId()) return;
  const att = isSide ? pane.composer?.attachments : getMainPaneAttachments();
  const draft = isSide ? pane.composer?.draftSnapshot?.() : snapshotDraft();
  const content = composerInputContent(draft, { queueEdit: true, attachments: att });
  const { prompt } = content;
  const threadObj = activeThread();
  const backend = threadObj?.backend || "";
  const agyGoalControlError = typeof antigravityUnsupportedGoalControl === "function"
    ? antigravityUnsupportedGoalControl(prompt, { backend }) : "";
  if (agyGoalControlError) { notice(agyGoalControlError, true); return; }
  if (att?.isLoading?.() === true) { notice("附件正在读取，请稍后发送"); return; }
  const quotes = Array.isArray(content.quotes) ? content.quotes : [];
  // 用户要求（2026-12-08）：队列编辑无 goalMode 剥离路径，发往后端即序列化后的 prompt，
  // 统一仅基于最终载荷 prompt 经 isGoalSlashPrompt 判定 `/goal` + 引用互斥，避免前导空白 + Skill + `/goal` 被误拦。
  // 同步核对：session-composer.js（quoteConflictReason）、session-send-controller.js、message-edit.js、quotes/model.js、crates/elves-harness/src/quote_refs.rs。
  const isGoalPrompt = value => (typeof isGoalSlashPrompt === "function"
    ? isGoalSlashPrompt(value)
    : /^\/goal(?=\s|$)/i.test(String(value ?? "").trimStart()));
  if (quotes.length && isGoalPrompt(prompt)) {
    notice("目标模式暂不支持附带引用，请先清空引用或取消目标模式。", true);
    return;
  }
  if (quotes.length && session.capabilities?.quotedReferences !== true) {
    notice("当前运行的服务尚不支持携带引用编辑，请更新程序后再发送；引用已保留。", true);
    return;
  }
  if (!prompt && !(att?.hasAttachments?.() === true) && !quotes.length) {
    notice("请输入消息、引用或保留至少一张图片", true);
    return;
  }
  const images = edit.imageEditing ? content.images : [];
  const files = content.files;
  if (images.some(image => image.staged) && session.capabilities?.unifiedStagedInputs !== true
      && ((isSide ? (backend === "claude" || backend === "antigravity") : (isClaude() || isAntigravity()))
        || session.capabilities?.desktopCodexImageInput !== true)) {
    notice("原图只能在支持原图发送的本机 Codex 会话使用，修改已保留。", true);
    return;
  }
  if (files.length && session.capabilities?.localFileInput !== true) {
    notice("请更新 Elves 与 Harness 后发送文件和文件夹，附件已保留。", true);
    return;
  }
  if (images.length && !queueCapability("queuedImageEditing", edit.threadId, threadObj)) {
    notice("当前运行的服务尚不支持编辑队列图片，修改已保留，请更新程序后再发送。", true);
    return;
  }
  if ((draft.skills?.length || content.retainedFileSources.length) && (!edit.completeInput || !queueCapability("queuedDraftEditing", edit.threadId, threadObj))) {
    notice("当前服务尚不支持完整队列编辑，请更新后重试；Skill 和附件已保留。", true); return;
  }
  try { rememberQueuedMessageEdit(true, pane); }
  catch (error) { notice(error.message, true); return; }
  const { threadId, message } = edit, messageId = message.id;
  const key = `${threadId}:${messageId}`;
  const readVersion = isSide ? (pane.state?.queueVersion ?? 0) : readMainSessionState().queueVersion;
  if (queuedActionBusy.has(key)) return;
  queuedActionBusy.add(key);
  const owner = captureReceiptOwner({ threadId }), finishActivity = beginReceiptActivity(owner.payload);
  const refreshPane = () => {
    if (isSide) { if (!pane.disposed) pane.composer?.updateComposer?.(); }
    else updateComposer();
  };
  const includeQuotesField = quotes.length > 0
    || (session.capabilities?.quotedReferences === true
      && (edit.completeInput || (edit.initialQuotes || []).length > 0 || (edit.initialInlineQuotes || []).length > 0));
  const payload = {
    threadId,
    editId: edit.editId,
    prompt,
    ...(edit.imageRemoval ? { retainedImageSources: att?.remoteAttachmentSources?.() || [] } : {}),
    ...(images.length ? { images } : {}),
    ...(files.length ? { files } : {}),
    ...(includeQuotesField ? { quotes } : {}),
    ...(edit.completeInput && queueCapability("queuedDraftEditing", threadId, threadObj)
      ? { skills: content.skills, composerDraft: content.composerDraft, retainedFileSources: content.retainedFileSources,
        files: content.files } : {})
  };
  let submittedCleared = false;
  try {
    // 继续使用取回时的 editId，让服务端按原队列位置提交，不能作为一条新消息追加。
    const request = mutate("editQueued", payload, { reliable: true });
    refreshPane();
    const result = await request;
    completeQueuedEditAction("editQueued", payload, result, readVersion, pane);
    const currentAfter = isSide && typeof getPaneEditingQueuedMessage === "function"
      ? getPaneEditingQueuedMessage(pane) : editingQueuedMessage;
    submittedCleared = currentAfter !== edit && !currentAfter;
    const promptEl = isSide ? pane.composer?.refs?.prompt : getMainPaneRef("prompt");
    if (activeThreadId() === threadId && promptEl) {
      focusPromptEditor(promptEl, { intent: "passive-restore" });
    }
  } catch (error) {
    reportMutationError(error, owner);
  } finally {
    queuedActionBusy.delete(key);
    finishActivity(); refreshPane();
  }
  return submittedCleared;
}
function sameQueuedSkills(left = [], right = []) {
  if (left.length !== right.length) return false;
  const validOrder = value => (Number.isSafeInteger(value) && value >= 0 ? value : null);
  const bothHaveOrder = left.every(skill => validOrder(skill?._order) != null)
    && right.every(skill => validOrder(skill?._order) != null);
  const order = list => list.map(skill => ({
    name: skill?.name || "",
    path: skill?.path || "",
    offset: Number.isFinite(skill?._offset) ? skill._offset : 0,
    order: bothHaveOrder ? validOrder(skill?._order) : null
  })).sort((a, b) => a.offset - b.offset
    || (bothHaveOrder ? a.order - b.order : 0)
    || a.name.localeCompare(b.name)
    || a.path.localeCompare(b.path));
  const a = order(left), b = order(right);
  return a.every((skill, index) => skill.name === b[index].name
    && skill.path === b[index].path
    && skill.offset === b[index].offset
    && (!bothHaveOrder || skill.order === b[index].order));
}
function queuedEditUnmodified(edit, draft) {
  const initialText = typeof edit.initialText === "string" ? edit.initialText : edit.originalText;
  if (draft.text !== initialText) return false;
  const initialSkills = Array.isArray(edit.initialSkills) ? edit.initialSkills : [];
  if (!sameQueuedSkills(draft.skills || [], initialSkills)) return false;
  const initialFileMentions = Array.isArray(edit.initialFileMentions) ? edit.initialFileMentions : [];
  if (!sameFileMentionsList(draft.fileMentions || [], initialFileMentions)) return false;
  const initialInlineQuotes = Array.isArray(edit.initialInlineQuotes) ? edit.initialInlineQuotes : [];
  if (!sameInlineQuotesList(draft.inlineQuotes || [], initialInlineQuotes)) return false;
  if (Array.isArray(edit.initialAttachmentKeys)) {
    const currentKeys = queuedEditAttachmentKeys(draft.attachments || []);
    if (currentKeys.length !== edit.initialAttachmentKeys.length
        || currentKeys.some((key, index) => key !== edit.initialAttachmentKeys[index])) return false;
  } else if ((draft.attachments || []).length > 0 || (edit.originalImageSources || []).length > 0) {
    // 升级前的旧存档不含 initialAttachmentKeys：若涉及任何附件则保守拒绝自动放回，防止误丢附件改动。
    return false;
  }
  const initialQuotes = Array.isArray(edit.initialQuotes) ? edit.initialQuotes : [];
  if (typeof sameQuotesList === "function") {
    if (!sameQuotesList(draft.quotes || [], initialQuotes)) return false;
  } else if (JSON.stringify(draft.quotes || []) !== JSON.stringify(initialQuotes)) {
    return false;
  }
  return true;
}
// 参考 Codex App（DiD0.zB）：刚取回排队消息或已撤销全部文字改动回到初始基线后，
// 再按 Ctrl+Z 自动调用 cancelQueuedEdit 将该条消息放回队列原位，并恢复上一条编辑或普通草稿。
export async function undoQueuedMessageEdit(pane = null) {
  const isSide = Boolean(pane && !pane.primaryMain);
  const edit = isSide && typeof getPaneEditingQueuedMessage === "function"
    ? getPaneEditingQueuedMessage(pane) : editingQueuedMessage;
  const activeThreadId = () => (isSide ? (pane.threadId || "") : readMainSessionState().selectedId);
  const activeThread = () => (isSide ? (pane.state?.thread?.id === activeThreadId() ? pane.state.thread : null) : readMainSessionState().thread);
  const activeReceipt = isSide
    ? (edit?.threadId && typeof receiptForPayload === "function" ? receiptForPayload({ threadId: edit.threadId }) : null)
    : pending;
  const activity = isSide && edit?.threadId && typeof receiptActivityForThread === "function" ? receiptActivityForThread(edit.threadId) : null;
  const isBusy = isSide ? Boolean(pane.composer?.state?.sending || activity?.busy) : busy;
  const isStopping = isSide ? Boolean(pane.composer?.state?.stopping || activity?.stopping) : stopping;
  const promptNode = isSide ? pane.composer?.refs?.prompt : getMainPaneRef("prompt");
  const att = isSide ? pane.composer?.attachments : getMainPaneAttachments();
  const instanceId = isSide
    ? (conversationInstanceId(activeThread()) || activeInstanceId())
    : (typeof activeInstanceId === "function" ? activeInstanceId() : "");
  const paneOnline = isSide && typeof backendConnected === "function" ? backendConnected(activeThread() || edit?.threadId) : connected;
  if (!edit || edit.state !== "editing" || edit.hydrating || isBusy || isStopping || activeReceipt
      || !paneOnline || threadReadOnly(edit.threadId) || edit.threadId !== activeThreadId()
      || activeThread()?.id !== activeThreadId()
      || (typeof hasQueuedActionBusyForThread === "function" ? hasQueuedActionBusyForThread(edit.threadId) : queuedActionBusy.size > 0)
      || promptNode?.disabled
      || att?.isLoading?.() === true
      || (typeof threadDeletionLocked === "function" && threadDeletionLocked(edit.threadId))
      || (typeof sessionInstanceEnabled === "function" && instanceId && !sessionInstanceEnabled(instanceId))) return false;
  const draft = isSide ? pane.composer?.draftSnapshot?.() : snapshotDraft();
  if (!queuedEditUnmodified(edit, draft)) return false;
  const { threadId, message } = edit, key = `${threadId}:${message.id}`;
  const readVersion = isSide ? (pane.state?.queueVersion ?? 0) : readMainSessionState().queueVersion;
  queuedActionBusy.add(key);
  const payload = { threadId, editId: edit.editId };
  const owner = captureReceiptOwner(payload), finishActivity = beginReceiptActivity(payload);
  const refreshPane = () => {
    if (isSide) { if (!pane.disposed) pane.composer?.updateComposer?.(); }
    else updateComposer();
  };
  try {
    const request = mutate("cancelQueuedEdit", payload, { reliable: true });
    refreshPane();
    const result = await request;
    completeQueuedEditAction("cancelQueuedEdit", payload, result, readVersion, pane);
    receiptNotice(owner, "排队消息已放回队列");
    const promptEl = isSide ? pane.composer?.refs?.prompt : getMainPaneRef("prompt");
    if (activeThreadId() === threadId && promptEl) {
      focusPromptEditor(promptEl, { intent: "passive-restore", selectEnd: true });
      if (isSide) resizeEditorInput(promptEl, { followEnd: true });
      else if (typeof resizeComposerInput === "function") resizeComposerInput({ followEnd: true });
    }
    return true;
  } catch (error) {
    reportMutationError(error, owner);
    return false;
  } finally {
    queuedActionBusy.delete(key);
    finishActivity(); refreshPane();
  }
}
// 参考 Codex App（ArrowUp）：输入框为空且未处于消息/队列编辑时，按上方向键快捷取回最后一条可编辑的排队消息。
export function maybeEditLastQueuedMessageFromKeydown(pane = null) {
  const isSide = Boolean(pane && !pane.primaryMain);
  const threadId = isSide ? (pane.threadId || "") : readMainSessionState().selectedId;
  const thread = isSide ? (pane.state?.thread?.id === threadId ? pane.state.thread : null) : readMainSessionState().thread;
  const creating = isSide ? false : readMainSessionState().creating;
  const activeEdit = isSide && typeof getPaneEditingQueuedMessage === "function"
    ? getPaneEditingQueuedMessage(pane) : editingQueuedMessage;
  const activeReceipt = isSide
    ? (threadId && typeof receiptForPayload === "function" ? receiptForPayload({ threadId }) : null)
    : pending;
  const activity = isSide && threadId && typeof receiptActivityForThread === "function" ? receiptActivityForThread(threadId) : null;
  const isBusy = isSide ? Boolean(pane.composer?.state?.sending || activity?.busy) : busy;
  const isStopping = isSide ? Boolean(pane.composer?.state?.stopping || activity?.stopping) : stopping;
  const activeEditingMsg = isSide ? null : editingMessage;
  const promptNode = isSide ? pane.composer?.refs?.prompt : getMainPaneRef("prompt");
  const att = isSide ? pane.composer?.attachments : getMainPaneAttachments();
  const instanceId = isSide
    ? (conversationInstanceId(thread) || activeInstanceId())
    : (typeof activeInstanceId === "function" ? activeInstanceId() : "");
  const paneOnline = isSide && typeof backendConnected === "function" ? backendConnected(thread || threadId) : connected;
  if (creating || !threadId || thread?.id !== threadId || !paneOnline || threadReadOnly(threadId)
      || isBusy || isStopping || activeReceipt || activeEditingMsg || activeEdit
      || (typeof hasQueuedActionBusyForThread === "function" ? hasQueuedActionBusyForThread(threadId) : queuedActionBusy.size > 0)
      || promptNode?.disabled
      || att?.isLoading?.() === true
      || (typeof threadDeletionLocked === "function" && threadDeletionLocked(threadId))
      || (typeof sessionInstanceEnabled === "function" && instanceId && !sessionInstanceEnabled(instanceId))) return false;
  if (thread.backend === "claude" && thread.capabilities?.remoteQueue !== true) return false;
  const currentDraft = isSide ? pane.composer?.draftSnapshot?.() : snapshotDraft();
  if (!inputDraftEmpty(currentDraft)) return false;
  const messages = Array.isArray(thread.queuedMessages) ? thread.queuedMessages : [];
  for (let index = messages.length - 1; index >= 0; --index) {
    const message = messages[index];
    if (!message || !message.id || message.action === "compact" || message.remoteDeliveryState === "accepted"
        || confirmedSendDisplayFor(message, threadId)
        || (message.submission?.status && message.submission.status !== "queued")
        || typeof message.clientUserMessageId !== "string" || !Number.isFinite(message.createdAt)) continue;
    void beginQueuedMessageEdit(threadId, message, pane);
    return true;
  }
  return false;
}
