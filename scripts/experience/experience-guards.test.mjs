// 长期防回归单测：锁住 T10 ④ 体验检查触发路径与 lefthook.yml 一致性，以及 E23 switch/new-delete 边界闪烁拦截。

import "../harness-test-safety.mjs";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { getMemberPath, hasAstNode, parseTsxFile, unwrapTsExpr } from "../harness-ast.mjs";
import { isExperienceTriggerPath } from "./check.mjs";
import { synthesizeStreamFromStoredTurn } from "./derive.mjs";
import { ITEM_UPDATED_EVENT, REPO_ROOT } from "./replay.mjs";
import { analyzeE16FadeFrames } from "./scenarios/e16.mjs";
import { analyzeTurnReplay } from "./probe.mjs";
import { evaluateE2bSettledBlank } from "./scenarios/e2b.mjs";
import { analyzeE18Collapse, analyzeE18Plain, buildE18CollapseResult, buildE18ComposerResult, buildE18PlainResult } from "./scenarios/e18.mjs";
import { analyzeE21Frames, buildE21Result } from "./scenarios/e21.mjs";
import { analyzeE25Samples } from "./scenarios/e25.mjs";
import { isUnexpectedScrollUpJumpToTop } from "./scenarios/e5.mjs";
import { buildStorageSeedScript } from "../parity/page-determinism.mjs";
import { analyzeNewDeleteStep, analyzeSwitchSegment, evaluateNewDeleteSteps } from "./scenarios/e8.mjs";

const mkFrame = (t, { paneVisible = true, thread = "", viewKind = "conversation", hasContent = true, rows = [["r1", 10, 40]], anchorTop = 100 } = {}) => ({
  t,
  now: t,
  view: { paneVisible, thread, viewKind, hasContent, visibleRows: rows.length, rows, anchorTop },
});

const runSwitchAB = frames => analyzeSwitchSegment({ label: "A→B", fromId: "A", toId: "B", isColdOpen: false, clickedAt: 100, frames, activeThread: "B" });

const runDeleteA = (frames, activeThread) =>
  analyzeNewDeleteStep({
    label: "删除当前会话",
    expectedStart: { kind: "conversation", threadId: "A" },
    expectedEnd: { kind: "not-deleted", deletedId: "A" },
    deletedThreadId: "A",
    clickedAt: 100,
    frames,
    activeThread,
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
  const res = runSwitchAB([
    mkFrame(80, { thread: "A", rows: [["a1", 10, 40]] }),
    mkFrame(110, { thread: "C", rows: [["c1", 10, 40]] }),
    mkFrame(130, { thread: "B", rows: [["b1", 10, 40]] }),
    mkFrame(150, { thread: "B", rows: [["b1", 10, 40]] }),
  ]);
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
  const stepDelete = runDeleteA(
    [
      mkFrame(80, { thread: "A" }),
      mkFrame(120, { thread: "B", rows: [["b1", 10, 40]] }),
      mkFrame(140, { thread: "", viewKind: "new-chat", rows: [], anchorTop: 760 }),
      mkFrame(160, { thread: "C", rows: [["c1", 10, 40]] }),
    ],
    "C",
  );
  assert.equal(stepDelete.flashbackCount, 2);
});

test("G4：切会话后顶栏已换成目标会话但正文行仍与点击前旧会话重合必计闪回", () => {
  const res = runSwitchAB([
    mkFrame(80, { thread: "A", rows: [["a-row-1", 10, 40]] }),
    mkFrame(110, { thread: "B", rows: [["a-row-1", 10, 40]] }),
    mkFrame(130, { thread: "B", rows: [["b-row-1", 10, 40]] }),
    mkFrame(150, { thread: "B", rows: [["b-row-1", 10, 40]] }),
  ]);
  assert.equal(res.flashbackCount, 1);
});

test("G4：删除会话后顶栏已切到剩余会话但正文行仍残留被删会话行必计闪回", () => {
  const stepDelete = runDeleteA(
    [
      mkFrame(80, { thread: "A", rows: [["a-row-1", 10, 40]] }),
      mkFrame(120, { thread: "B", rows: [["a-row-1", 10, 40]] }),
      mkFrame(140, { thread: "B", rows: [["b-row-1", 10, 40]] }),
      mkFrame(160, { thread: "B", rows: [["b-row-1", 10, 40]] }),
    ],
    "B",
  );
  assert.equal(stepDelete.flashbackCount, 1);
});

test("G4（R3）：旧会话翻在中间时切会话残留旧会话视口外行编号必计闪回", () => {
  const res = analyzeSwitchSegment({
    label: "A→B",
    fromId: "A",
    toId: "B",
    isColdOpen: false,
    clickedAt: 100,
    knownOldRowIds: ["a-top", "a-mid", "a-bot"],
    frames: [
      mkFrame(80, { thread: "A", rows: [["a-mid", 10, 40]] }),
      mkFrame(115, { thread: "B", rows: [["a-bot", 10, 40]] }),
      mkFrame(135, { thread: "B", rows: [["b-row-1", 10, 40]] }),
      mkFrame(155, { thread: "B", rows: [["b-row-1", 10, 40]] }),
    ],
    activeThread: "B",
  });
  assert.equal(res.flashbackCount, 1);
});

test("G4（H1）：列表行缺失 data-row-id 时显式暴露未采到行编号，防止静默通过", () => {
  const missingIdFrames = [
    mkFrame(80, { thread: "A", rows: [["", 10, 40]] }),
    mkFrame(120, { thread: "B", rows: [["", 10, 40]] }),
    mkFrame(150, { thread: "B", rows: [["", 10, 40]] }),
  ];
  const sw = runSwitchAB(missingIdFrames);
  assert.equal(sw.hasPreRowIds, false);
  assert.equal(sw.hasEndRowIds, false);
  const del = runDeleteA(missingIdFrames, "B");
  assert.equal(del.hasPreRowIds, false);
  assert.equal(del.hasEndRowIds, false);
});

