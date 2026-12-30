// E1（出字节奏、不停顿、不拖延）、E2a（首字不下移）、E3（代码即时稳定上色、结束不重建）、
// E11（单段回答重算组件总数）、E21（表格和行内代码不露原始符号）、E23（流式正文不闪）。
// 一次回放同时产出多个检查项，减少浏览器启动开销。

import { makeCheckResult } from "../probe.mjs";
import {
  PLAIN_ANSWER,
  backendOf,
  buildHistory,
  loadRecording,
  openWorkspaceApp,
  resolveFixturePath,
  runRecordedTurnInApp,
  runRecordedTurnMetrics,
  switchThreadInApp,
} from "../replay.mjs";
import { measureE13AfterPlayback } from "./e13.mjs";
import { E16_SAMPLE_ANSWER_OPACITY_FN, analyzeE16FadeFrames, buildE16Result } from "./e16.mjs";
import { buildE18PlainResult } from "./e18.mjs";
import { E21_SAMPLE_ROW_FN_SOURCE, buildE21Result } from "./e21.mjs";
import { beginA4MobileStreamWatch, finishA4MobileStreamWatch } from "./e22.mjs";

async function runSinglePlayback({
  fixtureName,
  device,
  assetRoot,
  fixturesDir,
  noThought = false,
  plainText = false,
  trackCodeColor = false,
  trackRawSymbols = false,
  trackFade = false,
  extraHistory = null,
  beforePlay = null,
  afterStop = null,
  speed = 1,
  speedScope = "all-before-end",
  stallGapFrames = 6,
}) {
  return runRecordedTurnMetrics({
    fixtureName,
    device,
    assetRoot,
    fixturesDir,
    extraHistory,
    beforePlay,
    afterStop,
    prepareOpts: { noThought, text: plainText ? PLAIN_ANSWER : null },
    playOpts: { speed, speedScope, stopAtEnd: plainText },
    trackCodeColor,
    rawSymbolsSamplerSource: trackRawSymbols ? E21_SAMPLE_ROW_FN_SOURCE : null,
    fadeSamplerSource: trackFade ? E16_SAMPLE_ANSWER_OPACITY_FN : null,
    postEndWaitMs: plainText ? 200 : 1600,
    stallGapFrames,
    plainMode: plainText,
  });
}

function collectAnswerLengthReason(metrics, label = "正文") {
  const minChars = Math.ceil((metrics.expectedVisibleAnswerChars || 0) * 0.95);
  if (minChars <= 0 || (metrics.finalVisibleAnswerChars ?? 0) < minChars) {
    return `最后画出来的${label}字数 ${metrics.finalVisibleAnswerChars ?? 0} < 应有字数的 95%（${minChars}）`;
  }
  return null;
}

/** T2 / E23（录制 12 项共用）：从开始出字到结束 1 秒后，正文整段消失 0 帧且单帧可见字数降幅 ≤ 10%。 */
export function buildStreamNoFlickerResult({ fixtureName, device, metrics, errors, limits }) {
  const e23 = metrics.e23 || {
    frameCount: 0,
    startVisible: false,
    endVisible: false,
    blankFrames: 0,
    maxDropPct: 0,
    dropOver10Count: 0,
    peakVisibleChars: 0,
  };
  const minPeakChars = Math.ceil((metrics.expectedVisibleAnswerChars || 0) * 0.95);
  const reasons = [];
  if (e23.frameCount < 20) {
    reasons.push(`仅量到 ${e23.frameCount} 帧（要求 ≥ 20 帧）`);
  }
  if (!e23.startVisible) {
    reasons.push("开始出字时看不到正文内容");
  }
  if (!e23.endVisible) {
    reasons.push("结束 1 秒后看不到正文内容");
  }
  if (minPeakChars <= 0 || (e23.peakVisibleChars ?? 0) < minPeakChars) {
    reasons.push(`正文峰值可见字数 ${e23.peakVisibleChars ?? 0} < 应有字数的 95%（${minPeakChars}）`);
  }
  const limBlank = limits["E23.streamBlankFrames"];
  const limDrop = limits["E23.streamMaxDropPct"];
  const passed = e23.blankFrames <= limBlank && e23.maxDropPct <= limDrop;
  return makeCheckResult({
    id: "E23",
    target: fixtureName,
    device,
    passed,
    errors,
    unmeasuredReasons: reasons,
    preconditions: {
      frameCount: e23.frameCount,
      startVisible: e23.startVisible,
      endVisible: e23.endVisible,
      peakVisibleChars: e23.peakVisibleChars,
      expectedVisibleAnswerChars: metrics.expectedVisibleAnswerChars,
    },
    value: { blankFrames: e23.blankFrames, maxDropPct: e23.maxDropPct, dropOver10Count: e23.dropOver10Count },
    limit: { blankFrames: limBlank, maxDropPct: limDrop },
    summary: `正文整段消失 ${e23.blankFrames} 帧（上限 ${limBlank}），单帧可见字数最多减少 ${e23.maxDropPct}%（上限 ${limDrop}%）`,
    rerunCmd: "npm run experience:check -- --only E23",
  });
}

