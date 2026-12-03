// 排队消息：应用队列快照与读取结果、拖动排序、引导与删除及队列区渲染；拖拽、快照版本与排队编辑等共享状态在 queue/state.js。

import { renderQueuedMessageAttachments } from "../../attachments.js";
import { recordDiagnostic } from "../../diagnostics.js";
import { performAndroidHapticFeedback } from "../../platform.js";
import { $, button, element } from "../../ui/dom.js";
import { icon } from "../../ui/icons.js";
import { notice } from "../../ui/notice.js";
import { activePopup, closePopup, openPopup, togglePopup } from "../../ui/popup.js";
import {
  closeComposerMenus, mutate, reloadThread, renderMessages, renderQueuedEditRecoveryControls,
  updateComposer
} from "../../core/actions.js";
import { getConversationPanesForThread } from "../../core/pane-registry.js";
import { busy, connected, selectedId, selectionVersion, session, stopping, thread } from "../../core/state.js";
import { getLiveThreadStore } from "../conversation/live-store.js";
import { beginReceiptActivity, captureReceiptOwner, receiptNotice } from "../conversation/receipt-context.js";
import { receiptForPayload } from "../conversation/receipt-registry.js";
import { api } from "../api.js";
import { persistQueuedEditDraft, persistQueuedEdits, recoveryGeneration } from "../composer/drafts.js";
import { compactionLocked } from "../conversation/compaction.js";
import { scheduleReload } from "../conversation/event-sync.js";
import { pending, reportMutationError } from "../conversation/pending-state.js";
import { editingMessage } from "../messages/message-edit.js";
import { beginQueuedMessageEdit, finishQueuedMessageEdit, restoreUnfinishedQueuedMessageEdit } from "./queued-edit.js";
import {
  confirmSendDisplay, confirmedSendDisplayFor, finishSendDisplay, reconcileSentMessageDisplays,
  rememberSendDisplay, sentMessageDisplayFor
} from "./sent-display.js";
import {
  editingQueuedMessage, moveQueueDrag, moveQueueItem, notifiedQueue, pendingSteer, queueDrag,
  queueMessageIdentity, queueMessageText, queueReorder, queueRequest, queueSnapshotIsVersioned,
  queueSnapshotRemovedMessage, queueSnapshotVersion, queueVersion, queuedActionBusy,
  queuedEditActions, queuedEditChain, queuedEditCheckVersion, queuedEditContainsMessage,
  queuedEdits, retiredQueueEpochs, sameQueueOrder, scrollQueueDrag, setNotifiedQueue,
  setNotifiedQueueEdits, setPendingSteer, setQueueDrag, setQueueReorder, setQueueRequest,
  setQueueSnapshotVersion, setQueueVersion
} from "./state.js";
import { isActiveThread, privateInputScope, threadReadOnly } from "../session/capabilities.js";
import { currentThreadDisplay } from "../session/thread-cache.js";
import { rememberThreadDisplay } from "../session/thread-display.js";

