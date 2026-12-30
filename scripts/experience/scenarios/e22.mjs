// E22（阶段 3.5 / OPT-042）：输入区同构叠层与移动端滚动收放防退化检查。
// 量法、判断条件和容差对齐 OPT-042 实测脚本 checks.mjs 同名项：
// - A2：手机竖屏主会话连续上滑收起输入框不回弹、反向慢滑满足 2:1 比例；
// - A4：手机竖屏停在底部不碰屏幕，播放 AGY 真实录制（agy-plain.json.gz）期间输入框高度不变、末行间距稳定且保持跟底；
// - A8：电脑宽屏、电脑拉窄到 700px、侧边会话，滚动正文时输入框高度不变且为叠层锁定态；
// - A11：手机和电脑（含安全区 34/0/20px 变化），正文底边始终在输入卡片底边上方 24px 且末行间距稳定。

import path from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { waitForPageCondition } from "../../harness-browser-cdp.mjs";
import { flushPendingBrowserUserDataDirs } from "../../harness-browser-launcher.mjs";
import { expectedVisibleMarkdownChars, makeCheckResult, round1, sleep } from "../probe.mjs";
import {
  DEFAULT_FIXTURES_DIR,
  REPO_ROOT,
  buildHistory,
  clickElement,
  loadRecording,
  openWorkspaceApp,
  patchThreadBackend,
  playPreparedRecording,
  prepareRecording,
  resolveFixturePath,
  switchThreadInApp,
} from "../replay.mjs";
import { buildDividerHistory, measureE14InApp } from "./e14.mjs";
import { measureE18ComposerInApp } from "./e18.mjs";

const MAIN_THREAD_ID = "th-conv-rich";
const NARROW_THREAD_ID = "th-tools";
const SIDE_THREAD_ID = "th-e22-side";
const MOBILE_SIDE_THREAD_ID = "th-e22-mobile-side";
const MOBILE_E18_THREAD_ID = "th-e22-mobile-e18";
const MOBILE_E14_THREAD_ID = "th-e22-mobile-e14";
const CUTLINE_TARGET_PX = 24;
const SAFE_AREA_STEPS = ["34px", "0px", "20px"];
const A8_WHEEL_STEPS = [-120, -120, -120, 120];

export const E22_DEFAULT_LIMITS = Object.freeze({
  "E22.a2ReboundPx": 0,
  "E22.a2CollapsedHeightPx": 0,
  "E22.a2RatioErrorPx": 1,
  "E22.a4InputHeightDriftPx": 0,
  "E22.a4GapDriftPx": 1.5,
  "E22.a4MaxOverlapPx": 0,
  "E22.a8InputHeightDriftPx": 0,
  "E22.a11CutlineDiffPx": 0,
  "E22.a11GapDriftPx": 1.5,
  "E22.a11MaxOverlapPx": 0,
});

const RERUN_CMD = "npm run experience:check -- --only E22";

function resolveLimit(limits, key) {
  const value = limits?.[key];
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

async function readPaneMetrics(cdp, paneKind = "main") {
  return cdp.eval(`(() => {
    const panes = [...document.querySelectorAll('.conversation-pane[data-pane-kind=${JSON.stringify(paneKind)}]')];
    const pane = panes.find(el => window.__ux.visible(el)) ?? null;
    if (!pane) return null;
    const scroller =
      pane.querySelector('[data-keepalive-active="true"] [role="log"]') ??
      pane.querySelector('[role="log"]');
    const form = pane.querySelector("form.composer");
    const input = pane.querySelector(".composer-input");
    const dockArea = pane.querySelector('[data-role="composer-area"]');
    if (!scroller || !window.__ux.visible(scroller)) return { paneFound: true, ready: false };
    const sRect = scroller.getBoundingClientRect();
    const rows = [...scroller.querySelectorAll("[data-index]")]
      .filter(el => window.__ux.visible(el, scroller))
      .sort((a, b) => Number(a.dataset.index) - Number(b.dataset.index));
    const lastRow = rows.at(-1) ?? null;
    const fRect = form && window.__ux.visible(form) ? form.getBoundingClientRect() : null;
    const iRect = input ? input.getBoundingClientRect() : null;
    const aRect = dockArea && window.__ux.visible(dockArea) ? dockArea.getBoundingClientRect() : null;
    const engine = scroller.closest('[data-engine="virtual-transcript"]');
    return {
      paneFound: true,
      ready: Boolean(fRect && iRect && aRect && lastRow),
      rowCount: rows.length,
      innerWidth: window.innerWidth,
      inputHeight: iRect ? Math.round(iRect.height * 10) / 10 : null,
      cutlinePx: fRect ? Math.round(fRect.bottom - sRect.bottom) : null,
      gapPx: aRect && lastRow ? Math.round((aRect.top - lastRow.getBoundingClientRect().bottom) * 10) / 10 : null,
      distFromBottom: Math.round(scroller.scrollHeight - scroller.clientHeight - scroller.scrollTop),
      scrollTop: Math.round(scroller.scrollTop),
      scrollHeight: Math.round(scroller.scrollHeight),
      autoFollow: engine?.getAttribute("data-auto-follow") === "true",
      dockOverlay: pane.dataset.dockOverlay === "true",
      scrollCollapse: pane.dataset.scrollCollapse ?? "",
      composerFocused: Boolean(form && document.activeElement && form.contains(document.activeElement)),
      hasBlockingPopup: Boolean(
        [...document.querySelectorAll('.composer-popover, .elves-menu-popup, [role="menu"], .ui-popup, dialog[open], .workspace.sidebar-open')].some(
          el => window.__ux.visible(el),
        ),
      ),
      safeAreaBottom: document.documentElement.style.getPropertyValue("--safe-area-bottom").trim(),
      wheelPoint: (() => {
        const top = Math.max(4, sRect.top + 16);
        const bottom = Math.max(top + 8, Math.min(sRect.bottom, aRect ? aRect.top : sRect.bottom) - 16);
        const blocked = '.composer-popover, .elves-menu-popup, [role="menu"], .ui-popup, pre, .turn-plan, .tool-body, .tool-output, form.composer, .user-msg-nav';
        const xs = [sRect.right - 22, sRect.left + sRect.width / 2, sRect.left + 12].filter(x => x > sRect.left + 2 && x < sRect.right - 2);
        for (let k = 0; k < 5; k += 1) {
          const y = top + ((bottom - top) * (k + 0.5)) / 5;
          for (const x of xs) {
            const hit = document.elementFromPoint(x, y);
            if (hit && (hit === scroller || scroller.contains(hit)) && !hit.closest(blocked)) return { x, y };
          }
        }
        return { x: sRect.left + sRect.width / 2, y: (top + bottom) / 2 };
      })(),
    };
  })()`);
}

async function readErrors(cdp) {
  return cdp.eval("Array.isArray(window.__ux?.errors) ? [...window.__ux.errors] : []");
}

async function dispatchTouchDrag(cdp, fromY, stepY, count, { x = 195, gapMs = 14, release = true } = {}) {
  await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x, y: fromY }] });
  for (let k = 1; k <= count; k += 1) {
    await cdp.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [{ x, y: fromY + k * stepY }] });
    await sleep(gapMs);
  }
  if (release) {
    await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
  }
}

