// --fps 与 --fps --debug：单场景串行、每场景 3 轮取中位，输出全部原始值并写入 temp/experience/fps.json。

import fs from "node:fs";
import path from "node:path";
import { CdpClient, waitForPageCondition } from "../../harness-browser-cdp.mjs";
import { launchElvesDebugProcess } from "../../harness-browser-launcher.mjs";
import { startMockHarnessServer } from "../../parity/mock-harness-server.mjs";
import { frameStats, mergeFrameStats, pct, round1, sleep } from "../probe.mjs";
import {
  LONG_LIST_TEXT,
  LONG_PARA_TEXT,
  READER_TOGGLE_SELECTORS,
  REPO_ROOT,
  buildHistory,
  clickElement,
  loadRecording,
  openFourThreadToggleSetup,
  openWorkspaceApp,
  patchThreadBackend,
  playPreparedRecording,
  prepareRecording,
  resolveFixturePath,
  startRecordedAgyStream,
  switchThreadInApp,
  waitStreamAnswerVisible,
} from "../replay.mjs";
import { buildFileLinkHistoryMap, buildTwoThousandLineFile, clickMessageFileLink } from "./e10.mjs";
import {
  HEAVY_CHANGES_BUTTON_SELECTOR,
  buildHeavyWorkspaceStatePatch,
  openFileFromFilesTree,
  openMenuEntry,
  waitClickableChangesButton,
  waitDiffRenderedLines,
  waitFilesTreeReady,
  waitMarkdownReadyChars,
} from "./e32.mjs";
import { runFastScrollFps } from "./fast-scroll-fps.mjs";

const THREAD_IDS = ["th-conv-rich", "th-tools", "th-queued", "th-approvals"];

/** 4x 节流下主线程满载时先恢复 1x 让 stop() 及时返回，并按 4x 实际窗口时长裁掉解除节流后的尾帧。 */
async function stopFpsProbe(cdp, cpu, windowMs) {
  if (cpu > 1) {
    await cdp.send("Emulation.setCPUThrottlingRate", { rate: 1 });
  }
  const data = await cdp.eval("window.__ux.stop()");
  if (!data || !Array.isArray(data.frames) || data.frames.length < 2) {
    throw new Error(`FPS 探针未采到足够帧（帧数 ${data?.frames?.length ?? 0}，windowMs=${Math.round(windowMs)}）`);
  }
  if (cpu > 1 && windowMs > 0) {
    const startT = data.frames[0].t;
    const clipped = data.frames.filter(f => f.t <= startT + windowMs);
    if (clipped.length < 2) {
      throw new Error(`4x 节流窗口内仅采到 ${clipped.length} 帧（总帧数 ${data.frames.length}，windowMs=${Math.round(windowMs)}）`);
    }
    return frameStats(clipped);
  }
  return frameStats(data.frames);
}

async function measureRecordedStreamFps({
  fixtureName,
  device,
  cpu,
  assetRoot,
  fixturesDir,
  historyTurns = 12,
  loopText = null,
  includeEnd = false,
  endWaitMs = 300,
  externalCdp = null,
  sharedMock = null,
}) {
  const mobile = device === "手机级" && !loopText;
  const tid = THREAD_IDS[0];
  const raw = loadRecording(resolveFixturePath(fixturesDir, fixtureName));
  const baseHistory = buildHistory(historyTurns);
  const turn = { id: loopText ? "live-long" : "live-fps", status: "inProgress", items: [] };
  const prepared = prepareRecording(raw, {
    threadId: tid,
    turn,
    historyIds: baseHistory.map(t => t.id),
    ...(loopText ? { loopText, includeEnd } : {}),
  });
  const app = await openWorkspaceApp({
    assetRoot,
    history: { [tid]: baseHistory },
    startThread: tid,
    mobile,
    desktop: !mobile,
    width: mobile ? 390 : 1440,
    height: mobile ? 844 : 1000,
    cpu,
    externalCdp,
    sharedMock,
    patchState: patchThreadBackend(tid, prepared.backend),
  });
  try {
    const { mock, cdp } = app;
    let startedAt = 0;
    await playPreparedRecording({
      prepared,
      mock,
      cdp,
      threadId: tid,
      turn,
      baseHistory,
      skipPageOffset: true,
      stopAtEnd: true,
      onMark: async label => {
        if (label === "出字" && !startedAt) {
          startedAt = performance.now();
          await cdp.eval("window.__ux.start({ light: true }); 1");
        }
      },
    });
    await sleep(endWaitMs);
    if (!startedAt) {
      throw new Error(`FPS 采样未触发「出字」标记，探针未启动（${fixtureName} / ${device}）`);
    }
    const windowMs = performance.now() - startedAt;
    return await stopFpsProbe(cdp, cpu, windowMs);
  } finally {
    await app.close();
  }
}

