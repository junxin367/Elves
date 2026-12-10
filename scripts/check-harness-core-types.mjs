// ARCH-003 阶段 1：Harness 核心层与协议契约模块零构建 checkJs 静态类型检查脚本。
// 复用管理端前端已安装的 TypeScript Compiler API，直接读取根目录 tsconfig.harness-core.json，
// 在不引入任何构建/编译步骤、不产生子进程弹窗的前提下校验目标核心 JS 文件的类型契约。

import { existsSync, realpathSync } from "node:fs";
import { dirname, relative, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";
import { loadTypeScript } from "./harness-undeclared-names.mjs";

const DEFAULT_ROOT = resolve(import.meta.dirname, "..");

function toPosixRelative(root, filePath) {
  return relative(root, filePath).replaceAll("\\", "/");
}

function formatDiagnostic(ts, root, diagnostic) {
  const message = ts.flattenDiagnosticMessageText(diagnostic.messageText, "\n  ");
  if (diagnostic.file && typeof diagnostic.start === "number") {
    const { line, character } = diagnostic.file.getLineAndCharacterOfPosition(diagnostic.start);
    const rel = toPosixRelative(root, diagnostic.file.fileName);
    return `${rel}:${line + 1}:${character + 1} [TS${diagnostic.code}] ${message}`;
  }
  return `[TS${diagnostic.code}] ${message}`;
}

/**
 * 校验 tsconfig.harness-core.json 覆盖的 Harness 核心/契约模块静态类型。
 * 供命令行直接执行，也供 scripts/check-harness-assets.mjs 后续统一挂接调用。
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
  const tsPackageJson = options.tsPackageJson
    || process.env.HARNESS_TS_PACKAGE_JSON
    || resolve(repoRoot, "apps/elves-management/package.json");

  const ts = loadTypeScript(tsPackageJson);
  if (!ts) {
    return {
      ok: false,
      errors: [
        "未找到 TypeScript，无法执行 Harness 核心层 checkJs 静态类型检查（请先在 apps/elves-management 执行 npm ci）。"
      ],
      fileCount: 0,
      checkedFiles: [],
      elapsedMs: Math.round(performance.now() - startedAt),
      tsVersion: null
    };
  }

  if (!existsSync(tsconfigPath)) {
    return {
      ok: false,
      errors: [`未找到配置文件：${toPosixRelative(repoRoot, tsconfigPath)}`],
      fileCount: 0,
      checkedFiles: [],
      elapsedMs: Math.round(performance.now() - startedAt),
      tsVersion: ts.version || null
    };
  }

  const readResult = ts.readConfigFile(tsconfigPath, ts.sys.readFile);
  if (readResult.error) {
    return {
      ok: false,
      errors: [formatDiagnostic(ts, repoRoot, readResult.error)],
      fileCount: 0,
      checkedFiles: [],
      elapsedMs: Math.round(performance.now() - startedAt),
      tsVersion: ts.version || null
    };
  }

  const parsed = ts.parseJsonConfigFileContent(
    readResult.config,
    ts.sys,
    dirname(tsconfigPath),
    undefined,
    tsconfigPath
  );

  const errors = [];
  for (const diag of parsed.errors) {
    if (diag.category === ts.DiagnosticCategory.Error) {
      errors.push(formatDiagnostic(ts, repoRoot, diag));
    }
  }

  if (!parsed.fileNames.length) {
    errors.push(`${toPosixRelative(repoRoot, tsconfigPath)}: 未匹配到任何待检查的核心 JS 文件`);
    return {
      ok: false,
      errors,
      fileCount: 0,
      checkedFiles: [],
      elapsedMs: Math.round(performance.now() - startedAt),
      tsVersion: ts.version || null
    };
  }

  const program = ts.createProgram({
    rootNames: parsed.fileNames,
    options: parsed.options
  });

  // 阶段 1 局部类型防线：在保留完整跨模块依赖解析的前提下，仅将 tsconfig.harness-core.json
  // 中显式纳入防线的核心/契约文件作为报错边界，避免尚未迁移的外围 DOM/传输模块产生噪音。
  const rawDiagnostics = [
    ...program.getOptionsDiagnostics(),
    ...program.getGlobalDiagnostics()
  ];
  const checkedFiles = [];

  for (const fileName of parsed.fileNames) {
    const sourceFile = program.getSourceFile(fileName);
    if (!sourceFile) {
      errors.push(`无法加载待检查的核心模块：${toPosixRelative(repoRoot, fileName)}`);
      continue;
    }
    checkedFiles.push(toPosixRelative(repoRoot, sourceFile.fileName));
    rawDiagnostics.push(...ts.getPreEmitDiagnostics(program, sourceFile));
  }

  const deduped = ts.sortAndDeduplicateDiagnostics(rawDiagnostics);
  for (const diag of deduped) {
    if (diag.category === ts.DiagnosticCategory.Error) {
      errors.push(formatDiagnostic(ts, repoRoot, diag));
    }
  }

  return {
    ok: errors.length === 0,
    errors,
    fileCount: checkedFiles.length,
    checkedFiles,
    elapsedMs: Math.round(performance.now() - startedAt),
    tsVersion: ts.version || null
  };
}

function canonicalScriptPath(targetPath) {
  let resolved = resolve(targetPath);
  try { resolved = realpathSync(resolved); } catch {}
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

const isDirectRun = Boolean(
  process.argv[1]
  && canonicalScriptPath(process.argv[1]) === canonicalScriptPath(fileURLToPath(import.meta.url))
);

if (isDirectRun) {
  const result = checkHarnessCoreTypes(DEFAULT_ROOT);
  if (!result.ok) {
    console.error(
      `Harness 核心层 checkJs 静态类型检查失败（发现 ${result.errors.length} 个错误，已检查 ${result.fileCount} 个文件，耗时 ${result.elapsedMs}ms）：\n`
      + result.errors.join("\n")
    );
    process.exitCode = 1;
  } else {
    console.log(
      `Harness 核心层 checkJs 静态类型检查通过：已检查 ${result.fileCount} 个核心/契约文件，0 errors`
      + `（TypeScript ${result.tsVersion || "unknown"}，耗时 ${result.elapsedMs}ms）。`
    );
  }
}
