import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { analyzeSendTimingLines, parseDurationMs } from "./analyze-send-timing.mjs";
import { buildSampleSkillQueuedMessages } from "./fixtures/logic-parity-test-helpers.mjs";
import {
  findCalls,
  findJsxOpenings,
  getJsxAttr,
  getJsxStaticAttrText,
  getMemberPath,
  getObjProp,
  hasAstNode,
  parseTsxFile,
  unwrapTsExpr,
  walkAst,
} from "./harness-ast.mjs";
import { withHarnessMocks } from "./harness-esm-loader.mjs";
import { importWorkspaceModule } from "./workspace-ts-test-loader.mjs";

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
        if (specifier.startsWith("@elves/ui/lib/")) {
          const rest = specifier.slice("@elves/ui/lib/".length);
          const candidate = path.join(REPO_ROOT, "packages/elves-ui/src/lib", rest.endsWith(".ts") ? rest : `${rest}.ts`);
          if (existsSync(candidate)) {
            return nextResolve(pathToFileURL(candidate).href, context);
          }
        }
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
        if ((specifier.startsWith("./") || specifier.startsWith("../")) && context.parentURL?.startsWith("file:")) {
          const baseDir = path.dirname(fileURLToPath(context.parentURL));
          const resolved = path.resolve(baseDir, specifier);
          if (!resolved.endsWith(".ts") && !resolved.endsWith(".js") && existsSync(resolved + ".ts")) {
            return nextResolve(pathToFileURL(resolved + ".ts").href, context);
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

function createMemoryStorage(initial = {}) {
  const records = new Map(Object.entries(initial));
  return {
    records,
    get length() {
      return records.size;
    },
    key: index => [...records.keys()][index] ?? null,
    getItem: key => (records.has(key) ? records.get(key) : null),
    setItem: (key, value) => records.set(String(key), String(value)),
    removeItem: key => records.delete(String(key)),
    clear: () => records.clear(),
  };
}

function createStubPromptModuleForTiming({ view, isComposing, buildDocFromParts = () => ({}), extractStateFromDoc, extraMethods = {} }) {
  const noop = () => {};
  return {
    mountProseMirrorPrompt: () => ({
      view,
      ...(isComposing ? { isComposing } : {}),
      getDisabled: () => false,
      setDisabled: noop,
      syncEditable: noop,
      resetState: noop,
      undo: () => false,
      redo: () => false,
      closeHistoryGroup: noop,
      destroy: noop,
    }),
    buildDocFromParts,
    extractStateFromDoc: extractStateFromDoc ?? (() => ({ text: "", skills: [], fileMentions: [], inlineQuotes: [], hasGoal: false, scheduledAtMs: null })),
    insertPmSkillAtSlash: () => null,
    insertPmFileMentionAtCaret: () => null,
    insertPmInlineQuoteAtCaret: () => null,
    removePmInlineQuoteById: () => false,
    ...extraMethods,
  };
}

function createFakeReaderTransport(handler) {
  return {
    request: async (reqPath, options = {}) => handler(reqPath, options),
    action: async (name, body, options = {}) => handler(`/api/action/${name}`, { method: "POST", body, ...options }),
    read: async (name, body, options = {}) => handler(`/api/read/${name}`, { method: "POST", body, ...options }),
  };
}

test("LP-0003：兼容 6 个旧版 elves-* 存储键（授权归属、失败输入恢复与清理、open-in 幂等回执、旧新建设置迁移）", async () => {
  const authMod = await importWorkspaceModule("apps/elves-workspace/src/workspace/runtime/authController.ts");
  const composerMod = await importWorkspaceModule("apps/elves-workspace/src/workspace/runtime/composerController.ts");
  const readerMod = await importWorkspaceModule("apps/elves-workspace/src/workspace/runtime/readerController.ts");
  const sharedMod = await importWorkspaceModule("apps/elves-workspace/src/workspace/runtime/sharedSettingsBridge.ts");

  // 1) elves-input-owner：跨授权恢复强制清理旧 sessionStorage 残留键，登出清理，本机 401 保留草稿不清理
  // 对齐旧位置 assets/harness/features/composer/draft-restore.js:112,181-192,203-212
  {
    const sessionDisk = createMemoryStorage({
      "elves-input-owner": '["dev-old",1]',
      "elves-failed-inputs": JSON.stringify([{ id: "stale-fail" }]),
      "elves-queue-edits": "[]",
    });
    const localDisk = createMemoryStorage();
    const clearCalls = [];
    const auth = authMod.createAuthController({
      transport: {
        requestJson: async reqPath => {
          if (reqPath === "/api/session") {
            return { device: { id: "dev-new", createdAtMs: 2 }, readOnly: false, capabilities: {} };
          }
          if (reqPath === "/api/logout") return { ok: true };
          return { ok: true };
        },
        isElvesClient: () => false,
      },
      clientIdStorage: localDisk,
      sessionStorage: sessionDisk,
      onClearPrivateInputs: info => {
        clearCalls.push(info);
      },
    });
    await auth.connectSession();
    assert.equal(clearCalls.length, 1, "首次连接检测到旧 elves-input-owner 不同必须触发私有输入清理");
    assert.equal(clearCalls[0].persisted, false);
    assert.equal(clearCalls[0].context.previousScope, '["dev-old",1]');
    assert.equal(sessionDisk.getItem("elves-input-owner"), '["dev-new",2]', "连接确认后必须写入新 elves-input-owner");
    assert.equal(sessionDisk.getItem("elves-failed-inputs"), null, "跨授权切换必须清理旧 elves-failed-inputs");
    assert.equal(sessionDisk.getItem("elves-queue-edits"), null, "跨授权切换必须清理旧 elves-queue-edits");

    // preserveDrafts=true 时保留 sessionStorage 私有输入键
    sessionDisk.setItem("elves-failed-inputs", JSON.stringify([{ id: "keep-me" }]));
    await auth.resetAllStoresForAuthChange("unauthorized", { preserveDrafts: true });
    assert.equal(sessionDisk.getItem("elves-input-owner"), '["dev-new",2]', "保留草稿模式不得删除 elves-input-owner");
    assert.ok(sessionDisk.getItem("elves-failed-inputs"), "保留草稿模式不得删除 elves-failed-inputs");

    // 登出后清除 elves-input-owner 与 elves-failed-inputs
    await auth.logout();
    assert.equal(sessionDisk.getItem("elves-input-owner"), null, "登出必须清除 elves-input-owner");
    assert.equal(sessionDisk.getItem("elves-failed-inputs"), null, "登出必须清除 elves-failed-inputs");
    auth.dispose();
  }

  // 2) elves-failed-inputs：搬运 05-goal-queue-compaction.case.mjs:3140-3224 断言 + 存储失败降级落盘
  {
    const legacy = {
      id: "legacy-q",
      action: "send",
      recoveryReason: "queue-edit-ended",
      payload: { threadId: "main" },
      deviceId: "dev",
      recoveryScope: '["dev",1]',
      sessionRecovery: true,
      draft: { text: "旧排队编辑已结束", skills: [], attachments: [] },
    };
    const realFailed = {
      id: "real-fail",
      action: "send",
      payload: { threadId: "main" },
      deviceId: "dev",
      recoveryScope: '["dev",1]',
      sessionRecovery: true,
      draft: { text: "真发送失败", skills: [], attachments: [] },
    };
    const otherScopeFailed = {
      id: "other-fail",
      action: "send",
      payload: { threadId: "main" },
      deviceId: "other-dev",
      recoveryScope: '["other-dev",2]',
      sessionRecovery: true,
      draft: { text: "其他授权失败稿", skills: [], attachments: [] },
    };
    const sessionDisk = createMemoryStorage({
      "elves-failed-inputs": JSON.stringify([legacy, realFailed, otherScopeFailed]),
    });
    const backingMap = new Map();
    let failBackingWrites = false;
    const composer = composerMod.createComposerController({
      transport: {
        requestJson: async () => {
          throw Object.assign(new Error("后端明确拒绝"), { code: 422, notSubmitted: true });
        },
        getAuthScope: () => '["dev",1]',
        randomId: () => "fail-fallback-1",
      },
      sessionStorage: sessionDisk,
      draftBacking: {
        get: key => backingMap.get(key) ?? null,
        set: (key, val) => {
          if (failBackingWrites) throw Object.assign(new Error("IDB quota exceeded"), { name: "QuotaExceededError" });
          backingMap.set(key, val);
        },
        remove: key => {
          backingMap.delete(key);
        },
      },
    });

    const listed = await composer.listFailedRecoveries("main");
    assert.equal(
      listed.some(item => item.id === legacy.id),
      false,
      "sessionStorage 中的旧 queue-edit-ended 应被丢弃",
    );
    assert.equal(
      listed.some(item => item.id === realFailed.id),
      true,
      "同授权有效 elves-failed-inputs 必须恢复",
    );
    assert.equal(
      listed.some(item => item.id === otherScopeFailed.id),
      false,
      "其他授权的记录不能载入当前作用域",
    );
    const storedAfterRestore = JSON.parse(sessionDisk.getItem("elves-failed-inputs") || "[]");
    assert.deepEqual(
      storedAfterRestore.map(item => item.id),
      [realFailed.id, otherScopeFailed.id],
      "清理旧 queue-edit-ended 时不得误删其他授权作用域的有效恢复记录",
    );

    // 底层存储写入失败时，小体量失败记录回退写入 elves-failed-inputs
    failBackingWrites = true;
    const outcome = await composer.submitMessage({
      creating: false,
      threadId: "main",
      backend: "codex",
      draft: { text: "降级保存的失败文本" },
    });
    assert.equal(outcome.status, "failed");
    const afterFallback = JSON.parse(sessionDisk.getItem("elves-failed-inputs") || "[]");
    assert.equal(
      afterFallback.some(item => item.id === "fail-fallback-1"),
      true,
      "底层写入失败时小体量记录须回退写入 elves-failed-inputs",
    );
    assert.equal(
      afterFallback.some(item => item.id === otherScopeFailed.id),
      true,
      "追加回退记录不得覆盖其他授权记录",
    );

    // 删除记录时同步清理 elves-failed-inputs，同时保留异授权记录
    await composer.removeFailedRecovery(realFailed.id);
    await composer.removeFailedRecovery("fail-fallback-1");
    const afterRemove = JSON.parse(sessionDisk.getItem("elves-failed-inputs") || "[]");
    assert.deepEqual(
      afterRemove.map(item => item.id),
      [otherScopeFailed.id],
      "移除本作用域失败记录后仅保留异授权记录",
    );
    composer.dispose();
  }

  // 3) elves-open-in-request-v1: 幂等回执持久化与未知结果复用（对齐 open-in.js:275-336）
  {
    const sessionDisk = createMemoryStorage();
    const sentKeys = [];
    let mode = "unknown";
    let seq = 0;
    const reader = readerMod.createReaderController({
      transport: createFakeReaderTransport(async (reqPath, opts) => {
        assert.equal(reqPath, "/api/workspace/open-in");
        sentKeys.push(opts.idempotencyKey);
        if (mode === "unknown") return { state: "accepted" };
        if (mode === "failed") return { state: "failed", result: { message: "应用不存在", code: 422 } };
        return { state: "completed", result: { target: opts.body.target, root: "E:\\repo", path: opts.body.path } };
      }),
      sessionStorage: sessionDisk,
      getAuthScope: () => '["dev-1",1]',
      randomId: () => `open-req-${++seq}`,
    });
    const identity = { scopeKey: "thread:t-1", threadId: "t-1" };
    const expectedStorageKey = `elves-open-in-request-v1:${JSON.stringify(['["dev-1",1]', "t-1", "vscode"])}`;

    await assert.rejects(reader.openInApplication(identity, "vscode"), /未能确认应用启动结果/, "结果未知时须提示未能确认应用启动结果");
    assert.equal(sessionDisk.getItem(expectedStorageKey), "open-req-1", "结果未知必须保留 elves-open-in-request-v1 幂等键");

    // 重试时复用同一 requestId，完成后删除存储键
    mode = "completed";
    const opened = await reader.openInApplication(identity, "vscode");
    assert.equal(opened.target, "vscode");
    assert.deepEqual(sentKeys, ["open-req-1", "open-req-1"], "结果未知后重试必须复用同一个幂等键");
    assert.equal(sessionDisk.getItem(expectedStorageKey), null, "明确完成后必须清除 elves-open-in-request-v1 键");

    // 明确失败后也清除键
    mode = "failed";
    await assert.rejects(reader.openInApplication(identity, "vscode"), /应用不存在/);
    assert.equal(sessionDisk.getItem(expectedStorageKey), null, "明确失败后必须清除 elves-open-in-request-v1 键");
    reader.dispose();
  }

  // 4) elves-new-chat-settings: / elves-new-chat-model: / elves-legacy-settings-migrated:（对齐 shared.js:184-274）
  {
    const scope = '["dev-mig",1]';
    const localDisk = createMemoryStorage({
      [`elves-new-chat-settings:${scope}:claude:wsl:us`]: JSON.stringify({
        version: 1,
        model: "claude-sonnet-4",
        reasoningEffort: "high",
        permissionMode: "acceptEdits",
      }),
      [`elves-new-chat-model:${scope}`]: "gpt-5-codex",
      [`elves-new-chat-settings:${scope}:broken`]: "{bad json",
    });
    const posts = [];
    const baseSharedSettings = {
      conversationWidth: 950,
      projectThreadLimit: 10,
      sessionTypes: { codex: true },
      sessionInstances: null,
      sessionFilter: "all",
      sidebar: {},
      newChat: {},
      notifications: { enabled: false, approval: false, question: false, completed: false, failed: false },
    };
    const waitForNotificationsReady = (ctrl, timeoutMs = 2000) => {
      if (ctrl.getSnapshot().notificationsReady) return Promise.resolve();
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          unsub();
          reject(new Error(`等待共享设置旧配置迁移落定超时（${timeoutMs}ms）`));
        }, timeoutMs);
        const unsub = ctrl.subscribe(() => {
          if (ctrl.getSnapshot().notificationsReady) {
            clearTimeout(timer);
            unsub();
            resolve();
          }
        });
      });
    };
    const migratedKey = `elves-legacy-settings-migrated:${scope}`;
    const origSetItem = localDisk.setItem.bind(localDisk);
    let resolveMigratedWrite = null;
    const migratedWriteDone = new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("等待 elves-legacy-settings-migrated 标记落盘超时（2000ms）")), 2000);
      resolveMigratedWrite = () => {
        clearTimeout(timer);
        resolve();
      };
    });
    localDisk.setItem = (key, value) => {
      origSetItem(key, value);
      if (key === migratedKey && value === "1") resolveMigratedWrite?.();
    };
    const shared = sharedMod.createSharedSettingsController({
      transport: createFakeReaderTransport(async (reqPath, opts) => {
        if (reqPath === "/api/settings/shared" && opts.method === "POST") {
          posts.push(opts.body);
          return {
            ok: true,
            snapshot: {
              revision: 2,
              epoch: "ep-1",
              instanceRevision: 1,
              settings: { ...baseSharedSettings, newChat: opts.body.patch.newChat },
              stored: { newChat: opts.body.patch.newChat },
            },
          };
        }
        return { ok: true };
      }),
      isConnected: () => true,
      isReadOnly: () => false,
      isSupported: () => true,
      storage: localDisk,
    });

    const firstMigrationReady = waitForNotificationsReady(shared);
    shared.applySessionSnapshot({
      scope,
      snapshot: { revision: 1, epoch: "ep-1", instanceRevision: 1, settings: baseSharedSettings, stored: {} },
      supported: true,
    });
    await Promise.all([migratedWriteDone, firstMigrationReady]);

    assert.equal(posts.length, 1, "首次连接未迁移作用域必须发起 1 次 initialize 迁移");
    assert.equal(posts[0].operation, "initialize");
    assert.deepEqual(posts[0].patch.newChat, {
      "claude:wsl:us": { model: "claude-sonnet-4", reasoningEffort: "high", permissionMode: "acceptEdits" },
      "codex:local": { model: "gpt-5-codex" },
    });
    assert.equal(localDisk.getItem(migratedKey), "1", "迁移完成后必须写入 elves-legacy-settings-migrated 标记");

    // 已迁移标记存在时，再次新建控制器连接同 scope 不得重复发送 initialize
    const posts2 = [];
    const shared2 = sharedMod.createSharedSettingsController({
      transport: createFakeReaderTransport(async (reqPath, opts) => {
        if (reqPath === "/api/settings/shared" && opts.method === "POST") posts2.push(opts.body);
        return { ok: true };
      }),
      isConnected: () => true,
      isReadOnly: () => false,
      isSupported: () => true,
      storage: localDisk,
    });
    const secondMigrationReady = waitForNotificationsReady(shared2);
    shared2.applySessionSnapshot({
      scope,
      snapshot: { revision: 2, epoch: "ep-1", instanceRevision: 1, settings: baseSharedSettings, stored: {} },
      supported: true,
    });
    await secondMigrationReady;
    await Promise.resolve();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(posts2.length, 0, "已有 elves-legacy-settings-migrated=1 时不得重复扫描迁移");
  }
});

test("LP-0334：文件不存在删除提示带 title 无重试按钮，open-in 30 秒短缓存强制复核失败或换授权自动清空（搬运 03-files 用例）", async () => {
  // 1) 实测 ContextMenu.buildAsyncSubmenuErrorItem 运行时返回值，并用 AST 核验各菜单组件无原生 DOM title 泄露
  // 对齐旧用例 03-files-subagents-filters.case.mjs:3537-3557,3681-3686 与后续去除菜单原生 title 要求
  const contextMenuMod = await loadComposerSsrModule("/../../packages/elves-ui/src/components/ContextMenu.tsx");
  const missingItem = contextMenuMod.buildAsyncSubmenuErrorItem(new Error("文件不存在或已删除"), () => {});
  assert.equal(missingItem.label, "文件不存在或已删除", "文件不存在错误应展示「文件不存在或已删除」");
  assert.equal(missingItem.title, "文件不存在或已删除", '文件不存在删除提示必须同时设置 title="文件不存在或已删除"（对齐 03-files:3556,3684）');
  assert.equal(missingItem.disabled, true, "文件不存在删除提示必须为禁用项");
  assert.equal(missingItem.onSelect, undefined, "文件不存在删除提示不得附带重试动作");

  const checkMenuNoNativeTitle = (relPath, tagPred, badExprPred, msg) => {
    const { program } = parseTsxFile(path.join(REPO_ROOT, relPath));
    const offending = findJsxOpenings(program, tagPred).some(opening => {
      const titleAttr = getJsxAttr(opening, "title");
      if (!titleAttr?.value) return false;
      if (titleAttr.value.type === "Literal") {
        return typeof titleAttr.value.value === "string" && titleAttr.value.value.trim().length > 0;
      }
      if (titleAttr.value.type !== "JSXExpressionContainer") return false;
      return hasAstNode(titleAttr.value.expression, (n, parent) => {
        if (parent?.type === "MemberExpression" && !parent.computed && parent.property === n) return false;
        if (parent?.type === "Property" && !parent.computed && parent.key === n) return false;
        const memberPath = getMemberPath(n);
        return Boolean(memberPath && badExprPred(memberPath));
      });
    });
    assert.equal(offending, false, msg);
  };
  checkMenuNoNativeTitle(
    "packages/elves-ui/src/components/ContextMenu.tsx",
    () => true,
    expr => expr === "item.title" || expr === "item.description",
    "ContextMenuPanel 不得向 DOM 渲染浏览器原生 title",
  );
  checkMenuNoNativeTitle(
    "packages/elves-ui/src/primitives/PopoverMenu.tsx",
    tag => tag === "div" || tag === "span" || tag === "button",
    expr => expr === "title" || expr === "item.description",
    "PopoverMenu 标题与描述不得渲染浏览器原生 title",
  );
  checkMenuNoNativeTitle(
    "packages/elves-ui/src/primitives/Select.tsx",
    () => true,
    expr => expr === "option.label" || expr === "option.description",
    "Select 下拉选项与描述不得渲染浏览器原生 title",
  );
  checkMenuNoNativeTitle(
    "apps/elves-workspace/src/workspace/conversation/ComposerToolbarMenus.tsx",
    (_tag, opening) => getJsxStaticAttrText(opening, "role") === "menuitemradio",
    expr => expr === "entry.displayName",
    "模型菜单选项不得渲染浏览器原生 title",
  );

  // 2) readerController 共享 30 秒短缓存：首次 peek 为 null，拉取后 30s 内命中，换授权清空，强制复核失败必须驱逐旧缓存
  // 搬运旧用例 03-files-subagents-filters.case.mjs:3688-3726
  const readerMod = await importWorkspaceModule("apps/elves-workspace/src/workspace/runtime/readerController.ts");
  let failNext = false;
  let nowMs = 100_000;
  const reader = readerMod.createReaderController({
    transport: createFakeReaderTransport(async reqPath => {
      assert.equal(reqPath, "/api/workspace/open-in-targets");
      if (failNext) throw new Error("文件不存在或已被删除");
      return {
        ok: true,
        root: "E:\\项目",
        targets: [
          { target: "vscode", label: "VS Code", available: true },
          { target: "powershell", label: "PowerShell", available: true },
        ],
      };
    }),
    now: () => nowMs,
  });
  const identity = { scopeKey: "thread:right-clicked", threadId: "right-clicked" };
  assert.equal(typeof reader.peekOpenInTargets, "function", "ReaderController 必须暴露 peekOpenInTargets 供右键子菜单零闪现读取");
  assert.equal(reader.peekOpenInTargets(identity), null, "首次未拉取前 peekOpenInTargets 为空");

  await reader.loadOpenInTargets(identity);
  const hit = reader.peekOpenInTargets(identity);
  assert.ok(hit, "拉取后 30 秒内同身份菜单即时命中短缓存");
  assert.deepEqual(
    hit.targets.map(entry => entry.target),
    ["vscode", "powershell"],
  );

  // 超过 30 秒后缓存失效
  nowMs += 30_001;
  assert.equal(reader.peekOpenInTargets(identity), null, "超过 30 秒短缓存必须自动过期");

  // 重新拉取后切换授权立即失效
  await reader.loadOpenInTargets(identity);
  assert.equal(reader.peekOpenInTargets(identity)?.targets.length, 2);
  reader.handleAuthChanged(2);
  assert.equal(reader.peekOpenInTargets(identity), null, "授权变化后必须清空旧缓存");

  // 拉取成功后强制复核失败，必须立即清除已存在的旧缓存（对应 03-files:3721-3725）
  await reader.loadOpenInTargets(identity);
  assert.equal(reader.peekOpenInTargets(identity)?.targets.length, 2);
  failNext = true;
  await assert.rejects(reader.loadOpenInTargets(identity, undefined, { force: true }), /文件不存在或已被删除/);
  assert.equal(reader.peekOpenInTargets(identity), null, "强制复核拉取失败后必须驱逐旧缓存");
  reader.dispose();
});

test("LP-0335：正文文件打开方式支持 defaultApp 规格、校验文件一致且不同文件独立保留未知启动回执（搬运 03-files 用例）", async () => {
  const openInMod = await importWorkspaceModule("apps/elves-workspace/src/workspace/shell/openInModel.ts");
  const readerMod = await importWorkspaceModule("apps/elves-workspace/src/workspace/runtime/readerController.ts");

  // 1) OPEN_IN_TARGET_SPECS 必须包含 defaultApp 规格项；非文件上下文过滤 defaultApp，文件上下文放行并保序
  const defaultSpec = openInMod.OPEN_IN_TARGET_SPECS.find(item => item.id === "defaultApp");
  assert.ok(defaultSpec, "OPEN_IN_TARGET_SPECS 必须包含 defaultApp 规格项");
  assert.equal(defaultSpec.label, "Default app");

  const sampleTargets = [
    { target: "vscode", label: "VS Code", available: true },
    { target: "defaultApp", label: "Default app", available: true },
    { target: "fileManager", label: "File Explorer", available: true },
  ];
  assert.deepEqual(
    openInMod.filterOpenInTargetsForInstance(sampleTargets, { backend: "codex", instanceId: "codex:local" }).map(t => t.target),
    ["vscode", "fileManager"],
    "非文件工作区上下文不得放行 defaultApp",
  );
  assert.deepEqual(
    openInMod.filterOpenInTargetsForInstance(sampleTargets, { backend: "codex", instanceId: "codex:local", isFile: true }).map(t => t.target),
    ["vscode", "defaultApp", "fileManager"],
    "正文文件上下文必须在 VS Code 后保留 Default app 顺序",
  );

  // 2) 搬运 03-files-subagents-filters.case.mjs:5133-5175：正文文件打开方式携带所点路径、不改写首选应用、文件不一致拒绝
  {
    const requests = [];
    const sessionDisk = createMemoryStorage();
    const localDisk = createMemoryStorage({ "existing-workspace-preference": "vscode" });
    const localDiskWrites = [];
    const trackedLocalStorage = {
      get length() {
        return localDisk.length;
      },
      key: idx => localDisk.key(idx),
      getItem: key => localDisk.getItem(key),
      setItem: (key, value) => {
        localDiskWrites.push({ op: "set", key: String(key), value: String(value) });
        localDisk.setItem(key, value);
      },
      removeItem: key => {
        localDiskWrites.push({ op: "remove", key: String(key) });
        localDisk.removeItem(key);
      },
      clear: () => {
        localDiskWrites.push({ op: "clear" });
        localDisk.clear();
      },
    };
    const prevLocalDesc = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
    const prevWindowDesc = Object.getOwnPropertyDescriptor(globalThis, "window");
    Object.defineProperty(globalThis, "localStorage", { value: trackedLocalStorage, configurable: true, writable: true });
    Object.defineProperty(globalThis, "window", {
      value: { ...(typeof globalThis.window === "object" && globalThis.window ? globalThis.window : {}), localStorage: trackedLocalStorage },
      configurable: true,
      writable: true,
    });

    let returnMismatchedPath = false;
    let inFlightSessionKeys = [];
    const reader = readerMod.createReaderController({
      transport: createFakeReaderTransport(async (reqPath, opts) => {
        requests.push({ path: reqPath, body: structuredClone(opts.body), idempotencyKey: opts.idempotencyKey });
        if (reqPath.endsWith("targets")) {
          if (returnMismatchedPath) {
            return { ok: true, root: "E:\\repo\\packages\\client", path: "other/file.ts", targets: [] };
          }
          return {
            ok: true,
            root: "E:\\repo\\packages\\client",
            path: opts.body.path,
            targets: [
              { target: "vscode", label: "VS Code", available: true },
              { target: "defaultApp", label: "Default app", available: true },
              { target: "fileManager", label: "File Explorer", available: true },
            ],
          };
        }
        // 在途校验：发起 open-in 请求期间，sessionStorage 必须已落盘文件级待确认回执键
        inFlightSessionKeys = [...sessionDisk.records.entries()];
        return { state: "completed", result: { target: opts.body.target, root: "E:\\repo\\packages\\client", path: opts.body.path } };
      }),
      sessionStorage: sessionDisk,
      getAuthScope: () => '["device",null]',
      randomId: () => "file-request",
    });

    try {
      const identity = { scopeKey: "thread:main", threadId: "main" };
      const loaded = await reader.loadOpenInTargets(identity, "src/app.ts");
      assert.deepEqual(
        loaded.targets.map(target => target.target),
        ["vscode", "defaultApp", "fileManager"],
      );
      assert.equal(loaded.targets[1].label, "Default app");
      const cachedTargets = reader.peekOpenInTargets(identity, "src/app.ts");
      assert.deepEqual(
        cachedTargets?.targets.map(target => target.target),
        ["vscode", "defaultApp", "fileManager"],
        "读取正文文件打开方式后应写入真实短缓存并保留 defaultApp 顺序",
      );

      await reader.openInApplication(identity, "defaultApp", { path: "src/app.ts" });
      assert.equal(requests.length, 2);
      assert.ok(requests.every(req => req.body.threadId === "main" && req.body.path === "src/app.ts"));
      assert.equal(requests[1].body.target, "defaultApp");
      assert.equal(inFlightSessionKeys.length, 1, "openInApplication 请求在途时必须先将文件级回执写入 sessionStorage");
      assert.ok(
        inFlightSessionKeys[0][0].startsWith(readerMod.OPEN_IN_REQUEST_STORAGE_PREFIX) &&
          inFlightSessionKeys[0][0].includes("src/app.ts") &&
          inFlightSessionKeys[0][1] === "file-request",
        "文件级回执键必须绑定目标文件路径与请求 ID",
      );
      assert.equal(localDiskWrites.length, 0, "正文文件打开过程不得向全局 localStorage 写入或改写工作区首选程序");
      assert.equal(localDisk.records.get("existing-workspace-preference"), "vscode", "原有工作区首选程序记录必须原样保留");
      assert.equal(sessionDisk.records.size, 0, "打开完成后清除待确认请求");

      returnMismatchedPath = true;
      await assert.rejects(reader.loadOpenInTargets(identity, "src/app.ts", { force: true }), /所选文件不一致/);
    } finally {
      reader.dispose();
      if (prevLocalDesc) Object.defineProperty(globalThis, "localStorage", prevLocalDesc);
      else delete globalThis.localStorage;
      if (prevWindowDesc) Object.defineProperty(globalThis, "window", prevWindowDesc);
      else delete globalThis.window;
    }
  }

  // 3) 搬运 03-files-subagents-filters.case.mjs:5177-5207：正文不同文件的打开回执分别保留，结果未知不自动重发或回退工作区
  {
    const sessionDisk = createMemoryStorage();
    const writes = [];
    const notices = [];
    let sequence = 0;
    const reader = readerMod.createReaderController({
      transport: createFakeReaderTransport(async (reqPath, opts) => {
        if (reqPath.endsWith("targets")) {
          return {
            ok: true,
            root: "E:\\repo",
            path: opts.body.path,
            targets: [{ target: "fileManager", label: "File Explorer", available: true }],
          };
        }
        writes.push([opts.body.path, opts.idempotencyKey]);
        return { state: "accepted" };
      }),
      sessionStorage: sessionDisk,
      getAuthScope: () => '["device",null]',
      randomId: () => `file-request-${++sequence}`,
    });

    const identity = { scopeKey: "thread:main", threadId: "main" };
    for (const filePath of ["src/first.ts", "./README.md"]) {
      try {
        await reader.openInApplication(identity, "fileManager", { path: filePath });
        assert.fail("结果未知时必须抛出异常提醒用户");
      } catch (error) {
        notices.push(error instanceof Error ? error.message : String(error));
      }
    }
    assert.deepEqual(writes, [
      ["src/first.ts", "file-request-1"],
      ["./README.md", "file-request-2"],
    ]);
    assert.equal(sessionDisk.records.size, 2, "不同文件必须独立保留各自 elves-open-in-request-v1 回执键");
    assert.ok(
      notices.every(value => value.includes("未能确认应用启动结果")),
      "结果未知必须提示未能确认应用启动结果",
    );
    reader.dispose();
  }
});

