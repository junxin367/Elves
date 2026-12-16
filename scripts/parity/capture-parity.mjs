#!/usr/bin/env node
/**
 * Elves 视觉对拍主入口（E1 底座）。
 *
 * 支持模式：
 * - `--mode baseline [--domains all|...]`：拍 6072e9be6 旧版工作区（1～13 组）与旧版代理管理器（第 14 组），产出 baseline 截图与 `temp/parity/baseline-manifest.json`；
 * - `--mode compare --snapshot <temp/snapshots/xxx> [--domains <...>]`：对指定或全量工作区域拍新版快照并与旧版逐像素比对，产出差异图与 `temp/parity/<域>/report.json`；
 * - `--mode manager-baseline [--dist <dir>]`：单独拍第 14 组旧版代理管理器；
 * - `--mode manager-compare --snapshot <dir>`：对新版代理管理器构建产物执行第 14 组对拍并产出 `temp/parity/proxy-manager/report.json`。
 */

import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { findHeadlessBrowserExecutable, launchHeadlessBrowserProcess } from "../harness-browser-launcher.mjs";
import { startManagerStaticServer, startMockHarnessServer } from "./mock-harness-server.mjs";
import { createPixelComparator, writeDomainParityReport } from "./pixel-compare.mjs";
import { COMPONENT_DOMAIN } from "./scenarios-components.mjs";
import { MANAGER_DOMAIN } from "./scenarios-manager.mjs";
import { WORKSPACE_DOMAINS } from "./scenarios-workspace.mjs";

const REPO_ROOT = path.resolve(import.meta.dirname, "..", "..");
const DEFAULT_BASELINE_HARNESS = path.join(REPO_ROOT, "temp", "baseline-6072e9be6", "assets", "harness");
const DEFAULT_BASELINE_MANAGER = path.join(REPO_ROOT, "temp", "baseline-6072e9be6", "apps", "elves-management", "dist", "manager");
const PARITY_ROOT = path.join(REPO_ROOT, "temp", "parity");

const ALL_DOMAINS = [...WORKSPACE_DOMAINS, MANAGER_DOMAIN, COMPONENT_DOMAIN];

const DOMAIN_ALIASES = Object.freeze({
  all: ALL_DOMAINS.map(d => d.domain),
  workspace: [...WORKSPACE_DOMAINS.map(d => d.domain), COMPONENT_DOMAIN.domain],
  components: ["ui-components"],
  manager: ["proxy-manager"],
  markdown: ["streaming-markdown", "conversation"],
  diff: ["reader"],
  composer: ["model-popover", "quotes", "context-menus"],
  shell: ["welcome", "mobile-nav", "context-menus"],
  sidebar: ["welcome", "context-menus", "mobile-nav"],
});

function parseArgs(argv) {
  const opts = {
    mode: "baseline",
    domains: "all",
    snapshot: "",
    assetRoot: "",
    managerDist: "",
    outputRoot: PARITY_ROOT,
    continueOnError: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--mode" && argv[i + 1]) opts.mode = argv[++i];
    else if (arg === "--domains" && argv[i + 1]) opts.domains = argv[++i];
    else if (arg === "--snapshot" && argv[i + 1]) opts.snapshot = argv[++i];
    else if (arg === "--asset-root" && argv[i + 1]) opts.assetRoot = argv[++i];
    else if ((arg === "--manager-dist" || arg === "--dist") && argv[i + 1]) opts.managerDist = argv[++i];
    else if (arg === "--output-root" && argv[i + 1]) opts.outputRoot = argv[++i];
    else if (arg === "--continue-on-error") opts.continueOnError = true;
  }
  return opts;
}

function resolveSelectedDomains(domainsArg, mode) {
  if (mode === "manager-baseline" || mode === "manager-compare") {
    return [MANAGER_DOMAIN];
  }
  const tokens = String(domainsArg || "all")
    .split(",")
    .map(s => s.trim())
    .filter(Boolean);
  const wanted = new Set();
  for (const token of tokens) {
    if (Object.hasOwn(DOMAIN_ALIASES, token)) {
      for (const item of DOMAIN_ALIASES[token]) wanted.add(item);
      continue;
    }
    const byNum = ALL_DOMAINS.find(d => String(d.group) === token);
    if (byNum) {
      wanted.add(byNum.domain);
      continue;
    }
    const bySlug = ALL_DOMAINS.find(d => d.domain === token);
    if (bySlug) {
      wanted.add(bySlug.domain);
      continue;
    }
    throw new Error(`未知的 --domains 参数项：${token}`);
  }
  if (mode === "compare") {
    wanted.delete("proxy-manager");
  }
  return ALL_DOMAINS.filter(d => wanted.has(d.domain));
}

