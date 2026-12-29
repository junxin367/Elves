/**
 * Elves 多语言废弃与冗余测试识别流水线共享基础模块。
 *
 * 严格遵循仓库工程约束：
 * 1. 所有外部子进程统一通过 scripts/hidden-process.mjs 无窗口启动，禁止裸 child_process；
 * 2. 统一采用三态退出码：0=通过/无异常，1=命中待处置发现，2=测量盲区/工具缺失/环境未就绪；
 * 3. 明确标注 AGENTS.md 会话体验阶段 1~3.5 临时锁定文件，避免跨会话冲突。
 */

import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { spawnHiddenSync } from "../hidden-process.mjs";

export const DEFAULT_REPO_ROOT = resolve(import.meta.dirname, "../..");

// 三态退出契约（.agents/rules/empirical-thinking.md 第 2 节强制要求）
export const EXIT_OK = 0;
export const EXIT_FINDINGS = 1;
export const EXIT_UNMEASURED = 2;

export const DEFAULT_IGNORED_DIRS = new Set([
  ".git",
  ".worktrees",
  ".claude",
  ".codex",
  ".dev-tools",
  ".venv",
  "venv",
  "node_modules",
  "target",
  "dist",
  "build",
  "temp",
  "__pycache__",
]);

// AGENTS.md 临时约定：会话体验修复阶段 1~3.5 完成前仅由该修复会话修改的 5 组路径。
export const SESSION_UX_LOCKED_PREFIXES = Object.freeze([
  "apps/elves-workspace/src/engines/",
  "apps/elves-workspace/src/workspace/WorkspaceRootApp.tsx",
  "apps/elves-workspace/src/workspace/useWorkspaceRootAux.ts",
  "apps/elves-workspace/src/workspace/runtime/eventsBridge.ts",
  "apps/elves-workspace/src/workspace/conversation/MainTranscriptKeepAlivePool.tsx",
]);

export function toPosixRel(repoRoot, absOrRelPath) {
  const abs = resolve(repoRoot, absOrRelPath);
  return relative(resolve(repoRoot), abs).replaceAll("\\", "/");
}

