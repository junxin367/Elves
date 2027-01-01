// E37（阶段 4.1 / UI-050）：隐式文件引用首屏延迟水合升级、折叠重挂零横跳、第 1 层历史活动组手动展开防吸底与点击文件芯片首次推栏目标垂直锚定检查。
import path from "node:path";
import { pathToFileURL } from "node:url";
import { openIsolatedCdpPage, waitForPageCondition } from "../../harness-browser-cdp.mjs";
import { findHeadlessBrowserExecutable, flushPendingBrowserUserDataDirs, launchHeadlessBrowserProcess } from "../../harness-browser-launcher.mjs";
import { startMockHarnessServer } from "../../parity/mock-harness-server.mjs";
import { buildStorageSeedScript } from "../../parity/page-determinism.mjs";
import { PROBE_SOURCE, makeCheckResult, round1, sleep } from "../probe.mjs";
import { REPO_ROOT } from "../replay.mjs";

const RERUN_CMD = "npm run experience:check -- --only E37";
const TARGET_FILE_PATH = "assets/harness/resource-revision.txt";
const REOPEN_FILE_PATH = "assets/harness/app.js";
const THREAD_HYDRATE = "th-e37-hydrate";
const THREAD_EXPAND = "th-e37-expand";
const THREAD_PUSH = "th-e37-push";

const DESKTOP_BRIDGE =
  'window.__ELVES_CLIENT__ = { open: () => Promise.resolve(), openPreview: () => Promise.resolve(), openExternal: () => Promise.resolve(), addProject: () => Promise.resolve(), recoverAuthentication: () => Promise.resolve(), getSystemTheme: () => "light", checkUpdate: () => Promise.resolve({ state: "idle", hasUpdate: false }) };';

export const E37_DEFAULT_LIMITS = Object.freeze({
  "E37.directOpenStuckPendingCount": 0,
  "E37.reopenChipWidthJumpPx": 0.5,
  "E37.expandSummaryJumpPx": 2,
  "E37.fileClickOpenMaxTopShiftPx": 2,
});

const resolveLimit = (limits, key) => (typeof limits?.[key] === "number" && Number.isFinite(limits[key]) ? limits[key] : E37_DEFAULT_LIMITS[key]);
const round2 = v => (v === null || v === undefined || !Number.isFinite(v) ? null : Math.round(v * 100) / 100);
const waitOk = (cdp, expr, timeoutMs = 12000) => waitForPageCondition(cdp, expr, { timeoutMs, intervalMs: 40 }).catch(() => false);
const readUxErrors = cdp => cdp.eval(`Array.isArray(window.__ux?.errors) ? [...window.__ux.errors] : []`);

function buildSeedInitScript() {
  const seed = `(() => { try { if (sessionStorage.getItem("__e37_seeded")) return; ${buildStorageSeedScript({ theme: "light", skipIndexedDb: true })}; sessionStorage.setItem("__e37_seeded", "1"); } catch {} })();`;
  return `${seed}\n${DESKTOP_BRIDGE}\n${PROBE_SOURCE}`;
}

const EVICT_LAST_PATH = "src/e37-evict-520.ts";

function buildHydrateThreadTurns() {
  const evictPathsText = Array.from({ length: 520 }, (_, i) => `\`src/e37-evict-${String(i + 1).padStart(3, "0")}.ts\``).join(" ");
  return [
    {
      id: "e37-hydrate-turn-1",
      status: "completed",
      startedAt: 1797400050,
      completedAt: 1797400066,
      durationMs: 16000,
      items: [
        { id: "e37-s1-u0", type: "userMessage", text: "请核对历史活动组内修订文件在折叠重挂后的芯片宽度稳定性。" },
        { id: "e37-s1-r0", type: "reasoning", status: "completed", summary: ["检查定态快照回填与重挂首帧图标。"], content: [] },
        {
          id: "e37-s1-commentary-0",
          type: "agentMessage",
          status: "completed",
          phase: "commentary",
          completedAtMs: 1797400060000,
          remoteItemCompleted: true,
          text: `过程核验记录：已在可折叠活动组内读取清单文件 \`${REOPEN_FILE_PATH}\` 并完成路径校验。`,
        },
        {
          id: "e37-s1-cmd0",
          type: "commandExecution",
          status: "completed",
          command: `cat ${REOPEN_FILE_PATH}`,
          aggregatedOutput: '{"name":"Elves"}\n',
          exitCode: 0,
          durationMs: 95,
        },
        { id: "e37-s1-a0", type: "agentMessage", status: "completed", phase: "final_answer", text: "历史活动组归档完成，可手动展开/收起复测。" },
      ],
    },
    {
      id: "e37-hydrate-turn-evict",
      status: "completed",
      startedAt: 1797400070,
      completedAt: 1797400086,
      durationMs: 16000,
      items: [
        { id: "e37-s1-u-evict", type: "userMessage", text: "请批量扫描后续目录文件以检验长会话路径缓存淘汰后的定态快照命中。" },
        { id: "e37-s1-r-evict", type: "reasoning", status: "completed", summary: ["批量探活超 512 项路径，真实驱逐路径缓存旧条目。"], content: [] },
        {
          id: "e37-s1-commentary-evict",
          type: "agentMessage",
          status: "completed",
          phase: "commentary",
          completedAtMs: 1797400080000,
          remoteItemCompleted: true,
          text: `目录扫描清单：${evictPathsText}`,
        },
        { id: "e37-s1-a-evict", type: "agentMessage", status: "completed", phase: "final_answer", text: "批量路径扫描归档完毕。" },
      ],
    },
    {
      id: "e37-hydrate-turn-2",
      status: "inProgress",
      startedAt: 1797400100,
      items: [
        { id: "e37-s1-u1", type: "userMessage", text: "请执行首屏直开隐式文件引用同步升级核验。" },
        { id: "e37-s1-r1", type: "reasoning", status: "completed", summary: ["核对首屏直开 inProgress 活动组内已完成说明。"], content: [] },
        {
          id: "e37-s1-commentary-live",
          type: "agentMessage",
          status: "completed",
          phase: "commentary",
          completedAtMs: 1797400110000,
          remoteItemCompleted: true,
          text: `首屏直开可见说明：工作区修订号文件 \`${TARGET_FILE_PATH}\` 已完成路径核验，应首帧升级为带图标芯片。`,
        },
      ],
    },
  ];
}

