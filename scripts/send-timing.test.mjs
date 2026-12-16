import test from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { registerHooks } from "node:module";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { analyzeSendTimingLines, parseDurationMs } from "./analyze-send-timing.mjs";
import { withHarnessMocks } from "./harness-esm-loader.mjs";

const REPO_ROOT = path.resolve(import.meta.dirname, "..");
const PROTOCOL_ROOT = path.join(REPO_ROOT, "apps/elves-workspace/src/protocol");
const HARNESS_ROOT = path.join(REPO_ROOT, "assets/harness");

let protocolTsHookReady = false;
function ensureProtocolTsHook() {
  if (protocolTsHookReady) return;
  protocolTsHookReady = true;
  registerHooks({
    resolve(specifier, context, nextResolve) {
      try {
        return nextResolve(specifier, context);
      } catch (err) {
        if (specifier.startsWith("file:")) {
          const u = new URL(specifier);
          const cleanPath = fileURLToPath(u);
          if (!cleanPath.endsWith(".ts") && !cleanPath.endsWith(".js") && existsSync(cleanPath + ".ts")) {
            const nextUrl = pathToFileURL(cleanPath + ".ts");
            nextUrl.search = u.search;
            nextUrl.hash = u.hash;
            return nextResolve(nextUrl.href, context);
          }
        }
        throw err;
      }
    },
  });
}

async function withSendTimingModule({ desktop = false, android = false, now = 1000, failReport = false } = {}, fn) {
  ensureProtocolTsHook();
  const reports = [];
  const frames = [];
  const timers = new Set();
  let time = now;
  const document = { visibilityState: "visible" };
  const connMock = { currentChannelMeasurements: () => null };
  const mocks = {
    [path.join(HARNESS_ROOT, "platform.js")]: { isAndroidContainer: () => android },
    [path.join(HARNESS_ROOT, "channels.js")]: {
      requestRemote: async (reqPath, options) => {
        if (failReport) throw new Error("network down");
        reports.push({ path: reqPath, options, body: JSON.parse(options.body) });
        return { ok: true };
      },
    },
    "session/connection-state": connMock,
    "session/connection-state.ts": connMock,
  };
  return withHarnessMocks(
    mocks,
    async loader => {
      const context = await loader.importModule("composer/send-timing.ts");
      const setNow = value => {
        for (;;) {
          const timer = [...timers].filter(timer => timer.at <= value).sort((a, b) => a.at - b.at)[0];
          if (!timer) break;
          time = timer.at;
          timers.delete(timer);
          timer.callback();
        }
        time = value;
      };
      const frame = () => {
        for (const callback of frames.splice(0)) callback();
      };
      try {
        return await fn({ context, reports, document, setNow, frame });
      } finally {
        // 冲刷 reportSendTiming 尾部 .finally(done) 微任务，避免恢复原生 clearTimeout 后收到假定时器对象。
        await Promise.resolve();
        await Promise.resolve();
      }
    },
    {
      assetRoot: PROTOCOL_ROOT,
      globals: {
        setTimeout: (callback, delay) => {
          const timer = { at: time + delay, callback, unref() {} };
          timers.add(timer);
          return timer;
        },
        clearTimeout: timer => timers.delete(timer),
        performance: { now: () => time },
        document,
        requestAnimationFrame: callback => frames.push(callback),
        __ELVES_CLIENT__: desktop ? { open() {} } : undefined,
      },
    },
  );
}

function renderFixture(clientId = "client-1", turnId = "turn-1") {
  const node = { isConnected: true, closest: () => ({ dataset: { turnId } }) };
  const root = {
    isConnected: true,
    contains: value => value === node || value === root,
    getClientRects: () => [{}],
    querySelectorAll: () => [],
  };
  return { root, node, rendered: new Map([["item-1", { node, item: { id: "item-1", clientId, type: "userMessage" } }]]) };
}

function queueFixture(messageIds) {
  let nodes = [];
  const root = {
    isConnected: true,
    contains: value => value === root || nodes.includes(value),
    getClientRects: () => (nodes.length ? [{}] : []),
    querySelectorAll: () => nodes,
  };
  const setMessages = ids => {
    for (const node of nodes) node.isConnected = false;
    nodes = ids.map(messageId => ({ isConnected: true, dataset: { messageId } }));
  };
  setMessages(messageIds);
  return { root, setMessages };
}

