// E2b：回答结束不跳动（① 等 600ms 再结束；② 写完立刻结束，只压过程步骤；③ AGY 拆两次结束隔 150ms）。
// E2b② 同步复用同一次回放产出 E23（*-steps 流式不闪）。

import { makeCheckResult, round1 } from "../probe.mjs";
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
import { buildE18CollapseResult } from "./e18.mjs";
import { buildStreamNoFlickerResult } from "./turn-plain.mjs";

/** 验收加固（Neon #2）：换参照为输入区顶边后，endSettledBlankPx < 0 代表末行被输入区遮挡，必须判定不通过并输出遮挡像素。 */
export function evaluateE2bSettledBlank(endSettledBlankPx, limBlank) {
  const ok = endSettledBlankPx >= 0 && endSettledBlankPx <= limBlank;
  const summary =
    endSettledBlankPx < 0
      ? `1s后被输入区遮挡 ${round1(-endSettledBlankPx)}px（blankPx=${endSettledBlankPx}px < 0）`
      : `1s后空白 ${endSettledBlankPx}px（上限 ${limBlank}）`;
  return { ok, summary };
}

const BUNDLE_THREAD_IDS = ["th-conv-rich", "th-tools", "th-queued"];

const MID_GAP_SAMPLER_START = `(() => {
  const shown = el => el.checkVisibility({ visibilityProperty: true, opacityProperty: true }) && el.getBoundingClientRect().height > 1;
  const textBox = el => {
    let top = 1e9, bottom = -1e9;
    const w = document.createTreeWalker(el, 4);
    while (w.nextNode()) {
      const n = w.currentNode;
      if (!n.data.trim() || !n.parentElement.checkVisibility({ visibilityProperty: true })) continue;
      const g = document.createRange();
      g.selectNodeContents(n);
      for (const r of g.getClientRects()) {
        if (r.height > 1) {
          top = Math.min(top, r.top);
          bottom = Math.max(bottom, r.bottom);
        }
      }
    }
    return top < 1e9 ? [top, bottom] : null;
  };
  const read = () => {
    const s = window.__ux.scroller();
    const rows = [];
    if (!s) return rows;
    const users = [...s.querySelectorAll('[data-message-role="user"]')].filter(shown);
    const last = users.at(-1);
    let base = "", n = {};
    for (const el of s.querySelectorAll('[data-message-role="user"], details > summary, div.thinking-group, article[data-message-role="assistant"] .markdown, [data-role="turn-end-note"], [data-role="compaction-row"], [data-role="transcript-event-row"]')) {
      if (last && el !== last && !(last.compareDocumentPosition(el) & 4)) continue;
      if (el.classList.contains("markdown") && el.parentElement.closest(".markdown")) continue;
      const role = el.getAttribute("data-role") || "";
      const isEvent = role === "turn-end-note" || role === "compaction-row" || role === "transcript-event-row";
      if (role === "transcript-event-row" && el.parentElement?.closest('[data-role="compaction-row"]')) continue;
      if (!shown(el)) continue;
      const t = textBox(el);
      if (!t) continue;
      const isUser = el.getAttribute("data-message-role") === "user";
      const isText = el.classList.contains("markdown");
      const host = el.tagName === "SUMMARY" ? el.parentElement : role === "turn-end-note" ? el.parentElement : el;
      const isSummary = host.classList.contains("activity-group");
      if (el.tagName === "SUMMARY" && !isSummary && host.parentElement.closest("details.command-group")) continue;
      const kind = isUser ? "用户消息" : isText ? "正文" : isEvent ? "提示行" : isSummary ? "摘要行" : "步骤行";
      if (isUser) { base = "用户" + el.getAttribute("data-item-id"); n = {}; }
      else if (isText) { base = el.closest("article").getAttribute("data-item-id"); n = {}; }
      else n[kind] = (n[kind] ?? -1) + 1;
      const b = (isUser || isText || isSummary ? el : host).getBoundingClientRect();
      const cs = getComputedStyle(el);
      rows.push({
        key: isUser || isText ? base : base + "|" + kind + n[kind],
        kind,
        top: t[0],
        bottom: t[1],
        label: el.textContent.replace(/\\s+/g, " ").trim().slice(0, 14),
        len: isText ? el.textContent.length : 0,
        style: isText ? [b.width.toFixed(1), cs.fontSize, cs.lineHeight].join("/") : "",
      });
    }
    return rows;
  };
  window.__e2bMidGap = [];
  window.__e2bMidGapOn = true;
  const t0 = performance.now();
  const tick = () => {
    if (!window.__e2bMidGapOn) return;
    window.__e2bMidGap.push([Math.round(performance.now() - t0), read()]);
    requestAnimationFrame(tick);
  };
  requestAnimationFrame(tick);
  return 1;
})()`;

