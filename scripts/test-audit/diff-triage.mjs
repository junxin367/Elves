/**
 * Stage 4A：架构重构 Diff 驱动的静默陈旧测试主动语义复核（Test-Stale vs Brittle Triage）。
 *
 * 针对重大重构（如 React 19 迁移、Vanilla 清退、跨 WSL 进程重构），按 git diff <base>..HEAD（或传入变更清单）
 * 反向检索受影响的存量全绿测试，按四象限输出结构化评审分诊单：
 * - Q1 TEST_STALE：目标已不可达孤岛或一次性历史基线比对，应删除；
 * - Q2 BRITTLE_REWRITE：目标生产活跃但测试依赖 new Function / 重度内联 Mock / 私有内部实现，应改写为公开 API 状态断言；
 * - Q3 ORPHAN_WIRE：重构期新增有效测试但漏接 CI，应补接进 test-manifest.json；
 * - Q4 VALID_GUARDRAIL：覆盖活跃生产、无脆弱切片、属高危护栏，保持不变。
 */

import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { buildAugmentedDependencyGraph } from "./graph-edges.mjs";
import { reconcileEntries } from "./reconcile.mjs";
import {
  DEFAULT_REPO_ROOT,
  EXIT_FINDINGS,
  EXIT_OK,
  EXIT_UNMEASURED,
  compareAscii,
  evaluateGuardrailExemption,
  loadGuardrailPolicy,
  normalizePosix,
  runGit,
  walkRepoFiles,
} from "./shared.mjs";
import { scanTestSmells } from "./smells.mjs";

function parseGitDiffFiles(repoRoot, baseRef, headRef = "HEAD") {
  const res = runGit(repoRoot, ["diff", "--name-status", `${baseRef}..${headRef}`]);
  if (res.status !== 0) {
    return { ok: false, error: `git diff ${baseRef}..${headRef} 失败：${res.stderr || ""}` };
  }
  const deleted = [];
  const modified = [];
  const added = [];
  for (const line of String(res.stdout || "").split(/\r?\n/)) {
    if (!line.trim()) continue;
    const parts = line.split("\t");
    const status = parts[0] || "";
    const file = normalizePosix(parts[parts.length - 1] || "");
    if (status.startsWith("D")) deleted.push(file);
    else if (status.startsWith("A")) added.push(file);
    else modified.push(file);
  }
  return { ok: true, deleted, modified, added };
}

