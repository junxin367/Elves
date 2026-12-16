// 审批与问答请求：应用并合并阻塞请求快照、使其失效，提交审批与问答，应用与恢复问答回执；面板渲染在 approvals.js，状态在 approval-state.js。

import { notice } from "./ui/host-hooks";
import { mutate, reloadThread, renderApprovals, renderSidebar } from "./core/actions";
import { getConversationPanesForThread, notifySidePanesApprovalChanged, readMainSessionState } from "./core/pane-registry";
import { getPageLeaving, session, getSidebar } from "./core/state";
import { randomId } from "./core/util";
import { api, operationErrorState, receiptResultState } from "./api";
import { receiptNotice } from "./conversation/receipt-context";
import {
  approvalReplies,
  approvalReplyKey,
  blockingApprovalIdentity,
  blockingRequestState,
  questionDrafts,
  questionReceiptChecks,
  questionReplyReceipts,
  replaceApprovalRequests,
  requestsSnapshotIsVersioned,
  setApprovalSignature,
  setQuestionReceipt,
} from "./approval-state";
import { approvalsAllowed, backendConnected, privateInputScope, threadReadOnly } from "./session/capabilities";

function replaceRequestSnapshot(target?: any, state?: any): any {
  replaceApprovalRequests(target, state.requests, "blocking");
  if (!state.includesAsyncQuestions) return;
  replaceApprovalRequests(target, state.requests, "async");
  // 完整请求快照已确认全部处理后撤销旧 waiting，避免蓝点等待另一条状态事件才消失。
  if (!target.requests.length && target.priority?.attentionState === "waiting")
    target.priority = {
      ...target.priority,
      attentionState: target.priority.active === true ? "active" : target.hasUnreadTurn ? "unread" : "idle",
    };
}
function updateSidebarRequestSnapshot(id?: any, state?: any): any {
  // 用户要求未打开的主会话同样提醒；更新同一授权下最近、置顶和项目中的同一会话，不新增角标计数。
  for (const item of [
    ...(getSidebar()?.recent || []),
    ...(getSidebar()?.pinnedThreads || []),
    ...(getSidebar()?.projects || []).flatMap((project: any) => project.threads || []),
  ])
    if (item.id === id) replaceRequestSnapshot(item, state);
}
function pruneResolvedQuestionReceipts(id?: any, activeRequests?: any): any {
  if (typeof id !== "string" || !Array.isArray(activeRequests)) return;
  if (typeof questionReplyReceipts === "undefined" || !questionReplyReceipts) return;
  const deviceId: any = session?.device?.id;
  if (!deviceId) return;
  for (const [key, reply] of questionReplyReceipts) {
    if (
      reply.deviceId === deviceId &&
      reply.threadId === id &&
      !activeRequests.some((request: any) => request?.method === "remote/requestUserInputAsync" && request.id === reply.requestId)
    ) {
      try {
        setQuestionReceipt(key, null);
      } catch {
        questionReplyReceipts.delete(key);
      }
      if (typeof questionDrafts !== "undefined" && questionDrafts) questionDrafts.delete(key);
    }
  }
}
export function applyBlockingRequestsSnapshot(
  id?: any,
  requests?: any,
  snapshot: any = null,
  { readVersion = null, render = true, pane = null }: any = {},
): any {
  if (typeof id !== "string" || !Array.isArray(requests) || snapshot?.requestsKnown === false) return false;
  const state: any = blockingRequestState(id);
  if (requestsSnapshotIsVersioned(snapshot)) {
    if (state.retiredEpochs.has(snapshot.requestsEpoch)) return true;
    if (state.epoch === snapshot.requestsEpoch && snapshot.requestsRevision <= state.revision) return true;
    if (state.epoch !== snapshot.requestsEpoch) {
      if (readVersion !== null && readVersion !== state.generation) return true;
      if (state.epoch) {
        state.retiredEpochs.add(state.epoch);
        ++state.sourceVersion;
        for (const [key, reply] of approvalReplies) if (reply.deviceId === session?.device.id && reply.threadId === id) approvalReplies.delete(key);
      }
      state.epoch = snapshot.requestsEpoch;
      state.completed.clear();
    }
    state.revision = snapshot.requestsRevision;
  } else {
    if (state.epoch || (readVersion !== null && readVersion !== state.generation)) return true;
  }
  // 用户要求审批和问答均及时提醒：独立服务的带版本/明确已知快照包含全部请求，
  // 必须连同异步问答保存并核对，不能在阻塞请求筛选时丢掉；旧的未声明完整快照仍只替换阻塞部分。
  state.includesAsyncQuestions = requestsSnapshotIsVersioned(snapshot) || snapshot?.requestsKnown === true;
  state.requests = requests.filter(
    (request: any) => (state.epoch && (readVersion === null || readVersion === state.generation)) || !state.completed.has(JSON.stringify(request.id)),
  );
  ++state.generation;
  for (const [key, reply] of approvalReplies) {
    if (
      reply.deviceId === session?.device.id &&
      reply.threadId === id &&
      !state.requests.some((request: any) => request.id === reply.requestId && request.method === reply.method)
    )
      approvalReplies.delete(key);
  }
  if (state.includesAsyncQuestions) {
    pruneResolvedQuestionReceipts(id, state.requests);
  }
  updateSidebarRequestSnapshot(id, state);
  const targetPanes: any = pane ? [pane] : getConversationPanesForThread(id, { includeMain: true });
  let mainUpdated: any = false;
  for (const targetPane of targetPanes) {
    const applied: any = targetPane.applyRequestsSnapshot?.(state, {
      threadId: id,
      syncAsyncQuestions: state.includesAsyncQuestions,
      bumpQuestionVersion: state.includesAsyncQuestions && readVersion === null,
    });
    if (applied && targetPane.primaryMain) mainUpdated = true;
  }
  if (render) {
    if (mainUpdated) renderApprovals();
    else renderSidebar();
  }
  if (render) notifySidePanesApprovalChanged(id);
  return true;
}
export function mergeBlockingRequestsRead(id?: any, latest?: any, readVersion?: any): any {
  applyBlockingRequestsSnapshot(id, latest.requests, latest, { readVersion, render: false });
  const state: any = blockingRequestState(id);
  if (state.requests) {
    // 同一 requestsEpoch/requestsRevision 下，后端 reads.rs 仍可能按 answered_questions 过滤或从最新轮次重建
    // 异步问答列表；仅当本次读取期间无更新快照/结案推进（readVersion === state.generation）时同步异步问答，
    // 防止陈旧请求缓存把其他端已回答的异步问答复活。
    if (
      readVersion === state.generation &&
      state.includesAsyncQuestions &&
      requestsSnapshotIsVersioned(latest) &&
      state.epoch === latest.requestsEpoch &&
      latest.requestsRevision === state.revision &&
      Array.isArray(latest.requests)
    ) {
      const filtered: any = latest.requests.filter((request: any) => !state.completed.has(JSON.stringify(request?.id)));
      syncAsyncQuestionsInBlockingState(id, filtered);
    }
    replaceRequestSnapshot(latest, state);
  } else if (readVersion !== state.generation) replaceApprovalRequests(latest, [], "blocking");
  else if (state.completed.size > 0 && Array.isArray(latest.requests)) {
    const remaining: any = latest.requests.filter((request: any) => !state.completed.has(JSON.stringify(request?.id)));
    if (remaining.length !== latest.requests.length) latest.requests = remaining;
  }
}
export function syncAsyncQuestionsInBlockingState(id?: any, requests?: any): any {
  if (typeof id !== "string" || !Array.isArray(requests)) return;
  const state: any = blockingRequestState(id);
  if (!Array.isArray(state.requests)) {
    pruneResolvedQuestionReceipts(id, requests);
    return;
  }
  const holder: any = { requests: state.requests };
  replaceApprovalRequests(holder, requests, "async");
  state.requests = holder.requests;
  ++state.generation;
  pruneResolvedQuestionReceipts(id, state.requests);
}
export function invalidateBlockingRequests(id?: any, requestId?: any, resolved: any = false, pane: any = null): any {
  const state: any = blockingRequestState(id);
  const targetPanes: any = pane ? [pane] : getConversationPanesForThread(id, { includeMain: true });
  if (!state.requests) {
    const paneThread: any =
      targetPanes.find((target: any) => target?.state?.thread?.id === id)?.state.thread ||
      (readMainSessionState().selectedId === id && readMainSessionState().thread?.id === id ? readMainSessionState().thread : null);
    if (paneThread) state.requests = (paneThread.requests || []).filter((request: any) => request.method !== "remote/requestUserInputAsync");
  }
  ++state.generation;
  if (!resolved || !["string", "number"].includes(typeof requestId)) return;
  state.completed.add(JSON.stringify(requestId));
  if (state.requests) state.requests = state.requests.filter((request: any) => request.id !== requestId);
  for (const [key, reply] of approvalReplies) {
    if (reply.deviceId === session?.device.id && reply.threadId === id && reply.requestId === requestId) approvalReplies.delete(key);
  }
  if (state.requests) updateSidebarRequestSnapshot(id, state);
  let mainUpdated: any = false;
  if (state.requests) {
    for (const targetPane of targetPanes) {
      const applied: any = targetPane.applyRequestsSnapshot?.(state, {
        threadId: id,
        syncAsyncQuestions: state.includesAsyncQuestions,
        bumpQuestionVersion: state.includesAsyncQuestions,
      });
      if (applied && targetPane.primaryMain) mainUpdated = true;
    }
  }
  if (mainUpdated) renderApprovals();
  else renderSidebar();
  notifySidePanesApprovalChanged(id);
}
export function refreshApprovalRequestView(requestThreadId?: any, onRefresh: any = null): any {
  if (onRefresh) onRefresh();
  else {
    setApprovalSignature(null);
    renderApprovals();
  }
  notifySidePanesApprovalChanged(requestThreadId);
}
export async function submitBlockingRequest(
  requestThreadId?: any,
  request?: any,
  action?: any,
  value?: any,
  identity: any = blockingApprovalIdentity(requestThreadId, request),
  options: any = null,
): Promise<any> {
  const activeThread: any = options?.thread || readMainSessionState().thread;
  const targetOnline: any = backendConnected(activeThread || requestThreadId);
  if (!targetOnline || threadReadOnly(requestThreadId) || !approvalsAllowed(activeThread || requestThreadId) || activeThread?.id !== requestThreadId) return;
  const current: any = (activeThread.requests || []).find((value: any) => value.id === request.id && value.method === request.method);
  if (!current || blockingApprovalIdentity(requestThreadId, current) !== identity) return;
  const deviceId: any = session.device.id,
    key: any = approvalReplyKey(requestThreadId, request, deviceId);
  const state: any = blockingRequestState(requestThreadId),
    sourceVersion: any = state.sourceVersion,
    requestsReadVersion: any = state.generation;
  if (approvalReplies.has(key)) return;
  const record: any = {
    deviceId,
    threadId: requestThreadId,
    requestId: request.id,
    method: request.method,
    state: "submitting",
    time: Date.now(),
  };
  const notice = (message?: any, error: any = false) => receiptNotice({ deviceId, payload: { threadId: requestThreadId } }, message, error);
  const reloadView = () =>
    options?.onReload ? options.onReload() : readMainSessionState().selectedId === requestThreadId ? reloadThread() : Promise.resolve();
  approvalReplies.set(key, record);
  refreshApprovalRequestView(requestThreadId, options?.onRefresh);
  try {
    const result = await mutate(action, { threadId: requestThreadId, requestId: request.id, method: request.method, ...value });
    if (session?.device.id !== deviceId || blockingRequestState(requestThreadId).sourceVersion !== sourceVersion) return;
    const applied: any = applyBlockingRequestsSnapshot(requestThreadId, result?.requests, result, { readVersion: requestsReadVersion });
    if (requestsSnapshotIsVersioned(result) && result.requestsEpoch !== blockingRequestState(requestThreadId).epoch) {
      if (approvalReplies.get(key) === record) approvalReplies.delete(key);
      return;
    }
    if (approvalReplies.get(key) === record) record.state = result?.outcomeUnknown ? "unknown" : "pending";
    // 已明确接受的答复不会因为随后的只读刷新失败而退回“结果未知”。
    if (!applied) await reloadView().catch(() => {});
  } catch (error: any) {
    if (session?.device.id !== deviceId || blockingRequestState(requestThreadId).sourceVersion !== sourceVersion) return;
    if (approvalReplies.get(key) === record) {
      const state: any = operationErrorState(error);
      if (state === "failed") approvalReplies.delete(key);
      else record.state = state;
    }
    // 明确拒绝只报原错误；仍在处理或确实未知由原卡片说明，避免再叠加一条回执通知。
    if (operationErrorState(error) === "failed") notice(error.message, true);
    void reloadView().catch(() => {});
  } finally {
    if (session?.device.id === deviceId && blockingRequestState(requestThreadId).sourceVersion === sourceVersion) {
      refreshApprovalRequestView(requestThreadId, options?.onRefresh);
    }
  }
}
async function applyQuestionReceipt(key?: any, receipt?: any, options: any = null): Promise<any> {
  const record: any = questionReplyReceipts.get(key);
  if (
    !record ||
    record.deviceId !== session?.device.id ||
    receipt?.requestId !== record.id ||
    (receipt.result?.threadId && receipt.result.threadId !== record.threadId) ||
    (receipt.result?.requestId && receipt.result.requestId !== record.requestId)
  )
    return;
  receipt = { ...receipt, state: receiptResultState(receipt) };
  const outcomeUnknown = receipt.result?.outcomeUnknown === true;
  if (receipt.state === "completed" && receipt.result?.ok === true && !outcomeUnknown) {
    setQuestionReceipt(key, null);
    questionDrafts.delete(key);
    renderSidebar();
    const blockingState: any = blockingRequestState(record.threadId);
    blockingState?.completed?.add?.(JSON.stringify(record.requestId));
    if (typeof blockingState?.generation === "number") ++blockingState.generation;
    if (Array.isArray(blockingState?.requests)) {
      blockingState.requests = blockingState.requests.filter(
        (request: any) => !(request?.method === "remote/requestUserInputAsync" && request.id === record.requestId),
      );
    }
    const targetPanes: any = getConversationPanesForThread(record.threadId, { includeMain: true });
    const panesToUpdate: any = options?.pane && !targetPanes.includes(options.pane) ? [options.pane, ...targetPanes] : targetPanes;
    for (const targetPane of panesToUpdate) {
      targetPane.applyAsyncQuestionResolved?.(record.requestId, { threadId: record.threadId });
      if (!targetPane.primaryMain && !options?.onReload && !targetPane.disposed && targetPane.visible) {
        void targetPane.reloadThread?.().catch(() => {});
      }
    }
    if (readMainSessionState().selectedId === record.threadId) {
      setApprovalSignature(null);
      renderApprovals();
      await reloadThread();
    } else if (options?.onReload) {
      options.onRefresh?.();
      await options.onReload().catch(() => {});
    }
    notifySidePanesApprovalChanged(record.threadId);
    if (receipt.result?.skipped === true) notice("问题已跳过");
  } else if (receipt.state === "failed" && !outcomeUnknown) {
    setQuestionReceipt(key, null);
    setApprovalSignature(null);
    renderApprovals();
    renderSidebar();
    options?.onRefresh?.();
    notifySidePanesApprovalChanged(record.threadId);
    throw Object.assign(new Error(receipt.result?.message || "回答提交失败"), { operationState: "failed" });
  } else {
    setQuestionReceipt(key, { ...record, state: receipt.state === "pending" && !outcomeUnknown ? "pending" : "unknown" });
    setApprovalSignature(null);
    renderApprovals();
    options?.onRefresh?.();
    notifySidePanesApprovalChanged(record.threadId);
  }
}
export async function recoverQuestionReceipts(): Promise<any> {
  if (!session || getPageLeaving() || document.hidden || navigator.onLine === false) return;
  const scope: any = privateInputScope(session),
    deviceId: any = session.device.id,
    checks: any = [];
  for (const [key, record] of questionReplyReceipts) {
    if (record.deviceId !== deviceId) continue;
    const active: any = questionReceiptChecks.get(key);
    if (active?.id === record.id) {
      checks.push(active.promise);
      continue;
    }
    const checking: any = { id: record.id, promise: null };
    questionReceiptChecks.set(key, checking);
    checking.promise = (async () => {
      try {
        // 查询既有回执不依赖原生连接，也绝不重新提交回答或跳过操作。
        const receipt = await api(`/api/receipts/${encodeURIComponent(record.id)}`, undefined, undefined, undefined, {
          resourcePriority: "background",
        });
        if (scope !== privateInputScope(session) || questionReplyReceipts.get(key)?.id !== record.id) return;
        await applyQuestionReceipt(key, receipt);
      } catch (error: any) {
        // 404、断网或本地存储失败均不能证明原回答未派发，保留原锁待下次核对；
        // 404 时标记 receiptMissing 并转为 unknown，使卡片开放“查回执 / 已人工确认”解锁入口避免永久锁死。
        if (scope === privateInputScope(session) && error?.code === 404 && questionReplyReceipts.get(key)?.id === record.id) {
          try {
            setQuestionReceipt(key, { ...record, state: "unknown", receiptMissing: true });
          } catch {}
          setApprovalSignature(null);
          renderApprovals();
          notifySidePanesApprovalChanged(record.threadId);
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
export async function submitAsyncQuestion(
  requestThreadId?: any,
  request?: any,
  answers?: any,
  { skip = false, thread: targetThread = null, onRefresh = null, onReload = null }: any = {},
): Promise<any> {
  const activeThread: any = targetThread || readMainSessionState().thread;
  const targetOnline: any = backendConnected(activeThread || requestThreadId);
  if (!targetOnline || threadReadOnly(requestThreadId) || !approvalsAllowed(activeThread || requestThreadId) || activeThread?.id !== requestThreadId) return;
  const key: any = JSON.stringify([session.device.id, requestThreadId, request.id]);
  if (questionReplyReceipts.has(key) || request.params?.submissionState) return;
  const record: any = {
    id: randomId(),
    deviceId: session.device.id,
    threadId: requestThreadId,
    requestId: request.id,
    state: "pending",
    ...(skip ? { skip: true } : {}),
  };
  const notice = (message?: any, error: any = false) => receiptNotice({ deviceId: record.deviceId, payload: { threadId: requestThreadId } }, message, error);
  try {
    setQuestionReceipt(key, record);
  } catch (error: any) {
    notice(error.message, true);
    return;
  }
  refreshApprovalRequestView(requestThreadId, onRefresh);
  try {
    const receipt = await api(
      "/api/action/answer",
      {
        threadId: requestThreadId,
        requestId: request.id,
        method: request.method,
        response: skip ? { skip: true } : { answers },
      },
      record.id,
    );
    await applyQuestionReceipt(key, receipt, { onRefresh, onReload });
  } catch (error: any) {
    if (questionReplyReceipts.get(key)?.id === record.id) {
      const state: any = operationErrorState(error);
      if (state === "failed") setQuestionReceipt(key, null);
      else setQuestionReceipt(key, { ...record, state });
    }
    if (operationErrorState(error) === "failed") notice(error.message, true);
    if (error.code === 409) {
      if (onReload) void onReload().catch(() => {});
      else if (readMainSessionState().selectedId === requestThreadId) void reloadThread().catch(() => {});
    }
  } finally {
    refreshApprovalRequestView(requestThreadId, onRefresh);
    void recoverQuestionReceipts();
  }
}