test("前端 send-timing 正确采集各阶段耗时、单次上报且不暴露敏感内容", async () => {
  await withSendTimingModule({ desktop: true }, ({ context, reports, setNow, frame }) => {
    const timer = context.beginSendTiming({
      action: "send",
      backend: "antigravity",
      instanceId: "antigravity:local",
      threadId: "antigravity-1",
    });
    timer.setContext({
      requestId: "req-agy-001",
      model: "gemini-2.5-pro",
      reasoningEffort: "high",
      permissionMode: "default",
      promptChars: 64,
      imageCount: 1,
      fileCount: 0,
      outcome: "completed",
      clientUserMessageId: "client-1",
    });
    timer.markStage("precheckMs", 12.4);
    timer.markStage("receiptPersistMs", 7.6);
    timer.markStage("requestMs", 430.2);
    setNow(1450);
    timer.markAccepted();
    timer.markStage("postSyncMs", 70.1);
    const view = renderFixture();
    setNow(1520);
    context.observeSendTimingMessages("antigravity-1", view.root, view.rendered, 12);
    assert.equal(reports.length, 0, "正常发送不即时上报 started 或单独 DOM 日志");
    assert.equal(timer.snapshot().totalToRenderedMs, 520);
    assert.equal(timer.snapshot().totalToVisibleMs, undefined, "DOM 挂载不等于下一绘制机会");
    setNow(1536);
    frame();
    setNow(1552);
    frame();
    timer.flush();
    timer.flush(); // 重复 flush 不得重复上报

    assert.equal(reports.length, 1);
    assert.equal(reports[0].path, "/api/diagnostics/send-timing");
    assert.deepEqual(reports.at(-1).body, {
      requestId: "req-agy-001",
      action: "send",
      backend: "antigravity",
      instanceId: "antigravity:local",
      threadId: "antigravity-1",
      clientUserMessageId: "client-1",
      model: "gemini-2.5-pro",
      reasoningEffort: "high",
      permissionMode: "default",
      outcome: "completed",
      clientSurface: "desktop",
      promptChars: 64,
      imageCount: 1,
      fileCount: 0,
      totalToAcceptedMs: 450,
      totalToRenderedMs: 520,
      totalToVisibleMs: 552,
      elapsedMs: 552,
      visualTarget: "message",
      reportPhase: "receipt",
      stages: {
        precheckMs: 12,
        receiptPersistMs: 8,
        requestMs: 430,
        postSyncMs: 70,
        renderMs: 12,
      },
    });
  });
});

test("引导只匹配本条输入，并分别记录队列消失、正文挂载与下一绘制机会", async () => {
  await withSendTimingModule({}, ({ context, reports, setNow, frame }) => {
    const timer = context.beginSendTiming({ action: "steerQueued", backend: "antigravity", threadId: "thread-1" });
    timer.setContext({ requestId: "steer-1", messageId: "queue-1", clientUserMessageId: "client-1", turnId: "turn-1" });
    const previous = renderFixture("old-user");
    setNow(2000);
    context.observeSendTimingMessages("thread-1", previous.root, previous.rendered, 5);
    assert.equal(timer.snapshot().totalToRenderedMs, undefined, "同轮旧消息不能确认引导显示");
    const view = renderFixture();
    setNow(11392);
    timer.markAccepted();
    timer.setContext({ outcome: "completed" });
    context.observeSendTimingQueue("thread-1", view.root, 2);
    timer.flush();
    assert.equal(reports.at(-1).body.totalToQueueRemovedMs, 10392);
    assert.equal(reports.at(-1).body.totalToVisibleMs, undefined);
    setNow(11400);
    context.observeSendTimingMessages("another-thread", view.root, view.rendered, 4);
    assert.equal(timer.snapshot().totalToRenderedMs, undefined);
    context.observeSendTimingMessages("thread-1", view.root, view.rendered, 4);
    setNow(11416);
    frame();
    setNow(11432);
    frame();
    assert.equal(reports.at(-1).body.totalToRenderedMs, 10400);
    assert.equal(reports.at(-1).body.totalToVisibleMs, 10432);
    assert.equal(reports.at(-1).body.totalToAcceptedMs, 10392);
    assert.deepEqual(
      reports.map(row => row.body.reportPhase),
      ["started", "receipt", "rendered"],
    );
    timer.expire();
    assert.equal(reports.length, 3, "慢请求仅增加一次 started，完成后不能再次过期上报");
  });
});

