/**
 * ARCH-R14 运行时前端源码读取门禁脚本。
 *
 * 用户与复核执行要求（见 `docs/待跟进/2026-12-12-ARCH-复核整改执行提示词.md` R14）：
 * 1. 运行 `.github/workflows/main-tests.yml` 中 `node --test` 的全部前端测试文件；
 * 2. 通过 `NODE_OPTIONS=--import=<probe>` 预加载 `scripts/test-source-read-probe.mjs`，在运行时精确捕获
 *    包括变量拼路径、目录遍历、数组解构遍历、辅助模块封装在内的所有 `assets/harness` 下 JS 源码读取；
 * 3. 按测试文件统计去重后的被读取源码文件数，与 `scripts/arch-ratchets.json` 中的
 *    `metrics.testRuntimeHarnessJsSourceReads` 比对（按文件封顶、只降不升、新测试文件必须为 0、目标 0）；
 * 4. 传入 `--update` 时严格单调收紧基线，任何一项超限或测试异常退出均拒绝写入并返回非零码。
 */

import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { spawnHiddenSync } from "./hidden-process.mjs";

export const DEFAULT_BASELINE_REL_PATH = "scripts/arch-ratchets.json";
export const DEFAULT_WORKFLOW_REL_PATH = ".github/workflows/main-tests.yml";
export const PROBE_SCRIPT_PATH = resolve(import.meta.dirname, "test-source-read-probe.mjs");

