// ARCH-003 阶段 1：Harness 核心层与协议契约模块零构建 checkJs 静态类型检查脚本。
// 适配 TypeScript 7.x 原生 Go 编译器（tsgo / tsc）：直接经 spawnHiddenSync 无窗口调用原生 tsc，
// 在不产生子进程弹窗的前提下校验根目录 tsconfig.harness-core.json 登记的目标核心 JS 文件类型契约。

import { existsSync, readFileSync, realpathSync } from "node:fs";
import { dirname, relative, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";
import { resolveHarnessAstRuntime } from "./harness-ast.mjs";
import { spawnHiddenSync } from "./hidden-process.mjs";

const DEFAULT_ROOT = resolve(import.meta.dirname, "..");

function toPosixRelative(root, filePath) {
  return relative(root, filePath).replaceAll("\\", "/");
}

function normalizePathKey(filePath) {
  const normalized = resolve(filePath).replaceAll("\\", "/");
  return process.platform === "win32" ? normalized.toLowerCase() : normalized;
}

const TSC_DIAG_HEADER_RE = /^(.+)\((\d+),(\d+)\):\s*(error|warning)\s+TS(\d+):\s*(.*)$/;
const TSC_GLOBAL_DIAG_RE = /^(error|warning)\s+TS(\d+):\s*(.*)$/;

function parseTscDiagnostics(outputText, repoRoot, allowedFileKeys) {
  const lines = String(outputText || "").split(/\r?\n/);
  const diagnostics = [];
  let totalParsed = 0;
  let current = null;

  const flush = () => {
    if (!current) return;
    totalParsed += 1;
    if (current.severity === "error") {
      if (!current.filePath) {
        diagnostics.push(`[TS${current.code}] ${current.message}`);
      } else if (allowedFileKeys.has(normalizePathKey(current.filePath))) {
        const rel = toPosixRelative(repoRoot, current.filePath);
        diagnostics.push(`${rel}:${current.line}:${current.col} [TS${current.code}] ${current.message}`);
      }
    }
    current = null;
  };

  for (const line of lines) {
    const fileMatch = TSC_DIAG_HEADER_RE.exec(line);
    if (fileMatch) {
      flush();
      const [, rawPath, lineStr, colStr, severity, code, msg] = fileMatch;
      current = {
        filePath: resolve(repoRoot, rawPath),
        line: Number(lineStr),
        col: Number(colStr),
        severity,
        code,
        message: msg,
      };
      continue;
    }
    const globalMatch = TSC_GLOBAL_DIAG_RE.exec(line);
    if (globalMatch) {
      flush();
      const [, severity, code, msg] = globalMatch;
      current = {
        filePath: null,
        line: 0,
        col: 0,
        severity,
        code,
        message: msg,
      };
      continue;
    }
    if (current && line.startsWith("  ")) {
      current.message += `\n${line}`;
    } else if (line.trim()) {
      flush();
    }
  }
  flush();
  return { diagnostics, totalParsed };
}

/**
 * 校验 tsconfig.harness-core.json 覆盖的 Harness 核心/契约模块静态类型。
 * 供命令行直接执行，也供 scripts/check-harness-assets.mjs 统一挂接调用。
 *
 * @param {string} [root]
 * @param {{ tsconfigPath?: string, tsPackageJson?: string }} [options]
 * @returns {{
 *   ok: boolean,
 *   errors: string[],
 *   fileCount: number,
 *   checkedFiles: string[],
 *   elapsedMs: number,
 *   tsVersion: string | null
 * }}
 */
export function checkHarnessCoreTypes(root = DEFAULT_ROOT, options = {}) {
  const startedAt = performance.now();
  const repoRoot = resolve(root);
  const tsconfigPath = resolve(repoRoot, options.tsconfigPath || "tsconfig.harness-core.json");
  const tsPackageJson = options.tsPackageJson || process.env.HARNESS_TS_PACKAGE_JSON || resolve(repoRoot, "package.json");

  let runtime = resolveHarnessAstRuntime(tsPackageJson);
  if (!runtime && !options.tsPackageJson && !process.env.HARNESS_TS_PACKAGE_JSON) {
    runtime = resolveHarnessAstRuntime(resolve(repoRoot, "apps/elves-management/package.json"));
  }
  if (!runtime || !runtime.tscCommand) {
    return {
      ok: false,
      errors: ["未找到 TypeScript，无法执行 Harness 核心层 checkJs 静态类型检查（请在仓库根目录执行 npm ci）。"],
      fileCount: 0,
      checkedFiles: [],
      elapsedMs: Math.round(performance.now() - startedAt),
      tsVersion: null,
    };
  }

  if (!existsSync(tsconfigPath)) {
    return {
      ok: false,
      errors: [`未找到配置文件：${toPosixRelative(repoRoot, tsconfigPath)}`],
      fileCount: 0,
      checkedFiles: [],
      elapsedMs: Math.round(performance.now() - startedAt),
      tsVersion: runtime.version,
    };
  }

  let parsedConfig;
  try {
    parsedConfig = JSON.parse(readFileSync(tsconfigPath, "utf8"));
  } catch (error) {
    return {
      ok: false,
      errors: [`解析 ${toPosixRelative(repoRoot, tsconfigPath)} 失败：${error.message}`],
      fileCount: 0,
      checkedFiles: [],
      elapsedMs: Math.round(performance.now() - startedAt),
      tsVersion: runtime.version,
    };
  }

  const configDir = dirname(tsconfigPath);
  const rawFiles = Array.isArray(parsedConfig?.files) ? parsedConfig.files : [];
  if (!rawFiles.length) {
    return {
      ok: false,
      errors: [`${toPosixRelative(repoRoot, tsconfigPath)}: 未匹配到任何待检查的核心 JS 文件`],
      fileCount: 0,
      checkedFiles: [],
      elapsedMs: Math.round(performance.now() - startedAt),
      tsVersion: runtime.version,
    };
  }

  const errors = [];
  const checkedFiles = [];
  const allowedFileKeys = new Set();
  for (const relEntry of rawFiles) {
    const absPath = resolve(configDir, relEntry);
    if (!existsSync(absPath)) {
      errors.push(`无法加载待检查的核心模块：${toPosixRelative(repoRoot, absPath)}`);
      continue;
    }
    checkedFiles.push(toPosixRelative(repoRoot, absPath));
    allowedFileKeys.add(normalizePathKey(absPath));
  }

  if (errors.length > 0) {
    return {
      ok: false,
      errors,
      fileCount: checkedFiles.length,
      checkedFiles,
      elapsedMs: Math.round(performance.now() - startedAt),
      tsVersion: runtime.version,
    };
  }

  // 阶段 1 局部类型防线：调用原生 TS 7 tsc 完成完整跨模块依赖解析，
  // 仅将 tsconfig.harness-core.json 显式纳入防线的核心/契约文件及全局配置错误作为报错边界。
  const res = spawnHiddenSync(runtime.tscCommand, [...runtime.tscPrefixArgs, "--noEmit", "--pretty", "false", "-p", tsconfigPath], {
    cwd: repoRoot,
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
  });

  if (res.error) {
    errors.push(`执行 TypeScript 7 静态类型检查失败：${res.error.message}`);
  } else {
    const combined = `${res.stdout || ""}\n${res.stderr || ""}`;
    const { diagnostics: parsedErrors, totalParsed } = parseTscDiagnostics(combined, repoRoot, allowedFileKeys);
    for (const msg of parsedErrors) errors.push(msg);
    if (res.status !== 0 && parsedErrors.length === 0 && totalParsed === 0) {
      const detail = combined.trim().slice(0, 400);
      errors.push(`TypeScript 7 异常退出（exit=${res.status}）${detail ? `：${detail}` : ""}`);
    }
  }

  return {
    ok: errors.length === 0,
    errors,
    fileCount: checkedFiles.length,
    checkedFiles,
    elapsedMs: Math.round(performance.now() - startedAt),
    tsVersion: runtime.version,
  };
}

function canonicalScriptPath(targetPath) {
  let resolved = resolve(targetPath);
  try {
    resolved = realpathSync(resolved);
  } catch {}
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

const isDirectRun = Boolean(process.argv[1] && canonicalScriptPath(process.argv[1]) === canonicalScriptPath(fileURLToPath(import.meta.url)));

if (isDirectRun) {
  const result = checkHarnessCoreTypes(DEFAULT_ROOT);
  if (!result.ok) {
    console.error(
      `Harness 核心层 checkJs 静态类型检查失败（发现 ${result.errors.length} 个错误，已检查 ${result.fileCount} 个文件，耗时 ${result.elapsedMs}ms）：\n` +
        result.errors.join("\n"),
    );
    process.exitCode = 1;
  } else {
    console.log(
      `Harness 核心层 checkJs 静态类型检查通过：已检查 ${result.fileCount} 个核心/契约文件，0 errors` +
        `（TypeScript ${result.tsVersion || "unknown"}，耗时 ${result.elapsedMs}ms）。`,
    );
  }
}
