// E9：静止、会话菜单开着，开关标签页：除第一帧和最后一帧，每帧重算 ≤ 10 个组件。

import { makeCheckResult, sleep } from "../probe.mjs";
import { buildHistory, openFileTabFromMenu, openWorkspaceApp, runToggleWidthCycles } from "../replay.mjs";

const THREAD_ID = "th-conv-rich";

function maxMidCommitComponents(commits, startT, durationMs) {
  const seg = commits.filter(c => c[0] >= startT && c[0] <= startT + durationMs);
  if (seg.length <= 2) return 0;
  // 按 16.7ms 帧桶聚合每帧重算组件数，去掉第一帧和最后一帧
  const buckets = [];
  for (const [t, count] of seg) {
    const last = buckets.at(-1);
    if (last && t - last.t < 12) {
      last.count += count;
    } else {
      buckets.push({ t, count });
    }
  }
  if (buckets.length <= 2) return 0;
  const middle = buckets.slice(1, -1);
  return Math.max(0, ...middle.map(b => b.count));
}

export async function runE9({ assetRoot, limits }) {
  const app = await openWorkspaceApp({
    assetRoot,
    history: { [THREAD_ID]: buildHistory(30) },
    startThread: THREAD_ID,
    width: 1920,
    height: 1000,
  });

  try {
    const { cdp } = app;
    await openFileTabFromMenu(cdp);
    await cdp.eval("window.__ux.start({ light: false }); 1");
    await sleep(120);
    const transitions = await runToggleWidthCycles(cdp, { cycles: 1, waitMs: 600 });
    const data = await cdp.eval("window.__ux.stop()");

    const reasons = [];
    const failedSteps = transitions.filter(t => !t.changed);
    if (failedSteps.length > 0) {
      reasons.push(`开关标签页面板宽度未实际变化（${failedSteps.map(s => `${s.action}:${s.beforeW}→${s.afterW}`).join("，")}）`);
    }

    const tClose = transitions[0]?.clickedAt ?? 0;
    const tOpen = transitions[1]?.clickedAt ?? tClose + 600;
    const closeMidMax = maxMidCommitComponents(data.commits, tClose, 420);
    const openMidMax = maxMidCommitComponents(data.commits, tOpen, 420);
    const midMax = Math.max(closeMidMax, openMidMax);
    const lim = limits["E9.midFrameComponents"];
    return [
      makeCheckResult({
        id: "E9",
        target: "desktop",
        device: "电脑",
        passed: midMax <= lim && data.errors.length === 0,
        unmeasuredReasons: reasons,
        preconditions: { transitions },
        value: { closeMidMax, openMidMax, max: midMax },
        limit: lim,
        summary: `中间帧最大重算 ${midMax} 个组件（关 ${closeMidMax} / 开 ${openMidMax}），上限 ${lim}`,
        rerunCmd: "npm run experience:check -- --only E9",
      }),
    ];
  } finally {
    await app.close();
  }
}
