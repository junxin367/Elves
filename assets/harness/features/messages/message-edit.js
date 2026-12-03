// 已发送消息的编辑：进入/取消编辑、编辑器与提交。

import { createButton, setButtonLoading } from "../../ui/button.js";
import { $, element } from "../../ui/dom.js";
import { icon } from "../../ui/icons.js";
import { notice } from "../../ui/notice.js";
import {
  closeComposerMenus, loadSidebar, mutate, renderMessages, scheduleMessages, selectThread,
  updateComposer
} from "../../core/actions.js";
import {
  busy, connected, selectedId, selectionVersion, session, stopping, thread, turns
} from "../../core/state.js";
import { randomId } from "../../core/util.js";
import { rememberDraft } from "../composer/drafts.js";
import { currentModelId } from "../composer/model-choice.js";
import { selectedEffort, selectedModel } from "../composer/options-state.js";
import { promptPlainText, resizeEditorInput, writePromptContent } from "../composer/prompt-editor.js";
import { compactionLocked } from "../conversation/compaction.js";
import { pending, reportMutationError } from "../conversation/pending-state.js";
import { beginReceiptActivity, captureReceiptOwner } from "../conversation/receipt-context.js";
import { messageCopyText } from "./user-content.js";
import { clearSentMessageDisplays } from "../queue/sent-display.js";
import { editingQueuedMessage, queuedActionBusy } from "../queue/state.js";
import { antigravityUnsupportedGoalControl } from "../goal/state.js";
import { threadSentMessageEditAllowed } from "../session/action-capabilities.js";
import { antigravityThreadId, claudeThreadId, isActiveThread, threadReadOnly } from "../session/capabilities.js";

