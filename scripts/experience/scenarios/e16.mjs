// E16（阶段 1-9）：每个新字用约 0.35 秒从透明变到不透明，只走一次：
// 出现 100ms 时还没完全显示，完全显示后不再变淡；开启“减少动态效果”时直接显示。
// 只提供页面采样脚本、纯分析/判定函数、场景运行函数与单独运行入口，由协调者接入 turn-plain.mjs 与 check.mjs。

import { pathToFileURL } from "node:url";
import { makeCheckResult, pct, round1, sleep } from "../probe.mjs";
import {
  DEFAULT_FIXTURES_DIR,
  buildHistory,
  loadRecording,
  openWorkspaceApp,
  patchThreadBackend,
  playPreparedRecording,
  prepareRecording,
  resolveFixturePath,
  runSingleCheckScenarioCli,
} from "../replay.mjs";

const THREAD_ID = "th-conv-rich";
const TARGET_FADE_DURATION_MS = 350;

export const DEFAULT_E16_LIMITS = Object.freeze({
  "E16.notFadingAt100msPct": 2,
  "E16.durationDriftMs": 60,
  "E16.refadedChars": 0,
  "E16.opacityDropChars": 0,
  "E16.endDimChars": 0,
  "E16.endFadeSpans": 0,
  "E16.reducedFadingChars": 0,
});

/**
 * 注入页面内逐帧采样正文（跳过代码块与按钮）各字符区间的实时计算透明度：
 * 返回紧凑三元组数组 [[startCharIdx, endCharIdx, opacity], ...]，供 turn-plain.mjs 复用。
 */
export const E16_SAMPLE_ANSWER_OPACITY_FN = `(answerIds => {
  const s = window.__ux?.scroller?.();
  if (!s || !Array.isArray(answerIds) || !answerIds.length) return null;
  const list = s.querySelector('[data-role="virtual-transcript-list"]');
  const rowNodes = list ? list.querySelectorAll(':scope > [data-index]') : s.querySelectorAll('.message[data-item-id]');
  let md = null;
  for (const row of rowNodes) {
    const id = row.getAttribute('data-row-id') || row.dataset.itemId || '';
    if (!answerIds.includes(id)) continue;
    const candidate = row.querySelector('.markdown') || row;
    if (candidate) {
      md = candidate;
      break;
    }
  }
  if (!md) return null;
  const runs = [];
  const textParts = [];
  let offset = 0;
  let dimChars = 0;
  const opacityCache = new WeakMap();
  const effectiveOpacity = el => {
    if (!el || el === md) return 1;
    const cached = opacityCache.get(el);
    if (cached !== undefined) return cached;
    const st = getComputedStyle(el);
    if (st.display === 'none' || st.visibility === 'hidden') {
      opacityCache.set(el, null);
      return null;
    }
    const own = Number(st.opacity);
    const parentOp = effectiveOpacity(el.parentElement);
    if (parentOp === null) {
      opacityCache.set(el, null);
      return null;
    }
    const val = +(Math.max(0, Math.min(1, Number.isFinite(own) ? own : 1)) * parentOp).toFixed(3);
    opacityCache.set(el, val);
    return val;
  };
  const mdSt = getComputedStyle(md);
  if (mdSt.display === 'none' || mdSt.visibility === 'hidden' || md.getBoundingClientRect().height <= 0) return null;
  const walker = document.createTreeWalker(md, NodeFilter.SHOW_TEXT);
  let node;
  while ((node = walker.nextNode())) {
    const parent = node.parentElement;
    if (!parent || parent.closest('pre, button, .copy-code, .code-block, .code-header')) continue;
    const compact = (node.data || '').replace(/\\s+/g, '');
    if (!compact.length) continue;
    const op = effectiveOpacity(parent);
    if (op === null) continue;
    if (op < 0.95) dimChars += compact.length;
    const start = offset;
    const end = offset + compact.length;
    offset = end;
    textParts.push(compact);
    const prev = runs.at(-1);
    if (prev && prev[1] === start && Math.abs(prev[2] - op) < 0.005) {
      prev[1] = end;
    } else {
      runs.push([start, end, op]);
    }
  }
  const fadeSpans = document.querySelectorAll('.stream-token-fade').length;
  return { total: offset, text: textParts.join(''), runs, dimChars, fadeSpans };
})`;

