/**
 * Stage 3A（Node/JS/TS）：逐用例动态覆盖上下文采集调度器。
 *
 * 为每个候选 .test.mjs 启动单文件串行（--test-concurrency=1）隔离进程（跨文件可并发），
 * 关联 Stage 1 生产可达集 R_prod 区分 reachableProdLines 与 deadIslandLines，计算 exclusiveReachableLines，
 * 并严格区分 3 态：VERIFIED（0/1）vs UNATTRIBUTED_HARNESS（退出码 2）。
 */

import { existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { buildAugmentedDependencyGraph } from "./graph-edges.mjs";
import { DEFAULT_REPO_ROOT, EXIT_FINDINGS, EXIT_OK, EXIT_UNMEASURED, getHeadCommit, normalizePosix, runHiddenCommand } from "./shared.mjs";

const PRELOAD_PATH = resolve(import.meta.dirname, "cov-node-preload.mjs");

export function collectNodeDynamicContexts(repoRoot = DEFAULT_REPO_ROOT, testFiles = [], options = {}) {
  const root = resolve(repoRoot);
  if (!Array.isArray(testFiles) || testFiles.length === 0) {
    return { exitCode: EXIT_UNMEASURED, error: "未提供待采集动态覆盖的 JS 测试文件列表" };
  }

  const graph = options.graph || buildAugmentedDependencyGraph(root);
  if (graph.exitCode === EXIT_UNMEASURED) return graph;
  const deadProdSet = new Set((graph.islands || []).flatMap(isl => isl.deadProdFiles || []));

  const scratchDir = join(tmpdir(), `elves-node-cov-${process.pid}-${Date.now()}`);
  mkdirSync(scratchDir, { recursive: true });
  const tests = {};
  let unattributedCount = 0;

  try {
    for (let idx = 0; idx < testFiles.length; idx++) {
      const rel = normalizePosix(testFiles[idx]);
      const abs = join(root, rel);
      if (!existsSync(abs)) {
        return { exitCode: EXIT_UNMEASURED, error: `测试文件不存在：${rel}` };
      }
      const outPath = join(scratchDir, `cov-${idx}.json`);
      const nodeArgs = ["--import", pathToFileURL(PRELOAD_PATH).href, "--test", "--test-concurrency=1"];
      if (options.testNamePattern) {
        nodeArgs.push(`--test-name-pattern=${options.testNamePattern}`);
      }
      nodeArgs.push(rel);

      const childEnv = {
        ...process.env,
        ELVES_COV_ROOT: root,
        ELVES_COV_OUT: outPath,
        ELVES_COV_TEST_FILE: rel,
      };
      // 防止在父级 node --test 进程内嵌套调用时被 NODE_TEST_CONTEXT 劫持子进程钩子生命周期
      delete childEnv.NODE_TEST_CONTEXT;
      const res = runHiddenCommand(process.execPath, nodeArgs, {
        cwd: root,
        env: childEnv,
        timeout: options.timeoutMs || 180_000,
      });

      if (!existsSync(outPath)) {
        return {
          exitCode: EXIT_UNMEASURED,
          error: `未能从 ${rel} 采集到 V8 覆盖数据（exit=${res.status}）：${String(res.stderr || res.stdout || "").slice(0, 300)}`,
        };
      }
      const payload = JSON.parse(readFileSync(outPath, "utf8"));
      for (const rec of payload.records || []) {
        const reachableProdLines = [];
        const deadIslandLines = [];
        for (const loc of rec.prodLines || []) {
          const filePart = loc.slice(0, loc.lastIndexOf(":"));
          if (deadProdSet.has(filePart)) deadIslandLines.push(loc);
          else reachableProdLines.push(loc);
        }
        const toolingProdLines = rec.toolingLines || [];
        let attributionState = "VERIFIED";
        if (reachableProdLines.length === 0 && deadIslandLines.length === 0 && toolingProdLines.length === 0 && rec.anonScripts > 0) {
          attributionState = "UNATTRIBUTED_HARNESS";
          unattributedCount += 1;
        }
        tests[rec.testId] = {
          lang: "js",
          file: rel,
          testName: rec.testName,
          attributionState,
          durationMs: rec.durationMs,
          anonScripts: rec.anonScripts,
          reachableProdLines,
          deadIslandLines,
          toolingProdLines,
          exclusiveReachableLines: [],
        };
      }
    }
  } finally {
    rmSync(scratchDir, { recursive: true, force: true });
  }

  // 计算每条可达生产代码行的测试覆盖集合，推导独占覆盖（exclusiveReachableLines）
  const lineToTests = new Map();
  for (const [tid, info] of Object.entries(tests)) {
    for (const loc of info.reachableProdLines) {
      if (!lineToTests.has(loc)) lineToTests.set(loc, []);
      lineToTests.get(loc).push(tid);
    }
  }

  const zeroReachableCovTests = [];
  const zeroExclusiveCovTests = [];
  for (const [tid, info] of Object.entries(tests)) {
    const excl = info.reachableProdLines.filter(loc => (lineToTests.get(loc)?.length || 0) === 1);
    info.exclusiveReachableLines = excl;
    if (info.attributionState === "VERIFIED" && info.reachableProdLines.length === 0 && info.toolingProdLines.length === 0) {
      zeroReachableCovTests.push(tid);
    } else if (info.attributionState === "VERIFIED" && info.reachableProdLines.length > 0 && excl.length === 0) {
      zeroExclusiveCovTests.push(tid);
    }
  }

  const totalTests = Object.keys(tests).length;
  const exitCode =
    totalTests === 0 || unattributedCount === totalTests
      ? EXIT_UNMEASURED
      : zeroReachableCovTests.length > 0 || zeroExclusiveCovTests.length > 0
        ? EXIT_FINDINGS
        : EXIT_OK;

  return {
    schemaVersion: 1,
    exitCode,
    baselineCommit: getHeadCommit(root),
    summary: {
      totalTests,
      verifiedTests: totalTests - unattributedCount,
      unattributedTests: unattributedCount,
      uniqueReachableProdLines: lineToTests.size,
      zeroReachableCovCount: zeroReachableCovTests.length,
      zeroExclusiveCovCount: zeroExclusiveCovTests.length,
    },
    zeroReachableCovTests,
    zeroExclusiveCovTests,
    tests,
  };
}

if (import.meta.url === `file://${process.argv[1]?.replaceAll("\\", "/")}` || process.argv[1]?.endsWith("cov-node.mjs")) {
  const args = process.argv.slice(2);
  const rootIdx = args.indexOf("--root");
  const root = rootIdx >= 0 ? args[rootIdx + 1] : DEFAULT_REPO_ROOT;
  const patternIdx = args.indexOf("--pattern");
  const testNamePattern = patternIdx >= 0 ? args[patternIdx + 1] : null;
  const asJson = args.includes("--json");
  const files = args.filter((a, i) => !a.startsWith("--") && i !== rootIdx + 1 && i !== patternIdx + 1);
  const result = collectNodeDynamicContexts(root, files, { testNamePattern });
  if (asJson) {
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  } else if (result.exitCode === EXIT_UNMEASURED) {
    process.stderr.write(`[UNMEASURED] ${result.error || "覆盖探针全部未归因"}\n`);
  } else {
    const s = result.summary;
    process.stdout.write(
      `Node 逐用例动态覆盖：用例=${s.totalTests}（已归因=${s.verifiedTests}, 盲区=${s.unattributedTests}）| 可达生产行=${s.uniqueReachableProdLines} | 0覆盖=${s.zeroReachableCovCount} | 0独占=${s.zeroExclusiveCovCount}\n`,
    );
  }
  process.exit(result.exitCode);
}
