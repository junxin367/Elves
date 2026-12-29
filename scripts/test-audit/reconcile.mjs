/**
 * Stage 1A：入口对账引擎（Disk ↔ test-manifest.json ↔ CI Workflows ↔ experience:check + Ignored 分型 + 过时门禁符号核查）。
 *
 * 三态退出码：
 * - 0 (EXIT_OK)：全部对账通过，无未登记孤儿、无 CI 幽灵项、无工作流漂移、无未登记无理由忽略、无过时锁定符号；
 * - 1 (EXIT_FINDINGS)：命中任一对账异常或新增待处置项；
 * - 2 (EXIT_UNMEASURED)：缺少清单/工作流文件或解析异常，无法完成可靠判定。
 */

import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { parseSync } from "oxc-parser";
import { DEFAULT_REPO_ROOT, EXIT_FINDINGS, EXIT_OK, EXIT_UNMEASURED, compareAscii, normalizePosix, readJsonFile, walkRepoFiles } from "./shared.mjs";

const MANIFEST_REL = "scripts/test-manifest.json";
const MAIN_WF_REL = ".github/workflows/main-tests.yml";
const PR_WF_REL = ".github/workflows/pr-build.yml";
const MACOS_WF_REL = ".github/workflows/macos-build.yml";
const ANDROID_WF_REL = ".github/workflows/android-jvm-tests.yml";
const ANDROID_GRADLE_REL = "apps/elves-android/app/build.gradle";
const EXPERIENCE_CHECK_REL = "scripts/experience/check.mjs";

function extractWorkflowTestRefs(ymlText, extPattern) {
  const re = new RegExp(`scripts/[A-Za-z0-9._/-]+\\.test\\.${extPattern}`, "g");
  return [...new Set([...ymlText.matchAll(re)].map(m => normalizePosix(m[0])))];
}

function collectDiskTests(repoRoot) {
  const jsTests = walkRepoFiles(repoRoot, rel => /\.(?:test|spec)\.(?:mjs|js|cjs|ts|tsx)$/i.test(rel));
  const pyTests = walkRepoFiles(repoRoot, rel => /\.test\.py$/i.test(rel));
  const androidTests = walkRepoFiles(repoRoot, rel => rel.startsWith("apps/elves-android/") && rel.includes("/src/test/") && rel.endsWith(".java"));
  const experienceScenarios = walkRepoFiles(repoRoot, rel => rel.startsWith("scripts/experience/scenarios/") && rel.endsWith(".mjs"));
  return { jsTests, pyTests, androidTests, experienceScenarios };
}

