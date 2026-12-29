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
import { existsSync, lstatSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { collectRetirementDeadlines } from "./arch-ratchets-r14.mjs";
import { resolveHarnessAstRuntime } from "./harness-ast.mjs";
import { buildAgingPriorityQueue, loadGitIgnoreRevs, parseGitLogTimestamps, parseJunitTelemetry } from "./test-audit/aging-rank.mjs";
import { buildWindowsCmdCommandLine, getAuditToolsStatus, needsWindowsCmdWrapper, runAuditToolCommand } from "./test-audit/audit-tools.mjs";
import { collectNodeDynamicContexts } from "./test-audit/cov-node.mjs";
import { collectRustDynamicContexts, findRustupLlvmTool, parseLlvmCovExportOutput } from "./test-audit/cov-rust.mjs";
import { buildDeepCleanPlan, evaluateLifecycleRegistry } from "./test-audit/deep-clean.mjs";
import { runDiffSemanticTriage } from "./test-audit/diff-triage.mjs";
import { adaptCargoMutantsJunit, adaptStrykerReport, runDmsTestSuiteReduction } from "./test-audit/dms-reduce.mjs";
import { buildAugmentedDependencyGraph } from "./test-audit/graph-edges.mjs";
import { cleanupIsolatedMutationWorkspace, createIsolatedMutationWorkspace, runJsTargetedMutation } from "./test-audit/js-fault-inject.mjs";
import { reconcileEntries, scanRustIgnoredTests } from "./test-audit/reconcile.mjs";
import { EXIT_FINDINGS, EXIT_OK, EXIT_UNMEASURED, evaluateGuardrailExemption, loadGuardrailPolicy, runHiddenCommand } from "./test-audit/shared.mjs";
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
  // 真实仓库不得新增任何未受会话体验锁保护的前端死生产模块（CI 唯一死模块拦截门禁）
  const unlockedIslands = liveGraph.islands.filter(isl => !isl.deferredBySessionUxLock);
  assert.equal(unlockedIslands.length, 0, `真实仓库存在未锁定的不可达前端死生产模块：${JSON.stringify(unlockedIslands)}`);
  for (const isl of liveGraph.islands) {
    assert.equal(isl.verdict, "DEFERRED_BY_FILE_LOCK", `仅允许会话体验锁暂缓清理的不可达孤岛：${JSON.stringify(isl)}`);
  }

  // 破坏性自检：构造微型仓库（1 活入口 + 1 死生产模块 + 1 受锁定路径死文件 + 1 纯孤岛绿测试 + 1 死夹具），确认提取完整 SubgraphGCBundle 与锁定避让
  const tempRoot = mkdtempSync(join(tmpdir(), "elves-graph-probe-"));
  try {
    writeTree(tempRoot, {
      "package.json": '{"name":"probe","type":"module"}',
      "Cargo.toml": '[workspace]\nmembers = []\n[workspace.package]\nversion = "0.2.2"\n',
      "apps/elves-workspace/src/islands/entry.ts": 'import { liveFn } from "@/live"; console.log(liveFn());\n',
      "apps/elves-workspace/src/live.ts": "export function liveFn() { return 1; }\n",
      "apps/elves-workspace/src/deadIsland.ts": "export function deadFn() { return 2; }\n",
      "apps/elves-workspace/src/engines/index.ts": "export const lockedStub = 1;\n",
      "scripts/dead-island.test.mjs":
        'import { deadFn } from "../apps/elves-workspace/src/deadIsland.ts"; import fx from "./fixtures/dead-only.json" with { type: "json" }; console.log(deadFn(), fx);\n',
      "scripts/fixtures/dead-only.json": '{"legacy":true}\n',
    });
    const probeGraph = buildAugmentedDependencyGraph(tempRoot);
    assert.equal(probeGraph.exitCode, EXIT_FINDINGS);
    assert.equal(probeGraph.islands.length, 2);
    const unlockedIsland = probeGraph.islands.find(isl => isl.deadProdFiles.includes("apps/elves-workspace/src/deadIsland.ts"));
    assert.ok(unlockedIsland, "应提取未锁定死生产模块孤岛");
    assert.equal(unlockedIsland.deferredBySessionUxLock, false);
    assert.equal(unlockedIsland.verdict, "SAFE_DELETE_ISLAND");
    assert.deepEqual(unlockedIsland.deadProdFiles, ["apps/elves-workspace/src/deadIsland.ts"]);
    assert.deepEqual(unlockedIsland.pureIslandTests, ["scripts/dead-island.test.mjs"]);
    const lockedIsland = probeGraph.islands.find(isl => isl.deadProdFiles.includes("apps/elves-workspace/src/engines/index.ts"));
    assert.ok(lockedIsland, "应提取命中会话体验锁定前缀的隔离孤岛");
    assert.equal(lockedIsland.deferredBySessionUxLock, true, "engines/index.ts 必须标记避让 AGENTS.md 会话体验锁定路径");
    assert.equal(lockedIsland.verdict, "DEFERRED_BY_FILE_LOCK");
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
  // 1. 真实仓库生命周期注册表校验（v0.2.2 三条历史兼容已完成退役清理，当前应 0 到期、0 悬空标注）
  const liveLifecycle = evaluateLifecycleRegistry(REPO_ROOT);
  assert.equal(liveLifecycle.exitCode, EXIT_OK);
  assert.equal(liveLifecycle.violations.filter(v => v.kind === "dangling_inline_annotation").length, 0, "仓内 @elves-test-lifecycle 注释必须与注册表完全对齐");
  assert.equal(liveLifecycle.summary.dueEntries, 0, "v0.2.2 兼容退役清理完成后不应残留未清理到期条目");

  const plan = buildDeepCleanPlan(REPO_ROOT, "RETIRE-V030-LEGACY-IMPORT");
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
      "scripts/stale-coupled.test.mjs":
        "// @elves-test-lifecycle id=RETIRE-OLD-PATH kind=migration-parity\n// @elves-test-lifecycle id=DANGLING-UNKNOWN\nconst oldBaseline = 'temp/baseline-6072e9be6/assets/harness/markdown-renderer.js';\nvoid oldBaseline;\n",
      "scripts/brittle-inline.test.mjs": 'import test from "node:test";\ntest("brittle", () => { return new Function("return 1")(); });\n',
      "scripts/test-audit/guardrail-policy.json": JSON.stringify({
        schemaVersion: 1,
        protectedPaths: [],
        protectedTestNamePatterns: [],
        protectedCommentPatterns: [],
      }),
    });
    const evalRes = evaluateLifecycleRegistry(tempRoot, { today: "2026-12-29" });
    assert.equal(evalRes.exitCode, EXIT_FINDINGS);
    assert.ok(evalRes.violations.some(v => v.kind === "dangling_inline_annotation" && v.reason.includes("DANGLING-UNKNOWN")));
    assert.ok(evalRes.violations.some(v => v.kind === "retirement_due" && v.id === "RETIRE-OLD-PATH"));

    const staleTriage = runDiffSemanticTriage(tempRoot, {
      changedFiles: { deleted: ["assets/harness/markdown-renderer.js"], modified: ["scripts/brittle-inline.test.mjs"], added: [] },
      graph: { exitCode: EXIT_OK, islands: [] },
      reconcile: { exitCode: EXIT_OK, findings: { unregisteredJsOrphans: [], unregisteredPyOrphans: [] } },
      smells: {
        exitCode: EXIT_FINDINGS,
        byFile: { "scripts/brittle-inline.test.mjs": [{ kind: "BrittleInteraction", subkind: "new_function_eval" }] },
      },
    });
    assert.ok(
      staleTriage.quadrants.Q1_TEST_STALE.some(item => item.file === "scripts/stale-coupled.test.mjs"),
      "仍带 temp/baseline- 迁移基线比对分支的陈旧测试必须命中 Q1_TEST_STALE",
    );
    assert.ok(
      staleTriage.quadrants.Q2_BRITTLE_REWRITE.some(item => item.file === "scripts/brittle-inline.test.mjs"),
      "含 BrittleInteraction 信号的活跃测试必须命中 Q2_BRITTLE_REWRITE",
    );
  } finally {
    rmSync(tempRoot, { recursive: true, force: true });
  }

  // 3. Diff 四象限分诊校验（真实仓库：React 19 旧基线已退役清零；不在现仓硬编码特定待改写脆弱测试文件名，避免修复后误报）
  const triage = runDiffSemanticTriage(REPO_ROOT, {
    changedFiles: {
      deleted: ["assets/harness/markdown-renderer.js"],
      modified: ["apps/elves-workspace/src/pages/settings/shared/SettingRow.tsx", "scripts/hidden-process.mjs"],
      added: [],
    },
  });
  assert.equal(
    triage.quadrants.Q1_TEST_STALE.some(
      item => item.file === "scripts/phase1-incremental-markdown.test.mjs" || item.file === "scripts/phase1-diff-and-panel.test.mjs",
    ),
    false,
    "退役清理完成后，phase1-incremental-markdown / phase1-diff-and-panel 不得再残留 temp/baseline- 信号命中 Q1_TEST_STALE",
  );
  assert.equal(triage.exitCode === EXIT_OK || triage.exitCode === EXIT_FINDINGS, true, "真实仓库四象限分诊应正常完成");
});

