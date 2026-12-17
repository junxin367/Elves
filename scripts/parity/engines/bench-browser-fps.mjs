#!/usr/bin/env node
/**
 * 无头 Chromium 浏览器帧率与性能对比基准脚本（E2 组，对应执行提示词第 6.1 节第 5 条、第 6.2 节第 3、5 条）。
 *
 * 约束：
 * 1. 静态资产严格经 `scripts/harness-browser-static-server.mjs`（`serveHarnessStaticAsset`）下发；
 * 2. 浏览器严格经 `scripts/harness-browser-launcher.mjs` 启动，并拒绝回退至系统 Chrome / Edge；
 * 3. 动态随机回环端口严格避开 45221～45223，绝不连接正式 Elves / 代理服务；
 * 4. `--mode new` 必须通过 `--snapshot <temp/snapshots/xxx>` 指定静态快照目录（不直接读 `assets/harness/app/`）；
 * 5. 本脚本使用真实系统时钟（不冻结 Date.now / performance.now / rAF），并要求在独占 CPU 与浏览器窗口时运行正式压测。
 *
 * 用法：
 *   node scripts/parity/engines/bench-browser-fps.mjs \
 *     --mode baseline|new \
 *     --engine markdown|diff|all \
 *     [--snapshot temp/snapshots/<name>] \
 *     [--theme light|dark] \
 *     [--out temp/engine-baselines/bench-result.json] \
 *     [--check-only]
 */

import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import http from "node:http";
import path from "node:path";
import { WebSocketServer } from "ws";
import { openIsolatedCdpPage, waitForPageCondition } from "../../harness-browser-cdp.mjs";
import { findHeadlessBrowserExecutable, launchHeadlessBrowserProcess } from "../../harness-browser-launcher.mjs";
import { serveHarnessStaticAsset } from "../../harness-browser-static-server.mjs";
import { clickLocator } from "../page-actions.mjs";
import { BENCH_CODE_400_DOC, BENCH_TABLE_200_DOC, splitFixedChunks } from "./markdown-corpus.mjs";

const REPO_ROOT = path.resolve(import.meta.dirname, "..", "..", "..");
const DEFAULT_BASELINE_HARNESS = path.join(REPO_ROOT, "temp", "baseline-6072e9be6", "assets", "harness");
const DEFAULT_DIFF_6800_PATCH = path.join(REPO_ROOT, "temp", "engine-baselines", "diff", "real-6800.patch");
const DEFAULT_DIFF_SUMMARY = path.join(REPO_ROOT, "temp", "engine-baselines", "diff", "diff-baseline-summary.json");
const FORBIDDEN_PORTS = new Set([45221, 45222, 45223]);
const PC_VIEWPORT = Object.freeze({ width: 1366, height: 768, deviceScaleFactor: 1, mobile: false });
const SLOW_FRAME_THRESHOLD_MS = 25;
const WORKSPACE_ROOT = "E:\\code\\elves-bench-alpha";
const BENCH_DIFF_FILE_PATH = "scripts/harness-ui-state/06-sidebar-prompt-queue-receipts.case.mjs";

// 与 crates/elves-assets/src/lib.rs 严格对齐的生产 CSP（2026-12-16 经 D8 确认选项 A）
function buildBenchCsp(port) {
  return (
    "default-src 'self'; script-src 'self'; worker-src 'self'; style-src 'self'; " +
    "style-src-attr 'unsafe-inline'; style-src-elem 'self' 'unsafe-inline'; " +
    "img-src 'self' data: blob:; media-src 'self' data: blob:; " +
    "connect-src 'self' ws: wss:; object-src 'none'; base-uri 'none'; " +
    `frame-ancestors 'none'; form-action 'self'; frame-src 'self' http://*.localhost:${port}`
  );
}

export function parseBenchArgs(argv) {
  const opts = {
    mode: "baseline",
    engine: "all",
    snapshot: "",
    out: "",
    theme: "light",
    checkOnly: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--mode" && argv[i + 1]) opts.mode = argv[++i];
    else if (arg === "--engine" && argv[i + 1]) opts.engine = argv[++i];
    else if (arg === "--snapshot" && argv[i + 1]) opts.snapshot = argv[++i];
    else if (arg === "--out" && argv[i + 1]) opts.out = argv[++i];
    else if (arg === "--theme" && argv[i + 1]) opts.theme = argv[++i];
    else if (arg === "--check-only") opts.checkOnly = true;
    else if (arg === "--help" || arg === "-h") {
      process.stdout.write(
        "用法: node scripts/parity/engines/bench-browser-fps.mjs --mode baseline|new --engine markdown|diff|all [--snapshot <dir>] [--theme light|dark] [--out <json>] [--check-only]\n",
      );
      process.exit(0);
    } else {
      throw new Error(`不支持的参数：${arg}`);
    }
  }
  if (opts.mode !== "baseline" && opts.mode !== "new") {
    throw new Error(`--mode 必须为 baseline 或 new，实际为：${opts.mode}`);
  }
  if (!["markdown", "diff", "all"].includes(opts.engine)) {
    throw new Error(`--engine 必须为 markdown、diff 或 all，实际为：${opts.engine}`);
  }
  if (opts.theme !== "light" && opts.theme !== "dark") {
    throw new Error(`--theme 必须为 light 或 dark，实际为：${opts.theme}`);
  }
  return opts;
}

export function isSystemChromeExecutable(exePath) {
  const normalized = String(exePath || "")
    .replaceAll("\\", "/")
    .toLowerCase();
  if (!normalized) return true;
  // 严格遵守 TEST-001：只允许 Playwright 隔离无头浏览器目录，其余路径一律拒绝（不再硬编码系统浏览器路径字符串）
  return !normalized.includes("ms-playwright");
}

function resolveBenchAssetRoot(opts) {
  if (opts.mode === "baseline") {
    return opts.snapshot ? path.resolve(REPO_ROOT, opts.snapshot) : DEFAULT_BASELINE_HARNESS;
  }
  if (!opts.snapshot) {
    throw new Error("--mode new 必须通过 --snapshot <temp/snapshots/xxx> 指定构建快照目录（禁止直接读 assets/harness/app/）");
  }
  const resolved = path.resolve(REPO_ROOT, opts.snapshot);
  const liveHarness = path.resolve(REPO_ROOT, "assets", "harness");
  if (resolved.toLowerCase() === liveHarness.toLowerCase()) {
    throw new Error("遵循第 10.2 节第 4 条，--snapshot 不得直接指向 assets/harness，请指向 temp/snapshots/<名称>/");
  }
  return resolved;
}

