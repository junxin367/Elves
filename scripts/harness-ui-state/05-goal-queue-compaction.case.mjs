import test from "node:test";
import assert from "node:assert/strict";
import { messageActionState } from "../../assets/harness/message-actions.js";
import { normalizeBackgroundTasks, taskNoticeText } from "../../assets/harness/background-tasks.js";
import {
  deferred,
  jsonResponse,
  nodeVm,
  remoteSource,
  sourceSection,
  vm,
} from "./shared-core.mjs";
import {
  cachedControlsHarness,
  compactionRenderer,
  draftOwnerHarness,
  goalControlHarness,
  queueDeliveryHarness,
  queuedEditFeedbackHarness,
  queuedEditPersistenceHarness,
  sharedOrdinaryDraftHarness,
  transportClient,
  unfinishedQueueEditHarness,
} from "./shared-harnesses.mjs";

function createLinkedReceiptActivity(getContext) {
  const active = new Set();
  const sync = () => {
    const ctx = getContext();
    if (!ctx) return;
    ctx.busy = [...active].some(item => item.kind !== "stop");
    ctx.stopping = [...active].some(item => item.kind === "stop");
  };
  return {
    beginReceiptActivity(payload, kind = "write") {
      const token = { threadId: payload?.threadId || "", kind };
      active.add(token);
      sync();
      const finish = () => { if (active.delete(token)) sync(); };
      finish.hasOtherBusy = () => [...active].some(item =>
        item !== token && item.kind !== "stop" && item.threadId === token.threadId);
      return finish;
    },
    receiptActivityForThread(tid) {
      const matched = [...active].filter(item => item.threadId === tid);
      return {
        busy: matched.some(item => item.kind !== "stop"),
        stopping: matched.some(item => item.kind === "stop"),
        sending: null
      };
    }
  };
}

test("只读、预算受限和删除确认期间目标变化时不派发错误操作", async () => {
  const locked = goalControlHarness({ readOnly: true });
  await locked.context.changeGoalState("pause", locked.context.thread.goal);
  assert.equal(locked.calls.length, 0);
  const budget = goalControlHarness({ status: "budgetLimited" });
  await budget.context.changeGoalState("resume", budget.context.thread.goal);
  assert.equal(budget.calls.length, 0);
  const changed = goalControlHarness();
  changed.context.confirmAction = async () => {
    changed.context.thread.goal = { ...changed.context.thread.goal, objective: "另一个目标", createdAt: 200 };
    return true;
  };
  await changed.context.changeGoalState("delete", changed.context.thread.goal);
  assert.equal(changed.calls.length, 0);
  assert.equal(changed.context.thread.goal.objective, "另一个目标");
});


test("目标操作结果未知时只查原回执，不重复暂停或删除，不覆盖后来目标", async () => {
  const { context, calls, pending } = goalControlHarness();
  const original = structuredClone(context.thread.goal);
  context.respond = () => ({ state: "unknown", result: { outcomeUnknown: true } });
  await context.changeGoalState("pause", original);
  const receiptId = pending().id;
  await context.changeGoalState("pause", original);
  await context.changeGoalState("delete", original);
  assert.equal(calls.length, 1);
  context.thread.goal = { ...original, objective: "后来创建的目标", createdAt: 200 };
  context.respond = () => ({ state: "completed", result: {
    threadId: "main", goal: { ...original, status: "paused" },
  } });
  await context.resolveGoalEditReceipt();
  assert.equal(calls.length, 2);
  assert.equal(calls[1].path, `/api/receipts/${receiptId}`);
  assert.equal(pending(), null);
  assert.equal(context.thread.goal.objective, "后来创建的目标");
});


test("目标明确未提交的503解除回执锁，网关失败或显式未知仍保留原请求", async () => {
  for (const [failure, locked] of [
    [{ code: 503, notSubmitted: true }, false],
    [{ code: 409 }, false],
    [{ code: 502 }, true],
    [{ code: 409, outcomeUnknown: true }, true],
  ]) {
    const h = goalControlHarness();
    h.context.respond = () => { throw Object.assign(new Error("原始失败原因"), failure); };
    await h.context.changeGoalState("pause", h.context.thread.goal);
    assert.equal(!!h.pending(), locked, JSON.stringify(failure));
    assert.deepEqual(h.notices, locked ? [] : ["原始失败原因"], "未知保留原恢复区，明确失败只通知原文");
    assert.equal(h.calls.length, 1);
  }
});


test("审批收到明确失败回执后不要求核对，503拒绝与409冲突保留原错误", async () => {
  for (const code of [409, 503]) {
    const request = { id: "approval", method: "item/commandExecution/requestApproval" }, notices = [];
    const state = { sourceVersion: 1, generation: 1 };
    const context = nodeVm.createContext({
      connected: true, selectedId: "main", session: { device: { id: "device" } },
      thread: { id: "main", requests: [request] }, approvalReplies: new Map(),
      threadReadOnly: () => false, approvalsAllowed: () => true,
      blockingApprovalIdentity: () => "same", approvalReplyKey: () => "key", blockingRequestState: () => state,
      setApprovalSignature() {}, renderApprovals() {}, reloadThread: async () => {},
      notice: message => notices.push(message),
      mutate: async () => { throw Object.assign(new Error("原生拒绝原文"), { approvalState: "failed", code }); },
    });
    vm.runInContext(sourceSection("async function submitBlockingRequest(", "async function applyQuestionReceipt("), context);
    await context.submitBlockingRequest("main", request, "approve", { decision: "accept" });
    assert.equal(context.approvalReplies.size, 0);
    assert.deepEqual(notices, ["原生拒绝原文"]);
  }
});


test("审批已接受后状态刷新失败，不得重新显示回执确认或清除之后的审批", async () => {
  const request = { id: "approval", method: "item/commandExecution/requestApproval" }, notices = [];
  const state = { sourceVersion: 1, generation: 1 };
  const context = nodeVm.createContext({
    connected: true, selectedId: "main", session: { device: { id: "device" } },
    thread: { id: "main", requests: [request] }, approvalReplies: new Map(),
    threadReadOnly: () => false, approvalsAllowed: () => true,
    blockingApprovalIdentity: () => "same", approvalReplyKey: () => "key", blockingRequestState: () => state,
    applyBlockingRequestsSnapshot: () => false, requestsSnapshotIsVersioned: () => false,
    setApprovalSignature() {}, renderApprovals() {},
    reloadThread: async () => { throw new Error("只读刷新失败"); },
    notice: message => notices.push(message), mutate: async () => ({ ok: true }),
  });
  vm.runInContext(sourceSection("async function submitBlockingRequest(", "async function applyQuestionReceipt("), context);
  await context.submitBlockingRequest("main", request, "approve", { decision: "accept" });
  assert.equal(context.approvalReplies.get("key").state, "pending", "等原生快照同步，不变成送达未知");
  assert.deepEqual(notices, []);
});


test("原有目标正文编辑仍兼容没有operation的请求，不改变目标暂停状态", async () => {
  const { context, calls } = goalControlHarness({ status: "paused" });
  vm.runInContext(`goalEditDraft = { threadId:"main",
    baseline:goalEditBaseline(thread.goal), objective:"修改后的目标" }`, context);
  await context.submitGoalEdit();
  assert.equal(calls.length, 1);
  assert.equal(Object.hasOwn(calls[0].payload, "operation"), false);
  assert.equal(context.thread.goal.objective, "修改后的目标");
  assert.equal(context.thread.goal.status, "paused");
});


test("排队压缩按操作展示，可删除和重排，执行中不能引导或编辑", () => {
  const messages = [
    { id: "compact", action: "compact", text: "压缩上下文", submission: { status: "queued" } },
    { id: "ordinary", text: "普通消息", submission: { status: "queued" } },
  ];
  const { context } = queueDeliveryHarness(messages);
  context.thread.status = "active";
  const row = context.renderQueuedMessages(messages).children[0];
  assert.equal(row.children.find(node => node.className === "queued-steer-button").disabled, true);
  const menu = row.children.find(node => node.className === "queued-menu-button");
  assert.equal(menu.menuOptions.length, 2);
  assert.equal(menu.menuOptions[0].value, "pause");
  assert.equal(menu.menuOptions[1].value, "remove");
  assert.equal(context.queueReorderAvailable(), true);
  context.thread.status = "idle";
  assert.equal(context.renderQueuedMessages(messages).children[0].children
    .find(node => node.className === "queued-steer-button").disabled, false);
});


test("已接受的本地队列残留不算待执行，不提供引导、编辑或重排，保留明确移除入口", () => {
  const messages = [
    { id: "consumed", clientUserMessageId: "client-a", createdAt: 1, text: "已接受的原消息",
      submission: { status: "queued" }, remoteDeliveryState: "accepted", remoteQueueSyncPending: true },
    { id: "waiting", clientUserMessageId: "client-b", createdAt: 2, text: "尚未执行的消息",
      submission: { status: "queued" } },
  ];
  const { context, notices } = queueDeliveryHarness(messages);
  const queue = context.renderQueuedMessages(messages);
  assert.equal(queue.attributes["aria-label"], "原生消息队列，1 条待执行，1 条已发送待同步");
  const accepted = queue.children.find(row => row.dataset.messageId === "consumed");
  const status = accepted.children.find(node => node.className === "queued-steer-button");
  assert.equal(status.disabled, true);
  assert.equal(status.attributes["aria-label"], "消息已发送，队列记录待同步");
  const menu = accepted.children.find(node => node.className === "queued-menu-button");
  assert.equal(menu.disabled, false, "只限制受影响动作，保留用户显式移除记录");
  assert.equal(menu.menuOptions.find(option => option.label === "编辑消息").disabled, true);
  assert.equal(menu.menuOptions.find(option => option.value === "remove").label, "移除已发送记录");
  assert.equal(context.queueReorderAvailable(), false);
  const waiting = queue.children.find(row => row.dataset.messageId === "waiting");
  assert.equal(waiting.children.find(node => node.className === "queued-steer-button").disabled, false);
  context.applyQueuedSendResult("main", {
    threadId: "main", deliveryState: "accepted", queueSyncPending: true, queuedMessages: messages,
  }, 1);
  assert.deepEqual(notices, [], "已发送状态由队列条目展示，不额外弹出提示");
});


test("普通队列仍按待执行显示，保留引导、编辑、删除及排序", () => {
  const messages = ["a", "b"].map((id, index) => ({
    id, clientUserMessageId: `client-${id}`, createdAt: index + 1, text: `待执行-${id}`,
    submission: { status: "queued" },
  }));
  const { context } = queueDeliveryHarness(messages);
  const queue = context.renderQueuedMessages(messages);
  assert.equal(queue.attributes["aria-label"], "原生消息队列，2 条待执行");
  assert.equal(context.queueReorderAvailable(), true);
  for (const row of queue.children) {
    assert.equal(row.children.find(node => node.className === "queued-steer-button").disabled, false);
    const menu = row.children.find(node => node.className === "queued-menu-button");
    assert.equal(menu.menuOptions.find(option => option.label === "编辑消息").disabled, false);
    assert.equal(menu.menuOptions.find(option => option.value === "remove").label, "删除消息");
  }
});


test("主会话与侧边压缩期间只禁用引导，队列编辑、删除和排序保持可用", () => {
  for (const serviceSide of [false, true]) {
    const messages = ["a", "b"].map((id, index) => ({
      id, clientUserMessageId: `client-${id}`, createdAt: index + 1, text: `待执行-${id}`,
      submission: { status: "queued" },
    }));
    const { context } = queueDeliveryHarness(messages);
    context.thread.serviceSide = serviceSide;
    context.compactionLocked = () => true;
    assert.equal(context.queueReorderAvailable(), true);
    for (const row of context.renderQueuedMessages(messages).children) {
      assert.equal(row.children.find(node => node.className === "queued-steer-button").disabled, true);
      assert.equal(row.children.find(node => node.className.includes("queued-drag-handle")).disabled, false);
      const menu = row.children.find(node => node.className === "queued-menu-button");
      assert.equal(menu.disabled, false);
      assert.equal(menu.menuOptions.find(option => option.label === "编辑消息").disabled, false);
      assert.equal(menu.menuOptions.find(option => option.value === "remove").disabled, undefined);
    }
  }
});


test("侧边已确认压缩可排队发送，未知回执和旧授权仍要求核对", () => {
  const context = nodeVm.createContext({
    selectedId: "side", session: { device: { id: "device" }, capabilities: { compactionQueueSend: true } },
    isClaude: () => false, serviceSideThread: () => true, compactionLocked: () => true,
    compaction: { state: "running", nativeConfirmed: true },
    currentCompaction: () => context.compaction,
  });
  nodeVm.runInContext(sourceSection("function compactionQueueSendReason(", "function persistCompactions("), context);
  assert.equal(context.compactionQueueSendReason(), "");
  context.compaction = { state: "unknown" };
  assert.match(context.compactionQueueSendReason(), /结果仍待确认/);
  context.compaction = { state: "running", deviceId: "old-device" };
  assert.match(context.compactionQueueSendReason(), /旧设备授权/);
});


test("Claude 仅按原生能力提供一次整队立即执行，不开放逐条编辑、删除或排序", () => {
  const messages = ["a", "b"].map(id => ({ id, text: `待执行-${id}` }));
  const { context } = queueDeliveryHarness(messages), calls = [];
  context.thread.backend = "claude";
  context.thread.status = { type: "active" };
  context.thread.capabilities = { queueSendNow: true };
  context.steerQueuedMessage = (threadId, messageId) => calls.push({ threadId, messageId });
  context.openPopup = () => assert.fail("Claude 不应通过右键打开 Codex 队列菜单");
  const queue = context.renderQueuedMessages(messages);
  const actions = queue.children.flatMap(row =>
    row.children.filter(node => node.className === "queued-steer-button"));
  assert.equal(actions.length, 1);
  assert.equal(actions[0].text, "立即执行全部");
  assert.equal(actions[0].disabled, false);
  assert.equal(context.queueReorderAvailable(), false);
  for (const row of queue.children) {
    assert.equal(row.children.some(node => node.className === "queued-menu-button"), false);
    row.oncontextmenu({ preventDefault() {}, target: { closest: () => null } });
  }
  actions[0].action();
  assert.deepEqual(calls, [{ threadId: "main", messageId: "a" }]);
  context.thread.capabilities.queueSendNow = false;
  assert.equal(context.renderQueuedMessages(messages).children.some(row =>
    row.children.some(node => node.className === "queued-steer-button")), false);
});


test("Claude 远程待发送队列逐条引导并开放编辑删除排序，原生已接收记录保持只读", () => {
  const messages = ["B", "C", "D"].map((id,index) => ({
    id, clientUserMessageId:id, createdAt:index+1, text:`待发送-${id}`,
    remoteQueueSource:"remote", submission:{status:"queued"},
  }));
  const {context}=queueDeliveryHarness(messages), calls=[];
  context.thread.backend="claude";
  context.thread.status={type:"active"};
  context.thread.capabilities={remoteQueue:true,queueSendNow:false};
  context.steerQueuedMessage=(threadId,messageId)=>calls.push({threadId,messageId});
  const queue=context.renderQueuedMessages(messages);
  assert.equal(queue.attributes["aria-label"],"远程待发送队列，3 条待执行");
  assert.equal(context.queueReorderAvailable(),true);
  for (const row of queue.children) {
    const action=row.children.find(n=>n.className==="queued-steer-button");
    assert.equal(action.children.at(-1).text,"引导");
    assert.equal(action.disabled,false);
    const menu=row.children.find(n=>n.className==="queued-menu-button");
    assert.equal(menu.menuOptions[0].disabled,false);
    assert.equal(menu.menuOptions[1].label,"暂停消息");
    assert.equal(menu.menuOptions[1].icon,"pauseMenu");
    assert.equal(menu.menuOptions[1].disabled,false);
    assert.equal(menu.menuOptions[2].label,"删除消息");
    assert.notEqual(row.children[0].hidden,true);
  }
  queue.children[1].children.find(n=>n.className==="queued-steer-button").action();
  assert.deepEqual(calls,[{threadId:"main",messageId:"C"}]);
  const accepted={...messages[0],remoteQueueSource:"native",remoteDeliveryState:"accepted",
    submission:{status:"accepted"},canSendNow:false};
  context.thread.queuedMessages=[accepted,...messages.slice(1)];
  const readonly=context.renderQueuedMessages(context.thread.queuedMessages).children[0];
  assert.equal(readonly.children.find(n=>n.className==="queued-steer-button").disabled,true);
  assert.equal(readonly.children.some(n=>n.className==="queued-menu-button"),false);
});


test("原生暂停的队列消息显示可用重试按钮，点击仍操作原消息", () => {
  for (const submission of [undefined, { status: "queued" }]) {
    const message = { id: "original-queue", text: "原图文消息", clientUserMessageId: "original-client",
      createdAt: 1, pausedReason: "原生准备失败", ...(submission ? { submission } : {}) };
    const { context } = queueDeliveryHarness([message]);
    const calls = [];
    context.steerQueuedMessage = (threadId, messageId) => calls.push({ threadId, messageId });
    const row = context.renderQueuedMessages([message]).children[0];
    const retry = row.children.find(node => node.className === "queued-steer-button");
    assert.equal(retry.attributes["aria-label"], "重试此队列消息");
    assert.equal(retry.title, message.pausedReason);
    assert.equal(retry.children[0].className, "retry");
    assert.equal(retry.children[1].text, "重试");
    assert.equal(retry.disabled, false);
    retry.action();
    assert.deepEqual(calls, [{ threadId: "main", messageId: "original-queue" }]);
  }
});


test("会话恢复执行后，暂停的队列消息显示引导并操作原消息", () => {
  for (const status of ["active", "inProgress", "running", "pending", { type: "active" }, { status: { type: "running" } }]) {
    const message = { id: "paused-queue", text: "保留的排队内容", pausedReason: "消息已暂停",
      submission: { status: "queued" }, canSendNow: true };
    const { context } = queueDeliveryHarness([message]), calls = [];
    context.thread.status = status;
    context.steerQueuedMessage = (threadId, messageId) => calls.push({ threadId, messageId });
    const row = context.renderQueuedMessages([message]).children[0];
    const action = row.children.find(node => node.className === "queued-steer-button");
    assert.equal(action.children[1].text, "引导");
    assert.equal(action.children[0].className, "steer");
    assert.equal(action.attributes["aria-label"], "引导此队列消息");
    assert.equal(action.disabled, false);
    assert.equal(message.pausedReason, "消息已暂停", "显示更新不能伪造队列状态或自动重发");
    assert.equal(calls.length, 0);
    action.action();
    assert.deepEqual(calls, [{ threadId: "main", messageId: message.id }]);
  }
});