export function runDiffSemanticTriage(repoRoot = DEFAULT_REPO_ROOT, options = {}) {
  const root = resolve(repoRoot);
  const baseRef = options.baseRef || "HEAD~10";
  const headRef = options.headRef || "HEAD";

  let diffInfo;
  if (options.changedFiles) {
    diffInfo = {
      ok: true,
      deleted: (options.changedFiles.deleted || []).map(normalizePosix),
      modified: (options.changedFiles.modified || []).map(normalizePosix),
      added: (options.changedFiles.added || []).map(normalizePosix),
    };
  } else {
    diffInfo = parseGitDiffFiles(root, baseRef, headRef);
    if (!diffInfo.ok) {
      return { exitCode: EXIT_UNMEASURED, error: diffInfo.error };
    }
  }

  const graph = options.graph || buildAugmentedDependencyGraph(root);
  if (graph.exitCode === EXIT_UNMEASURED) return graph;
  const reconcile = options.reconcile || reconcileEntries(root);
  const smells = options.smells || scanTestSmells(root, { skipAstGrep: true });
  const policy = loadGuardrailPolicy(root);

  const orphanSet = new Set([...(reconcile.findings?.unregisteredJsOrphans || []), ...(reconcile.findings?.unregisteredPyOrphans || [])]);
  const islandPureTests = new Set((graph.islands || []).flatMap(isl => isl.pureIslandTests || []));
  const islandMixedTests = new Set((graph.islands || []).flatMap(isl => isl.mixedTestsToSplit || []));
  const deletedBaseNames = new Set(diffInfo.deleted.map(f => f.split("/").pop()));
  const changedAll = new Set([...diffInfo.deleted, ...diffInfo.modified, ...diffInfo.added]);

  const testFiles = walkRepoFiles(root, rel => rel.startsWith("scripts/") && /\.test\.(?:mjs|py)$/.test(rel));
  const quadrants = {
    Q1_TEST_STALE: [],
    Q2_BRITTLE_REWRITE: [],
    Q3_ORPHAN_WIRE: [],
    Q4_VALID_GUARDRAIL: [],
  };

  for (const tf of testFiles) {
    const abs = join(root, tf);
    if (!existsSync(abs)) continue;
    const src = readFileSync(abs, "utf8");
    const fileSmells = smells.byFile?.[tf] || [];
    const hasBrittle = fileSmells.some(s => s.kind === "BrittleInteraction");
    const hasBaselineRef = /temp\/baseline-|baseline-6072e9be6/.test(src);
    const refsDeleted = [...deletedBaseNames].filter(base => base && base !== "index.ts" && base !== "mod.rs" && src.includes(base));
    const touchedByDiff = changedAll.has(tf) || [...changedAll].some(f => !f.includes(".test.") && src.includes(f.split("/").slice(-2).join("/")));

    // 仅分诊受 diff 影响或命中孤岛/孤儿/迁移基线信号的测试
    if (!touchedByDiff && !islandPureTests.has(tf) && !islandMixedTests.has(tf) && !orphanSet.has(tf) && !hasBaselineRef && refsDeleted.length === 0) {
      continue;
    }

    const guardrail = evaluateGuardrailExemption(policy, {
      file: tf,
      sourceText: src,
      isProdReachable: !islandPureTests.has(tf),
    });

    const record = {
      file: tf,
      refsDeleted,
      hasBaselineRef,
      islandRole: islandPureTests.has(tf) ? "PURE_ISLAND" : islandMixedTests.has(tf) ? "MIXED_ISLAND" : null,
      smellKinds: [...new Set(fileSmells.map(s => s.kind))].sort(compareAscii),
      guardrailReasons: guardrail.reasons,
    };

    if (orphanSet.has(tf)) {
      quadrants.Q3_ORPHAN_WIRE.push({ ...record, action: "审计运行通过后补接进 scripts/test-manifest.json 与 CI" });
    } else if (islandPureTests.has(tf) || islandMixedTests.has(tf) || hasBaselineRef || refsDeleted.length > 0) {
      quadrants.Q1_TEST_STALE.push({
        ...record,
        action: islandPureTests.has(tf) ? "随死生产孤岛整包删除" : "剥离陈旧孤岛/旧基线比对分支，保留活跃断言",
      });
    } else if (hasBrittle) {
      quadrants.Q2_BRITTLE_REWRITE.push({
        ...record,
        action: "保留行为场景，改写为公开 API / Store / 原生 ESM 状态断言（禁止直接删除）",
      });
    } else {
      quadrants.Q4_VALID_GUARDRAIL.push({
        ...record,
        action: "有效回归护栏，保持不变",
      });
    }
  }

  const actionableCount = quadrants.Q1_TEST_STALE.length + quadrants.Q2_BRITTLE_REWRITE.length + quadrants.Q3_ORPHAN_WIRE.length;
  return {
    exitCode: actionableCount > 0 ? EXIT_FINDINGS : EXIT_OK,
    diffRange: `${baseRef}..${headRef}`,
    summary: {
      changedFiles: changedAll.size,
      deletedFiles: diffInfo.deleted.length,
      Q1_TEST_STALE: quadrants.Q1_TEST_STALE.length,
      Q2_BRITTLE_REWRITE: quadrants.Q2_BRITTLE_REWRITE.length,
      Q3_ORPHAN_WIRE: quadrants.Q3_ORPHAN_WIRE.length,
      Q4_VALID_GUARDRAIL: quadrants.Q4_VALID_GUARDRAIL.length,
    },
    quadrants,
  };
}

if (import.meta.url === `file://${process.argv[1]?.replaceAll("\\", "/")}` || process.argv[1]?.endsWith("diff-triage.mjs")) {
  const args = process.argv.slice(2);
  const get = flag => {
    const idx = args.indexOf(flag);
    return idx >= 0 ? args[idx + 1] : null;
  };
  const root = get("--root") || DEFAULT_REPO_ROOT;
  const baseRef = get("--base") || "HEAD~10";
  const headRef = get("--head") || "HEAD";
  const asJson = args.includes("--json");
  const result = runDiffSemanticTriage(root, { baseRef, headRef });
  if (asJson) {
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  } else if (result.exitCode === EXIT_UNMEASURED) {
    process.stderr.write(`[UNMEASURED] ${result.error}\n`);
  } else {
    const s = result.summary;
    process.stdout.write(
      `Diff 静默陈旧分诊（${result.diffRange}）：Q1陈旧=${s.Q1_TEST_STALE} | Q2脆弱改写=${s.Q2_BRITTLE_REWRITE} | Q3孤儿补接=${s.Q3_ORPHAN_WIRE} | Q4有效护栏=${s.Q4_VALID_GUARDRAIL}\n`,
    );
  }
  process.exit(result.exitCode);
}