test("验收修复（Carbon #4）：E16 首帧一次性直出 >300 个不透明字不得被跳过豁免", () => {
  const firstBatch = "首".repeat(360);
  const secondBatch = `${firstBatch}${"新".repeat(60)}`;
  const frames = [
    { t: 0, fade: { total: firstBatch.length, text: firstBatch, runs: [[0, firstBatch.length, 1]], dimChars: 0, fadeSpans: 0 } },
    {
      t: 100,
      fade: {
        total: secondBatch.length,
        text: secondBatch,
        runs: [
          [0, firstBatch.length, 1],
          [firstBatch.length, secondBatch.length, 0.25],
        ],
        dimChars: 60,
        fadeSpans: 1,
      },
    },
    {
      t: 200,
      fade: {
        total: secondBatch.length,
        text: secondBatch,
        runs: [
          [0, firstBatch.length, 1],
          [firstBatch.length, secondBatch.length, 0.55],
        ],
        dimChars: 60,
        fadeSpans: 1,
      },
    },
    { t: 500, fade: { total: secondBatch.length, text: secondBatch, runs: [[0, secondBatch.length, 1]], dimChars: 0, fadeSpans: 0 } },
    { t: 1600, fade: { total: secondBatch.length, text: secondBatch, runs: [[0, secondBatch.length, 1]], dimChars: 0, fadeSpans: 0 } },
  ];
  const res = analyzeE16FadeFrames(frames, { endMarkT: 500 });
  assert.ok(res.notFadingAt100msPct > 50, `首帧直出 360 个 opacity=1 字符必须计入 100ms 已全显比例，实际 ${res.notFadingAt100msPct}%`);
});

test("验收修复（Carbon #5）：E25 后半程在 endPerf 前卡死超 1 秒、靠等待期补齐时，gapMaxMs 必须如实计入尾部停顿", () => {
  const log = [];
  for (let i = 1; i <= 12; i += 1) log.push([400 + i * 50, i * 10]);
  // 最后一次增长在 1000ms（120 字），随后直到 endPerf=3500ms 停了 2500ms，直至 endPerf 后等待期才在 4200ms 补齐至 300 字（endPerf 前截断无恢复帧）
  const res = analyzeE25Samples({
    log,
    endPerf: 3500,
    reads: [1000],
    refreshAtEpochMs: 900,
    feedEndedAtEpochMs: 4000,
    shownText: "字".repeat(300),
    fullText: "字".repeat(300),
    expectedVisibleChars: 300,
  });
  assert.ok(res.gapMaxMs >= 2500, `后半程在 endPerf 前停顿 2.5s 必须计入 gapMaxMs，实际 ${res.gapMaxMs}ms`);
});

test("验收修复（Neon P3）：E21 文本扫描器失灵扫到 0 个非代码字符时必须报没测到，不得假通过", () => {
  const frames = Array.from({ length: 25 }, (_, i) => ({
    t: i * 16.7,
    rawSymbols: {
      hits: [],
      scannedTextChars: 0,
      table: [100, 120, 0, 3],
      inlineCodeCount: 4,
    },
  }));
  const res = buildE21Result({
    fixtureName: "agy-plain",
    device: "电脑",
    frames,
    finalVisibleAnswerChars: 900,
    expectedVisibleAnswerChars: 900,
  });
  assert.equal(res.status, "unmeasured", "E21 文本扫描器扫到 0 字必须报没测到而非通过");
});

test("验收修复（Neon R1 / R2）：E5 单次上翻直接跳顶必须识别为异常跳顶，且 isManager + skipIndexedDb 种子脚本不报错", () => {
  assert.equal(isUnexpectedScrollUpJumpToTop(16341, 0), true, "单次 -320 上翻 scrollTop 直接跌至 0 必须判为异常跳顶");
  assert.equal(isUnexpectedScrollUpJumpToTop(16341, 16020), false, "正常上翻约 320px 不得误判为异常跳顶");
  const mgrScript = buildStorageSeedScript({ theme: "dark", isManager: true, skipIndexedDb: true });
  assert.match(mgrScript, /elves-manager-theme/, "isManager 种子脚本应写入管理器主题键");
  assert.doesNotMatch(mgrScript, /elves-web-appearance/, "isManager 分支不得误写工作区外观键");
});

