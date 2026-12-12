// 排队编辑恢复：核对未完成的排队编辑，放弃或继续恢复，并渲染恢复控件。

import { createButton } from "../../ui/button.js";
import { copyText } from "../../ui/clipboard.js";
import { confirmAction } from "../../ui/dialog.js";
import { element } from "../../ui/dom.js";
import { mutate, updateComposer } from "../../core/actions.js";
import { getMainPaneRef, readMainSessionState } from "../../core/pane-registry.js";
import { getBusy, getConnected, session } from "../../core/state.js";
import { api } from "../api.js";
import { recoveryGeneration } from "../composer/drafts.js";
import { focusPromptEditor } from "../composer/prompt-editor.js";
import { pending } from "../conversation/pending-state.js";
import { savePending } from "../conversation/pending-store.js";
import { receiptForPayload, receiptById } from "../conversation/receipt-registry.js";
import { beginReceiptActivity, captureReceiptOwner, receiptActivityForThread, receiptNotice } from "../conversation/receipt-context.js";
import { applyQueueRead, reloadQueue } from "./queue.js";
import { completeQueuedEditAction, finishQueuedMessageEdit } from "./queued-edit.js";
import {
  editingQueuedMessage, getPaneEditingQueuedMessage, queuedEditActions, queuedEditById,
  queuedEditCheckVersion, queuedEditChecks, queuedEditFingerprint, queuedEdits, setQueuedEditCheckVersion
} from "./state.js";
import { backendConnected, privateInputScope, queueCapability, threadReadOnly } from "../session/capabilities.js";