function scanExperienceReachableScenarios(repoRoot) {
  const entry = join(repoRoot, EXPERIENCE_CHECK_REL);
  if (!existsSync(entry)) return null;
  const visited = new Set();
  const queue = [EXPERIENCE_CHECK_REL];
  while (queue.length > 0) {
    const cur = queue.shift();
    if (visited.has(cur)) continue;
    visited.add(cur);
    const abs = join(repoRoot, cur);
    if (!existsSync(abs)) continue;
    const src = readFileSync(abs, "utf8");
    const parsed = parseSync(cur, src, { lang: "js", sourceType: "module" });
    const specs = [];
    for (const imp of parsed.module?.staticImports || []) {
      if (imp.moduleRequest?.value) specs.push(imp.moduleRequest.value);
    }
    for (const dyn of parsed.module?.dynamicImports || []) {
      const raw = src.slice(dyn.moduleRequest.start, dyn.moduleRequest.end).trim();
      const m = /^["'`]([^"'`$]+)["'`]$/.exec(raw);
      if (m) specs.push(m[1]);
    }
    for (const spec of specs) {
      if (!spec.startsWith("./") && !spec.startsWith("../")) continue;
      const resolved = normalizePosix(join(cur, "..", spec));
      if (!visited.has(resolved)) queue.push(resolved);
    }
  }
  return [...visited].filter(p => p.startsWith("scripts/experience/scenarios/")).sort(compareAscii);
}

/**
 * 扫描全仓 Rust #[ignore] 并自动三分类：
 * 1. fixture_child_entrypoint：父测试通过 current_exe / --exact / 环境变量显式拉起的隔离夹具子进程（合法非废弃）；
 * 2. live_acceptance_documented：带原因说明的实机/网络手动验收测试；
 * 3. reasonless_ignore：未写原因字符串的裸 #[ignore]（高风险静默腐化）。
 */
export function scanRustIgnoredTests(repoRoot, manifest = null) {
  const rustFiles = walkRepoFiles(repoRoot, rel => rel.endsWith(".rs") && (rel.startsWith("crates/") || rel.startsWith("apps/")));
  const allSources = new Map();
  for (const rel of rustFiles) {
    allSources.set(rel, readFileSync(join(repoRoot, rel), "utf8"));
  }
  const knownReasonless = new Map();
  for (const entry of manifest?.rustKnownReasonlessIgnores || []) {
    knownReasonless.set(normalizePosix(entry.file), new Set(entry.functions || []));
  }

  const results = [];
  for (const [rel, src] of allSources.entries()) {
    if (!src.includes("#[ignore")) continue;
    const lines = src.split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
      const m = /^\s*#\[ignore(?:\s*=\s*"([^"]*)")?\s*\]/.exec(lines[i]);
      if (!m) continue;
      const reason = m[1] || "";
      let fnName = "<unknown>";
      for (let k = i + 1; k < Math.min(lines.length, i + 12); k++) {
        const fnMatch = /\b(?:async\s+)?fn\s+([A-Za-z0-9_]+)\s*\(/.exec(lines[k]);
        if (fnMatch) {
          fnName = fnMatch[1];
          break;
        }
      }
      // 判定是否为父测试通过 --exact / current_exe 拉起的子进程夹具入口
      const spawnedByParent =
        fnName !== "<unknown>" &&
        (src.includes(`"${fnName}"`) || src.includes(`::${fnName}"`) || /子进程|父测试|fixture_child|job_child|runtime_worker/i.test(`${reason} ${fnName}`));
      let category = "live_acceptance_documented";
      let acknowledged = true;
      if (spawnedByParent) {
        category = "fixture_child_entrypoint";
      } else if (!reason.trim()) {
        category = "reasonless_ignore";
        acknowledged = Boolean(knownReasonless.get(rel)?.has(fnName));
      }
      results.push({ file: rel, line: i + 1, fnName, reason, category, acknowledged });
    }
  }
  return results;
}

export function scanJsSkippedTests(repoRoot, jsFiles) {
  const hardcodedSkips = [];
  const runtimeConditionalSkips = [];
  for (const rel of jsFiles) {
    const src = readFileSync(join(repoRoot, rel), "utf8");
    const lines = src.split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      if (/\b(?:test|it|describe)\.(?:skip|only|todo)\s*\(/.test(line)) {
        hardcodedSkips.push({ file: rel, line: i + 1, excerpt: line.trim().slice(0, 120) });
      }
      if (/\bt\.skip\s*\(/.test(line)) {
        runtimeConditionalSkips.push({ file: rel, line: i + 1, excerpt: line.trim().slice(0, 120) });
      }
    }
  }
  return { hardcodedSkips, runtimeConditionalSkips };
}

export function scanPythonSkippedTests(repoRoot, pyFiles) {
  const skips = [];
  for (const rel of pyFiles) {
    const src = readFileSync(join(repoRoot, rel), "utf8");
    const lines = src.split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
      if (/@unittest\.skip(?:If|Unless)?\b|pytest\.mark\.skip|\bself\.skipTest\b/.test(lines[i])) {
        skips.push({ file: rel, line: i + 1, excerpt: lines[i].trim().slice(0, 120) });
      }
    }
  }
  return skips;
}

/**
 * 核查 scripts/dup-tools/ast-grep/rules/ 锁定规则里的唯一实现文件与锁定符号是否仍在仓库中存在，
 * 避免函数删除后规则继续空挂。
 */
export function scanStaleAstGrepLocks(repoRoot) {
  const ruleFiles = walkRepoFiles(repoRoot, rel => rel.startsWith("scripts/dup-tools/ast-grep/rules/") && rel.endsWith(".yml"));
  const findings = [];
  for (const rel of ruleFiles) {
    const text = readFileSync(join(repoRoot, rel), "utf8");
    const ignoreMatches = [...text.matchAll(/^\s*-\s*"([^"]+)"/gm)].map(m => m[1]);
    const implFiles = ignoreMatches.filter(
      p => !p.includes("*") && (p.startsWith("crates/") || p.startsWith("apps/") || p.startsWith("assets/") || p.startsWith("packages/")),
    );
    const regexMatch = /^\s*regex:\s*\^\(([^)]+)\)\$\s*$/m.exec(text);
    const lockedNames = regexMatch
      ? regexMatch[1]
          .split("|")
          .map(s => s.trim())
          .filter(Boolean)
      : [];
    const existingImpls = [];
    for (const impl of implFiles) {
      if (!existsSync(join(repoRoot, impl))) {
        findings.push({ ruleFile: rel, kind: "missing_impl_file", target: impl });
      } else {
        existingImpls.push(impl);
      }
    }
    if (existingImpls.length > 0 && lockedNames.length > 0) {
      const combinedSrc = existingImpls.map(p => readFileSync(join(repoRoot, p), "utf8")).join("\n");
      for (const name of lockedNames) {
        // 排除刻意保留防旧名回流的显式注释项（如 planWorkspacePushTransition）
        if (text.includes(`防旧名`) && text.includes(name)) continue;
        const symbolRe = new RegExp(`\\b${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`);
        if (!symbolRe.test(combinedSrc)) {
          findings.push({ ruleFile: rel, kind: "missing_locked_symbol", target: `${existingImpls[0]}::${name}` });
        }
      }
    }
  }
  return findings;
}