/** A11：手机和电脑安全区 34/0/20px 变化，正文底边始终在输入卡片底边上方 24px 且末行间距稳定、零遮挡。 */
async function measureA11Cutline({ cdp, device, limits }) {
  const limCutDiff = resolveLimit(limits, "E22.a11CutlineDiffPx");
  const limGapDrift = resolveLimit(limits, "E22.a11GapDriftPx");
  const limOverlap = resolveLimit(limits, "E22.a11MaxOverlapPx");
  const reasons = [];
  if (limCutDiff === null || limGapDrift === null || limOverlap === null) {
    reasons.push("缺少有效的上限配置 E22.a11CutlineDiffPx / E22.a11GapDriftPx / E22.a11MaxOverlapPx");
  }

  const samples = [];
  try {
    for (const safeArea of SAFE_AREA_STEPS) {
      await cdp.eval(`document.documentElement.style.setProperty("--safe-area-bottom", ${JSON.stringify(safeArea)}); 1`);
      await sleep(300);
      const snap = await readPaneMetrics(cdp, "main");
      samples.push({ safeArea, snap });
    }
  } finally {
    await cdp.eval(`document.documentElement.style.removeProperty("--safe-area-bottom"); 1`);
    await sleep(160);
  }

  const readySamples = samples.filter(entry => entry.snap?.ready && entry.snap.safeAreaBottom === entry.safeArea);
  if (readySamples.length !== SAFE_AREA_STEPS.length) {
    reasons.push(`仅完成 ${readySamples.length}/${SAFE_AREA_STEPS.length} 组安全区测量（正文或输入卡片不可见，或安全区未生效）`);
  }

  const baseGap = readySamples[0]?.snap.gapPx ?? null;
  const maxCutDiffPx = readySamples.length ? Math.max(...readySamples.map(entry => Math.abs(entry.snap.cutlinePx - CUTLINE_TARGET_PX))) : 999;
  const maxGapDriftPx = readySamples.length && baseGap !== null ? round1(Math.max(...readySamples.map(entry => Math.abs(entry.snap.gapPx - baseGap)))) : 999;
  // 验收加固（Neon #2）：拦截叠层留白同步失效导致末行被输入区遮挡（gapPx < 0）的假通过。
  const maxOverlapPx = readySamples.length ? round1(Math.max(0, ...readySamples.map(entry => Math.max(0, -entry.snap.gapPx)))) : 999;
  const allOverlay = readySamples.length === SAFE_AREA_STEPS.length && readySamples.every(entry => entry.snap.dockOverlay);
  const allAutoFollow = readySamples.length === SAFE_AREA_STEPS.length && readySamples.every(entry => entry.snap.autoFollow);

  const errors = await readErrors(cdp);
  const passed =
    allOverlay &&
    allAutoFollow &&
    limCutDiff !== null &&
    limGapDrift !== null &&
    limOverlap !== null &&
    maxCutDiffPx <= limCutDiff &&
    maxGapDriftPx <= limGapDrift &&
    maxOverlapPx <= limOverlap;
  const cutList = readySamples.map(entry => `${entry.safeArea}:${entry.snap.cutlinePx}px`).join(" / ");
  return makeCheckResult({
    id: "E22",
    target: "A11-cutline",
    device,
    passed,
    errors,
    unmeasuredReasons: reasons,
    preconditions: {
      measuredSteps: readySamples.length,
      expectedSteps: SAFE_AREA_STEPS.length,
      baseGapPx: baseGap,
    },
    value: {
      allOverlay,
      allAutoFollow,
      maxCutDiffPx,
      maxGapDriftPx,
      maxOverlapPx,
      samples: readySamples.map(entry => ({
        safeArea: entry.safeArea,
        cutlinePx: entry.snap.cutlinePx,
        gapPx: entry.snap.gapPx,
        autoFollow: entry.snap.autoFollow,
        dockOverlay: entry.snap.dockOverlay,
      })),
    },
    limit: { cutlineTargetPx: CUTLINE_TARGET_PX, cutlineDiffPx: limCutDiff, gapDriftPx: limGapDrift, maxOverlapPx: limOverlap },
    summary: `裁切线 ${cutList || "无"}（目标 ${CUTLINE_TARGET_PX}px，最大偏差 ${maxCutDiffPx}px，上限 ${limCutDiff}px），间距变化 ${maxGapDriftPx}px（上限 ${limGapDrift}px），末行遮挡 ${maxOverlapPx}px（上限 ${limOverlap}px），叠层=${allOverlay}，跟底=${allAutoFollow}`,
    rerunCmd: RERUN_CMD,
  });
}

