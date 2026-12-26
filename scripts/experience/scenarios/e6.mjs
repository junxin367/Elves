// E6（UI-037）：宽 1600，AGY 执行中开文件标签页，再来一段新思考，末行到输入区空白 ≤ 30px。

import { buildThoughtFollowUpPlan } from "../derive.mjs";
import { makeCheckResult, round1, sleep } from "../probe.mjs";
import {
  buildHistory,
  loadRecording,
  openFileTabFromMenu,
  openWorkspaceApp,
  patchThreadBackend,
  prepareRecording,
  resolveFixturePath,
  syncMockTurn,
} from "../replay.mjs";

const THREAD_ID = "th-conv-rich";

export async function runE6({ assetRoot, fixturesDir, limits }) {
  const raw = loadRecording(resolveFixturePath(fixturesDir, "agy-plain"));
  const baseHistory = buildHistory(8);
  const turn = { id: "live-e6", status: "inProgress", items: [] };
  const prepared = prepareRecording(raw, {
    threadId: THREAD_ID,
    turn,
    historyIds: baseHistory.map(t => t.id),
  });
  const plan = buildThoughtFollowUpPlan(prepared.events, THREAD_ID);
  const secondThoughtId = plan.afterOpen.at(-1)?.params?.item?.id ?? "";

  const app = await openWorkspaceApp({
    assetRoot,
    history: { [THREAD_ID]: baseHistory },
    startThread: THREAD_ID,
    width: 1600,
    height: 993,
    patchState: patchThreadBackend(THREAD_ID, "antigravity"),
  });

  try {
    const { mock, cdp } = app;
    const emit = async list => {
      for (const ev of list) {
        prepared.apply(ev);
        syncMockTurn(mock, THREAD_ID, turn, baseHistory);
        mock.pushEvent(ev);
      }
    };
    await emit(plan.beforeOpen);
    await sleep(600);
    await openFileTabFromMenu(cdp);
    await sleep(300);
    await emit(plan.afterOpen);
    await sleep(600);

    const measured = await cdp.eval(`(() => {
      const s = window.__ux.scroller();
      const b = s.getBoundingClientRect();
      const visibleRows = [...s.querySelectorAll("[data-index]")].filter(window.__ux.visible);
      const last = visibleRows.at(-1);
      const blankPx = last ? +(b.bottom - last.getBoundingClientRect().bottom).toFixed(1) : 999;
      const buf = parseFloat(getComputedStyle(s).getPropertyValue("--messages-shrink-buffer")) || 0;
      const readerWidth = window.__ux.readerWidth();
      const visibleTabs = [...document.querySelectorAll(".workspace-reader [role='tab']")].filter(window.__ux.visible).length;
      const secondId = ${JSON.stringify(secondThoughtId)};
      const matchedThoughtEl = secondId
        ? [...s.querySelectorAll('[data-activity-item-ids], [data-row-id]')].find(el => {
            if (!window.__ux.visible(el)) return false;
            const ids = (el.getAttribute("data-activity-item-ids") || "").split(/\\s+/);
            return el.getAttribute("data-row-id") === secondId || ids.includes(secondId);
          })
        : null;
      const hasSecondThought = Boolean(matchedThoughtEl) && window.__ux.hasThinkingRow(s);
      return {
        blankPx,
        buf: +buf.toFixed(1),
        readerWidth,
        visibleTabs,
        hasSecondThought,
        errors: [...window.__ux.errors],
      };
    })()`);

    const reasons = [];
    if (!(measured.readerWidth > 50 && measured.visibleTabs > 0)) {
      reasons.push(`标签页未打开（面板宽 ${measured.readerWidth}px，可见标签 ${measured.visibleTabs}）`);
    }
    if (!measured.hasSecondThought) {
      reasons.push(`新的一段思考（${secondThoughtId}）未在页面上出现`);
    }

    const lim = limits["E6.blankPx"];
    const blankPx = round1(measured.blankPx);
    return [
      makeCheckResult({
        id: "E6",
        target: "antigravity",
        device: "电脑",
        passed: blankPx <= lim,
        errors: measured.errors,
        unmeasuredReasons: reasons,
        preconditions: {
          readerWidth: measured.readerWidth,
          visibleTabs: measured.visibleTabs,
          hasSecondThought: measured.hasSecondThought,
        },
        value: blankPx,
        limit: lim,
        summary: `末行到输入区空白 ${blankPx}px（缓冲 ${measured.buf}px），上限 ${lim}px`,
        rerunCmd: "npm run experience:check -- --only E6",
      }),
    ];
  } finally {
    await app.close();
  }
}
