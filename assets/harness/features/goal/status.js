// 目标状态：渲染目标状态与目标编辑器，提交目标编辑、状态修改与删除并核对回执；计时、编辑草稿与回执状态在 goal/state.js。

import { createButton } from "../../ui/button.js";
import { confirmAction, createModalDialog } from "../../ui/dialog.js";
import { $, button, element } from "../../ui/dom.js";
import { icon } from "../../ui/icons.js";
import { createTextarea } from "../../ui/input.js";
import { notice } from "../../ui/notice.js";
import { reloadThread } from "../../core/actions.js";
import {
  canMainPaneTakeFocus, getConversationPanesForThread, getMainPaneRef, readMainSessionState
} from "../../core/pane-registry.js";
import { connected, session } from "../../core/state.js";
import { randomId } from "../../core/util.js";
import { api, operationErrorState, receiptResultState } from "../api.js";
import { pendingFeedbackReady } from "../composer/send-state.js";
import {
  editableGoalStatuses, fitGoalEditor, goalEditBaseline, goalEditDraftFor, goalEditPendingFor,
  goalEditReceiptRequestFor, goalStatusView, sameGoalEditBaseline,
  setGoalEditDraftFor, setGoalEditPendingFor, setGoalEditPollTimerFor, setGoalEditReceiptRequestFor,
  stopGoalLiveTimer, updateGoalLiveView, validGoalEditPayload
} from "./state.js";
import { isClaude, threadReadOnly } from "../session/capabilities.js";
import { currentThreadDisplay } from "../session/thread-cache.js";
import { receiptNotice } from "../conversation/receipt-context.js";

