// 写操作与回执：发送/创建/编辑等写入的幂等提交与待确认回执的核对；待发送状态在 pending-state.js，本地保存与恢复在 pending-store.js。

import { recoveryStorageMessage } from "../../recovery-store.js";
import {
  applyQueuedSendResult, reloadThread, renderMessages, selectThread, updateComposer
} from "../../core/actions.js";
import {
  dispatchToSubscribedPanes, getMainConversationPane, reportPaneHandlerError
} from "../../core/pane-registry.js";
import { creating, selectedId, selectionToken, selectionVersion, session, thread, turns } from "../../core/state.js";
import { recoveryStore } from "../../core/stores.js";
import { randomId } from "../../core/util.js";
import { api, operationErrorState, receiptResultState } from "../api.js";
import { openForkResult, validForkResult } from "./fork.js";
import { clearSubmittedDraft, recoverFailedInput, restorePrivateInputs } from "../composer/draft-restore.js";
import {
  recoveryGeneration, setRecoveryScope, smallInputStorageRecord, snapshotDraft, submittedDrafts
} from "../composer/drafts.js";
import { selectCreatedThread } from "../composer/new-chat-settings.js";
import { sendSyncSatisfied } from "../composer/send-state.js";
import { applyScheduledMessageWithdrawal, reloadScheduledMessages } from "../composer/scheduled-message.js";
import { confirmPendingSend, pending, sendNotDelivered } from "./pending-state.js";
import { receiptById, reserveReceipt, retryReceipt } from "./receipt-registry.js";
import { beginReceiptActivity, receiptNotice, receiptSurface } from "./receipt-context.js";
import { savePending } from "./pending-store.js";
import { applyGoalComposerReceipt, updateGoalComposerPending } from "../goal/composer-submission.js";
import { goalComposerAction, goalReceiptOutcome, goalSubmissionState, goalVersion } from "../goal/state.js";
import {
  applyAcceptedMessageEdit, cancelMessageEdit, editingMessage, noteLocalMessageEditFailed
} from "../messages/message-edit.js";
import { applyQueueReorderResult, applyQueueSnapshot, confirmQueuedSteerDisplay, reloadQueue } from "../queue/queue.js";
import { scheduleReload } from "./event-sync.js";
import { checkQueuedMessageEdit } from "../queue/queued-edit-recovery.js";
import { completeQueuedEditAction, finishQueuedMessageEdit } from "../queue/queued-edit.js";
import { clearSentMessageDisplays, confirmSendDisplay, sentMessageDisplayFor } from "../queue/sent-display.js";
import {
  pendingSteer, queueSnapshotIsVersioned, queueVersion, queuedEditActions, queuedEditById, queuedEdits,
  setPendingSteer
} from "../queue/state.js";
import { antigravityThreadId, claudeThreadId, isActiveThread, privateInputScope, threadActionReadOnly } from "../session/capabilities.js";

async function dispatchReceiptEvent(threadId, receiptEvent) {
  const targetId = typeof threadId === "string" && threadId ? threadId : null;
  if (!targetId) return;
  const eventName = `receipt.${receiptEvent?.kind || "resolved"}`;
  const asyncTasks = [];
  const trackAsync = (pane, promise) => {
    asyncTasks.push(Promise.resolve(promise).catch(error => {
      if (typeof reportPaneHandlerError === "function") {
        reportPaneHandlerError(eventName, pane, error, { async: true });
      }
    }));
  };
  const wrappedMainHandler = typeof receiptEvent?.mainHandler === "function"
    ? pane => {
        const result = receiptEvent.mainHandler(pane);
        if (result && typeof result.then === "function") trackAsync(pane, result);
      }
    : null;
  const packet = wrappedMainHandler ? { ...receiptEvent, mainHandler: wrappedMainHandler } : receiptEvent;
  if (typeof dispatchToSubscribedPanes === "function") {
    const dispatched = dispatchToSubscribedPanes(
      targetId,
      pane => pane.handleReceiptResult?.(packet),
      { includeMain: true, eventName }
    );
    // 兼容未挂载 mainPane 的独立 VM 切片测试环境：无主面板实例且命中当前选中线程时执行一次主处理。
    if (!dispatched.mainDelivered && wrappedMainHandler && targetId === selectedId) {
      const activeMain = typeof getMainConversationPane === "function" ? getMainConversationPane() : null;
      if (!activeMain) wrappedMainHandler(null);
    }
  } else if (wrappedMainHandler && targetId === selectedId) {
    wrappedMainHandler(null);
  }
  if (asyncTasks.length) await Promise.all(asyncTasks);
}

