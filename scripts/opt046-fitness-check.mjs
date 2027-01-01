/**
 * OPT-046 跨 WSL 边界进程治理与引擎会话生命周期重构：FF-01 ～ FF-11 三态自动化架构门禁脚本。
 *
 * 退出码契约（强约束，遵循 .agents/rules/empirical-thinking.md）：
 * - 0 (PASS)：全部所选门禁均真实命中（N > 0）且达标；
 * - 1 (FAIL)：存在任一门禁不达标或故障注入漏报；
 * - 2 (UNMEASURED)：存在任一门禁命中 0 项、探针脚本缺失或前置状态未满足（绝不假绿）。
 *
 * 安全红线：
 * - 严格经 scripts/hidden-process.mjs 无窗口执行所有子进程；
 * - 严禁对任何真实 WSL 发行版执行 --terminate / --unregister / --shutdown（FF-02 统一使用
 *   Rust 侧 override_wsl_running_for_test 与未运行假发行版名验证停机零唤醒）。
 */

import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { collectPythonTransport, collectWslGatewayPolicyViolations, normalizeRelPath, stripRustProductionTokens } from "./check-arch-ratchets.mjs";
import { spawnHiddenSync } from "./hidden-process.mjs";

const REPO_ROOT = resolve(import.meta.dirname, "..");

export const EXIT_PASS = 0;
export const EXIT_FAIL = 1;
export const EXIT_UNMEASURED = 2;

export const ALL_FITNESS_IDS = ["FF-01", "FF-02", "FF-03", "FF-04", "FF-05", "FF-06", "FF-07", "FF-08", "FF-09", "FF-10", "FF-11"];

