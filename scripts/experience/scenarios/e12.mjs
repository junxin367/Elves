// E12：AGY 输出 60 项三层嵌套列表（约 5,700 字），按 agy-plain 每批字数和间隔原速循环推完，新建元素总数 ≤ 最终元素数的 15 倍。

import { makeCheckResult, round1, sleep } from "../probe.mjs";
import {
  LONG_LIST_TEXT,
  buildHistory,
  loadRecording,
  openWorkspaceApp,
  patchThreadBackend,
  playPreparedRecording,
  prepareRecording,
  resolveFixturePath,
} from "../replay.mjs";

const THREAD_ID = "th-conv-rich";

export async function runE12({ assetRoot, fixturesDir, limits }) {
  const raw = loadRecording(resolveFixturePath(fixturesDir, "agy-plain"));
  const baseHistory = buildHistory(6);
  const turn = { id: "live-e12", status: "inProgress", items: [] };
  const prepared = prepareRecording(raw, {
    threadId: THREAD_ID,
    turn,
    historyIds: baseHistory.map(t => t.id),
    loopText: LONG_LIST_TEXT,
    includeEnd: true,
  });

  const app = await openWorkspaceApp({
    assetRoot,
    history: { [THREAD_ID]: baseHistory },
    startThread: THREAD_ID,
    width: 1440,
    height: 1000,
    patchState: patchThreadBackend(THREAD_ID, "antigravity"),
  });

  try {
    const { mock, cdp } = app;
    const answerIds = prepared.ids;
    await cdp.eval(`(() => {
      window.__e12Added = 0;
      const ids = ${JSON.stringify(answerIds)};
      // 验收修复（Neon P4 / 阶段 1 返工 F1 & F12）：
      // 仅从分母（最终节点数）剔除 .stream-token-fade，防止未拆包裹层撑大分母误判通过；
      // 分子（新增节点数）计入全部新建元素（含 .stream-token-fade），从而拦截每帧/每词滥建数万个包裹层的回归
      // （返工前约 62 倍精准报错、返工后一批一层约 3~4 倍符合 3~5 倍预期）。
      const count = n => (n.nodeType === 1 ? 1 + (n.querySelectorAll ? n.querySelectorAll("*").length : 0) : 0);
      const isAnswerNode = n => {
        const row = n.closest?.("[data-row-id]");
        return Boolean(row && ids.includes(row.getAttribute("data-row-id")));
      };
      new MutationObserver(list => {
        for (const m of list) {
          for (const n of m.addedNodes) {
            if (n.nodeType === 1 && isAnswerNode(n)) window.__e12Added += count(n);
          }
        }
      }).observe(window.__ux.scroller(), { childList: true, subtree: true });
      return 1;
    })()`);

    // R5 用户要求：原速（speed: 1）播放，只压缩超过 400ms 的等待，不缩短推送间隔。
    await playPreparedRecording({
      prepared,
      mock,
      cdp,
      threadId: THREAD_ID,
      turn,
      baseHistory,
      speed: 1,
      speedScope: "all-before-end",
    });
    await sleep(400);

    const measured = await cdp.eval(`(() => {
      const ids = ${JSON.stringify(answerIds)};
      let finalNodes = 0;
      let topLevelItems = 0;
      for (const id of ids) {
        const row = document.querySelector('[data-row-id="' + id + '"]');
        if (!row || !window.__ux.visible(row)) continue;
        const nonFadeNodes = [...row.querySelectorAll("*")].filter(el => !el.classList.contains("stream-token-fade")).length;
        finalNodes = Math.max(finalNodes, nonFadeNodes);
        const topLists = [...row.querySelectorAll("ul, ol")].filter(u => !u.parentElement?.closest("li"));
        let rowTopItems = 0;
        for (const list of topLists) {
          for (const child of list.children) {
            if (child.tagName === "LI" && window.__ux.visible(child)) rowTopItems += 1;
          }
        }
        topLevelItems = Math.max(topLevelItems, rowTopItems);
      }
      return { added: window.__e12Added, finalNodes, topLevelItems, errors: [...window.__ux.errors] };
    })()`);

    const reasons = [];
    if (measured.topLevelItems !== 60) {
      reasons.push(`最后可见顶层列表项为 ${measured.topLevelItems} 个（要求正好 60 个）`);
    }
    // T10 ③ 用户要求：新增节点总数不能少于最后节点数，防止节点计数失灵算成 0 倍误判通过
    if (measured.finalNodes <= 0) {
      reasons.push(`最后可见节点数为 ${measured.finalNodes}（要求 > 0）`);
    } else if (measured.added < measured.finalNodes) {
      reasons.push(`新增节点总数 ${measured.added} < 最后节点数 ${measured.finalNodes}（节点计数未生效）`);
    }

    const ratio = round1(measured.added / Math.max(1, measured.finalNodes));
    const lim = limits["E12.nodeRatio"];
    return [
      makeCheckResult({
        id: "E12",
        target: "agy-list-60",
        device: "电脑",
        passed: measured.finalNodes > 100 && ratio <= lim,
        errors: measured.errors,
        unmeasuredReasons: reasons,
        preconditions: { topLevelItems: measured.topLevelItems, addedNodes: measured.added, finalNodes: measured.finalNodes },
        value: { ratio, added: measured.added, finalNodes: measured.finalNodes },
        limit: lim,
        summary: `新增节点 ${measured.added} / 最终 ${measured.finalNodes} = ${ratio} 倍，上限 ${lim} 倍`,
        rerunCmd: "npm run experience:check -- --only E12",
      }),
    ];
  } finally {
    await app.close();
  }
}
