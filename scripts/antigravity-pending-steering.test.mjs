// Antigravity 运行中引导双层状态模型（pendingSteering）前端协议纯逻辑回归测试。
import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { addDualMock, ensureProtocolTsHook } from "./fixtures/logic-parity-test-helpers.mjs";
import { withHarnessMocks } from "./harness-esm-loader.mjs";
import { ensureWorkspaceTsHooks, importWorkspaceModule } from "./workspace-ts-test-loader.mjs";

ensureWorkspaceTsHooks();

const REPO_ROOT = path.resolve(import.meta.dirname, "..");
const PROTOCOL_ROOT = path.join(REPO_ROOT, "apps/elves-workspace/src/protocol");
const HARNESS_ROOT = path.join(REPO_ROOT, "assets/harness");

function createPendingSteeringMocks(stores) {
  const mocks = {};
  addDualMock(mocks, "core/state", { session: { device: { id: "dev-1" }, accessScope: "local" } });
  addDualMock(mocks, "core/pane-registry", {
    readMainSessionState: () => ({ selectedId: "antigravity-s1", turns: new Map(), claudeHistoryOrder: null }),
    getMainConversationPane: () => null,
    getSubscribedConversationPanes: () => [],
    getConversationPanesForThread: () => [],
    dispatchToSubscribedPanes: () => {},
  });
  addDualMock(mocks, "approval-state", { blockingRequestState: () => null });
  addDualMock(mocks, "session/capabilities", {
    isActiveThread: () => true,
    privateInputScope: () => "local",
    claudeThreadId: () => false,
    antigravityThreadId: id => String(id || "").startsWith("antigravity-"),
  });
  addDualMock(mocks, "messages/media-state", { messageImageMediaReads: new Map() });
  addDualMock(mocks, "queue/state", {
    queueMessageDisplayPrompt: m => m?.prompt || "",
    queueMessageQuotes: m => m?.quotes || [],
    queueMessageText: m => m?.prompt || "",
  });
  addDualMock(mocks, "conversation/live-store", {
    getLiveThreadStore: (scope, id) => stores.get(`${scope}:${id}`) || null,
    putLiveThreadStore: (scope, id, val) => {
      stores.set(`${scope}:${id}`, val);
      return val;
    },
    isLiveStoreActive: s => Boolean(s?.active),
    markLiveThreadStale: () => {},
    pruneLiveThreadStores: () => {},
    touchLiveThreadStore: () => {},
  });
  addDualMock(mocks, "conversation/session-model", {
    applySideIdleReleasedToThread: t => ({ nextThread: t, ephemeral: false }),
    applyThreadSettingsUpdate: t => ({ ...t }),
    bumpStateTouchedVersions: () => {},
    evaluateQueueSnapshot: () => ({ decision: "apply", nextVersion: null }),
    isQueueMessageUnconfirmed: () => false,
    isVersionedQueueSnapshot: () => false,
    mergeThreadMetaEvent: t => t,
    visibleQueueMessageKey: m => m?.id || "",
  });
  mocks[path.join(HARNESS_ROOT, "local-inputs.js")] = { stagedImageUrl: img => img.url || "" };
  return mocks;
}

const origWithHarnessMocks = withHarnessMocks;
function withProtocolMocks(mocks, fn) {
  ensureProtocolTsHook();
  return origWithHarnessMocks(mocks, fn, { assetRoot: PROTOCOL_ROOT });
}

function makeSteerUserItem(id, clientId, text, pendingSteering) {
  const item = { id, clientId, type: "userMessage", content: [{ type: "text", text }] };
  if (pendingSteering) item.pendingSteering = true;
  return item;
}

test("前端双层引导状态模型：live-ingest、history 合并、sent-display 与 finalMessageIndex 保持分区与单调不可逆", async () => {
  const stores = new Map();
  // 通过原生 ESM Loader 真实加载 history-state、transcript-events、sent-display、live-ingest 与 activity-state，仅 Mock 边界存储与状态
  await withProtocolMocks(createPendingSteeringMocks(stores), async loader => {
    const { ingestBackgroundThreadEvent } = await loader.importModule("conversation/live-ingest.ts");
    const { confirmSendDisplay, sentMessageDisplayFor } = await loader.importModule("queue/sent-display.ts");
    const { finalMessageIndex } = await loader.importModule("messages/activity-state.ts");

    // 1) live-ingest 维护 [...正式时间线, ...pendingSteering] 双层分区与单调转正
    const scope = "local";
    const threadId = "antigravity-s1";
    const store = {
      thread: { id: threadId, backend: "antigravity", status: { type: "active" } },
      turns: new Map([
        [
          "turn-1",
          {
            id: "turn-1",
            status: "inProgress",
            items: [
              { id: "turn-1-user", type: "userMessage", content: [{ type: "text", text: "原始问题" }] },
              { id: "agy-thought-1", type: "reasoning", status: "inProgress", content: ["正在分析"] },
            ],
          },
        ],
      ]),
      transcriptEvents: new Map(),
      partialItems: new Set(),
      touchedTurns: new Set(),
      touchedItems: new Set(),
      touchedFields: new Set(),
      active: true,
      hydrated: true,
      syncState: "live",
    };
    stores.set(`${scope}:${threadId}`, store);
    const emit = (method, params) => ingestBackgroundThreadEvent(scope, { method }, { threadId, turnId: "turn-1", ...params }, { allowSelected: true });
    const turnItems = () => store.turns.get("turn-1").items;

    // 收到待生效引导 item/updated -> 进入尾部待生效层
    emit("item/updated", { item: makeSteerUserItem("turn-1-steer-q1", "q1", "引导补充要求", true) });
    assert.deepEqual(
      turnItems().map(i => i.id),
      ["turn-1-user", "agy-thought-1", "turn-1-steer-q1"],
    );
    assert.equal(turnItems()[2].pendingSteering, true);

    // 慢步骤继续推送正文与流式 delta -> 全部插在 pendingSteering 之前
    emit("item/updated", {
      item: { id: "agy-msg-2", type: "agentMessage", status: "inProgress", text: "慢步骤第一段" },
    });
    emit("item/agentMessage/delta", { itemId: "agy-msg-3", delta: "增量新段" });
    assert.deepEqual(
      turnItems().map(i => i.id),
      ["turn-1-user", "agy-thought-1", "agy-msg-2", "agy-msg-3", "turn-1-steer-q1"],
    );

    // finalMessageIndex 在运行中跳过尾部 pendingSteering，确保慢步骤流式正文正常显示在上方
    assert.equal(finalMessageIndex(store.turns.get("turn-1"), { running: true }), 3);

    // 收到晋升事件（去掉 pendingSteering）
    emit("item/updated", { item: makeSteerUserItem("turn-1-steer-q1", "q1", "引导补充要求", false) });
    assert.equal(turnItems().at(-1).id, "turn-1-steer-q1");
    assert.equal(turnItems().at(-1).pendingSteering, undefined);

    // 迟到的旧快照仍带 pendingSteering: true -> 单调不可逆，不得退回待生效
    emit("item/updated", { item: makeSteerUserItem("turn-1-steer-q1", "q1", "引导补充要求", true) });
    assert.equal(turnItems().at(-1).pendingSteering, undefined);

    // 2) sent-display 透传 pendingSteering: true（避免 HTTP 早于 SSE 到达时气泡闪烁跳位）
    const payload = { threadId, clientUserMessageId: "q2", prompt: "第二条引导" };
    assert.equal(
      confirmSendDisplay(
        payload,
        {
          ok: true,
          threadId,
          turnId: "turn-1",
          messageId: "q2",
          deliveryState: "accepted",
          pendingSteering: true,
        },
        { steering: true },
      ),
      true,
    );
    const displayRecord = sentMessageDisplayFor({ clientId: "q2" }, threadId);
    assert.equal(displayRecord?.item?.pendingSteering, true);

    // 3) 阶段 0.6（C1/C12）：turn/completed 若仅带空 items（如 Codex 结束早于 1 秒核对）不得擅自抹掉 pendingSteering；
    //    只有后端下发包含该条的已核对 items 时才清除 pendingSteering。
    emit("item/updated", { item: makeSteerUserItem("turn-1-steer-q2", "q2", "第二条引导", true) });
    assert.equal(turnItems().at(-1).pendingSteering, true);
    emit("turn/completed", { turn: { id: "turn-1", status: "completed", items: [] } });
    assert.equal(
      turnItems().some(i => i.pendingSteering === true),
      true,
      "空 items 的 turn/completed 严禁擅自转正待生效引导",
    );
    emit("turn/completed", { turn: { id: "turn-1", status: "completed", items: [makeSteerUserItem("turn-1-steer-q2", "q2", "第二条引导", false)] } });
    assert.equal(
      turnItems().some(i => i.pendingSteering === true),
      false,
      "后端下发核对后的完整 items 后不得残留 pendingSteering",
    );

    // 4) live-ingest 统一压缩位置冻结：已闭合轮次启动冻结 afterTurn=true，活跃轮次（含 pendingSteering）启动冻结 afterTurn=false 且插在引导前
    emit("item/started", { item: { id: "cmp-after-turn-1", type: "contextCompaction" } });
    const closedCmpStart = turnItems().find(i => i.id === "cmp-after-turn-1");
    assert.equal(closedCmpStart?.compactionAnchor?.afterTurn, true, "已闭合轮次收到压缩 item/started 时须冻结 afterTurn=true");
    emit("item/completed", { item: { id: "cmp-after-turn-1", type: "contextCompaction", status: "completed" } });
    assert.equal(
      turnItems().find(i => i.id === "cmp-after-turn-1")?.compactionAnchor?.afterTurn,
      true,
      "item/completed 到达后必须保留启动瞬间冻结的 afterTurn=true",
    );

    store.turns.set("turn-2", {
      id: "turn-2",
      status: "inProgress",
      items: [
        { id: "turn-2-user", type: "userMessage", content: [{ type: "text", text: "新轮任务" }] },
        { id: "turn-2-cmd", type: "commandExecution", command: "rg foo", status: "completed" },
        makeSteerUserItem("turn-2-steer", "s-live", "优先处理 src/", true),
      ],
    });
    ingestBackgroundThreadEvent(
      scope,
      { method: "item/started" },
      { threadId, turnId: "turn-2", item: { id: "cmp-in-turn-2", type: "contextCompaction" } },
      { allowSelected: true },
    );
    const turn2Ids = store.turns.get("turn-2").items.map(i => i.id);
    assert.deepEqual(turn2Ids, ["turn-2-user", "turn-2-cmd", "cmp-in-turn-2", "turn-2-steer"], "运行中轮内压缩须插在已完成步骤后、pendingSteering 之前");
    const inTurnCmp = store.turns.get("turn-2").items.find(i => i.id === "cmp-in-turn-2");
    assert.deepEqual(inTurnCmp?.compactionAnchor, { afterItemId: "turn-2-cmd", afterTurn: false });
  });
});

