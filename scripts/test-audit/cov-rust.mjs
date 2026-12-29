/**
 * Stage 3A（Rust）：基于 cargo-llvm-cov 的逐用例动态覆盖上下文采集器（Dynamic Contexts）。
 *
 * 经实测验证的高效架构（elves-protocol-types 一次编译 7.35s，10 用例仅 2.37s）：
 * 1. 使用独立 CARGO_TARGET_DIR（绝不与主工作区共享 target/）；
 * 2. 通过 `cargo llvm-cov show-env --export-prefix` 注入插桩环境，执行一次 `cargo test --no-run --message-format=json` 获取插桩二进制；
 * 3. 对候选测试集合直接按 `--exact <test>` 执行，每个用例独占一份 LLVM_PROFILE_FILE（零 PID 猜测），再经 llvm-profdata + llvm-cov export 生成精确 `test × prod_line` 矩阵；
 * 4. 仅保留 isRustProductionFile 生产文件覆盖段，自动过滤 tests.rs 与 #[cfg(test)] 测试区。
 */

import { existsSync, mkdirSync, readdirSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import { isRustProductionFile } from "../check-arch-ratchets.mjs";
import { DEFAULT_REPO_ROOT, EXIT_FINDINGS, EXIT_OK, EXIT_UNMEASURED, compareAscii, getHeadCommit, runHiddenCommand } from "./shared.mjs";

function parseShowEnvOutput(stdout) {
  const env = {};
  for (const line of String(stdout || "").split(/\r?\n/)) {
    const m = /^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)=(.*)$/.exec(line.trim());
    if (!m) continue;
    let val = m[2].trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    env[m[1]] = val;
  }
  return env;
}

function findToolInToolchainRoot(toolchainRoot, exeName) {
  if (!toolchainRoot || !existsSync(toolchainRoot)) return null;
  const rustlib = join(toolchainRoot, "lib", "rustlib");
  if (existsSync(rustlib)) {
    let targets = [];
    try {
      targets = readdirSync(rustlib).sort(compareAscii);
    } catch {
      targets = [];
    }
    for (const target of targets) {
      const candidate = join(rustlib, target, "bin", exeName);
      if (existsSync(candidate)) return candidate;
    }
  }
  const directBin = join(toolchainRoot, "bin", exeName);
  if (existsSync(directBin)) return directBin;
  return null;
}

/**
 * 发现 rustup 工具链中的 llvm-profdata / llvm-cov：
 * 1. 优先尝试 `rustup which <tool>`；
 * 2. 解析活动工具链（`rustc --print sysroot` 与 `RUSTUP_HOME` + `rustup show active-toolchain`）；
 * 3. 最后回退遍历 `<RUSTUP_HOME>/toolchains` 目录。
 */
export function findRustupLlvmTool(toolBaseName, options = {}) {
  const platform = options.platform || process.platform;
  const exe = platform === "win32" ? `${toolBaseName}.exe` : toolBaseName;
  const env = options.env || process.env;
  const cwd = options.cwd || DEFAULT_REPO_ROOT;
  const runCmd = options.runCommand || runHiddenCommand;
  const home = options.homeDir || homedir();
  const rustupHome = env.RUSTUP_HOME ? resolve(env.RUSTUP_HOME) : join(home, ".rustup");

  // 1. 优先尝试 rustup which
  const whichRes = runCmd("rustup", ["which", toolBaseName], { cwd, env });
  if (!whichRes?.error && whichRes?.status === 0) {
    const candidate = String(whichRes.stdout || "")
      .trim()
      .split(/\r?\n/)[0]
      ?.trim();
    if (candidate && existsSync(candidate)) return candidate;
  }

  // 2. 解析活动工具链目录（优先 rustup show active-toolchain + RUSTUP_HOME，再试 rustc --print sysroot）
  const activeRoots = [];
  const activeRes = runCmd("rustup", ["show", "active-toolchain"], { cwd, env });
  if (!activeRes?.error && activeRes?.status === 0) {
    const firstLine = String(activeRes.stdout || "")
      .trim()
      .split(/\r?\n/)[0]
      ?.trim();
    const tcName = firstLine ? firstLine.split(/\s+/)[0] : "";
    if (tcName) activeRoots.push(join(rustupHome, "toolchains", tcName));
  }
  const sysrootRes = runCmd("rustc", ["--print", "sysroot"], { cwd, env });
  if (!sysrootRes?.error && sysrootRes?.status === 0) {
    const sysroot = String(sysrootRes.stdout || "")
      .trim()
      .split(/\r?\n/)[0]
      ?.trim();
    if (sysroot) activeRoots.push(sysroot);
  }
  for (const tcRoot of activeRoots) {
    const hit = findToolInToolchainRoot(tcRoot, exe);
    if (hit) return hit;
  }

  // 3. 回退遍历工具链目录
  const toolchainsDir = join(rustupHome, "toolchains");
  if (!existsSync(toolchainsDir)) return null;
  let toolchains = [];
  try {
    toolchains = readdirSync(toolchainsDir).sort(compareAscii);
  } catch {
    return null;
  }
  for (const tc of toolchains) {
    const hit = findToolInToolchainRoot(join(toolchainsDir, tc), exe);
    if (hit) return hit;
  }
  return null;
}

