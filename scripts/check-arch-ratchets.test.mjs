import test from "node:test";
import assert from "node:assert/strict";
import "./harness-test-safety.mjs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { spawnHiddenSync } from "./hidden-process.mjs";
import {
  MODULEPRELOAD_END_MARKER,
  MODULEPRELOAD_START_MARKER,
  buildTightenedBaseline,
  collectArchRatchetMetrics,
  collectErrorTextSubstringChecks,
  collectInternalUnderscoreKeys,
  countCssImportant,
  countElvesDataDirectSqliteOpens,
  countFrontendExportLet,
  countMutUnwrapOrExpect,
  countRuntimeContextPubCrateFields,
  countTestHarnessJsSourceReads,
  evaluateArchRatchets,
  isRustProductionFile,
  measureModulepreload,
  measureRustFunctions,
  runCli,
  stripRustProductionTokens,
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
    "/* /* 嵌套块注释 #[cfg(test)] fn fake() { let _ = \"_commentKey\"; } */ */",
    "pub const NOTE: &str = \"#[cfg(test)]\";",
    "pub struct Demo {",
    "    #[cfg(test)]",
    "    pub(crate) test_map: HashMap<String, Value>,",
    "    pub(crate) prod_a: u32,",
    "}",
    "#[cfg(test)]",
    "#[allow(dead_code)]",
    "mod mid_tests {",
    "    fn huge_test_fn() {",
    "        let _brace_in_raw = r#\"}\"#;",
    "        let _brace_char = '}';",
    "        let _k = \"_onlyInTestMod\";",
    "    }",
    "}",
    "pub fn after_mid_tests(v: &mut Value) {",
    "    #[cfg(test)]",
    "    let _skip_stmt = \"_onlyInTestStmt\";",
    "    #[cfg(test)]",
    "    if true {",
    "        let _ = \"_onlyInTestIf\";",
    "    } else {",
    "        let _ = \"_onlyInTestElse\";",
    "    }",
    "    let _prod = \"_realProdKey\";",
    "}",
  ].join("\n");

  const tokens = stripRustProductionTokens(sample);
  const keys = collectInternalUnderscoreKeys(tokens, "crates/demo/src/lib.rs");
  assert.deepEqual([...keys.counts.keys()], ["_realProdKey"]);
  assert.equal(keys.counts.get("_realProdKey"), 1);

  const fns = measureRustFunctions(tokens);
  assert.deepEqual(
    fns.map(f => f.name),
    ["after_mid_tests"]
  );

  const rt = countRuntimeContextPubCrateFields(sample);
  assert.equal(rt.total, 1);
  assert.equal(rt.byStruct.Demo, 1);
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
    "    let s = r#\"",
    "}",
    "\"#;",
    "    Ok(format!(\"{a}{b}{s}\"))",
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
    ]
  );
});