/** 解析主工作区的 cargo-slot.mjs（隔离工作树内自动向上溯源至主仓库）。 */
function resolveCargoSlotScript(root) {
  const rel = join("docs", "待跟进", "attachments", "OPT-046", "执行", "脚本", "cargo-slot.mjs");
  const candidates = [join(root, rel), resolve(root, "..", "..", rel)];
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

/** 解析 Rust 测试输出中的 running N tests / passed / failed 统计，确保 N > 0。 */
export function parseCargoTestOutput(output) {
  const text = String(output || "");
  let totalRunning = 0;
  let totalPassed = 0;
  let totalFailed = 0;
  let totalIgnored = 0;
  for (const m of text.matchAll(/running (\d+) tests?/g)) {
    totalRunning += Number(m[1]);
  }
  for (const m of text.matchAll(/test result:\s*(?:ok|FAILED)\.\s*(\d+) passed;\s*(\d+) failed;\s*(\d+) ignored/g)) {
    totalPassed += Number(m[1]);
    totalFailed += Number(m[2]);
    totalIgnored += Number(m[3]);
  }
  return {
    running: totalRunning,
    passed: totalPassed,
    failed: totalFailed,
    ignored: totalIgnored,
    executed: totalPassed + totalFailed,
  };
}

/** 解析 Python unittest / 自定义三态脚本输出，核验执行用例数 N > 0。 */
export function parsePythonTestOutput(output) {
  const text = String(output || "");
  const ranMatch = text.match(/Ran (\d+) tests? in/i);
  if (ranMatch) {
    const executed = Number(ranMatch[1]);
    const failed = /\bFAILED\b/.test(text) ? 1 : 0;
    return { executed, failed };
  }
  const summaryMatch = text.match(/EXECUTED=(\d+)\s+PASSED=(\d+)\s+FAILED=(\d+)/);
  if (summaryMatch) {
    return {
      executed: Number(summaryMatch[1]),
      passed: Number(summaryMatch[2]),
      failed: Number(summaryMatch[3]),
    };
  }
  const okLines = text.match(/^\[PASS\]/gm) || [];
  const failLines = text.match(/^\[FAIL\]/gm) || [];
  return {
    executed: okLines.length + failLines.length,
    passed: okLines.length,
    failed: failLines.length,
  };
}

function runCargoFilter(root, cargoArgs, label) {
  const slotScript = resolveCargoSlotScript(root);
  const res = slotScript
    ? spawnHiddenSync(process.execPath, [slotScript, "--", ...cargoArgs], {
        cwd: root,
        encoding: "utf8",
        maxBuffer: 32 * 1024 * 1024,
      })
    : spawnHiddenSync("cargo", cargoArgs, {
        cwd: root,
        encoding: "utf8",
        maxBuffer: 32 * 1024 * 1024,
      });
  const combined = `${res.stdout || ""}\n${res.stderr || ""}`;
  if (res.error) {
    return { status: EXIT_UNMEASURED, label, executed: 0, detail: `启动 cargo 失败：${res.error.message}` };
  }
  if (res.status === 75) {
    return { status: EXIT_UNMEASURED, label, executed: 0, detail: "cargo-slot 排队超时（退出码 75）" };
  }
  const parsed = parseCargoTestOutput(combined);
  if (res.status !== 0) {
    const snippet = combined
      .split(/\r?\n/)
      .filter(l => /FAILED|panicked at|error\[|assertion/.test(l))
      .slice(0, 8)
      .join(" | ");
    return {
      status: EXIT_FAIL,
      label,
      executed: parsed.executed,
      detail: `退出码 ${res.status}（passed=${parsed.passed}, failed=${parsed.failed}）${snippet ? `：${snippet}` : ""}`,
    };
  }
  if (parsed.executed <= 0) {
    return {
      status: EXIT_UNMEASURED,
      label,
      executed: 0,
      detail: `过滤命中 0 条可执行用例（running=${parsed.running}, ignored=${parsed.ignored}），判定没测到`,
    };
  }
  return {
    status: EXIT_PASS,
    label,
    executed: parsed.executed,
    detail: `passed=${parsed.passed}, failed=0, ignored=${parsed.ignored}`,
  };
}

function runPythonScript(root, relScript, extraArgs = [], label = relScript) {
  const fullPath = join(root, relScript);
  if (!existsSync(fullPath)) {
    return { status: EXIT_UNMEASURED, label, executed: 0, detail: `测试脚本不存在：${relScript}` };
  }
  const res = spawnHiddenSync("python", [relScript, ...extraArgs], {
    cwd: root,
    encoding: "utf8",
    maxBuffer: 32 * 1024 * 1024,
  });
  const combined = `${res.stdout || ""}\n${res.stderr || ""}`;
  if (res.error) {
    return { status: EXIT_UNMEASURED, label, executed: 0, detail: `启动 python 失败：${res.error.message}` };
  }
  if (res.status === EXIT_UNMEASURED) {
    return { status: EXIT_UNMEASURED, label, executed: 0, detail: combined.trim().slice(-400) || "脚本返回退出码 2 (UNMEASURED)" };
  }
  const parsed = parsePythonTestOutput(combined);
  if (res.status !== 0) {
    return {
      status: EXIT_FAIL,
      label,
      executed: parsed.executed,
      detail: `退出码 ${res.status}：${combined.trim().split(/\r?\n/).slice(-8).join(" | ")}`,
    };
  }
  if (parsed.executed <= 0) {
    return { status: EXIT_UNMEASURED, label, executed: 0, detail: "脚本退出 0 但未检测到有效执行用例数 (N=0)，判定没测到" };
  }
  return { status: EXIT_PASS, label, executed: parsed.executed, detail: `executed=${parsed.executed}, failed=0` };
}

function resolveWindowsWslExe() {
  const progW6432 = process.env.ProgramW6432 || process.env.ProgramFiles || "C:\\Program Files";
  const preferred = join(progW6432, "WSL", "wsl.exe");
  if (existsSync(preferred)) return preferred;
  const sysRoot = process.env.SystemRoot || "C:\\Windows";
  const fallback = join(sysRoot, "System32", "wsl.exe");
  return existsSync(fallback) ? fallback : "wsl.exe";
}

function walkRustProdFiles(root) {
  const out = [];
  const roots = [join(root, "crates"), join(root, "apps")].filter(dir => existsSync(dir));
  const ignored = new Set(["target", "node_modules", ".git", "__pycache__", "dist", "build"]);
  const stack = [...roots];
  while (stack.length > 0) {
    const dir = stack.pop();
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.isDirectory()) {
        if (!ignored.has(entry.name)) stack.push(join(dir, entry.name));
      } else if (entry.isFile() && entry.name.endsWith(".rs")) {
        const full = join(dir, entry.name);
        const rel = normalizeRelPath(relative(root, full));
        if (
          /^(?:crates\/[^/]+\/src|apps\/[^/]+\/src-tauri\/src)\/.+\.rs$/.test(rel) &&
          !rel.includes("/tests/") &&
          entry.name !== "tests.rs" &&
          !entry.name.endsWith("_tests.rs") &&
          entry.name !== "test_support.rs"
        ) {
          out.push({ full, rel });
        }
      }
    }
  }
  return out.sort((a, b) => (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0));
}

