/**
 * 核心离线冒烟回归：覆盖手工 Chrome 插件 E2E 证据校验器的引用完整性、源码指纹、
 * FIFO 队列历史、原生证据校验与报告汇总门禁。所有样本均在独立 OS 临时目录创建并自行清理。
 */
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import "./harness-test-safety.mjs";
import { mkdtemp, mkdir, writeFile, rm, realpath } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, dirname, resolve, sep } from "node:path";
import { execFileHidden } from "./hidden-process.mjs";
import {
  createEvidenceReference,
  verifyEvidenceReference,
  jsonPointer,
  screenshotFileType,
  sourceFingerprint,
  verifyNativeEvidence,
  verifyRemoteAccessReport,
  verifyNaturalQueueHistory,
} from "./harness-e2e-evidence.mjs";

const origin = "https://remote.example.test";
const runId = "evidence_run_123";
const scriptVersion = "test-runner-2";
const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/lZkAAAAASUVORK5CYII=", "base64");

describe("harness-e2e-evidence 核心冒烟", { concurrency: 4 }, () => {
  async function sandbox(t) {
    const directory = await mkdtemp(join(tmpdir(), "remote-access-evidence-"));
    const cleanupTarget = await realpath(directory);
    const temporaryRoot = await realpath(tmpdir());
    assert.ok(cleanupTarget.startsWith(`${temporaryRoot}${sep}`));
    t.after(async () => {
      await rm(cleanupTarget, { recursive: true, force: true });
    });
    return directory;
  }

  async function put(root, filePath, value) {
    const absolute = join(root, filePath);
    await mkdir(dirname(absolute), { recursive: true });
    await writeFile(absolute, value);
    return absolute;
  }

  async function sourceRepository(t) {
    const root = await sandbox(t);
    await execFileHidden("git", ["init", "-q", root]);
    const files = {
      ".gitignore": "temp/\n**/build/\n",
      "Cargo.toml": "[workspace]\nmembers=[]\n",
      "Cargo.lock": "# fixture\n",
      "assets/harness/app.js": "export const app = 1;\n",
      "assets/harness/recovery-store.js": "export const recovery = 1;\n",
      "assets/harness/markdown.js": "export const markdown = 1;\n",
      "crates/elves-harness/src/lib.rs": "mod notifications;\n",
      "crates/elves-harness/src/context_usage.rs": "// context\n",
      "crates/elves-harness/src/prompt_optimization/mod.rs": "// prompt route\n",
      "crates/elves-harness/src/notifications.rs": "// notifications\n",
      "crates/elves-harness/src/codex_service.rs": "// service\n",
      "crates/elves-core/src/protocol_server.rs": "// local protocol proxy\n",
      "apps/elves-android/app/src/main/java/example/ResourceStore.java": "// update\n",
      "apps/elves-android/app/src/main/java/example/NotificationService.java": "// notification\n",
      "apps/elves-android/app/src/main/AndroidManifest.xml": "<manifest />\n",
      "apps/elves-android/app/build.gradle": "// bundledWebResources\n",
      "apps/elves-android/version.properties": "versionName=0.0.1\n",
      "scripts/build-android.ps1": "# android\n",
      "scripts/harness-e2e.mjs": "// runner\n",
      "scripts/harness-e2e-evidence.mjs": "// verifier\n",
      "scripts/harness-e2e-environment.mjs": "// environment lease\n",
    };
    for (const [filePath, bytes] of Object.entries(files)) await put(root, filePath, bytes);
    return { root };
  }

  function baseRequest(extra = {}) {
    return {
      runId,
      caseId: "session.send_stream",
      origin,
      sourceFingerprint: "a".repeat(64),
      runStartedAt: new Date(Date.now() - 60_000).toISOString(),
      threadIds: ["thread-main"],
      turnIds: ["turn-1"],
      expectedFacts: { turnStatus: "completed" },
      actions: [
        {
          id: `${runId}:session.send_stream:send`,
          caseId: "session.send_stream",
          kind: "send",
          status: "confirmed",
          threadId: "thread-main",
          result: { turnId: "turn-1", receiptId: "receipt-1" },
        },
      ],
      ...extra,
    };
  }

  async function proof(root, rawChanges = {}, recordChanges = {}, file = "native.json") {
    const raw = {
      runId,
      caseId: "session.send_stream",
      origin,
      sourceFingerprint: "a".repeat(64),
      capturedAt: new Date().toISOString(),
      threadId: "thread-main",
      turnId: "turn-1",
      receiptId: "receipt-1",
      actionId: `${runId}:session.send_stream:send`,
      operation: "send",
      turnStatus: "completed",
      prompt: `[${runId}] 原始消息`,
      ...rawChanges,
    };
    const filePath = await put(root, file, `${JSON.stringify(raw, null, 2)}\n`);
    const reference = await createEvidenceReference(filePath, { baseDir: root });
    return {
      source: "rpc",
      evidencePath: reference.path,
      sha256: reference.sha256,
      size: reference.size,
      outcomePointer: "",
      actionId: `${runId}:session.send_stream:send`,
      threadId: raw.threadId,
      turnId: raw.turnId,
      receiptId: raw.receiptId,
      rawFacts: Object.fromEntries(
        Object.entries(raw)
          .filter(([, value]) => value !== undefined)
          .map(([key]) => [key, `/${key}`]),
      ),
      ...recordChanges,
    };
  }

  async function reportFixture(t) {
    const { root } = await sourceRepository(t);
    const fingerprint = await sourceFingerprint({ root });
    const native = await proof(root, { sourceFingerprint: fingerprint });
    const domPath = await put(root, "ui.dom.txt", '- heading "回归会话"\n- text: 原始消息\n');
    const pngPath = await put(root, "ui.png", png);
    const finishedAt = new Date(Date.now() + 1_000).toISOString();
    const ui = {
      kind: "ui",
      threadId: "thread-main",
      observation: { threadId: "thread-main" },
      files: {
        dom: await createEvidenceReference(domPath, { baseDir: root }),
        screenshot: await createEvidenceReference(pngPath, { baseDir: root }),
      },
    };
    const request = baseRequest({ sourceFingerprint: fingerprint });
    const report = {
      schemaVersion: 1,
      scriptVersion,
      sourceFingerprint: fingerprint,
      runId,
      origin,
      startedAt: request.runStartedAt,
      runStartedAt: request.runStartedAt,
      finishedAt,
      overall: "passed",
      actions: Object.fromEntries(request.actions.map(action => [action.id, action])),
      cases: [
        {
          id: "session.send_stream",
          required: true,
          status: "passed",
          stepsCompleted: true,
          inProgress: false,
          attempts: [{ status: "passed", finishedAt }],
          nativeExpectations: { threadIds: ["thread-main"], turnIds: ["turn-1"] },
          evidence: [ui, { kind: "native", records: [native], request }],
        },
      ],
    };
    const options = {
      root,
      baseDir: root,
      scriptVersion,
      requiredCases: [{ id: "session.send_stream", required: true }],
      caseContracts: { "session.send_stream": { expectedFacts: { turnStatus: "completed" } } },
    };
    return { root, report, options };
  }

  test("证据引用按原始字节核对 SHA-256、大小、篡改与截图魔数", async t => {
    const root = await sandbox(t);
    const file = await put(root, "capture.json", '\uFEFF{"ok":true}\r\n');
    const reference = await createEvidenceReference(file, { baseDir: root });
    const verified = await verifyEvidenceReference(reference, { baseDir: root });
    assert.equal(verified.path, resolve(file));
    await assert.rejects(verifyEvidenceReference({ ...reference, size: reference.size + 1 }, { baseDir: root }), /大小不匹配/);
    await put(root, "capture.json", '\uFEFF{"ok":false}\r\n');
    await assert.rejects(verifyEvidenceReference(reference, { baseDir: root }), /SHA-256 不匹配/);
    assert.deepEqual(screenshotFileType(png), { extension: "png", mimeType: "image/png" });
    assert.throws(() => screenshotFileType(Buffer.from("not-an-image")), /PNG|JPEG|WebP/);
    assert.equal(jsonPointer({ nested: { "a/b": 42 } }, "/nested/a~1b"), 42);
  });

  test("源码指纹对关键源码变更敏感，缺少必需输入时明确拒绝", async t => {
    const { root } = await sourceRepository(t);
    const before = await sourceFingerprint({ root });
    assert.match(before, /^[0-9a-f]{64}$/);
    await put(root, "assets/harness/app.js", "export const app = 2;\n");
    assert.notEqual(await sourceFingerprint({ root }), before);
    await rm(join(root, "assets/harness/app.js"));
    await assert.rejects(sourceFingerprint({ root }), /缺少必需输入/);
  });

  test("自然队列历史按持久消息身份 FIFO 验收，拒绝顺序颠倒与残留队列", () => {
    const entries = ["A", "B"].map(label => ({
      queueId: `physical-${label}`,
      clientUserMessageId: `logical-${label}`,
      prompt: `队列 ${label}\n\n保留空行`,
      expectedReply: `REPLY-${label}`,
    }));
    const turns = [
      { turnId: "base", status: "completed", turnStartedAtMs: 100, durationMs: 100, items: [] },
      ...entries.map((entry, index) => ({
        turnId: `next-${index}`,
        status: "completed",
        turnStartedAtMs: 210 + index * 100,
        durationMs: 90,
        params: { input: [] },
        items: [
          { type: "userMessage", id: `user-${index}`, clientId: entry.clientUserMessageId, content: [{ type: "text", text: `${entry.prompt}\n` }] },
          { type: "agentMessage", text: entry.expectedReply },
        ],
      })),
    ];
    const history = { threadId: "owned", turns, queuedMessages: [], isComplete: true };
    const expected = { threadId: "owned", previousTurnId: "base", entries };
    const verified = verifyNaturalQueueHistory(history, expected);
    assert.deepEqual(
      verified.consumed.map(value => value.turnId),
      ["next-0", "next-1"],
    );
    assert.throws(() => verifyNaturalQueueHistory({ ...history, queuedMessages: [{ id: "leftover" }] }, expected));
    assert.throws(() => verifyNaturalQueueHistory({ ...history, turns: [turns[0], turns[2], turns[1]] }, expected));
  });

  test("原生证据校验接受合法记录，拒绝缺失关键字段或身份不匹配", async t => {
    const root = await sandbox(t);
    const record = await proof(root);
    const [verified] = await verifyNativeEvidence([record], baseRequest(), { baseDir: root });
    assert.equal(verified.facts.turnStatus, "completed");
    await assert.rejects(verifyNativeEvidence([{ ...record, threadId: "wrong-thread" }], baseRequest(), { baseDir: root }));
    const missingStatus = await proof(root, { turnStatus: undefined }, {}, "missing-status.json");
    await assert.rejects(verifyNativeEvidence([missingStatus], baseRequest(), { baseDir: root }));
  });

  test("报告汇总门禁接受合法报告，拒绝缺少必需用例、失败用例或指纹不匹配", async t => {
    const { report, options } = await reportFixture(t);
    const passed = await verifyRemoteAccessReport(report, options);
    assert.equal(passed.passed, true);
    assert.deepEqual(passed.problems, []);

    const missingCase = await verifyRemoteAccessReport({ ...report, cases: [] }, options);
    assert.equal(missingCase.passed, false);
    assert.ok(missingCase.problems.length > 0);

    const failedCase = await verifyRemoteAccessReport({ ...report, cases: [{ ...report.cases[0], status: "failed" }] }, options);
    assert.equal(failedCase.passed, false);
    assert.ok(failedCase.problems.length > 0);

    const wrongFingerprint = await verifyRemoteAccessReport({ ...report, sourceFingerprint: "0".repeat(64) }, options);
    assert.equal(wrongFingerprint.passed, false);
    assert.ok(wrongFingerprint.problems.length > 0);
  });
});