async function measurePlainFps(opts) {
  return measureRecordedStreamFps({ ...opts, historyTurns: 12, endWaitMs: 300 });
}

async function measureReaderToggleWindow(cdp, contextLabel) {
  const w0 = await cdp.eval("window.__ux.readerWidth()");
  if (w0 <= 50) throw new Error(`右侧标签页初始未展开（w0=${w0}px，${contextLabel}）`);
  await cdp.eval("window.__ux.start({ light: true }); 1");
  await sleep(60);
  await clickElement(cdp, READER_TOGGLE_SELECTORS);
  await sleep(450);
  const w1 = await cdp.eval("window.__ux.readerWidth()");
  await clickElement(cdp, READER_TOGGLE_SELECTORS);
  await sleep(450);
  const data = await cdp.eval("window.__ux.stop()");
  const w2 = await cdp.eval("window.__ux.readerWidth()");
  if (w1 > 5 || w2 <= 50) {
    throw new Error(`右侧标签页切换未真实生效（宽 ${w0}→${w1}→${w2}，${contextLabel}）`);
  }
  return frameStats(data.frames);
}

async function measureToggleFps({ width, streaming, assetRoot, fixturesDir, externalCdp, sharedMock }) {
  const setup = await openFourThreadToggleSetup({
    threadIds: THREAD_IDS,
    width,
    streaming,
    assetRoot,
    fixturesDir,
    historyPrefix: "f",
    switchWaitMs: 500,
    streamWaitMs: 500,
    externalCdp,
    sharedMock,
  });
  try {
    return await measureReaderToggleWindow(setup.cdp, `width=${width}，streaming=${streaming}`);
  } finally {
    await setup.close();
  }
}

async function measureTypingFps({ cpu, assetRoot, externalCdp, sharedMock }) {
  const tid = THREAD_IDS[0];
  const app = await openWorkspaceApp({
    assetRoot,
    history: { [tid]: buildHistory(30) },
    startThread: tid,
    width: 1440,
    height: 1000,
    cpu,
    externalCdp,
    sharedMock,
  });
  try {
    const { cdp } = app;
    await clickElement(cdp, ["form.composer .prompt-editor", ".prompt-editor", "[contenteditable='true']"]);
    await sleep(150);
    const startedAt = performance.now();
    await cdp.eval("window.__ux.start({ light: true }); 1");
    const chars = "abcdefghij klmnopqrst uvwxyz1234";
    for (let i = 0; i < 30; i += 1) {
      const c = chars[i % chars.length];
      await cdp.send("Input.dispatchKeyEvent", { type: "keyDown", key: c, text: c, unmodifiedText: c });
      await cdp.send("Input.dispatchKeyEvent", { type: "keyUp", key: c });
      await sleep(50);
    }
    return await stopFpsProbe(cdp, cpu, performance.now() - startedAt);
  } finally {
    await app.close();
  }
}

