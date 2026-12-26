// OPT-043：在 Elves Debug（或浏览器）里播放真实录制，支持切换实例/场景、暂停、1/4 慢速，角上实时显示 FPS 与离底距离。
// 用法：npm run experience:watch [-- --assets <目录>] [--browser] [--no-open] [--exe <elves-debug.exe>]

import fs from "node:fs";
import path from "node:path";
import { launchElvesDebugProcess } from "../harness-browser-launcher.mjs";
import { spawnHidden } from "../hidden-process.mjs";
import { startMockHarnessServer } from "../parity/mock-harness-server.mjs";
import { compressGapMs } from "./derive.mjs";
import { sleep } from "./probe.mjs";
import { DEFAULT_FIXTURES_DIR, LONG_ANSWER, REPO_ROOT, buildHistory, loadRecording, prepareRecording, resolveFixturePath, syncMockTurn } from "./replay.mjs";

const THREAD_ID = "th-conv-rich";
const INSTANCES = ["antigravity", "claude", "codex"];
const SCENARIOS = [
  { id: "plain", label: "直接回答" },
  { id: "steps", label: "带过程步骤" },
  { id: "toggle", label: "输出中开关标签页" },
];

const OVERLAY_SCRIPT = `(() => {
  if (window.__elvesReplayOverlay) return;
  window.__elvesReplayOverlay = true;
  const wrap = document.createElement("div");
  wrap.id = "elves-experience-watch-bar";
  wrap.style.cssText = [
    "position:fixed",
    "right:14px",
    "top:10px",
    "z-index:2147483647",
    "display:flex",
    "align-items:center",
    "gap:6px",
    "padding:6px 10px",
    "border-radius:10px",
    "background:rgba(20,24,33,0.92)",
    "color:#eef2f7",
    "font:12px/1.2 system-ui,-apple-system,Segoe UI,sans-serif",
    "box-shadow:0 6px 20px rgba(0,0,0,0.35)",
    "border:1px solid rgba(255,255,255,0.14)",
    "backdrop-filter:blur(8px)",
  ].join(";");

  const mkSel = (opts, id) => {
    const s = document.createElement("select");
    s.id = id;
    s.style.cssText = "background:#1e2636;color:#eef2f7;border:1px solid #3c485f;border-radius:6px;padding:3px 6px;font-size:12px;";
    for (const [v, t] of opts) {
      const o = document.createElement("option");
      o.value = v;
      o.textContent = t;
      s.appendChild(o);
    }
    return s;
  };
  const mkBtn = (label, id) => {
    const b = document.createElement("button");
    b.type = "button";
    b.id = id;
    b.textContent = label;
    b.style.cssText = "background:#2a354b;color:#eef2f7;border:1px solid #495772;border-radius:6px;padding:3px 8px;font-size:12px;cursor:pointer;";
    return b;
  };

  const instSel = mkSel([["antigravity", "Antigravity"], ["claude", "Claude"], ["codex", "Codex"]], "ux-watch-instance");
  const scenSel = mkSel([["plain", "直接回答"], ["steps", "带过程步骤"], ["toggle", "输出中开关标签页"]], "ux-watch-scenario");
  const playBtn = mkBtn("重播", "ux-watch-play");
  const pauseBtn = mkBtn("暂停", "ux-watch-pause");
  const speedBtn = mkBtn("1x", "ux-watch-speed");
  const stat = document.createElement("span");
  stat.id = "ux-watch-hud";
  stat.style.cssText = "font-family:ui-monospace,Consolas,monospace;padding-left:6px;border-left:1px solid rgba(255,255,255,0.2);white-space:nowrap;";
  stat.textContent = "FPS -- | 离底 --px";

  wrap.append(instSel, scenSel, playBtn, pauseBtn, speedBtn, stat);
  const mount = () => {
    if (!document.body) return setTimeout(mount, 50);
    document.body.appendChild(wrap);
  };
  mount();

  const post = (p, body = {}) =>
    fetch("/__experience/api/" + p, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    }).then(r => r.json());

  let state = { instance: "antigravity", scenario: "plain", paused: false, speed: 1, running: false, step: 0, total: 0, threadId: "" };
  const render = s => {
    const prev = state;
    state = s;
    if (s.instance !== prev.instance) instSel.value = s.instance;
    if (s.scenario !== prev.scenario) scenSel.value = s.scenario;
    pauseBtn.textContent = s.paused ? "继续" : "暂停";
    speedBtn.textContent = s.speed === 0.25 ? "1/4x" : "1x";
    if (s.threadId && location.hash !== "#thread=" + s.threadId) {
      location.hash = "#thread=" + s.threadId;
    }
  };

  playBtn.onclick = () => post("play", { instance: instSel.value, scenario: scenSel.value, speed: state.speed }).then(render);
  instSel.onchange = () => post("play", { instance: instSel.value, scenario: scenSel.value, speed: state.speed }).then(render);
  scenSel.onchange = () => post("play", { instance: instSel.value, scenario: scenSel.value, speed: state.speed }).then(render);
  pauseBtn.onclick = () => post(state.paused ? "resume" : "pause").then(render);
  speedBtn.onclick = () => post("speed", { speed: state.speed === 1 ? 0.25 : 1 }).then(render);

  // 实时角标：滑动窗口计算当前帧率与离底距离；并在 toggle 场景自动触发开关右侧标签页
  const times = [];
  let toggleTimer = null;
  const triggerToggleLoop = active => {
    if (toggleTimer) {
      clearInterval(toggleTimer);
      toggleTimer = null;
    }
    if (!active) return;
    const clickToggle = () => {
      const btn = document.querySelector(".workspace-reader-toggle, button[aria-label='隐藏标签页'], button[aria-label='显示标签页'], button[aria-label='展开标签页'], button[aria-label='打开标签页']");
      if (btn) btn.click();
    };
    setTimeout(() => {
      const menu = document.querySelector("#open-session-tools, button[aria-label='会话菜单']");
      if (menu && !document.querySelector(".workspace-reader [role='tab']")) {
        menu.click();
        setTimeout(() => {
          const item = [...document.querySelectorAll("[role='menuitem']")].find(e => (e.textContent || "").trim() === "文件");
          if (item) item.click();
        }, 250);
      }
      toggleTimer = setInterval(clickToggle, 900);
    }, 800);
  };

  const findScroller = () => {
    for (const pane of document.querySelectorAll('.conversation-pane[data-pane-kind="main"]')) {
      const r = pane.getBoundingClientRect();
      if (r.width <= 0 || r.height <= 0) continue;
      const s = pane.querySelector('[role="log"]');
      if (s && s.getBoundingClientRect().height > 0) return s;
    }
    return null;
  };

  let lastHud = 0;
  let lastToggleKey = "";
  const tick = now => {
    times.push(now);
    while (times.length > 2 && now - times[0] > 600) times.shift();
    if (now - lastHud >= 120) {
      lastHud = now;
      const fps = times.length > 2 ? Math.round(((times.length - 1) * 1000) / Math.max(1, times.at(-1) - times[0])) : 0;
      const s = findScroller();
      const off = s ? Math.round(Math.max(0, s.scrollHeight - s.clientHeight - s.scrollTop)) : "--";
      stat.textContent = "FPS " + fps + " | 离底 " + off + "px";
    }
    requestAnimationFrame(tick);
  };
  requestAnimationFrame(tick);

  setInterval(() => {
    fetch("/__experience/api/state")
      .then(r => r.json())
      .then(s => {
        render(s);
        const key = s.scenario === "toggle" && s.running && !s.paused ? String(s.runId) : "";
        if (key !== lastToggleKey) {
          lastToggleKey = key;
          triggerToggleLoop(Boolean(key));
        }
      })
      .catch(() => {});
  }, 350);

  window.__elvesWatchControl = {
    play: opts => post("play", opts).then(render),
    pause: () => post("pause").then(render),
    resume: () => post("resume").then(render),
    setSpeed: speed => post("speed", { speed }).then(render),
    getHud: () => stat.textContent,
    getState: () => state,
  };
})();`;