test("队列更多菜单在删除项上方提供单条暂停，执行中与空闲均立即切重试并经 resumeQueued 恢复正常态", async () => {
  const normal = {
    id: "m1", text: "第一条排队消息", clientUserMessageId: "c1", createdAt: 1,
    submission: { status: "queued" }, canSendNow: true
  };
  const paused = {
    id: "m2", text: "第二条手动暂停消息", clientUserMessageId: "c2", createdAt: 2,
    manualPaused: true, pausedReason: "已暂停自动发送，点击重试恢复",
    submission: { status: "queued" }, canSendNow: true
  };
  const compactPaused = {
    id: "m3", action: "compact", text: "压缩上下文", clientUserMessageId: "c3", createdAt: 3,
    manualPaused: true, pausedReason: "已暂停自动发送，点击重试恢复",
    submission: { status: "queued" }, canSendNow: true
  };

  for (const activeStatus of [{ type: "active" }, { type: "idle" }]) {
    const { context } = queueDeliveryHarness([normal, paused, compactPaused]);
    context.thread.status = activeStatus;
    const pauseCalls = [], resumeCalls = [], steerCalls = [];
    context.pauseQueuedMessage = (threadId, messageId) => pauseCalls.push({ threadId, messageId });
    context.resumeQueuedMessage = (threadId, messageId) => resumeCalls.push({ threadId, messageId });
    context.steerQueuedMessage = (threadId, messageId) => steerCalls.push({ threadId, messageId });

    const rows = context.renderQueuedMessages([normal, paused, compactPaused]).children;

    // 1) 未暂停消息：更多菜单依次为 编辑消息 -> 暂停消息 -> 删除消息；引导按钮仍保持正常引导。
    const normalBtn = rows[0].children.find(n => n.className === "queued-steer-button");
    const normalMenu = rows[0].children.find(n => n.className === "queued-menu-button");
    assert.deepEqual(Array.from(normalMenu.menuOptions, o => o.label), ["编辑消息", "暂停消息", "删除消息"]);
    assert.equal(normalMenu.menuOptions[1].icon, "pauseMenu");
    assert.equal(normalMenu.menuOptions[1].disabled, false);
    assert.equal(normalBtn.children[1].text, "引导");
    normalMenu.menuOptions[1].action();
    assert.deepEqual(pauseCalls, [{ threadId: "main", messageId: "m1" }]);

    // 2) 手动暂停消息：无论会话执行中还是空闲，引导按钮立即变为可用“重试”并调用 resumeQueuedMessage；暂停菜单项禁用。
    const pausedBtn = rows[1].children.find(n => n.className === "queued-steer-button");
    const pausedMenu = rows[1].children.find(n => n.className === "queued-menu-button");
    assert.equal(pausedBtn.children[0].className, "retry");
    assert.equal(pausedBtn.children[1].text, "重试");
    assert.equal(pausedBtn.attributes["aria-label"], "重试此队列消息");
    assert.equal(pausedBtn.title, "已暂停自动发送，点击重试恢复");
    assert.equal(pausedBtn.disabled, false);
    assert.equal(pausedMenu.menuOptions[1].label, "暂停消息");
    assert.equal(pausedMenu.menuOptions[1].disabled, true);
    pausedBtn.action();
    assert.deepEqual(resumeCalls, [{ threadId: "main", messageId: "m2" }]);
    assert.deepEqual(steerCalls, [], "手动暂停点击重试必须走 resumeQueued 恢复正常态，不得走 steerQueued 强制引导");

    // 3) 排队压缩项：菜单依次为 暂停消息 -> 删除消息；手动暂停后在执行中同样可点击“重试”恢复。
    const compactBtn = rows[2].children.find(n => n.className === "queued-steer-button");
    const compactMenu = rows[2].children.find(n => n.className === "queued-menu-button");
    assert.deepEqual(Array.from(compactMenu.menuOptions, o => o.label), ["暂停消息", "删除消息"]);
    assert.equal(compactBtn.children[1].text, "重试");
    assert.equal(compactBtn.disabled, false);
    compactBtn.action();
    assert.deepEqual(resumeCalls, [{ threadId: "main", messageId: "m2" }, { threadId: "main", messageId: "m3" }]);
  }

  // 4) 验证实际 pauseQueuedMessage / resumeQueuedMessage 请求载荷与快照应用。
  const { context } = queueDeliveryHarness([normal]);
  context.session = { device: { id: "dev-1" } };
  context.recoveryGeneration = 1;
  context.privateInputScope = () => "scope-1";
  context.captureReceiptOwner = owner => owner;
  context.renderQueueArea = () => {};
  context.updateComposer = () => {};
  context.reloadQueue = async () => {};
  context.reportMutationError = error => { throw error; };
  context.receiptNotice = () => {};
  context.applyQueueSnapshot = (_threadId, list) => { context.thread.queuedMessages = list; return true; };
  vm.runInContext(sourceSection("async function pauseQueuedMessage(", "async function steerQueuedMessage("), context);
  context.thread.status = { type: "active" };
  const mutated = [];
  let reloaded = 0;
  context.scheduleReload = () => { reloaded++; };
  context.mutate = async (action, payload, options) => {
    mutated.push({ action, payload: { ...payload }, reliable: options?.reliable });
    if (action === "pauseQueued") {
      return {
        ok: true, queueEpoch: "ep", queueRevision: 2,
        queuedMessages: [{ ...normal, manualPaused: true, pausedReason: "已暂停自动发送，点击重试恢复" }],
        queuedEdits: []
      };
    }
    return {
      ok: true, queueEpoch: "ep", queueRevision: 3,
      queuedMessages: [{ ...normal, manualPaused: false, pausedReason: null }],
      queuedEdits: []
    };
  };
  await context.pauseQueuedMessage("main", "m1");
  assert.equal(mutated[0].action, "pauseQueued");
  assert.deepEqual(mutated[0].payload, { threadId: "main", messageId: "m1" });
  assert.equal(mutated[0].reliable, true);
  assert.equal(context.thread.queuedMessages[0].manualPaused, true);
  assert.equal(reloaded, 0);

  context.thread.status = { type: "idle" };
  await context.resumeQueuedMessage("main", "m1");
  assert.equal(mutated[1].action, "resumeQueued");
  assert.deepEqual(mutated[1].payload, { threadId: "main", messageId: "m1" });
  assert.equal(mutated[1].reliable, true);
  assert.equal(context.thread.queuedMessages[0].manualPaused, false);
  assert.equal(reloaded, 1, "空闲态恢复暂停后应安排刷新以同步自动派发");

  // 5) 系统暂停项在执行态同样禁用“暂停消息”；而显式 paused:false（如 Codex recovering 过渡态）即使附带 pausedReason 仍允许暂停。
  const sysPaused = {
    id: "m-sys", text: "系统暂停项", clientUserMessageId: "c-sys", createdAt: 4,
    paused: true, manualPaused: false, pausedReason: "上一轮执行出错，队列已暂停",
    submission: { status: "queued" }, canSendNow: true,
  };
  const recoveringQueued = {
    id: "m-rec", text: "恢复核对中排队项", clientUserMessageId: "c-rec", createdAt: 5,
    paused: false, manualPaused: false, pausedReason: "上次任务状态待核对",
    submission: { status: "queued" }, canSendNow: true,
  };
  const h5 = queueDeliveryHarness([sysPaused, normal, recoveringQueued]);
  h5.context.thread.status = { type: "active" };
  const rows5 = h5.context.renderQueuedMessages([sysPaused, normal, recoveringQueued]).children;
  const sysMenu = rows5[0].children.find(n => n.className === "queued-menu-button");
  assert.equal(sysMenu.menuOptions[1].label, "暂停消息");
  assert.equal(sysMenu.menuOptions[1].disabled, true, "系统暂停项在执行中也必须禁用暂停菜单");
  const recMenu = rows5[2].children.find(n => n.className === "queued-menu-button");
  assert.equal(recMenu.menuOptions[1].disabled, false, "显式 paused:false 的 recovering 过渡项仍应允许单条暂停");

  h5.context.pending = { action: "pauseQueued", payload: { threadId: "main", messageId: "m1" }, receiptState: "pending" };
  let btnM1 = h5.context.renderQueuedMessages([sysPaused, normal]).children[1].children.find(n => n.className === "queued-steer-button");
  assert.equal(btnM1.children[0].className, "spinner");
  assert.equal(btnM1.children[1].text, "暂停中");
  assert.equal(btnM1.disabled, true);

  h5.context.pending = { action: "resumeQueued", payload: { threadId: "main", messageId: "m1" }, receiptState: "pending" };
  btnM1 = h5.context.renderQueuedMessages([sysPaused, normal]).children[1].children.find(n => n.className === "queued-steer-button");
  assert.equal(btnM1.children[0].className, "spinner");
  assert.equal(btnM1.children[1].text, "恢复中");
  assert.equal(btnM1.disabled, true);

  h5.context.pending.receiptState = "checking";
  btnM1 = h5.context.renderQueuedMessages([sysPaused, normal]).children[1].children.find(n => n.className === "queued-steer-button");
  assert.equal(btnM1.children[1].text, "待确认");
  assert.equal(btnM1.disabled, true);

  // 6) renderQueueArea 签名包含 pending.receiptState 与 waitingForForm，且重绘前关闭指向队列内的陈旧弹层。
  const h6 = queueDeliveryHarness([normal]);
  let replaceCount = 0, popupClosed = 0;
  const fakeTrigger = { id: "queued-menu-m1" };
  const fakeRoot = {
    dataset: {}, hidden: true, children: [],
    querySelector: () => null,
    contains: node => node === fakeTrigger,
    replaceChildren(...items) { replaceCount++; this.children = items; },
  };
  h6.context.$ = selector => selector === "#queued-area" ? fakeRoot : null;
  h6.context.currentThreadDisplay = () => h6.context.thread;
  h6.context.session = { device: { id: "dev-1" } };
  h6.context.queueDrag = null;
  h6.context.queueReorder = false;
  h6.context.queuedEditCheckVersion = 0;
  h6.context.queuedEditActions = new Set(["beginQueuedEdit", "editQueued", "cancelQueuedEdit"]);
  h6.context.activePopup = { trigger: fakeTrigger };
  h6.context.closePopup = () => { popupClosed++; h6.context.activePopup = null; };
  vm.runInContext(sourceSection("function renderQueueArea(", "async function removeQueuedMessage("), h6.context);

  h6.context.pending = { id: "r1", action: "pauseQueued", payload: { threadId: "main", messageId: "m1" }, receiptState: "pending" };
  h6.context.renderQueueArea();
  assert.equal(replaceCount, 1);
  assert.equal(popupClosed, 1, "队列重绘销毁旧按钮前应先收起队列内展开的旧菜单");

  h6.context.pending.receiptState = "checking";
  h6.context.renderQueueArea();
  assert.equal(replaceCount, 2, "同 id 回执从 pending 切至 checking 必须命中签名变更并重绘");

  h6.context.pending = null;
  h6.context.thread.requests = [{ params: { nativeForm: true } }];
  h6.context.renderQueueArea();
  const afterForm = replaceCount;
  h6.context.thread.requests = [];
  h6.context.renderQueueArea();
  assert.equal(replaceCount, afterForm + 1, "waitingForForm 状态变化必须触发队列区重绘");
});


test("结果未知或正在核对回执时不把队列消息变成可重复提交的重试", () => {
  for (const uncertain of ["native", "receipt"]) {
    const message = { id: "original-queue", text: "原消息", pausedReason: "之前的异常",
      ...(uncertain === "native" ? { submission: { status: "outcome-unknown" } } : {}) };
    const { context } = queueDeliveryHarness([message]);
    if (uncertain === "receipt") context.pending = {
      action: "steerQueued", payload: { threadId: "main", messageId: message.id },
    };
    const row = context.renderQueuedMessages([message]).children[0];
    const action = row.children.find(node => node.className === "queued-steer-button");
    assert.equal(action.children[1].text, "待确认");
    assert.equal(action.disabled, true);
  }
});


test("各实例引导正常 pending 保持进行中，只有真实未知才显示待确认", () => {
  for (const backend of ["codex", "claude", "antigravity"]) {
    const message = { id: "steer-message", text: "原引导内容", submission: { status: "sending" } };
    const { context } = queueDeliveryHarness([message]);
    context.thread.backend = backend;
    context.thread.capabilities = { remoteQueue: true };
    context.pending = { action: "steerQueued", payload: { threadId: "main", messageId: message.id } };
    const action = () => context.renderQueuedMessages([message]).children[0].children
      .find(node => node.className === "queued-steer-button");
    context.queuedActionBusy.add(`main:${message.id}`);
    assert.equal(action().children[1].text, "引导中", backend);
    context.pending.receiptState = "pending";
    context.queuedActionBusy.clear();
    assert.equal(action().children[1].text, "引导中", backend);
    assert.equal(action().children[0].className, "spinner", backend);
    assert.equal(action().disabled, true, "正常等待仍禁止重复提交");
    for (const state of ["checking", "unknown"]) {
      context.pending.receiptState = state;
      assert.equal(action().children[1].text, "待确认", `${backend}/${state}`);
      assert.equal(action().disabled, true);
    }
    context.pending.receiptState = "pending";
    message.submission.status = "outcome-unknown";
    assert.equal(action().children[1].text, "待确认", "原生未知不能被 pending 遮住");
  }
});


test("普通引导、原生禁止发送及已接受残留保持各自状态", () => {
  const messages = [
    { id: "normal", text: "普通消息" },
    { id: "blocked", text: "暂不支持", pausedReason: "宿主暂不可用", canSendNow: false },
    { id: "accepted", text: "已接受", pausedReason: "旧异常", remoteDeliveryState: "accepted" },
  ];
  const { context } = queueDeliveryHarness(messages);
  const actions = context.renderQueuedMessages(messages).children
    .map(row => row.children.find(node => node.className === "queued-steer-button"));
  assert.equal(actions[0].children[1].text, "引导");
  assert.equal(actions[0].disabled, false);
  assert.equal(actions[1].children[1].text, "重试");
  assert.equal(actions[1].disabled, true);
  assert.equal(actions[2].children[1].text, "已发送");
  assert.equal(actions[2].disabled, true);
});


test("欢迎页和只读初始页没有草稿所属会话，空输入不得覆盖已恢复的新会话草稿", () => {
  const { context, stored, writes } = draftOwnerHarness();
  const original = structuredClone(stored.get("$new:"));
  context.rememberDraft();
  // 页面退出时会再次尝试记忆输入；仍不能把未激活的空编辑器当成用户清空。
  context.rememberDraft();
  assert.equal(writes.length, 0);
  assert.deepEqual(stored.get("$new:"), original);
  context.creating = true;
  context.currentDraft = structuredClone(stored.get("$new:"));
  context.rememberDraft();
  assert.deepEqual(stored.get("$new:"), original);
});


test("真实新会话和已有会话中的主动清空仍保存到各自草稿，不能因保护欢迎页而失效", () => {
  const { context, stored } = draftOwnerHarness();
  context.creating = true;
  context.rememberDraft();
  assert.equal(stored.get("$new:").text, "");
  assert.equal(stored.get("owned-thread").text, "会话自身草稿");
  context.creating = false;
  context.selectedId = "owned-thread";
  context.rememberDraft();
  assert.equal(stored.get("owned-thread").text, "");
});


test("队列编辑的草稿继续使用准确编辑事务，不覆盖普通新会话草稿", () => {
  const { context, stored, writes, queued } = draftOwnerHarness();
  const original = structuredClone(stored.get("$new:"));
  context.selectedId = "owned-thread";
  context.editingQueuedMessage = { threadId: "owned-thread", editId: "owned-edit" };
  context.currentDraft.text = "正在修改队列消息";
  context.rememberDraft();
  assert.deepEqual(queued, ["owned-edit"]);
  assert.equal(writes.length, 0);
  assert.deepEqual(stored.get("$new:"), original);
});


test("队列编辑普通输入只持久化一次最终文本和附件，不写普通草稿", () => {
  const { context, prompt, edit, attachments, persisted, draftWrites } = queuedEditPersistenceHarness();
  edit.hydrating = true; edit.completing = true;
  context.restorePromptCanonicalContent = () => { prompt.value = "还原后的规范文本"; };
  context.handlePromptInput({}, { preserveCanonical: true });
  assert.equal(persisted.length, 1);
  const [saved] = JSON.parse(persisted[0].value);
  assert.equal(saved.text, prompt.value);
  assert.deepEqual(saved.attachments, attachments);
  assert.equal("hydrating" in saved, false, "页面内附件读取状态不能在重启后锁住发送");
  assert.equal("completing" in saved, false);
  assert.equal(draftWrites.length, 0);
});


test("队列编辑组合输入仍保存一次当前文本，并延后规范化", () => {
  const { context, prompt, persisted, draftWrites } = queuedEditPersistenceHarness();
  context.restorePromptCanonicalContent = () => assert.fail("组合输入尚未完成");
  context.syncSelectedSkillsFromPrompt = () => assert.fail("组合输入尚未完成");
  context.handlePromptInput({ isComposing: true }, { preserveCanonical: true });
  assert.equal(persisted.length, 1);
  assert.equal(JSON.parse(persisted[0].value)[0].text, prompt.value);
  assert.equal(draftWrites.length, 0);
});