function scheduleGoalEditReceipt(threadId = readMainSessionState().selectedId) {
  if (!threadId) return;
  setGoalEditPollTimerFor(threadId, null);
  const record = goalEditPendingFor(threadId);
  if (record?.state !== "pending") return;
  setGoalEditPollTimerFor(threadId, setTimeout(() => {
    setGoalEditPollTimerFor(threadId, null);
    if (goalEditPendingFor(threadId)?.id !== record.id) return;
    void resolveGoalEditReceipt(threadId).catch(error => {
      if (error.operationState === "failed") {
        receiptNotice(record, error.message, true);
        return;
      }
      const current = goalEditPendingFor(threadId);
      if (current?.id !== record.id) return;
      setGoalEditPendingFor(threadId, { ...current, state: "unknown" });
      renderGoalStatus();
    });
  }, 2000));
}
async function applyGoalEditReceipt(record, receipt, { pane = null } = {}) {
  const threadId = record?.payload?.threadId;
  if (!threadId || goalEditPendingFor(threadId)?.id !== record.id || record.deviceId !== session?.device.id) return "stale";
  receipt = { ...receipt, state: receiptResultState(receipt) };
  if (receipt.state === "pending") {
    setGoalEditPendingFor(threadId, { ...record, state: "pending" });
    scheduleGoalEditReceipt(threadId);
    renderGoalStatus();
    return "pending";
  }
  if (receipt.state === "unknown") {
    setGoalEditPendingFor(threadId, { ...record, state: "unknown" });
    renderGoalStatus();
    return "unknown";
  }
  setGoalEditPendingFor(threadId, null);
  if (receipt.state === "failed") {
    const error = Object.assign(new Error(receipt.result?.message || "原生目标更新未完成"),
      { code: receipt.result?.code || 503, operationState: "failed" });
    if (error.code === 409 && readMainSessionState().selectedId === threadId) {
      await reloadThread().catch(() => {});
    }
    renderGoalStatus();
    throw error;
  }
  if (receipt.state !== "completed") {
    renderGoalStatus();
    throw new Error("目标操作回执状态无效");
  }
  if (receipt.result?.backend === "claude" && receipt.result?.ok === true
      && receipt.result?.nativeCommand?.name === "goal"
      && receipt.result.threadId === threadId) {
    setGoalEditDraftFor(threadId, null);
    renderGoalStatus();
    if (readMainSessionState().selectedId === threadId) await reloadThread();
    return "completed";
  }
  const operation = record.payload.operation ?? "edit";
  const updated = receipt.result?.goal;
  const updatedBaseline = goalEditBaseline(updated);
  const expectedStatus = operation === "pause" ? "paused"
    : operation === "resume" ? "active" : record.payload.expectedStatus;
  if (receipt.result?.threadId !== threadId
      || (operation === "delete" ? updated !== null
        : !updatedBaseline || updatedBaseline.createdAt !== record.payload.expectedCreatedAt
          || updatedBaseline.objective !== record.payload.objective
          || updatedBaseline.status !== expectedStatus)) {
    setGoalEditPendingFor(threadId, { ...record, state: "unknown" });
    renderGoalStatus();
    throw new Error("目标操作回执内容无效。不会重复提交，请在桌面核对");
  }
  const expectedBaseline = {
    objective: record.payload.expectedObjective,
    status: record.payload.expectedStatus,
    createdAt: record.payload.expectedCreatedAt
  };
  const targetPanes = pane
    ? [pane]
    : (typeof getConversationPanesForThread === "function"
      ? getConversationPanesForThread(threadId, { includeMain: true }) : []);
  // 先统一校验各面板基线，再以 broadcast: false 逐一更新，避免第 1 个面板广播提前改写第 2 个面板的 thread.goal 导致基线误拒。
  const matchingPanes = targetPanes.filter(targetPane =>
    targetPane?.state?.thread?.id === threadId
    && sameGoalEditBaseline(targetPane.state.thread.goal, expectedBaseline)
  );
  for (const targetPane of matchingPanes) {
    targetPane.applyGoalUpdate?.(updated, {
      threadId,
      matchBaseline: null,
      render: !targetPane.primaryMain,
      broadcast: false
    });
  }
  setGoalEditDraftFor(threadId, null);
  renderGoalStatus();
  if (operation === "edit") receiptNotice(record, "目标已更新");
  return "completed";
}
async function resolveGoalEditReceipt(threadId = readMainSessionState().selectedId) {
  const record = goalEditPendingFor(threadId);
  const inFlight = goalEditReceiptRequestFor(threadId);
  if (!record || !session) return null;
  if (inFlight && (!inFlight._recordId || inFlight._recordId === record.id)) return inFlight;
  if (record.deviceId !== session.device.id) {
    renderGoalStatus();
    notice("目标操作回执属于旧设备授权。请在桌面核对后解除锁定。", true);
    return null;
  }
  const request = (async () => {
    try {
      return await applyGoalEditReceipt(record, await api(`/api/receipts/${record.id}`));
    } catch (error) {
      if (goalEditPendingFor(threadId)?.id !== record.id) throw error;
      if (error.code === 404) {
        setGoalEditPendingFor(threadId, { ...record, state: "unknown" });
        renderGoalStatus();
      } else if (record.state === "pending") scheduleGoalEditReceipt(threadId);
      throw error;
    } finally {
      if (goalEditReceiptRequestFor(threadId) === request) setGoalEditReceiptRequestFor(threadId, null);
    }
  })();
  request._recordId = record.id;
  setGoalEditReceiptRequestFor(threadId, request);
  return request;
}
function beginGoalEdit(goal) {
  // 用户确认方案 A（2026-12-01）：Antigravity 原生 /goal 仅当轮只读展示，禁止编辑。
  if (goal?.source === "antigravity") return;
  const id = readMainSessionState().selectedId;
  if (threadReadOnly() || !id || readMainSessionState().thread?.id !== id) return;
  const pendingRecord = goalEditPendingFor(id);
  const baseline = goalEditBaseline(goal) || (pendingRecord ? {
    objective: pendingRecord.payload.expectedObjective,
    status: pendingRecord.payload.expectedStatus,
    createdAt: pendingRecord.payload.expectedCreatedAt
  } : null);
  if (!baseline) { notice("当前目标不可编辑，请重新读取会话", true); return; }
  if (!pendingRecord && (threadReadOnly() || !connected)) {
    notice(threadReadOnly() ? "当前为只读访问，不能编辑目标" : "本机连接中断，不能编辑目标", true);
    return;
  }
  if (goalEditDraftFor(id)) {
    renderGoalEditor(goal, pendingRecord);
    queueMicrotask(() => { if ($("#goal-edit-dialog")?.open) $("#goal-edit-input")?.focus(); });
    return;
  }
  setGoalEditDraftFor(id, {
    threadId: id, baseline,
    objective: pendingRecord?.payload.objective || baseline.objective
  });
  renderGoalStatus();
  queueMicrotask(() => { if ($("#goal-edit-dialog")?.open) $("#goal-edit-input")?.focus(); });
}
function cancelGoalEdit(threadId = null) {
  const dialog = $("#goal-edit-dialog");
  const targetId = typeof threadId === "string" && threadId
    ? threadId : (dialog?.dataset?.threadId || readMainSessionState().selectedId);
  if (targetId) setGoalEditDraftFor(targetId, null);
  if (dialog?.open) dialog.close("cancel");
  else dialog?.remove();
  renderGoalStatus();
  queueMicrotask(() => {
    const btn = getMainPaneRef("goalArea")?.querySelector?.(".goal-edit-button");
    if (btn?.isConnected && canMainPaneTakeFocus(getMainPaneRef("prompt"))) btn.focus();
  });
}
async function submitGoalEdit() {
  const id = readMainSessionState().selectedId;
  const draft = goalEditDraftFor(id);
  if (!draft || goalEditPendingFor(id) || threadReadOnly(draft.threadId) || !connected || readMainSessionState().selectedId !== draft.threadId
      || readMainSessionState().thread?.id !== draft.threadId) return;
  if (!sameGoalEditBaseline(readMainSessionState().thread.goal, draft.baseline)) {
    await reloadThread().catch(() => {});
    renderGoalStatus();
    notice("目标已发生变化，请重新打开后编辑", true);
    return;
  }
  const objective = draft.objective.trim();
  const payload = {
    threadId: draft.threadId, objective, expectedCreatedAt: draft.baseline.createdAt,
    expectedObjective: draft.baseline.objective, expectedStatus: draft.baseline.status
  };
  if (!validGoalEditPayload(payload)) { notice("目标内容不能为空或超过 16 KiB", true); return; }
  await submitGoalUpdate(payload);
}
async function changeGoalState(operation, goal) {
  // 用户确认方案 A（2026-12-01）：Antigravity 原生 /goal 不支持暂停、恢复或清除。
  if (goal?.source === "antigravity") return;
  const id = readMainSessionState().selectedId, baseline = goalEditBaseline(goal);
  if (!baseline || readMainSessionState().thread?.id !== id || goalEditPendingFor(id) || goalEditDraftFor(id)
      || threadReadOnly(id) || !connected) return;
  const payload = { threadId: id, operation, objective: baseline.objective,
    expectedCreatedAt: baseline.createdAt, expectedObjective: baseline.objective,
    expectedStatus: baseline.status };
  if (!validGoalEditPayload(payload)) return;
  if (operation === "delete" && !await confirmAction("删除目标",
    "删除当前目标？会话消息会保留。", "删除目标", true)) return;
  if (readMainSessionState().selectedId !== id || readMainSessionState().thread?.id !== id || threadReadOnly(id) || !connected
      || goalEditPendingFor(id) || goalEditDraftFor(id)) return;
  if (!sameGoalEditBaseline(readMainSessionState().thread.goal, baseline)) {
    notice("目标已发生变化，请确认当前状态后再操作", true);
    return;
  }
  await submitGoalUpdate(payload);
}
async function submitGoalUpdate(payload) {
  const threadId = payload.threadId;
  const record = { id: randomId(), deviceId: session.device.id, payload, state: "submitting" };
  try {
    setGoalEditPendingFor(threadId, record, true);
    renderGoalStatus();
    const receipt = await api("/api/action/updateGoal", payload, record.id);
    await applyGoalEditReceipt(record, receipt);
  } catch (error) {
    if (goalEditPendingFor(threadId)?.id === record.id)
      setGoalEditPendingFor(threadId, operationErrorState(error) === "failed" ? null : { ...record, state: "unknown" });
    renderGoalStatus();
    if (operationErrorState(error) === "failed") receiptNotice(record, error.message, true);
  }
}
function renderGoalEditor(goal, pendingRecord) {
  const threadId = readMainSessionState().thread?.id || "";
  const draft = goalEditDraftFor(threadId);
  let dialog = $("#goal-edit-dialog");
  if (!draft) {
    if (dialog?.open) dialog.close("cancel");
    else dialog?.remove();
    return;
  }
  const baseline = draft.baseline;
  if (dialog?.dataset.threadId !== draft.threadId) {
    dialog?.remove();
    dialog = null;
  }
  if (dialog) {
    dialog.goalEditorSync?.(goal, pendingRecord);
    return;
  }

  const controlPending = pendingRecord && (pendingRecord.payload.operation ?? "edit") !== "edit";
  const modal = createModalDialog({
    id: "goal-edit-dialog",
    title: controlPending ? "核对目标操作" : "编辑目标",
    titleId: "goal-edit-title",
    className: "goal-edit-dialog",
    headClassName: "goal-edit-heading",
    bodyClassName: "goal-edit-scroll",
    footClassName: "goal-edit-actions",
    closeLabel: "关闭目标编辑并取消草稿",
    closeClassName: "goal-edit-close",
    closeOnBackdrop: true,
    closeMenusOnOpen: false,
    nativeBack: false,
    onRequestClose: () => cancelGoalEdit(draft.threadId),
  });
  dialog = modal.dialog;
  dialog.dataset.threadId = draft.threadId;
  const { title, body: scroll, foot: actions } = modal;
  const field = element("div", "goal-edit-field");
  const input = createTextarea({
    id: "goal-edit-input",
    value: draft.objective,
    maxLength: isClaude() ? 4000 : 16 * 1024,
    rows: 4,
    ariaLabel: "目标内容",
    className: "goal-edit-input",
  });
  const count = element("span", "goal-edit-count muted");
  field.append(input, count);
  const status = element("div", "goal-edit-status muted");
  status.hidden = true;
  scroll.append(field, status);
  const receiptActions = element("div", "goal-edit-receipt-actions");
  const primaryActions = element("div", "goal-edit-primary-actions");
  const revert = createButton({
    label: "还原", accessibleLabel: "还原目标编辑内容", variant: "secondary",
    onClick: () => {
      if (goalEditPendingFor(draft.threadId)) return;
      input.value = baseline.objective;
      sync();
      input.focus();
    },
  });
  const cancel = createButton({ label: "取消", accessibleLabel: "取消目标编辑草稿", variant: "secondary", onClick: () => cancelGoalEdit(draft.threadId) });
  const check = createButton({
    label: "查回执", accessibleLabel: "只查询目标操作回执，不会重复提交", variant: "secondary",
    onClick: () => {
      check.disabled = true;
      void resolveGoalEditReceipt(draft.threadId).catch(error => notice(`查询目标操作回执失败：${error.message}`, true))
        .finally(() => renderGoalStatus());
    },
  });
  const unlock = createButton({
    label: "已在桌面核对", accessibleLabel: "确认在桌面核对后解除目标操作锁定", variant: "secondary",
    onClick: async () => {
      const current = goalEditPendingFor(draft.threadId);
      if (await confirmAction("解除目标操作锁定",
        "请先在本机客户端核对当前会话目标状态。解除锁定不会再次提交；仅在已确认操作完成或未执行后继续。",
        "已核对，解除锁定", true) && goalEditPendingFor(draft.threadId) === current) {
        setGoalEditPendingFor(draft.threadId, null);
        setGoalEditDraftFor(draft.threadId, null);
        renderGoalStatus();
      }
    },
  });
  const save = createButton({ label: "保存", accessibleLabel: "保存目标内容", variant: "primary", onClick: () => void submitGoalEdit() });
  receiptActions.append(check, unlock);
  primaryActions.append(revert, cancel, save);
  actions.append(receiptActions, primaryActions);

  const sync = (currentGoal = readMainSessionState().thread?.goal, currentRecord = goalEditPendingFor(draft.threadId)) => {
    const bytes = new TextEncoder().encode(input.value.trim()).byteLength;
    const record = currentRecord;
    const controlPending = record && (record.payload.operation ?? "edit") !== "edit";
    title.textContent = controlPending ? "核对目标操作" : "编辑目标";
    const unavailable = !!record && record.deviceId !== session?.device.id;
    const activeDraft = goalEditDraftFor(draft.threadId);
    if (activeDraft === draft && readMainSessionState().thread?.id === draft.threadId) activeDraft.objective = input.value;
    const charLimited = isClaude();
    const tooLong = charLimited ? input.value.trim().length > 4000 : bytes > 16 * 1024;
    count.textContent = charLimited ? `${input.value.trim().length} / 4,000`
      : `${bytes.toLocaleString("zh-CN")} / 16,384 B`;
    count.classList.toggle("error-text", tooLong);
    const baselineChanged = !sameGoalEditBaseline(currentGoal, baseline);
    const feedbackReady = !!record && pendingFeedbackReady(record);
    status.textContent = record ? unavailable ? "回执属于旧设备授权，已锁定重复提交"
      : feedbackReady ? "正在确认目标操作结果。" : "正在处理目标操作…"
      : baselineChanged ? "原生目标已发生变化，当前草稿未丢失；请取消后重新打开编辑。" : "";
    status.hidden = !status.textContent;
    status.classList.toggle("error-text", unavailable || baselineChanged && !record);
    check.hidden = !record || unavailable || !feedbackReady;
    check.disabled = !connected || !!goalEditReceiptRequestFor(draft.threadId);
    unlock.hidden = !record || !unavailable && !feedbackReady;
    revert.hidden = !!controlPending;
    save.hidden = !!controlPending;
    revert.disabled = !!record;
    input.disabled = !!record;
    save.disabled = !!record || threadReadOnly() || !connected || !input.value.trim()
      || tooLong || input.value.trim() === baseline.objective || baselineChanged;
    fitGoalEditor();
  };
  input.oninput = () => sync();
  input.onkeydown = event => {
    if (event.key === "Enter" && (event.ctrlKey || event.metaKey) && !save.disabled) {
      event.preventDefault();
      void submitGoalEdit();
    }
  };
  dialog.goalEditorSync = sync;
  modal.open();
  sync(goal, pendingRecord);
  if (!input.disabled && dialog.open) input.focus();
}
export function renderGoalStatus(rootOverride = null) {
  const root = rootOverride || getMainPaneRef("goalArea");
  if (!root) { stopGoalLiveTimer(); return null; }
  const display = currentThreadDisplay(), goal = display?.goal;
  const threadId = readMainSessionState().thread?.id || "";
  const ready = !!threadId && threadId === readMainSessionState().selectedId && Object.hasOwn(readMainSessionState().thread, "goal");
  const objective = typeof goal?.objective === "string" ? goal.objective.trim() : "";
  const status = typeof goal?.status === "string" ? goal.status : "";
  const hasCurrentGoal = !!objective && !!status && status !== "complete";
  const pendingRecord = goalEditPendingFor(threadId);
  const editing = Boolean(goalEditDraftFor(threadId));
  const signature = JSON.stringify([display?.id, objective, status, goal?.source ?? null, goal?.createdAt ?? null, goal?.reason ?? null, ready,
    threadReadOnly(), connected, editing,
    pendingRecord ? [pendingRecord.id, pendingRecord.state, pendingRecord.deviceId === session?.device.id,
      pendingFeedbackReady(pendingRecord)] : null]);
  if (root.dataset.goalSignature === signature) {
    updateGoalLiveView(root, goal);
    renderGoalEditor(goal, pendingRecord);
    return root.firstElementChild;
  }
  const expanded = root.dataset.goalThread === display?.id && root.querySelector(".goal-card")?.open;
  root.dataset.goalSignature = signature;
  root.dataset.goalThread = display?.id || "";
  root.replaceChildren();
  root.hidden = !hasCurrentGoal && (!pendingRecord || pendingRecord.deviceId === session?.device.id && !pendingFeedbackReady(pendingRecord));
  if (root.hidden) {
    stopGoalLiveTimer();
    renderGoalEditor(goal, pendingRecord);
    // 恢复时可能还没有目标卡，待处理回执仍走同一次只读查询，不依赖卡片可见。
    if (pendingRecord?.state === "pending") queueMicrotask(() => void resolveGoalEditReceipt(threadId).catch(() => {}));
    return null;
  }
  if (!hasCurrentGoal && pendingRecord) {
    stopGoalLiveTimer();
    const recovery = element("div", "goal-recovery-row");
    recovery.append(icon("target"), element("span", "", "正在确认目标操作结果。"));
    const recover = createButton({ label: "核对", accessibleLabel: "核对目标操作回执", variant: "text", size: "sm", onClick: () => beginGoalEdit(null) });
    recovery.append(recover);
    root.append(recovery);
    renderGoalEditor(goal, pendingRecord);
    if (pendingRecord.state === "pending") queueMicrotask(() => void resolveGoalEditReceipt(threadId).catch(() => {}));
    return recovery;
  }

  const state = goalStatusView(status);
  const shell = element("div", "goal-card-shell");
  const card = element("details", `goal-card goal-${state.tone}`);
  card.open = !!expanded;
  const summary = element("summary", "goal-summary");
  summary.title = "查看目标详情";
  const heading = element("span", "goal-heading");
  heading.append(icon("target"), element("strong", "", state.title));
  summary.append(heading, element("span", "goal-preview", objective));
  summary.append(element("span", "goal-duration"));
  const body = element("div", "goal-body");
  // 用户确认方案 A（2026-12-01）：Antigravity 原生 /goal 仅在当轮执行期间以只读目标条展示，隐藏全部控制按钮。
  const agyReadOnly = goal?.source === "antigravity";
  body.append(element("p", "goal-objective", objective));
  if (goal?.source === "claude" && typeof goal.reason === "string" && goal.reason)
    body.append(element("p", "muted", goal.reason));
  if (agyReadOnly)
    body.append(element("p", "muted", "当前轮次由 Antigravity 原生 /goal 执行。如需停止，请先点击停止中断本轮，再发消息告知停止追求该目标。"));

  const metrics = element("dl", "goal-metrics");
  const addMetric = (key, label) => {
    const row = element("div", `goal-metric goal-metric-${key}`);
    row.append(element("dt", "", label), element("dd"));
    metrics.append(row);
  };
  addMetric("tokens-used", "已用 Token");
  addMetric("token-budget", "Token 预算");
  addMetric("tokens-remaining", "剩余 Token");
  addMetric("duration", "运行时间");
  // 沿用既有目标详情布局，只在原生明确报告轮次时显示，不增加固定占位。
  addMetric("iterations", "执行轮次");
  body.append(metrics);
  card.append(summary, body);
  const controls = element("div", "goal-controls");
  const canEdit = !agyReadOnly && readMainSessionState().thread?.capabilities?.goalEdit !== false;
  const canToggle = !agyReadOnly && goal?.source !== "claude"
    && (readMainSessionState().thread?.capabilities?.goalPause !== false || readMainSessionState().thread?.capabilities?.goalResume !== false);
  const canDelete = !agyReadOnly && readMainSessionState().thread?.capabilities?.goalClear !== false;
  const edit = button("", pendingRecord ? "核对目标操作回执" : editing ? "继续编辑目标" : "编辑目标",
    () => beginGoalEdit(goal), "goal-edit-button");
  edit.replaceChildren(icon("edit"));
  edit.hidden = threadReadOnly() || !canEdit;
  const editable = editableGoalStatuses.includes(status);
  edit.disabled = !ready || (!pendingRecord && (!editable || threadReadOnly() || !connected));
  edit.title = pendingRecord ? "目标操作待确认，点击核对回执"
    : editing ? "继续编辑目标"
    : !editable ? "已完成目标不能编辑"
      : threadReadOnly() ? "当前为只读访问"
        : !connected ? "本机连接中断" : "编辑目标";
  const running = status === "active";
  const toggle = button("", running ? "暂停目标" : "开始目标",
    () => void changeGoalState(running ? "pause" : "resume", goal), "goal-action-button");
  toggle.append(icon(running ? "pause" : "play"));
  // Claude 首期仅对接原生创建/替换/清除；Antigravity 原生 /goal 无暂停、恢复、清除与编辑，隐藏全部控制按钮。
  toggle.hidden = !canToggle;
  const remove = button("", "删除目标", () => void changeGoalState("delete", goal),
    "goal-action-button goal-delete-button");
  remove.append(icon("trash"));
  remove.hidden = !canDelete;
  // 按 threadId 完全隔离：只锁定当前会话的待确认目标操作或未提交草稿，不同会话之间互不阻塞。
  const locked = !ready || !!pendingRecord || editing || !connected || threadReadOnly();
  toggle.disabled = locked || !["active", "paused", "blocked"].includes(status);
  remove.disabled = locked || !editable;
  if (status === "budgetLimited" || status === "usageLimited") {
    toggle.title = status === "budgetLimited" ? "目标预算已用尽" : "当前用量受限";
  }
  controls.hidden = threadReadOnly() || !canEdit && !canToggle && !canDelete;
  controls.append(edit, toggle, remove);
  shell.append(card, controls);
  root.append(shell);
  updateGoalLiveView(root, goal);
  renderGoalEditor(goal, pendingRecord);
  if (pendingRecord?.state === "pending") queueMicrotask(() => void resolveGoalEditReceipt(threadId).catch(() => {}));
  return card;
}