async function measureSwitchFps({ mode, cpu, assetRoot, externalCdp, sharedMock }) {
  const [A, B] = THREAD_IDS;
  const app = await openWorkspaceApp({
    assetRoot,
    history: { [A]: buildHistory(30), [B]: buildHistory(30, { prefix: "b" }) },
    startThread: A,
    width: 1440,
    height: 1000,
    cpu,
    externalCdp,
    sharedMock,
  });
  try {
    const { cdp } = app;
    if (mode === "return") {
      await clickElement(cdp, [`#sidebar-content [data-thread-id="${B}"]`, `[data-thread-id="${B}"]`]);
      await sleep(1000);
    }
    const target = mode === "return" ? A : B;
    const startedAt = performance.now();
    await cdp.eval("window.__ux.start({ light: true }); 1");
    await sleep(40);
    await clickElement(cdp, [`#sidebar-content [data-thread-id="${target}"]`, `[data-thread-id="${target}"]`]);
    await sleep(cpu > 1 ? 1800 : 700);
    return await stopFpsProbe(cdp, cpu, performance.now() - startedAt);
  } finally {
    await app.close();
  }
}

async function measureOpenFileFps({ secondTime, assetRoot, externalCdp, sharedMock }) {
  const bigFile = buildTwoThousandLineFile();
  const historyMap = buildFileLinkHistoryMap(THREAD_IDS);
  const app = await openWorkspaceApp({
    assetRoot,
    history: historyMap,
    startThread: THREAD_IDS[0],
    width: 1440,
    height: 1000,
    externalCdp,
    sharedMock,
    patchState: base => ({ workspaceFiles: { ...base.workspaceFiles, "src/app.ts": bigFile } }),
  });
  try {
    const { cdp } = app;
    if (secondTime) {
      await clickMessageFileLink(cdp);
      await sleep(700);
      await clickElement(cdp, [".workspace-reader button[aria-label^='关闭']"]);
      await sleep(500);
    }
    await cdp.eval("window.__ux.start({ light: true }); 1");
    await sleep(50);
    await clickMessageFileLink(cdp);
    await sleep(650);
    const data = await cdp.eval("window.__ux.stop()");
    return frameStats(data.frames);
  } finally {
    await app.close();
  }
}

async function runWithHeavyStreamWorkspace(opts, body) {
  const tid = THREAD_IDS[0];
  const ids = opts.fourThreads ? THREAD_IDS : [tid];
  const historyMap = opts.withFileLinks
    ? buildFileLinkHistoryMap(ids)
    : Object.fromEntries(ids.map((id, idx) => [id, buildHistory(18, { prefix: `hf${idx}` })]));

  const app = await openWorkspaceApp({
    assetRoot: opts.assetRoot,
    history: historyMap,
    startThread: tid,
    width: 1440,
    height: 1000,
    externalCdp: opts.externalCdp,
    sharedMock: opts.sharedMock,
    patchState: buildHeavyWorkspaceStatePatch(tid),
  });
  let stream = null;
  try {
    if (opts.fourThreads) {
      for (const id of [...THREAD_IDS.slice(1), tid]) await switchThreadInApp(app.cdp, id, 200);
    }
    stream = startRecordedAgyStream({ fixturesDir: opts.fixturesDir, mock: app.mock, threadId: tid, baseHistory: historyMap[tid], repeats: 8 });
    await stream.textStarted;
    await waitStreamAnswerVisible(app.cdp, stream.answerIds);
    await sleep(opts.afterVisibleSleepMs ?? 350);
    return await body(app.cdp, stream.answerIds);
  } finally {
    stream?.stop();
    await app.close();
  }
}

async function readStreamAnswerChars(cdp, answerIds) {
  return cdp.eval(`(() => {
    const s = window.__ux?.scroller?.();
    return s ? ${JSON.stringify(answerIds)}.reduce((sum, id) => sum + (s.querySelector('[data-row-id="' + id + '"]')?.textContent?.length ?? 0), 0) : 0;
  })()`);
}