test("正常回执与最终显示最多上报两条，中间队列和 DOM 只累计不发送", async () => {
  for (const action of ["send", "steerQueued"]) {
    await withSendTimingModule({}, ({ context, reports, setNow, frame }) => {
      const timing = context.beginSendTiming({ action, backend: "codex", threadId: "thread-1" });
      timing.setContext({ requestId: `normal-${action}`, messageId: "queue-1", clientUserMessageId: "client-1" });
      const view = renderFixture();
      setNow(1200);
      timing.markAccepted();
      timing.setContext({ outcome: "completed" });
      timing.flush();
      assert.equal(reports.length, 1);
      context.observeSendTimingQueue("thread-1", view.root, 2);
      context.observeSendTimingMessages("thread-1", view.root, view.rendered, 4);
      assert.equal(reports.length, 1, "队列消失和 DOM 挂载不能单独上报");
      setNow(1216);
      frame();
      setNow(1232);
      frame();
      assert.equal(reports.length, 2);
      assert.equal(reports[1].body.totalToRenderedMs, 200);
      assert.equal(reports[1].body.totalToVisibleMs, 232);
      if (action === "steerQueued") assert.equal(reports[1].body.totalToQueueRemovedMs, 200);
      setNow(700000);
      timing.flush();
      timing.expire();
      assert.equal(reports.length, 2);
    });
  }
});

test("普通排队发送按服务端或客户端消息身份记录队列显示，不混入兄弟消息和面板", async () => {
  for (const [backend, threadId, messageId, rowId] of [
    ["codex", "main-thread", "server-queue-1", "server-queue-1"],
    ["codex", "side-thread", "server-queue-2", "server-queue-2"],
    ["claude", "claude-thread", "", "client-1"],
  ]) {
    await withSendTimingModule({}, ({ context, reports, setNow, frame }) => {
      const own = queueFixture([rowId]),
        sibling = queueFixture([rowId]);
      const timing = context.beginSendTiming({ action: "send", backend, threadId, viewRoot: { contains: root => root === own.root } });
      timing.setContext({ requestId: `queued-${threadId}`, clientUserMessageId: "client-1", messageId });
      setNow(1200);
      timing.markAccepted();
      timing.setContext({ outcome: "queued" });
      timing.flush();
      context.observeSendTimingQueue(threadId, sibling.root, 2);
      own.setMessages(["unrelated-message"]);
      context.observeSendTimingQueue(threadId, own.root, 2);
      own.setMessages([rowId]);
      context.observeSendTimingQueue("another-thread", own.root, 2);
      assert.equal(timing.snapshot().totalToRenderedMs, undefined);

      setNow(1300);
      context.observeSendTimingQueue(threadId, own.root, 4);
      assert.equal(timing.snapshot().totalToRenderedMs, 300, threadId);
      assert.equal(timing.snapshot().visualTarget, "queue");
      setNow(1316);
      frame();
      setNow(1332);
      frame();
      assert.deepEqual(
        reports.map(row => row.body.reportPhase),
        ["receipt", "rendered"],
      );
      assert.equal(reports[1].body.totalToVisibleMs, 332);
      assert.equal(reports[1].body.outcome, "queued");
      assert.equal(reports[1].body.stages.renderMs, 4);
      setNow(700000);
      assert.equal(reports.length, 2, "队列显示完成后不等待真正派发或再次过期上报");
    });
  }
});

test("本条队列行在绘制前移除时不借兄弟行确认可见，随后按正文独立计时", async () => {
  for (const bodyBeforeQueueFrames of [false, true]) {
    await withSendTimingModule({}, ({ context, reports, setNow, frame }) => {
      const queue = queueFixture(["server-a", "server-b"]);
      const body = renderFixture();
      const timing = context.beginSendTiming({
        action: "send",
        backend: "codex",
        threadId: "thread-1",
        viewRoot: { contains: root => root === queue.root || root === body.root },
      });
      timing.setContext({
        requestId: `removed-queue-${bodyBeforeQueueFrames}`,
        messageId: "server-a",
        clientUserMessageId: "client-1",
        outcome: "queued",
      });
      timing.markAccepted();
      timing.flush();
      setNow(1100);
      context.observeSendTimingQueue("thread-1", queue.root, 2);
      setNow(1110);
      queue.setMessages(["server-b"]);
      context.observeSendTimingQueue("thread-1", queue.root, 2);
      if (bodyBeforeQueueFrames) {
        context.observeSendTimingMessages("thread-1", body.root, body.rendered, 3);
      } else {
        setNow(1116);
        frame();
        setNow(1132);
        frame();
        assert.equal(timing.snapshot().totalToVisibleMs, undefined, "兄弟队列仍可见不能代替本条消息");
        assert.equal(reports.length, 1);
        context.observeSendTimingMessages("thread-1", body.root, body.rendered, 3);
      }
      setNow(1148);
      frame();
      setNow(1164);
      frame();
      assert.equal(reports.length, 2, "正文即使在旧队列 RAF 前挂载，也必须保留独立绘制观察");
      assert.equal(reports[1].body.visualTarget, "message");
      assert.equal(reports[1].body.totalToVisibleMs, 164);
      setNow(700000);
      assert.equal(reports.length, 2);
    });
  }
});

