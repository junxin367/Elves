// Harness UI 状态与回归测试兼容总入口（兼容 `node --test scripts/harness-ui-state.test.mjs` 与递归 `scripts/**/*.test.mjs` 默认发现）。
// 全部测试按功能域拆分至 `scripts/harness-ui-state/*.case.mjs`（故意不用 `.test.mjs` 后缀，避免递归 `*.test.mjs` 同时命中总入口与子文件导致双跑）；
// 推荐并行全量运行：`node --test "scripts/harness-ui-state/*.case.mjs"`（CI 已显式选择该模式多进程并行，不可与本总入口同传）。
//
// 防单进程 OOM 架构设计：
// 全部 `.case.mjs` 合计调用 450+ 次 `withHarnessMocks` / `createHarnessModuleLoader`，Node 22 原生 ESM ModuleMap
// 在单进程内永不淘汰带独立 `?harnessLoader=` 查询串的模块图；若单进程静态导入全部用例文件，常驻内存会线性膨胀至 ~4.4 GiB
// 并撞击 V8 堆顶。因此默认全量模式动态扫描磁盘 `scripts/harness-ui-state/*.case.mjs`，并通过 `scripts/hidden-process.mjs`（无窗口）
// 按与外层 `node --test` 协同的受控并发拆分为独立子进程隔离执行，每个子进程结束后由操作系统 100% 回收全部模块图内存；
// 仅当显式传入 `--test-name-pattern` / `--test-skip-pattern` / `--test-only` / `--test-shard`
// 或设置 `HARNESS_UI_STATE_IN_PROCESS=1` 时，才在当前进程动态导入以保持原生筛选与分片语义。

import { readdirSync } from "node:fs";
import { availableParallelism } from "node:os";
import { resolve } from "node:path";
import { describe, test } from "node:test";
import { pathToFileURL } from "node:url";
import "./harness-test-safety.mjs";
import { execFileHidden } from "./hidden-process.mjs";

const CASE_DIR = resolve(import.meta.dirname, "harness-ui-state");
const DEFAULT_CASE_TIMEOUT_MS = 180_000;
const FAILURE_EXCERPT_MAX_CHARS = 3500;
const STDERR_EXCERPT_MAX_CHARS = 2000;

function discoverCaseFiles(caseDir = CASE_DIR) {
  const files = readdirSync(caseDir, { withFileTypes: true })
    .filter(entry => entry.isFile() && entry.name.endsWith(".case.mjs"))
    .map(entry => entry.name)
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  if (files.length === 0) {
    throw new Error(`未在 ${caseDir} 发现任何 *.case.mjs 测试文件`);
  }
  return files;
}

function hasInProcessFilterOrShard(execArgv = process.execArgv) {
  return execArgv.some(arg =>
    arg === "--test-name-pattern"
    || arg.startsWith("--test-name-pattern=")
    || arg === "--test-skip-pattern"
    || arg.startsWith("--test-skip-pattern=")
    || arg === "--test-only"
    || arg === "--test-shard"
    || arg.startsWith("--test-shard=")
  );
}

function readCliOptionValue(execArgv, flagName) {
  const prefix = `${flagName}=`;
  let found = null;
  for (let i = 0; i < execArgv.length; i++) {
    const arg = execArgv[i];
    if (arg.startsWith(prefix)) {
      found = arg.slice(prefix.length);
    } else if (arg === flagName && i + 1 < execArgv.length) {
      found = execArgv[++i];
    }
  }
  return found;
}

function parsePositiveInt(raw) {
  if (raw === null || raw === undefined) return null;
  const trimmed = String(raw).trim();
  if (!/^\d+$/.test(trimmed)) return null;
  const value = Number.parseInt(trimmed, 10);
  return Number.isSafeInteger(value) && value >= 1 ? value : null;
}

function resolveInnerConcurrency(execArgv = process.execArgv, env = process.env, cpuCount = availableParallelism()) {
  const cpus = Math.max(1, cpuCount || 1);
  const envOverride = parsePositiveInt(env.HARNESS_UI_STATE_CONCURRENCY);
  if (envOverride !== null) {
    return envOverride;
  }
  const outerCap = parsePositiveInt(readCliOptionValue(execArgv, "--test-concurrency"));
  if (outerCap !== null) {
    return Math.min(4, outerCap);
  }
  if (env.NODE_TEST_CONTEXT) {
    return Math.min(2, cpus);
  }
  return Math.min(4, cpus);
}