function normalizeRelPath(relPath) {
  return String(relPath || "")
    .replaceAll("\\", "/")
    .replace(/^\.\//, "");
}

function compareAscii(a, b) {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

function expandSimpleGlob(repoRoot, token) {
  const cleaned = token.replace(/^["']|["']$/g, "");
  if (!cleaned.includes("*")) {
    return [normalizeRelPath(cleaned)];
  }
  const slashIdx = cleaned.lastIndexOf("/");
  const dirRel = slashIdx >= 0 ? cleaned.slice(0, slashIdx) : "";
  const pattern = slashIdx >= 0 ? cleaned.slice(slashIdx + 1) : cleaned;
  const regex = new RegExp(`^${pattern.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, "[^/]*")}$`);
  const absDir = join(repoRoot, dirRel);
  if (!existsSync(absDir)) return [];
  const matches = [];
  for (const entry of readdirSync(absDir, { withFileTypes: true })) {
    if (entry.isFile() && regex.test(entry.name)) {
      matches.push(normalizeRelPath(dirRel ? `${dirRel}/${entry.name}` : entry.name));
    }
  }
  return matches.sort(compareAscii);
}

/**
 * 解析 `.github/workflows/main-tests.yml` 中 `node --test` 命令行的全部测试文件清单。
 */
export function parseCiNodeTestFiles(repoRoot, workflowRelPath = DEFAULT_WORKFLOW_REL_PATH) {
  const workflowAbs = join(repoRoot, workflowRelPath);
  if (!existsSync(workflowAbs)) {
    throw new Error(`未找到 CI 工作流文件：${workflowAbs}`);
  }
  const text = readFileSync(workflowAbs, "utf8");
  const lines = text.split(/\r?\n/);
  const files = [];
  let found = false;

  for (const line of lines) {
    const m = /^\s*run:\s*node\s+--test\b(.*)$/.exec(line);
    if (!m) continue;
    found = true;
    const rawArgs = m[1].trim();
    const tokens = rawArgs.match(/"[^"]+"|'[^']+'|\S+/g) || [];
    for (const tok of tokens) {
      if (tok.startsWith("-")) continue;
      files.push(...expandSimpleGlob(repoRoot, tok));
    }
  }

  if (!found || files.length === 0) {
    throw new Error(`未在 ${workflowRelPath} 中找到有效的 node --test 文件清单`);
  }

  return [...new Set(files)].sort(compareAscii);
}

export function parseProbeLogs(logDirOrFile) {
  const byFileTargets = new Map();
  if (!existsSync(logDirOrFile)) return byFileTargets;
  const files = [];
  if (logDirOrFile.endsWith(".ndjson")) {
    files.push(logDirOrFile);
  } else {
    for (const entry of readdirSync(logDirOrFile, { withFileTypes: true })) {
      if (entry.isFile() && entry.name.endsWith(".ndjson")) {
        files.push(join(logDirOrFile, entry.name));
      }
    }
  }
  for (const logPath of files) {
    const content = readFileSync(logPath, "utf8");
    for (const rawLine of content.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line) continue;
      let rec;
      try {
        rec = JSON.parse(line);
      } catch {
        continue;
      }
      const testFile = normalizeRelPath(rec?.testFile || "");
      const target = normalizeRelPath(rec?.target || "");
      if (!testFile || !target) continue;
      if (!byFileTargets.has(testFile)) byFileTargets.set(testFile, new Set());
      byFileTargets.get(testFile).add(target);
    }
  }
  return byFileTargets;
}

/**
 * 注入运行时探针执行测试文件清单并统计每个测试文件实际读取的 `assets/harness` 下 JS 去重文件数。
 */
export function measureRuntimeTestSourceReads(repoRoot, options = {}) {
  const root = resolve(repoRoot);
  const testFiles =
    options.testFiles && options.testFiles.length > 0
      ? options.testFiles.map(normalizeRelPath)
      : parseCiNodeTestFiles(root, options.workflowRelPath || DEFAULT_WORKFLOW_REL_PATH);
  const concurrency = Number.isInteger(options.concurrency) && options.concurrency > 0 ? options.concurrency : 4;
  const probePath = options.probePath ? resolve(options.probePath) : PROBE_SCRIPT_PATH;

  const tempDir = mkdtempSync(join(tmpdir(), "elves-source-read-probe-"));

  try {
    const importFlag = `--import=${pathToFileURL(probePath).href}`;
    const existingNodeOpts = String(process.env.NODE_OPTIONS || "").trim();
    const nextNodeOpts = existingNodeOpts ? `${existingNodeOpts} ${importFlag}` : importFlag;

    const childEnv = {
      ...process.env,
      NODE_OPTIONS: nextNodeOpts,
      ELVES_SOURCE_READ_PROBE_ROOT: root,
      ELVES_SOURCE_READ_PROBE_DIR: tempDir,
    };
    // 清除可能遗留的外层归属变量与嵌套 node --test 上下文，保证每个测试子进程独立执行并以自身 `process.argv[1]` 归属
    delete childEnv.ELVES_SOURCE_READ_PROBE_OWNER;
    delete childEnv.ELVES_SOURCE_READ_PROBE_LOG;
    delete childEnv.NODE_TEST_CONTEXT;

    const proc = spawnHiddenSync(process.execPath, ["--test", `--test-concurrency=${concurrency}`, ...testFiles], {
      cwd: root,
      env: childEnv,
      encoding: "utf8",
      maxBuffer: 64 * 1024 * 1024,
    });

    const byFileTargets = parseProbeLogs(tempDir);
    const byFile = {};
    const targetsByFile = {};
    let totalFiles = 0;

    for (const [testFile, targetSet] of [...byFileTargets.entries()].sort((a, b) => compareAscii(a[0], b[0]))) {
      const sortedTargets = [...targetSet].sort(compareAscii);
      if (sortedTargets.length > 0) {
        byFile[testFile] = sortedTargets.length;
        targetsByFile[testFile] = sortedTargets;
        totalFiles += sortedTargets.length;
      }
    }

    return {
      testFiles,
      testRunOk: !proc.error && proc.status === 0,
      exitCode: proc.error ? 1 : (proc.status ?? 1),
      toolError: proc.error ? proc.error.message : null,
      stdout: String(proc.stdout || ""),
      stderr: String(proc.stderr || ""),
      totalFiles,
      byFile,
      targetsByFile,
    };
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
}

export function evaluateRuntimeSourceReads(measured, baselineDoc, options = {}) {
  const bm = baselineDoc?.metrics?.testRuntimeHarnessJsSourceReads;
  if (!bm || typeof bm !== "object") {
    throw new Error("基线文件缺少 metrics.testRuntimeHarnessJsSourceReads 配置");
  }

  const maxByFile = bm.maxByFile || {};
  const details = [];

  if (!measured.testRunOk && !options.ignoreTestFailures) {
    details.push(
      measured.toolError
        ? `测试进程启动失败：${measured.toolError}`
        : `前端测试未全部通过（exit=${measured.exitCode}），无法确认运行时源码读取门禁通过`,
    );
  }

  for (const [file, cnt] of Object.entries(measured.byFile).sort((a, b) => compareAscii(a[0], b[0]))) {
    const cap = Object.prototype.hasOwnProperty.call(maxByFile, file) ? maxByFile[file] : 0;
    if (cnt > cap) {
      details.push(
        cap === 0
          ? `新测试或已清零测试文件禁止运行时读取 assets/harness/**/*.js：${file}（读取 ${cnt} 个源码文件）`
          : `${file} 运行时读取源码文件数超过封顶：${cnt} > ${cap}`,
      );
    }
  }

  if (measured.totalFiles > bm.maxTotalFiles) {
    details.push(`运行时读取总文件数超基线：${measured.totalFiles} > ${bm.maxTotalFiles}`);
  }

  const ok = details.length === 0;
  return {
    ok,
    measuredFileCount: Object.keys(measured.byFile).length,
    baselineFileCount: Object.keys(maxByFile).length,
    totalFiles: measured.totalFiles,
    maxTotalFiles: bm.maxTotalFiles,
    details,
  };
}

export function buildTightenedRuntimeBaseline(measured, baselineDoc, meta = {}) {
  const evaluation = evaluateRuntimeSourceReads(measured, baselineDoc);
  if (!evaluation.ok) {
    return {
      ok: false,
      changed: false,
      nextBaseline: null,
      evaluation,
    };
  }

  const prev = baselineDoc.metrics.testRuntimeHarnessJsSourceReads;
  const nextMetrics = structuredClone(baselineDoc.metrics);
  const nextByFile = {};
  let changed = false;

  for (const file of Object.keys(prev.maxByFile || {}).sort(compareAscii)) {
    const prevCap = prev.maxByFile[file];
    const curVal = measured.byFile[file] || 0;
    const tightened = Math.min(prevCap, curVal);
    if (tightened < prevCap) changed = true;
    if (tightened > 0) nextByFile[file] = tightened;
  }

  if (measured.totalFiles < prev.maxTotalFiles) {
    nextMetrics.testRuntimeHarnessJsSourceReads.maxTotalFiles = measured.totalFiles;
    changed = true;
  }
  nextMetrics.testRuntimeHarnessJsSourceReads.maxByFile = nextByFile;

  const nextBaseline = {
    ...baselineDoc,
    ...(changed && meta.commit ? { baselineCommit: meta.commit } : {}),
    ...(changed && meta.updatedAt ? { measuredAt: meta.updatedAt } : {}),
    metrics: nextMetrics,
  };

  return {
    ok: true,
    changed,
    nextBaseline,
    evaluation,
  };
}

export function formatRuntimeSourceReadReport(measured, evaluation, baselineDoc) {
  const lines = [];
  const commit = baselineDoc?.baselineCommit || "unknown";
  lines.push(`Elves 测试运行时前端源码读取门禁（基线提交：${commit}）`);
  lines.push("--------------------------------------------------------------------------------");
  lines.push(
    `运行测试文件数: ${measured.testFiles.length} | 测试执行: ${measured.testRunOk ? "全部通过" : `失败(exit=${measured.exitCode})`}`,
  );
  lines.push(
    `[${evaluation.ok ? "通过" : "违规"}] 测试运行时读取 assets/harness/**/*.js | 当前值: ${evaluation.totalFiles} 个去重文件（${evaluation.measuredFileCount} 个测试文件） | 基线值: ≤ ${evaluation.maxTotalFiles}（${evaluation.baselineFileCount} 个测试文件封顶，新文件 0，目标 0）`,
  );
  for (const detail of evaluation.details) {
    lines.push(`       -> ${detail}`);
  }
  const topFiles = Object.entries(measured.byFile).sort((a, b) => b[1] - a[1] || compareAscii(a[0], b[0]));
  if (topFiles.length > 0) {
    lines.push("读取源码的测试文件明细：");
    for (const [file, cnt] of topFiles) {
      const cap = baselineDoc?.metrics?.testRuntimeHarnessJsSourceReads?.maxByFile?.[file] ?? 0;
      lines.push(`  - ${file}: ${cnt}（封顶 ${cap}）`);
    }
  }
  lines.push("--------------------------------------------------------------------------------");
  lines.push(evaluation.ok ? "总结论：通过" : `总结论：失败（${evaluation.details.length} 项违规）`);
  return lines.join("\n");
}

function parseCliArgs(argv) {
  const opts = {
    update: false,
    json: false,
    measureOnly: false,
    root: resolve(import.meta.dirname, ".."),
    baseline: null,
    commit: null,
    tests: null,
    concurrency: 4,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--update") opts.update = true;
    else if (arg === "--json") opts.json = true;
    else if (arg === "--measure-only") opts.measureOnly = true;
    else if (arg === "--root" && argv[i + 1]) opts.root = resolve(argv[++i]);
    else if (arg === "--baseline" && argv[i + 1]) opts.baseline = resolve(argv[++i]);
    else if (arg === "--commit" && argv[i + 1]) opts.commit = argv[++i];
    else if (arg === "--tests" && argv[i + 1]) {
      opts.tests = argv[++i]
        .split(",")
        .map(s => s.trim())
        .filter(Boolean);
    } else if (arg === "--concurrency" && argv[i + 1]) {
      opts.concurrency = Number(argv[++i]) || 4;
    } else {
      throw new Error(`不支持的参数：${arg}`);
    }
  }
  if (!opts.baseline) {
    opts.baseline = join(opts.root, DEFAULT_BASELINE_REL_PATH);
  }
  return opts;
}

export function runCli(argv = process.argv.slice(2), options = {}) {
  const cli = parseCliArgs(argv);
  const measured =
    options.measured ||
    measureRuntimeTestSourceReads(cli.root, {
      testFiles: cli.tests,
      concurrency: cli.concurrency,
    });

  if (cli.measureOnly) {
    console.log(
      JSON.stringify(
        {
          testRunOk: measured.testRunOk,
          exitCode: measured.exitCode,
          testFileCount: measured.testFiles.length,
          totalFiles: measured.totalFiles,
          byFile: measured.byFile,
        },
        null,
        2,
      ),
    );
    return measured.testRunOk ? 0 : 1;
  }

  if (!existsSync(cli.baseline)) {
    throw new Error(`未找到基线文件：${cli.baseline}`);
  }
  const baselineDoc = JSON.parse(readFileSync(cli.baseline, "utf8"));

  if (cli.update) {
    const res = buildTightenedRuntimeBaseline(measured, baselineDoc, {
      commit: cli.commit,
      updatedAt: new Date().toISOString().slice(0, 10),
    });
    if (!res.ok) {
      if (cli.json) {
        console.error(JSON.stringify({ ok: false, updated: false, evaluation: res.evaluation }, null, 2));
      } else {
        console.error(formatRuntimeSourceReadReport(measured, res.evaluation, baselineDoc));
        console.error("拒绝 --update：存在超基线或测试失败项，禁止调高基线。");
      }
      return 1;
    }
    if (res.changed) {
      writeFileSync(cli.baseline, `${JSON.stringify(res.nextBaseline, null, 2)}\n`, "utf8");
    }
    if (cli.json) {
      console.log(JSON.stringify({ ok: true, updated: res.changed, evaluation: res.evaluation }, null, 2));
    } else {
      console.log(formatRuntimeSourceReadReport(measured, res.evaluation, res.nextBaseline));
      console.log(res.changed ? `已收紧并写入基线：${cli.baseline}` : "基线已处于最紧状态，无需写入。");
    }
    return 0;
  }

  const evaluation = evaluateRuntimeSourceReads(measured, baselineDoc);
  if (cli.json) {
    console.log(JSON.stringify({ ok: evaluation.ok, evaluation, byFile: measured.byFile }, null, 2));
  } else {
    console.log(formatRuntimeSourceReadReport(measured, evaluation, baselineDoc));
  }
  return evaluation.ok ? 0 : 1;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    process.exitCode = runCli(process.argv.slice(2));
  } catch (err) {
    console.error(`check-test-source-reads 执行失败：${err?.message || err}`);
    process.exitCode = 1;
  }
}