test("验收修复（Carbon C1 / C7 & Neon P1-P5）：E5 禁静默重试且复用 JUMP_BTN、E2b 中途采样前置与阈值受控、E11 出现前提交非空", async () => {
  const e2bMod = await import("./scenarios/e2b.mjs");
  const e5Ast = parseTsxFile(path.join(REPO_ROOT, "scripts/experience/scenarios/e5.mjs"));
  const e2bAst = parseTsxFile(path.join(REPO_ROOT, "scripts/experience/scenarios/e2b.mjs"));
  const e11Ast = parseTsxFile(path.join(REPO_ROOT, "scripts/experience/scenarios/e11-extra.mjs"));
  const limitsJson = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, "scripts/experience/limits.json"), "utf8"));

  // C1：E5 自定义手势检查不得对“不符合”静默重试（AST 定位 if (item.custom) 分支，防注释误匹配与窗口漂移）
  let foundItemCustomIf = false;
  let customIfHasContinue = false;
  hasAstNode(e5Ast.program, node => {
    if (node.type === "IfStatement" && getMemberPath(node.test) === "item.custom") {
      foundItemCustomIf = true;
      customIfHasContinue = hasAstNode(node.consequent, inner => inner.type === "ContinueStatement");
      return true;
    }
    return false;
  });
  assert.equal(foundItemCustomIf, true, "应能通过 AST 定位 E5 的 if (item.custom) 分支");
  assert.equal(customIfHasContinue, false, "C1：item.custom 检出不符合时禁止静默重试第 2 轮");

  // P4：E5 DESKTOP_GESTURES 及后续逻辑不得硬编码恢复跟随按钮选择器，必须复用顶部 JUMP_BTN 常量
  let desktopGesturesStart = -1;
  hasAstNode(e5Ast.program, node => {
    if (node.type === "VariableDeclarator" && node.id?.type === "Identifier" && node.id.name === "DESKTOP_GESTURES") {
      desktopGesturesStart = node.start;
      return true;
    }
    return false;
  });
  assert.ok(desktopGesturesStart >= 0, "E5 应定义 DESKTOP_GESTURES 常量");
  const hardcodedJumpSelector = 'button[aria-label*="最新消息"]';
  const hasHardcodedJump = hasAstNode(e5Ast.program, node => {
    if (node.start < desktopGesturesStart) return false;
    if (node.type === "Literal" && typeof node.value === "string") return node.value.includes(hardcodedJumpSelector);
    if (node.type === "TemplateElement") {
      const text = node.value?.cooked ?? node.value?.raw ?? "";
      return text.includes(hardcodedJumpSelector);
    }
    return false;
  });
  assert.equal(hasHardcodedJump, false, "P4：不应硬编码按钮选择器，必须复用 JUMP_BTN");

  // P1：E2b 单变体入口 runE2b 必须在 beforePlay 中启动 MID_GAP_SAMPLER_START，且不得挂入 rawSymbolsSamplerSource
  let runE2bFn = null;
  hasAstNode(e2bAst.program, node => {
    if (node.type === "FunctionDeclaration" && node.id?.name === "runE2b") {
      runE2bFn = node;
      return true;
    }
    return false;
  });
  assert.ok(runE2bFn, "e2b.mjs 应导出 runE2b 函数");
  const hasBeforePlayMidGap = hasAstNode(
    runE2bFn,
    node =>
      node.type === "Property" &&
      node.key?.type === "Identifier" &&
      node.key.name === "beforePlay" &&
      hasAstNode(node.value, inner => inner.type === "Identifier" && inner.name === "MID_GAP_SAMPLER_START"),
  );
  assert.equal(hasBeforePlayMidGap, true, "P1：单变体 E2b② 必须在 beforePlay 中推送前启动中途间距采样");
  const delayedInRawSymbols = hasAstNode(
    e2bAst.program,
    node =>
      node.type === "Property" &&
      node.key?.type === "Identifier" &&
      node.key.name === "rawSymbolsSamplerSource" &&
      hasAstNode(node.value, inner => inner.type === "Identifier" && inner.name === "MID_GAP_SAMPLER_START"),
  );
  assert.equal(delayedInRawSymbols, false, "P1：不得把 MID_GAP_SAMPLER_START 延迟挂在 rawSymbolsSamplerSource 里");

  // P2：analyzeMidTurnGap 在 *-steps 缺少摘要行/步骤行或未执行任何相邻比较时必须判为没测到
  assert.equal(typeof e2bMod.analyzeMidTurnGap, "function", "e2b.mjs 应导出 analyzeMidTurnGap 供单测校验");
  const makeMidGapFrames = (middleRows = []) => [
    [0, [{ key: "用户old", kind: "用户消息", top: 10, bottom: 30, label: "旧", len: 0, style: "" }]],
    ...Array.from({ length: 35 }, (_, idx) => [
      (idx + 1) * 16,
      [
        { key: "用户new", kind: "用户消息", top: 10, bottom: 30, label: "新", len: 0, style: "" },
        ...middleRows,
        { key: "msg-1", kind: "正文", top: 100, bottom: 140, label: "正文", len: 20 + idx, style: "700.0/14px/22.75px" },
      ],
    ]),
  ];
  const missingActivityRes = e2bMod.analyzeMidTurnGap(makeMidGapFrames(), { requireActivity: true });
  assert.ok(missingActivityRes.unmeasured, "P2：*-steps 采样缺失摘要行/步骤行（如选择器失效）必须报没测到而非静默通过");

  const zeroComparedRes = e2bMod.analyzeMidTurnGap(
    makeMidGapFrames([
      { key: "用户new|摘要行0", kind: "摘要行", top: 40, bottom: 60, label: "用时 1 秒", len: 0, style: "" },
      { key: "用户new|步骤行0", kind: "步骤行", top: 70, bottom: 90, label: "命令", len: 0, style: "" },
    ]),
    { requireActivity: true },
  );
  assert.ok(zeroComparedRes.unmeasured, "P2：t < doneAt 有效比较次数为 0 时必须报没测到");

  // P5：E2b② 中途位移与样式变化上限受 limits.json 管控
  assert.equal(limitsJson.limits["E2b2.midShiftPx"], 1, "P5：limits.json 应管控 E2b2.midShiftPx");
  assert.equal(limitsJson.limits["E2b2.midStyleChanges"], 0, "P5：limits.json 应管控 E2b2.midStyleChanges");

  // C7 / P3：E11 首开必须校验 commitsBeforeAppear.length > 0 与 rootCommitsBeforeAppear > 0（AST 检查排除注释误匹配）
  const isPositiveCheck = (program, targetPath) =>
    hasAstNode(program, node => {
      if (node.type !== "BinaryExpression" || node.operator !== ">") return false;
      const right = unwrapTsExpr(node.right);
      return right?.type === "Literal" && right.value === 0 && getMemberPath(node.left) === targetPath;
    });
  assert.equal(isPositiveCheck(e11Ast.program, "commitsBeforeAppear.length"), true, "P3：E11 必须校验出现前提交非空");
  assert.equal(isPositiveCheck(e11Ast.program, "rootCommitsBeforeAppear"), true, "C7：E11 必须校验出现前根组件重算次数 > 0");
});

test("阶段 3（E18 量具防漏报）：平滑上移与步骤收起检查对未滚动/未收起报没测到，对超限/回跳/正文随动报不通过", () => {
  const limits = {
    "E18.plainMaxUpPx": 40,
    "E18.plainMaxDownPx": 1,
    "E18.collapseMaxStepPct": 40,
    "E18.collapseAnswerMovePx": 1,
    "E18.collapseAnswerBottomAlignPx": 4,
  };
  // 1) E18①：累计上移不足 150px 必须报没测到
  const staticFrames = Array.from({ length: 25 }, (_, i) => ({
    t: i * 16.7,
    now: i * 16.7,
    turn: { answer: 100 + i * 5, blocks: [[1, 1, 200, 40, 20, "段落"]], rows: [["u", 100, 50]] },
  }));
  const e18Static = buildE18PlainResult({
    fixtureName: "agy-plain",
    device: "电脑",
    frames: staticFrames,
    marks: [
      ["出字", 0],
      ["结束", 400],
    ],
    finalVisibleAnswerChars: 900,
    expectedVisibleAnswerChars: 900,
    limits,
  });
  assert.equal(e18Static.status, "unmeasured", "未发生有效上移时 E18① 必须报没测到");

  // 2) E18①：出现向下回跳必须判不通过
  const bounceFrames = Array.from({ length: 25 }, (_, i) => {
    const top = i === 12 ? 320 - i * 10 + 18 : 320 - i * 10;
    return {
      t: i * 16.7,
      now: i * 16.7,
      turn: { answer: 100 + i * 10, blocks: [[1, 1, top, 40, 20, "段落"]], rows: [["u", top - 100, 50]] },
    };
  });
  const bounceMetrics = analyzeE18Plain({
    frames: bounceFrames,
    marks: [
      ["出字", 0],
      ["结束", 420],
    ],
  });
  assert.equal(bounceMetrics.maxDownPx, 8, `向下回跳应准确检出 8px，实测 ${bounceMetrics.maxDownPx}px`);

  // 3) E18②：步骤收起但正文跟着下移（误动画整表而非仅上方内容）必须判不通过
  const badCollapseFrames = [];
  badCollapseFrames.push({
    t: 100,
    now: 100,
    turn: {
      answer: 0,
      blocks: [],
      rows: [
        ["u", 320, 108],
        ["turn-1-activity-1", 428, 340],
      ],
    },
  });
  for (let i = 0; i < 16; i += 1) {
    const frac = Math.min(1, (i + 1) / 10);
    const dy = -232 * (1 - frac);
    badCollapseFrames.push({
      t: 116.7 + i * 16.7,
      now: 116.7 + i * 16.7,
      turn: {
        answer: 2,
        blocks: [],
        rows: [
          ["u", 552 + dy, 108],
          ["turn-1-activity-1", 660 + dy, 57],
          ["ans-1", 717 + dy, 50],
        ],
      },
    });
  }
  const badCollapse = buildE18CollapseResult({
    fixtureName: "codex-steps",
    device: "电脑",
    frames: badCollapseFrames,
    marks: [["出字", 100]],
    answerIds: ["ans-1"],
    finalVisibleAnswerChars: 500,
    expectedVisibleAnswerChars: 500,
    limits,
  });
  assert.equal(badCollapse.status, "failed", "步骤收起时若正文随上方内容一起位移必须判不通过");

  // 4) E18②：未捕获到活动组收缩必须报没测到
  const noCollapse = analyzeE18Collapse({
    frames: staticFrames,
    marks: [["出字", 0]],
    answerIds: ["ans-1"],
  });
  assert.equal(noCollapse.detected, false, "未收缩时 detected 必须为 false");
});

