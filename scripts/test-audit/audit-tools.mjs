/**
 * 离线审计工具链管理器（延续 scripts/dup-tools.mjs 的固定版本与离线隔离治理模式）。
 *
 * 按 D1 选项 A 拍板：knip、cargo-mutants、@stryker-mutator/core + @stryker-mutator/tap-runner
 * 仅安装到已被 .gitignore 忽略的 `.dev-tools/test-audit/`（或 Cargo 全局用户工具目录），
 * 绝不进入产品构建与默认 PR npm ci 安装链路。
 */

import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { spawnHiddenSync } from "../hidden-process.mjs";
import { DEFAULT_REPO_ROOT, EXIT_FINDINGS, EXIT_OK, runHiddenCommand } from "./shared.mjs";

export const PINNED_AUDIT_TOOLS = Object.freeze({
  knip: "5.80.1",
  strykerCore: "9.5.0",
  strykerTapRunner: "9.5.0",
  cargoMutants: "26.2.0",
});

const WIN_CMD_WRAPPER_BARE_COMMANDS = new Set(["npm", "npx", "knip", "stryker"]);
const SAFE_CMD_TOKEN_RE = /^[A-Za-z0-9_./:\\@=+-]+$/;

export function needsWindowsCmdWrapper(command, platform = process.platform) {
  if (platform !== "win32") return false;
  const lower = String(command || "")
    .trim()
    .toLowerCase();
  if (!lower) return false;
  if (lower.endsWith(".cmd") || lower.endsWith(".bat")) return true;
  return WIN_CMD_WRAPPER_BARE_COMMANDS.has(lower);
}

function quoteWindowsCmdToken(token) {
  const s = String(token ?? "");
  if (s.length > 0 && SAFE_CMD_TOKEN_RE.test(s)) return s;
  return `"${s.replaceAll('"', '""')}"`;
}

export function buildWindowsCmdCommandLine(command, args = []) {
  // cmd.exe /d /s /c 会剥离最外层一对双引号并按原文执行内部命令，可安全保留含空格路径与参数引号。
  const parts = [quoteWindowsCmdToken(command), ...args.map(quoteWindowsCmdToken)];
  return `"${parts.join(" ")}"`;
}

/**
 * 统一经 scripts/hidden-process.mjs 无窗口执行审计工具命令：
 * Windows Node 22+ 直接 spawnSync `.cmd`/`.bat` 会报 EINVAL，需经 `cmd.exe /d /s /c` + `windowsHide: true` 包装。
 */
export function runAuditToolCommand(command, args = [], options = {}) {
  const baseOptions = {
    cwd: options.cwd || DEFAULT_REPO_ROOT,
    encoding: "utf8",
    maxBuffer: options.maxBuffer || 64 * 1024 * 1024,
    env: options.env || process.env,
    input: options.input,
    timeout: options.timeout,
  };
  if (needsWindowsCmdWrapper(command)) {
    const comspec = process.env.ComSpec || "cmd.exe";
    return spawnHiddenSync(comspec, ["/d", "/s", "/c", buildWindowsCmdCommandLine(command, args)], {
      ...baseOptions,
      windowsVerbatimArguments: true,
    });
  }
  return runHiddenCommand(command, args, baseOptions);
}

export function auditToolsDir(repoRoot = DEFAULT_REPO_ROOT, env = process.env) {
  const base = env.ELVES_DEV_TOOLS_DIR ? resolve(env.ELVES_DEV_TOOLS_DIR) : join(resolve(repoRoot), ".dev-tools");
  return join(base, "test-audit");
}

function probeBinary(cmd, args, cwd) {
  const res = runAuditToolCommand(cmd, args, { cwd });
  const ok = res.status === 0 && !res.error;
  return {
    installed: ok,
    version: ok
      ? String(res.stdout || "")
          .trim()
          .split(/\r?\n/)[0]
      : null,
    ...(res.error ? { error: res.error.code || res.error.message } : {}),
  };
}

export function getAuditToolsStatus(repoRoot = DEFAULT_REPO_ROOT) {
  const root = resolve(repoRoot);
  const dir = auditToolsDir(root);
  const npxCmd = process.platform === "win32" ? "npx.cmd" : "npx";
  const localKnip = join(dir, "node_modules", ".bin", process.platform === "win32" ? "knip.cmd" : "knip");
  const localStryker = join(dir, "node_modules", ".bin", process.platform === "win32" ? "stryker.cmd" : "stryker");

  const status = {
    auditToolsDir: dir,
    pinned: PINNED_AUDIT_TOOLS,
    builtInRepo: {
      oxcParser: existsSync(join(root, "node_modules/oxc-parser")),
      astGrep: existsSync(join(root, "node_modules/@ast-grep/cli")),
      cargoLlvmCov: probeBinary("cargo", ["llvm-cov", "--version"], root),
      cargoNextest: probeBinary("cargo", ["nextest", "--version"], root),
      python3: probeBinary("python", ["--version"], root),
    },
    optionalOffline: {
      knip: existsSync(localKnip) ? probeBinary(localKnip, ["--version"], root) : probeBinary(npxCmd, ["--no-install", "--offline", "knip", "--version"], root),
      stryker: existsSync(localStryker) ? probeBinary(localStryker, ["--version"], root) : { installed: false, version: null },
      cargoMutants: probeBinary("cargo", ["mutants", "--version"], root),
    },
  };
  return status;
}

export function installOfflineJsAuditTools(repoRoot = DEFAULT_REPO_ROOT) {
  const dir = auditToolsDir(repoRoot);
  mkdirSync(dir, { recursive: true });
  const pkgPath = join(dir, "package.json");
  writeFileSync(
    pkgPath,
    `${JSON.stringify(
      {
        name: "elves-offline-test-audit-tools",
        private: true,
        devDependencies: {
          knip: PINNED_AUDIT_TOOLS.knip,
          "@stryker-mutator/core": PINNED_AUDIT_TOOLS.strykerCore,
          "@stryker-mutator/tap-runner": PINNED_AUDIT_TOOLS.strykerTapRunner,
        },
      },
      null,
      2,
    )}\n`,
    "utf8",
  );
  const npmExe = process.platform === "win32" ? "npm.cmd" : "npm";
  const res = runAuditToolCommand(npmExe, ["install", "--no-audit", "--no-fund"], { cwd: dir, timeout: 300_000 });
  const ok = res.status === 0 && !res.error;
  return {
    ok,
    exitCode: ok ? EXIT_OK : EXIT_FINDINGS,
    dir,
    stderr: String(res.stderr || res.error?.message || "").slice(0, 600),
  };
}

if (import.meta.url === `file://${process.argv[1]?.replaceAll("\\", "/")}` || process.argv[1]?.endsWith("audit-tools.mjs")) {
  const args = process.argv.slice(2);
  const sub = args[0] || "status";
  if (sub === "install-js") {
    const res = installOfflineJsAuditTools(DEFAULT_REPO_ROOT);
    process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
    process.exit(res.exitCode);
  } else {
    const st = getAuditToolsStatus(DEFAULT_REPO_ROOT);
    process.stdout.write(`${JSON.stringify(st, null, 2)}\n`);
    process.exit(EXIT_OK);
  }
}
