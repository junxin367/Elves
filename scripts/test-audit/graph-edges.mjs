/**
 * Stage 1B：生产模式增强依赖图（Augmented Dependency Graph + Production Mode）与孤岛子图回收（Subgraph GC）。
 *
 * 关键设计：
 * 1. 仅以生产交付入口为 GC Roots（彻底排除测试文件与测试夹具），按 workspace 隔离 `@/` 别名（防止 elves-management 误报）；
 * 2. 注入跨语言与动态入口边：HTML <script>、ServiceWorker/SharedWorker、Vite Worker、Rust include_str!/include_bytes!（JS 桥与 9 个 Python 脚本）；
 * 3. 单列 tooling_prod 根集合（package.json / workflows / lefthook / experience），避免工程门禁单测被误判为死测试；
 * 4. 提取“死生产代码 + 仅引用死生产的孤岛测试 + 死夹具”原子 SubgraphGCBundle，并标注 AGENTS.md 会话体验锁定路径。
 */

import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { parseSync } from "oxc-parser";
import { auditToolsDir, runAuditToolCommand } from "./audit-tools.mjs";
import {
  DEFAULT_REPO_ROOT,
  EXIT_FINDINGS,
  EXIT_OK,
  EXIT_UNMEASURED,
  compareAscii,
  countFileLines,
  isSessionUxLockedPath,
  normalizePosix,
  walkRepoFiles,
} from "./shared.mjs";

const JS_TS_EXTS = [".ts", ".tsx", ".js", ".mjs"];

function resolveFrontendSpecifier(repoRoot, fromRel, spec) {
  if (!spec || spec.startsWith("node:") || spec.startsWith("http:") || spec.startsWith("https:") || spec.startsWith("data:")) {
    return null;
  }
  let candidate = null;
  if (spec.startsWith("@/")) {
    const baseSrc = fromRel.startsWith("apps/elves-management/") ? "apps/elves-management/src" : "apps/elves-workspace/src";
    candidate = join(repoRoot, baseSrc, spec.slice(2));
  } else if (spec === "@elves/ui") {
    candidate = join(repoRoot, "packages/elves-ui/src/index.ts");
  } else if (spec.startsWith("@elves/ui/")) {
    candidate = join(repoRoot, "packages/elves-ui/src", spec.slice("@elves/ui/".length));
  } else if (spec.startsWith("./") || spec.startsWith("../")) {
    candidate = resolve(dirname(join(repoRoot, fromRel)), spec);
  } else if (spec.startsWith("/") && (fromRel.startsWith("assets/harness/") || fromRel.endsWith(".html"))) {
    candidate = join(repoRoot, "assets/harness", spec.slice(1));
  } else {
    return null;
  }

  const tries = [candidate, ...JS_TS_EXTS.map(ext => `${candidate}${ext}`), ...JS_TS_EXTS.map(ext => join(candidate, `index${ext}`))];
  if (candidate.endsWith(".js")) {
    tries.push(`${candidate.slice(0, -3)}.ts`, `${candidate.slice(0, -3)}.tsx`);
  }
  for (const t of tries) {
    if (existsSync(t) && statSync(t).isFile()) {
      const rel = relative(repoRoot, t).replaceAll("\\", "/");
      if (!rel.startsWith("..")) return rel;
    }
  }
  return null;
}