test("排队消息取回即普通草稿：经 removeQueued(returnDraft: true) 原子取出并还原正文、Skill、引用、图片与文件，无编辑态限制", async () => {
  const prompt = { value: "", focus() {} };
  const stored = new Map();
  const calls = [], notices = [], snapshots = [];
  const msg = {
    id: "q-1",
    text: "请帮我查 $review 日志",
    clientUserMessageId: "c-1",
    createdAt: 100,
    context: {
      prompt: "请帮我查 $review 日志",
      skills: [{ name: "review", path: "/skills/review/SKILL.md" }],
      composerDraft: {
        text: "请帮我查  日志",
        skills: [{ name: "review", path: "/skills/review/SKILL.md", _offset: 5, _order: 0 }]
      },
      quotes: [{ id: "q-ref-1", kind: "message", text: "引用片段" }],
      imageAttachments: [{ src: "inline:abc", name: "shot.png" }],
      fileAttachments: [{ kind: "file", name: "app.log", size: 42, source: "a".repeat(64) }]
    }
  };
  const stagedImg = { name: "shot.png", mime: "image/png", size: 321, staged: { id: "11111111-1111-4111-8111-111111111111", index: 0, entries: 1 } };
  const stagedFile = { kind: "file", name: "app.log", size: 42, staged: { id: "22222222-2222-4222-8222-222222222222", index: 0, entries: 1 } };
  const context = nodeVm.createContext({
    Set, Map, WeakSet, Array, Number, JSON, Promise, Object, Error, Math, String,
    session: { device: { id: "dev-a" }, capabilities: { queuedWithdrawDraft: true } },
    connected: true, busy: false, stopping: false, pending: null,
    editingMessage: null, editingQueuedMessage: null,
    queuedEdits: new Map(), queuedActionBusy: new Set(), recoveryGeneration: 1,
    MAX_FILE_MENTIONS: 32, MAX_INLINE_QUOTES: 10, MAX_QUOTES: 5,
    isLocalInput: entry => entry?.kind === "file" || entry?.kind === "folder",
    privateInputScope: s => s?.device?.id || "",
    readMainSessionState: () => ({
      selectedId: "t-main", creating: false, selectionVersion: 1, queueVersion: 2,
      thread: { id: "t-main", backend: "antigravity", queuedMessages: [msg], queuedEdits: [] }
    }),
    getMainPaneRef: key => (key === "prompt" ? prompt : null),
    getMainPaneAttachments: () => ({ isLoading: () => false }),
    getMainConversationPane: () => ({
      threadId: "t-main",
      applyQueueSnapshot: (messages, edits, snap, opts) => snapshots.push({ messages, edits, snap, opts }),
      reloadQueue: async () => {}
    }),
    getConversationPanesForThread: () => [],
    threadReadOnly: () => false, confirmedSendDisplayFor: () => false,
    threadDeletionLocked: () => false, activeInstanceId: () => "antigravity:local", sessionInstanceEnabled: () => true,
    queuedMessageInputDraft: m => ({
      text: m.context?.composerDraft?.text ?? m.text ?? "",
      skills: m.context?.composerDraft?.skills || [],
      fileMentions: [],
      inlineQuotes: [],
      quotes: m.context?.quotes || []
    }),
    queueMessageQuotes: m => m?.context?.quotes || [],
    snapshotDraft: () => ({ text: prompt.value, skills: [], fileMentions: [], inlineQuotes: [], attachments: [], quotes: [], goalMode: null, scheduledAtMs: null }),
    storedDraft: tid => stored.get(tid) || { text: "", skills: [], fileMentions: [], inlineQuotes: [], attachments: [], quotes: [], goalMode: null, scheduledAtMs: null },
    storeDraft: (tid, draft) => stored.set(tid, structuredClone(draft)),
    restoreDraft: tid => { prompt.value = stored.get(tid)?.text || ""; },
    focusPromptEditor() {}, resizeComposerInput() {}, closePopup() {}, closeComposerMenus() {}, updateComposer() {},
    captureReceiptOwner: payload => ({ payload }),
    ...createLinkedReceiptActivity(() => context),
    receiptForPayload: () => null,
    reportMutationError: err => notices.push(err.message),
    notice: msgText => notices.push(msgText),
    mutate: async (action, payload) => {
      calls.push({ action, payload });
      return {
        ok: true,
        messageId: payload.messageId,
        queueEpoch: "ep-1",
        queueRevision: 3,
        queuedMessages: [],
        queuedEdits: [],
        draft: {
          prompt: "请帮我查 $review 日志",
          skills: [{ name: "review", path: "/skills/review/SKILL.md" }],
          composerDraft: {
            text: "请帮我查  日志",
            skills: [{ name: "review", path: "/skills/review/SKILL.md", _offset: 5, _order: 0 }]
          },
          quotes: [{ id: "q-ref-1", kind: "message", text: "引用片段" }],
          images: [stagedImg],
          files: [stagedFile]
        }
      };
    }
  });
  nodeVm.runInContext([
    sourceSection("function inputDraftEmpty(", "function persistInputDraft("),
    sourceSection("const MAX_ORDINARY_IMAGES =", "function finishQueuedMessageEdit("),
  ].join("\n"), context);

  assert.equal(await context.beginQueuedMessageEdit("t-main", msg), true);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].action, "removeQueued");
  assert.equal(calls[0].payload.returnDraft, true);
  assert.equal(calls[0].payload.messageId, "q-1");
  assert.equal(context.editingQueuedMessage, null, "取回后不再进入受限 editingQueuedMessage");
  assert.equal(context.queuedEdits.size, 0, "取回后不再写入 queuedEdits");
  assert.equal(prompt.value, "请帮我查  日志");
  const saved = stored.get("t-main");
  assert.equal(saved.skills[0].name, "review");
  assert.equal(saved.skills[0]._offset, 5);
  assert.equal(saved.quotes[0].id, "q-ref-1");
  assert.equal(saved.attachments.length, 2);
  assert.equal(saved.attachments[0].kind, "staged-image");
  assert.equal(saved.attachments[1].kind, "file");
  assert.equal(snapshots.length, 1, "取回后应立即同步最新队列快照");
  assert.deepEqual(notices, []);

  // 幂等防护：断网恢复后的延迟回执若携带同一 messageId，不会重复合并两遍草稿
  assert.equal(context.applyWithdrawnQueuedMessageDraft("t-main", {
    ok: true, messageId: "q-1", queuedMessages: [], draft: { prompt: "请帮我查  日志" }
  }, { interactive: false }), false, "同一 messageId 不得重复合并两次");
});

test("排队消息取回位置锚定：真实 drafts+queued-edit 链路、队尾不穿透旧兜底、延迟回执不倒排最新队列与清空清零", async () => {
  const prompt = { value: "", focus() {} };
  let liveQueue = [
    { id: "q-1", text: "第一条", createdAt: 100 },
    { id: "q-2", text: "第二条", createdAt: 200 },
    { id: "q-3", text: "第三条", createdAt: 300 }
  ];
  const composerState = {
    selectedSkills: [],
    selectedFileMentions: [],
    selectedInlineQuotes: [],
    quotedReferences: [],
    selectedGoal: null,
    selectedScheduledAt: null,
    selectedModel: "",
    selectedEffort: ""
  };
  const context = nodeVm.createContext({
    Set, Map, WeakSet, WeakMap, Array, Number, JSON, Promise, Object, Error, Math, String, RegExp,
    session: { device: { id: "dev-anchor" }, capabilities: { queuedWithdrawDraft: true, queueInsertAnchor: true } },
    connected: true, busy: false, stopping: false, pending: null,
    editingMessage: null, editingQueuedMessage: null,
    queuedEdits: new Map(), queuedActionBusy: new Set(), recoveryGeneration: 1,
    MAX_FILE_MENTIONS: 32, MAX_INLINE_QUOTES: 10, MAX_QUOTES: 5,
    creationProject: "", creationBackend: "codex", creationInstanceId: "codex:local",
    draftPermissionChoices: new Map(), draftPermissionBackends: new Map(),
    recoveryStore: { put: async () => {}, remove: async () => {} },
    isLocalInput: entry => entry?.kind === "file" || entry?.kind === "folder",
    isCommandSkillPath: () => false,
    permissionModeKnown: () => true,
    privateInputScope: s => s?.device?.id || "",
    normalizeFileMentionEntry: item => (item ? { ...item } : null),
    normalizeInlineQuoteEntry: item => (item ? { ...item } : null),
    sameSkills: (a, b) => JSON.stringify(a || []) === JSON.stringify(b || []),
    sameFileMentionsList: (a, b) => JSON.stringify(a || []) === JSON.stringify(b || []),
    sameInlineQuotesList: (a, b) => JSON.stringify(a || []) === JSON.stringify(b || []),
    sameQuotesList: (a, b) => JSON.stringify(a || []) === JSON.stringify(b || []),
    serializeQuotesPayload: list => Array.isArray(list) ? list : [],
    serializeComposerPromptParts: text => ({ prompt: String(text || ""), inlineQuotesWithRanges: [] }),
    syncSelectedSkillsFromPrompt() {},
    readMainSessionState: () => ({
      selectedId: "t-anchor", creating: false, selectionVersion: 1, queueVersion: 1,
      thread: { id: "t-anchor", backend: "codex", queuedMessages: liveQueue, queuedEdits: [] }
    }),
    readMainComposerState: () => composerState,
    getMainPaneComposer: () => null,
    getMainPaneRef: key => (key === "prompt" ? prompt : null),
    getMainPaneAttachments: () => ({ isLoading: () => false, snapshot: () => [] }),
    getMainConversationPane: () => ({
      threadId: "t-anchor",
      applyQueueSnapshot: (messages, _edits, snap) => {
        // 模拟版本仲裁：过期回执（queueRevision <= 2 且当前已有更新快照）不覆盖存活队列。
        if (snap?.staleIgnored) return;
        liveQueue = messages;
      },
      reloadQueue: async () => {}
    }),
    getConversationPanesForThread: () => [],
    threadReadOnly: () => false, confirmedSendDisplayFor: () => false,
    threadDeletionLocked: () => false, activeInstanceId: () => "codex:local", sessionInstanceEnabled: () => true,
    queuedMessageInputDraft: m => ({ text: m.text || "", skills: [], fileMentions: [], inlineQuotes: [], quotes: [] }),
    queueMessageQuotes: () => [],
    restoreDraft: tid => { prompt.value = context.storedDraft(tid).text || ""; },
    focusPromptEditor() {}, resizeComposerInput() {}, closePopup() {}, closeComposerMenus() {}, updateComposer() {},
    captureReceiptOwner: payload => ({ payload }),
    ...createLinkedReceiptActivity(() => context),
    receiptForPayload: () => null,
    reportMutationError: err => { throw err; },
    notice() {},
    mutate: async (action, payload) => {
      assert.equal(action, "removeQueued");
      const idx = liveQueue.findIndex(item => item.id === payload.messageId);
      const removed = liveQueue[idx];
      const afterIds = liveQueue.slice(idx + 1).map(item => item.id);
      const nextQueue = liveQueue.filter(item => item.id !== payload.messageId);
      return {
        ok: true,
        messageId: payload.messageId,
        queueEpoch: "ep-a",
        queueRevision: 2,
        queuedMessages: nextQueue,
        queuedEdits: [],
        queueInsertBeforeIds: afterIds,
        draft: { prompt: removed.text }
      };
    }
  });
  // 加载真实 drafts.js（含 queueAnchorDrafts/storeDraft/snapshotDraft/deleteDraft/inputDraftEmpty/threadHasUnsentDraft/matchingDraft）与 queued-edit.js
  nodeVm.runInContext([
    remoteSource.moduleText("features/composer/drafts.js"),
    sourceSection("const MAX_ORDINARY_IMAGES =", "function finishQueuedMessageEdit("),
  ].join("\n"), context);

  // 1) 取回第 1 条 q-1：真实 storeDraft 写入 queueAnchorDrafts = ["q-2", "q-3"]
  assert.equal(await context.beginQueuedMessageEdit("t-anchor", liveQueue[0]), true);
  assert.equal(prompt.value, "第一条");
  assert.deepEqual([...context.storedDraft("t-anchor").queueInsertBeforeIds], ["q-2", "q-3"]);
  assert.deepEqual([...context.snapshotDraft().queueInsertBeforeIds], ["q-2", "q-3"]);
  assert.equal(context.threadHasUnsentDraft("t-anchor"), true);

  // 2) 继续取回队尾 q-3：合并后仍保留最靠前锚点 ["q-2"]，剔除已取回的 q-3
  assert.equal(await context.beginQueuedMessageEdit("t-anchor", liveQueue[1]), true);
  assert.equal(prompt.value, "第一条\n第三条");
  assert.deepEqual([...context.storedDraft("t-anchor").queueInsertBeforeIds], ["q-2"]);

  // 3) 真实 matchingDraft：含 submittedDrafts 精确比对锚点；无 submittedDrafts（刷新后）切定时/目标/旧服务不卡空框清理
  const payloadWithAnchor = { prompt: "第一条\n第三条", queueInsertBeforeIds: ["q-2"] };
  nodeVm.runInContext("submittedDrafts", context).set(payloadWithAnchor, context.snapshotDraft());
  assert.equal(context.matchingDraft(context.snapshotDraft(), payloadWithAnchor), true);
  const payloadNoAnchor = { prompt: "第一条\n第三条" };
  assert.equal(context.matchingDraft(context.snapshotDraft(), payloadNoAnchor), true, "刷新后无 submittedDrafts 且转为定时/目标/旧后端时不得误判失配");

  // 4) 清空可见内容：真实 inputDraftEmpty 忽略残留锚点，真实 storeDraft 自动清除 queueAnchorDrafts
  assert.equal(context.inputDraftEmpty({
    text: "", skills: [], fileMentions: [], inlineQuotes: [], attachments: [], quotes: [],
    goalMode: null, scheduledAtMs: null, queueInsertBeforeIds: ["q-2"]
  }), true, "位置锚点不得让空草稿被误判为非空草稿");
  prompt.value = "";
  context.storeDraft("t-anchor", { ...context.storedDraft("t-anchor"), text: "" });
  assert.equal(context.storedDraft("t-anchor").queueInsertBeforeIds, undefined, "清空可见草稿后必须自动清除队列位置锚点");
  assert.equal(context.threadHasUnsentDraft("t-anchor"), false);

  // 5) P1-1 回归：服务端权威返回队尾（省略或空数组 queueInsertBeforeIds）时，绝不穿透继承本地陈旧 fallbackDraft 锚点
  liveQueue = [{ id: "q-other", text: "其他消息", createdAt: 400 }];
  assert.equal(context.applyWithdrawnQueuedMessageDraft("t-anchor", {
    ok: true,
    messageId: "q-tail-authoritative",
    queuedMessages: liveQueue,
    draft: { prompt: "权威队尾消息" }
  }, {
    fallbackDraft: { text: "权威队尾消息", queueInsertBeforeIds: ["q-other"] },
    interactive: false
  }), true);
  assert.equal(context.storedDraft("t-anchor").queueInsertBeforeIds, undefined, "权威队尾取回不得误继承陈旧 fallbackDraft 锚点");

  // 6) P1-2 回归：断网延迟回执携带过期 queuedMessages 顺序 [q-a, q-b] 时，应优先采纳存活面板最新队列顺序 [q-b, q-a]
  prompt.value = "";
  context.deleteDraft("t-anchor");
  liveQueue = [
    { id: "q-b", text: "B", createdAt: 500 },
    { id: "q-a", text: "A", createdAt: 501 }
  ];
  context.storeDraft("t-anchor", {
    text: "已取回草稿", skills: [], fileMentions: [], inlineQuotes: [], attachments: [], quotes: [],
    goalMode: null, scheduledAtMs: null, queueInsertBeforeIds: ["q-b", "q-a"]
  });
  prompt.value = "已取回草稿";
  assert.equal(context.applyWithdrawnQueuedMessageDraft("t-anchor", {
    ok: true,
    messageId: "q-delayed",
    staleIgnored: true,
    queuedMessages: [{ id: "q-a" }, { id: "q-b" }],
    queueInsertBeforeIds: ["q-a", "q-b"],
    draft: { prompt: "延迟到达取回" }
  }, { interactive: false }), true);
  assert.deepEqual([...context.storedDraft("t-anchor").queueInsertBeforeIds], ["q-b", "q-a"], "过期回执不得将存活队列的最新锚点顺序倒排回旧顺序");

  // 7) 核验前端发送控制器能力门控、非普通发送隔离与 login.js 同步清理
  const sendCtrlSrc = remoteSource.moduleText("features/composer/session-send-controller.js");
  assert.match(sendCtrlSrc, /!wasCreating && !goalMode && !scheduledAt[\s\S]*queueInsertAnchor === true[\s\S]*queueInsertBeforeIds/);
  const loginSrc = remoteSource.moduleText("features/session/login.js");
  assert.match(loginSrc, /queueAnchorDrafts\.clear\(\)/);
});


test("排队消息取回接入真实 receipt-context 活动锁：主/侧面板不得因自身 busy 自锁，异步准备期外部并发写仍能拦截", async () => {
  const mainPrompt = { value: "", focus() {} };
  const sidePrompt = { value: "", focus() {} };
  const calls = [], stored = new Map(), busyHistory = [];
  let selectedId = "t-main";
  const mainThread = { id: "t-main", backend: "antigravity", queuedMessages: [{ id: "q-main", text: "主面板排队消息", createdAt: 100 }], queuedEdits: [] };
  const sideThread = { id: "t-side", backend: "antigravity", queuedMessages: [{ id: "q-side", text: "侧边排队消息", createdAt: 200 }], queuedEdits: [] };
  const sidePane = {
    primaryMain: false, threadId: "t-side", bindingEpoch: 1, disposed: false,
    state: { thread: sideThread, queueVersion: 1 },
    composer: {
      state: { sending: false, stopping: false },
      refs: { prompt: sidePrompt },
      attachments: { isLoading: () => false },
      draftSnapshot: () => ({ text: sidePrompt.value, skills: [], fileMentions: [], inlineQuotes: [], attachments: [], quotes: [], goalMode: null, scheduledAtMs: null }),
      closeMenus() {},
      updateComposer() { busyHistory.push(["side", context.receiptActivityForThread("t-side").busy]); },
      restoreDraft: tid => { sidePrompt.value = stored.get(tid)?.text || ""; }
    },
    isVisible: () => true,
    applyQueueSnapshot() {}, reloadQueue: async () => {}
  };
  let fallbackGate = null;
  const context = nodeVm.createContext({
    Set, Map, Array, Object, Number, String, Boolean, Error, Math, JSON,
    location: { pathname: "/" },
    busy: false, stopping: false, sending: null, connected: true, pending: null, editingMessage: null,
    recoveryGeneration: 0,
    creationBackend: "codex", creationInstanceId: "codex:local", creationProject: "",
    session: { device: { id: "dev-real" }, capabilities: { queuedWithdrawDraft: true } },
    queuedActionBusy: new Set(), queuedEdits: new Map(), editingQueuedMessage: null,
    setBusy: value => { context.busy = Boolean(value); },
    setStopping: value => { context.stopping = Boolean(value); },
    setSending: value => { context.sending = value; },
    isLocalInput: () => false,
    privateInputScope: () => "scope-real",
    notice() {}, syncNoticeOwner() {},
    notifySidePanesReceiptChanged() {},
    readMainSessionState: () => ({
      selectedId, selectionVersion: 1, queueVersion: 1, creating: false,
      thread: selectedId === "t-main" ? mainThread : null
    }),
    readMainComposerState: () => ({ sending: false, stopping: false }),
    getMainPaneRef: key => (key === "prompt" ? mainPrompt : null),
    getMainPaneAttachments: () => ({ isLoading: () => false }),
    getMainConversationPane: () => ({ threadId: selectedId, state: { historyInitialized: false, creating: false }, applyQueueSnapshot() {}, reloadQueue: async () => {} }),
    getConversationPanesForThread: tid => (tid === "t-side" ? [sidePane] : []),
    threadReadOnly: () => false, backendConnected: () => true, confirmedSendDisplayFor: () => false,
    threadDeletionLocked: () => false, activeInstanceId: () => "antigravity:local",
    conversationInstanceId: () => "antigravity:local", sessionInstanceEnabled: () => true,
    attachmentsFromQueuedMessage: async () => {
      if (fallbackGate) await fallbackGate.promise;
      return [];
    },
    queuedMessageInputDraft: m => ({ text: m.text || "", skills: [], fileMentions: [], inlineQuotes: [], quotes: [] }),
    snapshotDraft: () => ({ text: mainPrompt.value, skills: [], fileMentions: [], inlineQuotes: [], attachments: [], quotes: [], goalMode: null, scheduledAtMs: null }),
    storedDraft: tid => stored.get(tid) || { text: "", skills: [], fileMentions: [], inlineQuotes: [], attachments: [], quotes: [], goalMode: null, scheduledAtMs: null },
    storeDraft: (tid, draft) => stored.set(tid, structuredClone(draft)),
    restoreDraft: tid => { mainPrompt.value = stored.get(tid)?.text || ""; },
    focusPromptEditor() {}, resizeComposerInput() {}, resizeEditorInput() {}, closePopup() {}, closeComposerMenus() {},
    updateComposer() { busyHistory.push(["main", context.busy]); },
    receiptForPayload: () => null,
    reportMutationError() {},
    mutate: async (action, payload) => {
      calls.push({ action, payload });
      return {
        ok: true, messageId: payload.messageId, queuedMessages: [], queuedEdits: [],
        draft: { prompt: payload.threadId === "t-side" ? "侧边排队消息" : "主面板排队消息", images: [], files: [] }
      };
    }
  });
  nodeVm.runInContext([
    remoteSource.moduleText("features/conversation/receipt-context.js"),
    sourceSection("function inputDraftEmpty(", "function persistInputDraft("),
    sourceSection("const MAX_ORDINARY_IMAGES =", "function finishQueuedMessageEdit("),
  ].join("\n"), context);

  // 1) 主面板：beginReceiptActivity 立即将 busy 置为 true，不得自锁，完成后释放 busy
  assert.equal(await context.beginQueuedMessageEdit("t-main", mainThread.queuedMessages[0]), true);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].action, "removeQueued");
  assert.equal(mainPrompt.value, "主面板排队消息");
  assert.equal(context.busy, false, "取回结束后应释放主面板 busy");
  assert.ok(busyHistory.some(([surface, isBusy]) => surface === "main" && isBusy === true), "取回期间应真实进入 busy 态");

  // 2) 侧边面板：receiptActivityForThread("t-side").busy 为 true 时同样不得自锁
  assert.equal(await context.beginQueuedMessageEdit("t-side", sideThread.queuedMessages[0], sidePane), true);
  assert.equal(calls.length, 2);
  assert.equal(sidePrompt.value, "侧边排队消息");
  assert.equal(context.receiptActivityForThread("t-side").busy, false, "取回结束后应释放侧边面板活动锁");
  assert.ok(busyHistory.some(([surface, isBusy]) => surface === "side" && isBusy === true), "侧边取回期间应真实进入 busy 态");

  // 3) 老服务端异步兜底准备期间：无外部并发应放行，注入外部并发写活动时应拦截 removeQueued
  context.session.capabilities.queuedWithdrawDraft = false;
  fallbackGate = deferred();
  const concurrentRun = context.beginQueuedMessageEdit("t-main", { id: "q-race", text: "并发项", createdAt: 300 });
  const finishExternal = context.beginReceiptActivity({ threadId: "t-main" }, "write");
  fallbackGate.resolve();
  assert.equal(await concurrentRun, false, "异步准备期间同线程插入外部并发写活动必须被 hasOtherBusy 拦截");
  assert.equal(calls.length, 2, "被并发拦截时不得继续发送 removeQueued");
  finishExternal();
  assert.equal(context.busy, false);

  fallbackGate = null;
  assert.equal(await context.beginQueuedMessageEdit("t-main", { id: "q-old-ok", text: "老服务兜底", createdAt: 400 }), true);
  assert.equal(calls.length, 3);
});


