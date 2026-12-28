/**
 * Stage 2A：多语言静态测试异味预筛引擎（Test Smells）。
 *
 * 复用仓内既有基础设施，零重复解析轮子：
 * 1. Rust 与 Python：调用固定版本 @ast-grep/cli 0.51.4（配置 sgconfig.test-audit.yml，与 dup:lock 正交隔离）；
 * 2. JS/TS：复用 scripts/harness-ast.mjs（oxc-parser 0.163.0）与 scripts/arch-ratchets-r30.mjs（内联 Mock 统计）；
 * 3. 检测六类核心异味：EmptyTest、ZeroAssert（1 跳断言辅助感知）、RedundantAssertion、CFG 感知 DuplicateAssert、
 *    GeneralFixture 与 BrittleInteraction（内联 Mock / new Function / transformTsxFileClassic / temp/baseline-*）。
 */

import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseAstGrepScanOutput, resolveAstGrepEntry } from "../arch-ratchets-r32.mjs";
import { measureFrontendTestInlineMocks } from "../arch-ratchets-r30.mjs";
import { lineOfOffset, parseJsAst, resolveHarnessAstRuntime, walkAst } from "../harness-ast.mjs";
import { DEFAULT_REPO_ROOT, EXIT_FINDINGS, EXIT_OK, EXIT_UNMEASURED, compareAscii, runHiddenCommand, walkRepoFiles } from "./shared.mjs";

const TEST_AUDIT_SG_CONFIG = "sgconfig.test-audit.yml";
const GENERAL_FIXTURE_MIN_LINES = 35;

function isAssertionCallee(callee, localAssertHelpers) {
  if (!callee) return false;
  if (callee.type === "Identifier") {
    return (
      callee.name === "assert" || callee.name === "expect" || /^(?:assert|expect|verify|check)[A-Z_]/.test(callee.name) || localAssertHelpers.has(callee.name)
    );
  }
  if (callee.type === "MemberExpression" && callee.object?.type === "Identifier") {
    if (callee.object.name === "assert" || callee.object.name === "expect") return true;
    if (callee.object.name === "t" && callee.property?.name === "assert") return true;
  }
  return false;
}

function collectLocalAssertHelpers(program) {
  const helpers = new Set();
  const checkBody = (name, body) => {
    if (!name || !body) return;
    let hasAssert = false;
    walkAst(body, node => {
      if (hasAssert) return false;
      if (node.type === "CallExpression") {
        const c = node.callee;
        if (
          (c?.type === "Identifier" && (c.name === "assert" || c.name === "expect")) ||
          (c?.type === "MemberExpression" && c.object?.type === "Identifier" && (c.object.name === "assert" || c.object.name === "expect"))
        ) {
          hasAssert = true;
          return false;
        }
      }
      return undefined;
    });
    if (hasAssert) helpers.add(name);
  };

  for (const stmt of program.body || []) {
    if (stmt.type === "FunctionDeclaration" && stmt.id?.name) {
      checkBody(stmt.id.name, stmt.body);
    } else if (stmt.type === "VariableDeclaration") {
      for (const d of stmt.declarations || []) {
        if (d.id?.type === "Identifier" && (d.init?.type === "ArrowFunctionExpression" || d.init?.type === "FunctionExpression")) {
          checkBody(d.id.name, d.init.body);
        }
      }
    }
  }
  return helpers;
}

function isSimpleAssertionStatement(stmt, localAssertHelpers) {
  if (!stmt || stmt.type !== "ExpressionStatement") return null;
  const expr = stmt.expression?.type === "AwaitExpression" ? stmt.expression.argument : stmt.expression;
  if (!expr || expr.type !== "CallExpression") return null;
  if (!isAssertionCallee(expr.callee, localAssertHelpers)) return null;
  return expr;
}

