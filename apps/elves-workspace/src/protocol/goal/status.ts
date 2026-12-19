// 目标状态协议辅助（LP-0129 / LP-0130 / LP-0603 / LP-0604）：
// - 恢复按 threadId 独立隔离的目标编辑、状态控制、回执核对与 2s 轮询续查闭环；
// - 恢复 confirmUnlockGoalEditPending（确认弹窗、并发重验、状态清空与可选局部刷新回调）；
// - 恢复目标编辑弹窗状态计算（evaluateGoalEditorState）与快捷键裁决（handleGoalEditorKeyDown）。

import { api, operationErrorState, receiptResultState } from "../api";
import { pendingFeedbackReady } from "../composer/send-state";
import { receiptNotice } from "../conversation/receipt-context";
import { reloadThread as protocolReloadThread } from "../core/actions";
import {
  canMainPaneTakeFocus,
  getConversationPanesForThread,
  getMainPaneComposer,
  getMainPaneRef,
  notifySidePanesReceiptChanged,
  readMainSessionState,
} from "../core/pane-registry";
import { session } from "../core/state";
import { randomId as defaultRandomId } from "../core/util";
import { backendConnected, threadReadOnly } from "../session/capabilities";
import { confirmAction, notice } from "../ui/host-hooks";
import {
  goalEditBaseline,
  goalEditDraftFor,
  goalEditPendingFor,
  goalEditPendings,
  goalEditPollTimers,
  goalEditReceiptRequestFor,
  sameGoalEditBaseline,
  setGoalEditDraftFor,
  setGoalEditPendingFor,
  setGoalEditPollTimerFor,
  setGoalEditReceiptRequestFor,
  validGoalEditPayload,
} from "./state";

export const GOAL_EDIT_CODEX_MAX_BYTES = 16 * 1024;
export const GOAL_EDIT_CLAUDE_MAX_CHARS = 4000;

export interface GoalEditBaseline {
  readonly objective: string;
  readonly status: string;
  readonly createdAt: number;
}

export interface GoalEditDraft {
  readonly threadId: string;
  readonly baseline: GoalEditBaseline;
  objective: string;
}

export interface GoalEditPendingRecord {
  readonly id: string;
  readonly deviceId: string;
  readonly state: string;
  readonly time?: number;
  readonly payload: {
    readonly threadId: string;
    readonly operation?: string;
    readonly objective: string;
    readonly expectedCreatedAt: number;
    readonly expectedObjective: string;
    readonly expectedStatus: string;
  };
}

export interface GoalOperationRuntimeDeps {
  readonly requestApi?: (path: string, payload?: unknown, idempotencyKey?: string) => Promise<unknown>;
  readonly randomId?: () => string;
  readonly getDeviceId?: () => string;
  readonly getThread?: (threadId: string) => { readonly id?: string; readonly goal?: unknown } | null | undefined;
  readonly isOnline?: (threadId: string) => boolean;
  readonly isReadOnly?: (threadId: string) => boolean;
  readonly applyGoalUpdate?: (threadId: string, updatedGoal: unknown) => void;
  readonly reloadThread?: (threadId: string) => Promise<unknown> | unknown;
  readonly confirm?: (title: string, message: string, okLabel: string, danger: boolean) => Promise<boolean>;
  readonly onNotice?: (message: string, isError?: boolean) => void;
  readonly onChanged?: (threadId: string) => void;
  readonly focusEditButton?: () => void;
}

type GoalReceiptRequestPromise = Promise<string | null> & { _recordId?: string };

export interface ConfirmUnlockGoalEditPendingOptions {
  readonly onUnlocked?: (() => void) | null;
  readonly confirm?: (title: string, message: string, okLabel: string, danger: boolean) => Promise<boolean>;
  readonly getPending?: (threadId: string) => unknown;
  readonly setPending?: (threadId: string, value: unknown) => unknown;
  readonly setDraft?: (threadId: string, value: unknown) => unknown;
  readonly notifyChanged?: (threadId: string) => unknown;
}

const goalStatusListeners = new Set<(threadId: string | null) => void>();

// 按 6072e9be6 恢复（LP-0605）：允许侧边紧凑目标条订阅目标回执状态变化，跨面板即时同步查回执/解除锁定与禁用态。
export function subscribeGoalStatusChanged(listener: (threadId: string | null) => void): () => void {
  goalStatusListeners.add(listener);
  return () => {
    goalStatusListeners.delete(listener);
  };
}

export function notifyGoalStatusChanged(threadId: string | null = null): void {
  const mainComposer = getMainPaneComposer();
  if (typeof mainComposer?.renderGoalStatus === "function") {
    mainComposer.renderGoalStatus();
  } else {
    const globalRender = (globalThis as { renderGoalStatus?: unknown }).renderGoalStatus;
    if (typeof globalRender === "function") (globalRender as () => void)();
  }
  if (threadId) notifySidePanesReceiptChanged(threadId);
  for (const listener of [...goalStatusListeners]) {
    listener(threadId);
  }
}