export function parseLlvmCovExportOutput(expRes, repoRoot) {
  if (!expRes || expRes.error || expRes.status !== 0) {
    const detail = String(expRes?.stderr || expRes?.error?.message || "")
      .trim()
      .slice(0, 300);
    return { ok: false, error: `llvm-cov export 失败（exit=${expRes?.status ?? "null"}）：${detail || "无输出"}`, lines: [] };
  }
  const stdout = String(expRes.stdout || "").trim();
  if (!stdout) {
    return { ok: false, error: "llvm-cov export 返回空输出", lines: [] };
  }
  let expJson;
  try {
    expJson = JSON.parse(stdout);
  } catch (err) {
    return { ok: false, error: `解析 llvm-cov export JSON 失败：${err?.message || err}`, lines: [] };
  }
  if (!Array.isArray(expJson?.data)) {
    return { ok: false, error: "llvm-cov export JSON 缺少 data 数组", lines: [] };
  }
  const root = resolve(repoRoot);
  const covered = new Set();
  for (const f of expJson.data[0]?.files || []) {
    const rel = relative(root, f.filename).replaceAll("\\", "/");
    if (rel.startsWith("..") || !isRustProductionFile(rel)) continue;
    for (const seg of f.segments || []) {
      // LLVM coverage segment: [line, col, count, hasCount, isRegionEntry, isGapRegion]
      if (seg[2] > 0 && seg[3] === true) {
        covered.add(`${rel}:${seg[0]}`);
      }
    }
  }
  return { ok: true, error: null, lines: [...covered].sort(compareAscii) };
}