// 说明：原第 2 条无头 Chromium DOM 用例依赖已删除的旧 Vanilla 视图（history-view.js / items.js / markdown.js），
// 详见 temp/protocol-migration-report.md 断言去向表。

test("阶段 0.6-4：前端放占位只留两种位置、删除推算字段、透传 sentAtMs（P1/P10）并保留三条守卫", async () => {
  const stores = new Map();
  await withProtocolMocks(createPendingSteeringMocks(stores), async loader => {
    const sentDisplay = await loader.importModule("queue/sent-display.ts");
    const viewProjectors = await importWorkspaceModule("apps/elves-workspace/src/workspace/workspaceViewProjectors.ts");
    const receiptMod = await importWorkspaceModule("apps/elves-workspace/src/stores/receiptStore.ts");

    sentDisplay.sentMessageDisplays.clear();
    const threadId = "claude-p1-p10";
    // 模拟新界面 readMainSessionState().turns 为空时，向已有历史轮次的会话发新消息/引导
    const existingTurns = [
      {
        id: "t-1",
        status: "completed",
        items: [
          { id: "u-1", type: "userMessage", content: [{ type: "text", text: "第一轮提问" }] },
          { id: "a-1", type: "agentMessage", status: "completed", text: "第一轮回复" },
        ],
      },
      {
        id: "t-2",
        status: "inProgress",
        items: [
          { id: "u-2", type: "userMessage", content: [{ type: "text", text: "第二轮提问" }] },
          { id: "c-2", type: "commandExecution", status: "inProgress", command: "sleep 3" },
        ],
      },
    ];

    // 1) P1：所属轮次不在列表里（无论无 turnId 还是新 turnId="t-3"），必须作为新的一轮放到列表最后，不再按空的 mainState.turns 算 index=0 插到顶部
    const claudeSteerPayload = { threadId, clientUserMessageId: "cid-steer-3", prompt: "【甲】引导" };
    sentDisplay.rememberSendDisplay(claudeSteerPayload);
    sentDisplay.confirmSendDisplay(
      claudeSteerPayload,
      {
        ok: true,
        threadId,
        turnId: "t-3",
        messageId: "m-3",
        deliveryState: "accepted",
        pendingSteering: true,
        sentAtMs: 1_798_300_010_000,
      },
      { steering: true },
    );
    const rec3 = sentDisplay.sentMessageDisplayFor({ clientId: "cid-steer-3" }, threadId);
    assert.equal(rec3?.item?.pendingSteering, true);
    assert.equal(rec3?.item?.sentAtMs, 1_798_300_010_000, "P10：待生效占位必须透传 sentAtMs");
    for (const removedField of ["index", "itemIndex", "previousTurnId", "nextTurnId", "nextItemId"]) {
      assert.equal(Object.hasOwn(rec3, removedField), false, `0.6-4：sentMessageDisplays 记录不得再写入推算字段 ${removedField}`);
    }
    const placedNewTurn = sentDisplay.withSentMessageDisplays(existingTurns, threadId);
    assert.deepEqual(
      placedNewTurn.map(t => t.id),
      ["t-1", "t-2", "t-3"],
      "P1：所属轮次不在列表里时必须放到列表最后，严禁插到第 0 位",
    );

    // 2) 所属轮次在列表里：待生效放这一轮最底部；首条提问放这一轮最前
    sentDisplay.sentMessageDisplays.clear();
    const codexSteer = { threadId: "codex-p1", clientUserMessageId: "cid-steer-in-t2", prompt: "同轮引导" };
    sentDisplay.confirmSendDisplay(
      codexSteer,
      { ok: true, threadId: "codex-p1", turnId: "t-2", messageId: "m-s2", deliveryState: "accepted", pendingSteering: true, sentAtMs: 1_798_300_020_000 },
      { steering: true },
    );
    const inTurnSteer = sentDisplay.withSentMessageDisplays(existingTurns, "codex-p1");
    assert.deepEqual(
      inTurnSteer[1].items.map(i => i.id),
      ["u-2", "c-2", "remote-confirmed-input:cid-steer-in-t2"],
      "所属轮次在列表里时，待生效引导必须放这一轮最底部",
    );
    assert.equal(inTurnSteer[1].items.at(-1)?.sentAtMs, 1_798_300_020_000, "P10：同轮待生效引导必须保留 sentAtMs");

    const firstPrompt = { threadId: "codex-first", clientUserMessageId: "cid-first", prompt: "首条提问" };
    sentDisplay.confirmSendDisplay(firstPrompt, {
      ok: true,
      threadId: "codex-first",
      turnId: "t-first",
      deliveryState: "accepted",
      sentAtMs: 1_798_300_005_000,
    });
    const placedFirst = sentDisplay.withSentMessageDisplays(
      [{ id: "t-first", status: "inProgress", items: [{ id: "step-1", type: "reasoning", content: ["思考中"] }] }],
      "codex-first",
    );
    assert.deepEqual(
      placedFirst[0].items.map(i => i.id),
      ["remote-confirmed-input:cid-first", "step-1"],
      "所属轮次在列表里且尚无正式提问时，首条提问必须放这一轮最前",
    );

    // 3) P10 投影：待生效引导气泡在生效前即带 createdAtMs === sentAtMs
    const receiptStore = receiptMod.createReceiptStore();
    receiptStore.getState().recordConfirmedMessage("main", {
      clientMessageId: "cid-p10",
      threadId: "codex-p10",
      turnId: "t-2",
      status: "confirmed",
      text: "带时间的待生效引导",
      sentAtMs: 1_798_300_030_000,
      pendingSteering: true,
    });
    const projectedP10 = viewProjectors.projectTurnsToTranscript(existingTurns, {
      backend: "codex",
      threadId: "codex-p10",
      threadRunning: true,
      confirmedMessages: receiptStore.getState().owners.main?.confirmedMessages,
    });
    const steerBubble = projectedP10.find(it => it.role === "user" && it.clientId === "cid-p10");
    assert.equal(steerBubble?.pendingSteering, true);
    assert.equal(steerBubble?.createdAtMs, 1_798_300_030_000, "P10：待生效引导气泡必须投影出 sentAtMs 供生效前显示时间");

    // 4) 保留三条：历史编辑后归位（裁剪保留前缀后新确认落在末尾）、AGY-010（滑出窗口不孤立补回）、迟到空快照不消失
    const editReconciled = receiptMod.reconcileConfirmedMessages(
      [{ clientMessageId: "cid-edit-new", threadId: "t-edit", status: "confirmed", text: "编辑后的新提问", sentAtMs: 1_798_300_040_000 }],
      [existingTurns[0]],
      { threadId: "t-edit" },
    );
    assert.deepEqual(
      editReconciled.turns.map(t => t.id),
      ["t-1", "remote-confirmed-turn:cid-edit-new"],
      "保留规则①：历史编辑裁剪后新确认消息必须归位到末尾",
    );
    const agy010 = receiptMod.reconcileConfirmedMessages(
      [{ clientMessageId: "cid-old", threadId: "t-agy", turnId: "t-1", status: "confirmed", nativeMatched: true, text: "旧轮提问" }],
      [existingTurns[1]],
      { threadId: "t-agy", knownTurnIds: ["t-1", "t-2"] },
    );
    assert.deepEqual(
      agy010.turns.map(t => t.id),
      ["t-2"],
      "保留规则②（AGY-010）：轮次滑出已加载历史时不单独补回提问",
    );
    const emptySnap = receiptMod.reconcileConfirmedMessages(
      [{ clientMessageId: "cid-stay", threadId: "t-stay", status: "confirmed", text: "已确认不消失" }],
      [],
      { threadId: "t-stay" },
    );
    assert.equal(emptySnap.turns.length, 1, "保留规则③：已确认显示的消息不因空快照消失");
  });
});

