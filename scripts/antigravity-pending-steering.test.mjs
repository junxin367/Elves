// Antigravity 运行中引导双层状态模型（pendingSteering）前端纯逻辑与真实无头浏览器 DOM 视觉回归测试。
import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { CdpClient } from "./harness-browser-cdp.mjs";
import { findHeadlessBrowserExecutable, launchHeadlessBrowserProcess } from "./harness-browser-launcher.mjs";
import { startHarnessFixtureServer } from "./harness-browser-static-server.mjs";
import { withHarnessMocks } from "./harness-esm-loader.mjs";
import { mockModules } from "./harness-ui-state/modules.mjs";

const repoRoot = path.resolve(import.meta.dirname, "..");
const assetRoot = path.join(repoRoot, "assets/harness");

async function launchHeadlessBrowser(exe) {
  const launched = await launchHeadlessBrowserProcess({
    executablePath: exe,
    prefix: "elves-steer-dom-",
  });
  const cdp = new CdpClient(launched.pageWsUrl);
  try {
    await cdp.send("Page.enable");
    await cdp.send("Runtime.enable");
  } catch (err) {
    cdp.close();
    await launched.close();
    throw err;
  }
  return {
    cdp,
    async close() {
      cdp.close();
      await launched.close();
    },
  };
}

function createPendingSteeringMocks(stores) {
  return mockModules(["icons", "scrollFollow", "threadCache", "toolInfo"], {
    dom: { button: () => ({}) },
    coreState: { session: { device: { id: "dev-1" }, accessScope: "local" } },
    paneRegistry: {
      readMainSessionState: () => ({ selectedId: "antigravity-s1", turns: new Map(), claudeHistoryOrder: null }),
    },
    localInputs: { stagedImageUrl: img => img.url || "" },
    format: { formatDurationMs: ms => `${Math.max(1, Math.round(ms / 1000))}秒` },
    markdown: { stripGoalSentinelForDisplay: text => String(text || "") },
    approvalState: { blockingRequestState: () => null },
    capabilities: { isActiveThread: () => true, privateInputScope: () => "local" },
    mediaState: { messageImageMediaReads: new Map() },
    itemPresentation: { genericToolPresentation: () => ({ title: "" }) },
    userContent: { textContent: item => String(item?.text || "") },
    queueState: {
      queueMessageDisplayPrompt: m => m?.prompt || "",
      queueMessageQuotes: m => m?.quotes || [],
      queueMessageText: m => m?.prompt || "",
    },
    liveStore: {
      getLiveThreadStore: (scope, id) => stores.get(`${scope}:${id}`) || null,
      putLiveThreadStore: (scope, id, val) => {
        stores.set(`${scope}:${id}`, val);
        return val;
      },
      isLiveStoreActive: s => Boolean(s?.active),
    },
    sessionModel: {
      applySideIdleReleasedToThread: t => ({ nextThread: t, ephemeral: false }),
      applyThreadSettingsUpdate: t => ({ ...t }),
      evaluateQueueSnapshot: () => ({ decision: "apply", nextVersion: null }),
      isQueueMessageUnconfirmed: () => false,
    },
  });
}

function makeSteerUserItem(id, clientId, text, pendingSteering) {
  const item = { id, clientId, type: "userMessage", content: [{ type: "text", text }] };
  if (pendingSteering) item.pendingSteering = true;
  return item;
}

test("前端双层引导状态模型：live-ingest、history 合并、sent-display 与 finalMessageIndex 保持分区与单调不可逆", async () => {
  const stores = new Map();
  // 通过原生 ESM Loader 真实加载 history-state、transcript-events、sent-display、live-ingest 与 activity-state，仅 Mock 边界存储与状态
  await withHarnessMocks(createPendingSteeringMocks(stores), async loader => {
    const { ingestBackgroundThreadEvent } = await loader.importModule("features/conversation/live-ingest.js");
    const { confirmSendDisplay, sentMessageDisplayFor } = await loader.importModule("features/queue/sent-display.js");
    const { finalMessageIndex } = await loader.importModule("features/messages/activity-state.js");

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
  });
});