test("Rust 指标：_ 内部键排除 _meta、跨行 as_object_mut/as_array_mut unwrap/expect、跨行错误子串判断", () => {
  const src = [
    "pub fn check(v: &mut Value, err: &anyhow::Error, steer_err: &str, detail: &str) {",
    "    let _ignored_meta = \"_meta\";",
    "    let _a = \"_claudeState\";",
    "    let _b = r#\"{\"_agyRaw\": 1, \"_meta\": 2}\"#;",
    "    // let _comment = \"_commentOnly\";",
    "    // v.as_object_mut().unwrap();",
    "    let _m1 = v.as_object_mut().unwrap();",
    "    let _m2 = v",
    "        .as_array_mut()",
    "        // 跨行注释",
    "        .expect(\"should be array\");",
    "    let _safe = v.as_object_mut().unwrap_or(&mut fallback);",
    "    let _str_fake = \"x.as_object_mut().unwrap() err.contains(\\\"x\\\")\";",
    "    let _e1 = err",
    "        .to_string()",
    "        .to_lowercase()",
    "        .contains(\"rate limit\");",
    "    let _e2 = steer_err.to_string().contains(\"压缩\");",
    "    let _e3 = detail.to_ascii_lowercase().as_str().contains(\"timeout\");",
    "    // err.to_string().contains(\"commented out\")",
    "}",
    "#[cfg(test)]",
    "mod tests {",
    "    fn t(v: &mut Value, e: &str) {",
    "        let _ = \"_testSecret\";",
    "        let _ = v.as_object_mut().unwrap();",
    "        let _ = e.to_lowercase().contains(\"boom\");",
    "    }",
    "}",
  ].join("\n");

  const tokens = stripRustProductionTokens(src);
  const keys = collectInternalUnderscoreKeys(tokens, "crates/demo/src/lib.rs");
  assert.deepEqual([...keys.counts.keys()].sort(), ["_agyRaw", "_claudeState"]);
  assert.equal(keys.counts.get("_claudeState"), 1);
  assert.equal(keys.counts.get("_agyRaw"), 1);

  const mutHits = countMutUnwrapOrExpect(tokens);
  assert.equal(mutHits.length, 2);

  const errHits = collectErrorTextSubstringChecks(tokens);
  assert.equal(errHits.length, 3);
  assert.deepEqual(
    errHits.map(h => h.needle),
    ["rate limit", "压缩", "timeout"]
  );
});

test("elves-data 直接打开 SQLite：仅豁免 storage.rs 封装函数并捕获跨行调用", () => {
  const storageSrc = [
    "fn open_readonly_sqlite(path: &Path) -> Result<Connection> {",
    "    Connection::open_with_flags(path, OpenFlags::SQLITE_OPEN_READ_ONLY)",
    "}",
    "fn open_readwrite_sqlite(path: &Path) -> Result<Connection> {",
    "    Connection::open_with_flags(path, OpenFlags::SQLITE_OPEN_READ_WRITE)",
    "}",
    "fn naughty_direct(path: &Path) -> Result<Connection> {",
    "    Connection",
    "        ::open(path)",
    "}",
    "#[cfg(test)]",
    "mod tests {",
    "    fn seed(p: &Path) { let _ = Connection::open(p); }",
    "}",
  ].join("\n");

  const storageHits = countElvesDataDirectSqliteOpens(
    stripRustProductionTokens(storageSrc),
    "crates/elves-data/src/storage.rs"
  );
  assert.equal(storageHits.length, 1);
  assert.equal(storageHits[0].call, "Connection::open");

  const syncSrc = [
    "// Connection::open(commented)",
    "pub fn sync(p: &Path) {",
    "    let _ = Connection::open(p);",
    "    let _ = Connection::open_with_flags(p, flags);",
    "}",
  ].join("\n");
  const syncHits = countElvesDataDirectSqliteOpens(
    stripRustProductionTokens(syncSrc),
    "crates/elves-data/src/provider_sync.rs"
  );
  assert.equal(syncHits.length, 2);
});

test("前端指标：export let 跨行/去注释、CSS !important 跨空格/去注释、modulepreload 标记区计数与字节总和", async () => {
  const jsSrc = [
    "// export let ignoredInLineComment = 1;",
    "/* export let ignoredInBlockComment = 2; */",
    "const text = \"export let ignoredInString = 3;\";",
    "const re = /export let ignoredInRegex/;",
    "export let singleLine = 1;",
    "export",
    "  let multiLine = 2;",
    "export const notLet = 3;",
  ].join("\n");
  assert.equal(countFrontendExportLet(jsSrc), 2);

  const cssSrc = [
    "/* 注释里的 !important 不得计入 */",
    ".a { color: red !important; content: \"!important\"; }",
    ".b { display: block ! IMPORTANT; }",
  ].join("\n");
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
      ].join("\n")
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
    'const nonJs2 = await readHarnessAsset(`themes/${themeFile}`);',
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
    ]
  );
});