/** 扫描 Harness 嵌入式 Python 与 stdin 传输门禁（含 scripts/arch-ratchets.json requiredScripts 7 项声明）。 */
export function runWslPythonStdinAudit(root) {
  const baselinePath = join(root, "scripts", "arch-ratchets.json");
  if (!existsSync(baselinePath)) {
    return { status: EXIT_UNMEASURED, executed: 0, violations: ["缺少 scripts/arch-ratchets.json"] };
  }
  const baseline = JSON.parse(readFileSync(baselinePath, "utf8"));
  const requiredScripts = baseline?.metrics?.wslPythonStdin?.requiredScripts || [];
  const missing = new Set(requiredScripts);
  const violations = [];
  const files = walkRustProdFiles(root).filter(f => f.rel.startsWith("crates/elves-harness/src/"));
  if (files.length === 0 || requiredScripts.length === 0) {
    return { status: EXIT_UNMEASURED, executed: 0, violations: ["未扫描到 Harness 生产文件或 requiredScripts 为空"] };
  }
  for (const file of files) {
    const tokens = stripRustProductionTokens(readFileSync(file.full, "utf8"));
    collectPythonTransport(tokens, file.rel, missing, violations);
  }
  for (const name of missing) {
    violations.push(`缺少 arch-ratchets.json requiredScripts 声明：${name}`);
  }
  return {
    status: violations.length === 0 ? EXIT_PASS : EXIT_FAIL,
    executed: files.length + requiredScripts.length,
    violations,
  };
}

/** 扫描静态旧池残留（验证 2-b1 / 2-b2 / 2-b3 物理删除，绝不新旧双套并存）。 */
export function scanLegacyPoolResidues(root) {
  const findings = [];
  const checkFile = (rel, forbiddenPatterns) => {
    const full = join(root, rel);
    if (!existsSync(full)) {
      findings.push(`缺失目标文件：${rel}`);
      return;
    }
    const tokens = stripRustProductionTokens(readFileSync(full, "utf8"));
    const prodText = tokens.map(t => t.text || t.raw || "").join(" ");
    for (const { pattern, desc } of forbiddenPatterns) {
      if (pattern.test(prodText)) {
        findings.push(`${rel}: 检测到旧池残留（${desc}）`);
      }
    }
  };

  checkFile("crates/elves-harness/src/wsl_worker.rs", [
    { pattern: /\bWSL_PERSISTENT_WORKER_PY\b/, desc: "旧 wsl_worker 独立常驻 Python 脚本" },
    { pattern: /\bstruct\s+LiveWorker\b/, desc: "旧 wsl_worker LiveWorker 结构体" },
    { pattern: /\bstruct\s+WorkerPool\b/, desc: "旧 wsl_worker 双桶 WorkerPool" },
    { pattern: /\bfn\s+run_pool_idle_reaper\b/, desc: "旧 wsl_worker 独立回收循环" },
  ]);

  checkFile("crates/elves-harness/src/claude.rs", [{ pattern: /"--discover"\s*,\s*"--role"/, desc: "旧 WSL 独立 claude-shared.py --discover 进程启动" }]);

  checkFile("crates/elves-harness/src/claude_sdk/mod.rs", [
    { pattern: /"--native-id"\s*,\s*native_id/, desc: "旧 WslBackend::spawn_reader 每会话独立 Python 子进程启动" },
  ]);

  return findings;
}

/** 静态扫描全仓 FF-10（WSL 唯一网关 + 禁裸硬杀 + 旧池物理删除）。 */
export function runStaticWslPolicyAudit(root) {
  const files = walkRustProdFiles(root);
  if (files.length === 0) {
    return { status: EXIT_UNMEASURED, executed: 0, violations: ["未扫描到任何 Rust 生产源码文件"] };
  }
  const violations = [];
  for (const file of files) {
    const tokens = stripRustProductionTokens(readFileSync(file.full, "utf8"));
    violations.push(...collectWslGatewayPolicyViolations(tokens, file.rel));
  }
  violations.push(...scanLegacyPoolResidues(root));
  return {
    status: violations.length === 0 ? EXIT_PASS : EXIT_FAIL,
    executed: files.length,
    violations,
  };
}

