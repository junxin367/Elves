// E8：依次打开 4 个会话，其中一个翻到中间：后台 3 个会话无参与排版的元素，切回后阅读位置不变。

import { makeCheckResult, round1, sleep } from "../probe.mjs";
import { buildHistory, clickElement, openWorkspaceApp, readActiveThreadId } from "../replay.mjs";

const THREAD_IDS = ["th-conv-rich", "th-tools", "th-queued", "th-approvals"];

export async function runE8({ assetRoot, limits }) {
  const [A, B, C, D] = THREAD_IDS;
  const app = await openWorkspaceApp({
    assetRoot,
    history: {
      [A]: buildHistory(30),
      [B]: buildHistory(12, { prefix: "b" }),
      [C]: buildHistory(12, { prefix: "c" }),
      [D]: buildHistory(12, { prefix: "d" }),
    },
    startThread: A,
    width: 1440,
    height: 1000,
  });

  try {
    const { cdp } = app;
    const go = async id => {
      await clickElement(cdp, [`#sidebar-content [data-thread-id="${id}"]`, `[data-thread-id="${id}"]`]);
      await sleep(900);
    };
    await go(B);
    await go(C);
    await go(D);
    await go(A);

    const center = await cdp.eval(
      `(() => { const r = window.__ux.scroller().getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; })()`,
    );
    for (let k = 0; k < 12; k += 1) {
      await cdp.send("Input.dispatchMouseEvent", { type: "mouseWheel", x: center.x, y: center.y, deltaX: 0, deltaY: -300 });
      await sleep(50);
    }
    await sleep(600);

    const scrollState = await cdp.eval(`(() => {
      const s = window.__ux.scroller();
      const b = s.getBoundingClientRect();
      const dist = Math.round(s.scrollHeight - s.clientHeight - s.scrollTop);
      let anchor = null;
      for (const e of s.querySelectorAll("p, li, h2, h3, pre, .user-bubble")) {
        if (!window.__ux.visible(e)) continue;
        const r = e.getBoundingClientRect();
        if (r.top >= b.top + 60) {
          anchor = [(e.closest("[data-row-id]")?.getAttribute("data-row-id") || "") + "|" + (e.textContent || "").slice(0, 18), +(r.top - b.top).toFixed(1)];
          break;
        }
      }
      return { dist, anchor };
    })()`);
    const beforeAnchor = scrollState.anchor;

    await go(B);
    const threadAtB = await readActiveThreadId(cdp);
    const hiddenLayout = await cdp.eval(`(() => {
      const slots = [...document.querySelectorAll("[data-main-keepalive-slot][hidden]")];
      let laidOut = 0;
      for (const slot of slots) {
        if (getComputedStyle(slot).display === "none") continue;
        for (const el of slot.querySelectorAll("[data-index], p, pre, .user-bubble")) {
          const r = el.getBoundingClientRect();
          if (r.width > 0 && r.height > 0) laidOut += 1;
        }
      }
      return { hiddenSlots: slots.length, laidOut };
    })()`);

    await go(A);
    const threadBackA = await readActiveThreadId(cdp);
    const afterTop = beforeAnchor
      ? await cdp.eval(`(() => {
          const s = window.__ux.scroller();
          const b = s.getBoundingClientRect();
          const [row, text] = ${JSON.stringify(beforeAnchor[0])}.split("|");
          for (const e of s.querySelectorAll('[data-row-id="' + row + '"] p, [data-row-id="' + row + '"] li, [data-row-id="' + row + '"] h2, [data-row-id="' + row + '"] h3, [data-row-id="' + row + '"] pre, [data-row-id="' + row + '"] .user-bubble')) {
            if ((e.textContent || "").startsWith(text)) return +(e.getBoundingClientRect().top - b.top).toFixed(1);
          }
          return null;
        })()`)
      : null;

    const errors = await cdp.eval("window.__ux.errors");
    const reasons = [];
    if (hiddenLayout.hiddenSlots !== 3) reasons.push(`后台会话槽仅 ${hiddenLayout.hiddenSlots} 个（要求 3 个）`);
    if (!(scrollState.dist > 100)) reasons.push(`上翻后离底 ${scrollState.dist}px ≤ 100px`);
    if (!beforeAnchor) reasons.push("上翻后未定位到阅读锚点");
    if (threadAtB !== B) reasons.push(`切到 B 后当前会话是 ${threadAtB ?? "空"}（应为 ${B}）`);
    if (threadBackA !== A) reasons.push(`切回 A 后当前会话是 ${threadBackA ?? "空"}（应为 ${A}）`);
    if (beforeAnchor && afterTop === null) reasons.push("切回 A 后未找到原阅读锚点元素");

    const driftPx = beforeAnchor && afterTop !== null ? round1(Math.abs(afterTop - beforeAnchor[1])) : 999;
    const limNodes = limits["E8.hiddenLayoutNodes"];
    const limDrift = limits["E8.readDriftPx"];
    const passed = hiddenLayout.laidOut <= limNodes && driftPx <= limDrift && errors.length === 0;
    return [
      makeCheckResult({
        id: "E8",
        target: "desktop",
        device: "电脑",
        passed,
        unmeasuredReasons: reasons,
        preconditions: {
          hiddenSlots: hiddenLayout.hiddenSlots,
          distAfterScrollUpPx: scrollState.dist,
          threadAtB,
          threadBackA,
        },
        value: { hiddenLayoutNodes: hiddenLayout.laidOut, readDriftPx: driftPx },
        limit: { hiddenLayoutNodes: limNodes, readDriftPx: limDrift },
        summary: `后台 ${hiddenLayout.hiddenSlots} 槽参与排版元素 ${hiddenLayout.laidOut} 个（上限 ${limNodes}），切回偏移 ${driftPx}px（上限 ${limDrift}px）`,
        rerunCmd: "npm run experience:check -- --only E8",
      }),
    ];
  } finally {
    await app.close();
  }
}