test("排队消息取回前超限检查（图片/文件/引用/目标引用互斥）与老服务端兜底本地化保护", async () => {
  const prompt = { value: "原草稿", focus() {} };
  const calls = [], notices = [], stored = new Map();
  let currentDraft = {
    text: "原草稿",
    skills: [],
    fileMentions: [],
    inlineQuotes: [],
    attachments: Array.from({ length: 8 }, (_, idx) => ({ kind: "inline", name: `i${idx}.png`, mime: "image/png", dataUrl: "data:image/png;base64,AQID", size: 3 })),
    quotes: [],
    goalMode: null,
    scheduledAtMs: null
  };
  const msgWithImg = {
    id: "q-img", text: "带图排队消息", clientUserMessageId: "c-img", createdAt: 200,
    remoteImages: [{ source: "inline:1", url: "data:image/png;base64,AQID", mime: "image/png", name: "extra.png" }],
    context: { prompt: "带图排队消息", imageAttachments: [{ src: "inline:1", name: "extra.png" }], fileAttachments: [] }
  };
  const context = nodeVm.createContext({
    Set, Map, WeakSet, Array, Number, JSON, Promise, Object, Error, Math, String,
    btoa: globalThis.btoa,
    session: { device: { id: "dev-a" }, capabilities: { queuedWithdrawDraft: false } },
    connected: true, busy: false, stopping: false, pending: null,
    editingMessage: null, editingQueuedMessage: null,
    queuedEdits: new Map(), queuedActionBusy: new Set(), recoveryGeneration: 1,
    MAX_FILE_MENTIONS: 32, MAX_INLINE_QUOTES: 10, MAX_QUOTES: 5,
    isLocalInput: entry => entry?.kind === "file" || entry?.kind === "folder",
    privateInputScope: s => s?.device?.id || "",
    readMainSessionState: () => ({
      selectedId: "t-1", creating: false, selectionVersion: 1, queueVersion: 1,
      thread: { id: "t-1", backend: "codex", queuedMessages: [msgWithImg], queuedEdits: [] }
    }),
    getMainPaneRef: key => (key === "prompt" ? prompt : null),
    getMainPaneAttachments: () => ({ isLoading: () => false }),
    getMainConversationPane: () => ({ threadId: "t-1", applyQueueSnapshot() {}, reloadQueue: async () => {} }),
    getConversationPanesForThread: () => [],
    threadReadOnly: () => false, confirmedSendDisplayFor: () => false,
    threadDeletionLocked: () => false, activeInstanceId: () => "codex:local", sessionInstanceEnabled: () => true,
    attachmentsFromQueuedMessage: async () => [{ kind: "remote", name: "extra.png", mime: "image/png", url: "data:image/png;base64,AQID", source: "inline:1" }],
    queuedMessageInputDraft: m => ({ text: m.text, skills: [], fileMentions: [], inlineQuotes: [], quotes: m.context?.quotes || [] }),
    queueMessageQuotes: m => m?.context?.quotes || [],
    snapshotDraft: () => structuredClone(currentDraft),
    storedDraft: tid => stored.get(tid) || structuredClone(currentDraft),
    storeDraft: (tid, draft) => stored.set(tid, structuredClone(draft)),
    restoreDraft: tid => { prompt.value = stored.get(tid)?.text || ""; },
    focusPromptEditor() {}, resizeComposerInput() {}, closePopup() {}, closeComposerMenus() {}, updateComposer() {},
    captureReceiptOwner: payload => ({ payload }),
    ...createLinkedReceiptActivity(() => context),
    receiptForPayload: () => null,
    reportMutationError: err => notices.push(err.message),
    notice: msgText => notices.push(msgText),
    mutate: async (action, payload) => {
      calls.push({ action, payload });
      return { ok: true, messageId: payload.messageId, queuedMessages: [], queuedEdits: [] };
    }
  });
  nodeVm.runInContext([
    sourceSection("function inputDraftEmpty(", "function persistInputDraft("),
    sourceSection("const MAX_ORDINARY_IMAGES =", "function finishQueuedMessageEdit("),
  ].join("\n"), context);

  // 1) 图片超限（8 + 1 > 8）：提前拦截提示，绝不发 removeQueued 删原队列项
  assert.equal(await context.beginQueuedMessageEdit("t-1", msgWithImg), false);
  assert.equal(calls.length, 0, "合并超限时不得移除原排队项");
  assert.match(notices[0], /图片总数超过 8 张上限/);

  // 2) 目标模式草稿合并带引用的排队消息：提前拦截不删队列
  notices.length = 0;
  currentDraft.attachments = [];
  currentDraft.goalMode = "goal-1";
  const msgWithQuote = { id: "q-quote", text: "带引用", context: { quotes: [{ id: "qr1", kind: "message", text: "ctx" }] } };
  assert.equal(await context.beginQueuedMessageEdit("t-1", msgWithQuote), false);
  assert.equal(calls.length, 0);
  assert.match(notices[0], /目标模式.*不支持合并带引用/);

  // 3) 连接老服务端（响应不含 draft）：前端先本地化 dataUrl 图片为 inline 普通附件，再移出队列并合并进普通草稿
  notices.length = 0;
  currentDraft.goalMode = null;
  assert.equal(await context.beginQueuedMessageEdit("t-1", msgWithImg), true);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].action, "removeQueued");
  const saved = stored.get("t-1");
  assert.equal(saved.text, "原草稿\n带图排队消息");
  assert.equal(saved.attachments.length, 1);
  assert.equal(saved.attachments[0].kind, "inline");
  assert.equal(saved.attachments[0].name, "extra.png");
});


test("取回 Skill 还原原位置并保留同名手写标记，不把未知文本推断成 Skill", () => {
  const context = nodeVm.createContext({});
  nodeVm.runInContext(remoteSource.moduleText("features/composer/input-content.js"), context);
  const skills = [{ name: "review", path: "/skills/review/SKILL.md", _offset: 2 }];
  const message = { text: "前文 $review 后文 $review", context: {
    skills: skills.map(({ name, path }) => ({ name, path })),
    composerDraft: { text: "前文后文 $review", skills }
  } };
  const restored = context.queuedMessageInputDraft(message);
  assert.equal(restored.text, "前文后文 $review");
  assert.equal(restored.skills[0]._offset, 2);
  assert.equal(context.composerPrompt(restored.text, restored.skills), message.text);
  const legacy = context.queuedMessageInputDraft({ text: "前文 $review 后文 $review", context: { skills: message.context.skills } });
  assert.equal(context.composerPrompt(legacy.text, legacy.skills), message.text);
  const handwritten = context.queuedMessageInputDraft({ text: "$unknown 手写标记", context: { skills: [] } });
  assert.equal(handwritten.skills.length, 0);
  assert.equal(handwritten.text, "$unknown 手写标记");
});


test("完整排队编辑可打开 Skill 菜单，旧服务和历史编辑仍受各自能力保护", async () => {
  const prompt = { value: "/", selectionStart: 1, selectionEnd: 1 }, rendered = [];
  const context = nodeVm.createContext({
    prompt, pane: { visible: true }, capabilities: { allowEdit: true, queuedEdit: true, allowCreating: true },
    editingMessage: null, editingQueuedMessage: { state: "editing", completeInput: true },
    currentThreadId: () => "thread-a", activeThread: () => ({ id: "thread-a" }),
    queueCapability: () => true, isDisposed: () => false,
    closeSessionSkillMenu: () => rendered.push("closed"),
    promptSlashSnapshot: node => ({ value: node.value, selectionStart: node.selectionStart, selectionEnd: node.selectionEnd, minStart: 0 }),
    readSlashQuery: () => ({ start: 0, end: 1, query: "", raw: "" }),
    resolveUnsuppressedSlashQuery: q => q,
    session: {}, isReadOnly: () => false, document: { activeElement: prompt },
    resolveSkillCatalogTarget: () => ({ scope: "same", payload: {} }),
    skillCatalogUsable: () => true,
    renderSessionSkillMenu: () => rendered.push("open"),
    loadSkillChoices: async () => {},
  });
  nodeVm.runInContext([
    sourceSection("  const isPromptComposing = () =>", "  function resolveUnsuppressedSlashQuery("),
    sourceSection("  function readActiveSlashState() {", "  function recordCommittedSlash("),
    sourceSection("  function updateSessionSkillMenu() {", "  function handleSlashKeydown("),
    "globalThis.updateSkillMenu = updateSessionSkillMenu;"
  ].join("\n"), context);
  await context.updateSkillMenu();
  assert.deepEqual(rendered, ["open"]);
  context.queueCapability = () => false; await context.updateSkillMenu();
  context.editingMessage = {}; await context.updateSkillMenu();
  assert.deepEqual(rendered, ["open", "closed", "closed"]);
});


test("Codex 执行或压缩期间发送不把新模型冻结进队列，停止或完成后新发送才使用保留的选择", () => {
  const code = `(() => {
    const wasCreating = creating, nativeCodexDefaults = false, selectedDraftFast = false, backend = isClaude() ? "claude" : "codex";
    const state = { selectedModel, selectedEffort, selectedSkills: [] };
    const effectiveModelId = () => currentModelId(), effectiveEffort = () => selectedEffort;
    const pane = { isActiveThread: () => isActiveThread() };
    const instanceId = activeInstanceId(), finalPrompt = prompt, projectSelect = null, permissionsBtn = null;
    const remoteFastState = null;
    ${sourceSection("    const rememberedModel = wasCreating && !state.selectedModel", "    if (!wasCreating && id) clearThreadInlineError(id);")}
    globalThis.actualPayload = payload;
  })();`;
  for (const [active, queueOnly] of [[true, false], [false, true], [false, false]]) {
    const context = nodeVm.createContext({ nativeConnectionVersion: 1,
      creating: false, selectedModel: "gpt-new", selectedEffort: "high",
      rememberedNewChatModel: () => null, isClaude: () => false, isActiveThread: () => active,
      currentModelId: () => "gpt-new", activeInstanceId: () => "codex:local",
      prompt: "后续消息", id: "thread", goalMode: false, queueOnly, scheduledAt: null,
      session: { capabilities: { queueSendRecovery: true } }, randomId: () => "same-message",
      draft: { skills: [] }, images: [], files: [], composerDraft: {}
    });
    nodeVm.runInContext(code, context);
    assert.equal("sendAtMs" in context.actualPayload, false);
    assert.equal(context.actualPayload.model, active || queueOnly ? undefined : "gpt-new");
    assert.equal(context.actualPayload.reasoningEffort, active || queueOnly ? undefined : "high");
    assert.equal(context.selectedModel, "gpt-new");
    assert.equal(context.selectedEffort, "high");
  }
});


test("队列草稿发送完成保留新模型选择，不恢复为取回前的旧模型", () => {
  const edit = { threadId: "thread", editId: "edit", model: "gpt-old", effort: "low",
    backup: { text: "" }, modelChoiceVersion: 1 };
  const context = nodeVm.createContext({ nativeConnectionVersion: 1, queuedEdits: new Map([["thread", edit]]), selectedId: "thread",
    thread: { id: "thread", queuedEdits: [{ editId: "edit" }] }, editingQueuedMessage: edit,
    notifiedQueueEdits: null, selectedModel: "gpt-new", selectedEffort: "high", modelChoiceVersion: 2,
    storeDraft() {}, persistQueuedEdits() {}, persistQueuedEditDraft: async () => {}, $: () => ({}), restoreDraft() {}, updateComposer() {} });
  nodeVm.runInContext(sourceSection("function finishQueuedMessageEdit(", "function completeQueuedEditAction("), context);
  context.finishQueuedMessageEdit(edit);
  assert.equal(context.editingQueuedMessage, null);
  assert.equal(context.selectedModel, "gpt-new");
  assert.equal(context.selectedEffort, "high");
});


test("跨端不自动拉回服务端 queuedEdits，且升级自动清理旧版会话存储残留", () => {
  const h = unfinishedQueueEditHarness();
  assert.equal(h.context.restoreUnfinishedQueuedMessageEdit(), false, "不再把服务端遗留 queuedEdits 自动拉回任何端输入框");
  assert.equal(h.prompt.value, "");
  assert.equal(h.context.editingQueuedMessage, null);
  assert.deepEqual(h.writes, []);
  const diskMap = new Map([["elves-queue-edits", JSON.stringify([{ threadId: "main", editId: "old-1" }])]]);
  const disk = { getItem: k => diskMap.get(k) ?? null, setItem: (k, v) => diskMap.set(k, v), removeItem: k => diskMap.delete(k) };
  const stateCtx = nodeVm.createContext({ sessionStorage: disk, queuedEdits: new Map() });
  nodeVm.runInContext(sourceSection("function restoreQueuedEdits(", "async function queuedEditFingerprint("), stateCtx);
  stateCtx.restoreQueuedEdits();
  assert.equal(disk.getItem("elves-queue-edits"), null, "restoreQueuedEdits 须清理旧版 elves-queue-edits 残留");
  assert.equal(stateCtx.queuedEdits.size, 0);
});


test("普通队列消息恢复编辑不显示图片保留提示，原消息有图片时才显示资格", () => {
  const context = vm.createContext({});
  vm.runInContext(sourceSection("function queuedEditH", "async functi"), context);
  assert.equal(context.queuedEditHasOriginalImages({
    state: "editing", imageRemoval: false, imageEditing: false,
    attachments: [], originalImageSources: []
  }), false);
  assert.equal(context.queuedEditHasOriginalImages({
    state: "editing", imageRemoval: false, imageEditing: false,
    attachments: [{ source: "remote-image" }], originalImageSources: ["remote-image"]
  }), true);
  assert.equal(context.queuedEditHasOriginalImages({
    state: "editing", imageRemoval: true, imageEditing: false,
    attachments: [], originalImageSources: ["remote-image"]
  }), true);
});


test("服务端遗留 queuedEdits 不在队列区渲染旧版编辑恢复提示，且不干扰普通草稿", () => {
  const h = cachedControlsHarness();
  h.context.thread = { id: "main", queuedMessages: [], queuedEdits: [
    { state: "editing", editId: "legacy-1", messageId: "original", originalText: "旧内容" },
    { state: "unknown", editId: "legacy-2", messageId: "original-2", originalText: "旧未知" }
  ] };
  h.context.renderQueueArea();
  assert.equal(h.queue.querySelector(".queued-edit-recovery"), null);
  assert.equal(h.queue.hidden, true);
});


test("服务端已返回编辑完成后，清理残留 queuedEdits 且待确认回执仍保留", () => {
  const h = cachedControlsHarness();
  const edit = { threadId: "main", editId: "finished-edit", deviceId: "device-a", state: "editing",
    message: { id: "original" }, originalText: "原文", text: "已修改", backup: { text: "" } };
  h.context.session = { device: { id: "device-a" } };
  h.context.queuedEdits = new Map([["main", edit]]);
  h.context.selectedId = "main"; h.context.thread = { id: "main", queuedMessages: [], queuedEdits: [] };
  h.context.pending = null; h.context.restoreQueuedMessageEdit = () => assert.fail("完成的编辑不能再次恢复");
  h.context.renderQueueArea = () => {};
  h.context.persistQueuedEdits = () => {};
  h.context.persistQueuedEditDraft = (_edit, remove) => { assert.equal(remove, true); return Promise.resolve(); };
  const finished = [];
  h.context.finishQueuedMessageEdit = (value, options) => {
    assert.equal(options, undefined); finished.push(value.text); h.context.queuedEdits.delete(value.threadId);
  };
  nodeVm.runInContext(sourceSection("function reconcileQueuedEditRecovery(", "function applyQueueSnapshot("), h.context);
  h.context.reconcileQueuedEditRecovery("main", []);
  assert.equal(h.context.queuedEdits.size, 0);
  assert.deepEqual(finished, ["已修改"]);
  const pending = { action: "editQueued", deviceId: "device-a", payload: { threadId: "main", editId: "pending-edit" } };
  const waiting = { ...edit, editId: "pending-edit" };
  h.context.queuedEdits = new Map([["main", waiting]]);
  h.context.pending = pending;
  h.context.persistQueuedEditDraft = () => assert.fail("待确认编辑不能清理");
  h.context.reconcileQueuedEditRecovery("main", []);
  assert.equal(h.context.queuedEdits.get("main"), waiting);
});