function hiddenQueuedEditingIds(threadId = selectedId) {
  if (typeof editingQueuedMessage === "undefined" || editingQueuedMessage?.threadId !== threadId) return null;
  const chain = typeof queuedEditChain === "function" ? queuedEditChain(editingQueuedMessage) : [editingQueuedMessage];
  const ids = new Set(chain.filter(edit => edit?.state === "editing" && edit.message?.id).map(edit => edit.message.id));
  return ids.size ? ids : null;
}
function visibleServerQueuedMessages(messages = thread?.queuedMessages, threadId = selectedId) {
  if (!Array.isArray(messages)) return [];
  const hiddenIds = hiddenQueuedEditingIds(threadId);
  return messages.filter(message => message && !confirmedSendDisplayFor(message) && !(hiddenIds && hiddenIds.has(message.id)));
}
function queueReorderAvailable() {
  const hiddenIds = typeof hiddenQueuedEditingIds === "function" ? hiddenQueuedEditingIds(selectedId) : null;
  const messages = Array.isArray(thread?.queuedMessages)
    ? thread.queuedMessages.filter(message => !(hiddenIds && hiddenIds.has(message?.id))) : null;
  return (thread?.backend !== "claude" || thread.capabilities?.remoteQueue === true)
    && !!selectedId && thread?.id === selectedId && connected && !threadReadOnly()
    && !busy && !stopping && !pending && !queuedActionBusy.size
    && editingQueuedMessage?.state !== "starting" && !editingQueuedMessage?.hydrating
    && Array.isArray(messages) && messages.length > 1
    && messages.every(message => message?.id && message.remoteDeliveryState !== "accepted"
      && !confirmedSendDisplayFor(message)
      && (!message.submission?.status || message.submission.status === "queued"));
}
export function queueDisplayMessages(messages) {
  if (!Array.isArray(messages)) return messages;
  const hiddenIds = typeof hiddenQueuedEditingIds === "function" ? hiddenQueuedEditingIds(selectedId) : null;
  const visible = hiddenIds ? messages.filter(message => !hiddenIds.has(message?.id)) : messages;
  const reorder = queueReorder?.deviceId === session?.device.id ? queueReorder
    : pending?.action === "reorderQueued" && pending.deviceId === session?.device.id ? pending.payload : null;
  if (reorder?.threadId !== selectedId
      || !sameQueueOrder(visible.map(message => message.id), reorder.expectedMessageIds))
    return visible.filter(message => !confirmedSendDisplayFor(message));
  const byId = new Map(visible.map(message => [message.id, message]));
  return reorder.messageIds.map(id => byId.get(id)).filter(message => message && !confirmedSendDisplayFor(message));
}
export function applyQueueReorderResult(id, result, readVersion) {
  if (id !== selectedId || thread?.id !== id) return;
  if (!Array.isArray(result?.queuedMessages)
      || readVersion !== queueVersion && !queueSnapshotIsVersioned(result)
      || !applyQueueSnapshot(id, result.queuedMessages, result.queuedEdits, result))
    void reloadQueue().catch(error => notice(`队列顺序同步失败：${error.message}`, true));
}
async function reorderQueuedMessages(threadId, expectedMessageIds, messageIds, focusId = null) {
  if (threadId !== selectedId || !queueReorderAvailable()
      || sameQueueOrder(expectedMessageIds, messageIds)) return;
  const currentIds = (typeof visibleServerQueuedMessages === "function"
    ? visibleServerQueuedMessages(thread.queuedMessages, threadId) : (thread.queuedMessages || [])).map(message => message.id);
  if (!sameQueueOrder(currentIds, expectedMessageIds)) {
    notice("队列已变化，请重新调整顺序", true);
    return;
  }
  const payload = { threadId, messageIds, expectedMessageIds }, readVersion = queueVersion;
  const preview = { ...payload, deviceId: session.device.id };
  setQueueReorder(preview);
  const owner = captureReceiptOwner(payload), finishActivity = beginReceiptActivity(payload); updateComposer();
  try {
    const result = await mutate("reorderQueued", payload, { reliable: true });
    if (session?.device.id === preview.deviceId) applyQueueReorderResult(threadId, result, readVersion);
  } catch (error) {
    reportMutationError(error, owner);
    if (!receiptForPayload(payload) && selectedId === threadId) void reloadQueue().catch(error => receiptNotice(owner, error.message, true));
  } finally {
    if (queueReorder === preview) setQueueReorder(null);
    finishActivity(); updateComposer();
    if (focusId && selectedId === threadId) {
      const row = [...document.querySelectorAll(".queued-message[data-message-id]")].find(row => row.dataset.messageId === focusId);
      if (row) {
        $(".queued-drag-handle", row)?.focus({ preventScroll: true });
        const queue = row.closest(".queued-messages");
        const bounds = queue.getBoundingClientRect(), rowBounds = row.getBoundingClientRect();
        if (rowBounds.top < bounds.top) queue.scrollTop -= bounds.top - rowBounds.top;
        else if (rowBounds.bottom > bounds.bottom) queue.scrollTop += rowBounds.bottom - bounds.bottom;
      }
    }
  }
}
export function finishQueueDrag({ commit = false, render = true, hapticEnd = false } = {}) {
  const drag = queueDrag;
  if (!drag) return;
  setQueueDrag(null);
  clearTimeout(drag.timer); cancelAnimationFrame(drag.frame);
  document.removeEventListener("pointermove", drag.move);
  document.removeEventListener("pointerup", drag.up);
  document.removeEventListener("pointercancel", drag.cancel);
  drag.queue.removeEventListener("lostpointercapture", drag.cancel);
  if (drag.queue.hasPointerCapture?.(drag.pointerId)) drag.queue.releasePointerCapture(drag.pointerId);
  drag.row.classList.remove("queued-dragging");
  drag.row.removeAttribute("aria-grabbed");
  drag.queue.classList.remove("queue-reordering");
  const root = $("#queued-area");
  if (root) delete root.dataset.queueSignature;
  if (commit && drag.active && selectedId === drag.threadId
      && !sameQueueOrder(drag.ids, drag.order) && queueReorderAvailable()) {
    const currentIds = (typeof visibleServerQueuedMessages === "function"
      ? visibleServerQueuedMessages(thread?.queuedMessages, drag.threadId) : (thread?.queuedMessages || [])).map(message => message.id);
    const hapticEndAllowed = sameQueueOrder(currentIds, drag.ids);
    void reorderQueuedMessages(drag.threadId, drag.ids, drag.order);
    if (hapticEnd && drag.userInitiated && hapticEndAllowed) performAndroidHapticFeedback("drag-end");
  } else if (render) renderQueueArea();
}
function beginQueueDrag(event, handle, row, queue, messageId) {
  if (event.button !== 0 || event.isPrimary === false || queueDrag || !queueReorderAvailable()) return;
  event.preventDefault();
  closePopup(); closeComposerMenus();
  const drag = {
    threadId: selectedId,
    ids: (typeof visibleServerQueuedMessages === "function"
      ? visibleServerQueuedMessages(thread.queuedMessages, selectedId) : thread.queuedMessages).map(message => message.id),
    messageId, handle, row, queue, pointerId: event.pointerId,
    x: event.clientX, y: event.clientY, startY: event.clientY,
    userInitiated: event.isTrusted === true, active: false, order: [], timer: null, frame: null
  };
  setQueueDrag(drag);
  const activate = () => {
    if (queueDrag !== drag || !handle.isConnected || !queueReorderAvailable()) { finishQueueDrag(); return; }
    if (drag.active) return;
    drag.active = true; drag.order = [...drag.ids];
    row.classList.add("queued-dragging"); row.setAttribute("aria-grabbed", "true");
    queue.classList.add("queue-reordering");
    if (drag.userInitiated) performAndroidHapticFeedback("drag-start");
  };
  const touch = event.pointerType !== "mouse";
  if (touch) drag.timer = setTimeout(activate, 240);
  drag.move = move => {
    if (queueDrag !== drag || move.pointerId !== drag.pointerId) return;
    const distance = Math.hypot(move.clientX - drag.x, move.clientY - drag.startY);
    if (!drag.active) {
      if (touch && distance > 10) { finishQueueDrag(); return; }
      if (!touch && distance >= 4) activate();
    }
    if (!drag.active) return;
    move.preventDefault(); drag.y = move.clientY;
    moveQueueDrag(drag); scrollQueueDrag(drag);
  };
  drag.up = up => {
    if (up.pointerId === drag.pointerId)
      finishQueueDrag({ commit: true, hapticEnd: up.isTrusted === true });
  };
  drag.cancel = cancel => {
    if (cancel.pointerId !== drag.pointerId || cancel.type === "lostpointercapture" && cancel.target !== queue) return;
    finishQueueDrag({ commit: cancel.type === "lostpointercapture" && cancel.buttons === 0 });
  };
  document.addEventListener("pointermove", drag.move, { passive: false });
  document.addEventListener("pointerup", drag.up);
  document.addEventListener("pointercancel", drag.cancel);
  queue.addEventListener("lostpointercapture", drag.cancel);
  try { queue.setPointerCapture(event.pointerId); } catch {}
}
function reconcileQueuedEditRecovery(threadId, edits) {
  if (!Array.isArray(edits)) return;
  const activeIds = new Set(edits.map(edit => edit?.editId).filter(id => typeof id === "string"));
  const current = receiptForPayload({ threadId });
  const pendingEditId = queuedEditActions.has(current?.action) && current.deviceId === session?.device?.id
    && current.payload?.threadId === threadId ? current.payload?.editId : null;
  // 连续切换编辑时可能存在多层 previousEdit 栈：自底向上核对每条，已结束的条目直接剥离；
  // 用户明确要求移除“排队消息已在其他操作中完成”提示，不再为其写入冲突恢复记录。
  const head = queuedEdits.get(threadId);
  if (!head) return;
  const chain = typeof queuedEditChain === "function" ? queuedEditChain(head) : [head];
  for (let index = chain.length - 1; index >= 0; --index) {
    const edit = chain[index];
    if (activeIds.has(edit.editId) || edit.completing || pendingEditId === edit.editId) continue;
    finishQueuedMessageEdit(edit);
  }
}
export function applyQueueSnapshot(id, messages, edits, snapshot = null, { authoritative = false, readVersion = null } = {}) {
  if (id !== selectedId || !Array.isArray(messages)) return false;
  const previousMessages = thread?.id === id && Array.isArray(thread.queuedMessages)
    ? thread.queuedMessages : Array.isArray(notifiedQueue) ? notifiedQueue : [];
  const removedMessage = queueSnapshotRemovedMessage(previousMessages, messages);
  if (queueSnapshotIsVersioned(snapshot)) {
    if (retiredQueueEpochs.has(snapshot.queueEpoch)) return true;
    if (queueSnapshotVersion?.queueEpoch === snapshot.queueEpoch
        && snapshot.queueRevision <= queueSnapshotVersion.queueRevision) return true;
    if (queueSnapshotVersion && queueSnapshotVersion.queueEpoch !== snapshot.queueEpoch) {
      if (!authoritative || readVersion !== null && readVersion !== queueVersion) return false;
      retiredQueueEpochs.add(queueSnapshotVersion.queueEpoch);
    }
    setQueueSnapshotVersion({ queueEpoch: snapshot.queueEpoch, queueRevision: snapshot.queueRevision });
  } else {
    if (queueSnapshotVersion) return false;
    setQueueSnapshotVersion(null);
  }
  setNotifiedQueue(messages); setQueueVersion(queueVersion + 1);
  if (Array.isArray(edits)) setNotifiedQueueEdits(edits);
  reconcileQueuedEditRecovery(id, edits);
  if (thread?.id === id) {
    thread.queuedMessages = messages;
    if (Array.isArray(edits)) thread.queuedEdits = edits;
  }
  rememberThreadDisplay({ id, queuedMessages: messages, queueSnapshotVersion });
  const sentDisplayChanged = reconcileSentMessageDisplays(id, messages);
  if (typeof restoreUnfinishedQueuedMessageEdit === "function" && restoreUnfinishedQueuedMessageEdit()) updateComposer();
  else renderQueueArea();
  if (sentDisplayChanged || messages.some(message => confirmedSendDisplayFor(message))) renderMessages();
  if (removedMessage) scheduleReload();
  return true;
}
export function applyQueueRead(id, snapshot, readVersion) {
  if (!Array.isArray(snapshot?.queuedMessages)) return true;
  if (readVersion !== queueVersion && !queueSnapshotIsVersioned(snapshot)) return true;
  const applied = applyQueueSnapshot(id, snapshot.queuedMessages, snapshot.queuedEdits, snapshot,
    { authoritative: true, readVersion });
  if (!applied && id === selectedId)
    void reloadQueue().catch(error => notice(`队列正在重新核对：${error.message}`, true));
  return applied;
}
export async function reloadQueue() {
  if (!selectedId) return;
  if (queueRequest?.version === selectionVersion) {
    queueRequest.again = true;
    return queueRequest.promise;
  }
  const id = selectedId, version = selectionVersion;
  const request = { version, again: false, promise: null };
  request.promise = (async () => {
    do {
      request.again = false;
      const readVersion = queueVersion;
      const result = await api("/api/read/queue", { threadId: id });
      if (version !== selectionVersion || selectedId !== id) return;
      if ((readVersion === queueVersion || queueSnapshotIsVersioned(result))
          && !applyQueueSnapshot(id, result.queuedMessages, result.queuedEdits, result, { authoritative: true, readVersion }))
        request.again = true;
    } while (request.again && version === selectionVersion && selectedId === id);
  })();
  setQueueRequest(request);
  try { await request.promise; }
  finally { if (queueRequest === request) setQueueRequest(null); }
}
export function applyQueuedSendResult(id, result, readVersion, payload = null) {
  const resultThreadId = result?.threadId ?? result?.conversationId;
  if (!id || resultThreadId && resultThreadId !== id) return false;
  const queued = isQueuedSendResult(result);
  if (payload && confirmSendDisplay(payload, result) && id === selectedId) {
    renderMessages();
    // 直发结果由调用方统一安排同步刷新，避免额外启动 450ms 定时器与随后的 reloadThread 串联重读。
    if (queued) scheduleReload();
  }
  if (Array.isArray(result?.queuedMessages) || result?.queueSyncPending) {
    if (id !== selectedId) reconcileSentMessageDisplays(id, result.queuedMessages, { removeMissing: false });
    if (id === selectedId) {
      if (!Array.isArray(result.queuedMessages)
          || readVersion !== queueVersion && !queueSnapshotIsVersioned(result)
          || !applyQueueSnapshot(id, result.queuedMessages, result.queuedEdits, result))
        void reloadQueue().catch(error => recordDiagnostic("remote.send.queue", {
          phase: "failure", errorType: error?.name || "Error"
        }));
    }
  }
  return queued;
}
// 统一三端排队判定口径（与服务端 queued / deliveryState 对齐）：
// Claude 共享会话直发回包虽附带 queuedMessages 快照，但 deliveryState 为 accepted，不得误判为排队。
export function isQueuedSendResult(result) {
  if (result?.queued === true || result?.deliveryState === "queued" || result?.queueSyncPending === true) return true;
  if (result?.deliveryState === "accepted" || result?.queued === false) return false;
  return Array.isArray(result?.queuedMessages);
}
export function confirmQueuedSteerDisplay(id, messageId, result) {
  let record = sentMessageDisplayFor({ id: messageId }, id);
  if (!record) {
    let message = thread?.id === id
      ? thread.queuedMessages?.find(item => item.id === messageId) : null;
    if (!message && typeof getConversationPanesForThread === "function") {
      for (const pane of getConversationPanesForThread(id, { includeMain: true })) {
        const found = pane?.state?.thread?.queuedMessages?.find(item => item.id === messageId);
        if (found) { message = found; break; }
      }
    }
    if (!message && typeof getLiveThreadStore === "function") {
      const scope = typeof privateInputScope === "function" ? privateInputScope(session) : null;
      const store = scope ? getLiveThreadStore(scope, id) : null;
      message = store?.thread?.queuedMessages?.find(item => item.id === messageId) || null;
    }
    // 刷新后查询原回执也不能把压缩操作恢复成一条用户消息。
    if (message?.action === "compact") return;
    if (message) {
      record = rememberSendDisplay({
        threadId: id, clientUserMessageId: queueMessageIdentity(message) || messageId,
        prompt: queueMessageText(message), images: message.context?.imageAttachments || message.images || [],
        skills: message.context?.skills || message.skills || []
      });
      if (record) record.messageId = messageId;
    }
  }
  if (record) confirmSendDisplay(record.payload, result, { steering: true });
}
function renderQueuedMessages(messages, previous = null) {
  messages = queueDisplayMessages(messages);
  if (editingQueuedMessage?.threadId === selectedId) {
    const hiddenIds = new Set(
      (typeof queuedEditChain === "function" ? queuedEditChain(editingQueuedMessage) : [editingQueuedMessage])
        .filter(edit => edit?.state === "editing" && edit.message?.id)
        .map(edit => edit.message.id)
    );
    if (hiddenIds.size) messages = messages?.filter(message => !hiddenIds.has(message?.id));
  }
  if (!Array.isArray(messages) || !messages.length) return null;
  const threadId = selectedId, active = isActiveThread();
  const previousAttachments = new Map([...previous?.querySelectorAll(".queued-message") || []]
    .map(row => [row.dataset.messageId, $(".queued-message-attachments", row)]));
  const queue = element("section", "queued-messages");
  const acceptedCount = messages.filter(message => message?.remoteDeliveryState === "accepted").length;
  queue.setAttribute("aria-label", `${thread?.capabilities?.remoteQueue === true ? "远程待发送队列" : "原生消息队列"}，${messages.length - acceptedCount} 条待执行`
    + (acceptedCount ? `，${acceptedCount} 条已发送待同步` : ""));
  queue.setAttribute("role", "list");
  for (const message of messages) {
    const row = element("div", "queued-message");
    const compact = message.action === "compact";
    const messageId = message?.id;
    const accepted = message?.remoteDeliveryState === "accepted";
    row.dataset.messageId = messageId || "";
    row.setAttribute("role", "listitem");
    const key = `${threadId}:${messageId}`;
    // 用户要求统一队列写操作确认：HTTP 已返回 pending 仍是正常等待，不能仅因结束同步请求就改成“待确认”；
    // 真实未知/核对中或原生 outcome-unknown 继续保留“待确认”恢复态，不显示假成功，也不允许重复提交。
    const pendingForMessage = ["steerQueued", "pauseQueued", "resumeQueued"].includes(pending?.action)
      && pending.payload?.threadId === threadId && pending.payload?.messageId === messageId;
    const pendingInFlight = pendingForMessage
      && (queuedActionBusy.has(key) || pending.receiptState === "pending")
      && !["checking", "unknown", "failed"].includes(pending.receiptState)
      && !pending.receiptMissing
      && message.submission?.status !== "outcome-unknown";
    const awaitingReceipt = message.submission?.status === "outcome-unknown"
      || (pendingForMessage && !pendingInFlight);
    const steering = pendingInFlight && pending?.action === "steerQueued";
    const pausing = pendingInFlight && pending?.action === "pauseQueued";
    const resuming = pendingInFlight && pending?.action === "resumeQueued";
    // 用户要求：
    // 1) 通过队列更多菜单手动暂停的单条消息，不论会话是否执行中均立即变为“重试”按钮，点击后调用 resumeQueued 恢复正常状态；
    // 2) 非手动的系统/重启/异常暂停沿用既有规则：仅空闲时显示“重试”（走 steerQueued），会话恢复执行后显示“引导”。
    const manualPaused = !accepted && !awaitingReceipt && !pendingInFlight
      && message.manualPaused === true
      && (!message.submission?.status || message.submission.status === "queued");
    const retryable = manualPaused || (!active && !accepted && !awaitingReceipt && !pendingInFlight
      && typeof message.pausedReason === "string" && !!message.pausedReason.trim()
      && (!message.submission?.status || message.submission.status === "queued"));
    const queueIcon = button("", "拖动调整排队顺序", event => event.preventDefault(), "queued-message-icon queued-drag-handle");
    queueIcon.title = "拖动消息或左侧手柄排序；手机请长按手柄，也可使用上下方向键";
    queueIcon.setAttribute("aria-keyshortcuts", "ArrowUp ArrowDown");
    queueIcon.disabled = !queueReorderAvailable();
    queueIcon.hidden = threadReadOnly(threadId);
    row.dataset.reorderable = String(!queueIcon.disabled);
    queueIcon.append(icon("queue"));
    queueIcon.onpointerdown = event => beginQueueDrag(event, queueIcon, row, queue, messageId);
    queueIcon.oncontextmenu = event => { event.preventDefault(); event.stopPropagation(); };
    queueIcon.ondragstart = event => event.preventDefault();
    row.onpointerdown = event => {
      if (event.pointerType !== "mouse" || event.target.closest("button,a,input,textarea,select")) return;
      beginQueueDrag(event, queueIcon, row, queue, messageId);
    };
    queueIcon.onkeydown = event => {
      if (!["ArrowUp", "ArrowDown"].includes(event.key) || queueDrag || !queueReorderAvailable()) return;
      event.preventDefault();
      const ids = (typeof visibleServerQueuedMessages === "function"
        ? visibleServerQueuedMessages(thread.queuedMessages, threadId) : thread.queuedMessages).map(message => message.id);
      const next = moveQueueItem(ids, messageId,
        ids.indexOf(messageId) + (event.key === "ArrowUp" ? -1 : 1));
      if (event.isTrusted === true && !sameQueueOrder(ids, next))
        performAndroidHapticFeedback("drag-tick");
      void reorderQueuedMessages(threadId, ids, next, messageId);
    };
    const attachmentSignature = JSON.stringify([
      message.remoteImages, message.context?.imageAttachments, message.context?.fileAttachments
    ]);
    const previousAttachment = previousAttachments.get(messageId);
    const thumbnail = previousAttachment?.querySelector("img");
    const attachments = previousAttachment?.remoteAttachmentSignature === attachmentSignature
        && thumbnail && (!thumbnail.complete || thumbnail.naturalWidth > 0)
      ? previousAttachment : typeof renderQueuedMessageAttachments === "function"
        ? renderQueuedMessageAttachments(message) : null;
    if (attachments) attachments.remoteAttachmentSignature = attachmentSignature;
    row.append(queueIcon, ...(attachments ? [attachments] : []),
      element("p", "queued-message-text", queueMessageText(message) || "待执行消息"));
    const unavailable = !threadId || !messageId || thread?.id !== threadId
      || !Array.isArray(thread.queuedMessages) || threadReadOnly(threadId) || !connected
      || busy || stopping || !!pending || queuedActionBusy.has(key)
      || !!message.submission?.status && message.submission.status !== "queued";
    const steer = button("", accepted ? "消息已发送，队列记录待同步"
      : steering ? "正在引导此队列消息" : pausing ? "正在暂停此队列消息" : resuming ? "正在恢复此队列消息"
      : awaitingReceipt ? "队列消息结果待确认"
      : manualPaused ? "重试此队列消息" : compact ? active ? "等待当前任务结束后压缩" : "执行排队压缩"
      : retryable ? "重试此队列消息" : "引导此队列消息",
      () => void (manualPaused ? resumeQueuedMessage(threadId, messageId) : steerQueuedMessage(threadId, messageId)),
      "queued-steer-button");
    steer.append(pendingInFlight ? element("span", "spinner") : icon(retryable ? "retry" : compact ? "compactContext" : "steer"),
      element("span", "", accepted ? "已发送"
        : steering ? compact ? "执行中" : "引导中"
        : pausing ? "暂停中"
        : resuming ? "恢复中"
        : awaitingReceipt ? "待确认"
        : retryable ? "重试"
        : compact ? active ? "等待执行" : "执行" : "引导"));
    // 异常恢复与手动暂停均展示服务端暂停原因，不能因重新打开页面自动恢复或重发。
    if (retryable) steer.title = message.pausedReason || "已暂停自动发送，点击重试恢复";
    const waitingForForm = thread?.id === threadId && thread.requests?.some(request => request.params?.nativeForm === true);
    if (waitingForForm && !manualPaused) steer.title = "请先回答或取消当前问题表单";
    // 用户要求压缩期间仅限制引导；编辑、删除、暂停/恢复及排序继续按各自的队列状态判断。
    // 排队压缩不能引导或打断正在执行的轮次；手动暂停后的“重试”仅恢复正常排队状态，执行中亦允许点击。
    steer.disabled = accepted || awaitingReceipt || unavailable || message.canSendNow === false
      || (!manualPaused && (waitingForForm || compactionLocked(threadId) || compact && active));
    const menu = button("", "排队消息操作", () => togglePopup(menu), "queued-menu-button");
    menu.id = `queued-menu-${messageId}`;
    menu.append(icon("more"));
    menu.setAttribute("aria-haspopup", "menu");
    menu.setAttribute("aria-expanded", "false");
    menu.disabled = unavailable || thread?.backend === "claude" && accepted;
    // 方案 B 收口：补齐 .thread-row-popup 统一图标色（--muted）及 112px 紧凑自适应宽度，删除项统一危险语义色。
    menu.popupClassName = "queued-message-popup thread-row-popup";
    menu.popupWidth = 112;
    menu.popupAutoWidth = true;
    // 优先依据服务端显式布尔字段 paused 判断是否已暂停，避免 Codex recovering 过渡态的正常 queued 项因附带 gate.reason 被误禁用；
    // 旧服务缺省 paused 字段时回退按 manualPaused / pausedReason 判定。
    const alreadyPaused = typeof message.paused === "boolean"
      ? message.paused
      : (manualPaused || (typeof message.pausedReason === "string" && !!message.pausedReason.trim()));
    menu.menuOptions = [
      ...(!compact ? [{
        label: "编辑消息",
        icon: "edit",
        // 用户要求参考 Codex App：编辑某条排队消息时允许直接点击编辑其他排队消息，
        // 仅在取回/加载进行中、历史消息编辑中、请求在途、编辑栈达上限或当前消息缺少编辑身份时禁用。
        disabled: accepted || editingQueuedMessage?.state === "starting" || !!editingQueuedMessage?.hydrating
          || !!editingMessage || busy || !!pending || queuedActionBusy.size > 0
          || (typeof queuedEditChain === "function" && queuedEditChain(editingQueuedMessage).length >= 32)
          || (typeof queuedEditContainsMessage === "function" && queuedEditContainsMessage(editingQueuedMessage, messageId))
          || typeof message?.clientUserMessageId !== "string" || !Number.isFinite(message?.createdAt),
        action: () => beginQueuedMessageEdit(threadId, message)
      }] : []),
      ...(!accepted ? [{
        label: "暂停排队消息",
        value: "pause",
        icon: "pauseMenu",
        // 用户要求在“消息队列更多”菜单删除项上方提供单条暂停功能；已暂停、待确认或不可操作的消息不再重复暂停。
        disabled: alreadyPaused || awaitingReceipt || unavailable || message.canSendNow === false,
        action: () => void pauseQueuedMessage(threadId, messageId)
      }] : []),
      {
        label: accepted ? "移除已发送记录" : "删除排队消息",
        value: "remove",
        icon: "trash",
        danger: true,
        action: () => void removeQueuedMessage(threadId, messageId)
      }
    ];
    menu.onkeydown = event => {
      if (["ArrowDown", "ArrowUp"].includes(event.key)) {
        event.preventDefault();
        openPopup(menu, { edge: event.key === "ArrowUp" ? "last" : "first" });
      }
    };
    row.oncontextmenu = event => {
      event.preventDefault();
      event.stopPropagation?.();
      if (thread?.backend === "claude" && (thread.capabilities?.remoteQueue !== true || accepted)) return;
      if (queueDrag || event.target.closest(".queued-drag-handle")) return;
      openPopup(menu, { position: { x: event.clientX, y: event.clientY } });
    };
    // 用户改为远程服务保存待发消息：具备 remoteQueue 时允许逐条引导、编辑、删除和排序；
    // 已投递给原生的旧记录仍只展示接收状态，不能伪装成可修改的未发送消息。
    if (thread?.backend === "claude" && thread.capabilities?.remoteQueue !== true && thread.capabilities?.queueSendNow === true
        && message === messages[0] && !threadReadOnly(threadId)) {
      const sendAll = button("立即执行全部", "停止当前回复并执行全部排队消息，保留原版 CLI 未发送草稿",
        () => void steerQueuedMessage(threadId, messageId), "queued-steer-button");
      sendAll.disabled = !active || unavailable || compactionLocked(threadId) || awaitingReceipt || accepted;
      row.append(sendAll);
    }
    if (!threadReadOnly(threadId) && (thread?.backend !== "claude" || thread.capabilities?.remoteQueue === true))
      row.append(steer, ...(thread?.backend === "claude" && accepted ? [] : [menu]));
    if (thread?.backend === "claude" && thread.capabilities?.remoteQueue !== true) queueIcon.hidden = true;
    queue.append(row);
  }
  return queue;
}
export function renderQueueArea() {
  const root = $("#queued-area");
  if (!root) return;
  const messages = currentThreadDisplay()?.queuedMessages;
  const ready = thread?.id === selectedId && Array.isArray(thread.queuedMessages);
  const waitingForForm = !!(thread?.id === selectedId
    && thread.requests?.some(request => request.params?.nativeForm === true));
  // 队列内容可保持不变，但停止/恢复、回执状态切换及原生表单显隐都会改变按钮文案与禁用态，必须纳入刷新判断。
  const signature = JSON.stringify([selectedId, messages, ready, isActiveThread(), waitingForForm, thread?.queuedEdits,
    thread?.capabilities?.queueSendNow, thread?.capabilities?.remoteQueue, session?.device.id, threadReadOnly(), connected,
    compactionLocked(), [...queuedActionBusy], editingQueuedMessage?.message.id, editingQueuedMessage?.state,
    !!editingQueuedMessage?.hydrating,
    typeof queuedEditChain === "function"
      ? queuedEditChain(editingQueuedMessage).map(edit => [edit.editId, edit.state, edit.message?.id])
      : editingQueuedMessage?.editId,
    !!editingMessage, busy, stopping, pending?.id, pending?.action, pending?.receiptState,
    !!pending?.receiptMissing, pending?.payload?.messageId, queueReorder, queuedEditCheckVersion,
    queueDisplayMessages(messages)?.map(message => message.id)]);
  if (root.dataset.queueSignature === signature) return;
  const previous = root.dataset.queueThread === selectedId && root.dataset.queueDevice === session?.device.id
    ? root.querySelector(".queued-messages") : null;
  const scrollTop = previous?.scrollTop || 0;
  if (queueDrag) {
    const visibleIds = (typeof visibleServerQueuedMessages === "function"
      ? visibleServerQueuedMessages(messages || [], selectedId) : (messages || [])).map(message => message.id);
    const changed = queueDrag.threadId === selectedId
      && !sameQueueOrder(queueDrag.ids, visibleIds);
    finishQueueDrag({ render: false });
    if (changed) notice("队列已更新，拖动已取消，请重新调整顺序");
  }
  root.dataset.queueSignature = signature;
  root.dataset.queueThread = selectedId || "";
  root.dataset.queueDevice = session?.device.id || "";
  const queue = renderQueuedMessages(messages, previous);
  const recovery = !threadReadOnly() && !editingQueuedMessage && thread?.queuedEdits?.find(edit => edit.state !== "editing"
    && typeof edit.editId === "string"
    && !(queuedEditActions.has(pending?.action) && pending.payload?.editId === edit.editId));
  const children = queue ? [queue] : [];
  if (recovery) {
    const row = element("div", "queued-edit-recovery");
    const status = element("p", "queued-edit-recovery-text", "正在确认队列编辑结果。");
    row.append(status);
    renderQueuedEditRecoveryControls(row, selectedId, recovery.editId);
    children.push(row);
  }
  // 队列重绘将销毁旧行内菜单按钮；若当前弹层挂载于队列区内则先收起，防止陈旧菜单悬挂并触发过时写操作。
  if (typeof activePopup !== "undefined" && activePopup?.trigger && root.contains?.(activePopup.trigger)) closePopup();
  root.hidden = !children.length;
  root.replaceChildren(...children);
  if (queue) queue.scrollTop = scrollTop;
}
async function removeQueuedMessage(threadId, messageId) {
  if (!threadId || !messageId || threadReadOnly(threadId) || !connected || busy || stopping || pending) return;
  const operationScope = privateInputScope(session), generation = recoveryGeneration;
  const owner = captureReceiptOwner({ threadId });
  const currentAuthorization = () => operationScope === privateInputScope(session) && generation === recoveryGeneration;
  const key = `${threadId}:${messageId}`;
  if (queuedActionBusy.has(key)) return;
  queuedActionBusy.add(key);
  if (selectedId === threadId) renderQueueArea();
  const readVersion = queueVersion;
  try {
    const request = mutate("removeQueued", { threadId, messageId }, { reliable: true });
    updateComposer();
    const result = await request;
    if (!currentAuthorization() || selectedId !== threadId || thread?.id !== threadId) return;
    const applied = (readVersion === queueVersion || queueSnapshotIsVersioned(result))
      && applyQueueSnapshot(threadId, Array.isArray(result?.queuedMessages)
          ? result.queuedMessages
          : (thread.queuedMessages || []).filter(message => message?.id !== messageId), result?.queuedEdits, result);
    if (!applied || result?.queueSyncPending)
      void reloadQueue().catch(error => { if (currentAuthorization()) receiptNotice(owner, error.message, true); });
  } catch (error) {
    if (currentAuthorization()) reportMutationError(error, owner);
  } finally {
    queuedActionBusy.delete(key);
    if (currentAuthorization() && selectedId === threadId) updateComposer();
  }
}
async function pauseQueuedMessage(threadId, messageId) {
  if (!threadId || !messageId || threadReadOnly(threadId) || !connected || busy || stopping || pending) return;
  const operationScope = privateInputScope(session), generation = recoveryGeneration;
  const payload = { threadId, messageId };
  const owner = captureReceiptOwner(payload);
  const currentAuthorization = () => operationScope === privateInputScope(session) && generation === recoveryGeneration;
  const key = `${threadId}:${messageId}`;
  if (queuedActionBusy.has(key)) return;
  queuedActionBusy.add(key);
  if (selectedId === threadId) renderQueueArea();
  const readVersion = queueVersion;
  try {
    const request = mutate("pauseQueued", payload, { reliable: true });
    updateComposer();
    const result = await request;
    if (!currentAuthorization() || selectedId !== threadId || thread?.id !== threadId) return;
    const applied = Array.isArray(result?.queuedMessages)
      && (readVersion === queueVersion || queueSnapshotIsVersioned(result))
      && applyQueueSnapshot(threadId, result.queuedMessages, result?.queuedEdits, result);
    if (!applied || result?.queueSyncPending)
      void reloadQueue().catch(error => { if (currentAuthorization()) receiptNotice(owner, error.message, true); });
  } catch (error) {
    if (currentAuthorization()) {
      reportMutationError(error, owner);
      // 明确失败（如 409 消息已离队或状态已变）且未保留待查回执时立即同步服务端队列，避免前端滞留过期状态；
      // 跳过本地未提交拦截（notSubmitted）及 401/断连恢复期，避免在重登恢复页多发请求或二次弹错。
      if (!error?.notSubmitted && error?.code !== 401 && connected
          && !receiptForPayload(payload) && selectedId === threadId)
        void reloadQueue().catch(reloadError => {
          if (currentAuthorization() && connected && reloadError?.code !== 401)
            receiptNotice(owner, reloadError.message, true);
        });
    }
  } finally {
    queuedActionBusy.delete(key);
    if (currentAuthorization() && selectedId === threadId) updateComposer();
  }
}
async function resumeQueuedMessage(threadId, messageId) {
  if (!threadId || !messageId || threadReadOnly(threadId) || !connected || busy || stopping || pending) return;
  const operationScope = privateInputScope(session), generation = recoveryGeneration;
  const payload = { threadId, messageId };
  const owner = captureReceiptOwner(payload);
  const currentAuthorization = () => operationScope === privateInputScope(session) && generation === recoveryGeneration;
  const key = `${threadId}:${messageId}`;
  if (queuedActionBusy.has(key)) return;
  queuedActionBusy.add(key);
  if (selectedId === threadId) renderQueueArea();
  const readVersion = queueVersion;
  try {
    const request = mutate("resumeQueued", payload, { reliable: true });
    updateComposer();
    const result = await request;
    if (!currentAuthorization() || selectedId !== threadId || thread?.id !== threadId) return;
    const applied = Array.isArray(result?.queuedMessages)
      && (readVersion === queueVersion || queueSnapshotIsVersioned(result))
      && applyQueueSnapshot(threadId, result.queuedMessages, result?.queuedEdits, result);
    if (!applied || result?.queueSyncPending)
      void reloadQueue().catch(error => { if (currentAuthorization()) receiptNotice(owner, error.message, true); });
    if (!isActiveThread()) scheduleReload();
  } catch (error) {
    if (currentAuthorization()) {
      reportMutationError(error, owner);
      // 例如后台轮次失败将手动暂停项升级为系统暂停后，点击“重试”收到 409 时必须立即刷新队列以同步为系统暂停态，避免无限 409 循环；
      // 跳过本地未提交拦截（notSubmitted）及 401/断连恢复期，避免在重登恢复页多发请求或二次弹错。
      if (!error?.notSubmitted && error?.code !== 401 && connected
          && !receiptForPayload(payload) && selectedId === threadId)
        void reloadQueue().catch(reloadError => {
          if (currentAuthorization() && connected && reloadError?.code !== 401)
            receiptNotice(owner, reloadError.message, true);
        });
    }
  } finally {
    queuedActionBusy.delete(key);
    if (currentAuthorization() && selectedId === threadId) updateComposer();
  }
}
async function steerQueuedMessage(threadId, messageId) {
  if (!threadId || !messageId || threadReadOnly(threadId) || !connected || busy || stopping || pending
      || compactionLocked(threadId)) return;
  // 用户要求普通消息不能被原生当成问答答案；表单等待期间仍可编辑、删除和排序队列。
  if (thread?.id === threadId && thread.requests?.some(request => request.params?.nativeForm === true)) {
    notice("请先回答或取消当前问题表单", true); return;
  }
  const operationScope = privateInputScope(session), generation = recoveryGeneration;
  const owner = captureReceiptOwner({ threadId });
  const currentAuthorization = () => operationScope === privateInputScope(session) && generation === recoveryGeneration;
  const key = `${threadId}:${messageId}`;
  if (queuedActionBusy.has(key)) return;
  const queuedMessage = thread?.id === threadId
    ? thread.queuedMessages?.find(message => message?.id === messageId) : null;
  const compact = queuedMessage?.action === "compact";
  if (compact && isActiveThread()) return;
  const preview = {
    threadId,
    messageId,
    clientId: queuedMessage?.clientUserMessageId
      ?? queuedMessage?.submissionOptions?.clientUserMessageId
      ?? null,
    text: queueMessageText(queuedMessage)
  };
  const sendDisplay = compact ? null : rememberSendDisplay({
    threadId, clientUserMessageId: preview.clientId || messageId, prompt: preview.text,
    images: queuedMessage?.context?.imageAttachments || queuedMessage?.images || [],
    files: queuedMessage?.context?.fileAttachments || queuedMessage?.files || [],
    skills: queuedMessage?.context?.skills || queuedMessage?.skills || []
  });
  if (sendDisplay) sendDisplay.messageId = messageId;
  queuedActionBusy.add(key);
  // 引导中不插入正文；成功后使用同一份确认展示缓存，不能因历史尚未同步而移除。
  if (!compact) setPendingSteer(preview);
  recordDiagnostic("remote.steer", { phase: "request" });
  renderMessages();
  if (selectedId === threadId) renderQueueArea();
  const readVersion = queueVersion;
  const startedAt = performance.now();
  try {
    const request = mutate("steerQueued", { threadId, messageId }, { reliable: true });
    updateComposer();
    const result = await request;
    if (!currentAuthorization()) return;
    if (sendDisplay) confirmSendDisplay(sendDisplay.payload, result, { steering: true });
    if (pendingSteer === preview) setPendingSteer(null);
    if (selectedId === threadId && thread?.id === threadId) {
      if (readVersion === queueVersion || queueSnapshotIsVersioned(result))
        applyQueueSnapshot(threadId, Array.isArray(result?.queuedMessages)
          ? result.queuedMessages
          : (thread.queuedMessages || []).filter(message => message?.id !== messageId), result?.queuedEdits, result);
      renderMessages();
      const reloadStartedAt = performance.now();
      void reloadThread().then(() => {
        if (!currentAuthorization()) return;
        recordDiagnostic("remote.steer.reload", {
          phase: "complete", durationMs: performance.now() - reloadStartedAt
        });
      }).catch(error => {
        if (!currentAuthorization()) return;
        recordDiagnostic("remote.steer.reload", {
          phase: "failure", durationMs: performance.now() - reloadStartedAt,
          errorType: error?.name || "Error", reason: "network-error"
        });
        receiptNotice(owner, error.message, true);
      });
    }
    recordDiagnostic("remote.steer", {
      phase: "complete", durationMs: performance.now() - startedAt
    });
  } catch (error) {
    if (!currentAuthorization()) return;
    finishSendDisplay(sendDisplay, !receiptForPayload(owner.payload));
    if (pendingSteer === preview) {
      setPendingSteer(null);
      renderMessages();
    }
    recordDiagnostic("remote.steer", {
      phase: "failure", durationMs: performance.now() - startedAt,
      errorType: error?.name || "Error", reason: "network-error"
    });
    reportMutationError(error, owner);
  } finally {
    if (pendingSteer === preview && (!currentAuthorization() || selectedId !== threadId)) setPendingSteer(null);
    queuedActionBusy.delete(key);
    if (currentAuthorization() && selectedId === threadId) updateComposer();
  }
}
