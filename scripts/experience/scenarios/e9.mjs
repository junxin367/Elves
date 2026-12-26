// E9：静止、会话菜单开着，开关标签页：除第一帧和最后一帧，每帧重算 ≤ 10 个组件。
// T6：先从开着的会话菜单点“文件”打开标签页，再执行关/开；首帧、末帧按面板宽度变化帧认，中间全部计入。

import { makeCheckResult, sleep } from "../probe.mjs";
import { READER_TOGGLE_SELECTORS, buildHistory, clickElement, openWorkspaceApp, readReaderWidth } from "../replay.mjs";

const THREAD_ID = "th-conv-rich";

/**
 * T6 用户要求：按面板宽度认首帧（宽度第一次变化的那一帧）与末帧（到达最终宽度且不再变化的那一帧），
 * 中间每一帧的全部 React 提交都计入，避免“按提交次数去掉首尾两个”导致只有两次提交时误算 0。
 */
function measureMidFrameComponentsByWidth(frames, commits, transition) {
  const { clickedAt, endAt, beforeW, afterW } = transition;
  const segFrames = frames.filter(f => {
    const t = f.now ?? f.t;
    return t >= clickedAt - 20 && t <= endAt && typeof f.rw === "number";
  });
  const firstIdx = segFrames.findIndex(f => (f.now ?? f.t) >= clickedAt && f.rw !== beforeW);
  if (firstIdx < 0) {
    return { max: 0, midFrameCount: 0, foundWidthRange: false };
  }
  let lastIdx = -1;
  for (let i = firstIdx; i < segFrames.length; i += 1) {
    if (segFrames[i].rw === afterW && segFrames.slice(i).every(x => x.rw === afterW)) {
      lastIdx = i;
      break;
    }
  }
  if (lastIdx < 0) lastIdx = segFrames.length - 1;
  const midFrameCount = Math.max(0, lastIdx - firstIdx - 1);
  let max = 0;
  for (let i = firstIdx + 1; i < lastIdx; i += 1) {
    const prevT = segFrames[i - 1].now ?? segFrames[i - 1].t;
    const curT = segFrames[i].now ?? segFrames[i].t;
    let frameSum = 0;
    for (const c of commits) {
      if (c[0] > prevT && c[0] <= curT) frameSum += c[1] || 0;
    }
    if (frameSum > max) max = frameSum;
  }
  return { max, midFrameCount, foundWidthRange: true };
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
    // 打开会话菜单并实测确认菜单与“文件”菜单项确实可见，然后启动探针并从开着的会话菜单点“文件”打开标签页
    await clickElement(cdp, ["#open-session-tools", "[data-action='open-session-tools']", "button[aria-label='会话菜单']"]);
    await sleep(350);
    const menuState = await cdp.eval(`(() => {
      const menu = [...document.querySelectorAll('.session-related-menu, [role="menu"]')].find(window.__ux.visible);
      const fileItem = [...document.querySelectorAll('[role="menuitem"], .session-related-menu-item')].find(
        el => window.__ux.visible(el) && (el.textContent || "").trim() === "文件"
      );
      return { menuOpen: Boolean(menu), fileItemVisible: Boolean(fileItem) };
    })()`);

    await cdp.eval("window.__ux.start({ light: false }); 1");
    await sleep(120);

    const recordWidthTransition = async ({ action, trigger, waitMs, expectOpen }) => {
      const beforeW = await readReaderWidth(cdp);
      const clickedAt = await cdp.eval("performance.now()");
      await trigger();
      await sleep(waitMs);
      const afterW = await readReaderWidth(cdp);
      const endAt = await cdp.eval("performance.now()");
      const changed = expectOpen ? beforeW <= 5 && afterW > 50 : beforeW > 50 && afterW <= 5;
      return { action, clickedAt, endAt, beforeW, afterW, changed };
    };

    const transitions = [
      await recordWidthTransition({
        action: "菜单点文件开",
        trigger: () => clickElement(cdp, ["[role='menuitem']", ".session-related-menu-item"], "文件", true),
        waitMs: 850,
        expectOpen: true,
      }),
      await recordWidthTransition({
        action: "关",
        trigger: () => clickElement(cdp, READER_TOGGLE_SELECTORS),
        waitMs: 600,
        expectOpen: false,
      }),
      await recordWidthTransition({
        action: "开",
        trigger: () => clickElement(cdp, READER_TOGGLE_SELECTORS),
        waitMs: 600,
        expectOpen: true,
      }),
    ];

    const data = await cdp.eval("window.__ux.stop()");

    const reasons = [];
    if (!data.commitHookWorked) {
      reasons.push("React 提交计数钩子未工作（页面加载以来未数出任何组件提交）");
    }
    if (!menuState.menuOpen || !menuState.fileItemVisible) {
      reasons.push(`会话菜单未实际展开（menuOpen=${menuState.menuOpen}，文件菜单项可见=${menuState.fileItemVisible}）`);
    }
    const failedSteps = transitions.filter(t => !t.changed);
    if (failedSteps.length > 0) {
      reasons.push(`开关标签页面板宽度未实际变化（${failedSteps.map(s => `${s.action}:${s.beforeW}→${s.afterW}`).join("，")}）`);
    }

    const menuOpenStat = measureMidFrameComponentsByWidth(data.frames, data.commits, transitions[0]);
    const closeStat = measureMidFrameComponentsByWidth(data.frames, data.commits, transitions[1]);
    const openStat = measureMidFrameComponentsByWidth(data.frames, data.commits, transitions[2]);
    if (!menuOpenStat.foundWidthRange || !closeStat.foundWidthRange || !openStat.foundWidthRange) {
      reasons.push("未捕获到面板宽度变化首尾帧");
    } else if (menuOpenStat.midFrameCount < 1 || closeStat.midFrameCount < 1 || openStat.midFrameCount < 1) {
      reasons.push(`推栏动画缺少中间帧（菜单开 ${menuOpenStat.midFrameCount} / 关 ${closeStat.midFrameCount} / 开 ${openStat.midFrameCount}，要求各 ≥ 1 帧）`);
    }

    const midMax = Math.max(menuOpenStat.max, closeStat.max, openStat.max);
    const lim = limits["E9.midFrameComponents"];
    return [
      makeCheckResult({
        id: "E9",
        target: "desktop",
        device: "电脑",
        passed: midMax <= lim,
        errors: data.errors,
        unmeasuredReasons: reasons,
        preconditions: {
          commitHookWorked: data.commitHookWorked,
          menuOpen: menuState.menuOpen,
          fileItemVisible: menuState.fileItemVisible,
          transitions: transitions.map(({ action, beforeW, afterW, changed }) => ({ action, beforeW, afterW, changed })),
          midFrameCounts: { menuOpen: menuOpenStat.midFrameCount, close: closeStat.midFrameCount, open: openStat.midFrameCount },
        },
        value: { menuOpenMidMax: menuOpenStat.max, closeMidMax: closeStat.max, openMidMax: openStat.max, max: midMax },
        limit: lim,
        summary: `中间帧最大重算 ${midMax} 个组件（菜单开 ${menuOpenStat.max} / 关 ${closeStat.max} / 开 ${openStat.max}），上限 ${lim}`,
        rerunCmd: "npm run experience:check -- --only E9",
      }),
    ];
  } finally {
    await app.close();
  }
}