async function measureStreamChangesDiffFps({ secondTime, assetRoot, fixturesDir, externalCdp, sharedMock }) {
  return runWithHeavyStreamWorkspace({ assetRoot, fixturesDir, externalCdp, sharedMock, fourThreads: true }, async (cdp, answerIds) => {
    if (secondTime) {
      await openMenuEntry(cdp, "变更");
      await waitClickableChangesButton(cdp, HEAVY_CHANGES_BUTTON_SELECTOR);
      await clickElement(cdp, [HEAVY_CHANGES_BUTTON_SELECTOR]);
      await waitDiffRenderedLines(cdp);
      await sleep(250);
      await cdp.eval(`(() => {
        const diffTab = document.querySelector('.workspace-reader [data-reader-tab-kind="diff"] button[aria-label^="关闭"]');
        if (diffTab) diffTab.click();
        return 1;
      })()`);
      await sleep(250);
      await waitClickableChangesButton(cdp, HEAVY_CHANGES_BUTTON_SELECTOR);
    }

    const charsBefore = await readStreamAnswerChars(cdp, answerIds);
    await cdp.eval("window.__ux.start({ light: true }); 1");
    await sleep(60);
    if (!secondTime) {
      await openMenuEntry(cdp, "变更");
      await waitClickableChangesButton(cdp, HEAVY_CHANGES_BUTTON_SELECTOR);
      await sleep(120);
    }
    await clickElement(cdp, [HEAVY_CHANGES_BUTTON_SELECTOR]);
    const diffLines = await waitDiffRenderedLines(cdp);
    await sleep(220);
    const data = await cdp.eval("window.__ux.stop()");
    const charsAfter = await readStreamAnswerChars(cdp, answerIds);
    if (diffLines < 1) {
      throw new Error(`流式打开变更与Diff未渲染差异行（secondTime=${secondTime}）`);
    }
    if (charsAfter <= charsBefore) {
      throw new Error(`流式打开变更与Diff测量窗口内正文未继续增长（secondTime=${secondTime}，${charsBefore} → ${charsAfter}），已退化为静态打开`);
    }
    return frameStats(data.frames);
  });
}

async function measureHeavyDiffToggleFps({ assetRoot, fixturesDir, externalCdp, sharedMock }) {
  return runWithHeavyStreamWorkspace({ assetRoot, fixturesDir, externalCdp, sharedMock, fourThreads: true }, async (cdp, answerIds) => {
    // 同时保活 4 个重型标签（变更列表 + 1,500 行 Diff + 2,000 行代码 + 40 KiB Markdown），并以 Diff 为当前激活页执行推栏开关
    await openMenuEntry(cdp, "变更");
    const changesReady = await waitClickableChangesButton(cdp, HEAVY_CHANGES_BUTTON_SELECTOR);
    if (!changesReady) throw new Error("重型Diff推栏前置失败：变更列表未就绪");
    await clickElement(cdp, [HEAVY_CHANGES_BUTTON_SELECTOR]);
    const diffLines = await waitDiffRenderedLines(cdp);
    if (diffLines < 1) throw new Error(`重型Diff推栏前置失败：1,500 行 Diff 未渲染（lines=${diffLines}）`);
    await openMenuEntry(cdp, "文件");
    const filesReady = await waitFilesTreeReady(cdp);
    if (!filesReady) throw new Error("重型Diff推栏前置失败：文件树未就绪");
    await openFileFromFilesTree(cdp, "src/app.ts");
    await waitForPageCondition(
      cdp,
      `Boolean(document.querySelector('[data-tab-keepalive-tab][data-keepalive-visible="true"] [data-reader-view="file"][data-file-path="src/app.ts"] [data-file-line]'))`,
      { timeoutMs: 8000, intervalMs: 25 },
    );
    await openMenuEntry(cdp, "文件");
    const filesReadyForMd = await waitFilesTreeReady(cdp);
    if (!filesReadyForMd) throw new Error("重型Diff推栏前置失败：打开 MD 前文件树未就绪");
    await clickElement(cdp, ['[data-tab-keepalive-tab][data-keepalive-visible="true"] [data-reader-view="files"] [role="treeitem"]'], "README.md", false);
    const mdChars = await waitMarkdownReadyChars(cdp);
    if (mdChars < 100) throw new Error(`重型Diff推栏前置失败：40 KiB Markdown 未就绪（chars=${mdChars}）`);
    // 切回 Diff 标签作为当前激活页，确保推栏直接重排重型 Diff 且其余 3 个后台保活标签静默隐藏
    await clickElement(cdp, ['.workspace-reader [data-reader-tab-kind="diff"] button[role="tab"]']);
    const finalDiffLines = await waitDiffRenderedLines(cdp);
    const keepAliveCount = await cdp.eval(`document.querySelectorAll('[data-tab-keepalive-tab]').length`);
    if (finalDiffLines < 1 || keepAliveCount < 4) {
      throw new Error(`重型Diff推栏前置失败：切回 Diff 失败或保活标签不足（diffLines=${finalDiffLines}, keepAlive=${keepAliveCount}）`);
    }
    await sleep(250);

    const charsBefore = await readStreamAnswerChars(cdp, answerIds);
    const stats = await measureReaderToggleWindow(cdp, "重型Diff面板-1440");
    const charsAfter = await readStreamAnswerChars(cdp, answerIds);
    if (charsAfter <= charsBefore) {
      throw new Error(`重型Diff推栏测量窗口内流式正文未继续增长（${charsBefore} → ${charsAfter}），已退化为静态开关`);
    }
    return stats;
  });
}

