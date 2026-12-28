// E17：页面静止 1 秒内，没有正在播放的无限循环动画，样式重算次数 ≤ 2。
// 本文件导出纯分析函数 evaluateE17IdleMetrics、场景函数 runE17 与单独运行 CLI 入口，由协调者接入 check.mjs。

import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { flushPendingBrowserUserDataDirs } from "../../harness-browser-launcher.mjs";
import { makeCheckResult, sleep } from "../probe.mjs";
import { REPO_ROOT, buildHistory, openWorkspaceApp } from "../replay.mjs";

const THREAD_ID = "th-conv-rich";
const DEFAULT_LIMIT_INFINITE_ANIMATIONS = 0;
const DEFAULT_LIMIT_RECALC_STYLE_COUNT = 2;
const IDLE_SETTLE_MS = 1200;
const PRE_WINDOW_SETTLE_MS = 150;
const IDLE_OBSERVE_MS = 1000;

function readCdpMetric(metricsList, name) {
  if (!Array.isArray(metricsList)) return null;
  const entry = metricsList.find(m => m && m.name === name);
  return typeof entry?.value === "number" && Number.isFinite(entry.value) ? entry.value : null;
}

function summarizeAnimations(list) {
  if (!Array.isArray(list) || list.length === 0) return "无";
  return list
    .slice(0, 6)
    .map(item => `${item.name || "匿名"}@${item.target || "unknown"}${item.pseudoElement || ""}`)
    .join("、");
}

function dedupeInfiniteAnimations(beforeList, afterList) {
  const byKey = new Map();
  for (const item of [...(beforeList || []), ...(afterList || [])]) {
    if (!item) continue;
    const key = `${item.name || ""}|${item.target || ""}|${item.pseudoElement || ""}`;
    if (!byKey.has(key)) byKey.set(key, item);
  }
  return [...byKey.values()];
}

/**
 * 纯分析函数：按 E17 规则校验静止 1 秒内的无限循环动画数与样式重算次数，并先校验前置条件（R1）。
 */
export function evaluateE17IdleMetrics({
  visibleRows = 0,
  hiddenRevalidatingBars = 0,
  hasGetAnimations = false,
  elapsedMs = 0,
  recalcBefore = null,
  recalcAfter = null,
  layoutBefore = null,
  layoutAfter = null,
  infiniteAnimationsBefore = [],
  infiniteAnimationsAfter = [],
  errors = [],
  limits = {},
}) {
  const limAnim =
    typeof limits?.["E17.infiniteAnimations"] === "number" && Number.isFinite(limits["E17.infiniteAnimations"])
      ? limits["E17.infiniteAnimations"]
      : DEFAULT_LIMIT_INFINITE_ANIMATIONS;
  const limRecalc =
    typeof limits?.["E17.recalcStyleCount"] === "number" && Number.isFinite(limits["E17.recalcStyleCount"])
      ? limits["E17.recalcStyleCount"]
      : DEFAULT_LIMIT_RECALC_STYLE_COUNT;

  const reasons = [];
  if (!(visibleRows >= 2)) {
    reasons.push(`主会话正文仅渲染 ${visibleRows} 行（要求 ≥ 2 行）`);
  }
  if (!hasGetAnimations) {
    reasons.push("浏览器不支持 document.getAnimations，无法检测无限循环动画");
  }
  if (!(hiddenRevalidatingBars >= 1)) {
    reasons.push(`页面未挂载隐藏态后台刷新进度条 .elves-revalidating-bar[data-active="false"]（实测 ${hiddenRevalidatingBars} 个）`);
  }
  if (!(elapsedMs >= 950)) {
    reasons.push(`静止观测时长仅 ${Math.round(elapsedMs)}ms（要求 ≥ 950ms）`);
  }
  if (typeof recalcBefore !== "number" || typeof recalcAfter !== "number" || recalcAfter < recalcBefore) {
    reasons.push(`未采集到有效 RecalcStyleCount 指标（before=${String(recalcBefore)}，after=${String(recalcAfter)}）`);
  }

  const infiniteAnimations = dedupeInfiniteAnimations(infiniteAnimationsBefore, infiniteAnimationsAfter);
  const infiniteAnimationCount = infiniteAnimations.length;
  const recalcStyleCount = typeof recalcBefore === "number" && typeof recalcAfter === "number" ? Math.max(0, Math.round(recalcAfter - recalcBefore)) : 9999;
  const layoutCount = typeof layoutBefore === "number" && typeof layoutAfter === "number" ? Math.max(0, Math.round(layoutAfter - layoutBefore)) : null;

  const passed = infiniteAnimationCount <= limAnim && recalcStyleCount <= limRecalc;
  const details = infiniteAnimations.map(
    item => `无限动画 ${item.name || "匿名"}（目标 ${item.target || "unknown"}${item.pseudoElement || ""}，opacity=${item.opacity ?? "?"}）`,
  );

  return makeCheckResult({
    id: "E17",
    target: "idle-1s",
    device: "电脑",
    passed,
    errors,
    unmeasuredReasons: reasons,
    preconditions: {
      visibleRows,
      hiddenRevalidatingBars,
      hasGetAnimations,
      elapsedMs: Math.round(elapsedMs),
      recalcBefore,
      recalcAfter,
    },
    value: {
      infiniteAnimations: infiniteAnimationCount,
      recalcStyleCount,
      layoutCount,
      animations: infiniteAnimations,
    },
    limit: {
      infiniteAnimations: limAnim,
      recalcStyleCount: limRecalc,
    },
    summary: `静止 1 秒内无限循环动画 ${infiniteAnimationCount} 个（上限 ${limAnim}，${summarizeAnimations(infiniteAnimations)}），样式重算 ${recalcStyleCount} 次（上限 ${limRecalc}）`,
    details,
    rerunCmd: "npm run experience:check -- --only E17",
  });
}