function resolveGoalDeps(deps: GoalOperationRuntimeDeps = {}) {
  const notifyChanged = (threadId: string) => {
    notifyGoalStatusChanged(threadId);
    deps.onChanged?.(threadId);
  };
  const emitNotice = (message: string, isError = false, record?: GoalEditPendingRecord | null) => {
    if (typeof deps.onNotice === "function") {
      deps.onNotice(message, isError);
      return;
    }
    if (record) receiptNotice(record, message, isError);
    else notice(message, isError);
  };
  const getDeviceId = () => deps.getDeviceId?.() ?? session?.device?.id ?? "";
  const getThread = (threadId: string) => {
    if (typeof deps.getThread === "function") return deps.getThread(threadId);
    const main = readMainSessionState();
    return main.thread?.id === threadId ? main.thread : null;
  };
  const isOnline = (threadId: string) => {
    if (typeof deps.isOnline === "function") return deps.isOnline(threadId);
    return backendConnected(getThread(threadId) || { id: threadId });
  };
  const isReadOnly = (threadId: string) => {
    if (typeof deps.isReadOnly === "function") return deps.isReadOnly(threadId);
    return threadReadOnly(threadId);
  };
  const requestApi = (path: string, payload?: unknown, idempotencyKey?: string) =>
    typeof deps.requestApi === "function" ? deps.requestApi(path, payload, idempotencyKey) : api(path, payload, idempotencyKey);
  const reloadTargetThread = async (threadId: string) => {
    if (typeof deps.reloadThread === "function") {
      await Promise.resolve(deps.reloadThread(threadId)).catch(() => {});
      return;
    }
    const tasks: Array<Promise<unknown>> = [];
    if (readMainSessionState().selectedId === threadId) {
      tasks.push(Promise.resolve(protocolReloadThread()).catch(() => {}));
    }
    const sidePanes = getConversationPanesForThread(threadId, { includeMain: false });
    for (const targetPane of sidePanes) {
      if (!targetPane || targetPane.disposed) continue;
      if (targetPane.visible === false) {
        if (targetPane.state) targetPane.state.pendingRenderDirty = true;
        continue;
      }
      tasks.push(Promise.resolve(targetPane.reloadThread?.()).catch(() => {}));
    }
    if (tasks.length) await Promise.all(tasks);
  };
  return {
    notifyChanged,
    emitNotice,
    getDeviceId,
    getThread,
    isOnline,
    isReadOnly,
    requestApi,
    reloadTargetThread,
    randomId: deps.randomId ?? defaultRandomId,
    confirm: deps.confirm ?? confirmAction,
    applyGoalUpdate: deps.applyGoalUpdate,
    focusEditButton: deps.focusEditButton,
  };
}

function handleBackgroundGoalEditReceiptError(record: GoalEditPendingRecord, error: unknown, deps: GoalOperationRuntimeDeps = {}): void {
  if (!error) return;
  const threadId = record?.payload?.threadId;
  const current = threadId ? (goalEditPendingFor(threadId) as GoalEditPendingRecord | null) : null;
  const errObj = error as { readonly operationState?: string; readonly message?: string };
  // 瞬时网络/5xx 异常仍停留在 pending 且已顺延 2s 轮询时静默等待；明确失败或回执内容无效/404 转入 unknown 时必须向用户提示。
  if (errObj.operationState === "failed" || !current || current.state !== "pending") {
    resolveGoalDeps(deps).emitNotice(errObj.message || "原生目标更新未完成", true, record);
  }
}

// 按 6072e9be6 恢复（LP-0129）：旧位置 assets/harness/features/goal/status.js:49-65
export function scheduleGoalEditReceipt(threadId: string = readMainSessionState().selectedId || "", deps: GoalOperationRuntimeDeps = {}): void {
  if (!threadId) return;
  setGoalEditPollTimerFor(threadId, null);
  const record = goalEditPendingFor(threadId) as GoalEditPendingRecord | null;
  if (record?.state !== "pending") return;
  const ctx = resolveGoalDeps(deps);
  setGoalEditPollTimerFor(
    threadId,
    setTimeout(() => {
      setGoalEditPollTimerFor(threadId, null);
      if (goalEditPendingFor(threadId)?.id !== record.id) return;
      // 切后台或离线时停止每 2s 空转轮询，等回前台/重连后由视图刷新重新续查。
      const onlineNow = ctx.isOnline(threadId);
      if ((typeof document !== "undefined" && document.hidden) || !onlineNow) return;
      void resolveGoalEditReceipt(threadId, deps).catch(error => handleBackgroundGoalEditReceiptError(record, error, deps));
    }, 2000),
  );
}