test("验收修复（Neon P1 / Carbon #1）：E2b②/③ 结束瞬间 [endMarkT, lastGrow+400] 内下跳与大上跳不得被跳过漏报", () => {
  const mkTurnFrame = (t, answerLen, ansTop) => ({
    t,
    turn: {
      answer: answerLen,
      thinking: false,
      colored: 0,
      blocks: [["b-ans", 1, ansTop, 100, "p", "正文稳定块内容"]],
    },
  });
  // 模拟 E2b③：endMarkT=4400，pacer 在 4450 补完尾字，4420~4520 期间发生 -87.5px 上跳与 +140px 下跳，4850 后静止
  const frames = [
    mkTurnFrame(4360, 480, 300),
    mkTurnFrame(4380, 500, 300),
    mkTurnFrame(4400, 500, 300),
    mkTurnFrame(4420, 510, 212.5),
    mkTurnFrame(4450, 520, 352.5),
    mkTurnFrame(4520, 520, 352.5),
    ...Array.from({ length: 24 }, (_, i) => mkTurnFrame(4860 + i * 30, 520, 352.5)),
  ];
  const m = analyzeTurnReplay({
    frames,
    marks: [
      ["出字", 4000],
      ["结束", 4400],
    ],
    arrivals: [],
    bigGapWindows: [],
    commits: [],
    answerLength: 520,
  });
  assert.ok(m.endMaxUpPx >= 80, `结束瞬间 -87.5px 上跳必须被全段 endMaxUpPx 检出，实测 ${m.endMaxUpPx}`);
  assert.ok(m.endMaxDownPx >= 100, `结束瞬间 +140px 下跳必须被全段 endMaxDownPx 检出，实测 ${m.endMaxDownPx}`);
  assert.equal(m.endSettledMaxUpPx, 0, "E2b① 避开 400ms 平滑上移尾巴的 endSettledMaxUpPx 在 4850ms 后应为 0");
});

test("验收修复（Carbon #8）：E18③ 输入区增高纯函数防漏报（缺帧/未增高报没测到，漂移超限报不通过）", () => {
  const lim = { "E18.composerGapDriftPx": 1.5 };
  const unmeasured = buildE18ComposerResult({
    device: "电脑",
    initial: { off: 0, areaHeight: 100, lines: 0 },
    peakLines: 8,
    peakAreaHeight: 120,
    clearedState: { lines: 0, areaHeight: 100 },
    sampled: { gaps: [26, 26], skipped: 0, missing: 2, errors: [] },
    limits: lim,
  });
  assert.equal(unmeasured.status, "unmeasured", "帧数不足、增高不足或缺失帧必须报没测到");

  const failed = buildE18ComposerResult({
    device: "电脑",
    initial: { off: 0, areaHeight: 100, lines: 0 },
    peakLines: 8,
    peakAreaHeight: 200,
    clearedState: { lines: 0, areaHeight: 100 },
    sampled: { gaps: [...Array(40).fill(26), -12.9, 26], skipped: 0, missing: 0, errors: [] },
    limits: lim,
  });
  assert.equal(failed.status, "failed", "输入区增高引发 38.9px 漂移必须判为不通过");
});

test("验收修复（Neon #2 复验）：analyzeTurnReplay 保留负 blankPx 不钳零，防止 E2b 漏报叠层留白失效导致的末行遮挡", () => {
  const mkBlockedFrame = t => ({
    t,
    now: t,
    contentShown: true,
    turn: {
      blocks: [["b1", 1, 200, 40, 100]],
      rows: [],
      answer: 100,
      blankPx: -84.2,
      off: 0,
      shrinkBuf: 0,
      colored: 0,
      codeLines: 0,
      rawSymbols: 0,
      thinking: false,
    },
  });
  const m = analyzeTurnReplay({
    marks: [
      ["出字", 1000],
      ["结束", 2000],
    ],
    frames: [mkBlockedFrame(1500), mkBlockedFrame(3100)],
    arrivals: [],
    bigGapWindows: [],
    commits: [],
    answerLength: 100,
  });
  assert.equal(m.endSettledBlankPx, -84.2, "末行被输入区遮挡产生的负 blankPx 不得被 Math.max(0, ...) 钳成 0");
  const bad = evaluateE2bSettledBlank(m.endSettledBlankPx, 30);
  assert.equal(bad.ok, false, "负 blankPx 经 E2b 评估必须判不通过");
  assert.match(bad.summary, /被输入区遮挡 84\.2px/, "E2b 负 blankPx 摘要必须标明遮挡像素");
  const ok = evaluateE2bSettledBlank(26, 30);
  assert.equal(ok.ok, true, "正常正空白应通过");
});

