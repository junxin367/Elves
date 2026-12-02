// 排队消息编辑：开始与结束编辑、恢复未完成的编辑并提交；编辑状态在 queue/state.js，未完成编辑的核对与恢复控件在 queued-edit-recovery.js。

import {
  attachmentsFromQueuedMessage, composerAttachmentsLoading, composerAttachmentsPayload,
  composerHasAttachments, composerRemoteAttachmentSources, setComposerAttachments
} from "../../attachments.js";
import { composerLocalInputsPayload, composerLocalInputsSupported } from "../../attachments.js";
import { $ } from "../../ui/dom.js";
import { notice } from "../../ui/notice.js";
import { closePopup } from "../../ui/popup.js";
import { applyQueuedSendResult, closeComposerMenus, mutate, updateComposer } from "../../core/actions.js";
import { busy, connected, creating, selectedId, selectionVersion, session, stopping, thread } from "../../core/state.js";
import { beginReceiptActivity, captureReceiptOwner, receiptNotice } from "../conversation/receipt-context.js";
import { receiptForPayload } from "../conversation/receipt-registry.js";
import { randomId } from "../../core/util.js";
import { restoreDraft, restoreQueuedMessageEdit } from "../composer/draft-restore.js";
import { composerInputContent, queuedMessageInputDraft } from "../composer/input-content.js";
import {
  inputDraftEmpty, persistQueuedEditDraft, persistQueuedEdits, recoveryGeneration, rememberDraft,
  rememberQueuedMessageEdit, snapshotDraft, preserveEndedQueuedDraft
} from "../composer/drafts.js";
import {
  modelChoiceVersion, selectedEffort, selectedModel, setSelectedEffort, setSelectedModel
} from "../composer/options-state.js";
import { resizeComposerInput, setPromptSelection } from "../composer/prompt-editor.js";
import { renderSelectedSkills } from "../composer/selected-skills.js";
import { setSelectedSkills } from "../composer/skill-catalog.js";
import { setSelectedScheduledAt } from "../composer/scheduled-state.js";
import { pending, reportMutationError, validQueuedImageSources } from "../conversation/pending-state.js";
import { antigravityUnsupportedGoalControl } from "../goal/composer.js";
import { setSelectedGoal } from "../goal/state.js";
import { editingMessage } from "../messages/message-edit.js";
import { confirmedSendDisplayFor } from "./sent-display.js";
import {
  editingQueuedMessage, notifiedQueueEdits, queueMessageText, queueVersion, queuedActionBusy,
  queuedEditAttachmentKeys, queuedEditById, queuedEditChain, queuedEditContainsMessage, queuedEdits,
  setEditingQueuedMessage, setNotifiedQueueEdits, validQueuedMessageEdit
} from "./state.js";
import { isAntigravity, isClaude, queueCapability, threadReadOnly } from "../session/capabilities.js";
import { activeInstanceId, sessionInstanceEnabled } from "../session/instances.js";
import { threadDeletionLocked } from "../sidebar/deletion-state.js";

