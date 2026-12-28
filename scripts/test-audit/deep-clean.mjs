/**
 * Stage 4B：机器可读测试退役元数据校验与连带深度清理引擎（Stale Flag Deep Cleaning）。
 *
 * 解决现有 arch-ratchets-r14 仅扫生产中文注释与未入库 Markdown 台账的缺口：
 * 1. 读取入库的 scripts/test-lifecycle-registry.json，并与源码三语言 @elves-test-lifecycle 标注双向核验；
 * 2. 命中任一退役触发条件（Cargo.toml 版本 >= retireTrigger.version、日期 >= orAfterDate、或 orWhenRemoved 路径已下线）即报到期；
 * 3. `--plan --id <ID>` 自动计算连带深度清理清单（耦合生产文件 + 耦合测试 + 耦合夹具 + 耦合门禁 + 残余外部引用检查），
 *    只输出可审查清理计划，不静默删除生产代码或用户历史迁移代码。
 */

import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { compareSemver, parseSemver, readWorkspacePackageVersion } from "../arch-ratchets-r14.mjs";
import {
  DEFAULT_REPO_ROOT,
  EXIT_FINDINGS,
  EXIT_OK,
  EXIT_UNMEASURED,
  compareAscii,
  getEast8Today,
  isSessionUxLockedPath,
  normalizePosix,
  readJsonFile,
  walkRepoFiles,
} from "./shared.mjs";

export const LIFECYCLE_REGISTRY_REL = "scripts/test-lifecycle-registry.json";
const INLINE_TAG_RE = /@elves-test-lifecycle\s+([^\r\n*]+)/g;

function parseKeyValues(raw) {
  const kv = {};
  for (const m of String(raw || "").matchAll(/([A-Za-z0-9_-]+)=([^\s,;]+)/g)) {
    kv[m[1]] = m[2];
  }
  return kv;
}

export function scanInlineLifecycleAnnotations(repoRoot) {
  const root = resolve(repoRoot);
  const files = walkRepoFiles(
    root,
    rel =>
      (rel.startsWith("scripts/") || rel.startsWith("crates/") || rel.startsWith("apps/")) &&
      /\.(?:rs|mjs|js|ts|tsx|py)$/.test(rel) &&
      !rel.startsWith("scripts/test-audit/deep-clean.mjs"),
  );
  const annotations = [];
  for (const rel of files) {
    const lines = readFileSync(join(root, rel), "utf8").split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      if (!line.includes("@elves-test-lifecycle")) continue;
      // 仅匹配注释行，跳过测试断言字符串字面量
      const trimmed = line.trim();
      if (!trimmed.startsWith("//") && !trimmed.startsWith("#") && !trimmed.startsWith("*")) continue;
      INLINE_TAG_RE.lastIndex = 0;
      let m;
      while ((m = INLINE_TAG_RE.exec(trimmed)) !== null) {
        const kv = parseKeyValues(m[1]);
        annotations.push({ file: rel, line: i + 1, id: kv.id || "", kind: kv.kind || "", raw: kv });
      }
    }
  }
  return annotations;
}

function stripFragment(targetSpec) {
  return normalizePosix(
    String(targetSpec || "")
      .split("#")[0]
      .split("::")[0],
  );
}