const SAMPLE_INFINITE_ANIMATIONS_EXPR = `(() => {
  if (typeof document.getAnimations !== "function") {
    return { hasGetAnimations: false, animations: [] };
  }
  const animations = [];
  for (const anim of document.getAnimations({ subtree: true })) {
    if (anim.playState !== "running") continue;
    const timing = anim.effect?.getComputedTiming?.();
    if (!timing || timing.iterations !== Infinity) continue;
    const targetEl = anim.effect?.target;
    const tag = targetEl?.tagName ? targetEl.tagName.toLowerCase() : "";
    const cls = typeof targetEl?.className === "string" ? targetEl.className.trim().split(/\\s+/).filter(Boolean).slice(0, 3).join(".") : "";
    const id = targetEl?.id ? "#" + targetEl.id : "";
    const st = targetEl && targetEl.nodeType === 1 ? getComputedStyle(targetEl) : null;
    animations.push({
      name: typeof anim.animationName === "string" ? anim.animationName : "",
      target: (tag || "node") + id + (cls ? "." + cls : ""),
      pseudoElement: anim.effect?.pseudoElement || "",
      opacity: st ? st.opacity : null,
      display: st ? st.display : null,
      visibility: st ? st.visibility : null,
    });
  }
  return { hasGetAnimations: true, animations };
})()`;