function sha256Hex(buffer) {
  return createHash("sha256").update(buffer).digest("hex");
}

function relFromRepo(absPath) {
  return path.relative(REPO_ROOT, absPath).replaceAll("\\", "/");
}

async function readJsonIfExists(filePath, fallback) {
  if (!existsSync(filePath)) return fallback;
  try {
    return JSON.parse(await readFile(filePath, "utf8"));
  } catch {
    return fallback;
  }
}

async function captureDomain({ domainSpec, browser, comparator, mock, managerServer, outputRoot, bucket }) {
  const domainDir = path.join(outputRoot, domainSpec.domain);
  const imageDir = path.join(domainDir, bucket);
  await mkdir(imageDir, { recursive: true });
  const records = [];

  for (const viewport of domainSpec.viewports) {
    for (const theme of domainSpec.themes) {
      const emitShot = async (scenarioId, shot) => {
        const fileName = `${scenarioId}__${viewport.id}__${theme}.png`;
        const filePath = path.join(imageDir, fileName);
        await writeFile(filePath, shot.buffer);
        const health = await comparator.inspectPng(shot.buffer);
        if (health.isBlank) {
          throw new Error(`检测到空白截图（${domainSpec.domain}/${fileName}）：${JSON.stringify(health)}`);
        }
        const entry = {
          id: `${scenarioId}__${viewport.id}__${theme}`,
          group: domainSpec.group,
          domain: domainSpec.domain,
          scenario: scenarioId,
          viewport: viewport.id,
          viewportSize: `${viewport.width}x${viewport.height}`,
          theme,
          fileName,
          filePath: relFromRepo(filePath),
          sizeBytes: shot.buffer.length,
          sha256: sha256Hex(shot.buffer),
          width: health.width,
          height: health.height,
          distinctBuckets: health.distinctBuckets,
          masks: shot.masks || [],
          computedStyles: shot.computedStyles || [],
        };
        records.push(entry);
        process.stdout.write(
          `  [ok] ${domainSpec.domain}/${fileName} (${entry.width}x${entry.height}, ${entry.sizeBytes} B, colors=${entry.distinctBuckets})\n`,
        );
      };

      await domainSpec.capture({
        browser,
        mock,
        managerServer,
        viewport,
        theme,
        emitShot,
      });
    }
  }

  return records;
}

async function updateBaselineManifest(outputRoot, newRecordsByDomain) {
  const manifestPath = path.join(outputRoot, "baseline-manifest.json");
  const existing = await readJsonIfExists(manifestPath, {
    baselineCommit: "6072e9be6",
    generatedAt: "",
    totalScreenshots: 0,
    domains: {},
    screenshots: [],
  });
  const replacedDomains = new Set(Object.keys(newRecordsByDomain));
  const kept = (Array.isArray(existing.screenshots) ? existing.screenshots : []).filter(item => !replacedDomains.has(item.domain));
  const merged = [...kept, ...Object.values(newRecordsByDomain).flat()].sort((a, b) => a.group - b.group || a.fileName.localeCompare(b.fileName));
  const domainsSummary = {};
  for (const spec of ALL_DOMAINS) {
    const list = merged.filter(item => item.domain === spec.domain);
    if (!list.length) continue;
    domainsSummary[spec.domain] = {
      group: spec.group,
      title: spec.title,
      directory: relFromRepo(path.join(outputRoot, spec.domain, "baseline")),
      count: list.length,
      viewports: [...new Set(list.map(i => i.viewport))],
      themes: [...new Set(list.map(i => i.theme))],
    };
  }
  const manifest = {
    baselineCommit: "6072e9be6",
    generatedAt: new Date().toISOString(),
    totalScreenshots: merged.length,
    domains: domainsSummary,
    screenshots: merged.map(({ masks: _m, computedStyles: _s, ...pub }) => pub),
  };
  await mkdir(outputRoot, { recursive: true });
  await writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
  return manifest;
}