// 按 6072e9be6 恢复（LP-0129）：旧位置 assets/harness/features/goal/status.js:84-106
export function maybeResumePendingGoalEditReceipt(
  threadId: string,
  pendingRecord: GoalEditPendingRecord | null | undefined,
  online: boolean,
  deps: GoalOperationRuntimeDeps = {},
): void {
  const ctx = resolveGoalDeps(deps);
  const deviceId = ctx.getDeviceId();
  if (!threadId || pendingRecord?.state !== "pending" || !online) return;
  if (!deviceId || pendingRecord.deviceId !== deviceId) return;
  if (typeof document !== "undefined" && document.hidden) return;
  if (goalEditPollTimers?.has?.(threadId)) return;
  if (goalEditReceiptRequestFor(threadId)) return;
  queueMicrotask(() => {
    const current = goalEditPendingFor(threadId) as GoalEditPendingRecord | null;
    if (!current || current.id !== pendingRecord.id || current.state !== "pending") return;
    if (!ctx.getDeviceId() || current.deviceId !== ctx.getDeviceId()) return;
    if (goalEditPollTimers?.has?.(threadId)) return;
    if (goalEditReceiptRequestFor(threadId)) return;
    void resolveGoalEditReceipt(threadId, deps).catch(error => handleBackgroundGoalEditReceiptError(current, error, deps));
  });
}

export function resumePendingGoalEditReceipts(deps: GoalOperationRuntimeDeps = {}): void {
  const ctx = resolveGoalDeps(deps);
  const deviceId = ctx.getDeviceId();
  if (!deviceId || (typeof document !== "undefined" && document.hidden)) return;
  for (const [threadId, record] of [...goalEditPendings.entries()]) {
    if (record?.state !== "pending" || record.deviceId !== deviceId) continue;
    maybeResumePendingGoalEditReceipt(threadId, record, ctx.isOnline(threadId), deps);
  }
}

// 按 6072e9be6 恢复（LP-0129）：旧位置 assets/harness/features/goal/status.js:107-210
export async function applyGoalEditReceipt(
  record: GoalEditPendingRecord,
  rawReceipt: unknown,
  deps: GoalOperationRuntimeDeps = {},
): Promise<"stale" | "pending" | "unknown" | "completed"> {
  const ctx = resolveGoalDeps(deps);
  const threadId = record?.payload?.threadId;
  const deviceId = ctx.getDeviceId();
  if (!threadId || goalEditPendingFor(threadId)?.id !== record.id || record.deviceId !== deviceId) return "stale";

  const receiptObj = (rawReceipt && typeof rawReceipt === "object" ? rawReceipt : {}) as {
    readonly state?: string;
    readonly result?: {
      readonly message?: string;
      readonly code?: number;
      readonly backend?: string;
      readonly ok?: boolean;
      readonly nativeCommand?: { readonly name?: string };
      readonly threadId?: string;
      readonly goal?: unknown;
    };
  };
  const resolvedState = receiptResultState(receiptObj);
  if (resolvedState === "pending") {
    setGoalEditPendingFor(threadId, { ...record, state: "pending" });
    scheduleGoalEditReceipt(threadId, deps);
    ctx.notifyChanged(threadId);
    return "pending";
  }
  if (resolvedState === "unknown") {
    setGoalEditPendingFor(threadId, { ...record, state: "unknown" });
    ctx.notifyChanged(threadId);
    return "unknown";
  }

  setGoalEditPendingFor(threadId, null);
  if (resolvedState === "failed") {
    const error = Object.assign(new Error(receiptObj.result?.message || "原生目标更新未完成"), {
      code: receiptObj.result?.code || 503,
      operationState: "failed",
    });
    if (error.code === 409) await ctx.reloadTargetThread(threadId);
    ctx.notifyChanged(threadId);
    throw error;
  }
  if (resolvedState !== "completed") {
    ctx.notifyChanged(threadId);
    throw new Error("目标操作回执状态无效");
  }
  if (
    receiptObj.result?.backend === "claude" &&
    receiptObj.result?.ok === true &&
    receiptObj.result?.nativeCommand?.name === "goal" &&
    receiptObj.result.threadId === threadId
  ) {
    setGoalEditDraftFor(threadId, null);
    ctx.notifyChanged(threadId);
    await ctx.reloadTargetThread(threadId);
    return "completed";
  }

  const operation = record.payload.operation ?? "edit";
  const updated = receiptObj.result?.goal;
  const updatedBaseline = goalEditBaseline(updated);
  const expectedStatus = operation === "pause" ? "paused" : operation === "resume" ? "active" : record.payload.expectedStatus;
  if (
    receiptObj.result?.threadId !== threadId ||
    (operation === "delete"
      ? updated !== null
      : !updatedBaseline ||
        updatedBaseline.createdAt !== record.payload.expectedCreatedAt ||
        updatedBaseline.objective !== record.payload.objective ||
        updatedBaseline.status !== expectedStatus)
  ) {
    setGoalEditPendingFor(threadId, { ...record, state: "unknown" });
    ctx.notifyChanged(threadId);
    throw new Error("目标操作回执内容无效。不会重复提交，请在桌面核对");
  }

  const expectedBaseline = {
    objective: record.payload.expectedObjective,
    status: record.payload.expectedStatus,
    createdAt: record.payload.expectedCreatedAt,
  };
  const currentThread = ctx.getThread(threadId);
  if (typeof ctx.applyGoalUpdate === "function" && (!currentThread || sameGoalEditBaseline(currentThread.goal, expectedBaseline))) {
    ctx.applyGoalUpdate(threadId, updated);
  }
  const registeredPanes = getConversationPanesForThread(threadId, { includeMain: true });
  const matchingPanes = registeredPanes.filter(
    (targetPane: any) => targetPane?.state?.thread?.id === threadId && sameGoalEditBaseline(targetPane.state.thread.goal, expectedBaseline),
  );
  for (const targetPane of matchingPanes) {
    targetPane.applyGoalUpdate?.(updated, {
      threadId,
      matchBaseline: null,
      render: !targetPane.primaryMain,
      broadcast: false,
    });
  }
  setGoalEditDraftFor(threadId, null);
  ctx.notifyChanged(threadId);
  if (operation === "edit") ctx.emitNotice("目标已更新", false, record);
  return "completed";
}