export function evaluateLifecycleRegistry(repoRoot = DEFAULT_REPO_ROOT, options = {}) {
  const root = resolve(repoRoot);
  const regPath = join(root, LIFECYCLE_REGISTRY_REL);
  if (!existsSync(regPath)) {
    return { exitCode: EXIT_UNMEASURED, error: `缺少 ${LIFECYCLE_REGISTRY_REL}` };
  }

  let registry;
  try {
    registry = readJsonFile(regPath);
  } catch (err) {
    return { exitCode: EXIT_UNMEASURED, error: `解析 ${LIFECYCLE_REGISTRY_REL} 失败：${err?.message || err}` };
  }

  const today = options.today || getEast8Today();
  const currentVersionRaw = options.currentVersion || readWorkspacePackageVersion(root) || "0.0.0";
  const currentSemver = parseSemver(currentVersionRaw);

  const entries = Array.isArray(registry.entries) ? registry.entries : [];
  const entryMap = new Map(entries.map(e => [e.id, e]));
  const annotations = scanInlineLifecycleAnnotations(root);

  const violations = [];
  const dueEntries = [];

  // 1. 双向一致性校验：源码中的 @elves-test-lifecycle id 必须在注册表中登记
  for (const ann of annotations) {
    if (!ann.id || !entryMap.has(ann.id)) {
      violations.push({
        kind: "dangling_inline_annotation",
        source: `${ann.file}:${ann.line}`,
        reason: `内联 @elves-test-lifecycle 引用了未在 ${LIFECYCLE_REGISTRY_REL} 登记的 ID：${ann.id || "<空>"}`,
      });
    }
  }

  // 2. 逐条检查退役触发条件（版本 / 日期 / 目标路径下线）
  for (const entry of entries) {
    const trig = entry.retireTrigger || {};
    const triggerReasons = [];

    if (trig.version) {
      const targetVer = parseSemver(trig.version);
      if (targetVer && currentSemver && compareSemver(currentSemver, targetVer) >= 0) {
        triggerReasons.push(`已达退役版本 v${trig.version}（当前 v${currentVersionRaw}）`);
      }
    }
    if (trig.orAfterDate && today >= trig.orAfterDate) {
      triggerReasons.push(`已达退役日期 ${trig.orAfterDate}（当前 ${today}）`);
    }
    for (const removedPath of trig.orWhenRemoved || []) {
      const norm = normalizePosix(removedPath);
      if (!existsSync(join(root, norm))) {
        triggerReasons.push(`关联旧路径已下线：${norm}`);
      }
    }

    if (triggerReasons.length > 0) {
      const existingCoupledFiles = [
        ...(entry.productionTargets || []),
        ...(entry.coupledTests || []),
        ...(entry.coupledFixtures || []),
        ...(entry.coupledGates || []),
      ]
        .map(stripFragment)
        .filter(p => p && !p.includes("*") && existsSync(join(root, p)));

      const uniqueExisting = [...new Set(existingCoupledFiles)].sort(compareAscii);
      if (uniqueExisting.length > 0) {
        dueEntries.push({
          id: entry.id,
          kind: entry.kind,
          owner: entry.owner,
          status: entry.status || "active",
          deepCleanAction: entry.deepCleanAction || "delete_all_coupled",
          triggerReasons,
          remainingCoupledFiles: uniqueExisting,
          lockedFiles: uniqueExisting.filter(isSessionUxLockedPath),
        });
        violations.push({
          kind: "retirement_due",
          id: entry.id,
          source: LIFECYCLE_REGISTRY_REL,
          reason: `${entry.id}（${entry.owner}）已触发退役深清理：${triggerReasons.join("；")}，剩余耦合文件 ${uniqueExisting.length} 处`,
        });
      }
    }
  }

  return {
    exitCode: violations.length === 0 ? EXIT_OK : EXIT_FINDINGS,
    today,
    currentVersion: currentVersionRaw,
    summary: {
      registeredEntries: entries.length,
      inlineAnnotations: annotations.length,
      dueEntries: dueEntries.length,
      violationCount: violations.length,
    },
    dueEntries,
    violations,
    annotations,
  };
}

/**
 * 为指定退役条目生成可审查的连带深度清理计划，同时检测是否有未登记的外部引用，防止删除导致构建中断。
 */