function isRedundantAssertionExpr(callExpr, sourceText) {
  const callee = callExpr.callee;
  const args = callExpr.arguments || [];
  if (callee.type === "MemberExpression" && callee.object?.type === "Identifier" && callee.object.name === "assert") {
    const method = callee.property?.name;
    if ((method === "ok" || method === "equal" || method === "strictEqual") && args.length === 1 && args[0]?.type === "Literal" && args[0].value === true) {
      return "constant_true_assert";
    }
    if ((method === "equal" || method === "strictEqual" || method === "deepEqual" || method === "deepStrictEqual") && args.length >= 2) {
      const a0 = sourceText.slice(args[0].start, args[0].end).replace(/\s+/g, " ").trim();
      const a1 = sourceText.slice(args[1].start, args[1].end).replace(/\s+/g, " ").trim();
      if (a0 && a0 === a1) return "self_equality_assert";
    }
  }
  return null;
}

/**
 * CFG 感知重复断言检测：仅当同一语句块中连续两条断言语句规范化 AST 文本完全一致，
 * 且两条语句之间无任何状态改写/函数调用/await 时才判定为 DuplicateAssert（规避多阶段状态机误报）。
 */
function findConsecutiveDuplicateAsserts(blockNode, sourceText, lineStarts, localAssertHelpers, out) {
  if (!blockNode || blockNode.type !== "BlockStatement") return;
  let prevNorm = null;
  for (const stmt of blockNode.body || []) {
    const callExpr = isSimpleAssertionStatement(stmt, localAssertHelpers);
    if (callExpr) {
      const norm = sourceText.slice(callExpr.start, callExpr.end).replace(/\s+/g, " ").trim();
      if (prevNorm !== null && norm === prevNorm) {
        out.push({
          line: lineOfOffset(lineStarts, callExpr.start),
          excerpt: norm.slice(0, 120),
        });
      }
      prevNorm = norm;
    } else {
      // 只要中间出现任意非断言语句（赋值、调用、循环、await 等），清空连续去重上下文
      prevNorm = null;
      walkAst(stmt, child => {
        if (child !== stmt && child.type === "BlockStatement") {
          findConsecutiveDuplicateAsserts(child, sourceText, lineStarts, localAssertHelpers, out);
          return false;
        }
        return undefined;
      });
    }
  }
}

