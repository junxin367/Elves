// E13：结束后、切走再切回、整页重载三种状态的排版一致性（差 ≤ 1px）。
// 切回和重载时模拟后端返回录制里“结束后读到的真实历史”。

import { makeCheckResult, round1, sleep } from "../probe.mjs";
import { buildHistory, loadRecording, openWorkspaceApp, patchThreadBackend, prepareRecording, resolveFixturePath, syncMockTurn } from "../replay.mjs";

const THREAD_A = "th-conv-rich";
const THREAD_B = "th-tools";

function compareSnapshots(a, b) {
  if (!a || !b) return { maxDiffPx: 999, missingOrExtra: 999, notes: ["缺少快照"] };
  const mapA = new Map(a.map(x => [x[0], x]));
  let maxDiffPx = 0;
  let missingOrExtra = 0;
  const notes = [];
  for (const x of b) {
    const prev = mapA.get(x[0]);
    if (!prev) {
      missingOrExtra += 1;
      notes.push(`新增 ${x[0]}`);
    } else {
      const dt = Math.abs(prev[2] - x[2]);
      const dh = Math.abs(prev[3] - x[3]);
      const d = Math.max(dt, dh);
      if (d > maxDiffPx) maxDiffPx = d;
      if (d > 1) notes.push(`${x[0]} 顶${prev[2]}→${x[2]} 高${prev[3]}→${x[3]}`);
    }
  }
  for (const prev of a) {
    if (!b.some(x => x[0] === prev[0])) {
      missingOrExtra += 1;
      notes.push(`消失 ${prev[0]}`);
    }
  }
  return { maxDiffPx: round1(maxDiffPx), missingOrExtra, notes: notes.slice(0, 5) };
}

