import { $, notice } from "../ui/host-hooks";
import { renderApprovals, renderSidebar, showWelcome, updateComposer } from "../core/actions";
import { cancelPaneOptimizationsForThread, getMainPaneRef, readMainSessionState } from "../core/pane-registry";
import { getBusy, getSidebar, getStopping, session } from "../core/state";
import { recoveryStore, transcriptCache } from "../core/stores";
import { approvalDrafts, approvalReplies, blockingRequestStates, questionDrafts, questionReplyReceipts } from "../approval-state";
import { compactionLocked, compactions, persistCompactions } from "../conversation/compaction";
import { clearThreadInlineError } from "../conversation/history-state";
import { removeLiveThreadStore } from "../conversation/live-store";
import { allReceipts, receiptForPayload } from "../conversation/receipt-registry";
import { persistGoalComposerRecoveries as persistGoalComposerRecoveriesSingleSource } from "../conversation/pending";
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
import { queuedActionBusy, queuedEditChain, queuedEditChecks, queuedEdits, sanitizeQueuedEdit } from "../queue/state";
import { antigravityThreadId, privateInputScope } from "../session/capabilities";
import { returnToParentSession } from "../session/related";
import { relatedBackPending, relatedSessionView } from "../session/related-state";
import {
  cacheDisplayData,
  discardPersistentThreadDisplay,
  readScope,
  sidebarSnapshot,
  threadDisplayKey,
  threadDisplays,
  threadEphemeralState,
} from "../session/thread-cache";
import { sessionMenu, sessionTools } from "../session/shell-hooks";
import { sidebarBusy } from "./actions";
import { clearManualUnreadHold } from "./list-state";
import { clearWaveWatermarksForThread } from "../../workspace/waveLifecycleModel";
import { clearThreadDeletionPoll, filterDeletedSidebar, setThreadDeletion, threadDeleted, threadDeletionKey, threadDeletions } from "./deletion-state";

// 按 6072e9be6 恢复（LP-0018）：旧位置 assets/harness/features/sidebar/thread-deletion.js:93-123
export const THREAD_DELETION_REQUIRED_HOST_HOOKS = Object.freeze([
  "deleteDraft",
  "getRecoveryScope",
  "persistSmallInputRecoveries",
  "persistQueuedEditDraft",
  "persistQueuedEdits",
  "persistGoalComposerRecoveries",
  "cancelPromptOptimizationsForThread",
] as const);

let deletionHostHooks: any = {
  failedInputRecoveries: new Map<any, any>(),
  readMarkRequests: new Set<any>(),
  recoveryScope: null,
};
export function registerThreadDeletionHostHooks(hooks: any = {}): void {
  deletionHostHooks = { ...deletionHostHooks, ...hooks };
}
export function getThreadDeletionHostHooks(): Readonly<Record<string, any>> {
  return deletionHostHooks;
}
const getFailedInputRecoveries = () => deletionHostHooks.failedInputRecoveries;
const getReadMarkRequests = () => deletionHostHooks.readMarkRequests;
const deleteDraft = (...args: any[]) => deletionHostHooks.deleteDraft?.(...args);
const clearFailedRecoveriesForThread = (...args: any[]) => deletionHostHooks.clearFailedRecoveriesForThread?.(...args);
const persistQueuedEditDraft = (...args: any[]) => deletionHostHooks.persistQueuedEditDraft?.(...args) ?? Promise.resolve();
const persistQueuedEdits = (...args: any[]) => deletionHostHooks.persistQueuedEdits?.(...args);
const persistSmallInputRecoveries = (...args: any[]) => deletionHostHooks.persistSmallInputRecoveries?.(...args);
const persistGoalComposerRecoveries = () => deletionHostHooks.persistGoalComposerRecoveries?.() ?? false;
const cancelPromptOptimizationsForThread = (...args: any[]) => deletionHostHooks.cancelPromptOptimizationsForThread?.(...args);
const getRecoveryScope = () => deletionHostHooks.getRecoveryScope?.() ?? deletionHostHooks.recoveryScope ?? null;

let queuedEditPersistErrorSeq = 0;

/** 返回最近一次 persistQueuedEdits 存储异常告警序号，供删除收尾避免以普通成功提示同步覆盖该告警（LP-0493）。 */
export function getQueuedEditPersistErrorSeq(): number {
  return queuedEditPersistErrorSeq;
}

export interface WorkspaceThreadDeletionHostDeps {
  readonly composer: {
    readonly deleteDraft: (threadId: string | null | undefined) => Promise<void>;
    readonly clearFailedRecoveriesForThread: (threadId: string) => Promise<number>;
    readonly cancelPromptOptimizationsForThread: (threadId: string, opts?: { readonly notifyServer?: boolean }) => number;
  };
  readonly getCurrentDeviceId: () => string;
  readonly getRecoveryScope: () => string | null;
  readonly getSelectedThreadId: () => string | null;
  readonly getActiveSideView?: (
    threadId: string,
  ) => { readonly kind?: string; readonly threadId?: string; readonly parentThreadId?: string; readonly openedFromThreadId?: string } | null;
  readonly isParentThreadDeleted?: (parentId: string) => boolean;
  readonly returnToParentSession?: (parentId: string) => Promise<unknown> | unknown;
  readonly onNotice?: (message: string, isError?: boolean) => void;
  readonly failedInputRecoveries?: Map<any, any>;
  readonly readMarkRequests?: Set<any>;
}

