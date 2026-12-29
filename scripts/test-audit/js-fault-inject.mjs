/**
 * Stage 3B（JS/TS 定向 AST 故障注入变异器，兼容 harness-esm-loader 与 node:test）。
 *
 * 定位：
 * 1. 当目标 JS/TS 模块适合 StrykerJS 时优先用 StrykerJS（disableBail: true）+ dms-reduce.mjs --stryker；
 * 2. 对依赖 harness-esm-loader / Node 22 原生 TS 剥离的模块，本器基于 oxc-parser 生成精准 AST 变异，
 *    仅在隔离临时副本中改写目标文件（绝不触碰调用方源树），对每个变异禁用早停运行覆盖它的测试集 C(m)，
 *    通过 node:test 的 TAP 输出提取完整 killedBy 列表，直接对接 dms-reduce.mjs。
 */

import {
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmdirSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { lineOfOffset, parseJsAst, resolveHarnessAstRuntime, walkAst } from "../harness-ast.mjs";
import { DEFAULT_REPO_ROOT, EXIT_UNMEASURED, compareAscii, normalizePosix, runHiddenCommand } from "./shared.mjs";

const TOP_SKIP_DIRS = new Set([".git", ".worktrees", ".dev-tools", "target", "dist", "build", "temp", ".venv", "venv", "__pycache__"]);
const HARNESS_JUNCTION_SUBDIRS = new Set(["vendor", "app", "management", "backgrounds", "icons"]);
const SCRIPT_JUNCTION_PATHS = new Set(["scripts/fixtures", "scripts/parity/fixtures", "scripts/experience/fixtures", "scripts/dup-tools", "scripts/installer"]);
const HEAVY_CHILD_JUNCTION_DIRS = new Set(["node_modules", "dist", "build", "target"]);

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
    } else if (node.type === "BinaryExpression" && node.operator === "instanceof") {
      const exprText = sourceText.slice(node.start, node.end);
      mutants.push({
        id: `${relPath}:L${line}:inst:${mutants.length + 1}`,
        file: relPath,
        line,
        operator: "Binary(instanceof->!instanceof)",
        start: node.start,
        end: node.end,
        replacement: `!(${exprText})`,
      });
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

function isAncestorOfAny(relDir, targets) {
  const prefix = `${relDir}/`;
  return targets.some(t => t === relDir || t.startsWith(prefix));
}

function removeJunctionSafely(juncPath) {
  let stat;
  try {
    stat = lstatSync(juncPath);
  } catch {
    return true;
  }
  if (!stat.isSymbolicLink()) return false;
  try {
    // Windows NTFS junction 可经 unlinkSync 或 rmdirSync 移除重解析点，绝不跟随删除目标源目录。
    unlinkSync(juncPath);
    return true;
  } catch {
    try {
      rmdirSync(juncPath);
      return true;
    } catch {
      return false;
    }
  }
}

/**
 * 为 JS/TS 变异测试构造受控隔离副本目录：
 * - 测试目录（scripts/）与待变异生产子树按真实文件复制，避免 Node ESM realpath 与 import.meta.dirname 逃逸回源仓库；
 * - node_modules、crates/、夹具与其余只读目录通过 Windows NTFS junction（POSIX dir symlink）零拷贝挂载；
 * - 返回全部创建的 junction 路径，供清理阶段逆序先拆重解析点再删除临时目录，确保绝不误删源仓库内容。
 */
export function createIsolatedMutationWorkspace(repoRoot, normProd, testFiles = []) {
  const root = resolve(repoRoot);
  const workDir = mkdtempSync(join(tmpdir(), "elves-js-mutate-"));
  const createdJunctions = [];
  const normTests = testFiles.map(normalizePosix);
  const allTargets = [normProd, ...normTests];

  const mountJunction = (srcDir, dstDir) => {
    mkdirSync(dirname(dstDir), { recursive: true });
    symlinkSync(resolve(srcDir), dstDir, process.platform === "win32" ? "junction" : "dir");
    createdJunctions.push(dstDir);
  };

  // 计算需按真实文件实体化的顶层/二级子树（确保 Vite SSR、workspace-ts-test-loader 与相对 import 均指向隔离副本）
  const materializeTrees = new Set(["scripts"]);
  if (normProd.startsWith("assets/harness/")) {
    materializeTrees.add("assets/harness");
    if (existsSync(join(root, "apps/elves-workspace"))) materializeTrees.add("apps/elves-workspace");
  } else if (normProd.startsWith("packages/")) {
    materializeTrees.add("packages");
    if (existsSync(join(root, "apps/elves-workspace"))) materializeTrees.add("apps/elves-workspace");
  } else if (normProd.startsWith("apps/")) {
    const parts = normProd.split("/");
    if (parts.length >= 2) materializeTrees.add(`${parts[0]}/${parts[1]}`);
  } else if (normProd.includes("/")) {
    materializeTrees.add(normProd.split("/")[0]);
  }
  for (const tf of normTests) {
    if (tf.includes("/")) {
      const top = tf.split("/")[0];
      if (top !== "scripts" && top !== "assets" && top !== "apps") {
        materializeTrees.add(top);
      }
    }
  }

  const shouldExpandDir = relDir => {
    if (isAncestorOfAny(relDir, allTargets)) return true;
    for (const tree of materializeTrees) {
      if (relDir === tree || relDir.startsWith(`${tree}/`) || tree.startsWith(`${relDir}/`)) {
        return true;
      }
    }
    return false;
  };

  const shouldJunctionInsideMaterialized = relDir => {
    if (isAncestorOfAny(relDir, allTargets)) return false;
    if (SCRIPT_JUNCTION_PATHS.has(relDir)) return true;
    const base = relDir.split("/").pop();
    if (HEAVY_CHILD_JUNCTION_DIRS.has(base)) return true;
    if (relDir.startsWith("assets/harness/") && HARNESS_JUNCTION_SUBDIRS.has(base)) return true;
    // 在 apps/ 或 assets/ 这种二级实体化容器下，未命中的兄弟子目录直接 junction 挂载
    if (!relDir.includes("/")) return false;
    for (const tree of materializeTrees) {
      if (relDir === tree || relDir.startsWith(`${tree}/`) || tree.startsWith(`${relDir}/`)) {
        return false;
      }
    }
    return true;
  };

  const populateDir = (srcDir, dstDir, relPrefix) => {
    mkdirSync(dstDir, { recursive: true });
    for (const entry of readdirSync(srcDir, { withFileTypes: true })) {
      const srcPath = join(srcDir, entry.name);
      const dstPath = join(dstDir, entry.name);
      const rel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;

      if (entry.isDirectory()) {
        if (!relPrefix && TOP_SKIP_DIRS.has(entry.name)) continue;
        if (!relPrefix) {
          if (shouldExpandDir(rel)) {
            populateDir(srcPath, dstPath, rel);
          } else {
            mountJunction(srcPath, dstPath);
          }
          continue;
        }
        if (shouldJunctionInsideMaterialized(rel)) {
          mountJunction(srcPath, dstPath);
        } else {
          populateDir(srcPath, dstPath, rel);
        }
      } else if (entry.isFile()) {
        cpSync(srcPath, dstPath);
      }
    }
  };

  try {
    populateDir(root, workDir, "");
    // 独立 temp 目录，避免测试写临时文件污染源仓库 temp/
    mkdirSync(join(workDir, "temp"), { recursive: true });
    return { workDir, createdJunctions };
  } catch (err) {
    cleanupIsolatedMutationWorkspace(workDir, createdJunctions);
    throw err;
  }
}

export function cleanupIsolatedMutationWorkspace(workDir, createdJunctions = []) {
  let allJunctionsRemoved = true;
  for (let i = createdJunctions.length - 1; i >= 0; i--) {
    if (!removeJunctionSafely(createdJunctions[i])) {
      allJunctionsRemoved = false;
    }
  }
  if (allJunctionsRemoved && workDir && existsSync(workDir)) {
    rmSync(workDir, { recursive: true, force: true, maxRetries: 3 });
  }
  return allJunctionsRemoved;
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
  timeoutMs = 60_000,
  isolatedCopyRoot = null,
  testNamePattern = null,
  lines = null,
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
  const mutantsSpec = generateJsAstMutants(normProd, originalSource, runtime, { maxMutants, lines });
  if (mutantsSpec.length === 0) {
    return { exitCode: EXIT_UNMEASURED, error: `在 ${normProd} 中未生成任何可执行 AST 变异位点` };
  }

  let workDir = isolatedCopyRoot ? resolve(isolatedCopyRoot) : null;
  let createdJunctions = [];
  let ownsTemp = false;
  if (!workDir) {
    const isolated = createIsolatedMutationWorkspace(root, normProd, testFiles);
    workDir = isolated.workDir;
    createdJunctions = isolated.createdJunctions;
    ownsTemp = true;
  }

  const workTargetAbs = join(workDir, normProd);
  const testsMeta = {};
  const mutantResults = [];
  const baselineTestsByFile = new Map();

  try {
    const cleanChildEnv = { ...process.env };
    delete cleanChildEnv.NODE_TEST_CONTEXT;

    const buildNodeTestArgs = tf => {
      const args = ["--test", "--test-concurrency=1", "--test-reporter=tap"];
      if (testNamePattern) args.push(`--test-name-pattern=${testNamePattern}`);
      args.push(tf);
      return args;
    };

    // 1. 先跑基线确保全部测试在无变异时全绿且实际执行了至少 1 条用例
    const baselineTests = new Set();
    for (const tf of testFiles.map(normalizePosix)) {
      const baseRes = runHiddenCommand(process.execPath, buildNodeTestArgs(tf), {
        cwd: workDir,
        env: cleanChildEnv,
        timeout: timeoutMs,
      });
      const parsed = parseNodeTapPerTestOutcomes(baseRes.stdout, tf);
      if (baseRes.error || baseRes.status !== 0 || parsed.failed.length > 0) {
        return {
          exitCode: EXIT_UNMEASURED,
          error: `变异前基线测试未通过（${tf}）：${parsed.failed.join(", ") || String(baseRes.stderr || baseRes.error?.message || "").slice(0, 300)}`,
        };
      }
      baselineTestsByFile.set(tf, parsed.passed);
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
    if (baselineTests.size === 0) {
      return { exitCode: EXIT_UNMEASURED, error: "变异前基线实际执行 0 条用例，无法完成变异验证" };
    }

    // 2. 逐个注入变异并无早停执行全部测试（有 coverageMatrix 时可按覆盖集剪枝）
    for (const m of mutantsSpec) {
      const mutatedCode = `${originalSource.slice(0, m.start)}${m.replacement}${originalSource.slice(m.end)}`;
      writeFileSync(workTargetAbs, mutatedCode, "utf8");

      const killedBy = [];
      const coveredBy = new Set();
      for (const tf of testFiles.map(normalizePosix)) {
        const res = runHiddenCommand(process.execPath, buildNodeTestArgs(tf), {
          cwd: workDir,
          env: cleanChildEnv,
          timeout: timeoutMs,
        });
        const parsed = parseNodeTapPerTestOutcomes(res.stdout, tf);
        for (const tid of parsed.failed) killedBy.push(tid);
        // 变异引发模块顶层抛错、语法异常或超时导致无单用例 TAP 失败行时，按文件基线用例记为击杀，避免漏检误判 Survived
        if ((res.error || res.status !== 0) && parsed.failed.length === 0) {
          for (const tid of baselineTestsByFile.get(tf) || []) killedBy.push(tid);
        }
        if (coverageMatrix?.tests) {
          const loc = `${normProd}:${m.line}`;
          for (const [tid, info] of Object.entries(coverageMatrix.tests)) {
            if (info.file === tf && (info.reachableProdLines || []).includes(loc)) coveredBy.add(tid);
          }
        } else {
          for (const tid of [...parsed.passed, ...parsed.failed, ...(baselineTestsByFile.get(tf) || [])]) coveredBy.add(tid);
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
      cleanupIsolatedMutationWorkspace(workDir, createdJunctions);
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
