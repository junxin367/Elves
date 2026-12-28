/**
 * Elves 多语言废弃与冗余测试识别流水线长期防回归单测（含破坏性自检）。
 *
 * 覆盖四阶段全部核心机制：
 * 1. Stage 1A 入口对账（真实仓库对齐 + 破坏性注入孤儿/幽灵/无理由 ignore + 保护子进程夹具入口）；
 * 2. Stage 1B 生产模式增强依赖图与 Subgraph GC（多应用 @/ 别名防误报 + 孤岛提取 + 锁定路径避让）；
 * 3. Stage 2 静态测试异味（ast-grep 规则单测 + oxc-parser CFG 感知重复断言 + 1 跳辅助函数防误报）与护栏硬豁免；
 * 4. Stage 3A Node 逐用例动态覆盖（sourceURL 归因修复实证 + 退出码 2 盲区保护）与 Stage 3B 无早停定向变异 + DMS + 测试集缩减；
 * 5. Stage 4 Diff 四象限语义分诊、机器可读退役元数据双向校验与连带深度清理计划。
 */

import "./harness-test-safety.mjs";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { resolveHarnessAstRuntime } from "./harness-ast.mjs";
import { buildAgingPriorityQueue, parseJunitTelemetry } from "./test-audit/aging-rank.mjs";
import { collectNodeDynamicContexts } from "./test-audit/cov-node.mjs";
import { buildDeepCleanPlan, evaluateLifecycleRegistry } from "./test-audit/deep-clean.mjs";
import { runDiffSemanticTriage } from "./test-audit/diff-triage.mjs";
import { adaptCargoMutantsJunit, adaptStrykerReport, runDmsTestSuiteReduction } from "./test-audit/dms-reduce.mjs";
import { buildAugmentedDependencyGraph } from "./test-audit/graph-edges.mjs";
import { runJsTargetedMutation } from "./test-audit/js-fault-inject.mjs";
import { reconcileEntries, scanRustIgnoredTests } from "./test-audit/reconcile.mjs";
import { EXIT_FINDINGS, EXIT_OK, EXIT_UNMEASURED, evaluateGuardrailExemption, loadGuardrailPolicy } from "./test-audit/shared.mjs";
import { runAstGrepTestSmells, scanJsTestSmellsInSource } from "./test-audit/smells.mjs";

const REPO_ROOT = resolve(import.meta.dirname, "..");

function writeTree(root, files) {
  for (const [rel, content] of Object.entries(files)) {
    const abs = join(root, rel);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, content, "utf8");
  }
}