export function buildDeepCleanPlan(repoRoot, entryId) {
  const root = resolve(repoRoot);
  const regPath = join(root, LIFECYCLE_REGISTRY_REL);
  if (!existsSync(regPath)) {
    return { exitCode: EXIT_UNMEASURED, error: `缺少 ${LIFECYCLE_REGISTRY_REL}` };
  }
  const registry = readJsonFile(regPath);
  const entry = (registry.entries || []).find(e => e.id === entryId);
  if (!entry) {
    return { exitCode: EXIT_UNMEASURED, error: `在 ${LIFECYCLE_REGISTRY_REL} 中未找到条目：${entryId}` };
  }

  const prodFiles = [...new Set((entry.productionTargets || []).map(stripFragment))].filter(Boolean).sort(compareAscii);
  const coupledTestFiles = [...new Set((entry.coupledTests || []).map(stripFragment))].filter(Boolean).sort(compareAscii);
  const coupledSet = new Set([...prodFiles, ...coupledTestFiles, ...(entry.coupledGates || []).map(stripFragment)]);

  // 扫描仓内其他文件是否仍引用即将退役的生产文件基名
  const danglingExternalCallers = [];
  const allCodeFiles = walkRepoFiles(
    root,
    rel => (rel.startsWith("crates/") || rel.startsWith("apps/") || rel.startsWith("scripts/")) && /\.(?:rs|ts|tsx|js|mjs|py)$/.test(rel),
  );
  const targetBasenames = prodFiles.map(f => f.split("/").pop()).filter(b => b && b !== "mod.rs" && b !== "lib.rs" && b !== "index.ts");

  for (const rel of allCodeFiles) {
    if (coupledSet.has(rel)) continue;
    const src = readFileSync(join(root, rel), "utf8");
    for (const base of targetBasenames) {
      const stem = base.replace(/\.(?:rs|ts|tsx|js|mjs|py)$/, "");
      if (src.includes(base) || (stem.length >= 8 && src.includes(stem))) {
        danglingExternalCallers.push({ file: rel, matchedToken: base });
      }
    }
  }

  const lockedFiles = [...coupledSet].filter(isSessionUxLockedPath);
  return {
    exitCode: EXIT_OK,
    entry,
    plan: {
      deepCleanAction: entry.deepCleanAction,
      productionTargets: entry.productionTargets || [],
      coupledTests: entry.coupledTests || [],
      coupledFixtures: entry.coupledFixtures || [],
      coupledGates: entry.coupledGates || [],
      danglingExternalCallers,
      lockedFiles,
      safeToExecuteNow: lockedFiles.length === 0,
    },
  };
}

if (import.meta.url === `file://${process.argv[1]?.replaceAll("\\", "/")}` || process.argv[1]?.endsWith("deep-clean.mjs")) {
  const args = process.argv.slice(2);
  const get = flag => {
    const idx = args.indexOf(flag);
    return idx >= 0 ? args[idx + 1] : null;
  };
  const root = get("--root") || DEFAULT_REPO_ROOT;
  const asJson = args.includes("--json");
  const planId = get("--plan") || get("--id");

  const result = planId ? buildDeepCleanPlan(root, planId) : evaluateLifecycleRegistry(root);
  if (asJson) {
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  } else if (result.exitCode === EXIT_UNMEASURED) {
    process.stderr.write(`[UNMEASURED] ${result.error}\n`);
  } else if (planId) {
    const p = result.plan;
    process.stdout.write(
      `深度清理计划 [${planId}]（${p.deepCleanAction}）：生产=${p.productionTargets.length} | 耦合测试=${p.coupledTests.length} | 夹具=${p.coupledFixtures.length} | 外部残余引用=${p.danglingExternalCallers.length} | 锁定避让=${p.lockedFiles.length}\n`,
    );
  } else {
    const s = result.summary;
    process.stdout.write(
      `测试退役生命周期校验（v${result.currentVersion} / ${result.today}）：注册条目=${s.registeredEntries} | 源码标注=${s.inlineAnnotations} | 已到期待清理=${s.dueEntries} | 违规=${s.violationCount}\n`,
    );
    for (const v of result.violations) {
      process.stdout.write(`  - [${v.kind}] ${v.source}: ${v.reason}\n`);
    }
  }
  process.exit(result.exitCode);
}
