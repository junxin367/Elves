/**
 * Stage 3B：动态变异涵盖归约（Dynamic Mutant Subsumption, DMS）与测试集缩减（Test-Suite Reduction）引擎。
 *
 * 严格满足四项数学与安全契约：
 * 1. 输入必须来自无早停（disableBail / --no-fail-fast）变异运行，以保证每个变异 m 的击杀集合 K(m) 完整；
 * 2. 对每对 (t, m) 按 Killing / Covering / Not covering 三态分类，单独暴露 Covering 但 0 Killing 的 WEAK_ORACLE 用例；
 * 3. 先将动态等价变异合并，再求偏序极小击杀集得到最小涵盖支配变异集 M_dom；
 * 4. 必先锁定全部 KEEP_GUARDRAIL 测试进 S_min，再求带脆弱度/耗时加权的最小集覆盖，仅当 t 的全部击杀变异均可由 S_min 中见证测试接管（redundancyWitnesses 完整）且破坏性反证通过时，才输出为 SAFE_DELETE_REDUNDANT。
 */

import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { EXIT_FINDINGS, EXIT_OK, EXIT_UNMEASURED, compareAscii, normalizePosix } from "./shared.mjs";

/**
 * 适配 StrykerJS 标准 JSON 报告（disableBail: true 模式）为统一变异矩阵输入。
 */
export function adaptStrykerReport(strykerJson) {
  const mutants = [];
  const testIds = new Set();
  for (const [file, fileEntry] of Object.entries(strykerJson?.files || {})) {
    const normFile = normalizePosix(file);
    for (const m of fileEntry?.mutants || []) {
      const coveredBy = [...new Set((m.coveredBy || []).map(String))].sort(compareAscii);
      const killedBy = [...new Set((m.killedBy || []).map(String))].sort(compareAscii);
      for (const tid of coveredBy) testIds.add(tid);
      for (const tid of killedBy) testIds.add(tid);
      mutants.push({
        id: `${normFile}:${m.id}`,
        file: normFile,
        line: Number(m.location?.start?.line || 0),
        operator: String(m.mutatorName || "unknown"),
        status: String(m.status || (killedBy.length > 0 ? "Killed" : "Survived")),
        coveredBy,
        killedBy,
      });
    }
  }
  const tests = {};
  for (const tid of [...testIds].sort(compareAscii)) {
    tests[tid] = { durationMs: 10, brittleScore: 0, smellScore: 0, exemptFromAutoPrune: false };
  }
  return { schemaVersion: 1, bailDisabled: true, mutants, tests };
}

/**
 * 适配 cargo-mutants outcomes.json + nextest mutants-dms profile（fail-fast=false）产出的逐变异 JUnit 结果。
 */
export function adaptCargoMutantsJunit(outcomesJson, junitByMutantId = {}, coverageByMutantId = {}) {
  const mutants = [];
  const testIds = new Set();
  for (const outcome of outcomesJson?.outcomes || []) {
    const scenario = outcome?.scenario;
    if (!scenario || scenario === "Baseline" || !scenario.Mutant) continue;
    const m = scenario.Mutant;
    const file = normalizePosix(m.file || "");
    const line = Number(m.span?.start?.line || 0);
    const id = String(outcome.id || `${file}:${line}:${m.function?.function_name || "fn"}:${mutants.length}`);
    const junitXml = junitByMutantId[id] || "";
    const killedBy = [];
    for (const match of junitXml.matchAll(/<testcase\b([^>]*)(?:\/>|>([\s\S]*?)<\/testcase>)/g)) {
      const attrs = match[1] || "";
      const body = match[2] || "";
      const cls = /\bclassname="([^"]+)"/.exec(attrs)?.[1] || "";
      const name = /\bname="([^"]+)"/.exec(attrs)?.[1] || "";
      const tid = cls ? `rust::${cls}::${name}` : `rust::${name}`;
      if (!name) continue;
      testIds.add(tid);
      if (/<failure\b|<error\b/.test(body)) killedBy.push(tid);
    }
    const coveredBy = [...new Set([...(coverageByMutantId[id] || []), ...killedBy])].sort(compareAscii);
    for (const tid of coveredBy) testIds.add(tid);
    mutants.push({
      id,
      file,
      line,
      operator: String(m.genre || "cargo-mutant"),
      status: String(outcome.summary || (killedBy.length > 0 ? "CaughtMutant" : "MissedMutant")),
      coveredBy,
      killedBy: [...new Set(killedBy)].sort(compareAscii),
    });
  }
  const tests = {};
  for (const tid of [...testIds].sort(compareAscii)) {
    tests[tid] = { durationMs: 50, brittleScore: 0, smellScore: 0, exemptFromAutoPrune: false };
  }
  return { schemaVersion: 1, bailDisabled: true, mutants, tests };
}

