// 定时发送：时间选择与当前会话的独立定时消息列表。

import { createButton } from "../../ui/button.js";
import { createModalDialog } from "../../ui/dialog.js";
import {
  closeDateTimePicker, createDateTimePicker, setDateTimeBounds, setDateTimeInvalid, setDateTimeValue
} from "../../ui/datetime.js";
import { button, element } from "../../ui/dom.js";
import { icon } from "../../ui/icons.js";
import { activePopup, closePopup, openPopup, renderPopup, togglePopup } from "../../ui/popup.js";
import { notice } from "../../ui/notice.js";
import { closeComposerMenus, mutate, renderSidebar, updateComposer } from "../../core/actions.js";
import * as actionGuards from "../../core/action-guards.js";
import {
  canMainPaneTakeFocus, getConversationPanesForThread, getMainConversationPane, getMainPaneAttachments, getMainPaneRef,
  readMainComposerState, readMainSessionState
} from "../../core/pane-registry.js";
import { getBusy, getConnected, getNativeConnectionVersion, getPageLeaving, session, getStopping } from "../../core/state.js";
import { recoveryStore } from "../../core/stores.js";
import { randomId } from "../../core/util.js";
import { api, receiptResultState } from "../api.js";
import { buildMainComposerGuardSnapshot } from "./composer.js";
import { buildSchedulePresets, maxScheduledAtMs, minScheduledAtMs, scheduleInputValueMs } from "./composer-rules.js";
import { failedInputRecoveries, inputDraftEmpty, persistInputDraft, recoveryGeneration, rememberDraft,
  snapshotDraft, storeDraft, storedDraft } from "./drafts.js";
import { restoreDraft } from "./draft-restore.js";
import { queuedMessageInputDraft } from "./input-content.js";
import { ensureScheduledPromptSpacing, focusPromptEditor, promptSelection } from "./prompt-editor.js";
import { pending, reportMutationError } from "../conversation/pending-state.js";
import { beginReceiptActivity, captureReceiptOwner, receiptActivityForThread } from "../conversation/receipt-context.js";
import { editingMessage } from "../messages/message-edit.js";
import { editingQueuedMessage } from "../queue/state.js";
import { renderSelectedSkills } from "./selected-skills.js";
import { scheduledTimeLabel, setSelectedScheduledAt } from "./scheduled-state.js";
import {
  activeBackend, antigravityThreadId, claudeThreadId, conversationBackend, privateInputScope, threadReadOnly
} from "../session/capabilities.js";
import { activeInstanceId, conversationInstanceId, sessionInstanceEnabled } from "../session/instances.js";
import { threadDeleted, threadDeletionLocked } from "../sidebar/deletion-state.js";

let scheduledMessages = [], scheduledRequest = null, scheduledLoadedThread = null, scheduledLoadedScope = null;
let scheduledReadScope = null;
let scheduledDialog = null, dialogScope = null, dialogTrigger = null;
let dialogPromptSelection = null, dialogRestorePrompt = false;
// 已渲染状态按根元素记录：updateComposer 每次输入都会进入渲染，只比较数组引用和少量状态，
// 不对全部定时消息（含最长 128 KiB 的正文）做 JSON 序列化；重新读取会换新数组，必然重新渲染。
const renderedByRoot = new WeakMap(), noScheduledMessages = [];
// 输入区上下文从上到下固定为普通队列、定时消息、目标，视觉上从底部向上即目标、定时消息、队列。
const statusLabels = { running: "发送中", error: "发送失败", unknown: "结果待确认" };
function scheduledScope() {
  return JSON.stringify([privateInputScope(session), getNativeConnectionVersion(), readMainSessionState().selectedId, readMainSessionState().selectionVersion]);
}
function editingSupported() { return session?.capabilities?.scheduledMessageWithdrawal === true; }
function editBlock(message) {
  if (!editingSupported()) return "当前服务版本不支持编辑定时消息";
  if (!getConnected() || threadReadOnly()) return "当前会话不可编辑";
  if (!message || message.threadId !== readMainSessionState().selectedId) return "定时消息已被删除或已发送";
  if (message.canEdit !== true) return message.editDisabledReason || "定时消息已进入发送流程，无法编辑";
  if (getBusy() || getStopping() || pending || getMainPaneAttachments()?.isLoading?.() === true) return "请等待当前操作完成后再取回";
  if (editingMessage || editingQueuedMessage) return "请先完成当前消息编辑";
  return "";
}

// 内置网页包可能比服务端新（例如 Android 先升级）：服务端未声明能力时不显示入口、不发起读取。
export function scheduledMessagesSupported() {
  return session?.capabilities?.scheduledMessages === true;
}

