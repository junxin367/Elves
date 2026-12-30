// E18：阶段 3 平滑上移与步骤收起过渡检查（位移按 16.7ms 一帧折算）：
// ① agy-plain、codex-plain、claude-plain：出字期间画面每帧最大移动 ≤ 40px，没有向下回跳（复用 turn-plain 回放）；
// ② codex-steps：第一个字出现、过程步骤收起时，正文不动；上方内容分多帧过渡，单帧移动 ≤ 这次总位移的 40%（复用 E2b② 回放）；
// ③ 电脑和手机，会话空闲、停在底部：输入框换行到 8 行再清空，每一帧里最后一条消息到输入区顶边（[data-role="composer-area"]）的距离变化 ≤ 1.5px。

import { pathToFileURL } from "node:url";
import { flushPendingBrowserUserDataDirs } from "../../harness-browser-launcher.mjs";
import { makeCheckResult, round1, sleep } from "../probe.mjs";
import { buildHistory, clickElement, openWorkspaceApp } from "../replay.mjs";

const THREAD_ID = "th-conv-rich";

const medianOf = arr => {
  if (!arr.length) return 0;
  const sorted = [...arr].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)];
};

/**
 * 分析 E18①：*-plain 出字期间画面每帧位移（按 16.7ms 折算）与向下回跳。
 * 结合稳定块（.md-block/.code-block 等）与稳定行（[data-index] 高度不变的行），覆盖从首段到长回复滚出上边界的全过程。
 */
export function analyzeE18Plain({ frames, marks }) {
  const sampleAt = f => f.now ?? f.t;
  const typingStartT = marks?.find(m => m[0] === "出字")?.[1] ?? 0;
  const endMarkT = marks?.find(m => m[0] === "结束")?.[1] ?? Infinity;

  let peakAnswer = 0;
  let lastAnswerGrowT = 0;
  for (const f of frames || []) {
    const len = f.turn?.answer ?? 0;
    if (len > peakAnswer) {
      peakAnswer = len;
      lastAnswerGrowT = sampleAt(f);
    }
  }
  const windowEndT = Math.max(endMarkT, lastAnswerGrowT > 0 ? lastAnswerGrowT + 350 : endMarkT);

  let typingFrames = 0;
  let matchedFrames = 0;
  let maxUpPx = 0;
  let maxDownPx = 0;
  let totalUpPx = 0;
  let prevFrame = null;

  for (const f of frames || []) {
    const w = f.turn;
    if (!w) continue;
    const t = sampleAt(f);
    if (t < typingStartT || t > windowEndT) {
      prevFrame = f;
      continue;
    }
    if (w.answer > 0) typingFrames += 1;
    if (prevFrame?.turn && prevFrame.turn.answer > 0 && w.answer > 0) {
      const dt = f.t - prevFrame.t;
      if (dt > 0) {
        const prevBlocks = new Map(prevFrame.turn.blocks.map(b => [b[0], b]));
        const dys = [];
        for (const b of w.blocks) {
          const old = prevBlocks.get(b[0]);
          if (old && old[4] === b[4] && Math.abs(old[3] - b[3]) < 0.6) {
            dys.push(b[2] - old[2]);
          }
        }
        const prevRows = new Map(prevFrame.turn.rows.map(r => [r[0], r]));
        for (const r of w.rows) {
          const old = prevRows.get(r[0]);
          if (old && Math.abs(old[2] - r[2]) < 0.6) {
            dys.push(r[1] - old[1]);
          }
        }
        if (dys.length > 0) {
          matchedFrames += 1;
          const dy = medianOf(dys);
          const scale = 16.7 / Math.max(16.7, dt);
          if (dy < -0.5) {
            totalUpPx += -dy;
            const scaledUp = -dy * scale;
            if (scaledUp > maxUpPx) maxUpPx = scaledUp;
          } else if (dy > 0.5) {
            const scaledDown = dy * scale;
            if (scaledDown > maxDownPx) maxDownPx = scaledDown;
          }
        }
      }
    }
    prevFrame = f;
  }

  return {
    typingFrames,
    matchedFrames,
    totalUpPx: round1(totalUpPx),
    maxUpPx: round1(maxUpPx),
    maxDownPx: round1(maxDownPx),
  };
}

function collectMissingAnswerReasons(finalVisibleAnswerChars, expectedVisibleAnswerChars) {
  const minChars = Math.ceil((expectedVisibleAnswerChars || 0) * 0.95);
  return minChars <= 0 || (finalVisibleAnswerChars ?? 0) < minChars
    ? [`最后画出来的正文字数 ${finalVisibleAnswerChars ?? 0} < 应有字数的 95%（${minChars}）`]
    : [];
}