function loadWorkspaceCrateDirs(repoRoot) {
  const map = new Map();
  const rootCargo = join(repoRoot, "Cargo.toml");
  if (!existsSync(rootCargo)) return map;
  const raw = readFileSync(rootCargo, "utf8");
  const membersMatch = /members\s*=\s*\[([\s\S]*?)\]/.exec(raw);
  if (!membersMatch) return map;
  for (const m of membersMatch[1].matchAll(/"([^"]+)"/g)) {
    const memberRel = normalizePosix(m[1]);
    const memberCargo = join(repoRoot, memberRel, "Cargo.toml");
    if (!existsSync(memberCargo)) continue;
    const memberText = readFileSync(memberCargo, "utf8");
    const nameMatch = /^\s*name\s*=\s*"([^"]+)"/m.exec(memberText);
    if (nameMatch) map.set(nameMatch[1], memberRel);
  }
  return map;
}

function resolveRustModuleChild(currentFile, currentDir, seg) {
  const candidates = [join(currentDir, `${seg}.rs`), join(currentDir, seg, "mod.rs")];
  for (const cand of candidates) {
    if (existsSync(cand)) {
      return {
        file: cand,
        dir: cand.endsWith("mod.rs") ? dirname(cand) : join(currentDir, seg),
      };
    }
  }
  if (currentFile && existsSync(currentFile)) {
    const src = readFileSync(currentFile, "utf8");
    const pathAttrRe = new RegExp(`#\\[path\\s*=\\s*"([^"]+)"\\]\\s*(?:pub(?:\\([^)]*\\))?\\s+)?mod\\s+${seg}\\s*;`);
    const pm = pathAttrRe.exec(src);
    if (pm) {
      const target = resolve(dirname(currentFile), pm[1]);
      if (existsSync(target)) {
        return {
          file: target,
          dir: target.endsWith("mod.rs") ? dirname(target) : join(dirname(target), seg),
        };
      }
    }
    const inlineModRe = new RegExp(`\\bmod\\s+${seg}\\b`);
    if (inlineModRe.test(src)) {
      return { file: currentFile, dir: currentDir, inline: true };
    }
  }
  return null;
}

