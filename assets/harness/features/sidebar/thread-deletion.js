// 会话删除：确认后删除会话，应用删除结果并核对尚未确认的删除。

import { confirmAction } from "../../ui/dialog.js";
import { $ } from "../../ui/dom.js";
import { notice } from "../../ui/notice.js";
import {
  loadSidebar, mutate, renderApprovals, renderSidebar, showWelcome, updateComposer
} from "../../core/actions.js";
import { cancelPaneOptimizationsForThread, readMainSessionState } from "../../core/pane-registry.js";
import { busy, connected, session, sidebar, stopping } from "../../core/state.js";
import { readCache, recoveryStore, transcriptCache } from "../../core/stores.js";
import { randomId } from "../../core/util.js";
import { api } from "../api.js";
import {
  approvalDrafts, approvalReplies, blockingRequestStates, questionDrafts, questionReplyReceipts
} from "../approval-state.js";
import { deleteDraft, failedInputRecoveries, persistQueuedEditDraft, persistQueuedEdits,
  persistSmallInputRecoveries, recoveryScope } from "../composer/drafts.js";
import { compactionLocked, compactions, persistCompactions } from "../conversation/compaction.js";
import { clearThreadInlineError } from "../conversation/history-state.js";
import { removeLiveThreadStore } from "../conversation/live-store.js";
import { allReceipts, receiptForPayload } from "../conversation/receipt-registry.js";
import { savePending } from "../conversation/pending-store.js";
import { persistGoalComposerRecoveries } from "../goal/composer.js";
import {
  goalComposerAction, goalComposerRecoveries, goalEditDraft, goalEditPending, goalRecordThreadId,
  setGoalEditDraft, setGoalEditPending, stopGoalLiveTimer
} from "../goal/state.js";
import { readMarkRequests } from "../messages/user-content.js";
import { clearSentMessageDisplays } from "../queue/sent-display.js";
import { queuedActionBusy, queuedEditChain, queuedEditChecks, queuedEdits } from "../queue/state.js";
import { antigravityThreadId, claudeThreadId, privateInputScope } from "../session/capabilities.js";
import {
  cacheDisplayData, readScope, sidebarSnapshot, threadDisplayKey, threadDisplays
} from "../session/thread-cache.js";
import { sessionMenu, sessionTools } from "../shell-state.js";
import { sidebarBusy } from "./actions.js";
import {
  filterDeletedSidebar, setThreadDeletion, threadDeleted, threadDeletionChecks, threadDeletionKey,
  threadDeletions
} from "./deletion-state.js";

