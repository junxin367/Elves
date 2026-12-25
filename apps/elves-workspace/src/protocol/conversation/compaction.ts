import { confirmAction, notice } from "../ui/host-hooks";
import { applyQueuedSendResult, reloadThread, scheduleMessages, updateComposer } from "../core/actions";
import { getConversationPanesForThread, notifySidePanesCompactionChanged, readMainComposerState, readMainSessionState } from "../core/pane-registry";
import { getConnected, session } from "../core/state";
import { randomId } from "../core/util";
import { api, operationErrorState, receiptResultState } from "../api";
import { modelIdentityMatches } from "../composer/model-identity";
import { captureReceiptOwner, receiptNotice } from "./receipt-context";
import { backendConnected, claudeNativeQueue, claudeThreadId, isAntigravity, isClaude, privateInputScope, threadReadOnly } from "../session/capabilities";
import { currentThreadDisplay } from "../session/thread-cache";

// 上下文压缩：压缩状态与回执、生命周期事件、横幅与压缩命令。

export let compactionVersion: any = 0;
export const compactions = new Map<any, any>();
// 从会话存储恢复进行中或结果未知的上下文压缩记录。
export function restoreCompactions(): any {
  try {
    const stored: any = JSON.parse(sessionStorage.getItem("elves-compact-pending") || "[]");
    if (Array.isArray(stored))
      for (const value of stored) {
        if (typeof value?.threadId !== "string" || !value.threadId || !["pending", "running", "unknown"].includes(value.state)) continue;
        const receiptId: any = typeof value.receiptId === "string" && /^[a-zA-Z0-9-]{1,100}$/.test(value.receiptId) ? value.receiptId : null;
        compactions.set(value.threadId, {
          state: value.state,
          threadId: value.threadId,
          receiptId,
          deviceId: typeof value.deviceId === "string" ? value.deviceId : null,
          acknowledged: value.acknowledged === true,
          checkPendingReceipt: value.state === "pending" && !!receiptId,
          turnId: typeof value.turnId === "string" ? value.turnId : null,
          itemId: typeof value.itemId === "string" ? value.itemId : null,
          baselineTurnId: typeof value.baselineTurnId === "string" ? value.baselineTurnId : null,
          baselineItemId: typeof value.baselineItemId === "string" ? value.baselineItemId : null,
          time: Number.isFinite(value.time) ? value.time : undefined,
        });
      }
  } catch {}
}
export function normalizeCompaction(value?: any): any {
  const state: any = ["pending", "running", "unknown"].includes(value?.state) ? value.state : "idle";
  return {
    state,
    turnId: typeof value?.turnId === "string" ? value.turnId : null,
    itemId: typeof value?.itemId === "string" ? value.itemId : null,
  };
}
export function currentCompaction(id: any = readMainSessionState().selectedId): any {
  if (!id) return { state: "idle", turnId: null, itemId: null };
  return (
    compactions.get(id) ||
    (readMainSessionState().thread?.id === id ? normalizeCompaction(readMainSessionState().thread.compaction) : { state: "idle", turnId: null, itemId: null })
  );
}
export function compactionLocked(id: any = readMainSessionState().selectedId): any {
  return ["pending", "running", "unknown"].includes(currentCompaction(id).state);
}
export function compactionInProgress(value: any = currentCompaction(), id: any = value?.threadId || readMainSessionState().selectedId): any {
  const targetThread: any =
    id && id !== readMainSessionState().selectedId
      ? getConversationPanesForThread(id).find((pane: any) => pane?.state?.thread?.id === id)?.state.thread || null
      : null;
  const targetClaude: any = targetThread ? targetThread.backend === "claude" : id && id !== readMainSessionState().selectedId ? claudeThreadId(id) : isClaude();
  if (targetClaude) return value.state === "running";
  // 用户要求压缩时显示可用的停止按钮；未确认送达或结果未知的压缩不能凭本地锁定状态发起停止。
  return value.state === "running" || (value.state === "pending" && (value.acknowledged || value.nativeConfirmed));
}
// 用户要求（2026-12-25）：多实例（Codex、Claude、Antigravity）同一压缩状态下使用完全一致的简短描述，
// 避免与事件行标题重复，并集中维护，禁止在多个模块重复拷贝文案。
export const COMPACTION_COPY = {
  queueOldDevice: "压缩回执属旧设备授权，请核对后再发送。",
  queueUnknown: "压缩结果待确认，不会自动重发，请核对后再发送。",
  queuePending: "正在提交压缩，可先编辑草稿。",
  queueUnsupported: "服务不支持压缩期间排队，请更新或等待完成。",
  queueAllowed: "可继续发送，消息将排队至压缩完成后执行。",
  stopping: "已请求停止，等待原生结束。",
  completed: "已缩短较早上下文。",
  failed: "未完成，请查看原生会话错误。",
  interrupted: "未确认成功完成。",
  noop: "原生确认无需执行。",
  unknown: "不会自动重发，请重新读取原生状态。",
  fallback: "未收到完成状态，请以原生会话为准。",
  bannerOldDevice: "压缩回执属旧设备授权，不会自动重发，请核对后解锁。",
  bannerUnknown: "压缩结果待确认，不会自动重发，请查回执或核对后解锁。",
  bannerPending: "正在确认压缩结果。",
  bannerRunning: "正在压缩上下文。",
  recoveredIdle: "已确认压缩结束，可以继续发送。",
} as const;

