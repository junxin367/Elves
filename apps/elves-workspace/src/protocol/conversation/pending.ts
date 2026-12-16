import { recoveryStorageMessage } from "../../../../../assets/harness/recovery-store.js";
import { applyQueuedSendResult, reloadThread, renderSidebar, scheduleMessages, selectThread, updateComposer } from "../core/actions";
import {
  dispatchToSubscribedPanes,
  getMainConversationPane,
  getSubscribedConversationPanes,
  reportPaneHandlerError,
  readMainSessionState,
} from "../core/pane-registry";
import { session } from "../core/state";
import { recoveryStore } from "../core/stores";
import { randomId } from "../core/util";
import { api, operationErrorState, receiptResultState } from "../api";
import { confirmPendingSend, pending, sendNotDelivered } from "./pending-state";
import { receiptById, reserveReceipt, retryReceipt } from "./receipt-registry";
import { beginReceiptActivity, captureReceiptOwner, receiptInView, receiptNotice, receiptSurface } from "./receipt-context";
import { savePending } from "./pending-store";
import { goalComposerAction, goalReceiptOutcome, goalSubmissionState } from "../goal/state";
import { editingMessage, noteLocalMessageEditFailed } from "../messages/message-edit";
import { clearSentMessageDisplays, confirmSendDisplay } from "../queue/sent-display";
import { pendingSteer, queuedEditActions, queuedEditById, setPendingSteer } from "../queue/state";
import { antigravityThreadId, claudeThreadId, privateInputScope, threadActionReadOnly } from "../session/capabilities";
import { clearThreadUnreadAfterSend } from "../sidebar/list-state";

let pendingHostHooks: any = { recoveryGeneration: 0, submittedDrafts: new Map<any, any>() };
export function registerPendingHostHooks(hooks: any = {}): void {
  pendingHostHooks = { ...pendingHostHooks, ...hooks };
}
const getRecoveryGeneration = () => pendingHostHooks.getRecoveryGeneration?.() ?? pendingHostHooks.recoveryGeneration ?? 0;
const setRecoveryScope = (...args: any[]) => pendingHostHooks.setRecoveryScope?.(...args);
const smallInputStorageRecord = (draft?: any) => pendingHostHooks.smallInputStorageRecord?.(draft) ?? draft;
const snapshotDraft = (draft?: any) => pendingHostHooks.snapshotDraft?.(draft) ?? draft;
const submittedDrafts: any = pendingHostHooks.submittedDrafts;
const clearSubmittedDraft = (...args: any[]) => pendingHostHooks.clearSubmittedDraft?.(...args);
const recoverFailedInput = (...args: any[]) => pendingHostHooks.recoverFailedInput?.(...args) ?? Promise.resolve();
const restorePrivateInputs = (...args: any[]) => pendingHostHooks.restorePrivateInputs?.(...args) ?? Promise.resolve();
const openForkResult = (...args: any[]) => pendingHostHooks.openForkResult?.(...args);
const validForkResult = (result?: any, threadId?: any) => pendingHostHooks.validForkResult?.(result, threadId) ?? Boolean(result?.thread?.id || result?.id);
const selectCreatedThread = (...args: any[]) => pendingHostHooks.selectCreatedThread?.(...args);
const applyScheduledMessageWithdrawal = (...args: any[]) => pendingHostHooks.applyScheduledMessageWithdrawal?.(...args);
const reloadScheduledMessages = (...args: any[]) => pendingHostHooks.reloadScheduledMessages?.(...args) ?? Promise.resolve();
const applyGoalComposerReceipt = (...args: any[]) => pendingHostHooks.applyGoalComposerReceipt?.(...args);
const updateGoalComposerPending = (...args: any[]) => pendingHostHooks.updateGoalComposerPending?.(...args);
const applyAcceptedMessageEdit = (...args: any[]) => pendingHostHooks.applyAcceptedMessageEdit?.(...args);
const applyAgyOnboardingFailure = (...args: any[]) => pendingHostHooks.applyAgyOnboardingFailure?.(...args);
const cancelMessageEdit = (...args: any[]) => pendingHostHooks.cancelMessageEdit?.(...args);
const applyQueueReorderResult = (...args: any[]) => pendingHostHooks.applyQueueReorderResult?.(...args);
const confirmQueuedSteerDisplay = (...args: any[]) => pendingHostHooks.confirmQueuedSteerDisplay?.(...args);
const reloadQueue = (...args: any[]) => pendingHostHooks.reloadQueue?.(...args) ?? Promise.resolve();
const checkQueuedMessageEdit = (...args: any[]) => pendingHostHooks.checkQueuedMessageEdit?.(...args);
const applyWithdrawnQueuedMessageDraft = (...args: any[]) => pendingHostHooks.applyWithdrawnQueuedMessageDraft?.(...args);
const completeQueuedEditAction = (...args: any[]) => pendingHostHooks.completeQueuedEditAction?.(...args);
const finishQueuedMessageEdit = (...args: any[]) => pendingHostHooks.finishQueuedMessageEdit?.(...args);

function clearSettledUnread(threadId?: any, scope?: any): any {
  if (!threadId) return;
  clearThreadUnreadAfterSend(threadId, {
    scope,
    pane: getMainConversationPane(),
    onChanged: renderSidebar,
  });
}