async function measureStreamHeavyFileFirstAndSecondFps({ assetRoot, fixturesDir, externalCdp, sharedMock }) {
  return runWithHeavyStreamWorkspace({ assetRoot, fixturesDir, externalCdp, sharedMock, fourThreads: false }, async (cdp, answerIds) => {
    const waitCodeReady = () =>
      waitForPageCondition(
        cdp,
        `(() => {
          const view = document.querySelector('[data-tab-keepalive-tab][data-keepalive-visible="true"] [data-reader-view="file"][data-file-path="src/app.ts"]');
          return Boolean(view && view.querySelectorAll('[data-file-line]').length > 0 && view.querySelectorAll('[data-file-line] span[class*="elves-hl-"]').length > 0);
        })()`,
        { timeoutMs: 8000, intervalMs: 25 },
      );

    // 阶段 3.7 [MUST-8]：将首次打开与关签后二次重开拆为两段纯打开采样窗口并合并帧间隔，
    // 彻底剔除中间 4 次关签循环与收起等待静止帧对慢帧占比分母的稀释，并双窗强校验流式正文增长。
    const sampleOpenFileWindow = async label => {
      const charsBefore = await readStreamAnswerChars(cdp, answerIds);
      await cdp.eval("window.__ux.start({ light: true }); 1");
      await sleep(40);
      await openMenuEntry(cdp, "文件");
      await waitFilesTreeReady(cdp);
      await openFileFromFilesTree(cdp, "src/app.ts");
      await waitCodeReady();
      await sleep(120);
      const sampled = await cdp.eval("window.__ux.stop()");
      const charsAfter = await readStreamAnswerChars(cdp, answerIds);
      if (charsAfter <= charsBefore) {
        throw new Error(`流式${label}大文件窗口内正文未继续增长（${charsBefore} → ${charsAfter}），已退化为静态打开`);
      }
      return sampled.frames;
    };
    const firstFrames = await sampleOpenFileWindow("首次打开");

    // 中间关签与收起面板（不计入打开窗口帧采样）
    for (let i = 0; i < 4; i += 1) {
      const closed = await cdp.eval(`(() => {
        const btn = document.querySelector(".workspace-reader button[aria-label^='关闭']");
        if (!btn) return false;
        btn.click();
        return true;
      })()`);
      if (!closed) break;
      await sleep(90);
    }
    await waitForPageCondition(cdp, `window.__ux.readerWidth() <= 5`, { timeoutMs: 4000, intervalMs: 25 });
    await sleep(180);

    const secondFrames = await sampleOpenFileWindow("二次重开");
    return mergeFrameStats([firstFrames, secondFrames]);
  });
}