test("A2-P1-#4：Windows .cmd/.bat 与 npm/npx 经 cmd.exe /d /s /c 无窗口包装，消除 Node 22 EINVAL", () => {
  assert.equal(needsWindowsCmdWrapper("npm.cmd", "win32"), true);
  assert.equal(needsWindowsCmdWrapper("C:\\tools\\knip.CMD", "win32"), true);
  assert.equal(needsWindowsCmdWrapper("script.bat", "win32"), true);
  assert.equal(needsWindowsCmdWrapper("npx", "win32"), true);
  assert.equal(needsWindowsCmdWrapper("cargo.exe", "win32"), false);
  assert.equal(needsWindowsCmdWrapper("npm.cmd", "linux"), false);

  const cmdLine = buildWindowsCmdCommandLine("C:\\My Tools\\knip.cmd", ["--version", "a b"]);
  assert.equal(cmdLine, '""C:\\My Tools\\knip.cmd" --version "a b""');

  const toolStatus = getAuditToolsStatus(REPO_ROOT);
  assert.equal(toolStatus.optionalOffline.knip.error, undefined, "tools status 探测 knip 不得再抛出 EINVAL");
  assert.equal(toolStatus.builtInRepo.python3.error, undefined);

  if (process.platform === "win32") {
    const spaceDir = mkdtempSync(join(tmpdir(), "elves cmd wrap "));
    try {
      const batPath = join(spaceDir, "echo tool.cmd");
      writeFileSync(batPath, "@echo off\r\necho OK:%*\r\n", "utf8");
      const res = runAuditToolCommand(batPath, ["--version", "hello world"], { cwd: spaceDir });
      assert.equal(res.error, undefined, `Windows .cmd 包装执行不得报 EINVAL：${res.error?.message || ""}`);
      assert.equal(res.status, 0);
      assert.match(String(res.stdout || ""), /OK:--version "hello world"/);
    } finally {
      rmSync(spaceDir, { recursive: true, force: true });
    }
  }
});