export let editingMessage = null;
export function setEditingMessage(value) { return editingMessage = value; }
export function beginMessageEdit(threadId, item) {
  const metadata = item.messageMetadata;
  if (threadId !== selectedId || thread?.id !== threadId || metadata?.editable !== true
      || threadReadOnly(threadId) || !threadSentMessageEditAllowed(threadId)
      || !connected || busy || stopping || pending || compactionLocked() || isActiveThread()) return;
  if (editingMessage || editingQueuedMessage) { (editingMessage?.input || $("#prompt")).focus(); return; }
  rememberDraft();
  const text = messageCopyText(item);
  const needsClientId = thread.capabilities?.messageEditHistory === true
    || session?.capabilities?.queueSendRecovery === true
    || antigravityThreadId(threadId) || claudeThreadId(threadId);
  editingMessage = {
    threadId, turnId: metadata.turnId, messageId: metadata.messageId,
    text, originalText: text, error: "", submitting: false, progressStage: "",
    ...(thread.editHistoryHead ? { historyHead: thread.editHistoryHead } : {}),
    ...(needsClientId ? { clientUserMessageId: randomId() } : {})
  };
  closeComposerMenus(); updateComposer(); renderMessages();
  editingMessage.input?.focus({ preventScroll: true });
}
export function cancelMessageEdit({ focus = true } = {}) {
  if (!editingMessage) return;
  editingMessage = null;
  updateComposer(); scheduleMessages();
  if (focus) $("#prompt")?.focus({ preventScroll: true });
}
function editProgressText(stage) {
  switch (stage) {
    case "rewinding": return "正在回退本轮，请勿重复发送。";
    case "reconnecting": return "正在重新连接，请勿重复发送。";
    case "sending": return "正在发送并确认送达，请勿重复发送。";
    default: return "正在确认送达，请勿重复发送。";
  }
}
export function applyMessageEditProgress(threadId, stage) {
  if (!editingMessage || editingMessage.threadId !== threadId) return;
  const next = typeof stage === "string" ? stage : "";
  if (editingMessage.progressStage === next) return;
  editingMessage.progressStage = next;
  updateMessageEditor();
}
function messageEditStale(edit) {
  if (thread?.capabilities?.messageEditHistory === true) {
    // Codex 和 Claude 均保留开始编辑时的原生历史头；其他端新增内容后需重新核对编辑目标。
    const item = turns.get(edit.turnId)?.items?.find(item => item.id === edit.messageId && item.type === "userMessage");
    return !edit.historyHead || edit.historyHead !== thread.editHistoryHead || item?.messageMetadata?.editable !== true;
  }
  return (Object.hasOwn(thread || {}, "editableMessage")
      && (thread.editableMessage?.turnId !== edit.turnId || thread.editableMessage?.messageId !== edit.messageId))
    || Boolean(edit.historyHead && thread?.editHistoryHead && edit.historyHead !== thread.editHistoryHead);
}
export function updateMessageEditor({ followEnd = false } = {}) {
  const edit = editingMessage;
  if (!edit?.form) return;
  resizeEditorInput(edit.input, { followEnd });
  const submitting = Boolean(
    edit.submitting
    || (pending && pending.action === "editMessage" && pending.payload?.threadId === edit.threadId)
  );
  const locked = busy || !!pending || submitting;
  const stale = messageEditStale(edit);
  const unavailable = !connected || threadReadOnly(edit.threadId) || !threadSentMessageEditAllowed(edit.threadId)
    || stopping || compactionLocked() || isActiveThread() || stale;
  const unsupportedModelSettings = !!(selectedModel && selectedModel !== thread?.model
    || selectedEffort && selectedEffort !== thread?.reasoningEffort)
    && thread?.capabilities?.messageEditModelSettings !== true && session?.capabilities?.messageEditModelSettings !== true;
  const sendDisabled = locked || unavailable || unsupportedModelSettings || !edit.text.trim();
  edit.form.setAttribute("aria-busy", String(locked));
  edit.input.readOnly = locked || unavailable;
  // 遵循 DESIGN.md 第 30/49 条：提交期间对编辑区发送按钮启用锁宽 loading 态，避免按钮尺寸跳动与重复提交。
  if (typeof setButtonLoading === "function") {
    setButtonLoading(edit.send, submitting, { busyLabel: "正在提交修改后的消息", disabled: sendDisabled });
  } else {
    edit.send.disabled = sendDisabled;
  }
  edit.cancel.disabled = locked;
  const inProgress = submitting || !!pending;
  edit.status.classList?.toggle?.("error-text", !inProgress);
  edit.status.textContent = inProgress ? editProgressText(edit.progressStage) : edit.error
    || (unsupportedModelSettings ? "当前服务版本不支持编辑消息时切换模型或思考深度，请更新程序后再发送。"
      : unavailable ? "会话状态已变化，暂不能重新发送。可取消后重新编辑。" : "");
  edit.status.hidden = !edit.status.textContent;
  // 用户要求（2026-12-02）：优先不回退工作区文件，但若对接引擎回退会连带回滚文件（如 Antigravity /rewind，
  // 服务端声明 messageEditRevertsFiles: true），须在编辑框按钮行左侧明确提示；存在状态/错误提示时让位于状态文本。
  if (edit.hint) {
    edit.hint.hidden = thread?.capabilities?.messageEditRevertsFiles !== true || !!edit.status.textContent;
  }
  // 无障碍关联：仅在提示或状态可见时通过 aria-describedby 指向当前可见节点，确保键盘/读屏提交前可感知文件回退风险。
  const describedBy = !edit.status.hidden && edit.status.id
    ? edit.status.id
    : edit.hint && !edit.hint.hidden && edit.hint.id
      ? edit.hint.id : "";
  for (const control of [edit.input, edit.send]) {
    if (describedBy) control.setAttribute("aria-describedby", describedBy);
    else control.removeAttribute("aria-describedby");
  }
}
export function messageEditor() {
  const edit = editingMessage;
  if (!edit.form) {
    const form = element("form", "message-editor");
    const input = element("textarea", "message-editor-input");
    input.setAttribute("aria-label", thread?.capabilities?.messageEditHistory === true ? "编辑历史消息" : "编辑最后一条消息");
    input.value = edit.text; input.rows = 2;
    // 行内编辑器的“取消”与“发送”均为带文字按钮，均显式关闭原生 title，保留 aria-label。
    const cancel = createButton({
      label: "取消", accessibleLabel: "取消编辑消息", title: false, variant: "secondary", size: "sm", compact: true,
      className: "message-editor-cancel", onClick: () => cancelMessageEdit(),
    });
    const send = createButton({
      label: "发送", accessibleLabel: "发送修改后的消息", title: false, variant: "primary", size: "sm", compact: true,
      type: "submit", className: "message-editor-send",
    });
    const actions = element("div", "message-editor-actions");
    // 用户要求（2026-12-02）：当所对接引擎编辑提交会回退工作区文件时，在按钮行左侧给出明确提示；
    // Codex/Claude 等不回退文件的引擎默认隐藏该节点，保持原有简洁布局。
    // 图标由独立首行等高容器 .message-editor-hint-icon 承载，不给 .ui-icon 自身加边距（遵循 DESIGN.md 第 12.1 条）。
    const hint = element("small", "message-editor-hint");
    hint.id = `message-editor-hint-${randomId()}`;
    const hintIcon = element("span", "message-editor-hint-icon");
    hintIcon.append(icon("warning"));
    hint.append(hintIcon, element("span", "", "提交会回退本轮已修改的文件"));
    hint.hidden = true;
    const status = element("small", "message-editor-status error-text");
    status.id = `message-editor-status-${randomId()}`;
    status.setAttribute("role", "status"); status.hidden = true;
    actions.append(hint, status, cancel, send);
    form.append(input, actions);
    form.onsubmit = event => { event.preventDefault(); void submitMessageEdit(); };
    // 历史消息编辑与主输入框共用滚动约束：实际输入才跟随末尾，状态刷新及撤销不改变阅读位置。
    input.oninput = event => {
      edit.text = input.value; edit.error = "";
      updateMessageEditor({ followEnd: !["historyUndo", "historyRedo"].includes(event.inputType) });
    };
    input.onkeydown = event => {
      if (event.isComposing) return;
      if (event.key === "Escape" && !busy && !pending) { event.preventDefault(); cancelMessageEdit(); }
      else if (event.key === "Enter" && (event.ctrlKey || event.metaKey)) {
        event.preventDefault(); void submitMessageEdit();
      }
    };
    Object.assign(edit, { form, input, send, cancel, status, hint });
  }
  updateMessageEditor();
  return edit.form;
}
export function queuedEditSubmittingAction() {
  const edit = editingQueuedMessage;
  if (edit?.state !== "editing" || !busy || edit.threadId !== selectedId
      || !queuedActionBusy.has(`${edit.threadId}:${edit.message.id}`)
      || pending?.deviceId !== session?.device.id || pending?.payload?.threadId !== edit.threadId
      || pending.payload.editId !== edit.editId) return "";
  return ["cancelQueuedEdit", "editQueued"].includes(pending.action) ? pending.action : "";
}
async function submitMessageEdit() {
  const edit = editingMessage;
  if (!edit || busy || stopping || pending || threadReadOnly(edit.threadId) || !threadSentMessageEditAllowed(edit.threadId) || !connected
      || edit.threadId !== selectedId || thread?.id !== selectedId || compactionLocked() || isActiveThread()) return;
  if (messageEditStale(edit)) {
    edit.error = thread.capabilities?.messageEditHistory === true
      ? "会话历史已变化，请取消后重新编辑。" : "最后一条消息已变化，请取消后重新编辑。";
    updateMessageEditor(); return;
  }
  const prompt = edit.text.trim(), version = selectionVersion;
  if (!prompt) { notice("请输入修改后的消息"); return; }
  const agyGoalControlError = antigravityThreadId(edit.threadId)
    && typeof antigravityUnsupportedGoalControl === "function"
    ? antigravityUnsupportedGoalControl(prompt) : "";
  if (agyGoalControlError) {
    edit.error = agyGoalControlError;
    updateMessageEditor();
    return;
  }
  const model = selectedModel || (selectedEffort ? currentModelId() : ""), reasoningEffort = selectedEffort;
  const modelSettingsSupported = thread.capabilities?.messageEditModelSettings === true
    || session.capabilities?.messageEditModelSettings === true;
  if (!modelSettingsSupported && (selectedModel && selectedModel !== thread.model
      || selectedEffort && selectedEffort !== thread.reasoningEffort)) {
    updateMessageEditor(); return;
  }
  edit.error = "";
  edit.submitting = true;
  edit.progressStage = "";
  closeComposerMenus();
  const owner = captureReceiptOwner({ threadId: edit.threadId }), finishActivity = beginReceiptActivity(owner.payload);
  updateComposer();
  updateMessageEditor();
  try {
    if (editingMessage !== edit || selectedId !== edit.threadId || version !== selectionVersion
        || threadReadOnly(edit.threadId) || !threadSentMessageEditAllowed(edit.threadId)
        || !connected || compactionLocked() || isActiveThread())
      throw new Error("会话状态已变化，请重新核对后编辑");
    await mutate("editMessage", {
      threadId: edit.threadId, turnId: edit.turnId, messageId: edit.messageId, prompt,
      ...(edit.historyHead ? { historyHead: edit.historyHead } : {}),
      ...(edit.clientUserMessageId ? { clientUserMessageId: edit.clientUserMessageId } : {}),
      ...(modelSettingsSupported && model ? { model } : {}),
      ...(modelSettingsSupported && reasoningEffort ? { reasoningEffort } : {})
    }, { reliable: true });
    clearSentMessageDisplays(edit.threadId, { retire: true });
    if (editingMessage === edit) cancelMessageEdit({ focus: false });
    if (version === selectionVersion && selectedId === edit.threadId)
      await selectThread(edit.threadId, { closeSidebar: false, force: true });
    // 用户要求（2026-12-03）优化历史消息编辑响应速度：
    // 主会话详情同步完成后立即结束活动锁与编辑态，侧栏列表改为后台异步刷新，不再阻塞用户继续操作。
    void Promise.resolve(loadSidebar(null, { fresh: true })).catch(() => {});
  } catch (error) {
    // 若历史已被引擎回退（目标轮次已从 turns 移除或后端明确回报“历史已回退”）但后续发送失败，
    // 不得保留指向已消失轮次的幽灵编辑态锁死主输入框：自动退出行内编辑、将编辑文字回填至空主输入框并强刷会话。
    const revertedOutOfView = editingMessage === edit && !error.pendingFeedback
      && (!turns.has(edit.turnId) || /历史已回退/.test(String(error.message || "")));
    if (revertedOutOfView) {
      const preserved = edit.text;
      cancelMessageEdit({ focus: false });
      const promptEl = $("#prompt");
      const currentPromptText = promptEl
        ? (typeof promptPlainText === "function" ? promptPlainText(promptEl) : String(promptEl.value ?? promptEl.textContent ?? ""))
        : "";
      const hasInlineToken = Boolean(promptEl?.querySelector?.(".inline-skill, .inline-goal, .inline-scheduled"));
      if (version === selectionVersion && selectedId === edit.threadId
          && preserved.trim() && promptEl && !currentPromptText.trim() && !hasInlineToken
          && typeof writePromptContent === "function") {
        try {
          writePromptContent(promptEl, preserved, [], false, null);
          rememberDraft();
        } catch {}
      }
      notice(error.message || "历史已回退，修改后的消息未发送，可直接重新发送", true);
      if (version === selectionVersion && selectedId === edit.threadId)
        void Promise.resolve(selectThread(edit.threadId, { closeSidebar: false, force: true })).catch(() => {});
    } else if (editingMessage === edit && !error.pendingFeedback) {
      edit.error = error.message;
    } else {
      reportMutationError(error, owner);
    }
  }
  finally {
    edit.submitting = false;
    edit.progressStage = "";
    finishActivity();
    updateComposer();
    updateMessageEditor();
  }
}