test("真实无头 Chromium DOM 验收：双层引导 1:1 对齐 Antigravity App 外发版视觉与原地晋升", async t => {
  const browserExe = await findHeadlessBrowserExecutable();
  if (!browserExe) {
    t.skip("未找到本机 Chromium/Edge 浏览器，跳过真实 DOM 验收");
    return;
  }
  const fixture = await startHarnessFixtureServer({
    routePath: "/pending-steering-fixture.html",
    assetRoot,
    html: `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <link rel="stylesheet" href="/style.css" />
  <style>
    html, body { margin: 0; padding: 0; height: 100%; background: var(--bg); color: var(--text); }
    #messages { height: 760px; overflow-y: auto; padding: 20px; }
  </style>
</head>
<body>
  <div id="messages" class="messages"></div>
  <script type="module">
    import { renderMessages } from "/features/conversation/history-view.js";
    import { createWindowedTranscriptController } from "/features/conversation/windowed-transcript.js";
    import { renderItem } from "/features/messages/items.js";
    import { registerActions } from "/core/actions.js";
    import { isMarkdownRendererReady, markdown } from "/markdown.js";

    if (!isMarkdownRendererReady()) {
      await new Promise(resolve => {
        window.addEventListener("elves-markdown-ready", () => resolve(), { once: true });
        markdown("warmup");
      });
    }

    registerActions({
      renderItem,
      renderQueueArea() {},
      selectThread() {},
      messageEditor() {},
      scheduleMessages() {},
      loadSkillChoices() {},
      loadPaneSkillChoices() {},
    });

    const root = document.getElementById("messages");
    const turns = new Map();
    const windowController = createWindowedTranscriptController();
    const state = {
      thread: { id: "antigravity-demo", backend: "antigravity", status: { type: "active" }, requests: [] },
      turns,
      renderedItems: new Map(),
      renderedTurns: new Map(),
      renderedActivities: new Map(),
      turnPlanNodes: new Map(),
      historyError: null,
      historyInitialized: true,
      followMessages: true,
      sessionPlan: null,
    };
    const pane = {
      mode: "side",
      capabilities: { allowEdit: false, allowFork: false, allowCreating: false },
      threadId: "antigravity-demo",
      backend: "antigravity",
      root,
      windowController,
      streamKeyPrefix: "",
      get thread() { return state.thread; },
      get turns() { return state.turns; },
      get renderedItems() { return state.renderedItems; },
      get renderedTurns() { return state.renderedTurns; },
      get renderedActivities() { return state.renderedActivities; },
      get turnPlanNodes() { return state.turnPlanNodes; },
      get historyError() { return state.historyError; },
      get historyInitialized() { return state.historyInitialized; },
      get followMessages() { return state.followMessages; },
      get sessionPlan() { return state.sessionPlan; },
      isActiveThread() { return state.thread.status?.type === "active"; },
      compactionLocked() { return false; },
      isReadOnly() { return false; },
      getSortedTurns() { return [...state.turns.values()]; },
      reconcileSentDisplays() {},
      scheduleMessages() { renderMessages(true, pane); },
      scheduleHistoryLoad() {},
      syncHistoryButtons() {},
      setHistoryScrollTop() {},
      updateScrollControl() {},
    };

    window.__demo = {
      render(turn, active = true) {
        state.thread = { ...state.thread, status: { type: active ? "active" : "idle" } };
        state.turns.set(turn.id, turn);
        renderMessages(true, pane);
      },
      inspect() {
        const section = root.querySelector("section.turn");
        const children = [...(section?.children || [])].map(el => ({
          tag: el.tagName,
          className: el.className,
          key: el.dataset?.key || "",
          activityKey: el.dataset?.activityKey || "",
          pendingSteering: el.dataset?.pendingSteering || "",
          text: (el.textContent || "").trim().replace(/\\s+/g, " "),
          top: Math.round(el.getBoundingClientRect().top),
          bottom: Math.round(el.getBoundingClientRect().bottom),
        }));
        const workingLabels = [...root.querySelectorAll(".working-label")].map(el => ({
          className: el.className,
          text: (el.textContent || "").trim(),
          top: Math.round(el.getBoundingClientRect().top),
        }));
        const steerEl = root.querySelector('[data-key="turn-1:turn-1-steer-q1"]');
        const steerStyle = steerEl ? {
          hasPulse: Boolean(steerEl.querySelector('[data-testid="pending-bubble-pulse"], .pending-badge, .steering-badge')),
          bubbleText: (steerEl.querySelector(".user-bubble")?.textContent || "").trim(),
          top: Math.round(steerEl.getBoundingClientRect().top),
          bottom: Math.round(steerEl.getBoundingClientRect().bottom),
        } : null;
        return { children, workingLabels, steerStyle };
      }
    };
    window.__ready = true;
  </script>
</body>
</html>`,
  });
  const { baseUrl } = fixture;
  const browser = await launchHeadlessBrowser(browserExe);
  const { cdp } = browser;
  try {
    await cdp.send("Emulation.setDeviceMetricsOverride", {
      width: 1100,
      height: 820,
      deviceScaleFactor: 1,
      mobile: false,
    });
    await cdp.send("Page.navigate", { url: `${baseUrl}/pending-steering-fixture.html` });
    let ready = false;
    for (let i = 0; i < 60; i++) {
      if (await cdp.eval("window.__ready === true")) {
        ready = true;
        break;
      }
      await new Promise(r => setTimeout(r, 50));
    }
    assert.equal(ready, true, `浏览器夹具初始化失败：${cdp.exceptions.join(" | ")}`);
    const userOrigin = { id: "u0", type: "userMessage", content: [{ type: "text", text: "原始问题" }] };
    const steerBubble = pending => makeSteerUserItem("turn-1-steer-q1", "q1", "新会话也要放到前面", pending);
    const renderPhase = ({ startedAgoMs, items, status = "inProgress", active = true, extra = {} }) => {
      const now = Date.now();
      const turn = {
        id: "turn-1",
        status,
        turnStartedAtMs: now - startedAgoMs,
        ...(status === "completed" ? { turnCompletedAtMs: now } : {}),
        ...extra,
        items,
      };
      return cdp.eval(`(() => { window.__demo.render(${JSON.stringify(turn)}, ${active}); return window.__demo.inspect(); })()`);
    };

    // 阶段 1：慢步骤思考中 + 已秒级接单的 pendingSteering 引导气泡
    const phase1 = await renderPhase({
      startedAgoMs: 12000,
      items: [userOrigin, { id: "t1", type: "reasoning", status: "inProgress", content: ["慢步骤长推理"] }, steerBubble(true)],
    });

    assert.equal(phase1.steerStyle.bubbleText, "新会话也要放到前面");
    assert.equal(phase1.steerStyle.hasPulse, false, "对齐 Antigravity App 外发版：运行中待生效引导无脉冲动画或状态徽章");
    const steerIdx1 = phase1.children.findIndex(c => c.key === "turn-1:turn-1-steer-q1");
    const tailThinkIdx1 = phase1.children.findIndex(c => c.activityKey === "turn-1:pending-thinking");
    assert.ok(steerIdx1 > 0, "引导气泡位于上方步骤之后");
    assert.equal(tailThinkIdx1, steerIdx1 + 1, "唯一的思考指示器紧跟在底部引导气泡下方");
    assert.equal(phase1.workingLabels.length, 1, `上下不得重复出现两个“正在思考”流光：${JSON.stringify(phase1.workingLabels)}`);
    assert.equal(phase1.workingLabels[0].text, "正在思考");
    assert.ok(phase1.workingLabels[0].top >= phase1.steerStyle.bottom - 4, "“正在思考”指示器位于待生效气泡下方");

    // 阶段 1b：上方存在真实进行中的命令工具时，上方保留真实命令执行态，底部气泡下方继续承接“正在思考”
    const phase1b = await renderPhase({
      startedAgoMs: 20000,
      items: [userOrigin, { id: "c1", type: "commandExecution", status: "inProgress", command: "cargo test" }, steerBubble(true)],
    });
    assert.ok(
      phase1b.workingLabels.some(item => item.text.includes("正在运行命令")),
      `上方存在真实进行中命令时应继续显示真实工具进度：${JSON.stringify(phase1b.workingLabels)}`,
    );
    assert.ok(
      phase1b.workingLabels.some(item => item.text === "正在思考" && item.top >= phase1b.steerStyle.bottom - 4),
      `底部待生效气泡下方仍应显示“正在思考”承接：${JSON.stringify(phase1b.workingLabels)}`,
    );

    // 阶段 1c：上方同时存在进行中命令与末尾 reasoning 项时，上方展示“正在运行命令”而不重复渲染“正在思考”
    const phase1c = await renderPhase({
      startedAgoMs: 25000,
      items: [
        userOrigin,
        { id: "c1", type: "commandExecution", status: "inProgress", command: "cargo test" },
        { id: "t2", type: "reasoning", status: "inProgress", content: ["等待命令输出"] },
        steerBubble(true),
      ],
    });
    const thinkingLabels1c = phase1c.workingLabels.filter(item => item.text === "正在思考");
    assert.equal(thinkingLabels1c.length, 1, `并行工具伴随末尾思考时上下只能有一个“正在思考”：${JSON.stringify(phase1c.workingLabels)}`);
    assert.ok(thinkingLabels1c[0].top >= phase1c.steerStyle.bottom - 4, "唯一“正在思考”应位于底部待生效气泡下方");
    assert.ok(
      phase1c.workingLabels.some(item => item.text.includes("正在运行命令")),
      `上方仍应保留真实进行中命令提示：${JSON.stringify(phase1c.workingLabels)}`,
    );

    // 阶段 1d：带较早过程记录分页按钮（itemsNextCursor）且无后续工作项时，不得与底部 pending-thinking 发生键碰撞
    const phase1d = await renderPhase({
      startedAgoMs: 30000,
      extra: { itemsNextCursor: "older-cursor-1" },
      items: [userOrigin, steerBubble(true)],
    });
    assert.ok(
      phase1d.children.some(c => c.activityKey === "turn-1:history-load-pending"),
      `带 itemsNextCursor 的空占位应使用独立键 history-load-pending：${JSON.stringify(phase1d.children)}`,
    );
    assert.ok(
      phase1d.children.some(c => c.activityKey === "turn-1:pending-thinking"),
      `底部待生效引导下方仍应保留独立的 pending-thinking 节点：${JSON.stringify(phase1d.children)}`,
    );
    const thinkingLabels1d = phase1d.workingLabels.filter(item => item.text === "正在思考");
    assert.equal(thinkingLabels1d.length, 1, `带 historyLoad 的空占位内部不得渲染第二个“正在思考”：${JSON.stringify(phase1d.workingLabels)}`);
    assert.ok(thinkingLabels1d[0].top >= phase1d.steerStyle.bottom - 4, "唯一“正在思考”应位于底部待生效气泡下方");

    // 阶段 2：慢步骤在 45s 后开始流式吐出正文 -> 必须长在引导气泡上方
    const doneReasoning = { id: "t1", type: "reasoning", status: "completed", content: ["慢步骤长推理"] };
    const phase2 = await renderPhase({
      startedAgoMs: 45000,
      items: [userOrigin, doneReasoning, { id: "m1", type: "agentMessage", status: "inProgress", text: "旧慢步骤迟到的长回复正文" }, steerBubble(true)],
    });
    const oldReply2 = phase2.children.find(c => c.key === "turn-1:m1");
    const steer2 = phase2.children.find(c => c.key === "turn-1:turn-1-steer-q1");
    const tailThink2 = phase2.children.find(c => c.activityKey === "turn-1:pending-thinking");
    assert.ok(oldReply2 && steer2 && tailThink2);
    assert.ok(oldReply2.bottom <= steer2.top + 2, `旧慢步骤回复必须在引导气泡上方：reply.bottom=${oldReply2.bottom}, steer.top=${steer2.top}`);
    assert.ok(tailThink2.top >= steer2.bottom - 2, "待生效引导气泡下方仍保持“正在思考”承接");

    // 阶段 3：慢步骤结束、后台转录晋升引导气泡（移除 pendingSteering）-> 原地零跳动转正
    const doneOldReply = { id: "m1", type: "agentMessage", status: "completed", text: "旧慢步骤迟到的长回复正文" };
    const phase3 = await renderPhase({
      startedAgoMs: 66000,
      items: [userOrigin, doneReasoning, doneOldReply, steerBubble(false)],
    });
    const steer3 = phase3.children.find(c => c.key === "turn-1:turn-1-steer-q1");
    const tailThink3 = phase3.children.find(c => c.activityKey === "turn-1:pending-thinking");
    assert.equal(steer3.pendingSteering, "", "晋升后清除 data-pending-steering");
    assert.ok(Math.abs(steer3.top - steer2.top) <= 4, `原地晋升不应产生明显位移：before=${steer2.top}, after=${steer3.top}`);
    assert.ok(tailThink3 && tailThink3.top >= steer3.bottom - 2, "晋升后同一 pending-thinking 节点继续在气泡下方平滑承接");

    // 阶段 4：针对引导的新回复到达 -> 严格出现在已转正引导气泡下方
    const phase4 = await renderPhase({
      startedAgoMs: 75000,
      status: "completed",
      active: false,
      items: [
        userOrigin,
        doneReasoning,
        doneOldReply,
        steerBubble(false),
        { id: "m2", type: "agentMessage", status: "completed", text: "明白，已将新会话排到前面" },
      ],
    });
    const steer4 = phase4.children.find(c => c.key === "turn-1:turn-1-steer-q1");
    const newReply4 = phase4.children.find(c => c.key === "turn-1:m2");
    assert.ok(newReply4.top >= steer4.bottom - 2, `新回复必须出现在已转正引导气泡下方：steer.bottom=${steer4.bottom}, reply.top=${newReply4.top}`);
    assert.equal(cdp.exceptions.length, 0, `真实浏览器验收不得产生未捕获异常：${cdp.exceptions.join(" | ")}`);
  } finally {
    await browser.close();
    await fixture.close();
  }
});