test("A2-P1-#5：js-fault-inject 经 junction 挂载依赖在真实仓库模块上基线必过、故障必检出且清理不伤源目录", () => {
  // 1) 验证隔离副本创建 junction 与安全清理（绝不删除源仓库 node_modules）
  const isolated = createIsolatedMutationWorkspace(REPO_ROOT, "assets/harness/channels.js", ["scripts/user-message-nav.test.mjs"]);
  try {
    const linkedNm = join(isolated.workDir, "node_modules");
    assert.equal(existsSync(linkedNm), true, "隔离目录应挂载仓库 node_modules");
    assert.equal(lstatSync(linkedNm).isSymbolicLink(), true, "node_modules 应通过 junction/symlink 挂载而非整目录拷贝");
    assert.equal(existsSync(join(isolated.workDir, "scripts/harness-test-safety.mjs")), true, "应复制测试公共辅助脚本");
    assert.equal(existsSync(join(isolated.workDir, "assets/harness/platform.js")), true, "应复制目标模块同目录相对依赖");
  } finally {
    const cleaned = cleanupIsolatedMutationWorkspace(isolated.workDir, isolated.createdJunctions);
    assert.equal(cleaned, true, "全部 junction 必须干净卸载");
    assert.equal(existsSync(isolated.workDir), false, "临时变异目录结束后必须彻底删除");
    assert.equal(existsSync(join(REPO_ROOT, "node_modules/oxc-parser/package.json")), true, "卸载 junction 绝不得伤及源仓库 node_modules");
  }

  // 2) 真实仓库模块 1：assets/harness/channels.js + scripts/user-message-nav.test.mjs
  const channelsMut = runJsTargetedMutation({
    repoRoot: REPO_ROOT,
    targetProdRel: "assets/harness/channels.js",
    testFiles: ["scripts/user-message-nav.test.mjs"],
    lines: new Set([59]),
    testNamePattern: "ARCH-R22",
    maxMutants: 3,
  });
  assert.notEqual(channelsMut.exitCode, EXIT_UNMEASURED, `真实模块 channels.js 基线应通过：${channelsMut.error || ""}`);
  assert.ok(channelsMut.mutants.length >= 1, "应针对 channels.js::isNetworkFailure 生成 AST 变异");
  assert.ok(
    channelsMut.mutants.some(m => m.status === "Killed" && m.killedBy.length >= 1),
    `注入 channels.js::isNetworkFailure 故障必须被真实测试检出：${JSON.stringify(channelsMut.mutants)}`,
  );

  // 3) 真实仓库模块 2：assets/harness/file-reference.js + scripts/conversation-pane.test.mjs
  const fileRefMut = runJsTargetedMutation({
    repoRoot: REPO_ROOT,
    targetProdRel: "assets/harness/file-reference.js",
    testFiles: ["scripts/conversation-pane.test.mjs"],
    lines: new Set([101]),
    testNamePattern: "唯一真源复用",
    maxMutants: 2,
  });
  assert.notEqual(fileRefMut.exitCode, EXIT_UNMEASURED, `真实模块 file-reference.js 基线应通过：${fileRefMut.error || ""}`);
  assert.ok(
    fileRefMut.mutants.some(m => m.status === "Killed" && m.killedBy.length >= 1),
    `注入 file-reference.js 故障必须被真实测试检出：${JSON.stringify(fileRefMut.mutants)}`,
  );
});