function verifyRustLibFilterExists(crateAbsDir, filterSpec) {
  const segments = String(filterSpec || "")
    .split("::")
    .map(s => s.trim())
    .filter(Boolean);
  if (segments.length === 0) return true;
  const srcDir = join(crateAbsDir, "src");
  const libFile = join(srcDir, "lib.rs");
  let curFile = existsSync(libFile) ? libFile : null;
  let curDir = srcDir;

  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i];
    const next = resolveRustModuleChild(curFile, curDir, seg);
    if (next) {
      curFile = next.file;
      curDir = next.dir;
      continue;
    }
    // 末段允许为 Rust cargo test 子串测试名（如 service::tests::owned_unix_service_state）
    if (i === segments.length - 1 && curFile && existsSync(curFile)) {
      const src = readFileSync(curFile, "utf8");
      if (src.includes(seg)) return true;
      const siblingTests = join(curDir, "tests.rs");
      if (existsSync(siblingTests) && readFileSync(siblingTests, "utf8").includes(seg)) return true;
    }
    return false;
  }
  return true;
}

function verifyExtraWorkflows(root, mainYml, prYml, disk) {
  const danglingMacosWorkflowTests = [];
  const androidWorkflowDrift = [];
  let macosWorkflowChecked = false;
  let macosCargoTestCommands = 0;
  let androidWorkflowChecked = false;

  const macosWfPath = join(root, MACOS_WF_REL);
  if (existsSync(macosWfPath)) {
    macosWorkflowChecked = true;
    const macosYml = readFileSync(macosWfPath, "utf8");
    const crateDirs = loadWorkspaceCrateDirs(root);
    const diskJsSet = new Set(disk.jsTests);
    const diskPySet = new Set(disk.pyTests);

    for (const ref of extractWorkflowTestRefs(macosYml, "mjs")) {
      if (!diskJsSet.has(ref)) danglingMacosWorkflowTests.push(`missing_js:${ref}`);
    }
    for (const ref of extractWorkflowTestRefs(macosYml, "py")) {
      if (!diskPySet.has(ref)) danglingMacosWorkflowTests.push(`missing_py:${ref}`);
    }

    for (const rawLine of macosYml.split(/\r?\n/)) {
      const trimmed = rawLine.trim();
      if (!trimmed || trimmed.startsWith("#")) continue;
      if (!/\bcargo\s+test\b/.test(trimmed)) continue;
      const pkgMatch = /(?:-p|--package)\s+([A-Za-z0-9_-]+)/.exec(trimmed);
      if (!pkgMatch) continue;
      macosCargoTestCommands += 1;
      const pkg = pkgMatch[1];
      const crateRel = crateDirs.get(pkg);
      if (crateDirs.size > 0 && !crateRel) {
        danglingMacosWorkflowTests.push(`missing_crate:${pkg}`);
        continue;
      }
      if (!crateRel) continue;
      const crateAbs = join(root, crateRel);
      const testTargetMatch = /--test\s+([A-Za-z0-9_-]+)/.exec(trimmed);
      if (testTargetMatch) {
        const targetRs = join(crateAbs, "tests", `${testTargetMatch[1]}.rs`);
        if (!existsSync(targetRs)) {
          danglingMacosWorkflowTests.push(`missing_test_target:${pkg}::${testTargetMatch[1]}`);
        }
        continue;
      }
      const libFilterMatch = /--lib(?:\s+([A-Za-z0-9_:]+))?/.exec(trimmed);
      if (libFilterMatch && libFilterMatch[1]) {
        if (!verifyRustLibFilterExists(crateAbs, libFilterMatch[1])) {
          danglingMacosWorkflowTests.push(`missing_lib_filter:${pkg}::${libFilterMatch[1]}`);
        }
      }
    }
  }

  const androidWfPath = join(root, ANDROID_WF_REL);
  if (existsSync(androidWfPath)) {
    androidWorkflowChecked = true;
    const androidYml = readFileSync(androidWfPath, "utf8");
    const diskJsSet = new Set(disk.jsTests);
    const diskPySet = new Set(disk.pyTests);
    for (const ref of extractWorkflowTestRefs(androidYml, "mjs")) {
      if (!diskJsSet.has(ref)) androidWorkflowDrift.push(`missing_js:${ref}`);
    }
    for (const ref of extractWorkflowTestRefs(androidYml, "py")) {
      if (!diskPySet.has(ref)) androidWorkflowDrift.push(`missing_py:${ref}`);
    }
    if (!androidYml.includes(":app:runJvmTests")) {
      androidWorkflowDrift.push("android-jvm-tests.yml 缺少 :app:runJvmTests 执行步骤");
    }
    if (disk.androidTests.length > 0) {
      if (!mainYml.includes("android-jvm-tests.yml") && !mainYml.includes(":app:runJvmTests")) {
        androidWorkflowDrift.push("main-tests.yml 未复用 android-jvm-tests.yml 或 :app:runJvmTests");
      }
      if (!prYml.includes("android-jvm-tests.yml") && !prYml.includes(":app:runJvmTests")) {
        androidWorkflowDrift.push("pr-build.yml 未复用 android-jvm-tests.yml 或 :app:runJvmTests");
      }
    }
  }

  return {
    macosWorkflowChecked,
    macosCargoTestCommands,
    androidWorkflowChecked,
    danglingMacosWorkflowTests,
    androidWorkflowDrift,
  };
}