function retainsInlineAgyOnboardingEdit(action?: any, payload?: any, errorCode?: any): any {
  return (
    action === "editMessage" &&
    errorCode === "agyOnboardingRequired" &&
    Boolean(payload?.threadId) &&
    editingMessage?.threadId === payload.threadId &&
    (!payload.turnId || editingMessage.turnId === payload.turnId) &&
    (!payload.messageId || editingMessage.messageId === payload.messageId) &&
    (!payload.clientUserMessageId || !editingMessage.clientUserMessageId || editingMessage.clientUserMessageId === payload.clientUserMessageId)
  );
}

async function dispatchReceiptEvent(threadId?: any, receiptEvent?: any): Promise<any> {
  const targetId: any = typeof threadId === "string" && threadId ? threadId : null;
  if (!targetId) return;
  const eventName = `receipt.${receiptEvent?.kind || "resolved"}`;
  const asyncTasks: any = [];
  dispatchToSubscribedPanes(
    targetId,
    (pane: any) => {
      const result: any = pane.handleReceiptResult?.(receiptEvent);
      if (result && typeof result.then === "function") {
        asyncTasks.push(
          Promise.resolve(result).catch((error: any) => {
            reportPaneHandlerError(eventName, pane, error, { async: true });
          }),
        );
      }
    },
    { includeMain: true, eventName },
  );
  if (asyncTasks.length) await Promise.all(asyncTasks);
}