function buildExpandThreadTurns() {
  const longUserIntro = Array.from(
    { length: 7 },
    (_, i) => `第 ${i + 1} 行背景说明：检查多轮历史会话在贴底自动跟随初始态下，未发生滚轮交互时直接点击第 1 轮折叠耗时摘要行的视口锚定行为。`,
  ).join("\n\n");
  const commentaryItems = Array.from({ length: 16 }, (_, i) => ({
    id: `e37-s2-note-${i + 1}`,
    type: "agentMessage",
    status: "completed",
    phase: "commentary",
    text: `过程说明 #${i + 1}：核查历史轮次折叠容器展开后的真实高度增量与贴底跟随脱附阈值，确保第 1 层历史活动组展开后摘要标题留在鼠标原位不被拉回底部。`.repeat(
      2,
    ),
  }));
  return [
    {
      id: "e37-expand-turn-1",
      status: "completed",
      startedAt: 1797400200,
      completedAt: 1797400224,
      durationMs: 24000,
      items: [
        { id: "e37-s2-u1", type: "userMessage", text: longUserIntro },
        { id: "e37-s2-r1", type: "reasoning", status: "completed", summary: ["逐步检查折叠组展开前后的滚动偏移。"], content: [] },
        ...commentaryItems,
        {
          id: "e37-s2-a1",
          type: "agentMessage",
          status: "completed",
          phase: "final_answer",
          text: "第一轮历史过程归档完毕，上方折叠摘要可直接手动点开回看。",
        },
      ],
    },
    {
      id: "e37-expand-turn-2",
      status: "completed",
      startedAt: 1797400240,
      completedAt: 1797400252,
      durationMs: 12000,
      items: [
        { id: "e37-s2-u2", type: "userMessage", text: "收到，请补充简短结论保持页面初始处于贴底位置。" },
        {
          id: "e37-s2-a2",
          type: "agentMessage",
          status: "completed",
          phase: "final_answer",
          text: [
            "第二轮简短收尾说明：",
            "- 初始进入会话时滚动条位于底部且第 1 轮折叠摘要位于视口上半部；",
            "- 不派发滚轮事件直接点击第 1 轮摘要展开后，摘要行必须留在原地。",
          ].join("\n"),
        },
      ],
    },
  ];
}

function buildPushThreadTurns() {
  const upperParagraphs = Array.from(
    { length: 10 },
    (_, i) =>
      `上方长段落 #${i + 1}：在 1280×850 桌面视口下首次点击正文中的文件引用芯片推开右侧 480px 阅读面板时，主会话正文可用列宽会明显收窄并引发多段文字重新折行增高，推栏锚定执行器必须优先锁住被点击芯片的屏幕垂直位置。`,
  );
  const lowerParagraphs = Array.from(
    { length: 6 },
    (_, i) =>
      `下方长段落 #${i + 1}：该段位于目标文件芯片下方，当右侧面板从关闭推开至 480px 宽度时同样会发生多行折行膨胀，用于检验推栏全程与终态解冻后不会因旧贴底状态把视口吸回底部。`,
  );
  const fullAnswer = [
    ...upperParagraphs,
    `目标定位段落：请直接左键点击文件芯片 \`${TARGET_FILE_PATH}\` 以首次推开右侧文件预览面板，核验全程纵向偏移不超过 2px。`,
    ...lowerParagraphs,
  ].join("\n\n");
  return [
    {
      id: "e37-push-turn-1",
      status: "completed",
      startedAt: 1797400300,
      completedAt: 1797400320,
      durationMs: 20000,
      items: [
        {
          id: "e37-s3-u1",
          type: "userMessage",
          text: "请输出包含上下长段落与目标文件引用芯片的完整说明，用于窄窗推栏垂直锚定实测。",
        },
        {
          id: "e37-s3-a1",
          type: "agentMessage",
          status: "completed",
          phase: "final_answer",
          text: fullAnswer,
        },
      ],
    },
  ];
}