function lookupRunOpacity(runs, pos) {
  let lo = 0;
  let hi = runs.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const r = runs[mid];
    if (pos < r[0]) hi = mid - 1;
    else if (pos >= r[1]) lo = mid + 1;
    else return r[2];
  }
  return null;
}

function alignFrameCharIds(prevText, prevIds, nextText, nextIdRef) {
  const prevLen = prevText.length;
  const nextLen = nextText.length;
  const nextIds = new Array(nextLen);
  let p = 0;
  let q = 0;
  const LOOKAHEAD = 64;

  while (p < prevLen && q < nextLen) {
    if (prevText.charCodeAt(p) === nextText.charCodeAt(q)) {
      nextIds[q] = prevIds[p];
      p += 1;
      q += 1;
      continue;
    }
    const anchorLen = Math.min(3, nextLen - q);
    const nextAnchor = nextText.slice(q, q + anchorLen);
    const hitInPrev = anchorLen > 0 ? prevText.indexOf(nextAnchor, p + 1) : -1;
    if (hitInPrev > p && hitInPrev < Math.min(prevLen, p + LOOKAHEAD)) {
      p = hitInPrev;
      continue;
    }
    const prevAnchorLen = Math.min(3, prevLen - p);
    const prevAnchor = prevText.slice(p, p + prevAnchorLen);
    const hitInNext = prevAnchorLen > 0 ? nextText.indexOf(prevAnchor, q + 1) : -1;
    if (hitInNext > q && hitInNext < Math.min(nextLen, q + LOOKAHEAD)) {
      while (q < hitInNext) {
        nextIds[q] = nextIdRef.next++;
        q += 1;
      }
      continue;
    }
    nextIds[q] = nextIdRef.next++;
    p += 1;
    q += 1;
  }
  while (q < nextLen) {
    nextIds[q] = nextIdRef.next++;
    q += 1;
  }
  return nextIds;
}

/**
 * 纯函数分析逐帧字符透明度轨迹（可被 turn-plain.mjs 或独立运行调用）：
 * frames: Array<{ t: number, fade: { total: number, text?: string, runs: Array<[number, number, number]> } | null }>
 */