// ARCH-003 / UI-010 单源门禁：主会话定时发送的打开弹窗与确认时间优先直接复用 composer.js::buildMainComposerGuardSnapshot，
// 并统一经 core/action-guards.js 的 canScheduleMessage 判定（含 deleting、instanceEnabled、activity?.busy/stopping 与完整只读态），
// 确保在「删除锁定 / 实例停用 / 额度受限 + 存在排队消息 / 队列暂停 / 正在运行」等场景下与 + 菜单、发送控制器保持 100% 一致；
// 【向后兼容过渡（计划退役：v0.3.0 或 2026-06-30 前随局部 mock 测试收口至真实 core/action-guards.js 后移除，已在架构优化方向索引退役清理台账登记）】
// 保留 typeof 探测作为局部 mock 或未注入 core/action-guards.js 时的防御性降级兜底。
function buildMainScheduleGuardSnapshot(overrides = {}) {
  if (typeof buildMainComposerGuardSnapshot === "function") {
    return buildMainComposerGuardSnapshot({
      supportsScheduled: scheduledMessagesSupported(),
      ...overrides
    });
  }
  const sessionState = readMainSessionState();
  const composerState = readMainComposerState();
  const creating = sessionState.creating === true;
  const selectedId = creating ? "" : (sessionState.selectedId || "");
  const thread = !creating && sessionState.thread && (!selectedId || sessionState.thread.id === selectedId)
    ? sessionState.thread
    : null;
  const targetId = thread?.id || selectedId;
  // 回归防护（P1-2）：与 composer.js 保持同一解析优先级，避免 creating=true 时 conversationInstanceId(null) 短路 activeInstanceId()。
  const backend = creating
    ? ((typeof activeBackend === "function" ? activeBackend() : "")
      || (typeof conversationBackend === "function" ? conversationBackend(null) : "codex"))
    : (thread?.backend
      || (selectedId && typeof claudeThreadId === "function" && claudeThreadId(selectedId) ? "claude"
        : selectedId && typeof antigravityThreadId === "function" && antigravityThreadId(selectedId) ? "antigravity"
        : (typeof conversationBackend === "function" ? conversationBackend(thread || (selectedId ? { id: selectedId } : null)) : "codex")));
  const deleting = !creating && Boolean(targetId && (
    (typeof threadDeletionLocked === "function" && threadDeletionLocked(targetId))
    || (typeof threadDeleted === "function" && threadDeleted(targetId))
  ));
  const instanceId = (typeof activeInstanceId === "function" ? activeInstanceId() : "")
    || (typeof conversationInstanceId === "function"
      ? conversationInstanceId(thread || (selectedId ? { id: selectedId } : (creating && backend ? { backend } : null)))
      : "");
  const instanceEnabled = typeof actionGuards.resolveInstanceEnabledFlag === "function"
    ? actionGuards.resolveInstanceEnabledFlag(instanceId, sessionInstanceEnabled)
    : (!instanceId || typeof sessionInstanceEnabled !== "function" || sessionInstanceEnabled(instanceId) !== false);
  const activity = !creating && targetId && typeof receiptActivityForThread === "function"
    ? receiptActivityForThread(targetId)
    : null;
  const editingQueued = typeof editingQueuedMessage !== "undefined" ? editingQueuedMessage : null;
  const editingMsg = typeof editingMessage !== "undefined" ? editingMessage : null;
  const rawSnapshot = {
    thread,
    threadId: selectedId || null,
    supportsScheduled: scheduledMessagesSupported(),
    connected: Boolean(getConnected()),
    instanceEnabled,
    deleting,
    readOnly: Boolean(threadReadOnly(selectedId)),
    creating,
    hasThread: Boolean(selectedId && thread),
    backend,
    quotaLimited: Boolean(thread?.quotaLimited),
    goalMode: Boolean(composerState?.selectedGoal),
    editingMessage: Boolean(editingMsg),
    editingQueued: Boolean(editingQueued),
    editingQueuedLoading: Boolean(editingQueued?.state === "starting" || editingQueued?.hydrating),
    // 回归防护（P2-5）：兜底分支与 composer.js 对齐，补齐 composerState.sending / composerState.stopping。
    busySending: Boolean(composerState?.sending || getBusy() || activity?.busy),
    busyStopping: Boolean(composerState?.stopping || getStopping() || activity?.stopping),
    pendingReceipt: Boolean(pending),
    attachmentsLoading: getMainPaneAttachments()?.isLoading?.() === true
  };
  return typeof actionGuards.buildComposerGuardSnapshot === "function"
    ? actionGuards.buildComposerGuardSnapshot(rawSnapshot, overrides)
    : { ...rawSnapshot, ...overrides };
}