function extractFrontendSpecs(repoRoot, relPath) {
  const abs = join(repoRoot, relPath);
  const src = readFileSync(abs, "utf8");
  const lang = relPath.endsWith(".tsx") ? "tsx" : relPath.endsWith(".ts") ? "ts" : "js";
  const parsed = parseSync(relPath, src, { lang, sourceType: "module" });
  const specs = new Set();

  for (const imp of parsed.module?.staticImports || []) {
    if (imp.moduleRequest?.value) specs.add(imp.moduleRequest.value);
  }
  for (const exp of parsed.module?.staticExports || []) {
    for (const entry of exp.entries || []) {
      if (entry.moduleRequest?.value) specs.add(entry.moduleRequest.value);
    }
  }
  for (const dyn of parsed.module?.dynamicImports || []) {
    const raw = src.slice(dyn.moduleRequest.start, dyn.moduleRequest.end).trim();
    const m = /^["'`]([^"'`$]+)["'`]$/.exec(raw);
    if (m) specs.add(m[1]);
  }
  for (const m of src.matchAll(/(?:SharedWorker|Worker|serviceWorker\.register)\(\s*["']([^"']+)["']/g)) {
    specs.add(m[1]);
  }
  for (const m of src.matchAll(/["'`]((?:\.\.\/)+assets\/harness\/[^"'`]+\.js|\/[a-z0-9_/-]+\.js)["'`]/gi)) {
    specs.add(m[1]);
  }
  return [...specs];
}

function collectHtmlScriptRoots(repoRoot) {
  const htmlFiles = ["assets/harness/index.html", "assets/harness/cache-recovery.html", "assets/harness/file-preview.html"];
  const roots = new Set();
  for (const rel of htmlFiles) {
    const abs = join(repoRoot, rel);
    if (!existsSync(abs)) continue;
    const html = readFileSync(abs, "utf8");
    for (const m of html.matchAll(/<script\b[^>]*\bsrc\s*=\s*["']([^"']+)["']/gi)) {
      const resolved = resolveFrontendSpecifier(repoRoot, rel, m[1]);
      if (resolved) roots.add(resolved);
    }
  }
  return [...roots];
}

function collectRustEmbeddedAssetRoots(repoRoot) {
  const rustFiles = walkRepoFiles(repoRoot, rel => rel.endsWith(".rs") && (rel.startsWith("crates/") || rel.startsWith("apps/")));
  const jsRoots = new Set();
  const pyRoots = new Set();
  const fixtureEdges = [];

  for (const rel of rustFiles) {
    const src = readFileSync(join(repoRoot, rel), "utf8");
    for (const m of src.matchAll(/include_(?:str|bytes)!\(\s*"([^"]+)"\s*\)/g)) {
      const targetAbs = resolve(dirname(join(repoRoot, rel)), m[1]);
      if (!existsSync(targetAbs)) continue;
      const targetRel = relative(repoRoot, targetAbs).replaceAll("\\", "/");
      if (targetRel.startsWith("..")) continue;
      if (targetRel.endsWith(".js") && targetRel.startsWith("assets/harness/")) {
        jsRoots.add(targetRel);
      } else if (targetRel.endsWith(".py")) {
        pyRoots.add(targetRel);
      } else if (targetRel.includes("fixtures/")) {
        fixtureEdges.push({ from: rel, to: targetRel, kind: "rust_include_fixture" });
      }
    }
  }
  return { jsRoots: [...jsRoots].sort(compareAscii), pyRoots: [...pyRoots].sort(compareAscii), fixtureEdges };
}

function collectRustDeadCodeSignals(repoRoot) {
  const rustFiles = walkRepoFiles(
    repoRoot,
    rel =>
      rel.endsWith(".rs") &&
      (rel.startsWith("crates/") || rel.startsWith("apps/")) &&
      !rel.includes("/tests/") &&
      !rel.endsWith("/tests.rs") &&
      !rel.endsWith("_tests.rs"),
  );
  const cfgAttrAllowDeadCode = [];
  const bareAllowDeadCode = [];
  const cfgTestPubExposures = [];

  for (const rel of rustFiles) {
    const lines = readFileSync(join(repoRoot, rel), "utf8").split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      if (/cfg_attr\([^)]*test[^)]*allow\(dead_code\)/.test(line)) {
        cfgAttrAllowDeadCode.push({ file: rel, line: i + 1, excerpt: line.trim().slice(0, 120) });
      } else if (/#!?\[allow\(dead_code\)\]/.test(line)) {
        bareAllowDeadCode.push({ file: rel, line: i + 1, excerpt: line.trim().slice(0, 120) });
      }
      if (
        /^\s*#\[cfg\(test\)\]\s*$/.test(line) &&
        i + 1 < lines.length &&
        /^\s*pub(?:\([^)]+\))?\s+(?:async\s+)?(?:fn|struct|enum|type|const|static|use|mod)\b/.test(lines[i + 1])
      ) {
        cfgTestPubExposures.push({ file: rel, line: i + 1, excerpt: lines[i + 1].trim().slice(0, 120) });
      }
    }
  }
  return { cfgAttrAllowDeadCode, bareAllowDeadCode, cfgTestPubExposures };
}

