// E7：会话 A 写 8 行草稿，切到没有草稿的 B，再切回 A，两边都离底 ≤ 1px。

import { makeCheckResult, round1, sleep } from "../probe.mjs";
import { buildHistory, clickElement, openWorkspaceApp, readActiveThreadId } from "../replay.mjs";

const THREAD_A = "th-conv-rich";
const THREAD_B = "th-tools";

async function readDraftLineCount(cdp) {
  return cdp.eval(`(() => {
    const ed = document.querySelector(".ProseMirror, .prompt-editor");
    if (!ed || !window.__ux.visible(ed)) return 0;
    return (ed.innerText || "")
      .replace(/\\u200b/g, "")
      .split(/\\r?\\n/)
      .map(s => s.trim())
      .filter(Boolean).length;
  })()`);
}

export async function runE7({ assetRoot, limits }) {
  const app = await openWorkspaceApp({
    assetRoot,
    history: { [THREAD_A]: buildHistory(12), [THREAD_B]: buildHistory(12, { prefix: "b" }) },
    startThread: THREAD_A,
    width: 1440,
    height: 900,
  });

  try {
    const { cdp } = app;
    const go = id => clickElement(cdp, [`#sidebar-content [data-thread-id="${id}"]`, `[data-thread-id="${id}"]`]);
    const readOff = () =>
      cdp.eval(`(() => { const s = window.__ux.scroller(); return s ? +(s.scrollHeight - s.clientHeight - s.scrollTop).toFixed(1) : 999; })()`);

    await clickElement(cdp, [".ProseMirror", ".prompt-editor"]);
    await sleep(150);
    for (let i = 0; i < 8; i += 1) {
      await cdp.send("Input.insertText", { text: `第 ${i + 1} 行草稿：检查滚动位置` });
      if (i < 7) {
        await cdp.send("Input.dispatchKeyEvent", { type: "keyDown", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, modifiers: 8 });
        await cdp.send("Input.dispatchKeyEvent", { type: "keyUp", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, modifiers: 8 });
      }
    }
    await sleep(700);
    const draftLinesBefore = await readDraftLineCount(cdp);

    await go(THREAD_B);
    await sleep(1400);
    const threadAfterB = await readActiveThreadId(cdp);
    const offB = round1(await readOff());

    await go(THREAD_A);
    await sleep(1400);
    const threadAfterA = await readActiveThreadId(cdp);
    const draftLinesAfter = await readDraftLineCount(cdp);
    const offA = round1(await readOff());
    const errors = await cdp.eval("window.__ux.errors");

    const reasons = [];
    if (draftLinesBefore !== 8) reasons.push(`切换前 A 草稿仅 ${draftLinesBefore} 行（要求 8 行）`);
    if (threadAfterB !== THREAD_B) reasons.push(`切到 B 后当前会话是 ${threadAfterB ?? "空"}（应为 ${THREAD_B}）`);
    if (threadAfterA !== THREAD_A) reasons.push(`切回 A 后当前会话是 ${threadAfterA ?? "空"}（应为 ${THREAD_A}）`);
    if (draftLinesAfter !== 8) reasons.push(`切回 A 后草稿仅剩 ${draftLinesAfter} 行（要求 8 行仍在）`);

    const maxOff = Math.max(offA, offB);
    const lim = limits["E7.offPx"];
    return [
      makeCheckResult({
        id: "E7",
        target: "desktop",
        device: "电脑",
        passed: maxOff <= lim && errors.length === 0,
        unmeasuredReasons: reasons,
        preconditions: { draftLinesBefore, threadAfterB, threadAfterA, draftLinesAfter },
        value: { offB, offA },
        limit: lim,
        summary: `切到 B 离底 ${offB}px、切回 A 离底 ${offA}px，上限 ${lim}px`,
        rerunCmd: "npm run experience:check -- --only E7",
      }),
    ];
  } finally {
    await app.close();
  }
}