test("Stage 1A：真实仓库入口对账全对齐（0 孤儿 / 0 幽灵 / 0 过时锁定符号），破坏性注入必报退出码 1", () => {
  const live = reconcileEntries(REPO_ROOT);
  assert.equal(live.exitCode, EXIT_OK, `真实仓库入口对账应全通过，实际异常：${JSON.stringify(live.findings)}`);
  assert.equal(live.findings.unregisteredJsOrphans.length, 0);
  assert.equal(live.findings.danglingMainJs.length, 0);
  assert.equal(live.findings.danglingPrJs.length, 0);
  assert.equal(live.findings.staleAstGrepLocks.length, 0);
  assert.ok(live.summary.rustFixtureChildren >= 4, "应自动识别并放行 Rust 子进程夹具 #[ignore]");

  // 破坏性自检：在隔离临时仓库注入 1 个孤儿测试、1 个 CI 幽灵项、1 处无理由 #[ignore] 与 1 处合法子进程夹具
  const tempRoot = mkdtempSync(join(tmpdir(), "elves-reconcile-probe-"));
  try {
    writeTree(tempRoot, {
      "scripts/test-manifest.json": JSON.stringify({
        schemaVersion: 1,
        frontendCiTests: ["scripts/ok.test.mjs"],
        quarantinedOrphans: [],
        pythonCiTests: [],
        androidJvmTests: [],
        rustKnownReasonlessIgnores: [],
      }),
      ".github/workflows/main-tests.yml": "run: node --test scripts/ok.test.mjs scripts/ghost-deleted.test.mjs\n",
      ".github/workflows/pr-build.yml": "run: node --test scripts/ok.test.mjs\n",
      "scripts/ok.test.mjs": 'import test from "node:test"; test("ok", () => {});\n',
      "scripts/unregistered-orphan.test.mjs": 'import test from "node:test"; test("orphan", () => {});\n',
      "crates/demo/src/lib.rs": [
        "#[test]",
        "#[ignore]",
        "fn abandoned_without_reason() {}",
        "#[test]",
        '#[ignore = "仅由父测试通过 current_exe 拉起的子进程夹具"]',
        "fn helper_fixture_child() {}",
        'fn parent() { let _ = "helper_fixture_child"; }',
      ].join("\n"),
    });
    const bad = reconcileEntries(tempRoot);
    assert.equal(bad.exitCode, EXIT_FINDINGS, "注入孤儿/幽灵/无理由 ignore 后必须返回退出码 1");
    assert.deepEqual(bad.findings.unregisteredJsOrphans, ["scripts/unregistered-orphan.test.mjs"]);
    assert.deepEqual(bad.findings.danglingMainJs, ["scripts/ghost-deleted.test.mjs"]);
    assert.equal(bad.findings.unacknowledgedReasonlessIgnores.length, 1);
    assert.equal(bad.findings.unacknowledgedReasonlessIgnores[0].fnName, "abandoned_without_reason");

    const ignores = scanRustIgnoredTests(tempRoot);
    const child = ignores.find(r => r.fnName === "helper_fixture_child");
    assert.equal(child?.category, "fixture_child_entrypoint", "父测试拉起的子进程夹具必须归类为 fixture_child_entrypoint");
  } finally {
    rmSync(tempRoot, { recursive: true, force: true });
  }
});

test("Stage 1B：生产模式增强依赖图按 workspace 隔离 @/ 别名防误报，并精确提取孤岛子图与锁定避让", () => {
  const liveGraph = buildAugmentedDependencyGraph(REPO_ROOT);
  assert.notEqual(liveGraph.exitCode, EXIT_UNMEASURED);
  const allUnreachable = liveGraph.islands.flatMap(isl => isl.deadProdFiles);
  assert.equal(allUnreachable.filter(f => f.startsWith("apps/elves-management/")).length, 0, "apps/elves-management 独立 @/ 别名不得误报死文件");
  assert.equal(
    allUnreachable.filter(f => f.startsWith("apps/elves-workspace/src/workspace/media/")).length,
    0,
    "目录 barrel 导入（./media -> media/index.ts）必须正确解析为可达生产文件，不得误报死文件",
  );
  assert.equal(liveGraph.summary.unreachableProdFrontend, 1, "除避让锁定的 engines/index.ts 外，非锁定前端死孤岛应已全部清零");
  assert.deepEqual(allUnreachable, ["apps/elves-workspace/src/engines/index.ts"], "仅剩避让会话体验阶段 3.5 锁定的 engines/index.ts");
  const enginesIsland = liveGraph.islands.find(isl => isl.deadProdFiles.includes("apps/elves-workspace/src/engines/index.ts"));
  assert.equal(enginesIsland?.deferredBySessionUxLock, true, "engines/index.ts 必须标记避让 AGENTS.md 会话体验锁定路径");

  // 破坏性自检：构造微型仓库（1 活入口 + 1 死生产模块 + 1 纯孤岛绿测试 + 1 死夹具），确认提取完整 SubgraphGCBundle
  const tempRoot = mkdtempSync(join(tmpdir(), "elves-graph-probe-"));
  try {
    writeTree(tempRoot, {
      "package.json": '{"name":"probe","type":"module"}',
      "Cargo.toml": '[workspace]\nmembers = []\n[workspace.package]\nversion = "0.2.2"\n',
      "apps/elves-workspace/src/islands/entry.ts": 'import { liveFn } from "@/live"; console.log(liveFn());\n',
      "apps/elves-workspace/src/live.ts": "export function liveFn() { return 1; }\n",
      "apps/elves-workspace/src/deadIsland.ts": "export function deadFn() { return 2; }\n",
      "scripts/dead-island.test.mjs":
        'import { deadFn } from "../apps/elves-workspace/src/deadIsland.ts"; import fx from "./fixtures/dead-only.json" with { type: "json" }; console.log(deadFn(), fx);\n',
      "scripts/fixtures/dead-only.json": '{"legacy":true}\n',
    });
    const probeGraph = buildAugmentedDependencyGraph(tempRoot);
    assert.equal(probeGraph.exitCode, EXIT_FINDINGS);
    assert.equal(probeGraph.islands.length, 1);
    assert.deepEqual(probeGraph.islands[0].deadProdFiles, ["apps/elves-workspace/src/deadIsland.ts"]);
    assert.deepEqual(probeGraph.islands[0].pureIslandTests, ["scripts/dead-island.test.mjs"]);
    assert.deepEqual(probeGraph.deadFixtures, ["scripts/fixtures/dead-only.json"]);
  } finally {
    rmSync(tempRoot, { recursive: true, force: true });
  }
});

