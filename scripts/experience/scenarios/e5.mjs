// E5：AGY 输出中用户滚轮（电脑）或触摸（手机）上翻退出跟随，1.5 秒内位置不动；翻回底部 1 秒后每帧离底 ≤ 1px。

import { makeCheckResult, round1, sleep } from "../probe.mjs";
import { buildHistory, openWorkspaceApp, patchThreadBackend, startRecordedAgyStream, waitStreamAnswerVisible } from "../replay.mjs";

const THREAD_ID = "th-conv-rich";

async function dispatchUserScroll(cdp, box, dy, mobile) {
  if (mobile) {
    const dist = Math.max(-420, Math.min(420, -dy));
    const x = Math.round(box.x);
    const y0 = Math.round(box.y - dist / 2);
    const times = Math.min(14, Math.ceil(Math.abs(dy) / 420));
    for (let t = 0; t < times; t += 1) {
      await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x, y: y0 }] });
      for (let k = 1; k <= 8; k += 1) {
        await cdp.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [{ x, y: Math.round(y0 + (dist * k) / 8) }] });
        await sleep(12);
      }
      await sleep(40);
      await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
      await sleep(40);
    }
    return;
  }
  for (let k = 0; k < 4; k += 1) {
    await cdp.send("Input.dispatchMouseEvent", { type: "mouseWheel", x: box.x, y: box.y, deltaX: 0, deltaY: dy / 4 });
    await sleep(30);
  }
}

