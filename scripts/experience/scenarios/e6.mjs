// E6（UI-037）：宽 1600，AGY 执行中开文件标签页，再来一段新思考，末行到输入区空白 ≤ 30px。

import { waitForPageCondition } from "../../harness-browser-cdp.mjs";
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
  const firstThoughtId = plan.beforeOpen.at(-1)?.params?.item?.id ?? "";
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
    const thoughtVisibleExpr = thoughtId => `(() => {
      const s = window.__ux?.scroller?.();
      if (!s) return false;
      const targetId = ${JSON.stringify(thoughtId)};
      const matched = targetId
        ? [...s.querySelectorAll('[data-activity-item-ids], [data-row-id]')].some(el => {
            if (!window.__ux.visible(el)) return false;
            const ids = (el.getAttribute("data-activity-item-ids") || "").split(/\\s+/);
            return el.getAttribute("data-row-id") === targetId || ids.includes(targetId);
          })
        : false;
      return matched && window.__ux.hasThinkingRow(s);
    })()`;
    const waitUntilReady = async (expr, timeoutMs = 5000) => {
      try {
        await waitForPageCondition(cdp, expr, { timeoutMs, intervalMs: 25 });
        return true;
      } catch (err) {
        if (!String(err?.message || "").includes("等待真实页面条件超时")) throw err;
        return false;
      }
    };
    const waitTwoFrames = () => cdp.eval(`new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))`);
    const reasons = [];

    await emit(plan.beforeOpen);
    const firstThoughtReady = await waitUntilReady(thoughtVisibleExpr(firstThoughtId));
    if (!firstThoughtReady) {
      reasons.push(`开标签页前的首段思考（${firstThoughtId || "未知"}）等待超时`);
    }
    await waitTwoFrames();

    await openFileTabFromMenu(cdp);
    await waitUntilReady(`(() => {
      const readerWidth = window.__ux?.readerWidth?.() ?? 0;
      const visibleTabs = [...document.querySelectorAll(".workspace-reader [role='tab']")].filter(window.__ux.visible).length;
      return readerWidth > 50 && visibleTabs > 0;
    })()`);
    await waitTwoFrames();

    await emit(plan.afterOpen);
    await waitUntilReady(thoughtVisibleExpr(secondThoughtId));
    // 保留 600ms 退场回缩观察窗，覆盖 activityStreamModel.ts 120ms 入场延迟 + 560ms 退场回缩全周期后再采集 blankPx
    await sleep(600);
    await waitTwoFrames();

    const measured = await cdp.eval(`(() => {
      const s = window.__ux.scroller();
      const b = s.getBoundingClientRect();
      const composerArea = s.closest('.conversation-pane')?.querySelector('[data-role="composer-area"]');
      const hasComposerArea = Boolean(composerArea && window.__ux.visible(composerArea));
      const bottomRef = hasComposerArea ? composerArea.getBoundingClientRect().top : b.bottom;
      const visibleRows = [...s.querySelectorAll("[data-index]")].filter(window.__ux.visible);
      const last = visibleRows.at(-1);
      const blankPx = last ? +(bottomRef - last.getBoundingClientRect().bottom).toFixed(1) : 999;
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
        hasComposerArea,
        buf: +buf.toFixed(1),
        readerWidth,
        visibleTabs,
        hasSecondThought,
        errors: [...window.__ux.errors],
      };
    })()`);

    if (!measured.hasComposerArea) {
      reasons.push('缺少可见的 [data-role="composer-area"] 输入区参照，无法验证末行到输入区空白');
    }
    if (!(measured.readerWidth > 50 && measured.visibleTabs > 0)) {
      reasons.push(`标签页未打开（面板宽 ${measured.readerWidth}px，可见标签 ${measured.visibleTabs}）`);
    }
    if (!measured.hasSecondThought) {
      reasons.push(`新的一段思考（${secondThoughtId}）未在页面上出现`);
    }

    const lim = limits["E6.blankPx"];
    const blankPx = round1(measured.blankPx);
    // 验收加固（Neon #2）：换参照为 [data-role="composer-area"] 顶边后，blankPx < 0 表示末行被输入区遮挡（叠层留白失效），必须拦截不得放过。
    const passed = blankPx >= 0 && blankPx <= lim;
    return [
      makeCheckResult({
        id: "E6",
        target: "antigravity",
        device: "电脑",
        passed,
        errors: measured.errors,
        unmeasuredReasons: reasons,
        preconditions: {
          firstThoughtReady,
          readerWidth: measured.readerWidth,
          visibleTabs: measured.visibleTabs,
          hasSecondThought: measured.hasSecondThought,
        },
        value: blankPx,
        limit: lim,
        summary:
          blankPx < 0
            ? `末行被输入区遮挡 ${round1(-blankPx)}px（blankPx=${blankPx}px < 0，缓冲 ${measured.buf}px），上限 [0, ${lim}]px`
            : `末行到输入区空白 ${blankPx}px（缓冲 ${measured.buf}px），上限 ${lim}px`,
        rerunCmd: "npm run experience:check -- --only E6",
      }),
    ];
  } finally {
    await app.close();
  }
}
