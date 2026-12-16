/**
 * ARCH-R32 重复实现锁定门禁模块。
 *
 * 用户要求（2026-12-13）：工具与项目不冲突时直接搭建，并防止已合并的重复实现再次出现。
 * 1. 不自写检测逻辑：全部交给固定版本的 ast-grep（`apps/elves-management` 的 devDependency）
 *    按根目录 `sgconfig.yml` 扫描 `scripts/dup-tools/ast-grep/rules/` 中的锁定规则；
 * 2. 指标：规则命中数（severity=error）必须为 0，规则单测（`ast-grep test --skip-snapshot-tests`）必须全部通过；
 * 3. 所有子进程均经 `scripts/hidden-process.mjs` 的 `spawnHiddenSync` 无窗口启动。
 */

import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { spawnHiddenSync } from "./hidden-process.mjs";

const MAIN_REPO_ROOT = resolve(import.meta.dirname, "..");
const AST_GREP_ENTRY_CANDIDATES = ["node_modules/@ast-grep/cli/ast-grep", "apps/elves-management/node_modules/@ast-grep/cli/ast-grep"];

export const DUPLICATE_LOCK_CONFIG_REL_PATH = "sgconfig.yml";

export function resolveAstGrepEntry(repoRoot, options = {}) {
  if (options.astGrepEntry) return options.astGrepEntry;
  for (const rootDir of [resolve(repoRoot), MAIN_REPO_ROOT]) {
    for (const relPath of AST_GREP_ENTRY_CANDIDATES) {
      const candidate = join(rootDir, relPath);
      if (existsSync(candidate)) return candidate;
    }
  }
  return null;
}

function runAstGrep(entry, args, cwd) {
  return spawnHiddenSync(process.execPath, [entry, ...args], {
    cwd,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });
}

/**
 * 解析 `ast-grep scan --json=compact` 的标准输出为命中列表，统一成正斜杠相对路径与 1 起始行号。
 */
export function parseAstGrepScanOutput(stdout) {
  const parsed = JSON.parse(String(stdout || "").trim() || "[]");
  if (!Array.isArray(parsed)) {
    throw new Error("ast-grep scan 输出不是数组");
  }
  return parsed.map(item => ({
    ruleId: String(item.ruleId || ""),
    severity: String(item.severity || ""),
    file: String(item.file || "").replaceAll("\\", "/"),
    line: Number(item?.range?.start?.line ?? 0) + 1,
    text: String(item.text || "")
      .split("\n")[0]
      .slice(0, 120),
  }));
}

function failure(toolError) {
  return { ok: false, toolError, violations: [], ruleTests: { ok: false, summary: "" } };
}

/**
 * 运行锁定规则：先 `ast-grep test` 校验规则本身，再 `ast-grep scan` 统计命中。
 * 测试注入 `options.lockRunner` 时直接使用其返回值，不启动真实进程。
 */
export function runDuplicateLockCheck(repoRoot, options = {}) {
  if (typeof options.lockRunner === "function") {
    return options.lockRunner(repoRoot);
  }
  const root = resolve(repoRoot);
  if (!existsSync(join(root, DUPLICATE_LOCK_CONFIG_REL_PATH))) {
    return failure(`缺少 ${DUPLICATE_LOCK_CONFIG_REL_PATH}（ast-grep 项目入口）`);
  }
  const entry = resolveAstGrepEntry(root, options);
  if (!entry) {
    return failure("未找到 ast-grep 可执行入口（请先执行 npm --prefix apps/elves-management ci）");
  }

  const tests = runAstGrep(entry, ["test", "--skip-snapshot-tests"], root);
  if (tests.error) {
    return failure(`执行 ast-grep test 失败：${tests.error.message}`);
  }
  const testSummary = String(tests.stdout || tests.stderr || "")
    .trim()
    .split("\n")
    .slice(-6)
    .join("\n");

  const scan = runAstGrep(entry, ["scan", "--json=compact"], root);
  if (scan.error) {
    return failure(`执行 ast-grep scan 失败：${scan.error.message}`);
  }
  // 退出码 0 表示无命中，1 表示存在 error 级命中；其余退出码是规则或配置本身出错。
  if (scan.status !== 0 && scan.status !== 1) {
    const detail = String(scan.stderr || scan.stdout || "")
      .trim()
      .slice(0, 400);
    return failure(`ast-grep scan 异常退出（exit=${scan.status}）${detail ? `：${detail}` : ""}`);
  }
  let violations;
  try {
    violations = parseAstGrepScanOutput(scan.stdout).filter(item => item.severity === "error");
  } catch (err) {
    return failure(`解析 ast-grep scan 输出失败：${err?.message || err}`);
  }
  return {
    ok: true,
    toolError: null,
    violations,
    ruleTests: { ok: tests.status === 0, summary: testSummary },
  };
}
