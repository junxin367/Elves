import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import vm from "node:vm";
import { analyzeSendTimingLines, parseDurationMs } from "./analyze-send-timing.mjs";

const sendTimingSource = await readFile(new URL("../assets/harness/features/composer/send-timing.js", import.meta.url), "utf8");

function loadSendTimingModule({ desktop = false, android = false, nowValues = [100, 125, 420, 480], failReport = false } = {}) {
  const reports = [];
  let cursor = 0;
  const now = () => nowValues[Math.min(cursor++, nowValues.length - 1)];
  const context = vm.createContext({
    Date,
    Number,
    Math,
    JSON,
    Object,
    Array,
    AbortController,
    setTimeout,
    clearTimeout,
    performance: { now },
    __ELVES_CLIENT__: desktop ? { open() {} } : undefined,
    isAndroidContainer: () => android,
    currentChannelMeasurements: () => null,
    requestRemote: async (path, options) => {
      if (failReport) throw new Error("network down");
      reports.push({ path, options, body: JSON.parse(options.body) });
      return { ok: true };
    },
  });
  vm.runInContext(
    sendTimingSource.replace(/^import[\s\S]*?;\s*$/gm, "").replace(/^export /gm, ""),
    context,
  );
  return { context, reports };
}

test("前端 send-timing 正确采集各阶段耗时、单次上报且不暴露敏感内容", async () => {
  const { context, reports } = loadSendTimingModule({
    desktop: true,
    nowValues: [1000, 1450, 1520],
  });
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
  });
  timer.markStage("precheckMs", 12.4);
  timer.markStage("receiptPersistMs", 7.6);
  timer.markStage("requestMs", 430.2);
  timer.markAccepted();
  timer.markStage("postSyncMs", 70.1);
  timer.markVisible();
  timer.flush();
  timer.flush(); // 重复 flush 不得重复上报

  assert.equal(reports.length, 1);
  assert.equal(reports[0].path, "/api/diagnostics/send-timing");
  assert.deepEqual(reports[0].body, {
    requestId: "req-agy-001",
    action: "send",
    backend: "antigravity",
    instanceId: "antigravity:local",
    threadId: "antigravity-1",
    model: "gemini-2.5-pro",
    reasoningEffort: "high",
    permissionMode: "default",
    outcome: "completed",
    clientSurface: "desktop",
    promptChars: 64,
    imageCount: 1,
    fileCount: 0,
    totalToAcceptedMs: 450,
    totalToVisibleMs: 520,
    stages: {
      precheckMs: 12,
      receiptPersistMs: 8,
      requestMs: 430,
      postSyncMs: 70,
    },
  });
});

test("前端 send-timing 跳过非跟踪动作及缺失 requestId，且上报失败静默不抛错", () => {
  const skipped = loadSendTimingModule({ android: true });
  const scheduled = skipped.context.beginSendTiming({ action: "createScheduledMessage", backend: "codex" });
  scheduled.setContext({ requestId: "req-sched" });
  scheduled.flush();
  assert.equal(skipped.reports.length, 0);

  const noReqId = skipped.context.beginSendTiming({ action: "send", backend: "claude" });
  noReqId.flush();
  assert.equal(skipped.reports.length, 0);
  assert.equal(skipped.context.detectClientSurface(), "android");

  const failing = loadSendTimingModule({ failReport: true });
  const t = failing.context.beginSendTiming({ action: "create", backend: "codex" });
  t.setContext({ requestId: "req-fail-report", outcome: "completed" });
  assert.doesNotThrow(() => t.flush());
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