async function createSteeringBridgeEnv(threadId) {
  const [
    { createWorkspaceEventsBridge },
    { createThreadLiveStore },
    { createReceiptStore, MAIN_RECEIPT_OWNER_KEY },
    { createSidebarStore },
    { useSessionStore },
  ] = await Promise.all([
    importWorkspaceModule("apps/elves-workspace/src/workspace/runtime/eventsBridge.ts"),
    importWorkspaceModule("apps/elves-workspace/src/stores/threadLiveStore.ts"),
    importWorkspaceModule("apps/elves-workspace/src/stores/receiptStore.ts"),
    importWorkspaceModule("apps/elves-workspace/src/stores/sidebarStore.ts"),
    importWorkspaceModule("apps/elves-workspace/src/stores/sessionStore.ts"),
  ]);
  const live = createThreadLiveStore();
  const receipt = createReceiptStore();
  const sidebar = createSidebarStore();
  useSessionStore.setState({ selectedThreadId: threadId });
  const bridge = createWorkspaceEventsBridge({
    threadLiveStore: live,
    receiptStore: receipt,
    sidebarStore: sidebar,
    sessionStore: useSessionStore,
    getSelectedThreadId: () => threadId,
  });
  return { live, receipt, sidebar, bridge, MAIN_RECEIPT_OWNER_KEY };
}

test("阶段 0.6-4（P12 与退回排队区）：引导推送与排队消失原子同步，退回排队区清待生效正文占位并保留排队项", async () => {
  const threadId = "antigravity-p12-return";
  const { live, receipt, bridge, MAIN_RECEIPT_OWNER_KEY } = await createSteeringBridgeEnv(threadId);
  const viewProjectors = await importWorkspaceModule("apps/elves-workspace/src/workspace/workspaceViewProjectors.ts");

  // 初始：运行中轮次 + 排队区有一条待引导消息 q-ding（remoteDeliveryState 尚未变为 accepted）
  live.getState().ingestTurnsPatch(threadId, {
    mode: "replace",
    turns: [
      {
        id: "turn-1",
        status: "inProgress",
        items: [
          { id: "u-1", type: "userMessage", content: [{ type: "text", text: "【停】跑命令" }] },
          { id: "cmd-1", type: "commandExecution", status: "inProgress", command: "sleep 3" },
        ],
      },
    ],
    updatedAt: 1000,
  });
  live.getState().ingestQueueSnapshot(threadId, {
    queuedMessages: [{ id: "m-ding", clientUserMessageId: "cid-ding", prompt: "【丁】补充", remoteDeliveryState: "queued" }],
    queueEpoch: "ep-1",
    queueRevision: 1,
    authoritative: true,
    updatedAt: 1000,
  });

  // 1) P12：后端先推 item/updated(pendingSteering: true)，此时 thread/queue/changed 尚未到达（延迟 2~3 帧）
  bridge.receive({
    method: "item/updated",
    params: {
      threadId,
      turnId: "turn-1",
      item: {
        id: "steer-ding",
        type: "userMessage",
        clientId: "cid-ding",
        pendingSteering: true,
        sentAtMs: 1_798_300_050_000,
        content: [{ type: "text", text: "【丁】补充" }],
      },
    },
  });
  const sliceAfterPush = live.getState().byThreadId[threadId];
  const confirmedAfterPush = receipt.getState().owners[MAIN_RECEIPT_OWNER_KEY]?.confirmedMessages ?? [];
  const transcriptAfterPush = viewProjectors.projectTurnsToTranscript(sliceAfterPush.turns, {
    backend: "antigravity",
    threadId,
    threadRunning: true,
    confirmedMessages: confirmedAfterPush,
  });
  const queueAfterPush = viewProjectors.projectQueuedMessages(sliceAfterPush.queue.messages, {
    threadId,
    confirmedMessages: confirmedAfterPush,
  });
  assert.equal(
    transcriptAfterPush.some(it => it.role === "user" && it.text.includes("【丁】")),
    true,
    "P12：item/updated 到达后正文应立即展示待生效引导",
  );
  assert.equal(
    queueAfterPush.some(q => q.id === "m-ding"),
    false,
    "P12：即使 thread/queue/changed 晚 2~3 帧到达，排队区也必须与正文出现同步隐藏该条，0 帧重叠",
  );

  // 2) 点停止：后端核实“丁”未生效，推 thread/queue/changed 把它以 paused 退回排队区，并推 turn/completed(interrupted)
  bridge.receive({
    method: "thread/queue/changed",
    params: {
      threadId,
      queueEpoch: "ep-1",
      queueRevision: 2,
      queuedMessages: [
        {
          id: "m-ding",
          clientUserMessageId: "cid-ding",
          prompt: "【丁】补充",
          paused: true,
          pausedReason: "已停止，未生效的引导已暂停",
          remoteDeliveryState: "queued",
        },
      ],
    },
  });
  bridge.receive({
    method: "turn/completed",
    params: {
      threadId,
      turnId: "turn-1",
      turn: {
        id: "turn-1",
        status: "interrupted",
        itemsView: "summary",
        items: [],
      },
    },
  });

  const sliceAfterReturn = live.getState().byThreadId[threadId];
  const confirmedAfterReturn = receipt.getState().owners[MAIN_RECEIPT_OWNER_KEY]?.confirmedMessages ?? [];
  const transcriptAfterReturn = viewProjectors.projectTurnsToTranscript(sliceAfterReturn.turns, {
    backend: "antigravity",
    threadId,
    threadRunning: false,
    confirmedMessages: confirmedAfterReturn,
  });
  const queueAfterReturn = viewProjectors.projectQueuedMessages(sliceAfterReturn.queue.messages, {
    threadId,
    confirmedMessages: confirmedAfterReturn,
  });
  assert.equal(
    transcriptAfterReturn.some(it => it.role === "user" && it.text.includes("【丁】")),
    false,
    "退回排队区后必须清除该条已退回的 pendingSteering 正文占位，不得同时出现在正文与排队区",
  );
  assert.equal(queueAfterReturn.length, 1, "退回排队区的消息必须回到排队区");
  assert.equal(queueAfterReturn[0].paused, true);
  assert.equal(queueAfterReturn[0].pausedReason, "已停止，未生效的引导已暂停");
});

test("阶段 0.6 跨组联调：Codex 异 ID 同 clientId 原生接替不重复，且跨设备无本地回执退回排队区清正文占位", async () => {
  const threadId = "codex-cross-group";
  const { live, bridge } = await createSteeringBridgeEnv(threadId);

  live.getState().ingestThreadMeta(threadId, {
    backend: "codex",
    status: { type: "active" },
    updatedAt: 1000,
  });
  live.getState().ingestTurnsPatch(threadId, {
    mode: "replace",
    turns: [
      {
        id: "turn-c1",
        status: "inProgress",
        items: [
          { id: "u-first", type: "userMessage", content: [{ type: "text", text: "【首】执行任务" }], sentAtMs: 1_798_300_001_000 },
          { id: "cmd-1", type: "commandExecution", status: "inProgress", command: "sleep 3" },
        ],
      },
    ],
    updatedAt: 1000,
  });

  // 1) Codex 推送带 pendingSteering:true 的占位（id={turnId}-steer-{clientId}），不依赖本地 receiptStore
  bridge.receive({
    method: "item/updated",
    params: {
      threadId,
      turnId: "turn-c1",
      item: {
        id: "turn-c1-steer-cid-alpha",
        clientId: "cid-alpha",
        turnId: "turn-c1",
        type: "userMessage",
        pendingSteering: true,
        sentAtMs: 1_798_300_010_000,
        content: [{ type: "text", text: "【甲】引导内容" }],
      },
    },
  });
  // 原生 userMessage 以 CLI 生成的 UUID 到达（携带同一 clientId、无 pendingSteering、不带 sentAtMs）
  bridge.receive({
    method: "item/started",
    params: {
      threadId,
      turnId: "turn-c1",
      item: {
        id: "01a2-native-uuid-alpha",
        clientId: "cid-alpha",
        type: "userMessage",
        content: [{ type: "text", text: "【甲】引导内容" }],
      },
    },
  });

  const itemsAfterNative = live.getState().byThreadId[threadId].turns[0].items;
  const alphaItems = itemsAfterNative.filter(it => it.type === "userMessage" && it.clientId === "cid-alpha");
  assert.equal(alphaItems.length, 1, "Codex 异 ID 同 clientId 原生到达时必须原位替换待生效占位，绝不重复");
  assert.equal(alphaItems[0].id, "01a2-native-uuid-alpha", "接替后采用原生 UUID");
  assert.equal(alphaItems[0].pendingSteering, undefined, "接替后必须清除 pendingSteering");
  assert.equal(alphaItems[0].sentAtMs, 1_798_300_010_000, "原生缺 sentAtMs 时沿用交付时刻");

  // 2) 另一台设备无本地 receipt 记录时，收到第二条待生效引导，随后停止退回排队区
  bridge.receive({
    method: "item/updated",
    params: {
      threadId,
      turnId: "turn-c1",
      item: {
        id: "turn-c1-steer-cid-beta",
        clientId: "cid-beta",
        turnId: "turn-c1",
        type: "userMessage",
        pendingSteering: true,
        sentAtMs: 1_798_300_020_000,
        content: [{ type: "text", text: "【丁】待退回引导" }],
      },
    },
  });
  assert.equal(
    live.getState().byThreadId[threadId].turns[0].items.some(it => it.clientId === "cid-beta"),
    true,
  );
  bridge.receive({
    method: "thread/queue/changed",
    params: {
      threadId,
      queueEpoch: "ep-c1",
      queueRevision: 1,
      queuedMessages: [
        {
          id: "m-beta",
          clientUserMessageId: "cid-beta",
          prompt: "【丁】待退回引导",
          paused: true,
          pausedReason: "已停止，未生效的引导已暂停",
          remoteDeliveryState: "queued",
        },
      ],
    },
  });
  assert.equal(
    live.getState().byThreadId[threadId].turns[0].items.some(it => it.clientId === "cid-beta"),
    false,
    "另一台设备无本地 receiptStore 记录时，收到退回排队区的 thread/queue/changed 也必须清掉正文待生效占位",
  );
});