/**
 * 启动 A4（手机 AGY 流式输出期输入框不收起、末行间距稳定）前置检查与逐帧监听。
 * S35-2：开测前先 blur 并硬核对 dockOverlay===true && scrollCollapse==="enabled" && !composerFocused && !hasBlockingPopup，
 * 防止收放功能失效/锁定或聚焦弹层干扰导致假通过。供独立 runE22Mobile 与 turn-plain 复用路径共用。
 */
export async function beginA4MobileStreamWatch({ cdp, limits }) {
  const limHeightDrift = resolveLimit(limits, "E22.a4InputHeightDriftPx");
  const limGapDrift = resolveLimit(limits, "E22.a4GapDriftPx");
  const limOverlap = resolveLimit(limits, "E22.a4MaxOverlapPx");
  const reasons = [];
  if (limHeightDrift === null || limGapDrift === null || limOverlap === null) {
    reasons.push("缺少有效的上限配置 E22.a4InputHeightDriftPx / E22.a4GapDriftPx / E22.a4MaxOverlapPx");
  }

  await cdp.eval(`(() => { if (document.activeElement instanceof HTMLElement) document.activeElement.blur(); return 1; })()`);
  await sleep(100);
  const before = await readPaneMetrics(cdp, "main");
  if (!before?.ready) {
    reasons.push("流式开始前未找到可见的正文滚动区或输入卡片");
  } else {
    if (!(before.inputHeight >= 40)) reasons.push(`流式开始前输入框高度仅 ${before.inputHeight}px（要求 ≥ 40px）`);
    if (before.distFromBottom > 2 || !before.autoFollow) {
      reasons.push(`流式开始前未停在底部跟底（离底 ${before.distFromBottom}px，follow=${before.autoFollow}）`);
    }
    if (!before.dockOverlay) reasons.push("流式开始前手机主会话未处于叠层模式（data-dock-overlay !== true）");
    if (before.scrollCollapse !== "enabled") {
      reasons.push(`流式开始前手机滚动收放未启用（data-scroll-collapse=${before.scrollCollapse || "空"}，要求 enabled）`);
    }
    if (before.composerFocused) reasons.push("流式开始前编辑框仍聚焦，无法排除聚焦态保护干扰");
    if (before.hasBlockingPopup) reasons.push("流式开始前存在未关闭的弹层或菜单，无法排除弹层保护干扰");
  }

  await cdp.eval(`(() => {
    window.__e22A4 = { on: true, heights: [], missing: 0 };
    const tick = () => {
      if (!window.__e22A4.on) return;
      const pane = [...document.querySelectorAll('.conversation-pane[data-pane-kind="main"]')].find(el => window.__ux.visible(el));
      const input = pane?.querySelector(".composer-input") ?? null;
      if (!input) window.__e22A4.missing += 1;
      else window.__e22A4.heights.push(Math.round(input.getBoundingClientRect().height * 10) / 10);
      requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
    return 1;
  })()`);

  return { before, reasons };
}

/** 结束 A4 逐帧监听并组装 E22 A4-stream-agy 标准结果（必须在 390×844 原视口、任何 reload/扩高操作之前调用）。 */
export async function finishA4MobileStreamWatch({ cdp, before, reasons = [], answerIds, expectedAnswer, limits, waitMs = 450 }) {
  if (waitMs > 0) await sleep(waitMs);
  const limHeightDrift = resolveLimit(limits, "E22.a4InputHeightDriftPx");
  const limGapDrift = resolveLimit(limits, "E22.a4GapDriftPx");
  const limOverlap = resolveLimit(limits, "E22.a4MaxOverlapPx");
  const allReasons = [...reasons];

  const sampled = await cdp.eval(`(() => {
    if (!window.__e22A4) return { heights: [], missing: 1 };
    window.__e22A4.on = false;
    return { heights: window.__e22A4.heights, missing: window.__e22A4.missing };
  })()`);
  const finalVisibleAnswerChars = await cdp.eval(`window.__ux.finalVisibleAnswerChars(${JSON.stringify(answerIds)})`);
  const expectedVisibleAnswerChars = expectedVisibleMarkdownChars(expectedAnswer);
  const after = await readPaneMetrics(cdp, "main");
  const errors = await readErrors(cdp);

  const minChars = Math.ceil(expectedVisibleAnswerChars * 0.95);
  if (minChars <= 0 || finalVisibleAnswerChars < minChars) {
    allReasons.push(`真实 AGY 录制正文仅画出 ${finalVisibleAnswerChars} 字 < 应有字数的 95%（${minChars}）`);
  }
  if (sampled.heights.length < 20) {
    allReasons.push(`流式输出期间仅采到 ${sampled.heights.length} 帧输入框高度（要求 ≥ 20 帧）`);
  }
  if (!after?.ready) {
    allReasons.push("流式结束后正文滚动区或输入卡片不可见");
  }

  const baseHeight = before?.inputHeight ?? 0;
  const minHeight = sampled.heights.length ? Math.min(...sampled.heights) : 0;
  const maxHeight = sampled.heights.length ? Math.max(...sampled.heights) : 0;
  const heightDriftPx = sampled.heights.length ? round1(Math.max(...sampled.heights.map(h => Math.abs(h - baseHeight)))) : 999;
  const gapDriftPx = before?.ready && after?.ready ? round1(Math.abs(after.gapPx - before.gapPx)) : 999;
  const maxOverlapPx = before?.ready && after?.ready ? round1(Math.max(0, -before.gapPx, -after.gapPx)) : 999;
  const autoFollowAfter = Boolean(after?.autoFollow);

  const passed =
    sampled.missing === 0 &&
    limHeightDrift !== null &&
    limGapDrift !== null &&
    limOverlap !== null &&
    heightDriftPx <= limHeightDrift &&
    gapDriftPx <= limGapDrift &&
    maxOverlapPx <= limOverlap &&
    autoFollowAfter;

  return makeCheckResult({
    id: "E22",
    target: "A4-stream-agy",
    device: "手机",
    passed,
    errors,
    unmeasuredReasons: allReasons,
    preconditions: {
      recording: "agy-plain.json.gz",
      beforeInputHeight: baseHeight,
      beforeOffPx: before?.distFromBottom ?? null,
      beforeDockOverlay: Boolean(before?.dockOverlay),
      beforeScrollCollapse: before?.scrollCollapse ?? "",
      beforeComposerFocused: Boolean(before?.composerFocused),
      beforeHasBlockingPopup: Boolean(before?.hasBlockingPopup),
      sampledFrames: sampled.heights.length,
      finalVisibleAnswerChars,
      expectedVisibleAnswerChars,
    },
    value: {
      heightDriftPx,
      minHeight,
      maxHeight,
      missingInputFrames: sampled.missing,
      gapBefore: before?.gapPx ?? null,
      gapAfter: after?.gapPx ?? null,
      gapDriftPx,
      maxOverlapPx,
      autoFollowAfter,
    },
    limit: { inputHeightDriftPx: limHeightDrift, gapDriftPx: limGapDrift, maxOverlapPx: limOverlap, missingInputFrames: 0 },
    summary: `AGY 流式输出期间输入框高 [${minHeight}, ${maxHeight}]px（基准 ${baseHeight}px，变化 ${heightDriftPx}px，上限 ${limHeightDrift}px），间距变化 ${gapDriftPx}px（上限 ${limGapDrift}px），末行遮挡 ${maxOverlapPx}px（上限 ${limOverlap}px），跟底=${autoFollowAfter}`,
    rerunCmd: RERUN_CMD,
  });
}