export async function runE5({ device, assetRoot, fixturesDir, limits }) {
  const mobile = device === "手机";
  const baseHistory = buildHistory(20);
  const app = await openWorkspaceApp({
    assetRoot,
    history: { [THREAD_ID]: baseHistory },
    startThread: THREAD_ID,
    mobile,
    desktop: !mobile,
    width: mobile ? 390 : 1440,
    height: mobile ? 844 : 900,
    cpu: 1,
    patchState: patchThreadBackend(THREAD_ID, "antigravity"),
  });
  const stream = startRecordedAgyStream({ fixturesDir, mock: app.mock, threadId: THREAD_ID, baseHistory, repeats: 4 });
  try {
    const { cdp } = app;
    await stream.textStarted;
    await waitStreamAnswerVisible(cdp, stream.answerIds);
    await sleep(1400);
    const box = await cdp.eval(
      `(() => { const r = window.__ux.scroller().getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; })()`,
    );

    await dispatchUserScroll(cdp, box, -320, mobile);
    await sleep(250);

    const anchor = await cdp.eval(`(() => {
      const s = window.__ux.scroller();
      const top = s.getBoundingClientRect().top;
      const r = [...s.querySelectorAll("[data-index]")].find(e => window.__ux.visible(e) && e.getBoundingClientRect().bottom > top + 5);
      return {
        row: r?.getAttribute("data-row-id") ?? null,
        y: r ? +(r.getBoundingClientRect().top - top).toFixed(2) : null,
        dist: Math.round(s.scrollHeight - s.clientHeight - s.scrollTop),
        sh: s.scrollHeight,
      };
    })()`);

    await cdp.eval(`window.__ux.watch = () => {
      const s = window.__ux.scroller();
      if (!s) return { missingPane: true, y: null, dist: null, sh: null, answerChars: 0 };
      const list = s.querySelector('[data-role="virtual-transcript-list"]');
      if (list && !window.__ux.visible(list, s)) return { missingPane: true, y: null, dist: null, sh: null, answerChars: 0 };
      const sRect = s.getBoundingClientRect();
      const top = sRect.top;
      const r = ${JSON.stringify(anchor.row)} ? s.querySelector('[data-row-id="' + ${JSON.stringify(anchor.row)} + '"]') : null;
      let y = null;
      if (r && window.__ux.visible(r)) {
        const rr = r.getBoundingClientRect();
        if (rr.bottom > sRect.top && rr.top < sRect.bottom) {
          y = +(rr.top - top).toFixed(2);
        }
      }
      let answerChars = 0;
      for (const id of ${JSON.stringify(stream.answerIds)}) {
        const a = s.querySelector('[data-row-id="' + id + '"]');
        if (a && window.__ux.visible(a)) answerChars += a.textContent.length;
      }
      return { missingPane: false, y, dist: +(s.scrollHeight - s.clientHeight - s.scrollTop).toFixed(2), sh: s.scrollHeight, answerChars };
    }; window.__ux.start({ light: false }); 1`);
    await sleep(1500);
    const readData = await cdp.eval("window.__ux.stop()");

    // G3/H2 用户要求：采不到正文区或正文虚拟列表不可见的帧不能丢弃，直接算不通过并在汇总写“正文消失 N 帧”。
    const readMissingPaneFrames = readData.frames.filter(
      f => !f.watch || f.watch.missingPane || !f.contentShown || !(typeof f.off === "number" && Number.isFinite(f.off)),
    ).length;
    const watchSamples = readData.frames.map(f => f.watch).filter(w => w && !w.missingPane);
    const firstWatch = watchSamples[0];
    const lastWatch = watchSamples.at(-1);
    const scrollHeightDelta = firstWatch && lastWatch ? lastWatch.sh - firstWatch.sh : 0;
    const answerCharDelta = firstWatch && lastWatch ? lastWatch.answerChars - firstWatch.answerChars : 0;

    const reasons = [];
    if (readData.frames.length === 0) reasons.push("上翻阅读期间未采到任何帧");
    if (!(anchor.dist > 100)) reasons.push(`上翻后离底 ${anchor.dist}px ≤ 100px`);
    if (anchor.row === null || anchor.y === null) reasons.push("上翻后未找到锚定阅读行");
    if (readMissingPaneFrames === 0 && scrollHeightDelta <= 0 && answerCharDelta <= 0) {
      reasons.push(`阅读 1.5 秒内页面未收到新正文推送（scrollHeight 变化 ${scrollHeightDelta}px，正文字数变化 ${answerCharDelta}）`);
    }

    // T10 ① 用户要求：阅读期间找不到原来那一行的帧不能丢弃，直接算不通过并在汇总写“正在读的内容不见了”
    const missingAnchorFrames = watchSamples.filter(w => w.y === null).length;
    const readMoves = watchSamples
      .map(w => w.y)
      .filter(v => typeof v === "number")
      .map(y => Math.abs(y - anchor.y));
    const maxReadMovePx = anchor.y !== null && readMoves.length ? round1(Math.max(...readMoves)) : 999;

    await dispatchUserScroll(cdp, box, 6000, mobile);
    await sleep(1000);
    await cdp.eval("window.__ux.watch = null; window.__ux.start({ light: false }); 1");
    await sleep(1200);
    const backData = await cdp.eval("window.__ux.stop()");
    if (backData.frames.length === 0) reasons.push("回到底部后未采到任何帧");
    const backMissingPaneFrames = backData.frames.filter(f => !f.contentShown || !(typeof f.off === "number" && Number.isFinite(f.off))).length;
    const backOffs = backData.frames.map(f => f.off).filter(v => typeof v === "number" && Number.isFinite(v));
    const maxBackOffPx = backOffs.length ? round1(Math.max(...backOffs)) : 999;
    const missingPaneFrames = readMissingPaneFrames + backMissingPaneFrames;

    const limRead = limits["E5.readMovePx"];
    const limBack = limits["E5.backOffPx"];
    const passed = missingPaneFrames === 0 && missingAnchorFrames === 0 && maxReadMovePx <= limRead && maxBackOffPx <= limBack;
    const panePrefix = missingPaneFrames > 0 ? `正文消失 ${missingPaneFrames} 帧，` : "";
    const readSummary =
      missingAnchorFrames > 0 ? `正在读的内容不见了（${missingAnchorFrames} 帧找不到原阅读行）` : `上翻 1.5s 位移 ${maxReadMovePx}px（上限 ${limRead}px）`;
    return [
      makeCheckResult({
        id: "E5",
        target: "antigravity",
        device,
        passed,
        errors: backData.errors,
        unmeasuredReasons: reasons,
        preconditions: {
          distAfterScrollUpPx: anchor.dist,
          scrollHeightDeltaPx: scrollHeightDelta,
          answerCharDelta,
          readFrames: readData.frames.length,
          backFrames: backData.frames.length,
        },
        value: { readMovePx: maxReadMovePx, missingAnchorFrames, missingPaneFrames, backOffPx: maxBackOffPx },
        limit: { readMovePx: limRead, missingAnchorFrames: 0, missingPaneFrames: 0, backOffPx: limBack },
        summary: `${panePrefix}${readSummary}，回底后离底 ${maxBackOffPx}px（上限 ${limBack}px）`,
        rerunCmd: "npm run experience:check -- --only E5",
      }),
    ];
  } finally {
    stream.stop();
    await app.close();
  }
}