test("A2-P1-#6：cov-rust 严格三态（0 VERIFIED 必报退出码 2）、merge/export 失败标 UNMEASURED 及活动工具链优先发现", () => {
  // 1) 工具发现优先尊重 RUSTUP_HOME 与 active-toolchain，而非盲取字典序首个工具链
  const fakeRustup = mkdtempSync(join(tmpdir(), "elves-rustup-probe-"));
  const exe = process.platform === "win32" ? "llvm-cov.exe" : "llvm-cov";
  try {
    const oldBin = join(fakeRustup, "toolchains", "a-old-toolchain", "lib", "rustlib", "x86_64-pc-windows-msvc", "bin", exe);
    const activeBin = join(fakeRustup, "toolchains", "z-active-toolchain", "lib", "rustlib", "x86_64-pc-windows-msvc", "bin", exe);
    writeTree(fakeRustup, {
      [`toolchains/a-old-toolchain/lib/rustlib/x86_64-pc-windows-msvc/bin/${exe}`]: "old",
      [`toolchains/z-active-toolchain/lib/rustlib/x86_64-pc-windows-msvc/bin/${exe}`]: "active",
    });
    const picked = findRustupLlvmTool("llvm-cov", {
      env: { RUSTUP_HOME: fakeRustup },
      runCommand: (cmd, args) => {
        if (cmd === "rustup" && args[0] === "which") return { status: 1, stdout: "", stderr: "unknown binary" };
        if (cmd === "rustup" && args[0] === "show") return { status: 0, stdout: "z-active-toolchain (default)\n", stderr: "" };
        return { status: 1, stdout: "", stderr: "" };
      },
    });
    assert.equal(picked, activeBin, `应优先定位活动工具链，而非旧目录 ${oldBin}`);
  } finally {
    rmSync(fakeRustup, { recursive: true, force: true });
  }

  // 2) parseLlvmCovExportOutput 对非零退出 / 空输出 / 损坏 JSON 严禁静默通过
  assert.equal(parseLlvmCovExportOutput({ status: 1, stdout: "", stderr: "corrupt" }, REPO_ROOT).ok, false);
  assert.equal(parseLlvmCovExportOutput({ status: 0, stdout: "{not-json", stderr: "" }, REPO_ROOT).ok, false);
  assert.equal(parseLlvmCovExportOutput({ status: 0, stdout: "{}", stderr: "" }, REPO_ROOT).ok, false);

  // 3) 端到端桩运行：全部用例失败或 llvm-profdata merge 失败时，0 VERIFIED 必返回 EXIT_UNMEASURED (2) 且不误报进 zeroReachableCovTests
  const fakeRoot = mkdtempSync(join(tmpdir(), "elves-cov-rust-probe-"));
  try {
    const fakeExe = join(fakeRoot, "fake-test-bin.exe");
    writeFileSync(fakeExe, "stub", "utf8");
    writeTree(fakeRoot, { "crates/demo/src/lib.rs": "pub fn ok() -> i32 { 1 }\n" });
    const artifactLine = JSON.stringify({ reason: "compiler-artifact", profile: { test: true }, executable: fakeExe });

    const allMergeFail = collectRustDynamicContexts(fakeRoot, {
      packageName: "demo",
      findLlvmTool: name => `/fake/${name}`,
      runCommand: (cmd, args, opts) => {
        if (cmd === "cargo" && args[0] === "llvm-cov") return { status: 0, stdout: "LLVM_PROFILE_FILE=stub\n", stderr: "" };
        if (cmd === "cargo" && args[0] === "test") return { status: 0, stdout: `${artifactLine}\n`, stderr: "" };
        if (cmd === fakeExe && args[0] === "--list") return { status: 0, stdout: "t_one: test\nt_two: test\n", stderr: "" };
        if (cmd === fakeExe && args[0] === "--exact") {
          if (args[1] === "t_one") {
            writeFileSync(opts.env.LLVM_PROFILE_FILE, "raw", "utf8");
            return { status: 0, stdout: "", stderr: "" };
          }
          return { status: 1, stdout: "", stderr: "panic" };
        }
        if (cmd === "/fake/llvm-profdata") return { status: 1, stdout: "", stderr: "merge boom" };
        return { status: 1, stdout: "", stderr: "unexpected" };
      },
    });
    assert.equal(allMergeFail.exitCode, EXIT_UNMEASURED, "0 VERIFIED 时必须严格返回 EXIT_UNMEASURED (2) 而非 EXIT_OK (0)");
    assert.equal(allMergeFail.zeroReachableCovTests.length, 0, "merge 失败用例绝不可误报进 zeroReachableCovTests");
    assert.equal(allMergeFail.tests["rust::demo::t_one"].attributionState, "UNMEASURED");
    assert.match(allMergeFail.tests["rust::demo::t_one"].error, /llvm-profdata merge/);
    assert.equal(allMergeFail.tests["rust::demo::t_two"].attributionState, "ERROR");

    // 4) 混合场景：1 个正常 VERIFIED + 1 个 llvm-cov export JSON 损坏 -> 损坏项标 UNMEASURED 且不进 zeroReachableCovTests
    const mixedExportFail = collectRustDynamicContexts(fakeRoot, {
      packageName: "demo",
      findLlvmTool: name => `/fake/${name}`,
      runCommand: (cmd, args, opts) => {
        if (cmd === "cargo" && args[0] === "llvm-cov") return { status: 0, stdout: "LLVM_PROFILE_FILE=stub\n", stderr: "" };
        if (cmd === "cargo" && args[0] === "test") return { status: 0, stdout: `${artifactLine}\n`, stderr: "" };
        if (cmd === fakeExe && args[0] === "--list") return { status: 0, stdout: "t_good: test\nt_bad_json: test\n", stderr: "" };
        if (cmd === fakeExe && args[0] === "--exact") {
          writeFileSync(opts.env.LLVM_PROFILE_FILE, "raw", "utf8");
          return { status: 0, stdout: "", stderr: "" };
        }
        if (cmd === "/fake/llvm-profdata") {
          writeFileSync(args[args.indexOf("-o") + 1], "merged", "utf8");
          return { status: 0, stdout: "", stderr: "" };
        }
        if (cmd === "/fake/llvm-cov") {
          const profArg = args.find(a => a.startsWith("--instr-profile=")) || "";
          if (profArg.includes("t-0.profdata")) {
            return {
              status: 0,
              stdout: JSON.stringify({
                data: [{ files: [{ filename: join(fakeRoot, "crates/demo/src/lib.rs"), segments: [[1, 1, 1, true, true, false]] }] }],
              }),
              stderr: "",
            };
          }
          return { status: 0, stdout: "{corrupted-json", stderr: "" };
        }
        return { status: 1, stdout: "", stderr: "" };
      },
    });
    assert.equal(mixedExportFail.exitCode, EXIT_OK);
    assert.equal(mixedExportFail.summary.verifiedTests, 1);
    assert.equal(mixedExportFail.summary.unmeasuredTests, 1);
    assert.equal(mixedExportFail.tests["rust::demo::t_bad_json"].attributionState, "UNMEASURED");
    assert.equal(mixedExportFail.zeroReachableCovTests.length, 0, "JSON 解析失败的用例绝不可误报为 0 覆盖");
  } finally {
    rmSync(fakeRoot, { recursive: true, force: true });
  }
});

