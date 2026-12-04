// 持久主会话分支：两个入口共用原生分支和可靠回执，不自动发送消息。
import { closeComposerMenus, loadSidebar, mutate, selectThread, updateComposer } from "../../core/actions.js";
import { canMainPaneTakeFocus, getMainPaneRef, readMainSessionState } from "../../core/pane-registry.js";
import { busy, connected, session, stopping } from "../../core/state.js";
import { pending } from "./pending-state.js";
import { receiptNotice } from "./receipt-context.js";
import { privateInputScope, threadForkAllowed, validRelatedThreadId } from "../session/capabilities.js";

export function forkAvailable(id = readMainSessionState().selectedId) {
  return threadForkAllowed(id) && connected && !busy && !stopping && !pending;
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
      const prompt = getMainPaneRef("prompt");
      if (prompt && canMainPaneTakeFocus(prompt)) prompt.focus({ preventScroll: true });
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