export function evaluateMainScheduleGuard(overrides = {}) {
  const snapshot = buildMainScheduleGuardSnapshot(overrides);
  if (typeof actionGuards.canScheduleMessage === "function") {
    return actionGuards.canScheduleMessage(snapshot);
  }
  // 【向后兼容过渡（计划退役：v0.3.0 或 2026-06-30 前）】局部 mock 或未注入 core/action-guards.js 时的防御性降级兜底（规则与 core/action-guards.js 保持一致）。
  if (!snapshot.supportsScheduled) {
    return { allowed: false, code: "scheduled_unsupported", reason: "当前服务暂不支持定时发送" };
  }
  if (snapshot.instanceEnabled === false) {
    return { allowed: false, code: "instance_disabled", reason: "当前会话实例已在设置中停用" };
  }
  if (!snapshot.connected) {
    return { allowed: false, code: "offline", reason: "连接中断，恢复连接后可设置定时发送" };
  }
  if (snapshot.deleting) {
    return { allowed: false, code: "deleting", reason: "此会话正在删除或待核对删除结果" };
  }
  if (snapshot.readOnly) {
    return { allowed: false, code: "read_only", reason: "当前会话仅支持只读查看" };
  }
  if (snapshot.creating || !snapshot.hasThread) {
    return { allowed: false, code: "thread_required", reason: "定时发送仅支持已有会话" };
  }
  if (snapshot.goalMode) {
    return { allowed: false, code: "goal_mode_conflict", reason: "目标模式不支持定时发送，请先取消目标模式" };
  }
  if (snapshot.editingMessage || snapshot.editingQueued || snapshot.editingQueuedLoading) {
    return { allowed: false, code: "editing", reason: "请先完成消息或队列编辑" };
  }
  if (snapshot.busySending) {
    return { allowed: false, code: "busy", reason: "正在发送中，请稍候" };
  }
  if (snapshot.busyStopping) {
    return { allowed: false, code: "stopping", reason: "正在停止当前任务，请稍候" };
  }
  if (typeof snapshot.scheduledAtMs === "number") {
    const now = typeof snapshot.nowMs === "number" ? snapshot.nowMs : Date.now();
    if (!snapshot.scheduledAtMs || snapshot.scheduledAtMs <= now || snapshot.scheduledAtMs > maxScheduledAtMs(now)) {
      return { allowed: false, code: "invalid_schedule_time", reason: "请选择未来 24 小时内的时间" };
    }
  }
  return { allowed: true, code: "allowed", reason: "" };
}

function inputValueMs(value) { return scheduleInputValueMs(value); }
function minScheduledAt() { return minScheduledAtMs(); }
function maxScheduledAt() { return maxScheduledAtMs(); }
function scheduledMessagePresets() { return buildSchedulePresets(); }