test("阶段 0.6 复验（C1/C2/T6）：turn/completed 先于队列退回不提前转正，普通队头退回与 outcome-unknown 均清占位，跨轮用时只用自身结束时间", async () => {
  const threadId = "codex-c1-c2-order";
  const { live, receipt, bridge } = await createSteeringBridgeEnv(threadId);
  const viewProjectors = await importWorkspaceModule("apps/elves-workspace/src/workspace/workspaceViewProjectors.ts");
  const { MAIN_RECEIPT_OWNER_KEY } = await importWorkspaceModule("apps/elves-workspace/src/stores/receiptStore.ts");

  live.getState().ingestThreadMeta(threadId, { backend: "codex", status: { type: "active" }, updatedAt: 1000 });
  live.getState().ingestTurnsPatch(threadId, {
    mode: "replace",
    turns: [
      {
        id: "turn-s1",
        status: "inProgress",
        turnStartedAtMs: 1_798_400_000_000,
        items: [{ id: "u-first", type: "userMessage", content: [{ type: "text", text: "【首】初始任务" }], sentAtMs: 1_798_400_000_000 }],
      },
    ],
  });
  bridge.receive({
    method: "item/updated",
    params: {
      threadId,
      turnId: "turn-s1",
      item: {
        id: "turn-s1-steer-cid-d",
        clientId: "cid-d",
        turnId: "turn-s1",
        type: "userMessage",
        pendingSteering: true,
        sentAtMs: 1_798_400_005_000,
        content: [{ type: "text", text: "【丁】停止瞬间未生效" }],
      },
    },
  });
  bridge.receive({
    method: "turn/completed",
    params: { threadId, turnId: "turn-s1", turn: { id: "turn-s1", status: "interrupted", itemsView: "summary", items: [] } },
  });
  const afterComplete = live.getState().byThreadId[threadId].turns[0].items.find(it => it.clientId === "cid-d");
  assert.equal(afterComplete?.pendingSteering, true, "C1：summary/空 items 的 turn/completed 严禁提前删掉 pendingSteering");
  bridge.receive({
    method: "thread/queue/changed",
    params: {
      threadId,
      queueEpoch: "ep-s1",
      queueRevision: 2,
      queuedMessages: [
        { id: "m-d", clientUserMessageId: "cid-d", prompt: "【丁】停止瞬间未生效", paused: true, pausedReason: "已暂停", remoteDeliveryState: "queued" },
      ],
    },
  });
  assert.equal(
    live.getState().byThreadId[threadId].turns[0].items.some(it => it.clientId === "cid-d"),
    false,
    "C1：1 秒后退回排队区事件到达时，必须从正文彻底清除未生效引导",
  );
  assert.equal(
    (receipt.getState().owners[MAIN_RECEIPT_OWNER_KEY]?.confirmedMessages ?? []).some(r => r.clientMessageId === "cid-d"),
    false,
    "C1：receiptStore 中对应未转正记录也必须一并清除",
  );

  live.getState().ingestThreadMeta(threadId, { backend: "codex", status: { type: "active" }, updatedAt: 2000 });
  for (const [cid, mid, rev, extra] of [
    ["cid-plain-ret", "m-plain-ret", 3, { paused: false, remoteDeliveryState: "queued" }],
    ["cid-unk-ret", "m-unk-ret", 4, { paused: false, remoteDeliveryState: "outcome-unknown", awaitingReceipt: true }],
  ]) {
    bridge.receive({
      method: "item/updated",
      params: {
        threadId,
        turnId: "turn-s1",
        item: {
          id: `turn-s1-steer-${cid}`,
          clientId: cid,
          turnId: "turn-s1",
          type: "userMessage",
          pendingSteering: true,
          sentAtMs: 1_798_400_010_000,
          content: [{ type: "text", text: cid }],
        },
      },
    });
    bridge.receive({
      method: "thread/queue/changed",
      params: {
        threadId,
        queueEpoch: "ep-s1",
        queueRevision: rev,
        queuedMessages: [{ id: mid, clientUserMessageId: cid, prompt: cid, ...extra }],
      },
    });
    assert.equal(
      live.getState().byThreadId[threadId].turns[0].items.some(it => it.clientId === cid),
      false,
      `C2：退回排队项 ${cid}（即使 paused:false 或会话已活跃）必须清除正文待生效占位`,
    );
  }

  const projected = viewProjectors.projectTurnsToTranscript(
    [
      {
        id: "turn-trunc-1",
        status: "failed",
        turnStartedAtMs: 1_798_400_000_000,
        durationMs: 6_400,
        items: [
          { id: "u1", type: "userMessage", sentAtMs: 1_798_400_000_000, content: [{ type: "text", text: "【停】" }] },
          { id: "cmd1", type: "commandExecution", status: "completed", command: "sleep 6" },
        ],
      },
      {
        id: "turn-trunc-2",
        status: "completed",
        turnStartedAtMs: 1_798_410_800_000,
        items: [
          { id: "u2", type: "userMessage", sentAtMs: 1_798_410_800_000, content: [{ type: "text", text: "三小时后再发" }] },
          { id: "a2", type: "agentMessage", text: "收到" },
        ],
      },
    ],
    { backend: "claude", threadId, threadRunning: false, nowMs: 1_798_410_850_000 },
  );
  const firstActivity = projected.find(it => it.role === "activity" && it.turnId === "turn-trunc-1");
  assert.equal(firstActivity?.activityDurationMs, 6_400, "T6：跨轮失败/停止轮必须使用自身 durationMs（6.4s），绝不得借用 3 小时后下一轮用户消息的 sentAtMs");

  // AGY 拆轮原子落位：首条 turn/completed 携带 splitTurns 时，单次 receive 即同时落位全部拆出轮次，0 帧丢失中间过程与回答
  bridge.receive({
    method: "turn/completed",
    params: {
      threadId,
      turnId: "turn-s1",
      turn: {
        id: "turn-s1",
        status: "completed",
        items: [{ id: "u-first", type: "userMessage", content: [{ type: "text", text: "【首】" }] }],
      },
      splitTurns: [
        {
          id: "turn-s1",
          status: "completed",
          items: [
            { id: "u-first", type: "userMessage", content: [{ type: "text", text: "【首】" }] },
            { id: "c1", type: "commandExecution", status: "completed", command: "step-01" },
          ],
        },
        {
          id: "turn-s1-steer-turn-a",
          status: "completed",
          items: [
            { id: "u-a", type: "userMessage", content: [{ type: "text", text: "【甲】" }] },
            { id: "c2", type: "commandExecution", status: "completed", command: "step-02" },
            { id: "a1", type: "agentMessage", text: "甲收到" },
          ],
        },
      ],
    },
  });
  const afterSplit = live.getState().byThreadId[threadId].turns;
  assert.equal(afterSplit.length, 2, "AGY 拆轮首条 turn/completed 必须一次原子落位全部拆出轮次");
  assert.equal(
    afterSplit[1].items.some(it => it.id === "c2") && afterSplit[1].items.some(it => it.text === "甲收到"),
    true,
    "拆轮后首帧即须完整保留中间过程与最终回答，0 帧闪失",
  );
});