test("Stage 2：静态异味预筛（ast-grep 规则单测 + CFG 感知重复断言 + 1 跳辅助防误报）与高危护栏硬豁免", () => {
  const sg = runAstGrepTestSmells(REPO_ROOT);
  assert.equal(sg.ok, true, `ast-grep 异味扫描失败：${sg.toolError || ""}`);
  assert.equal(sg.ruleTestsOk, true, "sgconfig.test-audit.yml 全部规则单测必须通过");

  const runtime = resolveHarnessAstRuntime(join(REPO_ROOT, "package.json"));
  const syntheticJs = [
    'import test from "node:test";',
    'import assert from "node:assert/strict";',
    "function checkInvariant(v) { assert.equal(v, 1); }",
    'test("empty_case", () => {});',
    'test("helper_only_not_zero_assert", () => { checkInvariant(1); });',
    'test("zero_assert_case", () => { const x = 1 + 1; void x; });',
    'test("redundant_and_consecutive_dup", () => {',
    "  assert.ok(true);",
    "  assert.equal(1, 1);",
    "  let s = 1;",
    "  assert.equal(s, 1);",
    "  assert.equal(s, 1);",
    "});",
    'test("mutated_between_asserts_not_dup", () => {',
    "  let state = 0;",
    "  assert.equal(state, 0);",
    "  state = 0;",
    "  assert.equal(state, 0);",
    "});",
  ].join("\n");

  const res = scanJsTestSmellsInSource("scripts/synthetic.test.mjs", syntheticJs, runtime);
  assert.equal(res.testCount, 5);
  assert.equal(res.smells.filter(s => s.kind === "EmptyTest").length, 1);
  const zeroAsserts = res.smells.filter(s => s.kind === "ZeroAssertTest");
  assert.deepEqual(
    zeroAsserts.map(s => s.testName),
    ["zero_assert_case"],
    "1 跳辅助断言用例不得误报 ZeroAssertTest",
  );
  assert.equal(res.smells.filter(s => s.kind === "RedundantAssertion").length, 2);
  const dups = res.smells.filter(s => s.kind === "DuplicateAssert");
  assert.deepEqual(
    dups.map(s => s.testName),
    ["redundant_and_consecutive_dup"],
    "中间发生状态赋值的多阶段断言不得误报 DuplicateAssert",
  );

  // 高危护栏硬豁免边界核验
  const policy = loadGuardrailPolicy(REPO_ROOT);
  const cmdPolicy = evaluateGuardrailExemption(policy, { file: "crates/elves-core/tests/command_policy.rs", isProdReachable: true });
  assert.equal(cmdPolicy.exempt, true, "command_policy.rs 必须永久硬豁免自动淘汰");
  const reachableReq = evaluateGuardrailExemption(policy, { file: "scripts/custom.test.mjs", sourceText: "// 用户要求：保留边界", isProdReachable: true });
  assert.equal(reachableReq.exempt, true, "可达生产代码的用户要求测试必须豁免");
  const deadIslandReq = evaluateGuardrailExemption(policy, { file: "scripts/dead-only.test.mjs", sourceText: "// OPT-999 旧孤岛", isProdReachable: false });
  assert.equal(deadIslandReq.exempt, false, "目标已成不可达死孤岛的旧 OPT 测试不得借溯源标记免死");

  // JUnit 遥测解析
  const parsedJunit = parseJunitTelemetry(
    '<testsuite><testcase file="scripts/demo.test.mjs" time="0.25"><failure>boom</failure></testcase><testcase file="scripts/demo.test.mjs" time="0.15"/></testsuite>',
  );
  assert.deepEqual(parsedJunit.get("scripts/demo.test.mjs"), { tests: 2, failures: 1, durationMs: 400 });

  // 真实仓库排序队列运行核验（跳过 git 加速单测）
  const ranking = buildAgingPriorityQueue(REPO_ROOT, { skipAstGrep: true, skipGit: true });
  assert.ok(ranking.summary.guardrailExemptCount > 0, "全仓必须命中受保护护栏用例");
});