function combineSteps(id, title, steps) {
  let worst = EXIT_PASS;
  let totalExecuted = 0;
  for (const step of steps) {
    totalExecuted += step.executed || 0;
    if (step.status === EXIT_FAIL) worst = EXIT_FAIL;
    else if (step.status === EXIT_UNMEASURED && worst !== EXIT_FAIL) worst = EXIT_UNMEASURED;
  }
  return { id, title, status: worst, executed: totalExecuted, steps };
}

function runFitnessCheck(root, id, opts) {
  switch (id) {
    case "FF-01":
      return combineSteps(id, "启动零空闲激活与 TurnSlot 零击穿", [
        runCargoFilter(root, ["test", "-p", "elves-harness", "--lib", "--", "opt046_1b1_"], "claude::reclaim 启动零激活"),
        runCargoFilter(root, ["test", "-p", "elves-harness", "--lib", "--", "opt046_1b2_"], "TurnSlot 冷快路径零击穿"),
      ]);
    case "FF-02": {
      // 安全红线：严禁关停 wsl-elves-us；统一经 override_wsl_running_for_test 与未运行假发行版名零唤醒实测。
      const steps = [
        runCargoFilter(root, ["test", "-p", "elves-harness", "--lib", "--", "wsl_gateway::wake_policy::tests"], "wsl_gateway 停机门控"),
        runCargoFilter(root, ["test", "-p", "elves-harness", "--lib", "--", "opt046_1c"], "三类 .md / 额度 / 后台任务停机零唤醒"),
        runCargoFilter(root, ["test", "-p", "elves-harness", "--lib", "--", "opt046_must1_"], "Claude / AGY 目录被动读取停机零唤醒"),
      ];
      if (opts.withWsl) {
        const isProtected = opts.withWsl.toLowerCase() === "wsl-elves-us";
        const label = isProtected ? `安全红线核验（保护常驻 ${opts.withWsl} 不关停，仅只读枚举运行态）` : `目标 WSL ${opts.withWsl} 停机零唤醒状态核验`;
        const probe = spawnHiddenSync(resolveWindowsWslExe(), ["--list", "--running", "--quiet"], { cwd: root, encoding: "utf8" });
        const runningList = String(probe.stdout || "")
          .replace(/\0/g, "")
          .split(/\r?\n/)
          .map(s => s.trim())
          .filter(Boolean);
        const isRunning = runningList.some(d => d.toLowerCase() === opts.withWsl.toLowerCase());
        const ok = isProtected ? probe.status === 0 : probe.status === 0 && !isRunning;
        steps.push({
          status: probe.status !== 0 ? EXIT_UNMEASURED : ok ? EXIT_PASS : EXIT_FAIL,
          label,
          executed: 1,
          detail: isProtected
            ? `只读 --list --running 成功（${opts.withWsl} running=${isRunning}，未执行 --terminate）`
            : `${opts.withWsl} running=${isRunning}（应为 false）`,
        });
      }
      return combineSteps(id, "停机 WSL 零唤醒（安全 Mock / 假发行版）", steps);
    }
    case "FF-03":
      return combineSteps(id, "历史 O(1) 解耦与单 Sidecar 多路复用", [
        runCargoFilter(root, ["test", "-p", "elves-harness", "--lib", "--", "wsl_sidecar::"], "WslSidecar 单实例多路复用单测"),
        runCargoFilter(root, ["test", "-p", "elves-harness", "--lib", "--", "wsl_worker::"], "wsl_worker Sidecar 委派单测"),
      ]);
    case "FF-04":
      return combineSteps(id, "AGY 常态热待机宿主 <= 4、并发零 503 与 AGY-018 分叉隔离", [
        runCargoFilter(root, ["test", "-p", "elves-harness", "--lib", "--", "antigravity::acp_pool"], "AcpPool 宿主池与上限"),
        runCargoFilter(root, ["test", "-p", "elves-harness", "--lib", "--", "antigravity::runtime_reclaim"], "两级回收收敛 <= 4 直至 0"),
        runCargoFilter(root, ["test", "-p", "elves-harness", "--lib", "--", "antigravity::tests::fork_and_sides"], "AGY-018 活跃父会话分叉隔离"),
      ]);
    case "FF-05":
      return combineSteps(id, "双时钟 60s Scale-to-Zero、时钟保洁与 Draining 跨步放行", [
        runPythonScript(root, "scripts/wsl-sidecar.test.py", ["--suite", "scale_to_zero"], "sidecar.py Draining/FIFO/尾帧/看门狗"),
        runCargoFilter(root, ["test", "-p", "elves-harness", "--lib", "--", "wsl_sidecar::"], "Rust 双时钟 60s 归零、PassivePiggyback 与时钟保洁"),
        runCargoFilter(root, ["test", "-p", "elves-harness", "--lib", "--", "wsl_worker::"], "wsl_worker 后台只读时钟保洁与冷态跳过"),
      ]);
    case "FF-06":
      return combineSteps(id, "零孤儿泄漏与 Windows 句柄继承隔离", [
        runCargoFilter(root, ["test", "-p", "elves-core", "--lib", "--", "process::"], "elves-core 句柄白名单单测"),
        runCargoFilter(root, ["test", "-p", "elves-harness", "--lib", "--", "wsl_gateway::supervision::tests"], "4 阶段优雅关闭单测"),
        runCargoFilter(root, ["test", "-p", "elves-harness", "--lib", "--", "antigravity::acp::tests"], "并发 breakaway + SupervisedWslChild EOF"),
      ]);
    case "FF-07":
      return combineSteps(id, "大历史舱壁隔离、Zygote fork 零死锁与 fd 3/4 防污染", [
        runPythonScript(root, "scripts/wsl-sidecar.test.py", ["--suite", "bulkhead_zygote"], "sidecar.py 舱壁/Zygote/fd 3/4"),
      ]);
    case "FF-08":
      return combineSteps(id, "双层工作集内存硬上限（8 会话/32 MiB/VmRSS<96 MiB）与单 inotify fd", [
        runPythonScript(root, "scripts/wsl-sidecar.test.py", ["--suite", "memory_inotify"], "sidecar.py 双层缓存与单 inotify fd"),
      ]);
    case "FF-09":
      return combineSteps(id, "钝化与 Sidecar 崩溃无损自愈", [
        runCargoFilter(root, ["test", "-p", "elves-harness", "--lib", "--", "wsl_sidecar::"], "Sidecar 崩溃按偏移重挂"),
        runCargoFilter(root, ["test", "-p", "elves-harness", "--lib", "--", "opt046_1b3_1b4_"], "Claude 钝化排空与重激活"),
      ]);
    case "FF-10": {
      const staticAudit = runStaticWslPolicyAudit(root);
      const pythonStdinAudit = runWslPythonStdinAudit(root);
      const steps = [
        {
          status: staticAudit.status,
          label: "FF-10 静态网关入口/禁裸硬杀/旧池物理删除",
          executed: staticAudit.executed,
          detail: staticAudit.violations.length === 0 ? `扫描 ${staticAudit.executed} 生产文件，0 违规` : staticAudit.violations.slice(0, 6).join(" | "),
        },
        {
          status: pythonStdinAudit.status,
          label: "arch-ratchets wslPythonStdin 与 7 个 requiredScripts 声明",
          executed: pythonStdinAudit.executed,
          detail:
            pythonStdinAudit.violations.length === 0 ? `校验 ${pythonStdinAudit.executed} 项，0 违规` : pythonStdinAudit.violations.slice(0, 6).join(" | "),
        },
        runCargoFilter(root, ["test", "-p", "elves-core", "--test", "command_policy"], "command_policy 全仓策略门禁"),
      ];
      const e20 = spawnHiddenSync(process.execPath, ["scripts/experience/check.mjs", "--only", "E20"], {
        cwd: root,
        encoding: "utf8",
      });
      const e20Out = `${e20.stdout || ""}\n${e20.stderr || ""}`;
      const e20Count = (e20Out.match(/^E20\s+/gm) || []).length;
      steps.push({
        status: e20.status === 0 && e20Count >= 3 ? EXIT_PASS : e20Count === 0 ? EXIT_UNMEASURED : EXIT_FAIL,
        label: "E20 推送契约指纹",
        executed: e20Count,
        detail: e20.status === 0 ? `${e20Count} 个后端指纹一致` : e20Out.trim().slice(-300),
      });
      return combineSteps(id, "静态防回潮门禁、旧池物理删除与 E20 指纹", steps);
    }
    case "FF-11": {
      const pyArgs = opts.withWsl ? ["--distro", opts.withWsl] : [];
      return combineSteps(id, ".md 属主/640 权限保真、软链接 403 拒绝与防唤醒", [
        runPythonScript(root, "scripts/wsl-instruction-file.test.py", pyArgs, "WSL CLAUDE.md/GEMINI.md 原生保真与软链 403"),
        runCargoFilter(root, ["test", "-p", "elves-harness", "--lib", "--", "preferences::tests::opt046_"], "preferences.rs 门控与 403 映射"),
        runCargoFilter(root, ["test", "-p", "elves-harness", "--lib", "--", "workspace::live::tests::opt046_1c1_"], "workspace UNC 禁建 RecommendedWatcher"),
      ]);
    }
    default:
      return { id, title: "未知门禁", status: EXIT_UNMEASURED, executed: 0, steps: [] };
  }
}

