// OPT-043 + 阶段 3.1：在 Elves Debug（或浏览器）里播放真实录制、收尾临界点故障轨迹或本地已执行会话（session-store.db），
// 支持切换实例/场景、暂停、1/4 慢速，右上角 HUD 实时显示 FPS、离底距离与 activity-group LTL 单调性扑动告警。
// 用法：npm run experience:watch [-- --assets <目录>] [--browser] [--no-open] [--exe <elves-debug.exe>]
//       [--from-debug-db | --from-db <session-store.db>] [--session <sessionId>] [--turn <turnSeq>]

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { openIsolatedCdpPage, waitForPageCondition } from "../harness-browser-cdp.mjs";
import {
  findHeadlessBrowserExecutable,
  flushPendingBrowserUserDataDirs,
  launchElvesDebugProcess,
  launchHeadlessBrowserProcess,
} from "../harness-browser-launcher.mjs";
import { spawnHidden } from "../hidden-process.mjs";
import { startMockHarnessServer } from "../parity/mock-harness-server.mjs";
import { buildStorageSeedScript } from "../parity/page-determinism.mjs";
import {
  collectForbiddenWslCcUsInstanceIds,
  compressGapMs,
  containsForbiddenWslCcUs,
  injectEndBoundaryFlappingFault,
  loadFlightRecordSession,
  synthesizeStreamFromCodexRolloutJsonl,
  synthesizeStreamFromStoredTurn,
} from "./derive.mjs";
import { sleep } from "./probe.mjs";
import {
  CLAUDE_HISTORY_EVENT,
  DEFAULT_FIXTURES_DIR,
  LONG_ANSWER,
  REPO_ROOT,
  buildHistory,
  loadRecording,
  prepareRecording,
  resolveFixturePath,
  syncMockTurn,
} from "./replay.mjs";
import { ACTIVITY_LTL_MONITOR_INIT_SOURCE, syncFaultEventToMock, verifyStreamVsColdReloadParity } from "./scenarios/e28.mjs";
import {
  buildHeavyChangesFixture,
  buildHeavyCodeFileFixture,
  buildHeavyDiffFixture,
  buildHeavyMarkdownFixture,
  resolveWatchLoopText,
} from "./scenarios/e32.mjs";

const THREAD_ID = "th-conv-rich";
const INSTANCES = ["antigravity", "claude", "codex"];
const BASE_SCENARIOS = [
  { id: "plain", label: "直接回答" },
  { id: "steps", label: "带过程步骤" },
  { id: "toggle", label: "输出中开关标签页" },
  { id: "toggle-diff", label: "输出中开关变更/Diff" },
  { id: "toggle-file", label: "输出中开关大文件" },
  { id: "fault", label: "收尾临界点故障" },
];