function ensureDialog() {
  if (scheduledDialog?.isConnected) return scheduledDialog;
  let input = null;
  const error = element("p", "scheduled-send-error");
  error.setAttribute("role", "status");
  error.setAttribute("aria-live", "polite");
  const modal = createModalDialog({
    id: "scheduled-send-dialog",
    title: "定时发送",
    titleId: "scheduled-send-title",
    className: "scheduled-send-dialog",
    headClassName: "scheduled-send-heading",
    bodyClassName: "scheduled-send-body",
    footClassName: "scheduled-send-actions",
    closeLabel: "关闭定时发送设置",
    closeOnBackdrop: false,
    removeOnClose: false,
    closeMenusOnOpen: false,
    onRequestClose: () => { void closeScheduledDialog(); },
    onClose: () => {
      closeDateTimePicker();
      const sameScope = dialogScope === scheduledScope();
      const restore = dialogRestorePrompt ? dialogPromptSelection : null;
      dialogScope = null; error.textContent = "";
      if (input) setDateTimeInvalid(input, false);
      dialogPromptSelection = null; dialogRestorePrompt = false;
      if (!sameScope) return true;
      const mainPrompt = getMainPaneRef("prompt");
      if (restore?.prompt && restore.prompt === mainPrompt) {
        // 用户要求空输入时光标在定时标签后，有内容时标签置顶且保留原编辑位置；经单一焦点门面按 user-edit 展开审批紧凑态并还原选区。
        focusPromptEditor(restore.prompt, {
          intent: "user-edit",
          selection: restore.selection
        });
      } else if (dialogTrigger?.isConnected && dialogTrigger !== mainPrompt && canMainPaneTakeFocus(mainPrompt)
          && !mainPrompt?.closest?.(".composer.is-compact-for-approval")) {
        dialogTrigger.focus({ preventScroll: true });
      } else if (mainPrompt) {
        focusPromptEditor(mainPrompt, { intent: "passive-restore" });
      }
      return true;
    },
  });
  const { dialog, title, closeButton: close, body, foot: actions } = modal;
  // 用户要求触发器顶部的标题不触发日期时间组件（不通过 <label> 转发点击或聚焦）；无障碍名称由 trigger 的 aria-label 提供。
  const field = element("div", "scheduled-send-field");
  field.append(element("span", "scheduled-send-label", "发送时间"));
  // 用户要求替换原生 datetime-local 为统一公共日期时间组件 ui/datetime.js（左侧无标题快捷栏 + 右侧日历 + 底部双自定义 Select 与确定同行）。
  input = createDateTimePicker({
    id: "scheduled-send-input",
    label: "发送时间",
    mode: "datetime",
    size: "md",
    className: "scheduled-send-input",
    presets: scheduledMessagePresets(),
    onChange: () => {
      error.textContent = "";
      setDateTimeInvalid(input, false);
    },
  });
  field.append(input);
  const hint = element("p", "scheduled-send-hint", "可设置当前时间起未来 24 小时内的时间");
  const cancel = createButton({ label: "取消", accessibleLabel: "取消定时发送设置", variant: "text", onClick: () => void closeScheduledDialog() });
  const confirm = createButton({
    label: "确定", accessibleLabel: "确认定时发送时间", variant: "primary",
    onClick: () => {
      const openGuard = evaluateMainScheduleGuard({ scheduledAtMs: null });
      if (dialogScope !== scheduledScope() || !openGuard.allowed) {
        closeDateTimePicker();
        return dialog.close();
      }
      const value = inputValueMs(input.value);
      const timeGuard = evaluateMainScheduleGuard({
        scheduledAtMs: Number.isFinite(value) && value > 0 ? value : 0,
        nowMs: Date.now()
      });
      if (!timeGuard.allowed) {
        error.textContent = timeGuard.reason || "请选择未来 24 小时内的时间";
        setDateTimeInvalid(input, true);
        return;
      }
      setDateTimeInvalid(input, false);
      closeDateTimePicker();
      setSelectedScheduledAt(value);
      // 必须先画出编辑框标记再记录草稿：草稿快照以编辑框里的实际标记为准，没画出来时刚选的时间会被清掉。
      renderSelectedSkills();
      const shift = ensureScheduledPromptSpacing();
      if (shift && dialogPromptSelection) {
        const selection = dialogPromptSelection.selection;
        dialogPromptSelection.selection = { ...selection, start: selection.start + shift, end: selection.end + shift };
      }
      rememberDraft();
      updateComposer();
      dialogRestorePrompt = true;
      dialog.close();
    },
  });
  actions.append(cancel, confirm);
  body.append(field, hint, error);
  dialog.scheduleFields = { title, input, error, close, cancel, confirm, open: modal.open };
  document.body.append(dialog);
  scheduledDialog = dialog;
  return dialog;
}

export function getScheduledMessageDialog() {
  return scheduledDialog;
}

export function openScheduledMessagePicker() {
  const guard = evaluateMainScheduleGuard({ scheduledAtMs: null });
  if (!guard.allowed) {
    const unsupportedCode = actionGuards.ACTION_GUARD_CODES?.SCHEDULED_UNSUPPORTED
      || "scheduled_unsupported";
    if (guard.code !== unsupportedCode && guard.reason) {
      notice(guard.reason, true);
    }
    return;
  }
  const composerState = readMainComposerState();
  // 时间输入框会接管焦点，必须在打开弹窗前保存正文位置，而不是确认时间后重新读取。
  const prompt = getMainPaneRef("prompt"), selection = prompt ? promptSelection(prompt) : null;
  closeComposerMenus();
  closePopup();
  closeDateTimePicker();
  const dialog = ensureDialog();
  dialogScope = scheduledScope(); dialogTrigger = document.activeElement;
  dialogPromptSelection = prompt ? { prompt, selection } : null; dialogRestorePrompt = false;
  const { input, title, confirm, close, cancel, error, open } = dialog.scheduleFields;
  title.textContent = "定时发送"; confirm.textContent = "确定";
  confirm.setAttribute("aria-label", "确认定时发送时间");
  input.disabled = confirm.disabled = close.disabled = cancel.disabled = false; error.textContent = "";
  setDateTimeInvalid(input, false);
  const min = minScheduledAt(), max = maxScheduledAt();
  setDateTimeBounds(input, { min, max });
  const currentScheduledAt = composerState.selectedScheduledAt;
  setDateTimeValue(input, currentScheduledAt && currentScheduledAt >= min ? currentScheduledAt : min);
  open();
  queueMicrotask(() => { if (dialog.open) input.focus({ preventScroll: true }); });
}