function configureE37Mock(mock) {
  const base = mock.getState();
  const tpl = {
    ...(base.threads["th-conv-rich"] || Object.values(base.threads)[0]),
    backend: "codex",
    instanceId: "codex:local",
    status: { type: "idle" },
  };
  const threadsList = [
    { ...tpl, id: THREAD_HYDRATE, projectId: "proj-e37", title: "E37 首屏水合与重挂", updatedAt: 1797400120 },
    { ...tpl, id: THREAD_EXPAND, projectId: "proj-e37", title: "E37 历史活动组展开", updatedAt: 1797400260 },
    { ...tpl, id: THREAD_PUSH, projectId: "proj-e37", title: "E37 点击芯片推栏锚定", updatedAt: 1797400330 },
  ];
  const threads = {
    ...base.threads,
    ...Object.fromEntries(threadsList.map(t => [t.id, t])),
  };
  const historyByThread = {
    ...base.historyByThread,
    [THREAD_HYDRATE]: buildHydrateThreadTurns(),
    [THREAD_EXPAND]: buildExpandThreadTurns(),
    [THREAD_PUSH]: buildPushThreadTurns(),
  };
  const emptyQueue = { queuedMessages: [], queuedEdits: [], queueEpoch: "e37-q", queueRevision: 0 };
  const queuesByThread = {
    ...base.queuesByThread,
    [THREAD_HYDRATE]: emptyQueue,
    [THREAD_EXPAND]: emptyQueue,
    [THREAD_PUSH]: emptyQueue,
  };
  const projects = [{ id: "proj-e37", name: "E37", path: tpl.cwd, cwd: tpl.cwd, threads: threadsList }];
  const sidebarPayload = {
    preferences: { mode: "recent", prioritySort: "status" },
    projects,
    recent: threadsList,
    threads: threadsList,
    pinnedThreads: [],
    recentPriorityIds: [],
  };

  const hydrateThreadPendingCwd = { ...threads[THREAD_HYDRATE], cwd: "", projectId: "proj-e37" };

  // 子场景 ① 后置水合控制器：
  // 1) 首次 /api/read/thread 暂缺 cwd（空串），与 /api/read/history 立即返回挂载出待探活 <code class="pending-file-reference">；
  // 2) 首次 /api/read/sidebar 延迟 60ms 返回完整项目清单，第 2 次 /api/read/thread（WS 建连后重同步）延迟 60ms 返回真实 cwd，
  //    对同一已挂载 MarkdownView 实例触发唯一一次 workspaceCwd:""->valid 单提交水合（且避开 ws.onopen 竞态），
  //    从而独立精准守护 4.1-1a 渲染期同步桥接（单点撤回 4.1-1a 立即因父子 useLayoutEffect 逆序读旧闭包滞留 pending 报错）。
  const controller = {
    hydrateMode: true,
    hydrateSidebarCount: 0,
    hydrateThreadCount: 0,
    hydrateHistoryCount: 0,
  };

  const readOverrideHandler = async (action, body) => {
    if (controller.hydrateMode) {
      if (action === "thread" && String(body?.threadId || "") === THREAD_HYDRATE) {
        controller.hydrateThreadCount += 1;
        if (controller.hydrateThreadCount === 1) {
          return { status: 200, data: { thread: hydrateThreadPendingCwd } };
        }
        if (controller.hydrateThreadCount === 2) {
          await sleep(60);
          return null;
        }
        return { hold: true };
      }
      if (action === "history" && String(body?.threadId || "") === THREAD_HYDRATE) {
        controller.hydrateHistoryCount += 1;
        return controller.hydrateHistoryCount <= 2 ? null : { hold: true };
      }
      if (action === "sidebar") {
        controller.hydrateSidebarCount += 1;
        if (controller.hydrateSidebarCount === 1) {
          await sleep(60);
          return { status: 200, data: sidebarPayload };
        }
        return { hold: true };
      }
      return null;
    }
    if (action === "sidebar") return { status: 200, data: sidebarPayload };
    return null;
  };

  mock.setState({
    streamPhase: "end",
    approvalMode: "none",
    workspacePathsExist: true,
    workspaceFiles: {
      ...base.workspaceFiles,
      [TARGET_FILE_PATH]: "2027010101\n",
      [REOPEN_FILE_PATH]: '{"name":"Elves"}\n',
    },
    threads,
    historyByThread,
    queuesByThread,
    readOverrideHandler,
    apiLog: [],
  });
  return controller;
}

async function dispatchLeftClickAt(cdp, x, y) {
  for (const [type, extra] of [
    ["mouseMoved", {}],
    ["mousePressed", { button: "left", clickCount: 1 }],
    ["mouseReleased", { button: "left", clickCount: 1 }],
  ]) {
    await cdp.send("Input.dispatchMouseEvent", { type, x, y, ...extra });
  }
}