// 按 6072e9be6 恢复（LP-0129）：旧位置 assets/harness/features/goal/status.js:211-242
export function resolveGoalEditReceipt(
  threadId: string = readMainSessionState().selectedId || "",
  deps: GoalOperationRuntimeDeps = {},
): Promise<string | null> {
  const ctx = resolveGoalDeps(deps);
  const record = goalEditPendingFor(threadId) as GoalEditPendingRecord | null;
  const inFlight = goalEditReceiptRequestFor(threadId) as GoalReceiptRequestPromise | null;
  const deviceId = ctx.getDeviceId();
  if (!record || !deviceId) return Promise.resolve(null);
  if (inFlight && (!inFlight._recordId || inFlight._recordId === record.id)) return inFlight;
  if (record.deviceId !== deviceId) {
    ctx.notifyChanged(threadId);
    ctx.emitNotice("目标操作回执属于旧设备授权。请在桌面核对后解除锁定。", true);
    return Promise.resolve(null);
  }
  let request!: GoalReceiptRequestPromise;
  request = (async () => {
    try {
      const receipt = await ctx.requestApi(`/api/receipts/${record.id}`);
      return await applyGoalEditReceipt(record, receipt, deps);
    } catch (error) {
      if (goalEditPendingFor(threadId)?.id !== record.id) throw error;
      const errCode =
        (error as { readonly code?: number; readonly status?: number } | null | undefined)?.code ??
        (error as { readonly status?: number } | null | undefined)?.status;
      if (errCode === 404) {
        setGoalEditPendingFor(threadId, { ...record, state: "unknown" });
        ctx.notifyChanged(threadId);
      } else if (record.state === "pending") {
        scheduleGoalEditReceipt(threadId, deps);
      }
      throw error;
    } finally {
      if (goalEditReceiptRequestFor(threadId) === request) {
        setGoalEditReceiptRequestFor(threadId, null);
        // 清空在途请求后若回执仍未结案（如转入 unknown），补刷视图以解除「查回执」按钮的禁用态。
        if (goalEditPendingFor(threadId)?.id === record.id) ctx.notifyChanged(threadId);
      }
    }
  })();
  request._recordId = record.id;
  setGoalEditReceiptRequestFor(threadId, request);
  return request;
}

// 按 6072e9be6 恢复（LP-0129）：旧位置 assets/harness/features/goal/status.js:391-405
export async function submitGoalUpdate(payload: GoalEditPendingRecord["payload"], deps: GoalOperationRuntimeDeps = {}): Promise<void> {
  const ctx = resolveGoalDeps(deps);
  const threadId = payload.threadId;
  const record: GoalEditPendingRecord = {
    id: ctx.randomId(),
    deviceId: ctx.getDeviceId(),
    payload,
    state: "submitting",
  };
  try {
    setGoalEditPendingFor(threadId, record, true);
    ctx.notifyChanged(threadId);
    const receipt = await ctx.requestApi("/api/action/updateGoal", payload, record.id);
    await applyGoalEditReceipt(record, receipt, deps);
  } catch (error) {
    const errState = operationErrorState(error);
    if (goalEditPendingFor(threadId)?.id === record.id) {
      setGoalEditPendingFor(threadId, errState === "failed" ? null : { ...record, state: "unknown" });
    }
    ctx.notifyChanged(threadId);
    if (errState === "failed") {
      const msg = error instanceof Error && error.message ? error.message : "原生目标更新未完成";
      ctx.emitNotice(msg, true, record);
    }
  }
}