export function collectE1PreconditionReasons(metrics, lagMetrics) {
  const reasons = [];
  const paceLenReason = collectAnswerLengthReason(metrics, "正文");
  if (paceLenReason) reasons.push(paceLenReason);
  if ((metrics.typingNewCharFrames ?? 0) < 20) {
    reasons.push(`出字期间仅 ${metrics.typingNewCharFrames ?? 0} 帧出现新字（要求 ≥ 20 帧）`);
  }
  if (lagMetrics) {
    const lagLenReason = collectAnswerLengthReason(lagMetrics, "纯文字正文");
    if (lagLenReason) reasons.push(lagLenReason);
    if ((lagMetrics.typingNewCharFrames ?? 0) < 20) {
      reasons.push(`纯文字延迟回放仅 ${lagMetrics.typingNewCharFrames ?? 0} 帧出现新字（要求 ≥ 20 帧）`);
    }
  }
  return reasons;
}

function buildE2aResult({ target, device, metrics, errors, limits }) {
  const reasons = [];
  if (!metrics.sawThinkingRow) reasons.push("“正在思考”那一行未出现过");
  if (!metrics.sawFirstAnswerChar) reasons.push("正文第一个字未出现过");
  if ((metrics.switchTransitionMatchedBlocks ?? 0) < 1) {
    reasons.push(`切换前后两帧仅对上 ${metrics.switchTransitionMatchedBlocks ?? 0} 个块（要求 ≥ 1）`);
  }
  const lim = limits["E2a.downPx"];
  return makeCheckResult({
    id: "E2a",
    target,
    device,
    passed: metrics.typingMaxDownPx <= lim,
    errors,
    unmeasuredReasons: reasons,
    preconditions: {
      sawThinkingRow: metrics.sawThinkingRow,
      sawFirstAnswerChar: metrics.sawFirstAnswerChar,
      switchTransitionMatchedBlocks: metrics.switchTransitionMatchedBlocks,
    },
    value: metrics.typingMaxDownPx,
    limit: lim,
    summary: `首字下移 ${metrics.typingMaxDownPx}px，上限 ${lim}px`,
    rerunCmd: "npm run experience:check -- --only E2a",
  });
}