async function sendComposerShortcut(cdp, { downType = "rawKeyDown", key, code, windowsVirtualKeyCode, modifiers = 0 }) {
  await cdp.send("Input.dispatchKeyEvent", { type: downType, key, code, windowsVirtualKeyCode, modifiers });
  await cdp.send("Input.dispatchKeyEvent", { type: "keyUp", key, code, windowsVirtualKeyCode, modifiers });
}

export function buildE18PlainResult({ fixtureName, device, frames, marks, finalVisibleAnswerChars, expectedVisibleAnswerChars, errors = [], limits }) {
  const m = analyzeE18Plain({ frames, marks });
  const reasons = collectMissingAnswerReasons(finalVisibleAnswerChars, expectedVisibleAnswerChars);
  if (m.typingFrames < 20) reasons.push(`出字期间仅采到 ${m.typingFrames} 帧（要求 ≥ 20 帧）`);
  if (m.matchedFrames < 15) reasons.push(`出字期间仅 ${m.matchedFrames} 帧对上稳定参照块/行（要求 ≥ 15 帧）`);
  if (m.totalUpPx < 150) reasons.push(`出字期间累计上移仅 ${m.totalUpPx}px（要求 ≥ 150px，可能未发生滚动跟随）`);

  const limUp = limits["E18.plainMaxUpPx"];
  const limDown = limits["E18.plainMaxDownPx"];
  if (typeof limUp !== "number" || typeof limDown !== "number") {
    reasons.push("缺少有效的上限配置 E18.plainMaxUpPx / E18.plainMaxDownPx");
  }
  const passed = m.maxUpPx <= limUp && m.maxDownPx <= limDown;
  return makeCheckResult({
    id: "E18①",
    target: fixtureName,
    device,
    passed,
    errors,
    unmeasuredReasons: reasons,
    preconditions: {
      typingFrames: m.typingFrames,
      matchedFrames: m.matchedFrames,
      totalUpPx: m.totalUpPx,
      finalVisibleAnswerChars,
      expectedVisibleAnswerChars,
    },
    value: { maxUpPx: m.maxUpPx, maxDownPx: m.maxDownPx, totalUpPx: m.totalUpPx },
    limit: { maxUpPx: limUp, maxDownPx: limDown },
    summary: `出字每帧最大上移 ${m.maxUpPx}px（上限 ${limUp}px）、向下回跳 ${m.maxDownPx}px（上限 ${limDown}px），累计上移 ${m.totalUpPx}px`,
    rerunCmd: "npm run experience:check -- --only E18",
  });
}

/**
 * 分析 E18②：codex-steps 第一个字出现、过程步骤收起时，正文不动，上方内容分多帧过渡且单帧（按 16.7ms 折算）≤ 总位移的 40%。
 */