// 按 6072e9be6 恢复（LP-0018）：统一构造生产宿主删除回调，覆盖草稿、失败输入恢复、目标恢复、提示词优化与连续排队编辑栈清理。
export function createWorkspaceThreadDeletionHostHooks(deps: WorkspaceThreadDeletionHostDeps) {
  const failedInputRecoveries = deps.failedInputRecoveries ?? deletionHostHooks.failedInputRecoveries ?? new Map<any, any>();
  const readMarkRequests = deps.readMarkRequests ?? deletionHostHooks.readMarkRequests ?? new Set<any>();
  const reportNotice = (message: string, isError = false) => {
    if (typeof deps.onNotice === "function") deps.onNotice(message, isError);
    else notice(message, isError);
  };
  const resolveStorage = (): Storage | null => (typeof globalThis.sessionStorage !== "undefined" ? globalThis.sessionStorage : null);

  // 按 6072e9be6 恢复（LP-0018 / LP-0493）：旧位置 assets/harness/features/composer/drafts.js:483-517
  const persistQueuedEditDraftImpl = async (edit: any, remove = false) => {
    const scope = deps.getRecoveryScope();
    const deviceId = deps.getCurrentDeviceId();
    if (!scope || !deviceId || edit?.deviceId !== deviceId || threadEphemeralState(edit?.threadId) === true) return;
    if (remove) {
      await recoveryStore.remove(scope, "queue-edit", edit.editId);
    } else {
      const value = { ...sanitizeQueuedEdit(edit), recoveryScope: scope };
      await recoveryStore.put(scope, [{ kind: "queue-edit", id: edit.editId, value }]);
    }
  };

  return {
    failedInputRecoveries,
    readMarkRequests,
    getCurrentDeviceId: () => deps.getCurrentDeviceId(),
    getSelectedThreadId: () => deps.getSelectedThreadId(),
    getActiveSideView: deps.getActiveSideView,
    isParentThreadDeleted: deps.isParentThreadDeleted,
    returnToParentSession: deps.returnToParentSession,
    // 按 6072e9be6 恢复（LP-0018）：旧位置 assets/harness/features/composer/drafts.js:256
    deleteDraft: (threadId: string) => {
      void deps.composer.deleteDraft(threadId).catch((error: unknown) => {
        reportNotice(error instanceof Error ? error.message : "清理草稿失败。", true);
      });
    },
    clearFailedRecoveriesForThread: (threadId: string) => {
      void deps.composer.clearFailedRecoveriesForThread(threadId).catch((error: unknown) => {
        reportNotice(error instanceof Error ? error.message : "清理失败恢复记录失败。", true);
      });
    },
    getRecoveryScope: () => deps.getRecoveryScope(),
    // 按 6072e9be6 恢复（LP-0018）：旧位置 assets/harness/features/composer/drafts.js:375
    persistSmallInputRecoveries: () => {
      const serialized = JSON.stringify([...failedInputRecoveries.values()].filter((record: any) => record?.sessionRecovery));
      if (serialized.length > 256 * 1024) throw Object.assign(new Error("小文字恢复记录已达到会话存储上限。"), { name: "QuotaExceededError" });
      resolveStorage()?.setItem("elves-failed-inputs", serialized);
    },
    persistQueuedEditDraft: persistQueuedEditDraftImpl,
    // 按 6072e9be6 恢复（LP-0018 / LP-0493）：旧位置 assets/harness/features/composer/drafts.js:518-531
    persistQueuedEdits: (required = false, threadIdOverride: string | null = null) => {
      try {
        const storage = resolveStorage();
        if (!storage) {
          if (required) throw new Error("storage unavailable");
        } else if (queuedEdits.size) {
          storage.setItem("elves-queue-edits", JSON.stringify([...queuedEdits.values()].map(edit => sanitizeQueuedEdit(edit))));
        } else {
          storage.removeItem("elves-queue-edits");
        }
      } catch {
        if (required) throw new Error("无法保存队列编辑草稿，操作未提交。请允许此网页使用浏览器会话存储。");
        queuedEditPersistErrorSeq += 1;
        reportNotice("无法保存队列编辑草稿，请保持页面打开并完成发送。", true);
      }
      const targetId = threadIdOverride || deps.getSelectedThreadId() || readMainSessionState().selectedId;
      const currentDeviceId = deps.getCurrentDeviceId() || (typeof session !== "undefined" ? session?.device?.id : null);
      const targetEdit = targetId ? queuedEdits.get(targetId) : null;
      if (targetId && currentDeviceId && targetEdit?.deviceId === currentDeviceId) {
        void persistQueuedEditDraftImpl(targetEdit).catch(() => {});
      }
    },
    // 按 6072e9be6 恢复（LP-0018 / LP-0600）：统一复用 protocol/conversation/pending.ts 单源 persistGoalComposerRecoveries（含 pending 重叠过滤与 goalImageIndex 去重）。
    persistGoalComposerRecoveries: (required = false) =>
      persistGoalComposerRecoveriesSingleSource(required, {
        storage: resolveStorage(),
        onNotice: reportNotice,
      }),
    // 按 6072e9be6 恢复（LP-0018）：旧位置 assets/harness/features/composer/prompt-optimization-state.js:128
    cancelPromptOptimizationsForThread: (threadId: string, opts?: { readonly notifyServer?: boolean }) =>
      deps.composer.cancelPromptOptimizationsForThread(threadId, opts),
  };
}