async function runCompareForDomain({ domainSpec, candidateRecords, comparator, outputRoot, snapshotPath }) {
  const domainDir = path.join(outputRoot, domainSpec.domain);
  const baselineMetaPath = path.join(domainDir, "baseline-meta.json");
  const baselineMeta = await readJsonIfExists(baselineMetaPath, null);
  if (!baselineMeta || !Array.isArray(baselineMeta.records)) {
    throw new Error(`缺少旧版基线元数据：${relFromRepo(baselineMetaPath)}，请先运行 --mode baseline`);
  }
  const baseById = new Map(baselineMeta.records.map(r => [r.id, r]));
  const cases = [];

  for (const cand of candidateRecords) {
    const base = baseById.get(cand.id);
    if (!base) {
      cases.push({
        id: cand.id,
        scenario: cand.scenario,
        viewport: cand.viewport,
        theme: cand.theme,
        verdict: "error",
        reason: "未在旧版基线中找到对应截图条目",
      });
      continue;
    }
    const baselineAbs = path.join(REPO_ROOT, base.filePath);
    const candidateAbs = path.join(REPO_ROOT, cand.filePath);
    const diffAbs = path.join(domainDir, "diff", cand.fileName);
    const rawMasks = [...(base.masks || []), ...(cand.masks || [])];
    const seenMask = new Set();
    const mergedMasks = rawMasks.filter(m => {
      const k = `${m.x},${m.y},${m.width},${m.height}`;
      if (seenMask.has(k)) return false;
      seenMask.add(k);
      return true;
    });
    const isDiffDomain = cand.scenario.startsWith("reader-changes-");
    const isComponentsDomain = domainSpec.domain === "ui-components";
    const styleProps = isComponentsDomain
      ? ["backgroundColor", "color", "borderColor", "fontSize", "fontWeight", "lineHeight", "borderRadius", "height"]
      : isDiffDomain
        ? ["fontFamily", "fontSize", "lineHeight", "additionBg", "deletionBg"]
        : ["fontFamily", "fontSize", "lineHeight", "paddingTop", "paddingRight", "paddingBottom", "paddingLeft", "backgroundColor"];

    const cmp = await comparator.comparePngFiles({
      baselinePath: baselineAbs,
      candidatePath: candidateAbs,
      diffOutputPath: diffAbs,
      masks: mergedMasks,
      baselineComputedStyles: base.computedStyles || [],
      candidateComputedStyles: cand.computedStyles || [],
      styleProperties: styleProps,
    });
    cases.push({
      id: cand.id,
      scenario: cand.scenario,
      viewport: cand.viewport,
      theme: cand.theme,
      baselinePath: base.filePath,
      candidatePath: cand.filePath,
      diffPath: cmp.diffPath ? relFromRepo(cmp.diffPath) : "",
      width: cmp.width,
      height: cmp.height,
      totalPixels: cmp.totalPixels,
      outsideDiffPixels: cmp.outsideDiffPixels,
      insideMaskDiffPixels: cmp.insideMaskDiffPixels,
      totalDiffPixels: cmp.totalDiffPixels,
      diffRatio: cmp.diffRatio,
      dimensionsMatch: cmp.dimensionsMatch,
      masks: mergedMasks,
      computedStyleCheck: cmp.computedStyleCheck,
      ...(isComponentsDomain
        ? {
            baselineStyleProbes: base.computedStyles || [],
            candidateStyleProbes: cand.computedStyles || [],
          }
        : {}),
      verdict: cmp.verdict,
      reason: cmp.reason,
    });
  }

  const reportPath = path.join(domainDir, "report.json");
  return writeDomainParityReport({
    reportPath,
    domain: domainSpec.domain,
    baselineCommit: "6072e9be6",
    snapshotPath: relFromRepo(path.resolve(snapshotPath)),
    cases,
  });
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const selectedDomains = resolveSelectedDomains(opts.domains, opts.mode);
  if (!selectedDomains.length) {
    throw new Error("未选中任何待执行的对拍域");
  }

  const isCompare = opts.mode === "compare" || opts.mode === "manager-compare";
  if (isCompare && !opts.snapshot) {
    throw new Error(`${opts.mode} 模式必须通过 --snapshot <目录> 指定新版快照路径`);
  }

  const needsWorkspace = selectedDomains.some(d => d.domain !== "proxy-manager");
  const needsManager = selectedDomains.some(d => d.domain === "proxy-manager");

  const workspaceAssetRoot = isCompare ? path.resolve(opts.snapshot) : path.resolve(opts.assetRoot || DEFAULT_BASELINE_HARNESS);
  const managerDistRoot = opts.mode === "manager-compare" ? path.resolve(opts.snapshot) : path.resolve(opts.managerDist || DEFAULT_BASELINE_MANAGER);

  if (needsWorkspace && !existsSync(path.join(workspaceAssetRoot, "index.html"))) {
    throw new Error(`工作区静态资源目录无效（缺少 index.html）：${workspaceAssetRoot}`);
  }
  if (needsManager && !existsSync(path.join(managerDistRoot, "index.html"))) {
    throw new Error(`代理管理器构建目录无效（缺少 index.html）：${managerDistRoot}`);
  }

  const exePath = await findHeadlessBrowserExecutable();
  if (!exePath) {
    throw new Error("未检测到可用无头浏览器（需通过 scripts/harness-browser-launcher.mjs 启动）");
  }

  const browser = await launchHeadlessBrowserProcess({
    executablePath: exePath,
    prefix: "elves-parity-",
    windowSize: "1366,768",
    // 关闭多线程分块与 GPU 合成圆角抗锯齿抖动，保证同版本多次截图严格 0 像素差异。
    extraArgs: ["--force-color-profile=srgb", "--disable-gpu-compositing", "--disable-partial-raster", "--num-raster-threads=1"],
  });
  const comparator = await createPixelComparator(browser);
  const mock = needsWorkspace ? await startMockHarnessServer({ assetRoot: workspaceAssetRoot }) : null;
  const managerServer = needsManager ? await startManagerStaticServer({ assetRoot: managerDistRoot }) : null;

  try {
    process.stdout.write(
      `[parity] mode=${opts.mode} domains=${selectedDomains.map(d => d.domain).join(",")} browser=${path.basename(browser.executablePath)}\n`,
    );
    if (mock) process.stdout.write(`[parity] mockHarness=${mock.baseUrl} assetRoot=${relFromRepo(workspaceAssetRoot)}\n`);
    if (managerServer) process.stdout.write(`[parity] managerServer=${managerServer.baseUrl} distRoot=${relFromRepo(managerDistRoot)}\n`);

    const newBaselineByDomain = {};
    const reports = [];
    const domainErrors = [];

    for (const domainSpec of selectedDomains) {
      process.stdout.write(`\n[parity] >>> 第 ${domainSpec.group} 组 ${domainSpec.domain}（${domainSpec.title}）\n`);
      const bucket = isCompare ? "candidate" : "baseline";
      try {
        const records = await captureDomain({
          domainSpec,
          browser,
          comparator,
          mock,
          managerServer,
          outputRoot: opts.outputRoot,
          bucket,
        });

        if (!isCompare) {
          const metaPath = path.join(opts.outputRoot, domainSpec.domain, "baseline-meta.json");
          await writeFile(
            metaPath,
            `${JSON.stringify({ domain: domainSpec.domain, group: domainSpec.group, generatedAt: new Date().toISOString(), records }, null, 2)}\n`,
            "utf8",
          );
          newBaselineByDomain[domainSpec.domain] = records;
        } else {
          const report = await runCompareForDomain({
            domainSpec,
            candidateRecords: records,
            comparator,
            outputRoot: opts.outputRoot,
            snapshotPath: opts.snapshot,
          });
          reports.push(report);
          process.stdout.write(
            `[parity] report=${relFromRepo(path.join(opts.outputRoot, domainSpec.domain, "report.json"))} summary=${JSON.stringify(report.summary)}\n`,
          );
        }
      } catch (err) {
        if (!opts.continueOnError) throw err;
        domainErrors.push({ group: domainSpec.group, domain: domainSpec.domain, message: String(err?.message || err) });
        process.stderr.write(`[parity] [DOMAIN-ERROR] 第 ${domainSpec.group} 组 ${domainSpec.domain}：${err?.message || err}\n`);
      }
    }

    if (!isCompare) {
      const manifest = await updateBaselineManifest(opts.outputRoot, newBaselineByDomain);
      process.stdout.write(`\n[parity] baseline-manifest.json 已更新，累计 ${manifest.totalScreenshots} 张旧版截图。\n`);
    } else {
      const unresolved = reports.reduce((sum, r) => sum + (r.summary?.unresolvedDiffs || 0), 0);
      process.stdout.write(`\n[parity] compare 完成，共 ${reports.length} 个域，未解决差异数=${unresolved}，失败域=${domainErrors.length}\n`);
      if (domainErrors.length > 0) {
        process.stderr.write(`[parity] 失败域汇总：${JSON.stringify(domainErrors, null, 2)}\n`);
        process.exitCode = 1;
      }
    }
  } finally {
    await managerServer?.close().catch(() => {});
    await mock?.close().catch(() => {});
    await comparator.close().catch(() => {});
    await browser.close().catch(() => {});
  }
}

main().catch(err => {
  process.stderr.write(`[parity] 失败：${err?.stack || err}\n`);
  process.exitCode = 1;
});