test("Stage 3A：Node 逐用例动态覆盖经 sourceURL 恢复 SettingRow.tsx 归因，且匿名 eval 必报退出码 2", () => {
  // 1. 实证修复验证：network-probe.test.mjs 的 SettingRow 用例通过 evaluateVirtualModuleCode 注入 sourceURL 后必须归因到 SettingRow.tsx
  const liveCov = collectNodeDynamicContexts(REPO_ROOT, ["scripts/network-probe.test.mjs"], {
    testNamePattern: "SettingRow",
  });
  assert.notEqual(liveCov.exitCode, EXIT_UNMEASURED);
  const entry = Object.values(liveCov.tests)[0];
  assert.ok(entry, "应采集到 SettingRow 用例覆盖记录");
  assert.ok(
    entry.reachableProdLines.some(loc => loc.startsWith("apps/elves-workspace/src/pages/settings/shared/SettingRow.tsx:")),
    `SettingRow.tsx 必须被精确归因，实际覆盖：${JSON.stringify(entry.reachableProdLines.slice(0, 10))}`,
  );

  // 2. 破坏性盲区验证：匿名 new Function 且 0 可达生产行必须标 UNATTRIBUTED_HARNESS 并返回退出码 2（绝不误判为 0 覆盖死测试）
  const tempRoot = mkdtempSync(join(tmpdir(), "elves-cov-blindspot-"));
  try {
    writeTree(tempRoot, {
      "package.json": '{"name":"probe","type":"module"}',
      "Cargo.toml": "[workspace]\nmembers = []\n",
      "scripts/anon-only.test.mjs":
        'import test from "node:test"; import assert from "node:assert/strict"; test("anon", () => { assert.equal(new Function("return 2+2")(), 4); });\n',
    });
    const blind = collectNodeDynamicContexts(tempRoot, ["scripts/anon-only.test.mjs"]);
    assert.equal(blind.exitCode, EXIT_UNMEASURED, "全匿名盲区测试必须返回退出码 2 (UNATTRIBUTED)");
    assert.equal(blind.summary.unattributedTests, 1);
    assert.equal(blind.zeroReachableCovTests.length, 0, "盲区测试绝不可混入 zeroReachableCovTests");
  } finally {
    rmSync(tempRoot, { recursive: true, force: true });
  }
});