export async function openScheduledMessageEditor(message) {
  const blocked = editBlock(message);
  if (blocked) { notice(blocked, true); return; }
  closePopup(); closeComposerMenus();
  const scope = scheduledScope(), payload = { threadId: message.threadId, messageId: message.id,
    expectedUpdatedAtMs: message.updatedAtMs };
  const before = snapshotDraft();
  const owner = captureReceiptOwner(payload), finish = beginReceiptActivity(payload);
  updateComposer();
  try {
    // 用户要求撤回到统一编辑框：先读取并可靠备份完整数据，再原子撤回；不再打开内容编辑弹窗。
    const original = await api("/api/read/scheduledMessage", payload);
    if (scope !== scheduledScope() || !getConnected() || threadReadOnly() || editingMessage || editingQueuedMessage) return;
    if (!validScheduledWithdrawal(payload, original)) throw new Error("定时消息原数据不完整，尚未撤回");
    rememberDraft();
    await mutate("withdrawScheduledMessage", payload, { reliable: true, recoveryData: original, recoveryDraft: before });
  } catch (error) {
    reportMutationError(error, owner);
  } finally {
    finish(); updateComposer();
    if (scope === scheduledScope()) void reloadScheduledMessages(message.threadId);
  }
}

function closeScheduledDialog() { closeDateTimePicker(); scheduledDialog?.close(); }

function validScheduledWithdrawal(payload, result) {
  return result?.ok === true && result.threadId === payload.threadId && result.messageId === payload.messageId
    && typeof result.draft?.prompt === "string" && result.draft.threadId === payload.threadId
    && Number.isSafeInteger(result.sendAtMs) && result.sendAtMs > 0;
}
const applyingWithdrawals = new WeakMap();
export async function applyScheduledMessageWithdrawal(record, result, { interactive = true } = {}) {
  if (applyingWithdrawals.has(record)) return applyingWithdrawals.get(record);
  const operation = restoreScheduledWithdrawal(record, result, { interactive });
  applyingWithdrawals.set(record, operation);
  try { await operation; }
  catch (error) { applyingWithdrawals.delete(record); throw error; }
}
async function restoreScheduledWithdrawal(record, result, { interactive = true } = {}) {
  if (!validScheduledWithdrawal(record.payload, result))
    throw new Error("定时消息撤回回执不完整或身份不匹配，原请求已保留，请核对回执");
  const scope = record.operationScope || record.recoveryScope, generation = recoveryGeneration;
  const authorized = () => scope === privateInputScope(session) && record.deviceId === session?.device.id
    && generation === recoveryGeneration;
  if (!authorized()) return;
  const key = record.payload.threadId, source = result.draft;
  if (scheduledLoadedThread === key) {
    // 成功回执已确认原任务撤回，立即移除等待项；撤回前的迟到列表不能把它重新显示为待发送。
    retireScheduledMessageRead();
    scheduledMessages = scheduledMessages.filter(message => message.id !== result.messageId);
    renderScheduledMessages();
  }
  const input = queuedMessageInputDraft({ text: source.prompt, context: source });
  const shift = input.text.startsWith(" ")
    && !input.skills.some(skill => (skill._offset || 0) === 0)
    && !(input.fileMentions || []).some(item => (item._offset || 0) === 0)
    && !(input.inlineQuotes || []).some(item => (item._offset || 0) === 0)
    ? 0 : 1;
  const draft = { text: shift ? ` ${input.text}` : input.text,
    skills: input.skills.map(skill => ({ ...skill, _offset: (skill._offset || 0) + shift })),
    fileMentions: (input.fileMentions || []).map(item => ({ ...item, _offset: (item._offset || 0) + shift })),
    inlineQuotes: (input.inlineQuotes || []).map(item => ({ ...item, _offset: (item._offset || 0) + shift })),
    attachments: [...(source.images || []).map(image => ({ ...image, kind: image.staged ? "staged-image" : "inline" })),
      ...(source.files || [])],
    quotes: Array.isArray(input.quotes) ? input.quotes.map(entry => ({ ...entry })) : [],
    goalMode: null, scheduledAtMs: result.sendAtMs,
    scheduledMessage: { withdrawalId: record.id, model: source.model || "", reasoningEffort: source.reasoningEffort || "",
      ...(source.permissionMode ? { permissionMode: source.permissionMode } : {}) } };
  const visible = () => key === readMainSessionState().selectedId && !editingMessage && !editingQueuedMessage
    && getMainPaneAttachments()?.isLoading?.() !== true;
  const current = () => visible() ? snapshotDraft() : storedDraft(key);
  if (current().scheduledMessage?.withdrawalId === record.id) {
    await persistInputDraft(key);
    if (!authorized()) return;
    await recoveryStore.remove(scope, "failed", `scheduled-${record.id}`);
    if (authorized()) failedInputRecoveries.delete(`scheduled-${record.id}`);
    return;
  }
  const recovery = { id: `scheduled-${record.id}`, action: "send", payload: { threadId: key },
    deviceId: record.deviceId, recoveryScope: scope, draft, time: Date.now(), recoveryReason: "scheduled-withdrawal" };
  // 先落盘再接回编辑器。断线只核对原回执；已有输入或期间的新修改分别保留，不能被迟到回执覆盖。
  await recoveryStore.put(scope, [{ kind: "failed", id: recovery.id, value: recovery }]);
  if (!authorized()) return;
  failedInputRecoveries.set(recovery.id, recovery);
  const before = current();
  const replaceable = () => inputDraftEmpty(current()) || visible() && record.selectionToken === readMainSessionState().selectionToken
    && JSON.stringify(current()) === JSON.stringify(record.draft);
  const syncSidePanesAfterWithdrawal = ({ restore = false } = {}) => {
    if (typeof getConversationPanesForThread !== "function") return;
    for (const sidePane of getConversationPanesForThread(key)) {
      if (sidePane.primaryMain || sidePane.disposed) continue;
      if (restore) sidePane.composer?.restoreDraft?.(key);
      sidePane.composer?.onScheduledMessagesChanged?.();
      sidePane.composer?.onReceiptChanged?.();
      sidePane.composer?.updateComposer?.();
    }
  };
  if (!replaceable()) {
    updateComposer();
    syncSidePanesAfterWithdrawal({ restore: false });
    return;
  }
  if (!inputDraftEmpty(before)) {
    const backup = { ...recovery, id: `scheduled-backup-${record.id}`, draft: before, recoveryReason: "scheduled-edit-backup" };
    await recoveryStore.put(scope, [{ kind: "failed", id: backup.id, value: backup }]);
    if (!authorized()) return;
    failedInputRecoveries.set(backup.id, backup);
  }
  if (!replaceable()) {
    updateComposer();
    syncSidePanesAfterWithdrawal({ restore: false });
    return;
  }
  storeDraft(key, draft);
  if (visible()) {
    restoreDraft(key);
    const mainPrompt = getMainPaneRef("prompt");
    if (mainPrompt) {
      // 直接交互撤回按 user-edit 展开输入区；后台轮询迟到结案按 passive-restore 避免压扁用户正在填写的审批/问答卡
      focusPromptEditor(mainPrompt, {
        intent: interactive ? "user-edit" : "passive-restore",
        selection: { start: draft.text.length, end: draft.text.length }
      });
    }
  }
  await persistInputDraft(key);
  if (!authorized()) return;
  await recoveryStore.remove(scope, "failed", recovery.id);
  if (!authorized()) return;
  failedInputRecoveries.delete(recovery.id);
  updateComposer();
  syncSidePanesAfterWithdrawal({ restore: true });
}