export function analyzeE16FadeFrames(frames, { endMarkT = null } = {}) {
  const validFrames = frames.filter(f => f && Number.isFinite(f.t) && f.fade && f.fade.total > 0);
  if (validFrames.length < 2) {
    return {
      trackedChars: 0,
      sampledAt100msCount: 0,
      settledChars: 0,
      notFadingAt100msCount: 0,
      notFadingAt100msPct: 100,
      fadeDurationMedianMs: 0,
      fadeDurationP95Ms: 0,
      durationDriftMs: TARGET_FADE_DURATION_MS,
      refadedChars: 0,
      opacityDropChars: 0,
      endDimChars: 0,
      endFadeSpans: 0,
      endSampleAfter1s: false,
      fadingCharsCount: 0,
    };
  }

  // 按字符身份追踪每个新字的首次出现时刻与后续透明度演化（避免 Markdown 临时标记消退导致偏移左移误报）
  // 验收修复（Carbon #4）：E16 测的是全新回复的流式渐显，绝不对首帧 total > 300 的字符跳过豁免，防止首帧直出数百不透明字漏报。
  const charState = new Map();
  const idCounter = { next: 1 };
  let prevText = "";
  let prevIds = [];

  for (const frame of validFrames) {
    const { t, fade } = frame;
    const { total, runs } = fade;
    const text = typeof fade.text === "string" && fade.text.length === total ? fade.text : "x".repeat(total);

    const curIds = alignFrameCharIds(prevText, prevIds, text, idCounter);
    for (let pos = 0; pos < total; pos += 1) {
      const cid = curIds[pos];
      if (cid < 0) continue;
      const op = lookupRunOpacity(runs, pos);
      if (op === null) continue;
      let st = charState.get(cid);
      if (!st) {
        st = {
          firstAt: t,
          best100Dist: Infinity,
          opAt100: null,
          settledAt: op >= 0.98 ? t : null,
          maxOp: op,
          refaded: false,
          opacityDropped: false,
          everFading: op < 0.98,
        };
        charState.set(cid, st);
        continue;
      }
      const elapsed = t - st.firstAt;
      if (elapsed <= 0) continue;
      if (op < 0.98) st.everFading = true;
      // 阶段 1 返工 F12：每个字的不透明度只升不降，拦截淡到一半重播和全显后再变淡
      if (op < st.maxOp - 0.05) {
        st.opacityDropped = true;
      } else if (op > st.maxOp) {
        st.maxOp = op;
      }

      if (elapsed >= 75 && elapsed <= 145) {
        const dist = Math.abs(elapsed - 100);
        if (dist < st.best100Dist) {
          st.best100Dist = dist;
          st.opAt100 = op;
        }
      }

      if (st.settledAt === null) {
        if (op >= 0.98) st.settledAt = t;
      } else if (t > st.settledAt + 5 && op < 0.95) {
        st.refaded = true;
      }
    }
    prevText = text;
    prevIds = curIds;
  }

  let trackedChars = 0;
  let sampledAt100msCount = 0;
  let notFadingAt100msCount = 0;
  let settledChars = 0;
  let refadedChars = 0;
  let opacityDropChars = 0;
  let fadingCharsCount = 0;
  const durations = [];

  for (const st of charState.values()) {
    trackedChars += 1;
    if (st.everFading) fadingCharsCount += 1;
    if (st.opAt100 !== null) {
      sampledAt100msCount += 1;
      if (st.opAt100 >= 0.95) notFadingAt100msCount += 1;
    }
    if (st.settledAt !== null) {
      settledChars += 1;
      durations.push(Math.max(0, st.settledAt - st.firstAt));
    }
    if (st.refaded) refadedChars += 1;
    if (st.opacityDropped) opacityDropChars += 1;
  }

  const fadeDurationMedianMs = durations.length ? Math.round(pct(durations, 0.5) ?? 0) : 0;
  const fadeDurationP95Ms = durations.length ? Math.round(pct(durations, 0.95) ?? 0) : 0;
  const notFadingAt100msPct = sampledAt100msCount > 0 ? round1((notFadingAt100msCount / sampledAt100msCount) * 100) : 100;
  const durationDriftMs = Math.abs(fadeDurationMedianMs - TARGET_FADE_DURATION_MS);

  // 阶段 1 返工 F12：结束 1 秒后没有半透明的字、页面里没有剩下的 .stream-token-fade 包裹层
  const tailFramesAfter1s = Number.isFinite(endMarkT) ? validFrames.filter(f => f.t >= endMarkT + 1000) : [];
  const endSampleAfter1s = Number.isFinite(endMarkT) ? tailFramesAfter1s.length > 0 : validFrames.length > 0;
  const tailFrame = tailFramesAfter1s.at(-1) ?? validFrames.at(-1);
  const endDimChars = tailFrame?.fade?.dimChars ?? 0;
  const endFadeSpans = tailFrame?.fade?.fadeSpans ?? 0;

  return {
    trackedChars,
    sampledAt100msCount,
    settledChars,
    notFadingAt100msCount,
    notFadingAt100msPct,
    fadeDurationMedianMs,
    fadeDurationP95Ms,
    durationDriftMs,
    refadedChars,
    opacityDropChars,
    endDimChars,
    endFadeSpans,
    endSampleAfter1s,
    fadingCharsCount,
  };
}

/**
 * 综合判定 E16：支持仅传入正常模式指标（供 turn-plain.mjs 同一次回放接入），或同时传入减少动态模式指标。
 */