/** A4：手机竖屏停在底部不碰屏幕，播放 AGY 真实录制（agy-plain.json.gz），输入框高度不变、末行间距稳定零遮挡且保持跟底。 */
async function measureA4MobileStream({ app, fixturesDir, baseHistory, limits }) {
  const { cdp, mock } = app;
  const watch = await beginA4MobileStreamWatch({ cdp, limits });

  const raw = loadRecording(resolveFixturePath(fixturesDir, "agy-plain"));
  const turn = { id: "live-e22-a4", status: "inProgress", items: [] };
  const prepared = prepareRecording(raw, {
    threadId: MAIN_THREAD_ID,
    turn,
    historyIds: baseHistory.map(t => t.id),
  });

  await playPreparedRecording({
    prepared,
    mock,
    cdp,
    threadId: MAIN_THREAD_ID,
    turn,
    baseHistory,
    speed: 1,
    speedScope: "all-before-end",
    skipPageOffset: true,
  });

  return finishA4MobileStreamWatch({
    cdp,
    before: watch.before,
    reasons: watch.reasons,
    answerIds: prepared.ids,
    expectedAnswer: prepared.answer,
    limits,
    waitMs: 450,
  });
}

/** A2：手机竖屏主会话连续上滑收起输入框不回弹，反向慢滑按 2:1 展开。 */
async function measureA2MobileCollapse({ cdp, limits }) {
  const limRebound = resolveLimit(limits, "E22.a2ReboundPx");
  const limCollapsed = resolveLimit(limits, "E22.a2CollapsedHeightPx");
  const limRatioErr = resolveLimit(limits, "E22.a2RatioErrorPx");
  const reasons = [];
  if (limRebound === null || limCollapsed === null || limRatioErr === null) {
    reasons.push("缺少有效的上限配置 E22.a2ReboundPx / E22.a2CollapsedHeightPx / E22.a2RatioErrorPx");
  }

  const before = await readPaneMetrics(cdp, "main");
  if (!before?.ready) {
    reasons.push("上滑前未找到可见的正文滚动区或输入框");
  } else if (!(before.inputHeight >= 40)) {
    reasons.push(`上滑前输入框高度仅 ${before.inputHeight}px（要求 ≥ 40px）`);
  }

  await cdp.eval(`(() => {
    window.__e22A2 = { on: true, heights: [], missing: 0 };
    const tick = () => {
      if (!window.__e22A2.on) return;
      const pane = [...document.querySelectorAll('.conversation-pane[data-pane-kind="main"]')].find(el => window.__ux.visible(el));
      const input = pane?.querySelector(".composer-input") ?? null;
      if (!input) window.__e22A2.missing += 1;
      else window.__e22A2.heights.push(input.getBoundingClientRect().height);
      requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
    return 1;
  })()`);

  for (let k = 0; k < 5; k += 1) {
    await dispatchTouchDrag(cdp, 160, 20, 22, { gapMs: 14 });
    await sleep(180);
  }
  await sleep(300);

  const upSample = await cdp.eval(`(() => {
    window.__e22A2.on = false;
    let min = Infinity;
    let rebound = 0;
    for (const h of window.__e22A2.heights) {
      min = Math.min(min, h);
      rebound = Math.max(rebound, h - min);
    }
    return {
      frames: window.__e22A2.heights.length,
      missing: window.__e22A2.missing,
      reboundPx: Number.isFinite(rebound) ? Math.round(rebound) : 999,
    };
  })()`);
  const afterCollapse = await readPaneMetrics(cdp, "main");

  await dispatchTouchDrag(cdp, 500, -5, 20, { gapMs: 16 });
  await sleep(60);
  const afterBack = await readPaneMetrics(cdp, "main");
  const errors = await readErrors(cdp);

  if (upSample.frames < 20) reasons.push(`连续上滑期间仅采到 ${upSample.frames} 帧（要求 ≥ 20 帧）`);
  if (!afterCollapse?.ready || !(afterCollapse.distFromBottom > 200)) {
    reasons.push(`连续上滑后未滚离底部足够距离（离底 ${afterCollapse?.distFromBottom ?? "未知"}px，要求 > 200px）`);
  }
  if (!afterBack?.ready || typeof afterBack.inputHeight !== "number") {
    reasons.push("反向慢滑后无法读取输入框高度或离底距离");
  }

  const collapsedHeight = afterCollapse?.inputHeight ?? 999;
  const bodyMoved = afterCollapse?.ready && afterBack?.ready ? afterCollapse.distFromBottom - afterBack.distFromBottom : 0;
  const backInputHeight = afterBack?.inputHeight ?? 999;
  const ratioErrorPx = round1(Math.abs(backInputHeight - bodyMoved / 2));

  const passed =
    upSample.missing === 0 &&
    limRebound !== null &&
    limCollapsed !== null &&
    limRatioErr !== null &&
    upSample.reboundPx <= limRebound &&
    collapsedHeight <= limCollapsed &&
    bodyMoved > 40 &&
    ratioErrorPx <= limRatioErr;

  return makeCheckResult({
    id: "E22",
    target: "A2-collapse",
    device: "手机",
    passed,
    errors,
    unmeasuredReasons: reasons,
    preconditions: {
      beforeInputHeight: before?.inputHeight ?? null,
      upFrames: upSample.frames,
      distAfterUpPx: afterCollapse?.distFromBottom ?? null,
    },
    value: {
      reboundPx: upSample.reboundPx,
      collapsedHeight,
      bodyMoved,
      backInputHeight,
      ratioErrorPx,
      missingInputFrames: upSample.missing,
    },
    limit: { reboundPx: limRebound, collapsedHeightPx: limCollapsed, minBodyMovedPx: 40, ratioErrorPx: limRatioErr },
    summary: `连续上滑收起到 ${collapsedHeight}px（上限 ${limCollapsed}px）、回弹 ${upSample.reboundPx}px（上限 ${limRebound}px），反向慢滑正文移动 ${bodyMoved}px / 输入框 ${backInputHeight}px（2:1 误差 ${ratioErrorPx}px，上限 ${limRatioErr}px）`,
    rerunCmd: RERUN_CMD,
  });
}