let lpComposerSsrServer = null;
let lpComposerSsrCacheDir = null;

async function loadComposerSsrModule(modulePath) {
  if (!lpComposerSsrServer) {
    const os = await import("node:os");
    const { createServer } = await import("vite");
    lpComposerSsrCacheDir = path.join(os.tmpdir(), `elves-vite-lpk-composer03-${process.pid}-${Date.now()}`);
    lpComposerSsrServer = await createServer({
      configFile: path.join(REPO_ROOT, "apps/elves-workspace/vite.config.ts"),
      root: path.join(REPO_ROOT, "apps/elves-workspace"),
      cacheDir: lpComposerSsrCacheDir,
      server: { middlewareMode: true, ws: false },
      appType: "custom",
      logLevel: "error",
      optimizeDeps: { noDiscovery: true },
    });
  }
  return lpComposerSsrServer.ssrLoadModule(modulePath);
}

test.after(async () => {
  if (lpComposerSsrServer) {
    await lpComposerSsrServer.close();
    lpComposerSsrServer = null;
  }
  if (lpComposerSsrCacheDir) {
    const { rmSync } = await import("node:fs");
    rmSync(lpComposerSsrCacheDir, { recursive: true, force: true });
    lpComposerSsrCacheDir = null;
  }
});

function createFakeTimerHarness() {
  let now = 0;
  let seq = 0;
  const timers = new Map();
  return {
    setTimeout(fn, ms) {
      const id = ++seq;
      timers.set(id, { id, at: now + ms, fn });
      return id;
    },
    clearTimeout(id) {
      timers.delete(id);
    },
    advance(ms) {
      const target = now + ms;
      for (;;) {
        const next = [...timers.values()].filter(t => t.at <= target).sort((a, b) => a.at - b.at)[0];
        if (!next) break;
        now = next.at;
        timers.delete(next.id);
        next.fn();
      }
      now = target;
    },
    pendingCount: () => timers.size,
  };
}

// 搬运旧用例 scripts/harness-ui-state/18-skills-effort-approval-deck.case.mjs:3088-3103 + startCompactExpandTransition 全部过渡分支
test("LP-0465：审批紧凑态恢复完整编辑区 240ms transitionend 协调与 280ms 超时兜底（搬运 18-skills-effort-approval-deck 用例）", async () => {
  const bodyMod = await loadComposerSsrModule("/src/workspace/conversation/ComposerBodyParts.tsx");
  assert.equal(typeof bodyMod.syncPromptEditorHeight, "function", "ComposerBodyParts 必须导出 syncPromptEditorHeight");
  assert.equal(typeof bodyMod.createCompactExpandTransitionController, "function", "ComposerBodyParts 必须导出 createCompactExpandTransitionController");

  // 1) 搬运 18-skills-effort-approval-deck:3088-3103：过渡锁期间被动 resize 不打断动画，用户主动输入 followEnd 立即解锁并跟手重算
  const expandingPrompt = {
    isConnected: true,
    _approvalTransitioning: true,
    scrollHeight: 120,
    scrollTop: 0,
    style: { height: "80px", overflowY: "hidden" },
  };
  bodyMod.syncPromptEditorHeight(expandingPrompt, false, { followEnd: false });
  assert.equal(expandingPrompt.style.height, "80px", "展开 240ms 过渡期间被动 resize 不得打断动画");
  assert.equal(expandingPrompt._approvalTransitioning, true);
  bodyMod.syncPromptEditorHeight(expandingPrompt, false, { followEnd: true });
  assert.equal(expandingPrompt._approvalTransitioning, false, "用户主动输入 followEnd 应立刻解除过渡锁并跟手重算高度");
  assert.equal(expandingPrompt.style.height, "120px");

  // 2) startCompactExpandTransition：锁定起点高度 -> 写目标高度 -> transitionend(height) 结束后重算并清理监听
  const makePromptEl = (rectHeight, scrollHeight) => {
    const listeners = new Map();
    const el = {
      isConnected: true,
      _approvalTransitioning: false,
      scrollHeight,
      scrollTop: 0,
      offsetHeight: rectHeight,
      style: { height: "", overflowY: "" },
      getBoundingClientRect: () => ({ height: rectHeight }),
      addEventListener(type, fn) {
        if (!listeners.has(type)) listeners.set(type, new Set());
        listeners.get(type).add(fn);
      },
      removeEventListener(type, fn) {
        listeners.get(type)?.delete(fn);
      },
      emit(type, evt) {
        for (const fn of [...(listeners.get(type) ?? [])]) fn(evt);
      },
      listenerCount: type => listeners.get(type)?.size ?? 0,
    };
    return el;
  };

  {
    const clock = createFakeTimerHarness();
    const ctrl = bodyMod.createCompactExpandTransitionController({
      setTimeout: clock.setTimeout,
      clearTimeout: clock.clearTimeout,
      matchMedia: () => ({ matches: false }),
      getComputedStyle: () => ({ getPropertyValue: () => "180px" }),
      getActiveElement: () => null,
    });
    const el = makePromptEl(24, 132);
    ctrl.startCompactExpandTransition(el);
    assert.equal(ctrl.getPhase(), "transitioning");
    assert.equal(el._approvalTransitioning, true);
    assert.equal(el.style.height, "132px", "展开过渡应设置钳位后的目标高度");
    assert.equal(el.listenerCount("transitionend"), 1, "必须注册 transitionend 监听");

    // 非 height 属性或非自身 target 的 transitionend 不得提前结束过渡
    el.emit("transitionend", { target: el, propertyName: "opacity" });
    el.emit("transitionend", { target: {}, propertyName: "height" });
    assert.equal(el._approvalTransitioning, true, "非 height / 非自身 transitionend 不得解除过渡锁");

    // 匹配 target === el && propertyName === "height" 结束过渡
    el.scrollHeight = 148;
    el.emit("transitionend", { target: el, propertyName: "height" });
    assert.equal(ctrl.getPhase(), "idle");
    assert.equal(el._approvalTransitioning, false);
    assert.equal(el.listenerCount("transitionend"), 0, "过渡结束后必须移除 transitionend 监听");
    assert.equal(clock.pendingCount(), 0, "过渡结束后必须清理 280ms 兜底定时器");
    assert.equal(el.style.height, "148px", "过渡结束后应按真实内容高度重算");
  }

  // 3) 280ms 超时兜底：未收到 transitionend 时满 280ms 自动结束并清理监听
  {
    const clock = createFakeTimerHarness();
    const ctrl = bodyMod.createCompactExpandTransitionController({
      setTimeout: clock.setTimeout,
      clearTimeout: clock.clearTimeout,
      matchMedia: () => ({ matches: false }),
      getComputedStyle: () => ({ getPropertyValue: () => "180px" }),
      getActiveElement: () => null,
    });
    const el = makePromptEl(24, 110);
    ctrl.startCompactExpandTransition(el);
    clock.advance(279);
    assert.equal(el._approvalTransitioning, true, "未满 280ms 仍应处于过渡锁");
    clock.advance(1);
    assert.equal(el._approvalTransitioning, false, "满 280ms 兜底定时器必须解除过渡锁");
    assert.equal(el.listenerCount("transitionend"), 0);
  }

  // 4) prefers-reduced-motion: reduce 直接同步重算，不锁过渡、不注册监听
  {
    const clock = createFakeTimerHarness();
    const ctrl = bodyMod.createCompactExpandTransitionController({
      setTimeout: clock.setTimeout,
      clearTimeout: clock.clearTimeout,
      matchMedia: () => ({ matches: true }),
      getComputedStyle: () => ({ getPropertyValue: () => "180px" }),
      getActiveElement: () => null,
    });
    const el = makePromptEl(24, 126);
    ctrl.startCompactExpandTransition(el);
    assert.equal(ctrl.getPhase(), "idle");
    assert.equal(el._approvalTransitioning, false);
    assert.equal(el.listenerCount("transitionend"), 0);
    assert.equal(el.style.height, "126px");
  }
});