test("客户端重启后仅恢复普通草稿，旧版持久化 queue-edit 记录自动清理而不锁死输入框", async () => {
  const shared = sharedOrdinaryDraftHarness();
  const ordinary = { text: "重启前保留的普通草稿", skills: [], fileMentions: [], inlineQuotes: [], attachments: [], quotes: [], goalMode: null, scheduledAtMs: null };
  shared.disk.set("main", structuredClone(ordinary));
  shared.disk.set("$queue-edit:legacy-edit", {
    threadId: "main", editId: "legacy-edit", deviceId: "shared-device", state: "editing",
    message: { id: "original-message" }, originalText: "旧取回原文", text: "旧取回内容",
    backup: { text: "", skills: [], attachments: [], goalMode: null }, attachments: [], skills: [], recoveryScope: JSON.stringify(["shared-device", 1])
  });
  const reopened = shared.page("reopened"), context = reopened.context;
  const removedLegacy = [];
  Object.assign(context, {
    pending: null, submittedDrafts: new WeakMap(), goalComposerRecoveries: new Map(), failedInputRecoveries: new Map(),
    privateInputScope: value => JSON.stringify([value.device.id, value.device.createdAtMs]),
    validSkillSelection: Array.isArray,
    validFileMentionSelection: value => value == null || Array.isArray(value),
    validInlineQuoteSelection: value => value == null || Array.isArray(value),
    fileMentionDrafts: new Map(), inlineQuoteDrafts: new Map(), validQueuedImageSources: Array.isArray,
    sessionStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    renderSelectedSkills() {}, selectedModel: "", selectedEffort: "", modelChoiceVersion: 1,
    setComposerAttachments: value => { context.currentAttachments = value; },
    thread: { id: "main", queuedEdits: [] }, notifiedQueueEdits: null,
  });
  context.recoveryStore.activate = async () => {};
  context.recoveryStore.list = async (_scope, kind) => {
    if (kind === "draft")
      return [...shared.disk].filter(([id]) => !id.startsWith("$queue-edit:"))
        .map(([id, value]) => ({ id, value: structuredClone(value) }));
    if (kind === "queue-edit")
      return [...shared.disk].filter(([id]) => id.startsWith("$queue-edit:"))
        .map(([id, value]) => ({ id: id.slice("$queue-edit:".length), value: structuredClone(value) }));
    return [];
  };
  context.recoveryStore.remove = async (_scope, kind, id) => {
    if (kind === "queue-edit") removedLegacy.push(id);
  };
  nodeVm.runInContext([
    sourceSection("async function restorePr", "async functi"),
    sourceSection("function restoreDraf", "function cle"),
  ].join("\n"), context);
  await context.restorePrivateInputs(context.session);
  context.restoreDraft("main");
  assert.equal(reopened.prompt.value, "重启前保留的普通草稿");
  assert.equal(context.queuedEdits.size, 0, "旧版 queue-edit 不得复活到 queuedEdits");
  assert.deepEqual(removedLegacy, ["legacy-edit"], "旧版 IndexedDB queue-edit 必须自动清理");
});


test("另一窗口结束队列编辑时直接清理编辑记录且不生成冲突提示，同时不把旧普通草稿备份写回", async () => {
  const edit = { threadId: "main", editId: "edit", deviceId: "device", state: "editing",
    text: "本页修改", skills: [{ name: "review", path: "/skill", _offset: 1 }],
    attachments: [{ kind: "remote-file", name: "资料.txt", source: "a".repeat(64) }],
    backup: { text: "过期备份" } };
  const removed = [], prompt = { value: edit.text };
  const context = nodeVm.createContext({ queuedEdits: new Map([["main", edit]]),
    selectedId: "main", thread: { id: "main", queuedEdits: [] }, editingQueuedMessage: edit,
    notifiedQueueEdits: [], modelChoiceVersion: 2, session: { device: { id: "device" } },
    recoveryScope: "scope", failedInputRecoveries: new Map(),
    recoveryStore: { put: async () => assert.fail("不再写入 queue-edit-ended 冲突恢复记录") },
    persistSmallInputRecoveries() {}, persistQueuedEdits() {}, notice: message => assert.fail(message),
    persistQueuedEditDraft: async (value, remove) => { assert.equal(remove, true); removed.push(value.editId); },
    storeDraft: () => assert.fail("不能用旧 backup 覆盖其他窗口的新草稿"),
    restoreDraft: () => { prompt.value = "另一窗口的新普通草稿"; }, $: () => prompt, updateComposer() {},
  });
  nodeVm.runInContext([
    sourceSection("function inputDraftEmpty(", "function persistInputDraft("),
    sourceSection("function finishQueuedMessageEdit(", "function completeQueuedEditAction("),
  ].join("\n"), context);
  context.finishQueuedMessageEdit(edit);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(removed, ["edit"]);
  assert.equal(context.failedInputRecoveries.size, 0);
  assert.equal(prompt.value, "另一窗口的新普通草稿");
  assert.equal(context.editingQueuedMessage, null);
});


test("启动恢复与输入恢复横幅自动清理并忽略历史遗留的 queue-edit-ended 提示", async () => {
  const removedIds = [], storage = new Map();
  const legacy = { id: "queue-old", action: "send", payload: { threadId: "main" }, deviceId: "dev",
    recoveryScope: "scope-1", recoveryReason: "queue-edit-ended", draft: { text: "旧冲突稿", skills: [], attachments: [] } };
  const realFailed = { id: "send-fail", action: "send", payload: { threadId: "main" }, deviceId: "dev",
    recoveryScope: "scope-1", draft: { text: "真发送失败", skills: [], attachments: [] } };
  const otherScopeFailed = { id: "other-fail", action: "send", payload: { threadId: "main" }, deviceId: "other-dev",
    recoveryScope: "scope-2", sessionRecovery: true, draft: { text: "其他授权失败稿", skills: [], attachments: [] } };
  storage.set("elves-failed-inputs", JSON.stringify([legacy, { ...realFailed, sessionRecovery: true }, otherScopeFailed]));
  const context = nodeVm.createContext({
    Set, Map, WeakMap, Array, Promise, Object, JSON,
    session: { device: { id: "dev", createdAtMs: 1 } },
    selectedId: "main", creating: false, busy: false, stopping: false, pending: null,
    editingQueuedMessage: null, editingMessage: null,
    privateInputScope: () => "scope-1",
    draftKey: () => "main", newDraftKey: () => "$new:",
    threadReadOnly: () => false,
    snapshotDraft: () => ({ text: "", skills: [], attachments: [], goalMode: null, scheduledAtMs: null }),
    recoveryGeneration: 1, recoveryScope: "scope-1",
    setRecoveryScope() {},
    validSkillSelection: Array.isArray,
    validFileMentionSelection: value => value == null || Array.isArray(value),
    validInlineQuoteSelection: value => value == null || Array.isArray(value),
    fileMentionDrafts: new Map(),
    inlineQuoteDrafts: new Map(),
    sessionStorage: {
      getItem: key => storage.has(key) ? storage.get(key) : null,
      setItem: (key, val) => storage.set(key, val),
      removeItem: key => storage.delete(key),
    },
    recoveryStore: {
      activate: async () => {},
      list: async (_scope, kind) => kind === "failed"
        ? [{ id: legacy.id, value: structuredClone(legacy) }, { id: realFailed.id, value: structuredClone(realFailed) }] : [],
      remove: async (_scope, kind, id) => { if (kind === "failed") removedIds.push(id); },
    },
    allReceipts: () => [], receiptBelongsHere: () => false, receiptById: () => null, installReceipt() {},
    goalComposerRecoveries: new Map(), submittedDrafts: new WeakMap(), failedInputRecoveries: new Map(),
    queuedEdits: new Map(), drafts: new Map(), skillDrafts: new Map(), attachmentDrafts: new Map(),
    goalDrafts: new Map(), scheduledAtDrafts: new Map(), scheduledMessageDrafts: new Map(), draftPermissionChoices: new Map(),
    draftKeyBackend: () => "", permissionModeKnown: () => false,
    element: (tag, className, text) => ({ tag, className, text, children: [], append(...c) { this.children.push(...c); } }),
    createButton: opts => ({ tag: "button", ...opts }),
  });
  nodeVm.runInContext([
    sourceSection("function inputDraftEmpty(", "function persistInputDraft("),
    sourceSection("function restoreSmallInputRecoveries(", "function ordinaryInputRecord("),
    sourceSection("async function restorePrivateInputs(", "async function recoverFailedInput("),
    `function renderFailedInputRecovery(stage) {
      const id = selectedId, key = draftKey(), scope = privateInputScope(session);
      const receipt = pending, restoringRecoveryIds = new Set();
      const receiptActivityForThread = () => null;
      const capabilities = { allowCreating: true, queuedEdit: true, allowEdit: true };
      const isReadOnly = () => threadReadOnly(), attachments = { isLoading: () => false };
      const state = { sending: busy, stopping };
      const draftSnapshot = () => snapshotDraft();
      ${sourceSection("    // 失败输入恢复横幅", "    if (capabilities.fullGoalControls === true)")}
    }`,
  ].join("\n"), context);

  context.restoreSmallInputRecoveries();
  assert.equal(context.failedInputRecoveries.has(legacy.id), false, "sessionStorage 中的旧 queue-edit-ended 应被丢弃");
  assert.equal(context.failedInputRecoveries.has(realFailed.id), true);
  assert.equal(context.failedInputRecoveries.has(otherScopeFailed.id), false, "其他授权的记录不能载入当前作用域内存");
  const storedAfterRestore = JSON.parse(storage.get("elves-failed-inputs"));
  assert.deepEqual(storedAfterRestore.map(item => item.id), [realFailed.id, otherScopeFailed.id],
    "清理旧 queue-edit-ended 时不得误删其他授权作用域的有效恢复记录");

  context.failedInputRecoveries.clear();
  await context.restorePrivateInputs(context.session);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(removedIds, [legacy.id], "IndexedDB 中的历史 queue-edit-ended 记录应自动清理");
  assert.equal(context.failedInputRecoveries.has(legacy.id), false);
  assert.equal(context.failedInputRecoveries.has(realFailed.id), true);

  // 即使内存里人为塞入 queue-edit-ended，渲染层也不得再展示该提示，且不能遮挡后续有效失败记录。
  context.failedInputRecoveries.clear();
  context.failedInputRecoveries.set(legacy.id, legacy);
  const root = { children: [], append(...c) { this.children.push(...c); } };
  context.renderFailedInputRecovery(root);
  assert.equal(root.children.length, 0);

  context.failedInputRecoveries.set(realFailed.id, realFailed);
  context.renderFailedInputRecovery(root);
  assert.equal(root.children.length, 1, "排在前面的 queue-edit-ended 不得遮挡有效发送失败恢复横幅");
  assert.match(root.children[0].text, /上次发送失败/);
});


function compactionComposerHarness() {
  const h = queuedEditFeedbackHarness(), { context } = h;
  Object.assign(context, {
    editingQueuedMessage: null, editing: false, prompt: "", active: false,
    compacting: true, compaction: { state: "running", nativeConfirmed: true },
    compactionSendReason: "当前服务不支持压缩期间排队发送", queueOnly: false,
    currentCompaction: () => context.compaction, isActiveThread: () => context.active,
    updateComposer: () => context.renderSendFeedback(),
  });
  vm.runInContext(`function stopGeneration() {
    const pane = {
      get bindingEpoch() { return selectionVersion || 1; },
      streamKeyPrefix: "",
      isActiveThread: () => isActiveThread(),
      reloadThread: () => (typeof reloadThread === "function" ? reloadThread() : Promise.resolve()),
      scheduleMessages: () => (typeof scheduleMessages === "function" ? scheduleMessages() : undefined),
    };
    const state = {
      get sending() { return Boolean(sending); },
      get stopping() { return stopping; },
      set stopping(v) { stopping = v; },
    };
    const currentThreadId = () => selectedId, activeThread = () => thread, isReadOnly = () => threadReadOnly();
    const threadDeletionLocked = () => false;
    const activePaneBackend = () => (isClaude() ? "claude" : (typeof isAntigravity === "function" && isAntigravity() ? "antigravity" : "codex"));
    const isScopeValid = () => true, isDisposed = () => false;
    ${sourceSection("  async function stopSessionGeneration() {", "  function canRetryFailedTurn(")}
    return stopSessionGeneration();
  }`, context);
  context.updateComposer();
  return h;
}


test("压缩期间的队列编辑保留发送按钮、输入框和附件操作", () => {
  const h = queuedEditFeedbackHarness();
  h.context.compacting = true;
  h.context.compaction = { state: "running", nativeConfirmed: true };
  h.context.updateComposer();
  assert.equal(h.send.disabled, false);
  assert.equal(h.send.dataset.action, "send");
  nodeVm.runInContext(`(() => {
    const prompt = $("#prompt"), readOnly = threadReadOnly(), closed = false, editingMsg = editingMessage, editingQueued = editingQueuedMessage;
    const busySending = busy, hasPendingReceipt = Boolean(pending), id = selectedId;
    ${sourceSection("    prompt.disabled =", "    // 用户要求主会话和侧边队列编辑时仍可选择后续模型")}
  })()`, h.context);
  assert.equal(h.prompt.disabled, false);
  h.context.setComposerAttachmentsDisabled = value => { h.context.attachmentsDisabled = value; };
  nodeVm.runInContext(`(() => {
    const attachments = { setDisabled: setComposerAttachmentsDisabled };
    const readOnly = threadReadOnly(), closed = false, editingMsg = editingMessage, editingQueued = editingQueuedMessage;
    const busySending = busy, busyStopping = stopping, hasPendingReceipt = Boolean(pending), id = selectedId;
    ${sourceSection("    const inputAttachmentsDisabled =", "    // 引用胶囊属纯本地草稿状态")}
  })()`, h.context);
  assert.equal(h.context.attachmentsDisabled, false);
});


test("已确认压缩先于线程执行状态到达时，空输入显示可用停止按钮，有内容仍可排队发送", () => {
  const h = compactionComposerHarness();
  h.context.remoteFastWriting = { key: "current-fast" };
  h.context.remoteFastKey = () => "current-fast";
  h.context.updateComposer();
  assert.equal(h.send.dataset.action, "stop");
  assert.equal(h.send.disabled, false, "Fast 保存和排队发送能力缺失均不能禁用停止压缩");
  h.context.remoteFastWriting = null;
  assert.ok(h.send.querySelector(".stop"));
  assert.equal(h.send.attributes["aria-label"], "停止压缩");
  assert.equal(h.send.title, "停止压缩");
  h.context.compactionSendReason = ""; h.context.queueOnly = true;
  for (const [prompt, hasAttachments] of [["补充消息", false], ["", true]]) {
    Object.assign(h.context, { prompt, hasAttachments });
    h.context.updateComposer();
    assert.equal(h.send.dataset.action, "send");
    assert.equal(h.send.disabled, false);
    assert.ok(h.send.querySelector(".arrowUp"));
    assert.equal(h.send.attributes["aria-label"], "发送到原生消息队列");
  }
  h.context.prompt = ""; h.context.hasAttachments = false; h.context.compacting = false;
  h.context.compaction = { state: "idle" }; h.context.queueOnly = false;
  h.context.updateComposer();
  assert.equal(h.send.dataset.action, "send");
  assert.equal(h.send.disabled, true, "压缩结束后恢复空输入的发送禁用状态");
});


test("设置了定时发送时只有标记仍可停止，有正文可在执行中保存且不受旧会话执行限制", () => {
  const h = compactionComposerHarness();
  Object.assign(h.context, { scheduling: true, selectedScheduledAt: 1, scheduledTimeLabel: () => "今天 23:00",
    compacting: false, compaction: { state: "idle" }, compactionSendReason: "", active: true });
  h.context.updateComposer();
  assert.equal(h.send.dataset.action, "stop", "还没有正文时保留停止按钮");
  assert.equal(h.send.attributes["aria-label"], "停止生成");
  Object.assign(h.context, { prompt: "晚点发", isClaude: () => true, claudeNativeQueue: () => false, modelsLoadedAt: 1 });
  h.context.updateComposer();
  assert.equal(h.send.dataset.action, "send");
  assert.equal(h.send.disabled, false, "定时发送只是保存，不受执行中旧 Claude 会话限制");
  assert.equal(h.send.title, "设置定时发送：今天 23:00");
});


test("未确认或未知压缩保留发送锁定，已确认压缩仍受只读和离线限制", async () => {
  const h = compactionComposerHarness(), writes = [];
  h.context.mutate = async (...input) => { writes.push(input); };
  for (const state of ["pending", "unknown"]) {
    h.context.compaction = { state };
    h.context.compactionSendReason = "等待原压缩回执";
    h.context.updateComposer();
    assert.equal(h.send.dataset.action, "send");
    assert.equal(h.send.disabled, true);
    await h.context.stopGeneration();
  }
  assert.equal(writes.length, 0);
  h.context.compaction = { state: "running" };
  for (const lockedBy of ["read-only", "offline"]) {
    h.context.threadReadOnly = () => lockedBy === "read-only";
    h.context.connected = lockedBy !== "offline";
    h.context.updateComposer();
    assert.equal(h.send.dataset.action, "stop");
    assert.equal(h.send.disabled, true);
    await h.context.stopGeneration();
  }
  assert.equal(writes.length, 0);
});


test("停止压缩实际提交当前会话停止请求，在途重复点击不重复提交，回读后恢复发送状态", async () => {
  for (const compaction of [{ state: "running" }, { state: "pending", acknowledged: true },
    { state: "pending", nativeConfirmed: true }]) {
    const h = compactionComposerHarness(), response = deferred(), writes = [];
    h.context.compaction = compaction;
    h.context.mutate = async (action, payload) => { writes.push({ action, ...payload }); return response.promise; };
    let reloaded = 0;
    h.context.reloadThread = async () => {
      reloaded++; h.context.compaction = { state: "idle" }; h.context.compacting = false;
      h.context.compactionSendReason = "";
    };
    const operation = h.context.stopGeneration();
    assert.equal(h.context.stopping, true);
    assert.equal(h.send.disabled, true);
    await h.context.stopGeneration();
    assert.deepEqual(writes, [{ action: "stop", threadId: h.context.selectedId }]);
    response.resolve({ ok: true });
    await operation;
    assert.equal(reloaded, 1);
    assert.equal(h.context.stopping, false);
    assert.equal(h.send.dataset.action, "send");
    assert.equal(h.send.disabled, true);
  }
});


test("AGY 停止仅提示请求已发送，原生已结束和发送失败保留各自回执", async () => {
  for (const [response, expected] of [
    [{ ok: true, stopRequested: true }, "已请求停止"],
    [{ ok: true, stopped: true }, "本轮已结束"],
    [new Error("Antigravity 停止请求发送失败"), "Antigravity 停止请求发送失败"]
  ]) {
    const h = compactionComposerHarness(), notices = [];
    Object.assign(h.context, { active: true, compaction: { state: "idle" }, compacting: false,
      isAntigravity: () => true, isClaude: () => false,
      notice: (...args) => notices.push(args),
      mutate: async () => { if (response instanceof Error) throw response; return response; },
      reloadThread: async () => {} });
    await h.context.stopGeneration();
    assert.equal(notices[0][0], expected);
    assert.equal(notices.some(([text]) => text === "已停止"), false);
    assert.equal(h.context.stopping, false);
    assert.equal(h.context.active, true, "发送停止请求本身不能提前改写原生执行状态");
    if (response instanceof Error) assert.equal(notices[0][1], true);
  }
});


