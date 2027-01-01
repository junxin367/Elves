import "./harness-test-safety.mjs";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { spawnHiddenSync } from "./hidden-process.mjs";
import {
  auditKernelRustSchemaSources,
  buildReferenceValidBundle,
  checkFixtureDirectory,
  checkOcpZeroProviderBranches,
  EXIT_FAIL,
  EXIT_PASS,
  EXIT_UNMEASURED,
  main,
  resolveDefaultFixtureDir,
  runSelfTest,
  stripJsComments,
  stripRustCfgTestItems,
  stripRustComments,
  stripTomlComments,
  validateCanonicalBundle,
} from "./kernel-contract-check.mjs";

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(SCRIPT_DIR, "..");
const CHECKER_PATH = join(SCRIPT_DIR, "kernel-contract-check.mjs");

function createCleanOcpTempTree() {
  const tmp = mkdtempSync(join(tmpdir(), "ukernel-ocp-test-"));
  const kernelDir = join(tmp, "crates", "elves-harness", "src", "session_kernel");
  const wsDir = join(tmp, "apps", "elves-workspace", "src", "workspace");
  const storeDir = join(tmp, "apps", "elves-workspace", "src", "stores");
  const domainDir = join(tmp, "apps", "elves-workspace", "src", "domain");
  for (const dir of [kernelDir, wsDir, storeDir, domainDir]) {
    mkdirSync(dir, { recursive: true });
  }
  return { tmp, kernelDir, wsDir, storeDir, domainDir };
}

test("CLI --self-test returns 0, --force-unmeasured and unknown CLI flags return 2", () => {
  const selfRes = spawnHiddenSync(process.execPath, [CHECKER_PATH, "--self-test"], { cwd: REPO_ROOT, encoding: "utf8" });
  assert.equal(selfRes.status, EXIT_PASS, selfRes.stderr || selfRes.stdout);

  const unmeasuredRes = spawnHiddenSync(process.execPath, [CHECKER_PATH, "--force-unmeasured"], { cwd: REPO_ROOT, encoding: "utf8" });
  assert.equal(unmeasuredRes.status, EXIT_UNMEASURED);

  const unknownRes = spawnHiddenSync(process.execPath, [CHECKER_PATH, "--unknown-flag"], { cwd: REPO_ROOT, encoding: "utf8" });
  assert.equal(unknownRes.status, EXIT_UNMEASURED);
  assert.match(unknownRes.stderr, /unknown CLI argument/i);

  assert.equal(main(["--fixtures"]), EXIT_UNMEASURED);
  assert.equal(main(["--root", "--self-test"]), EXIT_UNMEASURED);
});