test("端到端棘轮验证：干净夹具通过、加 501 行函数非零退出、--update 拒绝调高且支持单调收紧", async () => {
  const tempRoot = await mkdtemp(join(tmpdir(), "elves-arch-ratchet-e2e-"));
  try {
    await writeText(
      tempRoot,
      "crates/elves-harness/src/lib.rs",
      [
        "pub fn normal_fn(v: &mut Value) {",
        "    let _k = \"_existingKey\";",
        "    let _m = v.as_object_mut().unwrap();",
        "}",
      ].join("\n") + "\n"
    );
    await writeText(
      tempRoot,
      "crates/elves-harness/src/runtime_contexts.rs",
      [
        "pub(crate) struct AuthRuntime {",
        "    #[cfg(test)]",
        "    pub(crate) test_only: u8,",
        "    pub(crate) state: u32,",
        "    pub(crate) policy: u32,",
        "}",
      ].join("\n") + "\n"
    );
    await writeText(
      tempRoot,
      "crates/elves-data/src/storage.rs",
      "fn open_readonly_sqlite(p: &Path) { Connection::open(p); }\n"
    );
    await writeText(tempRoot, "assets/harness/core/a.js", "export let stateA = 1;\nexport let stateB = 2;\n");
    await writeText(tempRoot, "assets/harness/vendor/lib.js", "export let vendorIgnored = 1;\n");
    await writeText(tempRoot, "assets/harness/management/assets/bundle.js", "export let ignoredBuildJs = 1;\n");
    await writeText(tempRoot, "assets/harness/management/assets/bundle.css", ".built { display: flex !important; }\n");
    await writeText(tempRoot, "assets/harness/demo.css", ".x { color: red !important; }\n.y { color: blue !important; }\n");
    await writeText(
      tempRoot,
      "assets/harness/index.html",
      `<!doctype html><head>${MODULEPRELOAD_START_MARKER}<link rel="modulepreload" href="/core/a.js">${MODULEPRELOAD_END_MARKER}</head>\n`
    );
    await writeText(
      tempRoot,
      "scripts/legacy.test.mjs",
      'import { readFile } from "node:fs/promises";\nawait readFile(new URL("../assets/harness/core/a.js", import.meta.url), "utf8");\n'
    );

    const mockFmtOk = () => ({ ok: true, toolError: null, unformattedFiles: [] });
    const trackedLarge = ["assets/harness/core/a.js"];
    const initMetrics = collectArchRatchetMetrics(tempRoot, {
      rustfmtRunner: mockFmtOk,
      largeFrontendFiles: trackedLarge,
    });

    const baselinePath = join(tempRoot, "scripts/arch-ratchets.json");
    const baselineDoc = {
      schemaVersion: 1,
      baselineCommit: "0000000000000000000000000000000000000000",
      measuredOnCleanArchive: true,
      measuredAt: "2026-12-11",
      metrics: {
        rustfmt: { maxUnformattedFiles: 0, allowedFiles: [], target: 0 },
        rustFunctionsGte500: { maxCount: 0, allowedFunctions: [], target: 0 },
        rustFunctionsGte300: { maxCount: 0 },
        internalUnderscoreKeys: {
          maxOccurrences: initMetrics.internalUnderscoreKeys.occurrences,
          allowedKeys: initMetrics.internalUnderscoreKeys.keys,
        },
        mutUnwrapOrExpect: { maxCount: initMetrics.mutUnwrapOrExpect.count, target: 0 },
        errorTextSubstringChecks: { maxCount: 0, adapterAllowlist: [], target: 0 },
        elvesDataDirectSqliteOpen: { maxCount: 0, target: 0 },
        testHarnessJsSourceReads: {
          maxTotal: initMetrics.testHarnessJsSourceReads.total,
          maxByFile: initMetrics.testHarnessJsSourceReads.byFile,
        },
        frontendExportLet: { maxCount: initMetrics.frontendExportLet.count },
        modulepreload: {
          maxEntries: initMetrics.modulepreload.entries,
          maxBytes: initMetrics.modulepreload.totalBytes,
        },
        cssImportant: { maxCount: initMetrics.cssImportant.count },
        frontendLargeFileLines: { maxByFile: initMetrics.frontendLargeFileLines.byFile },
        runtimeContextsPubCrateFields: { maxCount: initMetrics.runtimeContextsPubCrateFields.count },
      },
    };
    await writeText(tempRoot, "scripts/arch-ratchets.json", `${JSON.stringify(baselineDoc, null, 2)}\n`);

    // 1) 干净夹具应全部通过
    const okCode = runCli(["--root", tempRoot, "--baseline", baselinePath], { rustfmtRunner: mockFmtOk });
    assert.equal(okCode, 0);

    // 2) 故意制造 501 行函数 + 新增未登记内部键 -> 校验失败，--update 拒绝修改基线
    const beforeUpdateRaw = await readFile(baselinePath, "utf8");
    await writeText(
      tempRoot,
      "crates/elves-harness/src/giant.rs",
      `${makeFunctionLines("regressed_giant", 501)}\npub const BAD: &str = "_brandNewKey";\n`
    );
    const badMetrics = collectArchRatchetMetrics(tempRoot, {
      rustfmtRunner: mockFmtOk,
      largeFrontendFiles: trackedLarge,
    });
    const badEval = evaluateArchRatchets(badMetrics, baselineDoc);
    assert.equal(badEval.ok, false);
    assert.ok(badEval.violations.some(v => v.id === "rustFunctionsGte500"));
    assert.ok(badEval.violations.some(v => v.id === "internalUnderscoreKeys"));

    const rejectUpdateCode = runCli(["--root", tempRoot, "--baseline", baselinePath, "--update"], {
      rustfmtRunner: mockFmtOk,
    });
    assert.equal(rejectUpdateCode, 1, "指标高于基线时 --update 必须拒绝写入并返回非零码");
    assert.equal(await readFile(baselinePath, "utf8"), beforeUpdateRaw, "拒绝更新后基线文件内容不得变化");

    // 3) 移除违规并改善多项指标 -> --update 仅调低基线
    await rm(join(tempRoot, "crates/elves-harness/src/giant.rs"));
    await writeText(tempRoot, "assets/harness/core/a.js", "export const stateA = 1;\n");
    await writeText(tempRoot, "assets/harness/demo.css", ".x { color: red !important; }\n");
    await writeText(tempRoot, "scripts/legacy.test.mjs", 'export const clean = true;\n');

    const updateCode = runCli(
      ["--root", tempRoot, "--baseline", baselinePath, "--update", "--commit", "1111111111111111111111111111111111111111"],
      { rustfmtRunner: mockFmtOk }
    );
    assert.equal(updateCode, 0);
    const updatedBaseline = JSON.parse(await readFile(baselinePath, "utf8"));
    assert.equal(updatedBaseline.baselineCommit, "1111111111111111111111111111111111111111");
    assert.equal(updatedBaseline.metrics.frontendExportLet.count, undefined);
    assert.equal(updatedBaseline.metrics.frontendExportLet.maxCount, 0);
    assert.equal(updatedBaseline.metrics.cssImportant.maxCount, 1);
    assert.equal(updatedBaseline.metrics.testHarnessJsSourceReads.maxTotal, 0);
    assert.deepEqual(updatedBaseline.metrics.testHarnessJsSourceReads.maxByFile, {});
    assert.equal(updatedBaseline.metrics.frontendLargeFileLines.maxByFile["assets/harness/core/a.js"], 1);

    // 4) buildTightenedBaseline 再次执行在无变化时 changed=false
    const steadyMetrics = collectArchRatchetMetrics(tempRoot, {
      rustfmtRunner: mockFmtOk,
      largeFrontendFiles: trackedLarge,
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
