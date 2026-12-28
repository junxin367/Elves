/**
 * Stage 3A（Node/JS/TS）：逐用例 V8 Profiler 动态覆盖预加载钩子（通过 node --import 注入，零修改测试源码）。
 *
 * 能力与边界：
 * 1. 自动剥离 ?harnessLoader=<id> 与 ?elvesVirtualTsx=1 查询串，把自定义 ESM Loader 与注入 sourceURL 的虚拟 TSX 归因回真实生产路径；
 * 2. 通过 buildLineIndex 将 V8 字节偏移精确映射为 1-based 行号；
 * 3. 记录 anonScripts 计数：若某用例生产覆盖为 0 但存在匿名脚本执行，由上游聚合器标为 UNATTRIBUTED_HARNESS（退出码 2），绝不误判为 0 覆盖死测试。
 */

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { Session } from "node:inspector/promises";
import path from "node:path";
import { afterEach, beforeEach } from "node:test";
import { fileURLToPath } from "node:url";
import { buildLineIndex, lineOfOffset } from "../harness-ast.mjs";

const REPO_ROOT = path.resolve(process.env.ELVES_COV_ROOT || process.cwd());
const OUT_FILE = process.env.ELVES_COV_OUT || "";
const TEST_FILE_REL = process.env.ELVES_COV_TEST_FILE || "";

const session = new Session();
session.connect();
await session.post("Profiler.enable");
await session.post("Profiler.startPreciseCoverage", { callCount: true, detailed: true });

const lineIndexCache = new Map();
const records = [];
let testStartMs = 0;

function getLineStarts(rel) {
  let cached = lineIndexCache.get(rel);
  if (cached !== undefined) return cached;
  const abs = path.join(REPO_ROOT, rel);
  if (!existsSync(abs)) {
    lineIndexCache.set(rel, null);
    return null;
  }
  cached = buildLineIndex(readFileSync(abs, "utf8"));
  lineIndexCache.set(rel, cached);
  return cached;
}

function classifyFileUrl(url) {
  if (!url || !url.startsWith("file://")) return null;
  const cleanUrl = url.split("?")[0].split("#")[0];
  let fsPath;
  try {
    fsPath = fileURLToPath(cleanUrl);
  } catch {
    return null;
  }
  const rel = path.relative(REPO_ROOT, fsPath).replaceAll("\\", "/");
  if (rel.startsWith("..") || rel.includes("node_modules/")) return null;
  if (
    rel.startsWith("apps/elves-workspace/src/") ||
    rel.startsWith("packages/elves-ui/src/") ||
    rel.startsWith("apps/elves-management/src/") ||
    (rel.startsWith("assets/harness/") && !rel.startsWith("assets/harness/vendor/") && !rel.startsWith("assets/harness/app/"))
  ) {
    return { tier: "prod", rel };
  }
  if (rel.startsWith("scripts/") && !rel.includes(".test.") && !rel.startsWith("scripts/test-audit/cov-node-preload")) {
    return { tier: "tooling", rel };
  }
  return null;
}

beforeEach(async () => {
  await session.post("Profiler.takePreciseCoverage");
  testStartMs = performance.now();
});

afterEach(async t => {
  const durationMs = Math.max(0, Math.round(performance.now() - testStartMs));
  const { result } = await session.post("Profiler.takePreciseCoverage");
  const prodLines = new Set();
  const toolingLines = new Set();
  let anonScripts = 0;

  for (const script of result) {
    const hasExecuted = script.functions.some(fn => fn.ranges.some(r => r.count > 0));
    if (!hasExecuted) continue;
    const classified = classifyFileUrl(script.url);
    if (!classified) {
      if (!script.url || !script.url.startsWith("file://")) anonScripts += 1;
      continue;
    }
    const lineStarts = getLineStarts(classified.rel);
    const targetSet = classified.tier === "prod" ? prodLines : toolingLines;
    for (const fn of script.functions) {
      for (const r of fn.ranges) {
        if (r.count <= 0) continue;
        if (lineStarts) {
          const ln = lineOfOffset(lineStarts, r.startOffset);
          targetSet.add(`${classified.rel}:${ln}`);
        } else {
          targetSet.add(`${classified.rel}:1`);
        }
      }
    }
  }

  records.push({
    testId: `js::${TEST_FILE_REL || "unknown"}::${t.fullName || t.name}`,
    testName: t.fullName || t.name,
    durationMs,
    prodLines: [...prodLines].sort(),
    toolingLines: [...toolingLines].sort(),
    anonScripts,
  });
});

process.on("beforeExit", () => {
  if (OUT_FILE) {
    writeFileSync(OUT_FILE, JSON.stringify({ testFile: TEST_FILE_REL, records }, null, 2));
  }
});
