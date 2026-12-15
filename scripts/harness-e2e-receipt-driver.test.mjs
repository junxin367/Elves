/**
 * 核心 CDP 控制流冒烟回归：使用最小化 mock 验证问答回执恢复驱动的租约入口、
 * 目标回答丢包与脱敏响应构造，以及越界/非法参数的错误兜底。
 */
import test from "node:test";
import assert from "node:assert/strict";
import "./harness-test-safety.mjs";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { createQuestionReceiptRecoveryDriver } from "./harness-e2e-receipt-driver.mjs";
import { verifyNativeEvidence } from "./harness-e2e-evidence.mjs";

const tempRoot = fileURLToPath(new URL("../temp/", import.meta.url));
const origin = "http://127.0.0.1:55447";
const questionId = JSON.stringify(["async-question", "origin-turn", "source-item"]);
const copy = value => structuredClone(value);

const stateWaiters = new Set();
function notifyStateChange() {
  for (const waiter of [...stateWaiters]) {
    if (waiter.condition()) {
      stateWaiters.delete(waiter);
      waiter.resolve();
    }
  }
}
async function until(condition) {
  if (condition()) return;
  await new Promise(resolveWait => stateWaiters.add({ condition, resolve: resolveWait }));
}

async function fixture(t) {
  await mkdir(tempRoot, { recursive: true });
  const outputDir = await mkdtemp(resolve(tempRoot, "receipt-driver-smoke-"));
  const runId = `receipt-driver-smoke-${randomUUID()}`;
  const tabId = `tab-${randomUUID()}`;
  const threadId = `main-${runId}`;
  const leaseKey = `${runId}:recovery.question_receipt:environment`;
  const scope = { kind: "authorized-tab", instanceId: `test-${runId}`, origin, servicePort: 55447, tabId };
  const state = {
    tabInfo: { id: tabId, url: `${origin}/?thread=${threadId}` },
    frame: { id: "main-frame", loaderId: "loader-initial", url: `${origin}/` },
    metadata: {
      device: { id: "real-device-from-readonly-callback", createdAtMs: Date.now() - 100, token: "never-write-device-token" },
      clientReceipts: [],
    },
    events: [],
    commands: [],
    fetchBodies: new Map(),
    pauses: new Map(),
    sequence: 0,
  };
  const emit = (method, params) => {
    const event = { method, params: copy(params), sequence: ++state.sequence, source: { tabId } };
    state.events.push(event);
    if (method === "Fetch.requestPaused") state.pauses.set(params.requestId, params);
    notifyStateChange();
    return event;
  };
  const cdp = {
    async send(method, params) {
      state.commands.push({ method, params: copy(params) });
      notifyStateChange();
      if (method === "Page.getFrameTree") return { frameTree: { frame: copy(state.frame) } };
      if (method === "Fetch.getResponseBody") return copy(state.fetchBodies.get(params.requestId));
      if (method === "Fetch.failRequest") {
        const paused = state.pauses.get(params.requestId);
        if (paused?.networkId) {
          emit("Network.loadingFailed", { requestId: paused.networkId, timestamp: Date.now() / 1000, errorText: "net::ERR_ABORTED", canceled: true });
          if (paused.request.method === "POST") {
            state.metadata.clientReceipts = [
              { id: paused.request.headers["Idempotency-Key"], threadId, requestId: questionId, deviceId: state.metadata.device.id, state: "unknown" },
            ];
          }
        }
        state.pauses.delete(params.requestId);
      }
      if (method === "Fetch.continueRequest") state.pauses.delete(params.requestId);
      notifyStateChange();
      return {};
    },
    async readEvents(options) {
      const selected = state.events.filter(event => event.sequence > options.afterSequence);
      const events = selected.slice(0, options.limit);
      if (events.length === 0 && options.timeoutMs > 0) await Promise.resolve();
      return { cursor: events.at(-1)?.sequence ?? options.afterSequence, events: copy(events), hasMore: selected.length > events.length, truncated: false };
    },
  };
  const driver = createQuestionReceiptRecoveryDriver({
    tab: { id: tabId },
    cdp,
    outputDir,
    scope,
    readTabInfo: async () => copy(state.tabInfo),
    readClientMetadata: async () => copy(state.metadata),
    newTabProof: { tabId, runId, createdAt: new Date(Date.now() - 500).toISOString(), initialUrl: origin, noExistingFetchInterception: true },
    timeoutMs: 400,
    commandTimeoutMs: 400,
    pollIntervalMs: 3,
    eventPollTimeoutMs: 10,
  });
  t.after(async () => {
    try {
      await driver.close();
    } finally {
      const absolute = resolve(outputDir);
      assert.ok(absolute.startsWith(`${resolve(tempRoot)}${sep}`));
      await rm(absolute, { recursive: true, force: true });
    }
  });
  const allRecords = [];
  const actions = [];
  async function call(operation, payload = {}, mutation = true) {
    const action = mutation ? { id: `${runId}:${operation}:${randomUUID()}`, kind: operation, threadId, status: "confirmed" } : null;
    if (action) actions.push(action);
    const input = {
      contractVersion: "remote-e2e-driver/2",
      operation,
      runId,
      caseId: "recovery.question_receipt",
      origin,
      sourceFingerprint: "a".repeat(64),
      runStartedAt: new Date(Date.now() - 1_000).toISOString(),
      capturedAfter: new Date().toISOString(),
      threadId,
      threadIds: [threadId],
      ownedThreadIds: [threadId],
      outputDir,
      ...(action ? { actionId: action.id } : {}),
      actions: action ? [action] : [],
      expectations: [
        { fact: "threadId", op: "equals", value: threadId },
        { fact: "leaseKey", op: "equals", value: leaseKey },
        { fact: "tabId", op: "equals", value: tabId },
        { fact: "unownedStateChanged", op: "equals", value: false },
      ],
      payload: {
        environmentLease: { leaseKey, scope },
        ...payload,
        ...(operation.includes("environment-") ? { leaseKey, scope, restoreOnlyOwnedChanges: true } : {}),
      },
    };
    const result = await driver[mutation ? "perform" : "observe"](input);
    if (result.status === "blocked") return { input, result, records: result.records || [] };
    const records = await verifyNativeEvidence(result.records, input, { baseDir: outputDir });
    allRecords.push(...result.records);
    return { input, result, records, facts: records[0].facts };
  }
  return {
    runId,
    tabId,
    threadId,
    scope,
    outputDir,
    cdp,
    state,
    allRecords,
    actions,
    emit,
    call,
    async startAndArm() {
      assert.equal((await call("acquire-environment-lease", { resources: ["receipts"] })).facts.leaseAcquired, true);
      assert.equal((await call("start-question-recovery-observation", { onlyCurrentTab: true, readOnly: true })).facts.observationStarted, true);
      const armed = await call("drop-question-answer-receipt", {
        threadId,
        requestId: questionId,
        onlyAction: "answer",
        preserveServerExecution: true,
        holdOnlyOriginalReceiptReadsUntilNewDocument: true,
      });
      assert.equal(armed.facts.receiptFaultArmed, true);
    },
    emitAnswer({ networkId = "answer-original", fetchId = "fetch-answer-original", targetThreadId = threadId, skip = false } = {}) {
      const request = {
        url: `${origin}/api/action/answer`,
        method: "POST",
        headers: { "Idempotency-Key": "original-receipt", Cookie: "never-write-cookie", Authorization: "Bearer never-write-auth" },
        postData: JSON.stringify({
          threadId: targetThreadId,
          requestId: questionId,
          method: "remote/requestUserInputAsync",
          response: skip ? { skip: true } : { answers: { q1: { answers: ["批准答案"] } } },
        }),
      };
      const receipt = { requestId: "original-receipt", state: "completed", result: { ok: true, threadId: targetThreadId, requestId: questionId } };
      emit("Network.requestWillBeSent", {
        requestId: networkId,
        loaderId: "loader-initial",
        frameId: "main-frame",
        wallTime: Date.now() / 1000,
        timestamp: Date.now() / 1000,
        type: "Fetch",
        request,
      });
      emit("Network.responseReceived", {
        requestId: networkId,
        timestamp: Date.now() / 1000,
        type: "Fetch",
        response: { status: 200, url: request.url, headers: { "Set-Cookie": "never-write-set-cookie" } },
      });
      state.fetchBodies.set(fetchId, { body: JSON.stringify(receipt), base64Encoded: false });
      emit("Fetch.requestPaused", { requestId: fetchId, networkId, request, resourceType: "Fetch", frameId: "main-frame", responseStatusCode: 200 });
      return receipt;
    },
  };
}