export function analyzeMidTurnGap(allFrames, { requireActivity = false } = {}) {
  if (!Array.isArray(allFrames) || !allFrames.length) {
    return {
      unmeasured: "中途间距采样未拿到帧",
      maxShiftPx: 0,
      styleChanges: 0,
      detail: "",
      validFrames: 0,
      comparedPairs: 0,
      hasSummary: false,
      hasStep: false,
    };
  }
  const firstKey = allFrames[0]?.[1]?.[0]?.key;
  const frames = allFrames.filter(f => f[1].length && f[1][0].key !== firstKey);
  const hasAnswer = frames.some(f => f[1].some(r => r.kind === "正文"));
  const hasSummary = frames.some(f => f[1].some(r => r.kind === "摘要行"));
  const hasStep = frames.some(f => f[1].some(r => r.kind === "步骤行"));
  if (frames.length < 30 || !hasAnswer) {
    return {
      unmeasured: `中途间距有效帧仅 ${frames.length} 帧（含正文=${hasAnswer}）`,
      maxShiftPx: 0,
      styleChanges: 0,
      detail: "",
      validFrames: frames.length,
      comparedPairs: 0,
      hasSummary,
      hasStep,
    };
  }
  // 验收修复（Neon P2）：*-steps 录制必须真实采到“摘要行”与“步骤行”，否则说明 DOM 选择器失效，必须判为没测到而非静默报 0px 通过。
  if (requireActivity && (!hasSummary || !hasStep)) {
    return {
      unmeasured: `中途间距采样缺失过程元素（摘要行=${hasSummary}，步骤行=${hasStep}，选择器可能已失效）`,
      maxShiftPx: 0,
      styleChanges: 0,
      detail: "",
      validFrames: frames.length,
      comparedPairs: 0,
      hasSummary,
      hasStep,
    };
  }
  let settled = frames.length;
  while (settled > 0 && frames[settled - 1][1].some(r => r.kind === "摘要行" && r.label.startsWith("用时"))) settled -= 1;
  const doneAt = frames[settled]?.[0] ?? Infinity;
  let maxShiftPx = 0;
  let firstShiftText = "";
  let comparedPairs = 0;
  const styleChanges = [];
  for (let i = 1; i < frames.length; i += 1) {
    const [t, rows] = frames[i];
    if (t >= doneAt) break;
    const before = frames[i - 1][1];
    for (let k = 1; k < rows.length; k += 1) {
      const cur = rows[k];
      const above = rows[k - 1];
      const at = before.findIndex(r => r.key === cur.key);
      if (at < 1) continue;
      const old = before[at];
      const oldAbove = before[at - 1];
      if (cur.len > 0 && cur.len === old.len && (cur.style !== old.style || Math.abs(cur.bottom - cur.top - (old.bottom - old.top)) > 1)) {
        styleChanges.push(`${old.style}→${cur.style}`);
      }
      const same = oldAbove.key === above.key;
      const ref = same ? [above, oldAbove] : cur.kind === "正文" && oldAbove.kind === "用户消息" ? [rows[0], before[0]] : null;
      if (!ref) continue;
      comparedPairs += 1;
      const d = Math.abs(+(cur.top - ref[0].bottom - (old.top - ref[1].bottom)).toFixed(1));
      if (d > 1 && d > maxShiftPx) {
        maxShiftPx = d;
        firstShiftText = `${ref[0].label}（${ref[0].kind}）→${cur.label}（${cur.kind}）位移 ${d}px`;
      }
    }
  }
  if (comparedPairs === 0) {
    return {
      unmeasured: "中途间距采样未执行任何结束前相邻行比较（可能采样晚于轮次结束）",
      maxShiftPx: 0,
      styleChanges: 0,
      detail: "",
      validFrames: frames.length,
      comparedPairs: 0,
      hasSummary,
      hasStep,
    };
  }
  const detail = [firstShiftText, styleChanges[0] ? `正文宽/字号/行高变化 ${styleChanges[0]}` : ""].filter(Boolean).join("；");
  return { unmeasured: null, maxShiftPx, styleChanges: styleChanges.length, detail, validFrames: frames.length, comparedPairs, hasSummary, hasStep };
}