test("AGY 点击停止后释放 stopping 必须补调 scheduleMessages 重绘消息编辑按钮（AGY-003）", async () => {
  const h = compactionComposerHarness();
  const threadId = "antigravity-stop-edit-1";
  const turnId = "agy-turn-stop-1";
  const messageId = `${turnId}-user`;
  const userItem = {
    id: messageId,
    type: "userMessage",
    messageMetadata: { turnId, messageId, editable: false }
  };
  const renderSnapshots = [];
  const computeCanEdit = phase => {
    const allowed = h.context.thread?.capabilities?.messageEdit === true
      && h.context.thread?.messageEditReady === true
      && !(h.context.thread?.requests?.length);
    const state = messageActionState({
      item: userItem,
      readOnly: !allowed,
      turnInProgress: h.context.active,
      editSupported: !h.context.stopping && allowed
    });
    const snap = { phase, stopping: h.context.stopping, canEdit: state.canEdit };
    renderSnapshots.push(snap);
    return snap;
  };
  Object.assign(h.context, {
    selectedId: threadId,
    active: true,
    compaction: { state: "idle" },
    compacting: false,
    isAntigravity: () => true,
    isClaude: () => false,
    thread: {
      id: threadId,
      status: { type: "active" },
      capabilities: { messageEdit: true, messageEditHistory: false },
      messageEditReady: false,
      editableMessage: null,
      requests: []
    },
    mutate: async () => ({ ok: true, threadId, stopRequested: true }),
    reloadThread: async () => {
      // 模拟停止回执后 turn/completed 合并进同一轮 await reloadThread()：后端已放行编辑，但 stopping 仍为 true。
      h.context.active = false;
      h.context.thread = {
        ...h.context.thread,
        status: { type: "idle" },
        messageEditReady: true,
        editableMessage: { turnId, messageId, editable: true }
      };
      userItem.messageMetadata = { turnId, messageId, editable: true };
      computeCanEdit("inside-reloadThread");
    },
    scheduleMessages: () => {
      computeCanEdit("after-stop-finally");
    }
  });
  await h.context.stopGeneration();
  assert.equal(h.context.stopping, false);
  assert.equal(renderSnapshots.length, 2, "finally 解除 stopping 后必须补调一次 scheduleMessages");
  assert.deepEqual(renderSnapshots[0], { phase: "inside-reloadThread", stopping: true, canEdit: false });
  assert.deepEqual(renderSnapshots[1], { phase: "after-stop-finally", stopping: false, canEdit: true });

  // 停止失败分支同样必须在解除 stopping 后补调 scheduleMessages，不留下卡死状态。
  const failRenders = [];
  Object.assign(h.context, {
    active: true,
    mutate: async () => { throw new Error("停止失败"); },
    scheduleMessages: () => failRenders.push(h.context.stopping)
  });
  await h.context.stopGeneration();
  assert.deepEqual(failRenders, [false], "停止失败退出 finally 时同样应在 stopping=false 后重绘消息");

  // 停止进行中切换主会话：旧会话 finally 不得误清已切换后新会话的 stopping，也不得向新会话误派发 scheduleMessages。
  const switchMutateA = deferred();
  const switchMutateB = deferred();
  const switchRenders = [];
  Object.assign(h.context, {
    selectedId: "antigravity-stop-a",
    selectionVersion: 1,
    active: true,
    thread: { id: "antigravity-stop-a", status: { type: "active" } },
    mutate: (_action, payload) => payload.threadId === "antigravity-stop-a" ? switchMutateA.promise : switchMutateB.promise,
    reloadThread: async () => {},
    scheduleMessages: () => switchRenders.push(h.context.selectedId),
  });
  const pendingStopA = h.context.stopGeneration();
  assert.equal(h.context.stopping, true);
  // 模拟切换至会话 B（bindingEpoch 推进、onRebind 重置局部 stopping）并在 B 上发起独立停止。
  h.context.selectedId = "antigravity-stop-b";
  h.context.selectionVersion = 2;
  h.context.thread = { id: "antigravity-stop-b", status: { type: "active" } };
  h.context.stopping = false;
  const pendingStopB = h.context.stopGeneration();
  assert.equal(h.context.stopping, true);
  switchMutateA.resolve({ ok: true, threadId: "antigravity-stop-a", stopRequested: true });
  await pendingStopA;
  assert.equal(h.context.stopping, true, "旧会话 A 停止收尾不得误清当前会话 B 进行中的 stopping");
  assert.deepEqual(switchRenders, [], "旧会话 A 停止收尾不得向已切换的会话 B 误触发 scheduleMessages");
  switchMutateB.resolve({ ok: true, threadId: "antigravity-stop-b", stopRequested: true });
  await pendingStopB;
  assert.equal(h.context.stopping, false);
  assert.deepEqual(switchRenders, ["antigravity-stop-b"]);
});


test("取回排队消息后沿用普通输入和发送入口，修改或清空均不自动恢复队列", () => {
  const h = queuedEditFeedbackHarness();
  for (const active of [false, true]) {
    h.context.active = active;
    h.context.editingQueuedMessage = null;
    h.context.updateComposer();
    const placeholder = h.prompt.placeholder;
    h.context.editingQueuedMessage = h.edit;
    for (const value of ["继续修改的排队消息", ""]) {
      h.prompt.value = value; h.context.prompt = value;
      h.context.handlePromptInput({});
      h.context.updateComposer();
      assert.equal(h.prompt.placeholder, placeholder);
      assert.equal(h.send.dataset.action, "send");
      assert.equal(h.send.dataset.queuedEditState, "editing");
      assert.equal(h.send.attributes["aria-label"], "发送消息");
      assert.equal(h.send.title, "发送消息（Ctrl + Enter）");
      assert.ok(h.send.querySelector(".arrowUp"));
      assert.equal(h.send.disabled, !value);
      assert.equal(h.edit.state, "editing");
      assert.equal(h.edit.text, value);
      assert.deepEqual(h.submissions, [], "输入变化不能恢复原消息或发出新消息");
    }
  }
});


test("排队消息取回失败（409/网络错误）时不改动普通草稿并刷新队列，侧边面板同样对等取回为普通草稿", async () => {
  const mainPrompt = { value: "原草稿", focus() {} };
  const sidePrompt = { value: "", focus() {} };
  const stored = new Map([["t-side", { text: "", skills: [], fileMentions: [], inlineQuotes: [], attachments: [], quotes: [], goalMode: null, scheduledAtMs: null }]]);
  const notices = [];
  let mainReloads = 0;
  let shouldFail = true;
  const msg = { id: "q-side-1", text: "侧边排队内容", clientUserMessageId: "cs-1", createdAt: 300 };
  const sidePane = {
    id: "side-1",
    primaryMain: false,
    threadId: "t-side",
    bindingEpoch: 1,
    disposed: false,
    state: { thread: { id: "t-side", backend: "codex", queuedMessages: [msg], queuedEdits: [] }, queueVersion: 1 },
    applyQueueSnapshot() {},
    reloadQueue: async () => {},
    composer: {
      refs: { prompt: sidePrompt },
      state: { sending: false, stopping: false },
      attachments: { isLoading: () => false },
      draftSnapshot: () => ({ text: sidePrompt.value, skills: [], fileMentions: [], inlineQuotes: [], attachments: [], quotes: [], goalMode: null, scheduledAtMs: null }),
      restoreDraft: tid => { sidePrompt.value = stored.get(tid)?.text || ""; },
      closeMenus() {},
      updateComposer() {}
    }
  };
  const ctx = nodeVm.createContext({
    Set, Map, WeakSet, Array, Number, JSON, Promise, Object, Error, Math, String,
    session: { device: { id: "dev-s" }, capabilities: { queuedWithdrawDraft: true } },
    connected: true, busy: false, stopping: false, pending: null,
    editingMessage: null, editingQueuedMessage: null,
    queuedEdits: new Map(), queuedActionBusy: new Set(), recoveryGeneration: 1,
    MAX_FILE_MENTIONS: 32, MAX_INLINE_QUOTES: 10, MAX_QUOTES: 5,
    isLocalInput: entry => entry?.kind === "file" || entry?.kind === "folder",
    privateInputScope: s => s?.device?.id || "",
    backendConnected: () => true,
    readMainSessionState: () => ({
      selectedId: "t-main", creating: false, selectionVersion: 1, queueVersion: 1,
      thread: { id: "t-main", backend: "codex", queuedMessages: [msg], queuedEdits: [] }
    }),
    getMainPaneRef: key => (key === "prompt" ? mainPrompt : null),
    getMainPaneAttachments: () => ({ isLoading: () => false }),
    getMainConversationPane: () => ({
      threadId: "t-main", applyQueueSnapshot() {}, reloadQueue: async () => { mainReloads += 1; }
    }),
    getConversationPanesForThread: tid => (tid === "t-side" ? [sidePane] : []),
    threadReadOnly: () => false, confirmedSendDisplayFor: () => false,
    threadDeletionLocked: () => false, activeInstanceId: () => "codex:local",
    conversationInstanceId: () => "codex:local", sessionInstanceEnabled: () => true,
    queuedMessageInputDraft: m => ({ text: m.text, skills: [], fileMentions: [], inlineQuotes: [], quotes: [] }),
    queueMessageQuotes: () => [],
    snapshotDraft: () => ({ text: mainPrompt.value, skills: [], fileMentions: [], inlineQuotes: [], attachments: [], quotes: [], goalMode: null, scheduledAtMs: null }),
    storedDraft: tid => stored.get(tid) || { text: "", skills: [], fileMentions: [], inlineQuotes: [], attachments: [], quotes: [], goalMode: null, scheduledAtMs: null },
    storeDraft: (tid, draft) => stored.set(tid, structuredClone(draft)),
    restoreDraft: tid => { mainPrompt.value = stored.get(tid)?.text || ""; },
    focusPromptEditor() {}, resizeComposerInput() {}, resizeEditorInput() {}, closePopup() {}, closeComposerMenus() {}, updateComposer() {},
    captureReceiptOwner: payload => ({ payload }),
    ...createLinkedReceiptActivity(() => ctx),
    receiptForPayload: () => null,
    reportMutationError: err => notices.push(err.message),
    notice: text => notices.push(text),
    mutate: async (_action, payload) => {
      if (shouldFail) throw Object.assign(new Error("队列消息已变化"), { code: 409 });
      return { ok: true, messageId: payload.messageId, queuedMessages: [], queuedEdits: [], draft: { prompt: "侧边排队内容" } };
    }
  });
  nodeVm.runInContext([
    sourceSection("function inputDraftEmpty(", "function persistInputDraft("),
    sourceSection("const MAX_ORDINARY_IMAGES =", "function finishQueuedMessageEdit("),
  ].join("\n"), ctx);

  // 1) 主面板取回失败：保留原草稿、报原错、刷新队列
  assert.equal(await ctx.beginQueuedMessageEdit("t-main", msg), false);
  assert.equal(mainPrompt.value, "原草稿");
  assert.equal(notices[0], "队列消息已变化");
  assert.equal(mainReloads, 1);

  // 2) 侧边面板取回成功：直接写入侧边普通草稿，无 editingQueuedMessage
  shouldFail = false;
  assert.equal(await ctx.beginQueuedMessageEdit("t-side", msg, sidePane), true);
  assert.equal(sidePrompt.value, "侧边排队内容");
  assert.equal(ctx.editingQueuedMessage, null);
});


test("其他编辑身份的请求不显示当前发送进度，取回期间禁用发送但不改变按钮用途", () => {
  const h = queuedEditFeedbackHarness();
  h.context.busy = true;
  h.context.queuedActionBusy.add(`${h.edit.threadId}:${h.edit.message.id}`);
  h.context.pending = { action: "cancelQueuedEdit", deviceId: "device-a",
    payload: { threadId: h.edit.threadId, editId: "other-edit" } };
  h.context.updateComposer();
  assert.equal(h.status.textContent, "");
  assert.equal(h.send.dataset.action, "send");
  assert.equal(h.send.querySelector(".send-sending-icon"), null);
  h.edit.state = "starting";
  h.context.pending.payload.editId = h.edit.editId;
  h.context.updateComposer();
  assert.equal(h.status.textContent, "");
  assert.equal(h.send.dataset.action, "send");
  assert.equal(h.send.disabled, true);
  assert.equal(h.send.dataset.queuedEditState, "starting");
  assert.equal(h.send.querySelector(".send-sending-icon"), null);
});


function questionReceiptHarness(readReceipt) {
  const writes = [], calls = [], reloads = [];
  const key = JSON.stringify(["device-a", "thread-a", "question-a"]);
  const record = { id: "receipt-a", deviceId: "device-a", threadId: "thread-a",
    requestId: "question-a", state: "unknown" };
  const context = {
    session: { device: { id: "device-a", createdAtMs: 1 } },
    selectedId: "thread-a", questionVersion: 0, notifiedQuestions: null,
    document: { hidden: false }, navigator: { onLine: true }, pageLeaving: false,
    thread: { id: "thread-a", requests: [
      { id: "question-a", method: "remote/requestUserInputAsync" },
      { id: "question-new", method: "remote/requestUserInputAsync" },
    ] },
    questionReplyReceipts: new Map([[key, record]]), questionReceiptChecks: new Map(),
    questionDrafts: new Map([[key, new Map([["question-field", "未提交的私密答案"]])]]),
    sessionStorage: { setItem: (name, value) => writes.push({ name, value }) },
    privateInputScope: session => JSON.stringify([session?.device?.id, session?.device?.createdAtMs]),
    renderApprovals() {}, renderSidebar() {}, notice() {}, approvalSignature: null,
    reloadThread: async () => { reloads.push(context.thread?.id); },
    api: async (path, payload) => { calls.push({ path, payload }); return readReceipt(path); },
  };
  vm.createContext(context);
  context.nativeConnectionVersion ??= 1;
  vm.runInContext((sourceSection("function replaceAsyn", "function com") + "\n" + sourceSection("async function applyQues")), context);
  return { context, key, record, writes, calls, reloads };
}


test("问答未知回执只查询原ID，完成后解除锁且不清除后来的问题", async () => {
  const { context, key, calls, writes, reloads } = questionReceiptHarness(async () => ({
    requestId: "receipt-a", state: "completed",
    result: { ok: true, threadId: "thread-a", requestId: "question-a" },
  }));
  await context.recoverQuestionReceipts?.();
  assert.deepEqual(calls, [{ path: "/api/receipts/receipt-a", payload: undefined }]);
  assert.equal(context.questionReplyReceipts.has(key), false);
  assert.deepEqual(Array.from(context.thread.requests, request => request.id), ["question-new"]);
  assert.deepEqual(reloads, ["thread-a"]);
  assert.ok(writes.every(write => !write.value.includes("未提交的私密答案")));
});


test("问答明确失败解锁但保留答案草稿，unknown和404不能解锁或重发", async () => {
  for (const outcome of ["failed", "unknown", "not-found", "failed-unknown"]) {
    const { context, key, calls } = questionReceiptHarness(async () => {
      if (outcome === "not-found") throw Object.assign(new Error("未找到"), { code: 404 });
      return { requestId: "receipt-a", state: outcome === "failed-unknown" ? "failed" : outcome,
        result: { message: "未完成", outcomeUnknown: outcome === "failed-unknown" } };
    });
    await context.recoverQuestionReceipts?.();
    assert.equal(calls.length, 1);
    assert.equal(calls[0].path, "/api/receipts/receipt-a");
    assert.equal(calls[0].payload, undefined);
    assert.equal(context.questionReplyReceipts.has(key), outcome !== "failed");
    assert.equal(context.questionDrafts.get(key).get("question-field"), "未提交的私密答案");
  }
});


test("并发问答回执核对共用一次读取，不能清除同键后来创建的操作锁", async () => {
  let finish;
  const { context, key, calls } = questionReceiptHarness(() => new Promise(resolve => { finish = resolve; }));
  const first = context.recoverQuestionReceipts?.(), second = context.recoverQuestionReceipts?.();
  assert.equal(calls.length, 1);
  context.questionReplyReceipts.set(key, { ...context.questionReplyReceipts.get(key), id: "receipt-new" });
  finish({ requestId: "receipt-a", state: "completed", result: { ok: true } });
  await Promise.all([first, second]);
  assert.equal(context.questionReplyReceipts.get(key).id, "receipt-new");
  assert.equal(context.questionDrafts.has(key), true);
  assert.equal(context.questionReceiptChecks.size, 0);
});


test("迟到的初始问答回执和换授权后的读取不能清除新记录", async () => {
  const direct = questionReceiptHarness(async () => ({}));
  direct.context.questionReplyReceipts.set(direct.key, { ...direct.record, id: "receipt-new" });
  await direct.context.applyQuestionReceipt(direct.key, {
    requestId: "receipt-a", state: "completed", result: { ok: true },
  });
  assert.equal(direct.context.questionReplyReceipts.get(direct.key)?.id, "receipt-new");
  let finish;
  const scoped = questionReceiptHarness(() => new Promise(resolve => { finish = resolve; }));
  const recovery = scoped.context.recoverQuestionReceipts?.();
  assert.equal(scoped.calls.length, 1);
  scoped.context.session = { device: { id: "device-b", createdAtMs: 2 } };
  finish({ requestId: "receipt-a", state: "completed", result: { ok: true } });
  await recovery;
  assert.equal(scoped.context.questionReplyReceipts.has(scoped.key), true);
});


test("问答回执核对可在原生断开或只读时进行，但后台页和其他设备记录不发起读取", async () => {
  for (const situation of ["native-unavailable", "read-only", "hidden", "other-device"]) {
    const { context, calls } = questionReceiptHarness(async () => ({
      requestId: "receipt-a", state: "pending", result: null,
    }));
    context.connected = false;
    if (situation === "read-only") context.session.readOnly = true;
    if (situation === "hidden") context.document.hidden = true;
    if (situation === "other-device") context.session.device.id = "device-b";
    await context.recoverQuestionReceipts?.();
    assert.equal(calls.length, ["hidden", "other-device"].includes(situation) ? 0 : 1, situation);
  }
});


test("切到另一会话后核对原回答，只解除原锁，不改当前会话的问题和草稿", async () => {
  const { context, key, reloads } = questionReceiptHarness(async () => ({
    requestId: "receipt-a", state: "completed",
    result: { ok: true, threadId: "thread-a", requestId: "question-a" },
  }));
  const other = { id: "thread-b", requests: [{ id: "other-question", method: "remote/requestUserInputAsync" }] };
  context.thread = other; context.selectedId = other.id;
  context.ordinaryDraft = "另一会话中未发送的两行草稿\n保留内容";
  await context.recoverQuestionReceipts();
  assert.equal(context.questionReplyReceipts.has(key), false);
  assert.equal(context.thread, other);
  assert.deepEqual(other.requests, [{ id: "other-question", method: "remote/requestUserInputAsync" }]);
  assert.equal(context.ordinaryDraft, "另一会话中未发送的两行草稿\n保留内容");
  assert.deepEqual(reloads, []);
});


function toolRenderer() {
  function element(tag, className = "", text = "") {
    const node = { tagName: tag.toUpperCase(), className, ownText: String(text), children: [], attributes: {},
      append(...children) { this.children.push(...children); },
      replaceChildren(...children) { this.children = children; },
      setAttribute(name, value) { this.attributes[name] = value; },
      get textContent() { return this.ownText + this.children.map(child => child?.textContent ?? child).join(""); },
    };
    node.classList = { add(...names) { node.className += ` ${names.join(" ")}`; } };
    return node;
  }
  const context = {
    element, icon: name => Object.assign(element("svg"), { dataset: { icon: name } }),
    isSubagentItem: () => false, transcriptEventTypes: new Set(),
    skillReadInfo: () => null, renderToolOutput: () => {},
    claudeQuestionReplies: () => null, renderClaudeQuestionReply: () => element("article"),
    genericToolPresentation: () => ({ description: "测试工具", icon: "tool" }),
    commandText: item => item.command || "",
  };
  vm.createContext(context);
  context.nativeConnectionVersion ??= 1;
  vm.runInContext(sourceSection("function renderItem("), context);
  return context.renderItem;
}