test("驱动主流程入口：获取租约、布设故障、恢复资源并通过原生证据重读", async t => {
  const f = await fixture(t);
  await f.startAndArm();
  const restored = await f.call("restore-environment-resource", { resource: "receipts" });
  assert.equal(restored.facts.stateMatchesOriginal, true);
  const inspected = await f.call("inspect-environment-lease", { resources: ["receipts"] }, false);
  assert.deepEqual(inspected.facts.currentState, inspected.facts.originalState);
  assert.equal(inspected.facts.currentState.receipts.driverObservationActive, false);
  await verifyNativeEvidence(
    f.allRecords,
    {
      runId: f.runId,
      caseId: "recovery.question_receipt",
      origin,
      sourceFingerprint: "a".repeat(64),
      threadIds: [f.threadId],
      runStartedAt: new Date(Date.now() - 5_000).toISOString(),
      actions: f.actions,
    },
    { baseDir: f.outputDir },
  );
});

test("回答响应构造：仅原 thread 批准回答丢包一次，非目标/skip 透传且证据脱敏", async t => {
  const f = await fixture(t);
  await f.startAndArm();
  f.emitAnswer({ networkId: "other-thread", fetchId: "fetch-other-thread", targetThreadId: "unowned-thread" });
  f.emitAnswer({ networkId: "skip-question", fetchId: "fetch-skip-question", skip: true });
  const receipt = f.emitAnswer();
  await until(() => f.state.commands.some(command => command.method === "Fetch.failRequest" && command.params.requestId === "fetch-answer-original"));
  const unknown = await f.call("observe-question-recovery", { phase: "unknown", questionRequestId: questionId }, false);
  assert.deepEqual(unknown.facts.answerReceipt, receipt);
  assert.equal(unknown.facts.device.token, undefined);
  for (const id of ["fetch-other-thread", "fetch-skip-question"]) {
    assert.ok(f.state.commands.some(command => command.method === "Fetch.continueRequest" && command.params.requestId === id));
  }
  const raw = await readFile(unknown.result.records[0].evidencePath, "utf8");
  for (const secret of ["never-write-auth", "never-write-cookie", "never-write-set-cookie", "never-write-device-token"]) {
    assert.equal(raw.includes(secret), false);
  }
});

test("错误兜底：拒绝 45222 越界 URL、既有 Fetch 接管与非法 scope.kind", async t => {
  const f = await fixture(t);
  f.state.tabInfo.url = "http://127.0.0.1:45222/";
  assert.equal((await f.call("acquire-environment-lease", { resources: ["receipts"] })).result.status, "blocked");
  assert.equal(f.state.commands.length, 0);

  f.state.tabInfo.url = `${origin}/`;
  f.emit("Fetch.requestPaused", { requestId: "preexisting-other-owner", request: { method: "GET", url: `${origin}/api/receipts/other`, headers: {} } });
  const existing = await f.call("acquire-environment-lease", { resources: ["receipts"] });
  assert.equal(existing.result.status, "blocked");
  assert.match(existing.result.reason, /不能接管/);

  assert.throws(
    () =>
      createQuestionReceiptRecoveryDriver({
        tab: { id: f.tabId },
        cdp: f.cdp,
        outputDir: f.outputDir,
        scope: { ...f.scope, kind: "dedicated-test-service" },
        readClientMetadata() {},
      }),
    /authorized-tab/,
  );
});
