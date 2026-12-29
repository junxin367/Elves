// E13：结束后、切走再切回、整页重载三种状态的排版一致性（差 ≤ 1px）。
// 切回和重载时模拟后端原样返回录制里“结束后读到的真实历史”（不篡改轮次状态），并对比顶、高、左、宽及与上一轮的距离。

import { waitForPageCondition } from "../../harness-browser-cdp.mjs";
import { makeCheckResult, round1, sleep } from "../probe.mjs";
import {
  buildHistory,
  loadRecording,
  openWorkspaceApp,
  patchThreadBackend,
  prepareRecording,
  resolveFixturePath,
  switchThreadInApp,
  syncMockTurn,
} from "../replay.mjs";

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
      const dl = Math.abs((prev[4] ?? 0) - (x[4] ?? 0));
      const dw = Math.abs((prev[5] ?? 0) - (x[5] ?? 0));
      const d = Math.max(dt, dh, dl, dw);
      if (d > maxDiffPx) maxDiffPx = d;
      if (d > 1) {
        const parts = [];
        if (dt > 1) parts.push(`顶${prev[2]}→${x[2]}`);
        if (dh > 1) parts.push(`高${prev[3]}→${x[3]}`);
        if (dl > 1) parts.push(`左${prev[4]}→${x[4]}`);
        if (dw > 1) parts.push(`宽${prev[5]}→${x[5]}`);
        notes.push(`${x[0]} ${parts.join(" ")}`);
      }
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