export async function submitScheduledMessage(payload) {
  const receipt = await api("/api/action/createScheduledMessage", payload, randomId());
  if (receipt?.state !== "completed") {
    const state = receiptResultState(receipt);
    throw Object.assign(new Error(receipt?.result?.message || (state === "failed" ? "定时消息设置失败" : "定时消息设置结果待确认")), {
      operationState: state, outcomeUnknown: state === "unknown",
      pendingFeedback: state === "pending"
    });
  }
  if (receipt.result?.ok !== true) throw new Error(receipt.result?.message || "定时消息设置失败");
  return receipt.result;
}

export async function cancelScheduledMessage(message) {
  if (!message?.id || !message.threadId || !getConnected() || threadReadOnly(message.threadId)) return;
  try {
    const receipt = await api("/api/action/cancelScheduledMessage", {
      threadId: message.threadId, messageId: message.id
    }, randomId());
    // 服务端拒绝（例如已在发送中）以失败回执返回，不能当作取消成功。
    if (receipt?.state === "failed") notice(receipt.result?.message || "定时消息取消失败", true);
    await reloadScheduledMessages(message.threadId);
  } catch (error) {
    notice(error.message, true);
  }
}

export function retireScheduledMessageRead() {
  // 退后台或断线只取消列表读取，保留已显示的列表、编辑内容及所有写回执。
  const previous = scheduledRequest;
  scheduledRequest = null;
  scheduledReadScope = null;
  previous?.controller.abort();
}

