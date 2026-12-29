// --fps 与 --fps --debug：单场景串行、每场景 3 轮取中位，输出全部原始值并写入 temp/experience/fps.json。

import fs from "node:fs";
import path from "node:path";
import { CdpClient } from "../../harness-browser-cdp.mjs";
import { launchElvesDebugProcess } from "../../harness-browser-launcher.mjs";
import { startMockHarnessServer } from "../../parity/mock-harness-server.mjs";
import { frameStats, pct, round1, sleep } from "../probe.mjs";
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
} from "../replay.mjs";
import { buildFileLinkHistoryMap, buildTwoThousandLineFile, clickMessageFileLink } from "./e10.mjs";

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
    const { cdp } = setup;
    const w0 = await cdp.eval("window.__ux.readerWidth()");
    if (w0 <= 50) {
      throw new Error(`右侧标签页初始未展开（w0=${w0}px，width=${width}，streaming=${streaming}）`);
    }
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
      throw new Error(`右侧标签页切换未真实生效（宽 ${w0}→${w1}→${w2}，width=${width}，streaming=${streaming}）`);
    }
    return frameStats(data.frames);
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

export async function runFpsSuite({ assetRoot, fixturesDir, debug = false, outRoot = REPO_ROOT }) {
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
}