function buildOverlayScript(scenarios) {
  const scenarioOptionsJson = JSON.stringify(scenarios.map(s => [s.id, s.label]));
  return `${ACTIVITY_LTL_MONITOR_INIT_SOURCE};
(() => {
  if (window.__elvesReplayOverlay) return;
  window.__elvesReplayOverlay = true;
  const ltlMonitor = typeof window.__elvesCreateActivityLtlMonitor === "function"
    ? window.__elvesCreateActivityLtlMonitor()
    : null;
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
  const scenSel = mkSel(${scenarioOptionsJson}, "ux-watch-scenario");
  const playBtn = mkBtn("重播", "ux-watch-play");
  const pauseBtn = mkBtn("暂停", "ux-watch-pause");
  const speedBtn = mkBtn("1x", "ux-watch-speed");
  const stat = document.createElement("span");
  stat.id = "ux-watch-hud";
  stat.style.cssText = "font-family:ui-monospace,Consolas,monospace;padding-left:6px;border-left:1px solid rgba(255,255,255,0.2);white-space:nowrap;";
  stat.textContent = "FPS -- | 离底 --px | 活动组 稳";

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

  let state = { runId: 0, instance: "antigravity", scenario: "plain", paused: false, speed: 1, running: false, step: 0, total: 0, threadId: "" };
  const render = s => {
    const prev = state;
    state = s;
    if (s.runId && s.runId !== prev.runId && ltlMonitor) {
      ltlMonitor.reset();
    }
    if (s.instance !== prev.instance) instSel.value = s.instance;
    if (s.scenario !== prev.scenario) scenSel.value = s.scenario;
    pauseBtn.textContent = s.paused ? "继续" : "暂停";
    speedBtn.textContent = s.speed === 0.25 ? "1/4x" : s.speed === 4 ? "4x" : "1x";
    if (s.threadId && location.hash !== "#thread=" + s.threadId) {
      location.hash = "#thread=" + s.threadId;
    }
  };

  playBtn.onclick = () => post("play", { instance: instSel.value, scenario: scenSel.value, speed: state.speed }).then(render);
  instSel.onchange = () => post("play", { instance: instSel.value, scenario: scenSel.value, speed: state.speed }).then(render);
  scenSel.onchange = () => post("play", { instance: instSel.value, scenario: scenSel.value, speed: state.speed }).then(render);
  pauseBtn.onclick = () => post(state.paused ? "resume" : "pause").then(render);
  speedBtn.onclick = () => post("speed", { speed: state.speed === 1 ? 4 : state.speed === 4 ? 0.25 : 1 }).then(render);

  // 实时角标：滑动窗口计算当前帧率、离底距离与活动组 LTL 扑动次数；并在 toggle / toggle-diff / toggle-file 场景自动触发开关右侧标签页
  const times = [];
  let toggleTimer = null;
  let toggleTimers = [];
  const clearToggleTimers = () => {
    if (toggleTimer) {
      clearInterval(toggleTimer);
      toggleTimer = null;
    }
    for (const id of toggleTimers) clearTimeout(id);
    toggleTimers = [];
  };
  const triggerToggleLoop = mode => {
    clearToggleTimers();
    if (!mode) return;
    const clickToggle = () => {
      const btn = document.querySelector(".workspace-reader-toggle, button[aria-label='隐藏标签页'], button[aria-label='显示标签页'], button[aria-label='展开标签页'], button[aria-label='打开标签页']");
      if (btn) btn.click();
    };
    const openMenuByLabel = label => {
      const menu = document.querySelector("#open-session-tools, button[aria-label='会话菜单']");
      if (!menu) return;
      if (menu.getAttribute("aria-expanded") !== "true") menu.click();
      toggleTimers.push(setTimeout(() => {
        const item = [...document.querySelectorAll("[role='menuitem'], .session-related-menu-item")].find(e => (e.textContent || "").trim() === label);
        if (item) item.click();
      }, 260));
    };
    toggleTimers.push(setTimeout(() => {
      if (mode === "toggle-diff") {
        openMenuByLabel("变更");
        toggleTimers.push(setTimeout(() => {
          const firstChange = document.querySelector('[data-reader-view="changes"] [data-change-repo] section button:not(.session-tools-section-header):not(.session-tools-repo-header)');
          if (firstChange) firstChange.click();
          toggleTimers.push(setTimeout(() => {
            toggleTimer = setInterval(clickToggle, 1100);
          }, 700));
        }, 700));
        return;
      }
      if (mode === "toggle-file") {
        openMenuByLabel("文件");
        toggleTimers.push(setTimeout(() => {
          const srcRow = [...document.querySelectorAll('[data-reader-view="files"] [role="treeitem"]')].find(e => (e.textContent || "").includes("src"));
          if (srcRow && srcRow.getAttribute("aria-expanded") !== "true") srcRow.click();
          toggleTimers.push(setTimeout(() => {
            const appRow = [...document.querySelectorAll('[data-reader-view="files"] [role="treeitem"]')].find(e => (e.textContent || "").includes("app.ts"));
            if (appRow) appRow.click();
            toggleTimers.push(setTimeout(() => {
              toggleTimer = setInterval(clickToggle, 1100);
            }, 700));
          }, 420));
        }, 700));
        return;
      }
      if (!document.querySelector(".workspace-reader [role='tab']")) {
        openMenuByLabel("文件");
      }
      toggleTimer = setInterval(clickToggle, 900);
    }, 800));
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
      const snap = ltlMonitor ? ltlMonitor.snapshot() : null;
      const flapCount = snap
        ? snap.settledRegressions.length +
          snap.unclickedReopens.length +
          (snap.commentaryEscapes ? snap.commentaryEscapes.length : 0) +
          (snap.contentDrops ? snap.contentDrops.length : 0) +
          (snap.unexpectedShifts ? snap.unexpectedShifts.length : 0) +
          (snap.pageErrors ? snap.pageErrors.length : 0)
        : 0;
      const groupBadge = flapCount > 0 ? "⚠️ 渲染异常 " + flapCount + " 处" : "通用不变量 稳";
      stat.textContent = "FPS " + fps + " | 离底 " + off + "px | " + groupBadge;
      stat.style.color = flapCount > 0 ? "#ff7b72" : "#eef2f7";
      wrap.style.borderColor = flapCount > 0 ? "rgba(255,123,114,0.75)" : "rgba(255,255,255,0.14)";
    }
    requestAnimationFrame(tick);
  };
  requestAnimationFrame(tick);

  setInterval(() => {
    fetch("/__experience/api/state")
      .then(r => r.json())
      .then(s => {
        render(s);
        const toggleMode = s.scenario === "toggle" || s.scenario === "toggle-diff" || s.scenario === "toggle-file" ? s.scenario : "";
        const key = toggleMode && s.running && !s.paused ? String(s.runId) + ":" + toggleMode : "";
        if (key !== lastToggleKey) {
          lastToggleKey = key;
          triggerToggleLoop(key ? toggleMode : "");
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
    getLtlSnapshot: () => (ltlMonitor ? ltlMonitor.snapshot() : null),
    captureDigest: () => (ltlMonitor && ltlMonitor.captureDigest ? ltlMonitor.captureDigest() : []),
    getState: () => state,
  };
})();`;
}

function parseWatchArgs(argv) {
  const get = name => {
    const idx = argv.indexOf(`--${name}`);
    return idx >= 0 ? argv[idx + 1] : null;
  };
  const fromDebugDb = argv.includes("--from-debug-db");
  const fromCodex = argv.includes("--from-codex");
  const hasFromFlightFlag = argv.includes("--from-flight");
  const fromFlightVal = get("from-flight");
  const fromFlightFile = fromFlightVal && !fromFlightVal.startsWith("--") ? path.resolve(fromFlightVal) : null;
  const fromDbRaw = get("from-db");
  const fromRolloutRaw = get("from-rollout");
  const realBackendRaw = get("real-backend");
  const sessionId = get("session");
  const defaultDebugDb = path.join(os.homedir(), ".elves-debug", "session-store.db");
  return {
    assets: get("assets"),
    fixtures: get("fixtures"),
    exe: get("exe"),
    browser: argv.includes("--browser"),
    noOpen: argv.includes("--no-open"),
    audit: argv.includes("--audit"),
    fromFlight: hasFromFlightFlag,
    fromFlightFile,
    fromDb: fromDbRaw ? path.resolve(fromDbRaw) : fromDebugDb ? defaultDebugDb : null,
    fromRollout: fromRolloutRaw ? path.resolve(fromRolloutRaw) : null,
    fromCodex,
    realBackend: realBackendRaw || null,
    realBackendCookie: get("real-backend-cookie") || process.env.ELVES_REAL_BACKEND_COOKIE || "",
    sessionId,
    turnSeq: get("turn") !== null ? Number(get("turn")) : null,
    legacyContextCommentary: argv.includes("--legacy-context-commentary"),
    instance: get("instance") || (fromCodex || fromRolloutRaw ? "codex" : "antigravity"),
    scenario: get("scenario") || null,
    speed: Number(get("speed") || 1),
  };
}

