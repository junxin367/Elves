/**
 * Stage 3B（JS/TS 定向 AST 故障注入变异器，兼容 harness-esm-loader 与 node:test）。
 *
 * 定位：
 * 1. 当目标 JS/TS 模块适合 StrykerJS 时优先用 StrykerJS（disableBail: true）+ dms-reduce.mjs --stryker；
 * 2. 对依赖 harness-esm-loader / Node 22 原生 TS 剥离的模块，本器基于 oxc-parser 生成精准 AST 变异，
 *    仅在隔离临时副本中改写目标文件（绝不触碰调用方源树），对每个变异禁用早停运行覆盖它的测试集 C(m)，
 *    通过 node:test 的 TAP 输出提取完整 killedBy 列表，直接对接 dms-reduce.mjs。
 */

import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { lineOfOffset, parseJsAst, resolveHarnessAstRuntime, walkAst } from "../harness-ast.mjs";
import { DEFAULT_REPO_ROOT, EXIT_UNMEASURED, compareAscii, normalizePosix, runHiddenCommand } from "./shared.mjs";

const BINARY_OP_MUTATIONS = Object.freeze({
  "===": "!==",
  "!==": "===",
  "==": "!=",
  "!=": "==",
  "<": "<=",
  "<=": "<",
  ">": ">=",
  ">=": ">",
  "+": "-",
  "-": "+",
});

const LOGICAL_OP_MUTATIONS = Object.freeze({
  "&&": "||",
  "||": "&&",
});

/**
 * 基于 oxc-parser ESTree AST 为单个 JS/TS 生产文件生成定向变异位点清单（默认受 maxMutants 封顶，保证审计可控）。
 */
export function generateJsAstMutants(relPath, sourceText, runtime, options = {}) {
  const lang = relPath.endsWith(".tsx") ? "tsx" : relPath.endsWith(".ts") ? "ts" : "js";
  const parsed = parseJsAst(runtime, relPath, sourceText, { lang, sourceType: "module", preserveParens: true });
  const allowedLines = options.lines instanceof Set ? options.lines : null;
  const maxMutants = options.maxMutants || 40;
  const mutants = [];

  walkAst(parsed.program, node => {
    if (mutants.length >= maxMutants) return false;
    const line = lineOfOffset(parsed.lineStarts, node.start);
    if (allowedLines && !allowedLines.has(line)) return undefined;

    if (node.type === "BinaryExpression" && Object.prototype.hasOwnProperty.call(BINARY_OP_MUTATIONS, node.operator)) {
      const replacementOp = BINARY_OP_MUTATIONS[node.operator];
      const betweenStart = node.left.end;
      const betweenEnd = node.right.start;
      const slice = sourceText.slice(betweenStart, betweenEnd);
      const opPos = slice.indexOf(node.operator);
      if (opPos >= 0) {
        const start = betweenStart + opPos;
        mutants.push({
          id: `${relPath}:L${line}:bin:${mutants.length + 1}`,
          file: relPath,
          line,
          operator: `Binary(${node.operator}->${replacementOp})`,
          start,
          end: start + node.operator.length,
          replacement: replacementOp,
        });
      }
    } else if (node.type === "LogicalExpression" && Object.prototype.hasOwnProperty.call(LOGICAL_OP_MUTATIONS, node.operator)) {
      const replacementOp = LOGICAL_OP_MUTATIONS[node.operator];
      const betweenStart = node.left.end;
      const betweenEnd = node.right.start;
      const slice = sourceText.slice(betweenStart, betweenEnd);
      const opPos = slice.indexOf(node.operator);
      if (opPos >= 0) {
        const start = betweenStart + opPos;
        mutants.push({
          id: `${relPath}:L${line}:logic:${mutants.length + 1}`,
          file: relPath,
          line,
          operator: `Logical(${node.operator}->${replacementOp})`,
          start,
          end: start + node.operator.length,
          replacement: replacementOp,
        });
      }
    } else if (node.type === "Literal" && typeof node.value === "boolean") {
      const repl = node.value ? "false" : "true";
      mutants.push({
        id: `${relPath}:L${line}:bool:${mutants.length + 1}`,
        file: relPath,
        line,
        operator: `Boolean(${String(node.value)}->${repl})`,
        start: node.start,
        end: node.end,
        replacement: repl,
      });
    } else if (node.type === "UnaryExpression" && node.operator === "!" && node.argument) {
      mutants.push({
        id: `${relPath}:L${line}:not:${mutants.length + 1}`,
        file: relPath,
        line,
        operator: "Unary(remove_!)",
        start: node.start,
        end: node.start + 1,
        replacement: "",
      });
    }
    return undefined;
  });

  return mutants;
}

/**
 * 解析 node --test --test-reporter=tap 的顶层用例通过/失败状态（严禁早停，获取每个变异的完整 killedBy）。
 */
export function parseNodeTapPerTestOutcomes(tapText, testFileRel) {
  const passed = [];
  const failed = [];
  for (const line of String(tapText || "").split(/\r?\n/)) {
    const okMatch = /^ok\s+\d+\s+-\s+(.+)$/.exec(line);
    if (okMatch) {
      const name = okMatch[1].trim();
      if (!name.includes("# SKIP") && !name.includes("# TODO")) {
        passed.push(`js::${testFileRel}::${name}`);
      }
      continue;
    }
    const failMatch = /^not ok\s+\d+\s+-\s+(.+)$/.exec(line);
    if (failMatch) {
      failed.push(`js::${testFileRel}::${failMatch[1].trim()}`);
    }
  }
  return { passed: [...new Set(passed)].sort(compareAscii), failed: [...new Set(failed)].sort(compareAscii) };
}