export function analyzeE18Collapse({ frames, marks, answerIds = [] }) {
  const sampleAt = f => f.now ?? f.t;
  const typingStartT = marks?.find(m => m[0] === "出字")?.[1] ?? 0;
  const answerIdSet = new Set(answerIds);

  let collapseIdx = -1;
  let activityRowId = null;
  let activityShrinkPx = 0;
  let preActivityBottom = null;

  for (let i = 1; i < (frames || []).length; i += 1) {
    const prevRows = frames[i - 1]?.turn?.rows;
    const curRows = frames[i]?.turn?.rows;
    if (!prevRows?.length || !curRows?.length) continue;
    const t = sampleAt(frames[i]);
    if (typingStartT > 0 && t < typingStartT - 300) continue;
    const prevMap = new Map(prevRows.map(r => [r[0], r]));
    for (const cur of curRows) {
      const [id, , curH] = cur;
      if (answerIdSet.has(id)) continue;
      const prev = prevMap.get(id);
      if (!prev) continue;
      const shrink = prev[2] - curH;
      if (shrink >= 80 && (id.includes("activity") || prev[2] >= 120)) {
        collapseIdx = i;
        activityRowId = id;
        activityShrinkPx = shrink;
        preActivityBottom = prev[1] + prev[2];
        break;
      }
    }
    if (collapseIdx >= 0) break;
  }

  if (collapseIdx < 1 || !activityRowId) {
    return {
      detected: false,
      collapseIdx: -1,
      activityRowId: null,
      aboveRowId: null,
      answerRowId: null,
      activityShrinkPx: 0,
      totalDropPx: 0,
      maxStepPx: 0,
      maxStepPct: 0,
      transitionFrames: 0,
      answerDownPx: 0,
      answerSameHeightMovePx: 0,
      answerBottomAlignDiffPx: 0,
      windowFrames: 0,
    };
  }

  const preRows = frames[collapseIdx - 1].turn.rows;
  const actPrePos = preRows.findIndex(r => r[0] === activityRowId);
  const aboveRow = actPrePos > 0 ? preRows[actPrePos - 1] : preRows[actPrePos];
  const aboveRowId = aboveRow?.[0] ?? null;
  const baseAboveTop = aboveRow?.[1] ?? null;

  const collapseT = sampleAt(frames[collapseIdx]);
  const windowEndT = collapseT + 500;

  let answerRowId = null;
  let initialAnswerTop = null;
  let initialAnswerHeight = null;
  let initialAnswerBottom = null;
  let prevAnswerTop = null;
  let answerDownPx = 0;
  let answerSameHeightMovePx = 0;
  let answerHeightChanged = false;

  let prevGap = null;
  let initialGap = null;
  let finalGap = null;
  let finalAboveTop = null;
  let maxStepPx = 0;
  let transitionFrames = 0;
  let windowFrames = 0;
  let prevFrameT = frames[collapseIdx - 1].t;

  for (let i = collapseIdx; i < frames.length; i += 1) {
    const f = frames[i];
    const w = f?.turn;
    if (!w) continue;
    const t = sampleAt(f);
    if (t > windowEndT) break;
    windowFrames += 1;

    const ansRow = w.rows.find(r => answerIdSet.has(r[0]));
    const aboveCur = aboveRowId ? w.rows.find(r => r[0] === aboveRowId) : null;
    if (aboveCur) finalAboveTop = aboveCur[1];

    if (ansRow) {
      const [aId, aTop, aH] = ansRow;
      if (!answerRowId) {
        answerRowId = aId;
        initialAnswerTop = aTop;
        initialAnswerHeight = aH;
        initialAnswerBottom = aTop + aH;
        if (baseAboveTop !== null) {
          initialGap = initialAnswerTop - baseAboveTop;
          prevGap = initialGap;
        }
      } else {
        if (prevAnswerTop !== null && aTop - prevAnswerTop > answerDownPx) {
          answerDownPx = aTop - prevAnswerTop;
        }
        if (Math.abs(aH - initialAnswerHeight) >= 1) {
          answerHeightChanged = true;
        }
        if (!answerHeightChanged) {
          const move = Math.abs(aTop - initialAnswerTop);
          if (move > answerSameHeightMovePx) answerSameHeightMovePx = move;
        }
      }
      prevAnswerTop = aTop;

      if (aboveCur && prevGap !== null) {
        const curGap = aTop - aboveCur[1];
        const rawStep = prevGap - curGap;
        const dt = f.t - prevFrameT;
        if (rawStep > 0.5 && dt > 0) {
          const scaledStep = rawStep * (16.7 / Math.max(16.7, dt));
          if (scaledStep > maxStepPx) maxStepPx = scaledStep;
        }
        if (rawStep >= 2) {
          transitionFrames += 1;
        }
        finalGap = curGap;
        prevGap = curGap;
      }
    }
    prevFrameT = f.t;
  }

  const gapBasedDropPx = initialGap !== null && finalGap !== null ? Math.max(0, initialGap - finalGap) : 0;
  const rawAboveDropPx = baseAboveTop !== null && finalAboveTop !== null ? Math.max(0, finalAboveTop - baseAboveTop) : 0;
  const totalDropPx = Math.max(gapBasedDropPx, rawAboveDropPx);
  const maxStepPct = totalDropPx > 0 ? (maxStepPx / totalDropPx) * 100 : 0;
  const answerBottomAlignDiffPx = initialAnswerBottom !== null && preActivityBottom !== null ? Math.abs(initialAnswerBottom - preActivityBottom) : 999;

  return {
    detected: true,
    collapseIdx,
    activityRowId,
    aboveRowId,
    answerRowId,
    activityShrinkPx: round1(activityShrinkPx),
    totalDropPx: round1(totalDropPx),
    maxStepPx: round1(maxStepPx),
    maxStepPct: round1(maxStepPct),
    transitionFrames,
    answerDownPx: round1(answerDownPx),
    answerSameHeightMovePx: round1(answerSameHeightMovePx),
    answerBottomAlignDiffPx: round1(answerBottomAlignDiffPx),
    windowFrames,
  };
}

