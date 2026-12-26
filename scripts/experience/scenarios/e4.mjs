// E4a（宽 1920、1 个会话、AGY 输出中开关标签页）与 E4b（宽 1440、4 个会话、AGY 输出中连续开关 3 次）。

import { makeCheckResult, round1, sleep } from "../probe.mjs";
import {
  buildHistory,
  openFileTabFromMenu,
  openFourThreadToggleSetup,
  openWorkspaceApp,
  patchThreadBackend,
  runToggleWidthCycles,
  startRecordedAgyStream,
  waitStreamAnswerVisible,
} from "../replay.mjs";

const THREAD_IDS = ["th-conv-rich", "th-tools", "th-queued", "th-approvals"];

function evaluateToggleResult({ id, data, transitions, answerBefore, answerAfter, limits, summaryPrefix }) {
  const reasons = [];
  const failedSteps = transitions.filter(t => !t.changed);
  if (failedSteps.length > 0) {
    reasons.push(`面板宽度未实际变化（${failedSteps.map(s => `${s.action}:${s.beforeW}→${s.afterW}`).join("，")}）`);
  }
  // G3/H2 用户要求：采不到正文区或正文虚拟列表不可见的帧不能丢弃，直接算不通过并在汇总写“正文消失 N 帧”。
  if (data.frames.length === 0) {
    reasons.push("开关标签页期间未采到任何帧");
  }
  const missingPaneFrames = data.frames.filter(f => !f.contentShown || !(typeof f.off === "number" && Number.isFinite(f.off))).length;
  const frameAnswers = data.frames.map(f => f.turn?.answer).filter(v => typeof v === "number");
  const minAnswer = frameAnswers.length ? Math.min(answerBefore, ...frameAnswers) : answerBefore;
  const maxAnswer = frameAnswers.length ? Math.max(answerAfter, ...frameAnswers) : answerAfter;
  const answerDelta = Math.max(0, maxAnswer - minAnswer);
  if (missingPaneFrames === 0 && answerDelta <= 0) {
    reasons.push(`开关期间页面正文未增长（开始 ${answerBefore} 字，结束 ${answerAfter} 字）`);
  }
  const offs = data.frames.map(f => f.off).filter(v => typeof v === "number" && Number.isFinite(v));
  const maxOffPx = offs.length ? round1(Math.max(...offs)) : 999;
  const lim = limits[`${id}.offPx`];
  const passed = missingPaneFrames === 0 && maxOffPx <= lim;
  const missingNote = missingPaneFrames > 0 ? `正文消失 ${missingPaneFrames} 帧，` : "";
  return makeCheckResult({
    id,
    target: "antigravity",
    device: "电脑",
    passed,
    errors: data.errors,
    unmeasuredReasons: reasons,
    preconditions: { transitions, answerDelta, answerBefore, answerAfter, frameCount: data.frames.length },
    value: missingPaneFrames > 0 ? { maxOffPx, missingPaneFrames } : maxOffPx,
    limit: missingPaneFrames > 0 ? { maxOffPx: lim, missingPaneFrames: 0 } : lim,
    summary: `${summaryPrefix}${missingNote}最大离底 ${maxOffPx}px，上限 ${lim}px`,
    rerunCmd: `npm run experience:check -- --only ${id}`,
  });
}

async function readAnswerCharsOnPage(cdp, answerIds) {
  return cdp.eval(`(() => {
    const s = window.__ux?.scroller?.();
    if (!s) return 0;
    let total = 0;
    for (const id of ${JSON.stringify(answerIds)}) {
      const row = s.querySelector('[data-row-id="' + id + '"]');
      if (row && window.__ux.visible(row)) total += row.textContent.length;
    }
    return total;
  })()`);
}

export async function runE4a({ assetRoot, fixturesDir, limits }) {
  const tid = THREAD_IDS[0];
  const baseHistory = buildHistory(30);
  const app = await openWorkspaceApp({
    assetRoot,
    history: { [tid]: baseHistory },
    startThread: tid,
    width: 1920,
    height: 1000,
    patchState: patchThreadBackend(tid, "antigravity"),
  });
  const stream = startRecordedAgyStream({ fixturesDir, mock: app.mock, threadId: tid, baseHistory, repeats: 4 });
  try {
    const { cdp } = app;
    await stream.textStarted;
    await waitStreamAnswerVisible(cdp, stream.answerIds);
    await sleep(700);
    await openFileTabFromMenu(cdp);
    const answerBefore = await readAnswerCharsOnPage(cdp, stream.answerIds);
    await cdp.eval(`window.__ux.start(${JSON.stringify({ light: false, answerIds: stream.answerIds })}); 1`);
    await sleep(120);
    const transitions = await runToggleWidthCycles(cdp, { cycles: 1, waitMs: 800 });
    const answerAfter = await readAnswerCharsOnPage(cdp, stream.answerIds);
    const data = await cdp.eval("window.__ux.stop()");
    return [evaluateToggleResult({ id: "E4a", data, transitions, answerBefore, answerAfter, limits, summaryPrefix: "开关标签页" })];
  } finally {
    stream.stop();
    await app.close();
  }
}

export async function runE4b({ assetRoot, fixturesDir, limits }) {
  const setup = await openFourThreadToggleSetup({
    threadIds: THREAD_IDS,
    width: 1440,
    streaming: true,
    assetRoot,
    fixturesDir,
    historyPrefix: "p",
    switchWaitMs: 700,
    streamWaitMs: 600,
  });
  try {
    const { cdp, stream } = setup;
    const answerIds = stream?.answerIds ?? [];
    const answerBefore = await readAnswerCharsOnPage(cdp, answerIds);
    await cdp.eval(`window.__ux.start(${JSON.stringify({ light: false, answerIds })}); 1`);
    await sleep(80);
    const transitions = await runToggleWidthCycles(cdp, { cycles: 3, waitMs: 500 });
    const answerAfter = await readAnswerCharsOnPage(cdp, answerIds);
    const data = await cdp.eval("window.__ux.stop()");
    return [evaluateToggleResult({ id: "E4b", data, transitions, answerBefore, answerAfter, limits, summaryPrefix: "4 会话连切 3 次" })];
  } finally {
    await setup.close();
  }
}