test("无回执满五秒仅补一次 started，十分钟过期后不再上报", async () => {
  await withSendTimingModule({}, ({ context, reports, setNow }) => {
    const timer = context.beginSendTiming({ backend: "antigravity", threadId: "slow-thread" });
    timer.setContext({ requestId: "slow-no-receipt" });
    setNow(5999);
    assert.equal(reports.length, 0);
    setNow(6000);
    assert.deepEqual(
      reports.map(row => row.body.reportPhase),
      ["started"],
    );
    setNow(601000);
    assert.deepEqual(
      reports.map(row => row.body.reportPhase),
      ["started", "expired"],
    );
    timer.expire();
    timer.flush();
    assert.equal(reports.length, 2);
  });
});

test("回执及时到达但正文隐藏时，仅在过期上报一次累计渲染信息", async () => {
  await withSendTimingModule({}, ({ context, reports, document, setNow }) => {
    const timer = context.beginSendTiming({ backend: "claude", threadId: "thread-1" });
    timer.setContext({ requestId: "hidden-render", clientUserMessageId: "client-1", outcome: "completed" });
    setNow(1200);
    timer.markAccepted();
    timer.flush();
    document.visibilityState = "hidden";
    const view = renderFixture();
    setNow(1300);
    context.observeSendTimingMessages("thread-1", view.root, view.rendered, 4);
    assert.equal(reports.length, 1);
    setNow(601000);
    assert.deepEqual(
      reports.map(row => row.body.reportPhase),
      ["receipt", "expired"],
    );
    assert.equal(reports[1].body.totalToRenderedMs, 300);
    assert.equal(reports[1].body.totalToVisibleMs, undefined);
  });
});

test("失败、慢回执与隐藏页面不补造可见耗时，授权变化后停止上报", async () => {
  await withSendTimingModule({}, ({ context, reports, document, setNow, frame }) => {
    const failed = context.beginSendTiming({ backend: "claude", threadId: "failed-thread" });
    failed.setContext({ requestId: "failed-1", outcome: "failed" });
    setNow(1200);
    failed.flush();
    assert.equal(reports.at(-1).body.totalToVisibleMs, undefined);
    assert.equal(reports.at(-1).body.totalToRenderedMs, undefined);
    let authorized = true;
    const pending = context.beginSendTiming({ backend: "antigravity", threadId: "thread-1", isCurrent: () => authorized });
    pending.setContext({ requestId: "pending-1", clientUserMessageId: "client-1", outcome: "pending" });
    pending.flush();
    const view = renderFixture();
    document.visibilityState = "hidden";
    context.observeSendTimingMessages("thread-1", view.root, view.rendered, 4);
    frame();
    frame();
    assert.equal(reports.at(-1).body.totalToVisibleMs, undefined);
    document.visibilityState = "visible";
    context.observeSendTimingMessages("thread-1", view.root, view.rendered, 4);
    const count = reports.length;
    authorized = false;
    frame();
    frame();
    assert.equal(reports.length, count);
    pending.expire();
  });
});

test("同一会话的兄弟面板渲染不能计入发起面板的发送耗时", async () => {
  await withSendTimingModule({}, ({ context }) => {
    const own = renderFixture(),
      sibling = renderFixture();
    const timer = context.beginSendTiming({ backend: "codex", threadId: "thread-1", viewRoot: { contains: root => root === own.root } });
    timer.setContext({ requestId: "own-pane", clientUserMessageId: "client-1" });
    context.observeSendTimingMessages("thread-1", sibling.root, sibling.rendered, 1);
    assert.equal(timer.snapshot().totalToRenderedMs, undefined);
    context.observeSendTimingMessages("thread-1", own.root, own.rendered, 2);
    assert.equal(timer.snapshot().totalToRenderedMs, 0);
    timer.expire();
  });
});

