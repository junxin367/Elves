// E11 补充场景：打 20 个字重算组件数（单次提交中位 + 每次按键合计中位）；首次打开会话 1200ms 内重算组件总数与根组件重算次数。

import { waitForPageCondition } from "../../harness-browser-cdp.mjs";
import { makeCheckResult, pct, sleep } from "../probe.mjs";
import { buildHistory, clickElement, openWorkspaceApp, readActiveThreadId, switchThreadInApp } from "../replay.mjs";
import { buildDividerHistory, measureE14InApp } from "./e14.mjs";
import { measureE17InApp } from "./e17.mjs";
import { measureE18ComposerInApp } from "./e18.mjs";
import { measureE7InApp } from "./e7.mjs";

const THREAD_A = "th-conv-rich";
const THREAD_B = "th-tools";
const THREAD_C = "th-queued";
const THREAD_E18 = "th-empty";
const THREAD_E14 = "th-e14-dividers";
const COLD_OPEN_WINDOW_MS = 1200;

async function measureE11TypingInApp(cdp, limits) {
  await clickElement(cdp, ["form.composer .prompt-editor", ".prompt-editor", "[contenteditable='true']"]);
  await sleep(200);
  await cdp.eval("window.__ux.start({ light: false }); 1");
  const sample = "abcdefghij1234567890";
  const keyTimes = [];
  for (let k = 0; k < sample.length; k += 1) {
    keyTimes.push(await cdp.eval("performance.now()"));
    const c = sample[k];
    await cdp.send("Input.dispatchKeyEvent", { type: "keyDown", key: c, text: c, unmodifiedText: c });
    await cdp.send("Input.dispatchKeyEvent", { type: "keyUp", key: c });
    await sleep(60);
  }
  await sleep(150);
  const endT = await cdp.eval("performance.now()");
  const editorText = await cdp.eval(`(() => {
    const ed = document.querySelector("form.composer .prompt-editor, .ProseMirror, .prompt-editor, [contenteditable='true']");
    if (!ed || !window.__ux.visible(ed)) return "";
    return (ed.innerText || "").replace(/\\u200b/g, "").trim();
  })()`);
  const data = await cdp.eval("window.__ux.stop()");
  const workList = data.commits.map(c => c[1]).filter(n => n > 0);
  const total = workList.reduce((a, b) => a + b, 0);
  const perKeyMedian = Math.round(pct(workList, 0.5) ?? 0);
  // T7 ① 用户要求：按每次按键区间合计引发的重算组件数，取 20 次按键的中位数，避免多次小提交拉低单次提交中位
  const perKeyTotals = keyTimes.map((startT, idx) => {
    const nextT = idx + 1 < keyTimes.length ? keyTimes[idx + 1] : endT;
    return data.commits.filter(c => c[0] >= startT && c[0] < nextT).reduce((sum, c) => sum + (c[1] || 0), 0);
  });
  const perKeyTotalMedian = Math.round(pct(perKeyTotals, 0.5) ?? 0);

  const lim = limits["E11.typing.perKey"];
  const limTotal = limits["E11.typing.perKeyTotal"];

  const reasons = [];
  if (!data.commitHookWorked) {
    reasons.push("React 提交计数钩子未工作（页面加载以来未数出任何组件提交）");
  }
  if (editorText.length !== sample.length) {
    reasons.push(`编辑框里实测 ${editorText.length} 个字（要求 ${sample.length} 个字）`);
  }
  if (typeof limTotal !== "number" || !Number.isFinite(limTotal)) {
    reasons.push("缺少有效的上限配置 E11.typing.perKeyTotal");
  }

  return makeCheckResult({
    id: "E11",
    target: "typing-20",
    device: "电脑",
    passed: perKeyMedian <= lim && typeof limTotal === "number" && perKeyTotalMedian <= limTotal,
    errors: data.errors,
    unmeasuredReasons: reasons,
    preconditions: { commitHookWorked: data.commitHookWorked, editorCharCount: editorText.length },
    value: { perKeyMedian, perKeyTotalMedian, total, commits: workList.length },
    limit: { perKey: lim, perKeyTotal: limTotal },
    summary: `打 20 字单次提交中位 ${perKeyMedian}（上限 ${lim}）、每次按键合计中位 ${perKeyTotalMedian}（上限 ${limTotal ?? "未定"}；共 ${total} / ${workList.length} 次提交）`,
    rerunCmd: "npm run experience:check -- --only E11",
  });
}