function collectToolingRoots(repoRoot) {
  const roots = new Set();
  const seedFiles = [
    "package.json",
    "apps/elves-management/package.json",
    "lefthook.yml",
    ".github/workflows/main-tests.yml",
    ".github/workflows/pr-build.yml",
  ];
  for (const rel of seedFiles) {
    const abs = join(repoRoot, rel);
    if (!existsSync(abs)) continue;
    const text = readFileSync(abs, "utf8");
    for (const m of text.matchAll(/scripts\/[A-Za-z0-9._/-]+\.(?:mjs|js|py)/g)) {
      const p = normalizePosix(m[0]);
      if (!p.includes(".test.") && existsSync(join(repoRoot, p))) roots.add(p);
    }
  }
  return [...roots].sort(compareAscii);
}

/**
 * 构建三语言生产模式增强依赖图并提取孤岛子图（Subgraph Garbage Collection）。
 */
export function buildAugmentedDependencyGraph(repoRoot = DEFAULT_REPO_ROOT, options = {}) {
  const root = resolve(repoRoot);
  if (!existsSync(join(root, "package.json")) || !existsSync(join(root, "Cargo.toml"))) {
    return { exitCode: EXIT_UNMEASURED, error: `无效的 Elves 仓库根目录：${root}` };
  }

  const embedded = collectRustEmbeddedAssetRoots(root);
  const prodFrontendFiles = [
    ...walkRepoFiles(root, rel => rel.startsWith("apps/elves-workspace/src/") && /\.(?:ts|tsx|js)$/.test(rel) && !rel.endsWith(".d.ts")),
    ...walkRepoFiles(root, rel => rel.startsWith("packages/elves-ui/src/") && /\.(?:ts|tsx|js)$/.test(rel) && !rel.endsWith(".d.ts")),
    ...walkRepoFiles(root, rel => rel.startsWith("apps/elves-management/src/") && /\.(?:ts|tsx|js)$/.test(rel) && !rel.endsWith(".d.ts")),
    ...walkRepoFiles(root, rel => rel.startsWith("assets/harness/") && rel.endsWith(".js")),
  ].sort(compareAscii);
  const prodSet = new Set(prodFrontendFiles);

  const frontendGcRoots = [
    ...new Set([
      ...collectHtmlScriptRoots(root),
      "assets/harness/sw.js",
      "assets/harness/events-worker.js",
      "apps/elves-workspace/src/islands/entry.ts",
      "apps/elves-workspace/src/workers/document/document.worker.ts",
      "apps/elves-workspace/src/workers/image/image.worker.ts",
      "apps/elves-workspace/src/workers/highlight/highlight.worker.ts",
      "apps/elves-management/src/main.tsx",
      ...embedded.jsRoots,
    ]),
  ]
    .filter(f => prodSet.has(f))
    .sort(compareAscii);

  // 构建生产前向边图
  const prodAdj = new Map();
  for (const f of prodFrontendFiles) {
    const deps = new Set();
    for (const spec of extractFrontendSpecs(root, f)) {
      const target = resolveFrontendSpecifier(root, f, spec);
      if (target && prodSet.has(target)) deps.add(target);
    }
    prodAdj.set(f, [...deps].sort(compareAscii));
  }

  // BFS 计算前端生产模式可达集合 R_prod（排除一切测试与夹具）
  const reachableProd = new Set();
  const queue = [...frontendGcRoots];
  while (queue.length > 0) {
    const cur = queue.shift();
    if (reachableProd.has(cur)) continue;
    reachableProd.add(cur);
    for (const next of prodAdj.get(cur) || []) {
      if (!reachableProd.has(next)) queue.push(next);
    }
  }

  const deadProdFrontend = prodFrontendFiles.filter(f => !reachableProd.has(f));
  const deadProdSet = new Set(deadProdFrontend);

  // 独立工程脚本图 R_tool
  const toolingRoots = collectToolingRoots(root);
  const reachableTooling = new Set();
  const toolQueue = [...toolingRoots];
  while (toolQueue.length > 0) {
    const cur = toolQueue.shift();
    if (reachableTooling.has(cur)) continue;
    reachableTooling.add(cur);
    if (!cur.endsWith(".mjs") && !cur.endsWith(".js")) continue;
    for (const spec of extractFrontendSpecs(root, cur)) {
      const target = resolveFrontendSpecifier(root, cur, spec);
      if (target && target.startsWith("scripts/") && !target.includes(".test.") && !reachableTooling.has(target)) {
        toolQueue.push(target);
      }
    }
  }

  // 分析每个前端测试文件引用的活跃生产、死生产、工具脚本与夹具
  const jsTestFiles = walkRepoFiles(root, rel => rel.startsWith("scripts/") && /\.test\.mjs$/.test(rel) && rel !== "scripts/test-audit.test.mjs");
  const fixtureFiles = walkRepoFiles(
    root,
    rel =>
      (rel.startsWith("scripts/fixtures/") || rel.startsWith("scripts/parity/fixtures/") || rel.startsWith("scripts/experience/fixtures/")) &&
      !rel.endsWith(".md"),
  );

  const testTargets = new Map();
  const deadProdRefTests = new Map(deadProdFrontend.map(f => [f, []]));
  const fixtureRefByLive = new Map(fixtureFiles.map(f => [f, new Set()]));
  const fixtureRefByDead = new Map(fixtureFiles.map(f => [f, new Set()]));
  for (const edge of embedded.fixtureEdges) {
    if (fixtureRefByLive.has(edge.to)) fixtureRefByLive.get(edge.to).add(edge.from);
  }

  for (const tf of jsTestFiles) {
    const src = readFileSync(join(root, tf), "utf8");
    const liveTargets = new Set();
    const deadTargets = new Set();
    const toolTargets = new Set();
    const usedFixtures = new Set();

    // 静态 import + 源码内字符串路径引用（覆盖 importWorkspaceModule / transformTsxFileClassic）
    const specs = new Set(extractFrontendSpecs(root, tf));
    for (const m of src.matchAll(/["'`]((?:apps|packages|assets|scripts)\/[A-Za-z0-9._/-]+\.(?:ts|tsx|js|mjs|json|gz))["'`]/g)) {
      specs.add(m[1]);
    }
    for (const raw of specs) {
      const norm = normalizePosix(raw);
      const resolved = prodSet.has(norm) || reachableTooling.has(norm) || fixtureRefByLive.has(norm) ? norm : resolveFrontendSpecifier(root, tf, raw);
      if (!resolved) continue;
      if (deadProdSet.has(resolved)) {
        deadTargets.add(resolved);
        deadProdRefTests.get(resolved).push(tf);
      } else if (reachableProd.has(resolved)) {
        liveTargets.add(resolved);
      } else if (reachableTooling.has(resolved)) {
        toolTargets.add(resolved);
      }
      if (fixtureRefByLive.has(resolved)) {
        usedFixtures.add(resolved);
      }
    }

    const testClassification =
      deadTargets.size > 0 && liveTargets.size === 0 && toolTargets.size === 0 ? "PURE_ISLAND_TEST" : deadTargets.size > 0 ? "MIXED_ISLAND_TEST" : "LIVE_TEST";
    testTargets.set(tf, {
      classification: testClassification,
      liveTargets: [...liveTargets].sort(compareAscii),
      deadTargets: [...deadTargets].sort(compareAscii),
      toolTargets: [...toolTargets].sort(compareAscii),
      usedFixtures: [...usedFixtures].sort(compareAscii),
    });

    for (const fx of usedFixtures) {
      if (testClassification === "PURE_ISLAND_TEST") fixtureRefByDead.get(fx)?.add(tf);
      else fixtureRefByLive.get(fx)?.add(tf);
    }
  }

  // Python 生产可达性（以 Rust include_str!/include_bytes! 为根）
  const allProdPy = walkRepoFiles(root, rel => rel.startsWith("crates/") && rel.endsWith(".py"));
  const pyRootSet = new Set(embedded.pyRoots);
  const unreachableProdPy = allProdPy.filter(f => !pyRootSet.has(f));
  const pyTests = walkRepoFiles(root, rel => rel.endsWith(".test.py"));
  for (const pt of pyTests) {
    const src = readFileSync(join(root, pt), "utf8");
    for (const fx of fixtureFiles) {
      const base = fx.split("/").slice(-2).join("/");
      if (src.includes(fx) || src.includes(base)) fixtureRefByLive.get(fx)?.add(pt);
    }
  }

  // 检查纯死夹具（0 活跃引用，仅被孤岛或完全无引用）
  const deadFixtures = fixtureFiles.filter(fx => {
    if (fx.startsWith("scripts/experience/fixtures/")) {
      const checkSrc = existsSync(join(root, "scripts/experience/check.mjs")) ? readFileSync(join(root, "scripts/experience/check.mjs"), "utf8") : "";
      if (checkSrc.includes("scripts/experience/fixtures") || checkSrc.includes(".json.gz")) return false;
    }
    return (fixtureRefByLive.get(fx)?.size || 0) === 0;
  });

  // 组装原子 SubgraphGCBundle（按弱连通分组）
  const visitedDead = new Set();
  const islands = [];
  for (const deadFile of deadProdFrontend) {
    if (visitedDead.has(deadFile)) continue;
    const compFiles = [];
    const compQueue = [deadFile];
    while (compQueue.length > 0) {
      const cur = compQueue.shift();
      if (visitedDead.has(cur) || !deadProdSet.has(cur)) continue;
      visitedDead.add(cur);
      compFiles.push(cur);
      for (const next of prodAdj.get(cur) || []) {
        if (deadProdSet.has(next) && !visitedDead.has(next)) compQueue.push(next);
      }
      for (const other of deadProdFrontend) {
        if (!visitedDead.has(other) && (prodAdj.get(other) || []).includes(cur)) compQueue.push(other);
      }
    }
    compFiles.sort(compareAscii);
    const pureTests = new Set();
    const mixedTests = new Set();
    for (const cf of compFiles) {
      for (const tf of deadProdRefTests.get(cf) || []) {
        const info = testTargets.get(tf);
        if (info?.classification === "PURE_ISLAND_TEST") pureTests.add(tf);
        else mixedTests.add(tf);
      }
    }
    const lockedFiles = compFiles.filter(isSessionUxLockedPath);
    const totalLines = compFiles.reduce((acc, f) => acc + countFileLines(join(root, f)), 0);
    islands.push({
      id: `ISLAND-FE-${String(islands.length + 1).padStart(3, "0")}`,
      deadProdFiles: compFiles,
      totalDeadProdLines: totalLines,
      pureIslandTests: [...pureTests].sort(compareAscii),
      mixedTestsToSplit: [...mixedTests].sort(compareAscii),
      deadFixtures: [],
      deferredBySessionUxLock: lockedFiles.length > 0,
      lockedFiles,
      verdict: lockedFiles.length > 0 ? "DEFERRED_BY_FILE_LOCK" : "SAFE_DELETE_ISLAND",
    });
  }

  // 可选调用外部 Knip --production 做交叉核验（经 runAuditToolCommand 包装规避 Windows Node 22 .cmd EINVAL）
  let knipCrossCheck = { invoked: false, status: "skipped" };
  if (options.runKnip) {
    const localKnip = join(auditToolsDir(root), "node_modules", ".bin", process.platform === "win32" ? "knip.cmd" : "knip");
    const useLocal = existsSync(localKnip);
    const knipCmd = useLocal ? localKnip : process.platform === "win32" ? "npx.cmd" : "npx";
    const knipArgs = useLocal ? ["--production", "--reporter", "json"] : ["--no-install", "--offline", "knip", "--production", "--reporter", "json"];
    const knipRes = runAuditToolCommand(knipCmd, knipArgs, { cwd: root });
    if (knipRes.error) {
      knipCrossCheck = { invoked: true, status: "error", error: knipRes.error.code || knipRes.error.message };
    } else if (knipRes.status === 0 || knipRes.status === 1) {
      try {
        knipCrossCheck = { invoked: true, status: "ok", report: JSON.parse(knipRes.stdout || "{}") };
      } catch {
        knipCrossCheck = { invoked: true, status: "parse_error" };
      }
    } else {
      knipCrossCheck = { invoked: true, status: "not_installed" };
    }
  }

  const rustDeadSignals = collectRustDeadCodeSignals(root);
  const findingsCount = deadProdFrontend.length + unreachableProdPy.length + deadFixtures.length;

  return {
    exitCode: findingsCount === 0 ? EXIT_OK : EXIT_FINDINGS,
    summary: {
      totalProdFrontend: prodFrontendFiles.length,
      frontendGcRoots: frontendGcRoots.length,
      reachableProdFrontend: reachableProd.size,
      unreachableProdFrontend: deadProdFrontend.length,
      totalDeadProdFrontendLines: deadProdFrontend.reduce((a, f) => a + countFileLines(join(root, f)), 0),
      islandBundles: islands.length,
      reachableToolingScripts: reachableTooling.size,
      prodPythonScripts: allProdPy.length,
      unreachableProdPython: unreachableProdPy.length,
      deadFixtures: deadFixtures.length,
      rustCfgAttrTestAllowDeadCode: rustDeadSignals.cfgAttrAllowDeadCode.length,
      rustBareAllowDeadCode: rustDeadSignals.bareAllowDeadCode.length,
      rustCfgTestPubExposures: rustDeadSignals.cfgTestPubExposures.length,
    },
    gcRoots: {
      frontend: frontendGcRoots,
      python: embedded.pyRoots,
      tooling: toolingRoots,
    },
    islands,
    unreachableProdPython: unreachableProdPy,
    deadFixtures,
    rustDeadSignals,
    knipCrossCheck,
  };
}

if (import.meta.url === `file://${process.argv[1]?.replaceAll("\\", "/")}` || process.argv[1]?.endsWith("graph-edges.mjs")) {
  const args = process.argv.slice(2);
  const rootIdx = args.indexOf("--root");
  const root = rootIdx >= 0 ? args[rootIdx + 1] : DEFAULT_REPO_ROOT;
  const asJson = args.includes("--json");
  const runKnip = args.includes("--knip");
  const result = buildAugmentedDependencyGraph(root, { runKnip });
  if (asJson) {
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  } else if (result.exitCode === EXIT_UNMEASURED) {
    process.stderr.write(`[UNMEASURED] ${result.error}\n`);
  } else {
    const s = result.summary;
    process.stdout.write(
      `Elves 生产模式增强依赖图：前端 ${s.reachableProdFrontend}/${s.totalProdFrontend} 可达（不可达 ${s.unreachableProdFrontend} 文件 / ${s.totalDeadProdFrontendLines} 行，孤岛包 ${s.islandBundles} 个）| Python 不可达 ${s.unreachableProdPython} | 死夹具 ${s.deadFixtures} | Rust 仅测试 dead_code=${s.rustCfgAttrTestAllowDeadCode}\n`,
    );
    for (const isl of result.islands) {
      process.stdout.write(
        `  - ${isl.id} [${isl.verdict}] (${isl.totalDeadProdLines}L): ${isl.deadProdFiles.join(", ")} | 纯孤岛测试=${isl.pureIslandTests.length} | 混合测试=${isl.mixedTestsToSplit.join(", ") || "无"}\n`,
      );
    }
  }
  process.exit(result.exitCode);
}