function isStrictSubset(setA, setB) {
  if (setA.size >= setB.size) return false;
  for (const item of setA) {
    if (!setB.has(item)) return false;
  }
  return true;
}

function computeTestWeight(meta) {
  const duration = Math.max(1, Number(meta?.durationMs || 10));
  const brittle = Math.max(0, Number(meta?.brittleScore || 0));
  const smell = Math.max(0, Number(meta?.smellScore || 0));
  return duration * (1 + 2.0 * brittle + 0.5 * smell);
}

/**
 * 求解最小涵盖支配变异集的加权集覆盖：
 * - 当剩余支配变异数 <= 40 且候选测试 <= 32 时执行精确分支定界，确保全局最优；
 * - 更大规模采用 Chvátal 加权贪心 + 1-swap 冗余剔除精炼。
 */
function solveWeightedSetCover(remainingDomIds, candidateTests, testToDomSet, testWeights) {
  if (remainingDomIds.length === 0) return [];
  const uncoveredAll = new Set(remainingDomIds);

  // 先做 Chvátal 加权贪心求初始上界解
  const greedySelected = [];
  const covered = new Set();
  while (covered.size < uncoveredAll.size) {
    let bestTest = null;
    let bestRatio = Infinity;
    for (const tid of candidateTests) {
      if (greedySelected.includes(tid)) continue;
      let gain = 0;
      for (const domId of testToDomSet.get(tid) || []) {
        if (uncoveredAll.has(domId) && !covered.has(domId)) gain += 1;
      }
      if (gain === 0) continue;
      const ratio = (testWeights.get(tid) || 1) / gain;
      if (ratio < bestRatio || (ratio === bestRatio && tid < bestTest)) {
        bestRatio = ratio;
        bestTest = tid;
      }
    }
    if (!bestTest) break;
    greedySelected.push(bestTest);
    for (const domId of testToDomSet.get(bestTest) || []) {
      if (uncoveredAll.has(domId)) covered.add(domId);
    }
  }

  // 剔除贪心解中已被后续选择完全覆盖的冗余项
  const pruneRedundant = picked => {
    const keep = [...picked];
    for (let i = keep.length - 1; i >= 0; i--) {
      const without = keep.filter((_, idx) => idx !== i);
      const cov = new Set();
      for (const tid of without) {
        for (const d of testToDomSet.get(tid) || []) if (uncoveredAll.has(d)) cov.add(d);
      }
      if (cov.size === uncoveredAll.size) keep.splice(i, 1);
    }
    return keep;
  };
  let bestSol = pruneRedundant(greedySelected);
  let bestCost = bestSol.reduce((s, tid) => s + (testWeights.get(tid) || 1), 0);

  // 小规模候选集执行精确分支定界，保证最优缩减
  if (remainingDomIds.length <= 40 && candidateTests.length <= 32) {
    const domToIndex = new Map(remainingDomIds.map((d, i) => [d, i]));
    const domKillers = remainingDomIds.map(d =>
      candidateTests.filter(tid => testToDomSet.get(tid)?.has(d)).sort((a, b) => (testWeights.get(a) || 1) - (testWeights.get(b) || 1)),
    );
    const chosen = [];
    const coveredMask = new Array(remainingDomIds.length).fill(0);

    const dfs = currentCost => {
      if (currentCost >= bestCost) return;
      // 选拥有最少杀手的未覆盖支配变异分支（MRV 启发式大幅剪枝）
      let pickIdx = -1;
      let minKillers = Infinity;
      for (let i = 0; i < remainingDomIds.length; i++) {
        if (coveredMask[i] > 0) continue;
        const cnt = domKillers[i].length;
        if (cnt < minKillers) {
          minKillers = cnt;
          pickIdx = i;
        }
      }
      if (pickIdx < 0) {
        bestCost = currentCost;
        bestSol = [...chosen];
        return;
      }
      for (const tid of domKillers[pickIdx]) {
        const w = testWeights.get(tid) || 1;
        if (currentCost + w >= bestCost) continue;
        chosen.push(tid);
        const touched = [];
        for (const d of testToDomSet.get(tid) || []) {
          const idx = domToIndex.get(d);
          if (idx !== undefined) {
            coveredMask[idx] += 1;
            touched.push(idx);
          }
        }
        dfs(currentCost + w);
        for (const idx of touched) coveredMask[idx] -= 1;
        chosen.pop();
      }
    };
    dfs(0);
  }

  return bestSol.sort(compareAscii);
}