/**
 * 在隔离工作目录副本中执行 JS/TS 定向故障注入，产出可直接输入 runDmsTestSuiteReduction 的无早停变异报告。
 */
export function runJsTargetedMutation({
  repoRoot = DEFAULT_REPO_ROOT,
  targetProdRel,
  testFiles = [],
  coverageMatrix = null,
  maxMutants = 25,
  timeoutMs = 30_000,
  isolatedCopyRoot = null,
}) {
  const root = resolve(repoRoot);
  const normProd = normalizePosix(targetProdRel);
  const absProd = join(root, normProd);
  if (!existsSync(absProd)) {
    return { exitCode: EXIT_UNMEASURED, error: `待变异生产文件不存在：${normProd}` };
  }
  if (!Array.isArray(testFiles) || testFiles.length === 0) {
    return { exitCode: EXIT_UNMEASURED, error: "缺少待执行测试文件列表" };
  }
  const runtime = resolveHarnessAstRuntime(join(root, "package.json")) || resolveHarnessAstRuntime(join(DEFAULT_REPO_ROOT, "package.json"));
  if (!runtime) {
    return { exitCode: EXIT_UNMEASURED, error: "未找到 oxc-parser 运行时" };
  }

  const originalSource = readFileSync(absProd, "utf8");
  const mutantsSpec = generateJsAstMutants(normProd, originalSource, runtime, { maxMutants });
  if (mutantsSpec.length === 0) {
    return { exitCode: EXIT_UNMEASURED, error: `在 ${normProd} 中未生成任何可执行 AST 变异位点` };
  }

  // 在隔离副本目录中只复制目标树所需路径（若调用方已给隔离副本则直接使用并在结束后恢复原文件）
  let workDir = isolatedCopyRoot ? resolve(isolatedCopyRoot) : null;
  let ownsTemp = false;
  if (!workDir) {
    workDir = join(tmpdir(), `elves-js-mutate-${process.pid}-${Date.now()}`);
    ownsTemp = true;
    mkdirSync(workDir, { recursive: true });
    for (const copyRel of [normProd, ...testFiles.map(normalizePosix)]) {
      const dst = join(workDir, copyRel);
      mkdirSync(dirname(dst), { recursive: true });
      cpSync(join(root, copyRel), dst);
    }
    if (existsSync(join(root, "package.json"))) {
      cpSync(join(root, "package.json"), join(workDir, "package.json"));
    }
  }

  const workTargetAbs = join(workDir, normProd);
  const testsMeta = {};
  const mutantResults = [];

  try {
    const cleanChildEnv = { ...process.env };
    delete cleanChildEnv.NODE_TEST_CONTEXT;

    // 1. 先跑基线确保全部测试在无变异时全绿
    const baselineTests = new Set();
    for (const tf of testFiles.map(normalizePosix)) {
      const baseRes = runHiddenCommand(process.execPath, ["--test", "--test-concurrency=1", "--test-reporter=tap", tf], {
        cwd: workDir,
        env: cleanChildEnv,
        timeout: timeoutMs,
      });
      const parsed = parseNodeTapPerTestOutcomes(baseRes.stdout, tf);
      if (baseRes.status !== 0 || parsed.failed.length > 0) {
        return {
          exitCode: EXIT_UNMEASURED,
          error: `变异前基线测试未通过（${tf}）：${parsed.failed.join(", ") || String(baseRes.stderr || "").slice(0, 200)}`,
        };
      }
      for (const tid of parsed.passed) {
        baselineTests.add(tid);
        const covMeta = coverageMatrix?.tests?.[tid];
        testsMeta[tid] = {
          durationMs: covMeta?.durationMs || 10,
          brittleScore: 0,
          smellScore: 0,
          exemptFromAutoPrune: false,
        };
      }
    }

    // 2. 逐个注入变异并无早停执行全部测试（有 coverageMatrix 时可按覆盖集剪枝）
    for (const m of mutantsSpec) {
      const mutatedCode = `${originalSource.slice(0, m.start)}${m.replacement}${originalSource.slice(m.end)}`;
      writeFileSync(workTargetAbs, mutatedCode, "utf8");

      const killedBy = [];
      const coveredBy = new Set();
      for (const tf of testFiles.map(normalizePosix)) {
        const res = runHiddenCommand(process.execPath, ["--test", "--test-concurrency=1", "--test-reporter=tap", tf], {
          cwd: workDir,
          env: cleanChildEnv,
          timeout: timeoutMs,
        });
        const parsed = parseNodeTapPerTestOutcomes(res.stdout, tf);
        for (const tid of parsed.failed) killedBy.push(tid);
        if (coverageMatrix?.tests) {
          const loc = `${normProd}:${m.line}`;
          for (const [tid, info] of Object.entries(coverageMatrix.tests)) {
            if (info.file === tf && (info.reachableProdLines || []).includes(loc)) coveredBy.add(tid);
          }
        } else {
          for (const tid of [...parsed.passed, ...parsed.failed]) coveredBy.add(tid);
        }
      }
      for (const tid of killedBy) coveredBy.add(tid);
      mutantResults.push({
        id: m.id,
        file: m.file,
        line: m.line,
        operator: m.operator,
        status: killedBy.length > 0 ? "Killed" : "Survived",
        coveredBy: [...coveredBy].sort(compareAscii),
        killedBy: [...new Set(killedBy)].sort(compareAscii),
      });
    }
  } finally {
    if (ownsTemp) {
      rmSync(workDir, { recursive: true, force: true });
    } else if (existsSync(workTargetAbs)) {
      writeFileSync(workTargetAbs, originalSource, "utf8");
    }
  }

  return {
    schemaVersion: 1,
    bailDisabled: true,
    targetProdRel: normProd,
    tests: testsMeta,
    mutants: mutantResults,
  };
}