export function evaluateE16(normalMetrics, reducedMetrics = null, limits = {}) {
  const merged = { ...DEFAULT_E16_LIMITS, ...(limits || {}) };
  const limNotFadingPct = merged["E16.notFadingAt100msPct"];
  const limDriftMs = merged["E16.durationDriftMs"];
  const limRefaded = merged["E16.refadedChars"];
  const limOpacityDrop = merged["E16.opacityDropChars"];
  const limEndDim = merged["E16.endDimChars"];
  const limEndSpans = merged["E16.endFadeSpans"];
  const limReducedFading = merged["E16.reducedFadingChars"];

  const reasons = [];
  if ((normalMetrics?.sampledAt100msCount ?? 0) < 50) {
    reasons.push(`正常模式仅采到 ${normalMetrics?.sampledAt100msCount ?? 0} 个含 100ms 观测点的新字（要求 ≥ 50）`);
  }
  if ((normalMetrics?.settledChars ?? 0) < 50) {
    reasons.push(`正常模式仅采到 ${normalMetrics?.settledChars ?? 0} 个达到全显的新字（要求 ≥ 50）`);
  }
  if (normalMetrics?.endSampleAfter1s === false) {
    reasons.push("未采到结束 1 秒后的渐显终态帧");
  }
  if (reducedMetrics && (reducedMetrics.trackedChars ?? 0) < 50) {
    reasons.push(`减少动态模式仅采到 ${reducedMetrics.trackedChars ?? 0} 个新字（要求 ≥ 50）`);
  }

  const okNormal =
    (normalMetrics?.notFadingAt100msPct ?? 100) <= limNotFadingPct &&
    (normalMetrics?.durationDriftMs ?? 999) <= limDriftMs &&
    (normalMetrics?.refadedChars ?? 999) <= limRefaded &&
    (normalMetrics?.opacityDropChars ?? 999) <= limOpacityDrop &&
    (normalMetrics?.endDimChars ?? 999) <= limEndDim &&
    (normalMetrics?.endFadeSpans ?? 999) <= limEndSpans;
  const okReduced = !reducedMetrics || (reducedMetrics.fadingCharsCount ?? 999) <= limReducedFading;
  const passed = reasons.length === 0 && okNormal && okReduced;

  const reducedPart = reducedMetrics ? `；减少动态半透明 ${reducedMetrics.fadingCharsCount} 字（上限 ${limReducedFading}）` : "";
  return {
    passed,
    unmeasuredReasons: reasons,
    preconditions: {
      trackedChars: normalMetrics?.trackedChars ?? 0,
      sampledAt100msCount: normalMetrics?.sampledAt100msCount ?? 0,
      settledChars: normalMetrics?.settledChars ?? 0,
      endSampleAfter1s: Boolean(normalMetrics?.endSampleAfter1s),
      reducedTrackedChars: reducedMetrics?.trackedChars ?? null,
    },
    value: {
      notFadingAt100msPct: normalMetrics?.notFadingAt100msPct ?? null,
      fadeDurationMedianMs: normalMetrics?.fadeDurationMedianMs ?? null,
      durationDriftMs: normalMetrics?.durationDriftMs ?? null,
      refadedChars: normalMetrics?.refadedChars ?? null,
      opacityDropChars: normalMetrics?.opacityDropChars ?? null,
      endDimChars: normalMetrics?.endDimChars ?? null,
      endFadeSpans: normalMetrics?.endFadeSpans ?? null,
      reducedFadingChars: reducedMetrics?.fadingCharsCount ?? null,
    },
    limit: {
      notFadingAt100msPct: limNotFadingPct,
      durationDriftMs: limDriftMs,
      refadedChars: limRefaded,
      opacityDropChars: limOpacityDrop,
      endDimChars: limEndDim,
      endFadeSpans: limEndSpans,
      reducedFadingChars: limReducedFading,
    },
    summary: `100ms 已全显 ${normalMetrics?.notFadingAt100msPct ?? 100}%（上限 ${limNotFadingPct}%），渐显中位 ${normalMetrics?.fadeDurationMedianMs ?? 0}ms（偏离 ${normalMetrics?.durationDriftMs ?? 0}ms，上限 ${limDriftMs}ms），回退 ${normalMetrics?.opacityDropChars ?? 0} 字/再淡 ${normalMetrics?.refadedChars ?? 0} 字，结束 1 秒后半透明 ${normalMetrics?.endDimChars ?? 0} 字、残留包裹层 ${normalMetrics?.endFadeSpans ?? 0} 个${reducedPart}`,
  };
}