export function normalizePosix(p) {
  return String(p || "")
    .replaceAll("\\", "/")
    .replace(/^\.\//, "");
}

export function compareAscii(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

export function isSessionUxLockedPath(relPath) {
  const norm = normalizePosix(relPath);
  return SESSION_UX_LOCKED_PREFIXES.some(prefix => (prefix.endsWith("/") ? norm.startsWith(prefix) : norm === prefix));
}

export function walkRepoFiles(repoRoot, predicate, options = {}) {
  const root = resolve(repoRoot);
  const ignoredDirs = options.ignoredDirs || DEFAULT_IGNORED_DIRS;
  const excludePrefixes = options.excludePrefixes || ["assets/harness/vendor/", "assets/harness/app/", "assets/harness/management/"];
  const out = [];
  const startDir = options.subDir ? join(root, options.subDir) : root;
  if (!existsSync(startDir)) return out;

  const stack = [startDir];
  while (stack.length > 0) {
    const cur = stack.pop();
    let entries;
    try {
      entries = readdirSync(cur, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (entry.isDirectory() && ignoredDirs.has(entry.name)) continue;
      const full = join(cur, entry.name);
      const rel = relative(root, full).replaceAll("\\", "/");
      if (excludePrefixes.some(prefix => rel.startsWith(prefix))) continue;
      if (entry.isDirectory()) {
        stack.push(full);
      } else if (entry.isFile() && predicate(rel, full)) {
        out.push(rel);
      }
    }
  }
  return out.sort(compareAscii);
}

export function readJsonFile(absPath) {
  return JSON.parse(readFileSync(absPath, "utf8"));
}

export function writeJsonFile(absPath, payload) {
  mkdirSync(dirname(absPath), { recursive: true });
  writeFileSync(absPath, `${JSON.stringify(payload, null, 2)}\n`, "utf8");
}

export function runHiddenCommand(command, args, options = {}) {
  return spawnHiddenSync(command, args, {
    cwd: options.cwd || DEFAULT_REPO_ROOT,
    encoding: "utf8",
    maxBuffer: options.maxBuffer || 64 * 1024 * 1024,
    env: options.env || process.env,
    input: options.input,
    timeout: options.timeout,
  });
}

export function runGit(repoRoot, args, options = {}) {
  return runHiddenCommand("git", ["-c", "core.quotepath=false", "--no-pager", ...args], {
    cwd: resolve(repoRoot),
    ...options,
  });
}

export function getHeadCommit(repoRoot) {
  const res = runGit(repoRoot, ["rev-parse", "HEAD"]);
  return res.status === 0 ? String(res.stdout || "").trim() : "UNKNOWN";
}

export function loadGuardrailPolicy(repoRoot) {
  const candidates = [join(resolve(repoRoot), "scripts/test-audit/guardrail-policy.json"), join(DEFAULT_REPO_ROOT, "scripts/test-audit/guardrail-policy.json")];
  for (const file of candidates) {
    if (existsSync(file)) return readJsonFile(file);
  }
  return {
    schemaVersion: 1,
    protectedFileGlobs: [],
    protectedTestNamePatterns: [],
    protectedFixturePaths: [],
    traceabilityCommentPatterns: [],
  };
}

function globToRegex(glob) {
  const escaped = normalizePosix(glob)
    .replace(/[.+^${}()|[\]\\]/g, "\\$&")
    .replace(/\*\*/g, "\u0000")
    .replace(/\*/g, "[^/]*")
    .replace(/\u0000/g, ".*");
  return new RegExp(`^${escaped}$`);
}

/**
 * 判定单个测试文件或用例是否命中 KEEP_GUARDRAIL 高危不变量硬豁免规则。
 * 重要边界：需求溯源标记仅在目标生产代码仍然可达（isProdReachable !== false）时生效，
 * 避免“死生产孤岛上的旧 OPT 测试”借需求标记永久免死。
 */
export function evaluateGuardrailExemption(policy, target) {
  const relPath = normalizePosix(target.file || "");
  const testName = String(target.testName || "");
  const sourceText = String(target.sourceText || "");
  const isProdReachable = target.isProdReachable !== false;
  const reasons = [];

  for (const rule of policy.protectedFileGlobs || []) {
    const re = globToRegex(rule.pattern);
    if (re.test(relPath)) {
      reasons.push(`protected_file:${rule.id}`);
    }
  }
  for (const rule of policy.protectedTestNamePatterns || []) {
    const re = new RegExp(rule.regex, rule.flags || "i");
    if (re.test(testName) || re.test(relPath)) {
      reasons.push(`protected_name:${rule.id}`);
    }
  }
  for (const fixturePath of policy.protectedFixturePaths || []) {
    if (sourceText.includes(fixturePath)) {
      reasons.push(`shared_fixture:${fixturePath}`);
    }
  }
  if (isProdReachable) {
    for (const rule of policy.traceabilityCommentPatterns || []) {
      const re = new RegExp(rule.regex, rule.flags || "");
      if (re.test(testName) || re.test(sourceText)) {
        reasons.push(`traceability:${rule.id}`);
      }
    }
  }

  return {
    exempt: reasons.length > 0,
    reasons: [...new Set(reasons)].sort(compareAscii),
  };
}

export function countFileLines(absPath) {
  if (!existsSync(absPath)) return 0;
  try {
    if (!statSync(absPath).isFile()) return 0;
    return readFileSync(absPath, "utf8").split(/\r?\n/).length;
  } catch {
    return 0;
  }
}

export function getEast8Today() {
  const now = new Date();
  const east8 = new Date(now.getTime() + 8 * 60 * 60 * 1000);
  return east8.toISOString().slice(0, 10);
}