// 按 6072e9be6 恢复（LP-0603）：旧位置 assets/harness/features/goal/status.js:277-313
export function beginGoalEdit(threadId: string, goal: unknown, deps: GoalOperationRuntimeDeps = {}): boolean {
  const ctx = resolveGoalDeps(deps);
  // 用户确认方案 A（2026-12-01）：Antigravity 原生 /goal 仅当轮只读展示，禁止编辑。（LP-0603 按 6072e9be6 恢复）
  if ((goal as { readonly source?: string } | null | undefined)?.source === "antigravity") return false;
  if (!threadId) return false;
  const pendingRecord = goalEditPendingFor(threadId) as GoalEditPendingRecord | null;
  const currentThread = ctx.getThread(threadId);
  if (!pendingRecord && (ctx.isReadOnly(threadId) || (currentThread && currentThread.id && currentThread.id !== threadId))) return false;
  const baseline: GoalEditBaseline | null =
    goalEditBaseline(goal) ||
    (pendingRecord
      ? {
          objective: pendingRecord.payload.expectedObjective,
          status: pendingRecord.payload.expectedStatus,
          createdAt: pendingRecord.payload.expectedCreatedAt,
        }
      : null);
  if (!baseline) {
    ctx.emitNotice("当前目标不可编辑，请重新读取会话", true);
    return false;
  }
  const online = ctx.isOnline(threadId);
  if (!pendingRecord && (ctx.isReadOnly(threadId) || !online)) {
    ctx.emitNotice(ctx.isReadOnly(threadId) ? "当前为只读访问，不能编辑目标" : "本机连接中断，不能编辑目标", true);
    return false;
  }
  if (goalEditDraftFor(threadId)) {
    ctx.notifyChanged(threadId);
    return true;
  }
  setGoalEditDraftFor(threadId, {
    threadId,
    baseline,
    objective: pendingRecord?.payload.objective || baseline.objective,
  });
  ctx.notifyChanged(threadId);
  return true;
}

// 按 6072e9be6 恢复（LP-0603）：旧位置 assets/harness/features/goal/status.js:314-325
export function cancelGoalEdit(threadId: string | null = null, deps: GoalOperationRuntimeDeps = {}): void {
  const ctx = resolveGoalDeps(deps);
  const targetId = typeof threadId === "string" && threadId ? threadId : readMainSessionState().selectedId || "";
  if (targetId) setGoalEditDraftFor(targetId, null);
  ctx.notifyChanged(targetId);
  queueMicrotask(() => {
    if (typeof ctx.focusEditButton === "function") {
      ctx.focusEditButton();
      return;
    }
    const btn =
      (getMainPaneRef("goalArea")?.querySelector?.(".goal-edit-button") as HTMLElement | null | undefined) ??
      (typeof document !== "undefined" ? document.querySelector<HTMLElement>(".goal-edit-button") : null);
    if (btn?.isConnected && canMainPaneTakeFocus(getMainPaneRef("prompt"))) btn.focus();
  });
}

// 按 6072e9be6 恢复（LP-0129 / LP-0603）：旧位置 assets/harness/features/goal/status.js:326-358
export async function submitGoalEdit(threadId: string, deps: GoalOperationRuntimeDeps = {}): Promise<void> {
  const ctx = resolveGoalDeps(deps);
  const draft = goalEditDraftFor(threadId) as GoalEditDraft | null;
  const currentThread = ctx.getThread(threadId);
  if (!draft || goalEditPendingFor(threadId) || ctx.isReadOnly(draft.threadId) || !ctx.isOnline(draft.threadId) || currentThread?.id !== draft.threadId) {
    return;
  }
  if (!sameGoalEditBaseline(currentThread.goal, draft.baseline)) {
    await ctx.reloadTargetThread(draft.threadId);
    ctx.notifyChanged(draft.threadId);
    ctx.emitNotice("目标已发生变化，请重新打开后编辑", true);
    return;
  }
  const objective = draft.objective.trim();
  const payload = {
    threadId: draft.threadId,
    objective,
    expectedCreatedAt: draft.baseline.createdAt,
    expectedObjective: draft.baseline.objective,
    expectedStatus: draft.baseline.status,
  };
  if (!validGoalEditPayload(payload)) {
    ctx.emitNotice("目标内容不能为空或超过 16 KiB", true);
    return;
  }
  await submitGoalUpdate(payload, deps);
}

