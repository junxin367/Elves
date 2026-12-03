// 审批与问答请求：应用并合并阻塞请求快照、使其失效，提交审批与问答，应用与恢复问答回执；面板渲染在 approvals.js，状态在 approval-state.js。

import { notice } from "../ui/notice.js";
import { mutate, reloadThread, renderApprovals, renderSidebar } from "../core/actions.js";
import { getConversationPanesForThread, notifySidePanesApprovalChanged } from "../core/pane-registry.js";
import { connected, pageLeaving, selectedId, session, sidebar, thread } from "../core/state.js";
import { randomId } from "../core/util.js";
import { api, operationErrorState, receiptResultState } from "./api.js";
import { receiptNotice } from "./conversation/receipt-context.js";
import {
  approvalReplies, approvalReplyKey, blockingApprovalIdentity, blockingRequestState,
  notifiedQuestions, questionDrafts, questionReceiptChecks, questionReplyReceipts, questionVersion,
  replaceAsyncQuestions, replaceBlockingRequests, requestsSnapshotIsVersioned, setApprovalSignature,
  setNotifiedQuestions, setQuestionReceipt, setQuestionVersion
} from "./approval-state.js";
import { approvalsAllowed, privateInputScope, threadReadOnly } from "./session/capabilities.js";

function replaceRequestSnapshot(target, state) {
  replaceBlockingRequests(target, state.requests);
  if (!state.includesAsyncQuestions) return;
  replaceAsyncQuestions(target, state.requests);
  // 完整请求快照已确认全部处理后撤销旧 waiting，避免蓝点等待另一条状态事件才消失。
  if (!target.requests.length && target.priority?.attentionState === "waiting")
    target.priority = { ...target.priority,
      attentionState: target.priority.active === true ? "active" : target.hasUnreadTurn ? "unread" : "idle" };
}
function updateSidebarRequestSnapshot(id, state) {
  // 用户要求未打开的主会话同样提醒；更新同一授权下最近、置顶和项目中的同一会话，不新增角标计数。
  for (const item of [...(sidebar?.recent || []), ...(sidebar?.pinnedThreads || []),
    ...(sidebar?.projects || []).flatMap(project => project.threads || [])])
    if (item.id === id) replaceRequestSnapshot(item, state);
}
export function applyBlockingRequestsSnapshot(id, requests, snapshot = null, { readVersion = null, render = true } = {}) {
  if (typeof id !== "string" || !Array.isArray(requests) || snapshot?.requestsKnown === false) return false;
  const state = blockingRequestState(id);
  if (requestsSnapshotIsVersioned(snapshot)) {
    if (state.retiredEpochs.has(snapshot.requestsEpoch)) return true;
    if (state.epoch === snapshot.requestsEpoch && snapshot.requestsRevision <= state.revision) return true;
    if (state.epoch !== snapshot.requestsEpoch) {
      if (readVersion !== null && readVersion !== state.generation) return true;
      if (state.epoch) {
        state.retiredEpochs.add(state.epoch); ++state.sourceVersion;
        for (const [key, reply] of approvalReplies)
          if (reply.deviceId === session?.device.id && reply.threadId === id) approvalReplies.delete(key);
      }
      state.epoch = snapshot.requestsEpoch; state.completed.clear();
    }
    state.revision = snapshot.requestsRevision;
  } else {
    if (state.epoch || readVersion !== null && readVersion !== state.generation) return true;
  }
  // 用户要求审批和问答均及时提醒：独立服务的带版本/明确已知快照包含全部请求，
  // 必须连同异步问答保存并核对，不能在阻塞请求筛选时丢掉；旧的未声明完整快照仍只替换阻塞部分。
  state.includesAsyncQuestions = requestsSnapshotIsVersioned(snapshot) || snapshot?.requestsKnown === true;
  state.requests = requests.filter(request => state.epoch && (readVersion === null || readVersion === state.generation)
    || !state.completed.has(JSON.stringify(request.id)));
  ++state.generation;
  for (const [key, reply] of approvalReplies) {
    if (reply.deviceId === session?.device.id && reply.threadId === id
        && !state.requests.some(request => request.id === reply.requestId && request.method === reply.method))
      approvalReplies.delete(key);
  }
  updateSidebarRequestSnapshot(id, state);
  if (selectedId === id && thread?.id === id) {
    replaceRequestSnapshot(thread, state);
    if (state.includesAsyncQuestions && readVersion === null) {
      setNotifiedQuestions(thread.requests.filter(request => request.method === "remote/requestUserInputAsync"));
      setQuestionVersion(questionVersion + 1);
    }
    if (render) renderApprovals();
  } else if (render) renderSidebar();
  if (typeof getConversationPanesForThread === "function") {
    for (const pane of getConversationPanesForThread(id)) {
      if (pane?.state?.thread?.id === id && !pane.state.threadMissing && !pane.state.threadMissingChecking) {
        replaceRequestSnapshot(pane.state.thread, state);
      }
    }
  }
  if (render && typeof notifySidePanesApprovalChanged === "function") notifySidePanesApprovalChanged(id);
  return true;
}
export function mergeBlockingRequestsRead(id, latest, readVersion) {
  applyBlockingRequestsSnapshot(id, latest.requests, latest, { readVersion, render: false });
  const state = blockingRequestState(id);
  if (state.requests) replaceRequestSnapshot(latest, state);
  else if (readVersion !== state.generation) replaceBlockingRequests(latest, []);
}
export function syncAsyncQuestionsInBlockingState(id, requests) {
  if (typeof id !== "string" || !Array.isArray(requests)) return;
  const state = blockingRequestState(id);
  if (!Array.isArray(state.requests)) return;
  const holder = { requests: state.requests };
  replaceAsyncQuestions(holder, requests);
  state.requests = holder.requests;
}
export function invalidateBlockingRequests(id, requestId, resolved = false) {
  const state = blockingRequestState(id);
  if (!state.requests && selectedId === id && thread?.id === id)
    state.requests = (thread.requests || []).filter(request => request.method !== "remote/requestUserInputAsync");
  if (!state.requests && typeof getConversationPanesForThread === "function") {
    const paneThread = getConversationPanesForThread(id).find(pane => pane?.state?.thread?.id === id)?.state.thread;
    if (paneThread) state.requests = (paneThread.requests || []).filter(request => request.method !== "remote/requestUserInputAsync");
  }
  ++state.generation;
  if (!resolved || !["string", "number"].includes(typeof requestId)) return;
  state.completed.add(JSON.stringify(requestId));
  if (state.requests) state.requests = state.requests.filter(request => request.id !== requestId);
  for (const [key, reply] of approvalReplies) {
    if (reply.deviceId === session?.device.id && reply.threadId === id && reply.requestId === requestId)
      approvalReplies.delete(key);
  }
  if (state.requests) updateSidebarRequestSnapshot(id, state);
  if (selectedId === id && thread?.id === id && state.requests) {
    replaceRequestSnapshot(thread, state);
    if (state.includesAsyncQuestions) {
      setNotifiedQuestions(thread.requests.filter(request => request.method === "remote/requestUserInputAsync"));
      setQuestionVersion(questionVersion + 1);
    }
    renderApprovals();
  } else renderSidebar();
  if (state.requests && typeof getConversationPanesForThread === "function") {
    for (const pane of getConversationPanesForThread(id)) {
      if (pane?.state?.thread?.id === id && !pane.state.threadMissing && !pane.state.threadMissingChecking) {
        replaceRequestSnapshot(pane.state.thread, state);
      }
    }
  }
  if (typeof notifySidePanesApprovalChanged === "function") notifySidePanesApprovalChanged(id);
}
export async function submitBlockingRequest(requestThreadId, request, action, value,
  identity = blockingApprovalIdentity(requestThreadId, request), options = null) {
  const activeThread = options?.thread || thread;
  if (!connected || threadReadOnly(requestThreadId) || !approvalsAllowed() || activeThread?.id !== requestThreadId) return;
  const current = (activeThread.requests || []).find(value => value.id === request.id && value.method === request.method);
  if (!current || blockingApprovalIdentity(requestThreadId, current) !== identity) return;
  const deviceId = session.device.id, key = approvalReplyKey(requestThreadId, request, deviceId);
  const state = blockingRequestState(requestThreadId), sourceVersion = state.sourceVersion, requestsReadVersion = state.generation;
  if (approvalReplies.has(key)) return;
  const record = { deviceId, threadId: requestThreadId, requestId: request.id, method: request.method,
    state: "submitting", time: Date.now() };
  const notice = (message, error = false) => receiptNotice({ deviceId, payload: { threadId: requestThreadId } }, message, error);
  const refreshView = () => {
    if (options?.onRefresh) options.onRefresh();
    else { setApprovalSignature(null); renderApprovals(); }
    if (typeof notifySidePanesApprovalChanged === "function") notifySidePanesApprovalChanged(requestThreadId);
  };
  const reloadView = () => options?.onReload ? options.onReload() : (selectedId === requestThreadId ? reloadThread() : Promise.resolve());
  approvalReplies.set(key, record);
  refreshView();
  try {
    const result = await mutate(action, { threadId: requestThreadId, requestId: request.id, method: request.method, ...value });
    if (session?.device.id !== deviceId || blockingRequestState(requestThreadId).sourceVersion !== sourceVersion) return;
    const applied = applyBlockingRequestsSnapshot(requestThreadId, result?.requests, result, { readVersion: requestsReadVersion });
    if (requestsSnapshotIsVersioned(result) && result.requestsEpoch !== blockingRequestState(requestThreadId).epoch) {
      if (approvalReplies.get(key) === record) approvalReplies.delete(key);
      return;
    }
    if (approvalReplies.get(key) === record) record.state = result?.outcomeUnknown ? "unknown" : "pending";
    // 已明确接受的答复不会因为随后的只读刷新失败而退回“结果未知”。
    if (!applied) await reloadView().catch(() => {});
  } catch (error) {
    if (session?.device.id !== deviceId || blockingRequestState(requestThreadId).sourceVersion !== sourceVersion) return;
    if (approvalReplies.get(key) === record) {
      const state = operationErrorState(error);
      if (state === "failed") approvalReplies.delete(key);
      else record.state = state;
    }
    // 明确拒绝只报原错误；仍在处理或确实未知由原卡片说明，避免再叠加一条回执通知。
    if (operationErrorState(error) === "failed") notice(error.message, true);
    void reloadView().catch(() => {});
  } finally {
    if (session?.device.id === deviceId
        && blockingRequestState(requestThreadId).sourceVersion === sourceVersion) {
      refreshView();
    }
  }
}
async function applyQuestionReceipt(key, receipt, options = null) {
  const record = questionReplyReceipts.get(key);
  if (!record || record.deviceId !== session?.device.id || receipt?.requestId !== record.id
      || receipt.result?.threadId && receipt.result.threadId !== record.threadId
      || receipt.result?.requestId && receipt.result.requestId !== record.requestId) return;
  receipt = { ...receipt, state: receiptResultState(receipt) };
  const outcomeUnknown = receipt.result?.outcomeUnknown === true;
  if (receipt.state === "completed" && receipt.result?.ok === true && !outcomeUnknown) {
    setQuestionReceipt(key, null); questionDrafts.delete(key);
    renderSidebar();
    if (typeof blockingRequestState === "function") {
      const blockingState = blockingRequestState(record.threadId);
      if (Array.isArray(blockingState.requests)) {
        blockingState.requests = blockingState.requests.filter(request =>
          !(request?.method === "remote/requestUserInputAsync" && request.id === record.requestId));
      }
    }
    if (typeof getConversationPanesForThread === "function") {
      for (const pane of getConversationPanesForThread(record.threadId)) {
        if (pane?.state?.thread?.id === record.threadId && Array.isArray(pane.state.thread.requests)) {
          const remainingAsync = pane.state.thread.requests.filter(request =>
            request.method === "remote/requestUserInputAsync" && request.id !== record.requestId);
          replaceAsyncQuestions(pane.state.thread, remainingAsync);
        }
        if (!options?.onReload && !pane?.disposed && pane?.visible) {
          void pane.reloadThread?.().catch(() => {});
        }
      }
    }
    if (selectedId === record.threadId) {
      const requests = thread?.id === record.threadId ? thread.requests : notifiedQuestions;
      setQuestionVersion(questionVersion + 1);
      setNotifiedQuestions(Array.isArray(requests) ? requests.filter(request =>
        request.method === "remote/requestUserInputAsync" && request.id !== record.requestId) : null);
      if (thread?.id === record.threadId) replaceAsyncQuestions(thread, notifiedQuestions || []);
      setApprovalSignature(null); renderApprovals();
      await reloadThread();
    } else if (options?.onReload) {
      options.onRefresh?.();
      await options.onReload().catch(() => {});
    }
    if (typeof notifySidePanesApprovalChanged === "function") notifySidePanesApprovalChanged(record.threadId);
    if (receipt.result?.skipped === true) notice("问题已跳过");
  } else if (receipt.state === "failed" && !outcomeUnknown) {
    setQuestionReceipt(key, null);
    setApprovalSignature(null); renderApprovals(); renderSidebar();
    options?.onRefresh?.();
    if (typeof notifySidePanesApprovalChanged === "function") notifySidePanesApprovalChanged(record.threadId);
    throw Object.assign(new Error(receipt.result?.message || "回答提交失败"), { operationState: "failed" });
  } else {
    setQuestionReceipt(key, { ...record, state: receipt.state === "pending" && !outcomeUnknown ? "pending" : "unknown" });
    setApprovalSignature(null); renderApprovals();
    options?.onRefresh?.();
    if (typeof notifySidePanesApprovalChanged === "function") notifySidePanesApprovalChanged(record.threadId);
  }
}
export async function recoverQuestionReceipts() {
  if (!session || pageLeaving || document.hidden || navigator.onLine === false) return;
  const scope = privateInputScope(session), deviceId = session.device.id, checks = [];
  for (const [key, record] of questionReplyReceipts) {
    if (record.deviceId !== deviceId) continue;
    const active = questionReceiptChecks.get(key);
    if (active?.id === record.id) { checks.push(active.promise); continue; }
    const checking = { id: record.id, promise: null };
    questionReceiptChecks.set(key, checking);
    checking.promise = (async () => {
      try {
        // 查询既有回执不依赖原生连接，也绝不重新提交回答或跳过操作。
        const receipt = await api(`/api/receipts/${encodeURIComponent(record.id)}`, undefined, undefined, undefined,
          { resourcePriority: "background" });
        if (scope !== privateInputScope(session) || questionReplyReceipts.get(key)?.id !== record.id) return;
        await applyQuestionReceipt(key, receipt);
      } catch (error) {
        // 404、断网或本地存储失败均不能证明原回答未派发，保留原锁待下次核对。
        if (scope === privateInputScope(session) && error.operationState === "failed")
          receiptNotice({ deviceId, payload: { threadId: record.threadId } }, error.message, true);
      } finally {
        if (questionReceiptChecks.get(key) === checking) questionReceiptChecks.delete(key);
      }
    })();
    checks.push(checking.promise);
  }
  await Promise.allSettled(checks);
}
export async function submitAsyncQuestion(requestThreadId, request, answers,
  { skip = false, thread: targetThread = null, onRefresh = null, onReload = null } = {}) {
  const activeThread = targetThread || thread;
  if (!connected || threadReadOnly(requestThreadId) || !approvalsAllowed() || activeThread?.id !== requestThreadId) return;
  const key = JSON.stringify([session.device.id, requestThreadId, request.id]);
  if (questionReplyReceipts.has(key) || request.params?.submissionState) return;
  const record = { id: randomId(), deviceId: session.device.id, threadId: requestThreadId,
    requestId: request.id, state: "pending", ...(skip ? { skip: true } : {}) };
  const notice = (message, error = false) => receiptNotice({ deviceId: record.deviceId, payload: { threadId: requestThreadId } }, message, error);
  try { setQuestionReceipt(key, record); }
  catch (error) { notice(error.message, true); return; }
  const refreshView = () => {
    if (onRefresh) onRefresh();
    else { setApprovalSignature(null); renderApprovals(); }
    if (typeof notifySidePanesApprovalChanged === "function") notifySidePanesApprovalChanged(requestThreadId);
  };
  refreshView();
  try {
    const receipt = await api("/api/action/answer", {
      threadId: requestThreadId, requestId: request.id, method: request.method,
      response: skip ? { skip: true } : { answers }
    }, record.id);
    await applyQuestionReceipt(key, receipt, { onRefresh, onReload });
  } catch (error) {
    if (questionReplyReceipts.get(key)?.id === record.id) {
      const state = operationErrorState(error);
      if (state === "failed") setQuestionReceipt(key, null);
      else setQuestionReceipt(key, { ...record, state });
    }
    if (operationErrorState(error) === "failed") notice(error.message, true);
    if (error.code === 409) {
      if (onReload) void onReload().catch(() => {});
      else if (selectedId === requestThreadId) void reloadThread().catch(() => {});
    }
  } finally {
    refreshView();
    void recoverQuestionReceipts();
  }
}