test("LP-0469：工具栏与补全弹层 7 处无障碍 aria-label 与 modelButtonInitialLabel 初始文案分支", async () => {
  const React = (await import("react")).default;
  const { renderToStaticMarkup } = await import("react-dom/server");
  const footerMod = await loadComposerSsrModule("/src/workspace/conversation/ComposerFooterBar.tsx");
  const menusMod = await loadComposerSsrModule("/src/workspace/conversation/ComposerToolbarMenus.tsx");
  const acMod = await loadComposerSsrModule("/src/workspace/conversation/ComposerAutocompleteMenu.tsx");

  // 1) contextInfoBtn 初始 aria-label="查看上下文用量"
  const emptyContextHtml = renderToStaticMarkup(React.createElement(footerMod.ContextUsageRingButton, {}));
  assert.equal(/aria-label="查看上下文用量"/.test(emptyContextHtml), true, "无用量数据时上下文圆环初始 aria-label 必须为「查看上下文用量」");

  // 2) modelBtn 支持 modelButtonInitialLabel 兜底，且触发器 aria-label="选择模型与思考深度"
  const initModelHtml = renderToStaticMarkup(
    React.createElement(menusMod.ComposerModelEffortMenu, {
      models: [],
      selectedModelId: "",
      reasoningEffort: "",
      modelButtonInitialLabel: "正在读取模型…",
    }),
  );
  assert.equal(/aria-label="选择模型与思考深度"/.test(initModelHtml), true, "模型按钮 aria-label 必须为「选择模型与思考深度」");
  assert.equal(initModelHtml.includes("正在读取模型…"), true, "无模型时必须支持 modelButtonInitialLabel 初始文案");

  const defaultInitModelHtml = renderToStaticMarkup(
    React.createElement(menusMod.ComposerModelEffortMenu, {
      models: [],
      selectedModelId: "",
      reasoningEffort: "",
      modelButtonInitialLabel: "选择模型",
    }),
  );
  assert.equal(defaultInitModelHtml.includes("选择模型"), true, "modelButtonInitialLabel 传「选择模型」时必须渲染初始标签");

  // 3) modelMenu aria-label="模型与思考深度"（AST 精确核对 JSX 属性）
  const toolbarMenusAst = parseTsxFile(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/conversation/ComposerToolbarMenus.tsx"));
  assert.equal(
    findJsxOpenings(toolbarMenusAst.program).some(opening => getJsxStaticAttrText(opening, "aria-label") === "模型与思考深度"),
    true,
    "模型弹层 aria-label 必须为「模型与思考深度」",
  );

  // 4) skillMenu aria-label="命令与 Skill"；fileMentionMenu aria-label="工作区文件与目录"
  const slashAttrs = acMod.buildAutocompleteMenuSurfaceAttrs({ menuId: "ac-slash", isSlash: true, closing: false });
  const fileAttrs = acMod.buildAutocompleteMenuSurfaceAttrs({ menuId: "ac-file", isSlash: false, closing: false });
  assert.equal(slashAttrs["aria-label"], "命令与 Skill", "斜杠补全菜单 aria-label 必须恢复为「命令与 Skill」");
  assert.equal(fileAttrs["aria-label"], "工作区文件与目录", "@ 文件补全菜单 aria-label 必须恢复为「工作区文件与目录」");

  // 5) metricsNode / claudeUsageBtn 初始 aria-label 常量与兜底
  assert.equal(footerMod.COMPOSER_METRICS_INITIAL_ARIA_LABEL, "会话 Token 统计", "必须提供「会话 Token 统计」初始无障碍名");
  assert.equal(footerMod.CLAUDE_USAGE_INITIAL_ARIA_LABEL, "查看 Claude 账号信息", "必须提供「查看 Claude 账号信息」初始无障碍名");

  // 6) fix4 G1-A：输入 @ 展开文件补全菜单时不得因不稳定回调依赖触发 React #185 白屏（AST 检验 Hook 依赖数组）
  const isEffectHook = name =>
    name === "useEffect" || name === "useLayoutEffect" || Boolean(name?.endsWith(".useEffect")) || Boolean(name?.endsWith(".useLayoutEffect"));
  const keyHandlersAst = parseTsxFile(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/conversation/usePromptComposerKeyHandlers.ts"));
  let matchedAtHooks = 0;
  for (const call of findCalls(keyHandlersAst.program, isEffectHook)) {
    const body = call.arguments?.[0];
    const deps = unwrapTsExpr(call.arguments?.[1]);
    if (deps?.type !== "ArrayExpression") continue;
    const touchesAtSearch = hasAstNode(body, n => n.type === "Identifier" && (n.name === "activeAtQuerySegment" || n.name === "activeAtQueryValue"));
    if (!touchesAtSearch) continue;
    matchedAtHooks += 1;
    const hasUnstableDep = (deps.elements || []).some(el => {
      const p = getMemberPath(el);
      return p === "params.onSearchWorkspaceFiles" || p === "onSearchWorkspaceFiles";
    });
    assert.equal(hasUnstableDep, false, "usePromptComposerKeyHandlers 不得将 onSearchWorkspaceFiles 放入 @ 搜索 Hook 依赖数组（防 React #185）");
  }
  assert.ok(matchedAtHooks >= 1, "usePromptComposerKeyHandlers 必须命中至少 1 处 @ 搜索 Effect Hook");
  const vtAst = parseTsxFile(path.join(REPO_ROOT, "apps/elves-workspace/src/engines/virtual/VirtualizedTranscript.tsx"));
  let matchedVtHooks = 0;
  for (const call of findCalls(vtAst.program, isEffectHook)) {
    const deps = unwrapTsExpr(call.arguments?.[1]);
    if (deps?.type !== "ArrayExpression") continue;
    const depPaths = (deps.elements || []).map(el => getMemberPath(el));
    if (depPaths.includes("controller")) matchedVtHooks += 1;
    assert.equal(
      depPaths.includes("controller") && depPaths.includes("onAutoFollowChange"),
      false,
      "VirtualizedTranscript 订阅 Hook 不得同时依赖 controller 与不稳定回调 onAutoFollowChange（防 React #185）",
    );
  }
  assert.ok(matchedVtHooks >= 1, "VirtualizedTranscript 必须命中至少 1 处依赖 controller 的 Effect Hook");
});

test("阶段 4 · 4-5：reportFrameMetrics 与 frameMetricsReporter 严守 8 字段白名单（零隐私字段）、client/scene 枚举与 <= 200 条/小时滑动窗口限流", async () => {
  await withSendTimingModule({ desktop: true, now: 10_000 }, async ({ context, reports, setNow }) => {
    context.resetFrameMetricsRateLimit();

    // 1) 混入 title / text / prompt / cwd / threadId / path / username 等隐私字段时必须 100% 剥离，仅发送 event + 8 个白名单字段
    const accepted = context.reportFrameMetrics({
      version: "1.9.0-stage4",
      client: "desktop",
      scene: "stream",
      backend: "antigravity",
      totalFrames: 180,
      droppedFrames: 3,
      droppedRatio: 3 / 180,
      maxPauseMs: 28.456,
      title: "机密会话标题",
      text: "机密正文",
      prompt: "机密输入",
      cwd: "E:\\secret\\workspace",
      threadId: "th-secret-1",
      path: "C:\\Users\\secret\\a.ts",
      username: "secret-user",
    });
    assert.equal(accepted, true);
    assert.equal(reports.length, 1);
    assert.equal(reports[0].path, "/api/diagnostics/send-timing");

    const body = reports[0].body;
    const rawJson = JSON.stringify(body);
    for (const secret of ["机密会话标题", "机密正文", "机密输入", "secret\\workspace", "th-secret-1", "a.ts", "secret-user"]) {
      assert.equal(rawJson.includes(secret), false, `前端上报严禁泄露任何隐私字段: ${secret}`);
    }
    const metricKeys = Object.keys(body)
      .filter(k => k !== "event")
      .sort();
    assert.deepEqual(metricKeys, [...context.FRAME_METRICS_ALLOWED_FIELDS].slice().sort());
    assert.equal(body.event, "frame_metrics");
    assert.equal(body.client, "desktop");
    assert.equal(body.scene, "stream");
    assert.equal(body.backend, "antigravity");
    assert.equal(body.totalFrames, 180);
    assert.equal(body.droppedFrames, 3);
    assert.equal(body.maxPauseMs, 28.46);

    // 2) 非法 client / scene / droppedFrames > totalFrames 全部拦截不发送
    assert.equal(
      context.reportFrameMetrics({
        version: "1.9.0",
        client: "ios",
        scene: "stream",
        backend: "codex",
        totalFrames: 60,
        droppedFrames: 0,
        droppedRatio: 0,
        maxPauseMs: 16,
      }),
      false,
    );
    assert.equal(
      context.reportFrameMetrics({
        version: "1.9.0",
        client: "pwa",
        scene: "hover_menu",
        backend: "codex",
        totalFrames: 60,
        droppedFrames: 0,
        droppedRatio: 0,
        maxPauseMs: 16,
      }),
      false,
    );
    assert.equal(
      context.reportFrameMetrics({
        version: "1.9.0",
        client: "android",
        scene: "switch_thread",
        backend: "claude",
        totalFrames: 20,
        droppedFrames: 21,
        droppedRatio: 0.5,
        maxPauseMs: 16,
      }),
      false,
    );
    assert.equal(reports.length, 1, "非法枚举与越界帧数不得产生上报请求");

    // 3) 每小时 <= 200 条硬限流：同一 3600s 窗口内最多发出 200 条，超过 1 小时后自动恢复配额
    for (let i = 1; i < 205; i += 1) {
      setNow(10_000 + i * 100);
      context.reportFrameMetrics({
        version: "1.9.0",
        client: i % 2 === 0 ? "web" : "pwa",
        scene: i % 3 === 0 ? "toggle_panel" : "switch_thread",
        backend: "codex",
        totalFrames: 30,
        droppedFrames: 1,
        droppedRatio: 1 / 30,
        maxPauseMs: 26.2,
      });
    }
    assert.equal(reports.length, 200, "1 小时滑动窗口内硬限流上限必须严格为 200 条");

    setNow(10_000 + 3_600_000 + 500);
    const afterWindow = context.reportFrameMetrics({
      version: "1.9.0",
      client: "android",
      scene: "toggle_panel",
      backend: "claude",
      totalFrames: 45,
      droppedFrames: 0,
      droppedRatio: 0,
      maxPauseMs: 16.7,
    });
    assert.equal(afterWindow, true, "滑出 1 小时窗口后应恢复上报配额");
    assert.equal(reports.length, 201);
  });

  // 4) 验证 frameMetricsReporter 采样聚合与 WorkspaceApp 命令式订阅（零 useState / 零 useReaderStore 新增重渲染订阅）
  const reporterMod = await importWorkspaceModule("apps/elves-workspace/src/workspace/runtime/frameMetricsReporter.ts");
  const clock = createFakeTimerHarness();
  let fakeNow = 1000;
  const rafQueue = [];
  const makeTestFrameReporter = (overrides, sink) =>
    reporterMod.createFrameMetricsReporter({
      now: () => fakeNow,
      isDocumentVisible: () => true,
      setTimer: clock.setTimeout,
      clearTimer: clock.clearTimeout,
      requestFrame: cb => {
        rafQueue.push(cb);
        return rafQueue.length;
      },
      cancelFrame: () => {
        rafQueue.length = 0;
      },
      report: payload => {
        sink.push(payload);
        return true;
      },
      ...overrides,
    });
  const emitted = [];
  const reporter = makeTestFrameReporter({ getBackend: () => "codex", getVersion: () => "0.2.2", getClient: () => "desktop" }, emitted);

  reporter.notifyPanelTogglePhase("entering");
  for (const gap of [16, 16, 52, 16]) {
    fakeNow += gap;
    const batch = rafQueue.splice(0);
    for (const cb of batch) cb(fakeNow);
  }
  reporter.notifyPanelTogglePhase("idle-open");
  clock.advance(100);
  assert.equal(emitted.length, 1);
  assert.equal(emitted[0].scene, "toggle_panel");
  assert.ok(emitted[0].droppedFrames >= 2, "52ms 帧间隔应计入掉帧");
  assert.equal(emitted[0].maxPauseMs, 52);

  // 5) 回归防线（R-02 / R-03 / S-05）：未传版本不得硬编码伪造 "1.9.0"；只读态静默跳过上报；主会话流式节拍监听必须驱动 scene:"stream" 采样
  const timingMod = await importWorkspaceModule("apps/elves-workspace/src/protocol/composer/send-timing.ts");
  assert.notEqual(timingMod.resolveFrameMetricsVersion(), "1.9.0", "resolveFrameMetricsVersion 缺失运行时版本时严禁回退伪造 1.9.0");
  assert.equal(timingMod.resolveFrameMetricsVersion(""), "unknown");
  const roEmitted = [];
  const roReporter = makeTestFrameReporter(
    { getBackend: () => "claude", getVersion: () => "0.2.2", getClient: () => "web", isReadOnly: () => true },
    roEmitted,
  );
  roReporter.notifyThreadSwitched();
  for (const gap of [16, 16, 16, 16]) {
    fakeNow += gap;
    for (const cb of rafQueue.splice(0)) cb(fakeNow);
  }
  clock.advance(600);
  assert.equal(roEmitted.length, 0, "只读网页模式不得发送 frame_metrics 制造 403 噪声");
  roReporter.dispose();

  const pacerMod = await importWorkspaceModule("apps/elves-workspace/src/protocol/conversation/stream-pacer.ts");
  const streamEmitted = [];
  const streamReporter = makeTestFrameReporter({ getBackend: () => "antigravity", getVersion: () => "0.2.2", getClient: () => "desktop" }, streamEmitted);
  let mainStreamTicks = 0;
  pacerMod.registerMainStreamPacerListener("test-main-frame-metrics", () => {
    mainStreamTicks += 1;
    streamReporter.notifyStreamActivity(pacerMod.getActiveStreamPacerCount());
  });
  try {
    pacerMod.clearStreamPacer("*");
    pacerMod.syncStreamText("th-main-fm:item-1:text", "主会话流式输出帧率诊断采集验证正文内容，确保主面板节拍可真实触发上报。", { running: true });
    for (let i = 0; i < 6; i += 1) {
      fakeNow += 16.67;
      pacerMod.stepStreamPacerForTest(16.67);
      for (const cb of rafQueue.splice(0)) cb(fakeNow);
    }
    clock.advance(500);
  } finally {
    pacerMod.unregisterMainStreamPacerListener("test-main-frame-metrics");
    pacerMod.clearStreamPacer("*");
    streamReporter.dispose();
  }
  assert.ok(mainStreamTicks > 0, "主会话流式键必须触发 registerMainStreamPacerListener 回调");
  assert.equal(streamEmitted.length, 1, "主会话流式结束后必须上报 1 条 scene:'stream' 帧率样本");
  assert.equal(streamEmitted[0].scene, "stream");
  assert.equal(streamEmitted[0].version, "0.2.2");
  reporter.dispose();
});

// 搬运旧用例 scripts/harness-ui-state/10-workspace-metrics-prosemirror.case.mjs:3963-3986 + 行内粘贴/上限提示 + 异步折叠回退守卫
test("LP-0471：撤销重做不强滚底、粘贴解析行内芯片与上限提示、超长粘贴折叠跳过回退守卫（搬运 10-workspace-metrics 用例）", async () => {
  const bodyMod = await loadComposerSsrModule("/src/workspace/conversation/ComposerBodyParts.tsx");
  const handlersMod = await loadComposerSsrModule("/src/workspace/conversation/usePromptComposerHandlers.ts");

  // 1) 搬运 10-workspace-metrics-prosemirror:3963-3986：8 类事件判定 followEnd
  assert.equal(typeof bodyMod.shouldFollowEndForPromptInput, "function", "ComposerBodyParts 必须导出 shouldFollowEndForPromptInput");
  for (const event of [
    { inputType: "insertText" },
    { inputType: "insertParagraph" },
    { key: "Enter" },
    { type: "paste" },
    { inputType: "insertCompositionText", isComposing: true },
    { type: "compositionend" },
    { inputType: "historyUndo" },
    { inputType: "historyRedo" },
  ]) {
    assert.equal(
      bodyMod.shouldFollowEndForPromptInput(event),
      !["historyUndo", "historyRedo"].includes(event.inputType),
      `跟随请求须区分实际编辑与恢复历史：${JSON.stringify(event)}`,
    );
  }

  // 撤销时即使溢出也不得覆盖用户当前 scrollTop
  const overflowEl = {
    isConnected: true,
    scrollHeight: 320,
    scrollTop: 55,
    selectionStart: 20,
    selectionEnd: 20,
    value: "a".repeat(20),
    style: { height: "180px", overflowY: "auto" },
  };
  bodyMod.syncPromptEditorHeight(overflowEl, false, {
    followEnd: bodyMod.shouldFollowEndForPromptInput({ inputType: "historyUndo" }),
    text: overflowEl.value,
    isFocused: true,
    selectionAtEnd: true,
  });
  assert.equal(overflowEl.scrollTop, 55, "historyUndo 必须保留已恢复的滚动位置，不得强滚到底部");

  // 2) 粘贴行内 Skill / @文件提及 / 行内短引用及上限提示 + Ctrl+Shift+V 纯文本粘贴
  assert.equal(typeof handlersMod.applyPastedInlineMentions, "function", "usePromptComposerHandlers 必须导出 applyPastedInlineMentions");
  assert.equal(typeof handlersMod.applyPastedCodexSkills, "function", "usePromptComposerHandlers 必须导出 applyPastedCodexSkills");

  const skillNotices = [];
  const dupRes = handlersMod.applyPastedCodexSkills(
    { skills: [{ name: "alpha", path: "/skills/alpha/SKILL.md" }] },
    {
      existingSkills: [{ name: "alpha", path: "/skills/alpha/SKILL.md" }],
      onNotice: (message, isError) => skillNotices.push({ message, isError: Boolean(isError) }),
    },
  );
  assert.equal(dupRes.handled, true);
  assert.equal(skillNotices[0]?.message, "已选择该 Skill");

  const fullSkills = Array.from({ length: 16 }, (_, i) => ({ name: `s${i}`, path: `/skills/s${i}/SKILL.md` }));
  const overflowNotices = [];
  const inlineRes = handlersMod.applyPastedInlineMentions(
    {
      skills: [{ name: "s16", path: "/skills/s16/SKILL.md" }],
      fileMentions: Array.from({ length: 33 }, (_, i) => ({ path: `src/f${i}.ts` })),
      inlineQuotes: Array.from({ length: 11 }, (_, i) => ({ id: `q${i}`, kind: "message", text: `quote-${i}` })),
    },
    {
      existingSkills: fullSkills,
      existingFileMentions: [],
      existingInlineQuotes: [],
      onNotice: (message, isError) => overflowNotices.push({ message, isError: Boolean(isError) }),
    },
  );
  assert.equal(inlineRes.handled, true);
  assert.ok(
    overflowNotices.some(n => n.message === "最多选择 16 项 Skill" && n.isError),
    "超出 16 项 Skill 必须提示上限",
  );
  assert.ok(
    overflowNotices.some(n => n.message === "单条消息最多提及 32 个工作区文件或目录" && n.isError),
    "超出 32 个文件提及必须提示上限",
  );
  assert.ok(
    overflowNotices.some(n => n.message === "单条消息最多插入 10 处行内短引用" && n.isError),
    "超出 10 处行内短引用必须提示上限",
  );

  // 目标与定时标记粘贴回退校验：有效未来时间触发 onSetScheduledAt，过期时间/无能力/引用互斥给出提示
  const badgeNotices = [];
  const appliedBadges = [];
  const validFuture = Date.now() + 3600_000;
  handlersMod.applyPastedInlineMentions(
    { hasGoal: true, inlineQuotes: [{ id: "q-x", kind: "message", text: "冲突引用" }] },
    { onSetGoalMode: v => appliedBadges.push({ goal: v }), onNotice: (msg, isErr) => badgeNotices.push({ msg, isErr }) },
  );
  assert.ok(badgeNotices.some(n => n.msg.includes("目标模式暂不支持附带引用") && n.isErr));
  handlersMod.applyPastedInlineMentions(
    { scheduledAtMs: Date.now() - 10_000 },
    { onSetScheduledAt: v => appliedBadges.push({ sched: v }), onNotice: (msg, isErr) => badgeNotices.push({ msg, isErr }) },
  );
  assert.ok(badgeNotices.some(n => n.msg.includes("定时时间已过期或超出 24 小时范围") && n.isErr));
  handlersMod.applyPastedInlineMentions(
    { scheduledAtMs: validFuture },
    {
      allowScheduledBadge: false,
      onSetScheduledAt: v => appliedBadges.push({ sched: v }),
      onNotice: (msg, isErr) => badgeNotices.push({ msg, isErr }),
    },
  );
  assert.ok(badgeNotices.some(n => n.msg.includes("当前会话暂不支持定时发送") && n.isErr));
  handlersMod.applyPastedInlineMentions(
    { hasGoal: true },
    { onSetGoalMode: v => appliedBadges.push({ goal: v }), onNotice: (msg, isErr) => badgeNotices.push({ msg, isErr }) },
  );
  handlersMod.applyPastedInlineMentions(
    { scheduledAtMs: validFuture },
    { onSetScheduledAt: v => appliedBadges.push({ sched: v }), onNotice: (msg, isErr) => badgeNotices.push({ msg, isErr }) },
  );
  assert.deepEqual(appliedBadges, [{ goal: true }, { sched: validFuture }]);

  // indexKnownSkillsByPath 键须与 skill-path.js::skillIdentity 严格一致，确保粘贴时可命中目录元信息
  const { skillIdentity } = await import("../assets/harness/skill-path.js");
  const knownSkillMap = handlersMod.indexKnownSkillsByPath([
    { kind: "skill", name: "review", path: "antigravity-skill:review", displayName: "Review", backend: "antigravity" },
  ]);
  assert.equal(
    knownSkillMap.get(skillIdentity({ name: "review", path: "antigravity-skill:review" }))?.displayName,
    "Review",
    "indexKnownSkillsByPath 键格式须与 skillIdentity 一致",
  );

  // Ctrl+V 在 Text 节点 target 或缺少 target.closest 时须通过 parentElement / getPmHost 定位到 ProseMirror 宿主
  {
    const bridgeMod = await loadComposerSsrModule("/src/workspace/conversation/prosemirrorPromptBridge.ts");
    const pmPromptMod = await import("../assets/harness/features/composer/prosemirror-prompt.js");
    const fakeHost = {
      nodeType: 1,
      dataset: {},
      classList: { toggle() {} },
      setAttribute() {},
      getAttribute: () => "false",
      addEventListener() {},
      removeEventListener() {},
      contains: () => true,
      blur() {},
    };
    const pastedCalls = [];
    const fakePmModule = createStubPromptModuleForTiming({
      view: {
        state: { doc: { content: { size: 2 }, descendants() {} }, selection: { from: 1, to: 1, empty: true } },
        isDestroyed: false,
        focus() {},
        destroy() {},
      },
      buildDocFromParts: pmPromptMod.buildDocFromParts,
      extractStateFromDoc: pmPromptMod.extractStateFromDoc,
      extraMethods: {
        pastePmCodexSkills: (_el, parsed, knownById) => {
          pastedCalls.push({ kind: "skill", parsed, knownSize: knownById.size });
          return { handled: true, inserted: 1, duplicateCount: 0, overflowed: false, skippedOnly: false };
        },
      },
    });
    const bridge = bridgeMod.createProseMirrorPromptBridge(fakePmModule);
    const editorHandle = bridge.createPromptEditor({
      element: fakeHost,
      placeholder: "",
      readOnly: false,
      disabled: false,
      allowSkills: true,
      allowedSkillBackend: "codex",
      sendShortcut: "ctrl_enter",
      initialSnapshot: { text: "", skills: [], fileMentions: [], inlineQuotes: [], hasGoal: false, scheduledAtMs: null },
      onDocChanged() {},
    });
    try {
      const coordTextNode = handlersMod.createLocalPasteCoordinator({
        getBridge: () => null,
        getAttachments: () => [],
        isDisabled: () => false,
        isLocked: () => false,
        isReading: () => false,
        setReading() {},
        getVersion: () => 1,
        getBackend: () => "codex",
        getPmHost: () => fakeHost,
        getKnownSkillsById: () => knownSkillMap,
        onAddAttachments() {},
      });
      const handledFromTextNode = coordTextNode.handlePaste({
        target: { nodeType: 3, parentElement: { closest: () => null } },
        clipboardData: {
          files: [],
          getData: type => (type === "text/plain" ? "[$demo](/skills/demo/SKILL.md)" : ""),
        },
        preventDefault() {},
      });
      assert.equal(handledFromTextNode, true);
      assert.equal(pastedCalls.length, 1, "Text 节点 target 须通过 getPmHost 走 ProseMirror AST 粘贴而非落入丢引用回退分支");
      assert.equal(pastedCalls[0].knownSize, 1);
    } finally {
      editorHandle.destroy();
    }
  }

  // Ctrl+Shift+V 250ms 纯文本粘贴窗期内跳过 Codex Skill 还原
  {
    const pastedSkills = [];
    const coordPlain = handlersMod.createLocalPasteCoordinator({
      getBridge: () => null,
      getAttachments: () => [],
      isDisabled: () => false,
      isLocked: () => false,
      isReading: () => false,
      setReading() {},
      getVersion: () => 1,
      getBackend: () => "codex",
      onAddAttachments() {},
      onSelectSkillItem: skill => pastedSkills.push(skill),
    });
    coordPlain.handleShortcut({ ctrlKey: true, shiftKey: true, altKey: false, key: "V", repeat: false });
    const handledPlain = coordPlain.handlePaste({
      clipboardData: {
        files: [],
        getData: type => (type === "text/plain" ? "[$demo](/skills/demo/SKILL.md)" : ""),
      },
      preventDefault() {},
    });
    assert.equal(handledPlain, false, "Ctrl+Shift+V 短窗期内必须按字面纯文本粘贴，不还原 Skill 芯片");
    assert.equal(pastedSkills.length, 0);
  }

  // 3) 超长粘贴异步折叠被跳过时的回退插入守卫（含 allowEdit / editingMessage / version / editingQueued / isDisposed / sameText）
  const longText = "x".repeat(17 * 1024);
  const runFoldFallbackScenario = async ({ mutateAfterStart = null } = {}) => {
    let version = 1;
    let editingQueued = null;
    let editingMessage = { id: "m1" };
    let disposed = false;
    let readOnly = false;
    let disabled = false;
    let text = "hello world";
    let selection = { start: 5, end: 5 };
    const fallbacks = [];
    const coord = handlersMod.createLocalPasteCoordinator({
      getBridge: () => null,
      getAttachments: () => Array.from({ length: 16 }, (_, i) => ({ id: `f${i}`, kind: "file", name: `f${i}.txt` })),
      isDisabled: () => disabled,
      isLocked: () => false,
      isReading: () => false,
      setReading() {},
      getVersion: () => version,
      allowFileInputs: () => true,
      allowEdit: () => true,
      getEditingMessage: () => editingMessage,
      getEditingQueued: () => editingQueued,
      isDisposed: () => disposed,
      isReadOnly: () => readOnly,
      getText: () => text,
      getSelection: () => selection,
      onAddAttachments() {},
      onFallbackInsertText: (inserted, range) => fallbacks.push({ inserted, range }),
      foldPastedTextImpl: async () => {
        await Promise.resolve();
        return { handled: false };
      },
    });
    const handled = coord.handlePaste({
      clipboardData: {
        files: [],
        getData: type => (type === "text/plain" ? longText : ""),
      },
      preventDefault() {},
    });
    assert.equal(handled, true);
    if (mutateAfterStart) {
      mutateAfterStart({
        bumpVersion: () => {
          version += 1;
        },
        setEditingQueued: v => {
          editingQueued = v;
        },
        setEditingMessage: v => {
          editingMessage = v;
        },
        setDisposed: v => {
          disposed = v;
        },
        setReadOnly: v => {
          readOnly = v;
        },
        setDisabled: v => {
          disabled = v;
        },
        setTextAndSelection: (t, sel) => {
          text = t;
          selection = sel;
        },
      });
    }
    await new Promise(resolve => setTimeout(resolve, 10));
    return fallbacks;
  };

  // 正常未变化：按原始选区 [5, 5] 回退插入
  const okFallbacks = await runFoldFallbackScenario();
  assert.equal(okFallbacks.length, 1, "折叠跳过且状态未变时必须回退插入原文本");
  assert.deepEqual(okFallbacks[0].range, { start: 5, end: 5, sameText: true });

  // 期间用户继续打字：按最新光标位置插入，不覆写新内容
  const typedFallbacks = await runFoldFallbackScenario({
    mutateAfterStart: api => api.setTextAndSelection("hello NEW world", { start: 9, end: 9 }),
  });
  assert.equal(typedFallbacks.length, 1);
  assert.deepEqual(typedFallbacks[0].range, { start: 9, end: 9, sameText: false });

  // 任意守卫变化（切会话代次 / 切排队编辑 / allowEdit 下切消息编辑 / disposed / readOnly / disabled）全部拦截
  for (const [label, mutator] of [
    ["切会话代次", api => api.bumpVersion()],
    ["切排队编辑", api => api.setEditingQueued({ id: "q1" })],
    ["allowEdit 切消息编辑", api => api.setEditingMessage({ id: "m2" })],
    ["已销毁", api => api.setDisposed(true)],
    ["只读", api => api.setReadOnly(true)],
    ["禁用", api => api.setDisabled(true)],
  ]) {
    const blocked = await runFoldFallbackScenario({ mutateAfterStart: mutator });
    assert.equal(blocked.length, 0, `${label} 时必须阻止异步折叠回退插入`);
  }
});

test("LP-0499：上下文占用圆环 7 项指针/键盘交互（mouse-only 300ms 悬停、120ms 移出宽限、键盘 focus 即时开、防抢焦）", async () => {
  const footerMod = await loadComposerSsrModule("/src/workspace/conversation/ComposerFooterBar.tsx");
  assert.equal(typeof footerMod.createContextUsageInteractionController, "function", "ComposerFooterBar 必须导出 createContextUsageInteractionController");
  assert.equal(footerMod.CONTEXT_RING_HOVER_DELAY_MS, 300);
  assert.equal(footerMod.CONTEXT_RING_LEAVE_DELAY_MS, 120);

  const clock = createFakeTimerHarness();
  let open = false;
  let modality = "pointer";
  let triggerFocused = false;
  let promptFocused = false;
  const ctrl = footerMod.createContextUsageInteractionController({
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
    getOpen: () => open,
    setOpen: next => {
      open = next;
    },
    getInputModality: () => modality,
    isTriggerFocused: () => triggerFocused,
    isPromptFocused: () => promptFocused,
  });

  // 1) 触屏 pointerType !== "mouse" 不启动 hover 计时
  ctrl.onPointerEnter({ pointerType: "touch" });
  clock.advance(500);
  assert.equal(open, false, "触屏 pointerenter 绝不得启动 hover 悬停计时");

  // 2) 鼠标 300ms 悬停打开 + 120ms 离开宽限 + 移入气泡取消关闭
  ctrl.onPointerEnter({ pointerType: "mouse" });
  ctrl.onPointerMove({ pointerType: "mouse" });
  clock.advance(299);
  assert.equal(open, false, "悬停未满 300ms 不得打开");
  clock.advance(1);
  assert.equal(open, true, "鼠标悬停满 300ms 必须打开气泡");

  ctrl.onPointerLeave();
  clock.advance(60);
  assert.equal(open, true, "移出未满 120ms 宽限期内应保持打开");
  ctrl.onTooltipPointerEnter();
  clock.advance(200);
  assert.equal(open, true, "鼠标移入气泡应取消 120ms 关闭计时");
  ctrl.onTooltipPointerLeave();
  clock.advance(119);
  assert.equal(open, true);
  clock.advance(1);
  assert.equal(open, false, "移出气泡满 120ms 必须关闭");

  // 3) 键盘 Tab 聚焦即时打开（DESIGN.md 第 57 条），失焦关闭；指针模态 focus 不打开
  modality = "pointer";
  triggerFocused = true;
  ctrl.onFocus();
  assert.equal(open, false, "指针模态 focus 不得打开气泡");

  modality = "keyboard";
  ctrl.onFocus();
  assert.equal(open, true, "键盘模态 focus 必须 0ms 即时打开气泡");
  ctrl.onPointerLeave();
  clock.advance(200);
  assert.equal(open, true, "键盘聚焦期间鼠标移出不得关闭气泡");
  triggerFocused = false;
  ctrl.onBlur();
  clock.advance(120);
  assert.equal(open, false, "非固定态失焦后必须关闭气泡");

  // 4) 点击固定与再次点击关闭
  ctrl.onClick();
  assert.equal(open, true);
  ctrl.onPointerLeave();
  ctrl.onBlur();
  clock.advance(300);
  assert.equal(open, true, "点击固定后移出和失焦不得自动关闭");
  ctrl.onClick();
  assert.equal(open, false, "固定态再次点击必须关闭");

  // 5) pointerdown：编辑器获焦时主指针左键防抢焦
  let prevented = false;
  promptFocused = true;
  ctrl.onPointerDown({
    isPrimary: true,
    button: 0,
    preventDefault() {
      prevented = true;
    },
  });
  assert.equal(prevented, true, "焦点在输入框时主指针按下圆环必须 preventDefault 防抢焦");
  ctrl.dispose();
});

// 长期回归：防止 Base UI PopoverTrigger 的 useClick 与受控 hover/focus 态冲突导致“点击固定”反被关闭，
// 以及防止 FloatingFocusManager 抢走 #prompt / 触发器焦点或在 body 获焦悬停关闭时异常回焦圆环。
test("LP-0499：真实无头 Chromium 验收上下文气泡悬停/聚焦/点击固定与不抢焦行为", async () => {
  const [
    { mkdirSync, mkdtempSync, readFileSync: readLocalFile, rmSync, writeFileSync },
    { default: http },
    { default: reactPlugin },
    { build: viteBuild },
    { launchHeadlessBrowser, waitForPageCondition },
    { findHeadlessBrowserExecutable },
    { serveHarnessStaticAsset },
  ] = await Promise.all([
    import("node:fs"),
    import("node:http"),
    import("@vitejs/plugin-react"),
    import("vite"),
    import("./harness-browser-cdp.mjs"),
    import("./harness-browser-launcher.mjs"),
    import("./harness-browser-static-server.mjs"),
  ]);
  const exePath = await findHeadlessBrowserExecutable();
  assert.ok(exePath, "需要本机可用 Chromium / Edge 运行上下文气泡真实浏览器回归测试");
  const workspaceRoot = path.join(REPO_ROOT, "apps/elves-workspace");
  const uiPackageSrc = path.join(REPO_ROOT, "packages/elves-ui/src");
  const tempRoot = path.join(REPO_ROOT, "temp");
  mkdirSync(tempRoot, { recursive: true });
  const tmpDir = mkdtempSync(path.join(tempRoot, "context-ring-test-"));
  const entryPath = path.join(tmpDir, "entry.tsx");
  const outDir = path.join(tmpDir, "dist");
  const footerImport = path.join(workspaceRoot, "src/workspace/conversation/ComposerFooterBar.tsx").replaceAll("\\", "/");
  writeFileSync(
    entryPath,
    `import React from "react";
import { createRoot } from "react-dom/client";
import { ContextUsageRingButton } from "${footerImport}";

document.addEventListener("pointerdown", () => {
  document.documentElement.dataset.inputModality = "pointer";
}, true);
document.addEventListener("keydown", (e) => {
  if (e.key === "Tab" || e.key === "Escape" || e.key === "Enter" || e.key === " ") {
    document.documentElement.dataset.inputModality = "keyboard";
  }
}, true);

createRoot(document.getElementById("root")!).render(
  <div style={{ padding: 200 }}>
    <textarea id="prompt" className="prompt-editor" aria-label="prompt" />
    <div id="blank" style={{ width: 80, height: 40, marginTop: 12 }}>blank</div>
    <div style={{ marginLeft: 300 }}>
      <ContextUsageRingButton
        contextWindowInfo={{
          modelContextWindow: 600000,
          last: { totalTokens: 120100 },
        }}
      />
    </div>
  </div>
);
`,
    "utf8",
  );

  const html = `<!doctype html>
<html lang="zh-CN" data-theme="dark">
<head>
  <meta charset="UTF-8">
  <title>Context Ring Test</title>
  <link rel="stylesheet" href="/style.css">
  <link rel="stylesheet" href="/app/workspace-islands.css">
  <script>
    (() => {
      const nativeSetTimeout = window.setTimeout.bind(window);
      const nativeClearTimeout = window.clearTimeout.bind(window);
      let virtualNow = 0;
      let nextId = 100000;
      const entries = new Map();
      window.setTimeout = function patchedSetTimeout(fn, delay = 0, ...args) {
        const ms = Number(delay) || 0;
        if (typeof fn !== "function" || ms < 50) {
          return nativeSetTimeout(fn, delay, ...args);
        }
        const id = ++nextId;
        entries.set(id, { id, fn, args, delay: ms, fireAt: virtualNow + ms });
        return id;
      };
      window.clearTimeout = function patchedClearTimeout(id) {
        if (entries.delete(id)) return;
        nativeClearTimeout(id);
      };
      window.__timerControl = {
        hasDelay(delay) {
          for (const item of entries.values()) {
            if (item.delay === delay) return true;
          }
          return false;
        },
        pendingDelays() {
          return [...entries.values()].map(item => item.delay);
        },
        advance(ms) {
          const target = virtualNow + Math.max(0, Number(ms) || 0);
          while (true) {
            let next = null;
            for (const item of entries.values()) {
              if (item.fireAt <= target && (!next || item.fireAt < next.fireAt || (item.fireAt === next.fireAt && item.id < next.id))) {
                next = item;
              }
            }
            if (!next) break;
            entries.delete(next.id);
            virtualNow = next.fireAt;
            next.fn(...next.args);
          }
          virtualNow = target;
          return new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
        },
      };
    })();
  </script>
</head>
<body>
  <div id="root"></div>
  <script src="/bundle.js"></script>
</body>
</html>`;

  let browser = null;
  let server = null;
  const prevNodeEnv = process.env.NODE_ENV;
  try {
    process.env.NODE_ENV = "production";
    await viteBuild({
      mode: "production",
      configFile: false,
      root: workspaceRoot,
      logLevel: "error",
      plugins: [reactPlugin()],
      resolve: {
        alias: [
          { find: "@", replacement: path.resolve(workspaceRoot, "./src") },
          { find: /^@elves\/ui\/styles\/(.*)$/, replacement: `${path.resolve(uiPackageSrc, "styles")}/$1` },
          { find: /^@elves\/ui\/lib\/(.*)$/, replacement: `${path.resolve(uiPackageSrc, "lib")}/$1` },
          { find: "@elves/ui", replacement: path.resolve(uiPackageSrc, "index.ts") },
        ],
      },
      define: { "process.env.NODE_ENV": '"production"' },
      build: {
        outDir,
        emptyOutDir: true,
        minify: false,
        lib: { entry: entryPath, formats: ["iife"], name: "ContextRingTest", fileName: () => "bundle.js" },
      },
    });
    server = http.createServer(async (req, res) => {
      const reqUrl = (req.url || "/").split("?")[0];
      if (reqUrl === "/") {
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
        res.end(html);
        return;
      }
      if (reqUrl === "/bundle.js") {
        res.writeHead(200, { "Content-Type": "application/javascript; charset=utf-8" });
        res.end(readLocalFile(path.join(outDir, "bundle.js")));
        return;
      }
      await serveHarnessStaticAsset(res, reqUrl);
    });
    await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
    const port = server.address().port;
    browser = await launchHeadlessBrowser(exePath, { width: 1000, height: 700, prefix: "elves-context-ring-" });
    const cdp = browser.cdp;
    await cdp.navigateAndWaitLoad(`http://127.0.0.1:${port}/`);
    await waitForPageCondition(
      cdp,
      `Boolean(document.querySelector('[data-role="context-usage-ring"]') && document.querySelector("#prompt") && document.querySelector("#blank"))`,
      { timeoutMs: 7000 },
    );
    const waitForFrames = () => cdp.eval(`new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))`);
    const advanceTimers = ms => cdp.eval(`window.__timerControl.advance(${Number(ms)})`);
    const waitForOpen = () =>
      waitForPageCondition(
        cdp,
        `(() => {
          const p = document.querySelector('[data-role="context-usage-popover"]');
          return Boolean(p && !p.hasAttribute("data-ending-style"));
        })()`,
        { timeoutMs: 5000 },
      );
    const waitForClosed = () => waitForPageCondition(cdp, `!document.querySelector('[data-role="context-usage-popover"]')`, { timeoutMs: 5000 });
    const box = sel =>
      cdp.eval(
        `(() => { const el = document.querySelector(${JSON.stringify(sel)}); if (!el) return null; const r = el.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; })()`,
      );
    const move = (x, y) => cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", x, y });
    const click = async (x, y) => {
      await cdp.send("Input.dispatchMouseEvent", { type: "mousePressed", x, y, button: "left", clickCount: 1 });
      await cdp.send("Input.dispatchMouseEvent", { type: "mouseReleased", x, y, button: "left", clickCount: 1 });
    };
    const pressKey = async (key, code, vk, text) => {
      await cdp.send("Input.dispatchKeyEvent", {
        type: text ? "keyDown" : "rawKeyDown",
        key,
        code,
        windowsVirtualKeyCode: vk,
        nativeVirtualKeyCode: vk,
        ...(text ? { text, unmodifiedText: text } : {}),
      });
      await cdp.send("Input.dispatchKeyEvent", { type: "keyUp", key, code, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk });
    };
    const readState = () =>
      cdp.eval(`(() => {
        const p = document.querySelector('[data-role="context-usage-popover"]');
        return {
          present: Boolean(p),
          ending: p?.hasAttribute("data-ending-style") || false,
          active: document.activeElement?.getAttribute?.("data-role") || document.activeElement?.id || document.activeElement?.tagName || "",
        };
      })()`);

    const ring = await box('[data-role="context-usage-ring"]');
    const prompt = await box("#prompt");
    const blank = await box("#blank");
    const reset = async () => {
      await click(prompt.x, prompt.y);
      await move(10, 10);
      await advanceTimers(500);
      await waitForClosed();
      await waitForPageCondition(cdp, `document.activeElement?.id === "prompt"`, { timeoutMs: 5000 });
    };

    // 1) 悬停打开（不抢 #prompt 焦点）后点击圆环必须转为固定，移出不关闭，再次点击关闭
    await reset();
    await move(ring.x, ring.y);
    await waitForPageCondition(cdp, `window.__timerControl.hasDelay(300)`, { timeoutMs: 5000 });
    await advanceTimers(299);
    assert.equal((await readState()).present, false, "悬停未满 300ms 前不得提前弹出气泡");
    await advanceTimers(1);
    await waitForOpen();
    let state = await readState();
    assert.equal(state.present, true);
    assert.equal(state.active, "prompt", "悬停打开不得抢走 #prompt 焦点");
    await click(ring.x, ring.y);
    await advanceTimers(300);
    state = await readState();
    assert.equal(state.present, true, "悬停打开后点击圆环必须转为固定，不得淡出关闭");
    assert.equal(state.ending, false);
    assert.equal(state.active, "prompt", "点击固定不得抢走 #prompt 焦点");
    await move(10, 10);
    await advanceTimers(400);
    state = await readState();
    assert.equal(state.present, true, "固定态移开鼠标不得自动关闭");
    await click(ring.x, ring.y);
    await waitForClosed();
    state = await readState();
    assert.equal(state.present, false, "固定态再次点击圆环必须关闭");

    // 2) 悬停移出宽限期内点击圆环仍必须固定，点击外部关闭
    await reset();
    await move(ring.x, ring.y);
    await waitForPageCondition(cdp, `window.__timerControl.hasDelay(300)`, { timeoutMs: 5000 });
    await advanceTimers(300);
    await waitForOpen();
    await move(10, 10);
    await waitForPageCondition(cdp, `window.__timerControl.hasDelay(120)`, { timeoutMs: 5000 });
    await advanceTimers(40);
    await click(ring.x, ring.y);
    await advanceTimers(300);
    state = await readState();
    assert.equal(state.present, true, "移出宽限期内点击圆环必须固定");
    assert.equal(state.ending, false);
    await click(blank.x, blank.y);
    await waitForClosed();
    state = await readState();
    assert.equal(state.present, false, "点击外部必须关闭固定气泡");

    // 3) 键盘聚焦即时打开且焦点留在圆环上；Enter 固定、移开不关、再按 Enter 关闭；鼠标点击亦可固定
    await move(10, 10);
    await cdp.eval(`document.documentElement.dataset.inputModality = "keyboard"; document.querySelector('[data-role="context-usage-ring"]').focus();`);
    await waitForOpen();
    state = await readState();
    assert.equal(state.present, true);
    assert.equal(state.active, "context-usage-ring", "键盘聚焦打开时焦点必须留在触发器上");
    await pressKey("Enter", "Enter", 13, "\r");
    await advanceTimers(250);
    state = await readState();
    assert.equal(state.present, true, "键盘聚焦打开后按 Enter 必须转为固定");
    assert.equal(state.ending, false);
    assert.equal(state.active, "context-usage-ring");
    await pressKey("Enter", "Enter", 13, "\r");
    await waitForClosed();
    state = await readState();
    assert.equal(state.present, false, "固定态再按 Enter 必须关闭");
    await cdp.eval(
      `document.activeElement?.blur(); document.documentElement.dataset.inputModality = "keyboard"; document.querySelector('[data-role="context-usage-ring"]').focus();`,
    );
    await waitForOpen();
    await click(ring.x, ring.y);
    await advanceTimers(300);
    state = await readState();
    assert.equal(state.present, true, "键盘聚焦打开后鼠标点击必须转为固定");
    assert.equal(state.ending, false);
    await move(10, 10);
    await advanceTimers(400);
    assert.equal((await readState()).present, true);

    // 4) 快速点击固定后按 Esc 关闭且焦点留在 #prompt
    await reset();
    await move(ring.x, ring.y);
    await waitForPageCondition(cdp, `window.__timerControl.hasDelay(300)`, { timeoutMs: 5000 });
    await advanceTimers(50);
    await click(ring.x, ring.y);
    await waitForOpen();
    assert.equal((await readState()).active, "prompt");
    const pop = await box('[data-role="context-usage-popover"]');
    await click(pop.x, pop.y);
    await waitForFrames();
    await move(10, 10);
    await advanceTimers(400);
    assert.equal((await readState()).present, true, "固定态点击气泡内容并移开后不得关闭");
    await pressKey("Escape", "Escape", 27);
    await waitForClosed();
    assert.equal((await readState()).present, false, "Esc 必须关闭气泡");
    await reset();
    await move(ring.x, ring.y);
    await waitForPageCondition(cdp, `window.__timerControl.hasDelay(300)`, { timeoutMs: 5000 });
    await advanceTimers(50);
    await click(ring.x, ring.y);
    await waitForOpen();
    await pressKey("Escape", "Escape", 27);
    await waitForClosed();
    state = await readState();
    assert.equal(state.present, false);
    assert.equal(state.active, "prompt", "Esc 关闭固定气泡后焦点应继续留在 #prompt");

    // 5) 悬停打开 -> 移入气泡保持可见 -> 移出自动关闭；body 获焦时不强行回焦圆环
    await reset();
    await move(ring.x, ring.y);
    await waitForPageCondition(cdp, `window.__timerControl.hasDelay(300)`, { timeoutMs: 5000 });
    await advanceTimers(300);
    await waitForOpen();
    const hoverPop = await box('[data-role="context-usage-popover"]');
    await move(hoverPop.x, hoverPop.y);
    await advanceTimers(200);
    assert.equal((await readState()).present, true);
    await move(10, 10);
    await waitForPageCondition(cdp, `window.__timerControl.hasDelay(120)`, { timeoutMs: 5000 });
    await advanceTimers(120);
    await waitForClosed();
    state = await readState();
    assert.equal(state.present, false, "未固定态离开气泡后必须自动关闭");
    assert.equal(state.active, "prompt");
    await cdp.eval("document.activeElement?.blur()");
    await move(ring.x, ring.y);
    await waitForPageCondition(cdp, `window.__timerControl.hasDelay(300)`, { timeoutMs: 5000 });
    await advanceTimers(300);
    await waitForOpen();
    assert.equal((await readState()).active, "BODY", "body 获焦时悬停打开不得抢焦点");
    await move(10, 10);
    await waitForPageCondition(cdp, `window.__timerControl.hasDelay(120)`, { timeoutMs: 5000 });
    await advanceTimers(120);
    await waitForClosed();
    state = await readState();
    assert.equal(state.present, false);
    assert.equal(state.active, "BODY", "body 获焦时悬停关闭不得回焦到圆环");

    assert.deepEqual(cdp.exceptions, []);
  } finally {
    if (prevNodeEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = prevNodeEnv;
    await browser?.close();
    server?.close();
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

// 搬运旧用例 scripts/harness-ui-state/18-skills-effort-approval-deck.case.mjs:3114-3175 + 长草稿滚动位置保护
test("LP-0506：+ 菜单开启目标后选区落目标标签之后并同步 DOM Selection（组合不抢焦），且重算高度保留阅读滚动位", async () => {
  const bridgeMod = await loadComposerSsrModule("/src/workspace/conversation/prosemirrorPromptBridge.ts");
  const bodyMod = await loadComposerSsrModule("/src/workspace/conversation/ComposerBodyParts.tsx");
  assert.equal(typeof bridgeMod.syncPromptSelectionAfterGoalBadge, "function", "prosemirrorPromptBridge 必须导出 syncPromptSelectionAfterGoalBadge");

  // 1) 搬运 18-skills-effort-approval-deck:3114-3175 全部断言
  let pmDispatches = 0;
  let pmFocusSyncs = 0;
  let pmHasFocus = true;
  let pmComposing = false;
  let ctrlComposing = false;
  let lastSelectionArg = null;
  let lastMetaCalls = [];
  const fakeDoc = { content: { size: 6 } };
  const makeTr = () => ({
    setSelection(sel) {
      lastSelectionArg = sel;
      return this;
    },
    setMeta(k, v) {
      lastMetaCalls.push([k, v]);
      return this;
    },
  });
  const fakeView = {
    isDestroyed: false,
    get composing() {
      return pmComposing;
    },
    state: {
      doc: fakeDoc,
      selection: { from: 1, to: 1, empty: true, constructor: { create: (_doc, from, to) => ({ from, to }) } },
      get tr() {
        return makeTr();
      },
    },
    hasFocus: () => pmHasFocus,
    dispatch() {
      pmDispatches += 1;
    },
    focus() {
      pmFocusSyncs += 1;
    },
  };
  const hostEl = {
    dataset: {},
    addEventListener() {},
    removeEventListener() {},
    blur() {},
  };
  const bridge = bridgeMod.createProseMirrorPromptBridge({
    promptModule: createStubPromptModuleForTiming({
      view: fakeView,
      isComposing: () => ctrlComposing,
      buildDocFromParts: () => fakeDoc,
      extractStateFromDoc: () => ({ text: "", skills: [], fileMentions: [], inlineQuotes: [], hasGoal: true, scheduledAtMs: null }),
      extraMethods: {
        plainOffsetToPmPos: (_doc, offset, afterTokens) => (afterTokens ? 2 + offset : 1 + offset),
        clampInlinePos: (_doc, pos) => pos,
      },
    }),
  });
  const handle = bridge.createPromptEditor({
    element: hostEl,
    placeholder: "",
    readOnly: false,
    disabled: false,
    allowSkills: true,
    allowedSkillBackend: "codex",
    initialSnapshot: { text: "", skills: [], fileMentions: [], inlineQuotes: [], hasGoal: false, scheduledAtMs: null },
    onDocChanged() {},
  });

  assert.equal(bridgeMod.syncPromptSelectionAfterGoalBadge(handle, { plainOffset: 0, forceFocus: false }), true);
  assert.equal(pmDispatches, 1);
  assert.deepEqual(lastSelectionArg, { from: 2, to: 2 }, "选区必须投影到 goalBadge 之后的 inline 位置");
  assert.equal(pmFocusSyncs, 1, "已聚焦且非输入法组合期间须调用 view.focus() 强制同步 DOM 光标");

  pmHasFocus = false;
  bridgeMod.syncPromptSelectionAfterGoalBadge(handle, { plainOffset: 0, forceFocus: false });
  assert.equal(pmFocusSyncs, 1, "未聚焦且未请求 forceFocus 时不得调用 view.focus() 误抢焦点");

  // 通过 + 菜单点击「目标」：即使按钮接管焦点（pmHasFocus=false），显式 forceFocus=true 必须把光标回焦到目标标签之后
  bridgeMod.syncPromptSelectionAfterGoalBadge(handle, { plainOffset: 0, forceFocus: true });
  assert.equal(pmFocusSyncs, 2, "+ 菜单点击目标（forceFocus=true）必须聚焦并同步 DOM 选区到目标标签之后");

  pmHasFocus = true;
  ctrlComposing = true;
  bridgeMod.syncPromptSelectionAfterGoalBadge(handle, { plainOffset: 0, forceFocus: true });
  assert.equal(pmFocusSyncs, 2, "输入法组合期间（ctrl.isComposing）绝不得调用 view.focus() 打断组合");

  ctrlComposing = false;
  pmComposing = true;
  bridgeMod.syncPromptSelectionAfterGoalBadge(handle, { plainOffset: 0, forceFocus: true });
  assert.equal(pmFocusSyncs, 2, "ProseMirror view.composing 期间绝不得调用 view.focus()");

  pmComposing = false;
  bridgeMod.syncPromptSelectionAfterGoalBadge(handle, { plainOffset: 0, forceFocus: false });
  assert.equal(pmFocusSyncs, 3, "退出输入法组合后应恢复同步 DOM 选区");

  // 定时发送确认后非折叠选区还原（plainOffset + endOffset）
  bridgeMod.syncPromptSelectionAfterGoalBadge(handle, { plainOffset: 1, endOffset: 4, forceFocus: true });
  assert.deepEqual(lastSelectionArg, { from: 3, to: 6 }, "非折叠选区须同步投影起止位置到标签之后");
  assert.equal(pmFocusSyncs, 4, "forceFocus=true 须同步聚焦并写回非折叠选区");
  handle.destroy();

  // 定时发送空格偏移、芯片偏移同步、goalMode 互斥清空与弹窗 finalFocus 策略（对齐基线 6072e9be6）
  assert.equal(typeof bridgeMod.computeScheduledPromptSpaceShift, "function", "prosemirrorPromptBridge 必须导出 computeScheduledPromptSpaceShift");
  assert.equal(typeof bridgeMod.applyScheduledPromptSpacing, "function", "prosemirrorPromptBridge 必须导出 applyScheduledPromptSpacing");
  assert.equal(typeof bridgeMod.resolveScheduledDialogFinalFocus, "function", "prosemirrorPromptBridge 必须导出 resolveScheduledDialogFinalFocus");
  assert.equal(typeof bridgeMod.computePlainSelectionRangeFromPmState, "function", "prosemirrorPromptBridge 必须导出 computePlainSelectionRangeFromPmState");

  const nowFuture = Date.now() + 3600_000;
  const spacedEmpty = bridgeMod.applyScheduledPromptSpacing(
    { text: "", skills: [], fileMentions: [], inlineQuotes: [], goalMode: true, scheduledAtMs: null },
    nowFuture,
  );
  assert.equal(spacedEmpty.shift, 1, "空编辑区设置定时发送须前补 1 个空格");
  assert.equal(spacedEmpty.draft.text, " ");
  assert.equal(spacedEmpty.draft.goalMode, false, "确认定时发送须同步清空 goalMode 互斥标记");
  assert.equal(spacedEmpty.draft.scheduledAtMs, nowFuture);

  const spacedWithTokens = bridgeMod.applyScheduledPromptSpacing(
    {
      text: "hello",
      skills: [{ name: "s1", path: "/s1", _offset: 0 }],
      fileMentions: [{ path: "a.ts", _offset: 2 }],
      inlineQuotes: [{ id: "q1", kind: "message", text: "q", _offset: 5 }],
      goalMode: false,
      scheduledAtMs: null,
    },
    nowFuture,
  );
  assert.equal(spacedWithTokens.shift, 1);
  assert.equal(spacedWithTokens.draft.text, " hello");
  assert.equal(spacedWithTokens.draft.skills[0]._offset, 1);
  assert.equal(spacedWithTokens.draft.fileMentions[0]._offset, 3);
  assert.equal(spacedWithTokens.draft.inlineQuotes[0]._offset, 6);

  const spacedLeadingChip = bridgeMod.applyScheduledPromptSpacing(
    { text: " hello", skills: [{ name: "s1", path: "/s1", _offset: 0 }], fileMentions: [], inlineQuotes: [], goalMode: false, scheduledAtMs: null },
    nowFuture,
  );
  assert.equal(spacedLeadingChip.shift, 1, "虽有前导空格但 offset=0 处存在行内芯片时仍须补空格并后移");
  assert.equal(spacedLeadingChip.draft.text, "  hello");
  assert.equal(spacedLeadingChip.draft.skills[0]._offset, 1);

  const alreadySpaced = bridgeMod.applyScheduledPromptSpacing(
    { text: " hello", skills: [{ name: "s1", path: "/s1", _offset: 1 }], fileMentions: [], inlineQuotes: [], goalMode: false, scheduledAtMs: null },
    nowFuture + 60_000,
  );
  assert.equal(alreadySpaced.shift, 0, "已有前导空格且无 offset=0 芯片时不得重复补空格");
  assert.equal(alreadySpaced.draft.text, " hello");
  assert.equal(alreadySpaced.draft.skills[0]._offset, 1);

  const clearedSched = bridgeMod.applyScheduledPromptSpacing(alreadySpaced.draft, null);
  assert.equal(clearedSched.shift, 0);
  assert.equal(clearedSched.draft.scheduledAtMs, null);

  const editorObj = { isConnected: true };
  const triggerBtn = { isConnected: true };
  const detachedTrigger = { isConnected: false };
  assert.equal(
    bridgeMod.resolveScheduledDialogFinalFocus({ confirmed: true, trigger: triggerBtn, editorEl: editorObj, inCompactApproval: false }),
    false,
    "确认定时发送须返回 false，由 user-edit 回焦门面展开审批紧凑态并还原选区",
  );
  assert.equal(
    bridgeMod.resolveScheduledDialogFinalFocus({ confirmed: false, trigger: triggerBtn, editorEl: editorObj, inCompactApproval: false }),
    triggerBtn,
    "取消弹窗且非审批紧凑态时回焦原触发源",
  );
  assert.equal(
    bridgeMod.resolveScheduledDialogFinalFocus({ confirmed: false, trigger: triggerBtn, editorEl: editorObj, inCompactApproval: true }),
    false,
    "取消弹窗且处于审批紧凑态时不得抢焦",
  );
  assert.equal(
    bridgeMod.resolveScheduledDialogFinalFocus({ confirmed: false, trigger: detachedTrigger, editorEl: editorObj, inCompactApproval: false }),
    false,
  );
  assert.equal(bridgeMod.resolveScheduledDialogFinalFocus({ confirmed: false, trigger: editorObj, editorEl: editorObj, inCompactApproval: false }), false);

  const rangeRes = bridgeMod.computePlainSelectionRangeFromPmState(
    {
      doc: { content: { size: 10 }, textBetween: (_f, t) => "abcdef".slice(0, Math.max(0, t - 1)) },
      selection: { from: 2, to: 5, empty: false },
    },
    0,
  );
  assert.deepEqual(rangeRes, { start: 1, end: 4, empty: false });

  const composerAst = parseTsxFile(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/conversation/PromptComposer.tsx"));
  const rootAst = parseTsxFile(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/WorkspaceRootApp.tsx"));
  const sidePartsAst = parseTsxFile(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/reader/SideSessionViewParts.tsx"));
  assert.ok(findCalls(composerAst.program, "computeScheduledPromptSpaceShift").length > 0, "PromptComposer 确认定时时间须同步计算前导空格偏移");
  const hasScheduledDialogAttrs = findJsxOpenings(composerAst.program).some(
    opening => Boolean(getJsxAttr(opening, "scheduledDialogFinalFocus")) && Boolean(getJsxAttr(opening, "onConfirmScheduledAt")),
  );
  assert.equal(hasScheduledDialogAttrs, true, "PromptComposer 须向弹窗透传 scheduledDialogFinalFocus 与 onConfirmScheduledAt");
  const hasOnSetScheduledSpacing = program => {
    let matched = false;
    walkAst(program, node => {
      if (matched || node.type !== "ObjectExpression") return;
      const prop = getObjProp(node, "onSetScheduledAt");
      if (!prop) return;
      const fn = prop.method ? prop.value : unwrapTsExpr(prop.value);
      if (fn && findCalls(fn, "applyScheduledPromptSpacing").some(c => (c.arguments || []).length === 2)) {
        matched = true;
      }
    });
    return matched;
  };
  assert.equal(hasOnSetScheduledSpacing(rootAst.program), true, "WorkspaceRootApp onSetScheduledAt 须复用 applyScheduledPromptSpacing");
  assert.equal(hasOnSetScheduledSpacing(sidePartsAst.program), true, "SideSessionViewParts onSetScheduledAt 须复用 applyScheduledPromptSpacing");

  // 2) 长草稿超过 180px 手动上滚阅读时，普通刷新/光标不在末尾/未聚焦均保留原 scrollTop；仅聚焦且光标在末尾的主动输入才滚底
  const makeScrollEl = (scrollTop, selEnd, textLen) => ({
    isConnected: true,
    scrollHeight: 360,
    scrollTop,
    selectionStart: selEnd,
    selectionEnd: selEnd,
    value: "a".repeat(textLen),
    style: { height: "180px", overflowY: "auto" },
  });

  const passiveEl = makeScrollEl(64, 100, 100);
  bodyMod.syncPromptEditorHeight(passiveEl, false, { followEnd: false, text: passiveEl.value, isFocused: true, selectionAtEnd: true });
  assert.equal(passiveEl.scrollTop, 64, "普通刷新/草稿恢复必须保留用户手动上滚位置");

  const midCaretEl = makeScrollEl(64, 40, 100);
  bodyMod.syncPromptEditorHeight(midCaretEl, false, { followEnd: true, text: midCaretEl.value, isFocused: true, selectionAtEnd: false });
  assert.equal(midCaretEl.scrollTop, 64, "光标不在末尾时不得把阅读位置拉回底部");

  const blurredEl = makeScrollEl(64, 100, 100);
  bodyMod.syncPromptEditorHeight(blurredEl, false, { followEnd: true, text: blurredEl.value, isFocused: false, selectionAtEnd: true });
  assert.equal(blurredEl.scrollTop, 64, "未聚焦时不得把阅读位置拉回底部");

  const typingAtEndEl = makeScrollEl(64, 100, 100);
  bodyMod.syncPromptEditorHeight(typingAtEndEl, false, { followEnd: true, text: typingAtEndEl.value, isFocused: true, selectionAtEnd: true });
  assert.equal(typingAtEndEl.scrollTop, 360, "聚焦且在末尾主动输入时必须滚底跟随光标");
});

test("LP-0529：Slash 选中后 committed 抑制防复弹、错误态渲染、argumentHint 无障碍名与滚动保持/滚入视口", async () => {
  const React = (await import("react")).default;
  const { renderToStaticMarkup } = await import("react-dom/server");
  const acMod = await loadComposerSsrModule("/src/workspace/conversation/ComposerAutocompleteMenu.tsx");
  const handlersMod = await loadComposerSsrModule("/src/workspace/conversation/usePromptComposerHandlers.ts");

  // 1) argumentHint 无障碍名拼接
  assert.equal(typeof acMod.resolveSlashOptionAccessibleLabel, "function", "ComposerAutocompleteMenu 必须导出 resolveSlashOptionAccessibleLabel");
  assert.equal(
    acMod.resolveSlashOptionAccessibleLabel({ id: "s1", kind: "skill", name: "deploy", description: "部署服务", argumentHint: "<env>" }),
    "deploy <env>",
    "带 argumentHint 的 Skill 必须将 argumentHint 拼入无障碍名称",
  );
  assert.equal(acMod.resolveSlashOptionAccessibleLabel({ id: "s2", kind: "skill", name: "review", description: "代码审查" }), "代码审查");

  // 2) 错误态渲染（phase=error, data-state="error"）
  const errHtml = renderToStaticMarkup(
    React.createElement(acMod.ComposerAutocompleteMenu, {
      menuId: "ac-err",
      activeQuery: { trigger: "/", query: "foo", raw: "foo", start: 0, end: 4 },
      slashItems: [],
      slashErrorMessage: "读取 Skill 目录失败",
      activeIndex: 0,
      onActiveIndexChange() {},
      onSelectSlashItem() {},
      onSelectFileMention() {},
    }),
  );
  assert.equal(/data-state="error"/.test(errHtml), true, "Slash 错误态必须标记 data-state=error");
  assert.equal(errHtml.includes("读取 Skill 目录失败"), true, "Slash 错误态必须展示错误信息");

  // 3) 同查询重绘保留列表与命令底栏 scrollTop，查询变化或键盘移动时高亮项 scrollIntoView({ block: 'nearest' })
  assert.equal(typeof acMod.syncAutocompleteMenuScroll, "function", "ComposerAutocompleteMenu 必须导出 syncAutocompleteMenuScroll");
  const scrollCalls = [];
  const listEl = { scrollTop: 84 };
  const footerEl = { scrollTop: 28 };
  const activeNode = { scrollIntoView: opts => scrollCalls.push(opts) };

  acMod.syncAutocompleteMenuScroll({ queryChanged: false, activeChanged: false, listEl, footerEl, activeNode, prevListScrollTop: 84, prevFooterScrollTop: 28 });
  assert.equal(listEl.scrollTop, 84, "同查询后台重绘必须保留列表滚动位置");
  assert.equal(footerEl.scrollTop, 28, "同查询后台重绘必须保留命令底栏滚动位置");
  assert.equal(scrollCalls.length, 0, "同查询且高亮未变时不得误触发 scrollIntoView");

  acMod.syncAutocompleteMenuScroll({ queryChanged: false, activeChanged: true, listEl, footerEl, activeNode, prevListScrollTop: 84, prevFooterScrollTop: 28 });
  assert.deepEqual(scrollCalls[0], { block: "nearest" }, "键盘切换高亮项必须调用 scrollIntoView({ block: 'nearest' })");

  acMod.syncAutocompleteMenuScroll({ queryChanged: true, activeChanged: false, listEl, footerEl, activeNode, prevListScrollTop: 84, prevFooterScrollTop: 28 });
  assert.equal(listEl.scrollTop, 0, "查询变化时列表 scrollTop 应归零");
  assert.equal(footerEl.scrollTop, 0, "查询变化时命令底栏 scrollTop 应归零");
  assert.deepEqual(scrollCalls[1], { block: "nearest" });

  // 4) 选中 /command 后记录 committed 抑制，防止原位插入 "/deploy " 后立即复弹
  assert.equal(typeof handlersMod.recordCommittedSlashSuppression, "function", "usePromptComposerHandlers 必须导出 recordCommittedSlashSuppression");
  assert.equal(typeof handlersMod.isSlashQuerySuppressed, "function", "usePromptComposerHandlers 必须导出 isSlashQuerySuppressed");
  const suppressed = handlersMod.recordCommittedSlashSuppression(null, { start: 0, prefix: "/deploy ", scope: "main:claude" });
  const afterInsertQuery = { trigger: "/", query: "deploy", raw: "deploy ", start: 0, end: 8, hasTrailingSpace: true };
  assert.equal(
    handlersMod.isSlashQuerySuppressed(suppressed, afterInsertQuery, "/deploy ", "main:claude").blocked,
    true,
    "插入 /deploy 后同一位置必须被 committed 抑制防止复弹",
  );
  // 退格修改原文为 "/deplo" 后自动解除抑制
  const editedQuery = { trigger: "/", query: "deplo", raw: "deplo", start: 0, end: 6 };
  assert.equal(
    handlersMod.isSlashQuerySuppressed(suppressed, editedQuery, "/deplo", "main:claude").blocked,
    false,
    "用户退格改写已插入命令后必须解除 committed 抑制",
  );

  // 5) LP-0529：useWorkspaceRootAux.ts 的 mapSkillCatalogToSlashItems 必须把 skill.argumentHint 透传到 SlashAutocompleteItem
  const auxSrc = readFileSync(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/useWorkspaceRootAux.ts"), "utf8");
  const mapBlock = auxSrc.slice(auxSrc.indexOf("function mapSkillCatalogToSlashItems"), auxSrc.indexOf("interface QuotaWindowMetricsRecord"));
  assert.match(mapBlock, /argumentHint/, "LP-0529：mapSkillCatalogToSlashItems 必须透传 skill.argumentHint 供 aria-label 拼接");
});

// 搬运旧断言 harness-core-primitives.test.mjs:2532-2550 & 07-ownership-deletion-send-recovery.case.mjs:3240-3249 + UI-006 focus/selectionchange
test("LP-0531：focus/selectionchange 无需补空格恢复 / 与 @ 候选，且 + 菜单全禁用时同步禁用触发按钮", async () => {
  const React = (await import("react")).default;
  const { renderToStaticMarkup } = await import("react-dom/server");
  const bridgeMod = await loadComposerSsrModule("/src/workspace/conversation/prosemirrorPromptBridge.ts");
  const menusMod = await loadComposerSsrModule("/src/workspace/conversation/ComposerToolbarMenus.tsx");

  // 1) focus 经 queueMicrotask 同步最新光标位置（即使浏览器未伴随 selectionchange），document selectionchange 聚焦时同步
  const elListeners = new Map();
  const docListeners = new Map();
  let fakeDocActiveElement = null;
  const fakeHostEl = {
    dataset: {},
    contains: node => node === fakeHostEl,
    addEventListener(type, fn) {
      if (!elListeners.has(type)) elListeners.set(type, new Set());
      elListeners.get(type).add(fn);
    },
    removeEventListener(type, fn) {
      elListeners.get(type)?.delete(fn);
    },
    emit(type) {
      for (const fn of [...(elListeners.get(type) ?? [])]) fn();
    },
    blur() {},
  };
  const prevDocument = globalThis.document;
  globalThis.document = {
    get activeElement() {
      return fakeDocActiveElement;
    },
    addEventListener(type, fn) {
      if (!docListeners.has(type)) docListeners.set(type, new Set());
      docListeners.get(type).add(fn);
    },
    removeEventListener(type, fn) {
      docListeners.get(type)?.delete(fn);
    },
    emit(type) {
      for (const fn of [...(docListeners.get(type) ?? [])]) fn();
    },
  };
  try {
    let caretPosInDoc = 4;
    const selectionEvents = [];
    const bridge = bridgeMod.createProseMirrorPromptBridge({
      promptModule: createStubPromptModuleForTiming({
        view: {
          isDestroyed: false,
          state: {
            doc: { content: { size: 10 }, textBetween: (_a, to) => "/cod".slice(0, to) },
            get selection() {
              return { from: caretPosInDoc, to: caretPosInDoc, empty: true };
            },
          },
          focus() {},
          destroy() {},
        },
        extractStateFromDoc: () => ({ text: "/cod", skills: [], fileMentions: [], inlineQuotes: [], hasGoal: false, scheduledAtMs: null }),
      }),
    });
    const handle = bridge.createPromptEditor({
      element: fakeHostEl,
      placeholder: "",
      readOnly: false,
      disabled: false,
      allowSkills: true,
      allowedSkillBackend: "codex",
      initialSnapshot: { text: "/cod", skills: [], fileMentions: [], inlineQuotes: [], hasGoal: false, scheduledAtMs: null },
      onDocChanged() {},
      onSelectionChanged: info => selectionEvents.push(info),
    });

    // 恢复焦点（无伴随 selectionchange）-> queueMicrotask 后自动上报最新光标偏移 4，无需补空格即显 /cod 候选
    fakeDocActiveElement = fakeHostEl;
    fakeHostEl.emit("focus");
    await Promise.resolve();
    assert.equal(selectionEvents.length, 1, "focus 后必须经 queueMicrotask 同步最新光标位置供 / 与 @ 立即触发");
    assert.equal(selectionEvents[0].caretOffset, 4);

    // document selectionchange 在编辑器持有焦点时同步光标
    caretPosInDoc = 2;
    globalThis.document.emit("selectionchange");
    assert.equal(selectionEvents.length, 2, "聚焦时 document selectionchange 必须同步光标偏移");
    assert.equal(selectionEvents[1].caretOffset, 2);

    // 失焦后 selectionchange 不得误触发
    fakeDocActiveElement = null;
    caretPosInDoc = 3;
    globalThis.document.emit("selectionchange");
    assert.equal(selectionEvents.length, 2, "编辑器未聚焦时 selectionchange 不得触发补全同步");

    handle.destroy();
    assert.equal(docListeners.get("selectionchange")?.size ?? 0, 0, "销毁后必须清理 document selectionchange 监听");
  } finally {
    if (prevDocument === undefined) delete globalThis.document;
    else globalThis.document = prevDocument;
  }

  // 2) + 菜单全禁用时同步禁用触发按钮（搬运 harness-core-primitives:2548-2549 & 07-ownership:3240-3249）
  assert.equal(typeof menusMod.isComposerAddMenuTriggerDisabled, "function", "ComposerToolbarMenus 必须导出 isComposerAddMenuTriggerDisabled");
  const renderAddMenuHtml = overrides =>
    renderToStaticMarkup(
      React.createElement(menusMod.ComposerAddMenuButton, {
        backend: "codex",
        capabilities: {
          canUseGoalAndSchedule: false,
          canManageAttachments: true,
          canSwitchModel: true,
          canSwitchReasoningEffort: true,
          canSwitchPermissionMode: true,
          canUseSkills: true,
          canSend: true,
          readOnly: false,
        },
        disabled: false,
        canCompact: true,
        compactionDisabled: true,
        onPickImages() {},
        ...overrides,
      }),
    );
  const allDisabledHtml = renderAddMenuHtml({
    goalSupported: true,
    goalDisabledReason: "当前不可用",
    localFilesSupported: true,
    localFilesDisabled: true,
    imagesDisabled: true,
    onTriggerCompaction() {},
    onToggleGoalMode() {},
    onPickFilesAndFolders() {},
  });
  assert.equal(/data-role="composer-attach-btn"[^>]*disabled=""/.test(allDisabledHtml), true, "全部菜单项禁用时 + 触发按钮本身必须同步置灰禁用");

  const partialEnabledHtml = renderAddMenuHtml({
    goalSupported: false,
    localFilesSupported: false,
    imagesDisabled: false,
  });
  assert.equal(/data-role="composer-attach-btn"[^>]*disabled=""/.test(partialEnabledHtml), false, "存在可用菜单项时 + 触发按钮不得置灰");

  // 3) LP-0531 Wave 2 恢复：走生产路径 buildComposerAddMenuBaseProps，按 supportsScheduled 精确控制「定时发送」显隐与首位排序
  const controlsMod = await loadComposerSsrModule("/src/workspace/conversation/PromptComposerControls.tsx");
  const makeBaseToolbar = supportsScheduled => ({
    props: {
      backend: "codex",
      capabilities: {
        canUseGoalAndSchedule: true,
        canManageAttachments: true,
        canSwitchModel: true,
        canSwitchReasoningEffort: true,
        canSwitchPermissionMode: true,
        canUseSkills: true,
        canSend: true,
        readOnly: false,
      },
      supportsScheduled,
      onSetScheduledAt() {},
      onTriggerCompaction() {},
      onToggleGoalMode() {},
      onAddAttachments() {},
    },
    isDisabled: false,
    selectedThreadId: "lpv-t531",
    threadMeta: null,
    goalSupported: true,
    localFilesSupported: true,
    imagesDisabled: false,
    onOpenScheduleDialog() {},
    onTriggerAttach() {},
  });
  const enabledItems = menusMod.buildComposerAddMenuItems(controlsMod.buildComposerAddMenuBaseProps(makeBaseToolbar(true), null));
  assert.equal(enabledItems[0]?.id, "schedule", "LP-0531：服务端支持 scheduledMessages 时，生产「+」菜单首项必须为「定时发送」");
  assert.equal(enabledItems[0]?.disabled, false);
  const disabledCapItems = menusMod.buildComposerAddMenuItems(controlsMod.buildComposerAddMenuBaseProps(makeBaseToolbar(false), null));
  assert.equal(
    disabledCapItems.some(item => item.id === "schedule"),
    false,
    "LP-0531：服务端未声明 scheduledMessages 时，生产「+」菜单必须隐藏「定时发送」",
  );
});

test("[LP-0528] ComposerToolbarMenus 与 ComposerToolbarMenusParts 拆解行数门禁（<=750 行）与全量导出完整性", async () => {
  const convDir = path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/conversation");
  const menusPath = path.join(convDir, "ComposerToolbarMenus.tsx");
  const partsPath = path.join(convDir, "ComposerToolbarMenusParts.tsx");
  const menusSrc = readFileSync(menusPath, "utf8");
  const partsSrc = readFileSync(partsPath, "utf8");
  const menusLines = menusSrc.split("\n").length;
  const partsLines = partsSrc.split("\n").length;

  assert.equal(menusLines <= 750, true, `ComposerToolbarMenus.tsx 行数须 <=750，当前为 ${menusLines}`);
  assert.equal(partsLines <= 750, true, `ComposerToolbarMenusParts.tsx 行数须 <=750，当前为 ${partsLines}`);

  const menusMod = await loadComposerSsrModule("/src/workspace/conversation/ComposerToolbarMenus.tsx");
  const partsMod = await loadComposerSsrModule("/src/workspace/conversation/ComposerToolbarMenusParts.tsx");

  const expectedExports = [
    "ComposerHoverTooltip",
    "findComposerModelEntry",
    "installModelMenuDismissListeners",
    "isComposerAddMenuTriggerDisabled",
    "isModelMenuFocused",
    "normalizeDisplayPermissionMode",
    "resolveModelMenuEmptyMessage",
    "restoreNativeTitleForTooltip",
    "shouldAutoCloseModelMenuOnStateChange",
    "shouldCloseModelMenuOnFocusOut",
    "suppressNativeTitleForTooltip",
    "buildComposerAddMenuItems",
    "refreshAntigravityCatalogForAddMenu",
    "focusAddMenuEdgeItem",
    "handleAddMenuTriggerKeyDown",
    "ComposerAddMenuButton",
    "shouldRefreshModelsOnMenuOpen",
    "focusSelectedModelMenuOption",
    "resolveModelMenuOpenNotice",
    "handleModelMenuKeyDown",
    "ComposerModelEffortMenu",
    "ComposerPermissionSelect",
  ];
  for (const name of expectedExports) {
    assert.equal(typeof menusMod[name], "function", `ComposerToolbarMenus.tsx 必须保持导出符号 ${name}`);
  }

  // 拆入 Parts 的纯逻辑函数须从 ComposerToolbarMenus.tsx 原样 re-export，避免双份实现
  const reexportedPureFns = [
    "refreshAntigravityCatalogForAddMenu",
    "focusAddMenuEdgeItem",
    "handleAddMenuTriggerKeyDown",
    "shouldRefreshModelsOnMenuOpen",
    "focusSelectedModelMenuOption",
    "resolveModelMenuOpenNotice",
    "handleModelMenuKeyDown",
  ];
  for (const name of reexportedPureFns) {
    assert.equal(menusMod[name], partsMod[name], `${name} 应由 ComposerToolbarMenusParts.tsx 定义并从 ComposerToolbarMenus.tsx re-export`);
  }
});

// ============================================================================
// LPK-queue-pane-p0-01: LP-0052 / LP-0515 / LP-0081 行为对齐回归测试
// ============================================================================

function createTimingTestStores(storesMod, threadId, { backend = "codex", queuedMessages = [], running = false } = {}) {
  const sessionStore = storesMod.useSessionStore;
  const threadLiveStore = storesMod.createThreadLiveStore();
  const receiptStore = storesMod.createReceiptStore();
  sessionStore.setState({
    authenticated: true,
    connected: true,
    readOnly: false,
    authScope: "scope-timing",
    deviceId: "dev-timing",
    selectedThreadId: threadId,
  });
  threadLiveStore.getState().putLiveSnapshot(threadId, {
    thread: { id: threadId, backend, instanceId: `${backend}-1`, title: "Timing Thread", status: running ? { type: "active" } : { type: "idle" } },
    turns: [],
  });
  if (queuedMessages.length > 0) {
    threadLiveStore.getState().ingestQueueSnapshot(threadId, { messages: queuedMessages, authoritative: true });
  }
  return { sessionStore, threadLiveStore, receiptStore };
}

function createTimingTransport(handler) {
  let seq = 0;
  return {
    getDeviceId: () => "dev-timing",
    getAuthScope: () => "scope-timing",
    getRequestSignal: () => new AbortController().signal,
    createIdempotencyKey: () => `req-timing-${++seq}`,
    requestJson: async (pathUrl, body, opts) => handler(pathUrl, body, opts),
  };
}

async function loadModulesSequentially(paths) {
  const out = [];
  for (const p of paths) out.push(await loadComposerSsrModule(p));
  return out;
}

function createFakePaneDom(threadId, { initialQueueIds = [] } = {}) {
  const mkNode = (attrs = {}, parent = null) => {
    const dataset = {};
    for (const [k, v] of Object.entries(attrs)) {
      if (k.startsWith("data-")) {
        const camel = k.slice(5).replace(/-([a-z])/g, (_, ch) => ch.toUpperCase());
        dataset[camel] = String(v);
      }
    }
    const node = {
      isConnected: true,
      dataset,
      attrs: { ...attrs },
      children: [],
      parentNode: parent,
      getAttribute(name) {
        return name in this.attrs ? String(this.attrs[name]) : null;
      },
      contains(other) {
        if (!other) return false;
        let cur = other;
        while (cur) {
          if (cur === this) return true;
          cur = cur.parentNode;
        }
        return false;
      },
      closest(sel) {
        let cur = this;
        while (cur) {
          if (sel === "[data-turn-id]" && cur.dataset.turnId) return cur;
          if (sel === '[data-role="conversation-pane"]' && cur.dataset.role === "conversation-pane") return cur;
          cur = cur.parentNode;
        }
        return null;
      },
      getClientRects() {
        return this.isConnected ? [{ width: 320, height: 48 }] : [];
      },
      querySelector(sel) {
        return this.querySelectorAll(sel)[0] ?? null;
      },
      querySelectorAll(sel) {
        const matched = [];
        const walk = el => {
          for (const child of el.children) {
            if (sel === "[data-message-id]" && child.dataset.messageId) matched.push(child);
            else if (sel === '[data-role="queue-section"]' && child.dataset.role === "queue-section") matched.push(child);
            else if (sel === 'article[data-message-role="user"]' && child.dataset.messageRole === "user") matched.push(child);
            else if (sel.startsWith('[data-message-id="')) {
              const target = sel.slice('[data-message-id="'.length, -2);
              if (child.dataset.messageId === target) matched.push(child);
            }
            walk(child);
          }
        };
        walk(this);
        return matched;
      },
    };
    return node;
  };

  const paneRoot = mkNode({ "data-role": "conversation-pane", "data-pane-kind": "main", "data-thread-id": threadId });
  const messagesHost = mkNode({ "data-role": "transcript-host" }, paneRoot);
  const dockHost = mkNode({ "data-role": "composer-dock-stage" }, paneRoot);
  const queueSection = mkNode({ "data-role": "queue-section" }, dockHost);
  paneRoot.children.push(messagesHost, dockHost);
  dockHost.children.push(queueSection);

  const setQueueIds = ids => {
    for (const old of queueSection.children) old.isConnected = false;
    queueSection.children = ids.map(id => mkNode({ "data-message-id": id }, queueSection));
    if (ids.length === 0) {
      // 模拟队列清空后 QueueSection 卸载，dockHost 保持挂载
      queueSection.isConnected = false;
      dockHost.children = [];
    } else {
      queueSection.isConnected = true;
      dockHost.children = [queueSection];
    }
  };
  const setUserMessageNode = ({ id, turnId }) => {
    const el = mkNode({ "data-message-id": id, "data-item-id": id, "data-turn-id": turnId, "data-message-role": "user" }, messagesHost);
    messagesHost.children.push(el);
    return el;
  };

  setQueueIds(initialQueueIds);
  return { paneRoot, messagesHost, dockHost, queueSection, setQueueIds, setUserMessageNode };
}

async function withPatchedTimingEnv({ desktop = false, android = false } = {}, fn) {
  const reports = [];
  const frames = [];
  const pendingReportFetches = new Set();
  const reportListeners = new Set();
  const origFetch = globalThis.fetch;
  const origLocation = globalThis.location;
  const origDoc = globalThis.document;
  const origRaf = globalThis.requestAnimationFrame;
  const origClient = globalThis.__ELVES_CLIENT__;
  const origAndroid = globalThis.ElvesAndroid;
  const origWindow = globalThis.window;
  const origNavigator = globalThis.navigator;
  const origPerf = globalThis.performance;

  let nowValue = 10_000;
  const setNow = v => {
    nowValue = v;
  };
  const flushFrames = () => {
    for (const cb of frames.splice(0)) cb(nowValue);
  };
  const waitForReport = (predicate, timeoutMs = 2000) => {
    const existing = reports.find(predicate);
    if (existing) return Promise.resolve(existing);
    return new Promise((resolve, reject) => {
      const onReport = entry => {
        if (!predicate(entry)) return;
        clearTimeout(timer);
        reportListeners.delete(onReport);
        resolve(entry);
      };
      const timer = setTimeout(() => {
        reportListeners.delete(onReport);
        reject(new Error(`等待 send-timing 上报超时（${timeoutMs}ms）；已收到 ${reports.length} 条`));
      }, timeoutMs);
      reportListeners.add(onReport);
    });
  };
  const flushReports = async () => {
    for (let i = 0; i < 4; i += 1) await Promise.resolve();
    while (pendingReportFetches.size > 0) {
      await Promise.allSettled([...pendingReportFetches]);
      await Promise.resolve();
    }
    await new Promise(resolve => setImmediate(resolve));
    while (pendingReportFetches.size > 0) {
      await Promise.allSettled([...pendingReportFetches]);
      await Promise.resolve();
    }
  };

  globalThis.fetch = (url, opts = {}) => {
    const u = typeof url === "string" ? url : String(url);
    const reqPromise = (async () => {
      if (u.includes("/api/diagnostics/send-timing")) {
        const entry = JSON.parse(String(opts.body || "{}"));
        reports.push(entry);
        for (const listener of [...reportListeners]) listener(entry);
      }
      return {
        ok: true,
        status: 200,
        headers: new Headers(),
        async json() {
          return { ok: true };
        },
        async text() {
          return '{"ok":true}';
        },
      };
    })();
    if (u.includes("/api/diagnostics/send-timing")) {
      pendingReportFetches.add(reqPromise);
      reqPromise.finally(() => pendingReportFetches.delete(reqPromise));
    }
    return reqPromise;
  };
  globalThis.location = { origin: "http://127.0.0.1:45223", href: "http://127.0.0.1:45223/" };
  globalThis.document = { visibilityState: "visible", querySelector: () => null };
  globalThis.requestAnimationFrame = cb => {
    frames.push(cb);
    return frames.length;
  };
  globalThis.performance = { now: () => nowValue };
  if (desktop) globalThis.__ELVES_CLIENT__ = { open() {} };
  else delete globalThis.__ELVES_CLIENT__;
  if (android) globalThis.ElvesAndroid = { postMessage() {} };
  else delete globalThis.ElvesAndroid;
  globalThis.window = {
    ...(origWindow || {}),
    ...(android ? { __ELVES_ANDROID__: {} } : {}),
  };
  if (!android && globalThis.window.__ELVES_ANDROID__) delete globalThis.window.__ELVES_ANDROID__;
  if (android) {
    Object.defineProperty(globalThis, "navigator", { value: { userAgent: "ElvesAndroid/1.0" }, configurable: true });
  }

  try {
    return await fn({ reports, setNow, flushFrames, waitForReport, flushReports });
  } finally {
    globalThis.fetch = origFetch;
    if (origLocation === undefined) delete globalThis.location;
    else globalThis.location = origLocation;
    if (origDoc === undefined) delete globalThis.document;
    else globalThis.document = origDoc;
    if (origRaf === undefined) delete globalThis.requestAnimationFrame;
    else globalThis.requestAnimationFrame = origRaf;
    if (origClient === undefined) delete globalThis.__ELVES_CLIENT__;
    else globalThis.__ELVES_CLIENT__ = origClient;
    if (origAndroid === undefined) delete globalThis.ElvesAndroid;
    else globalThis.ElvesAndroid = origAndroid;
    if (origWindow === undefined) delete globalThis.window;
    else globalThis.window = origWindow;
    if (origNavigator !== undefined) Object.defineProperty(globalThis, "navigator", { value: origNavigator, configurable: true });
    if (origPerf === undefined) delete globalThis.performance;
    else globalThis.performance = origPerf;
  }
}

test("[LP-0052] 发送计时在真实队列移除与用户消息 DOM 渲染后上报，后端未知时不伪造可见 & Codex 服务端队列 ID 独立显示（搬运 conversation-pane-dom.test.mjs:820,868）", async () => {
  const [storesMod, approvalMod, composerMod, projectorsMod, paneMod, queueSecMod] = await loadModulesSequentially([
    "/src/stores/index.ts",
    "/src/workspace/runtime/approvalController.ts",
    "/src/workspace/runtime/composerController.ts",
    "/src/workspace/workspaceViewProjectors.ts",
    "/src/workspace/conversation/ConversationPane.tsx",
    "/src/workspace/conversation/QueueSection.tsx",
  ]);

  assert.equal(
    typeof paneMod.observeConversationPaneSendTimingMessages,
    "function",
    "ConversationPane.tsx 必须导出并接入 observeConversationPaneSendTimingMessages",
  );
  assert.equal(typeof paneMod.observeConversationPaneSendTimingQueue, "function", "ConversationPane.tsx 必须导出并接入 observeConversationPaneSendTimingQueue");
  assert.equal(typeof queueSecMod.observeQueueSectionSendTiming, "function", "QueueSection.tsx 必须导出并接入 observeQueueSectionSendTiming");

  // 1) 搬运 conversation-pane-dom.test.mjs:820 — steerQueued pending 不伪造可见，队列移除 + 用户消息挂载 + 双 rAF 后上报 <= 2 条且不含敏感正文
  await withPatchedTimingEnv({}, async ({ reports, setNow, flushFrames }) => {
    const tid = "side-persistent-1";
    const dom = createFakePaneDom(tid, { initialQueueIds: ["timing-queue"] });
    const { sessionStore, threadLiveStore, receiptStore } = createTimingTestStores(storesMod, tid, {
      backend: "codex",
      queuedMessages: [{ id: "timing-queue", clientUserMessageId: "timing-user", prompt: "诊断敏感正文不得上报" }],
    });

    let steerMode = "pending";
    const approval = approvalMod.createApprovalController({
      sessionStore,
      threadLiveStore,
      receiptStore,
      transport: createTimingTransport(async pathUrl => {
        if (pathUrl === "/api/action/steerQueued") {
          setNow(10_200);
          if (steerMode === "pending") {
            return { state: "pending", result: { message: "等待后端确认" } };
          }
          return { state: "completed", result: { turnId: "timing-turn", queuedMessages: [] } };
        }
        return { state: "completed", result: {} };
      }),
      queueHooks: {
        getViewRoot: () => dom.paneRoot,
      },
    });

    // 1a) pending 态：不上报 totalToVisibleMs，也不伪造 totalToAcceptedMs
    const pendingRes = await approval.steerQueuedMessage("main", tid, "timing-queue");
    const pendingKey = pendingRes.receiptId;
    const pendingReports = reports.filter(r => r.requestId === pendingKey);
    assert.equal(pendingReports.length, 1, "pending 态必须上报一次 receipt");
    assert.equal(pendingReports[0].totalToVisibleMs, undefined, "后端未知/挂起态不得伪造 totalToVisibleMs");
    assert.equal(pendingReports[0].totalToAcceptedMs, undefined, "后端挂起态不得提前标 markAccepted");

    // 1b) 正常引导：队列 DOM 消失 + 用户消息经 projectTurnsToTranscript 渲染挂载 + 双 rAF 绘制
    steerMode = "completed";
    reports.length = 0;
    receiptStore.getState().clearPending("main", pendingRes.clientMessageId);
    setNow(11_000);
    const okRes = await approval.steerQueuedMessage("main", tid, "timing-queue");
    const steerReqId = okRes.receiptId;
    assert.ok(
      reports.some(r => r.requestId === steerReqId && r.reportPhase === "receipt"),
      "必须记录 receipt 上报",
    );

    dom.setQueueIds([]);
    setNow(11_120);
    paneMod.observeConversationPaneSendTimingQueue(tid, dom.dockHost, 2);

    const projected = projectorsMod.projectTurnsToTranscript(
      [
        {
          id: "timing-turn",
          status: "inProgress",
          items: [
            {
              id: "timing-item",
              clientId: "timing-user",
              type: "userMessage",
              content: [{ type: "text", text: "诊断敏感正文不得上报" }],
            },
          ],
        },
      ],
      { backend: "codex" },
    );
    const projectedUser = projected.find(it => it.role === "user");
    assert.ok(projectedUser, "必须投影出 userMessage 项");
    assert.equal(projectedUser.clientId ?? projectedUser.clientUserMessageId, "timing-user", "projectUserMessage 必须透传 clientId/clientUserMessageId");
    const mountedNode = dom.setUserMessageNode({ id: projectedUser.id, turnId: projectedUser.turnId });
    assert.equal(Boolean(mountedNode), true);

    setNow(11_160);
    paneMod.observeConversationPaneSendTimingMessages(tid, dom.messagesHost, projected, 4);
    assert.equal(reports.filter(r => r.requestId === steerReqId).length, 1, "双 rAF 绘制前只应有 receipt 上报，totalToVisibleMs 尚未生成");

    setNow(11_176);
    flushFrames();
    setNow(11_192);
    flushFrames();
    await new Promise(resolve => setTimeout(resolve, 10));

    const steerReports = reports.filter(r => r.requestId === steerReqId);
    assert.ok(steerReports.some(r => r.reportPhase === "receipt"));
    const renderedReport = steerReports.find(r => Number.isFinite(r.totalToVisibleMs));
    assert.ok(renderedReport, "双 rAF 后必须上报含 totalToVisibleMs 的 rendered 快照");
    assert.ok(Number.isFinite(renderedReport.totalToQueueRemovedMs));
    assert.ok(Number.isFinite(renderedReport.totalToRenderedMs));
    assert.ok(renderedReport.totalToVisibleMs >= renderedReport.totalToRenderedMs);
    assert.ok(steerReports.length <= 2, "正常引导的回执及最终渲染最多两条，不单独上报队列/DOM/绘制阶段");
    assert.ok(!steerReports.some(r => r.reportPhase === "started"));
    assert.ok(!JSON.stringify(steerReports).includes("诊断敏感正文不得上报"));
  });

  // 2) 搬运 conversation-pane-dom.test.mjs:868 — Codex 普通排队发送服务端队列 ID 与客户端 ID 不同时仍记录真实队列显示且隔离兄弟面板
  await withPatchedTimingEnv({}, async ({ reports, setNow, flushFrames }) => {
    const tid = "side-persistent-1";
    const ownDom = createFakePaneDom(tid, { initialQueueIds: [] });
    const siblingDom = createFakePaneDom(tid, { initialQueueIds: ["server-queue-timing"] });
    const { sessionStore, threadLiveStore, receiptStore } = createTimingTestStores(storesMod, tid, { backend: "codex", running: true });

    const composer = composerMod.createComposerController({
      sessionStore,
      threadLiveStore,
      receiptStore,
      transport: createTimingTransport(async pathUrl => {
        setNow(20_180);
        if (pathUrl === "/api/action/send") {
          return {
            state: "completed",
            result: {
              queued: true,
              messageId: "server-queue-timing",
              queuedMessages: [{ id: "server-queue-timing", clientUserMessageId: "client-queue-timing", prompt: "排队敏感正文不得上报" }],
            },
          };
        }
        return { state: "completed", result: {} };
      }),
    });

    setNow(20_000);
    const out = await composer.submitMessage({
      creating: false,
      threadId: tid,
      backend: "codex",
      instanceId: "codex-1",
      clientUserMessageId: "client-queue-timing",
      viewRoot: ownDom.paneRoot,
      draft: { text: "排队敏感正文不得上报" },
    });
    assert.equal(out.status, "queued");
    const reqId = out.receiptId;

    // 兄弟面板渲染不能计入发起面板
    setNow(20_220);
    queueSecMod.observeQueueSectionSendTiming(tid, siblingDom.queueSection, 3);
    flushFrames();
    flushFrames();
    assert.equal(reports.filter(r => r.requestId === reqId).length, 1, "兄弟面板队列渲染不得触发发起面板 rendered 上报");

    // 发起面板挂载服务端队列 ID 节点
    ownDom.setQueueIds(["server-queue-timing"]);
    assert.equal(Boolean(ownDom.paneRoot.querySelector('[data-message-id="server-queue-timing"]')), true);
    setNow(20_260);
    queueSecMod.observeQueueSectionSendTiming(tid, ownDom.queueSection, 4);
    assert.equal(reports.filter(r => r.requestId === reqId && r.reportPhase === "rendered").length, 0, "双 rAF 前不得提前上报 rendered");

    setNow(20_276);
    flushFrames();
    setNow(20_292);
    flushFrames();
    await new Promise(resolve => setTimeout(resolve, 10));

    const queuedReports = reports.filter(r => r.requestId === reqId);
    assert.deepEqual(queuedReports.map(r => r.reportPhase).sort(), ["receipt", "rendered"]);
    const rendered = queuedReports.find(r => r.reportPhase === "rendered");
    assert.ok(Number.isFinite(rendered.totalToRenderedMs));
    assert.equal(rendered.visualTarget, "queue");
    assert.ok(rendered.totalToVisibleMs >= rendered.totalToRenderedMs);
    assert.ok(!JSON.stringify(queuedReports).includes("排队敏感正文不得上报"));
  });
});

test("[LP-0515] composerController 发送/新建/目标全链路接入 beginSendTiming、阶段耗时、三端 clientSurface、授权中止与取消静默", async () => {
  const [storesMod, composerMod, approvalMod, sendTimingMod] = await loadModulesSequentially([
    "/src/stores/index.ts",
    "/src/workspace/runtime/composerController.ts",
    "/src/workspace/runtime/approvalController.ts",
    "/src/protocol/composer/send-timing.ts",
  ]);

  // 1) desktop / android / web 三端 clientSurface + precheckMs / projectTrustMs / requestMs / postSyncMs + 取消不发诊断
  for (const surfaceCase of [
    { name: "desktop", env: { desktop: true, android: false }, expected: "desktop" },
    { name: "android", env: { desktop: false, android: true }, expected: "android" },
    { name: "web", env: { desktop: false, android: false }, expected: "web" },
  ]) {
    sendTimingMod.resetSendSubmitBlockedThrottle();
    await withPatchedTimingEnv(surfaceCase.env, async ({ reports, setNow, waitForReport, flushReports }) => {
      const tid = `t-515-${surfaceCase.name}`;
      const { sessionStore, threadLiveStore, receiptStore } = createTimingTestStores(storesMod, tid, { backend: "claude" });
      const composer = composerMod.createComposerController({
        sessionStore,
        threadLiveStore,
        receiptStore,
        transport: createTimingTransport(async (pathUrl, reqBody) => {
          if (pathUrl === "/api/action/create" && reqBody?.trustProject !== true) {
            setNow(30_040);
            return {
              state: "failed",
              result: {
                ok: false,
                code: 409,
                notSent: true,
                errorCode: "CLAUDE_PROJECT_UNTRUSTED",
                instanceId: "claude-1",
                trustPath: "/repo/demo",
              },
            };
          }
          setNow(30_190);
          return { state: "completed", result: { ok: true, threadId: `created-${surfaceCase.name}`, turnId: "turn-1" } };
        }),
      });

      setNow(30_000);
      const out = await composer.submitMessage({
        creating: true,
        projectId: "proj-1",
        backend: "claude",
        instanceId: "claude-1",
        capabilities: { localFileInput: true },
        requireClaudeProjectTrust: true,
        confirmClaudeProjectTrust: async () => {
          setNow(30_080);
          return true;
        },
        draft: {
          text: "绝密新建提示词不得落入诊断",
          model: "claude-sonnet",
          reasoningEffort: "high",
          permissionMode: "default",
          images: [{ id: "img-1" }],
          files: [{ path: "/repo/a.ts" }],
        },
      });
      assert.equal(out.status, "completed");
      const hit = await waitForReport(r => r.requestId === out.receiptId);
      assert.ok(hit, `${surfaceCase.name} 端新建必须上报 send-timing`);
      assert.equal(hit.action, "create");
      assert.equal(hit.backend, "claude");
      assert.equal(hit.clientSurface, surfaceCase.expected);
      assert.equal(hit.model, "claude-sonnet");
      assert.equal(hit.reasoningEffort, "high");
      assert.equal(hit.permissionMode, "default");
      assert.equal(hit.promptChars, "绝密新建提示词不得落入诊断".length);
      assert.equal(hit.imageCount, 1);
      assert.equal(hit.fileCount, 1);
      assert.ok(Number.isFinite(hit.totalToAcceptedMs));
      assert.ok(Number.isFinite(hit.stages.precheckMs));
      assert.ok(Number.isFinite(hit.stages.projectTrustMs));
      assert.ok(Number.isFinite(hit.stages.requestMs));
      assert.ok(Number.isFinite(hit.stages.postSyncMs));
      assert.ok(!JSON.stringify(hit).includes("绝密新建提示词不得落入诊断"));

      // 信任弹窗取消 -> 未发出请求，不得上报耗时 send-timing，但须上报 client_blocked 诊断且不泄露正文。
      const timingCountBefore = reports.filter(r => r.event !== "client_blocked").length;
      const cancelled = await composer.submitMessage({
        creating: true,
        projectId: "proj-1",
        backend: "claude",
        instanceId: "claude-1",
        requireClaudeProjectTrust: true,
        confirmClaudeProjectTrust: async () => false,
        draft: { text: "取消内容" },
      });
      assert.equal(cancelled.status, "cancelled");
      const blockedHit = await waitForReport(r => r.event === "client_blocked" && r.reasonCode === "project_trust_cancelled");
      await flushReports();
      assert.equal(reports.filter(r => r.event !== "client_blocked").length, timingCountBefore, "信任确认取消时不得上报耗时 send-timing");
      assert.ok(blockedHit, "信任确认取消时须上报 client_blocked 原因");
      assert.equal(blockedHit.silent, true);
      assert.ok(!JSON.stringify(blockedHit).includes("取消内容"));
    });
  }

  // 2) setGoal、失败 errorCode、授权变更 aborted、以及 approvalController steerQueued 的 requestMs
  await withPatchedTimingEnv({}, async ({ reports, setNow, waitForReport, flushReports }) => {
    const tid = "t-515-goal";
    const { sessionStore, threadLiveStore, receiptStore } = createTimingTestStores(storesMod, tid, {
      backend: "codex",
      queuedMessages: [{ id: "q-515", prompt: "引导正文" }],
    });
    let mode = "goal";
    const composer = composerMod.createComposerController({
      sessionStore,
      threadLiveStore,
      receiptStore,
      transport: createTimingTransport(async () => {
        setNow(40_120);
        if (mode === "fail") {
          throw Object.assign(new Error("参数非法"), { code: 400, status: 400, outcomeUnknown: false });
        }
        if (mode === "abort") {
          receiptStore.setState(s => ({ authEpoch: s.authEpoch + 1 }));
          return { state: "completed", result: { threadId: tid } };
        }
        return { state: "completed", result: { threadId: tid, turnId: "goal-turn" } };
      }),
    });

    setNow(40_000);
    const goalOut = await composer.submitMessage({ creating: false, threadId: tid, backend: "codex", draft: { text: "完成重构", goalMode: true } });
    assert.equal(goalOut.action, "setGoal");
    const goalReport = await waitForReport(r => r.requestId === goalOut.receiptId);
    assert.ok(goalReport && goalReport.action === "setGoal" && goalReport.outcome === "completed");

    mode = "fail";
    setNow(41_000);
    const failOut = await composer.submitMessage({ creating: false, threadId: tid, backend: "codex", draft: { text: "触发失败" } });
    assert.equal(failOut.status, "failed");
    const failReport = await waitForReport(r => r.requestId === failOut.receiptId);
    assert.ok(failReport, "失败请求仍须上报 send-timing");
    assert.equal(failReport.outcome, "failed");
    assert.equal(failReport.errorCode, 400);
    assert.equal(failReport.totalToVisibleMs, undefined);

    mode = "abort";
    const countBeforeAbort = reports.length;
    setNow(42_000);
    const abortOut = await composer.submitMessage({ creating: false, threadId: tid, backend: "codex", draft: { text: "授权变更" } });
    assert.equal(abortOut.status, "cancelled");
    await flushReports();
    assert.equal(reports.length, countBeforeAbort, "授权变化后 isCurrent 为 false，不得再上报诊断");
    receiptStore.getState().clearPendingForTarget("main", storesMod.buildReceiptTargetKey({ threadId: tid }));

    const approval = approvalMod.createApprovalController({
      sessionStore,
      threadLiveStore,
      receiptStore,
      transport: createTimingTransport(async () => {
        setNow(43_090);
        return { state: "completed", result: { turnId: "steer-turn", queuedMessages: [] } };
      }),
    });
    setNow(43_000);
    const steerOut = await approval.steerQueuedMessage("main", tid, "q-515");
    assert.equal(steerOut.status, "completed");
    const steerReport = await waitForReport(r => r.requestId === steerOut.receiptId);
    assert.ok(steerReport && Number.isFinite(steerReport.stages.requestMs), "steerQueued 必须记录 requestMs 阶段耗时");
  });
});

test("[LP-0081] 队列项技能芯片还原、fast/permissions-saving 拦截、selectedGoal && !goalAllowed 门禁与 AGY Skill+/goal 序列化校验（搬运 quote-references.test.mjs:761,1585）", async () => {
  const [storesMod, projectorsMod, goalStateMod, viewModelMod, promptComposerMod, handlersMod, composerMod] = await loadModulesSequentially([
    "/src/stores/index.ts",
    "/src/workspace/workspaceViewProjectors.ts",
    "/src/protocol/goal/state.ts",
    "/src/workspace/conversation/composerViewModel.ts",
    "/src/workspace/conversation/PromptComposer.tsx",
    "/src/workspace/conversation/usePromptComposerHandlers.ts",
    "/src/workspace/runtime/composerController.ts",
  ]);

  // 1) 搬运 quote-references.test.mjs:761 — projectQueuedMessages 经 queueMessageDisplayPrompt 还原技能芯片
  const { codexQueued, claudeQueued, agyQueued } = buildSampleSkillQueuedMessages();
  const projectedQueue = projectorsMod.projectQueuedMessages([codexQueued, claudeQueued, agyQueued]);
  assert.equal(projectedQueue[0].displayPrompt, "$fai-ops 排查报错", "Codex 队列项带引用展示必须经 queueMessageDisplayPrompt 保留 $skill 名称");
  assert.equal(projectedQueue[1].displayPrompt, "/fai-ops 排查报错", "Claude 队列项带引用展示必须保留 /skill 名称");
  assert.equal(projectedQueue[2].displayPrompt, "/root-cause-analysis 定位超时", "Antigravity 队列项带引用展示必须保留 /skill 名称");

  // 1b) 搬运 quote-references.test.mjs:819 — antigravityUnsupportedGoalControl 显式 backend 隔离
  assert.equal(goalStateMod.antigravityUnsupportedGoalControl("/goal clear", { backend: "codex" }), "");
  assert.equal(goalStateMod.antigravityUnsupportedGoalControl("/goal pause", { backend: "claude" }), "");
  assert.ok(goalStateMod.antigravityUnsupportedGoalControl("/goal clear", { backend: "antigravity" }));
  assert.ok(goalStateMod.antigravityUnsupportedGoalControl("pause", { goalMode: true, backend: "antigravity" }));
  assert.equal(goalStateMod.antigravityUnsupportedGoalControl("/goal 修好测试", { backend: "antigravity" }), "");

  // 2) 搬运 quote-references.test.mjs:1585 Bug 1 — 队列编辑与普通发送态 fast-saving / permissions-saving 点击与快捷键拦截并弹提示
  assert.ok(handlersMod.SILENT_KEY_BLOCKED_STATES instanceof Set, "usePromptComposerHandlers.ts 必须导出 SILENT_KEY_BLOCKED_STATES");
  assert.equal(handlersMod.SILENT_KEY_BLOCKED_STATES.has("fast-saving"), false, "fast-saving 不得静默吞键，必须交由提交前置校验弹 notice");
  assert.equal(handlersMod.SILENT_KEY_BLOCKED_STATES.has("permissions-saving"), false, "permissions-saving 不得静默吞键，必须交由提交前置校验弹 notice");
  assert.equal(typeof promptComposerMod.evaluatePromptComposerPreSubmitGuard, "function", "PromptComposer.tsx 必须导出 evaluatePromptComposerPreSubmitGuard");

  for (const triggerViaKeydown of [false, true]) {
    for (const [flagKey, expectedRe] of [
      ["fastSaving", /正在保存 Fast 设置/],
      ["permissionsSaving", /正在保存权限/],
    ]) {
      let submitCalls = 0;
      const notices = [];
      const runSubmit = () => {
        const guard = promptComposerMod.evaluatePromptComposerPreSubmitGuard({
          backend: "codex",
          text: "继续发送",
          editingQueued: true,
          [flagKey]: true,
        });
        if (!guard.allowed) {
          notices.push({ msg: guard.reason, isError: guard.isError });
          return;
        }
        submitCalls += 1;
      };
      if (triggerViaKeydown) {
        let prevented = false;
        handlersMod.handleNonMenuComposerKeyDown(
          { key: "Enter", shiftKey: false, ctrlKey: false, metaKey: false, altKey: false, preventDefault: () => (prevented = true) },
          "textarea",
          {
            text: "继续发送",
            isComposerEmpty: false,
            editingQueued: true,
            queuedEditBaseline: null,
            sendShortcut: "enter",
            blockedBy: flagKey === "fastSaving" ? "fast-saving" : "permissions-saving",
            onSubmit: runSubmit,
          },
        );
        assert.equal(prevented, true);
      } else {
        runSubmit();
      }
      assert.equal(submitCalls, 0, `队列编辑 ${flagKey} (keydown=${triggerViaKeydown}) 绝不得穿透提交`);
      assert.equal(notices.length, 1);
      assert.match(notices[0].msg, expectedRe);
    }
  }
  // 控制器层并发在途 setFastMode / setThreadPermissionMode 同样必须拦截 submitMessage 且不调用后端
  {
    const tid = "t-0081-saving";
    const { sessionStore, threadLiveStore, receiptStore } = createTimingTestStores(storesMod, tid, { backend: "codex" });
    let sendApiCalls = 0;
    const notices = [];
    let releaseFast;
    let releasePerm;
    const composer = composerMod.createComposerController({
      sessionStore,
      threadLiveStore,
      receiptStore,
      onNotice: (msg, isError) => notices.push({ msg, isError }),
      transport: createTimingTransport(async pathUrl => {
        if (pathUrl === "/api/action/setFast") {
          await new Promise(resolve => (releaseFast = resolve));
          return { state: "completed", result: {} };
        }
        if (pathUrl === "/api/action/setPermissions") {
          await new Promise(resolve => (releasePerm = resolve));
          return { state: "completed", result: { threadId: tid, instanceId: "codex-1", permissionMode: "default" } };
        }
        if (pathUrl === "/api/action/send") {
          sendApiCalls += 1;
          return { state: "completed", result: { threadId: tid, turnId: "turn-ok" } };
        }
        return { state: "completed", result: {} };
      }),
    });
    const fastPending = composer.setFastMode(tid, true);
    const fastBlocked = await composer.submitMessage({ creating: false, threadId: tid, backend: "codex", draft: { text: "hello" } });
    assert.equal(fastBlocked.status, "cancelled");
    assert.equal(sendApiCalls, 0);
    assert.match(notices.at(-1)?.msg || "", /正在保存 Fast 设置/);
    releaseFast();
    await fastPending;

    const permPending = composer.setThreadPermissionMode(tid, "codex-1", "default");
    const permBlocked = await composer.submitMessage({ creating: false, threadId: tid, backend: "codex", draft: { text: "hello" } });
    assert.equal(permBlocked.status, "cancelled");
    assert.equal(sendApiCalls, 0);
    assert.match(notices.at(-1)?.msg || "", /正在保存权限/);
    releasePerm();
    await permPending;

    const readyOut = await composer.submitMessage({ creating: false, threadId: tid, backend: "codex", draft: { text: "hello" } });
    assert.equal(readyOut.status, "completed");
    assert.equal(sendApiCalls, 1);
  }

  // 3) 搬运 quote-references.test.mjs:1608 Bug 2 — selectedGoal 非空但 !goalAllowed 同步禁用发送按钮并区分 goal / quotes-conflict
  const evalSelectedGoalDisallowed = ({
    text = "继续优化",
    selectedGoal = "goal-draft-1",
    goalAllowed = false,
    editingQueued = false,
    quotedReferences = [],
    goalReason = "当前会话不支持目标模式",
  }) => {
    const vm = viewModelMod.deriveComposerSnapshot({
      backend: "codex",
      text,
      selectedGoal,
      goalMode: Boolean(selectedGoal),
      goalAllowed,
      goalReason,
      editingQueued,
      quotedReferences,
    });
    const controls = promptComposerMod.resolvePromptComposerSendControls({
      isDisabled: false,
      isPromptDisabled: false,
      sending: false,
      showStopButton: false,
      hasSubmittableContent: true,
      quoteConflictReason: vm.quoteConflictReason,
      goalMode: vm.goalMode,
      goalAllowed,
      goalReason,
      editingQueued,
      blockedBy: vm.blockedBy,
    });
    return {
      goalMode: vm.goalMode && vm.sendAriaLabel === "创建目标",
      quoteConflictReason: vm.quoteConflictReason,
      blockedBy: controls.blockedBy,
      disabled: controls.sendDisabled,
      title: controls.sendTitleOverride || vm.sendTitle,
    };
  };

  const restoredGoalNoQuotes = evalSelectedGoalDisallowed({
    selectedGoal: "goal-draft-1",
    goalAllowed: false,
    quotedReferences: [],
    goalReason: "临时侧边会话不创建持续目标，请返回主会话设置",
  });
  assert.equal(restoredGoalNoQuotes.goalMode, true, "草稿恢复 selectedGoal 但 !goalAllowed 时必须保持 goalMode === true");
  assert.equal(restoredGoalNoQuotes.blockedBy, "goal");
  assert.equal(restoredGoalNoQuotes.disabled, true, "此时必须同步禁用发送按钮");
  assert.equal(restoredGoalNoQuotes.title, "临时侧边会话不创建持续目标，请返回主会话设置");

  const restoredGoalWithQuotes = evalSelectedGoalDisallowed({
    selectedGoal: "goal-draft-1",
    goalAllowed: false,
    quotedReferences: [{ id: "q1", kind: "message", text: "引用内容" }],
    goalReason: "",
  });
  assert.equal(restoredGoalWithQuotes.goalMode, true);
  assert.match(restoredGoalWithQuotes.quoteConflictReason, /目标模式暂不支持附带引用/);
  assert.equal(restoredGoalWithQuotes.blockedBy, "quotes-conflict");
  assert.equal(restoredGoalWithQuotes.disabled, true);
  assert.equal(restoredGoalWithQuotes.title, restoredGoalWithQuotes.quoteConflictReason);

  const typedGoalDisallowed = evalSelectedGoalDisallowed({
    text: "/goal 手打目标",
    selectedGoal: null,
    goalAllowed: false,
    quotedReferences: [],
  });
  assert.equal(typedGoalDisallowed.goalMode, false, "!goalAllowed 且无 selectedGoal 时 typedGoal 仍受 backendGoalReady 守卫为 null");

  // 4) 搬运 quote-references.test.mjs:1656 Bug 3 — Antigravity [Skill] + /goal、/goal clear 与失效 Skill (path === "") 剥离校验
  const agySkill = { name: "fai-ops", command: "fai-ops", backend: "antigravity", path: "antigravity-skill:fai-ops", _offset: 0 };
  const brokenSkill = { name: "broken", path: "", _offset: 0 };
  const runAgySubmit = async ({ text, skills = [], goalMode = false }) => {
    const tid = "t-0081-agy";
    const { sessionStore, threadLiveStore, receiptStore } = createTimingTestStores(storesMod, tid, { backend: "antigravity" });
    const notices = [];
    let apiCalls = 0;
    const composer = composerMod.createComposerController({
      sessionStore,
      threadLiveStore,
      receiptStore,
      onNotice: (msg, isError) => notices.push({ msg, isError }),
      transport: createTimingTransport(async () => {
        apiCalls += 1;
        return { state: "completed", result: { threadId: tid, turnId: "turn-agy" } };
      }),
    });
    const out = await composer.submitMessage({
      creating: false,
      threadId: tid,
      backend: "antigravity",
      draft: { text, skills, goalMode },
    });
    return { passed: out.status === "completed" && apiCalls === 1, notices };
  };

  for (const c of [
    { input: { text: "/goal", skills: [agySkill] }, msg: "AGY 普通发送 [Skill] + /goal 不得被误拦" },
    { input: { text: "/goal clear", skills: [agySkill] }, msg: "AGY 普通发送 [Skill] + /goal clear 不得被误拦" },
    { input: { text: "clear", skills: [agySkill], goalMode: true }, msg: "AGY 目标模式 [Skill] + clear 序列化为 /fai-ops clear 不得被误拦" },
  ]) {
    assert.deepEqual(await runAgySubmit(c.input), { passed: true, notices: [] }, c.msg);
  }
  for (const c of [
    { input: { text: "/goal clear", skills: [brokenSkill] }, msg: "AGY 普通发送失效 Skill (path === '') + /goal clear 剥离后必须拦截" },
    { input: { text: "/goal clear", skills: [brokenSkill], goalMode: true }, msg: "AGY 目标模式失效 Skill + /goal clear 剥离后必须拦截" },
  ]) {
    const res = await runAgySubmit(c.input);
    assert.equal(res.passed, false, c.msg);
    assert.match(res.notices[0]?.msg || "", /Antigravity 仅支持 \/goal/);
  }
});

// ============================================================================
// LPK-aux-perm-p0-01: LP-0470 / LP-0247 / LP-0534 / LP-0123 / LP-0126 / LP-0504
// ============================================================================

test("[LP-0470] 主会话空闲 Claude 输入按 90s 节流热身 warmSession，取回排队草稿按 Ctrl+Z 走普通撤销不触发 onUndoQueuedEdit", async () => {
  const [storesMod, composerMod, handlersMod] = await loadModulesSequentially([
    "/src/stores/index.ts",
    "/src/workspace/runtime/composerController.ts",
    "/src/workspace/conversation/usePromptComposerHandlers.ts",
  ]);

  // 1) 分支 1：主会话空闲可编辑 Claude 且 warmSession=true 时按 90s 节流热身
  const tid = "claude-01234567-89ab-4cde-8fab-0123456789ab";
  const { sessionStore, threadLiveStore, receiptStore } = createTimingTestStores(storesMod, tid, { backend: "claude" });
  const warmCalls = [];
  let fakeNow = 10_000;
  const origDateNow = Date.now;
  Date.now = () => fakeNow;
  try {
    const composer = composerMod.createComposerController({
      sessionStore,
      threadLiveStore,
      receiptStore,
      transport: createTimingTransport(async (pathUrl, body) => {
        if (pathUrl === "/api/action/warmSession") warmCalls.push(body);
        return { state: "completed", result: {} };
      }),
    });
    assert.equal(
      composer.warmSessionOnInput({ threadId: tid, backend: "claude", text: "hello", creating: false, capabilities: { warmSession: false } }),
      false,
      "服务端未声明 warmSession 能力时不得发送热身请求",
    );
    assert.equal(
      composer.warmSessionOnInput({ threadId: tid, backend: "claude", text: "   ", creating: false, capabilities: { warmSession: true } }),
      false,
      "空白输入不触发热身",
    );
    assert.equal(
      composer.warmSessionOnInput({ threadId: tid, backend: "claude", text: "hi", creating: true, capabilities: { warmSession: true } }),
      false,
      "新建态不触发热身",
    );
    assert.equal(
      composer.warmSessionOnInput({ threadId: tid, backend: "claude", text: "hi", creating: false, capabilities: { warmSession: true } }),
      true,
      "空闲可编辑 Claude 会话输入非空文本应触发首次热身",
    );
    fakeNow += 30_000;
    assert.equal(
      composer.warmSessionOnInput({ threadId: tid, backend: "claude", text: "hi again", creating: false, capabilities: { warmSession: true } }),
      false,
      "90 秒内同一会话不得重复热身",
    );
    fakeNow += 61_000;
    assert.equal(
      composer.warmSessionOnInput({ threadId: tid, backend: "claude", text: "hi 91s", creating: false, capabilities: { warmSession: true } }),
      true,
      "超过 90 秒后允许再次热身",
    );
    assert.deepEqual(warmCalls, [{ threadId: tid }, { threadId: tid }]);
  } finally {
    Date.now = origDateNow;
  }

  // 2) 分支 2：按 6072e9be6 queued-edit.js:756-759，取回排队消息为普通草稿后 Ctrl+Z/Cmd+Z 遵循普通编辑器撤销历史，不再拦截调用 onUndoQueuedEdit
  for (const modKey of ["ctrlKey", "metaKey"]) {
    let prevented = false;
    let undoQueuedCalls = 0;
    const handled = handlersMod.handleNonMenuComposerKeyDown(
      {
        key: "z",
        ctrlKey: modKey === "ctrlKey",
        metaKey: modKey === "metaKey",
        altKey: false,
        shiftKey: false,
        preventDefault: () => {
          prevented = true;
        },
      },
      "textarea",
      {
        text: "取回的排队内容",
        isComposerEmpty: false,
        editingQueued: true,
        queuedEditBaseline: "取回的排队内容",
        sendShortcut: "enter",
        onUndoQueuedEdit: () => {
          undoQueuedCalls += 1;
        },
        onSubmit: () => {},
      },
    );
    assert.equal(handled, false, `${modKey}+Z 必须放行给普通编辑器撤销历史`);
    assert.equal(prevented, false, `${modKey}+Z 不得 preventDefault 阻断原生撤销`);
    assert.equal(undoQueuedCalls, 0, `${modKey}+Z 不得触发 onUndoQueuedEdit 误清元数据`);
  }
});

test("[LP-0247] 斜杠菜单内置提示词优化命令、共用彩色 Emoji 图标、保留命令外输入并遵守禁用态（搬运 10-workspace-metrics-prosemirror.case.mjs:4666）", async () => {
  const [acModel, acMenuMod, handlersMod, auxMod] = await loadModulesSequentially([
    "/src/workspace/conversation/composerAutocompleteModel.ts",
    "/src/workspace/conversation/ComposerAutocompleteMenu.tsx",
    "/src/workspace/conversation/usePromptComposerHandlers.ts",
    "/src/workspace/useWorkspaceRootAux.ts",
  ]);
  const React = (await import("react")).default;
  const { renderToStaticMarkup } = await import("react-dom/server");

  assert.equal(typeof acModel.buildBuiltinSlashCommandItems, "function", "必须导出 buildBuiltinSlashCommandItems 构造内置斜杠命令");
  assert.equal(typeof handlersMod.executeSlashCommandItem, "function", "必须导出 executeSlashCommandItem 执行内置斜杠命令");
  assert.equal(typeof auxMod.consumePendingSlashPromptOptimizationText, "function", "useWorkspaceRootAux 须支持消费斜杠触发后的同步剩余正文");

  const enabledCommands = acModel.buildBuiltinSlashCommandItems({
    creating: false,
    isSidePane: false,
    readOnly: false,
    disabled: false,
    canCompact: true,
    compactionDisabled: false,
    compactUsageText: "",
    hasCompactHandler: true,
    goalSupported: true,
    goalMode: false,
    goalDisabledReason: "",
    scheduledAtMs: null,
    hasGoalHandler: true,
    promptOptimizationSupported: true,
    promptOptimizationStatus: "idle",
    hasPromptOptimizeHandler: true,
  });

  // 在已有正文后输入 /提示、/prompt、/optimize 均可搜到「提示词优化」
  for (const query of ["提示", "prompt", "optimize"]) {
    const filtered = acModel.filterSlashAutocompleteItems(enabledCommands, query);
    assert.equal(filtered.commands.length, 1, `/${query} 必须命中唯一「提示词优化」内置命令`);
    assert.equal(filtered.commands[0].id, "promptOptimize");
    assert.equal(filtered.commands[0].displayName || filtered.commands[0].name, "提示词优化");
    assert.equal(filtered.commands[0].description, "使用已配置的模型改写当前输入");
    assert.equal(filtered.commands[0].disabled, false);
  }

  // 渲染校验：使用与工具栏一致的彩色 .prompt-optimize-emoji（✨️）且带 aria-hidden="true"
  const optCmd = enabledCommands.find(item => item.id === "promptOptimize");
  const menuHtml = renderToStaticMarkup(
    React.createElement(acMenuMod.ComposerAutocompleteMenu, {
      activeQuery: { trigger: "/", query: "prompt", raw: "/prompt", start: 6, end: 13 },
      slashItems: enabledCommands,
      workspaceFiles: [],
      activeIndex: 0,
      onActiveIndexChange: () => {},
      onSelectSlashItem: () => {},
      onSelectFileMention: () => {},
    }),
  );
  assert.match(menuHtml, /prompt-optimize-emoji/);
  assert.match(menuHtml, /\u2728\uFE0F/);
  assert.match(menuHtml, /aria-hidden="true"/);
  assert.match(menuHtml, /提示词优化/);

  // 点击执行：仅移除当前 /prompt，保留命令外正文“请整理需求 ”，并同步把剩余正文写入优化通道
  let curText = "请整理需求 /prompt";
  let curCaret = curText.length;
  let activatedCount = 0;
  let capturedOptText = null;
  const runOptimize = item => {
    assert.equal(item.id, "promptOptimize");
    capturedOptText = auxMod.consumePendingSlashPromptOptimizationText() ?? curText;
    activatedCount += 1;
  };
  const clickRes = handlersMod.executeSlashCommandItem(
    optCmd,
    { trigger: "/", query: "prompt", raw: "/prompt", start: 6, end: 13 },
    {
      text: curText,
      onTextChange: next => {
        curText = next;
      },
      onCaretChange: pos => {
        curCaret = pos;
      },
      onExecuteSlashCommand: runOptimize,
    },
  );
  assert.equal(clickRes.executed, true);
  assert.equal(curText, "请整理需求 ", "执行 /prompt 后仅移除命令文本，保留命令外输入");
  assert.equal(curCaret, 6);
  assert.equal(capturedOptText, "请整理需求 ", "同步触发优化时必须拿到移除 /prompt 后的剩余正文");
  assert.equal(activatedCount, 1);

  // 工具栏优化不可用（未开启或只读）时斜杠项同步 disabled，点击和 Enter 均不得绕过限制
  const disabledCommands = acModel.buildBuiltinSlashCommandItems({
    creating: false,
    isSidePane: false,
    readOnly: false,
    disabled: false,
    canCompact: false,
    goalSupported: false,
    promptOptimizationSupported: false,
    promptOptimizationStatus: "idle",
    hasPromptOptimizeHandler: true,
  });
  const disabledOpt = disabledCommands.find(item => item.id === "promptOptimize");
  assert.equal(disabledOpt?.disabled, true, "独立优化服务未开启时仍以禁用态展示");
  let disabledText = "/optimize";
  const blockedClick = handlersMod.executeSlashCommandItem(
    disabledOpt,
    { trigger: "/", query: "optimize", raw: "/optimize", start: 0, end: 9 },
    {
      text: disabledText,
      onTextChange: next => {
        disabledText = next;
      },
      onCaretChange: () => {},
      onExecuteSlashCommand: runOptimize,
    },
  );
  assert.equal(blockedClick.executed, false);
  assert.equal(disabledText, "/optimize", "点击禁用命令不得改写文本");
  assert.equal(activatedCount, 1, "工具栏优化不可用时不从斜杠菜单绕过限制");

  // 键盘 Enter 路径：禁用态不触发，启用态触发第二次
  const disabledFlat = acMenuMod.buildFlattenedAutocompleteEntries(
    { trigger: "/", query: "optimize", raw: "/optimize", start: 0, end: 9 },
    disabledCommands,
    [],
  ).flat;
  let enterSelectCalls = 0;
  handlersMod.handleAutocompleteMenuKey(
    { key: "Enter", shiftKey: false, ctrlKey: false, metaKey: false, altKey: false, preventDefault: () => {} },
    {
      activeTriggerQuery: { trigger: "/", query: "optimize", raw: "/optimize", start: 0, end: 9 },
      flatEntries: disabledFlat,
      autocompleteIndex: 0,
      text: "/optimize",
      backend: "codex",
      setAutocompleteIndex: () => {},
      onSelectSlashItem: () => {
        enterSelectCalls += 1;
      },
      onSelectFileMention: () => {},
      onEscapeTrigger: () => {},
    },
  );
  assert.equal(enterSelectCalls, 0, "键盘 Enter 确认禁用命令不得触发执行");

  let enterText = "整理需求 /optimize";
  const enabledFlat = acMenuMod.buildFlattenedAutocompleteEntries(
    { trigger: "/", query: "optimize", raw: "/optimize", start: 5, end: 14 },
    enabledCommands,
    [],
  ).flat;
  const enterHandled = handlersMod.handleAutocompleteMenuKey(
    { key: "Enter", shiftKey: false, ctrlKey: false, metaKey: false, altKey: false, preventDefault: () => {} },
    {
      activeTriggerQuery: { trigger: "/", query: "optimize", raw: "/optimize", start: 5, end: 14 },
      flatEntries: enabledFlat,
      autocompleteIndex: 0,
      text: enterText,
      backend: "codex",
      setAutocompleteIndex: () => {},
      onSelectSlashItem: (item, query) =>
        handlersMod.executeSlashCommandItem(item, query, {
          text: enterText,
          onTextChange: next => {
            enterText = next;
          },
          onCaretChange: () => {},
          onExecuteSlashCommand: runOptimize,
        }),
      onSelectFileMention: () => {},
      onEscapeTrigger: () => {},
    },
  );
  assert.equal(enterHandled, true);
  assert.equal(enterText, "整理需求 ");
  assert.equal(activatedCount, 2, "键盘确认 promptOptimize 斜杠命令应同样触发 activateOptimization()");
});

test("[LP-0534] 斜杠菜单 queuedDraftEditing 门控、已选 Skill 去重 + CamelHumps 排序、底栏内置命令组与跳过禁用项", async () => {
  const [acModel, acMenuMod, handlersMod] = await loadModulesSequentially([
    "/src/workspace/conversation/composerAutocompleteModel.ts",
    "/src/workspace/conversation/ComposerAutocompleteMenu.tsx",
    "/src/workspace/conversation/usePromptComposerHandlers.ts",
  ]);

  assert.equal(typeof acModel.isQueuedSkillBlocked, "function", "必须导出 isQueuedSkillBlocked 门控函数");
  assert.equal(typeof acModel.resolveNextEnabledAutocompleteIndex, "function", "必须导出 resolveNextEnabledAutocompleteIndex");

  // 1) isQueuedSkillBlocked：仅 editingQueued.completeInput 且支持 queuedDraftEditing 时放开 Skill 输入
  assert.equal(acModel.isQueuedSkillBlocked({ editingQueued: false, queuedDraftEditingSupported: false }), false, "普通草稿不阻断 / 菜单");
  assert.equal(
    acModel.isQueuedSkillBlocked({ editingQueued: true, completeInput: false, queuedDraftEditingSupported: true }),
    true,
    "非 completeInput 排队编辑阻断 / 菜单",
  );
  assert.equal(
    acModel.isQueuedSkillBlocked({ editingQueued: true, completeInput: true, queuedDraftEditingSupported: false }),
    true,
    "服务端不支持 queuedDraftEditing 时阻断 / 菜单",
  );
  assert.equal(
    acModel.isQueuedSkillBlocked({ editingQueued: true, completeInput: true, queuedDraftEditingSupported: true }),
    false,
    "completeInput 且支持 queuedDraftEditing 时放开 / 菜单",
  );

  // 2) 排除已选中 Skill + CamelHumps/多词/连写排序
  const slashItems = [
    {
      id: "s1",
      kind: "skill",
      name: "superpowers:systematic-debugging",
      displayName: "superpowers:systematic-debugging",
      path: "/skills/ssd.md",
      description: "系统化排障",
    },
    { id: "s2", kind: "skill", name: "simple-debug", displayName: "simple-debug", path: "/skills/sd.md", description: "简单调试" },
    { id: "s3", kind: "skill", name: "codeReviewHelper", displayName: "codeReviewHelper", path: "/skills/crh.md", description: "代码审查助手" },
    ...acModel.buildBuiltinSlashCommandItems({
      creating: false,
      isSidePane: false,
      readOnly: false,
      disabled: false,
      canCompact: true,
      compactionDisabled: true,
      compactUsageText: "已用 40%",
      hasCompactHandler: true,
      goalSupported: true,
      goalMode: false,
      goalDisabledReason: "",
      scheduledAtMs: null,
      hasGoalHandler: true,
      promptOptimizationSupported: true,
      promptOptimizationStatus: "idle",
      hasPromptOptimizeHandler: true,
    }),
  ];
  const selectedSkills = [{ name: "simple-debug", path: "/skills/sd.md" }];
  const filtered = acModel.filterSlashAutocompleteItems(slashItems, "debug", selectedSkills);
  assert.deepEqual(
    filtered.skills.map(s => s.name),
    ["superpowers:systematic-debugging"],
    "已选中的 Skill 必须从 / 候选列表中排除",
  );
  const camelFiltered = acModel.filterSlashAutocompleteItems(slashItems, "cRH", selectedSkills);
  assert.equal(camelFiltered.skills[0]?.name, "codeReviewHelper", "必须支持 CamelHumps 匹配");

  const entries = acMenuMod.buildFlattenedAutocompleteEntries({ trigger: "/", query: "", raw: "/", start: 0, end: 1 }, slashItems, [], selectedSkills);
  assert.equal(
    entries.skills.some(s => s.name === "simple-debug"),
    false,
    "buildFlattenedAutocompleteEntries 必须透传 selectedSkills 排除已选 Skill",
  );
  assert.deepEqual(
    entries.commands.map(c => c.id),
    ["compact", "goal", "promptOptimize"],
    "底部内置命令固定包含压缩、目标、提示词优化",
  );

  // 3) 键盘 ArrowDown / ArrowUp 必须跳过禁用的 compact 命令
  const compactIdx = entries.flat.findIndex(e => e.slashItem?.id === "compact");
  const goalIdx = entries.flat.findIndex(e => e.slashItem?.id === "goal");
  let nextIdx = compactIdx - 1;
  handlersMod.handleAutocompleteMenuKey(
    { key: "ArrowDown", shiftKey: false, ctrlKey: false, metaKey: false, altKey: false, preventDefault: () => {} },
    {
      activeTriggerQuery: { trigger: "/", query: "", raw: "/", start: 0, end: 1 },
      flatEntries: entries.flat,
      autocompleteIndex: nextIdx,
      text: "/",
      backend: "codex",
      setAutocompleteIndex: updater => {
        nextIdx = typeof updater === "function" ? updater(nextIdx) : updater;
      },
      onSelectSlashItem: () => {},
      onSelectFileMention: () => {},
      onEscapeTrigger: () => {},
    },
  );
  assert.equal(nextIdx, goalIdx, "ArrowDown 必须跳过禁用态的压缩项直接落到下一个可用项");
});

test("[LP-0123][LP-0126] + 菜单复用 buildComposerAddMenuOptions 统一 UI-010 门禁、固定 5 项顺序与 localFileInput 显隐/禁用", async () => {
  const [menusMod, rulesMod] = await loadModulesSequentially([
    "/src/workspace/conversation/ComposerToolbarMenus.tsx",
    "/src/protocol/composer/composer-rules.ts",
  ]);
  const { ACTION_GUARD_CODES } = await import("../assets/harness/core/action-guards.js");
  const caps = { canUseGoalAndSchedule: true, canManageAttachments: true, canUseSkills: true, readOnly: false };

  // 1) LP-0123 UI-010：额度受限 + 运行中 + 暂停排队，普通发送报 quota_limited，但 + 菜单定时发送必须启用
  const baseSnapshot = {
    readOnly: false,
    connected: true,
    hasThread: true,
    hasDraft: true,
    creating: false,
    running: true,
    quotaLimited: true,
    supportsScheduled: true,
    supportsGoal: true,
    goalMode: false,
    editingMessage: false,
    editingQueued: false,
  };
  const baseGuards = rulesMod.evaluateComposerActionGuards(baseSnapshot);
  assert.equal(baseGuards.send.code, ACTION_GUARD_CODES.QUOTA_LIMITED);
  assert.equal(baseGuards.schedule.allowed, true);
  const ui010Items = menusMod.buildComposerAddMenuItems({
    capabilities: caps,
    guards: baseGuards,
    canCompact: true,
    goalSupported: true,
    localFilesSupported: true,
    onOpenScheduleDialog: () => {},
    onTriggerCompaction: () => {},
    onToggleGoalMode: () => {},
    onPickFilesAndFolders: () => {},
    onPickImages: () => {},
  });
  assert.deepEqual(
    ui010Items.map(item => item.label),
    ["定时发送", "压缩", "目标", "文件和文件夹", "图片"],
    "LP-0126：+ 菜单必须固定按定时发送、压缩、目标、文件和文件夹、图片排序",
  );
  assert.equal(ui010Items.find(item => item.id === "schedule")?.disabled, false, "LP-0123：额度受限+运行中时 + 菜单定时发送必须启用");

  // 2) LP-0123：叠加队列编辑态（editingQueued）按 editing 拦截并显示「请先完成消息或队列编辑」
  const editingGuards = rulesMod.evaluateComposerActionGuards({ ...baseSnapshot, editingQueued: true });
  const editingItems = menusMod.buildComposerAddMenuItems({
    capabilities: caps,
    guards: editingGuards,
    canCompact: true,
    goalSupported: true,
    localFilesSupported: true,
    onOpenScheduleDialog: () => {},
    onTriggerCompaction: () => {},
    onToggleGoalMode: () => {},
    onPickFilesAndFolders: () => {},
    onPickImages: () => {},
  });
  const editingSchedule = editingItems.find(item => item.id === "schedule");
  assert.equal(editingSchedule?.disabled, true, "队列编辑态定时发送必须禁用");
  assert.match(String(editingSchedule?.description || ""), /请先完成消息或队列编辑/);

  // 3) LP-0123 & LP-0126：目标模式按 goal_mode_conflict 禁用定时发送；旧服务 localFileInput=false 禁用文件和文件夹；不支持本地文件输入时隐藏文件和文件夹
  const goalGuards = rulesMod.evaluateComposerActionGuards({ ...baseSnapshot, goalMode: true });
  const goalItems = menusMod.buildComposerAddMenuItems({
    capabilities: caps,
    guards: goalGuards,
    goalMode: true,
    canCompact: true,
    goalSupported: true,
    localFilesSupported: true,
    localFilesDisabled: true,
    onOpenScheduleDialog: () => {},
    onTriggerCompaction: () => {},
    onToggleGoalMode: () => {},
    onPickFilesAndFolders: () => {},
    onPickImages: () => {},
  });
  assert.equal(goalItems.find(item => item.id === "schedule")?.disabled, true, "目标模式下定时发送必须禁用");
  assert.match(String(goalItems.find(item => item.id === "schedule")?.description || ""), /目标模式不支持定时发送/);
  assert.equal(goalItems.find(item => item.id === "files")?.disabled, true, "旧服务 localFileInput=false 时必须禁用文件和文件夹");

  const mobileItems = menusMod.buildComposerAddMenuItems({
    capabilities: caps,
    canCompact: true,
    goalSupported: true,
    localFilesSupported: false,
    onTriggerCompaction: () => {},
    onToggleGoalMode: () => {},
    onPickImages: () => {},
  });
  assert.deepEqual(
    mobileItems.map(item => item.label),
    ["压缩", "目标", "图片"],
    "不支持本地文件输入且无定时发送时隐藏文件和文件夹，仅保留压缩、目标、图片",
  );
  assert.equal(typeof rulesMod.buildComposerAddMenuOptions, "function");
});

test("[LP-0504] 权限按钮支持原生未知待生效说明、保存中 data-saving/aria-busy、完整禁用矩阵与 10 条悬停 title", async () => {
  const [menusMod, rulesMod] = await loadModulesSequentially([
    "/src/workspace/conversation/ComposerToolbarMenus.tsx",
    "/src/protocol/composer/composer-rules.ts",
  ]);
  const React = (await import("react")).default;
  const { renderToStaticMarkup } = await import("react-dom/server");

  assert.equal(typeof rulesMod.resolveComposerPermissionControlState, "function", "必须导出 resolveComposerPermissionControlState");

  // 1) 原生权限未知（effectiveMode=null）且 pendingMode 存在时仍必须显示待生效说明并透传原生 reason
  const unknownNativePending = rulesMod.resolveComposerPermissionControlState({
    backend: "claude",
    creating: false,
    permissionMode: "plan",
    buttonLabel: "计划",
    pendingMode: "plan",
    effectiveMode: null,
    pendingReason: "等待当前轮次工具结束",
    supportedCount: 3,
  });
  assert.equal(unknownNativePending.showPendingNote, true, "原生权限未知时仍必须显示待生效说明");
  assert.equal(unknownNativePending.pendingDescription, "已选“计划”，待生效；当前权限未知。等待当前轮次工具结束");
  assert.equal(unknownNativePending.triggerTitle, "已选“计划”，待生效；当前权限未知。等待当前轮次工具结束");

  // 2) 全部 10 条悬停 title 分支（对齐 permissions.js:212-233）
  const titleCases = [
    [{ backend: "claude", buttonLabel: "计划", saving: true }, "正在保存会话权限"],
    [
      { backend: "claude", buttonLabel: "计划", pendingMode: "plan", effectiveMode: "default", effectiveLabel: "默认", pendingReason: "" },
      "已选“计划”，待生效；当前“默认”。原生允许时自动应用，不中断任务。",
    ],
    [{ backend: "codex", buttonLabel: "自动", queued: true }, "当前权限：自动；已有待发消息按原选择执行，仅后续新轮次使用新选择"],
    [{ backend: "codex", buttonLabel: "自动", waiting: true }, "当前权限：自动；仅后续新轮次生效"],
    [{ backend: "antigravity", buttonLabel: "默认", waiting: true }, "当前权限：默认；实时应用"],
    [{ backend: "claude", buttonLabel: "默认", waiting: true }, "当前权限：默认；原生允许时切换，无法安全切换时保存待生效，不中断当前任务"],
    [{ backend: "codex", buttonLabel: "权限", nativeDefaultsLoading: true, permissionMode: "" }, "正在读取 Codex 服务默认权限"],
    [{ backend: "claude", buttonLabel: "权限", catalogError: "读取超时", supportedCount: 0 }, "实例权限读取失败：读取超时；点击重新读取"],
    [{ backend: "claude", buttonLabel: "权限", supportedCount: 0 }, "暂无法确认该 Claude CLI 支持的权限模式，点击重新读取"],
    [{ backend: "antigravity", buttonLabel: "默认" }, "当前权限：默认；实时生效"],
    [{ backend: "codex", buttonLabel: "自动" }, "当前权限：自动；仅此会话的后续新轮次生效"],
  ];
  for (const [input, expected] of titleCases) {
    const out = rulesMod.resolveComposerPermissionControlState({ supportedCount: 3, ...input });
    assert.equal(out.triggerTitle, expected, `权限 title 分支不匹配: ${JSON.stringify(input)}`);
  }

  // 3) 完整禁用条件矩阵（permissions.js:182-193）
  const baseEnabled = {
    sessionInstanceEnabled: true,
    readOnly: false,
    connected: true,
    busy: false,
    stopping: false,
    hasPendingReceipt: false,
    editingMessage: false,
    editingQueued: false,
    deleting: false,
    saving: false,
    creating: false,
    selectedThreadId: "t-1",
  };
  assert.equal(rulesMod.resolveComposerPermissionControlState({ backend: "claude", buttonLabel: "默认", ...baseEnabled }).disabled, false);
  for (const override of [
    { sessionInstanceEnabled: false },
    { readOnly: true },
    { connected: false },
    { busy: true },
    { stopping: true },
    { hasPendingReceipt: true },
    { editingMessage: true },
    { editingQueued: true },
    { deleting: true },
    { saving: true },
    { creating: false, selectedThreadId: "" },
  ]) {
    const out = rulesMod.resolveComposerPermissionControlState({ backend: "claude", buttonLabel: "默认", ...baseEnabled, ...override });
    assert.equal(out.disabled, true, `禁用条件 ${JSON.stringify(override)} 必须禁用权限按钮`);
  }

  // 4) ComposerPermissionSelect 渲染 saving=true 时输出 data-saving="true"、aria-busy="true" 与禁用态，以及原生未知待生效说明
  const savingHtml = renderToStaticMarkup(
    React.createElement(menusMod.ComposerPermissionSelect, {
      backend: "claude",
      visible: true,
      permissionMode: "plan",
      supportedModes: ["default", "acceptEdits", "plan"],
      saving: true,
    }),
  );
  assert.match(savingHtml, /data-saving="true"/);
  assert.match(savingHtml, /aria-busy="true"/);
  assert.match(savingHtml, /正在保存会话权限/);

  const unknownPendingHtml = renderToStaticMarkup(
    React.createElement(menusMod.ComposerPermissionSelect, {
      backend: "claude",
      visible: true,
      permissionMode: "plan",
      supportedModes: ["default", "acceptEdits", "plan"],
      pendingMode: "plan",
      effectiveMode: null,
      pendingReason: "等待当前轮次完成",
    }),
  );
  assert.match(unknownPendingHtml, /data-permission-pending="true"/);
  assert.match(unknownPendingHtml, /当前权限未知。等待当前轮次完成/);
});

// 搬运旧用例：scripts/harness-ui-state/02-attachments-fast-usage.case.mjs:2212-2253
test("[LP-0136] 编辑区暂存视频渲染封面缩略图与播放角标，点击复用统一视频预览弹窗", async () => {
  const [barMod, helpersMod, videoCtrlMod] = await loadModulesSequentially([
    "/src/workspace/conversation/ComposerAttachmentsBar.tsx",
    "/src/workspace/conversation/ConversationPaneHelpers.tsx",
    "/src/workspace/media/useSharedVideoController.ts",
  ]);
  const React = (await import("react")).default;
  const { renderToStaticMarkup } = await import("react-dom/server");

  const videoEntry = {
    id: "staged-video-77",
    kind: "file",
    name: "录屏演示.mp4",
    sizeBytes: 2048,
    staged: { id: "00000000-0000-4000-8000-000000000077", index: 0, entries: 1 },
  };
  const expectedPoster = "/api/input-files/00000000-0000-4000-8000-000000000077/0/video/poster";
  const expectedVideo = "/api/input-files/00000000-0000-4000-8000-000000000077/0/video";

  // 1) stagedVideoPreview 开启时：渲染 1 张 .composer-video-attachment 卡片、button 触发器、poster 封面与 .composer-video-play-badge
  const enabledHtml = renderToStaticMarkup(
    React.createElement(barMod.ComposerAttachmentsBar, {
      attachments: [videoEntry],
      allowStagedVideoPreview: true,
      onPreviewVideo: () => {},
    }),
  );
  assert.equal((enabledHtml.match(/<figure\b/g) || []).length, 1, "应仅渲染 1 个暂存视频附件卡片");
  assert.match(enabledHtml, /class="[^"]*\bcomposer-video-attachment\b[^"]*"/, "卡片必须带 .composer-video-attachment");
  assert.match(enabledHtml, /<button\b[^>]*class="[^"]*\bcomposer-video-preview-trigger\b[^"]*"/, "触发器必须是 button 元素");
  assert.match(enabledHtml, new RegExp(`<img\\b[^>]*src="${expectedPoster}"`), "封面 img src 必须指向 /api/input-files/.../video/poster");
  assert.match(enabledHtml, /class="[^"]*\bcomposer-video-play-badge\b[^"]*"/, "必须渲染 .composer-video-play-badge 播放角标");
  assert.match(enabledHtml, /aria-label="预览视频 录屏演示\.mp4"/, "预览按钮必须声明视频无障碍名称");

  // 2) stagedVideoPreview 关闭时：降级为普通文件图标，不请求 /video/poster 且不渲染视频卡片类与播放角标
  const disabledHtml = renderToStaticMarkup(
    React.createElement(barMod.ComposerAttachmentsBar, {
      attachments: [videoEntry],
      allowStagedVideoPreview: false,
      onPreviewVideo: () => {},
    }),
  );
  assert.equal(disabledHtml.includes("composer-video-attachment"), false, "未开启 stagedVideoPreview 时不得渲染视频预览卡片");
  assert.equal(disabledHtml.includes("/video/poster"), false, "未开启 stagedVideoPreview 时不得请求 /video/poster");
  assert.equal(disabledHtml.includes("composer-video-play-badge"), false, "未开启 stagedVideoPreview 时不得渲染播放角标");

  // 3) 点击触发器构造的统一视频预览弹窗目标与 SharedVideoLightbox 线路放行/控件契约对齐旧测试
  const target = helpersMod.buildAttachmentVideoPreviewTarget(videoEntry);
  assert.deepEqual(target, {
    src: expectedVideo,
    poster: expectedPoster,
    title: "录屏演示.mp4",
  });
  const safeRoutes = videoCtrlMod.resolveSafeRoutes(undefined, target.src, url => [url]);
  assert.deepEqual(safeRoutes, [expectedVideo], "SharedVideoLightbox 必须放行暂存视频 /api/input-files/.../video 播放线路");

  const lightboxSrc = readFileSync(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/media/SharedVideoLightbox.tsx"), "utf8");
  assert.match(lightboxSrc, /id="video-preview-dialog"/, "统一视频预览弹窗必须保持 #video-preview-dialog");
  assert.match(lightboxSrc, /aria-label=\{`视频预览：\$\{title\}`\}/, "视频预览弹窗必须声明 aria-label='视频预览：<标题>'");
  assert.match(lightboxSrc, /poster=\{ctrl\.safePoster \|\| undefined\}/, "视频元素必须绑定 poster 封面");
  assert.match(lightboxSrc, /className="video-preview-play\b/, "视频预览弹窗必须包含 .video-preview-play 播放按钮");
});

// ============================================================================
// LPK-composer-guard-p0-01: LP-0536 / LP-0472 / LP-0473 / LP-0074 / LP-0548
// ============================================================================

// 搬运旧用例：scripts/harness-ui-state/07-ownership-deletion-send-recovery.case.mjs & session-send-controller.js:233-286,1401-1435
test("[LP-0536] quotaLimited 全链路禁用发送与前拦截、侧边线程独立解析、submitMessage 透传及侧边 retryOwnership 接线", async () => {
  const [composerMod, viewModelMod, ctrlMod, auxMod, storesMod] = await loadModulesSequentially([
    "/src/workspace/conversation/PromptComposer.tsx",
    "/src/workspace/conversation/composerViewModel.ts",
    "/src/workspace/runtime/composerController.ts",
    "/src/workspace/useWorkspaceRootAux.ts",
    "/src/stores/index.ts",
  ]);

  // 1) resolvePromptComposerSendControls：quotaLimited / blockedBy="quota-limited" 必须禁用发送按钮并输出额度受限提示，停止态与队列编辑态不误禁
  const quotaControls = composerMod.resolvePromptComposerSendControls({
    isDisabled: false,
    isPromptDisabled: false,
    sending: false,
    showStopButton: false,
    hasSubmittableContent: true,
    blockedBy: "quota-limited",
    quotaLimited: true,
    quotaLimitedReason: "当前额度受限，暂无法立即发送",
  });
  assert.equal(quotaControls.sendDisabled, true, "quotaLimited=true 时必须禁用发送按钮");
  assert.equal(quotaControls.blockedBy, "quota-limited");
  assert.match(quotaControls.sendTitleOverride, /额度受限/);

  const stopUnderQuota = composerMod.resolvePromptComposerSendControls({
    isDisabled: false,
    isPromptDisabled: false,
    sending: false,
    showStopButton: true,
    hasSubmittableContent: false,
    blockedBy: "quota-limited",
    quotaLimited: true,
  });
  assert.equal(stopUnderQuota.sendDisabled, false, "停止态不得被 quotaLimited 禁用");

  const queuedEditUnderQuota = composerMod.resolvePromptComposerSendControls({
    isDisabled: false,
    isPromptDisabled: false,
    sending: false,
    showStopButton: false,
    hasSubmittableContent: true,
    editingQueued: true,
    quotaLimited: true,
  });
  assert.equal(queuedEditUnderQuota.sendDisabled, false, "队列编辑提交不得被 quotaLimited 误禁");

  // 2) evaluatePromptComposerPreSubmitGuard：快捷键或提交放行时拦截 quotaLimited 并返回错误提示，队列编辑态放行
  const quotaPreGuard = composerMod.evaluatePromptComposerPreSubmitGuard({
    backend: "codex",
    text: "hello",
    quotaLimited: true,
    quotaLimitedReason: "当前额度受限，暂无法立即发送",
    hasSubmittableContent: true,
  });
  assert.equal(quotaPreGuard.allowed, false, "前置校验必须拦截 quotaLimited");
  assert.equal(quotaPreGuard.code, "quota-limited");
  assert.equal(quotaPreGuard.isError, true);
  assert.match(quotaPreGuard.reason, /额度受限/);

  const queuedEditPreGuard = composerMod.evaluatePromptComposerPreSubmitGuard({
    backend: "codex",
    text: "hello",
    editingQueued: true,
    quotaLimited: true,
    hasSubmittableContent: true,
  });
  assert.equal(queuedEditPreGuard.allowed, true, "editingQueued 放行提交");

  // 3) buildPromptComposerRuntimeView 支持显式 quotaLimited 透传，resolvePromptComposerThreadId 侧边面板独立解析侧边 threadId
  assert.equal(typeof composerMod.resolvePromptComposerThreadId, "function", "PromptComposer 必须导出 resolvePromptComposerThreadId");
  assert.equal(
    composerMod.resolvePromptComposerThreadId({ isSidePane: true, paneId: "side-pane-side-42" }, "main-1"),
    "side-42",
    "侧边面板必须按自身 paneId/threadId 解析线程，避免错读主会话 threadMeta",
  );
  assert.equal(composerMod.resolvePromptComposerThreadId({ isSidePane: false, paneId: "main-pane" }, "main-1"), "main-1");
  const explicitQuotaView = viewModelMod.buildPromptComposerRuntimeView(
    {
      backend: "claude",
      capabilities: {
        readOnly: false,
        canManageAttachments: true,
        canSwitchModel: true,
        canSwitchReasoningEffort: true,
        canSwitchPermissionMode: true,
        canUseGoalAndSchedule: true,
      },
      text: "hi",
      onTextChange: () => {},
      quotaLimited: true,
    },
    { selectedThreadId: "side-42", sessionCapabilities: {}, threadMeta: null, hasSubmittableContent: true },
  );
  assert.equal(explicitQuotaView.viewModel.blockedBy, "quota-limited");
  assert.match(explicitQuotaView.viewModel.sendTitle, /额度受限/);

  // 4) composerController.submitMessage 在 thread.quotaLimited=true 时拦截普通发送与运行中入队，0 次网络提交
  const { sessionStore, threadLiveStore, receiptStore } = createTimingTestStores(storesMod, "t-quota", { backend: "codex", running: true });
  threadLiveStore.getState().ingestThreadMeta("t-quota", { quotaLimited: true, capabilities: { queue: true } });
  const reqs = [];
  const notices = [];
  const ctrl = ctrlMod.createComposerController({
    transport: createTimingTransport(async (url, body) => {
      reqs.push({ url, body });
      return { ok: true, result: { turnId: "turn-1" } };
    }),
    sessionStore,
    threadLiveStore,
    receiptStore,
    onNotice: (msg, isErr) => notices.push({ msg, isErr }),
  });
  const outcome = await ctrl.submitMessage({
    creating: false,
    threadId: "t-quota",
    backend: "codex",
    draft: { text: "测试额度受限", sendMode: "steer" },
  });
  assert.equal(outcome.status, "cancelled", "quotaLimited 线程必须拦截提交");
  assert.equal(reqs.length, 0, "quotaLimited 拦截不得发出网络请求");
  assert.ok(
    notices.some(n => /额度受限/.test(n.msg)),
    "拦截时应提示额度受限原因",
  );
  ctrl.dispose();

  // 5) runExternalOwnershipRetry 仅核对占用、释放后聚焦、失败报错；SideSessionView 接入外部占用重试与 quotaLimited 透传
  const retryNotices = [];
  let focused = 0;
  let reloaded = 0;
  const startTarget = { creating: false, threadId: "side-own", selectionToken: 1, authScope: "s1", nativeConnectionVersion: 1 };
  await auxMod.runExternalOwnershipRetry({
    startTarget,
    getCurrentTarget: () => startTarget,
    connected: true,
    reloadThread: async () => {
      reloaded += 1;
    },
    getLatestThread: () => ({ id: "side-own", externalWriter: false }),
    isReadOnly: () => false,
    showNotice: (msg, isErr) => retryNotices.push({ msg, isErr }),
    onReleasedFocus: () => {
      focused += 1;
    },
  });
  assert.equal(reloaded, 1);
  assert.equal(focused, 1);
  assert.equal(retryNotices.length, 0);

  await auxMod.runExternalOwnershipRetry({
    startTarget,
    getCurrentTarget: () => startTarget,
    connected: true,
    reloadThread: async () => {
      throw new Error("网络断开");
    },
    getLatestThread: () => ({ id: "side-own", externalWriter: true }),
    isReadOnly: () => false,
    showNotice: (msg, isErr) => retryNotices.push({ msg, isErr }),
    onReleasedFocus: () => {},
  });
  assert.equal(retryNotices[0]?.msg, "检查会话占用失败：网络断开");
  assert.equal(retryNotices[0]?.isErr, true);

  const sideSrc = [
    readFileSync(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/reader/SideSessionView.tsx"), "utf8"),
    readFileSync(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/reader/SideSessionViewParts.tsx"), "utf8"),
    readFileSync(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/reader/SideSessionViewHooks.tsx"), "utf8"),
  ].join("\n");
  assert.match(sideSrc, /useExternalOwnershipActions\(/, "SideSessionView 必须接入外部占用重试与释放控制器");
  assert.match(sideSrc, /onRetryExternalWriter=/, "SideSessionView 必须透传 onRetryExternalWriter");
  assert.match(sideSrc, /quotaLimited:\s*rawThread\?\.quotaLimited === true/, "SideSessionView.handleSubmitPrompt 必须透传 quotaLimited");
});

// 搬运旧逻辑分支：assets/harness/features/composer/composer-editor-bindings.js:451-540,592-600
test("[LP-0472] 表单提交只读/停止分支、发送按钮 pointerdown 防失焦、行内 Skill/文件芯片无项目与目录提示", async () => {
  const [composerMod] = await loadModulesSequentially(["/src/workspace/conversation/PromptComposer.tsx"]);

  // 1) form.onsubmit：只读静默返回；stop 态调 onStop；send 态调 onSubmit
  assert.equal(typeof composerMod.handlePromptComposerFormSubmit, "function", "必须导出 handlePromptComposerFormSubmit");
  let prevented = 0;
  let stops = 0;
  let submits = 0;
  const mkEv = () => ({
    preventDefault() {
      prevented += 1;
    },
  });
  composerMod.handlePromptComposerFormSubmit(mkEv(), {
    readOnly: true,
    primaryButtonAction: "stop",
    onStop: () => {
      stops += 1;
    },
    onSubmit: () => {
      submits += 1;
    },
  });
  assert.equal(prevented, 1);
  assert.equal(stops, 0, "只读态 form.onsubmit 不得调用 stop");
  assert.equal(submits, 0, "只读态 form.onsubmit 不得调用 submit");

  composerMod.handlePromptComposerFormSubmit(mkEv(), {
    readOnly: false,
    primaryButtonAction: "stop",
    onStop: () => {
      stops += 1;
    },
    onSubmit: () => {
      submits += 1;
    },
  });
  assert.equal(stops, 1, "stop 态 form.onsubmit 必须调用 onStop");
  assert.equal(submits, 0);

  composerMod.handlePromptComposerFormSubmit(mkEv(), {
    readOnly: false,
    primaryButtonAction: "send",
    onStop: () => {
      stops += 1;
    },
    onSubmit: () => {
      submits += 1;
    },
  });
  assert.equal(submits, 1, "send 态 form.onsubmit 必须调用 onSubmit");

  // 2) sendBtn.onpointerdown：主左键 + 非 stop + 焦点在编辑器内时 preventDefault 防止先失焦
  assert.equal(typeof composerMod.handleComposerSendButtonPointerDown, "function", "必须导出 handleComposerSendButtonPointerDown");
  let pdPrevented = 0;
  const mkPtr = (isPrimary, button) => ({
    isPrimary,
    button,
    preventDefault() {
      pdPrevented += 1;
    },
  });
  composerMod.handleComposerSendButtonPointerDown(mkPtr(true, 0), { primaryButtonAction: "send", isEditorFocused: true });
  assert.equal(pdPrevented, 1, "聚焦态点击发送按钮必须 preventDefault 防失焦");
  composerMod.handleComposerSendButtonPointerDown(mkPtr(true, 0), { primaryButtonAction: "stop", isEditorFocused: true });
  composerMod.handleComposerSendButtonPointerDown(mkPtr(true, 2), { primaryButtonAction: "send", isEditorFocused: true });
  composerMod.handleComposerSendButtonPointerDown(mkPtr(false, 0), { primaryButtonAction: "send", isEditorFocused: true });
  composerMod.handleComposerSendButtonPointerDown(mkPtr(true, 0), { primaryButtonAction: "send", isEditorFocused: false });
  assert.equal(pdPrevented, 1, "停止态/右键/非主指针/未聚焦时不得 preventDefault");

  // 3) 点击 .inline-skill 芯片：无项目提示、有项目打开、回退 onOpenFileMention、互斥关闭补全菜单
  assert.equal(typeof composerMod.handleComposerSkillChipOpen, "function", "必须导出 handleComposerSkillChipOpen");
  const notices = [];
  const openedFiles = [];
  let closedMenus = 0;
  composerMod.handleComposerSkillChipOpen("/skills/demo/SKILL.md", {
    hasWorkspace: false,
    closeAutocompleteMenus: () => {
      closedMenus += 1;
    },
    onNotice: (msg, isErr) => notices.push({ msg, isErr: Boolean(isErr) }),
    onOpenSkillFile: p => openedFiles.push({ kind: "skill", path: p }),
  });
  assert.equal(closedMenus, 1);
  assert.equal(openedFiles.length, 0);
  assert.deepEqual(notices.at(-1), { msg: "请先选择项目后再查看 Skill 文件", isErr: false });

  composerMod.handleComposerSkillChipOpen("/skills/demo/SKILL.md", {
    hasWorkspace: true,
    closeAutocompleteMenus: () => {
      closedMenus += 1;
    },
    onNotice: (msg, isErr) => notices.push({ msg, isErr: Boolean(isErr) }),
    onOpenFileMention: p => openedFiles.push({ kind: "fallback", path: p }),
  });
  assert.equal(closedMenus, 2);
  assert.deepEqual(openedFiles.at(-1), { kind: "fallback", path: "/skills/demo/SKILL.md" });

  // 4) 点击 .inline-file 芯片：无项目提示、目录打开文件树并提示「已打开工作区文件树：...」、文件直接打开
  assert.equal(typeof composerMod.handleComposerFileMentionChipOpen, "function", "必须导出 handleComposerFileMentionChipOpen");
  const fileCalls = [];
  composerMod.handleComposerFileMentionChipOpen(
    "src/utils",
    { isDir: true },
    {
      hasThread: false,
      creating: true,
      selectedProjectId: null,
      closeAutocompleteMenus: () => {
        closedMenus += 1;
      },
      onNotice: (msg, isErr) => notices.push({ msg, isErr: Boolean(isErr) }),
      onOpenFileMention: (p, o) => fileCalls.push({ p, o }),
    },
  );
  assert.equal(fileCalls.length, 0);
  assert.deepEqual(notices.at(-1), { msg: "请先选择项目后再查看工作区文件", isErr: false });

  composerMod.handleComposerFileMentionChipOpen(
    "src/utils",
    { isDir: true, projectId: "proj-1" },
    {
      hasThread: false,
      creating: true,
      selectedProjectId: "proj-1",
      resolveProjectName: id => (id === "proj-1" ? "Alpha" : ""),
      closeAutocompleteMenus: () => {
        closedMenus += 1;
      },
      onNotice: (msg, isErr) => notices.push({ msg, isErr: Boolean(isErr) }),
      onOpenFileMention: (p, o) => fileCalls.push({ p, o }),
    },
  );
  assert.equal(fileCalls.length, 1);
  assert.deepEqual(notices.at(-1), { msg: "已打开工作区文件树：Alpha · src/utils/", isErr: false });

  composerMod.handleComposerFileMentionChipOpen(
    "src/app.ts",
    { isDir: false },
    {
      hasThread: true,
      creating: false,
      selectedProjectId: null,
      closeAutocompleteMenus: () => {},
      onNotice: (msg, isErr) => notices.push({ msg, isErr: Boolean(isErr) }),
      onOpenFileMention: (p, o) => fileCalls.push({ p, o }),
    },
  );
  assert.equal(fileCalls.length, 2);
  assert.equal(notices.length, 3, "打开普通工作区文件不应弹出目录树提示");

  const composerSrc = readFileSync(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/conversation/PromptComposer.tsx"), "utf8");
  assert.match(composerSrc, /handlePromptComposerFormSubmit\(/);
  assert.match(composerSrc, /handleComposerSendButtonPointerDown\(/);
  assert.match(composerSrc, /handleComposerSkillChipOpen\(/);
  assert.match(composerSrc, /handleComposerFileMentionChipOpen\(/);
});

// 搬运旧逻辑分支：assets/harness/features/composer/composer-editor-bindings.js:80-100 & new-chat.js:55-125
test("[LP-0473] 权限菜单显式重读、切项目刷新行内 @file 显示、同项目重选刷新分支与切实例关闭引用预览", async () => {
  const [composerMod, auxMod] = await loadModulesSequentially(["/src/workspace/conversation/PromptComposer.tsx", "/src/workspace/useWorkspaceRootAux.ts"]);

  // 1) refreshMountedPromptFileMentionDisplays：刷新已挂载 ProseMirror 的行内 @file 显示
  assert.equal(typeof composerMod.refreshMountedPromptFileMentionDisplays, "function", "必须导出 refreshMountedPromptFileMentionDisplays");
  let refreshCalls = 0;
  const refreshed = composerMod.refreshMountedPromptFileMentionDisplays(null, {
    view: {
      refreshFileMentionDisplays: () => {
        refreshCalls += 1;
      },
    },
    destroy: () => {},
  });
  assert.equal(refreshed, true);
  assert.equal(refreshCalls, 1, "必须调用 ProseMirror refreshFileMentionDisplays()");

  // 2) handleComposerProjectSelection：同项目重选仍触发分支刷新，不同项目调用 onProjectChange 并关闭引用预览
  assert.equal(typeof composerMod.handleComposerProjectSelection, "function", "必须导出 handleComposerProjectSelection");
  let branchRefreshes = 0;
  let quoteClosed = 0;
  const switchedProjects = [];
  const selectProject = nextId =>
    composerMod.handleComposerProjectSelection(nextId, {
      creating: true,
      currentProjectId: "proj-a",
      onProjectChange: id => switchedProjects.push(id),
      onRefreshBranch: () => {
        branchRefreshes += 1;
      },
      onCloseQuotePreview: () => {
        quoteClosed += 1;
      },
    });
  selectProject("proj-a");
  assert.equal(branchRefreshes, 1, "同项目重选必须触发 refreshNewChatBranch");
  assert.equal(switchedProjects.length, 0, "同项目重选不重复走切项目流程");

  selectProject("proj-b");
  assert.deepEqual(switchedProjects, ["proj-b"]);
  assert.equal(quoteClosed, 1, "切换项目必须关闭行内引用预览");

  // 3) 权限目录失败缓存后显式重读（explicit: true）恢复目录（Claude / Antigravity）
  let catalogAttempts = 0;
  const snapshots = [];
  const permCtrl = auxMod.createPermissionCatalogController({
    getScope: () => "scope-perm",
    loadPermissions: async () => {
      catalogAttempts += 1;
      if (catalogAttempts === 1) throw new Error("临时超时");
      return {
        backend: "claude",
        instanceId: "claude:local",
        supportedModes: ["default", "acceptEdits", "plan"],
        settings: { permissionMode: "default" },
      };
    },
    onChange: catalogs => snapshots.push(catalogs["claude:local"]),
  });
  await permCtrl.load("claude:local", { explicit: false });
  assert.equal(catalogAttempts, 1);
  await permCtrl.load("claude:local", { explicit: false });
  assert.equal(catalogAttempts, 1, "自动同步遇错误缓存应防循环");
  await permCtrl.load("claude:local", { explicit: true });
  assert.equal(catalogAttempts, 2, "点击/键盘显式打开权限菜单必须跳过错误缓存重读");
  assert.deepEqual(snapshots.at(-1)?.modes, ["default", "acceptEdits", "plan"]);
  permCtrl.dispose();

  // 4) PromptComposer 监听 elves:refresh-file-mentions 并在项目/实例切换关闭引用预览；useWorkspaceRootAux 监听分支刷新事件
  const composerSrc = readFileSync(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/conversation/PromptComposer.tsx"), "utf8");
  assert.match(composerSrc, /elves:refresh-file-mentions/, "PromptComposer 必须监听 elves:refresh-file-mentions 刷新 @file 显示");
  assert.match(composerSrc, /closeInlineQuotePreview\(\)/, "PromptComposer 必须在切项目/切实例时关闭行内引用预览");
  const auxSrc = readFileSync(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/useWorkspaceRootAux.ts"), "utf8");
  assert.match(auxSrc, /elves:refresh-new-chat-branch/, "useWorkspaceRootAux 必须监听 elves:refresh-new-chat-branch 刷新新建分支");
});

// 搬运旧用例：scripts/harness-ui-state/14-skeleton-scheduled-redesign.case.mjs:3252,3341,3344
test("[LP-0074] 排队取回深度回归：定时首空格/纯芯片/混合_order 合并单源收口、弹层阻断 ArrowUp 与侧边会话取回过滤", async () => {
  const [auxMod, handlersMod, storesMod, sideMod] = await loadModulesSequentially([
    "/src/workspace/useWorkspaceRootAux.ts",
    "/src/workspace/conversation/usePromptComposerHandlers.ts",
    "/src/stores/index.ts",
    "/src/workspace/reader/SideSessionView.tsx",
  ]);

  // 1) 旧用例 14-skeleton-scheduled-redesign.case.mjs:3252 & 3344：useWorkspaceRootAux.mergeOrdinaryDrafts 单源复刻全部边界
  const mergedMulti = auxMod.mergeOrdinaryDrafts(
    {
      text: "现有草稿",
      skills: [{ name: "skill-0", path: "/0", _offset: 2, _order: 0 }],
      scheduledAtMs: 1_800_000_000_000,
      permissionMode: "default",
    },
    {
      text: "取回消息正文",
      skills: [
        { name: "skill-b", path: "/b", _offset: 4, _order: 1 },
        { name: "skill-a", path: "/a", _offset: 0, _order: 0 },
      ],
      fileMentions: [{ path: "src/a.js", name: "a.js", isDir: false, _offset: 2, _order: 2 }],
      attachments: [{ id: "att-1", kind: "image", name: "x.png", mime: "image/png", dataUrl: "data:image/png;base64,AQID", size: 3 }],
    },
  );
  assert.equal(mergedMulti.text, "现有草稿\n取回消息正文");
  assert.equal(mergedMulti.skills.length, 3);
  assert.equal(mergedMulti.skills[1]._offset, 9, "合并后后续 Skill 偏移须按前文长度+换行精确平移");
  assert.equal(mergedMulti.skills[2]._offset, 5);
  assert.equal(mergedMulti.fileMentions[0]._offset, 7);
  assert.equal(mergedMulti.scheduledAtMs, 1_800_000_000_000);
  assert.equal(mergedMulti.permissionMode, "default");

  const scheduledMerged = auxMod.mergeOrdinaryDrafts(
    { text: " ", scheduledAtMs: 1_800_000_000_000 },
    { text: "排队正文", skills: [{ name: "s", path: "/s", _offset: 0 }] },
  );
  assert.equal(scheduledMerged.text, " 排队正文", "定时草稿仅有首空格占位时合并不得产生多余换行");
  assert.equal(scheduledMerged.skills[0]._offset, 1);

  const atomOnlyMerged = auxMod.mergeOrdinaryDrafts(
    { text: "前文", inlineQuotes: [{ id: "iq-base", kind: "message", text: "b", _offset: 0 }] },
    { text: "", skills: [{ name: "inc", path: "/inc", _offset: 0, _order: 0 }] },
  );
  assert.equal(atomOnlyMerged.text, "前文\n", "纯芯片无文本消息合入带文本草稿时须补分隔换行");
  assert.equal(atomOnlyMerged.skills[0]._offset, 3);

  const mixedOrderMerged = auxMod.mergeOrdinaryDrafts(
    { text: "", inlineQuotes: [{ id: "iq-base", kind: "message", text: "b", _offset: 0 }] },
    { text: "", skills: [{ name: "inc", path: "/inc", _offset: 0, _order: 0 }] },
  );
  assert.ok(
    mixedOrderMerged.inlineQuotes[0]._order < mixedOrderMerged.skills[0]._order,
    "即使 base 缺少 _order 且 kindOrder 更大，合并后仍须保持 base 在 incoming 之前",
  );

  // 2) 旧用例 14-skeleton-scheduled-redesign.case.mjs:3341：打开弹窗（hasActivePopup / overlayStore）或 repeat 时按 ArrowUp 不得穿透取回队列
  let recallHits = 0;
  const mkArrowUp = (repeat = false) => ({
    key: "ArrowUp",
    altKey: false,
    ctrlKey: false,
    metaKey: false,
    shiftKey: false,
    repeat,
    preventDefault() {},
  });
  const runArrowUpRecall = (repeat, extraOpts = {}) =>
    handlersMod.handleNonMenuComposerKeyDown(mkArrowUp(repeat), "prosemirror", {
      text: "",
      isComposerEmpty: true,
      editingQueued: false,
      queuedEditBaseline: null,
      sendShortcut: "enter",
      onRecallLastQueuedMessage: () => {
        recallHits += 1;
      },
      onSubmit: () => {},
      ...extraOpts,
    });
  const blockedByExplicit = runArrowUpRecall(false, { hasActivePopup: true });
  assert.equal(blockedByExplicit, false, "显式 hasActivePopup=true 时按 ArrowUp 不得触发取回队列");
  assert.equal(recallHits, 0);

  storesMod.useOverlayStore.getState().openOverlay({ id: "lp-0074-menu", kind: "menu", close: () => {} });
  try {
    const blockedByStore = runArrowUpRecall(false);
    assert.equal(blockedByStore, false, "overlayStore 有打开弹层时按 ArrowUp 不得穿透取回队列");
    assert.equal(recallHits, 0);
  } finally {
    storesMod.useOverlayStore.getState().closeOverlay("lp-0074-menu");
  }

  const blockedByRepeat = runArrowUpRecall(true);
  assert.equal(blockedByRepeat, false, "长按 repeat ArrowUp 不得重复取回");
  assert.equal(recallHits, 0);

  const allowedRecall = runArrowUpRecall(false);
  assert.equal(allowedRecall, true);
  assert.equal(recallHits, 1, "空输入框且无弹层时按 ArrowUp 应触发取回队列");

  // 3) SideSessionView 侧边会话空框按 ↑ 过滤 compact/accepted 且取回合并草稿不置 editingQueued=true
  assert.equal(typeof sideMod.selectSideRecallableQueuedMessage, "function", "SideSessionView 必须导出 selectSideRecallableQueuedMessage");
  const picked = sideMod.selectSideRecallableQueuedMessage(
    [
      { id: "q-1", prompt: "第一条" },
      { id: "q-2", prompt: "第二条" },
      { id: "q-3", prompt: "已接收", remoteDeliveryState: "accepted" },
      { id: "q-4", prompt: "压缩项", action: "compact" },
    ],
    { backend: "codex" },
  );
  assert.equal(picked?.id, "q-2", "侧边空框按 ↑ 必须跳过 compact 与 accepted 项取回 q-2");
  const claudeBlocked = sideMod.selectSideRecallableQueuedMessage([{ id: "q-1", prompt: "第一条" }], {
    backend: "claude",
    remoteQueue: false,
  });
  assert.equal(claudeBlocked, null, "Claude 无 remoteQueue 时不得触发上键取回");

  const sideSrc = [
    readFileSync(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/reader/SideSessionView.tsx"), "utf8"),
    readFileSync(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/reader/SideSessionViewParts.tsx"), "utf8"),
    readFileSync(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/reader/SideSessionViewHooks.tsx"), "utf8"),
  ].join("\n");
  assert.match(sideSrc, /executeQueuedMessageWithdrawToDraft\(/, "SideSessionView 必须复用 executeQueuedMessageWithdrawToDraft 合并草稿");
  assert.match(sideSrc, /selectSideRecallableQueuedMessage\(/, "SideSessionView 必须使用 selectSideRecallableQueuedMessage 过滤上键取回");
  assert.doesNotMatch(sideSrc, /setEditingQueued\(true\)/, "排队消息取回即普通草稿，侧边会话不得进入受限 editingQueued=true 态");
});

// 搬运旧用例：scripts/harness-ui-state/11-compaction-fork-scheduled.case.mjs:2951-3059
test("[LP-0548] 输入时提前启动 Claude CLI：90 秒节流续期、12 项门控（含 thread.readOnly）、失败静默与 32 条 LRU 驱逐", async () => {
  const [ctrlMod, storesMod] = await loadModulesSequentially(["/src/workspace/runtime/composerController.ts", "/src/stores/index.ts"]);

  const makeHarness = (overrides = {}) => {
    let nowMs = 1_000_000;
    const calls = [];
    const notices = [];
    const tid = overrides.selectedId === undefined ? "claude-thread" : overrides.selectedId;
    const { sessionStore, threadLiveStore, receiptStore } = createTimingTestStores(storesMod, tid || "placeholder", {
      backend: overrides.backend ?? "claude",
      running: overrides.active === true,
    });
    sessionStore.setState({
      selectedThreadId: tid,
      connected: overrides.connected !== false,
      readOnly: overrides.sessionReadOnly === true,
    });
    if (overrides.busy === true) {
      receiptStore.getState().setActivity("main", { busy: true, sending: true });
    }
    const baseThread =
      overrides.thread === undefined ? { id: "claude-thread", backend: overrides.backend ?? "claude", status: { type: "idle" } } : overrides.thread;
    if (tid && baseThread) {
      threadLiveStore.getState().putLiveSnapshot(tid, {
        thread: {
          ...baseThread,
          ...(overrides.externalWriter ? { externalWriter: true } : {}),
          ...(overrides.threadReadOnly ? { readOnly: true } : {}),
        },
        turns: overrides.active ? [{ id: "turn-active", status: "inProgress", items: [] }] : [],
      });
    }
    const ctrl = ctrlMod.createComposerController({
      transport: {
        ...createTimingTransport(async (url, body) => {
          calls.push({ url, body });
          if (overrides.fail) throw new Error("服务端暂时不可用");
          return { ok: true };
        }),
        isReadOnly: () => overrides.transportReadOnly === true,
        now: () => nowMs,
      },
      sessionStore,
      threadLiveStore,
      receiptStore,
      onNotice: (msg, isErr) => notices.push({ msg, isErr }),
    });
    return {
      ctrl,
      calls,
      notices,
      threadLiveStore,
      sessionStore,
      receiptStore,
      advance: ms => {
        nowMs += ms;
      },
      warm: (extra = {}) =>
        ctrl.warmSessionOnInput({
          threadId: tid,
          backend: overrides.backend ?? "claude",
          text: overrides.text === undefined ? "写一半的消息" : overrides.text,
          creating: overrides.creating === true,
          capabilities: overrides.capabilities === undefined ? { warmSession: true } : overrides.capabilities,
          ...extra,
        }),
    };
  };

  // 1) 同一会话 90 秒最多提交一次，输入持续时在收回前续期
  const h1 = makeHarness();
  assert.equal(h1.warm(), true);
  assert.equal(h1.warm(), false);
  assert.deepEqual(h1.calls, [{ url: "/api/action/warmSession", body: { threadId: "claude-thread" } }]);
  h1.advance(89_000);
  assert.equal(h1.warm(), false, "90 秒内不重复提交");
  h1.advance(2_000);
  assert.equal(h1.warm(), true, "超过 90 秒续期提交");
  assert.equal(h1.calls.length, 2);
  h1.ctrl.dispose();

  // 2) 全部 12 项前置条件门控（含 thread.readOnly === true）
  const blockedCases = {
    没有声明能力的旧服务端: { capabilities: {} },
    未连接: { connected: false },
    新建会话: { creating: true },
    正在发送: { busy: true },
    不是Claude会话: { backend: "codex" },
    会话详情尚未载入: { thread: { id: "other", backend: "claude" } },
    设备只读: { transportReadOnly: true },
    线程元数据只读: { threadReadOnly: true },
    外部占用只读: { externalWriter: true },
    会话正在执行: { active: true },
    编辑框没有文字: { text: "   \n" },
    没有选中会话: { selectedId: null },
  };
  for (const [name, overrides] of Object.entries(blockedCases)) {
    const h = makeHarness(overrides);
    assert.equal(h.warm(), false, name);
    assert.equal(h.calls.length, 0, name);
    h.ctrl.dispose();
  }

  // 3) 请求失败静默且仍按 90s 节流
  const h3 = makeHarness({ fail: true });
  assert.equal(h3.warm(), true);
  await new Promise(r => setTimeout(r, 10));
  assert.equal(h3.calls.length, 1);
  assert.equal(h3.notices.length, 0, "预热失败不得弹提示");
  h3.advance(89_000);
  assert.equal(h3.warm(), false, "失败后仍受 90 秒限频保护");
  h3.advance(2_000);
  assert.equal(h3.warm(), true);
  await new Promise(r => setTimeout(r, 10));
  assert.equal(h3.calls.length, 2);
  h3.ctrl.dispose();

  // 4) 缓存上限 32 条 LRU：第 33 个不同会话驱逐第 1 个后，90s 内再次输入第 1 个会话可重新触发
  const h4 = makeHarness();
  for (let i = 0; i < 33; i += 1) {
    const id = `claude-lru-${i}`;
    h4.threadLiveStore.getState().putLiveSnapshot(id, {
      thread: { id, backend: "claude", status: { type: "idle" } },
      turns: [],
    });
    assert.equal(h4.warm({ threadId: id }), true, `会话 ${id} 应首次预热`);
  }
  assert.equal(h4.warm({ threadId: "claude-lru-0" }), true, "第 1 条被 32 上限淘汰后应允许重新预热");
  h4.ctrl.dispose();

  // 5) 统一预热能力（warmSessionUnified: true）：已有 AGY/Codex、带项目新建目标及非法权限过滤、新建发送在途拦截
  const h5 = makeHarness({
    capabilities: { warmSession: true, warmSessionUnified: true },
  });
  h5.threadLiveStore.getState().putLiveSnapshot("antigravity-u1", {
    thread: { id: "antigravity-u1", backend: "antigravity", status: { type: "idle" } },
    turns: [],
  });
  assert.equal(h5.warm({ threadId: "antigravity-u1", backend: "antigravity" }), true, "warmSessionUnified 开启后 AGY 已有会话应触发预热");
  assert.equal(
    h5.warm({
      threadId: null,
      creating: true,
      backend: "antigravity",
      instanceId: "antigravity:local",
      projectId: "proj-a",
      permissionMode: "not-a-valid-mode",
    }),
    true,
    "新建目标传入未识别 permissionMode 时自动剔除该字段并照常预热",
  );
  assert.deepEqual(h5.calls[1], {
    url: "/api/action/warmSession",
    body: {
      backend: "antigravity",
      instanceId: "antigravity:local",
      projectId: "proj-a",
    },
  });
  // backend 与 instanceId 归属不一致时拦截，避免触发 409。
  assert.equal(
    h5.warm({
      threadId: null,
      creating: true,
      backend: "claude",
      instanceId: "antigravity:local",
      projectId: "proj-a",
    }),
    false,
    "backend 与 instanceId 前缀冲突时不得发送预热请求",
  );
  // 切换授权代次（authEpoch 递增）后，旧 90s 节流缓存自动清空，允许对新授权立即预热。
  h5.ctrl.dispose();
  const h6 = makeHarness({
    capabilities: { warmSession: true, warmSessionUnified: true },
  });
  assert.equal(h6.warm(), true);
  assert.equal(h6.warm(), false, "同 authEpoch 90 秒内被节流");
  const prevEpoch = h6.receiptStore.getState().authEpoch;
  h6.receiptStore.setState({ authEpoch: prevEpoch + 1 });
  assert.equal(h6.warm(), true, "authEpoch 变化后旧节流记录必须清空，允许立即对新授权预热");
  assert.equal(h6.calls.length, 2);
  h6.ctrl.dispose();
});

test("前端 reportSendSubmitBlocked 仅上报白名单元数据并执行 1 秒同键节流", async () => {
  await withSendTimingModule({ desktop: true, now: 5000 }, ({ context, reports, setNow }) => {
    context.resetSendSubmitBlockedThrottle();
    context.reportSendSubmitBlocked({
      action: "create",
      backend: "antigravity",
      stage: "root_submit",
      reasonCode: "offline",
      creating: true,
      instanceId: "antigravity:local",
      hasProjectId: false,
      activeConnected: false,
      backendConnected: true,
      transportConnected: false,
      promptChars: 12,
      silent: true,
      prompt: "严禁泄露正文",
      text: "严禁泄露草稿",
    });
    // 1 秒内同键连点仅上报 1 次。
    setNow(5500);
    context.reportSendSubmitBlocked({
      action: "create",
      backend: "antigravity",
      stage: "root_submit",
      reasonCode: "offline",
      creating: true,
      instanceId: "antigravity:local",
    });
    // 超过 1 秒后再次上报，且禁用发送按钮点击辅助函数准确汇总附件计数。
    setNow(6100);
    context.reportComposerSendEventBlocked(
      {
        creating: true,
        backend: "codex",
        selectedInstanceId: "codex:local",
        selectedProjectId: "proj-1",
        connected: true,
        text: "",
        capabilities: { readOnly: false },
        attachments: [{ kind: "image" }, { kind: "file" }, { kind: "folder" }],
        quotes: [{ id: "q1" }],
      },
      {
        stage: "toolbar_click",
        reasonCode: "empty",
        blockedBy: "empty",
        sending: false,
        disabled: false,
      },
    );
    assert.equal(reports.length, 2);
    assert.equal(reports[0].path, "/api/diagnostics/send-timing");
    assert.equal(reports[0].body.event, "client_blocked");
    assert.equal(reports[0].body.action, "create");
    assert.equal(reports[0].body.stage, "root_submit");
    assert.equal(reports[0].body.reasonCode, "offline");
    assert.equal(reports[0].body.silent, true);
    assert.equal(reports[0].body.prompt, undefined);
    assert.equal(reports[0].body.text, undefined);
    assert.equal(reports[1].body.stage, "toolbar_click");
    assert.equal(reports[1].body.reasonCode, "empty");
    assert.equal(reports[1].body.imageCount, 1);
    assert.equal(reports[1].body.fileCount, 2);
    assert.equal(reports[1].body.quoteCount, 1);
    assert.equal(reports[1].body.hasProjectId, true);
  });
});

test("Antigravity P1：resolveComposerPermissionControlState 与 ComposerPermissionSelect 待生效说明及桌面「· 待生效」后缀渲染", async () => {
  const [menusMod, rulesMod] = await loadModulesSequentially([
    "/src/workspace/conversation/ComposerToolbarMenus.tsx",
    "/src/protocol/composer/composer-rules.ts",
  ]);
  const React = (await import("react")).default;
  const { renderToStaticMarkup } = await import("react-dom/server");

  // 1) 无自定义 pendingReason 时，Antigravity 待生效说明统一以「本轮结束后自动生效。」收尾
  const defaultPending = rulesMod.resolveComposerPermissionControlState({
    backend: "antigravity",
    creating: false,
    permissionMode: "bypassPermissions",
    buttonLabel: "无限制",
    pendingMode: "bypassPermissions",
    effectiveMode: "default",
    effectiveLabel: "询问确认",
    pendingReason: "",
    supportedCount: 4,
  });
  assert.equal(defaultPending.showPendingNote, true);
  assert.equal(defaultPending.pendingDescription, "已选“无限制”，待生效；当前“询问确认”。本轮结束后自动生效。");
  assert.equal(defaultPending.triggerTitle, "已选“无限制”，待生效；当前“询问确认”。本轮结束后自动生效。");

  // 2) 后端携带具体 pendingReason 时直接拼接该原因；原生已等于目标时不再显示待生效
  const withReason = rulesMod.resolveComposerPermissionControlState({
    backend: "antigravity",
    creating: false,
    permissionMode: "bypassPermissions",
    buttonLabel: "无限制",
    pendingMode: "bypassPermissions",
    effectiveMode: "default",
    effectiveLabel: "询问确认",
    pendingReason: "当前轮次（含运行中引导）仍按“询问确认”执行，本轮结束后自动生效。",
    supportedCount: 4,
  });
  assert.equal(withReason.showPendingNote, true);
  assert.equal(withReason.pendingDescription, "已选“无限制”，待生效；当前“询问确认”。当前轮次（含运行中引导）仍按“询问确认”执行，本轮结束后自动生效。");

  const settled = rulesMod.resolveComposerPermissionControlState({
    backend: "antigravity",
    creating: false,
    permissionMode: "bypassPermissions",
    buttonLabel: "无限制",
    pendingMode: "bypassPermissions",
    effectiveMode: "bypassPermissions",
    effectiveLabel: "无限制",
    pendingReason: "残留原因",
    supportedCount: 4,
  });
  assert.equal(settled.showPendingNote, false);
  assert.equal(settled.pendingDescription, undefined);

  // 3) ComposerPermissionSelect 渲染 Antigravity 待生效态：桌面附带「· 待生效」且宽上限放宽至 180px，<=760px 折叠隐藏后缀
  const agyPendingHtml = renderToStaticMarkup(
    React.createElement(menusMod.ComposerPermissionSelect, {
      backend: "antigravity",
      visible: true,
      permissionMode: "bypassPermissions",
      supportedModes: ["default", "accept-edits", "auto", "bypassPermissions"],
      pendingMode: "bypassPermissions",
      effectiveMode: "default",
      pendingReason: "",
    }),
  );
  assert.match(agyPendingHtml, /data-permission-pending="true"/);
  assert.match(agyPendingHtml, /data-role="permission-pending-suffix"/);
  assert.match(agyPendingHtml, /· 待生效/);
  assert.match(agyPendingHtml, /max-w-\[180px\]/);
  assert.match(agyPendingHtml, /permission-pending-suffix[^"]*max-\[760px\]:hidden/);
  assert.match(agyPendingHtml, /max-\[760px\]:w-7 max-\[760px\]:max-w-7/);
  assert.match(agyPendingHtml, /已选“无限制”，待生效；当前“询问确认”。本轮结束后自动生效。/);

  // 4) 非待生效态保持 150px 且不渲染待生效后缀；Claude 待生效态不附带 Antigravity 专属按钮后缀
  const agyNormalHtml = renderToStaticMarkup(
    React.createElement(menusMod.ComposerPermissionSelect, {
      backend: "antigravity",
      visible: true,
      permissionMode: "bypassPermissions",
      supportedModes: ["default", "accept-edits", "auto", "bypassPermissions"],
    }),
  );
  assert.match(agyNormalHtml, /max-w-\[150px\]/);
  assert.doesNotMatch(agyNormalHtml, /permission-pending-suffix/);

  const claudePendingHtml = renderToStaticMarkup(
    React.createElement(menusMod.ComposerPermissionSelect, {
      backend: "claude",
      visible: true,
      permissionMode: "plan",
      supportedModes: ["default", "acceptEdits", "plan"],
      pendingMode: "plan",
      effectiveMode: "default",
    }),
  );
  assert.match(claudePendingHtml, /data-permission-pending="true"/);
  assert.doesNotMatch(claudePendingHtml, /permission-pending-suffix/);
});
