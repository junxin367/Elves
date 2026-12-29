// E27（阶段 1 返工 F12）：切走再切回、切到后台再回来，照 after-switch.mjs 的前 4 种，只测电脑，放在单个浏览器里连着做。
// 要求：切回的第一帧，已有的字全部显示，半透明 0 字；切后台前后字数不变少。

import { pathToFileURL } from "node:url";
import { waitForPageCondition } from "../../harness-browser-cdp.mjs";
import { makeCheckResult, sleep } from "../probe.mjs";
import {
  DEFAULT_FIXTURES_DIR,
  buildHistory,
  clickElement,
  loadRecording,
  openWorkspaceApp,
  patchThreadBackend,
  playPreparedRecording,
  prepareRecording,
  resolveFixturePath,
  runSingleCheckScenarioCli,
  startRecordedAgyStream,
  waitStreamAnswerVisible,
} from "../replay.mjs";

const THREAD_FINISHED = "th-conv-rich";
const THREAD_SWITCH1 = "th-tools";
const THREAD_SWITCH5 = "th-queued";
const THREAD_BG = "th-error";
const EXTRA_THREADS = ["th-approvals", "th-stream-code"];

const goThread = (cdp, id) => clickElement(cdp, [`#sidebar-content [data-thread-id="${id}"]`, `[data-thread-id="${id}"]`]);

const waitThreadMounted = async (cdp, threadId, timeoutMs = 10000) => {
  // mock-harness-server.mjs:281 对 th-error 固定返回 500 历史读取错误，无消息列表行，仅等待目标面板切换挂载并稳定。
  const requireRows = threadId !== "th-error";
  await waitForPageCondition(
    cdp,
    `(() => {
      const s = window.__ux?.scroller?.();
      const p = s?.closest?.(".conversation-pane");
      if (!s || p?.getAttribute("data-thread-id") !== ${JSON.stringify(threadId)}) return false;
      return ${requireRows ? "s.querySelectorAll('[data-index], .message[data-item-id]').length > 0" : "true"};
    })()`,
    { timeoutMs },
  );
  await cdp.eval("new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))");
};

const waitSamplerVisibleFrame = (cdp, threadId, minChars = 0, timeoutMs = 8000) =>
  waitForPageCondition(
    cdp,
    `Array.isArray(window.__e27) && window.__e27.some(x => x[1] === ${JSON.stringify(threadId)} && x[2] > 0 && x[3] > ${Number(minChars)})`,
    { timeoutMs },
  );

const buildSampler = (threadId, ids) => `(() => {
  window.__e27 = [];
  window.__e27On = true;
  const t0 = performance.now();
  const targetTid = ${JSON.stringify(threadId)};
  const answerIds = ${JSON.stringify(ids)};
  const countDim = (root, stopAt) => {
    const cache = new WeakMap();
    const eff = el => {
      if (!el || el === stopAt || el === document.body) return 1;
      if (cache.has(el)) return cache.get(el);
      const st = getComputedStyle(el);
      if (st.display === "none" || st.visibility === "hidden") {
        cache.set(el, null);
        return null;
      }
      const p = eff(el.parentElement);
      if (p === null) {
        cache.set(el, null);
        return null;
      }
      const own = Number(st.opacity);
      const v = Math.max(0, Math.min(1, Number.isFinite(own) ? own : 1)) * p;
      cache.set(el, v);
      return v;
    };
    let d = 0;
    const w = document.createTreeWalker(root, 4);
    while (w.nextNode()) {
      const len = (w.currentNode.data || "").replace(/\\s+/g, "").length;
      if (!len) continue;
      const op = eff(w.currentNode.parentElement);
      if (op !== null && op < 0.95) d += len;
    }
    return d;
  };
  const tick = () => {
    if (!window.__e27On) return;
    const s = window.__ux.scroller();
    const tid = s?.closest?.(".conversation-pane")?.getAttribute("data-thread-id") ?? null;
    let chars = 0;
    let dim = 0;
    let rows = 0;
    if (s && tid === targetTid) {
      for (const id of answerIds) {
        const row = s.querySelector('[data-row-id="' + id + '"]');
        if (!row || row.getBoundingClientRect().height <= 0) continue;
        rows += 1;
        const md = row.querySelector(".markdown") ?? row;
        if (md.checkVisibility({ visibilityProperty: true }) && md.getBoundingClientRect().height > 1) {
          chars += (md.textContent || "").replace(/\\s+/g, "").length;
          dim += countDim(md, s);
        }
      }
    }
    window.__e27.push([Math.round(performance.now() - t0), tid, rows, chars, dim]);
    requestAnimationFrame(tick);
  };
  requestAnimationFrame(tick);
  return 1;
})()`;