// 按 6072e9be6 恢复（LP-0129）：旧位置 assets/harness/features/goal/status.js:359-390
export async function changeGoalState(
  operation: "pause" | "resume" | "delete",
  threadId: string,
  goal: unknown,
  deps: GoalOperationRuntimeDeps = {},
): Promise<void> {
  // 用户确认方案 A（2026-12-01）：Antigravity 原生 /goal 不支持暂停、恢复或清除。（LP-0129 按 6072e9be6 恢复）
  if ((goal as { readonly source?: string } | null | undefined)?.source === "antigravity") return;
  const ctx = resolveGoalDeps(deps);
  const baseline = goalEditBaseline(goal) as GoalEditBaseline | null;
  const currentThread = ctx.getThread(threadId);
  // 按 threadId 完全隔离：只校验当前会话的待确认目标操作或未提交草稿，不同会话之间互不阻塞。
  if (
    !threadId ||
    !baseline ||
    currentThread?.id !== threadId ||
    goalEditPendingFor(threadId) ||
    goalEditDraftFor(threadId) ||
    ctx.isReadOnly(threadId) ||
    !ctx.isOnline(threadId)
  ) {
    return;
  }
  const payload = {
    threadId,
    operation,
    objective: baseline.objective,
    expectedCreatedAt: baseline.createdAt,
    expectedObjective: baseline.objective,
    expectedStatus: baseline.status,
  };
  if (!validGoalEditPayload(payload)) return;
  if (operation === "delete" && !(await ctx.confirm("删除目标", "删除当前目标？会话消息会保留。", "删除目标", true))) return;
  const latestThread = ctx.getThread(threadId);
  if (latestThread?.id !== threadId || ctx.isReadOnly(threadId) || !ctx.isOnline(threadId) || goalEditPendingFor(threadId) || goalEditDraftFor(threadId)) {
    return;
  }
  if (!sameGoalEditBaseline(latestThread.goal, baseline)) {
    ctx.emitNotice("目标已发生变化，请确认当前状态后再操作", true);
    return;
  }
  await submitGoalUpdate(payload, deps);
}

// 按 6072e9be6 恢复（LP-0130）：旧位置 assets/harness/features/goal/status.js:248-276
export async function confirmUnlockGoalEditPending(
  threadId: string,
  {
    onUnlocked = null,
    confirm = confirmAction,
    getPending = goalEditPendingFor,
    setPending = setGoalEditPendingFor,
    setDraft = setGoalEditDraftFor,
    notifyChanged = notifyGoalStatusChanged,
  }: ConfirmUnlockGoalEditPendingOptions = {},
): Promise<boolean> {
  const current = getPending(threadId);
  if (
    !(await confirm(
      "解除目标操作锁定",
      "请先在本机客户端核对当前会话目标状态。解除锁定不会再次提交；仅在已确认操作完成或未执行后继续。",
      "已核对，解除锁定",
      true,
    )) ||
    getPending(threadId) !== current
  ) {
    return false;
  }
  setPending(threadId, null);
  setDraft(threadId, null);
  notifyChanged(threadId);
  if (typeof onUnlocked === "function") onUnlocked();
  return true;
}

export interface EvaluateGoalEditorStateInput {
  readonly value: string;
  readonly baseline: GoalEditBaseline;
  readonly currentGoal: unknown;
  readonly isClaude: boolean;
  readonly online: boolean;
  readonly readOnly: boolean;
  readonly pendingRecord: GoalEditPendingRecord | null;
  readonly currentDeviceId: string | null | undefined;
  readonly hasReceiptRequest: boolean;
}

export interface GoalEditorStateSnapshot {
  readonly title: string;
  readonly controlPending: boolean;
  readonly bytes: number;
  readonly charCount: number;
  readonly maxLength: number;
  readonly tooLong: boolean;
  readonly countText: string;
  readonly statusText: string;
  readonly statusHidden: boolean;
  readonly statusIsError: boolean;
  readonly checkHidden: boolean;
  readonly checkDisabled: boolean;
  readonly unlockHidden: boolean;
  readonly revertHidden: boolean;
  readonly revertDisabled: boolean;
  readonly saveHidden: boolean;
  readonly saveDisabled: boolean;
  readonly inputDisabled: boolean;
  readonly baselineChanged: boolean;
}

