// E7：会话 A 写 8 行草稿，切到没有草稿的 B，再切回 A，两边都离底 ≤ 1px。

import { makeCheckResult, round1, sleep } from "../probe.mjs";
import { buildHistory, clickElement, openWorkspaceApp, readActiveThreadId } from "../replay.mjs";

const THREAD_A = "th-conv-rich";
const THREAD_B = "th-tools";

async function readDraftState(cdp) {
  return cdp.eval(`(() => {
    const ed = document.querySelector(".ProseMirror, .prompt-editor");
    if (!ed || !window.__ux.visible(ed)) return { lines: 0, chars: 0 };
    const cleaned = (ed.innerText || "").replace(/\\u200b/g, "");
    const lines = cleaned
      .split(/\\r?\\n/)
      .map(s => s.trim())
      .filter(Boolean).length;
    const chars = cleaned.replace(/\\s+/g, "").length;
    return { lines, chars };
  })()`);
}

export async function measureE7InApp(cdp, limits, { threadA = THREAD_A, threadB = THREAD_B } = {}) {
  const go = id => clickElement(cdp, [`#sidebar-content [data-thread-id="${id}"]`, `[data-thread-id="${id}"]`]);
  const readOff = () =>
    cdp.eval(`(() => { const s = window.__ux.scroller(); return s ? +(s.scrollHeight - s.clientHeight - s.scrollTop).toFixed(1) : 999; })()`);

  const cur = await readActiveThreadId(cdp);
  if (cur !== threadA) {
    await go(threadA);
    await sleep(600);
  }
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
  const draftBefore = await readDraftState(cdp);

  await go(threadB);
  await sleep(1400);
  const threadAfterB = await readActiveThreadId(cdp);
  // T10 ② 用户要求：切到会话 B 后必须核对 B 的编辑框为空，否则记“没测到”
  const draftAtB = await readDraftState(cdp);
  const offB = round1(await readOff());

  await go(threadA);
  await sleep(1400);
  const threadAfterA = await readActiveThreadId(cdp);
  const draftAfter = await readDraftState(cdp);
  const offA = round1(await readOff());
  const errors = await cdp.eval("window.__ux.errors");

  const reasons = [];
  if (draftBefore.lines !== 8) reasons.push(`切换前 A 草稿仅 ${draftBefore.lines} 行（要求 8 行）`);
  if (threadAfterB !== threadB) reasons.push(`切到 B 后当前会话是 ${threadAfterB ?? "空"}（应为 ${threadB}）`);
  if (draftAtB.lines !== 0 || draftAtB.chars !== 0) {
    reasons.push(`切到 B 后编辑框不为空（实测 ${draftAtB.lines} 行 / ${draftAtB.chars} 字，要求为空）`);
  }
  if (threadAfterA !== threadA) reasons.push(`切回 A 后当前会话是 ${threadAfterA ?? "空"}（应为 ${threadA}）`);
  if (draftAfter.lines !== 8) reasons.push(`切回 A 后草稿仅剩 ${draftAfter.lines} 行（要求 8 行仍在）`);

  const maxOff = Math.max(offA, offB);
  const lim = limits["E7.offPx"];
  return makeCheckResult({
    id: "E7",
    target: "desktop",
    device: "电脑",
    passed: maxOff <= lim,
    errors,
    unmeasuredReasons: reasons,
    preconditions: {
      draftLinesBefore: draftBefore.lines,
      threadAfterB,
      draftLinesAtB: draftAtB.lines,
      draftCharsAtB: draftAtB.chars,
      threadAfterA,
      draftLinesAfter: draftAfter.lines,
    },
    value: { offB, offA },
    limit: lim,
    summary: `切到 B 离底 ${offB}px、切回 A 离底 ${offA}px，上限 ${lim}px`,
    rerunCmd: "npm run experience:check -- --only E7",
  });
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
    return [await measureE7InApp(app.cdp, limits)];
  } finally {
    await app.close();
  }
}