// UI-050 子场景 ①：首屏 URL 直开后置水合升级（①-a，守护 4.1-1a） + 16 秒后缓存 TTL 过期折叠重挂零 +15px 横跳（①-b，守护 4.1-1b）。
async function runSubScenarioHydrateAndReopen(browser, mock, mockCtrl, selectorOverride) {
  const session = await openIsolatedCdpPage(browser, { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
  let cdpPathsExistCount = 0;
  const offHttp = session.cdp.on("Network.requestWillBeSent", p => {
    if (String(p?.request?.url || "").includes("/api/workspace/paths-exist")) cdpPathsExistCount += 1;
  });
  const offWs = session.cdp.on("Network.webSocketFrameSent", p => {
    if (String(p?.response?.payloadData || "").includes("workspace/paths-exist")) cdpPathsExistCount += 1;
  });
  try {
    await session.cdp.send("Network.enable");
    await session.cdp.send("Page.addScriptToEvaluateOnNewDocument", { source: buildSeedInitScript() });
    await session.cdp.navigateAndWaitLoad(`${mock.baseUrl}/#thread=${THREAD_HYDRATE}`);

    const targetContainerSel =
      selectorOverride || `.conversation-pane[data-pane-kind="main"][data-thread-id="${THREAD_HYDRATE}"] [data-item-id="e37-s1-commentary-live"]`;
    const mounted = Boolean(
      await waitOk(
        session.cdp,
        `(() => {
          const el = document.querySelector(${JSON.stringify(targetContainerSel)});
          return Boolean(el && (el.textContent || "").includes(${JSON.stringify(TARGET_FILE_PATH)}));
        })()`,
        selectorOverride ? 1500 : 10000,
      ),
    );
    if (!mounted) {
      const errors = [...(await readUxErrors(session.cdp)), ...session.cdp.exceptions];
      return { mounted: false, summaryFound: false, reopenSampleCount: 0, pathsExistRequestCount: 0, errors };
    }

    // ①-a：等待后置 60ms 水合与隐式路径探活完成（最迟 750ms，一旦升级成功即刻结束），检查首屏直开 inProgress 活动组内已完成说明是否滞留 pending
    await waitOk(
      session.cdp,
      `Boolean(document.querySelector(${JSON.stringify(
        `${targetContainerSel} a.message-file-reference[data-local-file-path="${TARGET_FILE_PATH}"] .ui-icon[data-icon="document"]`,
      )}))`,
      750,
    );
    const directProbe = await session.cdp.eval(`(() => {
      const root = document.querySelector(${JSON.stringify(targetContainerSel)});
      if (!root) return { mounted: false, pendingCount: 0, upgradedWithIcon: false };
      const pendingCount = root.querySelectorAll("code.pending-file-reference").length;
      const link = root.querySelector(${JSON.stringify(`a.message-file-reference[data-local-file-path="${TARGET_FILE_PATH}"]`)});
      const hasDocIcon = Boolean(link?.querySelector('.ui-icon[data-icon="document"]'));
      return { mounted: true, pendingCount, hasLink: Boolean(link), upgradedWithIcon: Boolean(link && hasDocIcon) };
    })()`);

    let directOpenStuckPendingCount = (directProbe?.pendingCount ?? 0) + (directProbe?.pendingCount === 0 && !directProbe?.upgradedWithIcon ? 1 : 0);

    // 结束首屏水合单次观测窗，进入 ①-b 历史折叠活动组展开 -> 520 路径 LRU 驱逐路径缓存 -> 收起 -> 重挂零 +15px 横跳校验
    mockCtrl.hydrateMode = false;

    const summarySel = `.conversation-pane[data-pane-kind="main"][data-thread-id="${THREAD_HYDRATE}"] details.activity-group.collapsible > summary.activity-summary`;
    const getSummaryPoint = async idx => {
      for (let attempt = 0; attempt < 6; attempt += 1) {
        const info = await session.cdp.eval(`(() => {
          const s = window.__ux?.scroller?.();
          const summary = document.querySelectorAll(${JSON.stringify(summarySel)})[${idx}];
          if (!s || !summary) return null;
          const sr = s.getBoundingClientRect();
          const r = summary.getBoundingClientRect();
          const x = r.left + Math.min(40, r.width / 2);
          const y = r.top + r.height / 2;
          const hit = document.elementFromPoint(x, y);
          const hitSelf = Boolean(hit && (hit === summary || summary.contains(hit)));
          return {
            x,
            y,
            hitSelf,
            scrollerX: sr.left + sr.width / 2,
            scrollerY: sr.top + sr.height / 2,
            deltaY: r.top - (sr.top + 140),
          };
        })()`);
        if (!info) return null;
        if (info.hitSelf) return { x: info.x, y: info.y };
        await session.cdp.send("Input.dispatchMouseEvent", {
          type: "mouseWheel",
          x: info.scrollerX,
          y: info.scrollerY,
          deltaX: 0,
          deltaY: Math.max(-420, Math.min(420, Math.round(info.deltaY))),
        });
        await session.cdp.eval(`new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))`);
      }
      return null;
    };

    const missingSummaryResult = async () => ({
      mounted: true,
      summaryFound: false,
      directOpenStuckPendingCount,
      reopenChipWidthJumpPx: null,
      reopenSampleCount: 0,
      pathsExistRequestCount: cdpPathsExistCount,
      errors: [...(await readUxErrors(session.cdp)), ...session.cdp.exceptions],
    });

    const summaryPoint = await getSummaryPoint(0);
    if (!summaryPoint) return missingSummaryResult();

    await dispatchLeftClickAt(session.cdp, summaryPoint.x, summaryPoint.y);
    const firstExpandUpgraded = Boolean(
      await waitOk(
        session.cdp,
        `Boolean(document.querySelector(${JSON.stringify(
          `.conversation-pane[data-pane-kind="main"][data-thread-id="${THREAD_HYDRATE}"] details.activity-group.collapsible[open] a.message-file-reference[data-local-file-path="${REOPEN_FILE_PATH}"] .ui-icon[data-icon="document"]`,
        )}))`,
        2000,
      ),
    );
    await sleep(80);

    const collapsePoint = await getSummaryPoint(0);
    if (!collapsePoint) return missingSummaryResult();
    await dispatchLeftClickAt(session.cdp, collapsePoint.x, collapsePoint.y);
    const collapsed = Boolean(
      await waitOk(
        session.cdp,
        `!document.querySelectorAll(${JSON.stringify(
          `.conversation-pane[data-pane-kind="main"][data-thread-id="${THREAD_HYDRATE}"] details.activity-group.collapsible`,
        )})[0]?.open`,
        2000,
      ),
    );
    await session.cdp.eval(`new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))`);

    // 展开第 2 个历史折叠组（含 520 条不同文件路径）真实触发 FILE_PATHS_EXIST_CACHE_MAX=512 LRU 驱逐 REOPEN_FILE_PATH，
    // 同时 settledSnapshotCache（上限 256 块 / 5 分钟 TTL）仍完好持有第 1 组定态快照以独立守护 4.1-1b；
    // 若 4.1-1b 缺失，重挂第 1 组首帧必退回 code.pending-file-reference 再跳为带图标 <a>（真实暴露 +15px 横跳）。
    const evictOpenPoint = await getSummaryPoint(1);
    if (evictOpenPoint) {
      await dispatchLeftClickAt(session.cdp, evictOpenPoint.x, evictOpenPoint.y);
      await waitOk(
        session.cdp,
        `Boolean(document.querySelector(${JSON.stringify(
          `.conversation-pane[data-pane-kind="main"][data-thread-id="${THREAD_HYDRATE}"] a.message-file-reference[data-local-file-path="${EVICT_LAST_PATH}"]`,
        )}))`,
        4000,
      );
      const evictClosePoint = await getSummaryPoint(1);
      if (evictClosePoint) {
        await dispatchLeftClickAt(session.cdp, evictClosePoint.x, evictClosePoint.y);
        await waitOk(
          session.cdp,
          `!document.querySelectorAll(${JSON.stringify(
            `.conversation-pane[data-pane-kind="main"][data-thread-id="${THREAD_HYDRATE}"] details.activity-group.collapsible`,
          )})[1]?.open`,
          2000,
        );
      }
      await session.cdp.eval(`new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))`);
    }

    const reopenPoint = await getSummaryPoint(0);
    await session.cdp.eval(`new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))`);

    // 武装 MutationObserver + 逐帧 rAF 宽度采样器，再次点击第 1 组 <summary> 展开
    await session.cdp.eval(`(() => {
      const details = document.querySelectorAll(${JSON.stringify(
        `.conversation-pane[data-pane-kind="main"][data-thread-id="${THREAD_HYDRATE}"] details.activity-group.collapsible`,
      )})[0];
      const samples = [];
      const chipSel = ${JSON.stringify(
        `a.message-file-reference[data-local-file-path="${REOPEN_FILE_PATH}"], code.pending-file-reference[data-pending-file-path="${REOPEN_FILE_PATH}"]`,
      )};
      const recordNow = () => {
        const chip = details?.querySelector(chipSel);
        if (!chip) return;
        const rect = chip.getClientRects?.()[0] ?? chip.getBoundingClientRect();
        if (rect && rect.width > 0) samples.push(rect.width);
      };
      const mo = new MutationObserver(() => recordNow());
      if (details) mo.observe(details, { childList: true, subtree: true, attributes: true });
      let active = true;
      const step = () => {
        if (!active) return;
        recordNow();
        requestAnimationFrame(step);
      };
      requestAnimationFrame(step);
      window.__e37StopReopenProbe = () => {
        active = false;
        recordNow();
        mo.disconnect();
        const finalLink = details?.querySelector(${JSON.stringify(`a.message-file-reference[data-local-file-path="${REOPEN_FILE_PATH}"]`)});
        const finalHasIcon = Boolean(finalLink?.querySelector('.ui-icon[data-icon="document"]'));
        const finalPending = details?.querySelectorAll("code.pending-file-reference").length ?? 0;
        return { samples, finalHasIcon, finalPending, isOpen: Boolean(details?.open) };
      };
      return 1;
    })()`);

    if (!reopenPoint || !collapsed) return missingSummaryResult();
    await dispatchLeftClickAt(session.cdp, reopenPoint.x, reopenPoint.y);
    await sleep(420);
    const reopenProbe = await session.cdp.eval(`window.__e37StopReopenProbe ? window.__e37StopReopenProbe() : null`);
    const widthSamples = Array.isArray(reopenProbe?.samples) ? reopenProbe.samples : [];
    const reopenSampleCount = widthSamples.length;
    const reopenChipWidthJumpPx = reopenSampleCount >= 2 ? round2(Math.max(...widthSamples) - Math.min(...widthSamples)) : null;
    const reopenUpgradedWithIcon = Boolean(reopenProbe?.isOpen && reopenProbe?.finalHasIcon && reopenProbe?.finalPending === 0);
    if (!firstExpandUpgraded || !reopenUpgradedWithIcon) {
      directOpenStuckPendingCount += Math.max(1, reopenProbe?.finalPending ?? 1);
    }

    const apiLogCount = (mock.getState().apiLog || []).filter(entry => String(entry).includes("workspace/paths-exist")).length;
    const pathsExistRequestCount = Math.max(cdpPathsExistCount, apiLogCount);
    const errors = [...(await readUxErrors(session.cdp)), ...session.cdp.exceptions];
    return {
      mounted: true,
      summaryFound: true,
      directOpenStuckPendingCount,
      hasUpgradedIcon: Boolean(directProbe?.upgradedWithIcon),
      firstExpandUpgraded,
      reopenUpgradedWithIcon,
      reopenChipWidthJumpPx,
      reopenSampleCount,
      pathsExistRequestCount,
      errors,
    };
  } finally {
    offHttp();
    offWs();
    await session.cdp.send("Network.disable").catch(() => {});
    await session.close();
  }
}

// UI-050 子场景 ②：未派发任何滚轮事件下，手动点击展开第 1 层历史活动组防贴底吸走。
async function runSubScenarioOuterActivityExpand(browser, mock, selectorOverride) {
  const session = await openIsolatedCdpPage(browser, { width: 1280, height: 850, deviceScaleFactor: 1, mobile: false });
  try {
    await session.cdp.send("Page.addScriptToEvaluateOnNewDocument", { source: buildSeedInitScript() });
    await session.cdp.navigateAndWaitLoad(`${mock.baseUrl}/#thread=${THREAD_EXPAND}`);

    const summarySel =
      selectorOverride ||
      `.conversation-pane[data-pane-kind="main"][data-thread-id="${THREAD_EXPAND}"] details.activity-group.collapsible > summary.activity-summary`;
    const ready = Boolean(
      await waitOk(
        session.cdp,
        `(() => {
          const s = window.__ux?.scroller?.();
          const summary = document.querySelector(${JSON.stringify(summarySel)});
          return Boolean(s && summary && s.scrollHeight > s.clientHeight + 40 && s.scrollTop > 0);
        })()`,
        selectorOverride ? 1500 : 10000,
      ),
    );
    await sleep(120);

    const before = await session.cdp.eval(`(() => {
      const s = window.__ux?.scroller?.();
      const summary = document.querySelector(${JSON.stringify(summarySel)});
      if (!s || !summary) return null;
      const sr = s.getBoundingClientRect();
      const r = summary.getBoundingClientRect();
      return {
        scrollTop: s.scrollTop,
        scrollHeight: s.scrollHeight,
        clientHeight: s.clientHeight,
        top: r.top,
        x: r.left + Math.min(48, Math.max(8, r.width / 2)),
        y: r.top + r.height / 2,
        inUpperHalf: r.top >= sr.top + 4 && r.bottom <= sr.top + sr.height * 0.75,
        initiallyOpen: Boolean(summary.closest("details")?.open),
      };
    })()`);

    if (!ready || !before) {
      const errors = [...(await readUxErrors(session.cdp)), ...session.cdp.exceptions];
      return { ready: false, before, after: null, expandOpened: false, expandSummaryJumpPx: null, errors };
    }

    // 严禁派发 mouseWheel：直接左键点击第 1 轮折叠摘要展开
    await dispatchLeftClickAt(session.cdp, before.x, before.y);
    const expandOpened = Boolean(
      await waitOk(
        session.cdp,
        `Boolean(document.querySelector(${JSON.stringify(
          `.conversation-pane[data-pane-kind="main"][data-thread-id="${THREAD_EXPAND}"] details.activity-group.collapsible[open]`,
        )}))`,
        3000,
      ),
    );
    await sleep(200);
    await session.cdp.eval(`new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))`);

    const after = await session.cdp.eval(`(() => {
      const s = window.__ux?.scroller?.();
      const summary = document.querySelector(${JSON.stringify(summarySel)});
      if (!s || !summary) return null;
      const r = summary.getBoundingClientRect();
      return {
        scrollTop: s.scrollTop,
        scrollHeight: s.scrollHeight,
        clientHeight: s.clientHeight,
        top: r.top,
        isOpen: Boolean(summary.closest("details")?.open),
      };
    })()`);

    const expandSummaryJumpPx = after ? round2(Math.abs(after.top - before.top)) : null;
    const errors = [...(await readUxErrors(session.cdp)), ...session.cdp.exceptions];
    return { ready: true, before, after, expandOpened, expandSummaryJumpPx, errors };
  } finally {
    await session.close();
  }
}

// UI-050 子场景 ③：1280×850 窄窗左键点击正文文件芯片首次推开右侧 480px 阅读面板，逐帧采样目标芯片最大纵向偏移并校验离底回底按钮。
async function runSubScenarioFileClickPushAnchor(browser, mock, selectorOverride) {
  const session = await openIsolatedCdpPage(browser, { width: 1280, height: 850, deviceScaleFactor: 1, mobile: false });
  try {
    await session.cdp.send("Page.addScriptToEvaluateOnNewDocument", { source: buildSeedInitScript() });
    // 先等宿主主页初始化与 WS 建连稳定后再切入目标会话，使子场景 ③ 独立聚焦 4.1-3 推栏目标垂直锚定（改前产物亦能真实点击芯片暴露纵向跳行）
    await session.cdp.navigateAndWaitLoad(`${mock.baseUrl}/`);
    await waitOk(session.cdp, `Boolean(document.querySelector('[data-thread-id="${THREAD_PUSH}"]'))`, 8000);
    await sleep(160);
    await session.cdp.eval(`location.hash = ${JSON.stringify(`#thread=${THREAD_PUSH}`)}`);

    const chipSel =
      selectorOverride ||
      `.conversation-pane[data-pane-kind="main"][data-thread-id="${THREAD_PUSH}"] a.message-file-reference[data-local-file-path="${TARGET_FILE_PATH}"]`;
    const ready = Boolean(
      await waitOk(
        session.cdp,
        `(() => {
          const s = window.__ux?.scroller?.();
          const chip = document.querySelector(${JSON.stringify(chipSel)});
          return Boolean(s && chip && s.scrollTop >= 180);
        })()`,
        selectorOverride ? 1500 : 10000,
      ),
    );
    await sleep(120);

    const before = await session.cdp.eval(`(() => {
      const s = window.__ux?.scroller?.();
      const chip = document.querySelector(${JSON.stringify(chipSel)});
      const readerW = window.__ux?.readerWidth ? window.__ux.readerWidth() : 0;
      if (!s || !chip) return null;
      const sr = s.getBoundingClientRect();
      const reserve = parseFloat(getComputedStyle(s).getPropertyValue("--composer-dock-reserve")) || 0;
      const visibleBottom = sr.top + Math.max(0, sr.height - reserve);
      const rect = chip.getClientRects?.()[0] ?? chip.getBoundingClientRect();
      const inViewport = rect.top >= sr.top + 8 && rect.bottom <= visibleBottom - 8 && rect.width > 0 && rect.height > 0;
      return {
        scrollTop: s.scrollTop,
        readerWidthBefore: readerW,
        beforeTop: rect.top,
        inViewport,
        x: rect.left + Math.min(24, rect.width / 2),
        y: rect.top + rect.height / 2,
      };
    })()`);

    if (!ready || !before || !before.inViewport) {
      const errors = [...(await readUxErrors(session.cdp)), ...session.cdp.exceptions];
      return {
        ready: false,
        before,
        finalReaderWidth: 0,
        fileClickOpenMaxTopShiftPx: null,
        frameSamples: 0,
        detachedFrames: 0,
        finalDistanceFromBottom: 0,
        jumpToBottomVisible: false,
        errors,
      };
    }

    // 对齐 probe.mjs 与检查项.md 第 3 节口径：
    // 1) 按 rAF + scheduler.postTask(user-blocking) 在每帧 ResizeObserver 排版修正后、绘制前逐帧采样，点击前不预压 0 防假绿；
    // 2) 要量的芯片中途脱离 DOM（!chip.isConnected）或高度归零时累加 detachedFrames 直接判败（绝不静默跳过）。
    await session.cdp.eval(`(() => {
      const chip = document.querySelector(${JSON.stringify(chipSel)});
      const beforeTop = ${JSON.stringify(before.beforeTop)};
      const post =
        window.scheduler && typeof window.scheduler.postTask === "function"
          ? fn => window.scheduler.postTask(fn, { priority: "user-blocking" })
          : fn => setTimeout(fn, 0);
      const shifts = [];
      let detachedFrames = 0;
      let active = true;
      const sample = () => {
        if (!chip || !chip.isConnected) {
          detachedFrames += 1;
          return;
        }
        const r = chip.getClientRects?.()[0] ?? chip.getBoundingClientRect();
        if (!r || !(r.height > 0)) {
          detachedFrames += 1;
          return;
        }
        shifts.push(Math.abs(r.top - beforeTop));
      };
      const tick = () => {
        if (!active) return;
        requestAnimationFrame(tick);
        post(() => {
          if (active) sample();
        });
      };
      requestAnimationFrame(tick);
      window.__e37StopPushProbe = () => {
        active = false;
        sample();
        return { shifts, detachedFrames };
      };
      return 1;
    })()`);

    await dispatchLeftClickAt(session.cdp, before.x, before.y);
    await sleep(560);

    const afterProbe = await session.cdp.eval(`(() => {
      const stopped = window.__e37StopPushProbe ? window.__e37StopPushProbe() : { shifts: [], detachedFrames: 0 };
      const shifts = Array.isArray(stopped.shifts) ? stopped.shifts : [];
      const readerEl = document.querySelector(".workspace-reader");
      const readerW = readerEl ? readerEl.getBoundingClientRect().width : (window.__ux?.readerWidth ? window.__ux.readerWidth() : 0);
      const sc = window.__ux?.scroller?.();
      const dist = sc ? Math.max(0, sc.scrollHeight - sc.clientHeight - sc.scrollTop) : 0;
      const pane = sc?.closest(".conversation-pane");
      const jumpBtn = pane?.querySelector('[data-role="scroll-to-bottom"]') ?? document.querySelector('[data-role="scroll-to-bottom"]');
      const jumpBtnVisible = Boolean(jumpBtn && getComputedStyle(jumpBtn).display !== "none" && jumpBtn.getBoundingClientRect().height > 0);
      return {
        maxShift: shifts.length > 0 ? Math.max(...shifts) : null,
        sampleCount: shifts.length,
        detachedFrames: stopped.detachedFrames ?? 0,
        finalReaderWidth: readerW,
        finalDistanceFromBottom: dist,
        jumpToBottomVisible: jumpBtnVisible,
      };
    })()`);

    const errors = [...(await readUxErrors(session.cdp)), ...session.cdp.exceptions];
    return {
      ready: true,
      before,
      finalReaderWidth: round1(afterProbe?.finalReaderWidth ?? 0) ?? 0,
      fileClickOpenMaxTopShiftPx: round2(afterProbe?.maxShift ?? null),
      frameSamples: afterProbe?.sampleCount ?? 0,
      detachedFrames: afterProbe?.detachedFrames ?? 0,
      finalDistanceFromBottom: round1(afterProbe?.finalDistanceFromBottom ?? 0) ?? 0,
      jumpToBottomVisible: Boolean(afterProbe?.jumpToBottomVisible),
      errors,
    };
  } finally {
    await session.close();
  }
}

export async function runE37({ assetRoot, limits = {}, forceUnmeasured = false, selectorOverride } = {}) {
  const mk = extra => [makeCheckResult({ id: "E37", target: "implicit-file-anchor", device: "电脑", rerunCmd: RERUN_CMD, ...extra })];
  if (forceUnmeasured) {
    return mk({
      unmeasuredReasons: ["强制触发未测前置条件（forceUnmeasured=true）"],
      preconditions: { forceUnmeasured: true },
    });
  }

  const exe = await findHeadlessBrowserExecutable();
  if (!exe) throw Object.assign(new Error("未检测到可用无头浏览器"), { isEnvError: true });

  const mock = await startMockHarnessServer({ assetRoot });
  const mockCtrl = configureE37Mock(mock);
  const browser = await launchHeadlessBrowserProcess({ executablePath: exe, prefix: "elves-e37-", windowSize: "1440,920" });
  try {
    const s1 = await runSubScenarioHydrateAndReopen(browser, mock, mockCtrl, selectorOverride);
    mockCtrl.hydrateMode = false;
    const s2 = await runSubScenarioOuterActivityExpand(browser, mock, selectorOverride);
    const s3 = await runSubScenarioFileClickPushAnchor(browser, mock, selectorOverride);

    const unmeasuredReasons = [
      selectorOverride && (!s1.mounted || !s2.ready || !s3.ready) && `自定义选择器未命中目标节点（selectorOverride=${selectorOverride}）`,
      !selectorOverride && !s1.mounted && "子场景 ① 首屏直开目标回复节点未挂载",
      !selectorOverride && s1.mounted && !s1.summaryFound && "子场景 ①-b 同会话可折叠活动组摘要未挂载或折叠失效",
      s1.mounted && s1.pathsExistRequestCount === 0 && "模拟服务端未收到 /api/workspace/paths-exist 请求（pathsExistRequestCount=0）",
      s1.mounted && s1.summaryFound && s1.reopenSampleCount < 2 && `子场景 ①-b 重挂期间采集到的有效文件芯片宽度样本不足 2 帧（实测 ${s1.reopenSampleCount}）`,
      !selectorOverride && !s2.ready && "子场景 ② 会话未就绪或缺少第 1 轮可折叠活动组摘要",
      s2.before && !s2.before.inUpperHalf && "子场景 ② 点击前第 1 轮折叠摘要不在视口上半区",
      s2.before && s2.before.scrollTop <= 0 && `子场景 ② 展开前初始 scrollTop <= 0（实测 ${s2.before.scrollTop}）`,
      s2.ready && (!s2.expandOpened || !s2.after?.isOpen) && "子场景 ② 点击第 1 轮摘要后活动组未实际进入展开态（details.open !== true）",
      s2.before &&
        s2.after &&
        s2.after.scrollHeight <= s2.before.scrollHeight + 100 &&
        `子场景 ② 展开后高度未真实增长（before=${s2.before.scrollHeight}, after=${s2.after.scrollHeight}）`,
      s2.after &&
        s2.after.scrollHeight <= s2.after.clientHeight + 200 &&
        `子场景 ② 展开后 scrollHeight(${s2.after.scrollHeight}) <= clientHeight(${s2.after.clientHeight}) + 200`,
      (!s3.before || !s3.before.inViewport) && "子场景 ③ 点击前目标文件芯片不在主会话可视区域内",
      s3.ready && s3.finalReaderWidth < 360 && `子场景 ③ 点击芯片后右侧 .workspace-reader 最终宽度 < 360px（实测 ${s3.finalReaderWidth}px）`,
      s3.ready && s3.detachedFrames === 0 && s3.frameSamples < 5 && `子场景 ③ 推栏期间有效位移采样帧不足 5 帧（实测 ${s3.frameSamples}）`,
    ].filter(Boolean);

    const value = {
      directOpenStuckPendingCount: s1.directOpenStuckPendingCount ?? null,
      reopenChipWidthJumpPx: s1.reopenChipWidthJumpPx ?? null,
      expandSummaryJumpPx: s2.expandSummaryJumpPx ?? null,
      fileClickOpenMaxTopShiftPx: s3.fileClickOpenMaxTopShiftPx ?? null,
    };
    const limit = {
      directOpenStuckPendingCount: resolveLimit(limits, "E37.directOpenStuckPendingCount"),
      reopenChipWidthJumpPx: resolveLimit(limits, "E37.reopenChipWidthJumpPx"),
      expandSummaryJumpPx: resolveLimit(limits, "E37.expandSummaryJumpPx"),
      fileClickOpenMaxTopShiftPx: resolveLimit(limits, "E37.fileClickOpenMaxTopShiftPx"),
    };
    const jumpButtonMissing = s3.ready && s3.finalDistanceFromBottom > 100 && !s3.jumpToBottomVisible;
    const chipDetachedDuringPush = s3.ready && s3.detachedFrames > 0;
    const passed =
      unmeasuredReasons.length === 0 &&
      !chipDetachedDuringPush &&
      !jumpButtonMissing &&
      typeof value.directOpenStuckPendingCount === "number" &&
      value.directOpenStuckPendingCount <= limit.directOpenStuckPendingCount &&
      typeof value.reopenChipWidthJumpPx === "number" &&
      value.reopenChipWidthJumpPx <= limit.reopenChipWidthJumpPx &&
      typeof value.expandSummaryJumpPx === "number" &&
      value.expandSummaryJumpPx <= limit.expandSummaryJumpPx &&
      typeof value.fileClickOpenMaxTopShiftPx === "number" &&
      value.fileClickOpenMaxTopShiftPx <= limit.fileClickOpenMaxTopShiftPx;

    const errors = [...(s1.errors || []), ...(s2.errors || []), ...(s3.errors || [])];
    const preconditions = {
      pathsExistRequestCount: s1.pathsExistRequestCount,
      hasUpgradedIcon: s1.hasUpgradedIcon ?? false,
      firstExpandUpgraded: s1.firstExpandUpgraded ?? false,
      reopenUpgradedWithIcon: s1.reopenUpgradedWithIcon ?? false,
      reopenSampleCount: s1.reopenSampleCount ?? 0,
      expandBeforeScrollTop: round1(s2.before?.scrollTop ?? null),
      expandAfterScrollHeight: round1(s2.after?.scrollHeight ?? null),
      expandClientHeight: round1(s2.after?.clientHeight ?? null),
      pushBeforeScrollTop: round1(s3.before?.scrollTop ?? null),
      pushReaderWidthBefore: round1(s3.before?.readerWidthBefore ?? null),
      pushFinalReaderWidth: s3.finalReaderWidth ?? 0,
      pushFrameSamples: s3.frameSamples ?? 0,
      pushDetachedFrames: s3.detachedFrames ?? 0,
      pushFinalDistanceFromBottom: s3.finalDistanceFromBottom ?? 0,
      pushJumpToBottomVisible: s3.jumpToBottomVisible ?? false,
    };
    const extraNotes = [
      chipDetachedDuringPush && `推栏中途芯片失联/卸载 ${s3.detachedFrames} 帧`,
      jumpButtonMissing && `推栏离底 ${s3.finalDistanceFromBottom}px 未显现回到底部按钮`,
    ].filter(Boolean);
    const baseSummary = `首屏滞留pending=${value.directOpenStuckPendingCount}（上限 ${limit.directOpenStuckPendingCount}），重挂芯片宽跳=${value.reopenChipWidthJumpPx}px（上限 ${limit.reopenChipWidthJumpPx}px），历史展开位移=${value.expandSummaryJumpPx}px（上限 ${limit.expandSummaryJumpPx}px），点击芯片推栏偏移=${value.fileClickOpenMaxTopShiftPx}px（上限 ${limit.fileClickOpenMaxTopShiftPx}px）`;
    const summary = extraNotes.length ? `${baseSummary}；${extraNotes.join("；")}` : baseSummary;
    return mk({ passed, errors, unmeasuredReasons, preconditions, value, limit, summary });
  } finally {
    await Promise.allSettled([browser.close(), mock.close()]);
  }
}

async function runE37Cli(argv) {
  const flagAt = flag => (argv.includes(flag) ? argv[argv.indexOf(flag) + 1] : null);
  const runOpts = {
    assetRoot: flagAt("--assets") ? path.resolve(flagAt("--assets")) : path.join(REPO_ROOT, "assets", "harness"),
    limits: E37_DEFAULT_LIMITS,
    forceUnmeasured: argv.includes("--force-unmeasured"),
    selectorOverride: flagAt("--selector") || undefined,
  };
  let exitCode = 2;
  try {
    const [result] = await runE37(runOpts);
    const statusText = { passed: "通过", unmeasured: "没测到" }[result.status] ?? "不通过";
    console.log(`${result.id.padEnd(6)} ${result.target.padEnd(26)} ${result.device.padEnd(4)} ${statusText}  ${result.summary}`);
    if (result.status === "unmeasured" && result.unmeasuredReasons?.length) console.log(`      原因：${result.unmeasuredReasons.join("；")}`);
    if (result.pageErrors?.length) console.log(`      页面报错：${result.pageErrors.slice(0, 3).join(" | ")}`);
    exitCode = result.status === "passed" ? 0 : result.status === "unmeasured" ? 2 : 1;
  } catch (error) {
    console.error(error?.stack || error);
  } finally {
    await flushPendingBrowserUserDataDirs({ waitRetry: true });
  }
  process.exit(exitCode);
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  void runE37Cli(process.argv.slice(2));
}