test("阶段 3.6（3.6-8⑤ / UI-043）：synthesizeStreamFromStoredTurn 含管道表时按 18~24 字/块、24ms 间隔细切片（上限 360 块）", () => {
  const rows = Array.from(
    { length: 12 },
    (_, idx) => `| **L${idx + 1}** | 单元格说明文本内容验证列宽稳定性 ${idx + 1} | \`task/preset-draft-${idx + 1}.json\` | 状态通过 |`,
  );
  const tableMd = `## 验收表\n\n| 编号 | 说明 | 路径 | 状态 |\n| --- | --- | --- | --- |\n${rows.join("\n")}`;
  assert.ok(tableMd.length > 800, "测试夹具应超过 800 字以区分 16 块粗切片");
  const synth = synthesizeStreamFromStoredTurn(
    {
      id: "turn-table-1",
      status: "completed",
      items: [
        { id: "u1", type: "userMessage", text: "测试表格" },
        { id: "a1", type: "agentMessage", status: "completed", text: tableMd },
      ],
    },
    { backend: "antigravity" },
  );
  const answerEvents = synth.events.filter(([, ev]) => ev.method === ITEM_UPDATED_EVENT && ev.params?.item?.id === "a1");
  assert.ok(answerEvents.length > 25, `含管道表回复应细切片，实际仅 ${answerEvents.length} 块`);
  assert.ok(answerEvents.length <= 360, `切片数不应超过上限 360，实际 ${answerEvents.length}`);
  const avgChars = tableMd.length / answerEvents.length;
  assert.ok(avgChars >= 16 && avgChars <= 26, `平均块字数应在 18~24 附近，实际 ${avgChars.toFixed(1)}`);
  const gapMs = answerEvents[1][0] - answerEvents[0][0];
  assert.equal(gapMs, 24, `含管道表回复切片间隔应为 24ms，实际 ${gapMs}ms`);
});

test("阶段 3.6（3.6-9① / OPT-049 P-3）：synthesizeStreamFromStoredTurn 归一化秒级时间戳、重定基至当前时刻并平移条目及 messageMetadata 时间", () => {
  const beforeNow = Date.now();
  const origStartSec = 1766000000; // 秒级（< 1e11）
  const origStartMs = origStartSec * 1000;
  const origDurationMs = 498000; // 8m18s
  const origEndSec = origStartSec + 498;
  const synth = synthesizeStreamFromStoredTurn(
    {
      id: "turn-rebase-1",
      status: "completed",
      startedAt: origStartSec,
      completedAt: origEndSec,
      turnStartedAtMs: origStartSec,
      turnCompletedAtMs: origEndSec,
      durationMs: origDurationMs,
      items: [
        {
          id: "u1",
          type: "userMessage",
          text: "请排查",
          sentAtMs: origStartMs,
          createdAtMs: origStartSec,
          messageMetadata: { sentAtMs: origStartMs, createdAtMs: origStartSec },
        },
        {
          id: "cmd1",
          type: "commandExecution",
          command: "echo ok",
          status: "completed",
          startedAtMs: origStartMs + 5000,
          toolCallAtMs: origStartMs + 5000,
          completedAtMs: origStartMs + 12000,
        },
        {
          id: "a1",
          type: "agentMessage",
          status: "completed",
          phase: "final_answer",
          waveCompleted: true,
          startedAtMs: origStartMs + 15000,
          completedAtMs: origStartMs + origDurationMs,
          sentAtMs: origStartMs + origDurationMs,
          text: "已排查完毕。",
        },
      ],
    },
    { backend: "antigravity" },
  );
  const afterNow = Date.now();

  const startedEv = synth.events.find(([, ev]) => ev.method === "turn/started")?.[1];
  const completedEv = synth.events.find(([, ev]) => ev.method === "turn/completed")?.[1];
  assert.ok(startedEv && completedEv, "应包含 turn/started 与 turn/completed");
  const baseStartMs = startedEv.params.startedAtMs;
  assert.ok(baseStartMs >= beforeNow - 10 && baseStartMs <= afterNow + 10, `turn/started.startedAtMs 应重定基到 Date.now()，实际 ${baseStartMs}`);
  assert.equal(completedEv.params.completedAtMs, baseStartMs + origDurationMs, "turn/completed.completedAtMs 应等于 baseStartMs + actualDurationMs");
  assert.equal(completedEv.params.turn.turnStartedAtMs, baseStartMs);
  assert.equal(completedEv.params.turn.turnCompletedAtMs, baseStartMs + origDurationMs);
  assert.equal(completedEv.params.turn.durationMs, origDurationMs);

  const histTurn = synth.history.data[0];
  assert.equal(histTurn.turnStartedAtMs, baseStartMs);
  assert.equal(histTurn.turnCompletedAtMs, baseStartMs + origDurationMs);
  assert.equal(histTurn.durationMs, origDurationMs);

  const uItem = histTurn.items.find(it => it.id === "u1");
  const cmdItem = histTurn.items.find(it => it.id === "cmd1");
  const aItem = histTurn.items.find(it => it.id === "a1");
  assert.equal(uItem.sentAtMs, baseStartMs);
  assert.equal(uItem.createdAtMs, baseStartMs);
  assert.equal(uItem.messageMetadata.sentAtMs, baseStartMs);
  assert.equal(uItem.messageMetadata.createdAtMs, baseStartMs);
  assert.equal(cmdItem.startedAtMs, baseStartMs + 5000);
  assert.equal(cmdItem.toolCallAtMs, baseStartMs + 5000);
  assert.equal(cmdItem.completedAtMs, baseStartMs + 12000);
  assert.equal(aItem.startedAtMs, baseStartMs + 15000);
  assert.equal(aItem.completedAtMs, baseStartMs + origDurationMs);
  assert.equal(aItem.sentAtMs, baseStartMs + origDurationMs);

  // 无 durationMs 时次选 origEndMs - origStartMs 正值，全无时间时回退 cursorMs
  const noDurSynth = synthesizeStreamFromStoredTurn(
    {
      id: "turn-nodur",
      status: "completed",
      startedAt: origStartSec,
      completedAt: origStartSec + 42,
      items: [{ id: "a2", type: "agentMessage", status: "completed", text: "ok" }],
    },
    { backend: "antigravity" },
  );
  const noDurStart = noDurSynth.events.find(([, ev]) => ev.method === "turn/started")[1].params.startedAtMs;
  const noDurEnd = noDurSynth.events.find(([, ev]) => ev.method === "turn/completed")[1].params.completedAtMs;
  assert.equal(noDurEnd - noDurStart, 42000, "缺少 durationMs 时应取 origEndMs - origStartMs 正值");

  const fallbackSynth = synthesizeStreamFromStoredTurn(
    {
      id: "turn-fallback",
      status: "completed",
      items: [{ id: "a3", type: "agentMessage", status: "completed", text: "hello" }],
    },
    { backend: "antigravity" },
  );
  const fbStart = fallbackSynth.events.find(([, ev]) => ev.method === "turn/started")[1].params.startedAtMs;
  const fbDoneEv = fallbackSynth.events.find(([, ev]) => ev.method === "turn/completed");
  assert.equal(fbDoneEv[1].params.completedAtMs - fbStart, fbDoneEv[0], "无原时间戳时应回退 cursorMs");
});

