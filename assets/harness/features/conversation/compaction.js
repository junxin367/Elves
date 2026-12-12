// 上下文压缩：压缩状态与回执、生命周期事件、横幅与压缩命令。

import { createButton } from "../../ui/button.js";
import { confirmAction } from "../../ui/dialog.js";
import { element } from "../../ui/dom.js";
import { notice } from "../../ui/notice.js";
import { applyQueuedSendResult, reloadThread, scheduleMessages, updateComposer } from "../../core/actions.js";
import {
  getConversationPanesForThread, notifySidePanesCompactionChanged, readMainComposerState, readMainSessionState
} from "../../core/pane-registry.js";
import { getConnected, session } from "../../core/state.js";
import { randomId } from "../../core/util.js";
import { api, operationErrorState, receiptResultState } from "../api.js";
import { modelIdentityMatches } from "../composer/model-identity.js";
import { pendingFeedbackReady } from "../composer/send-state.js";
import { captureReceiptOwner, receiptNotice } from "./receipt-context.js";
import { backendConnected, claudeNativeQueue, claudeThreadId, isAntigravity, isClaude, privateInputScope, threadReadOnly } from "../session/capabilities.js";
import { currentThreadDisplay } from "../session/thread-cache.js";

export let compactionVersion = 0;
export const compactions = new Map();
// 从会话存储恢复进行中或结果未知的上下文压缩记录。
export function restoreCompactions() {
  try {
    const stored = JSON.parse(sessionStorage.getItem("elves-compact-pending") || "[]");
    if (Array.isArray(stored)) for (const value of stored) {
      if (typeof value?.threadId !== "string" || !value.threadId
          || !["pending", "running", "unknown"].includes(value.state)) continue;
      const receiptId = typeof value.receiptId === "string" && /^[a-zA-Z0-9-]{1,100}$/.test(value.receiptId)
        ? value.receiptId : null;
      compactions.set(value.threadId, {
        state: value.state, threadId: value.threadId, receiptId,
        deviceId: typeof value.deviceId === "string" ? value.deviceId : null,
        acknowledged: value.acknowledged === true, checkPendingReceipt: value.state === "pending" && !!receiptId,
        turnId: typeof value.turnId === "string" ? value.turnId : null,
        itemId: typeof value.itemId === "string" ? value.itemId : null,
        baselineTurnId: typeof value.baselineTurnId === "string" ? value.baselineTurnId : null,
        baselineItemId: typeof value.baselineItemId === "string" ? value.baselineItemId : null,
        time: Number.isFinite(value.time) ? value.time : undefined
      });
    }
  } catch {}
}
export function normalizeCompaction(value) {
  const state = ["pending", "running", "unknown"].includes(value?.state) ? value.state : "idle";
  return {
    state,
    turnId: typeof value?.turnId === "string" ? value.turnId : null,
    itemId: typeof value?.itemId === "string" ? value.itemId : null
  };
}
export function currentCompaction(id = readMainSessionState().selectedId) {
  if (!id) return { state: "idle", turnId: null, itemId: null };
  return compactions.get(id) || (readMainSessionState().thread?.id === id ? normalizeCompaction(readMainSessionState().thread.compaction) : { state: "idle", turnId: null, itemId: null });
}
export function compactionLocked(id = readMainSessionState().selectedId) {
  return ["pending", "running", "unknown"].includes(currentCompaction(id).state);
}
export function compactionInProgress(value = currentCompaction(), id = value?.threadId || readMainSessionState().selectedId) {
  const targetThread = id && id !== readMainSessionState().selectedId && typeof getConversationPanesForThread === "function"
    ? getConversationPanesForThread(id).find(pane => pane?.state?.thread?.id === id)?.state.thread || null
    : null;
  const targetClaude = targetThread ? targetThread.backend === "claude"
    : (id && id !== readMainSessionState().selectedId && typeof claudeThreadId === "function" ? claudeThreadId(id) : isClaude());
  if (targetClaude) return value.state === "running";
  // 用户要求压缩时显示可用的停止按钮；未确认送达或结果未知的压缩不能凭本地锁定状态发起停止。
  return value.state === "running" || value.state === "pending" && (value.acknowledged || value.nativeConfirmed);
}
export function compactionQueueSendReason(id = readMainSessionState().selectedId) {
  // Claude 普通发送继续由原生实际执行状态决定是否排队；压缩回执不能阻塞聊天主流程。
  const targetThread = id && id !== readMainSessionState().selectedId && typeof getConversationPanesForThread === "function"
    ? getConversationPanesForThread(id).find(pane => pane?.state?.thread?.id === id)?.state.thread || null
    : (typeof readMainSessionState().thread !== "undefined" && readMainSessionState().thread?.id === id ? readMainSessionState().thread : null);
  const targetClaude = targetThread ? targetThread.backend === "claude"
    : (id && id !== readMainSessionState().selectedId && typeof claudeThreadId === "function" ? claudeThreadId(id) : isClaude());
  if (targetClaude && (targetThread ? targetThread.capabilities?.queue === true : claudeNativeQueue())) return "";
  // 用户要求主会话与临时侧边在已确认压缩期间均可排队；只保留回执、授权及服务能力校验。
  const current = currentCompaction(id);
  if (!compactionLocked(id)) return "";
  if (current.deviceId && current.deviceId !== session?.device.id)
    return "压缩回执属于旧设备授权，可继续编辑草稿；请重新读取或在本机核对后再发送。";
  if (current.state === "unknown")
    return "压缩结果仍待确认，可继续编辑草稿；不会自动重发压缩请求，请查回执、重新读取或在本机核对后再发送。";
  if (current.state === "pending" && !current.acknowledged && !current.nativeConfirmed)
    return "正在提交压缩请求，可继续编辑草稿。";
  if (session?.capabilities?.compactionQueueSend !== true)
    return "当前服务尚不支持压缩期间发送排队消息，可继续编辑草稿；请更新远程服务或等待压缩完成。";
  return "";
}
export function persistCompactions(required = false) {
  const stored = [...compactions.values()].filter(value => compactionLocked(value.threadId)).map(value => ({
    state: value.state, threadId: value.threadId, receiptId: value.receiptId || null,
    deviceId: value.deviceId || null, acknowledged: value.acknowledged === true,
    turnId: value.turnId || null, itemId: value.itemId || null,
    baselineTurnId: value.baselineTurnId || null, baselineItemId: value.baselineItemId || null,
    time: value.time
  }));
  try {
    if (stored.length) sessionStorage.setItem("elves-compact-pending", JSON.stringify(stored));
    else sessionStorage.removeItem("elves-compact-pending");
  } catch {
    if (required) throw new Error("无法保存压缩回执，压缩请求未提交。请允许此网页使用浏览器会话存储。");
    notice("无法保存压缩回执；请保持页面打开，并在本机核对压缩状态。", true);
  }
}
function applyCompactionToPanes(id, value) {
  const normalized = normalizeCompaction(value);
  if (typeof getConversationPanesForThread !== "function") return;
  for (const pane of getConversationPanesForThread(id, { includeMain: true })) {
    pane.applyCompaction?.(normalized, { threadId: id });
  }
}
function setCompactionState(id, value, { required = false } = {}) {
  const normalized = {
    ...value, ...normalizeCompaction(value), threadId: id,
    receiptId: typeof value?.receiptId === "string" ? value.receiptId : null,
    deviceId: typeof value?.deviceId === "string" ? value.deviceId : null,
    acknowledged: value?.acknowledged === true,
    nativeConfirmed: value?.nativeConfirmed === true,
    time: Number.isFinite(value?.time) ? value.time : Date.now(),
    baselineTurnId: typeof value?.baselineTurnId === "string" ? value.baselineTurnId : null,
    baselineItemId: typeof value?.baselineItemId === "string" ? value.baselineItemId : null
  };
  const previous = compactions.get(id);
  compactions.set(id, normalized);
  try {
    persistCompactions(required);
  } catch (error) {
    // 回执未能持久保存时请求不会提交，内存占位也必须回退，不能把输入区永久锁在“压缩中”。
    if (previous) compactions.set(id, previous);
    else compactions.delete(id);
    throw error;
  }
  ++compactionVersion;
  applyCompactionToPanes(id, normalized);
  return normalized;
}
function compactionAdvanced(current, projection) {
  if (!projection.itemId && !projection.turnId) return false;
  return projection.itemId !== current.baselineItemId || projection.turnId !== current.baselineTurnId;
}
export function reconcileCompaction(id, value) {
  const projection = normalizeCompaction(value), current = compactions.get(id);
  if (projection.state !== "idle") {
    if (current?.state === "running" && projection.state === "pending") {
      applyCompactionToPanes(id, current);
      return current;
    }
    return setCompactionState(id, {
      ...current, ...projection,
      turnId: projection.turnId || (projection.itemId && projection.itemId === current?.itemId ? current.turnId : null),
      // 原生读取确认的 pending 与本页尚未送达的请求分开，不能改写回执确认状态。
      nativeConfirmed: current?.nativeConfirmed === true
        || !current?.receiptId || compactionAdvanced(current, projection)
    });
  }
  if (!current || current.state === "idle" || !current.receiptId || current.state === "running"
      || current.acknowledged || compactionAdvanced(current, projection)) {
    return setCompactionState(id, projection);
  }
  applyCompactionToPanes(id, current);
  return current;
}
// 用户要求（2026-12-07）：彻底去除输入区正常压缩及与正文/占位符/按钮提示重复的横幅（不采用屏蔽方式），
// 主会话与侧边会话统一复用此函数；仅在旧设备授权异常或回执结果未知/待确认需要人工核对解锁时渲染恢复横幅。
export function renderCompactionBanner(root, id, compaction, options = null) {
  if (!id || !compaction || !compactionLocked(id)) return;
  const unavailable = !!(compaction.deviceId && session?.device?.id && compaction.deviceId !== session.device.id);
  const paneThread = options?.thread !== undefined
    ? options.thread
    : (readMainSessionState().thread?.id === id ? readMainSessionState().thread : null);
  const targetClaude = typeof options?.isClaude === "boolean"
    ? options.isClaude
    : (paneThread ? paneThread.backend === "claude" : isClaude());
  // 用户要求：Claude 已受理、尚未开始不是异常，空闲多久都不提示；真实结果未知或授权异常仍保留恢复入口。
  if (!unavailable && targetClaude && compaction.state === "pending"
      && paneThread?.nativeCommands?.some(command => command.name === "compact" && command.state === "pending")) return;
  const sendReason = compactionQueueSendReason(id);
  const awaitingReceipt = compaction.state === "unknown"
    || compaction.state === "pending" && !compaction.acknowledged && !compaction.nativeConfirmed;
  if (!unavailable && awaitingReceipt && !pendingFeedbackReady(compaction)) return;
  const message = unavailable
    ? `${sendReason}不会自动重发压缩请求。`
    : awaitingReceipt
      ? "正在确认压缩结果。"
      : "";
  if (!message) return;
  const compactButtons = options?.compactButtons === true;
  const targetOnline = typeof backendConnected === "function" ? backendConnected(id) : getConnected();
  const box = element("div", "pending-banner", message);
  if (!unavailable && compaction.receiptId && ["pending", "unknown"].includes(compaction.state)) {
    const check = createButton({
      label: "查回执", accessibleLabel: "只查询压缩请求回执，不会重新提交", variant: "text", size: "sm",
      ...(compactButtons ? { compact: true } : {}),
      disabled: !targetOnline, onClick: () => void resolveCompactionReceipt(id),
    });
    box.append(check);
  }
  const reloadHandler = typeof options?.onReload === "function" ? options.onReload : () => recoverCompaction(id);
  const canReload = typeof options?.canReload === "boolean" ? options.canReload : readMainSessionState().selectedId === id;
  const reload = createButton({
    label: "重新读取", accessibleLabel: "从原生会话重新读取压缩状态", variant: "text", size: "sm",
    ...(compactButtons ? { compact: true } : {}),
    disabled: !targetOnline || !canReload, onClick: () => void reloadHandler(),
  });
  box.append(reload);
  if (unavailable || compaction.state === "unknown") {
    box.append(createButton({
      label: "已人工确认", accessibleLabel: "确认在本机核对后解除压缩锁定", variant: "text", size: "sm",
      ...(compactButtons ? { compact: true } : {}),
      onClick: async () => {
        const current = compactions.get(id);
        if (await confirmAction("解除压缩锁定", "请先检查本机原生会话。解除锁定不会重新压缩；仅在已确认压缩已完成或未执行后继续。", "已核对，解除锁定", true)
            && compactions.get(id) === current) {
          setCompactionState(id, { state: "idle", turnId: current?.turnId, itemId: current?.itemId });
          updateComposer();
          if (readMainSessionState().selectedId === id && typeof scheduleMessages === "function") scheduleMessages();
          if (typeof notifySidePanesCompactionChanged === "function") notifySidePanesCompactionChanged(id);
          options?.onUnlocked?.();
        }
      },
    }));
  }
  root.append(box);
}
async function applyCompactionReceipt(id, receiptId, receipt) {
  const current = compactions.get(id);
  if (!current || current.receiptId !== receiptId || current.state === "idle"
      || current.deviceId && current.deviceId !== session?.device.id) return;
  receipt = { ...receipt, state: receiptResultState(receipt) };
  const scope = privateInputScope(session);
  const refresh = async () => {
    if (privateInputScope(session) !== scope) return;
    if (readMainSessionState().selectedId === id) {
      try { await reloadThread(); }
      catch (error) {
        // 压缩受理与后续读取分开处理；读取失败不能把已确认回执倒退成送达未知。
        if (readMainSessionState().selectedId === id && privateInputScope(session) === scope)
          notice(`压缩回执已确认，但会话状态读取失败：${error.message}`, true);
      }
    }
    if (typeof getConversationPanesForThread === "function") {
      for (const pane of getConversationPanesForThread(id)) {
        if (!pane.disposed && pane.visible) void pane.reloadThread?.().catch(() => {});
      }
    }
  };
  const syncUi = () => {
    updateComposer();
    if (typeof notifySidePanesCompactionChanged === "function") notifySidePanesCompactionChanged(id);
  };
  if (receipt.state === "pending") {
    current.checkPendingReceipt = true;
    syncUi();
    return;
  }
  if (receipt.state === "unknown") {
    // 已看见同次原生开始时，未知的只是送达回执；保留回执身份，不撤销正在执行的事实。
    if (current.state === "running" && current.liveItemId && current.liveItemId === current.itemId) return;
    setCompactionState(id, { ...current, state: "unknown" });
    syncUi();
    return;
  }
  const notifyCompactionError = message => {
    if (typeof receiptNotice === "function" && typeof captureReceiptOwner === "function") {
      receiptNotice(captureReceiptOwner({ threadId: id }), message, true);
    } else {
      notice(message, true);
    }
  };
  if (receipt.state === "failed") {
    setCompactionState(id, { state: "idle", turnId: current.turnId, itemId: current.itemId });
    notifyCompactionError(receipt.result?.message || "原生压缩请求未完成");
    syncUi();
    await refresh();
    return;
  }
  if (receipt.state !== "completed") {
    setCompactionState(id, { ...current, state: "unknown" });
    notifyCompactionError("压缩回执状态无法识别。不会自动重发，请在本机核对。");
    syncUi();
    return;
  }
  if (receipt.result?.deliveryState === "queued") {
    // 用户要求执行中手动压缩与消息共用队列；入队只确认等待，不能提前锁定压缩或向正文插入压缩事件。
    if (current.state !== "running" && !current.nativeConfirmed)
      setCompactionState(id, { state: "idle", turnId: current.baselineTurnId, itemId: current.baselineItemId });
    syncUi();
    if (session?.capabilities?.compactionItemEvents && getConnected() && readMainSessionState().selectedId === id) {
      // 入队只同步队列，不为一个队列标记重新下载历史；旧服务仍按原方式核对。
      applyQueuedSendResult(id, { ...receipt.result, queueSyncPending: true }, null);
      return;
    }
    await refresh();
    return;
  }
  const acknowledged = setCompactionState(id, { ...current, acknowledged: true });
  if (receipt.result?.compaction) reconcileCompaction(id, receipt.result.compaction);
  syncUi();
  const latest = compactions.get(id);
  if (latest?.receiptId !== acknowledged.receiptId) return;
  const expected = receipt.result?.nativeCommand?.id || receipt.result?.compaction?.itemId;
  // 只有同次在线条目才证明客户端已看到开始；pending、入队或 running 回执本身都不是正文证据。
  const seen = value => value?.state === "running" && value.liveItemId && value.liveItemId === value.itemId
    && (!expected || expected === "pending-manual-context-compaction" || expected === value.liveItemId);
  if (seen(latest)) return;
  if (session?.capabilities?.compactionItemEvents && getConnected() && readMainSessionState().selectedId === id
      && ["pending", "running"].includes(latest.state)) {
    if (latest.startReadScheduled) return;
    latest.startReadScheduled = true;
    const selection = readMainSessionState().selectionVersion;
    // 原生开始事件可能晚于受理。给小事件 3 秒先到，漏事件才补一次只读历史；不延迟渲染、不重发压缩。
    setTimeout(() => {
      const value = compactions.get(id);
      if (value?.receiptId !== receiptId) return;
      delete value.startReadScheduled;
      if (getConnected() && selection === readMainSessionState().selectionVersion && !seen(value)) void refresh();
    }, 3000);
    return;
  }
  await refresh();
}
const compactionReceiptChecks = new Set();
export function checkPendingCompactionReceipt(id) {
  const current = compactions.get(id);
  // 只在服务已答 pending 或重新打开后借既有连接探测读取原回执；正常的压缩 POST 还在途时不发额外查询。
  if (current?.checkPendingReceipt && current.state === "pending" && !current.nativeConfirmed && !current.acknowledged
      && current.deviceId === session?.device?.id) return resolveCompactionReceipt(id, { background: true });
}
export async function resolveCompactionReceipt(id, { background = false } = {}) {
  const current = compactions.get(id);
  const targetOnline = typeof backendConnected === "function" ? backendConnected(id) : getConnected();
  if (!current?.receiptId || !session || !targetOnline) return;
  if (current.deviceId && current.deviceId !== session.device.id) {
    notice("压缩回执属于旧设备授权。请在本机核对后人工解除锁定。", true);
    return;
  }
  if (compactionReceiptChecks.has(current.receiptId)) return;
  compactionReceiptChecks.add(current.receiptId);
  const scope = privateInputScope(session);
  try {
    const receipt = await api(`/api/receipts/${current.receiptId}`, undefined, undefined, undefined,
      background ? { resourcePriority: "background" } : undefined);
    const hasSidePane = typeof getConversationPanesForThread === "function"
      && getConversationPanesForThread(id).some(pane => !pane.disposed);
    if (privateInputScope(session) !== scope || background && readMainSessionState().selectedId !== id && !hasSidePane) return;
    await applyCompactionReceipt(id, current.receiptId, receipt);
  } catch (error) {
    const latest = compactions.get(id);
    const hasSidePane = typeof getConversationPanesForThread === "function"
      && getConversationPanesForThread(id).some(pane => !pane.disposed);
    if (privateInputScope(session) !== scope || latest?.receiptId !== current.receiptId
        || background && (readMainSessionState().selectedId !== id && !hasSidePane || latest.state !== "pending" || latest.acknowledged || latest.nativeConfirmed)) return;
    if (latest.state === "pending" && !latest.acknowledged && !latest.nativeConfirmed)
      setCompactionState(id, { ...latest, state: "unknown" });
    if (readMainSessionState().selectedId === id) updateComposer();
    if (typeof notifySidePanesCompactionChanged === "function") notifySidePanesCompactionChanged(id);
    // 真正未知由原压缩区域提示一次，读取失败不再叠加一条“请查回执”通知。
  } finally { compactionReceiptChecks.delete(current.receiptId); }
}
async function recoverCompaction(id) {
  if (!getConnected() || readMainSessionState().selectedId !== id) return;
  const scope = privateInputScope(session);
  const owner = typeof captureReceiptOwner === "function" ? captureReceiptOwner({ threadId: id }) : null;
  try {
    await reloadThread();
    // 切换会话或更换授权后不再弹出原会话的压缩状态提示，防止跨会话串显。
    if (privateInputScope(session) !== scope || readMainSessionState().selectedId !== id) return;
    const reason = compactionQueueSendReason(id);
    const message = compactionLocked(id)
      ? reason || "压缩尚未结束，可继续编辑并发送普通消息到原生队列，压缩完成后执行。"
      : "已确认压缩结束，可以继续发送消息。";
    if (owner && typeof receiptNotice === "function") receiptNotice(owner, message, !!reason);
    else notice(message, !!reason);
  } catch (error) {
    if (error?.name === "AbortError" || privateInputScope(session) !== scope) return;
    const message = `重新读取压缩状态失败：${error.message}`;
    if (owner && typeof receiptNotice === "function") receiptNotice(owner, message, true);
    else if (readMainSessionState().selectedId === id) notice(message, true);
  }
  if (readMainSessionState().selectedId === id) updateComposer();
}
// 用户要求压缩与发送消息、/goal 一样触发所选模型切换：菜单里选的模型和思考深度只是本地选择，
// 不随压缩请求带上就不会切到 CLI，压缩会沿用旧模型而界面仍显示新选择。
// Claude 与 Antigravity 均支持服务端压缩前先应用所选模型/思考深度（分别对应 claude_controls.rs 与 antigravity/mod.rs::start_compaction），
// 仅在选择与会话当前设置不同时带上（同值切换是空操作，不应因模型目录暂不可用而阻断压缩）；
// 切换了模型时思考深度一并带上，避免服务端按“换模型即清空深度”处理而与界面显示不一致。
export function compactionModelChoice({
  backend = null,
  display = null,
  selectedModel: chosenModel = undefined,
  selectedEffort: chosenEffort = undefined
} = {}) {
  const effectiveBackend = backend || (isClaude() ? "claude" : (typeof isAntigravity === "function" && isAntigravity()) ? "antigravity" : "codex");
  if (effectiveBackend !== "claude" && effectiveBackend !== "antigravity") return null;
  const targetDisplay = display || currentThreadDisplay();
  const composerState = readMainComposerState();
  const selModel = chosenModel !== undefined ? chosenModel : composerState.selectedModel;
  const selEffort = chosenEffort !== undefined ? chosenEffort : composerState.selectedEffort;
  const model = selModel && !modelIdentityMatches(selModel, targetDisplay?.model) ? selModel : "";
  const reasoningEffort = selEffort && (model || selEffort !== (targetDisplay?.reasoningEffort || ""))
    ? selEffort : "";
  return model || reasoningEffort ? { model, reasoningEffort } : null;
}
// 统一会话面板压缩入口：完全接入 compaction.js 独立压缩状态机与 elves-compact-pending 持久化，
// 支持主会话与侧边会话共用，回传 onAccepted 供面板按模型选择版本清理本地覆盖并同步 AGY 原生模型/深度。
export async function compactContextForThread(id, targetThread, { choice = null, onAccepted = null } = {}) {
  const targetOnline = typeof backendConnected === "function" ? backendConnected(targetThread || id) : getConnected();
  if (!id || !targetThread || targetThread.id !== id || threadReadOnly(id) || !targetOnline || compactionLocked(id)) return;
  const scope = privateInputScope(session);
  if (!scope) return;
  const baseline = normalizeCompaction(targetThread.compaction), receiptId = randomId();
  try {
    setCompactionState(id, {
      state: "pending", receiptId, deviceId: session.device.id, acknowledged: false,
      turnId: null, itemId: null, baselineTurnId: baseline.turnId, baselineItemId: baseline.itemId
    }, { required: true });
  } catch (error) {
    notice(error.message, true);
    return;
  }
  if (readMainSessionState().selectedId === id) updateComposer();
  if (typeof notifySidePanesCompactionChanged === "function") notifySidePanesCompactionChanged(id);
  try {
    const receipt = await api("/api/action/compact", {
      threadId: id,
      ...(choice?.model ? { model: choice.model } : {}),
      ...(choice?.reasoningEffort ? { reasoningEffort: choice.reasoningEffort } : {})
    }, receiptId);
    if (privateInputScope(session) !== scope) return;
    if (receipt.state === "completed" && receipt.result?.ok !== false) {
      onAccepted?.(receipt);
    }
    await applyCompactionReceipt(id, receiptId, receipt);
  } catch (error) {
    if (privateInputScope(session) !== scope) return;
    const current = compactions.get(id);
    if (current?.receiptId !== receiptId) return;
    if (operationErrorState(error) === "failed") {
      setCompactionState(id, { state: "idle", turnId: current.turnId, itemId: current.itemId });
      // 绑定会话归属再提示，避免切去其他会话后弹出原会话的压缩失败提示；切回原会话时由 receiptNotice 补显。
      if (typeof receiptNotice === "function" && typeof captureReceiptOwner === "function") {
        receiptNotice(captureReceiptOwner({ threadId: id }), error.message, true);
      } else {
        notice(error.message, true);
      }
    } else {
      if (current.state === "running" && current.liveItemId && current.liveItemId === current.itemId) return;
      setCompactionState(id, { ...current, state: "unknown" });
    }
  } finally {
    if (readMainSessionState().selectedId === id) updateComposer();
    if (typeof notifySidePanesCompactionChanged === "function") notifySidePanesCompactionChanged(id);
  }
}
function compactionEventMatches(current, item, turnId, completed = false) {
  if (!current || current.state === "idle") return true;
  // 未取得本次原生身份时，任意旧完成事件都不能确认本次请求；等待开始事件、同次回执或重新读取。
  if (completed && current.receiptId && !current.turnId
      && (!current.itemId || current.itemId === "pending-manual-context-compaction")) return false;
  // 新请求尚未取得原生身份时，上一条压缩的迟到完成事件不能代替本次回执或提前解除防重锁。
  if (current.receiptId && !current.itemId && !current.turnId && current.baselineItemId
      && item?.id === current.baselineItemId && turnId === current.baselineTurnId) return false;
  if (current.itemId && current.itemId !== "pending-manual-context-compaction"
      && item?.id && current.itemId !== item.id) return false;
  if (current.turnId && turnId && current.turnId !== turnId) return false;
  return !(current.receiptId && !current.turnId && (!current.itemId || current.itemId === "pending-manual-context-compaction")
    && item?.source === "automatic");
}
export function receiveCompactionLifecycle(event, params) {
  const id = params.threadId;
  if (typeof id !== "string" || !id) return;
  const turnId = params.turnId || params.turn?.id || null;
  const items = params.item?.type === "contextCompaction" ? [params.item]
    : (params.turn?.items || []).filter(item => item?.type === "contextCompaction");
  const isTurnCompleted = event.method === "turn/completed";
  let current = compactions.get(id), changed = false, completed = false, failed = false;
  for (const item of items) {
    const status = typeof item.status === "string" ? item.status : item.status?.type;
    const itemCompleted = event.method === "item/completed" || item.completed === true
      || ["completed", "failed", "interrupted", "cancelled", "canceled"].includes(status);
    const sameSettledItem = current?.state === "idle" && current.itemId === item.id
      && (!current.turnId || current.turnId === turnId);
    if (!itemCompleted && sameSettledItem) continue;
    // 普通轮次结束时，turn.items 可能携带该轮早先已结算或刚由 item/completed 结算过的同项压缩记录，避免重复结算与重复提示。
    if (isTurnCompleted && itemCompleted && sameSettledItem) continue;
    if (!compactionEventMatches(current, item, turnId, itemCompleted)) continue;
    if (itemCompleted) {
      setCompactionState(id, { state: "idle", turnId, itemId: item.id });
      current = compactions.get(id); changed = true; completed = true;
      if (status === "failed") failed = true;
    } else if (event.method === "item/started" || item.completed === false) {
      current = setCompactionState(id, { ...current, state: "running", nativeConfirmed: true,
        turnId, itemId: item.id, liveItemId: item.id, independentLifecycle: item.remoteCompactionLifecycle === true });
      changed = true;
    }
  }
  // Claude 手动压缩可挂在已经回复完的轮次后；结束正文轮次本身不是独立压缩操作的终态。
  if (!completed && isTurnCompleted && current?.state === "running" && !current.independentLifecycle
      && current.turnId && current.turnId === turnId) {
    setCompactionState(id, { state: "idle", turnId, itemId: current.itemId });
    changed = true; completed = true;
    // 仅当进行中且尚未收到条目终态的压缩随所属轮次失败结束时，才按 turn.status 判压缩失败；
    // 轮次内早先已完成的自动/手动压缩项（如 AGY 自动压缩后同轮因 ACP 退出失败）不得因整轮失败误报“上下文压缩失败”。
    if (params.turn?.status === "failed") failed = true;
  }
  if (changed && typeof notifySidePanesCompactionChanged === "function") notifySidePanesCompactionChanged(id);
  if (changed && readMainSessionState().selectedId === id) {
    updateComposer();
  }
  if (changed && completed && failed) {
    // 实时事件与回执保持一致：成功结束静默更新，失败按线程归属提示，不串显到其他会话。
    if (typeof receiptNotice === "function" && typeof captureReceiptOwner === "function") {
      receiptNotice(captureReceiptOwner({ threadId: id }), "上下文压缩失败，请查看原生会话。", true);
    } else if (readMainSessionState().selectedId === id) {
      notice("上下文压缩失败，请查看原生会话。", true);
    }
  }
}
export async function manuallyUnlockCompaction(id) {
  const current = compactions.get(id);
  if (!current || !compactionLocked(id)) return false;
  if (!await confirmAction(
    "解除压缩锁定",
    "请先检查本机原生会话。解除锁定不会重新压缩；仅在已确认压缩已完成或未执行后继续。",
    "已核对，解除锁定",
    true
  )) return false;
  if (compactions.get(id) !== current) return false;
  setCompactionState(id, { state: "idle", turnId: current?.turnId, itemId: current?.itemId });
  updateComposer();
  if (readMainSessionState().selectedId === id && typeof scheduleMessages === "function") scheduleMessages();
  if (typeof notifySidePanesCompactionChanged === "function") notifySidePanesCompactionChanged(id);
  return true;
}