function percentile(values, ratio) {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil(sorted.length * ratio) - 1));
  return Number(sorted[idx].toFixed(3));
}

function mean(values) {
  if (!values.length) return 0;
  return Number((values.reduce((acc, v) => acc + v, 0) / values.length).toFixed(3));
}

async function bindBenchSafePort(server) {
  for (let i = 0; i < 20; i++) {
    await new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => {
        server.off("error", reject);
        resolve();
      });
    });
    const addr = server.address();
    const port = typeof addr === "object" && addr ? addr.port : 0;
    if (port > 0 && !FORBIDDEN_PORTS.has(port)) return port;
    await new Promise(resolve => server.close(resolve));
  }
  throw new Error("无法分配避开 45221～45223 的动态回环端口");
}

function createBenchFixtures({ diffText, diffStats }) {
  const nowMs = Date.now();
  const makeThread = (id, title, active = false) => ({
    id,
    nativeId: `native-${id}`,
    title,
    cwd: WORKSPACE_ROOT,
    backend: "codex",
    instanceId: "codex:local",
    model: "gpt-5.4",
    reasoningEffort: "medium",
    updatedAt: Math.floor(nowMs / 1000),
    updatedAtMs: nowMs,
    status: active ? { type: "active", activeFlags: [] } : { type: "idle" },
    hasUnreadTurn: false,
    unread: false,
    pinned: false,
    archived: false,
  });

  const threads = {
    "th-bench-md-code": makeThread("th-bench-md-code", "Markdown 420 行代码块流式压测"),
    "th-bench-md-table": makeThread("th-bench-md-table", "Markdown 220 行表格流式压测"),
    "th-bench-diff": makeThread("th-bench-diff", "Diff 6800 行虚拟化压测"),
  };

  const histories = {
    "th-bench-md-code": [
      {
        id: "turn-init-code",
        status: "completed",
        items: [{ id: "u-init-code", type: "userMessage", text: "准备流式输出 420 行代码块压测语料。" }],
      },
    ],
    "th-bench-md-table": [
      {
        id: "turn-init-table",
        status: "completed",
        items: [{ id: "u-init-table", type: "userMessage", text: "准备流式输出 220 行 GFM 表格压测语料。" }],
      },
    ],
    "th-bench-diff": [
      {
        id: "turn-init-diff",
        status: "completed",
        items: [
          { id: "u-init-diff", type: "userMessage", text: "请检查 6,809 行真实差异样本。" },
          { id: "a-init-diff", type: "agentMessage", status: "completed", text: "已准备就绪，请在右侧变更面板打开目标差异文件。" },
        ],
      },
    ],
  };

  return {
    threads,
    histories,
    diffFile: {
      section: "unstaged",
      path: BENCH_DIFF_FILE_PATH,
      status: "M",
      additions: diffStats.additions,
      deletions: diffStats.deletions,
    },
    diffText,
    changeRevision: "c".repeat(64),
    listRevision: "b".repeat(64),
  };
}

const BENCH_CHANNEL_EPOCH = "00000000-0000-4000-8000-000000000001";

