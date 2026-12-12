// 目标输入的提交确认：更新待确认状态、应用原生回执、手动结束，以及恢复提示的渲染。

import { recoveryStorageMessage } from "../../recovery-store.js";
import { createButton } from "../../ui/button.js";
import { confirmAction } from "../../ui/dialog.js";
import { element } from "../../ui/dom.js";
import { notice } from "../../ui/notice.js";
import { loadSidebar, reloadThread, resolvePending, selectThread, updateComposer } from "../../core/actions.js";
import {
  getConversationPanesForThread, getMainPaneRef,
  readMainSessionState
} from "../../core/pane-registry.js";
import { getBusy, getConnected, session } from "../../core/state.js";
import { recoveryStore } from "../../core/stores.js";
import { api } from "../api.js";
import { clearSubmittedDraft, restoreDraft } from "../composer/draft-restore.js";
import {
  draftKey, drafts, goalDrafts, matchingDraft, newDraftKey, recoveryScope, snapshotDraft,
  storeDraft
} from "../composer/drafts.js";
import { selectCreatedThread } from "../composer/new-chat-settings.js";
import { focusPromptEditor } from "../composer/prompt-editor.js";
import { pendingFeedbackReady } from "../composer/send-state.js";
import { pending } from "../conversation/pending-state.js";
import { installReceipt, receiptById, receiptForPayload } from "../conversation/receipt-registry.js";
import { receiptInView, receiptNotice } from "../conversation/receipt-context.js";
import { savePending } from "../conversation/pending-store.js";
import { dismissGoalComposerRecovery, goalPayloadForThread, persistGoalComposerRecoveries } from "./composer.js";
import {
  goalComposerAction, goalComposerReceiptMessage, goalComposerRecoveries, goalReceiptOutcome,
  goalRecordThreadId, goalSubmissionState, unfinishedGoal
} from "./state.js";
import { editingMessage } from "../messages/message-edit.js";
import { editingQueuedMessage } from "../queue/state.js";
import { privateInputScope, threadReadOnly, validRelatedThreadId } from "../session/capabilities.js";
import { threadDeleted, threadDeletionLocked } from "../sidebar/deletion-state.js";

