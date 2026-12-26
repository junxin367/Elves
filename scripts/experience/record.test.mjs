// R4 长期防回归测试：校验 record.mjs --delete 删除前必须核对会话所属项目目录为 E:\code\junes\test，否则拒绝且不发起删除。

import "../harness-test-safety.mjs";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { ALLOWED_TEST_PROJECT_DIR, deleteThreadSafely, isAllowedTestProjectDir, normalizeProjectDir, validateAndSaveRecording } from "./record.mjs";
import { DEFAULT_FIXTURES_DIR, LONG_ANSWER, loadRecording } from "./replay.mjs";

test("仅 E:\\code\\junes\\test（含正斜杠/末尾斜杠/大小写/WSL 路径）通过项目目录校验", () => {
  assert.equal(normalizeProjectDir("E:\\code\\junes\\test"), "e:/code/junes/test");
  assert.equal(isAllowedTestProjectDir(ALLOWED_TEST_PROJECT_DIR), true);
  assert.equal(isAllowedTestProjectDir("e:/code/junes/test/"), true);
  assert.equal(isAllowedTestProjectDir("/mnt/e/code/junes/test"), true);
  assert.equal(isAllowedTestProjectDir("\\\\?\\E:\\code\\junes\\test"), true);

  for (const rejected of [
    "E:\\code\\junes\\github\\CodexPlusPlus",
    "E:\\code\\junes\\test2",
    "E:\\code\\junes\\test\\sub",
    "C:\\work\\test",
    "/mnt/e/code/junes/test-other",
    "",
    "   ",
    null,
    undefined,
  ]) {
    assert.equal(isAllowedTestProjectDir(rejected), false, `应拒绝项目目录: ${String(rejected)}`);
  }
});

test("会话属于非 test 项目时拒绝删除且不调用 deleteThread", async () => {
  const calls = [];
  const fakePost = async (url, body) => {
    calls.push({ url, body });
    if (url === "/api/read/thread") {
      return { status: 200, body: { thread: { id: body.threadId, cwd: "E:\\code\\junes\\github\\CodexPlusPlus" } } };
    }
    throw new Error(`不应调用 ${url}`);
  };
  const res = await deleteThreadSafely({ threadId: "claude-real-user-thread", post: fakePost });
  assert.equal(res.ok, false);
  assert.equal(res.deleted, false);
  assert.match(res.reason, /已拒绝删除/);
  assert.deepEqual(
    calls.map(c => c.url),
    ["/api/read/thread"],
  );
});

test("读不到会话或缺少项目目录时一律拒绝删除且不调用 deleteThread", async () => {
  const cases = [
    { name: "404 找不到会话", resp: { status: 404, body: { ok: false, message: "not found" } } },
    { name: "返回体缺少 thread", resp: { status: 200, body: {} } },
    { name: "thread 缺少 cwd", resp: { status: 200, body: { thread: { id: "antigravity-x" } } } },
    { name: "thread.cwd 为空串", resp: { status: 200, body: { thread: { id: "antigravity-x", cwd: "   " } } } },
    { name: "读取抛错", throwErr: new Error("network down") },
  ];

  for (const tc of cases) {
    const calls = [];
    const fakePost = async (url, body) => {
      calls.push({ url, body });
      if (tc.throwErr) throw tc.throwErr;
      return tc.resp;
    };
    const res = await deleteThreadSafely({ threadId: "antigravity-missing", post: fakePost });
    assert.equal(res.ok, false, tc.name);
    assert.equal(res.deleted, false, tc.name);
    assert.deepEqual(
      calls.map(c => c.url),
      ["/api/read/thread"],
      `${tc.name} 不应调用 deleteThread`,
    );
  }

  const emptyRes = await deleteThreadSafely({ threadId: "", post: async () => ({ status: 200, body: {} }) });
  assert.equal(emptyRes.ok, false);
});

test("会话确属 E:\\code\\junes\\test 时才放行并按后端参数调用 deleteThread", async () => {
  for (const [threadId, cwd, expectedBody] of [
    ["codex-fake-1", "E:\\code\\junes\\test", { threadId: "codex-fake-1" }],
    ["claude-fake-2", "/mnt/e/code/junes/test", { threadId: "claude-fake-2", permanent: true }],
    ["antigravity-fake-3", "e:/code/junes/test/", { threadId: "antigravity-fake-3", permanent: true }],
  ]) {
    const calls = [];
    const fakePost = async (url, body) => {
      calls.push({ url, body });
      if (url === "/api/read/thread") return { status: 200, body: { thread: { id: threadId, cwd } } };
      if (url === "/api/action/deleteThread") return { status: 200, body: { ok: true } };
      throw new Error(`意外调用 ${url}`);
    };
    const res = await deleteThreadSafely({ threadId, post: fakePost });
    assert.equal(res.ok, true, threadId);
    assert.equal(res.deleted, true, threadId);
    assert.equal(calls.length, 2);
    assert.deepEqual(calls[1], { url: "/api/action/deleteThread", body: expectedBody });
  }
});

test("T9 ②：不合格录制绝不覆盖已有合格文件，合格录制才写入", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "elves-rec-test-"));
  try {
    const outFile = path.join(tmpDir, "agy-plain.json.gz");
    const sentinel = Buffer.from("EXISTING_VALID_RECORDING");
    fs.writeFileSync(outFile, sentinel);

    // 1. 不合格录制（正文缺失且包含未脱敏本机路径）：不得覆盖原文件
    const badRecord = {
      name: "agy-plain",
      kind: "plain",
      threadId: "antigravity-bad",
      events: [[0, { method: "turn/started", params: { cwd: "C:\\Users\\realname\\work" } }]],
      history: { data: [] },
    };
    const badRes = validateAndSaveRecording({ out: outFile, record: badRecord, expectedAnswer: LONG_ANSWER });
    assert.equal(badRes.ok, false);
    assert.equal(badRes.saved, false);
    assert.ok(badRes.problems.length > 0);
    assert.deepEqual(fs.readFileSync(outFile), sentinel, "不合格录制不能覆盖已有文件");

    // 2. 合格录制（读取已有脱敏 fixture）：校验通过并写入
    const goodRecord = loadRecording(path.join(DEFAULT_FIXTURES_DIR, "agy-plain.json.gz"));
    const goodRes = validateAndSaveRecording({ out: outFile, record: goodRecord, expectedAnswer: LONG_ANSWER });
    assert.equal(goodRes.ok, true);
    assert.equal(goodRes.saved, true);
    assert.deepEqual(goodRes.problems, []);
    const reloaded = loadRecording(outFile);
    assert.equal(reloaded.name, goodRecord.name);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