export async function reloadScheduledMessages(threadId = readMainSessionState().selectedId, { onlyIfNeeded = false } = {}) {
  if (!threadId) {
    retireScheduledMessageRead();
    scheduledMessages = []; scheduledLoadedThread = null; renderScheduledMessages(); return;
  }
  if (document.hidden || getPageLeaving() || !getConnected() || threadId !== readMainSessionState().selectedId || !scheduledMessagesSupported()) return;
  const scope = scheduledScope();
  // 同一轮前台恢复、选中会话和连接探测只补读一次；真实变更或写回执仍需要比在途快照更新的列表。
  if (scheduledRequest?.scope === scope) {
    if (!onlyIfNeeded) scheduledRequest.again = true;
    return scheduledRequest.promise;
  }
  if (onlyIfNeeded && scheduledReadScope === scope) return;
  retireScheduledMessageRead();
  const request = { scope, controller: new AbortController(), again: false, promise: null };
  scheduledReadScope = scope;
  scheduledRequest = request;
  const current = () => scheduledRequest === request && !document.hidden && !getPageLeaving() && scope === scheduledScope();
  request.promise = (async () => {
    try {
      do {
        request.again = false;
        try {
          const result = await api("/api/read/scheduledMessages", { threadId }, undefined, request.controller.signal);
          if (!current()) return;
          if (request.again) continue;
          scheduledMessages = Array.isArray(result?.messages) ? result.messages : [];
          scheduledLoadedThread = threadId;
          scheduledLoadedScope = scope;
          renderScheduledMessages();
          if (readMainSessionState().thread?.id === threadId && Number.isSafeInteger(result.revision)
              && result.revision >= (readMainSessionState().thread.scheduledMessageRevision ?? -1)) {
            // 定时摘要更新后立即同步侧边标签；无定时消息时 null 与 { count: 0 } 视觉等价，未变不重复触发侧栏重绘。
            const normalizeSummary = value => (value && Number(value.count) > 0)
              ? { count: Number(value.count), nextSendAtMs: value.nextSendAtMs ?? null }
              : null;
            const summaryChanged = JSON.stringify(normalizeSummary(readMainSessionState().thread.scheduledMessageSummary))
              !== JSON.stringify(normalizeSummary(result.summary));
            getMainConversationPane()?.applyScheduledMessagesSummary?.(result.summary, result.revision, { threadId });
            if (summaryChanged) renderSidebar();
          }
        } catch (error) {
          if (!current()) return;
          // 在途期间已收到真实变更时，旧快照及其错误都不展示，改以补读结果为准。
          if (!request.again) notice(`定时消息读取失败：${error.message}`, true);
        }
      } while (request.again);
    } finally {
      if (scheduledRequest === request) scheduledRequest = null;
    }
  })();
  return request.promise;
}

