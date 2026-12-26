// 长期防回归单测：锁住 T10 ④ 体验检查触发路径与 lefthook.yml 一致性，以及 E23 switch/new-delete 边界闪烁拦截。

import "../harness-test-safety.mjs";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { isExperienceTriggerPath } from "./check.mjs";
import { REPO_ROOT } from "./replay.mjs";
import { analyzeNewDeleteStep, analyzeSwitchSegment, evaluateNewDeleteSteps } from "./scenarios/e8.mjs";

const mkFrame = (t, { paneVisible = true, thread = "", viewKind = "conversation", hasContent = true, rows = [["r1", 10, 40]], anchorTop = 100 } = {}) => ({
  t,
  now: t,
  view: { paneVisible, thread, viewKind, hasContent, visibleRows: rows.length, rows, anchorTop },
});

test("T10 ④：build-workspace.mjs 与 assets/harness/*.html 在指纹与 lefthook 中同步受控", () => {
  const cases = [
    ["apps/elves-workspace/scripts/build-workspace.mjs", true],
    ["assets/harness/index.html", true],
    ["assets/harness/file-preview.html", true],
    ["assets/harness/cache-recovery.html", true],
    ["assets/harness/management/index.html", false],
    ["assets/harness/app/index.html", false],
    ["apps/elves-workspace/src/pages/settings/SettingsPage.tsx", false],
    ["docs/README.md", false],
  ];
  for (const [rel, expected] of cases) {
    assert.equal(isExperienceTriggerPath(rel), expected, `${rel} 期望 ${expected}`);
  }
  const hookYml = fs.readFileSync(path.join(REPO_ROOT, "lefthook.yml"), "utf8");
  assert.match(hookYml, /apps\/elves-workspace\/scripts\/build-workspace\.mjs/);
  assert.match(hookYml, /assets\/harness\/\*\.html/);
});

test("P6 ②：会话切换途中在目标出现前闪出无关第三会话必计闪回", () => {
  const frames = [mkFrame(80, { thread: "A" }), mkFrame(110, { thread: "C" }), mkFrame(130, { thread: "B" }), mkFrame(150, { thread: "B" })];
  const res = analyzeSwitchSegment({ label: "A→B", fromId: "A", toId: "B", isColdOpen: false, clickedAt: 100, frames, activeThread: "B" });
  assert.equal(res.flashbackCount, 1);
});

test("P6 ①：新建会话页点回已打开原会话若切前出现白屏帧必判不通过", () => {
  const frames = [
    mkFrame(80, { thread: "", viewKind: "new-chat", rows: [] }),
    mkFrame(110, { paneVisible: false, thread: null, viewKind: "blank", hasContent: false, rows: [] }),
    mkFrame(130, { thread: "A" }),
    mkFrame(150, { thread: "A" }),
  ];
  const stepBack = analyzeNewDeleteStep({
    label: "点回原会话",
    expectedStart: { kind: "new-chat" },
    expectedEnd: { kind: "conversation", threadId: "A" },
    clickedAt: 100,
    frames,
    activeThread: "A",
  });
  assert.equal(stepBack.blankBeforeNewFrames, 1);
  const ev = evaluateNewDeleteSteps({
    steps: [stepBack],
    stepDelete: null,
    deletedThreadId: "A",
    deletedStillInSidebar: false,
    limits: { "E23.newDeleteFlashback": 0, "E23.newDeletePostBlankFrames": 0, "E23.newDeleteMovePx": 1 },
  });
  assert.equal(ev.passed, false);
});

test("P6 ③：删除当前会话后在多个非被删视图间跳闪必计闪回", () => {
  const frames = [
    mkFrame(80, { thread: "A" }),
    mkFrame(120, { thread: "B", rows: [["b1", 10, 40]] }),
    mkFrame(140, { thread: "", viewKind: "new-chat", rows: [], anchorTop: 760 }),
    mkFrame(160, { thread: "C", rows: [["c1", 10, 40]] }),
  ];
  const stepDelete = analyzeNewDeleteStep({
    label: "删除当前会话",
    expectedStart: { kind: "conversation", threadId: "A" },
    expectedEnd: { kind: "not-deleted", deletedId: "A" },
    deletedThreadId: "A",
    clickedAt: 100,
    frames,
    activeThread: "C",
  });
  assert.equal(stepDelete.flashbackCount, 2);
});