const stopSampler = async (cdp, threadId) => (await cdp.eval("(() => { window.__e27On = false; return window.__e27; })()")).filter(x => x[1] === threadId);

const sentChars = (mock, threadId, ids) =>
  (mock.getState().historyByThread[threadId] || [])
    .flatMap(t => t.items ?? [])
    .filter(i => ids.includes(i.id))
    .map(i => i.text ?? "")
    .join("")
    .replace(/\s+/g, "").length;

/** 验收修复（Neon P2）：供 runE27 与合并后的 E8+E23+E27 共用场景 2/3/4（输出中切走 1/5 会话 + 切后台不消失），省去重复播放 15 秒写完回答。 */
export async function finishE27AfterFinishedSwitch({
  cdp,
  mock,
  historyMap,
  activeStreams,
  doneSawChars,
  doneMaxDim,
  switch1Thread,
  switch5Thread,
  bgThread,
  awayFor1,
  awayFor5,
  fixturesDir = DEFAULT_FIXTURES_DIR,
  limits = {},
}) {
  const reasons = [];
  const details = [];
  if (!doneSawChars) {
    reasons.push("场景 1（写完切回）切回后未看到回答正文");
  } else if (doneMaxDim > 0) {
    details.push(`写完后切走再切回：再次变淡 ${doneMaxDim} 字`);
  }

  // 2) 输出中切走 1 个会话再切回；3) 输出中切走 5 个会话再切回（移出保活池）
  const runStreamingSwitch = async (label, targetThread, awayThreads) => {
    await goThread(cdp, targetThread);
    await waitThreadMounted(cdp, targetThread);
    const st = startRecordedAgyStream({ fixturesDir, mock, threadId: targetThread, baseHistory: historyMap[targetThread], repeats: 4 });
    activeStreams.push(st);
    try {
      await st.textStarted;
      await waitStreamAnswerVisible(cdp, st.answerIds);
      await sleep(500);
      for (const id of awayThreads) {
        await goThread(cdp, id);
        await waitThreadMounted(cdp, id);
      }
      for (let i = 0; i < 100 && sentChars(mock, targetThread, st.answerIds) < 700; i += 1) await sleep(100);
      const before = sentChars(mock, targetThread, st.answerIds);
      await cdp.eval(buildSampler(targetThread, st.answerIds));
      await goThread(cdp, targetThread);
      await waitSamplerVisibleFrame(cdp, targetThread, 0, 8000).catch(() => {});
      // 保留足量 750ms 采样观察窗，覆盖 200ms~600ms 异步对账回包触发的二次重淡
      await sleep(750);
      const samples = await stopSampler(cdp, targetThread);
      const first = samples[0];
      if (!first || before < 400) {
        reasons.push(`${label}未测到有效切回首帧（后端 ${before} 字，首帧=${Boolean(first)}）`);
        return { firstChars: 0, before, firstDim: 0, missing: 0, blankFrames: 0 };
      }
      // 不跳过 x[2] === 0 的空白闪屏帧：一旦目标会话面板已切入，首帧及后续帧均不得出现 rows=0 的空白闪屏。
      const blankFrames = samples.filter(x => x[2] === 0).length;
      const minExpected = Math.floor(before * 0.75);
      const missing = first[3] < minExpected ? minExpected - first[3] : 0;
      // 验收修复（Carbon #13）：除切回首帧必须 0 半透明外，紧邻第 2~3 帧若突发 >60 字半透明（超过新到达增量）同样计为重淡
      const followBurstDim = samples.slice(1, 3).reduce((max, x) => Math.max(max, x[4] > 60 ? x[4] : 0), 0);
      const refadeDim = Math.max(first[4], followBurstDim);
      if (missing > 0 || refadeDim > 0 || blankFrames > 0) {
        details.push(
          `${label}：切回首帧 ${first[3]} 字（rows=${first[2]}，空白 ${blankFrames} 帧，后端约 ${before} 字），半透明 ${first[4]} 字（次帧突发 ${followBurstDim} 字）`,
        );
      }
      return { firstChars: first[3], before, firstDim: refadeDim, missing, blankFrames };
    } finally {
      st.stop();
    }
  };

  const sw1 = await runStreamingSwitch("输出中切走 1 个会话再切回", switch1Thread, awayFor1);
  const sw5 = await runStreamingSwitch("输出中切走 5 个会话再切回（移出保活池）", switch5Thread, awayFor5);

  // 4) 出字停顿时切到后台再回来，正文不消失（字数不变少）
  await goThread(cdp, bgThread);
  await waitThreadMounted(cdp, bgThread);
  const stBg = startRecordedAgyStream({ fixturesDir, mock, threadId: bgThread, baseHistory: historyMap[bgThread], repeats: 4 });
  activeStreams.push(stBg);
  let bgBefore = 0;
  let bgMin = 0;
  let bgDrop = 0;
  let visibilityOverridden = false;
  try {
    await stBg.textStarted;
    await waitStreamAnswerVisible(cdp, stBg.answerIds);
    await sleep(1400);
    stBg.stop();
    await sleep(800);
    await cdp.eval(buildSampler(bgThread, stBg.answerIds));
    await sleep(150);
    visibilityOverridden = true;
    await cdp.eval(
      `(() => { Object.defineProperty(document, 'hidden', { configurable: true, get: () => true }); Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' }); document.dispatchEvent(new Event('visibilitychange')); return 1; })()`,
    );
    await sleep(600);
    await cdp.eval(`(() => { delete document.hidden; delete document.visibilityState; document.dispatchEvent(new Event('visibilitychange')); return 1; })()`);
    visibilityOverridden = false;
    await sleep(1000);
    const sBg = await stopSampler(cdp, bgThread);
    bgBefore = sBg[0]?.[3] ?? 0;
    if (bgBefore < 100) {
      reasons.push(`场景 4（切后台）切后台前仅见 ${bgBefore} 字`);
    } else {
      bgMin = Math.min(...sBg.map(x => x[3]));
      bgDrop = Math.max(0, bgBefore - bgMin);
      if (bgDrop > 0) details.push(`切到后台再回来：切前 ${bgBefore} 字，最少 ${bgMin} 字（减少 ${bgDrop} 字）`);
    }
  } finally {
    if (visibilityOverridden) {
      await cdp
        .eval(`(() => { delete document.hidden; delete document.visibilityState; document.dispatchEvent(new Event('visibilitychange')); return 1; })()`)
        .catch(() => {});
    }
    stBg.stop();
  }

  const errors = await cdp.eval("window.__ux.errors");
  const maxRefadeChars = Math.max(doneMaxDim, sw1.firstDim, sw5.firstDim);
  const maxFirstFrameMissing = Math.max(sw1.missing, sw5.missing);
  const totalBlankFrames = (sw1.blankFrames ?? 0) + (sw5.blankFrames ?? 0);
  const limRefade = limits["E27.switchRefadeChars"] ?? 0;
  const limMissing = limits["E27.switchFirstFrameMissing"] ?? 0;
  const limBgDrop = limits["E27.bgVisibleDropChars"] ?? 0;
  const passed = reasons.length === 0 && totalBlankFrames === 0 && maxRefadeChars <= limRefade && maxFirstFrameMissing <= limMissing && bgDrop <= limBgDrop;

  return makeCheckResult({
    id: "E27",
    target: "switch-and-bg",
    device: "电脑",
    passed,
    errors,
    unmeasuredReasons: reasons,
    preconditions: {
      doneSawChars,
      sw1BeforeChars: sw1.before,
      sw5BeforeChars: sw5.before,
      bgBeforeChars: bgBefore,
    },
    value: {
      doneMaxDim,
      sw1FirstChars: sw1.firstChars,
      sw1FirstDim: sw1.firstDim,
      sw1BlankFrames: sw1.blankFrames ?? 0,
      sw5FirstChars: sw5.firstChars,
      sw5FirstDim: sw5.firstDim,
      sw5BlankFrames: sw5.blankFrames ?? 0,
      bgBefore,
      bgMin,
      bgDrop,
    },
    limit: {
      switchRefadeChars: limRefade,
      switchFirstFrameMissing: limMissing,
      bgVisibleDropChars: limBgDrop,
    },
    summary: `写完切回半透明 ${doneMaxDim} 字，输出切 1/5 会话首帧 ${sw1.firstChars}/${sw5.firstChars} 字（空白 ${sw1.blankFrames ?? 0}/${sw5.blankFrames ?? 0} 帧，半透明 ${sw1.firstDim}/${sw5.firstDim}），切后台 ${bgBefore}→${bgMin} 字（上限 0/0/0）`,
    details,
    rerunCmd: "npm run experience:check -- --only E27",
  });
}