/**
 * 执行三态分类 + Dynamic Mutant Subsumption + 护栏锁定测试集缩减 + 数学反证校验。
 */
export function runDmsTestSuiteReduction(mutationReport) {
  if (!mutationReport || !Array.isArray(mutationReport.mutants)) {
    return { exitCode: EXIT_UNMEASURED, error: "变异报告格式无效，缺少 mutants 数组" };
  }
  if (mutationReport.bailDisabled === false) {
    return {
      exitCode: EXIT_UNMEASURED,
      error: "检测到变异报告启用了早停（fail-fast / bail），击杀集合 K(m) 不完整，禁止执行 DMS 缩减",
    };
  }

  const testsMeta = mutationReport.tests || {};
  const allTestIds = new Set(Object.keys(testsMeta));
  for (const m of mutationReport.mutants) {
    for (const tid of m.coveredBy || []) allTestIds.add(tid);
    for (const tid of m.killedBy || []) allTestIds.add(tid);
  }
  const testIds = [...allTestIds].sort(compareAscii);

  const killedMutants = [];
  const survivedMutants = [];
  const unviableMutants = [];

  // 三态矩阵按测试聚合统计
  const perTestStats = new Map(
    testIds.map(tid => [
      tid,
      {
        killing: [],
        coveringNotKilling: [],
        notCoveringCount: 0,
      },
    ]),
  );

  for (const m of mutationReport.mutants) {
    const statusLower = String(m.status || "").toLowerCase();
    if (statusLower.includes("unviable") || statusLower.includes("compileerror") || statusLower.includes("ignored")) {
      unviableMutants.push(m.id);
      continue;
    }
    const killedSet = new Set(m.killedBy || []);
    const coveredSet = new Set([...(m.coveredBy || []), ...killedSet]);
    if (killedSet.size > 0) {
      killedMutants.push({ ...m, killedSet, coveredSet });
    } else {
      survivedMutants.push({ id: m.id, file: m.file, line: m.line, operator: m.operator, coveredByCount: coveredSet.size });
    }

    for (const tid of testIds) {
      const st = perTestStats.get(tid);
      if (killedSet.has(tid)) st.killing.push(m.id);
      else if (coveredSet.has(tid)) st.coveringNotKilling.push(m.id);
      else st.notCoveringCount += 1;
    }
  }

  if (killedMutants.length === 0) {
    return {
      exitCode: EXIT_UNMEASURED,
      error: "候选范围内已击杀变异数为 0（全为存活或不可编译），无法构造 DMS 偏序格",
    };
  }

  // 步骤 1：合并动态等价变异类（击杀集合 K(m) 完全一致）
  const classByKey = new Map();
  for (const m of killedMutants) {
    const key = [...m.killedSet].sort(compareAscii).join("\u0000");
    if (!classByKey.has(key)) {
      classByKey.set(key, {
        classId: `DMS-${classByKey.size + 1}`,
        mutantIds: [],
        killedSet: m.killedSet,
      });
    }
    classByKey.get(key).mutantIds.push(m.id);
  }
  const eqClasses = [...classByKey.values()];

  // 步骤 2：构建 Dynamic Mutant Subsumption 偏序关系并提取最小涵盖支配集 M_dom
  const dominatingClasses = [];
  const subsumedClasses = [];
  for (const clsA of eqClasses) {
    const subsumedBy = [];
    for (const clsB of eqClasses) {
      if (clsA.classId === clsB.classId) continue;
      // clsB 严格更难杀（K(B) ⊊ K(A)），则 clsB 动态涵盖 clsA
      if (isStrictSubset(clsB.killedSet, clsA.killedSet)) {
        subsumedBy.push(clsB.classId);
      }
    }
    if (subsumedBy.length === 0) {
      dominatingClasses.push({
        classId: clsA.classId,
        mutantIds: clsA.mutantIds,
        killedBy: [...clsA.killedSet].sort(compareAscii),
      });
    } else {
      subsumedClasses.push({
        classId: clsA.classId,
        mutantIds: clsA.mutantIds,
        subsumedBy,
      });
    }
  }

  // 步骤 3：锁定高危护栏测试 S_locked，再对剩余支配变异求加权最小集覆盖
  const lockedGuardrails = testIds.filter(tid => Boolean(testsMeta[tid]?.exemptFromAutoPrune));
  const lockedSet = new Set(lockedGuardrails);
  const coveredByLocked = new Set();
  for (const dom of dominatingClasses) {
    if (dom.killedBy.some(tid => lockedSet.has(tid))) {
      coveredByLocked.add(dom.classId);
    }
  }

  const remainingDomIds = dominatingClasses.filter(d => !coveredByLocked.has(d.classId)).map(d => d.classId);
  const candidateTests = testIds.filter(tid => !lockedSet.has(tid));
  const testToDomSet = new Map(testIds.map(tid => [tid, new Set()]));
  for (const dom of dominatingClasses) {
    for (const tid of dom.killedBy) testToDomSet.get(tid)?.add(dom.classId);
  }
  const testWeights = new Map(testIds.map(tid => [tid, computeTestWeight(testsMeta[tid])]));

  const solvedAdditional = solveWeightedSetCover(remainingDomIds, candidateTests, testToDomSet, testWeights);
  const keptSuite = [...new Set([...lockedGuardrails, ...solvedAdditional])].sort(compareAscii);
  const keptSet = new Set(keptSuite);

  // 步骤 4：为可安全删除候选生成逐变异见证映射（redundancyWitnesses），并识别 WEAK_ORACLE
  const safeDeleteRedundant = [];
  const weakOracleTests = [];
  const uniqueDominatingKillsByTest = Object.create(null);
  for (const dom of dominatingClasses) {
    if (dom.killedBy.length === 1) {
      const sole = dom.killedBy[0];
      uniqueDominatingKillsByTest[sole] = (uniqueDominatingKillsByTest[sole] || 0) + 1;
    }
  }

  for (const tid of testIds) {
    const st = perTestStats.get(tid);
    if (st.killing.length === 0 && st.coveringNotKilling.length > 0) {
      weakOracleTests.push({
        testId: tid,
        coveringMutantCount: st.coveringNotKilling.length,
        exemptFromAutoPrune: Boolean(testsMeta[tid]?.exemptFromAutoPrune),
        verdict: "WEAK_ORACLE",
      });
    }
    if (keptSet.has(tid)) continue;
    if (testsMeta[tid]?.exemptFromAutoPrune) continue;

    // 核验：t 击杀的每一个变异（不仅是支配变异，包含全部 M_killed）必须存在至少一个保留测试接管
    const redundancyWitnesses = {};
    let allWitnessed = true;
    for (const mid of st.killing) {
      const m = killedMutants.find(item => item.id === mid);
      const witness = [...(m?.killedSet || [])].find(other => keptSet.has(other));
      if (!witness) {
        allWitnessed = false;
        break;
      }
      redundancyWitnesses[mid] = witness;
    }
    if (allWitnessed) {
      safeDeleteRedundant.push({
        testId: tid,
        verdict: "SAFE_DELETE_REDUNDANT",
        totalMutantsKilled: st.killing.length,
        uniqueDominatingMutantsKilled: uniqueDominatingKillsByTest[tid] || 0,
        coveringNotKillingCount: st.coveringNotKilling.length,
        redundancyWitnesses,
      });
    }
  }

  // 步骤 5：破坏性反证校验（虚拟移除 safeDeleteRedundant 后，支配变异击杀率必须保持 100%）
  const prunedSet = new Set(safeDeleteRedundant.map(item => item.testId));
  const survivingAfterPrune = testIds.filter(tid => !prunedSet.has(tid));
  const survivingSet = new Set(survivingAfterPrune);
  const domKilledAfterPrune = dominatingClasses.filter(dom => dom.killedBy.some(tid => survivingSet.has(tid))).length;
  const totalKilledAfterPrune = killedMutants.filter(m => [...m.killedSet].some(tid => survivingSet.has(tid))).length;
  const counterVerification = {
    passed: domKilledAfterPrune === dominatingClasses.length && totalKilledAfterPrune === killedMutants.length,
    dominatingKilledBefore: dominatingClasses.length,
    dominatingKilledAfter: domKilledAfterPrune,
    totalKilledBefore: killedMutants.length,
    totalKilledAfter: totalKilledAfterPrune,
  };

  if (!counterVerification.passed) {
    return {
      exitCode: EXIT_UNMEASURED,
      error: "内部反证校验失败：缩减后支配变异击杀数下降，已拒绝输出删除清单",
      counterVerification,
    };
  }

  return {
    schemaVersion: 1,
    exitCode: safeDeleteRedundant.length > 0 || weakOracleTests.length > 0 ? EXIT_FINDINGS : EXIT_OK,
    summary: {
      totalTests: testIds.length,
      totalMutants: mutationReport.mutants.length,
      killedMutants: killedMutants.length,
      survivedMutants: survivedMutants.length,
      unviableMutants: unviableMutants.length,
      equivalenceClasses: eqClasses.length,
      dominatingMutantClasses: dominatingClasses.length,
      subsumedMutantClasses: subsumedClasses.length,
      lockedGuardrails: lockedGuardrails.length,
      keptSuiteSize: keptSuite.length,
      safeDeleteRedundantCount: safeDeleteRedundant.length,
      weakOracleCount: weakOracleTests.length,
    },
    dominatingClasses,
    subsumedClasses,
    keptSuite,
    safeDeleteRedundant,
    weakOracleTests,
    survivedMutants,
    counterVerification,
  };
}

