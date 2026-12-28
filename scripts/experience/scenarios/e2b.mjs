// E2b：回答结束不跳动（① 等 600ms 再结束；② 写完立刻结束，只压过程步骤；③ AGY 拆两次结束隔 150ms）。
// E2b② 同步复用同一次回放产出 E23（*-steps 流式不闪）。

import { makeCheckResult } from "../probe.mjs";
import {
  SHORT_ANSWER,
  backendOf,
  buildHistory,
  loadRecording,
  openWorkspaceApp,
  resolveFixturePath,
  runRecordedTurnInApp,
  runRecordedTurnMetrics,
  switchThreadInApp,
} from "../replay.mjs";
import { buildStreamNoFlickerResult } from "./turn-plain.mjs";

const BUNDLE_THREAD_IDS = ["th-conv-rich", "th-tools", "th-queued"];

function buildE2bTurnOptions(variant) {
  return {
    prepareOpts: {
      text: SHORT_ANSWER,
      splitEnd: variant === "E2b③" ? 150 : null,
    },
    playOpts: {
      speed: 4,
      speedScope: variant === "E2b②" ? "steps-only" : "all-before-end",
      endWaitMs: variant === "E2b①" ? 600 : variant === "E2b②" ? 0 : null,
      waitAnswerSettledBeforeEnd: variant === "E2b①",
    },
  };
}

function buildE2bVariantResults({ variant, fixtureName, device, metrics, errors, limits, wantIds }) {
  const want = id => !wantIds || wantIds.has(id);
  const out = [];
  if (want(variant)) {
    const minChars = Math.ceil((metrics.expectedVisibleAnswerChars || 0) * 0.95);
    const reasons = [];
    if (minChars <= 0 || (metrics.finalVisibleAnswerChars ?? 0) < minChars) {
      reasons.push(`最后画出来的正文字数 ${metrics.finalVisibleAnswerChars ?? 0} < 应有字数的 95%（${minChars}）`);
    }
    if (!metrics.preEndHasAnswerBlock) reasons.push("结束前一帧未看到正文块");
    if (!metrics.postEnd1sHasAnswerBlock) reasons.push("结束 1 秒后未看到正文块");
    if ((metrics.endMatchedAnswerBlockFrames ?? 0) < 10) {
      reasons.push(`结束前后仅 ${metrics.endMatchedAnswerBlockFrames ?? 0} 帧对上正文块（要求 ≥ 10 帧）`);
    }
    const preconditions = {
      finalVisibleAnswerChars: metrics.finalVisibleAnswerChars,
      expectedVisibleAnswerChars: metrics.expectedVisibleAnswerChars,
      preEndHasAnswerBlock: metrics.preEndHasAnswerBlock,
      postEnd1sHasAnswerBlock: metrics.postEnd1sHasAnswerBlock,
      endMatchedAnswerBlockFrames: metrics.endMatchedAnswerBlockFrames,
    };

    if (variant === "E2b①") {
      const movePx = Math.max(metrics.endMaxDownPx, metrics.endMaxUpPx);
      const lim = limits["E2b1.movePx"];
      out.push(
        makeCheckResult({
          id: variant,
          target: fixtureName,
          device,
          passed: movePx <= lim,
          errors,
          unmeasuredReasons: reasons,
          preconditions,
          value: movePx,
          limit: lim,
          summary: `结束位移 ↑${metrics.endMaxUpPx}px / ↓${metrics.endMaxDownPx}px，上限 ${lim}px`,
          rerunCmd: "npm run experience:check -- --only E2b",
        }),
      );
    } else {
      const prefix = variant === "E2b②" ? "E2b2" : "E2b3";
      const limDown = limits[`${prefix}.downPx`];
      const limUp = limits[`${prefix}.upPx`];
      const limBlank = limits[`${prefix}.blankPx`];
      const passed = metrics.endMaxDownPx <= limDown && metrics.endMaxUpPx <= limUp && metrics.endSettledBlankPx <= limBlank;
      out.push(
        makeCheckResult({
          id: variant,
          target: fixtureName,
          device,
          passed,
          errors,
          unmeasuredReasons: reasons,
          preconditions,
          value: { downPx: metrics.endMaxDownPx, upPx: metrics.endMaxUpPx, blankPx: metrics.endSettledBlankPx },
          limit: { downPx: limDown, upPx: limUp, blankPx: limBlank },
          summary: `结束 ↓${metrics.endMaxDownPx}px（上限 ${limDown}）、↑${metrics.endMaxUpPx}px（上限 ${limUp}）、1s后空白 ${metrics.endSettledBlankPx}px（上限 ${limBlank}）`,
          rerunCmd: "npm run experience:check -- --only E2b",
        }),
      );
    }
  }

  if (variant === "E2b②" && want("E23")) {
    out.push(buildStreamNoFlickerResult({ fixtureName, device, metrics, errors, limits }));
  }

  return out;
}

export async function runE2b({ variant, fixtureName, device, assetRoot, fixturesDir, limits, wantIds = null }) {
  const opts = buildE2bTurnOptions(variant);
  const { metrics, errors } = await runRecordedTurnMetrics({
    fixtureName,
    device,
    assetRoot,
    fixturesDir,
    ...opts,
    stallGapFrames: limits["E1.stallGapFrames"],
  });
  return buildE2bVariantResults({ variant, fixtureName, device, metrics, errors, limits, wantIds });
}

/** 验收修复（Neon P2 / 阶段 1 返工 F12）：同录制同端的 E2b 变体共用一个浏览器内不同独立会话，省去重复冷启浏览器且不减检查项。 */
export async function runE2bBundle({ fixtureName, device, entries, assetRoot, fixturesDir, limits }) {
  if (!entries.length) return [];
  if (entries.length === 1) {
    return runE2b({ variant: entries[0].variant, fixtureName, device, assetRoot, fixturesDir, limits, wantIds: entries[0].wantIds });
  }
  const mobile = device === "手机";
  const raw = loadRecording(resolveFixturePath(fixturesDir, fixtureName));
  const backend = backendOf(raw.threadId);
  const historyMap = {};
  const threadIds = entries.map((_, idx) => BUNDLE_THREAD_IDS[idx]);
  for (let i = 0; i < threadIds.length; i += 1) {
    historyMap[threadIds[i]] = buildHistory(12, { prefix: `e2b${i}` });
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
      for (const tid of threadIds) {
        if (threads[tid]) threads[tid] = { ...threads[tid], backend, instanceId: `${backend}:local` };
      }
      return { threads };
    },
  });

  try {
    const out = [];
    for (let i = 0; i < entries.length; i += 1) {
      const { variant, wantIds } = entries[i];
      const tid = threadIds[i];
      if (i > 0) await switchThreadInApp(app.cdp, tid, 200);
      const opts = buildE2bTurnOptions(variant);
      const { metrics, errors } = await runRecordedTurnInApp({
        app,
        raw,
        threadId: tid,
        baseHistory: historyMap[tid],
        turnId: `live-e2b-${i}`,
        ...opts,
        stallGapFrames: limits["E1.stallGapFrames"],
      });
      out.push(...buildE2bVariantResults({ variant, fixtureName, device, metrics, errors, limits, wantIds }));
    }
    return out;
  } finally {
    await app.close();
  }
}