export function buildE18CollapseResult({
  fixtureName,
  device,
  frames,
  marks,
  answerIds = [],
  finalVisibleAnswerChars,
  expectedVisibleAnswerChars,
  errors = [],
  limits,
}) {
  const m = analyzeE18Collapse({ frames, marks, answerIds });
  const reasons = collectMissingAnswerReasons(finalVisibleAnswerChars, expectedVisibleAnswerChars);
  if (!m.detected) reasons.push("未捕获到过程步骤收起（未发现高度回缩 ≥ 80px 的活动组行）");
  if (m.detected && !m.answerRowId) reasons.push("步骤收起窗口内未找到正文行");
  if (m.detected && m.totalDropPx < 80) reasons.push(`步骤收起上方总位移仅 ${m.totalDropPx}px（要求 ≥ 80px）`);
  if (m.detected && m.windowFrames < 15) reasons.push(`步骤收起后仅采到 ${m.windowFrames} 帧（要求 ≥ 15 帧）`);

  const limStepPct = limits["E18.collapseMaxStepPct"];
  const limAnsMove = limits["E18.collapseAnswerMovePx"];
  const limBottomAlign = limits["E18.collapseAnswerBottomAlignPx"];
  if (typeof limStepPct !== "number" || typeof limAnsMove !== "number" || typeof limBottomAlign !== "number") {
    reasons.push("缺少有效的上限配置 E18.collapseMaxStepPct / E18.collapseAnswerMovePx / E18.collapseAnswerBottomAlignPx");
  }
  const answerMaxMove = Math.max(m.answerDownPx, m.answerSameHeightMovePx);
  const passed = m.transitionFrames >= 3 && m.maxStepPct <= limStepPct && answerMaxMove <= limAnsMove && m.answerBottomAlignDiffPx <= limBottomAlign;

  return makeCheckResult({
    id: "E18②",
    target: fixtureName,
    device,
    passed,
    errors,
    unmeasuredReasons: reasons,
    preconditions: {
      detected: m.detected,
      activityShrinkPx: m.activityShrinkPx,
      totalDropPx: m.totalDropPx,
      windowFrames: m.windowFrames,
      answerRowId: m.answerRowId,
      aboveRowId: m.aboveRowId,
    },
    value: {
      totalDropPx: m.totalDropPx,
      maxStepPx: m.maxStepPx,
      maxStepPct: m.maxStepPct,
      transitionFrames: m.transitionFrames,
      answerMovePx: answerMaxMove,
      answerBottomAlignDiffPx: m.answerBottomAlignDiffPx,
    },
    limit: {
      maxStepPct: limStepPct,
      answerMovePx: limAnsMove,
      minTransitionFrames: 3,
    },
    summary: `步骤收起总位移 ${m.totalDropPx}px，分 ${m.transitionFrames} 帧过渡、单帧最大 ${m.maxStepPx}px（${m.maxStepPct}%，上限 ${limStepPct}%），正文位移 ${answerMaxMove}px（上限 ${limAnsMove}px）`,
    rerunCmd: "npm run experience:check -- --only E18",
  });
}