export function applyThreadDeletion(id, deviceId = session?.device.id) {
  transcriptCache.remove(deviceId, id);
  if (session?.device.id === deviceId && typeof removeLiveThreadStore === "function")
    removeLiveThreadStore(privateInputScope(session), id);
  if (session?.device.id === deviceId) threadDisplays.delete(threadDisplayKey(id));
  if (readScope && session?.device.id === deviceId) {
    void readCache.remove(readScope, "transcript", id).catch(() => {});
    void readCache.remove(readScope, "thread", id).catch(() => {});
  }
  const key = threadDeletionKey(id, deviceId), previous = threadDeletions.get(key);
  setThreadDeletion(key, { ...previous, deviceId, threadId: id, state: "deleted" });
  if (session?.device.id !== deviceId) return;
  clearSentMessageDisplays(id);
  if (typeof clearThreadInlineError === "function") clearThreadInlineError(id);
  sessionMenu?.removeThread(id);
  if (typeof sessionTools !== "undefined") sessionTools?.removeThreadContext?.(id);
  if (readMainSessionState().selectedId === id) {
    stopGoalLiveTimer(); showWelcome();
  }
  // showWelcome 会先保存当前草稿；永久删除后再清理，避免把草稿重新留在内存。
  deleteDraft(id);
  for (const [recoveryId, record] of failedInputRecoveries) {
    if (record.deviceId !== deviceId || record.payload?.threadId !== id) continue;
    failedInputRecoveries.delete(recoveryId);
    if (recoveryScope && !record.sessionRecovery)
      void recoveryStore.remove(recoveryScope, "failed", recoveryId).catch(error => notice(error.message, true));
  }
  try { persistSmallInputRecoveries(); } catch (error) { notice(error.message, true); }
  const removedGoalRecovery = goalComposerRecoveries.get(id);
  goalComposerRecoveries.delete(id);
  if (persistGoalComposerRecoveries() && removedGoalRecovery?.recoveryRef && recoveryScope)
    void recoveryStore.remove(recoveryScope, "pending", removedGoalRecovery.recoveryRef).catch(() => {});
  if (typeof cancelPaneOptimizationsForThread === "function") cancelPaneOptimizationsForThread(id);
  readMarkRequests.delete(id);
  const queuedEdit = queuedEdits.get(id);
  if (queuedEdit) {
    // 连续编辑栈可能在 IndexedDB 留存多层记录，删除会话时逐层彻底清理，防止重启后复活旧草稿。
    const chain = typeof queuedEditChain === "function" ? queuedEditChain(queuedEdit) : (() => {
      const list = [];
      for (let node = queuedEdit, steps = 0; node && steps < 32; node = node.previousEdit, ++steps) list.push(node);
      return list;
    })();
    for (const node of chain) {
      queuedEditChecks.delete(node.editId);
      void persistQueuedEditDraft(node, true).catch(error => notice(error.message, true));
    }
  }
  queuedEdits.delete(id); persistQueuedEdits();
  compactions.delete(id); persistCompactions();
  blockingRequestStates.delete(key);
  for (const [entryKey, reply] of approvalReplies)
    if (reply.deviceId === deviceId && reply.threadId === id) approvalReplies.delete(entryKey);
  for (const [entryKey, draft] of approvalDrafts)
    if (draft.deviceId === deviceId && draft.threadId === id) approvalDrafts.delete(entryKey);
  for (const [entryKey, reply] of questionReplyReceipts)
    if (reply.deviceId === deviceId && reply.threadId === id) {
      questionReplyReceipts.delete(entryKey); questionDrafts.delete(entryKey);
    }
  for (const entryKey of questionDrafts.keys()) {
    const [draftDevice, draftThread] = JSON.parse(entryKey);
    if (draftDevice === deviceId && draftThread === id) questionDrafts.delete(entryKey);
  }
  try { sessionStorage.setItem("codex-elves-question-receipts", JSON.stringify([...questionReplyReceipts.values()])); } catch {}
  if (goalEditDraft?.threadId === id) { setGoalEditDraft(null); $("#goal-edit-dialog")?.close(); }
  if (goalEditPending?.deviceId === deviceId && goalEditPending.payload.threadId === id) setGoalEditPending(null);
  for (const record of allReceipts()) if (record.deviceId === deviceId && (record.payload?.threadId === id
      || goalComposerAction(record.action, record.payload) && goalRecordThreadId(record) === id)) savePending(null, record);
  filterDeletedSidebar(sidebar);
  if (sidebar) cacheDisplayData("sidebar", "main", sidebarSnapshot(sidebar));
  const hash = new URLSearchParams(location.hash.slice(1));
  if (hash.get("thread") === id) {
    hash.delete("thread");
    history.replaceState(null, "", `${location.pathname}${location.search}${hash.size ? `#${hash}` : ""}`);
  }
  renderSidebar(); updateComposer(); renderApprovals();
}
export function threadDeletionConflict(id) {
  // busy/stopping 只属于当前选中的会话；删除其它空闲会话不能被另一会话的执行状态误禁用。
  return readMainSessionState().selectedId === id && (busy || stopping) || sidebarBusy || !!receiptForPayload({ threadId: id })
    // 用户要求取回后的普通草稿不锁住删除；取回请求尚未完成及未知回执仍保留保护。
    || compactionLocked(id) || queuedEdits.get(id)?.state === "starting"
    || goalEditPending?.deviceId === session?.device.id && goalEditPending.payload.threadId === id
    || [...queuedActionBusy].some(key => key.startsWith(`${id}:`))
    || [...approvalReplies.values()].some(reply => reply.deviceId === session?.device.id && reply.threadId === id
      && ["submitting", "pending", "unknown"].includes(reply.state))
    || [...questionReplyReceipts.values()].some(reply => reply.deviceId === session?.device.id && reply.threadId === id);
}
function deletionMessage(message) {
  // 用户上报的旧删除回执误用了发送文案；只修正文案，原 unknown 回执和禁止重发约束保持不变。
  return ["送达状态未知，请查看原生会话，不要重复发送",
    "服务曾重启，消息送达状态未知，请查看原生会话，不要重复发送",
    "送达状态未知，请在会话中确认，勿重复发送"].includes(message)
    ? "删除结果尚未确认，请在原生客户端核对，勿重复删除。" : message;
}
export async function deleteSidebarThread(item, { confirmed: alreadyConfirmed = false, propagate = false } = {}) {
  if (!session || session.readOnly || !connected || threadDeletionConflict(item.id)) return;
  const deviceId = session.device.id, key = threadDeletionKey(item.id, deviceId);
  if (threadDeletions.has(key)) return;
  let record = { id: randomId(), deviceId, threadId: item.id, title: item.title || "未命名会话", state: "confirming" };
  threadDeletions.set(key, record);
  try {
    const claude = claudeThreadId(item.id), antigravity = antigravityThreadId(item.id);
    const nativePermanent = claude || antigravity;
    // 用户要求所有实例均永久删除原生历史；旧服务不能把仅移出列表的成功回执冒充永久删除。
    if (nativePermanent && session.capabilities?.nativePermanentDeletion !== true) {
      throw new Error("当前服务尚不支持该实例的永久删除，请更新 Elves 后重试。");
    }
    const confirmed = alreadyConfirmed || await confirmAction(
      "删除会话",
      `将永久删除“${record.title}”、其原生会话历史、关联子会话记录及 Elves 缓存。${nativePermanent ? "" : "所属临时侧边会话将一并关闭。"}项目文件不受影响，此操作不可恢复。主会话或关联子会话执行中的任务需先停止，其他客户端占用的会话需先释放。确定删除吗？`
        + " 未发送草稿、取回编辑及待发队列也会一并清理。",
      "删除会话", true);
    if (!confirmed || session?.device.id !== deviceId || session.readOnly || !connected) return;
    if (threadDeletions.get(key) !== record || threadDeletionConflict(item.id)) return;
    record = { ...record, state: "submitting" };
    setThreadDeletion(key, record, true);
    renderSidebar(); updateComposer();
    const result = await mutate("deleteThread", { threadId: item.id,
      ...(nativePermanent ? { permanent: true } : {}) }, { receiptId: record.id });
    if (result?.ok !== true || result.deleted !== true || result.threadId !== item.id || result.outcomeUnknown === true)
      throw Object.assign(new Error(result?.message || "删除结果尚未确认，请核对回执，勿重复删除。"), { outcomeUnknown: true });
    applyThreadDeletion(item.id, deviceId);
    if (session?.device.id === deviceId) {
      notice(result.status === "partial" ? result.message || "会话已永久删除，部分列表清理未完成。" : "会话已永久删除",
        result.status === "partial");
      void loadSidebar(null, { fresh: true }).catch(() => {});
    }
    return result;
  } catch (error) {
    if (!threadDeleted(item.id, deviceId)) {
      if (error.outcomeUnknown || ["pending", "unknown"].includes(error.operationState))
        setThreadDeletion(key, { ...record, state: error.operationState === "pending" ? "pending" : "unknown" });
      else setThreadDeletion(key, null);
    }
    if (session?.device.id === deviceId && !threadDeleted(item.id, deviceId)
        && !error.outcomeUnknown && !["pending", "unknown"].includes(error.operationState))
      notice(deletionMessage(error.message), true);
    if (propagate) throw error;
  } finally {
    if (threadDeletions.get(key)?.state === "confirming") threadDeletions.delete(key);
    if (session?.device.id === deviceId) { renderSidebar(); updateComposer(); }
  }
}
export async function checkThreadDeletion(record, { background = false } = {}) {
  const key = threadDeletionKey(record.threadId, record.deviceId);
  if (!session || session.device.id !== record.deviceId || !connected || threadDeletionChecks.has(key)
      || threadDeletions.get(key)?.id !== record.id || threadDeleted(record.threadId)) return;
  threadDeletionChecks.add(key);
  try {
    const receipt = await api(`/api/receipts/${record.id}`, undefined, undefined, undefined,
      background ? { resourcePriority: "background" } : undefined);
    if (background && (readMainSessionState().selectedId !== record.threadId || session?.device.id !== record.deviceId)) return;
    if (threadDeleted(record.threadId, record.deviceId) || threadDeletions.get(key)?.id !== record.id) return;
    if (receipt?.requestId !== record.id) {
      setThreadDeletion(key, { ...record, state: "unknown" });
      if (session?.device.id === record.deviceId)
        notice("删除回执与原请求不匹配，原记录已保留；不会重复删除。", true);
      return;
    }
    const result = receipt.result;
    if (receipt.state === "completed" && result?.outcomeUnknown !== true
        && result?.ok === true && result.deleted === true && result.threadId === record.threadId) {
      applyThreadDeletion(record.threadId, record.deviceId);
      if (!background && session?.device.id === record.deviceId)
        notice(result.message || "已确认会话永久删除", result.status === "partial");
    } else if (receipt.state === "failed" && result?.outcomeUnknown !== true
        && result?.ok === false && result?.deleted !== true) {
      setThreadDeletion(key, null);
      if (session?.device.id === record.deviceId) notice(deletionMessage(result?.message) || "会话未删除，可重新操作", true);
    } else {
      setThreadDeletion(key, { ...record, state: receipt.state === "pending" ? "pending" : "unknown" });
    }
  } catch (error) {
    if (threadDeletions.get(key)?.id !== record.id || threadDeleted(record.threadId, record.deviceId)
        || session?.device.id !== record.deviceId || background && readMainSessionState().selectedId !== record.threadId) return;
    if (background) setThreadDeletion(key, { ...record, state: "unknown" });
    if (!background || readMainSessionState().selectedId === record.threadId)
      notice(error.code === 404 ? "未找到删除回执，请在本机核对；不会自动重试删除。" : error.message, true);
  } finally {
    threadDeletionChecks.delete(key);
    if (session?.device.id === record.deviceId) { renderSidebar(); updateComposer(); }
  }
}