export function reconcileEntries(repoRoot = DEFAULT_REPO_ROOT) {
  const root = resolve(repoRoot);
  const manifestPath = join(root, MANIFEST_REL);
  const mainWfPath = join(root, MAIN_WF_REL);
  const prWfPath = join(root, PR_WF_REL);
  if (!existsSync(manifestPath) || !existsSync(mainWfPath) || !existsSync(prWfPath)) {
    return {
      exitCode: EXIT_UNMEASURED,
      error: "缺少 scripts/test-manifest.json 或 .github/workflows/{main-tests,pr-build}.yml，无法完成入口对账",
    };
  }

  let manifest;
  try {
    manifest = readJsonFile(manifestPath);
  } catch (err) {
    return { exitCode: EXIT_UNMEASURED, error: `解析 ${MANIFEST_REL} 失败：${err?.message || err}` };
  }

  const mainYml = readFileSync(mainWfPath, "utf8");
  const prYml = readFileSync(prWfPath, "utf8");
  const disk = collectDiskTests(root);

  const manifestJs = (manifest.frontendCiTests || []).map(normalizePosix);
  const manifestJsSet = new Set(manifestJs);
  const quarantinedMap = new Map((manifest.quarantinedOrphans || []).map(q => [normalizePosix(q.file), q]));
  const manifestPySet = new Set((manifest.pythonCiTests || []).map(normalizePosix));
  const manifestAndroidSet = new Set((manifest.androidJvmTests || []).map(normalizePosix));

  const mainJs = extractWorkflowTestRefs(mainYml, "mjs");
  const prJs = extractWorkflowTestRefs(prYml, "mjs");
  const mainPy = extractWorkflowTestRefs(mainYml, "py");
  const prPy = extractWorkflowTestRefs(prYml, "py");

  const mainJsSet = new Set(mainJs);
  const prJsSet = new Set(prJs);
  const mainPySet = new Set(mainPy);
  const prPySet = new Set(prPy);
  const diskJsSet = new Set(disk.jsTests);
  const diskPySet = new Set(disk.pyTests);

  // 1) 未在清单中登记（既不在 CI 也不在显式隔离表）的磁盘孤儿
  const unregisteredJsOrphans = disk.jsTests.filter(f => !manifestJsSet.has(f) && !quarantinedMap.has(f));
  const unregisteredPyOrphans = disk.pyTests.filter(f => !manifestPySet.has(f));
  const unregisteredAndroidOrphans = disk.androidTests.filter(f => !manifestAndroidSet.has(f));

  // 2) 清单或工作流引用但磁盘已缺失的幽灵项
  const danglingManifestJs = manifestJs.filter(f => !diskJsSet.has(f));
  const danglingQuarantinedJs = [...quarantinedMap.keys()].filter(f => !diskJsSet.has(f));
  const danglingMainJs = mainJs.filter(f => !diskJsSet.has(f));
  const danglingPrJs = prJs.filter(f => !diskJsSet.has(f));
  const danglingMainPy = mainPy.filter(f => !diskPySet.has(f));
  const danglingPrPy = prPy.filter(f => !diskPySet.has(f));

  // 3) 清单与 main-tests.yml / pr-build.yml 的漂移
  const missingInMainJs = manifestJs.filter(f => !mainJsSet.has(f));
  const extraInMainJs = mainJs.filter(f => !manifestJsSet.has(f));
  const missingInPrJs = manifestJs.filter(f => !prJsSet.has(f));
  const extraInPrJs = prJs.filter(f => !manifestJsSet.has(f));
  const workflowPyDrift = [
    ...[...manifestPySet].filter(f => !mainPySet.has(f) || !prPySet.has(f)).map(f => `missing:${f}`),
    ...mainPy.filter(f => !manifestPySet.has(f)).map(f => `extra_main:${f}`),
    ...prPy.filter(f => !manifestPySet.has(f)).map(f => `extra_pr:${f}`),
  ];

  // 4) experience:check 场景文件孤儿对账
  const reachableScenarios = scanExperienceReachableScenarios(root);
  const orphanExperienceScenarios = reachableScenarios === null ? [] : disk.experienceScenarios.filter(s => !reachableScenarios.includes(s));

  // 5) Android Gradle :app:runJvmTests 对账
  let missingAndroidInGradle = [];
  if (existsSync(join(root, ANDROID_GRADLE_REL))) {
    const gradleText = readFileSync(join(root, ANDROID_GRADLE_REL), "utf8");
    missingAndroidInGradle = disk.androidTests.filter(f => {
      const cls = f
        .split("/")
        .pop()
        .replace(/\.java$/, "");
      return !gradleText.includes(cls);
    });
  }

  // 5b) 核验实际存在的附加 CI 工作流（macos-build.yml / android-jvm-tests.yml）
  const extraWorkflows = verifyExtraWorkflows(root, mainYml, prYml, disk);

  // 6) Ignored / Skipped 扫描与过时锁定符号扫描
  const rustIgnores = scanRustIgnoredTests(root, manifest);
  const unacknowledgedReasonlessIgnores = rustIgnores.filter(r => r.category === "reasonless_ignore" && !r.acknowledged);
  const jsSkips = scanJsSkippedTests(root, disk.jsTests);
  const pySkips = scanPythonSkippedTests(root, disk.pyTests);
  const staleAstGrepLocks = scanStaleAstGrepLocks(root);

  const findingsCount =
    unregisteredJsOrphans.length +
    unregisteredPyOrphans.length +
    unregisteredAndroidOrphans.length +
    danglingManifestJs.length +
    danglingQuarantinedJs.length +
    danglingMainJs.length +
    danglingPrJs.length +
    danglingMainPy.length +
    danglingPrPy.length +
    missingInMainJs.length +
    extraInMainJs.length +
    missingInPrJs.length +
    extraInPrJs.length +
    workflowPyDrift.length +
    orphanExperienceScenarios.length +
    missingAndroidInGradle.length +
    extraWorkflows.danglingMacosWorkflowTests.length +
    extraWorkflows.androidWorkflowDrift.length +
    unacknowledgedReasonlessIgnores.length +
    jsSkips.hardcodedSkips.length +
    staleAstGrepLocks.length;

  return {
    exitCode: findingsCount === 0 ? EXIT_OK : EXIT_FINDINGS,
    summary: {
      diskJsTests: disk.jsTests.length,
      manifestCiJsTests: manifestJs.length,
      quarantinedOrphans: quarantinedMap.size,
      diskPyTests: disk.pyTests.length,
      diskAndroidTests: disk.androidTests.length,
      experienceScenarios: disk.experienceScenarios.length,
      macosWorkflowChecked: extraWorkflows.macosWorkflowChecked,
      macosCargoTestCommands: extraWorkflows.macosCargoTestCommands,
      androidWorkflowChecked: extraWorkflows.androidWorkflowChecked,
      rustIgnoredTotal: rustIgnores.length,
      rustFixtureChildren: rustIgnores.filter(r => r.category === "fixture_child_entrypoint").length,
      rustReasonlessIgnores: rustIgnores.filter(r => r.category === "reasonless_ignore").length,
      jsRuntimeConditionalSkips: jsSkips.runtimeConditionalSkips.length,
      pyPlatformSkips: pySkips.length,
      staleAstGrepLocks: staleAstGrepLocks.length,
      findingsCount,
    },
    findings: {
      unregisteredJsOrphans,
      unregisteredPyOrphans,
      unregisteredAndroidOrphans,
      danglingManifestJs,
      danglingQuarantinedJs,
      danglingMainJs,
      danglingPrJs,
      danglingMainPy,
      danglingPrPy,
      missingInMainJs,
      extraInMainJs,
      missingInPrJs,
      extraInPrJs,
      workflowPyDrift,
      orphanExperienceScenarios,
      missingAndroidInGradle,
      danglingMacosWorkflowTests: extraWorkflows.danglingMacosWorkflowTests,
      androidWorkflowDrift: extraWorkflows.androidWorkflowDrift,
      unacknowledgedReasonlessIgnores,
      hardcodedJsSkips: jsSkips.hardcodedSkips,
      staleAstGrepLocks,
    },
    inventory: {
      quarantinedOrphans: manifest.quarantinedOrphans || [],
      rustIgnores,
      jsRuntimeConditionalSkips: jsSkips.runtimeConditionalSkips,
      pyPlatformSkips: pySkips,
      rustCiGaps: manifest.rustCiMatrix || {},
    },
  };
}

