/**
 * ARCH-R23 重复行数棘轮门禁模块。
 *
 * 用户与整改执行要求（见 `docs/待跟进/2026-12-12-重复实现收敛执行提示词.md` R23 与 D12）：
 * 1. 不自写任何重复检测逻辑，全部通过 `apps/elves-management/package.json` 的 `dup:report`
 *    调用固定版本 `jscpd` 生成四范围 JSON 报告，再读取各份报告的 `statistics.total.duplicatedLines`；
 * 2. 四个范围（前端生产、前端测试、Rust 生产、Rust 测试）分别设基线，各自只降不升；
 * 3. 所有子进程均经 `scripts/hidden-process.mjs` 的 `spawnHiddenSync` 无窗口启动。
 */

import { existsSync, readFileSync, rmSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { spawnHiddenSync } from "./hidden-process.mjs";

const MAIN_REPO_ROOT = resolve(import.meta.dirname, "..");

export const DUPLICATION_SCOPES = Object.freeze([
  Object.freeze({
    id: "frontend-prod",
    label: "前端生产",
    scriptName: "dup:report:frontend-prod",
    reportRelPath: "temp/jscpd/frontend-prod/jscpd-report.json",
  }),
  Object.freeze({
    id: "frontend-ts-prod",
    label: "前端 TS/TSX 生产",
    scriptName: "dup:report:frontend-ts-prod",
    reportRelPath: "temp/jscpd/frontend-ts-prod/jscpd-report.json",
  }),
  Object.freeze({
    id: "frontend-test",
    label: "前端测试",
    scriptName: "dup:report:frontend-test",
    reportRelPath: "temp/jscpd/frontend-test/jscpd-report.json",
  }),
  Object.freeze({
    id: "rust-prod",
    label: "Rust 生产",
    scriptName: "dup:report:rust-prod",
    reportRelPath: "temp/jscpd/rust-prod/jscpd-report.json",
  }),
  Object.freeze({
    id: "rust-test",
    label: "Rust 测试",
    scriptName: "dup:report:rust-test",
    reportRelPath: "temp/jscpd/rust-test/jscpd-report.json",
  }),
]);

export function resolveJscpdEntry(repoRoot, options = {}) {
  if (options.jscpdEntry) return options.jscpdEntry;
  const candidateRoots = [resolve(repoRoot), MAIN_REPO_ROOT];
  for (const rootDir of candidateRoots) {
    for (const relBase of ["node_modules", "apps/elves-management/node_modules"]) {
      const candidate = join(rootDir, relBase, "jscpd/bin/jscpd");
      if (existsSync(candidate)) return candidate;
    }
  }
  return null;
}

function resolveNpmCliScript() {
  const execDir = dirname(process.execPath);
  const candidates = [join(execDir, "node_modules/npm/bin/npm-cli.js"), join(execDir, "../lib/node_modules/npm/bin/npm-cli.js")];
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

/**
 * 解析 `apps/elves-management/package.json` 中 `dup:report:<scope>` 对应的 `jscpd` 参数列表，
 * 确保在不含 `node_modules` 的 `--root` 临时目录或 `git archive` 副本中与 `npm run dup:report` 使用完全相同的参数。
 */
export function parseJscpdScriptArgs(scriptCommand) {
  const text = String(scriptCommand || "").trim();
  const marker = "&& jscpd ";
  const idx = text.indexOf(marker);
  if (idx < 0) {
    throw new Error(`dup:report 脚本格式不符合预期（缺少 "${marker}"）：${text}`);
  }
  const rest = text.slice(idx + marker.length);
  const args = [];
  let current = "";
  let inQuotes = false;
  for (let i = 0; i < rest.length; i++) {
    const ch = rest[i];
    if (ch === '"') {
      inQuotes = !inQuotes;
      continue;
    }
    if (!inQuotes && (ch === " " || ch === "\t")) {
      if (current.length > 0) {
        args.push(current);
        current = "";
      }
      continue;
    }
    current += ch;
  }
  if (inQuotes) {
    throw new Error(`dup:report 脚本存在未闭合引号：${text}`);
  }
  if (current.length > 0) {
    args.push(current);
  }
  return args;
}

function readDupReportScripts(repoRoot) {
  const candidatePaths = [join(resolve(repoRoot), "apps/elves-management/package.json"), join(MAIN_REPO_ROOT, "apps/elves-management/package.json")];
  for (const pkgPath of candidatePaths) {
    if (!existsSync(pkgPath)) continue;
    const pkg = JSON.parse(readFileSync(pkgPath, "utf8"));
    const scripts = pkg?.scripts || {};
    if (typeof scripts["dup:report"] === "string") {
      return scripts;
    }
  }
  return null;
}

function runNpmDupReport(repoRoot) {
  const npmCli = resolveNpmCliScript();
  if (npmCli) {
    return spawnHiddenSync(process.execPath, [npmCli, "--prefix", "apps/elves-management", "run", "dup:report"], {
      cwd: repoRoot,
      encoding: "utf8",
      maxBuffer: 16 * 1024 * 1024,
    });
  }
  if (process.platform === "win32") {
    return spawnHiddenSync(process.env.ComSpec || "cmd.exe", ["/d", "/s", "/c", "npm --prefix apps/elves-management run dup:report"], {
      cwd: repoRoot,
      encoding: "utf8",
      maxBuffer: 16 * 1024 * 1024,
    });
  }
  return spawnHiddenSync("npm", ["--prefix", "apps/elves-management", "run", "dup:report"], {
    cwd: repoRoot,
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
  });
}

function readScopeReport(repoRoot, scope) {
  const reportPath = join(repoRoot, scope.reportRelPath);
  if (!existsSync(reportPath)) {
    return {
      ok: false,
      error: `未生成 ${scope.label}（${scope.id}）jscpd 报告：${scope.reportRelPath}`,
    };
  }
  let parsed = null;
  try {
    parsed = JSON.parse(readFileSync(reportPath, "utf8"));
  } catch (err) {
    return {
      ok: false,
      error: `解析 ${scope.label}（${scope.id}）jscpd 报告失败：${err?.message || err}`,
    };
  }
  const total = parsed?.statistics?.total;
  if (!total || typeof total.duplicatedLines !== "number" || !Number.isFinite(total.duplicatedLines)) {
    return {
      ok: false,
      error: `${scope.label}（${scope.id}）jscpd 报告缺少有效的 statistics.total.duplicatedLines`,
    };
  }
  return {
    ok: true,
    data: {
      duplicatedLines: total.duplicatedLines,
      clones: typeof total.clones === "number" ? total.clones : 0,
      sources: typeof total.sources === "number" ? total.sources : 0,
      percentage: typeof total.percentage === "number" ? total.percentage : 0,
    },
  };
}

/**
 * 运行四范围 jscpd 重复行数采集：
 * - 在已安装依赖的仓库根目录上直接执行 `npm --prefix apps/elves-management run dup:report`；
 * - 在不含 `node_modules` 的临时目录或 `git archive` 副本上按 `package.json` 中的 `dup:report:*` 参数调用已安装的 `jscpd`。
 */
export function runDuplicationCheck(repoRoot, options = {}) {
  if (typeof options.duplicationRunner === "function") {
    return options.duplicationRunner(repoRoot);
  }
  const root = resolve(repoRoot);

  // 先清理旧报告，避免某一范围执行失败或未生成报告时误读历史数据。
  for (const scope of DUPLICATION_SCOPES) {
    const reportPath = join(root, scope.reportRelPath);
    if (existsSync(reportPath)) {
      rmSync(reportPath, { force: true });
    }
  }

  const localPkgPath = join(root, "apps/elves-management/package.json");
  const hasLocalJscpd = existsSync(join(root, "node_modules/jscpd/bin/jscpd")) || existsSync(join(root, "apps/elves-management/node_modules/jscpd/bin/jscpd"));

  if (!options.jscpdEntry && existsSync(localPkgPath) && hasLocalJscpd) {
    const res = runNpmDupReport(root);
    if (res.error) {
      return {
        ok: false,
        toolError: `执行 npm run dup:report 失败：${res.error.message}`,
        byScope: {},
      };
    }
    if (res.status !== 0) {
      const detail = String(res.stderr || res.stdout || "").trim();
      return {
        ok: false,
        toolError: `npm run dup:report 异常退出（exit=${res.status}）${detail ? `：${detail.slice(0, 400)}` : ""}`,
        byScope: {},
      };
    }
  } else {
    const jscpdEntry = resolveJscpdEntry(root, options);
    if (!jscpdEntry) {
      return {
        ok: false,
        toolError: "未找到 jscpd 可执行入口（请先执行 npm --prefix apps/elves-management ci）",
        byScope: {},
      };
    }
    const scripts = readDupReportScripts(root);
    if (!scripts) {
      return {
        ok: false,
        toolError: "未在 apps/elves-management/package.json 找到 dup:report 脚本配置",
        byScope: {},
      };
    }
    for (const scope of DUPLICATION_SCOPES) {
      let args;
      try {
        args = parseJscpdScriptArgs(scripts[scope.scriptName]);
      } catch (err) {
        return {
          ok: false,
          toolError: err?.message || String(err),
          byScope: {},
        };
      }
      const res = spawnHiddenSync(process.execPath, [jscpdEntry, ...args], {
        cwd: root,
        encoding: "utf8",
        maxBuffer: 16 * 1024 * 1024,
      });
      if (res.error) {
        return {
          ok: false,
          toolError: `执行 ${scope.scriptName} 失败：${res.error.message}`,
          byScope: {},
        };
      }
      if (res.status !== 0) {
        const detail = String(res.stderr || res.stdout || "").trim();
        return {
          ok: false,
          toolError: `${scope.scriptName} 异常退出（exit=${res.status}）${detail ? `：${detail.slice(0, 400)}` : ""}`,
          byScope: {},
        };
      }
    }
  }

  const byScope = {};
  const errors = [];
  for (const scope of DUPLICATION_SCOPES) {
    const report = readScopeReport(root, scope);
    if (!report.ok) {
      errors.push(report.error);
    } else {
      byScope[scope.id] = report.data;
    }
  }

  if (errors.length > 0) {
    return {
      ok: false,
      toolError: errors.join("；"),
      byScope,
    };
  }
  return {
    ok: true,
    toolError: null,
    byScope,
  };
}
