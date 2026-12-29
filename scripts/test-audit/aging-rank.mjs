/**
 * Stage 2B：测试用例老化度评估与优先审计队列排序（Test Case Aging + Priority Queue + KEEP_GUARDRAIL 硬豁免）。
 *
 * 融合五维信号排序（仅用于优先审计排期，绝不凭高龄或零失败直接删除）：
 * 1. IslandSignal：Stage 1 孤岛命中（权重 40）；
 * 2. SmellNorm：Stage 2 静态异味密度（权重 25）；
 * 3. DriftOrFreezeNorm：Git 历史年龄 + 目标生产模块扰动率/冻结天数（权重 20，排除 .git-blame-ignore-revs 格式化提交）；
 * 4. ZeroFail90d：CI JUnit 遥测近 90 天零失败标记（权重 10）；
 * 5. RuntimeNorm：耗时对数归一化（权重 5）。
 * 同时硬执行 guardrail-policy.json：高危不变量守门测试标记 exemptFromAutoPrune = true。
 */

import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { buildAugmentedDependencyGraph } from "./graph-edges.mjs";
import {
  DEFAULT_REPO_ROOT,
  EXIT_FINDINGS,
  EXIT_OK,
  EXIT_UNMEASURED,
  evaluateGuardrailExemption,
  loadGuardrailPolicy,
  normalizePosix,
  runGit,
  walkRepoFiles,
} from "./shared.mjs";
import { scanTestSmells } from "./smells.mjs";

const SMELL_WEIGHTS = Object.freeze({
  EmptyTest: 10,
  ZeroAssertTest: 7,
  RedundantAssertion: 5,
  DuplicateAssert: 3,
  GeneralFixture: 4,
  BrittleInteraction: 6,
});

const GIT_IGNORE_REVS_REL = ".git-blame-ignore-revs";

/**
 * 解析仓内 `.git-blame-ignore-revs` 忽略列表（跳过纯格式化提交，避免重置文件真实老化年龄）。
 */