export function scanJsTestSmellsInSource(relPath, sourceText, runtime) {
  const parsed = parseJsAst(runtime, relPath, sourceText, { lang: "js", sourceType: "module", preserveParens: true });
  const localAssertHelpers = collectLocalAssertHelpers(parsed.program);
  const smells = [];
  let testCount = 0;

  // 文件级 Brittle 信号：new Function 切片与 temp/baseline-* 快照依赖
  if (/\bnew Function\s*\(/.test(sourceText)) {
    smells.push({ kind: "BrittleInteraction", subkind: "new_function_eval", file: relPath, line: 1, detail: "使用 new Function 动态求值待测模块" });
  }
  if (/transformTsxFileClassic/.test(sourceText)) {
    smells.push({
      kind: "BrittleInteraction",
      subkind: "transform_tsx_classic",
      file: relPath,
      line: 1,
      detail: "使用 transformTsxFileClassic 文本切片执行 TSX",
    });
  }
  if (/temp\/baseline-|baseline-6072e9be6/.test(sourceText)) {
    smells.push({ kind: "BrittleInteraction", subkind: "legacy_baseline_snapshot", file: relPath, line: 1, detail: "引用历史迁移期 temp/baseline-* 基线目录" });
  }

  walkAst(parsed.program, node => {
    if (node.type !== "CallExpression") return;
    const callee = node.callee;

    if (callee.type === "Identifier" && (callee.name === "beforeEach" || callee.name === "before")) {
      const fn = node.arguments.find(a => a.type === "ArrowFunctionExpression" || a.type === "FunctionExpression");
      if (fn) {
        const startLine = lineOfOffset(parsed.lineStarts, fn.start);
        const endLine = lineOfOffset(parsed.lineStarts, Math.max(fn.start, fn.end - 1));
        const span = endLine - startLine + 1;
        if (span >= GENERAL_FIXTURE_MIN_LINES) {
          smells.push({
            kind: "GeneralFixture",
            subkind: "large_setup_hook",
            file: relPath,
            line: startLine,
            detail: `${callee.name} 跨越 ${span} 行（≥ ${GENERAL_FIXTURE_MIN_LINES} 行）`,
          });
        }
      }
      return;
    }

    const isTestCall =
      (callee.type === "Identifier" && (callee.name === "test" || callee.name === "it")) ||
      (callee.type === "MemberExpression" &&
        callee.object?.type === "Identifier" &&
        (callee.object.name === "test" || callee.object.name === "it") &&
        callee.property?.name !== "skip");
    if (!isTestCall) return;

    const fn = [...(node.arguments || [])].reverse().find(a => a.type === "ArrowFunctionExpression" || a.type === "FunctionExpression");
    if (!fn) return;
    testCount += 1;
    const startLine = lineOfOffset(parsed.lineStarts, node.start);
    const titleNode = node.arguments[0];
    const testName = titleNode?.type === "Literal" ? String(titleNode.value) : "<dynamic>";

    const bodyStmts = fn.body?.type === "BlockStatement" ? fn.body.body : fn.body ? [fn.body] : [];
    if (bodyStmts.length === 0) {
      smells.push({ kind: "EmptyTest", file: relPath, line: startLine, testName, detail: "测试函数体为空" });
      return;
    }

    let assertCount = 0;
    let hasSubtest = false;
    walkAst(fn.body, inner => {
      if (inner.type !== "CallExpression") return;
      if (
        inner.callee?.type === "MemberExpression" &&
        inner.callee.object?.type === "Identifier" &&
        inner.callee.object.name === "t" &&
        inner.callee.property?.name === "test"
      ) {
        hasSubtest = true;
      }
      if (isAssertionCallee(inner.callee, localAssertHelpers)) {
        assertCount += 1;
        const redundantKind = isRedundantAssertionExpr(inner, sourceText);
        if (redundantKind) {
          smells.push({
            kind: "RedundantAssertion",
            subkind: redundantKind,
            file: relPath,
            line: lineOfOffset(parsed.lineStarts, inner.start),
            testName,
            detail: sourceText.slice(inner.start, inner.end).replace(/\s+/g, " ").slice(0, 120),
          });
        }
      }
    });

    if (assertCount === 0 && !hasSubtest) {
      smells.push({ kind: "ZeroAssertTest", file: relPath, line: startLine, testName, detail: "未检测到直接或 1 跳辅助断言调用" });
    }

    if (fn.body?.type === "BlockStatement") {
      const dups = [];
      findConsecutiveDuplicateAsserts(fn.body, sourceText, parsed.lineStarts, localAssertHelpers, dups);
      for (const d of dups) {
        smells.push({ kind: "DuplicateAssert", file: relPath, line: d.line, testName, detail: d.excerpt });
      }
    }
  });

  return { testCount, smells };
}

export function runAstGrepTestSmells(repoRoot, options = {}) {
  const root = resolve(repoRoot);
  const cfgPath = join(root, TEST_AUDIT_SG_CONFIG);
  if (!existsSync(cfgPath)) {
    return { ok: false, toolError: `缺少 ${TEST_AUDIT_SG_CONFIG}`, items: [], ruleTestsOk: false };
  }
  const entry = resolveAstGrepEntry(root, options);
  if (!entry) {
    return { ok: false, toolError: "未找到 @ast-grep/cli 可执行入口", items: [], ruleTestsOk: false };
  }
  const testRes = runHiddenCommand(process.execPath, [entry, "test", "-c", TEST_AUDIT_SG_CONFIG, "--skip-snapshot-tests"], { cwd: root });
  const scanRes = runHiddenCommand(process.execPath, [entry, "scan", "-c", TEST_AUDIT_SG_CONFIG, "--json=compact"], { cwd: root });
  if (scanRes.error || (scanRes.status !== 0 && scanRes.status !== 1)) {
    return {
      ok: false,
      toolError: `ast-grep scan 异常（exit=${scanRes.status}）：${scanRes.stderr || scanRes.error?.message || ""}`,
      items: [],
      ruleTestsOk: false,
    };
  }
  let rawItems = [];
  try {
    rawItems = parseAstGrepScanOutput(scanRes.stdout);
  } catch (err) {
    return { ok: false, toolError: `解析 ast-grep JSON 失败：${err?.message || err}`, items: [], ruleTestsOk: false };
  }
  const items = rawItems.map(item => ({
    kind: item.ruleId.includes("empty") ? "EmptyTest" : "RedundantAssertion",
    subkind: item.ruleId,
    file: item.file,
    line: item.line,
    detail: item.text,
  }));
  return { ok: true, toolError: null, ruleTestsOk: testRes.status === 0, items };
}

export function scanTestSmells(repoRoot = DEFAULT_REPO_ROOT, options = {}) {
  const root = resolve(repoRoot);
  const runtime = options.runtime || resolveHarnessAstRuntime(join(root, "package.json")) || resolveHarnessAstRuntime(join(DEFAULT_REPO_ROOT, "package.json"));
  if (!runtime) {
    return { exitCode: EXIT_UNMEASURED, error: "未找到 oxc-parser / TypeScript AST 运行时" };
  }

  const jsFiles = walkRepoFiles(root, rel => rel.startsWith("scripts/") && /\.test\.mjs$/.test(rel));
  const allSmells = [];
  let totalJsTests = 0;

  for (const rel of jsFiles) {
    const src = readFileSync(join(root, rel), "utf8");
    const res = scanJsTestSmellsInSource(rel, src, runtime);
    totalJsTests += res.testCount;
    allSmells.push(...res.smells);
  }

  // 复用 ARCH-R30 扫描前端内联 Mock 与重度覆盖
  const r30 = measureFrontendTestInlineMocks(root, { ts: runtime });
  if (r30.ok) {
    for (const [file, count] of Object.entries(r30.byFile || {})) {
      if (count >= 3) {
        allSmells.push({
          kind: "BrittleInteraction",
          subkind: "r30_inline_mocks",
          file,
          line: 1,
          detail: `内联模块模拟 ${count} 处（ARCH-R30）`,
        });
      }
    }
  }

  const astGrepRes = options.skipAstGrep ? { ok: true, ruleTestsOk: true, items: [] } : runAstGrepTestSmells(root, options);
  if (!astGrepRes.ok) {
    return { exitCode: EXIT_UNMEASURED, error: astGrepRes.toolError };
  }
  allSmells.push(...astGrepRes.items);

  const byKind = Object.create(null);
  const byFile = Object.create(null);
  for (const s of allSmells) {
    byKind[s.kind] = (byKind[s.kind] || 0) + 1;
    if (!byFile[s.file]) byFile[s.file] = [];
    byFile[s.file].push(s);
  }

  const sortedByFile = {};
  for (const k of Object.keys(byFile).sort(compareAscii)) {
    sortedByFile[k] = byFile[k];
  }

  return {
    exitCode: allSmells.length === 0 && astGrepRes.ruleTestsOk ? EXIT_OK : EXIT_FINDINGS,
    summary: {
      scannedJsFiles: jsFiles.length,
      totalJsTests,
      astGrepRuleTestsOk: astGrepRes.ruleTestsOk,
      totalSmells: allSmells.length,
      byKind,
    },
    smells: allSmells,
    byFile: sortedByFile,
  };
}

if (import.meta.url === `file://${process.argv[1]?.replaceAll("\\", "/")}` || process.argv[1]?.endsWith("smells.mjs")) {
  const args = process.argv.slice(2);
  const rootIdx = args.indexOf("--root");
  const root = rootIdx >= 0 ? args[rootIdx + 1] : DEFAULT_REPO_ROOT;
  const asJson = args.includes("--json");
  const result = scanTestSmells(root);
  if (asJson) {
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  } else if (result.exitCode === EXIT_UNMEASURED) {
    process.stderr.write(`[UNMEASURED] ${result.error}\n`);
  } else {
    process.stdout.write(
      `Elves 静态测试异味预筛：JS文件=${result.summary.scannedJsFiles} (${result.summary.totalJsTests} 用例) | ast-grep 规则单测=${result.summary.astGrepRuleTestsOk ? "通过" : "失败"} | 异味总计=${result.summary.totalSmells} (${JSON.stringify(result.summary.byKind)})\n`,
    );
  }
  process.exit(result.exitCode);
}