test("empty or missing golden_wire fixture directory returns exit code 2 (unmeasured)", () => {
  const tmp = mkdtempSync(join(tmpdir(), "ukernel-empty-fixtures-"));
  try {
    const emptyCheck = checkFixtureDirectory(tmp);
    assert.equal(emptyCheck.exitCode, EXIT_UNMEASURED);
    assert.equal(emptyCheck.measuredSamples, 0);

    const missingCheck = checkFixtureDirectory(join(tmp, "nonexistent"));
    assert.equal(missingCheck.exitCode, EXIT_UNMEASURED);
    assert.equal(main(["--fixtures", tmp]), EXIT_UNMEASURED);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("valid 4-provider golden_wire fixtures and README example pass; invalid fixtures fail with 1", () => {
  const tmp = mkdtempSync(join(tmpdir(), "ukernel-valid-fixtures-"));
  try {
    for (const provider of ["codex", "claude", "antigravity", "dummy"]) {
      writeFileSync(join(tmp, `${provider}-sample.golden.json`), JSON.stringify(buildReferenceValidBundle(provider), null, 2), "utf8");
    }
    const readmeText = readFileSync(join(REPO_ROOT, "crates", "elves-protocol-types", "tests", "fixtures", "golden_wire", "README.md"), "utf8");
    const jsonBlock = readmeText.match(/```json\n([\s\S]*?)\n```/);
    assert.ok(jsonBlock, "README.md must contain a JSON example block");
    assert.deepEqual(validateCanonicalBundle(JSON.parse(jsonBlock[1]), "README-example"), []);

    const okRes = checkFixtureDirectory(tmp);
    assert.equal(okRes.exitCode, EXIT_PASS);
    assert.equal(okRes.measuredSamples, 4);
    assert.equal(main(["--fixtures", tmp]), EXIT_PASS);

    const bad = buildReferenceValidBundle("antigravity");
    bad.expectedCanonical.inputs[0].state.settled = true;
    writeFileSync(join(tmp, "broken.golden.json"), JSON.stringify(bad), "utf8");
    const failRes = checkFixtureDirectory(tmp);
    assert.equal(failRes.exitCode, EXIT_FAIL);
    assert.ok(failRes.violations.some(v => v.code === "CDM-01"));
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("validateCanonicalBundle rejects empty bundles, legacy bool capabilities, missing 12-dim fields, and legacy pagination", () => {
  assert.ok(validateCanonicalBundle({}).some(v => v.code === "CDM-01"));
  assert.ok(validateCanonicalBundle({ expectedCanonical: {} }).some(v => v.code === "CDM-01"));
  assert.ok(validateCanonicalBundle({ expectedCanonical: { inputs: [], turns: [] } }).some(v => v.code === "CDM-01"));

  const boolCap = buildReferenceValidBundle("codex");
  boolCap.expectedCanonical.capabilities.session.send = true;
  assert.ok(validateCanonicalBundle(boolCap).some(v => v.code === "CDM-06"));

  const missingDim = buildReferenceValidBundle("codex");
  delete missingDim.expectedCanonical.capabilities.session.goal;
  assert.ok(validateCanonicalBundle(missingDim).some(v => v.code === "CDM-06"));

  const badSidebarTrue = buildReferenceValidBundle("codex");
  badSidebarTrue.expectedCanonical.capabilities.sidebarRow.priorityClearable = true;
  assert.ok(validateCanonicalBundle(badSidebarTrue).some(v => v.code === "CDM-06"));

  const legacyPag = buildReferenceValidBundle("claude");
  legacyPag.expectedCanonical.pagination = { hasOlder: true };
  assert.ok(validateCanonicalBundle(legacyPag).some(v => v.code === "CDM-04"));

  const blankDetached = buildReferenceValidBundle("claude");
  blankDetached.expectedCanonical.pagination = { mode: "detachedWindow", olderCursor: "   ", newerCursor: "n-1" };
  assert.ok(validateCanonicalBundle(blankDetached).some(v => v.code === "CDM-04"));

  assert.ok(validateCanonicalBundle({ expectedCanonical: { capabilities: { send: true, compact: true } } }).some(v => v.code === "CDM-06"));
  const emptyCaps = buildReferenceValidBundle("codex");
  emptyCaps.expectedCanonical.capabilities = {};
  assert.ok(validateCanonicalBundle(emptyCaps).some(v => v.code === "CDM-06"));
});

test("default fixture directory prefers crates/elves-harness golden_wire and falls back to elves-protocol-types", () => {
  const tmp = mkdtempSync(join(tmpdir(), "ukernel-default-fixtures-"));
  try {
    const harnessDir = join(tmp, "crates", "elves-harness", "tests", "fixtures", "golden_wire");
    const protoDir = join(tmp, "crates", "elves-protocol-types", "tests", "fixtures", "golden_wire");
    mkdirSync(harnessDir, { recursive: true });
    mkdirSync(protoDir, { recursive: true });

    assert.equal(resolveDefaultFixtureDir(tmp), protoDir);
    assert.equal(main(["--root", tmp]), EXIT_UNMEASURED);

    writeFileSync(join(protoDir, "proto.golden.json"), JSON.stringify(buildReferenceValidBundle("codex")), "utf8");
    assert.equal(resolveDefaultFixtureDir(tmp), protoDir);
    assert.equal(main(["--root", tmp]), EXIT_PASS);

    writeFileSync(join(harnessDir, "harness.golden.json"), JSON.stringify(buildReferenceValidBundle("claude")), "utf8");
    assert.equal(resolveDefaultFixtureDir(tmp), harnessDir);
    assert.equal(main(["--root", tmp]), EXIT_PASS);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("Rust lexer strips comments without lifetime corruption and strips #[cfg(test)] blocks without tail truncation", () => {
  const lifetimeAndComment =
    "pub fn borrow<'a>(s: &'a str, c: char) -> &'static str {\n  let _q = '\\'';\n  // \"claude\" in comment\n  let _raw = r#\"ok // not comment\"#;\n  s\n}\n";
  const stripped = stripRustComments(lifetimeAndComment);
  assert.ok(!stripped.includes('"claude"'));
  assert.ok(stripped.includes('r#"ok // not comment"#'));

  const commentedCfg = '// #[cfg(test)]\npub fn prod(id: &str) -> bool { id == "claude:local" }\n';
  const afterBoth = stripRustCfgTestItems(stripRustComments(commentedCfg));
  assert.ok(afterBoth.includes('"claude:local"'));

  const inlineCfgTest =
    'pub fn ok() -> bool { true }\n#[cfg(test)]\nmod tests {\n  const P: &str = "codex";\n  fn brace() { let _ = "}"; }\n}\npub fn leaked() -> &\'static str { "agy-" }\n';
  const kept = stripRustCfgTestItems(stripRustComments(inlineCfgTest));
  assert.ok(!kept.includes('"codex"'));
  assert.ok(kept.includes('"agy-"'));

  const fieldAndParamCfg =
    'pub struct Pool {\n  pub count: usize,\n  #[cfg(test)]\n  pub fake_clock: u64,\n}\npub fn leak(b: &str) -> bool { b == "claude:local" }\npub fn param_fn(a: &str, #[cfg(test)] mock_id: &str) -> bool {\n  a == "codex:local"\n}\n#[cfg(all(test, windows))]\nmod win_tests {\n  const IGNORED: &str = "claude";\n}\n#[cfg(not(test))]\npub fn non_test_prod(p: &str) -> bool { p == "antigravity-" }\n';
  const fieldCleaned = stripRustCfgTestItems(stripRustComments(fieldAndParamCfg));
  assert.ok(fieldCleaned.includes('"claude:local"'));
  assert.ok(fieldCleaned.includes('"codex:local"'));
  assert.ok(!fieldCleaned.includes('"claude"'));
  assert.ok(fieldCleaned.includes('"antigravity-"'));
});

test("JS and TOML comment strippers preserve templates, regexes, JSX tags, and handle TOML '#' comments", () => {
  const js =
    'const p = `/^(?:antigravity|agy):/`; // "claude"\nconst r = /^(?:antigravity|agy):/i;\nconst t = `a ${/* "codex" */ 1} b`;\nconst el = <Icon size={12} /> // "claude"\nconst el2 = <div>ok</div>; // "codex"\n';
  const jsClean = stripJsComments(js);
  assert.ok(!jsClean.includes('"claude"'));
  assert.ok(!jsClean.includes('"codex"'));
  assert.ok(jsClean.includes("/^(?:antigravity|agy):/i"));

  const toml = '[dependencies]\n# tokio = "1"\nserde = "1" # sha2 = "0.10"\nname = "keep # hash"\n';
  const tomlClean = stripTomlComments(toml);
  assert.ok(!tomlClean.includes('tokio = "1"'));
  assert.ok(!tomlClean.includes('sha2 = "0.10"'));
  assert.ok(tomlClean.includes('name = "keep # hash"'));
});

test("checkOcpZeroProviderBranches catches Rust/TS provider branches, ignores safe identifiers & ShellIcons.tsx, and requires frontend dirs", () => {
  const { tmp, kernelDir, wsDir, storeDir, domainDir } = createCleanOcpTempTree();
  try {
    writeFileSync(
      join(kernelDir, "ledger.rs"),
      'pub fn ok<\'a>(s: &\'a str) -> &\'static str {\n  // "claude"\n  let _ = "claudeHistory";\n  s\n}\n#[cfg(test)]\nmod tests { const X: &str = "codex:local"; }\n#[cfg(all(test, windows))]\nmod win_tests { const Y: &str = "claude:local"; }\n',
      "utf8",
    );
    writeFileSync(join(wsDir, "ShellIcons.tsx"), 'export const icon = (b: string) => b === "claude" ? "claude" : "codex";\n', "utf8");
    writeFileSync(join(storeDir, "sessionStore.ts"), 'export const key = "claudeHistory";\nexport const ratio = 10 / 2 / 5;\n', "utf8");
    writeFileSync(join(domainDir, "model.ts"), 'export const ready = (s: { state: string }) => s.state === "available";\n', "utf8");
    assert.equal(checkOcpZeroProviderBranches(tmp).exitCode, EXIT_PASS);

    for (const rustBad of [
      '// #[cfg(test)]\npub fn bad(k: &str) -> bool { k == "claude:local" }\n',
      'pub fn bad(k: &str) -> bool { k.starts_with("codex:local") }\n',
      'pub fn bad(k: &str) -> bool { k.starts_with("claude:wsl:us") }\n',
      'pub fn bad(k: &str) -> bool { k.starts_with("antigravity-") }\n',
      'pub fn bad(k: &str) -> bool { k.starts_with("agy-") }\n',
      'pub fn bad(k: &str) -> bool { k.starts_with(r#"claude-skill:"#) }\n',
      'pub struct Pool { pub count: usize, #[cfg(test)] pub fake_clock: u64, }\npub fn leak(b: &str) -> bool { b == "claude:local" }\n',
      'pub fn run(b: &str, #[cfg(test)] fake_mode: u8) -> bool { b == "claude:local" }\n',
    ]) {
      writeFileSync(join(kernelDir, "bad.rs"), rustBad, "utf8");
      const res = checkOcpZeroProviderBranches(tmp);
      assert.equal(res.exitCode, EXIT_FAIL, `Rust OCP must reject: ${rustBad}`);
    }
    rmSync(join(kernelDir, "bad.rs"));

    for (const tsBad of [
      'export function f(p: string) { switch (p) { case "claude": return 1; default: return 0; } }\n',
      'export const yoda = (p: string) => "codex:local" === p;\n',
      'export const setCheck = new Set(["antigravity", "agy"]);\n',
      'export const cliSet = new Set(["codexCli", "claudeCli", "antigravityCli"]);\n',
      'export const fallback = (x?: string) => x ?? "codex";\n',
      'export const fallbackOr = (x?: string) => x || "claudeCli";\n',
      'export const arrCheck = [\n  "claude:wsl:us",\n];\n',
      "export const reCheck = (id: string) => /^(?:antigravity|agy):/i.test(id);\n",
      "export function nonNullAssert(total: number | null, count: number) {\n  const r = total! / count; // user's ratio\n  return /^(?:antigravity|agy):/i.test(String(r));\n}\n",
      "export function prefixNotRegex(id: string) {\n  if (!/^(?:antigravity|agy):/i.test(id)) return false;\n  return true;\n}\n",
    ]) {
      writeFileSync(join(storeDir, "bad.ts"), tsBad, "utf8");
      const res = checkOcpZeroProviderBranches(tmp);
      assert.equal(res.exitCode, EXIT_FAIL, `TS OCP must reject: ${tsBad}`);
    }
    rmSync(join(storeDir, "bad.ts"));

    rmSync(domainDir, { recursive: true, force: true });
    assert.equal(checkOcpZeroProviderBranches(tmp).exitCode, EXIT_UNMEASURED);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("live repository kernel Rust modules satisfy <400 line budget (including tests.rs & tests_invariants.rs) and pure leaf Cargo.toml contract", () => {
  const audit = auditKernelRustSchemaSources(REPO_ROOT);
  assert.equal(audit.exitCode, EXIT_PASS, audit.violations.join("\n"));
  assert.equal(audit.checkedFiles, 10);
  assert.equal(runSelfTest(REPO_ROOT).exitCode, EXIT_PASS);
});