export async function runE13({ fixtureName, device, assetRoot, fixturesDir, limits }) {
  const mobile = device === "手机";
  const raw = loadRecording(resolveFixturePath(fixturesDir, fixtureName));
  const baseA = buildHistory(3);
  const baseB = buildHistory(3, { prefix: "b" });
  const turn = { id: "live-1", status: "inProgress", items: [] };
  const prepared = prepareRecording(raw, {
    threadId: THREAD_A,
    turn,
    historyIds: baseA.map(t => t.id),
  });

  const app = await openWorkspaceApp({
    assetRoot,
    history: { [THREAD_A]: baseA, [THREAD_B]: baseB },
    startThread: THREAD_A,
    mobile,
    desktop: !mobile,
    width: mobile ? 390 : 1440,
    height: 3000,
    cpu: 1,
    patchState: patchThreadBackend(THREAD_A, prepared.backend),
  });

  try {
    const { mock, cdp } = app;
    // R7 用户要求：包含直接放在 .markdown 下的表格（.markdown > .table-scroll），并仅统计可见行与可见块
    const snap = () =>
      cdp.eval(`(() => {
        const s = window.__ux.scroller();
        const list = s?.querySelector('[data-role="virtual-transcript-list"]');
        if (!list) return null;
        const all = [...list.children].filter(r => r.hasAttribute("data-index") && window.__ux.visible(r));
        const u = all.filter(r => r.querySelector(".user-bubble")).at(-1);
        if (!u) return null;
        const base = u.getBoundingClientRect().top;
        const answerIds = ${JSON.stringify(prepared.ids)};
        const items = [];
        let answerBlocks = 0;
        for (const row of all) {
          const r = row.getBoundingClientRect();
          if (r.top < base - 1) continue;
          const isAnswer = answerIds.includes(row.getAttribute("data-row-id"));
          const id = row === u ? "u" : isAnswer ? "a" : row.getAttribute("data-row-id");
          items.push([id, "行", +(r.top - base).toFixed(1), +r.height.toFixed(1)]);
          if (isAnswer) {
            const blocks = [...row.querySelectorAll(".md-block, .code-block, .markdown > .table-scroll")].filter(window.__ux.visible);
            blocks.forEach((b, i) => {
              const br = b.getBoundingClientRect();
              items.push([id + "#" + i, (b.textContent || "").slice(0, 10), +(br.top - base).toFixed(1), +br.height.toFixed(1)]);
            });
            answerBlocks += blocks.length;
          }
        }
        return { items, answerBlocks };
      })()`);

    for (let i = 0; i < prepared.events.length; i += 1) {
      prepared.apply(prepared.events[i][1]);
      syncMockTurn(mock, THREAD_A, turn, baseA);
      mock.pushEvent(prepared.events[i][1]);
      await sleep(i ? Math.min(25, prepared.events[i][0] - prepared.events[i - 1][0]) : 0);
    }
    await sleep(1600);
    const doneSnap = await snap();

    if (prepared.history.length > 0) {
      const settledTurn = structuredClone(prepared.history.at(-1));
      settledTurn.status = "completed";
      syncMockTurn(mock, THREAD_A, settledTurn, baseA);
    }

    await cdp.eval(`location.hash = "#thread=${THREAD_B}"; 1`);
    await sleep(900);
    await cdp.eval(`location.hash = "#thread=${THREAD_A}"; 1`);
    await sleep(1000);
    const backSnap = await snap();

    await cdp.navigateAndWaitLoad(`${mock.baseUrl}/#thread=${THREAD_A}`);
    await sleep(150);
    await cdp.send("Page.reload");
    await sleep(2400);
    const reloadSnap = await snap();
    const errors = await cdp.eval("window.__ux.errors");

    const doneBlocks = doneSnap?.answerBlocks ?? 0;
    const backBlocks = backSnap?.answerBlocks ?? 0;
    const reloadBlocks = reloadSnap?.answerBlocks ?? 0;
    const reasons = [];
    if (!doneSnap || !backSnap || !reloadSnap) {
      reasons.push(`缺少状态快照（结束=${Boolean(doneSnap)}，切回=${Boolean(backSnap)}，重载=${Boolean(reloadSnap)}）`);
    } else if (doneBlocks < 10 || backBlocks < 10 || reloadBlocks < 10) {
      reasons.push(`正文可见块数不足 10 个（结束 ${doneBlocks}，切回 ${backBlocks}，重载 ${reloadBlocks}）`);
    } else if (doneBlocks !== backBlocks || doneBlocks !== reloadBlocks) {
      reasons.push(`三种状态正文块数不同（结束 ${doneBlocks}，切回 ${backBlocks}，重载 ${reloadBlocks}）`);
    }

    const diffBack = compareSnapshots(doneSnap?.items ?? null, backSnap?.items ?? null);
    const diffReload = compareSnapshots(doneSnap?.items ?? null, reloadSnap?.items ?? null);
    const maxDiffPx = Math.max(diffBack.maxDiffPx, diffReload.maxDiffPx);
    const missingOrExtra = diffBack.missingOrExtra + diffReload.missingOrExtra;
    const lim = limits["E13.diffPx"];
    const passed = maxDiffPx <= lim && missingOrExtra === 0 && errors.length === 0;
    const detail = [...diffBack.notes.map(n => `切回:${n}`), ...diffReload.notes.map(n => `重载:${n}`)].join("；");
    return [
      makeCheckResult({
        id: "E13",
        target: fixtureName,
        device,
        passed,
        unmeasuredReasons: reasons,
        preconditions: { doneBlocks, backBlocks, reloadBlocks },
        value: { maxDiffPx, missingOrExtra },
        limit: { maxDiffPx: lim, missingOrExtra: 0 },
        summary: `最大偏差 ${maxDiffPx}px（切回 ${diffBack.maxDiffPx}px / 重载 ${diffReload.maxDiffPx}px），增减块 ${missingOrExtra}，上限 ${lim}px${detail ? ` [${detail}]` : ""}`,
        rerunCmd: "npm run experience:check -- --only E13",
      }),
    ];
  } finally {
    await app.close();
  }
}