export async function mutate(
  action?: any,
  payload?: any,
  { reliable = false, receiptId = null, recoveryData = null, recoveryDraft = null, timing = null }: any = {},
): Promise<any> {
  if (payload?.threadId && threadActionReadOnly(action, payload.threadId))
    throw Object.assign(new Error("此会话仅供查看，不能提交操作。"), { code: 403, notSubmitted: true });
  const queueAction: any = ["steerQueued", "removeQueued", "pauseQueued", "resumeQueued"].includes(action);
  const trackedOperation: any =
    queueAction || ["deleteThread", "createSideThread", "closeSideThread", "forkThread", "stopBackgroundTask", "withdrawScheduledMessage"].includes(action);
  const version: any = readMainSessionState().selectionVersion;
  const createOriginOwner: any = action === "create" ? captureReceiptOwner(payload) : null;
  const deviceId: any = session?.device.id,
    generation: any = getRecoveryGeneration();
  const operationScope: any = privateInputScope(session);
  const currentAuthorization = () => generation === getRecoveryGeneration() && deviceId === session?.device.id && operationScope === privateInputScope(session);
  const id: any = receiptId || randomId();
  const timingNow = () => timing?.now?.() ?? globalThis.performance?.now?.() ?? Date.now();
  timing?.setContext?.({ requestId: id });
  const goalAction: any = goalComposerAction(action, payload);
  if (reliable) {
    const persistStartedAt: any = timingNow();
    const release: any = reserveReceipt(payload);
    if (!release)
      throw Object.assign(new Error(queueAction ? "队列操作仍待确认，请先查询原回执，不要重复提交。" : "此会话还有待确认的操作，请勿重复提交。"), {
        notSubmitted: true,
      });
    try {
      const paneBindingTokens: any = payload?.threadId
        ? Object.fromEntries(
            getSubscribedConversationPanes(payload.threadId, { includeMain: true })
              .filter((pane: any) => pane?.id && pane.state?.bindingToken)
              .map((pane: any) => [pane.id, pane.state.bindingToken]),
          )
        : null;
      const record: any = {
        id,
        action,
        payload,
        deviceId: session.device.id,
        selectionToken: readMainSessionState().selectionToken,
        ...(paneBindingTokens && Object.keys(paneBindingTokens).length ? { paneBindingTokens } : {}),
        operationScope,
        receiptSurface,
        time: Date.now(),
        // AGY 普通消息受理期间只复用发送按钮，不把“等待开始/响应”做成回执提示；传输或送达未知另行处理。
        ...(!goalAction && ((action === "send" && antigravityThreadId(payload.threadId)) || (action === "create" && payload.backend === "antigravity"))
          ? { agySending: true }
          : {}),
        ...(["send", "create", "setGoal", "editMessage", "withdrawScheduledMessage"].includes(action) ||
        (action === "removeQueued" && payload?.returnDraft === true && recoveryDraft)
          ? {
              // 历史回退事件会重新加载正文；先保存编辑文字与引用，失败或刷新后不能随旧消息节点一起丢失。
              // 排队取回（removeQueued + returnDraft）同步保存本地兜底草稿，兼容连接旧版服务端时断网恢复不丢稿。
              draft:
                action === "editMessage"
                  ? {
                      text: payload.prompt,
                      skills: [],
                      attachments: [],
                      quotes: Array.isArray(payload.quotes) ? payload.quotes.map((entry: any) => ({ ...entry })) : [],
                      goalMode: null,
                    }
                  : (action === "withdrawScheduledMessage" || action === "removeQueued") && recoveryDraft
                    ? recoveryDraft
                    : submittedDrafts.get(payload) || snapshotDraft(),
              ...(goalAction && (!payload?.threadId || readMainSessionState().selectedId === payload.threadId)
                ? { goalReadVersion: readMainSessionState().goalVersion }
                : {}),
              ...(action === "withdrawScheduledMessage" ? { scheduledMessageData: recoveryData } : {}),
            }
          : {}),
      };
      if (record.draft) {
        const currentScope: any = privateInputScope(session);
        try {
          await recoveryStore.activate(currentScope, { replace: false });
          if (generation !== getRecoveryGeneration() || deviceId !== session?.device.id) throw new Error("设备授权已更换，操作未提交。");
          setRecoveryScope(currentScope);
          record.recoveryScope = currentScope;
          await recoveryStore.put(currentScope, [
            { kind: "pending", id, value: record },
            { kind: "active", id, value: { id } },
          ]);
          record.recoveryRef = id;
        } catch (error: any) {
          if (generation !== getRecoveryGeneration() || deviceId !== session?.device.id || error.name === "RecoveryAuthorizationError") throw error;
          record.recoveryScope = currentScope;
          // 撤回会移除服务端定时任务，完整原输入必须先可靠保存，不能降级为只保留本页。
          if (action === "withdrawScheduledMessage" || !smallInputStorageRecord(record)) throw error;
          // 大小受控的记录仍可使用会话存储回执；大图片必须先可靠存入 IndexedDB。
          receiptNotice(record, "浏览器本地草稿存储不可用；本次回执将保存在会话存储，未发送草稿仅保留在本页。", true);
        }
        if (generation !== getRecoveryGeneration() || deviceId !== session?.device.id) throw new Error("设备授权已更换，操作未提交。");
      }
      savePending(record);
    } catch (error: any) {
      error.message = recoveryStorageMessage(error, true);
      error.notSubmitted = true;
      if (goalAction)
        Object.assign(error, {
          notSubmitted: true,
          goalReceipt: {
            state: "failed",
            result: { ok: false, message: error.message, code: "receipt-storage-unavailable" },
          },
        });
      throw error;
    } finally {
      timing?.markStage?.("receiptPersistMs", timingNow() - persistStartedAt);
      release();
    }
  }
  const own = () => (reliable && currentAuthorization() ? receiptById(id) : null);
  const ownsPending = () => !!own();
  let result: any;
  const posting: any = own();
  if (posting) postingReceipts.add(posting);
  const requestStartedAt: any = timingNow();
  try {
    result = await api(`/api/action/${action}`, payload, id);
  } catch (error: any) {
    if (!currentAuthorization()) throw error;
    const backendAuth = (source: any) => (source?.backendAuthRequired === true || source?.code === 424 ? { backendAuthRequired: true } : {});
    const failureState: any = operationErrorState(error);
    if (error.notSubmitted && failureState === "failed") {
      if (goalAction)
        Object.assign(error, {
          receiptId: id,
          goalReceipt: {
            state: "failed",
            result: {
              ok: false,
              notSent: true,
              message: error.message,
              ...(error.code ? { code: error.code } : {}),
              ...backendAuth(error),
            },
          },
        });
      if (ownsPending()) {
        await settleFailedPendingReceipt(own(), {
          own,
          action,
          payload,
          feedbackResult: {
            ok: false,
            notSent: true,
            message: error.message,
            code: error.code,
            ...backendAuth(error),
          },
          errorCode: error?.errorCode,
        });
      }
      throw error;
    }
    if (goalAction && ownsPending()) {
      const receipt: any = {
        state: failureState,
        result: { ok: false, message: error.message, code: error.code, ...backendAuth(error), outcomeUnknown: failureState === "unknown" },
      };
      Object.assign(error, {
        goalReceipt: receipt,
        receiptId: id,
        result: receipt.result,
        ...backendAuth(error),
        outcomeUnknown: failureState === "unknown",
      });
      updateGoalComposerPending({ ...own(), result: receipt.result, receiptState: receipt.state });
      throw error;
    }
    if (trackedOperation) {
      Object.assign(error, { receiptId: id, operationState: failureState, outcomeUnknown: failureState === "unknown" });
    }
    if (reliable) {
      if (failureState === "failed" && ownsPending()) {
        await settleFailedPendingReceipt(own(), {
          own,
          action,
          payload,
          feedbackResult: {
            ok: false,
            message: error.message,
            code: error.code,
            ...backendAuth(error),
          },
          errorCode: error?.errorCode,
        });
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
  if (
    ["deleteThread", "withdrawScheduledMessage"].includes(action) &&
    (result?.requestId !== id || !["pending", "unknown", "failed", "completed"].includes(result?.state))
  ) {
    if (action === "withdrawScheduledMessage" && ownsPending()) {
      markReceiptFeedback(own(), "unknown");
      retryReceipt(own(), 5000, resolvePending);
    }
    throw Object.assign(
      new Error(
        action === "withdrawScheduledMessage"
          ? "撤回回执不完整或与原请求不匹配，请核对原回执，勿重复取回。"
          : "删除回执不完整或与原请求不匹配，请核对原回执，勿重复删除。",
      ),
      { receiptId: id, operationState: "unknown", outcomeUnknown: true },
    );
  }
  if (goalAction) {
    const data: any = result.result || {};
    const goalSubmission: any = goalSubmissionState(data.goalSubmission, action);
    if (ownsPending())
      updateGoalComposerPending({
        ...own(),
        result: data,
        receiptState: goalReceiptOutcome(result, action) === "unknown" ? "unknown" : result.state,
        ...(goalSubmission ? { goalSubmission } : {}),
      });
    if (goalReceiptOutcome(result, action) === "succeeded") return data;
    throw Object.assign(new Error(data.message || (result.state === "pending" ? "目标提交仍在处理，请稍后查回执" : "目标未确认完成，草稿与回执已保留")), {
      goalReceipt: result,
      receiptId: id,
      result: data,
      goalSubmission,
      code: data.code,
      ...(data.backendAuthRequired === true || data.code === 424 ? { backendAuthRequired: true } : {}),
      outcomeUnknown: ["pending", "unknown"].includes(goalReceiptOutcome(result, action)),
    });
  }
  if (result.state === "pending") {
    markReceiptFeedback(own(), "pending");
    const confirmed: any =
      (action === "send" || action === "editMessage") && ownsPending() ? await confirmPendingSend(own(), result.result).catch(() => null) : null;
    if (confirmed && ownsPending()) result = { state: confirmed.ok === false ? "failed" : "completed", result: confirmed };
    else {
      if (ownsPending()) void resolvePending(own());
      throw Object.assign(new Error("操作仍在处理，请稍后查看会话或回执"), {
        deliveryPending: action === "send",
        pendingFeedback: ownsPending(),
        ...(trackedOperation ? { receiptId: id, operationState: "pending", outcomeUnknown: true } : {}),
        ...(["approve", "answer"].includes(action) ? { approvalState: "pending" } : {}),
      });
    }
  }
  if (result.state === "unknown") {
    if (own()?.agySending) own().agySending = false;
    const confirmed: any =
      (action === "send" || action === "editMessage") && ownsPending() ? await confirmPendingSend(own(), result.result).catch(() => null) : null;
    if (confirmed && ownsPending()) result = { state: confirmed.ok === false ? "failed" : "completed", result: confirmed };
    else {
      markReceiptFeedback(own(), "checking");
      if (ownsPending()) void resolvePending(own());
      throw Object.assign(new Error(result.result?.message || "送达状态未知，请在会话中确认，勿重复发送"), {
        pendingFeedback: ownsPending(),
        ...(trackedOperation ? { receiptId: id, operationState: "unknown", outcomeUnknown: true, terminalUnknown: true } : {}),
        ...(["approve", "answer"].includes(action) ? { approvalState: "unknown" } : {}),
        deliveryPending: action === "send" && typeof (result.result?.clientUserMessageId ?? payload.clientUserMessageId) === "string",
      });
    }
  }
  if (action === "forkThread" && result.state === "completed" && !validForkResult(result.result, payload.threadId)) {
    markReceiptFeedback(own(), "unknown");
    if (ownsPending()) void resolvePending(own());
    throw Object.assign(new Error("分支回执不完整或身份不匹配，请核对原请求，不要重复创建"), { receiptId: id, outcomeUnknown: true });
  }
  if (action === "withdrawScheduledMessage" && result.state === "completed" && ownsPending()) {
    try {
      await applyScheduledMessageWithdrawal(own(), result.result);
    } catch (error: any) {
      markReceiptFeedback(own(), "checking");
      retryReceipt(own(), 5000, resolvePending);
      throw Object.assign(error, { receiptId: id, operationState: "unknown", outcomeUnknown: true });
    }
  }
  if (result.state === "failed") {
    if (ownsPending()) {
      await settleFailedPendingReceipt(own(), {
        own,
        action,
        payload,
        feedbackResult: result.result,
        errorCode: result.result?.errorCode,
      });
    }
  } else if (ownsPending()) {
    savePending(null, own());
  }
  if (result.state === "failed") {
    // 切走再切回原新建页时 selectionVersion 会递增；改为按归属键 receiptInView 判定是否仍在原新建页，
    // 避免已建出 threadId 时因旧版本号跳过切入而滞留空白新建页。
    const stillOnCreateOrigin: any = createOriginOwner ? receiptInView(createOriginOwner) : readMainSessionState().selectionVersion === version;
    if (action === "create" && result.result?.threadId && readMainSessionState().creating && stillOnCreateOrigin) {
      await selectCreatedThread(result.result.threadId);
    }
    throw Object.assign(new Error(result.result?.message || "原生操作未完成"), {
      result: result.result,
      goalSubmission: result.result?.goalSubmission,
      code: result.result?.code,
      receiptId: id,
      operationState: "failed",
      ...(typeof result.result?.errorCode === "string" ? { errorCode: result.result.errorCode } : {}),
      ...(typeof result.result?.onboardingCommand === "string" ? { onboardingCommand: result.result.onboardingCommand } : {}),
      ...(typeof result.result?.instanceLabel === "string" ? { instanceLabel: result.result.instanceLabel } : {}),
      ...(result.result?.notSent === true ? { notSent: true } : {}),
      ...(result.result?.backendAuthRequired === true || result.result?.code === 424 ? { backendAuthRequired: true } : {}),
      ...(["approve", "answer"].includes(action) ? { approvalState: "failed" } : {}),
    });
  }
  return result.result;
}
const postingReceipts = new WeakSet<any>();
// 失败回执统一收口：先标记失败反馈，按需恢复失败草稿，并在 await 后以严格引用恒等 own() === record 守卫清除 pending；
// 恢复失败时弹回执提示并预约 5 秒后重试，返回草稿是否已完成恢复。
export async function settleFailedPendingReceipt(record?: any, { own, action, payload, feedbackResult, errorCode = null }: any = {}): Promise<any> {
  if (!record) return false;
  markReceiptFeedback(record, "failed", feedbackResult);
  try {
    if (!retainsInlineAgyOnboardingEdit(action, payload, errorCode)) {
      await recoverFailedInput(record);
    }
    if (own?.() === record) savePending(null, record);
    return true;
  } catch (restoreError: any) {
    receiptNotice(record, restoreError.message, true);
    retryReceipt(record, 5000, resolvePending);
    return false;
  }
}
function markReceiptFeedback(record?: any, state?: any, result?: any): any {
  if (!record || receiptById(record.id) !== record || (record.receiptState === state && !record.receiptMissing)) return;
  if (record.receiptState === "failed" && state !== "failed") return;
  // 只记同一请求的实际查询/派发结果。保持对象身份，以免打断正在按此记录只读核对的任务。
  record.receiptState = state;
  if (state === "failed") record.result = result;
  delete record.receiptMissing;
  try {
    savePending(record);
  } catch {
    receiptNotice(record, "未能更新本地回执状态，原请求仍保留，请保持页面打开。", true);
  }
}
export async function resolvePending(current: any = pending, nativeEvidence: any = false): Promise<any> {
  if (!current || !session) return;
  if (!nativeEvidence && checkingReceipts.has(current)) return checkingReceipts.get(current);
  const check: any = checkOriginalReceipt(current);
  checkingReceipts.set(current, check);
  try {
    await check;
  } finally {
    if (checkingReceipts.get(current) === check) checkingReceipts.delete(current);
  }
}
const checkingReceipts = new WeakMap<any, any>();
async function checkOriginalReceipt(current?: any): Promise<any> {
  const notice = (message: any, error: any = false) => receiptNotice(current, message, error);
  if ((current.operationScope || current.recoveryScope) && (current.operationScope || current.recoveryScope) !== privateInputScope(session)) return;
  if (current.recoveryUnavailable) {
    try {
      await restorePrivateInputs(session);
    } catch (error: any) {
      notice(recoveryStorageMessage(error), true);
      return;
    }
    const restored: any = receiptById(current.id);
    if (!restored || restored === current || restored.recoveryUnavailable) {
      notice("本地恢复记录仍不可读取，原请求标识已保留，请先核对本机会话。", true);
      return;
    }
    return resolvePending(restored);
  }
  const deviceId: any = session.device.id;
  const queueAction: any = ["steerQueued", "removeQueued", "pauseQueued", "resumeQueued"].includes(current.action);
  const operationScope: any = privateInputScope(session),
    generation: any = getRecoveryGeneration();
  const targetThreadId: any = current.payload?.threadId || null;
  const paneQueueReadMeta = new Map<any, any>();
  if (targetThreadId) {
    for (const pane of getSubscribedConversationPanes(targetThreadId, { includeMain: true })) {
      if (pane?.state) {
        paneQueueReadMeta.set(pane, {
          version: pane.state.queueVersion ?? 0,
          token: pane.state.bindingToken || "",
        });
      }
    }
  }
  const queueReadVersion: any = readMainSessionState().queueVersion;
  const onRefreshError = (error: any) => {
    if (deviceId === session?.device.id && generation === getRecoveryGeneration() && operationScope === privateInputScope(session)) notice(error.message, true);
  };
  if (current.invalid || (current.deviceId && current.deviceId !== deviceId)) {
    notice("回执记录损坏或属于旧设备授权。请先检查原生会话，再人工解除锁定；不会自动重发。", true);
    updateComposer();
    return;
  }
  const stillCurrent = () =>
    receiptById(current.id) === current &&
    session?.device.id === deviceId &&
    generation === getRecoveryGeneration() &&
    operationScope === privateInputScope(session);
  if (!stillCurrent()) return;
  const retry = (delay: any) => retryReceipt(current, delay, resolvePending);
  try {
    // 已有明确失败结果时，只重试本地输入恢复。存储/读取失败不能把失败重新解释为“送达未知”。
    let receipt: any = current.receiptState === "failed" ? { state: "failed", result: current.result } : await api(`/api/receipts/${current.id}`);
    if (!stillCurrent()) return;
    receipt = { ...receipt, state: receiptResultState(receipt) };
    if (typeof current.agySending === "boolean") current.agySending = receipt.state === "pending";
    if (goalComposerAction(current.action, current.payload)) {
      const outcome: any = await applyGoalComposerReceipt(current, receipt, { allowSelection: true });
      if (outcome === "pending" && receiptById(current.id)) retry(2000);
      return;
    }
    if ((current.action === "send" || current.action === "editMessage") && ["pending", "unknown"].includes(receipt.state)) {
      const confirmed: any = await confirmPendingSend(current, receipt.result);
      if (!stillCurrent()) return;
      if (confirmed) receipt = { state: confirmed.ok === false ? "failed" : "completed", result: confirmed };
      else if (receipt.state === "unknown") {
        // 服务端已按原生证据结案为“没有送达”：与明确失败同样处理，恢复输入并解除锁定，不重发。
        const abandoned: any = await sendNotDelivered(current).catch(() => false);
        if (!stillCurrent()) return;
        if (abandoned)
          receipt = {
            state: "failed",
            result: { ok: false, notSent: true, code: "not-delivered", message: "消息没有送达，内容已保留，可以恢复后重新发送。" },
          };
        else {
          markReceiptFeedback(current, "unknown");
          if (typeof (receipt.result?.clientUserMessageId ?? current.payload?.clientUserMessageId) === "string") retry(5000);
          else notice("回执缺少客户端消息标识，无法自动核对。请在会话中确认后再解除锁定。", true);
          updateComposer();
          return;
        }
      }
    }
    if (receipt.state === "pending") {
      markReceiptFeedback(current, "pending");
      retry(2000);
      if (pending === current) updateComposer();
      return;
    }
    if (receipt.state === "unknown") {
      markReceiptFeedback(current, "unknown");
      if (queuedEditActions.has(current.action)) {
        if (session.capabilities?.queueEditRecovery === true) {
          const state: any = await checkQueuedMessageEdit(current.payload.threadId, current.payload.editId);
          if (stillCurrent() && state?.operationPending) retry(2000);
        } else notice("队列编辑结果尚未确认，请更新远程服务后核对；不会重复保存或恢复消息。", true);
      } else if (queueAction || current.action === "withdrawScheduledMessage" || (current.action === "create" && typeof current.agySending === "boolean"))
        retry(5000);
      updateComposer();
      return;
    }
    let editFailedAfterRevert: any = false;
    let handledAgyOnboardingInline: any = false;
    if (receipt.state === "failed") {
      markReceiptFeedback(current, "failed", receipt.result);
      if (current.action === "editMessage") {
        const revertRecorded: any = noteLocalMessageEditFailed(current.payload?.threadId, current.payload?.clientUserMessageId);
        if (
          revertRecorded ||
          (editingMessage?.threadId === current.payload?.threadId && editingMessage.reverted === true) ||
          /历史已回退/.test(String(receipt.result?.message || ""))
        ) {
          current._editRevertedBeforeFail = true;
        }
        editFailedAfterRevert = current._editRevertedBeforeFail === true;
        if (!editFailedAfterRevert && retainsInlineAgyOnboardingEdit(current.action, current.payload, receipt.result?.errorCode)) {
          // 断线转入待核对回执后确认因首次 CLI 引导失败且原行内编辑器仍在：
          // 先保留原编辑框且不写入冗余失败恢复横幅，待下方 `savePending(null, current)` 清除 `pending` 后
          // 再调用 `applyAgyOnboardingFailure` 当场挂载引导区并解锁编辑器。
          handledAgyOnboardingInline = true;
        } else if (editingMessage?.threadId === current.payload?.threadId) {
          cancelMessageEdit({ focus: false });
        }
      }
      if (!handledAgyOnboardingInline) {
        try {
          await recoverFailedInput(current);
        } catch (error: any) {
          notice(error.message || "输入恢复失败，原请求回执已保留，请勿重新发送。", true);
          retry(5000);
          updateComposer();
          return;
        }
      }
    }
    if (!stillCurrent()) return;
    if (queueAction && receipt.state === "completed") {
      const sameThread = receipt.result?.threadId === current.payload.threadId;
      const sameMessage = receipt.result?.messageId === current.payload.messageId;
      // 兼容升级前已落盘的无 messageId 非引导回执：仅在会话一致且包含合法队列快照时放行；
      // 新版三端后端均已返回 messageId，存在时必须严格匹配，steerQueued 始终严格校验 messageId。
      const legacySnapshotCompatible: any =
        current.action !== "steerQueued" && receipt.result?.messageId === undefined && Array.isArray(receipt.result?.queuedMessages);
      if (!sameThread || (!sameMessage && !legacySnapshotCompatible)) {
        markReceiptFeedback(current, "unknown");
        notice("队列操作回执的会话或消息不匹配，原请求标识已保留，请继续核对原回执。", true);
        updateComposer();
        return;
      }
    }
    if (current.action === "forkThread") {
      if (receipt.state === "completed" && !validForkResult(receipt.result, current.payload.threadId)) {
        markReceiptFeedback(current, "unknown");
        notice("分支回执身份不匹配，原请求已保留，不会重复创建", true);
        updateComposer();
        return;
      }
      savePending(null, current);
      if (receipt.state === "completed") await openForkResult(current, receipt.result);
      else notice(receipt.result?.message || "分支未创建", true);
      updateComposer();
      return;
    }
    if (current.action === "withdrawScheduledMessage") {
      if (receipt.state === "completed") await applyScheduledMessageWithdrawal(current, receipt.result, { interactive: false });
      if (!stillCurrent()) return;
      savePending(null, current);
      if (receipt.state === "failed") notice(receipt.result?.message || "定时消息未撤回", true);
      void reloadScheduledMessages(current.payload.threadId);
      updateComposer();
      return;
    }
    savePending(null, current);
    if (handledAgyOnboardingInline) {
      applyAgyOnboardingFailure(current.payload.threadId, receipt.result);
    }
    if (queueAction) {
      const id: any = current.payload.threadId;
      if (receipt.state === "completed") {
        if (current.action === "steerQueued") confirmQueuedSteerDisplay(id, current.payload.messageId, receipt.result);
        if (current.action === "removeQueued" && current.payload?.returnDraft === true) {
          applyWithdrawnQueuedMessageDraft(
            id,
            { ...receipt.result, messageId: current.payload.messageId },
            {
              fallbackDraft: current.draft || null,
              interactive: false,
            },
          );
        }
        await dispatchReceiptEvent(id, {
          kind: "queue_completed",
          action: current.action,
          payload: current.payload,
          result: receipt.result,
          paneQueueReadMeta,
          submitSelectionToken: current.selectionToken || null,
          submitBindingTokens: current.paneBindingTokens || null,
          confirmSendDisplay: confirmSendDisplay,
          onRefreshError,
        });
      } else {
        notice(receipt.result?.message || "队列操作未完成，请核对原消息", true);
        // 暂停/恢复回执核对明确失败（如 409 项已升级为系统暂停或已离队）时同步刷新队列，避免滞留过期手动暂停按钮。
        await dispatchReceiptEvent(id, {
          kind: "queue_failed",
          action: current.action,
          payload: current.payload,
          result: receipt.result,
          paneQueueReadMeta,
          onRefreshError,
        });
      }
      updateComposer();
      return;
    }
    if (current.action === "reorderQueued") {
      if (receipt.state === "completed") {
        applyQueueReorderResult(
          current.payload.threadId,
          receipt.result,
          current.selectionToken === readMainSessionState().selectionToken ? queueReadVersion : -1,
        );
      } else {
        const subscribed: any = getSubscribedConversationPanes(current.payload.threadId, { includeMain: true });
        if (subscribed.length) {
          for (const targetPane of subscribed) void reloadQueue(targetPane).catch((error: any) => notice(error.message, true));
        } else if (readMainSessionState().selectedId === current.payload.threadId) {
          void reloadQueue().catch((error: any) => notice(error.message, true));
        }
        notice(receipt.result?.message || "队列排序未完成，请重新核对顺序", true);
      }
      updateComposer();
      return;
    }
    if (queuedEditActions.has(current.action)) {
      if (receipt.state === "completed") {
        completeQueuedEditAction(
          current.action,
          current.payload,
          receipt.result,
          current.selectionToken === readMainSessionState().selectionToken ? queueReadVersion : -1,
        );
        // 结果已反映在队列或编辑器里，自动恢复不额外发“回执已确认”通知。
      } else {
        if (current.action === "beginQueuedEdit") {
          // 严格按 editId 精确匹配；若目标编辑已不在栈中绝不回退误杀同会话另一条正在编辑的消息。
          const target: any = queuedEditById(current.payload.threadId, current.payload.editId);
          if (target) finishQueuedMessageEdit(target);
        }
        notice(receipt.result?.message || "队列编辑操作未完成，草稿已保留", true);
      }
      updateComposer();
      return;
    }
    const queued: any =
      receipt.state === "completed" &&
      current.action === "send" &&
      applyQueuedSendResult(
        current.payload.threadId,
        receipt.result,
        current.selectionToken === readMainSessionState().selectionToken ? queueReadVersion : -1,
        current.payload,
      );
    let editHandoff: any = null;
    if (receipt.state === "completed") {
      if (["send", "editMessage", "steerQueued", "setGoal", "retryTurn"].includes(current.action)) {
        clearSettledUnread(current.payload?.threadId, operationScope);
      }
      if (current.action === "editMessage") {
        // 用户要求（2026-12-03）：回执核对确认编辑送达后同样执行原位原子接替，不走 selectThread(force: true) 清屏。
        editHandoff = applyAcceptedMessageEdit({
          threadId: current.payload.threadId,
          turnId: current.payload.turnId,
          messageId: current.payload.messageId,
          prompt: current.payload.prompt,
          quotes: current.payload.quotes ?? current.draft?.quotes ?? null,
          clientUserMessageId: current.payload.clientUserMessageId ?? current.confirmationClientUserMessageId,
          result: receipt.result,
        });
      } else {
        // 按当前视图归属（receiptInView）判定是否清空主面板输入框与新建自动跳转，
        // 使发送中切去其他会话再切回原会话/原新建页等待慢回执结案时，仍能正确清空已发草稿并自动进入新会话。
        const ownsCurrentView: any = receiptInView(current);
        clearSubmittedDraft(current.payload, ownsCurrentView);
      }
    } else if (!handledAgyOnboardingInline) {
      notice(receipt.result?.message || "上一条消息未发送", true);
    }
    const createdThreadId: any = receipt.result?.threadId || receipt.result?.conversationId || null;
    // 在途查询回执期间若用户切走又切回原新建页，bindingEpoch/selectionVersion 已自增；
    // 只要 receiptInView(current) 确认当前仍处于原新建目标，即应照常自动切入已创建会话，避免清完草稿后滞留空白新建页。
    const stillOnCreatedOrigin: any = receiptInView(current);
    if (current.action === "create" && createdThreadId && readMainSessionState().creating && stillOnCreatedOrigin) {
      // 慢回执新建完成切入会话时同样衔接“同步中…”，并支持实时回复/执行到达后提前释放。
      const finishSync: any = (() => {
        const syncSubmission: any = {
          payload: { threadId: createdThreadId },
          phase: "syncing",
          threadId: createdThreadId,
          turnId: receipt.result?.turnId || null,
          clientUserMessageId: current.payload?.clientUserMessageId || null,
          sendDisplay: null,
          release: null,
        };
        const finish: any = beginReceiptActivity(syncSubmission.payload, "send", syncSubmission);
        syncSubmission.release = finish;
        return finish;
      })();
      try {
        await selectCreatedThread(createdThreadId);
      } finally {
        finishSync?.();
        if (readMainSessionState().selectedId === createdThreadId) {
          scheduleMessages();
        }
      }
    } else if (current.payload?.threadId) {
      await dispatchReceiptEvent(current.payload.threadId, {
        kind: "send_settled",
        action: current.action,
        completed: receipt.state === "completed",
        queued,
        payload: current.payload,
        result: receipt.result,
        editHandoff,
        editFailedAfterRevert,
        confirmSendDisplay: confirmSendDisplay,
      });
    }
    updateComposer();
  } catch (error: any) {
    if (!stillCurrent()) return;
    // 建立写请求和只读恢复可能并行。POST 尚未返回时，读不到回执不能凭空制造“送达未知”。
    if (postingReceipts.has(current)) {
      retry(2000);
      return;
    }
    if (!current.receiptMissing) markReceiptFeedback(current, "unknown");
    if (current.agySending) {
      current.agySending = false;
      updateComposer();
    }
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
        if (current.action === "steerQueued" && (claudeThreadId(current.payload.threadId) || antigravityThreadId(current.payload.threadId))) {
          const queue: any = await api("/api/read/queue", { threadId: current.payload.threadId }).catch(() => null);
          if (!stillCurrent()) return;
          if (
            queue?.threadId === current.payload.threadId &&
            Array.isArray(queue.queuedMessages) &&
            !queue.queuedMessages.some((message: any) => message.id === current.payload.messageId)
          ) {
            const history: any = await api("/api/read/history", { threadId: current.payload.threadId }).catch(() => null);
            if (!stillCurrent()) return;
            const received: any =
              history?.threadId === current.payload.threadId &&
              Array.isArray(history.data) &&
              history.data.some((turn: any) =>
                turn.items?.some((item: any) => item.type === "userMessage" && item.clientId === current.payload.messageId && !item.remotePendingInput),
              );
            if (received) {
              savePending(null, current);
              confirmQueuedSteerDisplay(current.payload.threadId, current.payload.messageId, {
                ok: true,
                threadId: current.payload.threadId,
                messageId: current.payload.messageId,
              });
              if (pendingSteer?.threadId === current.payload.threadId && pendingSteer.messageId === current.payload.messageId) setPendingSteer(null);
              await dispatchReceiptEvent(current.payload.threadId, {
                kind: "steer_404_confirmed",
                action: current.action,
                payload: current.payload,
                result: queue,
                paneQueueReadMeta,
                submitSelectionToken: current.selectionToken || null,
                submitBindingTokens: current.paneBindingTokens || null,
              });
              updateComposer();
              return;
            }
          }
        }
        // 未确认的原请求继续保留为页面内提示，避免每次恢复连接都弹同一条红色错误。
        if (!current.receiptMissing) savePending({ ...current, receiptMissing: true });
        updateComposer();
        return;
      }
      if (current.action === "withdrawScheduledMessage") {
        // 定时消息撤回回执 404 无法证明原撤回是否已完成，标记 receiptMissing 以开放横幅“已人工确认”解锁入口。
        if (!current.receiptMissing) savePending({ ...current, receiptMissing: true });
        updateComposer();
        return;
      }
      if (queuedEditActions.has(current.action) && session.capabilities?.queueEditRecovery === true)
        await checkQueuedMessageEdit(current.payload.threadId, current.payload.editId);
      else if (["send", "editMessage"].includes(current.action) && current.payload?.clientUserMessageId) {
        const isEdit = current.action === "editMessage";
        const closeInlineEditForRecovery = () => {
          if (isEdit && editingMessage?.threadId === current.payload?.threadId) cancelMessageEdit({ focus: false });
        };
        const confirmed: any = await confirmPendingSend(current).catch(() => null);
        if (confirmed?.ok === false && stillCurrent()) {
          if (isEdit) {
            const revertRecorded: any = noteLocalMessageEditFailed(current.payload?.threadId, current.payload?.clientUserMessageId);
            if (
              revertRecorded ||
              (editingMessage?.threadId === current.payload?.threadId && editingMessage.reverted === true) ||
              /历史已回退/.test(String(confirmed.message || ""))
            ) {
              current._editRevertedBeforeFail = true;
            }
          }
          const revertedBeforeFail: any = isEdit && current._editRevertedBeforeFail === true;
          closeInlineEditForRecovery();
          try {
            await recoverFailedInput(current);
          } catch (failure: any) {
            notice(failure.message, true);
            retry(5000);
            return;
          }
          if (!stillCurrent()) return;
          savePending(null, current);
          notice(confirmed.message, true);
          if (revertedBeforeFail && readMainSessionState().selectedId === current.payload?.threadId)
            await selectThread(readMainSessionState().selectedId, { closeSidebar: false, force: true });
        } else if (confirmed && stillCurrent()) {
          savePending(null, current);
          clearSettledUnread(current.payload?.threadId, operationScope);
          if (isEdit) {
            const editHandoff: any = applyAcceptedMessageEdit({
              threadId: current.payload.threadId,
              turnId: current.payload.turnId,
              messageId: current.payload.messageId,
              prompt: current.payload.prompt,
              quotes: current.payload.quotes ?? current.draft?.quotes ?? null,
              clientUserMessageId: current.payload.clientUserMessageId ?? current.confirmationClientUserMessageId,
              result: confirmed,
            });
            if (!editHandoff) {
              clearSentMessageDisplays(current.payload.threadId, { retire: true });
              if (editingMessage?.threadId === current.payload.threadId) cancelMessageEdit({ focus: false });
            }
            updateComposer();
            if (readMainSessionState().selectedId === current.payload.threadId) {
              if (!editHandoff || editHandoff.needsFullSelect) {
                await selectThread(readMainSessionState().selectedId, { closeSidebar: false, force: true });
              } else {
                await reloadThread();
              }
            }
          } else {
            applyQueuedSendResult(
              current.payload.threadId,
              confirmed,
              current.selectionToken === readMainSessionState().selectionToken ? queueReadVersion : -1,
              current.payload,
            );
            clearSubmittedDraft(current.payload, receiptInView(current));
            updateComposer();
            await dispatchReceiptEvent(current.payload?.threadId, {
              kind: "send_404_confirmed",
              action: current.action,
              deliveryState: confirmed.deliveryState,
              payload: current.payload,
              confirmed,
              confirmSendDisplay: confirmSendDisplay,
            });
          }
        } else if (stillCurrent()) {
          // 回执已丢失时同样只认服务端按原生证据的结案；否则继续只读核对。
          if ((await sendNotDelivered(current).catch(() => false)) && stillCurrent()) {
            if (isEdit) noteLocalMessageEditFailed(current.payload?.threadId, current.payload?.clientUserMessageId);
            closeInlineEditForRecovery();
            try {
              await recoverFailedInput(current);
            } catch (failure: any) {
              notice(failure.message || "输入恢复失败，原请求回执已保留，请勿重新发送。", true);
              retry(5000);
              updateComposer();
              return;
            }
            if (!stillCurrent()) return;
            savePending(null, current);
            notice("消息没有送达，内容已保留，可以恢复后重新发送。", true);
          } else retry(5000);
        }
      } else notice("未找到上一条消息的回执。不会自动重发；请先检查会话。", true);
      updateComposer();
    } else {
      if (pending === current) updateComposer();
      retry(5000);
    }
  }
}