async function measureLongTextFps({ kind, assetRoot, fixturesDir }) {
  return measureRecordedStreamFps({
    fixtureName: "agy-plain",
    device: "手机级",
    cpu: 4,
    assetRoot,
    fixturesDir,
    historyTurns: 6,
    loopText: kind === "list" ? LONG_LIST_TEXT : LONG_PARA_TEXT,
    includeEnd: true,
    endWaitMs: 250,
  });
}

async function verifyDebugWindowReady(cdp) {
  const vis = await cdp.eval(`({ state: document.visibilityState, w: innerWidth, h: innerHeight })`);
  if (vis.state !== "visible" || vis.w < 400 || vis.h < 300) {
    const err = new Error(`环境不适合测：Elves Debug 窗口不可见或尺寸过小（${JSON.stringify(vis)}）`);
    err.isEnvError = true;
    throw err;
  }
  const idleFrames = await cdp.eval(`new Promise(resolve => {
    const out = [];
    const end = performance.now() + 1000;
    const step = t => {
      out.push({ t });
      if (t >= end) resolve(out);
      else requestAnimationFrame(step);
    };
    requestAnimationFrame(step);
  })`);
  const st = frameStats(idleFrames);
  if (st.avgFps < 58) {
    const err = new Error(`环境不适合测：Elves Debug 静止帧率 ${st.avgFps} FPS < 58 FPS`);
    err.isEnvError = true;
    throw err;
  }
  return st.avgFps;
}