/**
 * 破坏性故障注入自检（--self-test-faults）：
 * 向各核心防线注入目标故障，逐条断言门禁必须明确变红（EXIT_FAIL / EXIT_UNMEASURED）；
 * 只要任一故障注入被错误放行（假绿），立即返回 EXIT_FAIL。
 */
export function runSelfTestFaults(root) {
  const cases = [];

  // 故障 1：白名单外裸调 "wsl.exe" -> FF-10 静态检查必须变红
  {
    const tokens = stripRustProductionTokens(`fn leak() { let _ = hidden_tokio_command("wsl.exe"); }`);
    const violations = collectWslGatewayPolicyViolations(tokens, "crates/elves-harness/src/injected_fault.rs");
    const caught = violations.length > 0;
    cases.push({
      name: "fault_bare_wsl_outside_allowlist",
      caught,
      detail: caught ? `已拦截：${violations[0]}` : "未拦截白名单外裸 wsl.exe！",
    });
  }

  // 故障 2：纯 WSL + 混合多行链式 kill_on_drop(true) 与 if 块内 start_kill() -> FF-10 静态检查必须全部变红
  {
    const pureTokens = stripRustProductionTokens(
      `fn leak(mut c: Child) { let mut cmd = hidden_tokio_wsl_supervised_command(); cmd.kill_on_drop(true); let _ = c.start_kill(); }`,
    );
    const pureViolations = collectWslGatewayPolicyViolations(pureTokens, "crates/elves-harness/src/wsl_sidecar/client.rs");
    const mixedTokens = stripRustProductionTokens(
      `fn leak2(mut c: Child, cond: bool) { let mut cmd = hidden_tokio_wsl_supervised_command(); cmd.arg("-d").arg("U").kill_on_drop(true); if cond { let _ = c.start_kill(); } }`,
    );
    const mixedViolations = collectWslGatewayPolicyViolations(mixedTokens, "crates/elves-harness/src/claude/runtime.rs");
    const caught = pureViolations.length >= 2 && mixedViolations.length >= 2;
    cases.push({
      name: "fault_raw_wsl_kill_on_drop_and_start_kill",
      caught,
      detail: caught
        ? `已拦截纯 WSL ${pureViolations.length} 处 + 混合多行/块级 ${mixedViolations.length} 处`
        : `漏报：pure=${pureViolations.length}, mixed=${mixedViolations.length}`,
    });
  }

  // 故障 2b：旧池残留（struct LiveWorker）注入临时目录 -> scanLegacyPoolResidues 必须变红
  {
    const tmpRoot = mkdtempSync(join(tmpdir(), "elves-opt046-legacy-fault-"));
    try {
      mkdirSync(join(tmpRoot, "crates", "elves-harness", "src", "claude_sdk"), { recursive: true });
      writeFileSync(join(tmpRoot, "crates", "elves-harness", "src", "wsl_worker.rs"), "struct LiveWorker { pid: u32 }\n", "utf8");
      writeFileSync(join(tmpRoot, "crates", "elves-harness", "src", "claude.rs"), "fn ok() {}\n", "utf8");
      writeFileSync(join(tmpRoot, "crates", "elves-harness", "src", "claude_sdk", "mod.rs"), "fn ok() {}\n", "utf8");
      const findings = scanLegacyPoolResidues(tmpRoot);
      const caught = findings.some(f => f.includes("LiveWorker"));
      cases.push({
        name: "fault_legacy_pool_residue_detected",
        caught,
        detail: caught ? `已拦截：${findings[0]}` : "未检出注入的 LiveWorker 旧池残留！",
      });
    } finally {
      rmSync(tmpRoot, { recursive: true, force: true });
    }
  }

  // 故障 2c：缺失 arch-ratchets.json requiredScripts 之一 -> runWslPythonStdinAudit 必须变红
  {
    const tmpRoot = mkdtempSync(join(tmpdir(), "elves-opt046-stdin-fault-"));
    try {
      mkdirSync(join(tmpRoot, "scripts"), { recursive: true });
      mkdirSync(join(tmpRoot, "crates", "elves-harness", "src"), { recursive: true });
      writeFileSync(
        join(tmpRoot, "scripts", "arch-ratchets.json"),
        JSON.stringify({ metrics: { wslPythonStdin: { requiredScripts: ["wsl_skill_store.py", "wsl_mcp_file.py"] } } }),
        "utf8",
      );
      writeFileSync(
        join(tmpRoot, "crates", "elves-harness", "src", "dummy.rs"),
        'static S: CachedScript = CachedScript::new("wsl_skill_store.py", include_str!("wsl_skill_store.py"));\n',
        "utf8",
      );
      const audit = runWslPythonStdinAudit(tmpRoot);
      const caught = audit.status === EXIT_FAIL && audit.violations.some(v => v.includes("wsl_mcp_file.py"));
      cases.push({
        name: "fault_missing_required_script_declaration",
        caught,
        detail: caught ? `已拦截：${audit.violations[0]}` : `未拦截缺失脚本：${JSON.stringify(audit)}`,
      });
    } finally {
      rmSync(tmpRoot, { recursive: true, force: true });
    }
  }

  // 故障 3：模拟 running 0 tests 输出 -> 三态解析器必须判 UNMEASURED (2) 绝不假绿 (0)
  {
    const parsed = parseCargoTestOutput("running 0 tests\ntest result: ok. 0 passed; 0 failed; 0 ignored; 0 measured; 2100 filtered out\n");
    const caught = parsed.executed === 0;
    cases.push({
      name: "fault_zero_tests_filter_must_not_pass",
      caught,
      detail: caught ? "正确识别 executed=0 -> 退出码 2 (UNMEASURED)" : "未能识别 0 用例假绿！",
    });
  }

  // 故障 4：真实变异生产 sidecar.py 副本驱动 WslSidecarTests（严格要求断言失败标记且杜绝 AttributeError 假红）
  const sidecarFaultPy = join(root, "scripts", "wsl-sidecar.test.py");
  if (existsSync(sidecarFaultPy)) {
    for (const faultId of ["cache_overflow", "control_block_evicted", "fd_stdout_pollution"]) {
      const res = spawnHiddenSync("python", ["scripts/wsl-sidecar.test.py", "--inject-fault", faultId], {
        cwd: root,
        encoding: "utf8",
      });
      const combined = `${res.stdout || ""}\n${res.stderr || ""}`;
      const hasMarker = combined.includes(`FAULT_VERIFIED_REAL_TEST_FAILED(${faultId})`);
      const hasCrash = /\b(?:AttributeError|NameError|SyntaxError)\b|is not defined/.test(combined);
      const caught = res.status === 1 && hasMarker && !hasCrash;
      cases.push({
        name: `fault_sidecar_${faultId}`,
        caught,
        detail: caught
          ? `变异 sidecar.py 驱动真实 WslSidecarTests 成功变红 (exit=1, verified assertion failure)`
          : `注入 ${faultId} 未满足真变红条件 (exit=${res.status}, marker=${hasMarker}, crash=${hasCrash})：${combined.trim().slice(-240)}`,
      });
    }
  } else {
    cases.push({
      name: "fault_sidecar_script_present",
      caught: false,
      detail: "缺少 scripts/wsl-sidecar.test.py，无法完成 Sidecar 故障注入自检",
    });
  }

  // 故障 5：.md 软链接返回 200 放行故障注入 -> wsl-instruction-file.test.py 必须变红
  const mdFaultPy = join(root, "scripts", "wsl-instruction-file.test.py");
  if (existsSync(mdFaultPy)) {
    for (const faultId of ["allow_symlink", "clobber_mode_640"]) {
      const res = spawnHiddenSync("python", ["scripts/wsl-instruction-file.test.py", "--inject-fault", faultId], {
        cwd: root,
        encoding: "utf8",
      });
      const combined = `${res.stdout || ""}\n${res.stderr || ""}`;
      const hasMarker = combined.includes(`FAULT_VERIFIED_REAL_TEST_FAILED(${faultId})`);
      const caught = res.status === 1 && hasMarker;
      cases.push({
        name: `fault_instruction_${faultId}`,
        caught,
        detail: caught
          ? `变异 sidecar.py 驱动真实 12 项 .md 测试成功变红 (exit=1)`
          : `注入 ${faultId} 未真变红 (exit=${res.status}, marker=${hasMarker})：${combined.trim().slice(-240)}`,
      });
    }
    // OPT-046（Neon Runtime N-B1）：经宿主机标准入口实测 ELVES_OPT046_SIDECAR_PY 缺失时返回退出码 2，
    // 防止 Windows 转发层静默覆写环境变量造成假绿。
    const missingRes = spawnHiddenSync("python", ["scripts/wsl-instruction-file.test.py"], {
      cwd: root,
      env: { ...process.env, ELVES_OPT046_SIDECAR_PY: "/nonexistent/sidecar.py" },
      encoding: "utf8",
    });
    const missingCaught = missingRes.status === EXIT_UNMEASURED;
    cases.push({
      name: "fault_instruction_missing_sidecar_returns_unmeasured",
      caught: missingCaught,
      detail: missingCaught
        ? "sidecar.py 缺失时准确返回退出码 2 (UNMEASURED)，绝不静默回退假绿"
        : `sidecar.py 缺失时返回了 ${missingRes.status} 而非 2 (UNMEASURED)`,
    });
  } else {
    cases.push({
      name: "fault_instruction_script_present",
      caught: false,
      detail: "缺少 scripts/wsl-instruction-file.test.py，无法完成 .md 软链故障注入自检",
    });
  }

  const allCaught = cases.every(c => c.caught);
  return { ok: allCaught, cases };
}