async function startBenchServer({ assetRoot, diffText, diffStats }) {
  const fixtures = createBenchFixtures({ diffText, diffStats });
  const deviceCreatedAtMs = Date.now() - 3600_000;
  const wsClients = new Set();
  const sseClients = new Set();
  const threadList = Object.values(fixtures.threads);
  let channelSequence = 1;

  const handleApi = (pathname, body = {}) => {
    if (pathname === "/api/channels") {
      return { status: 200, data: { version: 1, channels: [] } };
    }
    if (pathname === "/api/settings/environments") {
      return {
        status: 200,
        data: {
          instances: [{ id: "codex:local", backend: "codex", label: "Codex 本机", installed: true, ready: true, legacyDefault: true }],
          types: [{ id: "codex", label: "Codex", enabled: true, available: true }],
        },
      };
    }
    if (pathname === "/api/read/sidebar") {
      return {
        status: 200,
        data: {
          preferences: { mode: "project", chats: "updated_at", projects: "manual", pinned: "manual" },
          projects: [{ id: "proj-bench", name: "Elves Bench", path: WORKSPACE_ROOT, cwd: WORKSPACE_ROOT, threads: threadList }],
          recent: threadList,
          threads: threadList,
          pinnedThreads: [],
          hasMore: false,
          nextCursor: null,
        },
      };
    }
    if (pathname === "/api/read/thread") {
      const tid = String(body.threadId || "th-bench-diff");
      const thread = fixtures.threads[tid] || fixtures.threads["th-bench-diff"];
      return {
        status: 200,
        data: {
          thread: {
            ...thread,
            tokenUsage: { last: { totalTokens: 1200 }, modelContextWindow: 200000 },
            requests: [],
            requestsEpoch: "bench-req-1",
            requestsRevision: 0,
            queuedMessages: [],
            queuedEdits: [],
            queueEpoch: "bench-q-1",
            queueRevision: 0,
          },
        },
      };
    }
    if (pathname === "/api/read/history") {
      const tid = String(body.threadId || "th-bench-diff");
      const turns = fixtures.histories[tid] || [];
      return { status: 200, data: { threadId: tid, data: turns, nextCursor: null, totalTurns: turns.length } };
    }
    if (pathname === "/api/read/models") {
      return {
        status: 200,
        data: {
          data: [{ id: "gpt-5.4", displayName: "GPT-5.4", backend: "codex", isDefault: true, supportedReasoningEfforts: ["medium"] }],
          defaultModel: "gpt-5.4",
          defaultReasoningEffort: "medium",
          catalogComplete: true,
        },
      };
    }
    if (pathname === "/api/read/queue") {
      return { status: 200, data: { queuedMessages: [], queuedEdits: [], queueEpoch: "bench-q-1", queueRevision: 0 } };
    }
    if (pathname === "/api/read/relatedThreads") {
      return { status: 200, data: { subagents: [], completedSubagents: [], sideThreads: [], subagentsComplete: true, sideThreadsComplete: true } };
    }
    if (pathname === "/api/read/backgroundTasks" || pathname === "/api/read/backgroundTaskRecords") {
      return { status: 200, data: { tasks: [], records: [] } };
    }
    if (pathname === "/api/read/skills") {
      return { status: 200, data: { data: [], catalogComplete: true } };
    }
    if (pathname === "/api/read/sessionMetrics") {
      return { status: 200, data: { ok: true, threadId: body.threadId, metrics: null } };
    }
    if (pathname === "/api/read/claudeUsage" || pathname === "/api/read/fast") {
      return { status: 200, data: { ok: true, available: false, enabled: false } };
    }
    if (pathname === "/api/read/newSessionDefaults") {
      return { status: 200, data: { ok: true, instanceId: "codex:local", model: "gpt-5.4", reasoningEffort: "medium" } };
    }
    if (pathname === "/api/settings/shared") {
      return { status: 200, data: { ok: true, revision: "bench-s1", snapshot: { theme: "light", contrast: "normal" } } };
    }
    if (pathname === "/api/workspace/changes") {
      return {
        status: 200,
        data: {
          ok: true,
          root: WORKSPACE_ROOT,
          revision: fixtures.listRevision,
          truncated: false,
          git: { branch: "main", dirty: true },
          files: [fixtures.diffFile],
        },
      };
    }
    if (pathname === "/api/workspace/change") {
      return {
        status: 200,
        data: {
          ok: true,
          root: WORKSPACE_ROOT,
          revision: fixtures.changeRevision,
          path: String(body.path || BENCH_DIFF_FILE_PATH),
          section: String(body.section || "unstaged"),
          kind: "text",
          truncated: false,
          diff: fixtures.diffText,
          additions: fixtures.diffFile.additions,
          deletions: fixtures.diffFile.deletions,
          git: { branch: "main", dirty: true },
        },
      };
    }
    if (pathname === "/api/workspace/paths-exist") {
      const paths = Array.isArray(body.paths) ? body.paths : [];
      return { status: 200, data: { ok: true, results: Object.fromEntries(paths.map(p => [String(p), { exists: true, kind: "file" }])) } };
    }
    if (pathname === "/api/workspace/context") {
      return { status: 200, data: { ok: true, root: WORKSPACE_ROOT, git: { branch: "main", dirty: true } } };
    }
    return { status: 200, data: { ok: true } };
  };

  let port = 0;
  const server = http.createServer(async (req, res) => {
    const pathname = (req.url || "/").split("?")[0];
    if (pathname === "/bench-seed.html") {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
      res.end("<!doctype html><html lang='zh-CN'><head><meta charset='utf-8'></head><body></body></html>");
      return;
    }
    if (pathname === "/api/events") {
      res.writeHead(200, { "Content-Type": "text/event-stream; charset=utf-8", "Cache-Control": "no-store", Connection: "keep-alive" });
      res.write(": bench-sse-ready\n\n");
      sseClients.add(res);
      req.on("close", () => sseClients.delete(res));
      return;
    }
    if (pathname === "/api/session") {
      res.writeHead(200, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
      res.end(
        JSON.stringify({
          ok: true,
          transport: "desktop",
          readOnly: false,
          serviceConnected: true,
          allowApprovals: true,
          serverVersion: "1.9.0-bench",
          appVersion: "1.9.0-bench",
          device: { id: "dev-bench-pc", createdAtMs: deviceCreatedAtMs },
          capabilities: {
            sendText: true,
            queue: true,
            sideThreads: true,
            subagents: true,
            workspaceFilePreview: true,
            workspaceHtmlPreview: true,
            workspaceChangesLive: true,
            workspaceOpenIn: true,
            workspacePathsExist: true,
            workspaceFileCapabilities: true,
            sharedSettings: true,
          },
        }),
      );
      return;
    }
    if (pathname.startsWith("/api/")) {
      let body = {};
      if (req.method === "POST") {
        const chunks = [];
        for await (const chunk of req) chunks.push(chunk);
        try {
          const raw = Buffer.concat(chunks).toString("utf8");
          body = raw ? JSON.parse(raw) : {};
        } catch {}
      }
      const result = handleApi(pathname, body);
      res.writeHead(result.status, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
      res.end(JSON.stringify(result.data));
      return;
    }
    if (pathname === "/app-resources.json") {
      res.writeHead(200, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
      res.end(JSON.stringify({ schemaVersion: 1, minShellVersion: 1, version: "0".repeat(64), files: [] }));
      return;
    }
    if (pathname === "/favicon.ico") {
      res.writeHead(204);
      res.end();
      return;
    }
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Referrer-Policy", "no-referrer");
    if (pathname === "/" || pathname === "/index.html") {
      res.setHeader("Content-Security-Policy", buildBenchCsp(port));
      res.setHeader("X-Frame-Options", "DENY");
    }
    await serveHarnessStaticAsset(res, pathname, { assetRoot, defaultIndex: true });
  });

  const wss = new WebSocketServer({ noServer: true });
  server.on("upgrade", (req, socket, head) => {
    const pathname = (req.url || "/").split("?")[0];
    if (pathname !== "/api/events/ws") {
      socket.destroy();
      return;
    }
    wss.handleUpgrade(req, socket, head, ws => {
      wsClients.add(ws);
      ws.on("close", () => wsClients.delete(ws));
      ws.on("message", raw => {
        try {
          const msg = JSON.parse(String(raw));
          if (msg?.type === "ping") {
            ws.send(JSON.stringify({ method: "remote/pong", id: msg.id ?? null }));
            return;
          }
          if (msg?.type === "rpc" && typeof msg.id === "string" && typeof msg.action === "string") {
            const action = msg.action.trim();
            const rpcPath = action.startsWith("settings/") || action.startsWith("workspace/") ? `/api/${action}` : `/api/read/${action}`;
            const result = handleApi(rpcPath, msg.payload || {});
            ws.send(JSON.stringify({ method: "remote/rpcResult", id: msg.id, status: result.status, body: result.data }));
          }
        } catch {}
      });
      ws.send(JSON.stringify({ method: "remote/streamReady", channelEpoch: BENCH_CHANNEL_EPOCH, cursor: channelSequence, pingSupported: true }));
    });
  });

  port = await bindBenchSafePort(server);

  const pushEvent = event => {
    const seq = ++channelSequence;
    const text = JSON.stringify({
      channelEpoch: BENCH_CHANNEL_EPOCH,
      channelSequence: seq,
      ...event,
    });
    for (const ws of wsClients) {
      if (ws.readyState === 1) ws.send(text);
    }
    for (const sse of sseClients) {
      if (!sse.writableEnded) sse.write(`data: ${text}\n\n`);
    }
  };

  return {
    port,
    baseUrl: `http://127.0.0.1:${port}`,
    pushEvent,
    waitWsConnected: async (timeoutMs = 8000) => {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        if (wsClients.size > 0) return true;
        await new Promise(resolve => setTimeout(resolve, 25));
      }
      return false;
    },
    async close() {
      for (const ws of wsClients) {
        try {
          ws.close();
        } catch {}
      }
      wsClients.clear();
      for (const sse of sseClients) {
        try {
          sse.end();
        } catch {}
      }
      sseClients.clear();
      wss.close();
      await new Promise(resolve => server.close(resolve));
    },
  };
}

/**
 * 注入无时钟冻结的浏览器性能采集探针（统一服务于 baseline 与 new，零业务侵入）：
 * - 监听 CSP 违规（securitypolicyviolation）
 * - 统计 rAF 真实帧间隔（dt）与每个 rAF 帧内回调执行时长（tailUpdateDurationsMs）
 * - 注入桌面客户端最小桥接 __ELVES_CLIENT__
 */
function buildBenchInitScript(theme) {
  return `(() => {
    window.__ELVES_CLIENT__ = {
      open: () => Promise.resolve(),
      openPreview: () => Promise.resolve(),
      openExternal: () => Promise.resolve(),
      addProject: () => Promise.resolve(),
      recoverAuthentication: () => Promise.resolve(),
      getSystemTheme: () => ${JSON.stringify(theme)},
      checkUpdate: () => Promise.resolve({ state: "idle", hasUpdate: false }),
    };

    const cspViolations = [];
    document.addEventListener("securitypolicyviolation", event => {
      cspViolations.push({
        violatedDirective: event.violatedDirective || "",
        effectiveDirective: event.effectiveDirective || "",
        blockedURI: event.blockedURI || "",
        sourceFile: event.sourceFile || "",
        lineNumber: event.lineNumber || 0,
      });
    });

    const nativeRAF = window.requestAnimationFrame.bind(window);
    const probe = {
      active: false,
      frameIntervalsMs: [],
      tailUpdateWorkMs: [],
      currentFrameWorkMs: 0,
      currentFrameMutated: false,
      lastFrameTs: 0,
      rafHandle: 0,
      observer: null,
      cspViolations,
    };

    window.requestAnimationFrame = callback => {
      return nativeRAF(ts => {
        if (!probe.active) {
          return callback(ts);
        }
        const t0 = performance.now();
        try {
          return callback(ts);
        } finally {
          probe.currentFrameWorkMs += performance.now() - t0;
        }
      });
    };

    const tick = ts => {
      if (!probe.active) return;
      if (probe.lastFrameTs > 0) {
        const dt = ts - probe.lastFrameTs;
        probe.frameIntervalsMs.push(dt);
        if (probe.currentFrameMutated && probe.currentFrameWorkMs > 0) {
          probe.tailUpdateWorkMs.push(probe.currentFrameWorkMs);
        }
      }
      probe.lastFrameTs = ts;
      probe.currentFrameWorkMs = 0;
      probe.currentFrameMutated = false;
      probe.rafHandle = nativeRAF(tick);
    };

    window.__BENCH_PROBE__ = {
      start(observeSelector = "#messages") {
        probe.frameIntervalsMs = [];
        probe.tailUpdateWorkMs = [];
        probe.currentFrameWorkMs = 0;
        probe.currentFrameMutated = false;
        probe.lastFrameTs = 0;
        probe.active = true;
        if (probe.observer) {
          probe.observer.disconnect();
          probe.observer = null;
        }
        const target = observeSelector ? document.querySelector(observeSelector) : null;
        if (target) {
          probe.observer = new MutationObserver(() => {
            probe.currentFrameMutated = true;
          });
          probe.observer.observe(target, { childList: true, subtree: true, characterData: true });
        }
        probe.rafHandle = nativeRAF(tick);
      },
      stop() {
        probe.active = false;
        if (probe.rafHandle) {
          window.cancelAnimationFrame(probe.rafHandle);
          probe.rafHandle = 0;
        }
        if (probe.observer) {
          probe.observer.disconnect();
          probe.observer = null;
        }
        return {
          frameIntervalsMs: [...probe.frameIntervalsMs],
          tailUpdateWorkMs: [...probe.tailUpdateWorkMs],
          cspViolations: [...probe.cspViolations],
        };
      },
      getCspViolations() {
        return [...probe.cspViolations];
      },
    };
  })();`;
}

async function openBenchPage({ browser, baseUrl, theme, startHash }) {
  const session = await openIsolatedCdpPage(browser, PC_VIEWPORT);
  const { cdp } = session;
  try {
    await cdp.send("Emulation.setEmulatedMedia", {
      features: [{ name: "prefers-color-scheme", value: theme }],
    });
    await cdp.send("Page.addScriptToEvaluateOnNewDocument", { source: buildBenchInitScript(theme) });
    await cdp.navigateAndWaitLoad(`${baseUrl}/bench-seed.html`);
    await cdp.eval(`(() => {
      try {
        localStorage.setItem("elves.theme", ${JSON.stringify(theme)});
        localStorage.setItem("elves.appearance.theme", ${JSON.stringify(theme)});
      } catch {}
    })()`);
    await cdp.navigateAndWaitLoad(`${baseUrl}/${startHash}`);
    await waitForPageCondition(
      cdp,
      `Boolean(document.querySelector(".workspace, [data-role='workspace-shell'], #session-sidebar, main.conversation")) &&
       !document.querySelector(".login-card, #login-form") &&
       Boolean(document.querySelector("#sidebar-content .thread-row, [data-thread-id]")) &&
       !(document.querySelector("#connection-state")?.textContent || "").includes("连接中")`,
      { timeoutMs: 15000, intervalMs: 30 },
    );
    return session;
  } catch (err) {
    await session.close().catch(() => {});
    throw err;
  }
}

async function runMarkdownStreamBench({ browser, server, theme, scenarioId, threadId, docText, endMarker, chunkSize = 72 }) {
  const session = await openBenchPage({ browser, baseUrl: server.baseUrl, theme, startHash: `#thread=${threadId}` });
  const { cdp } = session;
  try {
    await server.waitWsConnected(8000);
    await waitForPageCondition(cdp, `(document.querySelector("#messages")?.innerText || "").includes("准备流式输出")`, {
      timeoutMs: 12000,
      intervalMs: 30,
    });
    // 预热 2 帧避免冷启动加载抖动混入流式窗口
    await cdp.eval(`new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))`);

    const chunks = splitFixedChunks(docText, chunkSize);
    const turnId = `turn-bench-${scenarioId}`;
    const itemId = `item-bench-${scenarioId}`;

    await cdp.eval(`window.__BENCH_PROBE__.start("#messages")`);
    const startedAt = performance.now();

    server.pushEvent({ method: "turn/started", params: { threadId, turnId, turn: { id: turnId, status: "inProgress", items: [] } } });
    server.pushEvent({
      method: "item/started",
      params: { threadId, turnId, item: { id: itemId, type: "agentMessage", status: "inProgress", text: "" } },
    });

    for (const delta of chunks) {
      server.pushEvent({ method: "item/agentMessage/delta", params: { threadId, turnId, itemId, delta } });
      await new Promise(resolve => setTimeout(resolve, 16));
    }

    server.pushEvent({
      method: "item/completed",
      params: { threadId, turnId, item: { id: itemId, type: "agentMessage", status: "completed", text: docText } },
    });
    server.pushEvent({ method: "turn/completed", params: { threadId, turnId, status: "completed" } });

    await waitForPageCondition(cdp, `(document.querySelector("#messages")?.innerText || "").includes(${JSON.stringify(endMarker)})`, {
      timeoutMs: 25000,
      intervalMs: 25,
    });
    await cdp.eval(`new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))`);
    const elapsedMs = Number((performance.now() - startedAt).toFixed(2));
    const probeData = await cdp.eval(`window.__BENCH_PROBE__.stop()`);

    const frames = probeData.frameIntervalsMs || [];
    const tailWorks = probeData.tailUpdateWorkMs || [];
    const slowFrameCount = frames.filter(dt => dt > SLOW_FRAME_THRESHOLD_MS).length;

    return {
      scenarioId,
      viewport: `${PC_VIEWPORT.width}x${PC_VIEWPORT.height}`,
      docChars: docText.length,
      docLines: docText.split("\n").length,
      chunkSize,
      chunkCount: chunks.length,
      elapsedMs,
      totalFrames: frames.length,
      avgFrameIntervalMs: mean(frames),
      p95FrameIntervalMs: percentile(frames, 0.95),
      maxFrameIntervalMs: frames.length ? Number(Math.max(...frames).toFixed(3)) : 0,
      slowFrameCount,
      tailUpdateSampleCount: tailWorks.length,
      tailUpdateP95Ms: percentile(tailWorks, 0.95),
      tailUpdateAvgMs: mean(tailWorks),
      tailUpdateMaxMs: tailWorks.length ? Number(Math.max(...tailWorks).toFixed(3)) : 0,
      cspViolationCount: (probeData.cspViolations || []).length,
      cspViolations: probeData.cspViolations || [],
      targets: {
        avgFrameIntervalLt17Ms: mean(frames) < 17,
        zeroSlowFrames: slowFrameCount === 0,
        tailUpdateP95Lt1_5Ms: percentile(tailWorks, 0.95) < 1.5,
      },
    };
  } finally {
    await session.close();
  }
}

async function runDiffBench({ browser, server, theme, expectedPatchLines }) {
  const session = await openBenchPage({ browser, baseUrl: server.baseUrl, theme, startHash: "#thread=th-bench-diff" });
  const { cdp } = session;
  try {
    await server.waitWsConnected(8000);
    await waitForPageCondition(cdp, `(document.querySelector("#messages")?.innerText || "").includes("已准备就绪")`, {
      timeoutMs: 12000,
      intervalMs: 30,
    });

    // 1. 打开右侧变更面板并等待目标文件出现在列表（等待顶栏按钮位置收敛，避免 workspace-reader-toggle 晚到导致点击漂移）
    await waitForPageCondition(
      cdp,
      `(() => {
        const btn = document.querySelector("#open-session-tools:not([hidden])") || document.querySelector("[aria-label='会话菜单']:not([hidden])");
        if (!btn) return false;
        const r = btn.getBoundingClientRect();
        return r.width > 0 && r.height > 0;
      })()`,
      { timeoutMs: 8000, intervalMs: 25 },
    );
    await cdp.eval(`(async () => {
      const btn = document.querySelector("#open-session-tools") || document.querySelector("[aria-label='会话菜单']");
      if (!btn) return;
      let prevX = -1;
      let stable = 0;
      const deadline = performance.now() + 1500;
      while (performance.now() < deadline && stable < 4) {
        await new Promise(r => requestAnimationFrame(r));
        const x = Math.round(btn.getBoundingClientRect().left);
        if (x === prevX) stable += 1;
        else {
          prevX = x;
          stable = 0;
        }
      }
    })()`);
    const menuSelectorExpr = `Boolean(document.querySelector(".session-related-menu-layer:not([hidden]) .session-related-menu, [aria-label='会话菜单'][role='menu'], [role='menu'] button, .elves-menu-popup button"))`;
    const menuAlreadyOpen = await cdp.eval(menuSelectorExpr);
    if (!menuAlreadyOpen) {
      await clickLocator(cdp, { selectors: ["#open-session-tools"], ariaLabel: "会话菜单" });
      try {
        await waitForPageCondition(cdp, menuSelectorExpr, { timeoutMs: 2000, intervalMs: 25 });
      } catch {
        // 顶栏异部按钮插入偶发引起一次坐标微移时再补点一次
        await clickLocator(cdp, { selectors: ["#open-session-tools"], ariaLabel: "会话菜单" });
        await waitForPageCondition(cdp, menuSelectorExpr, { timeoutMs: 6000, intervalMs: 25 });
      }
    }
    await clickLocator(cdp, {
      selectors: [
        ".session-related-menu-layer:not([hidden]) .session-related-menu button",
        "[role='menu'] button",
        "[role='menuitem']",
        ".elves-menu-popup button",
      ],
      text: "变更",
    });
    await waitForPageCondition(cdp, `(document.body.innerText || "").includes("06-sidebar-prompt-queue-receipts.case.mjs")`, {
      timeoutMs: 10000,
      intervalMs: 25,
    });

    // 2. 测量 6,809 行真实样本首屏渲染耗时（点击目标文件 -> 首帧行内容绘制完毕）
    const firstPaint = await cdp.eval(`(async () => {
      const findDiffLines = () => {
        const pierreHost = document.querySelector(".elves-pierre-diff-host, diffs-container");
        if (pierreHost && pierreHost.shadowRoot) {
          const codeLines = pierreHost.shadowRoot.querySelectorAll("[data-line]");
          const seps = pierreHost.shadowRoot.querySelectorAll("[data-separator]");
          if (codeLines.length > 0) {
            return { engine: "pierre", codeLines: codeLines.length, separators: seps.length, total: codeLines.length + seps.length };
          }
        }
        const legacyLines = document.querySelectorAll(".session-tools-diff .session-tools-diff-line");
        if (legacyLines.length > 0) {
          return { engine: "legacy", codeLines: legacyLines.length, separators: 0, total: legacyLines.length };
        }
        return null;
      };

      const candidates = Array.from(document.querySelectorAll("button, [role='button'], [role='treeitem']"));
      const fileBtn = candidates.find(el => (el.textContent || "").includes("06-sidebar-prompt-queue-receipts.case.mjs"));
      if (!fileBtn) throw new Error("未在变更列表中找到 6800 行目标文件按钮");

      const t0 = performance.now();
      fileBtn.click();

      let found = null;
      const deadline = performance.now() + 8000;
      while (performance.now() < deadline) {
        found = findDiffLines();
        if (found) break;
        await new Promise(r => requestAnimationFrame(r));
      }
      if (!found) {
        const host = document.querySelector(".elves-pierre-diff-host, diffs-container");
        throw new Error(
          "等待 6800 行 Diff 首屏渲染超时; host=" +
            Boolean(host) +
            "; hasShadow=" +
            Boolean(host?.shadowRoot) +
            "; shadowHtml=" +
            (host?.shadowRoot?.innerHTML || "").slice(0, 200) +
            "; readerText=" +
            (document.querySelector(".workspace-reader")?.innerText || "").slice(0, 200),
        );
      }
      await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
      const firstPaintMs = Number((performance.now() - t0).toFixed(2));
      return { firstPaintMs, ...found };
    })()`);

    // 3. 采集首屏可视行数、预渲染预算与语法高亮状态
    const initialMetrics = await cdp.eval(`(() => {
      const findDiffScroller = () => {
        const direct = document.querySelector(".elves-pierre-diff-scroller");
        if (direct && direct.clientHeight > 0) return direct;
        const anchor = document.querySelector(".elves-pierre-diff-host, diffs-container, .session-tools-diff");
        let cur = anchor;
        while (cur && cur !== document.documentElement) {
          if (cur.clientHeight > 0 && cur.scrollHeight > cur.clientHeight + 2) return cur;
          cur = cur.parentElement;
        }
        for (const el of document.querySelectorAll(".session-tools-detail, .session-tools-diff")) {
          if (el.clientHeight > 0) return el;
        }
        return anchor?.parentElement || null;
      };
      const pierreHost = document.querySelector(".elves-pierre-diff-host, diffs-container");
      const scroller = findDiffScroller();
      const viewportHeight = scroller ? scroller.clientHeight : 600;
      const scrollHeight = scroller ? scroller.scrollHeight : 0;

      if (pierreHost && pierreHost.shadowRoot) {
        const lines = Array.from(pierreHost.shadowRoot.querySelectorAll("[data-line]"));
        const seps = Array.from(pierreHost.shadowRoot.querySelectorAll("[data-separator]"));
        const heights = lines.slice(0, 20).map(el => el.getBoundingClientRect().height).filter(h => h > 0);
        const rowHeight = heights.length ? heights.sort((a, b) => a - b)[Math.floor(heights.length / 2)] : 23;
        const visibleRows = Math.ceil(viewportHeight / rowHeight);
        // Virtualizer overscrollSize=1000px（上下各 1000px 预渲染缓冲区）
        const overscanRows = Math.ceil((1000 * 2) / rowHeight);
        const tokenSpans = pierreHost.shadowRoot.querySelectorAll("[data-line] span[style], [data-line] span[class]").length;
        return {
          engine: "pierre",
          viewportHeight,
          scrollHeight,
          measuredRowHeightPx: Number(rowHeight.toFixed(2)),
          visibleRowCount: visibleRows,
          overscanBudgetRows: overscanRows,
          mountedCodeLines: lines.length,
          mountedSeparators: seps.length,
          mountedRowCount: lines.length + seps.length,
          syntaxHighlightTokenCount: tokenSpans,
        };
      }

      const lines = Array.from(document.querySelectorAll(".session-tools-diff .session-tools-diff-line"));
      const heights = lines.slice(0, 20).map(el => el.getBoundingClientRect().height).filter(h => h > 0);
      const rowHeight = heights.length ? heights.sort((a, b) => a - b)[Math.floor(heights.length / 2)] : 23;
      const visibleRows = Math.ceil(viewportHeight / rowHeight);
      return {
        engine: "legacy",
        viewportHeight,
        scrollHeight,
        measuredRowHeightPx: Number(rowHeight.toFixed(2)),
        visibleRowCount: visibleRows,
        overscanBudgetRows: 0,
        mountedCodeLines: lines.length,
        mountedSeparators: 0,
        mountedRowCount: lines.length,
        syntaxHighlightTokenCount: 0,
      };
    })()`);

    // 4. 普通模式连续 60 帧滚动性能采样
    const scrollMetrics = await cdp.eval(`(async () => {
      const findDiffScroller = () => {
        const direct = document.querySelector(".elves-pierre-diff-scroller");
        if (direct && direct.clientHeight > 0) return direct;
        const anchor = document.querySelector(".elves-pierre-diff-host, diffs-container, .session-tools-diff");
        let cur = anchor;
        while (cur && cur !== document.documentElement) {
          if (cur.clientHeight > 0 && cur.scrollHeight > cur.clientHeight + 2) return cur;
          cur = cur.parentElement;
        }
        for (const el of document.querySelectorAll(".session-tools-detail, .session-tools-diff")) {
          if (el.clientHeight > 0) return el;
        }
        return anchor?.parentElement || null;
      };
      const scroller = findDiffScroller();
      if (!scroller) throw new Error("未找到 Diff 滚动容器");

      const countMounted = () => {
        const pierreHost = document.querySelector(".elves-pierre-diff-host, diffs-container");
        if (pierreHost && pierreHost.shadowRoot) {
          return pierreHost.shadowRoot.querySelectorAll("[data-line], [data-separator]").length;
        }
        return document.querySelectorAll(".session-tools-diff .session-tools-diff-line").length;
      };

      const maxScroll = Math.max(0, scroller.scrollHeight - scroller.clientHeight);
      const totalSteps = 60;
      const mountedSamples = [];

      window.__BENCH_PROBE__.start(null);
      for (let i = 1; i <= totalSteps; i++) {
        const ratio = i <= 40 ? i / 40 : (totalSteps - i) / 20;
        scroller.scrollTop = Math.round(maxScroll * ratio);
        await new Promise(r => requestAnimationFrame(r));
        mountedSamples.push(countMounted());
      }
      const probe = window.__BENCH_PROBE__.stop();
      scroller.scrollTop = 0;
      await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
      return {
        maxScrollPx: maxScroll,
        frameIntervalsMs: probe.frameIntervalsMs,
        mountedSamples,
      };
    })()`);

    // 5. 自动换行模式切换与滚动无重叠/跳动检测（第 6.2 节第 5 条）
    const wrapMetrics = await cdp.eval(`(async () => {
      const buttons = Array.from(document.querySelectorAll("button"));
      const wrapBtn =
        buttons.find(b => b.hasAttribute("aria-pressed") && /换行/.test((b.textContent || "").trim())) ||
        buttons.find(b => /自动换行|取消换行/.test((b.textContent || "").trim())) ||
        document.querySelector("#session-tools-wrap, .session-tools-wrap");
      if (!wrapBtn) {
        return { enabled: false, error: "未找到自动换行切换按钮" };
      }
      if (wrapBtn.getAttribute("aria-pressed") !== "true") {
        wrapBtn.click();
      }
      await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(() => requestAnimationFrame(r))));

      const findDiffScroller = () => {
        const direct = document.querySelector(".elves-pierre-diff-scroller");
        if (direct && direct.clientHeight > 0) return direct;
        const anchor = document.querySelector(".elves-pierre-diff-host, diffs-container, .session-tools-diff");
        let cur = anchor;
        while (cur && cur !== document.documentElement) {
          if (cur.clientHeight > 0 && cur.scrollHeight > cur.clientHeight + 2) return cur;
          cur = cur.parentElement;
        }
        for (const el of document.querySelectorAll(".session-tools-detail, .session-tools-diff")) {
          if (el.clientHeight > 0) return el;
        }
        return anchor?.parentElement || null;
      };
      const scroller = findDiffScroller();
      if (!scroller) return { enabled: true, error: "未找到 Diff 滚动容器" };

      const collectVisibleLines = () => {
        const sRect = scroller.getBoundingClientRect();
        const pierreHost = document.querySelector(".elves-pierre-diff-host, diffs-container");
        const nodes =
          pierreHost && pierreHost.shadowRoot
            ? Array.from(pierreHost.shadowRoot.querySelectorAll("[data-line]"))
            : Array.from(document.querySelectorAll(".session-tools-diff .session-tools-diff-line"));
        const visible = [];
        for (const el of nodes) {
          const r = el.getBoundingClientRect();
          if (r.height <= 0 || r.bottom <= sRect.top || r.top >= sRect.bottom) continue;
          const idxAttr = el.getAttribute("data-line-index") || el.getAttribute("data-new-line") || el.getAttribute("data-old-line") || "";
          visible.push({ key: idxAttr, top: r.top, bottom: r.bottom, height: r.height });
        }
        return visible;
      };

      const maxScroll = Math.max(0, scroller.scrollHeight - scroller.clientHeight);
      const steps = 24;
      let overlapCount = 0;
      let jumpCount = 0;
      let wrappedLineDetected = false;
      const overlapSamples = [];
      const jumpSamples = [];
      let prevScrollTop = -1;

      window.__BENCH_PROBE__.start(null);
      for (let step = 0; step <= steps; step++) {
        const targetTop = Math.round((maxScroll * step) / steps);
        scroller.scrollTop = targetTop;
        await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));

        const actualTop1 = scroller.scrollTop;
        const visible1 = collectVisibleLines();
        await new Promise(r => requestAnimationFrame(r));
        const actualTop2 = scroller.scrollTop;

        if (prevScrollTop >= 0 && actualTop1 + 2 < prevScrollTop) {
          jumpCount += 1;
          if (jumpSamples.length < 5) jumpSamples.push({ step, reason: "scroll-backwards", prevScrollTop, actualTop1 });
        }
        if (Math.abs(actualTop2 - actualTop1) > 2) {
          jumpCount += 1;
          if (jumpSamples.length < 5) jumpSamples.push({ step, reason: "post-settle-drift", actualTop1, actualTop2 });
        }
        prevScrollTop = actualTop2;

        for (let i = 0; i < visible1.length; i++) {
          if (visible1[i].height > 34) wrappedLineDetected = true;
          if (i > 0) {
            const overlapPx = visible1[i - 1].bottom - visible1[i].top;
            if (overlapPx > 1.5) {
              overlapCount += 1;
              if (overlapSamples.length < 5) {
                overlapSamples.push({ step, prev: visible1[i - 1], next: visible1[i], overlapPx: Number(overlapPx.toFixed(2)) });
              }
            }
          }
        }
      }
      const probe = window.__BENCH_PROBE__.stop();
      return {
        enabled: true,
        wrappedLineDetected,
        sampledSteps: steps + 1,
        overlapCount,
        jumpCount,
        overlapSamples,
        jumpSamples,
        passed: overlapCount === 0 && jumpCount === 0,
        frameIntervalsMs: probe.frameIntervalsMs,
      };
    })()`);

    const cspViolations = await cdp.eval(`window.__BENCH_PROBE__.getCspViolations()`);
    const scrollFrames = scrollMetrics.frameIntervalsMs || [];
    const scrollSlowFrames = scrollFrames.filter(dt => dt > SLOW_FRAME_THRESHOLD_MS).length;
    const wrapFrames = wrapMetrics.frameIntervalsMs || [];
    const wrapSlowFrames = wrapFrames.filter(dt => dt > SLOW_FRAME_THRESHOLD_MS).length;
    const maxMounted = scrollMetrics.mountedSamples?.length ? Math.max(...scrollMetrics.mountedSamples) : initialMetrics.mountedRowCount;
    const mountedBudget = initialMetrics.visibleRowCount + initialMetrics.overscanBudgetRows;

    return {
      scenarioId: "diff-real-6800",
      viewport: `${PC_VIEWPORT.width}x${PC_VIEWPORT.height}`,
      patchPath: "temp/engine-baselines/diff/real-6800.patch",
      expectedPatchLines,
      engineDetected: initialMetrics.engine,
      firstPaintMs: firstPaint.firstPaintMs,
      initialMetrics,
      scroll: {
        maxScrollPx: scrollMetrics.maxScrollPx,
        totalFrames: scrollFrames.length,
        avgFrameIntervalMs: mean(scrollFrames),
        p95FrameIntervalMs: percentile(scrollFrames, 0.95),
        maxFrameIntervalMs: scrollFrames.length ? Number(Math.max(...scrollFrames).toFixed(3)) : 0,
        slowFrameCount: scrollSlowFrames,
        maxMountedRowCount: maxMounted,
        visiblePlusOverscanBudget: mountedBudget,
        mountedWithinBudget: initialMetrics.engine === "pierre" ? maxMounted <= mountedBudget : false,
      },
      wrapScrollCheck: {
        enabled: Boolean(wrapMetrics.enabled),
        error: wrapMetrics.error || null,
        wrappedLineDetected: Boolean(wrapMetrics.wrappedLineDetected),
        sampledSteps: wrapMetrics.sampledSteps || 0,
        overlapCount: wrapMetrics.overlapCount ?? -1,
        jumpCount: wrapMetrics.jumpCount ?? -1,
        overlapSamples: wrapMetrics.overlapSamples || [],
        jumpSamples: wrapMetrics.jumpSamples || [],
        passed: Boolean(wrapMetrics.passed),
        avgFrameIntervalMs: mean(wrapFrames),
        slowFrameCount: wrapSlowFrames,
      },
      cspViolationCount: cspViolations.length,
      cspViolations,
      targets: {
        firstPaintLt100Ms: firstPaint.firstPaintMs < 100,
        scrollAvgFrameIntervalLt17Ms: mean(scrollFrames) < 17,
        scrollZeroSlowFrames: scrollSlowFrames === 0,
        mountedWithinVisiblePlusOverscan: initialMetrics.engine === "pierre" ? maxMounted <= mountedBudget : false,
        wrapScrollNoOverlapNoJump: Boolean(wrapMetrics.passed),
      },
    };
  } finally {
    await session.close();
  }
}

async function runStaticPreflight(opts, assetRoot) {
  const checks = [];
  if (!existsSync(assetRoot)) {
    throw new Error(`静态资产根目录不存在：${assetRoot}`);
  }
  const indexHtmlPath = path.join(assetRoot, "index.html");
  if (!existsSync(indexHtmlPath)) {
    throw new Error(`静态资产目录缺少 index.html：${indexHtmlPath}`);
  }
  checks.push({ name: "assetRoot", ok: true, path: assetRoot });

  if (opts.engine === "diff" || opts.engine === "all") {
    if (!existsSync(DEFAULT_DIFF_6800_PATCH)) {
      throw new Error(`缺少 6,800 行 Diff 样本：${DEFAULT_DIFF_6800_PATCH}，请先运行 generate-diff-baseline.mjs`);
    }
    const patchText = await readFile(DEFAULT_DIFF_6800_PATCH, "utf8");
    const lineCount = patchText.trimEnd().split("\n").length;
    checks.push({ name: "diffSample6800", ok: lineCount >= 6000, lineCount, path: DEFAULT_DIFF_6800_PATCH });
  }

  if (opts.engine === "markdown" || opts.engine === "all") {
    const codeLines = BENCH_CODE_400_DOC.split("\n").length;
    const tableLines = BENCH_TABLE_200_DOC.split("\n").length;
    checks.push({ name: "markdownBenchDocs", ok: codeLines >= 400 && tableLines >= 200, codeLines, tableLines });
  }

  const exePath = await findHeadlessBrowserExecutable();
  if (!exePath) {
    throw new Error("未检测到 Playwright 无头浏览器可执行文件");
  }
  if (isSystemChromeExecutable(exePath)) {
    throw new Error(`严禁启动系统 Chrome/Edge，当前解析到系统浏览器路径：${exePath}`);
  }
  checks.push({ name: "playwrightHeadlessBrowser", ok: true, executablePath: exePath });

  return { exePath, checks };
}

async function main() {
  const opts = parseBenchArgs(process.argv.slice(2));
  const assetRoot = resolveBenchAssetRoot(opts);
  const { exePath, checks } = await runStaticPreflight(opts, assetRoot);

  if (opts.checkOnly) {
    process.stdout.write(`${JSON.stringify({ ok: true, mode: opts.mode, engine: opts.engine, checkOnly: true, checks }, null, 2)}\n`);
    return;
  }

  const diffText = await readFile(DEFAULT_DIFF_6800_PATCH, "utf8");
  const expectedPatchLines = diffText.trimEnd().split("\n").length;
  let diffStats = { additions: 4533, deletions: 980 };
  if (existsSync(DEFAULT_DIFF_SUMMARY)) {
    try {
      const summary = JSON.parse(await readFile(DEFAULT_DIFF_SUMMARY, "utf8"));
      const rec = summary.samples?.find(s => s.id === "real-6800");
      if (rec) diffStats = { additions: rec.additions, deletions: rec.deletions };
    } catch {}
  }

  const server = await startBenchServer({ assetRoot, diffText, diffStats });
  const browser = await launchHeadlessBrowserProcess({
    executablePath: exePath,
    prefix: `elves-bench-${opts.mode}-`,
    windowSize: `${PC_VIEWPORT.width},${PC_VIEWPORT.height}`,
  });

  try {
    const report = {
      schemaVersion: 1,
      mode: opts.mode,
      engine: opts.engine,
      theme: opts.theme,
      viewport: `${PC_VIEWPORT.width}x${PC_VIEWPORT.height}`,
      assetRoot: path.relative(REPO_ROOT, assetRoot).replaceAll("\\", "/"),
      browserExecutable: exePath,
      serverPort: server.port,
      measuredAt: new Date().toISOString(),
      results: {},
    };

    if (opts.engine === "markdown" || opts.engine === "all") {
      report.results.markdown = {
        codeBlock420: await runMarkdownStreamBench({
          browser,
          server,
          theme: opts.theme,
          scenarioId: "code-block-420",
          threadId: "th-bench-md-code",
          docText: BENCH_CODE_400_DOC,
          endMarker: "代码块闭合后的结论段落",
        }),
        gfmTable220: await runMarkdownStreamBench({
          browser,
          server,
          theme: opts.theme,
          scenarioId: "gfm-table-220",
          threadId: "th-bench-md-table",
          docText: BENCH_TABLE_200_DOC,
          endMarker: "220 行表格渲染结束",
        }),
      };
    }

    if (opts.engine === "diff" || opts.engine === "all") {
      report.results.diff = await runDiffBench({
        browser,
        server,
        theme: opts.theme,
        expectedPatchLines,
      });
    }

    const outPath = opts.out ? path.resolve(REPO_ROOT, opts.out) : path.join(REPO_ROOT, "temp", "engine-baselines", `bench-${opts.mode}-${opts.engine}.json`);
    await mkdir(path.dirname(outPath), { recursive: true });
    await writeFile(outPath, `${JSON.stringify(report, null, 2)}\n`, "utf8");
    process.stdout.write(`[bench-browser-fps] 完成（mode=${opts.mode}, engine=${opts.engine}），报告已写入：${path.relative(REPO_ROOT, outPath)}\n`);
  } finally {
    await browser.close();
    await server.close();
  }
}

if (import.meta.url === `file:///${process.argv[1]?.replaceAll("\\", "/")}` || process.argv[1]?.endsWith("bench-browser-fps.mjs")) {
  main().catch(err => {
    console.error("[bench-browser-fps] 失败：", err);
    process.exit(1);
  });
}