test("Claude 压缩沿用同一正文行，状态和说明不写死执行器且保留原生统计", () => {
  const render = compactionRenderer();
  const base = { id: "operation", type: "contextCompaction", remoteCompactionLifecycle: true,
    status: "inProgress", startedAtMs: 1000 };
  const node = render(base);
  assert.match(node.textContent, /正在压缩上下文/);
  assert.doesNotMatch(node.attributes["aria-label"], /Codex|Claude/);
  assert.equal(render({ ...base, phase: "stopping" }, node), node);
  assert.match(node.textContent, /正在停止压缩/);
  render({ ...base, status: "unknown" }, node);
  assert.match(node.textContent, /压缩结果待确认/);
  assert.equal(node.attributes.role, "note");
  render({ ...base, status: "completed", completed: true, source: "automatic",
    preTokens: 21279, postTokens: 5086, durationMs: 105521 }, node);
  assert.match(node.textContent, /上下文已自动压缩/);
  assert.match(node.attributes["aria-label"], /压缩前：21\.3k\n压缩后：5\.1k[\s\S]*压缩耗时：1m45s/);
  render({ ...base, status: "interrupted", completed: true }, node);
  assert.match(node.textContent, /已中断/);
  render({ ...base, status: "failed", completed: true }, node);
  assert.match(node.textContent, /失败/);
  render({ ...base, status: "completed", completed: true, outcome: "noop" }, node);
  assert.match(node.textContent, /无需压缩/);
});


test("同次压缩刷新和结束复用信息按钮，原位更新固定详情且不重置展开状态", () => {
  const updates = [], render = compactionRenderer({ update: (trigger, text) => updates.push({ trigger, text }) });
  const item = { id: "compact-live", type: "contextCompaction", status: "inProgress", completed: false };
  const row = render(item), [symbol, label, info] = row.children;
  info.setAttribute("aria-expanded", "true");
  render({ ...item, compactionModel: "compression-model", preTokens: 20000 }, row);
  assert.deepEqual(row.children, [symbol, label, info], "刷新不得移除再放回原按钮，否则浏览器仍会触发失焦");
  assert.equal(info.attributes["aria-expanded"], "true");
  assert.equal(updates.at(-1).trigger, info);
  assert.match(updates.at(-1).text, /compression-model[\s\S]*压缩前：20k(?:\n|$)/);
  render({ ...item, status: "completed", completed: true, preTokens: 20000, postTokens: 1000 }, row);
  assert.equal(row.children[2], info);
  assert.equal(info.attributes["aria-expanded"], "true", "压缩完成只更新详情，不等同用户关闭");
  assert.match(updates.at(-1).text, /已缩短[\s\S]*压缩后：1k(?:\n|$)/);
  render({ ...item, id: "another-compaction" }, row);
  assert.notEqual(row.children[2], info, "不同压缩事件不能沿用旧气泡身份");
  assert.equal(row.children[2].attributes["aria-expanded"], "false");
});


test("压缩提示分行保留同次实际模型和统计，缺失字段不借用当前模型", () => {
  const opened = [], render = compactionRenderer({ toggleCompaction: trigger => opened.push(trigger) });
  const node = render({ id: "compact", type: "contextCompaction", completed: true,
    compactionModel: "actual-compression-model", preTokens: 283393, postTokens: 9878, durationMs: 198244 });
  assert.match(node.attributes["aria-label"], /\n压缩模型：actual-compression-model\n/);
  assert.match(node.attributes["aria-label"], /\n压缩前：283\.4k\n压缩后：9\.9k\n缩减：96\.5%\n压缩耗时：3m18s/);
  const info = node.children[2], click = { currentTarget: info, stopPropagation() { this.stopped = true; } };
  assert.equal(info.attributes["aria-expanded"], "false");
  assert.match(info.attributes.title, /\n压缩模型：actual-compression-model\n/);
  info.click(click);
  assert.equal(click.stopped, true);
  assert.deepEqual(opened, [info]);
  const modelInfo = render({ type: "modelChanged", fromModel: "a", toModel: "b" }).children[2];
  modelInfo.click({ ...click, currentTarget: modelInfo });
  assert.equal(modelInfo.attributes["aria-expanded"], undefined);
  assert.deepEqual(opened, [info], "普通模型变更事件不展开压缩详情");
  const missing = render({ id: "missing", type: "contextCompaction", completed: true, postTokens: 0, durationMs: 0 });
  assert.match(missing.attributes["aria-label"], /压缩模型：未记录/);
  assert.match(missing.attributes["aria-label"], /压缩后：0\n/);
  assert.match(missing.attributes["aria-label"], /压缩耗时：0ms/);
  assert.doesNotMatch(missing.attributes["aria-label"], /压缩前：|缩减：/);
  const invalid = render({ id: "invalid", type: "contextCompaction", completed: true,
    compactionModel: "invalid\nmodel", preTokens: 10, postTokens: 20, durationMs: -1 });
  assert.match(invalid.attributes["aria-label"], /压缩模型：未记录/);
  assert.doesNotMatch(invalid.attributes["aria-label"], /缩减：|压缩耗时：/);
});


test("压缩详情按同次证据升级，AGY 两种来源都展示摘要用量而非压缩比例", () => {
  const c = vm.createContext({ completedItem: v => v?.completed === true });
  vm.runInContext(sourceSection("function mergeItemProjection("), c);
  const render = compactionRenderer();
  for (const source of ["automatic", "manual"]) {
    const cp = { id:"cut", type:"contextCompaction", backend:"antigravity", source, completed:true,
      ...(source === "automatic" ? {nativeCheckpointStep:4} : {}), recordedAtMs:1700000000000,
      summaryInputTokens:120, summaryOutputTokens:0, preTokens:100, postTokens:1 };
    const inferred={ ...cp, compactionModel:"a", compactionModelSource:"inferred" };
    const native={ ...cp, compactionModel:"b", compactionModelSource:"native", durationMs:1234, compactionDurationSource:"observed" };
    const chosen={ ...cp, compactionModel:"c", compactionModelSource:"specified" };
    const late=c.mergeItemProjection(c.mergeItemProjection(inferred,native),chosen);
    assert.deepEqual([late.compactionModel,late.compactionModelSource,late.durationMs],["b","native",1234]);
    assert.match(render(inferred).attributes["aria-label"], /压缩模型：a（推定）\n记录时间：\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}/);
    assert.match(render(chosen).attributes["aria-label"], /压缩模型：c（指定）/);
    const text=render(late).attributes["aria-label"];
    assert.match(text,/摘要输入：120\n摘要输出：0\n压缩耗时：1\.23s（实测）/);
    assert.doesNotMatch(text,/压缩前|压缩后|缩减/);
    assert.doesNotMatch(render(cp).attributes["aria-label"],/压缩耗时/);
    const calculated = { ...cp, durationMs: 49000, compactionDurationSource: "calculated" };
    const calcText = render(calculated).attributes["aria-label"];
    assert.match(calcText, /摘要输入：120\n摘要输出：0\n压缩耗时：49s$/);
    assert.doesNotMatch(calcText, /实测|计算|估算|推定/);
    const keptCalc = c.mergeItemProjection(calculated, cp);
    assert.deepEqual([keptCalc.durationMs, keptCalc.compactionDurationSource], [49000, "calculated"]);
    const upgradedCalc = c.mergeItemProjection(calculated, native);
    assert.deepEqual([upgradedCalc.durationMs, upgradedCalc.compactionDurationSource], [1234, "observed"]);
  }
  for (const status of ["failed","interrupted","unknown"]) {
    const label=render({id:"bad",type:"contextCompaction",status,completed:true,preTokens:100,postTokens:1}).attributes["aria-label"];
    assert.doesNotMatch(label,/压缩后|缩减/);
  }
});


test("Claude 目标统计只显示显式返回值，等待期间不自行累计耗时", () => {
  const rows = new Map(["tokens-used", "token-budget", "tokens-remaining", "iterations", "duration"]
    .map(key => [key, { hidden: false, output: {}, querySelector() { return this.output; } }]));
  const metrics = {};
  const root = { querySelector: selector => selector === ".goal-metrics" ? metrics : rows.get(selector.replace(".goal-metric-", "")) };
  const context = vm.createContext({ nativeConnectionVersion: 1, Intl, updateGoalDurationView: (_root, goal) =>
    Number.isFinite(goal.timeUsedSeconds) ? `${goal.timeUsedSeconds}s` : null, syncGoalLiveTimer() {} });
  vm.runInContext(sourceSection("function formatGoalTokens(", "let goalLiveTimer =")
    + sourceSection("function goalDurationSeconds(", "function stopGoalLiveTimer(")
    + sourceSection("function updateGoalL", "function setSelectedGoal("), context);
  const goal = { source: "claude", status: "active", updatedAt: 100, tokensUsed: 134, timeUsedSeconds: 28.29, iterations: 1 };
  assert.equal(context.goalDurationSeconds(goal, 200000), 28.29);
  context.updateGoalLiveView(root, goal);
  assert.equal(rows.get("tokens-used").output.textContent, "134");
  assert.equal(rows.get("iterations").output.textContent, "1");
  assert.equal(rows.get("token-budget").hidden, true);
  context.updateGoalLiveView(root, { source: "claude", status: "active" });
  assert.equal(metrics.hidden, true);
});


test("Claude 压缩输入区只保留一处待确认，目标原文折叠展示并保留展开状态", () => {
  const element = (tag, className = "", text = "") => ({ tag, className, text, children: [],
    append(...children) { this.children.push(...children); } });
  const context = vm.createContext({ nativeConnectionVersion: 1, element, button: (text, label) => element("button", "", text),
    session: { device: { id: "device" } }, selectedId: "claude-fixture",
    thread: { id: "claude-fixture", backend: "claude", capabilities: { queue: true },
      nativeCommands: [{ name: "compact", state: "unknown" }] },
    compactionLocked: () => true, compactionQueueSendReason: () => "", pendingFeedbackReady: () => true,
    privateInputScope: () => "auth", expandedClaudeGoalNotice: "", connected: true });
  vm.runInContext(sourceSection("function renderClaudeControlNotices(") + sourceSection("function renderCompactionBanner(", "async function applyCompactionReceipt("), context);
  const root = element("div");
  context.renderClaudeControlNotices(root);
  context.renderCompactionBanner(root, "claude-fixture", { state: "unknown", receiptId: "receipt" });
  assert.equal(root.children.length, 1);
  context.thread.nativeCommands = [{ name: "compact", state: "completed", message: "压缩已停止" }];
  const stopped = element("div");
  context.renderClaudeControlNotices(stopped);
  assert.equal(stopped.children.length, 0, "终态不能长期残留输入区");
  context.thread.goalNotice = "Goal still active · the goal check could not complete";
  const notice = element("div");
  context.renderClaudeControlNotices(notice);
  const details = notice.children[0];
  assert.match(details.children[0].text, /^目标评估暂未完成/);
  assert.equal(details.children[1].text, context.thread.goalNotice);
  details.open = true; details.ontoggle();
  const redrawn = element("div");
  context.renderClaudeControlNotices(redrawn);
  assert.equal(redrawn.children[0].open, true);
});


test("Claude 模型和等级变化沿用 Codex 变更行，纯等级调整不显示假模型切换", () => {
  const render = compactionRenderer();
  const effort = render({ id: "effort", type: "modelChanged", source: "claude",
    fromModel: "claude-opus-5-5", toModel: "claude-opus-5-5", fromEffort: "max", toEffort: "xhigh" });
  assert.match(effort.className, /transcript-event.*model-change/);
  assert.match(effort.textContent, /思考深度已从 Max 更改为 极高/);
  assert.doesNotMatch(effort.textContent, /模型已从|command-name|local-command-stdout/);
  assert.match(effort.attributes["aria-label"], /原生实际请求确认/);
  const partial = render({ id: "partial", type: "modelChanged", source: "claude",
    fromModel: null, toModel: "model-b", fromEffort: "high", toEffort: "max" });
  assert.match(partial.textContent, /思考深度已从 高 更改为 Max/);
  assert.doesNotMatch(partial.textContent, /模型已从|未知模型/, "缺失旧型号不能猜造型号切换");
  const both = render({ id: "both", type: "modelChanged", source: "claude",
    fromModel: "model-a", toModel: "model-b", fromEffort: "high", toEffort: "max" });
  assert.match(both.textContent, /模型已从 model-a 更改为 model-b，思考深度从 高 更改为 Max/);
  const codex = render({ id: "codex", type: "modelChanged", fromModel: "model-a", toModel: "model-b" });
  assert.equal(codex.textContent, "模型已从 model-a 更改为 model-b");
  assert.match(codex.attributes["aria-label"], /模型切换可能触发上下文压缩/);
});


test("Claude 首次生效提示位于对应问题前，中途变更保持原生请求位置且重绘不重复", () => {
  const context = { transcriptEvents: new Map(), itemVersions: new Map() };
  vm.createContext(context);
  context.nativeConnectionVersion ??= 1;
  vm.runInContext([
    (sourceSection("const transcriptEventTypes =", "const threadInlineErrors =") + "\n" + sourceSection("function replaceTranscriptEvents(", "function mergeRe")),
    (sourceSection("function completedIt") + "\n" + sourceSection("function mergeRe")),
  ].join("\n"), context);
  const input = { id: "input", type: "userMessage" }, first = { id: "first", type: "agentMessage" },
    second = { id: "second", type: "agentMessage" };
  const initial = { id: "initial-change", type: "modelChanged", source: "claude", beforeItemId: "input" };
  const inline = { id: "inline-change", type: "modelChanged", source: "claude",
    remoteInlineEvent: true, beforeItemId: "second" };
  let turn = { id: "turn", status: "completed", items: [input, initial, first, inline, second] };
  for (let index = 0; index < 3; index++) turn = context.enrichTurnTranscriptEvents(turn);
  assert.deepEqual([...turn.items.map(item => item.id)], ["initial-change", "input", "first", "inline-change", "second"]);
  assert.equal(turn.items.filter(item => item.type === "modelChanged").length, 2);
});


test("Claude 压缩只按原生锚点定位，手动完成与后续没有用户输入均不能推断轮次末尾", () => {
  const context = { transcriptEvents: new Map(), itemVersions: new Map() };
  vm.createContext(context);
  context.nativeConnectionVersion ??= 1;
  vm.runInContext([
    (sourceSection("const transcriptEventTypes =", "const threadInlineErrors =") + "\n" + sourceSection("function replaceTranscriptEvents(", "function mergeRe")),
    (sourceSection("function completedIt") + "\n" + sourceSection("function mergeRe")),
  ].join("\n"), context);
  const input = { id: "input", type: "userMessage" };
  const reply = { id: "reply", type: "agentMessage", text: "已完成回复" };
  const manual = { id: "manual", type: "contextCompaction", backend: "claude", source: "manual",
    status: "completed", completed: true, remoteCompactionLifecycle: true };
  assert.equal(context.completedItem(manual), true);
  const anchored = { ...manual, compactionAnchor: { afterItemId: "reply", afterTurn: true } };
  const moved = context.enrichTurnTranscriptEvents({ id: "after-reply", items: [input, anchored, reply] });
  assert.deepEqual([...moved.items.map(item => item.id)], ["input", "reply", "manual"]);
  for (const source of ["manual", "automatic"]) {
    const before = context.enrichTurnTranscriptEvents({ id: "before-reply",
      items: [input, { ...manual, source }, reply], status: "completed" });
    assert.deepEqual([...before.items.map(item => item.id)], ["input", "manual", "reply"]);
    const missing = context.enrichTurnTranscriptEvents({ ...before, items: [input,
      { ...manual, source, compactionAnchor: { afterItemId: "missing", afterTurn: true } }, reply] });
    assert.deepEqual([...missing.items.map(item => item.id)], ["input", "manual", "reply"]);
  }
  const started = { ...manual, status: "inProgress", completed: false,
    compactionAnchor: { afterItemId: "input", afterTurn: false } };
  const ended = context.mergeItemProjection(started, anchored);
  assert.equal(ended.status, "completed");
  assert.deepEqual(ended.compactionAnchor, started.compactionAnchor);
  const late = context.mergeItemProjection(ended, { ...anchored, status: "inProgress", completed: false });
  assert.equal(late.status, "completed");
  const restored = context.enrichTurnTranscriptEvents({ id: "restored", items: [input, reply, late] });
  assert.deepEqual([...restored.items.map(item => item.id)], ["input", "manual", "reply"]);
  const sibling = { ...anchored, id: "second" };
  const chained = { ...anchored, id: "third", compactionAnchor: { afterItemId: "second", afterTurn: true } };
  let multiple = { id: "many", items: [input, anchored, sibling, chained, reply] };
  for (let i = 0; i < 3; i++) {
    multiple = context.enrichTurnTranscriptEvents(multiple);
    assert.deepEqual([...multiple.items.map(item => item.id)], ["input", "reply", "manual", "second", "third"]);
  }
  const codex = context.enrichTurnTranscriptEvents({ id: "codex", items: [input, { ...manual, backend: "codex" }, reply] });
  assert.deepEqual([...codex.items.map(item => item.id)], ["input", "reply", "manual"], "其他实例既有定位不变");
});


test("压缩历史仅有时间字段时，切回会话即可显示进行中或已完成", () => {
  const render = compactionRenderer();
  // 真实服务历史没有 completed 字段，不能依赖下一次实时事件才补全显示状态。
  const item = { type: "contextCompaction", id: "compact", startedAtMs: 1794147063807 };
  assert.match(render(item).textContent, /正在压缩上下文/);
  assert.match(render({ ...item, completedAtMs: 1794147151527 }).textContent, /上下文已压缩/);
  assert.doesNotMatch(render({ ...item, completedAtMs: 1794147151527 }).textContent, /正在压缩|状态已更新/);
});


test("AGY 自动压缩按原生锚点渲染一次，摘要输出不能冒充压缩后的上下文", () => {
  const context = { transcriptEvents: new Map(), itemVersions: new Map(), messageImageMediaReads: new WeakMap() };
  vm.createContext(context);
  vm.runInContext([(sourceSection("const transcriptEventTypes =", "const threadInlineErrors =") + "\n" + sourceSection("function replaceTranscriptEvents(", "function mergeRe")),
    sourceSection("function completedIt"), sourceSection("function mergeRe")].join("\n"), context);
  const input = { id:"input", type:"userMessage" }, reply = { id:"reply", type:"agentMessage" };
  const event = { type:"contextCompaction", backend:"antigravity", source:"automatic", status:"completed",
    completed:true, id:"agy-local-compact-7", nativeCheckpointStep:7, beforeItemId:"reply",
    recordedAtMs:1795662785000, summaryInputTokens:515517, summaryOutputTokens:6665 };
  const old = { id:event.id, type:"contextCompaction", source:"manual", completed:true, postTokens:6665 };
  context.mergeTranscriptEvents([{turnId:"t",item:event}, {turnId:"t",item:old}]);
  let turn = { id:"t", items:[input, reply, old] };
  for (let i=0; i<2; i++) turn=context.enrichTurnTranscriptEvents(turn);
  assert.deepEqual(Array.from(turn.items,i=>i.id),["input",event.id,"reply"]);
  const node = compactionRenderer()(turn.items[1]);
  assert.equal(node.textContent,"上下文已自动压缩");
  assert.match(node.attributes["aria-label"], /记录时间：\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}\n摘要输入：515\.5k\n摘要输出：6\.7k/);
  assert.doesNotMatch(node.attributes["aria-label"],/压缩后：|缩减：|用时：/);
});