export async function runE27({ assetRoot, fixturesDir = DEFAULT_FIXTURES_DIR, limits = {} } = {}) {
  const allThreads = [THREAD_FINISHED, THREAD_SWITCH1, THREAD_SWITCH5, THREAD_BG, ...EXTRA_THREADS];
  const historyMap = Object.fromEntries(allThreads.map((id, idx) => [id, buildHistory(idx === 0 ? 12 : 8, { prefix: `e27-${idx}` })]));
  const app = await openWorkspaceApp({
    assetRoot,
    history: historyMap,
    startThread: THREAD_FINISHED,
    width: 1440,
    height: 1000,
    desktop: true,
    mobile: false,
    patchState: base => {
      const threads = { ...base.threads };
      for (const tid of allThreads) {
        if (threads[tid]) threads[tid] = { ...threads[tid], backend: "antigravity", instanceId: "antigravity:local" };
      }
      return { threads, approvalMode: "none" };
    },
  });

  const activeStreams = [];
  try {
    const { cdp, mock } = app;
    // 1) 写完后切走再切回，渐显不再播（半透明 0 字）
    const finishedTurn = { id: "live-e27-done", status: "inProgress", items: [] };
    const rec = loadRecording(resolveFixturePath(fixturesDir, "agy-plain"));
    const prepared = prepareRecording(rec, {
      threadId: THREAD_FINISHED,
      turn: finishedTurn,
      historyIds: historyMap[THREAD_FINISHED].map(t => t.id),
    });
    await playPreparedRecording({
      prepared,
      mock,
      cdp,
      threadId: THREAD_FINISHED,
      turn: finishedTurn,
      baseHistory: historyMap[THREAD_FINISHED],
      speed: 1,
    });
    await waitForPageCondition(
      cdp,
      `(() => {
        const s = window.__ux?.scroller?.();
        const ids = ${JSON.stringify(prepared.ids)};
        return Boolean(s) && document.querySelectorAll('.stream-token-fade').length === 0 && ids.some(id => (s.querySelector('[data-row-id="' + id + '"]')?.textContent?.replace(/\\s+/g, '')?.length || 0) > 200);
      })()`,
      { timeoutMs: 8000 },
    );
    await cdp.eval("new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))");
    await goThread(cdp, THREAD_SWITCH1);
    await waitThreadMounted(cdp, THREAD_SWITCH1);
    await cdp.eval(buildSampler(THREAD_FINISHED, prepared.ids));
    await goThread(cdp, THREAD_FINISHED);
    await waitSamplerVisibleFrame(cdp, THREAD_FINISHED, 200, 8000).catch(() => {});
    // 保留足量 750ms 采样观察窗，覆盖 200ms~600ms 异步对账回包触发的二次重淡
    await sleep(750);
    const sDone = await stopSampler(cdp, THREAD_FINISHED);
    const doneSawChars = sDone.some(x => x[3] > 200);
    const doneMaxDim = doneSawChars ? Math.max(0, ...sDone.map(x => x[4])) : 0;

    return [
      await finishE27AfterFinishedSwitch({
        cdp,
        mock,
        historyMap,
        activeStreams,
        doneSawChars,
        doneMaxDim,
        switch1Thread: THREAD_SWITCH1,
        switch5Thread: THREAD_SWITCH5,
        bgThread: THREAD_BG,
        awayFor1: [THREAD_FINISHED],
        awayFor5: [THREAD_FINISHED, THREAD_SWITCH1, THREAD_BG, ...EXTRA_THREADS],
        fixturesDir,
        limits,
      }),
    ];
  } finally {
    for (const st of activeStreams) st.stop();
    await app.close();
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  runSingleCheckScenarioCli(args =>
    runE27({
      assetRoot: args.assets,
      fixturesDir: args.fixtures,
    }),
  );
}