test("前端 send-timing 跳过非跟踪动作及缺失 requestId，且上报失败静默不抛错", async () => {
  await withSendTimingModule({ android: true }, skipped => {
    const scheduled = skipped.context.beginSendTiming({ action: "createScheduledMessage", backend: "codex" });
    scheduled.setContext({ requestId: "req-sched" });
    scheduled.flush();
    assert.equal(skipped.reports.length, 0);

    const noReqId = skipped.context.beginSendTiming({ action: "send", backend: "claude" });
    noReqId.flush();
    assert.equal(skipped.reports.length, 0);
    assert.equal(skipped.context.detectClientSurface(), "android");
  });

  await withSendTimingModule({ failReport: true }, failing => {
    const t = failing.context.beginSendTiming({ action: "create", backend: "codex" });
    t.setContext({ requestId: "req-fail-report", outcome: "completed" });
    assert.doesNotThrow(() => t.flush());
  });
});

test("离线分析脚本按 requestId 关联前后端与首输出记录并拆解各阶段瓶颈", () => {
  const baseTs = 1_796_030_000_000;
  const lines = [
    JSON.stringify({
      timestamp_ms: baseTs,
      pid: 100,
      event: "send_timing.backend",
      detail: {
        requestId: "req-codex-1",
        action: "send",
        backend: "codex",
        instanceId: "codex:local",
        outcome: "completed",
        coldStart: false,
        totalMs: 95,
        stages: {
          httpValidateMs: 1,
          receiptFlushMs: 4,
          codexReadIdentityMs: 12,
          codexTurnStartMs: 45,
          backendTotalMs: 85,
        },
      },
    }),
    JSON.stringify({
      timestamp_ms: baseTs + 20,
      pid: 100,
      event: "send_timing.client",
      detail: {
        requestId: "req-codex-1",
        action: "send",
        backend: "codex",
        instanceId: "codex:local",
        outcome: "completed",
        totalToAcceptedMs: 112,
        totalToVisibleMs: 145,
        stages: { precheckMs: 5, receiptPersistMs: 6, requestMs: 101, postSyncMs: 33 },
      },
    }),
    JSON.stringify({
      timestamp_ms: baseTs + 600,
      pid: 100,
      event: "send_timing.first_output",
      detail: {
        requestId: "req-codex-1",
        action: "send",
        backend: "codex",
        instanceId: "codex:local",
        firstEventMethod: "item/agentMessage/delta",
        sinceRequestStartMs: 620,
        sinceDispatchMs: 540,
      },
    }),
    JSON.stringify({
      timestamp_ms: baseTs + 1000,
      pid: 100,
      event: "send_timing.backend",
      detail: {
        requestId: "req-agy-1",
        action: "send",
        backend: "antigravity",
        instanceId: "antigravity:local",
        outcome: "completed",
        coldStart: true,
        confirmBy: "first_event",
        model: "gemini-2.5-pro",
        totalMs: 6200,
        stages: {
          agyAcpSpawnMs: 1200,
          agyAcpAuthenticateMs: 900,
          agyAcpSessionResumeMs: 700,
          agySetModelMs: 400,
          agySetEffortMs: 350,
          agySetModeMs: 300,
          agyWaitConfirmationMs: 2100,
          backendTotalMs: 6180,
        },
      },
    }),
    JSON.stringify({
      timestamp_ms: baseTs + 1100,
      pid: 100,
      event: "send_timing.first_output",
      detail: {
        requestId: "req-agy-1",
        action: "send",
        backend: "antigravity",
        instanceId: "antigravity:local",
        firstEventMethod: "item/reasoning/textDelta",
        sinceRequestStartMs: 6150,
        sinceDispatchMs: 2050,
      },
    }),
    // 无关事件与坏行应自动忽略
    "not-valid-json",
    JSON.stringify({ timestamp_ms: baseTs, pid: 100, event: "other.event", detail: {} }),
  ];

  const report = analyzeSendTimingLines(lines, { nowMs: baseTs + 5000 });
  assert.equal(report.totalSamples, 2);
  assert.equal(report.groups.length, 2);
  const agyGroup = report.groups.find(g => g.backend === "antigravity");
  assert.equal(agyGroup.coldStart, "cold");
  assert.equal(agyGroup.backendTotalMs.p50, 6200);
  assert.deepEqual(agyGroup.confirmBy, { first_event: 1 });

  const agyStages = report.stageBreakdowns.antigravity;
  assert.equal(agyStages[0].stage, "backend.backendTotalMs");
  assert.equal(agyStages[1].stage, "backend.agyWaitConfirmationMs");
  assert.equal(agyStages[1].mean, 2100);

  assert.equal(report.slowest[0].requestId, "req-agy-1");
  assert.equal(report.slowest[0].confirmBy, "first_event");

  // 过滤仅看 codex
  const codexOnly = analyzeSendTimingLines(lines, { backend: "codex" });
  assert.equal(codexOnly.totalSamples, 1);
  assert.equal(codexOnly.groups[0].clientVisibleMs.mean, 145);

  assert.equal(parseDurationMs("24h"), 86_400_000);
  assert.equal(parseDurationMs("30m"), 1_800_000);
  assert.equal(parseDurationMs("invalid"), null);
});