function buildE2bTurnOptions(variant) {
  return {
    prepareOpts: {
      text: SHORT_ANSWER,
      splitEnd: variant === "E2b③" ? 150 : null,
    },
    playOpts: {
      speed: 4,
      // 与检查项.md 第 2 节为 E2b② 说明的成因一致：E2b③ 也不等待出字结束即发 item/completed + 150ms 后 turn/completed，
      // 若把正文也压到 4× 速度，接上阶段 3 的 WAAPI 平滑上移后并发编译造成单次 83ms 卡顿帧时会按 4× 速率合并放出 >60px 误报；
      // 改为与 E2b② 一致的 steps-only（正文按真实录制 1× 速度播放），判断条件、上限、splitEnd=150 与观察时间保持完全不变。
      speedScope: variant === "E2b①" ? "all-before-end" : "steps-only",
      endWaitMs: variant === "E2b①" ? 600 : variant === "E2b②" ? 0 : null,
      waitAnswerSettledBeforeEnd: variant === "E2b①",
    },
  };
}

function buildE2bVariantResults({ variant, fixtureName, device, metrics, frames, marks, answerIds, errors, limits, wantIds }) {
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
      // 阶段 3（A3-1）+ 验收修复（Neon P1 / Carbon #1）：E2b① 避开 400ms 平滑上移尾巴用 endSettledMaxUpPx，向下回跳仍从结束时刻全段严查。
      const upPx = metrics.endSettledMaxUpPx ?? metrics.endMaxUpPx;
      const movePx = Math.max(metrics.endMaxDownPx, upPx);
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
          summary: `结束位移 ↑${upPx}px / ↓${metrics.endMaxDownPx}px，上限 ${lim}px`,
          rerunCmd: "npm run experience:check -- --only E2b",
        }),
      );
    } else {
      const prefix = variant === "E2b②" ? "E2b2" : "E2b3";
      const limDown = limits[`${prefix}.downPx`];
      const limUp = limits[`${prefix}.upPx`];
      const limBlank = limits[`${prefix}.blankPx`];
      const limMidShift = variant === "E2b②" ? limits["E2b2.midShiftPx"] : null;
      const limMidStyle = variant === "E2b②" ? limits["E2b2.midStyleChanges"] : null;
      const midGap = variant === "E2b②" ? metrics.midGap : null;
      if (metrics.endSettledHasComposerArea === false) {
        reasons.push('缺少可见的 [data-role="composer-area"] 输入区参照，无法验证末行到输入区空白');
      }
      if (midGap?.unmeasured) reasons.push(midGap.unmeasured);
      if (variant === "E2b②" && (typeof limMidShift !== "number" || typeof limMidStyle !== "number")) {
        reasons.push("缺少有效的上限配置 E2b2.midShiftPx / E2b2.midStyleChanges");
      }
      const midGapOk =
        !midGap ||
        (typeof limMidShift === "number" && typeof limMidStyle === "number" && midGap.maxShiftPx <= limMidShift && midGap.styleChanges <= limMidStyle);
      const { ok: blankOk, summary: blankSummary } = evaluateE2bSettledBlank(metrics.endSettledBlankPx, limBlank);
      const passed = metrics.endMaxDownPx <= limDown && metrics.endMaxUpPx <= limUp && blankOk && midGapOk;
      const midSummary = midGap ? `、中途位移 ${midGap.maxShiftPx}px/字号变 ${midGap.styleChanges} 次` : "";
      const fullPreconditions = midGap
        ? {
            ...preconditions,
            midGapFrames: midGap.validFrames,
            midGapComparedPairs: midGap.comparedPairs,
            midGapHasSummary: midGap.hasSummary,
            midGapHasStep: midGap.hasStep,
          }
        : preconditions;
      out.push(
        makeCheckResult({
          id: variant,
          target: fixtureName,
          device,
          passed,
          errors,
          unmeasuredReasons: reasons,
          preconditions: fullPreconditions,
          value: {
            downPx: metrics.endMaxDownPx,
            upPx: metrics.endMaxUpPx,
            blankPx: metrics.endSettledBlankPx,
            ...(midGap ? { midShiftPx: midGap.maxShiftPx, midStyleChanges: midGap.styleChanges } : {}),
          },
          limit: { downPx: limDown, upPx: limUp, blankPx: limBlank, ...(midGap ? { midShiftPx: limMidShift, midStyleChanges: limMidStyle } : {}) },
          summary: `结束 ↓${metrics.endMaxDownPx}px（上限 ${limDown}）、↑${metrics.endMaxUpPx}px（上限 ${limUp}）、${blankSummary}${midSummary}`,
          details: midGap?.detail ? [midGap.detail] : undefined,
          rerunCmd: "npm run experience:check -- --only E2b",
        }),
      );
    }
  }

  if (variant === "E2b②" && want("E23")) {
    out.push(buildStreamNoFlickerResult({ fixtureName, device, metrics, errors, limits }));
  }

  if (variant === "E2b②" && want("E18②") && fixtureName === "codex-steps" && device === "电脑") {
    out.push(
      buildE18CollapseResult({
        fixtureName,
        device,
        frames,
        marks,
        answerIds,
        finalVisibleAnswerChars: metrics.finalVisibleAnswerChars,
        expectedVisibleAnswerChars: metrics.expectedVisibleAnswerChars,
        errors,
        limits,
      }),
    );
  }

  return out;
}