if (import.meta.url === `file://${process.argv[1]?.replaceAll("\\", "/")}` || process.argv[1]?.endsWith("dms-reduce.mjs")) {
  const args = process.argv.slice(2);
  const inputIdx = args.indexOf("--input");
  const inputPath = inputIdx >= 0 ? resolve(args[inputIdx + 1]) : null;
  const asJson = args.includes("--json");
  if (!inputPath || !existsSync(inputPath)) {
    process.stderr.write("[UNMEASURED] 用法：node scripts/test-audit/dms-reduce.mjs --input <mutation-report.json> [--stryker] [--json]\n");
    process.exit(EXIT_UNMEASURED);
  }
  const raw = JSON.parse(readFileSync(inputPath, "utf8"));
  const normalized = args.includes("--stryker") ? adaptStrykerReport(raw) : raw;
  const result = runDmsTestSuiteReduction(normalized);
  if (asJson) {
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  } else if (result.exitCode === EXIT_UNMEASURED) {
    process.stderr.write(`[UNMEASURED] ${result.error}\n`);
  } else {
    const s = result.summary;
    process.stdout.write(
      `DMS 变异涵盖归约与缩减：变异=${s.killedMutants}/${s.totalMutants}击杀 → 支配类=${s.dominatingMutantClasses} | 保留集=${s.keptSuiteSize}/${s.totalTests}（护栏锁定=${s.lockedGuardrails}）| 可安全删除冗余=${s.safeDeleteRedundantCount} | 弱断言=${s.weakOracleCount} | 反证=${result.counterVerification.passed ? "通过" : "失败"}\n`,
    );
  }
  process.exit(result.exitCode);
}