async function openSideSessionInReader(cdp) {
  const isExpanded = await cdp.eval(`document.querySelector("#open-session-tools")?.getAttribute("aria-expanded") === "true"`);
  if (!isExpanded) {
    await clickElement(cdp, ["#open-session-tools", "[data-action='open-session-tools']", "button[aria-label='会话菜单']"]);
  }
  const menuSelector = `[role="menuitem"][data-menu-key="side:${SIDE_THREAD_ID}"]`;
  await waitForPageCondition(
    cdp,
    `(() => { const el = document.querySelector(${JSON.stringify(menuSelector)}); return Boolean(el && !el.disabled && window.__ux.visible(el)); })()`,
    { timeoutMs: 5000 },
  );
  await clickElement(cdp, [menuSelector]);
  await waitForPageCondition(
    cdp,
    `(() => {
      const pane = [...document.querySelectorAll('.conversation-pane[data-pane-kind="side"]')].find(el => window.__ux.visible(el));
      if (!pane) return false;
      const scroller = pane.querySelector('[role="log"]');
      return Boolean(scroller && scroller.querySelectorAll("[data-index]").length > 3 && pane.querySelector(".composer-input"));
    })()`,
    { timeoutMs: 10000 },
  );
  // 侧边会话打开后若会话菜单弹层仍未收起，点击触发按钮关闭它，避免弹窗守卫掩盖滚动收放检测
  const menuStillOpen = await cdp.eval(`document.querySelector("#open-session-tools")?.getAttribute("aria-expanded") === "true"`);
  if (menuStillOpen) {
    await clickElement(cdp, ["#open-session-tools", "[data-action='open-session-tools']", "button[aria-label='会话菜单']"]);
  }
  await waitForPageCondition(cdp, `![...document.querySelectorAll('.elves-menu-popup, [role="menu"]')].some(el => window.__ux.visible(el))`, {
    timeoutMs: 3000,
  });
  await sleep(250);
}

async function closeReaderPanel(cdp) {
  await cdp.eval(`(() => {
    const btn = [...document.querySelectorAll('.workspace-reader button')].find(
      x => /^关闭(?!查找)/.test(x.getAttribute("aria-label") ?? "") && window.__ux.visible(x),
    );
    btn?.click();
    return 1;
  })()`);
  for (let i = 0; i < 30; i += 1) {
    await sleep(50);
    const closed = await cdp.eval(`window.__ux.readerWidth() <= 5 && document.querySelectorAll('.workspace-reader [role="tab"]').length === 0`);
    if (closed) break;
  }
  await sleep(250);
}