export async function runFpsSuite({ assetRoot, fixturesDir, limits = {}, debug = false, outRoot = REPO_ROOT }) {
  let debugSession = null;
  let sharedMock = null;
  let externalCdp = null;
  let idleFps = null;

  if (debug) {
    // 同源复用单个 mock-harness-server 端口，遵守 desktop.rs 的 allows_service_url 导航同源白名单
    sharedMock = await startMockHarnessServer({ assetRoot });
    try {
      debugSession = await launchElvesDebugProcess({
        repoRoot: REPO_ROOT,
        replayUrl: `${sharedMock.baseUrl}/`,
        enableRemoteDebugging: true,
      });
      externalCdp = new CdpClient(debugSession.pageWsUrl);
      await externalCdp.send("Page.enable");
      await externalCdp.send("Runtime.enable");
      await sleep(1200);
      idleFps = await verifyDebugWindowReady(externalCdp);
      console.log(`[Elves Debug 窗口就绪] 静止帧率 ${idleFps} FPS`);
    } catch (err) {
      if (externalCdp) {
        try {
          await externalCdp.close();
        } catch {}
      }
      if (debugSession) await debugSession.close();
      await sharedMock.close();
      throw err;
    }
  }

  const desktopScenarios = [
    {
      name: "电脑/agy-plain",
      run: () => measurePlainFps({ fixtureName: "agy-plain", device: "电脑", cpu: 1, assetRoot, fixturesDir, externalCdp, sharedMock }),
    },
    {
      name: "电脑/claude-plain",
      run: () => measurePlainFps({ fixtureName: "claude-plain", device: "电脑", cpu: 1, assetRoot, fixturesDir, externalCdp, sharedMock }),
    },
    {
      name: "电脑/codex-plain",
      run: () => measurePlainFps({ fixtureName: "codex-plain", device: "电脑", cpu: 1, assetRoot, fixturesDir, externalCdp, sharedMock }),
    },
    { name: "电脑/静止开关标签页-1440", run: () => measureToggleFps({ width: 1440, streaming: false, assetRoot, fixturesDir, externalCdp, sharedMock }) },
    { name: "电脑/静止开关标签页-1920", run: () => measureToggleFps({ width: 1920, streaming: false, assetRoot, fixturesDir, externalCdp, sharedMock }) },
    { name: "电脑/输出中开关标签页-1440", run: () => measureToggleFps({ width: 1440, streaming: true, assetRoot, fixturesDir, externalCdp, sharedMock }) },
    { name: "电脑/输出中开关标签页-1920", run: () => measureToggleFps({ width: 1920, streaming: true, assetRoot, fixturesDir, externalCdp, sharedMock }) },
    { name: "电脑/打字", run: () => measureTypingFps({ cpu: 1, assetRoot, externalCdp, sharedMock }) },
    { name: "电脑/切回会话", run: () => measureSwitchFps({ mode: "return", cpu: 1, assetRoot, externalCdp, sharedMock }) },
    { name: "电脑/首次打开会话", run: () => measureSwitchFps({ mode: "cold", cpu: 1, assetRoot, externalCdp, sharedMock }) },
    { name: "电脑/点文件打开-首次", run: () => measureOpenFileFps({ secondTime: false, assetRoot, externalCdp, sharedMock }) },
    { name: "电脑/点文件打开-再次", run: () => measureOpenFileFps({ secondTime: true, assetRoot, externalCdp, sharedMock }) },
    {
      name: "电脑/输出中打开变更与Diff-首次",
      run: () => measureStreamChangesDiffFps({ secondTime: false, assetRoot, fixturesDir, externalCdp, sharedMock }),
    },
    {
      name: "电脑/输出中打开变更与Diff-再次",
      run: () => measureStreamChangesDiffFps({ secondTime: true, assetRoot, fixturesDir, externalCdp, sharedMock }),
    },
    {
      name: "电脑/输出中开关重型Diff面板-1440",
      run: () => measureHeavyDiffToggleFps({ assetRoot, fixturesDir, externalCdp, sharedMock }),
    },
    {
      name: "电脑/输出中打开大文件-首次与再次",
      run: () => measureStreamHeavyFileFirstAndSecondFps({ assetRoot, fixturesDir, externalCdp, sharedMock }),
    },
  ];

  const mobileScenarios = debug
    ? []
    : [
        {
          name: "手机级/agy-plain",
          run: () => measurePlainFps({ fixtureName: "agy-plain", device: "手机级", cpu: 4, assetRoot, fixturesDir, externalCdp: null, sharedMock: null }),
        },
        {
          name: "手机级/claude-plain",
          run: () => measurePlainFps({ fixtureName: "claude-plain", device: "手机级", cpu: 4, assetRoot, fixturesDir, externalCdp: null, sharedMock: null }),
        },
        {
          name: "手机级/codex-plain",
          run: () => measurePlainFps({ fixtureName: "codex-plain", device: "手机级", cpu: 4, assetRoot, fixturesDir, externalCdp: null, sharedMock: null }),
        },
        { name: "手机级/60项列表", run: () => measureLongTextFps({ kind: "list", assetRoot, fixturesDir }) },
        { name: "手机级/60项普通段落", run: () => measureLongTextFps({ kind: "para", assetRoot, fixturesDir }) },
        { name: "手机级/打字", run: () => measureTypingFps({ cpu: 4, assetRoot, externalCdp: null, sharedMock: null }) },
        { name: "手机级/首次打开会话", run: () => measureSwitchFps({ mode: "cold", cpu: 4, assetRoot, externalCdp: null, sharedMock: null }) },
      ];

  const scenarios = [...desktopScenarios, ...mobileScenarios];
  const report = [];

  try {
    for (const sc of scenarios) {
      const rounds = [];
      for (let r = 0; r < 3; r += 1) {
        rounds.push(await sc.run());
        await sleep(150);
      }
      const median = {
        avgFps: round1(
          pct(
            rounds.map(x => x.avgFps),
            0.5,
          ),
        ),
        slowFramePct: round1(
          pct(
            rounds.map(x => x.slowFramePct),
            0.5,
          ),
        ),
        over50MsCount: Math.round(
          pct(
            rounds.map(x => x.over50MsCount),
            0.5,
          ),
        ),
        maxMs: round1(
          pct(
            rounds.map(x => x.maxMs),
            0.5,
          ),
        ),
      };
      report.push({ name: sc.name, rounds, median });
      const rawText = rounds.map(x => `${x.avgFps}FPS/${x.slowFramePct}%/>50ms:${x.over50MsCount}/max:${x.maxMs}ms`).join(" | ");
      console.log(
        `${sc.name.padEnd(24)} 中位 ${median.avgFps}FPS 慢帧${median.slowFramePct}% >50ms:${median.over50MsCount} 最长${median.maxMs}ms  [3轮: ${rawText}]`,
      );
    }

    // 阶段 4（4-1 / UI-022 热点 2）：非 --debug 模式下追加手机级长会话代码块往返快滚 >= 27 FPS 与堆内存增量 <= 30MB 检查
    if (!debug) {
      const [fastScrollCheck] = await runFastScrollFps({ assetRoot, fixturesDir, limits, rounds: 3 });
      const fsVal = fastScrollCheck?.value ?? {};
      const fsRounds = Array.isArray(fsVal.rounds) ? fsVal.rounds : [];
      const fsMedian = {
        avgFps: fsVal.avgFps ?? 0,
        slowFramePct: fsVal.slowFramePct ?? 0,
        over50MsCount: fsVal.over50MsCount ?? 0,
        maxMs: fsVal.maxMs ?? 0,
        heapDeltaMb: fsVal.heapDeltaMb ?? null,
        remountMissingHighlight: fsVal.remountMissingHighlight ?? 0,
        lostWrapState: fsVal.lostWrapState ?? 0,
      };
      report.push({
        name: "手机级/长会话快滚代码块",
        status: fastScrollCheck?.status ?? "unmeasured",
        summary: fastScrollCheck?.summary ?? "",
        rounds: fsRounds,
        median: fsMedian,
      });
      const fsRaw = fsRounds.map(x => `${x.avgFps}FPS/heap:+${x.heapDeltaMb ?? "?"}MB/>50ms:${x.over50MsCount}/max:${x.maxMs}ms`).join(" | ");
      const fsStatusText = fastScrollCheck?.status === "passed" ? "通过" : fastScrollCheck?.status === "unmeasured" ? "没测到" : "不通过";
      console.log(`${"手机级/长会话快滚代码块".padEnd(24)} ${fsStatusText}  ${fastScrollCheck?.summary ?? ""}  [3轮: ${fsRaw}]`);
    }
  } finally {
    if (externalCdp) {
      try {
        await externalCdp.close();
      } catch {}
    }
    if (debugSession) {
      await debugSession.close();
    }
    if (sharedMock) {
      await sharedMock.close();
    }
  }

  const outDir = path.join(outRoot, "temp", "experience");
  fs.mkdirSync(outDir, { recursive: true });
  const outPath = path.join(outDir, debug ? "fps-debug.json" : "fps.json");
  fs.writeFileSync(outPath, JSON.stringify({ generatedAt: new Date().toISOString(), debug, idleFps, scenarios: report }, null, 2));
  console.log(`\n帧率原始数据已写入：${outPath}`);

  const failedFastScroll = report.find(item => item.name === "手机级/长会话快滚代码块" && item.status && item.status !== "passed");
  if (failedFastScroll) {
    const err = new Error(`手机级长会话快滚未通过（status=${failedFastScroll.status}）：${failedFastScroll.summary}`);
    if (failedFastScroll.status === "unmeasured") err.isEnvError = true;
    throw err;
  }
}
