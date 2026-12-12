// 会话删除：确认后删除会话，应用删除结果并核对尚未确认的删除。

import { confirmAction } from "../../ui/dialog.js";
import { $ } from "../../ui/dom.js";
import { notice } from "../../ui/notice.js";
import {
  loadSidebar, mutate, renderApprovals, renderSidebar, showWelcome, updateComposer
} from "../../core/actions.js";
import { cancelPaneOptimizationsForThread, getMainPaneRef, readMainSessionState } from "../../core/pane-registry.js";
import { getBusy, getConnected, session, getSidebar, getStopping } from "../../core/state.js";
import { readCache, recoveryStore, transcriptCache } from "../../core/stores.js";
import { randomId } from "../../core/util.js";
import { api } from "../api.js";
import {
  approvalDrafts, approvalReplies, blockingRequestStates, questionDrafts, questionReplyReceipts
} from "../approval-state.js";
import { deleteDraft, failedInputRecoveries, persistQueuedEditDraft, persistQueuedEdits,
  persistSmallInputRecoveries, recoveryScope } from "../composer/drafts.js";
import { cancelPromptOptimizationsForThread } from "../composer/prompt-optimization-state.js";
import { compactionLocked, compactions, persistCompactions } from "../conversation/compaction.js";
import { clearThreadInlineError } from "../conversation/history-state.js";
import { removeLiveThreadStore } from "../conversation/live-store.js";
import { allReceipts, receiptForPayload } from "../conversation/receipt-registry.js";
import { savePending } from "../conversation/pending-store.js";
import { persistGoalComposerRecoveries } from "../goal/composer.js";
import {
  goalComposerAction, goalComposerRecoveries, goalEditDraft, goalEditDraftFor, goalEditPending,
  goalEditPendingFor, goalRecordThreadId, setGoalEditDraft, setGoalEditDraftFor,
  setGoalEditPending, setGoalEditPendingFor, stopGoalLiveTimer, stopGoalLiveTimerFor
} from "../goal/state.js";
import { readMarkRequests } from "../messages/user-content.js";
import { clearSentMessageDisplays } from "../queue/sent-display.js";
import { queuedActionBusy, queuedEditChain, queuedEditChecks, queuedEdits } from "../queue/state.js";
import { antigravityThreadId, anyBackendConnected, claudeThreadId, isTransportConnected, privateInputScope } from "../session/capabilities.js";
import { returnToParentSession } from "../session/related.js";
import { relatedBackPending, relatedSessionView } from "../session/related-state.js";
import {
  cacheDisplayData, readScope, sidebarSnapshot, threadDisplayKey, threadDisplays
} from "../session/thread-cache.js";
import { sessionMenu, sessionTools } from "../shell-state.js";
import { sidebarBusy } from "./actions.js";
import {
  clearThreadDeletionPoll, filterDeletedSidebar, setThreadDeletion, threadDeleted, threadDeletionChecks,
  threadDeletionKey, threadDeletionPollTimers, threadDeletions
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
    const activeSide = typeof relatedSessionView !== "undefined"
      && relatedSessionView?.kind === "side" && relatedSessionView.threadId === id
      ? relatedSessionView : null;
    const parentId = activeSide ? (activeSide.openedFromThreadId || activeSide.parentThreadId || "") : "";
    if (activeSide && parentId && !threadDeleted(parentId) && typeof returnToParentSession === "function") {
      // 手机/Android 整页正在查看侧边时被关闭或单删：优先退回所属父会话并保留提示，绝不抢占跳进「新建会话」页。
      if (typeof relatedBackPending === "undefined" || !relatedBackPending) {
        if (typeof stopGoalLiveTimerFor === "function") stopGoalLiveTimerFor(typeof getMainPaneRef === "function" ? getMainPaneRef("goalArea") : null);
        else stopGoalLiveTimer();
        const isAgy = typeof antigravityThreadId === "function" && antigravityThreadId(id);
        notice(isAgy ? "此侧边会话已关闭或删除" : "此侧边会话已删除");
        void returnToParentSession();
      }
    } else {
      if (typeof stopGoalLiveTimerFor === "function") stopGoalLiveTimerFor(typeof getMainPaneRef === "function" ? getMainPaneRef("goalArea") : null);
      else stopGoalLiveTimer();
      showWelcome();
    }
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
  // 后台未打开面板的会话也可能存在在途提示词优化，删除会话时统一按 threadId 取消并清理。
  if (typeof cancelPromptOptimizationsForThread === "function") cancelPromptOptimizationsForThread(id);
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
  try { sessionStorage.setItem("elves-question-receipts", JSON.stringify([...questionReplyReceipts.values()])); } catch {}
  if (typeof goalEditDraftFor === "function" ? goalEditDraftFor(id) : goalEditDraft?.threadId === id) {
    if (typeof setGoalEditDraftFor === "function") setGoalEditDraftFor(id, null);
    else setGoalEditDraft(null);
    const goalDialog = $("#goal-edit-dialog");
    if (!goalDialog?.dataset?.threadId || goalDialog.dataset.threadId === id) goalDialog?.close();
  }
  const threadGoalPending = typeof goalEditPendingFor === "function"
    ? goalEditPendingFor(id)
    : (goalEditPending?.payload?.threadId === id ? goalEditPending : null);
  if (threadGoalPending?.deviceId === deviceId) {
    if (typeof setGoalEditPendingFor === "function") setGoalEditPendingFor(id, null);
    else setGoalEditPending(null);
  }
  for (const record of allReceipts()) if (record.deviceId === deviceId && (record.payload?.threadId === id
      || goalComposerAction(record.action, record.payload) && goalRecordThreadId(record) === id)) savePending(null, record);
  filterDeletedSidebar(getSidebar());
  if (getSidebar()) cacheDisplayData("sidebar", "main", sidebarSnapshot(getSidebar()));
  const hash = new URLSearchParams(location.hash.slice(1));
  if (hash.get("thread") === id) {
    hash.delete("thread");
    history.replaceState(null, "", `${location.pathname}${location.search}${hash.size ? `#${hash}` : ""}`);
  }
  renderSidebar(); updateComposer(); renderApprovals();
}
export function threadDeletionConflict(id) {
  // busy/stopping 只属于当前选中的会话；删除其它空闲会话不能被另一会话的执行状态误禁用。
  return readMainSessionState().selectedId === id && (getBusy() || getStopping()) || sidebarBusy || !!receiptForPayload({ threadId: id })
    // 用户要求取回后的普通草稿不锁住删除；取回请求尚未完成及未知回执仍保留保护。
    || compactionLocked(id) || queuedEdits.get(id)?.state === "starting"
    || (typeof goalEditPendingFor === "function"
      ? goalEditPendingFor(id)?.deviceId === session?.device.id
      : goalEditPending?.deviceId === session?.device.id && goalEditPending.payload.threadId === id)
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
  const globalOnline = typeof anyBackendConnected === "function" ? anyBackendConnected() : getConnected();
  if (!session || session.readOnly || !globalOnline || threadDeletionConflict(item.id)) return;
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
    // 用户要求简化删除说明，同时保留目标名称、永久删除原生会话历史、不可恢复与项目文件不受影响等核心边界。
    const confirmed = alreadyConfirmed || await confirmAction(
      "删除会话",
      `将永久删除「${record.title}」及其原生会话历史与草稿，不可恢复；项目文件不受影响。`,
      "删除会话", true);
    const onlineAfterConfirm = typeof anyBackendConnected === "function" ? anyBackendConnected() : getConnected();
    if (!confirmed || session?.device.id !== deviceId || session.readOnly || !onlineAfterConfirm) return;
    if (threadDeletions.get(key) !== record || threadDeletionConflict(item.id)) return;
    record = { ...record, state: "submitting" };
    setThreadDeletion(key, record, true);
    renderSidebar(); updateComposer();
    const result = await mutate("deleteThread", { threadId: item.id,
      ...(nativePermanent ? { permanent: true } : {}) }, { receiptId: record.id });
    if (result?.ok !== true || result.deleted !== true || result.threadId !== item.id || result.outcomeUnknown === true) {
      // 矛盾成功（ok=true 但 threadId 不匹配或 deleted!=true）禁止透传可能含“已删除”的 result.message。
      const message = (result?.outcomeUnknown === true || result?.ok === false) ? result?.message : "";
      throw Object.assign(new Error(message || "删除结果尚未确认，请核对回执，勿重复删除。"), { outcomeUnknown: true });
    }
    applyThreadDeletion(item.id, deviceId);
    if (session?.device.id === deviceId) {
      notice(result.status === "partial" ? result.message || "会话已永久删除，部分列表清理未完成。" : "会话已永久删除",
        result.status === "partial");
      void loadSidebar(null, { fresh: true }).catch(() => {});
    }
    return result;
  } catch (error) {
    if (!threadDeleted(item.id, deviceId)) {
      if (error.outcomeUnknown || ["pending", "unknown"].includes(error.operationState)) {
        const nextRecord = { ...record, state: error.operationState === "pending" ? "pending" : "unknown" };
        setThreadDeletion(key, nextRecord);
        // 服务端 40s 超时返回 pending 时，连接未断开且输入区已无删除横幅；自动按有限退避核对原回执直至收敛或转 unknown 提示。
        if (nextRecord.state === "pending" && typeof schedulePendingThreadDeletionCheck === "function")
          schedulePendingThreadDeletionCheck(nextRecord, 0);
      } else setThreadDeletion(key, null);
    }
    // 用户要求（2026-12-07）：输入区不再重复展示删除横幅，删除核对由侧栏会话行菜单承担；
    // 因此删除失败或返回 outcomeUnknown/unknown 时必须通过顶部 Toast 明确告知原因（仅正常在途 pending 保持静默并由后台退避轮询收敛），避免界面看似一直无返回。
    if (session?.device.id === deviceId && !threadDeleted(item.id, deviceId)
        && error.operationState !== "pending")
      notice(deletionMessage(error.message) || "删除结果尚未确认，请在侧栏菜单点击「核对删除结果」，勿重复删除。", true);
    if (propagate) throw error;
  } finally {
    if (threadDeletions.get(key)?.state === "confirming") threadDeletions.delete(key);
    if (session?.device.id === deviceId) { renderSidebar(); updateComposer(); }
  }
}
export async function checkThreadDeletion(record, { background = false, followPending = false, attempt = 0, fromConnection = false } = {}) {
  const key = threadDeletionKey(record.threadId, record.deviceId);
  const receiptOnline = typeof isTransportConnected === "function" ? isTransportConnected() : getConnected();
  if (!session || session.readOnly || session.device.id !== record.deviceId || !receiptOnline || threadDeletionChecks.has(key)
      || threadDeletions.get(key)?.id !== record.id || threadDeleted(record.threadId, record.deviceId)) return;
  if (fromConnection && typeof threadDeletionPollTimers !== "undefined" && threadDeletionPollTimers.has(key)) return;
  if (typeof clearThreadDeletionPoll === "function") clearThreadDeletionPoll(key);
  threadDeletionChecks.add(key);
  try {
    const receipt = await api(`/api/receipts/${record.id}`, undefined, undefined, undefined,
      background ? { resourcePriority: "background" } : undefined);
    if (session?.device.id !== record.deviceId || session.readOnly) return;
    if (background && !followPending && readMainSessionState().selectedId !== record.threadId) return;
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
      if ((!background || followPending) && session?.device.id === record.deviceId) {
        notice(background
          ? (result.status === "partial" ? result.message || "会话已永久删除，部分列表清理未完成。" : result.message || "会话已永久删除")
          : (result.message || "已确认会话永久删除"), result.status === "partial");
        if (followPending && typeof loadSidebar === "function") void loadSidebar(null, { fresh: true }).catch(() => {});
      }
    } else if (receipt.state === "failed" && result?.outcomeUnknown !== true
        && result?.ok === false && result?.deleted !== true) {
      setThreadDeletion(key, null);
      if (session?.device.id === record.deviceId) notice(deletionMessage(result?.message) || "会话未删除，可重新操作", true);
    } else {
      const exhaustedPending = receipt.state === "pending" && followPending
        && attempt + 1 >= PENDING_DELETION_POLL_DELAYS.length;
      const nextState = receipt.state === "pending" && !exhaustedPending ? "pending" : "unknown";
      const nextRecord = { ...record, state: nextState };
      setThreadDeletion(key, nextRecord);
      if (nextState === "pending" && (!background || followPending)) {
        schedulePendingThreadDeletionCheck(nextRecord, followPending ? attempt + 1 : 0);
      }
      // 仅在服务端明确返回 pending/unknown 或 outcomeUnknown 时透传 result.message；
      // 若 completed/failed 因字段残缺或矛盾跌入此分支，禁止透传可能误导用户的成功文案。
      const trustedMessage = (receipt.state === "pending" || receipt.state === "unknown" || result?.outcomeUnknown === true)
        ? deletionMessage(result?.message)
        : "";
      // 用户主动点击侧栏菜单「核对删除结果」（!background）或后台 pending 退避轮询转入 unknown 时必须给出明确 Toast 提示；
      // 正常在途的后台 pending 探测保持静默。
      if ((!background || (followPending && nextState !== "pending")) && session?.device.id === record.deviceId) {
        notice(exhaustedPending
          ? "删除处理超时，结果尚未确认，请在侧栏菜单点击「核对删除结果」，勿重复删除。"
          : (trustedMessage || (nextState === "pending"
            ? "删除仍在处理中，请稍后再核对。"
            : "删除结果尚未确认，请在本机核对；不会自动重试删除。")), nextState !== "pending");
      }
    }
  } catch (error) {
    if (threadDeletions.get(key)?.id !== record.id || threadDeleted(record.threadId, record.deviceId)
        || session?.device.id !== record.deviceId
        || background && !followPending && readMainSessionState().selectedId !== record.threadId) return;
    if (followPending) {
      const followOnline = typeof isTransportConnected === "function" ? isTransportConnected() : getConnected();
      if (!followOnline || session.readOnly) return;
      if (error.code !== 404 && attempt + 1 < PENDING_DELETION_POLL_DELAYS.length) {
        schedulePendingThreadDeletionCheck(record, attempt + 1);
        return;
      }
      setThreadDeletion(key, { ...record, state: "unknown" });
      notice(error.code === 404 ? "未找到删除回执，请在本机核对；不会自动重试删除。"
        : (error.message || "删除结果尚未确认，请在侧栏菜单点击「核对删除结果」，勿重复删除。"), true);
      return;
    }
    if (background) setThreadDeletion(key, { ...record, state: "unknown" });
    if (!background || readMainSessionState().selectedId === record.threadId)
      notice(error.code === 404 ? "未找到删除回执，请在本机核对；不会自动重试删除。" : error.message, true);
  } finally {
    threadDeletionChecks.delete(key);
    if (session?.device.id === record.deviceId) { renderSidebar(); updateComposer(); }
  }
}
// 40s 删除请求转 pending 后按退避序列共轮询约 24s（覆盖 45s WSL 超时窗口），仅核对原回执、绝不重发删除。
const PENDING_DELETION_POLL_DELAYS = [2000, 3000, 4000, 5000, 5000, 5000];
function schedulePendingThreadDeletionCheck(record, attempt = 0) {
  if (typeof setTimeout !== "function" || attempt >= PENDING_DELETION_POLL_DELAYS.length) return;
  const key = threadDeletionKey(record.threadId, record.deviceId);
  if (typeof clearThreadDeletionPoll === "function") clearThreadDeletionPoll(key);
  const timer = setTimeout(() => {
    if (typeof threadDeletionPollTimers !== "undefined" && threadDeletionPollTimers.get(key) === timer)
      threadDeletionPollTimers.delete(key);
    const current = threadDeletions.get(key);
    const pollOnline = typeof isTransportConnected === "function" ? isTransportConnected() : getConnected();
    if (!session || session.readOnly || session.device.id !== record.deviceId || !pollOnline
        || threadDeleted(record.threadId, record.deviceId)
        || current?.id !== record.id || current.state !== "pending") return;
    void checkThreadDeletion(current, { background: true, followPending: true, attempt });
  }, PENDING_DELETION_POLL_DELAYS[attempt]);
  if (typeof threadDeletionPollTimers !== "undefined") threadDeletionPollTimers.set(key, timer);
}
