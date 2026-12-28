#!/usr/bin/env node
/**
 * Elves 多语言废弃与冗余测试识别流水线统一 CLI 入口。
 *
 * 子命令：
 *   reconcile   Stage 1A 入口对账（磁盘 ↔ test-manifest.json ↔ CI ↔ experience:check + Ignored + 锁定符号）
 *   graph       Stage 1B 生产模式增强依赖图与孤岛子图提取（Subgraph GC）
 *   smells      Stage 2A 多语言静态测试异味预筛（ast-grep + oxc-parser + R30）
 *   rank        Stage 2B 测试老化度评估、高危护栏硬豁免与优先审计队列
 *   cov-node    Stage 3A Node/JS/TS 逐用例动态覆盖（V8 Inspector + sourceURL）
 *   cov-rust    Stage 3A Rust 逐用例动态覆盖（cargo-llvm-cov 一次编译 + 独立 .profraw）
 *   mutate-js   Stage 3B JS/TS 隔离副本无早停定向变异 + DMS 测试集缩减
 *   dms-reduce  Stage 3B 消费任意语言无早停变异报告（含 --stryker）执行 DMS + 最小集覆盖缩减
 *   diff-triage Stage 4A 架构重构 Diff 驱动的静默陈旧四象限分诊
 *   deep-clean  Stage 4B 机器可读退役元数据校验与连带深度清理计划
 *   tools       离线审计工具链状态查看与安装（knip / StrykerJS / cargo-mutants）
 *   run         串联执行只读静态全套审计（reconcile + graph + smells + rank + deep-clean）并落盘综合报告
 */

import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { buildAgingPriorityQueue } from "./aging-rank.mjs";
import { getAuditToolsStatus, installOfflineJsAuditTools } from "./audit-tools.mjs";
import { collectNodeDynamicContexts } from "./cov-node.mjs";
import { collectRustDynamicContexts } from "./cov-rust.mjs";
import { buildDeepCleanPlan, evaluateLifecycleRegistry } from "./deep-clean.mjs";
import { runDiffSemanticTriage } from "./diff-triage.mjs";
import { adaptStrykerReport, runDmsTestSuiteReduction } from "./dms-reduce.mjs";
import { buildAugmentedDependencyGraph } from "./graph-edges.mjs";
import { runJsTargetedMutation } from "./js-fault-inject.mjs";
import { reconcileEntries } from "./reconcile.mjs";
import { DEFAULT_REPO_ROOT, EXIT_FINDINGS, EXIT_OK, EXIT_UNMEASURED, getHeadCommit, writeJsonFile } from "./shared.mjs";
import { scanTestSmells } from "./smells.mjs";

function parseFlag(args, flag, fallback = null) {
  const idx = args.indexOf(flag);
  return idx >= 0 && idx + 1 < args.length ? args[idx + 1] : fallback;
}

export function runFullStaticAudit(repoRoot = DEFAULT_REPO_ROOT, options = {}) {
  const root = resolve(repoRoot);
  const reconcile = reconcileEntries(root);
  const graph = buildAugmentedDependencyGraph(root, { runKnip: Boolean(options.runKnip) });
  const smells = scanTestSmells(root, { skipAstGrep: Boolean(options.skipAstGrep) });
  const ranking = buildAgingPriorityQueue(root, { graph, smellReport: smells, skipGit: Boolean(options.skipGit) });
  const lifecycle = evaluateLifecycleRegistry(root);

  const stages = [reconcile, graph, smells, ranking, lifecycle];
  const exitCode = stages.some(s => s.exitCode === EXIT_UNMEASURED)
    ? EXIT_UNMEASURED
    : stages.some(s => s.exitCode === EXIT_FINDINGS)
      ? EXIT_FINDINGS
      : EXIT_OK;

  const report = {
    schemaVersion: 1,
    baselineCommit: getHeadCommit(root),
    exitCode,
    reconcile,
    graph,
    smells,
    ranking,
    lifecycle,
  };
  if (options.outPath) {
    writeJsonFile(resolve(root, options.outPath), report);
  }
  return report;
}

