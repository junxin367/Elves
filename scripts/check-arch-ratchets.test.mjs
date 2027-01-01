import test from "node:test";
import assert from "node:assert/strict";
import "./harness-test-safety.mjs";
import { copyFile, cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { validateStaticArchitectureContracts } from "./check-harness-assets.mjs";
import { parseJsAst, resolveHarnessAstRuntime } from "./harness-ast.mjs";
import { spawnHiddenSync } from "./hidden-process.mjs";
import {
  MODULEPRELOAD_END_MARKER,
  MODULEPRELOAD_START_MARKER,
  TOP10_INLINE_MOCK_MODULES,
  buildTightenedBaseline,
  collectArchRatchetMetrics,
  collectDirectInternalKeyAccess,
  collectErrorTextSubstringChecks,
  collectExportedLetNames,
  collectImportFallbackChecks,
  collectRetirementDeadlines,
  collectRustProductionTestCfgForks,
  collectWslGatewayPolicyViolations,
  countCssImportant,
  countFrontendExportLet,
  countMutUnwrapOrExpect,
  countTestHarnessJsSourceReads,
  evaluateArchRatchets,
  isRustProductionFile,
  measureFrontendTestInlineMocks,
  measureModulepreload,
  measureRustFunctions,
  parseInternalKeyDefinitions,
  resolveBiomeBinary,
  resolveJscpdEntry,
  runCli,
  runDuplicateLockCheck,
  runDuplicationCheck,
  runFrontendFormatCheck,
  stripRustProductionTokens,
  tokenizeJs,
} from "./check-arch-ratchets.mjs";

const scriptPath = resolve(import.meta.dirname, "check-arch-ratchets.mjs");

async function writeText(root, relPath, content) {
  const full = join(root, relPath);
  await mkdir(dirname(full), { recursive: true });
  await writeFile(full, content, "utf8");
}

function makeFunctionLines(name, totalLines) {
  const bodyLines = Math.max(0, totalLines - 2);
  const lines = [`pub fn ${name}() {`];
  for (let i = 0; i < bodyLines; i++) {
    lines.push(`    let _v${i} = ${i};`);
  }
  lines.push("}");
  return lines.join("\n");
}

function createMinimalRatchetBaseline(metricOverrides = {}, measuredAt = "2026-12-13") {
  return {
    schemaVersion: 2,
    baselineCommit: "0000000000000000000000000000000000000000",
    measuredOnCleanArchive: true,
    measuredAt,
    metrics: {
      rustfmt: { maxUnformattedFiles: 0, target: 0 },
      frontendFormat: { maxUnformattedFiles: 0, target: 0 },
      rustFunctionsGte500: { maxCount: 0, target: 0 },
      rustFunctionsGte300: { maxCount: 0 },
      directInternalKeyAccess: { maxCount: 0, target: 0 },
      mutUnwrapOrExpect: { maxCount: 0, target: 0 },
      errorTextSubstringChecks: { maxCount: 0, adapterAllowlist: [], target: 0 },
      testHarnessJsSourceReads: { maxTotal: 0, maxByFile: {} },
      frontendExportLet: { maxCount: 0 },
      importFallbackChecks: { maxCount: 0, target: 0 },
      modulepreload: { maxEntries: 0, maxBytes: 128 },
      cssImportant: { maxCount: 0 },
      ...metricOverrides,
    },
  };
}

test("isRustProductionFile 严格区分 crates/*/src 生产代码与测试文件", () => {
  assert.equal(isRustProductionFile("crates/elves-harness/src/lib.rs"), true);
  assert.equal(isRustProductionFile("crates/elves-core/src/gateway/mod.rs"), true);
  assert.equal(isRustProductionFile("crates/elves-harness/src/tests.rs"), false);
  assert.equal(isRustProductionFile("crates/elves-harness/src/antigravity/tests.rs"), false);
  assert.equal(isRustProductionFile("crates/elves-harness/src/foo_tests.rs"), false);
  assert.equal(isRustProductionFile("crates/elves-harness/src/test_support.rs"), false);
  assert.equal(isRustProductionFile("crates/elves-harness/src/tests/helpers.rs"), false);
  assert.equal(isRustProductionFile("crates/elves-core/tests/command_policy.rs"), false);
  assert.equal(isRustProductionFile("apps/elves/src-tauri/src/desktop.rs"), false);
});

test("Rust 词法与 #[cfg(test)] 剥离：覆盖注释、嵌套块注释、原始字符串、泛型字段与中间测试模块", () => {
  const sample = [
    "// #[cfg(test)] 行注释中的标记不得截断后续生产代码",
    '/* /* 嵌套块注释 #[cfg(test)] fn fake() { let _ = "_commentKey"; } */ */',
    'pub const NOTE: &str = "#[cfg(test)]";',
    "pub struct Demo {",
    "    #[cfg(test)]",
    "    pub(crate) test_map: HashMap<String, Value>,",
    "    pub(crate) prod_a: u32,",
    "}",
    "#[cfg(test)]",
    "#[allow(dead_code)]",
    "mod mid_tests {",
    "    fn huge_test_fn() {",
    '        let _brace_in_raw = r#"}"#;',
    "        let _brace_char = '}';",
    '        let _k = "_onlyInTestMod";',
    "    }",
    "}",
    "pub fn after_mid_tests(v: &mut Value) {",
    "    #[cfg(test)]",
    '    let _skip_stmt = "_onlyInTestStmt";',
    "    #[cfg(test)]",
    "    if true {",
    '        let _ = "_onlyInTestIf";',
    "    } else {",
    '        let _ = "_onlyInTestElse";',
    "    }",
    '    let _prod = "_realProdKey";',
    "}",
  ].join("\n");

  const tokens = stripRustProductionTokens(sample);
  const prodStrings = tokens.filter(t => t.kind === "string").map(t => t.value);
  assert.deepEqual(prodStrings, ["#[cfg(test)]", "_realProdKey"]);

  const fns = measureRustFunctions(tokens);
  assert.deepEqual(
    fns.map(f => f.name),
    ["after_mid_tests"],
  );
});

// 迁自 wsl_python.rs：保留 CLI 实参与嵌入脚本的正反例，不再在 Rust 测试里另写词法分析器。
test("Harness Python 仅放行 stdin 引导，不能借用上一条语句、同名方法或测试模块的豁免", async () => {
  const root = await mkdtemp(join(tmpdir(), "elves-stdin-"));
  try {
    const file = "crates/elves-harness/src/demo.rs";
    const valid = `
      static SCRIPT: CachedScript = CachedScript::new("ok.py", include_str!("dir/ok.py"));
      fn valid() {
        Claude::wsl_login_exec(&mut cmd, "python3");
        let bootstrap = SCRIPT.bootstrap();
        cmd.args(["-I", "-c", &bootstrap]);
        cmd.args(["python", "-c", &crate::wsl_python::build_stdin_bootstrap("demo.py")]);
        const BODY: &str = r#"{"python", "python3", "-c", "body"}"#;
      }
      #[cfg(test)] mod tests { fn sample() { cmd.args(["python3", "-c", SCRIPT]); } }
    `;
    const scan = async extra => {
      await writeText(root, file, valid + extra);
      return collectArchRatchetMetrics(root, {
        rustfmtRunner: noFormatIssues,
        frontendFormatRunner: noFormatIssues,
        collectDuplication: false,
        collectInlineMocks: false,
        requiredStdinScripts: ["ok.py"],
      }).wslPythonStdin;
    };
    assert.deepEqual(await scan(""), []);
    const invalid = [
      'cmd.args(["--exec", "python3", "-u", "-c", SCRIPT]);',
      `cmd.arg("python3").arg("-c").arg("import sys; print(1)");`,
      'Claude::wsl_login_exec(&mut cmd, "python3"); cmd.args(["-c", INLINE_SCRIPT]);',
      'cmd.args(["/usr/bin/python3", "-c", ABS_PATH_SCRIPT]);',
      'cmd.args(["/usr/local/bin/python3.12", "-u", "-c", PY312_SCRIPT]);',
      `cmd.arg("python3"); cmd.env("LONG","${"a".repeat(340)}"); cmd.args(["-c", FAR_SCRIPT]);`,
      'let boot = fake_helper.bootstrap(); cmd.args(["python3", "-c", &boot]);',
      'cmd.args(["python3", "-c", &evil.bootstrap()]);',
      'let a = CachedScript::new("ok.py", include_str!("ok.py")); let b = include_str!("bare.py");',
      '{ CachedScript::new("ok.py", include_str!("ok.py")) } let b = include_str!("after.py");',
      'let pair = (CachedScript::new("ok.py", include_str!("ok.py")), include_str!("tuple.py"));',
      'let a = CachedScript::new("ok.py", include_str!("ok.py")); { let b = include_str!("block.py"); }',
    ];
    const issues = await scan(invalid.map((body, index) => `fn bad${index}() { ${body} }`).join("\n"));
    assert.deepEqual(
      issues.map(issue => issue.split(" ")[0]),
      invalid.map((_, index) => `${file}:${valid.split("\n").length + index}`),
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("Rust 函数长度统计：覆盖多行签名、字符串内花括号、trait 声明与 501 行巨函数", () => {
  const src = [
    "pub trait Runner {",
    "    fn trait_decl_only(&self, x: i32) -> i32;",
    "}",
    "type Callback = fn(i32) -> i32;",
    "pub async fn multiline_sig(",
    "    a: &str,",
    "    b: usize,",
    ") -> Result<String, ()> {",
    "    // 注释中的 } 不应提前闭合",
    '    let s = r#"',
    "}",
    '"#;',
    '    Ok(format!("{a}{b}{s}"))',
    "}",
    makeFunctionLines("giant_prod_fn", 501),
    "#[cfg(test)]",
    "mod tests {",
    makeFunctionLines("giant_test_fn", 600),
    "}",
  ].join("\n");

  const tokens = stripRustProductionTokens(src);
  const fns = measureRustFunctions(tokens);
  assert.deepEqual(
    fns.map(f => ({ name: f.name, lines: f.lines })),
    [
      { name: "multiline_sig", lines: 10 },
      { name: "giant_prod_fn", lines: 501 },
    ],
  );
});

test("Rust 指标：跨行 as_object_mut/as_array_mut unwrap/expect、跨行错误子串判断", () => {
  const src = [
    "pub fn check(v: &mut Value, err: &anyhow::Error, steer_err: &str, detail: &str) {",
    "    // v.as_object_mut().unwrap();",
    "    let _m1 = v.as_object_mut().unwrap();",
    "    let _m2 = v",
    "        .as_array_mut()",
    "        // 跨行注释",
    '        .expect("should be array");',
    "    let _safe = v.as_object_mut().unwrap_or(&mut fallback);",
    '    let _str_fake = "x.as_object_mut().unwrap() err.contains(\\"x\\")";',
    "    let _e1 = err",
    "        .to_string()",
    "        .to_lowercase()",
    '        .contains("rate limit");',
    '    let _e2 = steer_err.to_string().contains("压缩");',
    '    let _e3 = detail.to_ascii_lowercase().as_str().contains("timeout");',
    '    // err.to_string().contains("commented out")',
    "}",
    "#[cfg(test)]",
    "mod tests {",
    "    fn t(v: &mut Value, e: &str) {",
    "        let _ = v.as_object_mut().unwrap();",
    '        let _ = e.to_lowercase().contains("boom");',
    "    }",
    "}",
  ].join("\n");

  const tokens = stripRustProductionTokens(src);
  const mutHits = countMutUnwrapOrExpect(tokens);
  assert.equal(mutHits.length, 2);

  const errHits = collectErrorTextSubstringChecks(tokens);
  assert.equal(errHits.length, 3);
  assert.deepEqual(
    errHits.map(h => h.needle),
    ["rate limit", "压缩", "timeout"],
  );
});

test("前端指标：export let 跨行/去注释、CSS !important 跨空格/去注释、modulepreload 标记区计数与字节总和", async () => {
  const jsSrc = [
    "// export let ignoredInLineComment = 1;",
    "/* export let ignoredInBlockComment = 2; */",
    'const text = "export let ignoredInString = 3;";',
    "const re = /export let ignoredInRegex/;",
    "export let singleLine = 1;",
    "export",
    "  let multiLine = 2;",
    "export const notLet = 3;",
  ].join("\n");
  assert.equal(countFrontendExportLet(jsSrc), 2);

  const cssSrc = ["/* 注释里的 !important 不得计入 */", '.a { color: red !important; content: "!important"; }', ".b { display: block ! IMPORTANT; }"].join(
    "\n",
  );
  assert.equal(countCssImportant(cssSrc), 2);

  const tempRoot = await mkdtemp(join(tmpdir(), "elves-arch-preload-"));
  try {
    await writeText(tempRoot, "assets/harness/core/a.js", "export const a = 1;\n");
    await writeText(tempRoot, "assets/harness/ui/b.js", "export const b = 22;\n");
    await writeText(
      tempRoot,
      "assets/harness/index.html",
      [
        "<!doctype html>",
        "<head>",
        '  <link rel="modulepreload" href="/outside.js">',
        `  ${MODULEPRELOAD_START_MARKER}`,
        '  <!-- <link rel="modulepreload" href="/commented.js"> -->',
        '  <link rel="modulepreload" href="/core/a.js">',
        '  <link href="/ui/b.js" rel="modulepreload">',
        `  ${MODULEPRELOAD_END_MARKER}`,
        "</head>",
      ].join("\n"),
    );
    const mp = measureModulepreload(tempRoot);
    assert.equal(mp.error, null);
    assert.equal(mp.entries, 2);
    assert.equal(mp.totalBytes, Buffer.byteLength("export const a = 1;\n") + Buffer.byteLength("export const b = 22;\n"));
  } finally {
    await rm(tempRoot, { recursive: true, force: true });
  }
});

test("测试读取前端 JS 源码文本：覆盖跨行调用、常量路径、薄封装、箭头封装与数组循环，排除注释与非 JS/临时目录", () => {
  const testSrc = [
    'import { readFile } from "node:fs/promises";',
    'import { readFileSync } from "node:fs";',
    'import path, { resolve } from "node:path";',
    'import { fileURLToPath } from "node:url";',
    'const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");',
    'const HARNESS_ROOT = resolve(import.meta.dirname, "../assets/harness");',
    "async function readHarnessAsset(relPath) {",
    '  return readFile(resolve(HARNESS_ROOT, relPath), "utf8");',
    "}",
    'const loadJs = rel => readFile(new URL(`../assets/harness/${rel}`, import.meta.url), "utf8");',
    "// readFile(new URL('../assets/harness/commented.js', import.meta.url), 'utf8')",
    'const s1 = await readFile(new URL("../assets/harness/core/a.js", import.meta.url), "utf8");',
    "const s2 = readFileSync(",
    '  path.join(repoRoot, "assets/harness/features/b.js"),',
    '  "utf8"',
    ");",
    'const s3 = await readHarnessAsset("ui/c.js");',
    'const s4 = await loadJs("ui/d.js");',
    'const nonJs1 = await readHarnessAsset("index.html");',
    "const nonJs2 = await readHarnessAsset(`themes/${themeFile}`);",
    'const rustSrc = await readFile(path.join(repoRoot, "crates/elves-harness/src/lib.rs"), "utf8");',
    "const tempRoot = await mkdtemp('/tmp/x-');",
    'const tempJs = await readFile(path.join(tempRoot, "assets/harness/fake.js"), "utf8");',
    'const batch = ["../assets/harness/e.js", "../assets/harness/f.js"];',
    "for (const rel of batch) {",
    '  await readFile(new URL(rel, import.meta.url), "utf8");',
    "}",
  ].join("\n");

  const hits = countTestHarnessJsSourceReads(testSrc, "scripts/sample.test.mjs");
  assert.deepEqual(
    hits.map(h => h.target),
    [
      "assets/harness/core/a.js",
      "assets/harness/features/b.js",
      "assets/harness/ui/c.js",
      "assets/harness/ui/d.js",
      "assets/harness/e.js",
      "assets/harness/f.js",
    ],
  );
});

test("端到端棘轮验证：干净夹具通过、加 501 行函数非零退出、--update 拒绝调高且支持单调收紧", async () => {
  const tempRoot = await mkdtemp(join(tmpdir(), "elves-arch-ratchet-e2e-"));
  try {
    await writeText(
      tempRoot,
      "crates/elves-harness/src/lib.rs",
      ["pub fn normal_fn(v: &mut Value) {", "    let _m = v.as_object_mut().unwrap();", "}"].join("\n") + "\n",
    );
    await writeText(tempRoot, "assets/harness/core/a.js", "export let stateA = 1;\nexport let stateB = 2;\n");
    await writeText(tempRoot, "assets/harness/vendor/lib.js", "export let vendorIgnored = 1;\n");
    await writeText(tempRoot, "assets/harness/management/assets/bundle.js", "export let ignoredBuildJs = 1;\n");
    await writeText(tempRoot, "assets/harness/management/assets/bundle.css", ".built { display: flex !important; }\n");
    await writeText(tempRoot, "assets/harness/demo.css", ".x { color: red !important; }\n.y { color: blue !important; }\n");
    await writeText(
      tempRoot,
      "assets/harness/index.html",
      `<!doctype html><head>${MODULEPRELOAD_START_MARKER}<link rel="modulepreload" href="/core/a.js">${MODULEPRELOAD_END_MARKER}</head>\n`,
    );
    await writeText(
      tempRoot,
      "scripts/legacy.test.mjs",
      'import { readFile } from "node:fs/promises";\nawait readFile(new URL("../assets/harness/core/a.js", import.meta.url), "utf8");\n',
    );

    const mockFmtOk = () => ({ ok: true, toolError: null, unformattedFiles: [] });
    const initMetrics = collectArchRatchetMetrics(tempRoot, {
      rustfmtRunner: mockFmtOk,
      frontendFormatRunner: mockFmtOk,
      collectDuplication: false,
    });

    const baselinePath = join(tempRoot, "scripts/arch-ratchets.json");
    const baselineDoc = {
      schemaVersion: 2,
      baselineCommit: "0000000000000000000000000000000000000000",
      measuredOnCleanArchive: true,
      measuredAt: "2026-12-11",
      metrics: {
        rustfmt: { maxUnformattedFiles: 0, target: 0 },
        frontendFormat: { maxUnformattedFiles: 0, target: 0 },
        rustFunctionsGte500: { maxCount: 0, target: 0 },
        rustFunctionsGte300: { maxCount: 0 },
        directInternalKeyAccess: {
          maxCount: initMetrics.directInternalKeyAccess.count,
          target: 0,
        },
        mutUnwrapOrExpect: { maxCount: initMetrics.mutUnwrapOrExpect.count, target: 0 },
        errorTextSubstringChecks: { maxCount: 0, adapterAllowlist: [], target: 0 },
        testHarnessJsSourceReads: {
          maxTotal: initMetrics.testHarnessJsSourceReads.total,
          maxByFile: initMetrics.testHarnessJsSourceReads.byFile,
        },
        frontendExportLet: { maxCount: initMetrics.frontendExportLet.count },
        importFallbackChecks: { maxCount: initMetrics.importFallbackChecks.count, target: 0 },
        modulepreload: {
          maxEntries: initMetrics.modulepreload.entries,
          maxBytes: initMetrics.modulepreload.totalBytes,
        },
        cssImportant: { maxCount: initMetrics.cssImportant.count },
      },
    };
    await writeText(tempRoot, "scripts/arch-ratchets.json", `${JSON.stringify(baselineDoc, null, 2)}\n`);

    // 1) 干净夹具应全部通过
    const okCode = runCli(["--root", tempRoot, "--baseline", baselinePath], {
      rustfmtRunner: mockFmtOk,
      frontendFormatRunner: mockFmtOk,
    });
    assert.equal(okCode, 0);

    // 2) 故意制造 501 行函数 -> 校验失败，--update 拒绝修改基线
    const beforeUpdateRaw = await readFile(baselinePath, "utf8");
    await writeText(tempRoot, "crates/elves-harness/src/giant.rs", `${makeFunctionLines("regressed_giant", 501)}\n`);
    const badMetrics = collectArchRatchetMetrics(tempRoot, {
      rustfmtRunner: mockFmtOk,
      frontendFormatRunner: mockFmtOk,
      collectDuplication: false,
    });
    const badEval = evaluateArchRatchets(badMetrics, baselineDoc);
    assert.equal(badEval.ok, false);
    assert.ok(badEval.violations.some(v => v.id === "rustFunctionsGte500"));

    const rejectUpdateCode = runCli(["--root", tempRoot, "--baseline", baselinePath, "--update"], {
      rustfmtRunner: mockFmtOk,
      frontendFormatRunner: mockFmtOk,
    });
    assert.equal(rejectUpdateCode, 1, "指标高于基线时 --update 必须拒绝写入并返回非零码");
    assert.equal(await readFile(baselinePath, "utf8"), beforeUpdateRaw, "拒绝更新后基线文件内容不得变化");

    // 3) 移除违规并改善多项指标 -> --update 仅调低基线
    await rm(join(tempRoot, "crates/elves-harness/src/giant.rs"));
    await writeText(tempRoot, "assets/harness/core/a.js", "export const stateA = 1;\n");
    await writeText(tempRoot, "assets/harness/demo.css", ".x { color: red !important; }\n");
    await writeText(tempRoot, "scripts/legacy.test.mjs", "export const clean = true;\n");

    const updateCode = runCli(["--root", tempRoot, "--baseline", baselinePath, "--update", "--commit", "1111111111111111111111111111111111111111"], {
      rustfmtRunner: mockFmtOk,
      frontendFormatRunner: mockFmtOk,
    });
    assert.equal(updateCode, 0);
    const updatedBaseline = JSON.parse(await readFile(baselinePath, "utf8"));
    assert.equal(updatedBaseline.baselineCommit, "1111111111111111111111111111111111111111");
    assert.equal(updatedBaseline.metrics.frontendExportLet.count, undefined);
    assert.equal(updatedBaseline.metrics.frontendExportLet.maxCount, 0);
    assert.equal(updatedBaseline.metrics.cssImportant.maxCount, 1);
    assert.equal(updatedBaseline.metrics.testHarnessJsSourceReads.maxTotal, 0);
    assert.deepEqual(updatedBaseline.metrics.testHarnessJsSourceReads.maxByFile, {});

    // 4) buildTightenedBaseline 再次执行在无变化时 changed=false
    const steadyMetrics = collectArchRatchetMetrics(tempRoot, {
      rustfmtRunner: mockFmtOk,
      frontendFormatRunner: mockFmtOk,
      collectDuplication: false,
    });
    const steady = buildTightenedBaseline(steadyMetrics, updatedBaseline);
    assert.equal(steady.ok, true);
    assert.equal(steady.changed, false);

    // 5) 真实子进程 CLI 在缺少 Cargo.toml 时以非零码退出（验证不会静默放行 fmt 异常）
    const cliProc = spawnHiddenSync(process.execPath, [scriptPath, "--root", tempRoot, "--baseline", baselinePath], {
      encoding: "utf8",
    });
    assert.notEqual(cliProc.status, 0);
    assert.match(cliProc.stdout, /未找到 Cargo\.toml/);
  } finally {
    await rm(tempRoot, { recursive: true, force: true });
  }
});

test("ARCH-R19 直接读写内部键：按 internal_keys.rs 常量名与键值计数，覆盖全写法、#[cfg(test)] 后生产函数、非表内字面量排除与 5 个豁免文件", () => {
  const internalKeysSrc = [
    '// 注释里的 pub const KEY_COMMENTED: &str = "_commented"; 不计入',
    'pub const KEY_A: &str = "_a";',
    'pub const KEY_B: &str = "_b";',
  ].join("\n");
  const defs = parseInternalKeyDefinitions(internalKeysSrc);
  assert.deepEqual([...defs.names].sort(), ["KEY_A", "KEY_B"]);
  assert.deepEqual([...defs.values].sort(), ["_a", "_b"]);

  const prodSrc = [
    "use elves_protocol_types::internal_keys::KEY_A;",
    "pub const LIST: &[&str] = &[KEY_A];",
    "const ALIAS_X: &str = KEY_A;",
    "#[cfg(test)]",
    "mod mid_tests {",
    "    use elves_protocol_types::internal_keys::KEY_A;",
    "    fn ignored(v: &mut Value) {",
    "        let _ = v[KEY_A].clone();",
    '        let _ = "_a";',
    "    }",
    "}",
    "pub fn after_mid_tests(v: &mut Value, m: &mut Map<String, Value>, k: &str) {",
    "    for item in [KEY_A] { m.remove(item); }",
    "    let _cmp = k == KEY_A;",
    "    let _arg = required(v, KEY_A);",
    "    let _path = internal_keys::KEY_A;",
    '    let _lit = "_a";',
    '    let _embed = r#"{"_b": 1, "_notInTable": 2}"#;',
    '    let _ignored_unknown = "_notInTable";',
    '    let _ignored_meta = "_meta";',
    '    let _ignored_default = "_default";',
    "    let _reg = RegOpenKeyExW(HKEY_CURRENT_USER, KEY_READ);",
    "}",
  ].join("\n");

  const tokens = stripRustProductionTokens(prodSrc);
  const hits = collectDirectInternalKeyAccess(tokens, "crates/elves-harness/src/demo.rs", { internalKeyDefs: defs });
  assert.deepEqual(
    hits.map(h => `${h.kind}:${h.key}`),
    [
      "const_ref:KEY_A",
      "const_ref:KEY_A",
      "const_ref:KEY_A",
      "const_ref:KEY_A",
      "const_ref:KEY_A",
      "const_ref:KEY_A",
      "const_ref:KEY_A",
      "literal:_a",
      "embedded_literal:_b",
    ],
  );

  // 仅 5 个指定模块豁免
  for (const exempt of [
    "crates/elves-protocol-types/src/internal_keys.rs",
    "crates/elves-protocol-types/src/item_ref.rs",
    "crates/elves-harness/src/item_ref.rs",
    "crates/elves-protocol-types/src/public_sanitize.rs",
    "crates/elves-harness/src/public_sanitize.rs",
  ]) {
    assert.deepEqual(collectDirectInternalKeyAccess(tokens, exempt, { internalKeyDefs: defs }), [], `${exempt} 必须豁免`);
  }
  assert.ok(
    collectDirectInternalKeyAccess(tokens, "crates/elves-harness/src/other_helper.rs", { internalKeyDefs: defs }).length > 0,
    "非豁免辅助模块必须计入违规",
  );
});

test("ARCH-R19 CLI 门禁拦截：每种违规写法单独注入均以非零码退出", async () => {
  const injectionCases = [
    { name: "循环变量", body: "pub fn f(m: &mut Map<String, Value>) { for k in [KEY_A] { m.remove(k); } }\n" },
    { name: "数组元素", body: "pub const KEYS: &[&str] = &[KEY_A];\n" },
    { name: "比较", body: "pub fn f(k: &str) -> bool { k == KEY_A }\n" },
    { name: "任意函数实参", body: "pub fn f(v: &Value) { required(v, KEY_A); }\n" },
    { name: "路径限定", body: "pub fn f() -> &'static str { internal_keys::KEY_A }\n" },
    { name: "use 导入", body: "use elves_protocol_types::internal_keys::KEY_A;\npub fn f() {}\n" },
    { name: "常量别名", body: "const X: &str = KEY_A;\npub fn f() -> &'static str { X }\n" },
    { name: "同值字符串字面量", body: 'pub fn f() -> &\'static str { "_a" }\n' },
    { name: "cfg(test) 后的生产函数", body: '#[cfg(test)]\nmod t { fn x() { let _ = KEY_A; } }\npub fn after() -> &\'static str { "_a" }\n' },
  ];

  const tempRoot = await mkdtemp(join(tmpdir(), "elves-r19-injections-"));
  try {
    await writeText(tempRoot, "crates/elves-protocol-types/src/internal_keys.rs", 'pub const KEY_A: &str = "_a";\n');
    await writeText(tempRoot, "assets/harness/core/a.js", "export const ok = 1;\n");
    await writeText(
      tempRoot,
      "assets/harness/index.html",
      `<!doctype html><head>${MODULEPRELOAD_START_MARKER}<link rel="modulepreload" href="/core/a.js">${MODULEPRELOAD_END_MARKER}</head>\n`,
    );

    const mockFmtOk = () => ({ ok: true, toolError: null, unformattedFiles: [] });
    const initMetrics = collectArchRatchetMetrics(tempRoot, {
      rustfmtRunner: mockFmtOk,
      frontendFormatRunner: mockFmtOk,
      collectDuplication: false,
    });
    assert.equal(initMetrics.directInternalKeyAccess.count, 0);

    const baselinePath = join(tempRoot, "scripts/arch-ratchets.json");
    const baselineDoc = createMinimalRatchetBaseline(
      {
        modulepreload: {
          maxEntries: initMetrics.modulepreload.entries,
          maxBytes: initMetrics.modulepreload.totalBytes + 128,
        },
      },
      "2026-12-12",
    );
    await writeText(tempRoot, "scripts/arch-ratchets.json", `${JSON.stringify(baselineDoc, null, 2)}\n`);
    assert.equal(runCli(["--root", tempRoot, "--baseline", baselinePath], { rustfmtRunner: mockFmtOk, frontendFormatRunner: mockFmtOk }), 0);

    for (const item of injectionCases) {
      await writeText(tempRoot, "crates/elves-harness/src/injected.rs", item.body);
      const code = runCli(["--root", tempRoot, "--baseline", baselinePath], {
        rustfmtRunner: mockFmtOk,
        frontendFormatRunner: mockFmtOk,
      });
      assert.equal(code, 1, `注入违规「${item.name}」必须被门禁拦截（非零退出）`);
    }

    // 值不在常量表里的下划线字面量不计入
    await writeText(tempRoot, "crates/elves-harness/src/injected.rs", 'pub fn clean() -> &\'static str { "_notInTable" }\n');
    assert.equal(runCli(["--root", tempRoot, "--baseline", baselinePath], { rustfmtRunner: mockFmtOk, frontendFormatRunner: mockFmtOk }), 0);
  } finally {
    await rm(tempRoot, { recursive: true, force: true });
  }
});

test("ARCH-R14 相对导入兜底：覆盖 typeof ns.fn、ns.fn?.() 与 export let 可空槽排除", async () => {
  const tempRoot = await mkdtemp(join(tmpdir(), "elves-r14-import-fallback-"));
  try {
    const depPath = join(tempRoot, "dep.js");
    const mainPath = join(tempRoot, "main.js");
    const depSrc = "export let nullableHook = null;\nexport function guardFn() { return true; }\n";
    const mainSrc = [
      'import * as ns from "./dep.js";',
      'import { guardFn, nullableHook } from "./dep.js";',
      "export function run(localCb) {",
      '  if (typeof ns.guardFn === "function") ns.guardFn();',
      '  if (typeof guardFn !== "function") return false;',
      "  ns.guardFn?.();",
      "  guardFn?.();",
      "  nullableHook?.();",
      '  if (typeof nullableHook === "function") nullableHook();',
      '  if (typeof localCb === "function") localCb();',
      "}",
    ].join("\n");
    await writeFile(depPath, depSrc, "utf8");
    await writeFile(mainPath, mainSrc, "utf8");

    const mutableMap = new Map([[depPath.replaceAll("\\", "/"), collectExportedLetNames(depSrc, tokenizeJs)]]);
    const hits = collectImportFallbackChecks(mainSrc, tokenizeJs, {
      fileAbsPath: mainPath,
      mutableExportsByAbsPath: mutableMap,
    });
    assert.deepEqual(
      hits.map(h => `${h.kind}:${h.expr}`),
      ['typeof:typeof ns.guardFn === "function"', 'typeof:typeof guardFn !== "function"', "optional_call:ns.guardFn?.(...)", "optional_call:guardFn?.(...)"],
    );
  } finally {
    await rm(tempRoot, { recursive: true, force: true });
  }
});

test("ARCH-R14 退役期限校验：过期日期、不高于当前版本与台账待退役行均判失败，不误报历史启用版本", async () => {
  const tempRoot = await mkdtemp(join(tmpdir(), "elves-r14-retire-"));
  try {
    await writeText(tempRoot, "Cargo.toml", '[workspace.package]\nversion = "0.1.3"\n');
    await writeText(
      tempRoot,
      "crates/demo/src/lib.rs",
      [
        "/// v2 明文自 v0.1.3 起启用。计划退役基准：在 v0.3.0 或正式发版满 90 天后删除。",
        "pub fn ok_v2() {}",
        "// 计划退役：v0.1.3 之前移除",
        "pub fn bad_ver() {}",
        "// 退役期限（v0.3.0 或 2026-06-30 前）",
        "pub fn bad_date() {}",
      ].join("\n") + "\n",
    );
    await writeText(tempRoot, "assets/harness/demo.js", "// 计划退役：2027-06-30 或 v0.4.0 前移除\nexport const ok = 1;\n");
    await writeText(tempRoot, "assets/harness/app/workspace-islands.js", "// 计划退役：2020-01-01 或 v0.0.1 前移除\nexport const built = 1;\n");
    await writeText(
      tempRoot,
      "docs/待跟进/架构优化方向索引.md",
      [
        "## 向后兼容代码退役清理台账",
        "| 兼容代码落点 | 作用范围 | 计划退役条件 | 状态 | 关联方向 |",
        "| --- | --- | --- | --- | --- |",
        "| `a.js` | 已清理 | v0.3.0 或 2026-06-30 前 | **已退役清理** | ARCH-R12 |",
        "| `b.js` | 仍保留 | v0.3.0 或 2026-06-30 前 | 待退役 | ARCH-R12 |",
        "| `c.js` | 仍保留 | v0.1.2 前移除 | 待退役 | ARCH-R12 |",
        "| `d.js` | 仍保留 | v0.3.0 或 2027-06-30 前 | 待退役 | ARCH-R12 |",
      ].join("\n") + "\n",
    );

    const res = collectRetirementDeadlines(tempRoot, {
      today: "2026-12-12",
      rustProductionFiles: [
        {
          absPath: join(tempRoot, "crates/demo/src/lib.rs"),
          relPath: "crates/demo/src/lib.rs",
        },
      ],
    });
    assert.equal(res.currentVersion, "0.1.3");
    assert.equal(res.count, 4);
    assert.ok(res.violations.some(v => v.source === "crates/demo/src/lib.rs" && v.reason.includes("v0.1.3")));
    assert.ok(res.violations.some(v => v.source === "crates/demo/src/lib.rs" && v.reason.includes("2026-06-30")));
    assert.ok(res.violations.some(v => v.source.includes("退役台账") && v.reason.includes("2026-06-30")));
    assert.ok(res.violations.some(v => v.source.includes("退役台账") && v.reason.includes("v0.1.2")));

    // 同步核验纳入 Git 的机器可读注册表 scripts/test-lifecycle-registry.json 到期版本与旧路径下线连带拦截
    await writeText(tempRoot, "scripts/legacy-coupled.test.mjs", "// coupled test\n");
    await writeText(
      tempRoot,
      "scripts/test-lifecycle-registry.json",
      JSON.stringify({
        schemaVersion: 1,
        entries: [
          {
            id: "REG-EXPIRED-VER",
            retireTrigger: { version: "0.1.3" },
            coupledTests: [],
          },
          {
            id: "REG-REMOVED-OLD-PATH",
            retireTrigger: { version: "0.9.0", orWhenRemoved: ["apps/deleted-old.ts"] },
            coupledTests: ["scripts/legacy-coupled.test.mjs"],
          },
        ],
      }),
    );
    const resWithReg = collectRetirementDeadlines(tempRoot, {
      today: "2026-12-12",
      rustProductionFiles: [
        {
          absPath: join(tempRoot, "crates/demo/src/lib.rs"),
          relPath: "crates/demo/src/lib.rs",
        },
      ],
    });
    assert.equal(resWithReg.registryCheckedEntries, 2);
    assert.equal(resWithReg.count, 6);
    assert.ok(resWithReg.violations.some(v => v.source.includes("REG-EXPIRED-VER") && v.reason.includes("v0.1.3")));
    assert.ok(resWithReg.violations.some(v => v.source.includes("REG-REMOVED-OLD-PATH") && v.reason.includes("legacy-coupled.test.mjs")));
  } finally {
    await rm(tempRoot, { recursive: true, force: true });
  }
});

test("ARCH-R18 前端格式化门禁：写入一行多语句后 check-arch-ratchets 非零退出，格式化后恢复通过", async () => {
  const repoRoot = resolve(import.meta.dirname, "..");
  const tempRoot = await mkdtemp(join(tmpdir(), "elves-r18-ratchet-fmt-"));
  try {
    await copyFile(join(repoRoot, "biome.json"), join(tempRoot, "biome.json"));
    await copyFile(join(repoRoot, ".gitignore"), join(tempRoot, ".gitignore"));
    await writeText(tempRoot, "assets/harness/core/a.js", "export const ok = 1;\n");
    await writeText(
      tempRoot,
      "assets/harness/index.html",
      `<!doctype html><head>${MODULEPRELOAD_START_MARKER}<link rel="modulepreload" href="/core/a.js">${MODULEPRELOAD_END_MARKER}</head>\n`,
    );
    await writeText(tempRoot, "scripts/sample.mjs", "export const value = 42;\n");

    const mockRustfmtOk = () => ({ ok: true, toolError: null, unformattedFiles: [] });
    const initMetrics = collectArchRatchetMetrics(tempRoot, {
      rustfmtRunner: mockRustfmtOk,
      collectDuplication: false,
    });
    assert.equal(initMetrics.frontendFormat.ok, true);
    assert.deepEqual(initMetrics.frontendFormat.unformattedFiles, []);

    const baselinePath = join(tempRoot, "scripts/arch-ratchets.json");
    const baselineDoc = createMinimalRatchetBaseline(
      {
        modulepreload: {
          maxEntries: initMetrics.modulepreload.entries,
          maxBytes: initMetrics.modulepreload.totalBytes + 128,
        },
      },
      "2026-12-12",
    );
    await writeText(tempRoot, "scripts/arch-ratchets.json", `${JSON.stringify(baselineDoc, null, 2)}\n`);

    assert.equal(runCli(["--root", tempRoot, "--baseline", baselinePath], { rustfmtRunner: mockRustfmtOk }), 0);

    // 写入一行多语句，必须被真实 Biome 门禁拦下（非零退出）
    await writeText(tempRoot, "assets/harness/core/a.js", "export const a = 1; export const b = 2;\n");
    const badCheck = runFrontendFormatCheck(tempRoot);
    assert.equal(badCheck.ok, false);
    assert.deepEqual(badCheck.unformattedFiles, ["assets/harness/core/a.js"]);
    assert.equal(runCli(["--root", tempRoot, "--baseline", baselinePath], { rustfmtRunner: mockRustfmtOk }), 1);

    // 经真实 Biome 格式化后必须恢复退出码 0
    const biomeBin = resolveBiomeBinary(tempRoot);
    assert.ok(biomeBin, "应能定位平台原生 Biome 可执行文件");
    const fmtRes = spawnHiddenSync(biomeBin, ["format", "--write", "assets/harness/core/a.js"], {
      cwd: tempRoot,
      encoding: "utf8",
    });
    assert.equal(fmtRes.status, 0);
    assert.equal(runCli(["--root", tempRoot, "--baseline", baselinePath], { rustfmtRunner: mockRustfmtOk }), 0);
  } finally {
    await rm(tempRoot, { recursive: true, force: true });
  }
});

test("ARCH-R20 生产 Rust 测试条件分叉数：计入 #[cfg(not(test))]、组合 cfg 与 cfg!(test)，排除测试文件与 #[cfg(test)] 块", async () => {
  const sample = [
    "// #[cfg(not(test))] 与 cfg!(test) 注释不计入",
    'const NOTE: &str = "#[cfg(not(test))] cfg!(test)";',
    "#[cfg(not(test))]",
    "pub fn prod_only() {}",
    "#[cfg(all(windows, not(test)))]",
    "pub fn windows_prod_only() {}",
    "pub fn runtime_branch() -> bool {",
    "    cfg!(test)",
    "}",
    "#[cfg(test)]",
    "mod tests {",
    "    #[cfg(not(test))]",
    "    fn ignored_inside_cfg_test() {}",
    "    fn ignored_macro() -> bool { cfg!(test) }",
    "}",
  ].join("\n");

  const tokens = stripRustProductionTokens(sample);
  const hits = collectRustProductionTestCfgForks(tokens, "crates/elves-harness/src/demo.rs");
  assert.deepEqual(
    hits.map(h => `${h.kind}:${h.expr}`),
    ["cfg_not_test:#[cfg(not(test))]", "cfg_not_test:#[cfg(all(windows,not(test)))]", "cfg_macro_test:cfg!(test)"],
  );

  // 端到端验证：测试文件不计入，生产文件新增 cfg(not(test)) 或 cfg!(test) 时 CLI 非零退出
  const tempRoot = await mkdtemp(join(tmpdir(), "elves-r20-cfg-forks-"));
  try {
    await writeText(tempRoot, "crates/elves-protocol-types/src/internal_keys.rs", 'pub const KEY_A: &str = "_a";\n');
    await writeText(tempRoot, "crates/elves-harness/src/tests/ignored_test.rs", "#[cfg(not(test))]\nfn ignored() { let _ = cfg!(test); }\n");
    await writeText(tempRoot, "crates/elves-harness/src/demo_tests.rs", "#[cfg(not(test))]\nfn ignored2() { let _ = cfg!(test); }\n");
    await writeText(tempRoot, "crates/elves-harness/src/lib.rs", "#[cfg(test)]\nmod t { fn x() { let _ = cfg!(test); } }\npub fn ok() {}\n");
    await writeText(tempRoot, "assets/harness/core/a.js", "export const ok = 1;\n");
    await writeText(
      tempRoot,
      "assets/harness/index.html",
      `<!doctype html><head>${MODULEPRELOAD_START_MARKER}<link rel="modulepreload" href="/core/a.js">${MODULEPRELOAD_END_MARKER}</head>\n`,
    );

    const mockFmtOk = () => ({ ok: true, toolError: null, unformattedFiles: [] });
    const initMetrics = collectArchRatchetMetrics(tempRoot, {
      rustfmtRunner: mockFmtOk,
      frontendFormatRunner: mockFmtOk,
      collectDuplication: false,
    });
    assert.equal(initMetrics.rustProductionTestCfgForks.count, 0, "测试文件与 #[cfg(test)] 块内不得计入");

    const baselinePath = join(tempRoot, "scripts/arch-ratchets.json");
    const baselineDoc = createMinimalRatchetBaseline({
      rustProductionTestCfgForks: { maxCount: 0 },
      modulepreload: {
        maxEntries: initMetrics.modulepreload.entries,
        maxBytes: initMetrics.modulepreload.totalBytes + 128,
      },
    });
    await writeText(tempRoot, "scripts/arch-ratchets.json", `${JSON.stringify(baselineDoc, null, 2)}\n`);
    assert.equal(runCli(["--root", tempRoot, "--baseline", baselinePath], { rustfmtRunner: mockFmtOk, frontendFormatRunner: mockFmtOk }), 0);

    // 注入 #[cfg(not(test))] 必须失败
    await writeText(tempRoot, "crates/elves-harness/src/lib.rs", "#[cfg(not(test))]\npub fn prod_fork() {}\n");
    assert.equal(runCli(["--root", tempRoot, "--baseline", baselinePath], { rustfmtRunner: mockFmtOk, frontendFormatRunner: mockFmtOk }), 1);

    // 注入 cfg!(test) 必须失败
    await writeText(tempRoot, "crates/elves-harness/src/lib.rs", "pub fn prod_fork() -> bool { cfg!(test) }\n");
    assert.equal(runCli(["--root", tempRoot, "--baseline", baselinePath], { rustfmtRunner: mockFmtOk, frontendFormatRunner: mockFmtOk }), 1);
  } finally {
    await rm(tempRoot, { recursive: true, force: true });
  }
});

test("ARCH-R23 重复行数门禁：temp 临时目录放两份相同 10 行块计入指标，再加一份副本门禁非零退出", async () => {
  const repoRoot = resolve(import.meta.dirname, "..");
  const tempBase = join(repoRoot, "temp");
  await mkdir(tempBase, { recursive: true });
  const tempRoot = await mkdtemp(join(tempBase, "elves-r23-dup-"));
  try {
    assert.ok(resolveJscpdEntry(tempRoot), "应能定位已安装的 jscpd 入口");
    const duplicatedTenLines = [
      "export function computeScopedDigest(records, weight, offset, ceiling) {",
      "  let accumulator = Number(offset) || 0;",
      "  for (const item of records) {",
      "    const score = (Number(item.value) * weight + accumulator) % ceiling;",
      "    accumulator = score > 0 ? score + item.priority : ceiling - item.priority;",
      "  }",
      "  const bounded = Math.max(0, Math.min(ceiling, accumulator));",
      "  const ratio = ceiling > 0 ? bounded / ceiling : 0;",
      "  return { total: bounded, ratio, count: records.length };",
      "}",
    ].join("\n");

    await writeText(tempRoot, "crates/elves-protocol-types/src/internal_keys.rs", 'pub const KEY_R23: &str = "_r23";\n');
    await writeText(
      tempRoot,
      "crates/elves-harness/src/runtime_contexts.rs",
      [
        "pub(crate) struct DupCtx {",
        "    alpha: u32,",
        "    beta: u64,",
        "}",
        "impl DupCtx {",
        "    pub(crate) fn sum(&self) -> u64 { self.alpha as u64 + self.beta }",
        "}",
      ].join("\n") + "\n",
    );
    await writeText(
      tempRoot,
      "crates/elves-harness/src/tests.rs",
      ["fn sample_rust_test() {", "    let left = 11;", "    let right = 31;", "    let sum = left + right;", "    assert_eq!(sum, 42);", "}"].join("\n") +
        "\n",
    );
    await writeText(tempRoot, "apps/elves/src-tauri/src/lib.rs", "pub fn desktop_stub() -> u32 { 1 }\n");
    await writeText(tempRoot, "apps/elves-manager/src-tauri/src/lib.rs", "pub fn manager_stub() -> u32 { 2 }\n");
    await writeText(
      tempRoot,
      "scripts/sample.test.mjs",
      [
        "export function uniqueTestHelper(seed) {",
        "  const first = seed + 13;",
        "  const second = first * 3;",
        "  const third = second - 7;",
        "  return third;",
        "}",
      ].join("\n") + "\n",
    );
    await writeText(tempRoot, "assets/harness/core/dup-a.js", `${duplicatedTenLines}\n`);
    await writeText(tempRoot, "assets/harness/core/dup-b.js", `${duplicatedTenLines}\n`);
    await writeText(
      tempRoot,
      "apps/elves-workspace/src/unique-ts.ts",
      [
        "export function uniqueWorkspaceHelper(seed: number): number {",
        "  const step1 = seed * 3 + 7;",
        "  const step2 = step1 - 5;",
        "  const step3 = step2 * 2;",
        "  return step3 + 1;",
        "}",
      ].join("\n") + "\n",
    );
    await writeText(
      tempRoot,
      "packages/elves-ui/src/unique-ui.tsx",
      [
        "export function UniqueUiBox(props: { label: string }): string {",
        "  const trimmed = props.label.trim();",
        "  const prefix = trimmed.length > 0 ? trimmed : 'empty';",
        "  const suffix = String(prefix.length);",
        "  return `${prefix}:${suffix}`;",
        "}",
      ].join("\n") + "\n",
    );
    await writeText(
      tempRoot,
      "assets/harness/index.html",
      `<!doctype html><head>${MODULEPRELOAD_START_MARKER}<link rel="modulepreload" href="/core/dup-a.js">${MODULEPRELOAD_END_MARKER}</head>\n`,
    );

    const dupInit = runDuplicationCheck(tempRoot);
    assert.equal(dupInit.ok, true, `首次五范围 jscpd 应成功：${dupInit.toolError}`);
    const initialFrontendDup = dupInit.byScope["frontend-prod"].duplicatedLines;
    assert.ok(initialFrontendDup >= 9, `两份相同 10 行代码块必须计入前端生产重复行数，实得 ${initialFrontendDup}`);
    assert.equal(dupInit.byScope["frontend-ts-prod"].duplicatedLines, 0);
    assert.equal(dupInit.byScope["frontend-test"].duplicatedLines, 0);
    assert.equal(dupInit.byScope["rust-prod"].duplicatedLines, 0);
    assert.equal(dupInit.byScope["rust-test"].duplicatedLines, 0);

    const mockFmtOk = () => ({ ok: true, toolError: null, unformattedFiles: [] });
    const preloadStats = measureModulepreload(tempRoot);
    const baselinePath = join(tempRoot, "scripts/arch-ratchets.json");
    const r23Baseline = createMinimalRatchetBaseline({
      rustProductionTestCfgForks: { maxCount: 0 },
      modulepreload: { maxEntries: preloadStats.entries, maxBytes: preloadStats.totalBytes + 128 },
      duplicatedLines: {
        maxByScope: {
          "frontend-prod": initialFrontendDup,
          "frontend-ts-prod": 0,
          "frontend-test": 0,
          "rust-prod": 0,
          "rust-test": 0,
        },
      },
    });
    await writeText(tempRoot, "scripts/arch-ratchets.json", `${JSON.stringify(r23Baseline, null, 2)}\n`);

    // 复用同一未改动目录的四范围结果；增加第三份副本后再触发真实 jscpd。
    assert.equal(
      runCli(["--root", tempRoot, "--baseline", baselinePath], {
        rustfmtRunner: mockFmtOk,
        frontendFormatRunner: mockFmtOk,
        duplicationRunner: () => dupInit,
      }),
      0,
    );

    // 再加一份相同副本，重复行数上升，门禁必须以非零码退出且 --update 必须拒绝调高；
    // 通过不传 duplicationRunner 的真实 runCli 端到端触发四范围 jscpd 并核对生成的真实报告，避免再重复跑 4 次 jscpd 子进程。
    await writeText(tempRoot, "assets/harness/core/dup-c.js", `${duplicatedTenLines}\n`);
    const quickArgs = ["--quick", "--root", tempRoot, "--baseline", baselinePath];
    assert.throws(() => runCli([...quickArgs, "--update"]), /--update/);
    assert.equal(
      runCli(quickArgs, { rustfmtRunner: mockFmtOk, frontendFormatRunner: mockFmtOk, duplicationRunner: () => assert.fail("快检不得执行 jscpd") }),
      0,
    );
    assert.equal(runCli(["--root", tempRoot, "--baseline", baselinePath], { rustfmtRunner: mockFmtOk, frontendFormatRunner: mockFmtOk }), 1);
    const afterProdReport = JSON.parse(await readFile(join(tempRoot, "temp/jscpd/frontend-prod/jscpd-report.json"), "utf8"));
    const afterFrontendDup = afterProdReport?.statistics?.total?.duplicatedLines ?? 0;
    assert.ok(afterFrontendDup > initialFrontendDup, `增加第三份副本后重复行数必须高于基线 ${initialFrontendDup}，实得 ${afterFrontendDup}`);
    const dupAfterCopy = {
      ok: true,
      toolError: null,
      byScope: {
        ...dupInit.byScope,
        "frontend-prod": {
          ...dupInit.byScope["frontend-prod"],
          duplicatedLines: afterFrontendDup,
        },
      },
    };
    assert.equal(
      runCli(["--update", "--root", tempRoot, "--baseline", baselinePath], {
        rustfmtRunner: mockFmtOk,
        frontendFormatRunner: mockFmtOk,
        duplicationRunner: () => dupAfterCopy,
      }),
      1,
    );
  } finally {
    await rm(tempRoot, { recursive: true, force: true });
  }
});

const noFormatIssues = () => ({ ok: true, toolError: null, unformattedFiles: [] });

function evaluateDuplicateLockItems(root, options = {}) {
  const baseline = createMinimalRatchetBaseline({ duplicateLock: { maxViolations: 0, target: 0 } });
  const metrics = collectArchRatchetMetrics(root, {
    rustfmtRunner: noFormatIssues,
    frontendFormatRunner: noFormatIssues,
    collectDuplication: false,
    collectDuplicateLock: true,
    ...options,
  });
  return evaluateArchRatchets(metrics, baseline).items.filter(item => item.id.startsWith("duplicateLock:"));
}

test("ARCH-R32 重复实现锁定：真实 ast-grep 命中被重新定义的共用函数，删除副本后归零", async () => {
  const repoRoot = resolve(import.meta.dirname, "..");
  await mkdir(join(repoRoot, "temp"), { recursive: true });
  const tempRoot = await mkdtemp(join(repoRoot, "temp", "elves-r32-lock-"));
  try {
    await cp(join(repoRoot, "sgconfig.yml"), join(tempRoot, "sgconfig.yml"));
    await cp(join(repoRoot, "scripts/dup-tools/ast-grep"), join(tempRoot, "scripts/dup-tools/ast-grep"), { recursive: true });
    await writeText(tempRoot, "crates/elves-core/src/lib.rs", "pub fn now_ms() -> u64 {\n    0\n}\n");
    await writeText(tempRoot, "crates/elves-harness/src/caller.rs", "pub fn stamp() -> u64 {\n    elves_core::now_ms()\n}\n");
    await writeText(tempRoot, "assets/harness/ui/ok.js", 'import { escapeHtml } from "../format.js";\nexport const label = escapeHtml("ok");\n');

    const clean = runDuplicateLockCheck(tempRoot);
    assert.equal(clean.ok, true, clean.toolError);
    assert.equal(clean.violations.length, 0);
    assert.equal(clean.ruleTests.ok, true, clean.ruleTests.summary);
    assert.deepEqual(
      evaluateDuplicateLockItems(tempRoot).map(item => item.ok),
      [true, true],
    );

    const jsCopy = "assets/harness/features/copy.js";
    const tsCopy = "apps/elves-workspace/src/copy.ts";
    const rustCopy = "crates/elves-harness/src/copy.rs";
    await writeText(tempRoot, jsCopy, 'export function escapeHtml(value) {\n  return String(value ?? "");\n}\n');
    await writeText(tempRoot, tsCopy, 'export function escapeHtml(value: string): string {\n  return String(value ?? "");\n}\n');
    await writeText(tempRoot, rustCopy, "fn now_ms() -> u64 {\n    1\n}\n");
    const dirty = runDuplicateLockCheck(tempRoot);
    assert.deepEqual(dirty.violations.map(v => `${v.ruleId} ${v.file}:${v.line}`).sort(), [
      `js-lock-format ${jsCopy}:1`,
      `rust-lock-elves-core ${rustCopy}:1`,
      `ts-lock-format ${tsCopy}:1`,
    ]);
    const [violationItem, ruleTestItem] = evaluateDuplicateLockItems(tempRoot);
    assert.equal(violationItem.ok, false);
    assert.ok(violationItem.details.some(line => line.includes(jsCopy)));
    assert.ok(violationItem.details.some(line => line.includes(tsCopy)));
    assert.equal(ruleTestItem.ok, true);

    await rm(join(tempRoot, jsCopy));
    await rm(join(tempRoot, tsCopy));
    await rm(join(tempRoot, rustCopy));
    assert.equal(runDuplicateLockCheck(tempRoot).violations.length, 0);
  } finally {
    await rm(tempRoot, { recursive: true, force: true });
  }
});

test("ARCH-R32 重复实现锁定：命中、规则单测失败与执行异常都按违规处理，基线未登记时不采集", async () => {
  const tempRoot = await mkdtemp(join(tmpdir(), "elves-r32-eval-"));
  try {
    const hit = { ruleId: "js-no-redefine-shared-helpers", severity: "error", file: "assets/harness/a.js", line: 3, text: "function pad2() {}" };
    const runner = result => () => ({ ok: true, toolError: null, violations: [], ruleTests: { ok: true, summary: "" }, ...result });
    const okFlags = lockRunner => evaluateDuplicateLockItems(tempRoot, { lockRunner }).map(item => item.ok);

    assert.deepEqual(okFlags(runner({})), [true, true]);
    assert.deepEqual(okFlags(runner({ violations: [hit] })), [false, true]);
    assert.deepEqual(okFlags(runner({ ruleTests: { ok: false, summary: "FAIL js-no-redefine-shared-helpers" } })), [true, false]);

    const broken = evaluateDuplicateLockItems(tempRoot, { lockRunner: runner({ ok: false, toolError: "未找到 ast-grep 可执行入口" }) });
    assert.equal(broken.length, 1, "工具执行异常时只报告一项，不再追加规则单测项");
    assert.equal(broken[0].ok, false);
    assert.ok(broken[0].details.some(line => line.includes("未找到 ast-grep")));

    const withoutBaseline = collectArchRatchetMetrics(tempRoot, {
      rustfmtRunner: noFormatIssues,
      frontendFormatRunner: noFormatIssues,
      collectDuplication: false,
    });
    assert.equal(withoutBaseline.duplicateLock, null, "未显式开启时不得运行 ast-grep");
    const plainBaseline = createMinimalRatchetBaseline();
    assert.equal(
      evaluateArchRatchets(withoutBaseline, plainBaseline).items.some(item => item.id.startsWith("duplicateLock:")),
      false,
    );
  } finally {
    await rm(tempRoot, { recursive: true, force: true });
  }
});

test("ARCH-R30 前端测试内联模拟数：TypeScript AST 精准归并 ./ 与 ../ 键、排除非对象字面量与注释，并支持单调收紧与超线拦截", async () => {
  const tempRoot = await mkdtemp(join(tmpdir(), "elves-r30-inline-mocks-"));
  try {
    await writeText(tempRoot, "crates/elves-protocol-types/src/internal_keys.rs", 'pub const KEY_R30: &str = "_r30";\n');
    await writeText(tempRoot, "assets/harness/index.html", `<!doctype html><head>${MODULEPRELOAD_START_MARKER}${MODULEPRELOAD_END_MARKER}</head>\n`);
    await writeText(
      tempRoot,
      "scripts/sample-inline.test.mjs",
      [
        '// 注释中的 "ui/dom.js": { fake: 1 } 不得计入',
        "const sharedStub = () => ({ ok: true });",
        "const mocks = {",
        '  "./ui/dom.js": { el: () => null },',
        '  "../ui/dom.js": { el: () => null },',
        '  "/features/api.js": { api: async () => ({}) },',
        '  "custom/helper.js": { run: () => 1 },',
        "  // 值非对象字面量（函数调用/标识符）与非 .js 键不得计入",
        '  "ui/icons.js": sharedStub(),',
        '  "ui/notice.js": sharedStub,',
        '  "styles/theme.css": { raw: "" },',
        "};",
        "export default mocks;",
      ].join("\n") + "\n",
    );
    await writeText(
      tempRoot,
      "scripts/harness-ui-state/01-sample.case.mjs",
      ["const extra = { [`ui/popup.js`]: { showPopupMenu: () => {} } };", "export default extra;"].join("\n") + "\n",
    );
    // 非 .test.mjs 的普通辅助脚本不在扫描范围内
    await writeText(tempRoot, "scripts/non-test-helper.mjs", 'export const ignored = { "ui/dom.js": { ignored: true } };\n');

    const measured = measureFrontendTestInlineMocks(tempRoot);
    assert.equal(measured.ok, true);
    assert.equal(measured.total, 5, "应精确统计 5 处内联对象字面量模拟");
    assert.equal(measured.byModule["ui/dom.js"], 2, "./ui/dom.js 与 ../ui/dom.js 必须归并到 ui/dom.js");
    assert.equal(measured.byModule["features/api.js"], 1);
    assert.equal(measured.byModule["ui/popup.js"], 1);
    assert.equal(measured.byModule["custom/helper.js"], 1);
    assert.equal(measured.byModule["ui/icons.js"], undefined);
    assert.equal(measured.top10Total, 4, "前 10 模块应计入 ui/dom.js(2) + features/api.js(1) + ui/popup.js(1) = 4");

    const baselinePath = join(tempRoot, "scripts/arch-ratchets.json");
    const baseline = createMinimalRatchetBaseline({
      rustProductionTestCfgForks: { maxCount: 0 },
      frontendTestInlineMocks: {
        maxTotal: 5,
        maxTop10Total: 4,
        top10Modules: [...TOP10_INLINE_MOCK_MODULES],
      },
    });
    await writeText(tempRoot, "scripts/arch-ratchets.json", `${JSON.stringify(baseline, null, 2)}\n`);

    const commonOpts = { rustfmtRunner: noFormatIssues, frontendFormatRunner: noFormatIssues, collectDuplication: false, collectDuplicateLock: false };
    assert.equal(runCli(["--root", tempRoot, "--baseline", baselinePath], commonOpts), 0);

    // 注入 1 处新的内联模拟 -> 校验与 --update 均须返回非零退出码
    await writeText(
      tempRoot,
      "scripts/harness-ui-state/01-sample.case.mjs",
      ['const extra = { "ui/popup.js": { showPopupMenu: () => {} }, "ui/button.js": { createButton: () => ({}) } };', "export default extra;"].join("\n") +
        "\n",
    );
    assert.equal(runCli(["--root", tempRoot, "--baseline", baselinePath], commonOpts), 1);
    assert.equal(runCli(["--update", "--root", tempRoot, "--baseline", baselinePath], commonOpts), 1);

    // 删除内联模拟 -> --update 必须单调收紧 maxTotal 与 maxTop10Total
    await writeText(tempRoot, "scripts/harness-ui-state/01-sample.case.mjs", "export default {};\n");
    assert.equal(runCli(["--update", "--root", tempRoot, "--baseline", baselinePath], commonOpts), 0);
    const tightened = JSON.parse(await readFile(baselinePath, "utf8"));
    assert.equal(tightened.metrics.frontendTestInlineMocks.maxTotal, 4);
    assert.equal(tightened.metrics.frontendTestInlineMocks.maxTop10Total, 3);
  } finally {
    await rm(tempRoot, { recursive: true, force: true });
  }
});

test("ARCH-R39 S2-2 mockModules 重度单模块覆盖监控：按 >=8 行或 >=4 属性计数、归并短名到前 10 模块，超线拦截并拒绝 --update，删回通过", async () => {
  const tempRoot = await mkdtemp(join(tmpdir(), "elves-r39-heavy-overrides-"));
  try {
    await writeText(tempRoot, "crates/elves-protocol-types/src/internal_keys.rs", 'pub const KEY_R39: &str = "_r39";\n');
    await writeText(tempRoot, "assets/harness/index.html", `<!doctype html><head>${MODULEPRELOAD_START_MARKER}${MODULEPRELOAD_END_MARKER}</head>\n`);

    const baseSampleLines = [
      "// 注释中的 mockModules([], { dom: { a: 1, b: 2, c: 3, d: 4 } }) 不得计入",
      "const externalObj = () => ({ a: 1, b: 2, c: 3, d: 4 });",
      "export const fixtures = mockModules(['notice'], {",
      "  // 轻度覆盖（<8 行且 <4 属性）与非对象字面量、非 .js 键不得计入",
      "  icons: { icon: () => 'ok', raw: true },",
      "  popup: externalObj(),",
      "  'styles/theme.css': { a: 1, b: 2, c: 3, d: 4 },",
      "  // 命中规则 1：跨 8 行（属性数仅 1）-> 归并到 ui/dom.js（Top10）",
      "  dom: {",
      "    el: () => {",
      "      const a = 1;",
      "      const b = 2;",
      "      const c = 3;",
      "      return a + b + c;",
      "    },",
      "  },",
      "  // 命中规则 2：单行 4 属性（行数仅 1）-> 归并到 core/state.js（Top10）",
      "  coreState: { session: null, getBusy: () => false, setBusy: () => {}, setSession: () => {} },",
      "  // 命中规则 2（省略 .js 模块路径）：归并到 custom/helper.js（非 Top10）",
      "  './custom/helper': { a: 1, b: 2, c: 3, d: 4 },",
      "});",
    ].join("\n");
    const samplePath = "scripts/sample-heavy-overrides.test.mjs";
    await writeText(tempRoot, samplePath, `${baseSampleLines}\n`);

    const measured = measureFrontendTestInlineMocks(tempRoot);
    assert.equal(measured.ok, true);
    assert.equal(measured.total, 0, "R30 原 .js 内联模拟口径不得受 mockModules 短名/无 .js 路径覆盖影响");
    assert.equal(measured.top10Total, 0);
    assert.equal(measured.heavyOverrideTotal, 3, "应精确统计 3 处重度单模块覆盖");
    assert.equal(measured.heavyOverrideByModule["ui/dom.js"], 1);
    assert.equal(measured.heavyOverrideByModule["core/state.js"], 1);
    assert.equal(measured.heavyOverrideByModule["custom/helper.js"], 1);
    assert.equal(measured.heavyOverrideByModule["ui/icons.js"], undefined);
    assert.equal(measured.heavyOverrideTop10Total, 2, "前 10 高频模块应计入 ui/dom.js(1) + core/state.js(1) = 2");

    const baselinePath = join(tempRoot, "scripts/arch-ratchets.json");
    const baseline = createMinimalRatchetBaseline({
      rustProductionTestCfgForks: { maxCount: 0 },
      frontendTestInlineMocks: {
        maxTotal: 0,
        maxTop10Total: 0,
        maxHeavyOverrideTotal: 3,
        maxHeavyOverrideTop10Total: 2,
        top10Modules: [...TOP10_INLINE_MOCK_MODULES],
      },
    });
    await writeText(tempRoot, "scripts/arch-ratchets.json", `${JSON.stringify(baseline, null, 2)}\n`);

    const commonOpts = { rustfmtRunner: noFormatIssues, frontendFormatRunner: noFormatIssues, collectDuplication: false, collectDuplicateLock: false };
    assert.equal(runCli(["--root", tempRoot, "--baseline", baselinePath], commonOpts), 0);

    // 塞入 1 个 ≥4 属性的 api 覆盖对象 -> 门禁非零退出并拒绝 --update
    const injectedByProps = [
      baseSampleLines,
      "export const extraProps = mockModules(['dom'], {",
      "  api: { api: async () => ({}), a: 1, b: 2, c: 3 },",
      "});",
    ].join("\n");
    await writeText(tempRoot, samplePath, `${injectedByProps}\n`);
    assert.equal(runCli(["--root", tempRoot, "--baseline", baselinePath], commonOpts), 1);
    assert.equal(runCli(["--update", "--root", tempRoot, "--baseline", baselinePath], commonOpts), 1);
    const unchangedAfterProps = JSON.parse(await readFile(baselinePath, "utf8"));
    assert.equal(unchangedAfterProps.metrics.frontendTestInlineMocks.maxHeavyOverrideTotal, 3);
    assert.equal(unchangedAfterProps.metrics.frontendTestInlineMocks.maxHeavyOverrideTop10Total, 2);

    // 塞入 1 个 ≥8 行（属性仅 1 个）的 button 覆盖对象 -> 同样非零退出并拒绝 --update
    const injectedByLines = [
      baseSampleLines,
      "export const extraLines = mockModules([], {",
      "  button: {",
      "    createButton: () => {",
      "      const step1 = 1;",
      "      const step2 = 2;",
      "      const step3 = 3;",
      "      return step1 + step2 + step3;",
      "    },",
      "  },",
      "});",
    ].join("\n");
    await writeText(tempRoot, samplePath, `${injectedByLines}\n`);
    assert.equal(runCli(["--root", tempRoot, "--baseline", baselinePath], commonOpts), 1);
    assert.equal(runCli(["--update", "--root", tempRoot, "--baseline", baselinePath], commonOpts), 1);

    // 删回注入的重度覆盖 -> 门禁恢复通过
    await writeText(tempRoot, samplePath, `${baseSampleLines}\n`);
    assert.equal(runCli(["--root", tempRoot, "--baseline", baselinePath], commonOpts), 0);

    // 减少重度覆盖 -> --update 单调收紧 maxHeavyOverrideTotal 与 maxHeavyOverrideTop10Total
    await writeText(
      tempRoot,
      samplePath,
      "export const slim = mockModules(['dom'], { coreState: { session: null, getBusy: () => false, setBusy: () => {}, setSession: () => {} } });\n",
    );
    assert.equal(runCli(["--update", "--root", tempRoot, "--baseline", baselinePath], commonOpts), 0);
    const tightened = JSON.parse(await readFile(baselinePath, "utf8"));
    assert.equal(tightened.metrics.frontendTestInlineMocks.maxHeavyOverrideTotal, 1);
    assert.equal(tightened.metrics.frontendTestInlineMocks.maxHeavyOverrideTop10Total, 1);

    // 终审补强：moduleLoader(...) 派生调用（loadFixture / openModules / 别名导入）重度覆盖同样拦截与收紧
    const loaderSample = [
      "import { moduleLoader as makeLoader } from './modules.mjs';",
      "const loadFixture = makeLoader(create, reg);",
      "const openModules = moduleLoader(create, reg);",
      "export const a = loadFixture(['icons'], { dom: { element: () => ({}), text: () => '', clear: () => {}, mount: () => {} }, icons: { icon: () => ({}) } });",
      "export const b = openModules([], { 'custom/foo': { f1: () => 1, f2: () => 2, f3: () => 3, f4: () => 4 } });",
    ].join("\n");
    await writeText(tempRoot, samplePath, `${loaderSample}\n`);
    const loaderMeasured = measureFrontendTestInlineMocks(tempRoot);
    assert.equal(loaderMeasured.heavyOverrideTotal, 0);
    assert.equal(loaderMeasured.loaderHeavyOverrideTotal, 2, "应统计 loadFixture 与 openModules 两处重度单模块覆盖");
    assert.equal(loaderMeasured.loaderHeavyOverrideTop10Total, 1, "前 10 模块应仅计入 ui/dom.js(1)");
    const loaderBaseline = {
      ...baseline,
      metrics: {
        ...baseline.metrics,
        frontendTestInlineMocks: {
          maxTotal: 0,
          maxTop10Total: 0,
          maxHeavyOverrideTotal: 0,
          maxHeavyOverrideTop10Total: 0,
          maxLoaderHeavyOverrideTotal: 2,
          maxLoaderHeavyOverrideTop10Total: 1,
          top10Modules: [...TOP10_INLINE_MOCK_MODULES],
        },
      },
    };
    await writeText(tempRoot, "scripts/arch-ratchets.json", `${JSON.stringify(loaderBaseline, null, 2)}\n`);
    assert.equal(runCli(["--root", tempRoot, "--baseline", baselinePath], commonOpts), 0);
    await writeText(
      tempRoot,
      samplePath,
      `${loaderSample}\nexport const c = loadFixture([], { notice: { notice: () => {}, warn: () => {}, clear: () => {}, reset: () => {} } });\n`,
    );
    assert.equal(runCli(["--root", tempRoot, "--baseline", baselinePath], commonOpts), 1, "moduleLoader 派生重度覆盖增加须拦截");
    assert.equal(runCli(["--update", "--root", tempRoot, "--baseline", baselinePath], commonOpts), 1);
    await writeText(
      tempRoot,
      samplePath,
      "import { moduleLoader } from './modules.mjs';\nconst loadFixture = moduleLoader(create, reg);\nexport const d = loadFixture([], { 'custom/foo': { f1: () => 1, f2: () => 2, f3: () => 3, f4: () => 4 } });\n",
    );
    assert.equal(runCli(["--update", "--root", tempRoot, "--baseline", baselinePath], commonOpts), 0);
    const tightenedLoader = JSON.parse(await readFile(baselinePath, "utf8"));
    assert.equal(tightenedLoader.metrics.frontendTestInlineMocks.maxLoaderHeavyOverrideTotal, 1);
    assert.equal(tightenedLoader.metrics.frontendTestInlineMocks.maxLoaderHeavyOverrideTop10Total, 0);
  } finally {
    await rm(tempRoot, { recursive: true, force: true });
  }
});

test("walkAst 必须遍历对象属性值与类方法体：检出嵌套违规、嵌套/括号内联 mock、mockModules 别名与可选链调用，且 parseJsAst 不吞语法错", async () => {
  const runtime = resolveHarnessAstRuntime(resolve(import.meta.dirname, "../package.json"));
  assert.ok(runtime, "应成功加载 harness AST 运行时");

  // 1) parseJsAst 遇真实语法错误必须默认抛错，不得静默吞错
  assert.throws(() => parseJsAst(runtime, "broken.mjs", "export const x = ;"), /JS\/MJS AST 解析失败/);
  const tolerated = parseJsAst(runtime, "broken.mjs", "export const x = ;", { allowErrors: true });
  assert.ok(tolerated.errors.length > 0, "allowErrors: true 时应完整暴露 errors");

  // 2) 嵌套在对象属性值、对象方法与类方法体/类字段中的架构违规必须被 walkAst 检出
  const nestedViolationSource = [
    "export const host = {",
    '  renderIcon: () => icon("missing_nested_icon"),',
    "  run() {",
    '    return mutate("forged_nested_action");',
    "  },",
    "};",
    "export class PanelHost {",
    "  focusNow() {",
    "    prompt.focus();",
    "  }",
    "}",
  ].join("\n");
  const contractFindings = validateStaticArchitectureContracts(new Map([["features/nested-violation.js", nestedViolationSource]]), {
    registeredIcons: new Set(["check"]),
    allowedActions: new Set(["sendMessage"]),
    ts: runtime,
  });
  assert.ok(
    contractFindings.some(msg => msg.includes('icon("missing_nested_icon")')),
    `应检出对象属性值内的未注册图标调用：${contractFindings.join(" | ")}`,
  );
  assert.ok(
    contractFindings.some(msg => msg.includes('mutate("forged_nested_action")')),
    `应检出对象方法体内的非法 mutate 动作：${contractFindings.join(" | ")}`,
  );
  assert.ok(
    contractFindings.some(msg => msg.includes("focusPromptEditor")),
    `应检出类方法体内的裸 prompt.focus() 调用：${contractFindings.join(" | ")}`,
  );

  // 3) 嵌套在对象属性值 / 类方法体 / 类字段中的 R30 括号包裹内联 mock、mockModules 别名与可选链调用必须全部计入
  const tempRoot = await mkdtemp(join(tmpdir(), "elves-walkast-value-"));
  try {
    await writeText(
      tempRoot,
      "scripts/nested-mocks.test.mjs",
      [
        "import { mockModules as mm, moduleLoader as makeLoader } from './modules.mjs';",
        "const loadFixture = makeLoader?.(create, reg);",
        "export const container = {",
        '  nested: { "ui/dom.js": ({ el: () => null }) },',
        "  makeHeavy() {",
        "    return mm?.(['icons'], { api: { a: 1, b: 2, c: 3, d: 4 } });",
        "  },",
        "};",
        "export class MockSuite {",
        "  fieldMocks = mockModules?.(['notice'], { dom: { a: 1, b: 2, c: 3, d: 4 } });",
        "  build() {",
        '    const inline = { "features/api.js": { api: async () => ({}) } };',
        "    const derived = loadFixture?.([], { popup: { a: 1, b: 2, c: 3, d: 4 } });",
        "    return { inline, derived };",
        "  }",
        "}",
      ].join("\n") + "\n",
    );

    const measured = measureFrontendTestInlineMocks(tempRoot);
    assert.equal(measured.ok, true);
    assert.equal(measured.total, 2, `嵌套在对象属性值（含括号）与类方法体内的内联 mock 应计为 2，实得 ${measured.total}`);
    assert.equal(measured.byModule["ui/dom.js"], 1);
    assert.equal(measured.byModule["features/api.js"], 1);
    assert.equal(measured.heavyOverrideTotal, 2, `对象方法体内 mm?.(...) 与类字段内 mockModules?.(...) 应计为 2，实得 ${measured.heavyOverrideTotal}`);
    assert.equal(measured.heavyOverrideByModule["features/api.js"], 1);
    assert.equal(measured.heavyOverrideByModule["ui/dom.js"], 1);
    assert.equal(measured.loaderHeavyOverrideTotal, 1, `类方法体内 loadFixture?.(...) 应计为 1，实得 ${measured.loaderHeavyOverrideTotal}`);
    assert.equal(measured.loaderHeavyOverrideByModule["ui/popup.js"], 1);
  } finally {
    await rm(tempRoot, { recursive: true, force: true });
  }
});

test("ARCH-R30 成员别名不误判与派生别名不动点传播：obj.mm 不误判，二次别名/成员别名/解构别名/后置声明可检出，非法语法返回结构化 toolError", async () => {
  const tempRoot = await mkdtemp(join(tmpdir(), "elves-r30-alias-fixpoint-"));
  try {
    await writeText(
      tempRoot,
      "scripts/alias-propagation.test.mjs",
      [
        "import { mockModules as mm, moduleLoader as ml } from './modules.mjs';",
        "const unrelated = { mm: () => {}, ml: () => () => {} };",
        "export const ignoredMemberAlias = unrelated.mm([], { dom: { a: 1, b: 2, c: 3, d: 4 } });",
        "const unrelatedCopy = unrelated.mm;",
        "export const ignoredCopiedMemberAlias = unrelatedCopy([], { icons: { a: 1, b: 2, c: 3, d: 4 } });",
        "const unrelatedLoader = unrelated.ml(create, reg);",
        "export const ignoredMemberLoader = unrelatedLoader([], { notice: { a: 1, b: 2, c: 3, d: 4 } });",
        "export function runBeforeDeclaration() {",
        "  return lateLoadAlias([], { popup: { a: 1, b: 2, c: 3, d: 4 } });",
        "}",
        "const lateLoadAlias = lateLoader;",
        "const lateLoader = lateFactory(create, reg);",
        "const lateFactory = helpers.moduleLoader;",
        "const memberMock = helpers.mockModules;",
        "const { mockModules: destructuredMock, moduleLoader: destructuredFactory } = helpers;",
        "const destructuredLoader = destructuredFactory(create, reg);",
        "export const a = mm([], { dom: { a: 1, b: 2, c: 3, d: 4 } });",
        "export const b = memberMock([], { api: { a: 1, b: 2, c: 3, d: 4 } });",
        "export const c = destructuredMock([], { button: { a: 1, b: 2, c: 3, d: 4 } });",
        "export const d = destructuredLoader([], { coreState: { a: 1, b: 2, c: 3, d: 4 } });",
        "const directLoader = ml(create, reg);",
        "const chainedLoader = directLoader;",
        "export const e = chainedLoader([], { platform: { a: 1, b: 2, c: 3, d: 4 } });",
      ].join("\n") + "\n",
    );

    const measured = measureFrontendTestInlineMocks(tempRoot);
    assert.equal(measured.ok, true, `正常测试文件不应报 toolError：${measured.toolError}`);
    assert.equal(
      measured.heavyOverrideTotal,
      3,
      `应仅统计 mm / memberMock / destructuredMock 三处重度覆盖并排除 unrelated.mm，实得 ${measured.heavyOverrideTotal}`,
    );
    assert.equal(measured.heavyOverrideByModule["ui/dom.js"], 1);
    assert.equal(measured.heavyOverrideByModule["features/api.js"], 1);
    assert.equal(measured.heavyOverrideByModule["ui/button.js"], 1);
    assert.equal(measured.heavyOverrideByModule["ui/icons.js"], undefined);
    assert.equal(
      measured.loaderHeavyOverrideTotal,
      3,
      `应统计后置声明 lateLoadAlias、解构 destructuredLoader 与二次别名 chainedLoader 三处并排除 unrelated.ml，实得 ${measured.loaderHeavyOverrideTotal}`,
    );
    assert.equal(measured.loaderHeavyOverrideByModule["ui/popup.js"], 1);
    assert.equal(measured.loaderHeavyOverrideByModule["core/state.js"], 1);
    assert.equal(measured.loaderHeavyOverrideByModule["platform.js"], 1);
    assert.equal(measured.loaderHeavyOverrideByModule["ui/notice.js"], undefined);

    await writeText(tempRoot, "scripts/syntax-broken.test.mjs", "export const broken = ;\n");
    const broken = measureFrontendTestInlineMocks(tempRoot);
    assert.equal(broken.ok, false, "遇非法语法文件必须返回结构化 ok=false");
    assert.match(broken.toolError || "", /syntax-broken\.test\.mjs/, `toolError 应指出损坏文件，实得：${broken.toolError}`);
  } finally {
    await rm(tempRoot, { recursive: true, force: true });
  }
});

test("OPT-046 FF-10 collectWslGatewayPolicyViolations 拦截白名单外裸 wsl.exe、cmd /c wsl 与纯 WSL 裸硬杀", () => {
  const badBare = stripRustProductionTokens(`
    fn leak() {
      let _ = hidden_tokio_command("wsl.exe");
      let _ = hidden_command("cmd.exe").args(["/c", "wsl.exe", "-l"]);
    }
  `);
  const bareViolations = collectWslGatewayPolicyViolations(badBare, "crates/elves-harness/src/example.rs");
  assert.equal(bareViolations.length, 2, `应检出 2 处裸 WSL 违规，实得：${bareViolations.join("; ")}`);

  const badPureKill = stripRustProductionTokens(`
    fn kill_bad(mut child: Child) {
      let mut c = hidden_tokio_wsl_supervised_command();
      c.kill_on_drop(true);
      let _ = child.start_kill();
    }
  `);
  const pureViolations = collectWslGatewayPolicyViolations(badPureKill, "crates/elves-harness/src/wsl_sidecar/client.rs");
  assert.equal(pureViolations.length, 2, `纯 WSL 模块应检出 kill_on_drop(true) 与 start_kill()，实得：${pureViolations.join("; ")}`);

  const allowedSupervision = collectWslGatewayPolicyViolations(badPureKill, "crates/elves-harness/src/wsl_gateway/supervision.rs");
  assert.equal(allowedSupervision.length, 0, "wsl_gateway/supervision.rs 受控 Stage 4 兜底不应误报");

  const allowedProcess = collectWslGatewayPolicyViolations(badBare, "crates/elves-core/src/process.rs");
  assert.equal(allowedProcess.length, 0, "crates/elves-core/src/process.rs 白名单不应误报");

  const badMixedMultiline = stripRustProductionTokens(`
    fn leak_mixed(mut child: Child, cond: bool) {
      let mut cmd = hidden_tokio_wsl_supervised_command();
      cmd.arg("-d").arg("Ubuntu").stdin(Stdio::piped()).kill_on_drop(true);
      if cond {
        let _ = child.start_kill();
      }
    }
  `);
  const mixedViolations = collectWslGatewayPolicyViolations(badMixedMultiline, "crates/elves-harness/src/claude/runtime.rs");
  assert.equal(mixedViolations.length, 2, `混合 WSL 模块必须拦截跨多行 kill_on_drop(true) 与 if 块内 start_kill()，实得：${mixedViolations.join("; ")}`);
});