test("Stage 3B：无早停定向 AST 变异 + DMS 涵盖归约 + 护栏锁定最小集覆盖与破坏性反证", () => {
  // 1. 拒绝早停（fail-fast）不完整报告
  const bailRejected = runDmsTestSuiteReduction({ bailDisabled: false, mutants: [], tests: {} });
  assert.equal(bailRejected.exitCode, EXIT_UNMEASURED);

  // 2. Stryker 与 cargo-mutants 适配器 + DMS 格归约校验
  const strykerAdapted = adaptStrykerReport({
    files: {
      "src/a.ts": {
        mutants: [
          {
            id: "1",
            location: { start: { line: 10 } },
            mutatorName: "Equality",
            status: "Killed",
            coveredBy: ["t_fast", "t_slow_dup", "t_weak"],
            killedBy: ["t_fast", "t_slow_dup"],
          },
          {
            id: "2",
            location: { start: { line: 12 } },
            mutatorName: "Boundary",
            status: "Killed",
            coveredBy: ["t_fast", "t_slow_dup", "t_guard"],
            killedBy: ["t_fast"],
          },
        ],
      },
    },
  });
  strykerAdapted.tests.t_fast.durationMs = 5;
  strykerAdapted.tests.t_slow_dup.durationMs = 500;
  strykerAdapted.tests.t_slow_dup.brittleScore = 1;
  strykerAdapted.tests.t_guard.exemptFromAutoPrune = true;
  const strykerDms = runDmsTestSuiteReduction(strykerAdapted);
  assert.equal(strykerDms.exitCode, EXIT_FINDINGS);
  assert.equal(strykerDms.summary.dominatingMutantClasses, 1, "变异 2 ({t_fast}) 严格涵盖变异 1 ({t_fast, t_slow_dup})");
  assert.ok(strykerDms.keptSuite.includes("t_guard"), "护栏测试即使击杀 0 变异也必须被锁定保留");
  assert.ok(strykerDms.keptSuite.includes("t_fast"), "独占支配杀手 t_fast 必须保留");
  assert.ok(
    strykerDms.safeDeleteRedundant.some(x => x.testId === "t_slow_dup" && x.redundancyWitnesses["src/a.ts:1"] === "t_fast"),
    "冗余慢测试必须带完整见证者 t_fast",
  );
  assert.ok(
    strykerDms.weakOracleTests.some(x => x.testId === "t_weak"),
    "仅覆盖不击杀的 t_weak 必须标为 WEAK_ORACLE",
  );
  assert.equal(strykerDms.counterVerification.passed, true);

  const cargoAdapted = adaptCargoMutantsJunit(
    {
      outcomes: [{ id: "m1", summary: "CaughtMutant", scenario: { Mutant: { file: "crates/x/src/lib.rs", span: { start: { line: 5 } }, genre: "FnValue" } } }],
    },
    { m1: '<testsuite><testcase classname="x" name="t1"><failure>boom</failure></testcase><testcase classname="x" name="t2"/></testsuite>' },
    { m1: ["rust::x::t1", "rust::x::t2"] },
  );
  assert.deepEqual(cargoAdapted.mutants[0].killedBy, ["rust::x::t1"]);

  // 3. 端到端真实隔离副本 AST 故障注入 + DMS 缩减（1 独占杀手 + 1 最小杀手 + 1 冗余慢副本）
  const tempRoot = mkdtempSync(join(tmpdir(), "elves-e2e-mutate-"));
  try {
    writeTree(tempRoot, {
      "package.json": '{"name":"mutate-probe","type":"module"}',
      "src/calc.mjs": [
        "export function classifyScore(score, strict) {",
        "  if (strict && score >= 90) return 'S';",
        "  if (score >= 60) return 'P';",
        "  return 'F';",
        "}",
      ].join("\n"),
      "scripts/calc.test.mjs": [
        'import test from "node:test";',
        'import assert from "node:assert/strict";',
        'import { classifyScore } from "../src/calc.mjs";',
        'test("unique_strict_boundary", () => {',
        "  assert.equal(classifyScore(90, true), 'S');",
        "  assert.equal(classifyScore(90, false), 'P');",
        "  assert.equal(classifyScore(89, true), 'P');",
        "});",
        'test("pass_threshold_fast", () => {',
        "  assert.equal(classifyScore(60, false), 'P');",
        "  assert.equal(classifyScore(59, false), 'F');",
        "});",
        'test("redundant_pass_clone", () => {',
        "  assert.equal(classifyScore(60, false), 'P');",
        "  assert.equal(classifyScore(59, false), 'F');",
        "});",
      ].join("\n"),
    });

    const mutReport = runJsTargetedMutation({
      repoRoot: tempRoot,
      targetProdRel: "src/calc.mjs",
      testFiles: ["scripts/calc.test.mjs"],
      maxMutants: 20,
    });
    assert.ok(mutReport.mutants.length >= 3, "应生成真实 AST 变异位点");
    mutReport.tests["js::scripts/calc.test.mjs::pass_threshold_fast"].durationMs = 5;
    mutReport.tests["js::scripts/calc.test.mjs::redundant_pass_clone"].durationMs = 500;
    const reduced = runDmsTestSuiteReduction(mutReport);
    assert.equal(reduced.counterVerification.passed, true);
    assert.ok(reduced.keptSuite.includes("js::scripts/calc.test.mjs::unique_strict_boundary"), "独占杀手绝不可删");
    assert.ok(reduced.keptSuite.includes("js::scripts/calc.test.mjs::pass_threshold_fast"), "更快等价杀手应保留");
    assert.deepEqual(
      reduced.safeDeleteRedundant.map(r => r.testId),
      ["js::scripts/calc.test.mjs::redundant_pass_clone"],
      "仅完全冗余的慢副本应被判为 SAFE_DELETE_REDUNDANT",
    );
  } finally {
    rmSync(tempRoot, { recursive: true, force: true });
  }
});