/** 在已放完回答的同一浏览器实例上测量 E13（结束后、切走再切回、整页重载三种状态排版差 ≤ 1px），供独立 runE13 与 turn-plain 复用。 */
export async function measureE13AfterPlayback({
  app,
  prepared,
  baseHistory,
  threadId = THREAD_A,
  otherThreadId = THREAD_B,
  fixtureName,
  device,
  limits,
  expandViewportTo3000 = false,
}) {
  const { mock, cdp } = app;
  const mobile = device === "手机";
  if (expandViewportTo3000) {
    await cdp.send("Emulation.setDeviceMetricsOverride", {
      width: mobile ? 390 : 1440,
      height: 3000,
      deviceScaleFactor: 1,
      mobile,
    });
    await sleep(350);
  }
  // R7 + T8 ① 用户要求：包含 .markdown > .table-scroll、仅统计可见行块，并记录与上一轮的距离、左边、宽度
  const snap = () =>
    cdp.eval(`(() => {
      const s = window.__ux.scroller();
      const list = s?.querySelector('[data-role="virtual-transcript-list"]');
      if (!list) return null;
      const sLeft = s.getBoundingClientRect().left;
      const all = [...list.children].filter(r => r.hasAttribute("data-index") && window.__ux.visible(r));
      let uIdx = -1;
      for (let i = all.length - 1; i >= 0; i -= 1) {
        if (all[i].querySelector(".user-bubble")) {
          uIdx = i;
          break;
        }
      }
      if (uIdx < 0) return null;
      const u = all[uIdx];
      const uRect = u.getBoundingClientRect();
      const base = uRect.top;
      const prevRow = uIdx > 0 ? all[uIdx - 1] : null;
      const prevTurnGap = prevRow ? +(base - prevRow.getBoundingClientRect().bottom).toFixed(1) : null;
      const answerIds = ${JSON.stringify(prepared.ids)};
      const items = [];
      if (prevTurnGap !== null) {
        items.push(["prev-turn-gap", "距上一轮", prevTurnGap, 0, 0, 0]);
      }
      let answerBlocks = 0;
      for (const row of all) {
        const r = row.getBoundingClientRect();
        if (r.top < base - 1) continue;
        const isAnswer = answerIds.includes(row.getAttribute("data-row-id"));
        const id = row === u ? "u" : isAnswer ? "a" : row.getAttribute("data-row-id");
        items.push([id, "行", +(r.top - base).toFixed(1), +r.height.toFixed(1), +(r.left - sLeft).toFixed(1), +r.width.toFixed(1)]);
        if (isAnswer) {
          const blocks = [...row.querySelectorAll(".md-block, .code-block, .markdown > .table-scroll")].filter(window.__ux.visible);
          blocks.forEach((b, i) => {
            const br = b.getBoundingClientRect();
            items.push([
              id + "#" + i,
              (b.textContent || "").slice(0, 10),
              +(br.top - base).toFixed(1),
              +br.height.toFixed(1),
              +(br.left - sLeft).toFixed(1),
              +br.width.toFixed(1),
            ]);
          });
          answerBlocks += blocks.length;
        }
      }
      return { items, answerBlocks, prevTurnGap };
    })()`);

  const doneSnap = await snap();

  // T8 ① 用户要求：原样返回录制历史里的轮次，不改写 status
  if (prepared.history.length > 0) {
    const settledTurn = structuredClone(prepared.history.at(-1));
    syncMockTurn(mock, threadId, settledTurn, baseHistory);
  }

  // 等待目标线程页面挂载且自身排版连续稳定后再拍快照（不以与 doneSnap 的偏差为条件，确保真实排版回归必被检出）
  const waitReasons = [];
  const waitForThreadRendered = async (targetThreadId, { stageLabel, minStableMs, requireFreshDocument = false }) => {
    const readyExpr = `(() => {
      ${requireFreshDocument ? "if (window.__e13BeforeReload === true) return false;" : ""}
      const s = window.__ux?.scroller?.();
      const pane = s?.closest?.(".conversation-pane");
      if (!s || pane?.getAttribute("data-thread-id") !== ${JSON.stringify(targetThreadId)}) return false;
      const list = s.querySelector('[data-role="virtual-transcript-list"]');
      if (!list) return false;
      const all = [...list.children].filter(r => r.hasAttribute("data-index") && window.__ux.visible(r));
      let uIdx = -1;
      for (let i = all.length - 1; i >= 0; i -= 1) {
        if (all[i].querySelector(".user-bubble")) {
          uIdx = i;
          break;
        }
      }
      if (uIdx <= 0) return false;
      const answerIds = ${JSON.stringify(prepared.ids)};
      const uTop = all[uIdx].getBoundingClientRect().top;
      let blocks = 0;
      for (const row of all) {
        if (row.getBoundingClientRect().top < uTop - 1) continue;
        if (answerIds.includes(row.getAttribute("data-row-id"))) {
          blocks += [...row.querySelectorAll(".md-block, .code-block, .markdown > .table-scroll")].filter(window.__ux.visible).length;
        }
      }
      return blocks >= 1;
    })()`;
    try {
      await waitForPageCondition(cdp, readyExpr, { timeoutMs: 15000, intervalMs: 25 });
    } catch (err) {
      if (!String(err?.message || "").includes("等待真实页面条件超时")) throw err;
      waitReasons.push(`${stageLabel}后目标会话（${targetThreadId}）有效渲染行等待超时`);
      return;
    }
    const maxWaitMs = Math.max(4000, minStableMs + 3000);
    await cdp.eval(`new Promise(resolve => {
      const answerIds = ${JSON.stringify(prepared.ids)};
      const minStableMs = ${Number(minStableMs)};
      const maxWaitMs = ${Number(maxWaitMs)};
      const readSig = () => {
        const s = window.__ux?.scroller?.();
        const list = s?.querySelector('[data-role="virtual-transcript-list"]');
        if (!list) return "";
        const sLeft = s.getBoundingClientRect().left;
        const all = [...list.children].filter(r => r.hasAttribute("data-index") && window.__ux.visible(r));
        let uIdx = -1;
        for (let i = all.length - 1; i >= 0; i -= 1) {
          if (all[i].querySelector(".user-bubble")) {
            uIdx = i;
            break;
          }
        }
        if (uIdx <= 0) return "";
        const base = all[uIdx].getBoundingClientRect().top;
        const parts = [];
        for (const row of all) {
          const r = row.getBoundingClientRect();
          if (r.top < base - 1) continue;
          const id = row.getAttribute("data-row-id") || "";
          parts.push(id + ":" + (r.top - base).toFixed(1) + "," + r.height.toFixed(1) + "," + (r.left - sLeft).toFixed(1) + "," + r.width.toFixed(1));
          if (answerIds.includes(id)) {
            const blocks = [...row.querySelectorAll(".md-block, .code-block, .markdown > .table-scroll")].filter(window.__ux.visible);
            parts.push("b=" + blocks.length);
          }
        }
        return parts.join("|");
      };
      const started = performance.now();
      let lastSig = "";
      let stableSince = started;
      let stableFrames = 0;
      const tick = () => {
        const now = performance.now();
        const sig = readSig();
        if (sig && sig === lastSig) {
          stableFrames += 1;
          if (stableFrames >= 3 && now - stableSince >= minStableMs) {
            resolve(1);
            return;
          }
        } else {
          lastSig = sig;
          stableSince = now;
          stableFrames = 0;
        }
        if (now - started >= maxWaitMs) {
          resolve(0);
          return;
        }
        requestAnimationFrame(tick);
      };
      requestAnimationFrame(tick);
    })`);
  };

  await switchThreadInApp(cdp, otherThreadId, 0);
  await switchThreadInApp(cdp, threadId, 0);
  await waitForThreadRendered(threadId, { stageLabel: "切回", minStableMs: 1000 });
  const backSnap = await snap();
  const errorsBeforeReload = await cdp.eval("window.__ux.errors");

  // 标记旧文档后触发整页重载，等待 Page.loadEventFired 与新文档目标轮次稳定挂载后再拍 reloadSnap
  await cdp.eval("window.__e13BeforeReload = true; 1");
  const reloadDone = new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      cdp.off("Page.loadEventFired", onLoad);
      reject(new Error("等待 Page.reload 后 Page.loadEventFired 超时"));
    }, 15000);
    const onLoad = () => {
      clearTimeout(timer);
      cdp.off("Page.loadEventFired", onLoad);
      resolve();
    };
    cdp.on("Page.loadEventFired", onLoad);
  });
  await cdp.send("Page.reload");
  await reloadDone;
  await waitForThreadRendered(threadId, { stageLabel: "重载", minStableMs: 1200, requireFreshDocument: true });
  const reloadSnap = await snap();
  const errorsAfterReload = await cdp.eval("window.__ux.errors");
  const errors = [...(Array.isArray(errorsBeforeReload) ? errorsBeforeReload : []), ...(Array.isArray(errorsAfterReload) ? errorsAfterReload : [])];

  const doneBlocks = doneSnap?.answerBlocks ?? 0;
  const backBlocks = backSnap?.answerBlocks ?? 0;
  const reloadBlocks = reloadSnap?.answerBlocks ?? 0;
  const reasons = [...waitReasons];
  if (!doneSnap || !backSnap || !reloadSnap) {
    reasons.push(`缺少状态快照（结束=${Boolean(doneSnap)}，切回=${Boolean(backSnap)}，重载=${Boolean(reloadSnap)}）`);
  } else if (doneBlocks < 10 || backBlocks < 10 || reloadBlocks < 10) {
    reasons.push(`正文可见块数不足 10 个（结束 ${doneBlocks}，切回 ${backBlocks}，重载 ${reloadBlocks}）`);
  } else if (doneBlocks !== backBlocks || doneBlocks !== reloadBlocks) {
    reasons.push(`三种状态正文块数不同（结束 ${doneBlocks}，切回 ${backBlocks}，重载 ${reloadBlocks}）`);
  } else if (doneSnap.prevTurnGap === null || backSnap.prevTurnGap === null || reloadSnap.prevTurnGap === null) {
    reasons.push("未测到与上一轮的距离");
  }

  const diffBack = compareSnapshots(doneSnap?.items ?? null, backSnap?.items ?? null);
  const diffReload = compareSnapshots(doneSnap?.items ?? null, reloadSnap?.items ?? null);
  const maxDiffPx = Math.max(diffBack.maxDiffPx, diffReload.maxDiffPx);
  const missingOrExtra = diffBack.missingOrExtra + diffReload.missingOrExtra;
  const lim = limits["E13.diffPx"];
  const passed = maxDiffPx <= lim && missingOrExtra === 0;
  const detail = [...diffBack.notes.map(n => `切回:${n}`), ...diffReload.notes.map(n => `重载:${n}`)].join("；");
  return makeCheckResult({
    id: "E13",
    target: fixtureName,
    device,
    passed,
    errors,
    unmeasuredReasons: reasons,
    preconditions: {
      doneBlocks,
      backBlocks,
      reloadBlocks,
      prevTurnGap: { done: doneSnap?.prevTurnGap ?? null, back: backSnap?.prevTurnGap ?? null, reload: reloadSnap?.prevTurnGap ?? null },
    },
    value: { maxDiffPx, missingOrExtra },
    limit: { maxDiffPx: lim, missingOrExtra: 0 },
    summary: `最大偏差 ${maxDiffPx}px（切回 ${diffBack.maxDiffPx}px / 重载 ${diffReload.maxDiffPx}px），增减块 ${missingOrExtra}，上限 ${lim}px${detail ? ` [${detail}]` : ""}`,
    rerunCmd: "npm run experience:check -- --only E13",
  });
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
    const { mock } = app;
    for (let i = 0; i < prepared.events.length; i += 1) {
      prepared.apply(prepared.events[i][1]);
      syncMockTurn(mock, THREAD_A, turn, baseA);
      mock.pushEvent(prepared.events[i][1]);
      await sleep(i ? Math.min(25, prepared.events[i][0] - prepared.events[i - 1][0]) : 0);
    }
    await sleep(1600);
    return [
      await measureE13AfterPlayback({
        app,
        prepared,
        baseHistory: baseA,
        threadId: THREAD_A,
        otherThreadId: THREAD_B,
        fixtureName,
        device,
        limits,
      }),
    ];
  } finally {
    await app.close();
  }
}
