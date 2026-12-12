// 审批与问答请求：应用并合并阻塞请求快照、使其失效，提交审批与问答，应用与恢复问答回执；面板渲染在 approvals.js，状态在 approval-state.js。

import { notice } from "../ui/notice.js";
import { mutate, reloadThread, renderApprovals, renderSidebar } from "../core/actions.js";
import {
  getConversationPanesForThread, notifySidePanesApprovalChanged, readMainSessionState
} from "../core/pane-registry.js";
import { getConnected, getPageLeaving, session, getSidebar } from "../core/state.js";
import { randomId } from "../core/util.js";
import { api, operationErrorState, receiptResultState } from "./api.js";
import { receiptNotice } from "./conversation/receipt-context.js";
import {
  approvalReplies, approvalReplyKey, blockingApprovalIdentity, blockingRequestState,
  questionDrafts, questionReceiptChecks, questionReplyReceipts,
  replaceAsyncQuestions, replaceBlockingRequests, requestsSnapshotIsVersioned, setApprovalSignature,
  setQuestionReceipt
} from "./approval-state.js";
import { approvalsAllowed, backendConnected, privateInputScope, threadReadOnly } from "./session/capabilities.js";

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
  for (const item of [...(getSidebar()?.recent || []), ...(getSidebar()?.pinnedThreads || []),
    ...(getSidebar()?.projects || []).flatMap(project => project.threads || [])])
    if (item.id === id) replaceRequestSnapshot(item, state);
}
function pruneResolvedQuestionReceipts(id, activeRequests) {
  if (typeof id !== "string" || !Array.isArray(activeRequests)) return;
  if (typeof questionReplyReceipts === "undefined" || !questionReplyReceipts) return;
  const deviceId = session?.device?.id;
  if (!deviceId) return;
  for (const [key, reply] of questionReplyReceipts) {
    if (reply.deviceId === deviceId && reply.threadId === id
        && !activeRequests.some(request => request?.method === "remote/requestUserInputAsync" && request.id === reply.requestId)) {
      try {
        if (typeof setQuestionReceipt === "function") setQuestionReceipt(key, null);
        else questionReplyReceipts.delete(key);
      } catch { questionReplyReceipts.delete(key); }
      if (typeof questionDrafts !== "undefined" && questionDrafts) questionDrafts.delete(key);
    }
  }
}
export function applyBlockingRequestsSnapshot(id, requests, snapshot = null, { readVersion = null, render = true, pane = null } = {}) {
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
  if (state.includesAsyncQuestions) {
    pruneResolvedQuestionReceipts(id, state.requests);
  }
  updateSidebarRequestSnapshot(id, state);
  const targetPanes = pane
    ? [pane]
    : (typeof getConversationPanesForThread === "function" ? getConversationPanesForThread(id, { includeMain: true }) : []);
  let mainUpdated = false;
  for (const targetPane of targetPanes) {
    const applied = targetPane.applyRequestsSnapshot?.(state, {
      threadId: id,
      syncAsyncQuestions: state.includesAsyncQuestions,
      bumpQuestionVersion: state.includesAsyncQuestions && readVersion === null
    });
    if (applied && targetPane.primaryMain) mainUpdated = true;
  }
  if (render) {
    if (mainUpdated) renderApprovals();
    else renderSidebar();
  }
  if (render && typeof notifySidePanesApprovalChanged === "function") notifySidePanesApprovalChanged(id);
  return true;
}
export function mergeBlockingRequestsRead(id, latest, readVersion) {
  applyBlockingRequestsSnapshot(id, latest.requests, latest, { readVersion, render: false });
  const state = blockingRequestState(id);
  if (state.requests) {
    // 同一 requestsEpoch/requestsRevision 下，后端 reads.rs 仍可能按 answered_questions 过滤或从最新轮次重建
    // 异步问答列表；仅当本次读取期间无更新快照/结案推进（readVersion === state.generation）时同步异步问答，
    // 防止陈旧请求缓存把其他端已回答的异步问答复活。
    if (readVersion === state.generation && state.includesAsyncQuestions
        && requestsSnapshotIsVersioned(latest)
        && state.epoch === latest.requestsEpoch && latest.requestsRevision === state.revision
        && Array.isArray(latest.requests)) {
      const filtered = latest.requests.filter(request => !state.completed.has(JSON.stringify(request?.id)));
      syncAsyncQuestionsInBlockingState(id, filtered);
    }
    replaceRequestSnapshot(latest, state);
  }
  else if (readVersion !== state.generation) replaceBlockingRequests(latest, []);
  else if (state.completed.size > 0 && Array.isArray(latest.requests)) {
    const remaining = latest.requests.filter(request => !state.completed.has(JSON.stringify(request?.id)));
    if (remaining.length !== latest.requests.length) latest.requests = remaining;
  }
}
export function syncAsyncQuestionsInBlockingState(id, requests) {
  if (typeof id !== "string" || !Array.isArray(requests)) return;
  const state = blockingRequestState(id);
  if (!Array.isArray(state.requests)) {
    pruneResolvedQuestionReceipts(id, requests);
    return;
  }
  const holder = { requests: state.requests };
  replaceAsyncQuestions(holder, requests);
  state.requests = holder.requests;
  ++state.generation;
  pruneResolvedQuestionReceipts(id, state.requests);
}
export function invalidateBlockingRequests(id, requestId, resolved = false, pane = null) {
  const state = blockingRequestState(id);
  const targetPanes = pane
    ? [pane]
    : (typeof getConversationPanesForThread === "function" ? getConversationPanesForThread(id, { includeMain: true }) : []);
  if (!state.requests) {
    const paneThread = targetPanes.find(target => target?.state?.thread?.id === id)?.state.thread
      || (readMainSessionState().selectedId === id && readMainSessionState().thread?.id === id ? readMainSessionState().thread : null);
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
  let mainUpdated = false;
  if (state.requests) {
    for (const targetPane of targetPanes) {
      const applied = targetPane.applyRequestsSnapshot?.(state, {
        threadId: id,
        syncAsyncQuestions: state.includesAsyncQuestions,
        bumpQuestionVersion: state.includesAsyncQuestions
      });
      if (applied && targetPane.primaryMain) mainUpdated = true;
    }
  }
  if (mainUpdated) renderApprovals();
  else renderSidebar();
  if (typeof notifySidePanesApprovalChanged === "function") notifySidePanesApprovalChanged(id);
}
export async function submitBlockingRequest(requestThreadId, request, action, value,
  identity = blockingApprovalIdentity(requestThreadId, request), options = null) {
  const activeThread = options?.thread || readMainSessionState().thread;
  const targetOnline = typeof backendConnected === "function" ? backendConnected(activeThread || requestThreadId) : getConnected();
  if (!targetOnline || threadReadOnly(requestThreadId) || !approvalsAllowed(activeThread || requestThreadId) || activeThread?.id !== requestThreadId) return;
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
  const reloadView = () => options?.onReload ? options.onReload() : (readMainSessionState().selectedId === requestThreadId ? reloadThread() : Promise.resolve());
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
      blockingState?.completed?.add?.(JSON.stringify(record.requestId));
      if (typeof blockingState?.generation === "number") ++blockingState.generation;
      if (Array.isArray(blockingState?.requests)) {
        blockingState.requests = blockingState.requests.filter(request =>
          !(request?.method === "remote/requestUserInputAsync" && request.id === record.requestId));
      }
    }
    const targetPanes = typeof getConversationPanesForThread === "function"
      ? getConversationPanesForThread(record.threadId, { includeMain: true }) : [];
    const panesToUpdate = options?.pane && !targetPanes.includes(options.pane)
      ? [options.pane, ...targetPanes] : targetPanes;
    for (const targetPane of panesToUpdate) {
      targetPane.applyAsyncQuestionResolved?.(record.requestId, { threadId: record.threadId });
      if (!targetPane.primaryMain && !options?.onReload && !targetPane.disposed && targetPane.visible) {
        void targetPane.reloadThread?.().catch(() => {});
      }
    }
    if (readMainSessionState().selectedId === record.threadId) {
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
  if (!session || getPageLeaving() || document.hidden || navigator.onLine === false) return;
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
        // 404、断网或本地存储失败均不能证明原回答未派发，保留原锁待下次核对；
        // 404 时标记 receiptMissing 并转为 unknown，使卡片开放“查回执 / 已人工确认”解锁入口避免永久锁死。
        if (scope === privateInputScope(session) && error?.code === 404
            && questionReplyReceipts.get(key)?.id === record.id) {
          try { setQuestionReceipt(key, { ...record, state: "unknown", receiptMissing: true }); } catch {}
          setApprovalSignature(null); renderApprovals();
          if (typeof notifySidePanesApprovalChanged === "function") notifySidePanesApprovalChanged(record.threadId);
        }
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
  const activeThread = targetThread || readMainSessionState().thread;
  const targetOnline = typeof backendConnected === "function" ? backendConnected(activeThread || requestThreadId) : getConnected();
  if (!targetOnline || threadReadOnly(requestThreadId) || !approvalsAllowed(activeThread || requestThreadId) || activeThread?.id !== requestThreadId) return;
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
      else if (readMainSessionState().selectedId === requestThreadId) void reloadThread().catch(() => {});
    }
  } finally {
    refreshView();
    void recoverQuestionReceipts();
  }
}