export function evaluateE1(metrics, lagMetrics, limits) {
  const medLimit = Math.max(limits["E1.jumpMedianMin"], limits["E1.jumpMedianArrivalMult"] * metrics.arrivalPerFrame);
  const p95Limit = Math.max(limits["E1.jumpP95Min"], limits["E1.jumpP95ArrivalMult"] * metrics.arrivalPerFrame);
  const stallLimit = limits["E1.stallRatioPct"];
  const lagMedLimit = limits["E1.lagMedianMs"];
  const lagP95Limit = limits["E1.lagP95Ms"];

  const unmeasuredReasons = collectE1PreconditionReasons(metrics, lagMetrics);
  const okPace = metrics.jumpMedian <= medLimit && metrics.jumpP95 <= p95Limit;
  const okStall = metrics.stallRatioPct <= stallLimit;
  const okLag = !lagMetrics || (lagMetrics.lagMedianMs <= lagMedLimit && lagMetrics.lagP95Ms <= lagP95Limit);
  const passed = unmeasuredReasons.length === 0 && okPace && okStall && okLag;
  const lagPart = lagMetrics ? `；延迟中位 ${lagMetrics.lagMedianMs}ms/P95 ${lagMetrics.lagP95Ms}ms（上限 ${lagMedLimit}/${lagP95Limit}ms）` : "";
  return {
    passed,
    unmeasuredReasons,
    preconditions: {
      finalVisibleAnswerChars: metrics.finalVisibleAnswerChars,
      expectedVisibleAnswerChars: metrics.expectedVisibleAnswerChars,
      typingNewCharFrames: metrics.typingNewCharFrames,
      lagFinalVisibleAnswerChars: lagMetrics?.finalVisibleAnswerChars ?? null,
      lagExpectedVisibleAnswerChars: lagMetrics?.expectedVisibleAnswerChars ?? null,
      lagTypingNewCharFrames: lagMetrics?.typingNewCharFrames ?? null,
    },
    value: {
      jumpMedian: metrics.jumpMedian,
      jumpP95: metrics.jumpP95,
      arrivalPerFrame: metrics.arrivalPerFrame,
      stallRatioPct: metrics.stallRatioPct,
      lagMedianMs: lagMetrics?.lagMedianMs ?? null,
      lagP95Ms: lagMetrics?.lagP95Ms ?? null,
    },
    limit: {
      jumpMedian: +medLimit.toFixed(1),
      jumpP95: +p95Limit.toFixed(1),
      stallRatioPct: stallLimit,
      lagMedianMs: lagMedLimit,
      lagP95Ms: lagP95Limit,
    },
    summary: `每帧 ${metrics.jumpMedian}/${metrics.jumpP95} 字（上限 ${medLimit.toFixed(1)}/${p95Limit.toFixed(1)}），停顿 ${metrics.stallRatioPct}%（上限 ${stallLimit}%）${lagPart}`,
  };
}