test("压缩失败、中断和未知历史不能显示为成功完成", () => {
  const render = compactionRenderer(), item = { type: "contextCompaction", id: "compact" };
  assert.match(render({ ...item, status: "failed", completedAtMs: 100 }).textContent, /失败/);
  for (const status of ["interrupted", "cancelled", "canceled"]) {
    assert.match(render({ ...item, status, completedAtMs: 100 }).textContent, /中断/);
  }
  assert.match(render(item).textContent, /状态已更新/);
});


test("切回会话的迟到快照不能抹掉压缩完成事件或把它恢复为进行中", () => {
  const context = { transcriptEvents: new Map(), turns: new Map(), itemVersions: new Map() };
  vm.createContext(context);
  context.nativeConnectionVersion ??= 1;
  vm.runInContext([
    (sourceSection("const transcriptEventTypes =", "const threadInlineErrors =") + "\n" + sourceSection("function replaceTranscriptEvents(", "function mergeRe")),
    (sourceSection("function completedIt") + "\n" + sourceSection("function mergeRe")),
  ].join("\n"), context);
  const completed = { turnId: "compact-turn", item: {
    type: "contextCompaction", id: "compact", completed: true, completedAtMs: 2000, compactionModel: "actual-compact-model",
  } };
  context.mergeTranscriptEvents([completed]);
  context.itemVersions.set("compact-turn:compact", 2);
  context.replaceTranscriptEvents([], 1);
  assert.equal(context.transcriptEvents.size, 1);
  context.mergeTranscriptEvents([{ ...completed, item: { ...completed.item, completed: false, completedAtMs: undefined } }]);
  const restored = context.enrichTurnTranscriptEvents({ id: "compact-turn", items: [] });
  assert.equal(restored.items.length, 1);
  assert.equal(restored.items[0].completed, true);
  assert.match(compactionRenderer()(restored.items[0]).textContent, /上下文已压缩/);
  context.mergeTranscriptEvents([{ ...completed, item: { ...completed.item, compactionModel: null } }]);
  assert.equal(context.enrichTurnTranscriptEvents({ id: "compact-turn", items: [] }).items[0].compactionModel,
    "actual-compact-model", "同一压缩的旧历史空字段不能抹去已确认型号");
  // 新选择用另一会话的快照时仍必须隔离，不能把上一会话的事件带过去。
  context.replaceTranscriptEvents([]);
  assert.equal(context.transcriptEvents.size, 0);
  const interrupted = context.enrichTurnTranscriptEvents({ id: "stopped", status: "interrupted",
    items: [{ type: "contextCompaction", id: "unfinished", startedAtMs: 1000 }] });
  assert.match(compactionRenderer()(interrupted.items[0]).textContent, /已中断/);
  const finishedBeforeInterruption = context.enrichTurnTranscriptEvents({ id: "stopped", status: "interrupted",
    items: [{ type: "contextCompaction", id: "finished", startedAtMs: 1000, completedAtMs: 2000 }] });
  assert.match(compactionRenderer()(finishedBeforeInterruption.items[0]).textContent, /上下文已压缩/);
});


test("服务历史先补回继续消息，再翻页时保留顺序且不重复首条输入", () => {
  const context = { turns: new Map(), transcriptEvents: new Map(), itemVersions: new Map(),
    turnVersions: new Map(), turnFieldVersions: new Map(), partialItems: new Set(),
    reconcileConfirmedInputOrder: () => false };
  vm.createContext(context);
  context.nativeConnectionVersion ??= 1;
  vm.runInContext([
    (sourceSection("const transcriptEventTypes =", "const threadInlineErrors =") + "\n" + sourceSection("function replaceTranscriptEvents(", "function mergeRe")),
    (sourceSection("function mergeLi") + "\n" + sourceSection("function mergeRe") + "\n" + sourceSection("function mergeHi", "async functi")),
  ].join("\n"), context);
  const items = Array.from({ length: 114 }, (_, index) => ({
    id: `item-${String(index).padStart(3, "0")}`,
    ...(index === 0 ? { type: "userMessage", content: [{ type: "text", text: "继续" }] }
      : { type: "commandExecution", command: "echo check", status: "completed" }),
  }));
  let turn = context.mergeHistoryTurn({ id: "turn", status: "completed",
    items: [{ ...items[0], remoteHistoryContext: true }, ...items.slice(74)],
    itemsPageComplete: true, itemsComplete: false, itemsNextCursor: "page-2" }, 0);
  context.turns.set(turn.id, turn);
  assert.equal(turn.items[0].content[0].text, "继续");
  assert.equal(turn.itemsCursorAnchor, "item-074");
  for (const [pageItems, next] of [[items.slice(34, 74), "page-3"], [items.slice(0, 34), null]]) {
    turn = context.mergeHistoryTurn({ id: "turn", items: pageItems,
      itemsPageComplete: true, itemsComplete: next == null, itemsNextCursor: next },
    0, { older: true, beforeId: turn.itemsCursorAnchor });
    context.turns.set(turn.id, turn);
  }
  assert.equal(turn.items.length, 114);
  assert.deepEqual(Array.from(turn.items, item => item.id), items.map(item => item.id));
  assert.equal(turn.items.filter(item => item.type === "userMessage").length, 1);
  assert.equal(turn.itemsComplete, true);
  assert.equal(turn.itemsNextCursor, null);
});


test("工具证据未知时实际渲染状态未知，不能因父轮运行或结束显示完成勾号", () => {
  const render = toolRenderer();
  for (const type of ["sleep", "reasoning", "dynamicToolCall", "commandExecution"]) {
    for (const parentRunning of [false, true]) {
      const node = render({ id: "unknown-tool", type, status: "unknown", remoteItemCompleted: false },
        null, false, parentRunning);
      const stateIcon = node.children[0]?.children[0];
      assert.match(node.textContent, /状态未知/);
      assert.doesNotMatch(node.textContent, /✓|已完成思考|已运行|进行中/);
      assert.notEqual(stateIcon?.dataset?.icon, "toolDone");
      assert.equal(stateIcon?.className.includes("is-done"), false);
      if (type !== "dynamicToolCall") {
        assert.equal(stateIcon?.dataset?.icon, "toolUnknown");
        assert.equal(stateIcon?.className.includes("is-unknown"), true);
      }
    }
  }
});


test("等待工具在真实进行中与完成两态分别渲染，不以预计时长冒充完成", () => {
  const render = toolRenderer();
  const active = render({ type: "sleep", id: "sleep", status: "inProgress",
    startedAtMs: 10, durationMs: 15000, remoteItemCompleted: false }, null, false, true);
  const activeIcon = active.children[0]?.children[0];
  assert.match(active.textContent, /进行中/);
  assert.equal(activeIcon?.dataset?.icon, "sessionActive");
  assert.equal(activeIcon?.className.includes("is-active"), true);
  assert.notEqual(activeIcon?.dataset?.icon, "toolDone");
  const completed = render({ type: "sleep", id: "sleep", status: "completed",
    startedAtMs: 10, completedAtMs: 15010, remoteItemCompleted: true }, null, false, false);
  const completedIcon = completed.children[0]?.children[0];
  assert.equal(completedIcon?.dataset?.icon, "toolDone");
  assert.equal(completedIcon?.className.includes("is-done"), true);
  assert.doesNotMatch(completed.textContent, /进行中|状态未知/);
});


test("失败与中断的工具条目不能渲染成功勾号", () => {
  const render = toolRenderer();
  for (const status of ["failed", "interrupted", "cancelled", "canceled"]) {
    const node = render({ type: "sleep", id: "sleep", status }, null, false, false);
    const stateIcon = node.children[0]?.children[0];
    assert.doesNotMatch(node.textContent, /✓/);
    assert.notEqual(stateIcon?.dataset?.icon, "toolDone");
    assert.equal(stateIcon?.dataset?.icon, status === "failed" ? "toolFailed" : "toolInterrupted");
    assert.equal(stateIcon?.className.includes(status === "failed" ? "is-failed" : "is-interrupted"), true);
    assert.match(node.textContent, status === "failed" ? /失败/ : /已中断/);
  }
});


test("Claude 内置工具按原生动作展示，工作摘要不把内置工具称为集成", () => {
  const context = nodeVm.createContext({ nativeConnectionVersion: 1, URL, skillReadInfo: () => null, reasoningPreviewText: () => "" });
  nodeVm.runInContext(sourceSection("function readableToolName(", "function reasoningPreviewText("), context);
  nodeVm.runInContext(sourceSection("function workGroupSummary("), context);
  const claude = (tool, args = {}) => ({ type: "dynamicToolCall", source: "claude", tool, arguments: args, status: "completed" });
  const shown = item => {
    const { icon, description, explore } = context.genericToolPresentation(item);
    return { icon, description, explore: explore === true };
  };
  assert.deepEqual(shown(claude("Read", { file_path: "/w/src/app.js" })), { icon: "eye", description: "读取文件 · app.js", explore: true });
  assert.deepEqual(shown(claude("Grep", { pattern: "foo  bar", path: "/w/src/" })), { icon: "search", description: "搜索 · “foo bar” · src", explore: true });
  assert.deepEqual(shown(claude("WebFetch", { url: "https://example.com/a?b=1" })), { icon: "globe", description: "读取网页 · example.com", explore: false });
  assert.deepEqual(shown(claude("TaskUpdate", { taskId: 3 })), { icon: "queue", description: "更新任务 · #3", explore: false });
  assert.deepEqual(shown(claude("Monitor", { description: "等待测试结束", command: "until ..." })), { icon: "eye", description: "监控 · 等待测试结束", explore: false });
  assert.equal(shown(claude("SendFeedback")).description, "Send Feedback");
  // 未标记来源的 Codex 动态工具保持原有展示。
  assert.equal(shown({ type: "dynamicToolCall", tool: "Read", arguments: { title: "原标题" } }).description, "原标题");

  const summary = context.workGroupSummary([
    claude("Read", { file_path: "/w/a.js" }), claude("Skill", { skill: "review" }),
    { type: "mcpToolCall", source: "claude", server: "fetch", tool: "fetch", status: "completed" },
    { type: "commandExecution", command: "ls", status: "completed", exitCode: 0 }
  ]);
  assert.equal(summary.text, "已使用 fetch 集成浏览了文件使用了工具运行了命令");
  assert.equal(summary.description, "1 条命令，3 次工具调用");
  assert.equal(context.workGroupSummary([claude("Glob", { pattern: "**/*.rs" })]).text, "浏览了文件");
});


test("Claude 终端回退菜单提示说明消息排队与回退后的执行位置", () => {
  const context = nodeVm.createContext({ nativeConnectionVersion: 1,});
  nodeVm.runInContext(sourceSection("function claudeRewindDialogText(", "function claudePlanOptionLabel("), context);
  const queued = "此时发送的消息会先排队，等终端完成或取消回退后再执行；如果终端确认回退，这些消息会接在回退点之后执行。";
  assert.deepEqual([...context.claudeRewindDialogText({ kind: "rewind", step: "select", description: "" })],
    ["终端正在选择要回退到哪条消息之前。", queued]);
  assert.deepEqual([...context.claudeRewindDialogText({ kind: "rewind", step: "confirm", description: "只回复\n  R2-OK" })],
    ["终端正在确认回退到这条消息之前：只回复 R2-OK", queued]);
  assert.equal(context.claudeRewindDialogText({ step: "confirm" })[0], "终端正在确认回退到这条消息之前：（未读到消息原文）");
});


test("Claude 自动续跑提示使用中文，recap 沿用原生前缀，未知写法保留原文", () => {
  const context = nodeVm.createContext({ nativeConnectionVersion: 1,});
  nodeVm.runInContext(sourceSection("function claudeEventText(", "function renderTranscriptEvent("), context);
  const text = item => taskNoticeText({ type: "claudeTaskNotification", source: "claude", taskId: "id", ...item });
  assert.equal(text({ kind: "command", status: "failed" }), null);
  assert.equal(text({ kind: "command", status: "completed" }), null);
  assert.deepEqual(text({ kind: "monitor", summary: "Monitor event: \"等待\"", event: "EXIT=0" }),
    { label: "监控收到事件", description: "Monitor event: \"等待\"\nEXIT=0" });
  assert.equal(text({ kind: "monitor", status: "completed", summary: "Monitor stream ended" }), null);
  assert.deepEqual(text({ kind: "schedule", summary: "只回复“定时触发成功”。", event: "Running scheduled task (Nov 14 12:27am)" }),
    { label: "定时任务已触发", description: "只回复“定时触发成功”。\nRunning scheduled task (Nov 14 12:27am)" });
  assert.equal(text({ type: "backgroundTaskContinuation", kind: "agent", status: "completed" }).label,
    "后台子代理已完成 · Claude 自动继续");
  assert.equal(text({ kind: "task", status: "killed" }), null);
  assert.equal(text({}), null);
  const backgroundLabel = value => normalizeBackgroundTasks(null, value).map(item => item.name).join("、");
  assert.equal(backgroundLabel("1 shell"), "1 个后台命令");
  assert.equal(backgroundLabel("2 shells, 1 monitor"), "2 个后台命令、1 个监控");
  assert.equal(backgroundLabel("1 local agent"), "1 个后台子代理");
  assert.equal(backgroundLabel("background"), "后台任务");
  assert.equal(backgroundLabel("3 bashes running"), "3 bashes running");
  const event = item => ({ ...context.claudeEventText(item) });
  assert.deepEqual(event({ type: "claudeLocalCommand", name: "/resume", args: "", output: "已在后台运行" }),
    { label: "终端执行了 /resume", description: "已在后台运行" });
  assert.deepEqual(event({ type: "claudeLocalCommand", name: "/context", args: "", via: "sdk", output: "## Context Usage" }),
    { label: "执行了 /context", description: "## Context Usage" }, "经 SDK 执行的命令不是在终端里执行的");
  assert.equal(event({ type: "claudeLocalCommand", name: "/usage", args: "", via: "sdk", output: null }).label, "执行了 /usage");
  assert.equal(event({ type: "claudeLocalCommand", name: "/skills", output: null }).description, "尚未收到命令输出。");
  assert.equal(event({ type: "claudeLocalCommand", name: "/skills", output: "" }).description, "命令没有输出。");
  assert.equal(event({ type: "claudeNotice", kind: "awaySummary", text: "已问候" }).label, "※ recap: 已问候");
  assert.deepEqual(event({ type: "claudeNotice", kind: "stopHook", prevented: true, reason: "测试未通过", errors: ["exit 2"] }),
    { label: "Stop Hook 阻止了继续执行", description: "测试未通过\nexit 2" });
  assert.equal(event({ type: "claudeNotice", kind: "informational", text: "x".repeat(130) }).label, `Claude 提示：${"x".repeat(120)}…`);
});


test("单项原生读取返回业务503后，主会话状态读取和单次发送仍能使用同一线路", async () => {
  const { context, calls } = transportClient(({ path, options }) => {
    if (path === "/api/read/relatedThreads")
      return jsonResponse({ ok: false, message: "侧边会话暂不可用" }, 503);
    if (path === "/api/session") return jsonResponse({ ok: true, serviceConnected: true });
    return jsonResponse({ requestId: options.headers.get("Idempotency-Key"),
      state: "completed", result: { ok: true, threadId: "owned" } });
  });
  await assert.rejects(context.api("/api/read/relatedThreads", { threadId: "owned" }),
    error => error.code === 503 && error.message === "侧边会话暂不可用");
  assert.equal((await context.api("/api/session")).serviceConnected, true);
  assert.equal((await context.api("/api/action/send", { threadId: "owned", prompt: "测试" }, "only-once")).state,
    "completed");
  assert.deepEqual(calls.map(call => call.path), ["/api/read/relatedThreads", "/api/session", "/api/action/send"]);
});


test("迟到的业务503保持中性，不能清除并发服务状态失败建立的退避", async () => {
  let replySession, replyFeature;
  const { context, calls } = transportClient(({ path, options }) => {
    if (path === "/api/session") return new Promise(resolve => { replySession = resolve; });
    if (path === "/api/read/relatedThreads") return new Promise(resolve => { replyFeature = resolve; });
    return jsonResponse({ requestId: options.headers.get("Idempotency-Key"),
      state: "completed", result: { ok: true } });
  });
  const sessionRead = context.api("/api/session").catch(error => error);
  const featureRead = context.api("/api/read/relatedThreads", { threadId: "owned" }).catch(error => error);
  replySession(jsonResponse({ ok: false, message: "服务暂不可用" }, 503));
  assert.equal((await sessionRead).code, 503);
  await assert.rejects(context.api("/api/action/send", { threadId: "owned", prompt: "测试" }, "before-feature"),
    error => error.notSubmitted === true);
  replyFeature(jsonResponse({ ok: false, message: "侧边会话暂不可用" }, 503));
  assert.equal((await featureRead).code, 503);
  await assert.rejects(context.api("/api/action/send", { threadId: "owned", prompt: "测试" }, "after-feature"),
    error => error.notSubmitted === true);
  assert.deepEqual(calls.map(call => call.path), ["/api/session", "/api/read/relatedThreads"]);
});


test("网关503、非业务JSON、429及Retry-After仍阻止冷却期内的新请求", async () => {
  for (const response of [
    () => new Response("<html>gateway unavailable</html>", { status: 503 }),
    () => jsonResponse({ message: "unknown gateway" }, 503),
    () => jsonResponse({ ok: false, message: "限流" }, 429, { "Retry-After": "60" }),
    () => jsonResponse({ ok: false, message: "稍后重试" }, 503, { "Retry-After": "30" }),
  ]) {
    const { context, calls } = transportClient(response);
    await assert.rejects(context.api("/api/read/relatedThreads", { threadId: "owned" }));
    await assert.rejects(context.api("/api/action/send", { threadId: "owned", prompt: "测试" }, "only-once"),
      error => error.notSubmitted === true);
    assert.equal(calls.length, 1, "传输退避期间不得偷偷发送");
  }
});


test("整个服务状态读取失败与破损回包仍按线路失败处理", async () => {
  for (const response of [
    () => jsonResponse({ ok: false, message: "服务已停止" }, 503),
    () => new Response("{broken", { status: 200, headers: { "Content-Type": "application/json" } }),
  ]) {
    const { context, calls } = transportClient(response);
    await assert.rejects(context.api("/api/session"));
    await assert.rejects(context.api("/api/read/thread", { threadId: "owned" }),
      error => error.notSubmitted === true);
    assert.equal(calls.length, 1);
  }
});


test("未知写回执仍保持未知并且只派发一次，不因业务错误隔离而重放", async () => {
  const { context, calls } = transportClient(() =>
    jsonResponse({ ok: false, message: "结果待确认", outcomeUnknown: true }, 503));
  await assert.rejects(context.api("/api/action/send", { threadId: "owned", prompt: "测试" }, "only-once"),
    error => error.code === 503 && error.outcomeUnknown === true);
  assert.equal(calls.length, 1);
});