test("A2-P2-#11：cov-python.py 归一化 Windows 盘符大小写（E:\\ vs e:\\）不漏匹配生产覆盖行", () => {
  const tempRoot = mkdtempSync(join(tmpdir(), "elves-py-normcase-"));
  try {
    writeTree(tempRoot, {
      "crates/elves-harness/src/DemoMod.py": "def add(a, b):\n    return a + b\n",
      "scripts/demo.test.py": [
        "import os, unittest",
        "PROD = os.path.abspath(os.path.join(os.path.dirname(__file__), '..', 'crates', 'elves-harness', 'src', 'DemoMod.py'))",
        "if len(PROD) >= 2 and PROD[1] == ':':",
        "    PROD = (PROD[0].lower() if PROD[0].isupper() else PROD[0].upper()) + PROD[1:]",
        "ns = {}",
        "with open(PROD, 'r', encoding='utf-8') as f:",
        "    exec(compile(f.read(), PROD, 'exec'), ns)",
        "class DemoCase(unittest.TestCase):",
        "    def test_add(self):",
        "        self.assertEqual(ns['add'](2, 3), 5)",
      ].join("\n"),
    });
    let rootArg = tempRoot;
    if (process.platform === "win32" && /^[A-Za-z]:/.test(rootArg)) {
      rootArg = `${rootArg[0].toUpperCase()}${rootArg.slice(1)}`;
    }
    const res = runHiddenCommand(
      "python",
      [join(REPO_ROOT, "scripts/test-audit/cov-python.py"), rootArg, join(tempRoot, "scripts/demo.test.py"), "crates/elves-harness/src/"],
      { cwd: REPO_ROOT },
    );
    assert.equal(res.status, EXIT_OK, `cov-python.py 应归因成功，实际 stderr=${res.stderr}, stdout=${res.stdout}`);
    const parsed = JSON.parse(res.stdout);
    assert.equal(parsed.summary.verifiedTests, 1);
    assert.equal(parsed.summary.zeroReachableCovCount, 0);
    const entry = Object.values(parsed.tests)[0];
    assert.ok(
      entry.reachableProdLines.some(loc => loc.startsWith("crates/elves-harness/src/DemoMod.py:")),
      `盘符大小写不一致时仍应准确归因并保留原大小写文件名，实得：${JSON.stringify(entry.reachableProdLines)}`,
    );
  } finally {
    rmSync(tempRoot, { recursive: true, force: true });
  }
});