const hydratedQueuedEdits = new WeakSet();
export function restoreUnfinishedQueuedMessageEdit() {
  // 用户要求压缩不锁定排队编辑：取回、草稿恢复与再次提交均保持可用，仍保留未知回执及授权保护。
  if (busy || pending || editingMessage || !connected || threadReadOnly()
      || stopping || !selectedId || thread?.id !== selectedId) return false;
  const local = queuedEdits.get(selectedId);
  const summary = thread.queuedEdits?.find(edit => edit.state === "editing" && (!local || edit.editId === local.editId)
    && typeof edit.editId === "string" && typeof edit.messageId === "string" && typeof edit.originalText === "string");
  if (!summary) return false;
  if (local && (local.deviceId !== session?.device.id || local.editId !== summary.editId)) return false;
  if (editingQueuedMessage && local !== editingQueuedMessage) return false;
  if (editingQueuedMessage?.state === "editing") {
    if (!local.completeInput && summary.message) void hydrateQueuedMessageEdit(local, summary.message);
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
          threadId: selectedId, editId: item.editId, deviceId: session.device.id, state: "editing",
          message: { id: item.messageId }, originalText: initialText, text: initialText,
          initialText, initialSkills: [], initialAttachmentKeys: [],
          attachments: [], originalImageSources: [], imageRemoval: false,
          backup: baseBackup, previousEdit: null,
          model: tail.model || "", effort: tail.effort || "", modelChoiceVersion: tail.modelChoiceVersion,
          skills: [], completeInput: false
        };
        tail.previousEdit = node;
        tail = node;
        ++count;
      }
      persistQueuedEdits();
    }
    return false;
  }
  if (local?.state === "starting" && editingQueuedMessage === local) {
    // 本地停在取回中、服务端已确认同一编辑时只补齐状态；存在任何待确认回执时仍不能走到这里。
    local.state = "editing"; persistQueuedEdits(); restoreQueuedMessageEdit();
    if (!local.completeInput && summary.message) void hydrateQueuedMessageEdit(local, summary.message);
    return true;
  }
  const currentDraft = snapshotDraft();
  const isBackupDraft = local && JSON.stringify({
    text: currentDraft.text, skills: currentDraft.skills, attachments: currentDraft.attachments,
    goalMode: currentDraft.goalMode
  }) === JSON.stringify({
    text: local.backup?.text || "", skills: local.backup?.skills || [],
    attachments: local.backup?.attachments || [], goalMode: local.backup?.goalMode || null
  });
  if (!inputDraftEmpty(currentDraft) && !isBackupDraft) return false;
  if (local) {
    restoreQueuedMessageEdit();
    if (!local.completeInput && summary.message) void hydrateQueuedMessageEdit(local, summary.message);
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
  rememberDraft();
  const baseBackup = snapshotDraft();
  let head = null;
  for (const item of summaries.slice(-32)) {
    const initialText = item.originalText || "";
    const node = {
      threadId: selectedId, editId: item.editId, deviceId: session.device.id, state: "editing",
      message: { id: item.messageId }, originalText: initialText, text: initialText,
      initialText, initialSkills: [], initialAttachmentKeys: [],
      attachments: [], originalImageSources: [], imageRemoval: false,
      backup: head ? { text: head.text, skills: [], attachments: [], goalMode: null } : baseBackup,
      previousEdit: head,
      model: selectedModel, effort: selectedEffort, modelChoiceVersion,
      skills: [], completeInput: false
    };
    head = node;
  }
  const edit = head;
  const topSummary = summaries[summaries.length - 1];
  queuedEdits.set(selectedId, edit);
  persistQueuedEdits();
  restoreQueuedMessageEdit();
  if (topSummary?.message) void hydrateQueuedMessageEdit(edit, topSummary.message);
  return true;
}
async function hydrateQueuedMessageEdit(edit, message) {
  if (message?.context?.completeInput !== true || !queueCapability("queuedDraftEditing", edit.threadId)) return;
  if (hydratedQueuedEdits.has(edit)) return;
  hydratedQueuedEdits.add(edit);
  edit.hydrating = true; updateComposer();
  try {
    const attachments = await attachmentsFromQueuedMessage(message);
    const matchesCurrent = typeof queuedEditById === "function"
      ? queuedEditById(edit.threadId, edit.editId) === edit
      : queuedEdits.get(edit.threadId) === edit;
    if (!matchesCurrent || edit.deviceId !== session?.device.id) return;
    const sources = attachments.filter(entry => entry.kind === "remote").map(entry => entry.source);
    if (sources.length !== (message.context.imageAttachments || []).length
        || attachments.filter(entry => ["remote-file", "remote-folder"].includes(entry.kind)).length
          !== (message.context.fileAttachments || []).length) throw new Error("原排队附件未完整恢复，请重新核对后编辑");
    // 本地已有修改时只补附件能力，不能以服务端原文覆盖用户刚写的内容。
    const originalDraft = queuedMessageInputDraft(message);
    if (!(edit.skills || []).length) Object.assign(edit, edit.text === edit.originalText
      ? originalDraft
      : queuedMessageInputDraft({ ...message, text: edit.text, context: { ...message.context, composerDraft: null } }));
    // 旧版已允许图片增删时，本地附件列表已经表达用户修改，不能被服务器原附件重新补满。
    if (!(edit.imageEditing || edit.imageRemoval)) edit.attachments = attachments;
    // 无论用户是否已在本地改动，服务端原始基线都须按原消息与附件补齐，避免撤销回原文后仍无法 Ctrl+Z 放回队列。
    edit.initialText = originalDraft.text;
    edit.initialSkills = (originalDraft.skills || []).map(skill => ({
      ...skill,
      _offset: Math.min(originalDraft.text.length, Math.max(0, Number.isFinite(skill._offset) ? skill._offset : 0))
    })).sort((left, right) => (left._offset ?? 0) - (right._offset ?? 0));
    edit.initialAttachmentKeys = typeof queuedEditAttachmentKeys === "function" ? queuedEditAttachmentKeys(attachments) : [];
    edit.originalImageSources = sources;
    edit.imageRemoval = edit.imageEditing = edit.completeInput = true;
    edit.hydrating = false;
    persistQueuedEdits();
    if (editingQueuedMessage === edit && selectedId === edit.threadId) restoreQueuedMessageEdit();
  } catch (error) {
    // 附件补全瞬时失败时允许后续恢复或弹栈重试，不永久拉黑。
    hydratedQueuedEdits.delete(edit);
    notice(error.message, true);
  }
  finally { edit.hydrating = false; updateComposer(); }
}
export async function beginQueuedMessageEdit(threadId, message) {
  const messageId = message?.id;
  if (!threadId || !messageId || selectedId !== threadId || thread?.id !== threadId
      || typeof message.clientUserMessageId !== "string" || !Number.isFinite(message.createdAt)
      || threadReadOnly(threadId) || !connected || busy || stopping || pending
      || queuedActionBusy.size > 0) return;
  // 用户要求参考 Codex App：编辑某条排队消息时仍允许直接编辑其他排队消息，
  // 仅在历史消息编辑中、取回进行中、附件补全中或目标消息已在编辑栈中时拦截。
  if (editingMessage || editingQueuedMessage?.state === "starting" || editingQueuedMessage?.hydrating
      || (typeof queuedEditContainsMessage === "function" && queuedEditContainsMessage(editingQueuedMessage, messageId))) {
    $("#prompt").focus(); return;
  }
  const priorEdit = editingQueuedMessage?.threadId === threadId && editingQueuedMessage.state === "editing"
    ? editingQueuedMessage : null;
  if (priorEdit && typeof queuedEditChain === "function" && queuedEditChain(priorEdit).length >= 32) {
    notice("同时编辑的排队消息数量已达上限，请先发送或撤销当前编辑", true);
    $("#prompt").focus(); return;
  }
  if (priorEdit) rememberQueuedMessageEdit();
  const version = selectionVersion, deviceId = session?.device?.id;
  const generation = typeof recoveryGeneration !== "undefined" ? recoveryGeneration : null;
  let attachments;
  const owner = captureReceiptOwner({ threadId }), finishActivity = beginReceiptActivity(owner.payload); updateComposer();
  try { attachments = await attachmentsFromQueuedMessage(message); }
  catch (error) { receiptNotice(owner, error.message || "无法读取排队消息的图片，请刷新后重试", true); return; }
  finally { finishActivity(); updateComposer(); }
  if (selectionVersion !== version || selectedId !== threadId || thread?.id !== threadId
      || session?.device?.id !== deviceId
      || (generation !== null && typeof recoveryGeneration !== "undefined" && recoveryGeneration !== generation)
      || editingMessage || editingQueuedMessage !== priorEdit || busy || stopping || pending || queuedActionBusy.size > 0
      || !connected || threadReadOnly(threadId)) return;
  if (priorEdit) rememberQueuedMessageEdit();
  else rememberDraft();
  const originalImageSources = attachments.filter(attachment => attachment.kind === "remote").map(attachment => attachment.source);
  const imageCount = Array.isArray(message.context?.imageAttachments) ? message.context.imageAttachments.length
    : Array.isArray(message.remoteImages) ? message.remoteImages.length : 0;
  const imageRemoval = (queueCapability("queuedImageRemoval") || queueCapability("queuedImageEditing"))
    && originalImageSources.length === imageCount
    && validQueuedImageSources(originalImageSources);
  const imageEditing = imageRemoval && queueCapability("queuedImageEditing");
  if (message.context?.completeInput === true && queueCapability("queuedDraftEditing")
      && attachments.filter(entry => ["remote-file", "remote-folder"].includes(entry.kind)).length
        !== (message.context.fileAttachments || []).length) {
    notice("原排队文件未完整恢复，尚未取回；请重新核对后编辑。", true); return;
  }
  const initialDraft = queuedMessageInputDraft(message);
  // 压栈时不再把 priorEdit 的完整附件/Skill 重复复制到 backup，避免嵌套链导致 sessionStorage O(N^2) 膨胀；
  // starting 态回显由 restoreQueuedMessageEdit 直接读取 previousEdit。
  const backup = priorEdit
    ? { text: priorEdit.text, skills: [], attachments: [], goalMode: null }
    : snapshotDraft();
  const edit = {
    threadId, editId: randomId(), deviceId: session.device.id, state: "starting",
    message: { id: message.id, clientUserMessageId: message.clientUserMessageId, createdAt: message.createdAt },
    originalText: queueMessageText(message), ...initialDraft,
    initialText: initialDraft.text,
    initialSkills: (initialDraft.skills || []).map(skill => ({
      ...skill,
      _offset: Math.min(initialDraft.text.length, Math.max(0, Number.isFinite(skill._offset) ? skill._offset : 0))
    })).sort((left, right) => (left._offset ?? 0) - (right._offset ?? 0)),
    initialAttachmentKeys: typeof queuedEditAttachmentKeys === "function" ? queuedEditAttachmentKeys(attachments) : [],
    completeInput: message.context?.completeInput === true && queueCapability("queuedDraftEditing"),
    attachments, originalImageSources, imageRemoval, imageEditing,
    backup, previousEdit: priorEdit,
    model: priorEdit ? (priorEdit.model || "") : selectedModel,
    effort: priorEdit ? (priorEdit.effort || "") : selectedEffort,
    // 连续编辑继承首次离开普通草稿时的模型版本，确保编辑 A 期间用户新选的模型不被切到 B 时清空或覆盖。
    modelChoiceVersion: priorEdit ? priorEdit.modelChoiceVersion : modelChoiceVersion
  };
  queuedEdits.set(threadId, edit);
  try { persistQueuedEdits(true); }
  catch (error) {
    if (priorEdit) queuedEdits.set(threadId, priorEdit);
    else queuedEdits.delete(threadId);
    notice(error.message, true); return;
  }
  // 新栈顶已包含 previousEdit 全量状态，清理旧栈顶在 IndexedDB 中的独立冗余副本。
  if (priorEdit && typeof persistQueuedEditDraft === "function")
    void persistQueuedEditDraft(priorEdit, true).catch(() => {});
  setEditingQueuedMessage(edit);
  closePopup(); closeComposerMenus();
  await requestQueuedMessageEdit(edit);
}
async function requestQueuedMessageEdit(edit) {
  if (!edit || edit.state !== "starting" || edit.deviceId !== session?.device.id) return;
  const payload = {
    threadId: edit.threadId, messageId: edit.message.id, editId: edit.editId, originalText: edit.originalText,
    clientUserMessageId: edit.message.clientUserMessageId, createdAt: edit.message.createdAt,
    ...(edit.imageRemoval ? { expectedImageSources: edit.originalImageSources } : {})
  };
  if (busy || stopping || pending || !connected || threadReadOnly(edit.threadId)) {
    if (!receiptForPayload(payload)) finishQueuedMessageEdit(edit);
    updateComposer();
    return;
  }
  const readVersion = queueVersion;
  const owner = captureReceiptOwner(payload), finishActivity = beginReceiptActivity(payload); updateComposer();
  try {
    const result = await mutate("beginQueuedEdit", payload, { reliable: true });
    completeQueuedEditAction("beginQueuedEdit", payload, result, readVersion);
  } catch (error) {
    if (!receiptForPayload(payload)) finishQueuedMessageEdit(edit);
    reportMutationError(error, owner);
  } finally { finishActivity(); updateComposer(); }
  if (editingQueuedMessage === edit && edit.state === "editing") {
    $("#prompt").focus({ preventScroll: true });
    setPromptSelection($("#prompt"), $("#prompt").value.length);
    if (typeof resizeComposerInput === "function") resizeComposerInput({ followEnd: true });
  }
}
export function finishQueuedMessageEdit(edit, { preserveDraft = false } = {}) {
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
  const draft = preserveDraft ? editingQueuedMessage === edit && selectedId === edit.threadId ? snapshotDraft()
    : { text: edit.text, skills: edit.skills || [], attachments: edit.attachments || [], goalMode: null } : null;
  const previous = edit.previousEdit
    && (typeof validQueuedMessageEdit !== "function" || validQueuedMessageEdit(edit.previousEdit))
    ? edit.previousEdit : null;
  if (isHead) {
    if (previous) {
      if (edit.modelChoiceVersion != null && edit.modelChoiceVersion !== modelChoiceVersion)
        previous.modelChoiceVersion = -1;
      queuedEdits.set(edit.threadId, previous);
    } else queuedEdits.delete(edit.threadId);
  } else {
    parent.previousEdit = previous;
  }
  // 先保存冲突稿，再移除编辑恢复记录；保存失败仍留原记录，不能以空队列当作丢稿理由。
  const preserved = draft && !inputDraftEmpty(draft) ? preserveEndedQueuedDraft(edit, draft) : Promise.resolve();
  void preserved.then(() => persistQueuedEditDraft(edit, true)).catch(error => notice(error.message, true));
  if (selectedId === edit.threadId && thread?.id === edit.threadId) {
    thread.queuedEdits = (thread.queuedEdits || []).filter(value => value.editId !== edit.editId);
    if (notifiedQueueEdits) setNotifiedQueueEdits(notifiedQueueEdits.filter(value => value.editId !== edit.editId));
  }
  // 取回前的普通草稿已经单独保存；结束编辑不能把旧 backup 回写覆盖其他窗口的新稿。
  persistQueuedEdits();
  if (edit.threadId !== selectedId) {
    const remaining = queuedEdits.get(edit.threadId);
    if (remaining && typeof persistQueuedEditDraft === "function")
      void persistQueuedEditDraft(remaining).catch(() => {});
  }
  if (editingQueuedMessage === edit) {
    if (previous) {
      // 参考 Codex App：当前排队消息提交或撤销后，自动弹出并恢复上一条未完成的排队编辑。
      setEditingQueuedMessage(previous);
      if (selectedId === edit.threadId && $("#prompt")) {
        if (typeof restoreQueuedMessageEdit === "function") restoreQueuedMessageEdit({ preserveModelVersion: true });
        if (!previous.completeInput && thread?.id === edit.threadId && typeof hydrateQueuedMessageEdit === "function") {
          const summary = thread.queuedEdits?.find(item => item.editId === previous.editId && item.message);
          if (summary?.message) void hydrateQueuedMessageEdit(previous, summary.message);
        }
      }
    } else {
      setEditingQueuedMessage(null);
      if (selectedId === edit.threadId && $("#prompt")) {
        restoreDraft(edit.threadId);
        // 用户要求模型/深度只供后续新发送使用；队列编辑结束不能把期间的新选择恢复为旧值。
        if (edit.modelChoiceVersion == null || edit.modelChoiceVersion === modelChoiceVersion) {
          setSelectedModel(edit.model || ""); setSelectedEffort(edit.effort || "");
        }
      }
    }
  }
}
export function completeQueuedEditAction(action, payload, result, readVersion) {
  const edit = typeof queuedEditById === "function"
    ? queuedEditById(payload.threadId, payload.editId) : queuedEdits.get(payload.threadId);
  if (edit) edit.completing = true;
  try { applyQueuedSendResult(payload.threadId, result, readVersion); }
  finally { if (edit) edit.completing = false; }
  if (!edit || edit.editId !== payload.editId || edit.deviceId !== session?.device.id) { updateComposer(); return; }
  if (action === "beginQueuedEdit" && !["committed", "canceled"].includes(result?.editState)) {
    // 用户要求与 Codex 一致：取回后作为未发送输入，不显示编辑提示或取消按钮；
    // 未再次点击发送就不恢复队列，原位置仅在 editQueued 提交时使用；可按 Ctrl+Z 撤销取回原位放回队列。
    edit.state = "editing";
    if (editingQueuedMessage === edit && selectedId === edit.threadId) {
      $("#prompt").value = edit.text;
      setSelectedSkills((edit.skills || []).map(skill => ({ ...skill }))); setSelectedGoal(null);
      setSelectedScheduledAt(null);
      // 仅首次从普通草稿进入队列编辑且期间未更改模型时清空局部模型选择；连续切换编辑 B 不得清空用户在 A 期间新选的模型。
      if (!edit.previousEdit && (edit.modelChoiceVersion == null || edit.modelChoiceVersion === modelChoiceVersion))
        setSelectedModel(setSelectedEffort(""));
      setComposerAttachments(edit.attachments || [],
        { readOnly: edit.imageEditing !== true, removableRemote: edit.imageRemoval === true });
      renderSelectedSkills();
      // 先完成 DOM 与附件组件规范化再采集基线，确保逆序多 Skill 或组件过滤后的附件与 snapshotDraft 完全一致。
      const baseline = typeof snapshotDraft === "function" ? snapshotDraft() : null;
      if (baseline) {
        edit.initialText = baseline.text;
        edit.initialSkills = (baseline.skills || []).map(skill => ({ ...skill }));
        edit.initialAttachmentKeys = typeof queuedEditAttachmentKeys === "function"
          ? queuedEditAttachmentKeys(baseline.attachments) : [];
      } else {
        edit.initialText = edit.text;
        edit.initialSkills = (edit.skills || []).map(skill => ({
          ...skill,
          _offset: Math.min(edit.text.length, Math.max(0, Number.isFinite(skill._offset) ? skill._offset : 0))
        })).sort((left, right) => (left._offset ?? 0) - (right._offset ?? 0));
        edit.initialAttachmentKeys = typeof queuedEditAttachmentKeys === "function" ? queuedEditAttachmentKeys(edit.attachments) : [];
      }
    } else {
      edit.initialText = edit.text;
      edit.initialSkills = (edit.skills || []).map(skill => ({
        ...skill,
        _offset: Math.min(edit.text.length, Math.max(0, Number.isFinite(skill._offset) ? skill._offset : 0))
      })).sort((left, right) => (left._offset ?? 0) - (right._offset ?? 0));
      edit.initialAttachmentKeys = typeof queuedEditAttachmentKeys === "function" ? queuedEditAttachmentKeys(edit.attachments) : [];
    }
    persistQueuedEdits();
  } else finishQueuedMessageEdit(edit, { preserveDraft: action === "editQueued"
    && edit.submittedRevision != null && edit.draftRevision !== edit.submittedRevision });
  updateComposer();
}
export async function submitQueuedMessageEdit() {
  const edit = editingQueuedMessage;
  if (!edit || edit.state !== "editing" || busy || stopping || pending || threadReadOnly(edit.threadId) || !connected
      || edit.hydrating || edit.threadId !== selectedId || thread?.id !== selectedId) return;
  const draft = snapshotDraft(), content = composerInputContent(draft, { queueEdit: true });
  const { prompt } = content;
  const agyGoalControlError = typeof antigravityUnsupportedGoalControl === "function"
    ? antigravityUnsupportedGoalControl(draft.text) : "";
  if (agyGoalControlError) { notice(agyGoalControlError, true); return; }
  if (composerAttachmentsLoading()) { notice("附件正在读取，请稍后发送"); return; }
  if (!prompt && !composerHasAttachments()) { notice("请输入消息或保留至少一张图片", true); return; }
  const images = edit.imageEditing ? content.images : [];
  const files = content.files;
  if (images.some(image => image.staged) && (isClaude() || isAntigravity() || session.capabilities?.desktopCodexImageInput !== true)) {
    notice("原图只能在支持原图发送的本机 Codex 会话使用，修改已保留。", true);
    return;
  }
  if (files.length && session.capabilities?.localFileInput !== true) {
    notice("请更新 Elves 与 Harness 后发送文件和文件夹，附件已保留。", true);
    return;
  }
  if (images.length && !queueCapability("queuedImageEditing")) {
    notice("当前运行的服务尚不支持编辑队列图片，修改已保留，请更新程序后再发送。", true);
    return;
  }
  if ((draft.skills?.length || content.retainedFileSources.length) && (!edit.completeInput || !queueCapability("queuedDraftEditing"))) {
    notice("当前服务尚不支持完整队列编辑，请更新后重试；Skill 和附件已保留。", true); return;
  }
  edit.submittedRevision = (edit.draftRevision || 0) + 1;
  try { rememberQueuedMessageEdit(true); }
  catch (error) { notice(error.message, true); return; }
  const { threadId, message } = edit, messageId = message.id;
  const key = `${threadId}:${messageId}`, readVersion = queueVersion;
  if (queuedActionBusy.has(key)) return;
  queuedActionBusy.add(key);
  const owner = captureReceiptOwner({ threadId }), finishActivity = beginReceiptActivity(owner.payload);
  const payload = {
    threadId,
    editId: edit.editId,
    prompt,
    ...(edit.imageRemoval ? { retainedImageSources: composerRemoteAttachmentSources() } : {}),
    ...(images.length ? { images } : {}),
    ...(files.length ? { files } : {}),
    ...(edit.completeInput && queueCapability("queuedDraftEditing")
      ? { skills: content.skills, composerDraft: content.composerDraft, retainedFileSources: content.retainedFileSources,
        files: content.files } : {})
  };
  try {
    // 继续使用取回时的 editId，让服务端按原队列位置提交，不能作为一条新消息追加。
    const request = mutate("editQueued", payload, { reliable: true });
    updateComposer();
    const result = await request;
    completeQueuedEditAction("editQueued", payload, result, readVersion);
    if (selectedId === threadId) $("#prompt").focus({ preventScroll: true });
  } catch (error) {
    reportMutationError(error, owner);
  } finally {
    queuedActionBusy.delete(key);
    finishActivity(); updateComposer();
  }
}
function sameQueuedSkills(left = [], right = []) {
  if (left.length !== right.length) return false;
  const order = list => list.map(skill => ({
    name: skill?.name || "", path: skill?.path || "", offset: Number.isFinite(skill?._offset) ? skill._offset : 0
  })).sort((a, b) => a.offset - b.offset || a.name.localeCompare(b.name) || a.path.localeCompare(b.path));
  const a = order(left), b = order(right);
  return a.every((skill, index) => skill.name === b[index].name && skill.path === b[index].path && skill.offset === b[index].offset);
}
function queuedEditUnmodified(edit, draft) {
  const initialText = typeof edit.initialText === "string" ? edit.initialText : edit.originalText;
  if (draft.text !== initialText) return false;
  const initialSkills = Array.isArray(edit.initialSkills) ? edit.initialSkills : [];
  if (!sameQueuedSkills(draft.skills || [], initialSkills)) return false;
  if (Array.isArray(edit.initialAttachmentKeys)) {
    const currentKeys = queuedEditAttachmentKeys(draft.attachments || []);
    if (currentKeys.length !== edit.initialAttachmentKeys.length
        || currentKeys.some((key, index) => key !== edit.initialAttachmentKeys[index])) return false;
  } else if ((draft.attachments || []).length > 0 || (edit.originalImageSources || []).length > 0) {
    // 升级前的旧存档不含 initialAttachmentKeys：若涉及任何附件则保守拒绝自动放回，防止误丢附件改动。
    return false;
  }
  return true;
}
// 参考 Codex App（DiD0.zB）：刚取回排队消息或已撤销全部文字改动回到初始基线后，
// 再按 Ctrl+Z 自动调用 cancelQueuedEdit 将该条消息放回队列原位，并恢复上一条编辑或普通草稿。
export async function undoQueuedMessageEdit() {
  const edit = editingQueuedMessage;
  if (!edit || edit.state !== "editing" || edit.hydrating || busy || stopping || pending
      || !connected || threadReadOnly(edit.threadId) || edit.threadId !== selectedId
      || thread?.id !== selectedId || queuedActionBusy.size > 0
      || (typeof $ === "function" && $("#prompt")?.disabled)
      || (typeof composerAttachmentsLoading === "function" && composerAttachmentsLoading())
      || (typeof threadDeletionLocked === "function" && threadDeletionLocked())
      || (typeof sessionInstanceEnabled === "function" && typeof activeInstanceId === "function"
        && !sessionInstanceEnabled(activeInstanceId()))) return false;
  const draft = snapshotDraft();
  if (!queuedEditUnmodified(edit, draft)) return false;
  const { threadId, message } = edit, key = `${threadId}:${message.id}`, readVersion = queueVersion;
  queuedActionBusy.add(key);
  const payload = { threadId, editId: edit.editId };
  const owner = captureReceiptOwner(payload), finishActivity = beginReceiptActivity(payload);
  try {
    const request = mutate("cancelQueuedEdit", payload, { reliable: true });
    updateComposer();
    const result = await request;
    completeQueuedEditAction("cancelQueuedEdit", payload, result, readVersion);
    receiptNotice(owner, "排队消息已放回队列");
    if (selectedId === threadId && $("#prompt")) {
      $("#prompt").focus({ preventScroll: true });
      setPromptSelection($("#prompt"), $("#prompt").value.length);
      if (typeof resizeComposerInput === "function") resizeComposerInput({ followEnd: true });
    }
    return true;
  } catch (error) {
    reportMutationError(error, owner);
    return false;
  } finally {
    queuedActionBusy.delete(key);
    finishActivity(); updateComposer();
  }
}
// 参考 Codex App（ArrowUp）：输入框为空且未处于消息/队列编辑时，按上方向键快捷取回最后一条可编辑的排队消息。
export function maybeEditLastQueuedMessageFromKeydown() {
  if (creating || !selectedId || thread?.id !== selectedId || !connected || threadReadOnly(selectedId)
      || busy || stopping || pending || editingMessage || editingQueuedMessage || queuedActionBusy.size > 0
      || (typeof $ === "function" && $("#prompt")?.disabled)
      || (typeof composerAttachmentsLoading === "function" && composerAttachmentsLoading())
      || (typeof threadDeletionLocked === "function" && threadDeletionLocked())
      || (typeof sessionInstanceEnabled === "function" && typeof activeInstanceId === "function"
        && !sessionInstanceEnabled(activeInstanceId()))) return false;
  if (thread.backend === "claude" && thread.capabilities?.remoteQueue !== true) return false;
  if (!inputDraftEmpty(snapshotDraft())) return false;
  const messages = Array.isArray(thread.queuedMessages) ? thread.queuedMessages : [];
  for (let index = messages.length - 1; index >= 0; --index) {
    const message = messages[index];
    if (!message || !message.id || message.action === "compact" || message.remoteDeliveryState === "accepted"
        || confirmedSendDisplayFor(message)
        || (message.submission?.status && message.submission.status !== "queued")
        || typeof message.clientUserMessageId !== "string" || !Number.isFinite(message.createdAt)) continue;
    void beginQueuedMessageEdit(selectedId, message);
    return true;
  }
  return false;
}
