import { $, notice } from "../ui/host-hooks";
import { renderApprovals, renderSidebar, showWelcome, updateComposer } from "../core/actions";
import { cancelPaneOptimizationsForThread, getMainPaneRef, readMainSessionState } from "../core/pane-registry";
import { getBusy, getSidebar, getStopping, session } from "../core/state";
import { readCache, recoveryStore, transcriptCache } from "../core/stores";
import { approvalDrafts, approvalReplies, blockingRequestStates, questionDrafts, questionReplyReceipts } from "../approval-state";
import { compactionLocked, compactions, persistCompactions } from "../conversation/compaction";
import { clearThreadInlineError } from "../conversation/history-state";
import { removeLiveThreadStore } from "../conversation/live-store";
import { allReceipts, receiptForPayload } from "../conversation/receipt-registry";
import { savePending } from "../conversation/pending-store";
import {
  goalComposerAction,
  goalComposerRecoveries,
  goalEditDraftFor,
  goalEditPendingFor,
  goalRecordThreadId,
  setGoalEditDraftFor,
  setGoalEditPendingFor,
  stopGoalLiveTimerFor,
} from "../goal/state";
import { clearSentMessageDisplays } from "../queue/sent-display";
import { queuedActionBusy, queuedEditChain, queuedEditChecks, queuedEdits } from "../queue/state";
import { antigravityThreadId, privateInputScope } from "../session/capabilities";
import { returnToParentSession } from "../session/related";
import { relatedBackPending, relatedSessionView } from "../session/related-state";
import { cacheDisplayData, readScope, sidebarSnapshot, threadDisplayKey, threadDisplays } from "../session/thread-cache";
import { sessionMenu, sessionTools } from "../session/shell-hooks";
import { sidebarBusy } from "./actions";
import { clearManualUnreadHold } from "./list-state";
import { clearThreadDeletionPoll, filterDeletedSidebar, setThreadDeletion, threadDeleted, threadDeletionKey, threadDeletions } from "./deletion-state";

let deletionHostHooks: any = {
  failedInputRecoveries: new Map<any, any>(),
  readMarkRequests: new Set<any>(),
  recoveryScope: null,
};
export function registerThreadDeletionHostHooks(hooks: any = {}): void {
  deletionHostHooks = { ...deletionHostHooks, ...hooks };
}
const deleteDraft = (...args: any[]) => deletionHostHooks.deleteDraft?.(...args);
const failedInputRecoveries: any = deletionHostHooks.failedInputRecoveries;
const persistQueuedEditDraft = (...args: any[]) => deletionHostHooks.persistQueuedEditDraft?.(...args) ?? Promise.resolve();
const persistQueuedEdits = (...args: any[]) => deletionHostHooks.persistQueuedEdits?.(...args);
const persistSmallInputRecoveries = (...args: any[]) => deletionHostHooks.persistSmallInputRecoveries?.(...args);
const persistGoalComposerRecoveries = () => deletionHostHooks.persistGoalComposerRecoveries?.() ?? false;
const cancelPromptOptimizationsForThread = (...args: any[]) => deletionHostHooks.cancelPromptOptimizationsForThread?.(...args);
const readMarkRequests: any = deletionHostHooks.readMarkRequests;
const getRecoveryScope = () => deletionHostHooks.getRecoveryScope?.() ?? deletionHostHooks.recoveryScope ?? null;

