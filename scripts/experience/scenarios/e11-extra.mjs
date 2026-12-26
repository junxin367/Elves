// E11 补充场景：打 20 个字重算组件数；首次打开会话内容出现前重算组件总数与根组件重算次数。

import { makeCheckResult, pct, sleep } from "../probe.mjs";
import { buildHistory, clickElement, openWorkspaceApp, readActiveThreadId } from "../replay.mjs";

const THREAD_A = "th-conv-rich";
const THREAD_B = "th-tools";

export async function runE11Typing({ assetRoot, limits }) {
  const app = await openWorkspaceApp({
    assetRoot,
    history: { [THREAD_A]: buildHistory(30) },
    startThread: THREAD_A,
    width: 1440,
    height: 1000,
  });

  try {
    const { cdp } = app;
    await clickElement(cdp, ["form.composer .prompt-editor", ".prompt-editor", "[contenteditable='true']"]);
    await sleep(200);
    await cdp.eval("window.__ux.start({ light: false }); 1");
    const sample = "abcdefghij1234567890";
    for (let k = 0; k < sample.length; k += 1) {
      const c = sample[k];
      await cdp.send("Input.dispatchKeyEvent", { type: "keyDown", key: c, text: c, unmodifiedText: c });
      await cdp.send("Input.dispatchKeyEvent", { type: "keyUp", key: c });
      await sleep(60);
    }
    await sleep(150);
    const editorText = await cdp.eval(`(() => {
      const ed = document.querySelector("form.composer .prompt-editor, .ProseMirror, .prompt-editor, [contenteditable='true']");
      if (!ed || !window.__ux.visible(ed)) return "";
      return (ed.innerText || "").replace(/\\u200b/g, "").trim();
    })()`);
    const data = await cdp.eval("window.__ux.stop()");
    const workList = data.commits.map(c => c[1]).filter(n => n > 0);
    const total = workList.reduce((a, b) => a + b, 0);
    const perKeyMedian = Math.round(pct(workList, 0.5) ?? 0);
    const lim = limits["E11.typing.perKey"];

    const reasons = [];
    if (editorText.length !== sample.length) {
      reasons.push(`编辑框里实测 ${editorText.length} 个字（要求 ${sample.length} 个字）`);
    }

    return [
      makeCheckResult({
        id: "E11",
        target: "typing-20",
        device: "电脑",
        passed: perKeyMedian <= lim && data.errors.length === 0,
        unmeasuredReasons: reasons,
        preconditions: { editorCharCount: editorText.length },
        value: { perKeyMedian, total, commits: workList.length },
        limit: lim,
        summary: `打 20 字每次按键中位重算 ${perKeyMedian} 个组件（共 ${total} / ${workList.length} 次提交），上限 ${lim}`,
        rerunCmd: "npm run experience:check -- --only E11",
      }),
    ];
  } finally {
    await app.close();
  }
}

export async function runE11ColdOpen({ assetRoot, limits }) {
  const app = await openWorkspaceApp({
    assetRoot,
    history: { [THREAD_A]: buildHistory(30), [THREAD_B]: buildHistory(30, { prefix: "b" }) },
    startThread: THREAD_A,
    width: 1440,
    height: 1000,
  });

  try {
    const { cdp } = app;
    await sleep(400);
    const targetBox = await cdp.eval(`(() => {
      const el = document.querySelector('#sidebar-content [data-thread-id="${THREAD_B}"]') || document.querySelector('[data-thread-id="${THREAD_B}"]');
      if (!el || !window.__ux.visible(el)) return null;
      const r = el.getBoundingClientRect();
      return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
    })()`);
    if (!targetBox) throw new Error(`未找到侧栏会话项 ${THREAD_B}`);
    await cdp.eval("window.__ux.start({ light: false, names: true }); 1");
    await sleep(80);
    const t0 = await cdp.eval("performance.now()");
    await cdp.send("Input.dispatchMouseEvent", { type: "mousePressed", x: targetBox.x, y: targetBox.y, button: "left", clickCount: 1 });
    await cdp.send("Input.dispatchMouseEvent", { type: "mouseReleased", x: targetBox.x, y: targetBox.y, button: "left", clickCount: 1 });
    await sleep(1200);
    const activeThread = await readActiveThreadId(cdp);
    const visibleContent = await cdp.eval(`(() => {
      const s = window.__ux?.scroller?.();
      if (!s) return { visibleRows: 0, visibleChars: 0 };
      const rows = [...s.querySelectorAll('[data-index], .message[data-item-id]')].filter(window.__ux.visible);
      return { visibleRows: rows.length, visibleChars: window.__ux.visibleTextNoWs(s) };
    })()`);
    const data = await cdp.eval("window.__ux.stop()");
    const firstFrame = data.frames.find(f => (f.now ?? f.t) >= t0 && f.thread === THREAD_B && f.n > 0);
    // 统计整个首次打开落定窗口（1000ms）内全部提交，避免在异步测量/历史回包中段截断导致剧烈方差
    const commits = data.commits.filter(c => c[0] >= t0 && c[0] <= t0 + 1000);
    const total = commits.reduce((sum, c) => sum + (c[1] || 0), 0);
    const rootCommits = commits.filter(c => Boolean(c[4])).length;
    const limTotal = limits["E11.coldOpen.total"];
    const limRoot = limits["E11.coldOpen.rootCommits"];

    const reasons = [];
    if (!firstFrame || activeThread !== THREAD_B || visibleContent.visibleRows <= 0 || visibleContent.visibleChars < 50) {
      reasons.push(
        `首次打开 ${THREAD_B} 后内容未出现（当前会话=${activeThread ?? "空"}，首帧=${Boolean(firstFrame)}，可见行=${visibleContent.visibleRows}，可见字=${visibleContent.visibleChars}）`,
      );
    }

    return [
      makeCheckResult({
        id: "E11",
        target: "cold-open",
        device: "电脑",
        passed: total <= limTotal && rootCommits <= limRoot && data.errors.length === 0,
        unmeasuredReasons: reasons,
        preconditions: {
          activeThread,
          hasFirstFrame: Boolean(firstFrame),
          visibleRows: visibleContent.visibleRows,
          visibleChars: visibleContent.visibleChars,
        },
        value: { total, rootCommits, commits: commits.length, appearMs: firstFrame ? Math.round((firstFrame.now ?? firstFrame.t) - t0) : -1 },
        limit: { total: limTotal, rootCommits: limRoot },
        summary: `首开重算 ${total} 个组件（上限 ${limTotal}），根组件重算 ${rootCommits} 次（上限 ${limRoot}），耗时 ${firstFrame ? Math.round((firstFrame.now ?? firstFrame.t) - t0) : -1}ms`,
        rerunCmd: "npm run experience:check -- --only E11",
      }),
    ];
  } finally {
    await app.close();
  }
}
