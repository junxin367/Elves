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
import { busy, connected, selectedId, selectionVersion, session, stopping, thread } from "../../core/state.js";
import { beginReceiptActivity, captureReceiptOwner, receiptNotice } from "../conversation/receipt-context.js";
import { receiptForPayload } from "../conversation/receipt-registry.js";
import { randomId } from "../../core/util.js";
import { restoreDraft, restoreQueuedMessageEdit } from "../composer/draft-restore.js";
import { composerInputContent, queuedMessageInputDraft } from "../composer/input-content.js";
import {
  inputDraftEmpty, persistQueuedEditDraft, persistQueuedEdits, rememberDraft,
  rememberQueuedMessageEdit, snapshotDraft, preserveEndedQueuedDraft
} from "../composer/drafts.js";
import {
  modelChoiceVersion, selectedEffort, selectedModel, setSelectedEffort, setSelectedModel
} from "../composer/options-state.js";
import { setPromptSelection } from "../composer/prompt-editor.js";
import { renderSelectedSkills } from "../composer/selected-skills.js";
import { setSelectedSkills } from "../composer/skill-catalog.js";
import { setSelectedScheduledAt } from "../composer/scheduled-state.js";
import { pending, reportMutationError, validQueuedImageSources } from "../conversation/pending-state.js";
import { antigravityUnsupportedGoalControl } from "../goal/composer.js";
import { setSelectedGoal } from "../goal/state.js";
import { editingMessage } from "../messages/message-edit.js";
import {
  editingQueuedMessage, notifiedQueueEdits, queueMessageText, queueVersion, queuedActionBusy,
  queuedEdits, setEditingQueuedMessage, setNotifiedQueueEdits
} from "./state.js";
import { isAntigravity, isClaude, queueCapability, threadReadOnly } from "../session/capabilities.js";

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
  rememberDraft();
  const edit = {
    threadId: selectedId, editId: summary.editId, deviceId: session.device.id, state: "editing",
    message: { id: summary.messageId }, originalText: summary.originalText || "", text: summary.originalText || "",
    attachments: [], originalImageSources: [], imageRemoval: false,
    backup: snapshotDraft(), model: selectedModel, effort: selectedEffort, modelChoiceVersion,
    skills: [], completeInput: false
  };
  queuedEdits.set(selectedId, edit);
  persistQueuedEdits();
  restoreQueuedMessageEdit();
  if (summary.message) void hydrateQueuedMessageEdit(edit, summary.message);
  return true;
}
async function hydrateQueuedMessageEdit(edit, message) {
  if (message?.context?.completeInput !== true || !queueCapability("queuedDraftEditing", edit.threadId)) return;
  if (hydratedQueuedEdits.has(edit)) return;
  hydratedQueuedEdits.add(edit);
  edit.hydrating = true; updateComposer();
  try {
    const attachments = await attachmentsFromQueuedMessage(message);
    if (queuedEdits.get(edit.threadId) !== edit || edit.deviceId !== session?.device.id) return;
    const sources = attachments.filter(entry => entry.kind === "remote").map(entry => entry.source);
    if (sources.length !== (message.context.imageAttachments || []).length
        || attachments.filter(entry => ["remote-file", "remote-folder"].includes(entry.kind)).length
          !== (message.context.fileAttachments || []).length) throw new Error("原排队附件未完整恢复，请重新核对后编辑");
    // 本地已有修改时只补附件能力，不能以服务端原文覆盖用户刚写的内容。
    if (!(edit.skills || []).length) Object.assign(edit, queuedMessageInputDraft(edit.text === edit.originalText
      ? message : { ...message, text: edit.text, context: { ...message.context, composerDraft: null } }));
    // 旧版已允许图片增删时，本地附件列表已经表达用户修改，不能被服务器原附件重新补满。
    if (!(edit.imageEditing || edit.imageRemoval)) edit.attachments = attachments;
    edit.originalImageSources = sources;
    edit.imageRemoval = edit.imageEditing = edit.completeInput = true;
    edit.hydrating = false;
    persistQueuedEdits();
    if (editingQueuedMessage === edit && selectedId === edit.threadId) restoreQueuedMessageEdit();
  } catch (error) { notice(error.message, true); }
  finally { edit.hydrating = false; updateComposer(); }
}
export async function beginQueuedMessageEdit(threadId, message) {
  const messageId = message?.id;
  if (!threadId || !messageId || selectedId !== threadId || thread?.id !== threadId
      || typeof message.clientUserMessageId !== "string" || !Number.isFinite(message.createdAt)
      || threadReadOnly(threadId) || !connected || busy || stopping || pending
      || queuedActionBusy.has(`${threadId}:${messageId}`)) return;
  if (editingMessage || editingQueuedMessage) { $("#prompt").focus(); return; }
  const version = selectionVersion;
  let attachments;
  const owner = captureReceiptOwner({ threadId }), finishActivity = beginReceiptActivity(owner.payload); updateComposer();
  try { attachments = await attachmentsFromQueuedMessage(message); }
  catch (error) { receiptNotice(owner, error.message || "无法读取排队消息的图片，请刷新后重试", true); return; }
  finally { finishActivity(); updateComposer(); }
  if (selectionVersion !== version || selectedId !== threadId || thread?.id !== threadId
      || editingMessage || editingQueuedMessage || pending || !connected || threadReadOnly(threadId)) return;
  rememberDraft();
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
  const edit = {
    threadId, editId: randomId(), deviceId: session.device.id, state: "starting",
    message: { id: message.id, clientUserMessageId: message.clientUserMessageId, createdAt: message.createdAt },
    originalText: queueMessageText(message), ...queuedMessageInputDraft(message),
    completeInput: message.context?.completeInput === true && queueCapability("queuedDraftEditing"),
    attachments, originalImageSources, imageRemoval, imageEditing,
    backup: snapshotDraft(), model: selectedModel, effort: selectedEffort, modelChoiceVersion
  };
  queuedEdits.set(threadId, edit);
  try { persistQueuedEdits(true); }
  catch (error) { queuedEdits.delete(threadId); notice(error.message, true); return; }
  setEditingQueuedMessage(edit);
  closePopup(); closeComposerMenus();
  await requestQueuedMessageEdit(edit);
}
async function requestQueuedMessageEdit(edit) {
  if (!edit || edit.state !== "starting" || busy || pending || !connected || threadReadOnly(edit.threadId)
      || edit.deviceId !== session?.device.id) return;
  const payload = {
    threadId: edit.threadId, messageId: edit.message.id, editId: edit.editId, originalText: edit.originalText,
    clientUserMessageId: edit.message.clientUserMessageId, createdAt: edit.message.createdAt,
    ...(edit.imageRemoval ? { expectedImageSources: edit.originalImageSources } : {})
  };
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
  }
}
export function finishQueuedMessageEdit(edit, { preserveDraft = false } = {}) {
  if (!edit) return;
  if (queuedEdits.get(edit.threadId) !== edit) return;
  const draft = preserveDraft ? editingQueuedMessage === edit && selectedId === edit.threadId ? snapshotDraft()
    : { text: edit.text, skills: edit.skills || [], attachments: edit.attachments || [], goalMode: null } : null;
  queuedEdits.delete(edit.threadId);
  // 先保存冲突稿，再移除编辑恢复记录；保存失败仍留原记录，不能以空队列当作丢稿理由。
  const preserved = draft && !inputDraftEmpty(draft) ? preserveEndedQueuedDraft(edit, draft) : Promise.resolve();
  void preserved.then(() => persistQueuedEditDraft(edit, true)).catch(error => notice(error.message, true));
  if (selectedId === edit.threadId && thread?.id === edit.threadId) {
    thread.queuedEdits = (thread.queuedEdits || []).filter(value => value.editId !== edit.editId);
    if (notifiedQueueEdits) setNotifiedQueueEdits(notifiedQueueEdits.filter(value => value.editId !== edit.editId));
  }
  // 取回前的普通草稿已经单独保存；结束编辑不能把旧 backup 回写覆盖其他窗口的新稿。
  persistQueuedEdits();
  if (editingQueuedMessage === edit) {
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
export function completeQueuedEditAction(action, payload, result, readVersion) {
  const edit = queuedEdits.get(payload.threadId);
  if (edit) edit.completing = true;
  try { applyQueuedSendResult(payload.threadId, result, readVersion); }
  finally { if (edit) edit.completing = false; }
  if (!edit || edit.editId !== payload.editId || edit.deviceId !== session?.device.id) { updateComposer(); return; }
  if (action === "beginQueuedEdit" && !["committed", "canceled"].includes(result?.editState)) {
    // 用户要求与 Codex 一致：取回后作为未发送输入，不显示编辑提示或取消按钮；
    // 未再次点击发送就不恢复队列，原位置仅在 editQueued 提交时使用。
    edit.state = "editing"; persistQueuedEdits();
    if (editingQueuedMessage === edit && selectedId === edit.threadId) {
      $("#prompt").value = edit.text;
      setSelectedSkills((edit.skills || []).map(skill => ({ ...skill }))); setSelectedGoal(null);
      setSelectedScheduledAt(null); setSelectedModel(setSelectedEffort(""));
      setComposerAttachments(edit.attachments || [],
        { readOnly: edit.imageEditing !== true, removableRemote: edit.imageRemoval === true });
      renderSelectedSkills();
    }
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
  if (files.length && (!composerLocalInputsSupported() || session.capabilities?.localFileInput !== true)) {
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