export function applyThreadDeletion(id?: any, deviceId: any = session?.device.id): any {
  transcriptCache.remove(deviceId, id);
  if (session?.device.id === deviceId) removeLiveThreadStore(privateInputScope(session), id);
  if (session?.device.id === deviceId) threadDisplays.delete(threadDisplayKey(id));
  if (readScope && session?.device.id === deviceId) {
    void readCache.remove(readScope, "transcript", id).catch(() => {});
    void readCache.remove(readScope, "thread", id).catch(() => {});
  }
  const key: any = threadDeletionKey(id, deviceId),
    previous: any = threadDeletions.get(key);
  setThreadDeletion(key, { ...previous, deviceId, threadId: id, state: "deleted" });
  if (session?.device.id !== deviceId) return;
  clearSentMessageDisplays(id);
  clearThreadInlineError(id);
  sessionMenu?.removeThread(id);
  if (typeof sessionTools !== "undefined") sessionTools?.removeThreadContext?.(id);
  if (readMainSessionState().selectedId === id) {
    const activeSide: any =
      typeof relatedSessionView !== "undefined" && relatedSessionView?.kind === "side" && relatedSessionView.threadId === id ? relatedSessionView : null;
    const parentId: any = activeSide ? activeSide.openedFromThreadId || activeSide.parentThreadId || "" : "";
    if (activeSide && parentId && !threadDeleted(parentId)) {
      // 手机/Android 整页正在查看侧边时被关闭或单删：优先退回所属父会话并保留提示，绝不抢占跳进「新建会话」页。
      if (typeof relatedBackPending === "undefined" || !relatedBackPending) {
        stopGoalLiveTimerFor(getMainPaneRef("goalArea"));
        const isAgy: any = antigravityThreadId(id);
        notice(isAgy ? "此侧边会话已关闭或删除" : "此侧边会话已删除");
        void returnToParentSession();
      }
    } else {
      stopGoalLiveTimerFor(getMainPaneRef("goalArea"));
      showWelcome();
    }
  }
  // showWelcome 会先保存当前草稿；永久删除后再清理，避免把草稿重新留在内存。
  deleteDraft(id);
  for (const [recoveryId, record] of failedInputRecoveries) {
    if (record.deviceId !== deviceId || record.payload?.threadId !== id) continue;
    failedInputRecoveries.delete(recoveryId);
    if (getRecoveryScope() && !record.sessionRecovery)
      void recoveryStore.remove(getRecoveryScope(), "failed", recoveryId).catch((error: any) => notice(error.message, true));
  }
  try {
    persistSmallInputRecoveries();
  } catch (error: any) {
    notice(error.message, true);
  }
  const removedGoalRecovery: any = goalComposerRecoveries.get(id);
  goalComposerRecoveries.delete(id);
  if (persistGoalComposerRecoveries() && removedGoalRecovery?.recoveryRef && getRecoveryScope())
    void recoveryStore.remove(getRecoveryScope(), "pending", removedGoalRecovery.recoveryRef).catch(() => {});
  cancelPaneOptimizationsForThread(id);
  // 后台未打开面板的会话也可能存在在途提示词优化，删除会话时统一按 threadId 取消并清理。
  cancelPromptOptimizationsForThread(id);
  readMarkRequests.delete(id);
  clearManualUnreadHold(id);
  const queuedEdit: any = queuedEdits.get(id);
  if (queuedEdit) {
    // 连续编辑栈可能在 IndexedDB 留存多层记录，删除会话时逐层彻底清理，防止重启后复活旧草稿。
    const chain: any = queuedEditChain(queuedEdit);
    for (const node of chain) {
      queuedEditChecks.delete(node.editId);
      void persistQueuedEditDraft(node, true).catch((error: any) => notice(error.message, true));
    }
  }
  queuedEdits.delete(id);
  persistQueuedEdits();
  compactions.delete(id);
  persistCompactions();
  blockingRequestStates.delete(key);
  for (const [entryKey, reply] of approvalReplies) if (reply.deviceId === deviceId && reply.threadId === id) approvalReplies.delete(entryKey);
  for (const [entryKey, draft] of approvalDrafts) if (draft.deviceId === deviceId && draft.threadId === id) approvalDrafts.delete(entryKey);
  for (const [entryKey, reply] of questionReplyReceipts)
    if (reply.deviceId === deviceId && reply.threadId === id) {
      questionReplyReceipts.delete(entryKey);
      questionDrafts.delete(entryKey);
    }
  for (const entryKey of questionDrafts.keys()) {
    const [draftDevice, draftThread] = JSON.parse(entryKey);
    if (draftDevice === deviceId && draftThread === id) questionDrafts.delete(entryKey);
  }
  try {
    sessionStorage.setItem("elves-question-receipts", JSON.stringify([...questionReplyReceipts.values()]));
  } catch {}
  if (goalEditDraftFor(id)) {
    setGoalEditDraftFor(id, null);
    const goalDialog: any = $("#goal-edit-dialog");
    if (!goalDialog?.dataset?.threadId || goalDialog.dataset.threadId === id) goalDialog?.close();
  }
  const threadGoalPending: any = goalEditPendingFor(id);
  if (threadGoalPending?.deviceId === deviceId) {
    setGoalEditPendingFor(id, null);
  }
  for (const record of allReceipts())
    if (
      record.deviceId === deviceId &&
      (record.payload?.threadId === id || (goalComposerAction(record.action, record.payload) && goalRecordThreadId(record) === id))
    )
      savePending(null, record);
  filterDeletedSidebar(getSidebar());
  if (getSidebar()) cacheDisplayData("sidebar", "main", sidebarSnapshot(getSidebar()));
  const hash = new URLSearchParams(location.hash.slice(1));
  if (hash.get("thread") === id) {
    hash.delete("thread");
    history.replaceState(null, "", `${location.pathname}${location.search}${hash.size ? `#${hash}` : ""}`);
  }
  renderSidebar();
  updateComposer();
  renderApprovals();
}
export function threadDeletionConflict(id?: any): any {
  // busy/stopping 只属于当前选中的会话；删除其它空闲会话不能被另一会话的执行状态误禁用。
  return (
    (readMainSessionState().selectedId === id && (getBusy() || getStopping())) ||
    sidebarBusy ||
    !!receiptForPayload({ threadId: id }) ||
    // 用户要求取回后的普通草稿不锁住删除；取回请求尚未完成及未知回执仍保留保护。
    compactionLocked(id) ||
    queuedEdits.get(id)?.state === "starting" ||
    goalEditPendingFor(id)?.deviceId === session?.device.id ||
    [...queuedActionBusy].some((key: any) => key.startsWith(`${id}:`)) ||
    [...approvalReplies.values()].some(
      (reply: any) => reply.deviceId === session?.device.id && reply.threadId === id && ["submitting", "pending", "unknown"].includes(reply.state),
    ) ||
    [...questionReplyReceipts.values()].some((reply: any) => reply.deviceId === session?.device.id && reply.threadId === id)
  );
}
export function deletionMessage(message?: any): any {
  // 用户上报的旧删除回执误用了发送文案；只修正文案，原 unknown 回执和禁止重发约束保持不变。
  return [
    "送达状态未知，请查看原生会话，不要重复发送",
    "服务曾重启，消息送达状态未知，请查看原生会话，不要重复发送",
    "送达状态未知，请在会话中确认，勿重复发送",
  ].includes(message)
    ? "删除结果尚未确认，请在原生客户端核对，勿重复删除。"
    : message;
}
// 40s 删除请求转 pending 后按退避序列共轮询约 24s（覆盖 45s WSL 超时窗口），仅核对原回执、绝不重发删除。
export const PENDING_DELETION_POLL_DELAYS: any = [2000, 3000, 4000, 5000, 5000, 5000];

// 用户要求：对齐线上效果，协议规则以旧模块为准；从 6072e9be6 features/sidebar/thread-deletion.js（L240-346）原样补迁删除回执裁决纯函数，供 sidebarStore 委托调用。
export function evaluateThreadDeletionOutcome(threadId?: any, outcome: any = {}, { currentAttempt = 0 }: any = {}): any {
  const isConfirmedDeleted: any =
    outcome?.ok === true &&
    outcome?.deleted === true &&
    outcome?.threadId === threadId &&
    outcome?.outcomeUnknown !== true &&
    (outcome?.receiptState === undefined || outcome?.receiptState === "completed");
  if (isConfirmedDeleted) {
    const isPartial: any = outcome.status === "partial";
    return {
      nextState: "deleted",
      nextPollDelayMs: null,
      nextAttempt: currentAttempt,
      noticeMessage: isPartial ? outcome.message || "会话已永久删除，部分列表清理未完成。" : outcome.message || "会话已永久删除",
      isErrorNotice: isPartial,
    };
  }
  const isExplicitNotDeleted: any =
    outcome?.outcomeUnknown !== true && outcome?.ok === false && outcome?.deleted !== true && outcome?.receiptState === "failed";
  if (isExplicitNotDeleted) {
    return {
      nextState: "cleared",
      nextPollDelayMs: null,
      nextAttempt: currentAttempt,
      noticeMessage: deletionMessage(outcome.message) || "会话未删除，可重新操作",
      isErrorNotice: true,
    };
  }
  const isPending: any = outcome?.operationState === "pending" || outcome?.receiptState === "pending";
  const exhausted: any = isPending && currentAttempt >= PENDING_DELETION_POLL_DELAYS.length;
  const nextState: any = isPending && !exhausted ? "pending" : "unknown";
  const nextPollDelayMs: any = nextState === "pending" ? (PENDING_DELETION_POLL_DELAYS[currentAttempt] ?? null) : null;
  // 仅在服务端明确返回 pending/unknown 或 outcomeUnknown 时透传 result.message；
  // 若 completed/failed 因字段残缺或矛盾跌入此分支，禁止透传可能误导用户的成功文案。
  const trustedMessage: any =
    isPending || outcome?.operationState === "unknown" || outcome?.receiptState === "unknown" || outcome?.outcomeUnknown === true
      ? deletionMessage(typeof outcome?.message === "string" ? outcome.message : "")
      : "";
  return {
    nextState,
    nextPollDelayMs,
    nextAttempt: nextState === "pending" ? currentAttempt + 1 : currentAttempt,
    noticeMessage: exhausted
      ? "删除处理超时，结果尚未确认，请在侧栏菜单点击「核对删除结果」，勿重复删除。"
      : trustedMessage || (nextState === "pending" ? "删除仍在处理中，请稍后再核对。" : "删除结果尚未确认，请在本机核对；不会自动重试删除。"),
    isErrorNotice: nextState !== "pending",
  };
}