test("A2-P2-#10：aging-rank 尊重 .git-blame-ignore-revs，且无 JUnit 报告时记 ciHistoryAvailable=false 并加 0 分", () => {
  // 1) .git-blame-ignore-revs 解析与提交过滤
  const repoRevs = loadGitIgnoreRevs(REPO_ROOT);
  assert.ok(repoRevs.size >= 2, "应读取仓内 .git-blame-ignore-revs 格式化提交列表");
  const fakeGitOut = [
    "55d9062e15f541dc703e7d3e4de708be1503a55c 1800000000",
    "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa 1700000000",
    "5470ff39413ce627633967108d1001ca41faa66b 1650000000",
    "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb 1600000000",
  ].join("\n");
  const hist = parseGitLogTimestamps(fakeGitOut, repoRevs);
  assert.equal(hist.commits, 2, "格式化提交必须被排除在真实修改计数之外");
  assert.equal(hist.ignoredCommits, 2);
  assert.equal(hist.lastTs, 1700000000, "最近有效修改时间必须跳过 .git-blame-ignore-revs 中的格式化提交");
  assert.equal(hist.firstTs, 1600000000);

  // 2) 无 JUnit 文件时不盲加 ZeroFail90d (+10)；提供 JUnit 后再计入 +10
  const tempRoot = mkdtempSync(join(tmpdir(), "elves-aging-ci-probe-"));
  try {
    writeTree(tempRoot, {
      "package.json": '{"name":"aging-probe","type":"module"}',
      "Cargo.toml": '[workspace]\nmembers = []\n[workspace.package]\nversion = "0.2.2"\n',
      "apps/elves-workspace/src/islands/entry.ts": "export const live = 1;\n",
      "scripts/sample.test.mjs": 'import test from "node:test"; import assert from "node:assert/strict"; test("ok", () => { assert.equal(1, 1); });\n',
    });
    const noJunit = buildAgingPriorityQueue(tempRoot, { skipAstGrep: true, skipGit: true, nowSec: 1_800_000_000 });
    assert.equal(noJunit.summary.ciHistoryAvailable, false);
    assert.match(noJunit.summary.ciHistoryNote, /ciHistoryAvailable=false/);
    const itemNoJunit = noJunit.all.find(x => x.file === "scripts/sample.test.mjs");
    assert.equal(itemNoJunit.ciHistoryAvailable, false);
    assert.equal(itemNoJunit.zeroFailScore, 0, "无 JUnit 报告时不得盲目给 ZeroFail90d 加 10 分");

    const junitFile = join(tempRoot, "temp/ci-frontend-junit.xml");
    writeTree(tempRoot, {
      "temp/ci-frontend-junit.xml": '<testsuite><testcase file="scripts/sample.test.mjs" time="0.01"/></testsuite>',
    });
    const withJunit = buildAgingPriorityQueue(tempRoot, { skipAstGrep: true, skipGit: true, nowSec: 1_800_000_000, junitPath: junitFile });
    assert.equal(withJunit.summary.ciHistoryAvailable, true);
    const itemWithJunit = withJunit.all.find(x => x.file === "scripts/sample.test.mjs");
    assert.equal(itemWithJunit.ciHistoryAvailable, true);
    assert.equal(itemWithJunit.zeroFailScore, 10);
    assert.ok(itemWithJunit.priorityScore >= itemNoJunit.priorityScore + 10, "有 0 失败 JUnit 遥测后才应增加 ZeroFail90d (+10)");
  } finally {
    rmSync(tempRoot, { recursive: true, force: true });
  }
});