export async function runE2b({ variant, fixtureName, device, assetRoot, fixturesDir, limits, wantIds = null }) {
  const opts = buildE2bTurnOptions(variant);
  const requireActivity = fixtureName.endsWith("-steps");
  const { metrics, frames, marks, answerIds, errors, afterStopResult } = await runRecordedTurnMetrics({
    fixtureName,
    device,
    assetRoot,
    fixturesDir,
    ...opts,
    ...(variant === "E2b②"
      ? {
          // 验收修复（Neon P1）：与 runE2bBundle 保持一致，在推送新轮次前启动中途间距采样，避免延迟到正文渲染后才采第一帧导致全部帧被过滤。
          beforePlay: async ({ app }) => {
            await app.cdp.eval(MID_GAP_SAMPLER_START);
          },
          afterStop: async ({ app }) =>
            analyzeMidTurnGap(await app.cdp.eval("(() => { window.__e2bMidGapOn = false; return window.__e2bMidGap || []; })()"), { requireActivity }),
        }
      : {}),
    postEndWaitMs: 1800,
    stallGapFrames: limits["E1.stallGapFrames"],
  });
  return buildE2bVariantResults({
    variant,
    fixtureName,
    device,
    metrics: { ...metrics, midGap: afterStopResult },
    frames,
    marks,
    answerIds,
    errors,
    limits,
    wantIds,
  });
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
      if (variant === "E2b②") await app.cdp.eval(MID_GAP_SAMPLER_START);
      const { metrics, frames, marks, answerIds, errors } = await runRecordedTurnInApp({
        app,
        raw,
        threadId: tid,
        baseHistory: historyMap[tid],
        turnId: `live-e2b-${i}`,
        ...opts,
        postEndWaitMs: 1800,
        stallGapFrames: limits["E1.stallGapFrames"],
      });
      const midGap =
        variant === "E2b②"
          ? analyzeMidTurnGap(await app.cdp.eval("(() => { window.__e2bMidGapOn = false; return window.__e2bMidGap || []; })()"), {
              requireActivity: fixtureName.endsWith("-steps"),
            })
          : null;
      out.push(...buildE2bVariantResults({ variant, fixtureName, device, metrics: { ...metrics, midGap }, frames, marks, answerIds, errors, limits, wantIds }));
    }
    return out;
  } finally {
    await app.close();
  }
}
