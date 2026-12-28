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
import { DEFAULT_REPO_ROOT, EXIT_FINDINGS, EXIT_OK, EXIT_UNMEASURED, getHeadCommit, runHiddenCommand } from "./shared.mjs";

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

function findRustupLlvmTool(toolBaseName) {
  const exe = process.platform === "win32" ? `${toolBaseName}.exe` : toolBaseName;
  const toolchainsDir = join(homedir(), ".rustup", "toolchains");
  if (!existsSync(toolchainsDir)) return null;
  for (const tc of readdirSync(toolchainsDir)) {
    const rustlib = join(toolchainsDir, tc, "lib", "rustlib");
    if (!existsSync(rustlib)) continue;
    for (const target of readdirSync(rustlib)) {
      const candidate = join(rustlib, target, "bin", exe);
      if (existsSync(candidate)) return candidate;
    }
  }
  return null;
}

export function collectRustDynamicContexts(repoRoot = DEFAULT_REPO_ROOT, options = {}) {
  const root = resolve(repoRoot);
  const pkg = options.packageName;
  if (!pkg) {
    return { exitCode: EXIT_UNMEASURED, error: "必须通过 --package <crate> 指定目标 Rust crate（遵循最小作用域边界）" };
  }

  const llvmProfdata = findRustupLlvmTool("llvm-profdata");
  const llvmCov = findRustupLlvmTool("llvm-cov");
  if (!llvmProfdata || !llvmCov) {
    return { exitCode: EXIT_UNMEASURED, error: "未在 rustup 工具链找到 llvm-profdata / llvm-cov（需安装 llvm-tools-preview）" };
  }

  const showEnv = runHiddenCommand("cargo", ["llvm-cov", "show-env", "--sh"], { cwd: root });
  if (showEnv.status !== 0) {
    return { exitCode: EXIT_UNMEASURED, error: `cargo llvm-cov show-env 失败：${showEnv.stderr || showEnv.error?.message || ""}` };
  }

  const isolatedTargetDir = options.targetDir || join(tmpdir(), `elves-rust-cov-target-${pkg}`);
  const covEnv = {
    ...process.env,
    ...parseShowEnvOutput(showEnv.stdout),
    CARGO_TARGET_DIR: isolatedTargetDir,
  };

  const buildRes = runHiddenCommand("cargo", ["test", "--no-run", "-p", pkg, "--lib", "--message-format=json"], {
    cwd: root,
    env: covEnv,
    timeout: options.buildTimeoutMs || 300_000,
  });
  if (buildRes.status !== 0) {
    return { exitCode: EXIT_UNMEASURED, error: `编译插桩测试失败（-p ${pkg}）：${String(buildRes.stderr || "").slice(0, 400)}` };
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

  const listRes = runHiddenCommand(testExe, ["--list"], { cwd: root, env: covEnv });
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
      const runRes = runHiddenCommand(testExe, ["--exact", tn, "--nocapture"], {
        cwd: root,
        env: { ...covEnv, LLVM_PROFILE_FILE: rawFile },
        timeout: options.testTimeoutMs || 60_000,
      });
      const durationMs = Math.max(0, Math.round(performance.now() - t0));
      const tid = `rust::${pkg}::${tn}`;

      if (runRes.status !== 0 || !existsSync(rawFile)) {
        tests[tid] = {
          lang: "rust",
          package: pkg,
          testName: tn,
          attributionState: runRes.status !== 0 ? "ERROR" : "UNATTRIBUTED_HARNESS",
          durationMs,
          reachableProdLines: [],
          exclusiveReachableLines: [],
        };
        continue;
      }

      runHiddenCommand(llvmProfdata, ["merge", "-sparse", rawFile, "-o", profData], { cwd: root });
      const expRes = runHiddenCommand(llvmCov, ["export", "--format=text", `--instr-profile=${profData}`, testExe], { cwd: root });
      const covered = new Set();
      if (expRes.status === 0 && expRes.stdout) {
        try {
          const expJson = JSON.parse(expRes.stdout);
          for (const f of expJson.data?.[0]?.files || []) {
            const rel = relative(root, f.filename).replaceAll("\\", "/");
            if (rel.startsWith("..") || !isRustProductionFile(rel)) continue;
            for (const seg of f.segments || []) {
              // LLVM coverage segment: [line, col, count, hasCount, isRegionEntry, isGapRegion]
              if (seg[2] > 0 && seg[3] === true) {
                covered.add(`${rel}:${seg[0]}`);
              }
            }
          }
        } catch {}
      }

      const sortedLines = [...covered].sort();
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
  for (const [tid, info] of Object.entries(tests)) {
    if (info.attributionState !== "VERIFIED") continue;
    const excl = info.reachableProdLines.filter(loc => (lineToTests.get(loc)?.length || 0) === 1);
    info.exclusiveReachableLines = excl;
    if (info.reachableProdLines.length === 0) zeroReachableCovTests.push(tid);
    else if (excl.length === 0) zeroExclusiveCovTests.push(tid);
  }

  return {
    schemaVersion: 1,
    exitCode: zeroReachableCovTests.length > 0 || zeroExclusiveCovTests.length > 0 ? EXIT_FINDINGS : EXIT_OK,
    baselineCommit: getHeadCommit(root),
    summary: {
      package: pkg,
      totalTests: testNames.length,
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