test("阶段 0.6 返工 T16：增量按 UTF-16 textOffset 精确衔接与去重、缺口触发补读不硬拼、刷新后首条 delta 不倒退重播", async () => {
  const threadId = "codex-t16-offset";
  const { createWorkspaceEventsBridge } = await importWorkspaceModule("apps/elves-workspace/src/workspace/runtime/eventsBridge.ts");
  const { createThreadLiveStore } = await importWorkspaceModule("apps/elves-workspace/src/stores/threadLiveStore.ts");
  const { createReceiptStore } = await importWorkspaceModule("apps/elves-workspace/src/stores/receiptStore.ts");
  const { createSidebarStore } = await importWorkspaceModule("apps/elves-workspace/src/stores/sidebarStore.ts");
  const { createStreamPacerExternalStore } = await importWorkspaceModule("apps/elves-workspace/src/stores/streamPacerStore.ts");
  const { mergeHistoryItemsWithLive } = await importWorkspaceModule("apps/elves-workspace/src/workspace/runtime/conversationController.ts");
  const { registerStreamPacerListener, unregisterStreamPacerListener, clearStreamPacer } = await importWorkspaceModule(
    "apps/elves-workspace/src/protocol/conversation/stream-pacer.ts",
  );
  const live = createThreadLiveStore();
  const receipt = createReceiptStore();
  const sidebar = createSidebarStore();
  const pacerStore = createStreamPacerExternalStore();
  const resyncEvents = [];
  let fakeNow = 10_000;
  const bridge = createWorkspaceEventsBridge({
    threadLiveStore: live,
    receiptStore: receipt,
    sidebarStore: sidebar,
    streamPacerStore: pacerStore,
    now: () => fakeNow,
    getSelectedThreadId: () => threadId,
    onMainPaneEvent: (_tid, ev) => {
      if (ev?.method === "remote/deltaGapResync") resyncEvents.push(ev);
    },
  });

  // 1) 刷新刚打开尚无历史（curLen=0），若先收到 textOffset > 0 的 delta，绝不硬拼残缺后半段，
  // 应标 stale、暂存增量，并每次向会话控制器派发 remote/deltaGapResync（合并与 1.5s 冷却由 conversationController 负责）。
  bridge.receive({
    method: "item/agentMessage/delta",
    params: { threadId, turnId: "t1", itemId: "a1", delta: "乙013：后续段落", textOffset: 24 },
  });
  assert.equal(live.getState().byThreadId[threadId]?.turns?.length ?? 0, 0, "缺口 delta 不得凭空建出缺少前缀的残缺正文");
  assert.equal(live.getState().byThreadId[threadId]?.syncState, "stale", "缺口触发后必须标 stale");
  assert.equal(resyncEvents.length, 1, "首次缺口必须派发 remote/deltaGapResync");
  fakeNow += 200;
  bridge.receive({
    method: "item/agentMessage/delta",
    params: { threadId, turnId: "t1", itemId: "a1", delta: "乙014：再续", textOffset: 33 },
  });
  assert.equal(resyncEvents.length, 2, "1-A：事件桥每次缺口都应派发 remote/deltaGapResync，由会话控制器合并");
  fakeNow += 2_000;
  bridge.receive({
    method: "item/agentMessage/delta",
    params: { threadId, turnId: "t1", itemId: "a1", delta: "乙015：冷却后再续", textOffset: 40 },
  });
  assert.equal(resyncEvents.length, 3, "1-A：后续缺口继续派发 remote/deltaGapResync 供控制器裁决补读");

  // 2) 历史快照回来（含 emoji 测试 UTF-16 长度），syncState 恢复 live；迟到空 item/started 不得清空正文
  const seedText = "乙001：你好🎉\n乙002：继续";
  live.getState().ingestTurnsPatch(threadId, {
    mode: "replace",
    syncState: "live",
    turns: [{ id: "t1", status: "inProgress", items: [{ id: "a1", type: "agentMessage", status: "inProgress", text: seedText }] }],
    updatedAt: 1000,
  });
  bridge.receive({
    method: "item/started",
    params: { threadId, turnId: "t1", item: { id: "a1", type: "agentMessage", status: "inProgress", text: "" } },
  });
  assert.equal(live.getState().byThreadId[threadId].turns[0].items[0].text, seedText, "迟到空 item/started 不得清空已读出的历史正文");

  // 3) 重复与部分重叠 delta 按 UTF-16 textOffset 精准去重，不重复拼接；且绑定 pacer 时 seedIfNew 锚定前缀不倒退重播
  const pacerKey = `${threadId}:a1`;
  clearStreamPacer(`${threadId}:`);
  registerStreamPacerListener("t16-offset-test", () => {});
  try {
    // 完全被历史覆盖（0..4 <= seedText.length）-> 幂等忽略
    bridge.receive({
      method: "item/agentMessage/delta",
      params: { threadId, turnId: "t1", itemId: "a1", delta: "乙001", textOffset: 0 },
    });
    assert.equal(live.getState().byThreadId[threadId].turns[0].items[0].text, seedText, "已覆盖的 delta 必须忽略不重复");

    // 部分重叠（末尾 2 字“继续”+ 新字“\n乙003：”）
    bridge.receive({
      method: "item/agentMessage/delta",
      params: { threadId, turnId: "t1", itemId: "a1", delta: "继续\n乙003：", textOffset: seedText.length - 2 },
    });
    assert.equal(live.getState().byThreadId[threadId].turns[0].items[0].text, `${seedText}\n乙003：`, "部分重叠 delta 只能拼接未覆盖后缀");
    const pacedSnap = pacerStore.getDisplayedLengthSnapshot(pacerKey);
    assert.ok(
      pacedSnap.displayedLength === -1 || pacedSnap.displayedLength >= seedText.length,
      `刷新后首条 delta 不得把已展示长度(${seedText.length})倒退重播，实际 displayedLength=${pacedSnap.displayedLength}`,
    );

    // 精确衔接
    const curLen = live.getState().byThreadId[threadId].turns[0].items[0].text.length;
    bridge.receive({
      method: "item/agentMessage/delta",
      params: { threadId, turnId: "t1", itemId: "a1", delta: "结尾。", textOffset: curLen },
    });
    assert.equal(live.getState().byThreadId[threadId].turns[0].items[0].text, `${seedText}\n乙003：结尾。`, "offset === curLen 精确衔接");

    // 4) 历史补读返回更长正文时，即使本地处于 keepLiveNewer，也不得用较短本地正文盖掉更长的服务端补读快照
    const mergedTurn = mergeHistoryItemsWithLive(
      { id: "t1", status: "inProgress", items: [{ id: "a1", type: "agentMessage", status: "inProgress", text: "乙001：短" }] },
      { id: "t1", status: "inProgress", items: [{ id: "a1", type: "agentMessage", status: "inProgress", text: "乙001：短\n乙002：补全内容" }] },
      new Set(["t1:a1"]),
    );
    assert.equal(mergedTurn.items[0].text, "乙001：短\n乙002：补全内容", "补读历史返回更长进行中正文时必须采纳服务端更长版本");
  } finally {
    unregisterStreamPacerListener("t16-offset-test");
    clearStreamPacer(`${threadId}:`);
  }
});

async function createStage1AHarness({ threadId, tag, getNow, requestJson, setTimer, clearTimer }) {
  const { createWorkspaceEventsBridge } = await importWorkspaceModule("apps/elves-workspace/src/workspace/runtime/eventsBridge.ts");
  const { createConversationController } = await importWorkspaceModule("apps/elves-workspace/src/workspace/runtime/conversationController.ts");
  const { createThreadLiveStore } = await importWorkspaceModule("apps/elves-workspace/src/stores/threadLiveStore.ts");
  const { createReceiptStore } = await importWorkspaceModule("apps/elves-workspace/src/stores/receiptStore.ts");
  const { createSidebarStore } = await importWorkspaceModule("apps/elves-workspace/src/stores/sidebarStore.ts");
  const { createStreamPacerExternalStore } = await importWorkspaceModule("apps/elves-workspace/src/stores/streamPacerStore.ts");
  const { useSessionStore } = await importWorkspaceModule("apps/elves-workspace/src/stores/sessionStore.ts");

  const live = createThreadLiveStore();
  const receipt = createReceiptStore();
  const sidebar = createSidebarStore();
  const pacerStore = createStreamPacerExternalStore();
  let controller = null;
  const bridge = createWorkspaceEventsBridge({
    threadLiveStore: live,
    receiptStore: receipt,
    sidebarStore: sidebar,
    streamPacerStore: pacerStore,
    now: getNow,
    getSelectedThreadId: () => threadId,
    onMainPaneEvent: (_tid, ev) => {
      void controller?.handlePaneEvent(ev);
    },
  });
  controller = createConversationController({
    transport: { requestJson, getAuthScope: () => `scope-${tag}`, randomId: () => `req-${tag}`, now: getNow },
    threadLiveStore: live,
    receiptStore: receipt,
    sidebarStore: sidebar,
    sessionStore: useSessionStore,
    paneKind: "main",
    paneId: `main-${tag}`,
    initialThreadId: threadId,
    ...(setTimer ? { setTimer, clearTimer } : {}),
    onHistoryCommitted: tid => bridge.replayHeldDeltas(tid),
  });
  return {
    live,
    bridge,
    controller,
    dispose() {
      controller.dispose();
      bridge.stop();
    },
  };
}

async function createStage1CFrameEnv({ threadId, onMainPaneEvent }) {
  const { createWorkspaceEventsBridge } = await importWorkspaceModule("apps/elves-workspace/src/workspace/runtime/eventsBridge.ts");
  const { createThreadLiveStore } = await importWorkspaceModule("apps/elves-workspace/src/stores/threadLiveStore.ts");
  const { createReceiptStore } = await importWorkspaceModule("apps/elves-workspace/src/stores/receiptStore.ts");
  const { createSidebarStore } = await importWorkspaceModule("apps/elves-workspace/src/stores/sidebarStore.ts");
  const { createStreamPacerExternalStore } = await importWorkspaceModule("apps/elves-workspace/src/stores/streamPacerStore.ts");

  const prevRaf = globalThis.requestAnimationFrame;
  const prevCancelRaf = globalThis.cancelAnimationFrame;
  const prevSetTimeout = globalThis.setTimeout;
  const prevClearTimeout = globalThis.clearTimeout;
  const prevDoc = globalThis.document;
  let timerCalls = 0;
  const pendingTimers = new Map();
  globalThis.requestAnimationFrame = () => 1;
  globalThis.cancelAnimationFrame = () => {};
  globalThis.setTimeout = (cb, ms) => {
    timerCalls += 1;
    const id = timerCalls;
    pendingTimers.set(id, { cb, ms });
    return id;
  };
  globalThis.clearTimeout = id => {
    pendingTimers.delete(id);
  };
  const docListeners = new Map();
  const fakeDoc = {
    hidden: false,
    addEventListener(type, fn) {
      if (!docListeners.has(type)) docListeners.set(type, new Set());
      docListeners.get(type).add(fn);
    },
    removeEventListener(type, fn) {
      docListeners.get(type)?.delete(fn);
    },
    dispatchVisibility() {
      for (const fn of [...(docListeners.get("visibilitychange") ?? [])]) fn({ type: "visibilitychange" });
    },
  };
  globalThis.document = fakeDoc;

  const live = createThreadLiveStore();
  const bridge = createWorkspaceEventsBridge({
    threadLiveStore: live,
    receiptStore: createReceiptStore(),
    sidebarStore: createSidebarStore(),
    streamPacerStore: createStreamPacerExternalStore(),
    getSelectedThreadId: () => threadId,
    ...(onMainPaneEvent ? { onMainPaneEvent } : {}),
  });
  return {
    live,
    bridge,
    fakeDoc,
    pendingTimers,
    getTimerCalls: () => timerCalls,
    flushPendingTimers() {
      for (const [id, entry] of [...pendingTimers.entries()]) {
        pendingTimers.delete(id);
        entry.cb();
      }
    },
    dispose() {
      bridge.stop();
      globalThis.requestAnimationFrame = prevRaf;
      globalThis.cancelAnimationFrame = prevCancelRaf;
      globalThis.setTimeout = prevSetTimeout;
      globalThis.clearTimeout = prevClearTimeout;
      globalThis.document = prevDoc;
    },
  };
}

