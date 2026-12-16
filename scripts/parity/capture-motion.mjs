#!/usr/bin/env node
/**
 * Elves UI 动效对拍采集器：
 * 在旧版基线（6072e9be6）与当前新版产物上执行相同的交互场景，
 * 利用 `window.__MOTION__` 暂停并逐帧采样 `document.getAnimations()`，
 * 产出 `temp/motion/<scenario-id>/{baseline,candidate}/frame-<n>.png` 与 `temp/motion/report.json`。
 */

import { existsSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { openIsolatedCdpPage } from "../harness-browser-cdp.mjs";
import { findHeadlessBrowserExecutable, launchHeadlessBrowserProcess } from "../harness-browser-launcher.mjs";
import { startMockHarnessServer } from "./mock-harness-server.mjs";
import { MOTION_VIEWPORTS, captureViewportPng, runMotionWorkspacePage, sleep } from "./motion-page.mjs";
import { MOTION_DOMAIN_LABELS, MOTION_INVENTORY, MOTION_SCENARIOS } from "./motion-scenarios.mjs";
import { createPixelComparator } from "./pixel-compare.mjs";

const REPO_ROOT = path.resolve(import.meta.dirname, "..", "..");
const DEFAULT_BASELINE = path.join(REPO_ROOT, "temp", "baseline-6072e9be6", "assets", "harness");
const DEFAULT_CANDIDATE = path.join(REPO_ROOT, "assets", "harness");
const MOTION_OUT_DIR = path.join(REPO_ROOT, "temp", "motion");

function parseArgs(argv) {
  const opts = {
    baseline: DEFAULT_BASELINE,
    candidate: DEFAULT_CANDIDATE,
    scenarios: "all",
    frames: 7,
    theme: "light",
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--baseline") opts.baseline = path.resolve(REPO_ROOT, argv[++i] || "");
    else if (arg === "--candidate") opts.candidate = path.resolve(REPO_ROOT, argv[++i] || "");
    else if (arg === "--scenarios") opts.scenarios = argv[++i] || "all";
    else if (arg === "--frames") opts.frames = Math.max(3, Math.min(11, Number(argv[++i]) || 7));
    else if (arg === "--theme") opts.theme = argv[++i] || "light";
  }
  return opts;
}

function selectScenarios(spec) {
  if (!spec || spec === "all") return MOTION_SCENARIOS;
  const wanted = new Set(
    spec
      .split(",")
      .map(s => s.trim())
      .filter(Boolean),
  );
  return MOTION_SCENARIOS.filter(s => wanted.has(s.id) || wanted.has(s.domain));
}

function pickPrimaryAnimations(animations) {
  const scoped = animations.filter(a => a.inScope);
  const pool = scoped.length > 0 ? scoped : animations;
  return pool.filter(a => a.duration > 0);
}

function computeSampleDurationMs(animations, scenario) {
  const primary = pickPrimaryAnimations(animations);
  const finite = primary.filter(a => a.iterations !== "infinite");
  if (finite.length > 0) {
    const maxEnd = Math.max(...finite.map(a => (Number(a.delay) || 0) + (Number(a.duration) || 0)));
    return Math.max(100, Math.min(1800, Math.round(maxEnd)));
  }
  if (primary.length > 0) {
    const longest = Math.max(...primary.map(a => Number(a.duration) || 0));
    return Math.max(200, Math.min(scenario.infiniteSampleMs || 1800, Math.round(longest)));
  }
  return scenario.infiniteSampleMs || 220;
}

function buildSampleTimes(durationMs, frameCount) {
  const times = [];
  for (let i = 0; i < frameCount; i += 1) {
    const ratio = frameCount <= 1 ? 0 : i / (frameCount - 1);
    times.push(Math.round(durationMs * ratio));
  }
  return times;
}

function unionCropRect(rectA, rectB, viewport) {
  const list = [rectA, rectB].filter(r => r && r.width > 0 && r.height > 0);
  if (list.length === 0) return null;
  const minX = Math.max(0, Math.floor(Math.min(...list.map(r => r.x))));
  const minY = Math.max(0, Math.floor(Math.min(...list.map(r => r.y))));
  const maxX = Math.min(viewport.width, Math.ceil(Math.max(...list.map(r => r.x + r.width))));
  const maxY = Math.min(viewport.height, Math.ceil(Math.max(...list.map(r => r.y + r.height))));
  if (maxX - minX < 32 || maxY - minY < 32) return null;
  return { x: minX, y: minY, width: maxX - minX, height: maxY - minY };
}

async function createPngCropper(browserProcess) {
  const session = await openIsolatedCdpPage(browserProcess, { width: 128, height: 128 });
  const { cdp } = session;
  const html = `<!doctype html><html><body><script>
    window.__CROP_PNG__ = async (dataUrl, rect) => {
      const img = await new Promise((resolve, reject) => {
        const el = new Image();
        el.onload = () => resolve(el);
        el.onerror = () => reject(new Error("crop decode failed"));
        el.src = dataUrl;
      });
      const c = document.createElement("canvas");
      c.width = rect.width;
      c.height = rect.height;
      c.getContext("2d").drawImage(img, rect.x, rect.y, rect.width, rect.height, 0, 0, rect.width, rect.height);
      return c.toDataURL("image/png");
    };
  </script></body></html>`;
  await cdp.navigateAndWaitLoad(`data:text/html;charset=utf-8,${encodeURIComponent(html)}`);
  return {
    async crop(pngBuffer, rect) {
      if (!rect) return pngBuffer;
      const dataUrl = `data:image/png;base64,${pngBuffer.toString("base64")}`;
      const croppedUrl = await cdp.eval(`window.__CROP_PNG__(${JSON.stringify(dataUrl)}, ${JSON.stringify(rect)})`);
      const prefix = "data:image/png;base64,";
      return Buffer.from(croppedUrl.startsWith(prefix) ? croppedUrl.slice(prefix.length) : croppedUrl, "base64");
    },
    async close() {
      await session.close();
    },
  };
}

async function captureOneSide({ browser, mock, scenario, viewport, theme, frameCount, forcedDurationMs = null }) {
  return runMotionWorkspacePage(
    {
      browser,
      mock,
      viewport,
      theme,
      startHash: scenario.startHash || "#thread=th-conv-rich",
    },
    async cdp => {
      await scenario.setup(cdp);
      await cdp.eval(
        `window.__MOTION__.arm(${JSON.stringify({
          scope: scenario.scope || [],
          holdTimers: true,
          minDelay: 40,
          includeExisting: Boolean(scenario.includeExisting),
        })})`,
      );
      await scenario.triggerAction(cdp);

      // 等待至少 120ms（最多 320ms），确保双 rAF 推栏过渡（如阅读器收起）与所有交互动画均已启动
      const deadline = Date.now() + 320;
      while (Date.now() < deadline) {
        const status = await cdp.eval(`window.__MOTION__.scan()`);
        if (status.inScope > 0 && status.sinceFirstMs >= 120) break;
        await sleep(20);
      }

      const animations = await cdp.eval(`window.__MOTION__.collect()`);
      const durationMs = forcedDurationMs ?? computeSampleDurationMs(animations, scenario);
      const times = buildSampleTimes(durationMs, frameCount);
      const primary = pickPrimaryAnimations(animations);

      const boundsList = [];
      const rawFrames = [];
      for (const t of times) {
        await cdp.eval(`window.__MOTION__.seek(${t})`);
        const rect = scenario.fullViewport
          ? null
          : await cdp.eval(`window.__MOTION__.bounds(${JSON.stringify({ selectors: scenario.scope || [], pad: scenario.pad ?? 20, onlyInScope: true })})`);
        if (rect) boundsList.push(rect);
        rawFrames.push({ timeMs: t, png: await captureViewportPng(cdp) });
      }

      await cdp.eval(`window.__MOTION__.release()`).catch(() => {});

      const bounds = boundsList.reduce((acc, r) => unionCropRect(acc, r, viewport), null);
      return {
        durationMs,
        times,
        animations: primary.length > 0 ? primary : animations,
        allAnimationsCount: animations.length,
        bounds,
        rawFrames,
      };
    },
  );
}

function resolveEffectiveEasing(anim) {
  if (anim.kind === "animation" && Array.isArray(anim.keyframes) && anim.keyframes.length > 0) {
    const kfEasing = anim.keyframes[0]?.easing;
    if (kfEasing && kfEasing !== "linear") return String(kfEasing);
  }
  return String(anim.easing || "linear");
}

function summarizeTiming(animations) {
  const finite = animations.filter(a => a.iterations !== "infinite" && a.duration > 0);
  const list = finite.length > 0 ? finite : animations.filter(a => a.duration > 0);
  if (list.length === 0) return { count: 0, maxDurationMs: 0, names: [], easings: [] };
  const maxDurationMs = Math.round(Math.max(...list.map(a => Number(a.duration) || 0)));
  // 主动画集合：取最接近最长时长的核心动画（过滤辅助按钮 150ms hover 过渡）
  const primaryList = list.filter(a => Math.abs((Number(a.duration) || 0) - maxDurationMs) <= 20);
  return {
    count: list.length,
    maxDurationMs,
    names: [...new Set(primaryList.map(a => a.name).filter(Boolean))],
    easings: [...new Set(primaryList.map(resolveEffectiveEasing).filter(Boolean))],
  };
}

function evaluateVerdict(baseRes, candRes, frameDiffs) {
  const baseSummary = summarizeTiming(baseRes.animations);
  const candSummary = summarizeTiming(candRes.animations);
  const maxDiff = frameDiffs.length > 0 ? Math.max(...frameDiffs) : 0;

  if (baseSummary.count === 0 && candSummary.count === 0) {
    return { verdict: "旧版无", reason: "两侧均未检测到运行中动画" };
  }
  if (baseSummary.count > 0 && candSummary.count === 0) {
    return { verdict: "新版缺失", reason: `旧版检测到 ${baseSummary.count} 条动画，新版为 0 条` };
  }
  if (baseSummary.count === 0 && candSummary.count > 0) {
    return { verdict: "旧版无", reason: `新版检测到 ${candSummary.count} 条动画（最长 ${candSummary.maxDurationMs}ms）` };
  }

  const durationDelta = Math.abs(baseSummary.maxDurationMs - candSummary.maxDurationMs);
  const durationMatch = durationDelta <= 10;
  const sameEasing = baseSummary.easings.some(e => candSummary.easings.includes(e));

  if (durationMatch && sameEasing && maxDiff < 0.03) {
    return { verdict: "一致", reason: `主时长一致（${candSummary.maxDurationMs}ms），缓动匹配，帧最大像素差 ${(maxDiff * 100).toFixed(2)}%` };
  }
  if (durationMatch && sameEasing) {
    return {
      verdict: "实现不同效果一致",
      reason: `主时长（旧 ${baseSummary.maxDurationMs}ms / 新 ${candSummary.maxDurationMs}ms）与缓动一致；帧像素差 ${(maxDiff * 100).toFixed(2)}%（含静态 UI 布局/文字差异）`,
    };
  }
  return {
    verdict: "参数不同",
    reason: `旧版主时长 ${baseSummary.maxDurationMs}ms（${baseSummary.easings.join(", ")}） vs 新版 ${candSummary.maxDurationMs}ms（${candSummary.easings.join(", ")}）`,
  };
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (!existsSync(opts.baseline)) throw new Error(`旧版基线目录不存在：${opts.baseline}`);
  if (!existsSync(opts.candidate)) throw new Error(`新版产物目录不存在：${opts.candidate}`);

  const scenarios = selectScenarios(opts.scenarios);
  if (scenarios.length === 0) throw new Error(`未匹配到任何场景：${opts.scenarios}`);

  const executable = findHeadlessBrowserExecutable();
  if (!executable) throw new Error("未找到可用的 Chromium / Edge 无头浏览器");

  const [baseMock, candMock] = await Promise.all([startMockHarnessServer({ assetRoot: opts.baseline }), startMockHarnessServer({ assetRoot: opts.candidate })]);
  const browser = await launchHeadlessBrowserProcess(executable);
  const comparator = await createPixelComparator(browser);
  const cropper = await createPngCropper(browser);

  const results = [];
  try {
    for (const scenario of scenarios) {
      const viewport = MOTION_VIEWPORTS[scenario.viewport] || MOTION_VIEWPORTS.pc;
      process.stdout.write(`[motion] 采集 ${scenario.id} (${viewport.id}) ... `);
      try {
        const baseRes = await captureOneSide({
          browser,
          mock: baseMock,
          scenario,
          viewport,
          theme: opts.theme,
          frameCount: opts.frames,
        });
        const candRes = await captureOneSide({
          browser,
          mock: candMock,
          scenario,
          viewport,
          theme: opts.theme,
          frameCount: opts.frames,
          forcedDurationMs: baseRes.durationMs,
        });

        const cropRect = scenario.fullViewport ? null : unionCropRect(baseRes.bounds, candRes.bounds, viewport);
        const outBaseDir = path.join(MOTION_OUT_DIR, scenario.id, "baseline");
        const outCandDir = path.join(MOTION_OUT_DIR, scenario.id, "candidate");
        await Promise.all([mkdir(outBaseDir, { recursive: true }), mkdir(outCandDir, { recursive: true })]);

        const frames = [];
        const frameDiffs = [];
        for (let i = 0; i < opts.frames; i += 1) {
          const basePng = await cropper.crop(baseRes.rawFrames[i].png, cropRect);
          const candPng = await cropper.crop(candRes.rawFrames[i].png, cropRect);
          const baseFile = path.join(outBaseDir, `frame-${i}.png`);
          const candFile = path.join(outCandDir, `frame-${i}.png`);
          await Promise.all([writeFile(baseFile, basePng), writeFile(candFile, candPng)]);

          const cmp = await comparator.comparePngFiles({ baselinePath: baseFile, candidatePath: candFile });
          frameDiffs.push(cmp.diffRatio);
          frames.push({
            index: i,
            timeMs: baseRes.times[i],
            baselineRel: `motion/${scenario.id}/baseline/frame-${i}.png`,
            candidateRel: `motion/${scenario.id}/candidate/frame-${i}.png`,
            diffRatio: cmp.diffRatio,
            totalDiffPixels: cmp.totalDiffPixels,
          });
        }

        const evaluation = evaluateVerdict(baseRes, candRes, frameDiffs);
        const maxDiffRatio = frameDiffs.length > 0 ? Math.max(...frameDiffs) : 0;
        console.log(
          `${evaluation.verdict} (旧 ${baseRes.animations.length} / 新 ${candRes.animations.length} 条, 帧最大差 ${(maxDiffRatio * 100).toFixed(2)}%)`,
        );
        results.push({
          id: scenario.id,
          domain: scenario.domain,
          domainLabel: MOTION_DOMAIN_LABELS[scenario.domain] || scenario.domain,
          label: scenario.label,
          trigger: scenario.trigger,
          viewport: viewport.id,
          viewportLabel: viewport.label,
          durationMs: baseRes.durationMs,
          cropRect,
          verdict: evaluation.verdict,
          reason: evaluation.reason,
          maxDiffRatio,
          baseline: {
            durationMs: baseRes.durationMs,
            animations: baseRes.animations,
          },
          candidate: {
            durationMs: candRes.durationMs,
            animations: candRes.animations,
          },
          frames,
        });
      } catch (err) {
        console.log(`采集失败: ${err?.message || err}`);
        results.push({
          id: scenario.id,
          domain: scenario.domain,
          domainLabel: MOTION_DOMAIN_LABELS[scenario.domain] || scenario.domain,
          label: scenario.label,
          trigger: scenario.trigger,
          viewport: viewport.id,
          viewportLabel: viewport.label,
          durationMs: 0,
          verdict: "采集失败",
          reason: String(err?.message || err),
          maxDiffRatio: 1,
          baseline: { durationMs: 0, animations: [] },
          candidate: { durationMs: 0, animations: [] },
          frames: [],
        });
      }
    }
  } finally {
    await cropper.close().catch(() => {});
    await comparator.close().catch(() => {});
    await browser.close().catch(() => {});
    await Promise.all([baseMock.close().catch(() => {}), candMock.close().catch(() => {})]);
  }

  const verdictCounts = {};
  for (const row of results) {
    verdictCounts[row.verdict] = (verdictCounts[row.verdict] || 0) + 1;
  }
  const report = {
    generatedAt: new Date().toISOString(),
    baselineDir: path.relative(REPO_ROOT, opts.baseline).replace(/\\/g, "/"),
    candidateDir: path.relative(REPO_ROOT, opts.candidate).replace(/\\/g, "/"),
    theme: opts.theme,
    frameCount: opts.frames,
    summary: {
      totalScenarios: results.length,
      verdictCounts,
      inventoryTotal: MOTION_INVENTORY.length,
    },
    scenarios: results,
    inventory: MOTION_INVENTORY,
  };
  await mkdir(MOTION_OUT_DIR, { recursive: true });
  const reportPath = path.join(MOTION_OUT_DIR, "report.json");
  await writeFile(reportPath, `${JSON.stringify(report, null, 2)}\n`, "utf8");
  console.log(`\n报告已写入：${path.relative(REPO_ROOT, reportPath)}`);
  console.log(`结论统计：${JSON.stringify(verdictCounts)}`);
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
