// 持久主会话分支：仅由回复下方 ⋯ → 分支到新聊天触发（输入区 /fork 已统一移除），使用原生分支和可靠回执，不自动发送消息。
import { closeComposerMenus, loadSidebar, mutate, selectThread, updateComposer } from "../../core/actions.js";
import * as actionGuards from "../../core/action-guards.js";
import { getMainPaneRef, readMainSessionState } from "../../core/pane-registry.js";
import { getBusy, getConnected, session, getStopping } from "../../core/state.js";
import { pending } from "./pending-state.js";
import { receiptNotice } from "./receipt-context.js";
import { focusPromptEditor } from "../composer/prompt-editor.js";
import { privateInputScope, threadForkAllowed, validRelatedThreadId } from "../session/capabilities.js";

export function forkAvailable(id = readMainSessionState().selectedId) {
  if (!threadForkAllowed(id)) return false;
  const main = readMainSessionState();
  const thread = main.thread && main.thread.id === id ? main.thread : null;
  const isAntigravity = thread?.backend === "antigravity";
  const statusType = typeof thread?.status === "string" ? thread.status : thread?.status?.type;
  let hasInProgressTurn = false;
  if (isAntigravity && main.turns && typeof main.turns.values === "function") {
    for (const turn of main.turns.values()) {
      if (turn?.status === "inProgress") { hasInProgressTurn = true; break; }
    }
  }
  // 用户要求（2026-12-07）：Antigravity `session/fork` 由独立 ACP 进程从磁盘快照分支，
  // 运行中、被动唤醒、压缩中或存在待处理审批/问答时不可分支，保持与服务端 409 校验一致；
  // Codex 主会话允许在运行中从已结束历史回复分支（由消息动作栏按轮次终态控制）。
  // ARCH-003 单源门禁：统一经 core/action-guards.js::canForkOrRewind 裁决，消除 0 调用死抽象。
  const running = isAntigravity
    ? (["active", "inProgress", "running", "waiting"].includes(statusType)
      || Boolean(thread?.passiveActiveTurnId)
      || hasInProgressTurn)
    : false;
  const compacting = isAntigravity
    ? ["pending", "running", "unknown"].includes(thread?.compaction?.state)
    : false;
  const hasPendingRequests = isAntigravity
    ? (Array.isArray(thread?.requests) && thread.requests.length > 0)
    : false;
  if (typeof actionGuards.canForkOrRewind === "function") {
    return actionGuards.canForkOrRewind({
      thread,
      threadId: id || null,
      connected: Boolean(getConnected()),
      readOnly: Boolean(session?.readOnly === true || thread?.readOnly === true),
      creating: false,
      hasThread: Boolean(id),
      supportsFork: true,
      hasForkTarget: true,
      running,
      compacting,
      hasPendingRequests,
      busySending: Boolean(getBusy()),
      busyStopping: Boolean(getStopping()),
      pendingReceipt: Boolean(pending)
    }).allowed;
  }
  return Boolean(getConnected() && !getBusy() && !getStopping() && !pending && !running && !compacting && !hasPendingRequests);
}
export function validForkResult(result, sourceId) {
  return result?.ok === true && result.status === "created" && result.sourceThreadId === sourceId
    && validRelatedThreadId(result.threadId) && result.threadId !== sourceId
    && result.conversationId === result.threadId;
}
export async function openForkResult(record, result) {
  if (!validForkResult(result, record.payload.threadId))
    throw new Error("分支回执身份不匹配，请核对原请求，不要重复创建");
  const scope = privateInputScope(session);
  // 迟到的创建结果可刷新列表，但不能把用户从后来选择的会话或新授权强行带走。
  if (record.deviceId !== session?.device.id || record.operationScope !== scope) return;
  void Promise.resolve(loadSidebar()).catch(error => {
    if (scope === privateInputScope(session)) receiptNotice(record, `分支已创建，会话列表刷新失败：${error.message}`, true);
  });
  if (readMainSessionState().selectedId === record.payload.threadId && readMainSessionState().selectionToken === record.selectionToken) {
    await selectThread(result.threadId);
    if (scope === privateInputScope(session) && readMainSessionState().selectedId === result.threadId) {
      focusPromptEditor(getMainPaneRef("prompt"), { intent: "passive-restore" });
    }
  }
  if (scope === privateInputScope(session)) {
    const warning = [result.warning, result.permissionWarning].filter(value => typeof value === "string" && value).join("；");
    receiptNotice(readMainSessionState().selectedId === result.threadId ? { ...record, payload: { threadId: result.threadId } } : record,
      warning || "已分支到新聊天", !!warning);
  }
}
export async function forkThread(turnId = null, sourceId = readMainSessionState().selectedId) {
  if (sourceId !== readMainSessionState().selectedId || readMainSessionState().thread?.id !== sourceId || !forkAvailable(sourceId)) return;
  const record = { payload: { threadId: sourceId, ...(turnId ? { turnId } : {}) },
    selectionToken: readMainSessionState().selectionToken, deviceId: session.device.id, operationScope: privateInputScope(session) };
  closeComposerMenus();
  try {
    // 创建前保存原回执；断网或超时只查询此请求，不能重新 fork。
    const request = mutate("forkThread", record.payload, { reliable: true });
    updateComposer();
    const result = await request;
    await openForkResult(record, result);
  } catch (error) {
    if (record.operationScope === privateInputScope(session) && !error.pendingFeedback) receiptNotice(record, error.message, true);
  } finally {
    if (record.operationScope === privateInputScope(session)) updateComposer();
  }
}