export function applyThreadDeletion(id?: any, deviceId: any = deletionHostHooks.getCurrentDeviceId?.() ?? session?.device.id): any {
  const activeDeviceId = deletionHostHooks.getCurrentDeviceId?.() ?? session?.device?.id;
  transcriptCache.remove(deviceId, id);
  if (session?.device.id === deviceId) removeLiveThreadStore(privateInputScope(session), id);
  if (session?.device.id === deviceId) threadDisplays.delete(threadDisplayKey(id));
  if (readScope && session?.device.id === deviceId) {
    // 除移除 transcript/thread 外，同步校验并在 ("view", "last") 指向被删会话时一并清除，防止删后立即强杀导致下次冷启动误恢复已删会话。
    discardPersistentThreadDisplay(id);
  }
  const key: any = threadDeletionKey(id, deviceId),
    previous: any = threadDeletions.get(key);
  setThreadDeletion(key, { ...previous, deviceId, threadId: id, state: "deleted" });
  if (activeDeviceId !== deviceId) return;
  clearSentMessageDisplays(id);
  clearThreadInlineError(id);
  clearWaveWatermarksForThread(typeof id === "string" ? id : "");
  sessionMenu?.removeThread(id);
  if (typeof sessionTools !== "undefined") sessionTools?.removeThreadContext?.(id);
  const currentSelectedId = deletionHostHooks.getSelectedThreadId?.() ?? readMainSessionState().selectedId;
  if (currentSelectedId === id) {
    const protocolSide: any =
      typeof relatedSessionView !== "undefined" && relatedSessionView?.kind === "side" && relatedSessionView.threadId === id ? relatedSessionView : null;
    const hostSide: any = !protocolSide ? deletionHostHooks.getActiveSideView?.(id) : null;
    const activeSide: any = protocolSide || (hostSide?.kind === "side" && hostSide.threadId === id ? hostSide : null);
    const parentId: any = activeSide ? activeSide.openedFromThreadId || activeSide.parentThreadId || "" : "";
    const parentDeleted: boolean = parentId ? threadDeleted(parentId, deviceId) || deletionHostHooks.isParentThreadDeleted?.(parentId) === true : false;
    if (activeSide && parentId && !parentDeleted) {
      // 手机/Android 整页正在查看侧边时被关闭或单删：优先退回所属父会话并保留提示，绝不抢占跳进「新建会话」页。（LP-0018 按 6072e9be6 恢复）
      if (typeof relatedBackPending === "undefined" || !relatedBackPending) {
        stopGoalLiveTimerFor(getMainPaneRef("goalArea"));
        const isAgy: any = antigravityThreadId(id);
        notice(isAgy ? "此侧边会话已关闭或删除" : "此侧边会话已删除");
        if (typeof deletionHostHooks.returnToParentSession === "function") void deletionHostHooks.returnToParentSession(parentId);
        else void returnToParentSession();
      }
    } else {
      stopGoalLiveTimerFor(getMainPaneRef("goalArea"));
      showWelcome();
    }
  }
  // showWelcome 会先保存当前草稿；永久删除后再清理，避免把草稿重新留在内存。（LP-0018 按 6072e9be6 恢复）
  deleteDraft(id);
  const failedInputRecoveries = getFailedInputRecoveries();
  if (failedInputRecoveries) {
    for (const [recoveryId, record] of failedInputRecoveries) {
      if (record.deviceId !== deviceId || record.payload?.threadId !== id) continue;
      failedInputRecoveries.delete(recoveryId);
      if (getRecoveryScope() && !record.sessionRecovery)
        void recoveryStore.remove(getRecoveryScope(), "failed", recoveryId).catch((error: any) => notice(error.message, true));
    }
  }
  clearFailedRecoveriesForThread(id);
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
  getReadMarkRequests()?.delete(id);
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
  if (typeof location !== "undefined" && typeof history !== "undefined") {
    const hash = new URLSearchParams(location.hash.slice(1));
    if (hash.get("thread") === id) {
      hash.delete("thread");
      history.replaceState(null, "", `${location.pathname}${location.search}${hash.size ? `#${hash}` : ""}`);
    }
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
