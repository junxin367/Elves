// E2b：回答结束不跳动（① 等 600ms 再结束；② 写完立刻结束，只压过程步骤；③ AGY 拆两次结束隔 150ms）。
// E2b② 同步复用同一次回放产出 E23（*-steps 流式不闪）。

import { makeCheckResult } from "../probe.mjs";
import { SHORT_ANSWER, runRecordedTurnMetrics } from "../replay.mjs";
import { buildStreamNoFlickerResult } from "./turn-plain.mjs";

export async function runE2b({ variant, fixtureName, device, assetRoot, fixturesDir, limits, wantIds = null }) {
  const want = id => !wantIds || wantIds.has(id);
  const { metrics, errors } = await runRecordedTurnMetrics({
    fixtureName,
    device,
    assetRoot,
    fixturesDir,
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
    stallGapFrames: limits["E1.stallGapFrames"],
  });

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