export async function runPlainBundle({ fixtureName, device, assetRoot, fixturesDir, limits, wantIds }) {
  const want = id => !wantIds || wantIds.has(id);
  const trackCodeColor = want("E3");
  const trackRawSymbols = want("E21") && fixtureName.endsWith("-plain");
  const trackFade = want("E16") && device === "电脑" && fixtureName.endsWith("-plain");
  const wantE13 = want("E13") && fixtureName.endsWith("-plain");
  const wantE22A4 = Boolean(wantIds?.has("E22_A4")) && device === "手机" && fixtureName === "agy-plain";
  let a4Watch = null;
  const { metrics, frames, marks, errors, afterStopResult } = await runSinglePlayback({
    fixtureName,
    device,
    assetRoot,
    fixturesDir,
    trackCodeColor,
    trackRawSymbols,
    trackFade,
    extraHistory: wantE13 ? { "th-tools": buildHistory(3, { prefix: "b" }) } : null,
    beforePlay: wantE22A4
      ? async ({ app }) => {
          a4Watch = await beginA4MobileStreamWatch({ cdp: app.cdp, limits });
        }
      : null,
    afterStop:
      wantE22A4 || wantE13
        ? async ({ app, prepared, baseHistory, threadId }) => {
            // R35-2：先在 390×844 原视口完成 A4 采样，再执行会扩高 3000px 与 Page.reload 的 measureE13AfterPlayback
            const a4Result = wantE22A4
              ? await finishA4MobileStreamWatch({
                  cdp: app.cdp,
                  before: a4Watch?.before ?? null,
                  reasons: a4Watch?.reasons ?? ["未启动 E22 A4 流式监听"],
                  answerIds: prepared.ids,
                  expectedAnswer: prepared.answer,
                  limits,
                  waitMs: 0,
                })
              : null;
            const e13Result = wantE13
              ? await measureE13AfterPlayback({
                  app,
                  prepared,
                  baseHistory,
                  threadId,
                  otherThreadId: "th-tools",
                  fixtureName,
                  device,
                  limits,
                  expandViewportTo3000: true,
                })
              : null;
            return { a4Result, e13Result };
          }
        : null,
    stallGapFrames: limits["E1.stallGapFrames"],
  });

  const out = [];
  if (want("E1")) {
    const ev = evaluateE1(metrics, null, limits);
    out.push({
      id: "E1_PACE",
      target: fixtureName,
      device,
      passed: ev.passed && errors.length === 0,
      metrics,
      errors,
    });
  }

  if (want("E2a") && fixtureName.endsWith("-plain")) {
    out.push(buildE2aResult({ target: fixtureName, device, metrics, errors, limits }));
  }

  if (want("E3") && fixtureName.endsWith("-plain")) {
    const limLag = limits["E3.lagP95Frames"];
    const limRev = limits["E3.reverted"];
    const limReb = limits["E3.rebuilt"];
    const reasons = metrics.codeLineCount === 13 ? [] : [`仅测到 ${metrics.codeLineCount} 行代码（要求正好 13 行）`];
    const okRev = metrics.codeRevertedCount <= limRev;
    const okReb = metrics.endRebuiltBlocks <= limReb;
    const okLag = metrics.codeLagP95Frames <= limLag;
    const passed = okRev && okReb && okLag;
    // 检查项第 3 节：只有上色快慢允许首轮失败后重跑一次；已上色掉色、正文重建或页面报错失败不重跑
    const onlyLagFailed = reasons.length === 0 && !passed && okRev && okReb && errors.length === 0;
    out.push(
      makeCheckResult({
        id: "E3",
        target: fixtureName,
        device,
        passed,
        errors,
        retryable: onlyLagFailed,
        unmeasuredReasons: reasons,
        preconditions: { codeLineCount: metrics.codeLineCount },
        value: {
          reverted: metrics.codeRevertedCount,
          rebuilt: metrics.endRebuiltBlocks,
          lagP95Frames: metrics.codeLagP95Frames,
          lines: metrics.codeLineCount,
        },
        limit: { reverted: limRev, rebuilt: limReb, lagP95Frames: limLag },
        summary: `掉色 ${metrics.codeRevertedCount} 次、重建 ${metrics.endRebuiltBlocks} 块、上色 P95 晚 ${metrics.codeLagP95Frames} 帧（上限 ${limRev}/${limReb}/${limLag} 帧）`,
        rerunCmd: "npm run experience:check -- --only E3",
      }),
    );
  }

  if (want("E11") && device === "电脑" && fixtureName.endsWith("-plain")) {
    const key = `E11.answer.${fixtureName}`;
    const lim = limits[key];
    const reasons = [];
    if (!metrics.commitHookWorked) {
      reasons.push("React 提交计数钩子未工作（页面加载以来未数出任何组件提交）");
    }
    if (!(metrics.answerRecomputeTotal > 0)) {
      reasons.push(`本次回答重算组件总数为 ${metrics.answerRecomputeTotal}（要求 > 0）`);
    }
    const lenReason = collectAnswerLengthReason(metrics, "正文");
    if (lenReason) reasons.push(lenReason);
    out.push(
      makeCheckResult({
        id: "E11",
        target: fixtureName,
        device,
        passed: metrics.answerRecomputeTotal <= lim,
        errors,
        unmeasuredReasons: reasons,
        preconditions: {
          commitHookWorked: metrics.commitHookWorked,
          totalPositive: metrics.answerRecomputeTotal > 0,
          finalVisibleAnswerChars: metrics.finalVisibleAnswerChars,
          expectedVisibleAnswerChars: metrics.expectedVisibleAnswerChars,
        },
        value: metrics.answerRecomputeTotal,
        limit: lim,
        summary: `回答重算 ${metrics.answerRecomputeTotal} 个组件（${metrics.answerCommitCount} 次提交），上限 ${lim}`,
        rerunCmd: "npm run experience:check -- --only E11",
      }),
    );
  }

  if (want("E16") && device === "电脑" && fixtureName.endsWith("-plain")) {
    const endMarkT = marks?.find(m => m[0] === "结束")?.[1] ?? null;
    const fadeMetrics = analyzeE16FadeFrames(
      frames.map(f => ({ t: f.now ?? f.t, fade: f.fade ?? null })),
      { endMarkT },
    );
    out.push(buildE16Result({ fixtureName, device, normalMetrics: fadeMetrics, errors, limits }));
  }

  if (want("E18①") && device === "电脑" && fixtureName.endsWith("-plain")) {
    out.push(
      buildE18PlainResult({
        fixtureName,
        device,
        frames,
        marks,
        finalVisibleAnswerChars: metrics.finalVisibleAnswerChars,
        expectedVisibleAnswerChars: metrics.expectedVisibleAnswerChars,
        errors,
        limits,
      }),
    );
  }

  if (want("E21") && fixtureName.endsWith("-plain")) {
    out.push(
      buildE21Result({
        fixtureName,
        device,
        frames,
        finalVisibleAnswerChars: metrics.finalVisibleAnswerChars,
        expectedVisibleAnswerChars: metrics.expectedVisibleAnswerChars,
        errors,
        limits,
      }),
    );
  }

  if (want("E23") && fixtureName.endsWith("-plain")) {
    out.push(buildStreamNoFlickerResult({ fixtureName, device, metrics, errors, limits }));
  }

  if (wantE22A4 && afterStopResult?.a4Result) {
    out.push(afterStopResult.a4Result);
  }

  if (wantE13 && afterStopResult?.e13Result) {
    out.push(afterStopResult.e13Result);
  }

  return out;
}