export async function checkQueuedMessageEdit(threadId, editId, pane = null) {
  const isSide = Boolean(pane && !pane.primaryMain);
  const threadObj = isSide ? pane.state?.thread : undefined;
  const targetOnline = typeof backendConnected === "function" ? backendConnected(threadObj || threadId) : getConnected();
  if (!targetOnline || !queueCapability("queueEditRecovery", threadId, threadObj)) return null;
  const existing = queuedEditChecks.get(editId), deviceId = session.device.id;
  if (existing?.deviceId === deviceId && existing.promise) return existing.promise;
  const refreshPane = () => {
    if (isSide) { if (!pane.disposed) pane.composer?.updateComposer?.(); }
    else updateComposer();
  };
  const request = {
    deviceId, loading: true, result: null, error: "", promise: null,
    queueReadVersion: isSide ? (pane.state?.queueVersion ?? 0) : readMainSessionState().queueVersion
  };
  queuedEditChecks.set(editId, request); setQueuedEditCheckVersion(queuedEditCheckVersion + 1); refreshPane();
  request.promise = (async () => {
    try {
      const result = await api("/api/read/queueEdit", { threadId, editId });
      if (session?.device.id !== deviceId || queuedEditChecks.get(editId) !== request) return null;
      if (result.threadId !== threadId || result.editId !== editId) throw new Error("队列编辑状态归属不一致，请重新读取");
      request.result = result;
      if (isSide ? pane.threadId === threadId : readMainSessionState().selectedId === threadId) {
        applyQueueRead(threadId, result, request.queueReadVersion, isSide ? pane : null);
      }
      const current = receiptForPayload({ threadId });
      if (queuedEditActions.has(current?.action) && current.deviceId === deviceId
          && current.payload.threadId === threadId && current.payload.editId === editId && !result.operationPending) {
        const beginning = current.action === "beginQueuedEdit"
          && ["editing", "committed", "canceled"].includes(result.editState);
        const dismissed = current.action === "dismissQueuedEdit" && result.editState === "missing";
        const terminal = ["committed", "canceled"].includes(result.editState)
          && result.result?.ok === true
          && result.operationFingerprint === await queuedEditFingerprint(current.action, current.payload);
        if (receiptById(current.id) === current && (beginning || dismissed || terminal)) {
          savePending(null, current);
          completeQueuedEditAction(current.action, current.payload,
            { ...result.result, ...result, editState: dismissed ? "dismissed" : result.editState },
            isSide ? (pane.state?.queueVersion ?? 0) : readMainSessionState().queueVersion,
            isSide ? pane : null);
          receiptNotice(current, beginning && result.editState === "editing" ? "排队消息已取回输入框"
            : dismissed ? "已结束待确认编辑，未保存、删除或重发消息" : "队列编辑完成状态已核对");
        }
      }
      return result;
    } catch (error) {
      if (session?.device.id === deviceId && queuedEditChecks.get(editId) === request) {
        request.error = error.message || "无法核对队列编辑状态";
        request.notFound = error?.code === 404;
      }
      return null;
    } finally {
      request.loading = false; request.promise = null; setQueuedEditCheckVersion(queuedEditCheckVersion + 1);
      if (session?.device.id === deviceId) refreshPane();
    }
  })();
  return request.promise;
}
export function renderQueuedEditRecoveryControls(root, threadId, editId, pane = null) {
  const isSide = Boolean(pane && !pane.primaryMain);
  const threadObj = isSide ? pane.state?.thread : undefined;
  if (!queueCapability("queueEditRecovery", threadId, threadObj)) {
    root.append(element("span", "queued-edit-recovery-text", "更新远程服务后可在此核对和结束待确认编辑。"));
    return;
  }
  const activeEdit = isSide ? getPaneEditingQueuedMessage(pane) : editingQueuedMessage;
  const activeReceipt = isSide ? (threadId ? receiptForPayload({ threadId }) : null) : pending;
  const activity = isSide && threadId ? receiptActivityForThread(threadId) : null;
  const isBusy = isSide ? Boolean(pane.composer?.state?.sending || activity?.busy) : getBusy();
  const check = queuedEditChecks.get(editId);
  const result = check?.deviceId === session.device.id ? check.result : null;
  const targetOnline = typeof backendConnected === "function" ? backendConnected(threadObj || threadId) : getConnected();
  const actions = element("div", "queued-edit-recovery-actions");
  const read = createButton({
    label: check?.loading ? "核对中…" : "核对编辑状态", accessibleLabel: "只读取本机编辑状态，不会重新保存或恢复消息",
    variant: "text", size: "sm", disabled: !targetOnline || !!check?.loading,
    onClick: () => void checkQueuedMessageEdit(threadId, editId, pane),
  });
  actions.append(read);
  const edit = (typeof queuedEditById === "function" ? queuedEditById(threadId, editId) : null) || queuedEdits.get(threadId);
  const draft = edit?.editId === editId ? edit.text : result?.draftText || "";
  if (draft) actions.append(createButton({
    label: "复制修改文字", accessibleLabel: "复制本次编辑的文字，不会发送消息",
    variant: "text", size: "sm", onClick: () => void copyText(draft),
  }));
  if (result?.canResume && activeEdit?.editId === editId
      && queuedEditActions.has(activeReceipt?.action) && activeReceipt.payload.editId === editId) {
    const resume = createButton({
      label: "继续编辑", accessibleLabel: "核对后继续本机保留的编辑，不会重发上次请求",
      variant: "text", size: "sm", disabled: !targetOnline || threadReadOnly(threadId) || isBusy || !!check?.loading,
      onClick: () => void resumePendingQueuedMessageEdit(threadId, editId, pane),
    });
    actions.append(resume);
  }
  if (result?.canDismiss) {
    const finish = createButton({
      label: "结束待确认编辑", accessibleLabel: "核对后只结束编辑标记，不会修改队列或重发消息",
      variant: "text", size: "sm", disabled: !targetOnline || threadReadOnly(threadId) || isBusy || !!check?.loading,
      onClick: () => void dismissQueuedMessageEdit(threadId, editId, pane),
    });
    actions.append(finish);
  }
  // 当 /api/read/queueEdit 返回 404（会话已删或旧服务端/重启已无记录）或核对失败无结果时，
  // 开放人工确认解除锁定入口，避免旧排队编辑回执永久死锁输入区。
  if (check?.error && !result && !check.loading) {
    const manualClear = createButton({
      label: "已人工确认",
      accessibleLabel: "确认会话和队列状态后解除待确认队列编辑锁定",
      variant: "text",
      size: "sm",
      compact: true,
      disabled: isBusy || threadReadOnly(threadId),
      onClick: async () => {
        const deviceId = session?.device?.id;
        const scope = typeof privateInputScope === "function" ? privateInputScope(session) : "";
        const generation = typeof recoveryGeneration === "number" ? recoveryGeneration : 0;
        const beforeCheck = check;
        const beforeReceipt = typeof receiptForPayload === "function"
          ? receiptForPayload({ threadId })
          : (!isSide ? pending : null);
        const activeThreadId = () => (isSide ? (pane?.threadId || "") : readMainSessionState().selectedId);
        const liveBusy = () => (isSide
          ? Boolean(pane?.composer?.state?.sending || receiptActivityForThread(threadId)?.busy)
          : getBusy());
        const body = beforeCheck.notFound
          ? "未找到该会话或编辑记录（可能已被其他端删除或服务已重启）。解除锁定不会修改队列或重发消息，需要保留的文字请先复制。"
          : "核对队列编辑状态失败。请先检查当前会话与队列状态，确认后再解除锁定；解除锁定不会修改队列或重发消息。";
        if (!await confirmAction("解除队列编辑锁定", body, "已核对，解除锁定", true)) return;
        const afterScope = typeof privateInputScope === "function" ? privateInputScope(session) : "";
        const afterGeneration = typeof recoveryGeneration === "number" ? recoveryGeneration : 0;
        if ((isSide && pane?.disposed) || activeThreadId() !== threadId
            || session?.device?.id !== deviceId || afterScope !== scope || afterGeneration !== generation
            || liveBusy() || threadReadOnly(threadId)
            || queuedEditChecks.get(editId) !== beforeCheck) return;
        const cur = typeof receiptForPayload === "function"
          ? receiptForPayload({ threadId })
          : (!isSide ? pending : null);
        if (beforeReceipt && cur?.id !== beforeReceipt.id) return;
        if (cur && queuedEditActions.has(cur.action)
            && cur.payload?.threadId === threadId && cur.payload?.editId === editId) {
          savePending(null, cur);
        }
        const existingEdit = (typeof queuedEditById === "function" ? queuedEditById(threadId, editId) : null)
          || queuedEdits.get(threadId);
        if (existingEdit?.editId === editId && typeof finishQueuedMessageEdit === "function") {
          finishQueuedMessageEdit(existingEdit);
        }
        queuedEditChecks.delete(editId);
        setQueuedEditCheckVersion(queuedEditCheckVersion + 1);
        if (isSide) { if (!pane.disposed) pane.composer?.updateComposer?.(); }
        else updateComposer();
      },
    });
    actions.append(manualClear);
  }
  root.append(actions);
  if (check?.error) root.append(element("p", "queued-edit-recovery-text", check.error));
  else if (result) root.append(element("p", "queued-edit-recovery-text", result.operationPending
    ? "本机仍在处理此次编辑，请稍后再次核对。"
    : ["committed", "canceled"].includes(result.editState)
      ? "本机已完成编辑；若当前草稿与已完成操作不同，请保留草稿后核对。"
      : result.canDismiss
      ? "无法确认上次保存或恢复是否完成。请先核对会话和当前队列；需要保留的修改请先复制。"
        : "本机编辑仍可继续，请勿重复取出原消息。"));
}
async function resumePendingQueuedMessageEdit(threadId, editId, pane = null) {
  const isSide = Boolean(pane && !pane.primaryMain);
  const current = isSide ? receiptForPayload({ threadId }) : pending;
  const deviceId = session?.device.id;
  const activeEdit = () => (isSide ? getPaneEditingQueuedMessage(pane) : editingQueuedMessage);
  const activeThreadId = () => (isSide ? (pane.threadId || "") : readMainSessionState().selectedId);
  const isBusy = () => (isSide ? Boolean(pane.composer?.state?.sending || receiptActivityForThread(threadId)?.busy) : getBusy());
  if (!queuedEditActions.has(current?.action) || current.deviceId !== deviceId
      || current.payload.threadId !== threadId || current.payload.editId !== editId
      || activeEdit()?.editId !== editId || activeThreadId() !== threadId || isBusy() || threadReadOnly(threadId)) return;
  if (!await confirmAction("继续队列编辑",
    "本机仍保留可恢复的编辑。继续只解除此页的待确认锁定，不会重发上次请求，也不会自动保存或取消；后续保存和取消仍由本机编辑标识防止重复恢复。",
    "继续编辑")) return;
  const result = await checkQueuedMessageEdit(threadId, editId, pane);
  const liveReceipt = isSide ? receiptForPayload({ threadId }) : pending;
  const threadObj = isSide ? pane.state?.thread : undefined;
  const targetOnline = typeof backendConnected === "function" ? backendConnected(threadObj || threadId) : getConnected();
  if (liveReceipt !== current || session?.device.id !== deviceId || activeThreadId() !== threadId
      || activeEdit()?.editId !== editId || !result?.canResume || !targetOnline || threadReadOnly(threadId) || isBusy()) return;
  savePending(null, current);
  if (isSide) pane.composer?.updateComposer?.();
  else updateComposer();
  focusPromptEditor(isSide ? pane.composer?.refs?.prompt : getMainPaneRef("prompt"), { intent: "user-edit" });
}
async function dismissQueuedMessageEdit(threadId, editId, pane = null) {
  const isSide = Boolean(pane && !pane.primaryMain);
  const deviceId = session?.device.id, check = queuedEditChecks.get(editId);
  const activeThreadId = () => (isSide ? (pane.threadId || "") : readMainSessionState().selectedId);
  const activeThread = () => (isSide ? (pane.state?.thread?.id === threadId ? pane.state.thread : null) : readMainSessionState().thread);
  const isBusy = () => (isSide ? Boolean(pane.composer?.state?.sending || receiptActivityForThread(threadId)?.busy) : getBusy());
  const activeReceipt = () => (isSide ? receiptForPayload({ threadId }) : pending);
  const refreshPane = () => {
    if (isSide) { if (!pane.disposed) pane.composer?.updateComposer?.(); }
    else updateComposer();
  };
  const targetOnline = typeof backendConnected === "function" ? backendConnected(activeThread() || threadId) : getConnected();
  if (!check?.result?.canDismiss || !targetOnline || threadReadOnly(threadId) || isBusy()
      || activeThreadId() !== threadId || activeThread()?.id !== threadId) return;
  const cur = activeReceipt();
  if (cur && (!queuedEditActions.has(cur.action) || cur.payload.editId !== editId
      || cur.payload.threadId !== threadId || cur.deviceId !== deviceId)) return;
  // 精简确认文字，仍要求核对、备份，并明确不改动或重发队列消息。
  if (!await confirmAction("结束待确认编辑",
    "先核对会话和队列、备份修改及附件。仅结束编辑并恢复编辑前草稿，不改动或重发队列消息。",
    "已核对，结束编辑", true)) return;
  const curAfter = activeReceipt();
  const onlineAfter = typeof backendConnected === "function" ? backendConnected(activeThread() || threadId) : getConnected();
  if (session?.device.id !== deviceId || activeThreadId() !== threadId || !onlineAfter || threadReadOnly(threadId) || isBusy()) return;
  if (curAfter && (!queuedEditActions.has(curAfter.action) || curAfter.payload.editId !== editId
      || curAfter.payload.threadId !== threadId || curAfter.deviceId !== deviceId)) return;
  const readVersion = isSide ? (pane.state?.queueVersion ?? 0) : readMainSessionState().queueVersion;
  const previousPending = curAfter;
  if (curAfter) savePending(null, curAfter);
  const owner = captureReceiptOwner({ threadId }), finishActivity = beginReceiptActivity(owner.payload);
  refreshPane();
  let dismissed = false;
  try {
    const payload = { threadId, editId, confirmed: true };
    const result = await mutate("dismissQueuedEdit", payload, { reliable: true });
    dismissed = true;
    completeQueuedEditAction("dismissQueuedEdit", payload, result, readVersion, pane);
    if (activeThreadId() === threadId) await reloadQueue(isSide ? pane : null);
    receiptNotice(owner, "已结束待确认编辑，未保存、删除或重发消息");
  } catch (error) {
    if (!dismissed && !receiptForPayload({ threadId }) && previousPending && session?.device.id === deviceId) savePending(previousPending);
    receiptNotice(owner, error.message, true);
  }
  finally { finishActivity(); refreshPane(); }
}
