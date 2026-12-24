// Antigravity 运行中引导双层状态模型（pendingSteering）前端协议纯逻辑回归测试。
import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { addDualMock, ensureProtocolTsHook } from "./fixtures/logic-parity-test-helpers.mjs";
import { withHarnessMocks } from "./harness-esm-loader.mjs";
import { ensureWorkspaceTsHooks } from "./workspace-ts-test-loader.mjs";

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

    // 3) turn/completed 收尾清除残留 pendingSteering
    emit("item/updated", { item: makeSteerUserItem("turn-1-steer-q2", "q2", "第二条引导", true) });
    assert.equal(turnItems().at(-1).pendingSteering, true);
    emit("turn/completed", { turn: { id: "turn-1", status: "completed", items: [] } });
    assert.equal(
      turnItems().some(i => i.pendingSteering === true),
      false,
      "turn/completed 后不得残留 pendingSteering",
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