export async function measureE17InApp(cdp, limits) {
  // 等待首开渲染、入场动画、字体加载及异步微任务全部收敛至稳态静止
  await sleep(IDLE_SETTLE_MS);

  const envSnapshot = await cdp.eval(`(() => {
    const s = window.__ux?.scroller?.();
    const visibleRows = s ? [...s.querySelectorAll('[data-index], .message[data-item-id]')].filter(window.__ux.visible).length : 0;
    const hiddenRevalidatingBars = document.querySelectorAll('.elves-revalidating-bar[data-active="false"]').length;
    const animSample = ${SAMPLE_INFINITE_ANIMATIONS_EXPR};
    return {
      visibleRows,
      hiddenRevalidatingBars,
      hasGetAnimations: animSample.hasGetAnimations,
      animationsBefore: animSample.animations,
    };
  })()`);

  // 预采样之后再短等片刻，避免预采样自身引起额外样式重算进入 1 秒静止观测窗口
  await sleep(PRE_WINDOW_SETTLE_MS);

  const beforeMetricsRes = await cdp.send("Performance.getMetrics");
  const t0 = Date.now();
  await sleep(IDLE_OBSERVE_MS);
  const afterMetricsRes = await cdp.send("Performance.getMetrics");
  const elapsedMs = Date.now() - t0;

  // 先读完 CDP Performance.getMetrics 再读动画列表与报错，防止 getAnimations 自身触发布局/样式重算污染计数值
  const afterAnimSample = await cdp.eval(SAMPLE_INFINITE_ANIMATIONS_EXPR);
  const errors = await cdp.eval("window.__ux.errors");

  return evaluateE17IdleMetrics({
    visibleRows: envSnapshot.visibleRows,
    hiddenRevalidatingBars: envSnapshot.hiddenRevalidatingBars,
    hasGetAnimations: Boolean(envSnapshot.hasGetAnimations && afterAnimSample.hasGetAnimations),
    elapsedMs,
    recalcBefore: readCdpMetric(beforeMetricsRes?.metrics, "RecalcStyleCount"),
    recalcAfter: readCdpMetric(afterMetricsRes?.metrics, "RecalcStyleCount"),
    layoutBefore: readCdpMetric(beforeMetricsRes?.metrics, "LayoutCount"),
    layoutAfter: readCdpMetric(afterMetricsRes?.metrics, "LayoutCount"),
    infiniteAnimationsBefore: envSnapshot.animationsBefore,
    infiniteAnimationsAfter: afterAnimSample.animations,
    errors,
    limits,
  });
}

export async function runE17({ assetRoot, limits }) {
  const app = await openWorkspaceApp({
    assetRoot,
    history: { [THREAD_ID]: buildHistory(24) },
    startThread: THREAD_ID,
    width: 1440,
    height: 1000,
    // 将模拟后端里所有侧栏会话统一置为静止空闲态，排除默认运行中会话的合法星轨 Spinner，聚焦检测页面静止 1 秒内不应存在的无限动画与样式重算
    patchState: base => ({
      threads: Object.fromEntries(
        Object.entries(base.threads || {}).map(([id, t]) => [
          id,
          { ...t, status: { type: "idle" }, active: false, running: false, busy: false, pendingRequests: [], backgroundTasks: [] },
        ]),
      ),
      approvalMode: "none",
    }),
  });

  try {
    return [await measureE17InApp(app.cdp, limits)];
  } finally {
    await app.close();
  }
}

async function runCli() {
  const argv = process.argv.slice(2);
  const assetsIdx = argv.indexOf("--assets");
  const assetRoot = assetsIdx >= 0 && argv[assetsIdx + 1] ? path.resolve(argv[assetsIdx + 1]) : path.join(REPO_ROOT, "assets", "harness");
  if (!fs.existsSync(path.join(assetRoot, "app", "workspace-islands.js"))) {
    console.error(`[环境错误] 找不到工作区构建产物：${path.join(assetRoot, "app", "workspace-islands.js")}`);
    process.exit(2);
  }
  const limitsPath = path.join(REPO_ROOT, "scripts", "experience", "limits.json");
  let limits = {};
  try {
    limits = JSON.parse(fs.readFileSync(limitsPath, "utf8")).limits || {};
  } catch {}
  try {
    const [result] = await runE17({ assetRoot, limits });
    const statusText = result.status === "passed" ? "通过" : result.status === "unmeasured" ? "没测到" : "不通过";
    console.log(`${result.id.padEnd(6)} ${result.target.padEnd(24)} ${result.device.padEnd(4)} ${statusText}  ${result.summary}`);
    for (const d of result.details || []) {
      console.log(`      详情：${d}`);
    }
    process.exitCode = result.status === "passed" ? 0 : result.status === "unmeasured" ? 2 : 1;
  } finally {
    await flushPendingBrowserUserDataDirs({ waitRetry: true });
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  runCli().catch(async err => {
    console.error(err?.stack || err);
    await flushPendingBrowserUserDataDirs({ waitRetry: true });
    process.exit(err?.isEnvError ? 2 : 1);
  });
}