test("阶段 3.5+3.6 联合返工（S35-3 / S36-1）：probe 透传 hasComposerArea 防缺输入区假绿，derive 不被排队 userMessage 拉低起点且夹紧流式未来时间戳", () => {
  // S35-3：hasComposerArea 缺失时 endSettledHasComposerArea 为 false，旧合成帧未填时兼容 true
  const mkFrameWithComposer = (t, hasComposerArea) => ({
    t,
    now: t,
    contentShown: true,
    turn: {
      blocks: [["b1", 1, 200, 40, 100]],
      rows: [],
      answer: 100,
      blankPx: 24,
      off: 0,
      shrinkBuf: 0,
      colored: 0,
      codeLines: 0,
      rawSymbols: 0,
      thinking: false,
      ...(hasComposerArea !== undefined ? { hasComposerArea } : {}),
    },
  });
  const missingComposer = analyzeTurnReplay({
    marks: [
      ["出字", 1000],
      ["结束", 2000],
    ],
    frames: [mkFrameWithComposer(1500, false), mkFrameWithComposer(3100, false)],
    arrivals: [],
    bigGapWindows: [],
    commits: [],
    answerLength: 100,
  });
  assert.equal(missingComposer.endSettledHasComposerArea, false, "S35-3：缺失 composer-area 时必须输出 endSettledHasComposerArea=false");
  const legacyFrame = analyzeTurnReplay({
    marks: [
      ["出字", 1000],
      ["结束", 2000],
    ],
    frames: [mkFrameWithComposer(1500, undefined), mkFrameWithComposer(3100, undefined)],
    arrivals: [],
    bigGapWindows: [],
    commits: [],
    answerLength: 100,
  });
  assert.equal(legacyFrame.endSettledHasComposerArea, true, "S35-3：旧合成帧无该字段时默认兼容 true");

  // S36-1：排队 userMessage 提前 300s 发送时不得拉低 origStartMs，且流式中间帧不出现超前 baseStartMs + cursorMs 的未来时间戳、终态 items 保持完整
  const execStartMs = 1766000300000;
  const queuedUserSentMs = execStartMs - 300_000;
  const wave2ToolStartMs = execStartMs + 250_000;
  const synth = synthesizeStreamFromStoredTurn(
    {
      id: "turn-s36-1",
      status: "completed",
      // B3：排队入库时的 turn.createdAtMs 早于执行起点 300s，extractStoredTurnBounds 不得用它拉低 origStartMs
      createdAtMs: queuedUserSentMs,
      durationMs: 280_000,
      items: [
        {
          id: "u-queued",
          type: "userMessage",
          text: "排队发送的消息",
          sentAtMs: queuedUserSentMs,
          createdAtMs: queuedUserSentMs,
          messageMetadata: { sentAtMs: queuedUserSentMs, createdAtMs: queuedUserSentMs },
        },
        {
          id: "cmd-wave1",
          type: "commandExecution",
          command: "echo w1",
          status: "completed",
          startedAtMs: execStartMs,
          startedAt: new Date(execStartMs).toISOString(),
          toolCallAtMs: execStartMs,
          toolResultAtMs: execStartMs + 4200,
          completedAtMs: execStartMs + 5000,
          completedAt: new Date(execStartMs + 5000).toISOString(),
          messageMetadata: { toolCallAtMs: execStartMs, toolResultAtMs: execStartMs + 4200, completedAtMs: execStartMs + 5000 },
        },
        {
          id: "a-wave1",
          type: "agentMessage",
          status: "completed",
          waveCompleted: true,
          startedAtMs: execStartMs + 6000,
          startedAt: new Date(execStartMs + 6000).toISOString(),
          completedAtMs: execStartMs + 12_000,
          completedAt: new Date(execStartMs + 12_000).toISOString(),
          text: "第 1 波说明消息内容用于验证波次完成帧时间戳同样受流式回放夹紧。",
        },
        {
          id: "cmd-wave2",
          type: "commandExecution",
          command: "echo w2",
          status: "completed",
          startedAtMs: wave2ToolStartMs,
          startedAt: new Date(wave2ToolStartMs).toISOString(),
          toolCallAtMs: wave2ToolStartMs,
          toolResultAtMs: wave2ToolStartMs + 7500,
          completedAtMs: wave2ToolStartMs + 8000,
          completedAt: new Date(wave2ToolStartMs + 8000).toISOString(),
          messageMetadata: {
            startedAtMs: wave2ToolStartMs,
            createdAtMs: wave2ToolStartMs,
            toolCallAtMs: wave2ToolStartMs,
            toolResultAtMs: wave2ToolStartMs + 7500,
            completedAtMs: wave2ToolStartMs + 8000,
          },
        },
        {
          id: "a-final",
          type: "agentMessage",
          status: "completed",
          phase: "final_answer",
          startedAtMs: wave2ToolStartMs + 10_000,
          completedAtMs: execStartMs + 280_000,
          text: "这是最终回答正文用于验证流式中间帧未来时间夹紧而不污染终态历史记录。",
        },
      ],
    },
    { backend: "antigravity" },
  );
  const startedEv = synth.events.find(([, ev]) => ev.method === "turn/started")?.[1];
  const baseStartMs = startedEv.params.startedAtMs;
  // 1) cmd-wave1 必须对齐 baseStartMs（未被提前 300s 的 turn.createdAtMs / userMessage.sentAtMs 拉成 +300s）
  const histCmd1 = synth.history.data[0].items.find(it => it.id === "cmd-wave1");
  assert.equal(histCmd1.startedAtMs, baseStartMs, "S36-1 / B3：origStartMs 应优先取非 userMessage 执行起点，而非排队 turn.createdAtMs / userMessage.sentAtMs");
  assert.equal(histCmd1.toolResultAtMs - histCmd1.toolCallAtMs, 4200, "B3：toolResultAtMs 必须随 toolCallAtMs 同步平移保持耗时差恒定");
  assert.equal(
    histCmd1.messageMetadata.toolResultAtMs - histCmd1.messageMetadata.toolCallAtMs,
    4200,
    "B3：messageMetadata.toolResultAtMs 必须随 toolCallAtMs 同步平移",
  );

  // 2) B3 / Carbon #7/#8：流式循环发出的全部非 userMessage 流式条目更新事件（含 status==="completed" 完成帧）数字与 ISO 时间戳均必须 <= baseStartMs + cursorMs，
  //    且 status==="inProgress" 运行中帧不得残留 completedAt/completedAtMs/toolResultAtMs。
  const tsFields = ["sentAtMs", "createdAtMs", "startedAtMs", "toolCallAtMs", "toolResultAtMs", "completedAtMs"];
  const isoFields = ["startedAt", "completedAt", "createdAt"];
  const streamNonUserUpdates = synth.events.filter(([, ev]) => ev.method === ITEM_UPDATED_EVENT && ev.params?.item && ev.params.item.type !== "userMessage");
  assert.ok(streamNonUserUpdates.length >= 6, `应包含多波次流式与完成帧更新事件（实测 ${streamNonUserUpdates.length}）`);
  for (const [evCursorMs, ev] of streamNonUserUpdates) {
    const it = ev.params.item;
    const capMs = baseStartMs + evCursorMs;
    if (it.status === "inProgress") {
      assert.equal(it.completedAtMs, undefined, `Carbon #7：运行中流式帧 ${it.id} 不得保留 completedAtMs`);
      assert.equal(it.completedAt, undefined, `Carbon #7：运行中流式帧 ${it.id} 不得保留 completedAt`);
      assert.equal(it.toolResultAtMs, undefined, `Carbon #7：运行中流式帧 ${it.id} 不得保留 toolResultAtMs`);
      if (it.messageMetadata) {
        assert.equal(it.messageMetadata.completedAtMs, undefined, `Carbon #7：运行中流式帧 ${it.id} messageMetadata 不得保留 completedAtMs`);
        assert.equal(it.messageMetadata.toolResultAtMs, undefined, `Carbon #7：运行中流式帧 ${it.id} messageMetadata 不得保留 toolResultAtMs`);
      }
    }
    for (const k of tsFields) {
      if (typeof it[k] === "number") {
        assert.equal(it[k] <= capMs, true, `B3：流式事件 ${it.id}(${it.status}).${k}=${it[k]} 不得超前当前帧 ${capMs}`);
      }
      if (it.messageMetadata && typeof it.messageMetadata[k] === "number") {
        assert.equal(
          it.messageMetadata[k] <= capMs,
          true,
          `B3：流式事件 ${it.id}(${it.status}).messageMetadata.${k}=${it.messageMetadata[k]} 不得超前当前帧 ${capMs}`,
        );
      }
    }
    for (const k of isoFields) {
      if (typeof it[k] === "string") {
        const parsedIso = Date.parse(it[k]);
        assert.equal(Number.isFinite(parsedIso) && parsedIso <= capMs, true, `Carbon #8：流式事件 ${it.id}(${it.status}).${k}=${it[k]} 不得超前 ${capMs}`);
      }
    }
  }

  // 3) 终态 history.data[0] 中的 cmd-wave2 仍保留原平移后的真实波次时间（未被流式夹紧篡改引用）
  const histCmd2 = synth.history.data[0].items.find(it => it.id === "cmd-wave2");
  assert.equal(histCmd2.startedAtMs, baseStartMs + 250_000, "S36-1：夹紧流式中间帧不得篡改终态 items 引用");
  assert.equal(histCmd2.toolResultAtMs - histCmd2.toolCallAtMs, 7500, "B3：终态 cmd-wave2 toolResultAtMs 差值须保持 7500ms");
  assert.equal(histCmd2.messageMetadata.startedAtMs, baseStartMs + 250_000, "S36-1：夹紧流式中间帧不得篡改终态 messageMetadata 引用");
  assert.equal(
    histCmd2.messageMetadata.toolResultAtMs - histCmd2.messageMetadata.toolCallAtMs,
    7500,
    "B3：终态 cmd-wave2 messageMetadata.toolResultAtMs 差值须保持 7500ms",
  );
});

