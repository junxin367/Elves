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
  renderSidebar, updateComposer
} from "../../core/actions.js";
import {
  getConversationPanesForThread, getMainConversationPane, getMainPaneRef, readMainSessionState
} from "../../core/pane-registry.js";
import { busy, connected, session, stopping } from "../../core/state.js";
import { getLiveThreadStore } from "../conversation/live-store.js";
import { beginReceiptActivity, captureReceiptOwner, receiptActivityForThread, receiptNotice } from "../conversation/receipt-context.js";
import { receiptForPayload } from "../conversation/receipt-registry.js";
import { recoveryGeneration } from "../composer/drafts.js";
import { beginSendTiming, observeSendTimingQueue } from "../composer/send-timing.js";
import { compactionLocked } from "../conversation/compaction.js";
import { scheduleReload } from "../conversation/event-sync.js";
import { pending, reportMutationError } from "../conversation/pending-state.js";
import { editingMessage } from "../messages/message-edit.js";
import { beginQueuedMessageEdit, finishQueuedMessageEdit } from "./queued-edit.js";
import {
  confirmSendDisplay, confirmedSendDisplayFor, finishSendDisplay, reconcileSentMessageDisplays,
  rememberSendDisplay, sentMessageDisplayFor
} from "./sent-display.js";
import {
  editingQueuedMessage, getPaneEditingQueuedMessage, getQueueReorderFor, hasQueuedActionBusyForThread, moveQueueDrag, moveQueueItem, pendingSteer, queueDrag,
  queueMessageDisplayPrompt, queueMessageIdentity, queueMessageQuotes, queueMessageText,
  queueReorder, queueSnapshotIsVersioned,
  queuedActionBusy, queuedEditActions, queuedEditChain, queuedEditCheckVersion,
  queuedEditContainsMessage, queuedEdits, sameQueueOrder, scrollQueueDrag,
  setPendingSteer, setQueueDrag, setQueueReorder, setQueueReorderFor
} from "./state.js";
import { backendConnected, isActiveThread, privateInputScope, threadReadOnly } from "../session/capabilities.js";
import { currentThreadDisplay } from "../session/thread-cache.js";
import { conversationInstanceId } from "../session/instances.js";
import { applySidebarThreadQueue } from "../sidebar/list-state.js";