function extractTapSummary(stdout) {
  const lines = stdout.split(/\r?\n/);
  const summaryLines = [];
  for (let i = lines.length - 1; i >= 0 && summaryLines.length < 12; i--) {
    const line = lines[i];
    if (!line.trim()) {
      if (summaryLines.length > 0) break;
      continue;
    }
    if (/^(?:1\.\.\d+|# (?:tests|suites|pass|fail|cancelled|skipped|todo|duration_ms)\b)/.test(line)) {
      summaryLines.unshift(line);
      continue;
    }
    break;
  }
  return summaryLines.join("\n").trim();
}

function extractFailureExcerpt(stdout, stderr) {
  const out = String(stdout || "").trim();
  const err = String(stderr || "").trim();
  const sections = [];

  if (out) {
    const match = /(?:^|\n)([ \t]*not ok\b)/.exec(out);
    if (match) {
      const notOkStart = match.index + (out[match.index] === "\n" ? 1 : 0);
      const sliceEnd = Math.min(out.length, notOkStart + FAILURE_EXCERPT_MAX_CHARS);
      let excerpt = out.slice(notOkStart, sliceEnd).trimEnd();
      const truncated = sliceEnd < out.length;
      if (truncated) {
        excerpt += "\n... [stdout 失败摘录已截断]";
      }
      sections.push(excerpt);

      if (err) {
        sections.push(
          `[stderr]\n${err.length > STDERR_EXCERPT_MAX_CHARS ? `${err.slice(0, STDERR_EXCERPT_MAX_CHARS)}\n... [stderr 已截断]` : err}`
        );
      }

      if (truncated) {
        const tapSummary = extractTapSummary(out);
        if (tapSummary) {
          sections.push(`[TAP 统计]\n${tapSummary}`);
        }
      }
    } else {
      const head = out.length > FAILURE_EXCERPT_MAX_CHARS
        ? `${out.slice(0, FAILURE_EXCERPT_MAX_CHARS).trimEnd()}\n... [stdout 已截断]`
        : out;
      sections.push(head);
      if (err) {
        sections.push(
          `[stderr]\n${err.length > STDERR_EXCERPT_MAX_CHARS ? `${err.slice(0, STDERR_EXCERPT_MAX_CHARS)}\n... [stderr 已截断]` : err}`
        );
      }
    }
  } else if (err) {
    sections.push(
      `[stderr]\n${err.length > STDERR_EXCERPT_MAX_CHARS ? `${err.slice(0, STDERR_EXCERPT_MAX_CHARS)}\n... [stderr 已截断]` : err}`
    );
  }

  return sections.join("\n\n").trim();
}

const repoRoot = resolve(import.meta.dirname, "..");
const caseFiles = discoverCaseFiles();

if (hasInProcessFilterOrShard() || process.env.HARNESS_UI_STATE_IN_PROCESS === "1") {
  for (const fileName of caseFiles) {
    await import(pathToFileURL(resolve(CASE_DIR, fileName)).href);
  }
} else {
  const concurrency = resolveInnerConcurrency();
  const outerTimeoutMs = parsePositiveInt(readCliOptionValue(process.execArgv, "--test-timeout"));
  const hasForceExit = process.execArgv.includes("--test-force-exit");
  // 未传外层 --test-timeout 时使用 180s 硬兜底；透传外层超时时留出 10s 缓冲便于子进程先输出完整 TAP 超时诊断。
  const execTimeoutMs = outerTimeoutMs !== null ? outerTimeoutMs + 10_000 : DEFAULT_CASE_TIMEOUT_MS;

  // 剥离外层 node --test 注入的 NODE_TEST_CONTEXT，确保每个子进程作为独立顶层 test runner 运行并完整输出 TAP 诊断。
  const childEnv = { ...process.env };
  delete childEnv.NODE_TEST_CONTEXT;

  describe("harness-ui-state（多进程隔离总入口）", { concurrency }, () => {
    for (const fileName of caseFiles) {
      const fullPath = resolve(CASE_DIR, fileName);
      const childArgs = ["--test"];
      if (outerTimeoutMs !== null) {
        childArgs.push(`--test-timeout=${outerTimeoutMs}`);
      }
      if (hasForceExit) {
        childArgs.push("--test-force-exit");
      }
      childArgs.push(fullPath);

      test(fileName, async t => {
        try {
          await execFileHidden(process.execPath, childArgs, {
            cwd: repoRoot,
            env: childEnv,
            maxBuffer: 16 * 1024 * 1024,
            signal: t.signal,
            timeout: execTimeoutMs,
          });
        } catch (error) {
          const excerpt = extractFailureExcerpt(error?.stdout, error?.stderr);
          const statusDetail = error?.killed && error?.signal
            ? `被信号终止 ${error.signal}（超时或已取消）`
            : `退出码 ${error?.code ?? "unknown"}`;
          throw new Error(
            `${fileName} 子进程测试失败（${statusDetail}）：\n${excerpt || error?.message || String(error)}`
          );
        }
      });
    }
  });
}