test("A2-P2-#9 & #11：arch-ratchets-r14 同步拦截 orWhenRemoved 残留生产/夹具，reconcile 核验实际存在的 macos/android 工作流", () => {
  // 1) arch-ratchets-r14：orWhenRemoved 触发后即使 coupledTests/coupledGates 已清空，残留 productionTargets 与 coupledFixtures 仍须拦截
  const r14Temp = mkdtempSync(join(tmpdir(), "elves-r14-coupled-"));
  try {
    writeTree(r14Temp, {
      "Cargo.toml": '[workspace.package]\nversion = "0.2.2"\n',
      "apps/elves-workspace/src/legacy_compat.ts": "export const legacy = true;\n",
      "scripts/fixtures/legacy_snap.json": "{}\n",
      "scripts/test-lifecycle-registry.json": JSON.stringify({
        schemaVersion: 1,
        entries: [
          {
            id: "RETIRE-PROD-AND-FIXTURE",
            retireTrigger: { version: "0.9.0", orWhenRemoved: ["apps/removed-old-entry.ts"] },
            productionTargets: ["apps/elves-workspace/src/legacy_compat.ts"],
            coupledTests: [],
            coupledFixtures: ["scripts/fixtures/legacy_snap.json"],
            coupledGates: [],
          },
        ],
      }),
    });
    const r14 = collectRetirementDeadlines(r14Temp, { today: "2026-12-29", rustProductionFiles: [] });
    assert.equal(r14.count, 1, "orWhenRemoved 触发后残留 productionTargets / coupledFixtures 必须触发 R14 违规");
    assert.match(r14.violations[0].reason, /legacy_compat\.ts/);
    assert.match(r14.violations[0].reason, /legacy_snap\.json/);
  } finally {
    rmSync(r14Temp, { recursive: true, force: true });
  }

  // 2) reconcile.mjs：真实仓库同步核验 macos-build.yml（20 条 cargo test）与 android-jvm-tests.yml
  const liveReconcile = reconcileEntries(REPO_ROOT);
  assert.equal(liveReconcile.exitCode, EXIT_OK);
  assert.equal(liveReconcile.summary.macosWorkflowChecked, true);
  assert.ok(
    liveReconcile.summary.macosCargoTestCommands >= 15,
    `macos-build.yml 应核验全部定向 cargo test，实得 ${liveReconcile.summary.macosCargoTestCommands}`,
  );
  assert.equal(liveReconcile.summary.androidWorkflowChecked, true);
  assert.deepEqual(liveReconcile.findings.danglingMacosWorkflowTests, []);
  assert.deepEqual(liveReconcile.findings.androidWorkflowDrift, []);

  // 3) 破坏性自检：当 macos-build.yml / android-jvm-tests.yml 存在且指向幽灵目标或漏接 :app:runJvmTests 时必报 EXIT_FINDINGS (1)
  const wfTemp = mkdtempSync(join(tmpdir(), "elves-reconcile-wf-"));
  try {
    writeTree(wfTemp, {
      "Cargo.toml": '[workspace]\nmembers = ["crates/elves-core"]\n',
      "crates/elves-core/Cargo.toml": '[package]\nname = "elves-core"\nversion = "0.1.0"\n',
      "crates/elves-core/src/lib.rs": "pub mod ok_mod;\n",
      "crates/elves-core/src/ok_mod.rs": "#[cfg(test)] mod tests {}\n",
      "scripts/test-manifest.json": JSON.stringify({
        schemaVersion: 1,
        frontendCiTests: ["scripts/ok.test.mjs"],
        quarantinedOrphans: [],
        pythonCiTests: [],
        androidJvmTests: ["apps/elves-android/app/src/test/java/DemoTest.java"],
        rustKnownReasonlessIgnores: [],
      }),
      "scripts/ok.test.mjs": 'import test from "node:test"; test("ok", () => {});\n',
      "apps/elves-android/app/src/test/java/DemoTest.java": "class DemoTest {}\n",
      "apps/elves-android/app/build.gradle": 'def jvmSuites = ["DemoTest"]\ntasks.register("runJvmTests") {}\n',
      ".github/workflows/main-tests.yml": "run: node --test scripts/ok.test.mjs\n",
      ".github/workflows/pr-build.yml": "run: node --test scripts/ok.test.mjs\n",
      ".github/workflows/macos-build.yml": [
        "run: |",
        "  cargo test --locked -p elves-core --lib ok_mod::tests",
        "  cargo test --locked -p elves-core --test ghost_deleted_target",
        "  cargo test --locked -p elves-core --lib missing_module::tests",
      ].join("\n"),
      ".github/workflows/android-jvm-tests.yml": "jobs:\n  jvm:\n    steps:\n      - run: echo noop\n",
    });
    const wfBad = reconcileEntries(wfTemp);
    assert.equal(wfBad.exitCode, EXIT_FINDINGS);
    assert.ok(wfBad.findings.danglingMacosWorkflowTests.includes("missing_test_target:elves-core::ghost_deleted_target"));
    assert.ok(wfBad.findings.danglingMacosWorkflowTests.includes("missing_lib_filter:elves-core::missing_module::tests"));
    assert.ok(wfBad.findings.androidWorkflowDrift.some(msg => msg.includes(":app:runJvmTests")));
    assert.ok(wfBad.findings.androidWorkflowDrift.some(msg => msg.includes("main-tests.yml")));
  } finally {
    rmSync(wfTemp, { recursive: true, force: true });
  }
});