test("离线分析合并乱序渲染日志，保留队列/正文耗时及原生确认检查点", () => {
  const record = (event, detail) =>
    JSON.stringify({
      timestamp_ms: 1796368450523,
      event,
      detail: { requestId: "steer-1", action: "steerQueued", backend: "antigravity", ...detail },
    });
  const report = analyzeSendTimingLines(
    [
      record("send_timing.client", {
        reportPhase: "rendered",
        outcome: "completed",
        totalToRenderedMs: 10400,
        totalToVisibleMs: 10432,
        totalToQueueRemovedMs: 10392,
        stages: { renderMs: 4 },
      }),
      record("send_timing.checkpoint", { phase: "agy_transcript_matched", sinceRequestStartMs: 10300 }),
      record("send_timing.client", {
        reportPhase: "receipt",
        outcome: "completed",
        totalToAcceptedMs: 10392,
        stages: { requestMs: 10380 },
      }),
      record("send_timing.client", { reportPhase: "started", outcome: "unknown", stages: { precheckMs: 3 } }),
      record("send_timing.checkpoint", { phase: "agy_prompt_written", sinceRequestStartMs: 63 }),
    ],
    { action: "steerQueued" },
  );
  assert.equal(report.totalSamples, 1);
  assert.equal(report.groups[0].outcomes.completed, 1);
  assert.equal(report.groups[0].clientRenderedMs.mean, 10400);
  assert.equal(report.groups[0].clientQueueRemovedMs.mean, 10392);
  assert.equal(report.slowest[0].clientAcceptedMs, 10392);
  assert.deepEqual(
    report.slowest[0].checkpoints.map(row => row.phase),
    ["agy_prompt_written", "agy_transcript_matched"],
  );
});

test("检查点身份增量按 requestId 补齐，乱序与后续身份变化仍能还原", () => {
  const line = detail => JSON.stringify({ timestamp_ms: 1796368450523, event: "send_timing.checkpoint", detail });
  const report = analyzeSendTimingLines(
    [
      line({ requestId: "delta-1", phase: "saved", sinceRequestStartMs: 300 }),
      line({ requestId: "delta-1", phase: "new_turn", sinceRequestStartMs: 200, turnId: "turn-2", nativeSessionId: "native-1" }),
      line({
        requestId: "delta-1",
        phase: "received",
        sinceRequestStartMs: 0,
        action: "steerQueued",
        backend: "antigravity",
        instanceId: "antigravity:local",
        threadId: "thread-1",
        turnId: "turn-1",
        messageId: "queue-1",
        clientUserMessageId: "client-1",
      }),
      line({ requestId: "other", phase: "received", sinceRequestStartMs: 0, backend: "codex", threadId: "other-thread" }),
    ],
    { action: "steerQueued", instance: "antigravity:local" },
  );
  assert.equal(report.totalSamples, 1);
  const sample = report.slowest[0];
  assert.equal(sample.turnId, "turn-2");
  assert.equal(sample.threadId, "thread-1");
  assert.equal(sample.nativeSessionId, "native-1");
  assert.equal(sample.checkpoints[0].turnId, "turn-1");
  assert.equal(sample.checkpoints[2].turnId, "turn-2");
  assert.equal(sample.checkpoints[2].messageId, "queue-1");
  assert.equal(sample.checkpoints[2].clientUserMessageId, "client-1");
});