/**
 * 只读在 ~/.codex/sessions 与 ~/.codex/archived_sessions 中按会话 ID（如 01a2bc3a-5dbd-7cb3-a570-4028f9798c39）或最新多步骤文件定位 Codex 原生 rollout JSONL。
 */
function findCodexRolloutJsonlFile({ sessionId = null, rolloutPath = null } = {}) {
  if (rolloutPath) {
    if (!fs.existsSync(rolloutPath)) throw new Error(`找不到指定的 Codex 转录文件：${rolloutPath}`);
    return rolloutPath;
  }
  const codexHome = process.env.CODEX_HOME ? path.resolve(process.env.CODEX_HOME) : path.join(os.homedir(), ".codex");
  const roots = [path.join(codexHome, "sessions"), path.join(codexHome, "archived_sessions")];
  const matches = [];
  const walk = (dir, depth = 0) => {
    if (depth > 5 || !fs.existsSync(dir)) return;
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) {
        walk(full, depth + 1);
      } else if (ent.isFile() && ent.name.endsWith(".jsonl")) {
        if (sessionId) {
          if (ent.name.includes(sessionId)) matches.push({ full, mtimeMs: fs.statSync(full).mtimeMs });
        } else {
          const st = fs.statSync(full);
          if (st.size >= 8192) matches.push({ full, mtimeMs: st.mtimeMs });
        }
      }
    }
  };
  for (const r of roots) walk(r);
  matches.sort((a, b) => b.mtimeMs - a.mtimeMs);
  if (!matches.length) {
    throw new Error(`在 ${codexHome} 中未找到匹配的 Codex 原生会话转录（${sessionId || "latest"}）`);
  }
  return matches[0].full;
}

function findFlightRecordFile({ sessionId = null, flightFile = null } = {}) {
  if (flightFile) {
    if (!fs.existsSync(flightFile)) throw new Error(`找不到指定的飞行记录文件：${flightFile}`);
    return flightFile;
  }
  const flightDir = path.join(os.homedir(), ".elves-debug", "flight-records");
  if (!fs.existsSync(flightDir)) {
    throw new Error(`未找到 Debug 飞行记录目录：${flightDir}`);
  }
  const forbiddenIds = collectForbiddenWslCcUsInstanceIds([path.dirname(flightDir), path.join(os.homedir(), ".elves")]);
  const files = fs
    .readdirSync(flightDir, { withFileTypes: true })
    .filter(e => e.isFile() && e.name.endsWith(".jsonl") && !/wsl-cc-us/i.test(e.name))
    .map(e => {
      const full = path.join(flightDir, e.name);
      return { name: e.name, full, mtimeMs: fs.statSync(full).mtimeMs };
    })
    .filter(f => (!sessionId ? true : f.name.includes(sessionId) || f.name.includes(sessionId.replace(/[^a-zA-Z0-9_-]/g, "_"))));
  files.sort((a, b) => b.mtimeMs - a.mtimeMs);
  for (const cand of files) {
    const rawText = fs.readFileSync(cand.full, "utf8");
    if (containsForbiddenWslCcUs(rawText, forbiddenIds)) {
      if (sessionId) throw new Error("禁止加载或回放 wsl-cc-us 实例的飞行记录");
      continue;
    }
    return cand.full;
  }
  throw new Error(`在 ${flightDir} 中未找到匹配的 Debug 飞行记录（${sessionId || "latest"}）`);
}

function validateRealDebugBackendUrl(rawUrl) {
  if (!rawUrl) return null;
  const parsed = new URL(rawUrl);
  if (parsed.hostname !== "127.0.0.1" && parsed.hostname !== "localhost") {
    throw new Error(`--real-backend 仅允许连接本机回环地址，收到：${rawUrl}`);
  }
  const port = Number(parsed.port || (parsed.protocol === "https:" ? 443 : 80));
  if ([45221, 45222, 45223].includes(port)) {
    throw new Error(`严禁连接正式版 Elves 端口（${port}）！--real-backend 只能指向 Elves Debug 后端（如 http://127.0.0.1:46223）`);
  }
  return parsed.origin;
}

function assertNotForbiddenWslCcUsInput(value) {
  const forbiddenIds = collectForbiddenWslCcUsInstanceIds();
  if (containsForbiddenWslCcUs(value, forbiddenIds)) {
    throw new Error("禁止加载或回放 wsl-cc-us 实例的会话记录");
  }
}

function isForbiddenWslCcUsError(err) {
  return Boolean(err && typeof err.message === "string" && err.message.includes("wsl-cc-us"));
}

function classifyHistoryExchangeKind(req, res) {
  if (res?.scope === "items" || req?.itemCursor || (req?.turnId && !req?.cursor)) return "items";
  if (req?.cursor) return "cursor";
  return "latest";
}