function parseArgs(argv) {
  const opts = { only: null, withWsl: null, selfTestFaults: false, json: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--only" && argv[i + 1]) {
      opts.only = argv[++i]
        .split(",")
        .map(s => s.trim().toUpperCase())
        .filter(Boolean);
    } else if (arg === "--with-wsl" && argv[i + 1]) {
      opts.withWsl = argv[++i].trim();
    } else if (arg === "--self-test-faults") {
      opts.selfTestFaults = true;
    } else if (arg === "--json") {
      opts.json = true;
    } else {
      throw new Error(`不支持的参数：${arg}`);
    }
  }
  return opts;
}

function statusTag(code) {
  if (code === EXIT_PASS) return "PASS(0)";
  if (code === EXIT_FAIL) return "FAIL(1)";
  return "UNMEASURED(2)";
}

export function main(argv = process.argv.slice(2), root = REPO_ROOT) {
  const opts = parseArgs(argv);
  if (opts.selfTestFaults) {
    const report = runSelfTestFaults(root);
    if (opts.json) {
      console.log(JSON.stringify(report, null, 2));
    } else {
      console.log("OPT-046 破坏性故障注入自检（--self-test-faults）");
      console.log("--------------------------------------------------------------------------------");
      for (const c of report.cases) {
        console.log(`[${c.caught ? "变红拦截" : "漏报失败"}] ${c.name} | ${c.detail}`);
      }
      console.log("--------------------------------------------------------------------------------");
      console.log(report.ok ? `总结论：通过（${report.cases.length}/${report.cases.length} 故障均成功变红）` : "总结论：失败（存在故障注入未变红）");
    }
    return report.ok ? EXIT_PASS : EXIT_FAIL;
  }

  const targets = opts.only && opts.only.length > 0 ? opts.only : ALL_FITNESS_IDS;
  const results = targets.map(id => runFitnessCheck(root, id, opts));
  let overall = EXIT_PASS;
  for (const r of results) {
    if (r.status === EXIT_FAIL) overall = EXIT_FAIL;
    else if (r.status === EXIT_UNMEASURED && overall !== EXIT_FAIL) overall = EXIT_UNMEASURED;
  }

  if (opts.json) {
    console.log(JSON.stringify({ exitCode: overall, results }, null, 2));
  } else {
    console.log(`OPT-046 架构适应度门禁校验（共 ${results.length} 项）`);
    console.log("--------------------------------------------------------------------------------");
    for (const r of results) {
      console.log(`[${statusTag(r.status)}] ${r.id} ${r.title} | 命中用例/对象数: ${r.executed}`);
      for (const s of r.steps) {
        console.log(`  - [${statusTag(s.status)}] ${s.label} (N=${s.executed}): ${s.detail}`);
      }
    }
    console.log("--------------------------------------------------------------------------------");
    console.log(`总退出码：${statusTag(overall)}`);
  }
  return overall;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    process.exitCode = main(process.argv.slice(2));
  } catch (err) {
    console.error(`opt046-fitness-check 执行失败：${err?.message || err}`);
    process.exitCode = EXIT_FAIL;
  }
}