export function collectRustDynamicContexts(repoRoot = DEFAULT_REPO_ROOT, options = {}) {
  const root = resolve(repoRoot);
  const pkg = options.packageName;
  const runCmd = options.runCommand || runHiddenCommand;
  const findTool = options.findLlvmTool || (name => findRustupLlvmTool(name, { cwd: root, runCommand: runCmd }));
  if (!pkg) {
    return { exitCode: EXIT_UNMEASURED, error: "必须通过 --package <crate> 指定目标 Rust crate（遵循最小作用域边界）" };
  }

  const llvmProfdata = findTool("llvm-profdata");
  const llvmCov = findTool("llvm-cov");
  if (!llvmProfdata || !llvmCov) {
    return { exitCode: EXIT_UNMEASURED, error: "未在 rustup 工具链找到 llvm-profdata / llvm-cov（需安装 llvm-tools-preview）" };
  }

  const showEnv = runCmd("cargo", ["llvm-cov", "show-env", "--sh"], { cwd: root });
  if (showEnv?.error || showEnv?.status !== 0) {
    return { exitCode: EXIT_UNMEASURED, error: `cargo llvm-cov show-env 失败：${showEnv?.stderr || showEnv?.error?.message || ""}` };
  }

  const isolatedTargetDir = options.targetDir || join(tmpdir(), `elves-rust-cov-target-${pkg}`);
  const covEnv = {
    ...process.env,
    ...parseShowEnvOutput(showEnv.stdout),
    CARGO_TARGET_DIR: isolatedTargetDir,
  };

  const buildRes = runCmd("cargo", ["test", "--no-run", "-p", pkg, "--lib", "--message-format=json"], {
    cwd: root,
    env: covEnv,
    timeout: options.buildTimeoutMs || 300_000,
  });
  if (buildRes?.error || buildRes?.status !== 0) {
    return { exitCode: EXIT_UNMEASURED, error: `编译插桩测试失败（-p ${pkg}）：${String(buildRes?.stderr || buildRes?.error?.message || "").slice(0, 400)}` };
  }

  let testExe = null;
  for (const line of String(buildRes.stdout || "").split(/\r?\n/)) {
    if (!line.startsWith("{")) continue;
    try {
      const obj = JSON.parse(line);
      if (obj.reason === "compiler-artifact" && obj.profile?.test === true && obj.executable) {
        testExe = obj.executable;
      }
    } catch {}
  }
  if (!testExe || !existsSync(testExe)) {
    return { exitCode: EXIT_UNMEASURED, error: `未定位到 -p ${pkg} 的插桩测试可执行文件` };
  }

  const listRes = runCmd(testExe, ["--list"], { cwd: root, env: covEnv });
  if (listRes?.error || listRes?.status !== 0) {
    return { exitCode: EXIT_UNMEASURED, error: `列出 -p ${pkg} 测试用例失败：${String(listRes?.stderr || listRes?.error?.message || "").slice(0, 300)}` };
  }
  let testNames = String(listRes.stdout || "")
    .split(/\r?\n/)
    .filter(l => l.endsWith(": test"))
    .map(l => l.slice(0, -": test".length).trim());
  if (options.filter) {
    testNames = testNames.filter(n => n.includes(options.filter));
  }
  if (options.limit && options.limit > 0) {
    testNames = testNames.slice(0, options.limit);
  }
  if (testNames.length === 0) {
    return { exitCode: EXIT_UNMEASURED, error: `在 -p ${pkg} 中未匹配到任何 Rust 测试用例` };
  }

  const profDir = join(tmpdir(), `elves-rust-prof-${pkg}-${process.pid}-${Date.now()}`);
  mkdirSync(profDir, { recursive: true });
  const tests = {};
  const lineToTests = new Map();

  try {
    for (let i = 0; i < testNames.length; i++) {
      const tn = testNames[i];
      const rawFile = join(profDir, `t-${i}.profraw`);
      const profData = join(profDir, `t-${i}.profdata`);
      const t0 = performance.now();
      const runRes = runCmd(testExe, ["--exact", tn, "--nocapture"], {
        cwd: root,
        env: { ...covEnv, LLVM_PROFILE_FILE: rawFile },
        timeout: options.testTimeoutMs || 60_000,
      });
      const durationMs = Math.max(0, Math.round(performance.now() - t0));
      const tid = `rust::${pkg}::${tn}`;

      if (runRes?.error || runRes?.status !== 0 || !existsSync(rawFile)) {
        const failed = Boolean(runRes?.error) || runRes?.status !== 0;
        tests[tid] = {
          lang: "rust",
          package: pkg,
          testName: tn,
          attributionState: failed ? "ERROR" : "UNATTRIBUTED_HARNESS",
          error: failed
            ? `测试执行失败（exit=${runRes?.status ?? "null"}）：${String(runRes?.stderr || runRes?.error?.message || "").slice(0, 200)}`
            : `未生成 .profraw 覆盖文件：${rawFile}`,
          durationMs,
          reachableProdLines: [],
          exclusiveReachableLines: [],
        };
        continue;
      }

      const mergeRes = runCmd(llvmProfdata, ["merge", "-sparse", rawFile, "-o", profData], { cwd: root });
      if (mergeRes?.error || mergeRes?.status !== 0 || !existsSync(profData)) {
        tests[tid] = {
          lang: "rust",
          package: pkg,
          testName: tn,
          attributionState: "UNMEASURED",
          error: `llvm-profdata merge 失败（exit=${mergeRes?.status ?? "null"}）：${String(mergeRes?.stderr || mergeRes?.error?.message || "未产出 .profdata").slice(0, 300)}`,
          durationMs,
          reachableProdLines: [],
          exclusiveReachableLines: [],
        };
        continue;
      }

      const expRes = runCmd(llvmCov, ["export", "--format=text", `--instr-profile=${profData}`, testExe], { cwd: root });
      const parsedCov = parseLlvmCovExportOutput(expRes, root);
      if (!parsedCov.ok) {
        tests[tid] = {
          lang: "rust",
          package: pkg,
          testName: tn,
          attributionState: "UNMEASURED",
          error: parsedCov.error,
          durationMs,
          reachableProdLines: [],
          exclusiveReachableLines: [],
        };
        continue;
      }

      const sortedLines = parsedCov.lines;
      for (const loc of sortedLines) {
        if (!lineToTests.has(loc)) lineToTests.set(loc, []);
        lineToTests.get(loc).push(tid);
      }
      tests[tid] = {
        lang: "rust",
        package: pkg,
        testName: tn,
        attributionState: "VERIFIED",
        durationMs,
        reachableProdLines: sortedLines,
        exclusiveReachableLines: [],
      };
    }
  } finally {
    rmSync(profDir, { recursive: true, force: true });
  }

  const zeroReachableCovTests = [];
  const zeroExclusiveCovTests = [];
  let verifiedTests = 0;
  let unmeasuredTests = 0;
  let errorTests = 0;
  for (const [tid, info] of Object.entries(tests)) {
    if (info.attributionState !== "VERIFIED") {
      if (info.attributionState === "ERROR") errorTests += 1;
      else unmeasuredTests += 1;
      continue;
    }
    verifiedTests += 1;
    const excl = info.reachableProdLines.filter(loc => (lineToTests.get(loc)?.length || 0) === 1);
    info.exclusiveReachableLines = excl;
    if (info.reachableProdLines.length === 0) zeroReachableCovTests.push(tid);
    else if (excl.length === 0) zeroExclusiveCovTests.push(tid);
  }

  const exitCode = verifiedTests === 0 ? EXIT_UNMEASURED : zeroReachableCovTests.length > 0 || zeroExclusiveCovTests.length > 0 ? EXIT_FINDINGS : EXIT_OK;

  return {
    schemaVersion: 1,
    exitCode,
    ...(verifiedTests === 0
      ? {
          error: `在 -p ${pkg} 中未采集到任何 VERIFIED 覆盖用例（total=${testNames.length}, error=${errorTests}, unmeasured=${unmeasuredTests}）`,
        }
      : {}),
    baselineCommit: getHeadCommit(root),
    summary: {
      package: pkg,
      totalTests: testNames.length,
      verifiedTests,
      errorTests,
      unmeasuredTests,
      uniqueReachableProdLines: lineToTests.size,
      zeroReachableCovCount: zeroReachableCovTests.length,
      zeroExclusiveCovCount: zeroExclusiveCovTests.length,
    },
    zeroReachableCovTests,
    zeroExclusiveCovTests,
    tests,
  };
}

if (import.meta.url === `file://${process.argv[1]?.replaceAll("\\", "/")}` || process.argv[1]?.endsWith("cov-rust.mjs")) {
  const args = process.argv.slice(2);
  const get = flag => {
    const idx = args.indexOf(flag);
    return idx >= 0 ? args[idx + 1] : null;
  };
  const root = get("--root") || DEFAULT_REPO_ROOT;
  const packageName = get("--package");
  const filter = get("--filter");
  const limit = get("--limit") ? Number(get("--limit")) : null;
  const targetDir = get("--target-dir");
  const asJson = args.includes("--json");
  const result = collectRustDynamicContexts(root, { packageName, filter, limit, targetDir });
  if (asJson) {
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  } else if (result.exitCode === EXIT_UNMEASURED) {
    process.stderr.write(`[UNMEASURED] ${result.error}\n`);
  } else {
    const s = result.summary;
    process.stdout.write(
      `Rust 逐用例动态覆盖（${s.package}）：用例=${s.totalTests} | 可达生产段=${s.uniqueReachableProdLines} | 0覆盖=${s.zeroReachableCovCount} | 0独占=${s.zeroExclusiveCovCount}\n`,
    );
  }
  process.exit(result.exitCode);
}