async function measureE11ColdOpenInApp(cdp, limits) {
  await sleep(400);
  const targetBox = await cdp.eval(`(() => {
    const el = document.querySelector('#sidebar-content [data-thread-id="${THREAD_B}"]') || document.querySelector('[data-thread-id="${THREAD_B}"]');
    if (!el || !window.__ux.visible(el)) return null;
    const r = el.getBoundingClientRect();
    return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
  })()`);
  if (!targetBox) {
    return makeCheckResult({
      id: "E11",
      target: "cold-open",
      device: "电脑",
      unmeasuredReasons: [`未找到侧栏会话项 ${THREAD_B}`],
      rerunCmd: "npm run experience:check -- --only E11",
    });
  }
  await cdp.eval("window.__ux.start({ light: false, names: true }); 1");
  await sleep(80);
  const t0 = await cdp.eval("performance.now()");
  await cdp.send("Input.dispatchMouseEvent", { type: "mousePressed", x: targetBox.x, y: targetBox.y, button: "left", clickCount: 1 });
  await cdp.send("Input.dispatchMouseEvent", { type: "mouseReleased", x: targetBox.x, y: targetBox.y, button: "left", clickCount: 1 });
  await sleep(COLD_OPEN_WINDOW_MS);
  const activeThread = await readActiveThreadId(cdp);
  const visibleContent = await cdp.eval(`(() => {
    const s = window.__ux?.scroller?.();
    if (!s) return { visibleRows: 0, visibleChars: 0 };
    const rows = [...s.querySelectorAll('[data-index], .message[data-item-id]')].filter(window.__ux.visible);
    return { visibleRows: rows.length, visibleChars: window.__ux.visibleTextNoWs(s) };
  })()`);
  const data = await cdp.eval("window.__ux.stop()");
  // T7 ① 用户要求：首次打开的统计时间和“内容出现了”使用同一个 1200ms 窗口
  const firstFrame = data.frames.find(
    f => (f.now ?? f.t) >= t0 && (f.now ?? f.t) <= t0 + COLD_OPEN_WINDOW_MS && f.thread === THREAD_B && f.contentShown !== false && f.n > 0,
  );
  const commits = data.commits.filter(c => c[0] >= t0 && c[0] <= t0 + COLD_OPEN_WINDOW_MS);
  const total = commits.reduce((sum, c) => sum + (c[1] || 0), 0);
  const rootCommits = commits.filter(c => Boolean(c[4])).length;
  // 阶段 2 第 3 节要求：新增“从点击到内容出现那一帧为止，根组件重算次数”，同时保留 1.2s 内总次数
  const appearAt = firstFrame ? (firstFrame.now ?? firstFrame.t) : null;
  const commitsBeforeAppear = appearAt === null ? [] : commits.filter(c => c[0] <= appearAt);
  const rootCommitsBeforeAppear = commitsBeforeAppear.filter(c => Boolean(c[4])).length;
  const limTotal = limits["E11.coldOpen.total"];
  const limRoot = limits["E11.coldOpen.rootCommits"];
  const limRootBeforeAppear = limits["E11.coldOpen.rootCommitsBeforeAppear"];

  const reasons = [];
  if (!data.commitHookWorked) {
    reasons.push("React 提交计数钩子未工作（页面加载以来未数出任何组件提交）");
  }
  if (!(total > 0)) {
    reasons.push(`首次打开统计到重算组件总数为 ${total}（要求 > 0）`);
  }
  if (!(rootCommits > 0)) {
    reasons.push(`首次打开统计到根组件重算次数为 ${rootCommits}（要求 > 0）`);
  }
  if (firstFrame && !(commitsBeforeAppear.length > 0)) {
    reasons.push("首次打开内容出现前未采集到任何提交记录（时钟基准可能错位）");
  }
  if (firstFrame && !(rootCommitsBeforeAppear > 0)) {
    reasons.push(`首次打开内容出现前统计到根组件重算次数为 ${rootCommitsBeforeAppear}（要求 > 0）`);
  }
  if (typeof limRootBeforeAppear !== "number" || !Number.isFinite(limRootBeforeAppear)) {
    reasons.push("缺少有效的上限配置 E11.coldOpen.rootCommitsBeforeAppear");
  }
  if (!firstFrame || activeThread !== THREAD_B || visibleContent.visibleRows <= 0 || visibleContent.visibleChars < 50) {
    reasons.push(
      `首次打开 ${THREAD_B} 后内容未出现（当前会话=${activeThread ?? "空"}，首帧=${Boolean(firstFrame)}，可见行=${visibleContent.visibleRows}，可见字=${visibleContent.visibleChars}）`,
    );
  }

  return makeCheckResult({
    id: "E11",
    target: "cold-open",
    device: "电脑",
    passed: total <= limTotal && rootCommits <= limRoot && typeof limRootBeforeAppear === "number" && rootCommitsBeforeAppear <= limRootBeforeAppear,
    errors: data.errors,
    unmeasuredReasons: reasons,
    preconditions: {
      commitHookWorked: data.commitHookWorked,
      totalPositive: total > 0,
      rootCommitsPositive: rootCommits > 0,
      commitsBeforeAppearPositive: commitsBeforeAppear.length > 0,
      rootCommitsBeforeAppearPositive: rootCommitsBeforeAppear > 0,
      activeThread,
      hasFirstFrame: Boolean(firstFrame),
      visibleRows: visibleContent.visibleRows,
      visibleChars: visibleContent.visibleChars,
    },
    value: {
      total,
      rootCommits,
      rootCommitsBeforeAppear,
      commits: commits.length,
      commitsBeforeAppear: commitsBeforeAppear.length,
      appearMs: firstFrame ? Math.round((firstFrame.now ?? firstFrame.t) - t0) : -1,
    },
    limit: { total: limTotal, rootCommits: limRoot, rootCommitsBeforeAppear: limRootBeforeAppear },
    summary: `首开重算 ${total} 个组件（上限 ${limTotal}），出现前根组件重算 ${rootCommitsBeforeAppear} 次（上限 ${limRootBeforeAppear ?? "未定"}），1.2s 内根组件重算 ${rootCommits} 次（上限 ${limRoot}），耗时 ${firstFrame ? Math.round((firstFrame.now ?? firstFrame.t) - t0) : -1}ms`,
    rerunCmd: "npm run experience:check -- --only E11",
  });
}