export function buildE18ComposerResult({ device, initial, peakLines, peakAreaHeight, clearedState, sampled, limits }) {
  const gaps = sampled.gaps || [];
  const minGap = gaps.length ? Math.min(...gaps) : 0;
  const maxGap = gaps.length ? Math.max(...gaps) : 0;
  const driftPx = round1(maxGap - minGap);
  const growPx = round1(peakAreaHeight - initial.areaHeight);
  const clearReturnDiffPx = round1(Math.abs(clearedState.areaHeight - initial.areaHeight));

  const reasons = [];
  if (initial.off > 2) reasons.push(`测试前未停在底部（离底 ${initial.off}px）`);
  if (gaps.length < 30) reasons.push(`绘制后仅采到 ${gaps.length} 帧（要求 ≥ 30 帧）`);
  if (peakLines < 8) reasons.push(`输入框最多仅到达 ${peakLines} 行（要求 8 行）`);
  if (growPx < 60) reasons.push(`输入区高度仅增加 ${growPx}px（要求 ≥ 60px）`);
  if (clearedState.lines !== 0 || clearReturnDiffPx > 4) {
    reasons.push(`清空后未恢复单行（剩余 ${clearedState.lines} 行，高度差 ${clearReturnDiffPx}px）`);
  }
  if (sampled.missing > 0) reasons.push(`采样期间有 ${sampled.missing} 帧找不到最后一条消息或输入区`);

  const limDrift = limits["E18.composerGapDriftPx"];
  if (typeof limDrift !== "number") reasons.push("缺少有效的上限配置 E18.composerGapDriftPx");
  // 阶段 3 返工（S2）：硬校验列表外层裁切容器存在且 overflowY === "clip"，移除 [overflow-y:clip] 时直接红灯失败。
  const clipOverflowOk = Boolean(initial.hasClipHost && initial.clipOverflowY === "clip");

  return makeCheckResult({
    id: "E18③",
    target: "composer-8lines",
    device,
    passed: driftPx <= limDrift && clipOverflowOk,
    errors: sampled.errors,
    unmeasuredReasons: reasons,
    preconditions: {
      sampledFrames: gaps.length,
      skippedMidFrames: sampled.skipped,
      missingFrames: sampled.missing,
      initialOffPx: initial.off,
      peakLines,
      growPx,
      clearReturnDiffPx,
      hasClipHost: Boolean(initial.hasClipHost),
      clipOverflowY: initial.clipOverflowY ?? null,
    },
    value: { driftPx, minGap: round1(minGap), maxGap: round1(maxGap), growPx, clipOverflowY: initial.clipOverflowY ?? null },
    limit: limDrift,
    summary: clipOverflowOk
      ? `8 行换行并清空（增高 ${growPx}px），末行到输入区距离范围 [${round1(minGap)}, ${round1(maxGap)}]px，变化 ${driftPx}px（上限 ${limDrift}px，${gaps.length} 帧，clip=clip）`
      : `列表外层裁切容器缺失或 overflow-y 异常（存在=${Boolean(initial.hasClipHost)}，overflowY=${initial.clipOverflowY ?? "null"}，要求 clip）；间距变化 ${driftPx}px`,
    rerunCmd: "npm run experience:check -- --only E18",
  });
}