function main() {
  const argv = process.argv.slice(2);
  const cmd = argv[0] || "run";
  const rest = argv.slice(1);
  const root = resolve(parseFlag(rest, "--root", DEFAULT_REPO_ROOT));
  const asJson = rest.includes("--json");
  const outPath = parseFlag(rest, "--out");

  let result;
  switch (cmd) {
    case "reconcile":
      result = reconcileEntries(root);
      break;
    case "graph":
      result = buildAugmentedDependencyGraph(root, { runKnip: rest.includes("--knip") });
      break;
    case "smells":
      result = scanTestSmells(root, { skipAstGrep: rest.includes("--skip-ast-grep") });
      break;
    case "rank":
      result = buildAgingPriorityQueue(root, {
        junitPath: parseFlag(rest, "--junit"),
        skipGit: rest.includes("--skip-git"),
      });
      break;
    case "cov-node": {
      const files = rest.filter((a, i) => !a.startsWith("--") && rest[i - 1] !== "--root" && rest[i - 1] !== "--out" && rest[i - 1] !== "--pattern");
      result = collectNodeDynamicContexts(root, files, { testNamePattern: parseFlag(rest, "--pattern") });
      break;
    }
    case "cov-rust":
      result = collectRustDynamicContexts(root, {
        packageName: parseFlag(rest, "--package"),
        filter: parseFlag(rest, "--filter"),
        limit: parseFlag(rest, "--limit") ? Number(parseFlag(rest, "--limit")) : null,
        targetDir: parseFlag(rest, "--target-dir"),
      });
      break;
    case "mutate-js": {
      const targetProdRel = parseFlag(rest, "--target");
      const maxMutants = Number(parseFlag(rest, "--max-mutants", "25"));
      const files = rest.filter((a, i) => !a.startsWith("--") && !["--root", "--out", "--target", "--max-mutants"].includes(rest[i - 1] || ""));
      const mutReport = runJsTargetedMutation({ repoRoot: root, targetProdRel, testFiles: files, maxMutants });
      result = mutReport.exitCode === EXIT_UNMEASURED ? mutReport : { mutationReport: mutReport, dms: runDmsTestSuiteReduction(mutReport), exitCode: EXIT_OK };
      if (result.dms) result.exitCode = result.dms.exitCode;
      break;
    }
    case "dms-reduce": {
      const inputPath = parseFlag(rest, "--input");
      if (!inputPath || !existsSync(resolve(inputPath))) {
        result = { exitCode: EXIT_UNMEASURED, error: "必须通过 --input 指定有效的变异报告 JSON 文件" };
      } else {
        const raw = JSON.parse(readFileSync(resolve(inputPath), "utf8"));
        result = runDmsTestSuiteReduction(rest.includes("--stryker") ? adaptStrykerReport(raw) : raw);
      }
      break;
    }
    case "diff-triage":
      result = runDiffSemanticTriage(root, {
        baseRef: parseFlag(rest, "--base", "HEAD~10"),
        headRef: parseFlag(rest, "--head", "HEAD"),
      });
      break;
    case "deep-clean": {
      const planId = parseFlag(rest, "--plan") || parseFlag(rest, "--id");
      result = planId ? buildDeepCleanPlan(root, planId) : evaluateLifecycleRegistry(root);
      break;
    }
    case "tools": {
      const action = rest[0] || "status";
      result = action === "install-js" ? installOfflineJsAuditTools(root) : { exitCode: EXIT_OK, ...getAuditToolsStatus(root) };
      break;
    }
    case "run":
      result = runFullStaticAudit(root, {
        runKnip: rest.includes("--knip"),
        skipAstGrep: rest.includes("--skip-ast-grep"),
        skipGit: rest.includes("--skip-git"),
        outPath,
      });
      break;
    default:
      process.stderr.write(`未知子命令：${cmd}\n`);
      process.exit(EXIT_UNMEASURED);
  }

  if (outPath && cmd !== "run") {
    writeJsonFile(resolve(root, outPath), result);
  }
  if (asJson) {
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  } else if (result.exitCode === EXIT_UNMEASURED) {
    process.stderr.write(`[UNMEASURED] ${result.error || "执行未测到"}\n`);
  } else if (cmd === "run") {
    process.stdout.write(
      `Elves 测试审计总览（${result.baselineCommit.slice(0, 9)}）：\n` +
        `  1. 入口对账异常：${result.reconcile.summary?.findingsCount ?? "N/A"}（JS=${result.reconcile.summary?.diskJsTests}, 隔离=${result.reconcile.summary?.quarantinedOrphans}）\n` +
        `  2. 生产不可达孤岛：${result.graph.summary?.unreachableProdFrontend ?? "N/A"} 文件 / ${result.graph.summary?.totalDeadProdFrontendLines ?? 0} 行（${result.graph.summary?.islandBundles ?? 0} 包）\n` +
        `  3. 静态测试异味：${result.smells.summary?.totalSmells ?? "N/A"}（ast-grep 规则单测=${result.smells.summary?.astGrepRuleTestsOk ? "通过" : "失败"}）\n` +
        `  4. 优先审计候选：${result.ranking.summary?.auditCandidateCount ?? "N/A"}（高危护栏豁免=${result.ranking.summary?.guardrailExemptCount ?? 0}）\n` +
        `  5. 退役到期条目：${result.lifecycle.summary?.dueEntries ?? "N/A"} / 违规=${result.lifecycle.summary?.violationCount ?? "N/A"}\n`,
    );
  } else {
    process.stdout.write(`${JSON.stringify(result.summary || result, null, 2)}\n`);
  }
  process.exit(result.exitCode ?? EXIT_OK);
}

if (
  import.meta.url === `file://${process.argv[1]?.replaceAll("\\", "/")}` ||
  process.argv[1]?.endsWith(join("test-audit", "cli.mjs")) ||
  process.argv[1]?.endsWith("test-audit/cli.mjs")
) {
  main();
}