async function runSingleFadePlayback({ fixtureName, device, assetRoot, fixturesDir, reducedMotion = false }) {
  const mobile = device === "手机";
  const raw = loadRecording(resolveFixturePath(fixturesDir, fixtureName));
  const baseHistory = buildHistory(12);
  const turn = { id: "live-e16", status: "inProgress", items: [] };
  const prepared = prepareRecording(raw, {
    threadId: THREAD_ID,
    turn,
    historyIds: baseHistory.map(t => t.id),
  });

  const app = await openWorkspaceApp({
    assetRoot,
    history: { [THREAD_ID]: baseHistory },
    startThread: THREAD_ID,
    mobile,
    desktop: !mobile,
    width: mobile ? 390 : 1440,
    height: mobile ? 844 : 1000,
    cpu: 1,
    patchState: patchThreadBackend(THREAD_ID, prepared.backend),
  });

  try {
    const { mock, cdp } = app;
    if (reducedMotion) {
      await cdp.send("Emulation.setEmulatedMedia", {
        features: [{ name: "prefers-reduced-motion", value: "reduce" }],
      });
      await sleep(100);
    }
    await cdp.eval(`(() => {
      const sampleFn = ${E16_SAMPLE_ANSWER_OPACITY_FN};
      const ids = ${JSON.stringify(prepared.ids)};
      window.__ux.watch = () => sampleFn(ids);
      window.__ux.start({ light: false, answerIds: ids });
      return 1;
    })()`);
    await sleep(150);
    let endMarkT = null;
    await playPreparedRecording({
      prepared,
      mock,
      cdp,
      threadId: THREAD_ID,
      turn,
      baseHistory,
      speed: 1,
      speedScope: "all-before-end",
      onMark: async label => {
        if (label === "结束") endMarkT = await cdp.eval("performance.now()");
      },
    });
    // 等待足够时间（> 1s）让所有字走完 0.35s 渐显并验证结束 1 秒后无半透明字与残留包裹层
    await sleep(1250);
    const data = await cdp.eval("window.__ux.stop()");
    const fadeFrames = data.frames.map(f => ({ t: f.now ?? f.t, fade: f.watch ?? null }));
    return { metrics: analyzeE16FadeFrames(fadeFrames, { endMarkT }), errors: data.errors };
  } finally {
    await app.close();
  }
}

export async function runE16Reduced({ fixtureName = "agy-plain", device = "电脑", assetRoot, fixturesDir = DEFAULT_FIXTURES_DIR, limits = {} } = {}) {
  const reduced = await runSingleFadePlayback({ fixtureName, device, assetRoot, fixturesDir, reducedMotion: true });
  const merged = { ...DEFAULT_E16_LIMITS, ...(limits || {}) };
  const limReducedFading = merged["E16.reducedFadingChars"];
  const reasons = [];
  if ((reduced.metrics?.trackedChars ?? 0) < 50) {
    reasons.push(`减少动态模式仅采到 ${reduced.metrics?.trackedChars ?? 0} 个新字（要求 ≥ 50）`);
  }
  const fading = reduced.metrics?.fadingCharsCount ?? 999;
  const passed = reasons.length === 0 && fading <= limReducedFading;
  return [
    makeCheckResult({
      id: "E16",
      target: `${fixtureName}-reduced`,
      device,
      passed,
      errors: reduced.errors || [],
      unmeasuredReasons: reasons,
      preconditions: { reducedTrackedChars: reduced.metrics?.trackedChars ?? 0 },
      value: { reducedFadingChars: fading },
      limit: { reducedFadingChars: limReducedFading },
      summary: `减少动态模式半透明 ${fading} 字（追踪 ${reduced.metrics?.trackedChars ?? 0} 字，上限 ${limReducedFading}）`,
      rerunCmd: "npm run experience:check -- --only E16",
    }),
  ];
}

export function buildE16Result({ fixtureName, device, normalMetrics, reducedMetrics = null, errors = [], limits = {} }) {
  const ev = evaluateE16(normalMetrics, reducedMetrics, limits);
  return makeCheckResult({
    id: "E16",
    target: fixtureName,
    device,
    passed: ev.passed,
    errors,
    unmeasuredReasons: ev.unmeasuredReasons,
    preconditions: ev.preconditions,
    value: ev.value,
    limit: ev.limit,
    summary: ev.summary,
    rerunCmd: "npm run experience:check -- --only E16",
  });
}

export async function runE16({ fixtureName = "agy-plain", device = "电脑", assetRoot, fixturesDir = DEFAULT_FIXTURES_DIR, limits = {} } = {}) {
  const normal = await runSingleFadePlayback({ fixtureName, device, assetRoot, fixturesDir, reducedMotion: false });
  const reduced = await runSingleFadePlayback({ fixtureName, device, assetRoot, fixturesDir, reducedMotion: true });
  return [
    buildE16Result({
      fixtureName,
      device,
      normalMetrics: normal.metrics,
      reducedMetrics: reduced.metrics,
      errors: [...(normal.errors || []), ...(reduced.errors || [])],
      limits,
    }),
  ];
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  runSingleCheckScenarioCli(args =>
    runE16({
      fixtureName: args.get("fixture") || "agy-plain",
      device: args.get("device") || "电脑",
      assetRoot: args.assets,
      fixturesDir: args.fixtures,
    }),
  );
}