export function renderScheduledMessages(rootOverride = null) {
  const root = rootOverride || getMainPaneRef("scheduledArea");
  if (!root) return;
  if (scheduledDialog?.open && dialogScope !== scheduledScope()) scheduledDialog.close();
  const current = scheduledLoadedThread === readMainSessionState().selectedId && scheduledLoadedScope === scheduledScope()
    ? scheduledMessages : noScheduledMessages;
  const readOnly = threadReadOnly(), locked = !!(getBusy() || getStopping() || pending || editingMessage || editingQueuedMessage
    || getMainPaneAttachments()?.isLoading?.() === true), previous = renderedByRoot.get(root);
  const scope = scheduledScope();
  const signature = JSON.stringify([
    scope, readMainSessionState().selectedId, getConnected(), readOnly, locked,
    current.map(message => [
      message.id || "", message.status || "scheduled", message.sendAtMs ?? null,
      message.prompt || "", message.quoteCount || 0, message.lastError || "", message.canCancel !== false, editBlock(message) || ""
    ])
  ]);
  const rowsCache = root._scheduledRows || (root._scheduledRows = new Map());
  const buildMenuOptions = (entry, message, blocked) => [
    { label: "编辑", icon: "edit", disabled: !!blocked, description: blocked,
      action: () => { if (scope === scheduledScope()) void openScheduledMessageEditor(entry.message); } },
    { label: "删除", value: "remove", icon: "trash", danger: true,
      disabled: message.canCancel === false || message.status === "running",
      action: () => { if (scope === scheduledScope()) void cancelScheduledMessage(entry.message); } }
  ];
  // 后台重读返回相同内容的新数组时，原位保留卡片与“…”菜单按钮并同步最新回调，不关闭已打开的菜单。
  if (previous && previous.signature === signature && root.hidden === !current.length) {
    for (const message of current) {
      const entry = rowsCache.get(message.id || "");
      if (!entry) continue;
      entry.message = message;
      entry.menu.menuOptions = buildMenuOptions(entry, message, editBlock(message));
      if (activePopup?.trigger === entry.menu && typeof renderPopup === "function") renderPopup({ skipUnchanged: true });
    }
    return;
  }
  renderedByRoot.set(root, { current, selectedId: readMainSessionState().selectedId, connected: getConnected(), readOnly, locked, signature });
  root.hidden = !current.length;
  const openMenuId = activePopup?.trigger?.dataset.scheduledMessageMenu || "";
  const activeIds = new Set(current.map(message => message.id || ""));
  if (openMenuId && (!current.length || !activeIds.has(openMenuId))) closePopup();
  const desired = [];
  const seen = new Set();
  for (const message of current) {
    const key = message.id || "";
    const canReuse = !!key && !seen.has(key);
    if (canReuse) seen.add(key);
    let entry = canReuse ? rowsCache.get(key) : null;
    const headingTitle = `定时发送 · ${scheduledTimeLabel(message.sendAtMs)}`;
    const statusText = statusLabels[message.status] || "";
    const quoteCount = Number.isInteger(message.quoteCount) && message.quoteCount > 0 ? message.quoteCount : 0;
    const quoteLabel = quoteCount ? `${quoteCount} 处引用` : "";
    const promptText = message.prompt || (quoteCount ? `含 ${quoteCount} 处引用` : "定时消息");
    const errorText = message.lastError || "";
    const blocked = editBlock(message);
    if (!entry) {
      const row = element("div", "scheduled-message");
      row.setAttribute("role", "listitem");
      const glyph = icon("recent");
      glyph.classList.add("scheduled-message-icon");
      const copy = element("div", "scheduled-message-copy");
      const heading = element("div", "scheduled-message-heading-line");
      const titleNode = element("strong", "", headingTitle);
      const quoteNode = element("span", "scheduled-quote-badge", quoteLabel);
      const statusNode = element("span", "scheduled-message-status", statusText);
      const textNode = element("p", "scheduled-message-text", promptText);
      const reasonNode = element("small", "scheduled-message-reason", errorText);
      heading.append(titleNode, ...(quoteLabel ? [quoteNode] : []), ...(statusText ? [statusNode] : []));
      copy.append(heading, textNode, ...(errorText ? [reasonNode] : []));
      // 用户要求与排队消息一致：更多图标展开“编辑 / 删除”，不再把删除作为单击入口。
      const menu = button("", "定时消息操作", () => togglePopup(menu), "queued-menu-button scheduled-message-menu");
      menu.append(icon("more"));
      menu.setAttribute("aria-haspopup", "menu"); menu.setAttribute("aria-expanded", "false");
      // 方案 B 收口：补齐 .thread-row-popup 统一图标色（--muted）及 112px 紧凑自适应宽度（上限 280px 防止禁用说明过宽）。
      menu.popupClassName = "queued-message-popup thread-row-popup";
      menu.popupWidth = 112;
      menu.popupAutoWidth = true;
      menu.popupMaxWidth = 280;
      menu.onkeydown = event => {
        if (["ArrowDown", "ArrowUp"].includes(event.key)) {
          event.preventDefault(); openPopup(menu, { edge: event.key === "ArrowUp" ? "last" : "first" });
        }
      };
      row.append(glyph, copy, menu);
      entry = { row, copy, heading, titleNode, quoteNode, statusNode, textNode, reasonNode, menu, message };
      if (canReuse) rowsCache.set(key, entry);
    } else {
      entry.message = message;
      if (entry.titleNode.textContent !== headingTitle) entry.titleNode.textContent = headingTitle;
      if (quoteLabel) {
        if (entry.quoteNode.textContent !== quoteLabel) entry.quoteNode.textContent = quoteLabel;
        if (!entry.heading.contains?.(entry.quoteNode)) {
          if (entry.heading.contains?.(entry.statusNode) && typeof entry.heading.insertBefore === "function") {
            entry.heading.insertBefore(entry.quoteNode, entry.statusNode);
          } else {
            entry.heading.append(entry.quoteNode);
          }
        }
      } else entry.quoteNode.remove?.();
      if (statusText) {
        if (entry.statusNode.textContent !== statusText) entry.statusNode.textContent = statusText;
        if (!entry.heading.contains?.(entry.statusNode)) entry.heading.append(entry.statusNode);
      } else entry.statusNode.remove?.();
      if (entry.textNode.textContent !== promptText) entry.textNode.textContent = promptText;
      if (errorText) {
        if (entry.reasonNode.textContent !== errorText) entry.reasonNode.textContent = errorText;
        if (!entry.copy.contains?.(entry.reasonNode)) entry.copy.append(entry.reasonNode);
      } else entry.reasonNode.remove?.();
    }
    entry.row.dataset.messageId = key;
    entry.row.dataset.status = message.status || "scheduled";
    entry.menu.dataset.scheduledMessageMenu = key;
    entry.menu.disabled = !getConnected() || readOnly;
    entry.menu.menuOptions = buildMenuOptions(entry, message, blocked);
    if (activePopup?.trigger === entry.menu && typeof renderPopup === "function") renderPopup({ skipUnchanged: true });
    desired.push(entry.row);
  }
  for (const key of rowsCache.keys()) if (!seen.has(key)) rowsCache.delete(key);
  if (typeof root.insertBefore === "function" && typeof root.removeChild === "function") {
    const keep = new Set(desired);
    for (const child of [...root.children]) if (!keep.has(child)) root.removeChild(child);
    for (let index = 0; index < desired.length; index++) {
      const next = desired[index], currentNode = root.children[index] || null;
      if (currentNode !== next) root.insertBefore(next, currentNode);
    }
  } else {
    root.replaceChildren(...desired);
  }
}