test("Stage 4：静默陈旧四象限分诊、机器可读退役元数据双向校验与连带深度清理", () => {
  // 1. 真实仓库生命周期注册表校验（Cargo.toml=0.2.2 应准确识别 3 条 v0.2.2 到期兼容项且 0 悬空标注）
  const liveLifecycle = evaluateLifecycleRegistry(REPO_ROOT);
  assert.equal(liveLifecycle.exitCode, EXIT_FINDINGS);
  assert.equal(liveLifecycle.violations.filter(v => v.kind === "dangling_inline_annotation").length, 0, "仓内 @elves-test-lifecycle 注释必须与注册表完全对齐");
  assert.equal(liveLifecycle.summary.dueEntries, 3, "v0.2.2 应检出 3 条历史兼容到期条目");

  const plan = buildDeepCleanPlan(REPO_ROOT, "RETIRE-V022-LEGACY-MIGRATION");
  assert.equal(plan.exitCode, EXIT_OK);
  assert.ok(plan.plan.coupledTests.length >= 1);

  // 2. 破坏性自检：未登记内联标注与路径下线触发深清理
  const tempRoot = mkdtempSync(join(tmpdir(), "elves-lifecycle-probe-"));
  try {
    writeTree(tempRoot, {
      "Cargo.toml": '[workspace.package]\nversion = "0.2.0"\n',
      "scripts/test-lifecycle-registry.json": JSON.stringify({
        schemaVersion: 1,
        entries: [
          {
            id: "RETIRE-OLD-PATH",
            kind: "migration-parity",
            owner: "TEST",
            retireTrigger: { version: "0.9.0", orWhenRemoved: ["apps/removed-old-module.ts"] },
            productionTargets: [],
            coupledTests: ["scripts/stale-coupled.test.mjs"],
            coupledFixtures: [],
            coupledGates: [],
          },
        ],
      }),
      "scripts/stale-coupled.test.mjs": "// @elves-test-lifecycle id=RETIRE-OLD-PATH kind=migration-parity\n// @elves-test-lifecycle id=DANGLING-UNKNOWN\n",
    });
    const evalRes = evaluateLifecycleRegistry(tempRoot, { today: "2026-12-29" });
    assert.equal(evalRes.exitCode, EXIT_FINDINGS);
    assert.ok(evalRes.violations.some(v => v.kind === "dangling_inline_annotation" && v.reason.includes("DANGLING-UNKNOWN")));
    assert.ok(evalRes.violations.some(v => v.kind === "retirement_due" && v.id === "RETIRE-OLD-PATH"));
  } finally {
    rmSync(tempRoot, { recursive: true, force: true });
  }

  // 3. Diff 四象限分诊校验
  const triage = runDiffSemanticTriage(REPO_ROOT, {
    changedFiles: {
      deleted: ["assets/harness/markdown-renderer.js"],
      modified: ["apps/elves-workspace/src/pages/settings/shared/SettingRow.tsx", "scripts/hidden-process.mjs"],
      added: [],
    },
  });
  assert.ok(
    triage.quadrants.Q1_TEST_STALE.some(item => item.file === "scripts/phase1-incremental-markdown.test.mjs"),
    "仍带迁移基线比对分支的 phase1-incremental-markdown.test.mjs 应命中 Q1_TEST_STALE",
  );
  assert.ok(
    triage.quadrants.Q2_BRITTLE_REWRITE.some(item => item.file === "scripts/network-probe.test.mjs"),
    "含内联模拟/切片的活跃测试应命中 Q2_BRITTLE_REWRITE",
  );
});