function hiddenQueuedEditingIds(threadId = readMainSessionState().selectedId, pane = null) {
  const activeEdit = pane && !pane.primaryMain && typeof getPaneEditingQueuedMessage === "function"
    ? getPaneEditingQueuedMessage(pane)
    : (typeof editingQueuedMessage !== "undefined" ? editingQueuedMessage : null);
  if (!activeEdit || activeEdit.threadId !== threadId) return null;
  const chain = typeof queuedEditChain === "function" ? queuedEditChain(activeEdit) : [activeEdit];
  const ids = new Set(chain.filter(edit => edit?.state === "editing" && edit.message?.id).map(edit => edit.message.id));
  return ids.size ? ids : null;
}
function visibleServerQueuedMessages(messages = readMainSessionState().thread?.queuedMessages, threadId = readMainSessionState().selectedId, pane = null) {
  if (!Array.isArray(messages)) return [];
  const hiddenIds = hiddenQueuedEditingIds(threadId, pane);
  return messages.filter(message => message && !confirmedSendDisplayFor(message, threadId) && !(hiddenIds && hiddenIds.has(message.id)));
}
function queueReorderAvailable(pane = null) {
  if (pane?.disposed || pane?.visible === false) return false;
  const isSide = Boolean(pane && !pane.primaryMain);
  const threadId = isSide ? (pane.threadId || "") : readMainSessionState().selectedId;
  const thread = isSide ? (pane.state?.thread?.id === threadId ? pane.state.thread : null) : readMainSessionState().thread;
  const activeEdit = isSide && typeof getPaneEditingQueuedMessage === "function"
    ? getPaneEditingQueuedMessage(pane)
    : (typeof editingQueuedMessage !== "undefined" ? editingQueuedMessage : null);
  const activeReceipt = isSide
    ? (threadId && typeof receiptForPayload === "function" ? receiptForPayload({ threadId }) : null)
    : pending;
  const activity = isSide && threadId && typeof receiptActivityForThread === "function" ? receiptActivityForThread(threadId) : null;
  const isBusy = isSide ? Boolean(pane.composer?.state?.sending || activity?.busy) : busy;
  const isStopping = isSide ? Boolean(pane.composer?.state?.stopping || activity?.stopping) : stopping;
  const hiddenIds = typeof hiddenQueuedEditingIds === "function" ? hiddenQueuedEditingIds(threadId, pane) : null;
  const messages = Array.isArray(thread?.queuedMessages)
    ? thread.queuedMessages.filter(message => !(hiddenIds && hiddenIds.has(message?.id))) : null;
  const threadQueuedBusy = typeof hasQueuedActionBusyForThread === "function"
    ? hasQueuedActionBusyForThread(threadId)
    : queuedActionBusy.size > 0;
  const paneOnline = isSide && typeof backendConnected === "function" ? backendConnected(thread || threadId) : connected;
  return (thread?.backend !== "claude" || thread.capabilities?.remoteQueue === true)
    && !!threadId && thread?.id === threadId && paneOnline && !threadReadOnly(threadId)
    && !isBusy && !isStopping && !activeReceipt && !threadQueuedBusy
    && activeEdit?.state !== "starting" && !activeEdit?.hydrating
    && Array.isArray(messages) && messages.length > 1
    && messages.every(message => message?.id && message.remoteDeliveryState !== "accepted"
      && !confirmedSendDisplayFor(message, threadId)
      && (!message.submission?.status || message.submission.status === "queued"));
}
export function queueDisplayMessages(messages, pane = null) {
  if (!Array.isArray(messages)) return messages;
  const isSide = Boolean(pane && !pane.primaryMain);
  const threadId = isSide ? (pane.threadId || "") : readMainSessionState().selectedId;
  const activeReceipt = isSide
    ? (threadId && typeof receiptForPayload === "function" ? receiptForPayload({ threadId }) : null)
    : pending;
  const hiddenIds = typeof hiddenQueuedEditingIds === "function" ? hiddenQueuedEditingIds(threadId, pane) : null;
  const visible = hiddenIds ? messages.filter(message => !hiddenIds.has(message?.id)) : messages;
  const localReorder = typeof getQueueReorderFor === "function" ? getQueueReorderFor(threadId) : queueReorder;
  const reorder = localReorder?.deviceId === session?.device.id && localReorder?.threadId === threadId ? localReorder
    : activeReceipt?.action === "reorderQueued" && activeReceipt.deviceId === session?.device.id ? activeReceipt.payload : null;
  if (reorder?.threadId !== threadId
      || !sameQueueOrder(visible.map(message => message.id), reorder.expectedMessageIds))
    return visible.filter(message => !confirmedSendDisplayFor(message, threadId));
  const byId = new Map(visible.map(message => [message.id, message]));
  return reorder.messageIds.map(id => byId.get(id)).filter(message => message && !confirmedSendDisplayFor(message, threadId));
}
export function applyQueueReorderResult(id, result, readVersion, pane = null) {
  const panes = targetPanesForQueue(id, pane);
  if (!panes.length) return;
  for (const targetPane of panes) {
    const state = targetPane?.state;
    if (!state || id !== state.threadId || state.thread?.id !== id) continue;
    const versionMatches = pane || targetPane.primaryMain ? readVersion === state.queueVersion : false;
    if (!Array.isArray(result?.queuedMessages)
        || (!versionMatches && !queueSnapshotIsVersioned(result))
        || !applyQueueSnapshot(id, result.queuedMessages, result.queuedEdits, result, {
          pane: targetPane,
          broadcast: panes.length === 1
        }))
      void reloadQueue(targetPane).catch(error => {
        if (error?.name === "AbortError" || targetPane?.disposed) return;
        if (typeof receiptNotice === "function" && typeof captureReceiptOwner === "function") {
          receiptNotice(captureReceiptOwner({ threadId: id }), `队列顺序同步失败：${error.message}`, true);
        } else {
          notice(`队列顺序同步失败：${error.message}`, true);
        }
      });
  }
}
async function reorderQueuedMessages(threadId, expectedMessageIds, messageIds, focusId = null, pane = null) {
  const isSide = Boolean(pane && !pane.primaryMain);
  const activeThreadId = () => (isSide ? (pane.threadId || "") : readMainSessionState().selectedId);
  const activeThread = () => (isSide ? (pane.state?.thread?.id === threadId ? pane.state.thread : null) : readMainSessionState().thread);
  const refreshPane = () => {
    if (isSide) {
      if (!pane.disposed) pane.composer?.updateComposer?.();
    } else updateComposer();
  };
  if (threadId !== activeThreadId() || !queueReorderAvailable(pane)
      || sameQueueOrder(expectedMessageIds, messageIds)) return;
  const currentIds = (typeof visibleServerQueuedMessages === "function"
    ? visibleServerQueuedMessages(activeThread()?.queuedMessages, threadId, pane) : (activeThread()?.queuedMessages || [])).map(message => message.id);
  if (!sameQueueOrder(currentIds, expectedMessageIds)) {
    notice("队列已变化，请重新调整顺序", true);
    return;
  }
  const payload = { threadId, messageIds, expectedMessageIds };
  const readVersion = isSide ? (pane.state?.queueVersion ?? 0) : readMainSessionState().queueVersion;
  const preview = { ...payload, deviceId: session.device.id };
  if (typeof setQueueReorderFor === "function") setQueueReorderFor(threadId, preview);
  else setQueueReorder(preview);
  const owner = captureReceiptOwner(payload), finishActivity = beginReceiptActivity(payload); refreshPane();
  try {
    const result = await mutate("reorderQueued", payload, { reliable: true });
    if (session?.device.id === preview.deviceId) applyQueueReorderResult(threadId, result, readVersion, isSide ? pane : null);
  } catch (error) {
    reportMutationError(error, owner);
    if (!receiptForPayload(payload) && activeThreadId() === threadId) void reloadQueue(isSide ? pane : null).catch(error => receiptNotice(owner, error.message, true));
  } finally {
    const currentPreview = typeof getQueueReorderFor === "function" ? getQueueReorderFor(threadId) : queueReorder;
    if (currentPreview === preview) {
      if (typeof setQueueReorderFor === "function") setQueueReorderFor(threadId, null);
      else setQueueReorder(null);
    }
    finishActivity(); refreshPane();
    if (focusId && activeThreadId() === threadId) {
      const scopeRoot = isSide ? (pane.composer?.refs?.queuedArea || pane.root || document) : document;
      const row = [...scopeRoot.querySelectorAll(".queued-message[data-message-id]")].find(row => row.dataset.messageId === focusId);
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
  const dragPane = drag.pane || null;
  const isSide = Boolean(dragPane && !dragPane.primaryMain);
  const root = isSide ? (dragPane.composer?.refs?.queuedArea || dragPane.refs?.queuedArea || null) : getMainPaneRef("queuedArea");
  if (root) delete root.dataset.queueSignature;
  const activeThreadId = isSide ? (dragPane.threadId || "") : readMainSessionState().selectedId;
  const activeThread = isSide ? (dragPane.state?.thread?.id === activeThreadId ? dragPane.state.thread : null) : readMainSessionState().thread;
  if (commit && drag.active && !dragPane?.disposed && dragPane?.visible !== false && activeThreadId === drag.threadId
      && !sameQueueOrder(drag.ids, drag.order) && queueReorderAvailable(dragPane)) {
    const currentIds = (typeof visibleServerQueuedMessages === "function"
      ? visibleServerQueuedMessages(activeThread?.queuedMessages, drag.threadId, dragPane) : (activeThread?.queuedMessages || [])).map(message => message.id);
    const hapticEndAllowed = sameQueueOrder(currentIds, drag.ids);
    void reorderQueuedMessages(drag.threadId, drag.ids, drag.order, null, dragPane);
    if (hapticEnd && drag.userInitiated && hapticEndAllowed) performAndroidHapticFeedback("drag-end");
  } else if (render && !dragPane?.disposed) renderQueueArea(isSide ? root : null, dragPane);
}
function beginQueueDrag(event, handle, row, queue, messageId, pane = null) {
  if (event.button !== 0 || event.isPrimary === false || queueDrag || !queueReorderAvailable(pane)) return;
  event.preventDefault();
  closePopup();
  const isSide = Boolean(pane && !pane.primaryMain);
  if (isSide) pane.composer?.closeMenus?.();
  else closeComposerMenus();
  const threadId = isSide ? (pane.threadId || "") : readMainSessionState().selectedId;
  const thread = isSide ? (pane.state?.thread?.id === threadId ? pane.state.thread : null) : readMainSessionState().thread;
  const drag = {
    pane,
    threadId,
    ids: (typeof visibleServerQueuedMessages === "function"
      ? visibleServerQueuedMessages(thread?.queuedMessages, threadId, pane) : (thread?.queuedMessages || [])).map(message => message.id),
    messageId, handle, row, queue, pointerId: event.pointerId,
    x: event.clientX, y: event.clientY, startY: event.clientY,
    userInitiated: event.isTrusted === true, active: false, order: [], timer: null, frame: null
  };
  setQueueDrag(drag);
  const activate = () => {
    if (queueDrag !== drag || !handle.isConnected || !queueReorderAvailable(pane)) { finishQueueDrag(); return; }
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
export function reconcileQueuedEditRecovery(threadId, edits) {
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
function targetPanesForQueue(id, pane = null) {
  if (pane && !pane.disposed && pane.threadId === id) return [pane];
  if (typeof getConversationPanesForThread === "function") {
    return getConversationPanesForThread(id, { includeMain: true });
  }
  const mainPane = typeof getMainConversationPane === "function" ? getMainConversationPane() : null;
  return mainPane && !mainPane.disposed && mainPane.threadId === id ? [mainPane] : [];
}
export function applyQueueSnapshot(id, messages, edits, snapshot = null, { authoritative = false, readVersion = null, pane = null, broadcast = undefined } = {}) {
  if (!id || !Array.isArray(messages)) return false;
  if (typeof applySidebarThreadQueue === "function"
      && applySidebarThreadQueue(id, { queuedMessages: messages, queuePaused: snapshot?.queuePaused })) {
    try { if (typeof renderSidebar === "function") renderSidebar(); } catch {}
  }
  const panes = targetPanesForQueue(id, pane);
  if (!panes.length) return false;
  let ok = true;
  const shouldBroadcast = broadcast !== undefined ? broadcast : panes.length === 1;
  for (const targetPane of panes) {
    const outcome = targetPane.applyQueueSnapshot?.(messages, edits, snapshot, {
      authoritative,
      readVersion,
      threadId: id,
      broadcast: shouldBroadcast
    });
    if (!outcome || outcome.needsReload) ok = false;
  }
  return ok;
}
export function applyQueueRead(id, snapshot, readVersion, pane = null) {
  if (!Array.isArray(snapshot?.queuedMessages)) return true;
  const panes = targetPanesForQueue(id, pane);
  if (!panes.length) return true;
  let allApplied = true;
  const versioned = queueSnapshotIsVersioned(snapshot);
  for (const targetPane of panes) {
    const currentQueueVer = targetPane.state?.queueVersion ?? 0;
    const checkVersion = pane || targetPane.primaryMain;
    if (checkVersion && readVersion !== currentQueueVer && !versioned) continue;
    if (!checkVersion && !versioned) {
      allApplied = false;
      void reloadQueue(targetPane).catch(error => {
        if (error?.name === "AbortError" || targetPane?.disposed) return;
        if (typeof receiptNotice === "function" && typeof captureReceiptOwner === "function") {
          receiptNotice(captureReceiptOwner({ threadId: id }), `队列正在重新核对：${error.message}`, true);
        } else {
          notice(`队列正在重新核对：${error.message}`, true);
        }
      });
      continue;
    }
    const applied = applyQueueSnapshot(id, snapshot.queuedMessages, snapshot.queuedEdits, snapshot, {
      authoritative: true,
      readVersion: checkVersion ? readVersion : null,
      pane: targetPane,
      broadcast: panes.length === 1
    });
    if (!applied) {
      allApplied = false;
      void reloadQueue(targetPane).catch(error => {
        if (error?.name === "AbortError" || targetPane?.disposed) return;
        if (typeof receiptNotice === "function" && typeof captureReceiptOwner === "function") {
          receiptNotice(captureReceiptOwner({ threadId: id }), `队列正在重新核对：${error.message}`, true);
        } else {
          notice(`队列正在重新核对：${error.message}`, true);
        }
      });
    }
  }
  return allApplied;
}
export async function reloadQueue(pane = null) {
  const targetPane = pane || (typeof getMainConversationPane === "function" ? getMainConversationPane() : null);
  if (!targetPane?.reloadQueue) return;
  return targetPane.reloadQueue();
}
export function applyQueuedSendResult(id, result, readVersion, payload = null, pane = null) {
  const resultThreadId = result?.threadId ?? result?.conversationId;
  if (!id || resultThreadId && resultThreadId !== id) return false;
  const queued = isQueuedSendResult(result);
  const panes = targetPanesForQueue(id, pane);
  const paneTurns = panes[0]?.state?.turns || null;
  if (payload && confirmSendDisplay(payload, result, { steering: result?.steered === true, paneTurns })) {
    if (id === readMainSessionState().selectedId) {
      renderMessages();
      // 直发结果由调用方统一安排同步刷新，避免额外启动 450ms 定时器与随后的 reloadThread 串联重读。
      if (queued) scheduleReload();
    }
    for (const targetPane of panes) {
      if (!targetPane.primaryMain) targetPane.scheduleMessages?.();
    }
  }
  if (Array.isArray(result?.queuedMessages) || result?.queueSyncPending) {
    if (!panes.length) reconcileSentMessageDisplays(id, result.queuedMessages, { removeMissing: false });
    const versioned = queueSnapshotIsVersioned(result);
    for (const targetPane of panes) {
      const currentVer = targetPane.state?.queueVersion ?? 0;
      const versionMatches = pane || targetPane.primaryMain ? readVersion === currentVer : false;
      if (!Array.isArray(result.queuedMessages)
          || (!versionMatches && !versioned)
          || !applyQueueSnapshot(id, result.queuedMessages, result.queuedEdits, result, {
            pane: targetPane,
            broadcast: panes.length === 1
          })) {
        void reloadQueue(targetPane).catch(error => recordDiagnostic("remote.send.queue", {
          phase: "failure", errorType: error?.name || "Error"
        }));
      }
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
  const panes = targetPanesForQueue(id);
  const paneTurns = panes[0]?.state?.turns || null;
  let record = sentMessageDisplayFor({ id: messageId }, id);
  if (!record) {
    let message = readMainSessionState().thread?.id === id
      ? readMainSessionState().thread.queuedMessages?.find(item => item.id === messageId) : null;
    if (!message && panes.length) {
      for (const pane of panes) {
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
      const quotes = typeof queueMessageQuotes === "function"
        ? queueMessageQuotes(message)
        : (message.context?.quotes || message.context?.composerDraft?.quotes || []);
      const prompt = typeof queueMessageDisplayPrompt === "function"
        ? queueMessageDisplayPrompt(message)
        : queueMessageText(message);
      record = rememberSendDisplay({
        threadId: id, clientUserMessageId: queueMessageIdentity(message) || messageId,
        prompt, images: message.context?.imageAttachments || message.images || [],
        files: message.context?.fileAttachments || message.files || [],
        skills: message.context?.skills || message.skills || [],
        quotes
      }, paneTurns);
      if (record) record.messageId = messageId;
    }
  }
  if (record) confirmSendDisplay(record.payload, result, { steering: true, paneTurns });
}
// 用户要求侧边会话与主会话共用同一套排队消息展示、拖拽/键盘排序、引导/重试按钮与更多/右键操作菜单。
function renderQueuedMessages(messages, previous = null, pane = null) {
  const isSide = Boolean(pane && !pane.primaryMain);
  const threadId = isSide ? (pane.threadId || "") : readMainSessionState().selectedId;
  const thread = isSide ? (pane.state?.thread?.id === threadId ? pane.state.thread : null) : readMainSessionState().thread;
  const active = isSide ? (pane.isActiveThread?.() === true) : isActiveThread();
  const activeEdit = isSide && typeof getPaneEditingQueuedMessage === "function"
    ? getPaneEditingQueuedMessage(pane)
    : (typeof editingQueuedMessage !== "undefined" ? editingQueuedMessage : null);
  const activeReceipt = isSide
    ? (threadId && typeof receiptForPayload === "function" ? receiptForPayload({ threadId }) : null)
    : pending;
  const activity = isSide && threadId && typeof receiptActivityForThread === "function" ? receiptActivityForThread(threadId) : null;
  const isBusy = isSide ? Boolean(pane.composer?.state?.sending || activity?.busy) : busy;
  const isStopping = isSide ? Boolean(pane.composer?.state?.stopping || activity?.stopping) : stopping;
  const activeEditingMsg = isSide ? null : (typeof editingMessage !== "undefined" ? editingMessage : null);
  messages = queueDisplayMessages(messages, pane);
  if (activeEdit?.threadId === threadId) {
    const hiddenIds = new Set(
      (typeof queuedEditChain === "function" ? queuedEditChain(activeEdit) : [activeEdit])
        .filter(edit => edit?.state === "editing" && edit.message?.id)
        .map(edit => edit.message.id)
    );
    if (hiddenIds.size) messages = messages?.filter(message => !hiddenIds.has(message?.id));
  }
  if (!Array.isArray(messages) || !messages.length) return null;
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
    const pendingForMessage = ["steerQueued", "pauseQueued", "resumeQueued"].includes(activeReceipt?.action)
      && activeReceipt.payload?.threadId === threadId && activeReceipt.payload?.messageId === messageId;
    const pendingInFlight = pendingForMessage
      && (queuedActionBusy.has(key) || activeReceipt.receiptState === "pending")
      && !["checking", "unknown", "failed"].includes(activeReceipt.receiptState)
      && !activeReceipt.receiptMissing
      && message.submission?.status !== "outcome-unknown";
    const awaitingReceipt = message.submission?.status === "outcome-unknown"
      || (pendingForMessage && !pendingInFlight);
    const steering = pendingInFlight && activeReceipt?.action === "steerQueued";
    const pausing = pendingInFlight && activeReceipt?.action === "pauseQueued";
    const resuming = pendingInFlight && activeReceipt?.action === "resumeQueued";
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
    queueIcon.disabled = !queueReorderAvailable(pane);
    queueIcon.hidden = threadReadOnly(threadId);
    row.dataset.reorderable = String(!queueIcon.disabled);
    queueIcon.append(icon("queue"));
    queueIcon.onpointerdown = event => beginQueueDrag(event, queueIcon, row, queue, messageId, pane);
    queueIcon.oncontextmenu = event => { event.preventDefault(); event.stopPropagation(); };
    queueIcon.ondragstart = event => event.preventDefault();
    row.onpointerdown = event => {
      if (event.pointerType !== "mouse" || event.target.closest("button,a,input,textarea,select")) return;
      beginQueueDrag(event, queueIcon, row, queue, messageId, pane);
    };
    queueIcon.onkeydown = event => {
      if (!["ArrowUp", "ArrowDown"].includes(event.key) || queueDrag || !queueReorderAvailable(pane)) return;
      event.preventDefault();
      const liveThread = isSide ? (pane.state?.thread?.id === threadId ? pane.state.thread : null) : readMainSessionState().thread;
      const ids = (typeof visibleServerQueuedMessages === "function"
        ? visibleServerQueuedMessages(liveThread?.queuedMessages, threadId, pane) : (liveThread?.queuedMessages || [])).map(message => message.id);
      const next = moveQueueItem(ids, messageId,
        ids.indexOf(messageId) + (event.key === "ArrowUp" ? -1 : 1));
      if (event.isTrusted === true && !sameQueueOrder(ids, next))
        performAndroidHapticFeedback("drag-tick");
      void reorderQueuedMessages(threadId, ids, next, messageId, pane);
    };
    const attachmentSignature = JSON.stringify([
      message.remoteImages, message.context?.imageAttachments, message.context?.fileAttachments
    ]);
    const previousAttachment = previousAttachments.get(messageId);
    const thumbnails = [...(previousAttachment?.querySelectorAll?.("img") || [])];
    const thumbnailsHealthy = thumbnails.every(img => !img.complete || img.naturalWidth > 0);
    const attachments = previousAttachment?.remoteAttachmentSignature === attachmentSignature
        && thumbnailsHealthy
      ? previousAttachment : typeof renderQueuedMessageAttachments === "function"
        ? renderQueuedMessageAttachments(message) : null;
    if (attachments) attachments.remoteAttachmentSignature = attachmentSignature;
    const quotedList = (Array.isArray(message.context?.quotes) ? message.context.quotes
      : (Array.isArray(message.context?.composerDraft?.quotes) ? message.context.composerDraft.quotes : []))
      .filter(q => q?.placement !== "inline");
    const quoteBadge = quotedList.length
      ? (() => {
          const badge = element("span", "queued-quote-badge");
          badge.append(icon("quote"), element("span", "", `${quotedList.length} 处引用`));
          return badge;
        })()
      : null;
    const displayPrompt = (typeof queueMessageDisplayPrompt === "function"
      ? queueMessageDisplayPrompt(message) : queueMessageText(message))
      || (quotedList.length ? `含 ${quotedList.length} 处引用` : "待执行消息");
    row.append(queueIcon, ...(attachments ? [attachments] : []), ...(quoteBadge ? [quoteBadge] : []),
      element("p", "queued-message-text", displayPrompt));
    const paneOnline = isSide && typeof backendConnected === "function" ? backendConnected(thread || threadId) : connected;
    const unavailable = !threadId || !messageId || thread?.id !== threadId
      || !Array.isArray(thread.queuedMessages) || threadReadOnly(threadId) || !paneOnline
      || isBusy || isStopping || !!activeReceipt || queuedActionBusy.has(key)
      || !!message.submission?.status && message.submission.status !== "queued";
    const steer = button("", accepted ? "消息已发送，队列记录待同步"
      : steering ? "正在引导此队列消息" : pausing ? "正在暂停此队列消息" : resuming ? "正在恢复此队列消息"
      : awaitingReceipt ? "队列消息结果待确认"
      : manualPaused ? "重试此队列消息" : compact ? active ? "等待当前任务结束后压缩" : "执行排队压缩"
      : retryable ? "重试此队列消息" : "引导此队列消息",
      () => void (manualPaused ? resumeQueuedMessage(threadId, messageId, pane) : steerQueuedMessage(threadId, messageId, pane)),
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
    menu.id = isSide ? `queued-menu-${pane.id || "side"}-${messageId}` : `queued-menu-${messageId}`;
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
    // 用户要求消息队列菜单使用“暂停消息”“删除消息”，操作仍作用于当前单条消息。
    menu.menuOptions = [
      ...(!compact ? [{
        label: "编辑消息",
        icon: "edit",
        // 用户要求参考 Codex App：编辑某条排队消息时允许直接点击编辑其他排队消息，
        // 仅在取回/加载进行中、历史消息编辑中、请求在途、编辑栈达上限或当前消息缺少编辑身份时禁用。
        disabled: accepted || activeEdit?.state === "starting" || !!activeEdit?.hydrating
          || !!activeEditingMsg || isBusy || !!activeReceipt
          || (typeof hasQueuedActionBusyForThread === "function" ? hasQueuedActionBusyForThread(threadId) : queuedActionBusy.size > 0)
          || (typeof queuedEditChain === "function" && queuedEditChain(activeEdit).length >= 32)
          || (typeof queuedEditContainsMessage === "function" && queuedEditContainsMessage(activeEdit, messageId))
          || typeof message?.clientUserMessageId !== "string" || !Number.isFinite(message?.createdAt),
        action: () => beginQueuedMessageEdit(threadId, message, pane)
      }] : []),
      ...(!accepted ? [{
        label: "暂停消息",
        value: "pause",
        icon: "pauseMenu",
        // 用户要求在“消息队列更多”菜单删除项上方提供单条暂停功能；已暂停、待确认或不可操作的消息不再重复暂停。
        disabled: alreadyPaused || awaitingReceipt || unavailable || message.canSendNow === false,
        action: () => void pauseQueuedMessage(threadId, messageId, pane)
      }] : []),
      {
        label: accepted ? "移除已发送记录" : "删除消息",
        value: "remove",
        icon: "trash",
        danger: true,
        action: () => void removeQueuedMessage(threadId, messageId, pane)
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
      const hasPoint = Number.isFinite(event.clientX) && Number.isFinite(event.clientY)
        && event.clientX >= 0 && event.clientY >= 0 && (event.clientX > 0 || event.clientY > 0);
      const touchOrPen = (event.pointerType === "touch" || event.pointerType === "pen") && hasPoint;
      const keyboardTrigger = !touchOrPen && (event.button === -1 || event.pointerType === "" || event.pointerId === -1 || !hasPoint);
      const position = keyboardTrigger ? null : { x: event.clientX, y: event.clientY };
      openPopup(menu, { position });
    };
    // 用户改为远程服务保存待发消息：具备 remoteQueue 时允许逐条引导、编辑、删除和排序；
    // 已投递给原生的旧记录仍只展示接收状态，不能伪装成可修改的未发送消息。
    if (thread?.backend === "claude" && thread.capabilities?.remoteQueue !== true && thread.capabilities?.queueSendNow === true
        && message === messages[0] && !threadReadOnly(threadId)) {
      const sendAll = button("立即执行全部", "停止当前回复并执行全部排队消息，保留原版 CLI 未发送草稿",
        () => void steerQueuedMessage(threadId, messageId, pane), "queued-steer-button");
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
export function renderQueueArea(rootOverride = null, pane = null) {
  const isSide = Boolean(pane && !pane.primaryMain);
  const root = rootOverride || (isSide ? (pane.composer?.refs?.queuedArea || pane.refs?.queuedArea || null) : getMainPaneRef("queuedArea"));
  if (!root) return;
  const timingRenderStarted = globalThis.performance?.now?.() ?? Date.now();
  const threadId = isSide ? (pane.threadId || "") : readMainSessionState().selectedId;
  const thread = isSide ? (pane.state?.thread?.id === threadId ? pane.state.thread : null) : readMainSessionState().thread;
  const messages = isSide ? thread?.queuedMessages : currentThreadDisplay()?.queuedMessages;
  const ready = Boolean(threadId && thread?.id === threadId && Array.isArray(thread.queuedMessages));
  const waitingForForm = !!(threadId && thread?.id === threadId
    && thread.requests?.some(request => request.params?.nativeForm === true));
  const active = isSide ? (pane.isActiveThread?.() === true) : isActiveThread();
  const activeEdit = isSide && typeof getPaneEditingQueuedMessage === "function"
    ? getPaneEditingQueuedMessage(pane)
    : (typeof editingQueuedMessage !== "undefined" ? editingQueuedMessage : null);
  const activeReceipt = isSide
    ? (threadId && typeof receiptForPayload === "function" ? receiptForPayload({ threadId }) : null)
    : pending;
  const activity = isSide && threadId && typeof receiptActivityForThread === "function" ? receiptActivityForThread(threadId) : null;
  const isBusy = isSide ? Boolean(pane.composer?.state?.sending || activity?.busy) : busy;
  const isStopping = isSide ? Boolean(pane.composer?.state?.stopping || activity?.stopping) : stopping;
  const activeEditingMsg = isSide ? null : (typeof editingMessage !== "undefined" ? editingMessage : null);
  const threadQueueReorder = typeof getQueueReorderFor === "function"
    ? getQueueReorderFor(threadId)
    : (queueReorder?.threadId === threadId ? queueReorder : null);
  const threadQueuedActionBusy = threadId
    ? [...queuedActionBusy].filter(key => typeof key === "string" && key.startsWith(`${threadId}:`))
    : [];
  const paneOnline = isSide && typeof backendConnected === "function" ? backendConnected(thread || threadId) : connected;
  // 队列内容可保持不变，但停止/恢复、回执状态切换及原生表单显隐都会改变按钮文案与禁用态，必须纳入刷新判断。
  const signature = JSON.stringify([threadId, messages, ready, active, waitingForForm, thread?.queuedEdits,
    thread?.capabilities?.queueSendNow, thread?.capabilities?.remoteQueue, session?.device.id, threadReadOnly(threadId), paneOnline,
    compactionLocked(threadId), threadQueuedActionBusy, activeEdit?.message.id, activeEdit?.state,
    !!activeEdit?.hydrating,
    typeof queuedEditChain === "function"
      ? queuedEditChain(activeEdit).map(edit => [edit.editId, edit.state, edit.message?.id])
      : activeEdit?.editId,
    !!activeEditingMsg, isBusy, isStopping, activeReceipt?.id, activeReceipt?.action, activeReceipt?.receiptState,
    !!activeReceipt?.receiptMissing, activeReceipt?.payload?.messageId, threadQueueReorder, queuedEditCheckVersion,
    queueDisplayMessages(messages, pane)?.map(message => message.id)]);
  if (root.dataset.queueSignature === signature) {
    if (ready && typeof observeSendTimingQueue === "function")
      observeSendTimingQueue(threadId, root);
    return;
  }
  const previous = root.dataset.queueThread === threadId && root.dataset.queueDevice === session?.device.id
    ? root.querySelector(".queued-messages") : null;
  const scrollTop = previous?.scrollTop || 0;
  // 仅当活跃拖拽归属于当前重绘的面板时才在队列变更时取消拖拽，防止主面板会话 A 重绘强行打断侧边面板会话 B 的拖拽。
  const dragBelongsToPane = isSide
    ? queueDrag?.pane === pane
    : Boolean(queueDrag && (!queueDrag.pane || queueDrag.pane.primaryMain));
  if (queueDrag && dragBelongsToPane) {
    const visibleIds = (typeof visibleServerQueuedMessages === "function"
      ? visibleServerQueuedMessages(messages || [], threadId, pane) : (messages || [])).map(message => message.id);
    const changed = queueDrag.threadId === threadId
      && !sameQueueOrder(queueDrag.ids, visibleIds);
    finishQueueDrag({ render: false });
    if (changed) notice("队列已更新，拖动已取消，请重新调整顺序");
  }
  root.dataset.queueSignature = signature;
  root.dataset.queueThread = threadId || "";
  root.dataset.queueDevice = session?.device.id || "";
  const queue = renderQueuedMessages(messages, previous, pane);
  const recovery = !threadReadOnly(threadId) && !activeEdit && thread?.queuedEdits?.find(edit => edit.state !== "editing"
    && typeof edit.editId === "string"
    && !(queuedEditActions.has(activeReceipt?.action) && activeReceipt.payload?.editId === edit.editId));
  const children = queue ? [queue] : [];
  if (recovery) {
    const row = element("div", "queued-edit-recovery");
    const status = element("p", "queued-edit-recovery-text", "正在确认队列编辑结果。");
    row.append(status);
    renderQueuedEditRecoveryControls(row, threadId, recovery.editId, pane);
    children.push(row);
  }
  // 队列重绘将销毁旧行内菜单按钮；若当前弹层挂载于队列区内则先收起，防止陈旧菜单悬挂并触发过时写操作。
  if (typeof activePopup !== "undefined" && activePopup?.trigger && root.contains?.(activePopup.trigger)) closePopup();
  root.hidden = !children.length;
  root.replaceChildren(...children);
  if (queue) queue.scrollTop = scrollTop;
  if (ready && typeof observeSendTimingQueue === "function")
    observeSendTimingQueue(threadId, root,
      (globalThis.performance?.now?.() ?? Date.now()) - timingRenderStarted);
}
async function removeQueuedMessage(threadId, messageId, pane = null) {
  const isSide = Boolean(pane && !pane.primaryMain);
  const activeReceipt = isSide
    ? (threadId && typeof receiptForPayload === "function" ? receiptForPayload({ threadId }) : null)
    : pending;
  const activity = isSide && threadId && typeof receiptActivityForThread === "function" ? receiptActivityForThread(threadId) : null;
  const isBusy = isSide ? Boolean(pane.composer?.state?.sending || activity?.busy) : busy;
  const isStopping = isSide ? Boolean(pane.composer?.state?.stopping || activity?.stopping) : stopping;
  const paneOnline = isSide && typeof backendConnected === "function" ? backendConnected(pane?.state?.thread || threadId) : connected;
  if (!threadId || !messageId || threadReadOnly(threadId) || !paneOnline || isBusy || isStopping || activeReceipt) return;
  const operationScope = privateInputScope(session), generation = recoveryGeneration;
  const owner = captureReceiptOwner({ threadId });
  const currentAuthorization = () => operationScope === privateInputScope(session) && generation === recoveryGeneration;
  const key = `${threadId}:${messageId}`;
  if (queuedActionBusy.has(key)) return;
  queuedActionBusy.add(key);
  const currentThreadId = () => (isSide ? (pane.threadId || "") : readMainSessionState().selectedId);
  const currentThread = () => (isSide ? (pane.state?.thread?.id === threadId ? pane.state.thread : null) : readMainSessionState().thread);
  const refreshPane = () => {
    if (isSide) { if (!pane.disposed) pane.composer?.updateComposer?.(); }
    else updateComposer();
  };
  if (currentThreadId() === threadId) {
    if (isSide) pane.composer?.renderQueueArea?.();
    else renderQueueArea();
  }
  const readVersion = isSide ? (pane.state?.queueVersion ?? 0) : readMainSessionState().queueVersion;
  try {
    const request = mutate("removeQueued", { threadId, messageId }, { reliable: true });
    refreshPane();
    const result = await request;
    if (!currentAuthorization() || currentThreadId() !== threadId || currentThread()?.id !== threadId) return;
    const latestVer = isSide ? (pane.state?.queueVersion ?? 0) : readMainSessionState().queueVersion;
    const applied = (readVersion === latestVer || queueSnapshotIsVersioned(result))
      && applyQueueSnapshot(threadId, Array.isArray(result?.queuedMessages)
          ? result.queuedMessages
          : (currentThread().queuedMessages || []).filter(message => message?.id !== messageId), result?.queuedEdits, result,
          isSide ? { pane } : undefined);
    if (!applied || result?.queueSyncPending)
      void reloadQueue(isSide ? pane : null).catch(error => { if (currentAuthorization()) receiptNotice(owner, error.message, true); });
  } catch (error) {
    if (currentAuthorization()) reportMutationError(error, owner);
  } finally {
    queuedActionBusy.delete(key);
    if (currentAuthorization() && currentThreadId() === threadId) refreshPane();
  }
}
async function pauseQueuedMessage(threadId, messageId, pane = null) {
  const isSide = Boolean(pane && !pane.primaryMain);
  const activeReceipt = isSide
    ? (threadId && typeof receiptForPayload === "function" ? receiptForPayload({ threadId }) : null)
    : pending;
  const activity = isSide && threadId && typeof receiptActivityForThread === "function" ? receiptActivityForThread(threadId) : null;
  const isBusy = isSide ? Boolean(pane.composer?.state?.sending || activity?.busy) : busy;
  const isStopping = isSide ? Boolean(pane.composer?.state?.stopping || activity?.stopping) : stopping;
  const paneOnline = () => (isSide && typeof backendConnected === "function" ? backendConnected(pane?.state?.thread || threadId) : connected);
  if (!threadId || !messageId || threadReadOnly(threadId) || !paneOnline() || isBusy || isStopping || activeReceipt) return;
  const operationScope = privateInputScope(session), generation = recoveryGeneration;
  const payload = { threadId, messageId };
  const owner = captureReceiptOwner(payload);
  const currentAuthorization = () => operationScope === privateInputScope(session) && generation === recoveryGeneration;
  const key = `${threadId}:${messageId}`;
  if (queuedActionBusy.has(key)) return;
  queuedActionBusy.add(key);
  const currentThreadId = () => (isSide ? (pane.threadId || "") : readMainSessionState().selectedId);
  const currentThread = () => (isSide ? (pane.state?.thread?.id === threadId ? pane.state.thread : null) : readMainSessionState().thread);
  const refreshPane = () => {
    if (isSide) { if (!pane.disposed) pane.composer?.updateComposer?.(); }
    else updateComposer();
  };
  if (currentThreadId() === threadId) {
    if (isSide) pane.composer?.renderQueueArea?.();
    else renderQueueArea();
  }
  const readVersion = isSide ? (pane.state?.queueVersion ?? 0) : readMainSessionState().queueVersion;
  try {
    const request = mutate("pauseQueued", payload, { reliable: true });
    refreshPane();
    const result = await request;
    if (!currentAuthorization() || currentThreadId() !== threadId || currentThread()?.id !== threadId) return;
    const latestVer = isSide ? (pane.state?.queueVersion ?? 0) : readMainSessionState().queueVersion;
    const applied = Array.isArray(result?.queuedMessages)
      && (readVersion === latestVer || queueSnapshotIsVersioned(result))
      && applyQueueSnapshot(threadId, result.queuedMessages, result?.queuedEdits, result, isSide ? { pane } : undefined);
    if (!applied || result?.queueSyncPending)
      void reloadQueue(isSide ? pane : null).catch(error => { if (currentAuthorization()) receiptNotice(owner, error.message, true); });
  } catch (error) {
    if (currentAuthorization()) {
      reportMutationError(error, owner);
      // 明确失败（如 409 消息已离队或状态已变）且未保留待查回执时立即同步服务端队列，避免前端滞留过期状态；
      // 跳过本地未提交拦截（notSubmitted）及 401/断连恢复期，避免在重登恢复页多发请求或二次弹错。
      if (!error?.notSubmitted && error?.code !== 401 && paneOnline()
          && !receiptForPayload(payload) && currentThreadId() === threadId)
        void reloadQueue(isSide ? pane : null).catch(reloadError => {
          if (currentAuthorization() && paneOnline() && reloadError?.code !== 401)
            receiptNotice(owner, reloadError.message, true);
        });
    }
  } finally {
    queuedActionBusy.delete(key);
    if (currentAuthorization() && currentThreadId() === threadId) refreshPane();
  }
}
async function resumeQueuedMessage(threadId, messageId, pane = null) {
  const isSide = Boolean(pane && !pane.primaryMain);
  const activeReceipt = isSide
    ? (threadId && typeof receiptForPayload === "function" ? receiptForPayload({ threadId }) : null)
    : pending;
  const activity = isSide && threadId && typeof receiptActivityForThread === "function" ? receiptActivityForThread(threadId) : null;
  const isBusy = isSide ? Boolean(pane.composer?.state?.sending || activity?.busy) : busy;
  const isStopping = isSide ? Boolean(pane.composer?.state?.stopping || activity?.stopping) : stopping;
  const paneOnline = () => (isSide && typeof backendConnected === "function" ? backendConnected(pane?.state?.thread || threadId) : connected);
  if (!threadId || !messageId || threadReadOnly(threadId) || !paneOnline() || isBusy || isStopping || activeReceipt) return;
  const operationScope = privateInputScope(session), generation = recoveryGeneration;
  const payload = { threadId, messageId };
  const owner = captureReceiptOwner(payload);
  const currentAuthorization = () => operationScope === privateInputScope(session) && generation === recoveryGeneration;
  const key = `${threadId}:${messageId}`;
  if (queuedActionBusy.has(key)) return;
  queuedActionBusy.add(key);
  const currentThreadId = () => (isSide ? (pane.threadId || "") : readMainSessionState().selectedId);
  const currentThread = () => (isSide ? (pane.state?.thread?.id === threadId ? pane.state.thread : null) : readMainSessionState().thread);
  const refreshPane = () => {
    if (isSide) { if (!pane.disposed) pane.composer?.updateComposer?.(); }
    else updateComposer();
  };
  if (currentThreadId() === threadId) {
    if (isSide) pane.composer?.renderQueueArea?.();
    else renderQueueArea();
  }
  const readVersion = isSide ? (pane.state?.queueVersion ?? 0) : readMainSessionState().queueVersion;
  try {
    const request = mutate("resumeQueued", payload, { reliable: true });
    refreshPane();
    const result = await request;
    if (!currentAuthorization() || currentThreadId() !== threadId || currentThread()?.id !== threadId) return;
    const latestVer = isSide ? (pane.state?.queueVersion ?? 0) : readMainSessionState().queueVersion;
    const applied = Array.isArray(result?.queuedMessages)
      && (readVersion === latestVer || queueSnapshotIsVersioned(result))
      && applyQueueSnapshot(threadId, result.queuedMessages, result?.queuedEdits, result, isSide ? { pane } : undefined);
    if (!applied || result?.queueSyncPending)
      void reloadQueue(isSide ? pane : null).catch(error => { if (currentAuthorization()) receiptNotice(owner, error.message, true); });
    const active = isSide ? (pane.isActiveThread?.() === true) : isActiveThread();
    if (!active) {
      if (isSide) pane.scheduleReload?.();
      else scheduleReload();
    }
  } catch (error) {
    if (currentAuthorization()) {
      reportMutationError(error, owner);
      // 例如后台轮次失败将手动暂停项升级为系统暂停后，点击“重试”收到 409 时必须立即刷新队列以同步为系统暂停态，避免无限 409 循环；
      // 跳过本地未提交拦截（notSubmitted）及 401/断连恢复期，避免在重登恢复页多发请求或二次弹错。
      if (!error?.notSubmitted && error?.code !== 401 && paneOnline()
          && !receiptForPayload(payload) && currentThreadId() === threadId)
        void reloadQueue(isSide ? pane : null).catch(reloadError => {
          if (currentAuthorization() && paneOnline() && reloadError?.code !== 401)
            receiptNotice(owner, reloadError.message, true);
        });
    }
  } finally {
    queuedActionBusy.delete(key);
    if (currentAuthorization() && currentThreadId() === threadId) refreshPane();
  }
}
async function steerQueuedMessage(threadId, messageId, pane = null) {
  const isSide = Boolean(pane && !pane.primaryMain);
  const activeReceipt = isSide
    ? (threadId && typeof receiptForPayload === "function" ? receiptForPayload({ threadId }) : null)
    : pending;
  const activity = isSide && threadId && typeof receiptActivityForThread === "function" ? receiptActivityForThread(threadId) : null;
  const isBusy = isSide ? Boolean(pane.composer?.state?.sending || activity?.busy) : busy;
  const isStopping = isSide ? Boolean(pane.composer?.state?.stopping || activity?.stopping) : stopping;
  const paneOnline = isSide && typeof backendConnected === "function" ? backendConnected(pane?.state?.thread || threadId) : connected;
  if (!threadId || !messageId || threadReadOnly(threadId) || !paneOnline || isBusy || isStopping || activeReceipt
      || compactionLocked(threadId)) return;
  const currentThreadId = () => (isSide ? (pane.threadId || "") : readMainSessionState().selectedId);
  const currentThread = () => (isSide ? (pane.state?.thread?.id === threadId ? pane.state.thread : null) : readMainSessionState().thread);
  const refreshPane = () => {
    if (isSide) { if (!pane.disposed) pane.composer?.updateComposer?.(); }
    else updateComposer();
  };
  const renderPaneMsgs = () => {
    if (isSide) pane.scheduleMessages?.();
    else renderMessages();
  };
  // 用户要求普通消息不能被原生当成问答答案；表单等待期间仍可编辑、删除和排序队列。
  if (currentThread()?.id === threadId && currentThread().requests?.some(request => request.params?.nativeForm === true)) {
    notice("请先回答或取消当前问题表单", true); return;
  }
  const operationScope = privateInputScope(session), generation = recoveryGeneration;
  const owner = captureReceiptOwner({ threadId });
  const currentAuthorization = () => operationScope === privateInputScope(session) && generation === recoveryGeneration;
  const key = `${threadId}:${messageId}`;
  if (queuedActionBusy.has(key)) return;
  const queuedMessage = currentThread()?.id === threadId
    ? currentThread().queuedMessages?.find(message => message?.id === messageId) : null;
  const compact = queuedMessage?.action === "compact";
  const active = isSide ? (pane.isActiveThread?.() === true) : isActiveThread();
  if (compact && active) return;
  // 用户要求桌面、网页、Android 引导均记录点击到正文/队列渲染，不再依赖仅 Android 保存的 remote.steer。
  const timing = !compact && typeof beginSendTiming === "function" ? beginSendTiming({
    action: "steerQueued", backend: currentThread()?.backend || "codex",
    instanceId: conversationInstanceId(currentThread()) || "", threadId,
    isCurrent: currentAuthorization, viewRoot: isSide ? (pane.root || null) : (getMainConversationPane()?.root || null)
  }) : null;
  const queuedQuotes = typeof queueMessageQuotes === "function"
    ? queueMessageQuotes(queuedMessage)
    : (queuedMessage?.context?.quotes || queuedMessage?.context?.composerDraft?.quotes || []);
  const queuedDisplayPrompt = typeof queueMessageDisplayPrompt === "function"
    ? queueMessageDisplayPrompt(queuedMessage)
    : queueMessageText(queuedMessage);
  const preview = {
    threadId,
    messageId,
    clientId: queuedMessage?.clientUserMessageId
      ?? queuedMessage?.submissionOptions?.clientUserMessageId
      ?? null,
    text: queuedDisplayPrompt
  };
  const paneTurns = isSide ? pane.state?.turns : undefined;
  const sendDisplay = compact ? null : rememberSendDisplay({
    threadId, clientUserMessageId: preview.clientId || messageId, prompt: preview.text,
    images: queuedMessage?.context?.imageAttachments || queuedMessage?.images || [],
    files: queuedMessage?.context?.fileAttachments || queuedMessage?.files || [],
    skills: queuedMessage?.context?.skills || queuedMessage?.skills || [],
    quotes: queuedQuotes
  }, paneTurns);
  timing?.setContext({ messageId, clientUserMessageId: preview.clientId || messageId,
    promptChars: preview.text?.length || 0,
    imageCount: (queuedMessage?.context?.imageAttachments || queuedMessage?.images || []).length,
    fileCount: (queuedMessage?.context?.fileAttachments || queuedMessage?.files || []).length });
  if (sendDisplay) sendDisplay.messageId = messageId;
  queuedActionBusy.add(key);
  // 引导中不插入正文；成功后使用同一份确认展示缓存，不能因历史尚未同步而移除。
  if (!compact && !isSide) setPendingSteer(preview);
  recordDiagnostic("remote.steer", { phase: "request" });
  renderPaneMsgs();
  if (currentThreadId() === threadId) {
    if (isSide) pane.composer?.renderQueueArea?.();
    else renderQueueArea();
  }
  const readVersion = isSide ? (pane.state?.queueVersion ?? 0) : readMainSessionState().queueVersion;
  const startedAt = performance.now();
  try {
    const request = mutate("steerQueued", { threadId, messageId }, { reliable: true, timing });
    refreshPane();
    const result = await request;
    timing?.markAccepted();
    timing?.setContext({ outcome: "completed", turnId: result?.turnId || "" });
    if (!currentAuthorization()) { timing?.setContext({ outcome: "aborted" }); return; }
    const postSyncStarted = timing?.now();
    if (sendDisplay) confirmSendDisplay(sendDisplay.payload, result, { steering: true, ...(isSide ? { paneTurns: pane.state?.turns } : {}) });
    if (pendingSteer === preview) setPendingSteer(null);
    if (currentThreadId() === threadId && currentThread()?.id === threadId) {
      const latestVer = isSide ? (pane.state?.queueVersion ?? 0) : readMainSessionState().queueVersion;
      if (readVersion === latestVer || queueSnapshotIsVersioned(result))
        applyQueueSnapshot(threadId, Array.isArray(result?.queuedMessages)
          ? result.queuedMessages
          : (currentThread().queuedMessages || []).filter(message => message?.id !== messageId), result?.queuedEdits, result,
          isSide ? { pane } : undefined);
      renderPaneMsgs();
      const reloadStartedAt = performance.now();
      const reloadPromise = isSide ? (pane.reloadThread?.() || Promise.resolve()) : reloadThread();
      void reloadPromise.then(() => {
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
    if (timing) timing.markStage("postSyncMs", timing.now() - postSyncStarted);
  } catch (error) {
    timing?.setContext({ outcome: error?.pendingFeedback || error?.deliveryPending ? "pending"
      : error?.outcomeUnknown ? "unknown" : "failed",
      ...(Number.isSafeInteger(error?.code) && error.code > 0 ? { errorCode: error.code } : {}) });
    if (!currentAuthorization()) return;
    finishSendDisplay(sendDisplay, !receiptForPayload(owner.payload));
    if (pendingSteer === preview) {
      setPendingSteer(null);
      renderPaneMsgs();
    }
    recordDiagnostic("remote.steer", {
      phase: "failure", durationMs: performance.now() - startedAt,
      errorType: error?.name || "Error", reason: "network-error"
    });
    reportMutationError(error, owner);
  } finally {
    timing?.flush();
    if (pendingSteer === preview && (!currentAuthorization() || currentThreadId() !== threadId)) setPendingSteer(null);
    queuedActionBusy.delete(key);
    if (currentAuthorization() && currentThreadId() === threadId) refreshPane();
  }
}