test("阶段 1-A ①：接不上的增量先存着，历史写进来以后按 textOffset 精确接上一字不差", async () => {
  const threadId = "codex-1a-hold-replay";
  let historyCalls = 0;
  const env = await createStage1AHarness({
    threadId,
    tag: "1a-1",
    getNow: () => 20_000,
    requestJson: async reqPath => {
      if (reqPath === "/api/read/thread") return { thread: { id: threadId, backend: "codex", status: { type: "active" } } };
      if (reqPath === "/api/read/history") {
        historyCalls += 1;
        return {
          data: [{ id: "t1", status: "inProgress", items: [{ id: "a1", type: "agentMessage", status: "inProgress", text: "0123456789第二" }] }],
          totalTurns: 1,
          olderCursor: null,
        };
      }
      return {};
    },
  });
  try {
    // 历史未到前先收到 4 条增量：覆盖旧段、部分重叠、连续衔接
    env.bridge.receive({ method: "item/agentMessage/delta", params: { threadId, turnId: "t1", itemId: "a1", delta: "89", textOffset: 8 } });
    env.bridge.receive({ method: "item/agentMessage/delta", params: { threadId, turnId: "t1", itemId: "a1", delta: "第二段，", textOffset: 10 } });
    env.bridge.receive({ method: "item/agentMessage/delta", params: { threadId, turnId: "t1", itemId: "a1", delta: "第三段，", textOffset: 14 } });
    env.bridge.receive({ method: "item/agentMessage/delta", params: { threadId, turnId: "t1", itemId: "a1", delta: "第四段。", textOffset: 18 } });

    await new Promise(resolve => setTimeout(resolve, 20));
    const finalText = env.live.getState().byThreadId[threadId]?.turns?.[0]?.items?.[0]?.text ?? "";
    assert.equal(finalText, "0123456789第二段，第三段，第四段。", "历史写入后必须把暂存增量按 textOffset 逐条接上一字不差");
    assert.equal(historyCalls, 1, "单次历史补读后已完整衔接，不得多余补读");
  } finally {
    env.dispose();
  }
});

test("阶段 1-A ②：首次历史仍不够长时保留剩余增量，1.5 秒后再读一次补齐", async () => {
  const threadId = "codex-1a-still-short";
  let fakeNow = 30_000;
  let nextTimerId = 1;
  const timers = new Map();
  const setTimer = (cb, ms) => {
    const id = nextTimerId++;
    timers.set(id, { cb, at: fakeNow + Math.max(0, ms || 0) });
    return id;
  };
  const clearTimer = id => {
    timers.delete(id);
  };
  const flushTimers = async advanceMs => {
    fakeNow += advanceMs;
    while (true) {
      const due = [...timers.entries()].filter(([, t]) => t.at <= fakeNow).sort((a, b) => a[1].at - b[1].at);
      if (!due.length) break;
      const [id, entry] = due[0];
      timers.delete(id);
      entry.cb();
      await Promise.resolve();
      await Promise.resolve();
    }
  };
  const historyCallTimes = [];
  const env = await createStage1AHarness({
    threadId,
    tag: "1a-2",
    getNow: () => fakeNow,
    setTimer,
    clearTimer,
    requestJson: async reqPath => {
      if (reqPath === "/api/read/thread") return { thread: { id: threadId, backend: "codex", status: { type: "active" } } };
      if (reqPath === "/api/read/history") {
        historyCallTimes.push(fakeNow);
        const text = historyCallTimes.length === 1 ? "0123456789" : "0123456789abcdefghij";
        return {
          data: [{ id: "t1", status: "inProgress", items: [{ id: "a1", type: "agentMessage", status: "inProgress", text }] }],
          totalTurns: 1,
          olderCursor: null,
        };
      }
      return {};
    },
  });
  try {
    env.bridge.receive({ method: "item/agentMessage/delta", params: { threadId, turnId: "t1", itemId: "a1", delta: "后续补齐", textOffset: 20 } });
    // 等第 1 次读历史完成并执行 0ms 复查定时器
    await new Promise(resolve => setTimeout(resolve, 10));
    await flushTimers(0);
    assert.equal(historyCallTimes.length, 1, "首次读历史完成后，1.5 秒冷却内不得立刻发起第二次缺口补读");
    assert.equal(env.live.getState().byThreadId[threadId]?.turns?.[0]?.items?.[0]?.text, "0123456789");

    // 推进 1.5 秒触发冷却到期后的第二次补读
    await flushTimers(1500);
    await new Promise(resolve => setTimeout(resolve, 10));
    await flushTimers(0);
    assert.equal(historyCallTimes.length, 2, "历史仍不够长时必须在冷却后自动再读一次");
    assert.ok(historyCallTimes[1] - historyCallTimes[0] >= 1500, "两次缺口补读间隔必须至少 1.5 秒");
    assert.equal(
      env.live.getState().byThreadId[threadId]?.turns?.[0]?.items?.[0]?.text,
      "0123456789abcdefghij后续补齐",
      "第二次读历史补齐前缀后，暂存增量必须完整接上",
    );
  } finally {
    env.dispose();
  }
});

test("阶段 1-A ③：正在读历史时来了 3 个缺口，只读一次且绝不打断在途请求", async () => {
  const threadId = "codex-1a-inflight-coalesce";
  let historyCalls = 0;
  let firstHistorySignal = null;
  let releaseHistory = null;
  const historyGate = new Promise(resolve => {
    releaseHistory = resolve;
  });
  const env = await createStage1AHarness({
    threadId,
    tag: "1a-3",
    getNow: () => 40_000,
    requestJson: async (reqPath, _body, opts) => {
      if (reqPath === "/api/read/thread") return { thread: { id: threadId, backend: "codex", status: { type: "active" } } };
      if (reqPath === "/api/read/history") {
        historyCalls += 1;
        if (historyCalls === 1) firstHistorySignal = opts?.signal ?? null;
        await historyGate;
        return {
          data: [{ id: "t1", status: "inProgress", items: [{ id: "a1", type: "agentMessage", status: "inProgress", text: "0123456789" }] }],
          totalTurns: 1,
          olderCursor: null,
        };
      }
      return {};
    },
  });
  try {
    // 启动一次在途读历史（模拟刷新首屏读取慢返回）
    const inflight = env.controller.reloadThread(threadId);
    await new Promise(resolve => setTimeout(resolve, 10));
    assert.equal(historyCalls, 1, "初始 reloadThread 必须发出第 1 次读历史");
    assert.equal(firstHistorySignal?.aborted, false, "第 1 次读历史尚未被打断");

    // 读历史在途期间连续到达 3 条缺口增量
    env.bridge.receive({ method: "item/agentMessage/delta", params: { threadId, turnId: "t1", itemId: "a1", delta: "甲乙", textOffset: 10 } });
    env.bridge.receive({ method: "item/agentMessage/delta", params: { threadId, turnId: "t1", itemId: "a1", delta: "丙丁", textOffset: 12 } });
    env.bridge.receive({ method: "item/agentMessage/delta", params: { threadId, turnId: "t1", itemId: "a1", delta: "戊己", textOffset: 14 } });

    assert.equal(historyCalls, 1, "正在读历史时来了 3 个缺口，绝不得另发新请求");
    assert.equal(firstHistorySignal?.aborted, false, "正在读历史时来了 3 个缺口，绝不得打断在途请求");

    releaseHistory();
    await inflight;
    await new Promise(resolve => setTimeout(resolve, 10));
    assert.equal(historyCalls, 1, "在途读历史落地并接上全部 3 条增量后，总读取次数仍为 1");
    assert.equal(
      env.live.getState().byThreadId[threadId]?.turns?.[0]?.items?.[0]?.text,
      "0123456789甲乙丙丁戊己",
      "在途期间暂存的 3 条缺口增量必须一字不差接上",
    );
  } finally {
    env.dispose();
  }
});