if (import.meta.url === `file://${process.argv[1]?.replaceAll("\\", "/")}` || process.argv[1]?.endsWith("reconcile.mjs")) {
  const args = process.argv.slice(2);
  const rootIdx = args.indexOf("--root");
  const root = rootIdx >= 0 ? args[rootIdx + 1] : DEFAULT_REPO_ROOT;
  const asJson = args.includes("--json");
  const result = reconcileEntries(root);
  if (asJson) {
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  } else if (result.exitCode === EXIT_UNMEASURED) {
    process.stderr.write(`[UNMEASURED] ${result.error}\n`);
  } else {
    const s = result.summary;
    process.stdout.write(
      `Elves 入口对账：JS=${s.diskJsTests}(CI=${s.manifestCiJsTests}, 隔离=${s.quarantinedOrphans}) | Py=${s.diskPyTests} | Android=${s.diskAndroidTests} | 场景=${s.experienceScenarios} | Rust #[ignore]=${s.rustIgnoredTotal}(夹具子进程=${s.rustFixtureChildren}, 无理由=${s.rustReasonlessIgnores}) | 异常=${s.findingsCount}\n`,
    );
    for (const [k, list] of Object.entries(result.findings)) {
      if (!Array.isArray(list) || list.length === 0) continue;
      process.stdout.write(`  - ${k} (${list.length}): ${JSON.stringify(list.slice(0, 8))}\n`);
    }
  }
  process.exit(result.exitCode);
}