// 按 6072e9be6 恢复（LP-0604）：旧位置 assets/harness/features/goal/status.js:499-535
export function evaluateGoalEditorState(input: EvaluateGoalEditorStateInput): GoalEditorStateSnapshot {
  const trimmed = input.value.trim();
  const bytes = new TextEncoder().encode(trimmed).byteLength;
  const charCount = trimmed.length;
  const record = input.pendingRecord;
  const controlPending = Boolean(record && (record.payload.operation ?? "edit") !== "edit");
  const title = controlPending ? "核对目标操作" : "编辑目标";
  const unavailable = Boolean(record && record.deviceId !== input.currentDeviceId);
  const charLimited = input.isClaude;
  const maxLength = charLimited ? GOAL_EDIT_CLAUDE_MAX_CHARS : GOAL_EDIT_CODEX_MAX_BYTES;
  const tooLong = charLimited ? charCount > GOAL_EDIT_CLAUDE_MAX_CHARS : bytes > GOAL_EDIT_CODEX_MAX_BYTES;
  const countText = charLimited ? `${charCount} / 4,000` : `${bytes.toLocaleString("zh-CN")} / 16,384 B`;
  const baselineChanged = !sameGoalEditBaseline(input.currentGoal, input.baseline);
  const feedbackReady = Boolean(record && pendingFeedbackReady(record));
  const statusText = record
    ? unavailable
      ? "回执属于旧设备授权，已锁定重复提交"
      : feedbackReady
        ? "正在确认目标操作结果。"
        : "正在处理目标操作…"
    : baselineChanged
      ? "原生目标已发生变化，当前草稿未丢失；请取消后重新打开编辑。"
      : "";
  const statusIsError = unavailable || (baselineChanged && !record);
  const hasRecord = Boolean(record);
  const checkHidden = !hasRecord || unavailable || !feedbackReady;
  const checkDisabled = !input.online || input.hasReceiptRequest;
  const unlockHidden = !hasRecord || (!unavailable && !feedbackReady);
  const saveDisabled = hasRecord || input.readOnly || !input.online || !trimmed || tooLong || trimmed === input.baseline.objective || baselineChanged;

  return {
    title,
    controlPending,
    bytes,
    charCount,
    maxLength,
    tooLong,
    countText,
    statusText,
    statusHidden: !statusText,
    statusIsError,
    checkHidden,
    checkDisabled,
    unlockHidden,
    revertHidden: controlPending,
    revertDisabled: hasRecord,
    saveHidden: controlPending,
    saveDisabled,
    inputDisabled: hasRecord,
    baselineChanged,
  };
}

export interface GoalEditorKeyEventLike {
  readonly key: string;
  readonly ctrlKey?: boolean;
  readonly metaKey?: boolean;
  readonly preventDefault?: () => void;
}

// 按 6072e9be6 恢复（LP-0604）：旧位置 assets/harness/features/goal/status.js:537-542
// Enter 正常换行，Ctrl/⌘ + Enter 在保存可用时直接提交。
export function handleGoalEditorKeyDown(event: GoalEditorKeyEventLike, saveDisabled: boolean, onSubmit: () => void): boolean {
  if (event.key === "Enter" && (event.ctrlKey || event.metaKey) && !saveDisabled) {
    if (typeof event.preventDefault === "function") event.preventDefault();
    onSubmit();
    return true;
  }
  return false;
}

export interface CompactGoalStateInput {
  readonly goal: {
    readonly objective?: string | null;
    readonly status?: string | null;
    readonly source?: string | null;
    readonly createdAt?: number | null;
    readonly reason?: string | null;
  } | null;
  readonly backend?: string;
  readonly threadCapabilities?: Readonly<Record<string, boolean | undefined>> | null;
  readonly online: boolean;
  readonly readOnly: boolean;
  readonly actionBusy: boolean;
  readonly pendingRecord: GoalEditPendingRecord | null;
  readonly currentDeviceId: string | null | undefined;
  readonly hasReceiptRequest: boolean;
}

export interface CompactGoalStateSnapshot {
  readonly hasCurrentGoal: boolean;
  readonly objective: string;
  readonly status: string;
  readonly agyReadOnly: boolean;
  readonly canStop: boolean;
  readonly stopDisabled: boolean;
  readonly stopLabel: string;
  readonly stopAriaLabel: string;
  readonly pendingVisible: boolean;
  readonly unavailable: boolean;
  readonly feedbackReady: boolean;
  readonly showRecoveryRow: boolean;
  readonly recoveryText: string;
  readonly canCheckReceipt: boolean;
  readonly checkReceiptDisabled: boolean;
  readonly checkReceiptAriaLabel: string;
  readonly canUnlock: boolean;
  readonly unlockLabel: string;
  readonly unlockAriaLabel: string;
  readonly claudeReason: string;
}