function parseWatchArgs(argv) {
  const get = name => {
    const idx = argv.indexOf(`--${name}`);
    return idx >= 0 ? argv[idx + 1] : null;
  };
  return {
    assets: get("assets"),
    fixtures: get("fixtures"),
    exe: get("exe"),
    browser: argv.includes("--browser"),
    noOpen: argv.includes("--no-open"),
    instance: get("instance") || "antigravity",
    scenario: get("scenario") || "plain",
    speed: Number(get("speed") || 1),
  };
}

function fixtureNameFor(instance, scenario) {
  const prefix = instance === "antigravity" ? "agy" : instance;
  const kind = scenario === "steps" ? "steps" : "plain";
  return `${prefix}-${kind}`;
}

async function readBody(req) {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  if (!chunks.length) return {};
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    return {};
  }
}

async function main() {
  const args = parseWatchArgs(process.argv.slice(2));
  const assetRoot = args.assets ? path.resolve(args.assets) : path.join(REPO_ROOT, "assets", "harness");
  const fixturesDir = args.fixtures ? path.resolve(args.fixtures) : DEFAULT_FIXTURES_DIR;
  if (!fs.existsSync(path.join(assetRoot, "app", "workspace-islands.js"))) {
    console.error(`[环境错误] 找不到工作区构建产物：${path.join(assetRoot, "app", "workspace-islands.js")}，请先运行 npm run workspace:build`);
    process.exit(2);
  }

  let runSeq = 0;
  const controller = {
    runId: 0,
    threadId: THREAD_ID,
    instance: INSTANCES.includes(args.instance) ? args.instance : "antigravity",
    scenario: SCENARIOS.some(s => s.id === args.scenario) ? args.scenario : "plain",
    speed: args.speed === 0.25 ? 0.25 : 1,
    paused: false,
    running: false,
    step: 0,
    total: 0,
  };

  let mock = null;
  let debugSession = null;
  let shuttingDown = false;
  // T9 ③ 用户要求：任意播放或启动错误都走 shutdown，关闭 Elves Debug 进程和模拟后端，绝不留在后台。
  const shutdown = async (exitCode = 0) => {
    if (shuttingDown) return;
    shuttingDown = true;
    runSeq += 1;
    if (debugSession) {
      try {
        await debugSession.close();
      } catch {}
      debugSession = null;
    }
    if (mock) {
      try {
        await mock.close();
      } catch {}
      mock = null;
    }
    process.exit(exitCode);
  };
  process.on("SIGINT", () => {
    void shutdown(0);
  });
  process.on("SIGTERM", () => {
    void shutdown(0);
  });
  process.on("unhandledRejection", err => {
    console.error("[回放未捕获异步异常]", err?.stack || err);
    void shutdown(1);
  });
  process.on("uncaughtException", err => {
    console.error("[回放未捕获异常]", err?.stack || err);
    void shutdown(1);
  });

  const startPlayback = async ({ instance, scenario, speed } = {}) => {
    if (instance && INSTANCES.includes(instance)) controller.instance = instance;
    if (scenario && SCENARIOS.some(s => s.id === scenario)) controller.scenario = scenario;
    if (speed === 0.25 || speed === 1) controller.speed = speed;
    controller.paused = false;
    controller.running = true;
    const myRunId = ++runSeq;
    controller.runId = myRunId;
    const activeThreadId = myRunId === 1 ? THREAD_ID : `watch-${myRunId}`;
    controller.threadId = activeThreadId;

    const fixtureName = fixtureNameFor(controller.instance, controller.scenario);
    const raw = loadRecording(resolveFixturePath(fixturesDir, fixtureName));
    const baseHistory = buildHistory(12, { prefix: `w${myRunId}` });
    const turn = { id: `watch-live-${myRunId}`, status: "inProgress", items: [] };
    const prepared = prepareRecording(raw, {
      threadId: activeThreadId,
      turn,
      historyIds: baseHistory.map(t => t.id),
      loopText: controller.scenario === "toggle" && controller.instance === "antigravity" ? LONG_ANSWER.repeat(2) : null,
    });
    controller.step = 0;
    controller.total = prepared.events.length;

    const s = mock.getState();
    const templateThread = s.threads[THREAD_ID];
    mock.setState({
      threads: {
        ...s.threads,
        [activeThreadId]: {
          ...templateThread,
          id: activeThreadId,
          title: `回放 · ${controller.instance} / ${controller.scenario}`,
          backend: prepared.backend,
          instanceId: `${prepared.backend}:local`,
          status: { type: "idle" },
          priority: { ...(templateThread.priority ?? {}), active: false, attentionState: "idle" },
        },
      },
      historyByThread: { ...s.historyByThread, [activeThreadId]: baseHistory },
    });
    mock.pushEvent({ method: "remote/sidebarChanged", params: {} });

    (async () => {
      await sleep(500);
      for (let i = 0; i < prepared.events.length; i += 1) {
        if (controller.runId !== myRunId) return;
        while (controller.paused && controller.runId === myRunId) {
          await sleep(80);
        }
        if (controller.runId !== myRunId) return;
        const [at, event] = prepared.events[i];
        const rawGap = i ? at - prepared.events[i - 1][0] : 0;
        const waitMs = compressGapMs(rawGap, { maxGapMs: 400, speed: controller.speed });
        if (waitMs > 0) await sleep(waitMs);
        if (controller.runId !== myRunId) return;
        prepared.apply(event);
        syncMockTurn(mock, activeThreadId, turn, baseHistory);
        mock.pushEvent(event);
        controller.step = i + 1;
      }
      if (controller.runId === myRunId) {
        controller.running = false;
      }
    })().catch(err => {
      console.error("[回放播放失败]", err?.stack || err);
      void shutdown(1);
    });

    return { ...controller };
  };

  mock = await startMockHarnessServer({
    assetRoot,
    injectScriptSrc: "/__experience/overlay.js",
    extraRouteHandler: async (req, res, pathname) => {
      if (pathname === "/__experience/overlay.js") {
        res.writeHead(200, { "Content-Type": "application/javascript; charset=utf-8", "Cache-Control": "no-store" });
        res.end(OVERLAY_SCRIPT);
        return true;
      }
      if (pathname.startsWith("/__experience/api/")) {
        const action = pathname.slice("/__experience/api/".length);
        try {
          const body = req.method === "POST" ? await readBody(req) : {};
          if (action === "play") await startPlayback(body);
          else if (action === "pause") controller.paused = true;
          else if (action === "resume") controller.paused = false;
          else if (action === "speed" && (body.speed === 0.25 || body.speed === 1)) controller.speed = body.speed;
          else if (action === "stop") {
            runSeq += 1;
            controller.running = false;
            controller.paused = false;
          }
          res.writeHead(200, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
          res.end(JSON.stringify(controller));
        } catch (err) {
          // P7 修复：控制栏切换实例/场景触发播放准备出错时，先响应错误并走 shutdown 清理 Elves Debug，防止后台残留
          console.error("[控制栏回放操作失败]", err?.stack || err);
          if (!res.writableEnded) {
            res.writeHead(500, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
            res.end(JSON.stringify({ ok: false, message: String(err?.message || err) }));
          }
          void shutdown(1);
        }
        return true;
      }
      return false;
    },
  });

  const base = mock.getState();
  mock.setState({ historyByThread: { ...base.historyByThread, [THREAD_ID]: buildHistory(12) } });
  const watchUrl = `${mock.baseUrl}/#thread=${THREAD_ID}`;
  console.log(`回放服务已启动：${watchUrl}`);
  console.log(`控制项：实例（Antigravity / Claude / Codex）、场景（直接回答 / 带过程步骤 / 输出中开关标签页）、暂停/继续、1x / 1/4x 速度。`);

  try {
    if (args.noOpen) {
      await startPlayback();
      return;
    }

    if (args.browser) {
      if (process.platform === "win32") {
        spawnHidden("cmd.exe", ["/c", "start", "", watchUrl], { stdio: "ignore" });
      }
      await startPlayback();
      return;
    }

    debugSession = await launchElvesDebugProcess({
      executablePath: args.exe || "",
      repoRoot: REPO_ROOT,
      replayUrl: `${mock.baseUrl}/`,
      enableRemoteDebugging: true,
    });
    console.log(`Elves Debug 已打开（远程调试端口 ${debugSession.port}），窗口关闭或按 Ctrl+C 结束回放。`);
    debugSession.proc.once("exit", () => {
      void shutdown(0);
    });
    await sleep(1800);
    await startPlayback();
  } catch (err) {
    console.error(err?.stack || err);
    await shutdown(err?.isEnvError ? 2 : 1);
  }
}

main().catch(err => {
  console.error(err?.stack || err);
  process.exit(err?.isEnvError ? 2 : 1);
});