function loadStoredSessionRecording(args, instance) {
  if (args.sessionId) assertNotForbiddenWslCcUsInput(args.sessionId);
  if (args.fromFlightFile) assertNotForbiddenWslCcUsInput(args.fromFlightFile);
  if (args.fromRollout) assertNotForbiddenWslCcUsInput(args.fromRollout);
  if (args.fromFlight || args.fromFlightFile) {
    const file = findFlightRecordFile({ sessionId: args.sessionId, flightFile: args.fromFlightFile });
    assertNotForbiddenWslCcUsInput(file);
    const loaded = loadFlightRecordSession(fs.readFileSync(file, "utf8"));
    return { recording: loaded, backend: loaded.backend, turnSeq: 1, origThreadId: loaded.origThreadId || args.sessionId || null };
  }
  if (args.sessionId && !args.fromDb && !args.fromRollout && !args.fromCodex) {
    try {
      const flightFile = findFlightRecordFile({ sessionId: args.sessionId });
      assertNotForbiddenWslCcUsInput(flightFile);
      const loaded = loadFlightRecordSession(fs.readFileSync(flightFile, "utf8"));
      return { recording: loaded, backend: loaded.backend, turnSeq: 1, origThreadId: loaded.origThreadId || args.sessionId };
    } catch (err) {
      if (isForbiddenWslCcUsError(err)) throw err;
    }
  }
  if (args.fromRollout || args.fromCodex || (args.sessionId && !args.fromDb && instance === "codex")) {
    const file = findCodexRolloutJsonlFile({ sessionId: args.sessionId, rolloutPath: args.fromRollout });
    assertNotForbiddenWslCcUsInput(file);
    const rawText = fs.readFileSync(file, "utf8");
    assertNotForbiddenWslCcUsInput(rawText);
    const synthesized = synthesizeStreamFromCodexRolloutJsonl(rawText, { turnSeq: args.turnSeq });
    return { recording: synthesized, backend: "codex", turnSeq: synthesized.turnSeq ?? 1, origThreadId: synthesized.origThreadId || args.sessionId || null };
  }
  if (args.fromDb) {
    return loadStoredTurnRecordingFromDb(args.fromDb, {
      instance,
      sessionId: args.sessionId,
      turnSeq: args.turnSeq,
    });
  }
  if (args.sessionId) {
    // 传入通用 --session <ID> 时：自动依次在 ~/.codex/sessions、~/.elves-debug/session-store.db、~/.elves/session-store.db 只读定位
    try {
      const file = findCodexRolloutJsonlFile({ sessionId: args.sessionId });
      assertNotForbiddenWslCcUsInput(file);
      const rawText = fs.readFileSync(file, "utf8");
      assertNotForbiddenWslCcUsInput(rawText);
      const synthesized = synthesizeStreamFromCodexRolloutJsonl(rawText, { turnSeq: args.turnSeq });
      return { recording: synthesized, backend: "codex", turnSeq: synthesized.turnSeq ?? 1 };
    } catch (err) {
      if (isForbiddenWslCcUsError(err)) throw err;
    }
    for (const dir of [".elves-debug", ".elves"]) {
      const dbCandidate = path.join(os.homedir(), dir, "session-store.db");
      if (!fs.existsSync(dbCandidate)) continue;
      try {
        return loadStoredTurnRecordingFromDb(dbCandidate, { instance, sessionId: args.sessionId, turnSeq: args.turnSeq });
      } catch (err) {
        if (isForbiddenWslCcUsError(err)) throw err;
      }
    }
    throw new Error(`未在本地 Codex sessions 或 session-store.db 中找到会话：${args.sessionId}`);
  }
  throw new Error("未配置本地已执行会话数据源");
}

/**
 * 只读从本地 session-store.db 提取一轮已执行的真实历史会话（硬过滤排除 wsl-cc-us 实例，优先选含多波次/过程步骤的轮次）。
 */
function loadStoredTurnRecordingFromDb(dbPath, { instance, sessionId = null, turnSeq = null } = {}) {
  if (!dbPath || !fs.existsSync(dbPath)) {
    throw new Error(`找不到本地会话数据库：${dbPath}`);
  }
  const forbiddenIds = collectForbiddenWslCcUsInstanceIds([path.dirname(dbPath)]);
  const isForbiddenDbRow = cand =>
    !cand ||
    forbiddenIds.has(String(cand.instance_id || "")) ||
    containsForbiddenWslCcUs(cand.instance_id, forbiddenIds) ||
    containsForbiddenWslCcUs(cand.session_id, forbiddenIds) ||
    containsForbiddenWslCcUs(cand.payload_json, forbiddenIds);
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const hasTurnIndexTable = Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='session_turn_index'").get());
    let row = null;
    if (sessionId) {
      if (Number.isFinite(turnSeq)) {
        row = db
          .prepare(
            `SELECT m.session_id, m.backend, m.instance_id, t.turn_seq, t.turn_id, t.payload_json
               FROM session_turns t
               JOIN session_meta m ON m.session_id = t.session_id
              WHERE m.session_id = ?
                AND t.turn_seq = ?
                AND m.instance_id NOT LIKE '%wsl-cc-us%'
                AND m.session_id NOT LIKE '%wsl-cc-us%'`,
          )
          .get(sessionId, turnSeq);
      } else if (hasTurnIndexTable) {
        row = db
          .prepare(
            `SELECT m.session_id, m.backend, m.instance_id, t.turn_seq, t.turn_id, t.payload_json
               FROM session_turns t
               JOIN session_meta m ON m.session_id = t.session_id
               LEFT JOIN session_turn_index idx ON idx.session_id = t.session_id AND idx.turn_seq = t.turn_seq
              WHERE m.session_id = ?
                AND m.instance_id NOT LIKE '%wsl-cc-us%'
                AND m.session_id NOT LIKE '%wsl-cc-us%'
              ORDER BY COALESCE(idx.item_count, 0) >= 3 DESC, t.turn_seq DESC
              LIMIT 1`,
          )
          .get(sessionId);
      } else {
        row = db
          .prepare(
            `SELECT m.session_id, m.backend, m.instance_id, t.turn_seq, t.turn_id, t.payload_json
               FROM session_turns t
               JOIN session_meta m ON m.session_id = t.session_id
              WHERE m.session_id = ?
                AND m.instance_id NOT LIKE '%wsl-cc-us%'
                AND m.session_id NOT LIKE '%wsl-cc-us%'
              ORDER BY t.turn_seq DESC
              LIMIT 1`,
          )
          .get(sessionId);
      }
    } else {
      // 未指定会话时，按当前选择的 backend 优先挑选最近含多波次（waveCompleted/final_answer 后仍有步骤）的已执行轮次；兼容无 session_turn_index 表的最小测试库
      const sql = hasTurnIndexTable
        ? `SELECT m.session_id, m.backend, m.instance_id, t.turn_seq, t.turn_id, t.payload_json
             FROM session_turns t
             JOIN session_meta m ON m.session_id = t.session_id
             LEFT JOIN session_turn_index idx ON idx.session_id = t.session_id AND idx.turn_seq = t.turn_seq
            WHERE m.backend = ?
              AND m.instance_id NOT LIKE '%wsl-cc-us%'
              AND m.session_id NOT LIKE '%wsl-cc-us%'
              AND COALESCE(idx.item_count, 2) >= 2
            ORDER BY t.updated_at_ms DESC
            LIMIT 40`
        : `SELECT m.session_id, m.backend, m.instance_id, t.turn_seq, t.turn_id, t.payload_json
             FROM session_turns t
             JOIN session_meta m ON m.session_id = t.session_id
            WHERE m.backend = ?
              AND m.instance_id NOT LIKE '%wsl-cc-us%'
              AND m.session_id NOT LIKE '%wsl-cc-us%'
            ORDER BY t.updated_at_ms DESC
            LIMIT 40`;
      const candidates = db
        .prepare(sql)
        .all(instance)
        .filter(c => !isForbiddenDbRow(c));
      row =
        candidates.find(c => {
          try {
            const parsed = JSON.parse(c.payload_json);
            const items = Array.isArray(parsed?.items) ? parsed.items : [];
            const firstDoneIdx = items.findIndex(
              it => (it?.type === "agentMessage" || it?.type === "assistantMessage") && (it?.phase === "final_answer" || it?.waveCompleted === true),
            );
            return firstDoneIdx >= 0 && items.slice(firstDoneIdx + 1).some(it => it && it.type !== "userMessage");
          } catch {
            return false;
          }
        }) ??
        candidates[0] ??
        null;
    }
    if (row && isForbiddenDbRow(row)) {
      throw new Error("禁止加载或回放 wsl-cc-us 实例的历史会话");
    }
    if (!row) {
      throw new Error(`在 ${path.basename(dbPath)} 中未找到符合条件的 ${sessionId || instance} 已执行历史轮次`);
    }
    const turnPayload = JSON.parse(row.payload_json);
    const backend = INSTANCES.includes(row.backend) ? row.backend : instance;
    const synthesized = synthesizeStreamFromStoredTurn({ ...turnPayload, id: turnPayload?.id || row.turn_id || `turn-${row.turn_seq}` }, { backend });
    return {
      recording: synthesized,
      backend,
      turnSeq: row.turn_seq,
      origThreadId: row.session_id,
    };
  } finally {
    db.close();
  }
}