export async function runE11Typing({ assetRoot, limits }) {
  const app = await openWorkspaceApp({
    assetRoot,
    history: { [THREAD_A]: buildHistory(30) },
    startThread: THREAD_A,
    width: 1440,
    height: 1000,
  });
  try {
    return [await measureE11TypingInApp(app.cdp, limits)];
  } finally {
    await app.close();
  }
}

export async function runE11ColdOpen({ assetRoot, limits }) {
  const app = await openWorkspaceApp({
    assetRoot,
    history: { [THREAD_A]: buildHistory(30), [THREAD_B]: buildHistory(30, { prefix: "b" }) },
    startThread: THREAD_A,
    width: 1440,
    height: 1000,
  });
  try {
    return [await measureE11ColdOpenInApp(app.cdp, limits)];
  } finally {
    await app.close();
  }
}

/** 验收修复（Neon P2 / 阶段 1 返工 F12 / 阶段 3.5+3.6 R35-2）：同一次 1440×1000 静态桌面浏览器依次测 E17、E11、E7、E18③ 与末步 E14，省去重复冷启且互不污染。 */
export async function runE11DesktopBundle({ assetRoot, limits, wantIds = null }) {
  const want = id => !wantIds || wantIds.has(id);
  const wantE17 = want("E17");
  const wantE11 = want("E11");
  const wantE7 = want("E7");
  const wantE18 = Boolean(wantIds?.has("E18③"));
  const wantE14 = Boolean(wantIds?.has("E14"));
  const startOnE14 = !wantE17 && !wantE11 && !wantE7 && !wantE18 && wantE14;
  const startOnE18 = !wantE17 && !wantE11 && !wantE7 && wantE18;
  const startThread = startOnE14 ? THREAD_E14 : startOnE18 ? THREAD_E18 : THREAD_A;
  const app = await openWorkspaceApp({
    assetRoot,
    history: {
      [THREAD_A]: buildHistory(30),
      [THREAD_B]: buildHistory(30, { prefix: "b" }),
      [THREAD_C]: buildHistory(12, { prefix: "c" }),
      [THREAD_E18]: buildHistory(12, { prefix: "e18" }),
      [THREAD_E14]: buildDividerHistory(),
    },
    startThread,
    width: 1440,
    height: startOnE14 ? 4200 : 1000,
    patchState: base => {
      const idleThreads = Object.fromEntries(
        Object.entries(base.threads || {}).map(([id, t]) => [
          id,
          { ...t, status: { type: "idle" }, active: false, running: false, busy: false, pendingRequests: [], backgroundTasks: [] },
        ]),
      );
      const baseMeta = idleThreads[THREAD_A] ?? Object.values(idleThreads)[0] ?? {};
      const nowSec = Math.floor(Date.now() / 1000);
      return {
        threads: {
          ...idleThreads,
          [THREAD_E18]: {
            ...baseMeta,
            id: THREAD_E18,
            title: "E18③ 桌面输入区增高",
            preview: "E18③ 独立空草稿主会话",
            updatedAt: nowSec - 10,
          },
          [THREAD_E14]: {
            ...baseMeta,
            id: THREAD_E14,
            title: "E14 桌面三种横线间距",
            preview: "E14 独立横线主会话",
            updatedAt: nowSec - 20,
          },
        },
        approvalMode: "none",
      };
    },
  });
  try {
    const out = [];
    if (wantE17) out.push(await measureE17InApp(app.cdp, limits));
    if (wantE11) {
      out.push(await measureE11ColdOpenInApp(app.cdp, limits));
      out.push(await measureE11TypingInApp(app.cdp, limits));
    }
    if (wantE7) {
      // E7 使用未写过草稿的 THREAD_C（写 8 行草稿）与未写过草稿的 THREAD_A（空草稿）互切，彻底避免受 E11 typing 残留草稿干扰
      out.push(await measureE7InApp(app.cdp, limits, { threadA: THREAD_C, threadB: THREAD_A }));
    }
    if (wantE18) {
      if (!startOnE18) {
        await clickElement(app.cdp, [`#sidebar-content [data-thread-id="${THREAD_E18}"]`, `[data-thread-id="${THREAD_E18}"]`]);
        await waitForPageCondition(
          app.cdp,
          `(() => {
            const s = window.__ux?.scroller?.();
            const p = s?.closest?.(".conversation-pane");
            const ed = document.querySelector(".ProseMirror, .prompt-editor");
            const textLen = (ed?.innerText || "").replace(/\\u200b/g, "").trim().length;
            const off = s ? s.scrollHeight - s.clientHeight - s.scrollTop : 999;
            return Boolean(s && p?.getAttribute("data-thread-id") === ${JSON.stringify(THREAD_E18)} && s.querySelectorAll('[data-index], .message[data-item-id]').length > 2 && textLen === 0 && off <= 2);
          })()`,
          { timeoutMs: 15000 },
        );
        await sleep(250);
      }
      out.push(await measureE18ComposerInApp({ cdp: app.cdp, device: "电脑", limits }));
    }
    if (wantE14) {
      // R35-2：E14 固定放在该浏览器末步，切到独立 buildDividerHistory() 会话并扩高 4200px，同时保留 ≥ 1700ms 异常窗
      if (!startOnE14) await switchThreadInApp(app.cdp, THREAD_E14, 300);
      out.push(await measureE14InApp({ cdp: app.cdp, device: "电脑", limits, expandHeight: !startOnE14 }));
    }
    return out;
  } finally {
    await app.close();
  }
}