// 按 6072e9be6 恢复（LP-0605）：旧位置 assets/harness/features/goal/status.js:648-684,711-809
// 侧边紧凑目标条单源状态计算：同时兼容 Codex("complete") 与 Claude("completed") 完成态、
// goalClear 能力门禁、停止忙态文案与待确认回执操作（查回执 / 解除锁定）。
export function evaluateCompactGoalState(input: CompactGoalStateInput): CompactGoalStateSnapshot {
  const objective = typeof input.goal?.objective === "string" ? input.goal.objective.trim() : "";
  const status = typeof input.goal?.status === "string" ? input.goal.status : "";
  // 同时兼容 Codex("complete") 与 Claude("completed") 完成态，目标达成后立即收起顶部目标条。（LP-0605 按 6072e9be6 恢复）
  const hasCurrentGoal = Boolean(objective && status && status !== "complete" && status !== "completed");
  const pendingRecord = input.pendingRecord;
  const unavailable = Boolean(pendingRecord && pendingRecord.deviceId !== input.currentDeviceId);
  const feedbackReady = Boolean(pendingRecord && pendingFeedbackReady(pendingRecord));
  const pendingVisible = Boolean(pendingRecord && (unavailable || feedbackReady));
  const agyReadOnly = input.goal?.source === "antigravity" || input.backend === "antigravity";
  const canStop = hasCurrentGoal && !agyReadOnly && input.threadCapabilities?.goalClear !== false && Boolean(goalEditBaseline(input.goal));
  const stopDisabled = input.readOnly || input.actionBusy || Boolean(pendingRecord) || !input.online;
  const claudeReason = hasCurrentGoal && input.goal?.source === "claude" && typeof input.goal.reason === "string" && input.goal.reason ? input.goal.reason : "";

  return {
    hasCurrentGoal,
    objective,
    status,
    agyReadOnly,
    canStop,
    stopDisabled,
    stopLabel: input.actionBusy ? "停止中…" : "停止目标",
    stopAriaLabel: "停止当前目标模式",
    pendingVisible,
    unavailable,
    feedbackReady,
    showRecoveryRow: !hasCurrentGoal && pendingVisible,
    recoveryText: unavailable ? "目标操作回执属于旧设备授权。" : "正在确认目标操作结果。",
    canCheckReceipt: pendingVisible && !unavailable && feedbackReady,
    checkReceiptDisabled: !input.online || input.hasReceiptRequest,
    checkReceiptAriaLabel: "只查询目标操作回执，不会重复提交",
    canUnlock: pendingVisible && (unavailable || feedbackReady),
    unlockLabel: "解除锁定",
    unlockAriaLabel: "确认在桌面核对后解除目标操作锁定",
    claudeReason,
  };
}

export interface DeleteCompactGoalOptions extends GoalOperationRuntimeDeps {
  readonly threadCapabilities?: Readonly<Record<string, boolean | undefined>> | null;
  readonly isMissing?: () => boolean;
  readonly isScopeValid?: () => boolean;
  readonly getThreadId?: () => string;
  readonly getGoal?: () => unknown;
  readonly isActionBusy?: () => boolean;
  readonly onBusyChange?: (busy: boolean) => void;
}

// 按 6072e9be6 恢复（LP-0605）：旧位置 assets/harness/features/goal/status.js:609-646
// 侧边紧凑目标条删除事务：校验非 AGY、goalClear 能力开关与有效基线，二次确认后重验基线并复用 submitGoalUpdate 回执锁。
export async function deleteCompactGoal(threadId: string, goal: unknown, options: DeleteCompactGoalOptions = {}): Promise<boolean> {
  const ctx = resolveGoalDeps(options);
  const isMissing = options.isMissing ?? (() => false);
  const isScopeValid = options.isScopeValid ?? (() => true);
  const getThreadId = options.getThreadId ?? (() => threadId);
  const isActionBusy = options.isActionBusy ?? (() => false);
  const readCompactGoal = options.getGoal ?? (() => ctx.getThread(threadId)?.goal ?? goal);
  const goalRecord = goal as { readonly source?: string } | null | undefined;
  if (
    !threadId ||
    isActionBusy() ||
    goalEditPendingFor(threadId) ||
    isMissing() ||
    ctx.isReadOnly(threadId) ||
    !ctx.isOnline(threadId) ||
    !ctx.getDeviceId() ||
    goalRecord?.source === "antigravity" ||
    options.threadCapabilities?.goalClear === false
  ) {
    return false;
  }
  const baseline = goalEditBaseline(goal) as GoalEditBaseline | null;
  if (!baseline) {
    ctx.emitNotice("当前目标状态不可更新，请重新读取会话", true);
    return false;
  }
  const payload = {
    threadId,
    operation: "delete",
    objective: baseline.objective,
    expectedCreatedAt: baseline.createdAt,
    expectedObjective: baseline.objective,
    expectedStatus: baseline.status,
  };
  if (!validGoalEditPayload(payload)) return false;
  if (!(await ctx.confirm("删除目标", "删除当前目标？会话消息会保留。", "删除目标", true))) return false;
  if (
    isActionBusy() ||
    goalEditPendingFor(threadId) ||
    !isScopeValid() ||
    isMissing() ||
    getThreadId() !== threadId ||
    ctx.isReadOnly(threadId) ||
    !ctx.isOnline(threadId)
  ) {
    return false;
  }
  if (!sameGoalEditBaseline(readCompactGoal(), baseline)) {
    ctx.emitNotice("目标已发生变化，请确认当前状态后再操作", true);
    return false;
  }
  options.onBusyChange?.(true);
  try {
    // 统一复用主面板 submitGoalUpdate / applyGoalEditReceipt 回执事务：
    // 发送前即持久化占位锁防重，严格校验回执内容与失败态（避免明确 failed 误锁），并自动跨面板同步。（LP-0605 按 6072e9be6 恢复）
    await submitGoalUpdate(payload, options);
    if (isScopeValid() && !isMissing() && !goalEditPendingFor(threadId)) {
      await Promise.resolve(ctx.reloadTargetThread(threadId)).catch(() => {});
    }
    return true;
  } finally {
    options.onBusyChange?.(false);
  }
}