async function measureLockedCase(cdp, { label, paneKind, expectedInnerWidth = null }) {
  // 切换会话后编辑器可能自动聚焦，先失焦避免聚焦态掩盖本应由锁定规则阻止的滚动收起缺陷
  await cdp.eval(`(() => { if (document.activeElement instanceof HTMLElement) document.activeElement.blur(); return 1; })()`);
  await sleep(120);
  const before = await readPaneMetrics(cdp, paneKind);
  if (!before?.ready) {
    return { label, ready: false, reason: `${label}未找到可见正文或输入框` };
  }
  if (before.composerFocused) {
    return { label, ready: false, reason: `${label}滚轮前编辑框仍处于聚焦态，无法排除聚焦保护干扰` };
  }
  if (before.hasBlockingPopup) {
    return { label, ready: false, reason: `${label}滚轮前存在未关闭的弹层或菜单，无法排除弹层保护干扰` };
  }
  if (!(before.inputHeight >= 40)) {
    return { label, ready: false, reason: `${label}滚轮前输入框高度仅 ${before.inputHeight}px（要求 ≥ 40px）` };
  }
  if (expectedInnerWidth !== null && before.innerWidth !== expectedInnerWidth) {
    return { label, ready: false, reason: `${label}视口宽度为 ${before.innerWidth}px（要求 ${expectedInnerWidth}px）` };
  }

  const heights = [];
  for (const deltaY of A8_WHEEL_STEPS) {
    await cdp.send("Input.dispatchMouseEvent", {
      type: "mouseWheel",
      x: before.wheelPoint.x,
      y: before.wheelPoint.y,
      deltaX: 0,
      deltaY,
    });
    await sleep(160);
    const snap = await readPaneMetrics(cdp, paneKind);
    heights.push(snap?.inputHeight ?? null);
  }
  const after = await readPaneMetrics(cdp, paneKind);
  if (!after?.ready) {
    return { label, ready: false, reason: `${label}滚轮后无法读取正文或输入框状态` };
  }
  if (!(after.distFromBottom > 100)) {
    return { label, ready: false, reason: `${label}滚轮后离底仅 ${after.distFromBottom}px（要求 > 100px，未能真实滚动正文）` };
  }
  const validHeights = heights.filter(h => typeof h === "number");
  const heightDriftPx = validHeights.length === A8_WHEEL_STEPS.length ? round1(Math.max(...validHeights.map(h => Math.abs(h - before.inputHeight)))) : 999;
  return {
    label,
    ready: true,
    beforeHeight: before.inputHeight,
    heights,
    heightDriftPx,
    distFromBottom: after.distFromBottom,
    scrollCollapse: after.scrollCollapse,
    dockOverlay: after.dockOverlay,
    innerWidth: after.innerWidth,
  };
}