function fixtureNameFor(instance, scenario) {
  const prefix = instance === "antigravity" ? "agy" : instance;
  const kind = scenario === "steps" || scenario === "fault" ? "steps" : "plain";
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

  const realDebugBackendOrigin = validateRealDebugBackendUrl(args.realBackend);
  const hasStoredSource = Boolean(args.fromFlight || args.fromFlightFile || args.fromDb || args.fromRollout || args.fromCodex || args.sessionId);
  const scenarios = hasStoredSource ? [{ id: "stored", label: "本地已执行会话" }, ...BASE_SCENARIOS] : BASE_SCENARIOS;
  const defaultScenario = args.scenario && scenarios.some(s => s.id === args.scenario) ? args.scenario : hasStoredSource ? "stored" : "plain";
  const overlayScript = buildOverlayScript(scenarios);
  const activeFlightQueues = new Map();

  const VALID_SPEEDS = new Set([0.25, 1, 4, 8]);
  let runSeq = 0;
  const controller = {
    runId: 0,
    threadId: THREAD_ID,
    instance: INSTANCES.includes(args.instance) ? args.instance : "antigravity",
    scenario: defaultScenario,
    speed: VALID_SPEEDS.has(args.speed) ? args.speed : 1,
    paused: false,
    running: false,
    step: 0,
    total: 0,
    storedTurnSeq: null,
  };

  let mock = null;
  let debugSession = null;
  let auditSession = null;
  let auditBrowser = null;
  let preloadedStored = null;
  let shuttingDown = false;
  // T9 ③ 用户要求 + 阶段 3.1 返工（验收 M5）：任意播放或启动错误都走 shutdown，
  // 统一关闭无头审计浏览器、清理 %TEMP% 临时目录、关闭 Elves Debug 进程和模拟后端，绝不残留。
  const shutdown = async (exitCode = 0) => {
    if (shuttingDown) return;
    shuttingDown = true;
    runSeq += 1;
    if (auditSession) {
      try {
        await auditSession.close();
      } catch {}
      auditSession = null;
    }
    if (auditBrowser) {
      try {
        await auditBrowser.close();
      } catch {}
      auditBrowser = null;
    }
    try {
      await flushPendingBrowserUserDataDirs({ waitRetry: true });
    } catch {}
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

  let defaultWatchWorkspaceFiles = null;
  const startPlayback = async ({ instance, scenario, speed } = {}) => {
    if (instance && INSTANCES.includes(instance)) controller.instance = instance;
    if (scenario && scenarios.some(s => s.id === scenario)) controller.scenario = scenario;
    if (VALID_SPEEDS.has(speed)) controller.speed = speed;
    controller.paused = false;
    controller.running = true;
    const myRunId = ++runSeq;
    controller.runId = myRunId;
    const activeThreadId = `watch-${myRunId}`;
    controller.threadId = activeThreadId;

    let raw = null;
    let origThreadId = args.sessionId || null;
    if (controller.scenario === "stored" && hasStoredSource) {
      const loaded = preloadedStored ?? loadStoredSessionRecording(args, controller.instance);
      preloadedStored = null;
      raw = loaded.recording;
      controller.instance = loaded.backend;
      controller.storedTurnSeq = loaded.turnSeq;
      if (loaded.origThreadId) origThreadId = loaded.origThreadId;
    } else {
      controller.storedTurnSeq = null;
      const fixtureName = fixtureNameFor(controller.instance, controller.scenario);
      raw = loadRecording(resolveFixturePath(fixturesDir, fixtureName));
    }
    const baseHistory = raw?.kind === "flight" ? [] : buildHistory(12, { prefix: `w${myRunId}` });
    const turn = { id: `watch-live-${myRunId}`, status: "inProgress", items: [] };
    const isHeavyToggle = controller.scenario === "toggle-diff" || controller.scenario === "toggle-file";
    const prepared = prepareRecording(raw, {
      threadId: activeThreadId,
      turn,
      historyIds: baseHistory.map(t => t.id),
      loopText: resolveWatchLoopText(controller.scenario, controller.instance, LONG_ANSWER),
    });
    const playbackEvents =
      controller.scenario === "fault" ? injectEndBoundaryFlappingFault(prepared.events, prepared, prepared.backend, activeThreadId) : prepared.events;
    controller.step = 0;
    controller.total = playbackEvents.length;

    const origInstance = raw.events.map(([, e]) => e.params?.thread?.instanceId).find(Boolean) || null;
    const targetInstance = `${prepared.backend}:local`;
    const rewriteValue = (v, pairs) => {
      if (typeof v === "string") {
        let out = v;
        for (const [from, to] of pairs) {
          if (from && to && out === from) return to;
        }
        return out;
      }
      if (Array.isArray(v)) return v.map(item => rewriteValue(item, pairs));
      if (v && typeof v === "object") return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, rewriteValue(x, pairs)]));
      return v;
    };
    const toActivePairs = [
      [raw.threadId, activeThreadId],
      [origThreadId, activeThreadId],
      [origInstance, targetInstance],
    ];
    const toOrigPairs = [[activeThreadId, origThreadId]];

    // 若当前加载的是 Debug 原样飞行记录（kind === "flight"），按 action 挂载真实读取响应队列（含真实 durMs 耗时）
    activeFlightQueues.clear();
    if (raw?.kind === "flight" && Array.isArray(raw.readExchanges)) {
      for (const ex of raw.readExchanges) {
        const list = activeFlightQueues.get(ex.action) || [];
        list.push({ ...ex, res: rewriteValue(ex.res, toActivePairs) });
        activeFlightQueues.set(ex.action, list);
      }
    }

    const s = mock.getState();
    if (!defaultWatchWorkspaceFiles) defaultWatchWorkspaceFiles = { ...(s.workspaceFiles || {}) };
    const templateThread = s.threads[THREAD_ID];
    const heavyChangesPatch = isHeavyToggle
      ? {
          workspaceChanges: buildHeavyChangesFixture(),
          workspaceDiffs: {
            "src/heavy/engine-001.ts": buildHeavyDiffFixture("src/heavy/engine-001.ts"),
            "*": buildHeavyDiffFixture("src/heavy/engine-001.ts"),
          },
          workspaceFiles: {
            ...defaultWatchWorkspaceFiles,
            "src/app.ts": buildHeavyCodeFileFixture(),
            "README.md": buildHeavyMarkdownFixture(),
          },
        }
      : {
          workspaceChanges: null,
          workspaceDiffs: null,
          workspaceFiles: { ...defaultWatchWorkspaceFiles },
        };
    mock.setState({
      ...heavyChangesPatch,
      workspacePathsExist: true,
      extraCapabilities: { messageEditHistory: true, workspacePathsExist: true },
      readOverrideHandler: async (action, reqBody) => {
        if (reqBody?.threadId && reqBody.threadId !== activeThreadId) {
          return null;
        }
        const q = activeFlightQueues.get(action);
        if (q && q.length > 0) {
          let item = null;
          if (action === "history") {
            // 阶段 3.1 返工（R5①）：按请求形态（主屏最新页 / cursor 历史翻页 / turnId+itemCursor 单轮条目页）及 limit 隔离匹配，
            // 严禁按裸队列 shift 把 scope:"items" 单轮页或小 limit 截断响应塞给默认首屏。
            const reqKind = classifyHistoryExchangeKind(reqBody, null);
            let bestLatestExactOrWide = null;
            for (const cand of q) {
              if (controller.step < (cand.afterEventCount ?? 0)) continue;
              if (classifyHistoryExchangeKind(cand.req, cand.res) !== reqKind) continue;
              if (reqKind === "items") {
                if (reqBody?.turnId && cand.req?.turnId && cand.req.turnId !== reqBody.turnId && cand.res?.turnId !== reqBody.turnId) continue;
                if (reqBody?.itemCursor && cand.req?.itemCursor && cand.req.itemCursor !== reqBody.itemCursor) continue;
                item = cand;
              } else if (reqKind === "cursor") {
                if (reqBody?.cursor && cand.req?.cursor && cand.req.cursor !== reqBody.cursor) continue;
                item = cand;
              } else {
                const candAfter = cand.afterEventCount ?? 0;
                const candLimit = typeof cand.req?.limit === "number" && cand.req.limit > 0 ? cand.req.limit : null;
                const bestAfter = bestLatestExactOrWide ? (bestLatestExactOrWide.afterEventCount ?? 0) : -1;
                const bestLimit =
                  bestLatestExactOrWide && typeof bestLatestExactOrWide.req?.limit === "number" && bestLatestExactOrWide.req.limit > 0
                    ? bestLatestExactOrWide.req.limit
                    : null;
                // 第一优先级永远是最新到达的事件水位 afterEventCount（严禁因 limit 退回更早的历史快照冲空正文）；
                // 仅在同一 afterEventCount 水位下，无 limit 完整主屏响应优先于带小 limit 的截断响应。
                if (
                  !bestLatestExactOrWide ||
                  candAfter > bestAfter ||
                  (candAfter === bestAfter && (candLimit === null || (bestLimit !== null && candLimit >= bestLimit)))
                ) {
                  bestLatestExactOrWide = cand;
                }
              }
            }
            if (reqKind === "latest") {
              item = bestLatestExactOrWide;
            }
          } else if (controller.step >= (q[0].afterEventCount ?? 0)) {
            while (q.length > 1 && controller.step >= (q[1].afterEventCount ?? 0)) {
              q.shift();
            }
            item = q[0];
          }
          if (item) {
            // 流式事件已开始推送但飞行记录仅含开场 afterEventCount===0 的初始 history 快照（收尾未再触发 /api/read/history）时，
            // 不论该开场快照为空还是含旧轮次、也不论 q.length 是否为 1，均交由 mock 实时同步状态返回最新终态，防止冲空正文或冷重载丢失新轮次。
            if (action === "history" && classifyHistoryExchangeKind(reqBody, null) === "latest" && controller.step > 0 && (item.afterEventCount ?? 0) === 0) {
              return null;
            }
            const delay = Math.round(item.durMs / Math.max(1, controller.speed));
            if (delay > 0) await sleep(delay);
            return { status: 200, data: structuredClone(item.res) };
          }
        }
        if (realDebugBackendOrigin && ["history", "thread", "turnsAround", "turnIndex", "hydrateOutput"].includes(action)) {
          if (!origThreadId) {
            throw new Error(`--real-backend 代理 /api/read/${action} 失败：缺少真实会话 ID（请通过 --session 或飞行记录提供）`);
          }
          const upstreamBody = rewriteValue(reqBody || {}, toOrigPairs);
          const headers = { "Content-Type": "application/json" };
          if (args.realBackendCookie) headers.Cookie = args.realBackendCookie;
          const upstream = await fetch(`${realDebugBackendOrigin}/api/read/${action}`, {
            method: "POST",
            headers,
            body: JSON.stringify(upstreamBody),
          });
          if (!upstream.ok) {
            const detail = await upstream.text().catch(() => "");
            throw new Error(
              `--real-backend 代理 /api/read/${action} 返回 HTTP ${upstream.status}（会话 ${origThreadId}，若为 401 请经 ELVES_REAL_BACKEND_COOKIE 或 --real-backend-cookie 提供本机调试授权 Cookie）：${detail.slice(0, 160)}`,
            );
          }
          const jsonData = await upstream.json();
          return { status: upstream.status, data: rewriteValue(jsonData, toActivePairs) };
        }
        return null;
      },
      threads: {
        ...s.threads,
        [activeThreadId]: {
          ...templateThread,
          id: activeThreadId,
          title: `回放 · ${controller.instance} / ${controller.scenario}`,
          backend: prepared.backend,
          instanceId: `${prepared.backend}:local`,
          status: { type: "idle" },
          passiveActiveTurnId: null,
          passiveStartedAtMs: null,
          priority: { ...(templateThread.priority ?? {}), active: false, attentionState: "idle" },
        },
      },
      historyByThread: { ...s.historyByThread, [activeThreadId]: baseHistory },
    });
    mock.pushEvent({ method: "remote/sidebarChanged", params: {} });

    const completedFlightTurns = [];
    (async () => {
      await sleep(500);
      for (let i = 0; i < playbackEvents.length; i += 1) {
        if (controller.runId !== myRunId) return;
        while (controller.paused && controller.runId === myRunId) {
          await sleep(80);
        }
        if (controller.runId !== myRunId) return;
        const [at, event] = playbackEvents[i];
        // 阶段 3.1 返工（R1）：派发入口兜底跳过会话销毁事件，避免任何外部记录在回放末尾卸载当前巡检会话。
        if (event?.method === "thread/deleted" || event?.method === "thread/archived" || event?.method === "thread/closed") {
          controller.step = i + 1;
          continue;
        }
        const rawGap = i ? at - playbackEvents[i - 1][0] : 0;
        const waitMs = compressGapMs(rawGap, { maxGapMs: 400, speed: controller.speed });
        if (waitMs > 0) await sleep(waitMs);
        if (controller.runId !== myRunId) return;
        // 多轮飞行记录切入新一轮 turn/started 时，先将上一轮完整归档进 completedFlightTurns，防止单一 turn 对象覆写丢失前序轮次
        const incomingTurnId = event.params?.turn?.id ?? event.params?.turnId ?? null;
        if (
          raw?.kind === "flight" &&
          event.method === "turn/started" &&
          incomingTurnId &&
          turn.id !== incomingTurnId &&
          Array.isArray(turn.items) &&
          turn.items.length > 0
        ) {
          const idx = completedFlightTurns.findIndex(t => t.id === turn.id);
          if (idx >= 0) completedFlightTurns[idx] = structuredClone(turn);
          else completedFlightTurns.push(structuredClone(turn));
          turn.items = [];
        }
        prepared.apply(event);
        const effectiveHistory = completedFlightTurns.length > 0 ? [...baseHistory, ...completedFlightTurns] : baseHistory;
        if (event.method === "thread/status/changed" || event.method === CLAUDE_HISTORY_EVENT || event.method === "turn/completed") {
          syncFaultEventToMock(mock, activeThreadId, turn, effectiveHistory, event, {
            includeCommentaryInContext: args.legacyContextCommentary,
          });
        } else {
          syncMockTurn(mock, activeThreadId, turn, effectiveHistory);
        }
        controller.step = i + 1;
        mock.pushEvent(event);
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
        res.end(overlayScript);
        return true;
      }
      if (pathname.startsWith("/__experience/api/")) {
        const action = pathname.slice("/__experience/api/".length);
        try {
          const body = req.method === "POST" ? await readBody(req) : {};
          if (action === "play") await startPlayback(body);
          else if (action === "pause") controller.paused = true;
          else if (action === "resume") controller.paused = false;
          else if (action === "speed" && VALID_SPEEDS.has(body.speed)) controller.speed = body.speed;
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
  console.log(
    `控制项：实例（Antigravity / Claude / Codex）、场景（${scenarios.map(s => s.label).join(" / ")}）、暂停/继续、1x / 4x / 1/4x 速度；HUD 实时监测活动组扑动。`,
  );

  try {
    if (args.audit) {
      // 阶段 3.1 返工（验收 M5）：拉起无头浏览器前先预校验 --from-* 数据源（遇 wsl-cc-us 或坏文件零浏览器启动直接退出，杜绝 %TEMP% 泄漏）。
      if (controller.scenario === "stored" && hasStoredSource) {
        try {
          preloadedStored = loadStoredSessionRecording(args, controller.instance);
        } catch (err) {
          console.error("[回放数据源校验失败]", err?.stack || err);
          await shutdown(1);
          return;
        }
      }
      auditBrowser = await launchHeadlessBrowserProcess({
        executablePath: await findHeadlessBrowserExecutable(),
        prefix: "elves-audit-",
        windowSize: "1440,900",
      });
      auditSession = await openIsolatedCdpPage(auditBrowser, { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
      const session = auditSession;
      let exitCode = 0;
      try {
        await session.cdp.send("Page.addScriptToEvaluateOnNewDocument", {
          source: `(() => { try { if (sessionStorage.getItem("__ux_seeded")) return; ${buildStorageSeedScript({ theme: "dark", skipIndexedDb: true })}; sessionStorage.setItem("__ux_seeded", "1"); } catch {} })();`,
        });
        await session.cdp.navigateAndWaitLoad(watchUrl);
        await waitForPageCondition(session.cdp, "Boolean(window.__elvesWatchControl && document.querySelector('.ProseMirror'))", { timeoutMs: 20000 });
        await sleep(300);
        const evalSafe = async (expr, retries = 4) => {
          for (let attempt = 0; attempt < retries; attempt += 1) {
            try {
              return await session.cdp.eval(expr);
            } catch (err) {
              const msg = String(err?.message || err || "");
              if (!/(-32000|Promise was collected|Execution context was destroyed|Cannot find context)/i.test(msg) || attempt === retries - 1) {
                throw err;
              }
              await sleep(180);
            }
          }
          return null;
        };
        await evalSafe(
          `window.__elvesWatchControl.play({ instance: ${JSON.stringify(controller.instance)}, scenario: ${JSON.stringify(controller.scenario)}, speed: 8 })`,
        );
        for (let i = 0; i < 240; i += 1) {
          await sleep(150);
          const st = await evalSafe("window.__elvesWatchControl.getState()");
          if (st && st.runId >= 1 && !st.running && st.step >= st.total && st.total > 0) break;
        }
        await sleep(650);
        const st = await evalSafe("window.__elvesWatchControl.getState()");
        const snap = await evalSafe("window.__elvesWatchControl.getLtlSnapshot()");
        const streamDigest = await evalSafe("window.__elvesWatchControl.captureDigest()");
        const parity = await verifyStreamVsColdReloadParity(session.cdp, st.threadId, streamDigest);
        const issues = [
          ...(snap.settledRegressions || []).map(v => `状态回退: ${v.trackKey}`),
          ...(snap.unclickedReopens || []).map(v => `无点击重开: ${v.trackKey} (+${v.deltaHeightPx}px)`),
          ...(snap.commentaryEscapes || []).map(v => `跨容器逃逸: ${v.trackKey} ("${v.preview}")`),
          ...(snap.contentDrops || []).map(v => `内容掉字: ${v.itemKey} (${v.fromChars}->${v.toChars})`),
          ...(snap.unexpectedShifts || []).map(v => `非预期布局偏移: ${v.pairKey} (${v.styleChange || `${v.fromGapPx}->${v.toGapPx}px, Δ${v.deltaPx}px`})`),
          ...(snap.pageErrors || []).map(e => `页面异常: ${e}`),
          ...parity.mismatches.map(m => `流式终态≠冷重载: ${m}`),
        ];
        const playbackFinished = Boolean(st && st.runId >= 1 && !st.running && st.step >= st.total && st.total > 0);
        const hasVisibleContentBlocks = streamDigest.some(b => b.kind === "assistant" || b.kind === "user");
        const contentSamplerMeasured = !hasVisibleContentBlocks || (snap.observedContentItems ?? 0) >= 1;
        if (!playbackFinished || (snap.frames ?? 0) < 10 || streamDigest.length === 0 || !contentSamplerMeasured) {
          console.error(
            `[AUDIT UNMEASURED] finished=${playbackFinished} step=${st?.step ?? 0}/${st?.total ?? 0} 采样帧数=${snap.frames ?? 0}，终态块数=${streamDigest.length}，观测普通块=${snap.observedContentItems ?? 0}`,
          );
          exitCode = 2;
        } else if (issues.length > 0) {
          console.error(`[AUDIT FAILED] 检出 ${issues.length} 处通用不变量违例：\n  - ${issues.join("\n  - ")}`);
          exitCode = 1;
        } else {
          console.log(
            `[AUDIT PASS] ${controller.instance}/${controller.scenario}（${st.total} 帧事件，${streamDigest.length} 顶层块，流式终态===冷重载 0 偏差）`,
          );
          exitCode = 0;
        }
      } finally {
        if (auditSession) {
          await auditSession.close().catch(() => {});
          auditSession = null;
        }
        if (auditBrowser) {
          await auditBrowser.close().catch(() => {});
          auditBrowser = null;
        }
        await flushPendingBrowserUserDataDirs({ waitRetry: true });
      }
      await shutdown(exitCode);
      return;
    }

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