test("阶段 1-C ①（F1-4 更新）：100ms 窗内 3 条正文增量夹 1 条别的事件，按 100ms 合并且最后正文一字不差、先后不变", async () => {
  const threadId = "codex-1c-frame-merge";
  const dispatchedOrder = [];
  const env = await createStage1CFrameEnv({
    threadId,
    onMainPaneEvent: (_tid, ev) => {
      if (ev?.method === "item/agentMessage/delta") dispatchedOrder.push(`delta:${ev.params?.delta}`);
      else if (ev?.method === "item/started") dispatchedOrder.push(`started:${ev.params?.item?.id}`);
    },
  });
  try {
    env.bridge.receive({
      method: "item/started",
      params: { threadId, turnId: "t1", item: { id: "a1", type: "agentMessage", status: "inProgress", text: "" } },
    });
    // 100ms 窗内先到 2 条正文增量：应合并缓存，等待 100ms 定时器
    env.bridge.receive({ method: "item/agentMessage/delta", params: { threadId, turnId: "t1", itemId: "a1", delta: "第一段，", textOffset: 0 } });
    env.bridge.receive({ method: "item/agentMessage/delta", params: { threadId, turnId: "t1", itemId: "a1", delta: "第二段，", textOffset: 4 } });
    assert.equal(env.live.getState().byThreadId[threadId]?.turns?.[0]?.items?.[0]?.text, "", "100ms 合并窗到期前增量应先合并暂存，不得逐条立即写入状态");
    assert.equal(env.pendingTimers.size, 1, "合并窗内多条增量只需调度一次 100ms 定时器");
    assert.equal([...env.pendingTimers.values()][0]?.ms, 100, "增量合并提交间隔必须为 100ms");

    // 中间插入 1 条别的事件：必须先把已合并的增量写入，再处理该事件，保持先后次序
    env.bridge.receive({
      method: "item/started",
      params: { threadId, turnId: "t1", item: { id: "c1", type: "commandExecution", status: "inProgress", command: "echo ok" } },
    });
    assert.equal(
      env.live.getState().byThreadId[threadId]?.turns?.[0]?.items?.find(i => i.id === "a1")?.text,
      "第一段，第二段，",
      "别的事件到达时必须先将前两条已合并增量写进状态",
    );
    assert.deepEqual(dispatchedOrder, ["started:a1", "delta:第一段，第二段，", "started:c1"], "别的事件到达时前两条增量应合并为一条且严格排在别的事件之前");

    // 再来第 3 条正文增量，由 100ms 定时器冲刷写入
    env.bridge.receive({ method: "item/agentMessage/delta", params: { threadId, turnId: "t1", itemId: "a1", delta: "第三段。", textOffset: 8 } });
    assert.equal(
      env.live.getState().byThreadId[threadId]?.turns?.[0]?.items?.find(i => i.id === "a1")?.text,
      "第一段，第二段，",
      "第 3 条增量应在 100ms 定时器触发前暂存",
    );
    assert.equal(env.pendingTimers.size, 1, "第 3 条增量应重新排入一次 100ms 定时器");
    env.flushPendingTimers();
    assert.equal(
      env.live.getState().byThreadId[threadId]?.turns?.[0]?.items?.find(i => i.id === "a1")?.text,
      "第一段，第二段，第三段。",
      "100ms 定时器冲刷后正文必须一字不差",
    );
    assert.deepEqual(dispatchedOrder, ["started:a1", "delta:第一段，第二段，", "started:c1", "delta:第三段。"], "全部事件先后顺序严格不变");
  } finally {
    env.dispose();
  }
});

test("阶段 1-C ②（F1-4 更新）：切到后台那一刻立即冲刷暂存增量，且后台期间来一条立即写入一条", async () => {
  const threadId = "codex-1c-hidden-flush";
  const env = await createStage1CFrameEnv({ threadId });
  try {
    env.bridge.receive({
      method: "item/started",
      params: { threadId, turnId: "t1", item: { id: "a1", type: "agentMessage", status: "inProgress", text: "" } },
    });
    // 前台收到两条增量：暂存等待 100ms 定时器
    env.bridge.receive({ method: "item/agentMessage/delta", params: { threadId, turnId: "t1", itemId: "a1", delta: "前台甲", textOffset: 0 } });
    env.bridge.receive({ method: "item/agentMessage/delta", params: { threadId, turnId: "t1", itemId: "a1", delta: "前台乙", textOffset: 3 } });
    assert.equal(env.live.getState().byThreadId[threadId]?.turns?.[0]?.items?.[0]?.text, "", "前台 100ms 定时器触发前增量应暂存");
    assert.equal(env.pendingTimers.size, 1, "前台收到增量后应有 1 个挂起定时器");

    // 切到后台那一刻：必须立即将暂存增量写入状态，并取消挂起的定时器
    env.fakeDoc.hidden = true;
    env.fakeDoc.dispatchVisibility();
    assert.equal(env.live.getState().byThreadId[threadId]?.turns?.[0]?.items?.[0]?.text, "前台甲前台乙", "切到后台那一刻必须立即冲刷暂存增量");
    assert.equal(env.pendingTimers.size, 0, "切到后台冲刷后应取消挂起的 100ms 定时器");

    // 后台状态下新到增量：不合并、不调度定时器，立即写入
    const timerCallsBeforeHiddenDelta = env.getTimerCalls();
    env.bridge.receive({ method: "item/agentMessage/delta", params: { threadId, turnId: "t1", itemId: "a1", delta: "后台丙", textOffset: 6 } });
    assert.equal(env.live.getState().byThreadId[threadId]?.turns?.[0]?.items?.[0]?.text, "前台甲前台乙后台丙", "页面在后台时新增量必须立即写入");
    assert.equal(env.getTimerCalls(), timerCallsBeforeHiddenDelta, "页面在后台时不得再调度合并定时器");
  } finally {
    env.dispose();
  }
});

test("阶段 1 返工 F1-4：历史写进正文之前必须先放出攒着的增量，命令输出与思考绝不重复一段", async () => {
  const threadId = "codex-f1-history-flush-before-commit";
  const prevRaf = globalThis.requestAnimationFrame;
  const prevCancelRaf = globalThis.cancelAnimationFrame;
  const prevSetTimeout = globalThis.setTimeout;
  const prevClearTimeout = globalThis.clearTimeout;
  const prevDoc = globalThis.document;
  const pendingTimers = new Map();
  let nextTimerId = 1;
  globalThis.requestAnimationFrame = () => 1;
  globalThis.cancelAnimationFrame = () => {};
  globalThis.setTimeout = (cb, ms) => {
    const id = nextTimerId++;
    pendingTimers.set(id, { cb, ms });
    return id;
  };
  globalThis.clearTimeout = id => {
    pendingTimers.delete(id);
  };
  globalThis.document = {
    hidden: false,
    addEventListener() {},
    removeEventListener() {},
  };

  let env = null;
  try {
    env = await createStage1AHarness({
      threadId,
      tag: "f1-4-before-history",
      getNow: () => 50_000,
      requestJson: async reqPath => {
        if (reqPath === "/api/read/thread") return { thread: { id: threadId, backend: "codex", status: { type: "active" } } };
        if (reqPath === "/api/read/history") {
          // 服务端历史快照已包含刚才刚推到前端、但尚在 100ms 合并窗里未提交的那段命令输出与思考
          return {
            data: [
              {
                id: "t1",
                status: "inProgress",
                items: [
                  { id: "cmd1", type: "commandExecution", status: "inProgress", command: "npm test", aggregatedOutput: "line1\nline2\n" },
                  { id: "r1", type: "reasoning", status: "inProgress", content: ["思考一思考二"], summary: ["摘要甲摘要乙"] },
                ],
              },
            ],
            totalTurns: 1,
            olderCursor: null,
          };
        }
        return {};
      },
    });

    // 初始已有第一段输出与思考
    env.bridge.receive({
      method: "item/started",
      params: {
        threadId,
        turnId: "t1",
        item: { id: "cmd1", type: "commandExecution", status: "inProgress", command: "npm test", aggregatedOutput: "line1\n" },
      },
    });
    env.bridge.receive({
      method: "item/started",
      params: { threadId, turnId: "t1", item: { id: "r1", type: "reasoning", status: "inProgress", content: ["思考一"], summary: ["摘要甲"] } },
    });

    // 收到无 textOffset 的第二段命令输出与思考增量：落入 100ms 合并窗暂存
    env.bridge.receive({ method: "item/commandExecution/outputDelta", params: { threadId, turnId: "t1", itemId: "cmd1", delta: "line2\n" } });
    env.bridge.receive({ method: "item/reasoning/textDelta", params: { threadId, turnId: "t1", itemId: "r1", delta: "思考二", contentIndex: 0 } });
    env.bridge.receive({ method: "item/reasoning/summaryTextDelta", params: { threadId, turnId: "t1", itemId: "r1", delta: "摘要乙", summaryIndex: 0 } });
    assert.equal(pendingTimers.size, 1, "历史写入前应有 1 个 100ms 合并定时器处于挂起态");

    // 此时历史读取落地并写入正文：必须先放出攒着的增量，再写历史
    await env.controller.reloadThread(threadId);
    assert.equal(pendingTimers.size, 0, "历史写进正文前放出攒着的增量后，不应残留挂起的 100ms 合并定时器");

    // 若还有残留定时器则全部触发，校验绝不重复追加一段
    for (const [id, entry] of [...pendingTimers.entries()]) {
      pendingTimers.delete(id);
      entry.cb();
    }

    const items = env.live.getState().byThreadId[threadId]?.turns?.[0]?.items ?? [];
    const cmdItem = items.find(i => i.id === "cmd1");
    const reasoningItem = items.find(i => i.id === "r1");
    assert.equal(cmdItem?.aggregatedOutput, "line1\nline2\n", "命令输出没有 textOffset，历史写入前必须先放出暂存增量，绝不能重复成 line1\\nline2\\nline2\\n");
    assert.deepEqual(reasoningItem?.content, ["思考一思考二"], "思考正文没有 textOffset，历史写入前必须先放出暂存增量，绝不能重复一段");
    assert.deepEqual(reasoningItem?.summary, ["摘要甲摘要乙"], "思考摘要没有 textOffset，历史写入前必须先放出暂存增量，绝不能重复一段");

    // 历史写入后新到的增量仍能正常合并并追加
    env.bridge.receive({ method: "item/commandExecution/outputDelta", params: { threadId, turnId: "t1", itemId: "cmd1", delta: "line3\n" } });
    for (const [id, entry] of [...pendingTimers.entries()]) {
      pendingTimers.delete(id);
      entry.cb();
    }
    const cmdAfter = env.live.getState().byThreadId[threadId]?.turns?.[0]?.items?.find(i => i.id === "cmd1");
    assert.equal(cmdAfter?.aggregatedOutput, "line1\nline2\nline3\n", "历史写入后新到的命令输出增量必须正常追加");
  } finally {
    env?.dispose();
    globalThis.requestAnimationFrame = prevRaf;
    globalThis.cancelAnimationFrame = prevCancelRaf;
    globalThis.setTimeout = prevSetTimeout;
    globalThis.clearTimeout = prevClearTimeout;
    globalThis.document = prevDoc;
  }
});