/** A8：电脑宽屏、侧边会话、电脑拉窄到 700px，滚动正文时输入框高度不变且为叠层锁定态。 */
async function measureA8DesktopLocked({ cdp, limits }) {
  const limHeightDrift = resolveLimit(limits, "E22.a8InputHeightDriftPx");
  const reasons = [];
  if (limHeightDrift === null) {
    reasons.push("缺少有效的上限配置 E22.a8InputHeightDriftPx");
  }

  const cases = [];
  cases.push(await measureLockedCase(cdp, { label: "电脑宽屏", paneKind: "main", expectedInnerWidth: 1440 }));

  await switchThreadInApp(cdp, NARROW_THREAD_ID, 300);
  await cdp.send("Emulation.setDeviceMetricsOverride", { width: 700, height: 900, deviceScaleFactor: 1, mobile: false });
  await sleep(450);
  cases.push(await measureLockedCase(cdp, { label: "电脑拉窄700px", paneKind: "main", expectedInnerWidth: 700 }));

  await cdp.send("Emulation.setDeviceMetricsOverride", { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
  await sleep(300);
  await switchThreadInApp(cdp, MAIN_THREAD_ID, 300);
  await openSideSessionInReader(cdp);
  cases.push(await measureLockedCase(cdp, { label: "侧边会话", paneKind: "side" }));
  await closeReaderPanel(cdp);

  const errors = await readErrors(cdp);
  for (const item of cases) {
    if (!item.ready) reasons.push(item.reason);
  }

  const readyCases = cases.filter(item => item.ready);
  const maxHeightDriftPx = readyCases.length ? round1(Math.max(...readyCases.map(item => item.heightDriftPx))) : 999;
  const failedDetails = readyCases
    .filter(item => item.scrollCollapse !== "locked" || !item.dockOverlay || (limHeightDrift !== null && item.heightDriftPx > limHeightDrift))
    .map(
      item =>
        `${item.label}：收放=${item.scrollCollapse || "(空)"}，叠层=${item.dockOverlay}，高变化=${item.heightDriftPx}px（序列 ${JSON.stringify(item.heights)}）`,
    );

  const passed = readyCases.length === 3 && limHeightDrift !== null && failedDetails.length === 0 && maxHeightDriftPx <= limHeightDrift;

  const brief = readyCases.map(item => `${item.label}(变化${item.heightDriftPx}px/收放=${item.scrollCollapse || "空"}/叠层=${item.dockOverlay})`).join("，");
  return makeCheckResult({
    id: "E22",
    target: "A8-locked",
    device: "电脑",
    passed,
    errors,
    unmeasuredReasons: reasons,
    preconditions: {
      checkedCases: readyCases.length,
      expectedCases: 3,
      distFromBottomByCase: Object.fromEntries(readyCases.map(item => [item.label, item.distFromBottom])),
    },
    value: {
      maxHeightDriftPx,
      cases: readyCases.map(item => ({
        label: item.label,
        beforeHeight: item.beforeHeight,
        heights: item.heights,
        heightDriftPx: item.heightDriftPx,
        scrollCollapse: item.scrollCollapse,
        dockOverlay: item.dockOverlay,
        distFromBottom: item.distFromBottom,
      })),
    },
    limit: { inputHeightDriftPx: limHeightDrift, scrollCollapse: "locked", dockOverlay: true },
    summary: `最大高度变化 ${maxHeightDriftPx}px（上限 ${limHeightDrift}px）；${brief || "无有效样本"}`,
    details: failedDetails,
    rerunCmd: RERUN_CMD,
  });
}

/** 验收回归（Neon #3）：手机竖屏整页打开 viewKind="side" 侧边会话，滚动正文时编辑框必须锁定不收放。 */
async function measureA8MobileSideLocked({ cdp, limits }) {
  const limHeightDrift = resolveLimit(limits, "E22.a8InputHeightDriftPx");
  const reasons = [];
  if (limHeightDrift === null) {
    reasons.push("缺少有效的上限配置 E22.a8InputHeightDriftPx");
  }
  await switchThreadInApp(cdp, MOBILE_SIDE_THREAD_ID, 300);
  await cdp.eval(`(() => { if (document.activeElement instanceof HTMLElement) document.activeElement.blur(); return 1; })()`);
  await sleep(120);
  const before = await readPaneMetrics(cdp, "main");
  if (!before?.ready) {
    reasons.push("手机整页侧边会话未找到可见正文或输入框");
  } else {
    if (before.composerFocused) reasons.push("手机整页侧边会话上滑前编辑框仍聚焦，无法排除聚焦保护干扰");
    if (before.hasBlockingPopup) reasons.push("手机整页侧边会话上滑前存在未关闭弹层，无法排除弹层保护干扰");
    if (!(before.inputHeight >= 40)) reasons.push(`手机整页侧边会话上滑前输入框高仅 ${before.inputHeight}px（要求 ≥ 40px）`);
  }

  const heights = [];
  for (let k = 0; k < 3; k += 1) {
    await dispatchTouchDrag(cdp, 180, 20, 18, { gapMs: 14 });
    await sleep(180);
    const snap = await readPaneMetrics(cdp, "main");
    heights.push(snap?.inputHeight ?? null);
  }
  const after = await readPaneMetrics(cdp, "main");
  const errors = await readErrors(cdp);
  if (!after?.ready) {
    reasons.push("手机整页侧边会话上滑后无法读取正文或输入框状态");
  } else if (!(after.distFromBottom > 200)) {
    reasons.push(`手机整页侧边会话上滑后离底仅 ${after.distFromBottom}px（要求 > 200px，未能真实滚动正文）`);
  }

  const validHeights = heights.filter(h => typeof h === "number");
  const heightDriftPx = before?.ready && validHeights.length === 3 ? round1(Math.max(...validHeights.map(h => Math.abs(h - before.inputHeight)))) : 999;
  const locked = after?.scrollCollapse === "locked";
  const passed = Boolean(before?.ready && after?.ready) && limHeightDrift !== null && locked && Boolean(after?.dockOverlay) && heightDriftPx <= limHeightDrift;

  return makeCheckResult({
    id: "E22",
    target: "A8-mobile-side",
    device: "手机",
    passed,
    errors,
    unmeasuredReasons: reasons,
    preconditions: {
      beforeInputHeight: before?.inputHeight ?? null,
      distFromBottomAfterUpPx: after?.distFromBottom ?? null,
    },
    value: {
      heightDriftPx,
      heights,
      scrollCollapse: after?.scrollCollapse ?? "",
      dockOverlay: Boolean(after?.dockOverlay),
    },
    limit: { inputHeightDriftPx: limHeightDrift, scrollCollapse: "locked", dockOverlay: true },
    summary: `手机整页侧边会话上滑输入框高变化 ${heightDriftPx}px（上限 ${limHeightDrift}px，序列 ${JSON.stringify(heights)}），收放=${after?.scrollCollapse || "空"}，叠层=${Boolean(after?.dockOverlay)}`,
    rerunCmd: RERUN_CMD,
  });
}

/** 手机竖屏主会话一次浏览器串联验收 E22（A11/可选 A4/A2/A8-mobile-side），按 wantIds 复用合跑 E18③ 手机与末步 E14 手机（R35-2）。 */
export async function runE22Mobile({ assetRoot, fixturesDir = DEFAULT_FIXTURES_DIR, limits = E22_DEFAULT_LIMITS, includeA4 = true, wantIds = null }) {
  const wantE22 = !wantIds || wantIds.has("E22");
  const wantE18 = Boolean(wantIds?.has("E18③"));
  const wantE14 = Boolean(wantIds?.has("E14"));
  const startOnE14 = !wantE22 && !wantE18 && wantE14;
  const startOnE18 = !wantE22 && wantE18;
  const startThread = startOnE14 ? MOBILE_E14_THREAD_ID : startOnE18 ? MOBILE_E18_THREAD_ID : MAIN_THREAD_ID;
  const baseHistory = buildHistory(20);
  const app = await openWorkspaceApp({
    assetRoot,
    history: {
      [MAIN_THREAD_ID]: baseHistory,
      [MOBILE_SIDE_THREAD_ID]: buildHistory(20, { prefix: "ms" }),
      [MOBILE_E18_THREAD_ID]: buildHistory(12, { prefix: "me18" }),
      [MOBILE_E14_THREAD_ID]: buildDividerHistory(),
    },
    startThread,
    mobile: true,
    desktop: false,
    width: 390,
    height: startOnE14 ? 4200 : 844,
    cpu: 1,
    patchState: base => {
      const patched = patchThreadBackend(MAIN_THREAD_ID, "antigravity")(base);
      const cwd = patched.threads[MAIN_THREAD_ID]?.cwd || "E:/code/demo";
      const nowSec = Math.floor(Date.now() / 1000);
      return {
        ...patched,
        threads: {
          ...patched.threads,
          [MOBILE_SIDE_THREAD_ID]: {
            id: MOBILE_SIDE_THREAD_ID,
            title: "E22 手机整页侧边会话",
            preview: "E22 手机整页侧边会话历史正文",
            backend: "antigravity",
            instanceId: "antigravity:local",
            viewKind: "side",
            ephemeral: false,
            parentThreadId: MAIN_THREAD_ID,
            cwd,
            status: { type: "idle" },
            updatedAt: nowSec,
          },
          [MOBILE_E18_THREAD_ID]: {
            id: MOBILE_E18_THREAD_ID,
            title: "E18③ 手机输入区增高",
            preview: "E18③ 手机独立空草稿主会话",
            backend: "antigravity",
            instanceId: "antigravity:local",
            cwd,
            status: { type: "idle" },
            updatedAt: nowSec - 10,
          },
          [MOBILE_E14_THREAD_ID]: {
            id: MOBILE_E14_THREAD_ID,
            title: "E14 手机三种横线间距",
            preview: "E14 手机独立横线主会话",
            backend: "antigravity",
            instanceId: "antigravity:local",
            cwd,
            status: { type: "idle" },
            updatedAt: nowSec - 20,
          },
        },
      };
    },
  });

  try {
    const out = [];
    if (wantE22) {
      out.push(await measureA11Cutline({ cdp: app.cdp, device: "手机", limits }));
      if (includeA4) {
        out.push(await measureA4MobileStream({ app, fixturesDir, baseHistory, limits }));
      }
      out.push(await measureA2MobileCollapse({ cdp: app.cdp, limits }));
      out.push(await measureA8MobileSideLocked({ cdp: app.cdp, limits }));
    }
    if (wantE18) {
      if (!startOnE18) await switchThreadInApp(app.cdp, MOBILE_E18_THREAD_ID, 300);
      out.push(await measureE18ComposerInApp({ cdp: app.cdp, device: "手机", limits }));
    }
    if (wantE14) {
      // R35-2：E14 固定放该浏览器末步，切到独立 buildDividerHistory() 会话并扩高 4200px，同时保留 ≥ 1700ms 异常窗
      if (!startOnE14) await switchThreadInApp(app.cdp, MOBILE_E14_THREAD_ID, 300);
      out.push(await measureE14InApp({ cdp: app.cdp, device: "手机", limits, expandHeight: !startOnE14 }));
    }
    return out;
  } finally {
    await app.close();
  }
}

/** 电脑网页浏览器（desktop: false，不触发桌面客户端短路）一次浏览器串联验收 A11（裁切线）与 A8（宽屏 / 电脑浏览器拉窄 700px / 侧边会话锁定）。 */
export async function runE22Desktop({ assetRoot, limits = E22_DEFAULT_LIMITS }) {
  const app = await openWorkspaceApp({
    assetRoot,
    history: {
      [MAIN_THREAD_ID]: buildHistory(20),
      [NARROW_THREAD_ID]: buildHistory(20, { prefix: "n" }),
      [SIDE_THREAD_ID]: buildHistory(20, { prefix: "s" }),
    },
    startThread: MAIN_THREAD_ID,
    mobile: false,
    // 验收加固（Carbon #4 / Neon #1）：必须以电脑网页浏览器（desktop: false）启动，
    // 避免 isDesktopClient=true 短路跳过 isTouchDevice 判定导致“电脑浏览器拉窄 700px 误收起”漏报。
    desktop: false,
    width: 1440,
    height: 900,
    cpu: 1,
    patchState: base => ({
      approvalMode: "none",
      threads: {
        ...base.threads,
        [MAIN_THREAD_ID]: {
          ...base.threads[MAIN_THREAD_ID],
          backend: "antigravity",
          instanceId: "antigravity:local",
          capabilities: { ...(base.threads[MAIN_THREAD_ID]?.capabilities ?? {}), sideThreads: true },
        },
        [SIDE_THREAD_ID]: {
          id: SIDE_THREAD_ID,
          title: "E22 侧边会话",
          preview: "E22 侧边会话历史正文",
          backend: "antigravity",
          instanceId: "antigravity:local",
          viewKind: "side",
          ephemeral: false,
          parentThreadId: MAIN_THREAD_ID,
          cwd: base.threads[MAIN_THREAD_ID]?.cwd || "E:/code/demo",
          status: { type: "idle" },
          updatedAt: Math.floor(Date.now() / 1000),
        },
      },
      relatedThreadsByThread: {
        ...(base.relatedThreadsByThread ?? {}),
        [MAIN_THREAD_ID]: {
          sideThreads: [{ id: SIDE_THREAD_ID, threadId: SIDE_THREAD_ID, title: "E22 侧边会话", ephemeral: false, status: { type: "idle" }, unread: false }],
          subagents: [],
          completedSubagents: [],
          completedSubagentCount: 0,
        },
      },
    }),
  });

  try {
    const a11 = await measureA11Cutline({ cdp: app.cdp, device: "电脑", limits });
    const a8 = await measureA8DesktopLocked({ cdp: app.cdp, limits });
    return [a11, a8];
  } finally {
    await app.close();
  }
}

export async function runE22({ assetRoot, fixturesDir = DEFAULT_FIXTURES_DIR, limits = E22_DEFAULT_LIMITS }) {
  const [mobileResults, desktopResults] = await Promise.all([runE22Mobile({ assetRoot, fixturesDir, limits }), runE22Desktop({ assetRoot, limits })]);
  return [...mobileResults, ...desktopResults];
}

async function runE22Cli() {
  const { values } = parseArgs({
    args: process.argv.slice(2),
    options: {
      assets: { type: "string" },
      fixtures: { type: "string" },
    },
    strict: false,
  });
  const assetRoot = typeof values.assets === "string" ? path.resolve(values.assets) : path.join(REPO_ROOT, "assets", "harness");
  const fixturesDir = typeof values.fixtures === "string" ? path.resolve(values.fixtures) : DEFAULT_FIXTURES_DIR;
  try {
    const results = await runE22({ assetRoot, fixturesDir, limits: E22_DEFAULT_LIMITS });
    for (const r of results) {
      const statusText = r.status === "passed" ? "通过" : r.status === "unmeasured" ? "没测到" : "不通过";
      console.log(`${r.id.padEnd(6)} ${r.target.padEnd(20)} ${r.device.padEnd(4)} ${statusText}  ${r.summary}`);
      if (r.details?.length) {
        for (const d of r.details) console.log(`      详情：${d}`);
      }
    }
    await flushPendingBrowserUserDataDirs({ waitRetry: true });
    const hasFail = results.some(r => r.status === "failed");
    const hasUnmeasured = results.some(r => r.status === "unmeasured");
    process.exit(hasFail ? 1 : hasUnmeasured ? 2 : 0);
  } catch (err) {
    console.error(err?.stack || err);
    await flushPendingBrowserUserDataDirs({ waitRetry: true });
    process.exit(2);
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  void runE22Cli();
}