export async function mutate(action, payload, { reliable = false, receiptId = null, recoveryData = null, recoveryDraft = null, timing = null } = {}) {
  if (payload?.threadId && threadActionReadOnly(action, payload.threadId))
    throw Object.assign(new Error("此会话仅供查看，不能提交操作。"), { code: 403, notSubmitted: true });
  const queueAction = ["steerQueued", "removeQueued", "pauseQueued", "resumeQueued"].includes(action);
  const trackedOperation = queueAction || ["deleteThread", "createSideThread", "closeSideThread", "forkThread","stopBackgroundTask", "withdrawScheduledMessage"].includes(action);
  const version = selectionVersion;
  const deviceId = session?.device.id, generation = recoveryGeneration;
  const operationScope = privateInputScope(session);
  const currentAuthorization = () => generation === recoveryGeneration && deviceId === session?.device.id
    && operationScope === privateInputScope(session);
  const id = receiptId || randomId();
  const timingNow = () => timing?.now?.() ?? globalThis.performance?.now?.() ?? Date.now();
  timing?.setContext?.({ requestId: id });
  const goalAction = goalComposerAction(action, payload);
  if (reliable) {
    const persistStartedAt = timingNow();
    const release = reserveReceipt(payload);
    if (!release) throw Object.assign(new Error(queueAction ? "队列操作仍待确认，请先查询原回执，不要重复提交。"
      : "此会话还有待确认的操作，请勿重复提交。"), { notSubmitted: true });
    try {
      const record = {
        id, action, payload, deviceId: session.device.id, selectionToken, operationScope, receiptSurface, time: Date.now(),
        // AGY 普通消息受理期间只复用发送按钮，不把“等待开始/响应”做成回执提示；传输或送达未知另行处理。
        ...(!goalAction && (action === "send" && antigravityThreadId(payload.threadId)
          || action === "create" && payload.backend === "antigravity") ? { agySending: true } : {}),
        ...(["send", "create", "setGoal", "editMessage", "withdrawScheduledMessage"].includes(action) ? {
          // 历史回退事件会重新加载正文；先保存编辑文字，失败或刷新后不能随旧消息节点一起丢失。
          draft: action === "editMessage"
            ? { text: payload.prompt, skills: [], attachments: [], goalMode: null }
            : action === "withdrawScheduledMessage" && recoveryDraft ? recoveryDraft : submittedDrafts.get(payload) || snapshotDraft(),
          ...(goalAction ? { goalReadVersion: goalVersion } : {}),
          ...(action === "withdrawScheduledMessage" ? { scheduledMessageData: recoveryData } : {})
        } : {})
      };
      if (record.draft) {
        const currentScope = privateInputScope(session);
        try {
          await recoveryStore.activate(currentScope, { replace: false });
          if (generation !== recoveryGeneration || deviceId !== session?.device.id)
            throw new Error("设备授权已更换，操作未提交。");
          setRecoveryScope(currentScope);
          record.recoveryScope = currentScope;
          await recoveryStore.put(currentScope, [{ kind: "pending", id, value: record },
            { kind: "active", id, value: { id } }]);
          record.recoveryRef = id;
        } catch (error) {
          if (generation !== recoveryGeneration || deviceId !== session?.device.id || error.name === "RecoveryAuthorizationError") throw error;
          record.recoveryScope = currentScope;
          // 撤回会移除服务端定时任务，完整原输入必须先可靠保存，不能降级为只保留本页。
          if (action === "withdrawScheduledMessage" || !smallInputStorageRecord(record)) throw error;
          // 大小受控的记录仍可使用会话存储回执；大图片必须先可靠存入 IndexedDB。
          receiptNotice(record, "浏览器本地草稿存储不可用；本次回执将保存在会话存储，未发送草稿仅保留在本页。", true);
        }
        if (generation !== recoveryGeneration || deviceId !== session?.device.id)
          throw new Error("设备授权已更换，操作未提交。");
      }
      savePending(record);
    } catch (error) {
      error.message = recoveryStorageMessage(error, true);
      error.notSubmitted = true;
      if (goalAction) Object.assign(error, { notSubmitted: true, goalReceipt: {
        state: "failed", result: { ok: false, message: error.message, code: "receipt-storage-unavailable" }
      } });
      throw error;
    } finally {
      timing?.markStage?.("receiptPersistMs", timingNow() - persistStartedAt);
      release();
    }
  }
  const own = () => reliable && currentAuthorization() ? receiptById(id) : null;
  const ownsPending = () => !!own();
  let result;
  const posting = own();
  if (posting) postingReceipts.add(posting);
  const requestStartedAt = timingNow();
  try { result = await api(`/api/action/${action}`, payload, id); }
  catch (error) {
    if (!currentAuthorization()) throw error;
    const failureState = operationErrorState(error);
    if (error.notSubmitted && failureState === "failed") {
      if (goalAction) Object.assign(error, { receiptId: id, goalReceipt: {
        state: "failed", result: { ok: false, notSent: true, message: error.message }
      } });
      if (ownsPending()) {
        const unsent = own();
        markReceiptFeedback(unsent, "failed", { ok: false, notSent: true, message: error.message, code: error.code });
        try {
          await recoverFailedInput(unsent);
          if (own() === unsent) savePending(null, unsent);
        } catch (restoreError) {
          receiptNotice(unsent, restoreError.message, true);
          retryReceipt(unsent, 5000, resolvePending);
        }
      }
      throw error;
    }
    if (goalAction && ownsPending()) {
      const receipt = { state: failureState,
        result: { ok: false, message: error.message, code: error.code, outcomeUnknown: failureState === "unknown" } };
      Object.assign(error, { goalReceipt: receipt, receiptId: id, result: receipt.result, outcomeUnknown: failureState === "unknown" });
      updateGoalComposerPending({ ...own(), result: receipt.result, receiptState: receipt.state });
      throw error;
    }
    if (trackedOperation) {
      Object.assign(error, { receiptId: id, operationState: failureState, outcomeUnknown: failureState === "unknown" });
    }
    if (reliable) {
      if (failureState === "failed" && ownsPending()) {
        const rejected = own();
        markReceiptFeedback(rejected, "failed", { ok: false, message: error.message, code: error.code });
        try {
          await recoverFailedInput(rejected);
          if (own() === rejected) savePending(null, rejected);
        } catch (restoreError) {
          receiptNotice(rejected, restoreError.message, true);
          retryReceipt(rejected, 5000, resolvePending);
        }
      } else {
        if (own()?.agySending) own().agySending = false;
        if (ownsPending() && error.operationState !== "failed") {
          // 先核对原结果；能够立即查明的断线不短暂显示人工核对横幅。
          markReceiptFeedback(own(), "checking");
          error.pendingFeedback = true;
        }
        if (ownsPending()) void resolvePending(own());
        if (action === "send" && failureState !== "failed") error.deliveryPending = true;
      }
    }
    throw error;
  } finally {
    timing?.markStage?.("requestMs", timingNow() - requestStartedAt);
    if (posting) postingReceipts.delete(posting);
  }
  if (!currentAuthorization()) throw Object.assign(new Error("设备授权已更换，已忽略旧回执。"), { staleAuthorization: true });
  result = { ...result, state: receiptResultState(result) };
  // 删除及定时撤回回执必须匹配原请求；缺字段或串回执不能当成成功清理会话或覆盖草稿。
  if (["deleteThread", "withdrawScheduledMessage"].includes(action) && (result?.requestId !== id
      || !["pending", "unknown", "failed", "completed"].includes(result?.state))) {
    if (action === "withdrawScheduledMessage" && ownsPending()) {
      markReceiptFeedback(own(), "unknown");
      retryReceipt(own(), 5000, resolvePending);
    }
    throw Object.assign(new Error(action === "withdrawScheduledMessage"
      ? "撤回回执不完整或与原请求不匹配，请核对原回执，勿重复取回。"
      : "删除回执不完整或与原请求不匹配，请核对原回执，勿重复删除。"),
      { receiptId: id, operationState: "unknown", outcomeUnknown: true });
  }
  if (goalAction) {
    const data = result.result || {};
    const goalSubmission = goalSubmissionState(data.goalSubmission, action);
    if (ownsPending()) updateGoalComposerPending({ ...own(), result: data, receiptState: goalReceiptOutcome(result, action) === "unknown" ? "unknown" : result.state,
      ...(goalSubmission ? { goalSubmission } : {}) });
    if (goalReceiptOutcome(result, action) === "succeeded") return data;
    throw Object.assign(new Error(data.message || (result.state === "pending"
      ? "目标提交仍在处理，请稍后查回执" : "目标未确认完成，草稿与回执已保留")), {
      goalReceipt: result, receiptId: id, result: data, goalSubmission,
      code: data.code, outcomeUnknown: ["pending", "unknown"].includes(goalReceiptOutcome(result, action))
    });
  }
  if (result.state === "pending") {
    markReceiptFeedback(own(), "pending");
    const confirmed = (action === "send" || action === "editMessage") && ownsPending()
      ? await confirmPendingSend(own(), result.result).catch(() => null) : null;
    if (confirmed && ownsPending()) result = { state: confirmed.ok === false ? "failed" : "completed", result: confirmed };
    else {
      if (ownsPending()) void resolvePending(own());
      throw Object.assign(new Error("操作仍在处理，请稍后查看会话或回执"), { deliveryPending: action === "send",
        pendingFeedback: ownsPending(),
        ...(trackedOperation ? { receiptId: id, operationState: "pending", outcomeUnknown: true } : {}),
        ...(["approve", "answer"].includes(action) ? { approvalState: "pending" } : {}) });
    }
  }
  if (result.state === "unknown") {
    if (own()?.agySending) own().agySending = false;
    const confirmed = (action === "send" || action === "editMessage") && ownsPending()
      ? await confirmPendingSend(own(), result.result).catch(() => null) : null;
    if (confirmed && ownsPending()) result = { state: confirmed.ok === false ? "failed" : "completed", result: confirmed };
    else {
      markReceiptFeedback(own(), "checking");
      if (ownsPending()) void resolvePending(own());
      throw Object.assign(new Error(result.result?.message || "送达状态未知，请在会话中确认，勿重复发送"), {
        pendingFeedback: ownsPending(),
        ...(trackedOperation ? { receiptId: id, operationState: "unknown", outcomeUnknown: true } : {}),
        ...(["approve", "answer"].includes(action) ? { approvalState: "unknown" } : {}),
        deliveryPending: action === "send"
          && typeof (result.result?.clientUserMessageId ?? payload.clientUserMessageId) === "string"
      });
    }
  }
  if (action === "forkThread" && result.state === "completed" && !validForkResult(result.result, payload.threadId)) {
    markReceiptFeedback(own(), "unknown");
    if (ownsPending()) void resolvePending(own());
    throw Object.assign(new Error("分支回执不完整或身份不匹配，请核对原请求，不要重复创建"),
      { receiptId: id, outcomeUnknown: true });
  }
  let recovered = true;
  if (action === "withdrawScheduledMessage" && result.state === "completed" && ownsPending()) {
    try { await applyScheduledMessageWithdrawal(own(), result.result); }
    catch (error) {
      markReceiptFeedback(own(), "checking");
      retryReceipt(own(), 5000, resolvePending);
      throw Object.assign(error, { receiptId: id, operationState: "unknown", outcomeUnknown: true });
    }
  }
  if (ownsPending() && result.state === "failed") {
    const rejected = own();
    markReceiptFeedback(rejected, "failed", result.result);
    try { await recoverFailedInput(rejected); }
    catch (restoreError) {
      recovered = false;
      receiptNotice(rejected, restoreError.message, true);
      retryReceipt(rejected, 5000, resolvePending);
    }
  }
  if (ownsPending() && recovered) savePending(null, own());
  if (result.state === "failed") {
    if (action === "create" && result.result?.threadId && creating && selectionVersion === version) {
      await selectCreatedThread(result.result.threadId);
    }
    throw Object.assign(new Error(result.result?.message || "原生操作未完成"), {
      result: result.result, goalSubmission: result.result?.goalSubmission, code: result.result?.code,
      receiptId: id, operationState: "failed",
      ...(result.result?.notSent === true ? { notSent: true } : {}),
      ...(["approve", "answer"].includes(action) ? { approvalState: "failed" } : {})
    });
  }
  return result.result;
}
const postingReceipts = new WeakSet();
function markReceiptFeedback(record, state, result) {
  if (!record || receiptById(record.id) !== record || record.receiptState === state && !record.receiptMissing) return;
  if (record.receiptState === "failed" && state !== "failed") return;
  // 只记同一请求的实际查询/派发结果。保持对象身份，以免打断正在按此记录只读核对的任务。
  record.receiptState = state;
  if (state === "failed") record.result = result;
  delete record.receiptMissing;
  try { savePending(record); }
  catch { receiptNotice(record, "未能更新本地回执状态，原请求仍保留，请保持页面打开。", true); }
}
export async function resolvePending(current = pending, nativeEvidence = false) {
  if (!current || !session) return;
  if (!nativeEvidence && checkingReceipts.has(current)) return checkingReceipts.get(current);
  const check = checkOriginalReceipt(current);
  checkingReceipts.set(current, check);
  try { await check; } finally { if (checkingReceipts.get(current) === check) checkingReceipts.delete(current); }
}
const checkingReceipts = new WeakMap();
async function checkOriginalReceipt(current) {
  const notice = (message, error = false) => receiptNotice(current, message, error);
  if ((current.operationScope || current.recoveryScope) && (current.operationScope || current.recoveryScope) !== privateInputScope(session)) return;
  if (current.recoveryUnavailable) {
    try { await restorePrivateInputs(session); }
    catch (error) { notice(recoveryStorageMessage(error), true); return; }
    const restored = receiptById(current.id);
    if (!restored || restored === current || restored.recoveryUnavailable) { notice("本地恢复记录仍不可读取，原请求标识已保留，请先核对本机会话。", true); return; }
    return resolvePending(restored);
  }
  const deviceId = session.device.id;
  const queueAction = ["steerQueued", "removeQueued", "pauseQueued", "resumeQueued"].includes(current.action);
  const operationScope = privateInputScope(session), generation = recoveryGeneration;
  const version = selectionVersion;
  const queueReadVersion = queueVersion;
  if (current.invalid || (current.deviceId && current.deviceId !== deviceId)) {
    notice("回执记录损坏或属于旧设备授权。请先检查原生会话，再人工解除锁定；不会自动重发。", true);
    updateComposer(); return;
  }
  const stillCurrent = () => receiptById(current.id) === current && session?.device.id === deviceId
    && generation === recoveryGeneration && operationScope === privateInputScope(session);
  if (!stillCurrent()) return;
  const retry = delay => retryReceipt(current, delay, resolvePending);
  try {
    // 已有明确失败结果时，只重试本地输入恢复。存储/读取失败不能把失败重新解释为“送达未知”。
    let receipt = current.receiptState === "failed" ? { state: "failed", result: current.result }
      : await api(`/api/receipts/${current.id}`);
    if (!stillCurrent()) return;
    receipt = { ...receipt, state: receiptResultState(receipt) };
    if (typeof current.agySending === "boolean") current.agySending = receipt.state === "pending";
    if (goalComposerAction(current.action, current.payload)) {
      const outcome = await applyGoalComposerReceipt(current, receipt, { allowSelection: true });
      if (outcome === "pending" && receiptById(current.id)) retry(2000);
      return;
    }
    if ((current.action === "send" || current.action === "editMessage")
        && ["pending", "unknown"].includes(receipt.state)) {
      const confirmed = await confirmPendingSend(current, receipt.result);
      if (!stillCurrent()) return;
      if (confirmed) receipt = { state: confirmed.ok === false ? "failed" : "completed", result: confirmed };
      else if (receipt.state === "unknown") {
        // 服务端已按原生证据结案为“没有送达”：与明确失败同样处理，恢复输入并解除锁定，不重发。
        const abandoned = await sendNotDelivered(current).catch(() => false);
        if (!stillCurrent()) return;
        if (abandoned) receipt = { state: "failed", result: { ok: false, notSent: true, code: "not-delivered",
          message: "消息没有送达，内容已保留，可以恢复后重新发送。" } };
        else {
          markReceiptFeedback(current, "unknown");
          if (typeof (receipt.result?.clientUserMessageId ?? current.payload?.clientUserMessageId) === "string") retry(5000);
          else notice("回执缺少客户端消息标识，无法自动核对。请在会话中确认后再解除锁定。", true);
          updateComposer(); return;
        }
      }
    }
    if (receipt.state === "pending") {
      markReceiptFeedback(current, "pending");
      retry(2000); if (pending === current) updateComposer(); return;
    }
    if (receipt.state === "unknown") {
      markReceiptFeedback(current, "unknown");
      if (queuedEditActions.has(current.action)) {
        if (session.capabilities?.queueEditRecovery === true) {
          const state = await checkQueuedMessageEdit(current.payload.threadId, current.payload.editId);
          if (stillCurrent() && state?.operationPending) retry(2000);
        } else notice("队列编辑结果尚未确认，请更新远程服务后核对；不会重复保存或恢复消息。", true);
      } else if (queueAction || current.action === "withdrawScheduledMessage"
        || current.action === "create" && typeof current.agySending === "boolean") retry(5000);
      updateComposer(); return;
    }
    let editFailedAfterRevert = false;
    if (receipt.state === "failed") {
      markReceiptFeedback(current, "failed", receipt.result);
      if (current.action === "editMessage") {
        const revertRecorded = typeof noteLocalMessageEditFailed === "function"
          ? noteLocalMessageEditFailed(current.payload?.threadId, current.payload?.clientUserMessageId) : false;
        if (revertRecorded
            || (editingMessage?.threadId === current.payload?.threadId && editingMessage.reverted === true)
            || /历史已回退/.test(String(receipt.result?.message || ""))) {
          current._editRevertedBeforeFail = true;
        }
        editFailedAfterRevert = current._editRevertedBeforeFail === true;
        if (editingMessage?.threadId === current.payload?.threadId) cancelMessageEdit({ focus: false });
      }
      try { await recoverFailedInput(current); }
      catch (error) {
        notice(error.message || "输入恢复失败，原请求回执已保留，请勿重新发送。", true);
        retry(5000); updateComposer(); return;
      }
    }
    if (!stillCurrent()) return;
    if (queueAction && receipt.state === "completed") {
      const sameThread = receipt.result?.threadId === current.payload.threadId;
      const sameMessage = receipt.result?.messageId === current.payload.messageId;
      // 兼容升级前已落盘的无 messageId 非引导回执：仅在会话一致且包含合法队列快照时放行；
      // 新版三端后端均已返回 messageId，存在时必须严格匹配，steerQueued 始终严格校验 messageId。
      const legacySnapshotCompatible = current.action !== "steerQueued"
        && receipt.result?.messageId === undefined
        && Array.isArray(receipt.result?.queuedMessages);
      if (!sameThread || (!sameMessage && !legacySnapshotCompatible)) {
        markReceiptFeedback(current, "unknown");
        notice("队列操作回执的会话或消息不匹配，原请求标识已保留，请继续核对原回执。", true);
        updateComposer(); return;
      }
    }
    if (current.action === "forkThread") {
      if (receipt.state === "completed" && !validForkResult(receipt.result, current.payload.threadId)) {
        markReceiptFeedback(current, "unknown");
        notice("分支回执身份不匹配，原请求已保留，不会重复创建", true);
        updateComposer(); return;
      }
      savePending(null, current);
      if (receipt.state === "completed") await openForkResult(current, receipt.result);
      else notice(receipt.result?.message || "分支未创建", true);
      updateComposer(); return;
    }
    if (current.action === "withdrawScheduledMessage") {
      if (receipt.state === "completed") await applyScheduledMessageWithdrawal(current, receipt.result);
      if (!stillCurrent()) return;
      savePending(null, current);
      if (receipt.state === "failed") notice(receipt.result?.message || "定时消息未撤回", true);
      void reloadScheduledMessages(current.payload.threadId);
      updateComposer(); return;
    }
    savePending(null, current);
    if (queueAction) {
      const id = current.payload.threadId;
      if (receipt.state === "completed") {
        if (current.action === "steerQueued")
          confirmQueuedSteerDisplay(id, current.payload.messageId, receipt.result);
        await dispatchReceiptEvent(id, {
          kind: "queue_completed",
          action: current.action,
          payload: current.payload,
          result: receipt.result,
          confirmSendDisplay: typeof confirmSendDisplay === "function" ? confirmSendDisplay : null,
          mainHandler: () => {
            if (thread?.id !== id) return;
            const result = receipt.result;
            if (current.selectionToken === selectionToken && queueReadVersion === queueVersion || queueSnapshotIsVersioned(result)) {
              if (Array.isArray(result.queuedMessages))
                applyQueueSnapshot(id, result.queuedMessages, result.queuedEdits, result);
              else if (["steerQueued", "removeQueued"].includes(current.action))
                applyQueueSnapshot(id, (thread.queuedMessages || []).filter(message => message?.id !== current.payload.messageId),
                  result.queuedEdits, result);
            }
            if (pendingSteer?.threadId === id && pendingSteer.messageId === current.payload.messageId) {
              setPendingSteer(null); renderMessages();
            }
            const refresh = current.action === "steerQueued" ? reloadThread() : reloadQueue();
            void refresh.catch(error => {
              if (deviceId === session?.device.id && generation === recoveryGeneration
                  && operationScope === privateInputScope(session)) notice(error.message, true);
            });
            if (current.action === "resumeQueued" && !isActiveThread()) scheduleReload();
          }
        });
      } else {
        notice(receipt.result?.message || "队列操作未完成，请核对原消息", true);
        // 暂停/恢复回执核对明确失败（如 409 项已升级为系统暂停或已离队）时同步刷新队列，避免滞留过期手动暂停按钮。
        await dispatchReceiptEvent(id, {
          kind: "queue_failed",
          action: current.action,
          payload: current.payload,
          result: receipt.result,
          mainHandler: () => {
            if (["pauseQueued", "resumeQueued"].includes(current.action)) {
              void reloadQueue().catch(error => {
                if (deviceId === session?.device.id && generation === recoveryGeneration
                    && operationScope === privateInputScope(session)) notice(error.message, true);
              });
            }
          }
        });
      }
      updateComposer(); return;
    }
    if (current.action === "reorderQueued") {
      if (receipt.state === "completed") {
        applyQueueReorderResult(current.payload.threadId, receipt.result,
          current.selectionToken === selectionToken ? queueReadVersion : -1);
      } else {
        if (selectedId === current.payload.threadId) void reloadQueue().catch(error => notice(error.message, true));
        notice(receipt.result?.message || "队列排序未完成，请重新核对顺序", true);
      }
      updateComposer();
      return;
    }
    if (queuedEditActions.has(current.action)) {
      if (receipt.state === "completed") {
        completeQueuedEditAction(current.action, current.payload, receipt.result,
          current.selectionToken === selectionToken ? queueReadVersion : -1);
        // 结果已反映在队列或编辑器里，自动恢复不额外发“回执已确认”通知。
      } else {
        if (current.action === "beginQueuedEdit") {
          // 严格按 editId 精确匹配；若目标编辑已不在栈中绝不回退误杀同会话另一条正在编辑的消息。
          const target = typeof queuedEditById === "function"
            ? queuedEditById(current.payload.threadId, current.payload.editId)
            : (() => {
              const head = queuedEdits.get(current.payload.threadId);
              return head?.editId === current.payload.editId ? head : null;
            })();
          if (target) finishQueuedMessageEdit(target);
        }
        notice(receipt.result?.message || "队列编辑操作未完成，草稿已保留", true);
      }
      updateComposer();
      return;
    }
    const queued = receipt.state === "completed" && current.action === "send"
      && applyQueuedSendResult(current.payload.threadId, receipt.result,
        current.selectionToken === selectionToken ? queueReadVersion : -1, current.payload);
    let editHandoff = null;
    if (receipt.state === "completed") {
      if (current.action === "editMessage") {
        // 用户要求（2026-12-03）：回执核对确认编辑送达后同样执行原位原子接替，不走 selectThread(force: true) 清屏。
        if (typeof applyAcceptedMessageEdit === "function") {
          editHandoff = applyAcceptedMessageEdit({
            threadId: current.payload.threadId,
            turnId: current.payload.turnId,
            messageId: current.payload.messageId,
            prompt: current.payload.prompt,
            clientUserMessageId: current.payload.clientUserMessageId ?? current.confirmationClientUserMessageId,
            result: receipt.result
          });
        } else {
          clearSentMessageDisplays(current.payload.threadId, { retire: true });
          if (editingMessage?.threadId === current.payload.threadId) cancelMessageEdit({ focus: false });
        }
      } else clearSubmittedDraft(current.payload,
        (selectedId === current.payload.threadId || (creating && current.action === "create")) && current.selectionToken === selectionToken);
    } else notice(receipt.result?.message || "上一条消息未发送", true);
    const createdThreadId = receipt.result?.threadId || receipt.result?.conversationId || null;
    if (current.action === "create" && createdThreadId && creating
        && current.selectionToken === selectionToken && version === selectionVersion) {
      // 慢回执新建完成切入会话时同样衔接“同步中…”，并支持实时回复/执行到达后提前释放。
      const finishSync = typeof beginReceiptActivity === "function" ? (() => {
        const syncSubmission = {
          payload: { threadId: createdThreadId }, phase: "syncing",
          threadId: createdThreadId, turnId: receipt.result?.turnId || null,
          clientUserMessageId: current.payload?.clientUserMessageId || null, sendDisplay: null, release: null
        };
        const finish = beginReceiptActivity(syncSubmission.payload, "send", syncSubmission);
        syncSubmission.release = finish;
        return finish;
      })() : null;
      try { await selectCreatedThread(createdThreadId); }
      finally { finishSync?.(); }
    } else if (current.payload?.threadId) {
      await dispatchReceiptEvent(current.payload.threadId, {
        kind: "send_settled",
        action: current.action,
        completed: receipt.state === "completed",
        queued,
        payload: current.payload,
        result: receipt.result,
        confirmSendDisplay: typeof confirmSendDisplay === "function" ? confirmSendDisplay : null,
        mainHandler: async () => {
          if (current.action === "editMessage" && receipt.state === "completed") {
            if (!editHandoff || editHandoff.needsFullSelect) {
              await selectThread(selectedId, { closeSidebar: false, force: true });
            } else {
              await reloadThread();
            }
          } else if (current.action === "editMessage" && receipt.state === "failed" && editFailedAfterRevert) {
            await selectThread(selectedId, { closeSidebar: false, force: true });
          } else if (!queued) {
            const canCheckSync = receipt.state === "completed" && typeof sendSyncSatisfied === "function";
            const syncSubmission = canCheckSync ? {
              payload: current.payload, phase: "syncing",
              threadId: current.payload.threadId, turnId: receipt.result?.turnId || null,
              clientUserMessageId: current.payload?.clientUserMessageId || null,
              sendDisplay: typeof sentMessageDisplayFor === "function"
                ? sentMessageDisplayFor({ clientId: current.payload?.clientUserMessageId }, current.payload.threadId) : null,
              release: null
            } : null;
            const alreadySynced = !!(syncSubmission && sendSyncSatisfied(syncSubmission, {
              creating, selectedId, thread,
              turns: typeof turns !== "undefined" ? turns : null,
              active: typeof isActiveThread === "function" && isActiveThread()
            }));
            if (alreadySynced) {
              updateComposer();
              void reloadThread().catch(() => {});
            } else if (syncSubmission && typeof beginReceiptActivity === "function") {
              const finishSync = beginReceiptActivity(current.payload, "send", syncSubmission);
              syncSubmission.release = finishSync;
              updateComposer();
              try { await reloadThread(); }
              finally { finishSync(); }
            } else await reloadThread();
          }
        }
      });
    }
    updateComposer();
  } catch (error) {
    if (!stillCurrent()) return;
    // 建立写请求和只读恢复可能并行。POST 尚未返回时，读不到回执不能凭空制造“送达未知”。
    if (postingReceipts.has(current)) { retry(2000); return; }
    if (!current.receiptMissing) markReceiptFeedback(current, "unknown");
    if (current.agySending) { current.agySending = false; updateComposer(); }
    if (error.code === 404) {
      if (goalComposerAction(current.action, current.payload)) {
        updateGoalComposerPending({ ...current, receiptState: "unknown" });
        notice("未找到原目标回执。草稿和原请求标识已保留，请在本机核对；不会自动重复设置或重发首条。", true);
        updateComposer();
        return;
      }
      if (queueAction) {
        // 旧引导可能根本未派发；不能凭 404 判断成功，只在原生历史确认已接收且队列已移除后结束等待。
        // 仅 steerQueued 可按原生历史确认引导落地，pauseQueued/resumeQueued/removeQueued 不得误判为引导成功。
        if (current.action === "steerQueued"
            && (claudeThreadId(current.payload.threadId) || antigravityThreadId(current.payload.threadId))) {
          const queue = await api("/api/read/queue", { threadId: current.payload.threadId }).catch(() => null);
          if (!stillCurrent()) return;
          if (queue?.threadId === current.payload.threadId && Array.isArray(queue.queuedMessages)
              && !queue.queuedMessages.some(message => message.id === current.payload.messageId)) {
            const history = await api("/api/read/history", { threadId: current.payload.threadId }).catch(() => null);
            if (!stillCurrent()) return;
            const received = history?.threadId === current.payload.threadId && Array.isArray(history.data)
              && history.data.some(turn => turn.items?.some(item => item.type === "userMessage"
                && item.clientId === current.payload.messageId && !item.remotePendingInput));
            if (received) {
              savePending(null, current);
              confirmQueuedSteerDisplay(current.payload.threadId, current.payload.messageId,
                { ok: true, threadId: current.payload.threadId, messageId: current.payload.messageId });
              if (pendingSteer?.threadId === current.payload.threadId
                  && pendingSteer.messageId === current.payload.messageId) setPendingSteer(null);
              await dispatchReceiptEvent(current.payload.threadId, {
                kind: "steer_404_confirmed",
                action: current.action,
                payload: current.payload,
                result: queue,
                mainHandler: () => {
                  if (thread?.id !== selectedId) return;
                  if (queueReadVersion === queueVersion || queueSnapshotIsVersioned(queue))
                    applyQueueSnapshot(selectedId, queue.queuedMessages, queue.queuedEdits, queue);
                  else void reloadQueue().catch(() => {});
                  renderMessages();
                }
              });
              updateComposer();
              return;
            }
          }
        }
        // 未确认的原请求继续保留为页面内提示，避免每次恢复连接都弹同一条红色错误。
        if (!current.receiptMissing) savePending({ ...current, receiptMissing: true });
        updateComposer(); return;
      }
      if (queuedEditActions.has(current.action) && session.capabilities?.queueEditRecovery === true)
        await checkQueuedMessageEdit(current.payload.threadId, current.payload.editId);
      else if (["send", "editMessage"].includes(current.action) && current.payload?.clientUserMessageId) {
        const isEdit = current.action === "editMessage";
        const closeInlineEditForRecovery = () => {
          if (isEdit && editingMessage?.threadId === current.payload?.threadId)
            cancelMessageEdit({ focus: false });
        };
        const confirmed = await confirmPendingSend(current).catch(() => null);
        if (confirmed?.ok === false && stillCurrent()) {
          if (isEdit) {
            const revertRecorded = typeof noteLocalMessageEditFailed === "function"
              ? noteLocalMessageEditFailed(current.payload?.threadId, current.payload?.clientUserMessageId) : false;
            if (revertRecorded
                || (editingMessage?.threadId === current.payload?.threadId && editingMessage.reverted === true)
                || /历史已回退/.test(String(confirmed.message || ""))) {
              current._editRevertedBeforeFail = true;
            }
          }
          const revertedBeforeFail = isEdit && current._editRevertedBeforeFail === true;
          closeInlineEditForRecovery();
          try { await recoverFailedInput(current); }
          catch (failure) { notice(failure.message, true); retry(5000); return; }
          if (!stillCurrent()) return;
          savePending(null, current);
          notice(confirmed.message, true);
          if (revertedBeforeFail && selectedId === current.payload?.threadId)
            await selectThread(selectedId, { closeSidebar: false, force: true });
        } else if (confirmed && stillCurrent()) {
          savePending(null, current);
          if (isEdit) {
            const editHandoff = typeof applyAcceptedMessageEdit === "function"
              ? applyAcceptedMessageEdit({
                  threadId: current.payload.threadId,
                  turnId: current.payload.turnId,
                  messageId: current.payload.messageId,
                  prompt: current.payload.prompt,
                  clientUserMessageId: current.payload.clientUserMessageId ?? current.confirmationClientUserMessageId,
                  result: confirmed
                })
              : null;
            if (!editHandoff) {
              clearSentMessageDisplays(current.payload.threadId, { retire: true });
              if (editingMessage?.threadId === current.payload.threadId) cancelMessageEdit({ focus: false });
            }
            updateComposer();
            if (selectedId === current.payload.threadId) {
              if (!editHandoff || editHandoff.needsFullSelect) {
                await selectThread(selectedId, { closeSidebar: false, force: true });
              } else {
                await reloadThread();
              }
            }
          } else {
            applyQueuedSendResult(current.payload.threadId, confirmed,
              current.selectionToken === selectionToken ? queueReadVersion : -1, current.payload);
            clearSubmittedDraft(current.payload,
              selectedId === current.payload.threadId && current.selectionToken === selectionToken);
            updateComposer();
            await dispatchReceiptEvent(current.payload?.threadId, {
              kind: "send_404_confirmed",
              action: current.action,
              deliveryState: confirmed.deliveryState,
              payload: current.payload,
              confirmed,
              confirmSendDisplay: typeof confirmSendDisplay === "function" ? confirmSendDisplay : null,
              mainHandler: async () => { await reloadThread(); }
            });
          }
        } else if (stillCurrent()) {
          // 回执已丢失时同样只认服务端按原生证据的结案；否则继续只读核对。
          if (await sendNotDelivered(current).catch(() => false) && stillCurrent()) {
            if (isEdit && typeof noteLocalMessageEditFailed === "function")
              noteLocalMessageEditFailed(current.payload?.threadId, current.payload?.clientUserMessageId);
            closeInlineEditForRecovery();
            try { await recoverFailedInput(current); }
            catch (failure) {
              notice(failure.message || "输入恢复失败，原请求回执已保留，请勿重新发送。", true);
              retry(5000); updateComposer(); return;
            }
            if (!stillCurrent()) return;
            savePending(null, current);
            notice("消息没有送达，内容已保留，可以恢复后重新发送。", true);
          } else retry(5000);
        }
      }
      else notice("未找到上一条消息的回执。不会自动重发；请先检查会话。", true);
      updateComposer();
    } else { if (pending === current) updateComposer(); retry(5000); }
  }
}