test("阶段 1 返工 E26 单测：大量命令输出增量经多轮 100ms 合并提交后，最终内容一字不差", async () => {
  const threadId = "codex-e26-batch-merge-exact";
  const env = await createStage1CFrameEnv({ threadId });
  try {
    env.bridge.receive({
      method: "item/started",
      params: {
        threadId,
        turnId: "t1",
        item: { id: "cmd-e26", type: "commandExecution", status: "inProgress", command: "npm run build", aggregatedOutput: "" },
      },
    });
    const expectedParts = [];
    for (let batch = 0; batch < 5; batch += 1) {
      for (let i = 0; i < 40; i += 1) {
        const idx = batch * 40 + i;
        const line = `${idx} 合并校验行_${"x".repeat(48)}\n`;
        expectedParts.push(line);
        env.bridge.receive({
          method: "item/commandExecution/outputDelta",
          params: { threadId, turnId: "t1", itemId: "cmd-e26", delta: line },
        });
      }
      assert.equal(env.pendingTimers.size, 1, `第 ${batch + 1} 批 40 条命令输出应合并到单个 100ms 定时器`);
      env.flushPendingTimers();
    }
    const finalOutput = env.live.getState().byThreadId[threadId]?.turns?.[0]?.items?.find(i => i.id === "cmd-e26")?.aggregatedOutput ?? "";
    const expected = expectedParts.join("");
    assert.equal(finalOutput.length, expected.length, "200 条高频命令输出经 5 轮 100ms 合并后长度必须一致");
    assert.equal(finalOutput, expected, "200 条高频命令输出经 100ms 合并后内容必须一字不差");
  } finally {
    env.dispose();
  }
});

test("阶段 1 返工建议 1：因缺字发起的读历史失败后，缺字标记必须放回并在冷却后重试补齐", async () => {
  const threadId = "codex-gap-resync-retry-after-error";
  let fakeNow = 60_000;
  let historyCalls = 0;
  const timers = new Map();
  let nextTimerId = 1;
  const env = await createStage1AHarness({
    threadId,
    tag: "gap-retry-on-fail",
    getNow: () => fakeNow,
    setTimer: (cb, ms) => {
      const id = nextTimerId++;
      timers.set(id, { cb, at: fakeNow + Math.max(0, ms || 0) });
      return id;
    },
    clearTimer: id => {
      timers.delete(id);
    },
    requestJson: async reqPath => {
      if (reqPath === "/api/read/thread") return { thread: { id: threadId, backend: "codex", status: { type: "active" } } };
      if (reqPath === "/api/read/history") {
        historyCalls += 1;
        if (historyCalls === 1) {
          throw new Error("模拟瞬时读历史失败");
        }
        return {
          data: [{ id: "t1", status: "inProgress", items: [{ id: "a1", type: "agentMessage", status: "inProgress", text: "0123456789" }] }],
          totalTurns: 1,
          olderCursor: null,
        };
      }
      return {};
    },
  });
  try {
    // 缺口增量触发首次读历史，但首次读历史抛错失败
    env.bridge.receive({ method: "item/agentMessage/delta", params: { threadId, turnId: "t1", itemId: "a1", delta: "后续文字", textOffset: 10 } });
    await new Promise(resolve => setTimeout(resolve, 20));
    assert.equal(historyCalls, 1, "首次缺口应发起第 1 次读历史");

    // 1.5 秒冷却后再次收到任意会话事件（非新缺口），因缺字标记已放回，必须重试读历史并接齐暂存增量
    fakeNow += 1600;
    await env.controller.handlePaneEvent({ method: "thread/status/changed", params: { threadId, status: { type: "active" } } });
    await new Promise(resolve => setTimeout(resolve, 20));
    assert.equal(historyCalls, 2, "读历史失败后缺字标记必须放回，后续事件在冷却后应触发第 2 次补读");
    assert.equal(
      env.live.getState().byThreadId[threadId]?.turns?.[0]?.items?.[0]?.text,
      "0123456789后续文字",
      "重试读历史成功后暂存的缺口增量必须一字不差接上",
    );
  } finally {
    env.dispose();
  }
});

test("验收修复（Carbon #3）：plan 条目 item/completed 必须清理 heldDeltas，避免旧历史回放触发循环补读", async () => {
  const threadId = "codex-plan-complete-held-clear";
  const env = await createStage1CFrameEnv({ threadId });
  try {
    env.bridge.receive({ method: "turn/started", params: { threadId, turn: { id: "t1", status: "inProgress", items: [] } } });
    env.bridge.receive({ method: "item/started", params: { threadId, turnId: "t1", item: { id: "p1", type: "plan", status: "inProgress", text: "A" } } });
    env.bridge.receive({ method: "item/plan/delta", params: { threadId, turnId: "t1", itemId: "p1", delta: "Z", textOffset: 10 } });
    env.flushPendingTimers();
    env.bridge.receive({
      method: "item/completed",
      params: { threadId, turnId: "t1", item: { id: "p1", type: "plan", status: "completed", text: "A完整计划Z" } },
    });
    // 模拟在途旧历史快照（尚未包含 completed 状态）落盘后调用 replayHeldDeltas：若 item/completed 未清 heldDeltas，此处必返回 true 触发 1.5s 循环补读
    env.live.getState().ingestTurnsPatch(threadId, {
      mode: "replace",
      turns: [{ id: "t1", status: "inProgress", items: [{ id: "p1", type: "plan", status: "inProgress", text: "A" }] }],
      updatedAt: Date.now(),
    });
    const unresolved = env.bridge.replayHeldDeltas(threadId);
    assert.equal(unresolved, false, "plan 条目收到 item/completed 后必须清掉 heldDeltas，避免每 1.5s 循环重读历史");
  } finally {
    env.dispose();
  }
});

// 编辑消息会把旧轮次换掉；旧轮次先前接不上、暂存着的增量不能再回放：偏移大于 0 时会一直接不上、每 1.5 秒重读一次历史，偏移为 0 时会把删掉的旧轮次重新建出来。
test("编辑消息换掉的旧轮次，暂存的增量不再回放", async () => {
  const messageEdit = await importWorkspaceModule("apps/elves-workspace/src/protocol/messages/message-edit.ts");
  for (const [textOffset, bad] of [
    [20, "一直接不上，会循环重读历史"],
    [0, "把删掉的旧轮次重新建出来"],
  ]) {
    const threadId = `codex-edit-evicted-held-${textOffset}`;
    const env = await createStage1CFrameEnv({ threadId });
    try {
      env.live.getState().ingestTurnsPatch(threadId, {
        mode: "replace",
        turns: [{ id: "turn-old", status: "inProgress", items: [{ id: "a1", type: "agentMessage", text: "旧回答已经写了一段" }] }],
        updatedAt: Date.now(),
      });
      env.bridge.receive({
        method: "item/agentMessage/delta",
        params: { threadId, turnId: "turn-old", itemId: "a1", delta: "接不上的一段", textOffset: textOffset || 200 },
      });
      env.flushPendingTimers();
      // 偏移为 0 的那种：历史里的旧回答和推送对不上，第一条就从头开始
      if (textOffset === 0) for (const held of env.bridge.heldDeltas.values()) for (const one of held) one.params = { ...one.params, textOffset: 0 };
      assert.ok(env.bridge.heldDeltas.size > 0, "前提：增量已经暂存");
      messageEdit.recordEvictedEditTurns(threadId, ["turn-old"], "turn-new");
      env.live.getState().ingestTurnsPatch(threadId, {
        mode: "replace",
        turns: [{ id: "turn-new", status: "inProgress", items: [] }],
        updatedAt: Date.now(),
      });
      const unresolved = env.bridge.replayHeldDeltas(threadId);
      assert.equal(unresolved, false, `被换掉的旧轮次${bad}`);
      assert.deepEqual(
        env.live.getState().byThreadId[threadId].turns.map(turn => turn.id),
        ["turn-new"],
        `被换掉的旧轮次${bad}`,
      );
    } finally {
      messageEdit.clearEvictedEditTurns(threadId);
      env.dispose();
    }
  }
});