export function updateGoalComposerPending(record) {
  try { savePending(record); }
  catch {
    installReceipt(record);
    receiptNotice(record, "目标回执已保留在当前页面，但浏览器无法更新会话存储；请保持页面打开并核对。", true);
  }
}
export async function applyGoalComposerReceipt(record, receipt, { allowSelection = false, manuallyVerified = false, pane = null } = {}) {
  if (!record || record.deviceId !== session?.device.id || !goalComposerAction(record.action, record.payload)
      || (record.operationScope || record.recoveryScope) && (record.operationScope || record.recoveryScope) !== privateInputScope(session)) return;
  const notice = (message, error = false) => receiptNotice(record, message, error);
  const result = receipt?.result || {};
  if (receipt?.state === "completed" && result.ok === true && result.backend === "claude"
      && result.nativeCommand?.name === "goal" && typeof result.nativeCommand.id === "string"
      && validRelatedThreadId(result.threadId) && (!record.payload.threadId || record.payload.threadId === result.threadId)) {
    // Claude 回执仅确认原生命令受理；清空已提交草稿，目标栏等原生记录，正文不提前插入。
    const claudeSourceKey = record.payload.threadId
      || newDraftKey(record.payload.projectId, record.payload.backend, record.payload.instanceId);
    const owns = (typeof receiptInView === "function" ? receiptInView(record) : record.selectionToken === readMainSessionState().selectionToken)
      && draftKey() === claudeSourceKey;
    clearSubmittedDraft(record.payload, owns);
    if (receiptById(record.id)) savePending(null, record);
    goalComposerRecoveries.delete(result.threadId); persistGoalComposerRecoveries();
    if (record.action === "create" && allowSelection && owns && readMainSessionState().creating)
      await selectCreatedThread(result.threadId).catch(error => notice(`命令已受理，会话读取失败：${error.message}`, true));
    else if (readMainSessionState().selectedId === result.threadId)
      await reloadThread().catch(error => notice(`命令已受理，状态读取失败：${error.message}`, true));
    if (typeof getConversationPanesForThread === "function") {
      for (const pane of getConversationPanesForThread(result.threadId)) {
        pane.handleReceiptChanged?.();
        void pane.reloadThread?.().catch(() => {});
      }
    }
    void loadSidebar(null, { fresh: true }).catch(() => {});
    updateComposer();
    return "succeeded";
  }
  const state = goalSubmissionState(result.goalSubmission, record.action)
    || goalSubmissionState(record.goalSubmission, record.action);
  const deletedThreadId = state?.threadId || record.payload.threadId;
  if (deletedThreadId && threadDeleted(deletedThreadId, record.deviceId)) {
    goalComposerRecoveries.delete(deletedThreadId); persistGoalComposerRecoveries();
    if (receiptById(record.id)) savePending(null, record);
    return "failed";
  }
  const outcome = manuallyVerified ? "failed" : goalReceiptOutcome(receipt, record.action);
  const confirmedCreated = record.action === "create" && (record.confirmedCreated || result.status === "created"
    || state?.firstTurnAccepted || manuallyVerified);
  const updated = { ...record, result, receiptState: outcome === "unknown" ? "unknown" : receipt?.state || "unknown",
    ...(confirmedCreated ? { confirmedCreated: true } : {}),
    ...(state ? { goalSubmission: state } : {}), ...(manuallyVerified ? { manuallyVerified: true } : {}) };
  if (record.recoveryRef && recoveryScope) {
    try { await recoveryStore.put(recoveryScope, [{ kind: "pending", id: record.recoveryRef, value: updated }]); }
    catch (error) {
      updateGoalComposerPending(updated);
      notice(`目标结果已收到，但恢复记录未能更新：${recoveryStorageMessage(error)}`, true);
      return;
    }
    if (record.deviceId !== session?.device.id) return;
  }
  const sourceKey = record.payload.threadId || newDraftKey(record.payload.projectId, record.payload.backend, record.payload.instanceId);
  const ownsSelection = (typeof receiptInView === "function" ? receiptInView(record) : record.selectionToken === readMainSessionState().selectionToken)
    && draftKey() === sourceKey;
  const unchangedCurrent = !ownsSelection || matchingDraft(snapshotDraft(), record.payload);
  const threadId = state?.threadId || record.payload.threadId || null;
  const consumedCreation = record.action === "create" && threadId && confirmedCreated;
  if (consumedCreation) {
    // 已确认创建会话后，后续恢复始终绑定其 ID，不能回到 create。
    if (!record.consumed) clearSubmittedDraft(record.payload, ownsSelection && readMainSessionState().creating);
    updated.consumed = true;
    if (outcome !== "succeeded") {
      const previous = goalComposerRecoveries.get(threadId);
      const recovery = { ...updated, recoveryState: outcome === "failed" ? "failed" : "unknown" };
      goalComposerRecoveries.set(threadId, recovery);
      if (!previous && !drafts.has(threadId) && !goalDrafts.has(threadId)) storeDraft(threadId, record.draft);
      try {
        // 明确失败时把同一记录移到恢复存储，避免临时存两份图片占满配额。
        if (outcome === "failed" && receiptById(record.id)) savePending(null, record);
        persistGoalComposerRecoveries(true);
      }
      catch (error) {
        updateGoalComposerPending(updated);
        notice(error.message, true);
        return;
      }
    } else {
      clearSubmittedDraft(goalPayloadForThread(record, threadId), readMainSessionState().selectedId === threadId && !editingMessage && !editingQueuedMessage);
      goalComposerRecoveries.delete(threadId); persistGoalComposerRecoveries();
    }
  } else if (outcome === "succeeded") {
    clearSubmittedDraft(record.payload, ownsSelection && readMainSessionState().selectedId === record.payload.threadId);
    goalComposerRecoveries.delete(threadId); persistGoalComposerRecoveries();
  } else if (outcome === "failed" && threadId && goalComposerRecoveries.get(threadId)?.id === record.id) {
    goalComposerRecoveries.set(threadId, { ...updated, recoveryState: "failed" });
    persistGoalComposerRecoveries();
  }
  const targetPanes = pane
    ? [pane]
    : (threadId && typeof getConversationPanesForThread === "function"
      ? getConversationPanesForThread(threadId, { includeMain: true }) : []);
  if (outcome === "succeeded" && result.goal) {
    for (const targetPane of targetPanes) {
      targetPane.applyGoalUpdate?.(result.goal, {
        threadId,
        expectedVersion: targetPane.primaryMain && typeof record.goalReadVersion === "number" ? record.goalReadVersion : null,
        broadcast: targetPanes.length === 1
      });
    }
  }
  if (receiptById(record.id)) {
    if (["succeeded", "failed"].includes(outcome)) savePending(null, record);
    else updateGoalComposerPending(updated);
  }
  if (consumedCreation && allowSelection && ownsSelection && readMainSessionState().creating) {
    if (unchangedCurrent) await selectThread(threadId, { closeSidebar: false });
    else await selectCreatedThread(threadId);
  }
  if (["succeeded", "failed"].includes(outcome))
    void loadSidebar(null, { fresh: true }).catch(error => notice(`目标提交已处理，但会话列表更新失败：${error.message}`, true));
  if (outcome === "succeeded" && readMainSessionState().selectedId === threadId)
    void reloadThread().catch(error => notice(`目标已创建，但会话同步失败：${error.message}`, true));
  for (const targetPane of targetPanes) {
    if (targetPane.primaryMain) continue;
    targetPane.handleReceiptChanged?.();
    if (outcome === "succeeded") void targetPane.reloadThread?.().catch(() => {});
  }
  // 尚在处理时只读核对，不让每次轮询都弹出“请查回执”。
  if (outcome === "failed") notice(goalComposerReceiptMessage(updated, outcome), true);
  updateComposer();
  return outcome;
}
export async function manuallyResolveGoalComposer(record) {
  const id = goalRecordThreadId(record);
  const findInstalledReceipt = () => (typeof receiptById === "function" ? receiptById(record.id) : null)
    || (pending?.id === record.id ? pending : null);
  const isCurrentRecord = () => Boolean(
    findInstalledReceipt()
    || (id && goalComposerRecoveries.get(id)?.id === record.id)
  );
  if (!isCurrentRecord() || record.deviceId !== session?.device.id || getBusy() || !getConnected()) return;
  // 精简解锁说明，保留本机核对、草稿处理和结果未知时禁止重发的边界。
  const description = id
    ? "本机核对首条消息和目标后，仅继续设置目标，不重建会话或重发。未完成目标请从目标栏编辑。"
    : "本机确认未创建会话、未执行首条消息后解锁，草稿保留。无法确认时保留回执，勿重复提交。";
  if (!await confirmAction("核对目标提交", description, "已在本机核对，解除锁定", true)
      || !isCurrentRecord() || record.deviceId !== session?.device.id || getBusy() || !getConnected()) return;
  if (id) {
    try {
      const read = await api("/api/read/thread", { threadId: id });
      if (!isCurrentRecord() || record.deviceId !== session?.device.id) return;
      if (read.thread?.id !== id) throw new Error("会话读取结果不匹配，请保留原回执继续核对");
      // 只核对会话存在与当前目标，不把相同正文当成本次提交成功证据。
      if (readMainSessionState().selectedId === id) await reloadThread();
      const state = goalSubmissionState(record.goalSubmission, record.action)
        || { action: record.action, phase: record.action === "create" ? "firstTurn" : "goalSet",
          threadId: id, firstTurnAccepted: false, goalSet: "unknown" };
      await applyGoalComposerReceipt({ ...record, goalSubmission: state },
        { state: "failed", result: { ...record.result, goalSubmission: state } },
        { allowSelection: true, manuallyVerified: true });
    } catch (error) {
      // 目标所属会话已被其他端删除时 /api/read/thread 返回 404，允许按人工核对解除目标恢复锁定，避免死锁。
      if (error?.code === 404) {
        if (!isCurrentRecord() || record.deviceId !== session?.device.id) return;
        goalComposerRecoveries.delete(id);
        persistGoalComposerRecoveries();
        const installed = findInstalledReceipt();
        if (installed) savePending(null, installed);
        updateComposer();
        notice("目标所属会话已不存在，已解除锁定。");
        return;
      }
      notice(`核对失败，仍保留目标提交锁定：${error.message}`, true); return;
    }
  } else {
    const installed = findInstalledReceipt();
    if (installed) savePending(null, installed);
    updateComposer();
  }
  notice("已按人工核对解除锁定，目标草稿已保留。已有会话只会重试设置目标。");
}
export function renderGoalComposerRecovery(root) {
  const record = goalComposerRecoveries.get(readMainSessionState().selectedId) || (readMainSessionState().creating
    ? [...goalComposerRecoveries.values()].reverse().find(value =>
      value.deviceId === session?.device.id && newDraftKey(value.payload.projectId, value.payload.backend, value.payload.instanceId) === draftKey())
    : null);
  if (!record || record.deviceId !== session?.device.id || pending?.id === record.id) return;
  if (record.recoveryState === "unknown" && !pendingFeedbackReady(record)) return;
  const recoveryThreadId = goalRecordThreadId(record);
  const box = element("div", "pending-banner goal-composer-recovery", unfinishedGoal()
    ? "此会话已有未完成目标，请从上方目标栏核对或编辑；本次目标草稿仍保留。"
    : record.recoveryState === "unknown" ? "正在确认目标设置结果。"
      : goalComposerReceiptMessage(record, record.recoveryState));
  const dismiss = record.recoveryState === "failed"
    ? createButton({
      label: "不再恢复", accessibleLabel: "仅关闭本次本地恢复提示，保留当前草稿和已保存目标",
      variant: "text", size: "sm", onClick: () => dismissGoalComposerRecovery(record),
    }) : null;
  if (readMainSessionState().selectedId !== recoveryThreadId) {
    const open = createButton({
      label: "打开已创建会话", accessibleLabel: "打开已创建会话中的目标草稿，不会重建或重发首条",
      variant: "text", size: "sm", disabled: !getConnected(),
      onClick: () => void selectThread(recoveryThreadId, { closeSidebar: false }),
    });
    box.append(open);
    if (dismiss) box.append(dismiss);
    root.append(box);
    return;
  }
  if (record.recoveryState === "unknown") {
    const check = createButton({
      label: "查原回执", accessibleLabel: "只查询原目标提交回执，不会重新设置目标",
      variant: "text", size: "sm", disabled: !getConnected(),
      onClick: async () => {
        if (pending?.id === record.id) return resolvePending();
        try {
          const receipt = await api(`/api/receipts/${record.id}`);
          await applyGoalComposerReceipt(record, receipt);
        } catch (error) { notice(`原目标回执尚未确认：${error.message}`, true); }
      },
    });
    // 仅同会话存在其他未结案回执时禁用本会话目标恢复核对，避免其他会话的待确认回执跨会话锁死当前目标恢复。
    const threadReceipt = recoveryThreadId && typeof receiptForPayload === "function"
      ? receiptForPayload({ threadId: recoveryThreadId })
      : pending;
    const hasOtherThreadPending = Boolean(threadReceipt && threadReceipt.id !== record.id);
    const confirm = createButton({
      label: "已人工核对", accessibleLabel: "在本机核对后解除目标设置锁定",
      variant: "text", size: "sm", disabled: !getConnected() || getBusy() || hasOtherThreadPending,
      onClick: async () => {
        const liveReceipt = recoveryThreadId && typeof receiptForPayload === "function"
          ? receiptForPayload({ threadId: recoveryThreadId })
          : pending;
        if (liveReceipt && liveReceipt.id !== record.id) { notice("请先核对当前提交回执", true); return; }
        // 不得在确认弹窗前提前写入 savePending(record)，否则用户取消弹窗会污染 elves-pending 并劫持新建会话。
        await manuallyResolveGoalComposer(record);
      },
    });
    box.append(check, confirm);
  }
  const restore = createButton({
    label: "恢复目标草稿", accessibleLabel: "将本次保留的目标草稿恢复到输入框",
    variant: "text", size: "sm",
    disabled: getBusy() || !!editingMessage || !!editingQueuedMessage || threadReadOnly() || threadDeletionLocked(),
    onClick: () => {
      if (getBusy() || editingMessage || editingQueuedMessage || threadReadOnly() || threadDeletionLocked()) return;
      const current = snapshotDraft(), payload = goalPayloadForThread(record, readMainSessionState().selectedId);
      if (!matchingDraft(current, payload) && (current.text || current.skills.length || current.attachments.length || current.goalMode)) {
        notice("当前输入已有其他草稿，请先保留该草稿，再恢复本次目标。", true); return;
      }
      storeDraft(readMainSessionState().selectedId, record.draft); restoreDraft(readMainSessionState().selectedId); updateComposer();
      focusPromptEditor(getMainPaneRef("prompt"), { intent: "user-edit" });
    },
  });
  box.append(restore);
  if (dismiss) box.append(dismiss);
  root.append(box);
}