/** 在已打开的空草稿独立会话页面内执行 E18③（供独立 runE18Composer 与桌面/手机静态合包共用）。 */
export async function measureE18ComposerInApp({ cdp, device, limits }) {
  const readComposerMetrics = () =>
    cdp.eval(`(() => {
      const area = document.querySelector('[data-role="composer-area"]');
      const ed = document.querySelector(".ProseMirror, .prompt-editor");
      const s = window.__ux?.scroller?.();
      const pane = document.querySelector('.conversation-pane[data-pane-kind="main"]');
      // 阶段 3.6（3.6-9② / OPT-049 P-4a）：多保活槽并存时限定查询激活保活槽，防止命中第 0 号隐藏槽。
      const activeHost =
        pane?.querySelector('[data-engine="virtual-transcript"][data-keepalive-active="true"]') ||
        pane?.querySelector('[role="log"]')?.closest?.('[data-engine="virtual-transcript"]') ||
        null;
      const clipEl = activeHost?.querySelector('[data-role="virtual-transcript-clip"]') || null;
      const clipOverflowY = clipEl ? getComputedStyle(clipEl).overflowY : null;
      const cleaned = (ed?.innerText || "").replace(/\\u200b/g, "");
      const lines = cleaned.split(/\\r?\\n/).map(x => x.trim()).filter(Boolean).length;
      const off = s ? +(s.scrollHeight - s.clientHeight - s.scrollTop).toFixed(1) : 999;
      return {
        areaHeight: area ? Math.round(area.getBoundingClientRect().height * 10) / 10 : 0,
        lines,
        off,
        hasClipHost: Boolean(clipEl),
        clipOverflowY,
      };
    })()`);

  const initial = await readComposerMetrics();

  // 参照 OPT-042 checks.mjs A9：仅记录真正画到屏幕上的帧，跳过绘制后取样前组件再次修改的中间状态
  await cdp.eval(`(() => {
    const pane = document.querySelector('.conversation-pane[data-pane-kind="main"]');
    window.__e18GapActive = true;
    window.__e18Gaps = [];
    window.__e18Skipped = 0;
    window.__e18Missing = 0;
    window.__e18ChangedAfterFrame = false;
    const mo = new MutationObserver(() => { window.__e18ChangedAfterFrame = true; });
    if (pane) mo.observe(pane, { childList: true, characterData: true, subtree: true });
    window.__e18Mo = mo;
    const measure = () => {
      const s = window.__ux?.scroller?.();
      const area = document.querySelector('[data-role="composer-area"]');
      if (!s || !area) return NaN;
      const rows = [...s.querySelectorAll('[data-role="virtual-transcript-list"] > [data-index]')].filter(el => window.__ux.visible(el, s));
      if (!rows.length) return NaN;
      const last = rows.reduce((m, e) => (Number(e.dataset.index) > Number(m.dataset.index) ? e : m));
      return area.getBoundingClientRect().top - last.getBoundingClientRect().bottom;
    };
    const ch = new MessageChannel();
    ch.port1.onmessage = () => {
      if (!window.__e18GapActive) return;
      if (window.__e18ChangedAfterFrame) {
        window.__e18Skipped += 1;
        return;
      }
      const v = measure();
      if (!Number.isFinite(v)) {
        window.__e18Missing += 1;
        return;
      }
      window.__e18Gaps.push(Math.round(v * 10) / 10);
    };
    const loop = () => {
      if (!window.__e18GapActive) return;
      window.__e18ChangedAfterFrame = false;
      ch.port2.postMessage(0);
      requestAnimationFrame(loop);
    };
    requestAnimationFrame(loop);
    return 1;
  })()`);

  await sleep(160);
  await clickElement(cdp, [".ProseMirror", ".prompt-editor"]);
  await sleep(120);

  let peakLines = 0;
  let peakAreaHeight = initial.areaHeight;
  let clearedState = initial;

  for (let round = 0; round < 2; round += 1) {
    for (let i = 0; i < 8; i += 1) {
      await cdp.send("Input.insertText", { text: `第 ${i + 1} 行内容：验证输入区增高不播放平滑上移` });
      if (i < 7) {
        await sendComposerShortcut(cdp, { downType: "keyDown", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, modifiers: 8 });
      }
      await sleep(30);
    }
    await sleep(320);
    const grown = await readComposerMetrics();
    if (grown.lines > peakLines) peakLines = grown.lines;
    if (grown.areaHeight > peakAreaHeight) peakAreaHeight = grown.areaHeight;

    // 全选清空回 1 行
    await sendComposerShortcut(cdp, { key: "a", code: "KeyA", windowsVirtualKeyCode: 65, modifiers: 2 });
    await sendComposerShortcut(cdp, { key: "Backspace", code: "Backspace", windowsVirtualKeyCode: 8 });
    await sleep(320);
    clearedState = await readComposerMetrics();
  }

  const sampled = await cdp.eval(`(() => {
    window.__e18GapActive = false;
    window.__e18Mo?.disconnect?.();
    return {
      gaps: window.__e18Gaps || [],
      skipped: window.__e18Skipped || 0,
      missing: window.__e18Missing || 0,
      errors: window.__ux?.errors || [],
    };
  })()`);

  return buildE18ComposerResult({ device, initial, peakLines, peakAreaHeight, clearedState, sampled, limits });
}

/**
 * E18③：电脑和手机，会话空闲、停在底部，输入框换行到 8 行再清空，
 * 参照 OPT-042 checks.mjs A9 的绘制后取样法，逐帧核验最后一条消息到 [data-role="composer-area"] 顶边距离变化 ≤ 1.5px。
 */
export async function runE18Composer({ device, assetRoot, limits }) {
  const mobile = device === "手机";
  const app = await openWorkspaceApp({
    assetRoot,
    history: { [THREAD_ID]: buildHistory(12) },
    startThread: THREAD_ID,
    mobile,
    desktop: !mobile,
    width: mobile ? 390 : 1440,
    height: mobile ? 844 : 900,
    cpu: 1,
  });

  try {
    return [await measureE18ComposerInApp({ cdp: app.cdp, device, limits })];
  } finally {
    await app.close();
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const argv = process.argv.slice(2);
  const get = name => {
    const idx = argv.indexOf(`--${name}`);
    return idx >= 0 ? argv[idx + 1] : null;
  };
  const device = get("device") || "电脑";
  const assetRoot = get("assets") || "assets/harness";
  runE18Composer({ device, assetRoot, limits: { "E18.composerGapDriftPx": 1.5 } })
    .then(async results => {
      for (const r of results) console.log(`${r.id} ${r.target} ${r.device} ${r.status}  ${r.summary}`);
      await flushPendingBrowserUserDataDirs({ waitRetry: true });
      process.exit(results.every(r => r.status === "passed") ? 0 : results.some(r => r.status === "unmeasured") ? 2 : 1);
    })
    .catch(async err => {
      console.error(err?.stack || err);
      await flushPendingBrowserUserDataDirs({ waitRetry: true });
      process.exit(2);
    });
}