test("验收修复（Carbon #2 + 阶段 3.6 补修 B2）：analyzeE21Frames 必须检出活跃行单向列宽缩窄及满宽表超容器溢出回缩", () => {
  const mkTableFrame = (t, colWidths, chars, extra = {}) => ({
    t,
    hits: [],
    scannedTextChars: chars,
    table: [100, 140, 0, extra.bodyRows ?? 2],
    tables: [
      {
        top: 100,
        height: 140,
        emptyRows: 0,
        bodyRows: extra.bodyRows ?? 2,
        colWidths,
        tableWidth: extra.tableWidth ?? 720,
        containerWidth: extra.containerWidth ?? 800,
        widthRatio: extra.widthRatio ?? (extra.tableWidth ?? 720) / (extra.containerWidth ?? 800),
        hasColLock: extra.hasColLock ?? true,
        hasActiveRow: extra.hasActiveRow ?? true,
        activeRowTrailingFilled: extra.activeRowTrailingFilled ?? false,
      },
    ],
    inlineCodeCount: 0,
    rawEmphasisHits: [],
    tableNodeSwitches: 0,
    colWidths,
    cellCodeStates: [],
  });
  const m = analyzeE21Frames([
    mkTableFrame(100, [100, 490.5, 110, 100], 200),
    mkTableFrame(116, [100, 490.5, 110, 100], 230),
    mkTableFrame(132, [100, 221.97, 300, 100], 260),
    mkTableFrame(148, [100, 221.97, 300, 100], 290),
  ]);
  assert.ok(
    m.activeRowColReversals >= 1,
    `Carbon #2：活跃行期间第 2 列从 490.5px 单向暴缩至 221.97px 必须计入 activeRowColReversals（实测 ${m.activeRowColReversals}）`,
  );

  // B2：首行满宽表（930/930）锁宽期撑超容器至 1019.22px，随后在换行提交/拆锁时暴缩回 930px，必须被 activeRowColReversals 拦截
  const overflowMetrics = analyzeE21Frames([
    mkTableFrame(100, [120, 410, 260, 140], 200, { bodyRows: 1, tableWidth: 930, containerWidth: 930, hasColLock: true, hasActiveRow: false }),
    mkTableFrame(116, [120, 410, 260, 140], 240, { bodyRows: 2, tableWidth: 930, containerWidth: 930, hasColLock: true, hasActiveRow: true }),
    mkTableFrame(132, [120, 410, 300, 189.22], 280, {
      bodyRows: 2,
      tableWidth: 1019.22,
      containerWidth: 930,
      hasColLock: true,
      hasActiveRow: true,
      activeRowTrailingFilled: true,
    }),
    mkTableFrame(148, [120, 380, 290, 140], 320, { bodyRows: 3, tableWidth: 930, containerWidth: 930, hasColLock: true, hasActiveRow: false }),
  ]);
  assert.equal(
    overflowMetrics.activeRowColReversals >= 1,
    true,
    `B2：满宽表 930 -> 1019.22 -> 930（containerWidth=930）溢出回缩必须触发 activeRowColReversals >= 1（实测 ${overflowMetrics.activeRowColReversals}）`,
  );

  // B2 方案 A：已满宽表全列填满（activeRowTrailingFilled=true）后在容器宽 354px 内单次单向重平衡放行；
  // 但若半行空列期缩列、或全列填满后发生往返拉锯/二次缩列抖动，仍必须硬拦截。
  const cleanRebalance = analyzeE21Frames([
    mkTableFrame(100, [116.7, 105.3, 71.2, 59.8], 200, { bodyRows: 3, tableWidth: 354, containerWidth: 354, hasActiveRow: false }),
    mkTableFrame(116, [116.7, 105.3, 71.2, 59.8], 220, {
      bodyRows: 4,
      tableWidth: 354,
      containerWidth: 354,
      hasActiveRow: true,
      activeRowTrailingFilled: false,
    }),
    mkTableFrame(132, [108.8, 98.5, 67.8, 78], 250, { bodyRows: 4, tableWidth: 354, containerWidth: 354, hasActiveRow: true, activeRowTrailingFilled: true }),
    mkTableFrame(148, [108.8, 98.5, 67.8, 78], 260, { bodyRows: 4, tableWidth: 354, containerWidth: 354, hasActiveRow: false }),
  ]);
  assert.equal(cleanRebalance.activeRowColReversals, 0, "B2 方案 A：满宽表全列填满在容器内单次单向终态重平衡不应误报");

  const bounceBack = analyzeE21Frames([
    mkTableFrame(100, [116.7, 105.3, 71.2, 59.8], 200, {
      bodyRows: 4,
      tableWidth: 354,
      containerWidth: 354,
      hasActiveRow: true,
      activeRowTrailingFilled: false,
    }),
    mkTableFrame(116, [108.8, 98.5, 67.8, 78], 220, { bodyRows: 4, tableWidth: 354, containerWidth: 354, hasActiveRow: true, activeRowTrailingFilled: true }),
    mkTableFrame(132, [115, 98.5, 67.8, 71.8], 240, { bodyRows: 4, tableWidth: 354, containerWidth: 354, hasActiveRow: true, activeRowTrailingFilled: true }),
  ]);
  assert.equal(bounceBack.activeRowColReversals >= 1, true, "B2 方案 A：满宽表全列填满后往返拉锯必须被拦截");

  const doubleShrink = analyzeE21Frames([
    mkTableFrame(100, [116.7, 105.3, 71.2, 59.8], 200, {
      bodyRows: 4,
      tableWidth: 354,
      containerWidth: 354,
      hasActiveRow: true,
      activeRowTrailingFilled: false,
    }),
    mkTableFrame(116, [108.8, 98.5, 67.8, 78], 220, { bodyRows: 4, tableWidth: 354, containerWidth: 354, hasActiveRow: true, activeRowTrailingFilled: true }),
    mkTableFrame(132, [102, 95, 67.8, 88.2], 240, { bodyRows: 4, tableWidth: 354, containerWidth: 354, hasActiveRow: true, activeRowTrailingFilled: true }),
  ]);
  assert.equal(doubleShrink.activeRowColReversals >= 1, true, "B2 方案 A：同活跃行连续二次缩列抖动必须被拦截");

  // Carbon #2：单帧变化 <= 1.5px 的慢漂移累积（半行慢涨 +15px 后末列暴缩、或全列期每帧慢缩 -1px）绝不得因滑动基准漏报
  const slowGrowThenShrinkFrames = [];
  for (let k = 0; k <= 15; k += 1) {
    slowGrowThenShrinkFrames.push(
      mkTableFrame(100 + k * 16, [110 + k, 100, 70, 59], 200 + k * 5, {
        bodyRows: 4,
        tableWidth: 339 + k,
        containerWidth: 354,
        hasActiveRow: true,
        activeRowTrailingFilled: false,
      }),
    );
  }
  slowGrowThenShrinkFrames.push(
    mkTableFrame(400, [108, 98, 68, 80], 300, {
      bodyRows: 4,
      tableWidth: 354,
      containerWidth: 354,
      hasActiveRow: true,
      activeRowTrailingFilled: true,
    }),
  );
  assert.equal(
    analyzeE21Frames(slowGrowThenShrinkFrames).activeRowColReversals >= 1,
    true,
    "Carbon #2：半行期每帧慢涨 <=1.5px 累计 +15px 后末列暴缩反向拉锯必须被拦截",
  );

  const slowDriftShrinkFrames = [
    mkTableFrame(100, [120, 100, 70, 64], 200, { bodyRows: 4, tableWidth: 354, containerWidth: 354, hasActiveRow: true, activeRowTrailingFilled: false }),
  ];
  for (let k = 1; k <= 10; k += 1) {
    slowDriftShrinkFrames.push(
      mkTableFrame(100 + k * 16, [120 - k, 100, 70, 64 + k], 200 + k * 5, {
        bodyRows: 4,
        tableWidth: 354,
        containerWidth: 354,
        hasActiveRow: true,
        activeRowTrailingFilled: true,
      }),
    );
  }
  assert.equal(analyzeE21Frames(slowDriftShrinkFrames).activeRowColReversals >= 1, true, "Carbon #2：全列填满期每帧慢缩 <=1.5px 连续累计缩列必须被拦截");

  // Carbon #3：首行换行提交与第 2 行超容器撑宽落在同一采样帧（首帧已 1019.22/930 > 1.01），拆锁终态回落 930/930 时仍必须拦截
  const sameFrameOverflow = analyzeE21Frames([
    mkTableFrame(100, [120, 410, 300, 189.22], 240, {
      bodyRows: 2,
      tableWidth: 1019.22,
      containerWidth: 930,
      hasColLock: true,
      hasActiveRow: true,
      activeRowTrailingFilled: true,
    }),
    mkTableFrame(116, [120, 380, 290, 140], 300, {
      bodyRows: 2,
      tableWidth: 930,
      containerWidth: 930,
      hasColLock: false,
      hasActiveRow: false,
      activeRowTrailingFilled: false,
    }),
  ]);
  assert.equal(sameFrameOverflow.activeRowColReversals >= 1, true, "Carbon #3：同帧首行提交+第 2 行超容器撑宽并回落至容器宽必须被拦截");

  // Neon P2：满宽表在全列填满期非法移除 colgroup 拆锁（hasColLock=false）必须立即被拦截
  const illegalUnlock = analyzeE21Frames([
    mkTableFrame(100, [116.7, 105.3, 71.2, 59.8], 200, {
      bodyRows: 4,
      tableWidth: 354,
      containerWidth: 354,
      hasColLock: true,
      hasActiveRow: true,
      activeRowTrailingFilled: false,
    }),
    mkTableFrame(116, [108.8, 98.5, 67.8, 78], 230, {
      bodyRows: 4,
      tableWidth: 354,
      containerWidth: 354,
      hasColLock: false,
      hasActiveRow: true,
      activeRowTrailingFilled: true,
    }),
  ]);
  assert.equal(illegalUnlock.activeRowColReversals >= 1, true, "Neon P2：活跃行期间非法移除列宽锁（hasColLock=false）必须被拦截");
});