export async function runPlainLagE1({ fixtureName, device, assetRoot, fixturesDir, limits }) {
  const { metrics, errors } = await runSinglePlayback({
    fixtureName,
    device,
    assetRoot,
    fixturesDir,
    plainText: true,
    speed: fixtureName.endsWith("-steps") ? 4 : 1,
    speedScope: "steps-only",
    stallGapFrames: limits["E1.stallGapFrames"],
  });
  return [
    {
      id: "E1_LAG",
      target: fixtureName,
      device,
      metrics,
      errors,
    },
  ];
}

/** 验收修复（Neon P2 / 阶段 1 返工 F12）：同端多份 E1③ 纯文字延迟回放共用同一浏览器内不同独立会话，省去重复冷启浏览器。 */
export async function runPlainLagBundle({ fixtures, device, assetRoot, fixturesDir, limits }) {
  if (!fixtures.length) return [];
  if (fixtures.length === 1) {
    return runPlainLagE1({ fixtureName: fixtures[0], device, assetRoot, fixturesDir, limits });
  }
  const mobile = device === "手机";
  const threadIds = ["th-conv-rich", "th-tools", "th-queued", "th-approvals"].slice(0, fixtures.length);
  const rawList = fixtures.map(name => loadRecording(resolveFixturePath(fixturesDir, name)));
  const historyMap = {};
  for (let i = 0; i < threadIds.length; i += 1) {
    historyMap[threadIds[i]] = buildHistory(12, { prefix: `lag${i}` });
  }
  const app = await openWorkspaceApp({
    assetRoot,
    history: historyMap,
    startThread: threadIds[0],
    mobile,
    desktop: !mobile,
    width: mobile ? 390 : 1440,
    height: mobile ? 844 : 1000,
    cpu: 1,
    patchState: base => {
      const threads = { ...base.threads };
      for (let i = 0; i < threadIds.length; i += 1) {
        const tid = threadIds[i];
        const backend = backendOf(rawList[i].threadId);
        if (threads[tid]) threads[tid] = { ...threads[tid], backend, instanceId: `${backend}:local` };
      }
      return { threads };
    },
  });

  try {
    const out = [];
    for (let i = 0; i < fixtures.length; i += 1) {
      const fixtureName = fixtures[i];
      const tid = threadIds[i];
      if (i > 0) await switchThreadInApp(app.cdp, tid, 200);
      const { metrics, errors } = await runRecordedTurnInApp({
        app,
        raw: rawList[i],
        threadId: tid,
        baseHistory: historyMap[tid],
        turnId: `live-lag-${i}`,
        prepareOpts: { text: PLAIN_ANSWER },
        playOpts: { speed: fixtureName.endsWith("-steps") ? 4 : 1, speedScope: "steps-only", stopAtEnd: true },
        postEndWaitMs: 200,
        stallGapFrames: limits["E1.stallGapFrames"],
        plainMode: true,
      });
      out.push({ id: "E1_LAG", target: fixtureName, device, metrics, errors });
    }
    return out;
  } finally {
    await app.close();
  }
}

export async function runAgyNoThoughtE2a({ device, assetRoot, fixturesDir, limits }) {
  const { metrics, errors } = await runSinglePlayback({
    fixtureName: "agy-plain",
    device,
    assetRoot,
    fixturesDir,
    noThought: true,
    stallGapFrames: limits["E1.stallGapFrames"],
  });
  return [buildE2aResult({ target: "agy-plain-no-thought", device, metrics, errors, limits })];
}