export function resolveCompactionQueueBlockReason(input: {
  readonly isClaudeWithNativeQueue?: boolean;
  readonly deviceId?: string | null;
  readonly currentDeviceId?: string | null;
  readonly requireKnownCurrentDevice?: boolean;
  readonly state?: string | null;
  readonly acknowledged?: boolean;
  readonly nativeConfirmed?: boolean;
  readonly compactionQueueSendSupported?: boolean;
}): string {
  if (input.isClaudeWithNativeQueue) return "";
  if (
    input.deviceId &&
    (input.requireKnownCurrentDevice ? Boolean(input.currentDeviceId) && input.deviceId !== input.currentDeviceId : input.deviceId !== input.currentDeviceId)
  ) {
    return COMPACTION_COPY.queueOldDevice;
  }
  if (input.state === "unknown") return COMPACTION_COPY.queueUnknown;
  if (input.state === "pending" && !input.acknowledged && !input.nativeConfirmed) {
    return COMPACTION_COPY.queuePending;
  }
  if (input.compactionQueueSendSupported !== true) return COMPACTION_COPY.queueUnsupported;
  return "";
}

export function compactionQueueSendReason(id: any = readMainSessionState().selectedId): any {
  // Claude 普通发送继续由原生实际执行状态决定是否排队；压缩回执不能阻塞聊天主流程。
  const targetThread: any =
    id && id !== readMainSessionState().selectedId
      ? getConversationPanesForThread(id).find((pane: any) => pane?.state?.thread?.id === id)?.state.thread || null
      : typeof readMainSessionState().thread !== "undefined" && readMainSessionState().thread?.id === id
        ? readMainSessionState().thread
        : null;
  const targetClaude: any = targetThread ? targetThread.backend === "claude" : id && id !== readMainSessionState().selectedId ? claudeThreadId(id) : isClaude();
  const isClaudeWithNativeQueue: boolean = Boolean(targetClaude && (targetThread ? targetThread.capabilities?.queue === true : claudeNativeQueue()));
  if (isClaudeWithNativeQueue) return "";
  // 用户要求主会话与临时侧边在已确认压缩期间均可排队；只保留回执、授权及服务能力校验。
  const current: any = currentCompaction(id);
  if (!compactionLocked(id)) return "";
  return resolveCompactionQueueBlockReason({
    isClaudeWithNativeQueue,
    deviceId: current.deviceId,
    currentDeviceId: session?.device.id,
    state: current.state,
    acknowledged: current.acknowledged,
    nativeConfirmed: current.nativeConfirmed,
    compactionQueueSendSupported: session?.capabilities?.compactionQueueSend === true,
  });
}
export function persistCompactions(required: any = false): any {
  const stored: any = [...compactions.values()]
    .filter((value: any) => compactionLocked(value.threadId))
    .map((value: any) => ({
      state: value.state,
      threadId: value.threadId,
      receiptId: value.receiptId || null,
      deviceId: value.deviceId || null,
      acknowledged: value.acknowledged === true,
      turnId: value.turnId || null,
      itemId: value.itemId || null,
      baselineTurnId: value.baselineTurnId || null,
      baselineItemId: value.baselineItemId || null,
      time: value.time,
    }));
  try {
    if (stored.length) sessionStorage.setItem("elves-compact-pending", JSON.stringify(stored));
    else sessionStorage.removeItem("elves-compact-pending");
  } catch {
    if (required) throw new Error("无法保存压缩回执，压缩请求未提交。请允许此网页使用浏览器会话存储。");
    notice("无法保存压缩回执；请保持页面打开，并在本机核对压缩状态。", true);
  }
}
function applyCompactionToPanes(id?: any, value?: any): any {
  const normalized: any = normalizeCompaction(value);
  for (const pane of getConversationPanesForThread(id, { includeMain: true })) {
    pane.applyCompaction?.(normalized, { threadId: id });
  }
}
function setCompactionState(id?: any, value?: any, { required = false }: any = {}): any {
  const normalized: any = {
    ...value,
    ...normalizeCompaction(value),
    threadId: id,
    receiptId: typeof value?.receiptId === "string" ? value.receiptId : null,
    deviceId: typeof value?.deviceId === "string" ? value.deviceId : null,
    acknowledged: value?.acknowledged === true,
    nativeConfirmed: value?.nativeConfirmed === true,
    time: Number.isFinite(value?.time) ? value.time : Date.now(),
    baselineTurnId: typeof value?.baselineTurnId === "string" ? value.baselineTurnId : null,
    baselineItemId: typeof value?.baselineItemId === "string" ? value.baselineItemId : null,
  };
  const previous: any = compactions.get(id);
  compactions.set(id, normalized);
  try {
    persistCompactions(required);
  } catch (error: any) {
    // 回执未能持久保存时请求不会提交，内存占位也必须回退，不能把输入区永久锁在“压缩中”。
    if (previous) compactions.set(id, previous);
    else compactions.delete(id);
    throw error;
  }
  ++compactionVersion;
  applyCompactionToPanes(id, normalized);
  return normalized;
}
function compactionAdvanced(current?: any, projection?: any): any {
  if (!projection.itemId && !projection.turnId) return false;
  return projection.itemId !== current.baselineItemId || projection.turnId !== current.baselineTurnId;
}
export function reconcileCompaction(id?: any, value?: any): any {
  const projection: any = normalizeCompaction(value),
    current: any = compactions.get(id);
  if (projection.state !== "idle") {
    if (current?.state === "running" && projection.state === "pending") {
      applyCompactionToPanes(id, current);
      return current;
    }
    return setCompactionState(id, {
      ...current,
      ...projection,
      turnId: projection.turnId || (projection.itemId && projection.itemId === current?.itemId ? current.turnId : null),
      // 原生读取确认的 pending 与本页尚未送达的请求分开，不能改写回执确认状态。
      nativeConfirmed: current?.nativeConfirmed === true || !current?.receiptId || compactionAdvanced(current, projection),
    });
  }
  if (
    !current ||
    current.state === "idle" ||
    !current.receiptId ||
    current.state === "running" ||
    current.acknowledged ||
    compactionAdvanced(current, projection)
  ) {
    return setCompactionState(id, projection);
  }
  applyCompactionToPanes(id, current);
  return current;
}
// 用户要求（2026-12-07）：彻底去除输入区正常压缩及与正文/占位符/按钮提示重复的横幅（不采用屏蔽方式），
// 主会话与侧边会话统一复用此函数；仅在旧设备授权异常或回执结果未知/待确认需要人工核对解锁时渲染恢复横幅。
async function applyCompactionReceipt(id?: any, receiptId?: any, receipt?: any): Promise<any> {
  const current: any = compactions.get(id);
  if (!current || current.receiptId !== receiptId || current.state === "idle" || (current.deviceId && current.deviceId !== session?.device.id)) return;
  receipt = { ...receipt, state: receiptResultState(receipt) };
  const scope: any = privateInputScope(session);
  const refresh = async () => {
    if (privateInputScope(session) !== scope) return;
    if (readMainSessionState().selectedId === id) {
      try {
        await reloadThread();
      } catch (error: any) {
        // 压缩受理与后续读取分开处理；读取失败不能把已确认回执倒退成送达未知。
        if (readMainSessionState().selectedId === id && privateInputScope(session) === scope && error?.name !== "AbortError")
          notice(`压缩回执已确认，但会话状态读取失败：${error.message}`, true);
      }
    }
    for (const pane of getConversationPanesForThread(id)) {
      if (!pane.disposed && pane.visible) void pane.reloadThread?.().catch(() => {});
    }
  };
  const syncUi = () => {
    updateComposer();
    notifySidePanesCompactionChanged(id);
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
  const notifyCompactionError = (message: any) => {
    receiptNotice(captureReceiptOwner({ threadId: id }), message, true);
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
  const acknowledged: any = setCompactionState(id, { ...current, acknowledged: true });
  if (receipt.result?.compaction) reconcileCompaction(id, receipt.result.compaction);
  syncUi();
  const latest: any = compactions.get(id);
  if (latest?.receiptId !== acknowledged.receiptId) return;
  const expected: any = receipt.result?.nativeCommand?.id || receipt.result?.compaction?.itemId;
  // 只有同次在线条目才证明客户端已看到开始；pending、入队或 running 回执本身都不是正文证据。
  const seen = (value: any) =>
    value?.state === "running" &&
    value.liveItemId &&
    value.liveItemId === value.itemId &&
    (!expected || expected === "pending-manual-context-compaction" || expected === value.liveItemId);
  if (seen(latest)) return;
  if (
    session?.capabilities?.compactionItemEvents &&
    getConnected() &&
    readMainSessionState().selectedId === id &&
    ["pending", "running"].includes(latest.state)
  ) {
    if (latest.startReadScheduled) return;
    latest.startReadScheduled = true;
    const selection: any = readMainSessionState().selectionVersion;
    // 原生开始事件可能晚于受理。给小事件 3 秒先到，漏事件才补一次只读历史；不延迟渲染、不重发压缩。
    setTimeout(() => {
      const value: any = compactions.get(id);
      if (value?.receiptId !== receiptId) return;
      delete value.startReadScheduled;
      if (getConnected() && selection === readMainSessionState().selectionVersion && !seen(value)) void refresh();
    }, 3000);
    return;
  }
  await refresh();
}
const compactionReceiptChecks = new Set<any>();
export function checkPendingCompactionReceipt(id?: any): any {
  const current: any = compactions.get(id);
  // 只在服务已答 pending 或重新打开后借既有连接探测读取原回执；正常的压缩 POST 还在途时不发额外查询。
  if (
    current?.checkPendingReceipt &&
    current.state === "pending" &&
    !current.nativeConfirmed &&
    !current.acknowledged &&
    current.deviceId === session?.device?.id
  )
    return resolveCompactionReceipt(id, { background: true });
}
export async function resolveCompactionReceipt(id?: any, { background = false }: any = {}): Promise<any> {
  const current: any = compactions.get(id);
  const targetOnline: any = backendConnected(id);
  if (!current?.receiptId || !session || !targetOnline) return;
  if (current.deviceId && current.deviceId !== session.device.id) {
    notice(COMPACTION_COPY.bannerOldDevice, true);
    return;
  }
  if (compactionReceiptChecks.has(current.receiptId)) return;
  compactionReceiptChecks.add(current.receiptId);
  const scope: any = privateInputScope(session);
  try {
    const receipt = await api(
      `/api/receipts/${current.receiptId}`,
      undefined,
      undefined,
      undefined,
      background ? { resourcePriority: "background" } : undefined,
    );
    const hasSidePane: any = getConversationPanesForThread(id).some((pane: any) => !pane.disposed);
    if (privateInputScope(session) !== scope || (background && readMainSessionState().selectedId !== id && !hasSidePane)) return;
    await applyCompactionReceipt(id, current.receiptId, receipt);
  } catch (error: any) {
    const latest: any = compactions.get(id);
    const hasSidePane: any = getConversationPanesForThread(id).some((pane: any) => !pane.disposed);
    if (
      privateInputScope(session) !== scope ||
      latest?.receiptId !== current.receiptId ||
      (background &&
        ((readMainSessionState().selectedId !== id && !hasSidePane) || latest.state !== "pending" || latest.acknowledged || latest.nativeConfirmed))
    )
      return;
    if (latest.state === "pending" && !latest.acknowledged && !latest.nativeConfirmed) setCompactionState(id, { ...latest, state: "unknown" });
    if (readMainSessionState().selectedId === id) updateComposer();
    notifySidePanesCompactionChanged(id);
    // 真正未知由原压缩区域提示一次，读取失败不再叠加一条“请查回执”通知。
  } finally {
    compactionReceiptChecks.delete(current.receiptId);
  }
}
async function recoverCompaction(id?: any): Promise<any> {
  if (!getConnected() || readMainSessionState().selectedId !== id) return;
  const scope: any = privateInputScope(session);
  const owner: any = captureReceiptOwner({ threadId: id });
  try {
    await reloadThread();
    // 切换会话或更换授权后不再弹出原会话的压缩状态提示，防止跨会话串显。
    if (privateInputScope(session) !== scope || readMainSessionState().selectedId !== id) return;
    const reason: any = compactionQueueSendReason(id);
    const message: any = compactionLocked(id) ? reason || COMPACTION_COPY.queueAllowed : COMPACTION_COPY.recoveredIdle;
    if (owner) receiptNotice(owner, message, !!reason);
    else notice(message, !!reason);
  } catch (error: any) {
    if (error?.name === "AbortError" || privateInputScope(session) !== scope) return;
    const message = `重新读取压缩状态失败：${error.message}`;
    if (owner) receiptNotice(owner, message, true);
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
  selectedEffort: chosenEffort = undefined,
}: any = {}): any {
  const effectiveBackend: any = backend || (isClaude() ? "claude" : isAntigravity() ? "antigravity" : "codex");
  if (effectiveBackend !== "claude" && effectiveBackend !== "antigravity") return null;
  const targetDisplay: any = display || currentThreadDisplay();
  const composerState: any = readMainComposerState();
  const selModel: any = chosenModel !== undefined ? chosenModel : composerState.selectedModel;
  const selEffort: any = chosenEffort !== undefined ? chosenEffort : composerState.selectedEffort;
  const model: any = selModel && !modelIdentityMatches(selModel, targetDisplay?.model) ? selModel : "";
  const reasoningEffort: any = selEffort && (model || selEffort !== (targetDisplay?.reasoningEffort || "")) ? selEffort : "";
  return model || reasoningEffort ? { model, reasoningEffort } : null;
}
// 统一会话面板压缩入口：完全接入 compaction.js 独立压缩状态机与 elves-compact-pending 持久化，
// 支持主会话与侧边会话共用，回传 onAccepted 供面板按模型选择版本清理本地覆盖并同步 AGY 原生模型/深度。
export async function compactContextForThread(id?: any, targetThread?: any, { choice = null, onAccepted = null }: any = {}): Promise<any> {
  const targetOnline: any = backendConnected(targetThread || id);
  if (!id || !targetThread || targetThread.id !== id || threadReadOnly(id) || !targetOnline || compactionLocked(id)) return;
  const scope: any = privateInputScope(session);
  if (!scope) return;
  const baseline: any = normalizeCompaction(targetThread.compaction),
    receiptId: any = randomId();
  try {
    setCompactionState(
      id,
      {
        state: "pending",
        receiptId,
        deviceId: session.device.id,
        acknowledged: false,
        turnId: null,
        itemId: null,
        baselineTurnId: baseline.turnId,
        baselineItemId: baseline.itemId,
      },
      { required: true },
    );
  } catch (error: any) {
    notice(error.message, true);
    return;
  }
  if (readMainSessionState().selectedId === id) updateComposer();
  notifySidePanesCompactionChanged(id);
  try {
    const receipt = await api(
      "/api/action/compact",
      {
        threadId: id,
        ...(choice?.model ? { model: choice.model } : {}),
        ...(choice?.reasoningEffort ? { reasoningEffort: choice.reasoningEffort } : {}),
      },
      receiptId,
    );
    if (privateInputScope(session) !== scope) return;
    if (receipt.state === "completed" && receipt.result?.ok !== false) {
      onAccepted?.(receipt);
    }
    await applyCompactionReceipt(id, receiptId, receipt);
  } catch (error: any) {
    if (privateInputScope(session) !== scope) return;
    const current: any = compactions.get(id);
    if (current?.receiptId !== receiptId) return;
    if (operationErrorState(error) === "failed") {
      setCompactionState(id, { state: "idle", turnId: current.turnId, itemId: current.itemId });
      // 绑定会话归属再提示，避免切去其他会话后弹出原会话的压缩失败提示；切回原会话时由 receiptNotice 补显。
      receiptNotice(captureReceiptOwner({ threadId: id }), error.message, true);
    } else {
      if (current.state === "running" && current.liveItemId && current.liveItemId === current.itemId) return;
      setCompactionState(id, { ...current, state: "unknown" });
    }
  } finally {
    if (readMainSessionState().selectedId === id) updateComposer();
    notifySidePanesCompactionChanged(id);
  }
}
function compactionEventMatches(current?: any, item?: any, turnId?: any, completed: any = false): any {
  if (!current || current.state === "idle") return true;
  // 未取得本次原生身份时，任意旧完成事件都不能确认本次请求；等待开始事件、同次回执或重新读取。
  if (completed && current.receiptId && !current.turnId && (!current.itemId || current.itemId === "pending-manual-context-compaction")) return false;
  // 新请求尚未取得原生身份时，上一条压缩的迟到完成事件不能代替本次回执或提前解除防重锁。
  if (
    current.receiptId &&
    !current.itemId &&
    !current.turnId &&
    current.baselineItemId &&
    item?.id === current.baselineItemId &&
    turnId === current.baselineTurnId
  )
    return false;
  if (current.itemId && current.itemId !== "pending-manual-context-compaction" && item?.id && current.itemId !== item.id) return false;
  if (current.turnId && turnId && current.turnId !== turnId) return false;
  return !(current.receiptId && !current.turnId && (!current.itemId || current.itemId === "pending-manual-context-compaction") && item?.source === "automatic");
}
export function receiveCompactionLifecycle(event?: any, params?: any): any {
  const id: any = params.threadId;
  if (typeof id !== "string" || !id) return;
  const turnId: any = params.turnId || params.turn?.id || null;
  const items: any =
    params.item?.type === "contextCompaction" ? [params.item] : (params.turn?.items || []).filter((item: any) => item?.type === "contextCompaction");
  const isTurnCompleted = event.method === "turn/completed";
  let current: any = compactions.get(id),
    changed: any = false,
    completed: any = false,
    failed: any = false;
  for (const item of items) {
    const status: any = typeof item.status === "string" ? item.status : item.status?.type;
    const itemCompleted: any =
      event.method === "item/completed" || item.completed === true || ["completed", "failed", "interrupted", "cancelled", "canceled"].includes(status);
    const sameSettledItem: any = current?.state === "idle" && current.itemId === item.id && (!current.turnId || current.turnId === turnId);
    if (!itemCompleted && sameSettledItem) continue;
    // 普通轮次结束时，turn.items 可能携带该轮早先已结算或刚由 item/completed 结算过的同项压缩记录，避免重复结算与重复提示。
    if (isTurnCompleted && itemCompleted && sameSettledItem) continue;
    if (!compactionEventMatches(current, item, turnId, itemCompleted)) continue;
    if (itemCompleted) {
      setCompactionState(id, { state: "idle", turnId, itemId: item.id });
      current = compactions.get(id);
      changed = true;
      completed = true;
      if (status === "failed") failed = true;
    } else if (event.method === "item/started" || item.completed === false) {
      current = setCompactionState(id, {
        ...current,
        state: "running",
        nativeConfirmed: true,
        turnId,
        itemId: item.id,
        liveItemId: item.id,
        independentLifecycle: item.remoteCompactionLifecycle === true,
      });
      changed = true;
    }
  }
  // Claude 手动压缩可挂在已经回复完的轮次后；结束正文轮次本身不是独立压缩操作的终态。
  if (!completed && isTurnCompleted && current?.state === "running" && !current.independentLifecycle && current.turnId && current.turnId === turnId) {
    setCompactionState(id, { state: "idle", turnId, itemId: current.itemId });
    changed = true;
    completed = true;
    // 仅当进行中且尚未收到条目终态的压缩随所属轮次失败结束时，才按 turn.status 判压缩失败；
    // 轮次内早先已完成的自动/手动压缩项（如 AGY 自动压缩后同轮因 ACP 退出失败）不得因整轮失败误报“上下文压缩失败”。
    if (params.turn?.status === "failed") failed = true;
  }
  if (changed) notifySidePanesCompactionChanged(id);
  if (changed && readMainSessionState().selectedId === id) {
    updateComposer();
  }
  if (changed && completed && failed) {
    // 实时事件与回执保持一致：成功结束静默更新，失败按线程归属提示，不串显到其他会话。
    receiptNotice(captureReceiptOwner({ threadId: id }), "上下文压缩失败，请查看原生会话。", true);
  }
}
export async function manuallyUnlockCompaction(id?: any, { onUnlocked }: any = {}): Promise<any> {
  const current: any = compactions.get(id);
  if (!current || !compactionLocked(id)) return false;
  if (!(await confirmAction("解除压缩锁定", "请先检查本机原生会话。解除锁定不会重新压缩；仅在已确认压缩已完成或未执行后继续。", "已核对，解除锁定", true)))
    return false;
  if (compactions.get(id) !== current) return false;
  setCompactionState(id, { state: "idle", turnId: current?.turnId, itemId: current?.itemId });
  updateComposer();
  if (readMainSessionState().selectedId === id) scheduleMessages();
  notifySidePanesCompactionChanged(id);
  onUnlocked?.();
  return true;
}