export function loadGitIgnoreRevs(repoRoot) {
  const ignorePath = join(resolve(repoRoot), GIT_IGNORE_REVS_REL);
  const revs = new Set();
  if (!existsSync(ignorePath)) return revs;
  for (const rawLine of readFileSync(ignorePath, "utf8").split(/\r?\n/)) {
    const cleaned = rawLine.replace(/#.*$/, "").trim().toLowerCase();
    if (/^[0-9a-f]{7,40}$/.test(cleaned)) {
      revs.add(cleaned);
    }
  }
  return revs;
}

function isIgnoredGitCommit(sha, ignoreRevs) {
  if (!sha || !ignoreRevs || ignoreRevs.size === 0) return false;
  const lower = sha.toLowerCase();
  if (ignoreRevs.has(lower)) return true;
  for (const ignored of ignoreRevs) {
    if (lower.startsWith(ignored) || ignored.startsWith(lower)) return true;
  }
  return false;
}

export function parseGitLogTimestamps(stdout, ignoreRevs = new Set()) {
  const timestamps = [];
  let ignoredCommits = 0;
  for (const line of String(stdout || "").split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const parts = trimmed.split(/\s+/);
    let sha = "";
    let tsRaw = parts[0];
    if (parts.length >= 2 && /^[0-9a-f]{7,40}$/i.test(parts[0])) {
      sha = parts[0];
      tsRaw = parts[1];
    }
    const ts = Number(tsRaw);
    if (!Number.isFinite(ts)) continue;
    if (sha && isIgnoredGitCommit(sha, ignoreRevs)) {
      ignoredCommits += 1;
      continue;
    }
    timestamps.push(ts);
  }
  if (timestamps.length === 0) return { commits: 0, lastTs: 0, firstTs: 0, ignoredCommits };
  return { commits: timestamps.length, lastTs: timestamps[0], firstTs: timestamps[timestamps.length - 1], ignoredCommits };
}

function readGitFileHistory(repoRoot, relPath, ignoreRevs = new Set()) {
  const res = runGit(repoRoot, ["log", "--follow", "--format=%H %ct", "--", relPath]);
  if (res.status !== 0) return { commits: 0, lastTs: 0, firstTs: 0, ignoredCommits: 0 };
  return parseGitLogTimestamps(res.stdout, ignoreRevs);
}

/**
 * 解析 Node --test-reporter=junit 产出的轻量 XML（零外部 XML 解析依赖），提取单文件/用例耗时与失败计数。
 */
export function parseJunitTelemetry(xmlText) {
  const byFile = new Map();
  const src = String(xmlText || "");
  for (const m of src.matchAll(/<testcase\b([^>]*)(?:\/>|>([\s\S]*?)<\/testcase>)/g)) {
    const attrs = m[1] || "";
    const body = m[2] || "";
    const fileMatch = /\bfile="([^"]+)"/.exec(attrs) || /\bclassname="([^"]+)"/.exec(attrs);
    const timeMatch = /\btime="([0-9.]+)"/.exec(attrs);
    const rawFile = fileMatch ? normalizePosix(fileMatch[1]) : "";
    const key = rawFile.includes("scripts/") ? rawFile.slice(rawFile.indexOf("scripts/")) : rawFile;
    if (!key) continue;
    const entry = byFile.get(key) || { tests: 0, failures: 0, durationMs: 0 };
    entry.tests += 1;
    if (/<failure\b|<error\b/.test(body)) entry.failures += 1;
    if (timeMatch) entry.durationMs += Math.round(Number(timeMatch[1]) * 1000);
    byFile.set(key, entry);
  }
  return byFile;
}

export function buildAgingPriorityQueue(repoRoot = DEFAULT_REPO_ROOT, options = {}) {
  const root = resolve(repoRoot);
  const nowSec = options.nowSec || Math.floor(Date.now() / 1000);
  const policy = loadGuardrailPolicy(root);

  const graph = options.graph || buildAugmentedDependencyGraph(root);
  if (graph.exitCode === EXIT_UNMEASURED) return graph;
  const smellReport = options.smellReport || scanTestSmells(root, { skipAstGrep: options.skipAstGrep });
  if (smellReport.exitCode === EXIT_UNMEASURED) return smellReport;

  let telemetryMap = new Map();
  const junitPath = options.junitPath || join(root, "temp/ci-frontend-junit.xml");
  if (existsSync(junitPath)) {
    telemetryMap = parseJunitTelemetry(readFileSync(junitPath, "utf8"));
  }
  const ciHistoryAvailable = telemetryMap.size > 0;
  const ignoreRevs = loadGitIgnoreRevs(root);

  // 收集各测试文件在孤岛包中的角色
  const islandRoleByTest = new Map();
  for (const island of graph.islands || []) {
    for (const tf of island.pureIslandTests || []) islandRoleByTest.set(tf, { role: "PURE_ISLAND_TEST", islandId: island.id });
    for (const tf of island.mixedTestsToSplit || []) {
      if (!islandRoleByTest.has(tf)) islandRoleByTest.set(tf, { role: "MIXED_ISLAND_TEST", islandId: island.id });
    }
  }

  const allTests = [
    ...walkRepoFiles(root, rel => rel.startsWith("scripts/") && /\.test\.(?:mjs|py)$/.test(rel)),
    ...walkRepoFiles(
      root,
      rel => (rel.startsWith("crates/") || rel.startsWith("apps/")) && (rel.includes("/tests/") || rel.endsWith("/tests.rs") || rel.endsWith("_tests.rs")),
    ),
  ];

  const queue = [];
  for (const rel of allTests) {
    const abs = join(root, rel);
    const sourceText = readFileSync(abs, "utf8");
    const islandInfo = islandRoleByTest.get(rel) || null;
    const isProdReachable = islandInfo?.role !== "PURE_ISLAND_TEST";
    const guardrail = evaluateGuardrailExemption(policy, { file: rel, sourceText, isProdReachable });

    const fileSmells = smellReport.byFile?.[rel] || [];
    const smellRaw = fileSmells.reduce((sum, s) => sum + (SMELL_WEIGHTS[s.kind] || 2), 0);
    const smellNorm = Math.min(1, smellRaw / 25);

    const hist = options.skipGit
      ? { commits: 1, lastTs: nowSec - 30 * 86400, firstTs: nowSec - 60 * 86400, ignoredCommits: 0 }
      : readGitFileHistory(root, rel, ignoreRevs);
    const ageDays = hist.lastTs > 0 ? Math.max(0, Math.round((nowSec - hist.lastTs) / 86400)) : 0;
    const ageNorm = Math.min(1, ageDays / 90);

    const ciInfo = telemetryMap.get(rel) || null;
    const itemCiHistoryAvailable = Boolean(ciInfo);
    // 无 JUnit 历史报告时不盲目给全仓加满 ZeroFail90d (+10)，仅在实测有 CI 遥测且 failures === 0 时计分。
    const zeroFailScore = ciInfo && ciInfo.failures === 0 ? 10 : 0;
    const durationMs = ciInfo?.durationMs || 0;
    const runtimeNorm = Math.min(1, Math.log2(1 + durationMs) / 14);

    const islandScore = islandInfo?.role === "PURE_ISLAND_TEST" ? 40 : islandInfo?.role === "MIXED_ISLAND_TEST" ? 28 : 0;
    const priorityScore = Number((islandScore + 25 * smellNorm + 20 * ageNorm + zeroFailScore + 5 * runtimeNorm).toFixed(2));

    let bucket = "NORMAL_KEEP";
    if (guardrail.exempt) {
      bucket = fileSmells.some(s => s.kind === "BrittleInteraction") ? "GUARDRAIL_REWRITE_BRITTLE" : "KEEP_GUARDRAIL";
    } else if (islandInfo) {
      bucket = islandInfo.role === "PURE_ISLAND_TEST" ? "SAFE_DELETE_ISLAND_CANDIDATE" : "SPLIT_MIXED_ISLAND_CANDIDATE";
    } else if (fileSmells.some(s => s.kind === "BrittleInteraction")) {
      bucket = "REWRITE_BRITTLE_CANDIDATE";
    } else if (priorityScore >= 30 || fileSmells.length > 0) {
      bucket = "MUTATION_AUDIT_CANDIDATE";
    }

    queue.push({
      file: rel,
      priorityScore,
      bucket,
      exemptFromAutoPrune: guardrail.exempt,
      guardrailReasons: guardrail.reasons,
      islandId: islandInfo?.islandId || null,
      islandRole: islandInfo?.role || null,
      smellCount: fileSmells.length,
      smellKinds: [...new Set(fileSmells.map(s => s.kind))],
      ageDays,
      gitCommits: hist.commits,
      gitIgnoredCommits: hist.ignoredCommits || 0,
      ciHistoryAvailable: itemCiHistoryAvailable,
      ciTelemetryAvailable: itemCiHistoryAvailable,
      zeroFailScore,
      ciFailures: ciInfo?.failures ?? null,
      ciDurationMs: durationMs,
    });
  }

  queue.sort((a, b) => Number(a.exemptFromAutoPrune) - Number(b.exemptFromAutoPrune) || b.priorityScore - a.priorityScore || (a.file < b.file ? -1 : 1));
  const auditCandidates = queue.filter(item => !item.exemptFromAutoPrune && item.bucket !== "NORMAL_KEEP");

  return {
    exitCode: auditCandidates.length > 0 ? EXIT_FINDINGS : EXIT_OK,
    summary: {
      totalTestFiles: queue.length,
      guardrailExemptCount: queue.filter(q => q.exemptFromAutoPrune).length,
      auditCandidateCount: auditCandidates.length,
      ciHistoryAvailable,
      ciTelemetryLoadedFiles: telemetryMap.size,
      gitIgnoreRevsCount: ignoreRevs.size,
      ciHistoryNote: ciHistoryAvailable
        ? `已加载 ${telemetryMap.size} 个测试文件的 CI JUnit 遥测`
        : "未检测到 CI JUnit 报告，ZeroFail90d 按 0 分计（ciHistoryAvailable=false）",
    },
    topCandidates: auditCandidates.slice(0, options.top || 25),
    guardrailProtected: queue.filter(q => q.exemptFromAutoPrune),
    all: queue,
  };
}

if (import.meta.url === `file://${process.argv[1]?.replaceAll("\\", "/")}` || process.argv[1]?.endsWith("aging-rank.mjs")) {
  const args = process.argv.slice(2);
  const rootIdx = args.indexOf("--root");
  const root = rootIdx >= 0 ? args[rootIdx + 1] : DEFAULT_REPO_ROOT;
  const asJson = args.includes("--json");
  const result = buildAgingPriorityQueue(root);
  if (asJson) {
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  } else if (result.exitCode === EXIT_UNMEASURED) {
    process.stderr.write(`[UNMEASURED] ${result.error}\n`);
  } else {
    const s = result.summary;
    process.stdout.write(
      `Elves 测试老化与优先审计队列：总计=${s.totalTestFiles} | 高危护栏豁免=${s.guardrailExemptCount} | 待审计候选=${s.auditCandidateCount} | CI历史=${s.ciHistoryAvailable ? `可用(${s.ciTelemetryLoadedFiles}文件)` : "不可用(ZeroFail90d=+0)"}\n`,
    );
    for (const item of result.topCandidates.slice(0, 12)) {
      process.stdout.write(
        `  [${item.priorityScore.toFixed(1)}] ${item.bucket} :: ${item.file} (age=${item.ageDays}d, smells=${item.smellCount}, island=${item.islandId || "-"})\n`,
      );
    }
  }
  process.exit(result.exitCode);
}
